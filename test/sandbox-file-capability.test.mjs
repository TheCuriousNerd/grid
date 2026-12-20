// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createFileCapability, SANDBOX_FILE_LIMITS } from '../src/core/sandbox/FileCapability.js';

class Element {
    constructor(tag) { this.tagName = tag; this.children = []; this.listeners = new Map(); this.style = {}; this.textContent = ''; this.attributes = new Map(); }
    set innerHTML(value) { throw new Error(`Unsafe HTML sink: ${value}`); }
    append(...children) { this.children.push(...children); }
    setAttribute(key, value) { this.attributes.set(key, value); }
    addEventListener(type, fn) { if (!this.listeners.has(type)) this.listeners.set(type, new Set()); this.listeners.get(type).add(fn); }
    dispatch(type, extra = {}) { for (const fn of this.listeners.get(type) || []) fn({ target: this, isTrusted: true, ...extra }); }
}
const walk = node => [node, ...node.children.flatMap(walk)];
const hash = letter => letter.repeat(64);

function harness(t) {
    const oldDocument = globalThis.document;
    globalThis.document = { createElement: tag => new Element(tag) };
    t.after(() => { globalThis.document = oldDocument; });
    let current = true;
    let owner = 'alice';
    let layer = 2;
    let spaceId = 'space-2';
    let viewAllowed = true;
    let available = true;
    let sizeOverride = null;
    const abort = new AbortController();
    const windows = [], calls = [], adopted = [];
    const hostListeners = new Map();
    const world = new Map();
    const folders = new Map([['[]', []]]);
    const bytes = new Map();
    const addWorld = (id, options = {}) => {
        const data = { owner: options.owner || owner, name: options.name || id,
            mimeType: options.mimeType || 'text/plain', hash: options.hash || hash('a'),
            size: options.size ?? 5 };
        world.set(id, { id, type: options.type || 'core:file', data, visible: options.visible !== false });
        bytes.set(data.hash, options.bytes || new TextEncoder().encode('hello'));
        return world.get(id);
    };
    const addInventory = (cid, options = {}, path = []) => {
        const record = { cid, name: options.name || cid, mimeType: options.mimeType || 'text/plain',
            hash: options.hash || hash('b'), size: options.size ?? 5, isDirectory: options.isDirectory === true };
        const key = JSON.stringify(path);
        if (!folders.has(key)) folders.set(key, []);
        folders.get(key).push(record);
        if (record.isDirectory) folders.set(JSON.stringify([...path, cid]), []);
        else bytes.set(record.hash, options.bytes || new TextEncoder().encode('world'));
        return record;
    };
    const users = { getCurrentUser: () => ({ publicKey: owner }) };
    const spaces = { getActiveLayer: () => layer, getLayers: () => new Map([[layer, spaceId]]),
        getContext: () => ({ type: 'personal', owner, targetLayer: layer }) };
    const permissions = { can: (action, args) => { calls.push(['permission', action, args]); return viewAllowed; } };
    const entities = { get: id => world.get(id) };
    const inventory = { getItems: path => folders.get(JSON.stringify(path)) || [] };
    const ui = {
        inspectActiveWorld({ entityId, query, limit }) {
            let summaries = [...world.values()].map(entity => ({ id: entity.id, type: entity.type,
                name: entity.data.name, owner: entity.data.owner, visible: entity.visible }));
            if (entityId) summaries = summaries.filter(item => item.id === entityId);
            if (query) summaries = summaries.filter(item => item.type.includes(query));
            return { entities: summaries.slice(0, limit) };
        },
        createWindow(options) {
            const win = { ...options, closed: false, close() { if (win.closed) return; win.closed = true; options.onDispose(); } };
            windows.push(win);
            return win;
        }
    };
    const files = {
        async getLocalStorageStatus(key) { calls.push(['status', key]); return { available }; },
        async getAuthoritativeFileSize(id, meta) { calls.push(['size', id, meta.hash]); return sizeOverride ?? bytes.get(meta.hash)?.byteLength ?? null; },
    };
    const storage = {
        async loadBlobRange(key, start, end) {
            calls.push(['range', key, start, end]);
            const value = bytes.get(key);
            return value && new Blob([value.slice(start, end)]);
        }
    };
    const modules = new Map([
        ['core.users', users], ['core.spaces', spaces], ['core.permissions', permissions],
        ['core.entities', entities], ['core.inventory', inventory], ['core.ui', ui], ['core.files', files],
        ['core.storage', storage]
    ]);
    const grid = { modules: { get: id => modules.has(id) ? { api: modules.get(id) } : null } };
    const ctx = { signal: abort.signal, use: fn => adopted.push(fn),
        on(event, fn) { if (!hostListeners.has(event)) hostListeners.set(event, []); hostListeners.get(event).push(fn); } };
    const capability = createFileCapability({ grid, ctx, moduleId: 'ext.test', isCurrent: () => current });
    t.after(capability.dispose);
    const run = (op, args = {}) => capability.operations[`files.${op}`].run(args);
    const buttons = () => walk(windows.at(-1).content).filter(node => node.tagName === 'button');
    return { capability, run, addWorld, addInventory, world, folders, bytes, windows, buttons, calls, adopted, abort,
        stale() { current = false; }, setOwner(value) { owner = value; }, setLayer(value) { layer = value; }, setSpaceId(value) { spaceId = value; },
        setViewAllowed(value) { viewAllowed = value; }, setAvailable(value) { available = value; },
        setSize(value) { sizeOverride = value; }, modules,
        emitHost(event, value = {}) { for (const fn of hostListeners.get(event) || []) fn(value); } };
}

