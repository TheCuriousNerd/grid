import assert from 'node:assert/strict';
import test from 'node:test';

import { cloneComponentInstances } from '../src/modules/core/components/ComponentRegistry.js';
import {
    canCreateObjectTemplate,
    captureObjectTemplate,
    collectTemplateHashes,
    ObjectTemplateManager
} from '../src/modules/core/inventory/ObjectTemplateManager.js';
import { ObjectTemplatePane } from '../src/modules/core/inventory/ObjectTemplatePane.js';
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

test('object template capture strips world identity and preserves authored configuration', () => {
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

test('template eligibility rejects runtime-owned world objects', () => {
    assert.equal(canCreateObjectTemplate(entity()), true);
    assert.equal(canCreateObjectTemplate(entity({ type: 'core:avatar' })), false);
    assert.equal(canCreateObjectTemplate(entity({ type: 'core:window' })), false);
    assert.equal(canCreateObjectTemplate(entity({ data: { transient: true } })), false);
    assert.equal(canCreateObjectTemplate(entity({ data: { generated: true } })), false);
});

test('template hash collection includes root, nested, and component assets', () => {
    const hashes = collectTemplateHashes({
        hash: HASH_A,
        children: [{ properties: { asset: { hash: HASH_B } } }],
        ignored: { hash: 'not-a-hash' }
    });
    assert.deepEqual([...hashes].sort(), [HASH_A, HASH_B]);
});

function managerHarness(stored = null) {
    const calls = { emitted: [], saved: [], spawned: [], prepared: [] };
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
        api: { cloneComponents: (components) => cloneComponentInstances(components) }
    });
    modules.set('core.entities', {
        api: {
            getTypes: () => ['core:cube'],
            get: () => null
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
            showNotification() {}
        }
    });
    return { grid, calls };
}

test('template manager persists per user and instantiates through the undoable UI path', async () => {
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
    assert.equal(calls.emitted.at(-1).name, 'templates:changed');

    const spawned = await manager.instantiate(template.id, { x: 8, y: 1, z: -2 });
    assert.equal(spawned.id, 'spawned-object');
    assert.equal(calls.spawned.length, 1);
    assert.equal(calls.spawned[0].label, 'place template');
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

test('template pane coalesces concurrent placement requests for one card', async () => {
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
    const pane = new ObjectTemplatePane(grid, manager);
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
