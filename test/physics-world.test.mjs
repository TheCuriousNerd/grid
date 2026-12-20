// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';

import { CapsuleCharacterController } from '../src/modules/core/physics/CharacterController.js';
import { PHYSICS_LIMITS, PhysicsWorld } from '../src/modules/core/physics/PhysicsWorld.js';
import { SpatialQueryService } from '../src/modules/core/physics/SpatialQueryService.js';

function near(actual, expected, tolerance = 1e-6) {
    assert.ok(Math.abs(actual - expected) <= tolerance,
        `expected ${actual} to be within ${tolerance} of ${expected}`);
}

test('fixed-step integration is chunk-stable and bounds catch-up work', () => {
    const makeWorld = () => {
        const world = new PhysicsWorld({ gravity: { x: 0, y: 0, z: 0 } });
        world.createBody('owner', {
            id: 'body', type: 'dynamic', velocity: { x: 3, y: -2, z: 1 },
            shape: { type: 'sphere', radius: 0.25 }, canSleep: false
        });
        return world;
    };
    const oneChunk = makeWorld();
    const twoChunks = makeWorld();
    assert.equal(oneChunk.step(1 / 30).steps, 2);
    twoChunks.step(1 / 60);
    twoChunks.step(1 / 60);
    assert.deepEqual(oneChunk.getBodyState('body'), twoChunks.getBodyState('body'));
    near(oneChunk.getBodyState('body').position.x, 0.1);

    const bounded = new PhysicsWorld({
        fixedDelta: 1 / 60, maxCatchUpSteps: 2, gravity: { x: 0, y: 0, z: 0 }
    });
    const frame = bounded.step(1);
    assert.equal(frame.steps, 2);
    assert.ok(frame.droppedTime > 0.9, 'excess accumulated time is dropped deterministically');
    assert.ok(frame.interpolationAlpha >= 0 && frame.interpolationAlpha < 1);

    const capped = new PhysicsWorld({ maxBodies: 1 });
    capped.createBody('owner', { id: 'one', type: 'static' });
    assert.throws(() => capped.createBody('owner', { id: 'two', type: 'static' }), /budget exhausted/);
    assert.equal(PHYSICS_LIMITS.maxBodies, 512);
});

test('body creation and collider replacement are transactional at proxy limits and ID collisions', () => {
    const service = new SpatialQueryService({ maxProxies: 2 });
    const world = new PhysicsWorld({ queryService: service, maxBodies: 4 });
    const owner = Symbol('bodies');
    const rawOwner = Symbol('raw');
    world.createBody(owner, {
        id: 'kept', type: 'static',
        colliders: [{
            id: 'original',
            shape: { type: 'box', halfExtents: { x: 1, y: 1, z: 1 } }
        }]
    });
    service.registerProxy(rawOwner, {
        id: 'raw-capacity', shape: { type: 'sphere', radius: 1 }
    });

    assert.throws(() => world.createBody(owner, {
        id: 'rejected', type: 'static', shape: { type: 'sphere', radius: 1 }
    }), /proxy budget exhausted/);
    assert.equal(world.bodies.has('rejected'), false);
    assert.equal(world.owners.get(owner).bodies.has('rejected'), false);
    assert.equal(service.getProxy('physics:rejected:main'), null);

    assert.throws(() => world.updateBody(owner, 'kept', {
        colliders: [
            { id: 'replacement-a', shape: { type: 'sphere', radius: 1 } },
            { id: 'replacement-b', shape: { type: 'sphere', radius: 1 } }
        ]
    }), /proxy budget exhausted/);
    assert.ok(service.getProxy('physics:kept:original'));
    assert.equal(service.getProxy('physics:kept:replacement-a'), null);
    assert.equal(world.serializeConfiguration().bodies[0].colliders[0].id, 'original');

    service.unregisterProxy(rawOwner, 'raw-capacity');
    world.createBody(owner, {
        id: 'a:b', type: 'static',
        colliders: [{ id: 'c', shape: { type: 'sphere', radius: 1 } }]
    });
    assert.throws(() => world.createBody(owner, {
        id: 'a', type: 'static',
        colliders: [{ id: 'b:c', shape: { type: 'sphere', radius: 1 } }]
    }), /already used by body/);
    assert.equal(world.bodies.has('a'), false);
    assert.equal(world.proxyToBody.get('physics:a:b:c'), 'a:b');
});

