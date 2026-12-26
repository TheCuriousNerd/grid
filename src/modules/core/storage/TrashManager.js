// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
/**
 * One Trash for all of Grid.
 *
 * The rule everything here serves: the copy is durable and has been read back
 * BEFORE the owner removes its original. A crash between the two leaves an
 * extra Trash entry, never a missing item.
 *
 * `trash.json` holds a small record per item. What was deleted lives in the
 * content-addressed blob store as one JSON payload, plus any file bytes the
 * payload names. Both are listed in the record as `{ hash }`, because blob GC
 * keeps what persisted documents reference and cannot look inside a payload.
 */
export const TRASH_FILE = 'trash.json';
export const TRASH_VERSION = 1;
export const TRASH_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000;
const COMPARE_BYTES = 4 * 1024 * 1024;
const HASH = /^[a-f0-9]{64}$/;

// Every file named anywhere in a value, once each, with enough of its own
// description for the Local Files list to name it.
function collectAssets(root) {
    const found = new Map();
    const pending = [root];
    while (pending.length) {
        const value = pending.pop();
        if (typeof value.hash === 'string' && HASH.test(value.hash) && !found.get(value.hash)?.name) {
            const asset = { hash: value.hash };
            for (const key of ['name', 'mimeType']) {
                if (typeof value[key] === 'string' && value[key]) asset[key] = value[key].slice(0, 200);
            }
            if (Number.isSafeInteger(value.size) && value.size >= 0) asset.size = value.size;
            found.set(value.hash, asset);
        }
        for (const child of Object.values(value)) {
            if (child && typeof child === 'object') pending.push(child);
        }
    }
    return [...found.values()];
}

const text = (value, fallback, limit = 200) =>
    (typeof value === 'string' && value.trim() ? value.trim() : fallback).slice(0, limit);

const usable = (item) => !!item && typeof item.id === 'string' && typeof item.module === 'string'
    && typeof item.kind === 'string' && Number.isFinite(item.deletedAt) && HASH.test(item.payload?.hash || '');

export class TrashManager {
    constructor(grid, storage, { now = () => Date.now() } = {}) {
        this.grid = grid;
        this.storage = storage;
        this.now = now;
        this.items = [];
        // Until the document has been read, nobody may write it or let GC run
        // on the assumption that it is empty.
        this.readable = false;
        this.destroyed = false;
        this._queue = Promise.resolve();
        this._timer = null;
        this._restoring = new Set();
        // Restored by their owner, but still listed because Trash could not be
        // saved afterwards. Trying again must not restore them a second time.
        this._restored = new Map();
    }

    async load() {
        await this._run(async () => { await this._read(); }).catch((error) =>
            console.warn('[Trash]', error.message));
        return this.readable;
    }

    start() {
        const sweep = () => void this.sweep().catch((error) => console.warn('[Trash] Clean-up failed:', error));
        sweep();
        this._timer = setInterval(sweep, SWEEP_INTERVAL_MS);
        this._timer.unref?.();
    }

    destroy() {
        this.destroyed = true;
        clearInterval(this._timer);
    }

    list() {
        return this.items.filter(usable)
            .map((item) => structuredClone(item))
            .sort((a, b) => b.deletedAt - a.deletedAt);
    }

    // null vetoes the whole GC pass: an unreadable Trash is not an empty one.
    collectHashes(keep = new Set()) {
        if (!this.readable) return null;
        for (const { hash } of collectAssets(this.items)) keep.add(hash);
        return keep;
    }

    // Another Grid window on the same profile owns the same document, so every
    // change re-reads it under a lock shared by all of them.
    _run(work) {
        const locked = () => globalThis.navigator?.locks?.request
            ? navigator.locks.request(`grid-trash:${this.storage.namespace || 'grid'}`, work)
            : work();
        const result = this._queue.then(locked, locked);
        this._queue = result.catch(() => {});
        return result;
    }

    async _read() {
        const result = await this.storage._readFileResult(TRASH_FILE);
        const content = result?.content;
        if (!result?.ok) {
            this.readable = false;
            throw new Error('Trash could not be read');
        }
        if (content !== null && (!Array.isArray(content?.items) || content.version > TRASH_VERSION)) {
            this.readable = false;
            throw new Error(content?.version > TRASH_VERSION
                ? 'Trash was saved by a newer version of Grid'
                : 'Trash is damaged and was left unchanged');
        }
        this.items = content?.items ?? [];
        this.readable = true;
    }

    async _change(next) {
        await this._read();
        const items = next(this.items);
        if (items === this.items) return;
        const result = await this.storage.saveFile(TRASH_FILE, { version: TRASH_VERSION, items });
        if (!result || result.error) throw new Error(result?.error || 'Trash could not be saved');
        this.items = items;
        if (!this.destroyed) this.grid.modules.emit('trash:changed', { count: items.length });
    }

