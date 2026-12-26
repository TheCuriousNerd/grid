// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { DRAFT_KEY, MAX_BYTES, restoreDrafts } from './workspace.js';

/**
 * Which workspaces exist, and what is kept for each.
 *
 * Text kept in Grid lives in the profile's `grid.storage`. A folder's handle
 * can only be kept in IndexedDB, so folders and their unsaved text live there.
 * The list itself is small and sits beside the drafts.
 */
export const DRAFTS_ID = 'drafts';
export const LIST_KEY = 'grid-editor.workspaces.v1';
export const MAX_GRID_BYTES = 4 * MAX_BYTES;
const LIST_VERSION = 1;
const textKey = (id) => id === DRAFTS_ID ? DRAFT_KEY : `grid-editor.workspace.${id}`;
const bytes = (value) => new Blob([JSON.stringify(value)]).size;

const validRecord = (record) => typeof record?.id === 'string' && /^[\w-]{1,64}$/.test(record.id)
    && ['grid', 'folder'].includes(record.kind) && typeof record.name === 'string';

export class FolderDatabase {
    constructor(name, factory = globalThis.indexedDB) {
        this.name = name;
        this.factory = factory;
        this._opening = null;
    }

    _open() {
        return this._opening ??= new Promise((resolve, reject) => {
            if (!this.factory) throw new Error('This browser cannot remember folders.');
            const request = this.factory.open(this.name, 1);
            request.onupgradeneeded = () => request.result.createObjectStore('folders', { keyPath: 'id' });
            request.onerror = () => reject(request.error);
            request.onsuccess = () => {
                const database = request.result;
                // Deleting the profile must not wait for this window.
                const forget = () => { database.close(); this._opening = null; };
                database.onversionchange = forget;
                database.onclose = forget;
                resolve(database);
            };
        }).catch((error) => { this._opening = null; throw error; });
    }

    async _run(mode, work) {
        const database = await this._open();
        return await new Promise((resolve, reject) => {
            const transaction = database.transaction('folders', mode);
            const request = work(transaction.objectStore('folders'));
            transaction.oncomplete = () => resolve(request.result);
            transaction.onerror = transaction.onabort = () => reject(transaction.error);
        });
    }

    all() { return this._run('readonly', (store) => store.getAll()); }
    // `merge` sees what is stored now, in the same transaction as the write.
    put(record, merge = null) {
        return this._run('readwrite', (store) => {
            if (!merge) return store.put(record);
            const request = store.get(record.id);
            request.onsuccess = () => store.put(merge(request.result));
            return request;
        });
    }
    delete(id) { return this._run('readwrite', (store) => store.delete(id)); }
    async close() {
        const opening = this._opening;
        this._opening = null;
        (await opening?.catch(() => null))?.close();
    }
}

export class WorkspaceStore {
    constructor(storage, folders) {
        this.storage = storage;
        this.folders = folders;
        this.records = [];
        this.active = DRAFTS_ID;
        // Records removed here, so merging with another window's list does not
        // bring them back.
        this._removed = new Set();
        this._sizes = new Map();
        // id -> { id, name, handle, state, hidden }, once read. Null until then.
        this.folderData = null;
    }

    load() {
        const saved = this.storage.get(LIST_KEY);
        this.records = (Array.isArray(saved?.list) ? saved.list : []).filter(validRecord)
            .map(({ id, kind, name, open, usedAt, unsaved }) =>
                ({ id, kind, name, open: open === true, usedAt: Number(usedAt) || 0, unsaved: Number(unsaved) || 0 }));
        if (!this.get(DRAFTS_ID)) {
            this.records.unshift({ id: DRAFTS_ID, kind: 'grid', name: 'Drafts', open: true, usedAt: 0, unsaved: 0 });
        }
        this.active = this.get(saved?.active)?.open ? saved.active : null;
        return this.records;
    }

