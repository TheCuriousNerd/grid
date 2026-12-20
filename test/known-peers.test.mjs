// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';

import { UserManager } from '../src/modules/core/users/UserManager.js';
import { FriendsManager } from '../src/modules/core/users/FriendsManager.js';

const MY_KEY = 'my-public-key';

function createFixture({ settings = {}, failLoad = false, failWrites = 0 } = {}) {
    const stored = JSON.parse(JSON.stringify(settings));
    const writes = [];
    const state = { failLoad, failWrites };
    const modules = new Map();

    modules.set('core.storage', {
        api: {
            get: () => null,
            set: () => {},
            // Mirrors the real contract: a read that does not land resolves
            // with defaults and failed:true rather than rejecting, and a write
            // it refuses resolves false rather than throwing.
            async readUserSettings() {
                if (state.failLoad) return { settings: { knownPeers: [] }, failed: true };
                return { settings: JSON.parse(JSON.stringify(stored)), failed: false };
            },
            async getUserSettings() {
                return (await this.readUserSettings()).settings;
            },
            async setUserSetting(key, value) {
                if (state.failWrites > 0) {
                    state.failWrites--;
                    writes.push(`${key}:refused`);
                    return false;
                }
                stored[key] = JSON.parse(JSON.stringify(value));
                writes.push(key);
                return true;
            }
        }
    });
    modules.set('core.crypto', {
        api: {
            getPublicKey: () => MY_KEY,
            getUserId: () => 'my-user-id',
            generateColorFromKey: () => '#334455'
        }
    });

    const grid = { modules: { get: (id) => modules.get(id) || null } };
    return { grid, modules, stored, writes, state };
}

async function createManager(options) {
    const fixture = createFixture(options);
    const manager = new UserManager(fixture.grid);
    await manager.init();
    return { ...fixture, manager };
}

// Flushes the coalescing timer and lets the queued settings write settle.
async function flush(manager) {
    manager.destroy();
    await settle();
}

async function settle() {
    for (let tick = 0; tick < 5; tick++) {
        await new Promise((resolve) => setImmediate(resolve));
    }
}

test('durable profile updates publish only after legacy storage accepts the write', async () => {
    const { manager, modules } = await createManager();
    const original = manager.get();
    const events = [];
    manager.on('profile-updated', profile => events.push(profile));
    const storage = modules.get('core.storage').api;
    storage.set = () => false;
    await assert.rejects(manager.updatePersisted({ name: 'New name' }), /Could not save/);
    assert.equal(manager.get(), original);
    assert.deepEqual(events, []);
    storage.set = () => true;
    const saved = await manager.updatePersisted({ name: 'New name' });
    assert.equal(saved.name, 'New name');
    assert.equal(manager.get(), saved);
    assert.deepEqual(events, [saved]);
    manager.destroy();
});

test('durable updates reject an unavailable profile and do not publish after teardown', async () => {
    const { manager, grid } = await createManager();
    const original = manager.get();
    const events = [];
    manager.on('profile-updated', value => events.push(value));
    grid.profileManager = { getSession: () => ({}), updateProfile: async () => null };
    await assert.rejects(manager.updatePersisted({ name: 'Unavailable' }), /no longer unlocked/);
    let finish;
    grid.profileManager.updateProfile = () => new Promise(resolve => { finish = resolve; });
    const saving = manager.updatePersisted({ name: 'Saved' });
    manager.destroy();
    finish({ ...original, name: 'Saved' });
    assert.equal((await saving).name, 'Saved');
    assert.equal(manager.get(), original);
    assert.deepEqual(events, []);
});