async function choose(h, index = 0) {
    const result = h.run('pick');
    h.buttons()[index].dispatch('click');
    return await result;
}

test('host picker gives the Worker only an opaque handle after a trusted choice', async t => {
    const h = harness(t);
    h.addWorld('owned', { name: '<img src=x onerror=alert(1)>', hash: hash('a') });
    h.addWorld('other', { owner: 'bob', hash: hash('c') });
    h.addWorld('hidden', { visible: false, hash: hash('d') });
    h.addWorld('binary', { mimeType: 'application/octet-stream', hash: hash('e') });
    h.addInventory('note', { name: 'Inventory note', hash: hash('b') });
    const pending = h.run('pick');
    assert.equal(h.windows.length, 1);
    assert.match(h.windows[0].title, /ext\.test · sandbox-v1 · Select a text file/);
    assert.equal(h.windows[0].placeable, false);
    assert.equal(h.buttons().length, 3, 'only eligible owned text plus Inventory and Cancel appear');
    assert.match(h.buttons()[0].textContent, /<img src=x onerror=alert\(1\)>/);
    assert.equal(h.calls.filter(call => call[0] === 'range').length, 0);
    h.buttons()[0].dispatch('click', { isTrusted: false });
    assert.equal(h.windows[0].closed, false);
    h.buttons()[0].dispatch('click');
    const selected = await pending;
    assert.deepEqual(Object.keys(selected).sort(), ['handle', 'mimeType', 'name', 'size', 'source']);
    assert.match(selected.handle, /^[a-f0-9-]{36}$/);
    assert.equal(selected.name, '<img src=x onerror=alert(1)>');
    assert.equal(selected.source, 'world');
    assert.equal(JSON.stringify(selected).includes(hash('a')), false);
    assert.deepEqual(await h.run('readText', { handle: selected.handle }), { text: 'hello' });
    assert.equal(h.calls.filter(call => call[0] === 'range').length, 1);
    assert.deepEqual(h.calls.find(call => call[0] === 'range').slice(2), [0, SANDBOX_FILE_LIMITS.textBytes + 1]);
    assert.equal(h.run('release', { handle: selected.handle }), null);
    await assert.rejects(h.run('readText', { handle: selected.handle }), /stale/);
    assert.ok(Object.values(h.capability.operations).every(op => op.permission === 'files.read'));
});

test('Inventory selection survives only while the selected per-user record and hash remain current', async t => {
    const h = harness(t);
    h.addInventory('folder', { isDirectory: true });
    const entry = h.addInventory('note', { hash: hash('b') }, ['folder']);
    const selected = await choose(h);
    assert.equal(selected.source, 'inventory');
    assert.deepEqual(await h.run('readText', { handle: selected.handle }), { text: 'world' });
    entry.hash = hash('c');
    await assert.rejects(h.run('readText', { handle: selected.handle }), /changed/);
    assert.equal(h.calls.filter(call => call[0] === 'range').length, 1, 'stale record does not read a replacement');
});

test('active-world changes, view denial and profile changes revoke or reject selected files', async t => {
    const h = harness(t);
    h.addWorld('owned');
    const selected = await choose(h);
    h.setLayer(3);
    await assert.rejects(h.run('readText', { handle: selected.handle }), /changed/);
    h.setLayer(2);
    h.setViewAllowed(false);
    await assert.rejects(h.run('readText', { handle: selected.handle }), /changed/);
    h.setViewAllowed(true);
    h.setOwner('bob');
    await assert.rejects(h.run('readText', { handle: selected.handle }), /revoked/);
    assert.equal(h.calls.filter(call => call[0] === 'range').length, 0);
});

test('only locally available files are selected; no download or peer transfer is requested', async t => {
    const h = harness(t);
    h.addWorld('owned');
    h.setAvailable(false);
    const pending = h.run('pick');
    h.buttons()[0].dispatch('click');
    await Promise.resolve(); await Promise.resolve();
    assert.equal(h.windows[0].closed, false, 'unavailable selection stays in picker');
    assert.equal(h.calls.filter(call => call[0] === 'range').length, 0);
    h.buttons().at(-1).dispatch('click');
    assert.equal(await pending, null);
    assert.equal(h.windows[0].closed, true);
});

