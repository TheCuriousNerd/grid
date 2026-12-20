// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { transform } from 'esbuild';
import * as THREE from 'three';

import {
    collectMinimapEntities,
    describeMinimapMarker,
    findMinimapMarkerAt,
    formatMinimapDistance,
    getMinimapMarkerKind,
    MINIMAP_RANGE,
    MINIMAP_WIDGET_ID,
    MINIMAP_WIDGET_KIND,
    Minimap,
    normalizeMinimapHeading,
    normalizeMinimapWheelDelta,
    projectWorldToMinimap,
    resolveMinimapCenter
} from '../src/modules/core/ui/Minimap.js';
import { getLayerSpawnPoint, SpaceMap } from '../src/modules/core/ui/SpaceMap.js';
import { WORLD_SAVE_DRAG_MIME } from '../src/modules/core/spaces/WorldSaveFile.js';

class FakeText {
    constructor(text) {
        this.textContent = String(text);
        this.parentNode = null;
    }
}

class FakeElement {
    constructor(tagName, context = null) {
        this.tagName = String(tagName).toUpperCase();
        this.parentNode = null;
        this.children = [];
        this.listeners = new Map();
        this.attributes = new Map();
        this.dataset = {};
        this.style = {};
        this.className = '';
        this.id = '';
        this.textContent = '';
        this.type = '';
        this.checked = false;
        this.width = 0;
        this.height = 0;
        this.clientWidth = 216;
        this.scrollTop = 0;
        this._context = context;
    }

