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
        this.recentConnections = []; // Array of past peers { name, publicKey, lastSeen, ... }
        this.blockedPeers = new Set(); // Set of peer IDs we've disconnected from
        this.discoverable = true; // Whether this client is discoverable by others
        this.verifiedPeers = new Map(); // peerId -> publicKey (cached verified keys)
        this.rateLimits = new Map(); // key -> timestamps[]
        this.notificationCooldowns = new Map(); // key -> timestamp

        // Event listeners for network events
        this.eventListeners = new Map(); // event -> Set<callback>

        this.onKeyDown = this.onKeyDown.bind(this);
    }

    async init() {
        this.ui = this.grid.modules.get('core.ui');
        this.users = this.grid.modules.get('core.users');
        this.crypto = this.grid.modules.get('core.crypto');

        // Load saved discoverable preference BEFORE connecting
        const savedDiscoverable = await this._loadDiscoverableSetting();
        if (savedDiscoverable !== null) {
            this.discoverable = savedDiscoverable;
        }

        // Load recent connections
        await this._loadRecentConnections();

        // Load blocked peers
        await this._loadBlockedPeers();

        this._connect();
        this._createPanel();

        // Expose helper for other modules
        this.sendToPublicKey = this.sendToPublicKey.bind(this);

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
                publicKey: publicKey,
                discoverable: this.discoverable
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

    _validateSignerMatchesPeer(fromPeerId, signerKey) {
        const peer = this.peers.find(p => p.id === fromPeerId);
        if (!peer) return true; // Unknown peer, allow but log
        if (peer.publicKey && signerKey && peer.publicKey !== signerKey) {
            console.warn(`[Network] Signer key mismatch for peer ${fromPeerId}`);
            return false;
        }
        return true;
    }

    async _maybeHandleFriendEvent(fromPeerId, data, signer) {
        if (!data) return false;

        // Friend events are wrapped either directly or in signed envelopes
        const eventPayload = await this._validateFriendPayload(fromPeerId, data, signer);
        if (!eventPayload) return false;

        if (this.blockedPeers.has(fromPeerId) || (signer && this.blockedPeers.has(signer))) {
            console.log('[Network] Ignoring friend event from blocked peer');
            return true;
        }

        // Rate limit to prevent spam
        if (!this._checkRateLimit(`friend:${fromPeerId}`, 2000, 3)) {
            console.warn('[Network] Dropping friend event due to rate limit');
            return true;
        }

        this._emit('friend-event', { from: fromPeerId, event: eventPayload });
        return true;
    }

    async _validateFriendPayload(fromPeerId, data, signer) {
        // If message is wrapped in signed envelope
        if (data.signed) {
            const verified = await this._verifySignedMessage({
                data: data.data,
                signature: data.signature,
                signer: data.signer
            });

            if (!verified.verified) {
                console.warn('[Network] Friend event signature invalid');
                return null;
            }

            if (!this._validateSignerMatchesPeer(fromPeerId, verified.signer)) {
                return null;
            }
            return verified.data?.type === 'friend-event' ? verified.data : null;
        }

        if (data.type === 'friend-event') {
            if (signer && !this._validateSignerMatchesPeer(fromPeerId, signer)) {
                return null;
            }
            return data;
        }

        return null;
    }

    _checkRateLimit(key, windowMs = 1000, maxEvents = 1) {
        const now = Date.now();
        const window = this.rateLimits.get(key) || [];
        const recent = window.filter(ts => now - ts < windowMs);
        if (recent.length >= maxEvents) {
            this.rateLimits.set(key, recent);
            return false;
        }
        recent.push(now);
        this.rateLimits.set(key, recent);
        return true;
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
                // Check if this peer is blocked (by publicKey for persistence)
                if (msg.payload.publicKey && this.blockedPeers.has(msg.payload.publicKey)) {
                    console.log(`[Network] Ignoring peer-joined from blocked peer ${msg.payload.publicKey}`);
                    break;
                }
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
                // Add to recent connections
                if (peer) {
                    this._addRecentConnection(peer);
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
                if (await this._maybeHandleFriendEvent(msg.from, msg.data)) {
                    break;
                }
                this._emit('message', { from: msg.from, data: msg.data });
                break;

            case 'broadcast':
                // Handle broadcast messages from peers
                // Check if sender is blocked
                if (this.blockedPeers.has(msg.from)) {
                    console.log(`[Network] Ignoring broadcast from blocked peer ${msg.from}`);
                    return;
                }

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
                const payload = { from: msg.from, data: verified.data, signer: verified.signer, verified: verified.verified };
                if (verified.verified) {
                    if (await this._maybeHandleFriendEvent(msg.from, verified.data, verified.signer)) {
                        break;
                    }
                    this._emit('signed-message', payload);
                } else {
                    console.warn('[Network] Received message with invalid signature from', msg.from);
                    this._emit('signed-message', payload);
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

    getPeerByPublicKey(publicKey) {
        if (!publicKey) return null;
        return this.peers.find(p => p.publicKey === publicKey) || null;
    }

    getPeerById(peerId) {
        if (!peerId) return null;
        return this.peers.find(p => p.id === peerId) || null;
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

    sendToPublicKey(publicKey, data) {
        if (!publicKey) return false;
        const peer = this.peers.find(p => p.publicKey === publicKey);
        if (!peer?.id) return false;
        this.sendMessage(peer.id, data);
        return true;
    }

    broadcast(data) {
        this.send({
            type: 'broadcast',
            data: data
        });
    }

    // Send a validated friend/social event to a peer
    async sendFriendEvent(peerId, event) {
        if (!peerId || !event) return;
        const basePayload = {
            ...event,
            type: 'friend-event',
            timestamp: Date.now()
        };

        // Signed envelope for validation
        if (this.crypto) {
            const signed = await this.crypto.api.sign(basePayload);
            this.sendMessage(peerId, {
                type: 'friend-event',
                signed: true,
                data: signed.data,
                signature: signed.signature,
                signer: signed.signer
            });
        } else {
            this.sendMessage(peerId, basePayload);
        }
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
        // Sync toggle state with already-loaded discoverable value
        toggle.checked = this.discoverable;
        toggle.onchange = async () => {
            await this.setDiscoverable(toggle.checked);
        };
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
                this._pingPeer(peer);
            };

            actions.appendChild(pingBtn);

            // Right-click for context menu
            row.addEventListener('contextmenu', (e) => {
                e.preventDefault();
                e.stopPropagation();
                this._showPeerContextMenu(e.clientX, e.clientY, peer);
            });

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

    async setDiscoverable(value) {
        this.discoverable = value;
        // Notify server of visibility change
        this.send({
            type: 'visibility',
            payload: { discoverable: value }
        });
        console.log(`Network discoverability set to: ${value}`);
        // Persist to storage
        await this._saveDiscoverableSetting(value);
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

    // Show context menu for a peer
    _showPeerContextMenu(x, y, peer) {
        if (!this.ui?.api?.showContextMenu) return;

        const { menuItems, publicKey } = this.buildPeerContextMenu(peer);
        this.ui.api.showContextMenu(x, y, menuItems, { peer, publicKey });
    }

    // Disconnect from a specific peer
    disconnectPeer(peerId) {
        this.send({
            type: 'disconnect-peer',
            targetId: peerId
        });

        // NOTE: We no longer add to blockedPeers here.
        // Disconnect is temporary; use blockPeer() for permanent blocking.

        // Remove peer from local list immediately for responsive UI
        const peer = this.peers.find(p => p.id === peerId);
        this.peers = this.peers.filter(p => p.id !== peerId);

        // Remove from verified peers cache
        if (peer?.publicKey) {
            this.verifiedPeers.delete(peer.publicKey);
        }

        // Add to recent connections before removing
        if (peer) {
            this._addRecentConnection(peer);
        }

        this._updateRemoteUsers();
        this._renderPeerList();
        this._emit('peer-disconnected', peer || { id: peerId });
    }

    // Block a peer permanently (uses publicKey for identity persistence)
    blockPeer(peer) {
        const publicKey = peer.publicKey || peer.id;
        if (!publicKey) return;

        this.blockedPeers.add(publicKey);
        console.log(`[Network] Blocked peer: ${publicKey}`);

        // Also disconnect them immediately if they have an active session
        if (peer.id) {
            this.disconnectPeer(peer.id);
        }

        // Persist blocked list
        this._saveBlockedPeers();
    }

    // Unblock a peer
    unblockPeer(publicKey) {
        this.blockedPeers.delete(publicKey);
        console.log(`[Network] Unblocked peer: ${publicKey}`);
        this._saveBlockedPeers();
    }

    // Get list of blocked peers
    getBlockedPeers() {
        return Array.from(this.blockedPeers);
    }

    // Add a peer to recent connections list
    _addRecentConnection(peer) {
        if (!peer || !peer.publicKey) return;

        // Remove existing entry if present
        this.recentConnections = this.recentConnections.filter(
            p => p.publicKey !== peer.publicKey
        );

        // Add to front of list
        this.recentConnections.unshift({
            name: peer.name || 'Unknown',
            publicKey: peer.publicKey,
            machineId: peer.machineId,
            lastSeen: Date.now()
        });

        // Cap at 20 entries
        if (this.recentConnections.length > 20) {
            this.recentConnections = this.recentConnections.slice(0, 20);
        }

        // Persist
        this._saveRecentConnections();
    }

    // Save recent connections to storage
    async _saveRecentConnections() {
        const storage = this.grid.modules.get('core.storage');
        if (!storage?.api?.setUserSetting) return;

        try {
            await storage.api.setUserSetting('recentConnections', this.recentConnections);
        } catch (e) {
            console.error('[Network] Failed to save recent connections:', e);
        }
    }

    // Load recent connections from storage
    async _loadRecentConnections() {
        const storage = this.grid.modules.get('core.storage');
        if (!storage?.api?.getUserSettings) return;

        try {
            const settings = await storage.api.getUserSettings();
            if (Array.isArray(settings.recentConnections)) {
                this.recentConnections = settings.recentConnections;
            }
        } catch (e) {
            console.error('[Network] Failed to load recent connections:', e);
        }
    }

    // Get recent connections
    getRecentConnections() {
        return this.recentConnections;
    }

    // Build context menu items for a peer (shared helper for all UI components)
    buildPeerContextMenu(peer, options = {}) {
        const peerName = peer.name || peer.machineId?.substr(0, 8) || 'Unknown';
        const publicKey = peer.publicKey || peer.machineId || peer.id;
        const ui = this.ui?.api;
        const { onAction } = options; // Optional callback after actions

        const menuItems = [
            { header: peerName },
            { separator: true },
            {
                label: 'View Profile',
                icon: '👤',
                action: () => {
                    ui?.showNotification?.(`Profile: ${peerName}`, 3000);
                    onAction?.('view-profile');
                }
            },
            {
                label: 'Enter Layer',
                icon: '🚪',
                action: async () => {
                    const spaces = this.grid.modules.get('core.spaces');
                    if (spaces?.api?.enterUserLayer) {
                        await spaces.api.enterUserLayer(publicKey, 0);
                    }
                    onAction?.('enter-layer');
                }
            },
            { separator: true },
            {
                label: 'Send Message',
                icon: '💬',
                disabled: true,
                action: () => { onAction?.('send-message'); }
            },
            {
                label: 'Ping',
                icon: '📡',
                action: () => {
                    // Find peer by publicKey if we only have that
                    let targetPeer = peer;
                    if (!peer.id && peer.publicKey) {
                        targetPeer = this.peers.find(p => p.publicKey === peer.publicKey);
                    }
                    if (targetPeer?.id) {
                        this._pingPeer(targetPeer);
                    } else {
                        ui?.showNotification?.(`Cannot ping ${peerName}`, 2000);
                    }
                    onAction?.('ping');
                }
            },
            {
                label: 'Mute',
                icon: '🔇',
                action: () => {
                    ui?.showNotification?.(`Muted ${peerName}`, 2000);
                    onAction?.('mute');
                }
            },
            { separator: true },
            {
                label: 'Block User',
                icon: '🚫',
                action: () => {
                    this.blockPeer(peer);
                    ui?.showNotification?.(`Blocked ${peerName}`, 2000);
                    onAction?.('block');
                }
            },
            {
                label: 'Disconnect',
                icon: '🔌',
                action: () => {
                    // Find peer by publicKey if we only have that
                    let targetPeer = peer;
                    if (!peer.id && peer.publicKey) {
                        console.log(`[Network] Looking for peer with publicKey: ${peer.publicKey}`);
                        console.log(`[Network] Available peers:`, this.peers.map(p => ({ id: p.id, publicKey: p.publicKey })));
                        targetPeer = this.peers.find(p => p.publicKey === peer.publicKey);
                    }

                    if (targetPeer?.id) {
                        this.disconnectPeer(targetPeer.id);
                        ui?.showNotification?.(`Disconnected from ${peerName}`, 2000);
                    } else {
                        // Even if we can't find by id, emit the disconnect event with publicKey
                        // so the avatar gets removed
                        console.log(`[Network] Peer not found in active peers, emitting disconnect anyway`);
                        this._emit('peer-disconnected', { publicKey: peer.publicKey, name: peerName });
                        ui?.showNotification?.(`Disconnected from ${peerName}`, 2000);
                    }
                    onAction?.('disconnect');
                }
            }
        ];

        return { menuItems, peerName, publicKey };
    }

    // Save discoverable preference to grid_data
    async _saveDiscoverableSetting(value) {
        const storage = this.grid.modules.get('core.storage');
        if (!storage?.api?.setUserSetting) return;

        try {
            await storage.api.setUserSetting('discoverable', value);
            console.log(`[Network] Discoverable preference saved: ${value}`);
        } catch (e) {
            console.error('[Network] Failed to save discoverable setting:', e);
        }
    }

    // Load discoverable preference from grid_data
    async _loadDiscoverableSetting() {
        const storage = this.grid.modules.get('core.storage');
        if (!storage?.api?.getUserSettings) return null;

        try {
            const settings = await storage.api.getUserSettings();
            return settings.discoverable;
        } catch (e) {
            console.error('[Network] Failed to load discoverable setting:', e);
        }
        return null;
    }

    // Save blocked peers to grid_data
    async _saveBlockedPeers() {
        const storage = this.grid.modules.get('core.storage');
        if (!storage?.api?.setUserSetting) return;

        try {
            await storage.api.setUserSetting('blockedPeers', Array.from(this.blockedPeers));
            console.log(`[Network] Blocked peers saved: ${this.blockedPeers.size} peers`);
        } catch (e) {
            console.error('[Network] Failed to save blocked peers:', e);
        }
    }

    // Load blocked peers from grid_data
    async _loadBlockedPeers() {
        const storage = this.grid.modules.get('core.storage');
        if (!storage?.api?.getUserSettings) return;

        try {
            const settings = await storage.api.getUserSettings();
            if (Array.isArray(settings.blockedPeers)) {
                this.blockedPeers = new Set(settings.blockedPeers);
                console.log(`[Network] Loaded ${this.blockedPeers.size} blocked peers`);
            }
        } catch (e) {
            console.error('[Network] Failed to load blocked peers:', e);
        }
    }
}
