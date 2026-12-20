// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';

import { ModuleManager } from '../src/core/ModuleManager.js';
import { LegacyManager } from '../src/modules/core/legacy/LegacyManager.js';
import { builtinMigrations, getLegacyModels, scanLegacyNamespaces } from '../src/modules/core/legacy/builtinMigrations.js';
import CoreLegacy from '../src/modules/core/legacy/index.js';
import CoreUpdate from '../src/modules/core/update/index.js';

const OWN_KEY = `04${'ab'.repeat(64)}`;
const OTHER_KEY = `04${'cd'.repeat(64)}`;

class FakeLocalStorage {
    constructor() {
        this.map = new Map();
    }
    get length() {
        return this.map.size;
    }
    key(index) {
        return [...this.map.keys()][index] ?? null;
    }
    getItem(key) {
        return this.map.has(key) ? this.map.get(key) : null;
    }
    setItem(key, value) {
        this.map.set(key, String(value));
    }
    removeItem(key) {
        this.map.delete(key);
    }
}

function withLocalStorage(t, seed = {}) {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    const fake = new FakeLocalStorage();
    for (const [key, value] of Object.entries(seed)) fake.setItem(key, value);
    Object.defineProperty(globalThis, 'localStorage', {
        value: fake, configurable: true, writable: true
    });
    t.after(() => {
        if (original) Object.defineProperty(globalThis, 'localStorage', original);
        else delete globalThis.localStorage;
    });
    return fake;
}

function makeGrid({ session = null } = {}) {
    const modules = new Map();
    const grid = {
        moduleId: 'core.legacy',
        profileManager: { getSession: () => session },
        modules: {
            on() {},
            off() {},
            emit() {},
            get: (id) => modules.get(id) || null
        }
    };
    return { grid, modules };
}

function makeCtx() {
    return { signal: new AbortController().signal };
}

function makeManager(options = {}) {
    const { grid, modules } = makeGrid(options);
    const manager = new LegacyManager(grid, makeCtx());
    manager.init(null);
    return { manager, grid, modules };
}

// Map-backed core.storage stand-in matching the fields the built-in
// migrations reach: manager.namespace/legacyFiles plus the preference and
// file halves of the api.
function makeStorageModule({ namespace = 'grid-profile-abc123', legacyFiles = false, prefs = {}, files = {} } = {}) {
    const prefStore = new Map(Object.entries(prefs));
    const fileStore = new Map(Object.entries(files));
    return {
        manager: { namespace, legacyFiles },
        api: {
            get: (key, fallback = null) => prefStore.has(key) ? prefStore.get(key) : fallback,
            set: (key, value) => { prefStore.set(key, value); return true; },
            remove: (key) => prefStore.delete(key),
            readFile: async (name) => fileStore.has(name) ? fileStore.get(name) : null,
            saveFile: async (name, content) => { fileStore.set(name, content); return true; }
        },
        prefStore,
        fileStore
    };
}

function silencedWarnings(fn) {
    const originalWarn = console.warn;
    console.warn = () => {};
    try {
        return fn();
    } finally {
        console.warn = originalWarn;
    }
}

// --- Registry ---------------------------------------------------------------

test('register validates entries and enforces ownership', async () => {
    const { manager } = makeManager();

    assert.throws(() => manager.register({ id: 'a:b', title: 'x', detect: () => ({}) }, {}),
        /owner module id/, 'owner is required');
    assert.throws(() => manager.register({ id: 'Bad Id', title: 'x', detect: () => ({}) }, { owner: 'core.legacy' }),
        /ids must be/, 'id charset is enforced');
    assert.throws(() => manager.register({ id: 'core.legacy:x', title: 'x' }, { owner: 'core.legacy' }),
        /requires a detect/, 'detect is required');

    const dispose = manager.register({
        id: 'ext.a:thing', title: 'Thing', detect: () => ({ present: false })
    }, { owner: 'ext.a' });
    assert.equal(typeof dispose, 'function');

    const refused = silencedWarnings(() => manager.register({
        id: 'ext.a:thing', title: 'Imposter', detect: () => ({ present: false })
    }, { owner: 'ext.b' }));
    assert.equal(refused, null, 'a foreign duplicate is refused');

    dispose();
    assert.equal(manager.list().length, 0, 'the disposer removes the entry');
});

