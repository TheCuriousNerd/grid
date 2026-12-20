// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';

import { StorageManager } from '../src/modules/core/storage/StorageManager.js';

const OWN_KEY = `04825e6f95432e2884fc0b1ec2ccd88e${'5cc9f352ca727c56'.repeat(6)}`;
const OTHER_KEY = `046abb73492eca2bc700ea01e00e0a1e${'7312ddb150b995a2'.repeat(6)}`;
const OWN_SCOPE = '04825e6f95432e28';
const OTHER_SCOPE = '046abb73492eca2b';
const PROFILE_ID = 'b0270de20d60461198fe58f1efa7dfb6';
const PREFIX = `profile_${PROFILE_ID}_`;

// Stands in for the storage backend so the migration can be driven without a
// server: the keys of `files` are the physical filenames on disk.
function stubTransport(manager, files) {
    const deleted = [];
    manager._listPhysicalFiles = async () => Object.keys(files);
    manager._readPhysicalFile = async (name) => (name in files ? files[name] : null);
    manager._savePhysicalFile = async (name, data) => {
        files[name] = data;
        return { ok: true };
    };
    manager._deletePhysicalFile = async (name) => {
        delete files[name];
        deleted.push(name);
        return { ok: true };
    };
    return deleted;
}

function makeManager(files) {
    const manager = new StorageManager('grid', {
        profileId: PROFILE_ID,
        profile: { publicKey: OWN_KEY },
        legacyFiles: true
    }, { completeLegacyFileMigration: async () => true });
    const deleted = stubTransport(manager, files);
    return { manager, deleted };
}

test('legacy migration claims this identity\'s documents', async (t) => {
    const originalWindow = globalThis.window;
    t.after(() => {
        if (originalWindow === undefined) delete globalThis.window;
        else globalThis.window = originalWindow;
    });
    globalThis.window = { location: { search: '' }, gridProfileSession: null };

    const files = {
        'space_state.json': { layers: {} },
        'user_settings.json': { discoverable: true },
        [`inventory_${OWN_SCOPE}.json`]: { items: ['mine'] },
        [`world_saves_${OWN_SCOPE}.json`]: { saves: ['mine'] },
        [`object_templates_${OWN_SCOPE}.json`]: { templates: ['mine'] }
    };
    const { manager, deleted } = makeManager(files);

    assert.equal(await manager.completeLegacyFileMigration(), true);

    // Every document moved under this profile's prefix and the original is gone.
    for (const name of ['space_state.json', 'user_settings.json',
        `inventory_${OWN_SCOPE}.json`, `world_saves_${OWN_SCOPE}.json`,
        `object_templates_${OWN_SCOPE}.json`]) {
        assert.ok(`${PREFIX}${name}` in files, `${name} was not claimed`);
        assert.ok(!(name in files), `${name} was left behind`);
        assert.ok(deleted.includes(name));
    }
    assert.equal(manager.legacyFiles, false);
});

test('legacy migration leaves another identity\'s stash at the data root', async (t) => {
    const originalWindow = globalThis.window;
    t.after(() => {
        if (originalWindow === undefined) delete globalThis.window;
        else globalThis.window = originalWindow;
    });
    globalThis.window = { location: { search: '' }, gridProfileSession: null };

    const files = {
        'space_state.json': { layers: {} },
        [`inventory_${OWN_SCOPE}.json`]: { items: ['mine'] },
        [`inventory_${OTHER_SCOPE}.json`]: { items: ['theirs'] },
        [`world_saves_${OTHER_SCOPE}.json`]: { saves: ['theirs'] },
        [`object_templates_${OTHER_SCOPE}.json`]: { templates: ['theirs'] }
    };
    const { manager, deleted } = makeManager(files);

    assert.equal(await manager.completeLegacyFileMigration(), true);

    // The other identity's documents stay readable where their own profile
    // migration will find them: not copied under this prefix, not deleted.
    for (const name of [`inventory_${OTHER_SCOPE}.json`,
        `world_saves_${OTHER_SCOPE}.json`, `object_templates_${OTHER_SCOPE}.json`]) {
        assert.ok(name in files, `${name} was removed from the data root`);
        assert.ok(!(`${PREFIX}${name}` in files), `${name} was claimed by the wrong profile`);
        assert.ok(!deleted.includes(name));
    }

    // This profile's own documents still migrate normally.
    assert.deepEqual(files[`${PREFIX}inventory_${OWN_SCOPE}.json`], { items: ['mine'] });
    assert.ok(`${PREFIX}space_state.json` in files);
    assert.equal(manager.legacyFiles, false);
});

test('an unresolvable identity never claims a per-identity document', async (t) => {
    const originalWindow = globalThis.window;
    t.after(() => {
        if (originalWindow === undefined) delete globalThis.window;
        else globalThis.window = originalWindow;
    });
    globalThis.window = { location: { search: '' }, gridProfileSession: null };

    const files = {
        'user_settings.json': { discoverable: true },
        [`inventory_${OWN_SCOPE}.json`]: { items: ['mine'] },
        'inventory_default.json': { items: ['unowned'] }
    };
    const manager = new StorageManager('grid', {
        profileId: PROFILE_ID,
        profile: {},
        legacyFiles: true
    }, { completeLegacyFileMigration: async () => true });
    stubTransport(manager, files);

    assert.equal(await manager.completeLegacyFileMigration(), true);

    // Without a public key there is no way to tell which stash belongs here, so
    // both stay put rather than being absorbed on a guess.
    assert.ok(`inventory_${OWN_SCOPE}.json` in files);
    assert.ok('inventory_default.json' in files);
    // Documents that are not identity-scoped still migrate.
    assert.ok(`${PREFIX}user_settings.json` in files);
});
