// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { restoreDrafts } from './workspace.js';
import { DRAFTS_ID, FolderDatabase, WorkspaceStore } from './WorkspaceStore.js';
import { FolderFiles, checkName, encodeText } from './FolderFiles.js';
import { FolderSession, GridSession, changedMeanwhile } from './EditorSession.js';
import { EditorWindow } from './EditorWindow.js';
import { largePreview, readDocument } from './previews.js';
import { restoredName } from '../../storage/restoredName.js';
import { editorDatabaseName } from '../../../../core/editorDatabase.js';

const GRID_PORT = '312';

/**
 * The Grid Editor: workspaces, the sessions behind them and the windows that
 * show them. An open workspace is shown in exactly one window; those not moved
 * out are in the main one.
 */
export class GridEditor {
    constructor(grid, manager, viewers) {
        this.grid = grid;
        this.manager = manager;
        this.viewers = viewers;
        this.store = null;
        this.sessions = new Map();
        this.windows = new Set();
        this.main = null;
        this.placed = new Map(); // workspace id -> the extra window it is in
        this.closed = [];
        this.carried = null;
        this.folderError = null;
        this._destroyed = false;
    }

    get ui() { return this.grid.modules.get('core.ui')?.api; }
    trash = () => {
        const trash = this.grid.modules.get('core.storage')?.api?.trash;
        if (!trash) throw new Error('Trash is unavailable, so nothing was deleted.');
        return trash;
    };

    // --- Lifecycle ---

    _load() {
        if (this.store) return;
        const { grid } = this;
        const namespace = grid.modules.get('core.storage')?.manager?.namespace || 'grid';
        this.store = new WorkspaceStore(grid.storage, new FolderDatabase(editorDatabaseName(namespace)));
        this.store.load();
        this._flush = () => { for (const session of this.sessions.values()) void session.keep(); };
        window.addEventListener('pagehide', this._flush);
        this._look = () => {
            for (const win of this.windows) if (win.session?.connected) void win.session.sync();
        };
        window.addEventListener('focus', this._look);
        this._ready = this.store.loadFolders().catch((error) => {
            console.warn('[Grid Editor] Folders could not be loaded:', error);
            this.store.folderData = new Map();
            this.folderError = 'This browser could not read the folders you opened before.';
        }).then(() => {
            if (this._destroyed) return;
            for (const [id, state] of Object.entries(this.carried?.folders || {})) {
                const folder = this.store.folderData.get(id);
                if (folder) folder.state = state;
            }
            for (const win of this.windows) win.show(this.store.get(win.activeId)?.open ? win.activeId : null);
            this._connectShown();
        });
    }

    captureState() {
        if (!this.store) return this.carried;
        for (const session of this.sessions.values()) void session.keep();
        const grids = {};
        for (const [id, session] of this.sessions) {
            if (session.record.kind === 'grid') {
                grids[id] = { data: session.data, tabs: session.tabs, active: session.active };
            }
        }
        return {
            open: !!this.main,
            activeId: this.main?.activeId ?? this.store.active,
            // The names an older core.ui reads if it is reloaded into.
            drafts: grids[DRAFTS_ID]?.data,
            grids,
            folders: Object.fromEntries([...this.store.folderData || []].map(([id, folder]) => [id, folder.state])),
            windows: [...this.windows].filter((win) => win !== this.main).map((win) => ({
                activeId: win.activeId,
                ids: this.recordsFor(win).map((record) => record.id),
                x: parseFloat(win.win.el.style.left) || 0,
                y: parseFloat(win.win.el.style.top) || 0
            }))
        };
    }

    restore(state) {
        if (!state) return;
        this.carried = state.grids ? state : {
            ...state, grids: state.drafts ? { [DRAFTS_ID]: { data: state.drafts } } : {}
        };
        if (!state.open && !state.windows?.length) return;
        this._load();
        for (const { ids, activeId, x, y } of state.windows || []) {
            const win = this._window({ x, y, activeId });
            for (const id of ids) if (this.store.get(id)?.open) this.placed.set(id, win);
            win.show(activeId);
        }
        if (state.open) this._openMain(state.activeId);
    }

