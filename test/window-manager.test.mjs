// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { createWindowRenderer } from '../src/modules/core/ui/WindowRenderer.js';
import { FLATLAND_CAMERA_FACING_BASIS } from '../src/core/FlatlandPresentation.js';
import { ConsoleManager } from '../src/modules/core/console/ConsoleManager.js';
import {
    InventoryWindow,
    LOCAL_FILE_MIME,
    canOpenLocalFileInSpace,
    localStorageTag,
    localStorageTags
} from '../src/modules/core/inventory/InventoryWindow.js';
import { InventoryManager } from '../src/modules/core/inventory/InventoryManager.js';
import {
    CATALOG_RETRY_DELAYS_MS,
    LocalFileProperties
} from '../src/modules/core/inventory/LocalFileProperties.js';
import {
    createDataManagerView,
    createGraphicsResourcePane,
    createFileDataView
} from '../src/modules/core/ui/FileDataView.js';
import { PrefabPane } from '../src/modules/core/inventory/ObjectTemplatePane.js';
import { StoredItemProperties } from '../src/modules/core/inventory/StoredItemProperties.js';
import { HelpMenu } from '../src/modules/core/ui/HelpMenu.js';
import { NetworkPanel } from '../src/modules/core/ui/NetworkPanel.js';
import { ObjectsMenu } from '../src/modules/core/ui/ObjectsMenu.js';
import { SpaceMap } from '../src/modules/core/ui/SpaceMap.js';
import {
    TAB_STRIP_SCROLL_ATTRIBUTE,
    captureTabStripOffset,
    enableTabStripWheelScroll,
    restoreTabStripOffset,
    revealActiveTabStripItem
} from '../src/modules/core/ui/TabStripScroll.js';
import {
    clampDesktopWindowPosition,
    PLACED_WINDOW_PUNCH_LAYER,
    PRIVATE_WINDOW_ANCHOR_KIND,
    WindowManager
} from '../src/modules/core/ui/WindowManager.js';
import { registerWindowConsoleCommand } from '../src/modules/core/ui/index.js';
import {
    MAXIMIZE_WINDOWS_EDGE_TO_EDGE_SETTING
} from '../src/modules/core/ui/WindowPreferences.js';
import { WorldInteractions } from '../src/modules/core/ui/WorldInteractions.js';
import { WindowEntity, WINDOW_WORLD_SCALE } from '../src/modules/core/entities/default/WindowEntity.js';

test('window diagnostics summarize lifecycle state and the console command inspects it read-only', () => {
    const manager = new WindowManager({ modules: { get: () => null } });
    manager.kinds.set('core.console:console', () => {});
    manager.worldSurfaces.add({});
    manager.windows.add({
        title: 'Debug Console',
        kind: 'core.console:console',
        entityId: null,
        minimized: false,
        preMaximize: null,
        privatePlacement: false,
        placeable: true,
        resizable: true,
        el: { hidden: false }
    });
    manager.windows.add({
        title: 'Private Browser',
        kind: 'core.browser:browser',
        entityId: 'window-entity',
        minimized: false,
        preMaximize: null,
        privatePlacement: true,
        placeable: true,
        resizable: true,
        el: { hidden: false }
    });
    const diagnostics = manager.getDiagnostics();
    assert.deepEqual(diagnostics, {
        registeredKinds: 1,
        worldSurfaces: 1,
        layerMode: 'behind',
        windows: [
            {
                id: 'desktop-1',
                title: 'Debug Console',
                kind: 'core.console:console',
                state: 'desktop',
                entityId: null,
                visible: true,
                placeable: true,
                resizable: true,
                privatePlacement: false
            },
            {
                id: 'window-entity',
                title: 'Private Browser',
                kind: 'core.browser:browser',
                state: 'placed',
                entityId: 'window-entity',
                visible: true,
                placeable: true,
                resizable: true,
                privatePlacement: true
            }
        ]
    });

    const logs = [];
    let command = null;
    const consoleApi = {
        log: (message, color, level) => logs.push({ message, color, level }),
        registerCommand: (name, callback, help, metadata) => {
            command = { name, callback, help, metadata };
            return () => true;
        }
    };
    const uiApi = { getWindowDiagnostics: () => diagnostics };
    const grid = {
        moduleId: 'core.ui',
        modules: {
            get: (id) => ({
                'core.console': { api: consoleApi },
                'core.ui': { api: uiApi }
            })[id] || null
        }
    };
    assert.equal(registerWindowConsoleCommand({ grid, api: uiApi }), true);
    command.callback(['summary']);
    command.callback(['list']);
    command.callback(['info', 'window-entity']);
    assert.equal(command.name, 'windows');
    assert.equal(command.metadata.owner, 'core.ui');
    assert.ok(logs.some((entry) => entry.message.includes('2 total · 1 desktop · 1 placed')));
    assert.ok(logs.some((entry) => entry.message.includes('desktop-1 · Debug Console')));
    assert.ok(logs.some((entry) => entry.message.includes('kind core.browser:browser · placed')));
});

class FakeElement {
    constructor(tagName, document) {
        this.tagName = tagName.toUpperCase();
        this.ownerDocument = document;
        this.parentNode = null;
        this.children = [];
        this.listeners = new Map();
        this.attributes = new Map();
        this.style = {};
        this.dataset = {};
        this.className = '';
        this.id = '';
        this.textContent = '';
        this.title = '';
        this.type = '';
        this.hidden = false;
        this._innerHTML = '';
    }

    append(...nodes) {
        for (const node of nodes) this.appendChild(node);
    }

    appendChild(node) {
        if (node.parentNode) node.parentNode.removeChild(node);
        this.children.push(node);
        node.parentNode = this;
        return node;
    }

    replaceChildren(...nodes) {
        for (const child of this.children) child.parentNode = null;
        this.children = [];
        this.append(...nodes);
    }

    insertBefore(node, reference) {
        if (node === reference) return node;
        if (!reference) return this.appendChild(node);
        const index = this.children.indexOf(reference);
        if (index < 0) return this.appendChild(node);
        if (node.parentNode) node.parentNode.removeChild(node);
        this.children.splice(this.children.indexOf(reference), 0, node);
        node.parentNode = this;
        return node;
    }

    removeChild(node) {
        const index = this.children.indexOf(node);
        if (index >= 0) this.children.splice(index, 1);
        node.parentNode = null;
        return node;
    }

    get nextSibling() {
        const siblings = this.parentNode?.children;
        if (!siblings) return null;
        return siblings[siblings.indexOf(this) + 1] || null;
    }

    remove() {
        this.parentNode?.removeChild(this);
    }

    contains(node) {
        return this === node || this.children.some((child) => child.contains(node));
    }

    querySelector(selector) {
        const className = selector.startsWith('.') ? selector.slice(1) : null;
        for (const child of this.children) {
            if (className && child.className.split(/\s+/).includes(className)) return child;
            if (!className && child.tagName === selector.toUpperCase()) return child;
            const nested = child.querySelector(selector);
            if (nested) return nested;
        }
        return null;
    }

    set innerHTML(value) {
        this._innerHTML = String(value);
    }

    get innerHTML() {
        return this._innerHTML;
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

    removeEventListener(type, listener) {
        const handlers = this.listeners.get(type);
        const index = handlers?.indexOf(listener) ?? -1;
        if (index >= 0) handlers.splice(index, 1);
    }

    dispatch(type, overrides = {}) {
        const event = {
            button: 0,
            clientX: 0,
            clientY: 0,
            preventDefault() {},
            stopPropagation() {},
            target: this,
            currentTarget: this,
            ...overrides
        };
        for (const listener of this.listeners.get(type) || []) listener(event);
        return event;
    }

    // Views that draw to a canvas must fall back cleanly rather than throw
    // here, so the code after the draw stays reachable in these tests.
    getContext() {
        return null;
    }

    get classList() {
        const names = () => this.className.split(/\s+/).filter(Boolean);
        const write = (values) => { this.className = values.join(' '); };
        const api = {
            add: (...added) => write([...new Set([...names(), ...added])]),
            remove: (...removed) => write(names().filter((name) => !removed.includes(name))),
            contains: (name) => names().includes(name),
            toggle: (name, force) => {
                const next = force === undefined ? !api.contains(name) : !!force;
                if (next) api.add(name);
                else api.remove(name);
                return next;
            }
        };
        return api;
    }

    // Polling views only render once they are in the document, so a test that
    // wants their live output has to attach them.
    get isConnected() {
        let node = this;
        while (node.parentNode) node = node.parentNode;
        return node === this.ownerDocument?.body || node === this.ownerDocument?.head;
    }

    focus() {
        this.ownerDocument.activeElement = this;
    }

    blur() {
        if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = null;
    }
}

class FakeDocument {
    constructor() {
        this.head = new FakeElement('head', this);
        this.body = new FakeElement('body', this);
        this.activeElement = null;
    }

    createElement(tagName) {
        return new FakeElement(tagName, this);
    }

    addEventListener() {}

    removeEventListener() {}

    getElementById(id) {
        const find = (node) => {
            if (node.id === id) return node;
            for (const child of node.children) {
                const match = find(child);
                if (match) return match;
            }
            return null;
        };
        return find(this.head) || find(this.body);
    }

    querySelector(selector) {
        return this.head.querySelector(selector) || this.body.querySelector(selector);
    }
}

function createHarness(t, { userSettings = null } = {}) {
    const previousDocument = globalThis.document;
    const previousWindow = globalThis.window;
    const previousElement = globalThis.Element;
    const document = new FakeDocument();
    const window = {
        innerWidth: 1280,
        innerHeight: 720,
        Element: FakeElement,
        addEventListener() {},
        removeEventListener() {}
    };
    document.defaultView = window;
    globalThis.document = document;
    globalThis.window = window;
    globalThis.Element = FakeElement;

    const listeners = new Map();
    const grid = {
        modules: {
            get(id) {
                if (id === 'core.storage' && userSettings) {
                    return {
                        api: {
                            getUserSettings: async () => ({ ...userSettings })
                        }
                    };
                }
                return null;
            },
            on(event, listener) {
                if (!listeners.has(event)) listeners.set(event, new Set());
                listeners.get(event).add(listener);
            },
            emit(event, payload) {
                for (const listener of listeners.get(event) || []) listener(payload);
            }
        }
    };

    const manager = new WindowManager(grid);
    manager.init();

    t.after(() => {
        manager.destroy();
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
        if (previousElement === undefined) delete globalThis.Element;
        else globalThis.Element = previousElement;
    });

    return { document, grid, manager };
}

function createTitleDragHarness(t) {
    const harness = createHarness(t);
    const listeners = new Map();
    window.addEventListener = (type, listener) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(listener);
    };
    window.removeEventListener = (type, listener) => listeners.get(type)?.delete(listener);
    const dispatchWindow = (type, overrides = {}) => {
        const event = { type, preventDefault() {}, ...overrides };
        for (const listener of [...(listeners.get(type) || [])]) listener(event);
    };
    const createWindow = () => {
        const win = harness.manager.create({ x: 100, y: 120, width: 300, height: 200 });
        Object.defineProperty(win.el, 'offsetLeft', { get: () => Number.parseFloat(win.el.style.left) });
        Object.defineProperty(win.el, 'offsetTop', { get: () => Number.parseFloat(win.el.style.top) });
        const captures = new Set();
        win.header.setPointerCapture = (id) => captures.add(id);
        win.header.releasePointerCapture = (id) => captures.delete(id);
        return { win, captures };
    };
    const touch = (overrides = {}) => ({
        pointerId: 7, pointerType: 'touch', isPrimary: true, button: 0,
        clientX: 140, clientY: 135, ...overrides
    });
    return { ...harness, listeners, dispatchWindow, createWindow, touch };
}

test('touch title-bar drags track one pointer without selecting text or claiming body gestures', (t) => {
    const { manager, createWindow, dispatchWindow, touch } = createTitleDragHarness(t);
    const { win, captures } = createWindow();
    const other = createWindow().win;
    let prevented = 0;
    win.header.dispatch('pointerdown', touch({ target: win.titleEl, preventDefault: () => prevented++ }));
    assert.equal(prevented, 1);
    assert.equal(captures.has(7), true);
    assert.match(win.header.style.cssText, /-webkit-user-select:none/);
    assert.match(win.header.style.cssText, /-webkit-touch-callout:none/);
    assert.match(win.header.style.cssText, /touch-action:none/);
    assert.doesNotMatch(win.body.style.cssText, /user-select|touch-action/,
        'scrolling and text selection remain available in window contents');
    dispatchWindow('pointermove', touch({ pointerId: 8, clientX: 300, clientY: 300 }));
    dispatchWindow('pointerup', touch({ pointerId: 8 }));
    assert.equal(win.el.style.left, '100px');
    assert.equal(manager.windowTouchDrag.win, win, 'another pointer cannot move or end this drag');
    other.header.dispatch('pointerdown', touch({ pointerId: 8, isPrimary: false }));
    assert.equal(manager.windowTouchDrag.win, win, 'a second finger cannot take over another title bar');
    dispatchWindow('pointermove', touch({ clientX: 200, clientY: 205 }));
    assert.equal(win.el.style.left, '160px');
    assert.equal(win.el.style.top, '190px');
    dispatchWindow('pointerup', touch());
    assert.equal(manager.windowTouchDrag, null);
    assert.equal(captures.size, 0);
    win.body.dispatch('pointerdown', touch());
    assert.equal(manager.windowTouchDrag, null, 'window bodies never become drag handles');
});

test('a second finger can drag a title bar while an unrelated primary touch stays in the world', (t) => {
    const { manager, createWindow, dispatchWindow, touch } = createTitleDragHarness(t);
    const { win, captures } = createWindow();
    win.header.dispatch('pointerdown', touch({ pointerId: 8, isPrimary: false }));
    assert.equal(manager.windowTouchDrag?.win, win,
        'the finger on the header owns a drag even if another finger is already navigating');
    assert.equal(captures.has(8), true);
    dispatchWindow('pointermove', touch({ pointerId: 7, clientX: 1000, clientY: 600 }));
    dispatchWindow('pointerup', touch({ pointerId: 7 }));
    assert.equal(win.el.style.left, '100px', 'world-finger movement never moves the window');
    assert.equal(manager.windowTouchDrag?.win, win, 'releasing the world finger never ends the window drag');
    dispatchWindow('pointermove', touch({ pointerId: 8, isPrimary: false, clientX: 200, clientY: 205 }));
    assert.equal(win.el.style.left, '160px');
    assert.equal(win.el.style.top, '190px');
    dispatchWindow('pointerup', touch({ pointerId: 8, isPrimary: false }));
    assert.equal(manager.windowTouchDrag, null);
    assert.equal(captures.size, 0);
});

test('title-bar pointer gestures leave chrome taps, placed-window movement and mouse dragging intact', (t) => {
    const { manager, grid, createWindow, dispatchWindow, touch } = createTitleDragHarness(t);
    const { win } = createWindow();
    for (const button of [win.minimizeBtn, win.maximizeBtn, win.toggle3dBtn, win.privacyBtn, win.move3dBtn]) {
        let prevented = false;
        win.header.dispatch('pointerdown', touch({ target: button, preventDefault: () => { prevented = true; } }));
        assert.equal(prevented, false, 'chrome buttons retain native tap/click behavior');
        assert.equal(manager.windowTouchDrag, null);
    }
    win.preMaximize = {};
    win.header.dispatch('pointerdown', touch());
    assert.equal(manager.windowTouchDrag, null, 'maximized windows stay maximized');
    win.preMaximize = null;
    win.entityId = 'placed-window';
    let placed = 0;
    grid.modules.on('entity:mousedown', () => placed++);
    win.header.dispatch('pointerdown', touch());
    assert.equal(manager.windowTouchDrag, null);
    win.header.dispatch('mousedown');
    assert.equal(placed, 1, 'placed windows retain their permission-aware entity movement funnel');
    win.entityId = null;
    win.header.dispatch('pointerdown', touch({ pointerType: 'mouse' }));
    assert.equal(manager.windowTouchDrag, null, 'desktop mouse input keeps its existing path');
    win.header.dispatch('mousedown', { clientX: 140, clientY: 135 });
    dispatchWindow('mousemove', { clientX: 180, clientY: 175 });
    assert.equal(win.el.style.left, '140px');
    assert.equal(win.el.style.top, '160px');
    dispatchWindow('mouseup');
});

test('touch title-bar drags release capture and listeners on cancellation, hiding, close and reload', (t) => {
    const { manager, listeners, createWindow, dispatchWindow, touch } = createTitleDragHarness(t);
    const assertFinished = (captures) => {
        assert.equal(manager.windowTouchDrag, null);
        assert.equal(captures.size, 0);
        for (const type of ['pointermove', 'pointerup', 'pointercancel', 'blur']) {
            assert.equal(listeners.get(type)?.size || 0, 0, `${type} listener is removed`);
        }
    };
    const first = createWindow();
    first.win.header.dispatch('pointerdown', touch());
    dispatchWindow('pointercancel', touch());
    assertFinished(first.captures);
    first.win.header.dispatch('pointerdown', touch({ pointerType: 'pen' }));
    first.win.header.dispatch('lostpointercapture', touch());
    assertFinished(first.captures);
    first.win.header.dispatch('pointerdown', touch());
    dispatchWindow('blur');
    assertFinished(first.captures);
    first.win.header.dispatch('pointerdown', touch());
    document.hidden = true;
    manager._onVisibilityChange();
    assertFinished(first.captures);
    document.hidden = false;
    first.win.header.dispatch('pointerdown', touch());
    first.win.minimize();
    assertFinished(first.captures);
    const second = createWindow();
    second.win.header.dispatch('pointerdown', touch());
    second.win.close();
    assertFinished(second.captures);
    const third = createWindow();
    third.win.header.dispatch('pointerdown', touch());
    manager.destroy();
    assertFinished(third.captures);
    const left = third.win.el.style.left;
    dispatchWindow('pointermove', touch({ clientX: 999 }));
    assert.equal(third.win.el.style.left, left, 'a dead manager cannot keep moving its old windows');
});

test('window kinds can replace or veto params when their anchors are duplicated', (t) => {
    const { manager } = createHarness(t);
    const builder = () => null;
    const contexts = [];
    const replacement = { resourceId: 'fresh-resource', nested: { copied: true } };
    const dispose = manager.registerKind('ext:live-resource', builder, {
        duplicateParams(params, context) {
            contexts.push({ params, context });
            return replacement;
        }
    });

    const source = { resourceId: 'source-resource' };
    const context = { entity: { id: 'source-anchor' } };
    const copied = manager.duplicateWindowParams('ext:live-resource', source, context);
    assert.deepEqual(copied, {
        resourceId: 'fresh-resource',
        nested: { copied: true }
    });
    assert.notEqual(copied, replacement);
    assert.notEqual(copied.nested, replacement.nested);
    assert.equal(contexts[0].params, source);
    assert.equal(contexts[0].context, context);
    assert.equal(manager.duplicateWindowParams('ext:ordinary', source), undefined);

    manager.registerKind('ext:unsafe-resource', () => null, {
        duplicateParams: () => null
    });
    assert.equal(manager.duplicateWindowParams('ext:unsafe-resource', source), null);

    dispose();
    assert.equal(manager.kinds.has('ext:live-resource'), false);
    assert.equal(manager.kindDuplicateParams.has('ext:live-resource'), true);
    assert.equal(
        manager.duplicateWindowParams('ext:live-resource', source),
        null,
        'an unloaded kind keeps a fail-closed policy while its anchors survive'
    );
});

test('window duplication policies fail closed for invalid, async, or throwing callbacks', (t) => {
    const { manager } = createHarness(t);
    const builder = () => null;
    const source = { resourceId: 'source-resource' };

    assert.doesNotThrow(() => manager.registerKind('ext:null-options', builder, null));
    assert.equal(manager.duplicateWindowParams('ext:null-options', source), undefined,
        'legacy null options retain ordinary copy semantics');

    manager.registerKind('ext:invalid-policy', builder, { duplicateParams: 'new-id' });
    assert.equal(manager.duplicateWindowParams('ext:invalid-policy', source), null,
        'an explicitly invalid policy cannot fall back to aliased params');

    manager.registerKind('ext:throwing-policy', builder, {
        duplicateParams() {
            throw new Error('policy failed');
        }
    });
    assert.equal(manager.duplicateWindowParams('ext:throwing-policy', source), null);

    manager.registerKind('ext:async-policy', builder, {
        duplicateParams: async () => ({ resourceId: 'eventual-resource' })
    });
    assert.equal(manager.duplicateWindowParams('ext:async-policy', source), null);

    manager.registerKind('ext:non-plain-policy', builder, {
        duplicateParams: () => new Date(0)
    });
    assert.equal(manager.duplicateWindowParams('ext:non-plain-policy', source), null);

    manager.registerKind('ext:shape-changing-policy', builder, {
        duplicateParams: () => ({ toJSON: () => ['not', 'params'] })
    });
    assert.equal(manager.duplicateWindowParams('ext:shape-changing-policy', source), null);
});

test('window duplication policies survive core.ui manager replacement', (t) => {
    const harness = createHarness(t);
    const { grid, manager: first } = harness;
    const builder = () => null;
    const duplicateParams = ({ resourceId }) => ({ resourceId: `${resourceId}-copy` });
    const dispose = first.registerKind('ext:live-resource', builder, { duplicateParams });
    const kinds = new Map(first.kinds);
    const policies = new Map(first.kindDuplicateParams);

    first.destroy();
    const second = new WindowManager(grid);
    second.init(kinds, policies);
    grid.modules.get = (id) => id === 'core.ui' ? { windowManager: second } : null;

    try {
        assert.deepEqual(
            second.duplicateWindowParams('ext:live-resource', { resourceId: 'source' }),
            { resourceId: 'source-copy' }
        );
        dispose();
        assert.equal(second.kinds.has('ext:live-resource'), false);
        assert.equal(second.kindDuplicateParams.has('ext:live-resource'), true);
        assert.equal(
            second.duplicateWindowParams('ext:live-resource', { resourceId: 'source' }),
            null,
            'the unloaded-kind tombstone survives a later core.ui replacement'
        );
    } finally {
        second.destroy();
    }
});

test('unloaded window duplication tombstones survive core.ui manager replacement', (t) => {
    const { grid, manager: first } = createHarness(t);
    const dispose = first.registerKind('ext:live-resource', () => null, {
        duplicateParams: ({ resourceId }) => ({ resourceId: `${resourceId}-copy` })
    });
    dispose();
    const policies = new Map(first.kindDuplicateParams);

    first.destroy();
    const second = new WindowManager(grid);
    second.init(new Map(), policies);
    try {
        assert.equal(second.kinds.has('ext:live-resource'), false);
        assert.equal(
            second.duplicateWindowParams('ext:live-resource', { resourceId: 'source' }),
            null
        );
    } finally {
        second.destroy();
    }
});

test('desktop windows open fully inside the viewport near screen edges', () => {
    assert.deepEqual(clampDesktopWindowPosition({
        x: 1180,
        y: 690,
        width: 390,
        height: 480,
        viewportWidth: 1280,
        viewportHeight: 720
    }), { x: 870, y: 220 });
    assert.deepEqual(clampDesktopWindowPosition({
        x: -80,
        y: -50,
        width: 390,
        height: 480,
        viewportWidth: 1280,
        viewportHeight: 720
    }), { x: 20, y: 20 });
});

test('managed window creation clamps click-positioned panels to the viewport', (t) => {
    const { manager } = createHarness(t);
    const win = manager.create({
        title: 'Properties',
        x: 1200,
        y: 700,
        width: 390,
        height: 480
    });

    assert.equal(win.el.style.left, '870px');
    assert.equal(win.el.style.top, '220px');
});

test('flush panels clip content separately from exterior grips and retain native resizing', (t) => {
    const { manager } = createHarness(t);
    const panel = manager.create({ contentPadding: false });
    assert.match(panel.body.style.cssText, /padding:0;overflow:/);
    assert.equal(panel.el.dataset.gridWindowExteriorResize, 'true');
    assert.equal(panel.el.style.overflow, 'visible');
    assert.equal(panel.el.style.resize, 'none', 'the placement host uses exterior grips');
    assert.ok(panel.resizeHandles['bottom-right']);
    assert.notEqual(panel.frame, panel.el);
    assert.ok(panel.el.children.includes(panel.frame));
    assert.ok(panel.frame.children.includes(panel.body));
    assert.ok(!panel.el.children.includes(panel.body));
    assert.match(panel.frame.style.cssText, /position:relative;overflow:hidden/);
    assert.match(panel.frame.style.cssText, /border-radius:6px/);
    assert.equal(panel.frame.style.resize, 'both');
    panel.preMaximize = {};
    manager._syncMaximizeChrome(panel);
    assert.equal(panel.frame.style.resize, 'none');
    panel.preMaximize = null;
    manager._syncMaximizeChrome(panel);
    assert.equal(panel.frame.style.resize, 'both');
    const guest = manager.create({ contentPadding: false, guestResizeClearance: true });
    assert.match(guest.body.style.cssText, /padding:0;overflow:/);
    assert.equal(guest.el.dataset.gridWindowGuestClearance, 'true',
        'guest clearance moves outside the frame, not into its content');
    manager._syncMaximizeChrome(guest);
    assert.equal(guest.el.style.resize, 'none', 'the placement host stays independent of the native frame');
    const fixed = manager.create({ contentPadding: false, resizable: false });
    assert.equal(fixed.el.dataset.gridWindowExteriorResize, 'false');
    assert.deepEqual(Object.keys(fixed.resizeHandles), []);
});

test('native frame resizing synchronizes the host and resumes fill sizing', (t) => {
    const { manager } = createHarness(t);
    const win = manager.create({ contentPadding: false });
    win.el.style.maxWidth = '500px';
    win.el.style.maxHeight = '400px';
    for (const entityId of [null, 'placed-window']) {
        win.entityId = entityId;
        win.frame.style.width = '450px';
        win.frame.style.height = '350px';
        manager._syncNativeFrameSize(win);
        assert.equal(win.el.style.width, '450px');
        assert.equal(win.el.style.height, '350px');
        assert.equal(win.frame.style.width, '100%');
        assert.equal(win.frame.style.height, '100%');
    }
    win.frame.style.width = '900px';
    win.frame.style.height = '1px';
    manager._syncNativeFrameSize(win);
    assert.equal(win.el.style.width, '500px');
    assert.equal(win.el.style.height, `${win.minHeight}px`);
    win.preMaximize = {};
    win.frame.style.width = '300px';
    manager._syncNativeFrameSize(win);
    assert.equal(win.el.style.width, '500px', 'a late native observation cannot resize a maximized host');
    assert.equal(win.frame.style.width, '100%');
});

for (const guestResizeClearance of [false, true]) test(`placed panel hit testing includes exterior grips (guestResizeClearance=${guestResizeClearance})`, (t) => {
    const { manager } = createHarness(t);
    const win = manager.create({ contentPadding: false, guestResizeClearance });
    const size = { width: 300, height: 200 };
    const gap = guestResizeClearance ? 9 : 0;
    assert.equal(manager._exteriorResizeEdge(win, -gap - 3, 100, size), 'left');
    assert.equal(manager._exteriorResizeEdge(win, 303 + gap, 100, size), 'right');
    assert.equal(manager._exteriorResizeEdge(win, 100, 203 + gap, size), 'bottom');
    assert.equal(manager._exteriorResizeEdge(win, 309 + gap, 209 + gap, size), 'bottom-right');
    assert.equal(manager._exteriorResizeEdge(win, -gap - 9, 209 + gap, size), 'bottom-left');
    assert.equal(manager._exteriorResizeEdge(win, -gap - 9, -gap - 9, size), 'top-left');
    assert.equal(manager._exteriorResizeEdge(win, 309 + gap, -gap - 9, size), 'top-right');
    assert.equal(manager._exteriorResizeEdge(win, -gap - 17, -gap - 9, size), null);
    assert.equal(manager._exteriorResizeEdge(win, 309 + gap, -gap - 17, size), null);
    assert.equal(manager._exteriorResizeEdge(win, 100, -gap - 9, size), null);
    if (guestResizeClearance) {
        assert.equal(manager._exteriorResizeEdge(win, 304, 100, size), null);
        assert.equal(manager._exteriorResizeEdge(win, -4, -4, size), null);
        assert.equal(manager._exteriorResizeEdge(win, 304, -4, size), null);
    }
    assert.equal(manager._exteriorResizeEdge(win, 299, 100, size), null);
    win.preMaximize = {};
    assert.equal(manager._exteriorResizeEdge(win, 303 + gap, 100, size), null);
    assert.equal(manager._exteriorResizeEdge(win, -gap - 9, -gap - 9, size), null);
    assert.equal(manager._exteriorResizeEdge(win, 309 + gap, -gap - 9, size), null);
});

