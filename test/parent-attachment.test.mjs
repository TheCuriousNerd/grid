// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';

import {
    attachmentPropertiesForWorldMatrix,
    ParentAttachmentComponentRuntime,
    createParentAttachmentComponentDefinition,
    resolveAttachmentWorldMatrix
} from '../src/modules/core/components/builtins/ParentAttachmentComponent.js';
import {
    Entity,
    claimParentAttachmentPose,
    clearEntityPersistenceTransform,
    getEntityPresentationBob,
    getEntityPresentationSpin,
    releaseParentAttachmentPose,
    setEntityPersistenceTransform
} from '../src/modules/core/entities/Entity.js';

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

    // A running attachment claims the pose by writing the mesh. Ownership is
    // demonstrated, not asserted by the authored record — an authored
    // component whose runtime is not running owns nothing.
    claimParentAttachmentPose(entity);
    entity.onUpdate(1 / 60);
    assert.ok(entity.mesh.position.equals(new THREE.Vector3(6, 0, 0)),
        'the attachment pose survives even when the entity module updates later');

    entity._suspendParentAttachment = true;
    entity.position.set(9, 8, 7);
    entity.onUpdate(1 / 60);
    assert.ok(entity.mesh.position.equals(new THREE.Vector3(9, 8, 7)),
        'an editor preview can temporarily materialize a world pose');
});

test('an attachment whose runtime is not running gives the pose back instead of freezing the object', () => {
    const entity = new Entity('attached', 'core:cube', {
        position: { x: 20, y: 3, z: 4 },
        animate: true,
        components: [{
            id: 'attachment-attached',
            type: 'parent-attachment',
            enabled: true,
            properties: { parentObjectId: 'parent', localX: 1 }
        }]
    }, { modules: { get: () => null } });
    entity.mesh = new THREE.Object3D();
    entity.mesh.position.set(6, 0, 0);

    // Never started, or started and then stopped by the scheduler: either way
    // no runtime is writing this mesh, so leaving it alone strands the object
    // wherever it happened to be, with its Spinner ticking and nothing moving.
    entity.onUpdate(1 / 60);
    assert.ok(entity.mesh.position.equals(new THREE.Vector3(20, 3, 4)),
        'the base entity reclaims the pose when nothing else owns it');
    assert.ok(entity.mesh.quaternion.angleTo(new THREE.Quaternion()) > 0,
        'and the Spinner reaches the mesh again');

    claimParentAttachmentPose(entity);
    entity.mesh.position.set(6, 0, 0);
    entity.onUpdate(1 / 60);
    assert.ok(entity.mesh.position.equals(new THREE.Vector3(6, 0, 0)),
        'a runtime that resumes takes the pose straight back');

    releaseParentAttachmentPose(entity);
    entity.onUpdate(1 / 60);
    assert.ok(entity.mesh.position.equals(new THREE.Vector3(20, 3, 4)),
        'and a destroyed runtime hands it back without waiting out the claim');
});

test('nested attachments render exact shear instead of a wobbling decomposition', () => {
    const scene = new THREE.Scene();
    // A rotated ancestor with non-uniform scale makes the resolved child world
    // matrix contain shear. Decomposing it into position/quaternion/scale used
    // to change the rendered pose every frame the ancestor turned.
    const root = makeObject('root', { rotation: [0, 0.6, 0], scale: [2, 1, 0.5] });
    const middle = makeObject('middle', {
        attachment: { parentObjectId: 'root', localX: 2, localRotationY: 30 }
    });
    const leaf = makeObject('leaf', {
        attachment: { parentObjectId: 'middle', localY: 2, localRotationZ: 30 }
    });
    scene.add(root.mesh, middle.mesh, leaf.mesh);
    const entities = new Map([
        [root.id, root], [middle.id, middle], [leaf.id, leaf]
    ]);
    const entitiesApi = { get: (id) => entities.get(id) || null };
    const context = (object) => ({
        object,
        setStatus: () => {},
        grid: {
            modules: {
                get: (id) => id === 'core.entities'
                    ? { api: entitiesApi }
                    : id === 'core.spaces'
                        ? { api: { getActiveEntityIds: () => new Set(entities.keys()) } }
                        : null
            }
        }
    });
    const runtimes = [middle, leaf].map((object) =>
        new ParentAttachmentComponentRuntime(context(object)));
    for (const runtime of runtimes) runtime.start();

    const renderedMatchesResolved = () => {
        scene.updateMatrixWorld(true);
        for (const object of [middle, leaf]) {
            const resolved = resolveAttachmentWorldMatrix(
                object, entitiesApi, { presentation: true }).matrix;
            assert.ok(
                object.mesh.matrixWorld.elements.every((value, index) =>
                    Math.abs(value - resolved.elements[index]) < 1e-9),
                `${object.id} renders its exact resolved world matrix`
            );
        }
        return new THREE.Vector3().setFromMatrixScale(leaf.mesh.matrixWorld);
    };

    const before = renderedMatchesResolved();
    root.rotation.y += 0.9;
    for (const runtime of runtimes) runtime.updateFrame();
    const after = renderedMatchesResolved();
    assert.ok(before.distanceTo(after) < 1e-9,
        'a rotating ancestor no longer makes a nested child breathe');

    runtimes.at(-1).destroy();
    assert.equal(leaf.mesh.matrixAutoUpdate, true,
        'removing the component hands automatic matrix composition back');
});

