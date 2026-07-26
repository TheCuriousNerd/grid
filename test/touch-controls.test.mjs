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
        activeElement: null,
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

const canvas = { tagName: 'CANVAS' };

function setup() {
    const controller = withFakeWindow(() => new InputController());
    const document = fakeDocument();
    const touch = new TouchControls(controller, {
        documentRef: document,
        view: { innerWidth: WIDTH, innerHeight: HEIGHT },
        resolveCanvas: () => canvas
    });
    touch.enable();
    return { controller, document, touch };
}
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
    // The VECTOR has to be zero too, not just the booleans: core.scene treats
    // any nonzero axis as analog and scales speed by its length, so a
    // boolean-only deadzone still creeps.
    assert.deepEqual(controller.getMoveAxis(), { x: 0, y: 0 });
});

test('throttle is continuous across the deadzone edge', () => {
    const controller = withFakeWindow(() => new InputController());
    // Just inside the deadzone is a standstill, just outside is nearly one —
    // not a jump straight to 15% speed the instant the stick engages.
    controller.setMoveAxis(0, 0.149);
    assert.deepEqual(controller.getMoveAxis(), { x: 0, y: 0 });

    controller.setMoveAxis(0, 0.16);
    const justOutside = controller.getMoveAxis().y;
    assert.ok(justOutside > 0 && justOutside < 0.02, `expected a small throttle, got ${justOutside}`);

    // Full deflection still means full speed.
    controller.setMoveAxis(0, 1);
    assert.equal(controller.getMoveAxis().y, 1);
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

test('claiming a touch releases the focused window control', () => {
    // core.scene blurs on canvas mousedown so world keybindings resume, but a
    // claimed touch is preventDefault-ed and never synthesizes that mousedown.
    // On a phone the stranded focus also keeps the on-screen keyboard over the
    // joystick, so the touch path has to do it itself.
    const { document } = setup();
    let blurred = 0;
    document.activeElement = { blur: () => { blurred += 1; } };

    document.dispatch('touchstart', touchEvent(canvas, point(1, 200, 300)));
    assert.equal(blurred, 1);
});

test('a touch the world does not own leaves focus alone', () => {
    const { document } = setup();
    let blurred = 0;
    document.activeElement = { blur: () => { blurred += 1; } };

    document.dispatch('touchstart', touchEvent({ tagName: 'INPUT' }, point(1, 200, 300)));
    assert.equal(blurred, 0, 'typing into a window field must not blur it');
});

test('a canvas inside a window is not the world', () => {
    // The minimap, the component editor's curve control, and several file
    // previews are canvases in managed windows. Matching on tagName would
    // steer the player while the user drags a curve.
    const { controller, document } = setup();
    const minimapCanvas = { tagName: 'CANVAS' };

    const prevented = document.dispatch('touchstart', touchEvent(minimapCanvas, point(1, 200, 300)));
    document.dispatch('touchmove', touchEvent(minimapCanvas, point(1, 200, 240)));

    assert.equal(prevented, false);
    assert.deepEqual(controller.getMoveAxis(), { x: 0, y: 0 });
    assert.equal(controller.keys.forward, false);
});

test('nothing is claimed before the scene renderer exists', () => {
    // core.input loads first, so there is a window in which touches arrive
    // with no world to drive.
    const controller = withFakeWindow(() => new InputController());
    const document = fakeDocument();
    const touch = new TouchControls(controller, {
        documentRef: document,
        view: { innerWidth: WIDTH, innerHeight: HEIGHT },
        resolveCanvas: () => null
    });
    touch.enable();

    const prevented = document.dispatch('touchstart', touchEvent(canvas, point(1, 200, 300)));
    document.dispatch('touchmove', touchEvent(canvas, point(1, 200, 240)));

    assert.equal(prevented, false);
    assert.equal(controller.keys.forward, false);
});

test('touch and a paired keyboard do not cancel each other', () => {
    const { controller, document } = setup();

    // Hold W, then push and release the joystick. The physical key is still
    // down, so movement must survive the touch release.
    controller.onKeyDown({ code: 'KeyW' });
    assert.equal(controller.keys.forward, true);

    document.dispatch('touchstart', touchEvent(canvas, point(1, 200, 300)));
    document.dispatch('touchmove', touchEvent(canvas, point(1, 200, 240)));
    assert.equal(controller.keys.forward, true);

    document.dispatch('touchend', touchEvent(canvas, point(1, 200, 240)));
    assert.equal(controller.keys.forward, true, 'the held key must still drive movement');

    controller.onKeyUp({ code: 'KeyW' });
    assert.equal(controller.keys.forward, false);
});

test('a keyboard release does not cancel a held joystick', () => {
    const { controller, document } = setup();

    document.dispatch('touchstart', touchEvent(canvas, point(1, 200, 300)));
    document.dispatch('touchmove', touchEvent(canvas, point(1, 200, 240)));

    // A stray keyup for the same action — the stick is still pushed.
    controller.onKeyDown({ code: 'KeyW' });
    controller.onKeyUp({ code: 'KeyW' });
    assert.equal(controller.keys.forward, true);

    document.dispatch('touchend', touchEvent(canvas, point(1, 200, 240)));
    assert.equal(controller.keys.forward, false);
});

test('sprint from touch survives a keyboard shift release', () => {
    const { controller, document } = setup();
    document.dispatch('touchstart', touchEvent(canvas, point(1, 200, 300)));
    document.dispatch('touchmove', touchEvent(canvas, point(1, 200, 240)));
    assert.equal(controller.keys.sprint, true);

    controller.onKeyUp({ code: 'ShiftLeft' });
    assert.equal(controller.keys.sprint, true, 'touch still holds sprint');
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
    // Compared against the controller rather than a literal so the deadzone
    // remap lives in one place; the point here is that the module-level
    // reader exists and reports the controller's axis.
    stub.controller.setMoveAxis(0.5, -0.5);
    const reading = CoreInput.getMoveAxis.call(stub);
    assert.deepEqual(reading, stub.controller.getMoveAxis());
    assert.ok(reading.x > 0 && reading.y < 0, `expected a live reading, got ${JSON.stringify(reading)}`);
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
