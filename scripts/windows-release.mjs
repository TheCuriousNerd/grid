// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const hash = (bytes, algorithm = 'sha256', encoding = 'hex') => crypto.createHash(algorithm).update(bytes).digest(encoding);
const validCommit = (commit) => assert.match(commit || '', /^[0-9a-f]{40}$/, 'A full source commit is required');

export function assetNames(version) {
    assert.match(version || '', /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/, 'Invalid release version');
    return [`Grid-Zero-Setup-${version}.exe`, `Grid-Zero-${version}.exe`, `Grid-Zero-Setup-${version}.exe.blockmap`, 'latest.yml'];
}

export function verifyUnsignedPE(bytes, machine = null) {
    assert(bytes.length >= 64 && bytes.toString('ascii', 0, 2) === 'MZ', 'Missing DOS header');
    const pe = bytes.readUInt32LE(0x3c);
    assert(pe + 24 <= bytes.length && bytes.toString('ascii', pe, pe + 4) === 'PE\0\0', 'Missing PE header');
    const actualMachine = bytes.readUInt16LE(pe + 4);
    if (machine !== null) assert.equal(actualMachine, machine, 'Unexpected Windows architecture');
    const optional = pe + 24;
    const length = bytes.readUInt16LE(pe + 20);
    assert(optional + length <= bytes.length && length >= 2, 'Truncated optional header');
    const magic = bytes.readUInt16LE(optional);
    assert(magic === 0x10b || magic === 0x20b, 'Unsupported PE format');
    const directory = optional + (magic === 0x10b ? 96 : 112);
    assert(directory + 40 <= optional + length, 'Missing PE certificate directory');
    assert.equal(bytes.readUInt32LE(directory + 32), 0, 'Windows artifact unexpectedly has a certificate');
    assert.equal(bytes.readUInt32LE(directory + 36), 0, 'Windows artifact unexpectedly has a certificate');
    return actualMachine;
}

export function verifyUpdater(metadata, version, readFile) {
    const [installer] = assetNames(version);
    assert.equal(metadata.version, version, 'Updater version mismatch');
    assert.equal(metadata.path, installer, 'Updater must select the NSIS installer');
    assert(Array.isArray(metadata.files) && metadata.files.length === 1, 'Expected one combined NSIS installer');
    const file = metadata.files[0];
    assert.equal(file.url, installer, 'Unexpected updater filename');
    const bytes = readFile(installer);
    assert.equal(file.size, bytes.length, 'Updater byte size mismatch');
    assert.equal(file.sha512, hash(bytes, 'sha512', 'base64'), 'Updater SHA-512 mismatch');
    assert.equal(metadata.sha512, file.sha512, 'Updater legacy SHA-512 mismatch');
}

export function assertDraft(release, { commit, tag, version }) {
    validCommit(commit);
    assert.equal(tag, `v${version}`, 'Release tag must match the application version');
    assert.equal(release.tagName, tag, 'Unexpected release tag');
    assert.equal(release.isDraft, true, 'Refusing to upload to a published release');
    assert.equal(release.targetCommitish, commit, 'Draft must target the exact build commit');
}

