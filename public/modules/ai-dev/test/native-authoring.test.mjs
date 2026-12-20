// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { createHash } from 'node:crypto';
import aiDev from '../index.js';
import { ComponentRegistry, cloneComponentInstances } from '../../../../src/modules/core/components/ComponentRegistry.js';
import { applyComponentOperations, componentRevision } from '../../../../src/modules/core/components/ComponentTransaction.js';
import { ComponentRuntimeManager } from '../../../../src/modules/core/components/ComponentRuntimeManager.js';
import { Entity } from '../../../../src/modules/core/entities/Entity.js';
import { PermissionManager, PermissionLevel } from '../../../../src/modules/core/permissions/PermissionManager.js';
import { PrefabManager } from '../../../../src/modules/core/inventory/ObjectTemplateManager.js';
import { createTriggerComponentDefinition } from '../../../../src/modules/core/components/builtins/TriggerComponent.js';
import { createInteractionComponentDefinition } from '../../../../src/modules/core/components/builtins/InteractionComponent.js';
import { createStateMachineComponentDefinition } from '../../../../src/modules/core/components/builtins/StateMachineComponent.js';
import { createTransformAnimatorComponentDefinition } from '../../../../src/modules/core/components/builtins/TransformAnimatorComponent.js';
import { createParentAttachmentComponentDefinition } from '../../../../src/modules/core/components/builtins/ParentAttachmentComponent.js';
import { createLightComponentDefinition } from '../../../../src/modules/core/components/builtins/LightComponent.js';
import { createMaterialSurfaceComponentDefinition } from '../../../../src/modules/core/components/builtins/MaterialSurfaceComponent.js';
import { createTimerSequenceComponentDefinition } from '../../../../src/modules/core/components/builtins/TimerSequenceComponent.js';
import { createTimelineComponentDefinition } from '../../../../src/modules/core/components/builtins/TimelineComponent.js';
import { normalizeAnimationClip, normalizeTimelineAsset } from '../../../../src/modules/core/components/AnimationAssets.js';
import { createCorePhysicsModule } from '../../../../src/modules/core/physics/index.js';
import { InventoryManager } from '../../../../src/modules/core/inventory/InventoryManager.js';
import { AgentHost, normalizeAiDevLimits } from '../server/index.js';
import { CodexAppServerAdapter, GRID_SPACE_DYNAMIC_TOOLS } from '../server/CodexAppServerAdapter.js';

const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)); };
test('sandbox and repository guidance reserve external modules for explicit requests', () => {
    const adapter = new CodexAppServerAdapter();
    for (const mode of ['module', 'repo']) {
        const instructions = adapter._threadRuntimeParams({ cwd: '/tmp/native-test', mode }).developerInstructions;
        assert.match(instructions, /[Cc]reate external modules only when explicitly requested/);
        assert.match(instructions, /grid_edit_components/);
    }
});
async function harness(t, { physics: withPhysics = false } = {}) {
    const registry = new ComponentRegistry();
    for (const create of [createTriggerComponentDefinition, createInteractionComponentDefinition,
        createStateMachineComponentDefinition, createTransformAnimatorComponentDefinition,
        createParentAttachmentComponentDefinition, createLightComponentDefinition,
        createMaterialSurfaceComponentDefinition, createTimerSequenceComponentDefinition,
        createTimelineComponentDefinition]) registry.register(create());
    const entities = new Map(), modules = new Map(), undo = [], activeIds = new Set(), spaceComponents = new Map([[0, []], [1, []]]);
    let owner = 'temple-owner', failedObject = null, activeLayer = 0, spaceAccess = true;
    const grid = { modules: { get: id => modules.get(id) || null, emit() {}, on() {} } };
    const add = (id, data = {}, type = 'core:cube') => {
        const object = new Entity(id, type, { name: id, owner: 'temple-owner', components: [], ...data }, grid);
        object.mesh = new THREE.Object3D();
        object.mesh.position.copy(object.position); object.mesh.rotation.copy(object.rotation); object.mesh.scale.copy(object.scale);
        entities.set(id, object); activeIds.add(id); return object;
    };
    const records = target => target.kind === 'space' ? spaceComponents.get(Number(target.id)) : entities.get(target.id).data.components;
    const setRecords = (target, components) => target.kind === 'space' ? spaceComponents.set(Number(target.id), components) : entities.get(target.id).data.components = components;
    const revision = target => componentRevision(records(target));
    let runtime;
    const api = {
        listDefinitions: kind => registry.list(kind), validateComponent: (value, kind) => registry.validate(value, kind),
        getSchemaDiagnostics: (component, options) => registry.diagnostics(component, options),
        registerDefinition: (definition, options) => registry.register(definition, options),
        cloneComponents: value => cloneComponentInstances(value),
        getComponentsWithRevision: target => ({ components: structuredClone(records(target)), revision: revision(target) }),
        getComponentRevision: revision,
        getComponentStatus: (target, id) => runtime.getStatus(target, id),
        async applyComponentTransaction(target, operations, options = {}) {
            assert.equal(options.expectedRevision, revision(target));
            if (options.isCurrent && !options.isCurrent()) throw new Error('Stale context');
            if (failedObject === target.id) throw new Error('simulated durable write failure');
            setRecords(target, applyComponentOperations(records(target), operations, { registry, targetKind: target.kind }));
            if (target.kind === 'object') runtime.reconcileObject(target.id); else runtime.reconcileSpace(Number(target.id));
            return api.getComponentsWithRevision(target);
        },
        async restoreComponentsSnapshot(target, value, options) {
            assert.equal(options.expectedRevision, revision(target));
            if (options.isCurrent && !options.isCurrent()) throw new Error('Stale context');
            setRecords(target, structuredClone(value));
            if (target.kind === 'object') runtime.reconcileObject(target.id); else runtime.reconcileSpace(Number(target.id));
            return true;
        },
        setComponentEnabled(target, id, enabled) {
            const component = records(target)?.find(item => item.id === id);
            if (!component) return false;
            component.enabled = enabled;
            if (target.kind === 'object') runtime.reconcileObject(target.id); else runtime.reconcileSpace(Number(target.id));
            return true;
        },
        invokeComponentAction: (id, action, args) => runtime.invokeComponentAction(id, action, args),
        getSharedPresentationTime: () => ({ time: 0, synchronized: false, source: 'local-fallback' })
    };
    modules.set('core.components', { api });
    modules.set('core.users', { api: { getCurrentUser: () => ({ publicKey: owner }) } });
    modules.set('core.entities', { api: { get: id => entities.get(id), getAll: () => [...entities.values()], getTypes: () => ['core:cube', 'core:group'] } });
    modules.set('core.spaces', { api: { getActiveEntityIds: () => activeIds, getActiveLayer: () => activeLayer,
        getSpaceComponents: id => spaceComponents.get(Number(id)) || [], getLoadedLayerIds: () => [0, 1],
        getContext: () => ({ type: 'personal', owner: 'temple-owner' }), commitEntityTransform: () => true } });
    modules.set('core.permissions', { api: { can: action => owner === 'temple-owner' && (action !== 'space:modify' || spaceAccess) } });
    modules.set('core.storage', { api: { readFile: async () => null, saveFile: async () => true } });
    modules.set('core.files', { api: { hasBlobFor: async () => true, prepareManifestForCurrentSpace: async value => structuredClone(value) } });
    const ui = { runWorldMutation: work => work(),
        inspectActiveWorld: ({ entityId }) => ({ entities: activeIds.has(entityId) ? [{ id: entityId, canModify: owner === 'temple-owner' }] : [] }),
        registerUndo: entry => { undo.push(entry); return true; },
        transformEntity(id, patch) {
            const object = entities.get(id);
            for (const key of ['position', 'rotation', 'scale']) if (patch[key]) {
                object[key].set(patch[key].x, patch[key].y, patch[key].z);
                object.data[key] = structuredClone(patch[key]);
            }
            object.onUpdate(0);
            return { id };
        },
        spawnEntityGraphFromData: async records => {
            const created = records.map(record => add(record.data.id, record.data, record.type));
            for (const object of created) runtime.reconcileObject(object.id);
            return created;
        },
        interactEntity: id => runtime.dispatchObjectEvent(id, 'interact'),
        showNotification() {}
    };
    modules.set('core.ui', { api: ui });
    runtime = new ComponentRuntimeManager(grid, registry, { get: () => null }, { api }, {
        scheduler: { budgets: { frameCpuMs: Infinity, spaceCpuMs: Infinity, componentCpuMs: Infinity } }
    });
    let physics;
    const physicsDisposers = [];
    if (withPhysics) {
        api.registerScheduledTask = options => runtime.registerScheduledTask(options);
        physics = createCorePhysicsModule();
        modules.set('core.physics', physics);
        await physics.onLoad({ ...grid, moduleId: 'core.physics' }, { use: dispose => physicsDisposers.push(dispose) });
    }
    t.after(() => {
        runtime.destroy(); physics?.onUnload();
        for (const dispose of physicsDisposers.reverse()) dispose();
    });
    const prefabs = new PrefabManager(grid); await prefabs.init();
    modules.set('core.inventory', { api: {
        supportsGuardedPrefabCapture: true,
        supportsAuthorizedPrefabCapture: true,
        supportsGuardedPrefabPlacement: true,
        listPrefabs: () => prefabs.list(), createPrefab: (id, name, options) => prefabs.createFromEntity(entities.get(id), name, options),
        instantiatePrefab: (id, position, options) => prefabs.instantiate(id, position, options)
    } });
    const dev = Object.assign({}, aiDev, { grid, sessionOwnerKey: owner, ctx: { signal: new AbortController().signal } });
    const edit = (id, operations) => ({ entityId: id, expectedRevision: revision({ id }), operations });
    const upsert = (componentId, type, properties) => ({ op: 'upsert', componentId, type, properties });
    const spaceEdit = operations => ({ target: { kind: 'space' }, expectedRevision: revision({ kind: 'space', id: String(activeLayer) }), operations });
    return { dev, add, edit, spaceEdit, upsert, entities, runtime, api, undo, modules, activeIds, physics, spaceComponents,
        register: (definition, options) => registry.register(definition, options),
        layer: value => { activeLayer = value; }, spaceAccess: value => { spaceAccess = value; },
        failOn: id => { failedObject = id; }, owner: value => { owner = value; }, prefabs };
}

