import assert from 'node:assert/strict';
import test from 'node:test';

import { cloneComponentInstances } from '../src/modules/core/components/ComponentRegistry.js';
import {
    PREFAB_STORE_VERSION,
    PREFAB_DEFINITION_VERSION,
    OBJECT_TEMPLATE_STORE_VERSION,
    canCreatePrefab,
    canCreateObjectTemplate,
    capturePrefab,
    captureObjectTemplate,
    collectPrefabHashes,
    collectTemplateHashes,
    PrefabManager,
    normalizePrefabDefinition,
    ObjectTemplateManager
} from '../src/modules/core/inventory/ObjectTemplateManager.js';
import {
    PrefabPane,
    ObjectTemplatePane
} from '../src/modules/core/inventory/ObjectTemplatePane.js';
import CoreInventory from '../src/modules/core/inventory/index.js';
import {
    Entity,
    normalizeObjectRotationSpeed
} from '../src/modules/core/entities/Entity.js';
import { SpaceManager } from '../src/modules/core/spaces/SpaceManager.js';

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

function entity(overrides = {}) {
    return {
        id: 'object-1',
        type: 'core:cube',
        position: { x: 4, y: 5, z: 6 },
        rotation: { x: 0.1, y: 0.2, z: 0.3 },
        scale: { x: 2, y: 3, z: 4 },
        data: {
            id: 'object-1',
            owner: 'owner-key',
            position: { x: 4, y: 5, z: 6 },
            name: 'Interactive Radio',
            color: 0x123456,
            movementLocked: true,
            components: [
                {
                    id: 'audio',
                    type: 'audio-source',
                    version: 1,
                    enabled: true,
                    properties: {
                        asset: {
                            hash: HASH_A,
                            owner: 'asset-provider',
                            shareCapability: { signature: 'old-space' }
                        }
                    }
                },
                {
                    id: 'trigger',
                    type: 'trigger',
                    version: 1,
                    enabled: true,
                    properties: {
                        actions: [{
                            id: 'external-action',
                            type: 'toggle-audio',
                            target: {
                                objectId: 'other-object',
                                componentId: 'other-audio'
                            }
                        }]
                    }
                }
            ]
        },
        ...overrides
    };
}

test('Prefab names are additive aliases over the version-1 Object Template contract', () => {
    assert.equal(PREFAB_STORE_VERSION, OBJECT_TEMPLATE_STORE_VERSION);
    assert.equal(PrefabManager, ObjectTemplateManager);
    assert.equal(PrefabPane, ObjectTemplatePane);
    assert.equal(canCreatePrefab, canCreateObjectTemplate);
    assert.equal(capturePrefab, captureObjectTemplate);
    assert.equal(collectPrefabHashes, collectTemplateHashes);
});

test('Prefab capture strips world identity and preserves authored configuration', () => {
    const source = entity();
    source.scale.x = 0;
    const before = structuredClone(source.data);
    const template = captureObjectTemplate(source, {
        id: 'template-1',
        now: 1234
    });

    assert.equal(template.id, 'template-1');
    assert.equal(template.name, 'Interactive Radio');
    assert.equal(template.type, 'core:cube');
    assert.deepEqual(template.externalTargets, ['other-object']);
    assert.equal(template.data.id, undefined);
    assert.equal(template.data.owner, undefined);
    assert.deepEqual(template.data.rotation, source.rotation);
    assert.deepEqual(template.data.scale, source.scale);
    assert.equal(template.data.movementLocked, true);
    assert.equal(template.data.components[0].properties.asset.owner, 'asset-provider');
    assert.equal(template.data.components[0].properties.asset.shareCapability, undefined);
    assert.deepEqual(source.data, before, 'capture never mutates the live object');
});

