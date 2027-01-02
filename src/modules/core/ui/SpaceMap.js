// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
/**
 * SpaceMap - a window (M key) for navigating spaces and managing layers.
 *
 * Five tabs:
 *  - Map: Local and Network sub-tabs for loaded personal-layer composition
 *    and accessible layers advertised by connected peers, plus a conditional
 *    Overlays sub-tab for the active mixed local/network composition.
 *  - Layers: layer loading and management — load/unload, add, rename, delete.
 *  - Access: per-layer visibility and explicit Viewer/Editor/Admin grants.
 *  - Saves: per-user world snapshots; everyone can save, only an owner can
 *    replace the objects in the active space from a snapshot.
 *  - Components: ambient and policy capabilities attached to the active space.
 *
 * Registered as window kind 'space-map' so a placed-in-world copy can be
 * rebuilt after reload or adopted by peers.
 */
import { MINIMAP_WIDGET_ID } from './Minimap.js';
import { allowSpaceTeleport, getSpaceTeleportRestriction } from '../spaces/SpaceTeleportPolicy.js';
import { ComponentEditor } from './ComponentEditor.js';
import {
    WORLD_SAVE_DRAG_MIME,
    WORLD_SAVE_FILE_EXTENSION,
    WORLD_SAVE_PREVIEW_HEIGHT,
    WORLD_SAVE_PREVIEW_WIDTH,
    isWorldSaveFileMeta,
    worldSaveDescriptorToFile
} from '../spaces/WorldSaveFile.js';
import {
    createWorldSavePreview,
    createWorldSavePreviewFromFile
} from './WorldSavePreview.js';
import { appendIconLabel, setGridIcon } from './icons/GridIcon.js';
import {
    captureTabStripOffset,
    enableTabStripWheelScroll,
    restoreTabStripOffset
} from './TabStripScroll.js';

const INVENTORY_DRAG_MIME = 'application/x-grid-inventory';
const LOCAL_FILE_DRAG_MIME = 'application/x-grid-local-file';

export function getLayerSpawnPoint(spacesModule, layerId = undefined) {
    // Keep the optional call out of the default-parameter expression. The
    // browser production target transforms optional calls, and esbuild 0.21
    // can otherwise emit an undeclared temporary here in a minified bundle.
    const targetLayerId = layerId ?? spacesModule?.api?.getActiveLayer?.();
    return (spacesModule?.api?.getSpaceComponents?.(targetLayerId) || []).find(
        (component) => component?.type === 'space-spawn-point' && component.enabled !== false
    ) || null;
}

export function canModifySpaceComponents(grid, spacesModule) {
    const layerId = spacesModule?.api?.getActiveLayer?.() ?? 0;
    if (layerId === -1) return false;
    const permissions = grid.modules.get('core.permissions');
    const context = spacesModule?.api?.getContext?.() || { type: 'personal' };
    if (context.type === 'visiting') {
        const currentUserKey = grid.modules.get('core.users')?.api
            ?.getCurrentUser?.()?.publicKey || null;
        const adminLevel = permissions?.PermissionLevel?.ADMIN ?? 3;
        return !!currentUserKey && (permissions?.api?.getLevel?.(
            currentUserKey,
            context.targetLayer ?? 0,
            { ownerPublicKey: context.owner }
        ) ?? 0) >= adminLevel;
    }
    return permissions?.api?.can
        ? permissions.api.can('space:modify', { layerId })
        : true;
}

export class SpaceMap {
    constructor(grid, windowManager) {
        this.grid = grid;
        this.windowManager = windowManager;
    }

    init() {
        this._destroyed = false;
        this._previewInputs = new Set();
        this._injectStyles();

        const input = this.grid.modules.get('core.input');
        if (input?.api) {
            input.api.bind('KeyM', 'toggleSpaceMap');
            this._toggleHandler = () => this.toggle();
            input.api.on('toggleSpaceMap', this._toggleHandler);
        }

        this.windowManager?.registerKind?.('space-map', () => this._buildOptions());

        // Refresh every space-map body on screen — the desktop copy and any
        // placed-in-world copies all update together.
        const refresh = () => this._refreshAll();
        this._accessIdentityRefresh = refresh;
        this.grid.modules.on('layer:changed', refresh);
        this.grid.modules.on('layer:created', refresh);
        this.grid.modules.on('layer:deleted', refresh);
        this.grid.modules.on('layer:renamed', refresh);
        this.grid.modules.on('layer:runtime-loaded', refresh);
        this.grid.modules.on('layer:runtime-released', refresh);
        this.grid.modules.on('layer:runtime-backgrounded', refresh);
        this.grid.modules.on('layer:runtime-retention-changed', refresh);
        this.grid.modules.on('layer:overlay-changed', refresh);
        this.grid.modules.on('layer:reordered', refresh);
        this.grid.modules.on('network-layers:changed', refresh);
        this.grid.modules.on('context:changed', refresh);
        this.grid.modules.on('permissions:changed', refresh);
        this.grid.modules.on('privacy:changed', refresh);
        this.grid.modules.on('space:loaded', refresh);
        this.grid.modules.on('space:definitions-changed', refresh);
        // ComponentEditor owns live component refreshes and deliberately
        // suppresses DOM replacement while a slider/color gesture is active.
        // Rebuilding the whole Space Map here would bypass that protection,
        // detach the active control, and make lighting previews feel inert.
        // Other tabs still refresh because Map derives its Go To Spawn action
        // from the active space's component graph.
        this.grid.modules.on('space:components-changed', () => {
            this._refreshAll({ skipComponentsTab: true });
        });
        this.grid.modules.on('world-save:created', refresh);
        this.grid.modules.on('world-save:imported', refresh);
        this.grid.modules.on('world-save:overwritten', refresh);
        this.grid.modules.on('world-save:preview-changed', refresh);
        this.grid.modules.on('world-save:deleted', refresh);
        this.grid.modules.on('world-save:restored', refresh);
        this.grid.modules.on('widget:visibility-changed', ({ id }) => {
            if (id === MINIMAP_WIDGET_ID) refresh();
        });
        this.grid.modules.on('module:reloaded', ({ id }) => {
            if (id === 'core.users') {
                this._unbindAccessIdentityListeners();
                this._bindAccessIdentityListeners();
            }
            if (id === 'core.spaces' || id === 'core.users') refresh();
        });

        // These are foreign emitters, so retain one handler and remove it on
        // teardown. The Access tab should discover connected people and newly
        // accepted/removed friends without requiring the window to reopen.
        this._bindAccessIdentityListeners();

        // Save rows are HTML drag sources. A document-level target lets them
        // materialize through core.files anywhere in the 3D world, while the
        // Inventory window consumes the same drag before it reaches here.
        this._onWorldSaveDragOver = (event) => {
            if (!event.dataTransfer?.types?.includes(WORLD_SAVE_DRAG_MIME)) return;
            if (event.target?.closest?.('.space-map-body, .ginv-root')) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = 'copy';
        };
        this._onWorldSaveDrop = (event) => {
            if (!event.dataTransfer?.types?.includes(WORLD_SAVE_DRAG_MIME)) return;
            if (event.target?.closest?.('.space-map-body, .ginv-root')) return;
            event.preventDefault();
            let payload = null;
            try {
                payload = JSON.parse(event.dataTransfer.getData(WORLD_SAVE_DRAG_MIME));
            } catch { /* foreign payload */ }
            if (payload?.saveId) void this._dropWorldSaveIntoWorld(payload.saveId);
        };
        document.addEventListener('dragover', this._onWorldSaveDragOver);
        document.addEventListener('drop', this._onWorldSaveDrop);
    }

    destroy() {
        this._destroyed = true;
        for (const body of document.querySelectorAll('.space-map-body')) {
            body._componentEditor?.destroy?.();
            body._componentEditor = null;
        }
        const input = this.grid.modules.get('core.input');
        if (input?.api && this._toggleHandler) {
            input.api.off('toggleSpaceMap', this._toggleHandler);
            this._toggleHandler = null;
        }
        this._unbindAccessIdentityListeners();
        this._accessIdentityRefresh = null;
        document.removeEventListener('dragover', this._onWorldSaveDragOver);
        document.removeEventListener('drop', this._onWorldSaveDrop);
        this._onWorldSaveDragOver = null;
        this._onWorldSaveDrop = null;
        for (const input of this._previewInputs || []) input.remove();
        this._previewInputs?.clear?.();
        this._previewInputs = null;
        document.getElementById('space-map-styles')?.remove();
    }

    _bindAccessIdentityListeners() {
        const users = this.grid.modules.get('core.users');
        const refresh = this._accessIdentityRefresh;
        if (!users || !refresh) return;
        this._accessIdentityUsers = users;
        users.api?.on?.('user-joined', refresh);
        users.api?.on?.('user-updated', refresh);
        users.api?.on?.('user-left', refresh);
        users.friends?.on?.('friend-added', refresh);
        users.friends?.on?.('friend-removed', refresh);
    }

    _unbindAccessIdentityListeners() {
        const users = this._accessIdentityUsers;
        const refresh = this._accessIdentityRefresh;
        if (!users || !refresh) return;
        users.api?.off?.('user-joined', refresh);
        users.api?.off?.('user-updated', refresh);
        users.api?.off?.('user-left', refresh);
        users.friends?.off?.('friend-added', refresh);
        users.friends?.off?.('friend-removed', refresh);
        this._accessIdentityUsers = null;
    }

    toggle() {
        // M toggles the desktop copy only; copies placed into 3D space stay.
        const desktopWin = [...this.windowManager.windows].find(
            (w) => w.kind === 'space-map' && !w.entityId
        );
        if (desktopWin) {
            if (desktopWin.minimized) desktopWin.activate();
            else desktopWin.close();
            return;
        }

        this.windowManager.create({
            ...this._buildOptions(),
            x: Math.max(20, Math.round(window.innerWidth / 2 - 210)),
            y: 80,
            kind: 'space-map',
            params: {}
        });
    }

    _refreshAll({ skipComponentsTab = false } = {}) {
        if (this._destroyed) return;
        for (const body of document.querySelectorAll('.space-map-body')) {
            if (skipComponentsTab && body.dataset.tab === 'components') continue;
            const active = document.activeElement;
            const activeWasInside = !!active && body.contains(active);
            const restoreSaveInputFocus = activeWasInside
                && active?.classList?.contains('sm-save-input');
            const selectionStart = restoreSaveInputFocus ? active.selectionStart : null;
            const selectionEnd = restoreSaveInputFocus ? active.selectionEnd : null;
            const selectionDirection = restoreSaveInputFocus ? active.selectionDirection : null;
            const focusKey = activeWasInside ? active?.dataset?.focusKey : null;
            this._renderBody(body);
            if (restoreSaveInputFocus) {
                const input = body.querySelector('.sm-save-input');
                input?.focus?.();
                input?.setSelectionRange?.(selectionStart, selectionEnd, selectionDirection);
            } else if (activeWasInside) {
                const target = focusKey
                    ? [...body.querySelectorAll('[data-focus-key]')]
                        .find((element) => element.dataset.focusKey === focusKey)
                    : null;
                (target || body.querySelector('.sm-tab.active'))?.focus?.();
            }
        }
    }

    // Window-kind builder: returns create() options with the tabbed body.
    _buildOptions() {
        const content = document.createElement('div');
        content.className = 'space-map-body';
        content.dataset.tab = 'map';
        this._renderBody(content);

        return {
            title: 'Space Map',
            content,
            width: 420,
            onDispose: () => {
                content._componentEditor?.destroy?.();
                content._componentEditor = null;
            }
        };
    }

    _renderBody(root) {
        const spacesModule = this.grid.modules.get('core.spaces');
        if (!spacesModule?.api) {
            root.innerHTML = '<div class="sm-error">Spaces module not found</div>';
            return;
        }

        root._componentEditor?.destroy?.();
        root._componentEditor = null;
        // A narrow window scrolls its tab strip, and this panel rebuilds on
        // every layer/presence event; without the offset the strip would jump
        // back to the left while the user is still reading it. A render that
        // changed section keeps `null` so the new section is revealed instead.
        const sameTab = root._smRenderedTab === root.dataset.tab;
        const previousTabOffset = sameTab
            ? captureTabStripOffset(root.querySelector?.('.sm-tabs'))
            : null;
        const previousLayerOffsets = new Map();
        if (sameTab) {
            for (const list of root.querySelectorAll?.('[data-layer-list]') || []) {
                previousLayerOffsets.set(list.dataset.layerList, list.scrollTop);
            }
        }
        root._smRenderedTab = root.dataset.tab;
        root.innerHTML = '';

        // Tab bar
        const tabs = document.createElement('div');
        tabs.className = 'sm-tabs';
        tabs.setAttribute('aria-label', 'Space Map sections');
        for (const [id, label] of [
            ['map', 'Map'],
            ['layers', 'Layers'],
            ['access', 'Access'],
            ['components', 'Components'],
            ['saves', 'Saves']
        ]) {
            const btn = document.createElement('button');
            btn.className = `sm-tab ${root.dataset.tab === id ? 'active' : ''}`;
            btn.textContent = label;
            btn.dataset.tabId = id;
            btn.dataset.focusKey = `tab-${id}`;
            btn.setAttribute('aria-pressed', root.dataset.tab === id ? 'true' : 'false');
            btn.onclick = () => {
                root.dataset.tab = id;
                this._renderBody(root);
                queueMicrotask(() => {
                    root.querySelector(`.sm-tab[data-tab-id="${id}"]`)?.focus?.();
                });
            };
            tabs.appendChild(btn);
        }
        enableTabStripWheelScroll(tabs);
        root.appendChild(tabs);
        restoreTabStripOffset(tabs, previousTabOffset);

        // Context banner (shared by both tabs)
        root.appendChild(this._buildContextBanner(spacesModule));

        if (root.dataset.tab === 'layers') {
            this._renderLayersTab(root, spacesModule);
        } else if (root.dataset.tab === 'access') {
            this._renderAccessTab(root, spacesModule);
        } else if (root.dataset.tab === 'components') {
            this._renderComponentsTab(root, spacesModule);
        } else if (root.dataset.tab === 'saves') {
            this._renderSavesTab(root, spacesModule);
        } else {
            this._renderMapTab(root, spacesModule);
        }
        for (const list of root.querySelectorAll?.('[data-layer-list]') || []) {
            if (previousLayerOffsets.has(list.dataset.layerList)) {
                list.scrollTop = previousLayerOffsets.get(list.dataset.layerList);
            }
        }
    }

