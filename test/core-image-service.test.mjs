// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
    CORE_IMAGE_API_VERSION,
    CORE_IMAGE_DATA_SCHEMA,
    CORE_IMAGE_FORMAT,
    CORE_IMAGE_FORMAT_VERSION,
    CORE_IMAGE_MODULE_IDS,
    defaultCoreImageShellRange
} from '../shared/core-image-contract.js';
import {
    computeCoreImageId,
    createCoreImageService,
    signCoreImageManifest
} from '../server/core-images.js';

function artifact({
    version = '0.0.7',
    commit = 'abcdef1234567890',
    entry = 'export const coreImage = {};',
    requiresShell = '>=0.0.6 <0.1.0',
    signer = null,
    extraFiles = {}
} = {}) {
    const payloads = {
        'entry.js': Buffer.from(entry),
        ...Object.fromEntries(Object.entries(extraFiles).map(([relative, value]) => [
            relative,
            Buffer.from(value)
        ]))
    };
    const files = Object.fromEntries(Object.entries(payloads).map(([relative, bytes]) => [
        relative,
        {
            sha256: `sha256-${crypto.createHash('sha256').update(bytes).digest('hex')}`,
            size: bytes.length
        }
    ]));
    const manifest = {
        format: CORE_IMAGE_FORMAT,
        formatVersion: CORE_IMAGE_FORMAT_VERSION,
        version,
        commit,
        channel: 'test',
        createdAt: '2026-08-27T12:00:00.000Z',
        requiresShell,
        coreApi: CORE_IMAGE_API_VERSION,
        dataSchema: CORE_IMAGE_DATA_SCHEMA,
        entry: 'entry.js',
        modules: [...CORE_IMAGE_MODULE_IDS],
        files
    };
    manifest.imageId = computeCoreImageId(manifest);
    if (signer) {
        manifest.signature = signCoreImageManifest(manifest, signer.privateKey, signer.keyId);
    }
    return {
        format: CORE_IMAGE_FORMAT,
        formatVersion: CORE_IMAGE_FORMAT_VERSION,
        manifest,
        files: Object.fromEntries(Object.entries(payloads).map(([relative, bytes]) => [
            relative,
            bytes.toString('base64')
        ]))
    };
}

async function tempData(t) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-core-images-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    return directory;
}

const quietLogger = { log() {}, warn() {}, error() {} };

test('unsigned images require explicit Developer Mode', async (t) => {
    const dataDir = await tempData(t);
    const service = createCoreImageService({ dataDir, shellVersion: '0.0.6', logger: quietLogger });
    const image = artifact();

    assert.throws(() => service.installArtifact(image), /Developer Mode/i);
    assert.deepEqual(service.setDeveloperMode(true), {
        developerMode: true,
        deactivated: false,
        reloadRequired: false
    });
    const installed = service.installArtifact(image);
    assert.equal(installed.installed, true);
    assert.equal(installed.image.imageId, image.manifest.imageId);
});

test('multi-megabyte bundle files validate without a regex stack overflow', async (t) => {
    const dataDir = await tempData(t);
    const service = createCoreImageService({ dataDir, shellVersion: '0.0.6', logger: quietLogger });
    service.setDeveloperMode(true);
    const image = artifact({ entry: `/* large chunk */\n${'x'.repeat(8 * 1024 * 1024)}` });

    assert.equal(service.installArtifact(image).installed, true);
});