test('static and kinematic bodies preserve their distinct fixed-step semantics', () => {
    const world = new PhysicsWorld({ gravity: { x: 0, y: 0, z: 0 } });
    world.createBody('owner', {
        id: 'static', type: 'static', velocity: { x: 100, y: 0, z: 0 },
        shape: { type: 'box', halfExtents: { x: 0.1, y: 0.1, z: 0.1 } }
    });
    world.createBody('owner', {
        id: 'kinematic', type: 'kinematic', position: { x: 0, y: 2, z: 0 },
        shape: { type: 'box', halfExtents: { x: 0.1, y: 0.1, z: 0.1 } }
    });
    assert.equal(world.setKinematicTarget('static', { position: { x: 2 } }), false);
    assert.equal(world.setKinematicTarget('kinematic', {
        position: { x: 1, y: 2, z: 0 }
    }), true);
    world.fixedStep();
    near(world.getBodyState('static').position.x, 0);
    near(world.getBodyState('kinematic').position.x, 1);
    assert.ok(world.getBodyState('kinematic').velocity.x > 0);
    world.fixedStep();
    near(world.getBodyState('kinematic').position.x, 1);
    near(world.getBodyState('kinematic').velocity.x, 0);
});

test('collisions and triggers emit pair transitions while queues stay bounded', () => {
    const queryService = new SpatialQueryService();
    const world = new PhysicsWorld({ queryService, maxEvents: 16 });
    const owner = Symbol('world');
    world.createBody(owner, {
        id: 'floor', type: 'static', position: { y: -0.25 },
        shape: { type: 'box', halfExtents: { x: 4, y: 0.25, z: 4 } }
    });
    world.createBody(owner, {
        id: 'sensor', type: 'static', position: { y: 2 }, trigger: true,
        shape: { type: 'box', halfExtents: { x: 1, y: 0.2, z: 1 } }
    });
    world.createBody(owner, {
        id: 'ball', type: 'dynamic', position: { y: 4 },
        shape: { type: 'sphere', radius: 0.25 }, material: { restitution: 0 }
    });
    for (let index = 0; index < 180; index++) world.fixedStep();

    const ball = world.getBodyState('ball');
    near(ball.position.y, 0.25, 1e-4);
    near(ball.velocity.y, 0, 1e-6);
    const collisions = world.drainCollisionEvents();
    assert.equal(collisions.filter((event) => event.type === 'start').length, 1);
    assert.equal(collisions[0].bodyB === 'floor' || collisions[0].bodyA === 'floor', true);
    const triggers = world.drainTriggerEvents();
    assert.deepEqual(triggers.map((event) => event.type), ['start', 'end']);
    assert.equal(triggers.every((event) => event.bodyA === 'ball' || event.bodyB === 'ball'), true);

    const boundedQuery = new SpatialQueryService();
    const boundedWorld = new PhysicsWorld({
        queryService: boundedQuery, gravity: { x: 0, y: 0, z: 0 }, maxEvents: 1
    });
    boundedWorld.createBody('body-owner', {
        id: 'probe', type: 'dynamic', canSleep: false,
        shape: { type: 'sphere', radius: 0.5 }
    });
    const triggerOwner = {};
    for (const id of ['trigger-a', 'trigger-b', 'trigger-c']) {
        boundedQuery.registerProxy(triggerOwner, {
            id, trigger: true, shape: { type: 'sphere', radius: 1 }
        });
    }
    const boundedFrame = boundedWorld.step(1 / 60);
    assert.equal(boundedFrame.triggerQueue, 1);
    assert.equal(boundedFrame.eventOverflow.trigger, 2);
    assert.equal(boundedWorld.drainTriggerEvents().length, 1);
});

