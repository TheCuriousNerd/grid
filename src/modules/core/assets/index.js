// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { isActiveAvatar } from '../presence/AvatarEditing.js';
import { createModelBoneAnchors, removeModelBoneAnchors } from './ModelBoneAnchors.js';
import { listModelAttachmentTargets } from './ModelAttachmentTargets.js';
import { ModelBonePoseManager } from './ModelBonePose.js';
import { REQUIRED_COMPONENT_CPU } from '../components/ComponentScheduler.js';
import { AssetManager } from './AssetManager.js';
import { configureModelLoaders } from './ModelAssetLoader.js';
import { planUnpackForObject, unpackModelObject } from './ModelUnpack.js';

export default {
    async onLoad(grid, ctx) {
        this.grid = grid;
        console.log('core.assets loading...');

        this.manager = new AssetManager(grid);
        this.bonePoses = new ModelBonePoseManager(grid);
        this._poseSchedule = null;
        const poseScheduleOwner = { dispose: null };
        this._syncPoseSchedule = () => {
            this._poseSchedule?.();
            this._poseSchedule = grid.modules.get('core.components')?.api?.registerScheduledTask?.({
                id: 'core.assets:rig-pose', instanceId: 'core.assets:rig-pose', type: 'core.assets',
                owner: grid.moduleId, phase: 'rig-pose', continuous: true,
                [REQUIRED_COMPONENT_CPU]: true,
                run: frame => this.bonePoses?.applyFrame(frame)
            }) || null;
            poseScheduleOwner.dispose = this._poseSchedule;
        };
        ctx?.use?.(() => poseScheduleOwner.dispose?.());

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
            if (id === 'core.components') this._syncPoseSchedule?.();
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
        this.api.createModelBoneAnchors = this.api.createModelBoneAnchors.bind(this);
        this.api.removeModelBoneAnchors = this.api.removeModelBoneAnchors.bind(this);
        this.api.listModelBones = this.api.listModelBones.bind(this);
        this.api.getBonePoseGeneration = this.api.getBonePoseGeneration.bind(this);
        this.api.registerBonePoseControl = this.api.registerBonePoseControl.bind(this);
    },

    onReady() {
        this._configureModelLoaders?.();
        this._syncPoseSchedule?.();
    },

    onDisable() { if (this.bonePoses) { this.bonePoses.enabled = false; this.bonePoses.beginFrame(); } },
    onEnable() { if (this.bonePoses) this.bonePoses.enabled = true; },

    onUpdate() {
        this.bonePoses?.beginFrame();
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

        const disposeBones = consoleApi.registerCommand('bones', async (args) => {
            const [action = 'list', explicitId, ...extra] = args;
            if (!['list', 'create', 'rig'].includes(action) || extra.length) {
                say('Usage: bones [list|create|rig] [objectId]', '#67d8ef', 'info');
                return;
            }
            const objectId = explicitId || selectedObjectId();
            if (!objectId) { say('Select a model object or pass its ID', '#fbbf24', 'warn'); return; }
            try {
                if (action === 'create' || action === 'rig') {
                    const result = await createModelBoneAnchors(grid, objectId, { signal: ctx?.signal, pose: action === 'rig' });
                    say(`Created ${result.objectCount} ${action === 'rig' ? 'joint controls' : 'bone anchors'} (${result.existingCount} already present).`, '#4ade80');
                } else {
                    const targets = this.api.listModelBones(objectId);
                    say(`${targets.length} loaded bones`, '#67d8ef', 'info');
                    for (const target of targets) say(`  ${target.label}: ${target.value}`);
                }
            } catch (error) { say(error?.message || String(error), '#ff7272', 'error'); }
        }, 'bones [list|create|rig] [objectId] - list bones or add editable attachment empties', { owner: grid.moduleId });
        if (disposeBones) ctx?.use?.(disposeBones);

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
        this._poseSchedule?.();
        this._poseSchedule = null;
        this._syncPoseSchedule = null;
        this.bonePoses?.destroy();
        this.bonePoses = null;
        this.manager?.destroy?.();
        this.manager = null;
        this._configureModelLoaders = null;
    },

    api: {
        getBonePoseGeneration() { return this.bonePoses?.generation || null; },
        registerBonePoseControl(owner, context) { return this.bonePoses?.register(owner, context) || (() => false); },
        listModelBones(objectId) {
            const activeIds = this.grid.modules.get('core.spaces')?.api?.getActiveEntityIds?.();
            return activeIds?.has(objectId) || isActiveAvatar(this.grid.modules.get('core.entities')?.api?.get?.(objectId))
                ? listModelAttachmentTargets(this.grid.modules.get('core.entities')?.api?.get?.(objectId)) : [];
        },

        async createModelBoneAnchors(objectId, options = {}) {
            return createModelBoneAnchors(this.grid, objectId, options);
        },

        removeModelBoneAnchors(objectId, options = {}) {
            return removeModelBoneAnchors(this.grid, objectId, options);
        },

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