test('a parented object keeps spinning and animating inside its attachment frame', () => {
    const scene = new THREE.Scene();
    const parent = new Entity('spin-parent', 'core:cube', {
        position: { x: 4, y: 0, z: 0 }
    }, { modules: { get: () => null } });
    parent.mesh = new THREE.Object3D();
    const child = new Entity('spin-child', 'core:cube', {
        position: { x: 90, y: 90, z: 90 },
        rotate: true,
        rotationSpeed: 90,
        components: [{
            id: 'attachment-spin-child',
            type: 'parent-attachment',
            enabled: true,
            properties: { parentObjectId: 'spin-parent', localX: 1 }
        }]
    }, { modules: { get: () => null } });
    child.mesh = new THREE.Object3D();
    scene.add(parent.mesh, child.mesh);
    const entities = new Map([[parent.id, parent], [child.id, child]]);
    const runtime = new ParentAttachmentComponentRuntime({
        object: child,
        setStatus: () => {},
        grid: {
            modules: {
                get: (id) => id === 'core.entities'
                    ? { api: { get: (key) => entities.get(key) || null } }
                    : id === 'core.spaces'
                        ? { api: { getActiveEntityIds: () => new Set(entities.keys()) } }
                        : null
            }
        }
    });
    runtime.start();
    assert.equal(child.mesh.rotation.y, 0);

    // core.entities advances ambient motion before the component phase runs.
    child.onUpdate(0.5);
    runtime.updateFrame();
    assert.ok(Math.abs(child.mesh.rotation.y - Math.PI / 4) < 1e-9,
        'the Rotate toggle turns a parented object inside its attachment frame');
    assert.ok(child.mesh.position.distanceTo(new THREE.Vector3(5, 0, 0)) < 1e-9,
        'spinning never moves the object off its attachment offset');
    assert.equal(child.rotation.y, 0,
        'ambient spin stays presentation state and never drifts the saved rotation');

    // A gizmo gesture pauses ambient motion so its write-back cannot absorb it.
    child._suspendAmbientMotion = true;
    child.onUpdate(0.5);
    runtime.updateFrame();
    assert.equal(child.mesh.rotation.y, 0);
    child._suspendAmbientMotion = false;

    // Behaviors and the Transform Animator move an object by writing its live
    // entity transform over a serializable base. Only that delta belongs in the
    // attachment chain.
    setEntityPersistenceTransform(child, runtime, {
        position: { x: 90, y: 90, z: 90 },
        rotation: { x: 0, y: 0, z: 0 },
        scale: { x: 1, y: 1, z: 1 }
    });
    child.position.set(90, 92, 90);
    child.onUpdate(0);
    runtime.updateFrame();
    assert.ok(child.mesh.position.distanceTo(new THREE.Vector3(5, 2, 0)) < 1e-9,
        'a behavior offset applies inside the attachment frame');
    clearEntityPersistenceTransform(child, runtime);
});

