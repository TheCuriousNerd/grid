import assert from 'node:assert/strict';
import test from 'node:test';

import { HELP_PAGES } from '../src/modules/core/ui/HelpContent.js';
import {
    HelpMenu,
    normalizeHelpWindowState
} from '../src/modules/core/ui/HelpMenu.js';
import { HelpRegistry } from '../src/modules/core/ui/HelpRegistry.js';
import { openOutboundLink, safeOutboundUrl } from '../src/modules/core/ui/OutboundLinks.js';
import {
    TOUR_SLIDES,
    WelcomeTour,
    normalizeTourIndex
} from '../src/modules/core/ui/WelcomeTour.js';

function createHarness() {
    const listeners = new Map();
    const events = [];
    let currentRegistry = null;
    const grid = {
        moduleId: 'core.ui',
        modules: {
            get(id) {
                if (id === 'core.ui') return { helpRegistry: currentRegistry };
                return null;
            },
            on(event, listener) {
                if (!listeners.has(event)) listeners.set(event, new Set());
                listeners.get(event).add(listener);
            },
            off(event, listener) {
                listeners.get(event)?.delete(listener);
            },
            emit(event, payload) {
                events.push({ event, payload });
                for (const listener of listeners.get(event) || []) listener(payload);
            }
        }
    };

    return {
        grid,
        events,
        init(previousState = null) {
            const registry = new HelpRegistry(grid);
            currentRegistry = registry;
            registry.init(previousState);
            return registry;
        },
        setCurrent(registry) {
            currentRegistry = registry;
        }
    };
}

function page(id, title = 'Example') {
    return {
        id,
        title,
        icon: '📘',
        blurb: `${title} documentation`,
        keywords: ['example'],
        searchText: `${title} documentation`,
        html: `<p>${title}</p>`
    };
}

test('help page ownership rejects collisions and disposers are token-aware', () => {
    const harness = createHarness();
    const registry = harness.init();
    const originalWarn = console.warn;
    console.warn = () => {};

    try {
        const disposeFirst = registry.registerPage(
            page('ext.first:manual', 'First'),
            { owner: 'ext.first' }
        );
        assert.equal(typeof disposeFirst, 'function');

        const rejected = registry.registerPage(
            page('ext.first:manual', 'Second'),
            { owner: 'ext.second' }
        );
        assert.equal(rejected, null);
        assert.equal(registry.getPage('ext.first:manual').title, 'First');

        const disposeReplacement = registry.registerPage(
            page('ext.first:manual', 'Replacement'),
            { owner: 'ext.second', replace: true }
        );
        assert.equal(registry.getPage('ext.first:manual').title, 'Replacement');

        disposeFirst();
        assert.equal(registry.getPage('ext.first:manual').title, 'Replacement');

        disposeReplacement();
        assert.equal(registry.getPage('ext.first:manual'), null);

        assert.equal(registry.registerPage(
            page('objects', 'Hijack'),
            { owner: 'ext.first', replace: true }
        ), null, 'built-in pages cannot be replaced by another owner');
        assert.equal(registry.getPage('objects').owner, 'core.ui');
    } finally {
        console.warn = originalWarn;
        registry.destroy();
    }
});

test('help page validation requires a stable id, owner, and one renderer', () => {
    const registry = createHarness().init();
    try {
        assert.throws(
            () => registry.registerPage(page('ext.example:manual')),
            /owner module id/
        );
        assert.throws(
            () => registry.registerPage(page('Bad Page'), { owner: 'ext.example' }),
            /ids must be lowercase/
        );
        assert.throws(
            () => registry.registerPage({
                ...page('ext.example:manual'),
                build() { return null; }
            }, { owner: 'ext.example' }),
            /exactly one of html or build/
        );
        assert.throws(
            () => registry.registerPage(page('a'.repeat(129)), { owner: 'ext.example' }),
            /ids must be lowercase/
        );
        assert.throws(
            () => registry.registerPage(page('ext.example:manual'), { owner: 'x'.repeat(129) }),
            /at most 128/
        );
        assert.throws(
            () => registry.registerPage({
                ...page('ext.example:manual'),
                related: ['a'.repeat(129)]
            }, { owner: 'ext.example' }),
            /invalid related page id/
        );
        registry.registerPage({
            ...page('ext.example:unknown-icon'),
            icon: 'grid:not-an-icon'
        }, { owner: 'ext.example' });
        assert.equal(registry.getPage('ext.example:unknown-icon').icon, 'grid:book');
    } finally {
        registry.destroy();
    }
});

