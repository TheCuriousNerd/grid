import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';

import {
    attachmentPropertiesForWorldMatrix,
    ParentAttachmentComponentRuntime,
    createParentAttachmentComponentDefinition,
    resolveAttachmentWorldMatrix
} from '../src/modules/core/components/builtins/ParentAttachmentComponent.js';
import { Entity } from '../src/modules/core/entities/Entity.js';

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

test('attachment edits preserve exact local shear that component TRS fields cannot represent', () => {
    const parent = makeObject('parent', {
        rotation: [0, Math.PI / 4, 0],
        scale: [2, 1, 0.5]
    });
    const child = makeObject('child', {
        attachment: { parentObjectId: parent.id }
    });
    const entities = new Map([[parent.id, parent], [child.id, child]]);
    const desiredWorld = new THREE.Matrix4().compose(
        new THREE.Vector3(3, 2, 1),
        new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 0.35, 0)),
        new THREE.Vector3(1, 1, 1)
    );

    const result = attachmentPropertiesForWorldMatrix(
        child,
        desiredWorld,
        { get: (id) => entities.get(id) || null },
        { activeIds: new Set(entities.keys()) }
    );

    assert.equal(result.error, null);
    assert.ok(result.properties.localMatrix);
    child.data.components[0].properties = result.properties;
    const resolved = resolveAttachmentWorldMatrix(
        child,
        { get: (id) => entities.get(id) || null },
        { activeIds: new Set(entities.keys()) }
    );
    assert.equal(resolved.error, null);
    assert.ok(resolved.matrix.elements.every(
        (value, index) => Math.abs(value - desiredWorld.elements[index]) < 1e-9
    ));

    child.data.components[0].properties.localX += 1;
    const edited = resolveAttachmentWorldMatrix(child, { get: (id) => entities.get(id) || null });
    assert.ok(edited.matrix.elements.some(
        (value, index) => Math.abs(value - desiredWorld.elements[index]) > 1e-5
    ), 'editing a TRS field invalidates the internal exact-matrix fallback');
});

test('parent attachment resolution supports trees deeper than the JavaScript call stack', () => {
    const depth = 12000;
    const entities = new Map();
    for (let index = 0; index < depth; index++) {
        const id = `node-${index}`;
        entities.set(id, makeObject(id, {
            attachment: index === 0 ? null : {
                parentObjectId: `node-${index - 1}`,
                localX: 1,
                localScaleX: 1,
                localScaleY: 1,
                localScaleZ: 1
            }
        }));
    }

    const result = resolveAttachmentWorldMatrix(
        entities.get(`node-${depth - 1}`),
        { get: (id) => entities.get(id) || null }
    );
    assert.equal(result.error, null);
    const position = new THREE.Vector3().setFromMatrixPosition(result.matrix);
    assert.ok(Math.abs(position.x - (depth - 1)) < 1e-9);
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

    parent._suspendParentAttachment = true;
    parent.position.x = 8;
    runtime.updateFrame();
    assert.ok(child.mesh.position.distanceTo(new THREE.Vector3(9, 0, 0)) < 1e-9,
        'descendants follow an ancestor world-transform preview');
    parent.position.x = 5;
    delete parent._suspendParentAttachment;
    runtime.updateFrame();

    child._suspendParentAttachment = true;
    child.mesh.position.set(9, 8, 7);
    runtime.updateFrame();
    assert.ok(child.mesh.position.equals(new THREE.Vector3(9, 8, 7)),
        'an active world-transform gesture owns the preview mesh');
    delete child._suspendParentAttachment;
    runtime.updateFrame();
    assert.ok(child.mesh.position.distanceTo(new THREE.Vector3(6, 0, 0)) < 1e-9);

    runtime.destroy();
    assert.ok(child.mesh.position.equals(child.position));
    assert.deepEqual(child.mesh.rotation.toArray(), child.rotation.toArray());
    assert.ok(child.mesh.scale.equals(child.scale));

    const definition = createParentAttachmentComponentDefinition();
    assert.equal(definition.allowMultiple, false);
    assert.equal(definition.category, 'Structure');
    assert.equal(definition.runtimeScope, 'visible');
});

test('parent attachment overlay runtime resolves parents only within its own layer', () => {
    const scene = new THREE.Scene();
    const active = makeObject('active', { position: [40, 0, 0] });
    const parent = makeObject('parent', { position: [5, 0, 0] });
    const child = makeObject('child', {
        position: [20, 3, 4],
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
    scene.add(active.mesh, parent.mesh, child.mesh);
    const entities = new Map([[active.id, active], [parent.id, parent], [child.id, child]]);
    const layers = new Map([[active.id, 0], [parent.id, 2], [child.id, 2]]);
    const statuses = [];
    const context = {
        object: child,
        host: { layerId: 2 },
        setStatus: (state, message) => statuses.push({ state, message }),
        grid: {
            modules: {
                get(id) {
                    if (id === 'core.entities') {
                        return { api: { get: (key) => entities.get(key) || null } };
                    }
                    if (id === 'core.spaces') {
                        return {
                            api: {
                                getActiveEntityIds: () => new Set([active.id]),
                                getVisibleEntityIds: () => new Set(entities.keys()),
                                getEntityLayerId: (entityId) => layers.get(entityId) ?? null
                            }
                        };
                    }
                    return null;
                }
            }
        }
    };
    const runtime = new ParentAttachmentComponentRuntime(context);
    runtime.start();
    assert.equal(statuses.at(-1).state, 'ready');
    assert.ok(child.mesh.position.distanceTo(new THREE.Vector3(6, 0, 0)) < 1e-9);

    child.data.components[0].properties.parentObjectId = active.id;
    runtime.updateFrame();
    assert.equal(statuses.at(-1).state, 'error');
    assert.match(statuses.at(-1).message, /active layer/);
    assert.ok(child.mesh.position.equals(child.position),
        'a cross-layer reference restores the authored fallback');
});

test('base entity updates never overwrite an active attachment after module reordering', () => {
    const entity = new Entity('attached', 'core:cube', {
        position: { x: 20, y: 3, z: 4 },
        components: [{
            id: 'attachment-attached',
            type: 'parent-attachment',
            enabled: true,
            properties: { parentObjectId: 'parent', localX: 1 }
        }]
    }, { modules: { get: () => null } });
    entity.mesh = new THREE.Object3D();
    entity.mesh.position.set(6, 0, 0);

    entity.onUpdate(1 / 60);
    assert.ok(entity.mesh.position.equals(new THREE.Vector3(6, 0, 0)),
        'the attachment pose survives even when the entity module updates later');

    entity._suspendParentAttachment = true;
    entity.position.set(9, 8, 7);
    entity.onUpdate(1 / 60);
    assert.ok(entity.mesh.position.equals(new THREE.Vector3(9, 8, 7)),
        'an editor preview can temporarily materialize a world pose');
});
