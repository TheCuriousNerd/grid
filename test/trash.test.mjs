// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { TrashManager, TRASH_FILE, TRASH_RETENTION_MS } from '../src/modules/core/storage/TrashManager.js';
import { StorageManager } from '../src/modules/core/storage/StorageManager.js';
import { LocalGridStore, MemoryGridStoreDriver } from '../src/core/LocalGridStore.js';
import { restoredName } from '../src/modules/core/storage/restoredName.js';
import { InventoryManager } from '../src/modules/core/inventory/InventoryManager.js';
import { ObjectTemplateManager } from '../src/modules/core/inventory/ObjectTemplateManager.js';
import { SpaceManager } from '../src/modules/core/spaces/SpaceManager.js';
import { TrashWindow, timeLeft } from '../src/modules/core/ui/TrashWindow.js';

const HASH = 'a'.repeat(64);

function harness({ now } = {}) {
    const files = new Map();
    const blobs = new Map();
    const events = [];
    const modules = new Map();
    const storage = {
        files, blobs, failSave: false, unreadable: false,
        async readFileResult(name) {
            if (this.unreadable) return { ok: false, content: null };
            return { ok: true, content: structuredClone(files.get(name) ?? null) };
        },
        async readFile(name) { return structuredClone(files.get(name) ?? null); },
        async saveFile(name, content) {
            if (this.failSave === true || this.failSave === name) return { error: 'disk full' };
            files.set(name, structuredClone(content));
            return { success: true };
        },
        async listFiles() { return [...files.keys()]; },
        async storeBlob(blob) {
            const hash = createHash('sha256').update(Buffer.from(await blob.arrayBuffer())).digest('hex');
            blobs.set(hash, blob);
            return { hash };
        },
        async loadBlob(hash) { return blobs.get(hash) || null; }
    };
    const grid = {
        modules: {
            get: (id) => modules.get(id) || null,
            emit: (event, data) => events.push([event, data]),
            on() {}
        }
    };
    const trash = new TrashManager(grid, storage, now ? { now } : {});
    storage.trash = trash;
    modules.set('core.storage', { api: storage });
    modules.set('core.users', { api: { getCurrentUser: () => ({ publicKey: 'me' }) } });
    return { files, blobs, events, modules, storage, grid, trash };
}

const entry = (name = 'notes', payload = { text: 'hello' }) =>
    ({ module: 'test.owner', kind: 'note', name, from: 'Shelf', payload });

test('the copy is saved and readable before the original is removed', async () => {
    const h = harness();
    await h.trash.load();
    let seen;
    assert.equal(await h.trash.discard(entry('photo', { file: { hash: HASH, name: 'photo.png' } }), async () => {
        seen = h.files.get(TRASH_FILE).items[0];
        assert.ok(h.blobs.has(seen.payload.hash));
    }), true);
    assert.deepEqual(seen.assets, [{ hash: HASH, name: 'photo.png' }]);
    assert.deepEqual(h.events.map(([name]) => name), ['trash:changed', 'trash:moved']);
});

test('Trash works on the storage Grid really uses', async (t) => {
    const { window } = globalThis;
    globalThis.window = { location: new URL('http://localhost:312/') };
    t.after(() => { globalThis.window = window; });
    const h = harness();
    const storage = new StorageManager(h.grid);
    storage._local = new LocalGridStore(new MemoryGridStoreDriver());
    await storage._local.open();
    h.modules.set('test.owner', { api: { restoreTrashItem: async (item, payload) => ({ message: payload.text }) } });
    const trash = new TrashManager(h.grid, storage);
    assert.equal(await trash.load(), true);
    assert.equal(await trash.discard(entry(), async () => true), true);

    const reopened = new TrashManager(h.grid, storage);
    await reopened.load();
    assert.equal((await reopened.restore(reopened.list()[0].id)).message, 'hello');
    assert.deepEqual(reopened.list(), []);
});

test('nothing is removed when Trash cannot keep a copy', async () => {
    const untouched = () => assert.fail('the original was removed');
    for (const breakIt of [
        (h) => { h.storage.failSave = true; },
        (h) => { h.storage.unreadable = true; },
        (h) => { h.storage.storeBlob = async () => null; },
        (h) => { h.storage.loadBlob = async () => null; },
        (h) => { h.storage.loadBlob = async (hash) => new Blob(['x'.repeat(h.blobs.get(hash).size)]); }
    ]) {
        const h = harness();
        await h.trash.load();
        breakIt(h);
        await assert.rejects(h.trash.discard(entry(), untouched));
    }
});

