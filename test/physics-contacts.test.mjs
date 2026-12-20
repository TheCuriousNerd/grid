// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';

import { PhysicsWorld } from '../src/modules/core/physics/PhysicsWorld.js';
import { generateContacts } from '../src/modules/core/physics/PhysicsContacts.js';
import { SpatialMath, normalizeSpatialShape } from '../src/modules/core/physics/SpatialQueryService.js';
import { cylinderHullVertices } from '../src/modules/core/physics/PhysicsScenarios.js';

function near(actual, expected, tolerance = 1e-6, label = '') {
    assert.ok(Math.abs(actual - expected) <= tolerance,
        `${label}expected ${actual} to be within ${tolerance} of ${expected}`);
}

function world(shape, position = {}, rotation = {}, scale = { x: 1, y: 1, z: 1 }) {
    return SpatialMath.worldShape(normalizeSpatialShape(shape), {
        position: new THREE.Vector3(position.x || 0, position.y || 0, position.z || 0),
        rotation: new THREE.Quaternion().setFromEuler(new THREE.Euler(
            rotation.x || 0, rotation.y || 0, rotation.z || 0)),
        scale: new THREE.Vector3(scale.x, scale.y, scale.z)
    });
}

const ground = () => world({ type: 'box', halfExtents: { x: 5, y: 0.5, z: 5 } }, { y: -0.5 });

test('sphere and capsule contacts report surface points, normals, and signed separation', () => {
    const resting = generateContacts(world({ type: 'sphere', radius: 0.5 }, { y: 0.49 }), ground(), 0.02);
    assert.equal(resting.length, 1);
    near(resting[0].normal.y, -1, 1e-9, 'sphere→ground normal points down: ');
    near(resting[0].separation, -0.01, 1e-9);
    near(resting[0].pointA.y, -0.01, 1e-9);
    near(resting[0].pointB.y, 0, 1e-9);

    assert.equal(generateContacts(world({ type: 'sphere', radius: 0.5 }, { y: 0.6 }), ground(), 0.02).length, 0);
    const speculative = generateContacts(world({ type: 'sphere', radius: 0.5 }, { y: 0.51 }), ground(), 0.02);
    assert.equal(speculative.length, 1, 'pairs within the margin produce speculative contacts');
    near(speculative[0].separation, 0.01, 1e-9);

    const pair = generateContacts(
        world({ type: 'sphere', radius: 0.5 }), world({ type: 'sphere', radius: 0.25 }, { x: 0.7 }), 0);
    near(pair[0].normal.x, 1, 1e-9);
    near(pair[0].separation, -0.05, 1e-9);

    const lying = generateContacts(
        world({ type: 'capsule', radius: 0.2, halfHeight: 0.5 }, { y: 0.19 }, { z: Math.PI / 2 }), ground(), 0.02);
    assert.equal(lying.length, 2, 'a capsule lying on a face rests on both ends');
    for (const entry of lying) near(entry.separation, -0.01, 1e-6);

    const crossing = generateContacts(
        world({ type: 'capsule', radius: 0.1, halfHeight: 1 }, { y: 0.55 }, { z: Math.PI / 2 }),
        world({ type: 'box', halfExtents: { x: 0.5, y: 0.5, z: 0.5 } }, {}, { y: Math.PI / 4 }), 0.02);
    assert.ok(crossing.length >= 1, 'a capsule bridging a box ridge touches its middle');
    assert.ok(crossing.some((entry) => entry.separation < -0.04));

    const parallel = generateContacts(
        world({ type: 'capsule', radius: 0.2, halfHeight: 0.5 }, {}, { z: Math.PI / 2 }),
        world({ type: 'capsule', radius: 0.2, halfHeight: 0.5 }, { x: 0.3, y: 0.38 }, { z: Math.PI / 2 }), 0.02);
    assert.equal(parallel.length, 2, 'parallel capsules produce a two-point manifold');
});

