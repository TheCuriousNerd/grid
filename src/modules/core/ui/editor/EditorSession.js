// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { draftState, fileName, languageFor, newDraft } from './workspace.js';
import { mediaPreview } from './previews.js';
import {
    MAX_TEXT_BYTES, baseName, checkName, decodeForeignText, decodeText, encodeText, isInside, joinPath, parentPath
} from './FolderFiles.js';
import { restoredName } from '../../storage/restoredName.js';

/**
 * One workspace's open files and text, independent of any window. A window
 * attaches itself as `view` to be told what to redraw; without one the session
 * keeps working, so a save or a restore never needs the editor to be open.
 */
const NO_VIEW = { changed() {}, reloaded() {}, removed() {}, message() {} };
const KEEP_MS = 400;

export const changedMeanwhile = (name) =>
    new Error(`“${name}” changed while it was moving to Trash. Try again.`);

class EditorSession {
    constructor(record, store) {
        this.record = record;
        this.store = store;
        this.tabs = [];
        this.active = null;
        this.view = NO_VIEW;
        this._timer = null;
        this.destroyed = false;
    }

    get id() { return this.record.id; }
    get unsaved() { return 0; }
    isDirty() { return false; }

    attach(view) { this.view = view; }
    detach(view) { if (this.view === view) this.view = NO_VIEW; }

    select(file) {
        if (file && !this.tabs.includes(file)) this.tabs.push(file);
        this.active = file ?? null;
        this.keepSoon();
    }

    closeTab(file) {
        const index = this.tabs.indexOf(file);
        if (index < 0) return;
        this.tabs.splice(index, 1);
        if (this.active === file) this.active = this.tabs[index] ?? this.tabs.at(-1) ?? null;
        this.view.removed(file);
        this.keepSoon();
    }

    keepSoon() {
        clearTimeout(this._timer);
        this._timer = setTimeout(() => void this.keep(), KEEP_MS);
    }

    destroy() {
        this.destroyed = true;
        clearTimeout(this._timer);
        this.view = NO_VIEW;
    }
}

/** Drafts and other workspaces whose files are kept inside Grid. */
export class GridSession extends EditorSession {
    constructor(record, store, { trash, state = null } = {}) {
        super(record, store);
        this.trash = trash;
        this.data = state ?? store.text(record.id);
        this.tabs = this.data.tabs.map((name) => this.data.files.find((file) => file.name === name)).filter(Boolean);
        this.active = this.tabs.find((file) => file.name === this.data.active) ?? null;
    }

    get files() { return this.data.files; }

    edit(file, text) {
        file.text = text;
        this.view.message('Saving…');
        this.keepSoon();
    }

    // Saves by itself, so there is never anything to press Save for.
    keep() {
        clearTimeout(this._timer);
        try {
            this.store.saveText(this.id, draftState(this.files, this.tabs, this.active));
            this.failed = false;
            this.view.message(this.active?.kind ? 'Read-only preview' : this.active ? 'Saved to this profile' : 'No open tabs');
        } catch (error) {
            this.failed = true;
            this.view.message(`Unsaved • ${error.message}`, true);
        }
        return !this.failed;
    }

    add(name, text) {
        const file = newDraft(this.files, name, text);
        this.files.push(file);
        this.select(file);
        return file;
    }

    rename(file, name) {
        const next = fileName(name, this.files, file);
        if (next === file.name) return false;
        file.name = next;
        this.view.removed(file);
        this.keepSoon();
        return true;
    }

    async discard(file) {
        const { name, text } = file;
        const removed = await this.trash().discard({
            module: 'core.ui',
            kind: 'draft',
            name,
            from: `Grid Editor / ${this.record.name}`,
            ref: this.id,
            icon: 'grid:file',
            payload: { workspace: this.id, name, text }
        }, async () => {
            const index = this.files.indexOf(file);
            if (index < 0) return false;
            if (file.name !== name || file.text !== text) throw changedMeanwhile(name);
            this.files.splice(index, 1);
            this.closeTab(file);
            if (this.keep()) return true;
            this.files.splice(index, 0, file);
            throw new Error('The draft could not be deleted because this profile could not be saved.');
        });
        this.view.changed();
        return removed;
    }

    restore({ name, text }) {
        const taken = (value) => this.files.some((file) => file.name === value);
        const file = this.add(taken(name) ? restoredName(name, taken, { keepExtension: true }) : name, text);
        if (!this.keep()) {
            this.files.splice(this.files.indexOf(file), 1);
            this.closeTab(file);
            throw new Error('The draft could not be saved to this profile');
        }
        this.view.changed();
        return file;
    }
}

/**
 * A real folder. Files change on disk only through `save` and the explicit
 * file actions; unsaved text is kept in the profile's folder database.
 */
