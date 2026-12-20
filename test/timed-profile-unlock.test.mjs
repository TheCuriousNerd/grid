// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

import {
    TIMED_UNLOCK_DURATIONS,
    TimedProfileUnlockStore
} from '../electron/timed-profile-unlock.js';

const PROFILE_ID = '11111111-2222-4333-8444-555555555555';
const SECOND_PROFILE_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const VAULT_KEY = Buffer.alloc(32, 0x42).toString('base64');

class FakeSafeStorage {
    constructor({ available = true, backend = 'gnome_libsecret' } = {}) {
        this.available = available;
        this.backend = backend;
    }

    async isAsyncEncryptionAvailable() {
        return this.available;
    }

    getSelectedStorageBackend() {
        return this.backend;
    }

    async encryptStringAsync(value) {
        return Buffer.from(`sealed:${value}`, 'utf8');
    }

    async decryptStringAsync(value) {
        const text = Buffer.from(value).toString('utf8');
        if (!text.startsWith('sealed:')) throw new Error('not sealed');
        return { result: text.slice('sealed:'.length), shouldReEncrypt: false };
    }
}

function makeStore(t, options = {}) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'grid-timed-unlock-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    let now = options.now ?? 1_000_000;
    const store = new TimedProfileUnlockStore({
        filePath: path.join(directory, 'timed.json'),
        safeStorage: options.safeStorage || new FakeSafeStorage(),
        platform: options.platform || 'darwin',
        now: () => now
    });
    return {
        store,
        advance(milliseconds) { now += milliseconds; },
        setNow(value) { now = value; },
        filePath: store.filePath
    };
}

test('timed unlock starts only after a clean quit and is consumed once', async (t) => {
    const h = makeStore(t);
    const duration = TIMED_UNLOCK_DURATIONS[0];
    await h.store.configure(PROFILE_ID, duration, VAULT_KEY);

    assert.equal(await h.store.consume(PROFILE_ID), null,
        'an armed key is not eligible until clean quit records the window');
    await h.store.arm(PROFILE_ID, VAULT_KEY);
    assert.equal(h.store.markCleanQuit(), true);
    h.advance(duration - 1);

    assert.deepEqual(await h.store.consume(PROFILE_ID), {
        profileId: PROFILE_ID,
        vaultKey: VAULT_KEY
    });
    assert.equal(await h.store.consume(PROFILE_ID), null,
        'consumption clears the on-disk credential before renderer activation');
});

test('profile switching can consume a configured key in the same process', async (t) => {
    const h = makeStore(t);
    await h.store.configure(PROFILE_ID, TIMED_UNLOCK_DURATIONS[1], VAULT_KEY);

    assert.equal(await h.store.consumeSession(PROFILE_ID), null,
        'arming alone does not make a window close look like a profile switch');
    assert.equal(h.store.authorizeSwitch(PROFILE_ID), true);
    assert.deepEqual(await h.store.consumeSession(PROFILE_ID), {
        profileId: PROFILE_ID,
        vaultKey: VAULT_KEY
    });
    assert.equal(await h.store.consumeSession(PROFILE_ID), null,
        'the renderer must re-arm only after the switched profile activates');

    await h.store.arm(PROFILE_ID, VAULT_KEY);
    h.store.authorizeSwitch(PROFILE_ID);
    assert.equal(h.store.revokeSessionCredentials(), true);
    assert.equal(await h.store.consumeSession(PROFILE_ID), null,
        'a renderer failure revokes every same-process credential');
});

test('locking revokes every profile authorized for same-process switching', async (t) => {
    const h = makeStore(t);
    const duration = TIMED_UNLOCK_DURATIONS[1];
    await h.store.configure(PROFILE_ID, duration, VAULT_KEY);
    h.store.authorizeSwitch(PROFILE_ID);
    await h.store.configure(SECOND_PROFILE_ID, duration, VAULT_KEY);
    h.store.authorizeSwitch(SECOND_PROFILE_ID);

    assert.equal(h.store.revokeSessionCredentials(), true);
    assert.equal(await h.store.consumeSession(PROFILE_ID), null);
    assert.equal(await h.store.consumeSession(SECOND_PROFILE_ID), null);
});

test('a process restart discards an armed key that never reached clean quit', async (t) => {
    const h = makeStore(t);
    const safeStorage = h.store.safeStorage;
    await h.store.configure(PROFILE_ID, TIMED_UNLOCK_DURATIONS[0], VAULT_KEY);

    const restarted = new TimedProfileUnlockStore({
        filePath: h.filePath,
        safeStorage,
        platform: 'darwin',
        now: () => 1_000_000
    });
    assert.equal(await restarted.consume(PROFILE_ID), null);
    assert.equal(restarted.markCleanQuit(), false,
        'the new process cannot turn the crashed process credential into a valid window');
    assert.equal((await restarted.status(PROFILE_ID)).durationMs, TIMED_UNLOCK_DURATIONS[0]);
});

test('successful reopen can re-arm a fresh window on the next clean quit', async (t) => {
    const h = makeStore(t);
    const duration = TIMED_UNLOCK_DURATIONS[1];
    await h.store.configure(PROFILE_ID, duration, VAULT_KEY);
    h.store.markCleanQuit();
    h.advance(1_000);
    assert.ok(await h.store.consume(PROFILE_ID));

    await h.store.arm(PROFILE_ID, VAULT_KEY);
    h.advance(5_000);
    h.store.markCleanQuit();
    h.advance(duration - 1);
    assert.ok(await h.store.consume(PROFILE_ID));
});

