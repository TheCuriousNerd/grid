import assert from 'node:assert/strict';
import test from 'node:test';

import { ProfileManager, ProfileFiles } from '../src/profiles/ProfileManager.js';
import { StorageManager } from '../src/modules/core/storage/StorageManager.js';

const TEST_KDF = {
    iterations: 1,
    memorySize: 64,
    parallelism: 1,
    hashLength: 32
};

class MemoryTransport {
    constructor() {
        this.files = new Map();
        this.saveFailures = new Map();
    }

    failNextSave(filename, count = 1) {
        this.saveFailures.set(filename, count);
    }

    async load(filename) {
        const value = this.files.get(filename);
        return value === undefined ? null : structuredClone(value);
    }

    async save(filename, content) {
        const remaining = this.saveFailures.get(filename) || 0;
        if (remaining > 0) {
            if (remaining === 1) this.saveFailures.delete(filename);
            else this.saveFailures.set(filename, remaining - 1);
            throw new Error(`Injected save failure for ${filename}`);
        }
        this.files.set(filename, structuredClone(content));
        return { success: true };
    }
}

class MemoryStorage {
    constructor(entries = {}) {
        this.data = new Map(Object.entries(entries));
    }

    get length() { return this.data.size; }
    getItem(key) { return this.data.has(key) ? this.data.get(key) : null; }
    setItem(key, value) { this.data.set(key, String(value)); }
    removeItem(key) { this.data.delete(key); }
    key(index) { return [...this.data.keys()][index] ?? null; }
}

function makeManager(transport, storage = new MemoryStorage()) {
    return new ProfileManager({
        transport,
        storage,
        kdf: TEST_KDF,
        documentRef: null,
        locationRef: { search: '', href: 'http://localhost:312/' },
        historyRef: null
    });
}

async function generateLegacyIdentity() {
    const keyPair = await crypto.subtle.generateKey(
        { name: 'ECDSA', namedCurve: 'P-256' },
        true,
        ['sign', 'verify']
    );
    const raw = new Uint8Array(await crypto.subtle.exportKey('raw', keyPair.publicKey));
    return {
        publicKeyHex: Array.from(raw, (byte) => byte.toString(16).padStart(2, '0')).join(''),
        publicKeyJwk: await crypto.subtle.exportKey('jwk', keyPair.publicKey),
        privateKeyJwk: await crypto.subtle.exportKey('jwk', keyPair.privateKey)
    };
}

test('profile vault encrypts identity, rejects a wrong password, and rotates passwords', async () => {
    const transport = new MemoryTransport();
    const manager = makeManager(transport);
    await manager._loadIndex();

    const session = await manager.createProfile({
        name: 'Alex',
        password: 'correct horse battery'
    });
    const runtimeIdentity = manager._getRuntimeIdentity();
    const descriptor = manager.getProfiles()[0];
    const vault = await transport.load(ProfileFiles.profileFile(descriptor.id));
    const serializedVault = JSON.stringify(vault);

    assert.equal(session.profile.name, 'Alex');
    assert.equal(session.profile.publicKey, runtimeIdentity.publicKeyHex);
    assert.equal(runtimeIdentity.keyPair.privateKey.extractable, false);
    assert.equal(vault.kdf.algorithm, 'argon2id');
    assert.equal(vault.cipher, 'aes-256-gcm');
    assert.ok(!serializedVault.includes('privateKeyJwk'));

    await assert.rejects(
        manager.unlockProfile(descriptor.id, 'completely wrong password'),
        /Incorrect password/
    );

    await manager.changePassword('correct horse battery', 'a newer secure password');
    await assert.rejects(
        manager.unlockProfile(descriptor.id, 'correct horse battery'),
        /Incorrect password/
    );
    await manager.unlockProfile(descriptor.id, 'a newer secure password');
    assert.equal(manager._getRuntimeIdentity().publicKeyHex, runtimeIdentity.publicKeyHex);
});

