import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { describeModelGraph } from '../src/modules/core/assets/ModelGraph.js';
import {
    resolveUnpackRootTransform,
    unpackModelObject
} from '../src/modules/core/assets/ModelUnpack.js';
import { disposeModelAsset } from '../src/modules/core/assets/ModelAssetLoader.js';

const ASSET = {
    hash: 'd'.repeat(64), name: 'lamp.glb', mimeType: 'model/gltf-binary', size: 512
};

function twoPartModel() {
    const root = new THREE.Group();
    root.name = 'Lamp';
    for (const [name, y] of [['Shade', 1], ['Base', -1]]) {
        const mesh = new THREE.Mesh(
            new THREE.BoxGeometry(2, 2, 2),
            new THREE.MeshStandardMaterial({ name: `${name}-material` })
        );
        mesh.name = name;
        mesh.position.set(0, y, 0);
        root.add(mesh);
    }
    return root;
}

/**
 * A fake Grid wired just far enough to run the unpack chain: an entity
 * registry, a blob source, a model describer, the prefab record builder, and
 * the graph replacement.
 */
function makeGrid(model, { componentProperties = {} } = {}) {
    const graph = describeModelGraph(model);
    const object = {
        id: 'lamp-object',
        position: { x: 5, y: 0, z: -3 },
        data: {
            name: 'Desk Lamp',
            components: [{
                id: 'model-1',
                type: 'model',
                version: 3,
                enabled: true,
                properties: {
                    asset: ASSET,
                    scaleMode: 'fit',
                    fitSize: 1,
                    center: true,
                    modelUpAxis: 'auto',
                    ...componentProperties
                }
            }]
        }
    };

    const calls = { buildRecords: [], replace: [] };
    const modules = new Map([
        ['core.entities', { api: { get: (id) => (id === object.id ? object : null) } }],
        ['core.files', { api: { ensureBlob: async () => new Blob(['bytes']) } }],
        ['core.assets', { api: { describeModelAsset: async () => graph } }],
        ['core.inventory', {
            api: {
                async buildPrefabRecords(definition, position) {
                    calls.buildRecords.push({ definition, position });
                    return {
                        records: definition.nodes.map((node, index) => ({
                            type: node.type,
                            data: {
                                ...node.data,
                                id: `world-${index + 1}`,
                                position: { x: 0, y: 0, z: 0 }
                            }
                        }))
                    };
                }
            }
        }],
        ['core.ui', {
            api: {
                async replaceEntityWithGraph(sourceId, records, label) {
                    calls.replace.push({ sourceId, records, label });
                    return records.map((record) => ({ id: record.data.id }));
                }
            }
        }]
    ]);

    return { grid: { modules: { get: (id) => modules.get(id) || null } }, calls, graph, object };
}

test('the root transform reproduces the Model component fit and centring', () => {
    const model = twoPartModel();
    const graph = describeModelGraph(model);
    // The model spans 4 units tall (two 2-unit boxes at y = 1 and y = -1).
    assert.equal(graph.bounds.size.y, 4);
    assert.equal(graph.bounds.center.y, 0);

    const fit = resolveUnpackRootTransform(graph, {
        scaleMode: 'fit', fitSize: 1, center: true, modelUpAxis: 'auto'
    }, ASSET);
    // Fit normalizes the longest dimension to fitSize.
    assert.ok(Math.abs(fit.scale.y - 0.25) < 1e-9);

    const native = resolveUnpackRootTransform(graph, {
        scaleMode: 'native', scaleMultiplier: 0.01, center: true, modelUpAxis: 'auto'
    }, ASSET);
    assert.ok(Math.abs(native.scale.y - 0.01) < 1e-9);

    disposeModelAsset(model);
});

test('centring offsets the root, never the children', () => {
    const model = twoPartModel();
    // Shift the whole model off its own origin.
    model.children[0].position.set(0, 5, 0);
    model.children[1].position.set(0, 3, 0);
    const graph = describeModelGraph(model);
    assert.equal(graph.bounds.center.y, 4);

    const centered = resolveUnpackRootTransform(graph, {
        scaleMode: 'native', scaleMultiplier: 1, center: true, modelUpAxis: 'auto'
    }, ASSET);
    assert.ok(Math.abs(centered.position.y + 4) < 1e-9, 'the root moves to re-centre the model');

    const uncentered = resolveUnpackRootTransform(graph, {
        scaleMode: 'native', scaleMultiplier: 1, center: false, modelUpAxis: 'auto'
    }, ASSET);
    assert.equal(uncentered.position.y, 0);

    disposeModelAsset(model);
});

