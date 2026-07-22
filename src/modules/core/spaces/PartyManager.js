const PARTY_CHAT_CACHE_KEY = 'partyChat:v1';
const MAX_PARTY_THREADS = 20;
const MAX_PARTY_MESSAGES = 500;
const MAX_PARTY_MEMBERS = 64;
const PARTY_EVENT = Object.freeze({
    invite: 'party:invite',
    response: 'party:response',
    update: 'party:update',
    memberJoined: 'party:member-joined',
    controls: 'party:controls',
    chat: 'party-chat'
});

export class PartyManager {
    // Live module lookups (never cached): hot-swapped modules are always current.
    get network() { return this.grid.modules.get('core.network'); }
    get users() { return this.grid.modules.get('core.users'); }
    get ui() { return this.grid.modules.get('core.ui'); }
    get voice() { return this.grid.modules.get('core.voice'); }
    get presence() { return this.grid.modules.get('core.presence'); }
    get spaces() { return this.grid.modules.get('core.spaces'); }
    get storage() { return this.grid.modules.get('core.storage'); }
    get crypto() { return this.grid.modules.get('core.crypto'); }

    constructor(grid) {
        this.grid = grid;

        this.party = null; // { id, leader, members: Map<publicKey, Member>, permissions, controls, voice }
        this.pendingInvites = new Map();
        this.eventListeners = new Map();
        this.partyMessages = new Map(); // party id -> signed messages[]
        this.friends = [];

        this._renderTimer = null;

        this._onPartyInvite = this._onPartyInvite.bind(this);
        this._onPartyResponse = this._onPartyResponse.bind(this);
        this._onPartyUpdate = this._onPartyUpdate.bind(this);
        this._onPartyMemberJoined = this._onPartyMemberJoined.bind(this);
        this._onPartyControls = this._onPartyControls.bind(this);
        this._onPartyChat = this._onPartyChat.bind(this);
        this._onPresenceUpdate = this._onPresenceUpdate.bind(this);
    }

    // previous: party state carried across a hot reload — membership and
    // foreign listeners (e.g. PartyHUD's) survive the swap.
    async init(previous = null) {
        if (previous) {
            this.party = previous.party;
            this.pendingInvites = previous.pendingInvites;
            this.eventListeners = previous.eventListeners;
            this.partyMessages = previous.partyMessages || new Map();
        } else {
            await this._loadPartyMessages();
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
            partyMessages: this.partyMessages,
        };
    }

