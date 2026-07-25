import { is3DModelType, resolveMimeType } from '../files/FileTypeSupport.js';
import {
    WORLD_SAVE_DRAG_MIME,
    worldSaveDescriptorToFile
} from '../spaces/WorldSaveFile.js';
import { LOCAL_FILE_PROPERTIES_KIND, LocalFileProperties } from './LocalFileProperties.js';
import { PrefabPane } from './ObjectTemplatePane.js';
import { StoredItemProperties } from './StoredItemProperties.js';

export const INVENTORY_MIME = 'application/x-grid-inventory';
export const LOCAL_FILE_MIME = 'application/x-grid-local-file';

export function localStorageTag(file) {
    if (file?.referenced !== true) return null;
    if (file.broken === true || file.available === false) {
        return { label: 'Reference missing', className: 'ginv-tag-broken' };
    }
    if (file.storageKind === 'reference') {
        return { label: 'Referenced', className: 'ginv-tag-reference' };
    }
    return null;
}

export function localStorageTags(file) {
    const tags = [];
    const storageTag = localStorageTag(file);
    if (storageTag) tags.push(storageTag);
    if (file?.inCurrentSpace === true) {
        const count = Number.isFinite(file.currentSpaceCount)
            ? Math.max(1, Math.floor(file.currentSpaceCount))
            : 1;
        tags.push({
            label: 'In Space',
            className: 'ginv-tag-space',
            title: count === 1
                ? 'Loaded in the current space'
                : `${count} objects in the current space`
        });
    }
    return tags;
}

export function canOpenLocalFileInSpace(file) {
    const mimeType = resolveMimeType(file?.mimeType, file?.name).toLowerCase();
    return is3DModelType(mimeType, file?.name) || mimeType.startsWith('image/') ||
        mimeType.startsWith('text/') || mimeType === 'application/json' ||
        mimeType === 'application/pdf';
}

/**
 * InventoryWindow - the inventory as a managed floating window (I key).
 *
 * A file-browser view over InventoryManager's item tree:
 * - Toolbar: search, sort field + direction, grid/list view, New Folder.
 *   Search filters the current folder's subtree recursively; result tiles
 *   carry their parent path, so every action (open, drag out, move,
 *   rename, delete, Show in Folder) works straight from the results.
 * - Breadcrumbs for navigating into folders (drop items on a crumb to move
 *   them up); double-click a folder to enter it.
 * - Items drag OUT via HTML5 drag & drop: release over the 3D canvas to
 *   place them in the world (hold Alt to place a copy and keep the item).
 *   Dropping on a folder tile or crumb moves items within the inventory.
 * - World entities drag IN via the normal entity drag: WorldInteractions
 *   dispatches 'grid:entity-drop' on the list element (marked with
 *   data-grid-entity-drop) when a carried entity is released over it.
 * - Right-click items or empty space for organize actions (open, place,
 *   rename, delete, new folder, sort).
 * - The Local Files tab catalogs durable content-addressed bytes rather than
 *   stored items; right-click a row to open, save, or inspect it in a
 *   LocalFileProperties window keyed by content hash.
 *
 * Window kind 'inventory' so placed-in-world copies rebuild after reload —
 * only for their owner; other users keep the placeholder panel.
 */
export class InventoryWindow {
    constructor(grid, manager, templateManager = null) {
        this.grid = grid;
        this.manager = manager;
        this.templateManager = templateManager;
        this.templatePane = templateManager
            ? new PrefabPane(grid, templateManager, {
                openProperties: (template, x, y) => this.openStoredProperties({
                    source: 'prefab',
                    prefabId: template.id,
                    x,
                    y
                })
            })
            : null;
    }

    init() {
        this._destroyed = false;
        this._injectStyles();

        const input = this.grid.modules.get('core.input');
        if (input?.api) {
            input.api.bind('KeyI', 'toggleInventory');
            this._toggleHandler = () => this.toggle();
            input.api.on('toggleInventory', this._toggleHandler);
        }

        // registerWindowKind re-adopts persisted placed windows and returns
        // a disposer that closes this kind's windows on unload.
        this._disposeKind = this.grid.modules.get('core.ui')?.api?.registerWindowKind?.(
            'inventory', (params) => this._buildOptions(params));
        this._disposeStoredPropertiesKind = this.grid.modules.get('core.ui')?.api
            ?.registerWindowKind?.(
                'stored-item-properties',
                (params) => this._buildStoredPropertiesOptions(params)
            );
        this._disposeLocalPropertiesKind = this.grid.modules.get('core.ui')?.api
            ?.registerWindowKind?.(
                LOCAL_FILE_PROPERTIES_KIND,
                (params) => this._buildLocalFilePropertiesOptions(params)
            );

        // Module bus registrations are auto-removed when this module unloads.
        this.grid.modules.on('inventory:changed', () => this._refreshAll());
        this.grid.modules.on('prefabs:changed', () => this.templatePane?.refreshAll());
        const refreshLocalSpaceState = () => this._scheduleLocalSpaceRefresh();
        for (const event of [
            'entity:spawned',
            'entity:removed',
            'space:loaded',
            'world:replaced',
            'layer:changed'
        ]) {
            this.grid.modules.on(event, refreshLocalSpaceState);
        }

        // Drag-out: document-level so drops land anywhere on the 3D canvas.
        this._onDocDragOver = (e) => {
            const types = e.dataTransfer?.types;
            const inventoryDrag = types?.includes(INVENTORY_MIME);
            const localFileDrag = types?.includes(LOCAL_FILE_MIME);
            if (!inventoryDrag && !localFileDrag) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = localFileDrag || this._keepOnDrop(e) ? 'copy' : 'move';
        };
        this._onDocDrop = (e) => {
            const types = e.dataTransfer?.types;
            const inventoryDrag = types?.includes(INVENTORY_MIME);
            const localFileDrag = types?.includes(LOCAL_FILE_MIME);
            if (!inventoryDrag && !localFileDrag) return;
            e.preventDefault();
            // Inventory-internal targets (tiles, crumbs, list) handle their
            // own drops and stop propagation before reaching the document.
            if (e.target?.closest?.('.ginv-root')) return;
            if (localFileDrag) this._dropLocalFileIntoWorld(e);
            else this._dropIntoWorld(e);
        };
        document.addEventListener('dragover', this._onDocDragOver);
        document.addEventListener('drop', this._onDocDrop);
    }

    destroy() {
        this._destroyed = true;
        const input = this.grid.modules.get('core.input');
        if (input?.api && this._toggleHandler) {
            input.api.off('toggleInventory', this._toggleHandler);
            this._toggleHandler = null;
        }
        this._disposeKind?.();
        this._disposeKind = null;
        this._disposeStoredPropertiesKind?.();
        this._disposeStoredPropertiesKind = null;
        this._disposeLocalPropertiesKind?.();
        this._disposeLocalPropertiesKind = null;
        document.removeEventListener('dragover', this._onDocDragOver);
        document.removeEventListener('drop', this._onDocDrop);
        document.getElementById('grid-inventory-styles')?.remove();
    }

    toggle() {
        const windowManager = this.grid.modules.get('core.ui')?.windowManager;
        if (!windowManager) return;

        // I toggles the desktop copy only; copies placed into the world stay.
        const desktopWin = [...windowManager.windows].find(
            (w) => w.kind === 'inventory' && !w.entityId);
        if (desktopWin) {
            if (desktopWin.minimized) desktopWin.activate();
            else desktopWin.close();
            return;
        }
        this.open();
    }