test('unpack builds records at the object position and swaps the object for them', async () => {
    const model = twoPartModel();
    const { grid, calls } = makeGrid(model);

    const result = await unpackModelObject(grid, 'lamp-object');

    assert.equal(calls.buildRecords.length, 1);
    assert.deepEqual(calls.buildRecords[0].position, { x: 5, y: 0, z: -3 },
        'the graph is placed where the object was');
    assert.equal(calls.buildRecords[0].definition.name, 'Desk Lamp',
        'the object name carries onto the unpacked root');

    assert.equal(calls.replace.length, 1);
    assert.equal(calls.replace[0].sourceId, 'lamp-object');
    assert.equal(calls.replace[0].label, 'unpack model');
    assert.equal(result.objectCount, 3, 'root plus two meshes');
    assert.equal(result.spawned.length, 3);

    disposeModelAsset(model);
});

test('the fit and centring the Model component applied lands on the unpacked root', async () => {
    const model = twoPartModel();
    const { grid, calls } = makeGrid(model);
    await unpackModelObject(grid, 'lamp-object');

    const root = calls.buildRecords[0].definition.nodes[0];
    assert.ok(Math.abs(root.transform.scale.y - 0.25) < 1e-9,
        'the display fit belongs on the root, not baked into every child');

    // Children keep their source units so a Blender round trip does not drift.
    const child = calls.buildRecords[0].definition.nodes[1];
    assert.equal(child.transform.scale.y, 1);

    disposeModelAsset(model);
});

test('unpack refuses an object with no model, and a model with no local bytes', async () => {
    const model = twoPartModel();
    const { grid } = makeGrid(model);

    grid.modules.get('core.entities').api.get = (id) => (id === 'lamp-object'
        ? { id, position: { x: 0, y: 0, z: 0 }, data: { components: [] } }
        : null);
    await assert.rejects(() => unpackModelObject(grid, 'lamp-object'), /no model to unpack/);

    const missing = makeGrid(model);
    missing.grid.modules.get('core.files').api.ensureBlob = async () => null;
    await assert.rejects(() => unpackModelObject(missing.grid, 'lamp-object'),
        /bytes are not available locally/);

    await assert.rejects(() => unpackModelObject(grid, 'no-such-object'),
        /no longer in this space/);

    disposeModelAsset(model);
});

test('a model over the object limit is refused before anything is built', async () => {
    const model = new THREE.Group();
    model.name = 'Crowd';
    for (let index = 0; index < 300; index += 1) {
        const mesh = new THREE.Mesh(
            new THREE.BoxGeometry(1, 1, 1),
            new THREE.MeshStandardMaterial()
        );
        mesh.name = `Part${index}`;
        model.add(mesh);
    }
    const { grid, calls } = makeGrid(model);

    await assert.rejects(() => unpackModelObject(grid, 'lamp-object'), /above the limit/);
    assert.equal(calls.buildRecords.length, 0, 'nothing is built when the plan is refused');
    assert.equal(calls.replace.length, 0, 'and the object is never removed');

    disposeModelAsset(model);
});

test('core.assets registers an owner-scoped unpack command and hands back its disposer', async () => {
    const assetsModule = (await import('../src/modules/core/assets/index.js')).default;
    const commands = new Map();
    const disposers = [];
    const logged = [];
    const grid = {
        moduleId: 'core.assets',
        modules: {
            get: (id) => (id === 'core.console' ? {
                api: {
                    registerCommand(name, callback, help, options) {
                        commands.set(name, { callback, help, options });
                        return () => commands.delete(name);
                    },
                    log: (message) => logged.push(message)
                }
            } : null),
            on() {}
        }
    };

    await assetsModule.onLoad.call(assetsModule, grid, { use: (d) => disposers.push(d) });
    try {
        const command = commands.get('unpack');
        assert.ok(command, 'the unpack command is registered');
        assert.equal(command.options.owner, 'core.assets',
            'an owner-scoped command is purged when its module unloads');
        assert.equal(disposers.length, 1, 'the disposer must reach ctx.use()');

        // With nothing selected and no argument, it explains itself instead of
        // throwing or acting on an arbitrary object.
        await command.callback([]);
        assert.ok(logged.some((message) => /Usage: unpack/.test(message)));

        disposers[0]();
        assert.equal(commands.has('unpack'), false, 'the disposer removes the command');
    } finally {
        assetsModule.onUnload.call(assetsModule);
    }
});

test('a disabled model component is not unpackable', async () => {
    const model = twoPartModel();
    const { grid, object } = makeGrid(model);
    object.data.components[0].enabled = false;

    await assert.rejects(() => unpackModelObject(grid, 'lamp-object'), /no model to unpack/);

    disposeModelAsset(model);
});
