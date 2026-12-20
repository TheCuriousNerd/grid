// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
const LAST_SEEN_CHECKPOINT_MS = 60_000;

export class FriendsManager {
    // Live module lookups (never cached): hot-swapped modules are always current.
    get storage() { return this.grid.modules.get('core.storage'); }
    get network() { return this.grid.modules.get('core.network'); }
    get presence() { return this.grid.modules.get('core.presence'); }
    get ui() { return this.grid.modules.get('core.ui'); }
    get users() { return this.grid.modules.get('core.users'); }

    constructor(grid) {
        this.grid = grid;

        this.friends = new Map(); // publicKey -> friend data
        this.incomingRequests = new Map(); // publicKey -> { message, timestamp }
        this.outgoingRequests = new Map(); // publicKey -> timestamp
        // Requests recorded but not yet delivered, because the target was not
        // on the network when they were made. publicKey -> message.
        this.pendingRequestMessages = new Map();
        this.blockedUsers = new Set();
        this.presenceSnapshots = new Map(); // publicKey -> presence

        this.eventListeners = new Map();
        this.statusNotifications = new Map();
        this._lastPresencePersistAt = 0;

        this._handleFriendEvent = this._handleFriendEvent.bind(this);
        this._onPeerJoined = () => { void this._flushPendingRequests(); };
        this._handlePresenceChange = this._handlePresenceChange.bind(this);
        this._onUserLeave = (data) => this._handlePresenceChange({ ...data, status: 'offline' });
    }

    async init() {

        await this._loadState();

        // core.users loads before core.network and core.presence, so neither
        // exists yet on a cold start and subscribing here alone silently binds
        // nothing — which left incoming friend requests and friend presence
        // updates unreachable. Bind now for the hot-reload case, and again as
        // each source module arrives. Both emitters keep listeners in a Set
        // keyed by reference, so re-binding the same handler is a no-op.
        this._bindSources();
        this._onModuleLoaded = ({ id }) => {
            if (id === 'core.network' || id === 'core.presence') this._bindSources();
        };
        this.grid.modules.on?.('module:loaded', this._onModuleLoaded);
    }

    _bindSources() {
        this.network?.api?.on?.('friend-event', this._handleFriendEvent);
        this.network?.api?.on?.('peer-joined', this._onPeerJoined);

        const presence = this.presence?.api;
        presence?.on?.('presence-update', this._handlePresenceChange);
        presence?.on?.('user-enter', this._handlePresenceChange);
        presence?.on?.('user-leave', this._onUserLeave);
        presence?.on?.('status-change', this._handlePresenceChange);
    }

    destroy() {
        if (this._onModuleLoaded) {
            this.grid.modules.off?.('module:loaded', this._onModuleLoaded);
            this._onModuleLoaded = null;
        }
        this.network?.api?.off?.('friend-event', this._handleFriendEvent);
        this.network?.api?.off?.('peer-joined', this._onPeerJoined);

        const presence = this.presence?.api;
        presence?.off?.('presence-update', this._handlePresenceChange);
        presence?.off?.('user-enter', this._handlePresenceChange);
        presence?.off?.('status-change', this._handlePresenceChange);
        presence?.off?.('user-leave', this._onUserLeave);
        this.eventListeners.clear();
    }

    // Returns 'sent' when it went out now, 'queued' when the target is not on
    // the network yet, or null when the request is not one to make. A pasted
    // public key is for somebody who is not currently visible, so refusing
    // outright would make that entry point useless — the request waits instead
    // and goes out when that key next appears.
    async sendFriendRequest(targetPublicKey, message = '') {
        if (!targetPublicKey) return null;
        if (this.blockedUsers.has(targetPublicKey)) return null;
        if (this.friends.has(targetPublicKey)) return null;

        this.outgoingRequests.set(targetPublicKey, Date.now());
        this.pendingRequestMessages.set(targetPublicKey, message);

        const delivered = await this._deliverFriendRequest(targetPublicKey, message);
        this._emit('request-sent', { publicKey: targetPublicKey, delivered });
        await this._persist();
        return delivered ? 'sent' : 'queued';
    }