test('a refused or failed removal leaves the original and no stray copy', async () => {
    const h = harness();
    await h.trash.load();
    assert.equal(await h.trash.discard(entry(), async () => false), false);
    await assert.rejects(h.trash.discard(entry(), async () => { throw new Error('locked'); }), /locked/);
    assert.deepEqual(h.trash.list(), []);
    assert.equal(h.events.some(([name]) => name === 'trash:moved'), false);
});

test('an unreadable or newer Trash is never treated as empty or overwritten', async () => {
    const h = harness();
    h.storage.unreadable = true;
    assert.equal(await h.trash.load(), false);
    assert.equal(h.trash.collectHashes(new Set()), null, 'blocks blob clean-up');
    h.storage.unreadable = false;
    for (const content of [{ version: 99, items: [] }, { nonsense: true }]) {
        h.files.set(TRASH_FILE, content);
        assert.equal(await h.trash.load(), false);
        await assert.rejects(h.trash.discard(entry(), () => assert.fail()));
        assert.deepEqual(h.files.get(TRASH_FILE), content);
    }
});

test('file clean-up keeps the saved copy and every file it names', async () => {
    const h = harness();
    await h.trash.load();
    await h.trash.discard(entry('box', { deep: [{ hash: HASH }] }), async () => {});
    const [item] = h.trash.list();
    assert.deepEqual([...h.trash.collectHashes(new Set())].sort(), [HASH, item.payload.hash].sort());
});

test('restoring hands the item back, and a failure leaves it in Trash', async () => {
    const h = harness();
    await h.trash.load();
    await h.trash.discard(entry(), async () => {});
    const [{ id }] = h.trash.list();
    await assert.rejects(h.trash.restore(id), /not running/);
    const owner = { api: { restoreTrashItem: async () => null } };
    h.modules.set('test.owner', owner);
    await assert.rejects(h.trash.restore(id), /could not be restored/);
    owner.api.restoreTrashItem = async () => { throw new Error('full'); };
    await assert.rejects(h.trash.restore(id), /full/);
    assert.equal(h.trash.list().length, 1);
    let received;
    owner.api.restoreTrashItem = async (item, payload) => { received = payload; return {}; };
    const [first, second] = await Promise.allSettled([h.trash.restore(id), h.trash.restore(id)]);
    assert.equal(first.status, 'fulfilled');
    assert.equal(second.status, 'rejected', 'one click cannot restore it twice');
    assert.deepEqual(received, { text: 'hello' });
    assert.deepEqual(h.trash.list(), []);
});

test('items clear after 30 days and Empty Trash only removes what was shown', async () => {
    let time = 1_000_000;
    const h = harness({ now: () => time });
    await h.trash.load();
    await h.trash.discard(entry('old'), async () => {});
    time += TRASH_RETENTION_MS - 1;
    assert.equal(await h.trash.sweep(), 0);
    await h.trash.discard(entry('new'), async () => {});
    time += 1;
    assert.equal(await h.trash.sweep(), 1);
    const shown = h.trash.list().map((item) => item.id);
    await h.trash.discard(entry('later'), async () => {});
    assert.equal(await h.trash.empty(shown), 1);
    assert.deepEqual(h.trash.list().map((item) => item.name), ['later']);
    assert.equal(timeLeft(0, TRASH_RETENTION_MS - 1), '1 day left');
    assert.equal(timeLeft(0, 0), '30 days left');
});

test('two Grid windows on one profile do not lose each other’s items', async () => {
    const h = harness();
    const other = new TrashManager(h.grid, h.storage);
    await h.trash.load();
    await other.load();
    await h.trash.discard(entry('one'), async () => {});
    await other.discard(entry('two'), async () => {});
    await h.trash.discard(entry('three'), async () => {});
    assert.deepEqual(h.trash.list().map((item) => item.name).sort(), ['one', 'three', 'two']);
});

test('two Grid windows cannot restore one item twice', async (t) => {
    // Web Locks as two windows of one browser see them.
    const held = new Set();
    const locks = { request: async (name, options, work = options) => {
        while (held.has(name)) {
            if (options.ifAvailable) return await work(null);
            await new Promise((resolve) => setTimeout(resolve, 1));
        }
        held.add(name);
        try { return await work({ name }); } finally { held.delete(name); }
    } };
    const before = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { locks } });
    t.after(() => before ? Object.defineProperty(globalThis, 'navigator', before) : delete globalThis.navigator);

    const h = harness();
    const other = new TrashManager(h.grid, h.storage);
    await h.trash.load();
    await h.trash.discard(entry(), async () => {});
    await other.load();
    let made = 0;
    h.modules.set('test.owner', { api: { restoreTrashItem: async () => {
        // A window waiting for an answer must not hold up the rest of Trash.
        await other.discard(entry('meanwhile'), async () => {});
        made++;
        return {};
    } } });
    const [{ id }] = h.trash.list();
    const results = await Promise.allSettled([h.trash.restore(id), other.restore(id)]);
    assert.deepEqual(results.map((result) => result.status).sort(), ['fulfilled', 'rejected']);
    await assert.rejects(other.restore(id), /no longer in Trash/);
    assert.equal(made, 1);
});

