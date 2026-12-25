// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { privacy, sharedProfile, visible } from '../users/Privacy.js';
import * as THREE from 'three';
import { normalizeAvatarPhysics } from '../../../../shared/avatar-emotes.js';
import { ACTIVE_AVATAR, avatarEntityId, isActiveAvatar } from './AvatarEditing.js';
import { spaceRequiresIdentityDiscs, getSpaceIdentityDiscPolicy } from './SpaceAvatarPolicy.js';
import { normalizeAvatarModel, normalizeAvatarMotion, playerAvatarMotion } from '../../../../shared/avatar-model.js';
import {
    isComposedAvatarDisc,
    normalizeAvatarDisc,
    toClassicAvatarDisc
} from '../../../core/avatarDisc.js';
import {
    AVATAR_DISC_DESIGN_VERSION,
    avatarDiscDesignDigest
} from '../../../core/avatarDiscDesign.js';
import { normalizeAvatarNameLabel } from '../../../../shared/avatar-name-label.js';
import { ArrivalSeparation } from './ArrivalSeparation.js';

// Wire rounding. Non-finite values pass through untouched so a caller that
// hands us a null gaze or a missing axis gets the same shape back.
function roundNumber(value, places) {
    if (!Number.isFinite(value)) return value;
    const factor = 10 ** places;
    return Math.round(value * factor) / factor;
}

function roundVector(vector, places) {
    if (!vector || typeof vector !== 'object') return vector;
    const out = {};
    for (const [axis, value] of Object.entries(vector)) {
        out[axis] = roundNumber(value, places);
    }
    return out;
}

export class PresenceManager {
    constructor(grid) {
        this.grid = grid;
        this.localPresence = null;
        this.avatarBoneDisplays = grid.storage?.get?.('avatarBoneDisplays', {}) || {};
        this.remotePresences = new Map(); // publicKey -> presence data
        this.avatarEntities = new Map(); // publicKey -> entity instance
        this.selfAvatar = null; // own avatar entity, shown in third person or Flatland

        this.broadcastRate = 10; // Hz
        this._lastBroadcastAt = 0;

        // Appearance rides its own, much slower channel. Starting dirty makes
        // the very first broadcast a complete one, so a peer never has to
        // interpolate someone it has never been introduced to.
        this._appearanceDirty = true;
        this._lastAppearanceAt = 0;
        this._wasConnected = false;

        // Composed discs: the design each peer last sent in full, keyed by
        // their public key, and when we last asked a peer for one.
        this._discDesigns = new Map();
        this._designRequests = new Map();
        this._designRequested = false;
        this._lastFullAppearanceAt = 0;

        this.arrival = new ArrivalSeparation();

        this.eventListeners = new Map();
    }

    async init() {
        const users = this.grid.modules.get('core.users');
        const currentUser = users?.api?.getCurrentUser?.();

        // Initialize local presence
        const color = currentUser?.color || '#6366f1';
        this.localPresence = {
            userId: currentUser?.id || null,
            publicKey: currentUser?.publicKey || null,
            name: currentUser?.name || 'Unknown',
            avatarModel: normalizeAvatarModel(currentUser?.avatarModel),
            motion: 'idle',
            avatarNameLabel: normalizeAvatarNameLabel(currentUser?.avatarNameLabel),
            color,
            avatarDisc: currentUser?.avatarDisc
                ? normalizeAvatarDisc(currentUser.avatarDisc, color)
                : null,
            bio: currentUser?.bio || '',
            availability: 'online',
            position: { x: 0, y: 0.3, z: 0 },
            rotation: { y: 0 },
            gaze: {
                pitch: 0,
                target: null,
                entityId: null
            },
            status: 'online',
            speaking: false,
            audioLevel: 0,
            activity: this._getActivitySnapshot(),
            lastUpdate: Date.now()
        };

        // Listen for network events
        this._setupNetworkListeners();
        this._setupContextListeners();

        // Set up avatar click handling
        this._setupAvatarClickHandling();

        // Live profile edits (User window): keep the broadcast presence —
        // and the third-person self avatar — in sync. Foreign private
        // emitter, so the handler is kept for destroy().
        this._profileUpdatedHandler = (profile) => this._onProfileUpdated(profile);
        users?.api?.on?.('profile-updated', this._profileUpdatedHandler);

        // Third person and Flatland show your own avatar disc at the player pose.
        // Module-bus registration: auto-removed when core.presence unloads.
        this.grid.modules.on('module:before-unload', ({ id }) => {
            if (id === 'core.network') {
                const api = this.grid.modules.get(id)?.api;
                for (const [event, handler] of Object.entries(this._networkHandlers || {})) api?.off?.(event, handler);
                this._networkHandlers = null;
            }
            if (id === 'core.users') this.grid.modules.get(id)?.api?.off?.('profile-updated', this._profileUpdatedHandler);
            if (id === 'core.assets') {
                for (const entity of [this.selfAvatar, ...this.avatarEntities.values()]) entity?.pauseAvatarModel?.(true);
            }
        });
        this.grid.modules.on('module:loaded', ({ id }) => {
            if (id === 'core.network') { this._setupNetworkListeners(); this._markAppearanceChanged(); }
            if (id === 'core.users') this.grid.modules.get(id)?.api?.on?.('profile-updated', this._profileUpdatedHandler);
            if (id === 'core.assets' && !this._paused && !this._destroyed) {
                for (const entity of [this.selfAvatar, ...this.avatarEntities.values()]) entity?.pauseAvatarModel?.(false);
            }
            if (id === 'core.files') {
                for (const entity of this.avatarEntities.values()) entity?.retryAvatarDownload?.();
            }
        });
        this.grid.modules.on('files:transfer-complete', ({ hash } = {}) => {
            if (!hash || this._paused || this._destroyed) return;
            for (const entity of [this.selfAvatar, ...this.avatarEntities.values()]) entity?.retryAvatarDownload?.(hash);
        });
        this.grid.modules.on('camera:mode-changed', () => this._syncSelfAvatarVisibility());
        this.grid.modules.on('camera:view-mode-changed', () => this._syncSelfAvatarVisibility());
        // The scene may already need a self avatar (hot reload, persisted
        // setting restored before this module loaded).
        if (this._shouldShowSelfAvatar()) {
            this._ensureSelfAvatar();
        }

        console.log('[Presence] Initialized');
    }

    _syncSpaceAvatarPolicy() {
        const policy = getSpaceIdentityDiscPolicy(this.grid);
        const required = spaceRequiresIdentityDiscs(this.grid, undefined, policy);
        if (this._identityDiscsRequired !== required) {
            this._identityDiscsRequired = required;
            this._markAppearanceChanged();
        }
        for (const entity of [this.selfAvatar, ...this.avatarEntities.values()]) {
            if (!entity) continue;
            const forced = spaceRequiresIdentityDiscs(this.grid, entity.data?.localUser ? undefined : entity.data?.publicKey || null, policy);
            if (entity._identityDiscPolicyRequired !== forced) entity.setAvatarModel?.(entity.data?.avatarModel);
        }
    }