const bodyRef = (objectId, componentId) => ({ kind: 'component', objectId, componentId });

function externalDefinition({ actions = {}, createRuntime } = {}) {
    return { type: 'ext:test-editor', displayName: 'External editor fixture', version: 1,
        targets: ['object', 'space'], allowMultiple: true,
        defaultProperties: { title: 'Untitled', source: '', configuration: { count: 0 }, asset: null, actions: [] },
        propertySchema: { title: { type: 'string' }, source: { type: 'string', multiline: true },
            configuration: { type: 'struct', fields: { count: { type: 'number', min: 0, max: 20 } } },
            asset: { type: 'asset', required: false }, actions: { type: 'list', items: { type: 'string' } } },
        actions,
        createRuntime: createRuntime || (context => ({ start() { context.setStatus('ready', 'External fixture ready'); } }))
    };
}

test('all registered external components support mixed object/space edits, history and removal after unregister', async t => {
    const h = await harness(t); h.add('object');
    const unregister = h.register(externalDefinition(), { owner: 'ext:test-module' });
    const catalog = (await h.dev._executeSpaceTool('grid_component_catalog', { type: 'ext:test-editor', targetKind: 'space' })).result;
    assert.deepEqual(catalog.types[0].targets, ['object', 'space']);
    assert.equal(catalog.types[0].authorable, true);
    assert.ok(catalog.types[0].properties.source);
    const edits = [h.edit('object', [h.upsert('plugin-object', 'ext:test-editor', {
        title: 'Object title', source: 'Authored source is configuration', actions: ['ordinary external data']
    })]), h.spaceEdit([h.upsert('plugin-space', 'ext:test-editor', { title: 'Space title', configuration: { count: 3 } })])];
    await h.dev._executeSpaceTool('grid_edit_components', { edits, dryRun: true });
    assert.equal(h.spaceComponents.get(0).length, 0);
    h.failOn('0');
    await assert.rejects(h.dev._executeSpaceTool('grid_edit_components', { edits }), /durable write/);
    assert.equal(h.entities.get('object').data.components.length, 0);
    h.failOn(null);
    await h.dev._executeSpaceTool('grid_edit_components', { edits }); await settle();
    const inspected = (await h.dev._executeSpaceTool('grid_inspect_components', { target: { kind: 'space' }, componentId: 'plugin-space' })).result;
    assert.equal(inspected.components[0].properties.title, 'Space title');
    assert.equal(inspected.components[0].status.state, 'ready');
    const object = (await h.dev._executeSpaceTool('grid_inspect_components', { target: { kind: 'object', id: 'object' }, property: 'source' })).result;
    assert.deepEqual(object.components[0].properties, { source: 'Authored source is configuration' });
    await h.undo[0].undo(); assert.equal(h.spaceComponents.get(0).length, 0);
    await h.undo[0].redo(); assert.equal(h.spaceComponents.get(0).length, 1);
    await h.dev._executeSpaceTool('grid_edit_components', { edits: [h.spaceEdit([{ op: 'enable', componentId: 'plugin-space', enabled: false }])] });
    assert.equal(h.spaceComponents.get(0)[0].enabled, false);
    unregister();
    await assert.rejects(h.dev._executeSpaceTool('grid_component_catalog', { type: 'ext:test-editor' }), /not registered/);
    const unavailable = (await h.dev._executeSpaceTool('grid_inspect_components', { target: { kind: 'space' } })).result;
    assert.equal(unavailable.components[0].authorable, false);
    assert.equal(unavailable.components[0].removable, true);
    await h.dev._executeSpaceTool('grid_edit_components', { edits: [h.spaceEdit([{ op: 'remove', componentId: 'plugin-space' }])] });
    assert.equal(h.spaceComponents.get(0).length, 0);
    await h.undo.at(-1).undo(); assert.equal(h.spaceComponents.get(0)[0].type, 'ext:test-editor');
});

test('space authoring enforces target kinds, permissions, layer identity, revisions and same-batch references', async t => {
    const h = await harness(t); h.add('object');
    h.register(externalDefinition(), { owner: 'ext:test-module' });
    h.register({ ...externalDefinition(), type: 'ext:object-only', targets: ['object'] });
    await assert.rejects(h.dev._executeSpaceTool('grid_edit_components', { edits: [h.spaceEdit([h.upsert('wrong', 'ext:object-only', {})])] }), /not registered for this target/);
    const edits = [h.spaceEdit([h.upsert('space-component', 'ext:test-editor', {})])];
    h.spaceAccess(false);
    await assert.rejects(h.dev._executeSpaceTool('grid_edit_components', { edits }), /space:modify/);
    h.spaceAccess(true);
    await assert.rejects(h.dev._executeSpaceTool('grid_inspect_components', { target: { kind: 'space', id: '1' } }), /active editable space/);
    h.layer(-1); await assert.rejects(h.dev._executeSpaceTool('grid_inspect_components', { target: { kind: 'space' } }), /Plaza/); h.layer(0);
    await h.dev._executeSpaceTool('grid_edit_components', { edits });
    await assert.rejects(h.dev._executeSpaceTool('grid_edit_components', { edits }), /Revision conflict/);
    h.layer(1); await assert.rejects(h.undo[0].undo(), /history context/); h.layer(0);
    await h.undo[0].undo();
    h.register({ type: 'ext:reference', version: 1, targets: ['space'], defaultProperties: { target: null },
        propertySchema: { target: { type: 'componentRef', required: true } }, createRuntime: () => ({}) });
    await h.dev._executeSpaceTool('grid_edit_components', { edits: [
        h.spaceEdit([h.upsert('reference', 'ext:reference', { target: bodyRef('object', 'object-component') })]),
        h.edit('object', [h.upsert('object-component', 'ext:test-editor', {})])
    ] });
    await assert.rejects(h.dev._executeSpaceTool('grid_edit_components', { edits: [
        h.spaceEdit([h.upsert('reference', 'ext:reference', { target: bodyRef('object', 'missing') })])
    ] }), /Required reference/);
    const apply = h.api.applyComponentTransaction;
    h.api.applyComponentTransaction = async (...args) => { h.spaceAccess(false); return apply(...args); };
    await assert.rejects(h.dev._executeSpaceTool('grid_edit_components', { edits: [
        h.spaceEdit([h.upsert('reference', 'ext:reference', { target: bodyRef('object', 'object-component') })])
    ] }), /context/);
});

test('catalog sanitizes asset defaults inside property and action schemas', async t => {
    const h = await harness(t);
    const asset = { hash: 'd'.repeat(64), name: '/private/catalog-fixture.png', mimeType: 'image/png',
        size: 12, shareCapability: { grant: 'private-catalog-ticket' }, localPath: '/private/catalog-fixture.png' };
    const definition = externalDefinition({ actions: {
        useAsset: { inputSchema: { type: 'object', properties: { asset: { type: 'object', default: asset } } }, execute() {} }
    } });
    definition.defaultProperties.asset = asset;
    definition.propertySchema.asset.default = asset;
    h.register(definition);
    const catalog = (await h.dev._executeSpaceTool('grid_component_catalog', { type: definition.type })).result;
    assert.doesNotMatch(JSON.stringify(catalog), /private-catalog-ticket|\/private\/catalog-fixture|localPath|shareCapability/);
    const expected = { hash: asset.hash, name: 'catalog-fixture.png', mimeType: asset.mimeType, size: asset.size };
    assert.deepEqual(catalog.types[0].properties.asset.default, expected);
    assert.deepEqual(catalog.types[0].actionDetails.useAsset.argumentSchema.properties.asset.default, expected);
});

test('hash-only typed assets hide private fields while ordinary hash data remains inspectable', async t => {
    const h = await harness(t);
    const asset = { hash: 'd'.repeat(64), referencePath: '/private/hash-only-fixture' };
    const opaqueAsset = { hash: 'e'.repeat(64), privateContext: 'private-opaque-asset-note' };
    const provenance = { hash: 'f'.repeat(64), stage: 'keep this ordinary component data' };
    const definition = externalDefinition({ actions: {
        useAsset: { inputSchema: { type: 'object', properties: { asset: { type: 'object', default: asset } } }, execute() {} }
    } });
    definition.defaultProperties = { ...definition.defaultProperties, asset, assets: [opaqueAsset], provenance };
    definition.propertySchema = { ...definition.propertySchema, asset: { type: 'asset', default: asset },
        assets: { type: 'list', items: { type: 'asset' } }, provenance: { type: 'struct',
            fields: { hash: { type: 'string' }, stage: { type: 'string' } } } };
    h.register(definition);
    h.add('object', { components: [{ id: 'legacy-assets', type: definition.type, version: 1,
        enabled: true, properties: structuredClone(definition.defaultProperties) }] });
    const catalog = (await h.dev._executeSpaceTool('grid_component_catalog', { type: definition.type })).result;
    const inspected = (await h.dev._executeSpaceTool('grid_inspect_components', { entityId: 'object' })).result;
    assert.doesNotMatch(JSON.stringify([catalog, inspected]), /referencePath|\/private\/hash-only|privateContext|private-opaque-asset-note/);
    assert.deepEqual(catalog.types[0].defaults.provenance, provenance);
    assert.deepEqual(inspected.components[0].properties.provenance, provenance);
    assert.deepEqual(inspected.components[0].properties.assets, [{ hash: opaqueAsset.hash, name: 'Asset', mimeType: 'application/octet-stream' }]);
});