test('foreign Help pages survive core.ui reload and old disposers target the live registry', () => {
    const harness = createHarness();
    const first = harness.init();
    const dispose = first.registerPage(
        page('ext.weather:manual', 'Weather'),
        { owner: 'ext.weather' }
    );
    const state = first.captureState();
    first.destroy();

    const second = harness.init(state);
    assert.equal(second.getPage('ext.weather:manual').title, 'Weather');
    assert.equal(second.getPage('getting-started').owner, 'core.ui');

    dispose();
    assert.equal(second.getPage('ext.weather:manual'), null);
    second.destroy();
});

test('a real module unload purges untracked Help pages and refreshes listeners', () => {
    const harness = createHarness();
    const registry = harness.init();
    registry.registerPage(
        page('ext.weather:manual', 'Weather'),
        { owner: 'ext.weather' }
    );

    harness.grid.modules.emit('module:unloaded', { id: 'ext.weather' });

    assert.equal(registry.getPage('ext.weather:manual'), null);
    assert.ok(harness.events.some(({ event, payload }) =>
        event === 'help:pages-changed'
        && payload.type === 'unregistered'
        && payload.id === 'ext.weather:manual'
    ));
    registry.destroy();
});

test('Help search indexes registered module pages and removes them without stale results', (t) => {
    const previousDocument = globalThis.document;
    globalThis.document = {
        createElement() {
            return {
                set innerHTML(value) {
                    this.textContent = String(value).replace(/<[^>]*>/g, ' ');
                }
            };
        }
    };
    t.after(() => {
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    });
    const harness = createHarness();
    const registry = harness.init();
    const menu = new HelpMenu(harness.grid, { windows: new Set() }, registry);
    const dispose = registry.registerPage({
        ...page('ext.weather:manual', 'Weather'),
        keywords: ['forecast'],
        searchText: 'Forecasts for rain and wind'
    }, { owner: 'ext.weather' });

    assert.ok(menu._search('prefab').some((result) => result.page.id === 'inventory'));
    assert.ok(menu._search('template').some((result) => result.page.id === 'inventory'),
        'legacy terminology remains searchable during the compatibility window');
    assert.deepEqual(menu._search('forecast').map((result) => result.page.id), [
        'ext.weather:manual'
    ]);
    dispose();
    assert.deepEqual(menu._search('forecast'), []);
    registry.destroy();
});

test('internal Help links navigate in place or open a new tab', () => {
    const menu = new HelpMenu({ modules: { get() { return null; } } }, { windows: new Set() });
    menu._sync = () => {};
    const root = {
        _help: {
            tabs: [{ history: ['home'], pos: 0 }],
            active: 0,
            query: ''
        },
        _els: { search: { value: '' } }
    };
    const anchor = {
        target: '',
        dataset: {},
        getAttribute(name) {
            return name === 'href' ? '#help/objects' : null;
        },
        closest() { return this; }
    };
    const target = { closest() { return anchor; } };
    let prevented = 0;
    const event = {
        type: 'click',
        button: 0,
        target,
        preventDefault() { prevented += 1; },
        stopPropagation() {}
    };

    assert.equal(menu._handlePageLink(root, event), true);
    assert.deepEqual(root._help.tabs[0], { history: ['home', 'objects'], pos: 1 });
    assert.equal(prevented, 1);

    assert.equal(menu._handlePageLink(root, { ...event, ctrlKey: true }), true);
    assert.equal(root._help.tabs.length, 2);
    assert.deepEqual(root._help.tabs[1], { history: ['objects'], pos: 0 });
});

test('the Help toolbar entry point reopens the visual tour', () => {
    let opened = 0;
    const menu = new HelpMenu({
        modules: {
            get(id) {
                return id === 'core.ui'
                    ? { api: { openTutorial: () => { opened += 1; return {}; } } }
                    : null;
            }
        }
    }, { windows: new Set() });

    assert.equal(menu._openTutorial(), true);
    assert.equal(opened, 1);
});

