// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { describeModelGraph } from '../src/modules/core/assets/ModelGraph.js';
import {
    MODEL_UNPACK_MAX_OBJECTS,
    MODEL_UNPACK_NODE_TYPE,
    planModelUnpack
} from '../src/modules/core/assets/ModelUnpackPlan.js';
import { disposeModelAsset } from '../src/modules/core/assets/ModelAssetLoader.js';

const ASSET = {
    hash: 'c'.repeat(64), name: 'lamp.glb', mimeType: 'model/gltf-binary', size: 512
};

function boxMesh(name) {
    const mesh = new THREE.Mesh(
        new THREE.BoxGeometry(1, 1, 1),
        new THREE.MeshStandardMaterial({ name: `${name}-material` })
    );
    mesh.name = name;
    return mesh;
}

function lampModel() {
    const root = new THREE.Group();
    root.name = 'Lamp';

    const fixtures = new THREE.Object3D();
    fixtures.name = 'Fixtures';
    fixtures.position.set(0, 2, 0);
    root.add(fixtures);

    const shade = boxMesh('Shade');
    shade.position.set(0, 1, 0);
    fixtures.add(shade);

    const bulb = new THREE.PointLight(0xffdd88, 8, 5, 2);
    bulb.name = 'Bulb';
    fixtures.add(bulb);

    const base = boxMesh('Base');
    root.add(base);

    return root;
}

function planFor(model, options = {}) {
    const graph = describeModelGraph(model, options.graph || {});
    return { graph, plan: planModelUnpack(graph, { asset: ASSET, rootName: 'Lamp', ...options }) };
}

function nodeByName(plan, name) {
    return plan.definition.nodes.find((node) => node.data.name === name);
}

function componentOf(node, type) {
    return node?.data?.components?.find((component) => component.type === type) || null;
}

test('every promoted node becomes one prefab object, parent-first', () => {
    const model = lampModel();
    const { plan } = planFor(model);

    assert.equal(plan.blocked, null);
    assert.equal(plan.objectCount, 5, 'root, Fixtures, Shade, Bulb, Base');
    assert.equal(plan.definition.version, 2);
    assert.equal(plan.definition.rootNodeId, 'node-1');
    assert.ok(plan.definition.nodes.every((node) => node.type === MODEL_UNPACK_NODE_TYPE));

    // Strictly parent-first: normalizePrefabDefinition drops the whole
    // definition otherwise.
    const seen = new Set();
    for (const node of plan.definition.nodes) {
        if (node.parentNodeId !== null) {
            assert.ok(seen.has(node.parentNodeId),
                `${node.id} appears before its parent ${node.parentNodeId}`);
        }
        seen.add(node.id);
    }

    // Exactly one root, and it is the declared one.
    const roots = plan.definition.nodes.filter((node) => node.parentNodeId === null);
    assert.equal(roots.length, 1);
    assert.equal(roots[0].id, plan.definition.rootNodeId);

    disposeModelAsset(model);
});

test('every non-root node carries a parent-attachment component', () => {
    const model = lampModel();
    const { plan } = planFor(model);

    for (const node of plan.definition.nodes) {
        const attachment = componentOf(node, 'parent-attachment');
        if (node.parentNodeId === null) {
            assert.equal(attachment, null, 'the root must not carry an attachment');
        } else {
            // Placement throws on a non-root node without one.
            assert.ok(attachment, `${node.data.name} needs a parent-attachment`);
        }
    }

    // The attachment repeats the node's local transform in Grid's own units.
    const fixtures = nodeByName(plan, 'Fixtures');
    const attachment = componentOf(fixtures, 'parent-attachment');
    assert.equal(attachment.properties.localY, 2);
    assert.equal(attachment.properties.localScaleX, 1);

    disposeModelAsset(model);
});

test('the root sits at the origin and keeps no exact matrix', () => {
    const model = lampModel();
    const { plan } = planFor(model);
    const root = plan.definition.nodes[0];

    assert.deepEqual(root.transform.position, { x: 0, y: 0, z: 0 });
    assert.equal(root.transform.matrix, undefined);

    // A child keeps its exact matrix so shear and non-uniform scale survive.
    const fixtures = nodeByName(plan, 'Fixtures');
    assert.equal(fixtures.transform.matrix.length, 16);
    assert.equal(fixtures.transform.position.y, 2);

    disposeModelAsset(model);
});

