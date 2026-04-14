export class NetworkManager {
    constructor(grid) {
        this.grid = grid;
        this.ui = null;
        this.users = null;
        this.crypto = null;
        this.panel = null;
        this.statusWidget = null;
        this.diagnosticsModal = null;
        this.listContainer = null;
        this.visible = false;

        this.ws = null;
        this.clientId = null;
        this.peers = []; // Array of { id, name, status, publicKey, etc }
        this.recentConnections = []; // Array of past peers { name, publicKey, lastSeen, ... }
        this.blockedPeers = new Set(); // Set of peer IDs we've disconnected from
        this.discoverable = true; // Whether this client is discoverable by others
        this.allowIncomingConnections = true; // Whether this client accepts peer connections
        this.verifiedPeers = new Map(); // peerId -> publicKey (cached verified keys)
        this.rateLimits = new Map(); // key -> timestamps[]
        this.notificationCooldowns = new Map(); // key -> timestamp

        // Event listeners for network events
        this.eventListeners = new Map(); // event -> Set<callback>

        // Connection health and metrics
        this.connectionStatus = 'disconnected';
        this.connectionHealth = 'good';
        this.metrics = {
            latencyMs: null,
            jitterMs: 0,
            packetLoss: 0,
            reconnectAttempts: 0,
            lastDisconnect: null,
            lastError: null
        };
        this.latencySamples = [];
        this.inflightPings = new Map();
        this.totalPings = 0;
        this.lostPings = 0;
        this.pingInterval = null;
        this.pingFrequencyMs = 5000;
        this.pingTimeoutMs = 4000;

        // Reconnect/backoff
        this.reconnectTimer = null;
        this.reconnectDelay = 2000;
        this.maxReconnectDelay = 30000;
        this.nextReconnectAt = null;

        // Diagnostics
        this.diagnosticsLog = [];
        this.peerQuality = new Map(); // peerId -> { quality, metrics }
        this.connectionEndpoint = null;
        this.peerSearchTerm = '';
        this.peerCountLabel = null;
        this.searchInput = null;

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

        const savedAllowIncomingConnections = await this._loadAllowIncomingConnectionsSetting();
        if (savedAllowIncomingConnections !== null) {
            this.allowIncomingConnections = savedAllowIncomingConnections;
        }

        // Load recent connections
        await this._loadRecentConnections();

        // Load blocked peers
        await this._loadBlockedPeers();

        this._connect();
        this._createPanel();
        this._createStatusWidget();
        this._createDiagnosticsModal();
        this._wireVoiceQuality();

        // Expose helper for other modules
        this.sendToPublicKey = this.sendToPublicKey.bind(this);

        window.addEventListener('keydown', this.onKeyDown);
    }


    _connect() {
        this.connectionEndpoint = this._resolveServerEndpoint();
        this._setStatus(this.reconnectAttempts > 0 ? 'reconnecting' : 'connecting');
        this.ws = new WebSocket(this.connectionEndpoint.url);

        console.log(`[Network] Connecting to ${this.connectionEndpoint.url}`);

        this.ws.onopen = () => {
            console.log('Connected to Grid Network');
            this._identify();
            this._setStatus('connected');
            this._resetReconnectState();
            this._startLatencySampling();
            this._logDiagnostic('connected', { message: 'Connection established' });
        };

        this.ws.onmessage = (event) => {
            try {
                const msg = JSON.parse(event.data);
                this._handleMessage(msg);
            } catch (err) {
                console.error('Network error:', err);
            }
        };

        this.ws.onclose = (event) => {
            console.log('Disconnected from Grid Network');
            this.peers = [];
            this._updateRemoteUsers();
            this._renderPeerList();
            this._stopLatencySampling();
            this._setStatus('disconnected');
            this.metrics.lastDisconnect = Date.now();
            this._logDiagnostic('disconnected', { code: event?.code, reason: event?.reason });
            this._scheduleReconnect('close');
        };

        this.ws.onerror = (e) => {
            console.warn('[Network] WebSocket error', e);
            this.metrics.lastError = e?.message || 'Unknown network error';
            this._setStatus('unstable');
            this._logDiagnostic('error', { message: this.metrics.lastError });
        };
    }

    _resolveServerEndpoint() {
        const params = new URLSearchParams(window.location.search);
        const paramPort = Number(params.get('serverPort'));
        const paramHost = params.get('serverHost');
        const paramProtocol = params.get('serverProtocol');

        const saved = this.grid.modules.get('core.storage')?.api?.get?.('networkEndpoint', {}) || {};

        const port = Number.isFinite(paramPort) && paramPort > 0 ? paramPort : (saved.port || 312);
        const host = paramHost || saved.host || window.location.hostname || 'localhost';

        let protocol = paramProtocol || saved.protocol;
        if (!protocol) {
            protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
        }
        if (window.location.protocol === 'file:' && !paramProtocol && !saved.protocol) {
            protocol = 'ws';
        }

        return {
            protocol,
            host,
            port,
            url: `${protocol}://${host}:${port}`
        };
    }

    _identify() {
        const currentUser = this.users?.api?.getCurrentUser?.() || { name: 'Unknown', status: 'Online' };
        const publicKey = this.crypto?.api?.getPublicKey?.() || null;
        const storageIdentity = this.grid.modules.get('core.storage')?.api?.getIdentity?.() || {};

        this.send({
            type: 'identify',
            payload: {
                ...currentUser,
                publicKey,
                discoverable: this.discoverable,
                allowIncomingConnections: this.allowIncomingConnections,
                instanceId: storageIdentity.instanceId || 'default',
                profileId: storageIdentity.profileId || 'default'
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

            case 'peer-list':
                this.peers = Array.isArray(msg.payload?.peers) ? msg.payload.peers : [];
                this._updateRemoteUsers();
                this._renderPeerList();
                this._emit('peer-list', { peers: this.peers });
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
                this.peerQuality.delete(msg.payload.id);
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
                // Also emit typed events for module-specific routing.
                if (msg.data?.type && typeof msg.data.type === 'string') {
                    this._emit(msg.data.type, { ...msg.data, fromPeerId: msg.from });
                }
                break;

            case 'broadcast':
                // Handle broadcast messages from peers
                console.log('[Network] Received broadcast from', msg.from, ':', msg.data);

                // Check if sender is blocked
                if (this.blockedPeers.has(msg.from)) {
                    console.log(`[Network] Ignoring broadcast from blocked peer ${msg.from}`);
                    return;
                }

                // Check if it's a signed broadcast
                if (msg.data?.signed) {
                    const result = await this._verifySignedMessage(msg.data);
                    if (result.verified) {
                        console.log('[Network] Emitting verified broadcast event');
                        this._emit('broadcast', { from: msg.from, data: result.data, signer: result.signer, verified: true });
                        if (result.data?.type && typeof result.data.type === 'string') {
                            this._emit(result.data.type, {
                                ...result.data,
                                fromPeerId: msg.from,
                                signer: result.signer,
                                verified: true
                            });
                        }
                    } else {
                        console.warn('[Network] Received broadcast with invalid signature from', msg.from);
                        this._emit('broadcast', { from: msg.from, data: result.data, verified: false });
                    }
                } else {
                    console.log('[Network] Emitting unsigned broadcast event');
                    this._emit('broadcast', { from: msg.from, data: msg.data, verified: false });
                    if (msg.data?.type && typeof msg.data.type === 'string') {
                        this._emit(msg.data.type, { ...msg.data, fromPeerId: msg.from, verified: false });
                    }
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
                    if (verified.data?.type && typeof verified.data.type === 'string') {
                        this._emit(verified.data.type, {
                            ...verified.data,
                            fromPeerId: msg.from,
                            signer: verified.signer,
                            verified: true
                        });
                    }
                } else {
                    console.warn('[Network] Received message with invalid signature from', msg.from);
                    this._emit('signed-message', payload);
                }
                break;

            case 'latency-pong':
                this._handleLatencyPong(msg);
                break;
        }
    }

    // Sync peers with user module for remote user tracking
    _updateRemoteUsers() {
        if (!this.users?.api) return;

        const activePeerIds = new Set();

        for (const peer of this.peers) {
            if (!peer?.id) continue;
            activePeerIds.add(peer.id);
            this.users.api.addRemoteUser({
                id: peer.id,
                publicKey: peer.publicKey,
                name: peer.name,
                color: peer.color
            });
        }

        const knownRemoteUsers = this.users.api.getRemoteUsers?.() || [];
        for (const user of knownRemoteUsers) {
            if (user?.id && !activePeerIds.has(user.id)) {
                this.users.api.removeRemoteUser?.(user.id);
            }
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
        console.log(`[NetworkManager] Emitting ${event}, listeners:`, listeners ? listeners.size : 0);
        if (listeners) {
            listeners.forEach(cb => {
                try {
                    cb(data);
                } catch (e) {
                    console.error(`[Network] Error in ${event} listener:`, e);
                }
            });
        } else {
            console.log(`[NetworkManager] No listeners for event: ${event}`);
        }
    }

    on(event, callback) {
        console.log(`[NetworkManager] Registering listener for event: ${event}`);
        if (!this.eventListeners.has(event)) {
            this.eventListeners.set(event, new Set());
        }
        this.eventListeners.get(event).add(callback);
        console.log(`[NetworkManager] Total listeners for ${event}:`, this.eventListeners.get(event).size);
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
        console.log(`[Network] sendToPublicKey called for ${publicKey?.slice(0, 8)}...`, data);
        if (!publicKey) {
            console.warn('[Network] sendToPublicKey: no publicKey provided');
            return false;
        }
        const peer = this.peers.find(p => p.publicKey === publicKey);
        console.log(`[Network] Found peer:`, peer);
        if (!peer?.id) {
            console.warn(`[Network] sendToPublicKey: no peer found with publicKey ${publicKey.slice(0, 8)}...`);
            console.log('[Network] Available peers:', this.peers.map(p => ({ id: p.id, publicKey: p.publicKey?.slice(0, 8) })));
            return false;
        }
        console.log(`[Network] Sending message to peer ${peer.id}:`, data);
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
        description.textContent = 'Nearby peers connected to this Grid instance.';
        description.className = 'gn-description';

        const controlsRow = document.createElement('div');
        controlsRow.className = 'gn-controls-row';

        this.peerCountLabel = document.createElement('div');
        this.peerCountLabel.className = 'gn-peer-count';
        this.peerCountLabel.textContent = '0 peers';

        const refreshBtn = document.createElement('button');
        refreshBtn.className = 'gn-refresh-btn';
        refreshBtn.textContent = 'Refresh';
        refreshBtn.onclick = () => this.refreshPeerList();

        controlsRow.appendChild(this.peerCountLabel);
        controlsRow.appendChild(refreshBtn);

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

        const incomingToggleRow = document.createElement('div');
        incomingToggleRow.className = 'gn-toggle-row';
        incomingToggleRow.innerHTML = `
            <span>Allow Incoming Peers</span>
            <label class="gn-toggle">
                <input type="checkbox" id="incoming-toggle-panel" ${this.allowIncomingConnections ? 'checked' : ''}>
                <span class="gn-toggle-slider"></span>
            </label>
        `;

        const searchRow = document.createElement('div');
        searchRow.className = 'gn-search-row';
        this.searchInput = document.createElement('input');
        this.searchInput.className = 'gn-search-input';
        this.searchInput.type = 'search';
        this.searchInput.placeholder = 'Search peers...';
        this.searchInput.value = this.peerSearchTerm;
        this.searchInput.oninput = (event) => {
            this.peerSearchTerm = event.target.value.trim();
            this._renderPeerList();
        };
        searchRow.appendChild(this.searchInput);

        this.listContainer = document.createElement('div');
        this.listContainer.className = 'gn-peer-list';

        content.appendChild(description);
        content.appendChild(controlsRow);
        content.appendChild(toggleRow);
        content.appendChild(incomingToggleRow);
        content.appendChild(searchRow);
        content.appendChild(this.listContainer);

        const footer = document.createElement('div');
        footer.className = 'gn-footer-row';

        const diagBtn = document.createElement('div');
        diagBtn.className = 'gn-connection-pill';
        diagBtn.textContent = 'Diagnostics';
        diagBtn.onclick = () => this._toggleDiagnostics(true);

        const spawnBtn = document.createElement('div');
        spawnBtn.className = 'gn-connection-pill';
        spawnBtn.style.color = '#818cf8';
        spawnBtn.textContent = 'Spawn Local';
        spawnBtn.onclick = () => this.spawnLocalClient();

        const friendsBtn = document.createElement('div');
        friendsBtn.className = 'gn-connection-pill';
        friendsBtn.textContent = 'Friends';
        friendsBtn.onclick = () => this._toggleFriends();

        const partyBtn = document.createElement('div');
        partyBtn.className = 'gn-connection-pill';
        partyBtn.textContent = 'Party';
        partyBtn.onclick = () => this._toggleParty();

        footer.appendChild(diagBtn);
        footer.appendChild(spawnBtn);
        footer.appendChild(friendsBtn);
        footer.appendChild(partyBtn);
        content.appendChild(footer);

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

        const incomingToggle = incomingToggleRow.querySelector('#incoming-toggle-panel');
        incomingToggle.checked = this.allowIncomingConnections;
        incomingToggle.onchange = async () => {
            await this.setAllowIncomingConnections(incomingToggle.checked);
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
                max-height: min(80vh, 900px);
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
                display: flex;
                flex-direction: column;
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
                flex: 1;
                min-height: 0;
                overflow-y: auto;
            }

            .gn-description {
                font-size: 12px;
                color: rgba(255, 255, 255, 0.4);
                margin-bottom: 12px;
            }

            .gn-controls-row {
                display: flex;
                justify-content: space-between;
                align-items: center;
                gap: 12px;
                margin-bottom: 12px;
            }

            .gn-peer-count {
                font-size: 12px;
                color: rgba(255, 255, 255, 0.65);
            }

            .gn-refresh-btn {
                background: rgba(255, 255, 255, 0.08);
                color: rgba(255, 255, 255, 0.92);
                border: 1px solid rgba(255, 255, 255, 0.12);
                border-radius: 8px;
                padding: 6px 10px;
                font-size: 11px;
                font-weight: 600;
                cursor: pointer;
            }

            .gn-refresh-btn:hover {
                background: rgba(255, 255, 255, 0.14);
            }

            .gn-search-row {
                margin-bottom: 12px;
            }

            .gn-search-input {
                width: 100%;
                box-sizing: border-box;
                background: rgba(255, 255, 255, 0.06);
                color: #fff;
                border: 1px solid rgba(255, 255, 255, 0.1);
                border-radius: 10px;
                padding: 10px 12px;
                font-size: 12px;
                outline: none;
            }

            .gn-search-input::placeholder {
                color: rgba(255, 255, 255, 0.4);
            }

            .gn-search-input:focus {
                border-color: rgba(129, 140, 248, 0.7);
                box-shadow: 0 0 0 2px rgba(129, 140, 248, 0.15);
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

            .gn-peer-meta {
                display: flex;
                flex-wrap: wrap;
                gap: 6px;
                margin-top: 4px;
            }

            .gn-peer-meta-pill {
                font-size: 10px;
                color: rgba(255, 255, 255, 0.72);
                background: rgba(255, 255, 255, 0.06);
                border: 1px solid rgba(255, 255, 255, 0.08);
                border-radius: 999px;
                padding: 3px 7px;
                line-height: 1.2;
            }

            .gn-peer-extra {
                margin-top: 4px;
                font-size: 10px;
                color: rgba(255, 255, 255, 0.45);
                font-family: 'Monaco', monospace;
            }

            .gn-peer-actions {
                display: flex;
                align-items: center;
                gap: 8px;
                margin-left: 12px;
            }

            .gn-peer-details-list {
                display: flex;
                flex-direction: column;
                gap: 10px;
            }

            .gn-peer-detail-card {
                background: rgba(255, 255, 255, 0.03);
                border: 1px solid rgba(255, 255, 255, 0.06);
                border-radius: 12px;
                padding: 12px;
            }

            .gn-peer-detail-header {
                display: flex;
                justify-content: space-between;
                align-items: flex-start;
                gap: 10px;
                margin-bottom: 8px;
            }

            .gn-peer-detail-title {
                font-size: 13px;
                font-weight: 600;
                color: #fff;
            }

            .gn-peer-detail-sub {
                margin-top: 3px;
                font-size: 11px;
                color: rgba(255, 255, 255, 0.55);
                font-family: 'Monaco', monospace;
            }

            .gn-peer-detail-grid {
                display: grid;
                grid-template-columns: repeat(2, minmax(0, 1fr));
                gap: 8px;
            }

            .gn-peer-detail-stat {
                background: rgba(255, 255, 255, 0.03);
                border-radius: 10px;
                padding: 8px;
            }

            .gn-peer-detail-label {
                font-size: 10px;
                letter-spacing: 0.4px;
                color: rgba(255, 255, 255, 0.5);
                text-transform: uppercase;
                margin-bottom: 4px;
            }

            .gn-peer-detail-value {
                font-size: 11px;
                color: rgba(255, 255, 255, 0.88);
                word-break: break-word;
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
                z-index: 10001;
                padding: 24px;
                box-sizing: border-box;
                overflow: hidden;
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
                width: min(520px, calc(100vw - 48px));
                max-height: calc(100vh - 48px);
                background: rgba(18, 18, 28, 0.95);
                border: 1px solid rgba(255, 255, 255, 0.08);
                border-radius: 16px;
                padding: 20px;
                box-shadow: 0 12px 40px rgba(0, 0, 0, 0.45);
                display: flex;
                flex-direction: column;
                gap: 12px;
                overflow-y: auto;
                overflow-x: hidden;
                overscroll-behavior: contain;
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

    _getDisplayPeers() {
        const deduped = new Map();

        for (const peer of this.peers) {
            const key = peer.publicKey || peer.id;
            if (!key) continue;
            if (!deduped.has(key)) {
                deduped.set(key, peer);
            }
        }

        const peers = Array.from(deduped.values()).sort((a, b) => {
            const nameA = (a.name || a.publicKey || a.id || '').toLowerCase();
            const nameB = (b.name || b.publicKey || b.id || '').toLowerCase();
            return nameA.localeCompare(nameB) || (a.id || '').localeCompare(b.id || '');
        });

        if (!this.peerSearchTerm) return peers;

        const search = this.peerSearchTerm.toLowerCase();
        return peers.filter((peer) => {
            return [peer.name, peer.machineId, peer.publicKey, peer.id]
                .filter(Boolean)
                .some((value) => value.toLowerCase().includes(search));
        });
    }

    _getPeerLabel(peer, fallback = '--') {
        return peer || fallback;
    }

    _formatPeerIdentity(value, max = 12) {
        if (!value) return '--';
        if (value.length <= max) return value;
        const head = value.slice(0, Math.max(4, Math.floor(max / 2)));
        const tail = value.slice(-4);
        return `${head}…${tail}`;
    }

    _getPeerSummary(peer) {
        const quality = this.peerQuality.get(peer.id);
        const metrics = quality?.metrics || {};
        return {
            name: peer.name || 'Unknown User',
            profileId: peer.profileId || '--',
            instanceId: peer.instanceId || '--',
            publicKey: peer.publicKey || '--',
            sessionId: peer.id || '--',
            machineId: peer.machineId || '--',
            discoverable: peer.discoverable !== false ? 'Visible' : 'Hidden',
            incoming: peer.allowIncomingConnections !== false ? 'Allowed' : 'Blocked',
            quality: quality?.quality || 'unknown',
            latencyText: metrics.latencyMs !== null && metrics.latencyMs !== undefined ? `${metrics.latencyMs} ms` : '--',
            jitterText: metrics.jitterMs !== null && metrics.jitterMs !== undefined ? `${metrics.jitterMs} ms` : '--',
            lossText: metrics.packetLoss !== null && metrics.packetLoss !== undefined ? `${metrics.packetLoss}%` : '--',
        };
    }

    _renderPeerMetaPill(label, value) {
        const pill = document.createElement('div');
        pill.className = 'gn-peer-meta-pill';
        pill.textContent = `${label}: ${value}`;
        return pill;
    }

    _renderPeerDiagnosticsCard(peer) {
        const summary = this._getPeerSummary(peer);
        const card = document.createElement('div');
        card.className = 'gn-peer-detail-card';

        const header = document.createElement('div');
        header.className = 'gn-peer-detail-header';

        const titleWrap = document.createElement('div');
        const title = document.createElement('div');
        title.className = 'gn-peer-detail-title';
        title.textContent = summary.name;
        const sub = document.createElement('div');
        sub.className = 'gn-peer-detail-sub';
        sub.textContent = `session ${this._formatPeerIdentity(summary.sessionId, 14)}`;
        titleWrap.appendChild(title);
        titleWrap.appendChild(sub);
        header.appendChild(titleWrap);

        const qualityBadge = this._renderQualityBadge(summary.quality);
        header.appendChild(qualityBadge);
        card.appendChild(header);

        const grid = document.createElement('div');
        grid.className = 'gn-peer-detail-grid';
        const fields = [
            ['Profile', summary.profileId],
            ['Instance', summary.instanceId],
            ['Visibility', summary.discoverable],
            ['Incoming', summary.incoming],
            ['Latency', summary.latencyText],
            ['Jitter', summary.jitterText],
            ['Packet Loss', summary.lossText],
            ['Public Key', this._formatPeerIdentity(summary.publicKey, 18)],
            ['Machine', this._formatPeerIdentity(summary.machineId, 14)],
        ];

        for (const [label, value] of fields) {
            const stat = document.createElement('div');
            stat.className = 'gn-peer-detail-stat';
            stat.innerHTML = `
                <div class="gn-peer-detail-label">${label}</div>
                <div class="gn-peer-detail-value">${value || '--'}</div>
            `;
            grid.appendChild(stat);
        }

        card.appendChild(grid);
        return card;
    }

    refreshPeerList() {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            this.send({ type: 'refresh-peers' });
            this._identify();
            return;
        }

        this.retryConnection();
    }

    spawnLocalClient(options = {}) {
        if (typeof window !== 'undefined' && window.process?.type === 'renderer') {
            const { ipcRenderer } = window.require('electron');
            ipcRenderer.send('spawn-client', options);
            console.log('[NetworkManager] Requested local client spawn');
        } else {
            console.warn('[NetworkManager] spawnLocalClient only available in Electron renderer');
        }
    }

    _renderPeerList() {
        if (!this.listContainer) return;

        this.listContainer.innerHTML = '';
        const peers = this._getDisplayPeers();

        if (this.peerCountLabel) {
            this.peerCountLabel.textContent = `${peers.length} peer${peers.length === 1 ? '' : 's'}`;
        }

        if (!peers.length) {
            const empty = document.createElement('div');
            empty.className = 'gn-empty-state';
            empty.textContent = this.peerSearchTerm ? 'No peers match your search.' : 'No peers visible yet. Try Refresh.';
            this.listContainer.appendChild(empty);
            return;
        }

        for (const peer of peers) {
            const row = document.createElement('div');
            row.className = 'gn-peer-item';
            row.style.cursor = 'context-menu';

            const summary = this._getPeerSummary(peer);

            const info = document.createElement('div');
            info.className = 'gn-peer-info';

            const name = document.createElement('div');
            name.textContent = summary.name;
            name.className = 'gn-peer-name';

            info.appendChild(name);

            const meta = document.createElement('div');
            meta.className = 'gn-peer-meta';
            meta.appendChild(this._renderPeerMetaPill('Profile', summary.profileId));
            meta.appendChild(this._renderPeerMetaPill('Instance', summary.instanceId));
            meta.appendChild(this._renderPeerMetaPill('Latency', summary.latencyText));
            meta.appendChild(this._renderPeerMetaPill('Incoming', summary.incoming));
            info.appendChild(meta);

            const extra = document.createElement('div');
            extra.className = 'gn-peer-extra';
            extra.textContent = `key ${this._formatPeerIdentity(summary.publicKey, 18)} • id ${this._formatPeerIdentity(summary.sessionId, 14)}`;
            info.appendChild(extra);

            // Location Indicator
            if (peer.machineId) {
                const location = document.createElement('div');
                location.className = 'gn-peer-machine';
                // TODO: Add " (This Machine)" if matches self
                location.textContent = `Machine: ${this._formatPeerIdentity(peer.machineId, 10)}`;
                info.appendChild(location);
            }

            const actions = document.createElement('div');
            actions.className = 'gn-peer-actions';

            const pingBtn = document.createElement('button');
            pingBtn.textContent = 'Ping';
            pingBtn.className = 'gn-ping-btn';
            pingBtn.onclick = (e) => {
                e.stopPropagation(); // Prevent row click
                this._pingPeer(peer);
            };

            actions.appendChild(pingBtn);

            const quality = this.peerQuality.get(peer.id);
            if (quality) {
                const indicator = this._renderQualityBadge(quality.quality);
                actions.appendChild(indicator);
            }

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

    async setAllowIncomingConnections(value) {
        this.allowIncomingConnections = value;
        this.send({
            type: 'incoming-connections',
            payload: { allowIncomingConnections: value }
        });
        if (!value) {
            this.peers = [];
            this._updateRemoteUsers();
            this._renderPeerList();
        } else {
            this.refreshPeerList();
        }
        await this._saveAllowIncomingConnectionsSetting(value);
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

    _createStatusWidget() {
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

        this.statusWidget.querySelector('#gn-open-diagnostics').onclick = () => this._toggleDiagnostics(true);
        this.statusWidget.querySelector('#gn-retry-now').onclick = () => this.retryConnection();

        this.ui.api.addElement(this.statusWidget);
        this._updateStatusWidget();
    }

    _createDiagnosticsModal() {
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
                    <div class="gn-d-label">Peer snapshot</div>
                    <div class="gn-peer-details-list" id="gn-peer-details"></div>
                </div>
                <div class="gn-d-card">
                    <div class="gn-d-label">Recent events</div>
                    <div class="gn-log-list" id="gn-log-list"></div>
                </div>
            </div>
        `;

        this.diagnosticsModal.querySelector('.gn-d-close').onclick = () => this._toggleDiagnostics(false);
        this.diagnosticsModal.querySelector('.gn-d-overlay').onclick = () => this._toggleDiagnostics(false);
        this.diagnosticsModal.querySelector('#gn-d-retry').onclick = () => this.retryConnection();
        this.diagnosticsModal.querySelector('#gn-d-export').onclick = () => this._exportDiagnostics();

        this.diagnosticsModal.style.pointerEvents = 'auto';
        document.body.appendChild(this.diagnosticsModal);
        this._renderDiagnostics();
    }

    _toggleDiagnostics(show) {
        if (!this.diagnosticsModal) return;
        const shouldShow = show ?? !this.diagnosticsModal.classList.contains('visible');
        this.diagnosticsModal.classList.toggle('visible', shouldShow);
        if (shouldShow) this._renderDiagnostics();
    }

    openDiagnostics() {
        this._toggleDiagnostics(true);
    }

    closeDiagnostics() {
        this._toggleDiagnostics(false);
    }

    _toggleFriends() {
        const ui = this.grid.modules.get('core.ui');
        if (ui?.friendsList) {
            ui.friendsList.toggle();
        }
    }

    _toggleParty() {
        const ui = this.grid.modules.get('core.ui');
        if (ui?.partyHUD) {
            ui.partyHUD.toggle();
        }
    }

    _setStatus(status, options = {}) {
        this.connectionStatus = status;
        this._emit('status-changed', {
            status,
            health: this.connectionHealth,
            nextReconnectAt: this.nextReconnectAt
        });
        this._updateStatusWidget();
        if (!options.skipHealth) {
            this._updateHealthFromMetrics();
        }
    }

    _resetReconnectState() {
        this.reconnectAttempts = 0;
        this.metrics.reconnectAttempts = 0;
        this.reconnectDelay = 2000;
        this.nextReconnectAt = null;
        this.totalPings = 0;
        this.lostPings = 0;
        this.latencySamples = [];
        this.metrics.latencyMs = null;
        this.metrics.jitterMs = 0;
        this.metrics.packetLoss = 0;
        this._renderDiagnostics();
    }

    _scheduleReconnect(reason = 'unknown') {
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
        }

        this.reconnectAttempts += 1;
        this.metrics.reconnectAttempts = this.reconnectAttempts;
        this.reconnectDelay = Math.min(this.maxReconnectDelay, this.reconnectDelay * (this.reconnectAttempts > 1 ? 2 : 1));
        this.nextReconnectAt = Date.now() + this.reconnectDelay;

        this._setStatus('reconnecting', { skipHealth: true });
        this._logDiagnostic('reconnect-scheduled', { reason, delay: this.reconnectDelay });

        this.reconnectTimer = setTimeout(() => {
            this._connect();
        }, this.reconnectDelay);
        this._renderDiagnostics();
    }

    retryConnection() {
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        this._setStatus('reconnecting', { skipHealth: true });
        this._logDiagnostic('manual-retry', { message: 'User requested immediate retry' });
        this._connect();
    }

    _startLatencySampling() {
        this._stopLatencySampling();
        this._sendLatencyPing();
        this.pingInterval = setInterval(() => this._sendLatencyPing(), this.pingFrequencyMs);
    }

    _stopLatencySampling() {
        if (this.pingInterval) {
            clearInterval(this.pingInterval);
            this.pingInterval = null;
        }
        this.inflightPings.forEach((record) => clearTimeout(record.timeout));
        this.inflightPings.clear();
    }

    _sendLatencyPing() {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;

        const id = `ping-${Date.now()}-${Math.random().toString(36).substr(2, 5)}`;
        const sentAt = Date.now();
        const timeout = setTimeout(() => this._handlePingTimeout(id), this.pingTimeoutMs);
        this.inflightPings.set(id, { sentAt, timeout });
        this.totalPings += 1;

        this.send({
            type: 'latency-ping',
            id,
            sentAt
        });
    }

    _handleLatencyPong(msg) {
        const record = this.inflightPings.get(msg.id);
        if (record) {
            clearTimeout(record.timeout);
            this.inflightPings.delete(msg.id);
        }

        if (!record) return;

        const latency = Math.max(0, Date.now() - msg.sentAt);
        this.metrics.latencyMs = latency;
        this.latencySamples.push(latency);
        if (this.latencySamples.length > 20) this.latencySamples.shift();

        // Calculate jitter as average delta between samples
        if (this.latencySamples.length > 1) {
            let totalDelta = 0;
            for (let i = 1; i < this.latencySamples.length; i++) {
                totalDelta += Math.abs(this.latencySamples[i] - this.latencySamples[i - 1]);
            }
            this.metrics.jitterMs = Math.round(totalDelta / (this.latencySamples.length - 1));
        }

        this.metrics.packetLoss = this.totalPings
            ? Math.min(100, Math.max(0, Math.round((this.lostPings / this.totalPings) * 100)))
            : 0;

        this._updateHealthFromMetrics();
    }

    _handlePingTimeout(id) {
        if (this.inflightPings.has(id)) {
            this.inflightPings.delete(id);
            this.lostPings += 1;
            this.metrics.packetLoss = this.totalPings
                ? Math.min(100, Math.max(0, Math.round((this.lostPings / this.totalPings) * 100)))
                : 0;
            this._logDiagnostic('ping-timeout', { message: 'Latency probe timed out' });
            this._updateHealthFromMetrics();
        }
    }

    _updateHealthFromMetrics() {
        let nextHealth = this.connectionHealth;
        const degraded = (this.metrics.latencyMs ?? 0) > 250 ||
            this.metrics.jitterMs > 50 ||
            this.metrics.packetLoss > 5;

        if (['connecting', 'reconnecting', 'disconnected'].includes(this.connectionStatus)) {
            nextHealth = 'reconnecting';
        } else {
            nextHealth = degraded ? 'unstable' : 'good';
            if (degraded && this.connectionStatus === 'connected') {
                this._setStatus('unstable', { skipHealth: true });
            } else if (!degraded && this.connectionStatus === 'unstable') {
                this._setStatus('connected', { skipHealth: true });
            }
        }

        this.connectionHealth = nextHealth;
        this._emit('metrics', { ...this.metrics, health: this.connectionHealth });
        this._updateStatusWidget();
        this._renderDiagnostics();
    }

    _updateStatusWidget() {
        if (!this.statusWidget) return;

        const dot = this.statusWidget.querySelector('.gn-widget-dot');
        const sub = this.statusWidget.querySelector('.gn-widget-sub');

        let color = '#00e676';
        let text = 'Good connection';

        if (this.connectionStatus === 'reconnecting' || this.connectionStatus === 'connecting') {
            color = '#ffb300';
            if (this.nextReconnectAt) {
                const seconds = Math.max(0, Math.round((this.nextReconnectAt - Date.now()) / 1000));
                text = `Retrying in ${seconds}s`;
            } else {
                text = 'Reconnecting...';
            }
        } else if (this.connectionStatus === 'unstable' || this.connectionHealth === 'unstable') {
            color = '#ff9800';
            text = 'Unstable link';
        } else if (this.connectionStatus === 'disconnected') {
            color = '#ef4444';
            text = 'Disconnected';
        } else if (this.metrics.latencyMs !== null) {
            text = `${this.metrics.latencyMs} ms, ${this.metrics.packetLoss}% loss`;
        }

        dot.style.background = color;
        dot.style.boxShadow = `0 0 10px ${color}`;
        sub.textContent = text;
    }

    _renderDiagnostics() {
        if (!this.diagnosticsModal) return;

        const latency = this.diagnosticsModal.querySelector('#gn-m-latency');
        const jitter = this.diagnosticsModal.querySelector('#gn-m-jitter');
        const loss = this.diagnosticsModal.querySelector('#gn-m-loss');
        const reconnects = this.diagnosticsModal.querySelector('#gn-m-reconnects');
        const peerDetails = this.diagnosticsModal.querySelector('#gn-peer-details');
        const logList = this.diagnosticsModal.querySelector('#gn-log-list');

        latency.textContent = this.metrics.latencyMs !== null ? `${this.metrics.latencyMs} ms` : '--';
        jitter.textContent = `${this.metrics.jitterMs} ms`;
        loss.textContent = `${this.metrics.packetLoss}%`;
        reconnects.textContent = `${this.metrics.reconnectAttempts}`;

        if (peerDetails) {
            peerDetails.innerHTML = '';
            const peers = this._getDisplayPeers();
            if (!peers.length) {
                const empty = document.createElement('div');
                empty.className = 'gn-empty-state';
                empty.textContent = 'No peers visible for this instance.';
                peerDetails.appendChild(empty);
            } else {
                peers.forEach((peer) => {
                    peerDetails.appendChild(this._renderPeerDiagnosticsCard(peer));
                });
            }
        }

        if (logList) {
            logList.innerHTML = '';
            this.diagnosticsLog.slice(0, 30).forEach(entry => {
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

    _exportDiagnostics() {
        const payload = {
            exportedAt: new Date().toISOString(),
            metrics: { ...this.metrics, health: this.connectionHealth },
            peers: this._getDisplayPeers().map(peer => this._getPeerSummary(peer)),
            events: this.diagnosticsLog
        };
        const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'network-diagnostics.json';
        a.click();
        URL.revokeObjectURL(url);
    }

    _logDiagnostic(type, details = {}) {
        this.diagnosticsLog.unshift({
            type,
            timestamp: Date.now(),
            ...details
        });
        if (this.diagnosticsLog.length > 100) {
            this.diagnosticsLog = this.diagnosticsLog.slice(0, 100);
        }
        this._renderDiagnostics();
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

    _wireVoiceQuality() {
        const voice = this.grid.modules.get('core.voice');
        if (!voice?.api?.on) {
            setTimeout(() => this._wireVoiceQuality(), 2000);
            return;
        }
        voice.api.on('quality-update', ({ peerId, quality, metrics }) => {
            this._setPeerQuality(peerId, quality, metrics);
        });
    }

    _setPeerQuality(peerId, quality, metrics = {}) {
        this.peerQuality.set(peerId, { quality, metrics });
        this._renderPeerList();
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
        this.peerQuality.delete(peerId);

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

    getPeerQuality(peerId = null) {
        if (peerId) return this.peerQuality.get(peerId) || null;
        return Array.from(this.peerQuality.entries()).map(([id, data]) => ({
            peerId: id,
            ...data
        }));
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
                submenu: this._buildEnterLayerSubmenu(publicKey, onAction)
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

        // Add layer permissions section
        this._addLayerPermissionsToMenu(menuItems, publicKey, peerName);

        return { menuItems, peerName, publicKey };
    }

    // Add layer permission toggles to a context menu
    _addLayerPermissionsToMenu(menuItems, publicKey, peerName) {
        const permissions = this.grid.modules.get('core.permissions');
        const spaces = this.grid.modules.get('core.spaces');
        const users = this.grid.modules.get('core.users');
        const ui = this.ui?.api;

        if (!permissions || !spaces || !users) return;

        const currentUser = users.api.getCurrentUser?.();
        const currentLayer = spaces.api.getActiveLayer?.() ?? 0;

        menuItems.push({ separator: true });
        menuItems.push({ header: 'Layer Permissions' });

        // Show ALL layers (0-4) that the user owns, not just loaded ones
        const layersToShow = [];
        for (let layerId = 0; layerId < 5; layerId++) {
            const layerInfo = spaces.api.getLayerInfo?.(layerId);
            const isOwner = layerInfo?.owner === currentUser?.publicKey;

            // Layer is owned if:
            // 1. It has explicit owner set to current user, OR
            // 2. It's an empty/uninitialized layer (treat as owned by default)
            if (isOwner || !layerInfo || !layerInfo.owner) {
                layersToShow.push(layerId);
            }
        }

        console.log('[Network] Layers to show permissions for:', layersToShow);

        // Add permission toggles for each layer
        let hasOwnedLayers = false;
        layersToShow.forEach(layerId => {
            const layerInfo = spaces.api.getLayerInfo?.(layerId);
            const layerName = layerInfo?.name || `Layer ${layerId}`;

            hasOwnedLayers = true;
            const currentLevel = permissions.api.getLevel?.(publicKey, layerId) || 0;

            // Build submenu for permission levels
            const permissionSubmenu = [
                {
                    label: 'None (Revoke Access)',
                    icon: currentLevel === 0 ? '✓' : '○',
                    action: () => {
                        console.log(`[Network] Setting ${peerName} to None on ${layerName}`);
                        permissions.api.disallowUser?.(publicKey, layerId);
                        permissions.api.revoke?.(publicKey, layerId);
                        ui?.showNotification?.(`Removed ${peerName} from ${layerName}`);
                    }
                },
                { separator: true },
                {
                    label: 'Viewer (Can View Only)',
                    icon: currentLevel === 1 ? '✓' : '○',
                    action: () => {
                        console.log(`[Network] Setting ${peerName} to Viewer on ${layerName}`);
                        permissions.api.allowUser?.(publicKey, layerId);
                        permissions.api.grant?.(publicKey, 1, layerId);
                        ui?.showNotification?.(`${peerName}: Viewer on ${layerName}`);
                    }
                },
                {
                    label: 'Editor (Can Spawn/Modify)',
                    icon: currentLevel === 2 ? '✓' : '○',
                    action: () => {
                        console.log(`[Network] Setting ${peerName} to Editor on ${layerName}`);
                        permissions.api.allowUser?.(publicKey, layerId);
                        permissions.api.grant?.(publicKey, 2, layerId);
                        ui?.showNotification?.(`${peerName}: Editor on ${layerName}`);
                    }
                },
                {
                    label: 'Admin (Can Manage Space)',
                    icon: currentLevel === 3 ? '✓' : '○',
                    action: () => {
                        console.log(`[Network] Setting ${peerName} to Admin on ${layerName}`);
                        permissions.api.allowUser?.(publicKey, layerId);
                        permissions.api.grant?.(publicKey, 3, layerId);
                        ui?.showNotification?.(`${peerName}: Admin on ${layerName}`);
                    }
                }
            ];

            const levelName = ['None', 'Viewer', 'Editor', 'Admin', 'Owner'][currentLevel] || 'None';
            menuItems.push({
                label: `${layerName}${layerId === currentLayer ? ' (current)' : ''}`,
                icon: currentLevel > 0 ? '🔓' : '🔒',
                submenu: permissionSubmenu
            });
        });

        // If no owned layers, show a message
        if (!hasOwnedLayers) {
            menuItems.push({
                label: 'No owned layers',
                disabled: true,
                action: () => {}
            });
        }
    }

    // Build submenu for entering a user's layers
    _buildEnterLayerSubmenu(publicKey, onAction) {
        const spaces = this.grid.modules.get('core.spaces');
        const ui = this.ui?.api;

        // Build list of layers to show (0-4)
        const layerSubmenu = [];
        for (let i = 0; i < 5; i++) {
            layerSubmenu.push({
                label: `Layer ${i}`,
                icon: i === 0 ? '🏠' : '📁',
                action: async () => {
                    console.log(`[Network] Attempting to enter Layer ${i} for user ${publicKey?.slice(0, 8)}...`);
                    if (spaces?.api?.enterUserLayer) {
                        try {
                            await spaces.api.enterUserLayer(publicKey, i);
                            ui?.showNotification?.(`Entering Layer ${i}...`);
                            console.log(`[Network] Successfully entered Layer ${i}`);
                        } catch (error) {
                            console.error(`[Network] Failed to enter Layer ${i}:`, error);
                            ui?.showNotification?.(`Failed to enter Layer ${i}`);
                        }
                    } else {
                        console.error('[Network] enterUserLayer API not available');
                    }
                    onAction?.('enter-layer', i);
                }
            });
        }

        return layerSubmenu;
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

    async _saveAllowIncomingConnectionsSetting(value) {
        const storage = this.grid.modules.get('core.storage');
        if (!storage?.api?.setUserSetting) return;

        try {
            await storage.api.setUserSetting('allowIncomingConnections', value);
            console.log(`[Network] Allow incoming connections preference saved: ${value}`);
        } catch (e) {
            console.error('[Network] Failed to save allow incoming connections setting:', e);
        }
    }

    async _loadAllowIncomingConnectionsSetting() {
        const storage = this.grid.modules.get('core.storage');
        if (!storage?.api?.getUserSettings) return null;

        try {
            const settings = await storage.api.getUserSettings();
            return settings.allowIncomingConnections;
        } catch (e) {
            console.error('[Network] Failed to load allow incoming connections setting:', e);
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
