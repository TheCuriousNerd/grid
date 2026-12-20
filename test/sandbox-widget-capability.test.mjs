// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';

import { WidgetManager } from '../src/modules/core/ui/WidgetManager.js';
import { createWidgetCapability } from '../src/core/sandbox/WidgetCapability.js';

const WIDGET_LAYOUT_KEY = 'widgetLayout:v1';

function clone(value) {
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

class FakeClassList {
    constructor(element) {
        this.element = element;
    }

    _tokens() {
        return new Set(this.element.className.split(/\s+/).filter(Boolean));
    }

    _write(tokens) {
        this.element.className = [...tokens].join(' ');
    }

    add(...names) {
        const tokens = this._tokens();
        names.forEach((name) => tokens.add(name));
        this._write(tokens);
    }

    remove(...names) {
        const tokens = this._tokens();
        names.forEach((name) => tokens.delete(name));
        this._write(tokens);
    }

    contains(name) {
        return this._tokens().has(name);
    }

    toggle(name, force) {
        const tokens = this._tokens();
        const enabled = force === undefined ? !tokens.has(name) : !!force;
        if (enabled) tokens.add(name);
        else tokens.delete(name);
        this._write(tokens);
        return enabled;
    }
}

class FakeNode {
    constructor(nodeType) {
        this.nodeType = nodeType;
        this.parentNode = null;
    }

    remove() {
        this.parentNode?.removeChild(this);
    }
}

class FakeTextNode extends FakeNode {
    constructor(text) {
        super(3);
        this.textContent = text;
    }
}

class FakeElement extends FakeNode {
    constructor(tagName) {
        super(1);
        this.tagName = tagName.toUpperCase();
        this.children = [];
        this.style = {};
        this.dataset = {};
        this.attributes = new Map();
        this.className = '';
        this.classList = new FakeClassList(this);
        this.id = '';
        this.hidden = false;
        this.textContent = '';
        this.listeners = new Map();
    }

    append(...nodes) {
        nodes.forEach((node) => this.appendChild(node));
    }

    appendChild(node) {
        if (node.parentNode) node.parentNode.removeChild(node);
        this.children.push(node);
        node.parentNode = this;
        return node;
    }

    removeChild(node) {
        const index = this.children.indexOf(node);
        if (index === -1) throw new Error('Node is not a child');
        this.children.splice(index, 1);
        node.parentNode = null;
        return node;
    }

    replaceChildren(...nodes) {
        if (this.children.some(child => child === document.activeElement || child.contains?.(document.activeElement))) {
            document.activeElement = document.body;
        }
        for (const child of this.children) child.parentNode = null;
        this.children = [];
        this.append(...nodes);
    }

    contains(node) {
        return this === node || this.children.some((child) => child.contains?.(node));
    }

    setAttribute(name, value) {
        this.attributes.set(name, String(value));
    }

    getAttribute(name) {
        return this.attributes.get(name) ?? null;
    }

    addEventListener(type, listener) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push(listener);
    }
}

class FakeDocument {
    constructor() {
        this.head = new FakeElement('head');
        this.body = new FakeElement('body');
        this.activeElement = this.body;
    }

    createElement(tagName) {
        return new FakeElement(tagName);
    }

    createTextNode(text) {
        return new FakeTextNode(String(text));
    }

    getElementById(id) {
        const find = (node) => {
            if (node.id === id) return node;
            for (const child of node.children || []) {
                const match = find(child);
                if (match) return match;
            }
            return null;
        };
        return find(this.head) || find(this.body);
    }
}

FakeElement.prototype.removeEventListener = function(type, listener) {
    this.listeners.set(type, (this.listeners.get(type) || []).filter(value => value !== listener));
};
FakeElement.prototype.dispatch = function(type, extra = {}) {
    for (const listener of [...(this.listeners.get(type) || [])]) listener({ target: this, isTrusted: true, ...extra });
};
Object.defineProperty(FakeElement.prototype, 'parentElement', { get() { return this.parentNode; } });
FakeElement.prototype.focus = function(options) {
    this.focusCalls ||= [];
    this.focusCalls.push(options);
    document.activeElement = this;
};

