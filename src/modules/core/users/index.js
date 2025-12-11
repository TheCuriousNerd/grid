import { UserManager } from './UserManager.js';

export default {
    async onLoad(grid) {
        this.grid = grid;
        console.log('core.users loading...');

        this.manager = new UserManager(grid);
        await this.manager.init();

        // Bind API
        this.api.getCurrentUser = this.api.getCurrentUser.bind(this);
        this.api.updateProfile = this.api.updateProfile.bind(this);
    },

    api: {
        getCurrentUser() {
            return this.manager.get();
        },

        updateProfile(data) {
            return this.manager.update(data);
        }
    }
};