    destroy() {
        this._destroyed = true;
        for (const win of [...this.windows]) win.win.close();
        window.removeEventListener('pagehide', this._flush);
        window.removeEventListener('focus', this._look);
        for (const session of this.sessions.values()) session.destroy();
        this.sessions.clear();
        void this.store?.folders.close();
    }

    // --- Windows ---

    open(target) {
        this._load();
        if (this.main) this.main.win.activate();
        else {
            this._openMain(this.store.active);
            this._connectShown(true);
        }
        if (target) void this.main.openTargets([target]);
        return this.main.win;
    }

    _openMain(activeId) {
        this.main = this._window({ activeId });
        const mine = this.recordsFor(this.main);
        this.main.show(mine.some((record) => record.id === activeId) ? activeId : mine[0]?.id ?? null);
    }

    _window(options) {
        const win = new EditorWindow(this, options);
        this.windows.add(win);
        return win;
    }

    recordsFor(win) {
        return this.store.open().filter((record) => (this.placed.get(record.id) ?? this.main) === win);
    }

    renderAll() { for (const win of this.windows) win.render(); }

    // An extra window's workspaces go back to the main one, still open.
    windowClosed(win) {
        const ids = this.recordsFor(win).map((record) => record.id);
        for (const id of ids) {
            const session = this.sessions.get(id);
            Promise.resolve(session?.keep()).then((kept) => {
                if (kept === false) {
                    this.ui?.showNotification?.('Some unsaved text is in memory only. Reopen Grid Editor to save it.', 7000);
                }
            });
            this.placed.delete(id);
        }
        this.windows.delete(win);
        if (win === this.main) {
            this.store.active = win.activeId;
            this.main = null;
        }
        if (!this._destroyed) {
            this.store.save();
            this.main?.show(this.main.activeId ?? ids[0] ?? null);
        }
    }

    // --- Sessions ---

    session(id) {
        const existing = this.sessions.get(id);
        if (existing) return existing;
        const record = this.store.get(id);
        if (!record) return null;
        let session;
        if (record.kind === 'grid') {
            const carried = this.carried?.grids?.[id];
            session = new GridSession(record, this.store, { trash: this.trash, state: carried?.data && !carried.tabs
                ? restoreDrafts(carried.data) : carried?.data });
            if (carried?.tabs) Object.assign(session, { tabs: carried.tabs, active: carried.active });
        } else {
            const folder = this.store.folderData?.get(id);
            if (!folder) return null;
            session = new FolderSession(record, this.store, {
                trash: this.trash, folder: new FolderFiles(folder.handle), state: folder.state
            });
        }
        this.sessions.set(id, session);
        return session;
    }

    unsaved(record) { return this.sessions.get(record.id)?.unsaved ?? record.unsaved; }

    // Without a click a browser may only answer from memory. With one, ask
    // again only when the person switched the desktop question off.
    async _connect(win, fromClick) {
        const { session } = win;
        if (session?.record.kind !== 'folder' || session.connected) return;
        try {
            if (await win.connect(false) || !fromClick) return;
            const folders = globalThis.window?.gridDesktop?.folders;
            if (folders && (await folders.status()).ask === false) await win.connect(true);
        } catch (error) {
            console.warn('[Grid Editor] Could not reconnect a folder:', error);
            win.fail(error?.name === 'NotFoundError'
                ? new Error('This folder was moved, renamed or deleted. Open it again from its new place.') : error);
        }
    }

    _connectShown(fromClick = false) { for (const win of this.windows) void this._connect(win, fromClick); }

    // --- Workspace actions ---

    activate(id, win, { fromClick = false } = {}) {
        const record = this.store.get(id);
        if (!record) return;
        record.usedAt = Date.now();
        win.show(id);
        if (win === this.main) this.store.active = id;
        this.store.save();
        void this._connect(win, fromClick);
    }

    newWorkspace(win) {
        const names = new Set(this.store.records.map((record) => record.name));
        let name = 'Untitled';
        for (let count = 2; names.has(name); count++) name = `Untitled ${count}`;
        const record = this.store.add('grid', name);
        this._place(record.id, win);
        this.activate(record.id, win);
        win.workspaces.rename(record.id);
    }