test('axis locks, mass, sleep, wake, and owner lifecycle are explicit', () => {
    const world = new PhysicsWorld({ gravity: { x: 0, y: 0, z: 0 } });
    const owner = Symbol('owner');
    world.createBody(owner, {
        id: 'locked', type: 'dynamic', mass: 2,
        velocity: { x: 5, y: 1, z: 0 },
        locks: { translation: { x: true } },
        shape: { type: 'sphere', radius: 0.2 }, canSleep: false
    });
    world.fixedStep();
    const locked = world.getBodyState('locked');
    near(locked.position.x, 0);
    assert.ok(locked.position.y > 0);
    near(locked.velocity.x, 0);
    world.applyImpulse('locked', { x: 0, y: 2, z: 0 });
    near(world.getBodyState('locked').velocity.y, 2);

    world.createBody(owner, {
        id: 'sleeper', type: 'dynamic', sleepDelay: 1 / 30, position: { x: 5 },
        shape: { type: 'sphere', radius: 0.2 }
    });
    world.fixedStep();
    world.fixedStep();
    assert.equal(world.getBodyState('sleeper').sleeping, true);
    assert.equal(world.applyForce('sleeper', { x: 1, y: 0, z: 0 }), true);
    assert.equal(world.getBodyState('sleeper').sleeping, false);

    assert.equal(world.unregisterOwner(Symbol('stale')), 0);
    assert.equal(world.unregisterOwner(owner), 2);
    assert.equal(world.getBodyState('locked'), null);
    assert.equal(world.queryService.proxies.size, 0);
});

test('bounded constraints converge and serialization excludes transient runtime state', () => {
    const world = new PhysicsWorld({
        gravity: { x: 0, y: 0, z: 0 }, maxJoints: 1, constraintIterations: 4
    });
    const owner = 'owner';
    world.createBody(owner, {
        id: 'anchor', type: 'static', shape: { type: 'sphere', radius: 0.1 }
    });
    world.createBody(owner, {
        id: 'bob', type: 'dynamic', position: { x: 2, y: 0, z: 0 }, canSleep: false,
        shape: { type: 'sphere', radius: 0.1 }
    });
    assert.equal(world.createJoint(owner, {
        id: 'link', type: 'distance', bodyA: 'anchor', bodyB: 'bob', restLength: 1
    }), 'link');
    assert.throws(() => world.createJoint(owner, {
        id: 'too-many', bodyA: 'anchor', bodyB: 'bob'
    }), /budget exhausted/);
    world.fixedStep();
    near(world.getBodyState('bob').position.x, 1);

    world.applyImpulse('bob', { x: 5, y: 0, z: 0 });
    const serialized = world.serializeConfiguration();
    assert.doesNotThrow(() => JSON.stringify(serialized));
    assert.equal(serialized.version, 1);
    assert.deepEqual(serialized.bodies.map((body) => body.id), ['anchor', 'bob']);
    assert.equal(Object.hasOwn(serialized.bodies[1], 'sleeping'), false);
    assert.equal(Object.hasOwn(serialized.bodies[1], 'force'), false);
    assert.equal(Object.hasOwn(serialized.bodies[1], 'contacts'), false);
    assert.deepEqual(serialized.joints.map((joint) => joint.id), ['link']);

    assert.equal(world.removeJoint('stale', 'link'), false);
    assert.equal(world.removeJoint(owner, 'link'), true);
    assert.equal(world.removeJoint(owner, 'link'), false);
    assert.equal(world.destroy(), 2);
    assert.equal(world.destroy(), 0);
});

