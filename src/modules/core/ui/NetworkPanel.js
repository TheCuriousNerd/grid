/**
 * NetworkPanel - all DOM/UI for the network module: the network window
 * (N key), the connection status widget, and the diagnostics window.
 *
 * Both windows go through the shared WindowManager (kinds 'network' and
 * 'network-diagnostics'), so they get the standard chrome, can be placed
 * into 3D space, and are rebuilt after reload. Live data (status, peers,
 * metrics) is re-rendered into every open copy — desktop and
 * placed-in-world — via document-wide class queries, mirroring ObjectsMenu.
 *
 * Pure presentation: state and logic live in NetworkManager (`this.net`),
 * which calls back into this class via thin delegation stubs.
 */
export class NetworkPanel {
    // Live module lookups (never cached): hot-swapped modules are always current.
    get ui() { return this.grid.modules.get('core.ui'); }
    get windowManager() { return this.ui?.windowManager; }

    constructor(networkManager) {
        this.net = networkManager;
        this.grid = networkManager.grid;
        this.statusWidget = null;
    }

    init() {

        this.injectStyles();
        this.createStatusWidget();
        this._applyWidgetSetting();

        this.windowManager?.registerKind?.('network', () => this._buildNetworkOptions());
        this.windowManager?.registerKind?.('network-diagnostics', () => this._buildDiagnosticsOptions());

        const input = this.grid.modules.get('core.input');
        if (input?.api) {
            input.api.bind('KeyN', 'toggleNetworkPanel');
            this._toggleHandler = () => this.toggle();
            input.api.on('toggleNetworkPanel', this._toggleHandler);
        }
    }

    destroy() {
        const input = this.grid.modules.get('core.input');
        if (input?.api && this._toggleHandler) {
            input.api.off('toggleNetworkPanel', this._toggleHandler);
            this._toggleHandler = null;
        }
        this.statusWidget?.remove();
        for (const win of [...(this.windowManager?.windows || [])]) {
            if (win.kind === 'network' || win.kind === 'network-diagnostics') win.close();
        }
    }

    // --- Network window (N key) ---

    toggle() {
        if (!this.windowManager) return;

        // N toggles the desktop copy only; copies placed into 3D space
        // (entityId set) stay parked in the world.
        const desktopWin = [...this.windowManager.windows].find(
            (w) => w.kind === 'network' && !w.entityId
        );
        if (desktopWin) {
            desktopWin.close();
            return;
        }

        this.windowManager.create({
            ...this._buildNetworkOptions(),
            x: 24,
            y: 24,
            kind: 'network',
            params: {}
        });
    }

    // Window-kind builder: returns create() options with live content.
    _buildNetworkOptions() {
        const content = document.createElement('div');
        content.className = 'gn-net-root';

        // Connection status + metrics
        const status = document.createElement('div');
        status.className = 'gn-conn-status';
        content.appendChild(status);
        this._renderStatusInto(status);

        // Discoverable toggle
        const toggleRow = document.createElement('div');
        toggleRow.className = 'gn-toggle-row';
        toggleRow.innerHTML = `
            <span>Discoverable</span>
            <label class="gn-toggle">
                <input type="checkbox" class="gn-discoverable-input" ${this.net.discoverable ? 'checked' : ''}>
                <span class="gn-toggle-slider"></span>
            </label>
        `;
        const toggle = toggleRow.querySelector('.gn-discoverable-input');
        toggle.onchange = async () => {
            await this.net.setDiscoverable(toggle.checked);
            // Keep every open copy's toggle in sync
            document.querySelectorAll('.gn-discoverable-input').forEach((el) => {
                el.checked = toggle.checked;
            });
        };
        content.appendChild(toggleRow);

        // Nearby peers
        const peersLabel = document.createElement('div');
        peersLabel.className = 'gn-section-label';
        peersLabel.textContent = 'Nearby peers';
        content.appendChild(peersLabel);

        const peerList = document.createElement('div');
        peerList.className = 'gn-peer-list';
        content.appendChild(peerList);
        this._renderPeerListInto(peerList);

        // Recent connections (hidden while empty)
        const recentSection = document.createElement('div');
        recentSection.className = 'gn-recent-section';
        content.appendChild(recentSection);
        this._renderRecentInto(recentSection);

        // Footer actions
        const footer = document.createElement('div');
        footer.className = 'gn-footer-row';

        const pill = (label, onClick) => {
            const el = document.createElement('div');
            el.className = 'gn-connection-pill';
            el.textContent = label;
            el.onclick = onClick;
            footer.appendChild(el);
        };
        pill('Retry', () => this.net.retryConnection());
        pill('Diagnostics', () => this.toggleDiagnostics(true));
        pill('Friends', () => this.toggleFriends());
        pill('Party', () => this.toggleParty());

        content.appendChild(footer);

        return { title: 'Network', content, width: 360 };
    }