test('Prefab eligibility rejects runtime-owned world objects through both names', () => {
    for (const candidate of [
        entity(),
        entity({ type: 'core:avatar' }),
        entity({ type: 'core:window' }),
        entity({ data: { transient: true } }),
        entity({ data: { generated: true } })
    ]) {
        assert.equal(canCreatePrefab(candidate), canCreateObjectTemplate(candidate));
    }
    assert.equal(canCreatePrefab(entity()), true);
    assert.equal(canCreatePrefab(entity({ type: 'core:avatar' })), false);
    assert.equal(canCreatePrefab(entity({ type: 'core:window' })), false);
    assert.equal(canCreatePrefab(entity({ data: { transient: true } })), false);
    assert.equal(canCreatePrefab(entity({ data: { generated: true } })), false);
});

test('Prefab hash collection includes root, nested, and component assets', () => {
    const value = {
        hash: HASH_A,
        children: [{ properties: { asset: { hash: HASH_B } } }],
        ignored: { hash: 'not-a-hash' }
    };
    const hashes = collectPrefabHashes(value);
    assert.deepEqual([...hashes].sort(), [HASH_A, HASH_B]);
    assert.deepEqual([...collectTemplateHashes(value)].sort(), [...hashes].sort());
});

function managerHarness(stored = null) {
    const calls = { emitted: [], saved: [], spawned: [], graphs: [], prepared: [] };
    const activeIds = new Set();
    const modules = new Map();
    const grid = {
        modules: {
            get(id) { return modules.get(id) || null; },
            emit(name, payload) { calls.emitted.push({ name, payload }); }
        }
    };
    modules.set('core.users', {
        api: { getCurrentUser: () => ({ publicKey: 'user-key-1234567890' }) }
    });
    modules.set('core.storage', {
        api: {
            readFile: async () => stored,
            saveFile: async (name, value) => calls.saved.push({ name, value })
        }
    });
    modules.set('core.files', {
        api: {
            hasBlobFor: async () => true,
            prepareManifestForCurrentSpace: async (data) => {
                calls.prepared.push(structuredClone(data));
                return structuredClone(data);
            }
        }
    });
    modules.set('core.components', {
        api: {
            cloneComponents: (components) => cloneComponentInstances(components),
            listDefinitions: () => []
        }
    });
    modules.set('core.entities', {
        api: {
            getTypes: () => ['core:cube'],
            get: () => null,
            getAll: () => []
        }
    });
    modules.set('core.spaces', {
        api: { getActiveEntityIds: () => activeIds }
    });
    modules.set('core.ui', {
        api: {
            spawnEntityFromData: async (type, data, label) => {
                calls.spawned.push({ type, data: structuredClone(data), label });
                return { id: 'spawned-object', type, data };
            },
            spawnEntityGraphFromData: async (records, label) => {
                calls.graphs.push({ records: structuredClone(records), label });
                return records.map((record) => ({
                    id: record.data.id,
                    type: record.type,
                    data: record.data
                }));
            },
            showNotification() {}
        }
    });
    return { grid, calls, activeIds, modules };
}

test('Prefab manager persists per user and instantiates through the undoable UI path', async () => {
    const { grid, calls } = managerHarness();
    const manager = new ObjectTemplateManager(grid);
    await manager.init();
    const source = entity();
    // Make the dependency self-contained for this instantiation assertion.
    source.data.components[1].properties.actions[0].target.objectId = 'self';
    source.data.components[1].properties.actions[0].target.componentId = 'audio';
    const template = await manager.createFromEntity(source);

    assert.equal(calls.saved.length, 1);
    assert.match(calls.saved[0].name, /^object_templates_userkey123456789/);
    assert.deepEqual(calls.emitted.map(({ name }) => name), [
        'prefabs:changed',
        'templates:changed'
    ]);
    assert.equal(manager.prefabs, manager.templates);

    const spawned = await manager.instantiate(template.id, { x: 8, y: 1, z: -2 });
    assert.equal(spawned.id, 'spawned-object');
    assert.equal(calls.spawned.length, 1);
    assert.equal(calls.spawned[0].label, 'place prefab');
    assert.deepEqual(calls.spawned[0].data.position, { x: 8, y: 1, z: -2 });
    assert.equal(calls.spawned[0].data.owner, undefined);
    const cloned = calls.spawned[0].data.components;
    assert.notEqual(cloned[0].id, 'audio');
    assert.equal(cloned[1].properties.actions[0].target.componentId, cloned[0].id);
    assert.notEqual(cloned[1].properties.actions[0].id, 'external-action');
    assert.equal(calls.prepared.length, 1);
    assert.equal(manager.get(template.id).data.components[0].id, 'audio',
        'instantiation does not mutate the stored archetype');
});

