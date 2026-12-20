// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';

import {
    codeForMobileCharacter,
    MOBILE_KEYBOARD_WIDGET_ID,
    MOBILE_KEYBOARD_WIDGET_KIND,
    MobileKeyboardWidget
} from '../src/modules/core/ui/MobileKeyboardWidget.js';

class FakeClassList {
    constructor() {
        this.values = new Set();
    }

    add(...values) {
        values.forEach((value) => this.values.add(value));
    }

    remove(...values) {
        values.forEach((value) => this.values.delete(value));
    }

    contains(value) {
        return this.values.has(value);
    }

    toggle(value, force) {
        const next = force === undefined ? !this.values.has(value) : !!force;
        if (next) this.values.add(value);
        else this.values.delete(value);
        return next;
    }
}

class FakeElement {
    constructor(tagName, documentRef) {
        this.nodeType = 1;
        this.tagName = tagName.toUpperCase();
        this.ownerDocument = documentRef;
        this.parentNode = null;
        this.children = [];
        this.listeners = new Map();
        this.attributes = new Map();
        this.dataset = {};
        this.classList = new FakeClassList();
        this.className = '';
        this.id = '';
        this.value = '';
        this.style = {};
    }

    appendChild(child) {
        child.parentNode?.removeChild?.(child);
        this.children.push(child);
        child.parentNode = this;
        return child;
    }

    removeChild(child) {
        const index = this.children.indexOf(child);
        if (index >= 0) this.children.splice(index, 1);
        child.parentNode = null;
    }

    remove() {
        this.parentNode?.removeChild?.(this);
    }

    contains(node) {
        return this === node || this.children.some((child) => child.contains?.(node));
    }

    setAttribute(name, value) {
        this.attributes.set(name, String(value));
        if (name.startsWith('data-')) {
            const key = name.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
            this.dataset[key] = String(value);
        }
    }

    getAttribute(name) {
        return this.attributes.get(name) ?? null;
    }

    addEventListener(type, listener) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type).add(listener);
    }

    dispatch(type, overrides = {}) {
        const event = {
            target: this,
            preventDefault() {},
            stopPropagation() {},
            ...overrides
        };
        for (const listener of [...(this.listeners.get(type) || [])]) listener(event);
    }

    dispatchEvent(event) {
        event.target = this;
        for (const listener of [...(this.listeners.get(event.type) || [])]) listener(event);
        return !event.defaultPrevented;
    }

    focus() {
        if (this.ownerDocument.activeElement === this) return;
        this.ownerDocument.activeElement?.blur?.();
        this.ownerDocument.activeElement = this;
        this.dispatch('focus');
    }

    blur() {
        if (this.ownerDocument.activeElement !== this) return;
        this.ownerDocument.activeElement = this.ownerDocument.body;
        this.dispatch('blur');
    }
}

class FakeDocument {
    constructor() {
        this.listeners = new Map();
        this.head = new FakeElement('head', this);
        this.body = new FakeElement('body', this);
        this.activeElement = this.body;
    }

    createElement(tagName) {
        return new FakeElement(tagName, this);
    }

    getElementById(id) {
        const find = (node) => {
            if (node.id === id) return node;
            for (const child of node.children) {
                const found = find(child);
                if (found) return found;
            }
            return null;
        };
        return find(this.head) || find(this.body);
    }

    addEventListener(type, listener) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type).add(listener);
    }

    removeEventListener(type, listener) {
        this.listeners.get(type)?.delete(listener);
    }

    dispatch(type, target) {
        for (const listener of [...(this.listeners.get(type) || [])]) {
            listener({ target });
        }
    }
}

class FakeWidgetManager {
    constructor(documentRef) {
        this.document = documentRef;
        this.kinds = new Map();
        this.widgets = new Map();
        this.registration = null;
    }

