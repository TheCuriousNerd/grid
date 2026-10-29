import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { ComponentRegistry } from '../src/modules/core/components/ComponentRegistry.js';
import { createStarterWorldRecords, createStarterSpaceOperations } from '../src/modules/core/ui/StarterWorld.js';
import {
    createCorePhysicsModule,
    createPhysicsColliderComponentDefinition
} from '../src/modules/core/physics/index.js';

function createComponentsStub() {
    const scheduled = new Map();
    const definitions = new Map();
    const scheduler = {};
    return {
        runtime: { scheduler },
        scheduled,
        definitions,
        api: {
            registerScheduledTask(options) {
                if (scheduled.has(options.id)) throw new Error(`duplicate task ${options.id}`);
                scheduled.set(options.id, options);
                let active = true;
                return () => {
                    if (!active) return false;
                    active = false;
                    return scheduled.delete(options.id);
                };
            },
            registerDefinition(definition, options) {
                const entry = { definition, options };
                definitions.set(definition.type, entry);
                let active = true;
                return () => {
                    if (!active || definitions.get(definition.type) !== entry) return false;
                    active = false;
                    return definitions.delete(definition.type);
                };
            },
            getComponentProfile(id) {
                return scheduled.has('core.physics:fixed-step') ? { id, status: 'ready' } : null;
            }
        }
    };
}

async function createHarness({ floor } = {}) {
    let components = createComponentsStub();
    const handlers = new Map();
    const modules = new Map();
    if (floor) modules.set('core.scene', { api: { getGridFloorBounds: () => floor } });
    const grid = {
        moduleId: 'core.physics',
        modules: {
            get(id) {
                if (id === 'core.components') return components;
                return modules.get(id) || null;
            },
            on(event, handler) {
                if (!handlers.has(event)) handlers.set(event, new Set());
                handlers.get(event).add(handler);
            }
        }
    };
    const disposables = [];
    const ctx = { use(value) { if (value) disposables.push(value); return value; } };
    const physics = createCorePhysicsModule();
    modules.set('core.physics', physics);
    await physics.onLoad(grid, ctx);
    return {
        physics,
        grid,
        ctx,
        disposables,
        get components() { return components; },
        replaceComponents() {
            components = createComponentsStub();
            return components;
        },
        setModule(id, value) {
            if (value == null) modules.delete(id);
            else modules.set(id, value);
        },
        emit(event, payload) {
            for (const handler of handlers.get(event) || []) handler(payload);
        },
        disposeContext() {
            for (const disposable of [...disposables].reverse()) {
                if (typeof disposable === 'function') disposable();
                else disposable.dispose?.();
            }
        }
    };
}

function componentContext(harness, component, object, statuses = []) {
    return {
        grid: harness.grid,
        host: { layerId: 0, target: { kind: 'object', id: object.id } },
        target: { kind: 'object', id: object.id },
        object,
        component,
        getComponent: () => component,
        setStatus: (state, message) => statuses.push({ state, message })
    };
}

function objectAt(id, position = { x: 0, y: 1, z: 0 }) {
    const mesh = new THREE.Group();
    const object = {
        id,
        data: { components: [] },
        position: new THREE.Vector3(position.x, position.y, position.z),
        rotation: new THREE.Euler(),
        scale: new THREE.Vector3(1, 1, 1),
        mesh
    };
    mesh.position.copy(object.position);
    return object;
}

function definitionsFor(harness) {
    return Object.fromEntries([...harness.components.definitions]
        .map(([type, entry]) => [type, entry.definition]));
}

test('the playground sphere falls, bounces on its authored pad, and resets without saving simulation motion', async () => {
    const floor = createStarterSpaceOperations('gravity').find(op => op.type === 'space-grid').properties;
    const h = await createHarness({ floor });
    const definitions = definitionsFor(h);
    const runtimes = [], objects = new Map();
    for (const record of createStarterWorldRecords('gravity')) {
        if (!record.data.components?.some(component => component.type === 'rigid-body')) continue;
        const object = objectAt(record.data.id, record.data.position);
        object.data = structuredClone(record.data);
        object.scale.copy(record.data.scale);
        object.mesh.scale.copy(object.scale);
        objects.set(object.id, object);
        for (const component of object.data.components) {
            const definition = definitions[component.type];
            if (!definition) continue;
            component.properties = { ...definition.defaultProperties, ...component.properties };
            const runtime = definition.createRuntime(componentContext(h, component, object));
            runtimes.push(runtime); runtime.start();
        }
    }
    const ball = objects.get('gravity-Try moving this sphere');
    const body = runtimes.find(runtime => runtime.context.component.id === 'gravity-gravity-body');
    const step = () => h.components.scheduled.get('core.physics:fixed-step').run({ delta: 1 / 60 });
    const heights = [];
    for (let i = 0; i < 240; i++) { step(); heights.push(ball.position.y); }
    assert.ok(heights[20] < 3.1, 'gravity pulls the elevated ball down');
    assert.ok(Math.min(...heights) > 0.6, 'the collider catches the radius-0.4 ball on the pad at Y=0.24');
    assert.ok(heights.some((y, index) => index > 0 && y > heights[index - 1] + 0.02), 'the ball rebounds visibly');
    assert.equal(ball.data.position.y, 3.2, 'saving retains the authored drop height');
    assert.equal(definitions['rigid-body'].actions.reset.execute(body), true);
    assert.equal(ball.position.y, 3.2, 'the reset action returns to the authored height');
    step();
    assert.ok(ball.position.y < 3.2 && ball.position.y > 3.19, 'reset clears old momentum before gravity resumes');
    for (const runtime of runtimes.reverse()) runtime.destroy();
    assert.equal(ball.position.y, 3.2);
    h.physics.onUnload(); h.disposeContext();
});

test('core.physics registers a fixed task and four owner-scoped definitions, including after a components reload', async () => {
    const harness = await createHarness();
    const { physics } = harness;
    assert.deepEqual([...harness.components.scheduled], [[
        'core.physics:fixed-step',
        harness.components.scheduled.get('core.physics:fixed-step')
    ]]);
    const task = harness.components.scheduled.get('core.physics:fixed-step');
    assert.equal(task.phase, 'fixed');
    assert.equal(task.continuous, true);
    assert.equal(task.owner, 'core.physics');
    assert.deepEqual([...harness.components.definitions.keys()].sort(), [
        'character-controller', 'physics-collider', 'physics-joint', 'rigid-body'
    ]);
    for (const entry of harness.components.definitions.values()) {
        assert.equal(entry.options.owner, 'core.physics');
        assert.equal(typeof entry.definition.createRuntime, 'function');
    }

    const firstToken = physics.api.getRegistryToken();
    assert.ok(firstToken);
    harness.emit('module:before-unload', { id: 'core.components' });
    assert.equal(harness.components.scheduled.size, 0);
    assert.equal(harness.components.definitions.size, 0);
    const replacement = harness.replaceComponents();
    harness.emit('module:loaded', { id: 'core.components' });
    assert.equal(replacement.scheduled.size, 1);
    assert.equal(replacement.definitions.size, 4);
    assert.equal(physics.api.getRegistryToken(), firstToken);

    const query = physics.query;
    const world = physics.world;
    physics.onUnload();
    assert.equal(query.proxies.size, 0);
    assert.equal(world.bodies.size, 0);
    assert.equal(replacement.scheduled.size, 0);
    assert.equal(replacement.definitions.size, 0);
    harness.disposeContext();
});

test('core.physics exposes bounded owner-scoped queries, bodies, controllers, and config-only snapshots', async () => {
    const harness = await createHarness();
    const { physics } = harness;
    const owner = Symbol('owner');
    const foreign = Symbol('foreign');

    // The module-owned, non-serialized floor preserves the historic y=0 baseline.
    const floorHits = physics.api.raycast({
        origin: { x: 0, y: 2, z: 0 },
        direction: { x: 0, y: -1, z: 0 },
        distance: 10,
        maxResults: 4
    });
    assert.equal(floorHits[0].metadata.spatialKind, 'implicit-ground');

    assert.equal(physics.api.registerProxy(owner, {
        id: 'query-box',
        shape: { type: 'box', halfExtents: { x: 1, y: 1, z: 1 } },
        position: { x: 5, y: 1, z: 0 },
        layers: 2,
        mask: 4,
        metadata: { purpose: 'test' }
    }), 'query-box');
    assert.equal(physics.api.updateProxy(foreign, 'query-box', { enabled: false }), false);
    assert.equal(physics.api.overlapSphere({
        center: { x: 5, y: 1, z: 0 }, radius: 0.25,
        layers: 4, mask: 2, triggers: 'include'
    })[0].proxyId, 'query-box');

    physics.api.createBody(owner, {
        id: 'falling',
        type: 'dynamic',
        position: { x: 0, y: 2, z: 0 },
        shape: { type: 'sphere', radius: 0.25 },
        mass: 1
    });
    assert.equal(physics.api.applyImpulse(foreign, 'falling', { x: 1, y: 0, z: 0 }), false);
    assert.equal(physics.api.applyImpulse(owner, 'falling', { x: 1, y: 0, z: 0 }), true);
    const task = harness.components.scheduled.get('core.physics:fixed-step');
    for (let index = 0; index < 30; index++) task.run({ delta: 1 / 60 });
    assert.equal(physics.api.getBodyState(foreign, 'falling'), null);
    const bodyState = physics.api.getBodyState(owner, 'falling');
    assert.ok(bodyState.position.y < 2);
    assert.ok(bodyState.position.x > 0);

    assert.equal(physics.api.createController(owner, {
        id: 'walker', position: { x: -5, y: 0.92, z: 0 }, radius: 0.3, halfHeight: 0.55
    }), 'walker');
    assert.equal(physics.api.moveController(foreign, 'walker', { x: 1, y: 0, z: 0 }), null);
    const moved = physics.api.moveController(
        owner, 'walker', { x: 1, y: 0, z: 0 }, { deltaTime: 1 / 60 });
    assert.ok(moved.position.x > -4.1);
    assert.equal(physics.api.updateController(owner, 'walker', { stepHeight: 0.4 }), true);
    assert.equal(physics.api.teleportController(owner, 'walker', { x: 2, y: 1, z: 0 }), true);
    assert.equal(physics.api.getControllerState(foreign, 'walker'), null);
    assert.equal(physics.api.getControllerState(owner, 'walker').position.x, 2);

    const snapshot = physics.api.serializeConfiguration(owner);
    assert.throws(() => physics.api.serializeConfiguration(), /owner token/);
    assert.deepEqual(physics.api.serializeConfiguration(foreign).bodies, []);
    assert.equal(snapshot.bodies.some((body) => body.id === 'core.physics:ground'), false);
    assert.equal(snapshot.bodies.some((body) => body.id === 'falling'), true);
    assert.equal(snapshot.controllers.some((controller) => controller.id === 'walker'), true);
    assert.equal(Object.hasOwn(snapshot, 'tick'), false);
    assert.equal(JSON.stringify(snapshot).includes('collisionQueue'), false);
    assert.equal(physics.api.getStats().controllers.count, 1);
    assert.equal(physics.api.getProfilerSnapshot().scheduler.status, 'ready');

    assert.equal(physics.api.removeController(foreign, 'walker'), false);
    assert.equal(physics.api.removeController(owner, 'walker'), true);
    assert.equal(physics.api.removeBody(owner, 'falling'), true);
    assert.equal(physics.api.unregisterProxy(owner, 'query-box'), true);
    physics.onUnload();
    harness.disposeContext();
});

