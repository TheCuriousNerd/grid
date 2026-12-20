// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';

import { LocalGridStore, MemoryGridStoreDriver } from '../src/core/LocalGridStore.js';
import { LocalProfileTransport } from '../src/profiles/LocalProfileTransport.js';
import { ProfileManager, ProfileFiles } from '../src/profiles/ProfileManager.js';

const TEST_KDF = {
    iterations: 1,
    memorySize: 64,
    parallelism: 1,
    hashLength: 32
};

class MemoryStorage {
    constructor() { this.data = new Map(); }
    get length() { return this.data.size; }
    getItem(key) { return this.data.has(key) ? this.data.get(key) : null; }
    setItem(key, value) { this.data.set(key, String(value)); }
    removeItem(key) { this.data.delete(key); }
    key(index) { return [...this.data.keys()][index] ?? null; }
}

async function makeTransport(driver = new MemoryGridStoreDriver()) {
    const store = new LocalGridStore(driver);
    await store.open();
    return { transport: new LocalProfileTransport(store), driver };
}

function makeManager(transport, storage = new MemoryStorage()) {
    return new ProfileManager({
        transport,
        storage,
        kdf: TEST_KDF,
        documentRef: null,
        locationRef: { search: '', href: 'https://static.example/grid/' },
        historyRef: null
    });
}

test('transport contract matches HttpProfileTransport', async () => {
    const { transport } = await makeTransport();

    assert.equal(await transport.load('profiles_index.json'), null);
    await transport.save('profiles_index.json', { version: 1, profiles: [] });
    assert.deepEqual(await transport.load('profiles_index.json'), { version: 1, profiles: [] });
    assert.deepEqual(await transport.listFiles(), ['profiles_index.json']);
    assert.deepEqual(await transport.deleteFile('profiles_index.json'),
        { success: true, deleted: true });

    await assert.rejects(transport.save('app_settings.json', { sneaky: true }),
        /Filename is reserved/);

    // Machine-wide app settings belong to a Node server; the local transport
    // deliberately has no such methods so the gate hides those switches.
    assert.equal(typeof transport.loadAppSettings, 'undefined');
    assert.equal(typeof transport.saveAppSettings, 'undefined');
});

test('a profile created on local storage survives a restart and unlocks', async () => {
    const { transport, driver } = await makeTransport();
    const manager = makeManager(transport);
    await manager._loadIndex();

    const session = await manager.createProfile({
        name: 'Standalone Star',
        password: 'correct horse battery'
    });
    assert.ok(session.profileId);
    assert.equal(session.profile.name, 'Standalone Star');

    // A fresh manager over the same driver is a page reload: the index and
    // vault must come back from IndexedDB-equivalent storage alone.
    const { transport: reopened } = await makeTransport(driver);
    const restarted = makeManager(reopened);
    await restarted._loadIndex();
    const profiles = restarted.getProfiles();
    assert.equal(profiles.length, 1);
    assert.equal(profiles[0].name, 'Standalone Star');

    await assert.rejects(
        restarted.unlockProfile(profiles[0].id, 'completely wrong password'));
    const unlocked = await restarted.unlockProfile(profiles[0].id, 'correct horse battery');
    assert.equal(unlocked.profileId, profiles[0].id);

    const vault = await reopened.load(ProfileFiles.profileFile(profiles[0].id));
    assert.equal(vault.cipher, 'aes-256-gcm');
});