    registerKind(kind, builder, options) {
        const token = { builder, options };
        this.kinds.set(kind, token);
        this.registration = { kind, options };
        return () => {
            if (this.kinds.get(kind) !== token) return;
            this.kinds.delete(kind);
            for (const [id, widget] of [...this.widgets]) {
                if (widget.kind === kind) this.remove(id);
            }
        };
    }

    create({ id, kind }) {
        const entry = this.kinds.get(kind);
        if (!entry) return null;
        const definition = entry.builder({});
        const el = this.document.createElement('section');
        el.dataset = {};
        el.classList = new FakeClassList();
        el.appendChild(definition.content);
        this.document.body.appendChild(el);
        const handle = {
            id,
            kind,
            el,
            visible: true,
            hide: () => {
                handle.visible = false;
                definition.onVisibilityChange?.(false);
            },
            definition
        };
        this.widgets.set(id, handle);
        definition.onCreate?.(handle);
        return handle;
    }

    get(id) {
        return this.widgets.get(id) || null;
    }

    remove(id) {
        const widget = this.widgets.get(id);
        if (!widget) return false;
        this.widgets.delete(id);
        widget.definition.onDestroy?.(widget);
        widget.el.remove();
        return true;
    }
}

function harness(t, { active = false } = {}) {
    const previousDocument = globalThis.document;
    const previousKeyboardEvent = globalThis.KeyboardEvent;
    const document = new FakeDocument();
    globalThis.document = document;
    globalThis.KeyboardEvent = class FakeKeyboardEvent {
        constructor(type, init = {}) {
            this.type = type;
            this.defaultPrevented = false;
            Object.assign(this, init);
        }

        preventDefault() {
            if (this.cancelable) this.defaultPrevented = true;
        }
    };

    const listeners = new Map();
    let touchActive = active;
    const grid = {
        moduleId: 'core.ui',
        modules: {
            get(id) {
                if (id !== 'core.input') return null;
                return { api: { getTouchControls: () => ({ active: touchActive }) } };
            },
            on(event, listener) {
                if (!listeners.has(event)) listeners.set(event, new Set());
                listeners.get(event).add(listener);
            },
            off(event, listener) {
                listeners.get(event)?.delete(listener);
            },
            emit(event, payload) {
                for (const listener of [...(listeners.get(event) || [])]) listener(payload);
            }
        }
    };
    const manager = new FakeWidgetManager(document);
    const component = new MobileKeyboardWidget(grid, manager);
    component.init();

    t.after(() => {
        component.destroy();
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
        if (previousKeyboardEvent === undefined) delete globalThis.KeyboardEvent;
        else globalThis.KeyboardEvent = previousKeyboardEvent;
    });

    return {
        component,
        document,
        grid,
        manager,
        setActive(next) {
            touchActive = next;
            grid.modules.emit('touch-controls:changed', { active: next });
        }
    };
}

test('the managed keyboard launcher exists only while touch controls are active', (t) => {
    const h = harness(t);
    assert.equal(h.manager.get(MOBILE_KEYBOARD_WIDGET_ID), null);
    assert.equal(h.manager.kinds.has(MOBILE_KEYBOARD_WIDGET_KIND), false);

    h.setActive(true);
    const widget = h.manager.get(MOBILE_KEYBOARD_WIDGET_ID);
    assert.ok(widget);
    assert.equal(h.manager.registration.options.defaultVisible, true);
    assert.equal(h.manager.registration.options.configurable, true);
    assert.equal(h.manager.registration.options.defaultPlacement, 'bottom-left');
    assert.equal(widget.definition.chrome, 'bare');
    assert.deepEqual(widget.definition.cornerSlot,
        { corner: 'bottom-left', axis: 'vertical', index: 0 });

    const hide = widget.definition.contextMenuItems(widget)[0];
    assert.equal(hide.label, 'Hide this button');
    hide.action();
    assert.equal(widget.visible, false);

    h.setActive(false);
    assert.equal(h.manager.get(MOBILE_KEYBOARD_WIDGET_ID), null);
    assert.equal(h.manager.kinds.has(MOBILE_KEYBOARD_WIDGET_KIND), false);
});

