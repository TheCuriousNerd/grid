import { InventoryManager } from './InventoryManager.js';
import { InventoryWindow } from './InventoryWindow.js';

/**
 * core.inventory - a per-user stash of files and folders, browsed in a
 * floating window (I key). Items move between the inventory and the world
 * by drag & drop in both directions; see InventoryManager/InventoryWindow.
 */
export default {
    async onLoad(grid, ctx) {
        this.grid = grid;
        console.log('core.inventory loading...');

        this.manager = new InventoryManager(grid);
        await this.manager.init(ctx?.previousState);

        this.window = new InventoryWindow(grid, this.manager);
        this.window.init();

        // Blob GC protection: add every hash the inventory references to
        // the keep-set; veto the run (null) if the store isn't loaded yet.
        // Registered via grid.hooks, so it is removed with this module.
        grid.hooks?.register?.('files:gc-keep', (keep) => {
            if (!this.manager?.loaded) return null;
            this.manager.collectHashes(keep);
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
        this.api.placeInWorld = this.api.placeInWorld.bind(this);
        this.api.getItems = this.api.getItems.bind(this);
        this.api.search = this.api.search.bind(this);
        this.api.canCaptureEntity = this.api.canCaptureEntity.bind(this);
    },

    onUnload(grid, { reloading } = {}) {
        this.window?.destroy?.();
        this.manager?.destroy?.();
        const state = reloading && this.manager
            ? { items: this.manager.items, prefs: this.manager.prefs }
            : null;
        this.window = null;
        this.manager = null;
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

        // Move world file/folder entities into the inventory. Returns
        // { captured, undo, redo } or null (undo/redo for the caller's
        // history stack).
        async captureEntities(entityIds, path = []) {
            return await this.manager?.captureEntities(entityIds, path);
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
        }
    }
};
