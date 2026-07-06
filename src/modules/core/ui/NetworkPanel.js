/**
 * NetworkPanel - all DOM/UI for the network module: the peer list panel
 * (N key), the connection status widget, and the diagnostics modal.
 *
 * Pure presentation: state and logic live in NetworkManager (`this.net`),
 * which calls back into this class via thin delegation stubs.
 */
export class NetworkPanel {
    constructor(networkManager) {
        this.net = networkManager;
        this.grid = networkManager.grid;
        this.ui = null;
        this.panel = null;
        this.listContainer = null;
        this.statusWidget = null;
        this.diagnosticsModal = null;
        this.visible = false;
        this.onKeyDown = this.onKeyDown.bind(this);
    }

    init() {
        this.ui = this.grid.modules.get('core.ui');
        this.createPanel();
        this.createStatusWidget();
        this.createDiagnosticsModal();
        window.addEventListener('keydown', this.onKeyDown);
    }

    destroy() {
        window.removeEventListener('keydown', this.onKeyDown);
        this.panel?.remove();
        this.statusWidget?.remove();
        this.diagnosticsModal?.remove();
    }

    createPanel() {
        if (!this.ui?.api) return;

        this.injectStyles();

        this.panel = document.createElement('div');
        this.panel.id = 'network-panel';
        this.panel.className = 'grid-network-panel';

        // Hide by default
        this.panel.style.display = 'none';

        // Header Section
        const header = document.createElement('div');
        header.className = 'gn-header';

        const titleGroup = document.createElement('div');
        titleGroup.style.display = 'flex';
        titleGroup.style.alignItems = 'center';
        titleGroup.style.gap = '8px';

        const icon = document.createElement('div');
        icon.className = 'gn-status-dot';

        const title = document.createElement('div');
        title.textContent = 'Grid Network';
        title.className = 'gn-title';

        titleGroup.appendChild(icon);
        titleGroup.appendChild(title);

        const closeHint = document.createElement('div');
        closeHint.textContent = 'N';
        closeHint.className = 'gn-key-hint';

        header.appendChild(titleGroup);
        header.appendChild(closeHint);

        // Content Section
        const content = document.createElement('div');
        content.className = 'gn-content';

        const description = document.createElement('div');
        description.textContent = 'Nearby peers on your local network.';
        description.className = 'gn-description';

        // Discoverable toggle section
        const toggleRow = document.createElement('div');
        toggleRow.className = 'gn-toggle-row';
        toggleRow.innerHTML = `
            <span>Discoverable</span>
            <label class="gn-toggle">
                <input type="checkbox" id="discoverable-toggle-panel" ${this.net.discoverable ? 'checked' : ''}>
                <span class="gn-toggle-slider"></span>
            </label>
        `;

        this.listContainer = document.createElement('div');
        this.listContainer.className = 'gn-peer-list';

        content.appendChild(description);
        content.appendChild(toggleRow);
        content.appendChild(this.listContainer);

        const footer = document.createElement('div');
        footer.className = 'gn-footer-row';

        const diagBtn = document.createElement('div');
        diagBtn.className = 'gn-connection-pill';
        diagBtn.textContent = 'Diagnostics';
        diagBtn.onclick = () => this.toggleDiagnostics(true);

        const friendsBtn = document.createElement('div');
        friendsBtn.className = 'gn-connection-pill';
        friendsBtn.textContent = 'Friends';
        friendsBtn.onclick = () => this.toggleFriends();

        const partyBtn = document.createElement('div');
        partyBtn.className = 'gn-connection-pill';
        partyBtn.textContent = 'Party';
        partyBtn.onclick = () => this.toggleParty();

        footer.appendChild(diagBtn);
        footer.appendChild(friendsBtn);
        footer.appendChild(partyBtn);
        content.appendChild(footer);

        this.panel.appendChild(header);
        this.panel.appendChild(content);

        this.ui.api.addElement(this.panel);
        this.renderPeerList();

        // Set up toggle listener
        const toggle = toggleRow.querySelector('#discoverable-toggle-panel');
        // Sync toggle state with already-loaded discoverable value
        toggle.checked = this.net.discoverable;
        toggle.onchange = async () => {
            await this.net.setDiscoverable(toggle.checked);
        };
    }