test('mesh nodes get a model-node component addressing the one shared asset', () => {
    const model = lampModel();
    const { plan } = planFor(model);

    const shade = componentOf(nodeByName(plan, 'Shade'), 'model-node');
    assert.ok(shade);
    assert.equal(shade.properties.nodePath, 'Fixtures[0]/Shade[0]');
    assert.equal(shade.properties.nodeName, 'Shade');
    assert.equal(shade.properties.includeDescendants, false);

    // One blob, N references — never a copy of the file per node.
    const assets = plan.definition.nodes
        .flatMap((node) => node.data.components)
        .filter((component) => component.type === 'model-node')
        .map((component) => component.properties.asset.hash);
    assert.equal(assets.length, 2, 'Shade and Base');
    assert.ok(assets.every((hash) => hash === ASSET.hash));

    // An empty is a transform-only object with no visual component at all.
    const fixtures = nodeByName(plan, 'Fixtures');
    assert.equal(componentOf(fixtures, 'model-node'), null);

    disposeModelAsset(model);
});

test('a light node becomes a light component pointing down its own -Z', () => {
    const model = lampModel();
    const { plan } = planFor(model);

    const light = componentOf(nodeByName(plan, 'Bulb'), 'light');
    assert.ok(light);
    assert.equal(light.properties.lightType, 'point');
    assert.equal(light.properties.color, '#ffdd88');
    assert.equal(light.properties.intensity, 8);
    assert.equal(light.properties.distance, 5);
    // glTF aims a light down its node's -Z, which is how GLTFLoader builds it.
    assert.deepEqual(
        [light.properties.directionX, light.properties.directionY, light.properties.directionZ],
        [0, 0, -1]);

    assert.equal(componentOf(nodeByName(plan, 'Bulb'), 'model-node'), null,
        'a light carries no geometry');

    disposeModelAsset(model);
});

test('a light brighter than Grid allows is clamped and reported, not silently wrong', () => {
    const model = new THREE.Group();
    model.name = 'Sun';
    const light = new THREE.DirectionalLight(0xffffff, 5000);
    light.name = 'Key';
    model.add(light);

    const { plan } = planFor(model);
    const component = componentOf(nodeByName(plan, 'Key'), 'light');
    assert.equal(component.properties.intensity, 100);
    assert.ok(plan.warnings.some((warning) => /intensity 5000/.test(warning)));
    assert.ok(plan.warnings.some((warning) => /clamped/.test(warning)));

    disposeModelAsset(model);
});

test('a camera node becomes a camera component', () => {
    const model = new THREE.Group();
    model.name = 'Set';
    const camera = new THREE.PerspectiveCamera(39.6, 1.777, 0.2, 250);
    camera.name = 'Shot';
    model.add(camera);

    const { plan } = planFor(model);
    const component = componentOf(nodeByName(plan, 'Shot'), 'camera');
    assert.equal(component.properties.projection, 'perspective');
    assert.equal(component.properties.fieldOfView, 39.6);
    assert.equal(component.properties.near, 0.2);
    assert.equal(component.properties.far, 250);

    disposeModelAsset(model);
});

test('an orthographic camera keeps its height and says what it lost', () => {
    const model = new THREE.Group();
    model.name = 'Set';
    const camera = new THREE.OrthographicCamera(-4, 4, 3, -3, 0.1, 100);
    camera.name = 'Ortho';
    model.add(camera);

    const { plan } = planFor(model);
    const component = componentOf(nodeByName(plan, 'Ortho'), 'camera');
    assert.equal(component.properties.projection, 'orthographic');
    assert.equal(component.properties.orthographicSize, 6);
    assert.ok(plan.warnings.some((warning) => /asymmetric frustum/.test(warning)));

    disposeModelAsset(model);
});

