// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';
import { computeCodeIntegrity } from '../src/core/ModuleManager.js';
import { prepareSpaceModuleSources, readSpaceModuleSource } from '../src/modules/core/components/SpaceModuleSources.js';
import {
    createSpaceRequiredModuleComponentDefinition,
    SpaceRequiredModuleComponentRuntime,
    requiredModuleProperties, requiredModuleList,
    reviewRequiredSpaceModules
} from '../src/modules/core/components/builtins/SpaceRequiredModuleComponent.js';

function fixture({ accept = true, confirm, load, state } = {}) {
    const definition = createSpaceRequiredModuleComponentDefinition();
    const component = { properties: { ...definition.defaultProperties, moduleId: 'ext.example', url: 'https://example.com/module.js', purpose: 'Space tools' } };
    const calls = { reviews: [], loads: [], messages: [] };
    const modules = {
        get: () => ({ api: {
            confirm: async (options) => { calls.reviews.push(options); return confirm ? confirm(options) : accept; },
            showNotification: (text) => calls.messages.push(text)
        } }),
        has: () => !!state,
        getState: () => state,
        getInstalled: () => [],
        acquireSpaceModule: async (options) => {
            calls.loads.push({ code: options.code, options });
            return load ? load(options.code, options) : true;
        }
    };
    const runtime = new SpaceRequiredModuleComponentRuntime({
        grid: { modules }, target: { kind: 'space', id: 0 }, getComponent: () => component
    });
    return { runtime, component, calls, modules };
}

const source = 'export const manifest = { id: "ext.example" }; export default { onLoad() {} };';
function mockFetch(t, code = source) {
    let count = 0;
    t.mock.method(globalThis, 'fetch', async () => { count++; return new Response(code); });
    return () => count;
}

test('Required Module is repeatable and restricted to active spaces', () => {
    const def = createSpaceRequiredModuleComponentDefinition();
    assert.deepEqual(def.targets, ['space']);
    assert.equal(def.runtimeScope, 'active');
    assert.equal(def.allowMultiple, true);
    assert.equal(requiredModuleProperties({}), null);
    for (const url of ['javascript:alert(1)', 'file:///tmp/a.js', 'https://user:secret@example.com/a.js']) {
        assert.throws(() => requiredModuleProperties({ moduleId: 'ext.test', url }));
    }
    assert.throws(() => requiredModuleProperties({ moduleId: 'core.ui', url: 'https://example.com/a.js' }));
});

test('reviews before evaluation and retains the exact bounded source for space activation', async (t) => {
    const fetchCount = mockFetch(t);
    let approve;
    const f = fixture({ confirm: () => new Promise((resolve) => { approve = resolve; }) });
    const pending = f.runtime.request();
    while (!approve) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(f.calls.loads.length, 0);
    const review = f.calls.reviews[0];
    assert.equal(review.confirmLabel, 'Load module');
    const shown = review.blocks.map((block) => block.text).join('\n');
    for (const expected of ['ext.example', 'https://example.com/module.js', 'Space tools', 'sha256-', 'advisory', 'disabled at launch']) assert.ok(shown.includes(expected));
    approve(true);
    assert.equal(await pending, true);
    assert.equal(fetchCount(), 1);
    assert.equal(f.calls.loads[0].code, source);
    assert.equal(f.calls.loads[0].options.forceEnable, true);
    assert.match(f.calls.loads[0].options.integrity, /^sha256-[a-f0-9]{64}$/);
    await f.runtime.handleEvent('space-enter');
    assert.equal(f.calls.reviews.length, 1);
});

test('declining never evaluates source and retry requires another review', async (t) => {
    mockFetch(t);
    const f = fixture({ accept: false });
    assert.equal(await f.runtime.request(), false);
    assert.equal(f.calls.loads.length, 0);
    await f.runtime.request({ retry: true });
    assert.equal(f.calls.reviews.length, 2);
    assert.ok(f.calls.messages.some((text) => text.includes('was not loaded')));
});

