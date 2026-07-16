import assert from 'node:assert/strict';
import test from 'node:test';

import {
    FPSCounter,
    FPS_WIDGET_ID,
    FPS_WIDGET_KIND
} from '../src/modules/core/ui/FPSCounter.js';

class FakeElement {
    constructor(tagName) {
        this.tagName = String(tagName).toUpperCase();
        this.children = [];
        this.parentNode = null;
        this.attributes = new Map();
        this.dataset = {};
        this.className = '';
        this.id = '';
        this.textContent = '';
    }

    append(...nodes) {
        for (const node of nodes) this.appendChild(node);
    }

    appendChild(node) {
        this.children.push(node);
        node.parentNode = this;
        return node;
    }

    remove() {
        if (!this.parentNode) return;
        const index = this.parentNode.children.indexOf(this);
        if (index >= 0) this.parentNode.children.splice(index, 1);
        this.parentNode = null;
    }

    setAttribute(name, value) {
        this.attributes.set(name, String(value));
    }

    getAttribute(name) {
        return this.attributes.get(name) ?? null;
    }
}

function installFakeDOM(t) {
    const head = new FakeElement('head');
    const listeners = new Map();
    const document = {
        head,
        visibilityState: 'visible',
        createElement: (tagName) => new FakeElement(tagName),
        getElementById(id) {
            return head.children.find((child) => child.id === id) || null;
        },
        addEventListener(type, listener) {
            if (!listeners.has(type)) listeners.set(type, []);
            listeners.get(type).push(listener);
        },
        removeEventListener(type, listener) {
            const entries = listeners.get(type) || [];
            listeners.set(type, entries.filter((entry) => entry !== listener));
        }
    };
    globalThis.document = document;
    t.after(() => {
        delete globalThis.document;
    });
    return { document, listeners };
}

test('FPS widget is configurable, defaults off, and samples only while visible', (t) => {
    const { document } = installFakeDOM(t);
    const moduleListeners = new Map();
    const animationFrames = [];
    const ctx = {
        requestAnimationFrame(callback) {
            animationFrames.push(callback);
            return animationFrames.length;
        }
    };
    const grid = {
        moduleId: 'core.ui',
        modules: {
            on(event, listener) {
                if (!moduleListeners.has(event)) moduleListeners.set(event, []);
                moduleListeners.get(event).push(listener);
            }
        }
    };

    const widgetManager = {
        entry: null,
        widget: { id: FPS_WIDGET_ID, kind: FPS_WIDGET_KIND, visible: true },
        removed: null,
        unregistered: false,
        registerKind(kind, builder, options) {
            this.entry = { kind, builder, options };
            return () => {
                this.widget?._definition?.onDestroy?.();
                this.widget = null;
                this.unregistered = true;
            };
        },
        remove(id) {
            this.removed = id;
            if (this.widget?.id === id) this.widget = null;
            return true;
        },
        create({ id, kind }) {
            const definition = this.entry.builder({});
            this.widget = {
                id,
                kind,
                visible: this.entry.options.defaultVisible,
                _definition: definition
            };
            return this.widget;
        },
        get(id) {
            return this.widget?.id === id ? this.widget : null;
        }
    };

    const counter = new FPSCounter(grid, widgetManager, ctx);
    counter.init();

    assert.equal(widgetManager.entry.kind, FPS_WIDGET_KIND);
    assert.equal(widgetManager.entry.options.defaultVisible, false);
    assert.equal(widgetManager.entry.options.configurable, true);
    assert.equal(widgetManager.entry.options.defaultPlacement, 'top-right');
    assert.equal(widgetManager.removed, FPS_WIDGET_ID, 'restored DOM should be rebuilt from the live counter');
    assert.equal(widgetManager.widget.id, FPS_WIDGET_ID);
    assert.equal(counter.valueEl.textContent, '—');

    assert.equal(animationFrames.length, 0, 'hidden widgets should not schedule frame sampling');
    assert.equal(counter.valueEl.textContent, '—', 'hidden widgets should not sample frames');

    widgetManager.widget.visible = true;
    for (const listener of moduleListeners.get('widget:visibility-changed') || []) {
        listener({ id: FPS_WIDGET_ID, visible: true });
    }
    for (let frame = 0; frame <= 60; frame += 1) {
        const callback = animationFrames.shift();
        assert.ok(callback, 'visible widget should keep its frame loop scheduled');
        callback(frame * (1000 / 60));
    }

    assert.equal(counter.valueEl.textContent, '60');
    assert.equal(counter.valueEl.dataset.tone, 'high');
    assert.equal(counter.valueEl.getAttribute('aria-label'), '60 frames per second');

    document.visibilityState = 'hidden';
    animationFrames.shift()?.(2000);
    assert.equal(animationFrames.length, 0, 'frame loop should stop in background tabs');
    assert.equal(counter.valueEl.textContent, '60', 'background tabs should not affect the reading');

    counter.destroy();
    assert.equal(widgetManager.unregistered, true);
    assert.equal(document.getElementById('grid-fps-counter-styles'), null);
});