test('an item that came back is not restored again when only its Trash entry could not be removed', async () => {
    const h = harness();
    await h.trash.load();
    await h.trash.discard(entry(), async () => {});
    const [{ id }] = h.trash.list();
    let made = 0;
    h.modules.set('test.owner', { api: { restoreTrashItem: async () => {
        made++;
        h.storage.failSave = true;
        return { message: 'back' };
    } } });
    await assert.rejects(h.trash.restore(id), /was restored/);
    h.storage.failSave = false;
    assert.equal((await h.trash.restore(id)).message, 'back');
    assert.equal(made, 1);
    assert.deepEqual(h.trash.list(), []);
});

test('restored names stay unique and keep a file’s extension', () => {
    const taken = new Set(['a (restored).txt']);
    assert.equal(restoredName('a.txt', (name) => taken.has(name), { keepExtension: true }), 'a (restored 2).txt');
    assert.equal(restoredName('v1.2 world'), 'v1.2 world (restored)');
    assert.equal(restoredName('.env', undefined, { keepExtension: true }), '.env (restored)');
});

test('Inventory items go to Trash one by one and come back where they were', async () => {
    const h = harness();
    await h.trash.load();
    const manager = new InventoryManager(h.grid);
    manager.loaded = true;
    h.modules.set('core.inventory', { api: { restoreTrashItem: (...args) => manager.restoreTrashItem(...args) } });
    const file = (cid) => ({ cid, name: `${cid}.txt`, hash: HASH, size: 3 });
    manager.items = [{ cid: 'f', name: 'Folder', isDirectory: true, children: [file('a'), file('b')] }, file('c')];
    const before = structuredClone(manager.items);
    assert.equal(await manager.trashRecords([
        { cid: 'a', path: ['f'] }, { cid: 'c', path: [] }, { cid: 'gone', path: [] }
    ]), 2);
    assert.deepEqual(manager.items[0].children.map((item) => item.cid), ['b']);
    assert.equal(h.trash.list().find((item) => item.name === 'a.txt').from, 'Inventory / Folder');
    for (const item of h.trash.list()) await h.trash.restore(item.id);
    assert.deepEqual(manager.items, before);

    // Its folder is gone and its name is taken: it still comes back.
    await manager.trashRecords([{ cid: 'a', path: ['f'] }]);
    await manager.removeItems(['f']);
    manager.items.push({ ...file('z'), name: 'a.txt' });
    await h.trash.restore(h.trash.list()[0].id);
    assert.ok(manager.items.some((item) => item.name === 'a (restored).txt'));
});

test('an Inventory restore that cannot be saved is undone and stays in Trash', async () => {
    const h = harness();
    await h.trash.load();
    const manager = new InventoryManager(h.grid);
    manager.loaded = true;
    h.modules.set('core.inventory', { api: { restoreTrashItem: (...args) => manager.restoreTrashItem(...args) } });
    manager.items = [{ cid: 'a', name: 'a.txt', hash: HASH }];
    await manager.trashRecords([{ cid: 'a', path: [] }]);
    h.storage.failSave = manager._storeFilename();
    await assert.rejects(h.trash.restore(h.trash.list()[0].id), /could not be saved/);
    assert.deepEqual(manager.items, []);
    assert.equal(h.trash.list().length, 1);
});

test('an Inventory delete that cannot be saved leaves everything in place', async () => {
    const h = harness();
    await h.trash.load();
    const manager = new InventoryManager(h.grid);
    manager.loaded = true;
    const file = (cid) => ({ cid, name: `${cid}.txt`, hash: HASH });
    manager.items = [{ cid: 'f', name: 'Folder', isDirectory: true, children: [file('a'), file('b')] }, file('c'), file('d')];
    const before = structuredClone(manager.items);
    h.storage.failSave = manager._storeFilename();
    await assert.rejects(manager.trashRecords([
        { cid: 'a', path: ['f'] }, { cid: 'c', path: [] }, { cid: 'd', path: [] }
    ]), /could not be saved/);
    assert.deepEqual(manager.items, before);
    assert.deepEqual(h.trash.list(), []);
});

