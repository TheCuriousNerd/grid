// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';

import { ProfileManager, ProfileFiles } from '../src/profiles/ProfileManager.js';
import { NetworkManager } from '../src/modules/core/network/NetworkManager.js';
import { UserManager } from '../src/modules/core/users/UserManager.js';
import usersModule from '../src/modules/core/users/index.js';
import { DiscBuilderWindow } from '../src/modules/core/ui/DiscBuilderWindow.js';
import { normalizeAvatarDisc } from '../src/core/avatarDisc.js';
import {
    composeAvatarDisc,
    generateSignatureDesign,
    generateSignatureMotion
} from '../src/core/avatarDiscTemplates.js';
import { ProfileReloadSessionStore } from '../electron/profile-reload-session.js';
import {
    profileFileId,
    profileScopedFile,
    StorageManager
} from '../src/modules/core/storage/StorageManager.js';

const TEST_KDF = {
    iterations: 1,
    memorySize: 64,
    parallelism: 1,
    hashLength: 32
};

test('a new native window reaches the profile picker without consuming another session or timed unlock', async () => {
    const manager = makeManager(new MemoryTransport(), new MemoryStorage(), {
        search: '?serverPort=312&profileAction=switch'
    });
    manager._tryReloadSession = () => assert.fail('a new window must not resume another session');
    manager._tryTimedUnlock = () => assert.fail('a new window must not consume timed unlock');
    let action;
    manager.gate = { open: async options => { action = options.action; return 'picker'; } };
    assert.equal(await manager.start(), 'picker');
    assert.equal(action, 'switch');
});

test('a stale window preserves accounts and metadata added by another window', async () => {
    const transport = new MemoryTransport();
    const first = makeManager(transport);
    await first._loadIndex();
    const one = await first.createProfile({ name: 'One', password: 'first window password' });
    const second = makeManager(transport);
    await second._loadIndex();
    await first.updateProfile({ name: 'One renamed' });
    const two = await second.createProfile({ name: 'Two', password: 'second window password' });
    const fresh = makeManager(transport);
    await fresh._loadIndex();
    assert.deepEqual(fresh.getProfiles().map(profile => profile.name), ['One renamed', 'Two']);
    await first.unlockProfile(one.profileId, 'first window password');
    await second.updateProfile({ name: 'Two renamed' });
    await fresh._loadIndex();
    assert.deepEqual(fresh.getProfiles().map(profile => profile.name), ['One renamed', 'Two renamed']);
    assert.notEqual(one.profileId, two.profileId);
});

test('profile edits made during a pending index commit survive in the picker, backup, and vault', async t => {
    for (const phase of ['load', 'save']) {
        await t.test(`edit during index ${phase}`, async () => {
            const transport = new MemoryTransport();
            const manager = makeManager(transport);
            await manager._loadIndex();
            const session = await manager.createProfile({ name: 'Original', password: 'profile edit password' });
            const entered = Promise.withResolvers();
            const resume = Promise.withResolvers();
            const original = transport[phase].bind(transport);
            let paused = false;
            transport[phase] = async (filename, ...args) => {
                if (filename === ProfileFiles.INDEX_FILE && !paused) {
                    paused = true;
                    entered.resolve();
                    await resume.promise;
                }
                return await original(filename, ...args);
            };

            const first = manager.updateProfile({ name: 'First edit' });
            await entered.promise;
            const second = manager.updateProfile({ name: 'Latest edit', color: '#123456' });
            resume.resolve();
            await Promise.all([first, second]);

            const fresh = makeManager(transport);
            await fresh._loadIndex();
            const picker = fresh.getProfiles().find(profile => profile.id === session.profileId);
            const backup = await manager.exportCurrentProfile();
            const unlocked = await fresh.unlockProfile(session.profileId, 'profile edit password');
            for (const profile of [picker, backup.profile, unlocked.profile]) {
                assert.equal(profile.name, 'Latest edit');
                assert.equal(profile.color, '#123456');
            }
        });
    }
});

test('a guest upgrade queued behind an index commit updates the current descriptor and exports an importable backup', async t => {
    for (const phase of ['load', 'save']) {
        await t.test(`upgrade queued during index ${phase}`, async () => {
            const transport = new MemoryTransport();
            const manager = makeManager(transport);
            await manager._loadIndex();
            const guest = await manager.createGuestProfile();
            const entered = Promise.withResolvers();
            const resume = Promise.withResolvers();
            const original = transport[phase].bind(transport);
            let paused = false;
            transport[phase] = async (filename, ...args) => {
                if (filename === ProfileFiles.INDEX_FILE && !paused) {
                    paused = true;
                    entered.resolve();
                    await resume.promise;
                }
                return await original(filename, ...args);
            };

            const edit = manager.updateProfile({ name: 'Secured guest', color: '#123456' });
            await entered.promise;
            const upgrade = manager.upgradeGuestProfile('upgraded guest password');
            resume.resolve();
            const [, upgraded] = await Promise.all([edit, upgrade]);

            assert.equal(upgraded.profileId, guest.profileId);
            assert.equal(upgraded.isGuest, false);
            assert.equal(manager.getProfiles()[0].guest, false);
            // Inspect the persisted index before startup reconciliation can
            // repair the stale guest flag and conceal this ordering bug.
            const stored = await transport.load(ProfileFiles.INDEX_FILE);
            assert.equal(stored.profiles[0].guest, false);
            const backup = await manager.exportCurrentProfile();
            assert.equal(backup.profile.guest, false);
            assert.equal(backup.vault.protection, 'password');
            const destination = makeManager(new MemoryTransport());
            await destination._loadIndex();
            await destination.importProfile(backup);
            const reopened = await destination.unlockProfile(guest.profileId, 'upgraded guest password');
            assert.equal(reopened.isGuest, false);
            assert.equal(reopened.profile.name, 'Secured guest');
            assert.equal(reopened.profile.color, '#123456');
        });
    }
});

test('deleting in a stale window keeps other accounts and later stale writes cannot resurrect it', async () => {
    const transport = new MemoryTransport();
    const first = makeManager(transport);
    await first._loadIndex();
    const one = await first.createProfile({ name: 'One', password: 'first window password' });
    const second = makeManager(transport);
    await second._loadIndex();
    const two = await second.createProfile({ name: 'Two', password: 'second window password' });
    first.location.assign = () => {};
    await first.deleteCurrentProfile('One');
    await second.updateProfile({ name: 'Two renamed' });
    const fresh = makeManager(transport);
    await fresh._loadIndex();
    assert.deepEqual(fresh.getProfiles().map(profile => profile.id), [two.profileId]);
    assert.equal(fresh.getProfiles()[0].name, 'Two renamed');
    assert.equal(transport.files.has(ProfileFiles.profileFile(one.profileId)), false);
});