test('capsule controller grounds, rejects steep slopes, climbs steps, and blocks on walls', () => {
    const service = new SpatialQueryService();
    const owner = {};
    service.registerProxy(owner, {
        id: 'floor', shape: { type: 'box', halfExtents: { x: 10, y: 0.1, z: 10 } },
        position: { y: -0.1 }
    });
    service.registerProxy(owner, {
        id: 'step', shape: { type: 'box', halfExtents: { x: 0.35, y: 0.1, z: 2 } },
        position: { x: 1, y: 0.1 }
    });
    service.registerProxy(owner, {
        id: 'wall', shape: { type: 'box', halfExtents: { x: 0.1, y: 2, z: 2 } },
        position: { x: 3, y: 1 }
    });
    const controller = new CapsuleCharacterController(service, {
        id: 'player', ownerToken: 'player-owner', position: { x: 0, y: 1, z: 0 },
        radius: 0.3, halfHeight: 0.7, stepHeight: 0.3, groundSnap: 0.2,
        skinWidth: 0.005
    });
    assert.equal(controller.move({ x: 0, y: 0, z: 0 }).grounded, true);
    const stepped = controller.move({ x: 1.5, y: 0, z: 0 });
    assert.ok(stepped.position.x > 1.35, 'controller traverses a step below its step budget');
    assert.equal(stepped.grounded, true);
    const blocked = controller.move({ x: 3, y: 0, z: 0 });
    assert.ok(blocked.position.x < 2.71, 'capsule stops before the wall face');
    assert.ok(blocked.contacts.some((hit) => hit.proxyId === 'wall'));

    const slopeService = new SpatialQueryService();
    const slopeOwner = {};
    slopeService.registerProxy(slopeOwner, {
        id: 'ramp', shape: { type: 'box', halfExtents: { x: 2, y: 0.1, z: 2 } },
        rotation: { z: Math.PI / 6 }
    });
    const gentle = new CapsuleCharacterController(slopeService, {
        id: 'gentle', position: { y: 2 }, radius: 0.3, halfHeight: 0.7,
        maxSlopeAngle: Math.PI / 4, stepHeight: 0
    });
    const steep = new CapsuleCharacterController(slopeService, {
        id: 'steep', position: { x: 0, y: 2, z: 0.8 }, radius: 0.3, halfHeight: 0.7,
        maxSlopeAngle: Math.PI / 9, stepHeight: 0
    });
    assert.equal(gentle.move({ y: -2 }).grounded, true);
    assert.equal(steep.move({ y: -2 }).grounded, false);
});

test('controller follows moving platforms and teleport clears transient state', () => {
    const service = new SpatialQueryService();
    const platformOwner = {};
    service.registerProxy(platformOwner, {
        id: 'platform',
        shape: { type: 'box', halfExtents: { x: 3, y: 0.1, z: 3 } },
        position: { x: 0, y: -0.1, z: 0 }, metadata: { movingPlatform: true }
    });
    const controller = new CapsuleCharacterController(service, {
        id: 'rider', position: { x: 0, y: 1, z: 0 }, radius: 0.5, halfHeight: 0.5,
        groundSnap: 0.2
    });
    assert.equal(controller.move({}).groundProxyId, 'platform');
    service.updateProxy(platformOwner, 'platform', { position: { x: 1, y: -0.1, z: 0 } });
    const carried = controller.move({});
    near(carried.position.x, 1);
    assert.equal(carried.groundProxyId, 'platform');

    controller.setVelocity({ x: 2, y: 3, z: 4 });
    assert.equal(controller.teleport({ x: 8, y: 9, z: 10 }), true);
    assert.deepEqual(controller.getState(), {
        id: 'rider', proxyId: 'character:rider',
        position: { x: 8, y: 9, z: 10 }, velocity: { x: 0, y: 0, z: 0 },
        grounded: false, groundProxyId: null, groundNormal: { x: 0, y: 1, z: 0 }
    });
    assert.equal(controller.destroy(), true);
    assert.equal(controller.destroy(), false);
    assert.equal(service.getProxy('character:rider'), null);
});

test('controller treats tagged legacy platforms as one-way walkable surfaces', () => {
    const service = new SpatialQueryService();
    service.registerProxy('platform-owner', {
        id: 'one-way',
        shape: { type: 'box', halfExtents: { x: 2, y: 0.1, z: 2 } },
        position: { x: 0, y: 1, z: 0 },
        metadata: { walkable: true, oneWayWalkable: true }
    });
    const controller = new CapsuleCharacterController(service, {
        id: 'one-way-rider',
        position: { x: 0, y: 0, z: 0 },
        radius: 0.25,
        halfHeight: 0.25,
        skinWidth: 0.005,
        groundSnap: 0.2,
        stepHeight: 0
    });

    const rising = controller.move({ x: 0, y: 2, z: 0 });
    assert.ok(rising.position.y > 1.5, 'upward movement passes through the one-way slab');
    assert.equal(rising.contacts.some((hit) => hit.proxyId === 'one-way'), false);

    controller.teleport({ x: 0, y: 2, z: 0 });
    controller.setVelocity({ x: 0, y: -2, z: 0 });
    const falling = controller.move({ x: 0, y: -2, z: 0 });
    assert.equal(falling.grounded, true);
    assert.equal(falling.groundProxyId, 'one-way');
    assert.ok(falling.position.y >= 1.5,
        'the descending capsule lands with its bottom on the one-way top');
});