test('registered actions work on object and space hosts and reject stale or revoked invocations', async t => {
    const h = await harness(t); h.add('object');
    const calls = [];
    const definition = externalDefinition({ actions: {
        record: { displayName: 'Record value', description: 'Records a small number',
            inputSchema: { type: 'object', properties: { value: { type: 'number' } } },
            validateArgs: args => typeof args.value === 'number' && args.value >= 0,
            execute(runtime, args, context) { calls.push({ target: context.target, value: args.value }); return true; } },
        decline: { execute: () => false }
    } });
    h.register(definition);
    await h.dev._executeSpaceTool('grid_edit_components', { edits: [
        h.edit('object', [h.upsert('action-object', definition.type, {})]), h.spaceEdit([h.upsert('action-space', definition.type, {})])
    ] }); await settle();
    const invoke = async (target, componentId, action, args = {}) => {
        const inspected = (await h.dev._executeSpaceTool('grid_inspect_components', { target })).result;
        return h.dev._executeSpaceTool('grid_component_action', { target, componentId, action, args, expectedRevision: inspected.revision });
    };
    await invoke({ kind: 'object', id: 'object' }, 'action-object', 'record', { value: 4 });
    await invoke({ kind: 'space' }, 'action-space', 'record', { value: 8 });
    assert.deepEqual(calls.map(call => call.value), [4, 8]);
    await assert.rejects(invoke({ kind: 'space' }, 'action-space', 'record', { value: -1 }), /arguments were rejected/);
    await assert.rejects(invoke({ kind: 'space' }, 'action-space', 'decline'), /declined/);
    await assert.rejects(h.dev._executeSpaceTool('grid_component_action', {
        target: { kind: 'space' }, componentId: 'action-space', action: 'record', args: { value: 2 }, expectedRevision: 'old'
    }), /Revision conflict/);
    const action = h.dev._nativeDefinitions().get(definition.type).actions.record;
    action.validateArgs = async () => { h.spaceAccess(false); return true; };
    await assert.rejects(invoke({ kind: 'space' }, 'action-space', 'record', { value: 2 }), /space:modify/);
    assert.equal(calls.length, 2);
});

test('assets discover active space and Inventory files, import workspace bytes, and assign declared asset fields', async t => {
    const h = await harness(t); h.add('object');
    const hash = 'a'.repeat(64), unknown = 'f'.repeat(64);
    const items = [{ hash, name: 'model.glb', mimeType: 'model/gltf-binary', size: 6, cid: 'asset-cid',
        shareCapability: { token: 'PRIVATE CAPABILITY' }, referencePath: '/PRIVATE/PATH', storageKind: 'reference' }];
    const inventory = h.modules.get('core.inventory').api;
    inventory.getItems = path => path.length ? [] : items;
    const manager = new InventoryManager(h.dev.grid); manager.items = items; manager.loaded = true;
    inventory.supportsGuardedAssetImport = true;
    inventory.importAssetFile = (...args) => manager.importAssetFile(...args);
    h.modules.get('core.files').api.storeFile = async file => ({
        hash: createHash('sha256').update(new Uint8Array(await file.arrayBuffer())).digest('hex'),
        name: file.name, mimeType: file.type, size: file.size
    });
    h.modules.get('core.files').api.prepareManifestForCurrentSpace = async manifest => ({ ...manifest, owner: 'temple-owner', shareCapability: { token: 'SIGNED PRIVATE CAPABILITY' } });
    h.dev._request = async (method, args) => method === 'workspace/list'
        ? { files: [{ path: 'generated.txt', size: 11, mimeType: 'text/plain' }] }
        : { path: args.path, name: 'generated.txt', mimeType: 'text/plain', size: 11, source: 'asset bytes' };
    const listed = (await h.dev._executeSpaceTool('grid_assets', { action: 'list' })).result;
    assert.equal(listed.assets[0].manifest.hash, hash);
    assert.doesNotMatch(JSON.stringify(listed), /PRIVATE|shareCapability|referencePath/);
    const workspace = (await h.dev._executeSpaceTool('grid_assets', { action: 'list', source: 'workspace' })).result;
    assert.equal(workspace.files[0].path, 'generated.txt');
    const imported = (await h.dev._executeSpaceTool('grid_assets', { action: 'import', path: 'generated.txt' })).result;
    assert.equal(items.length, 2);
    const selected = (await h.dev._executeSpaceTool('grid_assets', { action: 'get', assetId: imported.assetId })).result;
    assert.equal(selected.manifest.hash, imported.manifest.hash);
    h.register(externalDefinition());
    await h.dev._executeSpaceTool('grid_edit_components', { edits: [
        h.edit('object', [h.upsert('asset-object', 'ext:test-editor', { asset: listed.assets[0].manifest })]),
        h.spaceEdit([h.upsert('asset-space', 'ext:test-editor', { asset: imported.manifest })])
    ] });
    assert.equal(h.entities.get('object').data.components[0].properties.asset.shareCapability.token, 'SIGNED PRIVATE CAPABILITY');
    assert.equal(h.entities.get('object').data.components[0].properties.asset.referencePath, undefined);
    const inspected = (await h.dev._executeSpaceTool('grid_inspect_components', { entityId: 'object' })).result;
    assert.doesNotMatch(JSON.stringify(inspected), /PRIVATE|shareCapability|referencePath/);
    await assert.rejects(h.dev._executeSpaceTool('grid_edit_components', { edits: [
        h.spaceEdit([h.upsert('asset-space', 'ext:test-editor', { asset: { hash: unknown } })])
    ] }), /not available/);
    await assert.rejects(h.dev._executeSpaceTool('grid_edit_components', { dryRun: true, edits: [h.edit('object', [h.upsert('bad-asset-action', 'trigger', {
        actions: [{ type: 'set-property', target: bodyRef('object', 'asset-object'), property: 'asset', value: { hash: unknown } }]
    })])] }), /not available/);
    await assert.rejects(h.dev._executeSpaceTool('grid_assets', { action: 'import', path: '../../private.txt' }), /relative/);
    h.dev._request = async () => { h.dev.ctx.signal.throwIfAborted(); h.owner('other-profile'); return { source: 'asset bytes' }; };
    await assert.rejects(h.dev._executeSpaceTool('grid_assets', { action: 'import', path: 'cancelled.txt' }), /context/);
    assert.equal(items.length, 2);
});

test('imports beyond the Inventory traversal cap remain selectable and assignable while their location is live', async t => {
    const h = await harness(t); h.add('object'); h.register(externalDefinition());
    const items = Array.from({ length: 10000 }, (_, index) => ({
        cid: `existing-${index}`, hash: (index + 1).toString(16).padStart(64, '0'),
        name: `existing-${index}.txt`, mimeType: 'text/plain', size: 1
    }));
    const inventory = h.modules.get('core.inventory').api;
    const manager = new InventoryManager(h.dev.grid); manager.items = items; manager.loaded = true;
    inventory.getItems = path => path.length ? [] : items;
    inventory.supportsGuardedAssetImport = true;
    inventory.importAssetFile = (...args) => manager.importAssetFile(...args);
    h.modules.get('core.files').api.storeFile = async file => ({
        hash: createHash('sha256').update(new Uint8Array(await file.arrayBuffer())).digest('hex'),
        name: file.name, mimeType: file.type, size: file.size
    });
    h.dev._request = async () => ({ path: 'beyond-cap.txt', name: 'beyond-cap.txt', mimeType: 'text/plain', source: 'new imported asset' });
    const imported = (await h.dev._executeSpaceTool('grid_assets', { action: 'import', path: 'beyond-cap.txt' })).result;
    assert.equal(items[10000].cid, imported.cid);
    for (const source of ['all', 'inventory']) {
        const selected = (await h.dev._executeSpaceTool('grid_assets', { action: 'get', source, assetId: imported.assetId })).result;
        assert.equal(selected.manifest.hash, imported.manifest.hash);
    }
    await h.dev._executeSpaceTool('grid_edit_components', { edits: [
        h.edit('object', [h.upsert('imported-asset', 'ext:test-editor', { asset: imported.manifest })])
    ] });
    assert.equal(h.entities.get('object').data.components[0].properties.asset.hash, imported.manifest.hash);
    const outsideFolder = (await h.dev._executeSpaceTool('grid_assets', { action: 'list', source: 'inventory', folder: ['other-folder'] })).result;
    assert.equal(outsideFolder.assets.length, 0, 'remembered locations respect the requested folder');
    await h.dev._executeSpaceTool('grid_edit_components', { edits: [
        h.edit('object', [{ op: 'remove', componentId: 'imported-asset' }])
    ] });
    await manager.removeItems([imported.cid]);
    await assert.rejects(h.dev._executeSpaceTool('grid_assets', { action: 'get', assetId: imported.assetId }), /currently available/);
    await assert.rejects(h.dev._executeSpaceTool('grid_edit_components', { edits: [
        h.edit('object', [h.upsert('removed-asset', 'ext:test-editor', { asset: imported.manifest })])
    ] }), /not available/);
});

test('module default assets are usable and registry/session changes during preparation abort without writes', async t => {
    const h = await harness(t); h.add('object');
    const asset = { hash: 'c'.repeat(64), name: 'module-default.glb', mimeType: 'model/gltf-binary', size: 2 };
    const definition = { ...externalDefinition(), defaultProperties: { ...externalDefinition().defaultProperties, asset } };
    h.register(definition, { owner: 'ext:test-module' });
    const listed = (await h.dev._executeSpaceTool('grid_assets', { action: 'list', source: 'registered' })).result;
    assert.equal(listed.assets[0].manifest.hash, asset.hash);
    const files = h.modules.get('core.files').api, prepare = files.prepareManifestForCurrentSpace;
    files.prepareManifestForCurrentSpace = async manifest => {
        h.register({ ...definition, displayName: 'Replacement definition' }, { owner: 'ext:test-module', replace: true });
        return manifest;
    };
    await assert.rejects(h.dev._executeSpaceTool('grid_edit_components', {
        edits: [h.edit('object', [h.upsert('component', definition.type, {})])]
    }), /context/);
    assert.equal(h.entities.get('object').data.components.length, 0);
    files.prepareManifestForCurrentSpace = async manifest => { h.dev.sessionOwnerKey = null; return manifest; };
    await assert.rejects(h.dev._executeSpaceTool('grid_edit_components', {
        edits: [h.edit('object', [h.upsert('component', definition.type, {})])]
    }), /context/);
    h.dev.sessionOwnerKey = 'temple-owner'; files.prepareManifestForCurrentSpace = prepare;
    await h.dev._executeSpaceTool('grid_edit_components', { edits: [h.edit('object', [h.upsert('component', definition.type, {})])] });
    assert.equal(h.entities.get('object').data.components[0].properties.asset.hash, asset.hash);
});