test('leaving the space cancels review and prevents late evaluation', async (t) => {
    mockFetch(t);
    let approve;
    const f = fixture({ confirm: () => new Promise((resolve) => { approve = resolve; }) });
    const pending = f.runtime.request();
    while (!approve) await new Promise((resolve) => setImmediate(resolve));
    f.runtime.destroy();
    assert.equal(f.calls.reviews[0].signal.aborted, true);
    approve(true);
    assert.equal(await pending, false);
    assert.equal(f.calls.loads.length, 0);
});

test('changing a requirement during review invalidates consent', async (t) => {
    mockFetch(t);
    let approve;
    const f = fixture({ confirm: () => new Promise((resolve) => { approve = resolve; }) });
    const pending = f.runtime.request();
    while (!approve) await new Promise((resolve) => setImmediate(resolve));
    f.component.properties.url = 'https://example.com/changed.js';
    approve(true);
    assert.equal(await pending, false);
    assert.equal(f.calls.loads.length, 0);
});

test('integrity failures and oversized sources fail before review or evaluation', async (t) => {
    mockFetch(t);
    const pinned = fixture();
    pinned.component.properties.integrity = `sha256-${'0'.repeat(64)}`;
    assert.equal(await pinned.runtime.request(), false);
    assert.equal(pinned.calls.reviews.length, 0);
    assert.ok(pinned.calls.messages.some((text) => text.includes('integrity mismatch')));
    t.mock.restoreAll();
    mockFetch(t, 'x'.repeat(1024 * 1024 + 1));
    const large = fixture();
    assert.equal(await large.runtime.request(), false);
    assert.equal(large.calls.reviews.length, 0);
    assert.equal(large.calls.loads.length, 0);
});

test('existing active and disabled modules use temporary space activation', async (t) => {
    const count = mockFetch(t);
    const active = fixture({ state: 'active' });
    assert.equal(await active.runtime.request(), true);
    const disabled = fixture({ state: 'disabled' });
    assert.equal(await disabled.runtime.request(), true);
    assert.equal(count(), 0);
    assert.equal(disabled.calls.loads.length, 1);
    assert.deepEqual(active.calls.messages, []);
    assert.deepEqual(disabled.calls.messages, []);
    // Context reconciliation and retry may repeat acquisition without
    // adding duplicate success/progress toasts.
    await disabled.runtime.request({ retry: true });
    assert.equal(disabled.calls.loads.length, 2);
    assert.deepEqual(disabled.calls.messages, []);
});

test('multiple cards serialize reviews and report load failures', async (t) => {
    mockFetch(t);
    let approve;
    const first = fixture({ confirm: () => new Promise((resolve) => { approve = resolve; }) });
    const second = fixture({ load: () => { throw new Error('missing dependency'); } });
    const a = first.runtime.request();
    const b = second.runtime.request();
    while (!approve) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(second.calls.reviews.length, 0);
    approve(false);
    await a;
    assert.equal(await b, false);
    assert.equal(second.calls.reviews.length, 1);
    assert.ok(second.calls.messages.some((text) => text.includes('missing dependency')));
});

test('staged authoring stays inert until promotion and updates invalidate open review', async (t) => {
    mockFetch(t);
    let approve;
    const f = fixture({ confirm: () => new Promise((resolve) => { approve = resolve; }) });
    f.runtime.staging = true;
    f.runtime.start();
    assert.equal(await f.runtime.request(), false);
    assert.equal(f.calls.reviews.length, 0);
    f.runtime.promote();
    while (!approve) await new Promise((resolve) => setImmediate(resolve));
    const first = f.runtime.pending;
    const signal = f.calls.reviews[0].signal;
    f.component.properties.purpose = 'Updated purpose';
    f.runtime.update();
    assert.equal(signal.aborted, true);
    f.runtime.destroy();
    approve(true);
    await first;
    await f.runtime.pending;
    assert.equal(f.calls.loads.length, 0);
});


