// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { registerModelAttachmentSource, listModelAttachmentTargets } from '../src/modules/core/assets/ModelAttachmentTargets.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { cloneComponentInstances } from '../src/modules/core/components/ComponentRegistry.js';
import {
    PREFAB_STORE_VERSION,
    PREFAB_DEFINITION_VERSION,
    PREFAB_MAX_OBJECTS,
    PREFAB_THUMBNAIL_HEIGHT,
    PREFAB_THUMBNAIL_MAX_BYTES,
    PREFAB_THUMBNAIL_WIDTH,
    OBJECT_TEMPLATE_STORE_VERSION,
    normalizePrefabThumbnail,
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
import { snapshotPrefabRevision } from '../src/modules/core/inventory/PrefabLinks.js';
import CoreInventory from '../src/modules/core/inventory/index.js';
import { WorldInteractions } from '../src/modules/core/ui/WorldInteractions.js';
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

test('Prefab capture cancels after a profile change or manager reload while making its thumbnail', async () => {
    for (const change of ['profile', 'reload', 'caller']) {
        const { grid, calls, modules } = managerHarness();
        const manager = new PrefabManager(grid);
        await manager.init();
        let current = true;
        manager._captureThumbnail = async () => {
            if (change === 'profile') modules.set('core.users', { api: { getCurrentUser: () => ({ publicKey: 'other-user' }) } });
            else if (change === 'reload') manager.destroy();
            else current = false;
            return null;
        };
        await assert.rejects(manager.createFromEntity(entity(), 'Cancelled capture', { isCurrent: () => current }), /cancelled/);
        assert.equal(calls.saved.length, 0);
        assert.equal(manager.list().length, 0);
    }
});

test('a queued Prefab capture cannot save into a different profile and removes only its own insertion', async () => {
    const { grid, calls, modules } = managerHarness();
    const manager = new PrefabManager(grid);
    await manager.init();
    let release;
    manager._saving = new Promise(resolve => { release = resolve; });
    manager._captureThumbnail = async () => null;
    const capture = manager.createFromEntity(entity(), 'Queued capture');
    await new Promise(resolve => setImmediate(resolve));
    manager.templates.push({ id: 'later-edit', version: 1, name: 'Keep this edit', type: 'core:cube', data: {} });
    modules.set('core.users', { api: { getCurrentUser: () => ({ publicKey: 'other-user' }) } });
    release();
    await assert.rejects(capture, /cancelled/);
    assert.equal(calls.saved.length, 0);
    assert.deepEqual(manager.list().map(item => item.id), ['later-edit']);
});

test('a later queued library edit never persists a cancelled capture', async () => {
    const { grid, calls } = managerHarness();
    const manager = new PrefabManager(grid);
    await manager.init();
    let release, current = true;
    manager._saving = new Promise(resolve => { release = resolve; });
    manager._captureThumbnail = async () => null;
    const capture = manager.createFromEntity(entity(), 'Cancelled capture', { isCurrent: () => current });
    await new Promise(resolve => setImmediate(resolve));
    manager.templates.push({ id: 'later-edit', version: 1, name: 'Keep', type: 'core:cube', data: {} });
    const rename = manager.rename('later-edit', 'Keep renamed');
    current = false;
    release();
    await assert.rejects(capture, /cancelled/);
    await rename;
    assert.deepEqual(calls.saved.at(-1).value.templates.map(item => item.name), ['Keep renamed']);
});

test('Prefab capture rejects storage failures, removes only its insertion, and permits a later retry', async t => {
    for (const failure of ['error', 'false', 'unsuccessful', 'empty', 'missing-api', 'missing-method', 'throw']) {
        await t.test(failure, async () => {
            const { grid, calls, modules } = managerHarness();
            const manager = new PrefabManager(grid);
            await manager.init();
            manager._captureThumbnail = async () => null;
            const storage = modules.get('core.storage');
            const save = storage.api.saveFile;
            const existing = await manager.createFromEntity(entity(), 'Keep this Prefab');
            if (failure === 'missing-api') modules.delete('core.storage');
            else if (failure === 'missing-method') delete storage.api.saveFile;
            else storage.api.saveFile = async () => {
                if (failure === 'throw') throw new Error('Backend unavailable');
                return failure === 'error' ? { error: 'Disk full' }
                    : failure === 'false' ? false
                    : failure === 'unsuccessful' ? { success: false } : undefined;
            };
            await assert.rejects(manager.createFromEntity(entity(), 'Failed capture'),
                /storage is unavailable|rejected the Prefab save|Backend unavailable/);
            assert.deepEqual(manager.list().map(item => item.id), [existing.id]);
            assert.equal(calls.saved.length, 1);
            modules.set('core.storage', storage);
            storage.api.saveFile = async (...args) => { await save(...args); return { success: true }; };
            const retry = await manager.createFromEntity(entity(), 'Retry');
            assert.deepEqual(manager.list().map(item => item.id), [retry.id, existing.id]);
            const reloaded = new PrefabManager(grid);
            storage.api.readFile = async () => calls.saved.at(-1).value;
            await reloaded.init();
            assert.deepEqual(reloaded.list().map(item => item.name).sort(), ['Keep this Prefab', 'Retry']);
        });
    }
});

test('legacy and graph Prefab placement cancel after manifest preparation changes the world', async () => {
    for (const kind of ['legacy', 'graph']) {
        const { grid, calls, modules } = managerHarness();
        const manager = new PrefabManager(grid);
        await manager.init();
        manager._captureThumbnail = async () => null;
        const definition = kind === 'legacy' ? await manager.createFromEntity(entity()) : prefabDefinition('graph', 'Graph');
        manager.templates = [definition];
        let layer = 0;
        Object.assign(modules.get('core.spaces').api, { getContext: () => ({ type: 'personal' }), getActiveLayer: () => layer });
        modules.get('core.files').api.prepareManifestForCurrentSpace = async data => {
            layer = 1;
            return data;
        };
        await assert.rejects(manager.instantiate(definition.id), /cancelled/);
        assert.equal(calls.spawned.length + calls.graphs.length, 0);
    }
});

test('legacy and graph Prefab placement forward revocation to the final spawn API', async () => {
    for (const kind of ['legacy', 'graph']) {
        const { grid, modules } = managerHarness();
        const manager = new PrefabManager(grid);
        await manager.init();
        manager._captureThumbnail = async () => null;
        const definition = kind === 'legacy' ? await manager.createFromEntity(entity()) : prefabDefinition('graph', 'Graph');
        manager.templates = [definition];
        let current = true;
        const controller = new AbortController();
        const spawn = async options => {
            await Promise.resolve();
            current = false;
            assert.equal(options?.signal, controller.signal);
            if (options?.isCurrent?.() === false) throw new Error('Placement was cancelled');
            throw new Error('Spawn received no cancellation boundary');
        };
        modules.get('core.ui').api.spawnEntityFromData = async (_type, _data, _label, options) => spawn(options);
        modules.get('core.ui').api.spawnEntityGraphFromData = async (_records, _label, options) => spawn(options);
        await assert.rejects(manager.instantiate(definition.id, null, {
            signal: controller.signal, isCurrent: () => current
        }), /cancelled/);
    }
});

test('Prefab placement uses the viewer-local scene placement pose', () => {
    const manager = Object.create(ObjectTemplateManager.prototype);
    manager.grid = { modules: { get: () => ({
        camera: { position: { x: -40, y: 80, z: 90 } },
        api: { getPlacementPose: () => ({ position: { x: 11, y: 1, z: -2 } }) }
    }) } };

    assert.deepEqual(manager.placementBasePosition(), { x: 11, y: 1, z: -2 });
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

function prefabDefinition(id, name, {
    color = 'red',
    nestedPrefabs = [],
    revision = 1,
    variant = null,
    authorPublicKey = 'user-key-1234567890'
} = {}) {
    return normalizePrefabDefinition({
        version: PREFAB_DEFINITION_VERSION,
        id,
        name,
        type: 'core:cube',
        createdAt: 100,
        updatedAt: 100,
        revision,
        authorPublicKey,
        rootNodeId: 'root',
        nodes: variant ? [] : [{
            id: 'root',
            type: 'core:cube',
            parentNodeId: null,
            transform: {
                position: { x: 0, y: 0, z: 0 },
                rotation: { x: 0, y: 0, z: 0 },
                scale: { x: 1, y: 1, z: 1 }
            },
            data: { name, color, components: [] }
        }],
        internalReferences: [],
        externalReferences: [],
        externalTargets: [],
        nestedPrefabs,
        variant
    });
}

test('Prefab spawn defaults override only authored axes and root configuration', async () => {
    const { grid, calls } = managerHarness();
    const manager = new PrefabManager(grid);
    await manager.init();
    const definition = prefabDefinition('spawn-defaults', 'Spawn Defaults');
    manager.templates = [definition];

    assert.equal(await manager.setSpawnDefaults(definition.id, {
        transform: {
            position: { x: 12 },
            rotation: { y: Math.PI / 2 },
            scale: { z: 2 }
        },
        data: {
            visible: false,
            mutationAccess: { mode: 'owner', users: [] },
            components: [{
                id: 'root-note',
                type: 'text-sign',
                version: 1,
                enabled: true,
                properties: { text: 'Spawned from Prefab defaults' }
            }]
        }
    }), true);

    const descriptor = manager.getSpawnDescriptor(definition.id);
    assert.deepEqual(descriptor.spawnDefaults.transform.position, { x: 12 });
    assert.deepEqual(descriptor.metadata, {
        createdAt: 100,
        updatedAt: calls.saved.at(-1).value.prefabs[0].updatedAt,
        revision: 1,
        authorPublicKey: 'user-key-1234567890',
        objectCount: 1,
        dependencyCount: 0
    });
    assert.equal(calls.saved.at(-1).value.prefabs[0].spawnDefaults.data.visible, false);
    assert.equal(calls.saved.at(-1).value.templates[0].spawnDefaults.data.visible, false,
        'rollback-safe projections retain spawn defaults');

    await manager.instantiate(definition.id, { x: 3, y: 4, z: 5 });
    const root = calls.graphs[0].records[0].data;
    assert.deepEqual(root.position, { x: 12, y: 4, z: 5 });
    assert.ok(Math.abs(root.rotation.y - Math.PI / 2) < 1e-9);
    assert.deepEqual(root.scale, { x: 1, y: 1, z: 2 });
    assert.equal(root.visible, false);
    assert.deepEqual(root.mutationAccess, { mode: 'owner', users: [] });
    assert.equal(root.components[0].properties.text, 'Spawned from Prefab defaults');
    assert.notEqual(root.components[0].id, 'root-note');
});

test('Prefab variants inherit and merge spawn defaults from their base', async () => {
    const { grid, calls } = managerHarness();
    const manager = new PrefabManager(grid);
    await manager.init();
    const base = prefabDefinition('spawn-default-base', 'Spawn Default Base');
    manager.templates = [base];
    await manager.setSpawnDefaults(base.id, {
        transform: { position: { x: 12 }, scale: { z: 2 } },
        data: { visible: false }
    });
    const variant = await manager.createVariant(base.id, 'Spawn Default Variant');
    await manager.setSpawnDefaults(variant.id, {
        transform: { rotation: { y: Math.PI / 2 } },
        data: { movementLocked: true }
    });

    const descriptor = manager.getSpawnDescriptor(variant.id);
    assert.deepEqual(descriptor.spawnDefaults.transform.position, { x: 12 });
    assert.deepEqual(descriptor.spawnDefaults.transform.scale, { z: 2 });
    assert.deepEqual(descriptor.spawnDefaults.transform.rotation, { y: Math.PI / 2 });
    assert.deepEqual(descriptor.spawnDefaults.data, {
        visible: false,
        movementLocked: true
    });

    await manager.instantiate(variant.id, { x: 3, y: 4, z: 5 });
    const root = calls.graphs.at(-1).records[0].data;
    assert.deepEqual(root.position, { x: 12, y: 4, z: 5 });
    assert.equal(root.visible, false);
    assert.equal(root.movementLocked, true);
});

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

    const reloadState = await CoreInventory.onUnload.call({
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

test('linked Prefab placement persists stable source mappings without changing detached placement', async () => {
    const harness = managerHarness();
    const manager = new PrefabManager(harness.grid);
    await manager.init();
    const definition = prefabDefinition('linked-console', 'Linked Console');
    manager.templates = [definition];

    const first = await manager.instantiateLinked(definition.id, { x: 1, y: 2, z: 3 });
    const linkedRecord = harness.calls.graphs[0].records[0];
    assert.equal(first.id, linkedRecord.data.id);
    assert.equal(linkedRecord.data.prefabLink.rootDefinitionId, definition.id);
    assert.equal(linkedRecord.data.prefabLink.nodeId, 'root');
    assert.equal(linkedRecord.data.prefabInstance.definitionRevision, 1);
    assert.equal(
        linkedRecord.data.prefabInstance.nodeMap[linkedRecord.data.prefabLink.nodeKey],
        linkedRecord.data.id
    );
    assert.deepEqual(linkedRecord.data.prefabInstance.overrides, []);

    await manager.instantiateLinked(definition.id);
    const secondRecord = harness.calls.graphs[1].records[0];
    assert.notEqual(
        secondRecord.data.prefabInstance.instanceId,
        linkedRecord.data.prefabInstance.instanceId
    );
    assert.notEqual(secondRecord.data.id, linkedRecord.data.id);

    await manager.instantiate(definition.id);
    const detachedRecord = harness.calls.graphs[2].records[0];
    assert.equal(detachedRecord.data.prefabLink, undefined);
    assert.equal(detachedRecord.data.prefabInstance, undefined);
});

test('nested Prefabs and variants retain layered provenance and reject dependency cycles', async () => {
    const harness = managerHarness();
    const manager = new PrefabManager(harness.grid);
    await manager.init();
    const parent = prefabDefinition('parent-prefab', 'Parent');
    const child = prefabDefinition('child-prefab', 'Child', { color: 'yellow' });
    manager.templates = [parent, child];

    const mount = await manager.addNestedPrefab(parent.id, child.id, 'root', {
        id: 'child-mount',
        transform: { position: { x: 2, y: 0, z: 0 } }
    });
    assert.equal(mount.id, 'child-mount');
    assert.equal(manager.get(parent.id).revision, 2);
    const report = manager.inspectDependencies(parent.id);
    assert.equal(report.error, null);
    assert.equal(report.objectCount, 2);
    assert.equal(report.nestingDepth, 1);
    assert.deepEqual(report.direct.map(({ definitionId }) => definitionId), [child.id]);

    await manager.instantiateLinked(parent.id);
    const records = harness.calls.graphs.at(-1).records;
    assert.equal(records.length, 2);
    assert.deepEqual(records[1].data.prefabLink.mountPath, ['child-mount']);
    assert.equal(records[1].data.prefabLink.definitionId, child.id);
    assert.equal(
        records[1].data.components[0].properties.parentObjectId,
        records[0].data.id
    );
    assert.equal(records[1].data.components[0].properties.localX, 2);

    const variant = await manager.createVariant(parent.id, 'Blue Parent', [{
        nodeId: 'root',
        path: ['data', 'color'],
        value: 'blue'
    }]);
    assert.equal(variant.nodes.length, 0, 'a variant stores only its base link and overrides');
    assert.equal(variant.variant.baseDefinitionId, parent.id);
    await manager.instantiateLinked(variant.id);
    const variantRecords = harness.calls.graphs.at(-1).records;
    assert.equal(variantRecords[0].data.color, 'blue');
    assert.equal(variantRecords[0].data.prefabLink.definitionId, variant.id);
    assert.equal(variantRecords[1].data.prefabLink.definitionId, child.id);

    await assert.rejects(
        manager.addNestedPrefab(child.id, parent.id, 'root', { id: 'cycle-mount' }),
        /Prefab dependency cycle: child-prefab -> parent-prefab -> child-prefab/
    );
    assert.equal(manager.get(child.id).revision, 1, 'a rejected mount rolls its revision back');
    assert.equal(manager.get(child.id).nestedPrefabs.length, 0);

    const replacement = prefabDefinition('replacement-child', 'Replacement', { color: 'green' });
    manager.templates.push(replacement);
    await assert.rejects(
        manager.remove(child.id),
        /Rebase 1 dependent Prefab before deleting/
    );
    assert.equal(
        await manager.rebaseDependency(parent.id, child.id, replacement.id),
        true
    );
    assert.equal(manager.get(parent.id).nestedPrefabs[0].definitionId, replacement.id);
    assert.equal(await manager.remove(child.id), true);
});

function installLivePrefabHarness(harness) {
    const live = new Map();
    const undoEntries = [];
    const fromData = (type, data) => ({
        id: data.id,
        type,
        data,
        position: { ...data.position },
        rotation: { ...data.rotation },
        scale: { ...data.scale }
    });
    harness.modules.set('core.entities', {
        api: {
            getTypes: () => ['core:cube'],
            get: (id) => live.get(id) || null,
            getAll: () => [...live.values()],
            spawn: async (type, data) => {
                if (live.has(data.id)) return null;
                const entity = fromData(type, structuredClone(data));
                live.set(entity.id, entity);
                return entity;
            },
            remove: (id) => live.delete(id)
        }
    });
    harness.modules.set('core.components', {
        api: {
            listDefinitions: () => [],
            attachObject() {},
            reconcileObject() {}
        }
    });
    harness.modules.set('core.spaces', {
        api: {
            getActiveEntityIds: () => new Set(live.keys()),
            getActiveLayer: () => 0,
            commitEntityTransform() { return true; }
        }
    });
    harness.modules.set('core.ui', {
        api: {
            spawnEntityGraphFromData: async (records, label) => {
                harness.calls.graphs.push({ records: structuredClone(records), label });
                const spawned = records.map((record) => fromData(
                    record.type, structuredClone(record.data)
                ));
                for (const entity of spawned) live.set(entity.id, entity);
                return spawned;
            },
            registerUndo: (entry) => undoEntries.push(entry),
            showNotification() {}
        }
    });
    return { live, undoEntries };
}

test('linked Prefab reconciliation ignores defaults added for future placements', async () => {
    const harness = managerHarness();
    const { live } = installLivePrefabHarness(harness);
    const manager = new PrefabManager(harness.grid);
    await manager.init();
    const definition = prefabDefinition('future-spawn-defaults', 'Future Defaults');
    manager.templates = [definition];
    const original = await manager.instantiateLinked(
        definition.id,
        { x: 3, y: 4, z: 5 }
    );

    await manager.setSpawnDefaults(definition.id, {
        transform: { position: { x: 99 }, scale: { z: 4 } },
        data: {
            visible: false,
            components: [{
                id: 'future-note',
                type: 'text-sign',
                version: 1,
                enabled: true,
                properties: { text: 'Future placement only' }
            }]
        }
    });
    await manager.reconcileInstance(original.id);

    const reconciled = live.get(original.id);
    assert.deepEqual(reconciled.position, { x: 3, y: 4, z: 5 });
    assert.deepEqual(reconciled.scale, { x: 1, y: 1, z: 1 });
    assert.equal(reconciled.data.visible, undefined);
    assert.deepEqual(reconciled.data.components, []);
});

test('linked instance canonicalization restores component references across nodes', async () => {
    const harness = managerHarness();
    const { live } = installLivePrefabHarness(harness);
    const manager = new PrefabManager(harness.grid);
    await manager.init();
    const definition = prefabDefinition('cross-node-components', 'Cross-node Components');
    definition.nodes[0].data.components = [{
        id: 'root-audio',
        type: 'audio-source',
        version: 1,
        enabled: true,
        properties: {}
    }];
    definition.nodes.push({
        id: 'child',
        type: 'core:cube',
        parentNodeId: 'root',
        transform: {
            position: { x: 1, y: 0, z: 0 },
            rotation: { x: 0, y: 0, z: 0 },
            scale: { x: 1, y: 1, z: 1 }
        },
        data: {
            name: 'Child',
            components: [{
                id: 'child-parent',
                type: 'parent-attachment',
                version: 1,
                enabled: true,
                properties: {
                    parentObjectId: 'root',
                    localX: 1, localY: 0, localZ: 0,
                    localRotationX: 0, localRotationY: 0, localRotationZ: 0,
                    localScaleX: 1, localScaleY: 1, localScaleZ: 1,
                    localMatrix: null
                }
            }, {
                id: 'child-trigger',
                type: 'trigger',
                version: 1,
                enabled: true,
                properties: {
                    actions: [{
                        id: 'toggle-root',
                        type: 'toggle-audio',
                        target: { objectId: 'root', componentId: 'root-audio' }
                    }]
                }
            }]
        }
    });
    manager.templates = [definition];

    let root = await manager.instantiateLinked(definition.id);
    assert.deepEqual(manager.inspectInstance(root.id).overrides, [],
        'fresh cross-node component references are not false overrides');
    const childKey = Object.keys(root.data.prefabInstance.nodeMap)
        .find((key) => key.endsWith('::child'));
    const child = live.get(root.data.prefabInstance.nodeMap[childKey]);
    const liveRootComponentId = root.data.components[0].id;
    assert.notEqual(liveRootComponentId, 'root-audio');
    assert.equal(
        child.data.components[1].properties.actions[0].target.componentId,
        liveRootComponentId
    );

    child.data.name = 'Changed Child';
    const status = manager.inspectInstance(root.id);
    assert.deepEqual(status.overrides.map(({ path }) => path), [['data', 'name']]);
    assert.equal(await manager.applyInstance(root.id), true);
    root = live.get(root.id);
    const storedTarget = manager.get(definition.id).nodes
        .find((node) => node.id === 'child')
        .data.components[1].properties.actions[0].target;
    assert.equal(storedTarget.objectId, 'root');
    assert.equal(storedTarget.componentId, 'root-audio',
        'Apply never writes an instance-specific component ID into the definition');
    assert.deepEqual(manager.inspectInstance(root.id).overrides, []);
});

test('Unpack requires object modification but not layer spawn permission', async () => {
    const harness = managerHarness();
    installLivePrefabHarness(harness);
    const manager = new PrefabManager(harness.grid);
    await manager.init();
    const definition = prefabDefinition('unpack-authority', 'Unpack Authority');
    manager.templates = [definition];
    const root = await manager.instantiateLinked(definition.id);
    const permissionChecks = [];
    harness.modules.set('core.permissions', {
        api: {
            can(action) {
                permissionChecks.push(action);
                return action === 'entity:modify' || action === 'entity:delete';
            }
        }
    });

    await assert.rejects(
        manager.reconcileInstance(root.id),
        /permission to reconcile/,
        'graph replacement still requires spawn authority'
    );
    permissionChecks.length = 0;
    assert.equal(await manager.unpackInstance(root.id), true);
    assert.deepEqual(permissionChecks, ['entity:modify']);
    assert.equal(root.data.prefabLink, undefined);
    assert.equal(root.data.prefabInstance, undefined);
});

test('linked instance reconciliation preserves overrides, and Apply/Revert/Unpack are revision-aware', async () => {
    const harness = managerHarness();
    const { live, undoEntries } = installLivePrefabHarness(harness);
    const manager = new PrefabManager(harness.grid);
    await manager.init();
    const definition = prefabDefinition('revisioned-prefab', 'Revisioned');
    manager.templates = [definition];

    let root = await manager.instantiateLinked(definition.id, { x: 3, y: 1, z: -2 });
    root.data.color = 'blue';
    let status = manager.inspectInstance(root.id);
    assert.deepEqual(status.overrides.map(({ path, value }) => ({ path, value })), [{
        path: ['data', 'color'],
        value: 'blue'
    }]);

    await manager.reviseDefinition(definition.id, [{
        nodeId: 'root',
        path: ['data', 'label'],
        value: 'new revision'
    }]);
    root = live.get(root.id);
    assert.equal(root.data.color, 'blue', 'a local override survives source reconciliation');
    assert.equal(root.data.label, 'new revision');
    assert.equal(root.data.prefabInstance.definitionRevision, 2);
    const diagnostic = harness.calls.emitted.find(({ name }) => name === 'prefab:reconciled');
    assert.deepEqual({
        definitionId: diagnostic?.payload?.definitionId,
        instanceCount: diagnostic?.payload?.instanceCount,
        reconciledCount: diagnostic?.payload?.reconciledCount,
        failedCount: diagnostic?.payload?.failedCount,
        objectCount: diagnostic?.payload?.objectCount
    }, {
        definitionId: definition.id,
        instanceCount: 1,
        reconciledCount: 1,
        failedCount: 0,
        objectCount: 1
    });
    assert.equal(Number.isFinite(diagnostic?.payload?.durationMs), true);

    assert.equal(await manager.applyInstance(root.id), true);
    root = live.get(root.id);
    assert.equal(manager.get(definition.id).revision, 3);
    assert.equal(manager.get(definition.id).nodes[0].data.color, 'blue');
    assert.deepEqual(manager.inspectInstance(root.id).overrides, []);

    root.data.color = 'green';
    await manager.revertInstance(root.id);
    root = live.get(root.id);
    assert.equal(root.data.color, 'blue');
    assert.deepEqual(manager.inspectInstance(root.id).overrides, []);

    assert.equal(await manager.unpackInstance(root.id), true);
    assert.equal(root.data.prefabLink, undefined);
    assert.equal(root.data.prefabInstance, undefined);
    assert.ok(undoEntries.length >= 3, 'Apply, Revert, and Unpack register complete undo entries');
});

test('nested Prefab expansion reports exact depth and missing dependency diagnostics', async () => {
    const harness = managerHarness();
    const manager = new PrefabManager(harness.grid);
    await manager.init();
    manager.templates = Array.from({ length: 10 }, (_, index) =>
        prefabDefinition(`depth-${index}`, `Depth ${index}`));
    for (let index = 0; index < 9; index++) {
        const current = manager.get(`depth-${index}`);
        current.nestedPrefabs.push({
            id: `mount-${index}`,
            definitionId: `depth-${index + 1}`,
            definitionRevision: 1,
            mountNodeId: 'root',
            transform: {
                position: { x: 0, y: 0, z: 0 },
                rotation: { x: 0, y: 0, z: 0 },
                scale: { x: 1, y: 1, z: 1 }
            },
            overrides: []
        });
    }
    assert.match(
        manager.inspectDependencies('depth-0').error,
        /nesting exceeds 8 levels at mount-0 -> mount-1/
    );

    const missing = prefabDefinition('missing-parent', 'Missing Parent');
    missing.nestedPrefabs.push({
        id: 'missing-mount',
        definitionId: 'does-not-exist',
        definitionRevision: 1,
        mountNodeId: 'root',
        transform: {
            position: { x: 0, y: 0, z: 0 },
            rotation: { x: 0, y: 0, z: 0 },
            scale: { x: 1, y: 1, z: 1 }
        },
        overrides: []
    });
    manager.templates.unshift(missing);
    assert.match(
        manager.inspectDependencies(missing.id).error,
        /Nested Prefab 'does-not-exist' is unavailable/
    );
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
    const state = await CoreInventory.onUnload.call(context, null, { reloading: true });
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

test('Spinner keeps its legacy tumble while Rotate spins the authored axes', () => {
    // Ambient rotation is presentation state: it turns the rendered mesh and
    // leaves the serialized rotation authored, so a spinning object cannot drift
    // its saved transform and can spin inside a Parent / Attachment frame.
    const withMesh = (id, data) => {
        const entity = new Entity(id, 'core:cube', data, { modules: { get: () => null } });
        entity.mesh = new THREE.Object3D();
        return entity;
    };

    const spinner = withMesh('spinner', { animate: true, rotationSpeed: 90 });
    spinner.onUpdate(1);
    assert.ok(Math.abs(spinner.mesh.rotation.x - 1) < 1e-8);
    assert.ok(Math.abs(spinner.mesh.rotation.y - 1) < 1e-8);
    assert.deepEqual(spinner.rotation.toArray().slice(0, 3), [0, 0, 0]);

    const rotator = withMesh('rotator', { rotate: true, rotationSpeed: 90 });
    rotator.onUpdate(1);
    assert.equal(rotator.mesh.rotation.x, 0);
    assert.ok(Math.abs(rotator.mesh.rotation.y - Math.PI / 2) < 1e-8);
    assert.deepEqual(rotator.rotation.toArray().slice(0, 3), [0, 0, 0]);

    // `rotate` stays the legacy Y flag; X and Z are opt-in and share the speed.
    const tumbler = withMesh('tumbler', {
        rotateX: true, rotateZ: true, rotationSpeed: 90
    });
    tumbler.onUpdate(1);
    assert.ok(Math.abs(tumbler.mesh.rotation.x - Math.PI / 2) < 1e-8);
    assert.ok(Math.abs(tumbler.mesh.rotation.z - Math.PI / 2) < 1e-8);
    assert.equal(tumbler.mesh.rotation.y, 0);

    // Suspended while a transform gizmo owns the mesh, exactly like bobbing.
    const held = withMesh('held', { rotate: true, rotationSpeed: 90 });
    held._suspendAmbientMotion = true;
    held.onUpdate(1);
    assert.equal(held.mesh.rotation.y, 0);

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
        data: {
            animate: true,
            rotate: true,
            rotateX: true,
            rotateZ: false,
            rotationSpeed: 135,
            movementLocked: true,
            wireframe: true
        }
    };
    const patch = manager._entityPropertyPatch(source, { includeComponents: false });
    assert.deepEqual(patch, {
        animate: true,
        rotate: true,
        rotateX: true,
        rotateZ: false,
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
    assert.equal(target.data.rotateX, true);
    assert.equal(target.data.rotateZ, false);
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

test('linked Prefab provenance participates in bounded multiplayer property patches', () => {
    const manager = new SpaceManager({ modules: { get: () => null } });
    const source = {
        type: 'core:cube',
        data: {
            prefabLink: {
                version: 1,
                instanceId: 'instance-1',
                rootObjectId: 'root-1',
                definitionId: 'prefab-1',
                nodeId: 'root'
            },
            prefabInstance: {
                version: 1,
                instanceId: 'instance-1',
                definitionId: 'prefab-1',
                definitionRevision: 2,
                rootObjectId: 'root-1',
                nodeMap: { root: 'root-1' },
                componentMap: {},
                sourceRevisions: { 'prefab-1': 2 },
                overrides: [],
                structural: { removedNodeKeys: [], addedObjectIds: [] }
            }
        }
    };
    const patch = manager._entityPropertyPatch(source, { includeComponents: false });
    assert.deepEqual(patch.prefabLink, source.data.prefabLink);
    assert.deepEqual(patch.prefabInstance, source.data.prefabInstance);
    assert.notEqual(patch.prefabInstance, source.data.prefabInstance);

    const target = { type: 'core:cube', data: {} };
    assert.equal(manager._applyEntityPropertyPatch(target, patch), true);
    assert.deepEqual(target.data.prefabLink, source.data.prefabLink);
    assert.deepEqual(target.data.prefabInstance, source.data.prefabInstance);
    assert.equal(manager._applyEntityPropertyPatch(target, {
        prefabLink: null,
        prefabInstance: null
    }), true);
    assert.equal(target.data.prefabLink, undefined);
    assert.equal(target.data.prefabInstance, undefined);

    assert.deepEqual(manager._entityPropertyPatch(source, {
        includeComponents: false,
        propertyOverrides: { prefabInstance: { version: 1, instanceId: '' } }
    }), patch, 'invalid metadata overrides cannot replace a valid bounded patch');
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

// --- Previews ------------------------------------------------------------

function thumbnailBytes(byteLength, width, height) {
    const bytes = Buffer.alloc(Math.max(byteLength, 30));
    bytes.write('RIFF', 0, 'ascii');
    bytes.writeUInt32LE(bytes.length - 8, 4);
    bytes.write('WEBP', 8, 'ascii');
    bytes.write('VP8 ', 12, 'ascii');
    bytes.writeUInt32LE(bytes.length - 20, 16);
    bytes.set([0x00, 0x00, 0x00, 0x9d, 0x01, 0x2a], 20);
    bytes.writeUInt16LE(width, 26);
    bytes.writeUInt16LE(height, 28);
    return bytes;
}

function makeThumbnail({
    byteLength = 64,
    width = PREFAB_THUMBNAIL_WIDTH,
    height = PREFAB_THUMBNAIL_HEIGHT,
    capturedAt = 1700
} = {}) {
    return {
        dataUrl: `data:image/webp;base64,${thumbnailBytes(byteLength, width, height).toString('base64')}`,
        width,
        height,
        capturedAt
    };
}

test('Prefab previews are bounded inline raster images', () => {
    const thumbnail = makeThumbnail();
    assert.deepEqual(normalizePrefabThumbnail(thumbnail), {
        dataUrl: thumbnail.dataUrl,
        mimeType: 'image/webp',
        width: PREFAB_THUMBNAIL_WIDTH,
        height: PREFAB_THUMBNAIL_HEIGHT,
        capturedAt: 1700
    });

    assert.equal(normalizePrefabThumbnail(null), null);
    assert.equal(
        normalizePrefabThumbnail(makeThumbnail({ byteLength: PREFAB_THUMBNAIL_MAX_BYTES + 1 })),
        null,
        'a preview over the per-record budget is refused'
    );
    assert.equal(
        normalizePrefabThumbnail({ ...makeThumbnail(), width: 64 }),
        null,
        'declared dimensions must match the encoded image'
    );
    assert.equal(
        normalizePrefabThumbnail(makeThumbnail({ width: PREFAB_THUMBNAIL_WIDTH + 1 })),
        null,
        'an image that decodes larger than a thumbnail is refused'
    );
    assert.equal(
        normalizePrefabThumbnail({
            dataUrl: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
            width: PREFAB_THUMBNAIL_WIDTH,
            height: PREFAB_THUMBNAIL_HEIGHT
        }),
        null,
        'a scriptable image type never reaches an <img>'
    );
});

test('a Prefab preview persists on both store payloads without reordering the library', async () => {
    const { grid, calls } = managerHarness();
    const manager = new PrefabManager(grid);
    await manager.init();
    const created = await manager.createFromEntity(entity(), 'Radio');
    const savedAt = manager.get(created.id).updatedAt;

    const thumbnail = makeThumbnail();
    assert.equal(await manager.setThumbnail(created.id, thumbnail), true);
    assert.deepEqual(manager.list()[0].thumbnail, normalizePrefabThumbnail(thumbnail));
    assert.equal(manager.get(created.id).updatedAt, savedAt,
        'a preview is presentation state and must not reorder or outrank the record');

    assert.deepEqual(calls.saved.at(-1).value.templates[0].thumbnail,
        normalizePrefabThumbnail(thumbnail));

    // A linked placement promotes the version-1 record to a full definition,
    // which is where the store starts writing both payloads.
    await manager.instantiateLinked(created.id);
    const payload = calls.saved.at(-1).value;
    assert.deepEqual(payload.prefabs[0].thumbnail, normalizePrefabThumbnail(thumbnail),
        'promotion to a Prefab definition keeps the preview');
    assert.deepEqual(payload.templates[0].thumbnail, normalizePrefabThumbnail(thumbnail),
        'the version-1 compatibility projection carries the preview too');

    const reloaded = new PrefabManager(managerHarness(payload).grid);
    await reloaded.init();
    assert.deepEqual(reloaded.get(created.id).thumbnail, normalizePrefabThumbnail(thumbnail));

    await assert.rejects(
        manager.setThumbnail(created.id, { ...thumbnail, width: 4 }),
        /invalid or too large/
    );
    assert.equal(await manager.clearThumbnail(created.id), true);
    assert.equal('thumbnail' in manager.get(created.id), false);
    assert.equal(await manager.clearThumbnail(created.id), false);
    assert.equal(await manager.setThumbnail('missing-prefab', thumbnail), false);
});

test('a Prefab preview is captured from the world and inherited by variants', async () => {
    const harness = managerHarness();
    const manager = new PrefabManager(harness.grid);
    await manager.init();
    const captured = [];
    manager._captureThumbnail = async (entities) => {
        captured.push(entities.map((item) => item.id));
        return normalizePrefabThumbnail(makeThumbnail());
    };

    const source = entity();
    const created = await manager.createFromEntity(source, 'Radio');
    assert.deepEqual(captured, [['object-1']],
        'the objects the definition was captured from are the preview source');
    assert.deepEqual(created.thumbnail, normalizePrefabThumbnail(makeThumbnail()));

    const variant = await manager.createVariant(created.id, 'Radio Variant');
    assert.deepEqual(variant.thumbnail, { ...created.thumbnail, inherited: true },
        'a variant borrows its base picture, marked as borrowed');

    // A revision snapshot is definition state only: the twenty snapshots that
    // history holds must not each carry a copy of the encoded image.
    const stored = manager.get(variant.id);
    assert.ok(stored.thumbnail);
    assert.equal('thumbnail' in snapshotPrefabRevision(stored), false);

    // The borrowed picture may be wrong for the variant's overrides, so its
    // own first placement must still capture rather than skip as "has one".
    const placed = { id: 'variant-instance', type: 'core:cube', data: {}, mesh: { isObject3D: true } };
    captured.length = 0;
    manager._captureThumbnail = async (entities) => {
        captured.push(entities.map((item) => item.id));
        return normalizePrefabThumbnail(makeThumbnail({ capturedAt: 5100 }));
    };
    await manager._backfillThumbnail(variant.id, placed);
    assert.deepEqual(captured, [['variant-instance']]);
    assert.equal(manager.get(variant.id).thumbnail.capturedAt, 5100);
    assert.equal(manager.get(variant.id).thumbnail.inherited, undefined,
        'a variant that captured its own preview keeps it');

    captured.length = 0;
    await manager._backfillThumbnail(variant.id, placed);
    assert.deepEqual(captured, [], 'a preview the record owns is never replaced by a placement');
});

test('a Prefab preview capture cannot write into a manager that was torn down', async () => {
    const harness = managerHarness();
    const manager = new PrefabManager(harness.grid);
    await manager.init();
    manager._captureThumbnail = async () => null;
    const created = await manager.createFromEntity(entity(), 'Radio');
    const savesBefore = harness.calls.saved.length;

    // A core.inventory reload lands between the render and the write: the
    // replacement manager already holds its own normalized library, so this
    // one must not save its stale collection over it.
    manager._captureThumbnail = async () => {
        manager.destroy();
        return normalizePrefabThumbnail(makeThumbnail());
    };
    const source = { id: 'live-1', type: 'core:cube', data: {}, mesh: { isObject3D: true } };
    assert.equal(await manager.captureThumbnail(created.id, { entity: source }), false);
    assert.equal(manager.get(created.id).thumbnail, undefined);
    assert.equal(harness.calls.saved.length, savesBefore, 'no stale library write');
});

test('Update Preview separates “nothing to render” from a failed render', async () => {
    const harness = managerHarness();
    const manager = new PrefabManager(harness.grid);
    await manager.init();
    manager._captureThumbnail = async () => null;
    const created = await manager.createFromEntity(entity(), 'Radio');

    assert.equal(await manager.captureThumbnail(created.id), false,
        'no live source is the one answer the user can act on');
    await assert.rejects(
        manager.captureThumbnail(created.id, {
            entity: { id: 'live-1', type: 'core:cube', data: {}, mesh: { isObject3D: true } }
        }),
        /could not be rendered/,
        'a source that exists but will not render must not read as a missing object'
    );
});

test('an existing Prefab grows a preview the first time it is placed', async () => {
    const harness = managerHarness();
    const placedEntity = { id: 'placed-1', type: 'core:cube', data: {}, mesh: { isObject3D: true } };
    harness.modules.set('core.ui', {
        api: {
            spawnEntityFromData: async () => placedEntity,
            showNotification() {}
        }
    });
    const manager = new PrefabManager(harness.grid);
    await manager.init();
    manager._captureThumbnail = async () => null;
    const created = await manager.createFromEntity(entity(), 'Radio');
    assert.equal(created.thumbnail, undefined, 'a failed capture never blocks the save');

    let captures = 0;
    manager._captureThumbnail = async (entities) => {
        captures++;
        assert.deepEqual(entities.map((item) => item.id), ['placed-1']);
        return normalizePrefabThumbnail(makeThumbnail());
    };
    await manager.instantiate(created.id);
    assert.equal(captures, 1);
    assert.deepEqual(manager.get(created.id).thumbnail, normalizePrefabThumbnail(makeThumbnail()));

    await manager.instantiate(created.id);
    assert.equal(captures, 1, 'a Prefab that already has a preview is left alone');
});

test('Update Preview renders a live instance, or a stand-in of the same type', async () => {
    const harness = managerHarness();
    const linked = {
        id: 'linked-1',
        type: 'core:cube',
        mesh: { isObject3D: true },
        data: { prefabInstance: { definitionId: 'prefab-a' } }
    };
    const live = [];
    harness.modules.set('core.entities', {
        api: { getTypes: () => ['core:cube'], get: () => null, getAll: () => live }
    });
    const manager = new PrefabManager(harness.grid);
    await manager.init();
    manager._captureThumbnail = async () => null;

    const created = await manager.createFromEntity(entity(), 'Radio');
    linked.data.prefabInstance.definitionId = created.id;
    const rendered = [];
    manager._captureThumbnail = async (entities) => {
        rendered.push(entities.map((item) => item.id));
        return entities.length
            ? normalizePrefabThumbnail(makeThumbnail({ capturedAt: 4200 }))
            : null;
    };

    assert.equal(await manager.captureThumbnail(created.id), false,
        'with nothing live to render, the library is left untouched');
    assert.deepEqual(rendered, [], 'no live object means no render at all');
    assert.equal(manager.get(created.id).thumbnail, undefined);

    const selected = { id: 'detached-1', type: 'core:cube', data: {}, mesh: { isObject3D: true } };
    assert.equal(await manager.captureThumbnail(created.id, { entity: selected }), true);
    assert.equal(manager.get(created.id).thumbnail.capturedAt, 4200);

    live.push(linked);
    await manager.clearThumbnail(created.id);
    rendered.length = 0;
    assert.equal(await manager.captureThumbnail(created.id, { entity: selected }), true);
    assert.deepEqual(rendered, [['linked-1']],
        'the Prefab’s own instance outranks a selected stand-in');
    await assert.rejects(manager.captureThumbnail('missing-prefab'), /no longer available/);
});


test('large deep Prefabs capture, reload, expand, and place at the shared object limit', async () => {
    const harness = managerHarness();
    const objects = Array.from({ length: PREFAB_MAX_OBJECTS }, (_, index) =>
        hierarchyEntity(`part-${index}`, `Part ${index}`, {
            components: index === 0 ? [] : [{
                id: `attach-${index}`, type: 'parent-attachment', version: 1, enabled: true,
                properties: { parentObjectId: `part-${index - 1}`, localX: 0.01 }
            }]
        }));
    const live = new Map(objects.map((object) => [object.id, object]));
    const api = {
        getTypes: () => ['core:cube'],
        get: (id) => live.get(id) || null,
        getAll: () => [...live.values()]
    };
    harness.modules.set('core.entities', { api });
    for (const object of objects) harness.activeIds.add(object.id);
    const manager = new PrefabManager(harness.grid);
    await manager.init();
    manager._captureThumbnail = async () => null;
    const definition = await manager.createFromEntity(objects[0]);
    assert.equal(definition.nodes.length, PREFAB_MAX_OBJECTS);
    assert.equal(definition.nodes.at(-1).parentNodeId, `node-${PREFAB_MAX_OBJECTS - 1}`);
    assert.equal(manager._attachedSubtree(objects[0]).length, PREFAB_MAX_OBJECTS);
    const stored = structuredClone(harness.calls.saved.at(-1).value);
    const loadedHarness = managerHarness(stored);
    const loaded = new PrefabManager(loadedHarness.grid);
    await loaded.init();
    assert.equal(loaded.get(definition.id).nodes.length, PREFAB_MAX_OBJECTS);
    await loaded.instantiateLinked(definition.id, { x: 1, y: 2, z: 3 });
    const records = loadedHarness.calls.graphs[0].records;
    assert.equal(records.length, PREFAB_MAX_OBJECTS);
    assert.equal(new Set(records.map((record) => record.data.id)).size, PREFAB_MAX_OBJECTS);
    assert.equal(records.at(-1).data.components[0].properties.parentObjectId,
        records.at(-2).data.id);
    WorldInteractions.prototype._validateGraphRecords.call({ grid: loadedHarness.grid }, records);

    const extra = hierarchyEntity('extra', 'Extra', {
        components: [{ id: 'attach-extra', type: 'parent-attachment', enabled: true,
            properties: { parentObjectId: objects.at(-1).id } }]
    });
    live.set(extra.id, extra);
    harness.activeIds.add(extra.id);
    await assert.rejects(manager.createFromEntity(objects[0]),
        new RegExp(`at most ${PREFAB_MAX_OBJECTS} objects`));
    assert.equal(harness.calls.saved.length, 1, 'oversized captures never persist a partial graph');
    assert.throws(() => WorldInteractions.prototype._validateGraphRecords.call(
        { grid: loadedHarness.grid }, [...records, records[0]]
    ), new RegExp(`between 1 and ${PREFAB_MAX_OBJECTS}`));

    const oversized = structuredClone(definition);
    oversized.nodes.push({ ...structuredClone(definition.nodes.at(-1)), id: 'extra-node' });
    assert.equal(normalizePrefabDefinition(oversized), null);
    const parent = prefabDefinition('large-parent', 'Parent', {
        nestedPrefabs: [{ id: 'large-mount', definitionId: definition.id,
            definitionRevision: 1, mountNodeId: 'root' }]
    });
    loaded.templates.push(parent);
    await assert.rejects(loaded.instantiate(parent.id),
        new RegExp(`exceeds ${PREFAB_MAX_OBJECTS} objects`));
    assert.equal(loadedHarness.calls.graphs.length, 1, 'expansion fails before spawning');
});


test('Prefab capture and placement preserve bone-local offsets while remapping the model reference', async () => {
    const root = hierarchyEntity('model-source', 'Rig');
    root.mesh = new THREE.Group();
    const model = new THREE.Group(), bone = new THREE.Bone();
    bone.name = 'Hand'; bone.position.set(1, 2, 3); model.add(bone); root.mesh.add(model);
    registerModelAttachmentSource(root, model, model);
    const key = listModelAttachmentTargets(root)[0].value;
    const child = hierarchyEntity('anchor-source', 'Hand anchor', { components: [{
        id: 'bone-attachment', type: 'parent-attachment', version: 1, enabled: true,
        properties: { parentObjectId: root.id, parentBone: key, localX: 0.25, localY: 0, localZ: 0,
            localRotationX: 0, localRotationY: 10, localRotationZ: 0,
            localScaleX: 1, localScaleY: 1, localScaleZ: 1 }
    }] });
    child.type = 'core:group';
    const { grid, calls, activeIds, modules } = managerHarness();
    const live = new Map([[root.id, root], [child.id, child]]);
    for (const id of live.keys()) activeIds.add(id);
    modules.set('core.entities', { api: { getTypes: () => ['core:cube', 'core:group'], get: id => live.get(id), getAll: () => [...live.values()] } });
    const manager = new PrefabManager(grid); await manager.init();
    const definition = await manager.createFromEntity(root);
    assert.equal(definition.nodes[1].transform.position.x, 1.25, 'fallback is relative to the object');
    assert.equal(definition.nodes[1].data.components[0].properties.localX, 0.25, 'offset remains relative to the bone');
    await manager.instantiate(definition.id, { x: 10, y: 0, z: 0 });
    const [placedRoot, placedChild] = calls.graphs.at(-1).records;
    const attachment = placedChild.data.components[0].properties;
    assert.equal(attachment.parentObjectId, placedRoot.data.id);
    assert.equal(attachment.parentBone, key);
    assert.equal(attachment.localX, 0.25, 'placement must not apply the bone origin twice');
    assert.equal(attachment.localRotationY, 10);
});


test('nested pose-rig prefabs and duplicated controls remap model and IK pole references without changing bone offsets', async () => {
    const root = hierarchyEntity('rig-model', 'Rig'), upper = hierarchyEntity('rig-upper', 'Upper'), pole = hierarchyEntity('rig-pole', 'Pole');
    const attachment = (parent, bone, extras = {}) => ({ id: `attach-${bone}`, type: 'parent-attachment', version: 1, enabled: true,
        properties: { parentObjectId: parent, boneModelObjectId: root.id, parentBone: `humanoid:${bone}`, boneMode: 'pose',
            localX: 0, localY: 0, localZ: 0, localRotationX: 0, localRotationY: 0, localRotationZ: 25,
            localScaleX: 1, localScaleY: 1, localScaleZ: 1, ...extras } });
    root.mesh = new THREE.Group();
    const model = new THREE.Group(), upperBone = new THREE.Bone(), handBone = new THREE.Bone();
    upperBone.name = 'leftUpperArm'; handBone.name = 'leftHand'; handBone.position.x = 1;
    model.add(upperBone); upperBone.add(handBone); root.mesh.add(model);
    registerModelAttachmentSource(root, model, model);
    const key = name => listModelAttachmentTargets(root).find(target => target.label === name).value;
    upper.data.components = [attachment(root.id, 'leftUpperArm', { parentBone: key('leftUpperArm') })];
    pole.data.components = [{ id: 'pole-parent', type: 'parent-attachment', version: 1, enabled: true, properties: { parentObjectId: root.id } }];
    const hand = hierarchyEntity('rig-hand', 'Hand', { components: [attachment(upper.id, 'leftHand', { parentBone: key('leftHand'), boneMode: 'ik', ikPoleObjectId: pole.id, localX: 0.2 })] });
    for (const object of [root, upper, pole, hand]) object.type = 'core:group';
    const { grid, calls, activeIds, modules } = managerHarness();
    const live = new Map([root, upper, pole, hand].map(object => [object.id, object]));
    for (const id of live.keys()) activeIds.add(id);
    modules.set('core.entities', { api: { getTypes: () => ['core:group'], get: id => live.get(id), getAll: () => [...live.values()] } });
    const manager = new PrefabManager(grid); await manager.init();
    const definition = await manager.createFromEntity(root);
    await manager.instantiate(definition.id, { x: 10, y: 2, z: 3 });
    const records = calls.graphs.at(-1).records;
    const byName = new Map(records.map(record => [record.data.name, record]));
    const props = byName.get('Hand').data.components[0].properties;
    assert.equal(props.parentObjectId, byName.get('Upper').data.id);
    assert.equal(props.boneModelObjectId, byName.get('Rig').data.id);
    assert.equal(props.ikPoleObjectId, byName.get('Pole').data.id);
    assert.equal(props.boneMode, 'ik'); assert.equal(props.localX, 0.2); assert.equal(props.localRotationZ, 25);
    const copy = structuredClone(hand.data.components), world = Object.create(WorldInteractions.prototype);
    world._remapDirectComponentObjectIds(copy, new Map([[upper.id, 'copy-upper'], [root.id, 'copy-model'], [pole.id, 'copy-pole']]));
    assert.equal(copy[0].properties.parentObjectId, 'copy-upper');
    assert.equal(copy[0].properties.boneModelObjectId, 'copy-model');
    assert.equal(copy[0].properties.ikPoleObjectId, 'copy-pole');
    assert.equal(hand.data.components[0].properties.boneModelObjectId, root.id, 'source stays untouched');
});

test('a Prefab is named after the label someone gave the object', () => {
    const capture = (data, options) => captureObjectTemplate({
        id: 'one', type: 'core:sphere', data,
        rotation: { x: 0, y: 0, z: 0 }, scale: { x: 1, y: 1, z: 1 }
    }, options).name;
    assert.equal(capture({ displayLabel: ' Moon ', name: 'Ball' }), 'Moon');
    assert.equal(capture({ displayLabel: '  ', name: 'Ball' }), 'Ball');
    assert.equal(capture({}), 'sphere');
    assert.equal(capture({ displayLabel: 'Moon' }, { name: 'Chosen' }), 'Chosen');
});

test('the Prefab toolbar menu offers backups to people who cannot right-click', () => {
    const recorded = new Set(['a']);
    const pane = Object.create(ObjectTemplatePane.prototype);
    pane.manager = { history: { getRefs: (id) => (recorded.has(id) ? { head: 'h' } : null) } };
    let selected = [];
    pane._selectedTemplates = () => selected;
    const labels = () => pane._backupMenuItems({}).map(({ label }) => label);

    assert.deepEqual(labels(), ['Import Backup…']);
    selected = [{ id: 'a', name: 'Lamp' }];
    assert.deepEqual(labels(), ['Back Up “Lamp”…', 'Import Backup…']);
    selected = [{ id: 'b', name: 'No history' }];
    assert.deepEqual(labels(), ['Import Backup…']);
    selected = [{ id: 'a', name: 'Lamp' }, { id: 'b', name: 'Two' }];
    assert.deepEqual(labels(), ['Import Backup…']);
});

test('drag selection saves exactly the selected objects as one placeable graph without editing the originals', async () => {
    const { grid, calls, activeIds, modules } = managerHarness();
    const root = hierarchyEntity('parent', 'Frame', {
        position: { x: 1, y: 2, z: 3 }, rotation: { x: 0, y: Math.PI / 2, z: 0 }
    });
    const child = hierarchyEntity('child', 'Handle', { components: [{
        id: 'child-parent', type: 'parent-attachment', version: 1, enabled: true,
        properties: { parentObjectId: root.id, localY: 1 }
    }] });
    const outside = hierarchyEntity('outside', 'Outside', { components: structuredClone(child.data.components) });
    const loose = hierarchyEntity('loose', 'Lamp', {
        position: { x: 5, y: 4, z: 8 }, scale: { x: 2, y: 2, z: 2 }
    });
    const all = [root, child, loose, outside];
    const before = structuredClone(all);
    for (const member of all) activeIds.add(member.id);
    modules.set('core.entities', { api: {
        get: id => all.find(member => member.id === id), getAll: () => all, getTypes: () => ['core:cube']
    } });
    const manager = new PrefabManager(grid);
    await manager.init();
    const capture = ids => CoreInventory.api.createPrefabFromSelection.call({ grid, templateManager: manager }, ids);
    const saved = await capture(['child', 'parent', 'loose']);
    assert.equal(saved.nodes[0].data.name, 'Frame');
    assert.equal(saved.nodes.length, 3);
    assert.deepEqual(all, before);
    await manager.instantiate(saved.id, { x: 10, y: 10, z: 10 });
    assert.equal(calls.graphs.length, 1);
    const [frame, handle, lamp] = calls.graphs[0].records;
    for (const record of [handle, lamp]) {
        assert.equal(record.data.components[0].properties.parentObjectId, frame.data.id);
    }
    assert.ok(Math.abs(lamp.data.position.x - 14) < 1e-6);
    assert.ok(Math.abs(lamp.data.position.y - 12) < 1e-6);
    assert.ok(Math.abs(lamp.data.position.z - 15) < 1e-6);
    assert.equal(lamp.data.scale.y, 2);
    await assert.rejects(capture(['parent', 'removed']), /available objects/);
    activeIds.delete('loose');
    await assert.rejects(capture(['parent', 'loose']), /context changed/);
    activeIds.add('loose');
    modules.set('core.permissions', { api: { can: () => false } });
    await assert.rejects(capture(['parent', 'loose']), /copy permission/);
    assert.equal(manager.templates.length, 1);
});
