import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { AssetManager } from '../src/modules/core/assets/AssetManager.js';
import {
    MODEL_GRAPH_VERSION,
    MODEL_NODE_INDEX_KEY,
    collectSubtreeIndices,
    describeModelGraph,
    findModelNodeByIndex,
    stampModelNodeIndices
} from '../src/modules/core/assets/ModelGraph.js';
import {
    cloneModelAsset,
    cloneModelAssetNode,
    disposeModelAsset
} from '../src/modules/core/assets/ModelAssetLoader.js';

// OBJ parses from plain text, so an asset-manager test needs no ProgressEvent
// polyfill and no binary fixture. Two named objects become two named meshes
// under one group.
const TWO_PART_OBJ = [
    'o Shade',
    'v 0 0 0', 'v 1 0 0', 'v 0 1 0',
    'f 1 2 3',
    'o Base',
    'v 0 0 1', 'v 1 0 1', 'v 0 1 1',
    'f 4 5 6',
    ''
].join('\n');

function objBlob() {
    return new Blob([TWO_PART_OBJ], { type: 'model/obj' });
}

function makeAssetManager() {
    return new AssetManager({ modules: { get: () => null } });
}

function boxMesh(name, material = new THREE.MeshStandardMaterial({ name: `${name}-material` })) {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), material);
    mesh.name = name;
    return mesh;
}

/**
 * A small stand-in for a Blender export: a named root holding an empty, two
 * meshes sharing one material, a spot light, and a camera.
 */
function buildSceneModel() {
    const root = new THREE.Group();
    root.name = 'Scene';

    const empty = new THREE.Object3D();
    empty.name = 'Fixtures';
    empty.position.set(0, 2, 0);
    root.add(empty);

    const shared = new THREE.MeshStandardMaterial({ name: 'Brass' });
    const shade = boxMesh('Shade', shared);
    const base = boxMesh('Base', shared);
    base.position.set(0, -1, 0);
    empty.add(shade);
    empty.add(base);

    const light = new THREE.SpotLight(0xffdd88, 12, 9, Math.PI / 6, 0.4, 2);
    light.name = 'Bulb';
    empty.add(light);

    const camera = new THREE.PerspectiveCamera(39.6, 1.777, 0.1, 120);
    camera.name = 'Camera';
    root.add(camera);

    return root;
}

function buildSkinnedModel() {
    const root = new THREE.Group();
    root.name = 'Rig';

    const armature = new THREE.Group();
    armature.name = 'Armature';
    root.add(armature);

    const rootBone = new THREE.Bone();
    rootBone.name = 'Hips';
    const childBone = new THREE.Bone();
    childBone.name = 'Spine';
    rootBone.add(childBone);
    armature.add(rootBone);

    const geometry = new THREE.BoxGeometry(1, 2, 1);
    const skinIndices = new Uint16Array(geometry.attributes.position.count * 4);
    const skinWeights = new Float32Array(geometry.attributes.position.count * 4);
    for (let i = 0; i < geometry.attributes.position.count; i += 1) {
        skinWeights[i * 4] = 1;
    }
    geometry.setAttribute('skinIndex', new THREE.BufferAttribute(skinIndices, 4));
    geometry.setAttribute('skinWeight', new THREE.BufferAttribute(skinWeights, 4));

    const skinned = new THREE.SkinnedMesh(geometry, new THREE.MeshStandardMaterial({ name: 'Skin' }));
    skinned.name = 'Body';
    armature.add(skinned);
    skinned.bind(new THREE.Skeleton([rootBone, childBone]));

    // A prop that is genuinely independent of the rig.
    const prop = boxMesh('Prop');
    root.add(prop);

    return root;
}