test('mandatory requirements cancel entry on decline; optional and disabled cards do not gate entry', async (t) => {
    mockFetch(t);
    assert.equal(createSpaceRequiredModuleComponentDefinition().defaultProperties.kickOnDecline, false);
    for (const scenario of ['optional', 'disabled', 'decline', 'accept', 'stale']) {
        const f = fixture({ accept: scenario === 'accept' });
        const component = { ...f.component, type: 'space-required-module', enabled: scenario !== 'disabled' };
        component.properties.kickOnDecline = scenario !== 'optional';
        const result = await reviewRequiredSpaceModules({ modules: f.modules }, [component], {
            isCurrent: () => scenario !== 'stale'
        });
        assert.equal(result, ['optional', 'disabled', 'accept'].includes(scenario), scenario);
        assert.equal(f.calls.reviews.length, ['decline', 'accept'].includes(scenario) ? 1 : 0);
        assert.equal(f.calls.loads.length, scenario === 'accept' ? 1 : 0);
        if (scenario === 'decline') {
            assert.ok(f.calls.reviews[0].blocks.some((block) => block.text.includes('stay where you are')));
        }
    }
});

test('UI teardown cancels review without treating it as a visitor decline', async (t) => {
    mockFetch(t);
    let approve;
    let returned = 0;
    const f = fixture({ confirm: () => new Promise((resolve) => { approve = resolve; }) });
    f.component.properties.kickOnDecline = true;
    const originalGet = f.modules.get;
    f.modules.get = (id) => id === 'core.spaces' ? { api: {
        getContext: () => ({ type: 'visiting', owner: 'host', targetLayer: 0 }),
        getActiveLayer: () => 0, returnHome: () => { returned++; return true; }
    } } : originalGet(id);
    f.runtime.start();
    while (!approve) await new Promise((resolve) => setImmediate(resolve));
    const pending = f.runtime.pending;
    f.runtime.onUIUnload({ id: 'core.ui' });
    approve(false);
    await pending;
    assert.equal(returned, 0);
    assert.equal(f.calls.loads.length, 0);
    f.runtime.destroy();
});


test('Force enable defaults on and migration preserves existing requirements', () => {
    const definition = createSpaceRequiredModuleComponentDefinition();
    assert.equal(definition.defaultProperties.forceEnable, true);
    const upgraded = definition.migrations[1]({ id: 'required', type: definition.type, version: 1,
        properties: { moduleId: 'ext.example', kickOnDecline: true } });
    assert.equal(upgraded.version, 2);
    assert.deepEqual(upgraded.properties, { moduleId: 'ext.example', kickOnDecline: true, forceEnable: true });
});

test('a single component reviews a bounded, deduplicated module list in order', async (t) => {
    mockFetch(t);
    const f = fixture();
    f.component.properties.modules = [
        { moduleId: 'ext.first', url: 'https://example.com/first.js' },
        { moduleId: 'ext.second', url: 'https://example.com/second.js' },
        { moduleId: 'ext.first', url: 'https://example.com/first.js' }
    ];
    assert.equal(await f.runtime.request(), true);
    assert.deepEqual(f.calls.loads.map((entry) => entry.options.id), ['ext.first', 'ext.second']);
    assert.equal(f.calls.reviews.length, 2);
    assert.deepEqual(f.calls.messages, [], 'successful list activation adds no routine toasts');
    assert.throws(() => requiredModuleList({ modules: Array(17).fill({ moduleId: 'ext.a' }) }), /16/);
    const legacy = createSpaceRequiredModuleComponentDefinition().migrations[2]({ version: 2,
        properties: { moduleId: 'ext.old', url: '/old.js', kickOnDecline: true, forceEnable: false } });
    assert.equal(legacy.version, 3);
    assert.equal(legacy.properties.modules[0].moduleId, 'ext.old');
    assert.equal(legacy.properties.modules[0].url, '/old.js');
    assert.equal(legacy.properties.kickOnDecline, true);
    assert.equal(legacy.properties.forceEnable, false);
});

