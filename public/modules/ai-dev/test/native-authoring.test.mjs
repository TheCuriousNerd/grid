import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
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
async function harness(t) {
    const registry = new ComponentRegistry();
    for (const create of [createTriggerComponentDefinition, createInteractionComponentDefinition,
        createStateMachineComponentDefinition, createTransformAnimatorComponentDefinition,
        createParentAttachmentComponentDefinition, createLightComponentDefinition,
        createMaterialSurfaceComponentDefinition, createTimerSequenceComponentDefinition]) registry.register(create());
    const entities = new Map(), modules = new Map(), undo = [], activeIds = new Set();
    let owner = 'temple-owner', failedObject = null;
    const grid = { modules: { get: id => modules.get(id) || null, emit() {} } };
    const add = (id, data = {}, type = 'core:cube') => {
        const object = new Entity(id, type, { name: id, owner: 'temple-owner', components: [], ...data }, grid);
        object.mesh = new THREE.Object3D();
        object.mesh.position.copy(object.position); object.mesh.rotation.copy(object.rotation); object.mesh.scale.copy(object.scale);
        entities.set(id, object); activeIds.add(id); return object;
    };
    const revision = target => componentRevision(entities.get(target.id).data.components);
    let runtime;
    const api = {
        listDefinitions: kind => registry.list(kind), validateComponent: (value, kind) => registry.validate(value, kind),
        cloneComponents: value => cloneComponentInstances(value),
        getComponentsWithRevision: target => ({ components: structuredClone(entities.get(target.id).data.components), revision: revision(target) }),
        getComponentRevision: revision,
        getComponentStatus: (target, id) => runtime.getStatus(target, id),
        async applyComponentTransaction(target, operations, options = {}) {
            assert.equal(options.expectedRevision, revision(target));
            if (options.isCurrent && !options.isCurrent()) throw new Error('Stale context');
            if (failedObject === target.id) throw new Error('simulated durable write failure');
            entities.get(target.id).data.components = applyComponentOperations(entities.get(target.id).data.components, operations, { registry, targetKind: 'object' });
            runtime.reconcileObject(target.id);
            return api.getComponentsWithRevision(target);
        },
        async restoreComponentsSnapshot(target, value, options) {
            assert.equal(options.expectedRevision, revision(target));
            if (options.isCurrent && !options.isCurrent()) throw new Error('Stale context');
            entities.get(target.id).data.components = structuredClone(value); runtime.reconcileObject(target.id); return true;
        },
        setComponentEnabled(target, id, enabled) {
            const component = entities.get(target.id)?.data.components.find(item => item.id === id);
            if (!component) return false;
            component.enabled = enabled; runtime.reconcileObject(target.id); return true;
        },
        getSharedPresentationTime: () => ({ time: 0, synchronized: false, source: 'local-fallback' })
    };
    modules.set('core.components', { api });
    modules.set('core.users', { api: { getCurrentUser: () => ({ publicKey: owner }) } });
    modules.set('core.entities', { api: { get: id => entities.get(id), getAll: () => [...entities.values()], getTypes: () => ['core:cube', 'core:group'] } });
    modules.set('core.spaces', { api: { getActiveEntityIds: () => activeIds, getActiveLayer: () => 0, getContext: () => ({ type: 'personal', owner: 'temple-owner' }), commitEntityTransform: () => true } });
    modules.set('core.storage', { api: { readFile: async () => null, saveFile: async () => true } });
    modules.set('core.files', { api: { hasBlobFor: async () => true, prepareManifestForCurrentSpace: async value => structuredClone(value) } });
    const ui = {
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
    t.after(() => runtime.destroy());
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
    return { dev, add, edit, upsert, entities, runtime, api, undo, modules, activeIds,
        failOn: id => { failedObject = id; }, owner: value => { owner = value; }, prefabs };
}

test('native catalog exposes live schemas/actions and opaque components never reveal source', async t => {
    const h = await harness(t); h.add('object', { components: [{ id: 'script', type: 'behavior', version: 1, properties: { source: 'PRIVATE CODE' } }] });
    const catalog = (await h.dev._executeSpaceTool('grid_component_catalog', { type: 'transform-animator' })).result;
    assert.ok(catalog.types[0].actions.includes('toggle'));
    assert.equal(catalog.primitiveLimits.minimumScale, 0.001);
    const lightCatalog = (await h.dev._executeSpaceTool('grid_component_catalog', { type: 'light' })).result.types[0];
    assert.equal(lightCatalog.properties.intensity.max, 20);
    assert.deepEqual(lightCatalog.properties.lightType.options.map(option => option.value || option), ['point', 'spot']);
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
    await assert.rejects(h.dev._executeSpaceTool('grid_edit_components', { edits: [h.edit('a', [trigger({ objectId: 'b', componentId: 'missing' })])] }), /existing supported native component/);
    await assert.rejects(h.dev._executeSpaceTool('grid_edit_components', { edits: [h.edit('a', [h.upsert('script', 'behavior', { source: 'x' })])] }), /not supported/);
    await assert.rejects(h.dev._executeSpaceTool('grid_edit_components', { edits: [h.edit('a', [h.upsert('material', 'material-surface', { shaderFragmentBody: 'x' })])] }), /Unsupported authoring arguments/);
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
    for (const action of [set('lantern', 'light', 'intensity', 100), set('lantern', 'light', 'lightType', 'directional')]) {
        await assert.rejects(h.dev._executeSpaceTool('grid_edit_components', {
            dryRun: true, edits: [h.edit('switch', [trigger([action])])]
        }), /Invalid light\./);
    }
    const invalidNested = set('switch', 'switch-trigger', 'actions', [{
        type: 'toggle-component', target: { kind: 'component', objectId: 'lantern', componentId: 'missing' }
    }]);
    await assert.rejects(h.dev._executeSpaceTool('grid_edit_components', {
        dryRun: true, edits: [h.edit('switch', [trigger([invalidNested])])]
    }), /existing supported native component/);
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
    for (const [id, tool, args] of [[1, 'grid_inspect_components', { entityId: 'a' }], [2, 'grid_edit_components', { dryRun: true, edits: [] }], [3, 'grid_spawn_primitive', { primitive: 'cube' }]]) {
        host._queueSpaceToolRequest({ id, params: { threadId: 'thread', turnId: 'turn', tool, arguments: args } });
    }
    assert.equal(sent.length, 2); assert.equal(host._spaceToolBudget(thread, session, 'turn').remainingReads, 998);
    assert.equal(responses[0].success, false); assert.match(responses[0].contentItems[0].text, /Inspection and dry-run/);
    assert.ok(GRID_SPACE_DYNAMIC_TOOLS.some(tool => tool.name === 'grid_edit_components'));
});
