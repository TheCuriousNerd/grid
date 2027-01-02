// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { getSpaceUserRestriction, allowSpaceUserAction } from '../spaces/SpaceUserPolicy.js';
import {
    disableImportedChildBobbing,
    getDefaultModelUpAxis,
    getPortableModelUpAxis,
    isGifType,
    normalizeAnimationSpeed,
    resolveMimeType
} from '../files/FileTypeSupport.js';
import { planBatchPlacement } from '../entities/BatchPlacement.js';
import { restoredName } from '../storage/restoredName.js';
import { normalizeFolderColor } from './FolderColor.js';
import {
    applySpawnData,
    applySpawnVector,
    hasSpawnVector,
    normalizeSpawnDefaults
} from './SpawnDefaults.js';

/**
 * InventoryManager - a per-user, cross-space stash of files, folders, and
 * inert module-chip records.
 *
 * File and folder items use the same child-metadata shape as DirectoryEntity children
 * ({ cid, name, isDirectory, size, mimeType, modelUpAxis, loopAnimation,
 * autoplay, animationSpeed, volume, showBezel, movementLocked, selectionSurface, visible, hash, lastModified,
 * children, origin }), so
 * world folders and the inventory can exchange contents
 * losslessly: capturing a world entity stores its metadata here and removes
 * the entity; placing an item spawns an identical entity back into the
 * space. Bytes stay in the content-addressed blob store throughout — the
 * inventory only holds references, and FileManager's blob GC keeps every
 * hash referenced by a saved inventory file. Module records are data only:
 * placing one creates a core:module chip and never evaluates its source.
 *
 * Persistence: one JSON file per user identity (inventory_<key>.json) via
 * core.storage. Saves are immediate, not debounced — a captured entity is
 * already gone from the world, so its metadata must not sit only in memory.
 */
export class InventoryManager {
    constructor(grid) {
        this.grid = grid;
        this.items = [];
        this.prefs = { sortBy: 'name', sortDir: 'asc', view: 'grid' };
        // User setting (Cyberdeck → Settings → General → Inventory): when true,
        // dragging across the Inventory boundary copies by default and Alt
        // moves instead — the reverse of the normal move/Alt-copy semantics.
        this.copyOnDragOut = true;
        this.loaded = false;
        this._saving = Promise.resolve();
    }

    async init(previousState = null) {
        this.grid.modules.get('core.storage')?.api?.getUserSettings?.()
            .then((s) => {
                this.copyOnDragOut = s?.inventoryCopyOnDragOut !== false;
            })
            .catch(() => {});

        if (previousState?.items) {
            // Hot reload: adopt the carried store instead of re-reading disk.
            this.items = previousState.items;
            this.prefs = { ...this.prefs, ...previousState.prefs };
            // A replacement must not overtake cleanup of a cancelled import
            // that is still persisting through the previous manager.
            this._saving = previousState.saving || this._saving;
            this.loaded = true;
            return;
        }

        const stored = await this.grid.modules.get('core.storage')?.api?.readFile?.(this._storeFilename());
        if (stored && Array.isArray(stored.items)) {
            this.items = stored.items;
            this.prefs = { ...this.prefs, ...stored.prefs };
        }
        this.loaded = true;
        console.log(`[Inventory] Loaded ${this.items.length} root item(s)`);
    }

    destroy() {
        // Revoke pending imports. Reload carries their save/cleanup queue so
        // the replacement cannot overtake a write already in flight.
        this.loaded = false;
    }

    _storeFilename() {
        const key = this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey || '';
        const safe = key.replace(/[^a-zA-Z0-9]/g, '').slice(0, 16) || 'default';
        return `inventory_${safe}.json`;
    }

    // Resolves false when the write did not land.
    async _save() {
        // Serialize saves so rapid mutations can't interleave file writes.
        const write = this._saving.then(async () => {
            const result = await this.grid.modules.get('core.storage')?.api?.saveFile?.(this._storeFilename(), {
                version: 1,
                prefs: this.prefs,
                items: this.items
            });
            return !!result && !result.error;
        }).catch((e) => {
            console.warn('[Inventory] Save failed:', e);
            return false;
        });
        this._saving = write;
        return await write;
    }

    _changed() {
        this.grid.modules.emit('inventory:changed', {});
        return this._save();
    }

    // --- Store queries ---

    // Resolve a folder by path (array of cids from the root; [] = root).
    // Returns { name, children } or null if the path no longer exists.
    resolveFolder(path = []) {
        let node = { name: 'Inventory', children: this.items };
        for (const cid of path) {
            const next = (node.children || []).find((c) => c.cid === cid);
            if (!next || !next.isDirectory) return null;
            if (!Array.isArray(next.children)) next.children = [];
            node = next;
        }
        return node;
    }

    // Breadcrumb records for a path: [{ cid: null, name: 'Inventory' }, ...].
    listPath(path = []) {
        const crumbs = [{ cid: null, name: 'Inventory' }];
        let children = this.items;
        for (const cid of path) {
            const next = (children || []).find((c) => c.cid === cid);
            if (!next) break;
            crumbs.push({ cid, name: next.name || 'Folder' });
            children = next.children;
        }
        return crumbs;
    }

    // Longest prefix of `path` that still resolves (folders may be deleted
    // or moved while a window is showing them).
    nearestValidPath(path = []) {
        const valid = [];
        let children = this.items;
        for (const cid of path) {
            const next = (children || []).find((c) => c.cid === cid && c.isDirectory);
            if (!next) break;
            valid.push(cid);
            children = next.children || [];
        }
        return valid;
    }

    countItems(path = []) {
        return this.resolveFolder(path)?.children?.length || 0;
    }

    // --- Mutations (each persists and notifies) ---

    async setPref(key, value) {
        this.prefs[key] = value;
        await this._changed();
    }

    async addItems(metas, path = [], index = null) {
        const folder = this.resolveFolder(path);
        if (!folder) return false;
        const at = index === null || index < 0 || index > folder.children.length
            ? folder.children.length : index;
        folder.children.splice(at, 0, ...metas);
        await this._changed();
        return true;
    }

    async addFile(file, path = [], options = {}) {
        const isCurrent = this._importContext();
        const stored = await this.grid.modules.get('core.files')?.api?.storeFile?.(file, options);
        if (!stored?.hash) return null;
        const meta = {
            ...stored,
            cid: crypto.randomUUID(),
            isDirectory: false,
            addedAt: Date.now()
        };
        return await this._addStoredItem(meta, path, isCurrent) ? meta : null;
    }