    async _deliverFriendRequest(targetPublicKey, message = '') {
        const peer = this.network?.api?.getPeerByPublicKey?.(targetPublicKey);
        if (!peer?.id) return false;

        const payload = {
            event: 'request',
            from: this.users?.api?.getPublicKey?.(),
            message,
            timestamp: Date.now()
        };

        try {
            await this.network.api.sendFriendEvent(peer.id, payload);
        } catch (error) {
            console.warn('[Friends] Could not deliver friend request:', error);
            return false;
        }
        this.pendingRequestMessages.delete(targetPublicKey);
        return true;
    }

    // A queued request goes out the moment its target shows up.
    async _flushPendingRequests() {
        if (!this.pendingRequestMessages.size) return;
        let delivered = false;
        for (const [publicKey, message] of [...this.pendingRequestMessages]) {
            if (!this.outgoingRequests.has(publicKey) || this.friends.has(publicKey)
                || this.blockedUsers.has(publicKey)) {
                this.pendingRequestMessages.delete(publicKey);
                continue;
            }
            if (await this._deliverFriendRequest(publicKey, message)) delivered = true;
        }
        if (delivered) await this._persist();
    }

    async acceptFriendRequest(fromPublicKey) {
        if (!this.incomingRequests.has(fromPublicKey)) return;

        this.incomingRequests.delete(fromPublicKey);
        this.pendingRequestMessages.delete(fromPublicKey);
        this.friends.set(fromPublicKey, {
            publicKey: fromPublicKey,
            status: 'online',
            added: Date.now(),
            activity: null
        });
        this.outgoingRequests.delete(fromPublicKey);

        const peer = this.network?.api?.getPeerByPublicKey?.(fromPublicKey);
        if (peer?.id) {
            await this.network.api.sendFriendEvent(peer.id, {
                event: 'accept',
                from: this.users?.api?.getPublicKey?.(),
                timestamp: Date.now()
            });
        }

        this.ui?.api?.showNotification?.('Friend request accepted', 2500);
        this._emit('friend-added', { publicKey: fromPublicKey });
        this._announceFriendsChanged(fromPublicKey, 'added');
        this._persist();
    }

    rejectFriendRequest(fromPublicKey) {
        if (!this.incomingRequests.has(fromPublicKey)) return;
        this.incomingRequests.delete(fromPublicKey);
        this._emit('request-rejected', { publicKey: fromPublicKey });
        this._persist();
    }

    // Withdraw a request we sent. Local only: the far side may already have
    // seen it, and there is no retraction event for a request in the protocol.
    cancelFriendRequest(targetPublicKey) {
        this.pendingRequestMessages.delete(targetPublicKey);
        if (!this.outgoingRequests.delete(targetPublicKey)) return false;
        this._emit('request-cancelled', { publicKey: targetPublicKey });
        this._persist();
        return true;
    }

    blockUser(publicKey) {
        if (!publicKey) return;
        const wasFriend = this.friends.has(publicKey);
        this.blockedUsers.add(publicKey);
        const net = this.network?.manager;
        if (net && !net.blockedPeers?.has(publicKey)) net.blockPeer?.(net.getPeerByPublicKey?.(publicKey) || { publicKey });
        this.incomingRequests.delete(publicKey);
        this.outgoingRequests.delete(publicKey);
        this.pendingRequestMessages.delete(publicKey);
        this.friends.delete(publicKey);
        this.presenceSnapshots.delete(publicKey);
        if (wasFriend) this._emit('friend-removed', { publicKey, reason: 'blocked' });
        this._emit('user-blocked', { publicKey });
        this._announceFriendsChanged(publicKey, 'blocked');
        this._persist();
        this.ui?.api?.showNotification?.('User blocked', 2500);
        return true;
    }

    unblockUser(publicKey) {
        if (!publicKey || !this.blockedUsers.delete(publicKey)) return false;
        this.network?.manager?.unblockPeer?.(publicKey);
        this._emit('user-unblocked', { publicKey });
        this._announceFriendsChanged(publicKey, 'unblocked');
        this._persist();
        return true;
    }

