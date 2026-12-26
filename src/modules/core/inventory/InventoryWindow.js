// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { is3DModelType, resolveMimeType } from '../files/FileTypeSupport.js';
import {
    canReferenceComputerFile,
    findFileDropTarget,
    isComputerFileDrag,
    pickComputerFiles,
    snapshotDroppedFiles
} from '../files/ComputerFiles.js';
import { describeMissingRemoval } from '../files/MissingFilesWindow.js';
import {
    LIST_MARQUEE_CSS,
    ListMarquee,
    isDeselectAllShortcut,
    isSelectAllShortcut,
    isTextEntryTarget,
    resolveListClickSelection
} from '../ui/ListSelection.js';
import {
    WORLD_SAVE_DRAG_MIME,
    worldSaveDescriptorToFile
} from '../spaces/WorldSaveFile.js';
import { attachFilePreview } from './FileInfoFormat.js';
import { folderColor } from './FolderColor.js';
import { LOCAL_FILE_PROPERTIES_KIND, LocalFileProperties } from './LocalFileProperties.js';
import { PrefabPane } from './ObjectTemplatePane.js';
import { StoredItemProperties } from './StoredItemProperties.js';
import { appendIconLabel, renderIconValue, setGridIcon } from '../ui/icons/GridIcon.js';
import { enableTabStripWheelScroll } from '../ui/TabStripScroll.js';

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