    // Whether this manager still owns the Inventory it had when an import
    // began. Storing bytes can take minutes; a reload or profile switch in the
    // meantime must not let a retired manager write to its successor's store.
    _importContext() {
        const filename = this._storeFilename();
        return () => this.loaded !== false && this._storeFilename() === filename;
    }

    // Returns false, leaving nothing behind, when the item could not be saved.
    async _addStoredItem(meta, path, isCurrent) {
        try {
            // The folder may have been moved or deleted while a large file
            // stored, so find where it goes only when writing.
            await this._recordStoredItem(meta, () => this.nearestValidPath(path), () => {
                if (!isCurrent()) throw new Error('Inventory changed during the import');
            });
            return true;
        } catch (error) {
            console.warn(`[Inventory] Could not add ${meta.name}:`, error?.message || error);
            return false;
        }
    }

    // Store a folder from the user's computer, subfolders included. Returns
    // { meta, stats } or null when nothing was added.
    async addDirectory(entry, path = []) {
        const isCurrent = this._importContext();
        let meta = null;
        const result = await this.grid.modules.get('core.files')?.api
            ?.storeDirectory?.(entry, async ({ name, children }) => {
                meta = {
                    cid: crypto.randomUUID(),
                    name: name || 'Folder',
                    isDirectory: true,
                    origin: 'imported',
                    addedAt: Date.now(),
                    children
                };
                return await this._addStoredItem(meta, path, isCurrent);
            });
        return result ? { meta, stats: result.stats } : null;
    }

    // Guarded import for asynchronous authoring clients. Bytes may finish
    // storing after cancellation, but an old session cannot add them to a
    // replacement profile's Inventory. Queue the final check with persistence.
    async importAssetFile(file, path = [], { signal, isCurrent } = {}) {
        const users = () => this.grid.modules.get('core.users')?.api;
        const owner = users()?.getCurrentUser?.()?.publicKey;
        const storage = this.grid.modules.get('core.storage')?.api;
        const saveFile = storage?.saveFile;
        const files = this.grid.modules.get('core.files')?.api;
        const items = this.items, filename = this._storeFilename();
        const current = () => !!owner && this.loaded && this.items === items && !signal?.aborted &&
            users()?.getCurrentUser?.()?.publicKey === owner &&
            this.grid.modules.get('core.storage')?.api === storage && this.grid.modules.get('core.files')?.api === files &&
            storage?.saveFile === saveFile &&
            (!isCurrent || isCurrent() === true);
        const check = () => { if (!current()) throw new Error('Asset import context changed'); };
        if (!Array.isArray(path) || path.length > 32 || path.some(id => typeof id !== 'string' || !id)) throw new Error('Invalid Inventory folder path');
        check();
        if (typeof files?.storeFile !== 'function' || typeof saveFile !== 'function') throw new Error('Asset import storage is unavailable');
        const stored = await files.storeFile(file);
        check();
        if (!stored?.hash) throw new Error('Asset import did not store a file');
        const meta = { ...stored, cid: crypto.randomUUID(), isDirectory: false, addedAt: Date.now() };
        return await this._recordStoredItem(meta, () => path, check);
    }

    // Add one item whose bytes are already stored, showing it only once it is
    // saved. `check` throws when the caller's context is gone; `pathNow` names
    // the folder at the moment of writing. A failed save leaves no trace.
    async _recordStoredItem(meta, pathNow, check) {
        const items = this.items;
        const filename = this._storeFilename();
        const storage = this.grid.modules.get('core.storage')?.api;
        const saveFile = storage?.saveFile;
        const operation = this._saving.catch(() => {}).then(async () => {
            check();
            const path = pathNow();
            const folder = this.resolveFolder(path);
            if (!folder) throw new Error('The Inventory folder no longer exists');
            const snapshot = () => JSON.parse(JSON.stringify({ version: 1, prefs: this.prefs, items }));
            const failed = result => result == null || result === false || result.error || result.success === false;
            let committed = false;
            try {
                // Keep the candidate out of live state until its write and
                // context checks finish, including across Inventory reloads.
                const candidate = snapshot();
                let children = candidate.items;
                for (const cid of path) children = children.find(item => item.cid === cid).children;
                children.push(meta);
                check();
                const saved = await saveFile.call(storage, filename, candidate);
                if (failed(saved)) throw new Error('Asset import could not save Inventory');
                committed = true;
                check();
                if (this.resolveFolder(path)?.children !== folder.children) throw new Error('The Inventory folder no longer exists');
            } catch (error) {
                if (committed) {
                    try {
                        // The successful write may have outlived its authority.
                        // Restore the original document before releasing the
                        // save queue, preserving unrelated in-memory edits.
                        const restored = await saveFile.call(storage, filename, snapshot());
                        if (failed(restored)) throw new Error('Inventory restore was rejected');
                    } catch (cause) {
                        throw new Error('Asset import could not restore Inventory after cancellation', { cause });
                    }
                }
                throw error;
            }
            folder.children.push(meta);
            this.grid.modules.emit('inventory:changed', {});
            return meta;
        });
        this._saving = operation.catch(() => {});
        return await operation;
    }

    // Resolve HTML drag payload records to local file bytes without exposing
    // the inventory's mutable metadata objects. Import targets use copy
    // semantics; reading a file never removes it from the stash.
    async readFiles(records = []) {
        const files = [];
        const seen = new Set();
        for (const record of records) {
            const key = `${JSON.stringify(record?.path || [])}:${record?.cid || ''}`;
            if (seen.has(key)) continue;
            seen.add(key);
            const folder = this.resolveFolder(record?.path || []);
            const meta = folder?.children?.find((item) => item.cid === record?.cid);
            if (!meta || meta.isDirectory) continue;
            const blob = await this.ensureItemBlob(meta);
            if (!blob) continue;
            files.push({ meta: JSON.parse(JSON.stringify(meta)), blob });
        }
        return files;
    }