test('purgeByOwner drops a dead owner and captureState carries only foreign entries', async () => {
    const { manager } = makeManager();
    manager.register({ id: 'core.legacy:own', title: 'Own', detect: () => ({ present: false }) },
        { owner: 'core.legacy' });
    manager.register({ id: 'ext.a:theirs', title: 'Theirs', detect: () => ({ present: false }) },
        { owner: 'ext.a' });

    const carried = manager.captureState();
    assert.deepEqual([...carried.entries.keys()], ['ext.a:theirs'],
        'own entries are re-registered on reload, foreign entries are carried');

    manager.purgeByOwner('ext.a');
    assert.deepEqual(manager.list().map((entry) => entry.id), ['core.legacy:own']);
});

test('scan contains a throwing detect to its entry', async () => {
    const { manager } = makeManager();
    manager.register({
        id: 'core.legacy:broken', title: 'Broken',
        detect: () => { throw new Error('nope'); }
    }, { owner: 'core.legacy' });
    manager.register({
        id: 'core.legacy:present', title: 'Present',
        detect: () => ({ present: true, detail: 'found it' })
    }, { owner: 'core.legacy' });

    const results = await manager.scan();
    const broken = results.find((result) => result.id === 'core.legacy:broken');
    const present = results.find((result) => result.id === 'core.legacy:present');
    assert.equal(broken.error, 'nope');
    assert.equal(broken.present, null);
    assert.equal(present.present, true);
    assert.equal(present.detail, 'found it');
});

test('migrate re-detects first, refuses report-only entries, and reports the after-state', async () => {
    const { manager } = makeManager();
    let legacyThere = false;
    let migrateCalls = 0;
    manager.register({
        id: 'core.legacy:thing', title: 'Thing',
        detect: () => ({ present: legacyThere }),
        migrate: () => {
            migrateCalls++;
            legacyThere = false;
            return { migrated: true };
        }
    }, { owner: 'core.legacy' });
    manager.register({
        id: 'core.legacy:report', title: 'Report',
        detect: () => ({ present: true, detail: 'user decision needed' })
    }, { owner: 'core.legacy' });

    const clean = await manager.migrate('core.legacy:thing');
    assert.equal(clean.skipped, 'not-present');
    assert.equal(migrateCalls, 0, 'a stale scan result never drives a write');

    legacyThere = true;
    const migrated = await manager.migrate('core.legacy:thing');
    assert.equal(migrated.ok, true);
    assert.equal(migrated.stillPresent, false);
    assert.equal(migrateCalls, 1);

    const reportOnly = await manager.migrate('core.legacy:report');
    assert.equal(reportOnly.skipped, 'report-only');
    assert.equal(reportOnly.ok, false);

    const unknown = await manager.migrate('core.legacy:missing');
    assert.equal(unknown.skipped, 'unknown');
});

test('migrateAll runs actionable entries and lists report-only ones', async () => {
    const { manager } = makeManager();
    let cleaned = false;
    manager.register({
        id: 'core.legacy:auto', title: 'Auto',
        detect: () => ({ present: !cleaned }),
        migrate: () => { cleaned = true; return { migrated: true }; }
    }, { owner: 'core.legacy' });
    manager.register({
        id: 'core.legacy:manual', title: 'Manual',
        detect: () => ({ present: true, detail: 'needs the user' })
    }, { owner: 'core.legacy' });

    const reports = await manager.migrateAll();
    assert.equal(reports.find((report) => report.id === 'core.legacy:auto').ok, true);
    const manual = reports.find((report) => report.id === 'core.legacy:manual');
    assert.equal(manual.skipped, 'report-only');
    assert.equal(manual.ok, false, 'a present report-only entry is not "done"');
    assert.equal(cleaned, true);
});