    _buildContextBanner(spacesModule) {
        const context = spacesModule.api.getContext?.() || { type: 'personal' };
        const banner = document.createElement('div');

        if (context.type === 'plaza') {
            banner.className = 'sm-context-info plaza';
            appendIconLabel(banner, 'pin', 'Public Plaza', { size: 16 });
        } else if (context.type === 'visiting' && context.owner) {
            const presence = this.grid.modules.get('core.presence');
            const ownerName = presence?.api?.getPresence?.(context.owner)?.name
                || context.owner.slice(0, 8) + '...';
            banner.className = 'sm-context-info visiting';
            appendIconLabel(banner, 'profile', `Visiting ${ownerName}'s Layer ${context.targetLayer}`, { size: 16 });
        } else {
            const activeLayer = spacesModule.api.getActiveLayer();
            const layerInfo = spacesModule.api.getLayerInfo?.(activeLayer);
            banner.className = 'sm-context-info personal';
            appendIconLabel(banner, 'home', layerInfo?.name || `Layer ${activeLayer}`, { size: 16 });
        }
        return banner;
    }

    // --- Map tab ---
    _renderMapTab(root, spacesModule) {
        const hasOverlays = (spacesModule.api.listLayerComposition?.() || [])
            .some((layer) => layer.overlay);
        const requestedSource = ['local', 'network', 'overlays']
            .includes(root.dataset.mapSource)
            ? root.dataset.mapSource
            : 'local';
        const mapSource = requestedSource === 'overlays' && !hasOverlays
            ? 'local'
            : requestedSource;
        root.dataset.mapSource = mapSource;
        root.appendChild(this._buildMapSourceTabs(root, spacesModule));

        if (mapSource === 'network') {
            this._renderNetworkMapTab(root, spacesModule);
            return;
        }
        if (mapSource === 'overlays') {
            this._renderOverlaysMapTab(root, spacesModule);
            return;
        }

        this._renderLocalMapTab(root, spacesModule);
    }

    _buildMapSourceTabs(root, spacesModule) {
        const tabs = document.createElement('div');
        tabs.className = 'sm-map-tabs';
        tabs.setAttribute('role', 'tablist');
        tabs.setAttribute('aria-label', 'Layer source');

        const sources = [['local', 'Local'], ['network', 'Network']];
        if ((spacesModule.api.listLayerComposition?.() || [])
            .some((layer) => layer.overlay)) {
            sources.push(['overlays', 'Overlays']);
        }
        for (const [id, label] of sources) {
            const button = document.createElement('button');
            const active = root.dataset.mapSource === id;
            button.className = `sm-map-tab ${active ? 'active' : ''}`;
            button.type = 'button';
            button.textContent = label;
            button.dataset.mapSourceId = id;
            button.dataset.focusKey = `map-source-${id}`;
            button.setAttribute('role', 'tab');
            button.setAttribute('aria-selected', active ? 'true' : 'false');
            button.onclick = () => {
                root.dataset.mapSource = id;
                if (id === 'network') {
                    root.dataset.networkLayersRequested = 'true';
                    spacesModule.api.refreshNetworkLayers?.({ force: true });
                }
                this._renderBody(root);
                queueMicrotask(() => {
                    root.querySelector?.(`.sm-map-tab[data-map-source-id="${id}"]`)?.focus?.();
                });
            };
            tabs.appendChild(button);
        }
        return enableTabStripWheelScroll(tabs);
    }

    _renderLocalMapTab(root, spacesModule) {
        const context = spacesModule.api.getContext?.() || { type: 'personal' };
        const inPlaza = context.type === 'plaza';

        if (inPlaza) {
            const hidden = this._buildHiddenInPlazaNotice();
            if (hidden) root.appendChild(hidden);
        }
        root.appendChild(this._buildMinimapToggle());

        // Navigation
        const nav = document.createElement('div');
        nav.className = 'sm-nav-section';

        const spawnPoint = getLayerSpawnPoint(spacesModule);
        const components = this.grid.modules.get('core.components');
        const spawnBtn = document.createElement('button');
        spawnBtn.className = 'sm-btn sm-spawn-btn';
        appendIconLabel(spawnBtn, 'pin', 'Go to Layer Spawn', { size: 16 });
        spawnBtn.dataset.focusKey = 'go-to-layer-spawn';
        spawnBtn.disabled = spawnPoint
            ? !components?.api?.invokeComponentAction
            : !this.grid.modules.get('core.ui')?.api?.teleportTo;
        const spawnRestriction = getSpaceTeleportRestriction(this.grid, 'spawn');
        spawnBtn.disabled ||= !!spawnRestriction;
        spawnBtn.title = spawnRestriction || (spawnPoint
            ? 'Jump to the active layer’s spawn point'
            : 'Jump to the world origin (0, 0, 0)');
        spawnBtn.onclick = async () => {
            if (spawnBtn.disabled) return;
            if (!allowSpaceTeleport(this.grid, 'spawn')) return;
            spawnBtn.disabled = true;
            try {
                // Resolve both modules and the component again so this button
                // survives a hot reload or component edit while the map is open.
                const liveSpaces = this.grid.modules.get('core.spaces');
                const liveSpawnPoint = getLayerSpawnPoint(liveSpaces);
                const moved = liveSpawnPoint ? await this.grid.modules
                    .get('core.components')?.api?.invokeComponentAction?.(
                        liveSpawnPoint.id,
                        'go-to-spawn'
                    ) : this.grid.modules.get('core.ui')?.api?.teleportTo?.(
                        { x: 0, y: 0, z: 0 }, { kind: 'spawn' }
                    );
                if (!moved) throw new Error('The layer spawn destination is unavailable');
                this.grid.modules.get('core.ui')?.api?.showNotification?.(
                    liveSpawnPoint ? 'Moved to layer spawn' : 'Moved to world origin',
                    1800
                );
            } catch (error) {
                console.error('[SpaceMap] Could not go to layer spawn:', error);
                this.grid.modules.get('core.ui')?.api?.showNotification?.(
                    'Could not go to this layer’s spawn',
                    2500
                );
            } finally {
                const liveSpaces = this.grid.modules.get('core.spaces');
                spawnBtn.disabled = getLayerSpawnPoint(liveSpaces)
                    ? !this.grid.modules.get('core.components')?.api?.invokeComponentAction
                    : !this.grid.modules.get('core.ui')?.api?.teleportTo;
                spawnBtn.disabled ||= !!getSpaceTeleportRestriction(this.grid, 'spawn');
            }
        };
        nav.appendChild(spawnBtn);

        if (!inPlaza) {
            const plazaBtn = document.createElement('button');
            plazaBtn.className = 'sm-btn sm-plaza-btn';
            appendIconLabel(plazaBtn, 'world', 'Go to Plaza', { size: 16 });
            plazaBtn.onclick = async () => {
                await spacesModule.manager.loadPlaza();
                this._refreshAll();
            };
            nav.appendChild(plazaBtn);
        }
        if (context.type !== 'personal') {
            const homeBtn = document.createElement('button');
            homeBtn.className = 'sm-btn sm-home-btn';
            appendIconLabel(homeBtn, 'home', 'Go to My Layer', { size: 16 });
            homeBtn.onclick = async () => {
                await spacesModule.manager.loadPersonalLayer(0);
                this._refreshAll();
            };
            nav.appendChild(homeBtn);
        }
        if (nav.children.length) root.appendChild(nav);

        // Personal map composition: only active or explicitly loaded runtimes
        // belong here. The Layers tab remains the inventory of every layer.
        const layers = (spacesModule.api.listLayers?.() || [])
            .filter((layer) => layer.running);
        root.appendChild(this._buildLayerViewControls(root, 'map'));

        const layerList = document.createElement('div');
        const view = this._getLayerView(root, 'map');
        layerList.className = `sm-list sm-layer-list ${view}`;
        layerList.dataset.layerList = 'map';

        if (!layers.length) {
            layerList.appendChild(this._buildNotice(
                'No personal layers are loaded. Load one from the Layers tab.'
            ));
        }

        for (const layer of layers) {
            const row = document.createElement('div');
            row.className = `sm-layer-item ${layer.active && !inPlaza ? 'active' : ''} ${layer.overlay ? 'overlay' : ''}`;
            row.draggable = true;
            row.dataset.layerId = String(layer.id);
            row.setAttribute('aria-label', `${layer.name}, priority ${layer.priority}`);
            this._installLayerReorderHandlers(row, layers, spacesModule);

            const info = document.createElement('div');
            info.className = 'sm-layer-info';
            info.innerHTML = `
                <span class="sm-layer-grip" aria-hidden="true">⠿</span>
                <span class="sm-layer-num">${layer.id}</span>
                <span class="sm-layer-space">${layer.name}<span class="sm-layer-sub">${layer.spaceId || 'Empty'}</span></span>
            `;

            const actions = document.createElement('div');
            actions.className = 'sm-layer-actions';

            if (layer.active && !inPlaza) {
                const badge = document.createElement('span');
                badge.className = 'sm-active-badge';
                badge.textContent = 'Active';
                actions.appendChild(badge);
            } else {
                const switchBtn = document.createElement('button');
                switchBtn.className = 'sm-btn';
                switchBtn.textContent = 'Switch';
                switchBtn.onclick = async () => {
                    if (inPlaza) {
                        await spacesModule.manager.loadPersonalLayer(layer.id);
                    } else {
                        await spacesModule.api.switchLayer(layer.id);
                    }
                    this._refreshAll();
                };
                actions.appendChild(switchBtn);

                const overlayBtn = document.createElement('button');
                overlayBtn.className = `sm-btn sm-overlay-btn ${layer.overlay ? 'active' : ''}`;
                overlayBtn.textContent = layer.overlay ? 'Overlay On' : 'Overlay';
                overlayBtn.disabled = inPlaza && !layer.overlay;
                overlayBtn.title = inPlaza && !layer.overlay
                    ? 'Enter a personal or network layer before adding overlays'
                    : layer.overlay
                    ? 'Hide this layer overlay but keep its runtime loaded'
                    : 'Show this loaded layer over the active layer';
                overlayBtn.setAttribute('aria-pressed', layer.overlay ? 'true' : 'false');
                overlayBtn.onclick = async () => {
                    overlayBtn.disabled = true;
                    const ok = await spacesModule.api.setLayerOverlay?.(
                        layer.id,
                        !layer.overlay
                    );
                    if (!ok) this._notify('Could not change this layer overlay');
                    this._refreshAll();
                };
                actions.appendChild(overlayBtn);
            }

            row.append(info, actions);
            layerList.appendChild(row);
        }
        const composition = document.createElement('div');
        const hint = document.createElement('p');
        hint.className = 'sm-layer-hint';
        hint.textContent = 'Drag to reorder. Layers nearer the top draw with higher priority.';
        composition.append(hint, layerList);
        root.appendChild(this._buildSection('Loaded Layers', composition));

    }

    _renderNetworkMapTab(root, spacesModule) {
        if (root.dataset.networkLayersRequested !== 'true') {
            root.dataset.networkLayersRequested = 'true';
            queueMicrotask(() => spacesModule.api.refreshNetworkLayers?.());
        }

        const network = this.grid.modules.get('core.network');
        const connected = network?.api?.getConnectionStatus?.() === 'connected';
        const peers = connected ? (network?.api?.getPeers?.() || []) : [];
        const layers = connected ? (spacesModule.api.listNetworkLayers?.() || []) : [];
        const context = spacesModule.api.getContext?.() || { type: 'personal' };

        const header = document.createElement('div');
        header.className = 'sm-network-map-header';

        const summary = document.createElement('div');
        summary.className = 'sm-network-map-summary';
        if (!connected) {
            summary.textContent = 'Connect to the network to discover accessible layers.';
        } else {
            const peerLabel = `${peers.length} connected ${peers.length === 1 ? 'peer' : 'peers'}`;
            const layerLabel = `${layers.length} accessible ${layers.length === 1 ? 'layer' : 'layers'}`;
            summary.textContent = `${layerLabel} from ${peerLabel}`;
        }
        header.appendChild(summary);

        const refresh = document.createElement('button');
        refresh.className = 'sm-btn';
        refresh.type = 'button';
        refresh.textContent = 'Refresh';
        refresh.dataset.focusKey = 'refresh-network-layers';
        refresh.disabled = !connected;
        refresh.onclick = () => {
            spacesModule.api.refreshNetworkLayers?.({ force: true });
        };
        header.appendChild(refresh);
        root.appendChild(header);

        const list = document.createElement('div');
        list.className = 'sm-list sm-network-layer-list';
        list.dataset.layerList = 'network';

        if (!layers.length) {
            list.appendChild(this._buildNotice(connected
                ? 'No accessible network layers are currently being shared with you.'
                : 'Network layers will appear here after you connect.'));
        }

        const accessLabels = ['No Access', 'Viewer', 'Editor', 'Admin', 'Owner'];
        for (const layer of layers) {
            const row = document.createElement('div');
            const viewing = context.type === 'visiting'
                && context.owner === layer.ownerPublicKey
                && (context.targetLayer ?? 0) === layer.id;
            row.className = `sm-layer-item sm-network-layer-item ${viewing ? 'active' : ''} ${layer.overlay ? 'overlay' : ''}`;
            row.dataset.networkLayerOwner = layer.ownerPublicKey;
            row.dataset.networkLayerId = String(layer.id);

            const info = document.createElement('div');
            info.className = 'sm-layer-info';

            const number = document.createElement('span');
            number.className = 'sm-layer-num';
            number.textContent = String(layer.id);

            const description = document.createElement('span');
            description.className = 'sm-layer-space';
            description.textContent = layer.name || `Layer ${layer.id}`;

            const owner = document.createElement('span');
            owner.className = 'sm-layer-sub';
            const access = accessLabels[layer.accessLevel] || accessLabels[1];
            owner.textContent = `${layer.ownerName || 'Unknown User'} · ${access}`;
            description.appendChild(owner);
            info.append(number, description);

            const actions = document.createElement('div');
            actions.className = 'sm-layer-actions';
            if (viewing) {
                const badge = document.createElement('span');
                badge.className = 'sm-active-badge';
                badge.textContent = 'Viewing';
                actions.appendChild(badge);
            } else {
                const visit = document.createElement('button');
                visit.className = 'sm-btn';
                visit.type = 'button';
                visit.textContent = 'Visit';
                visit.dataset.focusKey = `visit-network-layer-${layer.ownerPublicKey}-${layer.id}`;
                visit.onclick = async () => {
                    visit.disabled = true;
                    try {
                        await spacesModule.api.enterUserLayer?.(layer.ownerPublicKey, layer.id);
                    } finally {
                        this._refreshAll();
                    }
                };
                actions.appendChild(visit);

                const overlay = document.createElement('button');
                overlay.className = `sm-btn sm-overlay-btn ${layer.overlay ? 'active' : ''}`;
                overlay.type = 'button';
                overlay.textContent = layer.overlay ? 'Overlay On' : 'Overlay';
                overlay.disabled = context.type === 'plaza' && !layer.overlay;
                overlay.title = context.type === 'plaza' && !layer.overlay
                    ? 'Enter a personal or network layer before adding overlays'
                    : layer.overlay
                    ? 'Remove this network layer from the active overlay composition'
                    : 'Show this network layer over the current layer';
                overlay.setAttribute('aria-pressed', layer.overlay ? 'true' : 'false');
                overlay.dataset.focusKey = `overlay-network-layer-${layer.ownerPublicKey}-${layer.id}`;
                overlay.onclick = async () => {
                    overlay.disabled = true;
                    const ok = await spacesModule.api.setNetworkLayerOverlay?.(
                        layer.ownerPublicKey,
                        layer.id,
                        !layer.overlay
                    );
                    if (!ok) this._notify('Could not change this network layer overlay');
                    this._refreshAll();
                };
                actions.appendChild(overlay);
            }

            row.setAttribute(
                'aria-label',
                `${layer.name}, layer ${layer.id}, shared by ${layer.ownerName}, ${access}`
            );
            row.append(info, actions);
            list.appendChild(row);
        }

        root.appendChild(this._buildSection('Available Layers', list));
    }

