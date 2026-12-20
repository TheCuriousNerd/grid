// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { sharedProfile, privacy } from '../users/Privacy.js';
export function getLayerChatRoomId(ownerPublicKey, layerId) {
    const layer = Number.isFinite(Number(layerId)) ? Math.trunc(Number(layerId)) : 0;
    // Keep the public room's long-standing identifier so existing Plaza
    // history and mixed-version clients continue to meet in one channel.
    if (layer === -1) return 'layer--1';
    const owner = String(ownerPublicKey || '').trim().toLowerCase();
    return owner ? `layer-${owner}-${layer}` : `layer-${layer}`;
}

export class RoomChatManager {
    // Live module lookups (never cached): hot-swapped modules are always current.
    get network() { return this.grid.modules.get('core.network'); }
    get storage() { return this.grid.modules.get('core.storage'); }
    get users() { return this.grid.modules.get('core.users'); }
    get presence() { return this.grid.modules.get('core.presence'); }
    get permissions() { return this.grid.modules.get('core.permissions'); }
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
                if (delta.kind === 'message' && (!authorKey || authorKey !== event.signer)) {
                    console.warn('[RoomChat] Ignoring room message with signer mismatch');
                    return;
                }
                if (!this._canReceiveDelta(delta, event)) {
                    console.warn('[RoomChat] Ignoring room update from a sender outside the layer');
                    return;
                }
                const envelope = {
                    type: 'room-chat',
                    payload: event.payload,
                    timestamp: event.timestamp
                };
                if (event.clockId !== undefined) envelope.clockId = event.clockId;
                this._applyDelta(delta, event.fromPeerId, {
                    signer: event.signer,
                    signature: event.signature,
                    signedAt: event.timestamp,
                    verified: true,
                    envelope: structuredClone(envelope)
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
        const layer = spaces?.api?.getActiveLayer?.();
        if (ctx?.type === 'plaza' || layer === -1) return getLayerChatRoomId(null, -1);
        if (ctx?.type === 'personal' || ctx?.type === 'visiting') {
            const owner = ctx.owner || this.users?.api?.getCurrentUser?.()?.publicKey;
            return getLayerChatRoomId(owner, ctx.targetLayer ?? layer ?? 0);
        }
        if (typeof layer === 'number') return getLayerChatRoomId(null, layer);
        return 'global';
    }

    _currentPublicKey() {
        return this.users?.api?.getCurrentUser?.()?.publicKey || null;
    }

    _getPeerById(peerId) {
        if (!peerId) return null;
        return this.network?.api?.getPeerById?.(peerId)
            || (this.network?.api?.getPeers?.() || []).find((peer) => peer?.id === peerId)
            || null;
    }

    _getPresence(publicKey) {
        if (!publicKey) return null;
        return this.presence?.api?.getPresence?.(publicKey)
            || (this.presence?.api?.getRemotePresences?.() || [])
                .find((record) => record?.publicKey === publicKey)
            || null;
    }

    _isVisitingLayer(publicKey, ownerPublicKey, layerId) {
        const activity = this._getPresence(publicKey)?.activity;
        return activity?.context === 'visiting'
            && activity.owner === ownerPublicKey
            && (activity.layerId ?? 0) === layerId;
    }

    // Resolve only rooms the local client can currently use. Matching exact
    // generated IDs (rather than parsing a sender-provided string) keeps an
    // arbitrary signed roomId from creating a new local room or crossing an
    // owner's layer boundary.
    _getLayerRoom(roomId) {
        if (roomId === getLayerChatRoomId(null, -1)) {
            return { type: 'plaza', roomId };
        }

        const spaces = this.grid.modules.get('core.spaces');
        const ownKey = this._currentPublicKey();
        if (!spaces?.api || !ownKey) return null;

        const candidates = new Map();
        for (const layer of spaces.api.listLayers?.() || []) {
            if (!Number.isSafeInteger(layer?.id) || layer.id < 0 || layer.loaded === false) continue;
            const candidateId = getLayerChatRoomId(ownKey, layer.id);
            candidates.set(candidateId, {
                type: 'layer', roomId: candidateId, ownerPublicKey: ownKey, layerId: layer.id
            });
        }

        const context = spaces.api.getContext?.();
        const activeLayer = spaces.api.getActiveLayer?.();
        if (context?.type === 'personal') {
            const layerId = context.targetLayer ?? activeLayer ?? 0;
            const ownerPublicKey = context.owner || ownKey;
            const candidateId = getLayerChatRoomId(ownerPublicKey, layerId);
            candidates.set(candidateId, {
                type: 'layer', roomId: candidateId, ownerPublicKey, layerId
            });
        } else if (context?.type === 'visiting' && context.owner) {
            const layerId = context.targetLayer ?? 0;
            const candidateId = getLayerChatRoomId(context.owner, layerId);
            candidates.set(candidateId, {
                type: 'layer', roomId: candidateId,
                ownerPublicKey: context.owner, layerId
            });
        }

        return candidates.get(roomId) || null;
    }

    _peerCanUseLayer(peerPublicKey, room) {
        if (!peerPublicKey || room?.type !== 'layer') return false;
        const ownKey = this._currentPublicKey();

        // The owner is the authority for the room and remains reachable by a
        // current visitor even if the owner's presence tick is between layers.
        if (peerPublicKey === room.ownerPublicKey) {
            return ownKey !== room.ownerPublicKey;
        }

        if (!this._isVisitingLayer(peerPublicKey, room.ownerPublicKey, room.layerId)) {
            return false;
        }

        // Owners can additionally enforce their current access policy. A
        // fellow visitor cannot inspect another owner's grants, so its signed
        // current-layer presence is the strongest membership signal exposed
        // by the existing client APIs.
        if (ownKey === room.ownerPublicKey) {
            return this.permissions?.api?.canUserVisitLayer?.(
                peerPublicKey,
                room.layerId
            ) === true;
        }
        return true;
    }

    _canReceiveDelta(delta, event) {
        const roomId = delta?.message?.roomId || delta?.roomId;
        if (!roomId || (delta?.message?.roomId && delta?.roomId
            && delta.message.roomId !== delta.roomId)) {
            return false;
        }

        const room = this._getLayerRoom(roomId);
        if (!room) return false;

        // The NetworkManager normally enforces this before emitting the typed
        // event; repeat it here because room authorization must fail closed if
        // a caller injects a typed event directly.
        const peer = this._getPeerById(event?.fromPeerId);
        if (!peer?.publicKey || peer.publicKey !== event?.signer) return false;

        if (room.type === 'plaza') return true;
        return this._peerCanUseLayer(event.signer, room);
    }

    _getLayerRecipients(room) {
        if (room?.type !== 'layer') return [];
        const ownKey = this._currentPublicKey();
        const recipients = [];
        const seen = new Set();
        for (const peer of this.network?.api?.getPeers?.() || []) {
            if (!peer?.id || !peer.publicKey || peer.publicKey === ownKey || seen.has(peer.id)) continue;
            if (!this._peerCanUseLayer(peer.publicKey, room)) continue;
            seen.add(peer.id);
            recipients.push(peer);
        }
        return recipients;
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
        if (!this._getLayerRoom(roomId)) {
            console.warn('[RoomChat] Refusing to send to an unavailable layer room');
            return null;
        }
        const { sanitized, filtered, reason } = this._filterMessage(text);
        const profile = this.users?.api?.getCurrentUser?.() || {};
        const user = { ...sharedProfile(profile, privacy(this.grid)?.settings), role: profile.role };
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
                status: 'active',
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
        const roomId = delta?.message?.roomId || delta?.roomId;
        if (!this._getLayerRoom(roomId)) {
            console.warn('[RoomChat] Refusing to broadcast to an unavailable layer room');
            return;
        }
        if (this._isConnected()) {
            console.log('[RoomChat] Sending delta:', delta);
            this._sendDelta(delta)
                .then((signed) => {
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

    async _sendDelta(delta) {
        const roomId = delta?.message?.roomId || delta?.roomId;
        const room = this._getLayerRoom(roomId);
        if (!room) {
            return { dropped: true };
        }

        if (room.type === 'plaza') {
            const signed = await this.network?.api?.broadcastSigned?.('room-chat', { delta });
            if (!signed?.signature) throw new Error('Signing identity is unavailable');
            return signed;
        }

        const recipients = this._getLayerRecipients(room);
        if (!recipients.length) {
            // An owner with no current visitors has nobody to deliver to. The
            // local transcript is complete and should not become a stale
            // message for some future visitor. A visitor, however, keeps the
            // delta queued until an authorized layer member is reachable.
            if (room.ownerPublicKey === this._currentPublicKey()) {
                return { localOnly: true, signer: this._currentPublicKey() };
            }
            throw new Error('No authorized layer members are reachable');
        }

        if (!this.network?.api?.sendSignedToPeer) {
            throw new Error('Targeted signed transport is unavailable');
        }
        const deliveries = await Promise.all(recipients.map(async (peer) => {
            const signed = await this.network.api.sendSignedToPeer(
                peer.id,
                'room-chat',
                { delta }
            );
            if (!signed?.signature) {
                throw new Error(`Could not sign room update for peer ${peer.id}`);
            }
            return signed;
        }));
        return deliveries[0];
    }

    async _flushOfflineQueue() {
        if (!this.offlineQueue.length || !this._isConnected()) return;

        while (this.offlineQueue.length) {
            const delta = this.offlineQueue[0];
            try {
                const signed = await this._sendDelta(delta);
                if (signed?.dropped) {
                    this.offlineQueue.shift();
                    continue;
                }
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
        if (!delta || !signed?.signer) return false;

        if (signed.localOnly) {
            if (!delta.message) return true;
            if (delta.message?.author?.publicKey !== signed.signer) return false;
            delta.message.status = 'sent';
            this._persistCache();
            this._emit('room-update', {
                roomId: delta.message.roomId,
                message: delta.message,
                localOnly: true
            });
            return true;
        }

        if (!signed.signature) return false;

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
