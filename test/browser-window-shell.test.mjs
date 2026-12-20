// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import {
    MAX_EXTERNAL_BROWSER_TABS,
    normalizeExternalBrowserRestore
} from '../electron/browser-window-policy.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('desktop browser restore is bounded, web-only, and keeps the selected tab', () => {
    const restored = normalizeExternalBrowserRestore({
        tabs: [
            'https://one.example/',
            { url: 'http://localhost:5173/' },
            { url: 'javascript:alert(1)' },
            { url: 'file:///etc/passwd' },
            ...Array.from({ length: 20 }, (_, index) => `https://tab-${index}.example/`)
        ],
        activeIndex: 1
    });
    assert.equal(restored.tabs.length, MAX_EXTERNAL_BROWSER_TABS);
    assert.deepEqual(restored.tabs.slice(0, 2), [
        'https://one.example/',
        'http://localhost:5173/'
    ]);
    assert.equal(restored.tabs.some((url) => url.startsWith('javascript:')), false);
    assert.equal(restored.tabs.some((url) => url.startsWith('file:')), false);
    assert.equal(restored.activeIndex, 1);
    assert.equal(
        normalizeExternalBrowserRestore({ tabs: ['https://one.example/'], activeIndex: 99 })
            .activeIndex,
        0
    );
});

test('desktop browser shell exposes the panel feature set and valid chrome code', async () => {
    const html = await fs.readFile(path.join(root, 'public/browser-shell.html'), 'utf8');
    const source = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
    assert.ok(source, 'the trusted shell has an inline controller');
    assert.doesNotThrow(() => new vm.Script(source));

    for (const visibleCapability of [
        'New browser window',
        'New incognito tab',
        'Find on page',
        'History',
        'Reset zoom',
        'Move current tab to a Grid panel',
        'Clear browsing data',
        'Set current page as home',
        'Open home page in a new tab',
        'Mute tab',
        'Close other tabs',
        'Close tabs to the right',
        'Bookmarks',
        'Manage bookmarks',
        'Bookmark this page',
        'Hide the bookmarks bar',
        'Browser settings',
        'On startup',
        'Home page',
        'Search',
        'Bookmarks bar',
        'Page zoom',
        'History and data',
        'Save history',
        'Remove all bookmarks'
    ]) {
        assert.match(html, new RegExp(visibleCapability), visibleCapability);
    }
    assert.match(html, /slider\.min = '-100'/);
    assert.match(html, /slider\.max = '100'/);
    assert.match(html, /slider\.value = '0'/);
    assert.match(html, /bridge\.onPageActivated\(\(\) => closeDrawer\(\)\)/);
    // Restoring is still the default and still lazy, but a window whose
    // settings say "open the home page" opens THIS window's home page instead
    // of reopening the old tab strip.
    assert.match(html, /!state\.restoreRequested\s*\?\s*\{\}/);
    assert.match(html, /readSettings\(\)\.startup === 'restore'\s*\?\s*readJson\('session', \{\}\)\s*:\s*\{ tabs: \[\{ url: homeUrl\(\) \}\], activeIndex: 0 \}/);
    // A search goes to the engine this window is set to; an address is passed
    // through untouched for the main process's own resolver to decide on.
    assert.match(html, /if \(looksLikeAddress\(trimmed\)\) \{\s*call\('navigate', \{ url: trimmed \}\)/);
    assert.match(html, /template\.replace\('%s', \(\) => encoded\)/);
    // A compact symbol still needs a name a tooltip and a screen reader can use.
    assert.match(html, /action\('×', 'Remove this bookmark'/);
    assert.match(html, /button\.setAttribute\('aria-label', label\)/);
    // A level set while a document is loading is discarded on Electron 43, so
    // this window asserts it again once the page settles, as the panel does.
    assert.match(html, /const finishedLoading = zoomLoading\.get\(tab\.id\) === true && !loading/);
    assert.match(html, /\} else if \(finishedLoading\) \{\s*assert\(\);/);
    // A mistyped home page is a typo, not a request to forget the one already
    // set.
    assert.match(html, /if \(value\.trim\(\) && !typedWebUrl\(value\)\)/);
    assert.match(html, /homeError = 'That is not a web address/);
    // Bookmarks never leave this window's own profile-scoped storage.
    assert.match(html, /scopeKey\('bookmarks'\)/);
    assert.match(html, /writeJson\('settings'/);
    assert.match(
        html,
        /if \(!ordinary\.length\) \{\s*localStorage\.removeItem\(scopeKey\('session'\)\)/
    );
});

test('external browser reports a failed explicit window action in its tab state', async () => {
    const source = await fs.readFile(path.join(root, 'electron/browser-windows.js'), 'utf8');
    assert.match(source, /const opened = openExplicitWindow\(/);
    assert.match(source, /if \(!opened && tab\) \{\s*tab\.lastError = 'Could not open a new browser window'/);
});

test('desktop shell bridge stays narrow while supporting tab chrome events', async () => {
    const preload = await fs.readFile(
        path.join(root, 'electron/browser-shell-preload.cjs'),
        'utf8'
    );
    for (const method of ['command', 'onState', 'onPageActivated', 'onShortcut']) {
        assert.match(preload, new RegExp(`${method}\\(`), method);
    }
    assert.doesNotMatch(preload, /require\(['"](?:fs|child_process|net|http)['"]\)/);
    assert.doesNotMatch(preload, /contextBridge\.exposeInMainWorld\([^,]+,\s*ipcRenderer/);
});