    async removeFriend(publicKey) {
        if (!publicKey || !this.friends.delete(publicKey)) return false;

        this.presenceSnapshots.delete(publicKey);
        this._emit('friend-removed', { publicKey, reason: 'removed' });
        this._announceFriendsChanged(publicKey, 'removed');
        await this._persist();

        const peer = this.network?.api?.getPeerByPublicKey?.(publicKey);
        if (peer?.id) {
            try {
                await this.network.api.sendFriendEvent(peer.id, {
                    event: 'remove',
                    from: this.users?.api?.getPublicKey?.(),
                    timestamp: Date.now()
                });
            } catch (error) {
                console.warn('[Friends] Could not notify removed friend:', error);
            }
        }

        this.ui?.api?.showNotification?.('Friend removed', 2500);
        return true;
    }

    getFriends() {
        // A stored friend is only {publicKey, status, added}; the snapshot
        // that carried their name is gone once they disconnect. Fall back to
        // the durable known-peer directory so an offline friend still has one.
        return Array.from(this.friends.values()).map(friend => {
            const known = this.users?.api?.getKnownPeer?.(friend.publicKey) || null;
            return {
                ...friend,
                name: friend.name || known?.name || null,
                lastSeen: friend.lastSeen || known?.lastSeen || null,
                presence: this.presenceSnapshots.get(friend.publicKey) || null
            };
        });
    }

    isFriend(publicKey) {
        return !!publicKey
            && !this.blockedUsers.has(publicKey)
            && this.friends.has(publicKey);
    }

    getFriendRequests() {
        return {
            incoming: Array.from(this.incomingRequests.entries()).map(([publicKey, data]) => ({ publicKey, ...data })),
            outgoing: Array.from(this.outgoingRequests.entries()).map(([publicKey, timestamp]) => ({
                publicKey,
                timestamp,
                // Recorded but not yet on the wire: the target was not on the
                // network when it was made, and it goes out when they appear.
                undelivered: this.pendingRequestMessages.has(publicKey)
            }))
        };
    }

    getBlockedUsers() {
        return Array.from(this.blockedUsers);
    }

    // Internal state loading/persistence
    async _loadState() {
        if (!this.storage?.api?.getUserSettings) return;
        try {
            const settings = await this.storage.api.getUserSettings();
            if (Array.isArray(settings.friends)) {
                settings.friends.forEach(friend => {
                    this.friends.set(friend.publicKey, friend);
                });
            }
            if (settings.friendRequests?.incoming) {
                Object.entries(settings.friendRequests.incoming).forEach(([publicKey, data]) => {
                    this.incomingRequests.set(publicKey, data);
                });
            }
            if (settings.friendRequests?.outgoing) {
                Object.entries(settings.friendRequests.outgoing).forEach(([publicKey, timestamp]) => {
                    this.outgoingRequests.set(publicKey, timestamp);
                });
            }
            if (settings.friendRequests?.pending) {
                Object.entries(settings.friendRequests.pending).forEach(([publicKey, message]) => {
                    this.pendingRequestMessages.set(publicKey, message);
                });
            }
            if (Array.isArray(settings.blockedUsers)) {
                this.blockedUsers = new Set(settings.blockedUsers);
            }
        } catch (e) {
            console.error('[Friends] Failed to load state:', e);
        }
    }

    async _persist() {
        if (!this.storage?.api?.setUserSetting) return;
        try {
            const friendsArray = Array.from(this.friends.values());
            const incoming = {};
            const outgoing = {};
            this.incomingRequests.forEach((data, key) => incoming[key] = data);
            this.outgoingRequests.forEach((timestamp, key) => outgoing[key] = timestamp);

            await this.storage.api.setUserSetting('friends', friendsArray);
            await this.storage.api.setUserSetting('friendRequests', {
                incoming,
                outgoing,
                pending: Object.fromEntries(this.pendingRequestMessages)
            });
            await this.storage.api.setUserSetting('blockedUsers', Array.from(this.blockedUsers));
        } catch (e) {
            console.error('[Friends] Failed to persist state:', e);
        }
    }

