export class NetworkManager {
    constructor(grid) {
        this.grid = grid;
        this.ui = null;
        this.users = null;
        this.crypto = null;
        this.panel = null;
        this.listContainer = null;
        this.visible = false;

        this.ws = null;
        this.clientId = null;
        this.peers = []; // Array of { id, name, status, publicKey, etc }
        this.discoverable = true; // Whether this client is discoverable by others
        this.verifiedPeers = new Map(); // peerId -> publicKey (cached verified keys)

        // Event listeners for network events
        this.eventListeners = new Map(); // event -> Set<callback>

        this.onKeyDown = this.onKeyDown.bind(this);
    }

    async init() {
        this.ui = this.grid.modules.get('core.ui');
        this.users = this.grid.modules.get('core.users');
        this.crypto = this.grid.modules.get('core.crypto');

        this._connect();
        this._createPanel();

        window.addEventListener('keydown', this.onKeyDown);
    }


    _connect() {
        const params = new URLSearchParams(window.location.search);
        const port = params.get('serverPort') || 312;

        // TODO: Make host configurable
        this.ws = new WebSocket(`ws://localhost:${port}`);


        this.ws.onopen = () => {
            console.log('Connected to Grid Network');
            this._identify();
        };

        this.ws.onmessage = (event) => {
            try {
                const msg = JSON.parse(event.data);
                this._handleMessage(msg);
            } catch (err) {
                console.error('Network error:', err);
            }
        };

        this.ws.onclose = () => {
            console.log('Disconnected from Grid Network');
            this.peers = [];
            this._renderPeerList();
            // Simple reconnect logic could go here
            setTimeout(() => this._connect(), 5000);
        };
    }

    _identify() {
        const currentUser = this.users?.api?.getCurrentUser?.() || { name: 'Unknown', status: 'Online' };
        const publicKey = this.crypto?.api?.getPublicKey?.() || null;

        this.send({
            type: 'identify',
            payload: {
                ...currentUser,
                publicKey: publicKey
            }
        });
    }