function harness(t) {
    const previousDocument = globalThis.document;
    globalThis.document = new FakeDocument();
    const storage = new Map();
    const writes = [];
    const events = [];
    const listeners = new Map();
    const contexts = [];
    const capabilities = [];
    let current = true;
    const storageApi = { get: (key, fallback) => storage.has(key) ? clone(storage.get(key)) : fallback,
        set(key, value) { storage.set(key, clone(value)); writes.push(key); } };
    let widgetManager;
    const api = {
        registerWidgetKind: (...args) => widgetManager.registerKind(...args),
        createWidget: (...args) => widgetManager.create(...args),
        getWidget: (...args) => widgetManager.get(...args),
        removeWidget: (...args) => widgetManager.remove(...args),
    };
    const grid = { moduleId: 'ext.widget-test', modules: {
        get(id) { return id === 'core.ui' ? { api, widgetManager } : id === 'core.storage' ? { api: storageApi } : null; },
        on(name, fn) { if (!listeners.has(name)) listeners.set(name, new Set()); listeners.get(name).add(fn); },
        emit(name, value) { for (const fn of listeners.get(name) || []) fn(value); },
    } };
    const root = document.createElement('div'); document.body.append(root);
    widgetManager = new WidgetManager(grid, { root }); widgetManager.init();
    const create = () => {
        const adopted = [];
        const abort = new AbortController();
        const ctx = { signal: abort.signal, use: value => { adopted.push(value); return value; } };
        contexts.push({ adopted, abort });
        const capability = createWidgetCapability({ grid, ctx, moduleId: grid.moduleId, isCurrent: () => current,
            emit: (event, data) => events.push({ event, data }) });
        capabilities.push(capability);
        return { capability, abort, adopted, run: (name, args) => capability.operations[`widget.${name}`].run(args) };
    };
    t.after(() => {
        for (const capability of capabilities.reverse()) capability.dispose();
        widgetManager.destroy();
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    });
    return { create, grid, api, widgetManager, events, storage, writes, stale: () => { current = false; } };
}
const definition = (id = 'status') => ({ id, title: 'Status', text: '<img src=x>\nA literal note', actions: [{ id: 'refresh', label: 'Refresh' }] });
const stable = (id = 'status') => `ext.widget-test:sandbox-widget:${id}`;
const content = widget => widget.body.children[0];
const buttons = widget => content(widget).children.filter(node => node.tagName === 'BUTTON');

test('widgets use real owner-aware WidgetManager registrations and host-rendered literal text', t => {
    const h = harness(t), c = h.create();
    const handle = c.run('create', definition());
    const widget = h.widgetManager.get(stable());
    assert.match(handle, /^[a-f0-9-]{36}$/);
    assert.equal(widget.owner, h.grid.moduleId);
    assert.equal(widget.kind, stable());
    assert.equal(widget.configurable, true);
    assert.equal(widget._options.chrome, 'full');
    assert.equal(widget._options.draggable, true);
    assert.equal(widget._options.dismissible, true);
    assert.equal(widget.placement, 'top-right');
    assert.match(widget.titleEl.textContent, /^ext\.widget-test · sandbox-v1 · Status$/);
    assert.equal(content(widget).children[0].textContent, '<img src=x>\nA literal note');
    assert.equal(buttons(widget)[0].textContent, 'Refresh');
    assert.equal(buttons(widget)[0].type, 'button');
    assert.ok(Object.values(c.capability.operations).every(value => value.permission === 'ui.widgets'));
    assert.equal(c.adopted.length, 2, 'context owns the factory and token-aware kind disposer');
});

test('widgets reject unknown schema, spoofed IDs, HTML/style/URL fields and oversized text or actions', t => {
    const h = harness(t), c = h.create();
    for (const patch of [{ html: '<b>x</b>' }, { style: 'position:fixed' }, { url: 'https://example.com' },
        { owner: 'ext.victim' }, { visible: true }, { x: 20 }, { id: '../../victim' }, { id: '_bad' },
        { id: 'x'.repeat(49) }, { title: '' }, { title: 'x'.repeat(81) }, { title: 'a\u202eb' },
        { text: 'x'.repeat(2049) }, { placement: 'free' }, { actions: [{ id: 'x', label: 'X', click: 'code' }] },
        { actions: [{ id: 'x', label: 'X', disabled: 'false' }] }, { actions: [{ id: 'x', label: '' }] },
        { actions: [{ id: 'x', label: 'X' }, { id: 'x', label: 'Y' }] }, { actions: Array(1) },
        { actions: Array.from({ length: 5 }, (_, i) => ({ id: `id${i}`, label: 'X' })) }]) {
        assert.throws(() => c.run('create', { ...definition(), ...patch }));
    }
    assert.equal(h.widgetManager.widgets.size, 0);
    assert.equal(h.widgetManager.kinds.size, 0);
});