    _renderStatusInto(el) {
        const status = this.net.connectionStatus;
        const health = this.net.connectionHealth;
        const metrics = this.net.metrics;

        const color = health === 'good' ? '#00e676' :
            health === 'unstable' ? '#ffb300' :
            (status === 'connecting' || status === 'reconnecting') ? '#ffb300' : '#ff5252';
        const label = health === 'good' ? 'Good' :
            health === 'unstable' ? 'Unstable' :
            status ? status.charAt(0).toUpperCase() + status.slice(1) : 'Unknown';
        const latencyText = metrics.latencyMs !== null ? `${metrics.latencyMs} ms` : '--';

        el.innerHTML = `
            <div class="gn-status-row">
                <div class="gn-status-dot" style="background:${color};box-shadow:0 0 8px ${color};"></div>
                <span class="gn-status-label">${label}</span>
            </div>
            <div class="gn-metrics-row">
                <div class="gn-metric"><span>Latency</span><strong>${latencyText}</strong></div>
                <div class="gn-metric"><span>Jitter</span><strong>${metrics.jitterMs ?? 0} ms</strong></div>
                <div class="gn-metric"><span>Packet loss</span><strong>${metrics.packetLoss ?? 0}%</strong></div>
            </div>
        `;
    }

    _renderPeerListInto(listEl) {
        listEl.innerHTML = '';

        if (!this.net.peers.length) {
            const empty = document.createElement('div');
            empty.className = 'gn-empty-state';
            empty.textContent = 'Scanning for devices...';
            listEl.appendChild(empty);
            return;
        }

        for (const peer of this.net.peers) {
            const row = document.createElement('div');
            row.className = 'gn-peer-item';
            row.style.cursor = 'context-menu';

            const info = document.createElement('div');
            info.className = 'gn-peer-info';

            const name = document.createElement('div');
            name.textContent = peer.name || 'Unknown User';
            name.className = 'gn-peer-name';
            info.appendChild(name);

            if (peer.machineId) {
                const location = document.createElement('div');
                location.className = 'gn-peer-machine';
                location.textContent = `ID: ${peer.machineId.substr(0, 6)}`;
                info.appendChild(location);
            }

            const actions = document.createElement('div');
            actions.className = 'gn-peer-actions';

            const pingBtn = document.createElement('button');
            pingBtn.textContent = 'Ping';
            pingBtn.className = 'gn-ping-btn';
            pingBtn.onclick = (e) => {
                e.stopPropagation();
                this.net._pingPeer(peer);
            };
            actions.appendChild(pingBtn);

            const quality = this.net.peerQuality.get(peer.id);
            if (quality) {
                actions.appendChild(this.renderQualityBadge(quality.quality));
            }

            row.addEventListener('contextmenu', (e) => {
                e.preventDefault();
                e.stopPropagation();
                this.showPeerContextMenu(e.clientX, e.clientY, peer);
            });

            row.appendChild(info);
            row.appendChild(actions);
            listEl.appendChild(row);
        }
    }