test('an Inventory item edited during the copy is not deleted', async () => {
    const h = harness();
    await h.trash.load();
    const manager = new InventoryManager(h.grid);
    manager.loaded = true;
    manager.items = [{ cid: 'a', name: 'a.txt', hash: HASH }];
    const pending = manager.trashRecords([{ cid: 'a', path: [] }]);
    manager.items[0].name = 'renamed.txt';
    await assert.rejects(pending, /changed/);
    assert.equal(manager.items[0].name, 'renamed.txt');
    assert.deepEqual(h.trash.list(), []);
});

test('a deleted Prefab keeps its identity when it is restored', async () => {
    const h = harness();
    await h.trash.load();
    const manager = new ObjectTemplateManager(h.grid);
    await manager.init({
        templates: [{ version: 1, id: 'lamp', name: 'Lamp', type: 'core:cube', data: {}, createdAt: 1, updatedAt: 1 }]
    });
    assert.equal(manager.templates.length, 1, 'fixture is a valid Prefab');
    const before = structuredClone(manager.templates);
    h.modules.set('core.inventory', { api: { restoreTrashItem: (...args) => manager.restoreTrashItem(...args) } });
    assert.equal(await manager.remove('lamp'), true);
    assert.equal(manager.templates.length, 0);
    await h.trash.restore(h.trash.list()[0].id);
    assert.deepEqual(manager.templates, before);
    assert.equal(await manager.remove('missing'), false);

    h.storage.failSave = manager._storeFilename();
    await assert.rejects(manager.remove('lamp'));
    assert.deepEqual(manager.templates, before, 'a failed delete keeps the Prefab');
    assert.deepEqual(h.trash.list(), []);
});

function spaces(h) {
    const manager = new SpaceManager(h.grid);
    manager._schedulePersist = () => manager._markPersistedStateMutation();
    const access = new Map();
    h.modules.set('core.permissions', { api: {
        can: () => true,
        getLayerPermissions: (id) => access.get(id),
        setLayerPermissions: (id, value) => access.set(id, value)
    } });
    h.modules.set('core.spaces', { api: { restoreTrashItem: (...args) => manager.restoreTrashItem(...args) } });
    manager.activeLayer = 0;
    manager.layerInfo.set(0, { id: 0, name: 'Home', owner: 'me' });
    manager.layers.set(0, null);
    return { manager, access };
}

test('a world save goes to Trash whole and returns unchanged', async () => {
    const h = harness();
    await h.trash.load();
    const { manager } = spaces(h);
    manager._acceptingWorldSaveOperations = true;
    const save = { id: 's', name: 'Castle', createdAt: 5,
        snapshot: { version: 1, components: [], entities: [{ id: 'e', type: 'core:file', data: { hash: HASH } }] } };
    manager.worldSaves = [structuredClone(save)];
    assert.equal(await manager.deleteWorldSave('s'), true);
    assert.deepEqual(manager.worldSaves, []);
    await h.trash.restore(h.trash.list()[0].id);
    assert.deepEqual(manager.worldSaves, [save]);

    h.storage.failSave = manager._worldSavesFilename();
    await assert.rejects(manager.deleteWorldSave('s'));
    assert.deepEqual(manager.worldSaves, [save], 'a failed delete keeps the save');
    assert.deepEqual(h.trash.list(), []);
});

test('a deleted layer keeps its number, objects and access until Trash lets it go', async () => {
    const h = harness();
    await h.trash.load();
    const { manager, access } = spaces(h);
    const layer = { spaceId: null, layerInfo: { id: 1, name: 'Workshop', owner: 'me' }, components: [],
        entities: [{ id: 'e', type: 'core:cube', data: { hash: HASH } }] };
    manager.layerInfo.set(1, structuredClone(layer.layerInfo));
    manager.layerOrder = [1, 0];
    manager.persistedState = { version: 1, layers: { 1: structuredClone(layer) } };
    access.set(1, { mode: 'whitelist', allowed: ['me', 'friend'] });

    assert.equal(await manager.deleteLayer(0), false, 'not the layer you are in');
    assert.equal(await manager.deleteLayer(1), true);
    assert.equal(manager.layerInfo.has(1), false);
    assert.equal(manager.persistedState.layers[1], undefined);
    const created = await manager.createLayer({ name: 'New' });
    assert.equal(created, 2, 'the deleted layer’s number is not handed out');

    access.delete(1);
    await h.trash.restore(h.trash.list()[0].id);
    assert.deepEqual(manager.persistedState.layers[1], layer);
    assert.deepEqual(access.get(1), { mode: 'whitelist', allowed: ['me', 'friend'] });
    assert.ok(h.files.get('space_state.json').layers[1], 'saved before Trash forgets it');
});