test('simultaneous native-window account creation serializes the shared index commit', async t => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    let queue = Promise.resolve(), commits = 0;
    const lockNames = [];
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { locks: {
        request(name, work) {
            lockNames.push(name);
            const operation = queue.then(async () => {
                commits++;
                try { return await work(); } finally { commits--; }
            });
            queue = operation.catch(() => {});
            return operation;
        }
    } } });
    t.after(() => {
        if (previous) Object.defineProperty(globalThis, 'navigator', previous);
        else delete globalThis.navigator;
    });
    const transport = new MemoryTransport();
    const save = transport.save.bind(transport);
    transport.save = async (filename, content) => {
        if (filename === ProfileFiles.INDEX_FILE) {
            assert.equal(commits, 1, 'index writes must be inside the shared lock');
            await new Promise(resolve => setImmediate(resolve));
        }
        return await save(filename, content);
    };
    const first = makeManager(transport), second = makeManager(transport);
    await Promise.all([first._loadIndex(), second._loadIndex()]);
    await Promise.all([
        first.createProfile({ name: 'One', password: 'first window password' }),
        second.createProfile({ name: 'Two', password: 'second window password' })
    ]);
    const fresh = makeManager(transport);
    await fresh._loadIndex();
    assert.deepEqual(fresh.getProfiles().map(profile => profile.name).sort(), ['One', 'Two']);
    assert.equal(new Set(lockNames).size, 1);
    assert.equal(lockNames.length, 2);
});

test('guest policy blocks creation and existing guest entry before writing, while full profiles still work', async () => {
    const transport = new MemoryTransport();
    let allowed = false;
    transport.loadAppSettings = async () => ({ guestProfilesAllowed: allowed });
    const manager = makeManager(transport); await manager._loadIndex();
    await assert.rejects(manager.createGuestProfile(), /Guest profiles are disabled/);
    assert.equal(transport.files.size, 0);
    const full = await manager.createProfile({ name: 'Full', password: 'full profile password' });
    assert.equal(full.isGuest, false);
    allowed = true;
    const guest = await manager.createGuestProfile();
    const saved = structuredClone([...transport.files]);
    allowed = false;
    await assert.rejects(manager.unlockGuestProfile(guest.profileId), /Guest profiles are disabled/);
    await assert.rejects(manager.enterGuestProfile(), /Guest profiles are disabled/);
    assert.deepEqual([...transport.files], saved, 'refused entry cannot modify the stored guest');
    const restarted = makeManager(transport, new MemoryStorage(), { search: '?guest=1' });
    let notice = ''; restarted.gate = { setNotice: value => { notice = value; }, open: async () => 'picker' };
    assert.equal(await restarted.start(), 'picker');
    assert.match(notice, /Guest profiles are disabled/);
    allowed = true;
    assert.equal((await manager.unlockGuestProfile(guest.profileId)).profileId, guest.profileId);
});

test('an unlocked desktop profile resumes across reload with timed unlock disabled; explicit lock revokes it', async (t) => {
    const priorWindow = globalThis.window;
    const store = new ProfileReloadSessionStore();
    const url = 'http://localhost:312/index.html';
    const bridge = {
        arm: async (id, key) => ({ armed: store.arm(1, url, id, key) }),
        consume: async () => store.consume(1, url),
        revoke: async () => store.revoke(1)
    };
    globalThis.window = { gridDesktop: { profileReloadSession: bridge } };
    t.after(() => { globalThis.window = priorWindow; });
    const transport = new MemoryTransport();
    const first = makeManager(transport);
    await first._loadIndex();
    const original = await first.createProfile({ name: 'Reload', password: 'reload profile password' });
    for (let i = 0; i < 2; i++) {
        store.navigate(1, url);
        const next = makeManager(transport);
        next.gate.open = () => assert.fail('a same-window reload should not open the password gate');
        assert.equal((await next.start()).profileId, original.profileId);
    }
    const last = makeManager(transport);
    store.navigate(1, url);
    await last.start();
    last._navigateToPicker = () => {};
    await last.exitSession('lock');
    store.navigate(1, url);
    assert.equal(store.consume(1, url), null);
});