test('a pending image becomes active only after a complete boot confirms it', async (t) => {
    const dataDir = await tempData(t);
    const service = createCoreImageService({ dataDir, shellVersion: '0.0.6', logger: quietLogger });
    service.setDeveloperMode(true);
    const image = artifact();
    service.installArtifact(image);

    const activation = service.activate(image.manifest.imageId);
    assert.equal(activation.reloadRequired, true);
    assert.equal(service.getStatus().activeImageId, null);
    assert.equal(service.getStatus().pendingImageId, image.manifest.imageId);

    const boot = service.bootSelection();
    assert.equal(boot.source, 'overlay');
    assert.equal(boot.image.pending, true);
    assert.ok(boot.bootToken);

    const confirmed = service.confirmBoot({
        imageId: image.manifest.imageId,
        bootToken: boot.bootToken
    });
    assert.equal(confirmed.confirmed, true);
    const status = service.getStatus();
    assert.equal(status.pendingImageId, null);
    assert.equal(status.activeImageId, image.manifest.imageId);
    assert.equal(status.lastKnownGoodImageId, image.manifest.imageId);
});

test('failed candidates roll back to the previously confirmed image', async (t) => {
    const dataDir = await tempData(t);
    const service = createCoreImageService({ dataDir, shellVersion: '0.0.6', logger: quietLogger });
    service.setDeveloperMode(true);
    const stable = artifact({ version: '0.0.7', commit: 'stable', entry: 'export const stable = true;' });
    const candidate = artifact({ version: '0.0.8', commit: 'candidate', entry: 'throw new Error("bad");' });
    service.installArtifact(stable);
    service.installArtifact(candidate);
    service.activate(stable.manifest.imageId);
    const stableBoot = service.bootSelection();
    service.confirmBoot({ imageId: stable.manifest.imageId, bootToken: stableBoot.bootToken });

    service.activate(candidate.manifest.imageId);
    const candidateBoot = service.bootSelection();
    const recovery = service.reportBootFailure({
        imageId: candidate.manifest.imageId,
        bootToken: candidateBoot.bootToken,
        reason: 'candidate initialization failed'
    });

    assert.equal(recovery.rolledBack, true);
    assert.equal(recovery.fallback.image.imageId, stable.manifest.imageId);
    assert.equal(service.bootSelection().image.imageId, stable.manifest.imageId);
    assert.equal(service.getStatus().failures[candidate.manifest.imageId].count, 1);
});

test('an unconfirmed candidate is rolled back after a host-process restart', async (t) => {
    const dataDir = await tempData(t);
    const first = createCoreImageService({
        dataDir, shellVersion: '0.0.6', logger: quietLogger, sessionId: 'first-host'
    });
    first.setDeveloperMode(true);
    const image = artifact();
    first.installArtifact(image);
    first.activate(image.manifest.imageId);
    assert.ok(first.bootSelection().bootToken);

    const restarted = createCoreImageService({
        dataDir, shellVersion: '0.0.6', logger: quietLogger, sessionId: 'second-host'
    });
    assert.equal(restarted.bootSelection().source, 'bundled');
    assert.equal(restarted.getStatus().pendingImageId, null);
    assert.match(
        restarted.getStatus().failures[image.manifest.imageId].reason,
        /ended before core startup completed/i
    );
});

test('file tampering is detected before a candidate is served for boot', async (t) => {
    const dataDir = await tempData(t);
    const service = createCoreImageService({ dataDir, shellVersion: '0.0.6', logger: quietLogger });
    service.setDeveloperMode(true);
    const image = artifact();
    service.installArtifact(image);
    service.activate(image.manifest.imageId);
    await fs.writeFile(
        path.join(service.root, 'images', image.manifest.imageId, 'entry.js'),
        'tampered'
    );

    assert.equal(service.bootSelection().source, 'bundled');
    assert.match(service.getStatus().failures[image.manifest.imageId].reason, /changed|hash/i);
});

test('serving a boot-verified image hashes only the requested file', async (t) => {
    const dataDir = await tempData(t);
    const service = createCoreImageService({ dataDir, shellVersion: '0.0.6', logger: quietLogger });
    service.setDeveloperMode(true);
    const image = artifact({
        extraFiles: { 'chunks/lazy.js': 'export const lazy = true;' }
    });
    service.installArtifact(image);
    service.activate(image.manifest.imageId);

    assert.equal(service.resolveImageFile(image.manifest.imageId, 'entry.js'), null);
    assert.equal(service.bootSelection().source, 'overlay');

    await fs.writeFile(
        path.join(service.root, 'images', image.manifest.imageId, 'chunks', 'lazy.js'),
        'tampered lazy chunk'
    );

    assert.equal(
        service.resolveImageFile(image.manifest.imageId, 'entry.js')?.relative,
        'entry.js'
    );
    assert.equal(service.resolveImageFile(image.manifest.imageId, 'chunks/lazy.js'), null);
});