// The subset of a catalog row that survives a drag. Everything here is either
// needed to find the bytes again or is a per-file playback/display default the
// spawned entity should inherit.
export function localFileDragPayload(file) {
    return {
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
    };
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
 * - Items crossing the Inventory boundary copy by default. Hold Alt to move
 *   instead; the Settings toggle can reverse those gestures.
 *   Dropping on a folder tile or crumb moves items within the inventory.
 * - Files dragged in from the computer are stored, never placed: on the
 *   Inventory tab they land in the folder under the pointer (or the one being
 *   viewed), on Local Files only their bytes are kept. Add Files does the same
 *   through the system picker.
 * - World entities drag IN via the normal entity drag: WorldInteractions
 *   dispatches 'grid:entity-drop' on the list element (marked with
 *   data-grid-entity-drop) when a carried entity is released over it.
 * - Right-click items or empty space for organize actions (open, place,
 *   rename, delete, new folder, sort). Open on a previewable stored file
 *   shows it in a managed 2D viewer window inside Grid; Open External is the
 *   separate OS hand-off.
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
        // A drop of many files finishes storing one file at a time; settle
        // briefly so the catalog is read once per burst, not once per file.
        this.grid.modules.on('files:storage-changed', () => {
            clearTimeout(this._storageRefreshTimer);
            this._storageRefreshTimer = setTimeout(refreshLocalSpaceState, 150);
        });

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

        // Computer files are taken in the capture phase so the world's own
        // drop handler never sees a file aimed at this window.
        this._onComputerDragOver = (e) => {
            const target = this._computerDropTarget(e);
            this._setComputerDropHover(target?.hover || null);
            if (!target) return;
            e.preventDefault();
            e.stopPropagation();
            e.dataTransfer.dropEffect = 'copy';
        };
        this._onComputerDrop = (e) => {
            const target = this._computerDropTarget(e);
            this._setComputerDropHover(null);
            if (!target) return;
            e.preventDefault();
            e.stopPropagation();
            // Snapshot now: the entries are unreadable after this dispatch.
            void this._addComputerFiles(target.root, snapshotDroppedFiles(e), target.path);
        };
        this._onComputerDragLeave = (e) => {
            if (e.relatedTarget === null) this._setComputerDropHover(null);
        };
        document.addEventListener('dragover', this._onComputerDragOver, true);
        document.addEventListener('drop', this._onComputerDrop, true);
        document.addEventListener('dragleave', this._onComputerDragLeave, true);
    }

    destroy() {
        this._destroyed = true;
        this._marquee?.destroy();
        this._marquee = null;
        for (const root of document.querySelectorAll?.('.ginv-root') || []) {
            this._disposeFilePreviews(root);
        }
        this.templatePane?.destroy?.();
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
        document.removeEventListener('dragover', this._onComputerDragOver, true);
        document.removeEventListener('drop', this._onComputerDrop, true);
        document.removeEventListener('dragleave', this._onComputerDragLeave, true);
        this._setComputerDropHover(null);
        clearTimeout(this._storageRefreshTimer);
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
            contentPadding: false,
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
            setFolderColor: (color) => this.grid.modules.get('core.inventory')
                ?.manager?.setFolderColor?.(params.cid, path, color),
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
            saveToDisk: (file) => this.manager.saveToDisk(file),
            placeInWorld: (file) => this._placeLocalFile(file)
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
                height:100%; font-size:12px; }
            .ginv-tabs { display:flex; align-items:center; gap:2px; padding:5px 10px 0;
                border-bottom:1px solid #3a3a4a; flex:0 0 auto; overflow-x:auto;
                scrollbar-width:thin; scrollbar-color:#555 transparent; }
            .ginv-tabs::-webkit-scrollbar { height:4px; }
            .ginv-tabs::-webkit-scrollbar-thumb { background:#555; border-radius:2px; }
            .ginv-tab { appearance:none; background:transparent; color:#888; border:0;
                flex:0 0 auto; white-space:nowrap;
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
            .ginv-crumb:hover, .ginv-crumb.ginv-drop-hover, .ginv-crumb.ginv-file-hover { background:rgba(99,102,241,0.3); color:#fff; }
            .ginv-count { margin-left:auto; color:#666; font-size:11px; white-space:nowrap; }
            .ginv-list { flex:1 1 auto; min-height:0; overflow-y:auto; padding:8px;
                scrollbar-width:thin; scrollbar-color:#555 transparent; align-content:start;
                outline:0; user-select:none; }
            /* The list is a tab stop only so Select All has a home; a ring
               around the whole pane would read as a focused control. */
            .ginv-list:focus-visible { outline:1px solid rgba(99,102,241,0.5);
                outline-offset:-3px; }
            .ginv-marquee { ${LIST_MARQUEE_CSS} }
            .ginv-list::-webkit-scrollbar { width:8px; }
            .ginv-list::-webkit-scrollbar-thumb { background:#4a4a58; border-radius:4px; }
            .ginv-list.ginv-grid { display:grid; grid-template-columns:repeat(auto-fill, minmax(74px, 1fr));
                gap:8px 4px; }
            /* Keep the grid cell separate from the draggable/selectable tile.
               CSS Grid stretches the cell to the tallest item in its row; the
               transparent remainder is an intentional marquee-start gutter. */
            .ginv-list.ginv-grid > .ginv-tile-slot { display:flex; align-items:flex-start;
                justify-content:center; min-width:0; }
            .ginv-list.ginv-grid > .ginv-tile-slot > .ginv-tile { box-sizing:border-box;
                flex:0 1 auto; min-width:72px; max-width:100%; }
            .ginv-list.ginv-rows > .ginv-tile-slot { display:contents; }
            .ginv-list.grid-entity-drop-hover, .ginv-list.ginv-drop-hover,
            .ginv-list.ginv-file-hover, .ginv-local-list.ginv-file-hover {
                outline:2px dashed #6366f1; outline-offset:-3px;
                background:rgba(99,102,241,0.08); }
            .ginv-tile { display:flex; align-items:center; border-radius:6px; cursor:pointer;
                user-select:none; border:1px solid transparent; }
            .ginv-grid .ginv-tile { flex-direction:column; gap:2px; padding:7px 3px 5px;
                text-align:center; }
            .ginv-rows .ginv-tile { gap:8px; padding:4px 8px; }
            .ginv-tile:hover { background:rgba(99,102,241,0.15); }
            .ginv-tile.ginv-selected { background:rgba(99,102,241,0.28); border-color:#6366f1; }
            .ginv-tile.ginv-drop-hover, .ginv-tile.ginv-file-hover { background:rgba(0,230,118,0.2); border-color:#00e676; }
            .ginv-preview { display:flex; align-items:center; justify-content:center;
                width:64px; height:46px; flex:0 0 auto; border-radius:5px;
                background:rgba(15,23,42,0.5); overflow:hidden; }
            .ginv-icon { font-size:22px; line-height:1.2; }
            .ginv-rows .ginv-preview { width:40px; height:32px; }
            .ginv-rows .ginv-icon { font-size:15px; flex:0 0 auto; }
            .ginv-name { max-width:100%; overflow:hidden; color:#ddd; line-height:1.25;
                display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical;
                word-break:break-word; }
            .ginv-rows .ginv-name { flex:1; white-space:nowrap; text-overflow:ellipsis; display:block; }
            .ginv-sub { color:#777; font-size:10px; }
            .ginv-rows .ginv-sub { flex:0 0 auto; font-size:11px; }
            .ginv-empty { grid-column:1/-1; color:#777; text-align:center; padding:30px 12px; }
            /* The lists suppress text selection so a drag box never smears a
               highlight across labels; an inline rename still needs it. */
            .ginv-rename { background:#1c1c28; color:#fff; border:1px solid #6366f1; border-radius:3px;
                font:inherit; width:100%; padding:1px 3px; text-align:inherit; user-select:text; }
            .ginv-empty-add { display:block; margin:12px auto 0; padding:6px 14px; }
            .ginv-local-summary { color:#777; font-size:11px; padding:5px 10px;
                border-bottom:1px solid #2e2e3c; flex:0 0 auto; }
            .ginv-local-list { flex:1 1 auto; min-height:0; overflow-y:auto; padding:8px;
                scrollbar-width:thin; scrollbar-color:#555 transparent; outline:0;
                user-select:none; align-content:start; }
            .ginv-local-list.ginv-grid { display:grid;
                grid-template-columns:repeat(auto-fill, minmax(74px, 1fr)); gap:8px 4px; }
            /* As in the Inventory grid, the track is larger than the draggable
               card. Its transparent remainder is usable marquee-start space. */
            .ginv-local-list.ginv-grid > .ginv-local-file-slot { display:flex;
                align-items:flex-start; justify-content:center; min-width:0; }
            .ginv-local-list.ginv-grid > .ginv-local-file-slot > .ginv-local-file {
                box-sizing:border-box; flex:0 1 auto; min-width:72px; max-width:100%; }
            .ginv-local-list.ginv-rows > .ginv-local-file-slot { display:contents; }
            .ginv-local-list:focus-visible { outline:1px solid rgba(99,102,241,0.5);
                outline-offset:-3px; }
            .ginv-local-file.ginv-selected { background:rgba(99,102,241,0.28);
                border-color:#6366f1; }
            .ginv-local-file { display:grid; grid-template-columns:40px minmax(0, 1fr) auto;
                align-items:center; gap:7px; min-height:38px; padding:4px 6px; border-radius:6px;
                border:1px solid transparent; cursor:grab; }
            .ginv-local-list.ginv-grid .ginv-local-file { display:flex; flex-direction:column;
                justify-content:flex-start; gap:2px; min-width:0; padding:7px 3px 5px;
                text-align:center; }
            .ginv-local-list.ginv-grid .ginv-preview { width:64px; height:46px; }
            .ginv-local-list.ginv-grid .ginv-icon { font-size:22px; }
            .ginv-local-list.ginv-grid .ginv-local-main { width:100%; }
            .ginv-local-list.ginv-grid .ginv-local-name { line-height:1.25; white-space:normal;
                display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical;
                word-break:break-word; }
            .ginv-local-list.ginv-grid .ginv-local-meta { display:none; }
            .ginv-local-list.ginv-grid .ginv-local-size { color:#777; font-size:10px; }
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
            .gtemplate-card { position:relative; }
            /* Contain, not cover: a Prefab preview is framed on the object,
               so cropping it to the tile would cut the object's edges off. */
            .gtemplate-thumb { width:100%; height:100%; object-fit:contain;
                display:block; border-radius:5px; pointer-events:none; }
            .gtemplate-list.ginv-grid .gtemplate-card { justify-content:flex-start; }
            .gtemplate-list.ginv-rows .gtemplate-card { min-width:0; }
            .gtemplate-list.ginv-rows .gtemplate-details { flex:1 1 auto; min-width:0; }
            .gtemplate-list.ginv-rows .gtemplate-actions { display:flex; gap:4px; flex:0 0 auto; }
            .gtemplate-list.ginv-rows .gtemplate-actions .ginv-btn { margin-top:0 !important;
                padding-inline:5px; }
            .gtemplate-list.ginv-grid .gtemplate-details { max-width:100%; min-width:0; }
            /* Icon view follows Inventory's compact file-browser tiles. The
               direct actions remain in list view; double-click and the context
               menu provide the same placement actions in the grid. */
            .gtemplate-list.ginv-grid .gtemplate-actions { display:none; }
        `;
        document.head.appendChild(style);
    }

    _buildContent(initialTab = null) {
        const root = document.createElement('div');
        root.className = 'ginv-root';
        root.dataset.gridInventoryWindow = '1';
        root.dataset.gridFileDrop = 'window';
        // records: cid -> { meta, path } for everything currently rendered
        // (browsing: all in state.path; searching: matches across subfolders).
        root._invState = {
            path: [],
            selection: new Set(),
            // Where a Shift click measures its run from. Cleared whenever the
            // listed set changes underneath it (folder, search, tab).
            anchorCid: null,
            query: '',
            records: new Map(),
            activeTab: 'inventory'
        };

        const tabs = document.createElement('div');
        tabs.className = 'ginv-tabs';
        tabs.setAttribute('role', 'tablist');
        enableTabStripWheelScroll(tabs);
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
        list.tabIndex = 0;
        list.setAttribute('role', 'listbox');
        list.setAttribute('aria-multiselectable', 'true');
        list.setAttribute('aria-label', 'Inventory items');
        list.title = 'Click to select, Shift or Ctrl/Cmd click to extend, Ctrl/Cmd+A for all. '
            + 'Drag across empty space to box-select.';
        root._invList = list;
        // WorldInteractions dispatches 'grid:entity-drop' here when a
        // carried world entity is released over the element.
        list.dataset.gridEntityDrop = 'core:file core:directory core:module';
        list.addEventListener('grid:entity-drop', (e) => this._onEntityDrop(e, root));

        // Background interactions: press-and-drag box-selects (a press that
        // never moves is a click that clears the selection), right-click
        // opens the organize menu, drops move items into this folder.
        list.addEventListener('pointerdown', (e) => {
            if (e.button !== 0 || e.target?.closest?.('.ginv-tile')) return;
            list.focus?.();
            this._startTileMarquee(e, root);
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
        // Select All belongs to whichever pane is showing. preventDefault also
        // keeps KeyA from reaching InputController and strafing the avatar.
        root.addEventListener('keydown', (e) => this._handleSelectionShortcut(e, root));
        this._setTab(root, initialTab || 'inventory');
        this._renderInto(root);
        return root;
    }

    // --- Selection ---

    // Only one drag box can be in flight at a time, so the panes share the
    // controller and hand it the container and item shape they need.
    _beginMarquee(event, options) {
        this._marquee?.destroy();
        this._marquee = new ListMarquee({ className: 'ginv-marquee', ...options });
        this._marquee.start(event, options.container, { baseIds: options.baseIds || [] });
        return this._marquee;
    }

    _startTileMarquee(event, root) {
        const state = root._invState;
        if (!state) return;
        const list = root._invList;
        const gridView = list?.classList?.contains('ginv-grid');
        // A tile's rendered content does not change during a marquee. Capture
        // these nodes once so pointer moves only read their geometry rather
        // than repeating selector queries across the whole Inventory.
        const gridHitElements = gridView
            ? new Map([...list.querySelectorAll('.ginv-tile')].map((tile) => [
                tile,
                tile.querySelectorAll('.ginv-preview, .ginv-name, .ginv-sub')
            ]))
            : null;
        this._beginMarquee(event, {
            // Grid view puts several tiles on one line, so the box has to be
            // a real rectangle rather than the band a row list can use.
            axis: gridView ? 'xy' : 'y',
            container: list,
            itemSelector: '.ginv-tile',
            idOf: (tile) => tile.dataset?.cid ?? null,
            // Match desktop file browsers: crossing empty card background is
            // not enough. The marquee must touch a preview/icon or rendered
            // label before the enclosing tile receives selected styling. Row
            // view retains its conventional full-width vertical band.
            hitElementsOf: gridView
                ? (tile) => gridHitElements.get(tile) || []
                : (tile) => [tile],
            baseIds: [...state.selection],
            onSelect: (ids) => this._applyTileSelection(root, ids, { keepAnchor: true }),
            onEmptyClick: () => this._applyTileSelection(root, [])
        });
    }

    // Ids currently listed, in display order — the run a Shift click or
    // Select All can reach.
    _listedCids(root) {
        return [...(root?._invList?.querySelectorAll?.('.ginv-tile') || [])]
            .map((tile) => tile.dataset?.cid)
            .filter(Boolean)
            .map(String);
    }

    // Selection changes never rebuild the list. A marquee revises it on every
    // pointer move, and re-rendering would drop the tiles mid-drag and cancel
    // an inline rename that happens to be open.
    _applyTileSelection(root, ids, { keepAnchor = false, anchor = undefined } = {}) {
        const state = root?._invState;
        if (!state) return;
        state.selection.clear();
        for (const cid of ids) state.selection.add(String(cid));
        if (anchor !== undefined) state.anchorCid = anchor;
        else if (!keepAnchor) state.anchorCid = ids.length ? String(ids[ids.length - 1]) : null;
        this._syncTileSelection(root);
    }

    _syncTileSelection(root) {
        const state = root?._invState;
        if (!state) return;
        for (const tile of root._invList?.querySelectorAll?.('.ginv-tile') || []) {
            const selected = state.selection.has(String(tile.dataset?.cid));
            tile.classList.toggle('ginv-selected', selected);
            tile.setAttribute('aria-selected', String(selected));
        }
        this._renderSelectionCount(root);
    }

    _selectTile(root, cid, event = {}) {
        const state = root?._invState;
        if (!state) return;
        const { ids, anchorId } = resolveListClickSelection({
            selectedIds: [...state.selection],
            orderedIds: this._listedCids(root),
            anchorId: state.anchorCid,
            targetId: cid,
            toggle: !!(event.ctrlKey || event.metaKey),
            range: !!event.shiftKey
        });
        this._applyTileSelection(root, ids, { anchor: anchorId });
    }

    _selectAllTiles(root) {
        const ids = this._listedCids(root);
        this._applyTileSelection(root, ids, { anchor: ids[0] ?? null });
        return ids.length;
    }

    // Ctrl/Cmd+A selects everything the active pane lists; Ctrl/Cmd+Shift+A
    // clears it. A focused search field keeps its own text select-all.
    _handleSelectionShortcut(event, root) {
        if (isTextEntryTarget(event?.target)) return false;
        const selectAll = isSelectAllShortcut(event);
        const deselectAll = isDeselectAllShortcut(event);
        if (!selectAll && !deselectAll) return false;
        const tab = root?._invState?.activeTab;
        const pane = {
            inventory: {
                selectAll: () => this._selectAllTiles(root),
                clear: () => this._applyTileSelection(root, []),
                empty: 'This folder is empty',
                noun: 'item'
            },
            local: {
                selectAll: () => this._selectAllLocalRows(root),
                clear: () => this._applyLocalSelection(root, []),
                empty: 'No local files are listed',
                noun: 'local file'
            },
            templates: {
                selectAll: () => this.templatePane?.selectAll(root._templatePane) || 0,
                clear: () => this.templatePane?.clearSelection(root._templatePane),
                empty: 'No Prefabs are listed',
                noun: 'Prefab'
            }
        }[tab];
        if (!pane) return false;
        event.preventDefault?.();
        event.stopPropagation?.();
        if (deselectAll) {
            pane.clear();
            return true;
        }
        const count = pane.selectAll();
        this.grid.modules.get('core.ui')?.api?.showNotification?.(
            count ? `Selected ${count} ${pane.noun}${count === 1 ? '' : 's'}` : pane.empty,
            2000);
        return true;
    }

    _renderSelectionCount(root) {
        const count = root?._invCount;
        if (!count) return;
        const selected = root._invState?.selection?.size || 0;
        const base = count.dataset?.listSummary ?? count.textContent ?? '';
        count.textContent = selected ? `${base} · ${selected} selected` : base;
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
            sortDirection: 'asc',
            view: 'list',
            rows: [],
            // Selected content hashes plus the Shift-range anchor. Hashes
            // survive a catalog refresh, so a re-read keeps the selection.
            selection: new Set(),
            anchorHash: null,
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

        const direction = document.createElement('button');
        direction.type = 'button';
        direction.className = 'ginv-btn ginv-sort-direction';
        direction.addEventListener('click', () => {
            root._localState.sortDirection =
                root._localState.sortDirection === 'asc' ? 'desc' : 'asc';
            this._renderLocalFiles(root);
        });

        const refresh = document.createElement('button');
        refresh.type = 'button';
        refresh.className = 'ginv-btn';
        setGridIcon(refresh, 'refresh', { size: 17 });
        refresh.title = 'Refresh local files';
        refresh.setAttribute('aria-label', 'Refresh local files');
        refresh.addEventListener('click', () => void this._refreshLocalFiles(root));

        const view = document.createElement('button');
        view.type = 'button';
        view.className = 'ginv-btn';
        view.title = 'Switch to grid view';
        view.setAttribute('aria-label', 'Switch to grid view');
        view.addEventListener('click', () => {
            root._localState.view = root._localState.view === 'grid' ? 'list' : 'grid';
            this._renderLocalFiles(root);
        });
        toolbar.append(sort, direction, view, search, refresh, this._makeAddFilesButton(root));
        pane.appendChild(toolbar);

        const summary = document.createElement('div');
        summary.className = 'ginv-local-summary';
        pane.appendChild(summary);
        root._localSummary = summary;

        const list = document.createElement('div');
        list.className = 'ginv-local-list';
        list.tabIndex = 0;
        list.setAttribute('role', 'listbox');
        list.setAttribute('aria-multiselectable', 'true');
        list.setAttribute('aria-label', 'Local files');
        list.title = 'Click to select, Shift or Ctrl/Cmd click to extend, Ctrl/Cmd+A for all. '
            + 'Drag across empty space to box-select, or drag a selection into the space.';
        list.addEventListener('pointerdown', (event) => {
            if (event.button !== 0 || event.target?.closest?.('.ginv-local-file')) return;
            list.focus?.();
            this._startLocalMarquee(event, root);
        });
        list.addEventListener('contextmenu', (event) => {
            if (event.target?.closest?.('.ginv-local-file')) return;
            event.preventDefault();
            event.stopPropagation();
            this._showLocalListMenu(event, root);
        });
        pane.appendChild(list);
        root._localList = list;
        root._localToolbar = { search, sort, direction, view, refresh };
        this._renderLocalFiles(root);
        return pane;
    }

    // --- Local Files selection ---

    _startLocalMarquee(event, root) {
        const state = root._localState;
        if (!state) return;
        const list = root._localList;
        const gridView = list?.classList?.contains('ginv-grid');
        const gridHitElements = gridView
            ? new Map([...list.querySelectorAll('.ginv-local-file')].map((row) => [
                row,
                row.querySelectorAll(
                    '.ginv-preview, .ginv-local-name, .ginv-local-meta, .ginv-local-size')
            ]))
            : null;
        this._beginMarquee(event, {
            axis: gridView ? 'xy' : 'y',
            container: list,
            itemSelector: '.ginv-local-file',
            idOf: (row) => row.dataset?.hash ?? null,
            // Icon view selects only when the box reaches rendered card
            // content; list view keeps its familiar full-width row band.
            hitElementsOf: gridView
                ? (row) => gridHitElements.get(row) || []
                : (row) => [row],
            baseIds: [...state.selection],
            onSelect: (ids) => this._applyLocalSelection(root, ids, { keepAnchor: true }),
            onEmptyClick: () => this._applyLocalSelection(root, [])
        });
    }

    _listedLocalHashes(root) {
        return [...(root?._localList?.querySelectorAll?.('.ginv-local-file') || [])]
            .map((row) => row.dataset?.hash)
            .filter(Boolean)
            .map(String);
    }

    _applyLocalSelection(root, hashes, { keepAnchor = false, anchor = undefined } = {}) {
        const state = root?._localState;
        if (!state) return;
        state.selection.clear();
        for (const hash of hashes) state.selection.add(String(hash));
        if (anchor !== undefined) state.anchorHash = anchor;
        else if (!keepAnchor) {
            state.anchorHash = hashes.length ? String(hashes[hashes.length - 1]) : null;
        }
        this._syncLocalSelection(root);
    }

    _syncLocalSelection(root) {
        const state = root?._localState;
        if (!state) return;
        for (const row of root._localList?.querySelectorAll?.('.ginv-local-file') || []) {
            const selected = state.selection.has(String(row.dataset?.hash));
            row.classList.toggle('ginv-selected', selected);
            row.setAttribute('aria-selected', String(selected));
        }
        this._renderLocalSummaryCount(root);
    }

    _selectLocalRow(root, hash, event = {}) {
        const state = root?._localState;
        if (!state) return;
        const { ids, anchorId } = resolveListClickSelection({
            selectedIds: [...state.selection],
            orderedIds: this._listedLocalHashes(root),
            anchorId: state.anchorHash,
            targetId: hash,
            toggle: !!(event.ctrlKey || event.metaKey),
            range: !!event.shiftKey
        });
        this._applyLocalSelection(root, ids, { anchor: anchorId });
    }

    _selectAllLocalRows(root) {
        const hashes = this._listedLocalHashes(root);
        this._applyLocalSelection(root, hashes, { anchor: hashes[0] ?? null });
        return hashes.length;
    }

    // Selected rows as catalog entries, in the order they are listed, so a
    // batch action places or saves them the way the pane reads.
    _selectedLocalFiles(root) {
        const state = root?._localState;
        if (!state) return [];
        const byHash = new Map(state.rows.map((file) => [String(file.hash), file]));
        return this._listedLocalHashes(root)
            .filter((hash) => state.selection.has(hash))
            .map((hash) => byHash.get(hash))
            .filter(Boolean);
    }

    _renderLocalSummaryCount(root) {
        const summary = root?._localSummary;
        if (!summary) return;
        const selected = root._localState?.selection?.size || 0;
        const base = summary.dataset?.listSummary ?? summary.textContent ?? '';
        summary.textContent = selected ? `${base} · ${selected} selected` : base;
    }

    _showLocalListMenu(event, root) {
        const listed = this._listedLocalHashes(root).length;
        const selected = root._localState?.selection?.size || 0;
        this.grid.modules.get('core.ui')?.api?.showContextMenu?.(
            event.clientX, event.clientY, [
                { header: selected ? `${selected} selected` : 'Local Files' },
                {
                    label: `Select All (${listed})`,
                    icon: 'grid:list',
                    disabled: !listed,
                    action: () => this._selectAllLocalRows(root)
                },
                {
                    label: 'Deselect All',
                    icon: 'grid:grid',
                    disabled: !selected,
                    action: () => this._applyLocalSelection(root, [])
                },
                { separator: true },
                {
                    label: 'Add Files…',
                    icon: 'grid:plus',
                    action: () => this._pickComputerFiles(root)
                }
            ]);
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
                root._invState.anchorCid = null;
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
        newFolderBtn.type = 'button';
        setGridIcon(newFolderBtn, 'folderAdd', { size: 17 });
        newFolderBtn.setAttribute('aria-label', 'New folder');
        newFolderBtn.title = 'New folder';
        newFolderBtn.addEventListener('click', () => this._createFolder(root));

        bar.append(sortSel, dirBtn, viewBtn, search, newFolderBtn, this._makeAddFilesButton(root));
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
        const gridView = state.view === 'grid';
        list.classList.toggle('ginv-grid', gridView);
        list.classList.toggle('ginv-rows', !gridView);
        const view = root._localToolbar?.view;
        if (view) {
            setGridIcon(view, gridView ? 'list' : 'grid', { size: 17 });
            view.title = gridView ? 'Switch to list view' : 'Switch to grid view';
            view.setAttribute('aria-label', view.title);
        }
        const direction = root._localToolbar?.direction;
        if (direction) {
            const ascending = state.sortDirection !== 'desc';
            setGridIcon(direction, ascending ? 'arrowUp' : 'arrowDown', { size: 17 });
            direction.title = ascending
                ? 'Ascending — click to sort descending'
                : 'Descending — click to sort ascending';
            direction.setAttribute('aria-label',
                `Sort direction: ${ascending ? 'ascending' : 'descending'}`);
            direction.dataset.direction = ascending ? 'asc' : 'desc';
        }
        const rows = state.rows.filter((file) => {
            if (!query) return true;
            return [file.name, file.hash, ...(file.aliases || [])]
                .some((value) => String(value || '').toLocaleLowerCase().includes(query));
        });
        const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
        const directionMultiplier = state.sortDirection === 'desc' ? -1 : 1;
        rows.sort((a, b) => {
            let comparison = 0;
            if (state.sortBy === 'size') {
                comparison = (a.size || 0) - (b.size || 0);
            }
            if (state.sortBy === 'recent') {
                comparison = (a.lastAccessAt || 0) - (b.lastAccessAt || 0);
            }
            if (state.sortBy === 'storage') {
                const left = localStorageTag(a)?.label || 'Stored';
                const right = localStorageTag(b)?.label || 'Stored';
                comparison = collator.compare(left, right);
            }
            if (!comparison) comparison = collator.compare(a.name, b.name);
            return comparison * directionMultiplier;
        });

        this._disposeFilePreviews(list);
        list.replaceChildren();
        if (state.loading && !state.loaded) {
            this._appendLocalMessage(list, 'Loading local files…');
        } else if (state.error && !state.loaded) {
            this._appendLocalMessage(list, state.error);
        } else if (!rows.length) {
            const message = this._appendLocalMessage(list, query
                ? `No local files match “${state.query.trim()}”`
                : 'No files are stored locally yet');
            if (!query) this._appendEmptyAddFiles(message, root);
        } else {
            for (const file of rows) {
                const slot = document.createElement('div');
                slot.className = 'ginv-local-file-slot';
                slot.appendChild(this._makeLocalFileRow(file, root));
                list.appendChild(slot);
            }
        }

        // A filter or a refresh can hide rows that were selected; keeping them
        // would let a batch action reach files the pane no longer shows.
        const visible = new Set(rows.map((file) => String(file.hash)));
        for (const hash of [...state.selection]) {
            if (!visible.has(hash)) state.selection.delete(hash);
        }
        if (state.anchorHash && !visible.has(state.anchorHash)) state.anchorHash = null;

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
        summary.dataset.listSummary = parts.join(' · ')
            + (state.loading && state.loaded ? ' · Refreshing…' : '');
        this._renderLocalSummaryCount(root);
        root._localToolbar.refresh.disabled = state.loading;
    }

    _appendLocalMessage(list, text) {
        const message = document.createElement('div');
        message.className = 'ginv-empty';
        message.textContent = text;
        list.appendChild(message);
        return message;
    }

    _makeLocalFileRow(file, root = null) {
        const state = root?._localState || null;
        const row = document.createElement('div');
        row.className = 'ginv-local-file';
        row.tabIndex = 0;
        row.draggable = file.available !== false;
        row.dataset.hash = String(file.hash || '');
        row.setAttribute('role', 'option');
        const selected = !!state?.selection?.has(String(file.hash));
        row.setAttribute('aria-selected', String(selected));
        if (selected) row.classList.add('ginv-selected');
        if (file.available === false) row.classList.add('ginv-local-unavailable');
        row.title = file.available === false
            ? `${file.name}\n${file.hash}`
            : `${file.name}\n${file.hash}\nDrag to copy into the space`;

        const preview = document.createElement('div');
        preview.className = 'ginv-preview';
        const icon = document.createElement('span');
        icon.className = 'ginv-icon';
        renderIconValue(icon, this._iconFor(file), { size: 22 });
        preview.appendChild(icon);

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
        row.append(preview, main, size);
        if (file.available !== false) {
            attachFilePreview(this.grid, preview, {
                id: `local:${file.hash}`,
                hash: file.hash,
                name: file.name,
                mimeType: file.mimeType,
                size: file.size,
                thumbnail: true
            });
        }
        row.addEventListener('click', (event) => {
            event.stopPropagation();
            if (root) this._selectLocalRow(root, file.hash, event);
        });
        row.addEventListener('dragstart', (event) => {
            if (file.available === false || !event.dataTransfer) {
                event.preventDefault();
                return;
            }
            // Dragging outside the selection retargets it; dragging a member
            // carries the whole group. Classes are synced in place because a
            // rebuild would remove the node and cancel the drag.
            if (root && !state?.selection?.has(String(file.hash))) {
                this._applyLocalSelection(root, [file.hash]);
            }
            const group = root ? this._selectedLocalFiles(root) : [];
            const files = (group.length ? group : [file])
                .filter((candidate) => candidate.available !== false)
                .map((candidate) => localFileDragPayload(candidate));
            if (!files.length) {
                event.preventDefault();
                return;
            }
            // `file` must be the row the pointer actually picked up, not just
            // the first of the group: single-file targets — component asset
            // slots, the Space Map world-save import, the Cyberdeck module
            // drop — read only this field, and would otherwise silently
            // consume a different member of the selection.
            event.dataTransfer.setData(LOCAL_FILE_MIME, JSON.stringify({
                file: localFileDragPayload(file),
                files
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
            if (root && !state?.selection?.has(String(file.hash))) {
                this._applyLocalSelection(root, [file.hash]);
            }
            this._showLocalFileMenu(event, file, root);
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

    async _placeLocalFile(file) {
        const entity = await this.manager.placeLocalFileInWorld(file);
        if (entity) {
            this.grid.modules.get('core.ui')?.api?.showNotification?.(
                `Placed a copy of ${file.name || 'local file'} in the world`, 2500);
        }
        return entity;
    }

    _openLocalFileExternal(file) {
        if (file.available === false) return false;
        return this.manager.openItem(file);
    }

    _showLocalFileMenu(event, file, root = null) {
        const selected = root ? this._selectedLocalFiles(root) : [];
        if (selected.length > 1) {
            this._showLocalBatchMenu(event, selected, root);
            return;
        }
        const unavailable = file.available === false;
        const actions = [{ header: file.referenced ? 'Referenced local file' : 'Stored local file' }];
        if (canOpenLocalFileInSpace(file)) {
            actions.push({
                label: 'Open',
                icon: is3DModelType(file.mimeType, file.name) ? 'grid:model' : 'grid:image',
                disabled: unavailable,
                action: () => this._openLocalFileInSpace(file)
            });
        }
        actions.push({
            label: 'Place in World',
            icon: 'grid:world',
            disabled: unavailable,
            action: () => this._placeLocalFile(file)
        });
        if (this.grid.modules.get('core.ui')?.api?.openGridEditor) actions.push({
            label: 'Open in Grid Editor', icon: 'grid:code', disabled: unavailable,
            action: () => this.grid.modules.get('core.ui')?.api?.openGridEditor?.({ localFile: file })
        });
        if (/\.vrm$/i.test(file.name || '')) actions.push({
            label: 'Import VRM avatar', icon: 'grid:model', disabled: unavailable,
            action: () => this.grid.modules.get('core.ui')?.api?.importVrmAvatar?.({ kind: 'local', file: structuredClone(file) })
        });
        actions.push(
            {
                label: 'Open External',
                icon: 'grid:worldWeb',
                disabled: unavailable,
                action: () => this._openLocalFileExternal(file)
            },
            {
                label: 'Save to Disk',
                icon: 'grid:save',
                disabled: unavailable,
                action: () => this.manager.saveToDisk(file)
            },
            {
                label: 'Properties',
                icon: 'grid:settings',
                action: () => this.openLocalFileProperties(file, event.clientX, event.clientY)
            },
            { separator: true },
            {
                label: unavailable ? 'Remove Stale Local Record…' : 'Delete Local Copy…',
                icon: '🗑',
                action: () => void this._deleteLocalFiles([file], root, {
                    scope: unavailable ? 'missing' : 'local'
                })
            }
        );
        this.grid.modules.get('core.ui')?.api?.showContextMenu?.(
            event.clientX, event.clientY, actions);
    }

    // Batch actions skip rows whose bytes are missing rather than failing the
    // whole group, and report what actually happened.
    _showLocalBatchMenu(event, selected, root) {
        const available = selected.filter((file) => file.available !== false);
        const placeable = available.filter((file) => canOpenLocalFileInSpace(file));
        const missing = selected.length - available.length;
        const ui = () => this.grid.modules.get('core.ui')?.api;
        ui()?.showContextMenu?.(event.clientX, event.clientY, [
            {
                header: `${selected.length} local files`
                    + (missing ? ` · ${missing} missing` : '')
            },
            {
                label: `Place ${available.length} in World`,
                icon: 'grid:world',
                disabled: !available.length,
                action: async () => {
                    const spawned = await this.manager.placeLocalFilesInWorld(available);
                    ui()?.showNotification?.(
                        spawned.length
                            ? `Placed ${spawned.length} local file${spawned.length === 1 ? '' : 's'} in the world`
                            : 'No local files could be placed',
                        2500);
                }
            },
            {
                label: `Open ${placeable.length}`,
                icon: 'grid:image',
                disabled: !placeable.length,
                action: () => {
                    for (const file of placeable) this._openLocalFileInSpace(file);
                }
            },
            {
                label: `Save ${available.length} to Disk`,
                icon: 'grid:save',
                disabled: !available.length,
                action: async () => {
                    for (const file of available) await this.manager.saveToDisk(file);
                }
            },
            {
                label: `Delete ${selected.length} Local Record${selected.length === 1 ? '' : 's'}…`,
                icon: '🗑',
                action: () => void this._deleteLocalFiles(selected, root, {
                    scope: selected.every((file) => file.available === false) ? 'missing' : 'local'
                })
            },
            { separator: true },
            {
                label: 'Deselect All',
                icon: 'grid:grid',
                action: () => this._applyLocalSelection(root, [])
            }
        ]);
    }

    async _deleteLocalFiles(files, root, { scope = 'local' } = {}) {
        const api = this.grid.modules.get('core.files')?.api;
        const ui = this.grid.modules.get('core.ui')?.api;
        if (typeof api?.deleteLocalFiles !== 'function') {
            ui?.showNotification?.('Local file deletion is unavailable', 3000);
            return null;
        }
        try {
            const result = await api.deleteLocalFiles(files, { scope });
            if (result?.cancelled) return result;
            const missingRemoval = scope === 'missing'
                ? describeMissingRemoval(result)
                : null;
            const remainingUsages = (result?.impact || [])
                .reduce((sum, file) => sum + (file.usages?.length || 0), 0);
            const failure = (Array.isArray(result?.results) ? result.results : [])
                .find((entry) => entry?.success === false && typeof entry.error === 'string');
            let notification = missingRemoval?.text;
            if (!notification && result?.deleted) {
                notification = `Deleted ${result.deleted} local file record${result.deleted === 1 ? '' : 's'}`
                    + (remainingUsages
                        ? ` · ${remainingUsages} usage${remainingUsages === 1 ? '' : 's'} now need recovery`
                        : '');
            }
            notification ||= failure?.error || 'No Grid-managed local data remained for that file';
            ui?.showNotification?.(notification, 4000);
            if (root?._localState) {
                this._applyLocalSelection(root, []);
                await this._refreshLocalFiles(root);
            }
            return result;
        } catch (error) {
            ui?.showNotification?.(error?.message || 'Could not delete local file data', 4000);
            return null;
        }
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
        // A range measured from an item that is no longer listed would jump
        // somewhere the user cannot see.
        if (state.anchorCid && !state.records.has(state.anchorCid)) state.anchorCid = null;

        const { sortSel, dirBtn, viewBtn } = root._invToolbar || {};
        const prefs = this.manager.prefs;
        if (sortSel) sortSel.value = prefs.sortBy;
        if (dirBtn) setGridIcon(dirBtn, prefs.sortDir === 'asc' ? 'arrowUp' : 'arrowDown', { size: 17 });
        if (viewBtn) setGridIcon(viewBtn, prefs.view === 'grid' ? 'list' : 'grid', { size: 17 });

        this._renderCrumbs(root, searching ? records.length : null);

        const list = root._invList;
        list.classList.toggle('ginv-grid', prefs.view === 'grid');
        list.classList.toggle('ginv-rows', prefs.view !== 'grid');
        this._disposeFilePreviews(list);
        list.innerHTML = '';

        if (!records.length) {
            const empty = document.createElement('div');
            empty.className = 'ginv-empty';
            empty.textContent = searching
                ? `No matches for “${state.query.trim()}”`
                : state.path.length
                    ? 'This folder is empty'
                    : 'Inventory is empty — drag files, folders, or module chips in';
            if (!searching) this._appendEmptyAddFiles(empty, root);
            list.appendChild(empty);
            return;
        }

        for (const { meta, path } of records) {
            // The slot owns the grid track while the nested tile owns hover,
            // selection, and native dragging. Empty track space therefore
            // reaches the list's marquee handler instead of starting a drag.
            const slot = document.createElement('div');
            slot.className = 'ginv-tile-slot';
            slot.appendChild(this._makeTile(meta, root, path, searching));
            list.appendChild(slot);
        }
        this._renderSelectionCount(root);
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
            if (i === 0) {
                appendIconLabel(el, 'backpack', crumb.name, { size: 16 });
            } else {
                el.textContent = crumb.name;
            }
            const crumbPath = state.path.slice(0, i);
            const isLast = i === crumbs.length - 1;
            if (!isLast || matchCount !== null) {
                el.addEventListener('click', () => {
                    this._clearSearch(root);
                    state.path = crumbPath;
                    state.selection.clear();
                    state.anchorCid = null;
                    this._renderInto(root);
                });
            }
            if (!isLast) {
                this._makeInternalDropTarget(el, root, () => crumbPath);
                el._invDropPath = crumbPath;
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
            appendIconLabel(scope, 'search', `“${state.query.trim()}”`, { size: 15 });
            crumbsEl.append(sep, scope);
        }

        const count = document.createElement('span');
        count.className = 'ginv-count';
        if (matchCount !== null) {
            count.dataset.listSummary = `${matchCount} match${matchCount === 1 ? '' : 'es'}`;
        } else {
            const folder = this.manager.resolveFolder(state.path);
            const n = folder?.children?.length || 0;
            const bytes = (folder?.children || []).reduce((sum, c) => sum + (c.size || 0), 0);
            count.dataset.listSummary =
                `${n} item${n === 1 ? '' : 's'}${bytes ? ' · ' + this._formatSize(bytes) : ''}`;
        }
        count.textContent = count.dataset.listSummary;
        crumbsEl.appendChild(count);
        root._invCount = count;
    }

    _makeTile(meta, root, itemPath, searching = false) {
        const state = root._invState;
        const tile = document.createElement('div');
        tile.className = 'ginv-tile';
        tile.dataset.cid = meta.cid;
        tile.draggable = true;
        tile.setAttribute('role', 'option');
        const selected = state.selection.has(meta.cid);
        tile.setAttribute('aria-selected', String(selected));
        if (selected) tile.classList.add('ginv-selected');

        const preview = document.createElement('div');
        preview.className = 'ginv-preview';
        const icon = document.createElement('span');
        icon.className = 'ginv-icon';
        renderIconValue(icon, this._iconFor(meta), { size: 22 });
        // Grid icons stroke with currentColor, so a folder's custom tint (or
        // its origin default) is one style away from the world folder's look.
        if (meta.isDirectory) icon.style.color = folderColor(meta);
        preview.appendChild(icon);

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

        tile.append(preview, name, sub);
        if (!meta.isDirectory && meta.itemType !== 'module') {
            attachFilePreview(this.grid, preview, {
                hash: meta.hash,
                name: meta.name,
                mimeType: meta.mimeType,
                size: meta.size,
                thumbnail: true
            });
        }

        tile.addEventListener('click', (e) => {
            e.stopPropagation();
            this._selectTile(root, meta.cid, e);
        });

        tile.addEventListener('dblclick', (e) => {
            e.stopPropagation();
            if (meta.isDirectory) {
                this._clearSearch(root);
                state.path = [...itemPath, meta.cid];
                state.selection.clear();
                state.anchorCid = null;
                this._renderInto(root);
            } else if (meta.itemType === 'module') {
                this.grid.modules.get('core.ui')?.api?.openCyberdeck?.('modules');
            } else {
                void this._openStoredFile(meta);
            }
        });

        tile.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            e.stopPropagation();
            // Right-clicking outside the selection retargets it; right-clicking
            // inside keeps the group so the menu can act on all of it.
            if (!state.selection.has(meta.cid)) {
                this._applyTileSelection(root, [meta.cid]);
            }
            this._showItemMenu(e, meta, root, itemPath);
        });

        tile.addEventListener('dragstart', (e) => {
            if (!state.selection.has(meta.cid)) {
                // Sync classes in place — re-rendering here would remove the
                // dragged node and cancel the drag.
                this._applyTileSelection(root, [meta.cid]);
            }
            e.dataTransfer.setData(INVENTORY_MIME, JSON.stringify({
                records: this._selectedRecords(root).map(({ cid, path }) => ({ cid, path }))
            }));
            e.dataTransfer.effectAllowed = 'copyMove';
        });

        if (meta.isDirectory) {
            this._makeInternalDropTarget(tile, root, () => [...itemPath, meta.cid]);
            tile._invDropPath = [...itemPath, meta.cid];
        }
        return tile;
    }

    // Open a stored file: previewable formats go to the managed 2D viewer
    // window, everything else keeps the OS hand-off. Shared by the tile
    // double-click and the right-click menu's Open, so both agree.
    async _openStoredFile(meta) {
        if (!meta || meta.isDirectory || meta.itemType === 'module') return false;
        if (await this._openStoredFileInGrid(meta)) return true;
        // The availability probe above is awaited, so this window may have
        // been torn down by an inventory reload in the meantime; a dead
        // instance must not reach the old manager.
        if (this._destroyed) return false;
        return await this.manager.openItem(meta);
    }

    // Stored items address their bytes by hash, so the viewer takes the same
    // detached localFile target the Local Files catalog uses rather than an
    // entity id. Without a local copy there is nothing to render and no entity
    // to download through, so the caller falls back to openItem — which says
    // how to get the bytes instead of opening a window onto an error.
    async _openStoredFileInGrid(meta) {
        const hash = String(meta?.hash || '').toLowerCase();
        if (!/^[a-f0-9]{64}$/.test(hash) || !canOpenLocalFileInSpace(meta)) return false;
        const files = this.grid.modules.get('core.files')?.api;
        if (typeof files?.hasBlobFor === 'function' && !await files.hasBlobFor(hash)) {
            return false;
        }
        // An inventory reload during the probe leaves this instance dead;
        // opening a window on its behalf would outlive the window that asked.
        // The caller's own destroyed check then stops the external fallback
        // rather than treating this as "not previewable".
        if (this._destroyed) return false;
        this.grid.modules.emit('file:open-viewer', {
            localFile: {
                hash,
                name: meta.name,
                size: meta.size,
                mimeType: resolveMimeType(meta.mimeType, meta.name),
                // Stored models keep whatever explicit up-axis they were
                // captured with; dropping it opens a Z-up asset on its side.
                ...(meta.modelUpAxis === undefined
                    ? {}
                    : { modelUpAxis: meta.modelUpAxis })
            }
        });
        return true;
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
        if (meta.isDirectory) return 'grid:folder';
        if (meta.itemType === 'module') return 'grid:puzzle';
        const m = meta.mimeType || '';
        if (m.startsWith('image/')) return 'grid:image';
        if (m.startsWith('video/')) return 'grid:video';
        if (m.startsWith('audio/')) return 'grid:music';
        if (m === 'application/pdf') return 'grid:filePdf';
        if (m.startsWith('model/')) return 'grid:model';
        if (/(zip|tar|gzip|rar|7z)/.test(m)) return 'grid:fileZip';
        if (m.startsWith('text/') || /(json|xml|javascript)/.test(m)) return 'grid:document';
        return 'grid:package';
    }

    _disposeFilePreviews(container) {
        for (const preview of container?.querySelectorAll?.('.ginv-preview') || []) {
            preview._disposeFilePreview?.();
        }
    }

    _formatSize(bytes) {
        if (!bytes) return '0 B';
        if (bytes < 1024) return `${bytes} B`;
        if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
        if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
        return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
    }

    // --- Files from the computer ---

    // Where a computer file dragged to this point would go, or null when the
    // pointer is not over an Inventory window.
    _computerDropTarget(e) {
        if (!isComputerFileDrag(e)) return null;
        const root = findFileDropTarget(e.target);
        if (!root?._invState) return null;
        const tab = root._invState.activeTab;
        if (tab === 'local') return { root, hover: root._localList, path: null };
        // Prefabs cannot hold loose files, so that tab stores them in
        // Inventory like the main one rather than refusing or placing them.
        const folder = tab === 'inventory' ? e.target.closest?.('.ginv-tile, .ginv-crumb') : null;
        return {
            root,
            hover: folder?._invDropPath ? folder : root._invList,
            path: folder?._invDropPath || root._invState.path
        };
    }

    // A class of its own: the lists and tiles drop `ginv-drop-hover` on every
    // dragleave, including the ones that bubble up as the pointer crosses
    // their own contents, which left the highlight off over an empty folder.
    _setComputerDropHover(element) {
        if (this._computerDropHover === element) return;
        this._computerDropHover?.classList?.remove('ginv-file-hover');
        this._computerDropHover = element;
        element?.classList?.add('ginv-file-hover');
    }

    async _pickComputerFiles(root) {
        const local = root._invState.activeTab === 'local';
        const path = local ? null : [...root._invState.path];
        const files = await pickComputerFiles();
        if (!files.length || this._destroyed) return;
        await this._addComputerFiles(root, {
            files: files.map((file) => ({
                file,
                referenceEligible: canReferenceComputerFile(file)
            })),
            directories: []
        }, path);
    }

    // Store files from the computer without touching the world. `path` is an
    // Inventory folder, or null to keep only the bytes (Local Files).
    async _addComputerFiles(root, { files, directories }, path) {
        const total = files.length + directories.length;
        if (!total) return;
        const notify = (text, ms) => this.grid.modules.get('core.ui')?.api
            ?.showNotification?.(text, ms);
        const toInventory = path !== null;
        const place = toInventory ? 'Inventory' : 'Local Files';
        const plural = (count) => `${count} item${count === 1 ? '' : 's'}`;
        if (toInventory && root._invState.activeTab !== 'inventory') {
            this._setTab(root, 'inventory');
        }
        notify(`Adding ${plural(total)} to ${place}…`, 2000);

        const filesApi = this.grid.modules.get('core.files')?.api;
        const manager = this.manager;
        let added = 0;
        let addedName = '';
        let skipped = 0;
        const attempt = async (name, run) => {
            try {
                const result = await run();
                if (!result) return;
                added++;
                addedName = name;
                skipped += result.stats?.skipped || 0;
            } catch (error) {
                console.warn(`[Inventory] Could not add ${name}:`, error?.message || error);
            }
        };
        for (const { file, referenceEligible = true, referencePath, referenceCaptureKey } of files) {
            const options = { referenceEligible, referencePath, referenceCaptureKey };
            await attempt(file.name, () => toInventory
                ? manager.addFile(file, path, options)
                : filesApi?.storeFile?.(file, options));
        }
        for (const { entry } of directories) {
            await attempt(entry.name, () => toInventory
                ? manager.addDirectory(entry, path)
                : filesApi?.storeDirectory?.(entry, () => true));
        }

        const failed = total - added;
        if (!added) {
            notify(`Could not add ${total === 1 ? 'that item' : 'those items'} to ${place}`, 4000);
            return;
        }
        notify(`Added ${added === 1 ? addedName : plural(added)} to ${place}`
            + (failed ? ` · ${failed} could not be added` : '')
            + (skipped ? ` · ${skipped} file${skipped === 1 ? '' : 's'} skipped` : ''),
        failed || skipped ? 5000 : 2500);
    }

    _makeAddFilesButton(root) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'ginv-btn ginv-add-files';
        setGridIcon(button, 'plus', { size: 17 });
        button.title = 'Add files from this device';
        button.setAttribute('aria-label', 'Add files');
        button.addEventListener('click', () => void this._pickComputerFiles(root));
        return button;
    }

    _appendEmptyAddFiles(empty, root) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'ginv-btn ginv-empty-add';
        button.textContent = 'Add Files…';
        button.addEventListener('click', () => void this._pickComputerFiles(root));
        empty.appendChild(button);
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
        // `files` carries a multi-row drag; `file` is the single-row form kept
        // for payloads written before the catalog had a selection.
        const files = (Array.isArray(payload?.files) && payload.files.length
            ? payload.files
            : [payload?.file]).filter((file) => file?.hash);
        if (!files.length) return;

        const position = this.manager.dropPosition(e.clientX, e.clientY);
        const spawned = await this.manager.placeLocalFilesInWorld(files, position);
        if (!spawned.length) return;
        // Name the file only when one was dragged. Naming files[0] after a
        // partial group placement would credit a row that may not be the one
        // that actually landed.
        this.grid.modules.get('core.ui')?.api?.showNotification?.(
            files.length === 1
                ? `Placed a copy of ${files[0].name || 'local file'} in the world`
                : `Placed copies of ${spawned.length === files.length
                    ? spawned.length
                    : `${spawned.length} of ${files.length}`} local files in the world`,
            2500);
    }

    // A world entity was released over this window (custom entity drag,
    // relayed by WorldInteractions). The same setting and Alt inversion used
    // for drag-out decides whether the live world source is kept.
    _onEntityDrop(e, root) {
        const state = root._invState;
        const entities = this.grid.modules.get('core.entities');
        const keep = this._keepOnDrop(e.detail || {});
        const droppable = (e.detail?.entityIds || []).filter((id) => {
            const type = entities?.api?.get?.(id)?.type;
            return type === 'core:file' || type === 'core:directory' || type === 'core:module';
        });
        const accepted = droppable.filter((id) =>
            this.manager.canCaptureEntity(entities?.api?.get?.(id), { keep }));
        if (!accepted.length) {
            if (droppable.length && this.manager.isVisiting()) {
                this.grid.modules.get('core.ui')?.api?.showNotification?.(
                    'Only items you own can be stored while visiting', 3000);
            }
            return; // leave the drop to the world
        }

        const path = [...state.path];
        const duplicated = e.detail?.duplicated === true;
        let captureIds = accepted;

        if (duplicated && !keep) {
            // Alt-drag started with temporary copies. Moving into Inventory
            // must consume the stationary originals and discard the carried
            // ghosts, otherwise the gesture would still behave like a copy.
            const sources = e.detail?.sourceEntityIdByDraggedId;
            captureIds = accepted
                .map((id) => sources?.get?.(id))
                .filter((id) => id && entities?.api?.get?.(id));
            e.detail.preserveEntities?.(accepted);
        } else if (keep) {
            // Copy the metadata, then return the carried source to its
            // pre-drag pose. WorldInteractions discards preserved temporary
            // Alt-drag copies rather than restoring them.
            e.detail.preserveEntities?.(accepted);
        }
        if (!captureIds.length) return;

        e.preventDefault(); // consumed: WorldInteractions skips world placement
        e.detail.respondWith?.(
            this.manager.captureEntities(captureIds, path, {
                keep
            }).then((result) => {
                if (result?.undo) {
                    e.detail.registerUndo?.({
                        label: keep ? 'copy to inventory' : 'store in inventory',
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

    _filesInInventoryRecords(records) {
        const files = [];
        const seen = new Set();
        const walk = (item) => {
            if (!item || typeof item !== 'object') return;
            if (item.isDirectory) {
                for (const child of item.children || []) walk(child);
                return;
            }
            if (typeof item.hash !== 'string' || seen.has(item.hash)) return;
            seen.add(item.hash);
            files.push({ hash: item.hash, name: item.name || `File ${item.hash.slice(0, 8)}` });
        };
        for (const record of records || []) walk(record.meta);
        return files;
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
                { label: 'Open', icon: 'grid:folderOpen', action: () => openFolder([...itemPath, meta.cid]) },
                {
                    label: 'Properties',
                    icon: 'grid:settings',
                    action: () => this.openStoredProperties({
                        source: 'inventory',
                        cid: meta.cid,
                        path: itemPath,
                        x: e.clientX,
                        y: e.clientY
                    })
                }
            );
        } else if (meta.itemType === 'module') {
            items.push(
                { header: 'Module Chip' },
                {
                    label: 'Open in Cyberdeck',
                    icon: 'grid:desktop',
                    action: () => this.grid.modules.get('core.ui')?.api?.openCyberdeck?.('modules')
                }
            );
        } else {
            items.push({ header: 'File' });
            // Only offer a plain "Open" when Grid can actually show the file
            // itself; a format without an in-app preview keeps the OS path
            // under its explicit label so Open never silently leaves Grid.
            if (canOpenLocalFileInSpace(meta)) {
                items.push({
                    label: 'Open',
                    icon: is3DModelType(meta.mimeType, meta.name) ? 'grid:model' : 'grid:file',
                    action: () => this._openStoredFile(meta)
                });
            }
            if (this.grid.modules.get('core.ui')?.api?.openGridEditor) items.push({
                label: 'Open in Grid Editor', icon: 'grid:code',
                action: () => this.grid.modules.get('core.ui')?.api?.openGridEditor?.({ record: { cid: meta.cid, path: [...itemPath] } })
            });
            if (/\.vrm$/i.test(meta.name || '')) items.push({
                label: 'Import VRM avatar', icon: 'grid:model',
                action: () => this.grid.modules.get('core.ui')?.api?.importVrmAvatar?.({
                    kind: 'inventory', record: { cid: meta.cid, path: [...itemPath] }
                })
            });
            items.push(
                {
                    label: 'Open External',
                    icon: 'grid:worldWeb',
                    action: () => this.manager.openItem(meta)
                },
                { label: 'Save to Disk', icon: 'grid:save', action: () => this.manager.saveToDisk(meta) },
                {
                    label: 'Properties',
                    icon: 'grid:settings',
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
                icon: 'grid:pin',
                action: () => {
                    openFolder(itemPath);
                    state.selection.add(meta.cid);
                    this._renderInto(root);
                }
            });
        }

        items.push({
            label: multi ? `Place ${selected.length} in World` : 'Place in World',
            icon: 'grid:world',
            action: () => this.manager.placeRecords(selected)
        });

        if (!multi) {
            items.push({
                label: 'Rename',
                icon: 'grid:rename',
                action: () => this._beginRename(meta, root, itemPath)
            });
        }

        items.push(
            { separator: true },
            {
                label: multi ? `Delete ${selected.length} Items` : 'Delete',
                icon: 'grid:delete',
                submenu: [{
                    label: 'Confirm Delete',
                    icon: 'grid:warning',
                    action: async () => {
                        const files = this._filesInInventoryRecords(selected);
                        if (files.length) {
                            const review = await this.grid.modules.get('core.files')?.api
                                ?.confirmFileDeletion?.(files, { scope: 'inventory' });
                            if (!review?.confirmed) return;
                        }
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
        const check = (on) => on ? 'grid:check' : null;
        const listed = this._listedCids(root).length;
        const selected = root._invState?.selection?.size || 0;

        ui?.api?.showContextMenu?.(e.clientX, e.clientY, [
            { header: selected ? `${selected} selected` : 'Inventory' },
            {
                label: `Select All (${listed})`,
                icon: 'grid:list',
                disabled: !listed,
                action: () => this._selectAllTiles(root)
            },
            {
                label: 'Deselect All',
                icon: 'grid:grid',
                disabled: !selected,
                action: () => this._applyTileSelection(root, [])
            },
            { separator: true },
            { label: 'Add Files…', icon: 'grid:plus', action: () => this._pickComputerFiles(root) },
            { label: 'New Folder', icon: 'grid:folderAdd', action: () => this._createFolder(root) },
            {
                label: 'Sort By',
                icon: 'grid:sort',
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
                        icon: prefs.sortDir === 'asc' ? 'grid:arrowDown' : 'grid:arrowUp',
                        action: () => this.manager.setPref('sortDir', prefs.sortDir === 'asc' ? 'desc' : 'asc')
                    }
                ]
            },
            {
                label: prefs.view === 'grid' ? 'List View' : 'Grid View',
                icon: prefs.view === 'grid' ? 'grid:list' : 'grid:grid',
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
