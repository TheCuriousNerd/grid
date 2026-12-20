// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { privacy } from '../users/Privacy.js';
const HISTORY_FILE = 'direct_messages.json';
const LEGACY_CACHE_KEY = 'directMessages:v1';
const MAX_MESSAGES_PER_THREAD = 500;

export class DirectMessageManager {
    // Live module lookups (never cached): hot-swapped modules are always current.
    get network() { return this.grid.modules.get('core.network'); }
    get users() { return this.grid.modules.get('core.users'); }
    get storage() { return this.grid.modules.get('core.storage'); }
    get crypto() { return this.grid.modules.get('core.crypto'); }
    get ui() { return this.grid.modules.get('core.ui'); }

    constructor(grid) {
        this.grid = grid;
        this.threads = new Map(); // publicKey -> signed messages[]
        this.eventListeners = new Map();
        this._persistQueue = Promise.resolve();
        this._handleSignedMessage = this._handleSignedMessage.bind(this);
    }

    async init() {
        await this._loadThreads();
        this.network?.api?.on?.('direct-chat', this._handleSignedMessage);
    }

    async destroy() {
        this.closed = true;
        this.network?.api?.off?.('direct-chat', this._handleSignedMessage);
        this._persistThreads();
        await this._persistQueue;
        this.eventListeners.clear();
        this.threads.clear();
    }

