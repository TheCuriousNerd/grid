export class RoomChatManager {
    // Live module lookups (never cached): hot-swapped modules are always current.
    get network() { return this.grid.modules.get('core.network'); }
    get storage() { return this.grid.modules.get('core.storage'); }
    get users() { return this.grid.modules.get('core.users'); }
    get presence() { return this.grid.modules.get('core.presence'); }
    get crypto() { return this.grid.modules.get('core.crypto'); }

    constructor(grid) {
        this.grid = grid;

        this.rooms = new Map();
        this.auditLog = [];
        this.offlineQueue = [];
        this.mutedUsers = new Set();
        this.blockedUsers = new Set();
        this.bannedTerms = ['spam', 'abuse', 'scam'];
        this.cacheKey = 'chatCache';

        this.listeners = new Map();
    }

    async init() {
        console.log('[RoomChat] Initializing collaboration chat manager');

        console.log('[RoomChat] Network module:', this.network ? 'found' : 'NOT FOUND');
        console.log('[RoomChat] Network API:', this.network?.api ? 'found' : 'NOT FOUND');

        await this._loadCache();
        this._hydrateBlockedFromNetwork();
        this._attachNetworkHandlers();

        console.log('[RoomChat] Initialization complete');

        // Flush any cached deltas when connected
        if (this._isConnected()) {
            this._flushOfflineQueue();
        }
    }

    // --- Public API ---
    getPublicAPI() {
        return {
            sendMessage: this.sendMessage.bind(this),
            deleteMessage: this.deleteMessage.bind(this),
            markMessageResolved: this.markMessageResolved.bind(this),
            pinToPlan: this.pinToPlan.bind(this),
            updatePlanItem: this.updatePlanItem.bind(this),
            markPlanResolved: this.markPlanResolved.bind(this),
            exportChat: this.exportChat.bind(this),
            getRoomState: this.getRoomState.bind(this),
            clearRoom: this.clearRoom.bind(this),
            getPlanSnapshot: this.getPlanSnapshot.bind(this),
            getAuditLog: this.getAuditLog.bind(this),
            getActiveRoomId: this.getActiveRoomId.bind(this),
            getMessageMeta: this.getMessageMeta.bind(this),
            muteUser: this.muteUser.bind(this),
            blockUser: this.blockUser.bind(this),
            on: this.on.bind(this),
            off: this.off.bind(this)
        };
    }

    // --- Initialization helpers ---
    _attachNetworkHandlers() {
        if (!this.network?.api?.on) {
            console.log('[RoomChat] Network API not available, cannot attach handlers');
            return;
        }

        // Handlers are kept so destroy() can unhook them. On a network
        // module reload only FOREIGN listeners are carried over, and these
        // must not be among them (the new chat manager re-registers).
        this._networkHandlers = {
            'room-chat': (event) => {
                const delta = event?.payload?.delta;
                if (!event?.verified || !event.signer || !delta) {
                    console.warn('[RoomChat] Ignoring unsigned or invalid room update');
                    return;
                }
                const authorKey = delta.message?.author?.publicKey;
                if (authorKey && authorKey !== event.signer) {
                    console.warn('[RoomChat] Ignoring room message with signer mismatch');
                    return;
                }
                this._applyDelta(delta, event.fromPeerId, {
                    signer: event.signer,
                    signature: event.signature,
                    signedAt: event.timestamp,
                    verified: true,
                    envelope: structuredClone({
                        type: 'room-chat',
                        payload: event.payload,
                        timestamp: event.timestamp
                    })
                });
            },
            'connected': () => {
                this._flushOfflineQueue();
            }
        };

        for (const [event, handler] of Object.entries(this._networkHandlers)) {
            this.network.api.on(event, handler);
        }

        console.log('[RoomChat] Event handlers attached successfully');
    }

    destroy() {
        if (this.network?.api?.off && this._networkHandlers) {
            for (const [event, handler] of Object.entries(this._networkHandlers)) {
                this.network.api.off(event, handler);
            }
        }
        this._networkHandlers = null;
    }

    _hydrateBlockedFromNetwork() {
        const blockedPeers = this.network?.manager?.blockedPeers;
        if (blockedPeers) {
            blockedPeers.forEach(pk => this.blockedUsers.add(pk));
        }
    }

    async _loadCache() {
        const cached = this.storage?.api?.get?.(this.cacheKey);
        if (!cached) return;

        if (cached.rooms) {
            Object.entries(cached.rooms).forEach(([roomId, roomData]) => {
                this.rooms.set(roomId, {
                    messages: roomData.messages || [],
                    plan: roomData.plan || { agenda: [], objectives: [], pinnedLinks: [] },
                    threads: new Map(roomData.threads || [])
                });
            });
        }

        if (Array.isArray(cached.auditLog)) {
            this.auditLog = cached.auditLog;
        }

        if (Array.isArray(cached.offlineQueue)) {
            this.offlineQueue = cached.offlineQueue;
        }

        if (Array.isArray(cached.mutedUsers)) {
            this.mutedUsers = new Set(cached.mutedUsers);
        }

        if (Array.isArray(cached.blockedUsers)) {
            this.blockedUsers = new Set(cached.blockedUsers);
        }

        for (const room of this.rooms.values()) {
            for (const message of room.messages) {
                await this._reverifyCachedMessage(message);
            }
        }
    }

    async _reverifyCachedMessage(message) {
        const authentication = message?.authentication;
        if (!authentication) return;
        const signedMessage = authentication.envelope?.payload?.delta?.message;
        const stableFieldsMatch = authentication.envelope?.type === 'room-chat' &&
            signedMessage?.id === message.id && signedMessage?.roomId === message.roomId &&
            signedMessage?.text === message.text && signedMessage?.createdAt === message.createdAt &&
            signedMessage?.author?.publicKey === message.author?.publicKey &&
            authentication.signer === message.author?.publicKey;
        if (!stableFieldsMatch) {
            delete message.authentication;
            return;
        }
        const verified = await this.crypto?.api?.verify?.({
            data: authentication.envelope,
            signature: authentication.signature,
            signer: authentication.signer
        });
        if (verified === true) authentication.verified = true;
        else delete message.authentication;
    }

    _persistCache() {
        const serializedRooms = {};
        this.rooms.forEach((room, id) => {
            serializedRooms[id] = {
                messages: room.messages,
                plan: room.plan,
                threads: Array.from(room.threads?.entries?.() || [])
            };
        });

        const payload = {
            rooms: serializedRooms,
            auditLog: this.auditLog.slice(-200),
            offlineQueue: this.offlineQueue.slice(-200),
            mutedUsers: Array.from(this.mutedUsers),
            blockedUsers: Array.from(this.blockedUsers)
        };

        this.storage?.api?.set?.(this.cacheKey, payload);
    }

    // --- Room helpers ---
    _ensureRoom(roomId) {
        if (!this.rooms.has(roomId)) {
            this.rooms.set(roomId, {
                messages: [],
                plan: { agenda: [], objectives: [], pinnedLinks: [] },
                threads: new Map()
            });
        }
        return this.rooms.get(roomId);
    }

    getActiveRoomId() {
        const spaces = this.grid.modules.get('core.spaces');
        const ctx = spaces?.api?.getContext?.();
        if (ctx?.spaceId) return ctx.spaceId;
        if (ctx?.id) return ctx.id;
        const layer = spaces?.api?.getActiveLayer?.();
        if (typeof layer === 'number') return `layer-${layer}`;
        return 'global';
    }

    getRoomState(roomId = this.getActiveRoomId()) {
        const room = this._ensureRoom(roomId);
        return {
            ...room,
            roomId
        };
    }

    clearRoom(roomId = this.getActiveRoomId()) {
        const room = this._ensureRoom(roomId);
        room.messages = [];
        room.threads = new Map();

        this._addAuditEntry('room-cleared', { roomId });
        this._persistCache();
        this._emit('room-update', { roomId });
    }

    getPlanSnapshot(roomId = this.getActiveRoomId()) {
        const room = this._ensureRoom(roomId);
        return room.plan;
    }

    getAuditLog() {
        return this.auditLog;
    }

    // --- User metadata ---
    getMessageMeta(message) {
        const author = message?.author || {};
        const presence = author.publicKey ? this.presence?.api?.getPresence?.(author.publicKey) : null;
        const resolvedUser = this.users?.api?.getUserById?.(author.id) || author;

        return {
            name: resolvedUser?.name || author?.name || 'Unknown',
            role: resolvedUser?.role || author?.role || 'member',
            status: presence?.status || author?.status || 'active',
            color: resolvedUser?.color || presence?.color || '#a5b4fc',
            publicKey: author?.publicKey
        };
    }

    // --- Moderation ---
    muteUser(userId) {
        if (!userId) return;
        this.mutedUsers.add(userId);
        this._persistCache();
        this._emit('moderation', { type: 'mute', userId });
    }

    blockUser(publicKey) {
        if (!publicKey) return;
        this.blockedUsers.add(publicKey);
        this.network?.manager?.blockPeer?.({ publicKey });
        this._persistCache();
        this._emit('moderation', { type: 'block', publicKey });
    }

    _shouldIgnoreSender(fromPeerId, publicKey) {
        if (publicKey && this.blockedUsers.has(publicKey)) return true;
        if (fromPeerId && this.blockedUsers.has(fromPeerId)) return true;
        return false;
    }

    _filterMessage(text) {
        const lower = text.toLowerCase();
        const term = this.bannedTerms.find(t => lower.includes(t));
        if (term) {
            return {
                sanitized: text.replace(new RegExp(term, 'ig'), '***'),
                filtered: true,
                reason: `Contains blocked term: ${term}`
            };
        }
        return { sanitized: text, filtered: false, reason: null };
    }

    // --- Messaging ---
    sendMessage(text, options = {}) {
        const roomId = options.roomId || this.getActiveRoomId();
        const { sanitized, filtered, reason } = this._filterMessage(text);
        const user = this.users?.api?.getCurrentUser?.() || {};
        const presence = this.presence?.api?.getLocalPresence?.();
        const id = (typeof crypto !== 'undefined' && crypto.randomUUID) ? crypto.randomUUID() : `msg-${Date.now()}`;

        const message = {
            id,
            roomId,
            threadId: options.threadId || null,
            text: sanitized,
            createdAt: Date.now(),
            status: this._isConnected() ? 'sent' : 'queued',
            flags: {
                filtered,
                reason: filtered ? reason : null
            },
            author: {
                id: user.id,
                publicKey: user.publicKey,
                name: user.name,
                role: user.role || 'member',
                status: presence?.status || 'active',
                color: user.color
            }
        };

        this._ingestMessage(message, { local: true });
        this._broadcastDelta({ kind: 'message', message, roomId });
        return message;
    }

    deleteMessage(roomId, messageId, reason = 'deleted by moderator', { broadcast = true } = {}) {
        const room = this._ensureRoom(roomId);
        const target = room.messages.find(m => m.id === messageId);
        if (!target) return;

        target.status = 'deleted';
        target.flags = target.flags || {};
        target.flags.reason = reason;

        this._addAuditEntry('message-deleted', { roomId, messageId, reason });
        this._persistCache();
        this._emit('room-update', { roomId });

        if (broadcast) {
            this._broadcastDelta({ kind: 'delete', roomId, messageId, reason });
        }
    }

    markMessageResolved(roomId, messageId, { broadcast = true } = {}) {
        const room = this._ensureRoom(roomId);
        const target = room.messages.find(m => m.id === messageId);
        if (!target) return;

        target.status = 'resolved';
        this._addAuditEntry('message-resolved', { roomId, messageId });
        this._persistCache();
        this._emit('room-update', { roomId });

        if (broadcast) {
            this._broadcastDelta({ kind: 'resolve', roomId, messageId });
        }
    }

    // --- Plan management ---
    pinToPlan(roomId, item) {
        const room = this._ensureRoom(roomId);
        room.plan.pinnedLinks.push({
            id: item.id || `pin-${Date.now()}`,
            label: item.label || item.text || 'Pinned item',
            url: item.url || null,
            messageId: item.messageId || null,
            resolved: false,
            addedAt: Date.now(),
            addedBy: item.addedBy || this.users?.api?.getCurrentUser?.()?.id
        });

        this._addAuditEntry('plan-edit', { roomId, action: 'pin', item: item.label || item.text });
        this._persistCache();
        this._emit('plan-update', { roomId, plan: room.plan });
        this._broadcastDelta({ kind: 'plan', roomId, plan: room.plan });
    }

    updatePlanItem(roomId, type, text) {
        const room = this._ensureRoom(roomId);
        const entry = {
            id: `${type}-${Date.now()}`,
            text,
            resolved: false,
            addedBy: this.users?.api?.getCurrentUser?.()?.id,
            addedAt: Date.now()
        };

        if (type === 'agenda') room.plan.agenda.push(entry);
        if (type === 'objectives') room.plan.objectives.push(entry);

        this._addAuditEntry('plan-edit', { roomId, action: 'add', type, text });
        this._persistCache();
        this._emit('plan-update', { roomId, plan: room.plan });
        this._broadcastDelta({ kind: 'plan', roomId, plan: room.plan });
    }

    markPlanResolved(roomId, type, itemId) {
        const room = this._ensureRoom(roomId);
        const collection = room.plan[type];
        if (!Array.isArray(collection)) return;

        const item = collection.find(i => i.id === itemId);
        if (!item) return;

        item.resolved = true;
        this._addAuditEntry('plan-edit', { roomId, action: 'resolve', type, itemId });
        this._persistCache();
        this._emit('plan-update', { roomId, plan: room.plan });
        this._broadcastDelta({ kind: 'plan', roomId, plan: room.plan });
    }

    // --- Exports ---
    async exportChat(roomId = this.getActiveRoomId()) {
        const room = this._ensureRoom(roomId);
        const lines = [`Chat Transcript - ${roomId}`, `Exported: ${new Date().toISOString()}`, ''];

        room.messages.forEach(msg => {
            const meta = this.getMessageMeta(msg);
            const status = msg.status === 'deleted' ? '[deleted]' : msg.status === 'resolved' ? '[resolved]' : '';
            lines.push(`${new Date(msg.createdAt).toLocaleString()} - ${meta.name} (${meta.role}) ${status}: ${msg.text}`);
        });

        const content = lines.join('\n');
        if (this.storage?.api?.saveFile) {
            await this.storage.api.saveFile(`chat_${roomId}.txt`, content);
        }

        this._addAuditEntry('export', { roomId });
        return content;
    }

    // --- Delta handling ---
    _applyDelta(delta, fromPeerId, authentication = null) {
        if (!delta) return;

        console.log('[RoomChat] Received delta from peer:', fromPeerId, delta);

        if (delta.message?.author?.id && this.mutedUsers.has(delta.message.author.id)) {
            console.log('[RoomChat] Ignoring muted user');
            return;
        }

        if (delta.message?.author?.publicKey && this._shouldIgnoreSender(fromPeerId, delta.message.author.publicKey)) {
            console.log('[RoomChat] Ignoring blocked sender');
            return;
        }

        switch (delta.kind) {
            case 'message':
                if (authentication) {
                    delta.message.authentication = authentication;
                }
                this._ingestMessage(delta.message, { remote: true });
                break;
            case 'delete':
                this.deleteMessage(delta.roomId, delta.messageId, delta.reason, { broadcast: false });
                break;
            case 'resolve':
                this.markMessageResolved(delta.roomId, delta.messageId, { broadcast: false });
                break;
            case 'plan':
                this._mergePlan(delta.roomId, delta.plan);
                break;
            case 'moderation':
                if (delta.action === 'mute') this.muteUser(delta.userId);
                if (delta.action === 'block') this.blockUser(delta.publicKey);
                break;
        }
    }

    _ingestMessage(message, { local = false, remote = false } = {}) {
        if (!message?.id) return;
        const room = this._ensureRoom(message.roomId);
        const exists = room.messages.some(m => m.id === message.id);
        if (exists) return;

        room.messages.push(message);
        if (message.threadId) {
            const replies = room.threads.get(message.threadId) || [];
            replies.push(message.id);
            room.threads.set(message.threadId, replies);
        }

        if (remote && message.flags?.filtered) {
            this._addAuditEntry('message-filtered', { roomId: message.roomId, messageId: message.id, reason: message.flags.reason });
        }

        this._persistCache();
        this._emit('room-update', { roomId: message.roomId, message, local, remote });

        this._persistTranscript(message.roomId);
    }

    _mergePlan(roomId, plan) {
        const room = this._ensureRoom(roomId);
        room.plan = plan;
        this._persistCache();
        this._emit('plan-update', { roomId, plan });
    }

    _broadcastDelta(delta) {
        if (this._isConnected()) {
            console.log('[RoomChat] Broadcasting delta:', delta);
            this.network.api.broadcastSigned('room-chat', { delta })
                .then((signed) => {
                    if (!signed?.signature) throw new Error('Signing identity is unavailable');
                    if (!this._markDeltaSigned(delta, signed)) {
                        throw new Error('Signing identity does not match the message author');
                    }
                })
                .catch((error) => {
                    console.warn('[RoomChat] Signed broadcast failed; queueing delta', error);
                    this.offlineQueue.push(delta);
                    this._persistCache();
                });
        } else {
            console.log('[RoomChat] Not connected, queueing delta:', delta);
            this.offlineQueue.push(delta);
            this._persistCache();
        }
    }

    async _flushOfflineQueue() {
        if (!this.offlineQueue.length || !this._isConnected()) return;

        while (this.offlineQueue.length) {
            const delta = this.offlineQueue[0];
            try {
                const signed = await this.network.api.broadcastSigned('room-chat', { delta });
                if (!signed?.signature) throw new Error('Signing identity is unavailable');
                if (!this._markDeltaSigned(delta, signed)) {
                    throw new Error('Signing identity does not match the message author');
                }
                this.offlineQueue.shift();
            } catch (error) {
                console.warn('[RoomChat] Could not flush signed chat queue', error);
                break;
            }
        }
        this._persistCache();
    }

    _markDeltaSigned(delta, signed) {
        if (!delta || !signed?.signature || !signed?.signer) return false;

        // Only message deltas have an author and local authentication state to
        // update. Other room mutations are still complete once their signed
        // broadcast succeeds, so they must be allowed to leave the queue.
        if (!delta.message) return true;
        if (delta.message.author?.publicKey !== signed.signer) return false;
        const envelope = structuredClone(signed.data);
        delta.message.authentication = {
            signer: signed.signer,
            signature: signed.signature,
            signedAt: signed.data?.timestamp || delta.message.createdAt,
            verified: true,
            envelope
        };
        delta.message.status = 'sent';
        this._persistCache();
        this._emit('room-update', {
            roomId: delta.message.roomId,
            message: delta.message,
            authenticated: true
        });
        return true;
    }

    // --- Persistence helpers ---
    async _persistTranscript(roomId) {
        if (!this.storage?.api?.saveFile) return;
        const room = this._ensureRoom(roomId);
        const payload = {
            roomId,
            exportedAt: Date.now(),
            plan: room.plan,
            messages: room.messages.slice(-200)
        };
        await this.storage.api.saveFile(`chat_${roomId}.json`, payload);
    }

    _addAuditEntry(action, detail) {
        this.auditLog.push({
            id: `audit-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            action,
            detail,
            timestamp: Date.now()
        });
        this.auditLog = this.auditLog.slice(-500);
    }

    // --- Event emitter ---
    _emit(event, data) {
        const listeners = this.listeners.get(event);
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
        if (!this.listeners.has(event)) {
            this.listeners.set(event, new Set());
        }
        this.listeners.get(event).add(callback);
    }

    off(event, callback) {
        const listeners = this.listeners.get(event);
        if (listeners) {
            listeners.delete(callback);
        }
    }

    // --- Util ---
    _isConnected() {
        return this.network?.api?.getConnectionStatus?.() === 'connected';
    }
}
