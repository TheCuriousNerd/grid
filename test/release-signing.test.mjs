// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createHash, generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { checkOfficialPins, checkSigningPins } from '../scripts/check-signing-pins.mjs';
import { readSigningKeys } from '../scripts/signing-keys.mjs';
import { signBoth } from '../shared/dual-signature.js';
import { checksumDocument, verifyManifest, sha256, verifyAsset } from '../electron/release-manifest.js';
import { createReleaseVerifier, platformFiles } from '../electron/release-verification.js';
import { createReleaseUpdater } from '../electron/release-updater.js';
import { signVerifiedDocument } from '../scripts/sign-release.mjs';
import { releaseKeys } from '../electron/release-keys.js';

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const ml = generateKeyPairSync('ml-dsa-65');
const keys = { test: { ed25519: publicKey, mlDsa65: ml.publicKey } };
const secret = { ed25519: privateKey, mlDsa65: ml.privateKey };
const feed = { provider: 'github', owner: 'example', repo: 'grid' };
const commit = 'a'.repeat(40);
const payload = Buffer.from('sample installer');
const hash = createHash('sha512').update(payload).digest('base64');

function fixture(t, version = '0.0.43', platform = 'win32', arch = 'x64', dir, source = commit) {
    const userData = dir || fs.mkdtempSync(path.join(os.tmpdir(), 'grid-signing-'));
    if (!dir) t.after(() => fs.rmSync(userData, { recursive: true, force: true }));
    const [channel, names] = platformFiles(version, platform, arch);
    const file = path.join(userData, names[0]);
    fs.writeFileSync(file, payload);
    const info = { version, path: names[0], sha512: hash,
        files: names.map(url => ({ url, size: payload.length, sha512: hash })) };
    const contents = new Map([[channel, Buffer.from(JSON.stringify(info))]]);
    const bytes = checksumDocument(version, source, 'test', name => sha256(contents.get(name) || payload));
    const { signature } = signVerifiedDocument(bytes, version, secret, keys);
    contents.set('SHA256SUMS', bytes);
    contents.set('SHA256SUMS.sig', signature.ed25519);
    contents.set('SHA256SUMS.ml-dsa-65.sig', signature.mlDsa65);
    const options = { currentVersion: '0.0.42', platform, arch, userData, keys,
        request: async url => new Response(contents.get(path.basename(url)) || null) };
    const verify = createReleaseVerifier(options);
    const calls = [];
    const autoUpdater = Object.assign(new EventEmitter(), {
        checkForUpdates: async () => {
            autoUpdater.emit('checking-for-update');
            autoUpdater.emit('update-available', info);
            return { isUpdateAvailable: true, updateInfo: info };
        },
        downloadUpdate: async () => {
            calls.push('download');
            autoUpdater.downloadedUpdateHelper = { file };
            autoUpdater.emit('update-downloaded', { downloadedFile: file });
            return [file];
        },
        quitAndInstall: () => calls.push('install')
    });
    const updater = createReleaseUpdater({ autoUpdater, support: { supported:true }, logger: null,
        verifyRelease: verify, getFeedConfig: () => feed });
    return { updater, autoUpdater, calls, contents, file, info, verify, options, bytes, signature, channel, userData };
}

for (const [platform, arch] of [['win32','ia32'],['win32','x64'],['darwin','x64'],['darwin','arm64'],['linux','x64'],['linux','arm64']]) {
    test('authenticates ' + platform + '/' + arch + ' before download and install', async t => {
        const { updater, calls } = fixture(t, undefined, platform, arch);
        const checked = await updater.check();
        assert.equal(checked.source, commit);
        assert.equal(checked.signer,'test');
        assert.equal(checked.verified,false);
        assert.deepEqual(calls, []);
        assert.equal((await updater.download()).verified,true);
        await updater.install();
        assert.deepEqual(calls,['download','install']);
    });
}

