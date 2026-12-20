// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';

import {
    describeSourceModelType,
    is3DModelType,
    isSourceModelType
} from '../src/modules/core/files/FileTypeSupport.js';
import { parseModelAsset, resolveModelAssetFormat } from '../src/modules/core/assets/ModelAssetLoader.js';
import { ComponentEditor } from '../src/modules/core/ui/ComponentEditor.js';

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

test('VRM resolves by extension without colliding with VRML or VRM Animation MIME types', () => {
    const avatar = new Blob(['synthetic fixture lives in model-pipeline.test.mjs'], {
        type: 'model/gltf-binary'
    });
    assert.equal(resolveModelAssetFormat(avatar, { name: 'avatar.vrm' }), 'vrm');
    assert.equal(resolveModelAssetFormat(new Blob(['x'], { type: 'model/vrm' })), 'vrm');
    assert.equal(is3DModelType('model/gltf-binary', 'avatar.vrm'), true);

    assert.equal(resolveModelAssetFormat(new Blob(['x'], { type: 'model/vrml' })), null);
    assert.equal(resolveModelAssetFormat(new Blob(['x'], { type: 'model/vrma' })), null);
    assert.equal(resolveModelAssetFormat(new Blob(['x']), { name: 'motion.vrma' }), null);
    assert.equal(resolveModelAssetFormat(
        new Blob(['x'], { type: 'model/gltf-binary' }),
        { name: 'motion.vrma' }
    ), null, 'the VRMA filename wins over its GLB container MIME type');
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

/**
 * Drive the asset-slot drop directly. This is the surface that matters now:
 * nothing is said when a project file is added to a space, so the moment
 * someone tries to use one as a model is the only place the guidance appears.
 */
function dropOnAssetSlot(file, assetKind = 'model') {
    const notifications = [];
    const editor = Object.create(ComponentEditor.prototype);
    editor.grid = {
        modules: {
            get: (id) => (id === 'core.ui'
                ? { api: { showNotification: (message) => notifications.push(message) } }
                : null)
        }
    };
    editor._setProperty = () => notifications.push('ACCEPTED');
    const dataTransfer = {
        getData: (mime) => (mime === 'application/x-grid-local-file'
            ? JSON.stringify({ file })
            : '')
    };
    return editor._dropAsset({}, 'asset', { assetKind }, dataTransfer)
        .then(() => notifications);
}

test('dropping a project file on a model slot says what to export', async () => {
    const [message] = await dropOnAssetSlot({
        hash: 'a'.repeat(64), name: 'lamp.blend', mimeType: 'application/octet-stream'
    });
    assert.match(message, /lamp\.blend is a Blender project file/);
    assert.match(message, /File → Export → glTF 2\.0/);
});

test('an unrelated wrong drop keeps the plain message', async () => {
    const [message] = await dropOnAssetSlot({
        hash: 'b'.repeat(64), name: 'notes.txt', mimeType: 'text/plain'
    });
    assert.equal(message, 'Drop a compatible model asset here.');
});

test('a real model is accepted, not explained at', async () => {
    const [result] = await dropOnAssetSlot({
        hash: 'c'.repeat(64), name: 'lamp.glb', mimeType: 'model/gltf-binary'
    });
    assert.equal(result, 'ACCEPTED');
});

test('the case of the extension does not matter', () => {
    assert.equal(isSourceModelType('', 'LAMP.BLEND'), true);
    assert.equal(describeSourceModelType('', 'Scene.Blend').app, 'Blender');
});

test('a query string or fragment on the name does not hide the extension', () => {
    assert.equal(isSourceModelType('', 'lamp.blend?v=2'), true);
    assert.equal(describeSourceModelType('', 'lamp.blend#latest').app, 'Blender');
});