    /** Store bytes named by a later `discard`, proving they can be read back. */
    async storeFile(blob) {
        const stored = await this.storage.storeBlob(blob, { origin: 'owned' });
        if (!HASH.test(stored?.hash || '')) throw new Error('Trash could not save a copy');
        const copy = await this.storage.loadBlob(stored.hash);
        if (!copy || copy.size !== blob.size) throw new Error('Trash could not verify its copy');
        // In pieces, so a large file is never held in memory twice over.
        for (let at = 0; at < blob.size; at += COMPARE_BYTES) {
            const [a, b] = (await Promise.all([blob, copy]
                .map((source) => source.slice(at, at + COMPARE_BYTES).arrayBuffer())))
                .map((buffer) => new Uint8Array(buffer));
            if (a.some((byte, index) => byte !== b[index])) throw new Error('Trash could not verify its copy');
        }
        return { hash: stored.hash, size: blob.size };
    }

    /**
     * Move things into Trash: copy, verify, then let the owner remove its
     * original. `remove` returns false or throws when the original is still
     * there, and the copies are dropped again so nothing is listed twice.
     *
     * Each entry is `{ module, kind, name, from, ref, size, icon, payload }`.
     * `module` restores it later through `api.restoreTrashItem(item, payload)`,
     * possibly in a newer version. `ref` is the owner's own short identifier.
     */
    async discard(entries, remove) {
        const copies = [];
        for (const entry of [entries].flat()) copies.push(await this._copy(entry));
        await this._run(() => this._change((items) => [...items, ...copies]));
        const ids = copies.map((item) => item.id);
        let removed = false;
        try {
            removed = await remove() !== false;
        } finally {
            if (!removed) {
                await this.empty(ids).catch((error) => console.warn('[Trash] Spare copy left behind:', error));
            }
        }
        if (removed) this.grid.modules.emit('trash:moved', { items: structuredClone(copies) });
        return removed;
    }

    async _copy({ module, kind, name, from = '', ref = null, size = 0, icon = null, payload }) {
        if (typeof module !== 'string' || !module || typeof kind !== 'string' || !kind) {
            throw new TypeError('Trash items need a module and a kind');
        }
        const label = text(name, 'Untitled');
        const stored = await this.storeFile(new Blob([JSON.stringify(payload)], { type: 'application/json' }));
        return {
            id: crypto.randomUUID(),
            module,
            kind,
            name: label,
            from: text(from, ''),
            ref: ['string', 'number'].includes(typeof ref) ? ref : null,
            icon: typeof icon === 'string' ? icon : null,
            deletedAt: this.now(),
            size: Number.isFinite(size) && size > 0 ? size : stored.size,
            payload: { ...stored, name: `${label} (Trash)`, mimeType: 'application/json' },
            assets: collectAssets(payload)
        };
    }

    async restore(id) {
        if (this._restoring.has(id)) throw new Error('This item is already being restored');
        this._restoring.add(id);
        try {
            const locks = globalThis.navigator?.locks;
            if (!locks?.request) return await this._restore(id);
            // Per item, not the lock around the document: an owner may wait for
            // an answer, and the rest of Trash has to keep working meanwhile.
            const name = `grid-trash:${this.storage.namespace || 'grid'}:${id}`;
            return await locks.request(name, { ifAvailable: true }, async (lock) => {
                if (!lock) throw new Error('This item is being restored in another Grid window');
                return await this._restore(id);
            });
        } finally {
            this._restoring.delete(id);
        }
    }

    async _restore(id) {
        let outcome = this._restored.get(id);
        if (!outcome) {
            await this._run(() => this._read());
            const item = this.items.find((entry) => entry.id === id);
            if (!usable(item)) throw new Error('This item is no longer in Trash');
            const blob = await this.storage.loadBlob(item.payload.hash);
            if (!blob) throw new Error('The saved copy is missing');
            const payload = JSON.parse(await blob.text());
            const owner = this.grid.modules.get(item.module)?.api;
            if (typeof owner?.restoreTrashItem !== 'function') {
                throw new Error('The part of Grid that can restore this is not running');
            }
            // The owner reports success only once its own save is durable; a
            // throw leaves the item here to try again.
            const result = await owner.restoreTrashItem(structuredClone(item), payload);
            if (!result) throw new Error('This item could not be restored');
            outcome = { name: item.name, message: typeof result.message === 'string' ? result.message : null };
            this._restored.set(id, outcome);
        }
        try {
            await this.remove(id);
        } catch (error) {
            throw new Error(`It was restored, but it is still listed in Trash: ${error.message}`);
        }
        this._restored.delete(id);
        return outcome;
    }

    async remove(id) {
        let removed = false;
        await this._run(() => this._change((items) => {
            const kept = items.filter((item) => item.id !== id);
            removed = kept.length !== items.length;
            return removed ? kept : items;
        }));
        return removed;
    }

    // Only the items the person was shown. Something another window added
    // while the question was open stays.
    async empty(ids) {
        const chosen = new Set(ids);
        let removed = 0;
        await this._run(() => this._change((items) => {
            const kept = items.filter((item) => !chosen.has(item.id) || this._restoring.has(item.id));
            removed = items.length - kept.length;
            return removed ? kept : items;
        }));
        return removed;
    }

    async sweep() {
        if (this.destroyed) return 0;
        const cutoff = this.now() - TRASH_RETENTION_MS;
        let removed = 0;
        await this._run(() => this._change((items) => {
            const kept = items.filter((item) => !usable(item) || item.deletedAt > cutoff
                || this._restoring.has(item.id));
            removed = items.length - kept.length;
            return removed ? kept : items;
        }));
        return removed;
    }
}