    async sendDirectMessage(targetPublicKeyOrId, text) {
        const cleanText = String(text || '').trim();
        if (!cleanText) return null;

        const peer = this._resolvePeer(targetPublicKeyOrId);
        if (!peer?.id || !peer.publicKey) {
            this.ui?.api?.showNotification?.('Friend is not connected', 2500);
            return null;
        }

        const from = this.users?.api?.getPublicKey?.() || null;
        if (!from) throw new Error('Your profile identity is unavailable');

        const payload = {
            id: crypto.randomUUID?.() || `dm-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            from,
            to: peer.publicKey,
            text: cleanText.slice(0, 8000),
            timestamp: Date.now()
        };
        let signed;
        try {
            signed = await this.network?.api?.sendSignedToPeer?.(
                peer.id,
                'direct-chat',
                payload
            );
        } catch (error) {
            console.error('[Chat] Could not sign direct message:', error);
            this.ui?.api?.showNotification?.('Could not sign the direct message', 3000);
            return null;
        }
        if (!signed?.signature || signed.signer !== from) {
            this.ui?.api?.showNotification?.('Could not sign the direct message', 3000);
            return null;
        }

        const message = {
            ...payload,
            direction: 'out',
            signed: true,
            verified: true,
            signer: signed.signer,
            signature: signed.signature,
            signedAt: signed.data?.timestamp || payload.timestamp,
            envelope: structuredClone(signed.data)
        };
        this._storeMessage(peer.publicKey, message);
        this._emit('message', { publicKey: peer.publicKey, message });
        return message;
    }

    getThread(publicKey) {
        return this.threads.get(publicKey) || [];
    }

    listThreads() {
        return Array.from(this.threads, ([publicKey, messages]) => ({
            publicKey,
            messageCount: messages.length,
            lastMessageAt: messages.at(-1)?.timestamp || 0
        })).sort((a, b) => b.lastMessageAt - a.lastMessageAt);
    }

    clearThread(publicKey) {
        if (!publicKey || !this.threads.has(publicKey)) return false;
        this.threads.delete(publicKey);
        this._persistThreads();
        this._emit('message', { publicKey, cleared: true });
        return true;
    }

    _resolvePeer(targetPublicKeyOrId) {
        if (!this.network?.api || !targetPublicKeyOrId) return null;
        const peers = this.network.api.getPeers?.() || [];
        return peers.find((peer) =>
            peer.id === targetPublicKeyOrId || peer.publicKey === targetPublicKeyOrId
        ) || null;
    }

    _handleSignedMessage(event) {
        // Waiting for the user must never stall the network dispatch queue.
        void this._receive(event);
    }

    async _receive(event) {
        const payload = event?.payload;
        const ownKey = this.users?.api?.getPublicKey?.();
        if (!event?.verified || !event.signer || !payload ||
            event.signer !== payload.from || payload.to !== ownKey ||
            typeof payload.id !== 'string' || payload.id.length > 100 ||
            typeof payload.text !== 'string' || payload.text.length > 8000 ||
            !Number.isFinite(payload.timestamp)) {
            console.warn('[Chat] Ignoring invalid or misaddressed direct message');
            return;
        }

        const peer = this._resolvePeer(event.fromPeerId) || {};
        const publicKey = event.signer;
        if (peer.publicKey && peer.publicKey !== publicKey) {
            console.warn('[Chat] Ignoring direct message with peer identity mismatch');
            return;
        }

        const policy = privacy(this.grid);
        if (policy && (!(await policy.allow('messages', publicKey)) || this.closed)) return;
        const message = {
            ...payload,
            direction: 'in',
            signed: true,
            verified: true,
            signer: event.signer,
            signature: event.signature,
            signedAt: event.timestamp || payload.timestamp,
            envelope: {
                type: 'direct-chat',
                payload: structuredClone(payload),
                timestamp: event.timestamp || payload.timestamp,
                ...(event.clockId ? { clockId: event.clockId } : {})
            }
        };

        if (!this._storeMessage(publicKey, message)) return;
        this._emit('message', { publicKey, message });

        const senderLabel = peer.name || publicKey.slice(0, 8) || 'Someone';
        this.ui?.api?.showNotification?.(`DM from ${senderLabel}`, 3000);
    }

    _storeMessage(publicKey, message) {
        if (!publicKey || !message?.id) return false;
        if (!this.threads.has(publicKey)) this.threads.set(publicKey, []);
        const thread = this.threads.get(publicKey);
        if (thread.some((entry) => entry.id === message.id)) return false;
        thread.push(message);
        if (thread.length > MAX_MESSAGES_PER_THREAD) {
            thread.splice(0, thread.length - MAX_MESSAGES_PER_THREAD);
        }
        this._persistThreads();
        return true;
    }

    async _loadThreads() {
        let cached = await this.storage?.api?.readFile?.(HISTORY_FILE);
        const fromLegacy = !cached;
        if (fromLegacy) cached = this.storage?.api?.get?.(LEGACY_CACHE_KEY);
        if (!cached || cached.version !== 1 || !Array.isArray(cached.threads)) return;
        for (const [publicKey, messages] of cached.threads.slice(0, 100)) {
            if (typeof publicKey !== 'string' || !Array.isArray(messages)) continue;
            const valid = [];
            for (const message of messages.slice(-MAX_MESSAGES_PER_THREAD)) {
                if (await this._verifyStoredMessage(message, publicKey)) valid.push(message);
            }
            if (valid.length) this.threads.set(publicKey, valid);
        }
        // Copy the old localStorage cache into stable profile-scoped storage.
        if (fromLegacy) this._persistThreads();
    }

    async _verifyStoredMessage(message, threadKey) {
        if (message?.signed !== true || typeof message.id !== 'string' ||
            typeof message.text !== 'string' || typeof message.signature !== 'string' ||
            !message.signer || !message.envelope) return false;
        const payload = message.envelope.payload;
        if (message.envelope.type !== 'direct-chat' || payload?.id !== message.id ||
            payload.from !== message.from || payload.to !== message.to ||
            payload.text !== message.text || payload.timestamp !== message.timestamp ||
            message.signer !== message.from ||
            ![message.from, message.to].includes(threadKey)) return false;
        const verified = await this.crypto?.api?.verify?.({
            data: message.envelope,
            signature: message.signature,
            signer: message.signer
        });
        message.verified = verified === true;
        return message.verified;
    }

    _persistThreads() {
        const payload = {
            version: 1,
            threads: Array.from(this.threads, ([publicKey, messages]) => [
                publicKey,
                messages.slice(-MAX_MESSAGES_PER_THREAD)
            ])
        };
        if (this.storage?.api?.saveFile) {
            this._persistQueue = this._persistQueue
                .then(() => this.storage.api.saveFile(HISTORY_FILE, payload))
                .catch((error) => console.error('[Chat] Could not persist signed history:', error));
        } else {
            this.storage?.api?.set?.(LEGACY_CACHE_KEY, payload);
        }
    }

    _emit(event, data) {
        const listeners = this.eventListeners.get(event);
        if (listeners) {
            listeners.forEach((callback) => {
                try {
                    callback(data);
                } catch (error) {
                    console.error(`[Chat] Error in ${event} listener:`, error);
                }
            });
        }
    }

    on(event, callback) {
        if (!this.eventListeners.has(event)) this.eventListeners.set(event, new Set());
        this.eventListeners.get(event).add(callback);
    }

    off(event, callback) {
        this.eventListeners.get(event)?.delete(callback);
    }
}
