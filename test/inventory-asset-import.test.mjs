// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import { InventoryManager } from '../src/modules/core/inventory/InventoryManager.js';
import inventoryModule from '../src/modules/core/inventory/index.js';
import storageModule from '../src/modules/core/storage/index.js';

function harness() {
    let owner = 'asset-owner', saveResult = true, storeHook = null, saveHook = null;
    const writes = [], documents = new Map();
    const modules = new Map([
        ['core.users', { api: { getCurrentUser: () => ({ publicKey: owner }) } }],
        ['core.storage', { api: {
            async readFile(name) { return structuredClone(documents.get(name)); },
            async saveFile(name, value) {
                const write = { name, value: structuredClone(value) };
                writes.push(write);
                const result = saveHook ? await saveHook(write) : saveResult;
                if (result != null && result !== false && !result.error && result.success !== false) {
                    documents.set(name, structuredClone(value));
                }
                return result;
            }
        } }],
        ['core.files', { api: { async storeFile(file) {
            await storeHook?.();
            return { hash: 'a'.repeat(64), name: file.name, size: file.size, mimeType: file.type };
        } } }]
    ]);
    const manager = new InventoryManager({ modules: { get: id => modules.get(id), emit() {} } });
    manager.loaded = true;
    const file = new File(['asset'], 'asset.txt', { type: 'text/plain' });
    return { manager, file, writes, modules, documents, owner: value => { owner = value; },
        saved: () => documents.get('inventory_assetowner.json'),
        saveResult: value => { saveResult = value; }, storeHook: value => { storeHook = value; },
        saveHook: value => { saveHook = value; } };
}

function deferSave(h) {
    let release, entered;
    const started = new Promise(resolve => { entered = resolve; });
    const pending = new Promise(resolve => { release = resolve; });
    h.saveHook(async () => { h.saveHook(null); entered(); await pending; return { success: true }; });
    return { started, release };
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

test('guarded asset imports reject every storage failure result and leave the persisted Inventory intact', async () => {
    for (const result of [false, null, undefined, { error: 'Disk full' }, { success: false }]) {
        const h = harness();
        const existing = await h.manager.importAssetFile(h.file);
        h.saveResult(result);
        await assert.rejects(h.manager.importAssetFile(h.file), /could not save/);
        assert.deepEqual(h.manager.items.map(item => item.cid), [existing.cid]);
        assert.deepEqual(h.saved().items.map(item => item.cid), [existing.cid]);
        h.saveResult({ success: true });
        await h.manager.importAssetFile(h.file);
        assert.equal(h.saved().items.length, 2, 'rejected persistence does not poison the queue');
    }
});

test('cancellation during persistence removes the committed import from the original Inventory', async () => {
    for (const reason of ['signal', 'authority', 'profile', 'files', 'storage', 'unload', 'items']) {
        const h = harness(), controller = new AbortController();
        const existing = await h.manager.importAssetFile(h.file);
        const gate = deferSave(h);
        let current = true;
        const pending = h.manager.importAssetFile(h.file, [], { signal: controller.signal, isCurrent: () => current });
        await gate.started;
        assert.equal(h.manager.items.length, 1, 'an uncommitted import stays out of live Inventory');
        const originalItems = h.manager.items;
        const replacementWrites = [];
        if (reason === 'signal') controller.abort();
        if (reason === 'authority') current = false;
        if (reason === 'profile') h.owner('replacement-owner');
        if (reason === 'files') h.modules.set('core.files', { api: {} });
        if (reason === 'storage') h.modules.set('core.storage', { api: {
            async saveFile(...args) { replacementWrites.push(args); return { success: true }; }
        } });
        if (reason === 'unload') h.manager.destroy();
        if (reason === 'items') h.manager.items = [{ cid: 'replacement-item' }];
        gate.release();
        await assert.rejects(pending, /context changed/);
        assert.deepEqual(originalItems.map(item => item.cid), [existing.cid]);
        assert.deepEqual(h.saved().items.map(item => item.cid), [existing.cid], `persisted rollback after ${reason}`);
        assert.equal(h.writes.length, 3, 'the successful stale write is compensated before rejection');
        assert.ok(h.writes.every(write => write.name === 'inventory_assetowner.json'));
        assert.equal(replacementWrites.length, 0, 'cleanup never writes through a replacement storage API');
    }
});

test('a cancelled import preserves unrelated edits queued during persistence', async () => {
    const h = harness(), controller = new AbortController();
    const existing = await h.manager.importAssetFile(h.file);
    const gate = deferSave(h);
    const pending = h.manager.importAssetFile(h.file, [], { signal: controller.signal });
    await gate.started;
    const added = h.manager.addItems([{ cid: 'unrelated-item', name: 'Keep me' }]);
    controller.abort(); gate.release();
    await assert.rejects(pending, /context changed/);
    await added;
    assert.deepEqual(h.saved().items.map(item => item.cid), [existing.cid, 'unrelated-item']);
    assert.deepEqual(h.manager.items, h.saved().items);
});

test('a nested import commits only to its live destination and compensates a removed folder', async () => {
    const h = harness();
    const folder = { cid: 'folder', isDirectory: true, children: [] };
    await h.manager.addItems([folder]);
    const existing = await h.manager.importAssetFile(h.file, ['folder']);
    assert.equal(folder.children[0].cid, existing.cid);
    assert.equal(h.saved().items[0].children[0].cid, existing.cid);
    const gate = deferSave(h);
    const pending = h.manager.importAssetFile(h.file, ['folder']);
    await gate.started;
    const removed = h.manager.removeItems(['folder']);
    gate.release();
    await assert.rejects(pending, /folder no longer exists/);
    await removed;
    assert.deepEqual(h.manager.items, []);
    assert.deepEqual(h.saved().items, [], 'the cancelled import cannot resurrect its removed destination');
});

test('Inventory reload carries pending import cleanup ahead of replacement saves', async () => {
    const h = harness();
    const existing = await h.manager.importAssetFile(h.file);
    const gate = deferSave(h);
    const pending = h.manager.importAssetFile(h.file);
    await gate.started;
    const state = await inventoryModule.onUnload.call({ manager: h.manager }, h.manager.grid, { reloading: true });
    const firstReplacement = new InventoryManager(h.manager.grid);
    await firstReplacement.init(state);
    const firstEdit = firstReplacement.addItems([{ cid: 'replacement-edit' }]);
    const secondState = await inventoryModule.onUnload.call({ manager: firstReplacement }, h.manager.grid, { reloading: true });
    const replacement = new InventoryManager(h.manager.grid);
    await replacement.init(secondState);
    const added = replacement.addItems([{ cid: 'second-replacement-edit' }]);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.writes.length, 2, 'replacement writes wait for pending import cleanup');
    gate.release();
    await assert.rejects(pending, /context changed/);
    await Promise.all([firstEdit, added]);
    assert.deepEqual(h.saved().items.map(item => item.cid), [existing.cid, 'replacement-edit', 'second-replacement-edit']);
    const reloaded = new InventoryManager(h.manager.grid);
    await reloaded.init();
    assert.deepEqual(reloaded.items, replacement.items, 'a disk reload cannot resurrect the cancelled item');
});

