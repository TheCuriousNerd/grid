// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { IDBFactory } from 'fake-indexeddb';
import { ED25519, ML_DSA_65, verifyRegistry } from '../src/modules/core/ui/RegistryTrust.js';
import { registrySnapshot } from '../src/modules/core/ui/RegistryCache.js';
import { loadModuleCatalog, cachedOfficialCatalog } from '../src/modules/core/ui/ModuleCatalog.js';
import { ModuleHubView } from '../src/modules/core/ui/ModuleHubView.js';

const official = 'https://github.com/TheCuriousNerd/grid-module-registry';
const commit = 'a5b297b4339f53b37e475ce7007e94b11a7b98a7';
const bytes = text => new TextEncoder().encode(text);

// Public revision 1 from TheCuriousNerd/grid-module-registry at the commit above.
const signature = {
    "format": "grid-module-registry-signature-v1",
    "keyId": "grid-zero-registry-2026-01",
    "revision": 1,
    "ed25519": "MFHCNuDY+gUOfIdoJXrN+4KKqvkDupD64gDuAhopcwPYM0qEqMgP2XbtipNXCxbTUQAzNpxedMQCsE2uY2q9Cw==",
    "ml-dsa-65":
        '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',
};
function fixture() {
    return {
        'index.json': bytes("{\n  \"format\": \"grid-module-registry\",\n  \"version\": 1,\n  \"modules\": []\n}\n"),
        'history.json': bytes("{\n  \"format\": \"grid-module-history\",\n  \"version\": 1,\n  \"releases\": []\n}\n"),
        'publishers.json': bytes("{}\n"),
        'registry.sig.json': bytes(JSON.stringify(signature))
    };
}

function mock(t, files = fixture()) {
    const calls = [];
    globalThis.indexedDB = new IDBFactory();
    t.after(() => { delete globalThis.indexedDB; });
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        calls.push(url);
        assert.equal(options.credentials, 'omit');
        assert.equal(options.redirect, 'error');
        if (url.includes('/commits/')) {
            // A normal request would carry a patch too large for the old loader.
            return new Response(options.headers?.Accept === 'application/vnd.github.sha'
                ? commit : JSON.stringify({ sha: commit, patch: 'x'.repeat(300000) }));
        }
        assert.ok(url.startsWith('https://raw.githubusercontent.com/TheCuriousNerd/grid-module-registry/' + commit + '/'));
        const file = files[url.split('/').pop()];
        return file ? new Response(file) : new Response('', { status: 404 });
    });
    return calls;
}

test('bundled SPKI pins match the two independent registry fingerprints', () => {
    for (const [key, prefix, fingerprint] of [
        [ED25519, '302a300506032b6570032100', '7b2dbd639c9a03ac5489c0c86440343880fa42213d671a2d1276caacfac7ecc8'],
        [ML_DSA_65, '308207b2300b0609608648016503040312038207a100', '033c56d8b0712535d51609bab5751efa225a8d3ddcfbc87e8814889382b36374']
    ]) {
        const der = Buffer.concat([Buffer.from(prefix, 'hex'), Buffer.from(key, 'base64')]);
        assert.equal(createHash('sha256').update(der).digest('hex'), fingerprint);
    }
});

test('revision 1 requires both signatures, the exact three byte sequences and the expected key ID', () => {
    assert.equal(verifyRegistry(fixture()).revision, 1);
    for (const name of ['index.json', 'history.json', 'publishers.json']) {
        const files = fixture();
        files[name] = Uint8Array.from([...files[name], 32]);
        assert.throws(() => verifyRegistry(files), /signature/);
    }
    for (const changes of [{ revision: 2 }, { revision: 0 }, { keyId: 'release' }, { extra: 1 },
        ...['ed25519', 'ml-dsa-65'].flatMap(key => [
            { [key]: undefined }, { [key]: signature[key] + ' ' },
            { [key]: (signature[key][0] === 'A' ? 'B' : 'A') + signature[key].slice(1) }
        ])]) {
        assert.throws(() => verifyRegistry({ ...fixture(),
            'registry.sig.json': bytes(JSON.stringify({ ...signature, ...changes })) }), /signature/);
    }
});

test('official aliases all verify at one pinned SHA and reject missing signatures', async t => {
    const files = fixture();
    const calls = mock(t, files);
    for (const url of [official, official.toLowerCase() + '.git/', official + '/blob/main/index.json',
        'https://raw.githubusercontent.com/TheCuriousNerd/grid-module-registry/main/index.json']) {
        assert.deepEqual(await loadModuleCatalog(url), []);
        assert.equal(calls.length, 5);
        calls.length = 0;
    }
    delete files['registry.sig.json'];
    await assert.rejects(loadModuleCatalog(official), /404/);
    assert.equal((await cachedOfficialCatalog(official)).revision, 1);
});

test('malformed or oversized GitHub responses fail before any raw data request', async t => {
    for (const sha of ['x'.repeat(40), commit + '/bad', ' '.repeat(65), JSON.stringify({ sha: commit })]) {
        const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(sha));
        await assert.rejects(loadModuleCatalog(official), /size limit|commit SHA/);
        assert.equal(fetch.mock.callCount(), 1);
        fetch.mock.restore();
    }
});

test('concurrent writers cannot replace newer or conflicting snapshots', async t => {
    mock(t);
    const newer = { revision: 2, digest: 'second' };
    const stale = { revision: 1, digest: 'first' };
    await Promise.allSettled([registrySnapshot(newer), registrySnapshot(stale)]);
    assert.deepEqual(await registrySnapshot(), newer);
    await assert.rejects(registrySnapshot(stale), /older/);
    await assert.rejects(registrySnapshot({ ...newer, digest: 'other' }), /conflicts/);
    await assert.rejects(loadModuleCatalog(official), /older/);
    assert.deepEqual(await registrySnapshot(), newer);
});

test('failed refresh retains only a reverified cache and prevents cached installs and updates', async t => {
    const files = fixture();
    mock(t, files);
    const hub = new ModuleHubView({ modules: { get: () => null } }, () => assert.fail('unexpected review'));
    t.after(() => hub.destroy());
    await hub.load(official);
    assert.match(hub.catalogs.get(official).status, /Verified · revision 1/);
    files['history.json'][0] ^= 1;
    await hub.load(official);
    const cached = hub.catalogs.get(official);
    assert.equal(cached.cached, true);
    assert.match(cached.status, /cached/);
    cached.modules.push({ id: 'ext.cached', origin: official });
    assert.ok(hub.rows().some(row => row.id === 'ext.cached'));
    assert.ok(!hub.rows(false).some(row => row.id === 'ext.cached'));
    const corrupted = await registrySnapshot();
    corrupted.files['index.json'][0] ^= 1;
    await registrySnapshot(corrupted);
    await hub.load(official);
    assert.equal(hub.catalogs.get(official).cached, false);
    assert.deepEqual(hub.catalogs.get(official).modules, []);
});
