// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { AssetManager } from '../src/modules/core/assets/AssetManager.js';
import {
    MODEL_GRAPH_VERSION,
    collectSubtreePaths,
    describeModelGraph,
    modelNodePath,
    resolveModelNodePath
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

function graphIndex(graph) {
    return new Map(graph.nodes.map((node) => [node.name, node]));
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

test('node paths address a node by name and sibling index, from the model root', () => {
    const model = buildSceneModel();
    const shade = model.getObjectByName('Shade');

    assert.equal(modelNodePath(model, model), '', 'the root addresses as the empty path');
    assert.equal(modelNodePath(model.getObjectByName('Fixtures'), model), 'Fixtures[0]');
    assert.equal(modelNodePath(shade, model), 'Fixtures[0]/Shade[0]');
    assert.equal(modelNodePath(model.getObjectByName('Camera'), model), 'Camera[1]');

    assert.equal(resolveModelNodePath(model, 'Fixtures[0]/Shade[0]'), shade);
    assert.equal(resolveModelNodePath(model, ''), model);

    // A path that no longer matches must fail rather than resolve to a
    // neighbour, so a replaced asset surfaces instead of showing wrong geometry.
    assert.equal(resolveModelNodePath(model, 'Fixtures[0]/Handle[0]'), null);
    assert.equal(resolveModelNodePath(model, 'Fixtures[0]/Shade[9]'), null);
    assert.equal(resolveModelNodePath(model, 'nonsense'), null);

    disposeModelAsset(model);
});

test('a node path resolves the same way on a clone as on the template', () => {
    const model = buildSceneModel();
    const path = modelNodePath(model.getObjectByName('Shade'), model);

    const clone = cloneModelAsset(model);
    const resolved = resolveModelNodePath(clone, path);
    assert.equal(resolved?.name, 'Shade');
    assert.notEqual(resolved, model.getObjectByName('Shade'), 'the clone is a distinct object');

    disposeModelAsset(clone);
    disposeModelAsset(model);
});

test('a name containing a slash cannot forge a path segment', () => {
    const model = new THREE.Group();
    model.name = 'Root';
    const sneaky = boxMesh('a/b');
    model.add(sneaky);

    assert.equal(modelNodePath(sneaky, model), 'a_b[0]');
    assert.equal(resolveModelNodePath(model, 'a_b[0]'), sneaky);

    disposeModelAsset(model);
});

test('describeModelGraph reports hierarchy, meshes, lights, and cameras', () => {
    const model = buildSceneModel();
    const graph = describeModelGraph(model);

    assert.equal(graph.version, MODEL_GRAPH_VERSION);
    assert.equal(graph.truncated, false);
    // Six nodes, not seven: a SpotLight's `target` is a separate Object3D that
    // is not a child of the light, so it is not part of the source hierarchy.
    assert.equal(graph.nodeCount, 6);
    assert.equal(graph.meshCount, 2);
    assert.equal(graph.triangleCount, 24, 'two boxes are twelve triangles each');

    const byName = graphIndex(graph);
    assert.equal(byName.get('Scene').parent, null);
    assert.equal(byName.get('Scene').path, '');
    assert.equal(byName.get('Fixtures').parent, '');
    assert.equal(byName.get('Shade').parent, 'Fixtures[0]');
    assert.equal(byName.get('Fixtures').kind, 'empty');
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

test('an ordinary model has no cohesion islands, so every node is promotable', () => {
    const model = buildSceneModel();
    const graph = describeModelGraph(model);
    assert.deepEqual(graph.islandRoots, []);
    assert.ok(graph.nodes.every((node) => node.island === null));
    disposeModelAsset(model);
});

test('clip targets are resolved by node name and bind their nodes into one island', () => {
    const model = buildSceneModel();
    const clip = new THREE.AnimationClip('Spin', 2, [
        new THREE.VectorKeyframeTrack('Shade.position', [0, 1], [0, 0, 0, 0, 1, 0]),
        new THREE.VectorKeyframeTrack('Base.position', [0, 1], [0, 0, 0, 0, 1, 0]),
        new THREE.VectorKeyframeTrack('Ghost.position', [0, 1], [0, 0, 0, 0, 1, 0])
    ]);
    const graph = describeModelGraph(model, { clips: [clip] });

    assert.equal(graph.clips.length, 1);
    assert.equal(graph.clips[0].name, 'Spin');
    assert.equal(graph.clips[0].trackCount, 3);
    assert.equal(graph.clips[0].unresolvedTracks, 1, 'a track naming no node is reported, not dropped');
    assert.deepEqual(graph.clips[0].targets, ['Fixtures[0]/Base[1]', 'Fixtures[0]/Shade[0]']);

    const byName = graphIndex(graph);
    assert.equal(byName.get('Shade').animated, true);
    assert.equal(byName.get('Camera').animated, false);

    // Clip tracks bind by node name within one mixer root, so both targets and
    // everything between them stay in one object.
    assert.deepEqual(graph.islandRoots, ['Fixtures[0]']);
    assert.equal(byName.get('Fixtures').islandRoot, true);
    assert.equal(byName.get('Shade').island, 'Fixtures[0]');
    assert.equal(byName.get('Bulb').island, 'Fixtures[0]', 'a sibling inside the island joins it');
    assert.equal(byName.get('Camera').island, null, 'an unrelated node stays promotable');

    disposeModelAsset(model);
});

test('a skinned mesh makes its whole skeleton subtree one island, and nothing else', () => {
    const model = buildSkinnedModel();
    const graph = describeModelGraph(model);
    const byName = graphIndex(graph);

    // Mesh and bones share the Armature as their lowest common ancestor.
    assert.deepEqual(graph.islandRoots, ['Armature[0]']);
    assert.equal(byName.get('Armature').islandRoot, true);
    assert.equal(byName.get('Body').island, 'Armature[0]');
    assert.equal(byName.get('Hips').island, 'Armature[0]');
    assert.equal(byName.get('Spine').island, 'Armature[0]');
    assert.equal(byName.get('Body').kind, 'skinned-mesh');
    assert.equal(byName.get('Body').skin.boneCount, 2);

    // An unrelated prop stays independently promotable.
    assert.equal(byName.get('Prop').island, null);
    assert.equal(byName.get('Rig').island, null);

    disposeModelAsset(model);
});

test('a mirrored node is kept inside its parent instead of becoming its own object', () => {
    const model = new THREE.Group();
    model.name = 'Root';
    const arm = new THREE.Group();
    arm.name = 'Arm';
    model.add(arm);
    const mirrored = boxMesh('MirroredHand');
    mirrored.scale.set(-1, 1, 1);
    arm.add(mirrored);

    const graph = describeModelGraph(model);
    const byName = graphIndex(graph);
    assert.equal(byName.get('MirroredHand').transform.mirrored, true);
    assert.equal(byName.get('Root').transform.mirrored, false);

    // Grid's attachment properties reject negative scale, so the mirror stays
    // baked inside a retained subtree rather than becoming an object that
    // cannot represent its own transform.
    assert.deepEqual(graph.islandRoots, ['Arm[0]']);
    assert.equal(byName.get('MirroredHand').island, 'Arm[0]');

    disposeModelAsset(model);
});

test('nested islands collapse into the outermost one', () => {
    const model = buildSkinnedModel();
    // Animate a bone: its island anchors inside the skeleton island, which
    // already keeps everything whole.
    const clip = new THREE.AnimationClip('Wave', 1, [
        new THREE.VectorKeyframeTrack('Spine.position', [0, 1], [0, 0, 0, 0, 1, 0])
    ]);
    const graph = describeModelGraph(model, { clips: [clip] });
    assert.deepEqual(graph.islandRoots, ['Armature[0]'],
        'a redundant inner island must not be reported separately');
    disposeModelAsset(model);
});

test('glTF extras are reported without Grid stamps', () => {
    const model = new THREE.Group();
    model.name = 'Root';
    const mesh = boxMesh('Panel');
    mesh.userData = { collision: 'box', entityId: 'should-not-leak' };
    model.add(mesh);

    const graph = describeModelGraph(model);
    const panel = graph.nodes.find((node) => node.name === 'Panel');
    assert.deepEqual(panel.extras, { collision: 'box' });
    assert.equal(graph.nodes.find((node) => node.name === 'Root').extras, undefined);

    disposeModelAsset(model);
});

test('collectSubtreePaths returns a node and every descendant', () => {
    const model = buildSceneModel();
    const graph = describeModelGraph(model);

    const subtree = collectSubtreePaths(graph, 'Fixtures[0]');
    const names = subtree.map((path) => graph.nodes.find((node) => node.path === path).name);
    assert.deepEqual(names, ['Fixtures', 'Shade', 'Base', 'Bulb']);

    assert.deepEqual(collectSubtreePaths(graph, 'Fixtures[0]/Base[1]'), ['Fixtures[0]/Base[1]']);
    assert.equal(collectSubtreePaths(graph, '').length, graph.nodeCount);
    assert.deepEqual(collectSubtreePaths(graph, 'Missing[0]'), []);

    disposeModelAsset(model);
});

test('describeModelGraph refuses a non-model root', () => {
    assert.throws(() => describeModelGraph(null), TypeError);
    assert.throws(() => describeModelGraph({ name: 'not an Object3D' }), TypeError);
});

test('cloneModelAssetNode extracts one node and keeps geometry shared', () => {
    const model = buildSceneModel();
    const shade = model.getObjectByName('Shade');
    const clone = cloneModelAssetNode(model, modelNodePath(shade, model));

    assert.equal(clone.name, 'Shade');
    assert.equal(clone.children.length, 0, 'only the addressed node is cloned');
    assert.equal(clone.geometry, shade.geometry, 'geometry stays shared with the template');
    assert.notEqual(clone.material, shade.material,
        'materials are private to the clone, matching whole-model leases');

    // The empty holding both meshes brings its children with it.
    const subtree = cloneModelAssetNode(model, 'Fixtures[0]');
    const names = [];
    subtree.traverse((node) => names.push(node.name));
    assert.deepEqual(names, ['Fixtures', 'Shade', 'Base', 'Bulb']);

    assert.throws(() => cloneModelAssetNode(model, 'Missing[0]'), /has no node/);

    disposeModelAsset(model);
});

test('cloneModelAssetNode refuses to separate a mesh from its skeleton', () => {
    const model = buildSkinnedModel();
    const bodyPath = modelNodePath(model.getObjectByName('Body'), model);

    for (const includeDescendants of [true, false]) {
        assert.throws(
            () => cloneModelAssetNode(model, bodyPath, { includeDescendants }),
            /skeleton extends outside it/,
            `splitting a skinned mesh off its bones must fail loudly (includeDescendants=${includeDescendants})`
        );
    }

    // The island root the graph reports is extractable.
    const clone = cloneModelAssetNode(model, 'Armature[0]');
    assert.equal(clone.name, 'Armature');
    assert.ok(clone.getObjectByName('Body')?.isSkinnedMesh);

    disposeModelAsset(model);
});

test('a retained subtree carries the clips the animation component looks for', () => {
    const model = buildSkinnedModel();
    model.animations = [new THREE.AnimationClip('Wave', 1, [
        new THREE.VectorKeyframeTrack('Spine.position', [0, 1], [0, 0, 0, 0, 1, 0])
    ])];

    const island = cloneModelAssetNode(model, 'Armature[0]');
    assert.equal(island.animations?.length, 1,
        'Model Animation finds its mixer source by the nearest non-empty .animations');
    assert.equal(island.animations[0], model.animations[0],
        'clips are shared by identity, never deep-copied');

    // A single node cloned without descendants is not an animation root.
    const shallow = cloneModelAssetNode(model, 'Prop[1]', { includeDescendants: false });
    assert.equal(shallow.animations?.length ?? 0, 0);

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
            'obj-hash', objBlob(), { name: 'lamp.obj' }, { nodePath: shade.path });
        const second = await manager.acquireModelAssetNode(
            'obj-hash', objBlob(), { name: 'lamp.obj' }, { nodePath: base.path });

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

test('acquireModelAssetNode rejects a missing or unresolvable node path', async () => {
    const manager = makeAssetManager();
    try {
        await assert.rejects(
            () => manager.acquireModelAssetNode('obj-hash', objBlob(), {}, {}),
            TypeError);
        await assert.rejects(
            () => manager.acquireModelAssetNode('obj-hash', objBlob(), {}, { nodePath: 42 }),
            TypeError);
        await assert.rejects(
            () => manager.acquireModelAssetNode('obj-hash', objBlob(), {}, { nodePath: 'Nope[3]' }),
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

    const graph = describeModelGraph(model, { maxNodes: 5 });
    assert.equal(graph.truncated, true);
    assert.equal(graph.nodeCount, 5);
});
