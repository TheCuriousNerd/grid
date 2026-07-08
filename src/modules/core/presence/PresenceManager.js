import * as THREE from 'three';

export class PresenceManager {
    constructor(grid) {
        this.grid = grid;
        this.localPresence = null;
        this.remotePresences = new Map(); // publicKey -> presence data
        this.avatarEntities = new Map(); // publicKey -> entity instance

        this.broadcastRate = 10; // Hz
        this.broadcastInterval = null;
        this.lastBroadcast = 0;

        this.eventListeners = new Map();
        this._onProfileUpdated = (profile) => this._handleProfileUpdated(profile);
    }

    async init() {
        const users = this.grid.modules.get('core.users');
        const currentUser = users?.api?.getCurrentUser?.();

        // Initialize local presence
        this.localPresence = {
            userId: currentUser?.id || null,
            publicKey: currentUser?.publicKey || null,
            name: currentUser?.name || 'Unknown',
            color: currentUser?.color || '#6366f1',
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
        users?.api?.on?.('profile-updated', this._onProfileUpdated);

        // Start broadcast loop
        this._startBroadcastLoop();

        // Set up avatar click handling
        this._setupAvatarClickHandling();

        console.log('[Presence] Initialized');
    }

    _setupNetworkListeners() {
        const network = this.grid.modules.get('core.network');
        if (!network) return;

        // Listen for presence updates from other users
        network.api.on('broadcast', (msg) => {
            if (msg.data?.type === 'presence') {
                this._handlePresenceUpdate(msg.data.payload, msg.from);
            }
        });

        // Listen for peer join/leave
        network.api.on('peer-joined', (peer) => {
            console.log(`[Presence] Peer joined: ${peer.name}`);
        });

        network.api.on('peer-left', (peer) => {
            console.log(`[Presence] Peer left: ${peer.name}`);
            this._removeRemotePresence(peer.publicKey || peer.id);
        });

        // Listen for manual disconnect - also remove avatar
        network.api.on('peer-disconnected', (peer) => {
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
        });
    }

    _setupContextListeners() {
        if (this.grid.modules?.on) {
            this.grid.modules.on('context:changed', () => {
                this._updateActivityFromContext();
            });
        }
    }

    _startBroadcastLoop() {
        // Use requestAnimationFrame for smooth updates
        const broadcast = () => {
            const now = performance.now();
            const interval = 1000 / this.broadcastRate;

            if (now - this.lastBroadcast >= interval) {
                this._broadcastPresence();
                this.lastBroadcast = now;
            }

            this.broadcastInterval = requestAnimationFrame(broadcast);
        };

        this.broadcastInterval = requestAnimationFrame(broadcast);
    }

    _stopBroadcastLoop() {
        if (this.broadcastInterval) {
            cancelAnimationFrame(this.broadcastInterval);
            this.broadcastInterval = null;
        }
    }

    _broadcastPresence() {
        const network = this.grid.modules.get('core.network');
        if (!network || network.api.getConnectionStatus() !== 'connected') return;

        // Note: We always broadcast presence to connected peers.
        // "Discoverable" only controls whether NEW peers can find us,
        // not whether we're visible to already-connected peers.

        // Update position from camera
        this._updateLocalPositionFromCamera();

        network.api.broadcast({
            type: 'presence',
            payload: {
                ...this.localPresence,
                timestamp: Date.now()
            }
        });
    }

    _updateLocalPositionFromCamera() {
        const scene = this.grid.modules.get('core.scene');
        if (!scene?.camera) return;

        const camera = scene.camera;
        this.localPresence.position = {
            x: camera.position.x,
            y: camera.position.y,
            z: camera.position.z
        };
        this.localPresence.rotation = {
            y: camera.rotation.y
        };

        // Update gaze from camera direction
        const direction = { x: 0, y: 0, z: -1 };
        // Apply camera rotation to get look direction
        const yaw = camera.rotation.y;
        const pitch = camera.rotation.x;
        this.localPresence.gaze.pitch = pitch;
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
            this._emit('local-status-changed', { status: this.localPresence.availability, activity });
        }
    }

