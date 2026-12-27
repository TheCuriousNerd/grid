// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';

import { WidgetManager } from '../src/modules/core/ui/WidgetManager.js';
import {
    CHAT_TOGGLE_WIDGET_ID,
    ChatPanel
} from '../src/modules/core/ui/ChatPanel.js';
import {
    PTT_WIDGET_ID,
    PushToTalkWidget
} from '../src/modules/core/ui/PushToTalkWidget.js';
import {
    FLATLAND_WIDGET_ID,
    FlatlandWidget
} from '../src/modules/core/ui/FlatlandWidget.js';

const WIDGET_LAYOUT_KEY = 'widgetLayout:v1';
const flush = () => new Promise((resolve) => setImmediate(resolve));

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
        const on = force === undefined ? !tokens.has(name) : !!force;
        if (on) tokens.add(name);
        else tokens.delete(name);
        this._write(tokens);
        return on;
    }
}

class FakeElement {
    constructor(tagName) {
        this.nodeType = 1;
        this.tagName = tagName.toUpperCase();
        this.parentNode = null;
        this.children = [];
        this.listeners = new Map();
        this.attributes = new Map();
        this.dataset = {};
        this.className = '';
        this.classList = new FakeClassList(this);
        this.id = '';
        this.hidden = false;
        this.disabled = false;
        this.title = '';
        this.textContent = '';
        this.innerHTML = '';
        this.properties = new Map();
        this.style = {
            setProperty: (name, value) => this.properties.set(name, value),
            getPropertyValue: (name) => this.properties.get(name) ?? ''
        };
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
        if (index >= 0) this.children.splice(index, 1);
        node.parentNode = null;
        return node;
    }

    replaceChildren(...nodes) {
        for (const child of this.children) child.parentNode = null;
        this.children = [];
        this.append(...nodes);
    }

    remove() {
        this.parentNode?.removeChild(this);
    }

    contains(node) {
        return this === node || this.children.some((child) => child.contains?.(node));
    }

    closest(selector) {
        let node = this;
        while (node) {
            if (selector.split(',').some((part) => {
                const one = part.trim();
                if (one.startsWith('#')) return node.id === one.slice(1);
                if (one.startsWith('.')) return node.classList.contains(one.slice(1));
                return node.tagName === one.toUpperCase();
            })) return node;
            node = node.parentNode;
        }
        return null;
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

    dispatch(type, overrides = {}) {
        const event = {
            button: 0,
            code: '',
            clientX: 0,
            clientY: 0,
            repeat: false,
            target: this,
            preventDefault() {},
            stopPropagation() {},
            ...overrides
        };
        for (const listener of this.listeners.get(type) || []) listener(event);
        return event;
    }

    setPointerCapture(pointerId) {
        this.capturedPointer = pointerId;
    }

    releasePointerCapture(pointerId) {
        if (this.capturedPointer === pointerId) this.capturedPointer = null;
    }

    getBoundingClientRect() {
        return this._rect || { left: 0, top: 0, width: 48, height: 48 };
    }
}

class FakeDocument {
    constructor() {
        this.head = new FakeElement('head');
        this.body = new FakeElement('body');
        this.visibilityState = 'visible';
        this.listeners = new Map();
    }

