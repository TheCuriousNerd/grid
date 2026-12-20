// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { InputController } from '../src/modules/core/input/InputController.js';
import { TouchControls } from '../src/modules/core/input/TouchControls.js';
import SceneModule, {
    CAMERA_MODE_TRANSITION_DURATION,
    DEFAULT_THIRD_PERSON_POSITION_OFFSET,
    DEFAULT_THIRD_PERSON_ROTATION_OFFSET,
    THIRD_PERSON_FIRST_PERSON_DISTANCE
} from '../src/modules/core/scene/index.js';
import { WorldInteractions } from '../src/modules/core/ui/WorldInteractions.js';

class InputEvent extends Event {
    constructor(type, init = {}) {
        super(type, { bubbles: init.bubbles, cancelable: init.cancelable });
        for (const [key, value] of Object.entries(init)) {
            if (!['bubbles', 'cancelable', 'view'].includes(key)) {
                Object.defineProperty(this, key, { value, configurable: true });
            }
        }
    }
}

class Element extends EventTarget {
    constructor(tagName = 'div') {
        super();
        this.tagName = tagName.toUpperCase();
        this.style = {};
        this.attributes = new Map();
        this.children = [];
    }
    setAttribute(name, value) { this.attributes.set(name, String(value)); }
    getAttribute(name) { return this.attributes.get(name) ?? null; }
    append(...nodes) { for (const node of nodes) this.appendChild(node); }
    appendChild(node) { this.children.push(node); return node; }
    remove() {}
}