test('ambient spin and bob resolve to one authority-anchored presentation phase', () => {
    const clock = { now: 20 };
    const grid = {
        modules: {
            get: (id) => id === 'core.components'
                ? {
                    api: {
                        getSharedPresentationTime: () => ({
                            time: clock.now,
                            synchronized: true,
                            source: 'replicated-authority'
                        })
                    }
                }
                : null
        }
    };
    const data = {
        rotate: true,
        rotationSpeed: 90,
        bob: true,
        presentationEpoch: 10_000
    };
    const first = new Entity('aligned-first', 'core:cube', { ...data }, grid);
    const second = new Entity('aligned-second', 'core:cube', { ...data }, grid);
    first.mesh = new THREE.Object3D();
    second.mesh = new THREE.Object3D();

    first.onUpdate(1 / 30);
    second.onUpdate(1 / 144);
    assert.ok(Math.abs(
        getEntityPresentationSpin(first).y
        - getEntityPresentationSpin(second).y
    ) < 1e-12);
    assert.ok(Math.abs(
        getEntityPresentationBob(first)
        - getEntityPresentationBob(second)
    ) < 1e-12);

    clock.now += 0.75;
    first.onUpdate(0);
    second.onUpdate(1);
    assert.ok(Math.abs(
        getEntityPresentationSpin(first).y
        - getEntityPresentationSpin(second).y
    ) < 1e-12, 'different render deltas cannot split the shared phase');
    assert.ok(Math.abs(
        getEntityPresentationBob(first)
        - getEntityPresentationBob(second)
    ) < 1e-12);
});

test('ambient motion retains accumulated delta until an authority phase arrives', () => {
    const grid = {
        modules: {
            get: (id) => id === 'core.components'
                ? {
                    api: {
                        getSharedPresentationTime: () => ({
                            time: 9_999,
                            synchronized: false,
                            source: 'local-fallback'
                        })
                    }
                }
                : null
        }
    };
    const entity = new Entity('offline-ambient', 'core:cube', {
        rotate: true,
        rotationSpeed: 60,
        presentationEpoch: 1_000
    }, grid);
    entity.mesh = new THREE.Object3D();

    entity.onUpdate(0.25);
    entity.onUpdate(0.5);
    assert.ok(Math.abs(
        getEntityPresentationSpin(entity).y - THREE.MathUtils.degToRad(45)
    ) < 1e-12);
});

/**
 * Build a chain of `depth` entities, each attached to the one above it at
 * localX 1, and drive every attachment runtime the way core.entities and the
 * component phase do each frame.
 */
function makeAmbientChain(depth, dataForIndex = () => ({})) {
    const grid = { modules: { get: () => null } };
    const entities = new Map();
    const chain = [];
    for (let index = 0; index < depth; index++) {
        const id = `chain-${index}`;
        const entity = new Entity(id, 'core:cube', {
            // Only the root's authored transform is meaningful: every other
            // node's world pose comes from its attachment.
            position: index === 0 ? { x: 0, y: 0, z: 0 } : { x: 90, y: 90, z: 90 },
            ...dataForIndex(index),
            ...(index === 0 ? {} : {
                components: [{
                    id: `attachment-${id}`,
                    type: 'parent-attachment',
                    enabled: true,
                    properties: { parentObjectId: `chain-${index - 1}`, localX: 1 }
                }]
            })
        }, grid);
        entity.mesh = new THREE.Object3D();
        entities.set(id, entity);
        chain.push(entity);
    }
    const scene = new THREE.Scene();
    scene.add(...chain.map((entity) => entity.mesh));
    const runtimes = chain.slice(1).map((object) => new ParentAttachmentComponentRuntime({
        object,
        setStatus: () => {},
        grid: {
            modules: {
                get: (id) => id === 'core.entities'
                    ? { api: { get: (key) => entities.get(key) || null } }
                    : id === 'core.spaces'
                        ? { api: { getActiveEntityIds: () => new Set(entities.keys()) } }
                        : null
            }
        }
    }));
    for (const runtime of runtimes) runtime.start();
    const frame = (deltaTime) => {
        for (const entity of chain) entity.onUpdate(deltaTime);
        for (const runtime of runtimes) runtime.updateFrame();
        scene.updateMatrixWorld(true);
    };
    return { chain, frame };
}