test('registry catalog pages external definitions and large declarative edits survive the tool transport bounds', async t => {
    const h = await harness(t); h.add('object'); h.register(externalDefinition());
    for (let i = 0; i < 60; i++) h.register({ ...externalDefinition(), type: `ext:catalog-${String(i).padStart(2, '0')}` });
    const seen = new Set(); let after;
    do {
        const page = (await h.dev._executeSpaceTool('grid_component_catalog', { targetKind: 'space', limit: 10, ...(after ? { after } : {}) })).result;
        for (const row of page.types) { assert.equal(row.authorable, true); assert.equal(seen.has(row.type), false); seen.add(row.type); }
        after = page.nextCursor;
    } while (after);
    assert.ok(seen.has('ext:catalog-59'));
    assert.equal((await h.dev._executeSpaceTool('grid_edit_components', { dryRun: true,
        edits: [h.edit('object', [h.upsert('large', 'ext:test-editor', { title: 'x'.repeat(20 * 1024) })])] })).result.valid, true);
    const host = Object.create(AgentHost.prototype), sent = [], responses = [];
    const session = { id: 'session', limits: normalizeAiDevLimits({ maxSpaceActionsPerTurn: 10 }), sockets: new Set() };
    const socket = { readyState: 1, aiSession: session, send: value => sent.push(JSON.parse(value)) }; session.sockets.add(socket);
    const thread = { id: 'thread', sessionId: session.id, controllerSocket: socket, spaceToolCallsByTurn: new Map() };
    Object.assign(host, { threads: new Map([['thread', thread]]), sessions: new Map([[session.id, session]]), pendingSpaceTools: new Map(), adapter: { respond: (id, value) => responses.push(value) } });
    t.after(() => { for (const pending of host.pendingSpaceTools.values()) clearTimeout(pending.timer); });
    for (const [id, length] of [[1, 20 * 1024], [2, 70 * 1024]]) host._queueSpaceToolRequest({ id, params: {
        threadId: thread.id, turnId: 'turn', tool: 'grid_edit_components', arguments: {
            dryRun: true, edits: [h.edit('object', [h.upsert('large', 'ext:test-editor', { title: 'x'.repeat(length) })])]
        }
    } });
    assert.equal(sent.length, 1, '20 KiB reaches the authoring client instead of the old 16 KiB gate');
    assert.equal(responses[0].success, false); assert.match(responses[0].contentItems[0].text, /oversized/);
});

test('native physics discovery, falling body, impulse interaction and recreated runtimes use the real solver', async t => {
    const h = await harness(t, { physics: true });
    for (const type of ['rigid-body', 'physics-collider', 'physics-joint']) {
        const catalog = (await h.dev._executeSpaceTool('grid_component_catalog', { type })).result;
        assert.equal(catalog.authoringVersion, 3);
        assert.equal(catalog.types[0].authorable, true);
        assert.ok(Object.keys(catalog.types[0].properties).length);
    }
    const bodySchema = (await h.dev._executeSpaceTool('grid_component_catalog', { type: 'rigid-body' })).result.types[0];
    assert.equal(bodySchema.properties.initialVelocity.max, 10000);
    assert.deepEqual(Object.keys(bodySchema.actionArguments), ['applyForce', 'applyImpulse', 'wake', 'reset']);
    h.add('ball', { position: { x: 0, y: 4, z: 0 } });
    h.add('button');
    const edits = [h.edit('ball', [
        h.upsert('ball-collider', 'physics-collider', { shape: 'sphere', radius: 0.5 }),
        h.upsert('ball-body', 'rigid-body', { bodyType: 'dynamic', syncSimulation: false })
    ]), h.edit('button', [h.upsert('launch', 'trigger', { actions: [{
        type: 'invoke-component-action', target: bodyRef('ball', 'ball-body'),
        actionName: 'applyImpulse', args: { value: { x: 0, y: 5, z: 0 } }
    }] })])];
    await h.dev._executeSpaceTool('grid_edit_components', { edits, dryRun: true });
    assert.equal(h.physics.world.bodies.has('ball-body'), false);
    await h.dev._executeSpaceTool('grid_edit_components', { edits });
    await settle();
    const snapshot = structuredClone(h.entities.get('ball').data.components);
    for (let i = 0; i < 20; i++) h.runtime.update(1 / 60);
    assert.ok(h.entities.get('ball').position.y < 4);
    const before = h.physics.world.bodies.get('ball-body').velocity.y;
    await h.dev._executeSpaceTool('grid_interact_entity', { entityId: 'button' }); await settle();
    assert.ok(h.physics.world.bodies.get('ball-body').velocity.y > before + 4);
    const inspected = (await h.dev._executeSpaceTool('grid_inspect_components', { entityId: 'ball' })).result;
    assert.ok(inspected.components.every(component => component.authorable && component.status?.state === 'ready'));
    assert.deepEqual(h.entities.get('ball').data.components, snapshot, 'simulation leaves authored configuration unchanged');
    for (let cycle = 0; cycle < 2; cycle++) {
        h.runtime.detachObject('ball');
        assert.equal(h.physics.world.bodies.has('ball-body'), false);
        h.runtime.attachObject(h.entities.get('ball')); await settle();
        assert.ok(h.physics.world.bodies.has('ball-body'));
    }
    await h.undo[0].undo(); await settle();
    assert.equal(h.physics.world.bodies.has('ball-body'), false);
    await h.undo[0].redo(); await settle();
    assert.ok(h.physics.world.bodies.has('ball-body'));
});

test('native physics joints validate the complete batch, rollback, undo, persistence and independent Prefab copies', async t => {
    const h = await harness(t, { physics: true });
    h.add('root', { position: { x: 0, y: 5, z: 0 } }, 'core:group');
    h.add('anchor', { position: { x: 0, y: 5, z: 0 } });
    h.add('link', { position: { x: 0, y: 4, z: 0 } });
    h.add('tip', { position: { x: 0, y: 3, z: 0 } });
    const joint = (id, objectId, componentId) => h.upsert(id, 'physics-joint', {
        jointType: 'distance', bodyB: bodyRef(objectId, componentId), restLength: 1
    });
    const edits = [h.edit('anchor', [
        h.upsert('anchor-parent', 'parent-attachment', { parentObjectId: 'root' }),
        h.upsert('anchor-body', 'rigid-body', { bodyType: 'static' }), joint('upper-joint', 'link', 'link-body')
    ]), h.edit('link', [
        h.upsert('link-parent', 'parent-attachment', { parentObjectId: 'root', localY: -1 }),
        h.upsert('link-body', 'rigid-body', { bodyType: 'dynamic', syncSimulation: false }), joint('lower-joint', 'tip', 'tip-body')
    ]), h.edit('tip', [
        h.upsert('tip-parent', 'parent-attachment', { parentObjectId: 'root', localY: -2 }),
        h.upsert('tip-body', 'rigid-body', { bodyType: 'dynamic', syncSimulation: false }),
        h.upsert('push-chain', 'trigger', { actions: [{
            type: 'invoke-component-action', target: bodyRef('tip', 'tip-body'),
            actionName: 'applyImpulse', args: { value: { x: 2, y: 0, z: 0 } }
        }] })
    ])];
    // The first object references bodies created on later objects in this batch.
    await h.dev._executeSpaceTool('grid_edit_components', { edits, dryRun: true });
    h.failOn('tip');
    await assert.rejects(h.dev._executeSpaceTool('grid_edit_components', { edits }), /durable write failure/);
    assert.equal(h.physics.world.joints.size, 0);
    assert.equal(h.physics.componentBodies.size, 0);
    h.failOn(null);
    await h.dev._executeSpaceTool('grid_edit_components', { edits }); await settle();
    assert.equal(h.physics.world.joints.size, 2);
    await h.dev._executeSpaceTool('grid_interact_entity', { entityId: 'tip' }); await settle();
    for (let i = 0; i < 30; i++) h.runtime.update(1 / 60);
    assert.ok(h.physics.world.bodies.get('tip-body').position.x > 0.1, 'a real impulse moves the connected chain');
    const inspected = (await h.dev._executeSpaceTool('grid_inspect_components', { entityId: 'link' })).result;
    assert.deepEqual(inspected.diagnostics, []);
    assert.equal(inspected.components.find(component => component.type === 'physics-joint').status.state, 'ready');
    for (const id of ['upper-joint', 'lower-joint']) {
        const record = h.physics.world.joints.get(id);
        const a = h.physics.world.bodies.get(record.bodyA), b = h.physics.world.bodies.get(record.bodyB);
        assert.ok(Math.abs(a.position.distanceTo(b.position) - 1) < 0.1);
    }
    await h.undo[0].undo(); await settle(); assert.equal(h.physics.world.joints.size, 0);
    await h.undo[0].redo(); await settle(); assert.equal(h.physics.world.joints.size, 2);
    // JSON is the persisted configuration boundary; reconstruct all transient runtimes.
    for (const id of ['anchor', 'link', 'tip']) {
        h.runtime.detachObject(id);
        h.entities.get(id).data.components = JSON.parse(JSON.stringify(h.entities.get(id).data.components));
    }
    for (const id of ['tip', 'link', 'anchor']) h.runtime.attachObject(h.entities.get(id));
    await settle(); assert.equal(h.physics.world.joints.size, 2);
    const captured = (await h.dev._executeSpaceTool('grid_prefabs', { action: 'capture', entityId: 'root', name: 'Physics chain' })).result;
    assert.equal(captured.externalReferences, 0);
    for (const x of [20, 40]) await h.dev._executeSpaceTool('grid_prefabs', {
        action: 'place', prefabId: captured.id, position: { x, y: 5, z: 0 }
    });
    await settle();
    assert.equal(h.physics.world.joints.size, 6);
    const originalBodies = new Set(['anchor-body', 'link-body', 'tip-body']);
    const usedBodies = new Set();
    for (const joint of h.physics.world.joints.values()) {
        if (['upper-joint', 'lower-joint'].includes(joint.id)) continue;
        assert.equal(originalBodies.has(joint.bodyA) || originalBodies.has(joint.bodyB), false);
        assert.ok(Math.abs(h.physics.world.bodies.get(joint.bodyA).position.x - h.physics.world.bodies.get(joint.bodyB).position.x) < 2,
            'joint endpoints stay within the same copy, rather than linking the copies twenty metres apart');
        usedBodies.add(joint.bodyA); usedBodies.add(joint.bodyB);
    }
    assert.equal(usedBodies.size, 6, 'each copy uses its own three rigid bodies');
});

