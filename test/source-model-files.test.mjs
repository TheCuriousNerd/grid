import assert from 'node:assert/strict';
import test from 'node:test';

import {
    describeSourceModelType,
    is3DModelType,
    isSourceModelType
} from '../src/modules/core/files/FileTypeSupport.js';
import { parseModelAsset, resolveModelAssetFormat } from '../src/modules/core/assets/ModelAssetLoader.js';

test('a Blender project file is recognised, and is not a model Grid can open', () => {
    assert.equal(isSourceModelType('', 'lamp.blend'), true);
    assert.equal(isSourceModelType('', 'lamp.blend1'), true, 'Blender writes numbered backups');

    // The two categories must stay disjoint: a project file must never take the
    // model rendering path, or it would be parsed and fail deep in a loader.
    assert.equal(is3DModelType('', 'lamp.blend'), false);
    assert.equal(resolveModelAssetFormat(null, { name: 'lamp.blend' }), null);

    // And a real model must never be mistaken for a project file.
    assert.equal(isSourceModelType('model/gltf-binary', 'lamp.glb'), false);
    assert.equal(is3DModelType('model/gltf-binary', 'lamp.glb'), true);
});

test('the guidance names the application and the export to run', () => {
    const blender = describeSourceModelType('', 'lamp.blend');
    assert.equal(blender.app, 'Blender');
    assert.equal(blender.extension, 'blend');
    assert.match(blender.message, /lamp\.blend is a Blender project file/);
    assert.match(blender.message, /glTF 2\.0/);
    // GLB is preferred because Grid stores one content-addressed blob per
    // asset, so a .gltf would arrive without its .bin and textures.
    assert.match(blender.message, /\.glb/);

    assert.equal(describeSourceModelType('', 'rig.ma').app, 'Maya');
    assert.equal(describeSourceModelType('', 'set.max').app, '3ds Max');
    assert.equal(describeSourceModelType('', 'shot.c4d').app, 'Cinema 4D');
    assert.equal(describeSourceModelType('', 'house.skp').app, 'SketchUp');

    assert.equal(describeSourceModelType('', 'lamp.glb'), null);
    assert.equal(describeSourceModelType('', 'notes.txt'), null);
    assert.equal(describeSourceModelType('', ''), null);
});

test('parsing a project file explains what to export instead of failing generically', async () => {
    await assert.rejects(
        () => parseModelAsset(new Blob(['not a model']), { name: 'lamp.blend' }),
        (error) => {
            assert.match(error.message, /Blender project file/);
            assert.match(error.message, /File → Export → glTF 2\.0/);
            return true;
        }
    );

    // An extension nobody recognises still gets the plain message; the guidance
    // only appears where Grid can actually say something useful.
    await assert.rejects(
        () => parseModelAsset(new Blob(['x']), { name: 'thing.xyz' }),
        /Unsupported model format: thing\.xyz/
    );
});

test('the case of the extension does not matter', () => {
    assert.equal(isSourceModelType('', 'LAMP.BLEND'), true);
    assert.equal(describeSourceModelType('', 'Scene.Blend').app, 'Blender');
});

test('a query string or fragment on the name does not hide the extension', () => {
    assert.equal(isSourceModelType('', 'lamp.blend?v=2'), true);
    assert.equal(describeSourceModelType('', 'lamp.blend#latest').app, 'Blender');
});