function fixture(t, { held = false, firstPerson = false } = {}) {
    const previousWindow = globalThis.window;
    const previousDocument = globalThis.document;
    const view = new EventTarget();
    Object.assign(view, { innerWidth: 800, innerHeight: 600, WheelEvent: InputEvent, MouseEvent: InputEvent });
    const touchListeners = new Map();
    const documentRef = {
        head: new Element(), body: new Element(), activeElement: null,
        createElement: tag => new Element(tag),
        addEventListener(type, listener) {
            if (!touchListeners.has(type)) touchListeners.set(type, new Set());
            touchListeners.get(type).add(listener);
        },
        removeEventListener(type, listener) { touchListeners.get(type)?.delete(listener); }
    };
    globalThis.window = view;
    globalThis.document = documentRef;
    const canvas = new Element('canvas');
    // Node provides native cancelable Events/EventTargets, but no DOM ancestry.
    // Wire the browser's canvas -> window bubbling seam so both real handlers
    // receive the same event, in the same order, including defaultPrevented.
    const dispatchAtCanvas = canvas.dispatchEvent.bind(canvas);
    canvas.dispatchEvent = event => {
        dispatchAtCanvas(event);
        if (event.bubbles && !event.cancelBubble) view.dispatchEvent(event);
        return !event.defaultPrevented;
    };
    const modules = new Map();
    const grid = { modules: {
        get: id => modules.get(id) || null,
        emit() {}
    } };
    const scene = Object.assign(Object.create(SceneModule), {
        grid, camera: new THREE.PerspectiveCamera(75, 4 / 3, 0.1, 1000),
        viewMode: 'spatial', cameraMode: 'first', walkMode: false,
        thirdPersonPositionOffset: { ...DEFAULT_THIRD_PERSON_POSITION_OFFSET },
        thirdPersonRotationOffset: { ...DEFAULT_THIRD_PERSON_ROTATION_OFFSET },
        thirdPersonPlayerPosition: null, thirdPersonPlayerQuaternion: null,
        _cameraModeTransition: null, freeLookActive: false,
        _scheduleThirdPersonPositionOffsetPersist() { this.persistScheduled = (this.persistScheduled || 0) + 1; }
    });
    scene.camera.position.set(2, 3, 4);
    scene.camera.updateMatrixWorld(true);
    scene.api = Object.fromEntries(Object.entries(SceneModule.api).map(([key, value]) =>
        [key, typeof value === 'function' ? value.bind(scene) : value]));
    const interactions = Object.assign(Object.create(WorldInteractions.prototype), {
        grid, dragState: null,
        _mouseRay: () => new THREE.Ray(scene.camera.position.clone(), scene.camera.getWorldDirection(new THREE.Vector3())),
        _previewTransformEdit() {}, _updateDropTargetHighlight() {}, _updateDomDropHover() {}
    });
    modules.set('core.scene', scene);
    modules.set('core.ui', { worldInteractions: interactions });
    if (!firstPerson) scene.api.setCameraMode('third', { persist: false });
    let object = null;
    if (held) {
        object = new THREE.Object3D();
        const direction = scene.camera.getWorldDirection(new THREE.Vector3());
        object.position.copy(scene.camera.position).addScaledVector(direction, 6);
        interactions.dragState = {
            active: true, distance: 6, camYaw: interactions._cameraYaw(scene.camera),
            members: [{ entity: object, offset: new THREE.Vector3() }],
            lastX: 400, lastY: 300, snap: false, undoBefore: []
        };
    }
    const wheels = [];
    const cameraResults = [];
    canvas.addEventListener('wheel', event => {
        wheels.push(event);
        cameraResults.push(scene.onCanvasWheel(event));
    });
    const carryWheel = event => interactions._onDragWheel(event);
    view.addEventListener('wheel', carryWheel);
    const controller = new InputController();
    const touch = new TouchControls(controller, {
        documentRef, view, resolveCanvas: () => canvas,
        resolveCanvasMode: () => false,
        resolveObjectDrag: () => !!interactions.dragState,
        createWheelEvent: (type, init) => new InputEvent(type, init),
        createMouseEvent: (type, init) => new InputEvent(type, init),
        now: () => 100, setTimeoutFn: () => 0, clearTimeoutFn() {}
    });
    touch.enable();
    touch.setInteractMode(true);
    const fingers = new Map();
    const send = (type, points) => {
        const changedTouches = points.map(([identifier, clientX, clientY]) => ({ identifier, clientX, clientY }));
        for (const point of changedTouches) {
            if (type === 'touchend' || type === 'touchcancel') fingers.delete(point.identifier);
            else fingers.set(point.identifier, point);
        }
        const event = { type, target: canvas, changedTouches, touches: [...fingers.values()], preventDefault() {} };
        for (const listener of [...(touchListeners.get(type) || [])]) listener(event);
    };
    const begin = () => send('touchstart', [[1, 300, 300], [2, 500, 300]]);
    const span = distance => send('touchmove', [[1, 400 - distance / 2, 300], [2, 400 + distance / 2, 300]]);
    t.after(() => {
        touch.dispose();
        controller.dispose();
        view.removeEventListener('wheel', carryWheel);
        if (previousWindow === undefined) delete globalThis.window; else globalThis.window = previousWindow;
        if (previousDocument === undefined) delete globalThis.document; else globalThis.document = previousDocument;
    });
    return { scene, interactions, object, wheels, cameraResults, begin, span };
}

function close(actual, expected, label) {
    assert.ok(Math.abs(actual - expected) < 1e-9, `${label}: ${actual} vs ${expected}`);
}