test('stamped node indices are deterministic and survive cloning', () => {
    const model = buildSceneModel();
    // Six nodes, not seven: a SpotLight's `target` is a separate Object3D that
    // is not a child of the light, so it is not part of the source hierarchy.
    const count = stampModelNodeIndices(model);
    assert.equal(count, 6);

    const shade = model.getObjectByName('Shade');
    const stamped = shade.userData[MODEL_NODE_INDEX_KEY];
    assert.ok(Number.isInteger(stamped));

    const clone = cloneModelAsset(model);
    const clonedShade = findModelNodeByIndex(clone, stamped);
    assert.equal(clonedShade?.name, 'Shade');
    assert.notEqual(clonedShade, shade, 'the clone must be a distinct object');

    // Re-stamping the same tree must produce the same answer, or a saved
    // per-node reference would drift between sessions.
    const restamped = new Map();
    model.traverse((node) => restamped.set(node.name, node.userData[MODEL_NODE_INDEX_KEY]));
    stampModelNodeIndices(model);
    model.traverse((node) => {
        assert.equal(node.userData[MODEL_NODE_INDEX_KEY], restamped.get(node.name));
    });

    disposeModelAsset(clone);
    disposeModelAsset(model);
});

test('describeModelGraph reports hierarchy, meshes, lights, and cameras', () => {
    const model = buildSceneModel();
    stampModelNodeIndices(model);
    const graph = describeModelGraph(model);

    assert.equal(graph.version, MODEL_GRAPH_VERSION);
    assert.equal(graph.truncated, false);
    assert.equal(graph.nodeCount, 6);
    assert.equal(graph.meshCount, 2);
    assert.equal(graph.triangleCount, 24, 'two boxes are twelve triangles each');

    const byName = new Map(graph.nodes.map((node) => [node.name, node]));
    assert.equal(byName.get('Scene').parent, null);
    assert.equal(byName.get('Fixtures').parent, byName.get('Scene').index);
    assert.equal(byName.get('Shade').parent, byName.get('Fixtures').index);
    assert.equal(byName.get('Fixtures').kind, 'group');
    assert.equal(byName.get('Shade').kind, 'mesh');
    assert.equal(byName.get('Bulb').kind, 'light');
    assert.equal(byName.get('Camera').kind, 'camera');

    assert.equal(byName.get('Bulb').light.type, 'spot');
    assert.equal(byName.get('Bulb').light.intensity, 12);
    assert.equal(byName.get('Bulb').light.color, '#ffdd88');
    assert.equal(byName.get('Camera').camera.type, 'perspective');
    assert.equal(byName.get('Camera').camera.fov, 39.6);

    assert.equal(byName.get('Fixtures').transform.position.y, 2);

    // Two meshes sharing one material must report one material, listed once.
    assert.equal(graph.materials.length, 1);
    assert.equal(graph.materials[0].name, 'Brass');
    assert.equal(graph.materials[0].exportable, true);
    assert.deepEqual(byName.get('Shade').mesh.materials, [0]);
    assert.deepEqual(byName.get('Base').mesh.materials, [0]);

    // The descriptor has to survive persistence.
    assert.deepEqual(JSON.parse(JSON.stringify(graph)), graph);

    disposeModelAsset(model);
});

test('clip targets are resolved by node name and mark nodes animated', () => {
    const model = buildSceneModel();
    stampModelNodeIndices(model);
    const clip = new THREE.AnimationClip('Spin', 2, [
        new THREE.VectorKeyframeTrack('Shade.position', [0, 1], [0, 0, 0, 0, 1, 0]),
        new THREE.VectorKeyframeTrack('Ghost.position', [0, 1], [0, 0, 0, 0, 1, 0])
    ]);
    const graph = describeModelGraph(model, { clips: [clip] });

    assert.equal(graph.clips.length, 1);
    assert.equal(graph.clips[0].name, 'Spin');
    assert.equal(graph.clips[0].trackCount, 2);
    assert.equal(graph.clips[0].unresolvedTracks, 1, 'a track naming no node is reported, not dropped');

    const byName = new Map(graph.nodes.map((node) => [node.name, node]));
    assert.equal(byName.get('Shade').animated, true);
    assert.equal(byName.get('Base').animated, false);
    assert.deepEqual(graph.clips[0].targets, [byName.get('Shade').index]);

    disposeModelAsset(model);
});