    send(msg) {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            this.ws.send(JSON.stringify(msg));
        }
    }

    // Send a signed message (for important communications)
    async sendSigned(type, payload) {
        if (!this.crypto) {
            console.warn('[Network] Crypto module not available, sending unsigned');
            this.send({ type, payload });
            return;
        }

        const messageData = {
            type,
            payload,
            timestamp: Date.now()
        };

        const signed = await this.crypto.api.sign(messageData);
        this.send({
            type: 'signed-message',
            data: signed.data,
            signature: signed.signature,
            signer: signed.signer
        });
    }

    // Broadcast a signed message to all peers
    async broadcastSigned(type, payload) {
        if (!this.crypto) {
            console.warn('[Network] Crypto module not available, sending unsigned');
            this.broadcast({ type, payload });
            return;
        }

        const messageData = {
            type,
            payload,
            timestamp: Date.now()
        };

        const signed = await this.crypto.api.sign(messageData);
        this.send({
            type: 'broadcast',
            data: {
                signed: true,
                data: signed.data,
                signature: signed.signature,
                signer: signed.signer
            }
        });
    }

    // Verify a signed message
    async _verifySignedMessage(msg) {
        if (!this.crypto) {
            console.warn('[Network] Crypto module not available, cannot verify');
            return { verified: false, data: msg.data };
        }

        const verified = await this.crypto.api.verify({
            data: msg.data,
            signature: msg.signature,
            signer: msg.signer
        });

        if (verified) {
            // Cache the verified public key
            this.verifiedPeers.set(msg.signer, true);
        }

        return { verified, data: msg.data, signer: msg.signer };
    }

    getVerifiedPeers() {
        return Array.from(this.verifiedPeers.keys());
    }

    isPeerVerified(publicKey) {
        return this.verifiedPeers.has(publicKey);
    }

    async _handleMessage(msg) {
        console.log('Network Message Received:', msg);
        const ui = this.ui?.api;

        switch (msg.type) {
            case 'welcome':
                this.clientId = msg.payload.id;
                this.peers = msg.payload.peers;
                this._updateRemoteUsers();
                this._renderPeerList();
                if (ui?.showNotification) ui.showNotification('Joined Network');
                this._emit('connected', { clientId: this.clientId, peers: this.peers });
                break;

            case 'peer-joined':
                // Check if already exists to avoid dupes (though server shouldn't send dupes)
                if (!this.peers.find(p => p.id === msg.payload.id)) {
                    this.peers.push(msg.payload);
                    this._updateRemoteUsers();
                    this._renderPeerList();
                    if (ui?.showNotification) ui.showNotification(`${msg.payload.name} joined`);
                    this._emit('peer-joined', msg.payload);
                }
                break;

            case 'peer-left':
                const peer = this.peers.find(p => p.id === msg.payload.id);
                this.peers = this.peers.filter(p => p.id !== msg.payload.id);
                // Remove from verified peers cache
                if (peer?.publicKey) {
                    this.verifiedPeers.delete(peer.publicKey);
                }
                this._updateRemoteUsers();
                this._renderPeerList();
                if (peer && ui?.showNotification) ui.showNotification(`${peer.name} left`);
                this._emit('peer-left', peer || msg.payload);
                break;

            case 'ping':
                // Try to find name, otherwise use ID
                const sender = this.peers.find(p => p.id === msg.from);
                const name = sender ? sender.name : 'Unknown';

                if (ui?.showNotification) {
                    ui.showNotification(`Ping from ${name}!`);
                }
                console.log(`[Network] Ping received from ${name} (${msg.from})`);
                this._emit('ping', { from: msg.from, name });
                break;

            case 'direct-message':
                // Handle direct messages from peers
                this._emit('message', { from: msg.from, data: msg.data });
                break;

            case 'broadcast':
                // Handle broadcast messages from peers
                // Check if it's a signed broadcast
                if (msg.data?.signed) {
                    const result = await this._verifySignedMessage(msg.data);
                    if (result.verified) {
                        this._emit('broadcast', { from: msg.from, data: result.data, signer: result.signer, verified: true });
                    } else {
                        console.warn('[Network] Received broadcast with invalid signature from', msg.from);
                        this._emit('broadcast', { from: msg.from, data: result.data, verified: false });
                    }
                } else {
                    this._emit('broadcast', { from: msg.from, data: msg.data, verified: false });
                }
                break;

            case 'signed-message':
                // Handle signed direct messages
                const verified = await this._verifySignedMessage(msg);
                if (verified.verified) {
                    this._emit('signed-message', { from: msg.from, data: verified.data, signer: verified.signer, verified: true });
                } else {
                    console.warn('[Network] Received message with invalid signature from', msg.from);
                    this._emit('signed-message', { from: msg.from, data: verified.data, verified: false });
                }
                break;
        }
    }

    // Sync peers with user module for remote user tracking
    _updateRemoteUsers() {
        if (!this.users) return;

        for (const peer of this.peers) {
            this.users.api.addRemoteUser({
                id: peer.id,
                publicKey: peer.publicKey,
                name: peer.name,
                color: peer.color
            });
        }
    }

    // Event emitter methods
    _emit(event, data) {
        const listeners = this.eventListeners.get(event);
        if (listeners) {
            listeners.forEach(cb => {
                try {
                    cb(data);
                } catch (e) {
                    console.error(`[Network] Error in ${event} listener:`, e);
                }
            });
        }
    }

    on(event, callback) {
        if (!this.eventListeners.has(event)) {
            this.eventListeners.set(event, new Set());
        }
        this.eventListeners.get(event).add(callback);
    }

    off(event, callback) {
        const listeners = this.eventListeners.get(event);
        if (listeners) {
            listeners.delete(callback);
        }
    }

    // Messaging methods
    sendMessage(peerId, data) {
        this.send({
            type: 'direct-message',
            targetId: peerId,
            data: data
        });
    }

    broadcast(data) {
        this.send({
            type: 'broadcast',
            data: data
        });
    }

    _createPanel() {
        if (!this.ui?.api) return;

        this._injectStyles();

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
                <input type="checkbox" id="discoverable-toggle-panel" ${this.discoverable ? 'checked' : ''}>
                <span class="gn-toggle-slider"></span>
            </label>
        `;

        this.listContainer = document.createElement('div');
        this.listContainer.className = 'gn-peer-list';

        content.appendChild(description);
        content.appendChild(toggleRow);
        content.appendChild(this.listContainer);

        this.panel.appendChild(header);
        this.panel.appendChild(content);

        this.ui.api.addElement(this.panel);
        this._renderPeerList();

        // Set up toggle listener
        const toggle = toggleRow.querySelector('#discoverable-toggle-panel');
        toggle.onchange = async () => {
            this.setDiscoverable(toggle.checked);
            // Persist to storage
            await this._saveDiscoverableSetting(toggle.checked);
        };

        // Load saved preference
        this._loadDiscoverableSetting().then(saved => {
            if (saved !== null) {
                this.discoverable = saved;
                toggle.checked = saved;
                // Notify server
                this.send({
                    type: 'visibility',
                    payload: { discoverable: saved }
                });
            }
        });
    }

    _injectStyles() {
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
        `;
        document.head.appendChild(style);
    }

    _renderPeerList() {
        if (!this.listContainer) return;

        this.listContainer.innerHTML = '';

        if (!this.peers.length) {
            const empty = document.createElement('div');
            empty.className = 'gn-empty-state';
            empty.textContent = 'Scanning for devices...';
            this.listContainer.appendChild(empty);
            return;
        }

        for (const peer of this.peers) {
            const row = document.createElement('div');
            row.className = 'gn-peer-item';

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
                this._pingPeer(peer);
            };

            actions.appendChild(pingBtn);

            row.appendChild(info);
            row.appendChild(actions);

            this.listContainer.appendChild(row);
        }
    }


    _pingPeer(peer) {
        this.send({
            type: 'ping',
            targetId: peer.id
        });

        const ui = this.ui?.api;
        if (ui?.showNotification) {
            ui.showNotification(`Ping sent to ${peer.name}`);
        }
        console.log(`[Network] Ping sent to ${peer.name} (${peer.id})`);
    }

    onKeyDown(event) {
        if (event.code === 'KeyN' && !event.repeat) {
            event.preventDefault();
            this.toggle();
        }
    }

    setDiscoverable(value) {
        this.discoverable = value;
        // Notify server of visibility change
        this.send({
            type: 'visibility',
            payload: { discoverable: value }
        });
        console.log(`Network discoverability set to: ${value}`);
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
            this._renderPeerList();
        } else {
            this.panel.classList.remove('visible');
            // Wait for transition to finish before display: none
            setTimeout(() => {
                if (!this.visible) this.panel.style.display = 'none';
            }, 300);
        }
    }

    // Save discoverable preference to grid_data
    async _saveDiscoverableSetting(value) {
        const storage = this.grid.modules.get('core.storage');
        if (!storage?.api?.saveFile || !storage?.api?.readFile) return;

        try {
            let settings = await storage.api.readFile('settings.json') || {};
            settings.discoverable = value;
            await storage.api.saveFile('settings.json', settings);
            console.log(`[Network] Discoverable preference saved: ${value}`);
        } catch (e) {
            console.error('[Network] Failed to save discoverable setting:', e);
        }
    }

    // Load discoverable preference from grid_data
    async _loadDiscoverableSetting() {
        const storage = this.grid.modules.get('core.storage');
        if (!storage?.api?.readFile) return null;

        try {
            const settings = await storage.api.readFile('settings.json');
            if (settings && typeof settings.discoverable === 'boolean') {
                return settings.discoverable;
            }
        } catch (e) {
            console.error('[Network] Failed to load discoverable setting:', e);
        }
        return null;
    }
}
