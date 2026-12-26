// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';

import { InputController } from '../src/modules/core/input/InputController.js';
import {
    AXIS_TARGETS,
    InputDeviceManager,
    defaultDeviceMapping,
    describeGamepad,
    normalizeDeviceMapping,
    readSavedDeviceMappings,
    serializeDeviceMappings
} from '../src/modules/core/input/InputDeviceManager.js';

class FakeView {
    constructor() {
        this.listeners = new Map();
        this.gamepads = [];
        this.navigator = {
            getGamepads: () => this.gamepads
        };
    }

    addEventListener(type, listener) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type).add(listener);
    }

    removeEventListener(type, listener) {
        this.listeners.get(type)?.delete(listener);
    }

    dispatch(type, event = {}) {
        for (const listener of [...(this.listeners.get(type) || [])]) listener(event);
    }

    listenerCount() {
        return [...this.listeners.values()].reduce((sum, listeners) => sum + listeners.size, 0);
    }
}

function target(tagName = 'BODY') {
    return {
        tagName,
        isContentEditable: false,
        getAttribute: () => null,
        hasAttribute: () => false,
        closest: () => null
    };
}

function gamepad({
    id = 'Test Standard Controller',
    index = 0,
    mapping = 'standard',
    axes = [0, 0, 0, 0],
    pressed = [],
    buttonValues = {},
    buttonCount = 17,
    timestamp = 1
} = {}) {
    const pressedSet = new Set(pressed);
    return {
        id,
        index,
        mapping,
        connected: true,
        timestamp,
        axes: [...axes],
        buttons: Array.from({ length: buttonCount }, (_, buttonIndex) => {
            const value = buttonIndex in buttonValues
                ? buttonValues[buttonIndex]
                : (pressedSet.has(buttonIndex) ? 1 : 0);
            return {
                value,
                pressed: pressedSet.has(buttonIndex) || value > 0.5,
                touched: pressedSet.has(buttonIndex) || value > 0
            };
        })
    };
}

function setup(t, pads = [], managerOptions = {}) {
    const previousWindow = globalThis.window;
    const previousDocument = globalThis.document;
    const view = new FakeView();
    view.gamepads = pads;
    globalThis.window = view;
    globalThis.document = { activeElement: target() };
    const controller = new InputController();
    const busEvents = [];
    const saved = [];
    const manager = new InputDeviceManager(controller, {
        ...managerOptions,
        view,
        emit: (event, payload) => busEvents.push({ event, payload }),
        onMappingsChanged: (value) => saved.push(value)
    });
    t.after(() => {
        manager.dispose();
        controller.dispose();
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    });
    return { view, controller, manager, busEvents, saved };
}

test('standard gamepads map movement, look, buttons, and edge-triggered actions', (t) => {
    const pad = gamepad({
        axes: [0.5, -1, 0.5, -0.5],
        pressed: [0, 9]
    });
    const { controller, manager, busEvents } = setup(t, [pad]);
    const menuPresses = [];
    const menuReleases = [];
    controller.on('toggleMainMenu', (event) => menuPresses.push(event));
    controller.onRelease('toggleMainMenu', (event) => menuReleases.push(event));

    manager.update(0.02);

    assert.equal(manager.getSupport().gamepad, true);
    assert.equal(manager.getDevices().length, 1);
    assert.equal(manager.getDevices()[0].id, 'gamepad:0');
    assert.equal(manager.getDevices()[0].buttons[9].label, 'Menu / Start');
    assert.equal(controller.keys.up, true, 'the bottom face button maps to up/jump');
    assert.equal(menuPresses.length, 1, 'a held menu button fires only on its leading edge');
    assert.equal(menuPresses[0].deviceId, 'gamepad:0');
    const move = controller.getMoveAxis();
    assert.ok(move.x > 0 && move.y > move.x, 'the left stick is a continuous 2D movement vector');
    const look = controller.getMouseDelta();
    assert.ok(look.x > 0 && look.y < 0, 'the right stick joins the existing look-delta path');
    assert.deepEqual(controller.getDeviceLookDelta(), look, 'and is reported as the controller share of it');
    controller.getMouseDelta();
    assert.deepEqual(controller.getDeviceLookDelta(), { x: 0, y: 0 }, 'one read never leaks into the next');

    pad.timestamp++;
    manager.update(0.02);
    assert.equal(menuPresses.length, 1, 'polling a held button does not toggle repeatedly');
    assert.equal(manager.getDeviceState('gamepad:0').timestamp, 2,
        'an unchanged sample still refreshes timestamp metadata');

    pad.axes = [0, 0, 0, 0];
    pad.buttons = gamepad().buttons;
    pad.timestamp++;
    manager.update(0.02);
    assert.equal(controller.keys.up, false);
    assert.deepEqual(controller.getMoveAxis(), { x: 0, y: 0 });
    assert.equal(menuReleases.length, 1);
    assert.ok(busEvents.some(({ event }) => event === 'input-device:connected'));
});