for (const contentPadding of [true, false]) test(`managed windows resize from every edge (contentPadding=${contentPadding})`, (t) => {
    const { document, manager } = createHarness(t);
    const listeners = new Map();
    window.addEventListener = (type, listener) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(listener);
    };
    window.removeEventListener = (type, listener) => listeners.get(type)?.delete(listener);
    const dispatchWindow = (type, event) => {
        for (const listener of [...(listeners.get(type) || [])]) listener(event);
    };
    const pointer = (clientX, clientY = 0) => ({
        button: 0,
        clientX,
        clientY,
        preventDefault() {},
        stopPropagation() {}
    });

    const win = manager.create({
        title: 'Resizable',
        contentPadding,
        x: 120,
        y: 100,
        width: 300,
        height: 200,
        minWidth: 180,
        minHeight: 80
    });
    assert.deepEqual(Object.keys(win.resizeHandles), contentPadding
        ? ['left', 'right', 'bottom', 'top-left', 'top-right', 'bottom-left']
        : ['left', 'right', 'bottom', 'top-left', 'top-right', 'bottom-left', 'bottom-right']);
    assert.equal(win.resizeHandles.left.getAttribute('aria-label'), 'Resize window from left edge');
    assert.equal(win.resizeHandles.right.getAttribute('aria-label'), 'Resize window from right edge');
    assert.equal(win.resizeHandles.bottom.getAttribute('aria-label'), 'Resize window from bottom edge');
    assert.equal(
        win.resizeHandles['bottom-left'].getAttribute('aria-label'),
        'Resize window from bottom-left corner'
    );
    assert.equal(win.resizeHandles['bottom-left'].getAttribute('aria-orientation'), null,
        'a corner drives both axes, so it reports no single orientation');
    assert.match(
        document.getElementById('grid-window-styles').textContent,
        /\[data-edge="bottom-left"\][^}]*clip-path: polygon\(\s*0 0,\s*7px 0,\s*7px 9px,\s*16px 9px,\s*16px 16px,\s*0 16px\s*\)/,
        'the corner is an L inside the frame the body reserves, so no pressable pixel of '
            + 'it sits within an Electron guest’s nine-pixel motion-routing clearance'
    );
    assert.equal(win.el.style.resize, contentPadding ? 'both' : 'none');
    assert.match(
        win.body.style.cssText,
        contentPadding ? /padding:10px 12px;margin:0 7px 7px/ : /padding:0;overflow:/,
        'the scrollport is inset behind the grips and guests retain at least nine pixels of clearance'
    );

    if (!contentPadding) {
        win.resizeHandles['bottom-right'].dispatch('mousedown', pointer(420, 300));
        dispatchWindow('mousemove', pointer(460, 330));
        assert.equal(win.el.style.width, '340px');
        assert.equal(win.el.style.height, '230px');
        dispatchWindow('mouseup', pointer(460, 330));
        win.el.style.width = '300px';
        win.el.style.height = '200px';
    }

    win.resizeHandles.left.dispatch('mousedown', pointer(120));
    dispatchWindow('mousemove', pointer(80));
    assert.equal(win.el.style.width, '340px');
    assert.equal(win.el.style.left, '80px', 'left resizing keeps the desktop right edge fixed');
    dispatchWindow('blur', {});
    assert.equal(win.resizeShield, null);
    assert.equal(listeners.get('mousemove')?.size || 0, 0);
    assert.equal(listeners.get('mouseup')?.size || 0, 0);
    assert.equal(listeners.get('blur')?.size || 0, 0);

    win.resizeHandles.right.dispatch('mousedown', pointer(420));
    dispatchWindow('mousemove', pointer(460));
    assert.equal(win.el.style.width, '380px');
    dispatchWindow('mouseup', pointer(460));

    win.resizeHandles.bottom.dispatch('mousedown', pointer(200, 300));
    dispatchWindow('mousemove', pointer(200, 350));
    assert.equal(win.el.style.height, '250px');
    dispatchWindow('mouseup', pointer(200, 350));

    win.el.style.width = '300px';
    win.el.style.height = '200px';
    win.el.style.left = '120px';
    win.resizeHandles['bottom-left'].dispatch('mousedown', pointer(120, 300));
    dispatchWindow('mousemove', pointer(80, 340));
    assert.equal(win.el.style.width, '340px', 'the corner widens on the horizontal axis');
    assert.equal(win.el.style.height, '240px', 'and grows on the vertical axis in the same drag');
    assert.equal(win.el.style.left, '80px', 'while the desktop right edge stays pinned');
    dispatchWindow('mouseup', pointer(80, 340));

    for (const corner of ['top-left', 'top-right']) {
        const left = corner === 'top-left';
        const startX = left ? 120 : 420;
        const handle = win.resizeHandles[corner];
        assert.equal(handle.getAttribute('aria-label'), `Resize window from ${corner} corner`);
        assert.equal(handle.getAttribute('aria-orientation'), null);
        win.el.style.width = '300px';
        win.el.style.height = '200px';
        win.el.style.left = '120px';
        win.el.style.top = '100px';
        win.el.style.maxWidth = '360px';
        win.el.style.maxHeight = '260px';
        handle.dispatch('mousedown', pointer(startX, 100));
        assert.equal(win.resizeShield.style.cursor, left ? 'nwse-resize' : 'nesw-resize');
        dispatchWindow('mousemove', pointer(startX + (left ? -40 : 40), 60));
        assert.equal(win.el.style.width, '340px');
        assert.equal(win.el.style.height, '240px');
        assert.equal(win.el.style.left, left ? '80px' : '120px');
        assert.equal(win.el.style.top, '60px', 'top resizing keeps the desktop bottom edge fixed');

        dispatchWindow('mousemove', pointer(startX + (left ? 500 : -500), 500));
        assert.equal(win.el.style.width, '180px', 'inward drags respect the minimum width');
        assert.equal(win.el.style.height, '80px', 'inward drags respect the minimum height');
        assert.equal(win.el.style.left, left ? '240px' : '120px');
        assert.equal(win.el.style.top, '220px', 'clamping still pins the opposite corner');

        dispatchWindow('mousemove', pointer(startX + (left ? -500 : 500), -500));
        assert.equal(win.el.style.width, '360px', 'outward drags respect the maximum width');
        assert.equal(win.el.style.height, '260px', 'outward drags respect the maximum height');
        assert.equal(win.el.style.left, left ? '60px' : '120px');
        assert.equal(win.el.style.top, '40px');
        dispatchWindow('mouseup', pointer(startX, 100));
        assert.equal(win.resizeShield, null);

        win.preMaximize = {};
        handle.dispatch('mousedown', pointer(startX, 100));
        assert.equal(win.resizeShield, null, 'maximized windows cannot begin a corner resize');
        win.preMaximize = null;
    }
});

test('placed windows translate edge drags through their CSS3D plane', (t) => {
    const { manager } = createHarness(t);
    const listeners = new Map();
    window.addEventListener = (type, listener) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(listener);
    };
    window.removeEventListener = (type, listener) => listeners.get(type)?.delete(listener);
    const dispatchWindow = (type, event) => {
        for (const listener of [...(listeners.get(type) || [])]) listener(event);
    };
    const pointer = (clientX, clientY = 0) => ({
        button: 0,
        clientX,
        clientY,
        preventDefault() {},
        stopPropagation() {}
    });

    const win = manager.create({ title: 'Placed', width: 300, height: 200 });
    win.entityId = 'placed-anchor';
    win.cssObj = {};
    manager._placedWindowResizePoint = (_win, x, y) => ({ x, y });

    win.resizeHandles.right.dispatch('mousedown', pointer(100, 100));
    dispatchWindow('mousemove', pointer(120, 100));
    assert.equal(win.el.style.width, '340px',
        'the centered CSS3D plane keeps its dragged right edge under the pointer');
    dispatchWindow('mouseup', pointer(120, 100));

    win.resizeHandles.bottom.dispatch('mousedown', pointer(120, 100));
    dispatchWindow('mousemove', pointer(120, 125));
    assert.equal(win.el.style.height, '250px',
        'the bottom edge uses local plane pixels instead of raw screen scale');
    dispatchWindow('mouseup', pointer(120, 125));

    for (const corner of ['top-left', 'top-right']) {
        win.el.style.width = '300px';
        win.el.style.height = '200px';
        const { left, top } = win.el.style;
        const endX = corner === 'top-left' ? 80 : 120;
        win.resizeHandles[corner].dispatch('mousedown', pointer(100, 100));
        dispatchWindow('mousemove', pointer(endX, 85));
        assert.equal(win.el.style.width, '340px');
        assert.equal(win.el.style.height, '230px', 'top corners grow upward in local plane pixels');
        assert.equal(win.el.style.left, left, 'placed windows keep their centered spatial anchor');
        assert.equal(win.el.style.top, top);
        dispatchWindow('mouseup', pointer(endX, 85));
    }
});

test('managed window roots stay opaque for punch-through compositing', (t) => {
    const { manager } = createHarness(t);
    const win = manager.create({ title: 'Opaque root' });

    assert.match(win.el.style.cssText, /background:rgb\(20,20,30\)/);
    assert.doesNotMatch(win.el.style.cssText, /background:rgba\(20,20,30,/,
        'translucent window chrome must not reveal the page through a canvas punch');
});

test('placed-window wheel controls receive their own wheel gesture', (t) => {
    const { document, manager } = createHarness(t);
    const content = document.createElement('canvas');
    content.setAttribute('data-grid-window-wheel-control', 'true');
    const win = manager.create({ title: 'Model', content });
    win.entityId = 'placed-window';
    document.elementFromPoint = () => content;
    let prevented = 0;
    let stopped = 0;

    manager._onGlobalWheel({
        clientX: 20,
        clientY: 20,
        deltaY: 100,
        preventDefault: () => { prevented += 1; },
        stopPropagation: () => { stopped += 1; }
    });

    assert.equal(prevented, 1);
    assert.equal(stopped, 0);
});

test('a placed window hands Ctrl + wheel to content that zooms, and still scrolls it otherwise', (t) => {
    const { document, manager } = createHarness(t);
    const before = { WheelEvent: globalThis.WheelEvent, getComputedStyle: globalThis.getComputedStyle };
    t.after(() => Object.assign(globalThis, before));
    globalThis.WheelEvent = class { constructor(type, init) { Object.assign(this, init, { type }); } };
    globalThis.getComputedStyle = () => ({ overflowY: 'auto' });
    const scroller = document.createElement('div');
    scroller.setAttribute('data-grid-window-wheel-zoom', 'true');
    Object.assign(scroller, { scrollHeight: 900, clientHeight: 300, scrollTop: 0 });
    const received = [];
    scroller.dispatchEvent = (event) => received.push(event);
    const page = document.createElement('div');
    scroller.appendChild(page);
    const win = manager.create({ title: 'Reader', content: scroller });
    win.entityId = 'placed-reader';
    document.elementFromPoint = () => page;
    let prevented = 0;
    let stopped = 0;
    const wheel = (ctrlKey) => manager._onGlobalWheel({
        clientX: 20, clientY: 20, deltaY: 40, ctrlKey,
        preventDefault: () => { prevented += 1; },
        stopPropagation: () => { stopped += 1; }
    });

    wheel(true);
    assert.equal(received.length, 1);
    assert.equal(received[0].ctrlKey, true);
    assert.equal(received[0].deltaY, 40);
    assert.equal(scroller.scrollTop, 0);

    wheel(false);
    assert.equal(received.length, 1);
    assert.equal(scroller.scrollTop, 40);
    // The original event never also reaches the reader, the page or the world.
    assert.equal(prevented, 2);
    assert.equal(stopped, 2);
});

test('a tab strip turns the wheel into horizontal scrolling while it overflows', (t) => {
    const { document } = createHarness(t);
    const strip = document.createElement('div');
    strip.scrollWidth = 480;
    strip.clientWidth = 240;
    strip.scrollLeft = 0;
    enableTabStripWheelScroll(strip);

    assert.equal(strip.getAttribute(TAB_STRIP_SCROLL_ATTRIBUTE), 'true');

    let prevented = 0;
    const wheel = (overrides) => strip.dispatch('wheel', {
        deltaX: 0,
        deltaY: 0,
        deltaMode: 0,
        preventDefault: () => { prevented += 1; },
        ...overrides
    });

    wheel({ deltaY: 100 });
    assert.equal(strip.scrollLeft, 100);
    assert.equal(prevented, 1);

    // Line-mode deltas (reported by some mice) still move a usable distance.
    wheel({ deltaY: 3, deltaMode: 1 });
    assert.equal(strip.scrollLeft, 148);

    // A trackpad's sideways gesture keeps working once the strip owns the event.
    wheel({ deltaX: -48, deltaY: 4 });
    assert.equal(strip.scrollLeft, 100);

    // Against the end the strip clamps and hands the gesture back, so a wheel
    // that can no longer move tabs still scrolls whatever is behind them.
    strip.scrollLeft = 240;
    wheel({ deltaY: 100 });
    assert.equal(strip.scrollLeft, 240);
    assert.equal(prevented, 3);
});

test('a tab strip that fits leaves the wheel to the pane behind it', (t) => {
    const { document } = createHarness(t);
    const strip = document.createElement('div');
    strip.scrollWidth = 240;
    strip.clientWidth = 240;
    strip.scrollLeft = 0;
    enableTabStripWheelScroll(strip);
    let prevented = 0;

    strip.dispatch('wheel', {
        deltaY: 100,
        preventDefault: () => { prevented += 1; }
    });

    assert.equal(strip.scrollLeft, 0);
    assert.equal(prevented, 0);
});

test('a rebuilt tab strip scrolls its selected tab back into view', (t) => {
    const { document } = createHarness(t);
    const strip = document.createElement('div');
    strip.scrollWidth = 480;
    strip.clientWidth = 240;
    strip.scrollLeft = 0;
    strip.offsetLeft = 0;
    const active = document.createElement('button');
    active.className = 'sm-tab active';
    active.offsetLeft = 360;
    active.offsetWidth = 80;
    strip.appendChild(active);

    // Panels rebuild their strip on every render, which drops the offset back
    // to 0 and can leave the tab the user just picked off the right edge.
    assert.equal(revealActiveTabStripItem(strip), true);
    assert.equal(strip.scrollLeft, 200);
    assert.equal(revealActiveTabStripItem(strip), false,
        'a tab already in view keeps the offset the user scrolled to');
});

test('a strip scrolled to its left edge is a position, not a missing one', (t) => {
    const { document } = createHarness(t);
    const strip = document.createElement('div');
    strip.scrollWidth = 480;
    strip.clientWidth = 240;
    strip.scrollLeft = 0;
    strip.offsetLeft = 0;
    const active = document.createElement('button');
    active.className = 'cyb-tab active';
    active.offsetLeft = 360;
    active.offsetWidth = 80;
    strip.appendChild(active);

    assert.equal(captureTabStripOffset(null), null, 'no previous strip is nothing to restore');
    assert.equal(captureTabStripOffset(strip), 0);

    // The user wheeled a strip whose selected tab sits off the right edge back
    // to the left edge. A rebuild must leave it there.
    restoreTabStripOffset(strip, 0);
    assert.equal(strip.scrollLeft, 0);

    restoreTabStripOffset(strip, null);
    assert.equal(strip.scrollLeft, 200,
        'a first render, or one that switched tabs, still reveals the selection');
});

test('Help keeps a wheeled tab strip while navigating inside the open tab', (t) => {
    const { document, grid, manager } = createHarness(t);
    const menu = new HelpMenu(grid, manager);
    // The page body renders Markdown through text nodes the fake DOM has no
    // use for; this test is about the strip above it.
    menu._renderPage = () => {};
    const root = menu._buildOptions({ tabs: [{ history: ['home'], pos: 0 }] }).content;
    const strip = root._els.tabstrip;
    strip.scrollWidth = 400;
    strip.clientWidth = 100;
    strip.scrollLeft = 150;

    // `innerHTML = ''` empties a real strip; teach this one to do the same, or
    // the stale tabs stay behind and answer the lookup for the selected one.
    Object.defineProperty(strip, 'innerHTML', {
        get: () => '',
        set: () => {
            for (const child of strip.children) child.parentNode = null;
            strip.children = [];
        }
    });

    // Lay the rebuilt tabs out left to right so revealing one has somewhere to
    // scroll to; without measurements every reveal is a no-op.
    const create = document.createElement.bind(document);
    let laidOut = 0;
    document.createElement = (tagName) => {
        const el = create(tagName);
        el.offsetWidth = 80;
        el.offsetLeft = laidOut++ * 80;
        return el;
    };

    menu._navigate(root, 'objects');

    assert.equal(strip.scrollLeft, 150,
        'reading a different page in the same tab leaves the strip alone');

    menu._openTab(root, 'windows');

    assert.notEqual(strip.scrollLeft, 150,
        'a new tab is a selection change, so the strip reveals it instead');
});

test('a placed window scrolls a hovered tab strip sideways', (t) => {
    const { document, manager } = createHarness(t);
    const content = document.createElement('div');
    const strip = document.createElement('div');
    strip.scrollWidth = 400;
    strip.clientWidth = 200;
    strip.scrollLeft = 0;
    enableTabStripWheelScroll(strip);
    const tab = document.createElement('button');
    strip.appendChild(tab);
    content.appendChild(strip);
    const win = manager.create({ title: 'Placed deck', content });
    win.entityId = 'placed-deck';
    document.elementFromPoint = () => tab;
    let prevented = 0;
    let stopped = 0;

    manager._onGlobalWheel({
        clientX: 20,
        clientY: 20,
        deltaY: 120,
        preventDefault: () => { prevented += 1; },
        stopPropagation: () => { stopped += 1; }
    });

    // The strip's own listener never runs for a window in the world: the
    // native event went to the canvas, so the manager applies the gesture.
    assert.equal(strip.scrollLeft, 120);
    assert.equal(prevented, 1);
    assert.equal(stopped, 1);
});

test('overlay world surfaces recover Chromium-misdirected wheel input above the underlay', (t) => {
    const { document, grid, manager } = createHarness(t);
    const parts = createPunchHarnessScene();
    installPunchHarness(grid, manager, parts);
    const frame = document.createElement('div');
    frame.style.width = '960px';
    frame.style.height = '540px';
    const iframe = document.createElement('iframe');
    frame.appendChild(iframe);
    const anchor = new THREE.Object3D();
    anchor.scale.set(1.6 / 960, 0.9 / 540, 1.6 / 960);
    const surface = manager.createWorldSurface({
        element: frame,
        anchor,
        interactive: true
    });
    const win = manager.create({ title: 'Underlay behind overlay' });
    manager._attachTo3D(win, parts.entity);
    manager.onUpdate(0.3);

    // Reproduce Chromium's miss: the transformed DOM is visually present,
    // but elementFromPoint falls through to the page.
    document.elementFromPoint = () => document.body;
    let prevented = 0;
    let stopped = 0;
    const wheel = () => manager._onGlobalWheel({
        clientX: 640,
        clientY: 360,
        deltaY: 100,
        preventDefault: () => { prevented += 1; },
        stopPropagation: () => { stopped += 1; }
    });

    assert.equal(manager._hitTestPlacedWindowAtScreen(640, 360)?.win, win,
        'normal canvas-yield hit testing considers only punched underlay targets');
    assert.equal(manager._hitTestPlacedWindowAtScreen(640, 360, {
        includeOverlaySurfaces: true
    })?.surface, surface,
    'the visually topmost overlay wins the transformed-DOM fallback');
    wheel();

    assert.equal(prevented, 1);
    assert.equal(stopped, 1);

    surface.setInteractive(false);
    wheel();

    assert.equal(prevented, 2,
        'a non-interactive overlay becomes transparent to the punched window beneath it');
    assert.equal(stopped, 2);

    manager._restoreTo2D(win);
    wheel();
    assert.equal(prevented, 2, 'without another world DOM target the gesture reaches the world');
    assert.equal(stopped, 2, 'non-interactive surfaces do not block world input');

    t.after(() => {
        parts.occluder.geometry.dispose();
        parts.occluderMaterial.dispose();
    });
});

test('a locked placed-window title bar reaches the entity drag funnel without starting a drag', (t) => {
    const { document, grid, manager } = createHarness(t);
    const entity = {
        id: 'locked-window-anchor',
        type: 'core:window',
        data: { movementLocked: true }
    };
    grid.modules.get = (id) => id === 'core.entities'
        ? { api: { get: (entityId) => entityId === entity.id ? entity : null } }
        : null;

    const interactions = new WorldInteractions(grid, manager);
    interactions.init();
    let funnelCalls = 0;
    const onEntityMouseDown = interactions._onEntityMouseDown.bind(interactions);
    interactions._onEntityMouseDown = (payload) => {
        funnelCalls++;
        return onEntityMouseDown(payload);
    };

    const win = manager.create({
        title: 'Locked placed window',
        content: document.createElement('div')
    });
    win.entityId = entity.id;
    const header = win.header;
    let prevented = 0;
    header.dispatch('mousedown', {
        button: 0,
        clientX: 80,
        clientY: 90,
        preventDefault: () => { prevented++; },
        target: header
    });

    assert.equal(prevented, 1);
    assert.equal(funnelCalls, 1);
    assert.equal(interactions.dragState, null);
    interactions.destroy();
});

test('a placed-window move grip starts the normal entity drag without blocking body controls', (t) => {
    const { document, grid, manager } = createHarness(t);
    const contentBtn = document.createElement('button');
    let contentClicks = 0;
    contentBtn.addEventListener('click', () => { contentClicks++; });
    const entity = {
        id: 'movable-window-anchor',
        type: 'core:window',
        data: {},
        position: new THREE.Vector3(0, 1.5, -4),
        rotation: new THREE.Euler(),
        scale: new THREE.Vector3(1, 1, 1)
    };
    const camera = new THREE.PerspectiveCamera(75, 16 / 9);
    camera.position.set(0, 1.5, 0);
    camera.lookAt(entity.position);
    camera.updateMatrixWorld(true);
    grid.modules.get = (id) => {
        if (id === 'core.entities') {
            return { api: { get: (entityId) => entityId === entity.id ? entity : null } };
        }
        if (id === 'core.scene') return { camera, freeLookActive: false };
        return null;
    };

    const interactions = new WorldInteractions(grid, manager);
    interactions.init();
    const win = manager.create({ title: 'Movable placed window', content: contentBtn });
    win.entityId = entity.id;

    let prevented = 0;
    let stopped = 0;
    win.move3dBtn.dispatch('mousedown', {
        button: 0,
        clientX: 640,
        clientY: 180,
        altKey: false,
        preventDefault: () => { prevented++; },
        stopPropagation: () => { stopped++; },
        target: win.move3dBtn
    });
    contentBtn.dispatch('click');

    assert.equal(prevented, 1);
    assert.equal(stopped, 1);
    assert.equal(interactions.dragState?.entity, entity);
    assert.equal(interactions.dragState?.startX, 640);
    assert.equal(interactions.dragState?.startY, 180);
    assert.equal(contentClicks, 1, 'placed window content remains interactive');
    interactions.destroy();
});

test('a placed-window title bar forwards right click to the entity context menu', (t) => {
    const { document, grid, manager } = createHarness(t);
    const win = manager.create({
        title: 'Placed panel',
        content: document.createElement('div')
    });
    win.entityId = 'placed-window-anchor';
    let payload = null;
    grid.modules.on('entity:rightclicked', (event) => { payload = event; });
    let prevented = 0;
    let stopped = 0;

    win.header.dispatch('contextmenu', {
        clientX: 180,
        clientY: 95,
        target: win.titleEl,
        preventDefault: () => { prevented++; },
        stopPropagation: () => { stopped++; }
    });

    assert.equal(prevented, 1);
    assert.equal(stopped, 1);
    assert.deepEqual(payload, {
        entityId: 'placed-window-anchor',
        screenX: 180,
        screenY: 95,
        source: 'placed-window'
    });
});

test('new 3D windows cascade below overlapping title bars so every move grip stays reachable', async (t) => {
    const { grid, manager } = createHarness(t);
    const existing = manager.create({ title: 'Space Map' });
    existing.entityId = 'existing-window-anchor';
    existing.cssObj = { visible: true };
    existing.el.style.pointerEvents = 'auto';
    existing.header.getBoundingClientRect = () => ({
        left: 400,
        right: 880,
        top: 110,
        bottom: 160,
        width: 480,
        height: 50
    });

    const win = manager.create({ title: 'Inventory' });
    const windowRect = { width: 340, height: 400 };
    win.el.getBoundingClientRect = () => windowRect;

    const camera = new THREE.PerspectiveCamera(75, 16 / 9);
    camera.position.set(0, 2, 5);
    camera.lookAt(0, 2, 0);
    camera.updateMatrixWorld(true);
    let spawnedData = null;
    const anchor = {
        id: 'inventory-window-anchor',
        data: {},
        mesh: { visible: true },
        position: new THREE.Vector3(),
        rotation: new THREE.Euler(),
        scale: new THREE.Vector3(1, 1, 1)
    };
    grid.modules.get = (id) => {
        if (id === 'core.scene') return { camera };
        if (id === 'core.entities') {
            return {
                api: {
                    spawn: async (_type, data) => {
                        spawnedData = data;
                        anchor.position.set(data.position.x, data.position.y, data.position.z);
                        return anchor;
                    }
                }
            };
        }
        if (id === 'core.spaces') return { api: { getActiveEntityIds: () => null } };
        return null;
    };
    manager._ensureCss3d = () => {
        manager.cssScene ||= { add() {}, remove() {} };
    };

    await win.toggle3D();

    const position = new THREE.Vector3(
        spawnedData.position.x,
        spawnedData.position.y,
        spawnedData.position.z
    );
    const forward = new THREE.Vector3();
    camera.getWorldDirection(forward);
    const depth = position.clone().sub(camera.position).dot(forward);
    const pixelsPerWorldUnit = window.innerHeight /
        (2 * depth * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)));
    const projectedCenter = position.clone().project(camera);
    const centerY = (1 - projectedCenter.y) * window.innerHeight / 2;
    const projectedTop = centerY - windowRect.height * WINDOW_WORLD_SCALE * pixelsPerWorldUnit / 2;
    const projectedBottom = centerY + windowRect.height * WINDOW_WORLD_SCALE * pixelsPerWorldUnit / 2;

    assert.ok(projectedTop >= 168 - 0.001,
        `the newer panel starts below the older title bar plus its interaction gap (${projectedTop})`);
    assert.ok(projectedBottom <= window.innerHeight - 20 + 0.001,
        'the cascaded panel keeps its resize handle inside the viewport');
});

test('3D window cascade switches above a low title bar to keep the full panel usable', async (t) => {
    const { grid, manager } = createHarness(t);
    const existing = manager.create({ title: 'Low panel' });
    existing.entityId = 'low-window-anchor';
    existing.cssObj = { visible: true };
    existing.el.style.pointerEvents = 'auto';
    existing.header.getBoundingClientRect = () => ({
        left: 400,
        right: 880,
        top: 480,
        bottom: 530,
        width: 480,
        height: 50
    });

    const win = manager.create({ title: 'Inventory' });
    const windowRect = { width: 340, height: 400 };
    win.el.getBoundingClientRect = () => windowRect;

    const camera = new THREE.PerspectiveCamera(75, 16 / 9);
    camera.position.set(0, 2, 5);
    camera.lookAt(0, 2, 0);
    camera.updateMatrixWorld(true);
    let spawnedData = null;
    const anchor = {
        id: 'inventory-window-anchor',
        data: {},
        mesh: { visible: true },
        position: new THREE.Vector3(),
        rotation: new THREE.Euler(),
        scale: new THREE.Vector3(1, 1, 1)
    };
    grid.modules.get = (id) => {
        if (id === 'core.scene') return { camera };
        if (id === 'core.entities') {
            return {
                api: {
                    spawn: async (_type, data) => {
                        spawnedData = data;
                        anchor.position.set(data.position.x, data.position.y, data.position.z);
                        return anchor;
                    }
                }
            };
        }
        if (id === 'core.spaces') return { api: { getActiveEntityIds: () => null } };
        return null;
    };
    manager._ensureCss3d = () => {
        manager.cssScene ||= { add() {}, remove() {} };
    };

    await win.toggle3D();

    const position = new THREE.Vector3(
        spawnedData.position.x,
        spawnedData.position.y,
        spawnedData.position.z
    );
    const forward = new THREE.Vector3();
    camera.getWorldDirection(forward);
    const depth = position.clone().sub(camera.position).dot(forward);
    const pixelsPerWorldUnit = window.innerHeight /
        (2 * depth * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)));
    const projectedCenter = position.clone().project(camera);
    const centerY = (1 - projectedCenter.y) * window.innerHeight / 2;
    const projectedHeight = windowRect.height * WINDOW_WORLD_SCALE * pixelsPerWorldUnit;
    const projectedTop = centerY - projectedHeight / 2;
    const projectedBottom = centerY + projectedHeight / 2;

    assert.ok(projectedTop >= 20 - 0.001,
        'the cascaded panel keeps its title bar inside the viewport');
    assert.ok(projectedBottom <= 472 + 0.001,
        `the full panel moves above the existing title bar with an interaction gap (${projectedBottom})`);
});