function speed(state) {
    return Math.hypot(state.velocity.x, state.velocity.y, state.velocity.z);
}

test('joint creation snaps mismatched authoring without launching bodies', () => {
    const world = new PhysicsWorld({ gravity: { x: 0, y: 0, z: 0 } });
    world.createBody('owner', { id: 'anchor', type: 'static', shape: { type: 'sphere', radius: 0.1 } });
    world.createBody('owner', {
        id: 'bob', type: 'dynamic', position: { x: 0.4, y: -1.3 }, canSleep: false,
        shape: { type: 'sphere', radius: 0.1 }
    });
    world.createJoint('owner', {
        id: 'ball', type: 'ball', bodyA: 'anchor', bodyB: 'bob', anchorB: { y: 1 }
    });
    world.fixedStep();
    const bob = world.getBodyState('bob');
    const anchor = new THREE.Vector3(0, 1, 0).applyQuaternion(new THREE.Quaternion(
        bob.rotation.x, bob.rotation.y, bob.rotation.z, bob.rotation.w));
    near(Math.hypot(bob.position.x + anchor.x, bob.position.y + anchor.y, bob.position.z + anchor.z), 0, 1e-4);
    assert.ok(speed(bob) < 1e-6, 'stabilization moves bodies without adding velocity');
});

test('held joint assemblies stabilize before their first integration step', () => {
    const world = new PhysicsWorld({ gravity: { x: 0, y: 0, z: 0 }, creationHoldSteps: 3 });
    world.createBody('owner', { id: 'anchor', type: 'static', shape: { type: 'sphere', radius: 0.1 } });
    world.createBody('owner', {
        id: 'bob', type: 'dynamic', position: { x: 0.4, y: -1.3 }, canSleep: false,
        shape: { type: 'sphere', radius: 0.1 }
    });
    world.createJoint('owner', {
        id: 'ball', type: 'ball', bodyA: 'anchor', bodyB: 'bob', anchorB: { y: 1 }
    });
    for (let tick = 0; tick < 3; tick++) {
        world.fixedStep();
        assert.equal(world.getBodyState('bob').position.x, 0.4, 'the creation hold keeps the authored pose');
    }
    world.fixedStep();
    const bob = world.getBodyState('bob');
    near(Math.hypot(bob.position.x, bob.position.y + 1, bob.position.z), 0, 1e-4);
    assert.ok(speed(bob) < 1e-6, `release must not turn joint snapping into velocity (got ${speed(bob)})`);
    world.fixedStep();
    assert.ok(speed(world.getBodyState('bob')) < 1e-6, 'the stabilized assembly stays at rest');
});

test('distance joint limits constrain the range without restoring an out-of-range rest length or removing slack', () => {
    for (const start of [1, 5]) {
        const world = new PhysicsWorld({ gravity: { x: 0, y: 0, z: 0 } });
        world.createBody('owner', { id: 'anchor', type: 'static', shape: { type: 'sphere', radius: 0.1 } });
        world.createBody('owner', {
            id: 'bob', type: 'dynamic', position: { x: start }, canSleep: false,
            shape: { type: 'sphere', radius: 0.1 }
        });
        world.createJoint('owner', {
            id: 'rope', type: 'distance', bodyA: 'anchor', bodyB: 'bob', restLength: 5,
            limits: { lower: 0, upper: 2 }
        });
        for (let tick = 0; tick < 4; tick++) world.fixedStep();
        const bob = world.getBodyState('bob');
        near(bob.position.x, Math.min(start, 2), 1e-6, `starting distance ${start}: `);
        assert.ok(speed(bob) < 1e-6, 'a valid resting rope adds no velocity');
    }
});

