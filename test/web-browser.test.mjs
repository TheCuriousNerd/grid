// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';

import {
    resolveBrowserInput as resolveElectronBrowserInput,
    sanitizeBrowserUrl
} from '../electron/browser-urls.js';
import webBrowser, {
    BOOKMARKS_BAR_MODES,
    CUSTOM_SEARCH_ENGINE_ID,
    DEFAULT_BROWSER_SETTINGS,
    MAX_BOOKMARKS,
    MAX_PANEL_TABS,
    PANEL_BOOKMARKS_KEY,
    PANEL_SETTINGS_KEY,
    SEARCH_ENGINES,
    addBookmark,
    buildSearchUrl,
    clearBookmarks,
    isBookmarked,
    moveBookmark,
    onBrowserRecordsChanged,
    readBookmarks,
    readBrowserSettings,
    readSearchUrl,
    removeBookmark,
    renameBookmark,
    searchUrlForEngine,
    writeBookmarks,
    writeBrowserSettings,
    PANEL_HISTORY_KEY,
    PANEL_HOME_KEY,
    PANEL_PLACED_TABS_KEY,
    PANEL_SESSION_KEY,
    clearBrowsingHistory,
    readBrowsingHistory,
    readHomeUrl,
    readPanelSession,
    readPlacedTabs,
    recordBrowsingHistory,
    writeHomeUrl,
    writePanelSession,
    writePlacedTabs,
    buildBrowserGuestContent,
    PANEL_MAX_ZOOM_LEVEL,
    PANEL_MIN_ZOOM_LEVEL,
    PANEL_ZOOM_KEY,
    clampPanelZoom,
    formatZoomPercent,
    hostOfPanelUrl,
    readHostZoom,
    rememberHostZoom,
    CORE_BROWSER_WINDOW_KIND,
    DEFAULT_SEARCH_URL,
    DEFAULT_START_URL,
    LEGACY_MODULE_ID,
    LEGACY_WEB_BROWSER_WINDOW_KIND,
    WEB_BROWSER_WINDOW_KIND,
    buildBrowserPanelContent,
    hasDesktopBrowserBridge,
    isLoopbackWebUrl,
    isSignInFlowUrl,
    normalizeWebUrl,
    resolveBrowserInput
} from '../src/modules/core/browser/index.js';

function createStubDocument() {
    const createElement = (tag) => ({
        tag,
        style: {},
        children: [],
        attributes: new Map(),
        listeners: new Map(),
        setAttribute(name, value) { this.attributes.set(name, value); },
        appendChild(child) { this.children.push(child); return child; },
        addEventListener(type, handler) { this.listeners.set(type, handler); }
    });
    return { createElement };
}

function createFakeGrid() {
    const state = {
        commands: new Map(),
        windows: [],
        helpPages: [],
        kinds: new Map(),
        logs: [],
        installed: [],
        uninstalled: [],
        notifications: [],
        bindings: new Map(),
        actions: new Map(),
        managedWindows: new Set()
    };
    const inputApi = {
        bind(code, action) { state.bindings.set(code, action); },
        on(action, handler) { state.actions.set(action, handler); },
        off(action) { state.actions.delete(action); }
    };
    const ui = {
        registerWindowKind(kind, builder) {
            state.kinds.set(kind, builder);
            return () => state.kinds.delete(kind);
        },
        registerHelpPage(page) {
            state.helpPages.push(page);
            return () => {};
        },
        createWindow(options) {
            state.windows.push(options);
            return { close() {} };
        },
        showNotification(message, duration) {
            state.notifications.push({ message, duration });
        }
    };
    const consoleApi = {
        registerCommand(name, callback, help, options) {
            state.commands.set(name, { callback, help, options });
        },
        log(message, color) { state.logs.push({ message, color }); }
    };
    const ctx = {
        previousState: undefined,
        used: [],
        use(disposable) { this.used.push(disposable); return disposable; },
        hooks: { register() {} }
    };
    const grid = {
        moduleId: 'core.browser',
        ctx,
        hooks: ctx.hooks,
        modules: {
            get(id) {
                if (id === 'core.ui') {
                    return { api: ui, windowManager: { windows: state.managedWindows } };
                }
                if (id === 'core.console') return { api: consoleApi };
                if (id === 'core.input') return { api: inputApi };
                return null;
            },
            on() {},
            getInstalled() { return state.installed.map((entry) => ({ ...entry })); },
            async uninstall(id) {
                state.uninstalled.push(id);
                state.installed = state.installed.filter((entry) => entry.id !== id);
            }
        }
    };
    return { grid, ctx, state };
}

test('browser URL sanitizer accepts only web addresses', () => {
    assert.equal(sanitizeBrowserUrl('example.com'), 'https://example.com/');
    assert.equal(sanitizeBrowserUrl('  http://example.com/a?b=c  '), 'http://example.com/a?b=c');
    assert.equal(sanitizeBrowserUrl('localhost:5173/page'), 'https://localhost:5173/page');
    assert.equal(sanitizeBrowserUrl('HTTPS://Example.com'), 'https://example.com/');

    assert.equal(sanitizeBrowserUrl('javascript:alert(1)'), null);
    assert.equal(sanitizeBrowserUrl('file:///etc/passwd'), null);
    assert.equal(sanitizeBrowserUrl('data:text/html,<b>x</b>'), null);
    assert.equal(sanitizeBrowserUrl('ftp://example.com'), null);
    assert.equal(sanitizeBrowserUrl('about:blank'), null);
    assert.equal(sanitizeBrowserUrl('not a url'), null);
    assert.equal(sanitizeBrowserUrl(''), null);
    assert.equal(sanitizeBrowserUrl('   '), null);
    assert.equal(sanitizeBrowserUrl(null), null);
    // Sign-in redirects legitimately run past 2 KiB (Google's SetSID was
    // measured at ~3 KiB), so the runaway bound sits far above them.
    assert.equal(
        sanitizeBrowserUrl(`https://example.com/${'a'.repeat(3000)}`),
        `https://example.com/${'a'.repeat(3000)}`
    );
    assert.equal(sanitizeBrowserUrl(`https://example.com/${'a'.repeat(16400)}`), null);
});

test('module URL normalization matches the Electron sanitizer', () => {
    for (const input of [
        'example.com', 'localhost:5173/page', 'javascript:alert(1)', 'file:///x',
        'http://example.com/a?b=c', 'not a url', 'about:blank', ''
    ]) {
        assert.equal(normalizeWebUrl(input), sanitizeBrowserUrl(input), input);
    }
});

test('browser address input navigates web addresses and searches plain text', () => {
    const cases = new Map([
        ['example.com', 'https://example.com/'],
        ['localhost:5173/page', 'https://localhost:5173/page'],
        ['[::1]', 'https://[::1]/'],
        ['[2001:db8::1]:8080/path', 'https://[2001:db8::1]:8080/path'],
        ['https://example.com/a?q=1', 'https://example.com/a?q=1'],
        ['https://alice@example.com/', 'https://alice@example.com/'],
        ['example.com/account@work', 'https://example.com/account@work'],
        ['alice@example.com', `${DEFAULT_SEARCH_URL}alice%40example.com`],
        ['capybaras wearing hats', `${DEFAULT_SEARCH_URL}capybaras%20wearing%20hats`],
        ['capybaras', `${DEFAULT_SEARCH_URL}capybaras`],
        ['', null]
    ]);
    for (const [input, expected] of cases) {
        assert.equal(resolveBrowserInput(input), expected, input);
        assert.equal(resolveElectronBrowserInput(input), expected, input);
    }

    // A runaway query is truncated into the shared URL bound (16 KiB — the
    // same MAX_URL_LENGTH real sign-in redirects moved), never ignored.
    const longQuery = '🦦 '.repeat(16384);
    for (const resolve of [resolveBrowserInput, resolveElectronBrowserInput]) {
        const result = resolve(longQuery);
        assert.ok(result.startsWith(DEFAULT_SEARCH_URL));
        assert.ok(result.length <= 16384);
        assert.match(new URL(result).searchParams.get('q'), /^(🦦 )+🦦?$/u);
    }
});

test('the core browser keeps the external module window kind as an alias', async (t) => {
    // New windows are stamped with the core kind...
    assert.equal(CORE_BROWSER_WINDOW_KIND, 'core.browser:browser');
    assert.equal(WEB_BROWSER_WINDOW_KIND, CORE_BROWSER_WINDOW_KIND);
    // ...but the id the installable module used must still RESOLVE, or every
    // browser panel a user already placed becomes a dead placeholder. Placed
    // windows record their kind (on the anchor, or in owner-local storage for a
    // private placement), and nothing rewrites those records.
    assert.equal(LEGACY_WEB_BROWSER_WINDOW_KIND, 'ext.web-browser:browser');
    assert.notEqual(LEGACY_WEB_BROWSER_WINDOW_KIND, CORE_BROWSER_WINDOW_KIND);

    globalThis.document = createStubDocument();
    t.after(() => { delete globalThis.document; });
    const { grid, state, ctx } = createFakeGrid();
    await webBrowser.onLoad(grid, ctx);
    t.after(() => webBrowser.onUnload(grid, { reloading: false }));

    for (const kind of [CORE_BROWSER_WINDOW_KIND, LEGACY_WEB_BROWSER_WINDOW_KIND]) {
        assert.equal(state.kinds.has(kind), true, kind);
        // Both resolve to a real panel, not a placeholder.
        const built = state.kinds.get(kind)({ url: 'https://example.com/' }, {});
        assert.equal(typeof built?.content, 'object');
        assert.equal(built.title, 'Web Browser');
    }
});

