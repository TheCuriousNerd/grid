// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { PHYSICS_SCENARIOS, scenarioBodyConfiguration, scenarioJointConfiguration }
    from '../src/modules/core/physics/PhysicsScenarios.js';

import { PhysicsWorld } from '../src/modules/core/physics/PhysicsWorld.js';

function rollingBall(withRemotePair) {
    const world = new PhysicsWorld();
    const material = { friction: 1, rollingFriction: 0.05 };
    world.createBody('owner', {
        id: 'floor', type: 'static', position: { y: -0.5 }, material,
        shape: { type: 'box', halfExtents: { x: 10, y: 0.5, z: 2 } }
    });
    world.createBody('owner', {
        id: 'z-ball', type: 'dynamic', position: { y: 0.25 },
        velocity: { x: 2 }, angularVelocity: { z: -8 }, material, canSleep: false,
        shape: { type: 'sphere', radius: 0.25 }
    });
    if (withRemotePair) {
        // These touching, unloaded bodies sort before the ball by ID but after
        // its floor contact by height. They must not change its rolling load.
        for (const [id, y] of [['a-remote', 10], ['b-remote', 11]]) {
            world.createBody('owner', {
                id, type: 'dynamic', position: { x: 20, y }, gravityScale: 0,
                canSleep: false, shape: { type: 'sphere', radius: 0.5 }
            });
        }
    }
    for (let tick = 0; tick < 120; tick++) world.fixedStep();
    return world.getBodyState('z-ball');
}

test('rolling resistance is unchanged by an unrelated contact pair', () => {
    const alone = rollingBall(false);
    const withRemotePair = rollingBall(true);
    assert.ok(Math.abs(alone.velocity.x) < 0.01, 'the loaded ball comes to rest');
    assert.ok(Math.abs(withRemotePair.velocity.x - alone.velocity.x) < 1e-6,
        `unrelated contacts changed rolling speed from ${alone.velocity.x} to ${withRemotePair.velocity.x}`);
    assert.ok(Math.abs(withRemotePair.position.x - alone.position.x) < 1e-6,
        'unrelated contacts must not change the ball travel');
});

test('an impulse wakes a sleeping joint island before its first solve', () => {
    const world = new PhysicsWorld({ gravity: { x: 0, y: 0, z: 0 } });
    for (const [id, x] of [['a', 0], ['b', 2]]) {
        world.createBody('owner', {
            id, type: 'dynamic', position: { x }, sleepDelay: 1 / 30,
            shape: { type: 'sphere', radius: 0.2 }
        });
    }
    world.createJoint('owner', {
        id: 'rod', type: 'distance', bodyA: 'a', bodyB: 'b', restLength: 2
    });
    for (let tick = 0; tick < 4; tick++) world.fixedStep();
    assert.ok(world.getBodyState('a').sleeping && world.getBodyState('b').sleeping);

    world.applyImpulse('b', { x: 2 });
    world.fixedStep();
    const a = world.getBodyState('a');
    const b = world.getBodyState('b');
    assert.ok(!a.sleeping && !b.sleeping, 'the whole joint island wakes');
    assert.ok(Math.abs(a.velocity.x - 1) < 1e-6 && Math.abs(b.velocity.x - 1) < 1e-6,
        `the equal masses must share the impulse (got ${a.velocity.x}, ${b.velocity.x})`);
    assert.ok(Math.abs((a.position.x + b.position.x) / 2 - (1 + world.fixedDelta)) < 1e-6,
        'the island center of mass moves on the impact step');
});

test('kinematic angular velocity matches the target rotation along the shortest arc', () => {
    for (const angle of [Math.PI / 2, Math.PI, -Math.PI / 2, 1e-8]) {
        const world = new PhysicsWorld({ gravity: { x: 0, y: 0, z: 0 } });
        world.createBody('owner', { id: 'platform', type: 'kinematic' });
        const rotation = { x: 0, y: Math.sin(angle / 2), z: 0, w: Math.cos(angle / 2) };
        world.setKinematicTarget('platform', { rotation });
        world.fixedStep();
        const state = world.getBodyState('platform');
        const expected = angle / world.fixedDelta;
        assert.ok(Math.abs(state.angularVelocity.y - expected) < 1e-6,
            `a ${angle} rad target must report ${expected} rad/s (got ${state.angularVelocity.y})`);
        assert.ok(Math.abs(state.rotation.y - rotation.y) < 1e-6
            && Math.abs(state.rotation.w - rotation.w) < 1e-6,
        'the reported velocity matches the reached orientation');
    }
});

