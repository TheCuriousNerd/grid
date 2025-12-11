import { StorageManager } from './StorageManager.js';

export default {
    async onLoad(grid) {
        this.grid = grid;
        console.log('core.storage loading...');

        this.manager = new StorageManager('grid');

        // Bind API
        this.api.set = this.api.set.bind(this);
        this.api.get = this.api.get.bind(this);
        this.api.remove = this.api.remove.bind(this);
        this.api.clear = this.api.clear.bind(this);
    },

    api: {
        set(key, value) {
            return this.manager.set(key, value);
        },

        get(key, defaultValue) {
            return this.manager.get(key, defaultValue);
        },

        remove(key) {
            this.manager.remove(key);
        },

        clear() {
            this.manager.clear();
        }
    }
};
