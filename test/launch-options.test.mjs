// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import {
    resolveGridUserDataPath,
    STABLE_USER_DATA_DIRECTORY
} from '../electron/data-paths.js';
import { launchQueryParams, parseLaunchFlags, spendLaunchFlags } from '../electron/launch-flags.js';
import { LAUNCH_PARAMS, parseLaunchOptions, stripLaunchParams } from '../src/core/launchOptions.js';

test('the packaged product rename preserves the existing Electron data directory', () => {
    const appDataPath = path.join(path.parse(process.cwd()).root, 'app-data');
    const projectRoot = path.join(path.parse(process.cwd()).root, 'checkout', 'grid');

    assert.equal(STABLE_USER_DATA_DIRECTORY, 'grid');
    assert.equal(resolveGridUserDataPath({
        appDataPath,
        projectRoot,
        devLocalData: false
    }), path.join(appDataPath, 'grid'));
    assert.equal(resolveGridUserDataPath({
        appDataPath,
        projectRoot,
        devLocalData: true
    }), projectRoot);
});

test('boot parameters accept the spellings a launcher is likely to use', () => {
    assert.deepEqual(parseLaunchOptions('?guest=1'), { guest: true, discoverable: null });
    assert.deepEqual(parseLaunchOptions('?guest'), { guest: true, discoverable: null });
    assert.deepEqual(parseLaunchOptions('?guest=true&discoverable=on'), { guest: true, discoverable: true });
    assert.deepEqual(parseLaunchOptions('?guest=yes&discoverable=off'), { guest: true, discoverable: false });
    assert.deepEqual(parseLaunchOptions('?discoverable=0'), { guest: false, discoverable: false });
    assert.deepEqual(parseLaunchOptions(''), { guest: false, discoverable: null });
});

test('an unreadable boot parameter falls back to the stored preference', () => {
    // Guessing here would either announce a session that asked to stay hidden
    // or hide one that asked to be visible.
    assert.deepEqual(parseLaunchOptions('?guest=please&discoverable=maybe'), {
        guest: false,
        discoverable: null
    });
});

test('stripping launch parameters leaves the rest of the URL intact', () => {
    const url = new URL('http://localhost:312/index.html?serverPort=312&guest=1&discoverable=0&profile=b');
    stripLaunchParams(url);
    assert.equal(url.searchParams.get('serverPort'), '312');
    assert.equal(url.searchParams.get('profile'), 'b');
    for (const param of LAUNCH_PARAMS) assert.equal(url.searchParams.get(param), null);
});

test('Electron flags map onto the same boot parameters', () => {
    const flags = (...args) => parseLaunchFlags(['/path/to/electron', 'electron/main.js', ...args]);

    assert.deepEqual(flags('--guest'), { guest: true, discoverable: null, ignored: [] });
    assert.deepEqual(flags('--guest', '--discoverable=off'), { guest: true, discoverable: false, ignored: [] });
    assert.deepEqual(flags('--hidden'), { guest: false, discoverable: false, ignored: [] });
    assert.deepEqual(flags('--no-discoverable'), { guest: false, discoverable: false, ignored: [] });
    assert.deepEqual(flags('--discoverable'), { guest: false, discoverable: true, ignored: [] });
    assert.deepEqual(flags('--remote-debugging-port=9222'), { guest: false, discoverable: null, ignored: [] });

    assert.deepEqual(launchQueryParams(flags('--guest', '--hidden')), { guest: '1', discoverable: '0' });
    assert.deepEqual(launchQueryParams(flags('--guest', '--discoverable')), { guest: '1', discoverable: '1' });
    assert.deepEqual(launchQueryParams(flags()), {});

    // A packaged launch has no script path in argv.
    assert.deepEqual(parseLaunchFlags([
        '/Applications/Grid Zero.app/Contents/MacOS/Grid Zero',
        '--guest'
    ]), {
        guest: true,
        discoverable: null,
        ignored: []
    });

    // What Electron sends becomes what the renderer reads.
    const query = new URLSearchParams({ serverPort: '312', ...launchQueryParams(flags('--guest', '--hidden')) });
    assert.deepEqual(parseLaunchOptions(`?${query}`), { guest: true, discoverable: false });
});

test('an unreadable flag value is ignored on the Electron side too', () => {
    const flags = (...args) => parseLaunchFlags(['/path/to/electron', 'electron/main.js', ...args]);

    // Guessing here is what the renderer refuses to do; the CLI must not be the
    // hole that bypasses the picker or announces a session by accident.
    assert.deepEqual(flags('--guest=maybe'), { guest: false, discoverable: null, ignored: ['--guest=maybe'] });
    assert.deepEqual(flags('--discoverable=maybe'), {
        guest: false,
        discoverable: null,
        ignored: ['--discoverable=maybe']
    });
    assert.deepEqual(flags('--guest=no', '--discoverable=YES'), {
        guest: false,
        discoverable: true,
        ignored: []
    });
    assert.deepEqual(launchQueryParams(flags('--guest=maybe')), {});
});

test('the flags open the first window and no later one', () => {
    const launched = parseLaunchFlags(['/path/to/electron', 'electron/main.js', '--guest', '--hidden']);

    // The first window carries them, and its own URL keeps them across a
    // reload. A window opened after the user left that session must not.
    assert.deepEqual(launchQueryParams(launched), { guest: '1', discoverable: '0' });
    assert.deepEqual(launchQueryParams(spendLaunchFlags(launched)), {});
    assert.deepEqual(spendLaunchFlags(launched), { guest: false, discoverable: null, ignored: [] });
    assert.deepEqual(spendLaunchFlags(spendLaunchFlags(launched)), { guest: false, discoverable: null, ignored: [] });
});

test('explicit QA user data is isolated and never depends on the launch directory', () => {
    const root = path.parse(process.cwd()).root;
    const options = { appDataPath: path.join(root, 'app-data'), projectRoot: path.join(root, 'checkout') };
    const isolated = path.join(root, 'qa-profile');
    assert.equal(resolveGridUserDataPath({ ...options, userDataOverride: isolated }), isolated);
    assert.equal(resolveGridUserDataPath({ ...options, devLocalData: true, userDataOverride: isolated }), isolated);
    assert.throws(() => resolveGridUserDataPath({ ...options, userDataOverride: 'relative-profile' }), /absolute path/);
});