// --- Built-in: preference namespaces ---------------------------------------

function builtin(id) {
    const entry = builtinMigrations().find((candidate) => candidate.id === id);
    assert.ok(entry, `builtin ${id} exists`);
    return entry;
}

const tools = (grid) => ({ grid, signal: new AbortController().signal });

test('scanLegacyNamespaces groups old namespaces and skips modern ones', (t) => {
    withLocalStorage(t, {
        'grid:foo': '"1"',
        'grid:identity': JSON.stringify({ publicKeyHex: OWN_KEY }),
        'grid-alex:bar': '"2"',
        'grid-profile-abc123:baz': '"3"'
    });
    const namespaces = scanLegacyNamespaces();
    assert.deepEqual([...namespaces.keys()].sort(), ['grid', 'grid-alex']);
    assert.equal(namespaces.get('grid').identityPublicKey, OWN_KEY);
    assert.equal(namespaces.get('grid-alex').identityPublicKey, null);
});

test('preference cleanup copies forward, removes its own namespace, and leaves foreign identities', async (t) => {
    const fake = withLocalStorage(t, {
        'grid:someSetting': '"kept"',
        'grid:copied': '"already"',
        'grid:identity': JSON.stringify({ publicKeyHex: OWN_KEY }),
        'grid:userProfile': JSON.stringify({ publicKey: OWN_KEY }),
        'grid-other:identity': JSON.stringify({ publicKeyHex: OTHER_KEY }),
        'grid-other:pref': '"theirs"',
        'grid-profile-abc123:copied': '"mine"'
    });
    const { grid, modules } = makeGrid({ session: { profile: { publicKey: OWN_KEY } } });
    modules.set('core.storage', makeStorageModule({ namespace: 'grid-profile-abc123' }));

    const entry = builtin('core.legacy:preference-namespaces');
    const detected = await entry.detect(tools(grid));
    assert.equal(detected.present, true);

    const outcome = await entry.migrate(tools(grid));
    assert.equal(outcome.migrated, true);

    assert.equal(fake.getItem('grid:someSetting'), null, 'own namespace is emptied');
    assert.equal(fake.getItem('grid:identity'), null, 'redundant plaintext secrets go too');
    assert.equal(fake.getItem('grid-profile-abc123:someSetting'), '"kept"',
        'an uncopied preference is copied forward before deletion');
    assert.equal(fake.getItem('grid-profile-abc123:copied'), '"mine"',
        'an already-copied preference is not overwritten');
    assert.equal(fake.getItem('grid-other:pref'), '"theirs"', 'a foreign identity namespace is untouched');
    assert.equal(fake.getItem('grid-other:identity'), JSON.stringify({ publicKeyHex: OTHER_KEY }));
});

test('a namespace with an unreadable identity is never cleanable', async (t) => {
    const fake = withLocalStorage(t, {
        'grid-old:identity': '{corrupted-not-json',
        'grid-old:pref': '"theirs"',
        'grid:someSetting': '"mine"'
    });
    const { grid, modules } = makeGrid({ session: { profile: { publicKey: OWN_KEY } } });
    modules.set('core.storage', makeStorageModule({ namespace: 'grid-profile-abc123' }));

    const scanned = scanLegacyNamespaces();
    assert.notEqual(scanned.get('grid-old').identityPublicKey, null,
        'a present-but-unparseable secret must not read as absent');

    const entry = builtin('core.legacy:preference-namespaces');
    const outcome = await entry.migrate(tools(grid));
    assert.equal(outcome.migrated, true, 'the identity-free namespace still migrates');
    assert.equal(fake.getItem('grid:someSetting'), null);
    assert.equal(fake.getItem('grid-old:identity'), '{corrupted-not-json',
        'a corrupted identity may still be recoverable by hand; its namespace is untouched');
    assert.equal(fake.getItem('grid-old:pref'), '"theirs"');

    // And the report-only identity entry surfaces it for the user.
    const report = await builtin('core.legacy:plaintext-identity').detect(tools(grid));
    assert.equal(report.present, true);
    assert.match(report.detail, /grid-old/);
});

