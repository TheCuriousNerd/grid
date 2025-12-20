import { UserManager } from './UserManager.js';

export default {
    async onLoad(grid) {
        this.grid = grid;
        console.log('core.users loading...');

        this.manager = new UserManager(grid);
        await this.manager.init();

        // Bind API methods
        this.api.getCurrentUser = this.api.getCurrentUser.bind(this);
        this.api.updateProfile = this.api.updateProfile.bind(this);
        this.api.getPublicKey = this.api.getPublicKey.bind(this);
        this.api.getRemoteUsers = this.api.getRemoteUsers.bind(this);
        this.api.getRemoteUser = this.api.getRemoteUser.bind(this);
        this.api.getUserById = this.api.getUserById.bind(this);
        this.api.addRemoteUser = this.api.addRemoteUser.bind(this);
        this.api.removeRemoteUser = this.api.removeRemoteUser.bind(this);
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

        on(event, callback) {
            this.manager.on(event, callback);
        },

        off(event, callback) {
            this.manager.off(event, callback);
        }
    }
};
