// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import { ProfileReloadSessionStore } from '../electron/profile-reload-session.js';
const profile = '11111111-2222-4333-8444-555555555555';
const key = Buffer.alloc(32, 42).toString('base64');
const url = 'http://localhost:312/index.html?serverPort=312';

test('reload handoff requires navigation, is exact-window/address bound, and is consumed once', () => {
    const store = new ProfileReloadSessionStore();
    assert.equal(store.arm(1, url, profile, key), true);
    assert.equal(store.consume(1, url), null, 'the unlocked page cannot consume its own handoff');
    store.navigate(1, url, true);
    store.navigate(1, url);
    assert.equal(store.consume(2, url), null);
    assert.deepEqual(store.consume(1, url), { profileId: profile, vaultKey: key });
    assert.equal(store.consume(1, url), null);
    assert.equal(new ProfileReloadSessionStore().consume(1, url), null, 'app restart has no credential');
});

test('redirect, navigation away, repeated navigation, explicit revocation, and timeout discard credentials', () => {
    let now = 100;
    const store = new ProfileReloadSessionStore({ now: () => now, ttlMs: 1000 });
    for (const cancel of [
        () => store.navigate(1, `${url}&profileAction=create`),
        () => store.navigate(1, 'https://example.org'),
        () => store.navigate(1, url),
        () => store.revoke(1),
        () => { now += 1001; }
    ]) {
        store.arm(1, url, profile, key);
        const bytes = store.records.get(1).key;
        store.navigate(1, url);
        cancel();
        assert.equal(store.consume(1, url), null);
        assert.ok(bytes.every(byte => byte === 0), 'discarded key buffer is zeroed');
    }
});

test('guest/action URLs, foreign origins, malformed keys, and cross-window consumption fail closed', () => {
    const store = new ProfileReloadSessionStore();
    for (const address of [`${url}&guest=1`, `${url}&profileAction=lock`, 'https://example.org']) {
        assert.equal(store.arm(1, address, profile, key), false);
    }
    assert.throws(() => store.arm(1, url, profile, 'bad'), /Invalid/);
    store.arm(1, url, profile, key);
    store.navigate(1, url);
    assert.equal(store.consume(1, 'http://localhost:313/index.html'), null);
    assert.equal(store.consume(1, url), null);
});