    open(tab = null) {
        const ui = this.grid.modules.get('core.ui');
        const windowManager = ui?.windowManager;
        const existing = [...(windowManager?.windows || [])].find(
            (w) => w.kind === 'inventory' && !w.entityId);
        if (existing) {
            existing.activate();
            if (tab) {
                const root = existing.body?.querySelector?.('.ginv-root');
                if (root) this._setTab(root, tab);
            }
            return existing;
        }

        const myKey = this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey || null;
        return ui?.api?.createWindow?.({
            ...this._buildOptions({ owner: myKey, tab }),
            x: window.innerWidth - 400,
            y: 110,
            kind: 'inventory',
            params: { owner: myKey, tab }
        });
    }

    // Window-kind builder. An inventory is personal: peers who see a placed
    // copy keep the placeholder panel (returning null skips adoption).
    _buildOptions(params) {
        const myKey = this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey || null;
        if (params?.owner && myKey && params.owner !== myKey) return null;

        return {
            title: 'Inventory',
            content: this._buildContent(params?.tab),
            width: 340,
            height: 400,
            minWidth: 260,
            minHeight: 220
        };
    }

    _buildStoredPropertiesOptions(params) {
        const myKey = this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey || null;
        if (params?.owner && myKey && params.owner !== myKey) return null;
        if (params?.source === 'prefab') {
            const inspector = new StoredItemProperties(this.grid, {
                source: 'prefab',
                key: params.key,
                libraryOwner: params.owner,
                getDescriptor: () => this.grid.modules.get('core.inventory')
                    ?.templateManager?.getSpawnDescriptor?.(params.prefabId),
                getStoredData: () => this.grid.modules.get('core.inventory')
                    ?.templateManager?.get?.(params.prefabId),
                getLocation: () => 'Prefabs',
                setSpawnDefaults: (defaults) => this.grid.modules.get('core.inventory')
                    ?.templateManager
                    ?.setSpawnDefaults?.(params.prefabId, defaults),
                rename: (name) => this.grid.modules.get('core.inventory')
                    ?.templateManager?.rename?.(params.prefabId, name)
            });
            return inspector.buildOptions(params);
        }
        if (params?.source !== 'inventory') return null;
        const path = Array.isArray(params.path) ? params.path : [];
        const inspector = new StoredItemProperties(this.grid, {
            source: 'inventory',
            key: params.key,
            libraryOwner: params.owner,
            getDescriptor: () => this.grid.modules.get('core.inventory')
                ?.manager?.getSpawnDescriptor?.(params.cid, path),
            getStoredData: () => this.grid.modules.get('core.inventory')
                ?.manager?.resolveFolder?.(path)?.children
                ?.find?.((item) => item.cid === params.cid),
            getLocation: () => {
                const crumbs = this.grid.modules.get('core.inventory')
                    ?.manager?.listPath?.(path) || [];
                return crumbs.map((crumb) => crumb.name).filter(Boolean).join(' › ')
                    || 'Inventory';
            },
            setSpawnDefaults: (defaults) => this.grid.modules.get('core.inventory')
                ?.manager
                ?.setSpawnDefaults?.(params.cid, path, defaults),
            rename: (name) => this.grid.modules.get('core.inventory')
                ?.manager?.renameItem?.(params.cid, path, name)
        });
        return inspector.buildOptions(params);
    }

    // Local Files rows are catalog entries, not stored items: their window is
    // keyed by content hash and re-reads the catalog instead of holding a copy
    // of the row it was opened from.
    _buildLocalFilePropertiesOptions(params, seed = null) {
        const myKey = this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey || null;
        if (params?.owner && myKey && params.owner !== myKey) return null;
        const hash = String(params?.hash || '').toLowerCase();
        if (!/^[a-f0-9]{64}$/.test(hash)) return null;
        const inspector = new LocalFileProperties(this.grid, {
            hash,
            seed: seed?.hash === hash ? seed : null,
            getFile: () => this._findLocalFile(hash),
            canOpenInSpace: (file) => canOpenLocalFileInSpace(file),
            openInSpace: (file) => this._openLocalFileInSpace(file),
            openExternal: (file) => this._openLocalFileExternal(file),
            saveToDisk: (file) => this.manager.saveToDisk(file)
        });
        return inspector.buildOptions(params);
    }

    // Answer from rows an open Local Files pane already loaded — that list is
    // refreshed by the same events this window listens to, so a catalog scan
    // per open properties window would repeat work that just happened. A miss
    // is never trusted: a second window can hold an older list that predates
    // the file, so absence is confirmed against the catalog itself. Throwing
    // while core.files is away keeps a transient outage distinct from a row
    // that really went missing.
    async _findLocalFile(hash) {
        if (!hash) return null;
        for (const root of document.querySelectorAll?.('.ginv-root') || []) {
            const state = root._localState;
            if (!state?.loaded || !Array.isArray(state.rows)) continue;
            const row = state.rows.find((candidate) => candidate.hash === hash);
            if (row) return row;
        }
        const files = this.grid.modules.get('core.files')?.api;
        if (typeof files?.listLocalStorageFiles !== 'function') {
            throw new Error('Local file storage is still loading');
        }
        const rows = await files.listLocalStorageFiles();
        return (Array.isArray(rows) ? rows : []).find((row) => row.hash === hash) || null;
    }

    openLocalFileProperties(file, x = 40, y = 60) {
        const ui = this.grid.modules.get('core.ui');
        const windowManager = ui?.windowManager;
        const hash = String(file?.hash || '').toLowerCase();
        if (!windowManager || !/^[a-f0-9]{64}$/.test(hash)) return null;
        const existing = [...windowManager.windows].find((win) =>
            win.kind === LOCAL_FILE_PROPERTIES_KIND && win.params?.hash === hash);
        if (existing) {
            existing.activate?.();
            return existing;
        }
        const owner = this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey || null;
        const params = { owner, hash, name: file?.name || null, tab: 'Info' };
        const options = this._buildLocalFilePropertiesOptions(params, file);
        if (!options) return null;
        return ui.api?.createWindow?.({
            ...options,
            x,
            y,
            kind: LOCAL_FILE_PROPERTIES_KIND,
            params
        });
    }

    // Keep open local-file Properties windows in step with the catalog the
    // Local Files pane just re-read.
    _refreshLocalPropertiesWindows() {
        const windowManager = this.grid.modules.get('core.ui')?.windowManager;
        for (const win of windowManager?.windows || []) {
            if (win.kind === LOCAL_FILE_PROPERTIES_KIND) win.refresh?.();
        }
    }

    openStoredProperties({ source, cid = null, path = [], prefabId = null, x = 40, y = 60 }) {
        const ui = this.grid.modules.get('core.ui');
        const windowManager = ui?.windowManager;
        if (!windowManager) return null;
        const key = source === 'prefab'
            ? String(prefabId || '')
            : `${JSON.stringify(path || [])}:${String(cid || '')}`;
        if (!key || key === '[]:') return null;
        const existing = [...windowManager.windows].find((win) =>
            win.kind === 'stored-item-properties'
            && win.params?.source === source
            && win.params?.key === key);
        if (existing) {
            existing.activate?.();
            return existing;
        }
        const owner = this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey || null;
        const params = {
            owner,
            source,
            key,
            tab: 'Properties',
            ...(source === 'prefab'
                ? { prefabId }
                : { cid, path: [...(path || [])] })
        };
        const options = this._buildStoredPropertiesOptions(params);
        if (!options) return null;
        return ui.api?.createWindow?.({
            ...options,
            x,
            y,
            kind: 'stored-item-properties',
            params
        });
    }