export function verifyWindowsBuild(sourceDir, assetsDir, commit) {
    validCommit(commit);
    const source = path.resolve(sourceDir);
    assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: source, encoding: 'utf8' }).trim(), commit);
    assert.equal(execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: source, encoding: 'utf8' }).trim(), '', 'Source has tracked changes');
    const pkg = JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8'));
    const lock = JSON.parse(fs.readFileSync(path.join(source, 'package-lock.json'), 'utf8'));
    assert.equal(lock.version, pkg.version);
    assert.equal(lock.packages[''].version, pkg.version);
    const require = createRequire(path.join(source, 'package.json'));
    const yaml = require('js-yaml');
    const asar = require('@electron/asar');
    const output = path.join(source, pkg.build.directories.output);
    const names = assetNames(pkg.version);
    const read = (name) => fs.readFileSync(path.join(output, name));
    for (const name of names.slice(0, 2)) verifyUnsignedPE(read(name), 0x14c); // NSIS stubs contain both architectures.
    verifyUpdater(yaml.load(read('latest.yml').toString('utf8')), pkg.version, read);
    const blockmap = JSON.parse(zlib.gunzipSync(read(names[2])));
    assert.equal(blockmap.version, '2', 'Unexpected blockmap version');
    assert.equal(blockmap.files.length, 1, 'Expected one installer blockmap');
    const blocks = blockmap.files[0];
    assert.equal(blocks.offset, 0);
    assert.equal(blocks.checksums.length, blocks.sizes.length);
    assert.equal(blocks.sizes.reduce((sum, size) => { assert(size > 0); return sum + size; }, 0), read(names[0]).length, 'Blockmap coverage mismatch');
    for (const [directory, machine] of [['win-unpacked', 0x8664], ['win-ia32-unpacked', 0x14c]]) {
        const unpacked = path.join(output, directory);
        verifyUnsignedPE(fs.readFileSync(path.join(unpacked, `${pkg.build.productName}.exe`)), machine);
        const embedded = JSON.parse(asar.extractFile(path.join(unpacked, 'resources/app.asar'), 'package.json'));
        assert.equal(embedded.version, pkg.version, 'Embedded application version mismatch');
        assert(fs.existsSync(path.join(unpacked, 'resources/app-update.yml')), 'Missing packaged update feed');
    }
    fs.mkdirSync(assetsDir, { recursive: true });
    const files = {};
    for (const name of names) {
        const bytes = read(name);
        fs.writeFileSync(path.join(assetsDir, name), bytes);
        files[name] = { size: bytes.length, sha256: hash(bytes) };
    }
    const manifest = {
        version: pkg.version, sourceCommit: commit, architectures: ['x64', 'ia32'],
        signed: false, guiRuntimeTested: false,
        runUrl: process.env.GITHUB_RUN_ID ? `https://github.com/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}` : null,
        files
    };
    fs.writeFileSync(path.join(assetsDir, 'windows-build.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    const uploadedNames = [...names, 'windows-build.json'];
    fs.writeFileSync(path.join(assetsDir, 'SHA256SUMS-windows'), uploadedNames.map(name => `${hash(fs.readFileSync(path.join(assetsDir, name)))}  ${name}\n`).join(''));
    console.log(`Verified unsigned x64/ia32 Windows assets from ${commit}`);
    return manifest;
}

export function localAssets(assetsDir, commit) {
    const manifest = JSON.parse(fs.readFileSync(path.join(assetsDir, 'windows-build.json'), 'utf8'));
    validCommit(commit);
    assert.equal(manifest.sourceCommit, commit, 'Build provenance commit mismatch');
    assert.equal(manifest.signed, false);
    assert.deepEqual(manifest.architectures, ['x64', 'ia32']);
    const names = assetNames(manifest.version);
    assert.deepEqual(Object.keys(manifest.files).sort(), [...names].sort(), 'Unexpected release asset allowlist');
    const assets = [...names, 'windows-build.json', 'SHA256SUMS-windows'].map(name => {
        const bytes = fs.readFileSync(path.join(assetsDir, name));
        const sha256 = hash(bytes);
        if (manifest.files[name]) assert.deepEqual(manifest.files[name], { size: bytes.length, sha256 }, 'Asset changed after verification');
        return { name, size: bytes.length, digest: `sha256:${sha256}`, path: path.resolve(assetsDir, name) };
    });
    const checksums = assets.slice(0, -1).map(a => `${a.digest.slice(7)}  ${a.name}\n`).join('');
    assert.equal(fs.readFileSync(path.join(assetsDir, 'SHA256SUMS-windows'), 'utf8'), checksums, 'Windows checksum manifest mismatch');
    return { manifest, assets };
}

function gh(args) {
    return execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 8 * 1024 * 1024 });
}

export function uploadWindowsAssets(assetsDir, { commit, tag, repo, runGh = gh }) {
    assert.match(repo || '', /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, 'Repository is required');
    const { manifest, assets } = localAssets(assetsDir, commit);
    const contract = { commit, tag, version: manifest.version };
    assert.equal(tag, `v${manifest.version}`, 'Release tag must match the application version');
    const readRelease = () => JSON.parse(runGh(['release', 'view', tag, '--repo', repo, '--json', 'tagName,isDraft,targetCommitish,assets,url']));
    const before = readRelease();
    assertDraft(before, contract);
    const existing = new Map(before.assets.map(a => [a.name, a]));
    const missing = [];
    for (const a of assets) {
        const remote = existing.get(a.name);
        if (!remote) missing.push(a.path);
        else assert(remote.state === 'uploaded' && remote.size === a.size && remote.digest === a.digest, `Refusing to overwrite a different asset: ${a.name}`);
    }
    // Check all conflicts before making any write. Never publish or clobber assets.
    if (missing.length) runGh(['release', 'upload', tag, ...missing, '--repo', repo]);
    const after = readRelease();
    assertDraft(after, contract);
    for (const a of before.assets) {
        const b = after.assets.find(b => b.name === a.name);
        assert(b && b.id === a.id && b.size === a.size && b.digest === a.digest && b.state === a.state, 'An existing release asset changed');
    }
    assert.deepEqual(after.assets.map(a => a.name).sort(), [...new Set([...before.assets.map(a => a.name), ...assets.map(a => a.name)])].sort(), 'Unexpected remote asset set');
    for (const a of assets) {
        const remote = after.assets.find(b => b.name === a.name);
        assert(remote?.state === 'uploaded' && remote.size === a.size && remote.digest === a.digest, `Remote size/digest mismatch: ${a.name}`);
    }
    const summary = `Windows assets verified remotely: ${after.url}\nSource: ${commit}\nUnsigned installer and portable app include x64 and ia32. Release remains a draft.\n`;
    console.log(summary);
    return after;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try {
        const [mode, first, second] = process.argv.slice(2);
        const commit = process.env.WINDOWS_SOURCE_COMMIT;
        if (mode === 'verify') verifyWindowsBuild(first, second, commit);
        else if (mode === 'upload') {
            const release = uploadWindowsAssets(first, { commit, tag: process.env.WINDOWS_RELEASE_TAG, repo: process.env.GITHUB_REPOSITORY });
            if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `Verified unsigned Windows assets from ${commit}: ${release.url}\nRelease remains a draft.\n`);
        }
        else throw new Error('Usage: windows-release.mjs verify <source> <assets> | upload <assets>');
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}