    // Remove items by cid; returns the removed metas (with their original
    // indices) so callers can restore them for undo.
    async removeItems(cids, path = []) {
        const folder = this.resolveFolder(path);
        if (!folder) return [];
        const wanted = new Set(cids);
        const removed = [];
        for (let i = folder.children.length - 1; i >= 0; i--) {
            if (wanted.has(folder.children[i].cid)) {
                removed.unshift({ meta: folder.children[i], index: i });
                folder.children.splice(i, 1);
            }
        }
        if (removed.length) await this._changed();
        return removed;
    }

    async restoreItems(removed, path = []) {
        const folder = this.resolveFolder(path) || this.resolveFolder([]);
        for (const { meta, index } of removed) {
            const at = Math.min(index, folder.children.length);
            folder.children.splice(at, 0, meta);
        }
        if (removed.length) await this._changed();
    }

    async renameItem(cid, path, name) {
        const folder = this.resolveFolder(path);
        const meta = folder?.children.find((c) => c.cid === cid);
        if (!meta || !name || meta.name === name) return false;
        meta.name = name;
        await this._changed();
        return true;
    }

    // Files and folders both spawn from their stored metadata, so both answer
    // the Properties window. Module chips do not: their placement rebuilds an
    // inert chip from fixed fields rather than a spawn manifest.
    getSpawnDescriptor(cid, path = []) {
        const meta = this.resolveFolder(path)?.children?.find((item) => item.cid === cid);
        if (!meta || meta.itemType === 'module') return null;
        return {
            id: meta.cid,
            name: meta.name || (meta.isDirectory ? 'Folder' : 'File'),
            type: meta.isDirectory ? 'core:directory' : 'core:file',
            data: JSON.parse(JSON.stringify(meta)),
            transform: {
                rotation: { x: 0, y: 0, z: 0 },
                scale: { x: 1, y: 1, z: 1 }
            },
            spawnDefaults: normalizeSpawnDefaults(meta.spawnDefaults)
        };
    }

    async setSpawnDefaults(cid, path = [], rawDefaults = null) {
        const meta = this.resolveFolder(path)?.children?.find((item) => item.cid === cid);
        if (!meta || meta.itemType === 'module') return false;
        const next = normalizeSpawnDefaults(rawDefaults);
        if (next) meta.spawnDefaults = next;
        else delete meta.spawnDefaults;
        await this._changed();
        return true;
    }

    // A folder's custom tint. Unlike a spawn default this is a property of the
    // stored folder itself: it colors the Inventory tile as well as the world
    // folder placed from it. `null` clears it back to the origin default.
    async setFolderColor(cid, path = [], color = null) {
        const meta = this.resolveFolder(path)?.children?.find((item) => item.cid === cid);
        if (!meta?.isDirectory) return false;
        const next = color === null || color === undefined || color === ''
            ? null
            : normalizeFolderColor(color);
        if (color && !next) return false;
        if (next) meta.color = next;
        else delete meta.color;
        await this._changed();
        return true;
    }

    async createFolder(name, path = []) {
        const meta = {
            cid: crypto.randomUUID(),
            name: name || 'New Folder',
            isDirectory: true,
            origin: 'grid',
            addedAt: Date.now(),
            children: []
        };
        const ok = await this.addItems([meta], path);
        return ok ? meta : null;
    }

    // Move items between folders. Refuses to move a folder into itself or
    // its own subtree (possible when two windows show different levels).
    async moveItems(cids, fromPath = [], toPath = []) {
        if (this._pathsEqual(fromPath, toPath)) return 0;
        for (const cid of cids) {
            const withSelf = [...fromPath, cid];
            if (withSelf.length <= toPath.length &&
                withSelf.every((c, i) => toPath[i] === c)) {
                this.grid.modules.get('core.ui')?.api?.showNotification?.(
                    'Cannot move a folder into itself', 2500);
                return 0;
            }
        }

        const source = this.resolveFolder(fromPath);
        const target = this.resolveFolder(toPath);
        if (!source || !target) return 0;

        const wanted = new Set(cids);
        const moving = source.children.filter((c) => wanted.has(c.cid));
        if (!moving.length) return 0;

        // In place: an import being saved holds on to these same arrays.
        source.children.splice(0, source.children.length,
            ...source.children.filter((c) => !wanted.has(c.cid)));
        target.children.push(...moving);
        await this._changed();
        return moving.length;
    }

    _pathsEqual(a, b) {
        return a.length === b.length && a.every((c, i) => b[i] === c);
    }

    // Case-insensitive substring search through a folder's subtree.
    // Returns [{ meta, path }] where path locates the item's PARENT folder,
    // so results deeper than the base folder stay actionable.
    searchItems(query, basePath = []) {
        const needle = (query || '').trim().toLowerCase();
        if (!needle) return [];
        const base = this.resolveFolder(basePath);
        if (!base) return [];

        const results = [];
        const walk = (children, path) => {
            for (const child of children || []) {
                if ((child.name || '').toLowerCase().includes(needle)) {
                    results.push({ meta: child, path });
                }
                if (child.isDirectory) walk(child.children, [...path, child.cid]);
            }
        };
        walk(base.children, basePath);
        return results;
    }

    // --- Record-based operations ({ cid, path } pairs) ---
    // Search results mix items from different parent folders; these variants
    // group by parent and reuse the single-folder operations.

    _groupByPath(records) {
        const groups = new Map();
        for (const record of records || []) {
            const key = JSON.stringify(record.path || []);
            if (!groups.has(key)) groups.set(key, { path: record.path || [], cids: [] });
            groups.get(key).cids.push(record.cid);
        }
        return [...groups.values()];
    }

    async moveRecords(records, toPath = []) {
        let moved = 0;
        for (const group of this._groupByPath(records)) {
            moved += await this.moveItems(group.cids, group.path, toPath);
        }
        return moved;
    }

    async removeRecords(records) {
        let removed = 0;
        for (const group of this._groupByPath(records)) {
            removed += (await this.removeItems(group.cids, group.path)).length;
        }
        return removed;
    }