test('enabled joints require enabled bodies in live and proposed component state', async t => {
    const h = await harness(t, { physics: true }); h.add('a'); h.add('b');
    const body = (id, enabled) => h.edit(id, [{ ...h.upsert(`body-${id}`, 'rigid-body', {}), enabled }]);
    const joint = () => h.edit('a', [h.upsert('joint', 'physics-joint', { bodyB: bodyRef('b', 'body-b') })]);
    for (const disabled of ['a', 'b']) {
        await h.dev._executeSpaceTool('grid_edit_components', { edits: [body('a', disabled !== 'a'), body('b', disabled !== 'b')] });
        await assert.rejects(h.dev._executeSpaceTool('grid_edit_components', { edits: [joint()] }), /enabled rigid-body/);
        assert.equal(h.entities.get('a').data.components.some(component => component.id === 'joint'), false);
    }
    await h.dev._executeSpaceTool('grid_edit_components', { edits: [body('b', true)] });
    await assert.rejects(h.dev._executeSpaceTool('grid_edit_components', { edits: [body('b', false), joint()] }), /enabled rigid-body/);
    assert.equal(h.entities.get('b').data.components[0].enabled, true, 'invalid same-batch body state causes no partial write');
    await h.dev._executeSpaceTool('grid_edit_components', { edits: [joint()] });
    await assert.rejects(h.dev._executeSpaceTool('grid_edit_components', { edits: [body('b', false)] }), /enabled rigid-body/);
    await h.dev._executeSpaceTool('grid_edit_components', { edits: [
        h.edit('a', [{ op: 'enable', componentId: 'joint', enabled: false }]), body('b', false)
    ] });
    await assert.rejects(h.dev._executeSpaceTool('grid_edit_components', { edits: [
        h.edit('a', [{ op: 'enable', componentId: 'joint', enabled: true }])
    ] }), /enabled rigid-body/);
    await h.dev._executeSpaceTool('grid_edit_components', { edits: [body('b', true),
        h.edit('a', [{ op: 'enable', componentId: 'joint', enabled: true }])
    ] });
    await settle(); assert.equal(h.physics.world.joints.size, 1);
});

test('native action lists cannot disable or toggle bodies used by active joints', async t => {
    const h = await harness(t, { physics: true }); h.add('a'); h.add('b'); h.add('switch');
    await h.dev._executeSpaceTool('grid_edit_components', { edits: [
        h.edit('a', [h.upsert('body-a', 'rigid-body', {}), h.upsert('joint', 'physics-joint', { bodyB: bodyRef('b', 'body-b') })]),
        h.edit('b', [h.upsert('body-b', 'rigid-body', {})])
    ] });
    const sources = [
        ['trigger', action => ({ actions: [action] })],
        ['timer-sequence', action => ({ autostart: false, actions: [action] })],
        ['state-machine', action => ({ initialState: 'idle', runInitialActions: false,
            states: [{ name: 'idle', onEnter: [action], onExit: [] }], transitions: [] })]
    ];
    for (const [type, properties] of sources) for (const operation of ['disable-component', 'toggle-component']) {
        for (const id of ['a', 'b']) for (const dryRun of [true, false]) {
            await assert.rejects(h.dev._executeSpaceTool('grid_edit_components', {
                dryRun, edits: [h.edit('switch', [h.upsert('unsafe-action', type, properties({ type: operation, target: bodyRef(id, `body-${id}`) }))])]
            }), /enabled rigid-body/);
        }
    }
    assert.equal(h.undo.length, 1, 'invalid actions create no history or partial writes');
    assert.deepEqual(h.entities.get('switch').data.components, []);
    await settle(); assert.equal(h.physics.world.joints.size, 1);
    await h.dev._executeSpaceTool('grid_edit_components', { edits: [
        h.edit('a', [{ op: 'enable', componentId: 'joint', enabled: false }]),
        h.edit('switch', [h.upsert('safe-action', 'trigger', { actions: [{ type: 'disable-component', target: bodyRef('b', 'body-b') }] })])
    ] });
    await h.dev._executeSpaceTool('grid_interact_entity', { entityId: 'switch' }); await settle();
    assert.equal(h.entities.get('b').data.components[0].enabled, false);
    assert.equal(h.physics.world.joints.size, 0);
});

test('Timeline and source-asset action cues validate targets and bounded physics arguments before editing', async t => {
    const h = await harness(t, { physics: true }); h.add('body'); h.add('sequencer');
    await h.dev._executeSpaceTool('grid_edit_components', { edits: [h.edit('body', [h.upsert('body-component', 'rigid-body', {})])] });
    const track = action => ({ id: 'action-track', kind: 'action', start: 0.1, priority: 0, actions: [action] });
    const timeline = action => normalizeTimelineAsset({ id: 'main', version: 1, duration: 1, tracks: [track(action)] });
    const sources = [
        action => ({ timelineAsset: timeline(action) }),
        action => ({ sourceAssets: { version: 1, clips: [], timelines: [timeline(action)] } }),
        action => ({ sourceAssets: { version: 1, clips: [normalizeAnimationClip({ id: 'source-clip', version: 1,
            duration: 1, events: [{ id: 'event', time: 0.1, name: 'Push', actions: [action] }] })], timelines: [] } })
    ];
    for (const properties of sources) {
        const missing = { type: 'disable-component', target: bodyRef('body', 'missing') };
        const excessive = { type: 'invoke-component-action', target: bodyRef('body', 'body-component'),
            actionName: 'applyImpulse', args: { value: { x: 10001, y: 0, z: 0 } } };
        for (const [action, message] of [[missing, /existing registered component/], [excessive, /bounded value vector/]]) {
            for (const dryRun of [true, false]) await assert.rejects(h.dev._executeSpaceTool('grid_edit_components', {
                dryRun, edits: [h.edit('sequencer', [h.upsert('sequence', 'timeline', properties(action))])]
            }), message);
            const [property, value] = Object.entries(properties(action))[0];
            await assert.rejects(h.dev._executeSpaceTool('grid_edit_components', { dryRun: true, edits: [h.edit('sequencer', [
                h.upsert('sequence', 'timeline', {}), h.upsert('writer', 'trigger', { actions: [{
                    type: 'set-property', target: bodyRef('self', 'sequence'), property, value
                }] })
            ])] }), message);
        }
        const bounded = { ...excessive, args: { value: { x: 10000, y: 0, z: 0 } } };
        assert.equal((await h.dev._executeSpaceTool('grid_edit_components', {
            dryRun: true, edits: [h.edit('sequencer', [h.upsert('sequence', 'timeline', properties(bounded))])]
        })).result.valid, true);
    }
    assert.deepEqual(h.entities.get('sequencer').data.components, []);
    assert.equal(h.undo.length, 1);
});

test('external schema-declared action lists use native link checks at arbitrary nested paths', async t => {
    const h = await harness(t); h.add('source'); h.add('target');
    await h.dev._executeSpaceTool('grid_edit_components', { edits: [h.edit('target', [h.upsert('light', 'light', {})])] });
    h.register({ type: 'ext:nested-actions', version: 1, targets: ['object', 'space'],
        defaultProperties: { settings: { queues: { main: [{ run: [] }] } }, metadata: {} },
        propertySchema: {
            settings: { type: 'struct', fields: { queues: { type: 'map', values: { type: 'list', items: {
                type: 'struct', fields: { run: { type: 'actions' } }
            } } } } }, metadata: { type: 'object' }
        }, createRuntime: () => ({}) });
    const properties = componentId => ({ settings: { queues: { main: [{ run: [{ type: 'toggle-component', target: bodyRef('target', componentId) }] }] } },
        metadata: { actions: [{ type: 'ordinary-data', target: { componentId: 'keep-as-data' } }] } });
    await assert.rejects(h.dev._executeSpaceTool('grid_edit_components', { dryRun: true,
        edits: [h.edit('source', [h.upsert('nested', 'ext:nested-actions', properties('missing'))])]
    }), /existing registered component/);
    await h.dev._executeSpaceTool('grid_edit_components', { edits: [h.edit('source', [h.upsert('nested', 'ext:nested-actions', properties('light'))])] });
    const changeQueue = { type: 'set-property', target: bodyRef('source', 'nested'), property: 'settings', value: properties('missing').settings };
    await assert.rejects(h.dev._executeSpaceTool('grid_edit_components', { dryRun: true,
        edits: [h.edit('source', [h.upsert('nested-write', 'trigger', { actions: [changeQueue] })])]
    }), /existing registered component/);
    assert.equal(h.entities.get('source').data.components[0].properties.metadata.actions[0].type, 'ordinary-data');
    await h.dev._executeSpaceTool('grid_edit_components', { edits: [
        h.edit('target', [h.upsert('target-actions', 'ext:nested-actions', {})])
    ] });
    assert.equal((await h.dev._executeSpaceTool('grid_edit_components', { dryRun: true, edits: [h.edit('source', [
        h.upsert('future-self', 'trigger', { actions: [{ type: 'set-property', target: bodyRef('target', 'target-actions'),
            property: 'settings', value: { queues: { main: [{ run: [{ type: 'toggle-component', target: bodyRef('self', 'light') }] }] } }
        }] })
    ])] })).result.valid, true, 'future self references resolve on the component whose property is being written');
    const diagnostics = h.api.getSchemaDiagnostics;
    h.api.getSchemaDiagnostics = (...args) => { const result = diagnostics(...args); delete result.actionLists; return result; };
    await assert.rejects(h.dev._executeSpaceTool('grid_edit_components', { dryRun: true, edits: [
        h.edit('source', [h.upsert('unsupported-core', 'ext:nested-actions', properties('light'))])
    ] }), /core with schema action discovery/);
});