test('placing a tall window keeps its title bar framed in the camera view', async (t) => {
    const { grid, manager } = createHarness(t);
    const win = manager.create({ title: 'Objects' });
    win.el.getBoundingClientRect = () => ({ width: 680, height: 700 });

    const camera = new THREE.PerspectiveCamera(75, 16 / 9);
    camera.position.set(0, 2, 5);
    camera.lookAt(0, 2, 0);
    camera.updateMatrixWorld(true);
    let spawnedData = null;
    const anchor = {
        id: 'tall-window-anchor',
        data: {},
        mesh: { visible: true },
        position: new THREE.Vector3(),
        rotation: new THREE.Euler(),
        scale: new THREE.Vector3(1, 1, 1)
    };
    grid.modules.get = (id) => {
        if (id === 'core.scene') return { camera };
        if (id === 'core.entities') {
            return {
                api: {
                    spawn: async (_type, data) => {
                        spawnedData = data;
                        anchor.position.set(data.position.x, data.position.y, data.position.z);
                        return anchor;
                    }
                }
            };
        }
        if (id === 'core.spaces') return { api: { getActiveEntityIds: () => null } };
        return null;
    };
    manager._ensureCss3d = () => {
        manager.cssScene ||= { add() {}, remove() {} };
    };

    await win.toggle3D();

    const distance = camera.position.distanceTo(new THREE.Vector3(
        spawnedData.position.x,
        spawnedData.position.y,
        spawnedData.position.z
    ));
    const halfVisibleHeight = distance * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
    assert.ok(distance > 3.5, 'a tall window is placed farther away than the fixed legacy distance');
    assert.ok(
        halfVisibleHeight > spawnedData.height * WINDOW_WORLD_SCALE / 2,
        'the full window height begins inside the vertical camera frustum'
    );
});

test('Flatland places windows face-up on the grid at the player-relative X/Z anchor', async (t) => {
    const { grid, manager } = createHarness(t);
    const win = manager.create({ title: 'Inventory' });
    win.el.getBoundingClientRect = () => ({ width: 340, height: 400 });
    const staleCamera = new THREE.PerspectiveCamera(75, 16 / 9);
    staleCamera.position.set(-40, 80, 90);
    staleCamera.lookAt(0, 0, 0);
    staleCamera.updateMatrixWorld(true);
    const flatlandCamera = new THREE.OrthographicCamera(-20, 20, 10, -10);
    flatlandCamera.position.set(8, 251, -2);
    flatlandCamera.lookAt(8, 1, -2);
    flatlandCamera.updateMatrixWorld(true);
    let placementOptions = null;
    let spawnedData = null;
    const anchor = {
        id: 'flatland-window-anchor',
        data: {},
        mesh: { visible: true },
        position: new THREE.Vector3(),
        rotation: new THREE.Euler(),
        scale: new THREE.Vector3(1, 1, 1)
    };
    grid.modules.get = (id) => {
        if (id === 'core.scene') return {
            camera: staleCamera,
            flatlandCamera,
            navigationCamera: flatlandCamera,
            renderCamera: flatlandCamera,
            api: {
                getViewMode: () => 'flatland',
                getInteractionCamera: () => flatlandCamera,
                getPlacementPose: (options) => {
                    placementOptions = options;
                    return {
                        source: 'flatland-player',
                        position: { x: 11, y: 1, z: -2 },
                        rotation: { x: 0, y: -Math.PI / 2, z: 0 }
                    };
                }
            }
        };
        if (id === 'core.entities') return { api: {
            spawn: async (_type, data) => {
                spawnedData = data;
                anchor.position.set(data.position.x, data.position.y, data.position.z);
                anchor.rotation.set(data.rotation.x, data.rotation.y, data.rotation.z);
                return anchor;
            }
        } };
        if (id === 'core.spaces') return { api: { getActiveEntityIds: () => null } };
        return null;
    };
    manager._ensureCss3d = () => {
        manager.cssScene ||= { add() {}, remove() {} };
    };

    await win.toggle3D();

    assert.ok(placementOptions.distance > 0);
    assert.equal(placementOptions.minY, 0.005);
    assert.deepEqual(spawnedData.position, { x: 11, y: 0.005, z: -2 });
    assert.deepEqual(spawnedData.rotation, { x: -Math.PI / 2, y: 0, z: 0 });
    const normal = new THREE.Vector3(0, 0, 1).applyQuaternion(win.cssObj.quaternion);
    assert.ok(normal.distanceTo(new THREE.Vector3(0, 1, 0)) < 1e-8);
    const top = new THREE.Vector3(0, 1, 0).applyQuaternion(win.cssObj.quaternion);
    assert.ok(top.distanceTo(new THREE.Vector3(0, 0, -1)) < 1e-8);
});

test('managed world surfaces follow Three.js anchors and clean up idempotently', (t) => {
    const { document, manager } = createHarness(t);
    // CSS3DRenderer itself needs a full browser DOM. The surface contract is
    // exercised here with the same Three.js scene object it manages at run
    // time, while leaving renderer construction to the browser/build checks.
    manager._ensureCss3d = () => {
        manager.cssScene ||= new THREE.Scene();
        manager.cssRenderer ||= { render() {}, domElement: { remove() {} } };
    };
    const parent = new THREE.Group();
    parent.position.set(4, 5, 6);
    parent.rotation.set(0.3, 0.6, -0.2);
    parent.scale.set(2, 3, 4);
    const anchor = new THREE.Object3D();
    anchor.position.set(1, 2, 3);
    anchor.rotation.set(-0.4, 0.2, 0.5);
    anchor.scale.set(0.01, 0.02, 0.01);
    parent.add(anchor);
    parent.updateMatrixWorld(true);
    const element = document.createElement('iframe');

    const surface = manager.createWorldSurface({ element, anchor, interactive: false });
    assert.equal(manager.worldSurfaces.has(surface), true);
    assert.equal(surface.interactive, false);
    assert.equal(surface.compositingMode, 'overlay');
    assert.equal(surface.cssObj.parent, manager.cssScene,
        'arbitrary DOM defaults to the alpha-preserving overlay');
    assert.equal(surface.punchMesh, null, 'default surfaces never clear scene pixels');
    assert.deepEqual(surface.cssObj.matrix.elements, anchor.matrixWorld.elements,
        'the CSS surface preserves the full world matrix, including parent shear');
    assert.equal(surface.cssObj.matrixAutoUpdate, false);
    assert.equal(element.style.pointerEvents, 'none');
    assert.equal(element.inert, true);
    assert.equal(element.dataset.gridWorldSurfaceInteractive, 'false');
    assert.equal(element.style.backfaceVisibility, 'hidden');
    assert.equal(element.dataset.gridWorldSurface, 'true');
    assert.equal(surface.cssObj.visible, true);

    assert.equal(surface.setInteractive(true), true);
    assert.equal(surface.interactive, true);
    assert.equal(element.style.pointerEvents, 'auto');
    assert.equal(element.inert, false);
    assert.equal(element.dataset.gridWorldSurfaceInteractive, 'true');
    assert.equal(surface.focus(element), true);
    assert.equal(document.activeElement, element);
    assert.equal(surface.setInteractive(false), true);
    assert.equal(document.activeElement, null,
        'disabling an interactive surface releases its local DOM focus');
    assert.equal(surface.setInteractive(true), true);
    parent.visible = false;
    manager._syncWorldSurface(surface);
    assert.equal(surface.cssObj.visible, false,
        'a CSS surface follows the complete Three.js ancestor visibility chain');
    assert.equal(element.style.pointerEvents, 'none',
        'hidden DOM surfaces cannot intercept world input');
    assert.equal(element.inert, true);
    assert.equal(surface.setInteractive(false), true);
    assert.equal(surface.setInteractive(true), true);
    assert.equal(element.style.pointerEvents, 'none',
        'interaction mode cannot re-enable a hidden surface');
    parent.visible = true;
    manager._syncWorldSurface(surface);
    assert.equal(surface.cssObj.visible, true);
    assert.equal(element.style.pointerEvents, 'auto');
    assert.equal(surface.setDoubleSided(true), true);
    assert.equal(element.style.backfaceVisibility, 'visible');
    assert.equal(surface.destroy(), true);
    assert.equal(surface.destroy(), false);
    assert.equal(manager.worldSurfaces.size, 0);
});

test('minimize creates a standalone bottom box and restore reopens the window', (t) => {
    const { document, manager } = createHarness(t);
    const win = manager.create({ title: 'Objects' });

    assert.match(
        document.getElementById('grid-window-styles').textContent,
        /\.grid-window\[hidden\]\s*\{\s*display:\s*none;/
    );
    assert.equal(win.body.className, 'grid-window-body');
    assert.match(
        document.getElementById('grid-window-styles').textContent,
        /\.grid-window-body::\-webkit-scrollbar-thumb/
    );

    win.minimizeBtn.dispatch('click');

    assert.equal(win.minimized, true);
    assert.equal(win.el.hidden, true);
    assert.equal(manager.minimizedDock.parentNode, document.body);
    assert.equal(manager.minimizedDock.className, 'grid-window-minimized-dock');
    assert.equal(manager.minimizedDock.children.length, 1);

    const [restoreBtn, closeBtn] = win.minimizedEl.children;
    assert.equal(restoreBtn.textContent, 'Objects');
    assert.equal(restoreBtn.getAttribute('aria-label'), 'Restore Objects');
    assert.equal(closeBtn.children[0].dataset.icon, 'close');
    assert.equal(closeBtn.getAttribute('aria-label'), 'Close Objects');

    restoreBtn.dispatch('click');

    assert.equal(win.minimized, false);
    assert.equal(win.el.hidden, false);
    assert.equal(manager.minimizedDock, null);
    assert.equal(manager.windows.has(win), true);
    assert.equal(document.activeElement, win.minimizeBtn);
});

test('minimized boxes share layout and each close button closes only its window', (t) => {
    const { manager } = createHarness(t);
    const first = manager.create({ title: 'First' });
    const second = manager.create({ title: 'Second' });

    first.minimize();
    second.minimize();
    const dock = manager.minimizedDock;

    assert.equal(dock.children.length, 2);
    first.minimizedEl.children[1].dispatch('click');

    assert.equal(manager.windows.has(first), false);
    assert.equal(first.el.parentNode, null);
    assert.equal(manager.windows.has(second), true);
    assert.equal(manager.minimizedDock, dock);
    assert.equal(dock.children.length, 1);

    second.minimizedEl.children[1].dispatch('click');
    assert.equal(manager.windows.size, 0);
    assert.equal(manager.minimizedDock, null);
});

// The bottom row is laid out by flex in a real browser. These tests stand in
// for that layout: every docked box (and the drop gap, which borrows a box's
// width) takes its place in reading order from the dock's left inset, so the
// rects the drag reads answer the same way the browser's would.
function layoutMinimizedRow(manager, { top = 672, height = 36, inset = 12, gap = 8 } = {}) {
    const rectFor = (node) => {
        let left = inset;
        for (const child of manager.minimizedDock?.children || []) {
            if (child.classList.contains('grid-window-minimized--free')) continue;
            const width = Number.parseFloat(child.style.width) || 220;
            if (child === node) {
                return { left, right: left + width, width, top, bottom: top + height, height };
            }
            left += width + gap;
        }
        return null;
    };
    manager.minimizedDock.getBoundingClientRect = () => ({
        left: inset, right: 1280 - inset, width: 1280 - inset * 2, top, bottom: top + height, height
    });
    for (const child of manager.minimizedDock.children) {
        child.getBoundingClientRect = () => rectFor(child);
    }
    return rectFor;
}

function captureWindowListeners() {
    const listeners = new Map();
    window.addEventListener = (type, listener) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(listener);
    };
    window.removeEventListener = (type, listener) => listeners.get(type)?.delete(listener);
    return {
        count: (type) => listeners.get(type)?.size || 0,
        dispatch: (type, event) => {
            for (const listener of [...(listeners.get(type) || [])]) listener(event);
        }
    };
}

function mouseAt(clientX, clientY, overrides = {}) {
    return {
        button: 0,
        clientX,
        clientY,
        preventDefault() {},
        stopPropagation() {},
        ...overrides
    };
}

const minimizedTitles = (manager) => manager.minimizedDock.children
    .filter((child) => child.classList.contains('grid-window-minimized'))
    .map((child) => child.children[0].textContent);

test('dragging a minimized box within the bottom row reorders it', (t) => {
    const { document, manager } = createHarness(t);
    const windows = ['First', 'Second', 'Third'].map((title) => manager.create({ title }));
    for (const win of windows) win.minimize();
    layoutMinimizedRow(manager);
    const events = captureWindowListeners();

    const third = windows[2];
    // Grabbed 10px into the third box, which starts at 12 + 2 * (220 + 8).
    third.minimizedEl.dispatch('mousedown', mouseAt(478, 690, {
        target: third.minimizedEl.children[0]
    }));
    events.dispatch('mousemove', mouseAt(480, 690));
    assert.equal(third.minimizedEl.classList.contains('grid-window-minimized--dragging'), false,
        'a press that has not outrun a click must not become a drag');

    events.dispatch('mousemove', mouseAt(100, 688));
    assert.equal(third.minimizedEl.classList.contains('grid-window-minimized--dragging'), true);
    assert.equal(third.minimizedEl.style.left, '90px', 'the box keeps the point that was grabbed');
    assert.equal(
        document.body.children.filter((c) => c.className === 'grid-window-drag-shield').length,
        1,
        'a top-level shield owns the rest of the gesture, so no browser guest can take it'
    );
    const slot = manager.minimizedDock.children
        .find((child) => child.className === 'grid-window-minimized-slot');
    assert.ok(slot, 'a gap shows where the box would land');
    assert.equal(manager.minimizedDock.children.indexOf(slot), 0);
    assert.equal(slot.style.width, '220px');

    events.dispatch('mouseup', mouseAt(100, 688));

    assert.deepEqual(minimizedTitles(manager), ['Third', 'First', 'Second']);
    assert.equal(manager.minimizedDock.children.length, 3, 'the drop gap is cleaned up');
    assert.equal(
        document.body.children.some((c) => c.className === 'grid-window-drag-shield'),
        false,
        'and the shield goes with the gesture'
    );
    assert.equal(third.minimizedEl.classList.contains('grid-window-minimized--free'), false);
    assert.equal(third.minimizedEl.style.left, '', 'a re-docked box is positioned by the row again');
    assert.equal(third.minimized, true, 'a reorder must not restore the window');
    assert.equal(events.count('mousemove'), 0);
    assert.equal(events.count('mouseup'), 0);

    // The browser reports a click after the release, because press and release
    // both landed on the box. That click is the drag's, not the user's.
    third.minimizedEl.children[0].dispatch('click');
    assert.equal(third.minimized, true);
    third.minimizedEl.children[0].dispatch('click');
    assert.equal(third.minimized, false, 'the next click still restores');
});

test('a wrapped minimized row drops at the end of the line under the pointer', (t) => {
    const { manager } = createHarness(t);
    const windows = ['First', 'Second', 'Third', 'Fourth', 'Dragged']
        .map((title) => manager.create({ title }));
    for (const win of windows) win.minimize();
    const rects = [
        { left: 12, top: 620 },
        { left: 240, top: 620 },
        { left: 12, top: 664 },
        { left: 240, top: 664 },
        { left: 12, top: 708 }
    ];
    for (let index = 0; index < windows.length; index++) {
        const rect = rects[index];
        windows[index].minimizedEl.getBoundingClientRect = () => ({
            ...rect,
            right: rect.left + 220,
            bottom: rect.top + 36,
            width: 220,
            height: 36
        });
    }

    assert.equal(
        manager._minimizedInsertionAnchor(windows.at(-1), 1000, 638),
        windows[2].minimizedEl,
        'the first item on the next flex line anchors an end-of-line drop'
    );
});

test('the minimized drag shield stops its mousemove before it reaches window', (t) => {
    const { document, manager } = createHarness(t);
    const win = manager.create({ title: 'Shielded' });
    win.minimize();
    layoutMinimizedRow(manager);
    const events = captureWindowListeners();

    win.minimizedEl.dispatch('mousedown', mouseAt(100, 690, {
        target: win.minimizedEl.children[0]
    }));
    events.dispatch('mousemove', mouseAt(400, 300));
    const shield = document.body.children
        .find((child) => child.className === 'grid-window-drag-shield');
    let stops = 0;
    shield.dispatch('mousemove', mouseAt(420, 280, {
        stopPropagation() { stops++; }
    }));

    assert.equal(stops, 1);
    events.dispatch('mouseup', mouseAt(420, 280));
});

test('keyboard activation is never consumed by stale drag-click suppression', (t) => {
    const { manager } = createHarness(t);
    const win = manager.create({ title: 'Keyboard' });
    win.minimize();
    layoutMinimizedRow(manager);
    const events = captureWindowListeners();

    win.minimizedEl.dispatch('mousedown', mouseAt(100, 690, {
        target: win.minimizedEl.children[0]
    }));
    events.dispatch('mousemove', mouseAt(400, 300));
    events.dispatch('mouseup', mouseAt(400, 300));
    assert.equal(win.minimizedDragMoved, true);

    win.minimizedEl.children[0].dispatch('click', { detail: 0 });
    assert.equal(win.minimized, false);
});

test('a minimized box dragged off the bottom bar stays where it was dropped', (t) => {
    const { manager } = createHarness(t);
    const win = manager.create({ title: 'Parked' });
    win.minimize();
    layoutMinimizedRow(manager);
    const events = captureWindowListeners();

    win.minimizedEl.dispatch('mousedown', mouseAt(100, 690, {
        target: win.minimizedEl.children[0]
    }));
    events.dispatch('mousemove', mouseAt(400, 300));
    assert.equal(
        manager.minimizedDock.children.some((c) => c.className === 'grid-window-minimized-slot'),
        false,
        'no drop gap is held open while the box is away from the row'
    );
    events.dispatch('mouseup', mouseAt(400, 300));

    assert.equal(win.minimizedEl.classList.contains('grid-window-minimized--free'), true);
    assert.equal(win.minimizedEl.classList.contains('grid-window-minimized--dragging'), false);
    assert.deepEqual(win.minimizedFreePosition, { x: 312, y: 282 });
    assert.equal(win.minimizedEl.style.left, '312px');
    assert.equal(win.minimizedEl.style.top, '282px');
    assert.equal(win.minimized, true);

    // Restoring and minimizing again returns the box to where it was parked
    // rather than silently rejoining the row.
    win.restore();
    win.minimize();
    assert.equal(win.minimizedEl.classList.contains('grid-window-minimized--free'), true);
    assert.equal(win.minimizedEl.style.left, '312px');
    assert.equal(win.minimizedEl.style.top, '282px');

    // A viewport that shrinks past the box clamps it back into view, exactly
    // as it does for an ordinary desktop window.
    window.innerHeight = 200;
    manager._onResize();
    assert.equal(win.minimizedEl.style.top, '152px');
    window.innerHeight = 720;

    win.close();
    assert.equal(manager.minimizedDock, null, 'a parked box is still the dock’s last child');
});

test('a parked minimized box dragged back onto the bottom bar rejoins the row', (t) => {
    const { manager } = createHarness(t);
    const first = manager.create({ title: 'First' });
    const parked = manager.create({ title: 'Parked' });
    first.minimize();
    parked.minimize();
    layoutMinimizedRow(manager);
    const events = captureWindowListeners();

    parked.minimizedEl.dispatch('mousedown', mouseAt(250, 690, {
        target: parked.minimizedEl.children[0]
    }));
    events.dispatch('mousemove', mouseAt(600, 200));
    events.dispatch('mouseup', mouseAt(600, 200));
    assert.equal(parked.minimizedFreePosition?.x, 590);

    parked.minimizedEl.dispatch('mousedown', mouseAt(600, 210, {
        target: parked.minimizedEl.children[0]
    }));
    // Released over the row, ahead of the box that stayed docked.
    events.dispatch('mousemove', mouseAt(60, 700));
    events.dispatch('mouseup', mouseAt(60, 700));

    assert.equal(parked.minimizedFreePosition, null);
    assert.equal(parked.minimizedEl.classList.contains('grid-window-minimized--free'), false);
    assert.equal(parked.minimizedEl.style.left, '');
    assert.equal(parked.minimizedEl.style.width, '');
    assert.deepEqual(minimizedTitles(manager), ['Parked', 'First']);
    assert.equal(manager.minimizedDock.children.length, 2);
});

test('a minimized box press that belongs to its close button never becomes a drag', (t) => {
    const { manager } = createHarness(t);
    const win = manager.create({ title: 'Closable' });
    win.minimize();
    layoutMinimizedRow(manager);
    const events = captureWindowListeners();
    const [restoreBtn, closeBtn] = win.minimizedEl.children;

    win.minimizedEl.dispatch('mousedown', mouseAt(220, 690, { target: closeBtn.children[0] }));
    assert.equal(events.count('mousemove'), 0, 'the close control owns its own press');

    // A drag released off the box never produces the click it armed. The next
    // press has to disarm it, or that stale suppression eats a real close.
    win.minimizedEl.dispatch('mousedown', mouseAt(100, 690, { target: restoreBtn }));
    events.dispatch('mousemove', mouseAt(400, 300));
    events.dispatch('mouseup', mouseAt(400, 300));
    assert.equal(win.minimizedDragMoved, true);
    win.minimizedEl.dispatch('mousedown', mouseAt(500, 300, { target: closeBtn.children[0] }));
    closeBtn.dispatch('click');
    assert.equal(manager.windows.has(win), false, 'the close still closes its window');

    const reopened = manager.create({ title: 'Clickable' });
    reopened.minimize();
    layoutMinimizedRow(manager);
    const restoreAgain = reopened.minimizedEl.children[0];

    reopened.minimizedEl.dispatch('mousedown', mouseAt(100, 690, { target: restoreAgain }));
    assert.equal(events.count('mousemove'), 1);
    events.dispatch('mouseup', mouseAt(100, 690));
    assert.equal(events.count('mousemove'), 0);
    assert.equal(reopened.minimizedEl.classList.contains('grid-window-minimized--free'), false,
        'a press with no motion leaves the box in the row');

    restoreAgain.dispatch('click');
    assert.equal(reopened.minimized, false, 'and its click still restores the window');
});

test('a minimized-box drag abandoned outside the app ends where it was left', (t) => {
    const { document, manager } = createHarness(t);
    const win = manager.create({ title: 'Abandoned' });
    win.minimize();
    layoutMinimizedRow(manager);
    const events = captureWindowListeners();

    win.minimizedEl.dispatch('mousedown', mouseAt(100, 690, {
        target: win.minimizedEl.children[0]
    }));
    events.dispatch('mousemove', mouseAt(520, 260));
    events.dispatch('blur', {});

    assert.deepEqual(win.minimizedFreePosition, { x: 432, y: 242 });
    assert.equal(win.minimizedEl.classList.contains('grid-window-minimized--dragging'), false);
    assert.equal(
        document.body.children.some((c) => c.className === 'grid-window-drag-shield'),
        false,
        'an abandoned gesture must not leave a shield over the whole UI'
    );
    assert.equal(events.count('mousemove'), 0);
    assert.equal(manager.minimizedDrag, null);
});

test('closing a window mid-drag ends the gesture with it', (t) => {
    const { manager } = createHarness(t);
    const first = manager.create({ title: 'First' });
    const dragged = manager.create({ title: 'Dragged' });
    first.minimize();
    dragged.minimize();
    layoutMinimizedRow(manager);
    const events = captureWindowListeners();

    dragged.minimizedEl.dispatch('mousedown', mouseAt(250, 690, {
        target: dragged.minimizedEl.children[0]
    }));
    events.dispatch('mousemove', mouseAt(60, 700));
    assert.ok(manager.minimizedDock.children.some((c) => c.className === 'grid-window-minimized-slot'));

    dragged.close();

    assert.equal(manager.windows.has(dragged), false);
    assert.equal(manager.minimizedDrag, null);
    assert.equal(events.count('mousemove'), 0, 'no listener outlives the box it moved');
    assert.equal(events.count('mouseup'), 0);
    assert.deepEqual(minimizedTitles(manager), ['First']);
    assert.equal(manager.minimizedDock.children.length, 1, 'the drop gap goes with it');
});

test('activating an existing minimized window restores and raises it', (t) => {
    const { document, manager } = createHarness(t);
    const win = manager.create({ title: 'Existing' });
    win.minimize();
    const minimizedZ = Number(win.el.style.zIndex || 0);

    assert.equal(win.activate(), true);

    assert.equal(win.minimized, false);
    assert.equal(win.el.hidden, false);
    assert.equal(manager.minimizedDock, null);
    assert.ok(Number(win.el.style.zIndex) > minimizedZ);
    assert.equal(document.activeElement, win.minimizeBtn);

    const activeZ = Number(win.el.style.zIndex);
    assert.equal(win.activate(), true);
    assert.ok(Number(win.el.style.zIndex) > activeZ);

    win.close();
    assert.equal(win.activate(), false);
});

test('managed windows expose refresh, tab, and live title hooks', (t) => {
    const { manager } = createHarness(t);
    const calls = [];
    const win = manager.create({
        title: 'Properties — Radio',
        refresh: (handle) => calls.push(['refresh', handle === win]),
        setTab: (name, handle) => calls.push(['tab', name, handle === win])
    });

    win.refresh();
    win.setTab('Components');
    win.minimize();
    win.setTitle('Properties — Old Radio');
    assert.equal(win.title, 'Properties — Old Radio');
    assert.equal(win.titleEl.textContent, 'Properties — Old Radio');
    assert.equal(win.minimizedEl.children[0].textContent, 'Properties — Old Radio');
    assert.equal(win.minimizedEl.children[1].getAttribute('aria-label'),
        'Close Properties — Old Radio');
    assert.deepEqual(calls, [
        ['refresh', true],
        ['tab', 'Components', true]
    ]);

    win.close();
    assert.equal(win.refresh(), false);
    assert.equal(win.setTab('Info'), false);
    assert.equal(win.setTitle('Detached'), false);
    assert.deepEqual(calls, [
        ['refresh', true],
        ['tab', 'Components', true]
    ], 'closed handles cannot rebuild detached content');
});

test('managed windows expose an accessible desktop privacy toggle beside the 3D control', (t) => {
    const { manager } = createHarness(t);
    const win = manager.create({ title: 'Panel' });

    assert.equal(win.privatePlacement, false);
    assert.equal(win.privateBadge.style.display || '', '',
        'the badge renderer leaves [hidden] in control of its visibility');
    const toggleIndex = win.header.children.indexOf(win.toggle3dBtn);
    assert.equal(win.header.children[toggleIndex + 1], win.privacyBtn,
        'the privacy toggle is immediately beside the 3D cube');
    assert.equal(win.privacyBtn.tagName, 'BUTTON');
    assert.equal(win.privacyBtn.hidden, false);
    assert.equal(win.privacyBtn.disabled, false);
    assert.equal(win.privacyBtn.getAttribute('aria-pressed'), 'false');
    assert.equal(
        win.privacyBtn.getAttribute('aria-label'),
        'Visible in world — click to make private'
    );
    assert.equal(
        win.toggle3dBtn.getAttribute('aria-label'),
        'Place in world (visible to others)'
    );

    win.privacyBtn.dispatch('click');

    assert.equal(win.privatePlacement, true);
    assert.equal(win.privacyBtn.getAttribute('aria-pressed'), 'true');
    assert.equal(
        win.privacyBtn.getAttribute('aria-label'),
        'Private in world — click to make visible to others'
    );
    assert.equal(
        win.toggle3dBtn.getAttribute('aria-label'),
        'Place private window in world (contents visible only to you)'
    );

    let dragPrevented = 0;
    win.header.dispatch('mousedown', {
        target: win.privacyBtn,
        preventDefault: () => { dragPrevented++; }
    });
    assert.equal(dragPrevented, 0, 'the privacy button is excluded from title-bar drag');

    assert.equal(win.setPrivatePlacement(false), true);
    assert.equal(win.privatePlacement, false);
    assert.equal(win.privacyBtn.getAttribute('aria-pressed'), 'false');

    const privateByDefault = manager.create({
        title: 'Private panel',
        privatePlacement: true
    });
    assert.equal(privateByDefault.privatePlacement, true);
    assert.equal(privateByDefault.privacyBtn.getAttribute('aria-pressed'), 'true');
});