    // Delete the way the Inventory window does: into Trash, one entry per
    // item, so a mistaken group delete can be put back piece by piece.
    async trashRecords(records) {
        const trash = this.grid.modules.get('core.storage')?.api?.trash;
        if (!trash) return await this.removeRecords(records);
        const chosen = [];
        for (const { path, cids } of this._groupByPath(records)) {
            const children = this.resolveFolder(path)?.children || [];
            for (const cid of cids) {
                const index = children.findIndex((child) => child.cid === cid);
                if (index < 0) continue;
                const meta = structuredClone(children[index]);
                const from = this.listPath(path).map((crumb) => crumb.name).join(' / ');
                chosen.push({
                    record: { cid, path },
                    entry: {
                        module: 'core.inventory',
                        kind: 'inventory-item',
                        name: meta.name,
                        from,
                        size: meta.size,
                        icon: meta.isDirectory ? 'grid:folder' : 'grid:file',
                        payload: { meta, index, path }
                    }
                });
            }
        }
        if (!chosen.length) return 0;
        await trash.discard(chosen.map(({ entry }) => entry), async () => {
            // The copy took a moment. Anything edited or moved meanwhile is
            // no longer what was copied, so nothing is removed.
            for (const { record, entry } of chosen) {
                const live = this.resolveFolder(record.path)?.children?.find((child) => child.cid === record.cid);
                if (JSON.stringify(live) !== JSON.stringify(entry.payload.meta)) {
                    throw new Error('Inventory changed while this was moving to Trash. Try again.');
                }
            }
            await this._removeSaved(chosen.map(({ record }) => record));
            return true;
        });
        return chosen.length;
    }

    // One save for all of them, and everything back in place if it fails.
    async _removeSaved(records) {
        const removed = [];
        for (const { cid, path } of records) {
            const { children } = this.resolveFolder(path);
            removed.push({ children, cid });
        }
        for (const entry of removed) {
            entry.index = entry.children.findIndex((child) => child.cid === entry.cid);
            [entry.meta] = entry.children.splice(entry.index, 1);
        }
        if (await this._changed()) return;
        for (const { children, index, meta } of removed.reverse()) children.splice(index, 0, meta);
        // A later save may already have been written without them.
        await this._changed();
        throw new Error('Inventory could not be saved, so nothing was deleted');
    }

    async restoreTrashItem(item, payload) {
        const meta = structuredClone(payload?.meta);
        if (item.kind !== 'inventory-item' || !meta?.cid) return null;
        const path = this.nearestValidPath(payload.path || []);
        const folder = this.resolveFolder(path);
        const taken = (list) => (list || []).some((child) => child.cid === meta.cid || taken(child.children));
        if (taken(this.items)) meta.cid = crypto.randomUUID();
        const named = (name) => folder.children.some((child) => child.name === name);
        if (named(meta.name)) meta.name = restoredName(meta.name, named, { keepExtension: !meta.isDirectory });
        folder.children.splice(Math.min(payload.index ?? Infinity, folder.children.length), 0, meta);
        if (!await this._changed()) {
            const at = folder.children.indexOf(meta);
            if (at >= 0) folder.children.splice(at, 1);
            this.grid.modules.emit('inventory:changed', {});
            throw new Error('Inventory could not be saved');
        }
        return { message: `Restored “${meta.name}” to ${folder.name}` };
    }

    async placeRecords(records, position = null, opts = {}) {
        const spawned = [];
        // Planned once for the whole drop, so items from different folders
        // still land side by side rather than on each other.
        const positions = planBatchPlacement(
            this.grid, position || this._positionInFront(), records?.length || 0);
        let next = 0;
        // One drop is one user action, so the groups share a single history
        // entry — each group carries its own path, since that is where undo has
        // to put its records back.
        const groups = [];
        for (const group of this._groupByPath(records)) {
            const placed = await this._placeGroupInWorld(
                group.cids, group.path, positions.slice(next, next + group.cids.length), opts);
            next += group.cids.length;
            spawned.push(...placed.entities);
            if (placed.entities.length) groups.push({ ...placed, path: group.path });
        }
        this._registerGroupedPlacementUndo(this._placementLabel(spawned.length), groups);
        return spawned;
    }

    // Every content hash referenced anywhere in the inventory — used by the
    // files:gc-keep hook so blob GC never deletes inventory contents.
    collectHashes(into = new Set()) {
        const walk = (children) => {
            for (const child of children || []) {
                if (child?.hash) into.add(child.hash);
                if (/^[a-f0-9]{64}$/.test(child?.artifact?.hash || '')) {
                    into.add(child.artifact.hash);
                }
                if (child?.children) walk(child.children);
            }
        };
        walk(this.items);
        return into;
    }

    // --- World interop ---

    isVisiting() {
        return this._isVisiting();
    }

    _isVisiting() {
        return this.grid.modules.get('core.spaces')?.api?.getContext?.()?.type === 'visiting';
    }

    // Whether `entity` may be captured into this user's inventory right now.
    // Copy capture requires duplicate authority; move capture requires modify.
    // While visiting another user's layer, permission checks are optimistic
    // (the owner validates the remove later) and a denial only resyncs the
    // world — it cannot claw back stored metadata. So in a visited layer,
    // only entities the visitor owns can be stashed.
    canCaptureEntity(entity, { keep = false } = {}) {
        const supported = entity?.type === 'core:file'
            || entity?.type === 'core:directory'
            || (entity?.type === 'core:module' && !!entity.data?.moduleId);
        if (!supported) {
            return false;
        }
        // Generated views (module-chip info files) have memory-only bytes —
        // a stored copy would be permanently unopenable.
        if (entity.data?.generated) return false;
        if (!this._isVisiting()) {
            return this._canLocally(
                keep ? 'entity:duplicate' : 'entity:modify',
                entity.data?.owner,
                entity.data?.mutationAccess
            );
        }
        const myKey = this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey;
        return !!myKey && entity.data?.owner === myKey;
    }

    _canLocally(action, targetOwnerId, targetAccess) {
        if (getSpaceUserRestriction(this.grid, action)) return false;
        // While visiting, the layer owner enforces permissions authoritatively.
        if (this._isVisiting()) return true;
        const permissions = this.grid.modules.get('core.permissions');
        if (!permissions?.api?.can) return true;
        const layerId = this.grid.modules.get('core.spaces')?.api?.getActiveLayer?.() ?? 0;
        return permissions.api.can(action, { layerId, targetOwnerId, targetAccess });
    }