test('box contacts clip a face manifold and find edge-edge features', () => {
    const resting = generateContacts(
        world({ type: 'box', halfExtents: { x: 0.5, y: 0.5, z: 0.5 } }, { y: 0.49 }), ground(), 0.02);
    assert.equal(resting.length, 4, 'a resting box gets four corner contacts');
    for (const entry of resting) {
        near(entry.normal.y, -1, 1e-9);
        near(entry.separation, -0.01, 1e-9);
        near(Math.abs(entry.pointB.x), 0.5, 1e-9);
    }

    const tilted = generateContacts(
        world({ type: 'box', halfExtents: { x: 0.5, y: 0.5, z: 0.5 } },
            { y: Math.SQRT1_2 - 0.02 }, { z: Math.PI / 4 }), ground(), 0.02);
    assert.equal(tilted.length, 2, 'a box balanced on an edge touches along that edge');
    for (const entry of tilted) near(entry.separation, -0.02, 1e-6);

    const corner = generateContacts(
        world({ type: 'box', halfExtents: { x: 0.5, y: 0.5, z: 0.5 } }, { y: 0.84 },
            { x: Math.atan(Math.SQRT1_2), z: Math.PI / 4 }), ground(), 0.02);
    assert.equal(corner.length, 1, 'a box on its corner has a single contact');
    assert.ok(corner[0].separation < 0.02);

    const crossed = generateContacts(
        world({ type: 'box', halfExtents: { x: 1, y: 0.1, z: 0.1 } }, {}, { x: Math.PI / 4 }),
        world({ type: 'box', halfExtents: { x: 0.1, y: 0.1, z: 1 } }, { y: 0.27 }, { z: Math.PI / 4 }), 0.02);
    assert.equal(crossed.length, 1, 'crossed ridges meet edge-to-edge');
    near(crossed[0].normal.y, 1, 1e-6, 'edge normal points from A to B: ');
    near(crossed[0].separation, 0.27 - 2 * 0.1 * Math.SQRT2, 1e-6);

    const rotatedRamp = world({ type: 'box', halfExtents: { x: 2, y: 0.1, z: 1 } }, {}, { z: Math.PI / 6 });
    const block = world({ type: 'box', halfExtents: { x: 0.2, y: 0.2, z: 0.2 } },
        { x: -Math.sin(Math.PI / 6) * 0.3, y: Math.cos(Math.PI / 6) * 0.3 }, { z: Math.PI / 6 });
    const onRamp = generateContacts(block, rotatedRamp, 0.02);
    assert.equal(onRamp.length, 4);
    for (const entry of onRamp) {
        near(entry.normal.x, Math.sin(Math.PI / 6), 1e-6, 'ramp normal follows the slope: ');
        near(entry.normal.y, -Math.cos(Math.PI / 6), 1e-6);
    }
});

test('convex hulls and static meshes produce bounded manifolds', () => {
    const cylinder = world({ type: 'convex', vertices: cylinderHullVertices(0.5, 0.25, 16) }, { y: 0.245 });
    const standing = generateContacts(cylinder, ground(), 0.02);
    assert.ok(standing.length >= 3 && standing.length <= 4, 'an upright cylinder rests on its cap face');
    for (const entry of standing) near(entry.separation, -0.005, 1e-6);

    const rolling = generateContacts(
        world({ type: 'convex', vertices: cylinderHullVertices(0.5, 0.25, 16) }, { y: 0.49 }, { x: Math.PI / 2 }),
        ground(), 0.02);
    assert.ok(rolling.length >= 1 && rolling.length <= 4);

    const mesh = world({
        type: 'static-mesh',
        vertices: [{ x: -4, y: 0, z: -4 }, { x: 4, y: 0, z: -4 }, { x: 4, y: 0, z: 4 }, { x: -4, y: 0, z: 4 }],
        indices: [0, 2, 1, 0, 3, 2]
    });
    const sphereOnMesh = generateContacts(world({ type: 'sphere', radius: 0.5 }, { y: 0.49 }), mesh, 0.02);
    assert.equal(sphereOnMesh.length, 1, 'duplicate contacts from adjacent triangles are merged');
    near(sphereOnMesh[0].normal.y, -1, 1e-9);
    near(sphereOnMesh[0].separation, -0.01, 1e-9);

    const boxOnMesh = generateContacts(world({ type: 'box', halfExtents: { x: 0.5, y: 0.5, z: 0.5 } }, { y: 0.49 }), mesh, 0.02);
    assert.ok(boxOnMesh.length >= 4 && boxOnMesh.length <= 8);
    for (const entry of boxOnMesh) near(entry.separation, -0.01, 1e-9);
    const meshFirst = generateContacts(mesh, world({ type: 'sphere', radius: 0.5 }, { y: 0.49 }), 0.02);
    near(meshFirst[0].normal.y, 1, 1e-9, 'mesh-first pairs point toward the dynamic shape: ');
});


test('cached contacts retain independent normals and refresh after shape motion', () => {
    const floor = ground();
    const box = world({ type: 'box', halfExtents: { x: 0.5, y: 0.5, z: 0.5 } }, { y: 0.49 });
    const sphere = world({ type: 'sphere', radius: 0.5 }, { x: 2, y: 0.49 });
    const cache = new WeakMap();
    const expected = generateContacts(box, floor, 0.02);
    const first = generateContacts(box, floor, 0.02, cache);
    assert.deepEqual(first, expected);
    generateContacts(floor, sphere, 0.02, cache);
    generateContacts(floor, box, 0.02, cache);
    assert.deepEqual(first, expected, 'other pair orders cannot mutate existing contacts');
    first[0].normal.set(1, 0, 0);
    first[0].pointA.set(9, 9, 9);
    assert.deepEqual(generateContacts(box, floor, 0.02, cache), expected,
        'returned contact vectors do not alias the cached geometry');

    box.center.y = 2;
    assert.equal(generateContacts(box, floor, 0.02, new WeakMap()).length, 0,
        'a new detection pass observes a mutated world shape');
    assert.equal(generateContacts(box, floor, 0.02).length, 0,
        'standalone contact calls do not keep an implicit geometry cache');
});