test('public collision and trigger drains are isolated per resource owner', async () => {
    const harness = await createHarness();
    const { physics } = harness;
    const ownerA = Symbol('event-owner-a');
    const ownerB = Symbol('event-owner-b');
    const outsider = Symbol('event-outsider');
    physics.api.createBody(ownerA, {
        id: 'event-wall',
        type: 'static',
        position: { x: 0, y: 10, z: 0 },
        shape: { type: 'box', halfExtents: { x: 1, y: 1, z: 1 } }
    });
    physics.api.createBody(ownerB, {
        id: 'event-ball',
        type: 'dynamic',
        position: { x: 0.75, y: 10, z: 0 },
        gravityScale: 0,
        shape: { type: 'sphere', radius: 0.5 }
    });
    physics.api.createBody(ownerA, {
        id: 'event-sensor',
        type: 'static',
        position: { x: 10, y: 10, z: 0 },
        trigger: true,
        shape: { type: 'box', halfExtents: { x: 1, y: 1, z: 1 } }
    });
    physics.api.createBody(ownerB, {
        id: 'event-probe',
        type: 'dynamic',
        position: { x: 10.5, y: 10, z: 0 },
        gravityScale: 0,
        shape: { type: 'sphere', radius: 0.5 }
    });

    harness.components.scheduled.get('core.physics:fixed-step').run({ delta: 1 / 60 });
    assert.deepEqual(physics.api.drainCollisionEvents(outsider), []);
    assert.deepEqual(physics.api.drainTriggerEvents(outsider), []);
    const collisionsA = physics.api.drainCollisionEvents(ownerA);
    const collisionsB = physics.api.drainCollisionEvents(ownerB);
    assert.equal(collisionsA.length, 1);
    assert.equal(collisionsB.length, 1);
    collisionsA[0].bodyA = 'mutated-by-owner-a';
    assert.notEqual(collisionsB[0].bodyA, 'mutated-by-owner-a',
        'owners receive independent event snapshots');
    assert.equal(physics.api.drainCollisionEvents(ownerA).length, 0);
    assert.equal(physics.api.drainCollisionEvents(ownerB).length, 0);
    assert.equal(physics.api.drainTriggerEvents(ownerA).length, 1);
    assert.equal(physics.api.drainTriggerEvents(ownerB).length, 1);

    physics.onUnload();
    harness.disposeContext();
});

test('hidden and inactive-layer contacts stay internal to simulation', async () => {
    const harness = await createHarness();
    const { physics } = harness;
    const activeLayer = 1;
    harness.setModule('core.spaces', { api: { getActiveLayer: () => activeLayer } });
    harness.setModule('core.permissions', {
        api: { can: (_capability, target) => target?.targetOwnerId !== 'hidden-owner' }
    });
    const hiddenOwner = Symbol('hidden-proxy-owner');
    const hiddenBodyOwner = Symbol('hidden-body-owner');
    const inactiveOwner = Symbol('inactive-proxy-owner');
    const inactiveBodyOwner = Symbol('inactive-body-owner');

    physics.api.registerProxy(hiddenOwner, {
        id: 'hidden-collision-proxy',
        position: { x: 0, y: 10, z: 0 },
        shape: { type: 'sphere', radius: 0.75 },
        metadata: { layerId: activeLayer, ownerId: 'hidden-owner' }
    });
    physics.api.createBody(hiddenBodyOwner, {
        id: 'hidden-collision-body',
        type: 'dynamic',
        position: { x: 0, y: 10, z: 0 },
        gravityScale: 0,
        shape: { type: 'sphere', radius: 0.5 }
    });
    physics.api.registerProxy(inactiveOwner, {
        id: 'inactive-trigger-proxy',
        position: { x: 0, y: 20, z: 0 },
        trigger: true,
        shape: { type: 'sphere', radius: 0.75 },
        metadata: { layerId: activeLayer + 1 }
    });
    physics.api.createBody(inactiveBodyOwner, {
        id: 'inactive-trigger-body',
        type: 'dynamic',
        position: { x: 0, y: 20, z: 0 },
        gravityScale: 0,
        shape: { type: 'sphere', radius: 0.5 }
    });

    assert.equal(physics.api.getProxy('hidden-collision-proxy'), null);
    assert.equal(physics.api.getProxy('inactive-trigger-proxy'), null);
    assert.equal(physics.api.overlapSphere({
        center: { x: 0, y: 10, z: 0 },
        radius: 0.1,
        triggers: 'include'
    }).some((hit) => hit.proxyId === 'hidden-collision-proxy'), false);
    assert.equal(physics.api.overlapSphere({
        center: { x: 0, y: 20, z: 0 },
        radius: 0.1,
        triggers: 'include'
    }).some((hit) => hit.proxyId === 'inactive-trigger-proxy'), false);

    harness.components.scheduled.get('core.physics:fixed-step').run({ delta: 1 / 60 });
    assert.equal([...physics.world.activeCollisions.values()].some((event) =>
        event.proxyA === 'hidden-collision-proxy'
        || event.proxyB === 'hidden-collision-proxy'), true,
    'the internal solver still detects hidden collisions');
    assert.equal([...physics.world.activeTriggers.values()].some((event) =>
        event.proxyA === 'inactive-trigger-proxy'
        || event.proxyB === 'inactive-trigger-proxy'), true,
    'the internal solver still detects inactive-layer triggers');
    assert.deepEqual(physics.api.drainCollisionEvents(hiddenBodyOwner), []);
    assert.deepEqual(physics.api.drainCollisionEvents(hiddenOwner), []);
    assert.deepEqual(physics.api.drainTriggerEvents(inactiveBodyOwner), []);
    assert.deepEqual(physics.api.drainTriggerEvents(inactiveOwner), []);

    physics.onUnload();
    harness.disposeContext();
});

test('unregistering a proxy purges its queued starts without starving owner sentinels', async () => {
    const harness = await createHarness();
    const { physics } = harness;
    const task = harness.components.scheduled.get('core.physics:fixed-step');
    const owner = Symbol('proxy-and-sentinel-owner');
    const removedPairOwner = Symbol('removed-pair-owner');
    const sentinelPairOwner = Symbol('sentinel-pair-owner');
    physics.world.maxEvents = 1;

    physics.api.registerProxy(owner, {
        id: 'queued-then-removed-proxy',
        position: { x: 0, y: 10, z: 0 },
        trigger: true,
        shape: { type: 'sphere', radius: 0.75 }
    });
    physics.api.registerProxy(owner, {
        id: 'kept-sentinel-proxy',
        position: { x: 0, y: 30, z: 0 },
        trigger: true,
        shape: { type: 'sphere', radius: 0.75 }
    });
    physics.api.createBody(removedPairOwner, {
        id: 'removed-pair-body',
        type: 'dynamic',
        position: { x: 0, y: 10, z: 0 },
        gravityScale: 0,
        shape: { type: 'sphere', radius: 0.5 }
    });

    task.run({ delta: 1 / 60 });
    assert.equal(physics.world.triggerEventsByOwner.get(owner)?.length, 1,
        'the removed proxy leaves its start queued');
    assert.deepEqual(physics.api.drainTriggerEvents(removedPairOwner).map((event) => event.type),
        ['start']);
    assert.equal(physics.api.unregisterProxy(owner, 'queued-then-removed-proxy'), true);
    assert.equal(physics.publicEventResources.has(owner), true,
        'the sentinel keeps the public owner alive');
    assert.equal(physics.world.triggerEventsByOwner.has(owner), false,
        'queued events naming the removed proxy are purged without draining');
    assert.deepEqual(physics.api.drainTriggerEvents(removedPairOwner).map((event) => event.type),
        ['end']);

    physics.api.createBody(sentinelPairOwner, {
        id: 'sentinel-pair-body',
        type: 'dynamic',
        position: { x: 0, y: 30, z: 0 },
        gravityScale: 0,
        shape: { type: 'sphere', radius: 0.5 }
    });
    task.run({ delta: 1 / 60 });
    const sentinelEvents = physics.api.drainTriggerEvents(owner);
    assert.deepEqual(sentinelEvents.map((event) => event.type), ['start']);
    assert.equal(sentinelEvents[0].proxyA === 'kept-sentinel-proxy'
        || sentinelEvents[0].proxyB === 'kept-sentinel-proxy', true);
    assert.equal(sentinelEvents.some((event) =>
        event.proxyA === 'queued-then-removed-proxy'
        || event.proxyB === 'queued-then-removed-proxy'), false);

    physics.onUnload();
    harness.disposeContext();
});

test('renaming a body collider delivers a matching sanitized end to its surviving owner', async () => {
    const harness = await createHarness();
    const { physics } = harness;
    const bodyOwner = Symbol('renamed-collider-body-owner');
    const proxyOwner = Symbol('renamed-collider-proxy-owner');
    const oldProxyId = 'physics:renamed-collider-body:old-collider';

    physics.api.registerProxy(proxyOwner, {
        id: 'renamed-collider-survivor',
        position: { x: 0, y: 10, z: 0 },
        shape: { type: 'sphere', radius: 0.75 }
    });
    physics.api.createBody(bodyOwner, {
        id: 'renamed-collider-body',
        type: 'dynamic',
        position: { x: 0, y: 10, z: 0 },
        gravityScale: 0,
        colliders: [{
            id: 'old-collider',
            shape: { type: 'sphere', radius: 0.5 }
        }]
    });

    harness.components.scheduled.get('core.physics:fixed-step').run({ delta: 1 / 60 });
    const bodyStart = physics.api.drainCollisionEvents(bodyOwner);
    const survivingStart = physics.api.drainCollisionEvents(proxyOwner);
    assert.equal(bodyStart.length, 1);
    assert.equal(survivingStart.length, 1);
    assert.equal(survivingStart[0].type, 'start');
    assert.equal(survivingStart[0].proxyA === oldProxyId
        || survivingStart[0].proxyB === oldProxyId, true);

    assert.equal(physics.api.updateBody(bodyOwner, 'renamed-collider-body', {
        colliders: [{
            id: 'new-collider',
            shape: { type: 'sphere', radius: 0.5 }
        }]
    }), true);
    assert.equal(physics.api.getProxy(oldProxyId), null,
        'the removed collider proxy is gone before its end is filtered');
    assert.ok(physics.api.getProxy('renamed-collider-survivor'));

    const survivingEnd = physics.api.drainCollisionEvents(proxyOwner);
    assert.equal(survivingEnd.length, 1);
    assert.deepEqual(survivingEnd[0], {
        type: 'end',
        key: survivingStart[0].key,
        proxyA: survivingStart[0].proxyA,
        proxyB: survivingStart[0].proxyB,
        bodyA: survivingStart[0].bodyA,
        bodyB: survivingStart[0].bodyB,
        tick: physics.world.tick
    });
    assert.deepEqual(physics.api.drainCollisionEvents(bodyOwner), [],
        'the departing collider owner does not receive its own synthetic end');

    physics.onUnload();
    harness.disposeContext();
});