test('a skinned mesh makes its whole skeleton subtree atomic, and nothing else', () => {
    const model = buildSkinnedModel();
    stampModelNodeIndices(model);
    const graph = describeModelGraph(model);
    const byName = new Map(graph.nodes.map((node) => [node.name, node]));

    // Mesh and bones share the Armature as their lowest common ancestor.
    assert.equal(byName.get('Armature').atomicRoot, true);
    assert.equal(byName.get('Armature').atomic, true);
    assert.equal(byName.get('Body').atomic, true);
    assert.equal(byName.get('Hips').atomic, true);
    assert.equal(byName.get('Spine').atomic, true);
    assert.equal(byName.get('Body').kind, 'skinned-mesh');
    assert.equal(byName.get('Body').skin.boneCount, 2);

    // An unrelated prop stays independently promotable.
    assert.equal(byName.get('Prop').atomic, false);
    assert.equal(byName.get('Prop').atomicRoot, false);
    assert.equal(byName.get('Rig').atomic, false);

    disposeModelAsset(model);
});

test('mirrored scale is reported so callers do not rediscover it', () => {
    const model = new THREE.Group();
    model.name = 'Root';
    const mirrored = boxMesh('MirroredHand');
    mirrored.scale.set(-1, 1, 1);
    model.add(mirrored);
    stampModelNodeIndices(model);

    const graph = describeModelGraph(model);
    const byName = new Map(graph.nodes.map((node) => [node.name, node]));
    assert.equal(byName.get('MirroredHand').transform.mirrored, true);
    assert.equal(byName.get('Root').transform.mirrored, false);

    disposeModelAsset(model);
});

test('glTF extras are reported without Grid stamps', () => {
    const model = new THREE.Group();
    model.name = 'Root';
    const mesh = boxMesh('Panel');
    mesh.userData = { collision: 'box', entityId: 'should-not-leak' };
    model.add(mesh);
    stampModelNodeIndices(model);

    const graph = describeModelGraph(model);
    const panel = graph.nodes.find((node) => node.name === 'Panel');
    assert.deepEqual(panel.extras, { collision: 'box' });
    assert.equal(graph.nodes.find((node) => node.name === 'Root').extras, undefined);

    disposeModelAsset(model);
});

test('collectSubtreeIndices returns a node and every descendant', () => {
    const model = buildSceneModel();
    stampModelNodeIndices(model);
    const graph = describeModelGraph(model);
    const byName = new Map(graph.nodes.map((node) => [node.name, node]));

    const subtree = collectSubtreeIndices(graph, byName.get('Fixtures').index);
    const names = subtree.map((index) =>
        graph.nodes.find((node) => node.index === index).name);
    assert.deepEqual(names, ['Fixtures', 'Shade', 'Base', 'Bulb']);

    assert.deepEqual(collectSubtreeIndices(graph, byName.get('Base').index),
        [byName.get('Base').index]);

    disposeModelAsset(model);
});

test('describeModelGraph refuses a non-model root', () => {
    assert.throws(() => describeModelGraph(null), TypeError);
    assert.throws(() => describeModelGraph({ name: 'not an Object3D' }), TypeError);
});

test('cloneModelAssetNode extracts one node and keeps geometry shared', () => {
    const model = buildSceneModel();
    stampModelNodeIndices(model);
    const shadeIndex = model.getObjectByName('Shade').userData[MODEL_NODE_INDEX_KEY];

    const clone = cloneModelAssetNode(model, shadeIndex);
    assert.equal(clone.name, 'Shade');
    assert.equal(clone.children.length, 0, 'only the addressed node is cloned');
    assert.equal(clone.geometry, model.getObjectByName('Shade').geometry,
        'geometry stays shared with the template');
    assert.notEqual(clone.material, model.getObjectByName('Shade').material,
        'materials are private to the clone, matching whole-model leases');

    // The empty holding both meshes brings its children with it.
    const fixtures = model.getObjectByName('Fixtures');
    const subtree = cloneModelAssetNode(model, fixtures.userData[MODEL_NODE_INDEX_KEY]);
    const names = [];
    subtree.traverse((node) => names.push(node.name));
    assert.deepEqual(names, ['Fixtures', 'Shade', 'Base', 'Bulb']);

    assert.throws(() => cloneModelAssetNode(model, 9999), /has no node/);

    disposeModelAsset(model);
});