test('the welcome tour covers the first-session workflow in a bounded gallery', () => {
    assert.deepEqual(TOUR_SLIDES.map(({ id }) => id), [
        'welcome',
        'movement',
        'windows',
        'window-movement',
        'files',
        'create'
    ]);
    assert.equal(new Set(TOUR_SLIDES.map(({ id }) => id)).size, TOUR_SLIDES.length);
    assert.ok(TOUR_SLIDES.every((slide) =>
        slide.title && slide.body && slide.bullets.length >= 3 && slide.tip));
    assert.ok(TOUR_SLIDES.some((slide) => slide.action === 'inventory'));
    assert.ok(TOUR_SLIDES.some((slide) => slide.action === 'objects'));

    assert.equal(normalizeTourIndex(-20), 0);
    assert.equal(normalizeTourIndex(2.9), 2);
    assert.equal(normalizeTourIndex(999), TOUR_SLIDES.length - 1);
    assert.equal(normalizeTourIndex('nope'), 0);
});

test('tour launch actions focus an existing desktop window instead of toggling it closed', () => {
    let activated = 0;
    let toggled = 0;
    const existing = {
        kind: 'space-map',
        entityId: null,
        activate() { activated += 1; }
    };
    const ui = {
        windowManager: { windows: new Set([existing]) },
        spaceMap: { toggle() { toggled += 1; } }
    };
    const grid = {
        modules: {
            get(id) {
                if (id === 'core.ui') return ui;
                return null;
            }
        }
    };
    const tour = new WelcomeTour(grid, ui.windowManager);

    assert.equal(tour._openAction('space-map'), true);
    assert.equal(activated, 1);
    assert.equal(toggled, 0);
    assert.equal(tour._openAction('unknown'), false);
});

test('an open welcome tour preserves its slide and minimized state across a UI reload', () => {
    const root = { _tour: { index: 4 } };
    const firstWindow = {
        kind: 'welcome-tour',
        entityId: null,
        minimized: true,
        params: { slide: 1 },
        body: { querySelector: () => root }
    };
    const first = new WelcomeTour({}, { windows: new Set([firstWindow]) });
    const state = first.captureState();
    assert.deepEqual(state, { open: true, slide: 4, minimized: true });

    let openedAt = null;
    let minimized = 0;
    const replacementWindow = {
        minimized: false,
        minimize() {
            minimized += 1;
            this.minimized = true;
        }
    };
    const replacement = new WelcomeTour({}, { windows: new Set() });
    replacement.open = ({ slide }) => {
        openedAt = slide;
        return replacementWindow;
    };

    assert.equal(replacement.restore(state), replacementWindow);
    assert.equal(openedAt, 4);
    assert.equal(minimized, 1);
    assert.equal(replacementWindow.minimized, true);
    assert.equal(replacement.restore(null), null);
});

function pageAnchor(href, extra = {}) {
    return {
        target: '',
        dataset: {},
        getAttribute(name) {
            return name === 'href' ? href : null;
        },
        closest() { return this; },
        ...extra
    };
}

function clickOn(anchor, overrides = {}) {
    const state = { prevented: 0 };
    const event = {
        type: 'click',
        button: 0,
        target: { closest: () => anchor },
        preventDefault() { state.prevented += 1; },
        stopPropagation() {},
        ...overrides
    };
    return { event, state };
}

function linkHarness({ browser = null, page = null } = {}) {
    const menu = new HelpMenu({
        modules: {
            get(id) {
                return id === 'core.browser' && browser ? { api: browser } : null;
            }
        }
    }, { windows: new Set() });
    menu._sync = () => {};
    const root = {
        _help: {
            tabs: [{ history: ['ext.demo:manual'], pos: 0 }],
            active: 0,
            query: ''
        },
        _els: { search: { value: '' }, page }
    };
    return { menu, root };
}

test('module pages link to each other and to built-in pages', () => {
    const harness = createHarness();
    const registry = harness.init();
    registry.registerPage(page('ext.alpha:manual', 'Alpha'), { owner: 'ext.alpha' });
    registry.registerPage(page('ext.beta:manual', 'Beta'), { owner: 'ext.beta' });

    const menu = new HelpMenu(harness.grid, { windows: new Set() }, registry);
    menu._sync = () => {};
    const root = {
        _help: {
            tabs: [{ history: ['ext.alpha:manual'], pos: 0 }],
            active: 0,
            query: ''
        },
        _els: { search: { value: '' } }
    };

    // Another module's page, then a built-in one, from the same page's markup.
    const toBeta = clickOn(pageAnchor('#help/ext.beta:manual'));
    assert.equal(menu._handlePageLink(root, toBeta.event), true);
    const toObjects = clickOn(pageAnchor('#help/objects'));
    assert.equal(menu._handlePageLink(root, toObjects.event), true);

    assert.deepEqual(root._help.tabs[0], {
        history: ['ext.alpha:manual', 'ext.beta:manual', 'objects'],
        pos: 2
    });
    assert.equal(menu._pageTitle('ext.beta:manual'), '📘 Beta');
    assert.equal(menu._getPage('objects').owner, 'core.ui');
    registry.destroy();
});

