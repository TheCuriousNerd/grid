import assert from 'node:assert/strict';
import test from 'node:test';
import { InventoryManager } from '../src/modules/core/inventory/InventoryManager.js';

function harness() {
    let owner = 'asset-owner', saveResult = true, storeHook = null;
    const writes = [];
    const modules = new Map([
        ['core.users', { api: { getCurrentUser: () => ({ publicKey: owner }) } }],
        ['core.storage', { api: { async saveFile(name, value) { writes.push({ name, value }); return saveResult; } } }],
        ['core.files', { api: { async storeFile(file) {
            await storeHook?.();
            return { hash: 'a'.repeat(64), name: file.name, size: file.size, mimeType: file.type };
        } } }]
    ]);
    const manager = new InventoryManager({ modules: { get: id => modules.get(id), emit() {} } });
    manager.loaded = true;
    const file = new File(['asset'], 'asset.txt', { type: 'text/plain' });
    return { manager, file, writes, modules, owner: value => { owner = value; },
        saveResult: value => { saveResult = value; }, storeHook: value => { storeHook = value; } };
}

test('guarded Inventory asset import persists a complete snapshot and reports rejected persistence', async () => {
    const h = harness();
    const asset = await h.manager.importAssetFile(h.file, [], { isCurrent: () => true });
    assert.equal(h.manager.items[0].cid, asset.cid);
    assert.equal(h.writes[0].value.items[0].hash, asset.hash);
    assert.match(h.writes[0].name, /assetowner/);
    h.saveResult(false);
    await assert.rejects(h.manager.importAssetFile(h.file), /could not save/);
    assert.equal(h.manager.items.length, 1, 'a failed import rolls back only its own item');
    h.saveResult(true);
    await h.manager.importAssetFile(h.file);
    assert.equal(h.manager.items.length, 2, 'a failed import does not poison the save queue');
});

test('guarded asset imports recheck profile, module identity and cancellation after storing bytes', async () => {
    for (const revoke of [h => h.owner('replacement-owner'), h => h.manager.destroy(),
        h => h.modules.set('core.files', { api: {} })]) {
        const h = harness(); h.storeHook(() => revoke(h));
        await assert.rejects(h.manager.importAssetFile(h.file), /context changed/);
        assert.equal(h.manager.items.length, 0); assert.equal(h.writes.length, 0);
    }
    const h = harness(), controller = new AbortController();
    h.storeHook(() => controller.abort());
    await assert.rejects(h.manager.importAssetFile(h.file, [], { signal: controller.signal }), /context changed/);
    assert.equal(h.writes.length, 0);
});

test('guarded asset imports check authority again inside the save queue', async () => {
    const h = harness(); let release, current = true;
    h.manager._saving = new Promise(resolve => { release = resolve; });
    const pending = h.manager.importAssetFile(h.file, [], { isCurrent: () => current });
    await new Promise(resolve => setImmediate(resolve));
    current = false; release();
    await assert.rejects(pending, /context changed/);
    assert.equal(h.writes.length, 0); assert.equal(h.manager.items.length, 0);
});
