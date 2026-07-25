import assert from 'node:assert/strict';
import test from 'node:test';

import { sanitizeBrowserUrl } from '../electron/browser-urls.js';
import webBrowser, {
    PANEL_MAX_ZOOM_LEVEL,
    PANEL_MIN_ZOOM_LEVEL,
    PANEL_ZOOM_KEY,
    clampPanelZoom,
    formatZoomPercent,
    hostOfPanelUrl,
    readHostZoom,
    rememberHostZoom,
    CORE_BROWSER_WINDOW_KIND,
    DEFAULT_START_URL,
    LEGACY_MODULE_ID,
    LEGACY_WEB_BROWSER_WINDOW_KIND,
    WEB_BROWSER_WINDOW_KIND,
    buildBrowserPanelContent,
    hasDesktopBrowserBridge,
    isLoopbackWebUrl,
    normalizeWebUrl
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
    assert.equal(sanitizeBrowserUrl(`https://example.com/${'a'.repeat(2100)}`), null);
});

test('module URL normalization matches the Electron sanitizer', () => {
    for (const input of [
        'example.com', 'localhost:5173/page', 'javascript:alert(1)', 'file:///x',
        'http://example.com/a?b=c', 'not a url', 'about:blank', ''
    ]) {
        assert.equal(normalizeWebUrl(input), sanitizeBrowserUrl(input), input);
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
        async openBrowserWindow(url) {
            opened.push(url);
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
        'https://example.com/', 'http://localhost:312/index.html', DEFAULT_START_URL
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

    // 100% is the default, so it is REMOVED rather than stored — otherwise the
    // map grows one entry per site the user ever visited and left alone.
    assert.equal(rememberHostZoom('example.com', 0, grid), true);
    assert.equal(readHostZoom('example.com', grid), null);
    assert.deepEqual(documents.get(PANEL_ZOOM_KEY), {});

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
        close() { this.closed++; },
        activate() { this.activated++; },
        ...over
    });

    // An open desktop panel is closed rather than duplicated.
    const desktop = makeWindow();
    state.managedWindows.add(desktop);
    fire();
    assert.equal(desktop.closed, 1);
    assert.equal(state.windows.length, 1, 'no second panel was opened');

    // A minimized one is brought back instead — it is not on screen to close.
    desktop.minimized = true;
    fire();
    assert.equal(desktop.activated, 1);
    assert.equal(desktop.closed, 1);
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
    assert.equal(upper.closed, 1);
    assert.equal(lower.closed, 0);
    state.managedWindows.clear();

    // A panel placed by the OLD external module carries the legacy kind and must
    // still be recognised.
    const legacy = makeWindow({ kind: LEGACY_WEB_BROWSER_WINDOW_KIND });
    state.managedWindows.add(legacy);
    fire();
    assert.equal(legacy.closed, 1);

    // The handler is removed on unload, so a reload cannot leave two listeners
    // opening two panels for one keypress.
    webBrowser.onUnload(grid, { reloading: false });
    for (const dispose of ctx.used) {
        if (typeof dispose === 'function') dispose();
    }
    assert.equal(state.actions.has('toggleBrowser'), false);
});
