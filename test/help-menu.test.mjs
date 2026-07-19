import assert from 'node:assert/strict';
import test from 'node:test';

import { HELP_PAGES } from '../src/modules/core/ui/HelpContent.js';
import {
    HelpMenu,
    normalizeHelpWindowState
} from '../src/modules/core/ui/HelpMenu.js';
import { HelpRegistry } from '../src/modules/core/ui/HelpRegistry.js';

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