export class FolderSession extends EditorSession {
    constructor(record, store, { trash, folder, state = {} }) {
        super(record, store);
        this.trash = trash;
        this.folder = folder;
        this.connected = false;
        this.expanded = new Set(state.expanded || []);
        this.listings = new Map();
        // Every file with text here, whether or not it has a tab: closing the
        // tab of an unsaved file must not lose it.
        this.files = new Map();
        for (const draft of state.drafts || []) {
            this.files.set(draft.path, { ...draft, name: baseName(draft.path), savedText: null, stat: null });
        }
        for (const path of state.tabs || []) {
            this.tabs.push(this.files.get(path) ?? { path, name: baseName(path), pending: true });
        }
        this.active = this.tabs.find((file) => file.path === state.active) ?? this.tabs[0] ?? null;
        this._owned = new Set(this.files.keys()); // paths whose text this window has kept
        this._observer = null;
        this._syncing = Promise.resolve();
    }

    get unsaved() { return [...this.files.values()].filter((file) => this.isDirty(file)).length; }

    isDirty(file) {
        return !!file && !file.kind && !file.pending && (file.deleted === true || file.text !== file.savedText);
    }

    // Unsaved text goes to the profile first, then the list learns the count.
    async keep() {
        clearTimeout(this._timer);
        const drafts = [...this.files.values()].filter((file) => this.isDirty(file))
            .map(({ path, text, hash, bom, eol, mixedEol, deleted }) => ({ path, text, hash, bom, eol, mixedEol, deleted }));
        const state = {
            tabs: this.tabs.map((file) => file.path),
            active: this.active?.path ?? null,
            expanded: [...this.expanded],
            drafts
        };
        try {
            for (const { path } of drafts) this._owned.add(path);
            await this.store.saveFolder({ id: this.id, name: this.record.name, handle: this.folder.handle, state }, this._owned);
            if (this.record.unsaved !== drafts.length) {
                this.record.unsaved = drafts.length;
                this.store.save();
            }
            this.failed = false;
        } catch (error) {
            this.failed = true;
            console.warn('[Grid Editor] Could not keep unsaved text:', error);
            this.view.message('Unsaved text could not be kept in this browser. Save your files before closing Grid.', true);
        }
        return !this.failed;
    }

    async connect(ask = false) {
        if (!this.connected) {
            if (!await this.folder.permitted(ask)) return false;
            await this.folder.list();
            if (this.destroyed) return false;
            this.connected = true;
            void this._watch();
        }
        await this.sync();
        return true;
    }

    async _watch() {
        if (typeof globalThis.FileSystemObserver !== 'function') return;
        let timer = null;
        const observer = new FileSystemObserver(() => {
            // Reports arrive in bursts and include Grid's own saves, so they
            // only say when to look.
            clearTimeout(timer);
            timer = setTimeout(() => void this.sync(), 200);
        });
        try {
            await observer.observe(this.folder.handle, { recursive: true });
            if (this.destroyed) observer.disconnect();
            else this._observer = observer;
        } catch { /* Checks on focus and before every save still run. */ }
    }

    async list(path = '') {
        const entries = await this.folder.list(path);
        this.listings.set(path, entries);
        return entries;
    }

    async toggle(path) {
        if (!this.expanded.delete(path)) {
            await this.list(path);
            this.expanded.add(path);
        }
        this.keepSoon();
    }

    /** Bring open files and listed folders up to date with the disk. */
    sync() {
        const work = async () => {
            if (this.destroyed || !this.connected) return;
            await Promise.all(['', ...this.expanded].map((path) => this.list(path).catch(() => {
                this.listings.delete(path);
                this.expanded.delete(path);
            })));
            for (const file of new Set([...this.files.values(), ...this.tabs])) {
                try { await this._refresh(file); } catch (error) {
                    console.warn('[Grid Editor] Could not check a file:', error);
                }
            }
            if (!this.destroyed) this.view.changed();
        };
        return this._syncing = this._syncing.then(work, work);
    }

    async _refresh(file) {
        if (file.pending || file.saving) return;
        let stat;
        try {
            stat = await this.folder.stat(file.path);
        } catch (error) {
            if (error?.name !== 'NotFoundError' && error?.name !== 'TypeMismatchError') throw error;
            // Keep the text: the tab may now be the only copy of it.
            if (!file.kind) file.deleted = true;
            return;
        }
        const back = file.deleted === true;
        if (file.stat && !back && stat.size === file.stat.size && stat.lastModified === file.stat.lastModified) return;
        if (file.kind) {
            Object.assign(file, await this._open(file.path), { version: (file.version || 0) + 1 });
            this.view.reloaded(file);
            return;
        }
        const disk = await this._open(file.path);
        if (file.saving || this.destroyed) return;
        file.deleted = false;
        if (disk.kind) {
            file.conflict = true;
            return;
        }
        if (disk.hash === file.hash) {
            file.stat = disk.stat;
            file.savedText ??= disk.text;
        } else if (!this.isDirty(file) || file.text === disk.text) {
            Object.assign(file, disk, { savedText: disk.text, conflict: false });
            this.view.reloaded(file);
        } else {
            file.conflict = true;
        }
    }