test('transient managed windows can disable world placement', async (t) => {
    const { manager } = createHarness(t);
    const win = manager.create({
        title: 'Review prompt',
        placeable: false,
        privatePlacement: true
    });

    assert.equal(win.placeable, false);
    assert.equal(win.privatePlacement, false,
        'non-placeable windows do not retain an inapplicable privacy state');
    assert.equal(win.toggle3dBtn.hidden, true);
    assert.equal(win.toggle3dBtn.disabled, true);
    assert.equal(win.privacyBtn.hidden, true);
    assert.equal(win.privacyBtn.disabled, true);
    assert.equal(win.setPrivatePlacement(true), false);

    await win.toggle3D();
    assert.equal(win.entityId, null);
});

test('private placement serializes a generic anchor and its owner can retract it', async (t) => {
    const { grid, manager } = createHarness(t);
    const win = manager.create({
        title: 'Private panel',
        kind: 'ext.private-panel',
        params: { recordId: 'record-1' }
    });
    win.privacyBtn.dispatch('click');
    win.el.getBoundingClientRect = () => ({ width: 420, height: 360 });

    const camera = new THREE.PerspectiveCamera();
    camera.position.set(0, 2, 5);
    camera.lookAt(0, 1, 0);
    camera.updateMatrixWorld(true);
    let spawnedData = null;
    let privateRecords = {};
    const removed = [];
    const anchor = {
        id: 'private-window-anchor',
        data: { owner: 'owner-key', private: true },
        mesh: { visible: true },
        position: new THREE.Vector3(),
        rotation: new THREE.Euler(),
        scale: new THREE.Vector3(1, 1, 1)
    };
    grid.modules.get = (id) => {
        if (id === 'core.scene') return { camera };
        if (id === 'core.entities') {
            return {
                api: {
                    spawn: async (_type, data) => {
                        spawnedData = data;
                        return anchor;
                    },
                    remove: (entityId) => { removed.push(entityId); return true; }
                }
            };
        }
        if (id === 'core.storage') {
            return {
                api: {
                    get: () => privateRecords,
                    set: (_key, value) => { privateRecords = value; return true; }
                }
            };
        }
        if (id === 'core.spaces') return { api: { getActiveEntityIds: () => null } };
        return null;
    };
    manager._ensureCss3d = () => {
        manager.cssScene ||= { add() {}, remove() {} };
    };

    await win.toggle3D();

    assert.equal(spawnedData.private, true);
    assert.equal(spawnedData.title, 'Private window');
    assert.notEqual(spawnedData.title, win.title);
    assert.equal(spawnedData.kind, PRIVATE_WINDOW_ANCHOR_KIND);
    assert.equal(Object.hasOwn(spawnedData, 'params'), false,
        'private reconstruction params never enter the shared entity snapshot');
    assert.deepEqual(privateRecords[anchor.id], {
        kind: 'ext.private-panel',
        params: { recordId: 'record-1' }
    });
    assert.equal(win.entityId, anchor.id);
    assert.equal(win.ownsEntity, true);
    assert.equal(win.privateBadge.hidden, false);
    assert.equal(
        win.privateBadge.getAttribute('aria-label'),
        'Private window — contents are visible only to you'
    );
    assert.equal(win.move3dBtn.hidden, false);
    assert.equal(win.move3dBtn.disabled, false);

    await win.toggle3D();
    assert.deepEqual(removed, [anchor.id]);
    assert.equal(privateRecords[anchor.id], undefined);
});

test('kindless windows can use transient private placement without a reconstruction record', async (t) => {
    const { grid, manager } = createHarness(t);
    const win = manager.create({ title: 'Transient panel' });
    win.setPrivatePlacement(true);
    win.el.getBoundingClientRect = () => ({ width: 300, height: 180 });

    const camera = new THREE.PerspectiveCamera();
    camera.position.set(0, 2, 5);
    camera.lookAt(0, 1, 0);
    camera.updateMatrixWorld(true);
    const removed = [];
    const anchor = {
        id: 'transient-private-anchor',
        data: { private: true },
        mesh: { visible: true },
        position: new THREE.Vector3(),
        rotation: new THREE.Euler(),
        scale: new THREE.Vector3(1, 1, 1)
    };
    grid.modules.get = (id) => {
        if (id === 'core.scene') return { camera };
        if (id === 'core.entities') {
            return {
                api: {
                    spawn: async () => anchor,
                    remove: (id) => { removed.push(id); return true; }
                }
            };
        }
        if (id === 'core.spaces') return { api: { getActiveEntityIds: () => null } };
        return null;
    };
    let reconstructionWrites = 0;
    manager._rememberPrivatePlacement = () => {
        reconstructionWrites++;
        return false;
    };
    manager._ensureCss3d = () => {
        manager.cssScene ||= { add() {}, remove() {} };
    };

    await win.toggle3D();

    assert.equal(reconstructionWrites, 0);
    assert.deepEqual(removed, []);
    assert.equal(win.entityId, anchor.id);
    assert.equal(win.privatePlacement, true);
    assert.equal(win.privacyBtn.hidden, true);
});

test('deleting a private anchor clears its local reconstruction record', (t) => {
    const { grid, manager } = createHarness(t);
    let privateRecords = {};
    grid.modules.get = (id) => id === 'core.storage'
        ? {
            api: {
                get: () => privateRecords,
                set: (_key, value) => { privateRecords = value; return true; }
            }
        }
        : null;

    const win = manager.create({
        title: 'Private panel',
        kind: 'private-panel',
        params: { recordId: 'record-1' },
        privatePlacement: true
    });
    win.entityId = 'private-anchor';
    win.ownsEntity = true;
    assert.equal(manager._rememberPrivatePlacement(win.entityId, win.kind, win.params), true);

    grid.modules.emit('entity:removed', { id: win.entityId, reason: 'user-delete' });

    assert.equal(win.entityId, null);
    assert.equal(manager.windows.has(win), true, 'the owner keeps a desktop window');
    assert.equal(privateRecords['private-anchor'], undefined);
    assert.equal(manager.privatePlacementRecords.has('private-anchor'), false);
});

test('window anchors distinguish implementation replacement from deletion', (t) => {
    const { grid, manager } = createHarness(t);
    const win = manager.create({ title: 'Placed panel', kind: 'test-panel' });
    win.entityId = 'window-anchor';
    win.ownsEntity = true;
    let adoptions = 0;
    manager._maybeAdopt = () => { adoptions++; };

    grid.modules.emit('entity:implementation-replaced', {
        id: win.entityId,
        entity: { id: win.entityId, type: 'core:window', data: {} }
    });
    assert.equal(win.entityId, 'window-anchor');
    assert.equal(adoptions, 1);

    grid.modules.emit('entity:implementation-replaced', {
        id: win.entityId,
        entity: {
            id: win.entityId,
            type: 'core:window',
            data: {},
            isUnavailableType: true
        }
    });
    assert.equal(win.entityId, null,
        'an unavailable window provider returns the owner surface to the desktop');
    assert.equal(manager.windows.has(win), true);
});

test('window content is told when it stops being on screen', (t) => {
    const { manager } = createHarness(t);
    const flips = [];
    const win = manager.create({
        title: 'Browser',
        onVisibilityChange: (visible) => flips.push(visible)
    });

    // Hiding a window only stops it being drawn — content holding a live
    // resource (a browser guest, a media element) keeps running otherwise.
    manager._minimize(win);
    assert.deepEqual(flips, [false]);
    manager._restoreMinimized(win, { focus: false });
    assert.deepEqual(flips, [false, true]);

    // Only genuine flips notify; repeated syncs at the same visibility do not.
    manager._restoreMinimized(win, { focus: false });
    assert.deepEqual(flips, [false, true]);

    // A placed window follows its layer and authored visibility.
    const entity = { id: 'anchor-vis', data: {}, position: { x: 0, y: 0, z: 0 } };
    win.cssObj = { visible: true };
    manager._syncPlacedWindowVisibility(win, entity, new Set());
    assert.deepEqual(flips, [false, true, false], 'hidden by an inactive layer');
    manager._syncPlacedWindowVisibility(win, entity, new Set(['anchor-vis']));
    assert.deepEqual(flips, [false, true, false, true]);

    entity.data.visible = false;
    manager._syncPlacedWindowVisibility(win, entity, new Set(['anchor-vis']));
    assert.deepEqual(flips, [false, true, false, true, false], 'hidden by authored visibility');
});

test('a private placement fails instead of becoming unrecoverable without storage', (t) => {
    const { grid, manager } = createHarness(t);

    // No storage backend: the kind/params would live only in this session's
    // memory, leaving a blank placeholder anchor after any reload. The caller
    // unwinds the anchor on false, so failing here is what keeps the world
    // free of orphaned private windows.
    grid.modules.get = () => null;
    assert.equal(manager._rememberPrivatePlacement('anchor-1', 'private-panel', { a: 1 }), false);
    assert.equal(manager.privatePlacementRecords.has('anchor-1'), false);

    // A backend that refuses the write is the same failure.
    grid.modules.get = (id) => id === 'core.storage'
        ? { api: { get: () => ({}), set: () => false } }
        : null;
    assert.equal(manager._rememberPrivatePlacement('anchor-2', 'private-panel', null), false);
    assert.equal(manager.privatePlacementRecords.has('anchor-2'), false);

    // The working path is unchanged.
    let records = {};
    grid.modules.get = (id) => id === 'core.storage'
        ? { api: { get: () => records, set: (_key, value) => { records = value; return true; } } }
        : null;
    assert.equal(manager._rememberPrivatePlacement('anchor-3', 'private-panel', { a: 1 }), true);
    assert.deepEqual(records['anchor-3'], { kind: 'private-panel', params: { a: 1 } });
});

test('private adoption is centrally limited to the authoritative entity owner', (t) => {
    const { document, grid, manager } = createHarness(t);
    let currentKey = 'visitor-key';
    let builderCalls = 0;
    let adoptedParams = null;
    const privateRecords = {
        'owner-copy': {
            kind: 'ext.private-panel',
            params: { recordId: 'record-1' }
        }
    };
    grid.modules.get = (id) => {
        if (id === 'core.users') {
            return { api: { getCurrentUser: () => ({ publicKey: currentKey }) } };
        }
        if (id === 'core.entities') return { api: { getAll: () => [] } };
        if (id === 'core.storage') {
            return { api: { get: () => privateRecords, set: () => true } };
        }
        if (id === 'core.spaces') return { api: { getActiveEntityIds: () => null } };
        return null;
    };
    manager._ensureCss3d = () => {
        manager.cssScene ||= { add() {}, remove() {} };
    };
    manager.registerKind('ext.private-panel', (params) => {
        builderCalls++;
        adoptedParams = params;
        return {
            title: 'Private panel',
            content: document.createElement('div')
        };
    });
    const privateEntity = (id) => ({
        id,
        type: 'core:window',
        data: {
            owner: 'owner-key',
            private: true,
            kind: PRIVATE_WINDOW_ANCHOR_KIND
        },
        mesh: { visible: true },
        position: new THREE.Vector3(),
        rotation: new THREE.Euler(),
        scale: new THREE.Vector3(1, 1, 1)
    });

    manager._maybeAdopt(privateEntity('visitor-copy'));
    assert.equal(builderCalls, 0, 'foreign private content builder is never called');
    assert.equal(manager.windows.size, 0);

    currentKey = 'owner-key';
    manager._maybeAdopt(privateEntity('owner-copy'));
    const [adopted] = manager.windows;
    assert.equal(builderCalls, 1);
    assert.deepEqual(adoptedParams, { recordId: 'record-1' });
    assert.equal(adopted.privatePlacement, true);
    assert.equal(adopted.ownsEntity, true);
    assert.equal(adopted.entityId, 'owner-copy');
});

test('private window entities are textureless blank planes', async () => {
    const entity = new WindowEntity('private-window', 'core:window', {
        title: 'Private panel',
        width: 420,
        height: 360,
        private: true
    }, { modules: { get: () => null } });

    await entity.onCreate();

    assert.equal(entity.mesh.material.map, null);
    assert.equal(entity.mesh.material.transparent, false);
    assert.equal(entity.mesh.material.color.getHex(), 0x14141e);
    assert.equal(entity.mesh.geometry.parameters.width, 420 * WINDOW_WORLD_SCALE);
    assert.equal(entity.mesh.geometry.parameters.height, 360 * WINDOW_WORLD_SCALE);
    entity.onDestroy();
});

test('a window placeholder can be resized after it is built', async (t) => {
    // A non-private placeholder draws its title into a canvas, which the fake
    // DOM the rest of this suite installs does not model.
    const previousDocument = globalThis.document;
    globalThis.document = {
        createElement: (tag) => {
            if (tag !== 'canvas') throw new Error(`unexpected element: ${tag}`);
            return {
                width: 0,
                height: 0,
                getContext: () => ({
                    fillRect() {}, strokeRect() {}, fillText() {},
                    set fillStyle(_v) {}, set strokeStyle(_v) {},
                    set lineWidth(_v) {}, set font(_v) {}, set textBaseline(_v) {}
                })
            };
        }
    };
    t.after(() => {
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    });

    // The owner resizes a placed window from its edges or native corner, so a
    // peer's placeholder has to follow. Size was previously consumed only in
    // onCreate, which made a resize invisible to everyone else forever.
    const entity = new WindowEntity('shared-window', 'core:window', {
        title: 'Notes', width: 260, height: 180
    }, { modules: { get: () => null } });
    await entity.onCreate();
    const mesh = entity.mesh;
    const firstGeometry = entity.mesh.geometry;
    const firstTexture = entity.mesh.material.map;
    assert.equal(firstGeometry.parameters.width, 260 * WINDOW_WORLD_SCALE);
    assert.notEqual(firstTexture, null);

    let geometryDisposed = false;
    let textureDisposed = false;
    firstGeometry.dispose = () => { geometryDisposed = true; };
    firstTexture.dispose = () => { textureDisposed = true; };

    entity.data.width = 640;
    entity.data.height = 400;
    assert.equal(entity.applyPanelSize(), true);

    // The mesh identity survives, because core.entities tagged it for raycasting
    // and parented it into the scene at spawn.
    assert.equal(entity.mesh, mesh);
    assert.equal(entity.mesh.geometry.parameters.width, 640 * WINDOW_WORLD_SCALE);
    assert.equal(entity.mesh.geometry.parameters.height, 400 * WINDOW_WORLD_SCALE);
    // The title canvas derives its own height from the aspect ratio, so a pure
    // geometry swap would leave a stretched title bar.
    assert.notEqual(entity.mesh.material.map, firstTexture);
    assert.equal(geometryDisposed, true);
    assert.equal(textureDisposed, true);

    // Idempotent: a redundant delta must not churn GPU resources.
    assert.equal(entity.applyPanelSize(), false);

    // A private placeholder stays textureless through a resize.
    const priv = new WindowEntity('private-window', 'core:window', {
        title: 'Private panel', width: 420, height: 360, private: true
    }, { modules: { get: () => null } });
    await priv.onCreate();
    priv.data.width = 200;
    assert.equal(priv.applyPanelSize(), true);
    assert.equal(priv.mesh.material.map, null);
    assert.equal(priv.mesh.geometry.parameters.width, 200 * WINDOW_WORLD_SCALE);
    priv.onDestroy();
    entity.onDestroy();
});

test('a placed window commits its settled size, and only when it owns the anchor', (t) => {
    const { grid, manager } = createHarness(t);
    const commits = [];
    const entity = {
        id: 'anchor-1',
        type: 'core:window',
        data: { width: 300, height: 200, owner: 'me' },
        mesh: { visible: true },
        position: new THREE.Vector3(),
        rotation: new THREE.Euler(),
        scale: new THREE.Vector3(1, 1, 1)
    };
    grid.modules.get = (id) => {
        if (id === 'core.entities') return { api: { get: (entityId) => (entityId === entity.id ? entity : null) } };
        if (id === 'core.spaces') {
            return {
                api: {
                    commitEntityTransform: (entityId, options) => commits.push({ entityId, options })
                }
            };
        }
        return null;
    };

    const win = manager.create({ title: 'Notes', width: 300, height: 200, resizable: true });
    win.entityId = entity.id;
    win.ownsEntity = true;
    win.el.offsetWidth = 640;
    win.el.offsetHeight = 480;

    assert.equal(manager._commitWindowSize(win), true);
    // The local write is what persistence serializes; the overrides are what
    // reach peers. commitEntityTransform never writes its overrides locally.
    assert.equal(entity.data.width, 640);
    assert.equal(entity.data.height, 480);
    assert.deepEqual(commits, [{
        entityId: 'anchor-1', options: { propertyOverrides: { width: 640, height: 480 } }
    }]);

    // Unchanged size is not a commit — every broadcast bumps a world revision.
    assert.equal(manager._commitWindowSize(win), false);
    assert.equal(commits.length, 1);

    // A hidden placed window measures 0x0 because CSS3DRenderer sets
    // display:none on it. Committing that would collapse every peer's plane.
    win.el.offsetWidth = 0;
    win.el.offsetHeight = 0;
    assert.equal(manager._commitWindowSize(win), false);
    assert.equal(commits.length, 1);

    // A foreign anchor is never rewritten by a client that merely shows it.
    win.el.offsetWidth = 900;
    win.el.offsetHeight = 700;
    win.ownsEntity = false;
    assert.equal(manager._commitWindowSize(win), false);
    assert.equal(commits.length, 1);
    assert.equal(entity.data.width, 640);

    // A desktop (unplaced) window has no anchor: it refreshes the fallbacks
    // that placedWindowPixelSize and _clampDesktopWindow read, and broadcasts
    // nothing.
    win.entityId = null;
    assert.equal(manager._commitWindowSize(win), false);
    assert.equal(win.desktopWidth, 900);
    assert.equal(win.desktopHeight, 700);
    assert.equal(commits.length, 1);
});

test('a resizable window maximizes to the viewport and restores its old rect', (t) => {
    const { manager } = createHarness(t);
    const win = manager.create({ title: 'Notes', width: 300, height: 200, resizable: true });
    win.el.style.left = '140px';
    win.el.style.top = '90px';
    win.el.getBoundingClientRect = () => ({ width: 300, height: 200, left: 140, top: 90 });

    assert.equal(win.isMaximized(), false);
    assert.equal(win.maximizeBtn.hidden, false);
    assert.equal(win.maximizeBtn.title, 'Maximize');

    assert.equal(win.toggleMaximize(), true);
    assert.equal(win.isMaximized(), true);
    assert.equal(win.maximizeBtn.title, 'Restore');
    assert.equal(win.maximizeBtn.getAttribute('aria-pressed'), 'true');
    assert.equal(win.el.style.resize, 'none', 'the native corner is disabled while maximized');
    // Inset by the same margin _clampDesktopWindow uses.
    assert.equal(win.el.style.left, '20px');
    assert.equal(win.el.style.top, '20px');
    assert.equal(win.el.style.width, `${window.innerWidth - 40}px`);
    assert.equal(win.el.style.height, `${window.innerHeight - 40}px`);

    // A viewport change keeps a maximized window filling it.
    const previousInnerWidth = window.innerWidth;
    window.innerWidth = previousInnerWidth + 200;
    manager._onResize();
    assert.equal(win.el.style.width, `${window.innerWidth - 40}px`);
    window.innerWidth = previousInnerWidth;

    assert.equal(win.toggleMaximize(), true);
    assert.equal(win.isMaximized(), false);
    assert.equal(win.el.style.left, '140px');
    assert.equal(win.el.style.top, '90px');
    assert.equal(win.el.style.width, '300px');
    assert.equal(win.el.style.height, '200px');
    assert.equal(win.maximizeBtn.title, 'Maximize');
    assert.equal(win.el.style.resize, 'both', 'the native corner returns after restore');
});

test('the edge-to-edge setting updates maximized windows live and survives startup', async (t) => {
    const { grid, manager } = createHarness(t, {
        userSettings: { [MAXIMIZE_WINDOWS_EDGE_TO_EDGE_SETTING]: true }
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(manager.maximizeWindowsEdgeToEdge, true);

    const win = manager.create({
        title: 'Notes',
        width: 300,
        height: 200,
        resizable: true
    });
    win.el.getBoundingClientRect = () => ({
        width: 300,
        height: 200,
        left: 140,
        top: 90
    });
    win.toggleMaximize();

    assert.equal(win.el.style.left, '0px');
    assert.equal(win.el.style.top, '0px');
    assert.equal(win.el.style.width, `${window.innerWidth}px`);
    assert.equal(win.el.style.height, `${window.innerHeight}px`);
    assert.equal(win.el.style.maxWidth, `${window.innerWidth}px`);
    assert.equal(win.el.style.maxHeight, `${window.innerHeight}px`);
    assert.equal(win.el.dataset.gridWindowEdgeToEdge, 'true');
    assert.match(
        document.getElementById('grid-window-styles').textContent,
        /\.grid-window\[data-grid-window-edge-to-edge="true"\]/
    );

    grid.modules.emit('settings:changed', {
        key: MAXIMIZE_WINDOWS_EDGE_TO_EDGE_SETTING,
        value: false
    });
    assert.equal(manager.maximizeWindowsEdgeToEdge, false);
    assert.equal(win.el.style.left, '20px');
    assert.equal(win.el.style.top, '20px');
    assert.equal(win.el.style.width, `${window.innerWidth - 40}px`);
    assert.equal(win.el.style.height, `${window.innerHeight - 40}px`);
    assert.equal(win.el.dataset.gridWindowEdgeToEdge, 'false');
});

test('a maximized edge-to-edge window ignores title-bar drags until double-click restore', (t) => {
    const { manager } = createHarness(t);
    const listeners = new Map();
    window.addEventListener = (type, listener) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(listener);
    };
    window.removeEventListener = (type, listener) => listeners.get(type)?.delete(listener);

    manager._setMaximizeWindowsEdgeToEdge(true);
    const win = manager.create({
        title: 'Notes',
        x: 140,
        y: 90,
        width: 300,
        height: 200,
        resizable: true
    });
    win.el.getBoundingClientRect = () => ({
        width: 300,
        height: 200,
        left: 140,
        top: 90
    });
    win.toggleMaximize();

    let prevented = 0;
    win.header.dispatch('mousedown', {
        clientX: 240,
        clientY: 12,
        target: win.titleEl,
        preventDefault: () => { prevented++; }
    });

    assert.equal(prevented, 0);
    assert.equal(listeners.get('mousemove')?.size || 0, 0,
        'a maximized title-bar press does not arm a drag');
    assert.equal(listeners.get('mouseup')?.size || 0, 0);
    assert.equal(win.isMaximized(), true);
    assert.equal(win.el.style.left, '0px');
    assert.equal(win.el.style.top, '0px');
    assert.equal(win.el.style.width, `${window.innerWidth}px`);
    assert.equal(win.el.style.height, `${window.innerHeight}px`);
    assert.equal(win.el.dataset.gridWindowEdgeToEdge, 'true');

    win.header.dispatch('dblclick', { target: win.titleEl });
    assert.equal(win.isMaximized(), false);
    assert.equal(win.el.style.left, '140px');
    assert.equal(win.el.style.top, '90px');
    assert.equal(win.el.style.width, '300px');
    assert.equal(win.el.style.height, '200px');
});

test('double-clicking the title bar toggles maximize on a desktop window', (t) => {
    const { manager } = createHarness(t);
    const win = manager.create({ title: 'Notes', width: 300, height: 200, resizable: true });
    win.el.style.left = '140px';
    win.el.style.top = '90px';
    win.el.getBoundingClientRect = () => ({ width: 300, height: 200, left: 140, top: 90 });

    win.header.dispatch('dblclick');
    assert.equal(win.isMaximized(), true);

    win.header.dispatch('dblclick');
    assert.equal(win.isMaximized(), false);
    assert.equal(win.el.style.left, '140px');
    assert.equal(win.el.style.top, '90px');
    assert.equal(win.el.style.width, '300px');
    assert.equal(win.el.style.height, '200px');

    // A fast double-press on a chrome control is two clicks on that control,
    // not a title-bar gesture.
    win.header.dispatch('dblclick', { target: win.minimizeBtn });
    assert.equal(win.isMaximized(), false);

    // Placed in the world, the title bar is the 3D drag handle; the gesture
    // must not fill the viewport behind the scene.
    manager._attachTo3D(win, {
        id: 'anchor-dblclick',
        data: {},
        position: new THREE.Vector3(),
        rotation: new THREE.Euler(),
        scale: new THREE.Vector3(1, 1, 1)
    });
    win.header.dispatch('dblclick');
    assert.equal(win.isMaximized(), false);
});

test('maximize is offered only where it means something', (t) => {
    const { manager } = createHarness(t);
    // A fixed-size window would show a control that visibly does nothing.
    const fixed = manager.create({ title: 'Fixed', width: 300, height: 200, resizable: false });
    assert.equal(fixed.maximizeBtn.hidden, true);
    assert.equal(fixed.toggleMaximize(), false);
    assert.equal(fixed.isMaximized(), false);

    // A placed window is sized by its edges/corner in the world, where "fill
    // the viewport" means nothing — hidden while placed, like minimize.
    const placed = manager.create({ title: 'Notes', width: 300, height: 200, resizable: true });
    placed.el.getBoundingClientRect = () => ({ width: 300, height: 200, left: 0, top: 0 });
    assert.equal(placed.toggleMaximize(), true);
    manager._attachTo3D(placed, {
        id: 'anchor-2',
        data: {},
        position: new THREE.Vector3(),
        rotation: new THREE.Euler(),
        scale: new THREE.Vector3(1, 1, 1)
    });
    assert.equal(placed.isMaximized(), false);
    assert.equal(placed.el.dataset.gridWindowMaximized, 'false');
    assert.equal(placed.el.style.resize, 'both');
    assert.equal(placed.maximizeBtn.hidden, true);
    assert.equal(placed.toggleMaximize(), false);
    manager._restoreTo2D(placed);
    assert.equal(placed.isMaximized(), false);
    assert.equal(placed.maximizeBtn.hidden, false);
});

test('placing a maximized window un-maximizes it first', async (t) => {
    // The trap this closes: _restoreTo2D restores prev2D's left/top only, so a
    // maximized window that was placed and then retracted kept its viewport-sized
    // element while the chrome reported it as unmaximized — the saved rect was
    // unreachable and the next Maximize click would capture the maximized size as
    // the "previous" one. Un-maximizing before placement means no maximized state
    // can survive a placement at all.
    const { grid, manager } = createHarness(t);
    const spawned = [];
    const entity = {
        id: 'anchor-3',
        data: {},
        position: new THREE.Vector3(),
        rotation: new THREE.Euler(),
        scale: new THREE.Vector3(1, 1, 1)
    };
    const camera = new THREE.PerspectiveCamera(75, 16 / 9);
    camera.position.set(0, 1.6, 0);
    camera.lookAt(0, 1.6, -3);
    camera.updateMatrixWorld(true);
    grid.modules.get = (id) => {
        if (id === 'core.scene') return { camera };
        if (id === 'core.entities') {
            return {
                api: {
                    async spawn(type, data) { spawned.push({ type, data }); return entity; },
                    get: () => entity,
                    remove() {}
                }
            };
        }
        return null;
    };

    const win = manager.create({ title: 'Notes', width: 340, height: 260, resizable: true });
    win.el.style.left = '150px';
    win.el.style.top = '100px';
    win.el.getBoundingClientRect = () => ({
        width: Number.parseInt(win.el.style.width || '340', 10),
        height: Number.parseInt(win.el.style.height || '260', 10),
        left: Number.parseInt(win.el.style.left || '150', 10),
        top: Number.parseInt(win.el.style.top || '100', 10)
    });

    assert.equal(win.toggleMaximize(), true);
    assert.equal(win.isMaximized(), true);
    assert.equal(win.el.style.width, `${window.innerWidth - 40}px`);

    await win.toggle3D();

    // Restored before the placement rect was measured, so the anchor records the
    // window's own size rather than the whole viewport — placing a screen-filling
    // window would otherwise have produced an enormous panel in the world.
    assert.equal(win.isMaximized(), false);
    assert.equal(win.el.style.width, '340px');
    assert.equal(win.el.style.height, '260px');
    assert.equal(win.maximizeBtn.title, 'Maximize');
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].data.width, 340);
    assert.equal(spawned[0].data.height, 260);
});