    append(...nodes) {
        for (const node of nodes) this.appendChild(
            typeof node === 'string' ? new FakeText(node) : node
        );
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

    remove() {
        this.parentNode?.removeChild(this);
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

    dispatch(type, detail = {}) {
        const event = {
            type,
            target: this,
            currentTarget: this,
            defaultPrevented: false,
            propagationStopped: false,
            preventDefault() { event.defaultPrevented = true; },
            stopPropagation() { event.propagationStopped = true; },
            ...detail
        };
        for (const listener of this.listeners.get(type) || []) listener(event);
        return event;
    }

    getContext() {
        return this._context;
    }

    getBoundingClientRect() {
        return { width: this.clientWidth, height: this.clientWidth };
    }
}

function createCanvasContext() {
    const calls = { clearRect: 0, setTransform: [], arc: 0, rect: 0, translate: 0, fill: 0 };
    const context = {
        calls,
        clearRect() { calls.clearRect += 1; },
        setTransform(...args) { calls.setTransform.push(args); },
        save() {},
        restore() {},
        beginPath() {},
        closePath() {},
        arc() { calls.arc += 1; },
        clip() {},
        fillRect() {},
        moveTo() {},
        lineTo() {},
        stroke() {},
        fill() { calls.fill += 1; },
        translate() { calls.translate += 1; },
        rotate() {},
        rect() { calls.rect += 1; },
        fillText() {}
    };
    return context;
}

function installFakeDOM(t, context = createCanvasContext()) {
    const previousDocument = globalThis.document;
    const previousWindow = globalThis.window;
    const head = new FakeElement('head', context);
    const body = new FakeElement('body', context);
    const document = {
        head,
        body,
        visibilityState: 'visible',
        createElement(tagName) {
            return new FakeElement(tagName, context);
        },
        getElementById(id) {
            const find = (node) => {
                if (node.id === id) return node;
                for (const child of node.children || []) {
                    const result = find(child);
                    if (result) return result;
                }
                return null;
            };
            return find(head) || find(body);
        },
        addEventListener() {},
        removeEventListener() {}
    };
    globalThis.document = document;
    globalThis.window = { devicePixelRatio: 2 };
    t.after(() => {
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
    });
    return { context, document };
}

function findByTag(root, tagName) {
    if (root.tagName === tagName.toUpperCase()) return root;
    for (const child of root.children || []) {
        const result = findByTag(child, tagName);
        if (result) return result;
    }
    return null;
}

function findAllByTag(root, tagName) {
    const matches = [];
    const visit = (node) => {
        if (node.tagName === tagName.toUpperCase()) matches.push(node);
        for (const child of node.children || []) visit(child);
    };
    visit(root);
    return matches;
}

function findAllByClass(root, className) {
    const matches = [];
    const visit = (node) => {
        if (node.className?.split?.(/\s+/).includes(className)) matches.push(node);
        for (const child of node.children || []) visit(child);
    };
    visit(root);
    return matches;
}

test('world X/Z projection is north-up and clips to the circular range', () => {
    const center = { x: 10, z: 20 };
    assert.deepEqual(
        projectWorldToMinimap({ x: 20, z: 10 }, center, 20, 200),
        { x: 150, y: 50, distance: Math.sqrt(200), visible: true }
    );
    assert.equal(projectWorldToMinimap({ x: 10, z: -1 }, center, 20, 200).visible, false);
    assert.equal(projectWorldToMinimap({ x: undefined, z: 0 }, center), null);

    assert.deepEqual(normalizeMinimapHeading({ x: 0, z: -4 }), { x: 0, y: -1 });
    assert.deepEqual(normalizeMinimapHeading({ x: 3, z: 4 }), { x: 0.6, y: 0.8 });
    assert.deepEqual(normalizeMinimapHeading({ x: 0, z: 0 }), { x: 0, y: -1 });
    assert.equal(normalizeMinimapWheelDelta(120, 0, 216), 120);
    assert.equal(normalizeMinimapWheelDelta(3, 1, 216), 48);
    assert.equal(normalizeMinimapWheelDelta(1, 2, 216), 216);
    assert.equal(normalizeMinimapWheelDelta(Number.NaN, 0, 216), 0);
    assert.deepEqual(resolveMinimapCenter({
        camera: { position: { x: 50, z: 60 } },
        api: { getPlayerPose: () => ({ position: { x: 10, y: 2, z: 20 } }) }
    }), { x: 10, z: 20 }, 'third person stays centered on the player, not its camera');
    assert.deepEqual(resolveMinimapCenter({
        camera: { position: { x: 50, z: 60 } }
    }), { x: 50, z: 60 });
});

test('marker collection follows active-layer and transient visibility rules', () => {
    const entities = [
        { id: 'active', type: 'core:cube', position: { x: 1, z: 1 }, mesh: { visible: false } },
        { id: 'inactive', type: 'core:cube', position: { x: 2, z: 2 }, mesh: { visible: true } },
        { id: 'avatar', type: 'core:avatar', position: { x: 3, z: 3 }, mesh: { visible: true } },
        { id: 'hidden-avatar', type: 'core:avatar', position: { x: 4, z: 4 }, mesh: { visible: false } },
        { id: 'folder-child', type: 'core:file', data: { transient: true }, position: { x: 5, z: 5 }, mesh: { visible: true } },
        { id: 'local', type: 'core:avatar', data: { localUser: true }, position: { x: 0, z: 0 }, mesh: { visible: true } },
        { id: 'invalid', type: 'core:file', position: { x: 1 }, mesh: { visible: true } }
    ];

    assert.deepEqual(
        collectMinimapEntities(entities, new Set(['active'])).map(({ id }) => id),
        ['active', 'avatar', 'folder-child']
    );
    assert.equal(getMinimapMarkerKind(entities[2]), 'player');
    assert.equal(getMinimapMarkerKind(entities[4]), 'file');
    assert.equal(getMinimapMarkerKind(entities[0]), 'object');
});

test('minimap registers one configurable widget and skips canvas work while hidden', (t) => {
    const { context, document } = installFakeDOM(t);
    const listeners = new Map();
    const modules = new Map();
    let directionReads = 0;
    modules.set('core.scene', {
        camera: {
            position: new THREE.Vector3(2, 5, 4),
            getWorldDirection(target) {
                directionReads += 1;
                return target.set(0, 0, -1);
            }
        }
    });
    modules.set('core.entities', {
        api: {
            getAll: () => [
                { id: 'object', type: 'core:cube', position: { x: 4, z: 0 }, mesh: { visible: true } },
                { id: 'file', type: 'core:file', position: { x: -4, z: 0 }, mesh: { visible: true } },
                { id: 'person', type: 'core:avatar', position: { x: 0, z: -4 }, mesh: { visible: true } }
            ]
        }
    });
    modules.set('core.spaces', {
        api: { getActiveEntityIds: () => new Set(['object', 'file']) }
    });

    const grid = {
        moduleId: 'core.ui',
        modules: {
            get(id) { return modules.get(id) || null; },
            on(event, listener) {
                if (!listeners.has(event)) listeners.set(event, []);
                listeners.get(event).push(listener);
            }
        }
    };

    const widgetManager = {
        entry: null,
        widget: null,
        unregistered: false,
        registerKind(kind, builder, options) {
            this.entry = { kind, builder, options };
            return () => {
                this.widget?._definition?.onDestroy?.();
                this.widget = null;
                this.unregistered = true;
            };
        },
        create({ id, kind }) {
            const definition = this.entry.builder({});
            this.widget = {
                id,
                kind,
                visible: true,
                collapsed: false,
                _definition: definition
            };
            definition.onCreate?.(this.widget);
            return this.widget;
        },
        get(id) {
            return this.widget?.id === id ? this.widget : null;
        }
    };

    const minimap = new Minimap(grid, widgetManager);
    minimap.init();

    assert.equal(widgetManager.entry.kind, MINIMAP_WIDGET_KIND);
    assert.equal(widgetManager.entry.options.configurable, true);
    assert.equal(widgetManager.entry.options.defaultPlacement, 'bottom-right');
    assert.equal(widgetManager.entry.options.defaultVisible, false);
    assert.equal(widgetManager.widget.id, MINIMAP_WIDGET_ID);
    assert.equal(context.calls.clearRect, 1);
    assert.deepEqual(context.calls.setTransform.at(-1), [2, 0, 0, 2, 0, 0]);
    assert.equal(minimap.canvas.width, 432);
    assert.equal(directionReads, 1);
    assert.ok(context.calls.rect >= 2, 'object and file markers should be drawn');
    assert.ok(context.calls.translate >= 4, 'three markers and the local-player arrow should be positioned');
    assert.ok(context.calls.fill >= 4, 'all markers and the local-player arrow should be filled');

    minimap.update(0.01);
    assert.equal(context.calls.clearRect, 1, 'redraws should be throttled');

    widgetManager.widget.visible = false;
    minimap.update(1);
    assert.equal(context.calls.clearRect, 1);

    widgetManager.widget.visible = true;
    widgetManager.widget.collapsed = true;
    minimap.update(1);
    assert.equal(context.calls.clearRect, 1);

    widgetManager.widget.collapsed = false;
    minimap.update(1);
    assert.equal(context.calls.clearRect, 2);
    assert.equal(directionReads, 2);

    document.visibilityState = 'hidden';
    minimap.update(1);
    assert.equal(context.calls.clearRect, 2, 'hidden pages should not redraw');

    document.visibilityState = 'visible';
    globalThis.window.devicePixelRatio = 1.5;
    minimap.canvas.clientWidth = 180;
    minimap.update(1);
    assert.equal(minimap.canvas.width, 270);
    assert.deepEqual(context.calls.setTransform.at(-1), [1.5, 0, 0, 1.5, 0, 0]);

    minimap.destroy();
    assert.equal(widgetManager.unregistered, true);
    assert.equal(document.getElementById('grid-minimap-styles'), null);
});

test('marker hit tests prefer the nearest marker and break ties toward the top one', () => {
    const markers = [
        { entityId: 'under', x: 40, y: 40 },
        { entityId: 'over', x: 40, y: 40 },
        { entityId: 'far', x: 80, y: 40 },
        { entityId: 'broken', x: NaN, y: 40 }
    ];
    assert.equal(findMinimapMarkerAt(markers, 42, 41)?.entityId, 'over');
    assert.equal(findMinimapMarkerAt(markers, 74, 40)?.entityId, 'far');
    assert.equal(findMinimapMarkerAt(markers, 60, 40), null, 'the gap between markers stays empty');
    assert.equal(findMinimapMarkerAt(markers, NaN, 40), null);
    assert.equal(findMinimapMarkerAt(null, 40, 40), null);

    assert.equal(formatMinimapDistance(1), '1 unit away');
    assert.equal(formatMinimapDistance(4.472), '4.5 units away');
    assert.equal(formatMinimapDistance(21.4), '21 units away');
    assert.equal(formatMinimapDistance(Number.NaN), '');

    assert.deepEqual(
        describeMinimapMarker({ type: 'core:avatar', data: { name: 'Ada' } }, 4),
        { label: 'Ada', meta: 'Person · 4 units away' }
    );
    assert.deepEqual(
        describeMinimapMarker({ type: 'core:cube' }, 4),
        { label: 'Cube', meta: '4 units away' },
        'an unnamed object already reads as its type'
    );
});

test('minimap markers name themselves on hover and reuse the standard object menu', (t) => {
    const { document } = installFakeDOM(t);
    const emitted = [];
    const modules = new Map();
    modules.set('core.scene', {
        camera: {
            position: new THREE.Vector3(0, 5, 0),
            getWorldDirection(target) { return target.set(0, 0, -1); }
        }
    });
    modules.set('core.entities', {
        api: {
            getAll: () => [
                {
                    id: 'crate',
                    type: 'core:cube',
                    data: { name: 'Blue Crate' },
                    position: { x: 4, z: 0 },
                    mesh: { visible: true }
                },
                {
                    id: 'ada',
                    type: 'core:avatar',
                    data: { name: 'Ada' },
                    position: { x: 0, z: -4 },
                    mesh: { visible: true }
                }
            ]
        }
    });

    const grid = {
        moduleId: 'core.ui',
        modules: {
            get(id) { return modules.get(id) || null; },
            on() {},
            emit(event, payload) { emitted.push({ event, payload }); }
        }
    };

    const widgetManager = {
        widget: null,
        registerKind(kind, builder) {
            this.builder = builder;
            return () => {
                this.widget?._definition?.onDestroy?.();
                this.widget = null;
            };
        },
        create({ id, kind }) {
            const definition = this.builder({});
            this.widget = { id, kind, visible: true, collapsed: false, _definition: definition };
            definition.onCreate?.(this.widget);
            return this.widget;
        },
        get(id) { return this.widget?.id === id ? this.widget : null; }
    };

    const minimap = new Minimap(grid, widgetManager);
    minimap.init();

    const crate = minimap._markers.find((marker) => marker.entityId === 'crate');
    const ada = minimap._markers.find((marker) => marker.entityId === 'ada');
    assert.equal(crate.label, 'Blue Crate');
    assert.equal(crate.meta, 'Cube · 4 units away');
    assert.equal(ada.meta, 'Person · 4 units away');

    minimap.canvas.dispatch('pointermove', { clientX: crate.x, clientY: crate.y });
    const tooltip = findAllByClass(document.body, 'grid-minimap__tooltip')[0];
    assert.ok(tooltip, 'hovering a marker should show a tooltip');
    assert.equal(tooltip.hidden, false);
    assert.equal(findAllByClass(tooltip, 'grid-minimap__tooltip-name')[0].textContent, 'Blue Crate');
    assert.equal(findAllByClass(tooltip, 'grid-minimap__tooltip-meta')[0].textContent, 'Cube · 4 units away');
    assert.equal(tooltip.style.left, `${crate.x + 14}px`);
    assert.equal(minimap.canvas.style.cursor, 'pointer');

    minimap.canvas.dispatch('pointermove', { clientX: ada.x, clientY: ada.y });
    assert.equal(findAllByClass(tooltip, 'grid-minimap__tooltip-name')[0].textContent, 'Ada');

    minimap.canvas.dispatch('pointermove', { clientX: 10, clientY: 10 });
    assert.equal(tooltip.hidden, true, 'empty map space should drop the tooltip');
    assert.equal(minimap.canvas.style.cursor, '');

    const onMarker = minimap.canvas.dispatch('contextmenu', { clientX: crate.x, clientY: crate.y });
    assert.equal(onMarker.defaultPrevented, true);
    assert.equal(onMarker.propagationStopped, true, 'the widget placement menu must not also open');
    assert.deepEqual(emitted, [{
        event: 'entity:rightclicked',
        payload: {
            entityId: 'crate',
            screenX: crate.x,
            screenY: crate.y,
            source: 'minimap'
        }
    }]);

    const offMarker = minimap.canvas.dispatch('contextmenu', { clientX: 10, clientY: 10 });
    assert.equal(offMarker.defaultPrevented, false, 'empty space keeps the widget placement menu');
    assert.equal(emitted.length, 1);

    minimap.canvas.dispatch('pointermove', { clientX: crate.x, clientY: crate.y });
    assert.equal(tooltip.hidden, false);
    widgetManager.widget.visible = false;
    minimap.update(1);
    assert.equal(tooltip.hidden, true, 'hiding the widget mid-hover should drop the tooltip');

    minimap.destroy();
    assert.equal(findAllByClass(document.body, 'grid-minimap__tooltip').length, 0);
});

test('minimap wheel zooms at the pointer, drag pans, and double-click resets the view', (t) => {
    const { context, document } = installFakeDOM(t);
    const modules = new Map();
    modules.set('core.scene', {
        camera: {
            position: new THREE.Vector3(0, 5, 0),
            getWorldDirection(target) { return target.set(0, 0, -1); }
        }
    });
    modules.set('core.entities', {
        api: {
            getAll: () => [{
                id: 'east',
                type: 'core:cube',
                position: { x: 10, z: 0 },
                mesh: { visible: true }
            }]
        }
    });

    const grid = {
        moduleId: 'core.ui',
        modules: {
            get(id) { return modules.get(id) || null; },
            on() {}
        }
    };
    const widgetManager = {
        widget: null,
        subtitle: null,
        registerKind(kind, builder) {
            this.builder = builder;
            return () => {
                this.widget?._definition?.onDestroy?.();
                this.widget = null;
            };
        },
        create({ id, kind }) {
            const definition = this.builder({});
            this.widget = { id, kind, visible: true, collapsed: false, _definition: definition };
            definition.onCreate?.(this.widget);
            return this.widget;
        },
        get(id) { return this.widget?.id === id ? this.widget : null; },
        setSubtitle(id, subtitle) {
            assert.equal(id, MINIMAP_WIDGET_ID);
            this.subtitle = subtitle;
        }
    };

    const minimap = new Minimap(grid, widgetManager);
    minimap.init();
    assert.equal(minimap.canvas.tabIndex, 0);
    assert.equal(minimap.canvas.getAttribute('aria-label').includes('centered on you'), false);
    assert.match(minimap.canvas.getAttribute('aria-label'), /recenter on you/);
    const initialMarkerX = minimap._markers[0].x;
    const initialDraws = context.calls.clearRect;

    const zoom = minimap.canvas.dispatch('wheel', {
        clientX: 162,
        clientY: 108,
        deltaY: -120
    });
    assert.equal(zoom.defaultPrevented, true);
    assert.equal(zoom.propagationStopped, true);
    assert.ok(minimap._viewRange < MINIMAP_RANGE, 'wheel up should zoom in');
    assert.ok(minimap._pan.x > 0, 'cursor-anchored zoom should shift the view center');
    assert.equal(widgetManager.subtitle, `${Math.round(minimap._viewRange * 2)} units across · north up`);
    assert.ok(context.calls.clearRect > initialDraws, 'zoom should redraw immediately');
    assert.ok(Math.abs(minimap._markers[0].x - initialMarkerX) > 0.1);

    const rangeAfterZoom = minimap._viewRange;
    const panBeforeDrag = { ...minimap._pan };
    const markerBeforeDrag = minimap._markers[0];
    minimap.canvas.dispatch('pointermove', {
        clientX: markerBeforeDrag.x,
        clientY: markerBeforeDrag.y
    });
    assert.equal(minimap._hoveredId, 'east');
    const down = minimap.canvas.dispatch('pointerdown', {
        button: 0,
        pointerId: 7,
        clientX: markerBeforeDrag.x,
        clientY: markerBeforeDrag.y
    });
    const move = minimap.canvas.dispatch('pointermove', {
        pointerId: 7,
        clientX: markerBeforeDrag.x + 30,
        clientY: markerBeforeDrag.y - 20
    });
    assert.equal(minimap._pointer, null);
    assert.equal(minimap._hoveredId, null);
    assert.equal(minimap.canvas.style.cursor, 'grabbing');
    assert.equal(findAllByClass(document.body, 'grid-minimap__tooltip')[0]?.hidden, true);
    minimap.canvas.dispatch('pointerup', {
        button: 0,
        pointerId: 7,
        clientX: markerBeforeDrag.x + 30,
        clientY: markerBeforeDrag.y - 20
    });
    assert.equal(down.defaultPrevented, true);
    assert.equal(move.defaultPrevented, true);
    assert.ok(minimap._pan.x < panBeforeDrag.x, 'dragging right should pull map content right');
    assert.ok(minimap._pan.z > panBeforeDrag.z, 'dragging up should pull map content up');
    assert.equal(minimap._viewRange, rangeAfterZoom, 'panning should not alter zoom');

    const reset = minimap.canvas.dispatch('dblclick', { clientX: 108, clientY: 108 });
    assert.equal(reset.defaultPrevented, true);
    assert.equal(reset.propagationStopped, true);
    assert.equal(minimap._viewRange, MINIMAP_RANGE);
    assert.deepEqual(minimap._pan, { x: 0, z: 0 });
    assert.equal(widgetManager.subtitle, '60 units across · north up');
    assert.ok(Math.abs(minimap._markers[0].x - initialMarkerX) < 0.001);

    const arrowRight = minimap.canvas.dispatch('keydown', { key: 'ArrowRight' });
    assert.equal(arrowRight.defaultPrevented, true);
    assert.ok(minimap._pan.x > 0, 'arrow keys should pan a focused minimap');
    minimap.canvas.dispatch('keydown', { key: 'Home' });
    assert.deepEqual(minimap._pan, { x: 0, z: 0 });

    const controls = findAllByTag(widgetManager.widget._definition.content, 'button');
    assert.deepEqual(
        controls.map((button) => button.getAttribute('aria-label')),
        ['Zoom out', 'Center map on you', 'Zoom in']
    );
    controls[2].dispatch('click');
    assert.ok(minimap._viewRange < MINIMAP_RANGE, 'the focusable zoom-in control should work');
    controls[1].dispatch('click');
    assert.equal(minimap._viewRange, MINIMAP_RANGE);

    minimap.destroy();
});

test('Space Map minimap toggle drives the shared widget id and refreshes on change', (t) => {
    installFakeDOM(t);
    const changes = [];
    const eventListeners = new Map();
    const widget = { visible: false };
    let spaceMapRefreshes = 0;
    const spaceMapRefreshOptions = [];
    const grid = {
        modules: {
            get(id) {
                if (id !== 'core.ui') return null;
                return {
                    api: {
                        getWidget: () => widget,
                        setWidgetVisible: (widgetId, visible) => {
                            changes.push({ widgetId, visible });
                            widget.visible = visible;
                            grid.modules.emit('widget:visibility-changed', { id: widgetId, visible });
                        }
                    }
                };
            },
            on(event, listener) {
                if (!eventListeners.has(event)) eventListeners.set(event, new Set());
                eventListeners.get(event).add(listener);
            },
            emit(event, payload) {
                for (const listener of eventListeners.get(event) || []) listener(payload);
            }
        }
    };

    const spaceMap = new SpaceMap(grid, { registerKind() {} });
    spaceMap._injectStyles = () => {};
    spaceMap._refreshAll = (options) => {
        spaceMapRefreshes += 1;
        spaceMapRefreshOptions.push(options);
    };
    spaceMap.init();

    const toggle = spaceMap._buildMinimapToggle();
    const box = findByTag(toggle, 'input');
    assert.equal(box.checked, false);
    assert.equal(box.dataset.focusKey, 'toggle-minimap');
    box.checked = true;
    box.dispatch('change');
    assert.deepEqual(changes, [{ widgetId: MINIMAP_WIDGET_ID, visible: true }]);
    assert.equal(spaceMapRefreshes, 1);

    // The Cyberdeck's Settings → UI → Panels checkboxes track the same event; that
    // half of the contract is covered in test/cyberdeck-window.test.mjs.
    grid.modules.get('core.ui').api.setWidgetVisible(MINIMAP_WIDGET_ID, false);
    assert.equal(spaceMapRefreshes, 2);
    assert.equal(findByTag(spaceMap._buildMinimapToggle(), 'input').checked, false);

    grid.modules.emit('space:components-changed', { layerId: 0 });
    assert.equal(spaceMapRefreshes, 3,
        'an open Map tab refreshes when its Spawn Point component changes');
    assert.deepEqual(spaceMapRefreshOptions.at(-1), { skipComponentsTab: true },
        'the Components tab keeps its live editor DOM during component previews');

    grid.modules.emit('layer:runtime-retention-changed', {
        layerId: 0,
        retained: true
    });
    assert.equal(spaceMapRefreshes, 4,
        'layer retention changes refresh every open Space Map');
});

test('Space Map preserves a live Components editor during component refreshes', (t) => {
    const { document } = installFakeDOM(t);
    const componentBody = { dataset: { tab: 'components' } };
    const mapBody = { dataset: { tab: 'map' } };
    document.querySelectorAll = (selector) => selector === '.space-map-body'
        ? [componentBody, mapBody]
        : [];
    const rendered = [];
    const spaceMap = new SpaceMap({ modules: {} }, null);
    spaceMap._destroyed = false;
    spaceMap._renderBody = (body) => rendered.push(body);

    spaceMap._refreshAll({ skipComponentsTab: true });

    assert.deepEqual(rendered, [mapBody]);
});

test('Space Map preserves each copy\'s layer-list scroll position across refreshes', (t) => {
    const { document } = installFakeDOM(t);
    const spaces = { api: {
        getActiveLayer: () => 0,
        getContext: () => ({ type: 'personal' }),
        listLayers: () => [],
        listLayerComposition: () => [{
            id: 1, runtimeLayerId: 1, key: 'local:1', name: 'Overlay',
            source: 'local', overlay: true, priority: 0
        }]
    } };
    const spaceMap = new SpaceMap({ modules: {
        get: (id) => id === 'core.spaces' ? spaces : null
    } }, null);
    const bodies = [document.createElement('div'), document.createElement('div')];
    for (const body of bodies) {
        // Model DOM replacement and list lookup without layout in the fake DOM.
        Object.defineProperty(body, 'innerHTML', {
            set() {
                for (const child of [...body.children]) body.removeChild(child);
            }
        });
        body.querySelectorAll = (selector) => selector === '[data-layer-list]'
            ? findAllByTag(body, 'div').filter((node) => node.dataset.layerList)
            : [];
    }
    document.querySelectorAll = (selector) => selector === '.space-map-body' ? bodies : [];
    const listOf = (body) => body.querySelectorAll('[data-layer-list]')[0];

    for (const source of ['layers', 'local', 'network', 'overlays']) {
        for (const body of bodies) {
            body.dataset.tab = source === 'layers' ? 'layers' : 'map';
            body.dataset.mapSource = source;
            spaceMap._renderBody(body);
        }
        const oldLists = bodies.map(listOf);
        oldLists[0].scrollTop = 120;
        oldLists[1].scrollTop = 240;

        spaceMap._refreshAll();

        assert.deepEqual(bodies.map((body) => listOf(body).scrollTop), [120, 240], source);
        bodies.forEach((body, index) => assert.notEqual(listOf(body), oldLists[index],
            'refresh replaced the list DOM'));
        listOf(bodies[0]).scrollTop = 0;
        spaceMap._refreshAll();
        assert.equal(listOf(bodies[0]).scrollTop, 0, 'scrolling back to the top is preserved');
    }

    bodies[0].dataset.mapSource = 'network';
    spaceMap._renderBody(bodies[0]);
    assert.equal(listOf(bodies[0]).scrollTop, 0,
        'a different map source does not inherit the previous list\'s offset');
    listOf(bodies[0]).scrollTop = 120;
    bodies[0].dataset.tab = 'layers';
    spaceMap._renderBody(bodies[0]);
    assert.equal(listOf(bodies[0]).scrollTop, 0,
        'a different tab starts at the top');
});

test('Space Map can jump to the active layer spawn component', async (t) => {
    const { document } = installFakeDOM(t);
    const spawnPoint = {
        id: 'layer-spawn',
        type: 'space-spawn-point',
        enabled: true,
        properties: { x: 4, y: 5, z: 6, yaw: 90 }
    };
    const invocations = [];
    const notifications = [];
    const teleports = [];
    const spaces = { api: {
        getActiveLayer: () => 3,
        getContext: () => ({ type: 'personal' }),
        getSpaceComponents: () => [spawnPoint],
        listLayers: () => [],
        getSpaces: () => []
    } };
    const modules = new Map([
        ['core.spaces', spaces],
        ['core.components', { api: {
            invokeComponentAction(componentId, action) {
                invocations.push({ componentId, action });
                return true;
            }
        } }],
        ['core.ui', { api: {
            getWidget: () => null,
            teleportTo: (position) => { teleports.push(position); return true; },
            showNotification: (message) => notifications.push(message)
        } }]
    ]);
    const grid = { modules: { get: (id) => modules.get(id) || null } };
    const root = document.createElement('div');

    new SpaceMap(grid, { registerKind() {} })._renderMapTab(root, spaces);
    const [button] = findAllByClass(root, 'sm-spawn-btn');
    assert.ok(button);
    assert.equal(button.disabled, false);
    await button.onclick();
    assert.deepEqual(invocations, [{ componentId: spawnPoint.id, action: 'go-to-spawn' }]);
    assert.deepEqual(notifications, ['Moved to layer spawn']);

    spawnPoint.enabled = false;
    // An already-open map must resolve the destination again after an edit.
    await button.onclick();
    assert.equal(button.disabled, false);
    assert.deepEqual(teleports, [{ x: 0, y: 0, z: 0 }]);
    assert.equal(invocations.length, 1);

    // Missing components and the components module must not block the fallback.
    spaces.api.getSpaceComponents = () => [];
    modules.delete('core.components');
    const originRoot = document.createElement('div');
    new SpaceMap(grid, { registerKind() {} })._renderMapTab(originRoot, spaces);
    const [originButton] = findAllByClass(originRoot, 'sm-spawn-btn');
    assert.equal(originButton.disabled, false);
    assert.match(originButton.title, /world origin/);
    await originButton.onclick();
    assert.equal(originButton.disabled, false);
    assert.deepEqual(teleports, [{ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }]);
    assert.deepEqual(notifications, [
        'Moved to layer spawn', 'Moved to world origin', 'Moved to world origin'
    ]);

    const users = { type: 'space-users', properties: { disableTeleportToSpawn: true } };
    spaces.api.getSpaceComponents = () => [users];
    const restrictedRoot = document.createElement('div');
    new SpaceMap(grid, { registerKind() {} })._renderMapTab(restrictedRoot, spaces);
    const [restrictedButton] = findAllByClass(restrictedRoot, 'sm-spawn-btn');
    assert.equal(restrictedButton.disabled, true);
    assert.match(restrictedButton.title, /except for admins/);
    // The open map also checks policy at activation, before any teleport.
    await originButton.onclick();
    assert.equal(teleports.length, 2);
    users.properties = { disableTeleportation: true };
    await originButton.onclick();
    assert.equal(teleports.length, 2);
    modules.set('core.users', { api: { getCurrentUser: () => ({ publicKey: 'admin' }) } });
    modules.set('core.permissions', { api: { getLevel: () => 3 } });
    const adminRoot = document.createElement('div');
    new SpaceMap(grid, { registerKind() {} })._renderMapTab(adminRoot, spaces);
    const [adminButton] = findAllByClass(adminRoot, 'sm-spawn-btn');
    assert.equal(adminButton.disabled, false);
    await adminButton.onclick();
    assert.equal(teleports.length, 3);
});

test('Space Map separates loaded composition from layer loading controls', async (t) => {
    const { document } = installFakeDOM(t);
    const overlays = [];
    const reordered = [];
    const runtimeChanges = [];
    const layerEntries = [];
    let contextType = 'personal';
    const layers = [
        {
            id: 0, name: 'Home', spaceId: 'home', active: true,
            loaded: true, running: true, retained: false, overlay: false, priority: 3
        },
        {
            id: 2, name: 'Studio', spaceId: 'studio', active: false,
            loaded: true, running: true, retained: true, overlay: false, priority: 2
        },
        {
            id: 3, name: 'Workbench', spaceId: 'workbench', active: false,
            loaded: true, running: false, retained: false, overlay: false, priority: 1
        },
        {
            id: 4, name: 'Archive', spaceId: null, active: false,
            loaded: false, running: false, retained: false, overlay: false, priority: 0
        }
    ];
    const spaces = {
        api: {
            getActiveLayer: () => 0,
            getContext: () => ({ type: contextType }),
            getSpaceComponents: () => [],
            listLayers: () => layers,
            async switchLayer(layerId) {
                layerEntries.push({ context: contextType, layerId });
                return true;
            },
            async returnHome(layerId) {
                layerEntries.push({ context: contextType, layerId });
                return true;
            },
            async setLayerOverlay(layerId, enabled) {
                overlays.push({ layerId, enabled });
                return true;
            },
            reorderLayers(ids) {
                reordered.push(ids);
                return true;
            },
            async setLayerRuntimeLoaded(layerId, loaded) {
                runtimeChanges.push({ layerId, loaded });
                return true;
            }
        }
    };
    const modules = new Map([
        ['core.spaces', spaces],
        ['core.ui', { api: {
            getWidget: () => null,
            showNotification() {}
        } }]
    ]);
    const grid = { modules: { get: (id) => modules.get(id) || null } };
    const spaceMap = new SpaceMap(grid, { registerKind() {} });
    spaceMap._refreshAll = () => {};

    const mapRoot = document.createElement('div');
    spaceMap._renderMapTab(mapRoot, spaces);
    const mapRows = [];
    const collectRows = (node) => {
        if (node.dataset?.layerId !== undefined) mapRows.push(node);
        for (const child of node.children || []) collectRows(child);
    };
    collectRows(mapRoot);
    assert.deepEqual(mapRows.map((row) => Number(row.dataset.layerId)), [0, 2],
        'the Map omits unloaded layers');
    const mapButtons = findAllByTag(mapRoot, 'button');
    assert.equal(mapButtons.some(({ textContent }) => textContent === 'Clear'), false);
    const overlayButton = mapButtons.find(({ textContent }) => textContent === 'Overlay');
    assert.ok(overlayButton);
    await overlayButton.onclick();
    assert.deepEqual(overlays, [{ layerId: 2, enabled: true }]);

    const dragData = new Map();
    mapRows[1].listeners.get('dragstart')[0]({
        dataTransfer: {
            effectAllowed: 'none',
            setData(type, value) { dragData.set(type, value); }
        }
    });
    await mapRows[0].listeners.get('drop')[0]({
        preventDefault() {},
        dataTransfer: { getData: (type) => dragData.get(type) }
    });
    assert.deepEqual(reordered, [[2, 0]]);

    const layerRoot = document.createElement('div');
    spaceMap._renderLayersTab(layerRoot, spaces);
    const layerButtons = findAllByTag(layerRoot, 'button');
    const keepLoadedButton = layerButtons.find(
        ({ textContent }) => textContent === 'Keep Loaded'
    );
    assert.ok(keepLoadedButton);
    assert.equal(keepLoadedButton.title, 'Keep this layer runtime loaded after you leave');
    assert.equal(keepLoadedButton.getAttribute('aria-pressed'), 'false');
    assert.ok(layerButtons.some(({ textContent }) => textContent === 'Unload'));
    assert.ok(layerButtons.some(({ textContent }) => textContent === 'Load'));
    assert.equal(layerButtons.some(({ textContent }) => textContent === 'Clear'), false);
    const enterButtons = layerButtons.filter(({ dataset }) => dataset.layerEnterId);
    assert.deepEqual(enterButtons.map(({ dataset }) => Number(dataset.layerEnterId)), [2, 3, 4],
        'every inactive layer is enterable, including unloaded layers');
    assert.equal(enterButtons[0].title, 'Enter Studio');
    assert.equal(enterButtons[0].getAttribute('aria-label'), 'Enter Studio, Layer 2');
    await enterButtons[0].onclick();
    assert.deepEqual(layerEntries, [{ context: 'personal', layerId: 2 }]);
    await enterButtons[2].onclick();
    assert.deepEqual(layerEntries.at(-1), { context: 'personal', layerId: 4 },
        'entering an unloaded layer uses the navigation path that restores its content');

    contextType = 'plaza';
    const plazaLayerRoot = document.createElement('div');
    spaceMap._renderLayersTab(plazaLayerRoot, spaces);
    const plazaEnter = findAllByTag(plazaLayerRoot, 'button')
        .find(({ dataset }) => dataset.layerEnterId === '2');
    await plazaEnter.onclick();
    assert.deepEqual(layerEntries, [
        { context: 'personal', layerId: 2 },
        { context: 'personal', layerId: 4 },
        { context: 'plaza', layerId: 2 }
    ], 'entering a loaded layer from Plaza returns to that personal layer');
    contextType = 'personal';

    await keepLoadedButton.onclick();
    assert.deepEqual(runtimeChanges, [{ layerId: 0, loaded: true }]);
    await layerButtons.find(({ textContent }) => textContent === 'Unload').onclick();
    assert.deepEqual(runtimeChanges, [
        { layerId: 0, loaded: true },
        { layerId: 2, loaded: false }
    ]);

    layers[0].retained = true;
    const retainedLayerRoot = document.createElement('div');
    spaceMap._renderLayersTab(retainedLayerRoot, spaces);
    const unloadOnLeaveButton = findAllByTag(retainedLayerRoot, 'button').find(
        ({ textContent }) => textContent === 'Unload on Leave'
    );
    assert.ok(unloadOnLeaveButton);
    assert.equal(unloadOnLeaveButton.title, 'Let this layer runtime unload after you leave');
    assert.equal(unloadOnLeaveButton.getAttribute('aria-pressed'), 'true');
    await unloadOnLeaveButton.onclick();
    assert.deepEqual(runtimeChanges.at(-1), { layerId: 0, loaded: false });

    const viewTitles = layerButtons
        .map(({ title }) => title)
        .filter((title) => ['Cards', 'Compact list', 'Grid'].includes(title));
    assert.deepEqual(viewTitles, ['Cards', 'Compact list', 'Grid']);

    spaceMap._injectStyles();
    const styles = document.getElementById('space-map-styles')?.textContent || '';
    assert.match(styles, /\.sm-layer-item:hover \.sm-layer-enter-number[^}]*opacity: 0/s);
    assert.match(styles, /\.sm-layer-item:hover \.sm-layer-enter-icon[^}]*opacity: 1/s);
});

