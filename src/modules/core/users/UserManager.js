// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
export class UserManager {
    // Directory cap. Eviction is oldest-seen-first and never drops a friend,
    // so a long-lived install keeps the people it actually knows.
    static KNOWN_PEER_LIMIT = 250;
    static KNOWN_PEER_WRITE_DELAY = 500;
    static KNOWN_PEER_WRITE_RETRIES = 4;

    constructor(grid) {
        this.grid = grid;
        this.profile = null;
        this.remoteUsers = new Map(); // userId -> user profile
        this.knownPeers = new Map(); // publicKey -> { name, color, lastSeen }
        this.eventListeners = new Map(); // event -> Set<callback>

        // Nothing may be written back before the stored directory has been
        // read, or the first peer we meet would replace every earlier one.
        this._knownPeersLoaded = false;
        this._knownPeersDirty = false;
        this._knownPeersWriting = false;
        this._knownPeersWrite = null;
        this._knownPeersRetries = 0;
        this._destroyed = false;
    }

    async init() {
        const storage = this.grid.modules.get('core.storage');
        const cryptoModule = this.grid.modules.get('core.crypto');

        const unlockedProfile = this.grid.profileManager?.getSession?.()?.profile;
        if (unlockedProfile) this.profile = { ...unlockedProfile };

        // Load existing profile
        if (!this.profile && storage) {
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

        await this._loadKnownPeers();
    }

    destroy() {
        this._destroyed = true;
        if (this._knownPeersWrite) {
            clearTimeout(this._knownPeersWrite);
            this._knownPeersWrite = null;
        }
        // Flush rather than drop: a rename learned in the last half second is
        // exactly the name an offline peer will be listed under next session.
        // Nothing reschedules past here — _destroyed blocks further writes.
        if (this._knownPeersDirty) void this._writeKnownPeers();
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
        if (this.grid.profileManager?.getSession?.()) {
            this.grid.profileManager.updateProfile(data).catch((error) => {
                console.error('[Users] Failed to persist encrypted profile:', error);
            });
        } else if (storage) {
            storage.api.set('userProfile', this.profile);
        }
        this._emit('profile-updated', this.profile);
        return this.profile;
    }

    /** Publish only after the profile vault and index have both been saved. */
    async updatePersisted(data) {
        let profile;
        if (this.grid.profileManager?.getSession?.()) {
            profile = await this.grid.profileManager.updateProfile(data);
            if (!profile) throw new Error('The profile is no longer unlocked.');
        } else {
            profile = { ...this.profile, ...data };
            const storage = this.grid.modules.get('core.storage');
            if (!storage?.api?.set || await storage.api.set('userProfile', profile) === false) {
                throw new Error('Could not save the profile.');
            }
        }
        if (!this._destroyed) {
            this.profile = profile;
            this._emit('profile-updated', profile);
        }
        return profile;
    }

    // --- Known-peer directory ---
    //
    // The remote-user roster is a LIVE view: removeRemoteUser drops a peer the
    // moment it disconnects, and presence snapshots die with the connection.
    // Nothing else survives a restart either — a persisted friend record is
    // only {publicKey, status, added}, with no name in it. So every surface
    // that names a peer who is not connected right now (layer access rules,
    // object access rules, the friends list) had nothing left to print but the
    // raw public key. This directory is the durable answer: the last display
    // name and color we ever saw for a public key.

    async _loadKnownPeers() {
        const storage = this.grid.modules.get('core.storage');
        if (!storage?.api?.readUserSettings) return;
        try {
            // Storage answers a failed read with defaults rather than an
            // error, so ask the question that tells the two apart. Treating a
            // failure as an empty directory and then writing it back would
            // erase every name we have ever learned.
            const { settings, failed } = await storage.api.readUserSettings();
            if (failed) {
                console.warn('[Users] Known peers unavailable; staying read-only this session');
                return;
            }
            for (const record of settings?.knownPeers || []) {
                if (!record?.publicKey) continue;
                this.knownPeers.set(record.publicKey, {
                    publicKey: record.publicKey,
                    name: record.name || '',
                    color: record.color || null,
                    lastSeen: record.lastSeen || 0
                });
            }
            this._knownPeersLoaded = true;
        } catch (e) {
            console.error('[Users] Failed to load known peers:', e);
        }
    }

    // Records what we currently know about a peer. Safe to call on every
    // presence tick: a write is only queued when the stored identity actually
    // changes, because user settings are a serialized file write.
    rememberPeer(record = {}) {
        const publicKey = record.publicKey;
        if (!publicKey || publicKey === this.profile?.publicKey) return null;

        const name = typeof record.name === 'string' ? record.name.trim() : '';
        const known = this.knownPeers.get(publicKey);
        const next = {
            publicKey,
            name: name || known?.name || '',
            color: record.color || known?.color || null,
            lastSeen: Date.now()
        };
        this.knownPeers.set(publicKey, next);

        if (!known || known.name !== next.name || known.color !== next.color) {
            this._persistKnownPeers();
        }
        return next;
    }

    getKnownPeer(publicKey) {
        return (publicKey && this.knownPeers.get(publicKey)) || null;
    }

    getKnownPeers() {
        return Array.from(this.knownPeers.values());
    }

    forgetPeer(publicKey) {
        if (!publicKey || !this.knownPeers.delete(publicKey)) return false;
        this._persistKnownPeers();
        return true;
    }

    _pruneKnownPeers() {
        if (this.knownPeers.size <= UserManager.KNOWN_PEER_LIMIT) return;
        const users = this.grid.modules.get('core.users');
        const evictable = Array.from(this.knownPeers.values())
            .filter((record) => !users?.api?.isFriend?.(record.publicKey))
            .sort((left, right) => (left.lastSeen || 0) - (right.lastSeen || 0));
        let excess = this.knownPeers.size - UserManager.KNOWN_PEER_LIMIT;
        for (const record of evictable) {
            if (excess <= 0) break;
            this.knownPeers.delete(record.publicKey);
            excess--;
        }
    }

    _persistKnownPeers() {
        this._knownPeersDirty = true;
        // A fresh change deserves a fresh retry budget.
        this._knownPeersRetries = 0;
        if (!this._knownPeersLoaded) return;
        this._scheduleKnownPeersWrite();
    }

    // A room full of peers announces itself all at once; coalesce that burst
    // into one settings write.
    _scheduleKnownPeersWrite(delay = UserManager.KNOWN_PEER_WRITE_DELAY) {
        if (this._destroyed || this._knownPeersWrite) return;
        this._knownPeersWrite = setTimeout(() => {
            this._knownPeersWrite = null;
            void this._writeKnownPeers();
        }, delay);
    }

    async _writeKnownPeers() {
        if (!this._knownPeersLoaded || !this._knownPeersDirty) return;
        if (this._knownPeersWriting) return;
        const storage = this.grid.modules.get('core.storage');
        if (!storage?.api?.setUserSetting) return;

        this._pruneKnownPeers();
        const snapshot = Array.from(this.knownPeers.values());
        this._knownPeersWriting = true;
        this._knownPeersDirty = false;
        let stored = false;
        try {
            stored = await storage.api.setUserSetting('knownPeers', snapshot) !== false;
        } catch (e) {
            console.error('[Users] Failed to persist known peers:', e);
        } finally {
            this._knownPeersWriting = false;
        }

        if (stored) {
            this._knownPeersRetries = 0;
            // Anything learned while that write was in flight still needs one.
            if (this._knownPeersDirty) this._scheduleKnownPeersWrite();
            return;
        }

        // Storage reports a refused write by resolving false, not by throwing.
        // The directory in memory already matches what we tried to store, so
        // no later presence tick looks like a change and nothing would re-arm
        // this on its own. Hold it dirty and back off; once the attempts are
        // spent, the next genuine rename starts the budget over.
        this._knownPeersDirty = true;
        if (this._knownPeersRetries >= UserManager.KNOWN_PEER_WRITE_RETRIES) {
            console.warn('[Users] Giving up on this known-peer write for now');
            return;
        }
        this._knownPeersRetries++;
        this._scheduleKnownPeersWrite(
            UserManager.KNOWN_PEER_WRITE_DELAY * 2 ** this._knownPeersRetries);
    }

    // Remote user management
    addRemoteUser(user) {
        if (!user || !user.id) return;
        const isNew = !this.remoteUsers.has(user.id);
        this.remoteUsers.set(user.id, {
            ...user,
            lastSeen: Date.now()
        });
        this.rememberPeer(user);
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
