import { AssetManager } from './AssetManager.js';

export default {
    async onLoad(grid) {
        this.grid = grid;
        console.log('core.assets loading...');

        this.manager = new AssetManager(grid);

        // Bind API
        this.api.load = this.api.load.bind(this);
        this.api.get = this.api.get.bind(this);
    },

    api: {
        async load(url, type) {
            return await this.manager.load(url, type);
        },

        get(url) {
            return this.manager.get(url);
        }
    }
};
