// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { Privacy } from './Privacy.js';
import { UserManager } from './UserManager.js';
import { FriendsManager } from './FriendsManager.js';

export default {
    async onLoad(grid, ctx) {
        this.grid = grid;
        console.log('core.users loading...');

        this.privacy = new Privacy(grid);
        this.manager = new UserManager(grid);
        await this.manager.init();

        this.friends = new FriendsManager(grid);
        await this.friends.init();

        // Hot reload: profile and friends re-load from storage above; the
        // in-memory bits — remote user roster and listeners other modules
        // registered on our emitters (e.g. FriendsWindow) — are carried.
        const previous = ctx?.previousState;
        if (previous) {
            if (previous.screens) this.privacy.screens = previous.screens;
            if (previous.remoteUsers) this.manager.remoteUsers = previous.remoteUsers;
            if (previous.userListeners) this.manager.eventListeners = previous.userListeners;
            if (previous.friendListeners) this.friends.eventListeners = previous.friendListeners;
        }

        // Bind API methods
        this.api.getCurrentUser = this.api.getCurrentUser.bind(this);
        this.api.updateProfile = this.api.updateProfile.bind(this);
        this.api.updateProfilePersisted = this.api.updateProfilePersisted.bind(this);
        this.api.getPublicKey = this.api.getPublicKey.bind(this);
        this.api.getRemoteUsers = this.api.getRemoteUsers.bind(this);
        this.api.getRemoteUser = this.api.getRemoteUser.bind(this);
        this.api.getUserById = this.api.getUserById.bind(this);
        this.api.addRemoteUser = this.api.addRemoteUser.bind(this);
        this.api.removeRemoteUser = this.api.removeRemoteUser.bind(this);
        this.api.rememberPeer = this.api.rememberPeer.bind(this);
        this.api.getKnownPeer = this.api.getKnownPeer.bind(this);
        this.api.getKnownPeers = this.api.getKnownPeers.bind(this);
        this.api.forgetPeer = this.api.forgetPeer.bind(this);
        this.api.getFriends = this.api.getFriends.bind(this);
        this.api.isFriend = this.api.isFriend.bind(this);
        this.api.getFriendRequests = this.api.getFriendRequests.bind(this);
        this.api.sendFriendRequest = this.api.sendFriendRequest.bind(this);
        this.api.acceptFriendRequest = this.api.acceptFriendRequest.bind(this);
        this.api.rejectFriendRequest = this.api.rejectFriendRequest.bind(this);
        this.api.cancelFriendRequest = this.api.cancelFriendRequest.bind(this);
        this.api.removeFriend = this.api.removeFriend.bind(this);
        this.api.blockUser = this.api.blockUser.bind(this);
        this.api.unblockUser = this.api.unblockUser.bind(this);
        this.api.getBlockedUsers = this.api.getBlockedUsers.bind(this);
        this.api.on = this.api.on.bind(this);
        this.api.off = this.api.off.bind(this);
    },

    onUnload(grid, { reloading } = {}) {
        // Capture before FriendsManager.destroy() clears its emitter.
        const state = reloading
            ? {
                screens: this.privacy?.screens,
                remoteUsers: this.manager ? new Map(this.manager.remoteUsers) : null,
                userListeners: this.manager ? new Map(this.manager.eventListeners) : null,
                friendListeners: this.friends ? new Map(this.friends.eventListeners) : null,
            }
            : null;

        this.privacy?.abort.abort();
        this.privacy = null;
        this.friends?.destroy?.();
        this.manager?.destroy?.();
        this.manager = null;
        this.friends = null;
        if (state) return state;
    },

    api: {
        getCurrentUser() {
            return this.manager.get();
        },

        updateProfile(data) {
            return this.manager.update(data);
        },

        updateProfilePersisted(data) {
            return this.manager.updatePersisted(data);
        },

        getPublicKey() {
            return this.manager.getPublicKey();
        },

        getRemoteUsers() {
            return this.manager.getRemoteUsers();
        },

        getRemoteUser(userId) {
            return this.manager.getRemoteUser(userId);
        },

        getUserById(userId) {
            return this.manager.getUserById(userId);
        },

        addRemoteUser(user) {
            return this.manager.addRemoteUser(user);
        },

        removeRemoteUser(userId) {
            return this.manager.removeRemoteUser(userId);
        },

        // Last-known identity for a public key, kept across disconnects and
        // restarts so offline people still read as a name.
        rememberPeer(record) {
            return this.manager.rememberPeer(record);
        },

        getKnownPeer(publicKey) {
            return this.manager.getKnownPeer(publicKey);
        },

        getKnownPeers() {
            return this.manager.getKnownPeers();
        },

        forgetPeer(publicKey) {
            return this.manager.forgetPeer(publicKey);
        },

        // Friends API
        getFriends() {
            return this.friends.getFriends();
        },

        isFriend(publicKey) {
            return this.friends.isFriend(publicKey);
        },

        getFriendRequests() {
            return this.friends.getFriendRequests();
        },

        async sendFriendRequest(publicKey, message) {
            return await this.friends.sendFriendRequest(publicKey, message);
        },

        async acceptFriendRequest(publicKey) {
            return await this.friends.acceptFriendRequest(publicKey);
        },

        rejectFriendRequest(publicKey) {
            return this.friends.rejectFriendRequest(publicKey);
        },

        cancelFriendRequest(publicKey) {
            return this.friends.cancelFriendRequest(publicKey);
        },

        async removeFriend(publicKey) {
            return await this.friends.removeFriend(publicKey);
        },

        blockUser(publicKey) {
            return this.friends.blockUser(publicKey);
        },

        unblockUser(publicKey) {
            return this.friends.unblockUser(publicKey);
        },

        getBlockedUsers() {
            return this.friends.getBlockedUsers();
        },

        on(event, callback) {
            this.manager.on(event, callback);
        },

        off(event, callback) {
            this.manager.off(event, callback);
        }
    }
};
