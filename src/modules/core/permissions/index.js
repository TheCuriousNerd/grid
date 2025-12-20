import { PermissionManager, PermissionLevel, LayerMode, LayerVisibility, ActionRequirements } from './PermissionManager.js';

export default {
    async onLoad(grid) {
        this.grid = grid;
        console.log('core.permissions loading...');

        this.manager = new PermissionManager(grid);
        await this.manager.init();

        // Bind API methods
        this.api.can = this.api.can.bind(this);
        this.api.canUser = this.api.canUser.bind(this);
        this.api.getLevel = this.api.getLevel.bind(this);
        this.api.grant = this.api.grant.bind(this);
        this.api.revoke = this.api.revoke.bind(this);
        this.api.canJoinLayer = this.api.canJoinLayer.bind(this);
        this.api.canVisitLayer = this.api.canVisitLayer.bind(this);
        this.api.setLayerPermissions = this.api.setLayerPermissions.bind(this);
        this.api.getLayerPermissions = this.api.getLayerPermissions.bind(this);
        this.api.setLayerMode = this.api.setLayerMode.bind(this);
        this.api.setLayerVisibility = this.api.setLayerVisibility.bind(this);
        this.api.allowUser = this.api.allowUser.bind(this);
        this.api.disallowUser = this.api.disallowUser.bind(this);
        this.api.on = this.api.on.bind(this);
        this.api.off = this.api.off.bind(this);
    },

    // Export constants for use by other modules
    PermissionLevel,
    LayerMode,
    LayerVisibility,
    ActionRequirements,

    api: {
        // Check if current user can perform action
        can(action, options = {}) {
            return this.manager.can(action, options);
        },

        // Check if specific user can perform action
        canUser(publicKey, action, options = {}) {
            return this.manager.canUser(publicKey, action, options);
        },

        // Get permission level for user in layer
        getLevel(publicKey, layerId) {
            return this.manager.getLevel(publicKey, layerId);
        },

        // Grant permission to user
        grant(publicKey, level, layerId) {
            return this.manager.grant(publicKey, level, layerId);
        },

        // Revoke permission from user
        revoke(publicKey, layerId) {
            return this.manager.revoke(publicKey, layerId);
        },

        // Check if user can join layer
        canJoinLayer(publicKey, layerId) {
            return this.manager.canJoinLayer(publicKey, layerId);
        },

        // Check if current user can visit another user's layer
        canVisitLayer(ownerPublicKey, layerId = 0) {
            return this.manager.canVisitLayer(ownerPublicKey, layerId);
        },

        // Set permissions for a layer
        setLayerPermissions(layerId, permissions) {
            return this.manager.setLayerPermissions(layerId, permissions);
        },

        // Get permissions for a layer
        getLayerPermissions(layerId) {
            return this.manager.getLayerPermissions(layerId);
        },

        // Set layer access mode
        setLayerMode(layerId, mode) {
            return this.manager.setLayerMode(layerId, mode);
        },

        // Set layer visibility (for Plaza visiting)
        setLayerVisibility(layerId, visibility) {
            return this.manager.setLayerVisibility(layerId, visibility);
        },

        // Add user to whitelist
        allowUser(publicKey, layerId) {
            return this.manager.allowUser(publicKey, layerId);
        },

        // Remove user from whitelist
        disallowUser(publicKey, layerId) {
            return this.manager.disallowUser(publicKey, layerId);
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
