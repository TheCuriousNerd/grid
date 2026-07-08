export class MainMenu {
    constructor(grid) {
        this.grid = grid;
        this.ui = null;
        this.visible = false;

        // UI Elements
        this.container = null;
        this.contentArea = null;
        this.activeTab = 'spaces'; // spaces, network, modules
        this.selectedRemoteProfileKey = null;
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
            { id: 'profile', label: 'Profile', icon: 'person' },
            { id: 'keybinds', label: 'Keybinds', icon: 'keyboard' },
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
            case 'profile':
                title.textContent = 'Profile';
                this.contentArea.appendChild(title);
                this.renderProfileContent();
                break;
            case 'keybinds':
                title.textContent = 'Keybinds';
                this.contentArea.appendChild(title);
                this.renderKeybindsContent();
                break;
            case 'modules':
                title.textContent = 'Module Manager';
                this.contentArea.appendChild(title);
                this.renderModulesContent();
                break;
        }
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
        const allowIncomingConnections = net.api.getAllowIncomingConnections ? net.api.getAllowIncomingConnections() : true;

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
            <div class="mm-toggle-row">
                <span>Allow Incoming Peers</span>
                <label class="mm-toggle">
                    <input type="checkbox" id="incoming-toggle" ${allowIncomingConnections ? 'checked' : ''}>
                    <span class="mm-toggle-slider"></span>
                </label>
            </div>
            <div class="mm-network-actions">
                <button class="mm-btn" id="mm-network-retry">Retry now</button>
                <button class="mm-btn" id="mm-network-refresh">Refresh List</button>
                <button class="mm-btn" id="mm-network-spawn">Spawn Local</button>
                <button class="mm-btn secondary" id="mm-network-diagnostics">Diagnostics</button>
            </div>
        `;
        this.contentArea.appendChild(statusPanel);

        // Add event listener for toggle
        const toggle = statusPanel.querySelector('#discoverable-toggle');
        toggle.onchange = async () => {
            await net.api.setDiscoverable(toggle.checked);
        };

        const incomingToggle = statusPanel.querySelector('#incoming-toggle');
        incomingToggle.onchange = async () => {
            await net.api.setAllowIncomingConnections?.(incomingToggle.checked);
            this.renderNetworkContent();
        };

        const retryBtn = statusPanel.querySelector('#mm-network-retry');
        retryBtn.onclick = () => net.api.retryConnection?.();
        const refreshBtn = statusPanel.querySelector('#mm-network-refresh');
        refreshBtn.onclick = () => {
            if (net.api.refreshPeerList) {
                net.api.refreshPeerList();
                this.renderNetworkContent();
            }
        };

        const spawnBtn = statusPanel.querySelector('#mm-network-spawn');
        spawnBtn.onclick = () => {
            if (net.api.spawnLocalClient) {
                net.api.spawnLocalClient();
            }
        };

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
                const quality = qualityByPeer.get(peer.id);
                const peerMetrics = quality?.metrics || {};
                const peerLatency = peerMetrics.latencyMs !== null && peerMetrics.latencyMs !== undefined ? `${peerMetrics.latencyMs} ms` : '--';
                row.innerHTML = `
                    <div class="mm-peer-info">
                        <strong>${peer.name || 'Unknown'}</strong>
                        <span class="mm-peer-id">Profile: ${peer.profileId || '--'}</span>
                        <span class="mm-peer-id">Instance: ${peer.instanceId || '--'}</span>
                        <span class="mm-peer-id">Latency: ${peerLatency}</span>
                    </div>
                `;

                // Right-click for context menu
                row.addEventListener('contextmenu', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    this._showPeerContextMenu(e.clientX, e.clientY, peer);
                });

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

        const bindings = input.api.getBindings();

        const desc = document.createElement('p');
        desc.className = 'mm-desc';
        desc.textContent = 'All registered keyboard shortcuts in the application.';
        this.contentArea.appendChild(desc);

        const list = document.createElement('div');
        list.className = 'mm-list';

        if (bindings.length === 0) {
            list.innerHTML = '<div class="mm-empty">No keybindings registered</div>';
        } else {
            // Group by action type for cleaner display
            bindings.forEach(({ key, action }) => {
                const row = document.createElement('div');
                row.className = 'mm-list-item mm-keybind-item';

                // Format key name for display (e.g., KeyW -> W, Backquote -> `)
                const displayKey = this._formatKeyName(key);

                row.innerHTML = `
                    <span class="mm-keybind-key">${displayKey}</span>
                    <span class="mm-keybind-action">${action}</span>
                `;
                list.appendChild(row);
            });
        }

        this.contentArea.appendChild(list);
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

    renderProfileContent() {
        const users = this.grid.modules.get('core.users');
        const profile = users?.api?.getCurrentUser?.();

        if (!profile) {
            this.contentArea.innerHTML = '<p class="mm-error">Profile module not available</p>';
            return;
        }

        const remoteUsers = users?.api?.getRemoteUsers?.() || [];
        const friends = users?.api?.getFriends?.() || [];
        const blockedUsers = users?.api?.getBlockedUsers?.() || [];

        const desc = document.createElement('p');
        desc.className = 'mm-desc';
        desc.textContent = 'Manage your local Grid identity for this profile.';
        this.contentArea.appendChild(desc);

        const heroPanel = document.createElement('div');
        heroPanel.className = 'mm-panel mm-profile-hero';
        heroPanel.style.marginTop = '20px';

        const avatar = document.createElement('div');
        avatar.className = 'mm-profile-avatar';
        avatar.textContent = (profile.name || 'U').trim().charAt(0).toUpperCase();
        avatar.style.background = profile.color || '#6366f1';

        const identity = document.createElement('div');
        identity.className = 'mm-profile-identity';
        identity.innerHTML = `
            <div class="mm-profile-name">${profile.name || 'Unnamed User'}</div>
            <div class="mm-profile-subtitle">Profile ID <span id="profile-id-value">${this._truncateValue(profile.id)}</span></div>
            <div class="mm-profile-subtitle">Public Key <span id="profile-public-key-value">${this._truncateValue(profile.publicKey)}</span></div>
        `;

        heroPanel.appendChild(avatar);
        heroPanel.appendChild(identity);
        this.contentArea.appendChild(heroPanel);

        const statsRow = document.createElement('div');
        statsRow.className = 'mm-metrics-row';
        statsRow.style.marginTop = '20px';
        statsRow.innerHTML = `
            <div class="mm-metric">
                <span>Remote Peers</span>
                <strong>${remoteUsers.length}</strong>
            </div>
            <div class="mm-metric">
                <span>Friends</span>
                <strong>${friends.length}</strong>
            </div>
            <div class="mm-metric">
                <span>Blocked</span>
                <strong>${blockedUsers.length}</strong>
            </div>
        `;
        this.contentArea.appendChild(statsRow);

        const editorPanel = document.createElement('div');
        editorPanel.className = 'mm-panel';
        editorPanel.style.marginTop = '20px';
        editorPanel.innerHTML = `
            <h3>Local Profile</h3>
            <div class="mm-form-grid">
                <label class="mm-field">
                    <span>Display Name</span>
                    <input id="profile-name-input" class="mm-input" type="text" maxlength="32" value="${this._escapeHtml(profile.name || '')}">
                </label>
                <label class="mm-field">
                    <span>Accent Color</span>
                    <div class="mm-color-row">
                        <input id="profile-color-input" class="mm-color-input" type="color" value="${profile.color || '#6366f1'}">
                        <span class="mm-color-value">${profile.color || '#6366f1'}</span>
                    </div>
                </label>
                <label class="mm-field mm-field-full">
                    <span>Created</span>
                    <div class="mm-readonly-value">${this._formatDate(profile.created)}</div>
                </label>
            </div>
            <div class="mm-actions" style="margin-top: 16px;">
                <button id="profile-save-btn" class="primary">Save Profile</button>
            </div>
        `;

        this.contentArea.appendChild(editorPanel);

        const colorInput = editorPanel.querySelector('#profile-color-input');
        const colorValue = editorPanel.querySelector('.mm-color-value');
        colorInput.oninput = () => {
            colorValue.textContent = colorInput.value;
        };

        const saveBtn = editorPanel.querySelector('#profile-save-btn');
        saveBtn.onclick = () => {
            const nameInput = editorPanel.querySelector('#profile-name-input');
            const nextName = nameInput.value.trim() || profile.name || 'Unnamed User';
            const nextColor = colorInput.value || profile.color || '#6366f1';
            users.api.updateProfile({ name: nextName, color: nextColor });
            this.ui?.api?.showNotification?.('Profile updated', 2000);
            this.renderContent();
        };

        const remoteProfiles = this._getRemoteProfiles();
        if (remoteProfiles.length) {
            if (!remoteProfiles.some((entry) => entry.key === this.selectedRemoteProfileKey)) {
                this.selectedRemoteProfileKey = remoteProfiles[0].key;
            }

            const remoteSection = document.createElement('div');
            remoteSection.className = 'mm-panel';
            remoteSection.style.marginTop = '20px';
            remoteSection.innerHTML = '<h3>Connected Profiles</h3>';

            const list = document.createElement('div');
            list.id = 'remote-profile-list';
            list.className = 'mm-list';

            remoteProfiles.forEach((entry) => {
                const row = document.createElement('div');
                row.className = `mm-list-item ${entry.key === this.selectedRemoteProfileKey ? 'active' : ''}`;
                row.innerHTML = `
                    <div class="mm-peer-info">
                        <strong>${this._escapeHtml(entry.name || 'Unknown User')}</strong>
                        <span class="mm-peer-id">${this._truncateValue(entry.publicKey)}</span>
                    </div>
                `;

                const actions = document.createElement('div');
                actions.className = 'mm-actions';
                const viewBtn = document.createElement('button');
                viewBtn.textContent = 'View Profile';
                viewBtn.setAttribute('aria-label', `View ${entry.name || 'User'}`);
                viewBtn.onclick = () => {
                    this.selectedRemoteProfileKey = entry.key;
                    this.renderContent();
                };
                actions.appendChild(viewBtn);
                row.appendChild(actions);
                list.appendChild(row);
            });

            remoteSection.appendChild(list);

            const selected = remoteProfiles.find((entry) => entry.key === this.selectedRemoteProfileKey) || remoteProfiles[0];
            if (selected) {
                const details = document.createElement('div');
                details.className = 'mm-panel mm-remote-profile-details';
                details.style.marginTop = '16px';
                details.innerHTML = `
                    <div class="mm-subsection-title">Remote Profile</div>
                    <div id="remote-profile-name" class="mm-profile-name">${this._escapeHtml(selected.name || 'Unknown User')}</div>
                    <div id="remote-profile-public-key" class="mm-profile-subtitle">${this._truncateValue(selected.publicKey)}</div>
                    <div class="mm-form-grid" style="margin-top: 16px;">
                        <label class="mm-field">
                            <span>User ID</span>
                            <div class="mm-readonly-value">${this._truncateValue(selected.id)}</div>
                        </label>
                        <label class="mm-field">
                            <span>Accent Color</span>
                            <div id="remote-profile-color" class="mm-readonly-value">${selected.color || '--'}</div>
                        </label>
                        <label class="mm-field">
                            <span>Status</span>
                            <div class="mm-readonly-value">${selected.availability || selected.status || 'online'}</div>
                        </label>
                        <label class="mm-field">
                            <span>Last Seen</span>
                            <div class="mm-readonly-value">${selected.lastUpdate ? this._formatDate(selected.lastUpdate) : 'Live'}</div>
                        </label>
                    </div>
                `;
                remoteSection.appendChild(details);
            }

            this.contentArea.appendChild(remoteSection);
        }
    }

    _getRemoteProfiles() {
        const users = this.grid.modules.get('core.users');
        const presence = this.grid.modules.get('core.presence');
        const remoteUsers = users?.api?.getRemoteUsers?.() || [];
        const remotePresences = presence?.api?.getRemotePresences?.() || [];
        const merged = new Map();

        for (const user of remoteUsers) {
            const key = user.publicKey || user.id;
            if (!key) continue;
            merged.set(key, { ...user, key });
        }

        for (const remotePresence of remotePresences) {
            const key = remotePresence.publicKey || remotePresence.userId;
            if (!key) continue;
            merged.set(key, {
                ...(merged.get(key) || {}),
                ...remotePresence,
                id: remotePresence.userId || merged.get(key)?.id || key,
                key
            });
        }

        return Array.from(merged.values()).sort((a, b) => (a.name || '').localeCompare(b.name || ''));
    }

    _truncateValue(value, head = 12, tail = 6) {
        if (!value) return '--';
        if (value.length <= head + tail + 1) return value;
        return `${value.slice(0, head)}…${value.slice(-tail)}`;
    }

    _formatDate(timestamp) {
        if (!timestamp) return 'Unknown';
        return new Date(timestamp).toLocaleString();
    }

    _escapeHtml(value) {
        return String(value)
            .replaceAll('&', '&amp;')
            .replaceAll('<', '&lt;')
            .replaceAll('>', '&gt;')
            .replaceAll('"', '&quot;')
            .replaceAll("'", '&#39;');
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
            .mm-profile-hero {
                display: flex;
                align-items: center;
                gap: 20px;
            }
            .mm-profile-avatar {
                width: 72px;
                height: 72px;
                border-radius: 20px;
                display: flex;
                align-items: center;
                justify-content: center;
                color: #fff;
                font-size: 28px;
                font-weight: 800;
                box-shadow: inset 0 1px 0 rgba(255,255,255,0.2), 0 10px 24px rgba(0,0,0,0.25);
                flex-shrink: 0;
            }
            .mm-profile-identity {
                display: flex;
                flex-direction: column;
                gap: 6px;
                min-width: 0;
            }
            .mm-profile-name {
                font-size: 24px;
                font-weight: 700;
                color: #fff;
            }
            .mm-profile-subtitle {
                color: rgba(255,255,255,0.6);
                font-size: 13px;
                font-family: monospace;
                word-break: break-all;
            }
            .mm-form-grid {
                display: grid;
                grid-template-columns: repeat(2, minmax(0, 1fr));
                gap: 16px;
                margin-top: 16px;
            }
            .mm-field {
                display: flex;
                flex-direction: column;
                gap: 8px;
                min-width: 0;
            }
            .mm-field > span {
                font-size: 12px;
                text-transform: uppercase;
                letter-spacing: 0.6px;
                color: rgba(255,255,255,0.5);
            }
            .mm-field-full {
                grid-column: 1 / -1;
            }
            .mm-input,
            .mm-readonly-value,
            .mm-color-row {
                background: rgba(255,255,255,0.05);
                border: 1px solid rgba(255,255,255,0.1);
                border-radius: 10px;
                color: #fff;
                min-height: 42px;
                box-sizing: border-box;
            }
            .mm-input {
                width: 100%;
                padding: 10px 12px;
                outline: none;
            }
            .mm-input:focus {
                border-color: rgba(99, 102, 241, 0.9);
                box-shadow: 0 0 0 2px rgba(99, 102, 241, 0.2);
            }
            .mm-readonly-value {
                display: flex;
                align-items: center;
                padding: 10px 12px;
                color: rgba(255,255,255,0.85);
            }
            .mm-color-row {
                display: flex;
                align-items: center;
                gap: 12px;
                padding: 6px 10px;
            }
            .mm-color-input {
                width: 42px;
                height: 30px;
                padding: 0;
                border: none;
                background: transparent;
                cursor: pointer;
            }
            .mm-color-value {
                font-family: monospace;
                color: rgba(255,255,255,0.8);
            }
        `;
        document.head.appendChild(style);
    }
}
