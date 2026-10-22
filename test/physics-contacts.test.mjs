import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';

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