    _renderRecentInto(sectionEl) {
        sectionEl.innerHTML = '';

        const recent = this.net.getRecentConnections?.() || [];
        if (!recent.length) return;

        const label = document.createElement('div');
        label.className = 'gn-section-label';
        label.textContent = `Recent connections (${recent.length})`;
        sectionEl.appendChild(label);

        const list = document.createElement('div');
        list.className = 'gn-peer-list';

        recent.forEach((entry) => {
            const row = document.createElement('div');
            row.className = 'gn-peer-item';
            row.style.cursor = 'context-menu';

            const info = document.createElement('div');
            info.className = 'gn-peer-info';

            const name = document.createElement('div');
            name.textContent = entry.name || 'Unknown';
            name.className = 'gn-peer-name';
            info.appendChild(name);

            const seen = document.createElement('div');
            seen.className = 'gn-peer-machine';
            seen.textContent = this._formatTimeAgo(new Date(entry.lastSeen));
            info.appendChild(seen);

            const enterBtn = document.createElement('button');
            enterBtn.textContent = 'Enter Layer';
            enterBtn.className = 'gn-ping-btn';
            enterBtn.onclick = async (e) => {
                e.stopPropagation();
                const spaces = this.grid.modules.get('core.spaces');
                if (spaces?.api?.enterUserLayer) {
                    await spaces.api.enterUserLayer(entry.publicKey, 0);
                }
            };

            row.addEventListener('contextmenu', (e) => {
                e.preventDefault();
                e.stopPropagation();
                this.showPeerContextMenu(e.clientX, e.clientY, entry);
            });

            row.appendChild(info);
            row.appendChild(enterBtn);
            list.appendChild(row);
        });

        sectionEl.appendChild(list);
    }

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

    // --- Live refresh (called by NetworkManager delegation stubs) ---

    renderPeerList() {
        document.querySelectorAll('.gn-net-root').forEach((root) => {
            const peerList = root.querySelector(':scope > .gn-peer-list');
            if (peerList) this._renderPeerListInto(peerList);
            const recentSection = root.querySelector('.gn-recent-section');
            if (recentSection) this._renderRecentInto(recentSection);
        });
    }

    updateStatusWidget() {
        if (this.statusWidget) {
            const dot = this.statusWidget.querySelector('.gn-widget-dot');
            const sub = this.statusWidget.querySelector('.gn-widget-sub');

            let color = '#00e676';
            let text = 'Good connection';

            if (this.net.connectionStatus === 'reconnecting' || this.net.connectionStatus === 'connecting') {
                color = '#ffb300';
                if (this.net.nextReconnectAt) {
                    const seconds = Math.max(0, Math.round((this.net.nextReconnectAt - Date.now()) / 1000));
                    text = `Retrying in ${seconds}s`;
                } else {
                    text = 'Reconnecting...';
                }
            } else if (this.net.connectionStatus === 'unstable' || this.net.connectionHealth === 'unstable') {
                color = '#ff9800';
                text = 'Unstable link';
            } else if (this.net.connectionStatus === 'disconnected') {
                color = '#ef4444';
                text = 'Disconnected';
            } else if (this.net.metrics.latencyMs !== null) {
                text = `${this.net.metrics.latencyMs} ms, ${this.net.metrics.packetLoss}% loss`;
            }

            dot.style.background = color;
            dot.style.boxShadow = `0 0 10px ${color}`;
            sub.textContent = text;
        }

        // Mirror status into every open network window.
        document.querySelectorAll('.gn-conn-status').forEach((el) => this._renderStatusInto(el));
    }

    renderDiagnostics() {
        document.querySelectorAll('.gn-diag-root').forEach((root) => this._renderDiagnosticsInto(root));
    }

    // --- Status widget (top of screen) ---

