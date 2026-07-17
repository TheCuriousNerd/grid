import { InventoryManager } from './InventoryManager.js';
import { InventoryWindow } from './InventoryWindow.js';
import { ObjectTemplateManager } from './ObjectTemplateManager.js';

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
        this.templateManager = new ObjectTemplateManager(grid);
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

        // Live-react to the Settings → Inventory toggle (auto-removed on unload).
        grid.modules.on('settings:changed', ({ key, value }) => {
            if (key === 'inventoryCopyOnDragOut' && this.manager) {
                this.manager.copyOnDragOut = value === true;
            }
        });

        this.api.toggle = this.api.toggle.bind(this);
        this.api.open = this.api.open.bind(this);
        this.api.captureEntities = this.api.captureEntities.bind(this);
        this.api.addFile = this.api.addFile.bind(this);
        this.api.readFiles = this.api.readFiles.bind(this);
        this.api.placeInWorld = this.api.placeInWorld.bind(this);
        this.api.getItems = this.api.getItems.bind(this);
        this.api.search = this.api.search.bind(this);
        this.api.canCaptureEntity = this.api.canCaptureEntity.bind(this);
        this.api.openTemplates = this.api.openTemplates.bind(this);
        this.api.createObjectTemplate = this.api.createObjectTemplate.bind(this);
        this.api.instantiateObjectTemplate = this.api.instantiateObjectTemplate.bind(this);
        this.api.listObjectTemplates = this.api.listObjectTemplates.bind(this);
        this.api.renameObjectTemplate = this.api.renameObjectTemplate.bind(this);
        this.api.removeObjectTemplate = this.api.removeObjectTemplate.bind(this);
        this.api.canCreateObjectTemplate = this.api.canCreateObjectTemplate.bind(this);
    },

    onUnload(grid, { reloading } = {}) {
        this.window?.destroy?.();
        this.manager?.destroy?.();
        this.templateManager?.destroy?.();
        const state = reloading && this.manager
            ? {
                items: this.manager.items,
                prefs: this.manager.prefs,
                templates: this.templateManager?.templates || []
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

        openTemplates() {
            this.window?.open('templates');
        },

        // Move supported world entities into the inventory. Returns
        // { captured, undo, redo } or null (undo/redo for the caller's
        // history stack).
        async captureEntities(entityIds, path = []) {
            return await this.manager?.captureEntities(entityIds, path);
        },

        async addFile(file, path = []) {
            return await this.manager?.addFile(file, path);
        },

        async readFiles(records = []) {
            return await this.manager?.readFiles(records) || [];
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
        // entities while visiting another user's layer).
        canCaptureEntity(entity) {
            return this.manager?.canCaptureEntity(entity) ?? false;
        },

        async createObjectTemplate(entityId, name = null) {
            const entity = this.grid.modules.get('core.entities')?.api?.get?.(entityId);
            if (!entity) throw new Error('That object is no longer available');
            return await this.templateManager?.createFromEntity(entity, name);
        },

        async instantiateObjectTemplate(templateId, position = null) {
            return await this.templateManager?.instantiate(templateId, position);
        },

        listObjectTemplates() {
            return this.templateManager?.list() || [];
        },

        async renameObjectTemplate(templateId, name) {
            return await this.templateManager?.rename(templateId, name);
        },

        async removeObjectTemplate(templateId) {
            return await this.templateManager?.remove(templateId);
        },

        canCreateObjectTemplate(entity) {
            return this.templateManager?.canCapture(entity) ?? false;
        }
    }
};
