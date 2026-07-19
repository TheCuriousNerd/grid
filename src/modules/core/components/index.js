import {
    ComponentRegistry,
    cloneComponentInstances,
    cloneJSON
} from './ComponentRegistry.js';
import { parseComponentClipboardPayload } from './ComponentClipboard.js';
import { BehaviorRegistry } from './BehaviorRegistry.js';
import {
    ComponentRuntimeManager,
    resolveObjectInteraction
} from './ComponentRuntimeManager.js';
import { createModelComponentDefinition } from './builtins/ModelComponent.js';
import { createAudioSourceComponentDefinition } from './builtins/AudioSourceComponent.js';
import { createInteractionComponentDefinition } from './builtins/InteractionComponent.js';
import { createTriggerComponentDefinition } from './builtins/TriggerComponent.js';
import { createBehaviorComponentDefinition } from './builtins/BehaviorComponent.js';
import { createSpaceLightingComponentDefinition } from './builtins/SpaceLightingComponent.js';
import { createSpaceSkyboxComponentDefinition } from './builtins/SpaceSkyboxComponent.js';
import { createLightComponentDefinition } from './builtins/LightComponent.js';
import { createBillboardComponentDefinition } from './builtins/BillboardComponent.js';
import { createSpaceGridComponentDefinition } from './builtins/SpaceGridComponent.js';
import { createTriggerVolumeComponentDefinition } from './builtins/TriggerVolumeComponent.js';
import { createTimerSequenceComponentDefinition } from './builtins/TimerSequenceComponent.js';
import { createStateMachineComponentDefinition } from './builtins/StateMachineComponent.js';
import { createTransformAnimatorComponentDefinition } from './builtins/TransformAnimatorComponent.js';
import { createColliderWalkableComponentDefinition } from './builtins/ColliderWalkableComponent.js';
import { createPortalSpawnComponentDefinition } from './builtins/PortalSpawnComponent.js';
import { createSpaceSpawnPointComponentDefinition } from './builtins/SpaceSpawnPointComponent.js';
import { createSpaceUsersComponentDefinition } from './builtins/SpaceUsersComponent.js';
import { createSpaceCameraEffectsComponentDefinition } from './builtins/SpaceCameraEffectsComponent.js';
import { createParentAttachmentComponentDefinition } from './builtins/ParentAttachmentComponent.js';
import { createModelAnimationComponentDefinition } from './builtins/ModelAnimationComponent.js';
import { createTextSignComponentDefinition } from './builtins/TextSignComponent.js';
import { createMaterialSurfaceComponentDefinition } from './builtins/MaterialSurfaceComponent.js';
import { createParticleEffectsComponentDefinition } from './builtins/ParticleEffectsComponent.js';
import { createMediaScreenComponentDefinition } from './builtins/MediaScreenComponent.js';
import {
    createResizableComponentDefinition,
    resolveObjectResizePolicy
} from './builtins/ResizableComponent.js';
import { STARTER_BEHAVIORS } from './builtins/StarterBehaviors.js';

const BUILTIN_DEFINITIONS = [
    createModelComponentDefinition,
    createAudioSourceComponentDefinition,
    createInteractionComponentDefinition,
    createTriggerComponentDefinition,
    createBehaviorComponentDefinition,
    createSpaceLightingComponentDefinition,
    createSpaceSkyboxComponentDefinition,
    createLightComponentDefinition,
    createBillboardComponentDefinition,
    createSpaceGridComponentDefinition,
    createTriggerVolumeComponentDefinition,
    createTimerSequenceComponentDefinition,
    createStateMachineComponentDefinition,
    createTransformAnimatorComponentDefinition,
    createColliderWalkableComponentDefinition,
    createPortalSpawnComponentDefinition,
    createSpaceSpawnPointComponentDefinition,
    createSpaceUsersComponentDefinition,
    createSpaceCameraEffectsComponentDefinition,
    createParentAttachmentComponentDefinition,
    createModelAnimationComponentDefinition,
    createTextSignComponentDefinition,
    createMaterialSurfaceComponentDefinition,
    createParticleEffectsComponentDefinition,
    createMediaScreenComponentDefinition,
    createResizableComponentDefinition
];