test('Prefab manager loads and rewrites the legacy store without changing its shape', async () => {
    const stored = {
        version: 1,
        templates: [{
            version: 1,
            id: 'template-1',
            name: 'Lamp',
            type: 'core:cube',
            createdAt: 123,
            updatedAt: 123,
            externalTargets: [],
            data: { components: [] }
        }]
    };
    const { grid, calls } = managerHarness(stored);
    const manager = new PrefabManager(grid);
    await manager.init();

    assert.deepEqual(manager.list(), stored.templates);
    assert.equal(await manager.rename('template-1', 'Desk Lamp'), true);
    assert.equal(calls.saved.length, 1);
    assert.match(calls.saved[0].name, /^object_templates_userkey123456789/);
    assert.equal(calls.saved[0].value.version, 1);
    assert.equal(Object.hasOwn(calls.saved[0].value, 'prefabs'), false);
    assert.equal(calls.saved[0].value.templates[0].id, 'template-1');
    assert.equal(calls.saved[0].value.templates[0].name, 'Desk Lamp');
    assert.equal(calls.saved[0].value.templates[0].createdAt, 123);
    assert.deepEqual(calls.emitted.map(({ name }) => name), [
        'prefabs:changed',
        'templates:changed'
    ]);
});

function hierarchyEntity(id, name, {
    position = { x: 0, y: 0, z: 0 },
    rotation = { x: 0, y: 0, z: 0 },
    scale = { x: 1, y: 1, z: 1 },
    components = []
} = {}) {
    return {
        id,
        type: 'core:cube',
        position,
        rotation,
        scale,
        data: { id, name, components }
    };
}