    _effectiveLocalAvatarModel() {
        return spaceRequiresIdentityDiscs(this.grid)
            ? normalizeAvatarModel({ kind: 'disc' })
            : this.localPresence?.avatarModel;
    }

    _onProfileUpdated(profile) {
        if (!profile || !this.localPresence) return;
        if (profile.name) this.localPresence.name = profile.name;
        if (profile.color) this.localPresence.color = profile.color;
        if (profile.avatarNameLabel) this.localPresence.avatarNameLabel = normalizeAvatarNameLabel(profile.avatarNameLabel);
        if (profile.avatarDisc) {
            this.localPresence.avatarDisc = normalizeAvatarDisc(
                profile.avatarDisc,
                this.localPresence.color
            );
        }
        if (Object.hasOwn(profile, 'avatarModel')) this.localPresence.avatarModel = normalizeAvatarModel(profile.avatarModel);
        if (profile.bio !== undefined) this.localPresence.bio = profile.bio;
        this.localPresence.lastUpdate = Date.now();
        this._markAppearanceChanged();
        privacy(this.grid)?.network?.refreshPrivacy?.();
        // Peers pick the change up from the next broadcast, which the dirty
        // flag turns into a full one; the local self avatar updates now.
        this.selfAvatar?.setPresence?.({
            name: this.localPresence.name,
            avatarNameLabel: this.localPresence.avatarNameLabel,
            color: this.localPresence.color,
            avatarModel: this.localPresence.avatarModel,
            avatarDisc: this.localPresence.avatarDisc
        });
        this._syncSelfAvatarVisibility();
    }

    // --- Viewer-local self avatar ---

    _shouldShowSelfAvatar() {
        // Keep a stable attachment target even when first person hides the disc.
        return !!this.localPresence;
    }

    _syncSelfAvatarVisibility() {
        if (this._paused || this._destroyed) return;
        const sceneApi = this.grid.modules.get('core.scene')?.api;
        if (!sceneApi) return; // dependency may be between reload generations
        if (!this._shouldShowSelfAvatar()) { this._removeSelfAvatar(); return; }
        if (!this.selfAvatar) { this._ensureSelfAvatar(); return; }
        const opacity = sceneApi?.getLocalAvatarOpacity?.()
            ?? (sceneApi?.getViewMode?.() === 'flatland' || sceneApi?.getCameraMode?.() === 'third' ? 1 : 0);
        this.selfAvatar[ACTIVE_AVATAR] = true;
        this.selfAvatar.setLocalAvatarOpacity?.(opacity);
    }

    async _ensureSelfAvatar() {
        if (this._paused || this._destroyed || this.selfAvatar || this._spawningSelfAvatar) return;
        const entities = this.grid.modules.get('core.entities');
        if (!entities?.api?.spawn || !this.localPresence) return;

        const pose = this.grid.modules.get('core.scene')?.api?.getPlayerPose?.();
        this._spawningSelfAvatar = true;
        try {
            const entity = await entities.api.spawn('core:avatar', {
                id: avatarEntityId(this.localPresence.publicKey),
                owner: this.localPresence.publicKey,
                position: pose?.position || this.localPresence.position,
                rotation: pose?.rotation || { y: 0 },
                userId: this.localPresence.userId,
                publicKey: this.localPresence.publicKey,
                name: this.localPresence.name,
                avatarNameLabel: this.localPresence.avatarNameLabel,
                color: this.localPresence.color,
                avatarModel: this.localPresence.avatarModel,
                avatarDisc: this.localPresence.avatarDisc,
                localUser: true
            });
            if (entity?.mesh) {
                // Your own avatar is scenery, not an interactive target:
                // without entityId markers, click/hover raycasts pass
                // straight through it instead of hitting you in the back.
                // AvatarEntity retains this flag across visual rebuilds;
                // traversal remains as a compatibility fallback for a type
                // supplied by an older or external implementation.
                entity.setRaycastEnabled?.(false);
                entity.mesh.traverse((object) => {
                    if (object.userData) delete object.userData.entityId;
                });
            }
            this.selfAvatar = entity || null;
            if (entity) {
                entity[ACTIVE_AVATAR] = !this._paused && !this._destroyed;
                entity.setBoneDisplay?.(this.avatarBoneDisplays[entity.data.publicKey] || 'hide');
            }
            this._syncSelfAvatarVisibility();
        } catch (e) {
            console.warn('[Presence] Failed to spawn self avatar:', e);
        } finally {
            this._spawningSelfAvatar = false;
        }

        // The mode may have flipped back — or the manager been destroyed —
        // while the spawn was in flight.
        if (this.selfAvatar &&
            (this._destroyed ||
             !this._shouldShowSelfAvatar())) {
            this._removeSelfAvatar();
        } else if (this._paused && this.selfAvatar) {
            // Disable can race the awaited spawn, before onDisable has an
            // instance to pause. Retain it for enable, but stop its resources.
            this.selfAvatar.pauseAvatarModel?.(true);
            if (this.selfAvatar.mesh) this.selfAvatar.mesh.visible = false;
        }
    }

    _removeSelfAvatar() {
        if (!this.selfAvatar) return;
        this.grid.modules.get('core.entities')?.api?.remove?.(this.selfAvatar.id);
        this.selfAvatar = null;
    }

    _setupNetworkListeners() {
        const network = this.grid.modules.get('core.network');
        if (!network) return;

        // Handlers are kept so destroy() can unhook them from the network
        // module's private emitter — otherwise a dead manager keeps
        // handling presence broadcasts and re-spawning avatars.
        this._networkHandlers = {
            'message': msg => {
                if (msg.data?.type !== 'presence') return;
                const peer = this.grid.modules.get('core.network')?.api?.getPeerById?.(msg.from);
                if (!peer?.publicKeyVerified || msg.data.payload?.publicKey !== peer.publicKey) return;
                this._handlePresenceUpdate(msg.data.payload, msg.from);
            },
            'broadcast': (msg) => {
                if (msg.data?.type === 'presence') {
                    this._handlePresenceUpdate(msg.data.payload, msg.from);
                } else if (msg.data?.type === 'presence-design-request') {
                    this._handleDesignRequest(msg.data.payload);
                }
            },
            'peer-joined': (peer) => {
                console.log(`[Presence] Peer joined: ${peer.name}`);
                // They have none of our appearance yet, and appearance no
                // longer rides every tick — so send it rather than letting
                // them hold a default-looking avatar until the heartbeat.
                this._appearanceDirty = true;
            },
            'peer-left': (peer) => {
                console.log(`[Presence] Peer left: ${peer.name}`);
                this._removeRemotePresence(peer.publicKey || peer.id);
            },
            'peer-disconnected': (peer) => {
                console.log(`[Presence] Peer disconnected:`, peer);

                // Try publicKey first
                if (peer?.publicKey) {
                    this._removeRemotePresence(peer.publicKey);
                }

                // Also try by peer id as fallback (might be used as key sometimes)
                if (peer?.id) {
                    this._removeRemotePresence(peer.id);
                }

                // Log current state for debugging
                console.log(`[Presence] Current remote presences:`, Array.from(this.remotePresences.keys()));
                console.log(`[Presence] Current avatar entities:`, Array.from(this.avatarEntities.keys()));
            }
        };

        for (const [event, handler] of Object.entries(this._networkHandlers)) {
            network.api.on(event, handler);
        }
    }