test('a corrupt pending image falls back to the confirmed active image without a pending token', async (t) => {
    const dataDir = await tempData(t);
    const service = createCoreImageService({ dataDir, shellVersion: '0.0.6', logger: quietLogger });
    service.setDeveloperMode(true);
    const stable = artifact({ version: '0.0.7', commit: 'stable', entry: 'export const stable = true;' });
    const candidate = artifact({ version: '0.0.8', commit: 'candidate', entry: 'export const candidate = true;' });
    service.installArtifact(stable);
    service.installArtifact(candidate);
    service.activate(stable.manifest.imageId);
    const stableBoot = service.bootSelection();
    service.confirmBoot({ imageId: stable.manifest.imageId, bootToken: stableBoot.bootToken });
    service.activate(candidate.manifest.imageId);
    await fs.writeFile(
        path.join(service.root, 'images', candidate.manifest.imageId, 'entry.js'),
        'tampered'
    );

    const recovered = service.bootSelection();
    assert.equal(recovered.source, 'overlay');
    assert.equal(recovered.image.imageId, stable.manifest.imageId);
    assert.equal(recovered.image.pending, false);
    assert.equal(recovered.image.active, true);
    assert.equal(recovered.bootToken, null);
});

function testKeys() {
    const ed = crypto.generateKeyPairSync('ed25519');
    const ml = crypto.generateKeyPairSync('ml-dsa-65');
    return {
        privateKey: { ed25519: ed.privateKey, mlDsa65: ml.privateKey },
        publicKey: { ed25519: ed.publicKey, mlDsa65: ml.publicKey }
    };
}

test('the bundled core key set rejects a different pair using its ID', async (t) => {
    const keyId = 'grid-zero-core-2026-01';
    const url = new URL('../server/core-image-trusted-keys.json', import.meta.url);
    const trusted = JSON.parse(await fs.readFile(url, 'utf8'));
    assert.match(trusted[keyId].ed25519, /^-----BEGIN PUBLIC KEY-----/);
    const key = crypto.createPublicKey(trusted[keyId].ed25519);
    assert.equal(key.asymmetricKeyType, 'ed25519');
    const spki = key.export({ type: 'spki', format: 'der' });
    assert.equal(crypto.createHash('sha256').update(spki).digest('hex'),
        '45a43c44b2323a7a4554dd9887cbc7e23bc8b0cf9fc9420f2ea2a568a42ae471');

    const service = createCoreImageService({
        dataDir: await tempData(t), shellVersion: '0.0.6', logger: quietLogger
    });
    const { privateKey } = testKeys();
    const forged = artifact({ signer: { keyId, privateKey } });
    assert.throws(() => service.installArtifact(forged), {
        code: 'invalid-signature'
    });
});

test('a trusted dual-signed image installs without Developer Mode', async (t) => {
    const dataDir = await tempData(t);
    const keys = testKeys();
    const signer = { keyId: 'release-2026', privateKey: keys.privateKey };
    const service = createCoreImageService({
        dataDir,
        shellVersion: '0.0.6',
        logger: quietLogger,
        trustedKeys: {
            [signer.keyId]: keys.publicKey
        }
    });
    const image = artifact({ signer });
    for (const field of ['ed25519', 'mlDsa65']) {
        const broken = structuredClone(image);
        broken.manifest.signature[field] = Buffer.alloc(field === 'ed25519' ? 64 : 3309).toString('base64');
        assert.throws(() => service.installArtifact(broken), { code: 'invalid-signature' });
        delete broken.manifest.signature[field];
        assert.throws(() => service.installArtifact(broken), { code: 'invalid-signature' });
    }
    service.setDeveloperMode(true);
    const legacy = structuredClone(image);
    legacy.manifest.signature = { algorithm: 'ed25519', keyId: signer.keyId, value: image.manifest.signature.ed25519 };
    assert.throws(() => service.installArtifact(legacy), { code: 'invalid-signature' });
    service.setDeveloperMode(false);

    assert.equal(service.installArtifact(image).image.signed, true);
    assert.equal(service.activate(image.manifest.imageId).activated, true);
});