    // Child metadata for a live world entity (mirrors the folder drag-in
    // shape, plus provenance the inventory keeps for later placement).
    metaFromEntity(entity) {
        const data = entity.data || {};
        const isModule = entity.type === 'core:module';
        const meta = {
            cid: data.childId || crypto.randomUUID(),
            name: data.name || (entity.type === 'core:directory'
                ? 'Folder'
                : isModule ? (data.moduleId || 'Module') : 'File'),
            isDirectory: entity.type === 'core:directory',
            addedAt: Date.now(),
            owner: data.owner || null
        };
        if (data.mutationAccess != null) {
            meta.mutationAccess = JSON.parse(JSON.stringify(data.mutationAccess));
        }
        if (Array.isArray(data.components) && data.components.length) {
            meta.components = JSON.parse(JSON.stringify(data.components));
        }
        if (data.visible === false) meta.visible = false;
        if (data.selectionSurface === true) meta.selectionSurface = true;
        if (data.movementLocked === true) meta.movementLocked = true;
        if (data.flatlandPresentation === 'ground') meta.flatlandPresentation = 'ground';
        if (data.flatlandOrder === 1 || data.flatlandOrder === -1) meta.flatlandOrder = data.flatlandOrder;
        if (!isModule && typeof data.bob === 'boolean') meta.bob = data.bob;
        if (isModule) {
            meta.itemType = 'module';
            meta.moduleId = data.moduleId;
            meta.moduleType = data.moduleType === 'core' ? 'core' : 'user';
            meta.source = data.source ?? null;
            meta.version = data.version ?? null;
            if (data.integrity != null) meta.integrity = data.integrity;
            if (data.artifact != null) {
                meta.artifact = JSON.parse(JSON.stringify(data.artifact));
            }
        } else if (meta.isDirectory) {
            meta.origin = data.origin || 'imported';
            // World folders keep a numeric hex; the inventory keeps #RRGGBB.
            const color = normalizeFolderColor(data.color);
            if (color) meta.color = color;
            meta.children = JSON.parse(JSON.stringify(data.children || []));
        } else {
            meta.size = data.size;
            meta.mimeType = data.mimeType;
            const modelUpAxis = getPortableModelUpAxis(
                data.mimeType,
                meta.name,
                data.modelUpAxis,
                entity.rotation
            );
            if (modelUpAxis) meta.modelUpAxis = modelUpAxis;
            if (data.loopAnimation === true) meta.loopAnimation = true;
            if (data.autoplay === true) meta.autoplay = true;
            if (isGifType(data.mimeType, meta.name)
                && normalizeAnimationSpeed(data.animationSpeed) !== 1) {
                meta.animationSpeed = normalizeAnimationSpeed(data.animationSpeed);
            }
            if (Number.isFinite(Number(data.volume)) && Number(data.volume) !== 1) {
                meta.volume = Math.max(0, Number(data.volume));
            }
            if (data.showBezel === true) meta.showBezel = true;
            meta.hash = data.hash || null;
            meta.lastModified = data.lastModified;
        }
        return meta;
    }

    _serializeEntity(entity) {
        const data = JSON.parse(JSON.stringify(entity.data || {}));
        data.id = entity.id;
        data.position = { x: entity.position.x, y: entity.position.y, z: entity.position.z };
        data.rotation = { x: entity.rotation.x, y: entity.rotation.y, z: entity.rotation.z };
        data.scale = { x: entity.scale.x, y: entity.scale.y, z: entity.scale.z };
        const snapshot = { id: entity.id, type: entity.type, data };
        if (Array.isArray(entity.children) && entity.children.length) {
            snapshot.children = JSON.parse(JSON.stringify(entity.children));
        }
        return snapshot;
    }

    // Store supported world entities in the inventory. keep=true copies their
    // metadata without removing the live source entities.
    // Returns { captured, undo, redo } — undo/redo close over records, not
    // live entities, so they survive respawns.
    async captureEntities(entityIds, path = [], { keep = false } = {}) {
        const entities = this.grid.modules.get('core.entities');
        const ui = this.grid.modules.get('core.ui');
        if (!entities?.api) return null;

        const targetPath = this.resolveFolder(path) ? path : [];
        const ops = [];

        for (const id of entityIds) {
            const entity = entities.api.get(id);
            if (!entity) continue;
            if (!this.canCaptureEntity(entity, { keep })) continue;

            // A folder moved while expanded folds up first so its
            // transient child entities don't linger in the world.
            if (!keep && entity.expanded && typeof entity.toggleExpanded === 'function') {
                entity.toggleExpanded();
            }

            const meta = this.metaFromEntity(entity);
            if (keep) meta.cid = crypto.randomUUID();
            const op = { meta, kept: keep };

            if (keep) {
                ops.push(op);
                continue;
            }

            const parent = entity.data?.parentDir
                ? entities.api.get(entity.data.parentDir)
                : null;
            if (parent) {
                // A folder child: removing its record refreshes the folder
                // view, which despawns the transient entity.
                const removed = parent.removeChild?.(entity.data.childId);
                parent._commitRoot?.();
                op.parentId = parent.id;
                op.childIndex = removed?.index ?? null;
            } else {
                op.snapshot = this._serializeEntity(entity);
            }
            if (entities.api.get(id)) entities.api.remove(id);
            ops.push(op);
        }

        if (!ops.length) {
            ui?.api?.showNotification?.(this._isVisiting()
                ? 'Only items you own can be stored while visiting'
                : 'Nothing could be stored (no permission?)', 3000);
            return null;
        }

        await this.addItems(ops.map((op) => op.meta), targetPath);
        const destination = keep ? 'to Inventory' : 'in inventory';
        ui?.api?.showNotification?.(
            `${keep ? 'Copied' : 'Stored'} ${ops.length} item${ops.length === 1 ? '' : 's'} ${destination}`,
            2500
        );

        const spaces = this.grid.modules.get('core.spaces');
        const undo = async () => {
            await this.removeItems(ops.map((op) => op.meta.cid), targetPath);
            for (const op of ops) {
                if (op.kept) continue;
                if (op.parentId) {
                    const parent = entities.api.get(op.parentId);
                    if (parent?.addChild) {
                        const meta = JSON.parse(JSON.stringify(op.meta));
                        delete meta.addedAt;
                        delete meta.owner;
                        parent.addChild(meta, op.childIndex);
                        parent._commitRoot?.();
                    }
                } else if (op.snapshot && !entities.api.get(op.snapshot.id)) {
                    const entity = await entities.api.spawn(
                        op.snapshot.type,
                        JSON.parse(JSON.stringify(op.snapshot.data)),
                        {
                            allowUnavailableType: true,
                            preserveSerializedData: true,
                            requiredId: op.snapshot.id
                        }
                    );
                    if (entity && op.snapshot.children && typeof entity.setChildren === 'function') {
                        entity.setChildren(JSON.parse(JSON.stringify(op.snapshot.children)));
                    }
                    if (entity) spaces?.api?.commitEntityTransform?.(entity.id);
                }
            }
        };
        const redo = async () => {
            for (const op of ops) {
                if (op.kept) continue;
                if (op.parentId) {
                    const parent = entities.api.get(op.parentId);
                    parent?.removeChild?.(op.meta.cid);
                    parent?._commitRoot?.();
                } else if (op.snapshot && entities.api.get(op.snapshot.id)) {
                    entities.api.remove(op.snapshot.id);
                }
            }
            await this.addItems(ops.map((op) => op.meta), this.resolveFolder(targetPath) ? targetPath : []);
        };

        return { captured: ops.length, undo, redo };
    }