    _setupContextListeners() {
        if (this.grid.modules?.on) {
            this.grid.modules.on('context:changed', () => {
                this.arrival.arrive(performance.now());
                this._syncSpaceAvatarPolicy();
                this._updateActivityFromContext();
                // We moved to a different space/layer — re-evaluate which
                // remote avatars should be visible from here.
                this._refreshAvatarVisibility();
            });
        }
    }

    // True when a remote user's reported activity places them in the same
    // space we are currently in (same plaza, or same owner+layer).
    //
    // `requireActivity` drops the older-client benefit of the doubt. Avatar
    // visibility prefers showing a peer it cannot place; a caller deciding
    // whether to hand that peer bytes must not.
    _isColocated(presence, { requireActivity = false } = {}) {
        if (presence?.poseHidden && !requireActivity) return false;
        const spaces = this.grid.modules.get('core.spaces');
        const local = spaces?.api?.getContext?.();
        if (!local) return !requireActivity;

        const activity = presence?.activity;
        // Peers that don't report where they are stay visible (older clients).
        if (!activity?.context) return !requireActivity;

        const remoteLayer = activity.layerId ?? 0;

        if (local.type === 'plaza') {
            return activity.context === 'plaza';
        }

        if (local.type === 'personal') {
            // Someone is with us in our own layer only if they're visiting it.
            const users = this.grid.modules.get('core.users');
            const myKey = users?.api?.getCurrentUser?.()?.publicKey;
            return activity.context === 'visiting'
                && !!myKey
                && activity.owner === myKey
                && remoteLayer === (local.targetLayer ?? 0);
        }

        if (local.type === 'visiting') {
            // Fellow visitors of the same layer, or the owner at home in it.
            const sameLayer = remoteLayer === (local.targetLayer ?? 0);
            return (activity.context === 'visiting' || activity.context === 'personal')
                && activity.owner === local.owner
                && sameLayer;
        }

        return !requireActivity;
    }

    // Public colocation surface. `core.files` uses it to decide which peers may
    // be asked for a hash, and which requester may be handed one.
    isColocated(publicKey, options = {}) {
        if (this._paused || this._destroyed) return false;
        if (typeof publicKey !== 'string' || !publicKey) return false;
        const presence = this.remotePresences.get(publicKey);
        if (!presence) return false;
        return this._isColocated(presence, options);
    }

    getColocatedPublicKeys(options = {}) {
        const keys = [];
        for (const [publicKey, presence] of this.remotePresences) {
            if (this._isColocated(presence, options)) keys.push(publicKey);
        }
        return keys;
    }

    _refreshAvatarVisibility() {
        for (const [publicKey, entity] of this.avatarEntities) {
            if (!entity.mesh) continue;
            const presence = this.remotePresences.get(publicKey);
            entity[ACTIVE_AVATAR] = !this._paused && this._isColocated(presence);
            entity.mesh.visible = entity[ACTIVE_AVATAR];
        }
    }

    // Step aside when arriving put us inside someone else's avatar.
    _separateArrival(now) {
        if (this._paused || this._destroyed || !this.avatarEntities.size) return false;
        const scene = this.grid.modules.get('core.scene');
        const pose = scene?.api?.getPlayerPose?.();
        // A canvas view has no body to stand inside, and XR owns its own space.
        if (!pose || !scene.api.setPlayerPosition
            || scene.api.getViewMode?.() === 'flatland'
            || scene.renderer?.xr?.isPresenting) return false;
        const others = [];
        for (const publicKey of this.avatarEntities.keys()) {
            const presence = this.remotePresences.get(publicKey);
            // An older client that never says where it is cannot be placed here.
            if (!presence || presence.poseHidden
                || !this._isColocated(presence, { requireActivity: true })) continue;
            others.push({ publicKey, position: presence.position });
        }
        const destination = this.arrival.resolve({
            now,
            position: pose.position,
            publicKey: this.localPresence.publicKey,
            others,
            canReach: (from, to) => scene.canStepTo?.(from, to) ?? true
        });
        return destination ? scene.api.setPlayerPosition(destination) : false;
    }

    // Driven by the module's onUpdate so broadcasting rides the engine loop,
    // which keeps ticking while the window is hidden (worker-backed).
    update() {
        if (!this.localPresence) return;
        this._syncSpaceAvatarPolicy();
        // Entity-type reconciliation can rebuild instances during a producer
        // or core.entities reload. Adopt by stable ID instead of retaining a
        // destroyed avatar (and its released VRM lease).
        const entities = this.grid.modules.get('core.entities')?.api;
        if (typeof entities?.get === 'function') {
            if (this.selfAvatar && entities.get(this.selfAvatar.id) !== this.selfAvatar) {
                this.selfAvatar = entities.get(this.selfAvatar.id) || null;
                this.selfAvatar?.setPresence?.(this.localPresence, { immediate: true });
                this.selfAvatar?.setBoneDisplay?.(this.avatarBoneDisplays[this.localPresence.publicKey] || 'hide');
            }
            if (!this.selfAvatar && this._shouldShowSelfAvatar()) this._ensureSelfAvatar();
            for (const [key, avatar] of this.avatarEntities) {
                const live = entities.get(avatar.id);
                if (live === avatar) continue;
                if (live) { this.avatarEntities.set(key, live); live.setPresence?.(this.remotePresences.get(key) || {}); live.setBoneDisplay?.(this.avatarBoneDisplays[key] || 'hide'); live[ACTIVE_AVATAR] = !this._paused && this._isColocated(this.remotePresences.get(key)); }
                else { this.avatarEntities.delete(key); const presence = this.remotePresences.get(key); if (presence) this._spawnAvatar(presence); }
            }
        }

        // The local third-person avatar is part of the camera/player rig, so
        // apply its pose immediately. Remote avatars still interpolate their
        // network updates in AvatarEntity.
        if (this.selfAvatar) {
            const pose = this.grid.modules.get('core.scene')?.api?.getPlayerPose?.();
            if (pose) {
                this.selfAvatar.setPresence(
                    { position: pose.position, rotation: pose.rotation },
                    { immediate: true }
                );
                const key = [pose.position.x, pose.position.y, pose.position.z].join(',');
                if (key !== this._lastEditorPose) {
                    this._lastEditorPose = key;
                    this.grid.modules.emit?.('avatar:pose-updated', { entityId: this.selfAvatar.id });
                }
            }
        }

        this._syncSelfAvatarVisibility();
        this.localPresence.motion = playerAvatarMotion(this.grid.modules.get('core.scene'));
        this.selfAvatar?.setPresence?.({ motion: this.localPresence.motion });
        const now = performance.now();
        this._separateArrival(now);
        if (now - this._lastBroadcastAt >= 1000 / this.broadcastRate) {
            this._lastBroadcastAt = now;
            this._broadcastPresence();
        }
    }

