import { NetworkManager } from './NetworkManager.js';
import { RoomChatManager } from './RoomChatManager.js';

export default {
    async onLoad(grid, ctx) {
        this.grid = grid;
        console.log('core.network loading...');

        this.manager = new NetworkManager(grid);

        // Hot reload: listeners other modules registered on the previous
        // manager (presence, voice, files, chat, users, permissions) are
        // re-attached BEFORE init() so they see the reconnection events.
        const previous = ctx?.previousState;
        if (previous?.netListeners) {
            for (const [event, handlers] of previous.netListeners) {
                for (const handler of handlers) {
                    this.manager.on(event, handler);
                }
            }
        }

        await this.manager.init();

        // Bind all API methods BEFORE initializing ChatManager
        // This ensures ChatManager can properly attach event listeners
        this.api.toggle = this.api.toggle.bind(this);
        this.api.getPeers = this.api.getPeers.bind(this);
        this.api.getConnectionStatus = this.api.getConnectionStatus.bind(this);
        this.api.pingPeer = this.api.pingPeer.bind(this);
        this.api.getDiscoverable = this.api.getDiscoverable.bind(this);
        this.api.setDiscoverable = this.api.setDiscoverable.bind(this);
        this.api.getClientId = this.api.getClientId.bind(this);
        this.api.on = this.api.on.bind(this);
        this.api.off = this.api.off.bind(this);
        this.api.sendMessage = this.api.sendMessage.bind(this);
        this.api.sendSignedToPeer = this.api.sendSignedToPeer.bind(this);
        this.api.broadcast = this.api.broadcast.bind(this);
        this.api.sendSigned = this.api.sendSigned.bind(this);
        this.api.broadcastSigned = this.api.broadcastSigned.bind(this);
        this.api.getVerifiedPeers = this.api.getVerifiedPeers.bind(this);
        this.api.isPeerVerified = this.api.isPeerVerified.bind(this);
        this.api.sendFriendEvent = this.api.sendFriendEvent.bind(this);
        this.api.getPeerByPublicKey = this.api.getPeerByPublicKey.bind(this);
        this.api.getPeerById = this.api.getPeerById.bind(this);
        this.api.disconnectPeer = this.api.disconnectPeer.bind(this);
        this.api.getRecentConnections = this.api.getRecentConnections.bind(this);
        this.api.buildPeerContextMenu = this.api.buildPeerContextMenu.bind(this);
        this.api.getChatManager = this.api.getChatManager.bind(this);
        this.api.getCollabChatManager = this.api.getCollabChatManager.bind(this);
        this.api.sendToPublicKey = this.api.sendToPublicKey.bind(this);
        this.api.getMetrics = this.api.getMetrics.bind(this);
        this.api.getDiagnostics = this.api.getDiagnostics.bind(this);
        this.api.retryConnection = this.api.retryConnection.bind(this);
        this.api.getConnectionHealth = this.api.getConnectionHealth.bind(this);
        this.api.getPeerQuality = this.api.getPeerQuality.bind(this);
        this.api.openDiagnostics = this.api.openDiagnostics.bind(this);

        // Initialize room chat AFTER API methods are bound
        this.chat = new RoomChatManager(grid);
        if (previous?.chatListeners) {
            for (const [event, handlers] of previous.chatListeners) {
                for (const handler of handlers) {
                    this.chat.on(event, handler);
                }
            }
        }
        await this.chat.init();
        this.api.chat = this.chat.getPublicAPI();
    },

    // Closes the socket without triggering auto-reconnect and stops
    // timers. On a hot reload, foreign listeners on the manager's emitter
    // and the chat emitter are captured (after our own internal handlers
    // detach) and re-attached by the next instance.
    async onUnload(grid, { reloading } = {}) {
        await this.manager?.quiesce?.();

        // Chat detaches its own manager listeners first, so the captured
        // sets below contain only foreign handlers.
        this.chat?.destroy?.();

        let state;
        if (reloading && this.manager) {
            state = {
                netListeners: new Map(
                    [...this.manager.eventListeners]
                        .filter(([, handlers]) => handlers.size > 0)
                        .map(([event, handlers]) => [event, new Set(handlers)])
                ),
                chatListeners: this.chat
                    ? new Map(
                        [...this.chat.listeners]
                            .filter(([, handlers]) => handlers.size > 0)
                            .map(([event, handlers]) => [event, new Set(handlers)])
                    )
                    : null,
            };
        }

        this.manager?.destroy();
        this.manager = null;
        this.chat = null;
        return state;
    },

    api: {
        toggle() {
            this.manager.toggle();
        },

        getPeers() {
            return this.manager.peers || [];
        },

        getConnectionStatus() {
            return this.manager?.connectionStatus || 'disconnected';
        },

        pingPeer(peerId) {
            const peer = this.manager.peers.find(p => p.id === peerId);
            if (peer) {
                this.manager._pingPeer(peer);
            }
        },

        getDiscoverable() {
            return this.manager.discoverable;
        },

        async setDiscoverable(value) {
            await this.manager.setDiscoverable(value);
        },

        getClientId() {
            return this.manager.clientId;
        },

        on(event, callback) {
            if (this.manager?.on) {
                this.manager.on(event, callback);
            }
        },

        off(event, callback) {
            if (this.manager?.off) {
                this.manager.off(event, callback);
            }
        },

        sendMessage(peerId, data) {
            this.manager.sendMessage(peerId, data);
        },

        async sendSignedToPeer(peerId, type, payload) {
            return await this.manager.sendSignedToPeer(peerId, type, payload);
        },

        broadcast(data) {
            this.manager.broadcast(data);
        },

        async sendSigned(type, payload) {
            return await this.manager.sendSigned(type, payload);
        },

        async broadcastSigned(type, payload) {
            return await this.manager.broadcastSigned(type, payload);
        },

        async sendFriendEvent(peerId, event) {
            return await this.manager.sendFriendEvent(peerId, event);
        },

        getPeerByPublicKey(publicKey) {
            return this.manager.getPeerByPublicKey(publicKey);
        },

        getPeerById(peerId) {
            return this.manager.getPeerById(peerId);
        },

        getVerifiedPeers() {
            return this.manager.getVerifiedPeers();
        },

        isPeerVerified(publicKey) {
            return this.manager.isPeerVerified(publicKey);
        },

        disconnectPeer(peerId) {
            this.manager.disconnectPeer(peerId);
        },

        getRecentConnections() {
            return this.manager.getRecentConnections();
        },

        buildPeerContextMenu(peer, options = {}) {
            return this.manager.buildPeerContextMenu(peer, options);
        },

        getChatManager() {
            return this.chat;
        },

        getCollabChatManager() {
            return this.chat;
        },

        sendToPublicKey(publicKey, data) {
            return this.manager.sendToPublicKey(publicKey, data);
        },

        getMetrics() {
            return { ...this.manager.metrics, health: this.manager.connectionHealth };
        },

        getDiagnostics() {
            return {
                metrics: { ...this.manager.metrics, health: this.manager.connectionHealth },
                log: [...this.manager.diagnosticsLog]
            };
        },

        retryConnection() {
            this.manager.retryConnection();
        },

        getConnectionHealth() {
            return this.manager.connectionHealth;
        },

        getPeerQuality(peerId = null) {
            return this.manager.getPeerQuality(peerId);
        },

        openDiagnostics() {
            this.manager.openDiagnostics();
        }
    }
};
