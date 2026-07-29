import assert from 'node:assert/strict';
import test from 'node:test';

import CoreFeedback, {
    FEEDBACK_WIDGET_ID,
    FEEDBACK_WIDGET_KIND,
    FEEDBACK_WINDOW_KIND
} from '../src/modules/core/feedback/index.js';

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

test('core.feedback registers an isolated managed launcher and window kind', async (t) => {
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
    const disposers = [];
    const api = {
        registerWindowKind(kind, builder) {
            registrations.window = { kind, builder };
            return () => {};
        },
        registerWidgetKind(kind, builder, options) {
            registrations.widget = { kind, builder, options };
            return () => {};
        },
        registerHelpPage(page, options) {
            registrations.help = { page, options };
            return () => {};
        },
        createWidget(options) {
            created.push(options);
            return { ...options };
        }
    };
    const grid = {
        moduleId: 'core.feedback',
        modules: {
            get(id) {
                return id === 'core.ui' ? { api } : null;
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
    assert.equal(registrations.window.kind, FEEDBACK_WINDOW_KIND);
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
        index: 2
    });
    assert.equal(widget.content.tagName, 'BUTTON');
    assert.equal(widget.content.attributes.get('aria-label'), 'Send feedback');
    assert.match(registrations.help.page.html, /Settings → Widgets/);

    CoreFeedback.onUnload();
    for (const dispose of disposers.reverse()) dispose();
});