test('a pending size commit never outlives its window or its placement', (t) => {
    const { grid, manager } = createHarness(t);
    let commitCalls = 0;
    grid.modules.get = () => null;
    const win = manager.create({ title: 'Notes', width: 300, height: 200, resizable: true });
    manager._commitWindowSize = () => { commitCalls++; return false; };

    manager._onWindowElementResize(win);
    assert.notEqual(win.resizeTimer, null);
    // Placing and retracting each cancel a pending measurement, because the two
    // forms mean different things: desktop fallbacks versus a replicated anchor.
    manager._cancelWindowSizeCommit(win);
    assert.equal(win.resizeTimer, null);

    manager._onWindowElementResize(win);
    assert.notEqual(win.resizeTimer, null);
    win.close();
    assert.equal(win.resizeTimer, null);
    assert.equal(win.resizeObserver, null);

    // A discarded window must not schedule more work either.
    manager._onWindowElementResize(win);
    assert.equal(win.resizeTimer, null);
    assert.equal(commitCalls, 0);
});

test('layer unload and replacement discard placed windows instead of duplicating them', (t) => {
    const { grid, manager } = createHarness(t);

    for (const reason of ['layer-unload', 'remote-layer-sync', 'remote-layer-sync-rollback']) {
        const win = manager.create({
            title: 'Properties — Radio',
            kind: 'entity-properties',
            params: { entityId: 'radio' }
        });
        win.entityId = `anchor-${reason}`;
        win.ownsEntity = true;

        grid.modules.emit('entity:removed', { id: win.entityId, reason });

        assert.equal(manager.windows.has(win), false, reason);
        assert.equal(win.el.parentNode, null, reason);
    }
});

test('existing-window entry points restore minimized desktop windows', (t) => {
    const { manager } = createHarness(t);
    const grid = {
        modules: {
            get(id) {
                if (id === 'core.ui') return { windowManager: manager };
                return null;
            }
        }
    };
    const network = new NetworkPanel({ grid });
    network.renderDiagnostics = () => {};
    const inventory = new InventoryWindow(grid, {});
    const consoleManager = new ConsoleManager(grid);
    consoleManager._focusInput = () => {};
    const world = new WorldInteractions(grid, manager);

    const entryPoints = [
        ['space-map', {}, () => new SpaceMap(grid, manager).toggle()],
        ['objects-menu', {}, () => new ObjectsMenu(grid, manager).toggle()],
        ['help', {}, () => new HelpMenu(grid, manager).toggle()],
        ['network', {}, () => network.toggle()],
        ['network-diagnostics', {}, () => network.toggleDiagnostics()],
        ['inventory', {}, () => inventory.toggle()],
        ['developer-console', {}, () => consoleManager.toggle()],
        ['file-viewer', { entityId: 'file-1' }, () => world._openFileViewer('file-1')]
    ];

    for (const [kind, params, invoke] of entryPoints) {
        const win = manager.create({ title: kind, kind, params });
        win.minimize();

        invoke();

        assert.equal(win.minimized, false, `${kind} should be restored`);
        assert.equal(win.el.hidden, false, `${kind} should be visible`);
        assert.equal(manager.windows.has(win), true, `${kind} should remain open`);
        win.close();
    }
});

test('legacy inventory template tabs restore as the user-facing Prefabs tab', (t) => {
    const previousDocument = globalThis.document;
    const document = new FakeDocument();
    globalThis.document = document;
    t.after(() => {
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    });

    const manager = {
        prefs: { sortBy: 'name', sortDir: 'asc', view: 'grid' },
        nearestValidPath: (path) => path,
        searchItems: () => [],
        resolveFolder: () => ({ children: [] }),
        listPath: () => [],
        setPref() {}
    };
    const prefabManager = {
        templates: [],
        get prefabs() { return this.templates; },
        list: () => []
    };
    const grid = { modules: { get: () => null } };
    const inventory = new InventoryWindow(grid, manager, prefabManager);
    inventory._renderLocalFiles = () => {};
    inventory._renderInto = () => {};

    const root = inventory._buildContent('templates');
    const tabs = Object.values(root._invTabs);
    assert.deepEqual(tabs.map((tab) => tab.textContent), [
        'Inventory',
        'Local Files',
        'Prefabs'
    ]);
    assert.equal(root._invState.activeTab, 'templates');
    assert.equal(root._templatePane.hidden, false);
    assert.equal(root._invTabs.templates.getAttribute('aria-selected'), 'true');

    const canonicalRoot = inventory._buildContent('prefabs');
    assert.equal(canonicalRoot._invState.activeTab, 'templates');
    assert.equal(canonicalRoot._templatePane.hidden, false);
    assert.equal(canonicalRoot._invTabs.templates.getAttribute('aria-selected'), 'true');
});

test('Inventory files and Prefabs expose their stored Properties window from right click', (t) => {
    const { grid } = createHarness(t);
    const menus = [];
    const opened = [];
    grid.modules.get = (id) => id === 'core.ui' ? {
        api: {
            showContextMenu(x, y, items) {
                menus.push({ x, y, items });
            }
        }
    } : null;

    const file = {
        cid: 'file-1',
        name: 'poster.png',
        mimeType: 'image/png',
        isDirectory: false
    };
    const inventory = new InventoryWindow(grid, {
        placeRecords() {},
        isVisiting: () => false,
        openItem() {},
        saveToDisk() {}
    });
    inventory.openStoredProperties = (options) => opened.push(options);
    const root = {
        _invState: {
            selection: new Set([file.cid]),
            records: new Map([[file.cid, { meta: file, path: [] }]]),
            query: ''
        }
    };
    inventory._showItemMenu({ clientX: 10, clientY: 20 }, file, root, []);
    const fileProperties = menus[0].items.find((item) => item.label === 'Properties');
    assert.ok(fileProperties);
    fileProperties.action();
    assert.deepEqual(opened[0], {
        source: 'inventory',
        cid: file.cid,
        path: [],
        x: 10,
        y: 20
    });

    const prefab = { id: 'prefab-1', name: 'Poster Prefab', type: 'core:cube' };
    const pane = new PrefabPane(grid, {}, {
        openProperties: (template, x, y) => opened.push({ template, x, y })
    });
    const card = pane._card(prefab);
    card.dispatch('contextmenu', { clientX: 30, clientY: 40 });
    const prefabProperties = menus[1].items.find((item) => item.label === 'Properties');
    assert.ok(prefabProperties);
    prefabProperties.action();
    assert.equal(opened[1].template, prefab);
    assert.equal(opened[1].x, 30);
    assert.equal(opened[1].y, 40);
});

test('stored file and Prefab Properties windows share Info and Data tabs with source metadata', (t) => {
    const { grid } = createHarness(t);
    grid.modules.get = (id) => id === 'core.users' ? {
        api: {
            getCurrentUser: () => ({
                publicKey: 'owner-public-key',
                name: 'Alex'
            })
        }
    } : null;

    const textTree = (node) => [
        node?.textContent || '',
        ...(node?.children || []).map(textTree)
    ].join(' ');
    const tabNames = (options) => options.content.children[1].children
        .map((button) => button.textContent);

    const fileInspector = new StoredItemProperties(grid, {
        source: 'inventory',
        key: '[]:file-1',
        libraryOwner: 'owner-public-key',
        getLocation: () => 'Inventory › Shared files',
        getDescriptor: () => ({
            id: 'file-1',
            name: 'poster.png',
            type: 'core:file',
            data: {
                name: 'poster.png',
                size: 2048,
                mimeType: 'image/png',
                hash: 'a'.repeat(64),
                owner: 'owner-public-key',
                storageKind: 'copy',
                addedAt: 1000
            },
            transform: {
                rotation: { x: 0, y: 0, z: 0 },
                scale: { x: 1, y: 1, z: 1 }
            }
        }),
        setSpawnDefaults: async () => true,
        rename: async () => true
    });
    const fileOptions = fileInspector.buildOptions({ tab: 'Info' });
    assert.deepEqual(tabNames(fileOptions), [
        'Properties', 'Access', 'Components', 'Info', 'Data'
    ]);
    const fileInfoText = textTree(fileOptions.content.children[2]);
    assert.match(fileInfoText, /Inventory › Shared files/);
    assert.match(fileInfoText, /You \(Alex\)/);
    assert.match(fileInfoText, /Owner is stored attribution\/provider metadata/);

    const prefabInspector = new StoredItemProperties(grid, {
        source: 'prefab',
        key: 'prefab-1',
        libraryOwner: 'owner-public-key',
        getLocation: () => 'Prefabs',
        getDescriptor: () => ({
            id: 'prefab-1',
            name: 'Desk setup',
            type: 'core:cube',
            data: { name: 'Desk setup' },
            transform: {
                rotation: { x: 0, y: 0, z: 0 },
                scale: { x: 1, y: 1, z: 1 }
            },
            metadata: {
                authorPublicKey: 'owner-public-key',
                objectCount: 3,
                dependencyCount: 1,
                revision: 4,
                createdAt: 1000,
                updatedAt: 2000
            }
        }),
        getStoredData: () => ({ version: 2, id: 'prefab-1', nodes: [] }),
        setSpawnDefaults: async () => true,
        rename: async () => true
    });
    const prefabOptions = prefabInspector.buildOptions({ tab: 'Info' });
    assert.deepEqual(tabNames(prefabOptions), [
        'Properties', 'Access', 'Components', 'Info', 'Data'
    ]);
    const prefabInfoText = textTree(prefabOptions.content.children[2]);
    assert.match(prefabInfoText, /Prefab · Cube object root/);
    assert.match(prefabInfoText, /3 objects/);
    assert.match(prefabInfoText, /r4/);
    assert.match(prefabInfoText, /Prefabs/);
});

test('a stored folder Properties window sets a custom colour and clears it again', async (t) => {
    const { grid } = createHarness(t);
    grid.modules.get = () => null;

    const textTree = (node) => [
        node?.textContent || '',
        ...(node?.children || []).map(textTree)
    ].join(' ');
    const folder = {
        name: 'Reference',
        origin: 'grid',
        isDirectory: true,
        addedAt: 1000,
        children: [
            { cid: 'a', name: 'one.txt', size: 1024 },
            { cid: 'b', name: 'Nested', isDirectory: true, children: [
                { cid: 'c', name: 'two.txt', size: 2048 }
            ] }
        ]
    };
    const writes = [];
    const inspector = new StoredItemProperties(grid, {
        source: 'inventory',
        key: '[]:folder-1',
        getLocation: () => 'Inventory',
        getDescriptor: () => ({
            id: 'folder-1',
            name: folder.name,
            type: 'core:directory',
            data: JSON.parse(JSON.stringify(folder)),
            transform: {
                rotation: { x: 0, y: 0, z: 0 },
                scale: { x: 1, y: 1, z: 1 }
            }
        }),
        setSpawnDefaults: async () => true,
        setFolderColor: async (color) => {
            writes.push(color);
            if (color === null) delete folder.color;
            else folder.color = color;
            return true;
        },
        rename: async () => true
    });

    const options = inspector.buildOptions({ tab: 'Properties' });
    assert.deepEqual(
        options.content.children[1].children.map((button) => button.textContent),
        ['Properties', 'Access', 'Components', 'Info'],
        'a folder has no file Data tab'
    );
    assert.equal(options.title, 'Properties — Reference');

    const section = () => options.content.querySelector('.stored-item-folder-color');
    assert.ok(section(), 'folders get a colour control');
    const picker = () => options.content.querySelector('.stored-item-folder-color-picker');
    const reset = () => options.content.querySelector('.stored-item-folder-color-reset');
    assert.equal(picker().value, '#6366f1', 'a Grid-made folder starts on indigo');
    assert.equal(reset().disabled, true, 'nothing to reset until a colour is picked');

    // The stub selector engine only understands class names.
    const swatches = () => {
        const found = [];
        const visit = (node) => {
            for (const child of node.children) {
                if (child.classList.contains('stored-item-folder-swatch')) found.push(child);
                visit(child);
            }
        };
        visit(section());
        return found;
    };
    const swatch = swatches().find((candidate) => candidate.dataset.color === '#22c55e');
    assert.ok(swatch, 'the presets include a green');
    swatch.dispatch('click');
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(writes, ['#22c55e']);

    options.refresh();
    assert.equal(picker().value, '#22c55e');
    assert.equal(reset().disabled, false);

    picker().value = '#ff00aa';
    picker().dispatch('change');
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(writes, ['#22c55e', '#ff00aa']);

    options.refresh();
    options.setTab('Info');
    const infoText = textTree(options.content.children[2]);
    assert.match(infoText, /Folder \(created in Grid\)/);
    assert.match(infoText, /2 items · 3 in all/);
    assert.match(infoText, /3 KB \(3,072 bytes\)/);
    assert.match(infoText, /Color #ff00aa/);

    options.setTab('Properties');
    reset().dispatch('click');
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(writes, ['#22c55e', '#ff00aa', null]);
    options.refresh();
    assert.equal(picker().value, '#6366f1');
    assert.equal(reset().disabled, true);
});

test('only folders get the folder colour control', (t) => {
    const { grid } = createHarness(t);
    grid.modules.get = () => null;
    const descriptor = (type) => ({
        id: 'item-1',
        name: type === 'core:file' ? 'poster.png' : 'Reference',
        type,
        data: { name: 'poster.png', origin: 'grid', children: [] },
        transform: { rotation: { x: 0, y: 0, z: 0 }, scale: { x: 1, y: 1, z: 1 } }
    });
    const inspector = (options) => new StoredItemProperties(grid, {
        source: 'inventory',
        key: '[]:item-1',
        getDescriptor: () => descriptor('core:file'),
        setSpawnDefaults: async () => true,
        ...options
    });

    assert.equal(
        inspector({ setFolderColor: async () => true })
            ._buildFolderColorSection(descriptor('core:file')),
        null,
        'a stored file has no folder colour'
    );
    assert.equal(
        inspector({})._buildFolderColorSection(descriptor('core:directory')),
        null,
        'a caller that cannot write the colour does not offer the control'
    );
    assert.ok(
        inspector({ setFolderColor: async () => true })
            ._buildFolderColorSection(descriptor('core:directory'))
    );
});

test('stored file Data defers availability to live storage status', async (t) => {
    const { grid } = createHarness(t);
    const hash = 'b'.repeat(64);
    let transferManifest = null;
    let requestedStatusHash = null;
    grid.ctx = { setTimeout: () => 0 };
    grid.modules.get = (id) => id === 'core.files' ? {
        api: {
            getTransferSnapshot(_entityId, manifest) {
                transferManifest = manifest;
                return null;
            },
            getLocalStorageStatus(requestedHash) {
                requestedStatusHash = requestedHash;
                return {
                    storageKind: 'reference',
                    referenced: true,
                    available: false,
                    broken: true
                };
            }
        }
    } : null;

    const inspector = new StoredItemProperties(grid, {
        source: 'inventory',
        key: '[]:file-1',
        getDescriptor: () => ({
            id: 'file-1',
            name: 'missing.png',
            type: 'core:file',
            data: {
                name: 'missing.png',
                size: 2048,
                mimeType: 'image/png',
                hash,
                storageKind: 'reference'
            },
            transform: {
                rotation: { x: 0, y: 0, z: 0 },
                scale: { x: 1, y: 1, z: 1 }
            }
        }),
        setSpawnDefaults: async () => true
    });
    const options = inspector.buildOptions({ tab: 'Data' });
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(requestedStatusHash, hash);
    assert.equal(transferManifest?.state, 'remote',
        'stored metadata must not pre-label a missing reference as locally available');
    options.content.querySelector('.file-data-view')?._disposeFileDataView?.();
});

test('inventory local-file tags distinguish references from managed copies', () => {
    assert.deepEqual(localStorageTag({
        storageKind: 'reference',
        referenced: true,
        available: true
    }), {
        label: 'Referenced',
        className: 'ginv-tag-reference'
    });
    assert.deepEqual(localStorageTag({
        storageKind: 'missing',
        referenced: true,
        available: false,
        broken: true
    }), {
        label: 'Reference missing',
        className: 'ginv-tag-broken'
    });
    assert.equal(localStorageTag({
        storageKind: 'copy',
        referenced: true,
        available: true
    }), null);
    assert.deepEqual(localStorageTags({
        storageKind: 'reference',
        referenced: true,
        available: true,
        inCurrentSpace: true,
        currentSpaceCount: 2
    }), [
        {
            label: 'Referenced',
            className: 'ginv-tag-reference'
        },
        {
            label: 'In Space',
            className: 'ginv-tag-space',
            title: '2 objects in the current space'
        }
    ]);
    assert.deepEqual(localStorageTags({
        storageKind: 'copy',
        referenced: false,
        inCurrentSpace: true,
        currentSpaceCount: 1
    }), [{
        label: 'In Space',
        className: 'ginv-tag-space',
        title: 'Loaded in the current space'
    }]);
});

test('inventory local files drag into the world with copy-only semantics', async (t) => {
    const previousDocument = globalThis.document;
    const document = new FakeDocument();
    globalThis.document = document;
    t.after(() => {
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    });

    const notifications = [];
    const placements = [];
    const grid = {
        modules: {
            get(id) {
                if (id === 'core.ui') {
                    return { api: { showNotification: (message) => notifications.push(message) } };
                }
                return null;
            }
        }
    };
    const manager = {
        dropPosition(x, y) {
            return { x: x / 10, y: 1, z: y / 10 };
        },
        async placeLocalFilesInWorld(files, position) {
            placements.push({ files, position });
            return files.map((_, index) => ({ id: `local-copy-${index}` }));
        }
    };
    const inventory = new InventoryWindow(grid, manager);
    const file = {
        hash: 'c'.repeat(64),
        name: 'photo.png',
        size: 42,
        mimeType: 'image/png',
        available: true
    };
    const row = inventory._makeLocalFileRow(file);
    const dragData = new Map();
    const dataTransfer = {
        effectAllowed: 'none',
        setData(type, value) { dragData.set(type, value); },
        getData(type) { return dragData.get(type) || ''; }
    };

    row.dispatch('dragstart', { dataTransfer });

    assert.equal(row.draggable, true);
    assert.equal(dataTransfer.effectAllowed, 'copy');
    const dragged = {
        hash: file.hash,
        name: file.name,
        size: file.size,
        mimeType: file.mimeType
    };
    // `files` carries a multi-row drag; `file` remains the single-row form.
    assert.deepEqual(JSON.parse(dragData.get(LOCAL_FILE_MIME)), {
        file: dragged,
        files: [dragged]
    });

    await inventory._dropLocalFileIntoWorld({
        clientX: 30,
        clientY: 50,
        dataTransfer
    });

    assert.deepEqual(placements, [{
        files: [dragged],
        position: { x: 3, y: 1, z: 5 }
    }]);
    assert.match(notifications[0], /Placed a copy of photo\.png/);

    // A payload written before the catalog had a selection still resolves.
    dragData.set(LOCAL_FILE_MIME, JSON.stringify({ file: dragged }));
    await inventory._dropLocalFileIntoWorld({ clientX: 30, clientY: 50, dataTransfer });
    assert.deepEqual(placements.at(-1).files, [dragged]);
});

test('generated files enter inventory storage and can be read back for import targets', async () => {
    const blob = new Blob(['save bytes'], {
        type: 'application/vnd.grid.world-save+json'
    });
    Object.defineProperties(blob, {
        name: { value: 'Checkpoint.grid-save' },
        lastModified: { value: 123 }
    });
    const hash = 'd'.repeat(64);
    const writes = [];
    const grid = {
        modules: {
            get(id) {
                if (id === 'core.files') return { api: {
                    storeFile: async () => ({
                        name: blob.name,
                        size: blob.size,
                        mimeType: blob.type,
                        hash,
                        owner: 'local-key',
                        lastModified: blob.lastModified
                    }),
                    ensureBlob: async (_id, meta) => meta.hash === hash ? blob : null
                } };
                if (id === 'core.storage') return { api: {
                    saveFile: async (name, value) => writes.push({ name, value })
                } };
                if (id === 'core.users') return { api: {
                    getCurrentUser: () => ({ publicKey: 'local-key' })
                } };
                return null;
            },
            emit() {}
        }
    };
    const manager = new InventoryManager(grid);
    manager.loaded = true;

    const added = await manager.addFile(blob);
    const resolved = await manager.readFiles([{ cid: added.cid, path: [] }]);

    assert.equal(added.name, blob.name);
    assert.equal(added.hash, hash);
    assert.equal(writes.length, 1);
    assert.equal(resolved.length, 1);
    assert.equal(resolved[0].blob, blob);
    assert.deepEqual(resolved[0].meta, added);
    assert.notEqual(resolved[0].meta, added);
});

test('copy-style DOM entity drops restore the source instead of committing a move', async (t) => {
    const { document, grid, manager } = createHarness(t);
    const entity = {
        id: 'portable-save-file',
        type: 'core:file',
        data: { name: 'Checkpoint.grid-save' }
    };
    const applied = [];
    const commits = [];
    grid.modules.get = (id) => {
        if (id === 'core.entities') return { api: {
            get: (entityId) => entityId === entity.id ? entity : null
        } };
        if (id === 'core.spaces') return { api: {
            commitEntityTransform: (entityId) => commits.push(entityId)
        } };
        return null;
    };
    const dropTarget = {
        dataset: { gridEntityDrop: 'core:file' },
        closest() { return this; },
        dispatchEvent(event) {
            event.detail.preserveEntities([entity.id]);
            event.detail.respondWith(Promise.resolve());
            event.preventDefault();
            return false;
        }
    };
    document.elementFromPoint = () => dropTarget;
    const interactions = new WorldInteractions(grid, manager);
    interactions._applyTransformSnapshots = (snapshots, options) => {
        applied.push({ snapshots, options });
    };
    const before = [{
        id: entity.id,
        position: { x: 1, y: 2, z: 3 },
        rotation: { x: 0, y: 0, z: 0 },
        scale: { x: 1, y: 1, z: 1 }
    }];

    const consumed = await interactions._handleDomDrop(
        { clientX: 10, clientY: 20 },
        [{ entity }],
        false,
        before
    );

    assert.equal(consumed, true);
    assert.deepEqual(applied, [{ snapshots: before, options: { commit: false } }]);
    assert.deepEqual(commits, []);
});

test('inventory refreshes visible local-file badges when the active layer changes', async (t) => {
    const previousDocument = globalThis.document;
    const document = new FakeDocument();
    const localRoot = { _invState: { activeTab: 'local' } };
    document.querySelectorAll = (selector) => selector === '.ginv-root' ? [localRoot] : [];
    globalThis.document = document;

    const listeners = new Map();
    const grid = {
        modules: {
            get() { return null; },
            on(event, listener) { listeners.set(event, listener); },
            emit(event, payload) { listeners.get(event)?.(payload); }
        }
    };
    const inventory = new InventoryWindow(grid, {});
    let refreshes = 0;
    inventory._refreshLocalFiles = async (root) => {
        assert.equal(root, localRoot);
        refreshes++;
    };
    inventory.init();
    t.after(() => {
        inventory.destroy();
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    });

    grid.modules.emit('layer:changed', { from: 0, to: 1 });
    await new Promise((resolve) => queueMicrotask(resolve));

    assert.equal(refreshes, 1);
});

test('inventory local files share the in-space and external object open flows', async () => {
    const emitted = [];
    const menus = [];
    const externallyOpened = [];
    const grid = {
        modules: {
            get(id) {
                if (id === 'core.ui') {
                    return {
                        api: {
                            showContextMenu(x, y, items) {
                                menus.push({ x, y, items });
                            }
                        }
                    };
                }
                return null;
            },
            emit(event, payload) {
                emitted.push({ event, payload });
            }
        }
    };
    const manager = {
        async openItem(file) {
            externallyOpened.push(file.name);
            return true;
        },
        async saveToDisk() {
            return true;
        }
    };
    const inventory = new InventoryWindow(grid, manager);
    const image = {
        hash: 'a'.repeat(64),
        name: 'reference.png',
        size: 42,
        mimeType: 'application/octet-stream',
        available: true,
        referenced: true
    };
    const archive = {
        hash: 'b'.repeat(64),
        name: 'backup.zip',
        size: 84,
        mimeType: 'application/zip',
        available: true,
        referenced: false
    };

    assert.equal(canOpenLocalFileInSpace(image), true);
    assert.equal(canOpenLocalFileInSpace({ name: 'model.obj' }), true);
    assert.equal(canOpenLocalFileInSpace(archive), false);
    assert.equal(inventory._openLocalFile(image), true);
    assert.deepEqual(emitted, [{
        event: 'file:open-viewer',
        payload: {
            localFile: {
                hash: image.hash,
                name: image.name,
                size: image.size,
                mimeType: 'image/png'
            }
        }
    }]);

    inventory._showLocalFileMenu({ clientX: 12, clientY: 34 }, image);
    assert.deepEqual(
        menus[0].items.filter((item) => item.label).map((item) => item.label),
        ['Open', 'Place in World', 'Open External', 'Save to Disk', 'Properties', 'Delete Local Copy…']
    );
    await menus[0].items.find((item) => item.label === 'Open External').action();
    assert.deepEqual(externallyOpened, ['reference.png']);

    await inventory._openLocalFile(archive);
    assert.deepEqual(externallyOpened, ['reference.png', 'backup.zip']);
});

test('local file Properties opens one live catalog window per content hash', async (t) => {
    const { grid } = createHarness(t);
    const hash = 'e'.repeat(64);
    const menus = [];
    const created = [];
    const windows = new Set();
    const saved = [];
    let listings = 0;
    const row = {
        hash,
        name: 'poster.png',
        aliases: ['poster-final.png'],
        size: 2048,
        mimeType: 'image/png',
        storageKind: 'reference',
        referenced: true,
        available: true,
        broken: false,
        inCurrentSpace: true,
        currentSpaceCount: 2,
        origin: 'import',
        createdAt: 1000,
        lastAccessAt: 2000
    };
    grid.ctx = { setTimeout: () => 0 };
    grid.modules.get = (id) => {
        if (id === 'core.ui') {
            return {
                windowManager: { windows },
                api: {
                    showContextMenu(x, y, items) { menus.push({ x, y, items }); },
                    createWindow(options) {
                        const win = { ...options, activate() { win.activated = true; } };
                        created.push(win);
                        windows.add(win);
                        return win;
                    }
                }
            };
        }
        if (id === 'core.users') {
            return { api: { getCurrentUser: () => ({ publicKey: 'me' }) } };
        }
        if (id === 'core.files') {
            return { api: {
                async listLocalStorageFiles() {
                    listings++;
                    return [row];
                }
            } };
        }
        return null;
    };
    const inventory = new InventoryWindow(grid, {
        saveToDisk(file) { saved.push(file.name); return true; }
    });

    inventory._showLocalFileMenu({ clientX: 12, clientY: 34 }, row);
    menus[0].items.find((item) => item.label === 'Properties').action();

    assert.equal(created.length, 1);
    assert.equal(created[0].kind, 'local-file-properties');
    assert.deepEqual(created[0].params, {
        owner: 'me',
        hash,
        name: 'poster.png',
        tab: 'Info'
    });
    assert.equal(created[0].title, 'Properties — poster.png');
    assert.deepEqual(created[0].x, 12);
    assert.deepEqual(created[0].y, 34);

    const textTree = (node) => [
        node?.textContent || '',
        ...(node?.children || []).map(textTree)
    ].join(' ');
    const [tools, tabs, pane] = created[0].content.children;
    assert.deepEqual(tabs.children.map((button) => button.textContent), ['Info', 'Data']);
    assert.deepEqual(
        tools.children.map((button) => button.textContent),
        ['Open', 'Place in World', 'Open External', 'Save to Disk']
    );
    const infoText = textTree(pane);
    assert.match(infoText, /poster\.png/);
    assert.match(infoText, /poster-final\.png/);
    assert.match(infoText, /PNG image/);
    assert.match(infoText, /Referenced original/);
    assert.match(infoText, /2 objects use these bytes/);
    assert.match(infoText, new RegExp(hash));

    tools.children.find((button) => button.textContent === 'Save to Disk').dispatch('click');
    assert.deepEqual(saved, ['poster.png']);

    // Re-opening the same hash activates the existing window instead of
    // stacking duplicates.
    inventory._showLocalFileMenu({ clientX: 12, clientY: 34 }, row);
    menus[1].items.find((item) => item.label === 'Properties').action();
    assert.equal(created.length, 1);
    assert.equal(created[0].activated, true);

    // A window rebuilt from serialized params alone re-reads the catalog.
    const rebuilt = inventory._buildLocalFilePropertiesOptions({
        owner: 'me',
        hash,
        tab: 'Info'
    });
    assert.match(textTree(rebuilt.content), /Reading local storage…/);
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(textTree(rebuilt.content), /Referenced original/);
    assert.ok(listings > 0, 'the rebuilt window must resolve its row from core.files');

    assert.equal(inventory._buildLocalFilePropertiesOptions({ owner: 'other', hash }), null);
    assert.equal(inventory._buildLocalFilePropertiesOptions({ owner: 'me', hash: 'nope' }), null);
    rebuilt.onDispose();
    created[0].onDispose?.();
});

test('local file Properties retries a failed catalog read instead of reporting the bytes gone', async (t) => {
    const { grid } = createHarness(t);
    const hash = 'f'.repeat(64);
    const row = {
        hash,
        name: 'clip.mp4',
        size: 10,
        mimeType: 'video/mp4',
        storageKind: 'copy',
        available: true
    };
    const scheduled = [];
    grid.ctx = { setTimeout: (fn, delay) => scheduled.push({ fn, delay }) };
    let read = () => Promise.reject(new Error('Local file storage is still loading'));
    const textTree = (node) => [
        node?.textContent || '',
        ...(node?.children || []).map(textTree)
    ].join(' ');

    const inspector = new LocalFileProperties(grid, {
        hash,
        seed: row,
        getFile: () => read()
    });
    const options = inspector.buildOptions({ tab: 'Info' });
    await new Promise((resolve) => setImmediate(resolve));

    // A read that rejects must not be mistaken for a row that disappeared.
    const failedText = textTree(options.content);
    assert.match(failedText, /showing what it reported before/);
    assert.match(failedText, /clip\.mp4/);
    assert.doesNotMatch(failedText, /no longer in local storage/);
    assert.deepEqual(scheduled.map((entry) => entry.delay), [CATALOG_RETRY_DELAYS_MS[0]]);

    // Retries are bounded, so the copy stops promising one once they run out.
    for (let attempt = 1; attempt < CATALOG_RETRY_DELAYS_MS.length; attempt++) {
        scheduled[attempt - 1].fn();
        await new Promise((resolve) => setImmediate(resolve));
    }
    assert.deepEqual(scheduled.map((entry) => entry.delay), CATALOG_RETRY_DELAYS_MS);
    assert.match(textTree(options.content), /Retrying…/);
    scheduled[scheduled.length - 1].fn();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(scheduled.length, CATALOG_RETRY_DELAYS_MS.length,
        'retries must be bounded rather than looping forever');
    assert.match(textTree(options.content), /Refresh Local Files/);

    read = () => Promise.resolve(row);
    options.refresh(null);
    await new Promise((resolve) => setImmediate(resolve));
    const recoveredText = textTree(options.content);
    assert.doesNotMatch(recoveredText, /showing what it reported before/);
    assert.match(recoveredText, /clip\.mp4/);

    // A row that really went missing still says so.
    read = () => Promise.resolve(null);
    options.refresh(null);
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(textTree(options.content), /no longer in local storage/);

    // Retries stop with the window.
    options.onDispose();
    read = () => Promise.reject(new Error('gone'));
    const before = scheduled.length;
    options.refresh(null);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(scheduled.length, before);
});

test('local file lookups distrust a stale Inventory pane before reporting a file missing', async (t) => {
    const { document, grid } = createHarness(t);
    const wanted = 'a'.repeat(64);
    const catalogued = 'c'.repeat(64);
    const fresh = { hash: wanted, name: 'new.png' };
    const stale = { _localState: { loaded: true, rows: [{ hash: 'b'.repeat(64), name: 'old.png' }] } };
    const current = { _localState: { loaded: true, rows: [fresh] } };
    document.querySelectorAll = (selector) =>
        selector === '.ginv-root' ? [stale, current] : [];

    let listings = 0;
    const catalogRow = { hash: catalogued, name: 'elsewhere.png' };
    grid.modules.get = (id) => id === 'core.files' ? {
        api: {
            async listLocalStorageFiles() {
                listings++;
                return [catalogRow];
            }
        }
    } : null;
    const inventory = new InventoryWindow(grid, {});

    // The first loaded pane predates the file; the second one has it.
    assert.equal(await inventory._findLocalFile(wanted), fresh);
    assert.equal(listings, 0);

    // Absent from every pane means asking the catalog, not reporting a miss.
    assert.equal(await inventory._findLocalFile(catalogued), catalogRow);
    assert.equal(listings, 1);
    assert.equal(await inventory._findLocalFile('d'.repeat(64)), null);
    assert.equal(listings, 2);

    // core.files being away is a transient failure, not an absent row.
    grid.modules.get = () => null;
    await assert.rejects(() => inventory._findLocalFile('d'.repeat(64)));
    assert.equal(await inventory._findLocalFile(wanted), fresh,
        'a pane that has the row still answers without the catalog');
});

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

function policyPaneHarness(t, build, initial) {
    const { document, grid } = createHarness(t);
    grid.ctx = { setTimeout: () => 0 };
    let policy = { ...initial };
    const saved = [];
    const notices = [];
    const questions = [];
    const state = { answer: true, fail: null };
    const files = { api: {
        getDownloadCachePolicy: () => ({ ...policy }),
        setDownloadCachePolicy: async (next, options) => {
            await null;
            if (state.fail) throw new Error(state.fail);
            const changed = Object.fromEntries(Object.entries(next).filter(([key, value]) => policy[key] !== value));
            saved.push({ changed, options });
            policy = { ...next };
        }
    } };
    const ui = { api: { confirm: (options) => { questions.push(options); return state.answer; } } };
    grid.modules.get = (id) => ({ 'core.files': files, 'core.ui': ui })[id] || null;
    const view = build(grid, (message) => notices.push(message));
    document.body.appendChild(view);
    const all = (className, node = view, found = []) => {
        if (String(node.className).split(' ').includes(className)) found.push(node);
        for (const child of node.children) all(className, child, found);
        return found;
    };
    const type = (input, value) => { input.value = value; input.dispatch('input'); };
    const leave = (input) => input.dispatch('change');
    const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve)); };
    return { view, all, type, leave, settle, saved, notices, questions, state, policy: () => policy };
}