test('a moving kinematic joint endpoint wakes a distant sleeping body', () => {
    const world = new PhysicsWorld({ gravity: { x: 0, y: 0, z: 0 } });
    world.createBody('owner', {
        id: 'anchor', type: 'kinematic', shape: { type: 'sphere', radius: 0.1 }
    });
    world.createBody('owner', {
        id: 'bob', type: 'dynamic', position: { x: 2 }, sleepDelay: 1 / 30,
        shape: { type: 'sphere', radius: 0.1 }
    });
    world.createJoint('owner', {
        id: 'rod', type: 'distance', bodyA: 'anchor', bodyB: 'bob', restLength: 2
    });
    for (let tick = 0; tick < 4; tick++) world.fixedStep();
    assert.ok(world.getBodyState('bob').sleeping);
    world.setKinematicTarget('anchor', { position: { x: 0 } });
    world.fixedStep();
    assert.ok(world.getBodyState('bob').sleeping, 'an unchanged target lets the island sleep');

    // The endpoint colliders are far apart, so contact-based wake-up cannot
    // discover that the rod now needs to pull the sleeping body.
    world.setKinematicTarget('anchor', { position: { x: -1 } });
    world.fixedStep();
    const bob = world.getBodyState('bob');
    assert.ok(!bob.sleeping, 'the moving joint wakes the attached body');
    assert.ok(Math.abs(bob.position.x - 1) < 1e-6,
        `the rod retains its length on the target step (bob x=${bob.position.x})`);
    assert.ok(Math.abs(bob.velocity.x + 60) < 1e-6,
        'the attached body follows the endpoint immediately');
});

test('resting islands skip solver work while collision events and wake-up remain live', () => {
    const world = new PhysicsWorld();
    world.createBody('owner', {
        id: 'floor', type: 'static', position: { y: -0.5 },
        shape: { type: 'box', halfExtents: { x: 5, y: 0.5, z: 2 } }
    });
    for (const [id, x] of [['a', 0], ['b', 2]]) {
        world.createBody('owner', {
            id, type: 'dynamic', position: { x, y: 0.5 }, sleepDelay: 1 / 30,
            shape: { type: 'sphere', radius: 0.5 }
        });
    }
    world.createJoint('owner', {
        id: 'rod', type: 'distance', bodyA: 'a', bodyB: 'b', restLength: 2
    });
    for (let tick = 0; tick < 4; tick++) world.fixedStep();
    assert.ok(world.getBodyState('a').sleeping && world.getBodyState('b').sleeping);
    world.drainCollisionEvents();

    const calls = { _integrate: 0, _deriveVelocities: 0, _solveJointPositions: 0, _solveJointVelocities: 0 };
    for (const method of Object.keys(calls)) {
        const original = world[method];
        world[method] = function (...args) {
            calls[method]++;
            return original.apply(this, args);
        };
    }
    const beforeTick = world.tick;
    const state = world.getBodyState('b');
    world.fixedStep();
    assert.equal(world.tick, beforeTick + 1, 'the world clock advances while resting');
    assert.deepEqual(calls, {
        _integrate: 0, _deriveVelocities: 0, _solveJointPositions: 0, _solveJointVelocities: 0
    }, 'resting bodies and joints do no substep solver work');
    assert.deepEqual(world.getBodyState('b'), state, 'the resting pose stays unchanged');
    assert.equal(world.activeCollisions.size, 2, 'both resting contacts stay active');
    assert.equal(world.drainCollisionEvents().length, 0,
        'resting contacts do not emit duplicate start or end transitions');

    world.applyImpulse('b', { x: 2 });
    world.fixedStep();
    assert.ok(Object.values(calls).every((count) => count > 0), 'waking the island resumes its solver work');
    assert.ok(world.getBodyState('a').position.x > 0
        && world.getBodyState('b').position.x > 2, 'the awake joint island moves immediately');
    world.drainCollisionEvents();
    world.removeJoint('owner', 'rod');
    world.setBodyTransform('b', { position: { x: 10, y: 0.5 }, resetVelocity: true });
    world.fixedStep();
    const ended = world.drainCollisionEvents();
    assert.equal(ended.length, 1, 'separating a resting contact emits one transition');
    assert.equal(ended[0].type, 'end');
    assert.ok(ended[0].bodyA === 'b' || ended[0].bodyB === 'b');
});


