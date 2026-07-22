import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { ConsoleManager } from '../src/modules/core/console/ConsoleManager.js';
import {
    InventoryWindow,
    LOCAL_FILE_MIME,
    canOpenLocalFileInSpace,
    localStorageTag,
    localStorageTags
} from '../src/modules/core/inventory/InventoryWindow.js';
import { InventoryManager } from '../src/modules/core/inventory/InventoryManager.js';
import { HelpMenu } from '../src/modules/core/ui/HelpMenu.js';
import { NetworkPanel } from '../src/modules/core/ui/NetworkPanel.js';
import { ObjectsMenu } from '../src/modules/core/ui/ObjectsMenu.js';
import { SpaceMap } from '../src/modules/core/ui/SpaceMap.js';
import sceneModule from '../src/modules/core/scene/index.js';
import {
    clampDesktopWindowPosition,
    PRIVATE_WINDOW_ANCHOR_KIND,
    WindowManager
} from '../src/modules/core/ui/WindowManager.js';
import { WorldInteractions } from '../src/modules/core/ui/WorldInteractions.js';
import { WindowEntity, WINDOW_WORLD_SCALE } from '../src/modules/core/entities/default/WindowEntity.js';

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

    removeChild(node) {
        const index = this.children.indexOf(node);
        if (index >= 0) this.children.splice(index, 1);
        node.parentNode = null;
        return node;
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
        this.hidden = false;
        this.visibilityState = 'visible';
        this.listeners = new Map();
    }

    createElement(tagName) {
        return new FakeElement(tagName, this);
    }

    addEventListener(type, listener) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push(listener);
    }

    removeEventListener(type, listener) {
        const listeners = this.listeners.get(type);
        if (!listeners) return;
        const index = listeners.indexOf(listener);
        if (index >= 0) listeners.splice(index, 1);
    }

    dispatch(type, overrides = {}) {
        const event = { type, target: this, ...overrides };
        for (const listener of [...(this.listeners.get(type) || [])]) listener(event);
        return event;
    }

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
}