    addEventListener(type, listener) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type).add(listener);
    }

    removeEventListener(type, listener) {
        this.listeners.get(type)?.delete(listener);
    }

    dispatch(type) {
        for (const listener of [...(this.listeners.get(type) || [])]) listener({});
    }

    createElement(tagName) {
        return new FakeElement(tagName);
    }

    createTextNode(text) {
        const node = new FakeElement('#text');
        node.nodeType = 3;
        node.textContent = String(text);
        return node;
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

// Mirrors the contract VoiceManager exposes through core.voice, including
// push-to-talk gating, so the widget is exercised against real semantics.
function fakeVoice({ enabled = false } = {}) {
    const listeners = new Map();
    const calls = [];
    const state = { enabled, muted: false, held: false, speaking: false, mode: 'voice-activity' };
    const emit = (event, payload = {}) => {
        for (const cb of listeners.get(event) || []) cb(payload);
    };
    const api = {
        state,
        calls,
        enableMicrophone: async () => {
            calls.push('enable');
            if (state.failEnable) throw new Error(state.failEnable);
            state.enabled = true;
            emit('microphone-enabled');
            return {};
        },
        disableMicrophone: () => { state.enabled = false; emit('microphone-disabled'); },
        isEnabled: () => state.enabled,
        isMuted: () => state.muted,
        isSpeaking: () => state.speaking && api.isTransmitting(),
        getAudioLevel: () => state.level || 0,
        mute: () => { state.muted = true; emit('muted'); },
        unmute: () => { state.muted = false; emit('unmuted'); },
        setPushToTalkActive: (active) => {
            const held = active === true;
            if (held === state.held) return api.isTransmitting();
            state.held = held;
            calls.push(held ? 'ptt-down' : 'ptt-up');
            emit(held ? 'push-to-talk-start' : 'push-to-talk-stop');
            return api.isTransmitting();
        },
        getTransmitMode: () => state.mode,
        setTransmitMode: (mode) => { state.mode = mode; emit('transmit-mode-changed', { mode }); },
        isTransmitting: () => {
            if (!state.enabled || state.muted) return false;
            return state.mode !== 'push-to-talk' || state.held;
        },
        on: (event, cb) => {
            if (!listeners.has(event)) listeners.set(event, new Set());
            listeners.get(event).add(cb);
        },
        off: (event, cb) => listeners.get(event)?.delete(cb)
    };
    return api;
}

function fakeScene({ mode = 'spatial' } = {}) {
    const state = { mode };
    return {
        state,
        getViewMode: () => state.mode,
        toggleFlatlandMode: () => {
            state.mode = state.mode === 'flatland' ? 'spatial' : 'flatland';
            return state.mode;
        }
    };
}

function harness(t, {
    layout = {},
    settings = {},
    voice = fakeVoice(),
    scene = fakeScene(),
    bindings = []
} = {}) {
    const previousDocument = globalThis.document;
    const previousWindow = globalThis.window;
    const document = new FakeDocument();
    globalThis.document = document;
    const windowListeners = new Map();
    globalThis.window = {
        innerWidth: 1200,
        innerHeight: 800,
        addEventListener: (type, fn) => {
            if (!windowListeners.has(type)) windowListeners.set(type, new Set());
            windowListeners.get(type).add(fn);
        },
        removeEventListener: (type, fn) => windowListeners.get(type)?.delete(fn)
    };

    // A box, so a test can swap in a late-arriving core.voice.
    const voiceRef = { api: voice };
    const sceneRef = { api: scene };
    const store = new Map([[WIDGET_LAYOUT_KEY, structuredClone(layout)]]);
    const stored = { ...settings };
    const writes = [];
    const notifications = [];
    const contextMenus = [];
    const moduleListeners = new Map();
    const frames = [];

    let manager;
    const grid = {
        moduleId: 'core.ui',
        modules: {
            get(id) {
                if (id === 'core.storage') {
                    return { api: {
                        get: (key, fallback) =>
                            store.has(key) ? structuredClone(store.get(key)) : fallback,
                        set: (key, value) => store.set(key, structuredClone(value)),
                        getUserSettings: async () => ({ ...stored }),
                        setUserSetting: async (key, value) => {
                            writes.push({ key, value });
                            stored[key] = value;
                            return true;
                        }
                    } };
                }
                if (id === 'core.voice') return voiceRef.api ? { api: voiceRef.api } : null;
                if (id === 'core.scene') return sceneRef.api ? { api: sceneRef.api } : null;
                if (id === 'core.input') {
                    return { api: { getBindings: () => bindings.map((b) => ({ ...b })) } };
                }
                if (id === 'core.ui') {
                    return { widgetManager: manager, api: {
                        showContextMenu: (x, y, items, context) =>
                            contextMenus.push({ x, y, items, context }),
                        hideContextMenu() {},
                        showNotification: (text) => notifications.push(text)
                    } };
                }
                return null;
            },
            on(event, listener) {
                if (!moduleListeners.has(event)) moduleListeners.set(event, new Set());
                moduleListeners.get(event).add(listener);
            },
            off(event, listener) { moduleListeners.get(event)?.delete(listener); },
            emit(event, payload) {
                for (const listener of [...(moduleListeners.get(event) || [])]) listener(payload);
            }
        }
    };

    const root = document.createElement('div');
    document.body.appendChild(root);
    manager = new WidgetManager(grid, { root });
    manager.init();
    // The widget layer fills the viewport in a real DOM; without a rect here
    // every free position clamps to the origin.
    manager.layer._rect = { left: 0, top: 0, width: 1200, height: 800 };
    const ctx = { requestAnimationFrame: (cb) => { frames.push(cb); return frames.length; } };
    const widget = new PushToTalkWidget(grid, manager, ctx);
    widget.init();

    t.after(() => {
        widget.destroy();
        manager.destroy();
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
    });

    return {
        grid, document, manager, widget, voice, voiceRef, sceneRef, writes, notifications,
        contextMenus,
        frames, store, windowListeners,
        handle: () => manager.get(PTT_WIDGET_ID),
        button: () => widget.button,
        press: (overrides = {}) => widget.button.dispatch('mousedown', overrides),
        pointerDown: (pointerType = 'touch', pointerId = 1, overrides = {}) =>
            widget.button.dispatch('pointerdown', { type: 'pointerdown', pointerType, pointerId, ...overrides }),
        pointer: (type, pointerId = 1, overrides = {}) => {
            for (const fn of [...(windowListeners.get(type) || [])]) {
                fn({ type, pointerId, clientX: 0, clientY: 0, ...overrides });
            }
        },
        move: (x, y) => {
            for (const fn of windowListeners.get('mousemove') || []) fn({ clientX: x, clientY: y });
        },
        release: () => {
            for (const fn of [...(windowListeners.get('mouseup') || [])]) fn({});
        },
        blurWindow: () => {
            for (const fn of [...(windowListeners.get('blur') || [])]) fn({});
        },
        hidePage: () => {
            document.visibilityState = 'hidden';
            document.dispatch('visibilitychange');
        },
        resize: (width, height) => {
            globalThis.window.innerWidth = width;
            globalThis.window.innerHeight = height;
            manager.layer._rect = { left: 0, top: 0, width, height };
            for (const fn of [...(windowListeners.get('resize') || [])]) fn({});
        }
    };
}

test('the button is a bare circle in the slot above the chat bubble', (t) => {
    const h = harness(t);
    const handle = h.handle();

    assert.ok(handle, 'the widget exists as soon as core.ui loads');
    assert.equal(h.button().getAttribute('data-grid-long-press'), 'off',
        'holding it talks or mutes, so a hold must not also open a menu');
    assert.equal(handle.el.classList.contains('grid-widget--bare'), true);
    // No title bar means nothing to collapse or dismiss from, which is the
    // whole point: hiding it is a right-click or a Settings toggle.
    assert.equal(handle.el.children.includes(handle.header), false);
    assert.equal(handle.dragSurface, handle.body, 'a bare widget drags by its body');
    assert.equal(handle.body.children[0], h.button());

    // Chat's toggle is 48px at right/bottom 20; this sits one gap above it.
    assert.equal(handle.x, 1200 - 20 - 48);
    assert.equal(handle.y, 800 - 20 - 48 - 10 - 48);
    assert.deepEqual(handle.cornerSlot,
        { corner: 'bottom-right', axis: 'vertical', index: 1 });

    assert.equal(handle.configurable, true, 'so Settings → UI → Buttons can turn it off');
    assert.equal(handle.visible, true);
});

test('a saved position wins over the spawn spot', (t) => {
    const h = harness(t, {
        layout: { [PTT_WIDGET_ID]: { visible: true, placement: 'bottom-right', x: 120, y: 64 } }
    });
    assert.equal(h.handle().x, 120);
    assert.equal(h.handle().y, 64);
});

test('corner slots can form an L and remain attached through viewport resizes', (t) => {
    const h = harness(t);
    const circle = () => ({
        chrome: 'bare',
        content: h.document.createElement('button'),
        width: 48,
        cornerSnapping: { size: 48, gap: 10, edge: 20, snapDistance: 80 }
    });
    const chat = h.manager.create({
        id: 'test:chat',
        owner: 'test.ui',
        ...circle(),
        cornerSlot: { corner: 'bottom-right', axis: 'vertical', index: 0 }
    });
    const third = h.manager.create({ id: 'test:third', owner: 'test.ui', ...circle() });
    const fourth = h.manager.create({ id: 'test:fourth', owner: 'test.ui', ...circle() });

    third.setPosition(1075, 730);
    assert.equal(third.snapToCorner({ distance: 80 }), true);
    assert.deepEqual(chat.cornerSlot,
        { corner: 'bottom-right', axis: 'vertical', index: 0 });
    assert.deepEqual(h.handle().cornerSlot,
        { corner: 'bottom-right', axis: 'vertical', index: 1 });
    assert.deepEqual(third.cornerSlot,
        { corner: 'bottom-right', axis: 'horizontal', index: 1 });
    assert.deepEqual(
        [chat.x, chat.y, h.handle().x, h.handle().y, third.x, third.y],
        [1132, 732, 1132, 674, 1074, 732],
        'the occupied corner grows inward as a vertical-plus-horizontal L'
    );

    fourth.setPosition(1072, 731);
    assert.equal(fourth.snapToCorner({ distance: 80 }), true);
    assert.deepEqual(fourth.cornerSlot,
        { corner: 'bottom-right', axis: 'horizontal', index: 2 },
        'dropping into an occupied row takes the next inward slot');

    h.resize(900, 600);
    assert.deepEqual(
        [chat.x, chat.y, h.handle().x, h.handle().y, third.x, third.y, fourth.x, fourth.y],
        [832, 532, 832, 474, 774, 532, 716, 532],
        'every occupied slot follows the same corner after resize'
    );

    third.setPosition(22, 18);
    assert.equal(third.snapToCorner({ distance: 80 }), true);
    assert.deepEqual(third.cornerSlot,
        { corner: 'top-left', axis: 'vertical', index: 0 });
    assert.deepEqual([third.x, third.y], [20, 20]);
});

test('corner occupancy accounts for controls with different geometry', (t) => {
    const h = harness(t);
    const large = h.manager.create({
        id: 'test:large-circle',
        owner: 'test.ui',
        chrome: 'bare',
        content: h.document.createElement('button'),
        width: 64,
        cornerSnapping: { size: 64, gap: 10, edge: 20, snapDistance: 80 },
        cornerSlot: { corner: 'top-left', axis: 'vertical', index: 0 }
    });
    const small = h.manager.create({
        id: 'test:small-circle',
        owner: 'test.ui',
        chrome: 'bare',
        content: h.document.createElement('button'),
        width: 48,
        cornerSnapping: { size: 48, gap: 10, edge: 20, snapDistance: 80 }
    });

    assert.deepEqual([large.x, large.y], [20, 20]);
    small.setPosition(20, 78);
    assert.equal(small.snapToCorner({ distance: 80 }), true);
    assert.deepEqual(small.cornerSlot,
        { corner: 'top-left', axis: 'vertical', index: 2 },
        'the first nominal slot is skipped because it overlaps the 64px base control');
    assert.deepEqual([small.x, small.y], [20, 136]);
});

test('the chat bubble is a draggable corner widget and a drag does not open chat', (t) => {
    const h = harness(t);
    const panel = new ChatPanel(h.grid);
    let opened = 0;
    panel.open = () => { opened += 1; };
    panel._injectStyles();
    panel._buildToggle();
    t.after(() => {
        panel._detachToggleDragListeners();
        panel._disposeToggleKind?.();
        h.document.getElementById('chat-panel-styles')?.remove();
    });

    const chat = h.manager.get(CHAT_TOGGLE_WIDGET_ID);
    assert.ok(chat);
    assert.deepEqual(chat.cornerSlot,
        { corner: 'bottom-right', axis: 'vertical', index: 0 });
    assert.deepEqual([chat.x, chat.y], [1132, 732]);

    chat.el._rect = { left: 1132, top: 732, width: 48, height: 48 };
    panel.toggleButton.dispatch('mousedown', { clientX: 1132, clientY: 732 });
    h.move(22, 18);
    h.release();
    panel.toggleButton.dispatch('click');

    assert.equal(opened, 0, 'the click synthesized after a drag is consumed');
    assert.deepEqual(chat.cornerSlot,
        { corner: 'top-left', axis: 'vertical', index: 0 });
    assert.deepEqual([chat.x, chat.y], [20, 20]);

    panel.toggleButton.dispatch('mousedown', { clientX: 44, clientY: 44 });
    h.release();
    panel.toggleButton.dispatch('click');
    assert.equal(opened, 1, 'a press without movement still opens chat');
});

test('the Flatland circle toggles and reflects the live scene view mode', (t) => {
    const h = harness(t);
    const flatland = new FlatlandWidget(h.grid, h.manager);
    flatland.init();
    t.after(() => flatland.destroy());

    const handle = h.manager.get(FLATLAND_WIDGET_ID);
    const button = flatland.button;
    assert.ok(handle, 'the stable managed widget is created');
    assert.equal(handle.el.classList.contains('grid-widget--bare'), true);
    assert.deepEqual(handle.cornerSlot,
        { corner: 'bottom-right', axis: 'vertical', index: 3 });
    assert.equal(handle.configurable, true, 'Settings → UI → Buttons can restore it');
    assert.equal(button.getAttribute('aria-pressed'), 'false');
    assert.match(button.getAttribute('aria-label'), /Enter Flatland/);

    button.dispatch('mousedown', { clientX: handle.x, clientY: handle.y });
    h.release();
    button.dispatch('click');
    assert.equal(h.sceneRef.api.getViewMode(), 'flatland');
    assert.equal(button.getAttribute('aria-pressed'), 'true');
    assert.equal(button.classList.contains('grid-flatland-toggle--active'), true);
    assert.match(button.getAttribute('aria-label'), /Exit Flatland/);

    h.sceneRef.api.state.mode = 'spatial';
    h.grid.modules.emit('camera:view-mode-changed', { mode: 'spatial' });
    assert.equal(button.getAttribute('aria-pressed'), 'false',
        'another Flatland control updates the widget in place');

    h.sceneRef.api = null;
    h.grid.modules.emit('module:unloaded', { id: 'core.scene' });
    assert.equal(button.disabled, true);
    assert.match(button.getAttribute('aria-label'), /unavailable/);

    h.sceneRef.api = fakeScene({ mode: 'flatland' });
    h.grid.modules.emit('module:loaded', { id: 'core.scene' });
    assert.equal(button.disabled, false);
    assert.equal(button.getAttribute('aria-pressed'), 'true');
});

test('dragging the Flatland circle moves it without toggling the camera', (t) => {
    const h = harness(t);
    const flatland = new FlatlandWidget(h.grid, h.manager);
    flatland.init();
    t.after(() => flatland.destroy());

    const snapToCorner = h.manager.snapToCorner.bind(h.manager);
    let snapOptions = null;
    h.manager.snapToCorner = (id, options) => {
        snapOptions = options;
        return snapToCorner(id, options);
    };

    const handle = h.manager.get(FLATLAND_WIDGET_ID);
    handle.el._rect = { left: handle.x, top: handle.y, width: 48, height: 48 };
    flatland.button.dispatch('mousedown', { clientX: handle.x, clientY: handle.y });
    h.move(22, 18);
    h.release();
    flatland.button.dispatch('click');

    assert.equal(h.sceneRef.api.getViewMode(), 'spatial',
        'the synthesized click after dragging is consumed');
    assert.deepEqual(handle.cornerSlot,
        { corner: 'top-left', axis: 'vertical', index: 0 });
    assert.deepEqual([handle.x, handle.y], [20, 20]);
    assert.equal(snapOptions?.grouping, true,
        'a real Flatland drag can join another circular launcher group');
});

test('holding the circle talks and releasing stops, in push-to-talk', async (t) => {
    const voice = fakeVoice({ enabled: true });
    voice.state.mode = 'push-to-talk';
    const h = harness(t, { settings: { voiceTransmitMode: 'push-to-talk' }, voice });
    await flush();

    assert.equal(h.widget.mode, 'push-to-talk', 'the stored mode is read at startup');
    assert.equal(voice.isTransmitting(), false, 'nothing is sent until it is held');

    h.press();
    await flush();
    assert.equal(voice.state.held, true);
    assert.equal(voice.isTransmitting(), true);
    assert.equal(h.button().classList.contains('grid-ptt--live'), true, 'and it lights up');

    h.release();
    assert.equal(voice.state.held, false);
    assert.equal(h.button().classList.contains('grid-ptt--live'), false);
    assert.deepEqual(voice.calls, ['ptt-down', 'ptt-up']);
});

test('a press that turns into a drag moves the button instead of talking', async (t) => {
    const voice = fakeVoice({ enabled: true });
    voice.state.mode = 'push-to-talk';
    const h = harness(t, { settings: { voiceTransmitMode: 'push-to-talk' }, voice });
    await flush();

    // Press exactly on the button's own top-left, so the drag offset is zero
    // and the moved position is the pointer position.
    h.handle().el._rect = { left: 500, top: 500, width: 48, height: 48 };
    h.press({ clientX: 500, clientY: 500 });
    await flush();
    assert.equal(voice.state.held, true);

    // Under the threshold this is still a hold, not a move.
    h.move(502, 501);
    assert.equal(voice.state.held, true);
    assert.equal(h.handle().x, 1200 - 20 - 48, 'and the button has not moved');

    h.move(400, 300);
    assert.equal(voice.state.held, false, 'moving the button is not talking through it');
    assert.equal(h.handle().x, 400);
    assert.equal(h.handle().y, 300);

    h.release();
    assert.deepEqual(h.store.get('widgetLayout:v1')[PTT_WIDGET_ID].x, 400,
        'the new spot is written once, at the end of the gesture');
});

test('in voice activation the circle is a mute button', async (t) => {
    const voice = fakeVoice({ enabled: true });
    const h = harness(t, { voice });
    await flush();

    assert.equal(h.button().classList.contains('grid-ptt--live'), false,
        'an open microphone that is not being spoken into stays unlit');
    assert.equal(h.button().classList.contains('grid-ptt--open'), true);

    h.press();
    await flush();
    h.release();
    assert.equal(voice.isMuted(), true);
    assert.equal(h.button().classList.contains('grid-ptt--muted'), true);

    h.press();
    await flush();
    h.release();
    assert.equal(voice.isMuted(), false);

    // Speaking is what lights it up when the gate is always open.
    voice.state.speaking = true;
    h.grid.modules.emit('settings:changed', {});
    h.widget._render();
    assert.equal(h.button().classList.contains('grid-ptt--live'), true);
});

test('the first press turns the microphone on', async (t) => {
    const voice = fakeVoice({ enabled: false });
    const h = harness(t, { voice });
    await flush();

    assert.equal(h.button().classList.contains('grid-ptt--off'), true);
    h.press();
    await flush();
    h.release();

    assert.equal(voice.isEnabled(), true);
    assert.equal(h.button().classList.contains('grid-ptt--off'), false);
});

test('the first press does not mute the microphone it just turned on', async (t) => {
    const voice = fakeVoice({ enabled: false });
    const h = harness(t, { voice });
    await flush();

    // Voice activation is the mode where a click means mute, so enabling and
    // then falling through would need a second click before anyone could hear
    // you — from a button that says "click to turn it on".
    h.press();
    await flush();
    h.release();
    assert.equal(voice.isEnabled(), true);
    assert.equal(voice.isMuted(), false);
    assert.equal(h.button().classList.contains('grid-ptt--muted'), false);

    // The next click is an ordinary mute.
    h.press();
    await flush();
    h.release();
    assert.equal(voice.isMuted(), true);
});

test('the first press in push to talk both enables and starts the hold', async (t) => {
    const voice = fakeVoice({ enabled: false });
    voice.state.mode = 'push-to-talk';
    const h = harness(t, { settings: { voiceTransmitMode: 'push-to-talk' }, voice });
    await flush();

    h.press();
    await flush();
    assert.equal(voice.isEnabled(), true);
    assert.equal(voice.state.held, true, 'the press it was already making still counts');

    h.release();
    assert.equal(voice.state.held, false);
});

test('losing the window mid-hold closes the microphone', async (t) => {
    const voice = fakeVoice({ enabled: true });
    voice.state.mode = 'push-to-talk';
    const h = harness(t, { settings: { voiceTransmitMode: 'push-to-talk' }, voice });
    await flush();

    h.press();
    await flush();
    assert.equal(voice.state.held, true);

    // Alt-Tab: the mouseup happens somewhere this document never hears about,
    // and mousedown suppressed the default that would have focused the button,
    // so its own blur cannot cover this either.
    h.blurWindow();
    assert.equal(voice.state.held, false);
    assert.equal(h.windowListeners.get('mouseup')?.size || 0, 0,
        'and the press listeners come off with it');
    assert.equal(h.windowListeners.get('mousemove')?.size || 0, 0);

    // A press after that still works, rather than being wedged.
    h.press();
    await flush();
    assert.equal(voice.state.held, true);
    h.release();
    assert.equal(voice.state.held, false);
});

test('a backgrounded tab closes a held microphone too', async (t) => {
    const voice = fakeVoice({ enabled: true });
    voice.state.mode = 'push-to-talk';
    const h = harness(t, { settings: { voiceTransmitMode: 'push-to-talk' }, voice });
    await flush();

    h.press();
    await flush();
    assert.equal(voice.state.held, true);

    h.hidePage();
    assert.equal(voice.state.held, false);
});

test('a microphone Grid is refused says so rather than looking on', async (t) => {
    const voice = fakeVoice({ enabled: false });
    voice.state.failEnable = 'Permission denied';
    const h = harness(t, { voice });
    await flush();

    h.press();
    await flush();
    h.release();
    assert.equal(voice.isEnabled(), false);
    assert.match(h.notifications.at(-1), /Permission denied/);
    assert.equal(h.button().classList.contains('grid-ptt--off'), true);
});

test('right-clicking swaps mode, hides the button, and keeps the movement lock', async (t) => {
    const h = harness(t);
    await flush();

    h.handle().el.dispatch('contextmenu', { clientX: 40, clientY: 60 });
    const items = h.contextMenus.at(-1).items;
    assert.deepEqual(items.map((item) => item.label ?? '—'),
        ['Switch to push to talk', 'Hide this button', '—', 'Lock widget movement'],
        'the widget owns the menu, and the manager still contributes its own');

    await items[0].action();
    assert.deepEqual(h.writes, [{ key: 'voiceTransmitMode', value: 'push-to-talk' }],
        'the swap is stored, so Settings → Sound and core.voice both follow');
    assert.equal(h.widget.mode, 'push-to-talk');
    assert.match(h.notifications.at(-1), /bind a key in Settings/,
        'switching with no key bound points at the alternative');

    h.handle().el.dispatch('contextmenu', { clientX: 40, clientY: 60 });
    assert.equal(h.contextMenus.at(-1).items[0].label, 'Switch to voice activation');

    h.contextMenus.at(-1).items[1].action();
    assert.equal(h.handle().visible, false, 'and it can close itself without a title bar');
});

test('the button picks up core.voice when it loads after core.ui', async (t) => {
    // Boot order: core.ui is up well before core.voice, so the first bind
    // finds nothing at all.
    const h = harness(t, { voice: null });
    await flush();
    assert.equal(h.button().disabled, false,
        'native disabling must not suppress the mousedown used to drag the launcher');
    assert.equal(h.button().getAttribute('aria-disabled'), 'true');
    assert.match(h.button().title, /unavailable/);

    h.handle().el._rect = { left: 500, top: 500, width: 48, height: 48 };
    h.press({ clientX: 500, clientY: 500 });
    h.move(400, 300);
    h.release();
    assert.deepEqual([h.handle().x, h.handle().y], [400, 300],
        'the inactive launcher remains movable while voice is unavailable');

    const voice = fakeVoice({ enabled: true });
    h.voiceRef.api = voice;
    h.grid.modules.emit('module:loaded', { id: 'core.voice' });

    assert.equal(h.button().disabled, false);
    assert.equal(h.button().getAttribute('aria-disabled'), 'false');
    assert.equal(h.button().classList.contains('grid-ptt--open'), true);

    // And the freshly bound handlers are live, not a second stale set.
    voice.mute();
    assert.equal(h.button().classList.contains('grid-ptt--muted'), true);
});

test('a mode chosen anywhere else reaches the button', async (t) => {
    const voice = fakeVoice({ enabled: true });
    const h = harness(t, { voice });
    await flush();
    assert.equal(h.button().dataset.mode, 'voice-activity');

    // Settings → Sound writes the preference and announces it.
    h.grid.modules.emit('settings:changed', { key: 'voiceTransmitMode', value: 'push-to-talk' });
    assert.equal(h.button().dataset.mode, 'push-to-talk');

    // And core.voice announcing it directly does the same.
    voice.setTransmitMode('voice-activity');
    assert.equal(h.button().dataset.mode, 'voice-activity');
});

test('hiding the button while it is held closes the microphone', async (t) => {
    const voice = fakeVoice({ enabled: true });
    voice.state.mode = 'push-to-talk';
    const h = harness(t, { settings: { voiceTransmitMode: 'push-to-talk' }, voice });
    await flush();

    h.press();
    await flush();
    assert.equal(voice.state.held, true);

    h.manager.setVisible(PTT_WIDGET_ID, false);
    assert.equal(voice.state.held, false,
        'a button that is no longer on screen can never report its own release');
});

test('the ring follows the live level only while something is being sent', async (t) => {
    const voice = fakeVoice({ enabled: true });
    voice.state.mode = 'push-to-talk';
    const h = harness(t, { settings: { voiceTransmitMode: 'push-to-talk' }, voice });
    await flush();

    const before = h.frames.length;
    h.widget._render();
    assert.equal(h.frames.length, before, 'an idle button schedules no frames at all');

    h.press();
    await flush();
    voice.state.level = 0.2;
    h.frames.at(-1)();
    assert.equal(h.button().style.getPropertyValue('--ptt-level'), '0.700');

    h.release();
    assert.equal(h.button().style.getPropertyValue('--ptt-level'), '0');
});


test('touch push-to-talk remains held until its owning finger releases', async (t) => {
    const voice = fakeVoice({ enabled: true });
    voice.state.mode = 'push-to-talk';
    const h = harness(t, { voice, settings: { voiceTransmitMode: 'push-to-talk' } });
    await flush();
    assert.equal(h.handle()._options.pointerDrag, false, 'the press-owning widget opts out of generic pointer dragging');
    h.pointerDown('touch', 11, { clientX: 500, clientY: 400 });
    await flush();
    assert.equal(voice.state.held, true);
    assert.equal(h.button().capturedPointer, 11);
    h.pointer('pointerup', 12);
    h.pointer('pointercancel', 12);
    assert.equal(voice.state.held, true, 'another finger cannot end the active hold');
    h.pointer('pointerup', 11);
    assert.equal(voice.state.held, false);
    assert.equal(h.button().capturedPointer, null);
    for (const type of ['pointermove', 'pointerup', 'pointercancel', 'lostpointercapture']) {
        assert.equal(h.windowListeners.get(type)?.size || 0, 0, type);
    }
});

test('pen movement uses the same drag threshold, ignores other pointers, and ends talking', async (t) => {
    const voice = fakeVoice({ enabled: true });
    voice.state.mode = 'push-to-talk';
    const h = harness(t, { voice, settings: { voiceTransmitMode: 'push-to-talk' } });
    await flush();
    const handle = h.handle();
    handle.el._rect = { left: handle.x, top: handle.y, width: 48, height: 48 };
    const [startX, startY] = [handle.x, handle.y];
    h.pointerDown('pen', 7, { clientX: startX, clientY: startY });
    await flush();
    assert.equal(voice.state.held, true);
    h.pointer('pointermove', 8, { clientX: 300, clientY: 250 });
    assert.deepEqual([handle.x, handle.y], [startX, startY]);
    h.pointer('pointermove', 7, { clientX: startX - 2, clientY: startY - 2 });
    assert.equal(voice.state.held, true, 'hand jitter still means a hold');
    h.pointer('pointermove', 7, { clientX: 300, clientY: 250 });
    assert.equal(voice.state.held, false, 'moving a microphone button stops transmission');
    assert.deepEqual([handle.x, handle.y], [300, 250]);
    h.pointer('pointerup', 8);
    assert.equal(h.widget._pressing, true);
    h.pointer('pointerup', 7);
    assert.equal(h.widget._pressing, false);
    assert.equal(h.store.get(WIDGET_LAYOUT_KEY)[PTT_WIDGET_ID].x, 300);
    assert.equal(h.store.get(WIDGET_LAYOUT_KEY)[PTT_WIDGET_ID].y, 250);
});

test('touch and pen compatibility mouse events cannot toggle voice a second time', async (t) => {
    const voice = fakeVoice({ enabled: true });
    const h = harness(t, { voice });
    await flush();
    h.pointerDown('pen', 7);
    assert.equal(voice.isMuted(), true);
    h.press();
    assert.equal(voice.isMuted(), true, 'immediate pen compatibility mousedown is ignored');
    h.pointer('pointerup', 7);
    h.press();
    assert.equal(voice.isMuted(), true, 'delayed compatibility mousedown after release is ignored');
    h.pointerDown('mouse', 1);
    h.press();
    assert.equal(voice.isMuted(), false, 'a real mouse pointer still owns an ordinary mouse press');
    h.release();
});

test('pointer cancellation prevents late microphone permission from reopening a hold', async (t) => {
    const voice = fakeVoice({ enabled: false });
    voice.state.mode = 'push-to-talk';
    let enable;
    voice.enableMicrophone = () => new Promise(resolve => {
        enable = () => { voice.state.enabled = true; resolve({}); };
    });
    const h = harness(t, { voice, settings: { voiceTransmitMode: 'push-to-talk' } });
    await flush();
    h.pointerDown('touch', 2);
    h.pointer('pointercancel', 2);
    assert.equal(h.widget._pressing, false);
    enable();
    await flush();
    assert.equal(voice.state.held, false);
    assert.equal(voice.calls.includes('ptt-down'), false);
    assert.equal(h.widget._drag, null);
});

test('pointer abort, hidden page, and widget destruction release capture and listeners', async (t) => {
    const voice = fakeVoice({ enabled: true });
    voice.state.mode = 'push-to-talk';
    const h = harness(t, { voice, settings: { voiceTransmitMode: 'push-to-talk' } });
    await flush();
    const baselineListeners = new Map([...h.windowListeners].map(([type, listeners]) => [type, listeners.size]));
    h.pointerDown('touch', 3);
    h.pointer('lostpointercapture', 3);
    assert.equal(voice.state.held, false);
    h.pointerDown('touch', 4);
    h.hidePage();
    assert.equal(voice.state.held, false);
    h.document.visibilityState = 'visible';
    h.pointerDown('touch', 5);
    const oldButton = h.button();
    h.widget.destroy();
    assert.equal(voice.state.held, false);
    assert.equal(oldButton.capturedPointer, null);
    for (const type of ['pointermove', 'pointerup', 'pointercancel', 'lostpointercapture', 'blur']) {
        assert.equal(h.windowListeners.get(type)?.size || 0, baselineListeners.get(type) || 0, type);
    }
});

test('locked microphone circles still hold to talk while pointer movement leaves their position fixed', async (t) => {
    const voice = fakeVoice({ enabled: true });
    voice.state.mode = 'push-to-talk';
    const h = harness(t, { voice, settings: { voiceTransmitMode: 'push-to-talk' } });
    await flush();
    h.manager.setMovementLocked(PTT_WIDGET_ID, true);
    const before = [h.handle().x, h.handle().y];
    h.pointerDown('touch', 6, { clientX: before[0], clientY: before[1] });
    h.pointer('pointermove', 6, { clientX: 300, clientY: 250 });
    assert.deepEqual([h.handle().x, h.handle().y], before);
    assert.equal(voice.state.held, true);
    h.pointer('pointerup', 6);
    assert.equal(voice.state.held, false);
});


test('Flatland button toggles the saved toolbar preference even outside Flatland', t => {
    const h = harness(t);
    const flatland = new FlatlandWidget(h.grid, h.manager);
    flatland.init();
    t.after(() => flatland.destroy());
    const toolbar = h.manager.create({
        id:'core.ui:canvas-tools', owner:'core.ui', chrome:'bare', content:document.createElement('div')
    });
    h.manager.setTemporarilyVisible(toolbar.id, false);
    const menu = () => {
        h.manager.get(FLATLAND_WIDGET_ID).el.dispatch('contextmenu', { clientX:40, clientY:60 });
        return h.contextMenus.at(-1).items[0];
    };
    assert.equal(menu().label, 'Hide Flatland toolbar');
    menu().action();
    assert.equal(toolbar.visible, false);
    assert.equal(menu().label, 'Show Flatland toolbar');
    menu().action();
    assert.equal(toolbar.visible, true);
    assert.equal(toolbar.temporarilyHidden, true);
    assert.equal(h.sceneRef.api.getViewMode(), 'spatial');
});