test('a remembered name survives disconnect and restart', async () => {
    const first = await createManager();
    first.manager.rememberPeer({ publicKey: 'friend-key', name: 'Taylor', color: '#ff8800' });
    await flush(first.manager);

    assert.deepEqual(first.stored.knownPeers.map((peer) => peer.name), ['Taylor']);

    // A later session reads the directory back before anyone connects.
    const second = new UserManager(first.grid);
    await second.init();
    assert.equal(second.getKnownPeer('friend-key')?.name, 'Taylor');
    assert.equal(second.getKnownPeer('friend-key')?.color, '#ff8800');
    assert.equal(second.getKnownPeer('nobody'), null);
});

test('presence without a name keeps the last one and skips the write', async () => {
    const { manager, writes, stored } = await createManager();
    manager.rememberPeer({ publicKey: 'friend-key', name: 'Taylor' });
    await flush(manager);
    assert.equal(writes.length, 1);

    // Position-only presence ticks are the common case and must stay free.
    manager.rememberPeer({ publicKey: 'friend-key' });
    manager.rememberPeer({ publicKey: 'friend-key', name: '   ' });
    await flush(manager);
    assert.equal(writes.length, 1);
    assert.equal(manager.getKnownPeer('friend-key').name, 'Taylor');

    manager.rememberPeer({ publicKey: 'friend-key', name: 'Taylor R.' });
    await flush(manager);
    assert.equal(writes.length, 2);
    assert.deepEqual(stored.knownPeers.map((peer) => peer.name), ['Taylor R.']);
});

test('a burst of peers coalesces into a single settings write', async (t) => {
    const { manager, writes, stored } = await createManager();
    t.mock.timers.enable({ apis: ['setTimeout'] });

    manager.rememberPeer({ publicKey: 'a-key', name: 'Ari' });
    manager.rememberPeer({ publicKey: 'b-key', name: 'Bo' });
    manager.rememberPeer({ publicKey: 'c-key', name: 'Cy' });
    assert.equal(writes.length, 0);

    t.mock.timers.tick(UserManager.KNOWN_PEER_WRITE_DELAY);
    t.mock.timers.reset();
    await settle();

    assert.equal(writes.length, 1);
    assert.deepEqual(stored.knownPeers.map((peer) => peer.name), ['Ari', 'Bo', 'Cy']);
});

test('our own key is never recorded as a peer', async () => {
    const { manager, writes } = await createManager();
    assert.equal(manager.rememberPeer({ publicKey: MY_KEY, name: 'Me' }), null);
    assert.equal(manager.rememberPeer({ name: 'Nameless' }), null);
    await flush(manager);
    assert.equal(writes.length, 0);
    assert.deepEqual(manager.getKnownPeers(), []);
});

test('a failed load never overwrites the stored directory', async () => {
    // Storage answers an unreachable backend with defaults and failed:true,
    // not a rejection — an empty directory here is not evidence of one on disk.
    const { manager, writes, stored } = await createManager({
        settings: { knownPeers: [{ publicKey: 'friend-key', name: 'Taylor' }] },
        failLoad: true
    });

    manager.rememberPeer({ publicKey: 'other-key', name: 'Stranger' });
    await flush(manager);
    assert.equal(writes.length, 0);
    assert.deepEqual(stored.knownPeers.map((peer) => peer.name), ['Taylor']);
});

test('a refused write is retried instead of being silently lost', async (t) => {
    const { manager, writes, stored } = await createManager({ failWrites: 1 });
    t.mock.timers.enable({ apis: ['setTimeout'] });

    manager.rememberPeer({ publicKey: 'friend-key', name: 'Taylor' });
    t.mock.timers.tick(UserManager.KNOWN_PEER_WRITE_DELAY);
    await settle();
    assert.deepEqual(writes, ['knownPeers:refused']);
    assert.equal(stored.knownPeers, undefined);

    // Nothing about the peer changes from here, so only the retry can save it.
    manager.rememberPeer({ publicKey: 'friend-key', name: 'Taylor' });
    t.mock.timers.tick(UserManager.KNOWN_PEER_WRITE_DELAY * 2);
    await settle();
    assert.deepEqual(writes, ['knownPeers:refused', 'knownPeers']);
    assert.deepEqual(stored.knownPeers.map((peer) => peer.name), ['Taylor']);
});