test('multiple controllers keep independent claims through disconnects', (t) => {
    const first = gamepad({ index: 0, pressed: [12] });
    const second = gamepad({ index: 1, pressed: [12] });
    const { view, controller, manager } = setup(t, [first, second]);
    const releases = [];
    controller.onRelease('forward', () => releases.push('forward'));

    manager.update(0.016);
    assert.equal(manager.getDevices().length, 2);
    assert.equal(controller.keys.forward, true);
    assert.deepEqual(controller.getMoveAxis(), { x: 0, y: 1 },
        'the default D-pad binding participates in the movement axis');

    view.gamepads = [null, second];
    manager.update(0.016);
    assert.equal(manager.getDevices().length, 1);
    assert.equal(controller.keys.forward, true,
        'unplugging controller one cannot release controller two');
    assert.deepEqual(controller.getMoveAxis(), { x: 0, y: 1 });
    assert.deepEqual(releases, []);

    view.gamepads = [];
    manager.update(0.016);
    assert.equal(controller.keys.forward, false);
    assert.deepEqual(controller.getMoveAxis(), { x: 0, y: 0 });
    assert.deepEqual(releases, ['forward'], 'the action ends when its final device leaves');
});

test('mapped directional buttons combine with analog movement without exceeding unit length', (t) => {
    const pad = gamepad({ axes: [0.8, -0.8, 0, 0], pressed: [12, 15] });
    const { controller, manager } = setup(t, [pad]);

    manager.update(0.016);
    const move = controller.getMoveAxis();
    assert.ok(move.x > 0 && move.y > 0);
    assert.ok(Math.hypot(move.x, move.y) <= 1,
        'digital and analog movement share one bounded device axis');
});

test('a held gamepad button is restored without replaying its action on hot reload', (t) => {
    const pad = gamepad({ pressed: [9] });
    const { view, controller, manager } = setup(t, [pad]);
    let presses = 0;
    controller.on('toggleMainMenu', () => { presses++; });
    manager.update(0.016);
    assert.equal(presses, 1);

    const carried = manager.captureState();
    manager.dispose();
    const replacement = new InputDeviceManager(controller, { view });
    replacement.restoreState(carried);
    replacement.pollGamepads();
    replacement.update(0.016);
    assert.equal(presses, 1, 'the held edge was already consumed before the reload');

    pad.buttons[9] = { value: 0, pressed: false, touched: false };
    pad.timestamp++;
    replacement.update(0.016);
    pad.buttons[9] = { value: 1, pressed: true, touched: true };
    pad.timestamp++;
    replacement.update(0.016);
    assert.equal(presses, 2, 'a real release and new press still produces a new edge');
    t.after(() => replacement.dispose());
});

test('controller model mappings persist, normalize, and follow the model across ports', (t) => {
    const raw = gamepad({
        id: 'Raw Flight Controls',
        index: 0,
        mapping: '',
        axes: [0.8, 0],
        pressed: [0],
        buttonCount: 2
    });
    const { view, controller, manager, saved } = setup(t, [raw]);
    manager.update(0.016);
    assert.deepEqual(controller.getMoveAxis(), { x: 0, y: 0 },
        'unknown layouts do not guess what a physical control means');

    const deviceId = manager.getDevices()[0].id;
    const mapping = manager.getDeviceMapping(deviceId).mapping;
    mapping.axes[0] = { target: 'move-x', invert: true, deadzone: 0.2 };
    mapping.buttons[0] = 'sprint';
    manager.setDeviceMapping(deviceId, mapping);
    manager.update(0.016);

    assert.equal(manager.getDeviceMapping(deviceId).customized, true);
    assert.ok(controller.getMoveAxis().x < 0);
    assert.equal(controller.keys.sprint, true);
    assert.equal(saved.length, 1);
    assert.equal(saved[0].version, 1);

    // The Gamepad API may reuse another index after reconnect. The persistent
    // key is the model/layout rather than that session-only port number.
    view.gamepads = [null, gamepad({
        id: 'Raw Flight Controls',
        index: 1,
        mapping: '',
        axes: [0.8, 0],
        pressed: [0],
        buttonCount: 2
    })];
    manager.update(0.016);
    const reconnected = manager.getDevices()[0];
    assert.equal(reconnected.id, 'gamepad:1');
    assert.equal(manager.getDeviceMapping(reconnected.id).customized, true);
    assert.ok(controller.getMoveAxis().x < 0);

    manager.resetDeviceMapping(reconnected.id);
    assert.equal(manager.getDeviceMapping(reconnected.id).customized, false);
    assert.deepEqual(controller.getMoveAxis(), { x: 0, y: 0 });
    assert.equal(controller.keys.sprint, false);
});