    // Folder handles arrive later than the list, and are the authority on
    // which folders exist: a list lost with the browser's preferences comes
    // back from them, and one without a handle has nothing left to open.
    async loadFolders() {
        const saved = await this.folders.all();
        const byId = this.folderData = new Map(saved.map((folder) => [folder.id, folder]));
        for (const folder of saved) {
            if (folder.hidden || this.get(folder.id)) continue;
            this.records.push({ id: folder.id, kind: 'folder', name: folder.name, open: false,
                usedAt: 0, unsaved: folder.state?.drafts?.length || 0 });
        }
        this.records = this.records.filter((record) => record.kind !== 'folder' || byId.has(record.id));
    }

    // In memory first: closing and reopening must not depend on the write.
    // Unsaved text stored by another Grid window, for files this one never
    // kept text for (`owned`), is carried over instead of overwritten.
    async saveFolder(folder, owned = null) {
        this.folderData?.set(folder.id, folder);
        await this.folders.put(folder, owned && ((stored) => {
            const drafts = folder.state.drafts;
            const others = (stored?.state?.drafts || [])
                .filter(({ path }) => !owned.has(path) && !drafts.some((draft) => draft.path === path));
            return { ...folder, state: { ...folder.state, drafts: [...drafts, ...others] } };
        }));
    }

    // `keepHandle` when Trash may still have to put something back there.
    async removeFolder(id, { keepHandle = false } = {}) {
        const folder = this.folderData?.get(id);
        this.remove(id);
        if (keepHandle && folder) await this.saveFolder({ ...folder, hidden: true });
        else {
            this.folderData?.delete(id);
            await this.folders.delete(id);
        }
    }

    get(id) { return this.records.find((record) => record.id === id) || null; }

    open() { return this.records.filter((record) => record.open); }

    recent() {
        return this.records.filter((record) => !record.open).sort((a, b) => b.usedAt - a.usedAt);
    }

    save() {
        // A second Grid window keeps its own list. Carry over what it added.
        for (const record of this.storage.get(LIST_KEY)?.list || []) {
            if (validRecord(record) && !this.get(record.id) && !this._removed.has(record.id)) {
                this.records.push({ ...record, open: false });
            }
        }
        this.storage.set(LIST_KEY, { version: LIST_VERSION, active: this.active, list: this.records });
    }

    add(kind, name) {
        const record = { id: crypto.randomUUID(), kind, name, open: true, usedAt: Date.now(), unsaved: 0 };
        this.records.push(record);
        return record;
    }

    remove(id) {
        if (id === DRAFTS_ID) return;
        const { records } = this;
        this._removed.add(id);
        this.records = records.filter((record) => record.id !== id);
        // The list first: text without an entry is only wasted space, but an
        // entry without its text is a lost workspace.
        try {
            this.save();
        } catch (error) {
            this._removed.delete(id);
            this.records = records;
            throw error;
        }
        this._dropText(id);
    }

    // Text that cannot be cleared is only wasted space.
    _dropText(id) {
        this._sizes.delete(id);
        try {
            this.storage.remove(textKey(id));
        } catch (error) {
            console.warn('[Grid Editor] Could not clear a removed workspace:', error);
        }
    }

    // Take back a workspace that never reached the saved list.
    undoAdd(record) {
        this.records = this.records.filter((entry) => entry !== record);
        this._dropText(record.id);
    }

    text(id) {
        const saved = this.storage.get(textKey(id));
        return id === DRAFTS_ID ? restoreDrafts(saved) : restoreDrafts(saved ?? { files: [], tabs: [] });
    }

    saveText(id, state) {
        const size = bytes(state);
        if (size > 2 * MAX_BYTES) throw new Error('This workspace exceeds 1 MiB. Save it to a folder or download a copy.');
        let total = size;
        for (const record of this.records) {
            if (record.kind !== 'grid' || record.id === id || record.id === DRAFTS_ID) continue;
            if (!this._sizes.has(record.id)) {
                this._sizes.set(record.id, bytes(this.storage.get(textKey(record.id)) ?? null));
            }
            total += this._sizes.get(record.id);
        }
        // Browsers give all of Grid's settings a few megabytes together.
        if (id !== DRAFTS_ID && total > MAX_GRID_BYTES) {
            throw new Error('Workspaces kept in Grid can hold 2 MiB together. Save one to a folder first.');
        }
        this.storage.set(textKey(id), state);
        this._sizes.set(id, size);
    }
}