    async openFolder(win) {
        const handle = await showDirectoryPicker({ id: 'grid-editor', mode: 'readwrite' });
        await this.addFolder(handle, win);
    }

    async addFolder(handle, win) {
        if (handle?.kind !== 'directory') throw new Error('This browser cannot open that folder.');
        await this._ready;
        for (const [id, folder] of this.store.folderData) {
            if (!await folder.handle.isSameEntry(handle)) continue;
            // Forgotten earlier but still named by Trash: it is wanted again.
            if (!this.store.get(id)) {
                this.store._removed.delete(id);
                this.store.records.push({ id, kind: 'folder', name: handle.name, open: false, usedAt: 0, unsaved: 0 });
                await this.store.saveFolder({ ...folder, hidden: false });
            }
            this.reopen(id, win);
            await win.connect(true);
            return;
        }
        const files = new FolderFiles(handle);
        if (!await files.permitted(true)) throw new Error('Grid was not allowed to use this folder.');
        const record = this.store.add('folder', handle.name);
        try {
            await this.store.saveFolder({ id: record.id, name: record.name, handle, state: {} });
        } catch (error) {
            console.warn('[Grid Editor] Could not remember the folder:', error);
            this.ui?.showNotification?.('This browser cannot remember the folder, so you will have to open it again next time.', 7000);
        }
        this._place(record.id, win);
        this.activate(record.id, win);
    }

    rename(id, name) {
        const record = this.store.get(id);
        if (!record || !name) return;
        record.name = name.slice(0, 60);
        this.store.save();
        this.sessions.get(id)?.keepSoon();
    }

    // Closing never asks and never loses anything: it only leaves the strip.
    async close(id) {
        const record = this.store.get(id);
        const win = this.placed.get(id) ?? this.main;
        const order = win ? this.recordsFor(win) : [];
        const at = order.indexOf(record);
        const session = this.sessions.get(id);
        const failed = () => this.ui?.showNotification?.(
            'This workspace could not be saved, so it stays open. Save or download its files first.', 7000);
        let kept = true;
        if (session) {
            record.unsaved = session.unsaved;
            kept = session.keep();
            this.carried = this.carried && { ...this.carried, grids: { ...this.carried.grids, [id]: undefined } };
            if (kept === false) {
                failed();
                return;
            }
        }
        record.open = false;
        record.usedAt = Date.now();
        this.placed.delete(id);
        this.closed = [...this.closed.filter((entry) => entry !== id), id];
        const next = order[at + 1] ?? order[at - 1] ?? null;
        if (win?.activeId === id) win.show(next?.id ?? null);
        if (session) win?.release(session);
        if (this.main) this.store.active = this.main.activeId;
        this.store.save();
        this.renderAll();
        // Out of sight at once, so nothing more is typed into it, but its
        // session lives until its text is stored. A folder's takes a moment.
        const stored = kept === true || await kept;
        const reopened = record.open || this._destroyed || this.sessions.get(id) !== session;
        if (!stored && !this._destroyed) {
            if (!record.open) this.reopen(id, this.windows.has(win) ? win : this.main);
            failed();
            return;
        }
        if (reopened) return;
        session?.destroy();
        this.sessions.delete(id);
        if (win && win !== this.main && this.windows.has(win) && !this.recordsFor(win).length) win.win.close();
        this.ui?.showNotification?.(`Closed “${record.name}”. Its files and unsaved text are kept.`, 6000, {
            label: 'Undo', onClick: () => this.reopen(id, this.windows.has(win) ? win : null, { fromClick: true })
        });
    }

    reopen(id, win, options) {
        const record = this.store.get(id);
        if (!record) return;
        if (!win) {
            this.open();
            win = this.main;
        }
        // Open, but in no window, once the main window was closed around it.
        const holder = record.open ? this.placed.get(id) ?? this.main : null;
        if (holder) {
            win = holder;
            win.win.activate();
        } else {
            record.open = true;
            this._place(id, win);
        }
        this.closed = this.closed.filter((entry) => entry !== id);
        this.activate(id, win, options);
    }