const PREVIEW_POLICY = {
    modelPreviewMaxBytes: 50 * MIB,
    modelPreviewMaxVertices: 2_000_000,
    imagePreviewMaxBytes: 128 * MIB,
    imagePreviewMaxDimension: 2048,
    animatedImagePreviewMaxDimension: 1024
};

test('Graphics preview budgets save when each field is left', async (t) => {
    const h = policyPaneHarness(t, createGraphicsResourcePane, { ...PREVIEW_POLICY, autoDownload: 'small' });
    await h.settle();
    const inputs = h.all('file-data-input');
    const [modelLimit, modelVertices, imageLimit, imageDimension, animatedDimension] = inputs;
    assert.deepEqual(inputs.map((input) => input.value), ['50', '2000000', '128', '2048', '1024'],
        'the saved policy is shown in MiB, vertices, and pixels');
    assert.equal(modelLimit.max, '5120', 'model previews go up to 5 GiB, still entered in MiB');
    assert.equal(imageLimit.max, '5120');
    assert.deepEqual(h.all('file-data-btn').map((button) => button.textContent), ['Restore defaults']);

    h.type(imageDimension, '4096');
    await h.settle();
    assert.equal(h.saved.length, 0, 'typing alone writes nothing');
    h.leave(imageDimension);
    // A second field left straight away merges into the first write.
    h.type(modelLimit, '999999');
    h.leave(modelLimit);
    await h.settle();
    assert.deepEqual(h.saved, [
        { changed: { imagePreviewMaxDimension: 4096 }, options: { enforceCap: false } },
        { changed: { modelPreviewMaxBytes: 5 * GIB }, options: { enforceCap: false } }
    ]);
    assert.equal(modelLimit.value, '5120', 'an over-max entry shows the limit it was saved as');
    assert.equal(h.policy().autoDownload, 'small', 'other rules are kept');

    h.type(modelVertices, '');
    h.leave(modelVertices);
    await h.settle();
    assert.equal(h.saved.length, 2);
    assert.equal(modelVertices.value, '2000000', 'a blank field goes back to the saved value');

    h.all('file-data-btn')[0].dispatch('click');
    await h.settle();
    assert.deepEqual(inputs.map((input) => input.value), ['50', '2000000', '128', '2048', '1024']);
    assert.equal(h.policy().imagePreviewMaxDimension, 2048, 'defaults apply at once');
    assert.equal(animatedDimension.value, '1024');

    h.state.fail = 'Disk is full';
    h.type(imageDimension, '512');
    h.leave(imageDimension);
    await h.settle();
    assert.equal(imageDimension.value, '2048', 'a refused write never stays on screen');
    assert.equal(h.all('file-data-message')[0].textContent, 'Disk is full');
    h.view._dispose();
});

test('An edit made while preview defaults are being restored is kept', async (t) => {
    const h = policyPaneHarness(t, createGraphicsResourcePane, { ...PREVIEW_POLICY, imagePreviewMaxDimension: 4096 });
    await h.settle();
    const [modelLimit, , , imageDimension] = h.all('file-data-input');
    h.type(modelLimit, '77');
    h.all('file-data-btn')[0].dispatch('click');
    h.type(imageDimension, '512');
    await h.settle();
    assert.equal(modelLimit.value, '50', 'what was typed before the request is replaced');
    assert.equal(imageDimension.value, '512');
    h.view._dispose();
    await h.settle();
    assert.equal(h.policy().imagePreviewMaxDimension, 512, 'and leaving the tab still saves it');
});

test('Leaving the Graphics tab saves a value still being typed', async (t) => {
    const h = policyPaneHarness(t, createGraphicsResourcePane, PREVIEW_POLICY);
    await h.settle();
    const [, , , imageDimension, animatedDimension] = h.all('file-data-input');
    h.type(imageDimension, '4096');
    h.view._dispose();
    h.view._dispose();
    await h.settle();
    assert.deepEqual(h.saved.map(({ changed }) => changed), [{ imagePreviewMaxDimension: 4096 }]);
    assert.deepEqual(h.notices, []);
    assert.equal(animatedDimension.value, '1024');
});

test('A save that fails after the Graphics tab closed is announced', async (t) => {
    const failing = policyPaneHarness(t, createGraphicsResourcePane, PREVIEW_POLICY);
    await failing.settle();
    failing.state.fail = 'Disk is full';
    failing.type(failing.all('file-data-input')[4], '512');
    failing.view._dispose();
    await failing.settle();
    assert.deepEqual(failing.notices, ['Disk is full'], 'the pane is gone, so the failure is announced');
});

test('Storage rules save on leaving a field and ask only before lowering the cache cap', async (t) => {
    const previousOption = globalThis.Option;
    globalThis.Option = function Option(label, value) {
        const option = globalThis.document.createElement('option');
        option.textContent = label;
        option.value = value;
        return option;
    };
    t.after(() => {
        if (previousOption === undefined) delete globalThis.Option;
        else globalThis.Option = previousOption;
    });
    const h = policyPaneHarness(t, (grid, notify) => createDataManagerView(grid, { initialTab: 'storage-rules', notify }), {
        ...PREVIEW_POLICY, autoDownload: 'always', autoDownloadMaxBytes: 25 * MIB, remoteCacheCapBytes: 5 * GIB,
        cleanupAfterDays: 30, referenceLargeLocalFiles: false, localReferenceThresholdBytes: GIB
    });
    await h.settle();
    const [referenceThreshold, threshold, cap, age] = h.all('file-data-input');
    const [mode] = h.all('file-data-select');
    assert.deepEqual([referenceThreshold, threshold, cap, age].map((input) => input.value), ['1', '25', '5', '30']);
    assert.equal(h.all('file-data-btn').some((button) => /Save/.test(button.textContent)), false);

    mode.value = 'small';
    h.leave(mode);
    h.type(cap, '9');
    h.leave(cap);
    await h.settle();
    assert.deepEqual(h.saved, [
        { changed: { autoDownload: 'small' }, options: { enforceCap: false } },
        { changed: { remoteCacheCapBytes: 9 * GIB }, options: { enforceCap: false } }
    ]);
    assert.equal(h.questions.length, 0, 'raising the cap needs no question');

    h.state.answer = false;
    h.type(cap, '3');
    h.leave(cap);
    await h.settle();
    assert.equal(h.questions.length, 1);
    assert.match(h.questions[0].message, /from 9(\.0+)? GiB to 3(\.0+)? GiB/);
    assert.equal(h.policy().remoteCacheCapBytes, 9 * GIB);
    assert.equal(cap.value, '9', 'declining brings the saved cap back');

    // An unanswered question must not hold up another field.
    let answer;
    h.state.answer = new Promise((resolve) => { answer = resolve; });
    h.type(cap, '3');
    h.leave(cap);
    h.type(threshold, '40');
    h.leave(threshold);
    await h.settle();
    assert.equal(h.policy().autoDownloadMaxBytes, 40 * MIB);
    assert.equal(h.policy().remoteCacheCapBytes, 9 * GIB);
    answer(true);
    await h.settle();
    assert.deepEqual(h.saved.at(-1), { changed: { remoteCacheCapBytes: 3 * GIB }, options: { enforceCap: true } });

    // Switching tabs with the cap half entered still asks rather than dropping it.
    h.state.answer = true;
    h.type(cap, '2');
    h.view._disposeFileDataView();
    await h.settle();
    assert.equal(h.questions.length, 3);
    assert.equal(h.policy().remoteCacheCapBytes, 2 * GIB);
});

test('The cache cap question waits for the press that left the field to finish', async (t) => {
    const previousOption = globalThis.Option;
    globalThis.Option = function Option(label, value) {
        const option = globalThis.document.createElement('option');
        option.textContent = label;
        option.value = value;
        return option;
    };
    t.after(() => {
        if (previousOption === undefined) delete globalThis.Option;
        else globalThis.Option = previousOption;
    });
    const h = policyPaneHarness(t, (grid, notify) => createDataManagerView(grid, { initialTab: 'storage-rules', notify }), {
        ...PREVIEW_POLICY, autoDownload: 'always', autoDownloadMaxBytes: 25 * MIB, remoteCacheCapBytes: 5 * GIB,
        cleanupAfterDays: 30, referenceLargeLocalFiles: false, localReferenceThresholdBytes: GIB
    });
    await h.settle();
    const listeners = new Map();
    const { addEventListener, removeEventListener } = globalThis.window;
    const querySelector = globalThis.document.querySelector;
    globalThis.window.addEventListener = (type, listener) => listeners.set(type, listener);
    globalThis.window.removeEventListener = (type) => listeners.delete(type);
    globalThis.document.querySelector = (selector) => selector === ':active' ? {} : null;
    const restore = () => {
        globalThis.window.addEventListener = addEventListener;
        globalThis.window.removeEventListener = removeEventListener;
        globalThis.document.querySelector = querySelector;
    };
    try {
        const [, , cap] = h.all('file-data-input');
        h.type(cap, '3');
        h.leave(cap);
        h.view._disposeFileDataView();
        await h.settle();
        assert.equal(h.questions.length, 0, 'nothing opens over the tab while it is pressed');
        listeners.get('pointerup')();
        assert.equal(h.questions.length, 0, 'the click still comes first');
        await new Promise((resolve) => setTimeout(resolve, 5));
        await h.settle();
        assert.equal(h.questions.length, 1);
        assert.equal(h.policy().remoteCacheCapBytes, 3 * GIB);
        assert.equal(listeners.size, 0, 'no listener is left behind');
    } finally {
        restore();
    }
});

test('A cache cap answer counts only for the cleanup age and file service it described', async (t) => {
    const previousOption = globalThis.Option;
    globalThis.Option = function Option(label, value) {
        const option = globalThis.document.createElement('option');
        option.textContent = label;
        option.value = value;
        return option;
    };
    t.after(() => {
        if (previousOption === undefined) delete globalThis.Option;
        else globalThis.Option = previousOption;
    });
    let liveGrid;
    const h = policyPaneHarness(t, (grid, notify) => {
        liveGrid = grid;
        return createDataManagerView(grid, { initialTab: 'storage-rules', notify });
    }, {
        ...PREVIEW_POLICY, autoDownload: 'always', autoDownloadMaxBytes: 25 * MIB, remoteCacheCapBytes: 5 * GIB,
        cleanupAfterDays: 30, referenceLargeLocalFiles: false, localReferenceThresholdBytes: GIB
    });
    await h.settle();
    const [, , cap, age] = h.all('file-data-input');
    const answers = [];
    const question = () => { h.state.answer = new Promise((resolve) => answers.push(resolve)); };

    question();
    h.type(cap, '3');
    h.leave(cap);
    await h.settle();
    assert.match(h.questions[0].message, /not used for 30 days/);
    h.type(age, '1');
    h.leave(age);
    question();
    answers[0](true);
    await h.settle();
    assert.equal(h.policy().remoteCacheCapBytes, 5 * GIB, 'the old answer deletes nothing');
    assert.equal(h.saved.some(({ options }) => options.enforceCap), false);
    assert.equal(h.questions.length, 2);
    assert.match(h.questions[1].message, /not used for 1 days?/, 'the new question states the new age');
    answers[1](true);
    await h.settle();
    assert.deepEqual(h.saved.at(-1), { changed: { remoteCacheCapBytes: 3 * GIB }, options: { enforceCap: true } });

    // core.files replaced while the question is open: nothing is enforced on it.
    question();
    h.type(cap, '2');
    h.leave(cap);
    await h.settle();
    const get = liveGrid.modules.get;
    const files = { api: { ...get('core.files').api } };
    liveGrid.modules.get = (id) => id === 'core.files' ? files : get(id);
    answers[2](true);
    await h.settle();
    assert.equal(h.policy().remoteCacheCapBytes, 3 * GIB);
    assert.equal(cap.value, '3');
});

test('Cyberdeck Data omits Space Files and restores its legacy tab to Overview', (t) => {
    const { document, grid } = createHarness(t);
    grid.ctx = { setTimeout: () => 0 };
    let selected = null;
    const view = createDataManagerView(grid, {
        initialTab: 'space-files',
        onTabChange: (tab) => { selected = tab; }
    });
    document.body.appendChild(view);

    const labels = view.children[0].children.map((button) => button.textContent);
    assert.deepEqual(labels, ['Overview', 'Storage Rules']);
    assert.equal(selected, 'overview');
    assert.equal(view.textContent.includes('Space Files'), false);
    view._disposeFileDataView?.();
});

test('Cyberdeck Data renders registered data sections as subtabs', (t) => {
    const { document, grid } = createHarness(t);
    assert.equal(document.getElementById('cyberdeck-settings-styles'), null);
    let disposed = 0;
    const legacySection = {
        id: 'core.legacy:migrations',
        label: 'Legacy Data',
        description: 'Move old data forward',
        icon: 'grid:archive',
        owner: 'core.legacy',
        data: true
    };
    const settingsRegistry = {
        listSections: () => [legacySection],
        renderSection: (id, container) => {
            assert.equal(id, legacySection.id);
            container.textContent = 'legacy controls';
            return () => { disposed++; };
        }
    };
    grid.modules.get = (id) => id === 'core.ui' ? { settingsRegistry } : null;

    const selected = [];
    const view = createDataManagerView(grid, {
        initialTab: legacySection.id,
        onTabChange: (id) => selected.push(id)
    });
    document.body.appendChild(view);

    assert.ok(document.getElementById('cyberdeck-settings-styles'),
        'opening Data first installs the shared settings-section styles');
    const tabs = view.children[0].children;
    assert.deepEqual(tabs.map((tab) => tab.textContent),
        ['Overview', 'Storage Rules', 'Legacy Data']);
    assert.equal(tabs[2].getAttribute('aria-selected'), 'true');
    assert.equal(view.querySelector('.cyb-settings-module-body').textContent, 'legacy controls');
    assert.deepEqual(selected, [legacySection.id]);

    tabs[0].dispatch('click');
    assert.equal(disposed, 1, 'leaving Legacy Data tears down its registered surface');
    view._disposeFileDataView?.();
});

test('local file Data reports transfer state without offering an unservable transfer', async (t) => {
    const { document, grid } = createHarness(t);
    const hash = '9'.repeat(64);
    const requested = [];
    grid.ctx = { setTimeout: () => 0 };
    grid.modules.get = (id) => id === 'core.files' ? {
        api: {
            getTransferSnapshot: () => null,
            getLocalStorageStatus: () => ({
                storageKind: 'reference',
                referenced: true,
                available: false,
                broken: true
            }),
            requestTransfer: (...args) => requested.push(args)
        }
    } : null;
    const row = {
        hash,
        name: 'missing.png',
        size: 2048,
        mimeType: 'image/png',
        storageKind: 'reference',
        referenced: true,
        available: false,
        broken: true
    };

    const inspector = new LocalFileProperties(grid, {
        hash,
        seed: row,
        getFile: async () => row
    });
    const options = inspector.buildOptions({ tab: 'Data' });
    // These views only render once attached, so both go into the document.
    document.body.appendChild(options.content);
    const owned = createFileDataView(grid, {
        id: 'file-1',
        data: { name: 'missing.png', size: 2048, hash, owner: 'peer-key', state: 'remote' }
    });
    document.body.appendChild(owned);
    await new Promise((resolve) => setImmediate(resolve));

    const catalogView = options.content.querySelector('.file-data-view');
    assert.match(catalogView.querySelector('.file-data-state').textContent, /\w/,
        'the catalog Data pane still reports transfer state');
    assert.deepEqual(catalogView.querySelector('.file-data-actions').children, [],
        'a catalog row has no provider, so it must not offer a download');

    // The suppression is the opt-out, not the environment: an owned file
    // identity still offers one.
    assert.deepEqual(
        owned.querySelector('.file-data-actions').children.map((button) => button.textContent),
        ['Download']
    );
    assert.deepEqual(requested, []);

    options.onDispose();
    owned._disposeFileDataView?.();
});

test('world-placed windows cannot create desktop minimize boxes', (t) => {
    const { manager } = createHarness(t);
    const win = manager.create({ title: 'Placed' });
    win.entityId = 'window-entity';

    win.minimize();

    assert.equal(win.minimized, false);
    assert.equal(win.el.hidden, false);
    assert.equal(manager.minimizedDock, null);
});

test('placing a window hides desktop-only chrome until it returns to the desktop', (t) => {
    const { manager } = createHarness(t);
    const win = manager.create({ title: 'Placed' });
    const entity = {
        id: 'window-entity',
        mesh: { visible: true },
        position: new THREE.Vector3(1, 2, 3),
        rotation: new THREE.Euler(0, 0.5, 0),
        scale: new THREE.Vector3(1, 1, 1)
    };
    manager._ensureCss3d = () => {
        manager.cssScene = { add() {}, remove() {} };
    };

    manager._attachTo3D(win, entity);

    assert.equal(win.entityId, entity.id);
    assert.equal(entity.mesh.visible, false);
    assert.equal(win.privacyBtn.hidden, true);
    assert.equal(win.privacyBtn.disabled, true);
    assert.equal(win.privateBadge.hidden, true, 'public placements do not show a private badge');
    assert.equal(win.move3dBtn.hidden, false);
    assert.equal(win.move3dBtn.disabled, false);
    assert.equal(win.header.style.cursor, 'grab');
    assert.equal(win.el.dataset.gridWindowPlacement, 'world');
    assert.equal(win.setPrivatePlacement(true), false);
    assert.equal(win.privatePlacement, false);
    assert.equal(win.minimizeBtn.hidden, true);
    win.minimize();
    assert.equal(manager.minimizedDock, null);

    manager._restoreTo2D(win);
    assert.equal(win.privacyBtn.hidden, false);
    assert.equal(win.privacyBtn.disabled, false);
    assert.equal(win.privateBadge.hidden, true);
    assert.equal(win.move3dBtn.hidden, true);
    assert.equal(win.move3dBtn.disabled, true);
    assert.equal(win.header.style.cursor, 'move');
    assert.equal(win.el.dataset.gridWindowPlacement, undefined);
    assert.equal(win.setPrivatePlacement(true), true);
    assert.equal(win.privatePlacement, true);
    assert.equal(win.minimizeBtn.hidden, false);
    assert.equal(win.entityId, null);
});

test('placed window DOM follows authored visibility and active-layer membership', (t) => {
    const { grid, manager } = createHarness(t);
    const activeIds = new Set(['visible-window']);
    const entity = {
        id: 'visible-window',
        data: { visible: true },
        mesh: { visible: true },
        position: new THREE.Vector3(1, 2, 3),
        rotation: new THREE.Euler(0, 0.5, 0),
        scale: new THREE.Vector3(1, 1, 1)
    };
    const camera = new THREE.PerspectiveCamera();
    grid.modules.get = (id) => {
        if (id === 'core.scene') return { camera };
        if (id === 'core.entities') return { api: { get: (entityId) => entityId === entity.id ? entity : null } };
        if (id === 'core.spaces') return { api: { getActiveEntityIds: () => new Set(activeIds) } };
        return null;
    };
    manager._ensureCss3d = () => {
        manager.cssScene ||= { add() {}, remove() {} };
        manager.cssRenderer ||= { render() {}, domElement: { remove() {} } };
    };
    const win = manager.create({ title: 'Placed visibility' });
    manager._attachTo3D(win, entity);

    assert.equal(win.cssObj.visible, true);
    assert.equal(win.el.style.pointerEvents, 'auto');
    assert.equal(entity.mesh.visible, false,
        'the hidden placeholder does not hide its replacing CSS view');

    entity.data.visible = false;
    manager.onUpdate();
    assert.equal(win.cssObj.visible, false);
    assert.equal(win.el.style.pointerEvents, 'none');

    entity.data.visible = true;
    activeIds.delete(entity.id);
    manager.onUpdate();
    assert.equal(win.cssObj.visible, false,
        'placed windows disappear when their layer is inactive');

    activeIds.add(entity.id);
    manager.onUpdate();
    assert.equal(win.cssObj.visible, true);
    assert.equal(win.el.style.pointerEvents, 'auto');
    assert.equal(entity.mesh.visible, false,
        'per-frame layer reconciliation does not reveal the placeholder');
});

function createPunchHarnessScene() {
    const camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 100);
    camera.position.set(0, 0, 5);
    camera.lookAt(0, 0, 0);
    camera.updateMatrixWorld(true);
    const scene = new THREE.Scene();
    const occluderMaterial = new THREE.MeshBasicMaterial();
    const occluder = new THREE.Mesh(new THREE.BoxGeometry(0.8, 2, 0.5), occluderMaterial);
    occluder.position.set(0.6, 0, 2);
    scene.add(occluder);
    const entity = {
        id: 'depth-tested-window',
        data: { width: 260, height: 180, visible: true },
        mesh: { visible: true },
        position: new THREE.Vector3(),
        rotation: new THREE.Euler(),
        scale: new THREE.Vector3(1, 1, 1)
    };
    const canvas = {
        style: {},
        addEventListener() {},
        removeEventListener() {},
        getBoundingClientRect() {
            return { left: 0, top: 0, width: 1280, height: 720 };
        }
    };
    const project = (world) => {
        const point = world.clone().project(camera);
        return { x: (point.x + 1) * 1280 / 2, y: (1 - point.y) * 720 / 2 };
    };
    return { camera, scene, occluder, occluderMaterial, entity, canvas, project };
}

function installPunchHarness(grid, manager, parts, sceneModuleExtras = {}) {
    grid.modules.get = (id) => {
        if (id === 'core.scene') {
            return {
                scene: parts.scene,
                camera: parts.camera,
                renderer: { domElement: parts.canvas },
                ...sceneModuleExtras
            };
        }
        if (id === 'core.entities') {
            return { api: { get: (entityId) => entityId === parts.entity.id ? parts.entity : null } };
        }
        if (id === 'core.spaces') return { api: { getActiveEntityIds: () => null } };
        return null;
    };
    manager._ensureCss3d = () => {
        manager.cssUnderlayScene ||= new THREE.Scene();
        manager.cssUnderlayRenderer ||= { render() {}, domElement: { style: {}, remove() {} } };
        manager.cssScene ||= new THREE.Scene();
        manager.cssRenderer ||= { render() {}, domElement: { remove() {} } };
    };
}

