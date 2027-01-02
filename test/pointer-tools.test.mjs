// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { choices } from '../src/modules/core/ui/PointerPalette.js';
import { DEFAULT_TOOLBAR_WIDTH, drawers, moveTool, pointerLayout, sortedTools, toolbarWidth } from '../src/modules/core/ui/PointerLayout.js';
import { drawingRegion, matchingInk } from "../src/modules/core/ui/DrawingRegion.js";
import { hexToInk, inkToHex } from "../src/modules/core/ui/InkPicker.js";
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import SceneModule from '../src/modules/core/scene/index.js';
import { FlatlandDepthManager } from '../src/core/FlatlandDepth.js';
import { PointerTools, normalizePointerTools } from '../src/modules/core/ui/PointerTools.js';
import { StrokeEntity, createStrokeGeometry, MAX_STROKE_POINTS } from '../src/modules/core/entities/default/StrokeEntity.js';
import { WorldInteractions } from '../src/modules/core/ui/WorldInteractions.js';

const drawing = () => ({
    position: { x: 1, y: 2, z: 3 }, rotation: { x: 0, y: 0, z: 0 },
    strokePoints: [[0, 0, 0], [1, 0, 0], [1, 1, 0]],
    strokeNormal: [0, 0, 1], strokeWidth: 0.08, color: '#ffcc00'
});

test('assignments are independent and recover corrupt preferences within bounds', () => {
    assert.deepEqual(normalizePointerTools(), { left: 'default', right: 'default', drawingTool: 'brush', opacity: 1, leftDragCamera: false, rightDragCamera: true, leftClickSelection: false, leftDragSelection: true, width: 0.04, thickness: 0.01, eraserMode: 'sections', eraserSize: 0.2, distance: 3, flatDrawing: false, color: '#ffcc00' });
    const tools = new PointerTools({ modules: {} }, {}, {});
    tools.preferences = normalizePointerTools({ right: 'draw', width: -3, distance: Infinity, color: '<bad>' });
    assert.equal(tools.isAssigned(0), false);
    assert.equal(tools.isAssigned(2), true);
    assert.equal(tools.isAssigned(1), false);
    assert.equal(tools.preferences.width, 0.005);
    assert.equal(tools.preferences.distance, 3);
    assert.equal(tools.preferences.color, '#ffcc00');
    tools.grid.modules.getState = () => 'disabled';
    assert.equal(tools.isAssigned(2), false);
});

test('saved drawing reconstructs real mesh geometry and transforms and disposes cleanly', async () => {
    const grid = { modules: { get: () => null } };
    const first = new StrokeEntity('stroke', 'core:stroke', drawing(), grid);
    await first.onCreate();
    assert.ok(first.mesh.isMesh);
    assert.equal(first.mesh.material.side, THREE.DoubleSide);
    assert.deepEqual(first.mesh.position.toArray(), [1, 2, 3]);
    const restored = new StrokeEntity('stroke', 'core:stroke', JSON.parse(JSON.stringify(first.data)), grid);
    await restored.onCreate();
    assert.deepEqual([...restored.mesh.geometry.attributes.position.array], [...first.mesh.geometry.attributes.position.array]);
    let disposed = 0;
    first.mesh.geometry.addEventListener('dispose', () => disposed++);
    first.mesh.material.addEventListener('dispose', () => disposed++);
    first.onDestroy();
    assert.equal(disposed, 2);
    restored.onDestroy();
});

test('left click selection defaults off and persists independently of drag selection', (t) => {
    const h = harness(t);
    h.tools.setPreferences({ leftClickSelection: true });
    assert.equal(h.tools.isClickSelectionEnabled(0), true);
    assert.equal(h.tools.isClickSelectionEnabled(2), false);
    assert.equal(h.tools.isAssigned(0), false);
    assert.equal(h.tools.isDragSelectionEnabled(0), false);
    assert.equal(normalizePointerTools(h.tools.preferences).leftClickSelection, true);
    h.tools.setPreferences({ leftDragSelection: true });
    assert.equal(h.tools.isClickSelectionEnabled(0), true);
    assert.equal(h.tools.isDragSelectionEnabled(0), true);
    assert.equal(normalizePointerTools(h.tools.preferences).leftDragSelection, true);
    h.tools.setPreferences({ leftClickSelection:false });
    assert.equal(h.tools.isDragSelectionEnabled(0), true);
    h.tools.setPreferences({ leftClickSelection:true, leftDragSelection:false });
    assert.equal(h.tools.isClickSelectionEnabled(0), true);
    assert.equal(h.tools.preferences.leftDragCamera, false);
    h.tools.setPreferences({ leftClickSelection: true, leftDragCamera: true });
    assert.equal(h.tools.isClickSelectionEnabled(0), true);
    assert.equal(h.tools.isLeftDragCameraEnabled(), true);
    h.tools.selectTool('left', 'draw');
    assert.equal(h.tools.isClickSelectionEnabled(0), false);
    assert.equal(h.tools.isDragSelectionEnabled(0), false);
    h.tools.selectTool('left', 'default');
    assert.equal(h.tools.isDragSelectionEnabled(0), true);
    assert.equal(h.tools.isClickSelectionEnabled(0), false);
});

test('obsolete right drag selection never arms a marquee or disables right camera drag', (t) => {
    const h = harness(t);
    h.tools.setPreferences({ rightDragSelection: true });
    assert.equal(h.tools.isDragSelectionEnabled(2), false);
    assert.equal(h.tools.isRightDragCameraEnabled(), true);
    assert.equal(Object.hasOwn(normalizePointerTools({ rightDragSelection: true }), 'rightDragSelection'), false);
    let emitted = 0, locks = 0;
    const scene = { renderer: { domElement: { requestPointerLock() { locks++; } } }, grid: { modules: {
        get: () => ({ api: { isPointerDragSelectionEnabled: () => true,
            isRightDragCameraEnabled: () => true, isPointerToolAssigned: () => false } }),
        emit: () => { emitted++; }
    } } };
    SceneModule.onCanvasMouseDown.call(scene, h.event({ target: scene.renderer.domElement, button: 2 }));
    assert.equal(emitted, 0);
    assert.equal(scene.rightDown.moved, false, 'stationary right click still arms the menu');
    SceneModule.onWindowMouseMove.call(scene, { movementX: 7, movementY: 0 });
    assert.equal(scene.rightDown.moved, true);
    assert.equal(locks, 1);
    const wi = new WorldInteractions(h.tools.grid);
    wi.pointerTools = { isDragSelectionEnabled: () => true };
    wi._onWorldMouseDown({ screenX: 0, screenY: 0, button: 2 });
    assert.equal(wi.boxState, null, 'world route rejects right selection even with an outdated provider');
});

test('dots render and malformed or oversized persisted strokes are refused', () => {
    const dot = createStrokeGeometry({ ...drawing(), strokePoints: [[0, 0, 0]] });
    assert.equal(dot.attributes.position.count, 36);
    dot.computeBoundingBox();
    assert.ok(dot.boundingBox.max.x > dot.boundingBox.min.x);
    dot.dispose();
    for (const strokePoints of [[], [[NaN, 0, 0]], [[Infinity, 0, 0]], Array(MAX_STROKE_POINTS + 1).fill([0, 0, 0])]) {
        assert.throws(() => createStrokeGeometry({ ...drawing(), strokePoints }));
    }
});

function harness(t, mode = 'perspective') {
    const savedDocument = globalThis.document;
    const savedWindow = globalThis.window;
    const listeners = new Map();
    const events = new Map();
    const dom = {
        addEventListener(event, handler) { (listeners.get(event) || listeners.set(event, new Set()).get(event)).add(handler); },
        removeEventListener(event, handler) { listeners.get(event)?.delete(handler); }
    };
    globalThis.window = dom;
    const canvas = {
        capture: false,
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }),
        setPointerCapture() { this.capture = true; },
        hasPointerCapture() { return this.capture; },
        releasePointerCapture() { this.capture = false; }
    };
    let target = canvas;
    globalThis.document = { ...dom, activeElement: null, querySelectorAll: () => [], elementFromPoint: () => target };
    t.after(() => { globalThis.document = savedDocument; globalThis.window = savedWindow; });
    const camera = mode === 'flatland'
        ? new THREE.OrthographicCamera(-4, 4, 3, -3, 0.1, 100)
        : new THREE.PerspectiveCamera(60, 4 / 3, 0.1, 100);
    if (mode === 'flatland') { camera.position.set(0, 10, 0); camera.up.set(0, 0, -1); camera.lookAt(0, 0, 0); }
    camera.updateMatrixWorld();
    const scene = { camera, scene: new THREE.Scene(), renderer: { domElement: canvas }, api: { getViewMode: () => mode } };
    let allow = true;
    const placements = [];
    const grid = {
        moduleId: 'core.ui',
        storage: { get: () => ({ left: 'draw' }), set() {} },
        modules: {
            on(event, handler) { (events.get(event) || events.set(event, new Set()).get(event)).add(handler); },
            off(event, handler) { events.get(event)?.delete(handler); },
            get(id) {
                if (id === 'core.scene') return scene;
                if (id === 'core.ui') return { api: { spawnEntityFromData: (...args) => { placements.push(args); return null; } } };
                return null;
            }
        }
    };
    const tools = new PointerTools(grid, { registerKind: () => () => {}, windows:new Map([['drawing', { kind:'core.ui:drawing-tools', activate() {} }]]), create() {} }, { _canLocally: () => allow });
    tools.init();
    t.after(() => tools.destroy());
    const event = (overrides = {}) => ({ button: 0, buttons: 1, pointerId: 1, clientX: 400, clientY: 300, preventDefault() {}, stopPropagation() {}, ...overrides });
    return { tools, event, canvas, scene, placements, listeners, events, setTarget(value) { target = value; }, setAllowed(value) { allow = value; } };
}

test('regular drawing freezes its plane and commits one persisted object on matching release', async (t) => {
    const h = harness(t);
    h.tools.begin(h.event());
    assert.equal(h.canvas.capture, true);
    assert.equal(h.tools.session.points[0].z, -3);
    h.scene.camera.position.set(5, 3, 7);
    h.scene.camera.updateMatrixWorld();
    h.tools.move(h.event({ clientX: 450 }));
    assert.ok(h.tools.session.points.length > 1);
    assert.equal(h.tools.session.points.at(-1).z, -3);
    h.tools.release(h.event({ pointerId: 2 }));
    assert.equal(h.placements.length, 0);
    h.tools.release(h.event());
    assert.equal(h.canvas.capture, false);
    assert.equal(h.tools.session, null);
    assert.equal(h.scene.scene.children.length, 0);
    assert.equal(h.placements.length, 1);
    assert.equal(h.placements[0][0], 'core:stroke');
    assert.equal(h.placements[0][2], 'draw');
    assert.equal(h.placements[0][3].placement, false);
    assert.deepEqual(h.placements[0][1].rotation, { x: 0, y: 0, z: 0 });
    assert.ok(h.placements[0][1].strokePoints.length > 1);
});

test('Flatland drawing uses the world ground grid', (t) => {
    const h = harness(t, 'flatland');
    h.tools.begin(h.event());
    h.tools.move(h.event({ clientX: 450, clientY: 350 }));
    for (const point of h.tools.session.points) assert.ok(Math.abs(point.y - 0.01) < 1e-8);
    assert.deepEqual(h.tools.session.normal.toArray(), [0, 1, 0]);
    h.tools.release(h.event());
    assert.equal(h.placements.length, 1);
});

