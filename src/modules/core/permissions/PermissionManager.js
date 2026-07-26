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

// Per-object mutation policy. This deliberately governs authoring actions
// only; it is not a confidentiality or file-download boundary.
export const ObjectMutationMode = {
    INHERIT: 'inherit',
    OWNER: 'owner',
    LAYER_EDITORS: 'layer-editors',
    SPECIFIC: 'specific'
};

const OBJECT_MUTATION_MODES = new Set(Object.values(ObjectMutationMode));

export function normalizeObjectMutationAccess(raw) {
    const mode = OBJECT_MUTATION_MODES.has(raw?.mode)
        ? raw.mode
        : ObjectMutationMode.INHERIT;
    const users = [];
    if (mode === ObjectMutationMode.SPECIFIC && Array.isArray(raw?.users)) {
        for (const publicKey of raw.users) {
            if (typeof publicKey !== 'string'
                || !publicKey
                || publicKey.length > 4096
                || publicKey.trim() !== publicKey
                || /\s/.test(publicKey)
                || users.includes(publicKey)) {
                continue;
            }
            users.push(publicKey);
            if (users.length >= 64) break;
        }
    }
    return { mode, users };
}

// Permission actions and their required levels
export const ActionRequirements = {
    // Entity actions
    'entity:view': PermissionLevel.VIEWER,
    // Runtime-only media transport (play, pause, seek) is safe for anyone who
    // can view the layer. It does not grant authored entity mutation.
    'entity:media-control': PermissionLevel.VIEWER,
    'entity:spawn': PermissionLevel.EDITOR,
    'entity:modify': PermissionLevel.EDITOR,
    'entity:modify:own': PermissionLevel.VIEWER,
    'entity:delete': PermissionLevel.EDITOR,
    'entity:delete:own': PermissionLevel.VIEWER,
    'entity:duplicate': PermissionLevel.EDITOR,
    'entity:permissions': PermissionLevel.VIEWER,

    // Space actions
    'space:view': PermissionLevel.VIEWER,
    'space:modify': PermissionLevel.ADMIN,
    'space:invite': PermissionLevel.ADMIN,
    'space:kick': PermissionLevel.ADMIN,
    'space:restore': PermissionLevel.OWNER,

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
        await this._loadPermissions();
        this.grid.modules.on?.('friends:changed', ({ publicKey } = {}) => {
            for (const [layerId, permissions] of this.layerPermissions) {
                if (permissions?.visibility === LayerVisibility.FRIENDS) {
                    this._revalidateVisitors(layerId, publicKey || null);
                }
            }
        });
        console.log('[Permissions] Initialized');
    }

    async _loadPermissions() {
        const storage = this.grid.modules.get('core.storage');
        if (!storage?.api?.readFile) return;

        try {
            const data = await storage.api.readFile('permissions.json');
            if (data && data.layerPermissions) {
                // Convert plain object back to Map with numeric layer IDs.
                this.layerPermissions = new Map(
                    Object.entries(data.layerPermissions).map(([layerId, perms]) => [Number(layerId), perms])
                );
                console.log('[Permissions] Loaded permissions from disk');
            }
        } catch (e) {
            // File doesn't exist yet, that's fine
            console.log('[Permissions] No saved permissions found');
        }
    }

    async _savePermissions() {
        const storage = this.grid.modules.get('core.storage');
        if (!storage?.api?.saveFile) return;

        try {
            // Convert Map to plain object for JSON serialization
            const data = {
                layerPermissions: Object.fromEntries(this.layerPermissions)
            };
            await storage.api.saveFile('permissions.json', data);
            console.log('[Permissions] Saved permissions to disk');
        } catch (e) {
            console.error('[Permissions] Failed to save permissions:', e);
        }
    }

    // Set permissions for a layer
    setLayerPermissions(layerId, permissions) {
        const existing = this.layerPermissions.get(layerId) || {};
        this.layerPermissions.set(layerId, {
            ...existing,
            ...permissions
        });
        const next = this.layerPermissions.get(layerId);
        this._emit('permissions-changed', { layerId, permissions: next });
        this._savePermissions();
        this._revalidateVisitors(layerId);
        return true;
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

        return this.canUserVisitLayer(visitorPublicKey, layerId);
    }

    // Check if a specific user can visit one of OUR layers.
    // This is the authoritative owner-side check for incoming visit requests.
    canUserVisitLayer(visitorPublicKey, layerId = 0) {
        if (!visitorPublicKey) {
            return false;
        }

        // Owner can always visit their own layers
        const owner = this._getLayerOwner(layerId);
        if (visitorPublicKey === owner) {
            return true;
        }

        const perms = this.getLayerPermissions(layerId);

        // An explicit per-user entry is authoritative: a grant admits the user,
        // and a revoke (level 0) locks them out even if the layer is public.
        if (perms.users && perms.users[visitorPublicKey] !== undefined) {
            const level = perms.users[visitorPublicKey];
            console.log(`[Permissions] User has explicit permission level ${level} for layer ${layerId}`);
            return level > PermissionLevel.NONE;
        }

        // Check if user is on the allowed whitelist
        if (perms.allowed?.includes(visitorPublicKey)) {
            console.log(`[Permissions] User is on allowed list for layer ${layerId}`);
            return true;
        }

        // Fall back to visibility-based checks
        const visibility = perms.visibility || LayerVisibility.PRIVATE;

        switch (visibility) {
            case LayerVisibility.PUBLIC:
                return true;

            case LayerVisibility.FRIENDS:
                return this.grid.modules.get('core.users')?.api?.isFriend?.(visitorPublicKey) === true;

            case LayerVisibility.PRIVATE:
            default:
                console.log(`[Permissions] Layer ${layerId} is private and user has no explicit permissions`);
                return false;
        }
    }

    // Get a user's permission level for a layer
    getLevel(publicKey, layerId) {
        const perms = this.getLayerPermissions(layerId);
        const owner = this._getLayerOwner(layerId);

        console.log(`[Permissions] getLevel(${publicKey?.slice(0, 8)}, ${layerId}): owner=${owner?.slice(0, 8)}`);

        // Owner always has OWNER level
        if (publicKey === owner) {
            console.log(`[Permissions] User is owner, returning OWNER level (4)`);
            return PermissionLevel.OWNER;
        }

        // Check explicit user permissions
        if (perms.users && perms.users[publicKey] !== undefined) {
            console.log(`[Permissions] Found explicit permission: ${perms.users[publicKey]}`);
            return perms.users[publicKey];
        }

        // Default level for allowed users
        if (this.canJoinLayer(publicKey, layerId)) {
            console.log(`[Permissions] User can join, returning VIEWER level`);
            return PermissionLevel.VIEWER;
        }

        // Visit access (e.g. public visibility) still grants view-level rights,
        // so visitors on public layers can see and move their own entities.
        if (this.canUserVisitLayer(publicKey, layerId)) {
            console.log(`[Permissions] User can visit layer, returning VIEWER level`);
            return PermissionLevel.VIEWER;
        }

        console.log(`[Permissions] User cannot join layer, returning NONE`);
        return PermissionLevel.NONE;
    }

    // Check if current user can perform an action
    can(action, options = {}) {
        const users = this.grid.modules.get('core.users');
        const currentUser = users?.api?.getCurrentUser?.();
        const publicKey = currentUser?.publicKey;

        if (!publicKey) {
            return false;
        }

        return this.canUser(publicKey, action, options);
    }

    // Check if a specific user can perform an action
    canUser(publicKey, action, options = {}) {
        const { layerId, targetOwnerId, targetAccess, levelOverride } = options;
        const level = Number.isInteger(levelOverride)
            ? levelOverride
            : this.getLevel(publicKey, layerId);

        const isObjectOwner = !!targetOwnerId && targetOwnerId === publicKey;
        const isLayerOwner = level >= PermissionLevel.OWNER;

        // Object owners manage their own mutation policy; the layer owner
        // retains moderation authority. Editors named by the policy cannot
        // rewrite it to elevate themselves or others.
        if (action === 'entity:permissions') {
            return isLayerOwner || (isObjectOwner && level >= PermissionLevel.VIEWER);
        }

        const objectAction = action === 'entity:modify'
            || action === 'entity:delete'
            || action === 'entity:duplicate';
        if (objectAction && (targetOwnerId || targetAccess != null)) {
            const access = normalizeObjectMutationAccess(targetAccess);
            if (level < PermissionLevel.VIEWER) return false;

            if (access.mode !== ObjectMutationMode.INHERIT) {
                let policyAllows = isLayerOwner || isObjectOwner;
                if (access.mode === ObjectMutationMode.LAYER_EDITORS) {
                    policyAllows ||= level >= PermissionLevel.EDITOR;
                } else if (access.mode === ObjectMutationMode.SPECIFIC) {
                    policyAllows ||= access.users.includes(publicKey);
                }
                if (!policyAllows) return false;

                // A duplicate creates a new object, so it still needs the
                // layer-level spawn/editor capability even when the source
                // object names a Viewer as a collaborator.
                if (action === 'entity:duplicate') {
                    return level >= ActionRequirements['entity:duplicate'];
                }

                // Owner/specific mutation rules intentionally let a Viewer
                // edit or delete this object without widening layer access.
                return true;
            }
        }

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
        console.log(`[Permissions] grant() called: publicKey=${publicKey?.slice(0, 8)}, level=${level}, layerId=${layerId}`);

        if (!this._isValidPublicKey(publicKey)
            || !Number.isInteger(level)
            || level < PermissionLevel.VIEWER
            || level > PermissionLevel.ADMIN) {
            console.warn('[Permissions] Refusing invalid grant');
            return false;
        }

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
        if (!perms.allowed) perms.allowed = [];
        if (perms.mode === LayerMode.WHITELIST && !perms.allowed.includes(publicKey)) {
            perms.allowed.push(publicKey);
        }

        this.setLayerPermissions(layerId, perms);
        console.log(`[Permissions] Successfully granted level ${level} to user on layer ${layerId}`);
        this._emit('permission-granted', { publicKey, level, layerId });
        return true;
    }

    // Revoke permission from a user
    revoke(publicKey, layerId) {
        console.log(`[Permissions] revoke() called: publicKey=${publicKey?.slice(0, 8)}, layerId=${layerId}`);

        if (!this._isValidPublicKey(publicKey)) return false;

        if (!this.can('layer:permissions', { layerId })) {
            console.warn('[Permissions] Not authorized to revoke permissions');
            return false;
        }

        const perms = this.getLayerPermissions(layerId);

        // Keep an explicit NONE entry (rather than deleting) so the revoke
        // overrides layer-wide access like public visibility or open mode.
        if (!perms.users) {
            perms.users = {};
        }
        perms.users[publicKey] = PermissionLevel.NONE;

        // Remove from allowed list
        if (perms.allowed) {
            perms.allowed = perms.allowed.filter(k => k !== publicKey);
        }

        this.setLayerPermissions(layerId, perms);
        console.log(`[Permissions] Successfully revoked permissions for user on layer ${layerId}`);
        this._emit('permission-revoked', { publicKey, layerId });
        return true;
    }

    // Remove an explicit grant/deny so the layer visibility policy applies.
    clearUserPermission(publicKey, layerId) {
        if (!this._isValidPublicKey(publicKey)
            || !this.can('layer:permissions', { layerId })) {
            return false;
        }

        const perms = this.getLayerPermissions(layerId);
        if (perms.users) delete perms.users[publicKey];
        if (perms.allowed) perms.allowed = perms.allowed.filter(key => key !== publicKey);
        this.setLayerPermissions(layerId, perms);
        this._emit('permission-cleared', { publicKey, layerId });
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
        if (!Object.values(LayerVisibility).includes(visibility)) {
            console.warn(`[Permissions] Invalid layer visibility: ${visibility}`);
            return false;
        }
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
        console.log(`[Permissions] allowUser() called: publicKey=${publicKey?.slice(0, 8)}, layerId=${layerId}`);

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
            console.log(`[Permissions] Successfully added user to allowed list on layer ${layerId}`);
            this._emit('user-allowed', { publicKey, layerId });
        } else {
            console.log(`[Permissions] User already in allowed list on layer ${layerId}`);
        }
        return true;
    }

    // Remove user from whitelist
    disallowUser(publicKey, layerId) {
        console.log(`[Permissions] disallowUser() called: publicKey=${publicKey?.slice(0, 8)}, layerId=${layerId}`);

        if (!this.can('space:kick', { layerId })) {
            console.warn('[Permissions] Not authorized to kick users');
            return false;
        }

        const perms = this.getLayerPermissions(layerId);
        if (perms.allowed) {
            perms.allowed = perms.allowed.filter(k => k !== publicKey);
            this.setLayerPermissions(layerId, perms);
            console.log(`[Permissions] Successfully removed user from allowed list on layer ${layerId}`);
            this._emit('user-disallowed', { publicKey, layerId });
        }
        return true;
    }

    // Get layer owner (from spaces module)
    _getLayerOwner(layerId) {
        const spaces = this.grid.modules.get('core.spaces');
        const users = this.grid.modules.get('core.users');
        const currentUserKey = users?.api?.getCurrentUser?.()?.publicKey;

        if (spaces?.api?.getLayerInfo) {
            const info = spaces.api.getLayerInfo(layerId);
            console.log(`[Permissions] getLayerInfo(${layerId}):`, info);

            // If layer has an owner, return it
            if (info?.owner) {
                return info.owner;
            }

            // If layer exists but has no owner, assume current user owns it
            // If layer doesn't exist at all (null/undefined), also assume current user owns it
            console.log(`[Permissions] Layer ${layerId} has no explicit owner, defaulting to current user`);
            return currentUserKey || null;
        }

        // Fallback to current user as owner
        return currentUserKey || null;
    }

    _isValidPublicKey(publicKey) {
        return typeof publicKey === 'string'
            && publicKey.length > 0
            && publicKey.length <= 4096
            && publicKey.trim() === publicKey
            && !/\s/.test(publicKey);
    }

    _revalidateVisitors(layerId, publicKey = null) {
        this.grid.modules.get('core.spaces')?.api?.revalidateVisitors?.(layerId, publicKey);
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