    // Appearance is re-sent on a slow heartbeat as well as on change, so a
    // peer that missed both the change and the join event still converges
    // rather than staying wrong until the next edit. It also doubles as the
    // liveness signal: nothing sweeps presences by time (removal is
    // event-driven), so an idle avatar costs one packet per heartbeat, total.
    static APPEARANCE_HEARTBEAT_MS = 5000;

    /**
     * The identity a motion tick carries. `'04' + 16 hex` is 64 bits of the
     * key — enough that a room-sized set of honest peers cannot collide, and
     * grinding a deliberate prefix collision buys nothing presence does not
     * already give away, since presence broadcasts are not signed either way.
     * Receivers learn short→full from appearance packets, which still carry
     * the complete key; a motion tick for an unlearned prefix is dropped
     * until the heartbeat introduces its owner.
     */
    static shortPresenceKey(publicKey) {
        return typeof publicKey === 'string' ? publicKey.slice(0, 18) : null;
    }

    _broadcastPresence() {
        const network = this.grid.modules.get('core.network');
        if (!network || network.api.getConnectionStatus() !== 'connected') {
            this._wasConnected = false;
            return;
        }
        // A reconnect gives us a fresh set of listeners who know nothing about
        // us, and the room may have turned over while we were gone.
        if (!this._wasConnected) {
            this._wasConnected = true;
            this._appearanceDirty = true;
        }

        // No periodic announcements from hidden sessions without a direct link.

        // Update position from camera
        this._updateLocalPositionFromCamera();

        const now = Date.now();
        // A peer asked for our design body. Answer with a complete broadcast,
        // but no more often than the resend floor: one room joining at once
        // asks many times and needs one answer.
        if (this._designRequested
            && now - (this._lastFullAppearanceAt || 0) >= PresenceManager.DESIGN_RESEND_MIN_MS) {
            this._designRequested = false;
            this._appearanceDirty = true;
        }
        const dueForHeartbeat = now - (this._lastAppearanceAt || 0)
            >= PresenceManager.APPEARANCE_HEARTBEAT_MS;
        if (this._appearanceDirty || dueForHeartbeat) {
            // Something changed, or somebody new needs introducing: send the
            // design itself. A bare heartbeat only has to prove nothing
            // changed, and the digest does that.
            this._broadcastAppearance(network, now, { full: this._appearanceDirty });
            return;
        }

        // Motion only. A receiver merges this onto the appearance it already
        // holds, so nothing here needs to describe the peer — the short key
        // identifies, and everything else is what moved.
        //
        // Serialized doubles are most of a motion tick: an unrounded
        // coordinate is ~19 characters for sub-nanometre precision nobody can
        // see. Millimetres and milliradians are past what the interpolation
        // resolves, and this runs ten times a second per peer.
        const gaze = this.localPresence.gaze;
        const payload = {
            k: PresenceManager.shortPresenceKey(this.localPresence.publicKey),
            position: roundVector(this.localPresence.position, 3),
            rotation: roundVector(this.localPresence.rotation, 4),
            // Gaze is replaced wholesale by the receiver's shallow merge, so
            // omitting target/entityId when unset both trims the tick and
            // clears a target that has since been dropped.
            gaze: gaze && {
                pitch: roundNumber(gaze.pitch, 4),
                ...(gaze.target ? { target: gaze.target } : {}),
                ...(gaze.entityId ? { entityId: gaze.entityId } : {})
            },
            // Speaking must stay explicit: a top-level merge treats an omitted
            // field as unchanged, and a peer stuck showing speaking rings is
            // exactly the bug that invites. audioLevel rides only while
            // speaking; the receive boundary zeroes the stored level on a
            // speaking:false payload, since the party HUD meters it without
            // consulting `speaking`.
            motion: this.localPresence.motion,
            speaking: this.localPresence.speaking === true,
            ...(this.localPresence.speaking
                ? { audioLevel: roundNumber(this.localPresence.audioLevel, 3) }
                : {})
        };
        if (!payload.k) return;

        // An avatar that has not moved has nothing to say ten times a second.
        // The signature is the rounded wire form, so camera jitter below the
        // rounding step cannot defeat suppression, and any rendered change —
        // pose, gaze, speaking — restarts the stream. Liveness rides the
        // appearance heartbeat.
        const signature = JSON.stringify(payload);
        if (signature === this._lastMotionSignature) return;
        this._lastMotionSignature = signature;
        this._sendPresence(network, payload, false);
    }

    /**
     * The complete presence, including everything a peer needs to build the
     * avatar. Sent on change, when a peer joins, and on a slow heartbeat —
     * never on the 10 Hz tick, which is what keeps appearance free to grow.
     */
    _broadcastAppearance(
        network = this.grid.modules.get('core.network'), now = Date.now(), { full = true } = {}
    ) {
        if (!network || network.api.getConnectionStatus() !== 'connected') return;
        // Layer discovery belongs to Spaces' signed, per-recipient catalog.
        // Clear legacy state too: hot reload can restore an old presence object.
        delete this.localPresence.layers;
        this._appearanceDirty = false;
        this._lastAppearanceAt = now;
        const payload = { ...this.localPresence, avatarModel: this._effectiveLocalAvatarModel(), timestamp: now };
        if (isComposedAvatarDisc(payload.avatarDisc)) {
            payload.avatarDisc = this._wireDisc(payload.avatarDisc, full);
            if (full) this._lastFullAppearanceAt = now;
        }
        this._sendPresence(network, payload, true);
    }

    // A room hint permits two visitors to find one another before either
    // sends an activity record. It is advisory, never an authorization token.
    // Suppress hints for unauthorized visitors to our own layers.
    _roomHint() {
        const c = this.grid.modules.get('core.spaces')?.api?.getContext?.();
        if (!c) return null;
        const room = c.type === 'plaza' ? 'plaza' : JSON.stringify([
            c.type === 'personal' ? this.localPresence.publicKey : c.owner, c.targetLayer ?? 0
        ]);
        if (room !== this._hintRoom) {
            this._hintRoom = room;
            this._matches = new Map();
            this._hint = null;
            void globalThis.crypto?.subtle?.digest('SHA-256', new TextEncoder().encode(JSON.stringify([room, this.localPresence.publicKey]))).then(bytes => {
                if (!this._destroyed && this._hintRoom === room) {
                    this._hint = hex(bytes);
                    this._markAppearanceChanged();
                }
            });
        }
        return this._hint;
    }