test('the floor toggle draws on the grid floor from the 3D view without changing the view', (t) => {
    const h = harness(t);
    h.scene.camera.position.set(0, 5, 5);
    h.scene.camera.lookAt(0, 4, 0); // shallow: the horizon crosses the view at y≈196
    h.scene.camera.updateMatrixWorld();
    h.tools.setPreferences({ flatDrawing: true });
    h.tools.begin(h.event());
    h.tools.move(h.event({ clientX: 450, clientY: 350 }));
    assert.ok(h.tools.session.points.length > 1);
    for (const point of h.tools.session.points) assert.ok(Math.abs(point.y - 0.01) < 1e-8);
    assert.deepEqual(h.tools.session.normal.toArray(), [0, 1, 0]);
    // Above the horizon the ray never meets the floor; just below it the hit
    // is too far away to be a deliberate mark.
    const count = h.tools.session.points.length;
    h.tools.move(h.event({ clientX: 400, clientY: 2 }));
    h.tools.move(h.event({ clientX: 400, clientY: 197 }));
    assert.equal(h.tools.session.points.length, count);
    h.tools.release(h.event({ clientX: 450, clientY: 350 }));
    assert.equal(h.placements.length, 1);
    assert.deepEqual(h.placements[0][1].strokeNormal, [0, 1, 0]);
    assert.equal(h.scene.api.getViewMode(), 'perspective');

    // Looking at the sky leaves nothing to draw on: the press is consumed
    // without starting a stroke.
    h.scene.camera.lookAt(0, 50, -5);
    h.scene.camera.updateMatrixWorld();
    assert.equal(h.tools.begin(h.event()), true);
    assert.equal(h.tools.session, null);
});

test('a finger draws through the touch entry points without a pointer stream', (t) => {
    const h = harness(t);
    assert.equal(h.tools.beginTouch(400, 300), true);
    h.tools.moveTouch(450, 350);
    assert.ok(h.tools.session.points.length > 1);
    // A real pointer's events never steer or end the finger's stroke.
    const count = h.tools.session.points.length;
    h.tools.move(h.event({ clientX: 600, clientY: 100 }));
    h.tools.release(h.event({ clientX: 600, clientY: 100 }));
    assert.equal(h.tools.session.points.length, count);
    h.tools.endTouch(450, 350);
    assert.equal(h.tools.session, null);
    assert.equal(h.placements.length, 1);

    // A cancelled touch discards the stroke.
    h.tools.beginTouch(400, 300);
    h.tools.moveTouch(450, 350);
    h.tools.endTouch(450, 350, { cancelled: true });
    assert.equal(h.tools.session, null);
    assert.equal(h.placements.length, 1);

    // Without the Draw assignment the drag is not a stroke.
    h.tools.setPreferences({ left: 'default' });
    assert.equal(h.tools.beginTouch(400, 300), false);
    assert.equal(h.tools.session, null);
});

test('UI crossing and release, permission refusal, Escape, blur, capture loss and mode changes cancel safely', (t) => {
    const h = harness(t);
    assert.equal(h.tools.begin(h.event({ pointerType: 'touch' })), false);
    assert.equal(h.tools.session, null);
    h.setAllowed(false);
    assert.equal(h.tools.begin(h.event()), true);
    assert.equal(h.tools.session, null);
    h.setAllowed(true);
    h.tools.begin(h.event());
    h.setTarget({ ui: true });
    h.tools.move(h.event({ clientX: 500 }));
    assert.equal(h.tools.session.points.length, 1);
    h.tools.release(h.event());
    assert.equal(h.tools.session, null);
    assert.equal(h.placements.length, 0);
    h.setTarget(h.canvas);
    for (const [source, name, event] of [
        [h.listeners, 'keydown', { key: 'Escape', preventDefault() {}, stopImmediatePropagation() {} }],
        [h.listeners, 'blur', {}], [h.listeners, 'pointercancel', { pointerId: 1 }],
        [h.listeners, 'lostpointercapture', { pointerId: 1 }],
        [h.events, 'camera:view-mode-changed', {}], [h.events, 'context:changed', {}],
        [h.events, 'module:before-unload', { id: 'core.entities' }]
    ]) {
        h.tools.begin(h.event());
        for (const fn of source.get(name)) fn(event);
        assert.equal(h.tools.session, null, name);
        assert.equal(h.canvas.capture, false, name);
        assert.equal(h.scene.scene.children.length, 0, name);
    }
    assert.equal(h.placements.length, 0);
});

test('assigned right press bypasses context/camera route; defaults keep existing right action', () => {
    const canvas = {};
    const assigned = { renderer: { domElement: canvas }, grid: { modules: { get: () => ({ api: { isPointerToolAssigned: (b) => b === 2 } }) } }, rightDown: null };
    let stopped = 0;
    SceneModule.onCanvasMouseDown.call(assigned, { target: canvas, button: 2, preventDefault() {}, stopPropagation() { stopped++; } });
    assert.equal(assigned.rightDown, null);
    assert.equal(stopped, 1);
    SceneModule.onCanvasMouseDown.call(assigned, { target: canvas, button: 2, isTrusted: false });
    assert.deepEqual(assigned.rightDown, { travel: 0, moved: false });
    assigned.rightDown = null;
    assigned.grid.modules.get = () => ({ api: { isPointerToolAssigned: () => false } });
    SceneModule.onCanvasMouseDown.call(assigned, { target: canvas, button: 2 });
    assert.deepEqual(assigned.rightDown, { travel: 0, moved: false });
});

test('late cancelled placement rolls back without an undo entry', async () => {
    const controller = new AbortController();
    let resolveSpawn;
    const removed = [], history = [];
    const wi = Object.create(WorldInteractions.prototype);
    wi.history = { busy: false };
    wi._canLocally = () => true;
    wi._pushSpawnUndo = (...args) => history.push(args);
    wi.grid = { modules: { get: (id) => id === 'core.entities' ? {
        api: { spawn: () => new Promise((resolve) => { resolveSpawn = resolve; }), remove: (id) => removed.push(id) }
    } : null } };
    const pending = wi.spawnEntityFromData('core:stroke', drawing(), 'draw', { signal: controller.signal });
    controller.abort();
    resolveSpawn({ id: 'cancelled' });
    assert.equal(await pending, null);
    assert.deepEqual(removed, ['cancelled']);
    assert.equal(history.length, 0);
});


test('Draw defers completion presses to active editing modes without cancelling mouse events', (t) => {
    const h = harness(t, 'flatland');
    for (const key of ['rotateState', 'moveState', 'dragState', 'boxState', 'entityPick']) {
        h.tools.interactions[key] = {};
        let cancelled = 0;
        assert.equal(h.tools.begin(h.event({ preventDefault() { cancelled++; }, stopPropagation() { cancelled++; } })), false, key);
        assert.equal(cancelled, 0, key);
        assert.equal(h.tools.session, null, key);
        assert.equal(h.tools.isAssigned(0), true, 'preference stays assigned after editing');
        delete h.tools.interactions[key];
    }
    h.tools.interactions._gizmoBusy = () => true;
    assert.equal(h.tools.begin(h.event()), false);
    h.tools.interactions._gizmoBusy = () => false;
    assert.equal(h.tools.begin(h.event()), true, 'drawing resumes after the edit completes');
    assert.ok(h.tools.session);
});

test('right Draw selection turns camera drag off; manual override survives restoration and reselection turns it off again', (t) => {
    const h = harness(t);
    let stored;
    h.tools.grid.storage.set = (key, value) => { stored = JSON.parse(JSON.stringify(value)); };
    h.tools.selectTool('right', 'draw');
    assert.equal(h.tools.preferences.rightDragCamera, false);
    assert.equal(h.tools.begin(h.event({ button: 2, buttons: 2 })), true);
    h.tools.cancel();
    h.tools.setPreferences({ rightDragCamera: true });
    assert.equal(h.tools.preferences.right, 'draw');
    assert.equal(h.tools.begin(h.event({ button: 2, buttons: 2 })), false);
    assert.equal(h.tools.session, null);
    const restored = new PointerTools(h.tools.grid, {}, {});
    restored.preferences = normalizePointerTools(stored);
    assert.equal(restored.isRightDragCameraEnabled(), true);
    assert.equal(restored.isAssigned(2), true);
    h.tools.selectTool('left', 'draw');
    assert.equal(h.tools.preferences.rightDragCamera, true);
    h.tools.selectTool('right', 'draw');
    assert.equal(h.tools.preferences.rightDragCamera, false);
    assert.equal(normalizePointerTools({ right: 'draw' }).rightDragCamera, false);
});

test('camera override routes right drag to camera without drawing or context menu; off preserves ordinary context clicks', (t) => {
    const oldDocument = globalThis.document;
    globalThis.document = { pointerLockElement: null };
    t.after(() => { globalThis.document = oldDocument; });
    let locks = 0, menus = 0, stopped = 0;
    const canvas = { requestPointerLock() { locks++; } };
    let cameraEnabled = true, drawAssigned = true;
    const scene = { renderer: { domElement: canvas }, grid: { modules: { get: () => ({ api: {
        isPointerToolAssigned: () => drawAssigned, isRightDragCameraEnabled: () => cameraEnabled
    } }) } }, rightDown: null, onCanvasRightClick() { menus++; } };
    const event = { target: canvas, button: 2, preventDefault() {}, stopPropagation() { stopped++; }, movementX: 10, movementY: 0 };
    SceneModule.onCanvasMouseDown.call(scene, event);
    assert.equal(stopped, 0);
    SceneModule.onWindowMouseMove.call(scene, event);
    assert.equal(locks, 1);
    SceneModule.onWindowMouseUp.call(scene, event);
    assert.equal(menus, 0);
    cameraEnabled = false; drawAssigned = false;
    SceneModule.onCanvasMouseDown.call(scene, event);
    assert.equal(stopped, 1);
    SceneModule.onWindowMouseUp.call(scene, event);
    assert.equal(menus, 1);
    SceneModule.onCanvasMouseDown.call(scene, event);
    SceneModule.onWindowMouseMove.call(scene, event);
    assert.equal(locks, 1);
    SceneModule.onWindowMouseUp.call(scene, event);
    assert.equal(menus, 1);
});


test('right Menu selection restores camera drag; a manual off override persists until deliberate reselection', (t) => {
    const h = harness(t);
    let stored;
    h.tools.grid.storage.set = (key, value) => { stored = JSON.parse(JSON.stringify(value)); };
    h.tools.selectTool('right', 'draw');
    assert.equal(h.tools.isRightDragCameraEnabled(), false);
    h.tools.selectTool('right', 'default');
    assert.equal(h.tools.preferences.right, 'default');
    assert.equal(h.tools.isRightDragCameraEnabled(), true);
    h.tools.setPreferences({ rightDragCamera: false });
    assert.equal(h.tools.isRightDragCameraEnabled(), false);
    assert.equal(normalizePointerTools(stored).rightDragCamera, false, 'restoration preserves manual off');
    h.tools.selectTool('left', 'default');
    assert.equal(h.tools.isRightDragCameraEnabled(), false, 'left tool does not change right camera preference');
    h.tools.selectTool('right', 'default');
    assert.equal(h.tools.isRightDragCameraEnabled(), true, 'Menu reselection restores camera on');
    h.tools.selectTool('right', 'draw');
    assert.equal(h.tools.isRightDragCameraEnabled(), false);
});

