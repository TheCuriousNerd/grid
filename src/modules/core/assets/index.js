import { AssetManager } from './AssetManager.js';
import { configureModelLoaders } from './ModelAssetLoader.js';
import { planUnpackForObject, unpackModelObject } from './ModelUnpack.js';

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
        this.api.acquireModelAssetNode = this.api.acquireModelAssetNode.bind(this);
        this.api.describeModelAsset = this.api.describeModelAsset.bind(this);
        this.api.planModelUnpack = this.api.planModelUnpack.bind(this);
        this.api.unpackModelObject = this.api.unpackModelObject.bind(this);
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
        },

        // Same lease contract, but the clone holds only the addressed node of
        // the model. Every node of one asset shares a single parsed template.
        async acquireModelAssetNode(assetKey, blob, meta = {}, options = {}) {
            return await this.manager.acquireModelAssetNode(assetKey, blob, meta, options);
        },

        // Serializable description of a model's node hierarchy, meshes,
        // materials, lights, cameras, and animation clip targets.
        async describeModelAsset(assetKey, blob, meta = {}) {
            return await this.manager.describeModelAsset(assetKey, blob, meta);
        },

        // What unpacking an object's model would create, without changing
        // anything: the object count and the warnings to show first.
        async planModelUnpack(objectId, options = {}) {
            const { plan, graph } = await planUnpackForObject(this.grid, objectId, options);
            return { ...plan, graph };
        },

        // Replace an object carrying a model component with the graph of
        // objects that model describes, as one undo entry.
        async unpackModelObject(objectId, options = {}) {
            return await unpackModelObject(this.grid, objectId, options);
        }
    }
};