test('native physics refuses invalid links, foreign targets, unbounded properties and force arguments without writes', async t => {
    const h = await harness(t, { physics: true });
    h.add('a'); h.add('b'); h.add('outside');
    await h.dev._executeSpaceTool('grid_edit_components', { edits: [h.edit('a', [h.upsert('body-a', 'rigid-body', {})])] });
    await h.dev._executeSpaceTool('grid_edit_components', { edits: [h.edit('b', [h.upsert('body-b', 'rigid-body', {})])] });
    const tryJoint = properties => h.dev._executeSpaceTool('grid_edit_components', {
        edits: [h.edit('a', [h.upsert('joint', 'physics-joint', properties)])]
    });
    for (const bodyB of [null, bodyRef('b', 'missing'), bodyRef('b', 'body-a'), bodyRef('a', 'body-a'),
        { ...bodyRef('b', 'body-b'), scope: 'external' }]) await assert.rejects(tryJoint({ bodyB }));
    h.activeIds.delete('b'); await assert.rejects(tryJoint({ bodyB: bodyRef('b', 'body-b') }), /active/); h.activeIds.add('b');
    const inspect = h.modules.get('core.ui').api.inspectActiveWorld;
    h.modules.get('core.ui').api.inspectActiveWorld = args => ({ entities: inspect(args).entities.map(entity => ({ ...entity, canModify: entity.id !== 'b' })) });
    await assert.rejects(tryJoint({ bodyB: bodyRef('b', 'body-b') }), /editable/);
    h.modules.get('core.ui').api.inspectActiveWorld = inspect;
    for (const [type, properties] of [
        ['rigid-body', { mass: -1 }], ['rigid-body', { initialVelocity: { x: 10001, y: 0, z: 0 } }],
        ['physics-joint', { axis: { x: 0, y: 0, z: 0 } }], ['physics-collider', { radius: -1 }],
        ['physics-collider', { shape: 'convex', vertices: Array.from({ length: 129 }, () => ({ x: 0, y: 0, z: 0 })) }],
        ['physics-collider', { vertices: [{ x: 10001, y: 0, z: 0 }] }]
    ]) await assert.rejects(h.dev._executeSpaceTool('grid_edit_components', { edits: [h.edit('outside', [h.upsert('invalid', type, properties)])] }));
    for (const args of [{}, { x: 0, y: 2, z: 0 }, { value: { x: 10001, y: 0, z: 0 } }, { value: { x: 0, y: 2, z: 0 }, extra: true }]) {
        await assert.rejects(h.dev._executeSpaceTool('grid_edit_components', { edits: [h.edit('outside', [h.upsert('trigger', 'trigger', {
            actions: [{ type: 'invoke-component-action', target: bodyRef('b', 'body-b'), actionName: 'applyImpulse', args }]
        })])] }));
    }
    assert.deepEqual(h.entities.get('outside').data.components, []);
    assert.equal(h.undo.length, 2);
    await tryJoint({ bodyB: bodyRef('b', 'body-b') });
    await assert.rejects(h.dev._executeSpaceTool('grid_edit_components', { edits: [h.edit('outside', [h.upsert('bad-retarget', 'trigger', {
        actions: [{ type: 'set-property', target: bodyRef('a', 'joint'), property: 'bodyB', value: bodyRef('a', 'body-a') }]
    })])] }), /distinct/);
    await assert.rejects(h.dev._executeSpaceTool('grid_edit_components', {
        edits: [h.edit('b', [{ op: 'remove', componentId: 'body-b' }])]
    }), /rigid-body/);
    // Restoring an older snapshot must also preserve a joint authored later.
    await assert.rejects(h.undo[1].undo(), /history context/);
    const before = h.api.applyComponentTransaction;
    h.api.applyComponentTransaction = async (...args) => {
        h.activeIds.delete('b'); return before(...args);
    };
    await assert.rejects(h.dev._executeSpaceTool('grid_edit_components', {
        edits: [h.edit('a', [h.upsert('joint', 'physics-joint', { restLength: 2 })])]
    }), /context/);
    h.api.applyComponentTransaction = before; h.activeIds.add('b');
    await h.dev._executeSpaceTool('grid_edit_components', { edits: [
        h.edit('a', [{ op: 'enable', componentId: 'joint', enabled: false }]),
        h.edit('b', [{ op: 'remove', componentId: 'body-b' }])
    ] });
    await assert.rejects(h.dev._executeSpaceTool('grid_edit_components', {
        edits: [h.edit('a', [{ op: 'enable', componentId: 'joint', enabled: true }])]
    }), /rigid-body/);
    await assert.rejects(h.dev._executeSpaceTool('grid_edit_components', { edits: [h.edit('outside', [h.upsert('bad-enable', 'trigger', {
        actions: [{ type: 'enable-component', target: bodyRef('a', 'joint') }]
    })])] }), /rigid-body/);
    await h.dev._executeSpaceTool('grid_edit_components', { edits: [h.edit('outside', [
        { ...h.upsert('staged-joint', 'physics-joint', {}), enabled: false }
    ])] });
});

test('native catalog exposes live schemas/actions and opaque components never reveal source', async t => {
    const h = await harness(t); h.add('object', { components: [{ id: 'script', type: 'behavior', version: 1, properties: { source: 'PRIVATE CODE' } }] });
    const catalog = (await h.dev._executeSpaceTool('grid_component_catalog', { type: 'transform-animator' })).result;
    assert.ok(catalog.types[0].actions.includes('toggle'));
    assert.equal(catalog.primitiveLimits.minimumScale, 0.001);
    const lightCatalog = (await h.dev._executeSpaceTool('grid_component_catalog', { type: 'light' })).result.types[0];
    assert.equal(lightCatalog.properties.intensity.max, 100);
    assert.ok(lightCatalog.properties.lightType.options.some(option => (option.value || option) === 'directional'));
    const inspected = (await h.dev._executeSpaceTool('grid_inspect_components', { entityId: 'object' })).result;
    assert.doesNotMatch(JSON.stringify(inspected), /PRIVATE CODE/);
    assert.equal(inspected.components[0].authorable, false);
    h.add('second');
    const batch = (await h.dev._executeSpaceTool('grid_inspect_components', { entityIds: ['object', 'second'] })).result;
    assert.equal(batch.objects.length, 2); assert.ok(batch.objects.every(object => object.revision));
    assert.doesNotMatch(JSON.stringify(batch), /PRIVATE CODE/);
    await assert.rejects(h.dev._executeSpaceTool('grid_inspect_components', { entityIds: ['object', 'object'] }), /distinct entityIds/);
});

test('native edits preflight references, permissions, revisions, code fields and attachment cycles', async t => {
    const h = await harness(t); h.add('a'); h.add('b');
    const trigger = target => h.upsert('switch', 'trigger', { event: 'interact', audience: 'everyone', actions: [{ type: 'toggle-component', target: { kind: 'component', ...target } }] });
    await assert.rejects(h.dev._executeSpaceTool('grid_edit_components', { edits: [h.edit('a', [trigger({ objectId: 'b', componentId: 'missing' })])] }), /existing registered component/);
    await assert.rejects(h.dev._executeSpaceTool('grid_edit_components', { edits: [h.edit('a', [h.upsert('script', 'behavior', { source: 'x' })])] }), /not registered/);
    await assert.rejects(h.dev._executeSpaceTool('grid_edit_components', { edits: [h.edit('a', [h.upsert('material', 'material-surface', { notADeclaredProperty: 'x' })])] }), /Unsupported authoring arguments/);
    await assert.rejects(h.dev._executeSpaceTool('grid_edit_components', { edits: [h.edit('a', [h.upsert('pa', 'parent-attachment', { parentObjectId: 'b' })]), h.edit('b', [h.upsert('pb', 'parent-attachment', { parentObjectId: 'a' })])] }), /parent cycle/);
    await assert.rejects(h.dev._executeSpaceTool('grid_edit_components', { edits: [h.edit('a', [h.upsert('same-id', 'light', {})]), h.edit('b', [h.upsert('same-id', 'light', {})])] }), /globally unique ID/);
    const stale = h.edit('a', [h.upsert('light', 'light', { intensity: 2 })]); stale.expectedRevision = 'old';
    await assert.rejects(h.dev._executeSpaceTool('grid_edit_components', { edits: [stale] }), /Revision conflict/);
    h.owner('visitor');
    await assert.rejects(h.dev._executeSpaceTool('grid_edit_components', { edits: [h.edit('a', [])] }), /profile/);
    assert.equal(h.undo.length, 0); assert.deepEqual(h.entities.get('a').data.components, []);
});

test('native component batches dry-run without writes, roll back a failed commit, and undo/redo once', async t => {
    const h = await harness(t); h.add('a'); h.add('b');
    const edits = [h.edit('a', [h.upsert('light-a', 'light', { intensity: 2 })]), h.edit('b', [h.upsert('light-b', 'light', { intensity: 2 })])];
    assert.equal((await h.dev._executeSpaceTool('grid_edit_components', { edits, dryRun: true })).result.valid, true);
    assert.equal(h.entities.get('a').data.components.length, 0); assert.equal(h.undo.length, 0);
    h.failOn('b');
    await assert.rejects(h.dev._executeSpaceTool('grid_edit_components', { edits }), /durable write failure/);
    assert.equal(h.entities.get('a').data.components.length, 0); assert.equal(h.undo.length, 0);
    h.failOn(null); await h.dev._executeSpaceTool('grid_edit_components', { edits });
    assert.equal(h.undo.length, 1); await h.undo[0].undo();
    assert.equal(h.entities.get('a').data.components.length, 0); assert.equal(h.entities.get('b').data.components.length, 0);
    await h.undo[0].redo(); assert.equal(h.entities.get('a').data.components.length, 1);
});