test('a layer is only gone once that is saved', async () => {
    const h = harness();
    await h.trash.load();
    const { manager } = spaces(h);
    const layer = { spaceId: null, layerInfo: { id: 1, name: 'Workshop', owner: 'me' }, components: [],
        entities: [{ id: 'e', type: 'core:cube', data: { hash: HASH } }] };
    manager.layerInfo.set(1, structuredClone(layer.layerInfo));
    manager.layerOrder = [1, 0];
    manager.persistedState = { version: 1, layers: { 1: structuredClone(layer) } };

    // It was running in the background, so it runs again when it stays.
    manager.layerEntities.set(1, new Set());
    manager.overlayLayers.add(1);
    manager._stagePersistedLayerSnapshot = () => {};
    const started = [];
    manager.loadLayerRuntime = async (id) => { started.push([id, manager.overlayLayers.has(id)]); return true; };

    h.storage.failSave = 'space_state.json';
    await assert.rejects(manager.deleteLayer(1));
    assert.deepEqual(started, [[1, true]]);
    assert.deepEqual(manager.layerInfo.get(1), layer.layerInfo);
    assert.deepEqual(manager.persistedState.layers[1], layer);
    assert.deepEqual(manager.layerOrder, [1, 0]);
    assert.deepEqual(h.trash.list(), []);
    assert.equal(h.events.some(([name]) => name === 'layer:deleted'), false);

    h.storage.failSave = false;
    assert.equal(await manager.deleteLayer(1), true);
    assert.equal(h.files.get('space_state.json').layers[1], undefined, 'saved before the delete is reported');
});

test('another person’s layer can never be restored into yours', async () => {
    const h = harness();
    const { manager } = spaces(h);
    assert.equal(await manager.restoreTrashItem({ kind: 'layer' }, {
        layer: { layerInfo: { id: 4, name: 'Theirs', owner: 'someone' }, entities: [] }
    }), null);
});

test('Trash distinguishes same-name drafts by time and previews only the selected copy as text', async (t) => {
    const now = Date.now();
    let clock = now;
    const { grid, trash, storage } = harness({ now: () => clock });
    await trash.load();
    for (const text of ['<b>west</b>', '<b>east</b>']) {
        await trash.discard({ ...entry('plan.md', { text }), module: 'core.ui', kind: 'draft' }, () => true);
        clock += 1000;
    }
    await trash.discard(entry('plan.md'), () => true);
    const load = t.mock.method(storage, 'loadBlob');
    const original = globalThis.document;
    t.after(() => { globalThis.document = original; });
    globalThis.document = {
        createElement: (tag) => ({
            tag, children: [],
            appendChild(child) { child.parentNode = this; this.children.push(child); },
            replaceChildren() { this.children = []; },
            setAttribute(key, value) { this[key] = value; }
        })
    };
    const win = new TrashWindow(grid).build();
    t.after(win.onDispose);
    const [other, east, west] = win.content.children.find(n => n.className === 'gt-list').children;
    const toggle = row => row.children.find(n => n['aria-expanded'] !== undefined);
    const preview = row => row.children.find(n => n.tag === 'pre');
    const click = async row => {
        toggle(row).onclick();
        await new Promise(resolve => setImmediate(resolve));
    };
    assert.equal(toggle(other), undefined);
    assert.equal(load.mock.callCount(), 0);
    for (const [row, time, direction] of [[west, now, 'west'], [east, now + 1000, 'east']]) {
        assert.ok(preview(row)['aria-label'].includes(new Date(time).toLocaleString()));
        await click(row);
        assert.equal(preview(row).textContent, `<b>${direction}</b>`);
        assert.equal(preview(row).hidden, false);
        assert.equal(toggle(row)['aria-expanded'], 'true');
        await click(row);
        assert.equal(preview(row).hidden, true);
        assert.equal(preview(row).textContent, '');
    }
    assert.equal(load.mock.callCount(), 2);
    assert.equal(trash.list().length, 3);
    load.mock.mockImplementation(async () => null);
    await click(west);
    assert.equal(preview(west).hidden, true);
    assert.match(win.content.children.find(n => n.className === 'gt-status').textContent, /missing/);
});