test('trigger-to-collision transitions retain collision history for a later hidden end', async () => {
    const harness = await createHarness();
    const { physics } = harness;
    const activeLayer = 1;
    harness.setModule('core.spaces', { api: { getActiveLayer: () => activeLayer } });
    harness.setModule('core.permissions', {
        api: { can: (_capability, target) => target?.targetOwnerId !== 'hidden-transition' }
    });
    const bodyOwner = Symbol('transition-body-owner');
    const proxyOwner = Symbol('transition-proxy-owner');
    const proxyId = 'trigger-collision-transition-proxy';

    physics.api.registerProxy(proxyOwner, {
        id: proxyId,
        position: { x: 0, y: 10, z: 0 },
        trigger: true,
        shape: { type: 'sphere', radius: 0.75 },
        metadata: { layerId: activeLayer, ownerId: 'visible-transition' }
    });
    physics.api.createBody(bodyOwner, {
        id: 'trigger-collision-transition-body',
        type: 'dynamic',
        position: { x: 0, y: 10, z: 0 },
        gravityScale: 0,
        shape: { type: 'sphere', radius: 0.5 }
    });
    const task = harness.components.scheduled.get('core.physics:fixed-step');

    task.run({ delta: 1 / 60 });
    const triggerStart = physics.api.drainTriggerEvents(bodyOwner);
    assert.deepEqual(triggerStart.map((event) => event.type), ['start']);
    assert.deepEqual(physics.api.drainTriggerEvents(proxyOwner).map((event) => event.type),
        ['start']);

    assert.equal(physics.api.updateProxy(proxyOwner, proxyId, { trigger: false }), true);
    task.run({ delta: 1 / 60 });
    const collisionStart = physics.api.drainCollisionEvents(bodyOwner);
    assert.deepEqual(collisionStart.map((event) => event.type), ['start']);
    assert.equal(collisionStart[0].key, triggerStart[0].key,
        'the pair key stays stable across its in-place mode transition');
    assert.deepEqual(physics.api.drainCollisionEvents(proxyOwner).map((event) => event.type),
        ['start']);
    assert.deepEqual(physics.api.drainTriggerEvents(bodyOwner).map((event) => event.type),
        ['end']);
    assert.deepEqual(physics.api.drainTriggerEvents(proxyOwner).map((event) => event.type),
        ['end']);
    assert.equal(physics.world.eventPairsByOwner.get(bodyOwner)?.size, 1,
        'ending trigger history leaves collision history intact');

    assert.equal(physics.api.updateProxy(proxyOwner, proxyId, {
        metadata: { layerId: activeLayer, ownerId: 'hidden-transition' }
    }), true);
    assert.equal(physics.api.getProxy(proxyId), null);
    assert.equal(physics.api.unregisterProxy(proxyOwner, proxyId), true);
    const hiddenEnd = physics.api.drainCollisionEvents(bodyOwner);
    assert.equal(hiddenEnd.length, 1);
    assert.deepEqual(hiddenEnd[0], {
        type: 'end',
        key: collisionStart[0].key,
        proxyA: collisionStart[0].proxyA,
        proxyB: collisionStart[0].proxyB,
        bodyA: collisionStart[0].bodyA,
        bodyB: collisionStart[0].bodyB,
        tick: physics.world.tick
    });
    assert.deepEqual(physics.api.drainCollisionEvents(proxyOwner), []);

    physics.onUnload();
    harness.disposeContext();
});

test('departing proxies preserve same-owner pair history independent of pair order', async (t) => {
    const orders = [
        {
            name: 'same-owner pair first',
            sameBodyId: 'a-same-owner-body',
            foreignBodyId: 'z-foreign-owner-body'
        },
        {
            name: 'foreign-owner pair first',
            sameBodyId: 'z-same-owner-body',
            foreignBodyId: 'a-foreign-owner-body'
        }
    ];
    for (const order of orders) {
        await t.test(order.name, async () => {
            const harness = await createHarness();
            const { physics } = harness;
            const ownerA = Symbol(`mixed-owner-a:${order.name}`);
            const ownerB = Symbol(`mixed-owner-b:${order.name}`);
            const departingProxyId = `departing-mixed-proxy:${order.name}`;
            const sameProxyId = `physics:${order.sameBodyId}:main`;
            const foreignProxyId = `physics:${order.foreignBodyId}:main`;

            physics.api.registerProxy(ownerA, {
                id: departingProxyId,
                position: { x: 0, y: 10, z: 0 },
                trigger: true,
                shape: { type: 'sphere', radius: 2 }
            });
            physics.api.createBody(ownerA, {
                id: order.sameBodyId,
                type: 'dynamic',
                position: { x: -1.5, y: 10, z: 0 },
                gravityScale: 0,
                shape: { type: 'sphere', radius: 0.4 }
            });
            physics.api.createBody(ownerB, {
                id: order.foreignBodyId,
                type: 'dynamic',
                position: { x: 1.5, y: 10, z: 0 },
                gravityScale: 0,
                shape: { type: 'sphere', radius: 0.4 }
            });

            harness.components.scheduled.get('core.physics:fixed-step')
                .run({ delta: 1 / 60 });
            const queuedA = physics.world.triggerEventsByOwner.get(ownerA);
            assert.equal(queuedA?.length, 2);
            const sameStart = queuedA.find((event) =>
                event.proxyA === sameProxyId || event.proxyB === sameProxyId);
            const foreignStart = queuedA.find((event) =>
                event.proxyA === foreignProxyId || event.proxyB === foreignProxyId);
            assert.ok(sameStart);
            assert.ok(foreignStart);
            assert.equal(physics.world.eventPairsByOwner.get(ownerA)?.size, 2);

            assert.equal(physics.api.unregisterProxy(ownerA, departingProxyId), true);
            const eventsA = physics.api.drainTriggerEvents(ownerA);
            assert.deepEqual(eventsA.map((event) => [event.type, event.key]), [
                ['start', sameStart.key],
                ['end', sameStart.key]
            ]);
            assert.equal(eventsA.some((event) => event.key === foreignStart.key), false,
                'A-owned P/R history is purged');
            const eventsB = physics.api.drainTriggerEvents(ownerB);
            assert.deepEqual(eventsB.map((event) => [event.type, event.key]), [
                ['start', foreignStart.key],
                ['end', foreignStart.key]
            ]);
            assert.equal(physics.world.eventPairsByOwner.has(ownerA), false);

            physics.onUnload();
            harness.disposeContext();
        });
    }
});

test('unregistering after repeated natural separations purges the full proxy event backlog', async () => {
    const harness = await createHarness();
    const { physics } = harness;
    const task = harness.components.scheduled.get('core.physics:fixed-step');
    const owner = Symbol('cycling-proxy-owner');
    const cyclingBodyOwner = Symbol('cycling-body-owner');
    const sentinelBodyOwner = Symbol('cycling-sentinel-body-owner');
    physics.world.maxEvents = 4;

    physics.api.registerProxy(owner, {
        id: 'cycling-trigger-proxy',
        position: { x: 0, y: 10, z: 0 },
        trigger: true,
        shape: { type: 'sphere', radius: 0.75 }
    });
    physics.api.registerProxy(owner, {
        id: 'cycling-sentinel-proxy',
        position: { x: 0, y: 30, z: 0 },
        trigger: true,
        shape: { type: 'sphere', radius: 0.75 }
    });
    physics.api.createBody(cyclingBodyOwner, {
        id: 'cycling-trigger-body',
        type: 'dynamic',
        position: { x: 0, y: 10, z: 0 },
        gravityScale: 0,
        shape: { type: 'sphere', radius: 0.5 }
    });

    for (let cycle = 0; cycle < 2; cycle++) {
        task.run({ delta: 1 / 60 });
        assert.equal(physics.api.setBodyTransform(cyclingBodyOwner, 'cycling-trigger-body', {
            position: { x: 0, y: 15, z: 0 },
            resetVelocity: true
        }), true);
        task.run({ delta: 1 / 60 });
        if (cycle === 0) {
            assert.equal(physics.api.setBodyTransform(cyclingBodyOwner, 'cycling-trigger-body', {
                position: { x: 0, y: 10, z: 0 },
                resetVelocity: true
            }), true);
        }
    }
    const queued = physics.world.triggerEventsByOwner.get(owner);
    assert.deepEqual(queued?.map((event) => event.type), ['start', 'end', 'start', 'end']);
    assert.equal(queued?.every((event) =>
        event.proxyA === 'cycling-trigger-proxy'
        || event.proxyB === 'cycling-trigger-proxy'), true);
    assert.equal([...physics.world.activeTriggers.values()].some((event) =>
        event.proxyA === 'cycling-trigger-proxy'
        || event.proxyB === 'cycling-trigger-proxy'), false,
    'the pair separated naturally before unregister');

    assert.equal(physics.api.unregisterProxy(owner, 'cycling-trigger-proxy'), true);
    assert.equal(physics.publicEventResources.has(owner), true,
        'the sentinel keeps the proxy owner registered');
    assert.equal(physics.world.triggerEventsByOwner.has(owner), false,
        'every queued start and end naming the removed proxy is purged');

    physics.api.createBody(sentinelBodyOwner, {
        id: 'cycling-sentinel-body',
        type: 'dynamic',
        position: { x: 0, y: 30, z: 0 },
        gravityScale: 0,
        shape: { type: 'sphere', radius: 0.5 }
    });
    task.run({ delta: 1 / 60 });
    const sentinelEvents = physics.api.drainTriggerEvents(owner);
    assert.deepEqual(sentinelEvents.map((event) => event.type), ['start']);
    assert.equal(sentinelEvents[0].proxyA === 'cycling-sentinel-proxy'
        || sentinelEvents[0].proxyB === 'cycling-sentinel-proxy', true);

    physics.onUnload();
    harness.disposeContext();
});