test('hinge limits and motors drive bodies while jointed pairs skip collision by default', () => {
    const world = new PhysicsWorld({ gravity: { x: 0, y: 0, z: 0 } });
    world.createBody('owner', { id: 'post', type: 'static', shape: { type: 'box', halfExtents: { x: 0.1, y: 1, z: 0.1 } } });
    world.createBody('owner', {
        id: 'door', type: 'dynamic', mass: 5, position: { x: 0.6 }, canSleep: false,
        shape: { type: 'box', halfExtents: { x: 0.5, y: 0.9, z: 0.03 } }
    });
    world.createJoint('owner', {
        id: 'hinge', type: 'hinge', bodyA: 'post', bodyB: 'door', axis: { y: 1 },
        anchorA: { x: 0.1 }, anchorB: { x: -0.5 },
        limits: { lower: -5, upper: 60 }, motor: { speed: 180, maxForce: 200 }
    });
    let maximum = 0;
    for (let index = 0; index < 120; index++) {
        world.fixedStep();
        const door = world.getBodyState('door');
        const opening = 2 * Math.atan2(door.rotation.y, door.rotation.w) * 180 / Math.PI;
        maximum = Math.max(maximum, opening);
    }
    assert.ok(maximum > 55 && maximum < 62, `motor opens the door to its 60° limit (got ${maximum})`);
    const door = world.getBodyState('door');
    const hingeX = door.position.x - 0.5 * Math.cos(2 * Math.atan2(door.rotation.y, door.rotation.w));
    near(hingeX, 0.1, 0.01);

    const overlapping = new PhysicsWorld({ gravity: { x: 0, y: 0, z: 0 } });
    for (const id of ['a', 'b']) {
        overlapping.createBody('owner', {
            id, type: 'dynamic', position: { x: id === 'a' ? 0 : 0.3 }, canSleep: false,
            shape: { type: 'sphere', radius: 0.25 }
        });
    }
    overlapping.createJoint('owner', { id: 'tie', type: 'distance', bodyA: 'a', bodyB: 'b' });
    overlapping.fixedStep();
    near(overlapping.getBodyState('b').position.x - overlapping.getBodyState('a').position.x, 0.3, 1e-6);
    overlapping.createJoint('owner', {
        id: 'tie', type: 'distance', bodyA: 'a', bodyB: 'b', stiffness: 0.01, collideConnected: true
    });
    for (let index = 0; index < 10; index++) overlapping.fixedStep();
    assert.ok(overlapping.getBodyState('b').position.x - overlapping.getBodyState('a').position.x > 0.45,
        'collideConnected lets jointed bodies push apart');
});

test('soft joint stiffness is independent of solver iteration counts', () => {
    const sag = (constraintIterations) => {
        const world = new PhysicsWorld({ constraintIterations });
        world.createBody('owner', { id: 'ceiling', type: 'static', position: { y: 3 }, shape: { type: 'box', halfExtents: { x: 1, y: 0.05, z: 1 } } });
        world.createBody('owner', {
            id: 'weight', type: 'dynamic', mass: 2, position: { y: 2 }, linearDamping: 2,
            shape: { type: 'sphere', radius: 0.1 }
        });
        world.createJoint('owner', {
            id: 'spring', type: 'distance', bodyA: 'ceiling', bodyB: 'weight', stiffness: 0.5, damping: 3
        });
        for (let index = 0; index < 360; index++) world.fixedStep();
        return 2 - world.getBodyState('weight').position.y;
    };
    // k = 1000·s/(1−s) = 1000 N/m, so 2 kg sags m·g/k ≈ 19.6 mm.
    const one = sag(1);
    near(one, 2 * 9.81 / 1000, 1e-3);
    near(sag(4), one, 5e-4);
});