test('sharing installed modules publishes exact pinned source and external dependencies as files', async () => {
    const writes = [];
    const code = 'export default {}';
    const integrity = await computeCodeIntegrity(code);
    const grid = { modules: {
        getInstalled: () => [
            { id: 'ext.game', code, integrity, dependencies: ['core.ui', 'ext.base'] },
            { id: 'ext.base', code, integrity }
        ],
        get: () => ({ api: {
            async storeFile(file) { writes.push(await file.text()); return { name: file.name, hash: integrity.slice(7), size: file.size }; },
            async prepareManifestForCurrentSpace(artifact) { return { ...artifact, owner: 'host', shareCapability: { data: { space: { type: 'personal', ownerPublicKey: 'host', layerId: 3 } } } }; }
        } })
    } };
    const shared = await prepareSpaceModuleSources(grid, 'ext.game');
    assert.deepEqual(shared.map((entry) => entry.moduleId), ['ext.base', 'ext.game']);
    assert.deepEqual(writes, [code, code]);
    assert.ok(shared.every((entry) => !entry.url && entry.artifact.shareCapability && entry.integrity === integrity));
    await assert.rejects(prepareSpaceModuleSources(grid, 'ext.missing'), /Install/);
    await assert.rejects(prepareSpaceModuleSources(grid, 'ext.game', { isCurrent: () => false }), /cancelled/);
});

test('shared source transfers before review without evaluating it, validates space and hash, and releases its reference', async () => {
    const code = 'throw new Error("must not execute during review")';
    const integrity = await computeCodeIntegrity(code);
    const artifact = { hash: integrity.slice(7), size: new Blob([code]).size, owner: 'host', name: 'game.js',
        shareCapability: { data: { space: { type: 'personal', ownerPublicKey: 'host', layerId: 3 } } } };
    let available = false;
    let registered = 0;
    let released = 0;
    const grid = { modules: { get: () => ({ api: {
        registerAssetReference() { registered++; return true; },
        unregisterAssetReference() { released++; },
        async ensureBlob() { return available ? new Blob([code]) : null; },
        async requestTransfer() { available = true; return { ok: true }; }
    } }) } };
    assert.equal(await readSpaceModuleSource(grid, artifact, { space: { owner: 'host', layerId: 3 } }), code);
    assert.equal(registered, 1);
    assert.equal(released, 1);
    await assert.rejects(readSpaceModuleSource(grid, artifact, { space: { owner: 'other', layerId: 3 } }), /different space/);
    await assert.rejects(readSpaceModuleSource(grid, { ...artifact, hash: 'a'.repeat(64) }), /integrity mismatch/);
    assert.equal(released, 2);
});


test('migrated and edited per-module purposes reach the visitor review as plain text', async (t) => {
    mockFetch(t);
    const def = createSpaceRequiredModuleComponentDefinition();
    const migrated = def.migrations[2]({ version: 2, properties: {
        moduleId: 'ext.example', url: 'https://example.com/module.js', purpose: 'Original author purpose'
    } });
    assert.equal(migrated.properties.modules[0].purpose, 'Original author purpose');
    for (const purpose of ['Original author purpose', 'Puzzle <rules> & scoring', '']) {
        const f = fixture();
        f.component.properties = JSON.parse(JSON.stringify({ ...migrated.properties, modules: [
            { ...migrated.properties.modules[0], purpose }
        ] }));
        assert.equal(await f.runtime.request(), true);
        assert.equal(f.calls.reviews[0].blocks.find((block) =>
            block.label === 'Purpose supplied by the space author').text, purpose || 'No purpose provided.');
    }
});