test('Drawing Tools opens as a normal managed window, restores and activates without duplication, and preserves brush/tool preferences', (t) => {
    const oldDocument = globalThis.document, oldWindow = globalThis.window;
    class Node {
        constructor(tag) { this.tagName=tag; this.children=[];this.dataset={};this.style={};this.attributes={};this.listeners={};this.classList={add:()=>{}}; }
        replaceChildren(...nodes) { this.children=nodes; }
        append(...nodes) { this.children.push(...nodes); }
        appendChild(node) { this.append(node); }
        setAttribute(key,value) { this.attributes[key]=String(value); }
        addEventListener(key,fn) { this.listeners[key]=fn; }
        removeEventListener() {}
        querySelectorAll(selector) {
            const key=selector.slice(6,-1).replace(/-([a-z])/g,(_,c)=>c.toUpperCase());
            const found=[];
            const visit=node=>{ for(const child of node.children){ if(Object.hasOwn(child.dataset,key)) found.push(child);visit(child); } };
            visit(this);return found;
        }
        querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
        checkValidity() { return Number.isFinite(this.valueAsNumber) && this.valueAsNumber >= Number(this.min) && this.valueAsNumber <= Number(this.max); }
    }
    const body=new Node('body'),head=new Node('head');
    globalThis.document={body,head,activeElement:null,createElement:tag=>new Node(tag),createElementNS:(_,tag)=>new Node(tag),getElementById:()=>null,querySelectorAll:selector=>body.querySelectorAll(selector),addEventListener(){},removeEventListener(){}};
    globalThis.window={addEventListener(){},removeEventListener(){}};
    t.after(()=>{globalThis.document=oldDocument;globalThis.window=oldWindow;});
    const kinds=new Map(),instances=new Map(),saved=new Map();
    const widgets={
        registerKind(kind,builder,meta){kinds.set(kind,{builder,meta});return()=>{kinds.delete(kind);instances.delete(kind);};},
        remove(id){instances.delete(id);},
        create({id,kind}) {const item={kind,visible:false,collapsed:true,show(){this.visible=true;},expand(){this.collapsed=false;}};instances.set(id,item);return item;},
        get:id=>instances.get(id)
    };
    let viewMode='spatial';
    const grid={storage:{get:()=>({left:'default',right:'default'}),set:(key,value)=>saved.set(key,structuredClone(value))},modules:{get:id=>id==='core.ui'?{widgetManager:widgets}:id==='core.scene'?{api:{getViewMode:()=>viewMode,setViewMode:mode=>{viewMode=mode;}}}:null,on(){},off(){}}};
    const windowKinds=new Map(), windows=new Map();
    let activated=0,created=0;
    const windowManager={windows,
        registerKind(kind,builder){windowKinds.set(kind,builder);return()=>{windowKinds.delete(kind);};},
        create(options){created++;const win={...options,minimized:false,restore(){this.minimized=false;},activate(){activated++;}};windows.set('drawing',win);return win;}
    };
    const tools=new PointerTools(grid,windowManager,{});
    tools.init();
    const kind='core.ui:drawing-tools';
    assert.equal(kinds.has(kind),false,'Drawing Tools is not a widget');
    assert.equal(windowKinds.has(kind),true,'registered for window restoration and placement');
    const assignments=tools.buildWindow().content;
    const drawing=windowKinds.get(kind)().content;
    body.append(assignments,drawing);
    assert.equal(assignments.querySelectorAll('[data-brush-preference]').length,0,'brush fields are not duplicated in assignments');
    const preference = key => assignments.querySelectorAll('[data-preference]').find(n => n.dataset.preference === key);
    assert.equal(preference('rightDragSelection'), undefined);
    const clickSelection = preference('leftClickSelection');
    assert.equal(clickSelection.checked, false);
    clickSelection.checked = true; clickSelection.listeners.change();
    assert.equal(tools.isClickSelectionEnabled(0), true);
    assert.equal(preference('leftDragSelection').checked, true);
    assert.equal(saved.get('pointerTools:v1').leftClickSelection, true);
    preference('leftDragSelection').checked = true; preference('leftDragSelection').listeners.change();
    assert.equal(clickSelection.checked, true);
    assert.equal(saved.get('pointerTools:v1').leftDragSelection, true);
    assignments.children.at(-1).children.find(n => n.attributes['aria-label'] === 'Reset mouse actions').listeners.click();
    assert.equal(tools.isClickSelectionEnabled(0), false);
    assert.equal(tools.isDragSelectionEnabled(0), true);

    assert.equal(drawing.querySelectorAll('[data-brush-preference]').length,5);
    assert.equal(windowKinds.get(kind)().icon,undefined,'no Drawing Tools title icon');
    const floor=drawing.querySelector('[data-flat-drawing]');
    const toolbar=kinds.get('core.ui:spatial-tools').builder().content;
    body.append(toolbar);
    const drawButton = toolbar.querySelectorAll('[data-tool-button]').find(button => button.dataset.tool === 'draw');
    const popup = t.mock.method(tools, 'openBrushSettings', () => {});
    let suppressed = false, stopped = false;
    drawButton.listeners.contextmenu({
        preventDefault() { suppressed = true; },
        stopPropagation() { stopped = true; }
    });
    assert.ok(suppressed && stopped);
    assert.equal(popup.mock.calls[0].arguments[0], drawButton);
    assert.equal(tools.preferences.left, 'default');
    assert.equal(created, 0);
    const toggle=toolbar.querySelector('[data-floor-toggle]');
    assert.equal(toggle.attributes['aria-pressed'],'false');
    toggle.listeners.click();
    assert.equal(floor.checked,true);
    assert.equal(tools.preferences.left,'default');
    toggle.listeners.click();
    assert.equal(floor.checked,false);
    const toolbarIndex = drawing.children.findIndex(child => child.className === 'drawing-toolbar');
    assert.equal(drawing.children[toolbarIndex + 1].querySelector('[data-flat-drawing]'), floor,
        'the floor toggle sits directly below the tools, outside the collapsed 3D settings');
    assert.equal(floor.checked,false);
    floor.checked=true;floor.listeners.change();
    assert.equal(toggle.attributes['aria-pressed'],'true');
    assert.equal(tools.preferences.flatDrawing,true);
    assert.equal(viewMode,'spatial','the floor toggle never changes the view');
    assert.equal(drawing.dataset.drawingSurface,'floor');
    const erase=drawing.querySelectorAll('[data-drawing-tool]').find(n=>n.dataset.drawingTool==='erase');
    erase.listeners.click();
    assert.equal(tools.preferences.drawingTool,'erase');
    assert.equal(erase.attributes['aria-pressed'],'true');
    assert.equal(floor.checked,true,'tool selection preserves the floor toggle');
    drawing.querySelectorAll('[data-drawing-tool]').find(n=>n.dataset.drawingTool==='brush').listeners.click();
    assert.equal(tools.preferences.drawingTool,'brush');
    floor.checked=false;floor.listeners.change();
    assert.equal(tools.preferences.flatDrawing,false);
    assert.equal(drawing.dataset.drawingSurface,'camera');
    viewMode='flatland';tools.setPreferences({});
    assert.equal(kinds.get('core.ui:canvas-tools').builder().content.querySelector('[data-floor-toggle]'),null);
    assert.equal(floor.checked,true,'Flatland always draws on the floor');
    assert.equal(floor.disabled,true);
    assert.equal(tools.preferences.flatDrawing,false,'the saved 3D choice survives Flatland');
    viewMode='spatial';tools.setPreferences({});
    assert.equal(floor.checked,false);
    assert.equal(floor.disabled,false);
    const rightDraw=assignments.querySelectorAll('[data-tool-button]').find(n=>n.dataset.toolButton==='right'&&n.dataset.tool==='draw');
    rightDraw.listeners.click();
    assert.equal(created,1);
    assert.equal(windows.get('drawing').resizable,true);
    assert.equal(windows.get('drawing').kind,kind);
    assert.equal(tools.preferences.rightDragCamera,false);
    assert.equal(rightDraw.attributes['aria-pressed'],'true');
    const width=drawing.querySelectorAll('[data-brush-preference]').find(n=>n.dataset.brushPreference==='width');
    width.valueAsNumber=0.2;width.listeners.change();
    assert.equal(tools.preferences.width,0.2);
    const thickness=drawing.querySelectorAll('[data-brush-preference]').find(n=>n.dataset.brushPreference==='thickness');
    thickness.valueAsNumber=0;thickness.listeners.change();
    assert.equal(tools.preferences.thickness,0);
    const whole=drawing.querySelectorAll('[data-eraser-mode]').find(n=>n.dataset.eraserMode==='whole');
    whole.listeners.click();
    assert.equal(tools.preferences.eraserMode,'whole');
    assert.equal(whole.attributes['aria-pressed'],'true');
    const size=drawing.querySelectorAll('[data-brush-preference]').find(n=>n.dataset.brushPreference==='eraserSize');
    size.valueAsNumber=0.5;size.listeners.change();
    assert.equal(tools.preferences.eraserSize,0.5);
    const restored=normalizePointerTools(saved.get('pointerTools:v1'));
    assert.equal(restored.thickness,0);
    assert.equal(restored.eraserMode,'whole');
    assert.equal(restored.eraserSize,0.5);
    assert.equal(tools.preferences.right,'draw');
    assert.equal(tools.preferences.rightDragCamera,false);
    assert.ok(Number(drawing.querySelector('[data-brush-preview]').attributes['stroke-width'])>6);
    windows.get('drawing').minimized=true;
    tools.setPreferences({color:'#123456'});
    assert.equal(windows.get('drawing').minimized,true,'preference changes do not restore a minimized window');
    rightDraw.listeners.click();
    assert.equal(windows.get('drawing').minimized,false,'Draw reselection restores the window');
    assert.equal(activated,1,'Draw reselection brings the window forward');
    assert.equal(created,1,'no duplicate window');
    windows.clear();
    tools.openDrawingTools();
    assert.equal(created,2,'reopens after Close');
    const reset=drawing.querySelector('[data-reset-brush]');
    reset.listeners.click();
    assert.equal(tools.preferences.width,0.04);
    assert.equal(tools.preferences.color,'#ffcc00');
    assert.equal(tools.preferences.thickness,0.01);
    assert.equal(tools.preferences.eraserMode,'whole','brush reset preserves eraser mode');
    assert.equal(tools.preferences.right,'draw','brush reset preserves assignment');
    tools.destroy();
    assert.equal(windowKinds.has(kind),false,'teardown removes the registered window builder');
});

test('fast final no-button motion and release capture loss preserve brush lines and dots until one actual release', (t) => {
    const h=harness(t);
    h.tools.begin(h.event());
    h.tools.move(h.event({clientX:460,getCoalescedEvents:()=>[h.event({clientX:420}),h.event({clientX:440})]}));
    assert.equal(h.tools.session.points.length,4);
    h.tools.move(h.event({clientX:480,buttons:0}));
    assert.equal(h.tools.session.points.length,4,'unheld movement is not drawn or treated as cancellation');
    for(const listener of h.listeners.get('lostpointercapture')) listener(h.event({buttons:0}));
    assert.ok(h.tools.session,'release capture transition does not discard the gesture');
    for(const listener of h.listeners.get('mouseup')) listener(h.event({clientX:480}));
    h.tools.release(h.event({clientX:480}));
    assert.equal(h.placements.length,1,'pointerup and mouseup cannot double-save');
    assert.ok(h.placements[0][1].strokePoints.length>=5);
    h.tools.begin(h.event());
    h.tools.release(h.event());
    assert.equal(h.placements.length,2);
    assert.equal(h.placements[1][1].strokePoints.length,1,'a quick down/up creates a dot without a hold');
});