    reopenLast(win) {
        const id = this.closed.filter((entry) => this.store.get(entry)).at(-1);
        if (id) this.reopen(id, win, { fromClick: true });
        else win.message('No closed workspace to reopen');
    }

    _place(id, win) {
        if (win === this.main) this.placed.delete(id);
        else this.placed.set(id, win);
    }

    move(id, win, beforeId = null) {
        const record = this.store.get(id);
        if (!record || id === beforeId) return;
        // None once the main window was closed around it.
        const from = this.placed.get(id) ?? this.main;
        const records = this.store.records.filter((entry) => entry !== record);
        const at = beforeId ? records.findIndex((entry) => entry.id === beforeId) : records.length;
        records.splice(at < 0 ? records.length : at, 0, record);
        this.store.records = records;
        if (!from) this._place(id, win);
        else if (from !== win) {
            // Leave the old window first: a session draws in one place only.
            this.placed.set(id, win);
            const left = this.recordsFor(from);
            if (from.activeId === id) from.show(left[0]?.id ?? null);
            if (this.sessions.has(id)) from.release(this.sessions.get(id));
            this._place(id, win);
            if (!left.length && from !== this.main) from.win.close();
        }
        this.activate(id, win);
        this.renderAll();
    }

    detach(id, { x, y } = {}) {
        const from = this.placed.get(id) ?? this.main;
        if (from !== this.main && this.recordsFor(from).length === 1) return;
        const box = from.win.el.getBoundingClientRect();
        const win = this._window({ x: x ?? box.left + 40, y: y ?? box.top + 40, activeId: null });
        this.move(id, win);
        win.win.activate();
    }

    moveToMain(id) {
        this.open();
        this.move(id, this.main);
    }

    // --- Leaving Grid, or coming into it ---

    async saveToFolder(id, win) {
        const session = this.session(id);
        const handle = await showDirectoryPicker({ id: 'grid-editor', mode: 'readwrite' });
        const folder = new FolderFiles(handle);
        if (!await folder.permitted(true)) throw new Error('Grid was not allowed to use this folder.');
        const files = session.files.map(({ name, text }) => ({ name, text }));
        for (const { name } of files) {
            checkName(name);
            if (await folder.exists(name)) {
                throw new Error(`“${handle.name}” already contains “${name}”. Nothing was saved. Choose an empty folder.`);
            }
        }
        for (const { name, text } of files) await folder.write(name, encodeText({ text }));
        await this.addFolder(handle, win);
        this.ui?.showNotification?.(`Saved ${files.length} file${files.length === 1 ? '' : 's'} to “${handle.name}”. `
            + `The copy inside Grid is still in “${session.record.name}”.`, 7000);
    }

    async discardWorkspace(id) {
        const record = this.store.get(id);
        if (!record || record.kind !== 'grid' || id === DRAFTS_ID) return;
        const session = this.session(id);
        if (!session.keep()) throw new Error('This workspace could not be saved, so it was not deleted.');
        const { name } = record;
        const { files, tabs, active } = this.store.text(id);
        await this.trash().discard({
            module: 'core.ui', kind: 'workspace', name, from: 'Grid Editor', ref: id, icon: 'grid:folder',
            payload: { name, state: { files, tabs, active } }
        }, async () => {
            // Text typed during the copy may still be waiting to be kept.
            if (!session.keep() || record.name !== name
                || JSON.stringify(this.store.text(id).files) !== JSON.stringify(files)) throw changedMeanwhile(name);
            const win = record.open ? this.placed.get(id) ?? this.main : null;
            this.store.remove(id);
            record.open = false;
            if (win?.activeId === id) win.show(this.recordsFor(win)[0]?.id ?? null);
            win?.release(session);
            session.destroy();
            this.sessions.delete(id);
            this.placed.delete(id);
        });
        this.renderAll();
    }