test('guest profile opens without a password and upgrades in place', async () => {
    const transport = new MemoryTransport();
    const manager = makeManager(transport);
    await manager._loadIndex();

    const guest = await manager.enterGuestProfile();
    const identity = guest.profile.publicKey;
    const descriptor = manager.getProfiles()[0];
    const guestVault = await transport.load(ProfileFiles.profileFile(descriptor.id));

    assert.equal(guest.isGuest, true);
    assert.equal(descriptor.guest, true);
    assert.equal(guestVault.protection, 'guest');
    assert.ok(!JSON.stringify(guestVault).includes('privateKeyJwk'));
    await assert.rejects(manager.exportCurrentProfile(), /full profile/);

    const reopened = await manager.enterGuestProfile();
    assert.equal(reopened.profile.publicKey, identity);
    assert.equal(manager.getProfiles().length, 1);

    const upgraded = await manager.upgradeGuestProfile('guest becomes secure');
    const protectedVault = await transport.load(ProfileFiles.profileFile(descriptor.id));
    assert.equal(upgraded.isGuest, false);
    assert.equal(manager.getProfiles()[0].guest, false);
    assert.equal(protectedVault.protection, 'password');
    await assert.rejects(
        manager.unlockProfile(descriptor.id, 'wrong guest password'),
        /Incorrect password/
    );
    const unlocked = await manager.unlockProfile(descriptor.id, 'guest becomes secure');
    assert.equal(unlocked.profile.publicKey, identity);
    assert.equal(unlocked.isGuest, false);
});

test('guest upgrade recovers when the secured vault outlives a failed index write', async (t) => {
    const warnings = [];
    t.mock.method(console, 'warn', (...args) => warnings.push(args));
    const transport = new MemoryTransport();
    const manager = makeManager(transport);
    await manager._loadIndex();

    const guest = await manager.enterGuestProfile();
    const descriptor = manager.getProfiles()[0];
    transport.failNextSave(ProfileFiles.INDEX_FILE);

    const upgraded = await manager.upgradeGuestProfile('recoverable guest password');
    const protectedVault = await transport.load(ProfileFiles.profileFile(descriptor.id));
    const staleIndex = await transport.load(ProfileFiles.INDEX_FILE);
    assert.equal(upgraded.isGuest, false);
    assert.equal(protectedVault.protection, 'password');
    assert.equal(staleIndex.profiles[0].guest, true);
    assert.match(String(warnings[0]?.[0]), /index repair deferred/);

    const restarted = makeManager(transport);
    await restarted._loadIndex();
    assert.equal(restarted.getProfiles()[0].guest, false);
    assert.equal((await transport.load(ProfileFiles.INDEX_FILE)).profiles[0].guest, false);
    const unlocked = await restarted.unlockProfile(descriptor.id, 'recoverable guest password');
    assert.equal(unlocked.profile.publicKey, guest.profile.publicKey);
    assert.equal(unlocked.isGuest, false);
});

test('legacy migration preserves identity and removes plaintext secrets only after vault verification', async () => {
    const originalIdentity = await generateLegacyIdentity();
    const originalProfile = {
        id: originalIdentity.publicKeyHex.slice(0, 32),
        publicKey: originalIdentity.publicKeyHex,
        name: 'Existing User',
        color: '#6366f1',
        created: Date.now()
    };

    const storage = new MemoryStorage({
        'grid:identity': JSON.stringify(originalIdentity),
        'grid:userProfile': JSON.stringify(originalProfile)
    });
    const transport = new MemoryTransport();
    const manager = makeManager(transport, storage);
    await manager._loadIndex();
    manager._legacy = manager._readLegacyProfile();

    const migrated = await manager.secureLegacyProfile('legacy secure password');
    assert.equal(manager._getRuntimeIdentity().publicKeyHex, originalIdentity.publicKeyHex);
    assert.equal(migrated.legacyFiles, true);
    assert.equal(storage.getItem('grid:identity'), null);
    assert.equal(storage.getItem('grid:userProfile'), null);
    assert.equal(
        (await manager.unlockProfile(manager.getProfiles()[0].id, 'legacy secure password'))
            .profile.publicKey,
        originalIdentity.publicKeyHex
    );
});