test('a page link out of the manual goes to the managed browser, never the window', async () => {
    const opened = [];
    const { menu, root } = linkHarness({
        browser: {
            async open(url, options) { opened.push({ url, options }); }
        }
    });

    const click = clickOn(pageAnchor('https://example.com/docs', { target: '_blank' }));
    assert.equal(menu._handlePageLink(root, click.event), true);
    assert.equal(click.state.prevented, 1, 'the anchor never reaches the document');
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepEqual(opened, [{ url: 'https://example.com/docs', options: { mode: 'auto' } }]);
    assert.deepEqual(root._help.tabs[0], { history: ['ext.demo:manual'], pos: 0 },
        'an outbound link leaves the tab history alone');
});

test('page links Grid will not hand on are refused rather than followed', () => {
    const opened = [];
    const { menu, root } = linkHarness({
        browser: {
            async open(url) { opened.push(url); }
        }
    });
    const originalWarn = console.warn;
    const warnings = [];
    console.warn = (message) => warnings.push(message);

    try {
        for (const href of [
            'javascript:alert(1)',
            'data:text/html,<b>hi</b>',
            'file:///etc/passwd',
            '/modules/other.js',
            '#help/Not A Page',
            // Present but empty: an empty href resolves to the current
            // document, so following it would reload Grid.
            '',
            '   '
        ]) {
            const click = clickOn(pageAnchor(href));
            assert.equal(menu._handlePageLink(root, click.event), false, href);
            assert.equal(click.state.prevented, 1, `${href} is consumed, not followed`);
        }
        const explicit = clickOn(pageAnchor(null, { dataset: { helpPage: 'Not A Page' } }));
        assert.equal(menu._handlePageLink(root, explicit.event), false);
        assert.equal(explicit.state.prevented, 1);

        // No href at all is not a link: a builder may own the click itself, so
        // Help neither consumes the event nor warns about it.
        const inert = clickOn(pageAnchor(null));
        assert.equal(menu._handlePageLink(root, inert.event), false);
        assert.equal(inert.state.prevented, 0);
    } finally {
        console.warn = originalWarn;
    }

    assert.deepEqual(opened, []);
    assert.equal(warnings.length, 8);
    assert.deepEqual(root._help.tabs[0], { history: ['ext.demo:manual'], pos: 0 });
});

test('a section link scrolls inside the page being read', () => {
    const scrolled = [];
    const { menu, root } = linkHarness({
        page: {
            querySelector(selector) {
                return selector === '#setup'
                    ? { scrollIntoView: (options) => scrolled.push(options) }
                    : null;
            }
        }
    });

    const found = clickOn(pageAnchor('#setup'));
    assert.equal(menu._handlePageLink(root, found.event), true);
    assert.deepEqual(scrolled, [{ block: 'start' }]);

    const missing = clickOn(pageAnchor('#nowhere'));
    assert.equal(menu._handlePageLink(root, missing.event), false);
    assert.equal(missing.state.prevented, 1, 'a dead section link is still not followed');
    assert.deepEqual(root._help.tabs[0], { history: ['ext.demo:manual'], pos: 0 });
});

test('the outbound policy accepts only web and mailto addresses', () => {
    assert.equal(safeOutboundUrl('https://example.com/a?b=c#d'), 'https://example.com/a?b=c#d');
    assert.equal(safeOutboundUrl('  http://example.com  '), 'http://example.com/');
    assert.equal(safeOutboundUrl('mailto:someone@example.com'), 'mailto:someone@example.com');
    for (const refused of [
        'javascript:alert(1)',
        'data:text/html,x',
        'file:///etc/passwd',
        'about:blank',
        '/modules/other.js',
        '#help/objects',
        '',
        null,
        undefined
    ]) {
        assert.equal(safeOutboundUrl(refused), null, String(refused));
    }
});