test('multi-object Prefabs capture a parent-first local graph and keep a rollback-safe projection', async () => {
    const root = hierarchyEntity('root-object', 'Robot', {
        position: { x: 4, y: 1, z: -2 },
        components: [{
            id: 'root-audio',
            type: 'audio-source',
            version: 1,
            enabled: true,
            properties: { asset: { hash: HASH_A, shareCapability: { stale: true } } }
        }]
    });
    const child = hierarchyEntity('child-object', 'Robot Arm', {
        components: [{
            id: 'child-parent',
            type: 'parent-attachment',
            version: 1,
            enabled: true,
            properties: {
                parentObjectId: root.id,
                localX: 2,
                localY: 0.5,
                localZ: 0,
                localRotationX: 0,
                localRotationY: 0,
                localRotationZ: 0,
                localScaleX: 1,
                localScaleY: 1,
                localScaleZ: 1
            }
        }, {
            id: 'child-trigger',
            type: 'trigger',
            version: 1,
            enabled: true,
            properties: {
                actions: [{
                    id: 'internal-action',
                    type: 'toggle-audio',
                    target: { objectId: root.id, componentId: 'root-audio' }
                }, {
                    id: 'external-action',
                    type: 'toggle-audio',
                    target: { objectId: 'outside-object', componentId: 'outside-audio' }
                }]
            }
        }]
    });
    const { grid, calls, activeIds, modules } = managerHarness();
    const live = new Map([[root.id, root], [child.id, child]]);
    activeIds.add(root.id);
    activeIds.add(child.id);
    modules.set('core.entities', {
        api: {
            getTypes: () => ['core:cube'],
            get: (id) => live.get(id) || null,
            getAll: () => [...live.values()]
        }
    });

    const manager = new PrefabManager(grid);
    await manager.init();
    const prefab = await manager.createFromEntity(root);

    assert.equal(prefab.version, PREFAB_DEFINITION_VERSION);
    assert.equal(prefab.preview.objectCount, 2);
    assert.equal(prefab.rootNodeId, 'node-1');
    assert.deepEqual(prefab.nodes.map(({ id, parentNodeId }) => ({ id, parentNodeId })), [
        { id: 'node-1', parentNodeId: null },
        { id: 'node-2', parentNodeId: 'node-1' }
    ]);
    assert.equal(prefab.nodes[0].data.components[0].properties.asset.shareCapability, undefined);
    const childComponents = prefab.nodes[1].data.components;
    assert.equal(childComponents[0].properties.parentObjectId, 'node-1');
    assert.equal(childComponents[1].properties.actions[0].target.objectId, 'node-1');
    assert.equal(childComponents[1].properties.actions[1].target.objectId, 'outside-object');
    assert.deepEqual(prefab.externalTargets, ['outside-object']);
    assert.equal(prefab.nodes[1].transform.position.x, 2);
    assert.equal(root.data.components[0].properties.asset.shareCapability.stale, true,
        'capture does not mutate the live source graph');

    const payload = calls.saved.at(-1).value;
    assert.equal(payload.version, OBJECT_TEMPLATE_STORE_VERSION);
    assert.equal(payload.prefabsVersion, PREFAB_DEFINITION_VERSION);
    assert.equal(payload.prefabs[0].nodes.length, 2);
    assert.equal(payload.templates[0].version, 1);
    assert.equal(payload.templates[0].type, 'core:cube');
    assert.equal(payload.templates[0].data.components.some((component) =>
        component.type === 'parent-attachment'), false);

    const reloadState = CoreInventory.onUnload.call({
        window: { destroy() {} },
        manager: { items: [], prefs: {}, destroy() {} },
        templateManager: manager
    }, null, { reloading: true });
    assert.equal(reloadState.prefabs[0].version, PREFAB_DEFINITION_VERSION);
    assert.equal(reloadState.templates[0].version, 1,
        'a rollback core.inventory module receives the root-only projection');
});

