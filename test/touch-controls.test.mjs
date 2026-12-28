// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';

import { composeMovementInput } from '../src/core/movementInput.js';
import CoreInput from '../src/modules/core/input/index.js';
import { InputController } from '../src/modules/core/input/InputController.js';
import {
    TouchControls,
    classifyTouchZone,
    computeStickAxis,
    computeTouchModeLift,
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
        attributes: {},
        listeners: new Map(),
        append(...nodes) { el.children.push(...nodes); },
        appendChild(node) { el.children.push(node); return node; },
        setAttribute(name, value) { el.attributes[name] = String(value); },
        getAttribute(name) { return el.attributes[name] ?? null; },
        addEventListener(type, handler) {
            if (!el.listeners.has(type)) el.listeners.set(type, new Set());
            el.listeners.get(type).add(handler);
        },
        removeEventListener(type, handler) { el.listeners.get(type)?.delete(handler); },
        click() { for (const handler of el.listeners.get('click') || []) handler({ type: 'click' }); },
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
            const payload = {
                type,
                preventDefault: () => { prevented = true; },
                ...event
            };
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

function setup({
    canvasRef = canvas,
    canvasMode = null,
    strokeTool = null,
    now,
    createMouseEvent,
    createWheelEvent,
    objectDrag = null,
    handleDrag = null,
    timers = null,
    view = {}
} = {}) {
    const controller = withFakeWindow(() => new InputController());
    const document = fakeDocument();
    const touch = new TouchControls(controller, {
        documentRef: document,
        view: { innerWidth: WIDTH, innerHeight: HEIGHT, ...view },
        resolveCanvas: () => canvasRef,
        ...(canvasMode ? { resolveCanvasMode: canvasMode } : {}),
        ...(strokeTool ? { resolveStrokeTool: strokeTool } : {}),
        ...(now ? { now } : {}),
        ...(createMouseEvent ? { createMouseEvent } : {}),
        ...(createWheelEvent ? { createWheelEvent } : {}),
        ...(handleDrag ? { resolveHandleDrag: handleDrag } : {}),
        ...(objectDrag ? { resolveObjectDrag: objectDrag } : {}),
        // Manual timers so a long press can be fired — or shown not to fire —
        // without waiting on a real clock.
        ...(timers ? {
            setTimeoutFn: (fn, ms) => {
                timers.push({ fn, ms, cleared: false, ran: false });
                return timers.length - 1;
            },
            clearTimeoutFn: (id) => {
                if (timers[id]) timers[id].cleared = true;
            }
        } : {})
    });
    touch.enable();
    return { controller, document, touch };
}

// Run every armed, uncleared long-press timer, the way the clock would.
function firePendingTimers(timers) {
    for (const timer of timers) {
        if (timer.cleared || timer.ran) continue;
        timer.ran = true;
        timer.fn();
    }
}

// A canvas that records the synthetic mouse events dispatched at it.
function recordingCanvas(dispatched) {
    return {
        tagName: 'CANVAS',
        dispatchEvent(event) {
            dispatched.push(event);
            return true;
        }
    };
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

test('low-throttle movement is visible through getKeys without diagonal wobble', () => {
    const controller = withFakeWindow(() => new InputController());

    // A raw 20% push remaps below the old 0.1 component threshold, but the
    // player is moving and the documented boolean surface must say so.
    controller.setMoveAxis(0, 0.2);
    assert.ok(controller.getMoveAxis().y > 0);
    assert.equal(controller.keys.forward, true);

    // At low throttle, keep the dominant direction and filter the smaller
    // perpendicular component as normal thumb wobble.
    controller.setMoveAxis(0.16, 0.2);
    assert.equal(controller.keys.forward, true);
    assert.equal(controller.keys.right, false);

    controller.setMoveAxis(-0.2, 0);
    assert.equal(controller.keys.left, true);
    assert.equal(controller.keys.forward, false);
});

test('the controller clamps external analog vectors to the unit disc', () => {
    const controller = withFakeWindow(() => new InputController());

    // TouchControls already supplies a clamped vector, but setMoveAxis is also
    // exposed through the controller. A diagonal outside the disc must keep
    // its direction without leaking a magnitude above one.
    controller.setMoveAxis(2, 2);
    const axis = controller.getMoveAxis();
    assert.ok(Math.abs(Math.hypot(axis.x, axis.y) - 1) < 1e-9);
    assert.ok(Math.abs(axis.x - axis.y) < 1e-9);
});

test('paired keyboard direction composes with the analog stick', () => {
    const movement = composeMovementInput({
        moveAxis: { x: -1, y: 0 },
        keyboardAxis: { x: 0, y: 1 },
        keys: {}
    });

    assert.ok(movement.x < 0, 'the stick still strafes left');
    assert.ok(movement.y > 0, 'the held W key still moves forward');
    assert.ok(Math.abs(Math.hypot(movement.x, movement.y) - 1) < 1e-9);
});

test('keyboard diagonals are capped to the same speed as straight movement', () => {
    const movement = composeMovementInput({
        keyboardAxis: { x: 1, y: 1 }
    });

    assert.ok(Math.abs(Math.hypot(movement.x, movement.y) - 1) < 1e-9);
    assert.ok(Math.abs(movement.x - movement.y) < 1e-9);
});

test('legacy analog providers do not have their mirrored booleans added twice', () => {
    const movement = composeMovementInput({
        moveAxis: { x: 0.25, y: 0.5 },
        keys: { right: true, forward: true }
    });

    assert.deepEqual(movement, { x: 0.25, y: 0.5, vertical: 0 });
});

test('a partial stick does not throttle full vertical flight input', () => {
    const movement = composeMovementInput({
        moveAxis: { x: 0.2, y: 0 },
        keyboardAxis: { x: 0, y: 0 },
        keys: { up: true },
        allowVertical: true
    });

    assert.ok(movement.x > 0);
    assert.ok(movement.vertical > 0.95,
        `expected near-full lift, got ${movement.vertical}`);
    assert.ok(Math.hypot(movement.x, movement.y, movement.vertical) <= 1 + 1e-9);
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

test('touch look owns steering between samples and releases on end, cancellation, mode change and disable', () => {
    for (const finish of ['touchend', 'touchcancel', 'interact', 'disable']) {
        const { controller, document, touch } = setup();
        const input = { controller, touch };
        const looking = () => CoreInput.isTouchLooking.call(input);
        const consume = () => CoreInput.getMouseDelta.call(input);
        assert.equal(looking(), false);
        document.dispatch('touchstart', touchEvent(canvas, point(2, 600, 300)));
        assert.equal(looking(), false, 'a tap in the look zone does not steer');
        document.dispatch('touchmove', touchEvent(canvas, point(2, 640, 310)));
        assert.equal(looking(), true);
        assert.equal(CoreInput.api.isTouchLooking.call(input), true, 'the module and public API agree');
        assert.deepEqual(consume(), { x: 40, y: 10 });
        assert.equal(looking(), true, 'a still finger retains steering after its delta is consumed');
        assert.deepEqual(consume(), { x: 0, y: 0 });
        if (finish === 'interact') touch.setInteractMode(true);
        else if (finish === 'disable') touch.disable();
        else document.dispatch(finish, touchEvent(canvas, point(2, 640, 310)));
        assert.equal(looking(), false, `${finish} releases steering`);
        touch.dispose();
    }
});

test('a swipe ending before the next frame keeps its final look sample steering', () => {
    const { controller, document, touch } = setup();
    const input = { controller, touch };
    document.dispatch('touchstart', touchEvent(canvas, point(2, 600, 300)));
    document.dispatch('touchmove', touchEvent(canvas, point(2, 650, 300)));
    document.dispatch('touchend', touchEvent(canvas, point(2, 650, 300)));
    assert.equal(CoreInput.isTouchLooking.call(input), true);
    assert.deepEqual(CoreInput.api.getMouseDelta.call(input), { x: 50, y: 0 });
    assert.equal(CoreInput.isTouchLooking.call(input), false);
    touch.dispose();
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

test('a short still touch replays the scene left-click contract', () => {
    const dispatched = [];
    const worldCanvas = {
        tagName: 'CANVAS',
        dispatchEvent(event) {
            dispatched.push(event);
            return true;
        }
    };
    let time = 1_000;
    const { document } = setup({
        canvasRef: worldCanvas,
        now: () => time,
        createMouseEvent: (type, init) => ({ type, ...init })
    });

    document.dispatch('touchstart', touchEvent(worldCanvas, point(1, 620, 280)));
    time += 120;
    document.dispatch('touchend', touchEvent(worldCanvas, point(1, 624, 284)));

    assert.deepEqual(dispatched.map((event) => event.type), [
        'mousedown',
        'mouseup',
        'click'
    ]);
    assert.deepEqual(
        dispatched.map(({ clientX, clientY, button, buttons }) =>
            ({ clientX, clientY, button, buttons })),
        [
            { clientX: 624, clientY: 284, button: 0, buttons: 1 },
            { clientX: 624, clientY: 284, button: 0, buttons: 0 },
            { clientX: 624, clientY: 284, button: 0, buttons: 0 }
        ]
    );
});

test('a nearby second tap replays click before the scene double-click', () => {
    const dispatched = [];
    const worldCanvas = {
        tagName: 'CANVAS',
        dispatchEvent(event) {
            dispatched.push(event);
            return true;
        }
    };
    let time = 1_000;
    const { document } = setup({
        canvasRef: worldCanvas,
        now: () => time,
        createMouseEvent: (type, init) => ({ type, ...init })
    });

    document.dispatch('touchstart', touchEvent(worldCanvas, point(1, 620, 280)));
    time += 80;
    document.dispatch('touchend', touchEvent(worldCanvas, point(1, 620, 280)));
    time += 180;
    document.dispatch('touchstart', touchEvent(worldCanvas, point(2, 625, 284)));
    time += 80;
    document.dispatch('touchend', touchEvent(worldCanvas, point(2, 625, 284)));

    assert.deepEqual(dispatched.map((event) => event.type), [
        'mousedown',
        'mouseup',
        'click',
        'mousedown',
        'mouseup',
        'click',
        'dblclick'
    ]);
    assert.deepEqual(
        dispatched.map((event) => event.detail),
        [1, 1, 1, 2, 2, 2, 2]
    );
});

test('a UI touch between world taps breaks the double-tap sequence', () => {
    const dispatched = [];
    const worldCanvas = {
        tagName: 'CANVAS',
        dispatchEvent(event) {
            dispatched.push(event);
            return true;
        }
    };
    let time = 1_000;
    const { document } = setup({
        canvasRef: worldCanvas,
        now: () => time,
        createMouseEvent: (type, init) => ({ type, ...init })
    });

    document.dispatch('touchstart', touchEvent(worldCanvas, point(1, 620, 280)));
    time += 60;
    document.dispatch('touchend', touchEvent(worldCanvas, point(1, 620, 280)));

    time += 100;
    const windowControl = { tagName: 'BUTTON' };
    document.dispatch('touchstart', touchEvent(windowControl, point(2, 620, 280)));
    document.dispatch('touchend', touchEvent(windowControl, point(2, 620, 280)));

    time += 100;
    document.dispatch('touchstart', touchEvent(worldCanvas, point(3, 620, 280)));
    time += 60;
    document.dispatch('touchend', touchEvent(worldCanvas, point(3, 620, 280)));

    assert.deepEqual(dispatched.map((event) => event.type), [
        'mousedown',
        'mouseup',
        'click',
        'mousedown',
        'mouseup',
        'click'
    ]);
    assert.deepEqual(dispatched.map((event) => event.detail), [1, 1, 1, 1, 1, 1]);
});

test('a second finger on UI cancels a pending world tap', () => {
    const dispatched = [];
    const worldCanvas = {
        tagName: 'CANVAS',
        dispatchEvent(event) {
            dispatched.push(event);
            return true;
        }
    };
    const { document } = setup({
        canvasRef: worldCanvas,
        createMouseEvent: (type, init) => ({ type, ...init })
    });
    const worldFinger = point(1, 620, 280);
    const uiFinger = point(2, 300, 200);

    document.dispatch('touchstart', {
        ...touchEvent(worldCanvas, worldFinger),
        touches: [worldFinger]
    });
    document.dispatch('touchstart', {
        ...touchEvent({ tagName: 'BUTTON' }, uiFinger),
        touches: [worldFinger, uiFinger]
    });
    document.dispatch('touchend', {
        ...touchEvent(worldCanvas, worldFinger),
        touches: [uiFinger]
    });

    assert.deepEqual(dispatched, []);
});

test('a world drag or canceled touch never clicks on release', () => {
    const dispatched = [];
    const worldCanvas = {
        tagName: 'CANVAS',
        dispatchEvent(event) {
            dispatched.push(event);
            return true;
        }
    };
    const { document } = setup({
        canvasRef: worldCanvas,
        createMouseEvent: (type, init) => ({ type, ...init })
    });

    document.dispatch('touchstart', touchEvent(worldCanvas, point(1, 620, 280)));
    document.dispatch('touchmove', touchEvent(worldCanvas, point(1, 650, 280)));
    document.dispatch('touchend', touchEvent(worldCanvas, point(1, 650, 280)));

    document.dispatch('touchstart', touchEvent(worldCanvas, point(2, 620, 280)));
    document.dispatch('touchcancel', touchEvent(worldCanvas, point(2, 620, 280)));

    assert.deepEqual(dispatched, []);
});

test('a long press or any second world finger suppresses the tap click', () => {
    const dispatched = [];
    const worldCanvas = {
        tagName: 'CANVAS',
        dispatchEvent(event) {
            dispatched.push(event);
            return true;
        }
    };
    let time = 1_000;
    const { document } = setup({
        canvasRef: worldCanvas,
        now: () => time,
        createMouseEvent: (type, init) => ({ type, ...init })
    });

    document.dispatch('touchstart', touchEvent(worldCanvas, point(1, 620, 280)));
    time += 600;
    document.dispatch('touchend', touchEvent(worldCanvas, point(1, 620, 280)));

    // Both fingers land in the look half. The second is intentionally ignored
    // as a controller, but its arrival must still disqualify the first tap.
    document.dispatch('touchstart', {
        ...touchEvent(worldCanvas, point(2, 620, 280)),
        touches: [point(2, 620, 280)]
    });
    document.dispatch('touchstart', {
        ...touchEvent(worldCanvas, point(3, 650, 280)),
        touches: [point(2, 620, 280), point(3, 650, 280)]
    });
    document.dispatch('touchend', touchEvent(worldCanvas, point(2, 620, 280)));

    assert.deepEqual(dispatched, []);
});

test('touch-action is disabled only on the world canvas', () => {
    const { touch } = setup();
    const css = touch.styleTag.textContent;

    assert.match(css, /\.grid-scene-canvas\s*\{\s*touch-action:\s*none;/);
    assert.doesNotMatch(css, /(^|\s)canvas\s*\{\s*touch-action:\s*none;/);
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

test('release observers see the composed post-keyboard movement state', () => {
    const controller = withFakeWindow(() => new InputController());
    controller.addBinding('ArrowUp', 'forward');
    const observed = [];
    controller.onRelease('forward', () => observed.push(controller.keys.forward));

    // The first of two keyboard releases is not the end of the action.
    controller.onKeyDown({ code: 'KeyW' });
    controller.onKeyDown({ code: 'ArrowUp' });
    controller.onKeyUp({ code: 'KeyW' });
    assert.deepEqual(observed, []);
    controller.onKeyUp({ code: 'ArrowUp' });
    assert.deepEqual(observed, [false]);

    // A touch-held direction stays visibly held while the keyboard release
    // callback runs.
    controller.setActionState('forward', true);
    controller.onKeyDown({ code: 'KeyW' });
    controller.onKeyUp({ code: 'KeyW' });
    assert.deepEqual(observed, [false, true]);
    controller.setActionState('forward', false);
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
    for (const name of ['getKeys', 'getMouseDelta', 'getMoveAxis', 'getKeyboardMoveAxis']) {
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

test('a long press replays the desktop right-click contract', () => {
    const dispatched = [];
    const timers = [];
    const worldCanvas = recordingCanvas(dispatched);
    const { document } = setup({
        canvasRef: worldCanvas,
        timers,
        createMouseEvent: (type, init) => ({ type, ...init })
    });

    document.dispatch('touchstart', touchEvent(worldCanvas, point(1, 620, 280)));
    assert.equal(timers.filter((t) => !t.cleared).length, 1, 'a still touch arms one timer');
    firePendingTimers(timers);

    // The scene opens world menus from an untraveled right press/release pair
    // on the canvas; contextmenu completes the native sequence.
    assert.deepEqual(
        dispatched.map(({ type, button, buttons, clientX, clientY }) =>
            ({ type, button, buttons, clientX, clientY })),
        [
            { type: 'mousedown', button: 2, buttons: 2, clientX: 620, clientY: 280 },
            { type: 'mouseup', button: 2, buttons: 0, clientX: 620, clientY: 280 },
            { type: 'contextmenu', button: 2, buttons: 0, clientX: 620, clientY: 280 }
        ]
    );

    // Releasing the finger afterwards must not add a left-click on top.
    document.dispatch('touchend', touchEvent(worldCanvas, point(1, 620, 280)));
    assert.equal(dispatched.length, 3);
});

test('movement or a second finger cancels the long press', () => {
    const dispatched = [];
    const timers = [];
    const worldCanvas = recordingCanvas(dispatched);
    const { controller, document } = setup({
        canvasRef: worldCanvas,
        timers,
        createMouseEvent: (type, init) => ({ type, ...init })
    });

    // A look drag that traveled is a drag, not a press.
    document.dispatch('touchstart', touchEvent(worldCanvas, point(1, 620, 280)));
    document.dispatch('touchmove', touchEvent(worldCanvas, point(1, 660, 280)));
    firePendingTimers(timers);
    assert.deepEqual(dispatched, [], 'a traveled touch must not open a menu');
    assert.deepEqual(controller.getMouseDelta(), { x: 40, y: 0 }, 'the look drag still worked');
    document.dispatch('touchend', touchEvent(worldCanvas, point(1, 660, 280)));

    // Two fingers are navigation intent, not a press on either of them.
    const first = point(2, 200, 300);
    const second = point(3, 620, 280);
    document.dispatch('touchstart', { ...touchEvent(worldCanvas, first), touches: [first] });
    document.dispatch('touchstart', {
        ...touchEvent(worldCanvas, second),
        touches: [first, second]
    });
    firePendingTimers(timers);
    assert.deepEqual(dispatched, []);
});

test('a long press on the joystick releases the stick before the menu opens', () => {
    const dispatched = [];
    const timers = [];
    const worldCanvas = recordingCanvas(dispatched);
    const { controller, document, touch } = setup({
        canvasRef: worldCanvas,
        timers,
        createMouseEvent: (type, init) => ({ type, ...init })
    });

    document.dispatch('touchstart', touchEvent(worldCanvas, point(1, 200, 300)));
    assert.equal(touch.stickBase.style.display, 'block');
    firePendingTimers(timers);

    assert.equal(dispatched[0]?.type, 'mousedown');
    assert.equal(dispatched[0]?.button, 2);
    assert.equal(touch.stickBase.style.display, 'none', 'the stick hold is over');
    assert.deepEqual(controller.getMoveAxis(), { x: 0, y: 0 });

    // The finger still resting on the glass must not resume driving.
    document.dispatch('touchmove', touchEvent(worldCanvas, point(1, 200, 236)));
    assert.deepEqual(controller.getMoveAxis(), { x: 0, y: 0 });
    assert.equal(controller.keys.forward, false);

    document.dispatch('touchend', touchEvent(worldCanvas, point(1, 200, 236)));
    assert.equal(dispatched.length, 3, 'no tap click after a consumed press');
});

test('a stale long-press timer fires into nothing after release', () => {
    const dispatched = [];
    const timers = [];
    const worldCanvas = recordingCanvas(dispatched);
    const { document } = setup({
        canvasRef: worldCanvas,
        timers,
        createMouseEvent: (type, init) => ({ type, ...init })
    });

    document.dispatch('touchstart', touchEvent(worldCanvas, point(1, 620, 280)));
    document.dispatch('touchend', touchEvent(worldCanvas, point(1, 620, 280)));
    assert.ok(timers.every((t) => t.cleared), 'release clears the armed timer');
    // Even a firing that somehow raced the clear must find no gesture.
    for (const timer of timers) timer.fn();
    assert.deepEqual(dispatched.filter((e) => e.button === 2), []);
});

test('on a flat canvas the look zone drags the canvas instead of steering', () => {
    const dispatched = [];
    const worldCanvas = recordingCanvas(dispatched);
    let flat = true;
    const { controller, document, touch } = setup({
        canvasRef: worldCanvas,
        canvasMode: () => flat,
        createMouseEvent: (type, init) => ({ type, ...init })
    });

    document.dispatch('touchstart', touchEvent(worldCanvas, point(1, 600, 300)));
    // Inside the tap slop nothing moves; the first sample past it only arms.
    document.dispatch('touchmove', touchEvent(worldCanvas, point(1, 605, 300)));
    assert.equal(controller.consumeCanvasGesture(), null);
    document.dispatch('touchmove', touchEvent(worldCanvas, point(1, 620, 300)));
    document.dispatch('touchmove', touchEvent(worldCanvas, point(1, 650, 340)));
    assert.deepEqual(
        controller.consumeCanvasGesture(),
        { panX: 30, panY: 40, scale: 1, centerX: null, centerY: null },
        'the canvas follows the finger pixel for pixel'
    );
    assert.equal(touch.isLooking(), false, 'nothing steers the avatar');
    assert.deepEqual(controller.getMouseDelta(), { x: 0, y: 0 });

    // Leaving the flat view mid-drag stops feeding the canvas.
    flat = false;
    document.dispatch('touchmove', touchEvent(worldCanvas, point(1, 700, 340)));
    assert.equal(controller.consumeCanvasGesture(), null);
    document.dispatch('touchend', touchEvent(worldCanvas, point(1, 700, 340)));
    assert.deepEqual(dispatched, [], 'a drag never clicks');

    // A still tap in the same zone is still an ordinary world click.
    flat = true;
    document.dispatch('touchstart', touchEvent(worldCanvas, point(2, 600, 300)));
    document.dispatch('touchend', touchEvent(worldCanvas, point(2, 600, 300)));
    assert.deepEqual(dispatched.map((event) => event.type), ['mousedown', 'mouseup', 'click']);
    assert.equal(controller.consumeCanvasGesture(), null);
});

test('two fingers on a flat canvas pinch-zoom around their midpoint', () => {
    const dispatched = [];
    const timers = [];
    const worldCanvas = recordingCanvas(dispatched);
    const { controller, document, touch } = setup({
        canvasRef: worldCanvas,
        canvasMode: () => true,
        timers,
        createMouseEvent: (type, init) => ({ type, ...init })
    });

    // The first finger lands on the joystick half and starts driving.
    document.dispatch('touchstart', touchEvent(worldCanvas, point(1, 300, 300)));
    document.dispatch('touchmove', touchEvent(worldCanvas, point(1, 300, 280)));
    assert.ok(controller.getMoveAxis().y > 0);
    // The second finger turns the pair into a pinch and lets the stick go.
    document.dispatch('touchstart', {
        target: worldCanvas,
        changedTouches: [point(2, 500, 280)],
        touches: [point(1, 300, 280), point(2, 500, 280)]
    });
    assert.deepEqual(controller.getMoveAxis(), { x: 0, y: 0 });

    // Spread from 200px to 400px apart while the midpoint moves 20px right.
    document.dispatch('touchmove', touchEvent(
        worldCanvas, point(1, 220, 280), point(2, 620, 280)
    ));
    const gesture = controller.consumeCanvasGesture();
    assert.equal(gesture.scale, 0.5, 'doubling the spread halves the view size');
    assert.deepEqual(
        [gesture.panX, gesture.panY, gesture.centerX, gesture.centerY],
        [20, 0, 420, 280]
    );

    // A third finger is ignored, and one finger moving alone still pinches.
    document.dispatch('touchstart', touchEvent(worldCanvas, point(3, 700, 100)));
    document.dispatch('touchmove', touchEvent(worldCanvas, point(3, 700, 200)));
    assert.equal(controller.consumeCanvasGesture(), null);
    document.dispatch('touchmove', touchEvent(worldCanvas, point(2, 420, 280)));
    assert.equal(controller.consumeCanvasGesture().scale, 2);

    // Lifting one finger leaves the other dragging the canvas, with no jump.
    document.dispatch('touchend', touchEvent(worldCanvas, point(2, 420, 280)));
    document.dispatch('touchmove', touchEvent(worldCanvas, point(1, 230, 300)));
    assert.deepEqual(
        controller.consumeCanvasGesture(),
        { panX: 10, panY: 20, scale: 1, centerX: null, centerY: null }
    );
    document.dispatch('touchend', touchEvent(worldCanvas, point(1, 230, 300)));
    firePendingTimers(timers);
    assert.deepEqual(dispatched, [], 'a pinch never clicks or opens a menu');
    assert.equal(touch.pinch, null);
    assert.equal(touch.gestures.size, 0);
});

test('an interact-mode drag draws when Draw is the primary action', () => {
    const dispatched = [];
    const calls = [];
    let drawing = true;
    const worldCanvas = recordingCanvas(dispatched);
    const tool = {
        begin: (x, y) => { calls.push(['begin', x, y]); return drawing; },
        move: (x, y) => calls.push(['move', x, y]),
        end: (x, y, options) => calls.push(['end', x, y, options.cancelled])
    };
    const { document, touch } = setup({
        canvasRef: worldCanvas,
        canvasMode: () => true,
        strokeTool: () => tool,
        createMouseEvent: (type, init) => ({ type, ...init })
    });
    touch.setInteractMode(true);

    document.dispatch('touchstart', touchEvent(worldCanvas, point(1, 400, 300)));
    document.dispatch('touchmove', touchEvent(worldCanvas, point(1, 440, 300)));
    // A second finger must not turn a stroke in progress into a pinch.
    document.dispatch('touchstart', touchEvent(worldCanvas, point(2, 600, 300)));
    assert.equal(touch.pinch, null);
    document.dispatch('touchmove', touchEvent(worldCanvas, point(1, 480, 320)));
    document.dispatch('touchend', touchEvent(worldCanvas, point(1, 480, 320)));
    document.dispatch('touchend', touchEvent(worldCanvas, point(2, 600, 300)));
    assert.deepEqual(calls, [
        // The stroke starts where the finger first touched.
        ['begin', 400, 300], ['move', 440, 300], ['move', 480, 320], ['end', 480, 320, false]
    ]);
    assert.deepEqual(dispatched, [], 'no synthetic mouse drag runs alongside the stroke');

    // Cancellation and a mode swap both abandon the stroke.
    calls.length = 0;
    document.dispatch('touchstart', touchEvent(worldCanvas, point(3, 400, 300)));
    document.dispatch('touchmove', touchEvent(worldCanvas, point(3, 440, 300)));
    document.dispatch('touchcancel', touchEvent(worldCanvas, point(3, 440, 300)));
    assert.deepEqual(calls.at(-1), ['end', 440, 300, true]);
    document.dispatch('touchstart', touchEvent(worldCanvas, point(4, 400, 300)));
    document.dispatch('touchmove', touchEvent(worldCanvas, point(4, 440, 300)));
    touch.setInteractMode(false);
    assert.deepEqual(calls.at(-1), ['end', 440, 300, true]);
    assert.deepEqual(dispatched, []);

    // When Draw declines, the drag is the usual synthetic mouse drag.
    drawing = false;
    touch.setInteractMode(true);
    document.dispatch('touchstart', touchEvent(worldCanvas, point(5, 400, 300)));
    document.dispatch('touchmove', touchEvent(worldCanvas, point(5, 440, 300)));
    document.dispatch('touchend', touchEvent(worldCanvas, point(5, 440, 300)));
    assert.deepEqual(
        dispatched.map((event) => event.type),
        ['mousedown', 'mousemove', 'mouseup', 'click']
    );
});

test('a pinch never takes over a finger that is carrying an object', () => {
    const dispatched = [];
    const worldCanvas = recordingCanvas(dispatched);
    const { controller, document, touch } = setup({
        canvasRef: worldCanvas,
        canvasMode: () => true,
        createMouseEvent: (type, init) => ({ type, ...init })
    });
    touch.setInteractMode(true);

    document.dispatch('touchstart', touchEvent(worldCanvas, point(1, 400, 300)));
    document.dispatch('touchmove', touchEvent(worldCanvas, point(1, 440, 300)));
    document.dispatch('touchstart', touchEvent(worldCanvas, point(2, 600, 300)));
    document.dispatch('touchmove', touchEvent(worldCanvas, point(2, 700, 300)));
    assert.equal(touch.pinch, null);
    assert.equal(controller.consumeCanvasGesture(), null);
    document.dispatch('touchend', touchEvent(worldCanvas, point(1, 440, 300)));
    assert.deepEqual(
        dispatched.map((event) => event.type),
        ['mousedown', 'mousemove', 'mouseup', 'click']
    );

    // Two fingers landing together in interact mode still pinch.
    document.dispatch('touchend', touchEvent(worldCanvas, point(2, 700, 300)));
    document.dispatch('touchstart', touchEvent(worldCanvas, point(3, 300, 300), point(4, 500, 300)));
    document.dispatch('touchmove', touchEvent(worldCanvas, point(3, 350, 300), point(4, 450, 300)));
    assert.equal(controller.consumeCanvasGesture().scale, 2);
});

test('interact mode turns a touch drag into the mouse drag contract', () => {
    const dispatched = [];
    const timers = [];
    const worldCanvas = recordingCanvas(dispatched);
    const { controller, document, touch } = setup({
        canvasRef: worldCanvas,
        timers,
        createMouseEvent: (type, init) => ({ type, ...init })
    });
    touch.setInteractMode(true);

    document.dispatch('touchstart', touchEvent(worldCanvas, point(1, 620, 280)));
    document.dispatch('touchmove', touchEvent(worldCanvas, point(1, 700, 300)));
    document.dispatch('touchmove', touchEvent(worldCanvas, point(1, 720, 310)));
    document.dispatch('touchend', touchEvent(worldCanvas, point(1, 720, 310)));

    assert.deepEqual(
        dispatched.map(({ type, button, buttons, clientX, clientY }) =>
            ({ type, button, buttons, clientX, clientY })),
        [
            // The grab lands where the finger first touched, so it picks up
            // what the finger covered before the slop was crossed.
            { type: 'mousedown', button: 0, buttons: 1, clientX: 620, clientY: 280 },
            { type: 'mousemove', button: 0, buttons: 1, clientX: 700, clientY: 300 },
            { type: 'mousemove', button: 0, buttons: 1, clientX: 720, clientY: 310 },
            { type: 'mouseup', button: 0, buttons: 0, clientX: 720, clientY: 310 },
            { type: 'click', button: 0, buttons: 0, clientX: 720, clientY: 310 }
        ]
    );
    assert.deepEqual(
        dispatched
            .filter((e) => e.type === 'mousemove')
            .map(({ movementX, movementY }) => ({ movementX, movementY })),
        [
            { movementX: 80, movementY: 20 },
            { movementX: 20, movementY: 10 }
        ],
        'movement deltas ride along for delta-based consumers'
    );

    // The same drag must not have driven the avatar.
    assert.deepEqual(controller.getMoveAxis(), { x: 0, y: 0 });
    assert.equal(controller.keys.forward, false);
    assert.deepEqual(controller.getMouseDelta(), { x: 0, y: 0 });
});

test('interact mode taps and double-taps keep the established click replay', () => {
    const dispatched = [];
    const worldCanvas = recordingCanvas(dispatched);
    let time = 1_000;
    const { document, touch } = setup({
        canvasRef: worldCanvas,
        now: () => time,
        createMouseEvent: (type, init) => ({ type, ...init })
    });
    touch.setInteractMode(true);

    document.dispatch('touchstart', touchEvent(worldCanvas, point(1, 620, 280)));
    time += 80;
    document.dispatch('touchend', touchEvent(worldCanvas, point(1, 620, 280)));
    time += 180;
    document.dispatch('touchstart', touchEvent(worldCanvas, point(2, 625, 284)));
    time += 80;
    document.dispatch('touchend', touchEvent(worldCanvas, point(2, 625, 284)));

    assert.deepEqual(dispatched.map((event) => event.type), [
        'mousedown', 'mouseup', 'click',
        'mousedown', 'mouseup', 'click', 'dblclick'
    ]);
});

test('a long press in interact mode opens the menu instead of a drag', () => {
    const dispatched = [];
    const timers = [];
    const worldCanvas = recordingCanvas(dispatched);
    const { document, touch } = setup({
        canvasRef: worldCanvas,
        timers,
        createMouseEvent: (type, init) => ({ type, ...init })
    });
    touch.setInteractMode(true);

    document.dispatch('touchstart', touchEvent(worldCanvas, point(1, 400, 300)));
    firePendingTimers(timers);
    assert.deepEqual(dispatched.map((e) => e.type), ['mousedown', 'mouseup', 'contextmenu']);

    // Later travel must not begin a left drag under the open menu.
    document.dispatch('touchmove', touchEvent(worldCanvas, point(1, 500, 340)));
    document.dispatch('touchend', touchEvent(worldCanvas, point(1, 500, 340)));
    assert.equal(dispatched.length, 3);
});

test('a second finger neither becomes a cursor nor drops an active drag', () => {
    const dispatched = [];
    const worldCanvas = recordingCanvas(dispatched);
    const { document, touch } = setup({
        canvasRef: worldCanvas,
        createMouseEvent: (type, init) => ({ type, ...init })
    });
    touch.setInteractMode(true);

    // Still-touch case first: a second finger cancels the pending tap.
    const stillA = point(1, 300, 300);
    const stillB = point(2, 500, 300);
    document.dispatch('touchstart', { ...touchEvent(worldCanvas, stillA), touches: [stillA] });
    document.dispatch('touchstart', {
        ...touchEvent(worldCanvas, stillB),
        touches: [stillA, stillB]
    });
    document.dispatch('touchend', touchEvent(worldCanvas, stillA));
    document.dispatch('touchend', touchEvent(worldCanvas, stillB));
    assert.deepEqual(dispatched, [], 'a two-finger tap clicks nothing');

    // Active-drag case: the extra finger must not end or steal the drag.
    const dragFinger = point(3, 300, 300);
    document.dispatch('touchstart', { ...touchEvent(worldCanvas, dragFinger), touches: [dragFinger] });
    document.dispatch('touchmove', touchEvent(worldCanvas, point(3, 360, 320)));
    assert.equal(dispatched.at(-1)?.type, 'mousemove');
    const intruder = point(4, 600, 400);
    document.dispatch('touchstart', {
        ...touchEvent(worldCanvas, intruder),
        touches: [dragFinger, intruder]
    });
    assert.notEqual(dispatched.at(-1)?.type, 'mouseup', 'the drag survives the second finger');
    document.dispatch('touchmove', touchEvent(worldCanvas, point(3, 380, 330)));
    assert.equal(dispatched.at(-1)?.type, 'mousemove', 'the first finger still drags');
    document.dispatch('touchend', touchEvent(worldCanvas, point(3, 380, 330)));
    assert.deepEqual(dispatched.slice(-2).map((e) => e.type), ['mouseup', 'click']);
});

test('leaving interact mode mid-drag closes the synthetic drag', () => {
    const dispatched = [];
    const worldCanvas = recordingCanvas(dispatched);
    const { document, touch } = setup({
        canvasRef: worldCanvas,
        createMouseEvent: (type, init) => ({ type, ...init })
    });
    touch.setInteractMode(true);

    document.dispatch('touchstart', touchEvent(worldCanvas, point(1, 300, 300)));
    document.dispatch('touchmove', touchEvent(worldCanvas, point(1, 380, 340)));
    assert.equal(dispatched.at(-1)?.type, 'mousemove');

    // Double-tap on empty space toggles the mode from inside a touch handler;
    // the swap must not leave the drag state machines holding the object.
    touch.setInteractMode(false);
    assert.deepEqual(dispatched.slice(-2).map((e) => e.type), ['mouseup', 'click']);
    assert.equal(touch.gestures.size, 0);
    assert.equal(touch.interactMode, false);
});

test('the mode button and module api swap and report interact mode', async () => {
    const { touch } = setup();
    assert.equal(touch.modeButton.textContent, 'MOVE');
    assert.equal(touch.modeButton.getAttribute('aria-checked'), 'false');
    assert.equal(touch.interactMode, false);

    // The on-screen button is the discoverable path into the mode.
    touch.modeButton.click();
    assert.equal(touch.interactMode, true);
    assert.equal(touch.modeButton.textContent, 'INTERACT');
    assert.equal(touch.modeButton.getAttribute('aria-checked'), 'true');
    touch.modeButton.click();
    assert.equal(touch.interactMode, false);

    // The module surface reports and restores it across a reload.
    const changes = [];
    const gridMock = {
        modules: {
            get: () => null,
            on: () => {},
            emit: (event, payload) => changes.push({ event, payload })
        }
    };
    const mod = { ...CoreInput, api: { ...CoreInput.api } };
    await withFakeWindow(() => mod.onLoad(gridMock, {
        previousState: { touchInteractMode: true }
    }));
    assert.equal(mod.touch.interactMode, true, 'a reload keeps the chosen mode');
    assert.equal(mod.api.getTouchControls().interactMode, true);
    assert.equal(mod.api.setTouchControls('off').active, false);
    assert.deepEqual(changes, [{
        event: 'touch-controls:changed',
        payload: { mode: 'off', active: false, interactMode: true }
    }], 'mobile UI receives the resolved active state immediately');
    const carried = withFakeWindow(() => mod.onUnload(gridMock, { reloading: true }));
    assert.equal(carried.touchInteractMode, true);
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


test('the mobile mode pill clears a portrait dock while preserving the home-gesture inset', () => {
    const dimensions = { width: 393, height: 852, buttonWidth: 116, buttonHeight: 44, baseBottom: 48 };
    const dock = { left: 151, right: 199, top: 750, bottom: 798 };
    const lift = computeTouchModeLift({ ...dimensions, obstacles: [dock] });
    const pillBottom = dimensions.height - dimensions.baseBottom - lift;
    assert.equal(pillBottom, dock.top - 10, 'the whole pill sits above the launcher with a gap');
    assert.equal(computeTouchModeLift({ ...dimensions, obstacles: [] }), 0, 'safe area alone does not create extra clearance');
    assert.equal(computeTouchModeLift({
        ...dimensions, width: 852, height: 393,
        obstacles: [{ left: 650, right: 698, top: 311, bottom: 359 }]
    }), 0, 'landscape leaves the center free when launchers occupy only the edge');
});

test('the mode pill clears stacked or expanded launchers independent of rectangle order', () => {
    const dimensions = { width: 393, height: 852, buttonWidth: 116, buttonHeight: 44, baseBottom: 48 };
    const obstacles = [
        { left: 151, right: 199, top: 750, bottom: 798 },
        { left: 151, right: 199, top: 692, bottom: 740 },
        { left: 151, right: 199, top: 634, bottom: 682 }
    ];
    for (const order of [obstacles, [...obstacles].reverse()]) {
        const lift = computeTouchModeLift({ ...dimensions, obstacles: order });
        assert.equal(dimensions.height - dimensions.baseBottom - lift, 624);
    }
    const lift = computeTouchModeLift({ ...dimensions, obstacles: [{ left: 140, right: 210, top: 0, bottom: 852 }] });
    assert.equal(dimensions.height - dimensions.baseBottom - lift - dimensions.buttonHeight, 10, 'an overfull layout still keeps the control on screen');
});

test('mode placement follows live launcher bounds, skips hidden members, and lowers after rotation', () => {
    const { touch, document } = setup();
    const layer = fakeElement();
    let widgets = [];
    layer.querySelectorAll = () => widgets;
    document.getElementById = () => layer;
    const widget = fakeElement();
    widget.getBoundingClientRect = () => ({ left: 151, right: 199, top: 750, bottom: 798, width: 48, height: 48 });
    widgets = [widget];
    touch.view.innerWidth = 393;
    touch.view.innerHeight = 852;
    touch.view.getComputedStyle = (el) => el === touch.modeButton
        ? { bottom: `${48 + touch._modeLift}px` }
        : { pointerEvents: el.hiddenMember ? 'none' : 'auto' };
    touch._updateModePlacement();
    assert.equal(touch._modeLift, 64);
    assert.match(touch.modeButton.style.bottom, /safe-area-inset-bottom/);
    touch.setInteractMode(true);
    assert.equal(touch.modeButton.textContent, 'INTERACT');
    widget.hiddenMember = true;
    touch._updateModePlacement();
    assert.equal(touch._modeLift, 0, 'collapsed group members do not reserve invisible space');
    widget.hiddenMember = false;
    touch._updateModePlacement();
    assert.equal(touch._modeLift, 64);
    touch.view.innerWidth = 852;
    touch.view.innerHeight = 393;
    widget.getBoundingClientRect = () => ({ left: 650, right: 698, top: 311, bottom: 359, width: 48, height: 48 });
    touch._updateModePlacement();
    assert.equal(touch._modeLift, 0, 'rotation removes old portrait clearance');
    touch.dispose();
    assert.equal(layer.listeners.get('transitionend')?.size, 0);
});

test('mode placement observers and pending frames are released across enable/disable', () => {
    const observers = [];
    const windowEvents = new Map();
    const viewportEvents = new Map();
    const frames = new Map();
    let nextFrame = 0;
    class Observer {
        constructor(callback) { this.callback = callback; observers.push(this); }
        observe(target, options) { this.target = target; this.options = options; this.disconnected = false; }
        disconnect() { this.target = null; this.disconnected = true; }
    }
    const view = {
        MutationObserver: Observer,
        addEventListener: (name, fn) => windowEvents.set(name, fn),
        removeEventListener: (name) => windowEvents.delete(name),
        visualViewport: {
            addEventListener: (name, fn) => viewportEvents.set(name, fn),
            removeEventListener: (name) => viewportEvents.delete(name)
        },
        requestAnimationFrame: (fn) => { frames.set(++nextFrame, fn); return nextFrame; },
        cancelAnimationFrame: (id) => frames.delete(id)
    };
    const { touch, document } = setup({ view });
    const layer = fakeElement();
    layer.querySelectorAll = () => [];
    document.getElementById = () => layer;
    const flush = () => {
        for (const [id, fn] of [...frames]) { frames.delete(id); fn(); }
    };
    flush();
    assert.equal(observers[0].target, document.body);
    assert.deepEqual(observers[0].options, { childList: true }, 'world/window mutations are not watched');
    assert.equal(observers[1].target, layer);
    windowEvents.get('resize')();
    viewportEvents.get('resize')();
    assert.equal(frames.size, 1, 'simultaneous geometry changes share a layout frame');
    touch.disable();
    assert.equal(frames.size, 0);
    assert.equal(windowEvents.size, 0);
    assert.equal(viewportEvents.size, 0);
    assert.ok(observers.every(observer => observer.disconnected));
    assert.equal(layer.listeners.get('transitionend')?.size, 0);
    touch.enable();
    flush();
    assert.equal(observers.length, 4, 'a fresh instance of each observer is attached on reenable');
    assert.equal(observers[3].target, layer);
    touch.dispose();
    assert.ok(observers.every(observer => observer.disconnected));
});


test('spatial INTERACT pinch emits proportional cancelable wheel events through the world canvas', () => {
    const events = [];
    const timers = [];
    class Wheel {
        constructor(type, init) { Object.assign(this, { type }, init); }
    }
    const worldCanvas = recordingCanvas(events);
    const { touch, document, controller } = setup({
        canvasRef: worldCanvas, timers, view: { WheelEvent: Wheel },
        createMouseEvent: (type, init) => ({ type, ...init })
    });
    touch.setInteractMode(true);
    assert.equal(touch.supportsWheelPinch, true);
    document.dispatch('touchstart', touchEvent(worldCanvas, point(1, 300, 300), point(2, 500, 300)));
    document.dispatch('touchmove', touchEvent(worldCanvas, point(1, 200, 320), point(2, 600, 320)));
    const spread = events[0];
    assert.ok(spread instanceof Wheel, 'the default factory resolves the current view WheelEvent');
    assert.equal(spread.type, 'wheel');
    assert.ok(Math.abs(spread.deltaY + 1000 * Math.log(2)) < 1e-9);
    assert.equal(spread.deltaMode, 0);
    assert.equal(spread.bubbles, true);
    assert.equal(spread.cancelable, true);
    assert.equal(spread.ctrlKey, false, 'this is the ordinary wheel route, not browser page pinch zoom');
    assert.deepEqual([spread.clientX, spread.clientY], [400, 320]);
    document.dispatch('touchmove', touchEvent(worldCanvas, point(1, 300, 320), point(2, 500, 320)));
    assert.ok(Math.abs(events[1].deltaY - 1000 * Math.log(2)) < 1e-9);
    document.dispatch('touchmove', touchEvent(worldCanvas, point(1, 310, 340), point(2, 510, 340)));
    assert.equal(events.length, 2, 'translation without spacing change produces no wheel');
    assert.equal(controller.consumeCanvasGesture(), null);
    document.dispatch('touchend', touchEvent(worldCanvas, point(1, 310, 340), point(2, 510, 340)));
    firePendingTimers(timers);
    assert.ok(events.every(event => event.type === 'wheel'), 'a fresh pair cannot grab, tap or open a menu');
    touch.dispose();
});

test('MOVE two-finger joystick and look never become a spatial wheel pinch', () => {
    const events = [];
    const worldCanvas = recordingCanvas(events);
    const { touch, document, controller } = setup({
        canvasRef: worldCanvas, createWheelEvent: (type, init) => ({ type, ...init })
    });
    document.dispatch('touchstart', touchEvent(worldCanvas, point(1, 200, 300), point(2, 600, 300)));
    document.dispatch('touchmove', touchEvent(worldCanvas, point(1, 200, 240), point(2, 660, 300)));
    assert.ok(controller.getMoveAxis().y > 0);
    assert.equal(controller.getMouseDelta().x, 60);
    assert.equal(touch.wheelPinch, null);
    assert.deepEqual(events, []);
    touch.dispose();
});

test('a held cursor keeps its original mouse press while the second finger adjusts wheel depth', () => {
    const events = [];
    const worldCanvas = recordingCanvas(events);
    const { touch, document } = setup({
        canvasRef: worldCanvas, createMouseEvent: (type, init) => ({ type, ...init }),
        createWheelEvent: (type, init) => ({ type, ...init })
    });
    touch.setInteractMode(true);
    document.dispatch('touchstart', touchEvent(worldCanvas, point(10, 300, 300)));
    document.dispatch('touchmove', touchEvent(worldCanvas, point(10, 360, 320)));
    document.dispatch('touchstart', touchEvent(worldCanvas, point(20, 560, 320)));
    assert.equal(events.filter(event => event.type === 'mousedown').length, 1);
    assert.equal(events.filter(event => event.type === 'mouseup').length, 0);
    assert.equal(touch.wheelPinch.primaryId, 10);
    document.dispatch('touchmove', touchEvent(worldCanvas, point(20, 660, 320)));
    assert.ok(events.at(-1).deltaY < 0);
    document.dispatch('touchend', touchEvent(worldCanvas, point(20, 660, 320)));
    assert.equal(touch.wheelPinch, null);
    assert.equal(events.filter(event => event.type === 'mouseup').length, 0);
    document.dispatch('touchmove', touchEvent(worldCanvas, point(10, 380, 330)));
    assert.equal(events.at(-1).type, 'mousemove');
    assert.deepEqual([events.at(-1).movementX, events.at(-1).movementY], [20, 10]);
    document.dispatch('touchend', touchEvent(worldCanvas, point(10, 380, 330)));
    assert.equal(events.filter(event => event.type === 'mousedown').length, 1);
    assert.equal(events.filter(event => event.type === 'mouseup').length, 1);
    assert.deepEqual(events.slice(-2).map(event => event.type), ['mouseup', 'click']);
    touch.dispose();
});

test('the primary release drops once and leaves the secondary finger inert until it lifts', () => {
    const events = [];
    const timers = [];
    const worldCanvas = recordingCanvas(events);
    const { touch, document } = setup({
        canvasRef: worldCanvas, timers, createMouseEvent: (type, init) => ({ type, ...init }),
        createWheelEvent: (type, init) => ({ type, ...init })
    });
    touch.setInteractMode(true);
    document.dispatch('touchstart', touchEvent(worldCanvas, point(1, 300, 300)));
    document.dispatch('touchmove', touchEvent(worldCanvas, point(1, 350, 300)));
    document.dispatch('touchstart', touchEvent(worldCanvas, point(2, 550, 300)));
    document.dispatch('touchend', touchEvent(worldCanvas, point(1, 350, 300)));
    assert.equal(events.filter(event => event.type === 'mouseup').length, 1);
    assert.equal(touch.gestures.get(2).kind, 'inert');
    const before = events.length;
    document.dispatch('touchmove', touchEvent(worldCanvas, point(2, 650, 350)));
    document.dispatch('touchstart', touchEvent(worldCanvas, point(3, 300, 350)));
    document.dispatch('touchmove', touchEvent(worldCanvas, point(3, 350, 380)));
    document.dispatch('touchend', touchEvent(worldCanvas, point(2, 650, 350), point(3, 350, 380)));
    firePendingTimers(timers);
    touch.dispose();
    assert.equal(events.length, before, 'no inherited drag, phantom tap, wheel, or context menu');
});

test('pair cancellation, mode change and disable release an existing drag exactly once', () => {
    for (const ending of ['primary-cancel', 'secondary-cancel', 'disable', 'mode']) {
        const events = [];
        const worldCanvas = recordingCanvas(events);
        const { touch, document } = setup({
            canvasRef: worldCanvas, createMouseEvent: (type, init) => ({ type, ...init }),
            createWheelEvent: (type, init) => ({ type, ...init })
        });
        touch.setInteractMode(true);
        document.dispatch('touchstart', touchEvent(worldCanvas, point(1, 300, 300)));
        document.dispatch('touchmove', touchEvent(worldCanvas, point(1, 350, 300)));
        document.dispatch('touchstart', touchEvent(worldCanvas, point(2, 550, 300)));
        if (ending === 'primary-cancel') document.dispatch('touchcancel', touchEvent(worldCanvas, point(1, 350, 300)));
        if (ending === 'secondary-cancel') document.dispatch('touchcancel', touchEvent(worldCanvas, point(2, 550, 300)));
        if (ending === 'disable') touch.disable();
        if (ending === 'mode') touch.setInteractMode(false);
        assert.equal(events.filter(event => event.type === 'mouseup').length, 1, ending);
        assert.equal(touch.wheelPinch, null, ending);
        document.dispatch('touchmove', touchEvent(worldCanvas, point(1, 400, 300), point(2, 650, 300)));
        document.dispatch('touchend', touchEvent(worldCanvas, point(1, 400, 300), point(2, 650, 300)));
        touch.dispose();
        assert.equal(events.filter(event => event.type === 'mouseup').length, 1, ending);
        assert.equal(events.filter(event => event.type === 'click').length, 1, ending);
    }
});

test('wheel pinch pair IDs stay stable and a third finger cannot change spacing or replace a lifted finger', () => {
    const events = [];
    const worldCanvas = recordingCanvas(events);
    const { touch, document } = setup({
        canvasRef: worldCanvas, createWheelEvent: (type, init) => ({ type, ...init })
    });
    touch.setInteractMode(true);
    document.dispatch('touchstart', touchEvent(worldCanvas, point(7, 300, 300), point(4, 500, 300)));
    document.dispatch('touchstart', touchEvent(worldCanvas, point(99, 700, 300)));
    document.dispatch('touchmove', touchEvent(worldCanvas, point(99, 780, 350)));
    assert.deepEqual(touch.wheelPinch.ids, [7, 4]);
    assert.equal(touch.gestures.size, 2);
    assert.deepEqual(events, []);
    document.dispatch('touchmove', touchEvent(worldCanvas, point(4, 600, 300)));
    assert.equal(events.length, 1);
    document.dispatch('touchend', touchEvent(worldCanvas, point(4, 600, 300)));
    document.dispatch('touchmove', touchEvent(worldCanvas, point(99, 720, 300), point(7, 200, 300)));
    assert.equal(events.length, 1);
    touch.dispose();
});

test('an extra UI finger stays unclaimed and cannot hijack an active cursor into pinch', () => {
    const events = [];
    const worldCanvas = recordingCanvas(events);
    const { touch, document } = setup({
        canvasRef: worldCanvas, createMouseEvent: (type, init) => ({ type, ...init }),
        createWheelEvent: (type, init) => ({ type, ...init })
    });
    touch.setInteractMode(true);
    document.dispatch('touchstart', touchEvent(worldCanvas, point(1, 300, 300)));
    document.dispatch('touchmove', touchEvent(worldCanvas, point(1, 350, 300)));
    const ui = { tagName: 'INPUT' };
    assert.equal(document.dispatch('touchstart', touchEvent(ui, point(2, 500, 300))), false);
    assert.equal(document.dispatch('touchmove', touchEvent(ui, point(2, 600, 300))), false);
    assert.equal(touch.wheelPinch, null);
    document.dispatch('touchmove', touchEvent(worldCanvas, point(1, 400, 300)));
    assert.equal(events.at(-1).type, 'mousemove');
    touch.dispose();
    assert.ok(events.every(event => event.type !== 'wheel'));
});

test('an active Draw stroke cannot be promoted to spatial wheel pinch', () => {
    const events = [];
    const calls = [];
    const worldCanvas = recordingCanvas(events);
    const { touch, document } = setup({
        canvasRef: worldCanvas, strokeTool: () => ({
            begin: () => true, move: (x, y) => calls.push(['move', x, y]),
            end: () => calls.push(['end'])
        }), createMouseEvent: (type, init) => ({ type, ...init }),
        createWheelEvent: (type, init) => ({ type, ...init })
    });
    touch.setInteractMode(true);
    document.dispatch('touchstart', touchEvent(worldCanvas, point(1, 300, 300)));
    document.dispatch('touchmove', touchEvent(worldCanvas, point(1, 350, 300)));
    document.dispatch('touchstart', touchEvent(worldCanvas, point(2, 500, 300)));
    document.dispatch('touchmove', touchEvent(worldCanvas, point(2, 650, 300), point(1, 380, 300)));
    assert.equal(touch.wheelPinch, null);
    document.dispatch('touchend', touchEvent(worldCanvas, point(1, 380, 300)));
    assert.deepEqual(calls, [['move', 350, 300], ['move', 380, 300], ['end']]);
    assert.deepEqual(events, []);
    touch.dispose();
});

test('Flatland keeps anchored pinch but a live held object routes its pinch to wheel depth', () => {
    const events = [];
    let dragging = false;
    const worldCanvas = recordingCanvas(events);
    const { touch, document, controller } = setup({
        canvasRef: worldCanvas, canvasMode: () => true, objectDrag: () => dragging,
        createMouseEvent: (type, init) => ({ type, ...init }),
        createWheelEvent: (type, init) => ({ type, ...init })
    });
    touch.setInteractMode(true);
    document.dispatch('touchstart', touchEvent(worldCanvas, point(1, 300, 300), point(2, 500, 300)));
    document.dispatch('touchmove', touchEvent(worldCanvas, point(1, 250, 300), point(2, 550, 300)));
    assert.ok(controller.consumeCanvasGesture().scale < 1);
    assert.deepEqual(events, []);
    document.dispatch('touchend', touchEvent(worldCanvas, point(1, 250, 300), point(2, 550, 300)));
    document.dispatch('touchstart', touchEvent(worldCanvas, point(3, 300, 300)));
    document.dispatch('touchmove', touchEvent(worldCanvas, point(3, 350, 300)));
    dragging = true;
    document.dispatch('touchstart', touchEvent(worldCanvas, point(4, 550, 300)));
    document.dispatch('touchmove', touchEvent(worldCanvas, point(4, 650, 300)));
    assert.equal(events.at(-1).type, 'wheel');
    assert.ok(events.at(-1).deltaY < 0);
    assert.equal(controller.consumeCanvasGesture(), null, 'object depth must not pan or zoom the Flatland view');
    touch.dispose();
});

test('Flatland cannot promote an inert carry-pinch survivor into a new canvas pinch', () => {
    for (const end of ['touchend', 'touchcancel']) {
        const events = [];
        let dragging = false;
        const worldCanvas = recordingCanvas(events);
        const { touch, document, controller } = setup({
            canvasRef: worldCanvas, canvasMode: () => true, objectDrag: () => dragging,
            createMouseEvent: (type, init) => ({ type, ...init }),
            createWheelEvent: (type, init) => ({ type, ...init })
        });
        touch.setInteractMode(true);
        document.dispatch('touchstart', touchEvent(worldCanvas, point(1, 300, 300)));
        document.dispatch('touchmove', touchEvent(worldCanvas, point(1, 350, 300)));
        dragging = true;
        document.dispatch('touchstart', touchEvent(worldCanvas, point(2, 550, 300)));
        document.dispatch(end, touchEvent(worldCanvas, point(1, 350, 300)));
        dragging = false;
        assert.equal(touch.gestures.get(2).kind, 'inert');
        const before = events.length;

        document.dispatch('touchstart', touchEvent(worldCanvas, point(3, 300, 300)));
        document.dispatch('touchmove', touchEvent(worldCanvas, point(2, 650, 350), point(3, 250, 350)));
        assert.equal(touch.pinch, null, end);
        assert.equal(touch.wheelPinch, null, end);
        assert.equal(touch.gestures.get(2).kind, 'inert', end);
        assert.equal(controller.consumeCanvasGesture(), null, end);
        document.dispatch('touchend', touchEvent(worldCanvas, point(2, 650, 350), point(3, 250, 350)));
        assert.equal(events.length, before, 'consumed fingers cannot resume dragging or click');

        // Once all fingers lift, an ordinary fresh pair still pinches and
        // leaves its remaining finger panning the canvas as before.
        document.dispatch('touchstart', touchEvent(worldCanvas, point(4, 300, 300), point(5, 500, 300)));
        document.dispatch('touchmove', touchEvent(worldCanvas, point(4, 250, 300), point(5, 550, 300)));
        assert.ok(controller.consumeCanvasGesture().scale < 1, end);
        document.dispatch('touchend', touchEvent(worldCanvas, point(5, 550, 300)));
        assert.equal(touch.gestures.get(4).kind, 'pan', end);
        document.dispatch('touchmove', touchEvent(worldCanvas, point(4, 260, 320)));
        const pan = controller.consumeCanvasGesture();
        assert.deepEqual([pan.panX, pan.panY], [10, 20], end);
        touch.dispose();
    }
});

test('tiny, zero and invalid wheel-pinch samples cannot emit invalid values or explosive ratio changes', () => {
    const events = [];
    const worldCanvas = recordingCanvas(events);
    const { touch, document } = setup({
        canvasRef: worldCanvas, createWheelEvent: (type, init) => ({ type, ...init })
    });
    touch.setInteractMode(true);
    document.dispatch('touchstart', touchEvent(worldCanvas, point(1, 100, 300), point(2, 100, 300)));
    document.dispatch('touchmove', touchEvent(worldCanvas, point(2, 105, 300)));
    document.dispatch('touchmove', touchEvent(worldCanvas, point(2, 200, 300)));
    assert.deepEqual(events, [], 'tiny spacing must establish a usable baseline first');
    document.dispatch('touchmove', touchEvent(worldCanvas, point(2, 300, 300)));
    assert.equal(events.length, 1);
    document.dispatch('touchmove', touchEvent(worldCanvas, point(2, NaN, Infinity)));
    document.dispatch('touchmove', touchEvent(worldCanvas, point(2, 400, 300)));
    assert.equal(events.length, 1, 'an invalid sample cannot cause a jump when valid data resumes');
    document.dispatch('touchmove', touchEvent(worldCanvas, point(2, 101, 300)));
    document.dispatch('touchmove', touchEvent(worldCanvas, point(2, 200, 300)));
    assert.equal(events.length, 1);
    document.dispatch('touchmove', touchEvent(worldCanvas, point(2, 150, 300)));
    assert.equal(events.length, 2);
    assert.ok(events.every(event => [event.deltaY, event.clientX, event.clientY].every(Number.isFinite)));
    touch.dispose();
});


test('an inert pinch survivor never acquires altitude actions after primary release or pair cancellation', () => {
    for (const end of ['touchend', 'touchcancel']) {
        const events = [];
        const worldCanvas = recordingCanvas(events);
        const { touch, document, controller } = setup({
            canvasRef: worldCanvas, createMouseEvent: (type, init) => ({ type, ...init }),
            createWheelEvent: (type, init) => ({ type, ...init })
        });
        touch.setInteractMode(true);
        document.dispatch('touchstart', touchEvent(worldCanvas, point(1, 300, 300)));
        document.dispatch('touchmove', touchEvent(worldCanvas, point(1, 350, 300)));
        document.dispatch('touchstart', touchEvent(worldCanvas, point(2, 550, 300)));
        document.dispatch(end, touchEvent(worldCanvas, point(1, 350, 300)));
        assert.equal(touch.gestures.get(2).kind, 'inert');
        for (const y of [0, 600, 10, 590]) {
            document.dispatch('touchmove', touchEvent(worldCanvas, point(2, 550, y)));
            assert.equal(controller.keys.up, false, `${end}: survivor cannot ascend at ${y}`);
            assert.equal(controller.keys.down, false, `${end}: survivor cannot descend at ${y}`);
            assert.deepEqual(controller.getMoveAxis(), { x: 0, y: 0 });
            assert.deepEqual(controller.getMouseDelta(), { x: 0, y: 0 });
            assert.equal(controller.consumeCanvasGesture(), null);
        }
        assert.equal(events.filter(event => event.type === 'mouseup').length, 1);
        document.dispatch('touchend', touchEvent(worldCanvas, point(2, 550, 590)));
        touch.dispose();
    }
});

test('a finger on a transform handle edits the object without steering or opening a menu', () => {
    for (const interact of [false, true]) {
        const timers = [];
        const dispatched = [];
        const world = recordingCanvas(dispatched);
        let handle = true;
        const { controller, document, touch } = setup({
            canvasRef: world, timers, handleDrag: () => handle,
            createMouseEvent: (type) => ({ type })
        });
        touch.setInteractMode(interact);
        for (const x of [4, 200, 600]) {
            assert.equal(document.dispatch('touchstart', touchEvent(world, point(1, x, 300))), true);
            document.dispatch('touchmove', touchEvent(world, point(1, x + 60, 200)));
            firePendingTimers(timers);
            document.dispatch('touchend', touchEvent(world, point(1, x + 60, 200)));
        }
        assert.deepEqual(controller.getMoveAxis(), { x: 0, y: 0 });
        assert.equal(touch.isLooking(), false);
        assert.deepEqual(dispatched, []);

        // The next finger, off the handles, drives the world again.
        handle = false;
        document.dispatch('touchstart', touchEvent(world, point(2, 200, 300)));
        document.dispatch('touchmove', touchEvent(world, point(2, 200, 236)));
        if (interact) assert.ok(dispatched.some(({ type }) => type === 'mousedown'));
        else assert.deepEqual(controller.getMoveAxis(), { x: 0, y: 1 });
    }
});
