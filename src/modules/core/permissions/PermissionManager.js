// Permission levels
export const PermissionLevel = {
    NONE: 0,
    VIEWER: 1,      // Can view only
    EDITOR: 2,      // Can spawn/modify entities
    ADMIN: 3,       // Can modify space, kick users
    OWNER: 4        // Full control
};

// Layer access modes
export const LayerMode = {
    OPEN: 'open',           // Anyone can join
    WHITELIST: 'whitelist', // Only allowed users
    CLOSED: 'closed'        // Only owner
};

// Layer visibility modes (for visiting from Plaza)
export const LayerVisibility = {
    PUBLIC: 'public',     // Anyone can visit
    FRIENDS: 'friends',   // Only contacts/friends
    PRIVATE: 'private'    // Only owner (default)
};

// Permission actions and their required levels
export const ActionRequirements = {
    // Entity actions
    'entity:view': PermissionLevel.VIEWER,
    'entity:spawn': PermissionLevel.EDITOR,
    'entity:modify': PermissionLevel.EDITOR,
    'entity:modify:own': PermissionLevel.VIEWER,
    'entity:delete': PermissionLevel.EDITOR,
    'entity:delete:own': PermissionLevel.VIEWER,

    // Space actions
    'space:view': PermissionLevel.VIEWER,
    'space:modify': PermissionLevel.ADMIN,
    'space:invite': PermissionLevel.ADMIN,
    'space:kick': PermissionLevel.ADMIN,

    // Layer actions
    'layer:create': PermissionLevel.OWNER,
    'layer:delete': PermissionLevel.OWNER,
    'layer:permissions': PermissionLevel.OWNER,
    'layer:join': PermissionLevel.VIEWER,

    // Presence actions
    'presence:broadcast': PermissionLevel.VIEWER,
    'presence:view': PermissionLevel.VIEWER
};

export class PermissionManager {
    constructor(grid) {
        this.grid = grid;
        this.layerPermissions = new Map(); // layerId -> { mode, allowed, capabilities, users }
        this.eventListeners = new Map();
    }

    async init() {
        console.log('[Permissions] Initialized');
    }

    // Set permissions for a layer
    setLayerPermissions(layerId, permissions) {
        const existing = this.layerPermissions.get(layerId) || {};
        this.layerPermissions.set(layerId, {
            ...existing,
            ...permissions
        });
        this._emit('permissions-changed', { layerId, permissions: this.layerPermissions.get(layerId) });
    }

    // Get permissions for a layer
    getLayerPermissions(layerId) {
        return this.layerPermissions.get(layerId) || this._getDefaultLayerPermissions();
    }

    _getDefaultLayerPermissions() {
        return {
            mode: LayerMode.WHITELIST,
            allowed: [],
            capabilities: {
                canView: true,
                canSpawn: false,
                canModify: 'own',   // 'none' | 'own' | 'all'
                canDelete: 'own'
            },
            users: {} // publicKey -> PermissionLevel
        };
    }

    // Check if a user can join a layer
    canJoinLayer(publicKey, layerId) {
        const perms = this.getLayerPermissions(layerId);
        const owner = this._getLayerOwner(layerId);

        // Owner can always join
        if (publicKey === owner) {
            return true;
        }

        switch (perms.mode) {
            case LayerMode.OPEN:
                return true;
            case LayerMode.CLOSED:
                return publicKey === owner;
            case LayerMode.WHITELIST:
                return perms.allowed?.includes(publicKey) || false;
            default:
                return false;
        }
    }

    // Check if a user can visit another user's layer from the Plaza
    canVisitLayer(ownerPublicKey, layerId = 0) {
        const users = this.grid.modules.get('core.users');
        const currentUser = users?.api?.getCurrentUser?.();
        const visitorPublicKey = currentUser?.publicKey;

        if (!visitorPublicKey) {
            return false;
        }

        // Owner can always visit their own layers
        if (visitorPublicKey === ownerPublicKey) {
            return true;
        }

        // Get layer permissions
        const perms = this.getLayerPermissions(layerId);
        const visibility = perms.visibility || LayerVisibility.PRIVATE;

        switch (visibility) {
            case LayerVisibility.PUBLIC:
                return true;

            case LayerVisibility.FRIENDS:
                // TODO: Check if visitor is in owner's friends list
                // For now, check if they're on the whitelist
                return perms.allowed?.includes(visitorPublicKey) || false;

            case LayerVisibility.PRIVATE:
            default:
                return false;
        }
    }

    // Get a user's permission level for a layer
    getLevel(publicKey, layerId) {
        const perms = this.getLayerPermissions(layerId);
        const owner = this._getLayerOwner(layerId);

        // Owner always has OWNER level
        if (publicKey === owner) {
            return PermissionLevel.OWNER;
        }

        // Check explicit user permissions
        if (perms.users && perms.users[publicKey] !== undefined) {
            return perms.users[publicKey];
        }

        // Check if user can join at all
        if (!this.canJoinLayer(publicKey, layerId)) {
            return PermissionLevel.NONE;
        }

        // Default level for allowed users
        return PermissionLevel.VIEWER;
    }

