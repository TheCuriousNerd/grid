import { AssetManager } from './AssetManager.js';

export default {
    async onLoad(grid) {
        this.grid = grid;
        console.log('core.assets loading...');

        this.manager = new AssetManager(grid);

        // Bind API
        this.api.load = this.api.load.bind(this);
        this.api.get = this.api.get.bind(this);
        this.api.acquireModelAsset = this.api.acquireModelAsset.bind(this);
    },

    onUnload() {
        this.manager?.destroy?.();
        this.manager = null;
    },

    api: {
        async load(url, type) {
            return await this.manager.load(url, type);
        },

        get(url) {
            return this.manager.get(url);
        },

        // Returns { key, model, release() }. Call release exactly once when
        // the model component/runtime no longer needs its cloned scene graph.
        async acquireModelAsset(assetKey, blob, meta = {}) {
            return await this.manager.acquireModelAsset(assetKey, blob, meta);
        }
    }
};
