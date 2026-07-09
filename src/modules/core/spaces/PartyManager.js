export class PartyManager {
    // Live module lookups (never cached): hot-swapped modules are always current.
    get network() { return this.grid.modules.get('core.network'); }
    get users() { return this.grid.modules.get('core.users'); }
    get ui() { return this.grid.modules.get('core.ui'); }
    get voice() { return this.grid.modules.get('core.voice'); }
    get presence() { return this.grid.modules.get('core.presence'); }
    get spaces() { return this.grid.modules.get('core.spaces'); }
    get storage() { return this.grid.modules.get('core.storage'); }

    constructor(grid) {
        this.grid = grid;

        this.party = null; // { id, leader, members: Map<publicKey, Member>, permissions, controls, voice }
        this.pendingInvites = new Map();
        this.eventListeners = new Map();
        this.friends = [];

        this._renderTimer = null;

        this._onNetworkMessage = this._onNetworkMessage.bind(this);
        this._onNetworkBroadcast = this._onNetworkBroadcast.bind(this);
        this._onPresenceUpdate = this._onPresenceUpdate.bind(this);
    }

    // previous: party state carried across a hot reload — membership and
    // foreign listeners (e.g. PartyHUD's) survive the swap.
    async init(previous = null) {
        if (previous) {
            this.party = previous.party;
            this.pendingInvites = previous.pendingInvites;
            this.eventListeners = previous.eventListeners;
        }

        await this._loadFriends();
        this._bindNetwork();
        this._bindPresence();
    }

    captureState() {
        return {
            party: this.party,
            pendingInvites: this.pendingInvites,
            eventListeners: this.eventListeners,
        };
    }

    destroy() {
        if (this._renderTimer) {
            cancelAnimationFrame(this._renderTimer);
            this._renderTimer = null;
        }
        if (this.network?.api?.off) {
            this.network.api.off('message', this._onNetworkMessage);
            this.network.api.off('broadcast', this._onNetworkBroadcast);
            if (this._onPeerLeft) this.network.api.off('peer-left', this._onPeerLeft);
        }
        if (this.presence?.api?.off) {
            this.presence.api.off('presence-update', this._onPresenceUpdate);
            this.presence.api.off('user-enter', this._onPresenceUpdate);
            if (this._onPresenceLeave) this.presence.api.off('user-leave', this._onPresenceLeave);
        }
    }

    // --- Party lifecycle ---

    createParty(options = {}) {
        const currentUser = this._getCurrentUser();
        if (!currentUser?.publicKey) {
            console.warn('[Party] Cannot create party without identity');
            return null;
        }

        const id = options.id || this._generateToken();
        const permissions = options.permissions || this._defaultPermissions(currentUser.publicKey);
        const controls = options.controls || this._defaultControls();
        const voice = options.voiceDefaults || this._defaultVoiceDefaults();

        this.party = {
            id,
            leader: currentUser.publicKey,
            permissions,
            controls,
            voice,
            members: new Map()
        };

        this._addOrUpdateMember(currentUser, {
            role: 'leader',
            permissions: { canInvite: true, canControl: true }
        });

        this._emit('party:created', this.getParty());
        this._broadcastState('created');
        this._applyControlsDiff({}, controls);
        return this.getParty();
    }

    leaveParty(reason = 'left') {
        if (!this.party) return;

        const wasLeader = this._isLeader();
        const currentParty = this.getParty();
        this.party = null;

        this._emit('party:left', { reason, previous: currentParty });

        if (wasLeader) {
            this._broadcastState('dissolved', { dissolved: true });
        }
    }

    getParty() {
        if (!this.party) return null;
        return this._serializeParty(this.party);
    }

    getMembers() {
        if (!this.party) return [];
        return Array.from(this.party.members.values()).map(m => this._serializeMember(m));
    }

    // --- Invites ---

    createInviteLink() {
        if (!this.party) this.createParty();
        if (!this.party) return null;

        const token = this._generateToken();
        const invite = {
            token,
            party: this.getParty(),
            from: this._getCurrentUser(),
            createdAt: Date.now(),
            method: 'link'
        };

        this.pendingInvites.set(token, invite);
        const url = `grid://party/${this.party.id}?token=${token}`;
        return { token, url };
    }

    inviteUser(publicKey) {
        if (!publicKey) return false;
        if (!this.party) this.createParty();
        if (!this.party) return false;

        if (!this._canInvite()) {
            this.ui?.api?.showNotification?.('You cannot send party invites', 2000);
            return false;
        }

        const payload = {
            type: 'party:invite',
            party: this.getParty(),
            token: this._generateToken(),
            method: 'user',
            from: this._getCurrentUser()
        };

        this.pendingInvites.set(payload.token, payload);
        const sent = this._sendDirectToPublicKey(publicKey, payload);

        if (!sent) {
            this.ui?.api?.showNotification?.('User not reachable for invite', 2000);
            return false;
        }

        return true;
    }

    acceptInvite(token) {
        const invite = this._resolveInvite(token);
        if (!invite?.party) return false;

        this.party = this._inflateParty(invite.party);
        this._ensureLeaderTracked();
        this._applyVoiceDefaults();
        this._emit('party:joined', this.getParty());
        this.pendingInvites.delete(invite.token);

        // Notify inviter
        if (invite.from?.publicKey) {
            this._sendDirectToPublicKey(invite.from.publicKey, {
                type: 'party:response',
                accepted: true,
                token: invite.token,
                member: this._serializeMember(this._getMember(this._getCurrentUser()?.publicKey))
            });
        }

        this._broadcastState('joined');
        return true;
    }

    declineInvite(token, reason = 'declined') {
        const invite = this._resolveInvite(token);
        if (!invite) return false;

        if (invite.from?.publicKey) {
            this._sendDirectToPublicKey(invite.from.publicKey, {
                type: 'party:response',
                accepted: false,
                token: invite.token,
                reason
            });
        }

        this.pendingInvites.delete(invite.token);
        this._emit('party:invite-declined', { invite, reason });
        return true;
    }

    getInviteTargets() {
        const peers = this.network?.api?.getPeers?.() || [];
        const remoteUsers = this.users?.api?.getRemoteUsers?.() || [];

        // Friends list takes precedence
        const friendMap = new Map();
        for (const friend of this.friends) {
            if (friend?.publicKey) {
                friendMap.set(friend.publicKey, {
                    publicKey: friend.publicKey,
                    name: friend.name || friend.publicKey.slice(0, 6)
                });
            }
        }

        // Add online peers
        peers.forEach(peer => {
            if (peer.publicKey && !friendMap.has(peer.publicKey)) {
                friendMap.set(peer.publicKey, {
                    publicKey: peer.publicKey,
                    name: peer.name || peer.publicKey.slice(0, 6)
                });
            }
        });

        // Add remote users (for HUD targeting)
        remoteUsers.forEach(user => {
            if (user.publicKey && !friendMap.has(user.publicKey)) {
                friendMap.set(user.publicKey, {
                    publicKey: user.publicKey,
                    name: user.name || user.publicKey.slice(0, 6)
                });
            }
        });

        return Array.from(friendMap.values());
    }

    // --- Controls & shared state ---

    setFollowLeader(enabled) {
        if (!this.party) return;
        if (!this._canControl()) return;

        const previous = { ...this.party.controls };
        this.party.controls.followLeader = !!enabled;
        this._broadcastState('controls');
        this._applyControlsDiff(previous, this.party.controls);
    }

    setGroupMute(enabled) {
        if (!this.party) return;
        if (!this._canControl()) return;

        const previous = { ...this.party.controls };
        this.party.controls.groupMute = !!enabled;
        this._broadcastState('controls');
        this._applyControlsDiff(previous, this.party.controls);
    }

    addWaypoint(label, position) {
        if (!this.party) return;
        if (!this._canControl()) return;

        const currentPosition = position || this.presence?.api?.getLocalPresence?.()?.position;
        if (!currentPosition) return;

        const waypoint = {
            id: this._generateToken(),
            label: label || 'Waypoint',
            position: currentPosition,
            createdAt: Date.now()
        };

        this.party.controls.sharedWaypoints = [
            waypoint,
            ...(this.party.controls.sharedWaypoints || [])
        ].slice(0, 5);

        this._broadcastState('waypoint');
        this._emit('party:waypoint', waypoint);
    }

    // --- Internal: network / presence bindings ---

    _bindNetwork() {
        if (!this.network?.api) return;
        this.network.api.on('message', this._onNetworkMessage);
        this.network.api.on('broadcast', this._onNetworkBroadcast);
        this._onPeerLeft = ({ publicKey }) => {
            if (publicKey && this.party?.members?.has(publicKey)) {
                const member = this.party.members.get(publicKey);
                this.party.members.set(publicKey, { ...member, online: false, lastSeen: Date.now() });
                this._scheduleEmit('party:update');
            }
        };
        this.network.api.on('peer-left', this._onPeerLeft);
    }

    _bindPresence() {
        if (!this.presence?.api) return;
        this.presence.api.on('presence-update', this._onPresenceUpdate);
        this.presence.api.on('user-enter', this._onPresenceUpdate);
        this._onPresenceLeave = (presence) => {
            if (presence?.publicKey && this.party?.members?.has(presence.publicKey)) {
                const member = this.party.members.get(presence.publicKey);
                this.party.members.set(presence.publicKey, { ...member, online: false, lastSeen: Date.now() });
                this._emit('party:update', this.getParty());
            }
        };
        this.presence.api.on('user-leave', this._onPresenceLeave);
    }

    _onPresenceUpdate(presence) {
        if (!presence?.publicKey || !this.party?.members?.has(presence.publicKey)) return;
        const member = this.party.members.get(presence.publicKey);

        const updated = {
            ...member,
            name: presence.name || member.name,
            online: true,
            status: presence.status || member.status || 'active',
            activity: {
                ...member.activity,
                speaking: presence.speaking ?? member.activity?.speaking ?? false,
                audioLevel: presence.audioLevel ?? member.activity?.audioLevel ?? 0
            },
            lastSeen: Date.now()
        };

        this.party.members.set(presence.publicKey, updated);
        this._scheduleEmit('party:activity', { member: this._serializeMember(updated) });
    }

    _onNetworkMessage(msg) {
        const data = msg?.data;
        if (!data?.type) return;

        if (data.type === 'party:invite') {
            this._handleIncomingInvite(data, msg.from);
        } else if (data.type === 'party:response') {
            this._handleInviteResponse(data, msg.from);
        }
    }

    _onNetworkBroadcast(msg) {
        const data = msg?.data;
        if (!data?.type) return;

        if (data.type === 'party:update') {
            this._handlePartyUpdate(data.payload, msg.from);
        }
    }

    // --- Handlers ---

    _handleIncomingInvite(invite, fromPeerId) {
        if (!invite?.party || !invite.token) return;

        // Ignore invites to our own party
        if (this.party && this.party.id === invite.party.id) return;

        // Store using provided identity if present
        const from = invite.from || this._peerToProfile(fromPeerId);
        const stored = { ...invite, from };
        this.pendingInvites.set(invite.token, stored);

        this._emit('party:invite', stored);
        this.ui?.api?.showNotification?.(`Party invite from ${from?.name || 'Unknown'}`, 4000);
    }

    _handleInviteResponse(response) {
        if (!this.party || !this._isLeader()) return;

        if (response.accepted && response.member?.publicKey) {
            this._addOrUpdateMember(response.member, { role: 'member' });
            this._broadcastState('member-joined');
            this.ui?.api?.showNotification?.(`${response.member.name || 'Member'} joined the party`, 2500);
        } else if (response.reason) {
            this.ui?.api?.showNotification?.(`Invite declined: ${response.reason}`, 2500);
        }
    }

    _handlePartyUpdate(payload, fromPeerId) {
        const partyData = payload?.party;
        if (!partyData?.id) return;

        const currentUser = this._getCurrentUser();
        const amMember = partyData.members?.some(m => m.publicKey === currentUser?.publicKey);

        if (!this.party && !amMember) return; // Ignore unrelated parties
        if (this.party && this.party.id !== partyData.id && !amMember) return;

        const previousControls = this.party?.controls || {};
        this.party = this._inflateParty(partyData);
        this._ensureLeaderTracked();
        this._emit('party:update', this.getParty());
        this._applyControlsDiff(previousControls, this.party.controls, fromPeerId);
    }

    // --- Helpers ---

    _addOrUpdateMember(userLike, options = {}) {
        if (!this.party || !userLike?.publicKey) return;

        const existing = this.party.members.get(userLike.publicKey) || {};
        const merged = {
            publicKey: userLike.publicKey,
            name: userLike.name || existing.name || userLike.publicKey.slice(0, 8),
            role: options.role || existing.role || 'member',
            permissions: options.permissions || existing.permissions || { canInvite: false, canControl: false },
            activity: existing.activity || { speaking: false, typing: false, streaming: false, audioLevel: 0 },
            status: existing.status || 'active',
            online: options.online ?? existing.online ?? true,
            lastSeen: Date.now()
        };

        this.party.members.set(userLike.publicKey, merged);
        return merged;
    }

    _getMember(publicKey) {
        if (!this.party || !publicKey) return null;
        return this.party.members.get(publicKey) || null;
    }

    _ensureLeaderTracked() {
        if (!this.party) return;
        const leaderKey = this.party.leader;
        const leaderProfile = this._peerToProfile(leaderKey) || { publicKey: leaderKey, name: 'Leader' };
        this._addOrUpdateMember(leaderProfile, {
            role: 'leader',
            permissions: { canInvite: true, canControl: true },
            online: true
        });
    }

    _sendDirectToPublicKey(publicKey, data) {
        const peers = this.network?.api?.getPeers?.() || [];
        const peer = peers.find(p => p.publicKey === publicKey);
        if (!peer?.id) return false;

        this.network.api.sendMessage(peer.id, data);
        return true;
    }

    _broadcastState(reason = 'update', extras = {}) {
        if (!this.party || !this.network?.api) return;

        this.network.api.broadcastSigned('party:update', {
            party: this.getParty(),
            reason,
            ...extras
        });
    }

    _applyControlsDiff(previous = {}, next = {}) {
        // Follow leader: enter leader layer when enabled
        if (next.followLeader && !previous.followLeader && !this._isLeader()) {
            const leaderKey = this.party?.leader;
            if (leaderKey && this.spaces?.api?.enterUserLayer) {
                this.spaces.api.enterUserLayer(leaderKey, 0);
            }
        }

        // Group mute
        if (next.groupMute !== previous.groupMute) {
            if (next.groupMute) {
                this.voice?.api?.mute?.();
            } else {
                this.voice?.api?.unmute?.();
            }
        }
    }

    _applyVoiceDefaults() {
        if (!this.party?.voice) return;
        if (this.party.voice.autoJoinVoice) {
            this.voice?.api?.enableMicrophone?.().catch(() => {});
        }
        if (this.party.controls?.groupMute) {
            this.voice?.api?.mute?.();
        }
    }

    _peerToProfile(identifier) {
        if (!identifier) return null;
        const peers = this.network?.api?.getPeers?.() || [];
        const peer = peers.find(p => p.publicKey === identifier || p.id === identifier);
        if (peer) {
            return { publicKey: peer.publicKey || peer.id, name: peer.name, color: peer.color };
        }
        return null;
    }

    _scheduleEmit(event, payload) {
        // avoid spamming renders on rapid presence updates
        if (this._renderTimer) return;
        this._renderTimer = requestAnimationFrame(() => {
            this._renderTimer = null;
            this._emit(event, payload || this.getParty());
        });
    }

    _emit(event, data) {
        const listeners = this.eventListeners.get(event);
        if (listeners) {
            listeners.forEach(cb => {
                try {
                    cb(data);
                } catch (e) {
                    console.error(`[Party] Error in ${event} listener:`, e);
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

    // --- State helpers ---

    _isLeader() {
        const current = this._getCurrentUser();
        return !!(current && this.party && this.party.leader === current.publicKey);
    }

    _canInvite() {
        if (!this.party) return false;
        if (this._isLeader()) return true;
        const current = this._getCurrentUser();
        const member = this._getMember(current?.publicKey);
        if (!member) return false;
        return member.permissions?.canInvite || this.party.permissions.invites === 'all';
    }

    _canControl() {
        if (!this.party) return false;
        if (this._isLeader()) return true;
        const current = this._getCurrentUser();
        const member = this._getMember(current?.publicKey);
        return member?.permissions?.canControl || this.party.permissions.controls === 'all';
    }

    _getCurrentUser() {
        return this.users?.api?.getCurrentUser?.() || null;
    }

    _resolveInvite(tokenOrLink) {
        if (!tokenOrLink) return null;
        let token = tokenOrLink;
        if (token.includes('token=')) {
            const params = new URLSearchParams(token.split('?')[1]);
            token = params.get('token');
        }
        return this.pendingInvites.get(token) || null;
    }

    // --- Serialization ---

    _serializeParty(party) {
        return {
            id: party.id,
            leader: party.leader,
            permissions: party.permissions,
            controls: party.controls,
            voice: party.voice,
            members: Array.from(party.members.values()).map(m => this._serializeMember(m))
        };
    }

    _serializeMember(member) {
        if (!member) return null;
        return {
            publicKey: member.publicKey,
            name: member.name,
            role: member.role,
            permissions: member.permissions,
            activity: member.activity || { speaking: false, typing: false, streaming: false, audioLevel: 0 },
            status: member.status || 'active',
            online: member.online !== false,
            lastSeen: member.lastSeen
        };
    }

    _inflateParty(serialized) {
        const members = new Map();
        const party = {
            id: serialized.id,
            leader: serialized.leader,
            permissions: serialized.permissions || this._defaultPermissions(serialized.leader),
            controls: serialized.controls || this._defaultControls(),
            voice: serialized.voice || this._defaultVoiceDefaults(),
            members
        };

        (serialized.members || []).forEach(member => {
            if (member?.publicKey) {
                members.set(member.publicKey, {
                    ...member,
                    activity: member.activity || { speaking: false, typing: false, streaming: false, audioLevel: 0 },
                    online: member.online !== false
                });
            }
        });

        return party;
    }

    _defaultPermissions(leaderKey) {
        return {
            invites: 'leader',
            controls: 'leader',
            leader: leaderKey
        };
    }

    _defaultControls() {
        return {
            followLeader: true,
            sharedWaypoints: [],
            groupMute: false
        };
    }

    _defaultVoiceDefaults() {
        return {
            autoJoinVoice: true,
            preferredInput: 'open'
        };
    }

    _generateToken() {
        if (crypto?.randomUUID) return crypto.randomUUID();
        return Math.random().toString(36).slice(2) + Date.now().toString(36);
    }

    async _loadFriends() {
        if (!this.storage?.api?.getUserSettings) return;
        try {
            const settings = await this.storage.api.getUserSettings();
            if (Array.isArray(settings.friends)) {
                this.friends = settings.friends;
            }
        } catch (e) {
            console.warn('[Party] Failed to load friends list', e);
        }
    }
}