    _sendPresence(network, payload, appearance) {
        const policy = privacy(this.grid);
        if (!policy) {
            // Legacy adapters without a roster can only carry broadcast frames.
            // Never fall back to those frames while the users module reloads.
            if (!network.api.getPeers) network.api.broadcast({ type: 'presence', payload });
            return;
        }
        const p = policy.settings;
        const hint = this._roomHint();
        const context = this.grid.modules.get('core.spaces')?.api?.getContext?.();
        for (const peer of network.api.getPeers()) {
            const key = peer.publicKey;
            if (!peer.publicKeyVerified || !key || policy.blocked(key)) continue;
            if (!network.manager.discoverable && !network.manager.joinedLinks.has(peer.linkId)) continue;
            const allowed = context && (context.type !== 'personal' ||
                this.grid.modules.get('core.permissions')?.api?.canUserVisitLayer?.(key, context.targetLayer ?? 0) === true);
            const remote = this.remotePresences.get(key);
            const here = allowed && hint && remote?.roomHint && this._matches.get(key) === remote.roomHint;
            const friend = policy.friend(key);
            const avatar = visible(p.avatar, friend);
            const voice = this.grid.modules.get('core.voice')?.manager?.peerConnections?.has(peer.id);
            if (!appearance && !here && !voice) continue;
            const out = {
                publicKey: this.localPresence.publicKey,
                speaking: !!voice && payload.speaking === true,
                audioLevel: voice ? payload.audioLevel || 0 : 0,
                gaze: here && p.gaze ? payload.gaze : null
            };
            if (here && p.pose) Object.assign(out, {
                position: payload.position, rotation: payload.rotation, motion: payload.motion
            });
            if (appearance) Object.assign(out, sharedProfile(payload, p, friend), {
                userId: payload.userId, timestamp: payload.timestamp,
                roomHint: allowed ? hint : null,
                activity: here ? payload.activity : { context: 'elsewhere' },
                avatarModel: avatar && here ? payload.avatarModel : null,
                avatarPhysics: avatar && here ? payload.avatarPhysics : null,
                poseHidden: !here || !p.pose
            });
            network.api.sendMessage(peer.id, { type: 'presence', payload: out });
        }
    }

    // --- Composed discs on the wire ---
    //
    // A composed disc's design is a kilobyte or two, which is fine to send
    // when it changes and wasteful to repeat every heartbeat. So a complete
    // broadcast carries the design plus its digest (`dh`), and a heartbeat
    // carries the digest alone beside the classic fields. A receiver that
    // already holds that design reattaches it; one that does not asks, and
    // the owner answers with a complete broadcast.
    //
    // The classic fields ride every form, which is the whole compatibility
    // story: a build that predates composed discs reads the fields it knows
    // and draws the fallback, whichever form it was sent.

    // How often an owner will resend its design on request.
    static DESIGN_RESEND_MIN_MS = 1000;

    // How often a receiver will ask the same peer again while still waiting.
    static DESIGN_REQUEST_MIN_MS = 2500;

    _localDesignDigest(disc) {
        // Keyed on the design object: `normalizeAvatarDisc` builds a new one
        // whenever the profile changes, so identity is exactly "unchanged".
        if (this._localDigestDesign !== disc.design) {
            this._localDigestDesign = disc.design;
            this._localDigest = avatarDiscDesignDigest(disc.design);
        }
        return this._localDigest;
    }

    _wireDisc(disc, full) {
        const dh = this._localDesignDigest(disc);
        return full
            ? { ...disc, dh }
            : { ...toClassicAvatarDisc(disc), v: AVATAR_DISC_DESIGN_VERSION, dh };
    }

    _handleDesignRequest(request) {
        const disc = this.localPresence?.avatarDisc;
        if (!request || !isComposedAvatarDisc(disc)) return;
        if (request.k !== PresenceManager.shortPresenceKey(this.localPresence.publicKey)) return;
        // A request for a design we no longer wear is already answered: the
        // change that replaced it went out in full.
        if (request.dh !== this._localDesignDigest(disc)) return;
        this._designRequested = true;
    }

    _requestDesign(publicKey, dh) {
        const now = Date.now();
        if (now - (this._designRequests.get(publicKey) || 0)
            < PresenceManager.DESIGN_REQUEST_MIN_MS) return;
        this._designRequests.set(publicKey, now);
        const network = this.grid.modules.get('core.network');
        if (!network || network.api.getConnectionStatus?.() !== 'connected') return;
        network.api.broadcast({
            type: 'presence-design-request',
            payload: { k: PresenceManager.shortPresenceKey(publicKey), dh }
        });
    }

    /**
     * Turn the disc a peer sent into the disc we store and render. `dh` never
     * leaves this function: it is a wire detail, not part of anyone's disc.
     */
    _resolveIncomingDisc(publicKey, raw, color, previous) {
        const { dh, ...body } = raw;
        const claimed = typeof dh === 'string' && /^[0-9a-f]{16}$/.test(dh) ? dh : null;

        if (body.design && typeof body.design === 'object') {
            const disc = normalizeAvatarDisc(body, color);
            if (isComposedAvatarDisc(disc)) {
                // Stored under the SENDER's digest. Recomputing it here would
                // disagree whenever the two builds normalize differently, and
                // the mismatch would have us asking for this design forever.
                this._discDesigns.set(publicKey, {
                    dh: claimed || avatarDiscDesignDigest(disc.design),
                    design: disc.design
                });
            } else {
                this._discDesigns.delete(publicKey);
            }
            return disc;
        }

        if (claimed) {
            const held = this._discDesigns.get(publicKey);
            if (held?.dh === claimed) {
                return normalizeAvatarDisc({ ...body, design: held.design }, color);
            }
            this._requestDesign(publicKey, claimed);
            // Until the body arrives, keep whatever composed disc this peer
            // already had rather than flashing through the classic fallback;
            // a peer we have never seen composed gets the fallback.
            return isComposedAvatarDisc(previous?.avatarDisc)
                ? previous.avatarDisc
                : normalizeAvatarDisc(body, color);
        }

        this._discDesigns.delete(publicKey);
        return normalizeAvatarDisc(body, color);
    }

    // Anything a peer renders rather than interpolates. Marking it dirty makes
    // the next tick carry the whole presence instead of the motion subset.
    //
    // There is deliberately no revision number on the wire. A per-session
    // counter resets whenever this manager is rebuilt — a module reload is
    // enough — so a receiver cannot treat it as monotonic, and nothing reads
    // one. The part of appearance that did outgrow the heartbeat, a composed
    // disc's design, is carried the other way: a content digest on every
    // appearance packet and a request for the body (see `_wireDisc`).
    _markAppearanceChanged() {
        this._appearanceDirty = true;
    }

    _updateLocalPositionFromCamera() {
        const scene = this.grid.modules.get('core.scene');
        if (!scene?.camera) return;

        // Peers should see you where your avatar is: the camera in first
        // person, the viewer-local avatar anchor otherwise.
        const pose = scene.api?.getPlayerPose?.();
        if (pose) {
            this.localPresence.position = pose.position;
            this.localPresence.rotation = { y: pose.rotation.y };
        } else {
            const camera = scene.camera;
            this.localPresence.position = {
                x: camera.position.x,
                y: camera.position.y,
                z: camera.position.z
            };
            this.localPresence.rotation = {
                y: camera.rotation.y
            };
        }

        // Update gaze from camera direction
        this.localPresence.gaze.pitch = scene.api?.getViewMode?.() === 'flatland'
            ? 0
            : scene.camera.rotation.x;
    }

