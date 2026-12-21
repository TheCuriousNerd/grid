// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { gzipSync } from 'node:zlib';
import { checkBlockmap, feeds, releaseFiles, verifyCore, verifyDirectory, verifyFeed, verifyReleaseNotes } from '../scripts/verify-release.mjs';
import { defaultCoreImageShellRange } from '../shared/core-image-contract.js';

const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url)));
const { version } = pkg;
const commit = 'a'.repeat(40);

test('the renderer labels development builds without changing the package version', async () => {
    const { build, loadConfigFromFile } = await import('vite');
    const { config } = await loadConfigFromFile({ command: 'build', mode: 'development' });
    const label = config.plugins.find(plugin => plugin.name === 'grid-development-label');
    assert.ok(label);
    const revision = fs.existsSync('.git') ? '+' + execFileSync('git', ['rev-parse', 'HEAD'],
        { encoding: 'utf8' }).slice(0, 12) : '';
    for (const mode of ['development', 'production']) {
        const [bundle] = await build({
            configFile: false, plugins: [label], mode, logLevel: 'silent',
            build: { write: false, lib: { entry: 'src/core/appInfo.js', formats: ['es'] } }
        });
        const code = Buffer.from(bundle.output[0].code).toString('base64');
        const info = await import('data:text/javascript;base64,' + code);
        assert.equal(info.GRID_VERSION, version);
        assert.equal(info.GRID_DISPLAY_VERSION, mode === 'development' ? version + '-dev' + revision : version);
    }
});

test('routine builds need no release document, while shell verification requires complete notes', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grid-release-notes-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const candidate = '0.0.999';
    const names = releaseFiles(candidate, commit);
    const file = path.join(dir, candidate + '.md');
    const title = '# Grid Zero ' + candidate + ' — Alpha';
    const downloads = names.filter(name => /\.(exe|dmg|AppImage|html)$/.test(name));
    const source = 'https://github.com/TheCuriousNerd/grid/archive/refs/tags/v' + candidate + '.tar.gz';
    const check = mode => verifyReleaseNotes(mode, candidate, names, dir);

    check('build');
    assert.throws(() => check('unknown'), /Unknown/);
    for (const mode of ['assets', 'distribution']) {
        assert.throws(() => check(mode), /ENOENT/);
        const lines = [title, ...downloads, source];
        for (const omitted of lines) {
            fs.writeFileSync(file, lines.filter(line => line !== omitted).join('\n'));
            assert.throws(() => check(mode), assert.AssertionError);
        }
        fs.writeFileSync(file, lines.join('\n'));
        check(mode);
        fs.unlinkSync(file);
    }
});

test('only the complete release set for one version and source is accepted', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-list-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const files = releaseFiles(version, commit);
    assert.throws(() => releaseFiles(version, 'main'));
    assert.throws(() => releaseFiles('../other', commit));
    assert.ok(files.includes(`Grid-Core-${version}-aaaaaaaaaaaa.gridcore`));
    assert.equal(new Set(files).size, 17);
    for (const file of files) fs.writeFileSync(path.join(dir, file), 'x');
    verifyDirectory(dir, files);
    const debug = path.join(dir, 'builder-debug.yml');
    fs.writeFileSync(debug, 'x');
    assert.throws(() => verifyDirectory(dir, files));
    fs.unlinkSync(debug);
    fs.truncateSync(path.join(dir, 'grid.html'));
    assert.throws(() => verifyDirectory(dir, files), /nonempty/);
    fs.unlinkSync(path.join(dir, 'grid.html'));
    assert.throws(() => verifyDirectory(dir, files));
});

test('Mac and Linux updater metadata pins file names, version, length, bytes and CPU', () => {
    const data = Buffer.alloc(32);
    data.write('7f454c460201', 'hex');
    for (const names of Object.values(feeds(version))) {
        data.writeUInt16LE(names[0].includes('arm64') ? 183 : 62, 18);
        const sha512 = createHash('sha512').update(data).digest('base64');
        const files = names.map(url => ({ url, size: data.length, sha512 }));
        const meta = { version, files, path: names[0], sha512 };
        verifyFeed(meta, version, names, () => data);
        for (const change of [{ version: '0.0.0' }, { path: '../app' }, { sha512: 'x' },
            { files: [] }, { files: [{ ...files[0], url: '../app' }, ...files.slice(1)] }])
            assert.throws(() => verifyFeed({ ...meta, ...change }, version, names, () => data));
        assert.throws(() => verifyFeed(meta, version, names, () => Buffer.alloc(data.length)), /digest/);
        assert.throws(() => verifyFeed(meta, version, names, () => Buffer.alloc(0)), /size/);
        if (names.length === 1) {
            const opposite = [names[0].includes('arm64') ? names[0].replace('arm64', 'x86_64')
                : names[0].replace('x86_64', 'arm64')];
            const wrong = { ...meta, path: opposite[0], files: [{ ...files[0], url: opposite[0] }] };
            assert.throws(() => verifyFeed(wrong, version, opposite, () => data), /CPU/);
        }
    }
});

test('distribution rejects an unsigned image even with matching source and compatibility', () => {
    const manifest = { version, commit, requiresShell: defaultCoreImageShellRange(version, pkg.verifiedCoreShells[version]) };
    assert.throws(() => verifyCore({ manifest }, 'b'.repeat(40), true), /source mismatch/);
    assert.throws(() => verifyCore({ manifest }, commit, true), /Signed core/);
});

test('compressed blockmaps must cover the entire associated file', () => {
    const bytes = gzipSync(JSON.stringify({ version: '2', files: [
        { offset: 0, sizes: [1, 3], checksums: ['a', 'b'] }
    ] }));
    checkBlockmap(bytes, 4);
    assert.throws(() => checkBlockmap(bytes, 5), /coverage/);
});