    // Check if current user can perform an action
    can(action, options = {}) {
        const { layerId, targetOwnerId } = options;
        const users = this.grid.modules.get('core.users');
        const currentUser = users?.api?.getCurrentUser?.();
        const publicKey = currentUser?.publicKey;

        if (!publicKey) {
            return false;
        }

        return this.canUser(publicKey, action, { layerId, targetOwnerId });
    }

    // Check if a specific user can perform an action
    canUser(publicKey, action, options = {}) {
        const { layerId, targetOwnerId } = options;
        const level = this.getLevel(publicKey, layerId);

        // Check "own" variants for entity operations
        if (action === 'entity:modify' && targetOwnerId) {
            if (targetOwnerId === publicKey && level >= ActionRequirements['entity:modify:own']) {
                return true;
            }
        }

        if (action === 'entity:delete' && targetOwnerId) {
            if (targetOwnerId === publicKey && level >= ActionRequirements['entity:delete:own']) {
                return true;
            }
        }

        // Check standard requirements
        const required = ActionRequirements[action];
        if (required === undefined) {
            console.warn(`[Permissions] Unknown action: ${action}`);
            return false;
        }

        return level >= required;
    }

    // Grant permission to a user
    grant(publicKey, level, layerId) {
        if (!this.can('layer:permissions', { layerId })) {
            console.warn('[Permissions] Not authorized to grant permissions');
            return false;
        }

        const perms = this.getLayerPermissions(layerId);
        if (!perms.users) {
            perms.users = {};
        }
        perms.users[publicKey] = level;

        // Also add to allowed list if whitelist mode
        if (perms.mode === LayerMode.WHITELIST && !perms.allowed.includes(publicKey)) {
            perms.allowed.push(publicKey);
        }

        this.setLayerPermissions(layerId, perms);
        this._emit('permission-granted', { publicKey, level, layerId });
        return true;
    }

    // Revoke permission from a user
    revoke(publicKey, layerId) {
        if (!this.can('layer:permissions', { layerId })) {
            console.warn('[Permissions] Not authorized to revoke permissions');
            return false;
        }

        const perms = this.getLayerPermissions(layerId);

        // Remove from users
        if (perms.users) {
            delete perms.users[publicKey];
        }

        // Remove from allowed list
        if (perms.allowed) {
            perms.allowed = perms.allowed.filter(k => k !== publicKey);
        }

        this.setLayerPermissions(layerId, perms);
        this._emit('permission-revoked', { publicKey, layerId });
        return true;
    }

    // Set layer access mode
    setLayerMode(layerId, mode) {
        if (!this.can('layer:permissions', { layerId })) {
            console.warn('[Permissions] Not authorized to change layer mode');
            return false;
        }

        const perms = this.getLayerPermissions(layerId);
        perms.mode = mode;
        this.setLayerPermissions(layerId, perms);
        return true;
    }

    // Set layer visibility (for visiting from Plaza)
    setLayerVisibility(layerId, visibility) {
        if (!this.can('layer:permissions', { layerId })) {
            console.warn('[Permissions] Not authorized to change layer visibility');
            return false;
        }

        const perms = this.getLayerPermissions(layerId);
        perms.visibility = visibility;
        this.setLayerPermissions(layerId, perms);
        this._emit('visibility-changed', { layerId, visibility });
        return true;
    }

    // Add user to whitelist
    allowUser(publicKey, layerId) {
        if (!this.can('space:invite', { layerId })) {
            console.warn('[Permissions] Not authorized to invite users');
            return false;
        }

        const perms = this.getLayerPermissions(layerId);
        if (!perms.allowed) {
            perms.allowed = [];
        }
        if (!perms.allowed.includes(publicKey)) {
            perms.allowed.push(publicKey);
            this.setLayerPermissions(layerId, perms);
            this._emit('user-allowed', { publicKey, layerId });
        }
        return true;
    }

    // Remove user from whitelist
    disallowUser(publicKey, layerId) {
        if (!this.can('space:kick', { layerId })) {
            console.warn('[Permissions] Not authorized to kick users');
            return false;
        }

        const perms = this.getLayerPermissions(layerId);
        if (perms.allowed) {
            perms.allowed = perms.allowed.filter(k => k !== publicKey);
            this.setLayerPermissions(layerId, perms);
            this._emit('user-disallowed', { publicKey, layerId });
        }
        return true;
    }

    // Get layer owner (from spaces module)
    _getLayerOwner(layerId) {
        const spaces = this.grid.modules.get('core.spaces');
        if (spaces?.api?.getLayerInfo) {
            const info = spaces.api.getLayerInfo(layerId);
            return info?.owner || null;
        }
        // Fallback to current user as owner
        const users = this.grid.modules.get('core.users');
        return users?.api?.getPublicKey?.() || null;
    }

    // Event system
    _emit(event, data) {
        const listeners = this.eventListeners.get(event);
        if (listeners) {
            listeners.forEach(cb => {
                try {
                    cb(data);
                } catch (e) {
                    console.error(`[Permissions] Error in ${event} listener:`, e);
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
}
