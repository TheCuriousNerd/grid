import { PermissionManager, PermissionLevel, LayerMode, LayerVisibility, ActionRequirements } from './PermissionManager.js';

export default {
    async onLoad(grid) {
        this.grid = grid;
        console.log('core.permissions loading...');

        this.manager = new PermissionManager(grid);
        await this.manager.init();

        // Store remote permissions (permissions granted to us by others)
        this.remotePermissions = new Map(); // ownerPublicKey -> { layerId: level }
        await this._loadRemotePermissions();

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
        this.api.canUserVisitLayer = this.api.canUserVisitLayer.bind(this);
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

    // Remote grants must survive reloads, otherwise a visitor loses access
    // (locally) every time they restart even though the owner still allows them.
    async _loadRemotePermissions() {
        const storage = this.grid.modules.get('core.storage');
        if (!storage?.api?.readFile) return;

        try {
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

        // Listen for permission updates. The handler is kept so onUnload
        // can unhook it from the network module's emitter.
        this._onPermissionUpdate = (data) => {
            const { ownerPublicKey, layerId, level } = data;
            if (!ownerPublicKey) return;
            console.log(`[Permissions] Received permission update from ${ownerPublicKey?.slice(0, 8)}: layer ${layerId}, level ${level}`);

            // Only trust grants that come from the owner themselves.
            // Resolve live: this handler is carried across core.network
            // reloads, so the closure's `network` may be a dead instance.
            const net = this.grid.modules.get('core.network');
            const senderPublicKey = net?.api?.getPeerById?.(data.fromPeerId)?.publicKey;
            if (senderPublicKey && senderPublicKey !== ownerPublicKey) {
                console.warn(`[Permissions] Ignoring permission update: sender ${senderPublicKey.slice(0, 8)} is not the owner`);
                return;
            }

            // Store remote permission
            if (!this.remotePermissions.has(ownerPublicKey)) {
                this.remotePermissions.set(ownerPublicKey, {});
            }
            const ownerPerms = this.remotePermissions.get(ownerPublicKey);
            ownerPerms[layerId] = level;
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

    onUnload(grid) {
        // Local and remote permissions are persisted to storage, so a
        // reload re-initializes from disk; only the network hook needs
        // manual cleanup.
        const network = this.grid.modules.get('core.network');
        if (network?.api?.off && this._onPermissionUpdate) {
            network.api.off('permission-update', this._onPermissionUpdate);
            this._onPermissionUpdate = null;
        }
        this.manager = null;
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
                const level = this.remotePermissions.get(ownerPublicKey)?.[layerId];
                return level ?? 0;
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
