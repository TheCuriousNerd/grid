import { PermissionManager, PermissionLevel, LayerMode, LayerVisibility, ActionRequirements } from './PermissionManager.js';

export default {
    async onLoad(grid) {
        this.grid = grid;
        console.log('core.permissions loading...');

        this.manager = new PermissionManager(grid);
        await this.manager.init();

        // Store remote permissions (permissions granted to us by others)
        this.remotePermissions = new Map(); // ownerPublicKey -> { layerId: level }

        // Listen for permission grants/revokes and send to affected users
        this.manager.on('permission-granted', ({ publicKey, level, layerId }) => {
            console.log(`[Permissions] Broadcasting permission grant to ${publicKey.slice(0, 8)}`);
            this._sendPermissionUpdate(publicKey, layerId, level);
        });

        this.manager.on('permission-revoked', ({ publicKey, layerId }) => {
            console.log(`[Permissions] Broadcasting permission revoke to ${publicKey.slice(0, 8)}`);
            this._sendPermissionUpdate(publicKey, layerId, 0); // 0 = NONE
        });

        // Listen for permission updates from network
        this._setupNetworkListeners();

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

    _sendPermissionUpdate(targetPublicKey, layerId, level) {
        const network = this.grid.modules.get('core.network');
        const users = this.grid.modules.get('core.users');
        const currentUser = users?.api?.getCurrentUser?.();

        if (!network || !currentUser) return;

        network.api.sendToPublicKey?.(targetPublicKey, {
            type: 'permission-update',
            ownerPublicKey: currentUser.publicKey,
            layerId,
            level
        });
    },

    _setupNetworkListeners() {
        const network = this.grid.modules.get('core.network');
        if (!network) {
            console.warn('[Permissions] Network module not available for permission syncing');
            return;
        }

        // Listen for permission updates
        network.api.on?.('permission-update', (data) => {
            const { ownerPublicKey, layerId, level } = data;
            console.log(`[Permissions] Received permission update from ${ownerPublicKey?.slice(0, 8)}: layer ${layerId}, level ${level}`);

            // Store remote permission
            if (!this.remotePermissions.has(ownerPublicKey)) {
                this.remotePermissions.set(ownerPublicKey, {});
            }
            const ownerPerms = this.remotePermissions.get(ownerPublicKey);
            ownerPerms[layerId] = level;

            console.log(`[Permissions] Updated remote permissions for ${ownerPublicKey?.slice(0, 8)}:`, ownerPerms);
            console.log(`[Permissions] Full remote permissions map:`, this.remotePermissions);

            const ui = this.grid.modules.get('core.ui');
            const levelNames = ['revoked', 'Viewer', 'Editor', 'Admin'];
            const levelName = levelNames[level] || 'revoked';
            ui?.api?.showNotification?.(`Permission updated: ${levelName} access to layer ${layerId}`, 3000);
        });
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
            // When checking our own level on someone else's layer, check remote permissions
            const users = this.grid.modules.get('core.users');
            const currentUser = users?.api?.getCurrentUser?.();

            if (currentUser && publicKey === currentUser.publicKey) {
                // Check if we have remote permissions from any owner for this layer
                for (const [ownerKey, perms] of this.remotePermissions.entries()) {
                    if (perms[layerId] !== undefined) {
                        return perms[layerId];
                    }
                }
            }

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
            console.log(`[Permissions] canVisitLayer called for owner ${ownerPublicKey?.slice(0, 8)}, layer ${layerId}`);
            console.log(`[Permissions] Remote permissions map:`, this.remotePermissions);

            // Check remote permissions first (permissions granted to us by the owner)
            if (this.remotePermissions.has(ownerPublicKey)) {
                const ownerPerms = this.remotePermissions.get(ownerPublicKey);
                console.log(`[Permissions] Found remote perms for owner:`, ownerPerms);
                const level = ownerPerms[layerId];
                console.log(`[Permissions] Level for layer ${layerId}: ${level}`);
                if (level !== undefined && level > 0) {
                    console.log(`[Permissions] Found remote permission: level ${level} for layer ${layerId}`);
                    return true;
                }
                console.log(`[Permissions] Remote permission exists but level is ${level}`);
            } else {
                console.log(`[Permissions] No remote permissions found for owner ${ownerPublicKey?.slice(0, 8)}`);
            }

            // Fall back to local check (may not be accurate for remote layers)
            console.log(`[Permissions] Falling back to local check...`);
            const localResult = this.manager.canVisitLayer(ownerPublicKey, layerId);
            console.log(`[Permissions] Local check result: ${localResult}`);
            return localResult;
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