test('multi-object Prefab placement remaps the complete graph before one atomic UI operation', async () => {
    const root = hierarchyEntity('root-object', 'Console', {
        components: [{
            id: 'root-audio', type: 'audio-source', version: 1, enabled: true,
            properties: { asset: { hash: HASH_A } }
        }, {
            id: 'root-sign', type: 'text-sign', version: 1, enabled: true,
            properties: { text: 'node-1' }
        }]
    });
    const child = hierarchyEntity('child-object', 'Button', {
        components: [{
            id: 'child-parent', type: 'parent-attachment', version: 1, enabled: true,
            properties: {
                parentObjectId: root.id,
                localX: 1, localY: 0, localZ: 0,
                localRotationX: 0, localRotationY: 0, localRotationZ: 0,
                localScaleX: 1, localScaleY: 1, localScaleZ: 1
            }
        }, {
            id: 'child-trigger', type: 'trigger', version: 1, enabled: true,
            properties: { actions: [{
                id: 'action-1', type: 'toggle-audio',
                target: { objectId: root.id, componentId: 'root-audio' }
            }, {
                id: 'action-2', type: 'toggle-audio',
                target: { objectId: 'outside-object', componentId: 'outside-audio' }
            }] }
        }, {
            id: 'extension-links', type: 'ext:links', version: 1, enabled: true,
            properties: {
                internalObject: root.id,
                externalObject: 'outside-object'
            }
        }]
    });
    const { grid, calls, activeIds, modules } = managerHarness();
    const live = new Map([[root.id, root], [child.id, child]]);
    activeIds.add(root.id);
    activeIds.add(child.id);
    modules.set('core.entities', {
        api: {
            getTypes: () => ['core:cube'],
            get: (id) => live.get(id) || null,
            getAll: () => [...live.values()]
        }
    });
    modules.set('core.components', {
        api: {
            listDefinitions: () => [{
                type: 'ext:links',
                propertySchema: {
                    internalObject: { type: 'objectRef' },
                    externalObject: { type: 'objectRef' }
                }
            }]
        }
    });
    const manager = new PrefabManager(grid);
    await manager.init();
    const prefab = await manager.createFromEntity(root);
    assert.equal(prefab.nodes[0].data.components[1].properties.text, 'node-1');
    assert.ok(prefab.internalReferences.some((reference) =>
        reference.nodeId === 'node-2'
        && reference.targetNodeId === 'node-1'
        && reference.path.at(-1) === 'internalObject'));
    // The definition can disappear after capture. Recorded internal and
    // external reference paths still make placement deterministic.
    modules.set('core.components', { api: { listDefinitions: () => [] } });

    const firstRoot = await manager.instantiate(prefab.id, { x: 10, y: 2, z: 3 });
    assert.equal(calls.graphs.length, 1);
    assert.equal(calls.graphs[0].label, 'place prefab');
    const first = calls.graphs[0].records;
    assert.equal(firstRoot.id, first[0].data.id);
    assert.deepEqual(first[0].data.position, { x: 10, y: 2, z: 3 });
    assert.equal(first[0].data.components[1].properties.text, 'node-1',
        'ordinary component strings that equal a local node ID remain unchanged');
    assert.equal(first[1].data.components[0].properties.parentObjectId, first[0].data.id);
    const rootComponentId = first[0].data.components[0].id;
    const actions = first[1].data.components[1].properties.actions;
    assert.equal(actions[0].target.objectId, first[0].data.id);
    assert.equal(actions[0].target.componentId, rootComponentId);
    assert.notEqual(actions[0].id, 'action-1');
    assert.equal(actions[1].target.objectId, 'outside-object');
    assert.equal(actions[1].target.componentId, 'outside-audio');
    const extensionLinks = first[1].data.components[2].properties;
    assert.equal(extensionLinks.internalObject, first[0].data.id);
    assert.equal(extensionLinks.externalObject, 'outside-object');

    await manager.instantiate(prefab.id, { x: -4, y: 1, z: 8 });
    const second = calls.graphs[1].records;
    assert.equal(new Set([...first, ...second].map((record) => record.data.id)).size, 4);
    assert.notEqual(second[0].data.components[0].id, rootComponentId);
    assert.notEqual(
        second[1].data.components[1].properties.actions[0].id,
        actions[0].id
    );

    await manager.instantiate(prefab.id, null, { externalPolicy: 'clear' });
    const clearedActions = calls.graphs[2].records[1]
        .data.components[1].properties.actions;
    assert.equal(clearedActions[1].target.objectId, '');
    assert.equal(
        calls.graphs[2].records[1].data.components[2].properties.externalObject,
        ''
    );

    await manager.instantiate(prefab.id, null, {
        externalPolicy: 'resolve',
        externalResolutions: { 'outside-object': 'destination-object' }
    });
    const resolvedChild = calls.graphs[3].records[1].data;
    assert.equal(
        resolvedChild.components[1].properties.actions[1].target.objectId,
        'destination-object'
    );
    assert.equal(
        resolvedChild.components[2].properties.externalObject,
        'destination-object'
    );

    modules.set('core.files', {
        api: {
            hasBlobFor: async () => false,
            prepareManifestForCurrentSpace: async (data) => structuredClone(data)
        }
    });
    await assert.rejects(manager.instantiate(prefab.id), /missing 1 referenced asset/);
    assert.equal(calls.graphs.length, 4, 'asset preflight leaves no partial graph');

    modules.set('core.entities', {
        api: { getTypes: () => [], get: () => null, getAll: () => [] }
    });
    await assert.rejects(manager.instantiate(prefab.id), /is not installed/);
    assert.equal(calls.graphs.length, 4, 'type preflight leaves no partial graph');
});