test('encrypted profile backups import without exposing or changing the identity', async () => {
    const sourceTransport = new MemoryTransport();
    const source = makeManager(sourceTransport);
    await source._loadIndex();
    const original = await source.createProfile({
        name: 'Portable User',
        password: 'portable profile password'
    });
    await source.updateProfile({
        avatarDisc: {
            style: 'orbit',
            body: '#123456',
            accent: '#00ffaa',
            marker: '#ff00ff',
            detail: 120,
            motion: -4
        }
    });
    const backup = await source.exportCurrentProfile();

    const destinationTransport = new MemoryTransport();
    const destination = makeManager(destinationTransport);
    await destination._loadIndex();
    const descriptor = await destination.importProfile(backup);
    const restored = await destination.unlockProfile(descriptor.id, 'portable profile password');

    assert.equal(backup.format, 'grid-profile');
    assert.equal(restored.profile.publicKey, original.profile.publicKey);
    assert.deepEqual(restored.profile.avatarDisc, {
        style: 'orbit',
        body: '#123456',
        accent: '#00ffaa',
        marker: '#ff00ff',
        detail: 100,
        motion: 0
    });
    assert.equal(destination._getRuntimeIdentity().publicKeyHex, original.profile.publicKey);
    assert.ok(!JSON.stringify(backup).includes('privateKeyJwk'));
});

test('leaving a profile shuts Grid down and routes create back to the picker', async (t) => {
    const priorWindow = globalThis.window;
    let shutdowns = 0;
    let assigned = null;
    const location = {
        search: '',
        href: 'http://localhost:312/?serverPort=312',
        assign(value) { assigned = value; }
    };
    globalThis.window = { grid: { shutdown: async () => { shutdowns++; } } };
    t.after(() => {
        if (priorWindow === undefined) delete globalThis.window;
        else globalThis.window = priorWindow;
    });

    const manager = new ProfileManager({
        transport: new MemoryTransport(),
        storage: new MemoryStorage(),
        kdf: TEST_KDF,
        documentRef: null,
        locationRef: location,
        historyRef: null
    });
    await manager._loadIndex();
    await manager.createProfile({ name: 'Session User', password: 'session user password' });
    await manager.exitSession('create');

    assert.equal(shutdowns, 1);
    assert.equal(manager.getSession(), null);
    assert.equal(new URL(assigned).searchParams.get('profileAction'), 'create');
});

test('profile storage namespaces preferences and document filenames', async (t) => {
    const priorWindow = globalThis.window;
    const priorStorage = globalThis.localStorage;
    const storage = new MemoryStorage({ 'grid:theme': JSON.stringify('legacy') });
    globalThis.window = {
        location: { search: '' },
        gridProfileSession: { profileId: 'profile-one', legacyFiles: true }
    };
    globalThis.localStorage = storage;
    t.after(() => {
        globalThis.window = priorWindow;
        globalThis.localStorage = priorStorage;
    });

    const manager = new StorageManager('grid', globalThis.window.gridProfileSession);
    const writes = [];
    manager._savePhysicalFile = async (filename, content) => {
        writes.push([filename, content]);
        return { success: true };
    };

    assert.equal(manager.get('theme'), 'legacy');
    assert.equal(storage.getItem('grid-profile-profileone:theme'), JSON.stringify('legacy'));
    await manager.saveFile('space_state.json', { id: 1 });
    await manager.saveFile('plaza_state.json', { id: 2 });
    assert.deepEqual(writes.map(([filename]) => filename), [
        'profile_profileone_space_state.json',
        'plaza_state.json'
    ]);
});