test('a hanging ball-joint chain does not turn floating-point position error into spin', () => {
    const scenario = PHYSICS_SCENARIOS.find((entry) => entry.id === 'chain');
    const world = new PhysicsWorld();
    // Rotate the lab's horizontal release pose into a hanging rest pose. This
    // retains alternating link orientations and their tiny roundoff errors.
    const rotation = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), -Math.PI / 2);
    for (const spec of scenario.bodies) {
        const configuration = scenarioBodyConfiguration(spec);
        const position = new THREE.Vector3(
            configuration.position.x, configuration.position.y - 5.2, configuration.position.z
        ).applyQuaternion(rotation);
        configuration.position = { x: position.x, y: position.y + 5.2, z: position.z };
        configuration.rotation = new THREE.Quaternion(
            configuration.rotation.x, configuration.rotation.y, configuration.rotation.z, configuration.rotation.w
        ).premultiply(rotation);
        world.createBody('chain', configuration);
    }
    for (const spec of scenario.joints) world.createJoint('chain', scenarioJointConfiguration(spec));
    let peakLateSpin = 0;
    let peakLateSpeed = 0;
    for (let tick = 0; tick < 1800; tick++) {
        world.fixedStep();
        if (tick < 300) continue;
        for (const body of world.bodies.values()) {
            if (body.type !== 'dynamic') continue;
            peakLateSpin = Math.max(peakLateSpin, body.angularVelocity.length());
            peakLateSpeed = Math.max(peakLateSpeed, body.velocity.length());
        }
    }
    assert.ok(peakLateSpin < 0.05, `a resting chain developed ${peakLateSpin} rad/s of spin`);
    assert.ok(peakLateSpeed < 0.02, `a resting chain developed ${peakLateSpeed} m/s of motion`);
    assert.ok([...world.bodies.values()].filter((body) => body.type === 'dynamic')
        .every((body) => body.sleeping), 'the undriven hanging chain settles to sleep');
});

test('a directly held body wakes contacted sleepers and remains pinned when struck', () => {
    const world = new PhysicsWorld({ gravity: { x: 0, y: 0, z: 0 } });
    for (const [id, x] of [['held', -2], ['resting', 0]]) {
        world.createBody('owner', {
            id, type: 'dynamic', position: { x }, sleepDelay: 1 / 30,
            shape: { type: 'sphere', radius: 0.5 }
        });
    }
    for (let tick = 0; tick < 5; tick++) world.fixedStep();
    assert.ok(world.getBodyState('resting').sleeping);
    world.setBodyEditing('held', true);
    world.setBodyTransform('held', { position: { x: -0.75 }, resetVelocity: true });
    world.fixedStep();
    assert.ok(world.getBodyState('resting').position.x > 0.1,
        'moving a held object into a sleeper pushes that sleeper');
    assert.equal(world.getBodyState('held').position.x, -0.75);

    for (let tick = 0; tick < 40; tick++) world.fixedStep();
    world.createBody('owner', {
        id: 'striker', type: 'dynamic', position: { x: -3 }, velocity: { x: 10 },
        shape: { type: 'sphere', radius: 0.5 }
    });
    for (let tick = 0; tick < 30; tick++) {
        world.fixedStep();
        assert.equal(world.getBodyState('held').position.x, -0.75,
            'contact wake-up must not make a user-held body dynamic again');
    }
});

for (const type of ['hinge', 'ball']) for (const locked of [false, true])
test(`${type} constraints recover from exactly antiparallel axes (locked=${locked})`, () => {
    const world = new PhysicsWorld({ gravity: { x: 0, y: 0, z: 0 } });
    try {
        world.createBody('owner', { id: 'anchor', type: 'static', shape: { type: 'sphere', radius: 0.1 } });
        world.createBody('owner', { id: 'body', type: 'dynamic', shape: { type: 'sphere', radius: 0.1 },
            ...(locked ? { locks: { rotation: { x: true } } } : {}) });
        world.createJoint('owner', { id: 'joint', type, bodyA: 'anchor', bodyB: 'body', axis: { y: 1 },
            ...(type === 'ball' ? { limits: { upper: 45 } } : {}) });
        world.setBodyTransform('body', { rotation: { x: Math.PI, y: 0, z: 0 }, resetVelocity: true });
        for (let tick = 0; tick < 10; tick++) world.fixedStep();
        const up = new THREE.Vector3(0, 1, 0);
        const angle = up.clone().applyQuaternion(world.bodies.get('body').rotation).angleTo(up);
        assert.ok(angle <= (type === 'ball' ? Math.PI / 4 : 0) + 1e-5,
            `an exact 180 degree flip must recover within the joint limit (got ${angle})`);
        assert.equal(world.recoveredBodies, 0);
    } finally { world.destroy(); }
});

