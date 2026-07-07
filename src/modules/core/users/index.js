import { UserManager } from './UserManager.js';
import { FriendsManager } from './FriendsManager.js';

export default {
    async onLoad(grid) {
        this.grid = grid;
        console.log('core.users loading...');

        this.manager = new UserManager(grid);
        await this.manager.init();

        this.friends = new FriendsManager(grid);
        await this.friends.init();

        // Bind API methods
        this.api.getCurrentUser = this.api.getCurrentUser.bind(this);
        this.api.updateProfile = this.api.updateProfile.bind(this);
        this.api.getPublicKey = this.api.getPublicKey.bind(this);
        this.api.getRemoteUsers = this.api.getRemoteUsers.bind(this);
        this.api.getRemoteUser = this.api.getRemoteUser.bind(this);
        this.api.getUserById = this.api.getUserById.bind(this);
        this.api.addRemoteUser = this.api.addRemoteUser.bind(this);
        this.api.removeRemoteUser = this.api.removeRemoteUser.bind(this);
        this.api.getFriends = this.api.getFriends.bind(this);
        this.api.getFriendRequests = this.api.getFriendRequests.bind(this);
        this.api.sendFriendRequest = this.api.sendFriendRequest.bind(this);
        this.api.acceptFriendRequest = this.api.acceptFriendRequest.bind(this);
        this.api.rejectFriendRequest = this.api.rejectFriendRequest.bind(this);
        this.api.blockUser = this.api.blockUser.bind(this);
        this.api.unblockUser = this.api.unblockUser.bind(this);
        this.api.getBlockedUsers = this.api.getBlockedUsers.bind(this);
        this.api.on = this.api.on.bind(this);
        this.api.off = this.api.off.bind(this);
    },

    api: {
        getCurrentUser() {
            return this.manager.get();
        },

        updateProfile(data) {
            return this.manager.update(data);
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

        // Friends API
        getFriends() {
            return this.friends.getFriends();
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
