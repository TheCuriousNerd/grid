export class UserManager {
    constructor(grid) {
        this.grid = grid;
        this.profile = null;
        this.remoteUsers = new Map(); // userId -> user profile
        this.eventListeners = new Map(); // event -> Set<callback>
    }

    async init() {
        const storage = this.grid.modules.get('core.storage');
        const cryptoModule = this.grid.modules.get('core.crypto');

        // Load existing profile
        if (storage) {
            this.profile = storage.api.get('userProfile');
        }

        // Check if profile matches current crypto identity
        if (cryptoModule) {
            const currentPublicKey = cryptoModule.api.getPublicKey();
            const currentUserId = cryptoModule.api.getUserId();

            if (!this.profile || this.profile.id !== currentUserId) {
                // Create new profile based on crypto identity
                this.profile = this._createDefaultProfile(currentUserId, currentPublicKey, cryptoModule);
                if (storage) {
                    storage.api.set('userProfile', this.profile);
                }
            } else if (!this.profile.publicKey) {
                // Migrate existing profile to include public key
                this.profile.publicKey = currentPublicKey;
                if (storage) {
                    storage.api.set('userProfile', this.profile);
                }
            }
        } else if (!this.profile) {
            // Fallback if crypto module not available (shouldn't happen)
            this.profile = this._createLegacyProfile();
            if (storage) {
                storage.api.set('userProfile', this.profile);
            }
        }
    }

    _createDefaultProfile(userId, publicKey, cryptoModule) {
        const color = cryptoModule.api.generateColorFromKey(publicKey);
        const shortId = userId.slice(0, 8);
        return {
            id: userId,
            publicKey: publicKey,
            name: `User ${shortId}`,
            color: color,
            created: Date.now()
        };
    }

    _createLegacyProfile() {
        // Fallback for when crypto module is not available
        const id = crypto.randomUUID();
        const num = Math.floor(Math.random() * 9000) + 1000;
        return {
            id: id,
            name: `User ${num}`,
            color: '#' + Math.floor(Math.random() * 16777215).toString(16).padStart(6, '0'),
            created: Date.now()
        };
    }

    get() {
        return this.profile;
    }

    getPublicKey() {
        return this.profile?.publicKey || null;
    }

    update(data) {
        this.profile = { ...this.profile, ...data };
        const storage = this.grid.modules.get('core.storage');
        if (storage) {
            storage.api.set('userProfile', this.profile);
        }
        this._emit('profile-updated', this.profile);
        return this.profile;
    }

    // Remote user management
    addRemoteUser(user) {
        if (!user || (!user.id && !user.publicKey)) return;
        const existingEntry = user.publicKey
            ? Array.from(this.remoteUsers.entries()).find(([, existingUser]) => existingUser?.publicKey === user.publicKey)
            : null;
        const targetId = existingEntry?.[0] || user.id || user.publicKey;
        const previous = existingEntry?.[1] || this.remoteUsers.get(targetId) || {};
        const isNew = !this.remoteUsers.has(targetId);

        this.remoteUsers.set(targetId, {
            ...previous,
            ...user,
            id: targetId,
            userId: user.userId || previous.userId || user.id || targetId,
            lastSeen: Date.now()
        });
        if (isNew) {
            this._emit('user-joined', user);
        } else {
            this._emit('user-updated', user);
        }
    }

    removeRemoteUser(userId) {
        const user = this.remoteUsers.get(userId);
        if (user) {
            this.remoteUsers.delete(userId);
            this._emit('user-left', user);
        }
    }

    getRemoteUser(userId) {
        return this.remoteUsers.get(userId) || null;
    }

    getRemoteUsers() {
        return Array.from(this.remoteUsers.values());
    }

    getUserById(userId) {
        if (userId === this.profile?.id) {
            return this.profile;
        }
        return this.remoteUsers.get(userId) || null;
    }

    // Event system
    _emit(event, data) {
        const listeners = this.eventListeners.get(event);
        if (listeners) {
            listeners.forEach(cb => {
                try {
                    cb(data);
                } catch (e) {
                    console.error(`[Users] Error in ${event} listener:`, e);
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