test('INTERACT pinch bubbles through the camera wheel path with reversible zoom and no FOV or player movement', t => {
    const h = fixture(t);
    const anchor = h.scene.thirdPersonPlayerPosition.clone();
    const distance = h.scene.thirdPersonPositionOffset.z;
    const fov = h.scene.camera.fov;
    h.begin();
    h.span(240);
    assert.equal(h.wheels.length, 1);
    const wheel = h.wheels[0];
    assert.ok(wheel.deltaY < 0, 'spreading fingers is wheel-up toward the avatar');
    assert.equal(wheel.bubbles, true);
    assert.equal(wheel.cancelable, true);
    assert.equal(wheel.deltaMode, 0);
    assert.equal(wheel.ctrlKey, false, 'pinch changes distance rather than Ctrl-wheel camera height');
    assert.equal(wheel.defaultPrevented, true);
    assert.deepEqual([wheel.clientX, wheel.clientY], [400, 300]);
    assert.ok(h.scene.thirdPersonPositionOffset.z < distance);
    h.span(200);
    assert.ok(h.wheels[1].deltaY > 0, 'bringing fingers together pulls the camera back');
    close(h.scene.thirdPersonPositionOffset.z, distance, 'reverse pinch restores camera distance');
    assert.ok(h.scene.thirdPersonPlayerPosition.distanceTo(anchor) < 1e-9);
    assert.equal(h.scene.camera.fov, fov);
    assert.deepEqual(h.cameraResults, [true, true]);
});

test('INTERACT pinch uses the existing continuous first/third-person wheel handoff', t => {
    const h = fixture(t, { firstPerson: true });
    const initialPosition = h.scene.camera.position.clone();
    const initialFacing = h.scene.camera.quaternion.clone();
    const fov = h.scene.camera.fov;
    h.begin();
    h.span(240);
    assert.equal(h.scene.cameraMode, 'first', 'zooming closer in first person stays at the eye');
    h.span(120);
    assert.equal(h.scene.cameraMode, 'third', 'pulling back leaves first person through the camera rig');
    assert.equal(h.scene._cameraModeTransition?.mode, 'third');
    assert.ok(h.scene.thirdPersonPositionOffset.z > THIRD_PERSON_FIRST_PERSON_DISTANCE);
    h.scene._updateCameraModeTransition(CAMERA_MODE_TRANSITION_DURATION);
    h.span(240);
    assert.equal(h.scene._cameraModeTransition?.mode, 'first');
    h.scene._updateCameraModeTransition(CAMERA_MODE_TRANSITION_DURATION);
    assert.equal(h.scene.cameraMode, 'first');
    assert.equal(h.scene.thirdPersonPositionOffset.z, 0);
    assert.ok(h.scene.camera.position.distanceTo(initialPosition) < 1e-9);
    assert.ok(1 - Math.abs(h.scene.camera.quaternion.dot(initialFacing)) < 1e-12);
    assert.equal(h.scene.camera.fov, fov);
});

test('a held object owns pinch wheel distance and its 1–60 bounds while camera zoom remains unchanged', t => {
    const h = fixture(t, { held: true });
    const cameraPosition = h.scene.camera.position.clone();
    const cameraFacing = h.scene.camera.quaternion.clone();
    const cameraDistance = h.scene.thirdPersonPositionOffset.z;
    const fov = h.scene.camera.fov;
    h.begin();
    h.span(240);
    close(h.interactions.dragState.distance, 7.2, 'spreading pushes the held object farther away');
    close(h.object.position.distanceTo(cameraPosition), 7.2, 'the actual carried-object transform follows the distance');
    h.span(200);
    close(h.interactions.dragState.distance, 6, 'closing pulls the held object nearer');
    h.interactions.dragState.distance = 59;
    h.span(240);
    assert.equal(h.interactions.dragState.distance, 60);
    h.interactions.dragState.distance = 1.01;
    h.span(200);
    assert.equal(h.interactions.dragState.distance, 1);
    assert.ok(h.wheels.every(event => event.defaultPrevented), 'the window carry handler consumes every pinch wheel');
    assert.ok(h.cameraResults.every(result => result === false), 'canvas camera handler yields before bubbling to the held object');
    assert.equal(h.scene.thirdPersonPositionOffset.z, cameraDistance);
    assert.ok(h.scene.camera.position.distanceTo(cameraPosition) < 1e-9);
    assert.ok(1 - Math.abs(h.scene.camera.quaternion.dot(cameraFacing)) < 1e-12);
    assert.equal(h.scene.camera.fov, fov);
});