test('system, internal, and component owners never accumulate public event queues', async () => {
    const harness = await createHarness();
    const { physics } = harness;
    harness.setModule('core.spaces', { api: { getActiveLayer: () => 0 } });
    harness.setModule('core.permissions', { api: { can: () => true } });
    const task = harness.components.scheduled.get('core.physics:fixed-step');
    const groundOwner = Symbol('public-ground-probe');
    const internalOwner = physics.world.proxyOwner;
    const internalProbeOwner = Symbol('public-internal-probe');
    const componentProbeOwner = Symbol('public-component-probe');

    physics.api.createBody(groundOwner, {
        id: 'public-ground-probe',
        type: 'dynamic',
        position: { x: 0, y: 0.2, z: 0 },
        gravityScale: 0,
        shape: { type: 'sphere', radius: 0.25 }
    });
    physics.query.registerProxy(internalOwner, {
        id: 'internal-trigger',
        position: { x: 0, y: 10, z: 0 },
        trigger: true,
        shape: { type: 'sphere', radius: 0.75 }
    });
    physics.api.createBody(internalProbeOwner, {
        id: 'public-internal-probe',
        type: 'dynamic',
        position: { x: 0, y: 10, z: 0 },
        gravityScale: 0,
        shape: { type: 'sphere', radius: 0.5 }
    });

    const definitions = definitionsFor(harness);
    const componentObject = objectAt('component-event-object', { x: 0, y: 20, z: 0 });
    const componentCollider = {
        id: 'component-event-collider',
        type: 'physics-collider',
        version: 1,
        enabled: true,
        properties: {
            ...definitions['physics-collider'].defaultProperties,
            trigger: true
        }
    };
    const componentBody = {
        id: 'component-event-body',
        type: 'rigid-body',
        version: 1,
        enabled: true,
        properties: {
            ...definitions['rigid-body'].defaultProperties,
            bodyType: 'static'
        }
    };
    componentObject.data.components = [componentCollider, componentBody];
    const colliderRuntime = definitions['physics-collider'].createRuntime(
        componentContext(harness, componentCollider, componentObject));
    const bodyRuntime = definitions['rigid-body'].createRuntime(
        componentContext(harness, componentBody, componentObject));
    colliderRuntime.start();
    bodyRuntime.start();
    physics.api.createBody(componentProbeOwner, {
        id: 'public-component-probe',
        type: 'dynamic',
        position: { x: 0, y: 20, z: 0 },
        gravityScale: 0,
        shape: { type: 'sphere', radius: 0.5 }
    });

    task.run({ delta: 1 / 60 });

    assert.deepEqual(physics.api.drainCollisionEvents(groundOwner).map((event) => event.type),
        ['start']);
    assert.deepEqual(physics.api.drainTriggerEvents(internalProbeOwner).map((event) => event.type),
        ['start']);
    assert.deepEqual(physics.api.drainTriggerEvents(componentProbeOwner).map((event) => event.type),
        ['start']);
    for (const ownerToken of [
        physics.systemOwnerToken,
        internalOwner,
        colliderRuntime.ownerToken,
        bodyRuntime.ownerToken
    ]) {
        assert.equal(physics.world.collisionEventsByOwner.has(ownerToken), false);
        assert.equal(physics.world.triggerEventsByOwner.has(ownerToken), false);
    }

    bodyRuntime.destroy();
    colliderRuntime.destroy();
    physics.onUnload();
    harness.disposeContext();
});

test('removing public proxies and bodies emits one end only to the surviving owner', async () => {
    const harness = await createHarness();
    const { physics } = harness;
    const task = harness.components.scheduled.get('core.physics:fixed-step');
    const removedProxyOwner = Symbol('removed-proxy-owner');
    const proxySurvivorOwner = Symbol('proxy-survivor-owner');
    const removedBodyOwner = Symbol('removed-body-owner');
    const bodySurvivorOwner = Symbol('body-survivor-owner');

    physics.api.registerProxy(removedProxyOwner, {
        id: 'removed-trigger-proxy',
        position: { x: 0, y: 10, z: 0 },
        trigger: true,
        shape: { type: 'sphere', radius: 0.75 }
    });
    physics.api.createBody(proxySurvivorOwner, {
        id: 'proxy-trigger-survivor',
        type: 'dynamic',
        position: { x: 0, y: 10, z: 0 },
        gravityScale: 0,
        shape: { type: 'sphere', radius: 0.5 }
    });
    physics.api.createBody(removedBodyOwner, {
        id: 'removed-trigger-body',
        type: 'static',
        position: { x: 0, y: 20, z: 0 },
        trigger: true,
        shape: { type: 'sphere', radius: 0.75 }
    });
    physics.api.createBody(bodySurvivorOwner, {
        id: 'body-trigger-survivor',
        type: 'dynamic',
        position: { x: 0, y: 20, z: 0 },
        gravityScale: 0,
        shape: { type: 'sphere', radius: 0.5 }
    });

    task.run({ delta: 1 / 60 });
    for (const ownerToken of [
        removedProxyOwner,
        proxySurvivorOwner,
        removedBodyOwner,
        bodySurvivorOwner
    ]) {
        assert.deepEqual(physics.api.drainTriggerEvents(ownerToken).map((event) => event.type),
            ['start']);
    }

    assert.equal(physics.api.unregisterProxy(removedProxyOwner, 'removed-trigger-proxy'), true);
    assert.equal(physics.api.removeBody(removedBodyOwner, 'removed-trigger-body'), true);
    assert.deepEqual(physics.api.drainTriggerEvents(proxySurvivorOwner).map((event) => event.type),
        ['end']);
    assert.deepEqual(physics.api.drainTriggerEvents(bodySurvivorOwner).map((event) => event.type),
        ['end']);
    for (const ownerToken of [removedProxyOwner, removedBodyOwner]) {
        assert.deepEqual(physics.api.drainTriggerEvents(ownerToken), []);
        assert.equal(physics.publicEventResources.has(ownerToken), false);
        assert.equal(physics.world.triggerEventsByOwner.has(ownerToken), false);
    }

    task.run({ delta: 1 / 60 });
    assert.deepEqual(physics.api.drainTriggerEvents(proxySurvivorOwner), []);
    assert.deepEqual(physics.api.drainTriggerEvents(bodySurvivorOwner), []);
    assert.equal(physics.world.triggerEventsByOwner.has(removedProxyOwner), false);
    assert.equal(physics.world.triggerEventsByOwner.has(removedBodyOwner), false);

    physics.onUnload();
    harness.disposeContext();
});

test('a stable proxy id with a new owner generation reconciles end before start', async () => {
    const harness = await createHarness();
    const { physics } = harness;
    const task = harness.components.scheduled.get('core.physics:fixed-step');
    const bodyOwner = Symbol('generation-body-owner');
    const oldOwner = Symbol('generation-old-owner');
    const newOwner = Symbol('generation-new-owner');
    const descriptor = {
        id: 'generation-trigger',
        position: { x: 0, y: 10, z: 0 },
        trigger: true,
        shape: { type: 'sphere', radius: 0.75 }
    };

    physics.api.createBody(bodyOwner, {
        id: 'generation-probe',
        type: 'dynamic',
        position: { x: 0, y: 10, z: 0 },
        gravityScale: 0,
        shape: { type: 'sphere', radius: 0.5 }
    });
    physics.api.registerProxy(oldOwner, descriptor);
    physics.api.registerProxy(newOwner, {
        id: 'new-owner-event-sentinel',
        position: { x: 100, y: 100, z: 100 },
        trigger: true,
        shape: { type: 'sphere', radius: 0.25 }
    });

    task.run({ delta: 1 / 60 });
    assert.deepEqual(physics.api.drainTriggerEvents(oldOwner).map((event) => event.type),
        ['start']);
    assert.deepEqual(physics.api.drainTriggerEvents(bodyOwner).map((event) => event.type),
        ['start']);

    assert.equal(physics.query.unregisterProxy(oldOwner, descriptor.id), true);
    assert.equal(physics.query.registerProxy(newOwner, descriptor), descriptor.id);
    task.run({ delta: 1 / 60 });

    const oldEvents = physics.api.drainTriggerEvents(oldOwner);
    const newEvents = physics.api.drainTriggerEvents(newOwner);
    const bodyEvents = physics.api.drainTriggerEvents(bodyOwner);
    assert.deepEqual(oldEvents.map((event) => event.type), ['end']);
    assert.deepEqual(newEvents.map((event) => event.type), ['start']);
    assert.deepEqual(bodyEvents.map((event) => event.type), ['end', 'start']);
    assert.equal(oldEvents[0].key, newEvents[0].key);
    assert.equal(bodyEvents[0].key, bodyEvents[1].key);

    physics.onUnload();
    harness.disposeContext();
});

test('pair identities stay distinct when stable proxy ids contain newlines', async () => {
    const harness = await createHarness();
    const { physics } = harness;
    const firstBodyOwner = Symbol('newline-first-body');
    const secondBodyOwner = Symbol('newline-second-body');
    const firstProxyOwner = Symbol('newline-first-proxy');
    const secondProxyOwner = Symbol('newline-second-proxy');

    physics.api.createBody(firstBodyOwner, {
        id: 'a',
        type: 'dynamic',
        position: { x: 0, y: 10, z: 0 },
        gravityScale: 0,
        shape: { type: 'sphere', radius: 0.5 }
    });
    physics.api.registerProxy(firstProxyOwner, {
        id: 'z:main\nzz',
        position: { x: 0, y: 10, z: 0 },
        trigger: true,
        shape: { type: 'sphere', radius: 0.75 }
    });
    physics.api.createBody(secondBodyOwner, {
        id: 'a:main\nz',
        type: 'dynamic',
        position: { x: 0, y: 20, z: 0 },
        gravityScale: 0,
        shape: { type: 'sphere', radius: 0.5 }
    });
    physics.api.registerProxy(secondProxyOwner, {
        id: 'zz',
        position: { x: 0, y: 20, z: 0 },
        trigger: true,
        shape: { type: 'sphere', radius: 0.75 }
    });

    harness.components.scheduled.get('core.physics:fixed-step').run({ delta: 1 / 60 });
    assert.equal(physics.world.activeTriggers.size, 2);
    const first = physics.api.drainTriggerEvents(firstBodyOwner);
    const second = physics.api.drainTriggerEvents(secondBodyOwner);
    assert.equal(first.length, 1);
    assert.equal(second.length, 1);
    assert.notEqual(first[0].key, second[0].key);

    physics.onUnload();
    harness.disposeContext();
});

test('physics component runtimes compose colliders into bodies, write presentation transforms, and clean up exactly once', async () => {
    const harness = await createHarness();
    const { physics } = harness;
    const definitions = Object.fromEntries([...harness.components.definitions]
        .map(([type, entry]) => [type, entry.definition]));
    const object = objectAt('crate', { x: 0, y: 2, z: 0 });
    const collider = {
        id: 'collider-1', type: 'physics-collider', version: 1, enabled: true,
        properties: {
            ...definitions['physics-collider'].defaultProperties,
            shape: 'sphere', radius: 0.25
        }
    };
    const body = {
        id: 'body-1', type: 'rigid-body', version: 1, enabled: true,
        properties: {
            ...definitions['rigid-body'].defaultProperties,
            bodyType: 'dynamic'
        }
    };
    object.data.components = [collider, body];
    const colliderRuntime = definitions['physics-collider'].createRuntime(
        componentContext(harness, collider, object));
    const bodyRuntime = definitions['rigid-body'].createRuntime(
        componentContext(harness, body, object));
    colliderRuntime.start();
    assert.equal(physics.api.getStats().queries.proxyCount, 2); // ground + standalone
    bodyRuntime.start();
    assert.equal(physics.api.getStats().world.bodyCount, 2); // ground + authored body
    assert.equal(physics.api.getStats().queries.proxyCount, 2); // no duplicate standalone proxy

    const task = harness.components.scheduled.get('core.physics:fixed-step');
    const startY = object.position.y;
    for (let index = 0; index < 12; index++) task.run({ delta: 1 / 60 });
    assert.ok(object.position.y < startY, 'fixed work writes the dynamic pose to the entity');
    assert.equal(object.mesh.position.y, object.position.y);
    const serialized = physics.api.serializeConfiguration(bodyRuntime.ownerToken);
    assert.equal(serialized.bodies.some((entry) => entry.id === body.id), false,
        'component configuration remains owned by the serialized component record');

    assert.equal(bodyRuntime.destroy(), true);
    assert.equal(bodyRuntime.destroy(), false);
    assert.equal(physics.api.getStats().world.bodyCount, 1);
    assert.equal(physics.api.getStats().queries.proxyCount, 2,
        'removing a body restores its standalone component collider');
    assert.equal(colliderRuntime.destroy(), true);
    assert.equal(colliderRuntime.destroy(), false);
    assert.equal(physics.api.getStats().queries.proxyCount, 1);
    physics.onUnload();
    harness.disposeContext();
});