test('preference cleanup refuses while server documents are still migrating', async (t) => {
    withLocalStorage(t, { 'grid:someSetting': '"kept"' });
    const { grid, modules } = makeGrid({ session: { profile: { publicKey: OWN_KEY } } });
    modules.set('core.storage', makeStorageModule({ namespace: 'grid-profile-abc123', legacyFiles: true }));

    const entry = builtin('core.legacy:preference-namespaces');
    const outcome = await entry.migrate(tools(grid));
    assert.equal(outcome.migrated, false);
    assert.match(outcome.detail, /not finished migrating/);
    assert.equal(globalThis.localStorage.getItem('grid:someSetting'), '"kept"');
});

test('preference cleanup refuses without a profile session', async (t) => {
    withLocalStorage(t, { 'grid:someSetting': '"kept"' });
    const { grid, modules } = makeGrid();
    // No profile: the live namespace IS the legacy one.
    modules.set('core.storage', makeStorageModule({ namespace: 'grid' }));

    const entry = builtin('core.legacy:preference-namespaces');
    const outcome = await entry.migrate(tools(grid));
    assert.equal(outcome.migrated, false);
    assert.match(outcome.detail, /No profile session/);
    assert.equal(globalThis.localStorage.getItem('grid:someSetting'), '"kept"');
});

// --- Built-in: direct-message cache -----------------------------------------

test('dm cache migration copies history to the document before removing the cache', async (t) => {
    const history = { version: 1, threads: [[OWN_KEY, []]] };
    const fake = withLocalStorage(t, {
        'grid-profile-abc123:directMessages:v1': JSON.stringify(history)
    });
    const { grid, modules } = makeGrid({ session: { profile: { publicKey: OWN_KEY } } });
    const storage = makeStorageModule({ namespace: 'grid-profile-abc123' });
    modules.set('core.storage', storage);

    const entry = builtin('core.legacy:dm-cache');
    const detected = await entry.detect(tools(grid));
    assert.equal(detected.present, true);

    const outcome = await entry.migrate(tools(grid));
    assert.equal(outcome.migrated, true);
    assert.deepEqual(storage.fileStore.get('direct_messages.json'), history,
        'history is copied into the profile document');
    assert.equal(fake.getItem('grid-profile-abc123:directMessages:v1'), null);

    const after = await entry.detect(tools(grid));
    assert.equal(after.present, false);
});

test('dm cache migration only removes the cache when the document is confirmed', async (t) => {
    const fake = withLocalStorage(t, {
        'grid-profile-abc123:directMessages:v1': JSON.stringify({ version: 1, threads: [] })
    });
    const { grid, modules } = makeGrid();
    const storage = makeStorageModule({ namespace: 'grid-profile-abc123' });
    storage.api.saveFile = async () => false; // persistence is down
    modules.set('core.storage', storage);

    const entry = builtin('core.legacy:dm-cache');
    const outcome = await entry.migrate(tools(grid));
    assert.equal(outcome.migrated, false);
    assert.notEqual(fake.getItem('grid-profile-abc123:directMessages:v1'), null,
        'the cache stays when the document cannot be written');
});

// --- Built-in: install records ----------------------------------------------

test('install-record hygiene prunes core.* ids and keeps real externals', async () => {
    const { grid, modules } = makeGrid();
    const storage = makeStorageModule({
        prefs: {
            installedModules: [
                { id: 'ext.hello-grid', kind: 'url' },
                { id: 'core.voice' },
                'core.presence'
            ]
        }
    });
    modules.set('core.storage', storage);

    const entry = builtin('core.legacy:installed-records');
    const detected = await entry.detect(tools(grid));
    assert.equal(detected.present, true);
    assert.match(detected.detail, /core\.voice/);

    const outcome = await entry.migrate(tools(grid));
    assert.equal(outcome.migrated, true);
    assert.deepEqual(storage.prefStore.get('installedModules'), [{ id: 'ext.hello-grid', kind: 'url' }]);

    const after = await entry.detect(tools(grid));
    assert.equal(after.present, false);
});