    createStatusWidget() {
        if (!this.ui?.api || this.statusWidget) return;

        this.statusWidget = document.createElement('div');
        this.statusWidget.className = 'gn-status-widget';
        this.statusWidget.innerHTML = `
            <div class="gn-widget-dot"></div>
            <div class="gn-widget-text">
                <div class="gn-widget-title">Network</div>
                <div class="gn-widget-sub">Connecting...</div>
            </div>
            <div class="gn-widget-actions">
                <button class="gn-widget-btn primary" id="gn-retry-now">Retry</button>
                <button class="gn-widget-btn" id="gn-open-diagnostics">Details</button>
            </div>
        `;

        this.statusWidget.querySelector('#gn-open-diagnostics').onclick = () => this.toggleDiagnostics(true);
        this.statusWidget.querySelector('#gn-retry-now').onclick = () => this.net.retryConnection();

        this.ui.api.addElement(this.statusWidget);
        this.updateStatusWidget();
    }

    // Visibility follows the 'showNetworkWidget' user setting (Settings →
    // Widgets, default on): applied once at boot, then live on toggle.
    _applyWidgetSetting() {
        const storage = this.grid.modules.get('core.storage');
        storage?.api?.getUserSettings?.().then((settings) => {
            this.setWidgetVisible(settings?.showNetworkWidget !== false);
        }).catch(() => {});

        this.grid.modules.on('settings:changed', ({ key, value }) => {
            if (key === 'showNetworkWidget') this.setWidgetVisible(value);
        });
    }

    setWidgetVisible(visible) {
        if (this.statusWidget) {
            this.statusWidget.style.display = visible ? '' : 'none';
        }
    }

    // --- Diagnostics window ---

    toggleDiagnostics(show) {
        if (!this.windowManager) return;

        const existing = [...this.windowManager.windows].find(
            (w) => w.kind === 'network-diagnostics' && !w.entityId
        );
        const shouldShow = show ?? !existing;

        if (!shouldShow) {
            existing?.close();
            return;
        }

        if (existing) {
            // Already open: refresh and bring to front.
            existing.el.style.zIndex = `${++this.windowManager.zCounter}`;
            this.renderDiagnostics();
            return;
        }

        this.windowManager.create({
            ...this._buildDiagnosticsOptions(),
            x: Math.max(24, Math.round(window.innerWidth / 2 - 260)),
            y: 80,
            kind: 'network-diagnostics',
            params: {}
        });
    }

    _buildDiagnosticsOptions() {
        const content = document.createElement('div');
        content.className = 'gn-diag-root';
        content.innerHTML = `
            <div class="gn-d-grid">
                <div class="gn-d-card">
                    <div class="gn-d-label">Latency</div>
                    <div class="gn-d-value gn-m-latency">--</div>
                </div>
                <div class="gn-d-card">
                    <div class="gn-d-label">Jitter</div>
                    <div class="gn-d-value gn-m-jitter">--</div>
                </div>
                <div class="gn-d-card">
                    <div class="gn-d-label">Packet Loss</div>
                    <div class="gn-d-value gn-m-loss">--</div>
                </div>
                <div class="gn-d-card">
                    <div class="gn-d-label">Reconnect Attempts</div>
                    <div class="gn-d-value gn-m-reconnects">0</div>
                </div>
            </div>
            <div class="gn-d-actions">
                <button class="gn-widget-btn primary gn-d-retry">Retry now</button>
                <button class="gn-widget-btn gn-d-export">Export log</button>
            </div>
            <div class="gn-d-card">
                <div class="gn-d-label">Recent events</div>
                <div class="gn-log-list"></div>
            </div>
        `;

        content.querySelector('.gn-d-retry').onclick = () => this.net.retryConnection();
        content.querySelector('.gn-d-export').onclick = () => this.exportDiagnostics();

        this._renderDiagnosticsInto(content);

        return { title: 'Network Diagnostics', content, width: 520 };
    }