test('placed DOM surfaces synchronize at the final scene render seam', (t) => {
    const { document, grid, manager } = createHarness(t);
    const parts = createPunchHarnessScene();
    installPunchHarness(grid, manager, parts, {
        api: {
            getRenderCamera: () => parts.camera,
            usesPlacedDomRenderSeam: () => true
        }
    });
    const win = manager.create({ title: 'Render seam' });
    manager._attachTo3D(win, parts.entity);
    const element = document.createElement('div');
    element.style.width = '960px';
    element.style.height = '540px';
    const anchor = new THREE.Object3D();
    const surface = manager.createWorldSurface({
        element,
        anchor,
        interactive: true,
        compositingMode: 'opaque-punch'
    });

    manager.onUpdate(0.3);
    parts.entity.position.set(1, 2, 3);
    anchor.position.set(-2, 1, 0.5);
    grid.modules.emit('scene:before-render', { camera: parts.camera, deltaTime: 1 / 60 });

    assert.deepEqual(win.cssObj.position.toArray(), [1, 2, 3]);
    assert.deepEqual(win.punchMesh.position.toArray(), [1, 2, 3]);
    assert.deepEqual(surface.cssObj.matrix.elements, anchor.matrixWorld.elements);
    assert.deepEqual(surface.punchMesh.matrix.elements, anchor.matrixWorld.elements,
        'the DOM and punch adopt component-mutated transforms in the same rendered frame');
});

test('Flatland gives placed-window DOM and punch meshes the same viewer-local matrix', (t) => {
    const { grid, manager } = createHarness(t);
    const parts = createPunchHarnessScene();
    parts.entity.position.set(2, 3, -4);
    parts.entity.rotation.set(0, Math.PI / 6, 0);
    parts.entity.scale.setScalar(1.5);
    let flatland = true;
    installPunchHarness(grid, manager, parts, {
        api: {
            getRenderCamera: () => parts.camera,
            usesPlacedDomRenderSeam: () => true,
            getFlatlandPresentationMatrix: (_entity, base, target) => flatland
                ? target.copy(base).multiply(FLATLAND_CAMERA_FACING_BASIS)
                : null
        }
    });
    const win = manager.create({ title: 'Flatland panel' });
    manager._attachTo3D(win, parts.entity);
    manager._syncWorldDomFrame(parts.camera, 1 / 60);

    const canonical = new THREE.Matrix4().compose(
        parts.entity.position,
        new THREE.Quaternion().setFromEuler(parts.entity.rotation),
        new THREE.Vector3().setScalar(WINDOW_WORLD_SCALE * parts.entity.scale.x)
    );
    const presented = canonical.clone().multiply(FLATLAND_CAMERA_FACING_BASIS);
    assert.deepEqual(win.cssObj.matrix.elements, presented.elements);
    assert.deepEqual(win.punchMesh.matrix.elements, presented.elements);
    assert.equal(win.cssObj.matrixAutoUpdate, false);
    assert.equal(win.punchMesh.matrixAutoUpdate, false);

    flatland = false;
    manager._syncWorldDomFrame(parts.camera, 1 / 60);
    assert.deepEqual(win.cssObj.matrix.elements, canonical.elements);
    assert.deepEqual(win.punchMesh.matrix.elements, canonical.elements);
    assert.equal(win.cssObj.matrixAutoUpdate, true);
    assert.equal(win.punchMesh.matrixAutoUpdate, true);
});

test('selective camera masks never render a punch without its paired DOM', (t) => {
    const { document, grid, manager } = createHarness(t);
    const parts = createPunchHarnessScene();
    installPunchHarness(grid, manager, parts);
    const win = manager.create({ title: 'Layer-matched window' });
    manager._attachTo3D(win, parts.entity);
    const element = document.createElement('div');
    element.style.width = '960px';
    element.style.height = '540px';
    const surface = manager.createWorldSurface({
        element,
        anchor: new THREE.Object3D(),
        compositingMode: 'opaque-punch'
    });

    manager.onUpdate(0.3);
    manager._updatePlacedWindowHover(640, 360);
    manager.activeFallbackTarget = { win, element: win.el, target: win.el };
    assert.equal(parts.canvas.style.pointerEvents, 'none');

    parts.camera.layers.set(2);
    parts.camera.layers.enable(PLACED_WINDOW_PUNCH_LAYER);
    manager.onUpdate(0.3);
    assert.equal(win.cssObj.layers.test(parts.camera.layers), false);
    assert.equal(surface.cssObj.layers.test(parts.camera.layers), false);
    assert.equal(win.punchMesh.visible, false);
    assert.equal(surface.punchMesh.visible, false,
        'layer-30 punches stay hidden when CSS3DRenderer culls the default-layer DOM');
    assert.equal(manager.activeFallbackTarget, null,
        'camera culling invalidates an in-flight route to the hidden DOM');
    assert.equal(manager._hitTestPlacedWindowAtScreen(640, 360), null,
        'camera-culled DOM is not an invisible input target');
    assert.equal(manager._hitTestPlacedWindowAtScreen(640, 360, {
        includeOverlaySurfaces: true
    }), null, 'fallback routing applies the same camera-layer visibility');
    assert.equal(parts.canvas.style.pointerEvents, '',
        'the canvas keeps world input when the paired DOM is camera-culled');

    parts.camera.layers.enable(0);
    manager.onUpdate(0.3);
    assert.equal(win.punchMesh.visible, true);
    assert.equal(surface.punchMesh.visible, true);

    t.after(() => {
        parts.occluder.geometry.dispose();
        parts.occluderMaterial.dispose();
    });
});

test('new input occluders invalidate the candidate list before the next render', (t) => {
    const { grid, manager } = createHarness(t);
    const parts = createPunchHarnessScene();
    installPunchHarness(grid, manager, parts);
    parts.scene.remove(parts.occluder);
    const win = manager.create({ title: 'Immediate occluder' });
    manager._attachTo3D(win, parts.entity);
    manager.onUpdate(0.3);

    const coveredPoint = parts.project(new THREE.Vector3(0.6, 0, 0));
    assert.equal(manager._hitTestPlacedWindowAtScreen(coveredPoint.x, coveredPoint.y)?.win, win);

    parts.scene.add(parts.occluder);
    grid.modules.emit('entity:spawned', { entity: { id: 'new-occluder', type: 'core:cube' } });
    assert.equal(manager._hitTestPlacedWindowAtScreen(coveredPoint.x, coveredPoint.y), null,
        'spawn invalidation closes the visual/input mismatch without waiting 250ms');
});

test('placed windows punch a depth-tested hole instead of CSS clip masks', (t) => {
    const { grid, manager } = createHarness(t);
    const parts = createPunchHarnessScene();
    const { occluder, occluderMaterial, entity, scene, project } = parts;
    installPunchHarness(grid, manager, parts);
    const win = manager.create({ title: 'Depth tested' });
    manager._attachTo3D(win, entity);
    manager.onUpdate(0.3);

    // Occlusion is per pixel on the GPU: the DOM never carries a clip-path
    // or visibility mask, and the punch mesh mirrors the window transform.
    assert.equal(win.el.style.clipPath ?? '', '');
    assert.equal(win.el.style.visibility ?? '', '');
    const punch = win.punchMesh;
    assert.ok(punch?.isMesh, 'a placed window owns a punch-through mesh');
    assert.equal(punch.parent, scene);
    assert.equal(punch.visible, true);
    assert.equal(punch.material.blending, THREE.NoBlending);
    assert.equal(punch.material.opacity, 0);
    assert.equal(punch.material.transparent, false);
    assert.equal(punch.material.depthWrite, true);
    assert.equal(punch.material.depthTest, true);
    assert.equal(punch.castShadow, false);
    assert.equal(punch.receiveShadow, false);
    assert.equal(punch.layers.mask, 1 << PLACED_WINDOW_PUNCH_LAYER,
        'punches render only for the main camera, never in probe/preview captures');
    punch.geometry.computeBoundingBox();
    const bounds = punch.geometry.boundingBox;
    assert.ok(Math.abs((bounds.max.x - bounds.min.x) - 260) < 1e-6,
        'the punch silhouette matches the window pixel width');
    assert.ok(Math.abs((bounds.max.y - bounds.min.y) - 180) < 1e-6,
        'the punch silhouette matches the window pixel height');
    assert.ok(Math.abs(punch.scale.x - WINDOW_WORLD_SCALE) < 1e-9);
    assert.deepEqual(manager.placedWindowOcclusionCandidates, [occluder],
        'the punch mesh never becomes an input occluder for its own window');

    const coveredPoint = project(new THREE.Vector3(0.6, 0, 0));
    const visiblePoint = project(new THREE.Vector3(-0.9, 0, 0));
    assert.equal(manager._hitTestPlacedWindowAtScreen(visiblePoint.x, visiblePoint.y)?.win, win,
        'visible window pixels keep their interactivity');
    assert.equal(manager._hitTestPlacedWindowAtScreen(coveredPoint.x, coveredPoint.y), null,
        'pixels behind foreground geometry route input to the world');

    occluderMaterial.transparent = true;
    occluderMaterial.opacity = 0;
    assert.equal(manager._hitTestPlacedWindowAtScreen(coveredPoint.x, coveredPoint.y)?.win, win,
        'a fully transparent occluder neither hides the window nor eats its input');

    occluderMaterial.transparent = false;
    occluderMaterial.opacity = 1;
    occluder.geometry.dispose();
    occluder.geometry = new THREE.BoxGeometry(10, 10, 0.5);
    manager.onUpdate(0.3);
    assert.equal(manager._hitTestPlacedWindowAtScreen(640, 360), null,
        'a fully covered window stops receiving input');
    assert.equal(win.el.style.visibility ?? '', '',
        'full cover needs no CSS hiding: the punched hole is simply overdrawn');

    manager._restoreTo2D(win);
    assert.equal(win.punchMesh, null);
    assert.equal(punch.parent, null,
        'retracting a window removes its punch mesh from the scene');

    t.after(() => {
        occluder.geometry.dispose();
        occluderMaterial.dispose();
    });
});

test('point renderers in front of punched DOM keep input with the world', (t) => {
    const { grid, manager } = createHarness(t);
    const parts = createPunchHarnessScene();
    parts.scene.remove(parts.occluder);
    installPunchHarness(grid, manager, parts);

    const particleGeometry = new THREE.BufferGeometry();
    // The inherited scale places this shader-sized particle at world
    // (0.01, 0, 2). THREE.Points.raycast does not account for that inherited
    // scale or for the live aSize shader footprint.
    particleGeometry.setAttribute(
        'position',
        new THREE.Float32BufferAttribute([1, 0, 200], 3)
    );
    particleGeometry.setAttribute('aSize', new THREE.Float32BufferAttribute([0.08], 1));
    particleGeometry.setAttribute('aAlpha', new THREE.Float32BufferAttribute([1], 1));
    particleGeometry.setDrawRange(0, 1);
    const particleMaterial = new THREE.ShaderMaterial({ transparent: true });
    const particles = new THREE.Points(particleGeometry, particleMaterial);
    particles.name = 'grid-particle-effect:placed-dom-input-test';
    let particleRaycasts = 0;
    const originalParticleRaycast = particles.raycast.bind(particles);
    particles.raycast = (...args) => {
        particleRaycasts++;
        return originalParticleRaycast(...args);
    };
    const scaledParent = new THREE.Group();
    scaledParent.scale.setScalar(0.01);
    scaledParent.add(particles);
    parts.scene.add(scaledParent);

    const pointGeometry = new THREE.BufferGeometry();
    pointGeometry.setAttribute(
        'position',
        new THREE.Float32BufferAttribute([-0.4, 0, 2], 3)
    );
    const pointMaterial = new THREE.PointsMaterial({ size: 0.05 });
    const points = new THREE.Points(pointGeometry, pointMaterial);
    parts.scene.add(points);

    const win = manager.create({ title: 'Point-backed input' });
    manager._attachTo3D(win, parts.entity);
    manager.onUpdate(0.3);

    assert.ok(manager.placedWindowOcclusionCandidates.includes(particles));
    assert.ok(manager.placedWindowOcclusionCandidates.includes(points));
    const particlePixel = parts.project(new THREE.Vector3(0.01, 0, 2));
    assert.equal(
        manager._hitTestPlacedWindowAtScreen(particlePixel.x, particlePixel.y),
        null,
        'a visible VFX particle routes clicks and wheel input back to the world'
    );
    assert.equal(particleRaycasts, 0,
        'shader-sized particles use screen projection instead of a world-threshold raycast');

    const pointPixel = parts.project(new THREE.Vector3(-0.4, 0, 2));
    assert.equal(
        manager._hitTestPlacedWindowAtScreen(pointPixel.x, pointPixel.y),
        null,
        'ordinary THREE.Points output also occludes punched DOM input'
    );

    particleGeometry.getAttribute('aAlpha').setX(0, 0);
    assert.equal(
        manager._hitTestPlacedWindowAtScreen(particlePixel.x, particlePixel.y)?.win,
        win,
        'a particle discarded by live aAlpha leaves the DOM interactive'
    );

    t.after(() => {
        particleGeometry.dispose();
        particleMaterial.dispose();
        pointGeometry.dispose();
        pointMaterial.dispose();
        parts.occluder.geometry.dispose();
        parts.occluderMaterial.dispose();
    });
});

test('Gaussian sources occlude punched DOM input without raycasting the shared draw pass', (t) => {
    const { grid, manager } = createHarness(t);
    const parts = createPunchHarnessScene();
    parts.scene.remove(parts.occluder);
    installPunchHarness(grid, manager, parts);

    const source = new THREE.Object3D();
    source.userData.gridGaussianSplat = { format: 'spz' };
    source.opacity = 1;
    source.raycast = (raycaster, hits) => {
        hits.push({
            distance: 3,
            point: raycaster.ray.at(3, new THREE.Vector3()),
            object: source
        });
    };
    parts.scene.add(source);

    const sharedGeometry = new THREE.PlaneGeometry();
    const sharedMaterial = new THREE.MeshBasicMaterial();
    const sharedRenderer = new THREE.Mesh(sharedGeometry, sharedMaterial);
    sharedRenderer.userData.gridGaussianSplatRenderer = true;
    parts.scene.add(sharedRenderer);

    const win = manager.create({ title: 'Splat-backed input' });
    manager._attachTo3D(win, parts.entity);
    manager.onUpdate(0.3);

    assert.ok(manager.placedWindowOcclusionCandidates.includes(source));
    assert.equal(manager.placedWindowOcclusionCandidates.includes(sharedRenderer), false,
        'Spark\'s full-screen draw mesh is not itself world geometry');
    const center = parts.project(new THREE.Vector3());
    assert.equal(manager._hitTestPlacedWindowAtScreen(center.x, center.y), null,
        'a raycastable splat in front of the window keeps input with the world');

    source.opacity = 0;
    assert.equal(manager._hitTestPlacedWindowAtScreen(center.x, center.y)?.win, win,
        'a model-wide hidden splat leaves the punched DOM interactive');

    t.after(() => {
        sharedGeometry.dispose();
        sharedMaterial.dispose();
        parts.occluder.geometry.dispose();
        parts.occluderMaterial.dispose();
    });
});

test('a touch click finds the control below the restored scene canvas', (t) => {
    const { document, manager } = createHarness(t);
    const canvas = manager.fallbackCanvas = document.createElement('canvas');
    const button = document.createElement('button');
    const win = manager.create({ title: 'Touch target', content: button });
    const layer = document.createElement('div');
    document.createElement('div').appendChild(layer);
    layer.appendChild(win.el);
    canvas.style.pointerEvents = 'auto';
    document.elementFromPoint = () => canvas.style.pointerEvents === 'none' ? button : canvas;
    const probe = () => manager._elementAtPlacedWindowPoint(win.el, 30, 40, 200, 120);
    assert.equal(probe(), button);
    assert.equal(canvas.style.pointerEvents, 'auto');
    document.elementFromPoint = () => { throw new Error('probe failed'); };
    assert.throws(probe, /probe failed/);
    assert.equal(canvas.style.pointerEvents, 'auto');
});

test('WebKit stacks by camera depth without moving guests and culls only single-sided backs', (t) => {
    const { document } = createHarness(t);
    window.navigator = { userAgent: 'AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1' };
    for (const camera of [
        new THREE.PerspectiveCamera(60, 1, 0.1, 100),
        new THREE.OrthographicCamera(-4, 4, 4, -4, 0.1, 100)
    ]) {
        const renderer = createWindowRenderer();
        renderer.setSize(800, 800);
        const scene = new THREE.Scene();
        camera.rotation.y = Math.PI;
        camera.updateMatrixWorld();
        const add = (z) => {
            const plane = new THREE.Object3D();
            plane.element = document.createElement('div');
            plane.element.style.backfaceVisibility = 'hidden';
            plane.position.z = z;
            plane.rotation.y = Math.PI;
            scene.add(plane);
            return plane;
        };
        const first = add(2);
        const second = add(5);
        const draw = () => {
            scene.updateMatrixWorld();
            renderer.render(scene, camera);
        };
        draw();
        const a = first.element.style;
        const b = second.element.style;
        assert.ok(Number(a.zIndex) > Number(b.zIndex));
        first.element.parentNode.appendChild = () => assert.fail('reordering must not remount a guest');
        second.position.z = 1;
        draw();
        assert.ok(Number(b.zIndex) > Number(a.zIndex));
        second.rotation.y = 0;
        draw();
        assert.equal(b.display, 'none');
        assert.equal(a.display, '');
        second.element.style.backfaceVisibility = 'visible';
        draw();
        assert.equal(b.display, '');
        assert.ok(Number(b.zIndex) > Number(a.zIndex));
    }
});

test('WebKit plane corners match the 3D window through perspective and orthographic cameras', (t) => {
    const { document } = createHarness(t);
    window.navigator = { userAgent: 'AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1' };
    const renderer = createWindowRenderer();
    renderer.setSize(768, 1024);
    const scene = new THREE.Scene();
    const plane = new THREE.Object3D();
    plane.element = document.createElement('div');
    scene.add(plane);
    plane.position.set(1, -0.4, -8);
    plane.rotation.set(0.5, -0.3, 0.1);
    plane.scale.setScalar(0.01);
    plane.updateMatrixWorld();
    for (const camera of [
        new THREE.PerspectiveCamera(60, 768 / 1024, 0.1, 100),
        new THREE.OrthographicCamera(-3, 3, 4, -4, 0.1, 100)
    ]) {
        camera.position.set(0.5, 0.3, 1);
        camera.updateMatrixWorld();
        renderer.render(scene, camera);
        assert.ok(renderer.domElement.contains(plane.element));
        assert.equal(plane.element.style.left, '50%');
        assert.equal(plane.element.style.top, '50%');
        const css = plane.element.style.transform;
        const values = css.split('matrix3d(')[1].slice(0, -1).split(',').map(Number);
        assert.equal(values[15], 1);
        const matrix = new THREE.Matrix4().fromArray(values);
        camera.layers.set(1);
        renderer.render(scene, camera);
        assert.equal(plane.element.style.display, 'none');
        for (const x of [-175, 175]) for (const y of [-220, 220]) {
            const expected = new THREE.Vector3(x, -y, 0).applyMatrix4(plane.matrixWorld).project(camera);
            const actual = new THREE.Vector3(x, y, 0).applyMatrix4(matrix);
            assert.ok(Math.abs(actual.x - expected.x * 384) < 1e-8);
            assert.ok(Math.abs(actual.y + expected.y * 512) < 1e-8);
        }
    }
});

test('the canvas yields native pointer events over visible window pixels only', (t) => {
    const { grid, manager } = createHarness(t);
    const parts = createPunchHarnessScene();
    const { occluder, entity, canvas, project } = parts;
    installPunchHarness(grid, manager, parts);
    const win = manager.create({ title: 'Hover target' });
    manager._attachTo3D(win, entity);
    manager.onUpdate(0.3);

    const coveredPoint = project(new THREE.Vector3(0.6, 0, 0));
    const visiblePoint = project(new THREE.Vector3(-0.9, 0, 0));
    manager._updatePlacedWindowHover(visiblePoint.x, visiblePoint.y);
    assert.equal(canvas.style.pointerEvents, 'none',
        'native DOM input reaches the window stacked under the transparent canvas');
    manager._updatePlacedWindowHover(coveredPoint.x, coveredPoint.y);
    assert.equal(canvas.style.pointerEvents, '',
        'covered pixels give input back to the world');
    manager._updatePlacedWindowHover(visiblePoint.x, visiblePoint.y);
    assert.equal(canvas.style.pointerEvents, 'none');

    // The world can change under a stationary pointer; the per-frame sync
    // must re-route input without any pointer movement.
    occluder.geometry.dispose();
    occluder.geometry = new THREE.BoxGeometry(10, 10, 0.5);
    manager.onUpdate(0.3);
    assert.equal(canvas.style.pointerEvents, '',
        'a world change under a stationary pointer restores canvas input');

    occluder.geometry.dispose();
    occluder.geometry = new THREE.BoxGeometry(0.8, 2, 0.5);
    manager.onUpdate(0.3);
    assert.equal(canvas.style.pointerEvents, 'none');

    // A touch gesture ends with the pointer ceasing to exist; its parked
    // coordinate must not freeze the canvas at pointer-events:none.
    manager._updatePlacedWindowHover(visiblePoint.x, visiblePoint.y);
    assert.equal(canvas.style.pointerEvents, 'none');
    manager._handlePlacedWindowGlobalEvent('pointerup', {
        pointerType: 'touch',
        clientX: visiblePoint.x,
        clientY: visiblePoint.y,
        target: {}
    });
    assert.equal(canvas.style.pointerEvents, '',
        'a finished touch pointer releases the canvas for the next world tap');

    // While suppression is active, a Chromium transformed-DOM miss lands the
    // event on the page itself; the forwarding backstop must still run.
    manager._updatePlacedWindowHover(visiblePoint.x, visiblePoint.y);
    let forwarded = 0;
    const originalForward = manager._forwardPlacedWindowCanvasEvent.bind(manager);
    manager._forwardPlacedWindowCanvasEvent = (event) => { forwarded++; return originalForward(event); };
    manager._handlePlacedWindowGlobalEvent('mousedown', {
        clientX: visiblePoint.x,
        clientY: visiblePoint.y,
        target: document.body
    });
    assert.equal(forwarded, 1,
        'fall-through events reach the backstop while the canvas is suppressed');
    manager._handlePlacedWindowGlobalEvent('mousedown', {
        clientX: visiblePoint.x,
        clientY: visiblePoint.y,
        target: { unrelated: true }
    });
    assert.equal(forwarded, 1,
        'events targeting unrelated DOM are left alone');

    // A pointerup that never reaches the canvas (pointer capture, release
    // over other DOM) still clears the active press record.
    manager.activeFallbackTarget = { win: null, target: {}, localX: 0, localY: 0 };
    manager._handlePlacedWindowGlobalEvent('pointerup', { pointerType: 'mouse', target: {} });
    assert.equal(manager.activeFallbackTarget, null,
        'stale press records cannot reroute the next world click into a window');

    manager.destroy();
    assert.equal(canvas.style.pointerEvents, '',
        'destroying the manager restores the canvas pointer-events style');

    t.after(() => {
        occluder.geometry.dispose();
    });
});

test('blur and page hiding clear stale placed-DOM input routes', (t) => {
    const { document, grid, manager } = createHarness(t);
    const parts = createPunchHarnessScene();
    installPunchHarness(grid, manager, parts);
    parts.scene.remove(parts.occluder);
    const win = manager.create({ title: 'Route cleanup' });
    manager._attachTo3D(win, parts.entity);
    manager.onUpdate(0.3);
    const point = parts.project(new THREE.Vector3());

    manager._updatePlacedWindowHover(point.x, point.y);
    manager.activeFallbackTarget = { win, element: win.el, target: win.el };
    assert.equal(parts.canvas.style.pointerEvents, 'none');
    manager._onWindowBlur();
    assert.equal(manager.activeFallbackTarget, null);
    assert.deepEqual(manager.placedWindowPointer, { x: null, y: null });
    assert.equal(parts.canvas.style.pointerEvents, '');

    manager._updatePlacedWindowHover(point.x, point.y);
    manager.activeFallbackTarget = { win, element: win.el, target: win.el };
    document.hidden = true;
    manager._onVisibilityChange();
    assert.equal(manager.activeFallbackTarget, null);
    assert.equal(parts.canvas.style.pointerEvents, '');
});

test('disabled, hidden, and detached targets clear active fallback routes immediately', (t) => {
    const { document, grid, manager } = createHarness(t);
    const parts = createPunchHarnessScene();
    installPunchHarness(grid, manager, parts);
    parts.scene.remove(parts.occluder);
    const element = document.createElement('div');
    element.style.width = '960px';
    element.style.height = '540px';
    const anchor = new THREE.Object3D();
    anchor.scale.set(1.6 / 960, 0.9 / 540, 1.6 / 960);
    const surface = manager.createWorldSurface({
        element,
        anchor,
        interactive: true,
        compositingMode: 'opaque-punch'
    });
    manager.onUpdate(0.3);
    const point = parts.project(new THREE.Vector3());

    manager._updatePlacedWindowHover(point.x, point.y);
    manager.activeFallbackTarget = { surface, element, target: element };
    assert.equal(parts.canvas.style.pointerEvents, 'none');
    surface.setInteractive(false);
    assert.equal(manager.activeFallbackTarget, null);
    assert.equal(parts.canvas.style.pointerEvents, '',
        'disabling a pressed surface restores world input without waiting for pointerup');

    surface.setInteractive(true);
    manager.activeFallbackTarget = { surface, element, target: element };
    anchor.visible = false;
    manager.onUpdate(0.016);
    assert.equal(manager.activeFallbackTarget, null,
        'hierarchy visibility changes invalidate an in-flight surface route');

    const win = manager.create({ title: 'Detach route' });
    manager._attachTo3D(win, parts.entity);
    manager.activeFallbackTarget = { win, element: win.el, target: win.el };
    manager._restoreTo2D(win);
    assert.equal(manager.activeFallbackTarget, null,
        'retracting a window cannot retain a route to its former world DOM');
});

test('alpha-safe post-processing keeps window occlusion while legacy compositing and XR overlay', (t) => {
    const { grid, manager } = createHarness(t);
    const parts = createPunchHarnessScene();
    const { entity, project } = parts;
    let compositing = false;
    let preservesAlpha = true;
    const xr = { isPresenting: false };
    parts.canvas.xr = undefined;
    installPunchHarness(grid, manager, parts, {
        postProcessManager: {
            isCompositing: () => compositing,
            preservesPlacedDomAlpha: () => preservesAlpha
        }
    });
    const baseGet = grid.modules.get;
    grid.modules.get = (id) => {
        const module = baseGet(id);
        if (id === 'core.scene' && module) module.renderer.xr = xr;
        return module;
    };
    const win = manager.create({ title: 'Layer mode' });
    manager._attachTo3D(win, entity);
    const surfaceElement = document.createElement('div');
    surfaceElement.style.width = '960px';
    surfaceElement.style.height = '540px';
    const surfaceAnchor = new THREE.Object3D();
    surfaceAnchor.position.set(3, 0, 0);
    surfaceAnchor.scale.setScalar(1.6 / 960);
    surfaceAnchor.updateMatrixWorld(true);
    const surface = manager.createWorldSurface({
        element: surfaceElement,
        anchor: surfaceAnchor,
        interactive: true,
        compositingMode: 'opaque-punch'
    });
    manager.onUpdate(0.3);

    assert.equal(manager.windowLayerMode, 'behind');
    assert.equal(win.punchMesh.visible, true);
    assert.equal(surface.punchMesh.visible, true);
    const coveredPoint = project(new THREE.Vector3(0.6, 0, 0));
    assert.equal(manager._hitTestPlacedWindowAtScreen(coveredPoint.x, coveredPoint.y), null);

    compositing = true;
    manager.onUpdate(0.016);
    assert.equal(manager.windowLayerMode, 'behind',
        'the core composer advertises and preserves punched coverage');
    assert.notEqual(manager.cssUnderlayRenderer.domElement.style.zIndex, '4',
        'alpha-safe compositing never raises the DOM layer above WebGL');
    assert.equal(win.punchMesh.visible, true);
    assert.equal(surface.punchMesh.visible, true);
    assert.equal(manager._hitTestPlacedWindowAtScreen(coveredPoint.x, coveredPoint.y), null,
        'world geometry still occludes a placed window while effects are active');

    preservesAlpha = false;
    manager.onUpdate(0.016);
    assert.equal(manager.windowLayerMode, 'overlay');
    assert.equal(manager.cssUnderlayRenderer.domElement.style.zIndex, '4',
        'an unknown or legacy composer keeps the conservative overlay fallback');
    assert.equal(win.punchMesh.visible, false,
        'no hole is punched while the composer may discard destination alpha');
    assert.equal(surface.punchMesh.visible, false,
        'surface punches pause with window punches in overlay mode');
    assert.equal(manager._hitTestPlacedWindowAtScreen(coveredPoint.x, coveredPoint.y)?.win, win,
        'overlay-mode windows draw unoccluded, so their whole surface stays interactive');

    compositing = false;
    xr.isPresenting = true;
    manager.onUpdate(0.016);
    assert.equal(manager.windowLayerMode, 'overlay',
        'WebXR presentation also keeps the window layer above the canvas');

    xr.isPresenting = false;
    manager.onUpdate(0.016);
    assert.equal(manager.windowLayerMode, 'behind');
    assert.equal(manager.cssUnderlayRenderer.domElement.style.zIndex, '1',
        'behind mode keeps the underlay at a positive z under the raised canvas (negative z would defeat Chromium hit testing)');
    assert.equal(win.punchMesh.visible, true);
    assert.equal(surface.punchMesh.visible, true);
});

