// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { satisfies } from '../shared/semver.js';

import {
    assertPatchedRuntime,
    isPatchedElectronVersion,
    isPatchedNodeVersion,
    MINIMUM_PATCHED_ELECTRON,
    PATCHED_NODE_RANGE
} from '../shared/runtime-security.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('the process running Grid satisfies the security floor', () => {
    assert.doesNotThrow(() => assertPatchedRuntime());
});

test('standalone Node accepts only patched supported release lines', () => {
    for (const version of ['22.23.4', '22.24.0', '24.22.1', '24.23.0', '26.12.1', '26.13.0']) {
        assert.equal(isPatchedNodeVersion(version), true, version);
    }
    for (const version of [
        '22.23.3', '23.11.1', '24.22.0', '25.8.1', '26.12.0',
        '27.0.0', '28.0.0', '24.22.1-rc.1', 'not-a-version'
    ]) {
        assert.equal(isPatchedNodeVersion(version), false, version);
    }
    assert.throws(
        () => assertPatchedRuntime({ nodeVersion: '24.22.0', electronVersion: null }),
        /24\.22\.1/
    );
    assert.doesNotThrow(
        () => assertPatchedRuntime({ nodeVersion: '24.22.1', electronVersion: null })
    );
});

test('desktop runtime requires the Electron release carrying both CA blocklists', () => {
    assert.equal(isPatchedElectronVersion('43.8.2'), false);
    assert.equal(isPatchedElectronVersion(MINIMUM_PATCHED_ELECTRON), true);
    assert.equal(isPatchedElectronVersion('43.9.0'), true);
    assert.equal(isPatchedElectronVersion('44.0.0'), false);
    assert.throws(
        () => assertPatchedRuntime({ nodeVersion: '24.22.0', electronVersion: '43.8.2' }),
        /Electron 43\.8\.3/
    );
    // Electron 43.8.3 links Node's zlib binding to Chromium's patched Brotli
    // and carries separate Chromium and Node TLS SPKI blocklists.
    assert.doesNotThrow(
        () => assertPatchedRuntime({ nodeVersion: '24.22.0', electronVersion: '43.8.3' })
    );
});

test('manifest, lockfile and release workflow retain the security floors', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
    const workflow = fs.readFileSync(
        path.join(root, '.github/workflows/windows-release.yml'),
        'utf8'
    );

    assert.equal(manifest.engines?.node, PATCHED_NODE_RANGE);
    assert.equal(manifest.devDependencies?.electron, `^${MINIMUM_PATCHED_ELECTRON}`);
    assert.equal(lock.packages?.['']?.engines?.node, PATCHED_NODE_RANGE);
    assert.equal(lock.packages?.['']?.devDependencies?.electron, `^${MINIMUM_PATCHED_ELECTRON}`);
    assert.equal(lock.packages?.['node_modules/electron']?.version, MINIMUM_PATCHED_ELECTRON);
    assert.equal(workflow.match(/node-version: '22\.23\.4'/g)?.length, 2);
    assert.doesNotMatch(workflow, /node-version: '22\.22\.3'/);

    const guardedScripts = Object.entries(manifest.scripts)
        .filter(([name]) => name === 'build' || name.startsWith('build:') || name.startsWith('publish:'));
    assert.ok(guardedScripts.length > 0);
    for (const [name, command] of guardedScripts) {
        assert.match(command, /^npm run check:runtime-security && /, name);
    }
});

test('lockfile keeps runtime, bundled renderer and packaging fixes across nested copies', () => {
    const packages = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8')).packages;
    const ranges = {
        ws: '>=8.23.0',
        'node-forge': '>=1.4.4',
        semver: '^5.7.3 || ^6.3.2 || >=7.8.6',
        dompurify: '>=3.5.0',
        'cross-spawn': '>=7.1.1',
        vite: '>=6.4.6',
        esbuild: '>=0.25.0',
        tar: '>=8.0.2',
        minimatch: '<7 || >=11.0.8'
    };
    for (const [name, range] of Object.entries(ranges)) {
        const copies = Object.entries(packages).filter(([key]) => key.endsWith('node_modules/' + name));
        assert.ok(copies.length, 'Review security baseline after removing ' + name);
        for (const [key, pkg] of copies) {
            assert.ok(satisfies(pkg.version, range), key + '@' + pkg.version + ' requires ' + range);
        }
    }
});

test('packager resolves compatible archive and file-selection APIs', async t => {
    const require = createRequire(import.meta.url);
    const fromBuilder = createRequire(require.resolve('app-builder-lib'));
    const tar = fromBuilder('tar');
    const { Minimatch } = fromBuilder('minimatch');
    const asar = fromBuilder('@electron/asar');
    const { makeUniversalApp } = fromBuilder('@electron/universal');
    assert.equal(typeof makeUniversalApp, 'function');
    assert.equal(typeof asar.createPackageFromStreams, 'function');

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grid-package-test-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const source = path.join(dir, 'source');
    const dest = path.join(dir, 'dest');
    fs.mkdirSync(source);
    fs.mkdirSync(dest);
    const file = path.join(dir, 'sample.tar.gz');
    const archive = path.join(dir, 'sample.asar');
    const fixture = 'export default 1;';
    fs.writeFileSync(path.join(source, 'entry.js'), fixture);
    const matcher = new Minimatch('**/*.js');
    assert.equal(matcher.match('entry.js'), true);
    assert.equal(matcher.match('entry.json'), false);
    await tar.create({ cwd: dir, file, gzip: true }, ['source']);
    await tar.extract({ file, cwd: dest, strip: 1 });
    await asar.createPackage(dest, archive);
    assert.equal(asar.extractFile(archive, 'entry.js').toString(), fixture);
});