    // Only Grid's memory of the folder goes. Its files are not touched.
    async forgetFolder(id, win) {
        const record = this.store.get(id);
        const unsaved = record && this.unsaved(record);
        if (!record || unsaved && !await this.ui?.confirm?.({
            title: 'Forget this folder?', confirmLabel: 'Forget folder', signal: win.signal,
            message: `“${record.name}” has unsaved text in ${unsaved} file${unsaved === 1 ? '' : 's'}. `
                + 'Forgetting the folder loses that text. The files on your computer stay as they are.'
        })) return;
        const keepHandle = this.trash().list().some((item) => item.module === 'core.ui' && item.ref === id);
        this.sessions.get(id)?.destroy();
        this.sessions.delete(id);
        await this.store.removeFolder(id, { keepHandle });
        this.renderAll();
    }

    // Copies always land in a workspace kept in Grid. Dropping something on a
    // real folder must not write to it.
    async openTarget({ file, record, localFile, entityId }, win) {
        const { modules } = this.grid;
        let blob = file;
        let meta = file;
        if (!file) {
            meta = record
                ? modules.get('core.inventory')?.api?.getItems(record.path)
                    .find((item) => item.cid === record.cid && !item.isDirectory && item.itemType !== 'module')
                : localFile || modules.get('core.entities')?.api?.get(entityId)?.data;
            if (!meta?.name) throw new Error('File unavailable.');
            const files = () => modules.get('core.files')?.api;
            const id = entityId ?? null;
            const size = await files()?.getAuthoritativeFileSize(id, meta) ?? meta.size;
            if (win.signal.aborted) return;
            if (size >= 256 * 1024 * 1024) {
                this._copies(win).select(largePreview(meta, size, files()));
                win.render();
                return;
            }
            blob = await files()?.ensureBlob(id, meta);
        }
        const opened = await readDocument(blob, meta);
        if (win.signal.aborted) return;
        const session = this._copies(win);
        if (opened.kind) session.select(opened);
        else session.add(opened.name, opened.text);
        win.browsing = false;
        win.render();
        win.code?.focus();
    }

    _copies(win) {
        if (win.session?.record.kind !== 'grid') {
            const drafts = this.store.get(DRAFTS_ID);
            if (!drafts.open) drafts.open = true;
            const holder = this.placed.get(DRAFTS_ID) ?? this.main;
            if (holder !== win) this.move(DRAFTS_ID, win);
            else this.activate(DRAFTS_ID, win);
        }
        return win.session;
    }

    async restoreTrashItem(item, payload) {
        this._load();
        await this._ready;
        if (item.kind === 'workspace') {
            const names = (name) => this.store.records.some((record) => record.name === name);
            const record = this.store.add('grid', names(payload.name) ? restoredName(payload.name, names) : payload.name);
            record.open = false;
            try {
                this.store.saveText(record.id, payload.state);
                this.store.save();
            } catch (error) {
                this.store.undoAdd(record);
                throw error;
            }
            this.reopen(record.id, this.main);
            return { message: `Restored the workspace “${record.name}”` };
        }
        if (item.kind === 'draft') {
            const id = this.store.get(payload.workspace)?.kind === 'grid' ? payload.workspace : DRAFTS_ID;
            const file = this.session(id).restore(payload);
            return { message: `Restored “${file.name}” to ${this.store.get(id).name}` };
        }
        if (item.kind !== 'folder-item') return null;
        const folder = this.store.folderData.get(payload.workspace);
        if (!folder) {
            throw new Error(`Grid no longer knows the folder “${payload.folder}”. Open it in Grid Editor and try again`);
        }
        const { loadBlob } = this.grid.modules.get('core.storage').api;
        const record = this.store.get(payload.workspace);
        const session = record ? this.session(record.id) : new FolderSession(
            { id: folder.id, kind: 'folder', name: folder.name, unsaved: 0 },
            this.store, { trash: this.trash, folder: new FolderFiles(folder.handle), state: folder.state });
        let path;
        try {
            path = await session.restore(payload, loadBlob);
        } finally {
            if (!record) session.destroy();
        }
        return { message: `Restored “${path}” to the folder “${folder.name}”` };
    }

    // Browsers keep folders per address, and Grid's port is part of it.
    portNotice() {
        const { port } = globalThis.location || {};
        if (!globalThis.window?.gridDesktop || !port || port === GRID_PORT || this.store.folderData?.size) return null;
        return `Grid is on port ${port} because ${GRID_PORT} was busy. Folders opened there are not listed here.`;
    }
}