    _renderOverlaysMapTab(root, spacesModule) {
        const layers = spacesModule.api.listLayerComposition?.() || [];
        if (!layers.some((layer) => layer.overlay)) {
            root.dataset.mapSource = 'local';
            this._renderBody(root);
            return;
        }

        const content = document.createElement('div');
        const hint = document.createElement('p');
        hint.className = 'sm-layer-hint';
        hint.textContent = 'The current layer stays first. Drag overlays to change their draw priority.';

        const list = document.createElement('div');
        list.className = 'sm-list sm-layer-list sm-overlay-composition';
        list.dataset.layerList = 'overlays';

        for (const layer of layers) {
            const row = document.createElement('div');
            row.className = `sm-layer-item ${layer.active ? 'active' : 'overlay'}`;
            row.draggable = !layer.active;
            row.dataset.compositionLayerId = String(layer.runtimeLayerId);
            row.dataset.compositionLayerKey = layer.key;
            row.setAttribute(
                'aria-label',
                `${layer.name}, ${layer.active ? 'current layer' : `overlay priority ${layer.priority}`}`
            );
            this._installCompositionReorderHandlers(row, layers, spacesModule);

            const info = document.createElement('div');
            info.className = 'sm-layer-info';

            const grip = document.createElement('span');
            grip.className = 'sm-layer-grip';
            grip.setAttribute('aria-hidden', 'true');
            setGridIcon(grip, layer.active ? 'activity' : 'menu', { size: 15 });

            const number = document.createElement('span');
            number.className = 'sm-layer-num';
            if (layer.source === 'plaza') setGridIcon(number, 'world', { size: 16 });
            else number.textContent = String(layer.id);

            const description = document.createElement('span');
            description.className = 'sm-layer-space';
            description.textContent = layer.name;
            const sub = document.createElement('span');
            sub.className = 'sm-layer-sub';
            sub.textContent = layer.source === 'network'
                ? `${layer.ownerName} · Network`
                : layer.source === 'plaza' ? 'Shared space' : 'Local';
            description.appendChild(sub);
            info.append(grip, number, description);

            const actions = document.createElement('div');
            actions.className = 'sm-layer-actions';
            if (layer.active) {
                const badge = document.createElement('span');
                badge.className = 'sm-active-badge';
                badge.textContent = 'Current';
                actions.appendChild(badge);
            } else {
                const activate = document.createElement('button');
                activate.className = 'sm-btn';
                activate.type = 'button';
                activate.textContent = 'Switch';
                activate.title = 'Make this the current editable layer and keep the previous one overlaid';
                activate.dataset.focusKey = `activate-composition-layer-${layer.runtimeLayerId}`;
                activate.onclick = async () => {
                    activate.disabled = true;
                    const ok = await spacesModule.api.activateLayerComposition?.(
                        layer.runtimeLayerId
                    );
                    if (!ok) this._notify('Could not switch the current overlay layer');
                    this._refreshAll();
                };
                actions.appendChild(activate);

                const remove = document.createElement('button');
                remove.className = 'sm-btn sm-overlay-btn active';
                remove.type = 'button';
                remove.textContent = 'Turn Off';
                remove.title = 'Remove this layer from the overlay composition';
                remove.dataset.focusKey = `remove-composition-layer-${layer.runtimeLayerId}`;
                remove.onclick = async () => {
                    remove.disabled = true;
                    const ok = layer.source === 'network'
                        ? await spacesModule.api.setNetworkLayerOverlay?.(
                            layer.ownerPublicKey,
                            layer.id,
                            false
                        )
                        : await spacesModule.api.setLayerOverlay?.(layer.id, false);
                    if (!ok) this._notify('Could not turn off this overlay');
                    this._refreshAll();
                };
                actions.appendChild(remove);
            }

            row.append(info, actions);
            list.appendChild(row);
        }

        content.append(hint, list);
        root.appendChild(this._buildSection('Active Composition', content));
    }

    _getLayerView(root, tab) {
        const key = tab === 'layers' ? 'layersView' : 'mapView';
        const requested = root.dataset[key];
        const view = ['cards', 'compact', 'grid'].includes(requested)
            ? requested
            : 'cards';
        root.dataset[key] = view;
        return view;
    }

    _buildLayerViewControls(root, tab) {
        const controls = document.createElement('div');
        controls.className = 'sm-layer-view-controls';

        const label = document.createElement('span');
        label.className = 'sm-layer-view-label';
        label.textContent = 'View';
        controls.appendChild(label);

        const group = document.createElement('div');
        group.className = 'sm-save-view-group';
        group.setAttribute('aria-label', `${tab === 'layers' ? 'Layer library' : 'Loaded layers'} view`);
        const current = this._getLayerView(root, tab);
        const datasetKey = tab === 'layers' ? 'layersView' : 'mapView';
        for (const [view, iconName, title] of [
            ['cards', 'layers', 'Cards'],
            ['compact', 'list', 'Compact list'],
            ['grid', 'grid', 'Grid']
        ]) {
            const button = document.createElement('button');
            button.className = `sm-btn sm-save-view ${current === view ? 'active' : ''}`;
            button.type = 'button';
            setGridIcon(button, iconName, { size: 16 });
            button.title = title;
            button.setAttribute('aria-label', `${title} view`);
            button.setAttribute('aria-pressed', current === view ? 'true' : 'false');
            button.onclick = () => {
                root.dataset[datasetKey] = view;
                this._renderBody(root);
            };
            group.appendChild(button);
        }
        controls.appendChild(group);
        return controls;
    }

    _installLayerReorderHandlers(row, layers, spacesModule) {
        row.addEventListener('dragstart', (event) => {
            this._draggedLayerId = Number(row.dataset.layerId);
            row.className += ' dragging';
            if (event.dataTransfer) {
                event.dataTransfer.effectAllowed = 'move';
                event.dataTransfer.setData(
                    'application/x-grid-layer-order',
                    row.dataset.layerId
                );
            }
        });
        row.addEventListener('dragover', (event) => {
            if (!Number.isSafeInteger(this._draggedLayerId)
                || this._draggedLayerId === Number(row.dataset.layerId)) return;
            event.preventDefault();
            if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
            if (!row.className.includes(' drag-over')) row.className += ' drag-over';
        });
        row.addEventListener('dragleave', () => {
            row.className = row.className.replace(/\s+drag-over\b/g, '');
        });
        row.addEventListener('drop', async (event) => {
            event.preventDefault();
            const targetId = Number(row.dataset.layerId);
            const draggedId = Number.isSafeInteger(this._draggedLayerId)
                ? this._draggedLayerId
                : Number(event.dataTransfer?.getData?.('application/x-grid-layer-order'));
            row.className = row.className.replace(/\s+drag-over\b/g, '');
            if (!Number.isSafeInteger(draggedId) || draggedId === targetId) return;

            const orderedIds = layers.map((layer) => layer.id);
            const from = orderedIds.indexOf(draggedId);
            const to = orderedIds.indexOf(targetId);
            if (from < 0 || to < 0) return;
            orderedIds.splice(from, 1);
            orderedIds.splice(to, 0, draggedId);
            const ok = spacesModule.api.reorderLayers?.(orderedIds);
            if (!ok) this._notify('Could not reorder these layers');
            this._draggedLayerId = null;
            this._refreshAll();
        });
        row.addEventListener('dragend', () => {
            row.className = row.className
                .replace(/\s+dragging\b/g, '')
                .replace(/\s+drag-over\b/g, '');
            this._draggedLayerId = null;
        });
    }

    _installCompositionReorderHandlers(row, layers, spacesModule) {
        row.addEventListener('dragstart', (event) => {
            if (row.draggable !== true) {
                event.preventDefault?.();
                return;
            }
            this._draggedCompositionLayerId = Number(
                row.dataset.compositionLayerId
            );
            row.className += ' dragging';
            if (event.dataTransfer) {
                event.dataTransfer.effectAllowed = 'move';
                event.dataTransfer.setData(
                    'application/x-grid-overlay-order',
                    row.dataset.compositionLayerId
                );
            }
        });
        row.addEventListener('dragover', (event) => {
            const targetId = Number(row.dataset.compositionLayerId);
            if (!Number.isSafeInteger(this._draggedCompositionLayerId)
                || this._draggedCompositionLayerId === targetId) return;
            event.preventDefault();
            if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
            if (!row.className.includes(' drag-over')) row.className += ' drag-over';
        });
        row.addEventListener('dragleave', () => {
            row.className = row.className.replace(/\s+drag-over\b/g, '');
        });
        row.addEventListener('drop', (event) => {
            event.preventDefault();
            const targetId = Number(row.dataset.compositionLayerId);
            const draggedId = Number.isSafeInteger(this._draggedCompositionLayerId)
                ? this._draggedCompositionLayerId
                : Number(event.dataTransfer?.getData?.(
                    'application/x-grid-overlay-order'
                ));
            row.className = row.className.replace(/\s+drag-over\b/g, '');
            if (!Number.isSafeInteger(draggedId) || draggedId === targetId) return;

            const orderedIds = layers
                .filter((layer) => !layer.active)
                .map((layer) => layer.runtimeLayerId);
            const from = orderedIds.indexOf(draggedId);
            if (from < 0) return;
            orderedIds.splice(from, 1);
            const target = layers.find((layer) => layer.runtimeLayerId === targetId);
            const to = target?.active ? 0 : orderedIds.indexOf(targetId);
            orderedIds.splice(to < 0 ? orderedIds.length : to, 0, draggedId);
            const ok = spacesModule.api.reorderLayerComposition?.(orderedIds);
            if (!ok) this._notify('Could not reorder these overlays');
            this._draggedCompositionLayerId = null;
            this._refreshAll();
        });
        row.addEventListener('dragend', () => {
            row.className = row.className
                .replace(/\s+dragging\b/g, '')
                .replace(/\s+drag-over\b/g, '');
            this._draggedCompositionLayerId = null;
        });
    }

    _buildVisitingLayerList(spacesModule, context) {
        const list = document.createElement('div');
        list.className = 'sm-list';

        const permissions = this.grid.modules.get('core.permissions');
        const users = this.grid.modules.get('core.users');
        const currentUser = users?.api?.getCurrentUser?.();
        const levelNames = ['No Access', 'Viewer', 'Editor', 'Admin', 'Owner'];
        const levelIcons = ['lock', 'permissionViewer', 'edit', 'admin', 'permissionOwner'];

        // A visitor can't enumerate the owner's layers; probe the first few.
        for (let i = 0; i < 5; i++) {
            const isActive = i === context.targetLayer;
            const hasPermission = permissions?.api?.canVisitLayer?.(context.owner, i) || false;
            const level = permissions?.api?.getLevel?.(currentUser?.publicKey, i, { ownerPublicKey: context.owner }) || 0;

            const row = document.createElement('div');
            row.className = `sm-layer-item ${isActive ? 'active' : ''} ${!hasPermission ? 'locked' : ''}`;

            const info = document.createElement('div');
            info.className = 'sm-layer-info';
            const number = document.createElement('span');
            number.className = 'sm-layer-num';
            number.textContent = String(i);
            const access = document.createElement('span');
            access.className = 'sm-layer-space';
            appendIconLabel(access, levelIcons[level] || levelIcons[0], levelNames[level] || levelNames[0], { size: 15 });
            info.append(number, access);

            const actions = document.createElement('div');
            actions.className = 'sm-layer-actions';
            if (isActive) {
                actions.innerHTML = '<span class="sm-active-badge">Viewing</span>';
            } else if (hasPermission) {
                const visitBtn = document.createElement('button');
                visitBtn.className = 'sm-btn';
                visitBtn.textContent = 'Visit';
                visitBtn.onclick = async () => {
                    await spacesModule.api.enterUserLayer(context.owner, i);
                    this._refreshAll();
                };
                actions.appendChild(visitBtn);
            } else {
                const locked = document.createElement('span');
                locked.className = 'sm-locked-badge';
                appendIconLabel(locked, 'lock', 'Locked', { size: 14 });
                actions.appendChild(locked);
            }

            row.append(info, actions);
            list.appendChild(row);
        }
        return list;
    }