test('ambient spin turns a parented object at every nesting depth', () => {
    const depth = 6;
    const { chain, frame } = makeAmbientChain(depth, (index) => (index === 0 ? {} : {
        rotate: true,
        rotationSpeed: 90
    }));
    frame(0.5);

    // Each level below the root adds its own quarter turn, so the rendered
    // world rotation accumulates all the way down instead of stopping at the
    // first attachment.
    for (let index = 1; index < depth; index++) {
        const expected = new THREE.Quaternion().setFromEuler(
            new THREE.Euler(0, (Math.PI / 4) * index, 0));
        const rendered = new THREE.Quaternion().setFromRotationMatrix(
            chain[index].mesh.matrixWorld);
        assert.ok(rendered.angleTo(expected) < 1e-6,
            `depth ${index} renders the accumulated ambient spin`);
        assert.equal(chain[index].rotation.y, 0,
            `depth ${index} never drifts its authored rotation`);
    }
});

test('the legacy Spinner tumbles a deeply nested child around its own axes', () => {
    const depth = 4;
    const { chain, frame } = makeAmbientChain(depth, (index) => (
        index === depth - 1 ? { animate: true } : {}));
    frame(0.5);

    const leaf = chain[depth - 1];
    // Spinner is a fixed one-radian-per-second tumble on X and Y.
    const expected = new THREE.Quaternion().setFromEuler(new THREE.Euler(0.5, 0.5, 0));
    const rendered = new THREE.Quaternion().setFromRotationMatrix(leaf.mesh.matrixWorld);
    assert.ok(rendered.angleTo(expected) < 1e-6,
        'the deepest child tumbles inside its attachment frame');
    const position = new THREE.Vector3().setFromMatrixPosition(leaf.mesh.matrixWorld);
    assert.ok(position.distanceTo(new THREE.Vector3(depth - 1, 0, 0)) < 1e-9,
        'tumbling never moves the child off its attachment offset');
});

test('bobbing hovers a parented object and carries its own descendants', () => {
    const depth = 3;
    const { chain, frame } = makeAmbientChain(depth, (index) => (
        index === 1 ? { bob: true } : {}));
    const [root, middle, leaf] = chain;
    frame(1 / 1.5); // one radian of bob phase

    const offset = Math.sin(1) * 0.02;
    const worldY = (entity) =>
        new THREE.Vector3().setFromMatrixPosition(entity.mesh.matrixWorld).y;
    assert.ok(Math.abs(worldY(root)) < 1e-9,
        'an object without the toggle stays put');
    assert.ok(Math.abs(worldY(middle) - offset) < 1e-9,
        'a parented object hovers instead of being pinned to its attachment');
    assert.ok(Math.abs(worldY(leaf) - offset) < 1e-9,
        'a bobbing parent carries its children instead of drifting away from them');
    assert.equal(middle.position.y, 90,
        'bobbing stays presentation state and never drifts the saved position');
});

test('a gizmo gesture pauses bobbing on a parented object', () => {
    const { chain, frame } = makeAmbientChain(2, (index) => (
        index === 1 ? { bob: true } : {}));
    const child = chain[1];
    frame(1 / 1.5);
    assert.ok(Math.abs(child.mesh.position.y - Math.sin(1) * 0.02) < 1e-9);

    child._suspendAmbientMotion = true;
    frame(1 / 1.5);
    assert.equal(child.mesh.position.y, 0,
        'the gizmo write-back cannot absorb a bob offset');
});

