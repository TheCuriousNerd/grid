import assert from 'node:assert/strict';
import test from 'node:test';

import CoreInput from '../src/modules/core/input/index.js';
import { InputController } from '../src/modules/core/input/InputController.js';
import {
    TouchControls,
    classifyTouchZone,
    computeStickAxis,
    shouldEnableTouchControls
} from '../src/modules/core/input/TouchControls.js';

const WIDTH = 800;
const HEIGHT = 600;

function fakeElement() {
    const el = {
        style: {},
        className: '',
        textContent: '',
        children: [],
        append(...nodes) { el.children.push(...nodes); },
        appendChild(node) { el.children.push(node); return node; },
        remove() { el.removed = true; },
        removed: false
    };
    return el;
}

function fakeDocument() {
    const listeners = new Map();
    return {
        head: fakeElement(),
        body: fakeElement(),
        createElement: () => fakeElement(),
        addEventListener(type, handler) {
            if (!listeners.has(type)) listeners.set(type, new Set());
            listeners.get(type).add(handler);
        },
        removeEventListener(type, handler) {
            listeners.get(type)?.delete(handler);
        },
        dispatch(type, event) {
            let prevented = false;
            const payload = { preventDefault: () => { prevented = true; }, ...event };
            for (const handler of listeners.get(type) || []) handler(payload);
            return prevented;
        },
        listenerCount: () => [...listeners.values()].reduce((n, set) => n + set.size, 0)
    };
}

// InputController binds window handlers in its constructor. The touch layer
// never touches window itself, but building a real controller is what makes
// these tests cover the integration rather than a mock of it.
function withFakeWindow(build) {
    const previous = globalThis.window;
    globalThis.window = {
        addEventListener() {},
        removeEventListener() {}
    };
    try {
        return build();
    } finally {
        if (previous === undefined) delete globalThis.window;
        else globalThis.window = previous;
    }
}

function setup() {
    const controller = withFakeWindow(() => new InputController());
    const document = fakeDocument();
    const touch = new TouchControls(controller, {
        documentRef: document,
        view: { innerWidth: WIDTH, innerHeight: HEIGHT }
    });
    touch.enable();
    return { controller, document, touch };
}

const canvas = { tagName: 'CANVAS' };
const point = (identifier, clientX, clientY) => ({ identifier, clientX, clientY });
const touchEvent = (target, ...changedTouches) => ({ target, changedTouches });

test('the screen edges outrank the movement half', () => {
    // The left strip sits inside the left half; a bezel touch there must mean
    // altitude, not a joystick that the thumb cannot pull left from.
    assert.equal(classifyTouchZone(4, 300, WIDTH, HEIGHT), 'lift');
    assert.equal(classifyTouchZone(WIDTH - 4, 300, WIDTH, HEIGHT), 'lift');
    assert.equal(classifyTouchZone(200, 300, WIDTH, HEIGHT), 'move');
    assert.equal(classifyTouchZone(600, 300, WIDTH, HEIGHT), 'look');
});

test('stick axis inverts screen y and clamps to the unit disc', () => {
    // Screen y grows downward; pushing up must drive forward.
    const up = computeStickAxis(100, 100, 100, 36, 64);
    assert.equal(up.y, 1);
    assert.equal(up.x, 0);

    // A corner push is past full deflection on both axes at once. Clamping to
    // the square would let diagonals outrun straight lines by ~41%.
    const corner = computeStickAxis(100, 100, 300, -100, 64);
    assert.ok(Math.abs(Math.hypot(corner.x, corner.y) - 1) < 1e-9);
    assert.equal(corner.deflection, 1);
});

test('a stick push sets both the analog axis and the movement booleans', () => {
    const { controller, document } = setup();
    document.dispatch('touchstart', touchEvent(canvas, point(1, 200, 300)));
    document.dispatch('touchmove', touchEvent(canvas, point(1, 200, 236)));

    assert.deepEqual(controller.getMoveAxis(), { x: 0, y: 1 });
    assert.equal(controller.keys.forward, true);
    assert.equal(controller.keys.backward, false);
});

test('a resting thumb inside the deadzone does not creep', () => {
    const { controller, document } = setup();
    document.dispatch('touchstart', touchEvent(canvas, point(1, 200, 300)));
    document.dispatch('touchmove', touchEvent(canvas, point(1, 204, 296)));

    for (const key of ['forward', 'backward', 'left', 'right']) {
        assert.equal(controller.keys[key], false, key);
    }
});

test('full deflection sprints, and releasing clears it', () => {
    const { controller, document } = setup();
    document.dispatch('touchstart', touchEvent(canvas, point(1, 200, 300)));
    document.dispatch('touchmove', touchEvent(canvas, point(1, 200, 240)));
    assert.equal(controller.keys.sprint, true);

    document.dispatch('touchend', touchEvent(canvas, point(1, 200, 240)));
    assert.equal(controller.keys.sprint, false);
    assert.deepEqual(controller.getMoveAxis(), { x: 0, y: 0 });
});