test('default shell ranges keep Alpha, Beta and later minor lines separate', async (t) => {
    const keys = testKeys();
    const signer = { keyId: 'fixture', privateKey: keys.privateKey };
    for (const [version, laterPatch, earlier, nextMinor] of [
        ['0.0.41', '0.0.42', '0.0.40', '0.1.0'],
        ['0.1.0', '0.1.3', '0.0.41', '0.2.0'],
        ['1.12.5', '1.12.10', '1.12.4', '1.13.0']
    ]) {
        const requiresShell = defaultCoreImageShellRange(version);
        assert.equal(requiresShell, `>=${version} <${nextMinor}`);
        const image = artifact({ version, requiresShell, signer });
        for (const shellVersion of [version, laterPatch, earlier, nextMinor]) {
            const service = createCoreImageService({
                dataDir: await tempData(t), shellVersion, logger: quietLogger,
                trustedKeys: { fixture: keys.publicKey }
            });
            if (shellVersion === earlier || shellVersion === nextMinor) {
                assert.throws(() => service.installArtifact(image), { code: 'incompatible-shell' });
            } else {
                assert.equal(service.installArtifact(image).image.signed, true);
            }
        }
    }
    for (const bad of ['0.1', '0.1.0-beta', '0.x.0', '0.01.0', '0.9007199254740991.0']) {
        assert.throws(() => defaultCoreImageShellRange(bad), TypeError);
    }
});

test('signed core updates install on verified earlier shells without filling untested gaps', async (t) => {
    const { publicKey, privateKey } = testKeys();
    const version = '0.0.45';
    const requiresShell = defaultCoreImageShellRange(version, ['0.0.44', '0.0.41', '0.0.43']);
    assert.equal(requiresShell, '0.0.41 || >=0.0.43 <0.1.0');
    const image = artifact({ version, requiresShell, signer: { keyId: 'test', privateKey } });
    for (const shellVersion of ['0.0.40', '0.0.41', '0.0.42', '0.0.43', '0.0.44', version, '0.0.46', '0.1.0']) {
        const service = createCoreImageService({
            dataDir: await tempData(t), shellVersion, logger: quietLogger, trustedKeys: { test: publicKey }
        });
        if (['0.0.40', '0.0.42', '0.1.0'].includes(shellVersion)) {
            assert.throws(() => service.installArtifact(image), { code: 'incompatible-shell' });
            continue;
        }
        assert.equal(service.installArtifact(image).image.signed, true);
        service.activate(image.manifest.imageId);
        const boot = service.bootSelection();
        assert.equal(boot.image.version, version);
        service.confirmBoot({ imageId: boot.image.imageId, bootToken: boot.bootToken });
        assert.equal(service.bootSelection().image.imageId, image.manifest.imageId);
    }
});

test('verified patches stay within the build series and fit the manifest', () => {
    assert.equal(defaultCoreImageShellRange('0.0.42', ['0.0.41']), '>=0.0.41 <0.1.0');
    assert.equal(defaultCoreImageShellRange('0.1.2', ['0.1.0']), '0.1.0 || >=0.1.2 <0.2.0');
    for (const bad of [null, '0.0.41', ['*'], ['0.1.0'], ['0.0.42'], ['0.0.43'], [1]]) {
        assert.throws(() => defaultCoreImageShellRange('0.0.42', bad));
    }
    assert.throws(() => defaultCoreImageShellRange('0.1.0', ['0.0.42']), /same minor/);
    assert.throws(() => defaultCoreImageShellRange('0.0.99',
        Array.from({ length: 30 }, (_, i) => '0.0.' + i * 2)), /manifest limit/);
});