    destroy() {
        if (this._renderTimer) {
            cancelAnimationFrame(this._renderTimer);
            this._renderTimer = null;
        }
        if (this.network?.api?.off) {
            this.network.api.off(PARTY_EVENT.invite, this._onPartyInvite);
            this.network.api.off(PARTY_EVENT.response, this._onPartyResponse);
            this.network.api.off(PARTY_EVENT.update, this._onPartyUpdate);
            this.network.api.off(PARTY_EVENT.memberJoined, this._onPartyMemberJoined);
            this.network.api.off(PARTY_EVENT.controls, this._onPartyControls);
            this.network.api.off(PARTY_EVENT.chat, this._onPartyChat);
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
        void this._broadcastState('created');
        this._applyControlsDiff({}, controls);
        return this.getParty();
    }

    leaveParty(reason = 'left') {
        if (!this.party) return;

        const wasLeader = this._isLeader();
        const currentParty = this.getParty();
        if (wasLeader) {
            void this._broadcastState('dissolved', { dissolved: true });
        }
        this.party = null;

        this._emit('party:left', { reason, previous: currentParty });
    }

    getParty() {
        if (!this.party) return null;
        return this._serializeParty(this.party);
    }

    getMembers() {
        if (!this.party) return [];
        return Array.from(this.party.members.values()).map(m => this._serializeMember(m));
    }

    // --- Party chat ---

    async sendPartyMessage(text) {
        const cleanText = String(text || '').trim();
        const current = this._getCurrentUser();
        if (!this.party?.id || !current?.publicKey || !cleanText) return null;

        const peers = this.network?.api?.getPeers?.() || [];
        const memberKeys = new Set(this.party.members.keys());
        memberKeys.delete(current.publicKey);
        const recipients = peers.filter((peer) => peer?.id && peer.publicKey && memberKeys.has(peer.publicKey));
        if (!recipients.length) {
            this.ui?.api?.showNotification?.('No other party members are connected', 2500);
            return null;
        }

        const payload = {
            id: crypto.randomUUID?.() || `party-message-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            partyId: this.party.id,
            from: current.publicKey,
            text: cleanText.slice(0, 8000),
            timestamp: Date.now()
        };

        const deliveries = await Promise.allSettled(recipients.map((peer) =>
            this.network.api.sendSignedToPeer(peer.id, 'party-chat', payload)
        ));
        const signed = deliveries.find((result) => result.status === 'fulfilled'
            && result.value?.signature && result.value?.signer === current.publicKey)?.value;
        if (!signed) {
            this.ui?.api?.showNotification?.('Could not send the party message', 3000);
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
        this._storePartyMessage(payload.partyId, message);
        this._emit('party:message', { partyId: payload.partyId, message });
        return message;
    }

    getPartyMessages(partyId = this.party?.id) {
        if (!partyId) return [];
        return this.partyMessages.get(partyId) || [];
    }

    clearPartyMessages(partyId = this.party?.id) {
        if (!partyId || !this.partyMessages.has(partyId)) return false;
        this.partyMessages.delete(partyId);
        this._persistPartyMessages();
        this._emit('party:message', { partyId, cleared: true });
        return true;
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

    async inviteUser(publicKey) {
        if (!publicKey) return false;
        if (!this.party) this.createParty();
        if (!this.party) return false;

        if (!this._canInvite()) {
            this.ui?.api?.showNotification?.('You cannot send party invites', 2000);
            return false;
        }

        const currentUser = this._getCurrentUser();
        const payload = {
            party: this.getParty(),
            token: this._generateToken(),
            method: 'user',
            from: currentUser,
            invitedPublicKey: publicKey
        };

        const pending = {
            ...payload,
            direction: 'outgoing',
            inviter: currentUser?.publicKey,
            invitedPublicKey: publicKey
        };
        this.pendingInvites.set(payload.token, pending);
        const sent = await this._sendSignedToPublicKey(publicKey, PARTY_EVENT.invite, payload);

        if (!sent) {
            this.pendingInvites.delete(payload.token);
            this.ui?.api?.showNotification?.('User not reachable for invite', 2000);
            return false;
        }

        return true;
    }

    async acceptInvite(token) {
        const invite = this._resolveInvite(token);
        const currentUser = this._getCurrentUser();
        if (!invite?.party || invite.direction === 'outgoing' || !currentUser?.publicKey) return false;

        this.party = this._inflateParty(invite.party);
        this._ensureLeaderTracked();
        const joinedMember = this._addOrUpdateMember(currentUser, {
            role: 'member',
            permissions: { canInvite: false, canControl: false },
            online: true
        });
        this._applyVoiceDefaults();
        this._emit('party:joined', this.getParty());
        this.pendingInvites.delete(invite.token);

        // The response is signed by the joiner and tied to the exact outgoing
        // invite token. The inviter only admits this member after verifying it.
        if (invite.from?.publicKey && joinedMember) {
            const sent = await this._sendSignedToPublicKey(
                invite.from.publicKey,
                PARTY_EVENT.response,
                {
                    accepted: true,
                    token: invite.token,
                    partyId: this.party.id,
                    inviter: invite.from.publicKey,
                    member: this._serializeMember(joinedMember)
                },
                invite.fromPeerId
            );
            if (!sent) {
                this.ui?.api?.showNotification?.('Joined locally; inviter is no longer reachable', 3000);
            }
        }

        return true;
    }

    async declineInvite(token, reason = 'declined') {
        const invite = this._resolveInvite(token);
        if (!invite || invite.direction === 'outgoing') return false;

        if (invite.from?.publicKey) {
            await this._sendSignedToPublicKey(invite.from.publicKey, PARTY_EVENT.response, {
                accepted: false,
                token: invite.token,
                partyId: invite.party?.id,
                inviter: invite.from.publicKey,
                reason
            }, invite.fromPeerId);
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
        void this._broadcastControls('follow-leader');
        this._applyControlsDiff(previous, this.party.controls);
    }

    setGroupMute(enabled) {
        if (!this.party) return;
        if (!this._canControl()) return;

        const previous = { ...this.party.controls };
        this.party.controls.groupMute = !!enabled;
        void this._broadcastControls('group-mute');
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

        void this._broadcastControls('waypoint');
        this._emit('party:waypoint', waypoint);
    }

    // --- Internal: network / presence bindings ---

    _bindNetwork() {
        if (!this.network?.api) return;
        this.network.api.on(PARTY_EVENT.invite, this._onPartyInvite);
        this.network.api.on(PARTY_EVENT.response, this._onPartyResponse);
        this.network.api.on(PARTY_EVENT.update, this._onPartyUpdate);
        this.network.api.on(PARTY_EVENT.memberJoined, this._onPartyMemberJoined);
        this.network.api.on(PARTY_EVENT.controls, this._onPartyControls);
        this.network.api.on(PARTY_EVENT.chat, this._onPartyChat);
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

    _onPartyInvite(event) {
        this._handleIncomingInvite(event);
    }

    async _onPartyResponse(event) {
        await this._handleInviteResponse(event);
    }

    _onPartyUpdate(event) {
        this._handlePartyUpdate(event);
    }

    async _onPartyMemberJoined(event) {
        await this._handlePartyMemberJoined(event);
    }

    _onPartyControls(event) {
        this._handlePartyControls(event);
    }

    _onPartyChat(event) {
        const payload = event?.payload;
        const ownKey = this._getCurrentUser()?.publicKey;
        if (!event?.verified || !event.signer || !payload || !this.party?.id ||
            payload.partyId !== this.party.id || event.signer !== payload.from ||
            !this.party.members.has(event.signer) || event.signer === ownKey ||
            typeof payload.id !== 'string' || !payload.id || payload.id.length > 120 ||
            typeof payload.text !== 'string' || payload.text.length > 8000 ||
            !Number.isFinite(payload.timestamp)) {
            console.warn('[Party] Ignoring invalid or unauthorized party chat message');
            return;
        }

        if (!this._eventSignerMatchesPeer(event)) {
            console.warn('[Party] Ignoring party chat with peer identity mismatch');
            return;
        }

        const message = {
            ...payload,
            direction: 'in',
            signed: true,
            verified: true,
            signer: event.signer,
            signature: event.signature,
            signedAt: event.timestamp || payload.timestamp,
            envelope: {
                type: 'party-chat',
                payload: structuredClone(payload),
                timestamp: event.timestamp || payload.timestamp,
                ...(event.clockId !== undefined ? { clockId: event.clockId } : {})
            }
        };
        if (!this._storePartyMessage(payload.partyId, message)) return;
        this._emit('party:message', { partyId: payload.partyId, message });
    }

    _storePartyMessage(partyId, message) {
        if (!partyId || !message?.id) return false;
        if (!this.partyMessages.has(partyId)) this.partyMessages.set(partyId, []);
        const thread = this.partyMessages.get(partyId);
        if (thread.some((entry) => entry.id === message.id)) return false;
        thread.push(message);
        if (thread.length > MAX_PARTY_MESSAGES) {
            thread.splice(0, thread.length - MAX_PARTY_MESSAGES);
        }
        while (this.partyMessages.size > MAX_PARTY_THREADS) {
            this.partyMessages.delete(this.partyMessages.keys().next().value);
        }
        this._persistPartyMessages();
        return true;
    }

    async _loadPartyMessages() {
        const cached = this.storage?.api?.get?.(PARTY_CHAT_CACHE_KEY);
        if (!cached || cached.version !== 1 || !Array.isArray(cached.threads)) return;
        for (const [partyId, messages] of cached.threads.slice(-MAX_PARTY_THREADS)) {
            if (typeof partyId !== 'string' || !partyId || !Array.isArray(messages)) continue;
            const valid = [];
            for (const message of messages.slice(-MAX_PARTY_MESSAGES)) {
                if (await this._verifyStoredPartyMessage(message, partyId)) valid.push(message);
            }
            if (valid.length) this.partyMessages.set(partyId, valid);
        }
    }

    async _verifyStoredPartyMessage(message, partyId) {
        if (message?.signed !== true || message.partyId !== partyId ||
            typeof message.id !== 'string' || typeof message.from !== 'string' ||
            typeof message.text !== 'string' || typeof message.signature !== 'string' ||
            !Number.isFinite(message.timestamp) || message.signer !== message.from ||
            !message.envelope || message.envelope.type !== 'party-chat') return false;
        const payload = message.envelope.payload;
        if (payload?.id !== message.id || payload.partyId !== message.partyId ||
            payload.from !== message.from || payload.text !== message.text ||
            payload.timestamp !== message.timestamp) return false;
        const verified = await this.crypto?.api?.verify?.({
            data: message.envelope,
            signature: message.signature,
            signer: message.signer
        });
        message.verified = verified === true;
        return message.verified;
    }

    _persistPartyMessages() {
        this.storage?.api?.set?.(PARTY_CHAT_CACHE_KEY, {
            version: 1,
            threads: Array.from(this.partyMessages, ([partyId, messages]) => [
                partyId,
                messages.slice(-MAX_PARTY_MESSAGES)
            ])
        });
    }

    // --- Handlers ---

    _handleIncomingInvite(event) {
        const invite = event?.payload;
        const currentUser = this._getCurrentUser();
        if (!this._isVerifiedPartyEvent(event) || !this._eventSignerMatchesPeer(event) ||
            !this._isSafeToken(invite?.token) || !this._isValidPartySnapshot(invite?.party) ||
            invite.from?.publicKey !== event.signer ||
            (invite.invitedPublicKey && invite.invitedPublicKey !== currentUser?.publicKey)) {
            console.warn('[Party] Ignoring invalid or unsigned party invite');
            return;
        }

        const inviter = invite.party.members.find((member) => member.publicKey === event.signer);
        if (!this._serializedMemberCanInvite(invite.party, inviter)) {
            console.warn('[Party] Ignoring invite from a member without invite permission');
            return;
        }

        // Ignore duplicate invites to the party we already joined.
        if (this.party?.id === invite.party.id) return;

        const peer = this._peerForEvent(event);
        const from = {
            publicKey: event.signer,
            name: invite.from?.name || peer?.name || event.signer.slice(0, 8),
            ...(invite.from?.color ? { color: invite.from.color } : {})
        };
        const stored = {
            ...invite,
            from,
            fromPeerId: event.fromPeerId,
            signer: event.signer,
            signature: event.signature,
            verified: true,
            direction: 'incoming'
        };
        this.pendingInvites.set(invite.token, stored);

        this._emit('party:invite', stored);
        this.ui?.api?.showNotification?.(`Party invite from ${from.name}`, 4000);
    }

    async _handleInviteResponse(event) {
        const response = event?.payload;
        const pending = this.pendingInvites.get(response?.token);
        const currentKey = this._getCurrentUser()?.publicKey;
        if (!this.party || !this._isVerifiedPartyEvent(event) || !this._eventSignerMatchesPeer(event) ||
            !pending || pending.direction !== 'outgoing' || pending.inviter !== currentKey ||
            pending.invitedPublicKey !== event.signer || response.partyId !== this.party.id ||
            response.partyId !== pending.party?.id || response.inviter !== currentKey) {
            console.warn('[Party] Ignoring party response that does not match an outgoing invite');
            return;
        }

        if (response.accepted) {
            if (!this._isValidMember(response.member) || response.member.publicKey !== event.signer) {
                console.warn('[Party] Ignoring party response with mismatched member identity');
                return;
            }
            this.pendingInvites.delete(response.token);
            const member = this._addOrUpdateMember(response.member, {
                role: 'member',
                permissions: { canInvite: false, canControl: false },
                online: true
            });
            await this._broadcastMemberJoined(member, response.token);
            if (this._isLeader()) await this._broadcastState('member-joined');
            this._emit('party:update', this.getParty());
            this.ui?.api?.showNotification?.(`${member.name || 'Member'} joined the party`, 2500);
        } else {
            this.pendingInvites.delete(response.token);
            if (response.reason) {
                this.ui?.api?.showNotification?.(`Invite declined: ${String(response.reason).slice(0, 160)}`, 2500);
            }
        }
    }

    _handlePartyUpdate(event) {
        const payload = event?.payload;
        const partyData = payload?.party;
        if (!this.party) return;
        if (!this._isVerifiedPartyEvent(event) || !this._eventSignerMatchesPeer(event) ||
            !this._isValidPartySnapshot(partyData) || partyData.id !== this.party.id ||
            event.signer !== this.party.leader || partyData.leader !== event.signer) {
            console.warn('[Party] Ignoring party state that was not signed by the current leader');
            return;
        }

        if (payload.dissolved) {
            const previous = this.getParty();
            this.party = null;
            this._emit('party:left', { reason: 'dissolved', previous });
            return;
        }

        const currentKey = this._getCurrentUser()?.publicKey;
        if (!partyData.members.some((member) => member.publicKey === currentKey)) {
            const previous = this.getParty();
            this.party = null;
            this._emit('party:left', { reason: 'removed', previous });
            return;
        }

        const previousControls = this.party.controls || {};
        this.party = this._inflateParty(partyData);
        this._ensureLeaderTracked();
        this._emit('party:update', this.getParty());
        this._applyControlsDiff(previousControls, this.party.controls);
    }

    async _handlePartyMemberJoined(event) {
        const payload = event?.payload;
        if (!this.party) return;
        const inviter = this.party?.members?.get(event?.signer);
        if (!this._isVerifiedPartyEvent(event) || !this._eventSignerMatchesPeer(event) ||
            payload?.partyId !== this.party.id || payload?.inviter !== event.signer ||
            !this._isSafeToken(payload?.token) || !this._memberCanInvite(inviter) ||
            !this._isValidMember(payload?.member) || payload.member.publicKey === event.signer) {
            console.warn('[Party] Ignoring unauthorized party member update');
            return;
        }

        const member = this._addOrUpdateMember(payload.member, {
            role: 'member',
            permissions: { canInvite: false, canControl: false },
            online: true
        });
        this._emit('party:update', this.getParty());
        if (this._isLeader() && event.signer !== this.party.leader) {
            await this._broadcastState('member-joined');
        }
        this.ui?.api?.showNotification?.(`${member.name || 'Member'} joined the party`, 2500);
    }

    _handlePartyControls(event) {
        const payload = event?.payload;
        if (!this.party) return;
        const member = this.party?.members?.get(event?.signer);
        if (!this._isVerifiedPartyEvent(event) || !this._eventSignerMatchesPeer(event) ||
            payload?.partyId !== this.party.id || payload?.controller !== event.signer ||
            !this._memberCanControl(member)) {
            console.warn('[Party] Ignoring unauthorized party controls');
            return;
        }

        const nextControls = this._sanitizeControls(payload.controls);
        if (!nextControls) return;
        const previousControls = this.party.controls || {};
        this.party.controls = nextControls;
        this._emit('party:update', this.getParty());
        this._applyControlsDiff(previousControls, nextControls);
    }

    // --- Helpers ---

    _isVerifiedPartyEvent(event) {
        return event?.verified === true && typeof event.signer === 'string' && !!event.signer &&
            typeof event.signature === 'string' && !!event.signature && event.payload &&
            typeof event.payload === 'object';
    }

    _peerForEvent(event) {
        if (!event?.fromPeerId) return null;
        return (this.network?.api?.getPeers?.() || [])
            .find((candidate) => candidate?.id === event.fromPeerId) || null;
    }

    _eventSignerMatchesPeer(event) {
        const peer = this._peerForEvent(event);
        return !!peer?.publicKey && peer.publicKey === event?.signer;
    }

    _isSafeToken(value) {
        return typeof value === 'string' && value.length > 0 && value.length <= 160 &&
            /^[A-Za-z0-9._:-]+$/.test(value);
    }

    _isValidMember(member) {
        return !!member && typeof member.publicKey === 'string' && member.publicKey.length > 0 &&
            member.publicKey.length <= 2048 && typeof member.name !== 'object';
    }

    _isValidPartySnapshot(party) {
        if (!party || !this._isSafeToken(party.id) ||
            typeof party.leader !== 'string' || !party.leader || party.leader.length > 2048 ||
            !Array.isArray(party.members) || party.members.length < 1 ||
            party.members.length > MAX_PARTY_MEMBERS) return false;

        const keys = new Set();
        let leader = null;
        for (const member of party.members) {
            if (!this._isValidMember(member) || keys.has(member.publicKey)) return false;
            keys.add(member.publicKey);
            if (member.publicKey === party.leader) leader = member;
        }
        return !!leader && leader.role === 'leader';
    }

    _serializedMemberCanInvite(party, member) {
        if (!member) return false;
        return member.publicKey === party.leader || member.permissions?.canInvite === true ||
            party.permissions?.invites === 'all';
    }

    _memberCanInvite(member) {
        if (!this.party || !member) return false;
        return member.publicKey === this.party.leader || member.permissions?.canInvite === true ||
            this.party.permissions?.invites === 'all';
    }

    _memberCanControl(member) {
        if (!this.party || !member) return false;
        return member.publicKey === this.party.leader || member.permissions?.canControl === true ||
            this.party.permissions?.controls === 'all';
    }

    _sanitizeControls(controls) {
        if (!controls || typeof controls !== 'object') return null;
        const waypoints = Array.isArray(controls.sharedWaypoints)
            ? controls.sharedWaypoints.slice(0, 5).filter((waypoint) =>
                this._isSafeToken(waypoint?.id) && typeof waypoint.label === 'string' &&
                waypoint.label.length <= 160 && waypoint.position &&
                ['x', 'y', 'z'].every((axis) => Number.isFinite(waypoint.position[axis]))
            ).map((waypoint) => ({
                id: waypoint.id,
                label: waypoint.label,
                position: {
                    x: waypoint.position.x,
                    y: waypoint.position.y,
                    z: waypoint.position.z
                },
                createdAt: Number.isFinite(waypoint.createdAt) ? waypoint.createdAt : Date.now()
            }))
            : [];
        return {
            followLeader: controls.followLeader === true,
            sharedWaypoints: waypoints,
            groupMute: controls.groupMute === true
        };
    }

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

    async _sendSignedToPublicKey(publicKey, type, payload, preferredPeerId = null) {
        const peers = this.network?.api?.getPeers?.() || [];
        const peer = peers.find((candidate) => candidate?.publicKey === publicKey
            && candidate.id === preferredPeerId) ||
            peers.find((candidate) => candidate?.publicKey === publicKey);
        if (!peer?.id || !this.network?.api?.sendSignedToPeer) return false;

        try {
            const signed = await this.network.api.sendSignedToPeer(peer.id, type, payload);
            return !!(signed?.signature && signed.signer === this._getCurrentUser()?.publicKey);
        } catch (error) {
            console.warn(`[Party] Failed to send ${type}:`, error);
            return false;
        }
    }

    async _broadcastState(reason = 'update', extras = {}) {
        if (!this.party || !this._isLeader() || !this.network?.api?.broadcastSigned) return false;

        try {
            const signed = await this.network.api.broadcastSigned(PARTY_EVENT.update, {
                party: this.getParty(),
                reason,
                ...extras
            });
            return !!signed?.signature;
        } catch (error) {
            console.warn('[Party] Failed to broadcast state:', error);
            return false;
        }
    }

    async _broadcastMemberJoined(member, token) {
        if (!this.party || !member || !this._canInvite() || !this.network?.api?.broadcastSigned) return false;
        const currentKey = this._getCurrentUser()?.publicKey;
        try {
            const signed = await this.network.api.broadcastSigned(PARTY_EVENT.memberJoined, {
                partyId: this.party.id,
                inviter: currentKey,
                token,
                member: this._serializeMember(member)
            });
            return !!signed?.signature;
        } catch (error) {
            console.warn('[Party] Failed to broadcast membership:', error);
            return false;
        }
    }

    async _broadcastControls(reason) {
        if (!this.party || !this._canControl() || !this.network?.api?.broadcastSigned) return false;
        try {
            const signed = await this.network.api.broadcastSigned(PARTY_EVENT.controls, {
                partyId: this.party.id,
                controller: this._getCurrentUser()?.publicKey,
                controls: this._sanitizeControls(this.party.controls),
                reason
            });
            return !!signed?.signature;
        } catch (error) {
            console.warn('[Party] Failed to broadcast controls:', error);
            return false;
        }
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
            permissions: structuredClone(party.permissions),
            controls: structuredClone(party.controls),
            voice: structuredClone(party.voice),
            members: Array.from(party.members.values()).map(m => this._serializeMember(m))
        };
    }

    _serializeMember(member) {
        if (!member) return null;
        return {
            publicKey: member.publicKey,
            name: member.name,
            role: member.role,
            permissions: structuredClone(member.permissions),
            activity: structuredClone(member.activity || {
                speaking: false,
                typing: false,
                streaming: false,
                audioLevel: 0
            }),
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
            controls: this._sanitizeControls(serialized.controls) || this._defaultControls(),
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