test('retries are bounded, and a later change starts a fresh budget', async (t) => {
    const { manager, writes, state } = await createManager({ failWrites: Infinity });
    t.mock.timers.enable({ apis: ['setTimeout'] });

    manager.rememberPeer({ publicKey: 'friend-key', name: 'Taylor' });
    for (let attempt = 0; attempt <= UserManager.KNOWN_PEER_WRITE_RETRIES + 2; attempt++) {
        t.mock.timers.tick(UserManager.KNOWN_PEER_WRITE_DELAY * 2 ** (attempt + 1));
        await settle();
    }
    assert.equal(writes.length, UserManager.KNOWN_PEER_WRITE_RETRIES + 1);

    state.failWrites = 0;
    manager.rememberPeer({ publicKey: 'friend-key', name: 'Taylor R.' });
    t.mock.timers.tick(UserManager.KNOWN_PEER_WRITE_DELAY);
    await settle();
    assert.equal(writes.at(-1), 'knownPeers');
});

test('addRemoteUser records the joining peer', async () => {
    const { manager, stored } = await createManager();
    manager.addRemoteUser({ id: 'conn-1', publicKey: 'friend-key', name: 'Taylor' });
    await flush(manager);
    assert.equal(manager.getKnownPeer('friend-key').name, 'Taylor');
    assert.deepEqual(stored.knownPeers.map((peer) => peer.publicKey), ['friend-key']);
});

test('the directory evicts the oldest stranger but never a friend', async (t) => {
    const limit = UserManager.KNOWN_PEER_LIMIT;
    UserManager.KNOWN_PEER_LIMIT = 2;
    t.after(() => { UserManager.KNOWN_PEER_LIMIT = limit; });

    const { manager, modules, stored } = await createManager();
    modules.set('core.users', { api: { isFriend: (key) => key === 'friend-key' } });

    manager.rememberPeer({ publicKey: 'friend-key', name: 'Taylor' });
    manager.knownPeers.get('friend-key').lastSeen = 1;
    manager.rememberPeer({ publicKey: 'old-key', name: 'Older' });
    manager.knownPeers.get('old-key').lastSeen = 2;
    manager.rememberPeer({ publicKey: 'new-key', name: 'Newer' });
    manager.knownPeers.get('new-key').lastSeen = 3;
    await flush(manager);

    assert.deepEqual(
        stored.knownPeers.map((peer) => peer.publicKey).sort(),
        ['friend-key', 'new-key']
    );
});

test('forgetPeer drops a record and persists the removal', async () => {
    const { manager, stored } = await createManager();
    manager.rememberPeer({ publicKey: 'friend-key', name: 'Taylor' });
    await flush(manager);

    assert.equal(manager.forgetPeer('friend-key'), true);
    assert.equal(manager.forgetPeer('friend-key'), false);
    await flush(manager);
    assert.deepEqual(stored.knownPeers, []);
});

test('an offline friend is listed under their last known name', async () => {
    const fixture = createFixture({
        settings: {
            friends: [{ publicKey: 'friend-key', status: 'offline', added: 10 }],
            knownPeers: [{ publicKey: 'friend-key', name: 'Taylor', lastSeen: 20 }]
        }
    });
    const users = new UserManager(fixture.grid);
    await users.init();
    fixture.modules.set('core.users', {
        api: { getKnownPeer: (key) => users.getKnownPeer(key) }
    });

    const friends = new FriendsManager(fixture.grid);
    await friends.init();

    const [friend] = friends.getFriends();
    // No presence snapshot exists — offline is exactly the broken case.
    assert.equal(friend.presence, null);
    assert.equal(friend.name, 'Taylor');
    assert.equal(friend.lastSeen, 20);
});
