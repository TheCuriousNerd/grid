import * as THREE from 'three';

export class PresenceManager {
    constructor(grid) {
        this.grid = grid;
        this.localPresence = null;
        this.remotePresences = new Map(); // publicKey -> presence data
        this.avatarEntities = new Map(); // publicKey -> entity instance

        this.broadcastRate = 10; // Hz
        this._lastBroadcastAt = 0;

        this.eventListeners = new Map();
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

        // Set up avatar click handling
        this._setupAvatarClickHandling();

        console.log('[Presence] Initialized');
    }

    _setupNetworkListeners() {
        const network = this.grid.modules.get('core.network');
        if (!network) return;

        // Handlers are kept so destroy() can unhook them from the network
        // module's private emitter — otherwise a dead manager keeps
        // handling presence broadcasts and re-spawning avatars.
        this._networkHandlers = {
            'broadcast': (msg) => {
                if (msg.data?.type === 'presence') {
                    this._handlePresenceUpdate(msg.data.payload, msg.from);
                }
            },
            'peer-joined': (peer) => {
                console.log(`[Presence] Peer joined: ${peer.name}`);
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
                this._updateActivityFromContext();
                // We moved to a different space/layer — re-evaluate which
                // remote avatars should be visible from here.
                this._refreshAvatarVisibility();
            });
        }
    }

    // True when a remote user's reported activity places them in the same
    // space we are currently in (same plaza, or same owner+layer).
    _isColocated(presence) {
        const spaces = this.grid.modules.get('core.spaces');
        const local = spaces?.api?.getContext?.();
        if (!local) return true;

        const activity = presence?.activity;
        // Peers that don't report where they are stay visible (older clients).
        if (!activity?.context) return true;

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

        return true;
    }

    _refreshAvatarVisibility() {
        for (const [publicKey, entity] of this.avatarEntities) {
            if (!entity.mesh) continue;
            const presence = this.remotePresences.get(publicKey);
            entity.mesh.visible = this._isColocated(presence);
        }
    }

    // Driven by the module's onUpdate so broadcasting rides the engine loop,
    // which keeps ticking while the window is hidden (worker-backed).
    update() {
        if (!this.localPresence) return;

        const now = performance.now();
        if (now - this._lastBroadcastAt >= 1000 / this.broadcastRate) {
            this._lastBroadcastAt = now;
            this._broadcastPresence();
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

        // Advertise our layer list so peers can build dynamic "Enter Layer"
        // menus. Recomputed each broadcast: layers are few and this avoids
        // depending on spaces being loaded before presence at init time.
        this.localPresence.layers = this._getLayerListSnapshot();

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

    // Lean {id, name} list of our personal layers, broadcast with presence.
    _getLayerListSnapshot() {
        const spaces = this.grid.modules.get('core.spaces');
        const layers = spaces?.api?.listLayers?.();
        if (!Array.isArray(layers)) return [];
        return layers.map(l => ({ id: l.id, name: l.name }));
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
                if (entity.mesh) {
                    // Only show avatars that are in the same space/layer as us.
                    entity.mesh.visible = this._isColocated(presence);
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
            entity.mesh.visible = this._isColocated(presence);
        }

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
            const { entityId, screenX, screenY, source } = data;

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
        raycaster.setFromCamera({ x, y }, scene.camera);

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

        const { publicKey, presence, entity, source } = hit;
        const name = presence?.name || 'Unknown User';

        // Use the centralized peer context menu builder (includes layer permissions)
        const peer = { publicKey, name };
        const result = network.api.buildPeerContextMenu(peer);

        if (source === 'objects-menu') {
            result.menuItems.splice(1, 0, {
                label: 'Go To',
                icon: '➜',
                action: () => ui.api.goToEntity?.(entity.id)
            });
        }

        ui.api.showContextMenu(x, y, result.menuItems, { publicKey, presence });
    }

    // Cleanup
    destroy() {
        // Unhook from the network module's emitter so this manager can't
        // keep reacting to broadcasts (and re-spawning avatars) after unload.
        const network = this.grid.modules.get('core.network');
        if (network && this._networkHandlers) {
            for (const [event, handler] of Object.entries(this._networkHandlers)) {
                network.api.off(event, handler);
            }
        }
        this._networkHandlers = null;

        // Remove all avatars
        for (const publicKey of this.avatarEntities.keys()) {
            this._despawnAvatar(publicKey);
        }

        this.remotePresences.clear();
        this.eventListeners.clear();
    }
}