    _getActivitySnapshot() {
        const spaces = this.grid.modules.get('core.spaces');
        const context = spaces?.api?.getContext?.();
        if (!context) return null;

        const label = context.type === 'plaza'
            ? 'Exploring the Plaza'
            : context.type === 'visiting'
                ? `Visiting ${context.owner?.slice(0, 8)}`
                : `Layer ${context.targetLayer ?? 0}`;

        return {
            label,
            context: context.type,
            owner: context.owner,
            layerId: context.targetLayer ?? 0
        };
    }

    _updateActivityFromContext() {
        const activity = this._getActivitySnapshot();
        if (activity) {
            this.localPresence.activity = activity;
            this.localPresence.lastUpdate = Date.now();
            // Activity decides who can see us and who may re-seed our bytes,
            // so a space change has to reach peers on the next tick rather
            // than waiting for the heartbeat.
            this._markAppearanceChanged();
            this._emit('local-status-changed', { status: this.localPresence.availability, activity });
        }
    }

    _handlePresenceUpdate(presence, fromPeerId) {
        if (!presence) return;
        const policy = privacy(this.grid);
        if (policy) {
            const peer = policy.network?.getPeerById(fromPeerId);
            if (!peer || policy.blocked(peer.publicKey)
                || (presence.publicKey && peer.publicKey !== presence.publicKey)) return;
        }
        if (Object.hasOwn(presence, 'avatarPhysics')) presence = { ...presence, avatarPhysics: normalizeAvatarPhysics(presence.avatarPhysics) };
        if (Object.hasOwn(presence, 'avatarModel')) presence = { ...presence, avatarModel: normalizeAvatarModel(presence.avatarModel) };
        if (Object.hasOwn(presence, 'motion')) presence = { ...presence, motion: normalizeAvatarMotion(presence.motion) };

        // Motion ticks identify by short key; the full key arrived on an
        // appearance packet. A tick for a prefix we have not learned belongs
        // to a peer we have never been introduced to — drop it, the heartbeat
        // introduces them within seconds. (A resolved own-tick still exits
        // through the self check below, same as before the split.)
        if (!presence.publicKey) {
            const full = typeof presence.k === 'string'
                ? this._peerByShortKey?.get(presence.k)
                : null;
            if (!full) return;
            presence = { ...presence, publicKey: full };
            delete presence.k;
        } else if (typeof presence.publicKey === 'string') {
            // Any packet carrying the full key teaches the mapping. Last
            // writer wins on a prefix collision — 64 bits makes that a
            // curiosity, and presence is unsigned regardless.
            if (!this._peerByShortKey) this._peerByShortKey = new Map();
            this._peerByShortKey.set(
                PresenceManager.shortPresenceKey(presence.publicKey),
                presence.publicKey
            );
        }

        const publicKey = presence.publicKey;
        if (policy && policy.network?.getPeerById(fromPeerId)?.publicKey !== publicKey) return;
        const previous = this.remotePresences.get(publicKey);
        if (Object.hasOwn(presence, 'roomHint')) {
            this._roomHint();
            const room = this._hintRoom;
            const hint = presence.roomHint;
            if (!hint || hint !== previous?.roomHint) this._matches?.delete(publicKey);
            if (room && hint && this._matches?.get(publicKey) !== hint) {
                void globalThis.crypto?.subtle?.digest('SHA-256',
                    new TextEncoder().encode(JSON.stringify([room, publicKey]))).then(bytes => {
                    if (this._destroyed || this._hintRoom !== room || hex(bytes) !== hint ||
                        this.remotePresences.get(publicKey)?.roomHint !== hint) return;
                    this._matches.set(publicKey, hint);
                    this._markAppearanceChanged();
                });
            }
        }
        if (Object.hasOwn(presence, 'avatarNameLabel')) {
            presence = { ...presence, avatarNameLabel: normalizeAvatarNameLabel(presence.avatarNameLabel) };
        }
        if (presence.avatarDisc && typeof presence.avatarDisc === 'object') {
            // Normalize once at the network boundary so the stored presence,
            // roster/profile preview, initial avatar spawn, and later updates
            // all consume the exact same complete palette. AvatarEntity still
            // validates defensively, but it should not be the only place that
            // supplies defaults for older or partially authored peers.
            presence = {
                ...presence,
                avatarDisc: this._resolveIncomingDisc(
                    publicKey,
                    presence.avatarDisc,
                    presence.color || previous?.color || '#6366f1',
                    previous
                )
            };
        }
        // Motion ticks carry only what moves, so they MERGE onto what we
        // already hold. Replacing would blank a peer's name, colour, disc and
        // activity nine ticks out of ten — and activity is what decides
        // whether they are visible and whether they may re-seed our bytes.
        if (previous) presence = { ...previous, ...presence };
        // Silent ticks omit audioLevel, so the merge would otherwise carry the
        // last spoken level forward — and the party HUD meters that level
        // without consulting `speaking`. Not speaking IS level zero; enforcing
        // it here covers every consumer and any sender version.
        if (presence.speaking === false) presence.audioLevel = 0;
        const availability = presence.availability || presence.status || 'online';
        presence.availability = availability;

        // Don't process our own presence
        const users = this.grid.modules.get('core.users');
        const currentUser = users?.api?.getCurrentUser?.();
        if (publicKey === currentUser?.publicKey) return;

        // Check if this peer is blocked
        const network = this.grid.modules.get('core.network');
        if (network?.manager?.blockedPeers) {
            // Check by peer ID (fromPeerId)
            if (fromPeerId && network.manager.blockedPeers.has(fromPeerId)) {
                console.log(`[Presence] Ignoring presence from blocked peer ${fromPeerId}`);
                return;
            }
        }

        const isNew = !this.remotePresences.has(publicKey);

        // Update presence data
        this.remotePresences.set(publicKey, {
            ...presence,
            lastUpdate: Date.now()
        });

        if (presence.poseHidden) {
            this._despawnAvatar(publicKey);
            this._emit(isNew ? 'user-enter' : 'presence-update', presence);
        } else if (isNew || previous?.poseHidden) {
            // Spawn avatar for new user
            this._spawnAvatar(presence);
            this._emit('user-enter', presence);
        } else {
            // Update existing avatar
            this._updateAvatar(publicKey, presence);
            this._emit('presence-update', presence);
        }

        // Presence is the only stream that carries a peer's current name for
        // its whole session, so it is also where the durable known-peer
        // directory learns one. It writes only on an actual change, so a
        // per-tick call here is cheap.
        users?.api?.rememberPeer?.({
            publicKey,
            name: presence.name,
            color: presence.color
        });

        // Identify only announces the profile once at connect; live renames
        // and recolors ride the presence ticks. Fold them back into the
        // users roster (addRemoteUser emits 'user-updated' for the UIs) —
        // only when something actually changed, not at the broadcast rate.
        // The roster is keyed by the SERVER connection id (fromPeerId), not
        // the crypto userId in the presence payload; publicKey is the
        // portable fallback.
        {
            const known = (fromPeerId && users?.api?.getRemoteUser?.(fromPeerId))
                || (users?.api?.getRemoteUsers?.() || []).find(u => u.publicKey === publicKey)
                || null;
            if (known && (
                (presence.name && known.name !== presence.name) ||
                (presence.color && known.color !== presence.color) ||
                (presence.avatarNameLabel && JSON.stringify(known.avatarNameLabel) !== JSON.stringify(presence.avatarNameLabel)) ||
                (presence.avatarDisc && JSON.stringify(known.avatarDisc) !==
                    JSON.stringify(presence.avatarDisc)) ||
                (presence.bio !== undefined && known.bio !== presence.bio))) {
                users.api.addRemoteUser({
                    ...known,
                    name: presence.name || known.name,
                    color: presence.color || known.color,
                    avatarDisc: presence.avatarDisc || known.avatarDisc,
                    avatarNameLabel: presence.avatarNameLabel || known.avatarNameLabel,
                    bio: presence.bio !== undefined ? presence.bio : known.bio
                });
                // The peer record feeds roster reconciliation on every
                // join/leave — refresh it too or it reverts the rename.
                const peerRecord = network?.manager?.getPeerByPublicKey?.(presence.publicKey);
                if (peerRecord) {
                    if (presence.name) peerRecord.name = presence.name;
                    if (presence.color) peerRecord.color = presence.color;
                    if (presence.avatarDisc) peerRecord.avatarDisc = presence.avatarDisc;
                    if (presence.avatarNameLabel) peerRecord.avatarNameLabel = presence.avatarNameLabel;
                }
            }
        }

        const availabilityChanged = previous?.availability !== presence.availability;
        const activityChanged = JSON.stringify(previous?.activity) !== JSON.stringify(presence.activity);
        if (availabilityChanged || activityChanged) {
            this._emit('status-change', {
                publicKey,
                availability: presence.availability || presence.status,
                activity: presence.activity || null
            });
        }
    }