test('native IDs cannot collide with loaded inactive objects or space components, including undo', async t => {
    const h = await harness(t); h.add('active'); h.add('inactive');
    await h.dev._executeSpaceTool('grid_edit_components', { edits: [h.edit('inactive', [h.upsert('shared-id', 'light', {})])] });
    h.activeIds.delete('inactive');
    await assert.rejects(h.dev._executeSpaceTool('grid_edit_components', {
        dryRun: true, edits: [h.edit('active', [h.upsert('shared-id', 'light', {})])]
    }), /globally unique ID/);
    Object.assign(h.modules.get('core.spaces').api, {
        getLoadedLayerIds: () => new Set([0, 1]),
        getSpaceComponents: id => id === 1 ? [{ id: 'space-id', type: 'space-lighting' }] : []
    });
    await assert.rejects(h.dev._executeSpaceTool('grid_edit_components', {
        dryRun: true, edits: [h.edit('active', [h.upsert('space-id', 'light', {})])]
    }), /globally unique ID/);
    h.activeIds.add('inactive');
    await h.dev._executeSpaceTool('grid_edit_components', { edits: [h.edit('inactive', [{ op: 'remove', componentId: 'shared-id' }])] });
    const undoRemoval = h.undo.at(-1);
    await h.dev._executeSpaceTool('grid_edit_components', { edits: [h.edit('active', [h.upsert('shared-id', 'light', {})])] });
    await assert.rejects(undoRemoval.undo(), /globally unique ID/);
    assert.equal(h.entities.get('inactive').data.components.length, 0);
});

test('native ID collisions introduced during asynchronous preparation are rejected before applying', async t => {
    const h = await harness(t); h.add('active');
    const apply = h.api.applyComponentTransaction;
    h.api.applyComponentTransaction = async (...args) => {
        h.add('inactive', { components: [{ id: 'light-id', type: 'light', version: 1, properties: {} }] });
        h.activeIds.delete('inactive');
        return await apply(...args);
    };
    await assert.rejects(h.dev._executeSpaceTool('grid_edit_components', {
        edits: [h.edit('active', [h.upsert('light-id', 'light', {})])]
    }), /globally unique ID/);
    assert.equal(h.entities.get('active').data.components.length, 0);
    assert.equal(h.undo.length, 0);
});

test('native action property writes obey the same limits and recursively validate action-valued fields', async t => {
    const h = await harness(t); h.add('switch'); h.add('lantern');
    await h.dev._executeSpaceTool('grid_edit_components', { edits: [h.edit('lantern', [h.upsert('light', 'light', {})])] });
    const set = (objectId, componentId, property, value) => ({
        type: 'set-property', target: { kind: 'component', objectId, componentId }, property, value
    });
    const trigger = actions => h.upsert('switch-trigger', 'trigger', { actions });
    for (const action of [set('lantern', 'light', 'intensity', 101), set('lantern', 'light', 'lightType', 'not-a-light-type')]) {
        await assert.rejects(h.dev._executeSpaceTool('grid_edit_components', {
            dryRun: true, edits: [h.edit('switch', [trigger([action])])]
        }));
    }
    const invalidNested = set('switch', 'switch-trigger', 'actions', [{
        type: 'toggle-component', target: { kind: 'component', objectId: 'lantern', componentId: 'missing' }
    }]);
    await assert.rejects(h.dev._executeSpaceTool('grid_edit_components', {
        dryRun: true, edits: [h.edit('switch', [trigger([invalidNested])])]
    }), /existing registered component/);
    const validNested = set('switch', 'switch-trigger', 'actions', [set('lantern', 'light', 'intensity', 4)]);
    assert.equal((await h.dev._executeSpaceTool('grid_edit_components', {
        dryRun: true, edits: [h.edit('switch', [trigger([validNested])])]
    })).result.valid, true);
});

test('legacy light toggle updates reuse the interaction and preserve its audience', async t => {
    const h = await harness(t); h.add('lantern');
    const first = await h.dev._executeSpaceTool('grid_configure_component', { entityId: 'lantern', type: 'light', properties: { intensity: 2 }, toggleLabel: 'Lantern' });
    const trigger = h.entities.get('lantern').data.components.find(item => item.type === 'trigger'); trigger.properties.audience = 'everyone';
    const second = await h.dev._executeSpaceTool('grid_configure_component', { entityId: 'lantern', componentId: first.result.componentId, type: 'light', properties: { intensity: 3 }, toggleLabel: 'Toggle lantern' });
    assert.equal(first.result.interactionId, second.result.interactionId);
    assert.equal(h.entities.get('lantern').data.components.filter(item => item.type === 'trigger').length, 1);
    assert.equal(h.entities.get('lantern').data.components.find(item => item.type === 'trigger').properties.audience, 'everyone');
});

test('native edits refuse a dependency swap and undo never overwrites a newer edit', async t => {
    const h = await harness(t); h.add('a'); h.add('b');
    const edits = [h.edit('a', [h.upsert('light-a', 'light', { intensity: 2 })]), h.edit('b', [h.upsert('light-b', 'light', { intensity: 2 })])];
    const apply = h.api.applyComponentTransaction;
    h.api.applyComponentTransaction = async (target, operations, options) => {
        h.modules.set('core.components', { api: { ...h.api } });
        return await apply(target, operations, options);
    };
    await assert.rejects(h.dev._executeSpaceTool('grid_edit_components', { edits }), /Stale context/);
    assert.equal(h.entities.get('a').data.components.length, 0);
    h.modules.set('core.components', { api: h.api }); h.api.applyComponentTransaction = apply;
    await h.dev._executeSpaceTool('grid_edit_components', { edits });
    h.entities.get('b').data.components[0].properties.intensity = 8;
    await assert.rejects(h.undo[0].undo(), /conflicts with a newer edit/);
    assert.equal(h.entities.get('a').data.components[0].properties.intensity, 2);
    assert.equal(h.entities.get('b').data.components[0].properties.intensity, 8);
});

test('native batches roll back if undo registration fails or UI changes after the final commit', async t => {
    for (const failure of ['rejected', 'throws', 'reload', 'unavailable']) {
        await t.test(failure, async t => {
            const h = await harness(t); h.add('a'); h.add('b');
            const ui = h.modules.get('core.ui').api;
            const permissions = new PermissionManager(h.dev.grid);
            h.modules.set('core.permissions', { api: { can: (action, options) =>
                permissions.canUser('temple-owner', action, { ...options, levelOverride: PermissionLevel.EDITOR }) } });
            if (failure === 'rejected') ui.registerUndo = () => false;
            if (failure === 'throws') ui.registerUndo = () => { throw new Error('History unavailable'); };
            const apply = h.api.applyComponentTransaction;
            h.api.applyComponentTransaction = async (...args) => {
                const result = await apply(...args);
                if (args[0].id === 'b') {
                    if (failure === 'reload') h.modules.set('core.ui', { api: { ...ui } });
                    if (failure === 'unavailable') h.modules.delete('core.ui');
                }
                return result;
            };
            await assert.rejects(h.dev._executeSpaceTool('grid_edit_components', { edits: [
                h.edit('a', [h.upsert('a-light', 'light', {})]), h.edit('b', [h.upsert('b-light', 'light', {})])
            ] }), error => {
                assert.match(error.message, /undo registration|History unavailable/);
                assert.doesNotMatch(error.message, /rollback could not restore/);
                return true;
            });
            assert.equal(h.entities.get('a').data.components.length, 0);
            assert.equal(h.entities.get('b').data.components.length, 0);
            assert.equal(h.undo.length, 0);
        });
    }
});

test('native batches require undo support before committing but still allow dry runs', async t => {
    const h = await harness(t); h.add('a');
    delete h.modules.get('core.ui').api.registerUndo;
    const edits = [h.edit('a', [h.upsert('a-light', 'light', {})])];
    assert.equal((await h.dev._executeSpaceTool('grid_edit_components', { edits, dryRun: true })).result.valid, true);
    await assert.rejects(h.dev._executeSpaceTool('grid_edit_components', { edits }), /undo is unavailable/);
    assert.equal(h.entities.get('a').data.components.length, 0);
});

test('native undo does not write through a profile change during asynchronous restoration', async t => {
    const h = await harness(t); h.add('a'); h.add('b');
    await h.dev._executeSpaceTool('grid_edit_components', { edits: [
        h.edit('a', [h.upsert('light-a', 'light', {})]), h.edit('b', [h.upsert('light-b', 'light', {})])
    ] });
    const restore = h.api.restoreComponentsSnapshot;
    h.api.restoreComponentsSnapshot = async (...args) => {
        await Promise.resolve();
        h.owner('visitor');
        return await restore(...args);
    };
    await assert.rejects(h.undo.at(-1).undo(), /Stale context/);
    assert.equal(h.entities.get('a').data.components.length, 1);
    assert.equal(h.entities.get('b').data.components.length, 1);
});

test('native Prefab capture cancels if its profile changes and refuses an unguarded older core', async t => {
    const h = await harness(t); h.add('temple', {}, 'core:group');
    h.prefabs._captureThumbnail = async () => { h.owner('visitor'); return null; };
    await assert.rejects(h.dev._executeSpaceTool('grid_prefabs', { action: 'capture', entityId: 'temple', name: 'Temple' }), /cancelled/);
    assert.equal(h.prefabs.list().length, 0);
    h.owner('temple-owner');
    delete h.modules.get('core.inventory').api.supportsGuardedPrefabCapture;
    await assert.rejects(h.dev._executeSpaceTool('grid_prefabs', { action: 'capture', entityId: 'temple', name: 'Temple' }), /core update/);
    h.modules.get('core.inventory').api.supportsGuardedPrefabCapture = true;
    delete h.modules.get('core.inventory').api.supportsAuthorizedPrefabCapture;
    await assert.rejects(h.dev._executeSpaceTool('grid_prefabs', { action: 'capture', entityId: 'temple', name: 'Temple' }), /core update/);
});