    _injectStyles() {
        if (document.getElementById('grid-inventory-styles')) return;
        const style = document.createElement('style');
        style.id = 'grid-inventory-styles';
        style.textContent = `
            .ginv-root { display:flex; flex-direction:column; min-height:180px;
                height:calc(100% + 20px); margin:-10px -12px; font-size:12px; }
            .ginv-tabs { display:flex; align-items:center; gap:2px; padding:5px 10px 0;
                border-bottom:1px solid #3a3a4a; flex:0 0 auto; }
            .ginv-tab { appearance:none; background:transparent; color:#888; border:0;
                border-bottom:2px solid transparent; font:inherit; padding:5px 9px 6px;
                cursor:pointer; }
            .ginv-tab:hover { color:#ddd; }
            .ginv-tab[aria-selected="true"] { color:#fff; border-bottom-color:#6366f1; }
            .ginv-pane { display:flex; flex-direction:column; flex:1 1 auto; min-height:0; }
            .ginv-pane[hidden] { display:none; }
            .ginv-toolbar { display:flex; align-items:center; gap:6px; padding:6px 10px;
                border-bottom:1px solid #3a3a4a; flex:0 0 auto; }
            .ginv-toolbar select { background:#2a2a3a; color:#ddd; border:1px solid #444;
                border-radius:4px; font:inherit; padding:2px 4px; }
            .ginv-btn { background:#2a2a3a; color:#ccc; border:1px solid #444; border-radius:4px;
                font:inherit; padding:2px 7px; cursor:pointer; line-height:1.5; }
            .ginv-btn:hover { background:#34344a; color:#fff; }
            .ginv-search { flex:1 1 80px; min-width:56px; width:0; background:#2a2a3a; color:#ddd;
                border:1px solid #444; border-radius:4px; font:inherit; padding:2px 7px; }
            .ginv-search::placeholder { color:#666; }
            .ginv-search:focus { outline:none; border-color:#6366f1; }
            .ginv-crumbs { display:flex; align-items:center; gap:2px; padding:5px 10px;
                border-bottom:1px solid #2e2e3c; flex:0 0 auto; color:#aaa; flex-wrap:wrap; }
            .ginv-crumb { cursor:pointer; padding:1px 5px; border-radius:4px; white-space:nowrap;
                max-width:110px; overflow:hidden; text-overflow:ellipsis; }
            .ginv-crumb:hover, .ginv-crumb.ginv-drop-hover { background:rgba(99,102,241,0.3); color:#fff; }
            .ginv-count { margin-left:auto; color:#666; font-size:11px; white-space:nowrap; }
            .ginv-list { flex:1 1 auto; min-height:0; overflow-y:auto; padding:8px;
                scrollbar-width:thin; scrollbar-color:#555 transparent; align-content:start; }
            .ginv-list::-webkit-scrollbar { width:8px; }
            .ginv-list::-webkit-scrollbar-thumb { background:#4a4a58; border-radius:4px; }
            .ginv-list.ginv-grid { display:grid; grid-template-columns:repeat(auto-fill, minmax(74px, 1fr));
                gap:4px; }
            .ginv-list.grid-entity-drop-hover, .ginv-list.ginv-drop-hover {
                outline:2px dashed #6366f1; outline-offset:-3px;
                background:rgba(99,102,241,0.08); }
            .ginv-tile { display:flex; align-items:center; border-radius:6px; cursor:pointer;
                user-select:none; border:1px solid transparent; }
            .ginv-grid .ginv-tile { flex-direction:column; gap:2px; padding:7px 3px 5px;
                text-align:center; }
            .ginv-rows .ginv-tile { gap:8px; padding:4px 8px; }
            .ginv-tile:hover { background:rgba(99,102,241,0.15); }
            .ginv-tile.ginv-selected { background:rgba(99,102,241,0.28); border-color:#6366f1; }
            .ginv-tile.ginv-drop-hover { background:rgba(0,230,118,0.2); border-color:#00e676; }
            .ginv-icon { font-size:22px; line-height:1.2; }
            .ginv-rows .ginv-icon { font-size:15px; flex:0 0 auto; }
            .ginv-name { max-width:100%; overflow:hidden; color:#ddd; line-height:1.25;
                display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical;
                word-break:break-word; }
            .ginv-rows .ginv-name { flex:1; white-space:nowrap; text-overflow:ellipsis; display:block; }
            .ginv-sub { color:#777; font-size:10px; }
            .ginv-rows .ginv-sub { flex:0 0 auto; font-size:11px; }
            .ginv-empty { grid-column:1/-1; color:#777; text-align:center; padding:30px 12px; }
            .ginv-rename { background:#1c1c28; color:#fff; border:1px solid #6366f1; border-radius:3px;
                font:inherit; width:100%; padding:1px 3px; text-align:inherit; }
            .ginv-local-summary { color:#777; font-size:11px; padding:5px 10px;
                border-bottom:1px solid #2e2e3c; flex:0 0 auto; }
            .ginv-local-list { flex:1 1 auto; min-height:0; overflow-y:auto; padding:6px 8px;
                scrollbar-width:thin; scrollbar-color:#555 transparent; }
            .ginv-local-file { display:grid; grid-template-columns:24px minmax(0, 1fr) auto;
                align-items:center; gap:7px; min-height:38px; padding:4px 6px; border-radius:6px;
                border:1px solid transparent; cursor:grab; }
            .ginv-local-file:active { cursor:grabbing; }
            .ginv-local-file:hover, .ginv-local-file:focus-visible {
                background:rgba(99,102,241,0.15); border-color:rgba(99,102,241,0.35); outline:none; }
            .ginv-local-file.ginv-local-unavailable { opacity:0.78; }
            .ginv-local-main { min-width:0; }
            .ginv-local-name { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:#ddd; }
            .ginv-local-meta { display:flex; align-items:center; gap:5px; color:#777;
                font-size:10px; margin-top:2px; min-width:0; }
            .ginv-local-hash { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
            .ginv-tag { display:inline-flex; align-items:center; flex:0 0 auto; padding:1px 5px;
                border-radius:999px; font-size:9px; line-height:1.4; font-weight:600; }
            .ginv-tag-reference { color:#c4b5fd; background:rgba(124,58,237,0.24); }
            .ginv-tag-broken { color:#fecaca; background:rgba(220,38,38,0.25); }
            .ginv-tag-space { color:#a7f3d0; background:rgba(5,150,105,0.25); }
            .ginv-local-size { color:#aaa; white-space:nowrap; font-size:11px; }
        `;
        document.head.appendChild(style);
    }