test('whole-stroke eraser visibly sweeps multiple drawings before release and cancellation restores them', (t) => {
    const h=harness(t);
    const make=(id,type,x)=>{
        const data={strokePoints:[[0,0,0]],strokeNormal:[0,0,1],strokeWidth:0.15};
        const mesh=new THREE.Mesh(createStrokeGeometry(data),new THREE.MeshBasicMaterial({side:THREE.DoubleSide}));
        mesh.position.set(x,0,-3);mesh.updateMatrixWorld();
        t.after(()=>{mesh.geometry.dispose();mesh.material.dispose();});return {id,type,mesh,data};
    };
    const strokes=[make('first','core:stroke',-0.25),make('second','core:stroke',0.25),make('ordinary','core:cube',0.65)];
    const originalGet=h.tools.grid.modules.get;
    h.tools.grid.modules.get=id=>id==='core.entities'?{api:{getAll:()=>strokes,get:id=>strokes.find(e=>e.id===id)}}:originalGet(id);
    h.tools.interactions._activeEntityIds=()=>new Set(strokes.map(e=>e.id));
    h.tools.interactions._canLocally=()=>true;
    const committed=[];
    h.tools.interactions.applyDrawingEraseEdits=edits=>{committed.push(edits);};
    h.tools.setPreferences({drawingTool:'erase',eraserMode:'whole'});
    assert.equal(h.tools.begin(h.event({clientX:340})),true);
    h.tools.move(h.event({clientX:540}));
    h.tools.update();
    assert.equal(strokes[0].mesh.visible,false,'deleted ink is hidden while held');
    assert.equal(strokes[1].mesh.visible,false,'fast movement sweeps intervening ink');
    assert.equal(strokes[2].mesh.visible,true,'ordinary objects are untouched');
    assert.equal(committed.length,0,'one durable transaction on release');
    h.tools.release(h.event({clientX:540}));
    assert.deepEqual(committed[0].map(e=>e.id),['first','second']);
    assert.ok(committed[0].every(e=>e.after===null));
    assert.equal(strokes[0].mesh.visible,true,'preview restored before committing');
    assert.equal(h.placements.length,0);
    h.tools.begin(h.event({clientX:370}));
    assert.equal(strokes[0].mesh.visible,false);
    h.tools.cancel();
    assert.equal(strokes[0].mesh.visible,true,'cancel restores live ink');
    assert.equal(committed.length,1);
});

test('section eraser cuts a long sparse stroke immediately while keeping durable data unchanged until release', (t) => {
    const h=harness(t);
    const data={strokePoints:[[-1,0,0],[1,0,0]],strokeNormal:[0,0,1],strokeWidth:0.04};
    const mesh=new THREE.Mesh(createStrokeGeometry(data),new THREE.MeshBasicMaterial({side:THREE.DoubleSide}));
    mesh.position.z=-3;mesh.updateMatrixWorld();
    const entity={id:'line',type:'core:stroke',mesh,data},original=mesh.geometry;
    const originalGet=h.tools.grid.modules.get;
    h.tools.grid.modules.get=id=>id==='core.entities'?{api:{getAll:()=>[entity],get:()=>entity}}:originalGet(id);
    h.tools.interactions._activeEntityIds=()=>new Set(['line']);
    h.tools.interactions._canLocally=()=>true;
    const committed=[];
    h.tools.interactions.applyDrawingEraseEdits=edits=>committed.push(edits);
    h.tools.setPreferences({drawingTool:'erase',eraserMode:'sections'});
    h.tools.begin(h.event());
    assert.notEqual(mesh.geometry,original,'held press changes rendered ink immediately');
    assert.equal(mesh.visible,true,'the surviving sections remain visible');
    assert.equal(data.strokePoints.length,2,'durable points remain untouched during preview');
    assert.deepEqual(h.tools.session.eraseEdits.get('line').after.strokeBreaks,[2]);
    h.tools.cancel();
    assert.equal(mesh.geometry,original);
    assert.equal(committed.length,0);
    h.tools.begin(h.event());h.tools.release(h.event());
    assert.equal(committed.length,1);
    assert.deepEqual(committed[0][0].after.strokeBreaks,[2]);
    mesh.geometry.dispose();mesh.material.dispose();
});

test('dense ink is never triangle-raycast and a burst of eraser moves uploads one preview per frame', (t) => {
    const h=harness(t);
    const data={strokePoints:Array.from({length:1024},(_,i)=>[-2+i*4/1023,0,0]),
        strokeNormal:[0,0,1],strokeWidth:0.04,strokeThickness:0.02};
    const mesh=new THREE.Mesh(createStrokeGeometry(data),new THREE.MeshBasicMaterial({side:THREE.DoubleSide}));
    mesh.position.z=-3;mesh.updateMatrixWorld();
    const entity={id:'dense',type:'core:stroke',mesh,data};
    const originalGet=h.tools.grid.modules.get;
    h.tools.grid.modules.get=id=>id==='core.entities'?{api:{getAll:()=>[entity],get:()=>entity}}:originalGet(id);
    h.tools.interactions._activeEntityIds=()=>new Set(['dense']);
    h.tools.interactions._canLocally=()=>true;
    let rays=0,disposed=0,commits=0;
    mesh.raycast=()=>{rays++;};
    h.tools.interactions.applyDrawingEraseEdits=edits=>{commits++;assert.ok(edits[0].after.strokeBreaks.length);};
    h.tools.setPreferences({drawingTool:'erase'});
    h.tools.begin(h.event({clientX:280}));
    const preview=mesh.geometry;
    preview.addEventListener('dispose',()=>disposed++);
    for(let x=281;x<=500;x++) h.tools.move(h.event({clientX:x,
        getCoalescedEvents:()=>{throw new Error('eraser must not replay hardware samples');}}));
    assert.equal(mesh.geometry,preview,'input handlers do not rebuild geometry');
    assert.ok(h.tools.session.eraseQueue.length<=32,'pending input is bounded');
    h.tools.update();
    assert.notEqual(mesh.geometry,preview);
    assert.equal(disposed,1,'all swept cuts share one preview rebuild');
    assert.equal(rays,0,'dense ink is not tested as an occluder');
    h.tools.move(h.event({clientX:510}));
    h.tools.release(h.event({clientX:520}));
    assert.equal(commits,1,'release flushes pending movement into one transaction');
    mesh.geometry.dispose();mesh.material.dispose();
});

test('ordinary objects still occlude the batched eraser and cancelling drops queued cuts', (t) => {
    const h=harness(t);
    const data={strokePoints:[[-1,0,0],[1,0,0]],strokeNormal:[0,0,1],strokeWidth:0.04};
    const mesh=new THREE.Mesh(createStrokeGeometry(data),new THREE.MeshBasicMaterial({side:THREE.DoubleSide}));
    mesh.position.z=-3;
    const wall=new THREE.Mesh(new THREE.BoxGeometry(5,5,0.1),new THREE.MeshBasicMaterial());
    wall.position.z=-2;
    const entities=[{id:'line',type:'core:stroke',mesh,data},{id:'wall',type:'core:cube',mesh:wall,data:{}}];
    const originalGet=h.tools.grid.modules.get;
    h.tools.grid.modules.get=id=>id==='core.entities'?{api:{getAll:()=>entities,get:id=>entities.find(e=>e.id===id)}}:originalGet(id);
    h.tools.interactions._activeEntityIds=()=>new Set(['line','wall']);
    h.tools.interactions._canLocally=()=>true;
    h.tools.setPreferences({drawingTool:'erase'});
    h.tools.begin(h.event());h.tools.move(h.event({clientX:450}));h.tools.update();
    assert.equal(h.tools.session.eraseEdits.size,0,'foreground wall blocks ink');
    wall.visible=false;
    h.tools.move(h.event({clientX:400}));h.tools.cancel();h.tools.update();
    assert.equal(mesh.visible,true);assert.deepEqual(data.strokePoints,[[-1,0,0],[1,0,0]]);
    mesh.geometry.dispose();mesh.material.dispose();wall.geometry.dispose();wall.material.dispose();
});

test('eraser checks permissions once per relevant sweep and rechecks after revocation', (t) => {
    const h=harness(t);
    const data={strokePoints:[[-2,0,0],[2,0,0]],strokeNormal:[0,0,1],strokeWidth:0.04};
    const mesh=new THREE.Mesh(createStrokeGeometry(data),new THREE.MeshBasicMaterial());mesh.position.z=-3;
    const entity={id:'line',type:'core:stroke',mesh,data},originalGet=h.tools.grid.modules.get;
    h.tools.grid.modules.get=id=>id==='core.entities'?{api:{getAll:()=>[entity],get:()=>entity}}:originalGet(id);
    h.tools.interactions._activeEntityIds=()=>new Set(['line']);
    let allowed=true,checks=0;
    h.tools.interactions._canLocally=()=>{checks++;return allowed;};
    h.tools.setPreferences({drawingTool:'erase'});
    h.tools.begin(h.event({clientX:280}));checks=0;
    h.tools.move(h.event({clientX:500}));h.tools.update();
    assert.equal(checks,1,'interpolated rays share one fresh permission check');
    const shape=structuredClone(h.tools.session.eraseEdits.get('line').after);
    allowed=false;checks=0;
    h.tools.move(h.event({clientX:550}));h.tools.update();
    assert.equal(checks,1);assert.deepEqual(h.tools.session.eraseEdits.get('line').after,shape);
    checks=0;h.tools.sampleErase(h.event({clientX:550}));
    assert.equal(checks,0,'stationary release does not repeat the same sweep');
    h.tools.cancel();mesh.geometry.dispose();mesh.material.dispose();
});

test('eraser excludes hidden model roots, ancestors and descendants before raycasting', (t) => {
    const h=harness(t);
    const data={strokePoints:[[-1,0,0],[1,0,0]],strokeNormal:[0,0,1],strokeWidth:0.04};
    const mesh=new THREE.Mesh(createStrokeGeometry(data),new THREE.MeshBasicMaterial());mesh.position.z=-3;
    const hiddenRoot=new THREE.Group();hiddenRoot.visible=false;
    hiddenRoot.updateWorldMatrix=()=>{throw new Error('hidden model matrices must not be updated');};
    const hiddenAncestor=new THREE.Group();hiddenAncestor.visible=false;
    const child=new THREE.Group();hiddenAncestor.add(child);
    const visibleRoot=new THREE.Group();
    const hiddenMesh=new THREE.Mesh(new THREE.BoxGeometry(10,10,1),new THREE.MeshBasicMaterial());
    hiddenMesh.visible=false;hiddenMesh.position.z=-2;
    hiddenMesh.raycast=()=>{throw new Error('hidden descendant triangles must not be visited');};
    visibleRoot.add(hiddenMesh);
    const all=[{id:'ink',type:'core:stroke',mesh,data},
        {id:'root',type:'core:file',mesh:hiddenRoot,data:{}},
        {id:'ancestor',type:'core:file',mesh:child,data:{}},
        {id:'descendant',type:'core:file',mesh:visibleRoot,data:{}}];
    const originalGet=h.tools.grid.modules.get;
    h.tools.grid.modules.get=id=>id==='core.entities'?{api:{getAll:()=>all,get:id=>all.find(e=>e.id===id)}}:originalGet(id);
    h.tools.interactions._activeEntityIds=()=>new Set(['ink']);h.tools.interactions._canLocally=()=>true;
    h.tools.setPreferences({drawingTool:'erase'});
    h.tools.begin(h.event());
    assert.ok(h.tools.session.eraseEdits.has('ink'),'hidden models do not block visible ink');
    h.tools.move(h.event({clientX:450}));h.tools.update();h.tools.cancel();
    assert.deepEqual(data.strokePoints,[[-1,0,0],[1,0,0]]);
    mesh.geometry.dispose();mesh.material.dispose();hiddenMesh.geometry.dispose();hiddenMesh.material.dispose();
});


