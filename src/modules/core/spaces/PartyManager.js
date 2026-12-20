// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { sharedProfile, privacy } from '../users/Privacy.js';
const PARTY_CHAT_CACHE_KEY = 'partyChat:v1';
const MAX_PARTY_THREADS = 20;
const MAX_PARTY_MESSAGES = 500;
const MAX_PARTY_MEMBERS = 64;
const PARTY_TRANSMISSION_BLOCK = 'core.spaces:party-group-mute';
const PARTY_ACCEPT_TIMEOUT_MS = 8000;
const MAX_ADMITTED_INVITES = 256;
const PARTY_EVENT = Object.freeze({
    invite: 'party:invite',
    response: 'party:response',
    update: 'party:update',
    memberJoined: 'party:member-joined',
    memberLeft: 'party:member-left',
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
        this._networkSource = null;
        this._presenceSource = null;
        this._groupMuteRequested = false;
        this._pendingAccepts = new Map();
        this._admittedInvites = new Map();
        this.acceptTimeoutMs = PARTY_ACCEPT_TIMEOUT_MS;

        this._onPartyInvite = this._onPartyInvite.bind(this);
        this._onPartyResponse = this._onPartyResponse.bind(this);
        this._onPartyUpdate = this._onPartyUpdate.bind(this);
        this._onPartyMemberJoined = this._onPartyMemberJoined.bind(this);
        this._onPartyMemberLeft = this._onPartyMemberLeft.bind(this);
        this._onPartyControls = this._onPartyControls.bind(this);
        this._onPartyChat = this._onPartyChat.bind(this);
        this._onPresenceUpdate = this._onPresenceUpdate.bind(this);
        this._onPresenceLeave = this._onPresenceLeave.bind(this);
        this._onPeerLeft = this._onPeerLeft.bind(this);
        this._onModuleChanged = this._onModuleChanged.bind(this);
    }

    // previous: party state carried across a hot reload — membership and
    // foreign listeners (e.g. PartyHUD's) survive the swap.
    async init(previous = null) {
        if (previous) {
            this.party = previous.party;
            this.pendingInvites = previous.pendingInvites;
            this.eventListeners = previous.eventListeners;
            this.partyMessages = previous.partyMessages || new Map();
            this._admittedInvites = previous.admittedInvites || new Map();
            this._groupMuteRequested = previous.groupMuteRequested === true
                || (previous.groupMuteRequested === undefined
                    && this.party?.controls?.groupMute === true);
            for (const invite of this.pendingInvites.values()) {
                if (!invite?.accepting) continue;
                invite.accepting = false;
                invite.acceptError = 'retry';
            }
        } else {
            await this._loadPartyMessages();
        }

        await this._loadFriends();
        this._bindNetwork();
        this._bindPresence();
        this._bindVoice();
        this.grid.modules.on?.('module:loaded', this._onModuleChanged);
        this.grid.modules.on?.('module:reloaded', this._onModuleChanged);
    }

    captureState() {
        return {
            party: this.party,
            pendingInvites: this.pendingInvites,
            eventListeners: this.eventListeners,
            partyMessages: this.partyMessages,
            admittedInvites: this._admittedInvites,
            groupMuteRequested: this._groupMuteRequested,
        };
    }

    destroy({ preserveState = false } = {}) {
        if (this._renderTimer) {
            cancelAnimationFrame(this._renderTimer);
            this._renderTimer = null;
        }
        this._cancelAllPendingAccepts(preserveState ? 'reload' : 'unloaded', {
            emit: preserveState
        });
        this.grid.modules.off?.('module:loaded', this._onModuleChanged);
        this.grid.modules.off?.('module:reloaded', this._onModuleChanged);
        if (!preserveState) {
            this._releaseGroupMute();
            this.party = null;
            this.pendingInvites.clear();
            this._admittedInvites.clear();
            this.eventListeners.clear();
        }
        this._unbindPresence();
        this._unbindNetwork();
    }

    // --- Party lifecycle ---

    createParty(options = {}) {
        if (this.party) return this.getParty();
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
        if (!this.party) return false;

        const wasLeader = this._isLeader();
        const currentParty = this.getParty();
        const currentKey = this._getCurrentUser()?.publicKey;
        if (wasLeader) {
            void this._broadcastState('dissolved', { dissolved: true });
        } else if (currentKey) {
            void this._broadcastMemberLeft(currentParty.id, currentKey, reason);
        }
        this._releaseGroupMute();
        this._forgetAdmittedInvites(currentParty.id);
        this.party = null;
        for (const [token, invite] of this.pendingInvites) {
            if (invite?.direction === 'outgoing' && invite?.party?.id === currentParty.id) {
                this.pendingInvites.delete(token);
            }
        }

        this._emit('party:left', { reason, previous: currentParty });
        return true;
    }

    getParty() {
        if (!this.party) return null;
        return this._serializeParty(this.party);
    }

    getMembers() {
        if (!this.party) return [];
        return Array.from(this.party.members.values()).map(m => this._serializeMember(m));
    }

    getCapabilities() {
        return Object.freeze({
            inParty: !!this.party,
            isLeader: this._isLeader(),
            canInvite: this._canInvite(),
            canControl: this._canControl()
        });
    }

    // The UI needs tokens to accept or decline an invitation, but it should
    // never receive PartyManager's mutable invite records or party snapshots.
    // Return a small frozen projection instead.
    getPendingInvites() {
        const entries = [];
        for (const invite of this.pendingInvites.values()) {
            const direction = invite?.direction === 'outgoing' ? 'outgoing' : 'incoming';
            const partyId = invite?.party?.id;
            if (!this._isSafeToken(invite?.token) || !this._isSafeToken(partyId)) continue;
            const fromKey = invite?.from?.publicKey || invite?.inviter || '';
            const targetKey = invite?.invitedPublicKey || '';
            const target = this._peerToProfile(targetKey)
                || this.users?.api?.getKnownPeer?.(targetKey)
                || (this.users?.api?.getFriends?.() || []).find(
                    (friend) => friend?.publicKey === targetKey
                );
            entries.push(Object.freeze({
                token: invite.token,
                partyId,
                direction,
                method: invite.method === 'link' ? 'link' : 'user',
                createdAt: Number.isFinite(invite.createdAt) ? invite.createdAt : null,
                accepting: invite.accepting === true,
                acceptError: typeof invite.acceptError === 'string'
                    ? invite.acceptError
                    : null,
                acceptAttempts: Number.isSafeInteger(invite.acceptAttempts)
                    ? invite.acceptAttempts
                    : 0,
                from: Object.freeze({
                    publicKey: String(fromKey || ''),
                    name: String(invite?.from?.name || fromKey.slice?.(0, 8) || 'Party member')
                }),
                target: Object.freeze({
                    publicKey: String(targetKey || ''),
                    name: String(target?.name || targetKey.slice?.(0, 8) || 'Party member')
                }),
                memberCount: Array.isArray(invite?.party?.members)
                    ? invite.party.members.length
                    : 0
            }));
        }
        return Object.freeze(entries);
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
            method: 'link',
            direction: 'outgoing',
            inviter: this._getCurrentUser()?.publicKey || null
        };

        this.pendingInvites.set(token, invite);
        this._emit('party:invite-sent', this.getPendingInvites());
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
            invitedPublicKey: publicKey,
            createdAt: Date.now()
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

        this._emit('party:invite-sent', this.getPendingInvites());
        return true;
    }

    async acceptInvite(token) {
        const invite = this._resolveInvite(token);
        const currentUser = this._getCurrentUser();
        if (!invite?.party || invite.direction === 'outgoing' || !currentUser?.publicKey) return false;
        if (this.party) {
            this.ui?.api?.showNotification?.(
                'You are already in a party. Leave it before accepting an invitation.',
                3000
            );
            return false;
        }
        const activeAttempt = this._pendingAccepts.values().next().value;
        if (activeAttempt) {
            if (activeAttempt.token === invite.token) return await activeAttempt.promise;
            this.ui?.api?.showNotification?.(
                'Wait for the current party join to finish or cancel it first.',
                2600
            );
            return false;
        }
        if (!invite.from?.publicKey) return false;

        const attempt = this._beginPendingAccept(invite);
        const member = this._serializeMember({
            publicKey: currentUser.publicKey,
            name: currentUser.name || currentUser.publicKey.slice(0, 8),
            role: 'member',
            permissions: { canInvite: false, canControl: false },
            activity: { speaking: false, typing: false, streaming: false, audioLevel: 0 },
            status: 'active',
            online: true,
            lastSeen: Date.now()
        });

        // Keep the verified invite as the only local state. Membership is
        // committed only when the party leader later signs a full state that
        // contains this user.
        void this._sendSignedToPublicKey(
            invite.from.publicKey,
            PARTY_EVENT.response,
            {
                accepted: true,
                token: invite.token,
                partyId: invite.party.id,
                inviter: invite.from.publicKey,
                member
            },
            invite.fromPeerId
        ).then((sent) => {
            if (sent || !this._pendingAccepts.has(invite.token)) return;
            this.ui?.api?.showNotification?.(
                'The party leader is unreachable. You have not joined.',
                3000
            );
            this._failPendingAccept(invite.token, 'unreachable');
        });

        return await attempt.promise;
    }

    async declineInvite(token, reason = 'declined') {
        const invite = this._resolveInvite(token);
        if (!invite || invite.direction === 'outgoing') return false;
        this._failPendingAccept(invite.token, 'declined', { emit: false });
        await this._sendInviteWithdrawal(invite, reason);

        this.pendingInvites.delete(invite.token);
        this._emit('party:invite-declined', { invite, reason });
        return true;
    }

    getInviteTargets() {
        const peers = this.network?.api?.getPeers?.() || [];
        const remoteUsers = this.users?.api?.getRemoteUsers?.() || [];
        const currentKey = this._getCurrentUser()?.publicKey;
        const memberKeys = new Set(this.party?.members?.keys?.() || []);
        const liveFriends = this.users?.api?.getFriends?.() || this.friends;

        // Friends provide the preferred display name, but only connected peers
        // are actionable invite targets. The old startup snapshot could show a
        // removed or offline friend indefinitely and every invite then failed.
        const friendMap = new Map();
        for (const friend of liveFriends) {
            if (friend?.publicKey) {
                friendMap.set(friend.publicKey, friend);
            }
        }

        const remoteMap = new Map(remoteUsers
            .filter((user) => user?.publicKey)
            .map((user) => [user.publicKey, user]));
        const seen = new Set();
        return peers.flatMap((peer) => {
            const publicKey = peer?.publicKey;
            if (!publicKey || publicKey === currentKey || memberKeys.has(publicKey)
                || seen.has(publicKey)) return [];
            seen.add(publicKey);
            const friend = friendMap.get(publicKey);
            const remote = remoteMap.get(publicKey);
            return [{
                publicKey,
                name: friend?.alias || friend?.name || remote?.name || peer.name
                    || publicKey.slice(0, 8),
                isFriend: !!friend
            }];
        }).sort((a, b) => Number(b.isFriend) - Number(a.isFriend)
            || a.name.localeCompare(b.name));
    }

    // --- Controls & shared state ---

    setFollowLeader(enabled) {
        if (!this.party || !this._canControl()) return false;

        const previous = { ...this.party.controls };
        this.party.controls.followLeader = !!enabled;
        void this._broadcastControls('follow-leader');
        this._applyControlsDiff(previous, this.party.controls);
        this._emit('party:update', this.getParty());
        return true;
    }

    setGroupMute(enabled) {
        if (!this.party || !this._canControl()) return false;

        const previous = { ...this.party.controls };
        this.party.controls.groupMute = !!enabled;
        void this._broadcastControls('group-mute');
        this._applyControlsDiff(previous, this.party.controls);
        this._emit('party:update', this.getParty());
        return true;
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

    _onModuleChanged({ id } = {}) {
        if (id === 'core.network') this._bindNetwork({ force: true });
        if (id === 'core.presence') this._bindPresence({ force: true });
        if (id === 'core.voice') this._bindVoice({ force: true });
    }

    _bindNetwork({ force = false } = {}) {
        const source = this.network?.api;
        if (!source?.on) {
            this._unbindNetwork();
            return;
        }
        if (source === this._networkSource && !force) return;
        this._unbindNetwork();
        source.on(PARTY_EVENT.invite, this._onPartyInvite);
        source.on(PARTY_EVENT.response, this._onPartyResponse);
        source.on(PARTY_EVENT.update, this._onPartyUpdate);
        source.on(PARTY_EVENT.memberJoined, this._onPartyMemberJoined);
        source.on(PARTY_EVENT.memberLeft, this._onPartyMemberLeft);
        source.on(PARTY_EVENT.controls, this._onPartyControls);
        source.on(PARTY_EVENT.chat, this._onPartyChat);
        source.on('peer-left', this._onPeerLeft);
        this._networkSource = source;
    }

    _unbindNetwork() {
        const source = this._networkSource;
        if (!source) return;
        source.off?.(PARTY_EVENT.invite, this._onPartyInvite);
        source.off?.(PARTY_EVENT.response, this._onPartyResponse);
        source.off?.(PARTY_EVENT.update, this._onPartyUpdate);
        source.off?.(PARTY_EVENT.memberJoined, this._onPartyMemberJoined);
        source.off?.(PARTY_EVENT.memberLeft, this._onPartyMemberLeft);
        source.off?.(PARTY_EVENT.controls, this._onPartyControls);
        source.off?.(PARTY_EVENT.chat, this._onPartyChat);
        source.off?.('peer-left', this._onPeerLeft);
        this._networkSource = null;
    }

    _onPeerLeft({ publicKey } = {}) {
        if (!publicKey || !this.party?.members?.has(publicKey)) return;
        const member = this.party.members.get(publicKey);
        const updated = { ...member, online: false, lastSeen: Date.now() };
        this.party.members.set(publicKey, updated);
        this._scheduleEmit('party:activity', { member: this._serializeMember(updated) });
    }

    _bindPresence({ force = false } = {}) {
        const source = this.presence?.api;
        if (!source?.on) {
            this._unbindPresence();
            return;
        }
        if (source === this._presenceSource && !force) return;
        this._unbindPresence();
        source.on('presence-update', this._onPresenceUpdate);
        source.on('user-enter', this._onPresenceUpdate);
        source.on('user-leave', this._onPresenceLeave);
        this._presenceSource = source;
    }

    _unbindPresence() {
        const source = this._presenceSource;
        if (!source) return;
        source.off?.('presence-update', this._onPresenceUpdate);
        source.off?.('user-enter', this._onPresenceUpdate);
        source.off?.('user-leave', this._onPresenceLeave);
        this._presenceSource = null;
    }

    _onPresenceLeave(presence) {
        if (!presence?.publicKey || !this.party?.members?.has(presence.publicKey)) return;
        const member = this.party.members.get(presence.publicKey);
        const updated = { ...member, online: false, lastSeen: Date.now() };
        this.party.members.set(presence.publicKey, updated);
        this._scheduleEmit('party:activity', { member: this._serializeMember(updated) });
    }

    _bindVoice() {
        if (!this._groupMuteRequested) return;
        this.voice?.api?.setTransmissionBlocked?.(PARTY_TRANSMISSION_BLOCK, true);
    }

    _setGroupMuteRequested(enabled) {
        if (enabled) {
            this._groupMuteRequested = true;
            this._bindVoice();
        } else {
            this._releaseGroupMute();
        }
    }

    _releaseGroupMute() {
        this._groupMuteRequested = false;
        this.voice?.api?.setTransmissionBlocked?.(PARTY_TRANSMISSION_BLOCK, false);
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

    async _onPartyMemberLeft(event) {
        await this._handlePartyMemberLeft(event);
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

    _beginPendingAccept(invite) {
        invite.accepting = true;
        invite.acceptError = null;
        invite.acceptAttempts = (Number.isSafeInteger(invite.acceptAttempts)
            ? invite.acceptAttempts
            : 0) + 1;

        let resolve;
        const promise = new Promise((nextResolve) => {
            resolve = nextResolve;
        });
        const timeoutMs = Math.max(1, Number(this.acceptTimeoutMs) || PARTY_ACCEPT_TIMEOUT_MS);
        const timer = setTimeout(() => {
            if (!this._pendingAccepts.has(invite.token)) return;
            this.ui?.api?.showNotification?.(
                'The party leader did not confirm the join. You have not joined.',
                3200
            );
            this._failPendingAccept(invite.token, 'timeout');
        }, timeoutMs);

        const attempt = {
            token: invite.token,
            partyId: invite.party.id,
            leader: invite.party.leader,
            promise,
            resolve,
            timer
        };
        this._pendingAccepts.set(invite.token, attempt);
        this._emit('party:invite-accepting', this.getPendingInvites());
        return attempt;
    }

    _settlePendingAccept(token, accepted, {
        error = null,
        emit = true
    } = {}) {
        const attempt = this._pendingAccepts.get(token);
        if (!attempt) return false;
        clearTimeout(attempt.timer);
        this._pendingAccepts.delete(token);
        const invite = this.pendingInvites.get(token);
        if (invite) {
            invite.accepting = false;
            invite.acceptError = accepted ? null : error;
        }
        attempt.resolve(accepted === true);
        if (emit) this._emit('party:invite-accepting', this.getPendingInvites());
        return true;
    }

    _failPendingAccept(token, error, options = {}) {
        return this._settlePendingAccept(token, false, {
            error,
            ...options
        });
    }

    _cancelAllPendingAccepts(error, { emit = true } = {}) {
        if (!this._pendingAccepts.size) return false;
        for (const token of [...this._pendingAccepts.keys()]) {
            this._failPendingAccept(token, error, { emit: false });
        }
        if (emit) this._emit('party:invite-accepting', this.getPendingInvites());
        return true;
    }

    async _sendInviteWithdrawal(invite, reason = 'declined') {
        const inviterKey = invite?.from?.publicKey;
        const leaderKey = invite?.party?.leader;
        if (!inviterKey || !leaderKey) return false;
        const recipients = [...new Set([inviterKey, leaderKey])];
        const results = await Promise.all(recipients.map((publicKey) =>
            this._sendSignedToPublicKey(
                publicKey,
                PARTY_EVENT.response,
                {
                    withdrawal: true,
                    accepted: false,
                    token: invite.token,
                    partyId: invite.party.id,
                    inviter: inviterKey,
                    leader: leaderKey,
                    reason: String(reason || 'declined').slice(0, 160)
                },
                publicKey === inviterKey ? invite.fromPeerId : null
            )
        ));
        return results.some(Boolean);
    }

    _rememberAdmittedInvite(token, partyId, memberPublicKey, inviter) {
        if (!this._isSafeToken(token) || !this._isSafeToken(partyId)
            || !memberPublicKey || !inviter) return false;
        this._admittedInvites.delete(token);
        this._admittedInvites.set(token, {
            token,
            partyId,
            memberPublicKey,
            inviter,
            admittedAt: Date.now()
        });
        while (this._admittedInvites.size > MAX_ADMITTED_INVITES) {
            this._admittedInvites.delete(this._admittedInvites.keys().next().value);
        }
        return true;
    }

    _forgetAdmittedInvites(partyId, memberPublicKey = null) {
        for (const [token, record] of this._admittedInvites) {
            if (record.partyId !== partyId
                || (memberPublicKey && record.memberPublicKey !== memberPublicKey)) continue;
            this._admittedInvites.delete(token);
        }
    }

    _confirmPendingAccept(partyData, leaderKey) {
        const currentKey = this._getCurrentUser()?.publicKey;
        if (!currentKey || !partyData.members.some(
            (member) => member.publicKey === currentKey
        )) return false;

        const attempts = [...this._pendingAccepts.values()].filter((attempt) => {
            const invite = this.pendingInvites.get(attempt.token);
            return invite?.accepting === true
                && attempt.partyId === partyData.id
                && attempt.leader === leaderKey
                && invite.party?.id === partyData.id
                && invite.party?.leader === leaderKey;
        });
        if (!attempts.length) return false;

        const acceptedTokens = new Set(attempts.map((attempt) => attempt.token));
        for (const [token] of [...this._pendingAccepts]) {
            if (acceptedTokens.has(token)) continue;
            const competingInvite = this.pendingInvites.get(token);
            this._failPendingAccept(token, 'superseded', { emit: false });
            if (competingInvite) {
                void this._sendInviteWithdrawal(competingInvite, 'joined-another-party');
                this.pendingInvites.delete(token);
            }
        }

        this.party = this._inflateParty(partyData);
        this._ensureLeaderTracked();
        this._applyVoiceDefaults();
        for (const attempt of attempts) {
            this._settlePendingAccept(attempt.token, true, { emit: false });
        }
        for (const [token, invite] of this.pendingInvites) {
            if (invite?.party?.id === partyData.id) this.pendingInvites.delete(token);
        }

        this._emit('party:joined', this.getParty());
        this._emit('party:invite-response', {
            accepted: true,
            confirmed: true,
            tokens: Object.freeze(attempts.map((attempt) => attempt.token)),
            partyId: partyData.id
        });
        return true;
    }

    _handleIncomingInvite(event) {
        const policy = privacy(this.grid);
        if (policy && (policy.settings.dnd || policy.blocked(event?.signer)
            || policy.settings.invitations === 'Nobody'
            || (policy.settings.invitations === 'Friends' && !policy.friend(event?.signer)))) return;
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
        const existing = this.pendingInvites.get(invite.token);
        if (existing && (existing.party?.id !== invite.party.id
            || existing.from?.publicKey !== event.signer)) {
            console.warn('[Party] Ignoring a party invite token collision');
            return;
        }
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
            direction: 'incoming',
            accepting: existing?.accepting === true,
            acceptError: existing?.acceptError || null,
            acceptAttempts: Number.isSafeInteger(existing?.acceptAttempts)
                ? existing.acceptAttempts
                : 0
        };
        this.pendingInvites.set(invite.token, stored);

        this._emit('party:invite', stored);
        this.ui?.api?.showNotification?.(`Party invite from ${from.name}`, 4000);
    }

    async _handleInviteResponse(event) {
        const response = event?.payload;
        if (response?.withdrawal === true) {
            await this._handleJoinWithdrawal(event);
            return;
        }
        if (response?.ack === true) {
            this._handleInviteRejection(event);
            return;
        }

        const pending = this.pendingInvites.get(response?.token);
        const currentKey = this._getCurrentUser()?.publicKey;
        const verified = this._isVerifiedPartyEvent(event)
            && this._eventSignerMatchesPeer(event)
            && this._isSafeToken(response?.token)
            && this._isSafeToken(response?.partyId)
            && response?.inviter === currentKey
            && (response.accepted !== true
                || (this._isValidMember(response.member)
                    && response.member.publicKey === event.signer));
        if (!verified) {
            console.warn('[Party] Ignoring party response that does not match an outgoing invite');
            return;
        }

        const partyMatches = this.party?.id === response.partyId;
        const pendingMatches = pending?.direction === 'outgoing'
            && pending.inviter === currentKey
            && pending.invitedPublicKey === event.signer
            && response.partyId === pending.party?.id;
        if (!partyMatches || !pendingMatches) {
            // A confirmation may have been dropped after the leader already
            // admitted this exact signer. A signed retry asks the leader to
            // rebroadcast authoritative state instead of creating a duplicate.
            if (response.accepted === true && partyMatches
                && this.party.members.has(event.signer)) {
                if (this._isLeader()) {
                    await this._broadcastState('join-confirmation-retry');
                } else {
                    await this._broadcastMemberJoined(
                        this.party.members.get(event.signer),
                        response.token
                    );
                }
                return;
            }
            if (response.accepted === true) {
                await this._sendInviteRejection(event, response, partyMatches
                    ? 'invite-expired'
                    : 'party-unavailable');
                return;
            }
            console.warn('[Party] Ignoring party response that does not match an outgoing invite');
            return;
        }

        if (response.accepted) {
            this._rememberAdmittedInvite(
                response.token,
                response.partyId,
                event.signer,
                currentKey
            );
            for (const [token, invite] of this.pendingInvites) {
                if (invite?.direction === 'outgoing'
                    && invite.party?.id === response.partyId
                    && invite.invitedPublicKey === event.signer) {
                    this.pendingInvites.delete(token);
                }
            }
            const member = this._addOrUpdateMember(response.member, {
                role: 'member',
                permissions: { canInvite: false, canControl: false },
                online: true
            });
            await this._broadcastMemberJoined(member, response.token);
            if (this._isLeader()) await this._broadcastState('member-joined');
            this._emit('party:update', this.getParty());
            this.ui?.api?.showNotification?.(`${member.name || 'Member'} joined the party`, 2500);
            this._emit('party:invite-response', {
                accepted: true,
                token: response.token,
                partyId: response.partyId,
                publicKey: event.signer
            });
        } else {
            this.pendingInvites.delete(response.token);
            this._emit('party:invite-response', {
                accepted: false,
                token: response.token,
                partyId: response.partyId,
                publicKey: event.signer,
                reason: response.reason || 'declined'
            });
            if (response.reason) {
                this.ui?.api?.showNotification?.(`Invite declined: ${String(response.reason).slice(0, 160)}`, 2500);
            }
        }
    }

    async _handleJoinWithdrawal(event) {
        const response = event?.payload;
        const currentKey = this._getCurrentUser()?.publicKey;
        if (!this._isVerifiedPartyEvent(event)
            || !this._eventSignerMatchesPeer(event)
            || response?.accepted !== false
            || !this._isSafeToken(response?.token)
            || !this._isSafeToken(response?.partyId)
            || typeof response?.leader !== 'string'
            || !response.leader
            || typeof response?.inviter !== 'string'
            || !response.inviter) {
            console.warn('[Party] Ignoring invalid post-admission withdrawal');
            return false;
        }

        const pending = this.pendingInvites.get(response.token);
        const pendingMatches = pending?.direction === 'outgoing'
            && pending.party?.id === response.partyId
            && pending.party?.leader === response.leader
            && pending.inviter === currentKey
            && pending.inviter === response.inviter
            && pending.invitedPublicKey === event.signer;
        const admitted = this._admittedInvites.get(response.token);
        const admittedMatches = admitted?.partyId === response.partyId
            && admitted.memberPublicKey === event.signer
            && admitted.inviter === response.inviter;
        const partyMatches = this.party?.id === response.partyId
            && this.party.leader === response.leader;
        const mayWithdrawAdmission = admittedMatches && partyMatches
            && (currentKey === this.party.leader || currentKey === admitted.inviter);
        if (!pendingMatches && !mayWithdrawAdmission) return false;

        if (pendingMatches) this.pendingInvites.delete(response.token);
        let member = null;
        if (mayWithdrawAdmission && event.signer !== this.party.leader) {
            member = this.party.members.get(event.signer) || null;
            this.party.members.delete(event.signer);
            this._forgetAdmittedInvites(response.partyId, event.signer);
        }

        if (member) {
            if (this._isLeader()) await this._broadcastState('join-withdrawn');
            this._emit('party:update', this.getParty());
            this._emit('party:member-left', {
                publicKey: event.signer,
                name: member.name || event.signer.slice(0, 8),
                reason: String(response.reason || 'declined').slice(0, 160)
            });
            this.ui?.api?.showNotification?.(
                `${member.name || 'Member'} cancelled joining the party`,
                2500
            );
        }
        this._emit('party:invite-response', {
            accepted: false,
            withdrawn: !!member,
            token: response.token,
            partyId: response.partyId,
            publicKey: event.signer,
            reason: response.reason || 'declined'
        });
        return true;
    }

    async _sendInviteRejection(event, response, reason) {
        const currentKey = this._getCurrentUser()?.publicKey;
        if (!currentKey || !event?.signer) return false;
        return await this._sendSignedToPublicKey(
            event.signer,
            PARTY_EVENT.response,
            {
                ack: true,
                accepted: false,
                token: response.token,
                partyId: response.partyId,
                responder: currentKey,
                reason
            },
            event.fromPeerId
        );
    }

    _handleInviteRejection(event) {
        const response = event?.payload;
        const invite = this.pendingInvites.get(response?.token);
        if (!this._isVerifiedPartyEvent(event)
            || !this._eventSignerMatchesPeer(event)
            || response?.accepted !== false
            || !this._isSafeToken(response?.token)
            || !this._isSafeToken(response?.partyId)
            || response.responder !== event.signer
            || invite?.direction !== 'incoming'
            || invite.party?.id !== response.partyId
            || invite.from?.publicKey !== event.signer) {
            console.warn('[Party] Ignoring invalid party invitation rejection');
            return;
        }

        const tokens = [];
        for (const [token, pending] of this.pendingInvites) {
            if (pending?.direction !== 'incoming'
                || pending.party?.id !== response.partyId
                || pending.from?.publicKey !== event.signer) continue;
            this._failPendingAccept(token, 'rejected', { emit: false });
            this.pendingInvites.delete(token);
            tokens.push(token);
        }
        this._emit('party:invite-revoked', {
            partyId: response.partyId,
            tokens: Object.freeze(tokens),
            reason: String(response.reason || 'rejected').slice(0, 160)
        });
        this.ui?.api?.showNotification?.(
            'The party invitation is no longer available.',
            2800
        );
    }

    _handlePartyUpdate(event) {
        const payload = event?.payload;
        const partyData = payload?.party;
        if (!this._isVerifiedPartyEvent(event) || !this._eventSignerMatchesPeer(event) ||
            !this._isValidPartySnapshot(partyData) || partyData.leader !== event.signer) {
            if (this.party || payload?.dissolved) {
                console.warn('[Party] Ignoring party state that was not signed by its leader');
            }
            return;
        }

        if (payload.dissolved) {
            this._revokePendingInvitesForDissolution(partyData.id, event.signer);
        }
        if (!this.party) {
            if (!payload.dissolved) {
                this._confirmPendingAccept(partyData, event.signer);
            }
            return;
        }
        if (partyData.id !== this.party.id || event.signer !== this.party.leader) {
            console.warn('[Party] Ignoring party state that was not signed by the current leader');
            return;
        }

        if (payload.dissolved) {
            const previous = this.getParty();
            this._releaseGroupMute();
            this._forgetAdmittedInvites(partyData.id);
            this.party = null;
            this._emit('party:left', { reason: 'dissolved', previous });
            return;
        }

        const currentKey = this._getCurrentUser()?.publicKey;
        if (!partyData.members.some((member) => member.publicKey === currentKey)) {
            const previous = this.getParty();
            this._releaseGroupMute();
            this._forgetAdmittedInvites(partyData.id);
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

    _revokePendingInvitesForDissolution(partyId, leaderKey) {
        const tokens = [];
        for (const [token, invite] of this.pendingInvites) {
            if (invite?.direction !== 'incoming' || invite?.party?.id !== partyId
                || invite.party?.leader !== leaderKey) continue;
            this._failPendingAccept(token, 'dissolved', { emit: false });
            this.pendingInvites.delete(token);
            tokens.push(token);
        }
        if (!tokens.length) return false;
        this._emit('party:invite-revoked', {
            partyId,
            tokens: Object.freeze(tokens),
            reason: 'dissolved'
        });
        return true;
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

        this._rememberAdmittedInvite(
            payload.token,
            payload.partyId,
            payload.member.publicKey,
            event.signer
        );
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

    async _handlePartyMemberLeft(event) {
        const payload = event?.payload;
        if (!this.party) return;
        if (!this._isVerifiedPartyEvent(event)
            || !this._eventSignerMatchesPeer(event)
            || payload?.partyId !== this.party.id
            || payload?.member !== event.signer
            || event.signer === this.party.leader
            || !this.party.members.has(event.signer)) {
            console.warn('[Party] Ignoring invalid party departure');
            return;
        }

        const member = this.party.members.get(event.signer);
        this.party.members.delete(event.signer);
        this._forgetAdmittedInvites(payload.partyId, event.signer);
        this._emit('party:update', this.getParty());
        this._emit('party:member-left', {
            publicKey: event.signer,
            name: member?.name || event.signer.slice(0, 8),
            reason: String(payload.reason || 'left').slice(0, 160)
        });
        if (this._isLeader()) await this._broadcastState('member-left');
        this.ui?.api?.showNotification?.(`${member?.name || 'A member'} left the party`, 2500);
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

    async _broadcastMemberLeft(partyId, publicKey, reason = 'left') {
        if (!partyId || !publicKey || !this.network?.api?.broadcastSigned) return false;
        try {
            const signed = await this.network.api.broadcastSigned(PARTY_EVENT.memberLeft, {
                partyId,
                member: publicKey,
                reason: String(reason || 'left').slice(0, 160)
            });
            return !!(signed?.signature && signed.signer === publicKey);
        } catch (error) {
            console.warn('[Party] Failed to broadcast departure:', error);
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
            this._setGroupMuteRequested(next.groupMute === true);
        }
    }

    _applyVoiceDefaults() {
        if (!this.party?.voice) return;
        if (this.party.voice.autoJoinVoice) {
            this.voice?.api?.enableMicrophone?.().catch(() => {});
        }
        this._setGroupMuteRequested(this.party.controls?.groupMute === true);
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
        const user = this.users?.api?.getCurrentUser?.();
        return user ? sharedProfile(user, privacy(this.grid)?.settings) : null;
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
