// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';

import { WidgetManager } from '../src/modules/core/ui/WidgetManager.js';
import {
    WINDOW_LAUNCHERS,
    WindowLauncherWidgets,
    launcherWidgetId
} from '../src/modules/core/ui/WindowLauncherWidgets.js';
import { InputController } from '../src/modules/core/input/InputController.js';

const WIDGET_LAYOUT_KEY = 'widgetLayout:v1';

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

    get parentElement() {
        return this.parentNode;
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

    getBoundingClientRect() {
        return this._rect || { left: 0, top: 0, width: 48, height: 48 };
    }
}

class FakeDocument {
    constructor() {
        this.head = new FakeElement('head');
        this.body = new FakeElement('body');
        this.listeners = new Map();
    }

    addEventListener(type, listener) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type).add(listener);
    }

    removeEventListener(type, listener) {
        this.listeners.get(type)?.delete(listener);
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

function harness(t, { layout = {}, share = null, desktopBridge = false } = {}) {
    const previousDocument = globalThis.document;
    const previousWindow = globalThis.window;
    const previousDesktop = globalThis.gridDesktop;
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
    if (desktopBridge) globalThis.gridDesktop = { desktopShare: { prepare() {} } };
    else delete globalThis.gridDesktop;

    // The real controller, so triggerAction is exercised against the same
    // listener registry a key press goes through.
    const controller = new InputController();
    const shareRef = { api: share };
    const store = new Map([[WIDGET_LAYOUT_KEY, structuredClone(layout)]]);
    const moduleListeners = new Map();
    const notifications = [];
    const contextMenus = [];

    let manager;
    const grid = {
        moduleId: 'core.ui',
        modules: {
            get(id) {
                if (id === 'core.storage') {
                    return { api: {
                        get: (key, fallback) =>
                            store.has(key) ? structuredClone(store.get(key)) : fallback,
                        set: (key, value) => store.set(key, structuredClone(value))
                    } };
                }
                if (id === 'core.input') {
                    return { api: {
                        getBindings: () => controller.getBindings(),
                        triggerAction: (action) => controller.triggerAction(action),
                        hasActionListeners: (action) => controller.hasActionListeners(action)
                    } };
                }
                if (id === 'core.desktops') return shareRef.api ? { api: shareRef.api } : null;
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
    manager.layer._rect = { left: 0, top: 0, width: 1200, height: 800 };
    let launchers = new WindowLauncherWidgets(grid, manager);
    launchers.init();

    // The core.ui reload sequence ModuleManager actually runs: announce the
    // reload, capture, tear the old pair down, then build a fresh pair from
    // the captured state.
    const reload = () => {
        grid.modules.emit('module:before-unload', { id: 'core.ui', reloading: true });
        const widgetState = manager.captureState();
        launchers.destroy();
        manager.destroy();
        manager = new WidgetManager(grid, { root });
        manager.init(widgetState);
        manager.layer._rect = { left: 0, top: 0, width: 1200, height: 800 };
        launchers = new WindowLauncherWidgets(grid, manager);
        launchers.init();
        manager.restore();
    };

    t.after(() => {
        launchers.destroy();
        manager.destroy();
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
        if (previousDesktop === undefined) delete globalThis.gridDesktop;
        else globalThis.gridDesktop = previousDesktop;
    });

    return {
        grid, document, controller, shareRef, store,
        notifications, contextMenus, windowListeners, reload,
        // Getters, not snapshots: a reload replaces both of these.
        get manager() { return manager; },
        get launchers() { return launchers; },
        handle: (key) => manager.get(launcherWidgetId(key)),
        button: (key) => launchers.buttons.get(key),
        move: (x, y) => {
            for (const fn of windowListeners.get('mousemove') || []) fn({ clientX: x, clientY: y });
        },
        release: () => {
            for (const fn of [...(windowListeners.get('mouseup') || [])]) fn({});
        }
    };
}

test('every listed window gets a circular launcher, and they ship on', (t) => {
    const h = harness(t);

    assert.equal(WINDOW_LAUNCHERS.length, 15);
    assert.deepEqual(
        WINDOW_LAUNCHERS.map((launcher) => launcher.label),
        ['Cyberdeck', 'Objects', 'Inventory', 'Trash', 'Network', 'Space Map', 'Web Browser', 'Grid Editor', 'Broadcast',
            'Help', 'Party', 'Friends', 'Console', 'Pointer Tools', 'Screen Share']
    );

    for (const launcher of WINDOW_LAUNCHERS) {
        const handle = h.handle(launcher.key);
        assert.ok(handle, `${launcher.key} exists as soon as core.ui loads`);
        assert.equal(handle.visible, true, `${launcher.key} starts on`);
        assert.equal(handle.el.classList.contains('grid-widget--bare'), true);
        assert.equal(handle.dragSurface, handle.body, 'a bare widget drags by its body');
        assert.equal(handle.body.children[0], h.button(launcher.key));
        // Settings → UI → Buttons is the only way back for a widget with no title
        // bar to dismiss from, so it has to be listed there.
        assert.equal(handle.configurable, true);
        assert.equal(handle.label, `${launcher.label} button`);
    }
});

test('each launcher starts in the slot it names, or behind its group lead', (t) => {
    const h = harness(t);

    for (const launcher of WINDOW_LAUNCHERS) {
        const handle = h.handle(launcher.key);
        // Kept for the region a launcher falls back to if it is ever placed
        // by `setPlacement` instead of a slot; a positioned widget has no
        // flex order to carry.
        assert.equal(handle.order, launcher.order);
        assert.equal(handle.el.style.order, '');
        if (launcher.groupUnder) {
            assert.equal(handle.groupLeadId, launcherWidgetId(launcher.groupUnder),
                `${launcher.key} stacks behind ${launcher.groupUnder}`);
            // A member is positioned by its lead. Its own slot would be
            // honoured first and pull it straight back out of the group.
            assert.equal(handle.cornerSlot, null);
        } else {
            assert.deepEqual(handle.cornerSlot, launcher.slot,
                `${launcher.key} keeps the slot it asked for`);
            assert.equal(handle.groupLeadId, null);
        }
    }

    // 48px circles, 10px apart, 20px in from the edges of a 1200x800 layer.
    // Distinct slots all round, so nothing is nudged along by the occupancy
    // check that runs when a default lands on a taken index.
    assert.deepEqual(
        ['cyberdeck', 'space-map', 'friends', 'inventory', 'help', 'screen-share', 'console']
            .map((key) => [h.handle(key).x, h.handle(key).y]),
        [[958, 732], [1016, 732], [1074, 732], [1132, 616], [1132, 20], [1132, 78], [20, 732]]
    );

    // Members sit exactly on their lead until it is hovered or focused.
    for (const key of ['network', 'browser']) {
        assert.deepEqual([h.handle(key).x, h.handle(key).y],
            [h.handle('cyberdeck').x, h.handle('cyberdeck').y]);
    }
    assert.deepEqual([h.handle('objects').x, h.handle('objects').y],
        [h.handle('inventory').x, h.handle('inventory').y]);
    assert.deepEqual([h.handle('party').x, h.handle('party').y],
        [h.handle('friends').x, h.handle('friends').y]);

    // And every one of them still docks into the shared corner model.
    assert.deepEqual(h.handle('help')._options.cornerSnapping,
        { size: 48, gap: 10, edge: 20, snapDistance: 80 });
});

test('a launcher fires its window action exactly as the key does', (t) => {
    const h = harness(t);
    const opened = [];
    h.controller.bind('KeyI', 'toggleInventory');
    h.controller.on('toggleInventory', () => opened.push('inventory'));
    h.launchers._render();

    const button = h.button('inventory');
    assert.equal(button.disabled, false);
    button.dispatch('mouseenter');
    assert.equal(button.title, 'Open Inventory (I)\nRight-click for options');

    button.dispatch('click');
    assert.deepEqual(opened, ['inventory']);
});

test('Pointer Tools launcher resolves the live UI API without a keybind', (t) => {
    const h = harness(t);
    const get = h.grid.modules.get;
    let opened = 0;
    h.grid.modules.get = (id) => id === 'core.ui'
        ? { api: { openPointerTools: () => opened++ } } : get(id);
    h.launchers._render();
    const button = h.button('pointer-tools');
    assert.equal(button.disabled, false);
    button.dispatch('click');
    assert.equal(opened, 1);
    h.grid.modules.get = get;
    h.launchers._render();
    assert.equal(button.disabled, true);
});

test('Broadcast launcher opens live controls and becomes unavailable when the API unloads', (t) => {
    const h = harness(t);
    const get = h.grid.modules.get;
    let opened = 0;
    h.grid.modules.get = (id) => id === 'core.ui'
        ? { api: { openBroadcast: () => opened++ } } : get(id);
    h.launchers._render();
    const button = h.button('broadcast');
    assert.equal(button.disabled, false);
    assert.equal(h.handle('broadcast').groupLeadId, launcherWidgetId('cyberdeck'));
    button.dispatch('click');
    assert.equal(opened, 1);
    h.grid.modules.get = get;
    h.launchers._render();
    assert.equal(button.disabled, true);
});

test('a cleared keybind does not disarm the button', (t) => {
    const h = harness(t);
    const opened = [];
    h.controller.bind('Backquote', 'toggleConsole');
    h.controller.on('toggleConsole', () => opened.push('console'));

    h.controller.clearAction('toggleConsole');
    h.launchers._render();
    const button = h.button('console');

    // The window is still there to open; only its key went away.
    assert.equal(button.disabled, false);
    button.dispatch('mouseenter');
    assert.equal(button.title, 'Open Console\nRight-click for options');
    button.dispatch('click');
    assert.deepEqual(opened, ['console']);
});

test('a button whose module is not loaded says so instead of doing nothing', (t) => {
    const h = harness(t);
    const button = h.button('browser');

    assert.equal(button.disabled, true);
    assert.equal(button.getAttribute('aria-label'), 'Web Browser is unavailable');

    // core.browser loads after core.ui and binds on the way up.
    h.controller.bind('KeyB', 'toggleBrowser');
    h.controller.on('toggleBrowser', () => {});
    h.grid.modules.emit('module:loaded', { id: 'core.browser' });

    assert.equal(button.disabled, false);
    assert.equal(button.getAttribute('aria-label'), 'Open Web Browser');

    h.controller.off('toggleBrowser', [...h.controller.listeners.get('toggleBrowser')][0]);
    h.grid.modules.emit('module:unloaded', { id: 'core.browser' });
    assert.equal(button.disabled, true);
});

test('the Screen Share button opens a share and reports a refusal', async (t) => {
    const calls = [];
    const h = harness(t, {
        desktopBridge: true,
        share: { openShare: async (options) => { calls.push(options); return {}; } }
    });

    const button = h.button('screen-share');
    assert.equal(button.disabled, false);
    button.dispatch('mouseenter');
    // It opens a new share every time rather than toggling one window, and it
    // has no keybind to advertise.
    assert.equal(button.title, 'Share a screen or window\nRight-click for options');

    button.dispatch('click');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls.length, 1);

    h.shareRef.api = {
        openShare: async () => { throw new Error('Screen sharing needs the Grid desktop app'); }
    };
    button.dispatch('click');
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(h.notifications,
        ['Could not start screen sharing: Screen sharing needs the Grid desktop app']);
});

test('Screen Share is unavailable without a desktop bridge', (t) => {
    const h = harness(t, {
        desktopBridge: false,
        share: { openShare: async () => ({}) }
    });

    // core.desktops loads in a browser tab too, but nothing there can share a
    // screen, so the button must not look live.
    assert.equal(h.button('screen-share').disabled, true);
});

test('dragging a launcher moves it without opening its window', (t) => {
    const h = harness(t);
    const opened = [];
    h.controller.bind('KeyM', 'toggleSpaceMap');
    h.controller.on('toggleSpaceMap', () => opened.push('space-map'));
    h.launchers._render();

    const button = h.button('space-map');
    // Grabbed 40px in from the button's own top-left corner, so the circle
    // keeps that grip rather than jumping under the pointer.
    button.dispatch('mousedown', { clientX: 40, clientY: 40 });
    h.move(400, 300);
    h.release();

    const handle = h.handle('space-map');
    assert.equal(handle.x, 360);
    assert.equal(handle.y, 260);

    // The click that follows the drag's mouseup is the one to swallow.
    button.dispatch('click');
    assert.deepEqual(opened, [], 'moving a button is not pressing it');

    // The next real click still works.
    button.dispatch('click');
    assert.deepEqual(opened, ['space-map']);
});

test('a drag that ends near a corner docks into the shared slot model', (t) => {
    const h = harness(t);
    const button = h.button('screen-share');

    button.dispatch('mousedown', { clientX: 10, clientY: 10 });
    h.move(1140, 740);
    h.release();

    const handle = h.handle('screen-share');
    assert.deepEqual(handle.cornerSlot,
        { corner: 'bottom-right', axis: 'vertical', index: 0 });
    assert.equal(handle.x, 1200 - 20 - 48);
    assert.equal(handle.y, 800 - 20 - 48);
});

test('right-clicking a launcher offers to hide it, and the layout survives', (t) => {
    const h = harness(t);
    const handle = h.handle('friends');
    assert.equal(h.handle('friends').visible, true);

    handle.el.dispatch('contextmenu', { clientX: 30, clientY: 40 });
    const items = h.contextMenus.at(-1).items;
    const hide = items.find((item) => item.label === 'Hide Friends button');
    assert.ok(hide, 'a widget with no title bar needs a menu to dismiss from');

    hide.action();
    assert.equal(h.handle('friends').visible, false);
    assert.equal(h.store.get(WIDGET_LAYOUT_KEY)[launcherWidgetId('friends')].visible, false);
});

test('a launcher group survives a core.ui reload', (t) => {
    const h = harness(t);
    const spaceMap = launcherWidgetId('space-map');
    const help = launcherWidgetId('help');

    // Dropped onto the Help circle, which becomes the lead. The lead is
    // deliberately later in the list than its member: rebuilding walks it in
    // order, so the member is remade while the lead is still live.
    assert.equal(h.manager.groupWidgets(spaceMap, help), true);
    assert.equal(h.handle('space-map').groupLeadId, help);

    h.reload();

    assert.equal(h.handle('space-map').groupLeadId, help,
        'rebuilding a lead must not ungroup the members it is still leading');
    assert.equal(h.store.get(WIDGET_LAYOUT_KEY)[spaceMap].groupLeadId, help,
        'and must not persist the group away');

    // The groups the launchers ship with go through the same rebuild.
    assert.equal(h.handle('browser').groupLeadId, launcherWidgetId('cyberdeck'));
    assert.equal(h.handle('objects').groupLeadId, launcherWidgetId('inventory'));
    assert.equal(h.handle('party').groupLeadId, launcherWidgetId('friends'));
});

test('a core.ui reload rebuilds the buttons and keeps what the user chose', (t) => {
    const h = harness(t, {
        layout: {
            [launcherWidgetId('help')]: {
                visible: true, placement: 'bottom-left', x: 120, y: 64
            }
        }
    });

    const before = h.handle('help');
    assert.equal(before.visible, true, 'a saved choice outlives the default');
    assert.equal(before.x, 120);
    assert.equal(before.y, 64);

    // The second init is the shape of a hot reload: same manager, fresh
    // component, stale button references replaced rather than left attached.
    const staleButton = h.button('help');
    h.launchers.destroy();
    h.launchers.init();

    const after = h.handle('help');
    assert.ok(after, 'the instance comes back');
    assert.notEqual(h.button('help'), staleButton, 'against the new builder');
    assert.equal(after.visible, true);
    assert.equal(after.x, 120);
    assert.equal(after.y, 64);
});

test('Pointer Tools menu controls the Flatland toolbar independently of the launcher', t => {
    const h = harness(t);
    let view = 'flatland';
    const get = h.grid.modules.get.bind(h.grid.modules);
    h.grid.modules.get = id => id === 'core.scene' ? {api:{getViewMode:()=>view}} : get(id);
    const spatial = h.manager.create({
        id:'core.ui:spatial-tools', owner:'core.ui', chrome:'bare', content:document.createElement('div')
    });
    const toolbar = h.manager.create({
        id:'core.ui:canvas-tools', owner:'core.ui', chrome:'bare', content:document.createElement('div')
    });
    const launcher = h.handle('pointer-tools');
    const menu = () => {
        launcher.el.dispatch('contextmenu', { clientX:40, clientY:60 });
        return h.contextMenus.at(-1).items;
    };
    assert.equal(menu()[0].label, 'Hide Flatland toolbar');
    menu()[0].action();
    assert.equal(toolbar.visible, false);
    assert.equal(launcher.visible, true);
    assert.equal(menu()[0].label, 'Show Flatland toolbar');
    menu()[0].action();
    assert.equal(toolbar.visible, true);
    assert.equal(menu()[1].label, 'Hide Pointer Tools button');
    view = 'spatial';
    assert.equal(menu()[0].label, 'Hide pointer toolbar');
    menu()[0].action();
    assert.equal(spatial.visible, false);
    assert.equal(toolbar.visible, true);
    assert.equal(menu()[0].label, 'Show pointer toolbar');
});