test('joystick and look drags coexist and keep their roles', () => {
    const { controller, document } = setup();
    document.dispatch('touchstart', touchEvent(canvas, point(1, 200, 300), point(2, 600, 300)));
    document.dispatch('touchmove', touchEvent(canvas, point(1, 200, 260), point(2, 640, 310)));

    assert.ok(controller.getMoveAxis().y > 0, 'the left touch still drives movement');
    assert.deepEqual(controller.getMouseDelta(), { x: 40, y: 10 }, 'the right touch still looks');

    // Lifting the joystick must not promote the look touch into its slot.
    document.dispatch('touchend', touchEvent(canvas, point(1, 200, 260)));
    document.dispatch('touchmove', touchEvent(canvas, point(2, 660, 310)));
    assert.deepEqual(controller.getMoveAxis(), { x: 0, y: 0 });
    assert.deepEqual(controller.getMouseDelta(), { x: 20, y: 0 });
});

test('an edge drag holds up or down past the deadzone only', () => {
    const { controller, document } = setup();
    document.dispatch('touchstart', touchEvent(canvas, point(1, 4, 300)));

    document.dispatch('touchmove', touchEvent(canvas, point(1, 4, 292)));
    assert.equal(controller.keys.up, false, 'inside the deadzone');

    document.dispatch('touchmove', touchEvent(canvas, point(1, 4, 260)));
    assert.equal(controller.keys.up, true);
    assert.equal(controller.keys.down, false);

    document.dispatch('touchmove', touchEvent(canvas, point(1, 4, 340)));
    assert.equal(controller.keys.up, false);
    assert.equal(controller.keys.down, true);

    document.dispatch('touchend', touchEvent(canvas, point(1, 4, 340)));
    assert.equal(controller.keys.down, false);
});

test('touches outside the world are left to the UI that owns them', () => {
    const { controller, document } = setup();
    const windowChrome = { tagName: 'DIV' };

    const prevented = document.dispatch('touchstart', touchEvent(windowChrome, point(1, 200, 300)));
    document.dispatch('touchmove', touchEvent(windowChrome, point(1, 200, 240)));

    assert.equal(prevented, false, 'a window drag must still scroll');
    assert.deepEqual(controller.getMoveAxis(), { x: 0, y: 0 });
    assert.equal(controller.keys.forward, false);
});

test('disposing mid-drag releases held movement', () => {
    const { controller, document, touch } = setup();
    document.dispatch('touchstart', touchEvent(canvas, point(1, 200, 300)));
    document.dispatch('touchmove', touchEvent(canvas, point(1, 200, 240)));
    assert.equal(controller.keys.forward, true);

    touch.dispose();

    assert.equal(controller.keys.forward, false);
    assert.equal(controller.keys.sprint, false);
    assert.deepEqual(controller.getMoveAxis(), { x: 0, y: 0 });
    assert.equal(document.listenerCount(), 0, 'a reload must not leave handlers behind');
});

test('the movement loop can read the analog axis where it actually looks', () => {
    // core.scene reads input.getKeys()/getMouseDelta()/getMoveAxis() on the
    // module object, not on module.api. A reader added only to `api` resolves
    // to undefined there, and because setMoveAxis also mirrors onto the
    // booleans the player still moves — at full speed, in eight directions,
    // with no symptom other than the throttle quietly doing nothing.
    const stub = { controller: withFakeWindow(() => new InputController()) };
    for (const name of ['getKeys', 'getMouseDelta', 'getMoveAxis']) {
        assert.equal(typeof CoreInput[name], 'function', `${name} must exist on the module`);
    }
    stub.controller.setMoveAxis(0.5, -0.5);
    assert.deepEqual(CoreInput.getMoveAxis.call(stub), { x: 0.5, y: -0.5 });
});

test('auto mode needs a coarse pointer and real touch points', () => {
    const coarse = { navigator: { maxTouchPoints: 5 }, matchMedia: () => ({ matches: true }) };
    const mouse = { navigator: { maxTouchPoints: 0 }, matchMedia: () => ({ matches: false }) };
    // A touchscreen laptop reports touch points but a fine primary pointer.
    const hybrid = { navigator: { maxTouchPoints: 10 }, matchMedia: () => ({ matches: false }) };

    assert.equal(shouldEnableTouchControls('auto', coarse), true);
    assert.equal(shouldEnableTouchControls('auto', mouse), false);
    assert.equal(shouldEnableTouchControls('auto', hybrid), false);

    assert.equal(shouldEnableTouchControls('on', mouse), true);
    assert.equal(shouldEnableTouchControls('off', coarse), false);
});