function normalizeTarget(target, grid) {
    if (typeof target === 'string') return { kind: 'object', id: target };
    if (!target || typeof target !== 'object') return null;
    if (target.kind === 'object' && typeof target.id === 'string' && target.id) {
        return { kind: 'object', id: target.id };
    }
    if (target.kind === 'space') {
        const activeLayer = grid.modules.get('core.spaces')?.api?.getActiveLayer?.();
        const id = target.id === undefined || target.id === null
            ? activeLayer
            : Number(target.id);
        if (!Number.isFinite(id) || id !== activeLayer) return null;
        return { kind: 'space', id: String(id) };
    }
    return null;
}

export default {
    async onLoad(grid, ctx) {
        this.grid = grid;
        this._unloading = false;
        console.log('core.components loading...');
        const previous = ctx?.previousState || {};
        this.registry = new ComponentRegistry(previous.definitions);
        this.behaviors = new BehaviorRegistry(previous.behaviors);
        this.runtime = new ComponentRuntimeManager(grid, this.registry, this.behaviors, this);

        for (const createDefinition of BUILTIN_DEFINITIONS) {
            this.registry.register(createDefinition(), {
                owner: grid.moduleId,
                replace: true
            });
        }
        for (const definition of STARTER_BEHAVIORS) {
            this.behaviors.register(definition, {
                owner: grid.moduleId,
                replace: true
            });
        }

        for (const key of Object.keys(this.api)) {
            if (typeof this.api[key] === 'function') this.api[key] = this.api[key].bind(this);
        }

        grid.modules.on('entity:spawned', ({ entity, componentRuntimeDeferred }) => {
            if (componentRuntimeDeferred || entity?._deferComponentRuntime) return;
            this.runtime?.attachObject(entity);
        });
        grid.modules.on('entity:removed', ({ id }) => this.runtime?.detachObject(id));
        // Objects are constructed before SpaceManager assigns their layer.
        // A newly spawned object can therefore be (correctly) skipped by the
        // active-layer gate on entity:spawned. Reconcile once pending/final
        // membership is known so clones, imports, and remote spawns activate
        // their components without waiting for a later layer change.
        grid.modules.on('entity:changed', ({ id, entity, reason } = {}) => {
            if (reason !== 'pending-layer-membership' && reason !== 'layer-membership') return;
            const object = entity || this.grid.modules.get('core.entities')?.api?.get?.(id);
            if (object?._deferComponentRuntime) return;
            this.runtime?.reconcileObject(object || id);
        });
        const syncTargets = () => {
            this.runtime?.syncActiveObjects();
            this.runtime?.syncActiveSpace();
        };
        for (const event of ['context:changed', 'space:components-changed', 'world:replaced']) {
            grid.modules.on(event, syncTargets);
        }
        grid.modules.on('component:editor-focus', ({ target, componentId } = {}) => {
            this.runtime?.setEditorFocus(target, componentId);
        });
        const enterActiveSpace = (reason, payload = {}) => {
            syncTargets();
            const spaces = this.grid.modules.get('core.spaces');
            const layerId = spaces?.api?.getActiveLayer?.();
            if (layerId === undefined || layerId === null) return;
            this.runtime?.dispatchSpaceEvent?.(layerId, 'space-enter', {
                ...payload,
                reason
            });
        };
        grid.modules.on('space:loaded', (payload = {}) => {
            const activeLayer = this.grid.modules.get('core.spaces')?.api?.getActiveLayer?.();
            if (Number(payload.layer) !== Number(activeLayer)) {
                this.runtime?.syncActiveObjects();
                this.runtime?.syncActiveSpace();
                return;
            }
            enterActiveSpace('space-loaded', payload);
        });
        grid.modules.on('layer:changed', (payload = {}) =>
            enterActiveSpace('layer-changed', payload));
        grid.modules.on('layer:visiting', (payload = {}) =>
            enterActiveSpace('layer-visiting', payload));
        grid.modules.on('module:unloaded', ({ id }) => {
            const removedTypes = this.registry?.purgeByOwner(id) || [];
            const removedBehaviors = this.behaviors?.purgeByOwner(id) || [];
            if (removedTypes.length) this._reconcileAll();
            if (removedBehaviors.length) this.runtime?.refreshBehaviorTypes(removedBehaviors);
        });
        grid.modules.on('module:before-unload', ({ id }) => {
            const ownedTypes = [...(this.registry?.definitions || [])]
                .filter(([, entry]) => entry?.owner === id)
                .map(([type]) => type);
            if (ownedTypes.length) {
                this.runtime?.suspendTypes(ownedTypes, `${id} is unloading`);
            }
            const ownedBehaviors = [...(this.behaviors?.definitions || [])]
                .filter(([, entry]) => entry?.owner === id)
                .map(([type]) => type);
            if (ownedBehaviors.length) {
                this.runtime?.refreshBehaviorTypes(ownedBehaviors, {
                    suspend: true,
                    message: `${id} is unloading`
                });
            }
            if (id === 'core.assets') {
                this.runtime?.suspendTypes(
                    ['model', 'model-animation'],
                    'Asset loader is reloading'
                );
            }
            if (id === 'core.audio') this.runtime?.suspendTypes('audio-source', 'Audio system is reloading');
            if (id === 'core.scene') {
                this.runtime?.suspendTypes(
                    [
                        'space-lighting', 'space-skybox', 'space-grid',
                        'space-users', 'space-camera-effects', 'collider-walkable'
                    ],
                    'Scene environment is reloading'
                );
            }
            if (id === 'core.files') {
                this._unbindFileEvents();
                this.runtime?.suspendTypes(
                    [
                        'model', 'model-animation', 'audio-source',
                        'media-screen', 'space-skybox', 'space-grid',
                        'particle-effects', 'material-surface'
                    ],
                    'File storage is reloading'
                );
            }
            if (id === 'core.ui') {
                this.runtime?.suspendTypes('media-screen', 'UI surface manager is reloading');
            }
            if (id === 'core.spaces') this.runtime?.detachSpaces();
        });
        grid.modules.on('module:loaded', ({ id }) => {
            if (id === 'core.assets') this.runtime?.refreshTypes(['model', 'model-animation']);
            if (id === 'core.audio') this.runtime?.refreshTypes('audio-source');
            if (id === 'core.scene') {
                this.runtime?.refreshTypes([
                    'space-lighting', 'space-skybox', 'space-grid',
                    'space-users', 'space-camera-effects', 'collider-walkable'
                ]);
            }
            if (id === 'core.files') {
                this._bindFileEvents();
                this.runtime?.refreshTypes([
                    'model', 'model-animation', 'audio-source',
                    'media-screen', 'space-skybox', 'space-grid',
                    'particle-effects', 'material-surface'
                ]);
            }
            if (id === 'core.ui') this.runtime?.refreshTypes('media-screen');
            if (id === 'core.spaces') {
                this.runtime?.syncActiveObjects();
                this.runtime?.syncActiveSpace();
            }
        });
        this._bindFileEvents();
    },

    onReady() {
        this.runtime.syncActiveObjects();
        this.runtime.syncActiveSpace();
    },

    onUpdate(deltaTime) {
        this.runtime?.update(deltaTime);
    },

    onUnload(grid, { reloading } = {}) {
        this._unloading = true;
        this._pendingMigrationCommits?.clear?.();
        this._unbindFileEvents();
        this.runtime?.destroy();
        this.runtime = null;
        if (reloading) {
            return {
                definitions: this.registry?.definitions || new Map(),
                behaviors: this.behaviors?.definitions || new Map()
            };
        }
        this.registry = null;
        this.behaviors = null;
    },

    _bindFileEvents() {
        if (this._onTransferComplete) return;
        const files = this.grid.modules.get('core.files');
        if (!files?.api?.on) return;
        this._onTransferComplete = (info = {}) => {
            this.runtime?.refreshAssets(info.hash || null);
        };
        files.api.on('transfer-complete', this._onTransferComplete);
        this._modelPreviewLimit = files.api.getModelPreviewLimitBytes?.();
        this._onFilePolicyChanged = () => {
            const nextLimit = files.api.getModelPreviewLimitBytes?.();
            if (Object.is(nextLimit, this._modelPreviewLimit)) return;
            this._modelPreviewLimit = nextLimit;
            this.runtime?.refreshTypes('model');
        };
        files.api.on('policy-changed', this._onFilePolicyChanged);
    },

    _unbindFileEvents() {
        if (!this._onTransferComplete) return;
        const files = this.grid.modules.get('core.files');
        files?.api?.off?.('transfer-complete', this._onTransferComplete);
        files?.api?.off?.('policy-changed', this._onFilePolicyChanged);
        this._onTransferComplete = null;
        this._onFilePolicyChanged = null;
        this._modelPreviewLimit = undefined;
    },

    _resolveMutableTarget(rawTarget) {
        const target = normalizeTarget(rawTarget, this.grid);
        if (!target) return null;
        if (target.kind === 'object') {
            const object = this.grid.modules.get('core.entities')?.api?.get?.(target.id);
            if (!object?.data) return null;
            if (!this._canModifyTarget(target, object)) return null;
            if (!Array.isArray(object.data.components)) object.data.components = [];
            return { target, host: object, components: object.data.components };
        }
        const spaces = this.grid.modules.get('core.spaces');
        const layerId = Number(target.id);
        // Plaza-wide configuration has no signed authority model yet. Static
        // Plaza components may run, but no peer may mutate that shared list.
        if (layerId === -1) return null;
        if (!this._canModifyTarget(target, spaces?.manager || null)) return null;
        const components = spaces?.api?.getSpaceComponents?.(layerId, { mutable: true });
        if (!Array.isArray(components)) return null;
        return { target, host: spaces?.manager || null, components };
    },

    _canModifyTarget(target, host) {
        const spaces = this.grid.modules.get('core.spaces');
        const permissions = this.grid.modules.get('core.permissions');
        const context = spaces?.api?.getContext?.() || { type: 'personal' };
        const activeLayer = spaces?.api?.getActiveLayer?.() ?? 0;

        if (target.kind === 'object') {
            const activeIds = spaces?.api?.getActiveEntityIds?.();
            if (activeIds instanceof Set && !activeIds.has(target.id)) return false;
            // Visiting-object edits follow the existing optimistic interaction
            // path. The owner validates entity:modify before accepting and
            // signing the resulting delta.
            if (context.type === 'visiting') return true;
            return permissions?.api?.can?.('entity:modify', {
                layerId: activeLayer,
                targetOwnerId: host?.data?.owner
            }) === true;
        }

        const layerId = Number(target.id);
        if (layerId === -1) return false;
        if (context.type === 'visiting') {
            const currentUserKey = this.grid.modules.get('core.users')?.api
                ?.getCurrentUser?.()?.publicKey || null;
            const adminLevel = permissions?.PermissionLevel?.ADMIN ?? 3;
            return !!currentUserKey && (permissions?.api?.getLevel?.(
                currentUserKey,
                context.targetLayer ?? 0,
                { ownerPublicKey: context.owner }
            ) ?? 0) >= adminLevel;
        }
        return permissions?.api?.can?.('space:modify', { layerId }) === true;
    },

    _commitTarget(target) {
        const spaces = this.grid.modules.get('core.spaces');
        if (target.kind === 'object') {
            spaces?.api?.commitEntityTransform?.(target.id, { components: true });
        } else {
            spaces?.api?.commitSpaceComponents?.(Number(target.id));
        }
        this.grid.modules.emit('component:changed', { target });
    },

    _queueMigrationCommit(target) {
        if (!target?.kind || target.id === undefined || target.id === null) return;
        if (target.kind === 'space' && Number(target.id) === -1) return;
        if (this.grid.modules.get('core.spaces')?.api?.getContext?.()?.type === 'visiting') return;
        if (!(this._pendingMigrationCommits instanceof Map)) this._pendingMigrationCommits = new Map();
        const key = `${target.kind}:${target.id}`;
        this._pendingMigrationCommits.set(key, { ...target });
        if (this._migrationCommitQueued) return;
        this._migrationCommitQueued = true;
        queueMicrotask(() => {
            this._migrationCommitQueued = false;
            if (this._unloading) return;
            const pending = this._pendingMigrationCommits || new Map();
            this._pendingMigrationCommits = new Map();
            for (const migratedTarget of pending.values()) this._commitTarget(migratedTarget);
        });
    },

    _reconcileAll() {
        this.runtime?.syncActiveObjects();
        this.runtime?.syncActiveSpace();
    },

    api: {
        registerDefinition(definition, options = {}) {
            const dispose = this.registry.register(definition, options);
            if (!dispose) return null;
            this._reconcileAll();
            const registrationGrid = this.grid;
            let active = true;
            return () => {
                if (!active) return false;
                active = false;
                const removed = dispose();
                if (removed) {
                    const live = registrationGrid.modules.get('core.components');
                    live?._reconcileAll?.();
                }
                return removed;
            };
        },

        unregisterDefinition(type, owner = undefined) {
            const removed = this.registry.unregister(type, owner);
            if (removed) this._reconcileAll();
            return removed;
        },

        registerBehavior(definition, options = {}) {
            const dispose = this.behaviors.register(definition, options);
            if (!dispose) return null;
            this.runtime?.refreshBehaviorTypes(definition.type);
            const registrationGrid = this.grid;
            let active = true;
            return () => {
                if (!active) return false;
                active = false;
                const removed = dispose();
                if (removed) {
                    const live = registrationGrid.modules.get('core.components');
                    live?.runtime?.refreshBehaviorTypes?.(definition.type);
                }
                return removed;
            };
        },

        listDefinitions(targetKind = null) {
            return this.registry.list(targetKind);
        },

        listBehaviors(targetKind = null) {
            return this.behaviors.list().filter((definition) =>
                !targetKind || !Array.isArray(definition.targets)
                || definition.targets.includes(targetKind));
        },

        getComponents(rawTarget) {
            const target = normalizeTarget(rawTarget, this.grid);
            if (!target) return [];
            if (target.kind === 'object') {
                const data = this.grid.modules.get('core.entities')?.api?.get?.(target.id)?.data;
                return cloneJSON(Array.isArray(data?.components) ? data.components : [], []);
            }
            const components = this.grid.modules.get('core.spaces')?.api
                ?.getSpaceComponents?.(Number(target.id));
            return cloneJSON(Array.isArray(components) ? components : [], []);
        },

        restoreComponentsSnapshot(rawTarget, snapshot) {
            const resolved = this._resolveMutableTarget(rawTarget);
            if (!resolved || !Array.isArray(snapshot)) return false;
            const next = cloneJSON(snapshot, null);
            if (!Array.isArray(next)) return false;
            const ids = new Set();
            for (const component of next) {
                if (!component || typeof component !== 'object' || Array.isArray(component)
                    || typeof component.id !== 'string' || !component.id || ids.has(component.id)) {
                    return false;
                }
                ids.add(component.id);
                const prepared = this.registry.prepare(component, resolved.target.kind);
                if (prepared.known && (prepared.unsupportedVersion || prepared.errors.length)) return false;
            }
            resolved.components.splice(0, resolved.components.length, ...next);
            this.runtime.reconcileTarget(resolved.target);
            this._commitTarget(resolved.target);
            return true;
        },

        async addComponent(rawTarget, type, initialProperties = {}) {
            let resolved = this._resolveMutableTarget(rawTarget);
            const definition = this.registry.get(type);
            if (!resolved || !definition || !definition.targets.includes(resolved.target.kind)) return null;
            if (!definition.allowMultiple && resolved.components.some((item) => item?.type === type)) {
                throw new Error(`${definition.displayName} can only be attached once`);
            }
            let properties = cloneJSON(initialProperties, {});
            for (const [key, field] of Object.entries(definition.propertySchema || {})) {
                if (field.type === 'asset' && properties[key]) {
                    properties[key] = await this.grid.modules.get('core.files')?.api
                        ?.prepareManifestForCurrentSpace?.(properties[key]) || properties[key];
                }
            }
            // Asset preparation can outlive a permission grant, layer switch,
            // or concurrent edit. Resolve the live target again immediately
            // before mutation instead of retaining its old collection.
            resolved = this._resolveMutableTarget(resolved.target);
            if (!resolved) return null;
            if (!definition.allowMultiple && resolved.components.some((item) => item?.type === type)) {
                throw new Error(`${definition.displayName} can only be attached once`);
            }
            const component = this.registry.create(type, properties, {
                targetKind: resolved.target.kind
            });
            resolved.components.push(component);
            this.runtime.reconcileTarget(resolved.target);
            this._commitTarget(resolved.target);
            return cloneJSON(component, null);
        },

        async pasteComponent(rawTarget, clipboardPayload) {
            let resolved = this._resolveMutableTarget(rawTarget);
            if (!resolved) return null;

            const payload = parseComponentClipboardPayload(clipboardPayload);
            let prepared = this.registry.prepare(payload.component, resolved.target.kind);
            if (!prepared.known) {
                throw new Error(`Component type '${payload.component.type || 'unknown'}' is not installed`);
            }
            if (prepared.unsupportedVersion || prepared.errors.length) {
                throw new Error(prepared.errors.map((error) => error.message).join('; '));
            }
            let definition = prepared.definition;
            if (!definition.allowMultiple && resolved.components.some((item) =>
                item?.type === definition.type)) {
                throw new Error(`${definition.displayName} can only be attached once`);
            }

            const properties = cloneJSON(prepared.component.properties, {});
            for (const [key, field] of Object.entries(definition.propertySchema || {})) {
                if (field.type !== 'asset' || !properties[key]) continue;
                properties[key] = await this.grid.modules.get('core.files')?.api
                    ?.prepareManifestForCurrentSpace?.(properties[key]) || properties[key];
            }

            // Asset preparation may cross a permission, layer, registry, or
            // concurrent-edit boundary. Resolve and validate everything again
            // immediately before the single live mutation.
            resolved = this._resolveMutableTarget(resolved.target);
            if (!resolved) return null;
            prepared = this.registry.prepare({
                ...prepared.component,
                properties
            }, resolved.target.kind);
            if (!prepared.known) {
                throw new Error(`Component type '${payload.component.type || 'unknown'}' is not installed`);
            }
            if (prepared.unsupportedVersion || prepared.errors.length) {
                throw new Error(prepared.errors.map((error) => error.message).join('; '));
            }
            definition = prepared.definition;
            if (!definition.allowMultiple && resolved.components.some((item) =>
                item?.type === definition.type)) {
                throw new Error(`${definition.displayName} can only be attached once`);
            }

            const [component] = cloneComponentInstances([prepared.component]);
            const finalPrepared = this.registry.prepare(component, resolved.target.kind);
            if (!finalPrepared.known || finalPrepared.unsupportedVersion || finalPrepared.errors.length) {
                throw new Error(finalPrepared.errors.map((error) => error.message).join('; ')
                    || 'The copied component is not compatible with this target');
            }
            resolved.components.push(finalPrepared.component);
            this.runtime.reconcileTarget(resolved.target);
            this._commitTarget(resolved.target);
            return cloneJSON(finalPrepared.component, null);
        },

        removeComponent(rawTarget, componentId) {
            const resolved = this._resolveMutableTarget(rawTarget);
            if (!resolved) return false;
            const index = resolved.components.findIndex((item) => item?.id === componentId);
            if (index < 0) return false;
            resolved.components.splice(index, 1);
            this.runtime.reconcileTarget(resolved.target);
            this._commitTarget(resolved.target);
            return true;
        },

        moveComponent(rawTarget, componentId, placement = {}) {
            const resolved = this._resolveMutableTarget(rawTarget);
            if (!resolved || typeof componentId !== 'string' || !componentId) return false;
            const sourceIndex = resolved.components.findIndex((item) => item?.id === componentId);
            if (sourceIndex < 0) return false;

            const beforeId = typeof placement?.beforeId === 'string' ? placement.beforeId : null;
            const afterId = typeof placement?.afterId === 'string' ? placement.afterId : null;
            if ((!beforeId && !afterId) || (beforeId && afterId)) return false;
            const anchorId = beforeId || afterId;
            if (anchorId === componentId) return true;
            const anchorIndex = resolved.components.findIndex((item) => item?.id === anchorId);
            if (anchorIndex < 0) return false;

            let destinationIndex = anchorIndex + (afterId ? 1 : 0);
            if (sourceIndex < destinationIndex) destinationIndex--;
            if (destinationIndex === sourceIndex) return true;
            const [component] = resolved.components.splice(sourceIndex, 1);
            resolved.components.splice(destinationIndex, 0, component);
            this.runtime.reconcileTarget(resolved.target);
            this._commitTarget(resolved.target);
            return true;
        },

        setComponentEnabled(rawTarget, componentId, enabled) {
            const resolved = this._resolveMutableTarget(rawTarget);
            const component = resolved?.components.find((item) => item?.id === componentId);
            if (!component) return false;
            const definition = this.registry.get(component.type);
            if (!definition || component.version !== definition.version) return false;
            component.enabled = enabled !== false;
            this.runtime.reconcileTarget(resolved.target);
            this._commitTarget(resolved.target);
            return true;
        },

        async setComponentProperty(rawTarget, componentId, property, value) {
            return await this.api.setComponentProperties(
                rawTarget,
                componentId,
                { [property]: value }
            );
        },

        async setComponentProperties(rawTarget, componentId, updates = {}) {
            let resolved = this._resolveMutableTarget(rawTarget);
            let component = resolved?.components.find((item) => item?.id === componentId);
            if (!component || !updates || typeof updates !== 'object' || Array.isArray(updates)) {
                return false;
            }
            const entries = Object.entries(updates);
            if (!entries.length || entries.some(([property]) =>
                typeof property !== 'string' || !property)) return false;
            const definition = this.registry.get(component.type);
            if (!definition || component.version !== definition.version) return false;
            const preparedUpdates = {};
            for (const [property, value] of entries) {
                const field = definition?.propertySchema?.[property];
                if (!field) return false;
                // Preserve scalar values exactly until validation. JSON
                // cloning would silently turn NaN/Infinity into null, making
                // an invalid numeric batch look like an intentional clear.
                let preparedValue = value && typeof value === 'object'
                    ? cloneJSON(value, value)
                    : value;
                if (field.type === 'asset' && preparedValue) {
                    preparedValue = await this.grid.modules.get('core.files')?.api
                        ?.prepareManifestForCurrentSpace?.(preparedValue) || preparedValue;
                }
                const errors = this.registry.validateProperty(
                    component.type,
                    property,
                    preparedValue
                );
                if (errors.length) {
                    throw new Error(errors.map((error) => error.message).join('; '));
                }
                preparedUpdates[property] = preparedValue;
            }
            resolved = this._resolveMutableTarget(resolved.target);
            component = resolved?.components.find((item) => item?.id === componentId);
            if (!component || component.type !== definition.type
                || component.version !== definition.version) return false;
            const currentProperties = component.properties
                && typeof component.properties === 'object'
                && !Array.isArray(component.properties)
                ? component.properties
                : {};
            // Property schemas validate each edited value in isolation. Run
            // the definition-level validator against the complete candidate
            // before touching the live record as well, because component
            // invariants may depend on multiple fields (for example, a shader
            // body only becomes executable when its preset switches to
            // Custom). This also keeps rejected batches atomic.
            const candidate = {
                ...component,
                properties: {
                    ...currentProperties,
                    ...preparedUpdates
                }
            };
            const componentErrors = this.registry.validate(
                candidate,
                resolved.target.kind
            );
            if (componentErrors.length) {
                throw new Error(componentErrors
                    .map((error) => error.message)
                    .join('; '));
            }
            if (component.properties !== currentProperties) {
                component.properties = currentProperties;
            }
            Object.assign(component.properties, preparedUpdates);
            this.runtime.reconcileTarget(resolved.target);
            this._commitTarget(resolved.target);
            return true;
        },

        validateComponent(component, targetKind = null) {
            return this.registry.validate(component, targetKind);
        },

        getComponentStatus(rawTarget, componentId) {
            const target = normalizeTarget(rawTarget, this.grid);
            return target
                ? this.runtime.getStatus(target, componentId)
                : { state: 'missing', message: 'Target is unavailable' };
        },

        // Alias used by the editor contract and plugin code written against
        // the shorter status name during the initial component rollout.
        getStatus(rawTarget, componentId) {
            return this.api.getComponentStatus(rawTarget, componentId);
        },

        getComponentRuntimeState(rawTarget, componentId) {
            const target = normalizeTarget(rawTarget, this.grid);
            return target ? this.runtime.getEditorState(target, componentId) : null;
        },

        attachObject(object) {
            return this.runtime.attachObject(object);
        },

        detachObject(objectId) {
            return this.runtime.detachObject(objectId);
        },

        reconcileObject(objectOrId) {
            return this.runtime.reconcileObject(objectOrId);
        },

        dispatchObjectEvent(objectId, eventName, payload = {}) {
            return this.runtime.dispatchObjectEvent(objectId, eventName, payload);
        },

        invokeComponentAction(componentId, actionName, args = {}) {
            return this.runtime.invokeComponentAction(componentId, actionName, args);
        },

        getInteraction(objectId) {
            const object = this.grid.modules.get('core.entities')?.api?.get?.(objectId);
            const currentUserId = this.grid.modules.get('core.users')?.api
                ?.getCurrentUser?.()?.publicKey || null;
            return resolveObjectInteraction(object?.data?.components, this.registry, {
                ownerId: object?.data?.owner || null,
                currentUserId
            });
        },

        getResizePolicy(objectId, componentId = null) {
            const object = this.grid.modules.get('core.entities')?.api?.get?.(objectId);
            return resolveObjectResizePolicy(object?.data?.components, this.registry, componentId);
        },

        collectAssetReferences(options = {}) {
            return this.runtime.collectAssetReferences(options);
        },

        cloneComponents(components) {
            return cloneComponentInstances(components);
        }
    }
};