test('contacts use shape normals, friction cones, and rolling resistance', () => {
    const ramp = (friction, rollingFriction = undefined) => {
        const world = new PhysicsWorld();
        const angle = Math.PI / 6;
        world.createBody('owner', {
            id: 'ramp', type: 'static', rotation: { z: angle }, material: { friction: 1 },
            shape: { type: 'box', halfExtents: { x: 3, y: 0.1, z: 1 } }
        });
        const lift = 0.1 + 0.2 + 0.001;
        world.createBody('owner', {
            id: 'block', type: 'dynamic', rotation: { z: angle }, material: { friction, rollingFriction },
            position: { x: -Math.sin(angle) * lift, y: Math.cos(angle) * lift },
            shape: { type: 'box', halfExtents: { x: 0.2, y: 0.2, z: 0.2 } }
        });
        for (let index = 0; index < 60; index++) world.fixedStep();
        return world.getBodyState('block');
    };
    const holding = ramp(1);
    assert.ok(Math.hypot(holding.position.x + Math.sin(Math.PI / 6) * 0.301,
        holding.position.y - Math.cos(Math.PI / 6) * 0.301) < 0.02, 'μ 1 holds on a 30° slope');
    assert.ok(ramp(0.05).position.y < -0.5, 'μ 0.05 slides down the slope');

    const roll = (rollingFriction) => {
        const world = new PhysicsWorld();
        world.createBody('owner', {
            id: 'floor', type: 'static', position: { y: -0.5 }, material: { friction: 1, rollingFriction },
            shape: { type: 'box', halfExtents: { x: 50, y: 0.5, z: 50 } }
        });
        world.createBody('owner', {
            id: 'ball', type: 'dynamic', position: { y: 0.25 }, velocity: { x: 2 },
            angularVelocity: { z: -8 }, material: { friction: 1, rollingFriction }, canSleep: false,
            shape: { type: 'sphere', radius: 0.25 }
        });
        for (let index = 0; index < 180; index++) world.fixedStep();
        return world.getBodyState('ball');
    };
    const free = roll(0);
    near(free.velocity.x, 2, 1e-3, 'a rolling ball keeps its speed without resistance: ');
    near(free.angularVelocity.z * -0.25, free.velocity.x, 1e-3);
    assert.ok(roll(0.05).velocity.x < 0.5, 'rolling resistance slows a rolling ball');
});

test('a moving body wakes a sleeping island before the impact is solved', () => {
    const world = new PhysicsWorld();
    world.createBody('owner', { id: 'floor', type: 'static', position: { y: -0.5 }, shape: { type: 'box', halfExtents: { x: 20, y: 0.5, z: 20 } } });
    for (let index = 0; index < 3; index++) {
        world.createBody('owner', {
            id: `crate-${index}`, type: 'dynamic', position: { y: 0.25 + index * 0.501 },
            shape: { type: 'box', halfExtents: { x: 0.25, y: 0.25, z: 0.25 } }
        });
    }
    for (let index = 0; index < 120; index++) world.fixedStep();
    assert.ok([0, 1, 2].every((index) => world.getBodyState(`crate-${index}`).sleeping));
    world.createBody('owner', {
        id: 'striker', type: 'dynamic', mass: 8, gravityScale: 0, position: { x: -0.6, y: 1.25 },
        velocity: { x: 8 }, shape: { type: 'sphere', radius: 0.2 }
    });
    world.fixedStep();
    world.fixedStep();
    const top = world.getBodyState('crate-2');
    assert.equal(top.sleeping, false);
    assert.ok(top.velocity.x > 1, 'the struck crate moves instead of acting as a static wall');
    assert.ok(world.getBodyState('striker').velocity.x < 8);
});

test('a creation hold lets a contraption assembled across frames start together', () => {
    const world = new PhysicsWorld({ creationHoldSteps: 3 });
    world.createBody('owner', { id: 'hook', type: 'static', position: { y: 3 }, shape: { type: 'sphere', radius: 0.05 } });
    world.createBody('owner', {
        id: 'bob', type: 'dynamic', position: { y: 2 }, canSleep: false, shape: { type: 'sphere', radius: 0.1 }
    });
    world.fixedStep();
    world.fixedStep();
    near(world.getBodyState('bob').position.y, 2, 1e-12, 'held while its joint has not arrived: ');
    world.createJoint('owner', { id: 'string', type: 'distance', bodyA: 'hook', bodyB: 'bob' });
    for (let index = 0; index < 30; index++) world.fixedStep();
    near(world.getBodyState('bob').position.y, 2, 1e-3, 'released together with its joint: ');

    const burst = new PhysicsWorld({ creationHoldSteps: 3 });
    burst.createBody('owner', {
        id: 'first', type: 'dynamic', position: { y: 5 }, canSleep: false, shape: { type: 'sphere', radius: 0.1 }
    });
    for (let index = 0; index < 70; index++) {
        burst.createBody('owner', {
            id: `late-${index}`, type: 'static', position: { x: 10 + index }, shape: { type: 'sphere', radius: 0.1 }
        });
        burst.fixedStep();
    }
    assert.ok(burst.getBodyState('first').position.y < 5, 'an endless creation burst cannot hold a body forever');
});