test('signed list binds tag, all names, hashes, commit and signing role', async t => {
    const { bytes, signature, file } = fixture(t);
    const check = (b, sig) => verifyManifest(b, sig, '0.0.43', keys);
    const manifest = check(bytes, signature);
    assert.equal(manifest.hashes.size, 17);
    await verifyAsset(manifest, file);
    await assert.rejects(verifyAsset(manifest, file, 'grid.html'));
    assert.throws(() => verifyManifest(bytes, signature, '0.0.44', keys));
    assert.throws(() => verifyManifest(bytes, signature, '0.0.43', releaseKeys));
    assert.throws(() => signVerifiedDocument(bytes, '0.0.43', secret));
    for (const text of [bytes.toString().replace(commit, 'b'.repeat(40)), bytes.toString() + 'extra\n',
        bytes.toString().replace('grid.html','../secret'), bytes.toString().replace('grid.html','latest.yml')]) {
        const changed = Buffer.from(text);
        assert.throws(() => check(changed, signature));
        if (!text.includes('b'.repeat(40))) assert.throws(() => check(changed, signBoth(changed, secret)));
    }
});

for (const [reason, tamper] of Object.entries({
    'missing signature': x => x.contents.delete('SHA256SUMS.sig'),
    'oversize': x => x.contents.set('SHA256SUMS', Buffer.alloc(8193)),
    'forged signature': x => x.signature.ed25519[1] ^= 1,
    'forged ML signature': x => x.signature.mlDsa65[0] ^= 1,
    'missing ML signature': x => x.contents.delete('SHA256SUMS.ml-dsa-65.sig'),
    'oversize ML signature': x => x.contents.set('SHA256SUMS.ml-dsa-65.sig', Buffer.alloc(3310)),
    'truncated ML signature': x => x.contents.set('SHA256SUMS.ml-dsa-65.sig', x.signature.mlDsa65.subarray(1)),
    'changed YAML': x => x.contents.set(x.channel, Buffer.from('version: 9.9.9')),
    'injected installer': x => x.info.files[0].url = 'https://example.org/a.exe',
    'changed tag': x => x.info.tag = 'v0.0.99',
    'web installer': x => x.info.packages = {}
})) test('rejects ' + reason + ' before download, even after forged events', async t => {
    const x = fixture(t);
    tamper(x);
    assert.equal((await x.updater.check()).phase, 'error');
    x.autoUpdater.emit('update-available', x.info);
    x.autoUpdater.emit('update-downloaded', { downloadedFile:x.file });
    await x.updater.download();
    await x.updater.install();
    assert.deepEqual(x.calls, []);
    assert.equal(x.autoUpdater.autoInstallOnAppQuit, false);
});

test('rejects rollback across launches, same-version substitutions and non-upgrades', async t => {
    const first = fixture(t,'0.0.45');
    await first.verify(first.info, feed);
    for (const version of ['0.0.44','0.0.42','0.0.41','0.0.45']) {
        const other = fixture(t,version,'win32','x64',first.userData,'b'.repeat(40));
        await assert.rejects(other.verify(other.info, feed), /rollback|newer/);
    }
    await first.verify(first.info, feed);
});

for (const stage of ['download', 'install']) test('rejects tampered cache at ' + stage, async t => {
    const { updater, calls, file } = fixture(t);
    await updater.check();
    if (stage === 'install') await updater.download();
    fs.writeFileSync(file,'changed');
    if (stage === 'download') await updater.download();
    assert.equal((await updater.install()).phase,'error');
    assert.deepEqual(calls,['download']);
});

test('rejects cross-host redirects and never forwards private feed tokens', async t => {
    const x = fixture(t);
    const assets = [...x.contents.keys()].map((name,id) => ({ name, id:id+1 }));
    let host = 'release-assets.githubusercontent.com';
    const verify = createReleaseVerifier({ ...x.options, request: async (url, {headers}) => {
        if (url.startsWith('https://api.github.com/')) {
            assert.equal(headers.Authorization,'Bearer fixture');
            if (url.includes('/tags/')) return Response.json({tag_name:'v0.0.43', assets});
            return Response.redirect('https://' + host + '/' + path.basename(url));
        }
        assert.deepEqual(headers,{});
        return new Response(x.contents.get(assets[Number(path.basename(url))-1].name));
    }});
    await verify(x.info, feed, 'fixture');
    host = 'bad.example';
    await assert.rejects(verify(x.info,feed,'fixture'),/unexpected release host/);
});

