import assert from 'node:assert/strict';
import test from 'node:test';

import { StorageManager } from '../src/modules/core/storage/StorageManager.js';

function clone(value) {
    return JSON.parse(JSON.stringify(value));
}

function deferred() {
    let resolve;
    const promise = new Promise((settle) => {
        resolve = settle;
    });
    return { promise, resolve };
}

function createManager(initialSettings) {
    const previousWindow = globalThis.window;
    globalThis.window = { location: { search: '' } };
    const manager = new StorageManager('test-grid');
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;

    let disk = clone(initialSettings);
    manager.readFile = async (filename) => {
        assert.equal(filename, 'user_settings.json');
        return clone(disk);
    };
    manager.saveFile = async (filename, content) => {
        assert.equal(filename, 'user_settings.json');
        disk = clone(content);
        return { success: true };
    };

    return {
        manager,
        getDisk: () => clone(disk),
        setSaveFile: (saveFile) => {
            manager.saveFile = saveFile;
        }
    };
}

test('getUserSettings upgrades missing defaults without replacing saved or unknown values', async () => {
    const fixture = createManager({ cameraFov: 92, extensionPreference: 'kept' });
    const writes = [];
    fixture.setSaveFile(async (filename, content) => {
        assert.equal(filename, 'user_settings.json');
        writes.push(clone(content));
        return { success: true };
    });

    const settings = await fixture.manager.getUserSettings();

    assert.equal(settings.cameraFov, 92);
    assert.equal(settings.cameraMode, 'first');
    assert.deepEqual(settings.thirdPersonPositionOffset, { x: 0, y: 0, z: 4 });
    assert.deepEqual(settings.thirdPersonRotationOffset, { x: 0, y: 0, z: 0 });
    assert.equal(settings.walkMode, false);
    assert.equal(settings.spawnImagesAndPdfsFlat, false);
    assert.equal(settings.confirmSingleObjectDelete, false);
    assert.equal(settings.confirmGroupObjectDelete, true);
    assert.equal(settings.allowAuthoredCameras, false);
    assert.equal(settings.allowCustomShaders, false);
    assert.equal(settings.selectionDragColor, '#44aaff');
    assert.equal(settings.selectionHighlightColor, '#44aaff');
    assert.equal(settings.extensionPreference, 'kept');
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0], settings);
});

test('concurrent distinct user-setting writes preserve both keys', async () => {
    const fixture = createManager({
        ...StorageManager.USER_SETTINGS_DEFAULTS,
        extensionPreference: 'kept'
    });
    const firstSaveStarted = deferred();
    const releaseFirstSave = deferred();
    const writes = [];
    let readCount = 0;
    let disk = fixture.getDisk();

    fixture.manager.readFile = async () => {
        readCount += 1;
        return clone(disk);
    };
    fixture.setSaveFile(async (_filename, content) => {
        const call = writes.length;
        writes.push(clone(content));
        if (call === 0) {
            firstSaveStarted.resolve();
            await releaseFirstSave.promise;
        }
        disk = clone(content);
        return { success: true };
    });

    const cameraWrite = fixture.manager.setUserSetting('cameraFov', 88);
    await firstSaveStarted.promise;
    const walkWrite = fixture.manager.setUserSetting('walkMode', true);

    // The second mutation must not read until the first read/merge/save
    // transaction has committed.
    await Promise.resolve();
    assert.equal(readCount, 1);

    releaseFirstSave.resolve();
    assert.deepEqual(await Promise.all([cameraWrite, walkWrite]), [true, true]);
    assert.equal(writes.length, 2);
    assert.equal(disk.cameraFov, 88);
    assert.equal(disk.walkMode, true);
    assert.equal(disk.extensionPreference, 'kept');
});

test('rapid writes to the same user setting commit in call order', async () => {
    const fixture = createManager(StorageManager.USER_SETTINGS_DEFAULTS);
    const firstSaveStarted = deferred();
    const releaseFirstSave = deferred();
    const writes = [];
    let disk = fixture.getDisk();

    fixture.manager.readFile = async () => clone(disk);
    fixture.setSaveFile(async (_filename, content) => {
        const call = writes.length;
        writes.push(clone(content));
        if (call === 0) {
            firstSaveStarted.resolve();
            await releaseFirstSave.promise;
        }
        disk = clone(content);
        return { success: true };
    });

    const first = fixture.manager.setUserSetting('cameraFov', 80);
    await firstSaveStarted.promise;
    const second = fixture.manager.setUserSetting('cameraFov', 90);
    const third = fixture.manager.setUserSetting('cameraFov', 100);

    releaseFirstSave.resolve();
    assert.deepEqual(await Promise.all([first, second, third]), [true, true, true]);
    assert.deepEqual(writes.map((settings) => settings.cameraFov), [80, 90, 100]);
    assert.equal(disk.cameraFov, 100);
});