test('capsule search retains ridge, interior, edge, and mesh contact features', () => {
    const box = world({ type: 'box', halfExtents: { x: 0.5, y: 0.5, z: 0.5 } });
    const across = world({ type: 'capsule', radius: 0.2, halfHeight: 1 },
        { y: 0.65 }, { z: Math.PI / 2 });
    const ridge = generateContacts(across, box, 0.02);
    assert.equal(ridge.length, 1, 'the closest point lies between two separated endpoints');
    near(ridge[0].separation, -0.05, 1e-6);
    near(ridge[0].normal.y, -1, 1e-6);

    const interior = world({ type: 'capsule', radius: 0.2, halfHeight: 0.1 });
    const embedded = generateContacts(interior, box, 0.02);
    assert.ok(embedded.some((entry) => entry.separation < -0.69),
        'signed interior distance keeps the deepest segment feature');

    const mesh = world({
        type: 'static-mesh',
        vertices: [{ x: -1, y: 0, z: -1 }, { x: 1, y: 0, z: -1 }, { x: 0, y: 0, z: 1 }],
        indices: [0, 2, 1]
    });
    const overEdge = world({ type: 'capsule', radius: 0.2, halfHeight: 1 },
        { y: 0.19, z: 0.5 }, { z: Math.PI / 2 });
    const edge = generateContacts(overEdge, mesh, 0.02);
    assert.equal(edge.length, 1, 'triangle edge searches find the segment middle');
    near(edge[0].separation, -0.01, 1e-6);
    near(edge[0].normal.y, -1, 1e-6);
    near(edge[0].pointB.y, 0, 1e-6);
});

test('mesh bounds preserve contacts for thin rotated boxes in either pair order', () => {
    const mesh = world({
        type: 'static-mesh',
        vertices: [{ x: -3, y: 0, z: -3 }, { x: 3, y: 0, z: -3 },
            { x: 3, y: 0, z: 3 }, { x: -3, y: 0, z: 3 }],
        indices: [0, 2, 1, 0, 3, 2]
    });
    const angle = Math.PI / 3;
    const halfHeight = Math.sin(angle) * 1.5 + Math.cos(angle) * 0.01;
    const box = world({ type: 'box', halfExtents: { x: 1.5, y: 0.01, z: 0.2 } },
        { x: 0.2, y: halfHeight - 0.005 }, { z: angle });
    const forward = generateContacts(box, mesh, 0.01);
    const backward = generateContacts(mesh, box, 0.01);
    assert.ok(forward.length > 0);
    assert.equal(forward.length, backward.length);
    assert.ok(forward.some((entry) => entry.separation < 0), 'the lowest edge penetrates the mesh');
    for (let index = 0; index < forward.length; index++) {
        const a = forward[index];
        const b = backward[index];
        near(Math.abs(a.separation), 0.005, 1e-6);
        near(a.separation, b.separation, 1e-9);
        near(a.normal.clone().add(b.normal).length(), 0, 1e-9);
        near(a.pointA.distanceTo(b.pointB), 0, 1e-9);
        near(a.pointB.distanceTo(b.pointA), 0, 1e-9);
    }
});


test('fixed contact endpoints refresh when static supports are moved between steps', () => {
    const simulation = new PhysicsWorld();
    simulation.createBody('owner', {
        id: 'support', type: 'static', position: { y: -0.1 },
        shape: { type: 'box', halfExtents: { x: 2, y: 0.1, z: 2 } }
    });
    simulation.createBody('owner', {
        id: 'ball', type: 'dynamic', position: { y: 0.4 }, canSleep: false,
        shape: { type: 'sphere', radius: 0.4 }
    });
    for (let step = 0; step < 20; step++) simulation.fixedStep();
    near(simulation.getBodyState('ball').position.y, 0.4, 1e-5);
    simulation.setBodyTransform('support', { position: { y: 0.1 } });
    for (let step = 0; step < 20; step++) simulation.fixedStep();
    near(simulation.getBodyState('ball').position.y, 0.6, 1e-5,
        'the new detection pass must use the raised support endpoint: ');
    simulation.destroy();
});

test('kinematic contact endpoints follow moving supports during every substep', () => {
    const simulation = new PhysicsWorld();
    simulation.createBody('owner', {
        id: 'support', type: 'kinematic', position: { y: -0.1 },
        shape: { type: 'box', halfExtents: { x: 2, y: 0.1, z: 2 } }
    });
    simulation.createBody('owner', {
        id: 'ball', type: 'dynamic', position: { y: 0.4 }, canSleep: false,
        shape: { type: 'sphere', radius: 0.4 }
    });
    for (let step = 1; step <= 40; step++) {
        simulation.setKinematicTarget('support', { position: { y: -0.1 + step * 0.01 } });
        simulation.fixedStep();
    }
    near(simulation.getBodyState('ball').position.y, 0.8, 1e-4,
        'a kinematic support keeps carrying the ball within its fixed step: ');
    near(simulation.getBodyState('ball').velocity.y, 0.6, 1e-4);
    simulation.destroy();
});
