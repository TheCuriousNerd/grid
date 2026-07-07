export class SpaceMap {
    constructor(grid) {
        this.grid = grid;
        this.visible = false;
        this.container = null;
    }

    init() {
        this.setupInput();
        this.createInterface();
        this.injectStyles();
    }

    setupInput() {
        const input = this.grid.modules.get('core.input');
        if (input && input.api) {
            input.api.bind('KeyM', 'toggleSpaceMap');
            input.api.on('toggleSpaceMap', () => this.toggle());
            console.log('SpaceMap keybound to M');
        }
    }

    toggle() {
        this.visible = !this.visible;
        if (this.container) {
            if (this.visible) {
                this.container.classList.add('visible');
                this.render();
            } else {
                this.container.classList.remove('visible');
            }
        }
    }

    createInterface() {
        this.container = document.createElement('div');
        this.container.id = 'space-map';
        this.container.className = 'space-map-overlay';
        document.body.appendChild(this.container);
    }

    render() {
        const spacesModule = this.grid.modules.get('core.spaces');
        if (!spacesModule || !spacesModule.api) {
            this.container.innerHTML = '<div class="sm-error">Spaces module not found</div>';
            return;
        }

        const layers = spacesModule.api.getLayers();
        const activeLayer = spacesModule.api.getActiveLayer();
        const allSpaces = spacesModule.api.getSpaces();
        const context = spacesModule.api.getContext ? spacesModule.api.getContext() : { type: 'personal' };

        // Check if we're in Plaza
        const inPlaza = context.type === 'plaza';

        // Build context info
        let contextInfo = '';
        if (context.type === 'plaza') {
            contextInfo = '<div class="sm-context-info plaza">📍 Public Plaza</div>';
        } else if (context.type === 'visiting' && context.owner) {
            const users = this.grid.modules.get('core.users');
            const presence = this.grid.modules.get('core.presence');
            const ownerPresence = presence?.api?.getPresence?.(context.owner);
            const ownerName = ownerPresence?.name || context.owner.slice(0, 8) + '...';
            contextInfo = `<div class="sm-context-info visiting">👤 Visiting ${ownerName}'s Layer ${context.targetLayer}</div>`;
        } else {
            const layerInfo = spacesModule.api.getLayerInfo?.(activeLayer);
            const layerName = layerInfo?.name || `Layer ${activeLayer}`;
            contextInfo = `<div class="sm-context-info personal">🏠 ${layerName}</div>`;
        }

        this.container.innerHTML = `
            <div class="sm-panel">
                <div class="sm-header">
                    <h2>Space Map</h2>
                    <div class="sm-header-actions">
                        ${context.type === 'visiting' ? '<button class="sm-refresh-btn" id="sm-refresh">🔄</button>' : ''}
                        <div class="sm-hint">M</div>
                    </div>
                </div>
                ${contextInfo}
                <div class="sm-content">
                    <div class="sm-nav-section" id="sm-nav-buttons"></div>
                    <div class="sm-section">
                        <h3>Layers</h3>
                        <div class="sm-layers" id="layer-list"></div>
                    </div>
                    <div class="sm-section">
                        <h3>Available Spaces</h3>
                        <div class="sm-spaces" id="space-list"></div>
                    </div>
                </div>
            </div>
        `;

        // Add navigation buttons
        const navSection = this.container.querySelector('#sm-nav-buttons');

        // Plaza button
        if (!inPlaza) {
            const plazaBtn = document.createElement('button');
            plazaBtn.className = 'sm-btn sm-plaza-btn';
            plazaBtn.innerHTML = '🌐 Go to Plaza';
            plazaBtn.onclick = async () => {
                await spacesModule.manager.loadPlaza();
                this.render();
            };
            navSection.appendChild(plazaBtn);
        } else {
            const homeBtn = document.createElement('button');
            homeBtn.className = 'sm-btn sm-home-btn';
            homeBtn.innerHTML = '🏠 Go to My Layer';
            homeBtn.onclick = async () => {
                await spacesModule.manager.loadPersonalLayer(0);
                this.render();
            };
            navSection.appendChild(homeBtn);
        }

        // Render layers
        const layerList = this.container.querySelector('#layer-list');
        const permissions = this.grid.modules.get('core.permissions');
        const users = this.grid.modules.get('core.users');
        const currentUser = users?.api?.getCurrentUser?.();

        // If visiting someone, show their layers with permission info
        if (context.type === 'visiting' && context.owner) {
            for (let i = 0; i < 5; i++) {
                const isActive = i === context.targetLayer;

                // Check if we have permission to access this layer
                const hasPermission = permissions?.api?.canVisitLayer?.(context.owner, i) || false;
                const permissionLevel = permissions?.api?.getLevel?.(currentUser?.publicKey, i, { ownerPublicKey: context.owner }) || 0;
                const levelNames = ['🔒 No Access', '👁️ Viewer', '✏️ Editor', '⚙️ Admin', '👑 Owner'];
                const permissionLabel = levelNames[permissionLevel] || '🔒 No Access';

                const layerEl = document.createElement('div');
                layerEl.className = `sm-layer-item ${isActive ? 'active' : ''} ${!hasPermission ? 'locked' : ''}`;
                layerEl.innerHTML = `
                    <div class="sm-layer-info">
                        <span class="sm-layer-num">${i}</span>
                        <span class="sm-layer-space">${permissionLabel}</span>
                    </div>
                    <div class="sm-layer-actions">
                        ${!isActive && hasPermission ? `<button class="sm-btn sm-switch sm-visit" data-layer="${i}">Visit</button>` : ''}
                        ${isActive ? '<span class="sm-active-badge">Viewing</span>' : ''}
                        ${!isActive && !hasPermission ? '<span class="sm-locked-badge">🔒 Locked</span>' : ''}
                    </div>
                `;
                layerList.appendChild(layerEl);
            }
        } else {
            // Personal layers - existing logic
            for (let i = 0; i < 5; i++) {
                const spaceId = layers.get(i);
                const isActive = i === activeLayer;

                const layerEl = document.createElement('div');
                layerEl.className = `sm-layer-item ${isActive ? 'active' : ''}`;
                layerEl.innerHTML = `
                    <div class="sm-layer-info">
                        <span class="sm-layer-num">${i}</span>
                        <span class="sm-layer-space">${spaceId || 'Empty'}</span>
                    </div>
                    <div class="sm-layer-actions">
                        ${!isActive ? `<button class="sm-btn sm-switch" data-layer="${i}">Switch</button>` : '<span class="sm-active-badge">Active</span>'}
                        ${spaceId ? `<button class="sm-btn sm-clear danger" data-layer="${i}">Clear</button>` : ''}
                    </div>
                `;
                layerList.appendChild(layerEl);
            }
        }

        // Render available spaces
        const spaceList = this.container.querySelector('#space-list');
        allSpaces.forEach(spaceId => {
            const spaceEl = document.createElement('div');
            spaceEl.className = 'sm-space-item';
            spaceEl.innerHTML = `
                <span class="sm-space-name">${spaceId}</span>
                <select class="sm-load-select" data-space="${spaceId}">
                    <option value="">Load to layer...</option>
                    ${[0, 1, 2, 3, 4].map(l => `<option value="${l}">Layer ${l}</option>`).join('')}
                </select>
            `;
            spaceList.appendChild(spaceEl);
        });

        // Refresh button (when visiting)
        const refreshBtn = this.container.querySelector('#sm-refresh');
        if (refreshBtn) {
            refreshBtn.onclick = async () => {
                console.log('[SpaceMap] Requesting permission update from owner');
                // Request updated permissions from the owner
                const network = this.grid.modules.get('core.network');
                if (network && context.owner) {
                    network.api.requestPermissions?.(context.owner);
                }
                const ui = this.grid.modules.get('core.ui');
                ui?.api?.showNotification?.('Requesting permission update...', 2000);
                // Re-render after a short delay to allow network response
                setTimeout(() => this.render(), 500);
            };
        }

        // Event listeners
        this.container.querySelectorAll('.sm-switch').forEach(btn => {
            btn.onclick = async () => {
                const layer = parseInt(btn.dataset.layer);

                // Check if this is a visit button (visiting someone else's layer)
                if (btn.classList.contains('sm-visit')) {
                    if (context.type === 'visiting' && context.owner) {
                        await spacesModule.api.enterUserLayer(context.owner, layer);
                        this.render();
                    }
                } else {
                    // Regular layer switch for own layers
                    spacesModule.api.switchLayer(layer);
                    this.render();
                }
            };
        });

        this.container.querySelectorAll('.sm-clear').forEach(btn => {
            btn.onclick = async () => {
                const layer = parseInt(btn.dataset.layer);
                await spacesModule.api.unloadLayer(layer);
                this.render();
            };
        });

        this.container.querySelectorAll('.sm-load-select').forEach(select => {
            select.onchange = async () => {
                const spaceId = select.dataset.space;
                const layer = parseInt(select.value);
                if (!isNaN(layer)) {
                    await spacesModule.api.load(spaceId, layer);
                    this.render();
                }
            };
        });
    }

    injectStyles() {
        if (document.getElementById('space-map-styles')) return;

        const style = document.createElement('style');
        style.id = 'space-map-styles';
        style.textContent = `
            .space-map-overlay {
                position: fixed;
                top: 0; left: 0; right: 0; bottom: 0;
                background: rgba(0, 0, 0, 0.85);
                backdrop-filter: blur(10px);
                display: flex;
                justify-content: center;
                align-items: center;
                z-index: 9500;
                opacity: 0;
                pointer-events: none;
                transition: opacity 0.2s;
                font-family: 'Inter', system-ui, sans-serif;
                color: #fff;
            }
            .space-map-overlay.visible {
                opacity: 1;
                pointer-events: auto;
            }

            .sm-panel {
                background: rgba(20, 20, 30, 0.95);
                border: 1px solid rgba(255,255,255,0.1);
                border-radius: 16px;
                width: 600px;
                max-height: 80vh;
                overflow: hidden;
                box-shadow: 0 20px 60px rgba(0,0,0,0.5);
            }

            .sm-header {
                display: flex;
                justify-content: space-between;
                align-items: center;
                padding: 20px 24px;
                border-bottom: 1px solid rgba(255,255,255,0.1);
                background: rgba(255,255,255,0.02);
            }
            .sm-header-actions {
                display: flex;
                align-items: center;
                gap: 12px;
            }
            .sm-refresh-btn {
                background: rgba(255,255,255,0.1);
                border: 1px solid rgba(255,255,255,0.15);
                color: #fff;
                padding: 6px 10px;
                border-radius: 6px;
                cursor: pointer;
                font-size: 14px;
                transition: all 0.15s;
            }
            .sm-refresh-btn:hover {
                background: rgba(255,255,255,0.2);
                transform: rotate(90deg);
            }
            .sm-context-info {
                padding: 12px 24px;
                font-size: 13px;
                font-weight: 500;
                border-bottom: 1px solid rgba(255,255,255,0.1);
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
            .sm-header h2 {
                margin: 0;
                font-size: 18px;
                font-weight: 600;
            }
            .sm-hint {
                background: rgba(255,255,255,0.1);
                padding: 4px 10px;
                border-radius: 6px;
                font-size: 12px;
                font-weight: 600;
                color: rgba(255,255,255,0.5);
            }

            .sm-content {
                padding: 24px;
                max-height: 60vh;
                overflow-y: auto;
            }

            .sm-section {
                margin-bottom: 24px;
            }
            .sm-section:last-child { margin-bottom: 0; }
            .sm-section h3 {
                font-size: 12px;
                text-transform: uppercase;
                letter-spacing: 1px;
                color: rgba(255,255,255,0.4);
                margin: 0 0 12px 0;
            }

            .sm-layers, .sm-spaces {
                display: flex;
                flex-direction: column;
                gap: 8px;
            }

            .sm-layer-item {
                display: flex;
                justify-content: space-between;
                align-items: center;
                padding: 14px 16px;
                background: rgba(255,255,255,0.03);
                border-radius: 10px;
                border: 1px solid transparent;
                transition: all 0.15s;
            }
            .sm-layer-item.active {
                border-color: #6366f1;
                background: rgba(99, 102, 241, 0.1);
            }
            .sm-layer-item.locked {
                background: rgba(0,0,0,0.2);
                opacity: 0.6;
            }
            .sm-layer-item.locked .sm-layer-num {
                background: rgba(255,255,255,0.05);
            }
            .sm-layer-item.locked .sm-layer-space {
                color: rgba(255,255,255,0.4);
            }

            .sm-layer-info {
                display: flex;
                align-items: center;
                gap: 12px;
            }
            .sm-layer-num {
                width: 28px;
                height: 28px;
                display: flex;
                align-items: center;
                justify-content: center;
                background: rgba(255,255,255,0.1);
                border-radius: 6px;
                font-weight: 600;
                font-size: 13px;
            }
            .sm-layer-space {
                color: rgba(255,255,255,0.8);
            }

            .sm-layer-actions {
                display: flex;
                gap: 8px;
                align-items: center;
            }

            .sm-active-badge {
                background: #6366f1;
                padding: 4px 12px;
                border-radius: 20px;
                font-size: 11px;
                font-weight: 600;
            }

            .sm-locked-badge {
                background: rgba(255,255,255,0.05);
                padding: 4px 12px;
                border-radius: 20px;
                font-size: 11px;
                font-weight: 600;
                color: rgba(255,255,255,0.4);
            }

            .sm-space-item {
                display: flex;
                justify-content: space-between;
                align-items: center;
                padding: 12px 16px;
                background: rgba(255,255,255,0.03);
                border-radius: 10px;
            }
            .sm-space-name {
                font-weight: 500;
            }

            .sm-btn, .sm-load-select {
                background: rgba(255,255,255,0.1);
                border: 1px solid rgba(255,255,255,0.15);
                color: #fff;
                padding: 6px 14px;
                border-radius: 6px;
                cursor: pointer;
                font-size: 12px;
                font-weight: 500;
                transition: all 0.15s;
            }
            .sm-btn:hover { background: rgba(255,255,255,0.2); }
            .sm-btn.danger {
                background: rgba(220,50,50,0.2);
                border-color: rgba(220,50,50,0.3);
            }
            .sm-btn.danger:hover { background: rgba(220,50,50,0.4); }

            .sm-load-select {
                min-width: 140px;
            }

            .sm-error {
                color: #ff6b6b;
                text-align: center;
                padding: 40px;
            }

            .sm-nav-section {
                display: flex;
                gap: 10px;
                margin-bottom: 20px;
                padding-bottom: 20px;
                border-bottom: 1px solid rgba(255,255,255,0.1);
            }

            .sm-plaza-btn, .sm-home-btn {
                flex: 1;
                padding: 12px 16px !important;
                font-size: 14px !important;
                font-weight: 600 !important;
            }

            .sm-plaza-btn {
                background: linear-gradient(135deg, rgba(99,102,241,0.3), rgba(139,92,246,0.3)) !important;
                border-color: rgba(99,102,241,0.5) !important;
            }
            .sm-plaza-btn:hover {
                background: linear-gradient(135deg, rgba(99,102,241,0.5), rgba(139,92,246,0.5)) !important;
            }

            .sm-home-btn {
                background: rgba(34,197,94,0.2) !important;
                border-color: rgba(34,197,94,0.4) !important;
            }
            .sm-home-btn:hover {
                background: rgba(34,197,94,0.35) !important;
            }
        `;
        document.head.appendChild(style);
    }
}
