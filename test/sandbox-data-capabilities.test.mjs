// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import { ScopedModuleStorage } from '../src/core/ModuleContext.js';
import { createDataCapabilities, normalizeNetworkOrigins, normalizeNetworkRequest, SANDBOX_DATA_LIMITS } from '../src/core/sandbox/DataCapabilities.js';

const origin = 'https://api.gridzero.app';
const url = `${origin}/data`;
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };

function harness(options = {}) {
    let current = true;
    const data = options.data || new Map();
    const ctx = { moduleId: options.moduleId || 'ext.data-test', signal: new AbortController().signal };
    const manager = { get: id => id === 'core.storage' ? { api: {
        get: (key, fallback) => data.has(key) ? data.get(key) : fallback,
        set: (key, value) => { data.set(key, structuredClone(value)); return true; },
        remove: key => data.delete(key),
    } } : undefined };
    const grid = { moduleId: ctx.moduleId, storage: new ScopedModuleStorage(manager, ctx.moduleId) };
    const capabilities = createDataCapabilities({ grid, ctx, moduleId: ctx.moduleId, isCurrent: () => current, networkOrigins: [origin], ...options });
    return { ...capabilities, grid, data, ctx, stale: () => { current = false; }, run: (op, args = {}) => capabilities.operations[op].run(args) };
}

test('storage operations expose only declared capability names and the module namespace', () => {
    const a = harness();
    assert.equal(a.operations['storage.get'].permission, 'storage');
    assert.equal(a.operations['network.request'].permission, 'network');
    a.run('storage.set', { key: 'settings', value: { theme: 'dark', items: [1, true, null] } });
    assert.deepEqual(a.run('storage.keys'), ['settings']);
    assert.deepEqual(a.run('storage.get', { key: 'settings' }), { theme: 'dark', items: [1, true, null] });
    assert.equal(a.run('storage.get', { key: 'absent' }), null);
    assert.deepEqual([...a.data.keys()], ['moduleData:v1:ext.data-test']);
    const b = harness({ data: a.data, moduleId: 'ext.other' });
    assert.deepEqual(b.run('storage.keys'), []);
    assert.equal(b.run('storage.get', { key: 'settings' }), null);
    const restarted = harness({ data: a.data });
    assert.deepEqual(restarted.run('storage.keys'), ['settings']);
    assert.equal(restarted.run('storage.remove', { key: 'settings' }), true);
    assert.equal(restarted.run('storage.remove', { key: 'settings' }), false);
    assert.deepEqual(restarted.run('storage.keys'), []);
});

test('storage reads and writes clone JSON rather than retaining caller objects', () => {
    const h = harness(); const input = { values: ['safe'] };
    h.run('storage.set', { key: 'prefs', value: input }); input.values[0] = 'changed';
    const result = h.run('storage.get', { key: 'prefs' }); result.values[0] = 'changed again';
    assert.deepEqual(h.run('storage.get', { key: 'prefs' }), { values: ['safe'] });
});

test('storage rejects extra caller fields, prototype hazards, getters, cycles and non JSON data', () => {
    const h = harness();
    for (const key of ['__proto__', 'constructor', 'prototype', '', 'a/b', 'x'.repeat(65)]) {
        assert.throws(() => h.run('storage.set', { key, value: 1 }), /storage key/);
    }
    assert.throws(() => h.run('storage.get', { key: 'a', moduleId: 'ext.victim' }), /arguments/);
    assert.throws(() => h.run('storage.keys', { prefix: 'core.' }), /arguments/);
    let called = false;
    const accessor = Object.defineProperty({}, 'key', { enumerable: true, get() { called = true; return 'a'; } });
    assert.throws(() => h.run('storage.get', accessor), /arguments/); assert.equal(called, false);
    const nestedAccessor = Object.defineProperty({}, 'value', { enumerable: true, get() { called = true; return 1; } });
    const cycle = {}; cycle.self = cycle;
    for (const value of [undefined, NaN, Infinity, 1n, new Date(), new Uint8Array(1), new Map(), cycle, nestedAccessor, JSON.parse('{"__proto__":{"polluted":true}}'), { constructor: {} }, Array(1)]) {
        assert.throws(() => h.run('storage.set', { key: 'value', value }), /JSON/);
    }
    assert.equal(called, false); assert.equal({}.polluted, undefined);
});

