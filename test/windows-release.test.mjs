// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
    assetNames, assertDraft, localAssets, uploadWindowsAssets, verifyUnsignedPE, verifyUpdater
} from '../scripts/windows-release.mjs';

const commit = 'a'.repeat(40);
const version = '0.0.9';
const digest = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const release = () => ({ tagName: 'v0.0.9', targetCommitish: commit, isDraft: true, assets: [], url: 'https://github.com/example/grid/releases/tag/test' });

function pe(machine = 0x14c, certificateSize = 0) {
    const bytes = Buffer.alloc(512);
    bytes.write('MZ');
    bytes.writeUInt32LE(64, 0x3c);
    bytes.write('PE\0\0', 64);
    bytes.writeUInt16LE(machine, 68);
    bytes.writeUInt16LE(224, 84);
    bytes.writeUInt16LE(0x10b, 88);
    bytes.writeUInt32LE(certificateSize, 88 + 96 + 36);
    return bytes;
}

function fixture(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grid-windows-release-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const files = {};
    for (const name of assetNames(version)) {
        const bytes = name.endsWith('.exe') ? pe() : Buffer.from(`fixture ${name}`);
        fs.writeFileSync(path.join(dir, name), bytes);
        files[name] = { size: bytes.length, sha256: digest(bytes) };
    }
    fs.writeFileSync(path.join(dir, 'windows-build.json'), JSON.stringify({ version, sourceCommit: commit, architectures: ['x64', 'ia32'], signed: false, files }));
    fs.writeFileSync(path.join(dir, 'SHA256SUMS-windows'), [...assetNames(version), 'windows-build.json'].map(name => `${digest(fs.readFileSync(path.join(dir, name)))}  ${name}\n`).join(''));
    return dir;
}

test('Windows verification rejects signed, wrong-architecture and truncated executables', () => {
    assert.equal(verifyUnsignedPE(pe(), 0x14c), 0x14c);
    assert.throws(() => verifyUnsignedPE(pe(0x14c, 64)), /certificate/);
    assert.throws(() => verifyUnsignedPE(pe(), 0x8664), /architecture/);
    assert.throws(() => verifyUnsignedPE(pe().subarray(0, 128)), /Truncated/);
    const corrupt = pe();
    corrupt.writeUInt32LE(0xffffffff, 0x3c);
    assert.throws(() => verifyUnsignedPE(corrupt), /PE header/);
});

test('updater validation detects changed bytes, size, version and unsafe filenames', () => {
    const bytes = pe();
    const sha512 = crypto.createHash('sha512').update(bytes).digest('base64');
    const name = assetNames(version)[0];
    const m = { version, path: name, sha512, files: [{ url: name, size: bytes.length, sha512 }] };
    verifyUpdater(m, version, () => bytes);
    assert.throws(() => verifyUpdater({ ...m, version: '0.0.8' }, version, () => bytes), /version/);
    assert.throws(() => verifyUpdater({ ...m, files: [{ ...m.files[0], url: '../evil.exe' }] }, version, () => bytes), /filename/);
    assert.throws(() => verifyUpdater({ ...m, files: [{ ...m.files[0], size: 1 }] }, version, () => bytes), /size/);
    assert.throws(() => verifyUpdater(m, version, () => Buffer.alloc(bytes.length)), /SHA-512/);
});

test('draft guard refuses publication, mutable targets, mismatched source and wrong versions', () => {
    const contract = { commit, tag: 'v0.0.9', version };
    assertDraft(release(), contract);
    assert.throws(() => assertDraft({ ...release(), isDraft: false }, contract), /published/);
    assert.throws(() => assertDraft({ ...release(), targetCommitish: 'main' }, contract), /exact build commit/);
    assert.throws(() => assertDraft({ ...release(), targetCommitish: 'b'.repeat(40) }, contract), /exact build commit/);
    assert.throws(() => assertDraft(release(), { ...contract, tag: 'v0.0.8' }), /version/);
    assert.throws(() => assetNames('../0.0.9'), /version/);
});

test('staging verifies provenance and checksums and excludes unrelated build files', t => {
    const dir = fixture(t);
    fs.writeFileSync(path.join(dir, 'private.txt'), 'must never upload');
    assert.equal(localAssets(dir, commit).assets.length, 6);
    assert.throws(() => localAssets(dir, 'b'.repeat(40)), /provenance commit/);
    fs.appendFileSync(path.join(dir, assetNames(version)[0]), 'tamper');
    assert.throws(() => localAssets(dir, commit), /changed after verification/);
});

test('no upload occurs when the release has published or any same-name asset conflicts', t => {
    const dir = fixture(t);
    let writes = 0;
    for (const r of [ { ...release(), isDraft: false }, { ...release(), assets: [{ name: assetNames(version)[0], size: 1, digest: 'wrong', state: 'uploaded' }] } ]) {
        assert.throws(() => uploadWindowsAssets(dir, { commit, tag: 'v0.0.9', repo: 'example/grid', runGh: args => {
            if (args[1] === 'upload') writes++;
            return JSON.stringify(r);
        } }));
    }
    assert.equal(writes, 0);
});

test('upload preserves other platforms, uses an exact allowlist, and is idempotent for identical assets', t => {
    const dir = fixture(t);
    const protectedAsset = { name: 'mac.dmg', size: 9, digest: 'sha256:other', state: 'uploaded' };
    const r = { ...release(), assets: [protectedAsset] };
    let writes = 0;
    const runGh = args => {
        if (args[1] === 'upload') {
            writes++;
            assert(!args.includes('--clobber'));
            const paths = args.slice(3, -2);
            assert.equal(paths.length, 6);
            for (const p of paths) {
                const bytes = fs.readFileSync(p);
                r.assets.push({ name: path.basename(p), size: bytes.length, digest: `sha256:${digest(bytes)}`, state: 'uploaded' });
            }
            return '';
        }
        return JSON.stringify(r);
    };
    const options = { commit, tag: 'v0.0.9', repo: 'example/grid', runGh };
    uploadWindowsAssets(dir, options);
    uploadWindowsAssets(dir, options);
    assert.equal(writes, 1);
    assert.deepEqual(r.assets[0], protectedAsset);
});

test('remote audit fails if the target changes after upload or bytes differ remotely', t => {
    const dir = fixture(t);
    const expected = localAssets(dir, commit).assets.map(({ name, size, digest }) => ({ name, size, digest, state: 'uploaded' }));
    for (const after of [ { ...release(), targetCommitish: 'b'.repeat(40), assets: expected }, { ...release(), assets: expected.map((a, i) => i ? a : { ...a, digest: 'sha256:wrong' }) } ]) {
        let views = 0;
        assert.throws(() => uploadWindowsAssets(dir, { commit, tag: 'v0.0.9', repo: 'example/grid', runGh: args => args[1] === 'view' ? JSON.stringify(++views === 1 ? release() : after) : '' }));
    }
});