    // Placement is the mirror of capture: entities appear in the world and,
    // unless the items were kept, their records leave the inventory. Undo has
    // to put both sides back, so one history entry owns both.
    //
    // Entities are respawned from id-stable snapshots rather than re-run
    // through _spawnManifest: a snapshot keeps the id, so a later history entry
    // naming one of these objects still resolves after an undo/redo round trip,
    // and redo never re-does the manifest's file preparation.
    _registerPlacementUndo(label, entities, removed = [], path = []) {
        return this._registerGroupedPlacementUndo(label, [{ entities, removed, path }]);
    }

    // `groups` is one entry per inventory folder the placement drew from: the
    // records have to go back where they came from, and a single drop can span
    // several folders.
    _registerGroupedPlacementUndo(label, groups) {
        const ui = this.grid.modules.get('core.ui');
        if (typeof ui?.api?.registerUndo !== 'function') return false;

        const plan = groups.map(({ entities, removed, path }) => ({
            path: JSON.parse(JSON.stringify(path || [])),
            snapshots: (entities || [])
                .filter(Boolean)
                .map((entity) => this._serializeEntity(entity)),
            records: (removed || []).map(({ meta, index }) => ({
                meta: JSON.parse(JSON.stringify(meta)),
                index
            }))
        })).filter((group) => group.snapshots.length);
        if (!plan.length) return false;

        const live = () => this.grid.modules.get('core.entities');
        const spaces = () => this.grid.modules.get('core.spaces');

        return ui.api.registerUndo({
            label,
            undo: async () => {
                for (const group of plan) {
                    for (const snapshot of group.snapshots) {
                        if (live()?.api?.get?.(snapshot.id)) live().api.remove(snapshot.id);
                    }
                    if (!group.records.length) continue;
                    // restoreItems falls back to the root when the original
                    // folder has since been deleted. Remember where the records
                    // actually landed, or redo would try to remove them from a
                    // folder that no longer exists — silently leaving each item
                    // both in the inventory and in the world.
                    group.restoredPath = this.resolveFolder(group.path) ? group.path : [];
                    await this.restoreItems(group.records, group.restoredPath);
                }
            },
            redo: async () => {
                for (const group of plan) {
                    const { snapshots, records } = group;
                    const path = group.restoredPath || group.path;
                    // Spawn first: a rejected respawn must not leave the records
                    // gone as well. An entity:spawn hook can rewrite or veto the
                    // id, and the plan keeps referring to the original — so
                    // demand it back, and roll the group forward only as a whole.
                    const respawned = [];
                    for (const snapshot of snapshots) {
                        if (live()?.api?.get?.(snapshot.id)) continue;
                        const entity = await live()?.api?.spawn?.(
                            snapshot.type,
                            JSON.parse(JSON.stringify(snapshot.data)),
                            {
                                allowUnavailableType: true,
                                preserveSerializedData: true,
                                requiredId: snapshot.id,
                                userInitiated: true
                            }
                        );
                        if (!entity) {
                            for (const id of respawned) live()?.api?.remove?.(id);
                            throw new Error(
                                'The object could not be placed again under its original id.');
                        }
                        if (snapshot.children && typeof entity.setChildren === 'function') {
                            entity.setChildren(JSON.parse(JSON.stringify(snapshot.children)));
                        }
                        spaces()?.api?.commitEntityTransform?.(entity.id);
                        respawned.push(entity.id);
                    }
                    if (records.length) {
                        await this.removeItems(records.map(({ meta }) => meta.cid), path);
                    }
                }
            }
        });
    }

    _placementLabel(count) {
        return `place ${count === 1 ? 'an item' : `${count} items`} in world`;
    }

    // Spawn inventory items back into the world around `position`.
    // keep=true leaves the items in the inventory (copy out).
    async placeInWorld(cids, path = [], position = null, opts = {}) {
        const { entities, removed } = await this._placeGroupInWorld(
            cids, path,
            planBatchPlacement(this.grid, position || this._positionInFront(), cids.length),
            opts);
        this._registerPlacementUndo(
            this._placementLabel(entities.length), entities, removed, path);
        return entities;
    }

    // The placement itself, without a history entry — placeRecords spans
    // several folder groups and registers one entry for the whole drop rather
    // than one per group.
    async _placeGroupInWorld(cids, path = [], positions = [], { keep = false } = {}) {
        const nothing = { entities: [], removed: [] };
        const entities = this.grid.modules.get('core.entities');
        const ui = this.grid.modules.get('core.ui');
        if (!entities?.api?.spawn) return nothing;

        if (!this._canLocally('entity:spawn')) {
            ui?.api?.showNotification?.('You cannot spawn objects here', 2500);
            return nothing;
        }

        const folder = this.resolveFolder(path);
        if (!folder) return nothing;
        const metas = folder.children.filter((c) => cids.includes(c.cid));
        if (!metas.length) return nothing;

        const spawned = [];
        for (let i = 0; i < metas.length; i++) {
            const meta = metas[i];
            const entity = await this._spawnManifest(meta, positions[i]);
            if (entity) spawned.push({ entity, cid: meta.cid });
        }

        // While visiting, the spawn is optimistic — the layer owner may
        // still deny it, and the denial resync cannot restore removed
        // inventory records. Keep the items stored; a denial then only
        // costs the ghost entity, never the stashed file.
        let removed = [];
        if (spawned.length && !keep && !this._isVisiting()) {
            removed = await this.removeItems(spawned.map((s) => s.cid), path);
        }
        if (spawned.length < metas.length) {
            ui?.api?.showNotification?.('Some items could not be placed', 2500);
        }
        return { entities: spawned.map((s) => s.entity), removed };
    }

