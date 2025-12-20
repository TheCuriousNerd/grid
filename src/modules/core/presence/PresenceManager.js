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
            position: { x: 0, y: 0.3, z: 0 },
            rotation: { y: 0 },
            gaze: {
                pitch: 0,
                target: null,
                entityId: null
            },
            status: 'active',
            speaking: false,
            audioLevel: 0,
            lastUpdate: Date.now()
        };

        // Listen for network events
        this._setupNetworkListeners();

        // Start broadcast loop
        this._startBroadcastLoop();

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

    _handlePresenceUpdate(presence, fromPeerId) {
        if (!presence?.publicKey) return;

        const publicKey = presence.publicKey;

        // Don't process our own presence
        const users = this.grid.modules.get('core.users');
        const currentUser = users?.api?.getCurrentUser?.();
        if (publicKey === currentUser?.publicKey) return;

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
    }

    _removeRemotePresence(publicKey) {
        if (!publicKey) return;

        const presence = this.remotePresences.get(publicKey);
        this.remotePresences.delete(publicKey);

        // Remove avatar entity
        this._despawnAvatar(publicKey);

        if (presence) {
            this._emit('user-leave', presence);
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
        if (['active', 'idle', 'away'].includes(status)) {
            this.localPresence.status = status;
            this._emit('local-status-changed', { status });
        }
    }

    setSpeaking(speaking, audioLevel = 0) {
        this.localPresence.speaking = speaking;
        this.localPresence.audioLevel = audioLevel;
    }

    setGazeTarget(target, entityId = null) {
        this.localPresence.gaze.target = target;
        this.localPresence.gaze.entityId = entityId;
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

    // Cleanup
    destroy() {
        this._stopBroadcastLoop();

        // Remove all avatars
        for (const publicKey of this.avatarEntities.keys()) {
            this._despawnAvatar(publicKey);
        }

        this.remotePresences.clear();
        this.eventListeners.clear();
    }
}