test('Space Map Map tab separates local layers from accessible network layers', async (t) => {
    const { document } = installFakeDOM(t);
    const visits = [];
    const overlays = [];
    const refreshes = [];
    let context = { type: 'visiting', owner: 'bob-key', targetLayer: 4 };
    const localLayers = [{
        id: 0,
        name: 'Home',
        spaceId: 'home',
        active: false,
        running: true,
        retained: true,
        overlay: false,
        priority: 1
    }];
    const networkLayers = [
        {
            ownerPublicKey: 'alice-key',
            ownerName: 'Alice',
            peerId: 'alice-peer',
            id: 2,
            name: 'Workshop',
            accessLevel: 2
        },
        {
            ownerPublicKey: 'bob-key',
            ownerName: 'Bob',
            peerId: 'bob-peer',
            id: 4,
            name: 'Gallery',
            accessLevel: 1
        }
    ];
    const spaces = {
        manager: { loadPersonalLayer: async () => true, loadPlaza: async () => true },
        api: {
            getActiveLayer: () => -2,
            getContext: () => context,
            getSpaceComponents: () => [],
            listLayers: () => localLayers,
            listLayerComposition: () => [],
            listNetworkLayers: () => networkLayers,
            refreshNetworkLayers(options = {}) {
                refreshes.push(options);
                return 2;
            },
            async enterUserLayer(ownerPublicKey, layerId) {
                visits.push({ ownerPublicKey, layerId });
                return true;
            },
            async setNetworkLayerOverlay(ownerPublicKey, layerId, enabled) {
                overlays.push({ ownerPublicKey, layerId, enabled });
                return true;
            }
        }
    };
    const modules = new Map([
        ['core.spaces', spaces],
        ['core.network', { api: {
            getConnectionStatus: () => 'connected',
            getPeers: () => [
                { id: 'alice-peer', publicKey: 'alice-key', name: 'Alice' },
                { id: 'bob-peer', publicKey: 'bob-key', name: 'Bob' }
            ]
        } }],
        ['core.ui', { api: {
            getWidget: () => null,
            showNotification() {}
        } }]
    ]);
    const grid = { modules: { get: (id) => modules.get(id) || null } };
    const spaceMap = new SpaceMap(grid, { registerKind() {} });
    spaceMap._refreshAll = () => {};

    const localRoot = document.createElement('div');
    spaceMap._renderMapTab(localRoot, spaces);
    assert.deepEqual(
        findAllByClass(localRoot, 'sm-map-tab').map((tab) => tab.textContent),
        ['Local', 'Network']
    );
    assert.deepEqual(
        findAllByClass(localRoot, 'sm-layer-item').map((row) => row.dataset.layerId),
        ['0'],
        'Local keeps the existing personal-layer composition'
    );

    const networkRoot = document.createElement('div');
    networkRoot.dataset.mapSource = 'network';
    spaceMap._renderMapTab(networkRoot, spaces);
    await new Promise((resolve) => setImmediate(resolve));
    const networkRows = findAllByClass(networkRoot, 'sm-network-layer-item');
    assert.deepEqual(
        networkRows.map((row) => [
            row.dataset.networkLayerOwner,
            Number(row.dataset.networkLayerId)
        ]),
        [['alice-key', 2], ['bob-key', 4]]
    );
    assert.equal(
        findAllByClass(networkRows[0], 'sm-layer-sub')[0].textContent,
        'Alice · Editor'
    );
    assert.ok(findAllByTag(networkRows[1], 'span').some(
        (element) => element.textContent === 'Viewing'
    ));

    const buttons = findAllByTag(networkRoot, 'button');
    await buttons.find((button) => button.textContent === 'Visit').onclick();
    assert.deepEqual(visits, [{ ownerPublicKey: 'alice-key', layerId: 2 }]);
    await buttons.find((button) => button.textContent === 'Overlay').onclick();
    assert.deepEqual(overlays, [{
        ownerPublicKey: 'alice-key',
        layerId: 2,
        enabled: true
    }]);
    buttons.find((button) => button.textContent === 'Refresh').onclick();
    assert.deepEqual(refreshes, [{}, { force: true }]);

    context = { type: 'plaza', owner: null, targetLayer: -1 };
    const plazaLocalRoot = document.createElement('div');
    spaceMap._renderMapTab(plazaLocalRoot, spaces);
    const localOverlay = findAllByTag(plazaLocalRoot, 'button')
        .find((button) => button.textContent === 'Overlay');
    assert.equal(localOverlay.disabled, true);

    const plazaNetworkRoot = document.createElement('div');
    plazaNetworkRoot.dataset.mapSource = 'network';
    spaceMap._renderMapTab(plazaNetworkRoot, spaces);
    await new Promise((resolve) => setImmediate(resolve));
    const plazaNetworkOverlays = findAllByTag(plazaNetworkRoot, 'button')
        .filter((button) => button.textContent === 'Overlay');
    assert.equal(plazaNetworkOverlays.length, 2);
    assert.equal(plazaNetworkOverlays.every((button) => button.disabled), true,
        'Plaza disables overlay actions that cannot produce visible composition layers');
});