    // --- Layers tab (management) ---
    _renderLayersTab(root, spacesModule) {
        root.appendChild(this._buildLayerViewControls(root, 'layers'));
        const list = document.createElement('div');
        list.className = `sm-list sm-layer-list ${this._getLayerView(root, 'layers')}`;
        list.dataset.layerList = 'layers';
        const layers = spacesModule.api.listLayers?.() || [];

        for (const layer of layers) {
            const row = document.createElement('div');
            row.className = `sm-layer-item ${layer.active ? 'active' : ''}`;
            row.dataset.layerId = String(layer.id);

            const info = document.createElement('div');
            info.className = 'sm-layer-info';

            const canEnter = !layer.active;
            const number = document.createElement(canEnter ? 'button' : 'span');
            number.className = canEnter
                ? 'sm-layer-num sm-layer-enter'
                : 'sm-layer-num';
            if (canEnter) {
                number.type = 'button';
                number.title = `Enter ${layer.name}`;
                number.dataset.layerEnterId = String(layer.id);
                number.dataset.focusKey = `enter-layer-${layer.id}`;
                number.setAttribute('aria-label', `Enter ${layer.name}, Layer ${layer.id}`);

                const numberLabel = document.createElement('span');
                numberLabel.className = 'sm-layer-enter-number';
                numberLabel.textContent = String(layer.id);
                const enterIcon = document.createElement('span');
                enterIcon.className = 'sm-layer-enter-icon';
                enterIcon.setAttribute('aria-hidden', 'true');
                setGridIcon(enterIcon, 'arrowRight', { size: 15 });
                number.append(numberLabel, enterIcon);

                number.onclick = async () => {
                    number.disabled = true;
                    try {
                        // Resolve the current spaces module so a placed Space
                        // Map remains usable after core.spaces hot reloads.
                        const liveSpaces = this.grid.modules.get('core.spaces');
                        const context = liveSpaces?.api?.getContext?.()
                            || { type: 'personal' };
                        const entered = context.type === 'personal'
                            ? await liveSpaces?.api?.switchLayer?.(layer.id)
                            : await liveSpaces?.api?.returnHome?.(layer.id);
                        if (!entered) this._notify('Could not enter this layer');
                    } catch (error) {
                        console.warn('[SpaceMap] Could not enter layer:', error);
                        this._notify('Could not enter this layer');
                    } finally {
                        this._refreshAll();
                    }
                };
            } else {
                number.textContent = String(layer.id);
            }

            const space = document.createElement('span');
            space.className = 'sm-layer-space';
            space.textContent = layer.name;
            const spaceId = document.createElement('span');
            spaceId.className = 'sm-layer-sub';
            spaceId.textContent = layer.spaceId || 'Empty';
            space.appendChild(spaceId);
            info.append(number, space);

            const actions = document.createElement('div');
            actions.className = 'sm-layer-actions';

            // Home (layer 0) keeps its name; everything else is renamable
            if (layer.id !== 0) {
                const renameBtn = document.createElement('button');
                renameBtn.className = 'sm-btn';
                setGridIcon(renameBtn, 'rename', { size: 16 });
                renameBtn.title = 'Rename layer';
                renameBtn.onclick = () => this._startRename(info, layer, spacesModule);
                actions.appendChild(renameBtn);
            }

            if (spacesModule.api.listLayerCommits) {
                const historyBtn = document.createElement('button');
                historyBtn.className = 'sm-btn';
                setGridIcon(historyBtn, 'clock', { size: 16 });
                historyBtn.type = 'button';
                const historyLabel = document.createElement('span');
                historyLabel.textContent = 'History';
                historyBtn.appendChild(historyLabel);
                historyBtn.dataset.focusKey = `history-layer-${layer.id}`;
                historyBtn.title = 'Open version history';
                historyBtn.setAttribute('aria-label', `History for ${layer.name}`);
                historyBtn.onclick = () => {
                    this.grid.modules.get('core.ui')?.api?.openLayerHistory?.(layer.id);
                };
                actions.appendChild(historyBtn);
            }

            const runtimeBtn = document.createElement('button');
            runtimeBtn.className = 'sm-btn';
            runtimeBtn.textContent = layer.active
                ? (layer.retained ? 'Unload on Leave' : 'Keep Loaded')
                : (layer.retained ? 'Unload' : 'Load');
            runtimeBtn.title = layer.active
                ? (layer.retained
                    ? 'Let this layer runtime unload after you leave'
                    : 'Keep this layer runtime loaded after you leave')
                : (layer.retained
                    ? 'Unload this layer runtime after saving its current state'
                    : 'Load this layer so it can run in the background or be shown as an overlay');
            runtimeBtn.setAttribute('aria-pressed', layer.retained ? 'true' : 'false');
            runtimeBtn.onclick = async () => {
                runtimeBtn.disabled = true;
                try {
                    const ok = await spacesModule.api.setLayerRuntimeLoaded?.(
                        layer.id,
                        !layer.retained
                    );
                    if (!ok) {
                        this._notify(layer.retained
                            ? 'Could not unload this layer runtime'
                            : 'Could not load this layer runtime');
                    }
                } catch (error) {
                    console.warn('[SpaceMap] Could not change layer runtime state:', error);
                    this._notify('Could not change this layer runtime');
                } finally {
                    this._refreshAll();
                }
            };
            actions.appendChild(runtimeBtn);

            if (layer.active) {
                const badge = document.createElement('span');
                badge.className = 'sm-active-badge';
                badge.textContent = 'Active';
                actions.appendChild(badge);
            } else if (layer.retained) {
                const badge = document.createElement('span');
                badge.className = 'sm-running-badge';
                badge.textContent = layer.overlay ? 'Overlay' : 'Loaded';
                actions.appendChild(badge);
            } else {
                const deleteBtn = document.createElement('button');
                deleteBtn.className = 'sm-btn danger';
                deleteBtn.textContent = 'Delete';
                // Two-click confirm: first click arms, second executes.
                deleteBtn.onclick = async () => {
                    if (!deleteBtn.dataset.armed) {
                        deleteBtn.dataset.armed = '1';
                        deleteBtn.textContent = 'Confirm?';
                        setTimeout(() => {
                            delete deleteBtn.dataset.armed;
                            deleteBtn.textContent = 'Delete';
                        }, 2500);
                        return;
                    }
                    const failure = await spacesModule.api.deleteLayer(layer.id)
                        .then((ok) => (ok ? null : 'Could not delete layer'), (error) =>
                            `Nothing was deleted. ${error?.message || 'The layer could not be saved'}`);
                    if (failure) {
                        this.grid.modules.get('core.ui')?.api?.showNotification?.(failure, 5000);
                    }
                    this._refreshAll();
                };
                actions.appendChild(deleteBtn);
            }

            row.append(info, actions);
            list.appendChild(row);
        }

        const addBtn = document.createElement('button');
        addBtn.className = 'sm-btn sm-add-btn';
        addBtn.textContent = '+ Add Layer';
        addBtn.onclick = async () => {
            await spacesModule.api.createLayer({});
            this._refreshAll();
        };
        const content = document.createElement('div');
        content.className = 'sm-list';
        content.append(list, addBtn);
        root.appendChild(this._buildSection('All Layers', content));
    }

    // --- Access tab (owner-managed layer visibility and per-user roles) ---
    _renderAccessTab(root, spacesModule) {
        const permissions = this.grid.modules.get('core.permissions');
        const users = this.grid.modules.get('core.users');
        if (!permissions?.api) {
            root.appendChild(this._buildNotice('Access controls are unavailable right now.'));
            return;
        }

        const currentUser = users?.api?.getCurrentUser?.() || null;
        const layers = (spacesModule.api.listLayers?.() || [])
            .filter((layer) => layer?.id >= 0
                && (!layer.owner || layer.owner === currentUser?.publicKey));
        if (!layers.length) {
            root.appendChild(this._buildNotice('No owned layers are available to manage.'));
            return;
        }

        const requestedLayer = Number(root.dataset.accessLayer);
        const activeLayer = spacesModule.api.getActiveLayer?.();
        const fallbackLayer = layers.some((layer) => layer.id === activeLayer)
            ? activeLayer
            : layers[0].id;
        const layerId = layers.some((layer) => layer.id === requestedLayer)
            ? requestedLayer
            : fallbackLayer;
        root.dataset.accessLayer = String(layerId);

        const layerPicker = document.createElement('label');
        layerPicker.className = 'sm-access-field';
        const layerLabel = document.createElement('span');
        layerLabel.className = 'sm-access-label';
        layerLabel.textContent = 'Layer';
        const layerSelect = document.createElement('select');
        layerSelect.className = 'sm-access-select';
        layerSelect.dataset.focusKey = 'access-layer';
        for (const layer of layers) {
            const option = document.createElement('option');
            option.value = String(layer.id);
            option.textContent = layer.name || `Layer ${layer.id}`;
            layerSelect.appendChild(option);
        }
        layerSelect.value = String(layerId);
        layerSelect.onchange = () => {
            root.dataset.accessLayer = layerSelect.value;
            this._renderBody(root);
        };
        layerPicker.append(layerLabel, layerSelect);
        root.appendChild(this._buildSection('Manage access', layerPicker));

        const canManage = permissions.api.can?.('layer:permissions', { layerId }) === true;
        const layerPermissions = permissions.api.getLayerPermissions?.(layerId) || {};
        const visibility = layerPermissions.visibility || 'private';
        const visibilityOptions = [
            ['private', 'Private', 'Only you and people with an explicit grant can enter.'],
            ['friends', 'Friends', 'Your accepted friends can enter as Viewers unless overridden.'],
            ['public', 'Public', 'Anyone connected to your Grid network can enter as a Viewer.']
        ];
        const visibilityList = document.createElement('div');
        visibilityList.className = 'sm-visibility-list';
        for (const [value, title, description] of visibilityOptions) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = `sm-visibility-option ${visibility === value ? 'active' : ''}`;
            button.dataset.focusKey = `access-visibility-${value}`;
            button.disabled = !canManage;
            button.setAttribute('aria-pressed', visibility === value ? 'true' : 'false');

            const heading = document.createElement('span');
            heading.className = 'sm-visibility-title';
            heading.textContent = title;
            const detail = document.createElement('span');
            detail.className = 'sm-visibility-description';
            detail.textContent = description;
            button.append(heading, detail);
            button.onclick = () => {
                if (!permissions.api.setLayerVisibility?.(layerId, value)) {
                    this._notify('Could not update layer visibility');
                    return;
                }
                this._notify(`${title} access enabled`);
                this._refreshAll();
            };
            visibilityList.appendChild(button);
        }
        root.appendChild(this._buildSection('Who can enter', visibilityList));

        const identities = this._collectAccessIdentities(currentUser?.publicKey);
        const entries = Object.entries(layerPermissions.users || {})
            .filter(([publicKey]) => publicKey && publicKey !== currentUser?.publicKey)
            .sort(([left], [right]) => {
                const leftName = identities.get(left)?.name || left;
                const rightName = identities.get(right)?.name || right;
                return leftName.localeCompare(rightName);
            });
        const peopleList = document.createElement('div');
        peopleList.className = 'sm-access-people';

        if (!entries.length) {
            peopleList.appendChild(this._buildNotice(
                'No explicit rules. The visibility setting above applies to everyone.'
            ));
        } else {
            for (const [publicKey, rawLevel] of entries) {
                const level = Number(rawLevel) || 0;
                const identity = identities.get(publicKey) || {};
                const row = document.createElement('div');
                row.className = `sm-access-person ${level === 0 ? 'blocked' : ''}`;

                const info = document.createElement('div');
                info.className = 'sm-access-person-info';
                const name = document.createElement('span');
                name.className = 'sm-access-person-name';
                name.textContent = identity.name || `${publicKey.slice(0, 12)}…`;
                const key = document.createElement('span');
                key.className = 'sm-access-person-key';
                key.textContent = publicKey;
                key.title = publicKey;
                info.append(name, key);

                const actions = document.createElement('div');
                actions.className = 'sm-access-person-actions';
                const role = this._buildAccessLevelSelect(level, true);
                role.dataset.focusKey = `access-role-${publicKey}`;
                role.disabled = !canManage;
                role.onchange = () => {
                    const nextLevel = Number(role.value);
                    const changed = nextLevel === 0
                        ? permissions.api.revoke?.(publicKey, layerId)
                        : permissions.api.grant?.(publicKey, nextLevel, layerId);
                    if (!changed) this._notify('Could not update this access rule');
                    else this._notify(`${identity.name || 'User'}: ${this._accessLevelName(nextLevel)}`);
                    this._refreshAll();
                };

                const inherit = document.createElement('button');
                inherit.type = 'button';
                inherit.className = 'sm-btn';
                inherit.textContent = 'Use default';
                inherit.title = 'Remove this explicit rule and use the layer visibility policy';
                inherit.dataset.focusKey = `access-default-${publicKey}`;
                inherit.disabled = !canManage;
                inherit.onclick = () => {
                    if (!permissions.api.clearUserPermission?.(publicKey, layerId)) {
                        this._notify('Could not remove this access rule');
                        return;
                    }
                    this._notify(`${identity.name || 'User'} now uses the layer default`);
                    this._refreshAll();
                };

                actions.append(role, inherit);
                row.append(info, actions);
                peopleList.appendChild(row);
            }
        }
        root.appendChild(this._buildSection('Explicit access', peopleList));

        const addForm = document.createElement('div');
        addForm.className = 'sm-access-add';
        const knownSelect = document.createElement('select');
        knownSelect.className = 'sm-access-select';
        knownSelect.dataset.focusKey = 'access-known-person';
        const placeholder = document.createElement('option');
        placeholder.value = '';
        placeholder.textContent = 'Choose a friend or connected user…';
        knownSelect.appendChild(placeholder);
        for (const [publicKey, identity] of identities) {
            if (publicKey === currentUser?.publicKey) continue;
            const option = document.createElement('option');
            option.value = publicKey;
            option.textContent = `${identity.name || publicKey.slice(0, 12)} · ${publicKey.slice(0, 10)}…`;
            knownSelect.appendChild(option);
        }

        const publicKeyInput = document.createElement('input');
        publicKeyInput.className = 'sm-access-input';
        publicKeyInput.placeholder = 'Or paste a public key';
        publicKeyInput.setAttribute('aria-label', 'Public key');
        publicKeyInput.dataset.focusKey = 'access-public-key';
        knownSelect.onchange = () => {
            if (knownSelect.value) publicKeyInput.value = knownSelect.value;
        };