    injectStyles() {
        if (document.getElementById('grid-network-styles')) return;

        const style = document.createElement('style');
        style.id = 'grid-network-styles';
        style.textContent = `
            @import url('https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600&display=swap');

            .grid-network-panel {
                position: absolute;
                top: 24px;
                left: 24px;
                width: 360px;
                background: rgba(18, 18, 24, 0.75);
                backdrop-filter: blur(20px) saturate(180%);
                -webkit-backdrop-filter: blur(20px) saturate(180%);
                border: 1px solid rgba(255, 255, 255, 0.1);
                border-radius: 16px;
                box-shadow: 0 8px 32px rgba(0, 0, 0, 0.4);
                font-family: 'Inter', sans-serif;
                color: #fff;
                overflow: hidden;
                opacity: 0;
                transform: translateY(-10px) scale(0.98);
                transition: opacity 0.3s cubic-bezier(0.4, 0, 0.2, 1), 
                            transform 0.3s cubic-bezier(0.4, 0, 0.2, 1);
                z-index: 9999;
                pointer-events: auto;
            }

            .grid-network-panel.visible {
                opacity: 1;
                transform: translateY(0) scale(1);
            }

            .gn-header {
                padding: 16px 20px;
                background: rgba(255, 255, 255, 0.03);
                border-bottom: 1px solid rgba(255, 255, 255, 0.06);
                display: flex;
                justify-content: space-between;
                align-items: center;
            }

            .gn-status-dot {
                width: 8px;
                height: 8px;
                background: #00e676; /* Green for online */
                border-radius: 50%;
                box-shadow: 0 0 8px rgba(0, 230, 118, 0.4);
            }

            .gn-title {
                font-weight: 600;
                font-size: 14px;
                letter-spacing: 0.5px;
                color: rgba(255, 255, 255, 0.9);
            }

            .gn-key-hint {
                font-size: 10px;
                font-weight: 700;
                background: rgba(255, 255, 255, 0.1);
                padding: 2px 6px;
                border-radius: 4px;
                color: rgba(255, 255, 255, 0.5);
                border: 1px solid rgba(255, 255, 255, 0.05);
            }

            .gn-content {
                padding: 16px;
            }

            .gn-description {
                font-size: 12px;
                color: rgba(255, 255, 255, 0.4);
                margin-bottom: 12px;
            }

            .gn-peer-list {
                display: flex;
                flex-direction: column;
                gap: 8px;
                min-height: 40px;
            }

            .gn-peer-item {
                display: flex;
                align-items: center;
                justify-content: space-between;
                padding: 12px;
                background: rgba(255, 255, 255, 0.03);
                border: 1px solid rgba(255, 255, 255, 0.05);
                border-radius: 12px;
                transition: all 0.2s ease;
                animation: gn-slide-in 0.3s cubic-bezier(0.2, 0.8, 0.2, 1) forwards;
            }

            .gn-peer-item:hover {
                background: rgba(255, 255, 255, 0.08);
                border-color: rgba(255, 255, 255, 0.15);
                transform: translateX(4px);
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
                margin-bottom: 12px;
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
                justify-content: flex-end;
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

            .gn-diagnostics {
                position: fixed;
                inset: 0;
                display: none;
                align-items: center;
                justify-content: center;
                z-index: 10000;
            }

            .gn-diagnostics.visible {
                display: flex;
            }

            .gn-d-overlay {
                position: absolute;
                inset: 0;
                background: rgba(0, 0, 0, 0.65);
                backdrop-filter: blur(6px);
            }

            .gn-d-panel {
                position: relative;
                width: 520px;
                max-height: 80vh;
                background: rgba(18, 18, 28, 0.95);
                border: 1px solid rgba(255, 255, 255, 0.08);
                border-radius: 16px;
                padding: 20px;
                box-shadow: 0 12px 40px rgba(0, 0, 0, 0.45);
                display: flex;
                flex-direction: column;
                gap: 12px;
                overflow: hidden;
            }

            .gn-d-header {
                display: flex;
                justify-content: space-between;
                align-items: center;
                color: #fff;
            }

            .gn-d-title {
                font-size: 16px;
                font-weight: 700;
            }

            .gn-d-close {
                background: transparent;
                border: none;
                color: #fff;
                font-size: 18px;
                cursor: pointer;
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

    renderPeerList() {
        if (!this.listContainer) return;

        this.listContainer.innerHTML = '';

        if (!this.net.peers.length) {
            const empty = document.createElement('div');
            empty.className = 'gn-empty-state';
            empty.textContent = 'Scanning for devices...';
            this.listContainer.appendChild(empty);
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

            // Location Indicator
            if (peer.machineId) {
                const location = document.createElement('div');
                location.className = 'gn-peer-machine';
                // TODO: Add " (This Machine)" if matches self
                location.textContent = `ID: ${peer.machineId.substr(0, 6)}`;
                info.appendChild(location);
            }

            const actions = document.createElement('div');

            const pingBtn = document.createElement('button');
            pingBtn.textContent = 'Ping';
            pingBtn.className = 'gn-ping-btn';
            pingBtn.onclick = (e) => {
                e.stopPropagation(); // Prevent row click
                this.net._pingPeer(peer);
            };

            actions.appendChild(pingBtn);

            const quality = this.net.peerQuality.get(peer.id);
            if (quality) {
                const indicator = this.renderQualityBadge(quality.quality);
                actions.appendChild(indicator);
            }

            // Right-click for context menu
            row.addEventListener('contextmenu', (e) => {
                e.preventDefault();
                e.stopPropagation();
                this.showPeerContextMenu(e.clientX, e.clientY, peer);
            });

            row.appendChild(info);
            row.appendChild(actions);

            this.listContainer.appendChild(row);
        }
    }

    onKeyDown(event) {
        if (event.code === 'KeyN' && !event.repeat) {
            event.preventDefault();
            this.toggle();
        }
    }

    toggle() {
        if (!this.panel) return;

        this.visible = !this.visible;

        if (this.visible) {
            this.panel.style.display = 'block'; // Ensure block before fading in
            // Small delay to allow display change to register before opacity transition
            requestAnimationFrame(() => {
                this.panel.classList.add('visible');
            });
            this.renderPeerList();
        } else {
            this.panel.classList.remove('visible');
            // Wait for transition to finish before display: none
            setTimeout(() => {
                if (!this.visible) this.panel.style.display = 'none';
            }, 300);
        }
    }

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

    createDiagnosticsModal() {
        if (!this.ui?.api || this.diagnosticsModal) return;

        this.diagnosticsModal = document.createElement('div');
        this.diagnosticsModal.className = 'gn-diagnostics';
        this.diagnosticsModal.innerHTML = `
            <div class="gn-d-overlay"></div>
            <div class="gn-d-panel">
                <div class="gn-d-header">
                    <div class="gn-d-title">Network Diagnostics</div>
                    <button class="gn-d-close">&times;</button>
                </div>
                <div class="gn-d-grid">
                    <div class="gn-d-card">
                        <div class="gn-d-label">Latency</div>
                        <div class="gn-d-value" id="gn-m-latency">--</div>
                    </div>
                    <div class="gn-d-card">
                        <div class="gn-d-label">Jitter</div>
                        <div class="gn-d-value" id="gn-m-jitter">--</div>
                    </div>
                    <div class="gn-d-card">
                        <div class="gn-d-label">Packet Loss</div>
                        <div class="gn-d-value" id="gn-m-loss">--</div>
                    </div>
                    <div class="gn-d-card">
                        <div class="gn-d-label">Reconnect Attempts</div>
                        <div class="gn-d-value" id="gn-m-reconnects">0</div>
                    </div>
                </div>
                <div class="gn-d-actions">
                    <button class="gn-widget-btn primary" id="gn-d-retry">Retry now</button>
                    <button class="gn-widget-btn" id="gn-d-export">Export log</button>
                </div>
                <div class="gn-d-card">
                    <div class="gn-d-label">Recent events</div>
                    <div class="gn-log-list" id="gn-log-list"></div>
                </div>
            </div>
        `;

        this.diagnosticsModal.querySelector('.gn-d-close').onclick = () => this.toggleDiagnostics(false);
        this.diagnosticsModal.querySelector('.gn-d-overlay').onclick = () => this.toggleDiagnostics(false);
        this.diagnosticsModal.querySelector('#gn-d-retry').onclick = () => this.net.retryConnection();
        this.diagnosticsModal.querySelector('#gn-d-export').onclick = () => this.exportDiagnostics();

        this.ui.api.addElement(this.diagnosticsModal);
        this.renderDiagnostics();
    }

    toggleDiagnostics(show) {
        if (!this.diagnosticsModal) return;
        const shouldShow = show ?? !this.diagnosticsModal.classList.contains('visible');
        this.diagnosticsModal.classList.toggle('visible', shouldShow);
        if (shouldShow) this.renderDiagnostics();
    }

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

    updateStatusWidget() {
        if (!this.statusWidget) return;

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

    renderDiagnostics() {
        if (!this.diagnosticsModal) return;

        const latency = this.diagnosticsModal.querySelector('#gn-m-latency');
        const jitter = this.diagnosticsModal.querySelector('#gn-m-jitter');
        const loss = this.diagnosticsModal.querySelector('#gn-m-loss');
        const reconnects = this.diagnosticsModal.querySelector('#gn-m-reconnects');
        const logList = this.diagnosticsModal.querySelector('#gn-log-list');

        latency.textContent = this.net.metrics.latencyMs !== null ? `${this.net.metrics.latencyMs} ms` : '--';
        jitter.textContent = `${this.net.metrics.jitterMs} ms`;
        loss.textContent = `${this.net.metrics.packetLoss}%`;
        reconnects.textContent = `${this.net.metrics.reconnectAttempts}`;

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
}