test('left camera preference defaults off, Draw and Select reset it, manual override pauses drawing and persists', (t) => {
    const h = harness(t);
    assert.equal(h.tools.preferences.leftDragCamera, false);
    h.tools.selectTool('left', 'draw');
    h.tools.setPreferences({ leftDragCamera: true });
    assert.equal(h.tools.begin(h.event()), false);
    assert.equal(h.tools.session, null);
    assert.equal(normalizePointerTools(h.tools.preferences).leftDragCamera, true);
    assert.equal(h.tools.preferences.rightDragCamera, true);
    h.tools.selectTool('left', 'draw');
    assert.equal(h.tools.preferences.leftDragCamera, false);
    assert.equal(h.tools.begin(h.event()), true);
    h.tools.cancel();
    h.tools.setPreferences({ leftDragCamera: true });
    h.tools.selectTool('left', 'default');
    assert.equal(h.tools.isLeftDragCameraEnabled(), false);
});

test('left camera drag withholds marquee/pickup, keeps click jitter, suppresses drag clicks and cancels on blur', (t) => {
    const priorDocument = globalThis.document;
    globalThis.document = { activeElement: { blur() {} }, pointerLockElement: null };
    t.after(() => { globalThis.document = priorDocument; });
    let locks = 0, enabled = true, editActive = false, emitted = 0;
    const canvas = { requestPointerLock() { locks++; } };
    const scene = { renderer: { domElement: canvas }, leftCameraDelta: { x: 0, y: 0 },
        grid: { modules: { get: () => ({ api: {
            isLeftDragCameraEnabled: () => enabled,
            canBeginPointerCamera: () => !editActive,
            isPointerToolAssigned: () => false
        } }), emit() { emitted++; } } } };
    scene._cancelLeftCameraDrag = SceneModule._cancelLeftCameraDrag.bind(scene);
    const press = { target: canvas, button: 0, clientX: 10, clientY: 20, preventDefault() {}, stopPropagation() {} };
    SceneModule.onCanvasMouseDown.call(scene, press);
    assert.ok(scene.leftCameraDown);
    assert.equal(emitted, 0);
    SceneModule.onWindowMouseMove.call(scene, { ...press, movementX: 2, movementY: 1 });
    assert.deepEqual(scene.leftCameraDelta, { x: 0, y: 0 });
    SceneModule.onWindowMouseUp.call(scene, press);
    assert.equal(scene._leftCameraClick, true);
    assert.equal(locks, 0);
    SceneModule.onCanvasMouseDown.call(scene, press);
    SceneModule.onWindowMouseMove.call(scene, { ...press, movementX: 12, movementY: -4 });
    assert.deepEqual(scene.leftCameraDelta, { x: 12, y: -4 });
    assert.equal(locks, 1);
    SceneModule.onWindowMouseUp.call(scene, press);
    assert.equal(scene._leftCameraClick, false);
    let suppressed = 0;
    SceneModule.onCanvasClick.call(scene, { ...press, preventDefault() { suppressed++; } });
    assert.equal(suppressed, 1);
    assert.equal(emitted, 0);
    SceneModule.onCanvasMouseDown.call(scene, press);
    SceneModule.onWindowMouseMove.call(scene, { ...press, movementX: 8, movementY: 0 });
    enabled = false;
    SceneModule.onWindowMouseMove.call(scene, press);
    assert.equal(scene.leftCameraDown, null);
    assert.deepEqual(scene.leftCameraDelta, { x: 0, y: 0 });
    enabled = true;
    SceneModule.onCanvasMouseDown.call(scene, press);
    scene._cancelLeftCameraDrag();
    assert.equal(scene.leftCameraDown, null);
});

test('click selection on empty space accepts click jitter and ignores drags without camera motion', (t) => {
    const h = harness(t);
    let emitted = 0, locks = 0;
    const canvas = { requestPointerLock() { locks++; } };
    const scene = { renderer: { domElement: canvas }, leftCameraDelta: { x: 0, y: 0 },
        mouse: new THREE.Vector2(), raycaster: new THREE.Raycaster(), scene: new THREE.Scene(),
        _getInteractionCamera: () => h.scene.camera, _sortFlatlandIntersections: hits => hits,
        grid: { modules: { get: () => ({ api: {
            isLeftDragCameraEnabled: () => false,
            isPointerClickSelectionEnabled: () => true,
            canBeginPointerCamera: () => true
        } }), emit() { emitted++; } } } };
    const press = h.event({ target: canvas, isTrusted: true });
    SceneModule.onCanvasMouseDown.call(scene, press);
    assert.equal(scene.leftCameraDown.selectionOnly, true);
    assert.equal(emitted, 0, 'no pickup or marquee on press');
    SceneModule.onWindowMouseMove.call(scene, { movementX: 2, movementY: 1 });
    SceneModule.onWindowMouseUp.call(scene, press);
    assert.equal(scene._leftCameraClick, true);
    SceneModule.onCanvasMouseDown.call(scene, press);
    SceneModule.onWindowMouseMove.call(scene, { movementX: 12, movementY: 3 });
    SceneModule.onWindowMouseUp.call(scene, press);
    assert.equal(scene._leftCameraClick, false);
    assert.equal(locks, 0);
    assert.deepEqual(scene.leftCameraDelta, { x: 0, y: 0 });
    SceneModule.onCanvasClick.call(scene, press);
    assert.equal(emitted, 0, 'drag release never selects');
});

test('click selection preserves click actions and supports single and group drags with undo', async (t) => {
    const h = harness(t);
    window.innerWidth = 800; window.innerHeight = 600;
    const entities = ['one', 'two'].map((id, index) => {
        const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
        mesh.position.set(index * 2, 0, -5);
        mesh.userData.entityId = id;
        h.scene.scene.add(mesh);
        return { id, type: 'core:cube', data: {}, mesh,
            position: mesh.position, rotation: mesh.rotation, scale: mesh.scale };
    });
    h.scene.scene.updateMatrixWorld(true);
    const commits = [];
    let wi;
    const modules = {
        'core.entities': { api: { get: id => entities.find(e => e.id === id), getAll: () => entities } },
        'core.spaces': { api: { getActiveEntityIds: () => new Set(entities.map(e => e.id)),
            commitEntityTransform: id => commits.push(id) } },
        'core.ui': { api: { isPointerClickSelectionEnabled: () => true,
            isPointerDragSelectionEnabled: () => true, isLeftDragCameraEnabled: () => false,
            canBeginPointerCamera: () => !wi.dragState && !wi.boxState } }
    };
    const grid = { modules: {
        get: id => modules[id],
        emit: (event, data) => {
            if (event === 'entity:mousedown') wi._onEntityMouseDown(data);
            if (event === 'entity:clicked') wi._onEntityClick(data);
            if (event === 'world:mousedown') wi._onWorldMouseDown(data);
        }
    } };
    const scene = Object.assign(Object.create(SceneModule), h.scene, { grid,
        mouse: new THREE.Vector2(), raycaster: new THREE.Raycaster(), leftCameraDelta: { x: 0, y: 0 } });
    modules['core.scene'] = scene;
    wi = new WorldInteractions(grid);
    wi._canLocally = () => true;
    t.after(() => {
        wi._clearSelection();
        for (const { mesh } of entities) { mesh.geometry.dispose(); mesh.material.dispose(); }
    });
    const press = h.event({ target: h.canvas, isTrusted: true });
    const release = async event => {
        wi._onBoxMouseUp(event); // capture phase, including stationary selection-surface clicks
        scene.onWindowMouseUp(event);
        await wi._onDragMouseUp(event);
        scene.onCanvasClick(event);
    };
    scene.onCanvasMouseDown(press);
    assert.ok(wi.dragState, 'an entity press arms the existing drag route');
    assert.equal(wi.boxState, null, 'object presses do not start a marquee');
    wi._onDragMouseMove({ ...press, clientX: 402, clientY: 301 });
    assert.equal(wi.dragState.active, false, 'click jitter does not pick the object up');
    await release(press);
    assert.deepEqual([...wi.selection.keys()], ['one']);
    assert.deepEqual(entities[0].position.toArray(), [0, 0, -5]);
    assert.equal(commits.length, 0);
    assert.equal(wi.history.undoStack.length, 0);

    for (const group of [false, true]) {
        if (group) wi._onCameraSelectionClick({ entityId: 'two', shift: true });
        scene.onCanvasMouseDown(press);
        assert.equal(wi.selection.size, group ? 2 : 1, 'press preserves the selected group');
        const move = { ...press, clientX: 440, movementX: 40, movementY: 0 };
        scene.onWindowMouseMove(move);
        wi._onDragMouseMove(move);
        assert.equal(wi.dragState.active, true);
        assert.ok(entities[0].position.x > 0);
        if (group) assert.ok(Math.abs(entities[1].position.x - entities[0].position.x - 2) < 1e-8);
        await release(move);
        assert.equal(wi.history.undoStack.length, 1, 'the drag is one undo step');
        assert.deepEqual(commits.splice(0), group ? ['one', 'two'] : ['one']);
        const moved = entities[0].position.clone();
        assert.equal(await wi.history.undo(), true);
        assert.deepEqual(entities[0].position.toArray(), [0, 0, -5]);
        assert.equal(await wi.history.redo(), true);
        assert.ok(entities[0].position.distanceTo(moved) < 1e-8);
        await wi.history.undo();
        wi.history.clear(); commits.length = 0;
    }
    scene.onCanvasMouseDown({ ...press, shiftKey: true });
    assert.equal(wi.selection.size, 2, 'Shift press preserves the group until release');
    await release({ ...press, shiftKey: true });
    assert.deepEqual([...wi.selection.keys()], ['two'], 'Shift-click removes an already selected object');
    scene.onCanvasMouseDown(press);
    assert.deepEqual([...wi.selection.keys()], ['two'], 'a pending click on another object preserves selection');
    await release(press);
    assert.deepEqual([...wi.selection.keys()], ['one']);

    entities[0].data.selectionSurface = true;
    wi._clearSelection();
    scene.onCanvasMouseDown(press);
    assert.ok(wi.boxState, 'a selection surface arms the marquee');
    await release(press);
    assert.deepEqual([...wi.selection.keys()], ['one'], 'a stationary click still selects the surface');
    scene.onCanvasMouseDown({ ...press, shiftKey: true });
    await release({ ...press, shiftKey: true });
    assert.equal(wi.selection.size, 0, 'Shift-click still deselects it');

    entities[0].data.selectionSurface = false;
    let mediaToggles = 0, mediaActions = 0;
    entities[0].type = 'core:file';
    entities[0].isMediaFile = () => true;
    entities[0].toggleMediaControls = () => { mediaToggles++; };
    entities[0].mediaControls = { handleMouseDown: () => { mediaActions++; return true; } };
    for (const state of ['editable', 'locked', 'read-only']) {
        entities[0].data.movementLocked = state === 'locked';
        wi._canLocally = () => state !== 'read-only';
        scene.onCanvasMouseDown(press);
        if (state !== 'editable') assert.equal(wi.dragState, null, 'locked and unauthorized objects cannot be dragged');
        await release(press);
        assert.equal(mediaToggles, ['editable', 'locked', 'read-only'].indexOf(state) + 1,
            'media body clicks toggle controls exactly once');
    }
    wi._canLocally = () => true;
    entities[0].mesh.userData.mediaAction = 'play';
    scene.onCanvasMouseDown(press);
    assert.equal(wi.dragState, null, 'media buttons do not arm object drags');
    assert.equal(mediaActions, 0, 'selection-mode media actions wait for release');
    await release(press);
    assert.equal(mediaActions, 1);
    assert.equal(mediaToggles, 3);
    assert.equal(wi.history.undoStack.length, 0, 'stationary clicks never create undo entries');
    assert.equal(commits.length, 0);
    assert.deepEqual(scene.leftCameraDelta, { x: 0, y: 0 });
    await new Promise(resolve => setTimeout(resolve, 0));
});