test('an initially embedded capsule can move outward without losing later ceiling hits', () => {
    const service = new SpatialQueryService();
    service.registerProxy('room', { id: 'floor',
        shape: { type: 'box', halfExtents: { x: 3, y: 0.1, z: 3 } }, position: { y: -0.1 } });
    const controller = new CapsuleCharacterController(service, {
        id: 'embedded', position: { y: 0.8 }, radius: 0.3, halfHeight: 0.55,
        skinWidth: 0.02, stepHeight: 0
    });
    controller.setVelocity({ y: 5.5 });
    const escaped = controller.move({ y: 0.2 });
    near(escaped.position.y, 1);
    assert.equal(escaped.grounded, false);
    controller.teleport({ y: 0.8 });
    const inward = controller.move({ y: -0.2 });
    near(inward.position.y, 0.8);
    assert.equal(inward.grounded, true);
    service.registerProxy('room', { id: 'ceiling',
        shape: { type: 'box', halfExtents: { x: 3, y: 0.1, z: 3 } }, position: { y: 2.1 } });
    controller.teleport({ y: 0.8 });controller.setVelocity({ y: 5.5 });
    const blocked = controller.move({ y: 2 });
    assert.ok(blocked.position.y + 0.85 <= 2.001);
    assert.ok(blocked.contacts.some(contact => contact.proxyId === 'ceiling'));
    controller.destroy();
});


test('a side-overlapped capsule slides upward but retains inward walls and later ceilings', () => {
    const service = new SpatialQueryService();
    service.registerProxy('room', { id: 'side-wall',
        shape: { type: 'box', halfExtents: { x: 0.2, y: 2, z: 2 } },
        position: { x: 0.4, y: 1 } });
    const controller = new CapsuleCharacterController(service, {
        id: 'side-embedded', position: { y: 0.85 }, radius: 0.3, halfHeight: 0.55,
        skinWidth: 0.02, stepHeight: 0
    });
    controller.setVelocity({ y: 5.5 });
    near(controller.move({ y: 0.3 }).position.y, 1.15);
    controller.teleport({ y: 0.85 });
    near(controller.move({ x: 0.2 }).position.x, 0);
    service.registerProxy('room', { id: 'ceiling',
        shape: { type: 'box', halfExtents: { x: 3, y: 0.1, z: 3 } }, position: { y: 2.1 } });
    controller.teleport({ y: 0.85 });controller.setVelocity({ y: 5.5 });
    const blocked = controller.move({ y: 2 });
    assert.ok(blocked.position.y > 0.85, 'the side contact permits upward progress');
    assert.ok(blocked.position.y + 0.85 <= 2.001);
    assert.ok(blocked.contacts.some(contact => contact.proxyId === 'ceiling'));
    controller.destroy();
});

test('escaping a mesh floor still hits the ceiling and walls inside that same proxy', () => {
    const service = new SpatialQueryService();
    service.registerProxy('room', { id: 'room-mesh', shape: {
        type: 'mesh', vertices: [
            [-3, 0, -3], [3, 0, -3], [3, 0, 3], [-3, 0, 3],
            [-3, 2, -3], [3, 2, -3], [3, 2, 3], [-3, 2, 3],
            [2, 0, -3], [2, 3, -3], [2, 3, 3], [2, 0, 3]
        ], indices: [0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7, 8, 9, 10, 8, 10, 11]
    } });
    const controller = new CapsuleCharacterController(service, {
        id: 'mesh-embedded', position: { y: 0.8 }, radius: 0.3, halfHeight: 0.55,
        skinWidth: 0.02, stepHeight: 0
    });
    controller.setVelocity({ y: 5.5 });
    const upward = controller.move({ y: 2 });
    assert.ok(upward.position.y > 0.8, 'outward movement escapes the starting floor overlap');
    assert.ok(upward.position.y + 0.85 <= 2.001, 'the same mesh ceiling remains solid');
    assert.ok(upward.contacts.some(hit => hit.proxyId === 'room-mesh' && hit.normal.y < -0.9));
    controller.teleport({ y: 0.8 });
    const sideways = controller.move({ x: 3 });
    assert.ok(sideways.position.x > 0.5, 'tangential movement clears the starting floor contact');
    assert.ok(sideways.position.x + 0.3 <= 2.001, 'the same mesh wall remains solid');
    assert.ok(sideways.contacts.some(hit => hit.proxyId === 'room-mesh' && hit.normal.x < -0.9));
    controller.destroy();
});