test('opening focuses the keyboard proxy, hides the circle, and a page tap restores it', (t) => {
    const h = harness(t, { active: true });
    const widget = h.manager.get(MOBILE_KEYBOARD_WIDGET_ID);
    const button = h.component.button;
    assert.ok(button);

    button.dispatch('click');
    const proxy = h.component.proxy;
    assert.equal(h.document.activeElement, proxy);
    assert.equal(proxy.getAttribute('data-grid-mobile-keyboard-proxy'), 'true');
    assert.equal(proxy.tabIndex, -1, 'the programmatic proxy is not part of normal Tab navigation');
    assert.equal(widget.el.classList.contains('grid-mobile-keyboard-widget--open'), true);
    assert.equal(widget.el.dataset.keyboardOpen, 'true');

    h.document.dispatch('pointerdown', h.document.body);
    assert.equal(h.document.activeElement, h.document.body);
    assert.equal(widget.el.classList.contains('grid-mobile-keyboard-widget--open'), false);
    assert.equal(widget.el.dataset.keyboardOpen, 'false');

    button.dispatch('click');
    widget.hide();
    assert.equal(h.document.activeElement, h.document.body,
        'hiding the managed widget also dismisses the software keyboard');
});


test('the native touch target is the pre-mounted editable input and stays mounted during focus', (t) => {
    const h = harness(t, { active: true });
    const widget = h.manager.get(MOBILE_KEYBOARD_WIDGET_ID);
    const content = widget.definition.content;
    const proxy = h.component.proxy;
    assert.ok(proxy, 'the input exists before any gesture rather than being created by a click');
    assert.equal(proxy.type, 'text');
    assert.equal(proxy.getAttribute('inputmode'), 'text');
    assert.equal(proxy.getAttribute('autocorrect'), 'off');
    assert.equal(proxy.parentNode, content);
    assert.ok(content.contains(h.component.button));
    assert.ok(h.document.body.contains(proxy));

    // Native input activation focuses the touched field directly. No button
    // click, delayed callback, or programmatic focus proxy is needed.
    h.component._openKeyboard = () => assert.fail('native input focus must not depend on button click');
    proxy.focus();
    assert.equal(h.document.activeElement, proxy);
    assert.equal(widget.el.dataset.keyboardOpen, 'true');
    assert.equal(proxy.parentNode, content, 'focus must not reparent the live input');
    assert.notEqual(proxy.hidden, true);
    assert.notEqual(content.hidden, true);
    assert.notEqual(widget.el.hidden, true);
    h.document.dispatch('pointerdown', proxy);
    h.document.dispatch('touchstart', proxy);
    assert.equal(h.document.activeElement, proxy, 'touching the editable target cannot dismiss it');

    h.document.dispatch('touchstart', h.document.body);
    assert.equal(h.document.activeElement, h.document.body);
    assert.equal(widget.el.dataset.keyboardOpen, 'false');
    assert.equal(proxy.parentNode, content, 'the same input remains ready for the next native tap');
});

test('keyboard target has a real touch box and opening hides only the icon', (t) => {
    const h = harness(t, { active: true });
    const css = h.document.getElementById('grid-mobile-keyboard-widget-styles').textContent;
    const target = css.match(/^\s*\.grid-mobile-keyboard-proxy\s*\{([^}]+)\}/m)?.[1];
    assert.ok(target);
    assert.match(target, /width:\s*48px/);
    assert.match(target, /height:\s*48px/);
    assert.match(target, /pointer-events:\s*auto/);
    assert.match(target, /opacity:\s*1\s*;/);
    assert.doesNotMatch(target, /clip-path|visibility:\s*hidden|display:\s*none/);
    const openTarget = css.match(/\.grid-mobile-keyboard-widget--open \.grid-mobile-keyboard-proxy\s*\{([^}]+)\}/)?.[1];
    assert.ok(openTarget);
    assert.doesNotMatch(openTarget, /visibility|display|opacity|clip-path/,
        'DOM focus must not hide the input or its ancestor before WebKit opens the keyboard');
    assert.doesNotMatch(css, /\.grid-mobile-keyboard-widget--open\s*\{[^}]*visibility:\s*hidden/);
    assert.match(css, /\.grid-mobile-keyboard-widget--open \.grid-mobile-keyboard-button\s*\{\s*visibility:\s*hidden/);
});