    // Create a world copy of a durable Local Files catalog row. This path has
    // no inventory mutation by design: the catalog describes bytes that may
    // back any number of world entities.
    // history=false lets placeLocalFilesInWorld register one entry for a
    // multi-row drag instead of one per row, and `spot` is the exact place it
    // already planned for this row.
    async placeLocalFileInWorld(meta, position = null, { history = true, spot = null } = {}) {
        const ui = this.grid.modules.get('core.ui');
        if (!meta || meta.available === false ||
            !/^[a-f0-9]{64}$/.test(String(meta.hash || '').toLowerCase())) return null;

        if (!this._canLocally('entity:spawn')) {
            ui?.api?.showNotification?.('You cannot spawn objects here', 2500);
            return null;
        }

        const files = this.grid.modules.get('core.files');
        if (typeof files?.api?.getLocalStorageStatus === 'function') {
            const status = await files.api.getLocalStorageStatus(meta.hash);
            if (status?.available !== true) {
                ui?.api?.showNotification?.(
                    `The local copy of ${meta.name || 'this file'} is unavailable`, 3500);
                return null;
            }
        }

        // The catalog is not mutated, so undo only has to take the copy back
        // out of the world.
        const entity = await this._spawnManifest({
            ...meta,
            isDirectory: false,
            mimeType: resolveMimeType(meta.mimeType, meta.name)
        }, spot || planBatchPlacement(this.grid, position || this._positionInFront(), 1)[0]);
        if (entity && history) {
            this._registerPlacementUndo(this._localFileLabel(1), [entity]);
        }
        return entity;
    }

    _localFileLabel(count) {
        return `place ${count === 1 ? 'a local file' : `${count} local files`} in world`;
    }

    // Several catalog rows at once, laid out side by side like stored items. Rows that cannot be placed are skipped, not fatal.
    async placeLocalFilesInWorld(metas = [], position = null) {
        const spots = planBatchPlacement(
            this.grid, position || this._positionInFront(), metas.length);
        const spawned = [];
        for (const meta of metas) {
            const entity = await this.placeLocalFileInWorld(
                meta, null, { history: false, spot: spots[spawned.length] });
            if (entity) spawned.push(entity);
        }
        this._registerPlacementUndo(this._localFileLabel(spawned.length), spawned);
        return spawned;
    }

