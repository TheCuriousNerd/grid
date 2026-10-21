import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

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