test('only genuine enabled current button actions cross the broker, and hidden/collapsed widgets cannot send actions', t => {
    const h = harness(t), c = h.create();
    const handle = c.run('create', { ...definition(), actions: [{ id: 'refresh', label: 'Refresh' }, { id: 'off', label: 'Disabled', disabled: true }] });
    const widget = h.widgetManager.get(stable()), [button, disabled] = buttons(widget);
    button.dispatch('click', { isTrusted: false });
    button.dispatch('click', { target: disabled });
    disabled.dispatch('click');
    assert.equal(h.events.length, 0);
    button.dispatch('click');
    assert.deepEqual(h.events, [{ event: 'widget.action', data: { handle, id: 'refresh' } }]);
    widget.hide(); button.dispatch('click');
    widget.show(); widget.collapse(); button.dispatch('click');
    widget.expand(); button.dispatch('click');
    assert.equal(h.events.length, 2);
});

test('updates are validated before mutation and retire detached action listeners without changing user layout', t => {
    const h = harness(t), c = h.create();
    const handle = c.run('create', definition());
    const widget = h.widgetManager.get(stable());
    const old = buttons(widget)[0], callback = old.listeners.get('click')[0];
    widget.setPlacement('bottom-left', 3); widget.hide(); widget.collapse(); widget.setMovementLocked(true);
    const layout = clone(h.storage.get(WIDGET_LAYOUT_KEY));
    assert.throws(() => c.run('update', { handle, text: 'bad', html: 'x' }));
    assert.throws(() => c.run('update', { handle }));
    assert.equal(content(widget).children[0].textContent, definition().text);
    c.run('update', { handle, title: 'Updated', text: 'New text', actions: [{ id: 'open', label: 'Open' }] });
    callback({ isTrusted: true, target: old });
    assert.equal(old.listeners.get('click').length, 0);
    assert.equal(h.events.length, 0);
    assert.equal(content(widget).children[0].textContent, 'New text');
    assert.match(widget.titleEl.textContent, /Updated$/);
    assert.deepEqual(h.storage.get(WIDGET_LAYOUT_KEY), layout);
    assert.equal(widget.visible, false); assert.equal(widget.collapsed, true); assert.equal(widget.movementLocked, true);
    widget.show(); widget.expand(); buttons(widget)[0].dispatch('click');
    assert.deepEqual(h.events.at(-1), { event: 'widget.action', data: { handle, id: 'open' } });
});

test('same stable identity restores placement, free coordinates, lock, collapse and visibility across runtime reload', t => {
    const h = harness(t), first = h.create();
    const oldHandle = first.run('create', definition());
    const oldWidget = h.widgetManager.get(stable()), oldButton = buttons(oldWidget)[0];
    const late = oldButton.listeners.get('click')[0];
    oldWidget.setPlacement('bottom-left', 5); oldWidget.setPosition(100, 120);
    oldWidget.setMovementLocked(true); oldWidget.hide(); oldWidget.collapse();
    const layout = clone(h.storage.get(WIDGET_LAYOUT_KEY));
    first.capability.dispose();
    assert.equal(h.widgetManager.get(stable()), null);
    assert.equal(h.widgetManager.kinds.size, 0);
    const second = h.create(), nextHandle = second.run('create', definition());
    const widget = h.widgetManager.get(stable());
    assert.notEqual(oldHandle, nextHandle);
    assert.equal(widget.placement, 'bottom-left'); assert.equal(widget.order, 5);
    assert.equal(widget.x, 100); assert.equal(widget.y, 120);
    assert.equal(widget.movementLocked, true); assert.equal(widget.visible, false); assert.equal(widget.collapsed, true);
    assert.deepEqual(h.storage.get(WIDGET_LAYOUT_KEY), layout);
    for (const adopted of [...first.adopted].reverse()) adopted();
    assert.equal(h.widgetManager.get(stable()), widget, 'old context disposers cannot remove a new registration');
    late({ isTrusted: true, target: oldButton });
    assert.equal(h.events.length, 0);
    assert.throws(() => first.run('update', { handle: oldHandle, text: 'late' }), /revoked/);
    assert.throws(() => second.run('remove', { handle: oldHandle }), /stale/);
    assert.ok(h.writes.every(key => key === WIDGET_LAYOUT_KEY), 'layout is written only by the actual WidgetManager');
});

test('text updates preserve the same enabled focused action without scrolling, allowing repeated keyboard activation', t => {
    const h = harness(t), c = h.create();
    const handle = c.run('create', definition());
    const widget = h.widgetManager.get(stable());
    let button = buttons(widget)[0];
    button.focus();
    for (const text of ['One action', 'Two actions']) {
        document.activeElement.dispatch('click');
        c.run('update', { handle, text });
        const replacement = buttons(widget)[0];
        assert.notEqual(replacement, button);
        assert.equal(document.activeElement, replacement);
        assert.deepEqual(replacement.focusCalls, [{ preventScroll: true }]);
        button = replacement;
    }
    assert.equal(h.events.length, 2);
    assert.ok(h.events.every(event => event.data.id === 'refresh'));
});