    async _spawnManifest(meta, position) {
        const entityType = meta?.itemType === 'module' ? 'core:module'
            : meta?.isDirectory ? 'core:directory' : 'core:file';
        if (!allowSpaceUserAction(this.grid, 'entity:spawn', { entityType })) return null;
        const entities = this.grid.modules.get('core.entities');
        const spaces = this.grid.modules.get('core.spaces');
        if (!entities?.api?.spawn) return null;

        const myKey = this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey || null;
        if (meta?.itemType === 'module') {
            // A module inventory item is an inert handle. Reconstituting the
            // chip must never load/install/evaluate its optional source.
            if (!meta.moduleId) return null;
            const files = this.grid.modules.get('core.files');
            const artifact = meta.artifact != null
                ? (files?.api?.prepareManifestForCurrentSpace
                    ? await files.api.prepareManifestForCurrentSpace(meta.artifact)
                    : JSON.parse(JSON.stringify(meta.artifact)))
                : null;
            const data = {
                position,
                moduleId: meta.moduleId,
                name: meta.name || meta.moduleId,
                moduleType: meta.moduleType === 'core' ? 'core' : 'user',
                source: meta.source ?? null,
                version: meta.version ?? null,
                owner: meta.owner || myKey,
                expanded: false,
                ...(meta.integrity != null ? { integrity: meta.integrity } : {}),
                ...(artifact != null
                    ? { artifact: JSON.parse(JSON.stringify(artifact)) }
                    : {}),
                ...(meta.mutationAccess != null
                    ? { mutationAccess: JSON.parse(JSON.stringify(meta.mutationAccess)) }
                    : {}),
                ...(meta.visible === false ? { visible: false } : {}),
                ...(meta.flatlandPresentation === 'ground' ? { flatlandPresentation: 'ground' } : {}),
                ...(meta.flatlandOrder === 1 || meta.flatlandOrder === -1 ? { flatlandOrder: meta.flatlandOrder } : {}),
                ...(meta.selectionSurface === true ? { selectionSurface: true } : {}),
                ...(meta.movementLocked === true ? { movementLocked: true } : {})
            };
            const entity = await entities.api.spawn('core:module', data, { placement: true });
            if (entity) spaces?.api?.commitEntityTransform?.(entity.id);
            return entity;
        }

        const files = this.grid.modules.get('core.files');

        const spawnDefaults = normalizeSpawnDefaults(meta.spawnDefaults);
        const authoredManifest = applySpawnData(meta, spawnDefaults);
        delete authoredManifest.spawnDefaults;
        const prepared = files?.api?.prepareManifestForCurrentSpace
            ? await files.api.prepareManifestForCurrentSpace(authoredManifest)
            : authoredManifest;
        const transformDefaults = spawnDefaults?.transform || {};
        const spawnPosition = applySpawnVector(
            position,
            transformDefaults.position,
            { x: 0, y: 1, z: -3 }
        );
        const spawnRotation = hasSpawnVector(transformDefaults.rotation)
            ? applySpawnVector(null, transformDefaults.rotation, { x: 0, y: 0, z: 0 })
            : null;
        const spawnScale = hasSpawnVector(transformDefaults.scale)
            ? applySpawnVector(null, transformDefaults.scale, { x: 1, y: 1, z: 1 })
            : null;
        const components = Array.isArray(prepared.components)
            ? (this.grid.modules.get('core.components')?.api
                ?.cloneComponents?.(prepared.components)
                || JSON.parse(JSON.stringify(prepared.components)))
            : undefined;

        const bobDefault = this.grid.modules.get('core.files')?.api?.shouldBobImportedFiles?.() !== false;
        const bob = typeof prepared.bob === 'boolean' ? prepared.bob : bobDefault;
        let entity = null;
        if (prepared.isDirectory) {
            const children = JSON.parse(JSON.stringify(prepared.children || []));
            if (!bobDefault) disableImportedChildBobbing(children);
            const tint = normalizeFolderColor(prepared.color);
            entity = await entities.api.spawn('core:directory', {
                position: spawnPosition,
                ...(spawnRotation ? { rotation: spawnRotation } : {}),
                ...(spawnScale ? { scale: spawnScale } : {}),
                name: prepared.name,
                origin: prepared.origin || 'grid',
                children,
                bob,
                ...(tint ? { color: tint } : {}),
                ...(prepared.displayLabel
                    ? { displayLabel: String(prepared.displayLabel).slice(0, 128) }
                    : {}),
                ...(components ? { components } : {}),
                ...(prepared.visible === false ? { visible: false } : {}),
                ...(prepared.flatlandPresentation === 'ground' ? { flatlandPresentation: 'ground' } : {}),
                ...(prepared.flatlandOrder === 1 || prepared.flatlandOrder === -1 ? { flatlandOrder: prepared.flatlandOrder } : {}),
                ...(prepared.selectionSurface === true ? { selectionSurface: true } : {}),
                ...(prepared.movementLocked === true ? { movementLocked: true } : {}),
                ...(prepared.mutationAccess != null
                    ? { mutationAccess: JSON.parse(JSON.stringify(prepared.mutationAccess)) }
                    : {}),
                owner: prepared.owner || myKey,
                expanded: false
            }, { placement: true });
        } else {
            // If we hold the bytes, we are the provider now; otherwise keep
            // the original owner so peer transfer still has a source.
            const modelUpAxis = prepared.modelUpAxis
                ?? getDefaultModelUpAxis(prepared.mimeType, prepared.name);
            const holdsBytes = prepared.hash
                ? await files?.api?.hasBlobFor?.(prepared.hash)
                : false;
            entity = await entities.api.spawn('core:file', {
                position: spawnPosition,
                bob,
                ...(spawnRotation ? { rotation: spawnRotation } : {}),
                ...(spawnScale ? { scale: spawnScale } : {}),
                name: prepared.name,
                size: prepared.size,
                mimeType: prepared.mimeType,
                ...(modelUpAxis ? { modelUpAxis } : {}),
                ...(prepared.loopAnimation === true ? { loopAnimation: true } : {}),
                ...(prepared.autoplay === true ? { autoplay: true } : {}),
                ...(prepared.animationSpeed !== undefined
                    ? { animationSpeed: prepared.animationSpeed }
                    : {}),
                ...(Number.isFinite(Number(prepared.volume))
                    ? { volume: Math.max(0, Number(prepared.volume)) }
                    : {}),
                ...(prepared.showBezel === true ? { showBezel: true } : {}),
                ...(prepared.visible === false ? { visible: false } : {}),
                ...(prepared.flatlandPresentation === 'ground' ? { flatlandPresentation: 'ground' } : {}),
                ...(prepared.flatlandOrder === 1 || prepared.flatlandOrder === -1 ? { flatlandOrder: prepared.flatlandOrder } : {}),
                ...(prepared.selectionSurface === true ? { selectionSurface: true } : {}),
                ...(prepared.movementLocked === true ? { movementLocked: true } : {}),
                ...(prepared.displayLabel
                    ? { displayLabel: String(prepared.displayLabel).slice(0, 128) }
                    : {}),
                ...(prepared.color !== undefined ? { color: prepared.color } : {}),
                ...(Number.isFinite(Number(prepared.opacity))
                    ? { opacity: Math.max(0, Math.min(1, Number(prepared.opacity))) }
                    : {}),
                ...(prepared.mutationAccess != null
                    ? { mutationAccess: JSON.parse(JSON.stringify(prepared.mutationAccess)) }
                    : {}),
                hash: prepared.hash || null,
                lastModified: prepared.lastModified,
                owner: prepared.owner || (holdsBytes ? myKey : (meta.owner || myKey)),
                shareCapability: prepared.shareCapability || null,
                ...(components ? { components } : {})
            }, { placement: true });
        }

        if (entity) spaces?.api?.commitEntityTransform?.(entity.id);
        return entity;
    }

    // A spot a few meters in front of the camera, for menu-driven placement.
    _positionInFront() {
        const scene = this.grid.modules.get('core.scene');
        const placement = scene?.api?.getPlacementPose?.({ distance: 3, minY: 0.5 });
        if (placement?.position) return { ...placement.position };
        if (!scene?.camera) return { x: 0, y: 1, z: -3 };
        const dir = new THREE.Vector3();
        scene.camera.getWorldDirection(dir);
        const pos = scene.camera.position.clone().addScaledVector(dir, 3);
        return { x: pos.x, y: Math.max(pos.y, 0.5), z: pos.z };
    }

    // Drag-outs materialize in front of the user rather than at a distant
    // ground-plane ray hit under the HTML drag cursor.
    dropPosition(_clientX, _clientY) {
        return this._positionInFront();
    }

    // --- File operations on items ---

    async ensureItemBlob(meta) {
        if (!meta?.hash) return null;
        const files = this.grid.modules.get('core.files');
        return await files?.api?.ensureBlob?.(null, { hash: meta.hash, mimeType: meta.mimeType });
    }

    async openItem(meta) {
        const files = this.grid.modules.get('core.files');
        const opened = await files?.api?.openLocalFile?.(meta);
        if (!opened) {
            this.grid.modules.get('core.ui')?.api?.showNotification?.(
                `No local copy of ${meta.name} — place it in the world to download it`, 3500);
            return false;
        }
        return true;
    }

    async saveToDisk(meta) {
        const files = this.grid.modules.get('core.files');
        const available = await files?.api?.hasBlobFor?.(meta?.hash);
        const directUrl = available
            ? files?.api?.getBlobUrl?.(meta.hash, { downloadName: meta.name || 'file' })
            : null;
        if (!directUrl) {
            this.grid.modules.get('core.ui')?.api?.showNotification?.(
                `No local copy of ${meta.name} to save`, 3000);
            return false;
        }
        const a = document.createElement('a');
        a.href = directUrl;
        a.download = meta.name || 'file';
        document.body.appendChild(a);
        a.click();
        a.remove();
        return true;
    }
}
