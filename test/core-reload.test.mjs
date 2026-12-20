// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import { CORE_RELOAD_KEY, takeCoreReloadSession, reloadCoreRenderer } from '../src/core/CoreReload.js';

function storageFor(record) {
    const records = new Map([[CORE_RELOAD_KEY, JSON.stringify(record)]]);
    return { getItem: key => records.get(key), removeItem: key => records.delete(key), setItem: (key, value) => records.set(key, value) };
}
const record = { version: 1, createdAt: 1000, href: 'http://localhost/', profileId: 'alice', windows: [{ kind: 'help' }] };
test('reload handoff is one-shot and bound to the profile, URL and expiry', () => {
    const storage = storageFor(record);
    const options = { storage, href: record.href, now: 2000 };
    assert.deepEqual(takeCoreReloadSession('alice', options), record.windows);
    assert.equal(takeCoreReloadSession('alice', options), null);
    for (const changes of [{ profileId: 'bob' }, { href: 'http://elsewhere/' }, { createdAt: 3000 }, { createdAt: -200000 }, { version: 2 }]) {
        assert.equal(takeCoreReloadSession('alice', { ...options, storage: storageFor({ ...record, ...changes }) }), null);
    }
});
test('unavailable or malformed storage does not prevent startup', () => {
    assert.equal(takeCoreReloadSession('alice', { storage: { getItem() { throw Error('denied'); } } }), null);
    assert.equal(takeCoreReloadSession('alice', { storage: storageFor(null) }), null);
});
test('core reload retains a window handoff without invoking native relaunch', async t => {
    let reloaded = 0;
    const storage = storageFor(null);
    t.mock.method(globalThis, 'setTimeout', callback => { callback(); });
    const saved = Object.fromEntries(['location', 'sessionStorage', 'gridDesktop'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
    for (const [key, value] of Object.entries({ location: { href: record.href, reload: () => reloaded++ }, sessionStorage: storage, gridDesktop: { relaunchApp() { assert.fail('must keep native app alive'); } } })) {
        Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
    }
    t.after(() => { for (const [key, descriptor] of Object.entries(saved)) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key]; } });
    const hooks = [];
    const grid = { hooks: { run: async name => { hooks.push(name); assert.equal(reloaded, 0); } }, profileManager: { session: { profileId: 'alice' } }, modules: { get: id => id === 'core.ui' ? { windowManager: { captureDesktopSession: () => record.windows } } : null } };
    assert.equal(await reloadCoreRenderer(grid), true);
    assert.equal(reloaded, 1);
    assert.deepEqual(hooks, ['core:before-reload']);
    assert.deepEqual(takeCoreReloadSession('alice'), record.windows);
    let checks = 0;
    assert.equal(await reloadCoreRenderer(grid, { canReload: () => ++checks === 1 }), false);
    assert.equal(reloaded, 1, 'revocation during fade cancels navigation');
    grid.modules.get = () => ({ renderer: { xr: { isPresenting: true } } });
    await assert.rejects(reloadCoreRenderer(grid), /Exit immersive XR/);
});
