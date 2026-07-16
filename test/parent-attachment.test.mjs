import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';

import {
    ParentAttachmentComponentRuntime,
    createParentAttachmentComponentDefinition,
    resolveAttachmentWorldMatrix
} from '../src/modules/core/components/builtins/ParentAttachmentComponent.js';

function makeObject(id, {
    position = [0, 0, 0],
    rotation = [0, 0, 0],
    scale = [1, 1, 1],
    attachment = null
} = {}) {
    return {
        id,
        data: {
            components: attachment ? [{
                id: `attachment-${id}`,
                type: 'parent-attachment',
                enabled: true,
                properties: attachment
            }] : []
        },
        position: new THREE.Vector3(...position),
        rotation: new THREE.Euler(...rotation),
        scale: new THREE.Vector3(...scale),
        mesh: new THREE.Object3D()
    };
}

test('parent attachment composes nested local transforms without mutating entity transforms', () => {
    const parent = makeObject('parent', {
        position: [10, 1, -2],
        rotation: [0, Math.PI / 2, 0],
        scale: [2, 2, 2]
    });
    const child = makeObject('child', {
        position: [99, 98, 97],
        rotation: [0.1, 0.2, 0.3],
        scale: [3, 4, 5],
        attachment: {
            parentObjectId: 'parent',
            localX: 1,
            localY: 2,
            localZ: 0,
            localRotationX: 0,
            localRotationY: 90,
            localRotationZ: 0,
            localScaleX: 0.5,
            localScaleY: 1,
            localScaleZ: 1.5
        }
    });
    const entities = new Map([[parent.id, parent], [child.id, child]]);
    const entitySnapshot = {
        position: child.position.clone(),
        rotation: child.rotation.clone(),
        scale: child.scale.clone(),
        data: structuredClone(child.data)
    };
    const result = resolveAttachmentWorldMatrix(child, { get: (id) => entities.get(id) });
    assert.equal(result.error, null);
    const position = new THREE.Vector3();
    const quaternion = new THREE.Quaternion();
    const scale = new THREE.Vector3();
    result.matrix.decompose(position, quaternion, scale);
    assert.ok(position.distanceTo(new THREE.Vector3(10, 5, -4)) < 1e-9);
    assert.ok(scale.distanceTo(new THREE.Vector3(1, 2, 3)) < 1e-9);
    assert.ok(child.position.equals(entitySnapshot.position));
    assert.deepEqual(child.rotation.toArray(), entitySnapshot.rotation.toArray());
    assert.ok(child.scale.equals(entitySnapshot.scale));
    assert.deepEqual(child.data, entitySnapshot.data);
});

test('parent attachment reports missing parents and rejects direct or indirect cycles', () => {
    const missing = makeObject('missing-child', {
        attachment: { parentObjectId: 'gone' }
    });
    const missingResult = resolveAttachmentWorldMatrix(missing, { get: () => null });
    assert.match(missingResult.error, /unavailable/);

    const first = makeObject('first', { attachment: { parentObjectId: 'second' } });
    const second = makeObject('second', { attachment: { parentObjectId: 'first' } });
    const entities = new Map([[first.id, first], [second.id, second]]);
    const cycle = resolveAttachmentWorldMatrix(first, { get: (id) => entities.get(id) });
    assert.match(cycle.error, /cycle/i);

    const inactive = resolveAttachmentWorldMatrix(first, { get: (id) => entities.get(id) }, {
        activeIds: new Set(['first'])
    });
    assert.match(inactive.error, /active layer/);
});

test('parent attachment runtime applies only mesh transforms and restores the serialized fallback', () => {
    const scene = new THREE.Scene();
    const parent = makeObject('parent', { position: [5, 0, 0] });
    const child = makeObject('child', {
        position: [20, 3, 4],
        rotation: [0, 0.2, 0],
        scale: [2, 2, 2],
        attachment: {
            parentObjectId: 'parent',
            localX: 1,
            localY: 0,
            localZ: 0,
            localRotationX: 0,
            localRotationY: 0,
            localRotationZ: 0,
            localScaleX: 1,
            localScaleY: 1,
            localScaleZ: 1
        }
    });
    scene.add(parent.mesh, child.mesh);
    const entities = new Map([[parent.id, parent], [child.id, child]]);
    const statuses = [];
    const context = {
        object: child,
        setStatus: (state, message) => statuses.push({ state, message }),
        grid: {
            modules: {
                get(id) {
                    if (id === 'core.entities') return { api: { get: (key) => entities.get(key) || null } };
                    if (id === 'core.spaces') return { api: { getActiveEntityIds: () => new Set(entities.keys()) } };
                    return null;
                }
            }
        }
    };
    const runtime = new ParentAttachmentComponentRuntime(context);
    runtime.start();
    assert.ok(child.mesh.position.distanceTo(new THREE.Vector3(6, 0, 0)) < 1e-9);
    assert.ok(child.position.equals(new THREE.Vector3(20, 3, 4)), 'serialized fallback stays untouched');
    assert.equal(statuses.at(-1).state, 'ready');

    runtime.destroy();
    assert.ok(child.mesh.position.equals(child.position));
    assert.deepEqual(child.mesh.rotation.toArray(), child.rotation.toArray());
    assert.ok(child.mesh.scale.equals(child.scale));

    const definition = createParentAttachmentComponentDefinition();
    assert.equal(definition.allowMultiple, false);
    assert.equal(definition.category, 'Structure');
});
