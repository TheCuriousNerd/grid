import { InventoryManager } from './InventoryManager.js';
import { InventoryWindow } from './InventoryWindow.js';
import { PrefabManager } from './ObjectTemplateManager.js';
import { disposePrefabThumbnailRenderer } from './PrefabThumbnail.js';

/**
 * core.inventory - a per-user stash of files, folders, and module chips, browsed in a
 * floating window (I key). Items move between the inventory and the world
 * by drag & drop in both directions; see InventoryManager/InventoryWindow.
 */
export default {
    async onLoad(grid, ctx) {
        this.grid = grid;
        console.log('core.inventory loading...');

        this.manager = new InventoryManager(grid);
        await this.manager.init(ctx?.previousState);
        this.templateManager = new PrefabManager(grid);
        await this.templateManager.init(ctx?.previousState);

        this.window = new InventoryWindow(grid, this.manager, this.templateManager);
        this.window.init();

        // Blob GC protection: add every hash the inventory references to
        // the keep-set; veto the run (null) if the store isn't loaded yet.
        // Registered via grid.hooks, so it is removed with this module.
        grid.hooks?.register?.('files:gc-keep', (keep) => {
            if (!this.manager?.loaded) return null;
            this.manager.collectHashes(keep);
            if (!this.templateManager?.loaded) return null;
            this.templateManager.collectHashes(keep);
        });

        // Live-react to the Cyberdeck → Settings → General → Inventory toggle
        // (auto-removed on unload).
        grid.modules.on('settings:changed', ({ key, value }) => {
            if (key === 'inventoryCopyOnDragOut' && this.manager) {
                this.manager.copyOnDragOut = value === true;
            }
        });

        this.api.toggle = this.api.toggle.bind(this);
        this.api.open = this.api.open.bind(this);
        this.api.captureEntities = this.api.captureEntities.bind(this);
        this.api.addFile = this.api.addFile.bind(this);
        this.api.importAssetFile = this.api.importAssetFile.bind(this);
        this.api.readFiles = this.api.readFiles.bind(this);
        this.api.placeInWorld = this.api.placeInWorld.bind(this);
        this.api.getItems = this.api.getItems.bind(this);
        this.api.deleteAvatar = this.api.deleteAvatar.bind(this);
        this.api.search = this.api.search.bind(this);
        this.api.canCaptureEntity = this.api.canCaptureEntity.bind(this);
        for (const method of [
            'openPrefabs',
            'createPrefab',
            'buildPrefabRecords',
            'instantiatePrefab',
            'instantiateLinkedPrefab',
            'createPrefabVariant',
            'addNestedPrefab',
            'removeNestedPrefab',
            'rebasePrefabDependency',
            'inspectPrefabDependencies',
            'inspectPrefabInstance',
            'capturePrefabOverrides',
            'applyPrefabOverrides',
            'revertPrefabOverrides',
            'unpackPrefabInstance',
            'reconcilePrefabInstance',
            'listPrefabs',
            'renamePrefab',
            'removePrefab',
            'canCreatePrefab',
            // Compatibility aliases for modules built against the original
            // Object Template vocabulary.
            'openTemplates',
            'createObjectTemplate',
            'instantiateObjectTemplate',
            'listObjectTemplates',
            'renameObjectTemplate',
            'removeObjectTemplate',
            'canCreateObjectTemplate'
        ]) this.api[method] = this.api[method].bind(this);

        // Linked instances restored before core.inventory loaded reconcile
        // against their recorded source revisions before this lifecycle load
        // completes. Ordinary current placements are skipped without touching
        // the world.
        await this.templateManager.reconcileOutdatedInstances();
    },

    onUnload(grid, { reloading } = {}) {
        this.window?.destroy?.();
        this.manager?.destroy?.();
        this.templateManager?.destroy?.();
        // The preview renderer owns a GL context that outlives this module
        // object; a reload would otherwise strand one per swap.
        disposePrefabThumbnailRenderer();
        const prefabs = this.templateManager?.prefabs ||
            this.templateManager?.templates || [];
        const rollbackTemplates = prefabs.some((prefab) => prefab?.version === 2)
            ? this.templateManager?.listLegacyProjections?.() || []
            : prefabs;
        const state = reloading && this.manager
            ? {
                items: this.manager.items,
                prefs: this.manager.prefs,
                saving: this.manager._saving,
                prefabs,
                // Older module definitions only know this state key. Keeping
                // it also makes a failed reload safe to roll back.
                templates: rollbackTemplates
            }
            : null;
        this.window = null;
        this.manager = null;
        this.templateManager = null;
        if (state) return state;
    },

    api: {
        // Show/hide the desktop inventory window.
        toggle() {
            this.window?.toggle();
        },

        open() {
            this.window?.open();
        },

        openPrefabs() {
            // Persist the version-1 tab key so a rollback to older builds can
            // still restore placed Inventory windows on the same pane.
            this.window?.open('templates');
        },

        openTemplates() {
            return this.api.openPrefabs();
        },

        // Store supported world entities in the inventory. opts.keep copies
        // instead of removing the live source. Returns
        // { captured, undo, redo } or null (undo/redo for the caller's
        // history stack).
        async captureEntities(entityIds, path = [], opts = {}) {
            return await this.manager?.captureEntities(entityIds, path, opts);
        },

        async addFile(file, path = []) {
            return await this.manager?.addFile(file, path);
        },

        supportsGuardedAssetImport: true,
        async importAssetFile(file, path = [], options = {}) {
            return await this.manager?.importAssetFile(file, path, options);
        },

        async readFiles(records = []) {
            return await this.manager?.readFiles(records) || [];
        },

        async deleteAvatar({ cid, path = [], hash } = {}) {
            if (!/^[a-f0-9]{64}$/.test(hash || '')) return false;
            const manager = this.manager;
            const lookup = () => manager?.resolveFolder(path)?.children?.find(item => item.cid === cid
                && !item.isDirectory && /\.vrm$/i.test(item.name || '') && item.hash === hash);
            const record = cid ? lookup() : null;
            const users = () => this.grid.modules.get('core.users')?.api;
            if (cid && !record) return false;
            const selected = users()?.getCurrentUser?.()?.avatarModel;
            if (!cid && (selected?.kind !== 'vrm' || selected.hash !== hash)) return false;
            const review = record
                ? await this.grid.modules.get('core.files')?.api?.confirmFileDeletion?.([record], { scope: 'inventory' })
                : { confirmed: await this.grid.modules.get('core.ui')?.api?.confirm?.({
                    title: 'Remove avatar?', message: 'Remove this selected VRM avatar and use the Identity Disk?', confirmLabel: 'Remove avatar'
                }) };
            if (!review?.confirmed || this.manager !== manager) return false;
            if (record) {
                if (lookup() !== record) return false;
                if (!(await manager.removeItems([cid], path)).length) return false;
            }
            const current = users()?.getCurrentUser?.()?.avatarModel;
            if (current?.kind === 'vrm' && current.hash === hash) {
                await users()?.updateProfile?.({ avatarModel: { ...current, kind: 'disc' } });
            } else if (current?.fallback?.hash === hash) {
                await users()?.updateProfile?.({ avatarModel: { ...current, fallback: null } });
            }
            return true;
        },

        // Spawn inventory items into the world; removes them from the
        // inventory unless opts.keep.
        async placeInWorld(cids, path = [], position = null, opts = {}) {
            return await this.manager?.placeInWorld(cids, path, position, opts);
        },

        // Item metadata of a folder (path = array of cids; [] = root).
        getItems(path = []) {
            return this.manager?.resolveFolder(path)?.children || [];
        },

        // Recursive name search under a folder; returns [{ meta, path }]
        // where path locates each match's parent folder.
        search(query, path = []) {
            return this.manager?.searchItems(query, path) || [];
        },

        // Whether an entity may be stored right now (false for foreign
        // entities while visiting another user's layer). opts.keep selects
        // copy/duplicate authority instead of move/modify authority.
        canCaptureEntity(entity, opts = {}) {
            return this.manager?.canCaptureEntity(entity, opts) ?? false;
        },

        supportsGuardedPrefabCapture: true,
        supportsAuthorizedPrefabCapture: true,
        supportsGuardedPrefabPlacement: true,

        async createPrefab(entityId, name = null, options = {}) {
            const entity = this.grid.modules.get('core.entities')?.api?.get?.(entityId);
            if (!entity) throw new Error('That object is no longer available');
            return await this.templateManager?.createFromEntity(entity, name, options);
        },

        // Placeable records for a definition built on the fly rather than
        // stored in the library. Used by model unpack, which replaces an
        // object with the graph instead of placing a new one.
        async buildPrefabRecords(definition, position = null, options = {}) {
            return await this.templateManager?.buildRecords(definition, position, options);
        },

        async instantiatePrefab(prefabId, position = null, options = undefined) {
            return options === undefined
                ? await this.templateManager?.instantiate(prefabId, position)
                : await this.templateManager?.instantiate(prefabId, position, options);
        },

        async instantiateLinkedPrefab(prefabId, position = null, options = {}) {
            return await this.templateManager?.instantiateLinked(prefabId, position, options);
        },

        async createPrefabVariant(prefabId, name, overrides = []) {
            return await this.templateManager?.createVariant(prefabId, name, overrides);
        },

        async addNestedPrefab(prefabId, childPrefabId, mountNodeId, options = {}) {
            return await this.templateManager?.addNestedPrefab(
                prefabId, childPrefabId, mountNodeId, options
            );
        },

        async removeNestedPrefab(prefabId, mountId) {
            return await this.templateManager?.removeNestedPrefab(prefabId, mountId);
        },

        async rebasePrefabDependency(prefabId, fromPrefabId, toPrefabId) {
            return await this.templateManager?.rebaseDependency(
                prefabId, fromPrefabId, toPrefabId
            );
        },

        inspectPrefabDependencies(prefabId) {
            return this.templateManager?.inspectDependencies(prefabId) || null;
        },

        inspectPrefabInstance(instanceOrEntityId) {
            return this.templateManager?.inspectInstance(instanceOrEntityId) || null;
        },

        capturePrefabOverrides(instanceOrEntityId) {
            return this.templateManager?.captureInstanceOverrides(instanceOrEntityId) || null;
        },

        async applyPrefabOverrides(instanceOrEntityId, options = {}) {
            return await this.templateManager?.applyInstance(instanceOrEntityId, options);
        },

        async revertPrefabOverrides(instanceOrEntityId, options = {}) {
            return await this.templateManager?.revertInstance(instanceOrEntityId, options);
        },

        async unpackPrefabInstance(instanceOrEntityId) {
            return await this.templateManager?.unpackInstance(instanceOrEntityId);
        },

        async reconcilePrefabInstance(instanceOrEntityId) {
            return await this.templateManager?.reconcileInstance(instanceOrEntityId);
        },

        listPrefabs() {
            return this.templateManager?.list() || [];
        },

        async renamePrefab(prefabId, name) {
            return await this.templateManager?.rename(prefabId, name);
        },

        async removePrefab(prefabId) {
            return await this.templateManager?.remove(prefabId);
        },

        canCreatePrefab(entity) {
            return this.templateManager?.canCapture(entity) ?? false;
        },

        async createObjectTemplate(entityId, name = null) {
            return await this.api.createPrefab(entityId, name);
        },

        async instantiateObjectTemplate(templateId, position = null, options = undefined) {
            return await this.api.instantiatePrefab(templateId, position, options);
        },

        listObjectTemplates() {
            return this.api.listPrefabs();
        },

        async renameObjectTemplate(templateId, name) {
            return await this.api.renamePrefab(templateId, name);
        },

        async removeObjectTemplate(templateId) {
            return await this.api.removePrefab(templateId);
        },

        canCreateObjectTemplate(entity) {
            return this.api.canCreatePrefab(entity);
        }
    }
};