test('Space Map shows Overlays only for an active composition and manages mixed layers', async (t) => {
    const { document } = installFakeDOM(t);
    const activations = [];
    const localOverlays = [];
    const networkOverlays = [];
    const reorderings = [];
    let composition = [
        {
            key: 'local:0',
            runtimeLayerId: 0,
            source: 'local',
            id: 0,
            name: 'Home',
            ownerName: 'You',
            active: true,
            overlay: false,
            priority: 3
        },
        {
            key: 'network:alice-key:2',
            runtimeLayerId: -2,
            source: 'network',
            id: 2,
            name: 'Workshop',
            ownerPublicKey: 'alice-key',
            ownerName: 'Alice',
            active: false,
            overlay: true,
            priority: 2
        },
        {
            key: 'local:3',
            runtimeLayerId: 3,
            source: 'local',
            id: 3,
            name: 'Reference',
            ownerName: 'You',
            active: false,
            overlay: true,
            priority: 1
        }
    ];
    const spaces = {
        manager: { loadPersonalLayer: async () => true, loadPlaza: async () => true },
        api: {
            getActiveLayer: () => 0,
            getContext: () => ({ type: 'personal' }),
            getSpaceComponents: () => [],
            listLayers: () => [],
            listLayerComposition: () => composition,
            async activateLayerComposition(runtimeLayerId) {
                activations.push(runtimeLayerId);
                return true;
            },
            async setLayerOverlay(layerId, enabled) {
                localOverlays.push({ layerId, enabled });
                return true;
            },
            async setNetworkLayerOverlay(ownerPublicKey, layerId, enabled) {
                networkOverlays.push({ ownerPublicKey, layerId, enabled });
                return true;
            },
            reorderLayerComposition(runtimeLayerIds) {
                reorderings.push(runtimeLayerIds);
                return true;
            }
        }
    };
    const modules = new Map([
        ['core.spaces', spaces],
        ['core.ui', { api: {
            getWidget: () => null,
            showNotification() {}
        } }]
    ]);
    const grid = { modules: { get: (id) => modules.get(id) || null } };
    const spaceMap = new SpaceMap(grid, { registerKind() {} });
    spaceMap._refreshAll = () => {};

    const root = document.createElement('div');
    root.dataset.mapSource = 'overlays';
    spaceMap._renderMapTab(root, spaces);
    assert.deepEqual(
        findAllByClass(root, 'sm-map-tab').map((tab) => tab.textContent),
        ['Local', 'Network', 'Overlays']
    );
    const rows = findAllByClass(root, 'sm-layer-item');
    assert.deepEqual(
        rows.map((row) => Number(row.dataset.compositionLayerId)),
        [0, -2, 3]
    );
    assert.equal(rows[0].draggable, false);
    assert.equal(rows[1].draggable, true);

    await findAllByTag(rows[1], 'button')
        .find((button) => button.textContent === 'Switch').onclick();
    assert.deepEqual(activations, [-2]);
    await findAllByTag(rows[1], 'button')
        .find((button) => button.textContent === 'Turn Off').onclick();
    assert.deepEqual(networkOverlays, [{
        ownerPublicKey: 'alice-key',
        layerId: 2,
        enabled: false
    }]);
    await findAllByTag(rows[2], 'button')
        .find((button) => button.textContent === 'Turn Off').onclick();
    assert.deepEqual(localOverlays, [{ layerId: 3, enabled: false }]);

    const dragData = new Map();
    rows[2].listeners.get('dragstart')[0]({
        dataTransfer: {
            effectAllowed: 'none',
            setData(type, value) { dragData.set(type, value); }
        }
    });
    rows[1].listeners.get('drop')[0]({
        preventDefault() {},
        dataTransfer: { getData: (type) => dragData.get(type) }
    });
    assert.deepEqual(reorderings, [[3, -2]]);

    composition = [composition[0]];
    const localOnlyRoot = document.createElement('div');
    localOnlyRoot.dataset.mapSource = 'overlays';
    spaceMap._renderMapTab(localOnlyRoot, spaces);
    assert.equal(localOnlyRoot.dataset.mapSource, 'local');
    assert.deepEqual(
        findAllByClass(localOnlyRoot, 'sm-map-tab').map((tab) => tab.textContent),
        ['Local', 'Network']
    );
});