test('punch meshes track window size and keep the rounded chrome silhouette', (t) => {
    const { grid, manager } = createHarness(t);
    const parts = createPunchHarnessScene();
    const { entity } = parts;
    installPunchHarness(grid, manager, parts);
    const win = manager.create({ title: 'Resize me' });
    manager._attachTo3D(win, entity);
    manager.onUpdate(0.3);

    const punch = win.punchMesh;
    assert.ok(punch.geometry.getAttribute('position').count > 4,
        'rounded corners give the silhouette more vertices than a plain quad');

    const firstGeometry = punch.geometry;
    entity.data.width = 320;
    manager.onUpdate(0.016);
    assert.notEqual(win.punchMesh.geometry, firstGeometry,
        'a resized window rebuilds its punch silhouette');
    win.punchMesh.geometry.computeBoundingBox();
    const bounds = win.punchMesh.geometry.boundingBox;
    assert.ok(Math.abs((bounds.max.x - bounds.min.x) - 320) < 1e-6);
    assert.deepEqual(win.punchSize, { width: 320, height: 180 });

    const second = manager.create({ title: 'Shares material' });
    const secondEntity = {
        ...entity,
        id: 'second-window',
        data: { width: 120, height: 90, visible: true },
        position: new THREE.Vector3(3, 0, 0),
        rotation: new THREE.Euler(),
        scale: new THREE.Vector3(1, 1, 1)
    };
    const firstModulesGet = grid.modules.get;
    grid.modules.get = (id) => {
        if (id === 'core.entities') {
            return {
                api: {
                    get: (entityId) => {
                        if (entityId === entity.id) return entity;
                        if (entityId === secondEntity.id) return secondEntity;
                        return null;
                    }
                }
            };
        }
        return firstModulesGet(id);
    };
    manager._attachTo3D(second, secondEntity);
    manager.onUpdate(0.016);
    assert.equal(second.punchMesh.material, win.punchMesh.material,
        'all punch meshes share one alpha-clearing material');
});

test('world surfaces punch only while explicitly opted into opaque compositing', (t) => {
    const { document, grid, manager } = createHarness(t);
    const parts = createPunchHarnessScene();
    const { canvas, project } = parts;
    installPunchHarness(grid, manager, parts);

    const element = document.createElement('div');
    element.style.width = '960px';
    element.style.height = '540px';
    element.style.opacity = '0.5';
    const anchor = new THREE.Object3D();
    anchor.scale.set(1.6 / 960, 0.9 / 540, 1.6 / 960);
    anchor.updateMatrixWorld(true);
    const surface = manager.createWorldSurface({ element, anchor, interactive: true });

    manager.onUpdate(0.3);
    assert.equal(surface.compositingMode, 'overlay');
    assert.equal(surface.cssObj.parent, manager.cssScene);
    assert.equal(surface.punchMesh, null,
        'a translucent default surface leaves the WebGL scene intact');
    const visiblePoint = project(new THREE.Vector3(-0.7, 0, 0));
    manager._updatePlacedWindowHover(visiblePoint.x, visiblePoint.y);
    assert.equal(canvas.style.pointerEvents ?? '', '',
        'overlay surfaces rely on native DOM routing instead of yielding the canvas');

    assert.equal(surface.setCompositingMode('opaque-punch'), true);
    manager.onUpdate(0.3);
    assert.equal(surface.compositingMode, 'opaque-punch');
    assert.equal(surface.cssObj.parent, manager.cssUnderlayScene);
    const firstPunch = surface.punchMesh;
    assert.ok(firstPunch?.isMesh);
    let geometryDisposals = 0;
    firstPunch.geometry.addEventListener('dispose', () => { geometryDisposals++; });
    manager._updatePlacedWindowHover(visiblePoint.x, visiblePoint.y);
    assert.equal(canvas.style.pointerEvents, 'none');
    manager.activeFallbackTarget = { surface, element, target: element };

    assert.equal(surface.setCompositingMode('overlay'), true);
    assert.equal(surface.cssObj.parent, manager.cssScene);
    assert.equal(surface.punchMesh, null);
    assert.equal(firstPunch.parent, null);
    assert.equal(geometryDisposals, 1, 'leaving opaque-punch disposes its geometry once');
    assert.equal(manager.activeFallbackTarget, null,
        'mode migration clears any underlay forwarding target');
    assert.equal(canvas.style.pointerEvents, '',
        'mode migration immediately restores canvas input');

    surface.setCompositingMode('opaque-punch');
    const secondPunch = surface.punchMesh;
    assert.notEqual(secondPunch, firstPunch);
    assert.equal(surface.destroy(), true);
    assert.equal(secondPunch.parent, null);
    assert.equal(surface.setCompositingMode('opaque-punch'), false);
    assert.equal(surface.destroy(), false);
});

test('opaque world surfaces composite behind the canvas with their own punch meshes', (t) => {
    const { document, grid, manager } = createHarness(t);
    const parts = createPunchHarnessScene();
    const { scene, canvas, project } = parts;
    installPunchHarness(grid, manager, parts);

    const element = document.createElement('div');
    element.style.width = '960px';
    element.style.height = '540px';
    const anchor = new THREE.Object3D();
    anchor.scale.set(1.6 / 960, 0.9 / 540, 1.6 / 960);
    anchor.updateMatrixWorld(true);
    const surface = manager.createWorldSurface({
        element,
        anchor,
        interactive: true,
        compositingMode: 'opaque-punch'
    });

    assert.equal(surface.cssObj.parent, manager.cssUnderlayScene,
        'surfaces share the placed-window underlay scene instead of a separate overlay');

    manager.onUpdate(0.3);
    const punch = surface.punchMesh;
    assert.ok(punch?.isMesh, 'a world surface owns a punch-through mesh');
    assert.equal(punch.parent, scene);
    assert.equal(punch.material.blending, THREE.NoBlending);
    assert.equal(punch.material.side, THREE.FrontSide,
        'single-sided surfaces keep real scene pixels behind their hidden backface');
    assert.equal(punch.layers.mask, 1 << PLACED_WINDOW_PUNCH_LAYER);
    assert.equal(punch.userData.gridPlacedWindowPunch, true);
    punch.geometry.computeBoundingBox();
    const bounds = punch.geometry.boundingBox;
    assert.ok(Math.abs((bounds.max.x - bounds.min.x) - 960) < 1e-6,
        'the punch silhouette is authored in element pixel units');
    assert.ok(Math.abs((bounds.max.y - bounds.min.y) - 540) < 1e-6);
    assert.deepEqual(punch.matrix.elements, anchor.matrixWorld.elements,
        'the punch adopts the anchor world matrix exactly like the CSS object');
    assert.ok(!manager.placedWindowOcclusionCandidates.includes(punch),
        'a surface punch never becomes an input occluder');

    surface.setDoubleSided(true);
    assert.equal(punch.material.side, THREE.DoubleSide,
        'double-sided surfaces reuse the shared double-sided punch material');
    surface.setDoubleSided(false);
    assert.equal(punch.material.side, THREE.FrontSide);

    const visiblePoint = project(new THREE.Vector3(-0.7, 0, 0));
    const coveredPoint = project(new THREE.Vector3(0.6, 0, 0));
    assert.equal(manager._hitTestPlacedWindowAtScreen(visiblePoint.x, visiblePoint.y)?.surface,
        surface, 'visible surface pixels are interactive');
    assert.equal(manager._hitTestPlacedWindowAtScreen(coveredPoint.x, coveredPoint.y), null,
        'geometry in front of a surface routes input to the world');

    manager._updatePlacedWindowHover(visiblePoint.x, visiblePoint.y);
    assert.equal(canvas.style.pointerEvents, 'none',
        'native DOM input reaches the surface stacked under the transparent canvas');
    manager._updatePlacedWindowHover(coveredPoint.x, coveredPoint.y);
    assert.equal(canvas.style.pointerEvents, '',
        'covered surface pixels give input back to the world');

    surface.setInteractive(false);
    assert.equal(manager._hitTestPlacedWindowAtScreen(visiblePoint.x, visiblePoint.y), null,
        'non-interactive surfaces never take pointer input');
    manager.onUpdate(0.016);
    assert.equal(surface.punchMesh.visible, true,
        'non-interactive surfaces still punch: occlusion is visual, not input');
    surface.setInteractive(true);

    anchor.rotation.y = Math.PI;
    anchor.updateMatrixWorld(true);
    manager.onUpdate(0.016);
    assert.equal(manager._hitTestPlacedWindowAtScreen(visiblePoint.x, visiblePoint.y), null,
        'the hidden backface of a single-sided surface leaves input with the world');
    surface.setDoubleSided(true);
    assert.equal(manager._hitTestPlacedWindowAtScreen(visiblePoint.x, visiblePoint.y)?.surface,
        surface, 'a double-sided surface stays interactive from behind');
    surface.setDoubleSided(false);
    anchor.rotation.y = 0;
    anchor.updateMatrixWorld(true);

    anchor.visible = false;
    manager.onUpdate(0.016);
    assert.equal(surface.punchMesh.visible, false,
        'hiding the anchor hierarchy hides the punch with the CSS surface');
    anchor.visible = true;
    manager.onUpdate(0.016);
    assert.equal(surface.punchMesh.visible, true);

    element.style.width = '480px';
    manager.onUpdate(0.016);
    surface.punchMesh.geometry.computeBoundingBox();
    const resized = surface.punchMesh.geometry.boundingBox;
    assert.ok(Math.abs((resized.max.x - resized.min.x) - 480) < 1e-6,
        'a resized element rebuilds its punch silhouette');

    const mesh = surface.punchMesh;
    surface.destroy();
    assert.equal(surface.punchMesh, null);
    assert.equal(mesh.parent, null,
        'destroying a surface removes its punch mesh from the WebGL scene');
});

test('single-sided punched surfaces use inverse-local camera z under shear', (t) => {
    const { document, grid, manager } = createHarness(t);
    const parts = createPunchHarnessScene();
    const { camera, project } = parts;
    installPunchHarness(grid, manager, parts);

    const element = document.createElement('div');
    element.style.width = '960px';
    element.style.height = '540px';
    const anchor = new THREE.Object3D();
    anchor.matrixAutoUpdate = false;
    // Local z is heavily sheared into world x. The third world-matrix column
    // is therefore not the surface normal and reports the wrong side for the
    // off-axis cameras below.
    anchor.matrix.set(
        1, 0, 10, 0,
        0, 1, 0, 0,
        0, 0, 1, 0,
        0, 0, 0, 1
    );
    anchor.updateMatrixWorld(true);
    const surface = manager.createWorldSurface({
        element,
        anchor,
        interactive: true,
        compositingMode: 'opaque-punch'
    });

    camera.position.set(-1, 0, 5);
    camera.lookAt(0, 0, 0);
    camera.updateMatrixWorld(true);
    manager.onUpdate(0.3);
    let center = project(new THREE.Vector3());
    assert.equal(manager._hitTestPlacedWindowAtScreen(center.x, center.y)?.surface, surface,
        'a camera with positive local z sees the front despite the sheared z column');

    camera.position.set(1, 0, -5);
    camera.lookAt(0, 0, 0);
    camera.updateMatrixWorld(true);
    manager.onUpdate(0.016);
    center = project(new THREE.Vector3());
    assert.equal(manager._hitTestPlacedWindowAtScreen(center.x, center.y), null,
        'a camera with negative local z cannot interact through the hidden backface');
    surface.setDoubleSided(true);
    assert.equal(manager._hitTestPlacedWindowAtScreen(center.x, center.y)?.surface, surface,
        'double-sided surfaces remain interactive from the same off-axis camera');
});

test('windows and world surfaces depth-sort against each other for input', (t) => {
    const { document, grid, manager } = createHarness(t);
    const parts = createPunchHarnessScene();
    const { entity, project } = parts;
    installPunchHarness(grid, manager, parts);

    const element = document.createElement('div');
    element.style.width = '960px';
    element.style.height = '540px';
    const anchor = new THREE.Object3D();
    anchor.scale.set(1.6 / 960, 0.9 / 540, 1.6 / 960);
    anchor.updateMatrixWorld(true);
    const surface = manager.createWorldSurface({
        element,
        anchor,
        interactive: true,
        compositingMode: 'opaque-punch'
    });

    // The placed window sits between the camera and the surface plane.
    entity.position.set(0, 0, 3);
    const win = manager.create({ title: 'Nearer window' });
    manager._attachTo3D(win, entity);
    manager.onUpdate(0.3);

    const center = project(new THREE.Vector3(0, 0, 3));
    assert.equal(manager._hitTestPlacedWindowAtScreen(center.x, center.y)?.win, win,
        'the nearer placed window takes input where it overlaps a surface');

    manager._restoreTo2D(win);
    manager.onUpdate(0.016);
    assert.equal(manager._hitTestPlacedWindowAtScreen(center.x, center.y)?.surface, surface,
        'retracting the window returns the overlapped input to the surface');
});

test('placed-window occlusion respects face materials and transformed cutout alpha', (t) => {
    const { manager } = createHarness(t);
    const texture = new THREE.DataTexture(
        new Uint8Array([
            255, 255, 255, 0,
            255, 255, 255, 255
        ]),
        2,
        1,
        THREE.RGBAFormat,
        THREE.UnsignedByteType
    );
    texture.flipY = false;
    texture.needsUpdate = true;
    const alphaMap = new THREE.DataTexture(
        new Uint8Array([
            255, 0, 255, 255,
            255, 255, 255, 255
        ]),
        2,
        1,
        THREE.RGBAFormat,
        THREE.UnsignedByteType
    );
    alphaMap.flipY = false;
    alphaMap.needsUpdate = true;
    const opaqueMaterial = new THREE.MeshBasicMaterial();
    const cutoutMaterial = new THREE.MeshBasicMaterial({
        map: texture,
        transparent: true,
        alphaTest: 0.001
    });
    const geometry = new THREE.PlaneGeometry();
    const mesh = new THREE.Mesh(geometry, [opaqueMaterial, cutoutMaterial]);
    const hit = {
        object: mesh,
        face: { materialIndex: 1 },
        uv: new THREE.Vector2(0.25, 0.5)
    };

    assert.equal(manager._isPlacedWindowOccludingHit(hit), false,
        'the transparent texel on the hit face leaves the window visible');
    hit.uv.x = 0.75;
    assert.equal(manager._isPlacedWindowOccludingHit(hit), true,
        'an opaque color-map texel still occludes');

    hit.uv.x = 0.25;
    texture.offset.x = 0.5;
    assert.equal(manager._isPlacedWindowOccludingHit(hit), true,
        'the color-map UV transform is applied before sampling');

    texture.offset.x = 0;
    cutoutMaterial.map = null;
    cutoutMaterial.alphaMap = alphaMap;
    assert.equal(manager._isPlacedWindowOccludingHit(hit), false,
        'Three alpha-map green-channel transparency participates in occlusion');
    hit.uv.x = 0.75;
    assert.equal(manager._isPlacedWindowOccludingHit(hit), true,
        'an opaque alpha-map green channel still occludes');
    hit.uv.x = 0.25;
    alphaMap.offset.x = 0.5;
    assert.equal(manager._isPlacedWindowOccludingHit(hit), true,
        'the alpha map applies its own UV transform');

    t.after(() => {
        geometry.dispose();
        opaqueMaterial.dispose();
        cutoutMaterial.dispose();
        texture.dispose();
        alphaMap.dispose();
    });
});

test('placed-window plane hit testing stays stable inside the camera near plane and edge-on', (t) => {
    const { grid, manager } = createHarness(t);
    const camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 100);
    camera.position.set(0, 0, 0.05);
    camera.lookAt(0, 0, 0);
    camera.updateMatrixWorld(true);
    const canvas = {
        addEventListener() {},
        removeEventListener() {},
        getBoundingClientRect() {
            return { left: 0, top: 0, width: 1280, height: 720 };
        }
    };
    const entity = {
        id: 'fallback-window',
        data: { width: 260, height: 180, visible: true },
        mesh: { visible: true },
        position: new THREE.Vector3(),
        rotation: new THREE.Euler(),
        scale: new THREE.Vector3(1, 1, 1)
    };
    grid.modules.get = (id) => {
        if (id === 'core.scene') {
            return { scene: new THREE.Scene(), camera, renderer: { domElement: canvas } };
        }
        if (id === 'core.entities') {
            return { api: { get: (entityId) => entityId === entity.id ? entity : null } };
        }
        if (id === 'core.spaces') return { api: { getActiveEntityIds: () => null } };
        return null;
    };
    manager._ensureCss3d = () => {
        manager.cssScene ||= new THREE.Scene();
        manager.cssRenderer ||= { render() {}, domElement: { remove() {} } };
    };
    const win = manager.create({ title: 'Fallback target' });
    manager._attachTo3D(win, entity);
    manager.onUpdate(0.1);

    const closeHit = manager._hitTestPlacedWindowAtScreen(640, 360);
    assert.equal(closeHit?.win, win,
        'the interaction ray does not inherit the render camera near clipping plane');
    assert.ok(Math.abs(closeHit.localX - 130) < 1e-6);
    assert.ok(Math.abs(closeHit.localY - 90) < 1e-6);

    camera.position.set(0, 0, 5);
    camera.lookAt(0, 0, 0);
    camera.updateMatrixWorld(true);
    entity.rotation.y = THREE.MathUtils.degToRad(82);
    manager.onUpdate(0.1);
    const edgeHit = manager._hitTestPlacedWindowAtScreen(640, 360);
    assert.equal(edgeHit?.win, win,
        'world-plane math remains precise when transformed DOM hit testing is grazing-angle fragile');
});

test('closing a window during async placement removes the late anchor', async (t) => {
    const { grid, manager } = createHarness(t);
    const win = manager.create({
        title: 'Preview',
        kind: 'file-viewer',
        params: { entityId: 'file-1' }
    });
    win.el.getBoundingClientRect = () => ({ width: 480, height: 520 });

    let finishSpawn;
    const removed = [];
    const camera = new THREE.PerspectiveCamera();
    camera.position.set(0, 2, 5);
    camera.lookAt(0, 1, 0);
    camera.updateMatrixWorld(true);
    const entities = {
        api: {
            spawn: async () => await new Promise((resolve) => { finishSpawn = resolve; }),
            remove: (id) => { removed.push(id); return true; }
        }
    };
    grid.modules.get = (id) => {
        if (id === 'core.scene') return { camera };
        if (id === 'core.entities') return entities;
        if (id === 'core.ui') return { api: { showNotification() {} } };
        return null;
    };

    const placement = manager._toggle3D(win);
    win.close();
    finishSpawn({ id: 'late-window-anchor' });
    await placement;

    assert.deepEqual(removed, ['late-window-anchor']);
    assert.equal(manager.windows.has(win), false);
    assert.equal(win.entityId, null);
});

test('managed window disposal hooks run exactly once on terminal teardown', (t) => {
    const { manager } = createHarness(t);
    let closed = 0;
    const first = manager.create({
        title: 'Disposable',
        onDispose: () => { closed++; }
    });

    first.close();
    first.close();
    assert.equal(closed, 1);
    assert.equal(manager.windows.has(first), false);

    const originalWarn = console.warn;
    let warnings = 0;
    console.warn = () => { warnings++; };
    try {
        const throwing = manager.create({
            title: 'Throwing disposer',
            onDispose: () => { throw new Error('cleanup failed'); }
        });
        throwing.close();
        assert.equal(manager.windows.has(throwing), false);
        assert.equal(throwing.el.parentNode, null);
        assert.equal(warnings, 1);
    } finally {
        console.warn = originalWarn;
    }

    let destroyed = 0;
    manager.create({
        title: 'Manager-owned',
        onDispose: () => { destroyed++; }
    });
    manager.destroy();
    assert.equal(destroyed, 1);
});

test('managed windows notify producers when moving between desktop and world', (t) => {
    const { manager } = createHarness(t);
    const placements = [];
    const win = manager.create({
        title: 'Chat',
        onPlacementChange: (placement, handle) => {
            placements.push([placement, handle === win]);
        }
    });
    const entity = {
        id: 'chat-anchor',
        data: {},
        mesh: { visible: true },
        position: new THREE.Vector3(),
        rotation: new THREE.Euler(),
        scale: new THREE.Vector3(1, 1, 1)
    };
    manager._ensureCss3d = () => {
        manager.cssScene ||= { add() {}, remove() {} };
    };

    manager._attachTo3D(win, entity);
    manager._restoreTo2D(win);

    assert.deepEqual(placements, [
        ['world', true],
        ['desktop', true]
    ]);
});

test('undo reattaches an owned public window to its original live content', (t) => {
    const { document, grid, manager } = createHarness(t);
    const owner = 'owner-key';
    const params = {
        version: 1,
        shareId: 'share_1234567890abcdef',
        generation: 'generation_1234567890abcdef'
    };
    const entity = {
        id: 'shared-browser-anchor',
        type: 'core:window',
        data: {
            owner,
            kind: 'core.browser:shared',
            params,
            width: 800,
            height: 600
        },
        mesh: { visible: true },
        position: new THREE.Vector3(),
        rotation: new THREE.Euler(),
        scale: new THREE.Vector3(1, 1, 1)
    };
    grid.modules.get = (id) => {
        if (id === 'core.users') {
            return { api: { getCurrentUser: () => ({ publicKey: owner }) } };
        }
        return null;
    };
    manager._ensureCss3d = () => {
        manager.cssScene ||= { add() {}, remove() {} };
    };
    let rebuilt = 0;
    manager.registerKind('core.browser:shared', () => {
        rebuilt += 1;
        return {
            title: 'Replacement',
            content: document.createElement('div')
        };
    });
    const liveContent = document.createElement('div');
    const win = manager.create({
        title: 'Shared Browser',
        content: liveContent,
        kind: 'core.browser:shared',
        params
    });
    win.ownsEntity = true;

    manager._attachTo3D(win, entity);
    manager._restoreTo2D(win);
    assert.equal(win.entityId, null);
    assert.equal(win.lastEntityId, entity.id);
    win.el.getBoundingClientRect = () => ({
        left: 120,
        top: 120,
        width: 420,
        height: 300
    });
    assert.equal(win.toggleMaximize(), true);
    assert.equal(win.setPrivatePlacement(true), true);
    assert.equal(win.isMaximized(), true);
    assert.equal(win.privatePlacement, true);

    manager._maybeAdopt({
        ...entity,
        data: structuredClone(entity.data),
        position: entity.position.clone(),
        rotation: entity.rotation.clone(),
        scale: entity.scale.clone()
    });

    assert.equal(rebuilt, 0, 'the kind builder is not asked for a blank replacement');
    assert.equal(manager.windows.size, 1);
    assert.equal(win.entityId, entity.id);
    assert.equal(win.body.contains(liveContent), true);
    assert.equal(win.isMaximized(), false);
    assert.equal(win.privatePlacement, false);
    assert.equal(win.el.style.width, '800px');
    assert.equal(win.el.style.height, '600px');
});

test('closing Space Map disposes its active component editor', (t) => {
    const { manager } = createHarness(t);
    const options = new SpaceMap(manager.grid, manager)._buildOptions();
    let disposed = 0;
    options.content._componentEditor = {
        destroy() { disposed++; }
    };

    const win = manager.create(options);
    win.close();

    assert.equal(disposed, 1);
    assert.equal(options.content._componentEditor, null);
});

test('manager teardown removes minimized chrome and its owned stylesheet', (t) => {
    const { document, manager } = createHarness(t);
    const win = manager.create({ title: 'Temporary' });
    win.minimize();

    manager.destroy();

    assert.equal(manager.windows.size, 0);
    assert.equal(manager.minimizedDock, null);
    assert.equal(document.getElementById('grid-window-styles'), null);
    assert.equal(document.body.children.length, 0);
});

test('desktop core reload restores independent windows and layout but excludes placed and unavailable kinds', t => {
    const { manager } = createHarness(t);
    const restoredStates = [];
    const create = manager.create.bind(manager);
    manager.create = options => {
        const win = create(options);
        win.el.getBoundingClientRect = () => ({ width: parseFloat(win.el.style.width) || options.width || 260, height: parseFloat(win.el.style.height) || options.height || 200 });
        return win;
    };
    manager.registerKind('test:resume', (params, context) => {
        restoredStates.push(context.reloadState);
        return { title: params.title };
    });
    const first = manager.create({ kind: 'test:resume', params: { title: 'one' }, x: 50, y: 60, width: 400, height: 300, captureReloadState: () => ({ tabs: ['https://example.com'] }) });
    const second = manager.create({ kind: 'test:resume', params: { title: 'two' }, x: 100, y: 120, width: 300, height: 200 });
    first.toggleMaximize();
    second.minimize();
    manager._applyFreeMinimizedPosition(second, { x: 420, y: 280 });
    const placed = manager.create({ kind: 'test:resume', params: { title: 'placed' } });
    placed.entityId = 'world-anchor';
    manager.create({ title: 'Unknown', kind: 'missing' });
    const session = manager.captureDesktopSession();
    assert.equal(session.length, 2);
    first.close(); second.close();
    manager.restoreDesktopSession([...session, { ...session[0], kind: 'missing' }]);
    const desktop = [...manager.windows].filter(win => win.kind === 'test:resume' && !win.entityId);
    assert.equal(desktop.length, 2);
    assert.deepEqual(restoredStates, [undefined, { tabs: ['https://example.com'] }]);
    const one = desktop.find(win => win.params.title === 'one');
    const two = desktop.find(win => win.params.title === 'two');
    assert.equal(one.isMaximized(), true);
    one.toggleMaximize();
    assert.equal(one.el.style.left, '50px');
    assert.equal(one.el.style.width, '400px');
    assert.equal(two.minimized, true);
    assert.deepEqual(two.minimizedFreePosition, { x: 420, y: 280 });
    assert.equal(two.minimizedEl.style.left, '420px');
    assert.equal(two.minimizedEl.style.top, '280px');
    assert.equal(two.minimizedEl.classList.contains('grid-window-minimized--free'), true);
    assert.equal([...manager.windows].filter(win => win.entityId === 'world-anchor').length, 1);
    manager.restoreDesktopSession(session);
    assert.equal([...manager.windows].filter(win => win.kind === 'test:resume' && !win.entityId).length, 2, 'already open boot windows are reused');
    assert.deepEqual(two.minimizedFreePosition, { x: 420, y: 280 });
    two.restore();
    const visibleSession = manager.captureDesktopSession();
    two.close();
    manager.restoreDesktopSession(visibleSession);
    const reopened = [...manager.windows].find(win => win.params?.title === 'two');
    assert.equal(reopened.minimized, false);
    reopened.minimize();
    assert.deepEqual(reopened.minimizedFreePosition, { x: 420, y: 280 }, 'visible windows retain where their minimized box was parked');
    for (const position of [undefined, null, { x: '420', y: 280 }, { x: 420, y: Infinity }]) {
        manager.restoreDesktopSession([{ ...session.find(record => record.params.title === 'two'), minimizedFreePosition: position }]);
        assert.equal(reopened.minimizedFreePosition, null, 'legacy or invalid positions return to the dock');
        assert.equal(reopened.minimizedEl.classList.contains('grid-window-minimized--free'), false);
    }
});