for (const drive of ['limits', 'motor']) for (const lockedEndpoint of ['a', 'b'])
for (const otherType of ['static', 'dynamic']) for (const compatible of [false, true])
test(`hinge ${drive} respect ${lockedEndpoint}'s rotation lock (${otherType} partner, compatible=${compatible})`, () => {
    const world = new PhysicsWorld({ gravity: { x: 0, y: 0, z: 0 } });
    try {
        const axis = new THREE.Vector3(compatible ? 0 : 1, 1, 0).normalize();
        for (const id of ['a', 'b']) {
            world.createBody('owner', {
                id, type: id === lockedEndpoint ? 'dynamic' : otherType,
                shape: { type: 'sphere', radius: 0.1 }, canSleep: false, angularDamping: 0,
                ...(id === lockedEndpoint ? { locks: { rotation: { x: true } } } : {})
            });
        }
        world.createJoint('owner', {
            id: 'joint', type: 'hinge', bodyA: 'a', bodyB: 'b', axis,
            ...(drive === 'limits' ? { limits: { lower: 30, upper: 60 } }
                : { motor: { speed: 90, maxForce: 100 } })
        });
        for (let tick = 0; tick < 10; tick++) {
            world.fixedStep();
            const locked = world.bodies.get(lockedEndpoint);
            assert.ok(Math.abs(locked.rotation.x) < 1e-9, 'the locked world X axis must not rotate');
            assert.ok(Math.abs(locked.angularVelocity.x) < 1e-9, 'the locked world X axis must not spin');
            if (!compatible) {
                assert.ok(locked.rotation.angleTo(new THREE.Quaternion()) < 1e-9,
                    'a hinge-axis rotation incompatible with the lock must leave this endpoint still');
                assert.ok(locked.angularVelocity.length() < 1e-9);
            }
        }
        const a = world.bodies.get('a');
        const b = world.bodies.get('b');
        for (const body of [a, b]) {
            assert.ok(axis.clone().applyQuaternion(body.rotation).distanceTo(axis) < 1e-7,
                'the hinge axis must remain aligned');
        }
        if (compatible || otherType === 'dynamic') {
            if (drive === 'limits') {
                const relative = b.rotation.clone().multiply(a.rotation.clone().invert());
                const angle = 2 * Math.atan2(new THREE.Vector3(relative.x, relative.y, relative.z).dot(axis), relative.w);
                assert.ok(angle >= Math.PI / 6 - 1e-6 && angle <= Math.PI / 3 + 1e-6,
                    `the movable endpoint must enforce the hinge limit (got ${angle})`);
            } else {
                const speed = b.angularVelocity.clone().sub(a.angularVelocity).dot(axis);
                assert.ok(Math.abs(speed - Math.PI / 2) < 1e-6,
                    `the movable endpoint must receive the motor drive (got ${speed})`);
            }
        }
        assert.equal(world.recoveredBodies, 0);
    } finally { world.destroy(); }
});

test('a negative ball-cone limit keeps aligned axes at zero instead of generating rotation', () => {
    const world = new PhysicsWorld({ gravity: { x: 0, y: 0, z: 0 } });
    try {
        world.createBody('owner', { id: 'anchor', type: 'static' });
        world.createBody('owner', { id: 'body', type: 'dynamic' });
        world.createJoint('owner', { id: 'joint', type: 'ball', bodyA: 'anchor', bodyB: 'body',
            axis: { y: 1 }, limits: { upper: -45 } });
        for (let tick = 0; tick < 10; tick++) world.fixedStep();
        assert.ok(world.bodies.get('body').rotation.angleTo(new THREE.Quaternion()) < 1e-9);
        assert.ok(world.bodies.get('body').angularVelocity.length() < 1e-9);
    } finally { world.destroy(); }
});