    _renderDiagnosticsInto(root) {
        const latency = root.querySelector('.gn-m-latency');
        const jitter = root.querySelector('.gn-m-jitter');
        const loss = root.querySelector('.gn-m-loss');
        const reconnects = root.querySelector('.gn-m-reconnects');
        const logList = root.querySelector('.gn-log-list');

        if (latency) latency.textContent = this.net.metrics.latencyMs !== null ? `${this.net.metrics.latencyMs} ms` : '--';
        if (jitter) jitter.textContent = `${this.net.metrics.jitterMs} ms`;
        if (loss) loss.textContent = `${this.net.metrics.packetLoss}%`;
        if (reconnects) reconnects.textContent = `${this.net.metrics.reconnectAttempts}`;

        if (logList) {
            logList.innerHTML = '';
            this.net.diagnosticsLog.slice(0, 30).forEach(entry => {
                const item = document.createElement('div');
                item.className = 'gn-log-item';
                const parts = [];
                if (entry.message) parts.push(entry.message);
                if (entry.reason) parts.push(entry.reason);
                if (entry.delay) parts.push(`retry in ${Math.round(entry.delay / 1000)}s`);
                if (entry.code) parts.push(`code ${entry.code}`);
                const summary = parts.join(' • ') || entry.type;
                item.innerHTML = `
                    <div class="gn-log-meta">
                        <span>${new Date(entry.timestamp).toLocaleTimeString()}</span>
                        <span>${entry.type}</span>
                    </div>
                    <div class="gn-log-message">${summary}</div>
                `;
                logList.appendChild(item);
            });
        }
    }

    exportDiagnostics() {
        const payload = {
            exportedAt: new Date().toISOString(),
            metrics: { ...this.net.metrics, health: this.net.connectionHealth },
            events: this.net.diagnosticsLog
        };
        const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'network-diagnostics.json';
        a.click();
        URL.revokeObjectURL(url);
    }

    // --- Shared helpers ---

    toggleFriends() {
        const ui = this.grid.modules.get('core.ui');
        if (ui?.friendsList) {
            ui.friendsList.toggle();
        }
    }

    toggleParty() {
        const ui = this.grid.modules.get('core.ui');
        if (ui?.partyHUD) {
            ui.partyHUD.toggle();
        }
    }

