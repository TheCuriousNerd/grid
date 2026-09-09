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
    CORE_IMAGE_MODULE_IDS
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

test('a trusted Ed25519 image installs without Developer Mode', async (t) => {
    const dataDir = await tempData(t);
    const keys = crypto.generateKeyPairSync('ed25519');
    const signer = { keyId: 'release-2026', privateKey: keys.privateKey };
    const service = createCoreImageService({
        dataDir,
        shellVersion: '0.0.6',
        logger: quietLogger,
        trustedKeys: {
            [signer.keyId]: keys.publicKey.export({ type: 'spki', format: 'pem' })
        }
    });
    const image = artifact({ signer });

    assert.equal(service.installArtifact(image).image.signed, true);
    assert.equal(service.activate(image.manifest.imageId).activated, true);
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