    async _open(path) {
        const name = baseName(path);
        const current = await this.folder.file(path);
        const stat = { size: current.size, lastModified: current.lastModified };
        // A project's .ts files are code here, not video.
        const code = languageFor(name) !== 'plaintext' || /\.svg$/i.test(name);
        const media = code ? null : mediaPreview(current, { name });
        const preview = { path, name, blob: current, mimeType: current.type, stat };
        if (media) return { ...media, path, stat };
        if (current.size > MAX_TEXT_BYTES) {
            return { ...preview, kind: 'unsupported', reason: 'Text files up to 5 MB can be opened here.' };
        }
        const { buffer, hash, size, lastModified } = await this.folder.read(path);
        const text = decodeText(buffer);
        if (text) return { path, name, ...text, hash, stat: { size, lastModified } };
        const foreign = decodeForeignText(buffer);
        return foreign === null
            ? { ...preview, kind: 'unsupported', reason: 'This file is not text.' }
            : { ...preview, kind: 'text', text: foreign, reason: 'Read-only: this file is not saved as UTF-8 text.' };
    }

    async openPath(path) {
        let file = this.files.get(path) ?? this.tabs.find((tab) => tab.path === path);
        if (!file || file.pending) {
            if (!this.connected) throw new Error('Reconnect the folder to open this file.');
            const opened = await this._open(path);
            // Another click may have opened it while this one was reading.
            file = this.files.get(path) ?? this.tabs.find((tab) => tab.path === path) ?? {};
            if (!file.path || file.pending) {
                Object.assign(file, opened, { pending: false });
                if (!file.kind) {
                    file.savedText = file.text;
                    this.files.set(path, file);
                }
            }
        }
        this.select(file);
        return file;
    }

    edit(file, text) {
        const before = this.isDirty(file);
        // The editor writes Windows line endings on Windows; `save` decides.
        file.text = text.replace(/\r\n?/g, '\n');
        if (before !== this.isDirty(file)) this.view.changed();
        this.keepSoon();
    }

    closeTab(file) {
        super.closeTab(file);
        if (!this.isDirty(file)) this.files.delete(file.path);
    }

    /**
     * Write one file. Resolves true when saved and false when the person has
     * to decide something first: `file.conflict` or `file.askEol` says what.
     */
    async save(file, { overwrite = false, eol = null } = {}) {
        if (!file || file.kind || file.pending) return true;
        await file.saving?.catch(() => {});
        if (!this.isDirty(file) && !overwrite) return true;
        if (!this.connected && !await this.connect(true)) {
            throw new Error('Reconnect the folder to save. Your text is kept until then.');
        }
        if (file.mixedEol && !eol) {
            file.askEol = true;
            this.view.changed();
            return false;
        }
        const text = file.text;
        const next = { text, bom: file.bom, eol: eol || file.eol };
        file.saving = this.folder.write(file.path, encodeText(next), overwrite ? null : file.hash ?? null);
        try {
            const { hash, ...stat } = await file.saving;
            Object.assign(file, { hash, stat, savedText: text, eol: next.eol,
                mixedEol: false, askEol: false, conflict: false, deleted: false });
        } catch (error) {
            if (error?.name !== 'FileChangedError') throw error;
            file.conflict = !error.deleted;
            file.deleted = error.deleted;
            this.view.changed();
            return false;
        } finally {
            file.saving = null;
        }
        if (!this.tabs.includes(file) && !this.isDirty(file)) this.files.delete(file.path);
        await this.keep();
        this.view.changed();
        return true;
    }

    async saveAll() {
        let left = 0;
        for (const file of [...this.files.values()]) {
            if (this.isDirty(file) && !await this.save(file)) left++;
        }
        return left;
    }

    /** Drop unsaved text and show what is on disk. */
    async revert(file) {
        const disk = await this._open(file.path);
        if (disk.kind) {
            this.files.delete(file.path);
            file.savedText = null;
        }
        Object.assign(file, disk, { savedText: disk.text, conflict: false, askEol: false, deleted: false });
        this.view.reloaded(file);
        await this.keep();
        this.view.changed();
    }

    async diskText(file) {
        const disk = await this._open(file.path);
        if (disk.kind) throw new Error('The file on disk is no longer text.');
        return disk.text;
    }

