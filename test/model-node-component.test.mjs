// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import {
    ModelNodeComponentRuntime,
    createModelNodeComponentDefinition
} from '../src/modules/core/components/builtins/ModelNodeComponent.js';
import { listModelAttachmentTargets, modelAttachmentSourceToken } from '../src/modules/core/assets/ModelAttachmentTargets.js';
import { modelNodePath } from '../src/modules/core/assets/ModelGraph.js';
import { cloneModelAssetNode } from '../src/modules/core/assets/ModelAssetLoader.js';

const ASSET = {
    hash: 'b'.repeat(64), name: 'lamp.glb', mimeType: 'model/gltf-binary', size: 256
};

/**
 * A two-part model whose second node sits away from the origin, so a test can
 * tell whether the component reset the node's own transform.
 */
function sourceModel() {
    const root = new THREE.Group();
    root.name = 'Lamp';
    const shade = new THREE.Mesh(
        new THREE.BoxGeometry(2, 2, 2),
        new THREE.MeshStandardMaterial({ name: 'Brass', opacity: 0.5, transparent: true })
    );
    shade.name = 'Shade';
    shade.position.set(3, 4, 5);
    shade.scale.set(2, 2, 2);
    root.add(shade);

    const base = new THREE.Mesh(
        new THREE.BoxGeometry(1, 1, 1),
        new THREE.MeshStandardMaterial({ name: 'Steel' })
    );
    base.name = 'Base';
    root.add(base);

    return root;
}

function makeHarness({ properties = {}, model = sourceModel() } = {}) {
    const defaults = createModelNodeComponentDefinition().defaultProperties;
    const shadePath = modelNodePath(model.getObjectByName('Shade'), model);
    let component = {
        id: 'model-node-1',
        type: 'model-node',
        version: 1,
        enabled: true,
        properties: { ...defaults, asset: ASSET, nodePath: shadePath, ...properties }
    };

    const leases = [];
    const acquireCalls = [];
    const statuses = [];
    const released = [];

    const modules = new Map([
        ['core.files', {
            api: {
                getModelPreviewLimitBytes: () => 1024,
                getAuthoritativeFileSize: async () => ASSET.size,
                getPreviewLimits: () => ({ modelMaxVertices: 100000 })
            }
        }],
        ['core.assets', {
            api: {
                async acquireModelAssetNode(hash, blob, meta, options) {
                    acquireCalls.push({ hash, options });
                    const node = cloneModelAssetNode(model, options.nodePath, {
                        includeDescendants: options.includeDescendants
                    });
                    const lease = { model: node, released: 0, release() { this.released++; } };
                    leases.push(lease);
                    return lease;
                }
            }
        }]
    ]);

    const object = {
        id: 'node-host',
        mesh: new THREE.Mesh(
            new THREE.BoxGeometry(),
            new THREE.MeshStandardMaterial({ name: 'HostBase' })
        ),
        nameTag: { refreshBounds() {} }
    };

    const context = {
        object,
        getComponent: () => component,
        setStatus(state, message = '') { statuses.push({ state, message }); },
        resolveAsset: async () => ({ blob: new Blob(['model']), referenceId: 'node-ref' }),
        releaseAsset(referenceId) { released.push(referenceId); },
        grid: { modules: { get: (id) => modules.get(id) || null } }
    };

    return {
        context,
        object,
        model,
        leases,
        acquireCalls,
        statuses,
        released,
        shadePath,
        get component() { return component; },
        setProperties(next) {
            const previous = component;
            component = { ...component, properties: { ...component.properties, ...next } };
            return previous;
        }
    };
}

test('the definition addresses one node of a shared asset', () => {
    const definition = createModelNodeComponentDefinition();
    assert.equal(definition.type, 'model-node');
    assert.equal(definition.version, 1);
    assert.equal(definition.allowMultiple, false);
    assert.equal(definition.runtimeScope, 'visible');
    assert.deepEqual(definition.targets, ['object']);
    assert.equal(definition.propertySchema.asset.assetKind, 'model');
    assert.equal(definition.propertySchema.nodePath.type, 'string');
    assert.equal(definition.defaultProperties.includeDescendants, true);
});

