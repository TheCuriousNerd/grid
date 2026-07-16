import { AssetManager } from './AssetManager.js';
import { configureModelLoaders } from './ModelAssetLoader.js';

export default {
    async onLoad(grid) {
        this.grid = grid;
        console.log('core.assets loading...');

        this.manager = new AssetManager(grid);

        // KTX2/Basis transcoding targets the formats the live renderer's GPU
        // supports. Configure now if the scene is already up, after startup in
        // onReady otherwise, and again when a scene reload rebuilds the
        // renderer. The bus listener is auto-removed with this module.
        this._configureModelLoaders = () => configureModelLoaders({
            renderer: grid.modules.get('core.scene')?.renderer || null
        });
        this._configureModelLoaders();
        grid.modules.on('module:loaded', ({ id }) => {
            if (id === 'core.scene') this._configureModelLoaders?.();
        });

        // Bind API
        this.api.load = this.api.load.bind(this);
        this.api.get = this.api.get.bind(this);
        this.api.acquireModelAsset = this.api.acquireModelAsset.bind(this);
    },

    onReady() {
        this._configureModelLoaders?.();
    },

    onUnload() {
        this.manager?.destroy?.();
        this.manager = null;
        this._configureModelLoaders = null;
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