test('legacy profile documents are verified in the scoped namespace before duplicate copies are removed', async (t) => {
    const priorWindow = globalThis.window;
    const priorStorage = globalThis.localStorage;
    globalThis.window = {
        location: { search: '' },
        gridProfileSession: {
            profileId: 'profile-one-1111',
            profile: { publicKey: `04825e6f95432e28${'a'.repeat(114)}` },
            legacyFiles: true
        }
    };
    globalThis.localStorage = new MemoryStorage();
    t.after(() => {
        if (priorWindow === undefined) delete globalThis.window;
        else globalThis.window = priorWindow;
        if (priorStorage === undefined) delete globalThis.localStorage;
        else globalThis.localStorage = priorStorage;
    });

    const completed = [];
    const manager = new StorageManager(
        'grid',
        globalThis.window.gridProfileSession,
        {
            async completeLegacyFileMigration(id) {
                completed.push(id);
                return true;
            }
        }
    );
    assert.equal(manager.profileSessionId, 'profile-one-1111');
    assert.equal(manager.profileId, 'profileone1111');
    const files = new Map([
        ['space_state.json', { revision: 1 }],
        ['profile_profileone1111_space_state.json', { revision: 2 }],
        ['world_saves_04825e6f95432e28.json', { saves: [{ id: 'save-1' }] }],
        ['plaza_state.json', { entities: [] }],
        ['profiles_index.json', { profiles: [] }],
        ['profile_other_space_state.json', { revision: 9 }]
    ]);
    const deleted = [];
    manager._listPhysicalFiles = async () => [...files.keys()];
    manager._readPhysicalFile = async (filename) => structuredClone(files.get(filename) ?? null);
    manager._savePhysicalFile = async (filename, content) => {
        files.set(filename, structuredClone(content));
        return { success: true };
    };
    manager._deletePhysicalFile = async (filename) => {
        deleted.push(filename);
        files.delete(filename);
        return { success: true, deleted: true };
    };

    assert.equal(await manager.completeLegacyFileMigration(), true);
    assert.deepEqual(deleted.sort(), ['space_state.json', 'world_saves_04825e6f95432e28.json']);
    assert.deepEqual(files.get('profile_profileone1111_space_state.json'), { revision: 2 },
        'a newer scoped document wins over its stale rollback copy');
    assert.deepEqual(files.get('profile_profileone1111_world_saves_04825e6f95432e28.json'), {
        saves: [{ id: 'save-1' }]
    });
    assert.ok(files.has('plaza_state.json'), 'machine-wide Plaza state remains unprefixed');
    assert.ok(files.has('profiles_index.json'), 'the profile index is not a profile document');
    assert.ok(files.has('profile_other_space_state.json'), 'another profile is never touched');
    assert.deepEqual(completed, ['profile-one-1111']);
    assert.equal(manager.legacyFiles, false);
});

test('legacy migration markers remain retryable when the profile index write fails', async (t) => {
    const priorWindow = globalThis.window;
    globalThis.window = { location: { search: '' } };
    t.after(() => {
        if (priorWindow === undefined) delete globalThis.window;
        else globalThis.window = priorWindow;
    });

    const transport = new MemoryTransport();
    const manager = makeManager(transport);
    const profileId = 'profile-retry-1111';
    const descriptor = { id: profileId, legacyFiles: true };
    manager.index = { version: 1, lastUsedId: profileId, profiles: [descriptor] };
    manager.session = { profileId, legacyFiles: true };
    globalThis.window.gridProfileSession = structuredClone(manager.session);

    const save = transport.save.bind(transport);
    let failIndexWrite = true;
    transport.save = async (filename, content) => {
        if (filename === 'profiles_index.json' && failIndexWrite) {
            throw new Error('index write failed');
        }
        return await save(filename, content);
    };

    await assert.rejects(
        manager.completeLegacyFileMigration(profileId),
        /index write failed/
    );
    assert.equal(descriptor.legacyFiles, true);
    assert.equal(manager.session.legacyFiles, true);
    assert.equal(globalThis.window.gridProfileSession.legacyFiles, true);

    failIndexWrite = false;
    assert.equal(await manager.completeLegacyFileMigration(profileId), true);
    assert.equal(descriptor.legacyFiles, false);
    assert.equal(manager.session.legacyFiles, false);
    assert.equal((await transport.load('profiles_index.json')).profiles[0].legacyFiles, false);

    const retrySession = { profileId: 'profile-storage-retry', legacyFiles: true };
    const storageManager = new StorageManager('grid', retrySession, {
        async completeLegacyFileMigration() {
            throw new Error('profile marker unavailable');
        }
    });
    storageManager._listPhysicalFiles = async () => [];
    assert.equal(await storageManager.completeLegacyFileMigration(), false);
    assert.equal(storageManager.legacyFiles, true);
    assert.equal(retrySession.legacyFiles, true);
});