test('one faulting object cannot stop every object after it', async () => {
    const { default: entitiesModule } = await import('../src/modules/core/entities/index.js');
    const module = Object.create(entitiesModule);
    module.entities = new Map();

    const updated = [];
    let failing = true;
    const make = (id, onUpdate) => ({ id, type: 'core:cube', onUpdate });
    module.entities.set('before', make('before', () => updated.push('before')));
    module.entities.set('bad', make('bad', () => {
        if (failing) throw new Error('boom');
        updated.push('bad');
    }));
    module.entities.set('after', make('after', () => updated.push('after')));

    const errors = [];
    const realError = console.error;
    console.error = (...args) => errors.push(args);
    try {
        // Without containment the throw escapes the whole module update, so
        // 'after' silently loses its frame — and five such frames make
        // ModuleManager disable core.entities, stopping every spinner in the
        // world while the module's API keeps answering normally.
        for (let frame = 0; frame < 3; frame++) module.onUpdate(1 / 60);
        assert.equal(updated.filter((id) => id === 'after').length, 3,
            'objects after the faulting one keep updating');
        assert.equal(updated.filter((id) => id === 'before').length, 3,
            'and so do the ones before it');

        // A throw while a dependency is briefly unavailable mid-reload must
        // not strand the object for the rest of the session: an entity
        // outlives its module's reload, so nothing else would clear it.
        failing = false;
        module.onUpdate(1 / 60);
        assert.ok(updated.includes('bad'), 'a transient fault recovers on the next good frame');

        failing = true;
        for (let frame = 0; frame < 10; frame++) module.onUpdate(1 / 60);
    } finally {
        console.error = realError;
    }

    assert.equal(module.entities.get('bad')._updateFaulted, true,
        'but an object that never gets through a frame is eventually parked');
    assert.equal(errors.length, 8,
        'and the log is bounded rather than one line per frame forever');
    assert.equal(updated.filter((id) => id === 'after').length, 14,
        'its neighbours never miss a frame throughout');
});

test('attachment updates refresh moved ancestors and own descendants without traversing unrelated scene branches', () => {
    const scene = new THREE.Scene();
    const container = new THREE.Group();
    const unrelated = new THREE.Group();
    const unrelatedLeaf = new THREE.Object3D();
    unrelated.add(unrelatedLeaf);
    scene.add(container);
    container.add(unrelated);
    const parent = makeObject('parent', { position: [5, 2, 0] });
    const child = makeObject('child', {
        attachment: { parentObjectId: 'parent', localX: 1 }
    });
    const descendant = new THREE.Object3D();
    descendant.position.set(0.25, 0, 0);
    child.mesh.add(descendant);
    container.add(child.mesh);
    const entities = new Map([[parent.id, parent], [child.id, child]]);
    const runtime = new ParentAttachmentComponentRuntime({
        object: child,
        setStatus() {},
        grid: { modules: { get(id) {
            if (id === 'core.entities') return { api: { get: (key) => entities.get(key) || null } };
            if (id === 'core.spaces') return { api: { getActiveEntityIds: () => new Set(entities.keys()) } };
            return null;
        } } }
    });
    scene.updateMatrixWorld(true);
    let unrelatedUpdates = 0;
    const updateUnrelated = unrelatedLeaf.updateMatrixWorld;
    unrelatedLeaf.updateMatrixWorld = function (...args) {
        unrelatedUpdates++;
        return updateUnrelated.apply(this, args);
    };

    for (const offset of [1, 3]) {
        // These local transforms are newer than their world matrices. Refresh
        // the ancestry before converting the attachment's desired world pose.
        scene.position.x = offset;
        container.position.set(offset, 1, -1);
        container.rotation.y = 0.2 * offset;
        container.scale.set(1.5, 1, 2);
        parent.position.x = 5 + offset;
        runtime.updateFrame(1 / 60, { frameToken: {} });
        const expected = resolveAttachmentWorldMatrix(child, { get: (id) => entities.get(id) }).matrix;
        assert.ok(child.mesh.matrixWorld.elements.every((value, index) =>
            Math.abs(value - expected.elements[index]) < 1e-9), 'moved ancestors are current this frame');
        const expectedDescendant = expected.clone().multiply(new THREE.Matrix4().makeTranslation(0.25, 0, 0));
        assert.ok(descendant.matrixWorld.elements.every((value, index) =>
            Math.abs(value - expectedDescendant.elements[index]) < 1e-9),
        'attached mesh descendants receive their world pose in the same frame');
        assert.equal(unrelatedUpdates, 0, 'one attachment must not refresh unrelated scene branches');
        const expectedContainer = new THREE.Matrix4().makeTranslation(offset, 0, 0)
            .multiply(new THREE.Matrix4().compose(container.position, container.quaternion, container.scale));
        assert.ok(container.matrixWorld.elements.every((value, index) =>
            Math.abs(value - expectedContainer.elements[index]) < 1e-9),
        'the render parent includes the current transform of every ancestor');
    }
    runtime.destroy();
});
