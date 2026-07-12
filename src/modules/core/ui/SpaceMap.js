/**
 * SpaceMap - a window (M key) for navigating spaces and managing layers.
 *
 * Two tabs:
 *  - Map: current context, Plaza/home navigation, switching between layers,
 *    and loading space definitions into a layer.
 *  - Layers: layer management — add new layers, delete existing ones.
 *
 * Registered as window kind 'space-map' so a placed-in-world copy can be
 * rebuilt after reload or adopted by peers.
 */
export class SpaceMap {
    constructor(grid, windowManager) {
        this.grid = grid;
        this.windowManager = windowManager;
    }

    init() {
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
        this.grid.modules.on('layer:changed', refresh);
        this.grid.modules.on('layer:created', refresh);
        this.grid.modules.on('layer:deleted', refresh);
        this.grid.modules.on('layer:renamed', refresh);
        this.grid.modules.on('context:changed', refresh);
        this.grid.modules.on('space:loaded', refresh);
    }

    destroy() {
        const input = this.grid.modules.get('core.input');
        if (input?.api && this._toggleHandler) {
            input.api.off('toggleSpaceMap', this._toggleHandler);
            this._toggleHandler = null;
        }
        document.getElementById('space-map-styles')?.remove();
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

    _refreshAll() {
        for (const body of document.querySelectorAll('.space-map-body')) {
            this._renderBody(body);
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
            width: 420
        };
    }

    _renderBody(root) {
        const spacesModule = this.grid.modules.get('core.spaces');
        if (!spacesModule?.api) {
            root.innerHTML = '<div class="sm-error">Spaces module not found</div>';
            return;
        }

        root.innerHTML = '';

        // Tab bar
        const tabs = document.createElement('div');
        tabs.className = 'sm-tabs';
        for (const [id, label] of [['map', 'Map'], ['layers', 'Layers']]) {
            const btn = document.createElement('button');
            btn.className = `sm-tab ${root.dataset.tab === id ? 'active' : ''}`;
            btn.textContent = label;
            btn.onclick = () => {
                root.dataset.tab = id;
                this._renderBody(root);
            };
            tabs.appendChild(btn);
        }
        root.appendChild(tabs);

        // Context banner (shared by both tabs)
        root.appendChild(this._buildContextBanner(spacesModule));

        if (root.dataset.tab === 'layers') {
            this._renderLayersTab(root, spacesModule);
        } else {
            this._renderMapTab(root, spacesModule);
        }
    }

    _buildContextBanner(spacesModule) {
        const context = spacesModule.api.getContext?.() || { type: 'personal' };
        const banner = document.createElement('div');

        if (context.type === 'plaza') {
            banner.className = 'sm-context-info plaza';
            banner.textContent = '📍 Public Plaza';
        } else if (context.type === 'visiting' && context.owner) {
            const presence = this.grid.modules.get('core.presence');
            const ownerName = presence?.api?.getPresence?.(context.owner)?.name
                || context.owner.slice(0, 8) + '...';
            banner.className = 'sm-context-info visiting';
            banner.textContent = `👤 Visiting ${ownerName}'s Layer ${context.targetLayer}`;
        } else {
            const activeLayer = spacesModule.api.getActiveLayer();
            const layerInfo = spacesModule.api.getLayerInfo?.(activeLayer);
            banner.className = 'sm-context-info personal';
            banner.textContent = `🏠 ${layerInfo?.name || `Layer ${activeLayer}`}`;
        }
        return banner;
    }

    // --- Map tab ---
    _renderMapTab(root, spacesModule) {
        const context = spacesModule.api.getContext?.() || { type: 'personal' };
        const inPlaza = context.type === 'plaza';

        // Navigation
        const nav = document.createElement('div');
        nav.className = 'sm-nav-section';
        if (!inPlaza) {
            const plazaBtn = document.createElement('button');
            plazaBtn.className = 'sm-btn sm-plaza-btn';
            plazaBtn.textContent = '🌐 Go to Plaza';
            plazaBtn.onclick = async () => {
                await spacesModule.manager.loadPlaza();
                this._refreshAll();
            };
            nav.appendChild(plazaBtn);
        }
        if (context.type !== 'personal') {
            const homeBtn = document.createElement('button');
            homeBtn.className = 'sm-btn sm-home-btn';
            homeBtn.textContent = '🏠 Go to My Layer';
            homeBtn.onclick = async () => {
                await spacesModule.manager.loadPersonalLayer(0);
                this._refreshAll();
            };
            nav.appendChild(homeBtn);
        }
        if (nav.children.length) root.appendChild(nav);

        // Visiting someone: their layers with permission info
        if (context.type === 'visiting' && context.owner) {
            root.appendChild(this._buildSection('Layers', this._buildVisitingLayerList(spacesModule, context)));
            return;
        }

        // Own layers: switch / clear
        const layerList = document.createElement('div');
        layerList.className = 'sm-list';
        const layers = spacesModule.api.listLayers?.() || [];

        for (const layer of layers) {
            const row = document.createElement('div');
            row.className = `sm-layer-item ${layer.active && !inPlaza ? 'active' : ''}`;

            const info = document.createElement('div');
            info.className = 'sm-layer-info';
            info.innerHTML = `
                <span class="sm-layer-num">${layer.id}</span>
                <span class="sm-layer-space">${layer.name}${layer.spaceId ? ` · ${layer.spaceId}` : ''}</span>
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
            }

            if (layer.loaded && layer.spaceId) {
                const clearBtn = document.createElement('button');
                clearBtn.className = 'sm-btn danger';
                clearBtn.textContent = 'Clear';
                clearBtn.onclick = async () => {
                    await spacesModule.api.unloadLayer(layer.id);
                    this._refreshAll();
                };
                actions.appendChild(clearBtn);
            }

            row.append(info, actions);
            layerList.appendChild(row);
        }
        root.appendChild(this._buildSection('Layers', layerList));

        // Available spaces -> load into a layer
        const spaceList = document.createElement('div');
        spaceList.className = 'sm-list';
        for (const spaceId of spacesModule.api.getSpaces() || []) {
            const row = document.createElement('div');
            row.className = 'sm-space-item';

            const name = document.createElement('span');
            name.className = 'sm-space-name';
            name.textContent = spaceId;

            const select = document.createElement('select');
            select.className = 'sm-load-select';
            select.innerHTML = `<option value="">Load to layer...</option>`
                + layers.map(l => `<option value="${l.id}">${l.name}</option>`).join('');
            select.onchange = async () => {
                const layerId = parseInt(select.value);
                if (Number.isNaN(layerId)) return;
                await spacesModule.api.load(spaceId, layerId);
                this._refreshAll();
            };

            row.append(name, select);
            spaceList.appendChild(row);
        }
        root.appendChild(this._buildSection('Available Spaces', spaceList));
    }

    _buildVisitingLayerList(spacesModule, context) {
        const list = document.createElement('div');
        list.className = 'sm-list';

        const permissions = this.grid.modules.get('core.permissions');
        const users = this.grid.modules.get('core.users');
        const currentUser = users?.api?.getCurrentUser?.();
        const levelNames = ['🔒 No Access', '👁️ Viewer', '✏️ Editor', '⚙️ Admin', '👑 Owner'];

        // A visitor can't enumerate the owner's layers; probe the first few.
        for (let i = 0; i < 5; i++) {
            const isActive = i === context.targetLayer;
            const hasPermission = permissions?.api?.canVisitLayer?.(context.owner, i) || false;
            const level = permissions?.api?.getLevel?.(currentUser?.publicKey, i, { ownerPublicKey: context.owner }) || 0;

            const row = document.createElement('div');
            row.className = `sm-layer-item ${isActive ? 'active' : ''} ${!hasPermission ? 'locked' : ''}`;

            const info = document.createElement('div');
            info.className = 'sm-layer-info';
            info.innerHTML = `
                <span class="sm-layer-num">${i}</span>
                <span class="sm-layer-space">${levelNames[level] || levelNames[0]}</span>
            `;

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
                actions.innerHTML = '<span class="sm-locked-badge">🔒 Locked</span>';
            }

            row.append(info, actions);
            list.appendChild(row);
        }
        return list;
    }

    // --- Layers tab (management) ---
    _renderLayersTab(root, spacesModule) {
        const list = document.createElement('div');
        list.className = 'sm-list';
        const layers = spacesModule.api.listLayers?.() || [];

        for (const layer of layers) {
            const row = document.createElement('div');
            row.className = `sm-layer-item ${layer.active ? 'active' : ''}`;

            const info = document.createElement('div');
            info.className = 'sm-layer-info';
            info.innerHTML = `
                <span class="sm-layer-num">${layer.id}</span>
                <span class="sm-layer-space">${layer.name}<span class="sm-layer-sub">${layer.spaceId || 'Empty'}</span></span>
            `;

            const actions = document.createElement('div');
            actions.className = 'sm-layer-actions';

            // Home (layer 0) keeps its name; everything else is renamable
            if (layer.id !== 0) {
                const renameBtn = document.createElement('button');
                renameBtn.className = 'sm-btn';
                renameBtn.textContent = '✏️';
                renameBtn.title = 'Rename layer';
                renameBtn.onclick = () => this._startRename(info, layer, spacesModule);
                actions.appendChild(renameBtn);
            }

            if (layer.active) {
                const badge = document.createElement('span');
                badge.className = 'sm-active-badge';
                badge.textContent = 'Active';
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
                    const ok = await spacesModule.api.deleteLayer(layer.id);
                    if (!ok) {
                        this.grid.modules.get('core.ui')?.api?.showNotification?.('Could not delete layer', 2500);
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
        list.appendChild(addBtn);

        root.appendChild(this._buildSection('Manage Layers', list));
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

            .sm-tabs {
                display: flex;
                gap: 4px;
                border-bottom: 1px solid rgba(255,255,255,0.1);
                padding-bottom: 6px;
            }
            .sm-tab {
                background: transparent;
                border: none;
                color: rgba(255,255,255,0.55);
                font-size: 13px;
                font-weight: 600;
                padding: 5px 12px;
                border-radius: 6px;
                cursor: pointer;
            }
            .sm-tab:hover { background: rgba(255,255,255,0.08); color: #fff; }
            .sm-tab.active {
                background: rgba(99,102,241,0.25);
                color: #c7d2fe;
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

            .sm-layer-item {
                display: flex;
                justify-content: space-between;
                align-items: center;
                padding: 8px 10px;
                background: rgba(255,255,255,0.03);
                border-radius: 8px;
                border: 1px solid transparent;
            }
            .sm-layer-item.active {
                border-color: #6366f1;
                background: rgba(99, 102, 241, 0.1);
            }
            .sm-layer-item.locked { opacity: 0.6; }

            .sm-layer-info {
                display: flex;
                align-items: center;
                gap: 10px;
                min-width: 0;
            }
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
            .sm-btn.danger {
                background: rgba(220,50,50,0.2);
                border-color: rgba(220,50,50,0.3);
            }
            .sm-btn.danger:hover { background: rgba(220,50,50,0.4); }
            .sm-load-select { min-width: 130px; }

            .sm-nav-section { display: flex; gap: 8px; }
            .sm-plaza-btn, .sm-home-btn, .sm-add-btn {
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
            .sm-add-btn {
                background: rgba(99,102,241,0.2);
                border-color: rgba(99,102,241,0.4);
                margin-top: 2px;
            }
            .sm-add-btn:hover { background: rgba(99,102,241,0.35); }

            .sm-error {
                color: #ff6b6b;
                text-align: center;
                padding: 20px;
            }
        `;
        document.head.appendChild(style);
    }
}