test('a storage reload keeps import compensation pinned to the original profile', async t => {
    const priorWindow = globalThis.window, priorFetch = globalThis.fetch;
    t.after(() => { globalThis.window = priorWindow; globalThis.fetch = priorFetch; });
    globalThis.window = { location: new URL('http://127.0.0.1:47982/'), gridProfileSession: null };
    const documents = new Map();
    let delay = null;
    globalThis.fetch = async (url, options) => {
        if (!options) return { status: 200, ok: true, json: async () => ({}) };
        const { filename, content } = JSON.parse(options.body);
        const gate = delay; delay = null;
        if (gate) { gate.entered(); await gate.pending; }
        documents.set(filename, content);
        return { json: async () => ({ success: true }) };
    };
    const h = harness();
    let profileId = 'original-profile';
    const grid = { ...h.manager.grid, profileManager: { getSession: () => ({ profileId }) } };
    const storage = { ...storageModule, api: { ...storageModule.api } };
    await storage.onLoad(grid, {});
    h.modules.set('core.storage', { api: storage.api });
    const existing = await h.manager.importAssetFile(h.file);
    let entered, release;
    const started = new Promise(resolve => { entered = resolve; });
    delay = { entered, pending: new Promise(resolve => { release = resolve; }) };
    const pending = h.manager.importAssetFile(h.file);
    await started;
    for (let reload = 0; reload < 2; reload++) {
        profileId = `replacement-profile-${reload}`;
        await storage.onLoad(grid, {});
    }
    release();
    await assert.rejects(pending, /context changed/);
    assert.deepEqual(documents.get('profile_originalprofile_inventory_assetowner.json').items.map(item => item.cid), [existing.cid]);
    assert.deepEqual([...documents.keys()].filter(name => name.includes('inventory_')),
        ['profile_originalprofile_inventory_assetowner.json']);
});

test('an import reports a failed compensation and keeps the save queue usable', async () => {
    const h = harness(), controller = new AbortController();
    const gate = deferSave(h);
    const pending = h.manager.importAssetFile(h.file, [], { signal: controller.signal });
    await gate.started;
    h.saveResult({ error: 'Disk full during cleanup' });
    controller.abort(); gate.release();
    await assert.rejects(pending, /could not restore Inventory/);
    assert.equal(h.manager.items.length, 0);
    h.saveResult({ success: true });
    await h.manager.importAssetFile(h.file);
    assert.equal(h.saved().items.length, 1, 'a later successful save removes the stale snapshot');
});