test('shared dynamic bodies use owner snapshots, follower interpolation, and authority commands', async () => {
    const harness = await createHarness();
    const definitions = definitionsFor(harness);
    const definition = definitions['rigid-body'];
    const object = objectAt('shared-crate', { x: 1, y: 2, z: 3 });
    const component = {
        id: 'shared-body',
        type: 'rigid-body',
        version: 1,
        enabled: true,
        properties: {
            ...definition.defaultProperties,
            bodyType: 'dynamic',
            gravityScale: 0
        }
    };
    object.data.components = [component];
    const statuses = [];
    const commands = [];
    const context = {
        ...componentContext(harness, component, object, statuses),
        replication: {
            isEnabled: () => true,
            isShared: () => true,
            isAuthority: () => false,
            sendCommand: async (name, args) => {
                commands.push({ name, args });
                return { sent: true, accepted: true };
            }
        }
    };
    const runtime = definition.createRuntime(context);
    assert.equal(definition.replication.runtime.isActive(runtime), true);
    component.properties.bodyType = 'static';
    assert.equal(definition.replication.runtime.isActive(runtime), false,
        'static bodies do not enter the runtime snapshot stream');
    component.properties.bodyType = 'kinematic';
    assert.equal(definition.replication.runtime.isActive(runtime), false,
        'kinematic bodies do not enter the runtime snapshot stream');
    component.properties.bodyType = 'dynamic';
    component.properties.syncSimulation = false;
    assert.equal(definition.replication.runtime.isActive(runtime), false,
        'locally simulated dynamic bodies do not enter the runtime snapshot stream');
    component.properties.syncSimulation = true;
    component.properties.enabled = false;
    assert.equal(definition.replication.runtime.isActive(runtime), false,
        'disabled dynamic bodies do not enter the runtime snapshot stream');
    component.properties.enabled = true;
    assert.equal(definition.replication.runtime.isActive(runtime), true,
        're-enabling shared dynamic simulation reopens the snapshot stream');
    runtime.start();
    await runtime.onReplicationRegistered();
    assert.equal(
        harness.physics.api.getBodyState(runtime.ownerToken, component.id).type,
        'kinematic',
        'a follower never runs a competing dynamic simulation'
    );
    assert.ok(statuses.some((entry) => entry.message === 'Awaiting physics authority'));

    const from = {
        stateVersion: 1,
        enabled: true,
        bodyType: 'dynamic',
        position: { x: 0, y: 0, z: 0 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
        velocity: { x: 2, y: 0, z: 0 },
        angularVelocity: { x: 0, y: 0, z: 0 },
        sleeping: false
    };
    const to = {
        ...from,
        position: { x: 10, y: 4, z: -2 },
        rotation: { x: 0, y: 1, z: 0, w: 0 },
        velocity: { x: 4, y: 2, z: 0 },
        sleeping: true
    };
    assert.equal(definition.replication.runtime.validateState(from), true);
    const midpoint = definition.replication.runtime.interpolateState(from, to, 0.5);
    assert.deepEqual(midpoint.position, { x: 5, y: 2, z: -1 });
    assert.deepEqual(midpoint.velocity, { x: 3, y: 1, z: 0 });
    assert.ok(Math.abs(midpoint.rotation.y - Math.SQRT1_2) < 1e-9);
    assert.ok(Math.abs(midpoint.rotation.w - Math.SQRT1_2) < 1e-9);
    assert.equal(runtime.applyReplicatedState(midpoint), true);
    assert.deepEqual(object.position.toArray(), [5, 2, -1]);

    assert.equal(await runtime.applyImpulse({ x: 1, y: 2, z: 3 }), true);
    assert.deepEqual(commands, [{
        name: 'applyImpulse',
        args: { value: { x: 1, y: 2, z: 3 } }
    }]);
    assert.equal(
        definition.replication.runtime.validateCommand(
            runtime, 'applyForce', { value: { x: Infinity, y: 0, z: 0 } }),
        false
    );

    runtime.destroy();
    harness.physics.onUnload();
    harness.disposeContext();
});

test('disabling core.physics gates fixed work and enabling resumes the same live body', async () => {
    const harness = await createHarness();
    const { physics } = harness;
    const owner = Symbol('lifecycle');
    physics.api.createBody(owner, {
        id: 'moving', type: 'dynamic', position: { x: 0, y: 5, z: 0 },
        velocity: { x: 3, y: 0, z: 0 }, gravityScale: 0,
        canSleep: false, shape: { type: 'sphere', radius: 0.25 }
    });
    const task = harness.components.scheduled.get('core.physics:fixed-step');
    // New bodies wait out the creation hold (a few quiet steps) before moving.
    for (let index = 0; index < 4; index++) task.run({ delta: 1 / 60 });
    const beforeDisable = physics.api.getBodyState(owner, 'moving');
    assert.ok(beforeDisable.position.x > 0, 'the body moves once the creation hold releases');
    const tick = physics.world.tick;

    physics.onDisable();
    task.run({ delta: 1 / 60 });
    assert.deepEqual(physics.api.getBodyState(owner, 'moving'), beforeDisable);
    assert.equal(physics.world.tick, tick);

    physics.onEnable();
    task.run({ delta: 1 / 60 });
    assert.ok(physics.api.getBodyState(owner, 'moving').position.x > beforeDisable.position.x);
    assert.equal(physics.world.tick, tick + 1);
    physics.onUnload();
    harness.disposeContext();
});

test('component persistence uses Euler rotations and fallback colliders follow scale and active layer', async () => {
    const harness = await createHarness();
    const { physics } = harness;
    harness.setModule('core.spaces', { api: { getActiveLayer: () => 0 } });
    harness.setModule('core.permissions', { api: { can: () => true } });
    const definitions = definitionsFor(harness);
    const dynamicObject = objectAt('rotated', { x: 0, y: 3, z: 0 });
    dynamicObject.rotation.set(0, Math.PI / 2, 0);
    const dynamicBody = {
        id: 'rotated-body', type: 'rigid-body', version: 1, enabled: true,
        properties: {
            ...definitions['rigid-body'].defaultProperties,
            bodyType: 'dynamic', gravityScale: 0
        }
    };
    dynamicObject.data.components = [dynamicBody];
    const dynamicRuntime = definitions['rigid-body'].createRuntime(
        componentContext(harness, dynamicBody, dynamicObject));
    dynamicRuntime.start();
    const persistence = dynamicObject[Symbol.for('grid.entity.persistenceTransformOverride')];
    assert.ok(Math.abs(persistence.transform.rotation.y - Math.PI / 2) < 1e-8,
        'the persistence override stores Euler radians rather than quaternion components');

    const scaledObject = objectAt('scaled', { x: 10, y: 4, z: 0 });
    const staticBody = {
        id: 'scaled-body', type: 'rigid-body', version: 1, enabled: true,
        properties: {
            ...definitions['rigid-body'].defaultProperties,
            bodyType: 'static'
        }
    };
    scaledObject.data.components = [staticBody];
    const scaledRuntime = definitions['rigid-body'].createRuntime(
        componentContext(harness, staticBody, scaledObject));
    scaledRuntime.start();
    scaledObject.scale.set(2, 3, 4);
    scaledRuntime.updateFrame();
    const proxy = physics.api.getProxy('physics:scaled-body:default');
    assert.equal(proxy.aabb.max.x - proxy.aabb.min.x, 2);
    assert.equal(proxy.aabb.max.y - proxy.aabb.min.y, 3);
    assert.equal(proxy.aabb.max.z - proxy.aabb.min.z, 4);
    assert.equal(proxy.metadata.layerId, 0);

    scaledRuntime.destroy();
    dynamicRuntime.destroy();
    physics.onUnload();
    harness.disposeContext();
});

test('a consumed collider ignores physics-authored pose changes and allows its body to sleep', async () => {
    const harness = await createHarness();
    const { physics } = harness;
    const definitions = definitionsFor(harness);
    const object = objectAt('sleeping-crate', { x: 0, y: 5, z: 0 });
    const collider = {
        id: 'sleep-collider', type: 'physics-collider', version: 1, enabled: true,
        properties: {
            ...definitions['physics-collider'].defaultProperties,
            shape: 'sphere', radius: 0.25
        }
    };
    const body = {
        id: 'sleep-body', type: 'rigid-body', version: 1, enabled: true,
        properties: {
            ...definitions['rigid-body'].defaultProperties,
            bodyType: 'dynamic', gravityScale: 0, sleepDelay: 0.02
        }
    };
    object.data.components = [collider, body];
    const colliderRuntime = definitions['physics-collider'].createRuntime(
        componentContext(harness, collider, object));
    const bodyRuntime = definitions['rigid-body'].createRuntime(
        componentContext(harness, body, object));
    colliderRuntime.start();
    bodyRuntime.start();
    colliderRuntime.updateFrame(); // adopt the consumed-collider snapshot once

    const updateBody = physics.world.updateBody.bind(physics.world);
    let bodyRebuilds = 0;
    physics.world.updateBody = (...args) => {
        bodyRebuilds++;
        return updateBody(...args);
    };
    const task = harness.components.scheduled.get('core.physics:fixed-step');
    for (let index = 0; index < 4; index++) {
        task.run({ delta: 1 / 60 });
        colliderRuntime.updateFrame();
    }
    assert.equal(bodyRebuilds, 0);
    assert.equal(physics.api.getBodyState(bodyRuntime.ownerToken, body.id).sleeping, true);

    bodyRuntime.destroy();
    colliderRuntime.destroy();
    physics.onUnload();
    harness.disposeContext();
});

test('controller updates preserve live state and restore the old controller after replacement failure', async () => {
    const harness = await createHarness();
    const { physics } = harness;
    const owner = Symbol('controller-owner');
    physics.api.createController(owner, {
        id: 'stable-controller', position: { x: 1, y: 8, z: 3 },
        velocity: { x: 2, y: 3, z: 4 }
    });
    physics.api.teleportController(owner, 'stable-controller', { x: 9, y: 8, z: 7 }, {
        resetVelocity: false
    });
    physics.api.setControllerVelocity(owner, 'stable-controller', { x: 5, y: 6, z: 7 });
    assert.equal(physics.api.updateController(owner, 'stable-controller', { stepHeight: 0.5 }), true);
    const preserved = physics.api.getControllerState(owner, 'stable-controller');
    assert.deepEqual(preserved.position, { x: 9, y: 8, z: 7 });
    assert.deepEqual(preserved.velocity, { x: 5, y: 6, z: 7 });

    const registerProxy = physics.query.registerProxy.bind(physics.query);
    let rejectOnce = true;
    physics.query.registerProxy = (...args) => {
        if (rejectOnce && args[1]?.id === 'character:stable-controller') {
            rejectOnce = false;
            throw new Error('replacement rejected');
        }
        return registerProxy(...args);
    };
    assert.throws(() => physics.api.updateController(
        owner, 'stable-controller', { groundSnap: 0.4 }), /replacement rejected/);
    physics.query.registerProxy = registerProxy;
    assert.deepEqual(physics.api.getControllerState(owner, 'stable-controller'), preserved);
    assert.ok(physics.api.getProxy('character:stable-controller'));

    physics.onUnload();
    harness.disposeContext();
});

test('component-addressed character movement enforces active-layer modify permission', async () => {
    const harness = await createHarness();
    const { physics } = harness;
    const owner = Symbol('managed-controller-owner');
    let activeLayer = 4;
    let canModify = false;
    const permissionCalls = [];
    const activeIds = new Set(['managed-object']);
    const managedObject = {
        id: 'managed-object',
        data: {
            owner: 'object-owner',
            mutationAccess: { mode: 'layer-editors' }
        }
    };
    harness.setModule('core.spaces', { api: {
        getActiveLayer: () => activeLayer,
        getActiveEntityIds: () => activeIds
    } });
    harness.setModule('core.entities', { api: {
        get: (id) => id === managedObject.id ? managedObject : null
    } });
    harness.setModule('core.permissions', { api: {
        can(action, options) {
            permissionCalls.push({ action, options });
            return action === 'entity:modify' && canModify;
        }
    } });
    physics.api.createController(owner, {
        id: 'managed-character',
        componentManaged: true,
        position: { x: 0, y: 3, z: 0 },
        groundSnap: 0,
        metadata: {
            objectId: managedObject.id,
            layerId: 4,
            ownerId: 'object-owner',
            targetAccess: { mode: 'layer-editors' }
        }
    });

    assert.equal(physics.api.moveCharacter(
        'managed-character', { x: 1, y: 0, z: 0 }), null);
    assert.equal(physics.api.getControllerState(
        owner, 'managed-character').position.x, 0);
    assert.deepEqual(permissionCalls.at(-1), {
        action: 'entity:modify',
        options: {
            layerId: 4,
            targetOwnerId: 'object-owner',
            targetAccess: { mode: 'layer-editors' }
        }
    });

    canModify = true;
    managedObject.data.owner = 'replacement-owner';
    managedObject.data.mutationAccess = { mode: 'specific', publicKeys: ['editor-key'] };
    assert.ok(physics.api.moveCharacter(
        'managed-character', { x: 1, y: 0, z: 0 }).position.x > 0.9);
    assert.deepEqual(permissionCalls.at(-1), {
        action: 'entity:modify',
        options: {
            layerId: 4,
            targetOwnerId: 'replacement-owner',
            targetAccess: { mode: 'specific', publicKeys: ['editor-key'] }
        }
    }, 'component-addressed movement resolves live entity authority at call time');
    activeLayer = 5;
    activeIds.delete(managedObject.id);
    assert.equal(physics.api.teleportCharacter(
        'managed-character', { x: 10, y: 3, z: 0 }), false);
    assert.ok(physics.api.getControllerState(
        owner, 'managed-character').position.x < 10);

    physics.onUnload();
    harness.disposeContext();
});

test('public queries cannot forge layer or permission bypass while internal simulation remains live', async () => {
    const harness = await createHarness();
    const { physics } = harness;
    let activeLayer = 1;
    let canView = true;
    const viewCalls = [];
    harness.setModule('core.spaces', { api: { getActiveLayer: () => activeLayer } });
    harness.setModule('core.permissions', { api: {
        can(action, options) {
            viewCalls.push({ action, options });
            return action === 'entity:view' && canView;
        }
    } });
    const owner = Symbol('query-owner');
    physics.api.registerProxy(owner, {
        id: 'layer-two',
        shape: { type: 'sphere', radius: 1 },
        position: { x: 20, y: 10, z: 0 },
        metadata: { layerId: 2, ownerId: 'remote-owner' }
    });
    physics.api.registerProxy(owner, {
        id: 'not-queryable',
        shape: { type: 'sphere', radius: 1 },
        position: { x: 22, y: 10, z: 0 },
        metadata: { layerId: 2, queryable: false }
    });
    physics.api.createBody(owner, {
        id: 'compound-private',
        type: 'static',
        position: { x: 24, y: 10, z: 0 },
        metadata: { layerId: 2, classification: 'private' },
        colliders: [{
            id: 'one',
            shape: { type: 'box', halfExtents: { x: 1, y: 1, z: 1 } }
        }]
    });
    assert.equal(physics.api.getProxy('layer-two'), null,
        'direct proxy reads enforce the active layer');
    assert.equal(physics.api.getProxy('physics:compound-private:one'), null,
        'explicit body colliders inherit body-level security metadata');
    const publicQueries = [
        ['raycast', {
            origin: { x: 0, y: 10, z: 0 }, direction: { x: 1, y: 0, z: 0 }, maxDistance: 30
        }],
        ['segmentCast', {
            start: { x: 0, y: 10, z: 0 }, end: { x: 30, y: 10, z: 0 }
        }],
        ['sphereCast', {
            center: { x: 0, y: 10, z: 0 }, radius: 0.1,
            direction: { x: 1, y: 0, z: 0 }, distance: 30
        }],
        ['capsuleCast', {
            a: { x: 0, y: 9.5, z: 0 }, b: { x: 0, y: 10.5, z: 0 }, radius: 0.1,
            direction: { x: 1, y: 0, z: 0 }, distance: 30
        }],
        ['boxCast', {
            position: { x: 0, y: 10, z: 0 }, halfExtents: { x: 0.1, y: 0.1, z: 0.1 },
            direction: { x: 1, y: 0, z: 0 }, distance: 30
        }],
        ['overlapSphere', { center: { x: 20, y: 10, z: 0 }, radius: 1 }],
        ['overlapCapsule', {
            a: { x: 20, y: 9, z: 0 }, b: { x: 20, y: 11, z: 0 }, radius: 0.1
        }],
        ['overlapBox', {
            position: { x: 20, y: 10, z: 0 }, halfExtents: { x: 0.2, y: 0.2, z: 0.2 }
        }]
    ];
    for (const [method, options] of publicQueries) {
        assert.equal(physics.api[method]({
            ...options,
            activeLayerOnly: false,
            permission: 'system',
            internalCapability: {}
        }).length, 0, `${method} cannot forge a public filter bypass`);
    }
    activeLayer = 2;
    assert.equal(physics.api.getProxy('layer-two')?.id, 'layer-two');
    assert.deepEqual(viewCalls.at(-1), {
        action: 'entity:view',
        options: { layerId: 2, targetOwnerId: 'remote-owner' }
    });
    assert.equal(physics.api.getProxy('not-queryable'), null);
    assert.equal(physics.api.getProxy('physics:compound-private:one')
        ?.metadata?.classification, 'private');
    for (const [method, options] of publicQueries) {
        assert.ok(physics.api[method](options).length > 0,
            `${method} returns authorized active-layer hits`);
    }
    canView = false;
    assert.equal(physics.api.getProxy('layer-two'), null,
        'direct proxy reads enforce entity:view permission');
    physics.api.registerProxy(owner, {
        id: 'denied-wall',
        shape: { type: 'box', halfExtents: { x: 0.1, y: 2, z: 2 } },
        position: { x: 2, y: 10, z: 0 },
        metadata: { layerId: 2, classification: 'private' }
    });
    physics.api.createController(owner, {
        id: 'filtered-controller',
        position: { x: 0, y: 10, z: 0 },
        radius: 0.3,
        halfHeight: 0.7,
        stepHeight: 0,
        groundSnap: 0,
        metadata: { layerId: 2 }
    });
    const filteredMove = physics.api.moveController(
        owner, 'filtered-controller', { x: 4, y: 0, z: 0 });
    assert.ok(filteredMove.position.x > 3.9,
        'public controllers do not receive the solver permission bypass');
    assert.equal(filteredMove.contacts.some((hit) => hit.proxyId === 'denied-wall'), false);
    physics.api.removeController(owner, 'filtered-controller');
    canView = true;
    harness.setModule('core.permissions', null);
    assert.equal(physics.api.getProxy('layer-two'), null,
        'layer-tagged direct proxy reads fail closed without permissions');
    assert.equal(physics.api.overlapSphere({
        center: { x: 20, y: 10, z: 0 }, radius: 1,
        permission: 'system'
    }).length, 0, 'layer-tagged public queries fail closed without permissions');
    harness.setModule('core.permissions', { api: { can: () => true } });
    harness.setModule('core.spaces', null);
    assert.equal(physics.api.getProxy('layer-two'), null,
        'layer-tagged direct reads fail closed without an active-layer service');
    assert.equal(physics.api.overlapSphere({
        center: { x: 20, y: 10, z: 0 }, radius: 1
    }).length, 0, 'layer-tagged public queries fail closed without an active-layer service');
    harness.setModule('core.spaces', { api: { getActiveLayer: () => activeLayer } });
    harness.setModule('core.permissions', null);

    physics.api.createBody(owner, {
        id: 'private-floor', type: 'static', position: { x: 30, y: 0, z: 0 },
        shape: { type: 'box', halfExtents: { x: 2, y: 0.5, z: 2 } },
        metadata: { layerId: 99 }
    });
    physics.api.createBody(owner, {
        id: 'private-ball', type: 'dynamic', position: { x: 30, y: 2, z: 0 },
        shape: { type: 'sphere', radius: 0.25 }, metadata: { layerId: 99 }
    });
    const task = harness.components.scheduled.get('core.physics:fixed-step');
    for (let index = 0; index < 90; index++) task.run({ delta: 1 / 60 });
    assert.ok(physics.api.getBodyState(owner, 'private-ball').position.y > 0.7,
        'the world uses its private capability for cross-layer collision work');

    physics.onUnload();
    harness.disposeContext();
});

test('raw proxy snapshots deep-merge transforms, omit managed mirrors, and owner cleanup is comprehensive', async () => {
    const harness = await createHarness();
    const { physics } = harness;
    const owner = Symbol('raw-owner');
    const foreign = Symbol('foreign-owner');
    physics.api.registerProxy(owner, {
        id: 'raw-transform', shape: { type: 'box', halfExtents: { x: 1, y: 1, z: 1 } },
        transform: {
            position: { x: 1, y: 2, z: 3 },
            rotation: { x: 0, y: 0, z: 0, w: 1 },
            scale: { x: 2, y: 3, z: 4 }
        },
        metadata: { first: true }
    });
    physics.api.updateProxy(owner, 'raw-transform', {
        transform: { position: { x: 9, y: 8, z: 7 } },
        metadata: { second: true }
    });
    physics.api.registerProxy(owner, {
        id: 'managed-mirror', configurationManaged: true,
        shape: { type: 'sphere', radius: 1 }
    });
    const raw = physics.api.serializeConfiguration(owner).proxies.find(
        (entry) => entry.id === 'raw-transform');
    assert.deepEqual(raw.transform, {
        position: { x: 9, y: 8, z: 7 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
        scale: { x: 2, y: 3, z: 4 }
    });
    assert.deepEqual(raw.metadata, { first: true, second: true });
    assert.equal(physics.api.serializeConfiguration(owner).proxies.some(
        (entry) => entry.id === 'managed-mirror'), false);
    physics.api.registerProxy(foreign, {
        id: 'foreign-raw', shape: { type: 'sphere', radius: 0.25 }
    });
    assert.equal(physics.api.serializeConfiguration(owner).proxies.some(
        (entry) => entry.id === 'foreign-raw'), false);
    assert.equal(physics.api.serializeConfiguration(foreign).proxies.some(
        (entry) => entry.id === 'foreign-raw'), true);

    physics.api.createBody(owner, {
        id: 'cleanup-a', type: 'static', shape: { type: 'sphere', radius: 0.2 }
    });
    physics.api.createBody(owner, {
        id: 'cleanup-b', type: 'dynamic', shape: { type: 'sphere', radius: 0.2 }
    });
    physics.api.createBody(foreign, {
        id: 'foreign-body', type: 'static', shape: { type: 'sphere', radius: 0.2 }
    });
    assert.throws(() => physics.api.createJoint(owner, {
        id: 'cross-owner-joint', bodyA: 'cleanup-a', bodyB: 'foreign-body'
    }), /only connect bodies owned by its caller/);
    physics.api.createJoint(owner, {
        id: 'cleanup-joint', bodyA: 'cleanup-a', bodyB: 'cleanup-b'
    });
    physics.api.createController(owner, { id: 'cleanup-controller', position: { y: 4 } });
    assert.equal(physics.api.unregisterPhysicsOwner(foreign), 2);
    assert.equal(physics.api.unregisterPhysicsOwner(owner), 7);
    assert.equal(physics.api.getProxy('raw-transform'), null);
    assert.equal(physics.api.getProxy('managed-mirror'), null);
    assert.equal(physics.api.getBodyState(owner, 'cleanup-a'), null);
    assert.equal(physics.api.getControllerState(owner, 'cleanup-controller'), null);

    physics.onUnload();
    harness.disposeContext();
});

test('joint component status follows body removal and recovery', async () => {
    const harness = await createHarness();
    const { physics } = harness;
    const definitions = definitionsFor(harness);
    const objectA = objectAt('joint-a', { x: -1, y: 3, z: 0 });
    const objectB = objectAt('joint-b', { x: 1, y: 3, z: 0 });
    const bodyA = {
        id: 'joint-body-a', type: 'rigid-body', version: 1, enabled: true,
        properties: { ...definitions['rigid-body'].defaultProperties, bodyType: 'static' }
    };
    const bodyB = {
        id: 'joint-body-b', type: 'rigid-body', version: 1, enabled: true,
        properties: { ...definitions['rigid-body'].defaultProperties, bodyType: 'dynamic' }
    };
    const joint = {
        id: 'joint-component', type: 'physics-joint', version: 1, enabled: true,
        properties: {
            ...definitions['physics-joint'].defaultProperties,
            bodyA: bodyA.id,
            bodyB: bodyB.id
        }
    };
    objectA.data.components = [bodyA, joint];
    objectB.data.components = [bodyB];
    const statuses = [];
    const bodyRuntimeA = definitions['rigid-body'].createRuntime(
        componentContext(harness, bodyA, objectA));
    let bodyRuntimeB = definitions['rigid-body'].createRuntime(
        componentContext(harness, bodyB, objectB));
    const jointRuntime = definitions['physics-joint'].createRuntime(
        componentContext(harness, joint, objectA, statuses));
    bodyRuntimeA.start();
    bodyRuntimeB.start();
    jointRuntime.start();
    assert.equal(statuses.at(-1).message, 'Joint active');

    bodyRuntimeB.destroy();
    jointRuntime.updateFrame();
    assert.equal(statuses.at(-1).message, 'Waiting for both rigid bodies');
    assert.equal(physics.api.isComponentJointRegistered(
        jointRuntime.ownerToken, joint.id), false);

    bodyRuntimeB = definitions['rigid-body'].createRuntime(
        componentContext(harness, bodyB, objectB));
    bodyRuntimeB.start();
    jointRuntime.updateFrame();
    assert.equal(statuses.at(-1).message, 'Joint active');
    assert.equal(physics.api.isComponentJointRegistered(
        jointRuntime.ownerToken, joint.id), true);

    jointRuntime.destroy();
    bodyRuntimeB.destroy();
    bodyRuntimeA.destroy();
    physics.onUnload();
    harness.disposeContext();
});

test('physics collider schema validates every supported authored shape without accepting unbounded hulls', () => {
    const registry = new ComponentRegistry();
    registry.register(createPhysicsColliderComponentDefinition(), { owner: 'test' });
    for (const [shape, properties] of [
        ['box', {}],
        ['sphere', {}],
        ['capsule', {}],
        ['convex', {
            vertices: [
                { x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 },
                { x: 0, y: 1, z: 0 }, { x: 0, y: 0, z: 1 }
            ]
        }],
        ['static-mesh', {
            vertices: [
                { x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, { x: 0, y: 1, z: 0 }
            ],
            indices: [0, 1, 2]
        }]
    ]) {
        const component = registry.create('physics-collider', { shape, ...properties }, {
            id: `shape-${shape}`, targetKind: 'object'
        });
        assert.equal(component.properties.shape, shape);
    }
    assert.throws(() => registry.create('physics-collider', {
        shape: 'convex', vertices: [{ x: 0, y: 0, z: 0 }]
    }, { id: 'bad-hull', targetKind: 'object' }), /between 3/);
});

test('physics exposes cloneable navigation inputs from explicit live collider references', async () => {
    const harness = await createHarness();
    const { physics } = harness;
    harness.setModule('core.spaces', { api: { getActiveLayer: () => 0 } });
    harness.setModule('core.permissions', { api: { can: () => true } });
    const definitions = definitionsFor(harness);
    const object = objectAt('walkable-floor', { x: 4, y: 1, z: -2 });
    object.scale.set(2, 1, 3);
    const collider = {
        id: 'walkable-collider', type: 'physics-collider', version: 1, enabled: true,
        properties: {
            ...definitions['physics-collider'].defaultProperties,
            shape: 'box', halfExtents: { x: 2, y: 0.1, z: 2 },
            localOffset: { x: 1, y: 0, z: 0 }, walkable: true
        }
    };
    object.data.components = [collider];
    const runtime = definitions['physics-collider'].createRuntime(
        componentContext(harness, collider, object));
    runtime.start();

    const sources = physics.api.getNavigationBuildSources(['walkable-floor']);
    assert.equal(sources.length, 1);
    assert.equal(sources[0].id, 'physics-collider:walkable-collider');
    assert.equal(sources[0].walkable, true);
    assert.equal(sources[0].solid, true);
    assert.deepEqual(sources[0].shape, {
        type: 'box', halfExtents: { x: 2, y: 0.1, z: 2 }
    });
    assert.deepEqual(sources[0].transform.position, { x: 6, y: 1, z: -2 });
    assert.deepEqual(sources[0].transform.scale, { x: 2, y: 1, z: 3 });
    assert.deepEqual(structuredClone(sources), sources);
    assert.throws(
        () => physics.api.getNavigationBuildSources(['missing-object']),
        /no live Physics Collider/
    );

    runtime.destroy();
    physics.onUnload();
    harness.disposeContext();
});

test('system ground follows the active grid footprint, edits, and scene replacement', async () => {
    const floor = { size: 10, tileCount: 25, circular: false };
    const h = await createHarness({ floor });
    const ray = (x, z, y = 2) => h.physics.api.raycast({
        origin: { x, y, z }, direction: { x: 0, y: -1, z: 0 }, distance: 5
    });
    assert.ok(Math.abs(ray(4, 4)[0]?.point.y) < 1e-8);
    assert.equal(ray(5.1, 0).length, 0, 'square ground ends at half the side length');
    floor.circular = true;
    h.emit('scene:grid-changed');
    assert.ok(Math.abs(ray(0, 0)[0]?.point.y) < 1e-8);
    assert.equal(ray(4, 4).length, 0, 'square corners are outside the circular floor');
    assert.ok(Math.abs(ray(4.9, 0)[0]?.point.y) < 1e-8);
    assert.equal(ray(0, 0, -0.2).length, 0, 'space beneath the slab is empty');
    floor.floorEnabled = false;
    h.emit('scene:grid-changed');
    assert.equal(ray(0, 0).length, 0, 'disabled grid has no ground collision');
    assert.equal(h.physics.world.bodies.has('core.physics:ground'), false);
    floor.floorEnabled = true;
    h.emit('scene:grid-changed');
    assert.ok(Math.abs(ray(0, 0)[0]?.point.y) < 1e-8, 're-enabling restores ground');
    const firstGround = h.physics.world.bodies.get('core.physics:ground');
    h.emit('scene:grid-changed');
    assert.equal(h.physics.world.bodies.get('core.physics:ground'), firstGround,
        'presentation-only edits do not rebuild the collider');
    for (let index = 0; index < 2; index++) {
        h.setModule('core.scene', { api: { getGridFloorBounds: () => ({ size: 4, circular: true }) } });
        h.emit('module:loaded', { id: 'core.scene' });
        assert.equal(ray(3, 0).length, 0);
        assert.equal(h.physics.api.getStats().queries.proxyCount, 1);
    }
    h.disposeContext();
    for (let index = 0; index < 2; index++) {
        const reloaded = await createHarness({ floor });
        assert.equal(reloaded.physics.api.raycast({ origin: { x: 4, y: 2, z: 4 },
            direction: { x: 0, y: -1, z: 0 }, distance: 5 }).length, 0);
        assert.equal(reloaded.physics.api.getStats().queries.proxyCount, 1);
        reloaded.disposeContext();
    }
});

test('capsules walk off square and circular grids and can land below zero', async () => {
    for (const circular of [false, true]) {
        const h = await createHarness({ floor: { size: 10, circular, tileCount: 24 } });
        const { api } = h.physics;
        const owner = Symbol('walker');
        api.createBody(owner, { id: 'lower-platform', type: 'static',
            position: { x: 7, y: -3.1, z: 0 },
            colliders: [{ shape: { type: 'box', halfExtents: { x: 2, y: 0.1, z: 2 } } }] });
        api.createController(owner, { id: 'walker', position: { x: 0, y: 0.92, z: 0 },
            radius: 0.3, halfHeight: 0.6, groundSnap: 0.2 });
        let result = api.moveController(owner, 'walker', { x: 0, y: -0.1, z: 0 }, 1 / 60);
        assert.equal(result.grounded, true);
        for (let index = 0; index < 70; index++) {
            result = api.moveController(owner, 'walker', { x: 0.1, y: -0.04, z: 0 }, 1 / 60);
        }
        assert.ok(result.position.x > 6.5, 'the edge does not act as a wall');
        assert.equal(result.grounded, false, 'the old infinite floor no longer supports the player');
        for (let index = 0; index < 80; index++) {
            result = api.moveController(owner, 'walker', { x: 0, y: -0.1, z: 0 }, 1 / 60);
        }
        assert.equal(result.grounded, true);
        assert.ok(Math.abs(result.position.y - (-3 + 0.9)) < 0.06,
            'the capsule lands on the lower authored platform');
        h.disposeContext();
    }
});

test('shrinking a grid wakes unsupported sleeping bodies and lets them fall', async () => {
    const floor = { size: 30, circular: true };
    const h = await createHarness({ floor });
    const owner = Symbol('body');
    h.physics.api.createBody(owner, { id: 'resting-body', type: 'dynamic', startSleeping: true,
        position: { x: 8, y: 0.5, z: 0 }, colliders: [{ shape: { type: 'sphere', radius: 0.5 } }] });
    floor.size = 10;
    h.emit('scene:grid-changed');
    for (let index = 0; index < 60; index++) h.physics.world.step(1 / 60);
    assert.ok(h.physics.api.getBodyState(owner, 'resting-body').position.y < -1);
    h.disposeContext();
});

test('joint components map limits, motors, springs and auto rest length; bodies reset to their start pose', async () => {
    const harness = await createHarness();
    const { physics } = harness;
    const definitions = definitionsFor(harness);
    const bodyDefaults = definitions['rigid-body'].defaultProperties;
    const jointDefaults = definitions['physics-joint'].defaultProperties;
    assert.equal(definitions['physics-collider'].defaultProperties.halfHeight, 0.3,
        'the default capsule collider matches the core:capsule primitive');
    assert.equal(typeof definitions['rigid-body'].actions.reset.execute, 'function');

    const post = objectAt('post', { x: 0, y: 2, z: 0 });
    const door = objectAt('door', { x: 1, y: 2, z: 0 });
    const weight = objectAt('weight', { x: 0, y: 0.6, z: 3 });
    const postBody = {
        id: 'post-body', type: 'rigid-body', version: 1, enabled: true,
        properties: { ...bodyDefaults, bodyType: 'static' }
    };
    const doorBody = {
        id: 'door-body', type: 'rigid-body', version: 1, enabled: true,
        properties: { ...bodyDefaults, bodyType: 'dynamic', rollingFriction: 0.01, canSleep: false }
    };
    const weightBody = {
        id: 'weight-body', type: 'rigid-body', version: 1, enabled: true,
        properties: { ...bodyDefaults, bodyType: 'dynamic' }
    };
    const hinge = {
        id: 'door-hinge', type: 'physics-joint', version: 1, enabled: true,
        properties: {
            ...jointDefaults, jointType: 'hinge', bodyA: postBody.id, bodyB: doorBody.id,
            axis: { x: 0, y: 1, z: 0 }, anchorB: { x: -1, y: 0, z: 0 },
            limitEnabled: true, lowerLimit: -10, upperLimit: 90,
            motorEnabled: true, motorSpeed: 120, motorMaxForce: 40
        }
    };
    const rope = {
        id: 'weight-rope', type: 'physics-joint', version: 1, enabled: true,
        properties: {
            ...jointDefaults, jointType: 'distance', bodyA: postBody.id, bodyB: weightBody.id,
            restLength: 0, stiffness: 0.8, damping: 2
        }
    };
    post.data.components = [postBody, hinge, rope];
    door.data.components = [doorBody];
    weight.data.components = [weightBody];
    const runtimes = [
        definitions['rigid-body'].createRuntime(componentContext(harness, postBody, post)),
        definitions['rigid-body'].createRuntime(componentContext(harness, doorBody, door)),
        definitions['rigid-body'].createRuntime(componentContext(harness, weightBody, weight)),
        definitions['physics-joint'].createRuntime(componentContext(harness, hinge, post)),
        definitions['physics-joint'].createRuntime(componentContext(harness, rope, post))
    ];
    for (const runtime of runtimes) runtime.start();

    const worldHinge = physics.world.joints.get(hinge.id);
    assert.ok(Math.abs(worldHinge.limits.lower + 10 * Math.PI / 180) < 1e-9);
    assert.ok(Math.abs(worldHinge.limits.upper - Math.PI / 2) < 1e-9);
    assert.ok(Math.abs(worldHinge.motor.speed - 120 * Math.PI / 180) < 1e-9);
    assert.equal(worldHinge.motor.maxForce, 40);
    assert.equal(worldHinge.collideConnected, false);
    const worldRope = physics.world.joints.get(rope.id);
    assert.ok(Math.abs(worldRope.restLength - Math.hypot(1.4, 3)) < 1e-9,
        'a zero rest length keeps the authored distance');
    assert.equal(worldRope.damping, 2);
    assert.ok(worldRope.compliance > 0);
    assert.equal(physics.world.bodies.get(doorBody.id).material.rollingFriction, 0.01);

    const task = harness.components.scheduled.get('core.physics:fixed-step');
    for (let index = 0; index < 90; index++) task.run({ delta: 1 / 60 });
    assert.ok(door.position.distanceTo(new THREE.Vector3(1, 2, 0)) > 0.5, 'the motor swings the door');

    assert.equal(definitions['rigid-body'].actions.reset.execute(runtimes[1]), true);
    assert.ok(door.position.distanceTo(new THREE.Vector3(1, 2, 0)) < 1e-9);
    const state = physics.api.getBodyState(runtimes[1].ownerToken, doorBody.id);
    assert.deepEqual(state.velocity, { x: 0, y: 0, z: 0 });
    assert.deepEqual(state.angularVelocity, { x: 0, y: 0, z: 0 });
    assert.equal(definitions['rigid-body'].actions.reset.execute(runtimes[0]), false,
        'static bodies have no simulated pose to reset');

    for (const runtime of [...runtimes].reverse()) runtime.destroy();
    physics.onUnload();
    harness.disposeContext();
});

test('fixed physics consumes an external transform before publishing its simulated pose', async () => {
    const harness = await createHarness();
    const definition = definitionsFor(harness)['rigid-body'];
    const object = objectAt('edited-body', { x: 0, y: 4, z: 0 });
    const component = {
        id: 'edited-rigid-body', type: 'rigid-body', version: 1, enabled: true,
        properties: { ...definition.defaultProperties, bodyType: 'dynamic', gravityScale: 0 }
    };
    object.data.components = [component];
    const runtime = definition.createRuntime(componentContext(harness, component, object));
    runtime.start();
    const task = harness.components.scheduled.get('core.physics:fixed-step');
    task.run({ delta: 1 / 60 });
    object.position.x = 3;
    object.rotation.y = Math.PI / 2;
    // Real scheduler order: fixed physics runs before the late-transform
    // runtime, so it must not overwrite the user's input before reading it.
    task.run({ delta: 1 / 60 });
    runtime.updateFrame();
    const state = harness.physics.api.getBodyState(runtime.ownerToken, component.id);
    assert.equal(state.position.x, 3);
    assert.equal(object.position.x, 3);
    assert.ok(Math.abs(state.rotation.y - Math.SQRT1_2) < 1e-9);
    runtime.destroy();
    harness.physics.onUnload();
    harness.disposeContext();
});

test('a user transform edit holds a dynamic body through fixed steps and resumes on release', async () => {
    const harness = await createHarness();
    const definition = definitionsFor(harness)['rigid-body'];
    const object = objectAt('carried-body', { x: 0, y: 4, z: 0 });
    const component = {
        id: 'carried-rigid-body', type: 'rigid-body', version: 1, enabled: true,
        properties: { ...definition.defaultProperties, bodyType: 'dynamic' }
    };
    object.data.components = [component];
    const runtime = definition.createRuntime(componentContext(harness, component, object));
    runtime.start();
    const task = harness.components.scheduled.get('core.physics:fixed-step');
    harness.physics.world.createBody(runtime.ownerToken, {
        id: 'carried-payload', type: 'dynamic', position: { x: 2, y: 3, z: 0 },
        shape: { type: 'sphere', radius: 0.1 }
    });
    harness.physics.world.createJoint(runtime.ownerToken, {
        id: 'carried-rope', type: 'distance', bodyA: component.id, bodyB: 'carried-payload', restLength: 2
    });
    object._userTransformEdit = true;
    object.position.x = 2;
    object.position.y = 5;
    for (let tick = 0; tick < 60; tick++) {
        task.run({ delta: 1 / 60 });
        runtime.updateFrame();
        assert.equal(object.position.x, 2);
        assert.equal(object.position.y, 5, 'physics must not pull a held object away from the pointer');
    }
    const state = harness.physics.api.getBodyState(runtime.ownerToken, component.id);
    assert.equal(state.type, 'dynamic', 'the authored body type remains dynamic');
    assert.deepEqual(state.velocity, { x: 0, y: 0, z: 0 });
    assert.equal(harness.physics.api.setBodyEditing(Symbol('foreign'), component.id, false), false);
    delete object._userTransformEdit;
    for (let tick = 0; tick < 3; tick++) task.run({ delta: 1 / 60 });
    assert.ok(object.position.y < 5, 'gravity resumes after release');
    assert.equal(object.position.x, 2);
    runtime.destroy();
    harness.physics.onUnload();
    harness.disposeContext();
});


test('preparing an unedited dynamic body preserves its authored launch velocity', async () => {
    const harness = await createHarness();
    const definition = definitionsFor(harness)['rigid-body'];
    const object = objectAt('launched-body', { x: 0, y: 4, z: 0 });
    const component = {
        id: 'launched-rigid-body', type: 'rigid-body', version: 1, enabled: true,
        properties: {
            ...definition.defaultProperties, bodyType: 'dynamic', gravityScale: 0,
            linearDamping: 0, angularDamping: 0,
            initialVelocity: { x: 2, y: 0, z: 0 }, initialAngularVelocity: { x: 0, y: 1, z: 0 }
        }
    };
    object.data.components = [component];
    const runtime = definition.createRuntime(componentContext(harness, component, object));
    runtime.start();
    for (let tick = 0; tick < 4; tick++) {
        harness.components.scheduled.get('core.physics:fixed-step').run({ delta: 1 / 60 });
        runtime.updateFrame();
    }
    const state = harness.physics.api.getBodyState(runtime.ownerToken, component.id);
    assert.ok(state.velocity.x > 1.99, 'an idle edit flag must not erase launch velocity');
    assert.ok(state.angularVelocity.y > 0.99, 'an idle edit flag must not erase launch spin');
    runtime.destroy();
    harness.physics.onUnload();
    harness.disposeContext();
});

for (const bodyType of ['static', 'kinematic']) test(`stationary ${bodyType} components retain sleeping contact caches and still consume edits`, async t => {
    const harness = await createHarness();
    const definition = definitionsFor(harness)['rigid-body'];
    const object = objectAt('support', { x: 0, y: 3, z: 0 });
    const component = { id: 'support-body', type: 'rigid-body', version: 1, enabled: true,
        properties: { ...definition.defaultProperties, bodyType } };
    object.data.components = [component];
    const runtime = definition.createRuntime(componentContext(harness, component, object));
    t.after(() => { runtime.destroy(); harness.physics.onUnload(); harness.disposeContext(); });
    runtime.start();
    const world = harness.physics.world;
    world.createBody('sleeper', { id: 'resting', type: 'dynamic', startSleeping: true,
        position: { x: 0, y: 4, z: 0 }, shape: { type: 'sphere', radius: 0.5 } });
    const task = harness.components.scheduled.get('core.physics:fixed-step');
    task.run({ delta: 1 / 60 }); runtime.updateFrame();
    const cached = new Map(world.pairCache);
    assert.ok(cached.size > 0, 'a sleeping contact is cached');
    for (let tick = 0; tick < 6; tick++) {
        task.run({ delta: 1 / 60 }); runtime.updateFrame();
        assert.equal(world.getBodyState('resting').sleeping, true);
        for (const [key, value] of cached) assert.equal(world.pairCache.get(key), value,
            'an unchanged authored transform must reuse its contact manifold');
    }
    object.position.x = 2;
    task.run({ delta: 1 / 60 }); runtime.updateFrame();
    assert.equal(world.getBodyState(component.id).position.x, 2, 'user edits reach physics before it publishes a pose');
    task.run({ delta: 1 / 60 }); runtime.updateFrame();
    assert.deepEqual(world.getBodyState(component.id).velocity, { x: 0, y: 0, z: 0 },
        'an unchanged kinematic target stops after the move');
});