    _buildContent(initialTab = null) {
        const root = document.createElement('div');
        root.className = 'ginv-root';
        root.dataset.gridInventoryWindow = '1';
        // records: cid -> { meta, path } for everything currently rendered
        // (browsing: all in state.path; searching: matches across subfolders).
        root._invState = {
            path: [],
            selection: new Set(),
            query: '',
            records: new Map(),
            activeTab: 'inventory'
        };

        const tabs = document.createElement('div');
        tabs.className = 'ginv-tabs';
        tabs.setAttribute('role', 'tablist');
        const inventoryTab = this._makeTabButton('Inventory', 'inventory', root);
        const localTab = this._makeTabButton('Local Files', 'local', root);
        const templateTab = this.templatePane
            ? this._makeTabButton('Prefabs', 'templates', root)
            : null;
        tabs.append(inventoryTab, localTab);
        if (templateTab) tabs.appendChild(templateTab);
        root.appendChild(tabs);

        const inventoryPane = document.createElement('div');
        inventoryPane.className = 'ginv-pane ginv-inventory-pane';
        inventoryPane.setAttribute('role', 'tabpanel');
        root._invPane = inventoryPane;

        inventoryPane.appendChild(this._buildToolbar(root));

        const crumbs = document.createElement('div');
        crumbs.className = 'ginv-crumbs';
        root._invCrumbs = crumbs;
        inventoryPane.appendChild(crumbs);

        const list = document.createElement('div');
        list.className = 'ginv-list';
        root._invList = list;
        // WorldInteractions dispatches 'grid:entity-drop' here when a
        // carried world entity is released over the element.
        list.dataset.gridEntityDrop = 'core:file core:directory core:module';
        list.addEventListener('grid:entity-drop', (e) => this._onEntityDrop(e, root));

        // Background interactions: click clears selection, right-click
        // opens the organize menu, drops move items into this folder.
        list.addEventListener('mousedown', (e) => {
            if (e.target === list && e.button === 0) {
                root._invState.selection.clear();
                this._renderInto(root);
            }
        });
        list.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            e.stopPropagation();
            // Tiles show their own menu (and stop propagation); anything
            // else inside the list counts as background.
            this._showBackgroundMenu(e, root);
        });
        this._makeInternalDropTarget(list, root, () => root._invState.path);

        inventoryPane.appendChild(list);
        root.append(inventoryPane, this._buildLocalPane(root));
        if (this.templatePane) {
            root._templatePane = this.templatePane.build();
            root.appendChild(root._templatePane);
        }
        root._invTabs = { inventory: inventoryTab, local: localTab };
        if (templateTab) root._invTabs.templates = templateTab;
        this._setTab(root, initialTab || 'inventory');
        this._renderInto(root);
        return root;
    }

    _makeTabButton(label, tab, root) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'ginv-tab';
        button.textContent = label;
        button.setAttribute('role', 'tab');
        button.addEventListener('click', () => this._setTab(root, tab));
        return button;
    }

    _setTab(root, tab) {
        // Accept the product term from new callers while retaining `templates`
        // as the version-1 persisted tab key for rollback compatibility.
        if (tab === 'prefabs') tab = 'templates';
        const state = root._invState;
        if (!state || !['inventory', 'local', 'templates'].includes(tab)) return;
        if (tab === 'templates' && !root._templatePane) tab = 'inventory';
        state.activeTab = tab;
        root._invPane.hidden = tab !== 'inventory';
        root._localPane.hidden = tab !== 'local';
        if (root._templatePane) root._templatePane.hidden = tab !== 'templates';
        for (const [name, button] of Object.entries(root._invTabs || {})) {
            button.setAttribute('aria-selected', String(name === tab));
        }
        if (tab === 'local' && !root._localState.loaded) {
            void this._refreshLocalFiles(root);
        }
        if (tab === 'templates') this.templatePane?.render(root._templatePane);
    }

    _buildLocalPane(root) {
        const pane = document.createElement('div');
        pane.className = 'ginv-pane ginv-local-pane';
        pane.setAttribute('role', 'tabpanel');
        pane.hidden = true;
        root._localPane = pane;
        root._localState = {
            query: '',
            sortBy: 'name',
            rows: [],
            loaded: false,
            loading: false,
            error: null,
            requestId: 0
        };

        const toolbar = document.createElement('div');
        toolbar.className = 'ginv-toolbar';
        const search = document.createElement('input');
        search.type = 'search';
        search.className = 'ginv-search';
        search.placeholder = 'Search local files…';
        search.title = 'Search stored and referenced local files';
        search.addEventListener('input', () => {
            root._localState.query = search.value;
            this._renderLocalFiles(root);
        });
        search.addEventListener('keydown', (event) => event.stopPropagation());

        const sort = document.createElement('select');
        sort.title = 'Sort local files';
        for (const [value, label] of [
            ['name', 'Name'],
            ['size', 'Size'],
            ['recent', 'Recent'],
            ['storage', 'Storage']
        ]) {
            const option = document.createElement('option');
            option.value = value;
            option.textContent = label;
            sort.appendChild(option);
        }
        sort.addEventListener('change', () => {
            root._localState.sortBy = sort.value;
            this._renderLocalFiles(root);
        });

        const refresh = document.createElement('button');
        refresh.type = 'button';
        refresh.className = 'ginv-btn';
        refresh.textContent = '↻';
        refresh.title = 'Refresh local files';
        refresh.setAttribute('aria-label', 'Refresh local files');
        refresh.addEventListener('click', () => void this._refreshLocalFiles(root));
        toolbar.append(search, sort, refresh);
        pane.appendChild(toolbar);

        const summary = document.createElement('div');
        summary.className = 'ginv-local-summary';
        pane.appendChild(summary);
        root._localSummary = summary;

        const list = document.createElement('div');
        list.className = 'ginv-local-list';
        pane.appendChild(list);
        root._localList = list;
        root._localToolbar = { search, sort, refresh };
        this._renderLocalFiles(root);
        return pane;
    }

    _buildToolbar(root) {
        const bar = document.createElement('div');
        bar.className = 'ginv-toolbar';

        const sortSel = document.createElement('select');
        sortSel.title = 'Sort by';
        for (const [value, label] of [['name', 'Name'], ['type', 'Type'], ['size', 'Size'], ['date', 'Date added']]) {
            const opt = document.createElement('option');
            opt.value = value;
            opt.textContent = label;
            sortSel.appendChild(opt);
        }
        sortSel.value = this.manager.prefs.sortBy;
        sortSel.addEventListener('change', () => this.manager.setPref('sortBy', sortSel.value));

        const dirBtn = document.createElement('button');
        dirBtn.className = 'ginv-btn';
        dirBtn.title = 'Toggle sort direction';
        dirBtn.addEventListener('click', () =>
            this.manager.setPref('sortDir', this.manager.prefs.sortDir === 'asc' ? 'desc' : 'asc'));

        const viewBtn = document.createElement('button');
        viewBtn.className = 'ginv-btn';
        viewBtn.title = 'Toggle grid/list view';
        viewBtn.addEventListener('click', () =>
            this.manager.setPref('view', this.manager.prefs.view === 'grid' ? 'list' : 'grid'));

        const search = document.createElement('input');
        search.type = 'search';
        search.className = 'ginv-search';
        search.placeholder = 'Search…';
        search.title = 'Search this folder and its subfolders';
        let searchTimer = null;
        search.addEventListener('input', () => {
            clearTimeout(searchTimer);
            searchTimer = setTimeout(() => {
                root._invState.query = search.value;
                root._invState.selection.clear();
                this._renderInto(root);
            }, 120);
        });
        search.addEventListener('keydown', (e) => {
            e.stopPropagation(); // keep typing away from world hotkeys
            if (e.key === 'Escape') {
                clearTimeout(searchTimer);
                this._clearSearch(root);
                this._renderInto(root);
                search.blur();
            }
        });

        const newFolderBtn = document.createElement('button');
        newFolderBtn.className = 'ginv-btn';
        newFolderBtn.textContent = '+ Folder';
        newFolderBtn.title = 'New folder';
        newFolderBtn.addEventListener('click', () => this._createFolder(root));

        bar.append(sortSel, dirBtn, viewBtn, search, newFolderBtn);
        root._invToolbar = { sortSel, dirBtn, viewBtn, search };
        return bar;
    }

    _clearSearch(root) {
        root._invState.query = '';
        if (root._invToolbar?.search) root._invToolbar.search.value = '';
    }

    // --- Rendering ---

    _refreshAll() {
        for (const root of document.querySelectorAll('.ginv-root')) {
            this._renderInto(root);
            if (root._invState?.activeTab === 'local') void this._refreshLocalFiles(root);
            if (root._invState?.activeTab === 'templates') {
                this.templatePane?.render(root._templatePane);
            }
        }
    }

    _scheduleLocalSpaceRefresh() {
        if (this._destroyed || this._localSpaceRefreshQueued) return;
        this._localSpaceRefreshQueued = true;
        queueMicrotask(() => {
            this._localSpaceRefreshQueued = false;
            if (this._destroyed) return;
            for (const root of document.querySelectorAll('.ginv-root')) {
                if (root._invState?.activeTab === 'local') void this._refreshLocalFiles(root);
            }
        });
    }

    async _refreshLocalFiles(root) {
        const state = root?._localState;
        if (!state || this._destroyed) return;
        const files = this.grid.modules.get('core.files')?.api;
        const requestId = ++state.requestId;
        state.loading = true;
        state.error = null;
        this._renderLocalFiles(root);
        try {
            if (typeof files?.listLocalStorageFiles !== 'function') {
                throw new Error('Local file storage is still loading');
            }
            const rows = await files.listLocalStorageFiles();
            if (this._destroyed || requestId !== state.requestId) return;
            state.rows = Array.isArray(rows) ? rows : [];
            state.loaded = true;
        } catch (error) {
            if (this._destroyed || requestId !== state.requestId) return;
            state.error = error?.message || 'Could not load local files';
        } finally {
            if (!this._destroyed && requestId === state.requestId) {
                state.loading = false;
                this._renderLocalFiles(root);
                if (state.loaded) this._refreshLocalPropertiesWindows();
            }
        }
    }

    _renderLocalFiles(root) {
        const state = root?._localState;
        const list = root?._localList;
        const summary = root?._localSummary;
        if (!state || !list || !summary) return;

        const query = state.query.trim().toLocaleLowerCase();
        const rows = state.rows.filter((file) => {
            if (!query) return true;
            return [file.name, file.hash, ...(file.aliases || [])]
                .some((value) => String(value || '').toLocaleLowerCase().includes(query));
        });
        const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
        rows.sort((a, b) => {
            if (state.sortBy === 'size') return (b.size || 0) - (a.size || 0) || collator.compare(a.name, b.name);
            if (state.sortBy === 'recent') {
                return (b.lastAccessAt || 0) - (a.lastAccessAt || 0) || collator.compare(a.name, b.name);
            }
            if (state.sortBy === 'storage') {
                const left = localStorageTag(a)?.label || 'Stored';
                const right = localStorageTag(b)?.label || 'Stored';
                return collator.compare(left, right) || collator.compare(a.name, b.name);
            }
            return collator.compare(a.name, b.name);
        });

        list.replaceChildren();
        if (state.loading && !state.loaded) {
            this._appendLocalMessage(list, 'Loading local files…');
        } else if (state.error && !state.loaded) {
            this._appendLocalMessage(list, state.error);
        } else if (!rows.length) {
            this._appendLocalMessage(list, query
                ? `No local files match “${state.query.trim()}”`
                : 'No files are stored locally yet');
        } else {
            for (const file of rows) list.appendChild(this._makeLocalFileRow(file));
        }

        const referenced = rows.filter((file) =>
            file.storageKind === 'reference' && file.available !== false).length;
        const broken = rows.filter((file) => file.referenced && file.available === false).length;
        const storedBytes = rows
            .filter((file) => file.storageKind === 'copy')
            .reduce((sum, file) => sum + (file.size || 0), 0);
        const parts = [
            query
                ? `${rows.length} of ${state.rows.length} file${state.rows.length === 1 ? '' : 's'}`
                : `${rows.length} file${rows.length === 1 ? '' : 's'}`,
            `${this._formatSize(storedBytes)} stored`
        ];
        if (referenced) parts.push(`${referenced} referenced`);
        if (broken) parts.push(`${broken} missing`);
        summary.textContent = parts.join(' · ') + (state.loading && state.loaded ? ' · Refreshing…' : '');
        root._localToolbar.refresh.disabled = state.loading;
    }

    _appendLocalMessage(list, text) {
        const message = document.createElement('div');
        message.className = 'ginv-empty';
        message.textContent = text;
        list.appendChild(message);
    }

    _makeLocalFileRow(file) {
        const row = document.createElement('div');
        row.className = 'ginv-local-file';
        row.tabIndex = 0;
        row.draggable = file.available !== false;
        if (file.available === false) row.classList.add('ginv-local-unavailable');
        row.title = file.available === false
            ? `${file.name}\n${file.hash}`
            : `${file.name}\n${file.hash}\nDrag to copy into the space`;

        const icon = document.createElement('span');
        icon.className = 'ginv-icon';
        icon.textContent = this._iconFor(file);

        const main = document.createElement('div');
        main.className = 'ginv-local-main';
        const name = document.createElement('div');
        name.className = 'ginv-local-name';
        name.textContent = file.name;
        const meta = document.createElement('div');
        meta.className = 'ginv-local-meta';
        const hash = document.createElement('span');
        hash.className = 'ginv-local-hash';
        hash.textContent = file.hash?.slice(0, 12) || 'No hash';
        meta.appendChild(hash);
        for (const tag of localStorageTags(file)) {
            const badge = document.createElement('span');
            badge.className = `ginv-tag ${tag.className}`;
            badge.textContent = tag.label;
            if (tag.title) badge.title = tag.title;
            meta.appendChild(badge);
        }
        main.append(name, meta);

        const size = document.createElement('span');
        size.className = 'ginv-local-size';
        size.textContent = this._formatSize(file.size || 0);
        row.append(icon, main, size);
        row.addEventListener('dragstart', (event) => {
            if (file.available === false || !event.dataTransfer) {
                event.preventDefault();
                return;
            }
            event.dataTransfer.setData(LOCAL_FILE_MIME, JSON.stringify({
                file: {
                    hash: file.hash,
                    name: file.name,
                    size: file.size,
                    mimeType: file.mimeType,
                    lastModified: file.lastModified,
                    modelUpAxis: file.modelUpAxis,
                    loopAnimation: file.loopAnimation,
                    animationSpeed: file.animationSpeed,
                    volume: file.volume,
                    showBezel: file.showBezel
                }
            }));
            event.dataTransfer.effectAllowed = 'copy';
        });
        row.addEventListener('dblclick', () => this._openLocalFile(file));
        row.addEventListener('keydown', (event) => {
            if (event.key !== 'Enter') return;
            event.preventDefault();
            this._openLocalFile(file);
        });
        row.addEventListener('contextmenu', (event) => {
            event.preventDefault();
            event.stopPropagation();
            this._showLocalFileMenu(event, file);
        });
        return row;
    }

    _openLocalFile(file) {
        if (file.available === false) {
            this.grid.modules.get('core.ui')?.api?.showNotification?.(
                `The referenced original for ${file.name} is missing or changed`, 4000);
            return false;
        }
        if (canOpenLocalFileInSpace(file)) return this._openLocalFileInSpace(file);
        return this._openLocalFileExternal(file);
    }

    _openLocalFileInSpace(file) {
        if (file.available === false || !canOpenLocalFileInSpace(file)) return false;
        this.grid.modules.emit('file:open-viewer', {
            localFile: {
                hash: file.hash,
                name: file.name,
                size: file.size,
                mimeType: resolveMimeType(file.mimeType, file.name)
            }
        });
        return true;
    }

    _openLocalFileExternal(file) {
        if (file.available === false) return false;
        return this.manager.openItem(file);
    }

    _showLocalFileMenu(event, file) {
        const unavailable = file.available === false;
        const actions = [{ header: file.referenced ? 'Referenced local file' : 'Stored local file' }];
        if (canOpenLocalFileInSpace(file)) {
            actions.push({
                label: 'Open in Space',
                icon: is3DModelType(file.mimeType, file.name) ? '🧊' : '🖼',
                disabled: unavailable,
                action: () => this._openLocalFileInSpace(file)
            });
        }
        actions.push(
            {
                label: 'Open External',
                icon: '🌐',
                disabled: unavailable,
                action: () => this._openLocalFileExternal(file)
            },
            {
                label: 'Save to Disk',
                icon: '💾',
                disabled: unavailable,
                action: () => this.manager.saveToDisk(file)
            },
            {
                label: 'Properties',
                icon: '⚙️',
                action: () => this.openLocalFileProperties(file, event.clientX, event.clientY)
            }
        );
        this.grid.modules.get('core.ui')?.api?.showContextMenu?.(
            event.clientX, event.clientY, actions);
    }

    _renderInto(root) {
        const state = root._invState;
        if (!state) return;
        state.path = this.manager.nearestValidPath(state.path);

        // Browsing shows the current folder; searching shows its subtree's
        // matches, each record keeping its own parent path.
        const searching = !!state.query.trim();
        let records;
        if (searching) {
            records = this.manager.searchItems(state.query, state.path);
        } else {
            const folder = this.manager.resolveFolder(state.path);
            records = (folder?.children || []).map((meta) => ({ meta, path: state.path }));
        }
        const order = new Map(this._sortItems(records.map((r) => r.meta)).map((m, i) => [m.cid, i]));
        records.sort((a, b) => order.get(a.meta.cid) - order.get(b.meta.cid));

        state.records = new Map(records.map((r) => [r.meta.cid, r]));
        for (const cid of [...state.selection]) {
            if (!state.records.has(cid)) state.selection.delete(cid);
        }

        const { sortSel, dirBtn, viewBtn } = root._invToolbar || {};
        const prefs = this.manager.prefs;
        if (sortSel) sortSel.value = prefs.sortBy;
        if (dirBtn) dirBtn.textContent = prefs.sortDir === 'asc' ? '↑' : '↓';
        if (viewBtn) viewBtn.textContent = prefs.view === 'grid' ? '☰' : '⊞';

        this._renderCrumbs(root, searching ? records.length : null);

        const list = root._invList;
        list.classList.toggle('ginv-grid', prefs.view === 'grid');
        list.classList.toggle('ginv-rows', prefs.view !== 'grid');
        list.innerHTML = '';

        if (!records.length) {
            const empty = document.createElement('div');
            empty.className = 'ginv-empty';
            empty.textContent = searching
                ? `No matches for “${state.query.trim()}”`
                : state.path.length
                    ? 'This folder is empty'
                    : 'Inventory is empty — drag files, folders, or module chips in';
            list.appendChild(empty);
            return;
        }

        for (const { meta, path } of records) {
            list.appendChild(this._makeTile(meta, root, path, searching));
        }
    }

    _renderCrumbs(root, matchCount = null) {
        const state = root._invState;
        const crumbsEl = root._invCrumbs;
        crumbsEl.innerHTML = '';

        const crumbs = this.manager.listPath(state.path);
        crumbs.forEach((crumb, i) => {
            if (i > 0) {
                const sep = document.createElement('span');
                sep.textContent = '›';
                sep.style.color = '#555';
                crumbsEl.appendChild(sep);
            }
            const el = document.createElement('span');
            el.className = 'ginv-crumb';
            el.textContent = i === 0 ? '🎒 ' + crumb.name : crumb.name;
            const crumbPath = state.path.slice(0, i);
            const isLast = i === crumbs.length - 1;
            if (!isLast || matchCount !== null) {
                el.addEventListener('click', () => {
                    this._clearSearch(root);
                    state.path = crumbPath;
                    state.selection.clear();
                    this._renderInto(root);
                });
            }
            if (!isLast) {
                this._makeInternalDropTarget(el, root, () => crumbPath);
            } else {
                el.style.color = '#ddd';
            }
            crumbsEl.appendChild(el);
        });

        if (matchCount !== null) {
            const sep = document.createElement('span');
            sep.textContent = '›';
            sep.style.color = '#555';
            const scope = document.createElement('span');
            scope.className = 'ginv-crumb';
            scope.style.color = '#ddd';
            scope.textContent = `🔍 “${state.query.trim()}”`;
            crumbsEl.append(sep, scope);
        }

        const count = document.createElement('span');
        count.className = 'ginv-count';
        if (matchCount !== null) {
            count.textContent = `${matchCount} match${matchCount === 1 ? '' : 'es'}`;
        } else {
            const folder = this.manager.resolveFolder(state.path);
            const n = folder?.children?.length || 0;
            const bytes = (folder?.children || []).reduce((sum, c) => sum + (c.size || 0), 0);
            count.textContent = `${n} item${n === 1 ? '' : 's'}${bytes ? ' · ' + this._formatSize(bytes) : ''}`;
        }
        crumbsEl.appendChild(count);
    }

    _makeTile(meta, root, itemPath, searching = false) {
        const state = root._invState;
        const tile = document.createElement('div');
        tile.className = 'ginv-tile';
        tile.dataset.cid = meta.cid;
        tile.draggable = true;
        if (state.selection.has(meta.cid)) tile.classList.add('ginv-selected');

        const icon = document.createElement('span');
        icon.className = 'ginv-icon';
        icon.textContent = this._iconFor(meta);

        const name = document.createElement('span');
        name.className = 'ginv-name';
        name.textContent = meta.name;
        name.title = meta.name;

        const sub = document.createElement('span');
        sub.className = 'ginv-sub';
        if (searching) {
            // Where the match lives, relative to the search scope.
            const crumbs = this.manager.listPath(itemPath);
            sub.textContent = `in ${crumbs[crumbs.length - 1]?.name || 'Inventory'}`;
            sub.title = crumbs.map((c) => c.name).join(' › ');
        } else {
            sub.textContent = meta.isDirectory
                ? `${meta.children?.length || 0} item${(meta.children?.length || 0) === 1 ? '' : 's'}`
                : meta.itemType === 'module'
                    ? `${meta.moduleType === 'core' ? 'core' : 'external'} module${meta.version ? ` · v${meta.version}` : ''}`
                    : this._formatSize(meta.size || 0);
        }

        tile.append(icon, name, sub);

        tile.addEventListener('click', (e) => {
            e.stopPropagation();
            if (e.ctrlKey || e.metaKey) {
                if (state.selection.has(meta.cid)) state.selection.delete(meta.cid);
                else state.selection.add(meta.cid);
            } else {
                state.selection.clear();
                state.selection.add(meta.cid);
            }
            this._renderInto(root);
        });

        tile.addEventListener('dblclick', (e) => {
            e.stopPropagation();
            if (meta.isDirectory) {
                this._clearSearch(root);
                state.path = [...itemPath, meta.cid];
                state.selection.clear();
                this._renderInto(root);
            } else if (meta.itemType === 'module') {
                this.grid.modules.get('core.ui')?.api?.openCyberdeck?.('modules');
            } else {
                this.manager.openItem(meta);
            }
        });

        tile.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (!state.selection.has(meta.cid)) {
                state.selection.clear();
                state.selection.add(meta.cid);
                this._renderInto(root);
            }
            this._showItemMenu(e, meta, root, itemPath);
        });

        tile.addEventListener('dragstart', (e) => {
            if (!state.selection.has(meta.cid)) {
                state.selection.clear();
                state.selection.add(meta.cid);
                // Update classes in place — re-rendering here would remove
                // the dragged node and cancel the drag.
                for (const t of root._invList.querySelectorAll('.ginv-tile')) {
                    t.classList.toggle('ginv-selected', t === tile);
                }
            }
            e.dataTransfer.setData(INVENTORY_MIME, JSON.stringify({
                records: this._selectedRecords(root).map(({ cid, path }) => ({ cid, path }))
            }));
            e.dataTransfer.effectAllowed = 'copyMove';
        });

        if (meta.isDirectory) {
            this._makeInternalDropTarget(tile, root, () => [...itemPath, meta.cid]);
        }
        return tile;
    }

    _sortItems(items) {
        const { sortBy, sortDir } = this.manager.prefs;
        const dir = sortDir === 'desc' ? -1 : 1;
        const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
        const ext = (m) => m.isDirectory ? '' : (m.name?.includes('.') ? m.name.split('.').pop().toLowerCase() : '');

        return [...items].sort((a, b) => {
            if (!!a.isDirectory !== !!b.isDirectory) return a.isDirectory ? -1 : 1;
            let cmp = 0;
            if (sortBy === 'type') cmp = collator.compare(ext(a), ext(b));
            else if (sortBy === 'size') cmp = (a.size || 0) - (b.size || 0);
            else if (sortBy === 'date') cmp = (a.addedAt || a.lastModified || 0) - (b.addedAt || b.lastModified || 0);
            if (!cmp) cmp = collator.compare(a.name || '', b.name || '');
            return cmp * dir;
        });
    }

    _iconFor(meta) {
        if (meta.isDirectory) return '📁';
        if (meta.itemType === 'module') return '▣';
        const m = meta.mimeType || '';
        if (m.startsWith('image/')) return '🖼️';
        if (m.startsWith('video/')) return '🎬';
        if (m.startsWith('audio/')) return '🎵';
        if (m === 'application/pdf') return '📕';
        if (m.startsWith('model/')) return '🧊';
        if (/(zip|tar|gzip|rar|7z)/.test(m)) return '🗜️';
        if (m.startsWith('text/') || /(json|xml|javascript)/.test(m)) return '📄';
        return '📦';
    }

    _formatSize(bytes) {
        if (!bytes) return '0 B';
        if (bytes < 1024) return `${bytes} B`;
        if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
        if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
        return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
    }

    // --- Drag & drop ---

    // Accepts inventory-item drags: folder tiles, breadcrumbs, and the list
    // background (move to the viewed folder, e.g. from another window).
    _makeInternalDropTarget(el, root, getPath) {
        el.addEventListener('dragover', (e) => {
            const inventoryDrag = e.dataTransfer?.types?.includes(INVENTORY_MIME);
            const worldSaveDrag = e.dataTransfer?.types?.includes(WORLD_SAVE_DRAG_MIME);
            if (!inventoryDrag && !worldSaveDrag) return;
            e.preventDefault();
            e.stopPropagation();
            e.dataTransfer.dropEffect = worldSaveDrag ? 'copy' : 'move';
            el.classList.add('ginv-drop-hover');
        });
        el.addEventListener('dragleave', () => el.classList.remove('ginv-drop-hover'));
        el.addEventListener('drop', async (e) => {
            const inventoryDrag = e.dataTransfer?.types?.includes(INVENTORY_MIME);
            const worldSaveDrag = e.dataTransfer?.types?.includes(WORLD_SAVE_DRAG_MIME);
            if (!inventoryDrag && !worldSaveDrag) return;
            e.preventDefault();
            e.stopPropagation();
            el.classList.remove('ginv-drop-hover');
            let payload = null;
            try {
                payload = JSON.parse(e.dataTransfer.getData(
                    worldSaveDrag ? WORLD_SAVE_DRAG_MIME : INVENTORY_MIME));
            } catch (err) { /* foreign payload */ }

            if (worldSaveDrag) {
                const descriptor = this.grid.modules.get('core.spaces')?.api
                    ?.exportWorldSave?.(payload?.saveId);
                const file = worldSaveDescriptorToFile(descriptor);
                if (!file) return;
                const added = await this.manager.addFile(file, getPath());
                this.grid.modules.get('core.ui')?.api?.showNotification?.(
                    added
                        ? `Added ${added.name} to inventory`
                        : 'Could not add the world save to inventory',
                    3000
                );
                return;
            }

            if (!payload?.records?.length) return;

            const toPath = getPath();
            // Dropping a folder onto its own tile is a no-op, not a move.
            const records = payload.records.filter((r) => r.cid !== toPath[toPath.length - 1]);
            if (!records.length) return;
            this.manager.moveRecords(records, toPath);
        });
    }

    // Whether this drag-out should keep the item stored (copy semantics).
    // Alt inverts whichever default the user picked in Settings.
    _keepOnDrop(e) {
        return this.manager.copyOnDragOut ? !e.altKey : e.altKey;
    }

    // Drop outside any inventory window: place the items into the world at
    // the point under the cursor. Alt inverts the configured move/copy default.
    async _dropIntoWorld(e) {
        let payload = null;
        try {
            payload = JSON.parse(e.dataTransfer.getData(INVENTORY_MIME));
        } catch (err) { /* not ours */ }
        if (!payload?.records?.length) return;

        // Placements into a visited layer always keep the item stored —
        // the owner may still deny the optimistic spawn.
        const keep = this._keepOnDrop(e) || this.manager.isVisiting();
        const position = this.manager.dropPosition(e.clientX, e.clientY);
        const spawned = await this.manager.placeRecords(
            payload.records, position, { keep });
        if (spawned.length) {
            this.grid.modules.get('core.ui')?.api?.showNotification?.(
                `Placed ${spawned.length} item${spawned.length === 1 ? '' : 's'} in the world` +
                (keep ? ' (kept in inventory)' : ''), 2500);
        }
    }

    // Local Files is a catalog over durable bytes, not a movable store. A
    // drag from that tab therefore always creates a new world entity and
    // never removes or mutates the catalog entry.
    async _dropLocalFileIntoWorld(e) {
        let payload = null;
        try {
            payload = JSON.parse(e.dataTransfer.getData(LOCAL_FILE_MIME));
        } catch (err) { /* not ours */ }
        if (!payload?.file?.hash) return;

        const position = this.manager.dropPosition(e.clientX, e.clientY);
        const entity = await this.manager.placeLocalFileInWorld(payload.file, position);
        if (entity) {
            this.grid.modules.get('core.ui')?.api?.showNotification?.(
                `Placed a copy of ${payload.file.name || 'local file'} in the world`, 2500);
        }
    }

    // A world entity was released over this window (custom entity drag,
    // relayed by WorldInteractions). Consume supported capturable entities;
    // anything refused falls through to a normal world drop.
    _onEntityDrop(e, root) {
        const state = root._invState;
        const entities = this.grid.modules.get('core.entities');
        const droppable = (e.detail?.entityIds || []).filter((id) => {
            const type = entities?.api?.get?.(id)?.type;
            return type === 'core:file' || type === 'core:directory' || type === 'core:module';
        });
        const accepted = droppable.filter((id) =>
            this.manager.canCaptureEntity(entities?.api?.get?.(id)));
        if (!accepted.length) {
            if (droppable.length && this.manager.isVisiting()) {
                this.grid.modules.get('core.ui')?.api?.showNotification?.(
                    'Only items you own can be stored while visiting', 3000);
            }
            return; // leave the drop to the world
        }

        e.preventDefault(); // consumed: WorldInteractions skips world placement
        const path = [...state.path];
        e.detail.respondWith?.(
            this.manager.captureEntities(accepted, path).then((result) => {
                if (result?.undo) {
                    e.detail.registerUndo?.({
                        label: 'store in inventory',
                        undo: result.undo,
                        redo: result.redo
                    });
                }
            })
        );
    }

    // --- Menus & actions ---

    // Selected items as { cid, path, meta } records (paths matter for
    // search results, which mix items from different parent folders).
    _selectedRecords(root) {
        const state = root._invState;
        return [...state.selection]
            .map((cid) => state.records.get(cid))
            .filter(Boolean)
            .map(({ meta, path }) => ({ cid: meta.cid, path, meta }));
    }

    _showItemMenu(e, meta, root, itemPath) {
        const ui = this.grid.modules.get('core.ui');
        const state = root._invState;
        const selected = this._selectedRecords(root);
        const multi = selected.length > 1;
        const searching = !!state.query.trim();
        const items = [];

        const openFolder = (path) => {
            this._clearSearch(root);
            state.path = path;
            state.selection.clear();
            this._renderInto(root);
        };

        if (multi) {
            items.push({ header: `${selected.length} items` });
        } else if (meta.isDirectory) {
            items.push(
                { header: 'Folder' },
                { label: 'Open', icon: '📂', action: () => openFolder([...itemPath, meta.cid]) }
            );
        } else if (meta.itemType === 'module') {
            items.push(
                { header: 'Module Chip' },
                {
                    label: 'Open in Cyberdeck',
                    icon: '🖥️',
                    action: () => this.grid.modules.get('core.ui')?.api?.openCyberdeck?.('modules')
                }
            );
        } else {
            items.push(
                { header: 'File' },
                { label: 'Open', icon: '📄', action: () => this.manager.openItem(meta) },
                { label: 'Save to Disk', icon: '💾', action: () => this.manager.saveToDisk(meta) },
                {
                    label: 'Properties',
                    icon: '⚙️',
                    action: () => this.openStoredProperties({
                        source: 'inventory',
                        cid: meta.cid,
                        path: itemPath,
                        x: e.clientX,
                        y: e.clientY
                    })
                }
            );
        }

        if (searching && !multi) {
            items.push({
                label: 'Show in Folder',
                icon: '📍',
                action: () => {
                    openFolder(itemPath);
                    state.selection.add(meta.cid);
                    this._renderInto(root);
                }
            });
        }

        items.push({
            label: multi ? `Place ${selected.length} in World` : 'Place in World',
            icon: '🌍',
            action: () => this.manager.placeRecords(selected)
        });

        if (!multi) {
            items.push({
                label: 'Rename',
                icon: '✏️',
                action: () => this._beginRename(meta, root, itemPath)
            });
        }

        items.push(
            { separator: true },
            {
                label: multi ? `Delete ${selected.length} Items` : 'Delete',
                icon: '🗑',
                submenu: [{
                    label: 'Confirm Delete',
                    icon: '⚠️',
                    action: async () => {
                        const removed = await this.manager.removeRecords(selected);
                        ui?.api?.showNotification?.(
                            `Deleted ${removed} item${removed === 1 ? '' : 's'} from inventory`, 2500);
                    }
                }]
            }
        );

        ui?.api?.showContextMenu?.(e.clientX, e.clientY, items);
    }

    _showBackgroundMenu(e, root) {
        const ui = this.grid.modules.get('core.ui');
        const prefs = this.manager.prefs;
        const check = (on) => on ? '✔' : ' ';

        ui?.api?.showContextMenu?.(e.clientX, e.clientY, [
            { header: 'Inventory' },
            { label: 'New Folder', icon: '📁', action: () => this._createFolder(root) },
            {
                label: 'Sort By',
                icon: '⇅',
                submenu: [
                    ...[['name', 'Name'], ['type', 'Type'], ['size', 'Size'], ['date', 'Date added']].map(
                        ([value, label]) => ({
                            label,
                            icon: check(prefs.sortBy === value),
                            action: () => this.manager.setPref('sortBy', value)
                        })),
                    { separator: true },
                    {
                        label: prefs.sortDir === 'asc' ? 'Descending' : 'Ascending',
                        icon: prefs.sortDir === 'asc' ? '↓' : '↑',
                        action: () => this.manager.setPref('sortDir', prefs.sortDir === 'asc' ? 'desc' : 'asc')
                    }
                ]
            },
            {
                label: prefs.view === 'grid' ? 'List View' : 'Grid View',
                icon: prefs.view === 'grid' ? '☰' : '⊞',
                action: () => this.manager.setPref('view', prefs.view === 'grid' ? 'list' : 'grid')
            }
        ]);
    }

    async _createFolder(root) {
        const state = root._invState;
        // A folder created mid-search wouldn't be visible; drop the query
        // so the rename input has a tile to live in.
        this._clearSearch(root);
        const meta = await this.manager.createFolder('New Folder', state.path);
        if (meta) this._beginRename(meta, root, state.path);
    }

    // Inline rename: swap the tile's label for an input in place.
    _beginRename(meta, root, itemPath) {
        const list = root._invList;
        const tile = list.querySelector(`.ginv-tile[data-cid="${meta.cid}"]`);
        const nameEl = tile?.querySelector('.ginv-name');
        if (!nameEl) return;

        const input = document.createElement('input');
        input.className = 'ginv-rename';
        input.value = meta.name;
        nameEl.replaceWith(input);
        input.focus();
        const dot = meta.name.lastIndexOf('.');
        input.setSelectionRange(0, !meta.isDirectory && dot > 0 ? dot : meta.name.length);

        let done = false;
        const commit = (save) => {
            if (done) return;
            done = true;
            const name = input.value.trim();
            if (save && name && name !== meta.name) {
                this.manager.renameItem(meta.cid, itemPath, name);
            } else {
                this._renderInto(root);
            }
        };
        input.addEventListener('keydown', (e) => {
            e.stopPropagation();
            if (e.key === 'Enter') commit(true);
            if (e.key === 'Escape') commit(false);
        });
        input.addEventListener('blur', () => commit(true));
        input.addEventListener('click', (e) => e.stopPropagation());
        input.addEventListener('dblclick', (e) => e.stopPropagation());
        input.addEventListener('mousedown', (e) => e.stopPropagation());
    }
}
