import {
    PermissionManager,
    PermissionLevel,
    LayerMode,
    LayerVisibility,
    ObjectMutationMode,
    ActionRequirements
} from './PermissionManager.js';

export default {
    async onLoad(grid, ctx) {
        this.grid = grid;
        console.log('core.permissions loading...');

        this.manager = new PermissionManager(grid);
        await this.manager.init();

        // Store remote permissions (permissions granted to us by others)
        this.remotePermissions = new Map(); // ownerPublicKey -> { layerId: level }
        await this._loadRemotePermissions();
        this.remoteSessionPermissions = ctx?.previousState?.remoteSessionPermissions
            ? new Map(ctx.previousState.remoteSessionPermissions)
            : new Map();

        this.manager.on('permissions-changed', (change) => {
            this.grid.modules.emit('permissions:changed', change);
        });

        // Listen for permission grants/revokes and send to affected users
        this.manager.on('permission-granted', ({ publicKey, level, layerId }) => {
            console.log(`[Permissions] Broadcasting permission grant to ${publicKey.slice(0, 8)}`);
            this._sendPermissionUpdate(publicKey, layerId, level);
        });

        this.manager.on('permission-revoked', ({ publicKey, layerId }) => {
            console.log(`[Permissions] Broadcasting permission revoke to ${publicKey.slice(0, 8)}`);
            this._sendPermissionUpdate(publicKey, layerId, 0); // 0 = NONE
        });

        this.manager.on('permission-cleared', ({ publicKey, layerId }) => {
            console.log(`[Permissions] Broadcasting permission clear to ${publicKey.slice(0, 8)}`);
            const level = this.manager.getLevel(publicKey, layerId);
            this._sendPermissionUpdate(publicKey, layerId, level, { clear: true });
        });

        // Listen for permission updates from network
        this._setupNetworkListeners();

        // Bind API methods
        this.api.can = this.api.can.bind(this);
        this.api.canUser = this.api.canUser.bind(this);
        this.api.canUserVisitLayer = this.api.canUserVisitLayer.bind(this);
        this.api.getLevel = this.api.getLevel.bind(this);
        this.api.grant = this.api.grant.bind(this);
        this.api.revoke = this.api.revoke.bind(this);
        this.api.clearUserPermission = this.api.clearUserPermission.bind(this);
        this.api.canJoinLayer = this.api.canJoinLayer.bind(this);
        this.api.canVisitLayer = this.api.canVisitLayer.bind(this);
        this.api.setLayerPermissions = this.api.setLayerPermissions.bind(this);
        this.api.getLayerPermissions = this.api.getLayerPermissions.bind(this);
        this.api.setLayerMode = this.api.setLayerMode.bind(this);
        this.api.setLayerVisibility = this.api.setLayerVisibility.bind(this);
        this.api.recordRemoteAccess = this.api.recordRemoteAccess.bind(this);
        this.api.clearRemoteAccess = this.api.clearRemoteAccess.bind(this);
        this.api.allowUser = this.api.allowUser.bind(this);
        this.api.disallowUser = this.api.disallowUser.bind(this);
        this.api.on = this.api.on.bind(this);
        this.api.off = this.api.off.bind(this);
    },

    // Remote grants must survive reloads, otherwise a visitor loses access
    // (locally) every time they restart even though the owner still allows them.
    async _loadRemotePermissions() {
        const storage = this.grid.modules.get('core.storage');
        if (!storage?.api?.readFile) return;

        try {
            // This file is optional for a fresh profile. Check the logical
            // profile-scoped listing first so its normal absence does not
            // produce a noisy 404 in StorageManager or the browser console.
            if (storage.api.listFiles) {
                const files = await storage.api.listFiles();
                if (Array.isArray(files) && !files.includes('remote_permissions.json')) {
                    console.log('[Permissions] No saved remote permissions found');
                    return;
                }
            }
            const data = await storage.api.readFile('remote_permissions.json');
            if (data?.owners && typeof data.owners === 'object') {
                this.remotePermissions = new Map(Object.entries(data.owners));
                console.log(`[Permissions] Loaded remote permissions for ${this.remotePermissions.size} owner(s)`);
            }
        } catch (e) {
            console.log('[Permissions] No saved remote permissions found');
        }
    },

    async _saveRemotePermissions() {
        const storage = this.grid.modules.get('core.storage');
        if (!storage?.api?.saveFile) return;

        try {
            await storage.api.saveFile('remote_permissions.json', {
                owners: Object.fromEntries(this.remotePermissions)
            });
        } catch (e) {
            console.error('[Permissions] Failed to save remote permissions:', e);
        }
    },

    _sendPermissionUpdate(targetPublicKey, layerId, level, { clear = false } = {}) {
        const network = this.grid.modules.get('core.network');
        const users = this.grid.modules.get('core.users');
        const currentUser = users?.api?.getCurrentUser?.();

        if (!network || !currentUser) return;

        network.api.sendToPublicKey?.(targetPublicKey, {
            type: 'permission-update',
            ownerPublicKey: currentUser.publicKey,
            layerId,
            level,
            clear
        });
    },

    _setupNetworkListeners() {
        const network = this.grid.modules.get('core.network');
        if (!network) {
            console.warn('[Permissions] Network module not available for permission syncing');
            return;
        }

        // Listen for permission updates. The handler is kept so onUnload
        // can unhook it from the network module's emitter.
        this._onPermissionUpdate = (data) => {
            const { ownerPublicKey, layerId, level, clear = false } = data;
            if (!ownerPublicKey) return;
            console.log(`[Permissions] Received permission update from ${ownerPublicKey?.slice(0, 8)}: layer ${layerId}, level ${level}`);

            // Only trust grants that come from the owner themselves.
            // Resolve live: this handler is carried across core.network
            // reloads, so the closure's `network` may be a dead instance.
            const net = this.grid.modules.get('core.network');
            const senderPublicKey = net?.api?.getPeerById?.(data.fromPeerId)?.publicKey;
            if (!senderPublicKey || senderPublicKey !== ownerPublicKey) {
                console.warn('[Permissions] Ignoring permission update from an unauthenticated owner');
                return;
            }

            // Store explicit grants/revokes durably. A clear removes the
            // explicit override while retaining the owner's current effective
            // level as signed-in-session authority.
            if (!this.remotePermissions.has(ownerPublicKey)) {
                this.remotePermissions.set(ownerPublicKey, {});
            }
            const ownerPerms = this.remotePermissions.get(ownerPublicKey);
            if (clear) {
                delete ownerPerms[layerId];
                if (Object.keys(ownerPerms).length === 0) {
                    this.remotePermissions.delete(ownerPublicKey);
                }
            } else {
                ownerPerms[layerId] = level;
            }
            this._setRemoteSessionAccess(ownerPublicKey, layerId, level);
            this._saveRemotePermissions();
            this.grid.modules.emit('permissions:changed', {
                ownerPublicKey,
                layerId,
                level
            });

            const ui = this.grid.modules.get('core.ui');
            const levelNames = ['revoked', 'Viewer', 'Editor', 'Admin', 'Owner'];
            const levelName = levelNames[level] || 'revoked';
            ui?.api?.showNotification?.(`Permission updated: ${levelName} access to layer ${layerId}`, 3000);

            // If our access was revoked while we're standing in that layer,
            // send us back to the plaza instead of leaving a stale view.
            if (!level || level === PermissionLevel.NONE) {
                const spaces = this.grid.modules.get('core.spaces');
                const context = spaces?.api?.getContext?.();
                if (context?.type === 'visiting'
                    && context.owner === ownerPublicKey
                    && (context.targetLayer ?? 0) === layerId) {
                    ui?.api?.showNotification?.('Your access to this layer was revoked', 3000);
                    spaces.api.returnToPlaza?.().catch((e) => {
                        console.error('[Permissions] Failed to return to plaza after revoke:', e);
                    });
                }
            }
        };
        network.api.on?.('permission-update', this._onPermissionUpdate);
    },

    onUnload(grid, { reloading } = {}) {
        // Local and remote permissions are persisted to storage, so a
        // reload re-initializes from disk; only the network hook needs
        // manual cleanup.
        const network = this.grid.modules.get('core.network');
        if (network?.api?.off && this._onPermissionUpdate) {
            network.api.off('permission-update', this._onPermissionUpdate);
            this._onPermissionUpdate = null;
        }
        this.manager = null;
        if (reloading) {
            return {
                remoteSessionPermissions: new Map(this.remoteSessionPermissions || [])
            };
        }
    },

    // Export constants for use by other modules
    PermissionLevel,
    LayerMode,
    LayerVisibility,
    ObjectMutationMode,
    ActionRequirements,

    api: {
        // Check if current user can perform action
        can(action, options = {}) {
            const publicKey = this.grid.modules.get('core.users')?.api
                ?.getCurrentUser?.()?.publicKey;
            if (!publicKey) return false;
            return this._canUserWithContext(publicKey, action, options);
        },

        // Check if specific user can perform action
        canUser(publicKey, action, options = {}) {
            return this._canUserWithContext(publicKey, action, options);
        },

        // Owner-side check: can this user visit one of OUR layers?
        canUserVisitLayer(publicKey, layerId = 0) {
            return this.manager.canUserVisitLayer(publicKey, layerId);
        },

        // Get permission level for user in layer.
        // Pass options.ownerPublicKey when asking about another user's layer —
        // layer IDs are only meaningful per owner, so without it a remote
        // grant from one owner would leak onto every layer with the same ID.
        getLevel(publicKey, layerId, options = {}) {
            const users = this.grid.modules.get('core.users');
            const currentUser = users?.api?.getCurrentUser?.();
            const ownerPublicKey = options.ownerPublicKey || null;

            if (currentUser && publicKey === currentUser.publicKey
                && ownerPublicKey && ownerPublicKey !== currentUser.publicKey) {
                // Our level on a remote owner's layer comes from grants they sent us.
                const sessionLevel = this.remoteSessionPermissions.get(ownerPublicKey)?.[layerId];
                if (sessionLevel !== undefined) return sessionLevel;
                return this.remotePermissions.get(ownerPublicKey)?.[layerId] ?? 0;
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

        clearUserPermission(publicKey, layerId) {
            return this.manager.clearUserPermission(publicKey, layerId);
        },

        // Check if user can join layer
        canJoinLayer(publicKey, layerId) {
            return this.manager.canJoinLayer(publicKey, layerId);
        },

        // Check if current user can visit another user's layer
        canVisitLayer(ownerPublicKey, layerId = 0) {
            console.log(`[Permissions] canVisitLayer called for owner ${ownerPublicKey?.slice(0, 8)}, layer ${layerId}`);
            console.log(`[Permissions] Remote permissions map:`, this.remotePermissions);

            // A request-bound signed layer response is newer authority than a
            // persisted update that may have been missed while disconnected.
            const sessionLevel = this.remoteSessionPermissions.get(ownerPublicKey)?.[layerId];
            if (sessionLevel !== undefined) return sessionLevel > PermissionLevel.NONE;

            // Otherwise use the last permission update received from the owner.
            if (this.remotePermissions.has(ownerPublicKey)) {
                const ownerPerms = this.remotePermissions.get(ownerPublicKey);
                console.log(`[Permissions] Found remote perms for owner:`, ownerPerms);
                const level = ownerPerms[layerId];
                console.log(`[Permissions] Level for layer ${layerId}: ${level}`);
                if (level !== undefined) {
                    return level > PermissionLevel.NONE;
                }
            }

            const users = this.grid.modules.get('core.users');
            return users?.api?.getCurrentUser?.()?.publicKey === ownerPublicKey;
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

        // Called only after a signed owner response authorizes a visit.
        recordRemoteAccess(ownerPublicKey, layerId, level) {
            if (!ownerPublicKey
                || !Number.isSafeInteger(layerId)
                || !Number.isInteger(level)
                || level < PermissionLevel.VIEWER
                || level > PermissionLevel.ADMIN) {
                return false;
            }
            this._setRemoteSessionAccess(ownerPublicKey, layerId, level);
            this.grid.modules.emit('permissions:changed', { ownerPublicKey, layerId, level });
            return true;
        },

        clearRemoteAccess(ownerPublicKey, layerId) {
            const ownerLevels = this.remoteSessionPermissions.get(ownerPublicKey);
            if (!ownerLevels || ownerLevels[layerId] === undefined) return false;
            delete ownerLevels[layerId];
            if (Object.keys(ownerLevels).length === 0) {
                this.remoteSessionPermissions.delete(ownerPublicKey);
            }
            this.grid.modules.emit('permissions:changed', { ownerPublicKey, layerId, level: 0 });
            return true;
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
    },

    _setRemoteSessionAccess(ownerPublicKey, layerId, level) {
        if (!this.remoteSessionPermissions.has(ownerPublicKey)) {
            this.remoteSessionPermissions.set(ownerPublicKey, {});
        }
        this.remoteSessionPermissions.get(ownerPublicKey)[layerId] = level;
    },

    _canUserWithContext(publicKey, action, options = {}) {
        const spaces = this.grid.modules.get('core.spaces');
        const context = spaces?.api?.getContext?.();
        const activeLayer = spaces?.api?.getActiveLayer?.();
        const currentUserKey = this.grid.modules.get('core.users')?.api
            ?.getCurrentUser?.()?.publicKey;
        const targetsActiveVisit = context?.type === 'visiting'
            && publicKey === currentUserKey
            && (options.layerId === undefined
                || options.layerId === activeLayer
                || options.layerId === context.targetLayer);

        if (targetsActiveVisit) {
            const remoteLayerId = context.targetLayer ?? 0;
            const sessionLevel = this.remoteSessionPermissions.get(context.owner)?.[remoteLayerId];
            const level = sessionLevel !== undefined
                ? sessionLevel
                : this.remotePermissions.get(context.owner)?.[remoteLayerId] ?? 0;
            return this.manager.canUser(publicKey, action, {
                ...options,
                layerId: remoteLayerId,
                levelOverride: level
            });
        }

        return this.manager.canUser(publicKey, action, options);
    }
};
