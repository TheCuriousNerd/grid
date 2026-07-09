import { PresenceManager } from './PresenceManager.js';
import { AvatarEntity } from './entities/AvatarEntity.js';

export default {
    async onLoad(grid) {
        this.grid = grid;
        console.log('core.presence loading...');

        // This module owns the avatar entity type; registering it here
        // (not in the Engine) means a hot reload refreshes the class.
        const entities = grid.modules.get('core.entities');
        entities?.api?.registerType?.('core:avatar', AvatarEntity, { owner: grid.moduleId, replace: true });

        this.manager = new PresenceManager(grid);
        await this.manager.init();

        // Bind API methods
        this.api.getLocalPresence = this.api.getLocalPresence.bind(this);
        this.api.setStatus = this.api.setStatus.bind(this);
        this.api.setAvailability = this.api.setAvailability.bind(this);
        this.api.setSpeaking = this.api.setSpeaking.bind(this);
        this.api.setGazeTarget = this.api.setGazeTarget.bind(this);
        this.api.setActivity = this.api.setActivity.bind(this);
        this.api.getRemotePresences = this.api.getRemotePresences.bind(this);
        this.api.getPresence = this.api.getPresence.bind(this);
        this.api.getAvatarEntity = this.api.getAvatarEntity.bind(this);
        this.api.setBroadcastRate = this.api.setBroadcastRate.bind(this);
        this.api.on = this.api.on.bind(this);
        this.api.off = this.api.off.bind(this);
    },

    // Broadcasting rides the engine loop (worker-backed while hidden)
    // instead of its own timer, which browsers throttle in background tabs.
    onUpdate(deltaTime) {
        this.manager?.update?.(deltaTime);
    },

    onUnload(grid) {
        if (this.manager) {
            this.manager.destroy();
        }
    },

    api: {
        // Get current user's presence data
        getLocalPresence() {
            return this.manager.getLocalPresence();
        },

        // Set status: 'active', 'idle', 'away'
        setStatus(status) {
            this.manager.setStatus(status);
        },

        setAvailability(status) {
            this.manager.setAvailability(status);
        },

        // Set speaking state for voice activity
        setSpeaking(speaking, audioLevel = 0) {
            this.manager.setSpeaking(speaking, audioLevel);
        },

        // Set gaze target (world position or entity)
        setGazeTarget(target, entityId = null) {
            this.manager.setGazeTarget(target, entityId);
        },

        setActivity(activity) {
            this.manager.setActivity(activity);
        },

        // Get all remote user presences
        getRemotePresences() {
            return this.manager.getRemotePresences();
        },

        // Get specific user's presence by public key
        getPresence(publicKey) {
            return this.manager.getPresence(publicKey);
        },

        // Get avatar entity for a user
        getAvatarEntity(publicKey) {
            return this.manager.getAvatarEntity(publicKey);
        },

        // Set broadcast rate in Hz
        setBroadcastRate(hz) {
            this.manager.setBroadcastRate(hz);
        },

        // Event listeners
        on(event, callback) {
            this.manager.on(event, callback);
        },

        off(event, callback) {
            this.manager.off(event, callback);
        }
    }
};