test('rich Prefab payloads honor rollback-build edits and deletes from the legacy projection', async () => {
    const root = hierarchyEntity('root-object', 'Machine');
    const child = hierarchyEntity('child-object', 'Part', {
        components: [{
            id: 'parent', type: 'parent-attachment', version: 1, enabled: true,
            properties: {
                parentObjectId: root.id,
                localX: 0, localY: 1, localZ: 0,
                localRotationX: 0, localRotationY: 0, localRotationZ: 0,
                localScaleX: 1, localScaleY: 1, localScaleZ: 1
            }
        }]
    });
    const harness = managerHarness();
    const live = new Map([[root.id, root], [child.id, child]]);
    harness.activeIds.add(root.id);
    harness.activeIds.add(child.id);
    harness.modules.set('core.entities', {
        api: {
            getTypes: () => ['core:cube'],
            get: (id) => live.get(id) || null,
            getAll: () => [...live.values()]
        }
    });
    const manager = new PrefabManager(harness.grid);
    await manager.init();
    await manager.createFromEntity(root);
    const stored = structuredClone(harness.calls.saved.at(-1).value);

    const loadedHarness = managerHarness(stored);
    const loaded = new PrefabManager(loadedHarness.grid);
    await loaded.init();
    assert.equal(loaded.list()[0].version, PREFAB_DEFINITION_VERSION);

    stored.templates[0].name = 'Renamed by rollback build';
    stored.templates[0].updatedAt = stored.prefabs[0].updatedAt + 1;
    const editedHarness = managerHarness(stored);
    const edited = new PrefabManager(editedHarness.grid);
    await edited.init();
    assert.equal(edited.list()[0].version, 1);
    assert.equal(edited.list()[0].name, 'Renamed by rollback build');

    stored.templates = [];
    const deletedHarness = managerHarness(stored);
    const deleted = new PrefabManager(deletedHarness.grid);
    await deleted.init();
    assert.deepEqual(deleted.list(), []);
});

test('Prefab definition validation rejects child-before-parent and cyclic graphs', () => {
    const node = (id, parentNodeId) => ({
        id,
        type: 'core:cube',
        parentNodeId,
        transform: {
            position: { x: 0, y: 0, z: 0 },
            rotation: { x: 0, y: 0, z: 0 },
            scale: { x: 1, y: 1, z: 1 }
        },
        data: {}
    });
    assert.equal(normalizePrefabDefinition({
        version: PREFAB_DEFINITION_VERSION,
        id: 'bad-order',
        rootNodeId: 'root',
        nodes: [node('child', 'root'), node('root', null)]
    }), null);
    assert.equal(normalizePrefabDefinition({
        version: PREFAB_DEFINITION_VERSION,
        id: 'cycle',
        rootNodeId: 'root',
        nodes: [node('root', null), node('a', 'b'), node('b', 'a')]
    }), null);
});

test('Prefab hot-reload state accepts both names and retains the rollback key', async () => {
    const record = {
        version: 1,
        id: 'prefab-1',
        name: 'Lamp',
        type: 'core:cube',
        createdAt: 123,
        updatedAt: 123,
        externalTargets: [],
        data: { components: [] }
    };
    const { grid } = managerHarness();
    const manager = new PrefabManager(grid);
    await manager.init({ prefabs: [record] });
    assert.deepEqual(manager.list(), [record]);

    const prefabs = manager.prefabs;
    const context = {
        window: { destroy() {} },
        manager: { items: [], prefs: {}, destroy() {} },
        templateManager: manager
    };
    const state = CoreInventory.onUnload.call(context, null, { reloading: true });
    assert.equal(state.prefabs, prefabs);
    assert.equal(state.templates, prefabs,
        'the legacy key remains available if a reload rolls back to older code');

    const legacyManager = new PrefabManager(grid);
    await legacyManager.init({ templates: [record] });
    assert.deepEqual(legacyManager.list(), [record]);
});