test('shell and data compatibility fail closed', async (t) => {
    const dataDir = await tempData(t);
    const service = createCoreImageService({ dataDir, shellVersion: '0.0.6', logger: quietLogger });
    service.setDeveloperMode(true);

    assert.throws(
        () => service.installArtifact(artifact({ requiresShell: '>=1.0.0' })),
        /requires shell/i
    );
    const incompatible = artifact();
    incompatible.manifest.dataSchema = 2;
    incompatible.manifest.imageId = computeCoreImageId(incompatible.manifest);
    assert.throws(() => service.installArtifact(incompatible), /rollback-safe/i);
});

test('turning off Developer Mode deactivates unsigned configured images', async (t) => {
    const dataDir = await tempData(t);
    const service = createCoreImageService({ dataDir, shellVersion: '0.0.6', logger: quietLogger });
    service.setDeveloperMode(true);
    const image = artifact();
    service.installArtifact(image);
    service.activate(image.manifest.imageId);
    const boot = service.bootSelection();
    service.confirmBoot({ imageId: image.manifest.imageId, bootToken: boot.bootToken });

    const disabled = service.setDeveloperMode(false);
    assert.equal(disabled.deactivated, true);
    assert.equal(disabled.reloadRequired, true);
    assert.equal(service.bootSelection().source, 'bundled');
});

test('deletion protects selected and served images and removes unused files', async (t) => {
    const dataDir = await tempData(t);
    const service = createCoreImageService({ dataDir, shellVersion: '0.0.6', logger: quietLogger });
    service.setDeveloperMode(true);
    const image = artifact();
    const id = image.manifest.imageId;
    service.installArtifact(image);
    assert.throws(() => service.remove('../outside'), /Invalid/);
    service.activate(id);
    assert.throws(() => service.remove(id), /pending/);
    const boot = service.bootSelection();
    service.confirmBoot({ imageId: id, bootToken: boot.bootToken });
    assert.throws(() => service.remove(id), /active/);
    service.useBundled();
    assert.throws(() => service.remove(id), /Restart/);
    const restarted = createCoreImageService({ dataDir, shellVersion: '0.0.6', logger: quietLogger });
    assert.equal(restarted.getStatus().installed[0].deletionReason, null);
    assert.equal(restarted.remove(id).deleted, true);
    assert.equal(restarted.getStatus().installed.length, 0);
    assert.equal(restarted.getStatus().lastKnownGoodImageId, null);
    assert.throws(() => restarted.remove(id), /not installed/);
    const again = createCoreImageService({ dataDir, shellVersion: '0.0.6', logger: quietLogger });
    assert.equal(again.getStatus().installed.length, 0);
});

test('unreadable installed image directories remain visible and removable', async (t) => {
    const dataDir = await tempData(t);
    const service = createCoreImageService({ dataDir, shellVersion: '0.0.6', logger: quietLogger });
    const imageId = `sha256-${'f'.repeat(64)}`;
    const directory = path.join(service.root, 'images', imageId);
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, 'manifest.json'), '{malformed');

    const installed = service.getStatus().installed;
    assert.deepEqual(installed, [{
        imageId,
        version: 'Unreadable image',
        commit: null,
        channel: 'invalid',
        createdAt: null,
        requiresShell: null,
        coreApi: null,
        dataSchema: null,
        signed: false,
        signer: null,
        invalid: true,
        pending: false,
        deletionReason: null,
        active: false
    }]);
    assert.deepEqual(service.remove(imageId), { deleted: true, imageId });
    assert.equal(service.getStatus().installed.length, 0);
});