    _removeRemotePresence(publicKey) {
        this._matches?.delete(publicKey);
        if (!publicKey) return;

        const presence = this.remotePresences.get(publicKey);
        this.remotePresences.delete(publicKey);
        // Forget the short-key introduction too: if this identity returns it
        // re-introduces itself (reconnect marks appearance dirty), and a map
        // that only ever grows would leak a room's worth of departed peers.
        this._peerByShortKey?.delete(PresenceManager.shortPresenceKey(publicKey));
        // The same goes for their design: a returning peer sends it again.
        this._discDesigns.delete(publicKey);
        this._designRequests.delete(publicKey);

        // Remove avatar entity
        this._despawnAvatar(publicKey);

        if (presence) {
            this._emit('user-leave', presence);
            this._emit('status-change', {
                publicKey,
                availability: 'offline',
                activity: null
            });
        }
    }

    async _spawnAvatar(presence) {
        if (this._paused || this._destroyed) return;
        const entities = this.grid.modules.get('core.entities');
        if (!entities) return;

        // Check if avatar type is registered
        const avatarType = 'core:avatar';

        try {
            const entity = await entities.api.spawn(avatarType, {
                id: avatarEntityId(presence.publicKey),
                owner: presence.publicKey,
                position: presence.position,
                rotation: presence.rotation,
                userId: presence.userId,
                publicKey: presence.publicKey,
                name: presence.name,
                avatarNameLabel: presence.avatarNameLabel,
                color: presence.color,
                avatarModel: presence.avatarModel,
                motion: presence.motion,
                avatarDisc: presence.avatarDisc
            });

            if (entity) {
                // An unload may finish while entity construction awaits. Do
                // not adopt its result or remove a newer entity with that ID.
                if (this._destroyed) {
                    if (!entities.api.get || entities.api.get(entity.id) === entity) entities.api.remove(entity.id);
                    else entity.onDestroy?.();
                    return;
                }
                if (this._paused) entity.pauseAvatarModel?.(true);
                this.avatarEntities.set(presence.publicKey, entity);
                entity[ACTIVE_AVATAR] = !this._paused && this._isColocated(presence);
                entity.setBoneDisplay?.(this.avatarBoneDisplays[presence.publicKey] || 'hide');
                if (entity.mesh) {
                    // Only show avatars that are in the same space/layer as us.
                    entity.mesh.visible = entity[ACTIVE_AVATAR];
                }
                console.log(`[Presence] Spawned avatar for ${presence.name}`);
            }
        } catch (e) {
            console.warn('[Presence] Failed to spawn avatar:', e);
        }
    }

    _updateAvatar(publicKey, presence) {
        const entity = this.avatarEntities.get(publicKey);
        if (!entity) return;

        // Track layer/space changes: hide avatars that moved elsewhere.
        if (entity.mesh) {
            entity[ACTIVE_AVATAR] = !this._paused && this._isColocated(presence);
            entity.mesh.visible = entity[ACTIVE_AVATAR];
        }

        entity[ACTIVE_AVATAR] = !this._paused && this._isColocated(presence);

        // Update entity position (will be interpolated by entity)
        if (entity.setPresence) {
            entity.setPresence(presence);
        } else {
            // Direct update if no setPresence method
            if (presence.position) {
                entity.position.set(
                    presence.position.x,
                    presence.position.y,
                    presence.position.z
                );
            }
            if (presence.rotation) {
                entity.rotation.y = presence.rotation.y || 0;
            }
        }
        this.grid.modules.emit?.('avatar:pose-updated', { entityId: entity.id });
    }

    _despawnAvatar(publicKey) {
        const entity = this.avatarEntities.get(publicKey);
        if (!entity) return;

        const entities = this.grid.modules.get('core.entities');
        if (entities) {
            entities.api.remove(entity.id);
        }

        this.avatarEntities.delete(publicKey);
        console.log(`[Presence] Removed avatar for ${publicKey.slice(0, 8)}...`);
    }

    // Public API

    getLocalPresence() {
        return { ...this.localPresence, avatarModel: this._effectiveLocalAvatarModel() };
    }

    setStatus(status) {
        // Backwards compatibility for old status callers
        const mapped = status === 'active' ? 'online' :
            status === 'idle' ? 'away' : status;
        this.setAvailability(mapped);
    }

    setAvailability(availability) {
        const allowed = ['online', 'away', 'dnd'];
        if (!allowed.includes(availability)) return;
        this.localPresence.availability = availability;
        this.localPresence.status = availability;
        this.localPresence.lastUpdate = Date.now();
        this._markAppearanceChanged();
        this._emit('local-status-changed', { status: availability });
    }

    setSpeaking(speaking, audioLevel = 0) {
        this.localPresence.speaking = speaking;
        this.localPresence.audioLevel = audioLevel;
    }

    setGazeTarget(target, entityId = null) {
        this.localPresence.gaze.target = target;
        this.localPresence.gaze.entityId = entityId;
    }

    setActivity(activity) {
        this.localPresence.activity = activity;
        this.localPresence.lastUpdate = Date.now();
        this._emit('local-status-changed', { status: this.localPresence.availability, activity });
    }

    getRemotePresences() {
        return Array.from(this.remotePresences.values());
    }

    getPresence(publicKey) {
        return this.remotePresences.get(publicKey) || null;
    }