    async create(parent, name, { directory = false } = {}) {
        const path = joinPath(parent, checkName(name));
        await this.folder.create(path, { directory });
        if (parent) this.expanded.add(parent);
        if (directory) this.expanded.add(path);
        await this.sync();
        if (!directory) await this.openPath(path);
    }

    async rename(path, name) {
        const file = this.files.get(path) ?? this.tabs.find((tab) => tab.path === path);
        await file?.saving?.catch(() => {});
        const next = await this.folder.rename(path, name);
        if (file) {
            this.files.delete(path);
            Object.assign(file, { path: next, name: baseName(next) });
            if (!file.kind && !file.pending) this.files.set(next, file);
            this.view.removed(file);
        }
        await this.keep();
        await this.sync();
    }

    async discard(path, directory) {
        const trash = this.trash();
        const entries = await this.folder.collect(path);
        const saved = [];
        for (let at = 0; at < entries.length; at += 4) {
            saved.push(...await Promise.all(entries.slice(at, at + 4).map(async (entry) => entry.directory
                ? { path: entry.path, directory: true }
                : { path: entry.path, name: baseName(entry.path), ...await trash.storeFile(entry.file) })));
        }
        const drafts = [...this.files.values()].filter((file) => isInside(file.path, path) && this.isDirty(file))
            .map(({ path: at, text }) => ({ path: at, text }));
        // What Trash has of each open file. Newer text is not in the copy.
        const copied = new Map([...this.files.values()].map((file) => [file, file.text]));
        const newer = (file) => !file.kind && !file.pending && file.text !== copied.get(file)
            && (copied.has(file) || this.isDirty(file));
        let left = [];
        const removed = await trash.discard({
            module: 'core.ui',
            kind: 'folder-item',
            name: baseName(path),
            from: `${this.record.name}${parentPath(path) ? ` / ${parentPath(path).replaceAll('/', ' / ')}` : ''}`,
            ref: this.id,
            size: saved.reduce((sum, entry) => sum + (entry.size || 0), 0),
            icon: directory ? 'grid:folder' : 'grid:file',
            payload: { workspace: this.id, folder: this.record.name, path, entries: saved, drafts }
        }, async () => {
            if ([...this.files.values()].some((file) => isInside(file.path, path) && newer(file))) {
                throw changedMeanwhile(baseName(path));
            }
            left = await this.folder.remove(entries);
            return true;
        });
        for (const file of new Set([...this.files.values(), ...this.tabs])) {
            if (!isInside(file.path, path) || left.includes(file.path)) continue;
            if (newer(file)) {
                file.deleted = true;
                continue;
            }
            this.files.delete(file.path);
            Object.assign(file, { savedText: file.text, deleted: false });
            this.closeTab(file);
        }
        await this.keep();
        await this.sync();
        if (left.length) {
            throw new Error(`${left.length === 1 ? `“${baseName(left[0])}” is` : `${left.length} items are`} still in the folder. `
                + 'Your computer would not let Grid remove everything; a full copy is in Trash.');
        }
        return removed;
    }

    async restore({ path, entries, drafts = [] }, loadBlob) {
        if (!this.connected && !await this.connect(true)) {
            throw new Error(`Reconnect the folder “${this.record.name}” in Grid Editor first`);
        }
        const siblings = await this.folder.list(parentPath(path), { hidden: true }).catch(() => []);
        const taken = (name) => siblings.some((entry) => entry.name.toLowerCase() === name.toLowerCase());
        const directory = entries[0]?.directory === true;
        const root = taken(baseName(path))
            ? joinPath(parentPath(path), restoredName(baseName(path), taken, { keepExtension: !directory }))
            : path;
        const target = (from) => root + from.slice(path.length);
        for (const entry of entries) {
            if (entry.directory) await this.folder.folder(target(entry.path), { create: true });
            else {
                const blob = await loadBlob(entry.hash);
                if (!blob) throw new Error(`The saved copy of “${entry.name}” is missing`);
                await this.folder.write(target(entry.path), new Uint8Array(await blob.arrayBuffer()));
            }
        }
        for (let folder = parentPath(root); folder; folder = parentPath(folder)) this.expanded.add(folder);
        await this.sync();
        for (const draft of drafts) {
            const file = await this.openPath(target(draft.path));
            if (!file.kind) file.text = draft.text;
            this.view.reloaded(file);
        }
        if (!await this.keep() && drafts.length) {
            throw new Error(`“${root}” is back in the folder, but its unsaved text could not be kept. A full copy is still in Trash`);
        }
        this.view.changed();
        return root;
    }

    destroy() {
        super.destroy();
        this._observer?.disconnect();
    }
}