test('each Space Map save row can overwrite that save with the current world', async (t) => {
    const { document } = installFakeDOM(t);
    const overwrites = [];
    const notifications = [];
    const save = {
        id: 'checkpoint-1',
        name: 'Checkpoint',
        createdAt: 1_750_000_000_000,
        objectCount: 3,
        source: { layerName: 'Owned Layer' }
    };
    const spaces = { api: {
        canRestoreWorldSave: () => true,
        listWorldSaves: () => [save],
        async overwriteWorldSave(saveId) {
            overwrites.push(saveId);
            return save;
        }
    } };
    const modules = new Map([
        ['core.spaces', spaces],
        ['core.ui', { api: {
            showNotification: (message) => notifications.push(message)
        } }]
    ]);
    const grid = { modules: { get: (id) => modules.get(id) || null } };
    const root = document.createElement('div');
    const spaceMap = new SpaceMap(grid, { registerKind() {} });
    let refreshes = 0;
    spaceMap._refreshAll = () => { refreshes++; };

    spaceMap._renderSavesTab(root, spaces);
    const saveRow = (() => {
        const visit = (node) => {
            if (node.className?.split?.(/\s+/).includes('sm-save-item')) return node;
            for (const child of node.children || []) {
                const found = visit(child);
                if (found) return found;
            }
            return null;
        };
        return visit(root);
    })();
    assert.equal(saveRow.draggable, true);
    const dragData = new Map();
    const dataTransfer = {
        effectAllowed: 'none',
        setData(type, value) { dragData.set(type, value); }
    };
    saveRow.listeners.get('dragstart')[0]({ dataTransfer });
    assert.equal(dataTransfer.effectAllowed, 'copy');
    assert.deepEqual(JSON.parse(dragData.get(WORLD_SAVE_DRAG_MIME)), {
        saveId: save.id
    });
    const overwriteButton = findAllByTag(root, 'button').find(
        (button) => button.dataset.focusKey === `save-${save.id}`
    );
    assert.ok(overwriteButton);
    assert.equal(overwriteButton.textContent, 'Save');
    assert.equal(
        overwriteButton.getAttribute('aria-label'),
        'Overwrite Checkpoint with the current world'
    );

    await overwriteButton.onclick();

    assert.deepEqual(overwrites, [save.id]);
    assert.deepEqual(notifications, ['Updated “Checkpoint”']);
    assert.equal(refreshes, 1);
});

