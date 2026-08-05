import { AssetManager } from './AssetManager.js';
import { configureModelLoaders } from './ModelAssetLoader.js';
import { planUnpackForObject, unpackModelObject } from './ModelUnpack.js';

export default {
    async onLoad(grid, ctx) {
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

        this._registerConsoleCommands(grid, ctx);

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

    _registerConsoleCommands(grid, ctx) {
        const consoleApi = grid.modules.get('core.console')?.api;
        if (!consoleApi?.registerCommand) return;
        const say = (message, color = '#cbd5e1', level = 'log') =>
            grid.modules.get('core.console')?.api?.log?.(message, color, level);

        const selectedObjectId = () =>
            grid.modules.get('core.ui')?.api?.getSelectedObjectIds?.()?.[0] || null;

        const report = (plan) => {
            for (const warning of plan.warnings || []) say(`  ${warning}`, '#fbbf24', 'warn');
        };

        const usage = () => {
            say('Usage: unpack [objectId] [--preview] [--depth N]', '#67d8ef', 'info');
            say('Select an object with a model, or pass its ID.', '#67d8ef', 'info');
        };

        // Flags and the optional object id are parsed separately so either
        // order works. Taking args[0] as the id would make the documented
        // `unpack --preview` look for an object literally named '--preview'.
        const parseArguments = (args) => {
            const positional = [];
            let preview = false;
            let maxDepth = null;
            for (let index = 0; index < args.length; index += 1) {
                const argument = args[index];
                if (argument === '--preview') {
                    preview = true;
                } else if (argument === '--depth') {
                    const value = Number(args[index + 1]);
                    // A missing or non-numeric depth must not silently become
                    // "no limit" and unpack the whole model.
                    if (!Number.isFinite(value) || value < 0) return null;
                    maxDepth = Math.floor(value);
                    index += 1;
                } else if (argument.startsWith('--')) {
                    return null;
                } else {
                    positional.push(argument);
                }
            }
            if (positional.length > 1) return null;
            return { objectId: positional[0] || null, preview, maxDepth };
        };

        const dispose = consoleApi.registerCommand('unpack', async (args) => {
            const parsed = parseArguments(args);
            if (!parsed) {
                usage();
                return;
            }
            const objectId = parsed.objectId || selectedObjectId();
            if (!objectId) {
                usage();
                return;
            }

            const options = parsed.maxDepth === null ? {} : { maxDepth: parsed.maxDepth };

            try {
                if (parsed.preview) {
                    const { plan } = await planUnpackForObject(grid, objectId, options);
                    if (plan.blocked) {
                        say(plan.blocked, '#ff7272', 'error');
                        return;
                    }
                    say(`Unpacking would create ${plan.objectCount} objects.`, '#67d8ef', 'info');
                    report(plan);
                    return;
                }

                const result = await unpackModelObject(grid, objectId, options);
                say(`Unpacked into ${result.objectCount} objects.`, '#4ade80');
                report(result);
            } catch (error) {
                say(error?.message || String(error), '#ff7272', 'error');
            }
        }, 'unpack [objectId] [--preview] [--depth N] - turn a model into editable objects', {
            owner: grid.moduleId
        });
        if (dispose) ctx?.use?.(dispose);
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