test('storage enforces UTF-8 value, total byte and total key quotas without evicting data', () => {
    const h = harness();
    assert.throws(() => h.run('storage.set', { key: 'large', value: 'é'.repeat(4096) }), /size quota/);
    for (let i = 0; i < 8; i++) h.run('storage.set', { key: `key${i}`, value: 'a'.repeat(8000) });
    assert.throws(() => h.run('storage.set', { key: 'extra', value: 'b'.repeat(8000) }), /size quota/);
    assert.equal(h.run('storage.keys').length, 8);
    h.run('storage.set', { key: 'key0', value: 'shorter' });
    h.run('storage.set', { key: 'extra', value: 'b'.repeat(8000) });
    const keys = harness();
    for (let i = 0; i < SANDBOX_DATA_LIMITS.storageKeys; i++) keys.run('storage.set', { key: `k${i}`, value: i });
    assert.throws(() => keys.run('storage.set', { key: 'last', value: 1 }), /key quota/);
    assert.equal(keys.run('storage.keys').length, SANDBOX_DATA_LIMITS.storageKeys);
});

test('storage refuses revoked profile/context before any read or write', () => {
    const h = harness(); h.run('storage.set', { key: 'before', value: 1 }); const before = structuredClone(h.data);
    h.stale();
    for (const [op, args] of [['storage.get', { key: 'before' }], ['storage.set', { key: 'late', value: 2 }], ['storage.remove', { key: 'before' }], ['storage.keys', {}]]) {
        assert.throws(() => h.run(op, args), /revoked/);
    }
    assert.deepEqual(h.data, before);
});

test('data factory requires the correct module facade and never reaches core storage directly', () => {
    assert.throws(() => createDataCapabilities({ grid: { moduleId: 'ext.victim' }, moduleId: 'ext.attacker', isCurrent: () => true }), /module-scoped/);
    const h = harness(); h.grid.modules = { get() { throw new Error('raw module lookup forbidden'); } };
    assert.equal(h.run('storage.set', { key: 'safe', value: 1 }), null);
});

test('declared origins are exact HTTPS public DNS origins with bounded count and no aliases', () => {
    assert.deepEqual(normalizeNetworkOrigins(['https://API.gridzero.app:443/']), [origin]);
    for (const input of ['http://api.gridzero.app', 'https://localhost', 'https://foo.localhost', 'https://printer.local', 'https://10.0.0.1', 'https://[::1]', 'https://0x7f.1', 'https://2130706433', 'https://a:b@api.gridzero.app', `${origin}/path`, `${origin}?x=1`, `${origin}#x`, 'https://api.gridzero.app.', 'https://*.gridzero.app']) {
        assert.throws(() => normalizeNetworkOrigins([input]), /network/);
    }
    assert.throws(() => normalizeNetworkOrigins([origin, origin]), /Duplicate/);
    assert.throws(() => normalizeNetworkOrigins(Array(9).fill(origin)), /origins/);
    assert.throws(() => normalizeNetworkRequest({ url: 'https://api.gridzero.app.evil.org/' }, [origin]), /not declared/);
    assert.throws(() => normalizeNetworkRequest({ url: 'https://api.gridzero.app:8443/' }, [origin]), /not declared/);
});