test('World Library labels protected core and module templates without conflating trust', (t) => {
    const { document } = installFakeDOM(t);
    const spaces = { api: {
        canRestoreWorldSave: () => true,
        listWorldEntries: () => [{
            id: 'space-template:home',
            kind: 'space-template',
            protected: true,
            builtIn: true,
            owner: 'core.spaces',
            name: 'Home',
            createdAt: null,
            objectCount: 3,
            source: { layerName: 'Built-in Space' }
        }, {
            id: 'space-template:ext.weather:studio',
            kind: 'space-template',
            protected: true,
            builtIn: false,
            owner: 'ext.weather',
            name: 'Weather Studio',
            createdAt: null,
            objectCount: 1,
            source: { layerName: 'Module: ext.weather' }
        }]
    } };
    const modules = new Map([
        ['core.spaces', spaces],
        ['core.ui', { api: { showNotification() {} } }]
    ]);
    const grid = { modules: { get: (id) => modules.get(id) || null } };
    const root = document.createElement('div');

    new SpaceMap(grid, { registerKind() {} })._renderSavesTab(root, spaces);
    const rows = findAllByClass(root, 'sm-save-item');
    const coreRow = rows.find((row) => row.title.startsWith('Home '));
    const moduleRow = rows.find((row) => row.title.startsWith('Weather Studio '));
    assert.match(coreRow.title, /protected built-in world template/);
    assert.match(moduleRow.title, /protected module template from ext\.weather/);
    assert.doesNotMatch(moduleRow.title, /built-in/);

    const corePreview = findAllByClass(coreRow, 'sm-save-preview')[0];
    const modulePreview = findAllByClass(moduleRow, 'sm-save-preview')[0];
    assert.equal(corePreview.getAttribute('aria-label'), 'Built-in template Home');
    assert.equal(
        modulePreview.getAttribute('aria-label'),
        'Module template Weather Studio from ext.weather'
    );
    assert.equal(findAllByClass(corePreview, 'sm-save-preview-empty')[0].textContent, 'Built in');
    assert.equal(findAllByClass(modulePreview, 'sm-save-preview-empty')[0].textContent, 'Module');
});

