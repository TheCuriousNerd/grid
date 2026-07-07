import { NetworkPanel } from '../ui/NetworkPanel.js';
export class NetworkManager {
    constructor(grid) {
        this.grid = grid;
        this.ui = null;
        this.users = null;
        this.crypto = null;
        this.panelUI = null; // NetworkPanel (ui/NetworkPanel.js) — all DOM lives there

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
        this.panelUI = new NetworkPanel(this);
        this.panelUI.init();
        this._wireVoiceQuality();

        // Expose helper for other modules
        this.sendToPublicKey = this.sendToPublicKey.bind(this);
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

    // --- Panel UI delegation (DOM lives in ui/NetworkPanel.js) ---
    _renderPeerList() { this.panelUI?.renderPeerList(); }
    _updateStatusWidget() { this.panelUI?.updateStatusWidget(); }
    _renderDiagnostics() { this.panelUI?.renderDiagnostics(); }
    _toggleDiagnostics(show) { this.panelUI?.toggleDiagnostics(show); }
    toggle() { this.panelUI?.toggle(); }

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

    openDiagnostics() {
        this._toggleDiagnostics(true);
    }

    closeDiagnostics() {
        this._toggleDiagnostics(false);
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
                },
                { separator: true },
                {
                    label: 'Kick From Layer Now',
                    icon: '👢',
                    action: () => {
                        const kicked = spaces.api.kickVisitor?.(publicKey, layerId);
                        ui?.showNotification?.(kicked
                            ? `Kicked ${peerName} from ${layerName}`
                            : `${peerName} is not reachable`);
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