test('combined click and drag selection routes clicks, Shift toggles, empty clicks and marquee completion', async (t) => {
    const h = harness(t);
    window.innerWidth = 800; window.innerHeight = 600;
    document.createElement = () => ({ style:{}, remove() {} });
    document.body = { appendChild() {} };
    const entities = ['one', 'two'].map(id => {
        const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
        mesh.userData.entityId = id;
        mesh.position.set(id === 'one' ? -1 : 1, 0, -5);
        h.scene.scene.add(mesh);
        return { id, type: 'core:cube', data: {}, mesh };
    });
    t.after(() => entities.forEach(({mesh}) => { mesh.geometry.dispose(); mesh.material.dispose(); }));
    const wi = new WorldInteractions({ modules: { get: id => id === 'core.entities'
        ? { api: { get: id => entities.find(e => e.id === id), getAll: () => entities } } : h.scene } });
    wi._canLocally = () => true;
    wi.pointerTools = { isDragSelectionEnabled: () => true };
    let target = entities[0];
    const scene = { ...h.scene, grid: { modules: {
        get: () => ({ api: { isPointerClickSelectionEnabled: () => true, isPointerDragSelectionEnabled: () => true,
            isLeftDragCameraEnabled: () => false, canBeginPointerCamera: () => true } }),
        emit: (event, data) => {
            if (event === 'world:mousedown') wi._onWorldMouseDown(data);
            if (event === 'entity:clicked' && data.cameraSelection) wi._onCameraSelectionClick(data);
            if (event === 'world:clicked' && data.cameraSelection && !data.shift) wi._clearSelection();
        }
    } }, mouse: new THREE.Vector2(), raycaster: new THREE.Raycaster(),
        _getInteractionCamera: () => h.scene.camera, _sortFlatlandIntersections: hits => hits };
    scene.raycaster.intersectObjects = () => target ? [{ object: target.mesh, point: new THREE.Vector3() }] : [];
    const click = (shiftKey = false) => {
        const event = h.event({ target:h.canvas, isTrusted:true, shiftKey });
        SceneModule.onCanvasMouseDown.call(scene, event);
        if (target) assert.equal(wi.boxState, null, 'object presses leave marquee selection idle');
        else assert.equal(wi.boxState.clickSelection, true);
        wi._onBoxMouseUp(event);
        SceneModule.onWindowMouseUp.call(scene, event);
        SceneModule.onCanvasClick.call(scene, event);
    };
    click(); assert.deepEqual([...wi.selection.keys()], ['one']);
    target = entities[1]; click(true); assert.deepEqual([...wi.selection.keys()], ['one', 'two']);
    click(true); assert.deepEqual([...wi.selection.keys()], ['one']);
    target = null; click(true); assert.equal(wi.selection.size, 1);
    click(); assert.equal(wi.selection.size, 0);
    const press = h.event({target:h.canvas, isTrusted:true, clientX:100, clientY:100});
    SceneModule.onCanvasMouseDown.call(scene, press);
    wi._onBoxMouseMove({clientX:700, clientY:500});
    SceneModule.onWindowMouseMove.call(scene, {movementX:600, movementY:400});
    assert.equal(wi.boxState.active, true);
    wi._onBoxMouseUp(h.event({clientX:700, clientY:500}));
    SceneModule.onWindowMouseUp.call(scene, press);
    SceneModule.onCanvasClick.call(scene, press);
    assert.deepEqual([...wi.selection.keys()], ['one', 'two'], 'drag selection is retained through the release click');
    for (const entity of entities) assert.deepEqual(entity.mesh.position.toArray(), [entity.id === 'one' ? -1 : 1, 0, -5]);
    wi._clearSelection();
    await new Promise(resolve => setTimeout(resolve, 0));
});

test('camera click selection toggles a real highlight without moving the entity and respects permissions', () => {
    const entity = { id: 'picked', type: 'core:geometry', data: {}, mesh: new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial()) };
    const world = new THREE.Scene(); world.add(entity.mesh);
    let allowed = true;
    const wi = { selection: new Map(), _canLocally: () => allowed, _selectionHighlightNumber: () => 0x44aaff,
        grid: { modules: { get: id => id === 'core.entities' ? { api: { get: () => entity } } : { scene: world } } } };
    wi._clearSelection = WorldInteractions.prototype._clearSelection.bind(wi);
    wi._deselect = WorldInteractions.prototype._deselect.bind(wi);
    wi._canSelectObjects = WorldInteractions.prototype._canSelectObjects.bind(wi);
    const click = () => WorldInteractions.prototype._onCameraSelectionClick.call(wi, { entityId: entity.id });
    click(); assert.equal(wi.selection.size, 1); assert.deepEqual(entity.mesh.position.toArray(), [0, 0, 0]);
    WorldInteractions.prototype._onCameraSelectionClick.call(wi, { entityId: entity.id, shift: true });
    assert.equal(wi.selection.size, 0);
    allowed = false; click(); assert.equal(wi.selection.size, 0);
    let changed = 0; entity.mediaControls = { handleMouseDown() { changed++; return true; } };
    WorldInteractions.prototype._onCameraSelectionClick.call(wi, { entityId: entity.id, object: { userData: { mediaAction: 'volume-up' } } });
    assert.equal(changed, 0);
    entity.mesh.geometry.dispose(); entity.mesh.material.dispose();
});

test('double-click over inert objects toggles mouse look while real object actions retain it', (t) => {
    const priorWindow = globalThis.window;
    const priorDocument = globalThis.document;
    globalThis.window = { innerWidth: 800, innerHeight: 600 };
    let locks = 0;
    let exits = 0;
    let actions = 0;
    let touchToggles = 0;
    globalThis.document = { exitPointerLock: () => { exits++; } };
    t.after(() => { globalThis.window = priorWindow; globalThis.document = priorDocument; });
    const canvas = { requestPointerLock: () => { locks++; } };
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
    mesh.userData.entityId = 'target';
    const world = new THREE.Scene();
    world.add(mesh);
    t.after(() => { mesh.geometry.dispose(); mesh.material.dispose(); });
    let entity = { id: 'target', type: 'core:cube', data: { locked: true } };
    let authored = null;
    let touch = false;
    let tool = false;
    const grid = { modules: {
        get: (id) => ({
            'core.entities': { api: { get: () => entity } },
            'core.components': { api: { getInteraction: () => authored,
                dispatchObjectEvent: () => { actions++; } } },
            'core.input': { api: { getTouchControls: () => ({ active: touch }),
                toggleTouchInteractMode: () => { touchToggles++; } } },
            'core.ui': { api: { isPointerToolAssigned: () => tool } }
        })[id],
        emit: (event, data) => {
            if (event === 'entity:dblclicked') interactions._onEntityDoubleClick(data);
        }
    } };
    const interactions = new WorldInteractions(grid);
    const raycaster = new THREE.Raycaster();
    raycaster.intersectObjects = () => [{ object: mesh, point: new THREE.Vector3() }];
    const camera = new THREE.PerspectiveCamera();
    const scene = { grid, scene: world, renderer: { domElement: canvas },
        mouse: new THREE.Vector2(), raycaster, _getInteractionCamera: () => camera,
        _sortFlatlandIntersections: (hits) => hits, doubleClickMouseLook: true, freeLookActive: false };
    const click = () => SceneModule.onCanvasDoubleClick.call(scene,
        { target: canvas, clientX: 100, clientY: 100, button: 0 });
    click();
    assert.equal(locks, 1, 'locked ordinary geometry does not consume double-click');
    scene.freeLookActive = true;
    click();
    assert.equal(exits, 1, 'inert geometry also allows leaving mouse look');
    assert.deepEqual(scene.mouse.toArray(), [0, 0], 'locked look aims through the crosshair');
    scene.freeLookActive = false;
    authored = { label: 'Activate' };
    click();
    assert.equal(actions, 1);
    assert.equal(locks, 1, 'authored interactions own the double-click');
    authored = null;
    entity = { id: 'target', type: 'core:directory', onInteract: () => { actions++; } };
    click();
    assert.equal(actions, 2);
    assert.equal(locks, 1, 'folder opening retains the pointer mode');
    entity = { id: 'target', type: 'core:file', data: { mimeType: 'model/gltf-binary', name: 'model.glb' },
        onInteract: () => { throw new Error('stale model default'); } };
    click();
    assert.equal(locks, 2, 'a file configured for no action allows mouse look');
    entity.data.dblClickAction = 'viewer';
    click();
    assert.equal(locks, 2, 'configured file actions still own the gesture');
    entity = { id: 'target', type: 'core:cube' };
    mesh.userData.mediaAction = 'play';
    click();
    assert.equal(locks, 2, 'media control button presses never toggle mouse look');
    delete mesh.userData.mediaAction;
    scene.doubleClickMouseLook = false;
    click();
    assert.equal(locks, 2, 'disabled preference is respected');
    scene.doubleClickMouseLook = true;
    scene.viewMode = 'flatland';
    click();
    assert.equal(locks, 2, 'Flatland keeps its pointer');
    scene.viewMode = 'spatial';
    tool = true;
    click();
    assert.equal(locks, 2, 'assigned pointer tools retain the gesture');
    tool = false;
    touch = true;
    click();
    assert.equal(touchToggles, 1, 'touch uses the existing interact-mode toggle');
    assert.equal(locks, 2);
});

test('primary shape and secondary eraser survive restoration independently', t => {
    const { tools, event, placements } = harness(t, 'flatland');
    tools.choose('left', 'rectangle', true);
    tools.choose('right', 'erase', true);
    tools.setPreferences({ opacity:0.45 });
    tools.preferences = normalizePointerTools(tools.preferences);
    assert.equal(tools.mode('left'), 'rectangle');
    assert.equal(tools.mode('right'), 'erase');
    tools.begin(event());
    tools.move(event({clientX:480,clientY:360}));
    tools.update();
    assert.equal(tools.session.preview.material.opacity, 0.45);
    tools.release(event({clientX:500,clientY:400}));
    const data = placements[0][1];
    assert.equal(data.opacity, 0.45);
    assert.equal(data.strokePoints.length, 5);
    assert.deepEqual(data.strokePoints[0], data.strokePoints.at(-1));
    assert.ok(data.strokePoints.every(point => Math.abs(point[1]) < 1e-8));
    tools.begin(event({button:2,buttons:2}));
    assert.equal(tools.session.preferences.drawingTool, 'erase');
    tools.cancel();
    tools.reset('right');
    assert.equal(tools.mode('left'), 'rectangle');
    assert.equal(tools.isRightDragCameraEnabled(), true);
});