test('a desktop app with no managed browser reports the address instead of opening it', async (t) => {
    const notifications = [];
    const grid = {
        modules: {
            get(id) {
                return id === 'core.ui'
                    ? { api: { showNotification: (text) => notifications.push(text) } }
                    : null;
            }
        }
    };
    globalThis.gridDesktop = {};
    t.after(() => { delete globalThis.gridDesktop; });

    assert.equal(await openOutboundLink(grid, 'https://example.com/docs'), false);
    assert.equal(await openOutboundLink(grid, 'mailto:author@example.com', {
        nonWebNotice: (url) => `This help page links to ${url}`
    }), false);
    assert.equal(await openOutboundLink(grid, 'javascript:alert(1)'), false);

    assert.match(notifications[0], /Enable the Web Browser to open https:\/\/example\.com\/docs/);
    assert.equal(notifications[1], 'This help page links to mailto:author@example.com');
    assert.match(notifications[2], /only web and mailto addresses/);
});

test('persisted Help state is bounded and keeps syntactically valid unavailable page ids', () => {
    const longHistory = Array.from({ length: 90 }, (_, index) => `ext.example:page-${index}`);
    const tabs = Array.from({ length: 20 }, (_, index) => ({
        history: index === 0 ? longHistory : [`ext.missing:page-${index}`],
        pos: index === 0 ? 89 : 0
    }));

    const state = normalizeHelpWindowState({ tabs, active: 999 });

    assert.equal(state.tabs.length, 12);
    assert.equal(state.tabs[0].history.length, 64);
    assert.equal(state.tabs[0].history[0], 'ext.example:page-26');
    assert.equal(state.tabs[0].history.at(-1), 'ext.example:page-89');
    assert.equal(state.tabs[0].pos, 63);
    assert.equal(state.tabs[1].history[0], 'ext.missing:page-1');
    assert.equal(state.active, 11);

    const filtered = normalizeHelpWindowState({
        tabs: [{ history: ['BAD', 'objects', 'files'], pos: 1 }]
    });
    assert.deepEqual(filtered.tabs[0], { history: ['objects', 'files'], pos: 0 });

    const huge = [];
    huge.length = 1_000_000;
    huge[999_999] = 'objects';
    const bounded = normalizeHelpWindowState({ tabs: [{ history: huge }] });
    assert.deepEqual(bounded.tabs[0], { history: ['objects'], pos: 0 });
});

test('invalid builder output aborts and disposes its rendered view exactly once', () => {
    const menu = new HelpMenu({ modules: { get() { return null; } } }, { windows: new Set() });
    let aborted = 0;
    let disposed = 0;
    const root = {};
    const article = {
        children: [],
        appendChild(child) { this.children.push(child); }
    };
    const previousDocument = globalThis.document;
    const previousError = console.error;
    globalThis.document = {
        createElement() {
            return { className: '', textContent: '', nodeType: 1 };
        }
    };
    console.error = () => {};

    try {
        menu._renderBuiltPage(root, article, {
            id: 'ext.example:manual',
            build({ signal }) {
                signal.addEventListener('abort', () => { aborted += 1; });
                return { content: null, dispose() { disposed += 1; } };
            }
        });
        assert.equal(aborted, 1);
        assert.equal(disposed, 1);
        assert.equal(root._pageView, null);
        assert.equal(article.children.length, 1, 'the isolated error state is rendered');

        menu._disposePageView(root);
        assert.equal(aborted, 1);
        assert.equal(disposed, 1);
    } finally {
        console.error = previousError;
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    }
});

test('an accidentally async builder is observed while its page fails synchronously', async () => {
    const menu = new HelpMenu({ modules: { get() { return null; } } }, { windows: new Set() });
    let observed = 0;
    const root = {};
    const article = { appendChild() {} };
    const thenable = {
        then(_resolve, reject) {
            observed += 1;
            reject(new Error('late builder failure'));
        }
    };
    const previousDocument = globalThis.document;
    const previousError = console.error;
    globalThis.document = {
        createElement() {
            return { className: '', textContent: '', nodeType: 1 };
        }
    };
    console.error = () => {};

    try {
        menu._renderBuiltPage(root, article, {
            id: 'ext.example:async-manual',
            build() { return thenable; }
        });
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(observed, 1);
        assert.equal(root._pageView, null);
    } finally {
        console.error = previousError;
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    }
});

test('every built-in related-topic link resolves', () => {
    const ids = new Set(HELP_PAGES.map((pageDef) => pageDef.id));
    const broken = HELP_PAGES.flatMap((pageDef) =>
        pageDef.related
            .filter((id) => !ids.has(id))
            .map((id) => `${pageDef.id} -> ${id}`)
    );
    assert.deepEqual(broken, []);
});