test('authoritative size, actual Blob size and strict UTF-8 bound reads before sending content', async t => {
    const h = harness(t);
    h.addWorld('owned');
    const selected = await choose(h);
    h.setSize(SANDBOX_FILE_LIMITS.textBytes + 1);
    await assert.rejects(h.run('readText', { handle: selected.handle }), /size quota/);
    assert.equal(h.calls.filter(call => call[0] === 'range').length, 0, 'large bytes are not range-read');
    h.setSize(1);
    h.bytes.set(hash('a'), new Uint8Array(SANDBOX_FILE_LIMITS.textBytes + 1));
    await assert.rejects(h.run('readText', { handle: selected.handle }), /oversized/);
    h.bytes.set(hash('a'), Uint8Array.of(0xff));
    await assert.rejects(h.run('readText', { handle: selected.handle }), /encoded data/);
});

test('malformed calls, concurrent picker, quotas, abort and stale handles fail closed', async t => {
    const h = harness(t);
    h.addWorld('owned');
    for (const args of [{ url: 'file:///secret' }, { path: '/tmp/x' }, Object.create({})]) {
        assert.throws(() => h.run('pick', args), /arguments/);
    }
    const pending = h.run('pick');
    assert.throws(() => h.run('pick'), /already open/);
    h.abort.abort();
    assert.equal(await pending, null);
    assert.equal(h.windows[0].closed, true);
    assert.equal(h.adopted.length, 1);
    await assert.rejects(h.run('readText', { handle: 'x' }), /revoked/);
});

test('pending async read rechecks generation and selected file after local storage yields', async t => {
    const h = harness(t);
    h.addWorld('owned');
    const selected = await choose(h);
    let release;
    h.modules.get('core.files').getLocalStorageStatus = () => new Promise(resolve => { release = resolve; });
    const pending = h.run('readText', { handle: selected.handle });
    h.world.delete('owned');
    release({ available: true });
    await assert.rejects(pending, /available/);
    assert.equal(h.calls.filter(call => call[0] === 'range').length, 0);
});

test('cancel during a pending local-availability check cannot grant a late file handle', async t => {
    const h = harness(t);
    h.addWorld('owned');
    let release;
    h.modules.get('core.files').getLocalStorageStatus = () => new Promise(resolve => { release = resolve; });
    const pending = h.run('pick');
    h.buttons()[0].dispatch('click');
    h.buttons().at(-1).dispatch('click');
    assert.equal(await pending, null);
    release({ available: true });
    await Promise.resolve(); await Promise.resolve();
    assert.equal(h.windows[0].closed, true);
    // The cancelled attempt must not consume a handle slot. Four later
    // selections are still possible after availability returns immediately.
    h.modules.get('core.files').getLocalStorageStatus = async () => ({ available: true });
    for (let index = 0; index < SANDBOX_FILE_LIMITS.handles; index++) {
        assert.ok((await choose(h)).handle);
    }
    assert.throws(() => h.run('pick'), /handle quota/);
});

test('repeated cancelled pickers have a bounded prompt budget', async t => {
    const h = harness(t);
    h.addWorld('owned');
    for (let index = 0; index < SANDBOX_FILE_LIMITS.pickerRequests; index++) {
        const pending = h.run('pick');
        h.buttons().at(-1).dispatch('click');
        assert.equal(await pending, null);
    }
    assert.throws(() => h.run('pick'), /picker quota/);
});


test('world file consent never revives after a world event even when the same layer and entity return', async t => {
    const h = harness(t);
    h.addWorld('owned');
    h.addInventory('note');
    const inventory = await choose(h, 1);
    assert.equal(inventory.source, 'inventory');
    let world = await choose(h, 0);
    for (const event of ['context:changed', 'layer:changed', 'space:loaded',
        'layer:runtime-loaded', 'layer:runtime-released', 'layer:deleted']) {
        h.emitHost(event);
        await assert.rejects(h.run('readText', { handle: world.handle }), /stale/);
        assert.deepEqual(await h.run('readText', { handle: inventory.handle }), { text: 'world' },
            'world transitions do not revoke separately selected Inventory content');
        if (event !== 'layer:deleted') world = await choose(h, 0);
    }
});

test('a changed space identity invalidates world content on the same numeric layer without an event', async t => {
    const h = harness(t);
    h.addWorld('owned');
    const selected = await choose(h);
    h.setSpaceId('replacement-space');
    await assert.rejects(h.run('readText', { handle: selected.handle }), /changed/);
    assert.equal(h.calls.filter(call => call[0] === 'range').length, 0);
});

test('a world transition while a bounded range read is pending cannot deliver file text', async t => {
    const h = harness(t);
    h.addWorld('owned');
    const selected = await choose(h);
    let finishRange;
    h.modules.get('core.storage').loadBlobRange = () => new Promise(resolve => { finishRange = resolve; });
    const pending = h.run('readText', { handle: selected.handle });
    await Promise.resolve(); await Promise.resolve();
    assert.equal(typeof finishRange, 'function');
    h.emitHost('context:changed');
    finishRange(new Blob(['hello']));
    await assert.rejects(pending, /changed/);
});