test('Prefab inventory APIs are preferred names and legacy APIs forward to them', async () => {
    const calls = [];
    const source = entity();
    const context = {
        grid: {
            modules: {
                get: (id) => id === 'core.entities'
                    ? { api: { get: (entityId) => entityId === source.id ? source : null } }
                    : null
            }
        },
        window: {
            open: (tab) => calls.push(['open', tab])
        },
        templateManager: {
            createFromEntity: async (value, name) => {
                calls.push(['create', value.id, name]);
                return { id: 'prefab-1', name };
            },
            instantiate: async (...args) => {
                calls.push(['instantiate', ...args]);
                return { id: 'placed-1' };
            },
            list: () => [{ id: 'prefab-1' }],
            rename: async (...args) => calls.push(['rename', ...args]) && true,
            remove: async (...args) => calls.push(['remove', ...args]) && true,
            canCapture: (value) => value === source
        },
        api: {}
    };
    for (const method of [
        'openPrefabs', 'createPrefab', 'instantiatePrefab', 'listPrefabs',
        'renamePrefab', 'removePrefab', 'canCreatePrefab',
        'openTemplates', 'createObjectTemplate', 'instantiateObjectTemplate',
        'listObjectTemplates', 'renameObjectTemplate', 'removeObjectTemplate',
        'canCreateObjectTemplate'
    ]) context.api[method] = CoreInventory.api[method].bind(context);

    context.api.openPrefabs();
    context.api.openTemplates();
    assert.deepEqual(calls.splice(0), [['open', 'templates'], ['open', 'templates']],
        'both APIs retain the rollback-safe version-1 window parameter');

    assert.deepEqual(await context.api.createPrefab(source.id, 'Radio'), {
        id: 'prefab-1', name: 'Radio'
    });
    assert.deepEqual(await context.api.createObjectTemplate(source.id, 'Legacy Radio'), {
        id: 'prefab-1', name: 'Legacy Radio'
    });
    await context.api.instantiatePrefab('prefab-1', { x: 1, y: 2, z: 3 });
    await context.api.instantiatePrefab('prefab-1', null, { externalPolicy: 'clear' });
    await context.api.instantiateObjectTemplate('prefab-1');
    assert.deepEqual(context.api.listPrefabs(), context.api.listObjectTemplates());
    assert.equal(await context.api.renamePrefab('prefab-1', 'Lamp'), true);
    assert.equal(await context.api.renameObjectTemplate('prefab-1', 'Legacy Lamp'), true);
    assert.equal(await context.api.removePrefab('prefab-1'), true);
    assert.equal(await context.api.removeObjectTemplate('prefab-1'), true);
    assert.equal(context.api.canCreatePrefab(source), true);
    assert.equal(context.api.canCreateObjectTemplate(source), true);

    assert.deepEqual(calls, [
        ['create', source.id, 'Radio'],
        ['create', source.id, 'Legacy Radio'],
        ['instantiate', 'prefab-1', { x: 1, y: 2, z: 3 }],
        ['instantiate', 'prefab-1', null, { externalPolicy: 'clear' }],
        ['instantiate', 'prefab-1', null],
        ['rename', 'prefab-1', 'Lamp'],
        ['rename', 'prefab-1', 'Legacy Lamp'],
        ['remove', 'prefab-1'],
        ['remove', 'prefab-1']
    ]);
});

test('Prefab pane coalesces concurrent placement requests for one card', async () => {
    let placements = 0;
    let finishPlacement;
    const manager = {
        instantiate: async () => {
            placements++;
            return await new Promise((resolve) => { finishPlacement = resolve; });
        }
    };
    const grid = {
        modules: {
            get: () => ({ api: { showNotification() {} } })
        }
    };
    const pane = new PrefabPane(grid, manager);
    const template = { id: 'template-1', name: 'Lamp' };

    const first = pane._place(template);
    const second = pane._place(template);
    assert.equal(placements, 1);
    finishPlacement({ id: 'placed-lamp' });
    await Promise.all([first, second]);

    await Promise.resolve();
    const third = pane._place(template);
    assert.equal(placements, 2, 'a later deliberate placement still works');
    finishPlacement({ id: 'second-lamp' });
    await third;
});