test('widget updates never focus removed or disabled actions or steal another control\'s focus', t => {
    const h = harness(t), c = h.create();
    const handle = c.run('create', definition());
    const widget = h.widgetManager.get(stable());
    buttons(widget)[0].focus();
    c.run('update', { handle, actions: [{ id: 'other', label: 'Other action' }] });
    assert.equal(document.activeElement, document.body);
    assert.equal(buttons(widget)[0].focusCalls, undefined, 'a different action cannot inherit focus');
    buttons(widget)[0].focus();
    c.run('update', { handle, actions: [{ id: 'other', label: 'Other action', disabled: true }] });
    assert.equal(document.activeElement, document.body);
    assert.equal(buttons(widget)[0].focusCalls, undefined, 'a disabled action cannot inherit focus');
    const outside = document.createElement('input'); document.body.appendChild(outside); outside.focus();
    c.run('update', { handle, text: 'Background status update', actions: [{ id: 'other', label: 'Other action' }] });
    assert.equal(document.activeElement, outside);
    assert.equal(buttons(widget)[0].focusCalls, undefined);
    buttons(widget)[0].focus();
    const setContent = widget.setContent;
    widget.setContent = value => { const result = setContent(value); outside.focus(); return result; };
    c.run('update', { handle, text: 'A host focus transition during replacement' });
    assert.equal(document.activeElement, outside);
    assert.equal(buttons(widget)[0].focusCalls, undefined, 'focus transferred by the host during replacement is respected');
});

test('widget and identity quotas are bounded; remove keeps layout and allows the stable local ID to be recreated', t => {
    const h = harness(t), c = h.create();
    let handle = c.run('create', definition('one'));
    const two = c.run('create', definition('two'));
    assert.throws(() => c.run('create', definition('three')), /quota/);
    assert.throws(() => c.run('create', definition('one')), /quota|active/);
    const saved = clone(h.storage.get(WIDGET_LAYOUT_KEY)[stable('one')]);
    c.run('remove', { handle });
    assert.deepEqual(h.storage.get(WIDGET_LAYOUT_KEY)[stable('one')], saved);
    assert.throws(() => c.run('remove', { handle }), /stale/);
    handle = c.run('create', definition('one'));
    c.run('remove', { handle }); c.run('remove', { handle: two });
    for (const id of ['three', 'four']) c.run('remove', { handle: c.run('create', definition(id)) });
    assert.throws(() => c.run('create', definition('five')), /identity quota/);
    assert.equal(c.adopted.length, 5, 'at most four kind disposers remain context-owned');
});

test('cleanup removes only owned widgets and registrations, without taking over existing foreign IDs', t => {
    const h = harness(t), c = h.create();
    h.widgetManager.registerKind(stable('foreign'), () => ({ content: document.createElement('div') }), { owner: 'ext.foreign' });
    const foreign = h.widgetManager.create({ id: stable('foreign'), kind: stable('foreign') });
    assert.throws(() => c.run('create', definition('foreign')), /occupied/);
    const handle = c.run('create', definition());
    h.widgetManager.registerKind(stable(), () => ({ content: document.createElement('div') }), { owner: 'ext.foreign', replace: true });
    const replacement = h.widgetManager.create({ id: stable(), kind: stable() });
    // A token-aware old disposer must leave the new foreign registration and
    // instance alone even when they deliberately reuse the stable name.
    c.run('remove', { handle });
    assert.equal(h.widgetManager.get(stable()), replacement);
    c.capability.dispose();
    assert.equal(h.widgetManager.get(stable()), replacement);
    assert.equal(h.widgetManager.get(stable('foreign')), foreign);
    assert.equal(h.widgetManager.kinds.get(stable('foreign')).owner, 'ext.foreign');
});

test('abort and stale generations revoke widgets, listeners and saved-builder callbacks', t => {
    const h = harness(t);
    for (const mode of ['abort', 'stale']) {
        const c = h.create();
        const handle = c.run('create', definition());
        const widget = h.widgetManager.get(stable()), button = buttons(widget)[0], callback = button.listeners.get('click')[0];
        const savedBuilder = h.widgetManager.kinds.get(stable()).builder;
        if (mode === 'abort') c.abort.abort(); else h.stale();
        callback({ isTrusted: true, target: button });
        assert.equal(h.events.length, 0);
        assert.throws(() => c.run('update', { handle, text: 'late' }), /revoked/);
        assert.equal(h.widgetManager.get(stable()), null);
        assert.equal(h.widgetManager.kinds.size, 0);
        assert.equal(button.listeners.get('click').length, 0);
        assert.equal(savedBuilder(), null, 'a carried stale builder never revives a callback');
    }
});