    getAvatarEntity(publicKey) {
        return this.localPresence?.publicKey === publicKey ? this.selfAvatar : this.avatarEntities.get(publicKey) || null;
    }

    setAvatarBoneDisplay(entityId, value) {
        if (!['show', 'hide', 'authored'].includes(value)) return false;
        const entity = this.grid.modules.get('core.entities')?.api?.get?.(entityId);
        if (!isActiveAvatar(entity)) return false;
        this.avatarBoneDisplays = { ...this.avatarBoneDisplays, [entity.data.publicKey]: value };
        this.avatarBoneDisplays = Object.fromEntries(Object.entries(this.avatarBoneDisplays).slice(-64));
        this.grid.storage?.set?.('avatarBoneDisplays', this.avatarBoneDisplays);
        entity.setBoneDisplay?.(value);
        return true;
    }

    setBroadcastRate(hz) {
        this.broadcastRate = Math.max(1, Math.min(60, hz));
    }

    // Event system
    _emit(event, data) {
        const listeners = this.eventListeners.get(event);
        if (listeners) {
            listeners.forEach(cb => {
                try {
                    cb(data);
                } catch (e) {
                    console.error(`[Presence] Error in ${event} listener:`, e);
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

    // Set up right-click handling for avatars
    _setupAvatarClickHandling() {
        // Listen for right-click events for permission menu
        this.grid.modules.on('entity:rightclicked', (data) => {
            const { entityId, screenX, screenY, source } = data;

            // Your own third-person avatar (reachable via the Objects menu;
            // world raycasts skip it): offer your own profile.
            if (this.selfAvatar && entityId === this.selfAvatar.id) {
                const ui = this.grid.modules.get('core.ui');
                ui?.api?.showContextMenu?.(screenX, screenY, [
                    { header: `${this.localPresence?.name || 'You'} (you)` },
                    { separator: true },
                    { label: 'Properties', icon: 'grid:settings', action: () => this.grid.modules.get('core.ui')?.api?.showEntityProperties?.(entityId) },
                    {
                        label: 'View Profile',
                        icon: 'grid:profile',
                        action: () => ui.api.showUserProfile?.(this.localPresence?.publicKey)
                    },
                    {
                        label: 'Customize Avatar',
                        icon: 'grid:palette',
                        action: () => ui.api.showUserProfile?.(this.localPresence?.publicKey, 'avatar')
                    }
                ]);
                return;
            }

            // Check if this is an avatar entity (hidden avatars are in another layer)
            for (const [publicKey, entity] of this.avatarEntities) {
                if (entity.id === entityId) {
                    if (entity.mesh && !entity.mesh.visible) return;
                    const presence = this.remotePresences.get(publicKey);
                    this._showAvatarContextMenu(screenX, screenY, {
                        publicKey,
                        presence,
                        entity,
                        source
                    });
                    return;
                }
            }
        });

        // Listen for left-click events for quick actions
        this.grid.modules.on('entity:clicked', (data) => {
            const { entityId } = data;

            // Check if this is an avatar entity
            for (const [publicKey, entity] of this.avatarEntities) {
                if (entity.id === entityId) {
                    // Could add quick actions here later (e.g., start voice call)
                    console.log('[Presence] Clicked on avatar:', publicKey);
                    return;
                }
            }
        });
    }

    // Raycast to detect avatar under cursor
    _raycastAvatars(clientX, clientY) {
        const scene = this.grid.modules.get('core.scene');
        if (!scene?.camera || !scene?.renderer || !scene?.scene) return null;

        // Convert to normalized device coordinates
        const rect = scene.renderer.domElement.getBoundingClientRect();
        const x = ((clientX - rect.left) / rect.width) * 2 - 1;
        const y = -((clientY - rect.top) / rect.height) * 2 + 1;

        const raycaster = new THREE.Raycaster();
        const camera = scene.api?.getInteractionCamera?.()
            || scene.renderCamera
            || scene.camera;
        raycaster.setFromCamera({ x, y }, camera);

        // Collect all avatar meshes (hidden avatars are in another layer)
        const avatarMeshes = [];
        for (const [publicKey, entity] of this.avatarEntities) {
            if (entity.mesh && entity.mesh.visible) {
                // Mark the mesh with user data
                entity.mesh.userData = entity.mesh.userData || {};
                entity.mesh.userData.avatarPublicKey = publicKey;
                entity.mesh.userData.avatarEntity = entity;
                avatarMeshes.push(entity.mesh);
            }
        }

        if (avatarMeshes.length === 0) return null;

        // Perform raycast
        const intersects = raycaster.intersectObjects(avatarMeshes, true);
        if (intersects.length === 0) return null;

        // Find the avatar from the intersected object
        let obj = intersects[0].object;
        while (obj && !obj.userData?.avatarPublicKey) {
            obj = obj.parent;
        }

        if (obj?.userData?.avatarPublicKey) {
            const publicKey = obj.userData.avatarPublicKey;
            const presence = this.remotePresences.get(publicKey);
            return {
                publicKey,
                presence,
                entity: obj.userData.avatarEntity
            };
        }

        return null;
    }

    // Show context menu for an avatar
    _showAvatarContextMenu(x, y, hit) {
        const ui = this.grid.modules.get('core.ui');
        const network = this.grid.modules.get('core.network');

        if (!ui?.api?.showContextMenu || !network?.api?.buildPeerContextMenu) return;

        const { publicKey, presence, entity } = hit;
        const name = presence?.name || 'Unknown User';

        // Use the centralized peer context menu builder (includes layer permissions)
        const peer = { publicKey, name };
        const result = network.api.buildPeerContextMenu(peer);

        result.menuItems.splice(2, 0, { label: 'Properties', icon: 'grid:settings', action: () => this.grid.modules.get('core.ui')?.api?.showEntityProperties?.(entity.id) }, {
            label: 'Go To',
            icon: 'grid:arrowRight',
            action: () => this.grid.modules.get('core.ui')?.api?.goToEntity?.(entity.id)
        });

        ui.api.showContextMenu(x, y, result.menuItems, { publicKey, presence });
    }

    // Cleanup
    destroy() {
        // Lets an in-flight self-avatar spawn know to despawn on landing.
        this._destroyed = true;

        // Unhook from the network module's emitter so this manager can't
        // keep reacting to broadcasts (and re-spawning avatars) after unload.
        const network = this.grid.modules.get('core.network');
        if (network && this._networkHandlers) {
            for (const [event, handler] of Object.entries(this._networkHandlers)) {
                network.api.off(event, handler);
            }
        }
        this._networkHandlers = null;

        // Unhook from the users module's emitter likewise.
        if (this._profileUpdatedHandler) {
            this.grid.modules.get('core.users')?.api?.off?.('profile-updated', this._profileUpdatedHandler);
            this._profileUpdatedHandler = null;
        }

        // Remove all avatars
        this._removeSelfAvatar();
        for (const publicKey of this.avatarEntities.keys()) {
            this._despawnAvatar(publicKey);
        }

        this.remotePresences.clear();
        this._peerByShortKey?.clear();
        this.eventListeners.clear();
    }
}

function hex(bytes) {
    return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
}