test('an island becomes one object that keeps its whole subtree', () => {
    const model = lampModel();
    // Animating both fixtures binds them into one island.
    const clip = new THREE.AnimationClip('Sway', 1, [
        new THREE.VectorKeyframeTrack('Shade.position', [0, 1], [0, 0, 0, 0, 1, 0]),
        new THREE.VectorKeyframeTrack('Bulb.position', [0, 1], [0, 0, 0, 0, 1, 0])
    ]);
    const { graph, plan } = planFor(model, { graph: { clips: [clip] } });

    assert.deepEqual(graph.islandRoots, ['Fixtures[0]']);
    assert.equal(plan.objectCount, 3, 'root, the Fixtures island, and Base');
    assert.equal(nodeByName(plan, 'Shade'), undefined, 'an island member is not promoted');

    const island = componentOf(nodeByName(plan, 'Fixtures'), 'model-node');
    assert.ok(island, 'the island root carries the geometry for everything under it');
    assert.equal(island.properties.includeDescendants, true);
    assert.equal(island.properties.nodePath, 'Fixtures[0]');

    assert.ok(plan.warnings.some((warning) => /stays whole/.test(warning)));

    disposeModelAsset(model);
});

test('a depth limit keeps the remainder inside the deepest promoted object', () => {
    const model = lampModel();
    const { plan } = planFor(model, { maxDepth: 1 });

    assert.equal(plan.objectCount, 3, 'root, Fixtures, Base');
    assert.equal(nodeByName(plan, 'Shade'), undefined);

    // Fixtures still has to show what is under it.
    const fixtures = componentOf(nodeByName(plan, 'Fixtures'), 'model-node');
    assert.ok(fixtures);
    assert.equal(fixtures.properties.includeDescendants, true);

    // Base has nothing under it, so it stays a single-node clone.
    const base = componentOf(nodeByName(plan, 'Base'), 'model-node');
    assert.equal(base.properties.includeDescendants, false);

    disposeModelAsset(model);
});

test('a model over the object limit is refused with a count, not a partial graph', () => {
    const model = new THREE.Group();
    model.name = 'Crowd';
    for (let index = 0; index < MODEL_UNPACK_MAX_OBJECTS; index += 1) {
        const part = new THREE.Group();
        part.name = `Part${index}`;
        model.add(part);
    }

    const { plan } = planFor(model);
    assert.equal(plan.definition, null);
    assert.equal(plan.objectCount, MODEL_UNPACK_MAX_OBJECTS + 1);
    assert.match(plan.blocked, new RegExp(`${MODEL_UNPACK_MAX_OBJECTS + 1} objects`));
    assert.match(plan.blocked, new RegExp(String(MODEL_UNPACK_MAX_OBJECTS)));

    model.remove(model.children.at(-1));
    const accepted = planFor(model).plan;
    assert.equal(accepted.blocked, null);
    assert.equal(accepted.definition.nodes.length, MODEL_UNPACK_MAX_OBJECTS);

    // The same model unpacks one level at a time.
    const shallow = planModelUnpack(describeModelGraph(model), {
        asset: ASSET, rootName: 'Crowd', maxDepth: 0
    });
    assert.equal(shallow.blocked, null);
    assert.equal(shallow.objectCount, 1);

    disposeModelAsset(model);
});

test('unresolved clip tracks and unexportable materials are reported up front', () => {
    const model = lampModel();
    model.getObjectByName('Shade').material = new THREE.ShaderMaterial({ name: 'Custom' });
    const clip = new THREE.AnimationClip('Ghost', 1, [
        new THREE.VectorKeyframeTrack('Missing.position', [0, 1], [0, 0, 0, 0, 1, 0])
    ]);

    const { plan } = planFor(model, { graph: { clips: [clip] } });
    assert.ok(plan.warnings.some((warning) => /track\(s\) that name no node/.test(warning)));
    assert.ok(plan.warnings.some((warning) => /cannot be written back to glTF/.test(warning)));

    disposeModelAsset(model);
});

test('the plan is serializable and refuses malformed input', () => {
    const model = lampModel();
    const { plan } = planFor(model);
    assert.deepEqual(JSON.parse(JSON.stringify(plan.definition)), plan.definition);

    assert.throws(() => planModelUnpack(null, { asset: ASSET }), TypeError);
    assert.throws(() => planModelUnpack({ nodes: [] }, { asset: ASSET }), TypeError);
    assert.throws(() => planModelUnpack(describeModelGraph(model), {}), TypeError);

    disposeModelAsset(model);
});