test('the runtime attaches only the addressed node, at the object origin', async () => {
    const harness = makeHarness();
    const runtime = new ModelNodeComponentRuntime(harness.context);
    await runtime.start();

    assert.equal(harness.acquireCalls.length, 1);
    assert.equal(harness.acquireCalls[0].hash, ASSET.hash);
    assert.equal(harness.acquireCalls[0].options.nodePath, harness.shadePath);

    const attached = harness.object.mesh.children.find((child) =>
        child.name === `grid-model-node:${harness.component.id}`);
    assert.ok(attached, 'the component attaches a group under the object mesh');

    const node = harness.leases[0].model;
    assert.equal(node.name, 'Shade');
    // The object's own transform carries where this node sits in the model, so
    // the clone must contribute geometry only.
    assert.deepEqual(node.position.toArray(), [0, 0, 0]);
    assert.deepEqual(node.scale.toArray(), [1, 1, 1]);
    assert.equal(node.quaternion.w, 1);

    await runtime.destroy();
});

test('imported meshes and the hit proxy resolve picking to the host object', async () => {
    const harness = makeHarness();
    const runtime = new ModelNodeComponentRuntime(harness.context);
    await runtime.start();

    const node = harness.leases[0].model;
    assert.equal(node.userData.entityId, 'node-host');
    assert.equal(node.userData.componentId, 'model-node-1');

    assert.ok(runtime.hitProxy, 'a bounds-sized hit proxy keeps the node selectable');
    assert.equal(runtime.hitProxy.userData.entityId, 'node-host');
    assert.equal(runtime.hitProxy.material.visible, false);

    await runtime.destroy();
});

test('the object base visual is hidden while a node is attached and restored after', async () => {
    const harness = makeHarness();
    const baseMaterial = harness.object.mesh.material;
    assert.equal(baseMaterial.visible, true);

    const runtime = new ModelNodeComponentRuntime(harness.context);
    await runtime.start();
    assert.equal(baseMaterial.visible, false, 'the primitive base visual is replaced');

    await runtime.destroy();
    assert.equal(baseMaterial.visible, true, 'teardown restores the authored visibility');
});

test('presentation overrides multiply authored material state and restore it exactly', async () => {
    const harness = makeHarness({ properties: { opacity: 0.5, doubleSided: true } });
    const runtime = new ModelNodeComponentRuntime(harness.context);
    await runtime.start();

    const material = harness.leases[0].model.material;
    // The source material authored opacity 0.5; the component multiplies it.
    assert.ok(Math.abs(material.opacity - 0.25) < 1e-9);
    assert.equal(material.side, THREE.DoubleSide);
    assert.equal(material.transparent, true);

    await runtime.destroy();
    assert.ok(Math.abs(material.opacity - 0.5) < 1e-9, 'authored opacity comes back');
    assert.equal(material.side, THREE.FrontSide);
});

test('a presentation-only change keeps the lease warm, a node change reacquires', async () => {
    const harness = makeHarness();
    const runtime = new ModelNodeComponentRuntime(harness.context);
    await runtime.start();
    const previous = harness.setProperties({ opacity: 0.4 });
    await runtime.update(harness.component, JSON.stringify(previous));

    assert.equal(harness.acquireCalls.length, 1, 'opacity must not reparse the asset');
    assert.equal(harness.leases[0].released, 0);

    const basePath = modelNodePath(harness.model.getObjectByName('Base'), harness.model);
    const beforeSwap = harness.setProperties({ nodePath: basePath });
    await runtime.update(harness.component, JSON.stringify(beforeSwap));

    assert.equal(harness.acquireCalls.length, 2, 'a different node reacquires');
    assert.equal(harness.leases[0].released, 1, 'the previous node lease is released');
    assert.equal(harness.leases[1].model.name, 'Base');

    await runtime.destroy();
    assert.equal(harness.leases[1].released, 1);
});