test('adapter devices expose bounded snapshots and survive core input registry reloads', (t) => {
    const { view, controller, manager } = setup(t);
    const inputEvents = [];
    manager.subscribe((event) => inputEvents.push(event), { owner: 'ext.pedals' });
    const registration = manager.registerDevice({
        id: 'pedal-board',
        name: 'Pedal Board',
        type: 'hid',
        axes: ['Throttle'],
        buttons: ['Mode'],
        defaultMapping: {
            axes: [{ target: 'move-y', invert: false, deadzone: 0.1 }],
            buttons: ['sprint']
        }
    }, { owner: 'ext.pedals' });
    assert.ok(registration);

    manager.updateRegisteredDevice(registration.token, {
        timestamp: 12,
        axes: [0.75, 999],
        buttons: [{ value: 1, pressed: true }, { value: 1, pressed: true }]
    });
    manager.update(0.016);
    assert.ok(controller.getMoveAxis().y > 0);
    assert.equal(controller.keys.sprint, true);
    assert.deepEqual(manager.getRegisteredDeviceState(registration.token), {
        deviceId: registration.id,
        timestamp: 12,
        axes: [0.75],
        buttons: [{ value: 1, pressed: true, touched: false }]
    });
    assert.ok(inputEvents.some(({ type }) => type === 'input'));

    const carried = manager.captureState();
    manager.dispose();
    const replacement = new InputDeviceManager(controller, { view });
    replacement.restoreState(carried);
    t.after(() => replacement.dispose());
    assert.equal(replacement.getDevices().length, 1);
    assert.equal(replacement.getRegisteredDeviceState(registration.token).axes[0], 0.75);

    replacement.updateRegisteredDevice(registration.token, {
        axes: [0],
        buttons: [{ value: 0, pressed: false }]
    });
    assert.deepEqual(controller.getMoveAxis(), { x: 0, y: 0 });
    assert.equal(controller.keys.sprint, false);
    assert.equal(replacement.purgeOwner('ext.pedals'), 1);
    assert.equal(replacement.getDevices().length, 0);
    assert.equal(replacement.listeners.size, 0, 'owner-tagged observers leave with their module');
});

test('device mapping helpers accept only finite controls and known axis channels', () => {
    assert.deepEqual(AXIS_TARGETS, ['move-x', 'move-y', 'look-x', 'look-y']);
    const descriptor = describeGamepad(gamepad({ axes: [0, 0, 0, 0] }));
    const defaults = defaultDeviceMapping(descriptor);
    assert.deepEqual(defaults.axes.map(({ target, invert }) => ({ target, invert })), [
        { target: 'move-x', invert: false },
        { target: 'move-y', invert: true },
        { target: 'look-x', invert: false },
        { target: 'look-y', invert: false }
    ]);
    const normalized = normalizeDeviceMapping({
        axes: [
            { target: 'execute-arbitrary-code', invert: true, deadzone: -10 },
            { target: 'move-y', invert: true, deadzone: 5 }
        ],
        buttons: ['', 'toggleHelp', { nope: true }]
    }, descriptor);
    assert.deepEqual(normalized.axes[0], { target: null, invert: true, deadzone: 0 });
    assert.deepEqual(normalized.axes[1], { target: 'move-y', invert: true, deadzone: 0.95 });
    assert.deepEqual(normalized.buttons.slice(0, 3), [null, 'toggleHelp', null]);

    const profiles = new Map([['model', normalized]]);
    const serialized = serializeDeviceMappings(profiles);
    const restored = readSavedDeviceMappings(serialized);
    assert.equal(restored.size, 1);
    assert.deepEqual(restored.get('model'), normalized);
    assert.equal(readSavedDeviceMappings({ version: 99, profiles: [] }).size, 0);
});

test('saved device mappings retain only the 128 most recently edited profiles', (t) => {
    const savedMappings = {
        version: 1,
        profiles: Array.from({ length: 128 }, (_, index) => ({
            key: `old-${index}`,
            mapping: { version: 1, axes: [], buttons: [] }
        }))
    };
    const { manager, saved } = setup(t, [], { savedMappings });
    const registration = manager.registerDevice({
        id: 'new-device',
        type: 'hid',
        axes: ['Horizontal']
    }, { owner: 'ext.new-device' });
    const profile = manager.getDeviceMapping(registration.id);
    profile.mapping.axes[0] = { target: 'move-x', invert: false, deadzone: 0.1 };
    manager.setDeviceMapping(registration.id, profile.mapping);

    assert.equal(saved.at(-1).profiles.length, 128);
    assert.equal(saved.at(-1).profiles.some(({ key }) => key === 'old-0'), false);
    assert.equal(saved.at(-1).profiles.some(({ key }) => key === profile.key), true);
});