test('input dependency reload twice replaces the native touch target and releases old focus', (t) => {
    const h = harness(t, { active: true });
    for (let iteration = 0; iteration < 2; iteration++) {
        const previous = h.component.proxy;
        previous.focus();
        assert.equal(h.document.activeElement, previous);
        h.grid.modules.emit('module:unloaded', { id: 'core.input' });
        assert.equal(h.document.activeElement, h.document.body);
        assert.equal(h.document.body.contains(previous), false);
        assert.equal(h.manager.get(MOBILE_KEYBOARD_WIDGET_ID), null);
        h.grid.modules.emit('module:loaded', { id: 'core.input' });
        const current = h.component.proxy;
        assert.ok(current);
        assert.notEqual(current, previous);
        assert.ok(h.document.body.contains(current));
        assert.equal(h.manager.get(MOBILE_KEYBOARD_WIDGET_ID).el.dataset.keyboardOpen, undefined);
    }
});

test('text input falls back to binding-shaped key events without duplicating usable keydown', (t) => {
    const h = harness(t, { active: true });
    h.component.button.dispatch('click');
    const proxy = h.component.proxy;
    const synthetic = [];
    proxy.addEventListener('keydown', (event) => {
        if (event instanceof globalThis.KeyboardEvent) synthetic.push([event.type, event.code]);
    });
    proxy.addEventListener('keyup', (event) => {
        if (event instanceof globalThis.KeyboardEvent) synthetic.push([event.type, event.code]);
    });

    // A software keyboard with a hardware-style code has already reached
    // InputController; its following text insertion must not fire twice.
    proxy.dispatch('keydown', { key: 'w', code: 'KeyW' });
    proxy.value = 'w';
    proxy.dispatch('input', { data: 'w', isComposing: false });
    assert.deepEqual(synthetic, []);
    assert.equal(proxy.value, '');

    // IME/mobile paths frequently report Unidentified and only commit useful
    // characters through input. Those characters become ordinary Grid codes.
    proxy.dispatch('keydown', { key: 'a', code: 'Unidentified' });
    proxy.value = 'as';
    proxy.dispatch('input', { data: 'as', isComposing: false });
    assert.deepEqual(synthetic, [
        ['keydown', 'KeyA'],
        ['keyup', 'KeyA'],
        ['keydown', 'KeyS'],
        ['keyup', 'KeyS']
    ]);

    // Do not clear an in-progress composition; translate only its committed
    // final input so swipe/IME text still has one reliable fallback stream.
    synthetic.length = 0;
    proxy.value = 'd';
    proxy.dispatch('input', { data: 'd', isComposing: true });
    assert.equal(proxy.value, 'd');
    assert.deepEqual(synthetic, []);
    proxy.dispatch('input', { data: 'd', isComposing: false });
    assert.deepEqual(synthetic, [
        ['keydown', 'KeyD'],
        ['keyup', 'KeyD']
    ]);
    assert.equal(proxy.value, '');
});

test('mobile text characters map to the same codes as physical bindings', () => {
    assert.equal(codeForMobileCharacter('w'), 'KeyW');
    assert.equal(codeForMobileCharacter('W'), 'KeyW');
    assert.equal(codeForMobileCharacter('7'), 'Digit7');
    assert.equal(codeForMobileCharacter(' '), 'Space');
    assert.equal(codeForMobileCharacter('/'), 'Slash');
    assert.equal(codeForMobileCharacter('🙂'), null);
    assert.equal(codeForMobileCharacter('ab'), null);
});
