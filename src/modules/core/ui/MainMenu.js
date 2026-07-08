export class MainMenu {
    constructor(grid) {
        this.grid = grid;
        this.ui = null;
        this.visible = false;

        // UI Elements
        this.container = null;
        this.contentArea = null;
        this.activeTab = 'spaces'; // spaces, network, modules
    }

    init() {
        this.ui = this.grid.modules.get('core.ui');
        this.setupInput();
        this.createInterface();
        this.injectStyles();
    }

    setupInput() {
        const input = this.grid.modules.get('core.input');
        if (input && input.api) {
            // Unbind existing ESC if any (Console uses it? No, Console uses ` now)
            // But we should check collisions.
            input.api.bind('Escape', 'toggleMainMenu');
            input.api.on('toggleMainMenu', () => this.toggle());
        }
    }

    toggle() {
        this.visible = !this.visible;
        if (this.container) {
            if (this.visible) {
                this.container.classList.add('visible');
                this.renderContent();
            } else {
                this.container.classList.remove('visible');
            }
        }
    }

    createInterface() {
        if (this.container) return;

        this.container = document.createElement('div');
        this.container.id = 'main-menu';
        this.container.className = 'grid-main-menu';

        // Sidebar
        const sidebar = document.createElement('div');
        sidebar.className = 'mm-sidebar';

        const logo = document.createElement('div');
        logo.className = 'mm-logo';
        logo.textContent = 'GRID OS';
        sidebar.appendChild(logo);

        const nav = document.createElement('nav');
        nav.className = 'mm-nav';

        const items = [
            { id: 'spaces', label: 'Spaces & Layers', icon: 'layers' },
            { id: 'network', label: 'Network', icon: 'wifi' },
            { id: 'keybinds', label: 'Keybinds', icon: 'keyboard' },
            { id: 'settings', label: 'Settings', icon: 'settings' },
            { id: 'modules', label: 'Module Manager', icon: 'extension' }
        ];

        items.forEach(item => {
            const btn = document.createElement('button');
            btn.className = 'mm-nav-item';
            btn.textContent = item.label;
            btn.onclick = () => this.switchTab(item.id);
            if (item.id === this.activeTab) btn.classList.add('active');
            nav.appendChild(btn);
        });

        sidebar.appendChild(nav);

        // Content Area
        this.contentArea = document.createElement('div');
        this.contentArea.className = 'mm-content';

        this.container.appendChild(sidebar);
        this.container.appendChild(this.contentArea);

        document.body.appendChild(this.container);
    }

    switchTab(tabId) {
        this.activeTab = tabId;

        // Update Nav
        const buttons = this.container.querySelectorAll('.mm-nav-item');
        buttons.forEach(btn => {
            if (btn.textContent.toLowerCase().includes(tabId.split('&')[0].trim().toLowerCase())) { // Rough match
                btn.classList.add('active');
            } else {
                btn.classList.remove('active');
            }
        });

        // Fix for precise matching if labels change
        // lazy fix: reset all, find by text

        // Re-render
        this.renderContent();
    }

    renderContent() {
        this.contentArea.innerHTML = '';

        const title = document.createElement('h2');
        title.className = 'mm-section-title';

        switch (this.activeTab) {
            case 'spaces':
                title.textContent = 'Spaces & Layers';
                this.contentArea.appendChild(title);
                this.renderSpacesContent();
                break;
            case 'network':
                title.textContent = 'Network';
                this.contentArea.appendChild(title);
                this.renderNetworkContent();
                break;
            case 'keybinds':
                title.textContent = 'Keybinds';
                this.contentArea.appendChild(title);
                this.renderKeybindsContent();
                break;
            case 'settings':
                title.textContent = 'Settings';
                this.contentArea.appendChild(title);
                this.renderSettingsContent();
                break;
            case 'modules':
                title.textContent = 'Module Manager';
                this.contentArea.appendChild(title);
                this.renderModulesContent();
                break;
        }
    }

    async renderSettingsContent() {
        const storage = this.grid.modules.get('core.storage');
        const settings = await storage?.api?.getUserSettings?.() || {};

        const section = document.createElement('div');
        section.className = 'mm-section';

        // Toggle rows: label + description + checkbox, persisted to user
        // settings; listeners react live via the settings:changed event.
        const toggleRow = (key, label, description) => {
            const row = document.createElement('div');
            row.className = 'mm-list-item';
            row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:12px;';

            const text = document.createElement('div');
            const name = document.createElement('div');
            name.textContent = label;
            const desc = document.createElement('div');
            desc.textContent = description;
            desc.style.cssText = 'font-size:12px;opacity:0.6;margin-top:2px;';
            text.append(name, desc);

            const box = document.createElement('input');
            box.type = 'checkbox';
            box.checked = settings[key] !== false;
            box.style.cursor = 'pointer';
            box.addEventListener('change', async () => {
                await storage?.api?.setUserSetting?.(key, box.checked);
                this.grid.modules.emit('settings:changed', { key, value: box.checked });
            });

            row.append(text, box);
            section.appendChild(row);
        };

        toggleRow(
            'doubleClickMouseLook',
            'Double-click mouse look',
            'Double-click empty space to lock the mouse and steer the camera; Esc or double-click again to release.'
        );

        this.contentArea.appendChild(section);
    }

    renderSpacesContent() {
        const spacesModule = this.grid.modules.get('core.spaces');
        if (!spacesModule) return;

        const layers = spacesModule.api.getLayers();
        const activeLayer = spacesModule.api.getActiveLayer();
        const allSpaces = spacesModule.api.getSpaces();
        const context = spacesModule.api.getContext ? spacesModule.api.getContext() : { type: 'personal' };

        // Current Context Panel
        const contextPanel = document.createElement('div');
        contextPanel.className = 'mm-panel';
        contextPanel.style.marginBottom = '20px';

        const contextLabel = context.type === 'plaza' ? '🌐 Plaza (Public)' :
            context.type === 'visiting' ? `👤 Visiting ${context.owner?.slice(0, 8)}...` :
                '🏠 Personal Layer';

        contextPanel.innerHTML = `
            <div class="mm-context-header">
                <span class="mm-context-label">${contextLabel}</span>
            </div>
        `;

        // Navigation Buttons
        const navButtons = document.createElement('div');
        navButtons.className = 'mm-actions';
        navButtons.style.marginTop = '12px';

        // Go to Plaza button
        if (context.type !== 'plaza') {
            const plazaBtn = document.createElement('button');
            plazaBtn.textContent = '🌐 Go to Plaza';
            plazaBtn.className = 'primary';
            plazaBtn.onclick = async () => {
                await spacesModule.manager.loadPlaza();
                this.renderContent();
            };
            navButtons.appendChild(plazaBtn);
        }

        // Go to Personal Layer button
        if (context.type !== 'personal') {
            const homeBtn = document.createElement('button');
            homeBtn.textContent = '🏠 Go to My Layer';
            homeBtn.onclick = async () => {
                await spacesModule.manager.loadPersonalLayer(0);
                this.renderContent();
            };
            navButtons.appendChild(homeBtn);
        }

        contextPanel.appendChild(navButtons);

        // Startup Preference Toggle
        const prefRow = document.createElement('div');
        prefRow.className = 'mm-toggle-row';
        prefRow.innerHTML = `
            <span>Start in Plaza</span>
            <label class="mm-toggle">
                <input type="checkbox" id="startup-pref-toggle">
                <span class="mm-toggle-slider"></span>
            </label>
        `;
        contextPanel.appendChild(prefRow);

        this.contentArea.appendChild(contextPanel);

        // Load current preference and set toggle state
        spacesModule.api.getStartupPreference().then(pref => {
            const toggle = prefRow.querySelector('#startup-pref-toggle');
            if (toggle) {
                toggle.checked = (pref === 'plaza');
                toggle.onchange = async () => {
                    await spacesModule.api.setStartupPreference(toggle.checked ? 'plaza' : 'layer0');
                };
            }
        });

        // Active Layer Controls
        const layerControls = document.createElement('div');
        layerControls.className = 'mm-panel';

        const subHeader = document.createElement('h3');
        subHeader.textContent = `Active Layer: ${activeLayer}`;
        layerControls.appendChild(subHeader);

        // Layer List
        const layerList = document.createElement('div');
        layerList.className = 'mm-list';

        // Pre-populate slots 0-4 for demo
        for (let i = 0; i < 5; i++) {
            const row = document.createElement('div');
            row.className = `mm-list-item ${i === activeLayer ? 'active' : ''}`;

            const info = document.createElement('div');
            const loadedSpace = layers.get(i);
            info.innerHTML = `<strong>Layer ${i}</strong>: ${loadedSpace || 'Empty'}`;

            const actions = document.createElement('div');
            actions.className = 'mm-actions';

            // Switch Button
            const switchBtn = document.createElement('button');
            switchBtn.textContent = 'Switch To';
            switchBtn.disabled = (i === activeLayer);
            switchBtn.onclick = () => {
                spacesModule.api.switchLayer(i);
                this.renderContent(); // Refresh
            };
            actions.appendChild(switchBtn);

            // Load Space Dropdown/Button
            const loadSelect = document.createElement('select');
            const placeholder = document.createElement('option');
            placeholder.textContent = 'Load Space...';
            loadSelect.appendChild(placeholder);

            allSpaces.forEach(spaceId => {
                const opt = document.createElement('option');
                opt.value = spaceId;
                opt.textContent = spaceId;
                loadSelect.appendChild(opt);
            });

            loadSelect.onchange = async (e) => {
                const spaceId = e.target.value;
                if (spaceId) {
                    await spacesModule.api.load(spaceId, i);
                    this.renderContent();
                }
            };
            actions.appendChild(loadSelect);

            // Clear Button
            if (loadedSpace) {
                const clearBtn = document.createElement('button');
                clearBtn.textContent = 'Clear';
                clearBtn.className = 'danger';
                clearBtn.onclick = async () => {
                    await spacesModule.api.unloadLayer(i);
                    this.renderContent();
                };
                actions.appendChild(clearBtn);
            }

            row.appendChild(info);
            row.appendChild(actions);
            layerList.appendChild(row);
        }

        layerControls.appendChild(layerList);
        this.contentArea.appendChild(layerControls);
    }

    renderNetworkContent() {
        const net = this.grid.modules.get('core.network');

        if (!net || !net.api) {
            this.contentArea.innerHTML = '<p class="mm-error">Network module not available</p>';
            return;
        }

        const status = net.api.getConnectionStatus();
        const metrics = net.api.getMetrics ? net.api.getMetrics() : {};
        const health = metrics.health || net.api.getConnectionHealth?.();
        const peers = net.api.getPeers();
        const discoverable = net.api.getDiscoverable();

        // Connection Status
        const statusPanel = document.createElement('div');
        statusPanel.className = 'mm-panel';

        const statusColor = health === 'good' ? '#00e676' :
            health === 'unstable' ? '#ffb300' :
            (status === 'connecting' || status === 'reconnecting') ? '#ffb300' : '#ff5252';
        const statusLabel = health === 'good' ? 'Good' :
            health === 'unstable' ? 'Unstable' :
            status ? status.charAt(0).toUpperCase() + status.slice(1) : 'Unknown';
        const latencyText = metrics.latencyMs !== null ? `${metrics.latencyMs} ms` : '--';
        const jitterText = `${metrics.jitterMs ?? 0} ms`;
        const lossText = `${metrics.packetLoss ?? 0}%`;

        statusPanel.innerHTML = `
            <div class="mm-network-status">
                <div class="mm-status-indicator" style="background: ${statusColor}; box-shadow: 0 0 8px ${statusColor}40;"></div>
                <span class="mm-status-text">${statusLabel}</span>
            </div>
            <p class="mm-desc">Local network peer discovery and communication.</p>
            <div class="mm-metrics-row">
                <div class="mm-metric">
                    <span>Latency</span>
                    <strong>${latencyText}</strong>
                </div>
                <div class="mm-metric">
                    <span>Jitter</span>
                    <strong>${jitterText}</strong>
                </div>
                <div class="mm-metric">
                    <span>Packet loss</span>
                    <strong>${lossText}</strong>
                </div>
            </div>
            <div class="mm-toggle-row">
                <span>Discoverable</span>
                <label class="mm-toggle">
                    <input type="checkbox" id="discoverable-toggle" ${discoverable ? 'checked' : ''}>
                    <span class="mm-toggle-slider"></span>
                </label>
            </div>
            <div class="mm-network-actions">
                <button class="mm-btn" id="mm-network-retry">Retry now</button>
                <button class="mm-btn secondary" id="mm-network-diagnostics">Diagnostics</button>
            </div>
        `;
        this.contentArea.appendChild(statusPanel);

        // Add event listener for toggle
        const toggle = statusPanel.querySelector('#discoverable-toggle');
        toggle.onchange = async () => {
            await net.api.setDiscoverable(toggle.checked);
        };

        const retryBtn = statusPanel.querySelector('#mm-network-retry');
        retryBtn.onclick = () => net.api.retryConnection?.();
        const diagBtn = statusPanel.querySelector('#mm-network-diagnostics');
        diagBtn.onclick = () => net.api.openDiagnostics?.();

        // Peer List
        const peerSection = document.createElement('div');
        peerSection.className = 'mm-section';

        const peerHeader = document.createElement('h3');
        peerHeader.textContent = `Peers (${peers.length})`;
        peerHeader.className = 'mm-subsection-title';
        peerSection.appendChild(peerHeader);

        const peerList = document.createElement('div');
        peerList.className = 'mm-list';
        const qualityByPeer = new Map((net.api.getPeerQuality?.() || []).map(q => [q.peerId, q]));

        if (peers.length === 0) {
            peerList.innerHTML = '<div class="mm-empty">No peers discovered yet...</div>';
        } else {
            peers.forEach(peer => {
                const row = document.createElement('div');
                row.className = 'mm-list-item mm-peer-row';
                row.style.cursor = 'context-menu';
                row.innerHTML = `
                    <div class="mm-peer-info">
                        <strong>${peer.name || 'Unknown'}</strong>
                        ${peer.machineId ? `<span class="mm-peer-id">ID: ${peer.machineId.substr(0, 8)}</span>` : ''}
                    </div>
                `;

                // Right-click for context menu
                row.addEventListener('contextmenu', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    this._showPeerContextMenu(e.clientX, e.clientY, peer);
                });

                const quality = qualityByPeer.get(peer.id);
                if (quality) {
                    const indicator = this._renderQualityBadge(quality.quality);
                    row.appendChild(indicator);
                }

                const pingBtn = document.createElement('button');
                pingBtn.textContent = 'Ping';
                pingBtn.className = 'mm-btn';
                pingBtn.onclick = (e) => {
                    e.stopPropagation();
                    net.api.pingPeer(peer.id);
                };
                row.appendChild(pingBtn);

                peerList.appendChild(row);
            });
        }

        peerSection.appendChild(peerList);
        this.contentArea.appendChild(peerSection);

        // Recent Connections Section
        const recentConnections = net.api.getRecentConnections?.() || [];
        if (recentConnections.length > 0) {
            const recentSection = document.createElement('div');
            recentSection.className = 'mm-section';

            const recentHeader = document.createElement('h3');
            recentHeader.textContent = `Recent Connections (${recentConnections.length})`;
            recentHeader.className = 'mm-subsection-title';
            recentSection.appendChild(recentHeader);

            const recentList = document.createElement('div');
            recentList.className = 'mm-list';

            recentConnections.slice(0, 10).forEach(recent => {
                const row = document.createElement('div');
                row.className = 'mm-list-item mm-peer-row';
                row.style.cursor = 'context-menu';

                // Format last seen time
                const lastSeenDate = new Date(recent.lastSeen);
                const timeAgo = this._formatTimeAgo(lastSeenDate);

                row.innerHTML = `
                    <div class="mm-peer-info">
                        <strong>${recent.name || 'Unknown'}</strong>
                        <span class="mm-peer-id">${timeAgo}</span>
                    </div>
                `;

                // Right-click for context menu
                row.addEventListener('contextmenu', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    this._showPeerContextMenu(e.clientX, e.clientY, recent);
                });

                // Enter Layer button
                const enterBtn = document.createElement('button');
                enterBtn.textContent = 'Enter Layer';
                enterBtn.className = 'mm-btn';
                enterBtn.onclick = async (e) => {
                    e.stopPropagation();
                    const spaces = this.grid.modules.get('core.spaces');
                    if (spaces?.api?.enterUserLayer) {
                        await spaces.api.enterUserLayer(recent.publicKey, 0);
                    }
                };
                row.appendChild(enterBtn);

                recentList.appendChild(row);
            });

            recentSection.appendChild(recentList);
            this.contentArea.appendChild(recentSection);
        }
    }

    // Format time ago helper
    _formatTimeAgo(date) {
        const seconds = Math.floor((Date.now() - date.getTime()) / 1000);
        if (seconds < 60) return 'Just now';
        const minutes = Math.floor(seconds / 60);
        if (minutes < 60) return `${minutes}m ago`;
        const hours = Math.floor(minutes / 60);
        if (hours < 24) return `${hours}h ago`;
        const days = Math.floor(hours / 24);
        return `${days}d ago`;
    }

    _renderQualityBadge(level) {
        const container = document.createElement('div');
        container.className = 'gn-quality-bars';
        const colors = {
            good: '#22c55e',
            warning: '#f59e0b',
            poor: '#ef4444'
        };
        const activeColor = colors[level] || colors.good;
        const heights = level === 'good' ? [6, 10, 14] : level === 'warning' ? [6, 10, 10] : [6, 6, 6];
        heights.forEach(h => {
            const bar = document.createElement('div');
            bar.className = 'gn-quality-bar';
            bar.style.height = `${h}px`;
            bar.style.background = activeColor;
            container.appendChild(bar);
        });
        container.title = `Quality: ${level}`;
        return container;
    }

    renderKeybindsContent() {
        const input = this.grid.modules.get('core.input');

        if (!input || !input.api || !input.api.getBindings) {
            this.contentArea.innerHTML = '<p class="mm-error">Input module not available</p>';
            return;
        }

        this._cancelKeyCapture();

        const bindings = input.api.getBindings();
        const ui = this.grid.modules.get('core.ui');

        const desc = document.createElement('p');
        desc.className = 'mm-desc';
        desc.textContent = 'Click a slot, then press the new key. Esc cancels, Backspace clears.';
        this.contentArea.appendChild(desc);

        if (input.api.resetBindings) {
            const resetBtn = document.createElement('button');
            resetBtn.className = 'mm-btn';
            resetBtn.textContent = 'Reset to Defaults';
            resetBtn.onclick = () => {
                input.api.resetBindings();
                ui?.api?.showNotification?.('Keybindings reset to defaults', 2500);
                this.switchTab('keybinds');
            };
            this.contentArea.appendChild(resetBtn);
        }

        const list = document.createElement('div');
        list.className = 'mm-list';

        // One row per action, with two key slots (primary + alternate) so
        // multiple keys for the same action don't render as duplicate lines.
        const byAction = new Map();
        bindings.forEach(({ key, action }) => {
            if (!byAction.has(action)) byAction.set(action, []);
            byAction.get(action).push(key);
        });

        if (byAction.size === 0) {
            list.innerHTML = '<div class="mm-empty">No keybindings registered</div>';
        } else {
            for (const [action, keys] of byAction) {
                const row = document.createElement('div');
                row.className = 'mm-list-item mm-keybind-item';

                const slotCount = Math.max(2, keys.length);
                for (let i = 0; i < slotCount; i++) {
                    const code = keys[i] || null;
                    const slot = document.createElement('span');
                    slot.className = 'mm-keybind-key' + (code ? '' : ' mm-keybind-empty');
                    slot.textContent = code ? this._formatKeyName(code) : '+';
                    slot.onclick = () => this._beginKeyCapture(row, slot, code, action);
                    row.appendChild(slot);
                }

                const actionEl = document.createElement('span');
                actionEl.className = 'mm-keybind-action';
                actionEl.textContent = action;
                row.appendChild(actionEl);

                list.appendChild(row);
            }
        }

        this.contentArea.appendChild(list);
    }

    // Wait for the next keypress and apply it to the clicked slot:
    // filled slot -> rebind (Backspace clears it), empty slot -> add binding.
    _beginKeyCapture(row, slotEl, oldCode, action) {
        this._cancelKeyCapture();

        const input = this.grid.modules.get('core.input');
        const ui = this.grid.modules.get('core.ui');
        if (!input?.api?.rebindKey) return;

        const restoreLabel = slotEl.textContent;
        slotEl.textContent = 'Press a key…';
        row.classList.add('mm-keybind-listening');

        this._keyCaptureHandler = (e) => {
            e.preventDefault();
            e.stopPropagation();
            this._cancelKeyCapture();

            if (e.code === 'Escape') {
                slotEl.textContent = restoreLabel;
                row.classList.remove('mm-keybind-listening');
                return;
            }

            if (e.code === 'Backspace') {
                if (oldCode) input.api.removeBinding(oldCode);
                this.switchTab('keybinds');
                return;
            }

            const displaced = oldCode
                ? input.api.rebindKey(oldCode, e.code)
                : input.api.addBinding(e.code, action);
            if (displaced) {
                ui?.api?.showNotification?.(`${this._formatKeyName(e.code)} was unbound from "${displaced}"`, 3000);
            }
            this.switchTab('keybinds'); // re-render with the new layout
        };

        // Capture phase so the pressed key doesn't also trigger its action.
        window.addEventListener('keydown', this._keyCaptureHandler, true);
    }

    _cancelKeyCapture() {
        if (this._keyCaptureHandler) {
            window.removeEventListener('keydown', this._keyCaptureHandler, true);
            this._keyCaptureHandler = null;
        }
    }

    _formatKeyName(keyCode) {
        // Convert key codes to readable names
        const keyMap = {
            'Backquote': '`',
            'Escape': 'ESC',
            'Space': 'SPACE',
            'Enter': 'ENTER',
            'Tab': 'TAB',
            'ShiftLeft': 'L-SHIFT',
            'ShiftRight': 'R-SHIFT',
            'ControlLeft': 'L-CTRL',
            'ControlRight': 'R-CTRL',
            'AltLeft': 'L-ALT',
            'AltRight': 'R-ALT',
            'ArrowUp': '↑',
            'ArrowDown': '↓',
            'ArrowLeft': '←',
            'ArrowRight': '→'
        };

        if (keyMap[keyCode]) return keyMap[keyCode];
        if (keyCode.startsWith('Key')) return keyCode.slice(3);
        if (keyCode.startsWith('Digit')) return keyCode.slice(5);
        return keyCode;
    }

    renderModulesContent() {
        const list = document.createElement('div');
        list.className = 'mm-list';

        // Cannot easily iterate modules map from here unless exposed
        // But ModuleManager is at this.grid.modules
        // We can try to access internal map if allowed, or just list core ones we know

        // this.grid.modules.modules is the Map
        if (this.grid.modules.modules) {
            this.grid.modules.modules.forEach((mod, id) => {
                const row = document.createElement('div');
                row.className = 'mm-list-item';
                row.innerHTML = `<strong>${id}</strong> <span class="badge">Loaded</span>`;
                list.appendChild(row);
            });
        }

        this.contentArea.appendChild(list);
    }

    // Show context menu for a peer
    _showPeerContextMenu(x, y, peer) {
        const ui = this.grid.modules.get('core.ui');
        const net = this.grid.modules.get('core.network');
        if (!ui?.api?.showContextMenu || !net?.api?.buildPeerContextMenu) return;

        const { menuItems, publicKey } = net.api.buildPeerContextMenu(peer, {
            onAction: (action) => {
                if (action === 'disconnect') {
                    this.renderContent(); // Refresh the view
                }
            }
        });

        ui.api.showContextMenu(x, y, menuItems, { peer, publicKey });
    }

    injectStyles() {
        if (document.getElementById('grid-menu-styles')) return;

        const style = document.createElement('style');
        style.id = 'grid-menu-styles';
        style.textContent = `
            .grid-main-menu {
                position: absolute;
                top: 0; left: 0; width: 100%; height: 100%;
                background: rgba(10, 10, 12, 0.95);
                backdrop-filter: blur(20px);
                z-index: 10000;
                display: flex;
                opacity: 0;
                pointer-events: none;
                transition: opacity 0.2s;
                color: #fff;
                font-family: 'Inter', system-ui, sans-serif;
            }
            .grid-main-menu.visible {
                opacity: 1;
                pointer-events: auto;
            }

            .mm-sidebar {
                width: 250px;
                background: rgba(255,255,255,0.03);
                border-right: 1px solid rgba(255,255,255,0.1);
                padding: 20px;
                display: flex;
                flex-direction: column;
                gap: 20px;
            }

            .mm-logo {
                font-size: 20px;
                font-weight: 800;
                letter-spacing: 2px;
                color: #fff;
                margin-bottom: 20px;
                padding-bottom: 20px;
                border-bottom: 1px solid rgba(255,255,255,0.1);
            }

            .mm-nav {
                display: flex;
                flex-direction: column;
                gap: 5px;
            }

            .mm-nav-item {
                background: transparent;
                border: none;
                color: rgba(255,255,255,0.6);
                text-align: left;
                padding: 12px;
                border-radius: 8px;
                cursor: pointer;
                transition: all 0.2s;
                font-weight: 500;
            }
            .mm-nav-item:hover {
                background: rgba(255,255,255,0.05);
                color: #fff;
            }
            .mm-nav-item.active {
                background: #6366f1;
                color: #fff;
            }

            .mm-content {
                flex: 1;
                padding: 40px;
                overflow-y: auto;
            }

            .mm-section-title {
                font-size: 24px;
                margin-bottom: 30px;
                font-weight: 300;
                border-bottom: 1px solid rgba(255,255,255,0.1);
                padding-bottom: 10px;
            }

            .mm-panel {
                background: rgba(255,255,255,0.02);
                border: 1px solid rgba(255,255,255,0.05);
                border-radius: 12px;
                padding: 20px;
            }

            .mm-list {
                display: flex;
                flex-direction: column;
                gap: 10px;
                margin-top: 20px;
            }

            .mm-list-item {
                display: flex;
                justify-content: space-between;
                align-items: center;
                padding: 15px;
                background: rgba(0,0,0,0.3);
                border-radius: 8px;
                border: 1px solid transparent;
            }
            .mm-list-item.active {
                border-color: #6366f1;
                background: rgba(99, 102, 241, 0.1);
            }

            .mm-actions {
                display: flex;
                gap: 10px;
                align-items: center;
            }

            .badge {
                padding: 4px 8px;
                background: rgba(0,255,100,0.2);
                color: #0f0;
                border-radius: 4px;
                font-size: 11px;
            }

            button, select {
                background: rgba(255,255,255,0.1);
                border: 1px solid rgba(255,255,255,0.2);
                color: #fff;
                padding: 6px 12px;
                border-radius: 6px;
                cursor: pointer;
            }
            button:hover { background: rgba(255,255,255,0.2); }
            button:disabled { opacity: 0.5; cursor: not-allowed; }
            
            button.primary {
                background: #6366f1;
                border-color: #6366f1;
            }
            button.primary:hover { background: #4f46e5; }
            .mm-btn {
                padding: 6px 12px;
            }

            button.danger {
                background: rgba(200, 50, 50, 0.2);
                border-color: rgba(200, 50, 50, 0.4);
                color: #ffcccc;
            }
            button.danger:hover { background: rgba(200, 50, 50, 0.4); }

            .mm-network-status {
                display: flex;
                align-items: center;
                gap: 12px;
                margin-bottom: 12px;
            }
            .mm-network-actions {
                display: flex;
                gap: 10px;
                margin-top: 8px;
            }
            .mm-btn.secondary {
                background: rgba(255,255,255,0.06);
                border-color: rgba(255,255,255,0.15);
            }
            .mm-metrics-row {
                display: flex;
                gap: 10px;
                margin: 12px 0;
            }
            .mm-metric {
                flex: 1;
                background: rgba(255,255,255,0.04);
                border: 1px solid rgba(255,255,255,0.08);
                border-radius: 10px;
                padding: 8px;
            }
            .mm-metric span {
                display: block;
                font-size: 11px;
                color: rgba(255,255,255,0.6);
                margin-bottom: 4px;
            }
            .mm-metric strong {
                font-size: 14px;
                color: #fff;
            }
            .mm-status-indicator {
                width: 10px;
                height: 10px;
                border-radius: 50%;
            }
            .mm-status-text {
                font-weight: 600;
                font-size: 14px;
            }
            .mm-desc {
                color: rgba(255,255,255,0.5);
                font-size: 13px;
                margin: 0;
            }
            .mm-section {
                margin-top: 24px;
            }
            .mm-subsection-title {
                font-size: 12px;
                text-transform: uppercase;
                letter-spacing: 1px;
                color: rgba(255,255,255,0.4);
                margin: 0 0 12px 0;
            }
            .mm-peer-info {
                display: flex;
                flex-direction: column;
                gap: 2px;
            }
            .mm-peer-id {
                font-size: 11px;
                color: rgba(255,255,255,0.4);
                font-family: monospace;
            }
            .mm-empty {
                text-align: center;
                padding: 24px;
                color: rgba(255,255,255,0.3);
                font-style: italic;
                background: rgba(255,255,255,0.02);
                border-radius: 8px;
                border: 1px dashed rgba(255,255,255,0.1);
            }
            .mm-error {
                color: #ff6b6b;
            }
            .mm-keybind-item {
                display: flex;
                align-items: center;
                gap: 16px;
            }
            .mm-keybind-key {
                background: rgba(255,255,255,0.1);
                border: 1px solid rgba(255,255,255,0.2);
                padding: 6px 12px;
                border-radius: 6px;
                font-family: monospace;
                font-weight: 600;
                font-size: 13px;
                min-width: 60px;
                text-align: center;
            }
            .mm-keybind-action {
                color: rgba(255,255,255,0.7);
                font-size: 14px;
            }
            .mm-keybind-key {
                cursor: pointer;
            }
            .mm-keybind-key:hover {
                border-color: rgba(99, 102, 241, 0.6);
            }
            .mm-keybind-empty {
                opacity: 0.4;
                border-style: dashed;
            }
            .mm-keybind-listening .mm-keybind-key {
                border-color: #6366f1;
                color: #a5b4fc;
                background: rgba(99, 102, 241, 0.15);
            }
            .mm-toggle-row {
                display: flex;
                justify-content: space-between;
                align-items: center;
                margin-top: 16px;
                padding-top: 16px;
                border-top: 1px solid rgba(255,255,255,0.1);
            }
            .mm-toggle {
                position: relative;
                display: inline-block;
                width: 44px;
                height: 24px;
            }
            .mm-toggle input {
                opacity: 0;
                width: 0;
                height: 0;
            }
            .mm-toggle-slider {
                position: absolute;
                cursor: pointer;
                top: 0; left: 0; right: 0; bottom: 0;
                background: rgba(255,255,255,0.1);
                border-radius: 24px;
                transition: 0.3s;
            }
            .mm-toggle-slider:before {
                position: absolute;
                content: "";
                height: 18px;
                width: 18px;
                left: 3px;
                bottom: 3px;
                background: #fff;
                border-radius: 50%;
                transition: 0.3s;
            }
            .mm-toggle input:checked + .mm-toggle-slider {
                background: #6366f1;
            }
            .mm-toggle input:checked + .mm-toggle-slider:before {
                transform: translateX(20px);
            }
            .mm-context-header {
                display: flex;
                align-items: center;
                gap: 12px;
            }
            .mm-context-label {
                font-size: 18px;
                font-weight: 600;
            }
        `;
        document.head.appendChild(style);
    }
}