// --- Built-in: plaintext identity (report-only) ------------------------------

test('plaintext identity reporting flags foreign identities and has no migrate', async (t) => {
    withLocalStorage(t, {
        'grid:identity': JSON.stringify({ publicKeyHex: OWN_KEY }),
        'grid-old:identity': JSON.stringify({ publicKeyHex: OTHER_KEY })
    });
    const { grid } = makeGrid({ session: { profile: { publicKey: OWN_KEY } } });

    const entry = builtin('core.legacy:plaintext-identity');
    assert.equal(entry.migrate, undefined, 'securing an identity needs the profile gate, not an unattended migration');

    const detected = await entry.detect(tools(grid));
    assert.equal(detected.present, true);
    assert.match(detected.detail, /grid-old/);
    assert.ok(!detected.detail.includes("'grid'"),
        "the current profile's own redundant plaintext is the preference cleanup's job");
});

test('builtins report absent without localStorage or their modules', async () => {
    const { grid } = makeGrid();
    for (const entry of builtinMigrations()) {
        const result = await entry.detect(tools(grid));
        assert.equal(result.present, false, `${entry.id} is absent on a bare install`);
    }
});

// --- Module lifecycle --------------------------------------------------------

test('core.legacy and core.update load, reload, and unload through the module manager', async () => {
    const manager = new ModuleManager({ profileManager: null });
    manager.modules.set('core.storage', {
        api: {
            get: (_key, fallback = null) => fallback,
            set: () => true,
            remove: () => {}
        }
    });

    await manager.loadModule('core.legacy', CoreLegacy);
    await manager.loadModule('core.update', CoreUpdate);
    const builtinCount = builtinMigrations().length;
    assert.equal(manager.get('core.legacy').api.listMigrations().length, builtinCount);

    // A foreign module's registration must survive a core.legacy reload.
    manager.get('core.legacy').api.registerMigration({
        id: 'ext.x:thing', title: 'Thing', detect: () => ({ present: false })
    }, { owner: 'ext.x' });
    await manager.reloadModule('core.legacy', CoreLegacy);
    await manager.reloadModule('core.update', CoreUpdate);
    const ids = manager.get('core.legacy').api.listMigrations().map((entry) => entry.id);
    assert.ok(ids.includes('ext.x:thing'), 'foreign registration carried across reload');
    assert.equal(ids.length, builtinCount + 1, 'builtins re-register exactly once');

    await manager.unloadModule('core.update', { force: true });
    await manager.unloadModule('core.legacy', { force: true });
    assert.equal(manager.has('core.legacy'), false);
    assert.equal(manager.has('core.update'), false);
});


test('model review matches detection and follows live world replacements without modifying models', async () => {
    const { grid, modules } = makeGrid();
    const legacy = { id: 'old', type: 'core:file', data: { name: 'Old.GLB', displayLabel: 'My model' } };
    const modern = { id: 'new', type: 'core:file', data: { name: 'New.glb', modelUpAxis: 'auto' } };
    const text = { id: 'text', type: 'core:file', data: { name: 'Notes.txt' } };
    const before = structuredClone(legacy);
    modules.set('core.entities', { api: { getAll: () => [legacy, modern, text] } });
    assert.deepEqual(getLegacyModels(grid), [{ id: 'old', name: 'My model' }]);
    const entry = builtin('core.legacy:model-up-axis');
    assert.equal((await entry.detect({ grid })).present, true);
    assert.equal(entry.migrate, undefined, 'review must not guess orientation');
    assert.deepEqual(legacy, before);
    legacy.data.modelUpAxis = 'y-up';
    assert.deepEqual(getLegacyModels(grid), []);
    assert.equal((await entry.detect({ grid })).present, false);
    modules.set('core.entities', { api: { getAll: () => [before] } });
    assert.equal(getLegacyModels(grid).length, 1);
    modules.delete('core.entities');
    assert.deepEqual(getLegacyModels(grid), []);
});
