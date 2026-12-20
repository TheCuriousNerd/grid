// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';

import CoreFeedback, {
    FEEDBACK_URL,
    FEEDBACK_WIDGET_ID,
    FEEDBACK_WIDGET_KIND
} from '../src/modules/core/feedback/index.js';
import {
    combineAbortSignals,
    FeedbackManager
} from '../src/modules/core/feedback/FeedbackManager.js';

class FakeNode {
    constructor(tag = 'div') {
        this.tagName = tag.toUpperCase();
        this.nodeType = 1;
        this.children = [];
        this.style = {};
        this.dataset = {};
        this.attributes = new Map();
        this.listeners = new Map();
        this.className = '';
        this.id = '';
        this.isConnected = false;
        this.classList = {
            add: (...names) => {
                const all = new Set(this.className.split(/\s+/).filter(Boolean));
                names.forEach((name) => all.add(name));
                this.className = [...all].join(' ');
            },
            remove: (...names) => {
                const removed = new Set(names);
                this.className = this.className
                    .split(/\s+/)
                    .filter((name) => name && !removed.has(name))
                    .join(' ');
            }
        };
    }

    append(...children) {
        for (const child of children) this.appendChild(child);
    }

    appendChild(child) {
        this.children.push(child);
        if (child && typeof child === 'object') {
            child.parentNode = this;
            child.isConnected = this.isConnected;
        }
        return child;
    }

    setAttribute(name, value) {
        this.attributes.set(name, String(value));
    }

    addEventListener(name, handler) {
        this.listeners.set(name, handler);
    }

    remove() {
        this.isConnected = false;
        if (this.parentNode) {
            this.parentNode.children = this.parentNode.children
                .filter((child) => child !== this);
        }
    }
}

test('core.feedback opens the GitHub issue list without a report payload on desktop and web', async (t) => {
    assert.equal(
        FEEDBACK_URL,
        'https://github.com/TheCuriousNerd/grid/issues'
    );

    const previousDocument = globalThis.document;
    const head = new FakeNode('head');
    head.isConnected = true;
    const nodesById = new Map();
    globalThis.document = {
        head,
        createElement(tag) {
            const node = new FakeNode(tag);
            Object.defineProperty(node, 'id', {
                get() { return this._id || ''; },
                set(value) {
                    this._id = value;
                    if (value) nodesById.set(value, this);
                }
            });
            return node;
        },
        getElementById(id) {
            return nodesById.get(id) || null;
        }
    };
    t.after(() => {
        globalThis.document = previousDocument;
    });

    const registrations = {};
    const created = [];
    const opened = [];
    const disposers = [];
    const removed = { widget: 0, help: 0 };
    const api = {
        registerWidgetKind(kind, builder, options) {
            registrations.widget = { kind, builder, options };
            return () => { removed.widget += 1; };
        },
        registerHelpPage(page, options) {
            registrations.help = { page, options };
            return () => { removed.help += 1; };
        },
        createWidget(options) {
            created.push(options);
            return { ...options };
        },
        showNotification() {
        }
    };
    const grid = {
        moduleId: 'core.feedback',
        modules: {
            get(id) {
                if (id === 'core.ui') return { api };
                if (id === 'core.browser') {
                    return {
                        api: {
                            async open(url, options) {
                                opened.push({ url, options });
                                return { desktop: false, url };
                            }
                        }
                    };
                }
                return null;
            }
        }
    };
    const ctx = {
        signal: new AbortController().signal,
        use(disposer) {
            if (typeof disposer === 'function') disposers.push(disposer);
        },
        setTimeout(callback) {
            callback();
            return 1;
        }
    };

    await CoreFeedback.onLoad(grid, ctx);
    assert.equal(registrations.widget.kind, FEEDBACK_WIDGET_KIND);
    assert.equal(registrations.widget.options.owner, 'core.feedback');
    assert.equal(registrations.widget.options.configurable, true);
    assert.deepEqual(created, [{
        id: FEEDBACK_WIDGET_ID,
        kind: FEEDBACK_WIDGET_KIND,
        params: {}
    }]);

    const widget = registrations.widget.builder();
    assert.equal(widget.chrome, 'bare');
    assert.equal(widget.width, 48);
    assert.deepEqual(widget.cornerSlot, {
        corner: 'bottom-right',
        axis: 'vertical',
        index: 4
    });
    assert.equal(widget.content.tagName, 'BUTTON');
    assert.equal(widget.content.attributes.get('aria-label'), 'Open GitHub Issues');
    assert.equal(widget.content.title, 'Open GitHub Issues');
    assert.equal(widget.ariaLabel, 'Open GitHub Issues');
    assert.match(registrations.help.page.html, /issue list/);
    assert.match(registrations.help.page.html, /Settings → UI → Buttons/);
    widget.content.listeners.get('click')({});
    assert.deepEqual(opened, [{
        url: FEEDBACK_URL,
        options: { mode: 'panel' }
    }]);

    const previousWindow = globalThis.window;
    const tabs = [];
    try {
        globalThis.window = { open: (...args) => tabs.push(args) };
        widget.content.listeners.get('click')({});
        assert.deepEqual(tabs, [[FEEDBACK_URL, '_blank', 'noopener,noreferrer']]);
        assert.match(registrations.help.page.html, /Treat reports as public/);
    } finally {
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
    }
    CoreFeedback.onDisable();
    assert.deepEqual(removed, { widget: 1, help: 1 });
    assert.equal(CoreFeedback.api.open(), null);

    CoreFeedback.onEnable();
    assert.equal(created.length, 2);
    const reloadState = CoreFeedback.onUnload(null, { reloading: true });
    assert.equal(reloadState, undefined);
    assert.deepEqual(removed, { widget: 2, help: 2 });

    const reloadDisposers = [];
    await CoreFeedback.onLoad(grid, {
        ...ctx,
        use(disposer) {
            if (typeof disposer === 'function') reloadDisposers.push(disposer);
        }
    });
    assert.equal(opened.length, 1, 'reload does not open another browser panel');
    CoreFeedback.onUnload();
    for (const dispose of reloadDisposers.reverse()) dispose();
    for (const dispose of disposers.reverse()) dispose();
});