test('native Prefab capture checks copy authority for the entire nested assembly', async t => {
    const h = await harness(t);
    const permissions = new PermissionManager(h.dev.grid);
    let level = PermissionLevel.EDITOR;
    h.modules.set('core.permissions', { api: { can: (action, options) =>
        permissions.canUser('temple-owner', action, { ...options, levelOverride: level }) } });
    h.add('temple', {}, 'core:group');
    h.add('hinge', { components: [{ id: 'hinge-parent', type: 'parent-attachment', properties: { parentObjectId: 'temple' } }] }, 'core:group');
    const shutter = h.add('shutter', { owner: 'another-user', mutationAccess: { mode: 'owner' },
        components: [{ id: 'shutter-parent', type: 'parent-attachment', properties: { parentObjectId: 'hinge' } }] });
    let writes = 0, thumbnails = 0;
    h.modules.get('core.storage').api.saveFile = async () => { writes++; return true; };
    h.prefabs._captureThumbnail = async () => { thumbnails++; return null; };
    const capture = () => h.dev._executeSpaceTool('grid_prefabs', { action: 'capture', entityId: 'temple', name: 'Temple' });
    for (const policy of [{ mode: 'owner' }, { mode: 'specific', users: ['other-editor'] }]) {
        shutter.data.mutationAccess = policy;
        await assert.rejects(capture(), /copy permission/);
        assert.equal(h.prefabs.list().length, 0);
        assert.equal(writes, 0); assert.equal(thumbnails, 0);
    }
    // A foreign owner alone does not prohibit copying; honor Grid's actual policy.
    shutter.data.mutationAccess = { mode: 'inherit' };
    assert.equal((await capture()).result.objects, 3);
    shutter.data.mutationAccess = { mode: 'specific', users: ['temple-owner'] };
    assert.equal((await capture()).result.objects, 3);
    // Named Viewer collaborators can modify, but cannot create independent copies.
    level = PermissionLevel.VIEWER;
    await assert.rejects(capture(), /copy permission/);
    level = PermissionLevel.OWNER;
    shutter.data.mutationAccess = { mode: 'owner' };
    assert.equal((await capture()).result.objects, 3);
});

test('Prefab descendant copy permission is rechecked after awaits and in the save queue', async t => {
    const h = await harness(t);
    const permissions = new PermissionManager(h.dev.grid);
    h.modules.set('core.permissions', { api: { can: (action, options) =>
        permissions.canUser('temple-owner', action, { ...options, levelOverride: PermissionLevel.EDITOR }) } });
    h.add('temple', {}, 'core:group');
    const child = h.add('child', { owner: 'another-user', components: [
        { id: 'child-parent', type: 'parent-attachment', properties: { parentObjectId: 'temple' } }
    ] });
    let writes = 0;
    h.modules.get('core.storage').api.saveFile = async () => { writes++; return true; };
    const revoke = () => { child.data.mutationAccess = { mode: 'owner' }; };
    const capture = () => h.dev._executeSpaceTool('grid_prefabs', { action: 'capture', entityId: 'temple', name: 'Temple' });
    h.prefabs._captureThumbnail = async () => { revoke(); return null; };
    await assert.rejects(capture(), /cancelled/);
    assert.equal(h.prefabs.list().length, 0); assert.equal(writes, 0);
    child.data.mutationAccess = { mode: 'inherit' };
    h.prefabs._captureThumbnail = async () => null;
    let release;
    h.prefabs._saving = new Promise(resolve => { release = resolve; });
    // An earlier ordinary write must never serialize a still-pending capture.
    const earlierWrite = h.prefabs._save();
    const pending = capture();
    await settle();
    assert.equal(h.prefabs.list().length, 0, 'pending capture stays out of the shared library');
    revoke(); release();
    await earlierWrite;
    await assert.rejects(pending, /cancelled/);
    assert.equal(h.prefabs.list().length, 0); assert.equal(writes, 1);
});

test('Buddhist temple uses native shutters and a separate lantern switch, including independent Prefab copies', async t => {
    const h = await harness(t);
    for (const id of ['temple', 'hinge', 'shutter', 'handle', 'lantern', 'switch']) h.add(id, {}, ['temple', 'hinge'].includes(id) ? 'core:group' : 'core:cube');
    const attachment = (id, parent, props = {}) => h.upsert(`${id}-parent`, 'parent-attachment', { parentObjectId: parent, ...props });
    const toggle = (id, objectId, componentId, actionName = null) => h.upsert(id, 'trigger', { event: 'interact', audience: 'everyone', prompt: actionName ? 'Open / Close shutters' : 'Toggle prayer hall lantern', actions: [{
        type: actionName ? 'invoke-component-action' : 'toggle-component', target: { kind: 'component', objectId, componentId }, ...(actionName ? { actionName, args: {} } : {})
    }] });
    const edits = [
        h.edit('hinge', [attachment('hinge', 'temple', { localX: -1 }), h.upsert('hinge-motion', 'transform-animator', { rotationY: 90, duration: 0.1, autoplay: false, syncPlayback: false })]),
        h.edit('shutter', [attachment('shutter', 'hinge', { localX: 0.5 }), toggle('shutter-trigger', 'hinge', 'hinge-motion', 'toggle')]),
        h.edit('handle', [attachment('handle', 'hinge', { localX: 0.9 }), toggle('handle-trigger', 'hinge', 'hinge-motion', 'toggle')]),
        h.edit('lantern', [attachment('lantern', 'temple', { localY: 3 }), h.upsert('lantern-light', 'light', { intensity: 4 })]),
        h.edit('switch', [attachment('switch', 'temple', { localX: 2 }), toggle('switch-trigger', 'lantern', 'lantern-light')])
    ];
    await h.dev._executeSpaceTool('grid_edit_components', { edits, dryRun: true });
    await h.dev._executeSpaceTool('grid_edit_components', { edits });
    const light = id => h.entities.get(id).data.components.find(item => item.type === 'light');
    for (let cycle = 0; cycle < 2; cycle++) {
        h.runtime.dispatchObjectEvent('switch', 'interact'); await settle(); assert.equal(light('lantern').enabled, false);
        h.runtime.dispatchObjectEvent('switch', 'interact'); await settle(); assert.equal(light('lantern').enabled, true);
        h.runtime.dispatchObjectEvent('shutter', 'interact'); await settle(); h.runtime.update(0.1);
        assert.ok(Math.abs(h.entities.get('hinge').rotation.y - Math.PI / 2) < 1e-7, 'first toggle opens from the base without jumping');
        h.runtime.dispatchObjectEvent('handle', 'interact'); await settle(); h.runtime.update(0.1);
        assert.ok(Math.abs(h.entities.get('hinge').rotation.y) < 1e-7);
    }
    const captured = (await h.dev._executeSpaceTool('grid_prefabs', { action: 'capture', entityId: 'temple', name: 'Buddhist temple pavilion' })).result;
    assert.equal(captured.objects, 6); assert.equal(captured.externalReferences, 0);
    const placed = (await h.dev._executeSpaceTool('grid_prefabs', { action: 'place', prefabId: captured.id, position: { x: 30, y: 0, z: 0 } })).result;
    const copy = [...h.entities.values()].filter(item => !['temple', 'hinge', 'shutter', 'handle', 'lantern', 'switch'].includes(item.id));
    const copySwitch = copy.find(item => item.data.name === 'switch');
    const copyLantern = copy.find(item => item.data.name === 'lantern');
    h.runtime.dispatchObjectEvent(copySwitch.id, 'interact'); await settle();
    assert.equal(light(copyLantern.id).enabled, false); assert.equal(light('lantern').enabled, true);
    assert.ok(h.entities.get(placed.entityId).position.x === 30);
    await h.dev._executeSpaceTool('grid_transform_entity', { entityId: placed.entityId,
        position: { x: 40, y: 0, z: 0 }, rotation: { x: 0, y: Math.PI / 2, z: 0 }, scale: { x: 2, y: 2, z: 2 } });
    h.runtime.update(0);
    const copyShutter = copy.find(item => item.data.name === 'shutter');
    assert.ok(copyShutter.mesh.position.distanceTo(new THREE.Vector3(40, 0, 1)) < 1e-7,
        'the copied shutter follows the moved, rotated and resized root in its local attachment frame');
    for (const object of copy) h.runtime.detachObject(object.id);
    for (const object of copy) h.runtime.attachObject(object);
    await settle();
    h.runtime.dispatchObjectEvent(copySwitch.id, 'interact'); await settle();
    assert.equal(light(copyLantern.id).enabled, true, 'native links still work after their runtimes are recreated');
    assert.equal(light('lantern').enabled, true, 'the original remains independent after copy reload');
    const inspected = (await h.dev._executeSpaceTool('grid_inspect_components', { entityId: copySwitch.id })).result;
    assert.deepEqual(inspected.diagnostics, []);
    assert.equal(h.entities.get('switch').data.components.some(item => item.type === 'light'), false);
});

test('verification and dry runs remain available after edit exhaustion and share a bounded read budget', t => {
    const host = Object.create(AgentHost.prototype), responses = [], sent = [];
    const session = { id: 'session', limits: normalizeAiDevLimits({ maxSpaceActionsPerTurn: 1 }), sockets: new Set() };
    const socket = { readyState: 1, aiSession: session, send: value => sent.push(JSON.parse(value)) }; session.sockets.add(socket);
    // The user lowered the limit after this turn had already spent two edits.
    const thread = { id: 'thread', sessionId: session.id, controllerSocket: socket, spaceToolCallsByTurn: new Map([['turn', 2]]) };
    Object.assign(host, { threads: new Map([['thread', thread]]), sessions: new Map([[session.id, session]]), pendingSpaceTools: new Map(), adapter: { respond: (id, value) => responses.push(value) } });
    t.after(() => { for (const pending of host.pendingSpaceTools.values()) clearTimeout(pending.timer); });
    for (const [id, tool, args] of [[1, 'grid_inspect_components', { entityId: 'a' }], [2, 'grid_edit_components', { dryRun: true, edits: [] }], [3, 'grid_spawn_primitive', { primitive: 'cube' }],
        [4, 'grid_assets', { action: 'list' }], [5, 'grid_assets', { action: 'get', assetId: 'inventory:hash' }],
        [6, 'grid_assets', { action: 'import', path: 'asset.txt' }], [7, 'grid_component_action', { action: 'pulse' }],
        [8, 'grid_avatar_animations', { action: 'list' }], [9, 'grid_avatar_animations', { action: 'play', animationId: 'custom-test' }],
        [10, 'grid_avatar_animations', { action: 'stop' }]]) {
        host._queueSpaceToolRequest({ id, params: { threadId: 'thread', turnId: 'turn', tool, arguments: args } });
    }
    assert.equal(sent.length, 5); assert.equal(host._spaceToolBudget(thread, session, 'turn').remainingReads, 995);
    assert.equal(responses.length, 5);
    assert.equal(responses[0].success, false); assert.match(responses[0].contentItems[0].text, /Inspection and dry-run/);
    assert.ok(GRID_SPACE_DYNAMIC_TOOLS.some(tool => tool.name === 'grid_edit_components'));
});