test('network validates method, body and header vocabulary without authority-bearing options', () => {
    assert.deepEqual(normalizeNetworkRequest({ url, method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json' }, body: '{}' }, [origin]),
        { url, method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json' }, body: '{}' });
    for (const args of [
        { url, credentials: 'include' }, { url, redirect: 'follow' }, { url, moduleId: 'ext.other' },
        { url, method: 'DELETE' }, { url, method: 'get' }, { url, body: 'GET body' },
        { url, headers: { Authorization: 'secret' } }, { url, headers: { Cookie: 'private' } },
        { url, headers: { Host: 'localhost' } }, { url, headers: { accept: 'a\r\nInjected:b' } },
        { url, method: 'POST', headers: { 'content-type': 'text/html' } }, { url, method: 'POST', body: 'a'.repeat(8193) },
    ]) assert.throws(() => normalizeNetworkRequest(args, [origin]), /sandbox|Sandbox|Unsupported|Invalid/);
});

test('network has no ambient global fetch fallback when privileged transport is absent', async () => {
    const h = harness(); await assert.rejects(h.run('network.request', { url }), /transport unavailable/);
});

test('network transport receives bounded data and strips response headers without exposing objects', async () => {
    let received;
    const h = harness({ requestNetwork: async (request, options) => {
        received = { request, options };
        return { status: 200, headers: { 'content-type': 'application/json', 'set-cookie': 'private', authorization: 'secret', location: 'file:///private' }, text: '{"ok":true}' };
    } });
    assert.deepEqual(await h.run('network.request', { url }), { status: 200, headers: { 'content-type': 'application/json' }, text: '{"ok":true}' });
    assert.deepEqual(received.options.networkOrigins, [origin]);
    assert.ok(received.options.signal instanceof AbortSignal);
    assert.deepEqual(received.request, { url, method: 'GET', headers: {} });
});

test('network rechecks profile and grant generation after asynchronous transport work', async () => {
    const wait = deferred(); let signal;
    const h = harness({ requestNetwork: async (_request, options) => { signal = options.signal; return wait.promise; } });
    const result = h.run('network.request', { url }); h.stale();
    wait.resolve({ status: 200, headers: {}, text: 'private old-profile result' });
    await assert.rejects(result, /revoked/); assert.equal(signal.aborted, true);
});

test('dispose and context cancellation abort in-flight work even if the transport never settles', async () => {
    for (const byContext of [false, true]) {
        const abort = new AbortController(); let signal;
        const h = harness({ ctx: { moduleId: 'ext.data-test', signal: abort.signal }, requestNetwork: (_request, options) => { signal = options.signal; return new Promise(() => {}); } });
        const result = h.run('network.request', { url });
        if (byContext) abort.abort(); else h.dispose();
        await assert.rejects(result, /revoked/); assert.equal(signal.aborted, true);
        await assert.rejects(h.run('network.request', { url }), /revoked/);
    }
});

test('network concurrency quota counts active requests and releases a slot after completion', async () => {
    const waits = [deferred(), deferred(), deferred()]; let index = 0;
    const h = harness({ requestNetwork: () => waits[index++].promise });
    const a = h.run('network.request', { url }); const b = h.run('network.request', { url });
    await assert.rejects(h.run('network.request', { url }), /concurrency/);
    waits[0].resolve({ status: 200, headers: {}, text: 'a' }); await a;
    const c = h.run('network.request', { url });
    waits[1].resolve({ status: 200, headers: {}, text: 'b' }); waits[2].resolve({ status: 200, headers: {}, text: 'c' });
    assert.equal((await b).text, 'b'); assert.equal((await c).text, 'c');
});

test('network rejects oversized results, redirects, extra result authority and host exception details', async () => {
    for (const value of [
        { status: 302, headers: { location: origin }, text: '' },
        { status: 200, headers: {}, text: 'é'.repeat(32769) },
        { status: 200, headers: {}, text: 'okay', url: 'file:///private' },
    ]) {
        const h = harness({ requestNetwork: async () => value });
        await assert.rejects(h.run('network.request', { url }), /Sandbox network request failed|Sandbox network redirect|Sandbox network response size/);
    }
    const h = harness({ requestNetwork: async () => { throw new Error('/private/secret host path'); } });
    await assert.rejects(h.run('network.request', { url }), { message: 'Sandbox network request failed' });
});

test('fetch test adapter forces anonymous no-redirect settings and bounds streaming reads', async () => {
    let init; let cancelled = false;
    const h = harness({ fetchImpl: async (_url, options) => { init = options; return new Response('hello', { status: 200, headers: { 'content-type': 'text/plain', 'set-cookie': 'no' } }); } });
    assert.equal((await h.run('network.request', { url })).text, 'hello');
    assert.equal(init.credentials, 'omit'); assert.equal(init.redirect, 'error'); assert.equal(init.referrerPolicy, 'no-referrer'); assert.equal(init.cache, 'no-store');
    const large = harness({ fetchImpl: async () => new Response(new ReadableStream({
        pull(controller) { controller.enqueue(new Uint8Array(40000)); },
        cancel() { cancelled = true; },
    })) });
    await assert.rejects(large.run('network.request', { url }), /size quota/); assert.equal(cancelled, true);
});

test('fetch test adapter cancels stale pending response streams', async () => {
    let cancelled = false; const abort = new AbortController();
    const h = harness({ ctx: { moduleId: 'ext.data-test', signal: abort.signal }, fetchImpl: async () => new Response(new ReadableStream({ cancel() { cancelled = true; } })) });
    const result = h.run('network.request', { url });
    await new Promise(resolve => setImmediate(resolve)); abort.abort();
    await assert.rejects(result, /revoked/); await new Promise(resolve => setImmediate(resolve)); assert.equal(cancelled, true);
});
