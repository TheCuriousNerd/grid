// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { checksumDocument, feeds, releaseFiles } from '../electron/release-manifest.js';
import { activeReleaseKey } from '../electron/release-keys.js';
export { feeds, releaseFiles };
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import yaml from 'js-yaml';
import { effectiveDate } from './licensing.mjs';
import { assetNames, localAssets, verifyUnsignedPE, verifyUpdater } from './windows-release.mjs';
import { defaultCoreImageShellRange } from '../shared/core-image-contract.js';
import { createCoreImageService } from '../server/core-images.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const json = name => JSON.parse(fs.readFileSync(path.join(root, name), 'utf8'));
const pkg = json('package.json');
const hash = (bytes, algorithm = 'sha256', encoding = 'hex') =>
    createHash(algorithm).update(bytes).digest(encoding);

export function verifyFeed(meta, version, names, read) {
    assert.equal(meta.version, version);
    assert.deepEqual(meta.files.map(file => file.url), names, 'Unexpected updater assets');
    assert.equal(meta.path, names[0]);
    assert.equal(meta.sha512, meta.files[0].sha512);
    for (const file of meta.files) {
        const bytes = read(file.url);
        assert.equal(file.size, bytes.length, file.url + ' size');
        assert.equal(file.sha512, hash(bytes, 'sha512', 'base64'), file.url + ' digest');
        if (file.url.endsWith('.AppImage')) {
            assert.equal(bytes.subarray(0, 6).toString('hex'), '7f454c460201', 'Expected ELF64 LE');
            assert.equal(bytes.readUInt16LE(18), file.url.includes('-arm64-') ? 183 : 62, 'Wrong Linux CPU');
        }
    }
}

export function verifyCore(artifact, commit, distribution) {
    const { manifest } = artifact;
    assert.equal(manifest.commit, commit, 'Core image source mismatch');
    assert.equal(manifest.version, pkg.version);
    const earlier = pkg.verifiedCoreShells?.[pkg.version] ?? [];
    assert.equal(manifest.requiresShell, defaultCoreImageShellRange(pkg.version, earlier));
    if (distribution) assert.ok(manifest.signature, 'Signed core image required');
    for (const shellVersion of [pkg.version, ...earlier]) {
        const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'grid-verify-'));
        try {
            const service = createCoreImageService({
                dataDir, shellVersion, logger: null,
                trustedKeys: json('server/core-image-trusted-keys.json')
            });
            if (!manifest.signature) {
                assert.throws(() => service.installArtifact(artifact), /Developer Mode/i);
                service.setDeveloperMode(true);
            }
            service.installArtifact(artifact);
            assert.equal(service.verifyInstalled(manifest.imageId).imageId, manifest.imageId);
        } finally {
            fs.rmSync(dataDir, { recursive: true, force: true });
        }
    }
}

export function verifyDirectory(dir, names) {
    assert.deepEqual(fs.readdirSync(dir).sort(), names, 'Unexpected or missing release files');
    for (const name of names) {
        const info = fs.lstatSync(path.join(dir, name));
        assert.ok(info.isFile() && info.size > 0, 'Expected nonempty regular file: ' + name);
    }
}

export function checkBlockmap(bytes, size) {
    const map = JSON.parse(gunzipSync(bytes, { maxOutputLength: 16 * 1024 * 1024 }));
    assert.equal(map.version, '2');
    assert.equal(map.files.length, 1);
    const [file] = map.files;
    assert.equal(file.offset, 0);
    assert.equal(file.sizes.length, file.checksums.length);
    assert.ok(file.sizes.every(n => Number.isSafeInteger(n) && n > 0));
    assert.equal(file.sizes.reduce((a, b) => a + b, 0), size, 'Incomplete blockmap coverage');
}

function checkDesktop(dir, read, version, commit) {
    for (const name of [...feeds(version)['latest-mac.yml'], assetNames(version)[0]]) {
        checkBlockmap(read(name + '.blockmap'), fs.statSync(path.join(dir, name)).size);
    }
    for (const [file, names] of Object.entries(feeds(version))) {
        verifyFeed(yaml.load(read(file).toString()), version, names, read);
    }
    verifyUpdater(yaml.load(read('latest.yml').toString()), version, read);
    const { manifest } = localAssets(dir, commit);
    assert.equal(manifest.version, version);
    for (const name of assetNames(version).slice(0, 2)) verifyUnsignedPE(read(name), 0x14c);
}

// A build rehearsal validates artifacts even when no release is planned.
export function verifyReleaseNotes(mode, version, names, directory = path.join(root, 'docs', 'releases')) {
    if (mode === 'build') return;
    assert.ok(mode === 'assets' || mode === 'distribution', 'Unknown release verification mode');
    const notes = fs.readFileSync(path.join(directory, version + '.md'), 'utf8');
    assert.ok(notes.startsWith('# Grid Zero ' + version + ' — Alpha\n'), 'Expected matching Alpha release title');
    for (const name of names.filter(n => /\.(exe|dmg|AppImage|html)$/.test(n))) assert.ok(notes.includes(name), name);
    assert.ok(notes.includes('/archive/refs/tags/v' + version + '.tar.gz'));
}

function main([mode, commit, dir, ...extra]) {
    assert.ok(['build', 'assets', 'distribution'].includes(mode) && !extra.length && commit && dir,
        'Usage: verify-release.mjs build|assets|distribution FULL_COMMIT DIRECTORY');
    const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
    const run = (script, ...args) => execFileSync(process.execPath, ['scripts/' + script + '.mjs', ...args],
        { cwd: root, stdio: ['ignore', 2, 2] });
    const { version } = pkg;
    const names = releaseFiles(version, commit);
    assert.equal(git('rev-parse', 'HEAD'), commit, 'Wrong checkout');
    assert.equal(git('status', '--porcelain'), '', 'Use a clean checkout');
    const lock = json('package-lock.json');
    assert.equal(lock.version, version);
    assert.equal(lock.packages[''].version, version);
    verifyReleaseNotes(mode, version, names);
    run('licensing', 'check');
    if (mode === 'distribution') assert.ok(effectiveDate, 'License adoption is inactive');
    const core = names.find(name => name.endsWith('.gridcore'));
    const get = name => path.resolve(dir, name);
    const read = name => fs.readFileSync(get(name));
    if (mode !== 'build') {
        verifyDirectory(dir, names);
        checkDesktop(dir, read, version, commit);
        assert.equal(hash(read('grid.html')), hash(fs.readFileSync(path.join(root, 'dist/grid.html'))));
    }
    verifyCore(JSON.parse(read(core)), commit, mode === 'distribution');
    run('verify-notices', '--web', get(core));
    if (mode === 'distribution') {
        process.stdout.write(checksumDocument(version, commit, activeReleaseKey, name => hash(read(name))));
    } else console.log('Rehearsal passed for ' + commit + '. No release authorization.');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