function createHarness(t) {
    const previousDocument = globalThis.document;
    const previousWindow = globalThis.window;
    const previousElement = globalThis.Element;
    const document = new FakeDocument();
    const windowListeners = new Map();
    const window = {
        innerWidth: 1280,
        innerHeight: 720,
        addEventListener(type, listener) {
            if (!windowListeners.has(type)) windowListeners.set(type, []);
            windowListeners.get(type).push(listener);
        },
        removeEventListener(type, listener) {
            const listeners = windowListeners.get(type);
            if (!listeners) return;
            const index = listeners.indexOf(listener);
            if (index >= 0) listeners.splice(index, 1);
        },
        dispatch(type, overrides = {}) {
            const event = { type, target: window, ...overrides };
            for (const listener of [...(windowListeners.get(type) || [])]) listener(event);
            return event;
        }
    };
    globalThis.document = document;
    globalThis.window = window;
    globalThis.Element = FakeElement;

    const listeners = new Map();
    const grid = {
        modules: {
            get() { return null; },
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

function stubCss3d(manager) {
    manager.cssScene ||= new THREE.Scene();
    manager.portalCssScene ||= new THREE.Scene();
    manager.cssRenderer ||= { setSize() {}, render() {}, domElement: { remove() {} } };
    manager.portalCssRenderer ||= { setSize() {}, render() {}, domElement: { remove() {} } };
}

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

test('interactive world surfaces consume Chromium-misdirected wheel input without a placed window', (t) => {
    const { document, manager } = createHarness(t);
    manager._ensureCss3d = () => {
        stubCss3d(manager);
    };
    const frame = document.createElement('div');
    const iframe = document.createElement('iframe');
    frame.appendChild(iframe);
    const surface = manager.createWorldSurface({
        element: frame,
        anchor: new THREE.Object3D(),
        interactive: true
    });
    document.elementFromPoint = () => iframe;
    let prevented = 0;
    let stopped = 0;
    const wheel = () => manager._onGlobalWheel({
        clientX: 20,
        clientY: 20,
        deltaY: 100,
        preventDefault: () => { prevented += 1; },
        stopPropagation: () => { stopped += 1; }
    });

    wheel();

    assert.equal(prevented, 1);
    assert.equal(stopped, 1);

    surface.setInteractive(false);
    wheel();

    assert.equal(prevented, 1, 'non-interactive surfaces remain transparent to wheel input');
    assert.equal(stopped, 1, 'non-interactive surfaces do not block world input');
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
        stubCss3d(manager);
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
        stubCss3d(manager);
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
        stubCss3d(manager);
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

test('managed world surfaces follow Three.js anchors and clean up idempotently', (t) => {
    const { document, manager } = createHarness(t);
    // CSS3DRenderer itself needs a full browser DOM. The surface contract is
    // exercised here with the same Three.js scene object it manages at run
    // time, while leaving renderer construction to the browser/build checks.
    manager._ensureCss3d = () => {
        stubCss3d(manager);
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
    assert.equal(closeBtn.textContent, '✕');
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
        stubCss3d(manager);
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
        stubCss3d(manager);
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
        stubCss3d(manager);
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
        async placeLocalFileInWorld(file, position) {
            placements.push({ file, position });
            return { id: 'local-copy' };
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
    assert.deepEqual(JSON.parse(dragData.get(LOCAL_FILE_MIME)), {
        file: {
            hash: file.hash,
            name: file.name,
            size: file.size,
            mimeType: file.mimeType
        }
    });

    await inventory._dropLocalFileIntoWorld({
        clientX: 30,
        clientY: 50,
        dataTransfer
    });

    assert.deepEqual(placements, [{
        file: {
            hash: file.hash,
            name: file.name,
            size: file.size,
            mimeType: file.mimeType
        },
        position: { x: 3, y: 1, z: 5 }
    }]);
    assert.match(notifications[0], /Placed a copy of photo\.png/);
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
        ['Open in Space', 'Open External', 'Save to Disk']
    );
    await menus[0].items.find((item) => item.label === 'Open External').action();
    assert.deepEqual(externallyOpened, ['reference.png']);

    await inventory._openLocalFile(archive);
    assert.deepEqual(externallyOpened, ['reference.png', 'backup.zip']);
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
        stubCss3d(manager);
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
        stubCss3d(manager);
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

test('placed windows use one-frame GPU portals without sampled masks or per-frame rays', (t) => {
    const { grid, manager } = createHarness(t);
    const camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 100);
    camera.position.set(0, 0, 5);
    camera.lookAt(0, 0, 0);
    camera.updateMatrixWorld(true);
    const entity = {
        id: 'portal-window',
        data: { width: 260, height: 180, visible: true },
        mesh: { visible: true },
        position: new THREE.Vector3(1, 2, 0),
        rotation: new THREE.Euler(0, 0.3, 0),
        scale: new THREE.Vector3(1.25, 1.25, 1.25)
    };
    const portalCalls = [];
    let portalDestroyed = 0;
    const portalHandle = {
        destroyed: false,
        update(patch) {
            portalCalls.push({ type: 'update', ...patch, matrix: patch.matrix.clone() });
            return true;
        },
        destroy() {
            this.destroyed = true;
            portalDestroyed++;
            return true;
        }
    };
    const sceneModule = {
        scene: new THREE.Scene(),
        camera,
        renderer: {
            domElement: { addEventListener() {}, removeEventListener() {} },
            readRenderTargetPixels() {
                assert.fail('portal composition must never synchronously read pixels');
            }
        },
        api: {
            usesWorldDomRenderSeam: () => true,
            createWorldDomPortal(options) {
                portalCalls.push({ type: 'create', ...options, matrix: options.matrix.clone() });
                return portalHandle;
            }
        }
    };
    grid.modules.get = (id) => {
        if (id === 'core.scene') return sceneModule;
        if (id === 'core.entities') {
            return { api: { get: (entityId) => entityId === entity.id ? entity : null } };
        }
        if (id === 'core.spaces') return { api: { getActiveEntityIds: () => null } };
        return null;
    };
    manager._ensureCss3d = () => stubCss3d(manager);
    manager._raycastPlacedWindowOcclusion = () => {
        assert.fail('visual portal updates must not raycast scene triangles');
    };

    const win = manager.create({ title: 'Portal window' });
    manager._attachTo3D(win, entity);
    manager.onUpdate(0.1);
    assert.equal(portalCalls.length, 0,
        'ordinary updates defer portal transforms to the final render seam');
    grid.modules.emit('scene:before-render', { camera });

    assert.equal(win.cssObj.parent, manager.portalCssScene);
    assert.equal(portalCalls.filter((call) => call.type === 'create').length, 1);
    assert.equal(portalCalls.filter((call) => call.type === 'update').length, 1);
    assert.equal(portalCalls[0].width, 260);
    assert.equal(portalCalls[0].height, 180);
    assert.equal(portalCalls[0].radius, 6);
    assert.equal(portalCalls[0].visible, true);
    assert.deepEqual(portalCalls[0].matrix.elements, win.cssObj.matrixWorld.elements);
    assert.equal(win.el.style.clipPath || '', '', 'no CSS contour mask is generated');
    assert.equal(win.el.style.maskImage || '', '', 'no raster mask is generated');
    assert.equal(win.el.style.pointerEvents, 'auto');

    entity.data.visible = false;
    manager.onUpdate(0.1);
    assert.equal(portalCalls.filter((call) => call.type === 'update').length, 1,
        'the production seam prevents early, stale transform updates');
    grid.modules.emit('scene:before-render', { camera });
    assert.equal(portalCalls.filter((call) => call.type === 'create').length, 1,
        'the same GPU proxy is updated instead of recreated each frame');
    assert.equal(portalCalls.at(-1).visible, false);
    assert.equal(win.cssObj.visible, false);
    assert.equal(win.el.style.pointerEvents, 'none');

    manager._restoreTo2D(win);
    assert.equal(portalDestroyed, 1);
    assert.equal(win.portalHandle, null);
});

test('placed-window occlusion candidates reuse rendered-frame traversal and invalidate safely', (t) => {
    const { grid, manager } = createHarness(t);
    const camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 100);
    camera.position.set(0, 0, 5);
    camera.lookAt(0, 0, 0);
    camera.updateMatrixWorld(true);
    const scene = new THREE.Scene();
    const material = new THREE.MeshBasicMaterial();
    const occluder = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), material);
    scene.add(occluder);

    let matrixUpdates = 0;
    const updateMatrixWorld = scene.updateMatrixWorld.bind(scene);
    scene.updateMatrixWorld = (force) => {
        matrixUpdates++;
        return updateMatrixWorld(force);
    };

    manager._collectPlacedWindowOcclusionCandidates(scene, camera);
    manager._collectPlacedWindowOcclusionCandidates(scene, camera);
    assert.equal(matrixUpdates, 1,
        'bursty input in one rendered frame reuses traversal and world matrices');
    assert.deepEqual(manager.placedWindowOcclusionCandidates, [occluder]);

    camera.layers.enable(2);
    manager._collectPlacedWindowOcclusionCandidates(scene, camera);
    assert.equal(matrixUpdates, 2,
        'a camera layer change bypasses the cache immediately');

    grid.modules.emit('scene:before-render', { camera });
    manager._collectPlacedWindowOcclusionCandidates(scene, camera);
    assert.equal(matrixUpdates, 3,
        'the next render seam invalidates the prior-frame cache');

    t.after(() => {
        occluder.geometry.dispose();
        material.dispose();
    });
});

test('placed-window occlusion decisions raycast once per frame, window, and coordinate', (t) => {
    const { grid, manager } = createHarness(t);
    const camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 100);
    const scene = new THREE.Scene();
    const firstWindow = { id: 'first-window' };
    const secondWindow = { id: 'second-window' };
    grid.modules.get = (id) => id === 'core.scene' ? { scene, camera } : null;
    manager._hitTestPlacedWindowAtScreen = (clientX, clientY, win) => ({
        win,
        clientX,
        clientY,
        distance: 5
    });

    let raycasts = 0;
    manager._raycastPlacedWindowOcclusion = () => {
        raycasts++;
        return raycasts % 2 === 1;
    };

    assert.equal(manager._isPlacedWindowOccludedAtScreen(firstWindow, 640, 360), true);
    assert.equal(manager._isPlacedWindowOccludedAtScreen(firstWindow, 640, 360), true,
        'a compatibility event at the same point reuses the boolean decision');
    assert.equal(raycasts, 1);

    assert.equal(manager._isPlacedWindowOccludedAtScreen(firstWindow, 641, 360), false);
    assert.equal(raycasts, 2,
        'a changed screen coordinate receives a fresh visual-depth decision');

    assert.equal(manager._isPlacedWindowOccludedAtScreen(secondWindow, 640, 360), true);
    assert.equal(raycasts, 3,
        'the same coordinate on another window is independently evaluated');

    manager._beginPlacedWindowOcclusionFrame();
    assert.equal(manager._isPlacedWindowOccludedAtScreen(firstWindow, 640, 360), false);
    assert.equal(raycasts, 4,
        'the next presented frame invalidates the previous boolean decision');
});

test('placed-window hover follows foreground depth and restores DOM affordances', (t) => {
    const { grid, manager } = createHarness(t);
    const previousMouseEvent = globalThis.MouseEvent;
    const previousPointerEvent = globalThis.PointerEvent;
    class FakeInputEvent {
        constructor(type, init) {
            Object.assign(this, init, { type });
        }
    }
    globalThis.MouseEvent = FakeInputEvent;
    globalThis.PointerEvent = FakeInputEvent;
    t.after(() => {
        if (previousMouseEvent === undefined) delete globalThis.MouseEvent;
        else globalThis.MouseEvent = previousMouseEvent;
        if (previousPointerEvent === undefined) delete globalThis.PointerEvent;
        else globalThis.PointerEvent = previousPointerEvent;
    });

    const camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 100);
    const scene = new THREE.Scene();
    const worldEvents = [];
    const inputElement = {
        addEventListener() {},
        removeEventListener() {},
        contains(target) { return target === this; },
        dispatchEvent(event) {
            event.target = this;
            worldEvents.push(event);
            return true;
        },
        getBoundingClientRect() {
            return { left: 0, top: 0, width: 1280, height: 720 };
        }
    };
    grid.modules.get = (id) => id === 'core.scene'
        ? { scene, camera, api: { getInputElement: () => inputElement } }
        : null;
    manager._bindPlacedWindowFallbackCanvas(inputElement);

    const win = manager.create({ title: 'Hover portal' });
    win.entityId = 'hover-window';
    win.placedWindowBaseVisible = true;
    const domEvents = [];
    const domTarget = {
        dispatchEvent(event) {
            event.target = this;
            domEvents.push(event);
            return true;
        }
    };
    manager._elementAtPlacedWindowPoint = () => domTarget;
    manager._hitTestPlacedWindowAtScreen = (clientX, clientY, onlyWin = null) => ({
        win: onlyWin || win,
        localX: 40,
        localY: 30,
        distance: 5,
        clientX,
        clientY
    });

    let covered = true;
    let raycasts = 0;
    manager._raycastPlacedWindowOcclusion = () => {
        raycasts++;
        return covered;
    };
    const hoverEvent = (type, target, clientX = 640, clientY = 360) => ({
        type,
        target,
        clientX,
        clientY,
        pointerId: 3,
        pointerType: 'mouse',
        preventDefault() {},
        stopImmediatePropagation() {},
        stopPropagation() {}
    });

    manager._onPlacedWindowPointerEvent(hoverEvent('pointermove', win.el));
    manager._onPlacedWindowPointerEvent(hoverEvent('mousemove', win.el, 648, 366));
    assert.equal(raycasts, 1,
        'high-rate hover shares one per-frame depth decision across coordinates');
    assert.deepEqual(worldEvents.map((event) => event.type), ['pointermove', 'mousemove']);
    assert.ok(worldEvents.every((event) => event.target === inputElement),
        'covered hover is dispatched from the scene input surface');
    assert.equal(manager.occludedHoverWindow, win);
    assert.equal(win.el.style.pointerEvents, 'none',
        'covered DOM controls no longer advertise misleading hover affordances');

    covered = false;
    manager._beginPlacedWindowOcclusionFrame();
    const fallbackMove = hoverEvent('pointermove', inputElement);
    manager._onPlacedWindowPointerEvent(fallbackMove);
    manager._forwardPlacedWindowCanvasEvent(fallbackMove);
    assert.equal(raycasts, 2);
    assert.deepEqual(domEvents.map((event) => event.type), ['pointermove'],
        'an uncovered fallback move returns to the live DOM immediately');
    assert.equal(manager.occludedHoverWindow, null);
    assert.equal(win.el.style.pointerEvents, 'auto');

    covered = true;
    manager._onPlacedWindowPointerEvent(hoverEvent('click', win.el, 656, 372));
    assert.equal(raycasts, 3,
        'button input keeps exact coordinate routing instead of reusing hover state');
    assert.equal(worldEvents.at(-1).type, 'click');

    covered = false;
    const worldEventCount = worldEvents.length;
    manager._beginPlacedWindowOcclusionFrame();
    manager._onPlacedWindowPointerEvent(hoverEvent('mousemove', win.el, 641, 360));
    assert.equal(worldEvents.length, worldEventCount,
        'uncovered native DOM hover is not forwarded to the world');
    assert.equal(win.el.style.pointerEvents, 'auto');

    manager._setPlacedWindowOccludedHover(win);
    manager._onPlacedWindowPointerEvent(hoverEvent('mousemove', {}));
    assert.equal(manager.occludedHoverWindow, null,
        'leaving both the window and input fallback clears hover routing state');
    assert.equal(win.el.style.pointerEvents, 'auto');
});

test('covered routed right-drag preserves movement deltas and suppresses context click', (t) => {
    const { grid, manager } = createHarness(t);
    const previousMouseEvent = globalThis.MouseEvent;
    class FakeMouseEvent {
        constructor(type, init) {
            Object.assign(this, init, { type });
        }
    }
    globalThis.MouseEvent = FakeMouseEvent;
    t.after(() => {
        if (previousMouseEvent === undefined) delete globalThis.MouseEvent;
        else globalThis.MouseEvent = previousMouseEvent;
    });

    let contextClicks = 0;
    const sceneState = {
        inputElement: null,
        rightDown: null,
        freeLookActive: false,
        freeLookDelta: { x: 0, y: 0 },
        onCanvasRightClick() { contextClicks++; }
    };
    const inputElement = {
        dispatchEvent(event) {
            event.target = this;
            if (event.type === 'mousedown') {
                sceneModule.onCanvasMouseDown.call(sceneState, event);
            } else if (event.type === 'mousemove') {
                sceneModule.onWindowMouseMove.call(sceneState, event);
            } else if (event.type === 'mouseup') {
                sceneModule.onWindowMouseUp.call(sceneState, event);
            }
            return true;
        }
    };
    sceneState.inputElement = inputElement;
    grid.modules.get = (id) => id === 'core.scene'
        ? { api: { getInputElement: () => inputElement } }
        : null;

    const win = manager.create({ title: 'Covered drag' });
    win.entityId = 'covered-drag-window';
    win.placedWindowBaseVisible = true;
    manager._isPlacedWindowOccludedAtScreen = () => true;
    const routedEvent = (type, overrides = {}) => ({
        type,
        target: win.el,
        button: 2,
        buttons: type === 'mouseup' ? 0 : 2,
        clientX: 500,
        clientY: 300,
        movementX: 0,
        movementY: 0,
        preventDefault() {},
        stopImmediatePropagation() {},
        stopPropagation() {},
        ...overrides
    });

    manager._onPlacedWindowPointerEvent(routedEvent('mousedown'));
    assert.deepEqual(sceneState.rightDown, { travel: 0, moved: false });
    manager._onPlacedWindowPointerEvent(routedEvent('mousemove', {
        clientX: 506,
        clientY: 308,
        movementX: 6,
        movementY: 8
    }));
    assert.equal(sceneState.rightDown.travel, 10);
    assert.equal(sceneState.rightDown.moved, true,
        'the forwarded movement marks the gesture as camera look');

    manager._onPlacedWindowPointerEvent(routedEvent('mouseup'));
    assert.equal(sceneState.rightDown, null);
    assert.equal(contextClicks, 0,
        'a routed camera drag does not fall through to the context-click action');
});

test('foreground geometry receives input while transparent geometry leaves the DOM interactive', (t) => {
    const { grid, manager } = createHarness(t);
    const previousMouseEvent = globalThis.MouseEvent;
    class FakeMouseEvent {
        constructor(type, init) {
            Object.assign(this, init, { type });
        }
    }
    globalThis.MouseEvent = FakeMouseEvent;
    t.after(() => {
        if (previousMouseEvent === undefined) delete globalThis.MouseEvent;
        else globalThis.MouseEvent = previousMouseEvent;
    });

    const camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 100);
    camera.position.set(0, 0, 5);
    camera.lookAt(0, 0, 0);
    camera.updateMatrixWorld(true);
    camera.updateProjectionMatrix();
    const scene = new THREE.Scene();
    const material = new THREE.MeshBasicMaterial();
    const occluder = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 0.5), material);
    occluder.position.z = 2;
    scene.add(occluder);
    const forwarded = [];
    const inputElement = {
        addEventListener() {},
        removeEventListener() {},
        dispatchEvent(event) { forwarded.push(event); return true; },
        getBoundingClientRect() { return { left: 0, top: 0, width: 1280, height: 720 }; }
    };
    const entity = {
        id: 'input-window',
        data: { width: 260, height: 180, visible: true },
        mesh: { visible: true },
        position: new THREE.Vector3(),
        rotation: new THREE.Euler(),
        scale: new THREE.Vector3(1, 1, 1)
    };
    const portalHandle = { destroyed: false, update() { return true; }, destroy() {} };
    grid.modules.get = (id) => {
        if (id === 'core.scene') {
            return {
                scene,
                camera,
                api: {
                    getInputElement: () => inputElement,
                    createWorldDomPortal: () => portalHandle
                }
            };
        }
        if (id === 'core.entities') {
            return { api: { get: (entityId) => entityId === entity.id ? entity : null } };
        }
        if (id === 'core.spaces') return { api: { getActiveEntityIds: () => null } };
        return null;
    };
    manager._ensureCss3d = () => stubCss3d(manager);
    const win = manager.create({ title: 'Input portal' });
    manager._attachTo3D(win, entity);
    manager.onUpdate(0.1);

    let prevented = 0;
    let stopped = 0;
    manager._onPlacedWindowPointerEvent({
        type: 'mousedown',
        target: win.el,
        clientX: 640,
        clientY: 360,
        buttons: 1,
        preventDefault() { prevented++; },
        stopImmediatePropagation() { stopped++; },
        stopPropagation() {}
    });
    assert.equal(forwarded.length, 1);
    assert.equal(forwarded[0].type, 'mousedown');
    assert.equal(prevented, 1);
    assert.equal(stopped, 1);

    manager._onPlacedWindowPointerEvent({
        type: 'mousemove',
        target: inputElement,
        clientX: 700,
        clientY: 380,
        preventDefault() { prevented++; },
        stopImmediatePropagation() { stopped++; },
        stopPropagation() {}
    });
    manager._onPlacedWindowPointerEvent({
        type: 'mouseup',
        target: inputElement,
        clientX: 700,
        clientY: 380,
        preventDefault() { prevented++; },
        stopImmediatePropagation() { stopped++; },
        stopPropagation() {}
    });
    assert.deepEqual(forwarded.map((event) => event.type), [
        'mousedown', 'mousemove', 'mouseup'
    ], 'a routed drag keeps reaching the world after leaving the DOM window');
    assert.equal(manager.activeWorldMouseRoute, null,
        'the route always clears when the gesture ends outside the window');

    let pointerPrevented = 0;
    manager._onPlacedWindowPointerEvent({
        type: 'pointerdown',
        pointerId: 7,
        target: win.el,
        clientX: 640,
        clientY: 360,
        preventDefault() { pointerPrevented++; },
        stopImmediatePropagation() {},
        stopPropagation() {}
    });
    manager._onPlacedWindowPointerEvent({
        type: 'pointercancel',
        pointerId: 7,
        target: inputElement,
        clientX: 700,
        clientY: 380,
        preventDefault() { pointerPrevented++; },
        stopImmediatePropagation() {},
        stopPropagation() {}
    });
    assert.equal(pointerPrevented, 0,
        'pointer routing preserves the compatibility mouse stream used by scene dragging');
    assert.equal(manager.activeWorldPointerRoute, null);

    material.transparent = true;
    material.opacity = 0;
    manager._beginPlacedWindowOcclusionFrame();
    manager._onPlacedWindowPointerEvent({
        type: 'click',
        target: win.el,
        clientX: 640,
        clientY: 360,
        preventDefault() { prevented++; },
        stopImmediatePropagation() { stopped++; },
        stopPropagation() {}
    });
    assert.equal(forwarded.length, 5,
        'fully transparent geometry does not steal input from the live DOM window');

    t.after(() => {
        occluder.geometry.dispose();
        material.dispose();
    });
});