test('Spinner keeps its legacy tumble while Rotate uses authored Y-axis speed', () => {
    const spinner = new Entity('spinner', 'core:cube', {
        animate: true,
        rotationSpeed: 90
    }, { modules: { get: () => null } });
    spinner.onUpdate(1);
    assert.equal(spinner.rotation.x, 1);
    assert.equal(spinner.rotation.y, 1);

    const rotator = new Entity('rotator', 'core:cube', {
        rotate: true,
        rotationSpeed: 90
    }, { modules: { get: () => null } });
    rotator.onUpdate(1);
    assert.equal(rotator.rotation.x, 0);
    assert.ok(Math.abs(rotator.rotation.y - Math.PI / 2) < 1e-8);
    assert.equal(normalizeObjectRotationSpeed(-10), 0);
    assert.equal(normalizeObjectRotationSpeed(5000), 1440);
    assert.equal(normalizeObjectRotationSpeed('bad'), 60);

    const flattened = new Entity('flat', 'core:cube', {
        scale: { x: 0, y: 2, z: 0 }
    }, { modules: { get: () => null } });
    assert.deepEqual(flattened.scale.toArray(), [0, 2, 0],
        'template placement preserves deliberately flattened axes');
});

test('generic rotation settings participate in multiplayer property patches', () => {
    const manager = new SpaceManager({ modules: { get: () => null } });
    const source = {
        type: 'core:cube',
        data: { animate: true, rotate: true, rotationSpeed: 135, movementLocked: true, wireframe: true }
    };
    const patch = manager._entityPropertyPatch(source, { includeComponents: false });
    assert.deepEqual(patch, {
        animate: true,
        rotate: true,
        rotationSpeed: 135,
        movementLocked: true,
        wireframe: true
    });

    let wireframeApplied = 0;
    const target = {
        type: 'core:sphere',
        data: {},
        applyWireframe() { wireframeApplied++; }
    };
    assert.equal(manager._applyEntityPropertyPatch(target, patch), true);
    assert.equal(target.data.animate, true);
    assert.equal(target.data.rotate, true);
    assert.equal(target.data.rotationSpeed, 135);
    assert.equal(target.data.movementLocked, true);
    assert.equal(target.data.wireframe, true);
    assert.equal(wireframeApplied, 1);
    assert.equal(manager._applyEntityPropertyPatch(target, { movementLocked: false }), true);
    assert.equal(target.data.movementLocked, false);
    assert.equal(manager._applyEntityPropertyPatch(target, { wireframe: false }), true);
    assert.equal(target.data.wireframe, false);
    assert.equal(wireframeApplied, 2);
});

test('Plaza baseline rotation patches preserve existing component overrides', () => {
    const manager = new SpaceManager({ modules: { get: () => null } });
    manager._schedulePlazaPersist = () => {};
    const components = [{ id: 'light-1', type: 'light', properties: { intensity: 4 } }];
    manager.plazaState.overrides['baseline-object'] = {
        position: { x: 1, y: 2, z: 3 },
        properties: { components }
    };

    manager._recordPlazaDelta({
        action: 'move',
        entityId: 'baseline-object',
        rotation: { x: 0, y: 1, z: 0 },
        properties: { animate: true, rotate: true, rotationSpeed: 90 }
    });

    assert.deepEqual(manager.plazaState.overrides['baseline-object'], {
        position: { x: 1, y: 2, z: 3 },
        rotation: { x: 0, y: 1, z: 0 },
        scale: undefined,
        properties: { components, animate: true, rotate: true, rotationSpeed: 90 }
    });

    manager._recordPlazaDelta({
        action: 'move',
        entityId: 'baseline-object',
        properties: { components: [] }
    });
    assert.deepEqual(
        manager.plazaState.overrides['baseline-object'].properties,
        { components: [], animate: true, rotate: true, rotationSpeed: 90 },
        'an explicit empty component list still removes the override'
    );
});