test('loading the core browser retires the installable module it replaces', async (t) => {
    // Both would register the same window kind and the same `browse` command,
    // and the registries refuse a second owner rather than picking a winner —
    // so leaving the record in place is a correctness problem, not untidiness.
    const { grid, state, ctx } = createFakeGrid();
    state.installed.push({ id: LEGACY_MODULE_ID, url: '/modules/web-browser.js' });
    await webBrowser.onLoad(grid, ctx);
    t.after(() => webBrowser.onUnload(grid, { reloading: false }));
    // The retirement is deliberately not awaited into the load path.
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(state.uninstalled, [LEGACY_MODULE_ID]);

    // Nothing to migrate is the common case and must stay silent.
    const fresh = createFakeGrid();
    await webBrowser.onLoad(fresh.grid, fresh.ctx);
    t.after(() => webBrowser.onUnload(fresh.grid, { reloading: false }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(fresh.state.uninstalled, []);
});

test('a storage failure while retiring the old module still leaves browsing usable', async (t) => {
    const { grid, state, ctx } = createFakeGrid();
    state.installed.push({ id: LEGACY_MODULE_ID, url: '/modules/web-browser.js' });
    grid.modules.uninstall = async () => { throw new Error('storage is read-only'); };
    await webBrowser.onLoad(grid, ctx);
    t.after(() => webBrowser.onUnload(grid, { reloading: false }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    // The command and the window kind are still registered.
    assert.equal(state.commands.has('browse'), true);
    assert.equal(state.kinds.has(CORE_BROWSER_WINDOW_KIND), true);
});

test('panel content embeds a hardened iframe at the requested URL', () => {
    const doc = createStubDocument();
    const container = buildBrowserPanelContent({ url: 'example.com' }, doc);
    const frameHost = container.children[1];
    const iframe = frameHost.children[0];
    assert.equal(iframe.tag, 'iframe');
    assert.equal(iframe.src, 'https://example.com/');
    assert.equal(iframe.referrerPolicy, 'no-referrer');
    assert.equal(iframe.attributes.get('sandbox'), 'allow-scripts allow-forms');
    assert.equal(iframe.attributes.get('credentialless'), '');

    // Without a usable URL the panel stays on its empty address bar; no
    // remote start page reliably allows cross-origin framing.
    for (const params of [{}, { url: 'javascript:alert(1)' }]) {
        const blank = buildBrowserPanelContent(params, doc);
        assert.equal(blank.children[1].children[0].src, undefined);
        assert.equal(blank.children[0].children[0].value, undefined);
    }
});

test('the iframe fallback opens searches in a top-level browser tab', () => {
    const doc = createStubDocument();
    const opened = [];
    const container = buildBrowserPanelContent(
        { url: 'example.com' },
        doc,
        { openSearch: (url) => opened.push(url) }
    );
    const [bar, frameHost] = container.children;
    const [address, go] = bar.children;
    const iframe = frameHost.children[0];

    address.value = 'river otters';
    go.listeners.get('click')();

    assert.deepEqual(opened, [`${DEFAULT_SEARCH_URL}river%20otters`]);
    assert.equal(address.value, 'river otters');
    assert.equal(iframe.src, 'https://example.com/',
        'the unframeable search page never replaces the working iframe');
});

test('placed browser panels are owner-only and never publish the browsed address', async (t) => {
    globalThis.document = createStubDocument();
    t.after(() => { delete globalThis.document; });

    const { grid, ctx, state } = createFakeGrid();
    let currentKey = 'me-key';
    const realGet = grid.modules.get;
    grid.modules.get = (id) => (id === 'core.users'
        ? { api: { getCurrentUser: () => (currentKey ? { publicKey: currentKey } : null) } }
        : realGet(id));

    await webBrowser.onLoad(grid, ctx);
    const builder = state.kinds.get(WEB_BROWSER_WINDOW_KIND);

    // Placing serializes `params` onto the anchor unless the placement is
    // private, and for this kind `params` is the address being browsed.
    await webBrowser.api.open('example.com');
    assert.equal(state.windows.at(-1).privatePlacement, true);

    // A window with no anchor yet (a fresh desktop panel) always builds.
    assert.ok(builder({ url: 'https://example.com/' }, {}));

    const mine = builder({ url: 'https://example.com/' }, { entity: { data: { owner: 'me-key' } } });
    assert.ok(mine, 'our own anchor is adopted');
    assert.equal(mine.privatePlacement, true);

    // A peer's anchor is refused. Anchors replicate and persist into saved
    // spaces, so without this any peer could point our browser at their URL.
    assert.equal(
        builder({ url: 'https://evil.example/' }, { entity: { data: { owner: 'peer-key' } } }),
        null
    );

    // Fail closed when there is no identity to compare against.
    currentKey = null;
    assert.equal(builder({}, { entity: { data: { owner: 'me-key' } } }), null);

    webBrowser.onUnload(grid, {});
});

test('local addresses go to a desktop window, which is the surface that can open them', async (t) => {
    globalThis.document = createStubDocument();
    const opened = [];
    globalThis.gridDesktop = {
        async openBrowserWindow(url) { opened.push(url); return { id: 7, url }; },
        async closeBrowserWindow() { return { closed: true }; },
        // The panel bridge being present is what makes a panel a real browsing
        // session, and what makes loopback unreachable from one.
        browserPanel: { mount() {}, create() {}, command() {}, destroy() {}, onState() {} }
    };
    t.after(() => {
        delete globalThis.document;
        delete globalThis.gridDesktop;
    });

    const { grid, ctx, state } = createFakeGrid();
    await webBrowser.onLoad(grid, ctx);

    for (const local of [
        'localhost:5173', 'http://127.0.0.1:8080/', 'http://[::1]/', 'http://0.0.0.0:9000/'
    ]) {
        assert.equal(isLoopbackWebUrl(local), true, local);
    }
    for (const remote of ['example.com', 'https://github.com/', 'http://127.0.0.1.nip.io/']) {
        assert.equal(isLoopbackWebUrl(remote), false, remote);
    }

    // A panel session cancels every loopback request, so minting a panel here
    // would leave a blank window with no explanation.
    const result = await webBrowser.api.open('localhost:5173');
    assert.equal(result.desktop, true);
    assert.equal(result.redirectedFromPanel, true);
    assert.deepEqual(opened, ['https://localhost:5173/']);
    assert.equal(state.windows.length, 0, 'no panel was created');

    // Asking for a panel explicitly gets a reason rather than a blank panel.
    await assert.rejects(
        () => webBrowser.api.open('http://127.0.0.1:8080/', { mode: 'panel' }),
        /desktop browser window/
    );

    // Ordinary addresses still open as panels.
    await webBrowser.api.open('example.com');
    assert.equal(state.windows.length, 1);

    webBrowser.onUnload(grid, {});
});

test('module opens managed panels without the desktop bridge', async (t) => {
    globalThis.document = createStubDocument();
    t.after(() => { delete globalThis.document; });

    const { grid, ctx, state } = createFakeGrid();
    await webBrowser.onLoad(grid, ctx);
    assert.equal(state.kinds.has(WEB_BROWSER_WINDOW_KIND), true);
    assert.equal(state.helpPages.length, 1);
    assert.equal(hasDesktopBrowserBridge(), false);

    const browse = state.commands.get('browse');
    assert.ok(browse);
    await browse.callback(['example.com']);
    assert.equal(state.windows.length, 1);
    assert.equal(state.windows[0].kind, WEB_BROWSER_WINDOW_KIND);
    assert.deepEqual(state.windows[0].params, { url: 'https://example.com/' });

    await browse.callback(['javascript:alert(1)']);
    assert.equal(state.windows.length, 1, 'rejected URL opens nothing');

    // No address opens an empty panel instead of a frame-blocked start page.
    await browse.callback([]);
    assert.equal(state.windows.length, 2);
    assert.deepEqual(state.windows[1].params, {});
    assert.match(state.logs.at(-1).message, /empty browser panel/);

    webBrowser.onUnload(grid, {});
});

test('plain browse opens a managed Grid window even with the desktop bridge', async (t) => {
    globalThis.document = createStubDocument();
    globalThis.gridDesktop = {
        async openBrowserWindow() { throw new Error('panel-first browse must not reach the bridge'); },
        async closeBrowserWindow() { return { closed: true }; }
    };
    t.after(() => {
        delete globalThis.document;
        delete globalThis.gridDesktop;
    });

    const { grid, ctx, state } = createFakeGrid();
    await webBrowser.onLoad(grid, ctx);
    assert.equal(hasDesktopBrowserBridge(), true);

    const opened = await webBrowser.api.open('example.com');
    assert.deepEqual(opened, { desktop: false, url: 'https://example.com/' });
    assert.equal(state.windows.length, 1);
    assert.equal(state.windows[0].kind, WEB_BROWSER_WINDOW_KIND);
    assert.deepEqual(state.windows[0].params, { url: 'https://example.com/' });

    // `browse <url>` and the explicit `browse panel <url>` route the same way.
    const browse = state.commands.get('browse');
    await browse.callback(['example.org']);
    await browse.callback(['panel', 'example.net']);
    assert.equal(state.windows.length, 3);
    assert.deepEqual(state.windows[1].params, { url: 'https://example.org/' });
    assert.deepEqual(state.windows[2].params, { url: 'https://example.net/' });

    webBrowser.onUnload(grid, {});
});

test('auto mode falls back to a desktop window only when core.ui cannot build one', async (t) => {
    const opened = [];
    globalThis.gridDesktop = {
        async openBrowserWindow(url) { opened.push(url); return { id: 9, url }; },
        async closeBrowserWindow() { return { closed: true }; }
    };
    t.after(() => { delete globalThis.gridDesktop; });

    const { grid, ctx } = createFakeGrid();
    await webBrowser.onLoad(grid, ctx);

    // Simulate core.ui hot-swapping away mid-session.
    const realGet = grid.modules.get;
    grid.modules.get = (id) => (id === 'core.ui' ? null : realGet(id));

    const result = await webBrowser.api.open('example.com');
    assert.deepEqual(result, { desktop: true, url: 'https://example.com/', id: 9 });
    assert.deepEqual(opened, ['https://example.com/']);

    await assert.rejects(
        () => webBrowser.api.open('example.com', { mode: 'panel' }),
        /core\.ui/
    );

    grid.modules.get = realGet;
    webBrowser.onUnload(grid, {});
});

test('window mode without the desktop bridge fails instead of degrading', async (t) => {
    globalThis.document = createStubDocument();
    t.after(() => { delete globalThis.document; });

    const { grid, ctx, state } = createFakeGrid();
    await webBrowser.onLoad(grid, ctx);
    assert.equal(hasDesktopBrowserBridge(), false);

    await assert.rejects(
        () => webBrowser.api.open('example.com', { mode: 'window' }),
        /desktop app/
    );
    assert.equal(state.windows.length, 0);

    const browse = state.commands.get('browse');
    await browse.callback(['window', 'example.com']);
    assert.equal(state.windows.length, 0);
    assert.match(state.logs.at(-1).message, /Could not open/);

    webBrowser.onUnload(grid, {});
});

test('module spawns and tracks desktop windows through the bridge', async (t) => {
    const opened = [];
    const closed = [];
    let nextId = 1;
    globalThis.gridDesktop = {
        async openBrowserWindow(url, options = {}) {
            opened.push({ url, options });
            return { id: nextId++, url };
        },
        async closeBrowserWindow(id) {
            closed.push(id);
            return { closed: true };
        }
    };
    t.after(() => { delete globalThis.gridDesktop; });

    const { grid, ctx } = createFakeGrid();
    await webBrowser.onLoad(grid, ctx);
    assert.equal(hasDesktopBrowserBridge(), true);

    const first = await webBrowser.api.open('example.com', { mode: 'window' });
    assert.deepEqual(first, { desktop: true, url: 'https://example.com/', id: 1 });
    await webBrowser.api.open('http://localhost:312/index.html', { mode: 'window' });
    await webBrowser.api.open(null, { mode: 'window' });
    assert.deepEqual(opened, [
        { url: 'https://example.com/', options: { restore: false } },
        { url: 'http://localhost:312/index.html', options: { restore: false } },
        { url: DEFAULT_START_URL, options: { restore: true } }
    ]);

    await assert.rejects(() => webBrowser.api.open('file:///etc/passwd'), /http\(s\)/);

    // A hot reload keeps tracking the still-open desktop windows...
    const carried = webBrowser.onUnload(grid, { reloading: true });
    assert.deepEqual(carried.desktopWindowIds.sort(), [1, 2, 3]);
    const reload = createFakeGrid();
    reload.ctx.previousState = carried;
    await webBrowser.onLoad(reload.grid, reload.ctx);

    // ...and a real unload closes them.
    webBrowser.onUnload(reload.grid, {});
    assert.deepEqual(closed.sort(), [1, 2, 3]);
});

test('panel zoom is stored per host, profile-scoped, and bounded', () => {
    const documents = new Map();
    const grid = {
        modules: {
            get: (id) => (id === 'core.storage'
                ? {
                    api: {
                        get: (key, fallback) => (documents.has(key) ? documents.get(key) : fallback),
                        set: (key, value) => { documents.set(key, value); return true; }
                    }
                }
                : null)
        }
    };

    // Levels are exponents of 1.2, so 0 is 100% — the same scale Chromium uses.
    assert.equal(formatZoomPercent(0), 100);
    assert.equal(formatZoomPercent(PANEL_MAX_ZOOM_LEVEL), 500);
    assert.equal(formatZoomPercent(PANEL_MIN_ZOOM_LEVEL), 25);
    // Clamped, never rejected: a stored value from another build must degrade.
    assert.equal(clampPanelZoom(1000), PANEL_MAX_ZOOM_LEVEL);
    assert.equal(clampPanelZoom(-1000), PANEL_MIN_ZOOM_LEVEL);
    assert.equal(clampPanelZoom('nope'), 0);
    assert.equal(clampPanelZoom(undefined), 0);

    // Keyed by host alone — no scheme, no port — matching Chromium's own map, so
    // the two never disagree within a session.
    assert.equal(hostOfPanelUrl('https://example.com/a/b'), 'example.com');
    assert.equal(hostOfPanelUrl('http://example.com:8080/'), 'example.com');
    // '' is what main sends for anything that is not http(s), including
    // about:blank.
    assert.equal(hostOfPanelUrl(''), null);
    assert.equal(hostOfPanelUrl('nullblank'), null);
    assert.equal(hostOfPanelUrl(undefined), null);

    assert.equal(readHostZoom('example.com', grid), null);
    assert.equal(rememberHostZoom('example.com', 2, grid), true);
    assert.equal(readHostZoom('example.com', grid), 2);
    // Port and scheme do not create a second entry.
    assert.equal(readHostZoom(hostOfPanelUrl('http://example.com:9000/x'), grid), 2);

    // 100% is stored like any other level. It used to be removed as "the
    // default", which stopped meaning that once Settings could set a default
    // zoom: a missing entry now means "use that default", so deleting would
    // make 100% the one level a site could never be pinned at.
    assert.equal(rememberHostZoom('example.com', 0, grid), true);
    assert.equal(readHostZoom('example.com', grid), 0);
    assert.deepEqual(documents.get(PANEL_ZOOM_KEY), { 'example.com': 0 });

    // Bounded: this is user-driven growth in localStorage.
    for (let index = 0; index < 260; index++) {
        rememberHostZoom(`host-${index}.example`, 1, grid);
    }
    const map = documents.get(PANEL_ZOOM_KEY);
    assert.equal(Object.keys(map).length, 200);
    // The oldest writes are the ones dropped.
    assert.equal(Object.hasOwn(map, 'host-0.example'), false);
    assert.equal(Object.hasOwn(map, 'host-259.example'), true);

    // No storage module (core.storage disabled, or a plain browser without it)
    // degrades to "no memory" rather than throwing.
    const bare = { modules: { get: () => null } };
    assert.equal(readHostZoom('example.com', bare), null);
    assert.equal(rememberHostZoom('example.com', 2, bare), false);
});

test('B toggles the desktop browser panel and leaves placed ones alone', async (t) => {
    globalThis.document = createStubDocument();
    t.after(() => { delete globalThis.document; });
    const { grid, state, ctx } = createFakeGrid();
    await webBrowser.onLoad(grid, ctx);
    t.after(() => webBrowser.onUnload(grid, { reloading: false }));

    // Registered as a default binding, so a user who rebound B keeps their choice.
    assert.equal(state.bindings.get('KeyB'), 'toggleBrowser');
    const fire = state.actions.get('toggleBrowser');
    assert.equal(typeof fire, 'function');

    // Nothing open: the key opens a panel.
    fire();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(state.windows.length, 1);
    assert.equal(state.windows[0].kind, CORE_BROWSER_WINDOW_KIND);

    const makeWindow = (over = {}) => ({
        kind: CORE_BROWSER_WINDOW_KIND,
        entityId: null,
        minimized: false,
        el: { style: { zIndex: '10' } },
        closed: 0,
        activated: 0,
        minimizedCount: 0,
        restored: 0,
        close() { this.closed++; },
        activate() { this.activated++; },
        minimize() { this.minimizedCount++; this.minimized = true; },
        restore() { this.restored++; this.minimized = false; },
        ...over
    });

    // An open desktop panel is HIDDEN rather than closed: a guest belongs to its
    // DOM element, so closing the window would reload every tab on the way back.
    const desktop = makeWindow();
    state.managedWindows.add(desktop);
    fire();
    assert.equal(desktop.minimizedCount, 1);
    assert.equal(desktop.closed, 0, 'the pages are kept, not discarded');
    assert.equal(state.windows.length, 1, 'no second panel was opened');

    // And the next press brings the same panel back, still loaded.
    fire();
    assert.equal(desktop.restored, 1);
    assert.equal(desktop.closed, 0);
    assert.equal(state.windows.length, 1);
    state.managedWindows.delete(desktop);

    // A panel PLACED in the world is not the desktop copy, so B opens a fresh
    // desktop panel and leaves the placed one where the user put it.
    const placed = makeWindow({ entityId: 'anchor-1' });
    state.managedWindows.add(placed);
    fire();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(placed.closed, 0);
    assert.equal(placed.activated, 0);
    assert.equal(state.windows.length, 2);
    state.managedWindows.delete(placed);

    // With several desktop panels the key acts on the topmost, so it operates on
    // the one the user is actually looking at.
    const lower = makeWindow({ el: { style: { zIndex: '5' } } });
    const upper = makeWindow({ el: { style: { zIndex: '42' } } });
    state.managedWindows.add(lower);
    state.managedWindows.add(upper);
    fire();
    assert.equal(upper.minimizedCount, 1);
    assert.equal(lower.minimizedCount, 0);
    state.managedWindows.clear();

    // A panel placed by the OLD external module carries the legacy kind and must
    // still be recognised.
    const legacy = makeWindow({ kind: LEGACY_WEB_BROWSER_WINDOW_KIND });
    state.managedWindows.add(legacy);
    fire();
    assert.equal(legacy.minimizedCount, 1);

    // The handler is removed on unload, so a reload cannot leave two listeners
    // opening two panels for one keypress.
    webBrowser.onUnload(grid, { reloading: false });
    for (const dispose of ctx.used) {
        if (typeof dispose === 'function') dispose();
    }
    assert.equal(state.actions.has('toggleBrowser'), false);
});

// ---------------------------------------------------------------------------
// What the browser remembers, and the tabbed panel chrome that drives it
// ---------------------------------------------------------------------------

// A localStorage-shaped core.storage, matching the zoom test's stub plus the
// remove() the versioned records use.
function createStorageGrid() {
    const documents = new Map();
    const grid = {
        modules: {
            get: (id) => (id === 'core.storage'
                ? {
                    api: {
                        get: (key, fallback) => (documents.has(key) ? documents.get(key) : fallback),
                        set: (key, value) => { documents.set(key, value); return true; },
                        remove: (key) => { documents.delete(key); return true; }
                    }
                }
                : null)
        }
    };
    return { grid, documents };
}

test('the home page is stored per profile, validated, and resettable', () => {
    const { grid, documents } = createStorageGrid();
    // Nothing set: callers fall back to the default rather than reading a null.
    assert.equal(readHomeUrl(grid), null);

    assert.equal(writeHomeUrl('example.com/start', grid), true);
    assert.equal(readHomeUrl(grid), 'https://example.com/start');
    assert.equal(documents.get(PANEL_HOME_KEY).version, 1);

    // Only addresses a panel could actually open.
    for (const hostile of ['javascript:alert(1)', 'file:///etc/passwd', '', '   ', null]) {
        writeHomeUrl(hostile, grid);
        assert.equal(readHomeUrl(grid), null, String(hostile));
        writeHomeUrl('https://example.com/start', grid);
    }
    // Clearing goes back to the default rather than storing an empty home.
    writeHomeUrl(null, grid);
    assert.equal(readHomeUrl(grid), null);
    assert.equal(documents.has(PANEL_HOME_KEY), false);

    // A record from another version is ignored rather than half-read.
    documents.set(PANEL_HOME_KEY, { version: 99, url: 'https://evil.example/' });
    assert.equal(readHomeUrl(grid), null);

    const bare = { modules: { get: () => null } };
    assert.equal(readHomeUrl(bare), null);
    assert.equal(writeHomeUrl('https://example.com/', bare), false);
});

test('browsing history is capped, deduped, and kept out of everything replicated', () => {
    const { grid, documents } = createStorageGrid();
    assert.deepEqual(readBrowsingHistory(grid), []);

    recordBrowsingHistory({ url: 'https://a.example/one', title: 'One' }, grid);
    recordBrowsingHistory({ url: 'https://b.example/two', title: 'Two' }, grid);
    // Newest first, which is the order the panel lists them in.
    assert.deepEqual(readBrowsingHistory(grid).map((e) => e.url),
        ['https://b.example/two', 'https://a.example/one']);

    // A panel pushes state on every loading toggle and in-page navigation, so
    // the same address twice in a row must not grow the record...
    assert.equal(recordBrowsingHistory({ url: 'https://b.example/two', title: 'Two' }, grid), false);
    assert.equal(readBrowsingHistory(grid).length, 2);
    // ...but a title that arrives after the navigation still lands.
    recordBrowsingHistory({ url: 'https://c.example/', title: '' }, grid);
    recordBrowsingHistory({ url: 'https://c.example/', title: 'Titled later' }, grid);
    assert.equal(readBrowsingHistory(grid)[0].title, 'Titled later');
    assert.equal(readBrowsingHistory(grid).length, 3);

    // One entry per address, ordered by when it was last seen. Two tabs push
    // state at once, so a title can arrive after another tab has already
    // reported something else — the entry it belongs to must still get it.
    recordBrowsingHistory({ url: 'https://d.example/', title: '' }, grid);
    recordBrowsingHistory({ url: 'https://other.example/', title: 'Other tab' }, grid);
    recordBrowsingHistory({ url: 'https://d.example/', title: 'Arrived late' }, grid);
    const withTitle = readBrowsingHistory(grid);
    assert.equal(withTitle[0].url, 'https://d.example/');
    assert.equal(withTitle[0].title, 'Arrived late');
    assert.equal(withTitle.filter((e) => e.url === 'https://d.example/').length, 1);
    // Revisiting moves an address to the front instead of duplicating it, and a
    // visit with no title of its own keeps the one already learned.
    recordBrowsingHistory({ url: 'https://a.example/one', title: '' }, grid);
    const revisited = readBrowsingHistory(grid);
    assert.equal(revisited[0].url, 'https://a.example/one');
    assert.equal(revisited[0].title, 'One');
    assert.equal(revisited.filter((e) => e.url === 'https://a.example/one').length, 1);

    // Unusable addresses never enter the record.
    for (const hostile of ['javascript:alert(1)', 'file:///etc/passwd', null, undefined]) {
        assert.equal(recordBrowsingHistory({ url: hostile }, grid), false, String(hostile));
    }
    // Page-controlled titles are bounded.
    recordBrowsingHistory({ url: 'https://long.example/', title: 'x'.repeat(5000) }, grid);
    assert.equal(readBrowsingHistory(grid)[0].title.length, 300);

    for (let i = 0; i < 400; i++) {
        recordBrowsingHistory({ url: `https://n${i}.example/`, title: `n${i}` }, grid);
    }
    const entries = readBrowsingHistory(grid);
    assert.equal(entries.length, 300);
    assert.equal(entries[0].url, 'https://n399.example/');

    for (let i = 0; i < 300; i++) {
        recordBrowsingHistory({
            url: `https://budget-${i}.example/${'x'.repeat(3500)}`,
            title: `budget-${i}`
        }, grid);
    }
    assert.ok(Buffer.byteLength(JSON.stringify(documents.get(PANEL_HISTORY_KEY)), 'utf8')
        <= 512 * 1024);
    assert.ok(readBrowsingHistory(grid).length < 300);

    clearBrowsingHistory(grid);
    assert.deepEqual(readBrowsingHistory(grid), []);
    assert.equal(documents.has(PANEL_HISTORY_KEY), false);
});

test('a panel remembers the pages it had open, per profile and per anchor', () => {
    const { grid, documents } = createStorageGrid();
    assert.equal(readPanelSession(grid), null);

    writePanelSession({ tabs: ['https://a.example/', 'b.example'], activeIndex: 1 }, grid);
    assert.deepEqual(readPanelSession(grid),
        { tabs: ['https://a.example/', 'https://b.example/'], activeIndex: 1 });
    assert.equal(documents.get(PANEL_SESSION_KEY).version, 1);

    // A restored session can never exceed what a panel will hold.
    writePanelSession({
        tabs: Array.from({ length: 40 }, (_, i) => `https://n${i}.example/`),
        activeIndex: 39
    }, grid);
    assert.equal(readPanelSession(grid).tabs.length, MAX_PANEL_TABS);
    // An out-of-range active index degrades to the first tab.
    assert.equal(readPanelSession(grid).activeIndex, 0);

    // Closing every tab is a real state to remember: a stale session must not
    // reappear after the user deliberately emptied the panel.
    writePanelSession({ tabs: [], activeIndex: 0 }, grid);
    assert.equal(readPanelSession(grid), null);
    assert.equal(documents.has(PANEL_SESSION_KEY), false);

    // Placed panels are keyed by their anchor, and the record is bounded.
    writePlacedTabs('entity-1', { tabs: ['https://one.example/'], activeIndex: 0 }, grid);
    writePlacedTabs('entity-2', { tabs: ['https://two.example/'], activeIndex: 0 }, grid);
    assert.deepEqual(readPlacedTabs('entity-1', grid),
        { tabs: ['https://one.example/'], activeIndex: 0 });
    assert.equal(readPlacedTabs('nope', grid), null);
    for (let i = 0; i < 40; i++) {
        writePlacedTabs(`bulk-${i}`, { tabs: [`https://b${i}.example/`], activeIndex: 0 }, grid);
    }
    const panels = documents.get(PANEL_PLACED_TABS_KEY).panels;
    assert.equal(Object.keys(panels).length, 32);
    // Oldest-written anchors go first.
    assert.equal(Object.hasOwn(panels, 'entity-1'), false);
    assert.equal(Object.hasOwn(panels, 'bulk-39'), true);

    for (let i = 0; i < 40; i++) {
        writePlacedTabs(`large-${i}`, {
            tabs: Array.from({ length: MAX_PANEL_TABS }, (_, tab) =>
                `https://large-${i}-${tab}.example/${'y'.repeat(3500)}`),
            activeIndex: 0
        }, grid);
    }
    const bounded = documents.get(PANEL_PLACED_TABS_KEY);
    assert.ok(Buffer.byteLength(JSON.stringify(bounded), 'utf8') <= 512 * 1024);
    assert.equal(Object.hasOwn(bounded.panels, 'large-39'), true);
});

// A DOM with the surface buildBrowserGuestContent actually uses. Deliberately
// separate from createStubDocument above, which models the far smaller surface
// the fallback iframe path needs.
// cssText and the individual properties are one store in a real DOM, and the
// panel sets its layout through cssText and then flips single properties — so a
// style object that ignored cssText would report the wrong initial state.
function createFakeStyle() {
    const style = {};
    let text = '';
    Object.defineProperty(style, 'cssText', {
        get: () => text,
        set(value) {
            text = String(value);
            for (const part of text.split(';')) {
                const [name, ...rest] = part.split(':');
                if (!name.trim() || rest.length === 0) continue;
                style[name.trim().replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = rest.join(':').trim();
            }
        }
    });
    return style;
}

class PanelFakeElement {
    constructor(tagName, ownerDocument) {
        this.tagName = String(tagName).toUpperCase();
        this.ownerDocument = ownerDocument;
        this.parentNode = null;
        this.children = [];
        this.style = createFakeStyle();
        this.attributes = new Map();
        this.listeners = new Map();
        this.textContent = '';
        this.title = '';
        this.value = '';
        this.type = '';
        this.disabled = false;
        this.spellcheck = true;
        this.offsetLeft = 0;
        this.offsetTop = 0;
        this.offsetHeight = 30;
    }

    append(...nodes) { for (const node of nodes) this.appendChild(node); }

    appendChild(node) {
        node.parentNode?.removeChild(node);
        this.children.push(node);
        node.parentNode = this;
        return node;
    }

    removeChild(node) {
        const index = this.children.indexOf(node);
        if (index >= 0) this.children.splice(index, 1);
        node.parentNode = null;
        return node;
    }

    replaceChildren(...nodes) {
        for (const child of this.children) child.parentNode = null;
        this.children = [];
        this.append(...nodes);
    }

    remove() { this.parentNode?.removeChild(this); }

    insertBefore(node, reference) {
        node.parentNode?.removeChild(node);
        const index = reference ? this.children.indexOf(reference) : -1;
        if (index === -1) this.children.push(node);
        else this.children.splice(index, 0, node);
        node.parentNode = this;
        return node;
    }

    /** Layout the test assigns, since there is no engine to compute one. */
    getBoundingClientRect() {
        return this._rect || { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 };
    }

    prepend(...nodes) {
        for (const [index, node] of nodes.entries()) {
            node.parentNode?.removeChild(node);
            this.children.splice(index, 0, node);
            node.parentNode = this;
        }
    }

    contains(node) {
        return this === node || this.children.some((child) => child.contains(node));
    }

    setAttribute(name, value) { this.attributes.set(name, String(value)); }
    getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
    addEventListener(type, handler) {
        const list = this.listeners.get(type) || [];
        list.push(handler);
        this.listeners.set(type, list);
    }

    /** Fire a listener the way a user would, and let handlers be async. */
    fire(type, event = {}) {
        const handlers = this.listeners.get(type) || [];
        const results = handlers.map((handler) => handler({
            stopPropagation() {}, preventDefault() {}, button: 0, ...event
        }));
        return Promise.all(results);
    }

    /** Depth-first search over the built chrome, since there is no CSS engine. */
    find(predicate) {
        for (const child of this.children) {
            if (predicate(child)) return child;
            const nested = child.find(predicate);
            if (nested) return nested;
        }
        return null;
    }

    findAll(predicate, hits = []) {
        for (const child of this.children) {
            if (predicate(child)) hits.push(child);
            child.findAll(predicate, hits);
        }
        return hits;
    }

    button(title) { return this.find((node) => node.title === title); }
}

function createPanelDocument() {
    const doc = {
        listeners: new Map(),
        activeElement: null,
        createElement(tag) { return new PanelFakeElement(tag, doc); },
        addEventListener(type, handler) { doc.listeners.set(type, handler); },
        removeEventListener(type) { doc.listeners.delete(type); }
    };
    return doc;
}

// A bridge that records everything and lets a test push main-process state.
function createPanelBridge({ createFails = false, deferCreate = false } = {}) {
    const calls = { created: [], mounted: [], commands: [], destroyed: [], forgotten: [], cleared: 0 };
    const listeners = new Map();
    const openTabListeners = new Map();
    const pageActivatedListeners = new Map();
    const deferred = [];
    let counter = 0;
    const bridge = {
        browserPanel: {
            async create(options) {
                calls.created.push(options);
                if (createFails) throw new Error('Too many browser panels are open');
                const surfaceId = `surface-${++counter}`;
                const surface = { surfaceId, url: options.url || '', persist: options.persist === true };
                if (deferCreate) return new Promise((resolve) => deferred.push(() => resolve(surface)));
                return surface;
            },
            async mount(surfaceId, hostId) { calls.mounted.push({ surfaceId, hostId }); return { mounted: true }; },
            async command(surfaceId, action, payload) {
                calls.commands.push({ surfaceId, action, payload });
                if (action === 'pop-out') {
                    if (bridge.popOutFails) throw new Error('Too many browser windows are open');
                    return { poppedOut: true, id: 7, url: payload?.url || 'https://example.com/' };
                }
                if (action === 'current-url') {
                    return { url: bridge.currentUrl };
                }
                if (action === 'open-window') {
                    if (bridge.openWindowFails) throw new Error('Too many browser windows are open');
                    if (bridge.openWindowReturnsEmpty) return { openedWindow: false };
                    return { openedWindow: true, id: 8, url: payload?.url || 'https://example.com/' };
                }
                return { attached: true };
            },
            async destroy(surfaceId) { calls.destroyed.push(surfaceId); return { destroyed: true }; },
            forget(surfaceId) { calls.forgotten.push(surfaceId); return { forgotten: true }; },
            async clearData() { calls.cleared++; return { cleared: true, reloaded: 0 }; },
            onState(surfaceId, callback) {
                listeners.set(surfaceId, callback);
                return () => listeners.delete(surfaceId);
            },
            onOpenTab(surfaceId, callback) {
                openTabListeners.set(surfaceId, callback);
                return () => openTabListeners.delete(surfaceId);
            },
            onPageActivated(surfaceId, callback) {
                pageActivatedListeners.set(surfaceId, callback);
                return () => pageActivatedListeners.delete(surfaceId);
            }
        },
        calls,
        // What main answers 'current-url' with: the full address, as opposed to
        // the origin+pathname the state channel carries.
        currentUrl: null,
        popOutFails: false,
        openWindowFails: false,
        openWindowReturnsEmpty: false,
        /** Resolve every create() that is waiting, in order. */
        flushCreates() { for (const resolve of deferred.splice(0)) resolve(); },
        /** Push a main-process state object at a surface. */
        push(surfaceId, state) { listeners.get(surfaceId)?.(state); },
        /** Ask the source surface to open a sanitized URL in its panel. */
        openTab(surfaceId, url) { openTabListeners.get(surfaceId)?.(url); },
        /** Report a mouse press inside the out-of-process guest. */
        activatePage(surfaceId) { pageActivatedListeners.get(surfaceId)?.(); },
        surfaces: () => [...listeners.keys()]
    };
    return bridge;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

// Open the toolbar's ⋯ menu and return the entry with this label. The menu is
// rebuilt per open, so callers re-fetch after every click.
async function browserMenuItem(content, label) {
    await content.button('Browser menu').fire('click');
    return content.findAll((node) => node.getAttribute('role') === 'menuitem')
        .find((node) => node.textContent === label) || null;
}

test('a panel opens with tabs, and each tab is its own guest', async (t) => {
    const { grid } = createStorageGrid();
    globalThis.grid = grid;
    t.after(() => { delete globalThis.grid; });
    const doc = createPanelDocument();
    const bridge = createPanelBridge();

    const content = buildBrowserGuestContent({ url: 'https://example.com/' }, doc, bridge);
    await settle();

    // One surface, mounted into a host the preload can find by attribute.
    // Persistence is the default: signing in is expected to stick.
    assert.equal(bridge.calls.created.length, 1);
    assert.deepEqual(bridge.calls.created[0], { url: 'https://example.com/', persist: true });
    assert.equal(bridge.calls.mounted.length, 1);
    const host = content.find((node) => node.getAttribute('data-grid-browser-host'));
    assert.equal(bridge.calls.mounted[0].hostId, host.getAttribute('data-grid-browser-host'));
    // The wheel opt-out is load-bearing for placed panels.
    assert.equal(host.getAttribute('data-grid-window-wheel-control'), 'true');

    // A second tab is a second surface with its own host, and only one is shown.
    const newTab = content.find((node) => node.getAttribute('aria-label') === 'New tab');
    await newTab.fire('click');
    await settle();
    assert.equal(bridge.calls.created.length, 2);
    const hosts = content.findAll((node) => node.getAttribute('data-grid-browser-host'));
    assert.equal(hosts.length, 2);
    assert.deepEqual(hosts.map((node) => node.style.display), ['none', 'block']);

    // Closing a tab releases its guest in main, not just its DOM.
    const closers = content.findAll((node) => node.title === 'Close tab');
    assert.equal(closers.length, 2);
    let closeKeptItsPointer = false;
    await closers[1].fire('pointerdown', {
        stopPropagation() { closeKeptItsPointer = true; }
    });
    assert.equal(closeKeptItsPointer, true,
        'the tab drag handler must not capture a press on its close button');
    await closers[1].fire('click');
    await settle();
    assert.deepEqual(bridge.calls.destroyed, ['surface-2']);
    assert.equal(content.findAll((node) => node.getAttribute('data-grid-browser-host')).length, 1);

    // The panel's open pages are remembered so reopening restores them.
    bridge.push('surface-1', { url: 'https://example.com/page', title: 'Example' });
    await new Promise((resolve) => setTimeout(resolve, 450));
    assert.deepEqual(readPanelSession(grid).tabs, ['https://example.com/page']);
    assert.equal(readBrowsingHistory(grid)[0].title, 'Example');

    await content._gridBrowserPanel.release();
});

test('links that request a new browsing context open as tabs in the same panel', async (t) => {
    const { grid } = createStorageGrid();
    globalThis.grid = grid;
    t.after(() => { delete globalThis.grid; });
    const bridge = createPanelBridge();
    const content = buildBrowserGuestContent(
        { url: 'https://source.example/' },
        createPanelDocument(),
        bridge
    );
    await settle();

    bridge.openTab('surface-1', 'https://target.example/path');
    await settle();
    assert.deepEqual(bridge.calls.created.map((call) => ({
        url: call.url,
        persist: call.persist
    })), [
        { url: 'https://source.example/', persist: true },
        { url: 'https://target.example/path', persist: true }
    ]);
    const hosts = content.findAll((node) => node.getAttribute('data-grid-browser-host'));
    assert.deepEqual(hosts.map((host) => host.style.display), ['none', 'block']);
    assert.equal(content._gridBrowserPanel.tabCount, 2);
    await content._gridBrowserPanel.release();
});

test('an incognito tab is ephemeral and leaves no session, history or zoom record', async (t) => {
    const { grid } = createStorageGrid();
    globalThis.grid = grid;
    t.after(() => { delete globalThis.grid; });
    const doc = createPanelDocument();
    const bridge = createPanelBridge();

    const content = buildBrowserGuestContent({ url: 'https://example.com/' }, doc, bridge);
    await settle();
    assert.equal(bridge.calls.created[0].persist, true);

    // The ⋯ menu opens a tab whose surface is created ephemeral.
    await (await browserMenuItem(content, 'New incognito tab')).fire('click');
    await settle();
    assert.equal(bridge.calls.created.length, 2);
    assert.equal(bridge.calls.created[1].persist, false);

    // Its visits reach neither the session record nor the browsing history.
    bridge.push('surface-1', { url: 'https://example.com/kept', title: 'Kept' });
    bridge.push('surface-2', { url: 'https://secret.example/page', title: 'Secret' });
    await new Promise((resolve) => setTimeout(resolve, 450));
    assert.deepEqual(readPanelSession(grid).tabs, ['https://example.com/kept'],
        'the incognito address must not be restorable');

    // A sign-in page is not restorable either: its flow lived in query-string
    // tokens the panel never stores, so reopening it can only show a dead
    // flow's error page.
    assert.equal(isSignInFlowUrl('https://accounts.google.com/v3/signin/rejected'), true);
    assert.equal(isSignInFlowUrl('https://accounts.youtube.com/accounts/SetSID'), true);
    assert.equal(isSignInFlowUrl('https://www.youtube.com/signin'), false);
    bridge.push('surface-1', { url: 'https://accounts.google.com/v3/signin/identifier', title: 'Sign in' });
    await new Promise((resolve) => setTimeout(resolve, 450));
    assert.equal(readPanelSession(grid), null,
        'a tab parked on a sign-in page leaves no restorable session entry');
    bridge.push('surface-1', { url: 'https://example.com/kept', title: 'Kept' });
    await new Promise((resolve) => setTimeout(resolve, 450));

    assert.equal(readBrowsingHistory(grid).some((entry) => /secret/.test(entry.url)), false,
        'the incognito visit must not enter history');

    // An ephemeral module panel opens every tab incognito, and says so.
    const ephemeral = buildBrowserGuestContent(
        { url: 'https://example.com/', persist: false }, doc, createPanelBridge());
    await settle();
    const chip = ephemeral.find((node) => node.getAttribute?.('role') === 'tab');
    assert.ok(chip.title.startsWith('Incognito tab'),
        'an ephemeral panel tab presents itself as incognito');
    await ephemeral._gridBrowserPanel.release();

    await content._gridBrowserPanel.release();
});

test('right-clicking back or forward walks several pages at once', async (t) => {
    const { grid } = createStorageGrid();
    globalThis.grid = grid;
    t.after(() => { delete globalThis.grid; });
    const bridge = createPanelBridge();
    const content = buildBrowserGuestContent({ url: 'https://example.com/d' },
        createPanelDocument(), bridge);
    await settle();

    // Main reports its own walkable stack, newest step first each way.
    bridge.push('surface-1', {
        url: 'https://example.com/d',
        canGoBack: true,
        canGoForward: true,
        backEntries: [
            { index: 2, url: 'https://example.com/c' },
            { index: 1, url: 'https://example.com/b' },
            { index: 0, url: 'https://example.com/a' }
        ],
        forwardEntries: [{ index: 4, url: 'https://example.com/e' }]
    });

    const back = content.button('Back');
    await back.fire('contextmenu');
    const entries = content.findAll((node) => node.getAttribute('role') === 'menuitem');
    // Host and path, so entries on one site are told apart.
    assert.deepEqual(entries.map((node) => node.textContent), [
        'example.com/c', 'example.com/b', 'example.com/a'
    ]);
    // Choosing the oldest jumps straight there rather than stepping.
    await entries[2].fire('click');
    assert.deepEqual(bridge.calls.commands.at(-1), {
        surfaceId: 'surface-1',
        action: 'go-history',
        payload: { index: 0 }
    });

    await content.button('Forward').fire('contextmenu');
    const forwardEntries = content.findAll((node) => node.getAttribute('role') === 'menuitem');
    assert.deepEqual(forwardEntries.map((node) => node.textContent), ['example.com/e']);

    // Nothing that way, nothing to show — no empty menu.
    bridge.push('surface-1', {
        url: 'https://example.com/a',
        canGoBack: false,
        backEntries: [],
        forwardEntries: []
    });
    await content.button('Back').fire('contextmenu');
    assert.deepEqual(content.findAll((node) => node.getAttribute('role') === 'menuitem'), []);

    await content._gridBrowserPanel.release();
});

test('an unwritable active tab does not reshuffle which tab reopens', async (t) => {
    const { grid } = createStorageGrid();
    globalThis.grid = grid;
    t.after(() => { delete globalThis.grid; });
    const doc = createPanelDocument();
    const bridge = createPanelBridge();
    const content = buildBrowserGuestContent({ url: 'https://first.example/' }, doc, bridge);
    await settle();

    // Two ordinary tabs, then an incognito one on top — so the active tab is
    // one that is never written to the session record.
    await content.button('New tab — right-click for a new incognito tab').fire('click');
    await settle();
    await (await browserMenuItem(content, 'New incognito tab')).fire('click');
    await settle();
    bridge.push('surface-1', { url: 'https://first.example/' });
    bridge.push('surface-2', { url: 'https://second.example/' });
    bridge.push('surface-3', { url: 'https://secret.example/' });
    await new Promise((resolve) => setTimeout(resolve, 450));

    const session = readPanelSession(grid);
    assert.deepEqual(session.tabs, ['https://first.example/', 'https://second.example/']);
    // The nearest restorable tab before the incognito one — NOT index 0, which
    // would mean opening an incognito tab silently moved the user's place.
    assert.equal(session.activeIndex, 1);
    assert.deepEqual(content._gridBrowserPanel.captureSession(), session,
        'the core reload handoff uses the same incognito exclusion and active tab');

    await content._gridBrowserPanel.release();
});

test('clear browsing data asks twice, and only the destructive answer reaches main', async (t) => {
    const { grid } = createStorageGrid();
    globalThis.grid = grid;
    t.after(() => { delete globalThis.grid; });
    const doc = createPanelDocument();
    const bridge = createPanelBridge();
    const content = buildBrowserGuestContent({ url: 'https://example.com/' }, doc, bridge);
    await settle();

    // The menu item opens a confirmation menu rather than clearing anything.
    await (await browserMenuItem(content, 'Clear browsing data…')).fire('click');
    assert.equal(bridge.calls.cleared, 0, 'the first click must not clear');
    const confirm = content.findAll((node) => node.getAttribute('role') === 'menuitem')
        .find((node) => node.textContent === 'Sign out of every site and clear data');
    assert.ok(confirm, 'the confirmation menu is showing');
    await confirm.fire('click');
    await settle();
    assert.equal(bridge.calls.cleared, 1);

    // The polite way out clears nothing.
    await (await browserMenuItem(content, 'Clear browsing data…')).fire('click');
    const keep = content.findAll((node) => node.getAttribute('role') === 'menuitem')
        .find((node) => node.textContent === 'Keep browsing data');
    await keep.fire('click');
    await settle();
    assert.equal(bridge.calls.cleared, 1);

    await content._gridBrowserPanel.release();
});

test('the panel address bar searches text submitted with Enter or Go', async (t) => {
    const { grid } = createStorageGrid();
    globalThis.grid = grid;
    t.after(() => { delete globalThis.grid; });
    const bridge = createPanelBridge();
    const content = buildBrowserGuestContent(
        { url: 'https://example.com/' },
        createPanelDocument(),
        bridge
    );
    await settle();

    const address = content.find((node) =>
        node.placeholder === 'Search or enter a web address');
    address.value = 'red pandas';
    await address.fire('keydown', { key: 'Enter' });
    assert.deepEqual(bridge.calls.commands.at(-1), {
        surfaceId: 'surface-1',
        action: 'navigate',
        payload: { url: `${DEFAULT_SEARCH_URL}red%20pandas` }
    });

    address.value = 'giant otters';
    const go = content.find((node) => node.title === 'Go');
    await go.fire('click');
    assert.deepEqual(bridge.calls.commands.at(-1), {
        surfaceId: 'surface-1',
        action: 'navigate',
        payload: { url: `${DEFAULT_SEARCH_URL}giant%20otters` }
    });

    await content._gridBrowserPanel.release();
});

test('a shared panel is ephemeral and exposes separate sharing and control toggles', async (t) => {
    const { grid } = createStorageGrid();
    globalThis.grid = grid;
    t.after(() => { delete globalThis.grid; });
    const doc = createPanelDocument();
    const bridge = createPanelBridge();
    const shareStates = [];
    const controlStates = [];
    const activeSurfaces = [];
    const content = buildBrowserGuestContent(
        { url: 'https://shared.example/?private=owner-only' },
        doc,
        bridge,
        {
            shared: true,
            shareId: 'share_1234567890abcdef',
            shareGeneration: 'generation_1234567890abcdef',
            onShareEnabledChanged: async (enabled) => {
                shareStates.push(enabled);
                return true;
            },
            onControlChanged: async (enabled) => {
                controlStates.push(enabled);
                return true;
            },
            onActiveSurface: (surfaceId) => activeSurfaces.push(surfaceId)
        }
    );
    await settle();

    assert.deepEqual(bridge.calls.created, [{
        url: 'https://shared.example/?private=owner-only',
        persist: false,
        shared: true,
        shareId: 'share_1234567890abcdef',
        shareGeneration: 'generation_1234567890abcdef'
    }]);
    assert.deepEqual(activeSurfaces, ['surface-1']);
    // The ⋯ menu remains. A shared page cannot mint a private incognito tab,
    // move its authenticated guest into a private jar, or clear other jars.
    // The local owner may explicitly open only the current URL in a fresh
    // desktop window; no shared cookies or device grants cross with it.
    const sharedIncognito = await browserMenuItem(content, 'New incognito tab');
    assert.equal(sharedIncognito.disabled, true);
    const sharedNewWindow = await browserMenuItem(content, 'New window');
    assert.equal(sharedNewWindow.disabled, true,
        'the bare panel builder has no managed-window callback');
    const sharedExternalWindow = await browserMenuItem(content, 'New external window');
    assert.equal(sharedExternalWindow.disabled, false);
    const sharedPopOut = await browserMenuItem(content, 'Move current tab to a browser window');
    assert.equal(sharedPopOut.disabled, true);
    const sharedClear = await browserMenuItem(content, 'Clear browsing data…');
    assert.equal(sharedClear.disabled, true);

    const sharing = content.button('Live browser sharing is on — click to pause');
    await sharing.fire('click');
    assert.deepEqual(shareStates, [false]);
    assert.equal(sharing.textContent, 'Paused');
    await sharing.fire('click');
    assert.deepEqual(shareStates, [false, true]);

    const control = content.button('View only — click to allow remote control');
    await control.fire('click');
    assert.deepEqual(controlStates, [true]);
    assert.equal(control.textContent, 'Control');

    assert.equal(content._gridBrowserPanel.setSharingState({
        shareEnabled: false,
        allowControl: true
    }), true);
    assert.equal(content._gridBrowserPanel.shareEnabled, false);
    assert.equal(content._gridBrowserPanel.allowControl, false,
        'a paused restore cannot retain remote control');
    assert.equal(sharing.textContent, 'Paused');
    assert.equal(control.textContent, 'View');

    assert.equal(content._gridBrowserPanel.setSharingState({
        shareEnabled: true,
        allowControl: true
    }), true);
    assert.equal(content._gridBrowserPanel.shareEnabled, true);
    assert.equal(content._gridBrowserPanel.allowControl, true);
    assert.equal(sharing.textContent, 'LIVE');
    assert.equal(control.textContent, 'Control');

    await content._gridBrowserPanel.release();
    assert.equal(activeSurfaces.at(-1), null);
});

test('a panel restores the pages it had open instead of a blank address bar', async (t) => {
    const { grid } = createStorageGrid();
    globalThis.grid = grid;
    t.after(() => { delete globalThis.grid; });
    const bridge = createPanelBridge();

    const content = buildBrowserGuestContent({}, createPanelDocument(), bridge, {
        restoreTabs: ['https://one.example/', 'https://two.example/', 'https://three.example/'],
        restoreActiveIndex: 2
    });
    await settle();

    assert.deepEqual(bridge.calls.created.map((c) => c.url),
        ['https://three.example/'],
        'only the selected startup tab receives a guest');
    const hosts = content.findAll((node) => node.getAttribute('data-grid-browser-host'));
    // The tab the user was last looking at is the one shown.
    assert.deepEqual(hosts.map((node) => node.style.display), ['none', 'none', 'block']);
    assert.deepEqual(content._gridBrowserPanel.captureSession(), {
        tabs: ['https://one.example/', 'https://two.example/', 'https://three.example/'], activeIndex: 2
    }, 'deferred background tabs are included in the reload handoff');

    // A background tab gets its first guest at the moment the user selects it.
    const chips = content.findAll((node) => node.getAttribute('role') === 'tab');
    await chips[0].fire('click');
    await settle();
    assert.deepEqual(bridge.calls.created.map((c) => c.url),
        ['https://three.example/', 'https://one.example/']);
    assert.deepEqual(hosts.map((node) => node.style.display), ['block', 'none', 'none']);
    await content._gridBrowserPanel.release();
});

test('the browser menu uses a centered zoom scrubber and closes when the page regains focus', async (t) => {
    const { grid } = createStorageGrid();
    globalThis.grid = grid;
    t.after(() => { delete globalThis.grid; });
    const doc = createPanelDocument();
    const bridge = createPanelBridge();
    const content = buildBrowserGuestContent({ url: 'https://example.com/' }, doc, bridge);
    await settle();
    bridge.push('surface-1', { url: 'https://example.com/', zoom: 0 });

    await content.button('Browser menu').fire('click');
    const menu = content.find((node) => node.getAttribute('role') === 'menu'
        && node.getAttribute('aria-label') === 'Browser menu');
    const slider = content.find((node) => node.getAttribute('aria-label') === 'Adjust page zoom');
    assert.ok(menu);
    assert.ok(slider);
    assert.equal(slider.value, '0', 'the relative control starts centered');

    await slider.fire('pointerdown');
    slider.value = '50';
    await slider.fire('input');
    assert.deepEqual(bridge.calls.commands.at(-1), {
        surfaceId: 'surface-1',
        action: 'set-zoom',
        payload: { level: 1 }
    });
    assert.equal(content.find((node) => node.textContent === 'Zoom — 120%') !== null, true);
    await slider.fire('pointerup');
    assert.equal(slider.value, '0', 'the thumb springs back after the scrub');

    const reset = content.find((node) => node.textContent === 'Reset zoom');
    assert.equal(reset.disabled, false);
    await reset.fire('click');
    assert.deepEqual(bridge.calls.commands.at(-1), {
        surfaceId: 'surface-1',
        action: 'set-zoom',
        payload: { level: 0 }
    });
    assert.ok(content.find((node) => node.getAttribute('role') === 'menu'
        && node.getAttribute('aria-label') === 'Browser menu'),
        'zoom controls stay available while they are being used');

    // Guest pointer events do not enter the embedder document, so main reports
    // only the press to the owning surface.
    bridge.activatePage('surface-1');
    assert.equal(content.find((node) => node.getAttribute('role') === 'menu'
        && node.getAttribute('aria-label') === 'Browser menu'), null);
    await content._gridBrowserPanel.release();
});

test('a page in full screen fills the 2D window and Grid keeps the way out', async (t) => {
    const { grid } = createStorageGrid();
    globalThis.grid = grid;
    t.after(() => { delete globalThis.grid; });
    const doc = createPanelDocument();
    const bridge = createPanelBridge();
    const content = buildBrowserGuestContent({ url: 'https://example.com/' }, doc, bridge);
    await settle();

    const chrome = content.children[0];
    assert.equal(chrome.style.display, 'flex');
    const leave = content.button('Leave full screen');
    assert.equal(leave.style.display, 'none');

    bridge.push('surface-1', {
        url: 'https://example.com/', fullscreen: true, fullscreenContained: true
    });

    // Out of the window body and over the title bar, so the page covers the
    // whole 2D window — and no transform is written, which WindowManager reads
    // elsewhere as "this window is placed in the world".
    assert.equal(content.style.position, 'absolute');
    assert.equal(content.style.inset, '0');
    assert.equal(content.style.transform, undefined);
    assert.equal(chrome.style.display, 'none');
    // Grid's own affordance, because the page is covering the panel's chrome.
    assert.equal(leave.style.display, 'block');

    await leave.fire('click');
    assert.deepEqual(bridge.calls.commands.at(-1),
        { surfaceId: 'surface-1', action: 'exit-fullscreen', payload: undefined });

    bridge.push('surface-1', { url: 'https://example.com/', fullscreen: false });
    assert.equal(content.style.position, '');
    assert.equal(chrome.style.display, 'flex');
    assert.equal(leave.style.display, 'none');

    // A page whose full screen was NOT contained says so, because the user is
    // then looking at a page over all of Grid.
    bridge.push('surface-1', {
        url: 'https://example.com/', fullscreen: true, fullscreenContained: false
    });
    const status = chrome.children.at(-1);
    assert.match(status.textContent, /fills the Grid window/);
    await content._gridBrowserPanel.release();
});

test('the home button navigates home and its context menu sets it', async (t) => {
    const { grid } = createStorageGrid();
    globalThis.grid = grid;
    t.after(() => { delete globalThis.grid; });
    const doc = createPanelDocument();
    const bridge = createPanelBridge();
    const content = buildBrowserGuestContent({ url: 'https://example.com/' }, doc, bridge);
    await settle();
    bridge.push('surface-1', { url: 'https://example.com/page', title: 'Example' });

    const home = content.find((node) => /^Home/.test(node.title || ''));
    assert.ok(home, 'the panel has a home button');
    await home.fire('click');
    // No home set yet, so the default start page.
    assert.deepEqual(bridge.calls.commands.at(-1).payload, { url: DEFAULT_START_URL });

    // Right-click offers the home-page actions.
    await home.fire('contextmenu');
    const menu = content.findAll((node) => node.tagName === 'BUTTON'
        && node.textContent === 'Set current page as home');
    assert.equal(menu.length, 1);
    await menu[0].fire('click');
    assert.equal(readHomeUrl(grid), 'https://example.com/page');

    await home.fire('click');
    assert.deepEqual(bridge.calls.commands.at(-1).payload, { url: 'https://example.com/page' });

    // And resetting goes back to the default.
    await home.fire('contextmenu');
    const reset = content.find((node) => node.textContent === 'Use the default home page');
    await reset.fire('click');
    assert.equal(readHomeUrl(grid), null);
    await content._gridBrowserPanel.release();
});

test('history lists visited pages and opens them again', async (t) => {
    const { grid } = createStorageGrid();
    globalThis.grid = grid;
    t.after(() => { delete globalThis.grid; });
    recordBrowsingHistory({ url: 'https://visited.example/page', title: 'Visited' }, grid);
    const bridge = createPanelBridge();
    const content = buildBrowserGuestContent({ url: 'https://example.com/' }, createPanelDocument(), bridge);
    await settle();

    await (await browserMenuItem(content, 'History')).fire('click');
    const row = content.find((node) => node.title === 'https://visited.example/page');
    assert.ok(row, 'the visited page is listed');
    await row.fire('click');
    assert.deepEqual(bridge.calls.commands.at(-1),
        { surfaceId: 'surface-1', action: 'navigate', payload: { url: 'https://visited.example/page' } });

    // Clearing empties the list rather than leaving stale rows on screen.
    // Opening from the menu always re-renders the overlay's rows.
    await (await browserMenuItem(content, 'History')).fire('click');
    const clear = content.button('Clear browsing history');
    await clear.fire('click');
    assert.deepEqual(readBrowsingHistory(grid), []);
    assert.equal(content.find((node) => node.title === 'https://visited.example/page'), null);
    await content._gridBrowserPanel.release();
});

test('New window opens a managed Grid window and keeps the source tab', async (t) => {
    const { grid } = createStorageGrid();
    globalThis.grid = grid;
    t.after(() => { delete globalThis.grid; });
    const bridge = createPanelBridge();
    const opened = [];
    const content = buildBrowserGuestContent(
        { url: 'https://example.com/current' },
        createPanelDocument(),
        bridge,
        {
            onOpenWindow(details) {
                opened.push(details);
                return { desktop: false };
            }
        }
    );
    await settle();
    bridge.push('surface-1', { url: 'https://example.com/current' });
    const address = content.find((node) =>
        node.placeholder === 'Search or enter a web address');
    address.value = 'https://draft.example/not-submitted';

    await (await browserMenuItem(content, 'New window')).fire('click');
    await settle();

    assert.deepEqual(opened, [{ url: 'https://example.com/current' }]);
    assert.deepEqual(bridge.calls.commands, []);
    assert.deepEqual(bridge.calls.destroyed, []);
    assert.deepEqual(bridge.calls.forgotten, []);
    assert.equal(content.findAll((node) => node.getAttribute('data-grid-browser-host')).length, 1);
    await content._gridBrowserPanel.release();
});

test('New external window keeps the source tab and sends the current page', async (t) => {
    const { grid } = createStorageGrid();
    globalThis.grid = grid;
    t.after(() => { delete globalThis.grid; });
    const bridge = createPanelBridge();
    const content = buildBrowserGuestContent(
        { url: 'https://example.com/current' },
        createPanelDocument(),
        bridge
    );
    await settle();
    bridge.push('surface-1', { url: 'https://example.com/current' });
    const address = content.find((node) =>
        node.placeholder === 'Search or enter a web address');
    address.value = 'https://draft.example/not-submitted';

    await (await browserMenuItem(content, 'New external window')).fire('click');
    await settle();

    assert.deepEqual(bridge.calls.commands.at(-1), {
        surfaceId: 'surface-1',
        action: 'open-window',
        payload: { url: 'https://example.com/current' }
    });
    assert.deepEqual(bridge.calls.destroyed, []);
    assert.deepEqual(bridge.calls.forgotten, []);
    assert.equal(content.findAll((node) => node.getAttribute('data-grid-browser-host')).length, 1);

    bridge.openWindowReturnsEmpty = true;
    await (await browserMenuItem(content, 'New external window')).fire('click');
    await settle();
    const status = content.children[0].children.at(-1);
    assert.match(status.textContent, /No external window opened/);
    await content._gridBrowserPanel.release();
});

test('a pop-out that fails keeps the tab instead of emptying the panel', async (t) => {
    const { grid } = createStorageGrid();
    globalThis.grid = grid;
    t.after(() => { delete globalThis.grid; });
    const bridge = createPanelBridge();
    const content = buildBrowserGuestContent({ url: 'https://example.com/' }, createPanelDocument(), bridge);
    await settle();
    bridge.push('surface-1', { url: 'https://example.com/' });

    bridge.popOutFails = true;
    await (await browserMenuItem(content, 'Move current tab to a browser window')).fire('click');
    await settle();
    // The surface is intact — main opens the window before it gives it up — so
    // the tab stays and the panel says what happened.
    assert.deepEqual(bridge.calls.destroyed, []);
    assert.deepEqual(bridge.calls.forgotten, []);
    assert.equal(content.findAll((node) => node.getAttribute('data-grid-browser-host')).length, 1);
    const status = content.children[0].children.at(-1);
    assert.match(status.textContent, /Too many browser windows/);

    // When it works, the tab is handed over: main released the surface, so the
    // bridge is told to drop its side too.
    bridge.popOutFails = false;
    await (await browserMenuItem(content, 'Move current tab to a browser window')).fire('click');
    await settle();
    assert.deepEqual(bridge.calls.forgotten, ['surface-1']);
    // An empty panel with a window handle closes; this one has none, so it opens
    // a fresh tab rather than becoming a white box.
    assert.equal(content.findAll((node) => node.getAttribute('data-grid-browser-host')).length, 1);
    await content._gridBrowserPanel.release();
});

test('the pop-out asks for a page even when the panel never navigated', async (t) => {
    const { grid } = createStorageGrid();
    globalThis.grid = grid;
    t.after(() => { delete globalThis.grid; });
    const bridge = createPanelBridge();
    const content = buildBrowserGuestContent({}, createPanelDocument(), bridge);
    await settle();

    // The case that used to destroy the panel and open nothing: press B, pop
    // the tab out from the ⋯ menu, with the panel still on about:blank.
    await (await browserMenuItem(content, 'Move current tab to a browser window')).fire('click');
    await settle();
    const popOut = bridge.calls.commands.find((call) => call.action === 'pop-out');
    assert.equal(popOut.payload.url, DEFAULT_START_URL);
    await content._gridBrowserPanel.release();
});

test('find on page reaches the main-process search that had no UI at all', async (t) => {
    const { grid } = createStorageGrid();
    globalThis.grid = grid;
    t.after(() => { delete globalThis.grid; });
    const bridge = createPanelBridge();
    const content = buildBrowserGuestContent({ url: 'https://example.com/' }, createPanelDocument(), bridge);
    await settle();
    bridge.push('surface-1', { url: 'https://example.com/' });

    const findRow = content.find((node) => node.placeholder === 'Find on page').parentNode;
    assert.equal(findRow.style.display, 'none', 'closed until asked for');
    await (await browserMenuItem(content, 'Find on page')).fire('click');
    assert.equal(findRow.style.display, 'flex');

    const input = findRow.children[0];
    const count = findRow.children[1];
    input.value = 'example';
    await input.fire('input');
    assert.deepEqual(bridge.calls.commands.at(-1), {
        surfaceId: 'surface-1',
        action: 'find',
        payload: { query: 'example', forward: true, step: false }
    });

    // The match counts come from the guest, through main.
    bridge.push('surface-1', { url: 'https://example.com/', findMatches: 4, findActive: 1 });
    assert.equal(count.textContent, '1/4');
    // Enter walks the matches; Shift+Enter walks them backwards.
    await input.fire('keydown', { key: 'Enter' });
    assert.deepEqual(bridge.calls.commands.at(-1).payload,
        { query: 'example', forward: true, step: true });
    await input.fire('keydown', { key: 'Enter', shiftKey: true });
    assert.deepEqual(bridge.calls.commands.at(-1).payload,
        { query: 'example', forward: false, step: true });

    bridge.push('surface-1', { url: 'https://example.com/', findMatches: 0, findActive: 0 });
    assert.equal(count.textContent, 'No results');
    assert.equal(findRow.children[2].disabled, true, 'nothing to step through');

    // Emptying the box stops the search rather than leaving the page highlighted.
    input.value = '';
    await input.fire('input');
    assert.equal(bridge.calls.commands.at(-1).action, 'stop-find');
    assert.equal(count.textContent, '');

    // Escape closes it, and so does switching tab — a find belongs to its page.
    input.value = 'again';
    await input.fire('keydown', { key: 'Escape' });
    assert.equal(findRow.style.display, 'none');
    await (await browserMenuItem(content, 'Find on page')).fire('click');
    assert.equal(findRow.style.display, 'flex');
    const newTab = content.find((node) => node.getAttribute('aria-label') === 'New tab');
    await newTab.fire('click');
    await settle();
    assert.equal(findRow.style.display, 'none');
    await content._gridBrowserPanel.release();
});

test('a tab closed while its guest is still being created still hands it back', async (t) => {
    const { grid } = createStorageGrid();
    globalThis.grid = grid;
    t.after(() => { delete globalThis.grid; });
    // create() resolves only when the test says so, which is the window where a
    // tab has no surface id yet — and a surface that never attached has no detach
    // time to expire from, so nothing would ever sweep it.
    const bridge = createPanelBridge({ deferCreate: true });
    const content = buildBrowserGuestContent({ url: 'https://example.com/' }, createPanelDocument(), bridge);
    await settle();
    assert.equal(bridge.calls.created.length, 1);
    assert.deepEqual(bridge.calls.destroyed, []);

    const closing = content.findAll((node) => node.title === 'Close tab')[0].fire('click');
    await settle();
    bridge.flushCreates();
    await closing;
    await settle();
    assert.deepEqual(bridge.calls.destroyed, ['surface-1'],
        'the guest is released once its id arrives');

    // The same for the panel being disposed mid-create.
    const second = buildBrowserGuestContent({ url: 'https://example.org/' },
        createPanelDocument(), bridge);
    await settle();
    const releasing = second._gridBrowserPanel.release();
    bridge.flushCreates();
    await releasing;
    assert.ok(bridge.calls.destroyed.includes('surface-3'),
        `released surfaces: ${bridge.calls.destroyed.join(',')}`);
});

test('the remembered active tab counts among the pages that can be restored', async (t) => {
    const { grid } = createStorageGrid();
    globalThis.grid = grid;
    t.after(() => { delete globalThis.grid; });
    const bridge = createPanelBridge();
    // The first tab stays on its empty address bar, so it is not restorable...
    const content = buildBrowserGuestContent({}, createPanelDocument(), bridge);
    await settle();
    const newTab = content.find((node) => node.getAttribute('aria-label') === 'New tab');
    await newTab.fire('click');
    await settle();
    bridge.push('surface-2', { url: 'https://second.example/' });
    await new Promise((resolve) => setTimeout(resolve, 450));

    // ...so the active index must point at the second tab's position among the
    // restorable ones, which is 0, not its position in the full list.
    assert.deepEqual(readPanelSession(grid),
        { tabs: ['https://second.example/'], activeIndex: 0 });
    await content._gridBrowserPanel.release();
});

test('the way out of full screen gets out of the way, unless nothing vouched for it', async (t) => {
    const { grid } = createStorageGrid();
    globalThis.grid = grid;
    t.after(() => { delete globalThis.grid; });
    const bridge = createPanelBridge();
    const content = buildBrowserGuestContent({ url: 'https://example.com/' }, createPanelDocument(), bridge);
    await settle();
    const leave = content.button('Leave full screen');
    const hotspot = content.children[1].children[1];

    // A full screen with a gesture behind it: the button says its piece and then
    // fades, because it sits over the page.
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.after(() => t.mock.timers.reset());
    bridge.push('surface-1', {
        url: 'https://example.com/', fullscreen: true, fullscreenContained: true,
        fullscreenTrusted: true
    });
    assert.equal(leave.style.display, 'block');
    assert.equal(leave.style.opacity, '1');
    t.mock.timers.tick(900);
    assert.equal(leave.style.opacity, '1', 'still readable a moment in');
    t.mock.timers.tick(600);
    assert.equal(leave.style.opacity, '0');
    assert.equal(leave.style.pointerEvents, 'none', 'a faded button must not swallow clicks');

    // Reaching for the corner brings it back. Pointer events over the page never
    // reach this document, so the hotspot is the only thing that can notice.
    await hotspot.fire('pointerenter');
    assert.equal(leave.style.opacity, '1');
    assert.equal(leave.style.pointerEvents, 'auto');
    // Moving away starts the fade over.
    await hotspot.fire('pointerleave');
    t.mock.timers.tick(3000);
    assert.equal(leave.style.opacity, '0');

    // A full screen Grid could not tie to a gesture keeps the button on screen for
    // as long as it lasts: it is the only sign that a page hid the panel's toolbar
    // on its own say-so.
    bridge.push('surface-1', { url: 'https://example.com/', fullscreen: false });
    bridge.push('surface-1', {
        url: 'https://example.com/', fullscreen: true, fullscreenContained: true,
        fullscreenTrusted: false
    });
    assert.equal(leave.style.opacity, '1');
    t.mock.timers.tick(10_000);
    assert.equal(leave.style.opacity, '1', 'nothing vouched for this one, so it stays');
    await content._gridBrowserPanel.release();
});

test('a tab says when it is making noise, and can be silenced from the strip', async (t) => {
    const { grid } = createStorageGrid();
    globalThis.grid = grid;
    t.after(() => { delete globalThis.grid; });
    const bridge = createPanelBridge();
    const content = buildBrowserGuestContent({ url: 'https://example.com/' }, createPanelDocument(), bridge);
    await settle();

    // Silent: nothing to show.
    bridge.push('surface-1', { url: 'https://example.com/', title: 'Quiet' });
    assert.equal(content.button('Mute this tab'), null);

    bridge.push('surface-1', { url: 'https://example.com/', title: 'Loud', audible: true });
    const mute = content.button('Mute this tab');
    assert.ok(mute, 'an audible tab shows a speaker');
    assert.equal(mute.children[0].getAttribute('data-icon'), 'volume');

    let muteKeptItsPointer = false;
    await mute.fire('pointerdown', {
        stopPropagation() { muteKeptItsPointer = true; }
    });
    assert.equal(muteKeptItsPointer, true,
        'the tab drag handler must not capture a press on its mute button');
    await mute.fire('click');
    assert.deepEqual(bridge.calls.commands.at(-1),
        { surfaceId: 'surface-1', action: 'set-muted', payload: { muted: true } });
    // And stays showing while muted, so it can be turned back on.
    const unmute = content.button('Unmute this tab');
    assert.ok(unmute);
    assert.equal(unmute.children[0].getAttribute('data-icon'), 'volumeOff');
    assert.equal(unmute.getAttribute('aria-pressed'), 'true');
    await unmute.fire('click');
    assert.deepEqual(bridge.calls.commands.at(-1),
        { surfaceId: 'surface-1', action: 'set-muted', payload: { muted: false } });

    // Hiding the panel no longer silences it: B hides the panel, and a video should
    // keep playing while it is away.
    const before = bridge.calls.commands.length;
    content._gridBrowserPanel.setVisible(false);
    const sent = bridge.calls.commands.slice(before);
    assert.deepEqual(sent.map((c) => c.action), ['set-visible']);
    assert.deepEqual(sent[0].payload, { visible: false });
    await content._gridBrowserPanel.release();
});

test('a tab context menu can mute, move and close the tab', async (t) => {
    const { grid } = createStorageGrid();
    globalThis.grid = grid;
    t.after(() => { delete globalThis.grid; });
    const doc = createPanelDocument();
    const bridge = createPanelBridge();
    const content = buildBrowserGuestContent({}, doc, bridge, {
        restoreTabs: ['https://one.example/', 'https://two.example/', 'https://three.example/'],
        restoreActiveIndex: 0
    });
    await settle();

    const chrome = content.children[0];
    const strip = chrome.children[0];
    const chips = () => strip.children.filter((node) => node.getAttribute('role') === 'tab');
    const labels = () => chips().map((chip) => chip.children[0].title);

    // A later tab in a horizontally scrolled, narrow strip still opens its
    // fixed-width menu wholly inside the browser chrome.
    chrome.clientWidth = 260;
    strip.offsetLeft = 6;
    strip.scrollLeft = 240;
    chips()[1].offsetLeft = 400;
    await chips()[1].fire('contextmenu');
    const menu = content.find((node) => node.getAttribute('aria-label') === 'Tab options');
    assert.ok(menu);
    assert.equal(menu.style.left, '46px');
    assert.equal(menu.style.maxWidth, 'calc(100% - 8px)');
    const commandCount = bridge.calls.commands.length;
    await content.find((node) => node.textContent === 'Mute tab').fire('click');
    assert.equal(bridge.calls.created.length, 1,
        'muting an unselected restored tab must not load it');
    assert.equal(bridge.calls.commands.length, commandCount,
        'the mute intent is applied when that tab is eventually loaded');
    assert.ok(content.button('Unmute this tab'));

    await chips()[0].fire('contextmenu');
    await content.find((node) => node.textContent === 'Move tab right').fire('click');
    assert.deepEqual(labels(),
        ['https://two.example/', 'https://one.example/', 'https://three.example/']);

    await chips()[1].fire('contextmenu');
    await content.find((node) => node.textContent === 'Close tab').fire('click');
    await settle();
    assert.deepEqual(bridge.calls.destroyed, ['surface-1']);
    assert.deepEqual(labels(), ['https://two.example/', 'https://three.example/']);

    await content._gridBrowserPanel.release();
});

test('tabs can be dragged into a different order, and the order is remembered', async (t) => {
    const { grid } = createStorageGrid();
    globalThis.grid = grid;
    t.after(() => { delete globalThis.grid; });
    const bridge = createPanelBridge();
    const doc = createPanelDocument();
    const content = buildBrowserGuestContent({}, doc, bridge, {
        restoreTabs: ['https://one.example/', 'https://two.example/', 'https://three.example/'],
        restoreActiveIndex: 0
    });
    await settle();

    const strip = content.children[0].children[0];
    const chips = () => strip.children.filter((node) => node.getAttribute('role') === 'tab');
    const labels = () => chips().map((chip) => chip.children[0].title);
    assert.deepEqual(labels(),
        ['https://one.example/', 'https://two.example/', 'https://three.example/']);

    // Give the strip a layout: three 100px chips side by side.
    chips().forEach((chip, index) => {
        chip._rect = { left: index * 100, width: 100, top: 0, height: 24 };
    });

    // Pick up the first tab and drag it past the middle of the third.
    const first = chips()[0];
    await first.fire('pointerdown', { button: 0, clientX: 50, pointerId: 1 });
    // A title/loading update must not replace the element holding the gesture.
    bridge.push('surface-1', {
        url: 'https://one.example/', title: 'One updated', loading: true
    });
    assert.equal(chips()[0], first, 'state updates are deferred until the drag ends');
    // Placed windows can forward a synthetic pointer that cannot be captured,
    // so document-level tracking must complete the drag as well.
    await doc.listeners.get('pointermove')({ clientX: 260, pointerId: 1 });
    assert.deepEqual(labels(),
        ['https://two.example/', 'https://three.example/', 'https://one.example/'],
        'the chip moved without the strip being rebuilt mid-gesture');
    await doc.listeners.get('pointerup')({ pointerId: 1 });

    // The new order is what gets remembered, so reopening restores it.
    await new Promise((resolve) => setTimeout(resolve, 450));
    assert.deepEqual(readPanelSession(grid).tabs,
        ['https://two.example/', 'https://three.example/', 'https://one.example/']);

    // A click without movement is still a click, not a reorder.
    const before = labels();
    const middle = chips()[1];
    middle._rect = { left: 100, width: 100, top: 0, height: 24 };
    await middle.fire('pointerdown', { button: 0, clientX: 150, pointerId: 2 });
    await middle.fire('pointermove', { clientX: 152, pointerId: 2 });
    await middle.fire('pointerup', { pointerId: 2 });
    assert.deepEqual(labels(), before, 'two pixels of slop is not a drag');
    await content._gridBrowserPanel.release();
});

test('a full-screen page leaves the title bar alone, so the window still moves', async (t) => {
    const { grid } = createStorageGrid();
    globalThis.grid = grid;
    t.after(() => { delete globalThis.grid; });
    const doc = createPanelDocument();
    const bridge = createPanelBridge();
    const content = buildBrowserGuestContent({ url: 'https://example.com/' }, doc, bridge);
    await settle();
    // Stand in for the window body the panel is mounted in: its offset inside the
    // window is the title bar's height.
    const body = new PanelFakeElement('div', doc);
    body.offsetTop = 33;
    body.appendChild(content);

    bridge.push('surface-1', {
        url: 'https://example.com/', fullscreen: true, fullscreenContained: true,
        fullscreenTrusted: true
    });
    // Everything below the title bar, and not a pixel of the bar itself: a drag
    // begun inside the panel is taken over by the page, so the bar has to stay
    // reachable for the window to remain movable.
    assert.equal(content.style.position, 'absolute');
    assert.equal(content.style.inset, '0');
    assert.equal(content.style.top, '33px');
    // The insets size it; its own 100% height would otherwise push the page past
    // the bottom of the window by the height of the title bar.
    assert.equal(content.style.height, 'auto');
    assert.equal(content.style.width, 'auto');

    bridge.push('surface-1', { url: 'https://example.com/', fullscreen: false });
    assert.equal(content.style.top, '');
    assert.equal(content.style.position, '');
    assert.equal(content.style.height, '100%', 'and it fills the body again');
    await content._gridBrowserPanel.release();
});

// ---------------------------------------------------------------------------
// Bookmarks and browser settings
// ---------------------------------------------------------------------------

test('bookmarks are one entry per address, ordered by hand, and kept private', () => {
    const { grid, documents } = createStorageGrid();
    globalThis.grid = grid;
    assert.deepEqual(readBookmarks(grid), []);

    assert.equal(addBookmark({ url: 'example.com/one', title: 'One' }, grid), true);
    assert.equal(addBookmark({ url: 'https://b.example/two', title: 'Two' }, grid), true);
    // New bookmarks go to the END, so the bar grows rightward.
    assert.deepEqual(readBookmarks(grid).map((entry) => entry.url),
        ['https://example.com/one', 'https://b.example/two']);
    assert.equal(documents.get(PANEL_BOOKMARKS_KEY).version, 1);
    assert.equal(isBookmarked('https://example.com/one', grid), true);
    assert.equal(isBookmarked('https://example.com/other', grid), false);

    // Bookmarking the same address again is not a second entry, and never
    // overwrites a name the user typed with the page's own title.
    renameBookmark('https://example.com/one', 'My name', grid);
    assert.equal(addBookmark({ url: 'https://example.com/one', title: 'Page title' }, grid), false);
    assert.equal(readBookmarks(grid).length, 2);
    assert.equal(readBookmarks(grid)[0].title, 'My name');
    // A title does fill in an entry that never had one.
    addBookmark({ url: 'https://c.example/', title: '' }, grid);
    assert.equal(addBookmark({ url: 'https://c.example/', title: 'Arrived later' }, grid), true);
    assert.equal(readBookmarks(grid)[2].title, 'Arrived later');

    // Reordering is what the bar reads.
    assert.equal(moveBookmark('https://c.example/', -2, grid), true);
    assert.deepEqual(readBookmarks(grid).map((entry) => entry.url),
        ['https://c.example/', 'https://example.com/one', 'https://b.example/two']);
    assert.equal(moveBookmark('https://c.example/', -1, grid), false, 'already leftmost');
    assert.equal(moveBookmark('https://nothing.example/', 1, grid), false);

    // An empty name goes back to showing the host, and a long one is bounded.
    renameBookmark('https://c.example/', '   ', grid);
    assert.equal(readBookmarks(grid)[0].title, '');
    renameBookmark('https://c.example/', 'x'.repeat(5000), grid);
    assert.equal(readBookmarks(grid)[0].title.length, 300);

    assert.equal(removeBookmark('https://c.example/', grid), true);
    assert.equal(removeBookmark('https://c.example/', grid), false);
    assert.equal(readBookmarks(grid).length, 2);

    // Nothing that is not a web address can ever become a bookmark.
    for (const hostile of ['javascript:alert(1)', 'file:///etc/passwd', '', '   ', null, 42]) {
        assert.equal(addBookmark({ url: hostile }, grid), false, String(hostile));
    }
    // A record hand-edited to hold duplicates or junk reads as neither.
    documents.set(PANEL_BOOKMARKS_KEY, {
        version: 1,
        entries: [
            { url: 'https://dupe.example/' },
            { url: 'https://dupe.example/' },
            { url: 'file:///etc/passwd' },
            'not an object'
        ]
    });
    assert.deepEqual(readBookmarks(grid).map((entry) => entry.url), ['https://dupe.example/']);
    // A record from another version is ignored rather than half-read.
    documents.set(PANEL_BOOKMARKS_KEY, { version: 99, entries: [{ url: 'https://evil.example/' }] });
    assert.deepEqual(readBookmarks(grid), []);

    clearBookmarks(grid);
    assert.equal(documents.has(PANEL_BOOKMARKS_KEY), false);
    delete globalThis.grid;
});

test('the bookmark cap refuses the next one rather than dropping an old one', () => {
    const { grid } = createStorageGrid();
    for (let index = 0; index < MAX_BOOKMARKS; index += 1) {
        assert.equal(addBookmark({ url: `https://n${index}.example/` }, grid), true);
    }
    assert.equal(readBookmarks(grid).length, MAX_BOOKMARKS);
    assert.equal(addBookmark({ url: 'https://over.example/' }, grid), false);
    // The first bookmark — the one furthest left on the bar — is still there.
    assert.equal(readBookmarks(grid)[0].url, 'https://n0.example/');
    assert.equal(isBookmarked('https://over.example/', grid), false);
});

test('settings read complete, reject unknown values, and merge one field at a time', () => {
    const { grid, documents } = createStorageGrid();
    assert.deepEqual(readBrowserSettings(grid), { ...DEFAULT_BROWSER_SETTINGS });

    writeBrowserSettings({ startup: 'home', saveHistory: false }, grid);
    assert.equal(readBrowserSettings(grid).startup, 'home');
    assert.equal(readBrowserSettings(grid).saveHistory, false);
    // Everything not named keeps its value.
    assert.equal(readBrowserSettings(grid).bookmarksBar, DEFAULT_BROWSER_SETTINGS.bookmarksBar);
    writeBrowserSettings({ bookmarksBar: BOOKMARKS_BAR_MODES[1] }, grid);
    assert.equal(readBrowserSettings(grid).startup, 'home', 'the earlier choice survives');

    // A hand-edited or corrupted record can only ever fall back to a default.
    documents.set(PANEL_SETTINGS_KEY, {
        version: 1,
        startup: 'whatever',
        newTab: 7,
        searchEngine: 'evil',
        searchUrl: 'javascript:alert(1)',
        bookmarksBar: null,
        defaultZoom: 'lots',
        saveHistory: 'yes'
    });
    assert.deepEqual(readBrowserSettings(grid), { ...DEFAULT_BROWSER_SETTINGS });
    documents.set(PANEL_SETTINGS_KEY, { version: 99, startup: 'home' });
    assert.deepEqual(readBrowserSettings(grid), { ...DEFAULT_BROWSER_SETTINGS });

    // Zoom is clamped to the same range the panel's own controls use.
    writeBrowserSettings({ defaultZoom: 999 }, grid);
    assert.equal(readBrowserSettings(grid).defaultZoom, PANEL_MAX_ZOOM_LEVEL);
    writeBrowserSettings({ defaultZoom: -999 }, grid);
    assert.equal(readBrowserSettings(grid).defaultZoom, PANEL_MIN_ZOOM_LEVEL);
});

test('the chosen search engine decides what a non-address becomes', () => {
    const { grid } = createStorageGrid();
    // Built-in engines, and the default when nothing is chosen.
    assert.equal(readSearchUrl(grid), DEFAULT_SEARCH_URL);
    writeBrowserSettings({ searchEngine: 'google' }, grid);
    assert.equal(readSearchUrl(grid), searchUrlForEngine('google'));
    assert.ok(SEARCH_ENGINES.every((engine) => normalizeWebUrl(engine.searchUrl)));

    // A custom address may say where the words go, or take them at the end.
    writeBrowserSettings({
        searchEngine: CUSTOM_SEARCH_ENGINE_ID,
        searchUrl: 'https://search.example/find?q=%s&safe=1'
    }, grid);
    assert.equal(
        resolveBrowserInput('grid spatial', { searchUrl: readSearchUrl(grid) }),
        'https://search.example/find?q=grid%20spatial&safe=1'
    );
    // `$&` in a query is a substitution pattern to String.replace: the address
    // must carry the words, not the pattern's expansion.
    assert.equal(
        buildSearchUrl('a$&b', 'https://search.example/?q=%s'),
        'https://search.example/?q=a%24%26b'
    );
    assert.equal(
        buildSearchUrl('a$&b', 'https://search.example/?q='),
        'https://search.example/?q=a%24%26b'
    );

    // An unusable custom address falls back rather than leaving the address bar
    // unable to search at all.
    writeBrowserSettings({ searchEngine: CUSTOM_SEARCH_ENGINE_ID, searchUrl: 'javascript:x' }, grid);
    assert.equal(readSearchUrl(grid), DEFAULT_SEARCH_URL);

    // An address is never turned into a search whatever the engine is.
    assert.equal(
        resolveBrowserInput('example.com/page', { searchUrl: searchUrlForEngine('bing') }),
        'https://example.com/page'
    );
    assert.equal(resolveBrowserInput('bing.com', { searchUrl: 'https://x.example/?q=' }),
        'https://bing.com/');
});

test('a bookmark write reaches every panel through the store notification', () => {
    const { grid } = createStorageGrid();
    globalThis.grid = grid;
    const seen = [];
    const stop = onBrowserRecordsChanged((key) => seen.push(key));
    addBookmark({ url: 'https://one.example/' }, grid);
    writeBrowserSettings({ bookmarksBar: 'never' }, grid);
    assert.deepEqual(seen, [PANEL_BOOKMARKS_KEY, PANEL_SETTINGS_KEY]);
    stop();
    addBookmark({ url: 'https://two.example/' }, grid);
    assert.equal(seen.length, 2, 'a released panel stops hearing about writes');
    delete globalThis.grid;
});

test('the star bookmarks the page it is next to, and the bar shows it', async (t) => {
    const { grid } = createStorageGrid();
    globalThis.grid = grid;
    t.after(() => { delete globalThis.grid; });
    const doc = createPanelDocument();
    const bridge = createPanelBridge();
    const content = buildBrowserGuestContent({ url: 'https://example.com/' }, doc, bridge);
    await settle();

    const star = content.find((node) => node.getAttribute('aria-label')?.startsWith('Bookmark this page'));
    assert.ok(star, 'the toolbar has a star');
    // Nothing is bookmarked, so the bar shows its own hint rather than nothing.
    const bar = content.find((node) => node.getAttribute('aria-label') === 'Bookmarks');
    assert.equal(bar.style.display, 'flex');
    assert.ok(bar.children.some((child) => /Bookmark a page/.test(child.textContent)));

    bridge.push('surface-1', { url: 'https://example.com/', title: 'Example' });
    await star.fire('click');
    assert.deepEqual(readBookmarks(grid).map((entry) => entry.url), ['https://example.com/']);
    assert.equal(readBookmarks(grid)[0].title, 'Example');
    assert.equal(star.getAttribute('aria-pressed'), 'true');

    // The chip is on the bar, and clicking it navigates the tab it belongs to.
    const chip = bar.children.find((child) => child.textContent === 'Example');
    assert.ok(chip, 'the bookmark is on the bar');
    await chip.fire('click');
    assert.deepEqual(bridge.calls.commands.at(-1), {
        surfaceId: 'surface-1',
        action: 'navigate',
        payload: { url: 'https://example.com/' }
    });

    // A second press is the way back out.
    await star.fire('click');
    assert.deepEqual(readBookmarks(grid), []);
    assert.equal(star.getAttribute('aria-pressed'), 'false');
});

test('the bookmarks bar follows the setting, and never appears in a shared browser', async (t) => {
    const { grid } = createStorageGrid();
    globalThis.grid = grid;
    t.after(() => { delete globalThis.grid; });
    addBookmark({ url: 'https://kept.example/', title: 'Kept' }, grid);

    const bridge = createPanelBridge();
    const content = buildBrowserGuestContent({ url: 'https://example.com/' },
        createPanelDocument(), bridge);
    await settle();
    const bar = content.find((node) => node.getAttribute('aria-label') === 'Bookmarks');
    assert.equal(bar.style.display, 'flex');

    // 'never' hides it in the panels that are already open, not only the next.
    writeBrowserSettings({ bookmarksBar: 'never' }, grid);
    assert.equal(bar.style.display, 'none');

    // 'home' shows it on a blank tab and on the home page, and hides it
    // elsewhere.
    writeBrowserSettings({ bookmarksBar: 'home' }, grid);
    bridge.push('surface-1', { url: 'https://example.com/' });
    assert.equal(bar.style.display, 'none', 'an ordinary page');
    bridge.push('surface-1', { url: DEFAULT_START_URL });
    assert.equal(bar.style.display, 'flex', 'the home page');

    writeBrowserSettings({ bookmarksBar: 'always' }, grid);
    const shared = buildBrowserGuestContent({}, createPanelDocument(), bridge, {
        shared: true,
        shareId: 'share-1',
        shareGeneration: 1
    });
    await settle();
    const sharedBar = shared.find((node) => node.getAttribute('aria-label') === 'Bookmarks');
    assert.equal(sharedBar.style.display, 'none',
        'a shared browser is public and temporary, so it has no bookmarks');
    const sharedStar = shared.find(
        (node) => node.getAttribute('aria-label')?.startsWith('Bookmark this page')
    );
    assert.equal(sharedStar.style.display, 'none');
});

test('settings opened from the ⋯ menu change what the panel does', async (t) => {
    const { grid } = createStorageGrid();
    globalThis.grid = grid;
    t.after(() => { delete globalThis.grid; });
    const doc = createPanelDocument();
    const bridge = createPanelBridge();
    const content = buildBrowserGuestContent({ url: 'https://example.com/' }, doc, bridge);
    await settle();

    await (await browserMenuItem(content, 'Settings')).fire('click');
    const section = (heading) => content.find((node) => node.textContent === heading)?.parentNode;
    assert.ok(section('On startup'), 'the settings page is open');
    assert.ok(section('Search'));
    assert.ok(section('Bookmarks bar'));

    // Choosing an engine is what a search then uses.
    const google = section('Search').find((node) => node.textContent === 'Google');
    await google.fire('click');
    assert.equal(readBrowserSettings(grid).searchEngine, 'google');
    const address = content.find((node) => node.placeholder === 'Search or enter a web address');
    address.value = 'spatial computing';
    await address.fire('keydown', { key: 'Enter' });
    assert.equal(
        bridge.calls.commands.at(-1).payload.url,
        'https://www.google.com/search?q=spatial%20computing'
    );

    // Turning history off stops new pages being recorded.
    await (await browserMenuItem(content, 'Settings')).fire('click');
    await section('History and data').find((node) => node.textContent === 'Do not save history')
        .fire('click');
    assert.equal(readBrowserSettings(grid).saveHistory, false);
    bridge.push('surface-1', { url: 'https://unrecorded.example/', title: 'Quiet' });
    await settle();
    assert.equal(readBrowsingHistory(grid).some((entry) => /unrecorded/.test(entry.url)), false);
});

test('a new tab follows the new-tab setting, and startup follows its own', async (t) => {
    const { grid } = createStorageGrid();
    globalThis.grid = grid;
    t.after(() => { delete globalThis.grid; });
    writeHomeUrl('https://home.example/', grid);
    writeBrowserSettings({ newTab: 'blank' }, grid);

    const bridge = createPanelBridge();
    const content = buildBrowserGuestContent({ url: 'https://example.com/' },
        createPanelDocument(), bridge);
    await settle();
    await content.find((node) => node.getAttribute('aria-label') === 'New tab').fire('click');
    await settle();
    assert.deepEqual(bridge.calls.created.at(-1), { url: null, persist: true },
        'a blank new tab opens on an empty address bar');

    writeBrowserSettings({ newTab: 'home' }, grid);
    await content.find((node) => node.getAttribute('aria-label') === 'New tab').fire('click');
    await settle();
    assert.deepEqual(bridge.calls.created.at(-1), { url: 'https://home.example/', persist: true });
});

test('startup set to the home page opens there without publishing it', async (t) => {
    const { grid: storage } = createStorageGrid();
    const bridge = createPanelBridge();
    globalThis.grid = storage;
    globalThis.document = createPanelDocument();
    globalThis.gridDesktop = bridge;
    t.after(() => {
        delete globalThis.grid;
        delete globalThis.document;
        delete globalThis.gridDesktop;
    });
    writeHomeUrl('https://home.example/', storage);
    writePanelSession({ tabs: ['https://old.example/'], activeIndex: 0 }, storage);

    const { grid, ctx, state } = createFakeGrid();
    await webBrowser.onLoad(grid, ctx);
    t.after(() => webBrowser.onUnload(grid, { reloading: false }));

    // Restoring is the default and stays the behavior that shipped before there
    // was a setting: no address, so the panel carries on from the stored tabs.
    await webBrowser.api.open(null, { mode: 'panel' });
    await settle();
    assert.deepEqual(state.windows.at(-1).params, {});
    assert.equal(bridge.calls.created.at(-1).url, 'https://old.example/');

    writeBrowserSettings({ startup: 'home' }, storage);
    await webBrowser.api.open(null, { mode: 'panel' });
    await settle();
    assert.equal(bridge.calls.created.at(-1).url, 'https://home.example/',
        'the panel opens on the home page');
    // ...and `params` stays empty. Params are what a PUBLIC placement writes
    // onto a replicated, persisted anchor, so a home page there would publish
    // it to every peer in the space for a panel nobody typed an address into.
    assert.deepEqual(state.windows.at(-1).params, {});

    // An explicit address is still an explicit address, and is what params are
    // for — that is the address the user asked to browse.
    await webBrowser.api.open('https://asked.example/', { mode: 'panel' });
    await settle();
    assert.deepEqual(state.windows.at(-1).params, { url: 'https://asked.example/' });
});

test('a site can be pinned at 100% even when the default zoom is not', async (t) => {
    const { grid } = createStorageGrid();
    globalThis.grid = grid;
    t.after(() => { delete globalThis.grid; });
    writeBrowserSettings({ defaultZoom: 1 }, grid);

    const bridge = createPanelBridge();
    const content = buildBrowserGuestContent({ url: 'https://site.example/' },
        createPanelDocument(), bridge);
    await settle();
    // A site with no level of its own gets the default.
    bridge.push('surface-1', { url: 'https://site.example/', zoom: 0 });
    assert.deepEqual(bridge.calls.commands.at(-1),
        { surfaceId: 'surface-1', action: 'set-zoom', payload: { level: 1 } });

    // Resetting this one site to 100% has to STICK. It used to be stored as
    // "no entry", which the default then overrode on the next visit.
    await (await browserMenuItem(content, 'Reset zoom')).fire('click');
    assert.equal(readHostZoom('site.example', grid), 0);

    const second = buildBrowserGuestContent({ url: 'https://site.example/' },
        createPanelDocument(), createPanelBridge());
    await settle();
    const later = createPanelBridge();
    const third = buildBrowserGuestContent({ url: 'https://site.example/' },
        createPanelDocument(), later);
    await settle();
    later.push('surface-1', { url: 'https://site.example/', zoom: 0 });
    assert.equal(
        later.calls.commands.filter((call) => call.action === 'set-zoom').length,
        0,
        'the site stays at the level it was pinned to'
    );
    await second._gridBrowserPanel?.release?.();
    await content._gridBrowserPanel?.release?.();
    await third._gridBrowserPanel?.release?.();
});

test('a bookmark write that would not fit is refused, never trimmed', () => {
    const { grid } = createStorageGrid();
    // Roughly 4 KiB per entry, so ~130 of them reach the record's byte bound.
    const padding = 'a'.repeat(3900);
    let stored = 0;
    for (let index = 0; index < 200; index += 1) {
        if (!addBookmark({ url: `https://example.com/${index}/${padding}` }, grid)) break;
        stored += 1;
    }
    assert.ok(stored > 0 && stored < 200, 'the byte bound is what stopped it');
    assert.equal(readBookmarks(grid).length, stored);
    // The refusal is honest: nothing claims to have been added.
    assert.equal(addBookmark({ url: `https://example.com/over/${padding}` }, grid), false);
    assert.equal(isBookmarked(`https://example.com/over/${padding}`, grid), false);
    assert.equal(readBookmarks(grid).length, stored);
    // And an UNRELATED edit on a record at its bound does not eat whatever sat
    // at the end of the bar — the write either fits whole or is refused whole.
    const last = readBookmarks(grid).at(-1).url;
    const first = readBookmarks(grid)[0].url;
    renameBookmark(first, 'T'.repeat(300), grid);
    assert.equal(readBookmarks(grid).length, stored, 'no bookmark was dropped to make room');
    assert.equal(readBookmarks(grid).at(-1).url, last);
    // A write that genuinely cannot fit changes nothing at all.
    assert.equal(
        writeBookmarks([...readBookmarks(grid), { url: `https://example.com/x/${padding}` }], grid),
        false
    );
    assert.equal(readBookmarks(grid).length, stored);
    assert.equal(readBookmarks(grid).at(-1).url, last);
});

test('a search address never runs past the bound the sanitizer enforces', () => {
    // encodeURIComponent leaves an apostrophe raw; URL serialization escapes it
    // to %27, so a budget counted before serialization undercounts.
    for (const query of ["a".repeat(16357) + "'", "it's ".repeat(3300), '🦦 '.repeat(16384)]) {
        const built = buildSearchUrl(query);
        assert.ok(built, 'a long query is truncated, never dropped');
        assert.ok(built.length <= 16384, `${built.length} for ${query.slice(0, 12)}…`);
        // The renderer and the Electron sanitizer must agree, or the address
        // the renderer resolves is the one main then refuses.
        assert.equal(resolveBrowserInput(query), resolveElectronBrowserInput(query));
    }
});

test('the bookmarks bar recognizes a home page that carries a query', async (t) => {
    const { grid } = createStorageGrid();
    globalThis.grid = grid;
    t.after(() => { delete globalThis.grid; });
    addBookmark({ url: 'https://kept.example/', title: 'Kept' }, grid);
    writeHomeUrl('https://www.google.com/?hl=en', grid);
    writeBrowserSettings({ bookmarksBar: 'home' }, grid);

    const bridge = createPanelBridge();
    const content = buildBrowserGuestContent({}, createPanelDocument(), bridge);
    await settle();
    const bar = content.find((node) => node.getAttribute('aria-label') === 'Bookmarks');
    assert.equal(bar.style.display, 'flex', 'a tab with no address yet');

    // Main reduces every address to origin+pathname before the renderer sees
    // it, so the stored home has to be reduced the same way to compare.
    bridge.push('surface-1', { url: 'https://www.google.com/' });
    assert.equal(bar.style.display, 'flex', 'the home page');
    bridge.push('surface-1', { url: 'https://elsewhere.example/' });
    assert.equal(bar.style.display, 'none');
});

test('half-typed text in an overlay survives a record change under the cursor', async (t) => {
    const { grid } = createStorageGrid();
    globalThis.grid = grid;
    t.after(() => { delete globalThis.grid; });
    addBookmark({ url: 'https://alpha.example/', title: 'Alpha' }, grid);

    const bridge = createPanelBridge();
    const content = buildBrowserGuestContent({ url: 'https://example.com/' },
        createPanelDocument(), bridge);
    await settle();
    bridge.push('surface-1', { url: 'https://example.com/', title: 'Example' });

    // Settings: type an address, then touch another setting before saving.
    await (await browserMenuItem(content, 'Settings')).fire('click');
    const homeField = () => content.find((node) => node.getAttribute('aria-label') === 'Home page address');
    homeField().value = 'https://intranet.example/start';
    await homeField().fire('input');
    const newTabs = content.find((node) => node.textContent === 'New tabs').parentNode;
    await newTabs.find((node) => node.textContent === 'Blank page').fire('click');
    assert.equal(homeField().value, 'https://intranet.example/start',
        'the typed address is still there after the page rebuilt');
    await homeField().fire('keydown', { key: 'Enter' });
    assert.equal(readHomeUrl(grid), 'https://intranet.example/start');

    // Text that is not an address is a typo, not a request to forget the home
    // page that is already set.
    homeField().value = 'not an address';
    await homeField().fire('input');
    await homeField().fire('keydown', { key: 'Enter' });
    assert.equal(readHomeUrl(grid), 'https://intranet.example/start');
    assert.ok(content.find((node) => /not a web address/.test(node.textContent || '')));

    // A bookmark rename in progress survives another panel bookmarking a page.
    await (await browserMenuItem(content, 'Bookmarks')).fire('click');
    await content.find((node) => node.title === 'Rename this bookmark').fire('click');
    const nameField = () => content.find((node) => node.getAttribute('aria-label') === 'Bookmark name');
    nameField().value = 'My reading list';
    await nameField().fire('input');
    addBookmark({ url: 'https://from-another-panel.example/' }, grid);
    assert.equal(nameField().value, 'My reading list');
    await nameField().fire('keydown', { key: 'Enter' });
    assert.equal(readBookmarks(grid)[0].title, 'My reading list');

    // Leaving the overlay abandons the draft, as closing a dialog does.
    await (await browserMenuItem(content, 'Settings')).fire('click');
    homeField().value = 'https://discarded.example/';
    await homeField().fire('input');
    await content.button('Close settings').fire('click');
    await (await browserMenuItem(content, 'Settings')).fire('click');
    assert.equal(homeField().value, 'https://intranet.example/start');
});

test('zoom is re-asserted after a navigation, and a wheel zoom is remembered', async (t) => {
    const { grid } = createStorageGrid();
    globalThis.grid = grid;
    t.after(() => { delete globalThis.grid; });
    writeBrowserSettings({ defaultZoom: 1 }, grid);

    const bridge = createPanelBridge();
    const content = buildBrowserGuestContent({ url: 'https://redirects.example/' },
        createPanelDocument(), bridge);
    await settle();
    const zooms = () => bridge.calls.commands.filter((call) => call.action === 'set-zoom');

    bridge.push('surface-1', { url: 'https://redirects.example/', zoom: 0, loading: true });
    assert.deepEqual(zooms().at(-1).payload, { level: 1 }, 'a new site gets the default');

    // Measured on Electron 43: a level set while the document is loading is
    // discarded — Chromium re-initializes a guest's zoom from the session as the
    // page comes up — so the page reports 100% again once it has settled and the
    // level has to be put back, or the setting silently does nothing.
    bridge.push('surface-1', { url: 'https://redirects.example/', zoom: 0, loading: false });
    assert.deepEqual(zooms().at(-1).payload, { level: 1 }, 'and again once it has loaded');

    // A redirect WITHIN the same host is still a navigation.
    bridge.push('surface-1', { url: 'https://redirects.example/en-US/', zoom: 0 });
    assert.deepEqual(zooms().at(-1).payload, { level: 1 }, 'and keeps it across a redirect');

    // Ctrl/Cmd+wheel is applied by the main process and only reported here, so a
    // level that arrives on an idle page without a navigation is the user's own
    // gesture.
    bridge.push('surface-1', { url: 'https://redirects.example/en-US/', zoom: 1 });
    const before = zooms().length;
    bridge.push('surface-1', { url: 'https://redirects.example/en-US/', zoom: 2 });
    assert.equal(zooms().length, before, 'their gesture is not fought');
    assert.equal(readHostZoom('redirects.example', grid), 2, 'it is remembered');

    // And the next navigation puts THAT back rather than the default.
    bridge.push('surface-1', { url: 'https://redirects.example/next', zoom: 0 });
    assert.deepEqual(zooms().at(-1).payload, { level: 2 });

    // An incognito tab reads the profile's levels but never writes one.
    const secret = createPanelBridge();
    const incognito = buildBrowserGuestContent({ persist: false }, createPanelDocument(), secret);
    await settle();
    secret.push('surface-1', { url: 'https://private.example/', zoom: 0 });
    secret.push('surface-1', { url: 'https://private.example/', zoom: 0 });
    secret.push('surface-1', { url: 'https://private.example/', zoom: 3 });
    assert.equal(readHostZoom('private.example', grid), null);
    await incognito._gridBrowserPanel?.release?.();
    await content._gridBrowserPanel?.release?.();
});

test('a bookmark keeps the address the page is actually at, query and all', async (t) => {
    const { grid } = createStorageGrid();
    globalThis.grid = grid;
    t.after(() => { delete globalThis.grid; });
    const bridge = createPanelBridge();
    // Main reduces the address it pushes to origin+pathname, because query and
    // fragment are where single-use tokens live. For a page whose identity IS
    // its query, that is the wrong destination to keep.
    bridge.currentUrl = 'https://youtube.com/watch?v=abc123';
    const content = buildBrowserGuestContent({ url: 'https://youtube.com/watch?v=abc123' },
        createPanelDocument(), bridge);
    await settle();
    bridge.push('surface-1', { url: 'https://youtube.com/watch', title: 'A video', navigation: 1 });
    await settle();

    const star = content.find(
        (node) => node.getAttribute('aria-label')?.startsWith('Bookmark this page')
    );
    await star.fire('click');
    assert.deepEqual(readBookmarks(grid).map((entry) => entry.url),
        ['https://youtube.com/watch?v=abc123']);

    // And the star describes THIS video, not every page under /watch. The next
    // video differs only in its query, which the state channel strips — so
    // main's navigation counter is the only thing that says the page moved.
    bridge.currentUrl = 'https://youtube.com/watch?v=different';
    bridge.push('surface-1', { url: 'https://youtube.com/watch', title: 'Another', navigation: 2 });
    await settle();
    assert.equal(star.getAttribute('aria-pressed'), 'false');
    bridge.currentUrl = 'https://youtube.com/watch?v=abc123';
    bridge.push('surface-1', { url: 'https://youtube.com/watch', title: 'A video', navigation: 3 });
    await settle();
    assert.equal(star.getAttribute('aria-pressed'), 'true');

    // A main process that cannot answer leaves the reduced address as the
    // fallback rather than leaving the star unusable.
    const offline = createPanelBridge();
    offline.currentUrl = null;
    const plain = buildBrowserGuestContent({ url: 'https://example.com/page' },
        createPanelDocument(), offline);
    await settle();
    offline.push('surface-1', { url: 'https://example.com/page', navigation: 1 });
    await settle();
    await plain.find((node) => node.getAttribute('aria-label')?.startsWith('Bookmark this page'))
        .fire('click');
    assert.ok(readBookmarks(grid).some((entry) => entry.url === 'https://example.com/page'));
});

test('a bookmark list is only cleared on purpose, never by a bad caller', () => {
    const { grid, documents } = createStorageGrid();
    addBookmark({ url: 'https://kept.example/' }, grid);

    // Junk in must not take the list with it.
    for (const hostile of [null, undefined, 'nope', 42, { url: 'x' }]) {
        assert.equal(writeBookmarks(hostile, grid), false, String(hostile));
        assert.equal(readBookmarks(grid).length, 1);
    }
    // A list whose every entry is unusable is a caller with a bug, not a
    // request to forget everything.
    assert.equal(writeBookmarks([{ url: 'javascript:alert(1)' }, 'nonsense'], grid), false);
    assert.equal(readBookmarks(grid).length, 1);

    // Clearing on purpose still works, both ways.
    assert.equal(writeBookmarks([], grid), true);
    assert.equal(documents.has(PANEL_BOOKMARKS_KEY), false);
    addBookmark({ url: 'https://kept.example/' }, grid);
    clearBookmarks(grid);
    assert.deepEqual(readBookmarks(grid), []);
});