test('expired and backwards-clock windows fail closed', async (t) => {
    const h = makeStore(t);
    const duration = TIMED_UNLOCK_DURATIONS[0];
    await h.store.configure(PROFILE_ID, duration, VAULT_KEY);
    h.store.markCleanQuit();
    h.advance(duration + 1);
    assert.equal(await h.store.consume(PROFILE_ID), null);

    await h.store.arm(PROFILE_ID, VAULT_KEY);
    h.store.markCleanQuit();
    h.setNow(999_999);
    assert.equal(await h.store.consume(PROFILE_ID), null);
});

test('lock revokes the credential without disabling the selected duration', async (t) => {
    const h = makeStore(t);
    const duration = TIMED_UNLOCK_DURATIONS[2];
    await h.store.configure(PROFILE_ID, duration, VAULT_KEY);
    assert.equal(h.store.revoke(PROFILE_ID), true);
    assert.equal(h.store.markCleanQuit(), false);
    assert.equal((await h.store.status(PROFILE_ID)).durationMs, duration);

    await h.store.arm(PROFILE_ID, VAULT_KEY);
    h.store.markCleanQuit();
    assert.ok(await h.store.consume(PROFILE_ID));
});

test('disabling removes the preference and Linux basic_text is rejected', async (t) => {
    const h = makeStore(t);
    await h.store.configure(PROFILE_ID, TIMED_UNLOCK_DURATIONS[0], VAULT_KEY);
    h.store.revoke(PROFILE_ID, { disable: true });
    assert.equal((await h.store.status(PROFILE_ID)).durationMs, 0);

    const linux = makeStore(t, {
        platform: 'linux',
        safeStorage: new FakeSafeStorage({ backend: 'basic_text' })
    });
    const status = await linux.store.status(PROFILE_ID);
    assert.equal(status.available, false);
    assert.match(status.reason, /secure Linux keyring/i);
    await assert.rejects(
        linux.store.configure(PROFILE_ID, TIMED_UNLOCK_DURATIONS[0], VAULT_KEY),
        /secure Linux keyring/i
    );
});

test('unsupported durations and malformed vault keys are rejected', async (t) => {
    const h = makeStore(t);
    await assert.rejects(h.store.configure(PROFILE_ID, 25 * 60 * 1000, VAULT_KEY), /supported/);
    await assert.rejects(
        h.store.configure(PROFILE_ID, TIMED_UNLOCK_DURATIONS[0], 'short'),
        /vault key/i
    );
});

test('the sandboxed preload exposes only the bounded timed-unlock verbs', async () => {
    const preload = fs.readFileSync(path.join(process.cwd(), 'electron', 'preload.cjs'), 'utf8');
    const calls = [];
    let exposed = null;
    const context = {
        require(specifier) {
            assert.equal(specifier, 'electron');
            return {
                contextBridge: {
                    exposeInMainWorld(name, value) {
                        assert.equal(name, 'gridDesktop');
                        exposed = value;
                    }
                },
                ipcRenderer: {
                    on() {},
                    removeListener() {},
                    async invoke(channel, payload) {
                        calls.push({ channel, payload });
                        return payload;
                    }
                },
                webUtils: { getPathForFile() { return ''; } }
            };
        },
        process: { platform: 'win32' },
        window: { addEventListener() {} },
        document: { addEventListener() {} },
        WeakMap,
        Map,
        Set,
        Object,
        Array,
        JSON,
        Number,
        String,
        Promise,
        Error,
        setTimeout,
        clearTimeout
    };
    vm.runInNewContext(preload, context, { filename: 'electron/preload.cjs' });

    const bridge = exposed.timedProfileUnlock;
    assert.deepEqual(Object.keys(bridge), [
        'status', 'configure', 'arm', 'consume', 'consumeSession', 'authorizeSwitch',
        'revoke', 'revokeSession', 'disable'
    ]);
    await bridge.status(PROFILE_ID);
    await bridge.configure(PROFILE_ID, TIMED_UNLOCK_DURATIONS[0], VAULT_KEY);
    await bridge.arm(PROFILE_ID, VAULT_KEY);
    await bridge.consume(PROFILE_ID);
    await bridge.consumeSession(PROFILE_ID);
    await bridge.authorizeSwitch(PROFILE_ID);
    await bridge.revoke(PROFILE_ID);
    await bridge.revokeSession();
    await bridge.disable(PROFILE_ID);
    assert.deepEqual(calls.map(({ channel, payload }) => [channel, payload.action]), [
        ['grid:timed-profile-unlock', 'status'],
        ['grid:timed-profile-unlock', 'configure'],
        ['grid:timed-profile-unlock', 'arm'],
        ['grid:timed-profile-unlock', 'consume'],
        ['grid:timed-profile-unlock', 'consume-session'],
        ['grid:timed-profile-unlock', 'authorize-switch'],
        ['grid:timed-profile-unlock', 'revoke'],
        ['grid:timed-profile-unlock', 'revoke-session'],
        ['grid:timed-profile-unlock', 'disable']
    ]);
});

test('Electron commits the reopen window only in the terminal quit phase', () => {
    const main = fs.readFileSync(path.join(process.cwd(), 'electron', 'main.js'), 'utf8');
    const marker = 'timedProfileUnlock.markCleanQuit();';
    const markerIndex = main.indexOf(marker);
    assert.notEqual(markerIndex, -1);
    assert.notEqual(main.lastIndexOf("app.on('quit'", markerIndex), -1);
    assert.equal(main.lastIndexOf("app.on('before-quit'", markerIndex), -1);
    assert.equal(main.lastIndexOf("app.on('will-quit'", markerIndex), -1);
});