test('cloneModelAssetNode refuses to separate a mesh from its skeleton', () => {
    const model = buildSkinnedModel();
    stampModelNodeIndices(model);
    const body = model.getObjectByName('Body');

    assert.throws(
        () => cloneModelAssetNode(model, body.userData[MODEL_NODE_INDEX_KEY]),
        /skeleton extends outside it/,
        'splitting a skinned mesh off its bones must fail loudly, not render broken'
    );

    // The atomic root the graph reports is extractable.
    const armature = model.getObjectByName('Armature');
    const clone = cloneModelAssetNode(model, armature.userData[MODEL_NODE_INDEX_KEY]);
    assert.equal(clone.name, 'Armature');
    assert.ok(clone.getObjectByName('Body')?.isSkinnedMesh);

    disposeModelAsset(model);
});

test('describeModelAsset returns a graph without holding a lease open', async () => {
    const manager = makeAssetManager();
    try {
        const graph = await manager.describeModelAsset('obj-hash', objBlob(), { name: 'lamp.obj' });
        assert.equal(graph.version, MODEL_GRAPH_VERSION);
        assert.equal(graph.meshCount, 2);
        assert.deepEqual(graph.nodes.map((node) => node.name).sort(), ['', 'Base', 'Shade']);
        assert.equal(manager.modelAssets.size, 0,
            'describing a model must not strand a reference on the parsed template');
    } finally {
        manager.destroy();
    }
});

test('node leases from one asset share a single parsed template', async () => {
    const manager = makeAssetManager();
    try {
        const graph = await manager.describeModelAsset('obj-hash', objBlob(), { name: 'lamp.obj' });
        const shade = graph.nodes.find((node) => node.name === 'Shade');
        const base = graph.nodes.find((node) => node.name === 'Base');

        const first = await manager.acquireModelAssetNode(
            'obj-hash', objBlob(), { name: 'lamp.obj' }, { nodeIndex: shade.index });
        const second = await manager.acquireModelAssetNode(
            'obj-hash', objBlob(), { name: 'lamp.obj' }, { nodeIndex: base.index });

        assert.equal(first.model.name, 'Shade');
        assert.equal(second.model.name, 'Base');
        assert.equal(manager.modelAssets.size, 1, 'one template backs both nodes');
        assert.equal(manager.modelAssets.get('obj-hash').refs, 2);

        first.release();
        assert.equal(manager.modelAssets.size, 1, 'the template outlives the first release');
        second.release();
        assert.equal(manager.modelAssets.size, 0, 'the last release retires the template');

        // Releasing twice must stay harmless.
        first.release();
        second.release();
        assert.equal(manager.modelAssets.size, 0);
    } finally {
        manager.destroy();
    }
});

test('acquireModelAssetNode rejects a missing or malformed node index', async () => {
    const manager = makeAssetManager();
    try {
        await assert.rejects(
            () => manager.acquireModelAssetNode('obj-hash', objBlob(), {}, {}),
            TypeError);
        await assert.rejects(
            () => manager.acquireModelAssetNode('obj-hash', objBlob(), {}, { nodeIndex: -1 }),
            TypeError);
        await assert.rejects(
            () => manager.acquireModelAssetNode('obj-hash', objBlob(), {}, { nodeIndex: 500 }),
            /has no node/);
        assert.equal(manager.modelAssets.size, 0,
            'a failed acquire releases the reservation it took');
    } finally {
        manager.destroy();
    }
});

test('a node graph larger than the cap is truncated rather than unbounded', () => {
    const model = new THREE.Group();
    model.name = 'Wide';
    for (let index = 0; index < 12; index += 1) {
        const child = new THREE.Object3D();
        child.name = `Child${index}`;
        model.add(child);
    }
    stampModelNodeIndices(model);

    const graph = describeModelGraph(model, { maxNodes: 5 });
    assert.equal(graph.truncated, true);
    assert.equal(graph.nodeCount, 5);
});