test('destroy releases the lease and the asset reference exactly once', async () => {
    const harness = makeHarness();
    const runtime = new ModelNodeComponentRuntime(harness.context);
    await runtime.start();

    await runtime.destroy();
    assert.equal(harness.leases[0].released, 1);
    assert.deepEqual(harness.released, ['node-ref']);

    await runtime.destroy();
    assert.equal(harness.leases[0].released, 1, 'a second destroy must not double-release');
    assert.deepEqual(harness.released, ['node-ref']);
});

test('a hidden node attaches nothing and leaves the base visual alone', async () => {
    const harness = makeHarness({ properties: { showNode: false } });
    const baseMaterial = harness.object.mesh.material;
    const runtime = new ModelNodeComponentRuntime(harness.context);
    await runtime.start();

    assert.equal(harness.acquireCalls.length, 0, 'a hidden node does not parse the asset');
    assert.equal(baseMaterial.visible, true);
    assert.equal(harness.statuses.at(-1).message, 'Model node is hidden');

    await runtime.destroy();
});

test('a node index that resolves to a different name reports the drift', async () => {
    const harness = makeHarness({ properties: { nodeName: 'Shade' } });
    const runtime = new ModelNodeComponentRuntime(harness.context);
    await runtime.start();
    assert.equal(harness.statuses.at(-1).message, '', 'a matching name is quiet');
    await runtime.destroy();

    const drifted = makeHarness({ properties: { nodeName: 'Handle' } });
    const driftedRuntime = new ModelNodeComponentRuntime(drifted.context);
    await driftedRuntime.start();
    assert.match(drifted.statuses.at(-1).message, /Expected 'Handle'.*'Shade'/);
    await driftedRuntime.destroy();
});

test('a malformed node path fails loudly instead of showing the wrong part', async () => {
    const harness = makeHarness({ properties: { nodePath: null } });
    const runtime = new ModelNodeComponentRuntime(harness.context);
    await assert.rejects(() => runtime.start(), /no valid node path/);
    assert.equal(harness.acquireCalls.length, 0);
    await runtime.destroy();
});

test('a node over the vertex budget is refused and rolled back', async () => {
    const harness = makeHarness();
    harness.context.grid.modules.get('core.files').api.getPreviewLimits = () => ({
        modelMaxVertices: 4
    });
    const runtime = new ModelNodeComponentRuntime(harness.context);
    await assert.rejects(() => runtime.start(), /vertices/);

    // start() threw after taking a lease and an asset reference; destroy must
    // still hand both back.
    await runtime.destroy();
    assert.equal(harness.leases[0].released, 1);
    assert.deepEqual(harness.released, ['node-ref']);
});

test('a source file larger than the preview budget is refused before parsing', async () => {
    const harness = makeHarness();
    harness.context.grid.modules.get('core.files').api.getAuthoritativeFileSize =
        async () => 10 * 1024 * 1024;
    const runtime = new ModelNodeComponentRuntime(harness.context);
    await assert.rejects(() => runtime.start(), /model preview limit/);
    assert.equal(harness.acquireCalls.length, 0);
    await runtime.destroy();
});


test('an unpacked node exposes its own bone targets and removes them on teardown', async () => {
    const model = sourceModel(), bone = new THREE.Bone(); bone.name = 'Accessory';
    model.getObjectByName('Shade').add(bone);
    const harness = makeHarness({ model });
    const runtime = new ModelNodeComponentRuntime(harness.context); await runtime.start();
    assert.deepEqual(listModelAttachmentTargets(harness.object).map(target => target.label), ['Accessory']);
    assert.equal(modelAttachmentSourceToken(harness.object).model, harness.leases[0].model);
    await runtime.destroy();
    assert.deepEqual(listModelAttachmentTargets(harness.object), []);
    assert.equal(harness.leases[0].released, 1);
});