test('a save thumbnail context menu can clear its preview', async (t) => {
    const { document } = installFakeDOM(t);
    const clears = [];
    const contextMenus = [];
    const notifications = [];
    const save = {
        id: 'preview-save',
        name: 'Picture checkpoint',
        createdAt: 1_750_000_000_000,
        objectCount: 1,
        source: { layerName: 'Owned Layer' },
        preview: {
            dataUrl: 'data:image/webp;base64,WlpaWg==',
            mimeType: 'image/webp',
            width: 640,
            height: 360,
            byteLength: 4
        }
    };
    const spaces = { api: {
        canRestoreWorldSave: () => true,
        listWorldSaves: () => [save],
        async clearWorldSavePreview(saveId) {
            clears.push(saveId);
            return true;
        }
    } };
    const modules = new Map([
        ['core.spaces', spaces],
        ['core.ui', { api: {
            showContextMenu: (x, y, items, context) => contextMenus.push({ x, y, items, context }),
            showNotification: (message) => notifications.push(message)
        } }]
    ]);
    const grid = { modules: { get: (id) => modules.get(id) || null } };
    const root = document.createElement('div');
    const spaceMap = new SpaceMap(grid, { registerKind() {} });
    let refreshes = 0;
    spaceMap._refreshAll = () => { refreshes++; };

    spaceMap._renderSavesTab(root, spaces);
    const findByClass = (node, className) => {
        if (node.className?.split?.(/\s+/).includes(className)) return node;
        for (const child of node.children || []) {
            const found = findByClass(child, className);
            if (found) return found;
        }
        return null;
    };
    const thumbnail = findByClass(root, 'sm-save-preview');
    assert.ok(thumbnail);
    let prevented = false;
    let stopped = false;
    thumbnail.listeners.get('contextmenu')[0]({
        clientX: 41,
        clientY: 53,
        preventDefault() { prevented = true; },
        stopPropagation() { stopped = true; }
    });
    assert.equal(prevented, true);
    assert.equal(stopped, true);
    assert.equal(contextMenus.length, 1);
    assert.deepEqual(contextMenus[0].context, { saveId: save.id });
    const clearItem = contextMenus[0].items.find((item) => item.label === 'Clear Preview');
    assert.ok(clearItem);

    clearItem.action();
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepEqual(clears, [save.id]);
    assert.deepEqual(notifications, ['Cleared preview for “Picture checkpoint”']);
    assert.equal(refreshes, 1);
});

test('Space Map Saves imports native OS file drops from files and items', async (t) => {
    const { document } = installFakeDOM(t);
    const grid = { modules: { get: () => null } };
    const spaceMap = new SpaceMap(grid, { registerKind() {} });
    const imports = [];
    spaceMap._importWorldSaveSources = async (sources) => {
        imports.push(sources);
        return sources.length;
    };
    const list = document.createElement('div');
    list.classList = { add() {}, remove() {} };
    spaceMap._installSaveListDropHandlers(list);

    const saveFile = new Blob(['save'], { type: 'application/octet-stream' });
    Object.defineProperty(saveFile, 'name', { value: 'Desktop.grid-save' });
    const ordinaryFile = new Blob(['notes'], { type: 'text/plain' });
    Object.defineProperty(ordinaryFile, 'name', { value: 'notes.txt' });
    const makeEvent = (dataTransfer) => {
        let prevented = false;
        let stopped = false;
        return {
            dataTransfer,
            preventDefault() { prevented = true; },
            stopPropagation() { stopped = true; },
            get prevented() { return prevented; },
            get stopped() { return stopped; }
        };
    };

    const filesTransfer = {
        types: ['Files'],
        files: [saveFile, ordinaryFile],
        items: [],
        dropEffect: 'none'
    };
    const dragover = makeEvent(filesTransfer);
    list.listeners.get('dragover')[0](dragover);
    assert.equal(dragover.prevented, true);
    assert.equal(dragover.stopped, true);
    assert.equal(filesTransfer.dropEffect, 'copy');

    const fileDrop = makeEvent(filesTransfer);
    await list.listeners.get('drop')[0](fileDrop);
    assert.equal(fileDrop.prevented, true);
    assert.equal(fileDrop.stopped, true);
    assert.deepEqual(imports[0], [{ meta: saveFile, blob: saveFile }]);

    const itemSave = new Blob(['item-save']);
    Object.defineProperty(itemSave, 'name', { value: 'Item.grid-save' });
    const itemDrop = makeEvent({
        types: ['Files'],
        files: [],
        items: [{ kind: 'file', getAsFile: () => itemSave }]
    });
    await list.listeners.get('drop')[0](itemDrop);
    assert.deepEqual(imports[1], [{ meta: itemSave, blob: itemSave }]);
});