test('pointer cancellation, blur, and page hiding clear placed-window input routes', (t) => {
    const { document, manager } = createHarness(t);
    const win = { id: 'route-window' };
    let forwarded = 0;
    manager._forwardPlacedWindowEventToWorld = () => {
        forwarded++;
        return true;
    };

    manager.activeWorldPointerRoute = { pointerId: 17, win };
    manager.activeWorldMouseRoute = { win };
    manager._onPlacedWindowPointerEvent({
        type: 'pointercancel',
        pointerId: 17
    });
    assert.equal(forwarded, 1);
    assert.equal(manager.activeWorldPointerRoute, null);
    assert.equal(manager.activeWorldMouseRoute, null,
        'pointercancel also clears the compatibility mouse route');

    manager.activeWorldPointerRoute = { pointerId: 18, win };
    manager.activeWorldMouseRoute = { win };
    manager.activeFallbackTarget = { win, target: {} };
    globalThis.window.dispatch('blur');
    assert.equal(manager.activeWorldPointerRoute, null);
    assert.equal(manager.activeWorldMouseRoute, null);
    assert.equal(manager.activeFallbackTarget, null);

    manager.activeWorldPointerRoute = { pointerId: 19, win };
    manager.activeWorldMouseRoute = { win };
    manager.activeFallbackTarget = { win, target: {} };
    document.dispatch('visibilitychange');
    assert.notEqual(manager.activeWorldPointerRoute, null,
        'a visible-page notification does not interrupt a live gesture');
    document.hidden = true;
    document.visibilityState = 'hidden';
    document.dispatch('visibilitychange');
    assert.equal(manager.activeWorldPointerRoute, null);
    assert.equal(manager.activeWorldMouseRoute, null);
    assert.equal(manager.activeFallbackTarget, null);
});

test('event-time placed-window input routing respects face materials and transformed cutout alpha', (t) => {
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
        stubCss3d(manager);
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
        stubCss3d(manager);
    };

    manager._attachTo3D(win, entity);
    manager._restoreTo2D(win);

    assert.deepEqual(placements, [
        ['world', true],
        ['desktop', true]
    ]);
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