test('fallback abort signal composition removes every installed listener', (t) => {
    const descriptor = Object.getOwnPropertyDescriptor(AbortSignal, 'any');
    Object.defineProperty(AbortSignal, 'any', {
        configurable: true,
        value: undefined
    });
    t.after(() => {
        if (descriptor) Object.defineProperty(AbortSignal, 'any', descriptor);
        else delete AbortSignal.any;
    });

    const makeSignal = () => {
        const listeners = new Set();
        return {
            aborted: false,
            listeners,
            addEventListener(_name, handler) {
                listeners.add(handler);
            },
            removeEventListener(_name, handler) {
                listeners.delete(handler);
            },
            abort() {
                this.aborted = true;
                for (const handler of [...listeners]) handler();
            }
        };
    };

    const first = makeSignal();
    const second = makeSignal();
    const combined = combineAbortSignals(first, second);
    assert.equal(first.listeners.size, 1);
    assert.equal(second.listeners.size, 1);
    first.abort();
    assert.equal(combined.signal.aborted, true);
    assert.equal(first.listeners.size, 0);
    assert.equal(second.listeners.size, 0);

    const third = makeSignal();
    const fourth = makeSignal();
    const disposable = combineAbortSignals(third, fourth);
    disposable.dispose();
    assert.equal(third.listeners.size, 0);
    assert.equal(fourth.listeners.size, 0);
});

test('repository opening resolves the server repository before navigation', async () => {
    const opened = [];
    const grid = {
        modules: {
            get(id) {
                if (id === 'core.browser') {
                    return {
                        api: {
                            async open(url) {
                                opened.push(url);
                            }
                        }
                    };
                }
                return id === 'core.ui' ? { api: {} } : null;
            }
        }
    };
    const manager = new FeedbackManager(grid, {
        signal: new AbortController().signal
    });
    manager.getStatus = async ({ refresh }) => {
        assert.equal(refresh, true);
        return { repositoryUrl: 'https://github.com/example/fork' };
    };

    assert.equal(await manager.openRepository(), true);
    assert.deepEqual(opened, ['https://github.com/example/fork']);
});