test('Space Map Access tab changes visibility and creates explicit grants', (t) => {
    const { document } = installFakeDOM(t);
    const changes = [];
    const layerPermissions = { visibility: 'private', users: {} };
    const spaces = { api: {
        getActiveLayer: () => 2,
        listLayers: () => [{ id: 2, name: 'Workshop', owner: 'owner-key', active: true }]
    } };
    const permissions = { api: {
        can: () => true,
        getLayerPermissions: () => layerPermissions,
        setLayerVisibility(layerId, visibility) {
            changes.push({ type: 'visibility', layerId, visibility });
            layerPermissions.visibility = visibility;
            return true;
        },
        grant(publicKey, level, layerId) {
            changes.push({ type: 'grant', publicKey, level, layerId });
            layerPermissions.users[publicKey] = level;
            return true;
        },
        revoke: () => true,
        clearUserPermission: () => true
    } };
    const modules = new Map([
        ['core.spaces', spaces],
        ['core.permissions', permissions],
        ['core.users', { api: {
            getCurrentUser: () => ({ publicKey: 'owner-key' }),
            getFriends: () => [{ publicKey: 'friend-key', alias: 'Taylor' }],
            getRemoteUsers: () => []
        } }],
        ['core.presence', { api: { getRemotePresences: () => [] } }],
        ['core.ui', { api: { showNotification() {} } }]
    ]);
    const grid = { modules: { get: (id) => modules.get(id) || null } };
    const root = document.createElement('div');
    const spaceMap = new SpaceMap(grid, { registerKind() {} });
    let refreshes = 0;
    spaceMap._refreshAll = () => { refreshes++; };

    spaceMap._renderAccessTab(root, spaces);
    const friendsButton = findAllByTag(root, 'button').find(
        (button) => button.children?.[0]?.textContent === 'Friends'
    );
    assert.ok(friendsButton);
    assert.equal(friendsButton.getAttribute('aria-pressed'), 'false');
    friendsButton.onclick();
    assert.deepEqual(changes[0], { type: 'visibility', layerId: 2, visibility: 'friends' });

    const knownPeople = findAllByTag(root, 'select').find(
        (select) => select.dataset.focusKey === 'access-known-person'
    );
    const keyInput = findAllByTag(root, 'input').find(
        (input) => input.getAttribute('aria-label') === 'Public key'
    );
    knownPeople.value = 'friend-key';
    knownPeople.onchange();
    assert.equal(keyInput.value, 'friend-key');

    const grantButton = findAllByTag(root, 'button').find(
        (button) => button.textContent === 'Add access'
    );
    grantButton.onclick();
    assert.deepEqual(changes[1], {
        type: 'grant', publicKey: 'friend-key', level: 1, layerId: 2
    });
    assert.equal(refreshes, 2);

    const rerendered = document.createElement('div');
    spaceMap._renderAccessTab(rerendered, spaces);
    const personName = findAllByTag(rerendered, 'span').find(
        (span) => span.className === 'sm-access-person-name'
    );
    assert.equal(personName.textContent, 'Taylor');
    const role = findAllByTag(rerendered, 'select').find(
        (select) => select.dataset.focusKey === 'access-role-friend-key'
    );
    assert.equal(role.value, '1');
});

test('Space Map Access names an offline peer from the known-peer directory', (t) => {
    const { document } = installFakeDOM(t);
    const layerPermissions = { visibility: 'private', users: { 'friend-key': 2 } };
    const spaces = { api: {
        getActiveLayer: () => 2,
        listLayers: () => [{ id: 2, name: 'Workshop', owner: 'owner-key', active: true }]
    } };
    const modules = new Map([
        ['core.spaces', spaces],
        ['core.permissions', { api: {
            can: () => true,
            getLayerPermissions: () => layerPermissions,
            grant: () => true,
            revoke: () => true,
            clearUserPermission: () => true
        } }],
        // Nobody is connected: the live roster and presence are both empty,
        // and the stored friend record carries no name of its own.
        ['core.users', { api: {
            getCurrentUser: () => ({ publicKey: 'owner-key' }),
            getKnownPeers: () => [
                { publicKey: 'friend-key', name: 'Taylor', lastSeen: 20 },
                { publicKey: 'nameless-key', name: '', lastSeen: 5 }
            ],
            getFriends: () => [{ publicKey: 'friend-key', status: 'offline' }],
            getRemoteUsers: () => []
        } }],
        ['core.presence', { api: { getRemotePresences: () => [] } }],
        ['core.ui', { api: { showNotification() {} } }]
    ]);
    const grid = { modules: { get: (id) => modules.get(id) || null } };
    const root = document.createElement('div');
    const spaceMap = new SpaceMap(grid, { registerKind() {} });
    spaceMap._refreshAll = () => {};

    spaceMap._renderAccessTab(root, spaces);

    const personName = findAllByTag(root, 'span').find(
        (span) => span.className === 'sm-access-person-name'
    );
    assert.equal(personName.textContent, 'Taylor');
    const role = findAllByTag(root, 'select').find(
        (select) => select.dataset.focusKey === 'access-role-friend-key'
    );
    assert.equal(role.value, '2');

    // A remembered key with no name adds nothing worth choosing.
    const knownPeople = findAllByTag(root, 'select').find(
        (select) => select.dataset.focusKey === 'access-known-person'
    );
    assert.deepEqual(
        knownPeople.children.map((option) => option.value),
        ['', 'friend-key']
    );
});

test('Space Map Access dropdowns give native option popups a dark palette', (t) => {
    const { document } = installFakeDOM(t);
    const spaceMap = new SpaceMap({ modules: { get: () => null } }, { registerKind() {} });
    spaceMap._injectStyles();

    const styles = document.getElementById('space-map-styles')?.textContent || '';
    assert.match(
        styles,
        /\.sm-access-select,\s*\.sm-access-role\s*\{\s*color-scheme:\s*dark;/
    );
    assert.match(
        styles,
        /\.sm-access-select option,\s*\.sm-access-role option\s*\{[^}]*background-color:\s*#202230;[^}]*color:\s*#fff;/s
    );
});

test('Space Map tab strips scroll instead of squeezing their labels', (t) => {
    const { document } = installFakeDOM(t);
    const spaceMap = new SpaceMap({ modules: { get: () => null } }, { registerKind() {} });
    spaceMap._injectStyles();

    // Five sections stop fitting long before a window reaches its minimum
    // width, and a clipped label is worse than a strip that scrolls.
    const styles = document.getElementById('space-map-styles')?.textContent || '';
    assert.match(styles, /\.sm-tabs\s*\{[^}]*overflow-x:\s*auto;/s);
    assert.match(styles, /\.sm-tab\s*\{[^}]*min-width:\s*max-content;/s);
    assert.match(styles, /\.sm-map-tabs\s*\{[^}]*overflow-x:\s*auto;/s);

    const root = document.createElement('div');
    root.dataset.mapSource = 'local';
    const strip = spaceMap._buildMapSourceTabs(root, {
        api: { listLayerComposition: () => [] }
    });
    strip.scrollWidth = 300;
    strip.clientWidth = 150;
    strip.scrollLeft = 0;

    const event = strip.dispatch('wheel', { deltaX: 0, deltaY: 90, deltaMode: 0 });

    assert.equal(strip.scrollLeft, 90, 'hovering the strip is enough to reach the last tab');
    assert.equal(event.defaultPrevented, true);
});

test('Space Map Access identity listeners detach from a replaced users module', () => {
    const calls = [];
    const makeUsers = (name) => ({
        api: {
            on: (event) => calls.push(`${name}:on:${event}`),
            off: (event) => calls.push(`${name}:off:${event}`)
        },
        friends: {
            on: (event) => calls.push(`${name}:on:${event}`),
            off: (event) => calls.push(`${name}:off:${event}`)
        }
    });
    let users = makeUsers('old');
    const spaceMap = new SpaceMap({ modules: {
        get: (id) => id === 'core.users' ? users : null
    } }, null);
    spaceMap._accessIdentityRefresh = () => {};

    spaceMap._bindAccessIdentityListeners();
    users = makeUsers('new');
    spaceMap._unbindAccessIdentityListeners();
    spaceMap._bindAccessIdentityListeners();

    assert.ok(calls.includes('old:off:user-joined'));
    assert.ok(calls.includes('old:off:friend-removed'));
    assert.ok(calls.includes('new:on:user-joined'));
    assert.ok(calls.includes('new:on:friend-removed'));
});

test('Space Map spawn lookup survives the production browser transform', async () => {
    const source = `globalThis.getLayerSpawnPoint = (${getLayerSpawnPoint.toString()});`;
    const transformed = await transform(source, {
        target: 'chrome87',
        minify: true,
        format: 'iife'
    });
    const sandbox = {};
    vm.runInNewContext(transformed.code, sandbox);

    const component = sandbox.getLayerSpawnPoint({ api: {
        getActiveLayer: () => 7,
        getSpaceComponents: (layerId) => [{
            id: 'layer-spawn',
            type: 'space-spawn-point',
            enabled: true,
            layerId
        }]
    } });
    assert.equal(component.id, 'layer-spawn');
    assert.equal(component.layerId, 7);
});
