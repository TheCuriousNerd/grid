export class DirectMessageManager {
    // Live module lookups (never cached): hot-swapped modules are always current.
    get network() { return this.grid.modules.get('core.network'); }
    get users() { return this.grid.modules.get('core.users'); }
    get ui() { return this.grid.modules.get('core.ui'); }

    constructor(grid) {
        this.grid = grid;

        this.threads = new Map(); // publicKey -> messages[]
        this.eventListeners = new Map();

        this._handleNetworkMessage = this._handleNetworkMessage.bind(this);
    }

    async init() {

        if (this.network?.api?.on) {
            this.network.api.on('message', this._handleNetworkMessage);
        }
    }

    destroy() {
        if (this.network?.api?.off) {
            this.network.api.off('message', this._handleNetworkMessage);
        }
        this.eventListeners.clear();
        this.threads.clear();
    }

    async sendDirectMessage(targetPublicKeyOrId, text) {
        if (!text) return;

        const peer = this._resolvePeer(targetPublicKeyOrId);
        if (!peer?.id) {
            this.ui?.api?.showNotification?.('Friend is not connected', 2500);
            return;
        }

        const payload = {
            type: 'chat', // DM payload type on direct-message channel
            text,
            timestamp: Date.now(),
            from: this.users?.api?.getPublicKey?.() || null
        };

        this.network.api.sendMessage(peer.id, payload);
        this._storeMessage(peer.publicKey || peer.id, { ...payload, direction: 'out' });
    }

    getThread(publicKey) {
        return this.threads.get(publicKey) || [];
    }

    _resolvePeer(targetPublicKeyOrId) {
        if (!this.network?.api) return null;
        if (!targetPublicKeyOrId) return null;

        const peers = this.network.api.getPeers?.() || [];
        return peers.find(p => p.id === targetPublicKeyOrId || p.publicKey === targetPublicKeyOrId) || null;
    }

    _handleNetworkMessage(msg) {
        if (!msg?.data) return;
        if (msg.data.type !== 'chat') return;

        const peer = this._resolvePeer(msg.from) || {};
        const publicKey = peer.publicKey || msg.data.from || msg.from;

        const message = {
            ...msg.data,
            direction: 'in',
            from: publicKey
        };

        this._storeMessage(publicKey, message);
        this._emit('message', { publicKey, message });

        const senderLabel = peer.name || publicKey?.slice(0, 8) || 'Someone';
        this.ui?.api?.showNotification?.(`DM from ${senderLabel}`, 3000);
    }

    _storeMessage(publicKey, message) {
        if (!publicKey) return;
        if (!this.threads.has(publicKey)) {
            this.threads.set(publicKey, []);
        }
        this.threads.get(publicKey).push(message);
    }

    // Event helpers
    _emit(event, data) {
        const listeners = this.eventListeners.get(event);
        if (listeners) {
            listeners.forEach(cb => {
                try {
                    cb(data);
                } catch (e) {
                    console.error(`[Chat] Error in ${event} listener:`, e);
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
}