    renderQualityBadge(level) {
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

    // Show context menu for a peer
    showPeerContextMenu(x, y, peer) {
        if (!this.ui?.api?.showContextMenu) return;

        const { menuItems, publicKey } = this.net.buildPeerContextMenu(peer);
        this.ui.api.showContextMenu(x, y, menuItems, { peer, publicKey });
    }

    injectStyles() {
        if (document.getElementById('grid-network-styles')) return;

        const style = document.createElement('style');
        style.id = 'grid-network-styles';
        style.textContent = `
            @import url('https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600&display=swap');

            .gn-net-root {
                display: flex;
                flex-direction: column;
                font-family: 'Inter', system-ui, sans-serif;
            }

            .gn-status-row {
                display: flex;
                align-items: center;
                gap: 10px;
            }

            .gn-status-dot {
                width: 10px;
                height: 10px;
                border-radius: 50%;
            }

            .gn-status-label {
                font-weight: 600;
                font-size: 14px;
            }

            .gn-metrics-row {
                display: flex;
                gap: 8px;
                margin: 10px 0 2px 0;
            }

            .gn-metric {
                flex: 1;
                background: rgba(255, 255, 255, 0.04);
                border: 1px solid rgba(255, 255, 255, 0.08);
                border-radius: 10px;
                padding: 8px;
            }

            .gn-metric span {
                display: block;
                font-size: 10px;
                color: rgba(255, 255, 255, 0.6);
                margin-bottom: 4px;
            }

            .gn-metric strong {
                font-size: 13px;
                color: #fff;
            }

            .gn-section-label {
                font-size: 10px;
                text-transform: uppercase;
                letter-spacing: 1px;
                color: rgba(255, 255, 255, 0.4);
                margin: 12px 0 8px 0;
            }

            .gn-peer-list {
                display: flex;
                flex-direction: column;
                gap: 8px;
                min-height: 40px;
                max-height: 180px;
                overflow-y: auto;
                overscroll-behavior: contain;
                scrollbar-width: thin;
                scrollbar-color: rgba(255, 255, 255, 0.15) transparent;
            }

            .gn-peer-list::-webkit-scrollbar {
                width: 6px;
            }

            .gn-peer-list::-webkit-scrollbar-thumb {
                background: rgba(255, 255, 255, 0.15);
                border-radius: 3px;
            }

            .gn-peer-item {
                display: flex;
                align-items: center;
                justify-content: space-between;
                padding: 10px 12px;
                background: rgba(255, 255, 255, 0.03);
                border: 1px solid rgba(255, 255, 255, 0.05);
                border-radius: 12px;
                transition: all 0.2s ease;
                animation: gn-slide-in 0.3s cubic-bezier(0.2, 0.8, 0.2, 1) forwards;
            }

            .gn-peer-item:hover {
                background: rgba(255, 255, 255, 0.08);
                border-color: rgba(255, 255, 255, 0.15);
            }

            .gn-peer-info {
                display: flex;
                flex-direction: column;
                gap: 2px;
            }

            .gn-peer-name {
                font-weight: 500;
                font-size: 13px;
                color: #fff;
            }

            .gn-peer-machine {
                font-size: 10px;
                color: rgba(255, 255, 255, 0.4);
                font-family: 'Monaco', monospace;
            }

            .gn-peer-actions {
                display: flex;
                align-items: center;
                gap: 8px;
            }

            .gn-ping-btn {
                background: rgba(99, 102, 241, 0.1);
                color: #818cf8;
                border: 1px solid rgba(99, 102, 241, 0.2);
                padding: 6px 12px;
                border-radius: 8px;
                font-size: 11px;
                font-weight: 600;
                cursor: pointer;
                transition: all 0.2s ease;
            }

            .gn-ping-btn:hover {
                background: rgba(99, 102, 241, 0.25);
                color: #a5b4fc;
                transform: scale(1.05);
                box-shadow: 0 0 12px rgba(99, 102, 241, 0.2);
            }

            .gn-ping-btn:active {
                transform: scale(0.95);
            }

            .gn-empty-state {
                text-align: center;
                padding: 20px;
                color: rgba(255, 255, 255, 0.2);
                font-size: 12px;
                font-style: italic;
                background: rgba(255, 255, 255, 0.01);
                border-radius: 8px;
                border: 1px dashed rgba(255, 255, 255, 0.05);
            }

            @keyframes gn-slide-in {
                from { opacity: 0; transform: translateY(10px); }
                to { opacity: 1; transform: translateY(0); }
            }

            .gn-toggle-row {
                display: flex;
                justify-content: space-between;
                align-items: center;
                padding: 12px 0;
                margin-top: 4px;
                border-bottom: 1px solid rgba(255,255,255,0.1);
            }
            .gn-toggle-row span {
                font-size: 13px;
                color: rgba(255,255,255,0.8);
            }
            .gn-toggle {
                position: relative;
                display: inline-block;
                width: 40px;
                height: 22px;
            }
            .gn-toggle input {
                opacity: 0;
                width: 0;
                height: 0;
            }
            .gn-toggle-slider {
                position: absolute;
                cursor: pointer;
                top: 0; left: 0; right: 0; bottom: 0;
                background: rgba(255,255,255,0.1);
                border-radius: 22px;
                transition: 0.3s;
            }
            .gn-toggle-slider:before {
                position: absolute;
                content: "";
                height: 16px;
                width: 16px;
                left: 3px;
                bottom: 3px;
                background: #fff;
                border-radius: 50%;
                transition: 0.3s;
            }
            .gn-toggle input:checked + .gn-toggle-slider {
                background: #6366f1;
            }
            .gn-toggle input:checked + .gn-toggle-slider:before {
                transform: translateX(18px);
            }

            .gn-footer-row {
                display: flex;
                gap: 8px;
                flex-wrap: wrap;
                margin-top: 12px;
            }

            .gn-connection-pill {
                padding: 8px 12px;
                background: rgba(99, 102, 241, 0.1);
                border: 1px solid rgba(99, 102, 241, 0.3);
                color: #c7d2fe;
                border-radius: 999px;
                font-size: 11px;
                cursor: pointer;
                transition: all 0.2s ease;
            }

            .gn-connection-pill:hover {
                background: rgba(99, 102, 241, 0.2);
                box-shadow: 0 4px 16px rgba(99, 102, 241, 0.25);
            }

            .gn-status-widget {
                position: absolute;
                top: 20px;
                left: 50%;
                transform: translateX(-50%);
                background: rgba(12, 12, 18, 0.85);
                border: 1px solid rgba(255, 255, 255, 0.08);
                border-radius: 12px;
                padding: 10px 14px;
                display: flex;
                align-items: center;
                gap: 10px;
                color: #fff;
                font-family: 'Inter', sans-serif;
                backdrop-filter: blur(16px);
                box-shadow: 0 10px 30px rgba(0, 0, 0, 0.35);
            }

            .gn-widget-dot {
                width: 10px;
                height: 10px;
                border-radius: 50%;
                box-shadow: 0 0 10px currentColor;
            }

            .gn-widget-text {
                display: flex;
                flex-direction: column;
                gap: 2px;
            }

            .gn-widget-title {
                font-size: 12px;
                font-weight: 700;
                letter-spacing: 0.3px;
            }

            .gn-widget-sub {
                font-size: 11px;
                color: rgba(255, 255, 255, 0.7);
            }

            .gn-widget-actions {
                margin-left: auto;
                display: flex;
                gap: 8px;
            }

            .gn-widget-btn {
                border: 1px solid rgba(255, 255, 255, 0.15);
                background: rgba(255, 255, 255, 0.04);
                color: #fff;
                font-size: 11px;
                padding: 6px 10px;
                border-radius: 8px;
                cursor: pointer;
                transition: all 0.2s ease;
            }

            .gn-widget-btn.primary {
                background: linear-gradient(135deg, #6366f1, #8b5cf6);
                border: none;
            }

            .gn-widget-btn:hover {
                transform: translateY(-1px);
                box-shadow: 0 6px 18px rgba(0, 0, 0, 0.25);
            }

            .gn-diag-root {
                display: flex;
                flex-direction: column;
                gap: 12px;
                font-family: 'Inter', system-ui, sans-serif;
            }

            .gn-d-grid {
                display: grid;
                grid-template-columns: repeat(2, minmax(0, 1fr));
                gap: 10px;
            }

            .gn-d-card {
                background: rgba(255, 255, 255, 0.03);
                border: 1px solid rgba(255, 255, 255, 0.06);
                border-radius: 12px;
                padding: 12px;
                color: #fff;
            }

            .gn-d-label {
                font-size: 11px;
                text-transform: uppercase;
                letter-spacing: 0.4px;
                color: rgba(255, 255, 255, 0.6);
            }

            .gn-d-value {
                font-size: 18px;
                font-weight: 700;
            }

            .gn-d-actions {
                display: flex;
                gap: 10px;
            }

            .gn-log-list {
                max-height: 220px;
                overflow-y: auto;
                display: flex;
                flex-direction: column;
                gap: 8px;
                margin-top: 8px;
            }

            .gn-log-item {
                background: rgba(255, 255, 255, 0.03);
                border: 1px solid rgba(255, 255, 255, 0.05);
                border-radius: 10px;
                padding: 10px;
            }

            .gn-log-meta {
                font-size: 11px;
                color: rgba(255, 255, 255, 0.6);
                display: flex;
                justify-content: space-between;
            }

            .gn-log-message {
                margin-top: 4px;
                font-size: 12px;
                color: #fff;
            }

            .gn-quality-bars {
                display: flex;
                gap: 3px;
                align-items: flex-end;
            }

            .gn-quality-bar {
                width: 6px;
                border-radius: 2px;
                background: rgba(255, 255, 255, 0.2);
                transition: height 0.2s ease, background 0.2s ease;
            }
        `;
        document.head.appendChild(style);
    }
}