// Exercise the real dependency's cache, file naming, events and return value.
// No network or native installer runs in this fixture.
for (const [platform, type] of [['win32','NsisUpdater'], ['linux','AppImageUpdater']]) {
    test(type + ' verifies real electron-updater output and rejects a modified cache', async t => {
        const { default: lib } = await import('electron-updater');
        const x = fixture(t, undefined, platform);
        const appUpdateConfigPath = path.join(x.userData, 'app-update.yml');
        fs.writeFileSync(appUpdateConfigPath, 'updaterCacheDirName: test-cache\n');
        const app = {
            version: '0.0.42', name: 'test', isPackaged: true, appUpdateConfigPath,
            baseCachePath: x.userData, userDataPath: x.userData, whenReady: async () => {},
            onQuit: () => assert.fail('registered an install-on-quit hook')
        };
        if (platform === 'linux') {
            const original = process.env.APPIMAGE;
            process.env.APPIMAGE = path.join(x.userData, 'test.AppImage');
            t.after(() => { if (original == null) delete process.env.APPIMAGE; else process.env.APPIMAGE = original; });
        }
        const real = new lib[type](null, app);
        real.logger = null;
        real.disableDifferentialDownload = true;
        real.httpExecutor = { download: async (_, dest) => fs.writeFileSync(dest, payload) };
        real.getUpdateInfoAndProvider = async () => ({ info: x.info,
            provider: { resolveFiles: info => info.files.map(f => ({info:f,url:new URL('https://example.org/' + f.url)})) }
        });
        let installed = false;
        real.quitAndInstall = () => { installed = true; };
        const updater = createReleaseUpdater({ autoUpdater: real, support:{supported:true}, logger:null,
            getFeedConfig: () => feed, verifyRelease:x.verify });
        const available = await updater.check();
        assert.equal(available.phase,'available',available.error);
        const ready = await updater.download();
        assert.equal(ready.phase,'downloaded',ready.error);
        assert.equal(ready.verified,true);
        fs.writeFileSync(real.downloadedUpdateHelper.file,'replaced');
        assert.equal((await updater.install()).phase,'error');
        assert.equal(installed,false);
    });
}

test('official pins match the reviewed fingerprints and verification guide', () => {
    const fingerprints = checkOfficialPins();
    assert.deepEqual(fingerprints, [
        'cd659df7deaf269f989002b1cfb6d4df12b26c6236ab72425016eb55e25f9960',
        '4e83ab6fac2253212c3b18f42f822797cef6534eb765a2f9f833e1b511527165',
        '45a43c44b2323a7a4554dd9887cbc7e23bc8b0cf9fc9420f2ea2a568a42ae471',
        '29288e5dee1ecfea677743adf7af731d6483068306f3592b41207c2806e5262b'
    ]);
    const guide = fs.readFileSync(new URL('../docs/RELEASE_SIGNATURES.md', import.meta.url), 'utf8');
    for (const fingerprint of fingerprints) assert.ok(guide.includes(fingerprint));
});

test('file signer checks both private keys against the requested role before signing', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grid-role-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const pins = {};
    const paths = Object.entries(secret).map(([field, key]) => {
        const file = path.join(dir, field + '.pem');
        fs.writeFileSync(file, key.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
        pins[field] = keys.test[field].export({ type: 'spki', format: 'pem' });
        return file;
    });
    assert.doesNotThrow(() => readSigningKeys(...paths, pins));
    for (const field of Object.keys(pins)) {
        const other = generateKeyPairSync(secret[field].asymmetricKeyType);
        const pem = other.publicKey.export({ type: 'spki', format: 'pem' });
        assert.throws(() => readSigningKeys(...paths, { ...pins, [field]: pem }), /does not match/);
    }
});

test('pins require separate public keys for each algorithm and role', () => {
    const pem = key => key.export({ type: 'spki', format: 'pem' });
    const release = { ed25519: pem(publicKey), mlDsa65: pem(ml.publicKey) };
    const core = {
        ed25519: pem(generateKeyPairSync('ed25519').publicKey),
        mlDsa65: pem(generateKeyPairSync('ml-dsa-65').publicKey)
    };
    assert.equal(checkSigningPins(release, core).length, 4);
    for (const mlDsa65 of [null, core.ed25519, release.mlDsa65]) {
        assert.throws(() => checkSigningPins(release, { ...core, mlDsa65 }));
    }
});

test('signer refuses mismatched ML keys and other parameter sets', t => {
    const { bytes } = fixture(t);
    for (const algorithm of ['ml-dsa-65', 'ml-dsa-44', 'ed25519']) {
        const wrong = { ...secret, mlDsa65: generateKeyPairSync(algorithm).privateKey };
        assert.throws(() => signVerifiedDocument(bytes, '0.0.43', wrong, keys));
    }
});
