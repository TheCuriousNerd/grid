import assert from 'node:assert/strict';
import test from 'node:test';

import {
    DEFAULT_SOURCE_MODEL_NOTICE,
    SOURCE_MODEL_NOTICE_SETTING,
    describeSourceModelType,
    is3DModelType,
    isSourceModelType,
    shouldNoticeSourceModelFiles
} from '../src/modules/core/files/FileTypeSupport.js';
import { FileManager } from '../src/modules/core/files/FileManager.js';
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

test('the notice is on unless it is explicitly turned off', () => {
    assert.equal(DEFAULT_SOURCE_MODEL_NOTICE, true);
    assert.equal(SOURCE_MODEL_NOTICE_SETTING, 'warnAboutSourceModelFiles');

    // An unwritten preference, a settings read that failed, and an explicit
    // true all mean "explain"; only an explicit false silences it.
    assert.equal(shouldNoticeSourceModelFiles({}), true);
    assert.equal(shouldNoticeSourceModelFiles(null), true);
    assert.equal(shouldNoticeSourceModelFiles({ [SOURCE_MODEL_NOTICE_SETTING]: undefined }), true);
    assert.equal(shouldNoticeSourceModelFiles({ [SOURCE_MODEL_NOTICE_SETTING]: true }), true);
    assert.equal(shouldNoticeSourceModelFiles({ [SOURCE_MODEL_NOTICE_SETTING]: false }), false);
});

function makeFileManagerHarness(settings, { failSettingsRead = false } = {}) {
    const notifications = [];
    const modules = {
        'core.ui': { api: { showNotification: (message) => notifications.push(message) } },
        // Spawning is not what these tests are about; stop as soon as the
        // notice decision has been made.
        'core.entities': { api: { spawn: async () => { throw new Error('stop'); } } },
        'core.users': { api: { getCurrentUser: () => ({ publicKey: 'pk' }) } },
        'core.storage': {
            api: {
                async getUserSettings() {
                    if (failSettingsRead) throw new Error('settings unavailable');
                    return settings;
                }
            }
        }
    };
    const manager = Object.create(FileManager.prototype);
    manager.grid = { modules: { get: (id) => modules[id] || null } };
    manager.files = new Map();
    manager._destroyed = false;
    manager._getCurrentSpaceKey = () => 'space';
    manager._getTransferSpaceBinding = () => null;
    manager._cleanupPendingFileSpawn = () => {};
    return {
        notifications,
        async drop(name, type = '') {
            await manager.spawnFileEntity(new File(['x'], name, { type }), { x: 0, y: 0, z: 0 })
                .catch(() => {});
            // The notice deliberately resolves alongside the spawn so reading
            // the preference cannot delay a drop.
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
    };
}

test('dropping a project file explains it once, and only that file', async () => {
    const harness = makeFileManagerHarness({});
    await harness.drop('lamp.blend');
    await harness.drop('lamp.glb', 'model/gltf-binary');
    await harness.drop('notes.txt', 'text/plain');

    assert.equal(harness.notifications.length, 1);
    assert.match(harness.notifications[0], /Blender project file/);
});

test('turning the notice off silences the drop message', async () => {
    const harness = makeFileManagerHarness({ [SOURCE_MODEL_NOTICE_SETTING]: false });
    await harness.drop('lamp.blend');
    assert.equal(harness.notifications.length, 0);
});

test('a settings read that fails still explains, because the default is to explain', async () => {
    const harness = makeFileManagerHarness(null, { failSettingsRead: true });
    await harness.drop('lamp.blend');
    assert.equal(harness.notifications.length, 1);
});

test('the case of the extension does not matter', () => {
    assert.equal(isSourceModelType('', 'LAMP.BLEND'), true);
    assert.equal(describeSourceModelType('', 'Scene.Blend').app, 'Blender');
});

test('a query string or fragment on the name does not hide the extension', () => {
    assert.equal(isSourceModelType('', 'lamp.blend?v=2'), true);
    assert.equal(describeSourceModelType('', 'lamp.blend#latest').app, 'Blender');
});