test('invalid reload credentials fall back to the normal password gate without starting a session', async (t) => {
    const previous = globalThis.window;
    t.after(() => { globalThis.window = previous; });
    const transport = new MemoryTransport();
    const manager = makeManager(transport);
    await manager._loadIndex();
    const profile = await manager.createProfile({ name: 'Reload', password: 'reload profile password' });
    let revoked = false;
    globalThis.window = { gridDesktop: { profileReloadSession: {
        consume: async () => ({ profileId: profile.profileId, vaultKey: Buffer.alloc(32, 1).toString('base64') }),
        revoke: async () => { revoked = true; }
    } } };
    const next = makeManager(transport);
    next.gate.open = async () => 'password-gate';
    assert.equal(await next.start(), 'password-gate');
    assert.equal(next.session, null);
    assert.equal(revoked, true);
});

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

    async listFiles() {
        return [...this.files.keys()];
    }

    async deleteFile(filename) {
        const deleted = this.files.delete(filename);
        return { success: true, deleted };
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

function makeManager(transport, storage = new MemoryStorage(), { search = '' } = {}) {
    return new ProfileManager({
        transport,
        storage,
        kdf: TEST_KDF,
        documentRef: null,
        locationRef: { search, href: `http://localhost:312/${search}` },
        historyRef: null
    });
}

test('queued profile denial drains networking, clears the session, and reaches the picker', { timeout: 2000 }, async (t) => {
    const previousWindow = globalThis.window;
    t.after(() => { globalThis.window = previousWindow; });
    for (const guest of [false, true]) {
        const profileManager = makeManager(new MemoryTransport());
        await profileManager._loadIndex();
        if (guest) await profileManager.createGuestProfile();
        else await profileManager.createProfile({ name: 'Denied', password: 'denied profile password' });
        assert.ok(profileManager.session);
        const net = new NetworkManager({ profileManager, modules: { get: () => null } });
        t.after(() => net.destroy());
        let navigations = 0;
        let resolvePicker;
        const picker = new Promise((resolve, reject) => {
            const timeout = setTimeout(() => reject(new Error('Profile denial did not reach the picker')), 1000);
            t.after(() => clearTimeout(timeout));
            resolvePicker = () => { clearTimeout(timeout); resolve(); };
        });
        profileManager._navigateToPicker = action => {
            assert.equal(action, 'lock');
            assert.equal(profileManager.session, null);
            navigations++;
            resolvePicker();
        };
        const order = [];
        globalThis.window = { grid: { shutdown: async () => {
            order.push('shutdown');
            await net.quiesce();
            order.push('drained');
            net.destroy();
        } } };
        // Match the promise chain used by ws.onmessage, including a second
        // denial already queued before the first one stops incoming messages.
        net._messageQueue = net._messageQueue
            .then(() => net._handleMessage({ type: 'profile-access-denied' }))
            .then(() => { order.push('queued'); return net._handleMessage({ type: 'profile-access-denied' }); });
        await picker;
        assert.ok(order.indexOf('queued') < order.indexOf('drained'));
        assert.equal(navigations, 1);
        assert.equal(net._acceptingMessages, false);
        net._scheduleReconnect('close');
        assert.equal(net.reconnectTimer, null);
    }
});

test('builder retains its draft when either the encrypted vault or profile index fails, then retries durably', async () => {
    for (const failedFile of ['vault', 'index']) {
        const transport = new MemoryTransport();
        const profileManager = makeManager(transport);
        await profileManager._loadIndex();
        const session = await profileManager.createProfile({ name: 'Builder', password: 'builder profile password' });
        const original = structuredClone(session.profile);
        const drafts = new Map();
        const storage = {
            get: (key, fallback = null) => drafts.has(key) ? structuredClone(drafts.get(key)) : fallback,
            set: (key, value) => drafts.set(key, structuredClone(value)),
            remove: key => drafts.delete(key)
        };
        const modules = new Map();
        const grid = { profileManager, storage, modules: { get: id => modules.get(id) } };
        const manager = new UserManager(grid);
        await manager.init();
        const api = Object.fromEntries(Object.entries(usersModule.api).map(([key, fn]) => [key, fn.bind({ manager })]));
        modules.set('core.users', { api });
        const builder = new DiscBuilderWindow(grid, null);
        builder._profileHandler = value => builder._onProfileUpdated(value);
        builder._bindUsers();
        const model = builder._ensureModel();
        model.updateClassic({ body: '#112233' });
        const draft = structuredClone(model.publishable);
        const events = [];
        manager.on('profile-updated', profile => events.push(profile));
        transport.failNextSave(failedFile === 'vault' ? ProfileFiles.profileFile(session.profileId) : ProfileFiles.INDEX_FILE);

        assert.equal(await builder.apply(), false);
        assert.match(builder.applyError, /Injected save failure/);
        assert.equal(model.dirty, true);
        assert.deepEqual(manager.get(), original, 'failed writes do not announce an applied in-memory profile');
        assert.deepEqual(events, []);
        assert.deepEqual(storage.get('discBuilderDraft').disc, draft);

        const reopened = new DiscBuilderWindow(grid, null)._ensureModel();
        assert.deepEqual(reopened.disc, draft);
        assert.equal(reopened.dirty, true);
        assert.equal(await builder.apply(), true);
        assert.equal(model.dirty, false);
        assert.equal(storage.get('discBuilderDraft', null), null);
        assert.equal(events.length, 1);

        const restarted = makeManager(transport);
        await restarted._loadIndex();
        const unlocked = await restarted.unlockProfile(session.profileId, 'builder profile password');
        assert.deepEqual(unlocked.profile.avatarDisc, draft, 'success means the design survives a fresh unlock');
        builder._unbindUsers();
        manager.destroy();
    }
});

// start() must never reach the picker on a guest launch, so the gate is
// replaced with one that fails the test if it is opened.
function refuseGate(manager) {
    const notices = [];
    manager.gate = {
        open: () => assert.fail('the profile picker opened during a guest launch'),
        setNotice: (message) => notices.push(message)
    };
    return notices;
}

function settingsFor(transport, profileId) {
    return transport.files.get(profileScopedFile(profileId, 'user_settings.json')) || null;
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

test('new full and guest profiles persist a composed disc generated from their public key', async () => {
    for (const guest of [false, true]) {
        const transport = new MemoryTransport();
        const manager = makeManager(transport);
        await manager._loadIndex();
        const session = guest
            ? await manager.createGuestProfile({ color: '#123456' })
            : await manager.createProfile({ name: 'New', password: 'new profile password' });
        const { publicKey, color, avatarDisc } = session.profile;
        assert.deepEqual(avatarDisc, composeAvatarDisc(null,
            generateSignatureDesign(publicKey), color,
            { motion: generateSignatureMotion(publicKey) }));
        assert.equal(avatarDisc.v, 2);
        assert.ok(avatarDisc.design.layers.length > 0);
        assert.deepEqual(manager.getProfiles()[0].avatarDisc, avatarDisc);

        const restarted = makeManager(transport);
        await restarted._loadIndex();
        const reopened = guest
            ? await restarted.enterGuestProfile()
            : await restarted.unlockProfile(session.profileId, 'new profile password');
        assert.deepEqual(reopened.profile.avatarDisc, avatarDisc, 'unlock keeps the saved design');
        if (guest) {
            const upgraded = await restarted.upgradeGuestProfile('upgraded profile password');
            assert.deepEqual(upgraded.profile.avatarDisc, avatarDisc, 'upgrade keeps the saved design');
        }
    }
});

test('opening and importing existing profiles preserves absent, classic, and composed discs', async () => {
    const discs = [undefined, normalizeAvatarDisc({ style: 'orbit', body: '#123456' }),
        composeAvatarDisc(null, { layers: [{ kind: 'ring', role: 'c2' }] }, '#336699')];
    for (const avatarDisc of discs) {
        const transport = new MemoryTransport();
        const source = makeManager(transport);
        await source._loadIndex();
        const session = await source.createProfile({ name: 'Existing', password: 'existing profile password' });
        // Model a stored profile from before this default, including one that
        // has never saved a disc. Both the public descriptor and vault agree.
        const descriptor = source.index.profiles[0];
        const filename = ProfileFiles.profileFile(descriptor.id);
        const { payload } = await source._decryptVault(await transport.load(filename), 'existing profile password');
        if (avatarDisc === undefined) {
            delete descriptor.avatarDisc;
            delete payload.profile.avatarDisc;
        } else {
            descriptor.avatarDisc = structuredClone(avatarDisc);
            payload.profile.avatarDisc = structuredClone(avatarDisc);
        }
        await transport.save(filename, (await source._encryptPayload(payload, 'existing profile password')).vault);
        await source._saveIndex();

        const reopened = makeManager(transport);
        await reopened._loadIndex();
        assert.deepEqual((await reopened.unlockProfile(session.profileId, 'existing profile password')).profile.avatarDisc,
            avatarDisc);
        assert.deepEqual(reopened.getProfiles()[0].avatarDisc, avatarDisc);
        const destination = makeManager(new MemoryTransport());
        await destination._loadIndex();
        const imported = await destination.importProfile(await reopened.exportCurrentProfile());
        assert.deepEqual((await destination.unlockProfile(imported.id, 'existing profile password')).profile.avatarDisc,
            avatarDisc);
    }
});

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

test('profile activation binds the desktop browser scope before the session returns', async (t) => {
    const bound = [];
    globalThis.window = {
        gridDesktop: { browserPanel: { bindProfile: async (id) => { bound.push(id); } } }
    };
    t.after(() => { delete globalThis.window; });
    const transport = new MemoryTransport();
    const manager = makeManager(transport);
    await manager._loadIndex();
    const session = await manager.createProfile({
        name: 'Scoped',
        password: 'a sufficiently long password'
    });
    assert.deepEqual(bound, [session.profileId]);
    assert.equal(globalThis.window.gridProfileSession.profileId, session.profileId);
});

test('timed desktop unlock stores a derived vault key and reopens the full profile', async (t) => {
    const priorWindow = globalThis.window;
    const transport = new MemoryTransport();
    let durationMs = 0;
    let remembered = null;
    let switchEligible = false;
    let arms = 0;
    const bridge = {
        async status() {
            return { available: true, durationMs, expiresAt: null };
        },
        async configure(profileId, nextDuration, vaultKey) {
            durationMs = nextDuration;
            remembered = { profileId, vaultKey };
            return { available: true, durationMs, expiresAt: null };
        },
        async arm(profileId, vaultKey) {
            arms++;
            remembered = { profileId, vaultKey };
            return { armed: true };
        },
        async consume(profileId) {
            if (remembered?.profileId !== profileId) return null;
            const result = remembered;
            remembered = null;
            return result;
        },
        async consumeSession(profileId) {
            if (!switchEligible) return null;
            switchEligible = false;
            return await this.consume(profileId);
        },
        async authorizeSwitch(profileId) {
            switchEligible = remembered?.profileId === profileId;
            return { authorized: switchEligible };
        },
        async revoke() { remembered = null; return { revoked: true }; },
        async disable() { durationMs = 0; remembered = null; return { disabled: true }; }
    };
    globalThis.window = {
        gridDesktop: {
            timedProfileUnlock: bridge,
            browserPanel: { bindProfile: async () => true }
        }
    };
    t.after(() => {
        if (priorWindow === undefined) delete globalThis.window;
        else globalThis.window = priorWindow;
    });

    const manager = makeManager(transport);
    await manager._loadIndex();
    const created = await manager.createProfile({
        name: 'Remembered',
        password: 'remember this profile password'
    });
    const configured = await manager.setTimedUnlockDuration(
        60 * 60 * 1000,
        'remember this profile password'
    );
    assert.equal(configured.durationMs, 60 * 60 * 1000);
    assert.equal(remembered.profileId, created.profileId);
    assert.equal(Buffer.from(remembered.vaultKey, 'base64').byteLength, 32);

    const restarted = makeManager(transport);
    restarted.gate = {
        open: () => assert.fail('the password gate opened during a valid timed unlock'),
        setNotice: () => {}
    };
    const reopened = await restarted.start();
    assert.equal(reopened.profileId, created.profileId);
    assert.equal(reopened.profile.name, 'Remembered');
    assert.equal(reopened.isGuest, false);
    assert.equal(arms, 1, 'a consumed key is re-armed only after successful vault activation');

    await bridge.authorizeSwitch(created.profileId);
    restarted._clearSession();
    const switchedBack = await restarted.trySessionTimedUnlock(created.profileId);
    assert.equal(switchedBack.profileId, created.profileId);
    assert.equal(arms, 2, 'switching back re-arms the key after successful activation');
});

test('timed unlock configuration verifies the current password and explicit lock revokes it', async (t) => {
    const priorWindow = globalThis.window;
    const transport = new MemoryTransport();
    const revoked = [];
    let configured = 0;
    let assigned = null;
    globalThis.window = {
        gridDesktop: {
            timedProfileUnlock: {
                status: async () => ({ available: true, durationMs: configured }),
                configure: async (_profileId, durationMs) => {
                    configured = durationMs;
                    return { available: true, durationMs };
                },
                arm: async () => ({ armed: false }),
                revoke: async (profileId) => { revoked.push(profileId); },
                revokeSession: async () => { revoked.push('all'); },
                disable: async () => {}
            }
        },
        grid: { shutdown: async () => {} }
    };
    t.after(() => {
        if (priorWindow === undefined) delete globalThis.window;
        else globalThis.window = priorWindow;
    });
    const manager = new ProfileManager({
        transport,
        storage: new MemoryStorage(),
        kdf: TEST_KDF,
        documentRef: null,
        locationRef: {
            search: '',
            href: 'http://localhost:312/',
            assign(value) { assigned = value; }
        },
        historyRef: null
    });
    await manager._loadIndex();
    const session = await manager.createProfile({
        name: 'Locked',
        password: 'locked profile password'
    });
    await assert.rejects(
        manager.setTimedUnlockDuration(15 * 60 * 1000, 'wrong profile password'),
        /Current password is incorrect/
    );
    assert.equal(configured, 0);

    await manager.setTimedUnlockDuration(15 * 60 * 1000, 'locked profile password');
    await manager.exitSession('lock');
    assert.deepEqual(revoked, ['all']);
    assert.ok(assigned);
});

test('switching profiles preserves timed unlock while explicit lock revokes it', async (t) => {
    const priorWindow = globalThis.window;
    const revoked = [];
    const prepared = [];
    let assigned = null;
    globalThis.window = {
        gridDesktop: { timedProfileUnlock: {
            arm: async () => ({ armed: true }),
            authorizeSwitch: async (profileId) => {
                prepared.push(profileId);
                return { authorized: true };
            },
            revoke: async (profileId) => { revoked.push(profileId); },
            revokeSession: async () => { revoked.push('all'); }
        } },
        grid: { shutdown: async () => {} }
    };
    t.after(() => {
        if (priorWindow === undefined) delete globalThis.window;
        else globalThis.window = priorWindow;
    });
    const manager = new ProfileManager({
        transport: new MemoryTransport(),
        storage: new MemoryStorage(),
        kdf: TEST_KDF,
        documentRef: null,
        locationRef: {
            search: '', href: 'http://localhost:312/',
            assign(value) { assigned = value; }
        },
        historyRef: null
    });
    await manager._loadIndex();
    const session = await manager.createProfile({
        name: 'Switchable', password: 'switchable profile password'
    });

    await manager.exitSession('switch');
    assert.deepEqual(revoked, []);
    assert.deepEqual(prepared, [session.profileId]);
    assert.ok(assigned);

    await manager.unlockProfile(session.profileId, 'switchable profile password');
    await manager.exitSession('lock');
    assert.deepEqual(revoked, ['all']);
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
        'grid:userProfile': JSON.stringify(originalProfile),
        'grid:theme': JSON.stringify('legacy theme')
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
    assert.equal(manager.getProfiles()[0].legacyNamespace, 'grid');
    await manager.completeLegacyFileMigration(migrated.profileId);
    assert.equal(manager.getProfiles()[0].legacyFiles, false);
    assert.equal(manager.getProfiles()[0].legacyNamespace, 'grid');
    assert.equal(
        (await transport.load(ProfileFiles.INDEX_FILE)).profiles[0].legacyNamespace,
        'grid'
    );
    assert.equal(storage.getItem('grid:theme'), JSON.stringify('legacy theme'));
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
        avatarModel: { kind: 'vrm', hash: 'a'.repeat(64), size: 1000, name: 'User.vrm', height: 1.8, scale: 1.5, animate: false,
            fallback: { kind: 'vrm', hash: 'b'.repeat(64), size: 500, name: 'Light.vrm', height: 1.8, animate: true } },
        avatarNameLabel: { placement: 'below', distance: 0.4 },
        avatarDisc: {
            style: 'orbit',
            body: '#123456',
            accent: '#00ffaa',
            marker: '#ff00ff',
            detail: 120,
            motion: -4,
            effect: 'scan',
            glow: 140,
            variant: 12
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
    assert.deepEqual(restored.profile.avatarModel, { kind: 'vrm', hash: 'a'.repeat(64), size: 1000, name: 'User.vrm', height: 1.8, scale: 1.5, animate: false,
            fallback: { kind: 'vrm', hash: 'b'.repeat(64), size: 500, name: 'Light.vrm', height: 1.8, scale: 1, animate: true } });
    assert.deepEqual(restored.profile.avatarNameLabel, { placement: 'below', distance: 0.4 });
    assert.deepEqual(restored.profile.avatarDisc, {
        style: 'orbit',
        body: '#123456',
        accent: '#00ffaa',
        marker: '#ff00ff',
        detail: 100,
        motion: 0,
        motionStyle: 'steady',
        reverse: false,
        bob: 100,
        markerAlpha: 100,
        effect: 'scan',
        glow: 100,
        variant: 12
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

test('deleting the active profile requires its exact display name and removes only its local namespace', async (t) => {
    const priorWindow = globalThis.window;
    let shutdowns = 0;
    let assigned = null;
    const location = {
        search: '?guest=1&discoverable=off&profileAction=create',
        href: 'http://localhost:312/?guest=1&discoverable=off&profileAction=create',
        assign(value) { assigned = value; }
    };
    const transport = new MemoryTransport();
    const storage = new MemoryStorage();
    const manager = new ProfileManager({
        transport,
        storage,
        kdf: TEST_KDF,
        documentRef: null,
        locationRef: location,
        historyRef: null
    });
    await manager._loadIndex();
    const kept = await manager.createProfile({
        name: 'Kept User',
        password: 'kept user password'
    });
    const deleted = await manager.createProfile({
        name: 'Delete Me',
        password: 'delete me password'
    });
    const keptVault = ProfileFiles.profileFile(kept.profileId);
    const deletedVault = ProfileFiles.profileFile(deleted.profileId);
    const keptDocument = profileScopedFile(kept.profileId, 'space_state.json');
    const deletedDocument = profileScopedFile(deleted.profileId, 'space_state.json');
    await transport.save(keptDocument, { owner: 'kept' });
    await transport.save(deletedDocument, { owner: 'deleted' });
    await transport.save('plaza_state.json', { shared: true });
    await transport.save('blob_metadata.json', { shared: true });
    const keptPrefix = `grid-profile-${kept.profileId.replace(/[^a-zA-Z0-9]/g, '')}:`;
    const deletedPrefix = `grid-profile-${deleted.profileId.replace(/[^a-zA-Z0-9]/g, '')}:`;
    storage.setItem(`${keptPrefix}theme`, 'kept');
    storage.setItem(`${deletedPrefix}theme`, 'deleted');
    storage.setItem(`${deletedPrefix}installedModules`, 'deleted');

    globalThis.window = {
        grid: { shutdown: async () => { shutdowns++; } },
        gridProfileSession: manager.getSession()
    };
    t.after(() => {
        if (priorWindow === undefined) delete globalThis.window;
        else globalThis.window = priorWindow;
    });

    await assert.rejects(manager.deleteCurrentProfile('delete me'), /Type "Delete Me" exactly/);
    assert.equal(shutdowns, 0);
    assert.ok(transport.files.has(deletedVault));

    const result = await manager.deleteCurrentProfile('Delete Me');
    assert.equal(result.profileId, deleted.profileId);
    assert.equal(result.cleanupFailures, 0);
    assert.equal(shutdowns, 1);
    assert.equal(manager.getSession(), null);
    assert.deepEqual(manager.getProfiles().map((profile) => profile.id), [kept.profileId]);
    assert.equal(manager.getLastUsedProfileId(), kept.profileId);
    assert.ok(transport.files.has(keptVault));
    assert.ok(transport.files.has(keptDocument));
    assert.equal(transport.files.has(deletedVault), false);
    assert.equal(transport.files.has(deletedDocument), false);
    assert.ok(transport.files.has('plaza_state.json'));
    assert.ok(transport.files.has('blob_metadata.json'));
    assert.equal(storage.getItem(`${keptPrefix}theme`), 'kept');
    assert.equal(storage.getItem(`${deletedPrefix}theme`), null);
    assert.equal(storage.getItem(`${deletedPrefix}installedModules`), null);
    assert.equal(globalThis.window.grid, null);
    assert.equal(globalThis.window.gridProfileSession, null);
    const target = new URL(assigned);
    assert.equal(target.searchParams.has('guest'), false);
    assert.equal(target.searchParams.has('discoverable'), false);
    assert.equal(target.searchParams.has('profileAction'), false);
});

test('a failed profile-index commit after shutdown returns to the picker for a retry', async (t) => {
    const priorWindow = globalThis.window;
    let shutdowns = 0;
    let assigned = null;
    const location = {
        search: '',
        href: 'http://localhost:312/',
        assign(value) { assigned = value; }
    };
    const transport = new MemoryTransport();
    const manager = new ProfileManager({
        transport,
        storage: new MemoryStorage(),
        kdf: TEST_KDF,
        documentRef: null,
        locationRef: location,
        historyRef: null
    });
    await manager._loadIndex();
    const created = await manager.createProfile({
        name: 'Retry Delete',
        password: 'retry delete password'
    });
    const vault = ProfileFiles.profileFile(created.profileId);
    transport.failNextSave(ProfileFiles.INDEX_FILE);
    globalThis.window = {
        grid: { shutdown: async () => { shutdowns++; } },
        gridProfileSession: manager.getSession()
    };
    t.after(() => {
        if (priorWindow === undefined) delete globalThis.window;
        else globalThis.window = priorWindow;
    });

    await assert.rejects(
        manager.deleteCurrentProfile('Retry Delete'),
        /Injected save failure/
    );

    assert.equal(shutdowns, 1);
    assert.equal(manager.getSession(), null);
    assert.equal(globalThis.window.grid, null);
    assert.ok(assigned, 'the stopped page navigated back to the profile picker');
    assert.equal(manager.getProfiles()[0].id, created.profileId);
    assert.ok(transport.files.has(vault));
    assert.equal((await transport.load(ProfileFiles.INDEX_FILE)).profiles[0].id, created.profileId);
});

test('deleting a retryable legacy migration clears owned source files and its old preferences', async (t) => {
    const priorWindow = globalThis.window;
    const identity = await generateLegacyIdentity();
    const namespace = 'grid-legacy-a';
    const storage = new MemoryStorage({
        [`${namespace}:identity`]: JSON.stringify(identity),
        [`${namespace}:userProfile`]: JSON.stringify({
            id: identity.publicKeyHex.slice(0, 32),
            publicKey: identity.publicKeyHex,
            name: 'Legacy Delete'
        }),
        [`${namespace}:theme`]: 'legacy theme',
        [`${namespace}:installedModules`]: 'legacy modules',
        'grid-other:theme': 'other profile'
    });
    const transport = new MemoryTransport();
    let assigned = null;
    const location = {
        search: '?profile=legacy-a',
        href: 'http://localhost:312/?profile=legacy-a',
        assign(value) { assigned = value; }
    };
    const manager = new ProfileManager({
        transport,
        storage,
        kdf: TEST_KDF,
        documentRef: null,
        locationRef: location,
        historyRef: null
    });
    await manager._loadIndex();
    manager._legacy = manager._readLegacyProfile();
    const session = await manager.secureLegacyProfile('legacy delete password');
    const ownScope = identity.publicKeyHex.replace(/[^a-zA-Z0-9]/g, '').slice(0, 16);
    const foreignScope = ownScope === 'deadbeefdeadbeef'
        ? 'feedfacefeedface'
        : 'deadbeefdeadbeef';
    const ownedDocuments = [
        'space_state.json',
        'user_settings.json',
        `inventory_${ownScope}.json`
    ];
    for (const filename of ownedDocuments) {
        await transport.save(filename, { owner: 'legacy' });
    }
    const foreignDocument = `inventory_${foreignScope}.json`;
    await transport.save(foreignDocument, { owner: 'other' });
    await transport.save('plaza_state.json', { shared: true });
    await transport.save('blob_metadata.json', { shared: true });
    const scopedPrefix = `grid-profile-${profileFileId(session.profileId)}:`;
    storage.setItem(`${scopedPrefix}theme`, 'migrated theme');

    assert.equal(manager.getProfiles()[0].legacyNamespace, namespace);
    assert.equal(storage.getItem(`${namespace}:identity`), null);
    assert.equal(storage.getItem(`${namespace}:theme`), 'legacy theme');

    globalThis.window = {
        grid: { shutdown: async () => {} },
        gridProfileSession: manager.getSession()
    };
    t.after(() => {
        if (priorWindow === undefined) delete globalThis.window;
        else globalThis.window = priorWindow;
    });

    const result = await manager.deleteCurrentProfile('Legacy Delete');

    assert.equal(result.cleanupFailures, 0);
    for (const filename of ownedDocuments) {
        assert.equal(transport.files.has(filename), false, `${filename} was left behind`);
    }
    assert.ok(transport.files.has(foreignDocument));
    assert.ok(transport.files.has('plaza_state.json'));
    assert.ok(transport.files.has('blob_metadata.json'));
    assert.equal(storage.getItem(`${namespace}:theme`), null);
    assert.equal(storage.getItem(`${namespace}:installedModules`), null);
    assert.equal(storage.getItem(`${scopedPrefix}theme`), null);
    assert.equal(storage.getItem('grid-other:theme'), 'other profile');
    assert.ok(assigned);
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

test('a guest launch opens the guest profile without the picker and reuses it next time', async () => {
    const transport = new MemoryTransport();
    const manager = makeManager(transport, new MemoryStorage(), { search: '?guest=1' });
    refuseGate(manager);

    const session = await manager.start();
    assert.equal(session.isGuest, true);
    assert.equal(manager.getProfiles().length, 1);

    const relaunch = makeManager(transport, new MemoryStorage(), { search: '?guest=1' });
    refuseGate(relaunch);
    const second = await relaunch.start();
    assert.equal(second.profileId, session.profileId);
    assert.equal(relaunch.getProfiles().length, 1);
});

test('a guest launch that cannot open a guest falls back to the picker with the reason', async () => {
    const transport = new MemoryTransport();
    const manager = makeManager(transport, new MemoryStorage(), { search: '?guest=1' });
    transport.failNextSave('profiles_index.json');
    const notices = [];
    manager.gate = {
        open: async () => 'picker-session',
        setNotice: (message) => notices.push(message)
    };

    assert.equal(await manager.start(), 'picker-session');
    assert.equal(notices.length, 1);
    assert.match(notices[0], /profiles_index\.json/);
});

test('launch discoverability is stored for the profile the window opens', async () => {
    const transport = new MemoryTransport();
    const manager = makeManager(transport, new MemoryStorage(), { search: '?guest=1&discoverable=off' });
    refuseGate(manager);

    const session = await manager.start();
    assert.equal(settingsFor(transport, session.profileId).discoverable, false);
    assert.equal(manager.getPendingDiscoverable(), null);
    assert.equal(await manager.readStartupDiscoverable({ profileId: session.profileId }), false);

    // A later launch without the flag keeps whatever the profile last stored,
    // which is what core.network reads when it connects.
    const relaunch = makeManager(transport, new MemoryStorage(), { search: '?guest=1' });
    refuseGate(relaunch);
    const second = await relaunch.start();
    assert.equal(settingsFor(transport, second.profileId).discoverable, false);
});

test('an unrecognized discoverable value is ignored instead of guessed', async () => {
    const transport = new MemoryTransport();
    const manager = makeManager(transport, new MemoryStorage(), { search: '?guest=1&discoverable=maybe' });
    refuseGate(manager);

    const session = await manager.start();
    assert.equal(manager.getPendingDiscoverable(), null);
    assert.equal(settingsFor(transport, session.profileId), null);
});

test('the picker switch writes only to the profile that is actually opened', async () => {
    const transport = new MemoryTransport();
    const manager = makeManager(transport);
    await manager._loadIndex();
    const first = await manager.createProfile({ name: 'First', password: 'first profile password' });
    const second = await manager.createProfile({ name: 'Second', password: 'second profile password' });

    // Chosen while the picker was offering the last-used profile, then a
    // different profile is unlocked.
    manager.setPendingDiscoverable(false);
    await manager.unlockProfile(first.profileId, 'first profile password');

    assert.equal(settingsFor(transport, first.profileId).discoverable, false);
    assert.equal(settingsFor(transport, second.profileId), null);
    assert.equal(manager.getPendingDiscoverable(), null);

    // An untouched switch leaves every stored preference alone.
    await manager.unlockProfile(second.profileId, 'second profile password');
    assert.equal(settingsFor(transport, second.profileId), null);
});

test('a hidden startup that cannot be saved refuses the session and stays retryable', async (t) => {
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));
    t.after(() => { console.warn = originalWarn; });

    const transport = new MemoryTransport();
    const manager = makeManager(transport);
    await manager._loadIndex();
    const created = await manager.createProfile({ name: 'Hidden', password: 'hidden profile password' });
    const settingsFile = profileScopedFile(created.profileId, 'user_settings.json');

    manager.setPendingDiscoverable(false);
    transport.failNextSave(settingsFile);
    const before = manager.getSession();
    await assert.rejects(
        manager.unlockProfile(created.profileId, 'hidden profile password'),
        /did not enter this profile/
    );
    // The gate never reaches _finish, so no session is handed to the engine.
    assert.deepEqual(manager.getSession(), before);
    assert.equal(manager.getPendingDiscoverable(), false);

    const retried = await manager.unlockProfile(created.profileId, 'hidden profile password');
    assert.equal(retried.profileId, created.profileId);
    assert.equal(settingsFor(transport, created.profileId).discoverable, false);

    // The opposite direction only costs discoverability, so it warns and enters.
    manager.setPendingDiscoverable(true);
    transport.failNextSave(settingsFile);
    assert.ok(await manager.unlockProfile(created.profileId, 'hidden profile password'));
    assert.equal(settingsFor(transport, created.profileId).discoverable, false);
    assert.ok(warnings.some((line) => line.includes('discoverable startup setting')));
});

test('startup discoverability merges into a legacy profile settings document', async () => {
    const originalIdentity = await generateLegacyIdentity();
    const storage = new MemoryStorage({
        'grid:identity': JSON.stringify(originalIdentity),
        'grid:userProfile': JSON.stringify({
            id: originalIdentity.publicKeyHex.slice(0, 32),
            publicKey: originalIdentity.publicKeyHex,
            name: 'Existing User'
        })
    });
    const transport = new MemoryTransport();
    await transport.save('user_settings.json', { cameraFov: 90, discoverable: true, walkMode: true });

    const manager = makeManager(transport, storage);
    await manager._loadIndex();
    manager._legacy = manager._readLegacyProfile();
    manager.setPendingDiscoverable(false);
    const session = await manager.secureLegacyProfile('legacy secure password');

    // core.storage's migration skips a scoped document that already exists and
    // then deletes the unprefixed one, so the copy has to carry every setting.
    assert.deepEqual(settingsFor(transport, session.profileId), {
        cameraFov: 90,
        discoverable: false,
        walkMode: true
    });
    assert.equal((await transport.load('user_settings.json')).discoverable, true);
    assert.equal(await manager.readStartupDiscoverable({ profileId: session.profileId }), false);
});

test('leaving a profile drops the launch parameters', async (t) => {
    const priorWindow = globalThis.window;
    let assigned = null;
    const location = {
        search: '?serverPort=312&guest=1&discoverable=0',
        href: 'http://localhost:312/?serverPort=312&guest=1&discoverable=0',
        assign(value) { assigned = value; }
    };
    globalThis.window = {};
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
    refuseGate(manager);
    await manager.start();
    await manager.exitSession('switch');

    const params = new URL(assigned).searchParams;
    assert.equal(params.get('serverPort'), '312');
    assert.equal(params.get('guest'), null);
    assert.equal(params.get('discoverable'), null);
});

test('settings that cannot be read are never merged over', async (t) => {
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));
    t.after(() => { console.warn = originalWarn; });

    const transport = new MemoryTransport();
    const manager = makeManager(transport);
    await manager._loadIndex();
    const created = await manager.createProfile({ name: 'Reader', password: 'reader profile password' });
    const settingsFile = profileScopedFile(created.profileId, 'user_settings.json');
    await transport.save(settingsFile, { cameraFov: 90, walkMode: true, discoverable: true });

    // A read that fails is not evidence that the document is empty. Merging
    // into nothing here would erase every other setting in the profile.
    const load = transport.load.bind(transport);
    let failRead = true;
    transport.load = async (filename) => {
        if (filename === settingsFile && failRead) throw new Error('storage did not answer');
        return await load(filename);
    };

    manager.setPendingDiscoverable(false);
    await assert.rejects(
        manager.unlockProfile(created.profileId, 'reader profile password'),
        /did not enter this profile/
    );
    assert.deepEqual(await load(settingsFile), { cameraFov: 90, walkMode: true, discoverable: true });

    failRead = false;
    await manager.unlockProfile(created.profileId, 'reader profile password');
    assert.deepEqual(settingsFor(transport, created.profileId), {
        cameraFov: 90,
        walkMode: true,
        discoverable: false
    });
});

test('a refused hidden startup leaves no half-created identity behind', async () => {
    const transport = new MemoryTransport();
    const manager = makeManager(transport);
    await manager._loadIndex();

    const save = transport.save.bind(transport);
    let failSettingsWrites = true;
    transport.save = async (filename, content) => {
        if (filename.endsWith('user_settings.json') && failSettingsWrites) {
            throw new Error('Injected settings failure');
        }
        return await save(filename, content);
    };

    manager.setPendingDiscoverable(false);
    await assert.rejects(
        manager.createProfile({ name: 'Refused', password: 'refused profile password' }),
        /did not enter this profile/
    );
    // Nothing was committed, so the first-run form still has a way forward and
    // a retry does not strand a second identity.
    assert.deepEqual(manager.getProfiles(), []);
    assert.deepEqual([...transport.files.keys()], []);

    await assert.rejects(manager.enterGuestProfile(), /did not enter this profile/);
    assert.deepEqual(manager.getProfiles(), []);

    failSettingsWrites = false;
    const session = await manager.createProfile({ name: 'Refused', password: 'refused profile password' });
    assert.equal(manager.getProfiles().length, 1);
    assert.equal(settingsFor(transport, session.profileId).discoverable, false);
});

test('a refused hidden startup leaves the legacy install untouched', async () => {
    const originalIdentity = await generateLegacyIdentity();
    const storage = new MemoryStorage({
        'grid:identity': JSON.stringify(originalIdentity),
        'grid:userProfile': JSON.stringify({
            id: originalIdentity.publicKeyHex.slice(0, 32),
            publicKey: originalIdentity.publicKeyHex,
            name: 'Existing User'
        })
    });
    const transport = new MemoryTransport();
    await transport.save('user_settings.json', { cameraFov: 90 });

    const manager = makeManager(transport, storage);
    await manager._loadIndex();
    manager._legacy = manager._readLegacyProfile();

    const save = transport.save.bind(transport);
    transport.save = async (filename, content) => {
        if (filename.endsWith('user_settings.json') && filename !== 'user_settings.json') {
            throw new Error('Injected settings failure');
        }
        return await save(filename, content);
    };

    manager.setPendingDiscoverable(false);
    await assert.rejects(
        manager.secureLegacyProfile('legacy secure password'),
        /did not enter this profile/
    );
    assert.deepEqual(manager.getProfiles(), []);
    assert.ok(storage.getItem('grid:identity'), 'plaintext identity survives a refused secure');
    assert.deepEqual(await transport.load('user_settings.json'), { cameraFov: 90 });
});

test('startup discoverability is read for a real target only', async () => {
    const transport = new MemoryTransport();
    const manager = makeManager(transport);
    await manager._loadIndex();
    const created = await manager.createProfile({ name: 'Reader', password: 'reader profile password' });
    await transport.save('user_settings.json', { discoverable: false });

    // A profile that does not exist yet inherits nothing, so the picker shows
    // Grid's default rather than a value the new profile will not use.
    assert.equal(await manager.readStartupDiscoverable(), null);
    assert.equal(await manager.readStartupDiscoverable({ profileId: 'no-such-profile' }), null);
    assert.equal(await manager.readStartupDiscoverable({ profileId: created.profileId }), null);
    // Securing the legacy install adopts the document it already wrote.
    assert.equal(await manager.readStartupDiscoverable({ legacy: true }), false);
});

test('a creation that fails after saving the setting still hides its retry', async () => {
    const transport = new MemoryTransport();
    const manager = makeManager(transport);
    await manager._loadIndex();

    const save = transport.save.bind(transport);
    let failVaultWrite = true;
    transport.save = async (filename, content) => {
        if (filename.startsWith('profile_vault_') && failVaultWrite) {
            throw new Error('Injected vault failure');
        }
        return await save(filename, content);
    };

    manager.setPendingDiscoverable(false);
    await assert.rejects(
        manager.createProfile({ name: 'Retried', password: 'retried profile password' }),
        /Injected vault failure/
    );
    // The identity was never committed, so the retry mints a new one — and the
    // switch still says hidden, so that new identity has to be hidden too.
    assert.deepEqual(manager.getProfiles(), []);
    assert.equal(manager.getPendingDiscoverable(), false);

    failVaultWrite = false;
    const session = await manager.createProfile({ name: 'Retried', password: 'retried profile password' });
    assert.equal(settingsFor(transport, session.profileId).discoverable, false);
    assert.equal(manager.getPendingDiscoverable(), null);
});

test('a profile id that would collide with the unprefixed documents is rejected', async () => {
    const transport = new MemoryTransport();
    const source = makeManager(transport);
    await source._loadIndex();
    const original = await source.createProfile({ name: 'Portable', password: 'portable profile password' });
    const backup = await source.exportCurrentProfile();

    // `--------` passes the old id shape but sanitizes to nothing, which would
    // scope every document of this profile to the shared root filenames.
    const destination = makeManager(new MemoryTransport());
    await destination._loadIndex();
    await assert.rejects(
        destination.importProfile({ ...backup, profile: { ...backup.profile, id: '--------' } }),
        /damaged/
    );
    assert.deepEqual(destination.getProfiles(), []);

    // A normal id still imports.
    const imported = await destination.importProfile(backup);
    assert.equal(imported.publicKey, original.profile.publicKey);
});

test('the staged setting is written once, so a creation cannot be refused after it commits', async () => {
    const transport = new MemoryTransport();
    const manager = makeManager(transport);
    await manager._loadIndex();

    const load = transport.load.bind(transport);
    const settingsReads = [];
    let failReadsAfter = Infinity;
    transport.load = async (filename) => {
        if (filename.endsWith('user_settings.json')) {
            settingsReads.push(filename);
            if (settingsReads.length > failReadsAfter) throw new Error('storage did not answer');
        }
        return await load(filename);
    };

    // _activate runs the same step again for the unlock paths. On a creation it
    // must not read a second time: that read happens after the vault and index
    // are durable, so failing it would refuse a session whose identity exists.
    manager.setPendingDiscoverable(false);
    failReadsAfter = 1;
    const session = await manager.createProfile({ name: 'Once', password: 'once profile password' });
    assert.equal(settingsReads.length, 1);
    assert.equal(manager.getProfiles().length, 1);
    assert.equal(settingsFor(transport, session.profileId).discoverable, false);
    assert.equal(manager.getPendingDiscoverable(), null);
});

test('a profile id that reduces to another profile filename is rejected', async () => {
    const transport = new MemoryTransport();
    const source = makeManager(transport);
    await source._loadIndex();
    await source.createProfile({ name: 'Portable', password: 'portable profile password' });
    const backup = await source.exportCurrentProfile();

    const destination = makeManager(new MemoryTransport());
    await destination._loadIndex();

    // Every filename is built from the id with the dashes removed, so these
    // three all reach the same documents as an id of `aaaaaaaa1`.
    for (const id of ['--------', 'a-------', '-------a']) {
        await assert.rejects(
            destination.importProfile({ ...backup, profile: { ...backup.profile, id } }),
            /damaged/,
            `id ${id} should not be accepted`
        );
    }

    const first = await destination.importProfile({
        ...backup,
        profile: { ...backup.profile, id: 'aaaaaaaa-1' }
    });
    assert.equal(destination.getProfiles().length, 1);
    // A different id, the same filenames, and a different identity: importing
    // it would overwrite the vault that is already there.
    const other = await makeManager(new MemoryTransport());
    await other._loadIndex();
    await other.createProfile({ name: 'Other', password: 'other profile password' });
    const otherBackup = await other.exportCurrentProfile();
    await assert.rejects(
        destination.importProfile({
            ...otherBackup,
            profile: { ...otherBackup.profile, id: 'aaaaaaaa1' }
        }),
        /already on this machine/
    );
    assert.equal(destination.getProfiles().length, 1);
    assert.equal(destination.getProfiles()[0].id, first.id);
});

test('the discoverability parameter is spent once, so an in-session reload cannot re-apply it', async () => {
    const transport = new MemoryTransport();
    const replaced = [];
    const manager = new ProfileManager({
        transport,
        storage: new MemoryStorage(),
        kdf: TEST_KDF,
        documentRef: null,
        locationRef: {
            search: '?serverPort=312&guest=1&discoverable=0',
            href: 'http://localhost:312/index.html?serverPort=312&guest=1&discoverable=0'
        },
        historyRef: { replaceState: (_state, _title, url) => replaced.push(url) }
    });
    refuseGate(manager);

    const session = await manager.start();
    assert.equal(settingsFor(transport, session.profileId).discoverable, false);

    // `guest` stays: it names the profile this window opens, and a reload
    // should still open it. `discoverable` has been stored on that profile, and
    // leaving it would overrule a later change from the Network panel.
    const url = new URL(replaced.at(-1));
    assert.equal(url.searchParams.get('guest'), '1');
    assert.equal(url.searchParams.get('serverPort'), '312');
    assert.equal(url.searchParams.get('discoverable'), null);
});


test('server-disabled profiles cannot activate even with valid vault credentials', async () => {
    const transport = new MemoryTransport();
    const manager = makeManager(transport); await manager._loadIndex();
    const original = await manager.createProfile({ name: 'Blocked', password: 'blocked profile password' });
    manager._clearSession();
    transport.checkProfileAccess = async () => { throw new Error('This profile is disabled by the server administrator'); };
    await assert.rejects(manager.unlockProfile(original.profileId, 'blocked profile password'), /disabled by the server/);
    assert.equal(manager.getSession(), null);
});
