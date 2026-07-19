import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { ComponentRegistry } from '../src/modules/core/components/ComponentRegistry.js';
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

async function createHarness() {
    let components = createComponentsStub();
    const handlers = new Map();
    const modules = new Map();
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
    const bodyState = physics.api.getBodyState('falling');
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
    assert.equal(physics.api.getControllerState('walker').position.x, 2);

    const snapshot = physics.api.serializeConfiguration();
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
    const serialized = physics.api.serializeConfiguration();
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
    task.run({ delta: 1 / 60 });
    const beforeDisable = physics.api.getBodyState('moving');
    const tick = physics.world.tick;

    physics.onDisable();
    task.run({ delta: 1 / 60 });
    assert.deepEqual(physics.api.getBodyState('moving'), beforeDisable);
    assert.equal(physics.world.tick, tick);

    physics.onEnable();
    task.run({ delta: 1 / 60 });
    assert.ok(physics.api.getBodyState('moving').position.x > beforeDisable.position.x);
    assert.equal(physics.world.tick, tick + 1);
    physics.onUnload();
    harness.disposeContext();
});

test('component persistence uses Euler rotations and fallback colliders follow scale and active layer', async () => {
    const harness = await createHarness();
    const { physics } = harness;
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
    assert.equal(physics.api.getBodyState(body.id).sleeping, true);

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
    const preserved = physics.api.getControllerState('stable-controller');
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
    assert.deepEqual(physics.api.getControllerState('stable-controller'), preserved);
    assert.ok(physics.api.getProxy('character:stable-controller'));

    physics.onUnload();
    harness.disposeContext();
});

test('public queries cannot forge layer or permission bypass while internal simulation remains live', async () => {
    const harness = await createHarness();
    const { physics } = harness;
    let activeLayer = 1;
    harness.setModule('core.spaces', { api: { getActiveLayer: () => activeLayer } });
    harness.setModule('core.permissions', { api: { can: () => true } });
    const owner = Symbol('query-owner');
    physics.api.registerProxy(owner, {
        id: 'layer-two',
        shape: { type: 'sphere', radius: 1 },
        position: { x: 20, y: 10, z: 0 },
        metadata: { layerId: 2 }
    });
    assert.equal(physics.api.overlapSphere({
        center: { x: 20, y: 10, z: 0 }, radius: 1,
        activeLayerOnly: false, permission: 'system'
    }).length, 0);
    activeLayer = 2;
    assert.equal(physics.api.overlapSphere({
        center: { x: 20, y: 10, z: 0 }, radius: 1
    }).length, 1);
    harness.setModule('core.permissions', null);
    assert.equal(physics.api.overlapSphere({
        center: { x: 20, y: 10, z: 0 }, radius: 1,
        permission: 'system'
    }).length, 0, 'layer-tagged public queries fail closed without permissions');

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
    assert.ok(physics.api.getBodyState('private-ball').position.y > 0.7,
        'the world uses its private capability for cross-layer collision work');

    physics.onUnload();
    harness.disposeContext();
});

test('raw proxy snapshots deep-merge transforms, omit managed mirrors, and owner cleanup is comprehensive', async () => {
    const harness = await createHarness();
    const { physics } = harness;
    const owner = Symbol('raw-owner');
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
    const raw = physics.api.serializeConfiguration().proxies.find(
        (entry) => entry.id === 'raw-transform');
    assert.deepEqual(raw.transform, {
        position: { x: 9, y: 8, z: 7 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
        scale: { x: 2, y: 3, z: 4 }
    });
    assert.deepEqual(raw.metadata, { first: true, second: true });
    assert.equal(physics.api.serializeConfiguration().proxies.some(
        (entry) => entry.id === 'managed-mirror'), false);

    physics.api.createBody(owner, {
        id: 'cleanup-a', type: 'static', shape: { type: 'sphere', radius: 0.2 }
    });
    physics.api.createBody(owner, {
        id: 'cleanup-b', type: 'dynamic', shape: { type: 'sphere', radius: 0.2 }
    });
    physics.api.createJoint(owner, {
        id: 'cleanup-joint', bodyA: 'cleanup-a', bodyB: 'cleanup-b'
    });
    physics.api.createController(owner, { id: 'cleanup-controller', position: { y: 4 } });
    assert.equal(physics.api.unregisterPhysicsOwner(owner), 7);
    assert.equal(physics.api.getProxy('raw-transform'), null);
    assert.equal(physics.api.getProxy('managed-mirror'), null);
    assert.equal(physics.api.getBodyState('cleanup-a'), null);
    assert.equal(physics.api.getControllerState('cleanup-controller'), null);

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
    assert.equal(physics.api.isComponentJointRegistered(joint.id), false);

    bodyRuntimeB = definitions['rigid-body'].createRuntime(
        componentContext(harness, bodyB, objectB));
    bodyRuntimeB.start();
    jointRuntime.updateFrame();
    assert.equal(statuses.at(-1).message, 'Joint active');
    assert.equal(physics.api.isComponentJointRegistered(joint.id), true);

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
