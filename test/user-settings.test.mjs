// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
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
    // The failure-aware physical read is the seam: everything above it has to
    // be able to tell an absent file from storage that did not answer.
    manager._readPhysicalFileResult = async (filename) => {
        assert.equal(filename, 'user_settings.json');
        return { ok: true, content: clone(disk) };
    };
    manager.saveFile = async (filename, content) => {
        assert.equal(filename, 'user_settings.json');
        disk = clone(content);
        return { success: true };
    };

    return {
        manager,
        getDisk: () => clone(disk),
        setRead: (read) => {
            manager._readPhysicalFileResult = read;
        },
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
    assert.equal(settings.viewMode, 'spatial');
    assert.equal(settings.flatlandViewHeight, 20);
    assert.deepEqual(settings.thirdPersonPositionOffset, { x: 0, y: 0, z: 4 });
    assert.deepEqual(settings.thirdPersonRotationOffset, { x: 0, y: 0, z: 0 });
    assert.equal(settings.showTargetingReticle, true);
    assert.equal(settings.showThirdPersonTargetingReticle, true);
    assert.equal(settings.walkMode, false);
    assert.equal(settings.renderQuality, 'auto');
    assert.equal(settings.shadowQuality, 'auto');
    assert.equal(settings.inventoryCopyOnDragOut, true);
    assert.equal(settings.spawnImagesAndPdfsFlat, false);
    assert.equal(settings.bobImportedFiles, true);
    assert.equal(settings.maximizeWindowsEdgeToEdge, false);
    assert.equal(settings.desktopFolderButtonGroups, false);
    assert.equal(settings.confirmSingleObjectDelete, false);
    assert.equal(settings.showControlHints, true);
    assert.equal(settings.confirmGroupObjectDelete, true);
    assert.equal(settings.allowAuthoredCameras, false);
    assert.equal(settings.allowCustomShaders, false);
    assert.equal(settings.selectionDragColor, '#44aaff');
    assert.equal(settings.selectionHighlightColor, '#44aaff');
    assert.equal(settings.highlightInteractableObjects, false);
    assert.equal(settings.extensionPreference, 'kept');
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0], settings);
});

test('a read that does not land is reported, not mistaken for an empty file', async () => {
    const saved = { cameraFov: 92, friends: [{ publicKey: 'a' }], knownPeers: [{ publicKey: 'b' }] };
    const fixture = createManager(saved);
    const writes = [];
    fixture.setRead(async () => ({ ok: false, content: null }));
    fixture.setSaveFile(async (_filename, content) => {
        writes.push(clone(content));
        return { success: true };
    });

    const result = await fixture.manager.readUserSettings();

    assert.equal(result.failed, true);
    // Filling in "missing" defaults here would overwrite everything above.
    assert.deepEqual(writes, []);
    assert.deepEqual(fixture.getDisk(), saved);
});

test('a missing file is an empty file, and its defaults are written once', async () => {
    const fixture = createManager({});
    const writes = [];
    fixture.setRead(async () => ({ ok: true, content: null }));
    fixture.setSaveFile(async (_filename, content) => {
        writes.push(clone(content));
        return { success: true };
    });

    const result = await fixture.manager.readUserSettings();

    assert.equal(result.failed, false);
    assert.equal(result.settings.cameraFov, 75);
    assert.equal(writes.length, 1);
});

test('setUserSetting refuses rather than persisting defaults over unread values', async () => {
    const saved = { cameraFov: 92, knownPeers: [{ publicKey: 'b', name: 'Bo' }] };
    const fixture = createManager(saved);
    fixture.setRead(async () => ({ ok: false, content: null }));
    const writes = [];
    fixture.setSaveFile(async (_filename, content) => {
        writes.push(clone(content));
        return { success: true };
    });

    assert.equal(await fixture.manager.setUserSetting('walkMode', true), false);
    assert.deepEqual(writes, []);
    assert.deepEqual(fixture.getDisk(), saved);
});

test('setUserSetting reports a save the backend rejected', async () => {
    const fixture = createManager(StorageManager.USER_SETTINGS_DEFAULTS);
    fixture.setSaveFile(async () => ({ error: 'disk full' }));

    assert.equal(await fixture.manager.setUserSetting('walkMode', true), false);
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

    fixture.setRead(async () => {
        readCount += 1;
        return { ok: true, content: clone(disk) };
    });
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

    fixture.setRead(async () => ({ ok: true, content: clone(disk) }));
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