    _handleProfileUpdated(profile) {
        if (!profile || !this.localPresence) return;
        this.localPresence.userId = profile.id || this.localPresence.userId;
        this.localPresence.publicKey = profile.publicKey || this.localPresence.publicKey;
        this.localPresence.name = profile.name || this.localPresence.name;
        this.localPresence.color = profile.color || this.localPresence.color;
        this.localPresence.lastUpdate = Date.now();
        this._broadcastPresence();
    }

    _handlePresenceUpdate(presence, fromPeerId) {
        if (!presence?.publicKey) return;

        const publicKey = presence.publicKey;
        const previous = this.remotePresences.get(publicKey);
        const availability = presence.availability || presence.status || 'online';
        presence.availability = availability;

        // Don't process our own presence
        const users = this.grid.modules.get('core.users');
        const currentUser = users?.api?.getCurrentUser?.();
        if (publicKey === currentUser?.publicKey) return;
        const network = this.grid.modules.get('core.network');

        // Check if this peer is blocked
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
        users?.api?.addRemoteUser?.({
            id: presence.userId || fromPeerId || publicKey,
            publicKey: presence.publicKey,
            name: presence.name,
            color: presence.color,
            availability: presence.availability,
            activity: presence.activity,
            status: presence.status,
            lastUpdate: presence.timestamp || Date.now()
        });
        const peer = network?.api?.getPeerByPublicKey?.(presence.publicKey);
        if (peer) {
            peer.name = presence.name || peer.name;
            peer.color = presence.color || peer.color;
        }
        network?.manager?._renderPeerList?.();

        if (isNew) {
            // Spawn avatar for new user
            this._spawnAvatar(presence);
            this._emit('user-enter', presence);
        } else {
            // Update existing avatar
            this._updateAvatar(publicKey, presence);
            this._emit('presence-update', presence);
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
        if (!publicKey) return;

        const presence = this.remotePresences.get(publicKey);
        this.remotePresences.delete(publicKey);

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
        const entities = this.grid.modules.get('core.entities');
        if (!entities) return;

        // Check if avatar type is registered
        const avatarType = 'core:avatar';

        try {
            const entity = await entities.api.spawn(avatarType, {
                id: `avatar-${presence.publicKey}`,
                position: presence.position,
                rotation: presence.rotation,
                userId: presence.userId,
                publicKey: presence.publicKey,
                name: presence.name,
                color: presence.color
            });

            if (entity) {
                this.avatarEntities.set(presence.publicKey, entity);
                console.log(`[Presence] Spawned avatar for ${presence.name}`);
            }
        } catch (e) {
            console.warn('[Presence] Failed to spawn avatar:', e);
        }
    }

    _updateAvatar(publicKey, presence) {
        const entity = this.avatarEntities.get(publicKey);
        if (!entity) return;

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
        return { ...this.localPresence };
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
        return this.avatarEntities.get(publicKey) || null;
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
            const { entityId, screenX, screenY } = data;

            // Check if this is an avatar entity
            for (const [publicKey, entity] of this.avatarEntities) {
                if (entity.id === entityId) {
                    const presence = this.remotePresences.get(publicKey);
                    this._showAvatarContextMenu(screenX, screenY, {
                        publicKey,
                        presence,
                        entity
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
        raycaster.setFromCamera({ x, y }, scene.camera);

        // Collect all avatar meshes
        const avatarMeshes = [];
        for (const [publicKey, entity] of this.avatarEntities) {
            if (entity.mesh) {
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

        const { publicKey, presence } = hit;
        const name = presence?.name || 'Unknown User';

        // Use the centralized peer context menu builder (includes layer permissions)
        const peer = { publicKey, name };
        const result = network.api.buildPeerContextMenu(peer);

        ui.api.showContextMenu(x, y, result.menuItems, { publicKey, presence });
    }

    // Cleanup
    destroy() {
        this._stopBroadcastLoop();
        const users = this.grid.modules.get('core.users');
        users?.api?.off?.('profile-updated', this._onProfileUpdated);

        // Remove all avatars
        for (const publicKey of this.avatarEntities.keys()) {
            this._despawnAvatar(publicKey);
        }

        this.remotePresences.clear();
        this.eventListeners.clear();
    }
}