        const grantRow = document.createElement('div');
        grantRow.className = 'sm-access-grant-row';
        const grantLevel = this._buildAccessLevelSelect(1, false);
        grantLevel.dataset.focusKey = 'access-new-role';
        const grantButton = document.createElement('button');
        grantButton.type = 'button';
        grantButton.className = 'sm-btn sm-access-grant';
        grantButton.textContent = 'Add access';
        grantButton.disabled = !canManage;
        grantButton.dataset.focusKey = 'access-add';
        grantButton.onclick = () => {
            const publicKey = publicKeyInput.value?.trim();
            const level = Number(grantLevel.value);
            if (!publicKey || publicKey === currentUser?.publicKey) {
                this._notify('Choose another user or paste their public key');
                return;
            }
            if (!permissions.api.grant?.(publicKey, level, layerId)) {
                this._notify('Could not add this access rule');
                return;
            }
            this._notify(`${identities.get(publicKey)?.name || 'User'}: ${this._accessLevelName(level)}`);
            this._refreshAll();
        };
        grantRow.append(grantLevel, grantButton);
        addForm.append(knownSelect, publicKeyInput, grantRow);
        root.appendChild(this._buildSection('Add a person', addForm));

        if (!canManage) {
            root.appendChild(this._buildNotice('Only the layer owner can change access.'));
        }
    }

    _collectAccessIdentities(ownerPublicKey) {
        const users = this.grid.modules.get('core.users');
        const presence = this.grid.modules.get('core.presence');
        const identities = new Map();
        const add = (record = {}, fallbackName = '') => {
            const publicKey = record.publicKey;
            if (!publicKey || publicKey === ownerPublicKey) return;
            const known = identities.get(publicKey) || {};
            identities.set(publicKey, {
                ...known,
                ...record,
                name: record.alias || record.name || record.presence?.name
                    || known.name || fallbackName || `${publicKey.slice(0, 12)}…`
            });
        };
        // Last-known names first, so a rule for someone who is offline right
        // now still reads as a person. Live sources are added after and win.
        for (const peer of users?.api?.getKnownPeers?.() || []) {
            if (peer?.name) add(peer);
        }
        for (const friend of users?.api?.getFriends?.() || []) add(friend, 'Friend');
        for (const user of users?.api?.getRemoteUsers?.() || []) add(user, 'Connected user');
        for (const remotePresence of presence?.api?.getRemotePresences?.() || []) add(remotePresence);
        return identities;
    }

    _buildAccessLevelSelect(level, includeBlocked) {
        const select = document.createElement('select');
        select.className = 'sm-access-role';
        const levels = includeBlocked
            ? [[0, 'Blocked'], [1, 'Viewer'], [2, 'Editor'], [3, 'Admin']]
            : [[1, 'Viewer'], [2, 'Editor'], [3, 'Admin']];
        for (const [value, label] of levels) {
            const option = document.createElement('option');
            option.value = String(value);
            option.textContent = label;
            select.appendChild(option);
        }
        select.value = String(level);
        return select;
    }

    _accessLevelName(level) {
        return ['Blocked', 'Viewer', 'Editor', 'Admin'][level] || 'Blocked';
    }

    // Discovery is off by default, so an empty Plaza needs to say why it is
    // empty. The default stays off; becoming visible is always a deliberate click.
    _buildHiddenInPlazaNotice() {
        const network = this.grid.modules.get('core.network')?.api;
        if (!network?.setDiscoverable || network.getDiscoverable?.() !== false
            || network.getConnectionStatus?.() === 'standalone') return null;

        const notice = document.createElement('div');
        notice.className = 'sm-hidden-notice';
        notice.setAttribute('role', 'status');
        const text = document.createElement('div');
        text.className = 'sm-minimap-toggle-text';
        const title = document.createElement('span');
        title.className = 'sm-minimap-toggle-title';
        title.textContent = 'You’re hidden';
        const description = document.createElement('span');
        description.className = 'sm-minimap-toggle-description';
        description.textContent = 'People nearby can’t see you, and you won’t see them, until you become visible.';
        text.append(title, description);

        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'sm-btn sm-become-visible';
        button.dataset.focusKey = 'become-visible';
        button.textContent = 'Become visible';
        button.title = 'Turn on Discoverable. You can turn it off again in the Network panel.';
        button.onclick = async () => {
            button.disabled = true;
            try {
                await this.grid.modules.get('core.network')?.api?.setDiscoverable?.(true);
            } finally {
                button.disabled = false;
                this._refreshAll();
            }
        };
        notice.append(text, button);
        return notice;
    }

    _buildNotice(message) {
        const notice = document.createElement('div');
        notice.className = 'sm-access-note';
        notice.textContent = message;
        return notice;
    }

    _notify(message) {
        this.grid.modules.get('core.ui')?.api?.showNotification?.(message, 2500);
    }

    _positionInFront() {
        const scene = this.grid.modules.get('core.scene');
        const placement = scene?.api?.getPlacementPose?.({ distance: 3, minY: 0.5 });
        if (placement?.position) return { ...placement.position };
        const camera = scene?.camera;
        if (!camera?.position?.clone || !camera?.getWorldDirection) {
            return { x: 0, y: 1, z: -3 };
        }
        const direction = camera.getWorldDirection(camera.position.clone().set(0, 0, 0));
        const position = camera.position.clone().addScaledVector(direction, 3);
        return { x: position.x, y: Math.max(position.y, 0.5), z: position.z };
    }

    async _dropWorldSaveIntoWorld(saveId) {
        const descriptor = this.grid.modules.get('core.spaces')?.api?.exportWorldSave?.(saveId);
        const file = worldSaveDescriptorToFile(descriptor);
        if (!file) {
            this._notify('That world save is no longer available');
            return null;
        }
        const entity = await this.grid.modules.get('core.files')?.api
            ?.spawnFileEntity?.(file, this._positionInFront());
        this._notify(entity
            ? `Placed ${file.name} in the world`
            : 'Could not place the world save file');
        return entity || null;
    }

    async _importWorldSaveBlob(blob, meta) {
        if (!blob || !isWorldSaveFileMeta(meta)) return null;
        return await this.grid.modules.get('core.spaces')?.api
            ?.importWorldSaveFile?.(blob, meta);
    }

    async _importWorldSaveSources(sources = []) {
        let imported = 0;
        let unavailable = 0;
        for (const source of sources) {
            if (!isWorldSaveFileMeta(source?.meta)) continue;
            let blob = source.blob || null;
            if (!blob && source.entity) {
                const files = this.grid.modules.get('core.files')?.api;
                blob = await files?.ensureBlob?.(source.entity.id, source.entity.data);
                if (!blob && source.entity.requestTransfer) {
                    await source.entity.requestTransfer();
                    blob = await files?.ensureBlob?.(source.entity.id, source.entity.data);
                }
            }
            if (!blob) {
                unavailable++;
                continue;
            }
            try {
                if (await this._importWorldSaveBlob(blob, source.meta)) imported++;
            } catch (error) {
                console.warn('[SpaceMap] Could not import world save file:', error);
            }
        }

        if (imported) {
            this._notify(`Imported ${imported} world save${imported === 1 ? '' : 's'}`);
            this._refreshAll();
        } else if (unavailable) {
            this._notify('The world save file is still downloading or unavailable');
        } else {
            this._notify(`Only ${WORLD_SAVE_FILE_EXTENSION} files can be added to Saves`);
        }
        return imported;
    }

    _installSaveListDropHandlers(list) {
        list.dataset.gridEntityDrop = 'core:file';
        list.addEventListener('grid:entity-drop', (event) => {
            const entities = this.grid.modules.get('core.entities');
            const accepted = (event.detail?.entityIds || [])
                .map((id) => entities?.api?.get?.(id))
                .filter((entity) => entity?.type === 'core:file'
                    && isWorldSaveFileMeta(entity.data));
            if (!accepted.length) {
                this._notify(`Only ${WORLD_SAVE_FILE_EXTENSION} files can be added to Saves`);
                return;
            }
            event.preventDefault();
            event.detail?.preserveEntities?.(accepted.map((entity) => entity.id));
            event.detail?.respondWith?.(this._importWorldSaveSources(
                accepted.map((entity) => ({ meta: entity.data, entity }))
            ));
        });

        const getNativeFiles = (dataTransfer) => {
            const files = Array.from(dataTransfer?.files || []);
            if (files.length) return files;
            return Array.from(dataTransfer?.items || [])
                .filter((item) => item?.kind === 'file')
                .map((item) => item.getAsFile?.())
                .filter(Boolean);
        };
        const isFileDrag = (event) => {
            const types = event.dataTransfer?.types;
            return types?.includes(INVENTORY_DRAG_MIME)
                || types?.includes(LOCAL_FILE_DRAG_MIME)
                || types?.includes('Files')
                || getNativeFiles(event.dataTransfer).length > 0;
        };
        list.addEventListener('dragover', (event) => {
            if (!isFileDrag(event)) return;
            event.preventDefault();
            event.stopPropagation();
            event.dataTransfer.dropEffect = 'copy';
            list.classList.add('sm-save-drop-hover');
        });
        list.addEventListener('dragleave', (event) => {
            if (!list.contains(event.relatedTarget)) list.classList.remove('sm-save-drop-hover');
        });
        list.addEventListener('drop', async (event) => {
            if (!isFileDrag(event)) return;
            event.preventDefault();
            event.stopPropagation();
            list.classList.remove('sm-save-drop-hover');
            const types = event.dataTransfer.types;
            if (types.includes(INVENTORY_DRAG_MIME)) {
                let payload = null;
                try {
                    payload = JSON.parse(event.dataTransfer.getData(INVENTORY_DRAG_MIME));
                } catch { /* foreign payload */ }
                const sources = await this.grid.modules.get('core.inventory')?.api
                    ?.readFiles?.(payload?.records || []) || [];
                await this._importWorldSaveSources(sources);
                return;
            }

            if (types.includes(LOCAL_FILE_DRAG_MIME)) {
                let payload = null;
                try {
                    payload = JSON.parse(event.dataTransfer.getData(LOCAL_FILE_DRAG_MIME));
                } catch { /* foreign payload */ }
                const meta = payload?.file;
                const blob = isWorldSaveFileMeta(meta)
                    ? await this.grid.modules.get('core.files')?.api?.ensureBlob?.(null, meta)
                    : null;
                await this._importWorldSaveSources([{ meta, blob }]);
                return;
            }

            const files = getNativeFiles(event.dataTransfer)
                .filter((file) => isWorldSaveFileMeta(file));
            await this._importWorldSaveSources(
                files.map((file) => ({ meta: file, blob: file }))
            );
        });
    }

    // --- Components tab (active-space capabilities) ---
    _renderComponentsTab(root, spacesModule) {
        const layerId = spacesModule.api.getActiveLayer?.() ?? 0;
        const canModify = canModifySpaceComponents(this.grid, spacesModule);
        const editor = new ComponentEditor(this.grid, {
            target: { kind: 'space', id: String(layerId) },
            targetKind: 'space',
            readOnly: !canModify
        });
        root._componentEditor = editor;
        const content = editor.build();
        root.appendChild(this._buildSection('Space Components', content));
        if (!canModify) {
            const note = document.createElement('div');
            note.className = 'sm-restore-note locked';
            note.textContent = layerId === -1
                ? 'Plaza-wide components are read-only until GRID has a signed Plaza authority model.'
                : 'You can inspect these components, but only a space administrator can change them.';
            root.appendChild(note);
        }
    }

    async _captureWorldSavePreview() {
        const frame = this.grid.modules.get('core.scene')?.api?.captureCameraFrame?.({
            width: WORLD_SAVE_PREVIEW_WIDTH,
            height: WORLD_SAVE_PREVIEW_HEIGHT
        });
        if (!frame) return null;
        return await createWorldSavePreview(frame);
    }

    _showWorldSavePreviewMenu(save, x, y) {
        const ui = this.grid.modules.get('core.ui');
        if (!ui?.api?.showContextMenu) return;
        const items = [
            { header: `Preview for ${save.name}` },
            {
                label: 'Capture Current View',
                icon: 'grid:camera',
                action: () => void this._captureAndSetWorldSavePreview(save)
            },
            {
                label: 'Choose Image…',
                icon: 'grid:image',
                action: () => this._chooseWorldSavePreviewImage(save)
            }
        ];
        if (save.preview) {
            items.push(
                { separator: true },
                {
                    label: 'Clear Preview',
                    icon: 'grid:delete',
                    action: () => void this._clearWorldSavePreview(save)
                }
            );
        }
        ui.api.showContextMenu(Number(x) || 0, Number(y) || 0, items, { saveId: save.id });
    }

    async _captureAndSetWorldSavePreview(save) {
        try {
            const preview = await this._captureWorldSavePreview();
            if (this._destroyed) return;
            if (!preview) throw new Error('The current camera frame is unavailable');
            await this._setWorldSavePreview(save, preview);
        } catch (error) {
            console.error('[SpaceMap] Could not capture world save preview:', error);
            this._notify('Could not capture the current view');
        }
    }

    _chooseWorldSavePreviewImage(save) {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = 'image/png,image/jpeg,image/webp,image/gif,image/avif';
        input.hidden = true;
        const cleanup = () => {
            this._previewInputs?.delete?.(input);
            input.remove();
        };
        this._previewInputs?.add?.(input);
        input.addEventListener('cancel', cleanup, { once: true });
        input.addEventListener('change', async () => {
            const file = input.files?.[0] || null;
            try {
                if (!file) return;
                const preview = await createWorldSavePreviewFromFile(file);
                if (this._destroyed) return;
                await this._setWorldSavePreview(save, preview);
            } catch (error) {
                console.error('[SpaceMap] Could not use world save preview image:', error);
                this._notify(error?.message || 'Could not use that preview image');
            } finally {
                cleanup();
            }
        }, { once: true });
        document.body.appendChild(input);
        input.click();
    }

    async _setWorldSavePreview(save, preview) {
        const updated = await this.grid.modules.get('core.spaces')?.api
            ?.setWorldSavePreview?.(save.id, preview);
        if (!updated) throw new Error('The world save is no longer available');
        this._notify(`Updated preview for “${save.name}”`);
        this._refreshAll();
    }

    async _clearWorldSavePreview(save) {
        try {
            const cleared = await this.grid.modules.get('core.spaces')?.api
                ?.clearWorldSavePreview?.(save.id);
            if (!cleared) throw new Error('The world save is no longer available');
            this._notify(`Cleared preview for “${save.name}”`);
            this._refreshAll();
        } catch (error) {
            console.error('[SpaceMap] Could not clear world save preview:', error);
            this._notify('Could not clear this preview');
        }
    }

    // --- Saves tab ---
    _renderSavesTab(root, spacesModule) {
        const status = document.createElement('div');
        status.className = 'sm-visually-hidden';
        status.setAttribute('role', 'status');
        status.setAttribute('aria-live', 'polite');
        status.setAttribute('aria-atomic', 'true');
        root.appendChild(status);
        const announce = (message) => {
            status.textContent = '';
            queueMicrotask(() => {
                if (status.isConnected) status.textContent = message;
            });
        };

        const intro = document.createElement('div');
        intro.className = 'sm-save-note';
        intro.textContent = `Save every object in the world as it looks now. New saves include your current camera view; select a thumbnail to capture it again or choose an image, and right-click it to clear. Drag saves into the world or Inventory; drop ${WORLD_SAVE_FILE_EXTENSION} files here to import them. People and avatars are never included.`;
        root.appendChild(intro);

        const form = document.createElement('div');
        form.className = 'sm-save-form';

        const nameInput = document.createElement('input');
        nameInput.className = 'sm-save-input';
        nameInput.type = 'text';
        nameInput.maxLength = 80;
        nameInput.placeholder = 'Save name (optional)';
        nameInput.autocomplete = 'off';
        nameInput.value = root.dataset.saveDraft || '';
        nameInput.addEventListener('input', () => {
            root.dataset.saveDraft = nameInput.value;
        });

        const nameField = document.createElement('label');
        nameField.className = 'sm-save-name-field';
        const nameLabel = document.createElement('span');
        nameLabel.className = 'sm-visually-hidden';
        nameLabel.textContent = 'World save name';
        nameField.append(nameLabel, nameInput);

        const saveBtn = document.createElement('button');
        saveBtn.className = 'sm-btn sm-save-btn';
        saveBtn.textContent = 'Save Current World';
        saveBtn.dataset.focusKey = 'save-current';

        const saveCurrentWorld = async () => {
            if (saveBtn.disabled) return;
            saveBtn.disabled = true;
            saveBtn.textContent = 'Saving…';
            try {
                const preview = await this._captureWorldSavePreview().catch((error) => {
                    console.warn('[SpaceMap] Could not capture world save preview:', error);
                    return null;
                });
                const liveSpaces = this.grid.modules.get('core.spaces');
                const saved = await liveSpaces?.api?.createWorldSave?.(nameInput.value, preview);
                if (!saved) throw new Error('Save was not created');
                this.grid.modules.get('core.ui')?.api?.showNotification?.(`Saved “${saved.name}”`, 2200);
                delete root.dataset.saveDraft;
                this._refreshAll();
            } catch (e) {
                console.error('[SpaceMap] Could not save world:', e);
                saveBtn.disabled = false;
                saveBtn.textContent = 'Save Current World';
                this.grid.modules.get('core.ui')?.api?.showNotification?.('Could not save this world', 2500);
            }
        };
        saveBtn.onclick = saveCurrentWorld;
        nameInput.addEventListener('keydown', (event) => {
            if (event.key === 'Enter') saveCurrentWorld();
        });
        form.append(nameField, saveBtn);
        root.appendChild(form);

        const canRestore = spacesModule.api.canRestoreWorldSave?.() === true;
        const ownerNote = document.createElement('div');
        ownerNote.className = `sm-restore-note ${canRestore ? 'owner' : 'locked'}`;
        ownerNote.textContent = canRestore
            ? 'You own this space. Loading a save replaces every object here for everyone; people stay connected.'
            : 'Only the owner of the current space can load a save here. You can still create and delete your saves.';
        root.appendChild(ownerNote);

        const libraryControls = document.createElement('div');
        libraryControls.className = 'sm-save-library-controls';
        const sortSelect = document.createElement('select');
        sortSelect.className = 'sm-save-sort';
        sortSelect.setAttribute('aria-label', 'Sort worlds');
        sortSelect.innerHTML = `
            <option value="date">Date</option>
            <option value="name">Name</option>
            <option value="objects">Object count</option>
            <option value="type">Type</option>
        `;
        sortSelect.value = root.dataset.saveSort || 'date';
        const directionBtn = document.createElement('button');
        directionBtn.className = 'sm-btn sm-save-direction';
        directionBtn.type = 'button';
        directionBtn.dataset.direction = root.dataset.saveDirection || 'desc';
        const updateDirectionLabel = () => {
            const ascending = directionBtn.dataset.direction === 'asc';
            setGridIcon(directionBtn, ascending ? 'arrowUp' : 'arrowDown', { size: 16 });
            directionBtn.title = ascending ? 'Ascending' : 'Descending';
            directionBtn.setAttribute('aria-label', directionBtn.title);
        };
        updateDirectionLabel();
        const viewGroup = document.createElement('div');
        viewGroup.className = 'sm-save-view-group';
        viewGroup.setAttribute('aria-label', 'World library view');
        const requestedView = ['cards', 'compact', 'grid'].includes(root.dataset.saveView)
            ? root.dataset.saveView
            : 'cards';
        root.dataset.saveView = requestedView;
        const rerender = () => this._renderBody(root);
        sortSelect.onchange = () => {
            root.dataset.saveSort = sortSelect.value;
            rerender();
        };
        directionBtn.onclick = () => {
            root.dataset.saveDirection = directionBtn.dataset.direction === 'asc' ? 'desc' : 'asc';
            rerender();
        };
        for (const [view, iconName, title] of [
            ['cards', 'layers', 'Cards'],
            ['compact', 'list', 'Compact list'],
            ['grid', 'grid', 'Grid']
        ]) {
            const button = document.createElement('button');
            button.className = `sm-btn sm-save-view ${requestedView === view ? 'active' : ''}`;
            button.type = 'button';
            setGridIcon(button, iconName, { size: 16 });
            button.title = title;
            button.setAttribute('aria-label', `${title} view`);
            button.setAttribute('aria-pressed', requestedView === view ? 'true' : 'false');
            button.onclick = () => {
                root.dataset.saveView = view;
                rerender();
            };
            viewGroup.appendChild(button);
        }
        libraryControls.append(sortSelect, directionBtn, viewGroup);
        root.appendChild(libraryControls);

        const list = document.createElement('div');
        list.className = `sm-list sm-save-drop-target sm-save-list-scroll ${requestedView}`;
        this._installSaveListDropHandlers(list);
        const saves = spacesModule.api.listWorldEntries?.()
            || spacesModule.api.listWorldSaves?.()
            || [];
        const direction = (root.dataset.saveDirection || 'desc') === 'asc' ? 1 : -1;
        const sortMode = root.dataset.saveSort || 'date';
        const compare = (left, right) => {
            let result = 0;
            if (sortMode === 'name') {
                result = String(left.name || '').localeCompare(String(right.name || ''));
            } else if (sortMode === 'objects') {
                result = Number(left.objectCount || 0) - Number(right.objectCount || 0);
            } else if (sortMode === 'type') {
                result = String(left.kind || 'world-save').localeCompare(
                    String(right.kind || 'world-save')
                );
            } else {
                result = Number(left.createdAt || 0) - Number(right.createdAt || 0);
            }
            return (result || String(left.id).localeCompare(String(right.id))) * direction;
        };
        saves.sort(compare);

        if (!saves.length) {
            const empty = document.createElement('div');
            empty.className = 'sm-empty';
            empty.textContent = 'No world saves yet.';
            list.appendChild(empty);
        }

        for (const save of saves) {
            const isBuiltInTemplate = save.kind === 'space-template' && save.builtIn === true;
            const templateOwner = typeof save.owner === 'string' && save.owner
                ? save.owner
                : 'an extension';
            const row = document.createElement('div');
            row.className = `sm-save-item${save.protected ? ' protected' : ''}`;
            row.draggable = !save.protected;
            row.title = save.protected
                ? isBuiltInTemplate
                    ? `${save.name} is a protected built-in world template`
                    : `${save.name} is a protected module template from ${templateOwner}`
                : `Drag ${save.name} into the world or Inventory`;
            row.addEventListener('dragstart', (event) => {
                if (save.protected || !event.dataTransfer) {
                    event.preventDefault();
                    return;
                }
                event.dataTransfer.setData(WORLD_SAVE_DRAG_MIME, JSON.stringify({
                    saveId: save.id
                }));
                event.dataTransfer.effectAllowed = 'copy';
                row.classList?.add?.('sm-save-dragging');
            });
            row.addEventListener('dragend', () => row.classList?.remove?.('sm-save-dragging'));

            const previewBtn = document.createElement('button');
            previewBtn.className = `sm-save-preview${save.preview ? ' has-preview' : ''}`;
            previewBtn.type = 'button';
            previewBtn.draggable = false;
            previewBtn.disabled = save.protected;
            previewBtn.setAttribute('aria-label', save.protected
                ? isBuiltInTemplate
                    ? `Built-in template ${save.name}`
                    : `Module template ${save.name} from ${templateOwner}`
                : `${save.preview ? 'Change' : 'Add'} preview for ${save.name}`);
            previewBtn.title = save.protected
                ? isBuiltInTemplate
                    ? 'Built-in world template'
                    : `World template provided by ${templateOwner}`
                : save.preview
                ? 'Preview options (right-click to clear)'
                : 'Add a preview from your camera or an image';
            if (save.preview) {
                const previewImage = document.createElement('img');
                previewImage.className = 'sm-save-preview-image';
                previewImage.src = save.preview.dataUrl;
                previewImage.alt = '';
                previewImage.draggable = false;
                previewBtn.appendChild(previewImage);
            } else {
                const placeholder = document.createElement('span');
                placeholder.className = 'sm-save-preview-empty';
                placeholder.textContent = save.protected
                    ? isBuiltInTemplate ? 'Built in' : 'Module'
                    : 'Add preview';
                previewBtn.appendChild(placeholder);
            }
            const showPreviewMenu = (x, y) => this._showWorldSavePreviewMenu(save, x, y);
            previewBtn.onclick = () => {
                if (save.protected) return;
                const rect = previewBtn.getBoundingClientRect();
                showPreviewMenu(rect.left, rect.bottom + 4);
            };
            previewBtn.addEventListener('contextmenu', (event) => {
                if (save.protected) return;
                event.preventDefault();
                event.stopPropagation();
                showPreviewMenu(event.clientX, event.clientY);
            });

            const info = document.createElement('div');
            info.className = 'sm-save-info';
            const title = document.createElement('span');
            title.className = 'sm-save-name';
            title.textContent = save.name;
            const meta = document.createElement('span');
            meta.className = 'sm-save-meta';
            const count = save.objectCount || 0;
            const source = save.source?.layerName || 'World';
            const date = save.createdAt
                ? new Date(save.createdAt).toLocaleString()
                : 'Always available';
            meta.textContent = `${count} object${count === 1 ? '' : 's'} · ${source} · ${date}`;
            info.append(title, meta);

            const actions = document.createElement('div');
            actions.className = 'sm-layer-actions';

            const overwriteBtn = document.createElement('button');
            overwriteBtn.className = 'sm-btn sm-overwrite-save-btn';
            overwriteBtn.textContent = 'Save';
            overwriteBtn.dataset.focusKey = `save-${save.id}`;
            overwriteBtn.setAttribute('aria-label', `Overwrite ${save.name} with the current world`);
            overwriteBtn.title = 'Overwrite this save with the world as it looks now';
            overwriteBtn.onclick = async () => {
                if (overwriteBtn.disabled) return;
                overwriteBtn.disabled = true;
                overwriteBtn.textContent = 'Saving…';
                try {
                    const preview = await this._captureWorldSavePreview().catch((error) => {
                        console.warn('[SpaceMap] Could not capture world save preview:', error);
                        return undefined;
                    });
                    const liveSpaces = this.grid.modules.get('core.spaces');
                    const overwritten = await liveSpaces?.api?.overwriteWorldSave?.(
                        save.id,
                        preview || undefined
                    );
                    if (!overwritten) throw new Error('Overwrite was rejected');
                    this.grid.modules.get('core.ui')?.api?.showNotification?.(
                        `Updated “${save.name}”`, 2200
                    );
                    this._refreshAll();
                } catch (e) {
                    console.error('[SpaceMap] Could not overwrite world save:', e);
                    overwriteBtn.disabled = false;
                    overwriteBtn.textContent = 'Save';
                    this.grid.modules.get('core.ui')?.api?.showNotification?.(
                        'Could not update this save', 2500
                    );
                }
            };

            const loadBtn = document.createElement('button');
            loadBtn.className = 'sm-btn sm-load-save-btn';
            loadBtn.textContent = 'Load';
            loadBtn.dataset.focusKey = `load-${save.id}`;
            loadBtn.disabled = !canRestore;
            loadBtn.setAttribute('aria-label', `Load ${save.name}`);
            loadBtn.title = canRestore
                ? 'Replace every object in this space with this save'
                : 'Only the space owner can load a save';
            loadBtn.onclick = async () => {
                if (!loadBtn.dataset.armed) {
                    loadBtn.dataset.armed = '1';
                    loadBtn.textContent = 'Replace all?';
                    loadBtn.setAttribute('aria-label', `Confirm loading ${save.name}; replace every object`);
                    announce(`Press again to load ${save.name} and replace every object in this space.`);
                    loadBtn._armTimer = setTimeout(() => {
                        delete loadBtn.dataset.armed;
                        loadBtn.textContent = 'Load';
                        loadBtn.setAttribute('aria-label', `Load ${save.name}`);
                        loadBtn._armTimer = null;
                        announce(`Load confirmation for ${save.name} expired.`);
                    }, 3000);
                    return;
                }

                clearTimeout(loadBtn._armTimer);
                loadBtn._armTimer = null;
                delete loadBtn.dataset.armed;
                loadBtn.disabled = true;
                loadBtn.textContent = 'Loading…';
                loadBtn.setAttribute('aria-label', `Loading ${save.name}`);
                try {
                    const liveSpaces = this.grid.modules.get('core.spaces');
                    const restored = await liveSpaces?.api?.restoreWorldSave?.(save.id);
                    if (!restored) throw new Error('Restore was rejected');
                    this.grid.modules.get('core.ui')?.api?.showNotification?.(`Loaded “${save.name}”`, 2500);
                    this._refreshAll();
                } catch (e) {
                    console.error('[SpaceMap] Could not restore world:', e);
                    this.grid.modules.get('core.ui')?.api?.showNotification?.('Could not load this save', 2500);
                    this._refreshAll();
                }
            };

            const deleteBtn = document.createElement('button');
            deleteBtn.className = 'sm-btn danger';
            deleteBtn.textContent = 'Delete';
            deleteBtn.dataset.focusKey = `delete-${save.id}`;
            deleteBtn.setAttribute('aria-label', `Delete ${save.name}`);
            deleteBtn.onclick = async () => {
                if (!deleteBtn.dataset.armed) {
                    deleteBtn.dataset.armed = '1';
                    deleteBtn.textContent = 'Confirm?';
                    deleteBtn.setAttribute('aria-label', `Confirm deleting ${save.name}`);
                    announce(`Press again to move ${save.name} to Trash.`);
                    deleteBtn._armTimer = setTimeout(() => {
                        delete deleteBtn.dataset.armed;
                        deleteBtn.textContent = 'Delete';
                        deleteBtn.setAttribute('aria-label', `Delete ${save.name}`);
                        deleteBtn._armTimer = null;
                        announce(`Delete confirmation for ${save.name} expired.`);
                    }, 2500);
                    return;
                }

                clearTimeout(deleteBtn._armTimer);
                deleteBtn._armTimer = null;
                delete deleteBtn.dataset.armed;
                deleteBtn.disabled = true;
                try {
                    const liveSpaces = this.grid.modules.get('core.spaces');
                    const deleted = await liveSpaces?.api?.deleteWorldSave?.(save.id);
                    if (!deleted) throw new Error('Delete was rejected');
                } catch (e) {
                    console.error('[SpaceMap] Could not delete world save:', e);
                    this.grid.modules.get('core.ui')?.api?.showNotification?.('Could not delete this save', 2500);
                }
                this._refreshAll();
            };

            if (save.protected) actions.append(loadBtn);
            else actions.append(overwriteBtn, loadBtn, deleteBtn);
            row.append(previewBtn, info, actions);
            list.appendChild(row);
        }

        root.appendChild(this._buildSection('World Library', list));
    }

    _buildMinimapToggle() {
        const widget = this.grid.modules.get('core.ui')?.api?.getWidget?.(MINIMAP_WIDGET_ID);
        const label = document.createElement('label');
        label.className = 'sm-minimap-toggle';

        const text = document.createElement('span');
        text.className = 'sm-minimap-toggle-text';
        const title = document.createElement('span');
        title.className = 'sm-minimap-toggle-title';
        title.textContent = 'Minimap widget';
        const description = document.createElement('span');
        description.className = 'sm-minimap-toggle-description';
        description.textContent = 'Show nearby objects, files, and people while you move.';
        text.append(title, description);

        const box = document.createElement('input');
        box.type = 'checkbox';
        box.checked = widget?.visible === true;
        box.dataset.focusKey = 'toggle-minimap';
        box.setAttribute('role', 'switch');
        box.setAttribute('aria-label', 'Show minimap widget');
        box.addEventListener('change', () => {
            this.grid.modules.get('core.ui')?.api?.setWidgetVisible?.(
                MINIMAP_WIDGET_ID,
                box.checked
            );
        });

        const control = document.createElement('span');
        control.className = 'sm-toggle-control';
        control.appendChild(box);
        const track = document.createElement('span');
        track.className = 'sm-toggle-track';
        control.appendChild(track);

        label.append(text, control);
        return label;
    }

    // Swap the layer name for an inline input; Enter/blur commits, Escape cancels.
    _startRename(infoEl, layer, spacesModule) {
        const nameEl = infoEl.querySelector('.sm-layer-space');
        if (!nameEl) return;

        const input = document.createElement('input');
        input.className = 'sm-rename-input';
        input.value = layer.name;
        input.maxLength = 40;
        nameEl.replaceWith(input);
        input.focus();
        input.select();

        let done = false;
        const finish = (save) => {
            if (done) return;
            done = true;
            const newName = input.value.trim();
            if (save && newName && newName !== layer.name) {
                spacesModule.api.renameLayer(layer.id, newName);
            }
            this._refreshAll();
        };

        input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') finish(true);
            if (e.key === 'Escape') finish(false);
        });
        input.addEventListener('blur', () => finish(true));
    }

    _buildSection(title, contentEl) {
        const section = document.createElement('div');
        section.className = 'sm-section';
        const h = document.createElement('h3');
        h.textContent = title;
        section.append(h, contentEl);
        return section;
    }

    _injectStyles() {
        if (document.getElementById('space-map-styles')) return;

        const style = document.createElement('style');
        style.id = 'space-map-styles';
        style.textContent = `
            .space-map-body {
                display: flex;
                flex-direction: column;
                gap: 12px;
                font-family: 'Inter', system-ui, sans-serif;
            }

            /* Five tabs stop fitting well before the window's minimum width,
               so the strip scrolls (wheel included) instead of squeezing the
               labels down to a few letters each. */
            .sm-tabs {
                display: flex;
                gap: 4px;
                border-bottom: 1px solid rgba(255,255,255,0.1);
                padding-bottom: 6px;
                overflow-x: auto;
                scrollbar-width: thin;
                scrollbar-color: #555 transparent;
            }
            .sm-tabs::-webkit-scrollbar { height: 4px; }
            .sm-tabs::-webkit-scrollbar-track { background: transparent; }
            .sm-tabs::-webkit-scrollbar-thumb { background: #555; border-radius: 2px; }
            .sm-tab {
                /* Equal shares while they fit; never narrower than the label. */
                flex: 1 0 0;
                min-width: max-content;
                white-space: nowrap;
                background: transparent;
                border: none;
                color: rgba(255,255,255,0.55);
                font-size: 13px;
                font-weight: 600;
                padding: 5px 8px;
                border-radius: 6px;
                cursor: pointer;
            }
            .sm-tab:hover { background: rgba(255,255,255,0.08); color: #fff; }
            .sm-tab.active {
                background: rgba(99,102,241,0.25);
                color: #c7d2fe;
            }

            .sm-map-tabs {
                display: grid;
                grid-auto-flow: column;
                grid-auto-columns: minmax(max-content, 1fr);
                gap: 4px;
                padding: 3px;
                border: 1px solid rgba(255,255,255,0.1);
                border-radius: 8px;
                background: rgba(255,255,255,0.035);
                overflow-x: auto;
                scrollbar-width: thin;
                scrollbar-color: #555 transparent;
            }
            .sm-map-tabs::-webkit-scrollbar { height: 4px; }
            .sm-map-tabs::-webkit-scrollbar-track { background: transparent; }
            .sm-map-tabs::-webkit-scrollbar-thumb { background: #555; border-radius: 2px; }
            .sm-map-tab {
                white-space: nowrap;
                border: 0;
                border-radius: 6px;
                background: transparent;
                color: rgba(255,255,255,0.52);
                cursor: pointer;
                font: inherit;
                font-size: 12px;
                font-weight: 650;
                padding: 7px 10px;
            }
            .sm-map-tab:hover {
                background: rgba(255,255,255,0.07);
                color: rgba(255,255,255,0.9);
            }
            .sm-map-tab.active {
                background: rgba(99,102,241,0.22);
                color: #dbe2ff;
                box-shadow: inset 0 0 0 1px rgba(129,140,248,0.28);
            }
            .sm-map-tab:focus-visible {
                outline: 2px solid #a5b4fc;
                outline-offset: 1px;
            }

            .sm-context-info {
                padding: 8px 12px;
                font-size: 12px;
                font-weight: 500;
                border-radius: 8px;
            }
            .sm-context-info.plaza {
                background: linear-gradient(90deg, rgba(99,102,241,0.15), rgba(139,92,246,0.15));
                color: #c7d2fe;
            }
            .sm-context-info.visiting {
                background: linear-gradient(90deg, rgba(234,179,8,0.15), rgba(251,191,36,0.15));
                color: #fde68a;
            }
            .sm-context-info.personal {
                background: linear-gradient(90deg, rgba(34,197,94,0.15), rgba(74,222,128,0.15));
                color: #bbf7d0;
            }

            .sm-minimap-toggle {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 14px;
                padding: 9px 11px;
                border: 1px solid rgba(99, 102, 241, 0.22);
                border-radius: 8px;
                background: rgba(99, 102, 241, 0.08);
                cursor: pointer;
            }
            .sm-hidden-notice {
                display: flex;
                flex-wrap: wrap;
                align-items: center;
                justify-content: space-between;
                gap: 8px 14px;
                padding: 9px 11px;
                border: 1px solid rgba(251, 191, 36, 0.4);
                border-radius: 8px;
                background: rgba(251, 191, 36, 0.1);
            }
            .sm-hidden-notice .sm-minimap-toggle-text { flex: 1 1 180px; }
            .sm-hidden-notice .sm-btn { flex: 0 0 auto; }
            .sm-minimap-toggle-text {
                display: flex;
                flex-direction: column;
                min-width: 0;
                gap: 2px;
            }
            .sm-minimap-toggle-title {
                color: rgba(255,255,255,0.9);
                font-size: 13px;
                font-weight: 600;
            }
            .sm-minimap-toggle-description {
                color: rgba(255,255,255,0.48);
                font-size: 11px;
                line-height: 1.35;
            }
            .sm-toggle-control {
                position: relative;
                display: inline-flex;
                flex: 0 0 auto;
                width: 36px;
                height: 20px;
            }
            .sm-toggle-control input {
                position: absolute;
                width: 1px;
                height: 1px;
                opacity: 0;
            }
            .sm-toggle-track {
                width: 100%;
                height: 100%;
                border-radius: 999px;
                background: rgba(255,255,255,0.16);
                transition: background 120ms ease;
            }
            .sm-toggle-track::after {
                content: '';
                position: absolute;
                top: 3px;
                left: 3px;
                width: 14px;
                height: 14px;
                border-radius: 50%;
                background: rgba(255,255,255,0.78);
                transition: transform 120ms ease, background 120ms ease;
            }
            .sm-toggle-control input:checked + .sm-toggle-track {
                background: #6366f1;
            }
            .sm-toggle-control input:checked + .sm-toggle-track::after {
                background: #fff;
                transform: translateX(16px);
            }
            .sm-toggle-control input:focus-visible + .sm-toggle-track {
                outline: 2px solid #a5b4fc;
                outline-offset: 2px;
            }

            .sm-section h3 {
                font-size: 11px;
                text-transform: uppercase;
                letter-spacing: 1px;
                color: rgba(255,255,255,0.4);
                margin: 0 0 8px 0;
            }
            .sm-list {
                display: flex;
                flex-direction: column;
                gap: 6px;
            }
            .sm-layer-list,
            .sm-network-layer-list {
                /* About five rows before the list scrolls. */
                max-height: 264px;
                min-height: 0;
                overflow-y: auto;
                overscroll-behavior: contain;
            }
            .sm-layer-list.compact {
                max-height: 204px;
            }
            .sm-layer-list > .sm-layer-item,
            .sm-network-layer-list > .sm-layer-item {
                flex-shrink: 0;
            }
            .sm-layer-view-controls {
                display: flex;
                justify-content: flex-end;
                align-items: center;
                gap: 8px;
                margin-bottom: -4px;
            }
            .sm-layer-view-label {
                color: rgba(255,255,255,0.42);
                font-size: 11px;
                text-transform: uppercase;
                letter-spacing: 0.7px;
            }
            .sm-layer-hint {
                margin: -2px 0 8px;
                color: rgba(255,255,255,0.42);
                font-size: 11px;
                line-height: 1.35;
            }

            .sm-layer-item {
                display: flex;
                justify-content: space-between;
                align-items: center;
                padding: 8px 10px;
                background: rgba(255,255,255,0.03);
                border-radius: 8px;
                border: 1px solid transparent;
                transition: border-color 120ms ease, background 120ms ease, opacity 120ms ease;
            }
            .sm-layer-item.active {
                border-color: #6366f1;
                background: rgba(99, 102, 241, 0.1);
            }
            .sm-layer-item.overlay {
                border-color: rgba(34,197,94,0.55);
                background: rgba(34,197,94,0.08);
            }
            .sm-layer-item.dragging { opacity: 0.45; }
            .sm-layer-item.drag-over {
                border-color: #a5b4fc;
                background: rgba(99,102,241,0.16);
            }
            .sm-layer-item.locked { opacity: 0.6; }

            .sm-layer-info {
                display: flex;
                align-items: center;
                gap: 10px;
                min-width: 0;
            }
            .sm-layer-grip {
                color: rgba(255,255,255,0.32);
                cursor: grab;
                font-size: 16px;
                line-height: 1;
                user-select: none;
            }
            .sm-layer-item:active .sm-layer-grip { cursor: grabbing; }
            .sm-layer-num {
                width: 24px;
                height: 24px;
                display: flex;
                align-items: center;
                justify-content: center;
                background: rgba(255,255,255,0.1);
                border-radius: 6px;
                font-weight: 600;
                font-size: 12px;
                flex-shrink: 0;
            }
            .sm-layer-enter {
                position: relative;
                padding: 0;
                border: 0;
                color: inherit;
                font-family: inherit;
                cursor: pointer;
            }
            .sm-layer-enter-number,
            .sm-layer-enter-icon {
                position: absolute;
                inset: 0;
                display: flex;
                align-items: center;
                justify-content: center;
                transition: opacity 120ms ease, transform 120ms ease;
            }
            .sm-layer-enter-icon {
                opacity: 0;
                transform: translateX(-2px);
            }
            .sm-layer-item:hover .sm-layer-enter,
            .sm-layer-enter:focus-visible {
                background: rgba(99,102,241,0.35);
                color: #e0e7ff;
            }
            .sm-layer-item:hover .sm-layer-enter-number,
            .sm-layer-enter:focus-visible .sm-layer-enter-number {
                opacity: 0;
            }
            .sm-layer-item:hover .sm-layer-enter-icon,
            .sm-layer-enter:focus-visible .sm-layer-enter-icon {
                opacity: 1;
                transform: translateX(0);
            }
            .sm-layer-enter:focus-visible {
                outline: 2px solid #a5b4fc;
                outline-offset: 2px;
            }
            .sm-layer-space {
                color: rgba(255,255,255,0.85);
                font-size: 13px;
                overflow: hidden;
                text-overflow: ellipsis;
                white-space: nowrap;
            }
            .sm-layer-sub {
                color: rgba(255,255,255,0.35);
                font-size: 11px;
                margin-left: 8px;
            }
            .sm-rename-input {
                background: rgba(255,255,255,0.06);
                border: 1px solid rgba(99,102,241,0.5);
                border-radius: 6px;
                color: #fff;
                font-size: 13px;
                font-family: inherit;
                padding: 3px 8px;
                min-width: 0;
                width: 150px;
            }
            .sm-rename-input:focus { outline: none; }

            .sm-layer-actions {
                display: flex;
                gap: 6px;
                align-items: center;
                flex-shrink: 0;
            }
            .sm-active-badge {
                background: #6366f1;
                padding: 3px 10px;
                border-radius: 20px;
                font-size: 10px;
                font-weight: 600;
            }
            .sm-running-badge {
                background: rgba(34,197,94,0.18);
                border: 1px solid rgba(34,197,94,0.32);
                color: #bbf7d0;
                padding: 3px 9px;
                border-radius: 20px;
                font-size: 10px;
                font-weight: 600;
            }
            .sm-overlay-btn.active {
                color: #bbf7d0;
                border-color: rgba(34,197,94,0.48);
                background: rgba(34,197,94,0.18);
            }
            .sm-layer-list.compact .sm-layer-item {
                padding-block: 5px;
            }
            .sm-layer-list.compact .sm-layer-sub,
            .sm-layer-list.compact .sm-layer-grip {
                display: none;
            }
            .sm-layer-list.compact .sm-btn {
                padding: 4px 7px;
                font-size: 11px;
            }
            .sm-layer-list.grid {
                display: grid;
                grid-template-columns: repeat(2, minmax(0, 1fr));
                align-items: stretch;
            }
            .sm-layer-list.grid .sm-layer-item {
                min-width: 0;
                flex-direction: column;
                align-items: stretch;
                justify-content: space-between;
                gap: 10px;
            }
            .sm-layer-list.grid .sm-layer-actions {
                flex-wrap: wrap;
                justify-content: flex-end;
            }
            .sm-layer-list.grid .sm-layer-sub {
                display: block;
                margin: 2px 0 0;
            }
            .sm-network-map-header {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 10px;
            }
            .sm-network-map-summary {
                color: rgba(255,255,255,0.52);
                font-size: 11px;
                line-height: 1.4;
            }
            .sm-network-layer-item .sm-layer-space {
                display: flex;
                flex-direction: column;
                min-width: 0;
            }
            .sm-network-layer-item .sm-layer-sub {
                display: block;
                margin: 2px 0 0;
            }
            .sm-locked-badge {
                background: rgba(255,255,255,0.05);
                padding: 3px 10px;
                border-radius: 20px;
                font-size: 10px;
                font-weight: 600;
                color: rgba(255,255,255,0.4);
            }

            .sm-space-item {
                display: flex;
                justify-content: space-between;
                align-items: center;
                gap: 8px;
                padding: 8px 10px;
                background: rgba(255,255,255,0.03);
                border-radius: 8px;
            }
            .sm-space-name { font-weight: 500; font-size: 13px; }

            .sm-btn, .sm-load-select {
                background: rgba(255,255,255,0.1);
                border: 1px solid rgba(255,255,255,0.15);
                color: #fff;
                padding: 4px 10px;
                border-radius: 6px;
                cursor: pointer;
                font-size: 12px;
                font-weight: 500;
            }
            .sm-btn:hover { background: rgba(255,255,255,0.2); }
            .sm-btn:disabled {
                opacity: 0.42;
                cursor: not-allowed;
            }
            .sm-btn:disabled:hover { background: rgba(255,255,255,0.1); }
            .sm-btn.danger {
                background: rgba(220,50,50,0.2);
                border-color: rgba(220,50,50,0.3);
            }
            .sm-btn.danger:hover { background: rgba(220,50,50,0.4); }
            .sm-load-select { min-width: 130px; }

            .sm-nav-section { display: flex; gap: 8px; }
            .sm-plaza-btn, .sm-home-btn, .sm-spawn-btn, .sm-add-btn {
                flex: 1;
                padding: 8px 12px;
                font-size: 13px;
                font-weight: 600;
            }
            .sm-plaza-btn {
                background: linear-gradient(135deg, rgba(99,102,241,0.3), rgba(139,92,246,0.3));
                border-color: rgba(99,102,241,0.5);
            }
            .sm-plaza-btn:hover {
                background: linear-gradient(135deg, rgba(99,102,241,0.5), rgba(139,92,246,0.5));
            }
            .sm-home-btn {
                background: rgba(34,197,94,0.2);
                border-color: rgba(34,197,94,0.4);
            }
            .sm-home-btn:hover { background: rgba(34,197,94,0.35); }
            .sm-spawn-btn {
                background: rgba(14,165,233,0.2);
                border-color: rgba(56,189,248,0.4);
            }
            .sm-spawn-btn:hover:not(:disabled) { background: rgba(14,165,233,0.35); }
            .sm-add-btn {
                background: rgba(99,102,241,0.2);
                border-color: rgba(99,102,241,0.4);
                margin-top: 2px;
            }
            .sm-add-btn:hover { background: rgba(99,102,241,0.35); }

            .sm-access-field, .sm-access-add {
                display: flex;
                flex-direction: column;
                gap: 7px;
            }
            .sm-access-label {
                color: rgba(255,255,255,0.55);
                font-size: 11px;
                font-weight: 600;
            }
            .sm-access-select, .sm-access-input, .sm-access-role {
                min-width: 0;
                background: rgba(255,255,255,0.06);
                border: 1px solid rgba(255,255,255,0.15);
                border-radius: 6px;
                color: #fff;
                font: inherit;
                font-size: 12px;
                padding: 7px 9px;
            }
            .sm-access-select, .sm-access-role {
                color-scheme: dark;
            }
            .sm-access-select option, .sm-access-role option {
                background-color: #202230;
                color: #fff;
            }
            .sm-access-select:focus, .sm-access-input:focus, .sm-access-role:focus {
                outline: none;
                border-color: rgba(99,102,241,0.75);
            }
            .sm-access-input::placeholder { color: rgba(255,255,255,0.34); }
            .sm-visibility-list {
                display: grid;
                grid-template-columns: repeat(3, minmax(0, 1fr));
                gap: 6px;
            }
            .sm-visibility-option {
                display: flex;
                flex-direction: column;
                gap: 4px;
                min-width: 0;
                padding: 9px;
                border: 1px solid rgba(255,255,255,0.1);
                border-radius: 8px;
                background: rgba(255,255,255,0.03);
                color: #fff;
                text-align: left;
                cursor: pointer;
            }
            .sm-visibility-option:hover:not(:disabled) {
                background: rgba(255,255,255,0.07);
            }
            .sm-visibility-option.active {
                border-color: rgba(99,102,241,0.75);
                background: rgba(99,102,241,0.15);
            }
            .sm-visibility-option:disabled { opacity: 0.5; cursor: not-allowed; }
            .sm-visibility-title { font-size: 12px; font-weight: 650; }
            .sm-visibility-description {
                color: rgba(255,255,255,0.48);
                font-size: 10px;
                line-height: 1.35;
            }
            .sm-access-people {
                display: flex;
                flex-direction: column;
                gap: 6px;
            }
            .sm-access-person {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 10px;
                padding: 8px 10px;
                border: 1px solid transparent;
                border-radius: 8px;
                background: rgba(255,255,255,0.03);
            }
            .sm-access-person.blocked {
                border-color: rgba(248,113,113,0.2);
                background: rgba(248,113,113,0.06);
            }
            .sm-access-person-info {
                display: flex;
                flex-direction: column;
                min-width: 0;
                gap: 2px;
            }
            .sm-access-person-name {
                color: rgba(255,255,255,0.9);
                font-size: 12px;
                font-weight: 600;
            }
            .sm-access-person-key {
                max-width: 150px;
                overflow: hidden;
                color: rgba(255,255,255,0.34);
                font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
                font-size: 9px;
                text-overflow: ellipsis;
                white-space: nowrap;
            }
            .sm-access-person-actions {
                display: flex;
                align-items: center;
                gap: 6px;
                flex: 0 0 auto;
            }
            .sm-access-role { padding: 4px 6px; }
            .sm-access-add { padding-bottom: 2px; }
            .sm-access-grant-row { display: flex; gap: 7px; }
            .sm-access-grant-row .sm-access-role { flex: 1; }
            .sm-access-grant { flex: 1; }
            .sm-access-note {
                color: rgba(255,255,255,0.5);
                font-size: 11px;
                line-height: 1.45;
                padding: 9px 10px;
                border: 1px dashed rgba(255,255,255,0.1);
                border-radius: 8px;
            }

            .sm-save-note, .sm-restore-note {
                color: rgba(255,255,255,0.6);
                font-size: 12px;
                line-height: 1.45;
            }
            .sm-save-form {
                display: flex;
                gap: 8px;
            }
            .sm-save-name-field {
                display: flex;
                min-width: 0;
                flex: 1;
            }
            .sm-save-input {
                min-width: 0;
                flex: 1;
                background: rgba(255,255,255,0.06);
                border: 1px solid rgba(255,255,255,0.15);
                border-radius: 6px;
                color: #fff;
                font: inherit;
                font-size: 12px;
                padding: 7px 9px;
            }
            .sm-save-input:focus {
                outline: none;
                border-color: rgba(99,102,241,0.75);
            }
            .sm-visually-hidden {
                position: absolute;
                width: 1px;
                height: 1px;
                padding: 0;
                margin: -1px;
                overflow: hidden;
                clip: rect(0, 0, 0, 0);
                white-space: nowrap;
                border: 0;
            }
            .sm-save-btn {
                background: rgba(99,102,241,0.25);
                border-color: rgba(99,102,241,0.45);
                white-space: nowrap;
            }
            .sm-save-library-controls {
                display: flex;
                align-items: center;
                gap: 6px;
            }
            .sm-save-sort {
                flex: 1;
                min-width: 0;
                padding: 5px 8px;
                border: 1px solid rgba(255,255,255,0.15);
                border-radius: 6px;
                background: rgba(255,255,255,0.08);
                color: #fff;
                font: inherit;
                font-size: 12px;
            }
            .sm-save-view-group { display: flex; gap: 3px; }
            .sm-save-view.active {
                border-color: rgba(129,140,248,0.8);
                background: rgba(99,102,241,0.3);
            }
            .sm-save-list-scroll {
                max-height: 420px;
                min-height: 0;
                overflow-y: auto;
                overscroll-behavior: contain;
                padding-right: 3px;
            }
            .sm-save-list-scroll.compact .sm-save-preview { display: none; }
            .sm-save-list-scroll.compact .sm-save-item { padding-block: 6px; }
            .sm-save-list-scroll.grid {
                display: grid;
                grid-template-columns: repeat(2, minmax(0, 1fr));
                align-items: stretch;
            }
            .sm-save-list-scroll.grid .sm-save-item {
                flex-direction: column;
                align-items: stretch;
            }
            .sm-save-list-scroll.grid .sm-save-preview {
                width: 100%;
                height: auto;
                aspect-ratio: 16 / 9;
            }
            .sm-save-list-scroll.grid .sm-layer-actions {
                flex-wrap: wrap;
            }
            .sm-restore-note {
                padding: 8px 10px;
                border-radius: 7px;
            }
            .sm-restore-note.owner {
                color: #fde68a;
                background: rgba(234,179,8,0.11);
                border: 1px solid rgba(234,179,8,0.22);
            }
            .sm-restore-note.locked {
                background: rgba(255,255,255,0.035);
                border: 1px solid rgba(255,255,255,0.08);
            }
            .sm-save-item {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 10px;
                padding: 9px 10px;
                background: rgba(255,255,255,0.03);
                border-radius: 8px;
                cursor: grab;
            }
            .sm-save-item:active { cursor: grabbing; }
            .sm-save-item.sm-save-dragging { opacity: 0.55; }
            .sm-save-item.protected {
                cursor: default;
                border: 1px solid rgba(129,140,248,0.18);
                background: rgba(99,102,241,0.07);
            }
            .sm-save-preview {
                position: relative;
                display: flex;
                align-items: center;
                justify-content: center;
                flex: 0 0 96px;
                width: 96px;
                height: 54px;
                padding: 0;
                overflow: hidden;
                border: 1px solid rgba(255,255,255,0.13);
                border-radius: 7px;
                background: linear-gradient(145deg, rgba(99,102,241,0.13), rgba(255,255,255,0.035));
                color: rgba(255,255,255,0.48);
                cursor: pointer;
            }
            .sm-save-preview:hover,
            .sm-save-preview:focus-visible {
                border-color: rgba(129,140,248,0.75);
                outline: none;
            }
            .sm-save-preview-image {
                display: block;
                width: 100%;
                height: 100%;
                object-fit: cover;
            }
            .sm-save-preview-empty {
                max-width: 70px;
                font-size: 9px;
                font-weight: 650;
                line-height: 1.25;
                text-align: center;
                text-transform: uppercase;
                letter-spacing: 0.45px;
            }
            .sm-save-drop-target.sm-save-drop-hover,
            .sm-save-drop-target.grid-entity-drop-hover {
                outline: 2px dashed #818cf8;
                outline-offset: 3px;
                border-radius: 8px;
                background: rgba(99,102,241,0.08);
            }
            .sm-save-info {
                display: flex;
                flex-direction: column;
                flex: 1;
                min-width: 0;
                gap: 3px;
            }
            .sm-save-name {
                color: rgba(255,255,255,0.9);
                font-size: 13px;
                font-weight: 600;
                overflow: hidden;
                text-overflow: ellipsis;
                white-space: nowrap;
            }
            .sm-save-meta {
                color: rgba(255,255,255,0.38);
                font-size: 10px;
                overflow: hidden;
                text-overflow: ellipsis;
                white-space: nowrap;
            }
            .sm-empty {
                color: rgba(255,255,255,0.38);
                font-size: 12px;
                text-align: center;
                padding: 18px 8px;
                border: 1px dashed rgba(255,255,255,0.1);
                border-radius: 8px;
            }

            .sm-error {
                color: #ff6b6b;
                text-align: center;
                padding: 20px;
            }
        `;
        document.head.appendChild(style);
    }
}