    _handleFriendEvent(payload) {
        if (!payload?.event || (this.users?.privacy && !payload.senderPublicKey)) return;
        const eventData = payload.event;
        const sender = payload.senderPublicKey;
        if (!sender) return;
        if (eventData.from && eventData.from !== sender) {
            console.warn('[Friends] Ignoring event with a mismatched sender identity');
            return;
        }

        if (this.blockedUsers.has(sender)) {
            console.log('[Friends] Ignoring event from blocked user');
            return;
        }

        switch (eventData.event) {
            case 'request':
                if (this.users?.privacy?.settings.requests === false || this.users?.privacy?.settings.dnd) return;
                if (!this.incomingRequests.has(sender)) {
                    this.incomingRequests.set(sender, { message: eventData.message || '', timestamp: eventData.timestamp || Date.now() });
                    this.ui?.api?.showNotification?.('New friend request received', 3500);
                    this._emit('request-received', { publicKey: sender, message: eventData.message });
                    this._persist();
                }
                break;
            case 'accept':
                if (!this.outgoingRequests.has(sender)) return;
                this.friends.set(sender, {
                    publicKey: sender,
                    status: 'online',
                    added: Date.now()
                });
                this.outgoingRequests.delete(sender);
                this.pendingRequestMessages.delete(sender);
                this.ui?.api?.showNotification?.('Friend request accepted', 3500);
                this._emit('friend-added', { publicKey: sender });
                this._announceFriendsChanged(sender, 'added');
                this._persist();
                break;
            case 'remove':
                if (this.friends.delete(sender)) {
                    this.presenceSnapshots.delete(sender);
                    this.ui?.api?.showNotification?.('A friend removed you', 3000);
                    this._emit('friend-removed', { publicKey: sender, reason: 'remote-removed' });
                    this._announceFriendsChanged(sender, 'remote-removed');
                    this._persist();
                }
                break;
            case 'status':
                this._handlePresenceChange(eventData.presence || {});
                break;
        }
    }

    _handlePresenceChange(presence) {
        if (!presence?.publicKey) return;

        const friend = this.friends.get(presence.publicKey);
        const status = presence.availability || presence.status || 'online';
        if (friend) {
            const prevStatus = friend.status;
            const prevActivity = friend.activity || null;
            friend.status = status;
            friend.activity = presence.activity || null;
            friend.lastSeen = presence.lastUpdate || Date.now();
            this.friends.set(presence.publicKey, friend);
            this.presenceSnapshots.set(presence.publicKey, presence);
            this._emit('friend-status-changed', { publicKey: presence.publicKey, status, presence });
            if (prevStatus && prevStatus !== status) {
                this._notifyStatusChange(presence);
            }
            // `presence-update` arrives on every remote movement tick. Persisting
            // three user-settings keys for every packet grows an unbounded
            // StorageManager queue; later readers (including the Cyberdeck's
            // General and Sound panes) then sit behind that write backlog and
            // appear empty. The live snapshot and lastSeen still update on
            // every packet. Durable state changes immediately at roster
            // boundaries and otherwise checkpoints at a bounded interval, so
            // an exit without a user-leave cannot leave lastSeen arbitrarily
            // stale.
            const activityChanged =
                JSON.stringify(prevActivity) !== JSON.stringify(friend.activity);
            const now = Date.now();
            const rosterChanged = prevStatus !== status || activityChanged;
            const checkpointDue =
                now - this._lastPresencePersistAt >= LAST_SEEN_CHECKPOINT_MS;
            if (rosterChanged || checkpointDue) {
                // Advance before enqueueing: rapid packets received while the
                // write is pending must not schedule duplicate checkpoints.
                this._lastPresencePersistAt = now;
                this._persist();
            }
        }
    }

    _notifyStatusChange(presence) {
        const key = presence.publicKey;
        const now = Date.now();
        const last = this.statusNotifications.get(key) || 0;
        if (now - last < 4000) return;
        this.statusNotifications.set(key, now);

        const label = presence.name || key?.slice(0, 8) || 'Friend';
        const statusLabel = presence.availability || presence.status || 'online';
        this.ui?.api?.showNotification?.(`${label} is now ${statusLabel}`, 2500);
    }

    _announceFriendsChanged(publicKey, reason) {
        this.presence?.manager?._markAppearanceChanged?.();
        this.grid.modules.emit?.('friends:changed', { publicKey, reason });
    }

    // Event system
    _emit(event, data) {
        const listeners = this.eventListeners.get(event);
        if (listeners) {
            listeners.forEach(cb => {
                try {
                    cb(data);
                } catch (e) {
                    console.error(`[Friends] Error in ${event} listener:`, e);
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