test('shape gestures replace previews and text places a floor-facing sign', t => {
    const { tools, event, placements } = harness(t, 'flatland');
    for (const [mode,count] of [['line',2], ['ellipse',65]]) {
        tools.choose('left',mode,true);
        tools.begin(event());
        for (let i=0;i<10;i++) tools.move(event({clientX:450+i,clientY:360}));
        tools.release(event({clientX:500,clientY:400}));
        const { strokePoints } = placements.at(-1)[1];
        assert.equal(strokePoints.length,count);
        assert.ok(strokePoints.flat().every(Number.isFinite));
        if (mode === 'ellipse') assert.ok(new THREE.Vector3(...strokePoints.at(-1)).length() < 1e-8);
    }
    const handlers = {};
    const editor = {
        style:{}, setAttribute(){}, focus(){}, select(){}, remove(){}, getBoundingClientRect:()=>({width:112,height:34}),
        addEventListener(key,fn){ handlers[key] = fn; }
    };
    document.body = {append(element){ assert.equal(element, editor); }};
    document.createElement = tag => tag === 'textarea' ? editor : {
        getContext: () => ({measureText: text => ({width:text.length * 60})})
    };
    tools.choose('left','text',true);
    tools.begin(event());
    tools.release(event());
    assert.equal(placements.length, 2);
    editor.value = 'Note';
    const key = key => handlers.keydown({key, preventDefault(){}, stopPropagation(){}});
    key('Enter');
    handlers.blur();
    assert.equal(placements.length, 3);
    tools.begin(event());
    tools.release(event());
    key('Escape');
    assert.equal(placements.length, 3);
    const [type, data] = placements.at(-1);
    assert.equal(type,'core:group');
    assert.equal(data.components[0].properties.text,'Note');
    assert.deepEqual(placements.slice(0,2).map(([,drawn])=>drawn.strokeOrder),[1,2]);

    // The tool edits words already under the pointer instead of covering them.
    const sign = new THREE.Object3D(), edits = [];
    sign.position.set(2,0,0);
    sign.updateMatrixWorld();
    tools.interactions.textAt = (x,y) => { assert.deepEqual([x,y],[400,300]); return sign; };
    tools.interactions.editText = object => tools.openText(object,{text:'Note',color:'#112233'},text=>edits.push(text));
    const reopen = () => { tools.begin(event()); tools.release(event()); };
    reopen();
    assert.deepEqual([editor.value,sign.visible],['Note',false]);
    assert.match(editor.style.cssText,/left:600px;top:300(\.0\d*)?px.*color:#112233/s);
    editor.value = 'Notes';
    key('Enter');
    assert.equal(sign.visible,true);
    reopen();
    editor.value = 'Lost';
    key('Escape');
    reopen();
    tools.cancel();
    assert.equal(sign.visible,true);
    assert.deepEqual(edits,['Notes']);
    assert.equal(placements.length,3);
    assert.ok(Math.abs(data.rotation.x + Math.PI/2) < 1e-8);
});

test('module pointer gestures are exclusive, cancelled on removal and safe across UI replacement', t => {
    const { tools, event, events } = harness(t, 'flatland');
    const calls = [];
    const def = {
        id:'measure', label:'Measure', shortcut:'m',
        onStart: e => calls.push(['start',e.button,e.point.y]),
        onMove: () => calls.push(['move']),
        onEnd: () => calls.push(['end']),
        onCancel: () => calls.push(['cancel'])
    };
    const owner = 'ext.measure';
    const remove = tools.registry.register(def,{owner});
    assert.throws(() => tools.registry.register(def,{owner}), /Duplicate/);
    assert.throws(() => tools.registry.register(def,{owner:'ext.other'}), /shortcut/);
    tools.choose('right','ext.measure:measure');
    assert.equal(tools.isRightDragCameraEnabled(), false);
    const right = event({button:2,buttons:2});
    tools.begin(right);
    tools.move(right);
    tools.release(right);
    assert.deepEqual(calls.map(c=>c[0]), ['start','move','end']);
    assert.equal(calls[0][1],2);
    assert.ok(Math.abs(calls[0][2]-0.01)<1e-8);
    tools.begin(right);
    for (const handler of events.get('module:before-unload')) handler({id:owner});
    assert.deepEqual(calls.at(-1), ['cancel']);
    assert.equal(tools.isRightDragCameraEnabled(), true);
    const dispose = tools.registry.register(def,{owner});
    remove();
    assert.equal(tools.registry.entries.size,1);
    const replacement = new PointerTools(tools.grid,tools.windowManager,tools.interactions);
    tools.destroy();
    replacement.init(tools.registry);
    t.after(() => replacement.destroy());
    replacement.choose('left','ext.measure:measure');
    replacement.begin(event());
    dispose();
    assert.equal(replacement.session,null);
    assert.equal(replacement.registry.entries.size,0);
    assert.equal(calls.filter(c=>c[0] === 'cancel').length,2);
});

test('Scale and Rotate assign independently and consume clicks without intercepting gizmo drags', t => {
    const { tools, event, placements, setAllowed } = harness(t, 'flatland');
    setAllowed(false); // Picking an existing object does not require spawn authority.
    const picks = [];
    tools.interactions._pickTransformTarget = (...args) => picks.push(args);
    tools.choose('left', 'scale', true);
    tools.choose('right', 'rotate');
    tools.preferences = normalizePointerTools(tools.preferences);
    assert.equal(tools.isRightDragCameraEnabled(), false);
    assert.equal(tools.isDragSelectionEnabled(0), false);
    for (const button of [0,2]) {
        assert.equal(tools.begin(event({button})), true);
        tools.update();
        tools.release(event({button}));
    }
    assert.deepEqual(picks, [['scale',400,300],['rotate',400,300]]);
    tools.begin(event());
    tools.move(event({clientX:450}));
    tools.release(event());
    assert.equal(picks.length,2);
    tools.interactions._gizmoBusy = () => true;
    assert.equal(tools.begin(event()),false);
    assert.equal(placements.length,0);
});

test('transform tools pick visible active objects and require modify permission', t => {
    const { scene,tools } = harness(t);
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
    mesh.userData.entityId = 'target';
    mesh.position.z = -3;
    scene.scene.add(mesh);
    mesh.updateMatrixWorld(true);
    const target = { id:'target', mesh, type:'core:cube', data:{ owner:'owner' } };
    let allowed = false;
    const modes = [];
    const wi = Object.assign(Object.create(WorldInteractions.prototype), {
        grid:tools.grid,
        _getActiveEntity:id => id === target.id ? target : null,
        _canLocally:(action,owner) => allowed && action === 'entity:modify' && owner === 'owner',
        _beginFreeTransform(entity) {
            assert.equal(entity,target);
            this.freeTransform = { controls:{ setMode: mode => modes.push(mode) } };
            return true;
        },
        _endFreeTransform() { this.freeTransform = null; }
    });
    wi._pickTransformTarget('scale',400,300);
    assert.deepEqual(modes,[]);
    allowed = true;
    wi._pickTransformTarget('rotate',400,300);
    assert.deepEqual(modes,['rotate']);
    mesh.visible = false;
    wi._pickTransformTarget('scale',400,300);
    assert.equal(wi.freeTransform,null);
    assert.deepEqual(modes,['rotate']);
    mesh.geometry.dispose();
    mesh.material.dispose();
});

test('bucket and eyedropper distinguish interiors from outlines, respect ownership and support undo', async t => {
    const {tools, scene} = harness(t, 'flatland');
    const data = {...drawing(), position:{x:0,y:0,z:0}, strokeNormal:[0,1,0],
        strokePoints:[[-1,0,-1],[1,0,-1],[1,0,1],[-1,0,1],[-1,0,-1]]};
    const stroke = new StrokeEntity('ink', 'core:stroke', data, tools.grid);
    await stroke.onCreate();
    stroke.mesh.userData.entityId = 'ink';
    scene.scene.add(stroke.mesh);
    scene.scene.updateMatrixWorld();
    const history = [];
    const wi = Object.assign(Object.create(WorldInteractions.prototype), {
        grid:tools.grid, _getActiveEntity:()=>stroke, history, _canLocally:()=>false
    });
    const paint = (x, mode='fill') => wi.paintDrawing(mode, x, 300, '#123456');
    paint(400);
    assert.equal(history.length, 0);
    wi._canLocally = () => true;
    paint(400);
    assert.equal(paint(400,'eyedropper'), '#123456');
    assert.equal(paint(300,'eyedropper'), '#ffcc00');
    history[0].undo();
    assert.equal(stroke.fillMesh.visible, false);
    history[0].redo();
    stroke.applyStoredAppearance();
    assert.equal(stroke.fillMesh.material.color.getHexString(), '123456');
    const restored = new StrokeEntity('ink', 'core:stroke', JSON.parse(JSON.stringify(stroke.data)), tools.grid);
    await restored.onCreate();
    assert.equal(restored.fillMesh.material.color.getHexString(), '123456');
    stroke.setStrokeData({strokeBreaks:[2]});
    assert.equal(stroke.fillMesh, null);
    paint(300);
    assert.equal(stroke.data.color, '#123456');
    history.at(-1).undo();
    assert.equal(stroke.data.color, '#ffcc00');
    restored.onDestroy();
    stroke.onDestroy();
});

test('bucket respects occlusion and Flatland order for unpainted interiors', async t => {
    const {tools, scene} = harness(t, 'flatland');
    const entities = new Map();
    for (const [id, y, strokeFill] of [['outline', 1, null], ['painted', 0, '#112233']]) {
        const stroke = new StrokeEntity(id, 'core:stroke', {
            ...drawing(), position:{x:0,y,z:0}, strokeNormal:[0,1,0], strokeFill,
            strokePoints:[[-1,0,-1],[1,0,-1],[1,0,1],[-1,0,1],[-1,0,-1]]
        }, tools.grid);
        await stroke.onCreate();
        stroke.mesh.userData.entityId = id;
        stroke.mesh.position.y = y;
        scene.scene.add(stroke.mesh);
        entities.set(id, stroke);
        t.after(() => stroke.onDestroy());
    }
    const history = [];
    const wi = Object.assign(Object.create(WorldInteractions.prototype), {
        grid:tools.grid, history, _getActiveEntity:id => entities.get(id), _canLocally:()=>true
    });
    const fill = () => wi.paintDrawing('fill', 400, 300, '#abcdef');
    scene.scene.updateMatrixWorld();
    assert.equal(wi.paintDrawing('eyedropper', 400, 300), '#112233');
    fill();
    assert.equal(entities.get('painted').data.strokeFill, '#112233');
    assert.equal(entities.get('outline').data.strokeFill, '#abcdef');
    history.pop().undo();

    const image = new THREE.Mesh(new THREE.PlaneGeometry(4,4), new THREE.MeshBasicMaterial());
    image.userData.entityId = 'image';
    image.rotation.x = -Math.PI/2;
    image.position.y = 2;
    scene.scene.add(image);
    scene.scene.updateMatrixWorld();
    t.after(() => { image.geometry.dispose(); image.material.dispose(); });
    fill();
    assert.equal(history.length, 0, 'a closer image blocks the bucket');
    const depth = new FlatlandDepthManager();
    depth.ranks.set('outline', 2);
    depth.ranks.set('image', 1);
    scene._sortFlatlandIntersections = hits => depth.sortIntersections(hits);
    fill();
    assert.equal(entities.get('outline').data.strokeFill, '#abcdef', 'Flatland can place the outline above the image');
});

test('picker layouts preserve exact RGB values including neutrals and hue boundaries', () => {
    for (const value of ['#000000','#ffffff','#445566','#ffcc00','#ff0000','#00ff00','#0000ff','#12aa93']) {
        assert.equal(inkToHex(hexToInk(value)),value);
    }
});

test('region fill follows crossing and separate strokes, keeps holes, and rejects open areas', () => {
    const line = (...points) => ({mesh:new THREE.Mesh(), data:{...drawing(),strokePoints:points.map(([x,y])=>[x,y,0])}});
    const square = x => line([-x,-x],[x,-x],[x,x],[-x,x],[-x,-x]);
    const ray = x => new THREE.Ray(new THREE.Vector3(x,0,5), new THREE.Vector3(0,0,-1));
    const fill = (strokes,x=0) => drawingRegion(strokes,ray(x),'#123456');
    const ring = fill([square(3),square(1)],2);
    assert.equal(ring.strokeBreaks.length,1);
    assert.deepEqual(ring.rotation,{x:0,y:0,z:0},'bypass camera-facing spawn rotation');
    const mesh = new THREE.Mesh(createStrokeGeometry(JSON.parse(JSON.stringify(ring))),new THREE.MeshBasicMaterial({side:THREE.DoubleSide}));
    mesh.position.copy(ring.position);
    mesh.updateMatrixWorld();
    const hits = x => new THREE.Raycaster(ray(x).origin,ray(x).direction).intersectObject(mesh,false);
    assert.ok(hits(2).length);
    assert.equal(hits(0).length,0);
    assert.equal(hits(4).length,0);
    const lines = [line([-1,-1],[1,-1]),line([1,-1],[0,1]),line([0,1],[-1,-1])];
    assert.ok(fill(lines));
    assert.equal(fill(lines.slice(1)),null);
    assert.ok(fill([line([-1,-1],[1,-1],[1,1],[-1,1],[-1,-2])]));
    const divided = fill([square(2),line([0,-3],[0,3])],1);
    assert.ok(divided.strokePoints.every(([x])=>x>-1));
    lines[0].mesh.position.z=1;
    lines[0].mesh.updateMatrixWorld();
    assert.equal(fill(lines),null);
});

test('matching ink follows connected colors and respects gaps, holes and drawing planes', () => {
    const make = (id, points, color='#ffcc00') => ({id,mesh:new THREE.Mesh(),data:{
        ...drawing(),color,strokePoints:points.map(([x,y])=>[x,y,0])
    }});
    const square = make('square',[[0,0],[2,0],[2,2],[0,2],[0,0]]);
    square.data.strokeFill = '#FFCC00';
    square.fillMesh = {visible:true};
    const join = make('join',[[2,1],[3,1]]);
    const other = make('other',[[3,1],[4,1]],'#0000ff');
    const far = make('far',[[4,1],[5,1]]);
    const cross = make('cross',[[2.5,0],[2.5,2]]);
    const behind = make('behind',[[2,1],[3,1]]);
    behind.mesh.position.z = 2;
    behind.mesh.updateMatrixWorld();
    const strokes = [square,join,other,far,cross,behind];
    const matching = () => matchingInk(strokes,join,'color',new THREE.Vector3(2.3,1,0)).map(e=>e.id+'.'+e.field);
    assert.deepEqual(matching(),['join.color','square.color','square.strokeFill','cross.color']);
    square.data.strokeFill = '#ff0000';
    assert.deepEqual(matching(),['join.color','square.color','cross.color']);
    const island = make('island',[[1,1],[1.5,1]]);
    const ring = make('ring',[[0,0],[2,0],[2,2],[0,2],[.5,.5],[.5,1.5],[1.8,1.5],[1.8,.5]]);
    Object.assign(ring.data,{strokeRegion:true,strokeBreaks:[4]});
    assert.deepEqual(matchingInk([ring,island],ring,'color',new THREE.Vector3(.25,.25,0)).map(e=>e.id),['ring']);
});

test('the Flatland shape button remembers its left shape across tools and reloads', t => {
    const {tools} = harness(t,'flatland');
    tools.choose('left','ellipse',true);
    tools.choose('right','rectangle',true);
    assert.equal(tools.preferences.lastShape,'ellipse');
    tools.choose('left','draw',true);
    assert.equal(normalizePointerTools(tools.preferences).lastShape,'ellipse');
    tools.choose('left','rectangle',true);
    tools.choose('left','line',true);
    assert.equal(tools.preferences.lastShape ?? 'rectangle','rectangle');
});

test('camera views restore both buttons independently and share ink across restarts', t => {
    const { tools, scene, events } = harness(t);
    let saved;
    tools.grid.storage = { get: () => saved, set: (_, value) => { saved = structuredClone(value); } };
    const switchView = mode => {
        scene.api.getViewMode = () => mode;
        for (const handler of events.get('camera:view-mode-changed')) handler({ mode });
    };
    tools.reset();
    const spatial = tools.preferences;
    switchView('flatland');
    tools.choose('left', 'ellipse', true);
    tools.choose('right', 'line', true);
    tools.setPreferences({color:'#123456'});
    switchView('spatial');
    assert.deepEqual(tools.preferences, {...spatial, color:'#123456'});
    tools.choose('left','pan');
    switchView('flatland');
    assert.equal(tools.mode('left'), 'ellipse');
    assert.equal(tools.mode('right'), 'line');
    tools.destroy();
    const restored = new PointerTools(tools.grid, tools.windowManager, tools.interactions);
    restored.init();
    t.after(() => restored.destroy());
    assert.equal(restored.mode('left'), 'ellipse');
    assert.equal(restored.mode('right'), 'line');
    switchView('spatial');
    assert.equal(restored.preferences.leftDragCamera, true);
    assert.equal(restored.preferences.right, 'default');
    assert.equal(restored.preferences.color, '#123456');
});

test('eyedropper reads a single rendered pixel at canvas resolution and cancels stale picks', t => {
    const { scene, tools, event } = harness(t);
    const reads = [];
    let rendered = false;
    scene.grid = tools.grid;
    scene._sampleSceneColor = SceneModule._sampleSceneColor;
    scene.renderer.render = () => { rendered = true; };
    scene.renderer.getContext = () => ({
        drawingBufferWidth:1600, drawingBufferHeight:1200, isContextLost:()=>false,
        readPixels(x,y,w,h,format,type,pixel) {
            assert.ok(rendered);
            reads.push([x,y,w,h]);
            pixel.set([8,160,255,255]);
        }
    });
    tools.interactions.paintDrawing = () => undefined;
    tools.choose('left','eyedropper',true);
    const pick = () => {
        tools.begin(event());
        tools.release(event());
    };
    pick();
    assert.equal(reads.length,0);
    SceneModule.api.renderFrame.call(scene);
    assert.deepEqual(reads,[[800,599,1,1]]);
    assert.equal(tools.preferences.color,'#08a0ff');
    pick();
    tools.setPreferences({color:'#ffffff'});
    SceneModule.api.renderFrame.call(scene);
    assert.equal(reads.length,1);
    assert.equal(tools.preferences.color,'#ffffff');
});

test('drawer order survives owner reload and never revives an unavailable tool', () => {
    const owner = 'ext.dice-tray';
    const dice = { id:owner + ':throw-dice', owner, label:'Throw dice' };
    const draw = { id:'draw' }, erase = { id:'erase' };
    const layout = pointerLayout({ custom:[{ id:'custom:game', name:'Game', tools:[] }] });
    const tools = { layout, grid:{ modules:{ manifests:new Map([[owner, { name:'Dice Tray' }]]) } } };
    const list = entries => drawers(tools, entries, ['draw','erase']);
    moveTool(layout, 'custom:game', [], draw.id);
    moveTool(layout, 'custom:game', [], dice.id, draw.id);
    moveTool(layout, 'custom:game', [], dice.id, draw.id);
    moveTool(layout, 'left', [draw.id, erase.id, dice.id], dice.id, draw.id);
    assert.deepEqual(layout.order.left, [dice.id, draw.id, erase.id]);
    assert.equal(layout.order.right, undefined);
    assert.deepEqual(list([draw, erase]).map(d => d.name), ['Drawing','All tools','Game']);
    assert.deepEqual(list([draw, erase]).at(-1).tools, [draw]);
    tools.layout = pointerLayout(JSON.parse(JSON.stringify(layout)));
    const replacement = { ...dice, label:'Roll now' };
    const after = list([draw, erase, replacement]);
    assert.deepEqual(after.map(d => d.name), ['Drawing','Dice Tray','All tools','Game']);
    assert.deepEqual(after[1].tools, [replacement]);
    assert.deepEqual(after.at(-1).tools, [replacement, draw]);
    assert.deepEqual(sortedTools([draw, erase, replacement], tools.layout.order.left), [replacement, draw, erase]);
});

test('pointer layout validates stored sizes, unique drawer IDs and tool slots', () => {
    const layout = pointerLayout({ width:Infinity, order:{ left:['erase','erase',null] },
        custom:[null, { id:'left', name:'bad' }, { id:'custom:1', name:'  My tools ', tools:['draw', 'draw'] },
            { id:'custom:1', name:'Duplicate' }] });
    assert.equal(layout.width, DEFAULT_TOOLBAR_WIDTH);
    assert.equal(toolbarWidth(-100), 260);
    assert.equal(toolbarWidth(5000), 1200);
    assert.deepEqual(layout.custom, [{ id:'custom:1', name:'My tools', tools:['draw'] }]);
    assert.deepEqual(layout.order.left, ['erase']);
    moveTool(layout, 'left', ['erase','draw'], 'unknown', 'draw');
    assert.deepEqual(layout.order.left, ['erase']);
});

test('reset restores toolbar width and automatic rows without erasing custom drawers', () => {
    const saves = [];
    const tools = new PointerTools({ modules:{ get:()=>null }, storage:{set:(k,v)=>saves.push([k,v])} }, {}, {});
    tools.refreshRegistry = () => {};
    tools.layout = pointerLayout({ active:'custom:1', width:560, order:{ left:['rotate'], right:['scale'], drawing:['line'] },
        custom:[{ id:'custom:1', name:'Notes', tools:['draw','erase'] }] });
    tools.resetLayout('left');
    assert.deepEqual(tools.layout.order, { right:['scale'], drawing:['line'] });
    assert.equal(tools.layout.width, 560);
    tools.resetLayout();
    assert.deepEqual(tools.layout.order, {});
    assert.equal(tools.layout.active, 'drawing');
    assert.equal(tools.layout.width, DEFAULT_TOOLBAR_WIDTH);
    assert.deepEqual(tools.layout.custom[0].tools, ['draw','erase']);
    assert.equal(saves.at(-1)[0], 'pointerLayout:v1');
});

test('drawer actions cannot replace pointer assignments', t => {
    const { tools } = harness(t, 'flatland');
    const options = { owner:'ext.actions' };
    const action = { id:'open', label:'Open', onActivate() {} };
    const key = 'ext.actions:open';
    const listed = canvas => choices(tools, 'left', canvas).some(entry => entry.id === key);
    assert.throws(() => tools.registry.registerAction({ ...action, onStart() {} }, options), /onActivate/);
    assert.throws(() => tools.registry.register(action, options), /onStart/);
    const dispose = tools.registry.registerAction(action, options);
    assert.equal(listed(true), true);
    assert.equal(listed(false), false);
    tools.choose('left', key, true);
    assert.equal(tools.external('left'), null);
    dispose();
    assert.equal(listed(true), false);
});
