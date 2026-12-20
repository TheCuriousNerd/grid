// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';

import {
    InputController,
    isEditableKeyboardTarget,
    isInteractiveKeyboardTarget,
    isMobileKeyboardProxy,
    keyboardEventOwnsNativeUndo,
    keyboardEventTargetsEditableUI,
    keyboardEventTargetsInteractiveUI,
    ownsNativeUndoTarget
} from '../src/modules/core/input/InputController.js';
import inputModule, { readSavedLayout } from '../src/modules/core/input/index.js';
import { PartyHUD } from '../src/modules/core/ui/PartyHUD.js';

class FakeWindow {
    constructor() {
        this.listeners = new Map(); // type -> Map(handler -> capture)
    }

    addEventListener(type, handler, options) {
        const capture = options === true || options?.capture === true;
        if (!this.listeners.has(type)) this.listeners.set(type, new Map());
        this.listeners.get(type).set(handler, capture);
    }

    removeEventListener(type, handler) {
        this.listeners.get(type)?.delete(handler);
    }

    dispatch(type, event = {}) {
        const entries = [...(this.listeners.get(type) || [])];
        for (const [handler, capture] of entries) if (capture) handler(event);
        for (const [handler, capture] of entries) if (!capture) handler(event);
    }

    // An event some deeper handler stopped on the way up (a context menu's
    // document-level stopPropagation): the window's bubble listeners never
    // hear it, but its capture listeners already ran before that handler.
    dispatchStoppedBelowWindow(type, event = {}) {
        for (const [handler, capture] of this.listeners.get(type) || []) {
            if (capture) handler(event);
        }
    }

    listenerCount() {
        return [...this.listeners.values()].reduce((total, handlers) => total + handlers.size, 0);
    }
}

function target(tagName, options = {}) {
    const attributes = options.attributes || {};
    return {
        tagName,
        type: options.type,
        isContentEditable: options.isContentEditable === true,
        href: options.href,
        getAttribute: (name) => name === 'href'
            ? options.href || null
            : (Object.hasOwn(attributes, name) ? attributes[name] : null),
        hasAttribute: (name) => Object.hasOwn(attributes, name),
        closest: () => options.closest || null
    };
}

test('movement styles swap default turn/strafe keys, release held keys, and preserve explicit layouts', (t) => {
    const previousWindow = globalThis.window;
    globalThis.window = new FakeWindow();
    const controller = new InputController();
    t.after(() => {
        controller.dispose();
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
    });
    controller.setDirectionalMovement(false);
    assert.equal(controller.bindings.get('KeyA'), 'rotateLeft');
    assert.equal(controller.bindings.get('KeyD'), 'rotateRight');
    assert.equal(controller.bindings.get('KeyQ'), 'left');
    assert.equal(controller.bindings.get('KeyE'), 'right');
    assert.equal(controller.bindings.get('ArrowLeft'), 'rotateLeft');
    controller.onKeyDown({ code: 'KeyA' });
    assert.equal(controller.keys.rotateLeft, true);
    controller.setDirectionalMovement(true);
    assert.equal(controller.keys.rotateLeft, false);
    assert.equal(controller.bindings.get('KeyA'), 'left');
    assert.equal(controller.bindings.get('KeyQ'), 'rotateLeft');
    controller.applySavedBindings({ KeyJ: 'left', KeyL: 'right', KeyA: 'rotateLeft' });
    const custom = [...controller.bindings];
    controller.setDirectionalMovement(false);
    assert.deepEqual([...controller.bindings], custom);
    controller.resetToDefaults();
    assert.equal(controller.bindings.get('KeyQ'), 'left');
});

test('movement defaults reserve Control for shortcuts while saved custom down bindings survive', (t) => {
    const previousWindow = globalThis.window;
    const previousDocument = globalThis.document;
    const fakeWindow = new FakeWindow();
    globalThis.window = fakeWindow;
    globalThis.document = { activeElement: target('BODY') };
    t.after(() => {
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    });

    const controller = new InputController();
    assert.equal(controller.bindings.get('KeyZ'), 'down');
    assert.equal(controller.bindings.has('ControlLeft'), false);

    controller.applySavedBindings({
        KeyW: 'forward',
        ControlLeft: 'down'
    });
    assert.equal(controller.bindings.get('ControlLeft'), 'down',
        'an explicitly saved custom Control binding remains valid');

    controller.bind('KeyP', 'toggleParty');
    assert.equal(controller.bindings.get('KeyP'), 'toggleParty');
    controller.resetToDefaults();
    assert.equal(controller.bindings.get('KeyZ'), 'down');
    assert.equal(controller.bindings.has('ControlLeft'), false);
    assert.equal(controller.bindings.get('KeyP'), 'toggleParty');
    controller.dispose();
});

test('arrow and page keys drive the camera without a mouse', (t) => {
    const previousWindow = globalThis.window;
    const previousDocument = globalThis.document;
    const fakeWindow = new FakeWindow();
    const body = target('BODY');
    const listItem = target('LI', { closest: { role: 'option' } });
    const documentStub = { activeElement: body };
    globalThis.window = fakeWindow;
    globalThis.document = documentStub;
    t.after(() => {
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    });

    const controller = new InputController();
    // Yaw reuses the actions Q/E already own; only pitch needs new ones.
    assert.equal(controller.bindings.get('ArrowLeft'), 'rotateLeft');
    assert.equal(controller.bindings.get('ArrowRight'), 'rotateRight');
    assert.equal(controller.bindings.get('KeyQ'), 'rotateLeft');
    assert.equal(controller.bindings.get('ArrowUp'), 'lookUp');
    assert.equal(controller.bindings.get('ArrowDown'), 'lookDown');
    assert.equal(controller.bindings.get('PageUp'), 'up');
    assert.equal(controller.bindings.get('PageDown'), 'down');

    // Pitch is polled from keys, like every other held world action.
    fakeWindow.dispatch('keydown', { code: 'ArrowUp', target: body, repeat: false });
    assert.equal(controller.keys.lookUp, true);
    fakeWindow.dispatch('keyup', { code: 'ArrowUp', target: body });
    assert.equal(controller.keys.lookUp, false);

    // Space and Page Up are two keys on one action, so letting go of one while
    // the other is held must not drop the climb.
    fakeWindow.dispatch('keydown', { code: 'Space', target: body, repeat: false });
    fakeWindow.dispatch('keydown', { code: 'PageUp', target: body, repeat: false });
    assert.equal(controller.keys.up, true);
    fakeWindow.dispatch('keyup', { code: 'Space', target: body });
    assert.equal(controller.keys.up, true, 'Page Up is still holding it');
    fakeWindow.dispatch('keyup', { code: 'PageUp', target: body });
    assert.equal(controller.keys.up, false);

    // Arrows are how a focused list is navigated, so they must stay suppressed
    // there rather than tilting the camera behind the window.
    documentStub.activeElement = listItem;
    fakeWindow.dispatch('keydown', { code: 'ArrowDown', target: listItem, repeat: false });
    assert.equal(controller.keys.lookDown, false);
    documentStub.activeElement = body;

    controller.dispose();
});

test('a layout saved before an action existed still gets its default key', (t) => {
    const previousWindow = globalThis.window;
    const previousDocument = globalThis.document;
    const previousWarn = console.warn;
    const warnings = [];
    globalThis.window = new FakeWindow();
    globalThis.document = { activeElement: target('BODY') };
    console.warn = (...args) => warnings.push(args.join(' '));
    t.after(() => {
        console.warn = previousWarn;
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    });

    // A layout from before tilt existed: it names no arrow or page key, and it
    // cannot, because those actions had not been written yet.
    const legacy = new InputController();
    legacy.applySavedBindings({
        KeyW: 'forward',
        KeyS: 'backward',
        KeyR: 'up',
        KeyZ: 'down',
        KeyQ: 'rotateLeft',
        KeyE: 'rotateRight'
    });

    assert.equal(legacy.bindings.get('ArrowUp'), 'lookUp',
        'an action the layout never heard of arrives with its default key');
    assert.equal(legacy.bindings.get('ArrowDown'), 'lookDown');
    assert.equal(legacy.bindings.get('KeyR'), 'up',
        'and the key the user chose for an action they did bind is untouched');
    assert.equal(legacy.bindings.has('Space'), false,
        'so the default it replaced never comes back');
    assert.equal(legacy.bindings.has('PageUp'), false,
        'a second default key is not an action of its own to restore');
    assert.equal(legacy.bindings.get('ArrowLeft'), undefined,
        'rotateLeft already has Q, so it keeps only what the layout gave it');
    assert.deepEqual(warnings, []);
    legacy.dispose();

    // A layout that already spends the arrows on something else keeps them.
    const reassigned = new InputController();
    reassigned.applySavedBindings({
        ArrowUp: 'forward',
        ArrowDown: 'backward',
        KeyA: 'left',
        KeyD: 'right'
    });
    assert.equal(reassigned.bindings.get('ArrowUp'), 'forward',
        'the user\'s own key choice outranks a newly introduced default');
    assert.equal(reassigned.bindings.get('ArrowDown'), 'backward');
    assert.equal(reassigned.getBindings().some(({ action }) => action === 'lookUp'), false,
        'the new action starts unbound rather than stealing the key');
    assert.ok(reassigned.getActions().includes('lookUp'),
        'and it still gets a row in the editor to be bound from');
    assert.ok(warnings.some((line) => line.includes('lookUp') && line.includes('ArrowUp')),
        'the collision is reported instead of resolved silently');

    // The editor can hand it a key, and that survives the next boot.
    reassigned.addBinding('KeyT', 'lookUp');
    assert.equal(reassigned.bindings.get('KeyT'), 'lookUp');
    assert.equal(reassigned.bindings.get('ArrowUp'), 'forward');
    reassigned.dispose();
});

test('key dispatch stays silent for polled and listener-driven actions', (t) => {
    const previousWindow = globalThis.window;
    const previousDocument = globalThis.document;
    const previousLog = console.log;
    const previousWarn = console.warn;
    const fakeWindow = new FakeWindow();
    const body = target('BODY');
    const logs = [];
    let controller = null;
    globalThis.window = fakeWindow;
    globalThis.document = { activeElement: body };
    console.log = (...args) => logs.push(['log', ...args]);
    console.warn = (...args) => logs.push(['warn', ...args]);
    t.after(() => {
        controller?.dispose();
        console.log = previousLog;
        console.warn = previousWarn;
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    });

    controller = new InputController();
    fakeWindow.dispatch('keydown', { code: 'KeyW', target: body, repeat: false });
    fakeWindow.dispatch('keydown', { code: 'KeyW', target: body, repeat: true });
    assert.equal(controller.keys.forward, true);

    fakeWindow.dispatch('keyup', { code: 'KeyW', target: body });
    let presses = 0;
    controller.bind('KeyX', 'handledAction');
    controller.on('handledAction', () => presses++);
    fakeWindow.dispatch('keydown', { code: 'KeyX', target: body, repeat: false });
    assert.equal(presses, 1);
    controller.bind('KeyY', 'unhandledAction');
    fakeWindow.dispatch('keydown', { code: 'KeyY', target: body, repeat: false });
    assert.deepEqual(logs, [], 'routine key dispatch must not write to the console');
});

test('a cleared action stays cleared instead of reverting to its default key', (t) => {
    const previousWindow = globalThis.window;
    const previousDocument = globalThis.document;
    globalThis.window = new FakeWindow();
    globalThis.document = { activeElement: target('BODY') };
    t.after(() => {
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    });

    const session = new InputController();
    session.bind('KeyF', 'toggleFriends');
    session.removeBinding('KeyF');
    assert.equal(session.bindings.has('KeyF'), false);
    assert.equal(session.isActionUnbound('toggleFriends'), true);

    // Hot reload: the module re-registers its default the moment it comes back.
    session.bind('KeyF', 'toggleFriends');
    assert.equal(session.bindings.has('KeyF'), false,
        'a re-registered default must not resurrect a key the user cleared');

    // The action still needs a row in the editor, or nothing can rebind it.
    assert.ok(session.getActions().includes('toggleFriends'));

    // Restart: the saved layout carries the clear across the boot.
    const map = {};
    for (const { key, action } of session.getBindings()) map[key] = action;
    const restarted = new InputController();
    restarted.applySavedBindings(map, [...session.unboundActions]);
    restarted.bind('KeyF', 'toggleFriends');
    assert.equal(restarted.bindings.has('KeyF'), false);
    assert.ok(restarted.getActions().includes('toggleFriends'));

    // Binding it again revives it, and that survives the next re-registration.
    restarted.addBinding('KeyJ', 'toggleFriends');
    assert.equal(restarted.isActionUnbound('toggleFriends'), false);
    restarted.bind('KeyF', 'toggleFriends');
    assert.equal(restarted.bindings.has('KeyF'), false, 'the revived key is the one the user chose');
    assert.equal(restarted.bindings.get('KeyJ'), 'toggleFriends');

    // Reset forgets every clear along with the rest of the custom layout.
    restarted.resetToDefaults();
    assert.equal(restarted.bindings.get('KeyF'), 'toggleFriends');
    assert.equal(restarted.isActionUnbound('toggleFriends'), false);

    session.dispose();
    restarted.dispose();
});

test('clearing keys and stealing them leave actions unbound, and survive hot reload', (t) => {
    const previousWindow = globalThis.window;
    const previousDocument = globalThis.document;
    globalThis.window = new FakeWindow();
    globalThis.document = { activeElement: target('BODY') };
    t.after(() => {
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    });

    const controller = new InputController();
    controller.bind('KeyH', 'toggleHelp');
    controller.bind('KeyN', 'toggleNetworkPanel');

    // An action with a spare key is not unbound when one of them goes.
    controller.addBinding('KeyJ', 'toggleHelp');
    controller.removeBinding('KeyH');
    assert.equal(controller.isActionUnbound('toggleHelp'), false);
    controller.removeBinding('KeyJ');
    assert.equal(controller.isActionUnbound('toggleHelp'), true);

    // Stealing another action's last key strands that action deliberately;
    // otherwise its module would re-claim the key on the next boot.
    const displaced = controller.rebindKey('KeyW', 'KeyN');
    assert.equal(displaced, 'toggleNetworkPanel');
    assert.equal(controller.isActionUnbound('toggleNetworkPanel'), true);
    controller.bind('KeyN', 'toggleNetworkPanel');
    assert.equal(controller.bindings.get('KeyN'), 'forward');

    // clearAction drops every key an action holds at once.
    controller.addBinding('KeyB', 'toggleHelp');
    controller.addBinding('KeyV', 'toggleHelp');
    controller.clearAction('toggleHelp');
    assert.equal(controller.getBindings().some(({ action }) => action === 'toggleHelp'), false);
    assert.equal(controller.isActionUnbound('toggleHelp'), true);

    const captured = controller.captureState();
    const reloaded = new InputController();
    reloaded.restoreState(captured);
    assert.deepEqual([...reloaded.unboundActions].sort(), ['toggleHelp', 'toggleNetworkPanel']);
    reloaded.bind('KeyH', 'toggleHelp');
    assert.equal(reloaded.bindings.has('KeyH'), false);

    controller.dispose();
    reloaded.dispose();
});

test('an action registered with no key is listed, bindable, and reports its releases', (t) => {
    const previousWindow = globalThis.window;
    const previousDocument = globalThis.document;
    const fakeWindow = new FakeWindow();
    globalThis.window = fakeWindow;
    globalThis.document = { activeElement: target('BODY') };
    t.after(() => {
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    });

    const controller = new InputController();
    // Push to talk ships with no key: the action has to exist anyway, or the
    // keybind editor has no row to bind it from and the mode is unreachable.
    controller.registerAction('pushToTalk', { owner: 'core.voice' });
    assert.ok(controller.getActions().includes('pushToTalk'));
    assert.equal(controller.getBindings().some(({ action }) => action === 'pushToTalk'), false,
        'and it takes no key away from anything else');

    const presses = [];
    const releases = [];
    controller.on('pushToTalk', () => presses.push('down'));
    controller.onRelease('pushToTalk', () => releases.push('up'));

    // Inert until the user gives it a key.
    fakeWindow.dispatch('keydown', { code: 'KeyV' });
    fakeWindow.dispatch('keyup', { code: 'KeyV' });
    assert.deepEqual(presses, []);
    assert.deepEqual(releases, []);

    controller.addBinding('KeyV', 'pushToTalk');
    fakeWindow.dispatch('keydown', { code: 'KeyV' });
    assert.deepEqual(presses, ['down']);
    assert.deepEqual(releases, []);
    fakeWindow.dispatch('keyup', { code: 'KeyV' });
    assert.deepEqual(releases, ['up']);
    fakeWindow.dispatch('keyup', { code: 'KeyV' });
    assert.deepEqual(releases, ['up'], 'a second keyup does not release twice');

    // Losing focus mid-hold is the case nothing else reports: without this the
    // microphone would stay open with the key already up.
    fakeWindow.dispatch('keydown', { code: 'KeyV' });
    fakeWindow.dispatch('blur', {});
    assert.deepEqual(releases, ['up', 'up']);

    // So is rebinding out from under a held key — its keyup resolves to
    // nothing once the key belongs to another action.
    fakeWindow.dispatch('keydown', { code: 'KeyV' });
    controller.rebindKey('KeyV', 'KeyB');
    assert.deepEqual(releases, ['up', 'up', 'up']);

    // Keyless actions are not user decisions, so a reset leaves them listed.
    controller.resetToDefaults();
    assert.ok(controller.getActions().includes('pushToTalk'));

    const reloaded = new InputController();
    reloaded.restoreState(controller.captureState());
    assert.ok(reloaded.getActions().includes('pushToTalk'),
        'and they survive a core.input hot reload');

    controller.dispose();
    reloaded.dispose();
});

test('an action with two keys down is only released when the last one comes up', (t) => {
    const previousWindow = globalThis.window;
    const previousDocument = globalThis.document;
    const fakeWindow = new FakeWindow();
    globalThis.window = fakeWindow;
    globalThis.document = { activeElement: target('BODY') };
    t.after(() => {
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    });

    const controller = new InputController();
    controller.registerAction('pushToTalk', { owner: 'core.voice' });
    controller.addBinding('KeyV', 'pushToTalk');
    controller.addBinding('KeyB', 'pushToTalk');

    const releases = [];
    controller.onRelease('pushToTalk', () => releases.push('up'));

    // Both keys down. Letting go of either must not cut a hold the other one
    // is still making.
    fakeWindow.dispatch('keydown', { code: 'KeyV' });
    fakeWindow.dispatch('keydown', { code: 'KeyB' });
    fakeWindow.dispatch('keyup', { code: 'KeyV' });
    assert.deepEqual(releases, [], 'the second key is still holding it');

    fakeWindow.dispatch('keyup', { code: 'KeyB' });
    assert.deepEqual(releases, ['up']);

    // And a fresh press still works after the pair has fully released.
    fakeWindow.dispatch('keydown', { code: 'KeyB' });
    fakeWindow.dispatch('keyup', { code: 'KeyB' });
    assert.deepEqual(releases, ['up', 'up']);

    // Losing focus with both down is one release, not two.
    fakeWindow.dispatch('keydown', { code: 'KeyV' });
    fakeWindow.dispatch('keydown', { code: 'KeyB' });
    fakeWindow.dispatch('blur', {});
    assert.deepEqual(releases, ['up', 'up', 'up']);

    controller.dispose();
});

test('keyless actions leave with the module that registered them', (t) => {
    const previousWindow = globalThis.window;
    const previousDocument = globalThis.document;
    globalThis.window = new FakeWindow();
    globalThis.document = { activeElement: target('BODY') };
    t.after(() => {
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    });

    const controller = new InputController();
    const dispose = controller.registerAction('pushToTalk', { owner: 'core.voice' });
    controller.registerAction('extAction', { owner: 'ext.demo' });
    assert.equal(typeof dispose, 'function');
    assert.ok(controller.getActions().includes('pushToTalk'));

    // A module that unloads must not keep offering a row nothing answers.
    assert.equal(controller.purgeActionsByOwner('ext.demo'), 1);
    assert.equal(controller.getActions().includes('extAction'), false);
    assert.equal(controller.getActions().includes('pushToTalk'), true,
        'and it takes only its own with it');

    // The user's binding survives, so re-enabling the module does not mean
    // rebinding the key they chose.
    controller.addBinding('KeyV', 'pushToTalk');
    dispose();
    assert.equal(controller.keylessActions.has('pushToTalk'), false);
    assert.equal(controller.getBindings().some(({ key }) => key === 'KeyV'), true);
    assert.ok(controller.getActions().includes('pushToTalk'),
        'a bound action still has a row without its registration');

    controller.dispose();
});

test('an action can be run without a key, and reports whether anything answered', (t) => {
    const previousWindow = globalThis.window;
    const previousDocument = globalThis.document;
    const previousError = console.error;
    const errors = [];
    globalThis.window = new FakeWindow();
    globalThis.document = { activeElement: target('BODY') };
    console.error = (...args) => errors.push(args);
    let controller = null;
    t.after(() => {
        controller?.dispose();
        console.error = previousError;
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    });

    controller = new InputController();
    // Nothing is listening yet: on-screen controls read this as "the window
    // this opens is not here", rather than looking live and doing nothing.
    assert.equal(controller.hasActionListeners('toggleHelp'), false);
    assert.equal(controller.triggerAction('toggleHelp'), false);

    const seen = [];
    controller.on('toggleHelp', (event) => seen.push(event));
    assert.equal(controller.hasActionListeners('toggleHelp'), true);
    assert.equal(controller.triggerAction('toggleHelp'), true);
    assert.deepEqual(seen, [null], 'listeners are called with no keyboard event');

    // A key is not required, and clearing one does not disarm the action for
    // the button that stands in for it.
    controller.bind('KeyH', 'toggleHelp');
    controller.clearAction('toggleHelp');
    assert.equal(controller.triggerAction('toggleHelp'), true);
    assert.equal(seen.length, 2);

    // One broken listener must not strand the others, exactly as for a key.
    controller.on('toggleHelp', () => { throw new Error('boom'); });
    let reached = 0;
    controller.on('toggleHelp', () => reached++);
    assert.equal(controller.triggerAction('toggleHelp'), true);
    assert.equal(reached, 1);
    assert.equal(errors.length, 1);

    // "Exactly as for a key" has to be true, not just claimed: a real keydown
    // dispatches through the same path, so a thrower cannot strand the
    // listeners behind it there either, nor escape into the window handler.
    // addBinding, not bind: the clear above is sticky by design, so bind()
    // would decline to hand the key back.
    controller.addBinding('KeyH', 'toggleHelp');
    errors.length = 0;
    assert.doesNotThrow(() => globalThis.window.dispatch('keydown',
        { code: 'KeyH', target: target('BODY'), repeat: false }));
    assert.equal(reached, 2, 'the listener after the thrower still ran');
    assert.equal(errors.length, 1);
});

for (const directionalMovement of [undefined, false, true]) {
    test(`core.input applies movement preference ${directionalMovement} through two reloads`, async (t) => {
        const previousWindow = globalThis.window;
        const previousDocument = globalThis.document;
        globalThis.window = new FakeWindow();
        globalThis.document = { activeElement: target('BODY'), addEventListener() {}, removeEventListener() {} };
        let settingsChanged;
        const grid = { modules: {
            get: id => id === 'core.storage' ? { api: {
                get: () => null,
                getUserSettings: async () => ({ directionalMovement })
            } } : null,
            on(event, handler) { if (event === 'settings:changed') settingsChanged = handler; },
            off() {}, emit() {}
        } };
        t.after(() => {
            inputModule.onUnload(grid, {});
            if (previousWindow === undefined) delete globalThis.window;
            else globalThis.window = previousWindow;
            if (previousDocument === undefined) delete globalThis.document;
            else globalThis.document = previousDocument;
        });
        await inputModule.onLoad(grid, {});
        const assertLayout = (enabled) => {
            assert.equal(inputModule.controller.bindings.get('KeyA'), enabled ? 'left' : 'rotateLeft');
            assert.equal(inputModule.controller.bindings.get('KeyQ'), enabled ? 'rotateLeft' : 'left');
        };
        assertLayout(directionalMovement !== false);
        for (let reload = 0; reload < 2; reload++) {
            const previousState = inputModule.onUnload(grid, { reloading: true });
            await inputModule.onLoad(grid, { previousState });
            assertLayout(directionalMovement !== false);
        }
        settingsChanged({ key: 'directionalMovement', value: false });
        assertLayout(false);
        settingsChanged({ key: 'directionalMovement', value: true });
        assertLayout(true);
        settingsChanged({ key: 'directionalMovement', value: undefined });
        assertLayout(true);
    });
}

test('every core.input api method survives being called off the api object', async (t) => {
    const previousWindow = globalThis.window;
    const previousDocument = globalThis.document;
    globalThis.window = new FakeWindow();
    globalThis.document = { activeElement: target('BODY'), addEventListener() {}, removeEventListener() {} };
    t.after(async () => {
        await inputModule.onUnload?.({ modules: { off() {} } }, {});
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    });

    const grid = { modules: { get: () => null, on() {}, off() {}, emit() {} } };
    await inputModule.onLoad(grid, {});

    // Callers hold `const input = grid.modules.get('core.input').api` and call
    // through it, so `this` inside an api method is the api object, not the
    // module. Every one of them reaches the controller through `this`, so an
    // unbound method is a TypeError the first time anything uses it — which is
    // a runtime crash, not a test failure, unless it is checked here.
    const unbound = Object.entries(inputModule.api)
        .filter(([, value]) => typeof value === 'function')
        .filter(([, value]) => !value.name.startsWith('bound '))
        .map(([name]) => name);
    assert.deepEqual(unbound, [], 'every api method must be bound in onLoad');

    // Not just bound in name: detached calls have to actually work.
    const { triggerAction, hasActionListeners, on, getBindings } = inputModule.api;
    assert.equal(hasActionListeners('toggleHelp'), false);
    assert.equal(triggerAction('toggleHelp'), false);
    let fired = 0;
    on('toggleHelp', () => fired++);
    assert.equal(hasActionListeners('toggleHelp'), true);
    assert.equal(triggerAction('toggleHelp'), true);
    assert.equal(fired, 1);
    assert.ok(Array.isArray(getBindings()));
});

test('adapter handles and device observers resolve the live input registry after reload', async (t) => {
    const previousWindow = globalThis.window;
    const previousDocument = globalThis.document;
    globalThis.window = new FakeWindow();
    globalThis.document = { activeElement: target('BODY'), addEventListener() {}, removeEventListener() {} };
    const stored = new Map();
    const listeners = new Map();
    const grid = {
        modules: {
            get(id) {
                if (id === 'core.input') return inputModule;
                if (id === 'core.storage') {
                    return { api: {
                        get: (key, fallback) => stored.has(key) ? stored.get(key) : fallback,
                        set: (key, value) => { stored.set(key, value); return true; }
                    } };
                }
                return null;
            },
            on(event, callback) {
                if (!listeners.has(event)) listeners.set(event, new Set());
                listeners.get(event).add(callback);
            },
            off(event, callback) { listeners.get(event)?.delete(callback); },
            emit() {}
        }
    };
    t.after(async () => {
        await inputModule.onUnload?.(grid, {});
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    });

    await inputModule.onLoad(grid, {});
    const events = [];
    const observer = (event) => events.push(event.type);
    const stopObserving = inputModule.api.onDeviceEvent(observer, { owner: 'ext.switches-a' });
    const stopSecondObserver = inputModule.api.onDeviceEvent(observer, { owner: 'ext.switches-b' });
    const handle = inputModule.api.registerDevice({
        id: 'switch-board',
        type: 'hid',
        buttons: ['Help'],
        defaultMapping: { buttons: ['toggleHelp'] }
    }, { owner: 'ext.switches' });
    let presses = 0;
    inputModule.api.on('toggleHelp', () => { presses++; });
    assert.equal(handle.update({ buttons: [{ pressed: true, value: 1 }] }), true);
    assert.equal(presses, 1);
    assert.equal(events.filter((event) => event === 'input').length, 2,
        'the shared callback has two independent registrations');

    const carried = inputModule.onUnload(grid, { reloading: true });
    await inputModule.onLoad(grid, { previousState: carried });
    assert.equal(inputModule.api.getDevices().length, 1);

    assert.equal(handle.update({ buttons: [{ pressed: false, value: 0 }] }), true);
    assert.equal(handle.update({ buttons: [{ pressed: true, value: 1 }] }), true);
    assert.equal(presses, 2, 'the old handle updates the replacement registry');
    assert.equal(stopObserving(), true, 'the old disposer removes the carried observer');
    const eventCount = events.length;
    handle.update({ buttons: [{ pressed: false, value: 0 }] });
    assert.equal(events.length, eventCount + 1,
        'disposing one registration keeps the other shared-callback observer live');
    assert.equal(stopSecondObserver(), true);
    const stoppedEventCount = events.length;
    handle.update({ buttons: [{ pressed: true, value: 1 }] });
    assert.equal(events.length, stoppedEventCount);
    assert.equal(handle.dispose(), true);
    assert.equal(inputModule.api.getDevices().length, 0);
});

test('saved keybind layouts read both the legacy map and the cleared-action format', () => {
    assert.equal(readSavedLayout(null), null);
    assert.equal(readSavedLayout('nope'), null);
    assert.equal(readSavedLayout({}), null);

    assert.deepEqual(readSavedLayout({ KeyW: 'forward' }),
        { bindings: { KeyW: 'forward' }, unbound: [] });
    assert.deepEqual(readSavedLayout({ bindings: { KeyW: 'forward' }, unbound: ['toggleHelp'] }),
        { bindings: { KeyW: 'forward' }, unbound: ['toggleHelp'] });
    // A layout whose only content is a clear still has to be applied.
    assert.deepEqual(readSavedLayout({ bindings: {}, unbound: ['toggleHelp'] }),
        { bindings: {}, unbound: ['toggleHelp'] });
    assert.deepEqual(readSavedLayout({ bindings: { KeyW: 'forward' } }),
        { bindings: { KeyW: 'forward' }, unbound: [] });
});

test('PartyHUD registers P as a rebindable action and ignores key repeat', (t) => {
    const previousDocument = globalThis.document;
    globalThis.document = {
        getElementById: () => null,
        // _injectStyles runs during init; give it an inert style element.
        createElement: () => ({}),
        head: { appendChild: () => {} }
    };
    t.after(() => {
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    });

    const bindings = [];
    const listeners = new Map();
    const inputApi = {
        bind: (key, action) => bindings.push({ key, action }),
        on: (action, callback) => listeners.set(action, callback),
        off: (action, callback) => {
            if (listeners.get(action) === callback) listeners.delete(action);
        }
    };
    const modules = new Map([['core.input', { api: inputApi }]]);
    const grid = {
        modules: {
            get: (id) => modules.get(id),
            on() {}
        }
    };
    const hud = new PartyHUD(grid);
    let toggles = 0;
    hud.init({ unregisterKind() {} }, {});
    // The Party surface is a managed window now; the binding contract under
    // test is only that P reaches toggle() once per press.
    hud.toggle = () => { toggles++; };

    assert.deepEqual(bindings, [{ key: 'KeyP', action: 'toggleParty' }]);
    listeners.get('toggleParty')({ repeat: true });
    listeners.get('toggleParty')({ repeat: false });
    assert.equal(toggles, 1);
    hud.destroy();
    assert.equal(listeners.has('toggleParty'), false);
});

test('input interaction guard recognizes native, contenteditable, and nested ARIA controls', () => {
    const body = target('BODY');
    const button = target('BUTTON');
    const input = target('INPUT');
    const editable = target('DIV', { isContentEditable: true });
    const link = target('A', { href: '/profile' });
    const nestedAriaControl = target('SPAN', { closest: { role: 'slider' } });
    const nestedWorldSurface = target('SPAN', { closest: { dataset: { gridWorldSurface: 'true' } } });

    assert.equal(isInteractiveKeyboardTarget(body), false);
    assert.equal(isInteractiveKeyboardTarget(button), true);
    assert.equal(isInteractiveKeyboardTarget(input), true);
    assert.equal(isInteractiveKeyboardTarget(editable), true);
    assert.equal(isInteractiveKeyboardTarget(link), true);
    assert.equal(isInteractiveKeyboardTarget(nestedAriaControl), true);
    assert.equal(isInteractiveKeyboardTarget(nestedWorldSurface), true);
    assert.equal(isEditableKeyboardTarget(input), true);
    assert.equal(isEditableKeyboardTarget(button), false);
    assert.equal(keyboardEventTargetsInteractiveUI({ target: body }, { activeElement: input }), true);
    assert.equal(keyboardEventTargetsInteractiveUI({ target: body }, { activeElement: body }), false);
    assert.equal(keyboardEventTargetsEditableUI({ target: body }, { activeElement: input }), true);
    assert.equal(keyboardEventTargetsEditableUI({ target: body }, { activeElement: button }), false);
});

test('only a text caret or a browser guest owns the undo chord', () => {
    const body = target('BODY');

    // These answer Ctrl+Z with a text undo of their own.
    for (const element of [
        target('TEXTAREA'),
        target('INPUT'),
        target('INPUT', { type: 'text' }),
        target('INPUT', { type: 'number' }),
        target('INPUT', { type: 'password' }),
        target('DIV', { isContentEditable: true }),
        target('WEBVIEW'),
        target('DIV', { attributes: { 'data-grid-browser-host': 'grid-browser-1' } })
    ]) {
        assert.equal(ownsNativeUndoTarget(element), true,
            `${element.tagName}${element.type ? `[${element.type}]` : ''}`);
    }

    // These do not, so the chord stays the world history's. Grid's own panels
    // are built from them, which is what keeps a Component Editor or properties
    // pane edit undoable without clicking back to the canvas first.
    for (const element of [
        body,
        target('BUTTON'),
        target('SELECT'),
        target('INPUT', { type: 'checkbox' }),
        target('INPUT', { type: 'range' }),
        target('INPUT', { type: 'color' }),
        target('A', { href: '/profile' }),
        // A row inside the Objects tree: interactive, but with no undo of its
        // own — the tree's edits go on the world history like everything else.
        {
            ...target('DIV'),
            closest: (selector) => (selector.includes('role="tree"') ? { role: 'tree' } : null)
        }
    ]) {
        assert.equal(ownsNativeUndoTarget(element), false,
            `${element.tagName}${element.type ? `[${element.type}]` : ''}`);
        // Every one of them still holds off the world's held-movement bindings.
        assert.equal(
            isInteractiveKeyboardTarget(element),
            element !== body,
            `${element.tagName} interactive`
        );
    }

    const textField = target('INPUT', { type: 'text' });
    assert.equal(keyboardEventOwnsNativeUndo({ target: body }, { activeElement: textField }), true);
    assert.equal(keyboardEventOwnsNativeUndo({ target: textField }, { activeElement: body }), true);
    assert.equal(keyboardEventOwnsNativeUndo({ target: body }, { activeElement: body }), false);
});

test('the mobile keyboard proxy feeds Grid bindings instead of suppressing them', (t) => {
    const previousWindow = globalThis.window;
    const previousDocument = globalThis.document;
    const fakeWindow = new FakeWindow();
    const proxy = target('INPUT', {
        attributes: { 'data-grid-mobile-keyboard-proxy': 'true' }
    });
    globalThis.window = fakeWindow;
    globalThis.document = { activeElement: proxy };
    const controller = new InputController();
    t.after(() => {
        controller.dispose();
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    });

    assert.equal(isMobileKeyboardProxy(proxy), true);
    assert.equal(isInteractiveKeyboardTarget(proxy), false);
    assert.equal(isEditableKeyboardTarget(proxy), false);
    assert.equal(keyboardEventTargetsInteractiveUI({ target: proxy }), false);
    assert.equal(keyboardEventTargetsEditableUI({ target: proxy }), false);

    fakeWindow.dispatch('keydown', { code: 'KeyW', target: proxy, repeat: false });
    assert.equal(controller.keys.forward, true,
        'software keyboard keydown reaches the normal world binding');
    fakeWindow.dispatch('keyup', { code: 'KeyW', target: proxy });
    assert.equal(controller.keys.forward, false);
});

test('a focused browser panel suppresses world actions on its own', () => {
    // Chromium routes keys straight to a focused guest's process, so these keys
    // normally never reach Grid and this guard never runs. That is incidental,
    // not a design: anything that injects keys into the host renderer while a
    // panel is focused would otherwise walk the avatar as the user types.
    const body = target('BODY');
    const webview = target('WEBVIEW');
    // What document.activeElement actually reports for a Grid panel: the guest
    // lives in a closed shadow root, so focus retargets to the host div.
    const panelHost = target('DIV', { attributes: { 'data-grid-browser-host': 'grid-browser-1' } });

    for (const element of [webview, panelHost]) {
        assert.equal(isInteractiveKeyboardTarget(element), true, element.tagName);
        // Treated as editable too — the page may be showing a text field, and
        // from outside the guest there is no way to know that it is not.
        assert.equal(isEditableKeyboardTarget(element), true, element.tagName);
        assert.equal(keyboardEventTargetsInteractiveUI({ target: body }, { activeElement: element }), true);
        assert.equal(keyboardEventTargetsEditableUI({ target: body }, { activeElement: element }), true);
    }

    // An ordinary div is still not a panel.
    const plain = target('DIV');
    assert.equal(isInteractiveKeyboardTarget(plain), false);
    assert.equal(isEditableKeyboardTarget(plain), false);
});

test('a chord replayed out of a panel reaches Grid only once focus has left it', (t) => {
    // The panel forwarding path: the guest swallowed the real key, so main sends
    // it back and the preload blurs the guest and re-dispatches it. That only
    // works if the blur happens FIRST — a focused panel host counts as editable
    // and suppresses every shortcut.
    const previousWindow = globalThis.window;
    const previousDocument = globalThis.document;
    const fakeWindow = new FakeWindow();
    const body = target('BODY');
    const panelHost = target('DIV', { attributes: { 'data-grid-browser-host': 'grid-browser-1' } });
    const fakeDocument = { activeElement: panelHost, body };
    globalThis.window = fakeWindow;
    globalThis.document = fakeDocument;
    const controller = new InputController();
    // Disposal has to happen while the fake window is still installed, so it is
    // registered first — after-hooks run in registration order.
    t.after(() => {
        controller.dispose();
        globalThis.window = previousWindow;
        globalThis.document = previousDocument;
    });

    // core.ui and core.console register these; bind them the same way here.
    controller.bind('KeyM', 'toggleSpaceMap');
    controller.bind('Backquote', 'toggleConsole');
    const fired = [];
    controller.on('toggleSpaceMap', () => fired.push('toggleSpaceMap'));
    controller.on('toggleConsole', () => fired.push('toggleConsole'));

    // Exactly what the preload dispatches, while the guest still holds focus.
    const chord = { code: 'KeyM', key: 'm', ctrlKey: true, shiftKey: true, target: body };
    fakeWindow.dispatch('keydown', chord);
    assert.deepEqual(fired, [], 'a focused panel suppresses the replay');

    // After the blur, focus is on the document and the same event lands.
    fakeDocument.activeElement = body;
    fakeWindow.dispatch('keydown', chord);
    assert.deepEqual(fired, ['toggleSpaceMap']);

    // Bindings resolve from `event.code` alone and never inspect modifiers,
    // which is exactly why this chord is a subset of the existing keymap rather
    // than a second one that could drift from it.
    fakeWindow.dispatch('keydown', { code: 'Backquote', key: '~', ctrlKey: true, shiftKey: true, target: body });
    assert.deepEqual(fired, ['toggleSpaceMap', 'toggleConsole']);

    // The paired keyup is what keeps held movement state clean: a forwarded
    // keydown alone on a movement code would leave the avatar walking.
    fakeWindow.dispatch('keydown', { code: 'KeyW', key: 'w', ctrlKey: true, shiftKey: true, target: body });
    assert.equal(controller.keys.forward, true);
    fakeWindow.dispatch('keyup', { code: 'KeyW', key: 'w', ctrlKey: true, shiftKey: true, target: body });
    assert.equal(controller.keys.forward, false);
});

test('macOS DevTools does not also open Inventory; plain keys, launchers and panel forwarding still work', (t) => {
    const previousWindow = globalThis.window, previousDocument = globalThis.document;
    const fakeWindow = new FakeWindow(), body = target('BODY');
    globalThis.window = fakeWindow; globalThis.document = { activeElement: body };
    const controller = new InputController();
    t.after(() => { controller.dispose(); globalThis.window = previousWindow; globalThis.document = previousDocument; });
    controller.bind('KeyI', 'toggleInventory');
    let toggles = 0, prevented = 0;
    controller.on('toggleInventory', () => toggles++);
    fakeWindow.dispatch('keydown', { code: 'KeyI', metaKey: true, altKey: true, target: body,
        preventDefault() { prevented++; } });
    assert.equal(toggles, 0, 'Command+Option+I belongs to DevTools');
    assert.equal(controller.heldKeys.has('toggleInventory'), false);
    assert.equal(prevented, 0, 'the native accelerator must still reach Electron');
    for (const modifiers of [{}, { ctrlKey: true, shiftKey: true }, { metaKey: true, shiftKey: true }]) {
        fakeWindow.dispatch('keydown', { code: 'KeyI', ...modifiers, target: body });
        fakeWindow.dispatch('keyup', { code: 'KeyI', ...modifiers, target: body });
    }
    assert.equal(toggles, 3, 'plain I and the documented panel chords remain available');
    controller.triggerAction('toggleInventory'); assert.equal(toggles, 4, 'the widget uses the same action without a keyboard event');
    assert.equal(controller.heldKeys.has('toggleInventory'), false);
});

test('a release stopped below the window still ends the press', (t) => {
    // The world context menu and the Objects list both stop keyup propagation
    // at the document/root to shield their own keystrokes, and the menu
    // focuses its first item when it opens. Releasing W over that focused
    // item used to strand the avatar walking forward until the next full W
    // press: the release only ever reached the window's bubble phase, which
    // is exactly the leg those shields cut off. Releases are observed in the
    // capture phase now, which no deeper stopPropagation can reach.
    const previousWindow = globalThis.window;
    const previousDocument = globalThis.document;
    const fakeWindow = new FakeWindow();
    const body = target('BODY');
    globalThis.window = fakeWindow;
    globalThis.document = { activeElement: body };
    let controller = null;
    t.after(() => {
        controller?.dispose();
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    });

    controller = new InputController();
    const menuItem = target('DIV', { closest: { role: 'menuitem' } });

    fakeWindow.dispatch('keydown', { code: 'KeyW', target: body });
    assert.equal(controller.keys.forward, true);
    fakeWindow.dispatchStoppedBelowWindow('keyup', { code: 'KeyW', target: menuItem });
    assert.equal(controller.keys.forward, false,
        'a keyup swallowed by a focused menu still stops movement');

    // Right-button releases follow the same rule, or a swallowed mouseup
    // leaves the camera in drag-look with no button down.
    fakeWindow.dispatch('mousedown', { button: 2 });
    assert.equal(controller.isRightMouseDown, true);
    fakeWindow.dispatchStoppedBelowWindow('mouseup', { button: 2 });
    assert.equal(controller.isRightMouseDown, false);
});

test('focus entering a guest document ends presses whose releases can never arrive', (t) => {
    // Once a browser panel (or any embedded browsing context) takes focus,
    // Chromium delivers the eventual keyup/mouseup to the guest document —
    // never to this window — and window blur does not fire because the OS
    // window keeps focus. The focus transition itself is the last moment the
    // presses can be ended.
    const previousWindow = globalThis.window;
    const previousDocument = globalThis.document;
    const fakeWindow = new FakeWindow();
    const body = target('BODY');
    globalThis.window = fakeWindow;
    globalThis.document = { activeElement: body };
    let controller = null;
    t.after(() => {
        controller?.dispose();
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    });

    controller = new InputController();
    controller.registerAction('pushToTalk', { owner: 'core.voice' });
    controller.addBinding('KeyV', 'pushToTalk');
    const releases = [];
    controller.onRelease('pushToTalk', () => releases.push('up'));

    // Keyboard movement, a hold-to-talk press, and a right-drag all in flight.
    fakeWindow.dispatch('keydown', { code: 'KeyW', target: body });
    fakeWindow.dispatch('keydown', { code: 'KeyV', target: body });
    fakeWindow.dispatch('mousedown', { button: 2 });
    controller.mouseDelta = { x: 3, y: 8 };

    // Same-document controls keep their keyups deliverable to this window,
    // so focus reaching one releases nothing.
    fakeWindow.dispatch('focusin', { target: target('BUTTON') });
    assert.equal(controller.keys.forward, true);
    assert.deepEqual(releases, []);

    // The panel's shadow host is what actually receives focus for Grid's own
    // panels; the guest owns the keyboard from here on.
    const panelHost = target('DIV', { attributes: { 'data-grid-browser-host': 'grid-browser-1' } });
    fakeWindow.dispatch('focusin', { target: panelHost });
    assert.equal(controller.keys.forward, false);
    assert.deepEqual(releases, ['up'], 'hold-to-talk observes the forced release');
    assert.equal(controller.isRightMouseDown, false);
    assert.deepEqual(controller.mouseDelta, { x: 0, y: 0 });

    // A light-DOM <webview> and an iframe steal the keyboard the same way.
    fakeWindow.dispatch('keydown', { code: 'KeyW', target: body });
    fakeWindow.dispatch('focusin', { target: target('WEBVIEW') });
    assert.equal(controller.keys.forward, false);
    fakeWindow.dispatch('keydown', { code: 'KeyW', target: body });
    fakeWindow.dispatch('focusin', { target: target('IFRAME') });
    assert.equal(controller.keys.forward, false);

    // A touch hold survives: its end events target the touched element, so
    // the joystick keeps driving while a panel is focused.
    controller.setActionState('forward', true);
    fakeWindow.dispatch('focusin', { target: panelHost });
    assert.equal(controller.keys.forward, true);
    controller.setActionState('forward', false);
    assert.equal(controller.keys.forward, false);
});

test('InputController suppresses world actions in interactive UI and always releases held state', (t) => {
    const previousWindow = globalThis.window;
    const previousDocument = globalThis.document;
    const fakeWindow = new FakeWindow();
    const body = target('BODY');
    const button = target('BUTTON');
    const input = target('INPUT');
    const documentStub = { activeElement: body };
    globalThis.window = fakeWindow;
    globalThis.document = documentStub;
    t.after(() => {
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    });

    const controller = new InputController();
    let upPresses = 0;
    let menuPresses = 0;
    const suppressed = [];
    const observeSuppressed = (detail) => suppressed.push(detail);
    controller.on('up', () => { upPresses++; });
    controller.bind('Escape', 'toggleMainMenu');
    controller.on('toggleMainMenu', () => { menuPresses++; });
    controller.onSuppressedKeyDown(observeSuppressed);

    controller.onKeyDown({ code: 'Space', target: button, repeat: false });
    assert.equal(controller.keys.up, false);
    assert.equal(upPresses, 0);

    controller.onKeyDown({ code: 'Escape', target: button, repeat: false });
    assert.equal(menuPresses, 1, 'window shortcuts remain available after clicking a button');

    documentStub.activeElement = input;
    controller.onKeyDown({ code: 'Space', target: body, repeat: false });
    assert.equal(controller.keys.up, false);
    assert.equal(upPresses, 0);

    documentStub.activeElement = body;
    controller.onKeyDown({
        code: 'Space', target: body, repeat: false, defaultPrevented: true
    });
    controller.onKeyDown({
        code: 'Space', target: body, repeat: false, isComposing: true
    });
    assert.equal(upPresses, 0);
    assert.equal(suppressed.length, 4);
    assert.ok(suppressed.every(({ action }) => action === 'up'));

    const captured = controller.captureState();
    controller.offSuppressedKeyDown(observeSuppressed);
    assert.equal(controller.suppressedKeyDownListeners.size, 0);
    controller.restoreState(captured);
    assert.equal(controller.suppressedKeyDownListeners.size, 1,
        'suppressed observers survive core.input hot reload snapshots');

    controller.onKeyDown({ code: 'Space', target: body, repeat: false });
    assert.equal(controller.keys.up, true);
    assert.equal(upPresses, 1);

    // Releasing after focus moves into a control must still stop movement.
    documentStub.activeElement = button;
    controller.onKeyUp({ code: 'Space', target: button });
    assert.equal(controller.keys.up, false);

    documentStub.activeElement = body;
    controller.onKeyDown({ code: 'Space', target: body, repeat: false });
    controller.isRightMouseDown = true;
    controller.mouseDelta = { x: 12, y: -4 };
    fakeWindow.dispatch('blur');
    assert.equal(controller.keys.up, false);
    assert.equal(controller.isRightMouseDown, false);
    assert.deepEqual(controller.mouseDelta, { x: 0, y: 0 });

    assert.ok(fakeWindow.listenerCount() > 0);
    controller.dispose();
    assert.equal(fakeWindow.listenerCount(), 0);
});


test('undo/redo and modified Z chords do not hold the crouch/down action', t => {
    const oldWindow = globalThis.window; globalThis.window = new FakeWindow();
    const input = new InputController();
    t.after(() => { input.dispose(); globalThis.window = oldWindow; });
    for (const modifier of ['ctrlKey', 'metaKey', 'altKey']) {
        input.onKeyDown({ code: 'KeyZ', [modifier]: true });
        assert.equal(input.keys.down, false);
    }
    input.onKeyDown({ code: 'KeyZ', target: target('INPUT') });
    assert.equal(input.keys.down, false);
    input.onKeyDown({ code: 'KeyZ' }); assert.equal(input.keys.down, true);
    input.onKeyUp({ code: 'KeyZ' }); assert.equal(input.keys.down, false);
});

test('flight separates keyboard rolls from arrow yaw and strafing in both default layouts', (t) => {
    const prev = globalThis.window;
    globalThis.window = new FakeWindow();
    const controller = new InputController();
    t.after(() => {
        controller.dispose();
        if (prev === undefined) delete globalThis.window;
        else globalThis.window = prev;
    });
    for (const directional of [true, false]) {
        controller.setDirectionalMovement(directional);
        for (const code of ['KeyQ', 'KeyD']) controller.onKeyDown({ code });
        assert.deepEqual(controller.getFlightControls(), {
            rotateLeft: false, rotateRight: false, rollLeft: true, rollRight: false, strafe: 1
        });
        controller.onKeyDown({ code: 'ArrowLeft' });
        assert.equal(controller.getFlightControls().rotateLeft, true);
    }
    controller.setDirectionalMovement(true);
    controller.applySavedBindings({ KeyQ: 'left', KeyJ: 'rotateLeft' });
    controller.onKeyDown({ code: 'KeyQ' });
    assert.equal(controller.getFlightControls().rollLeft, false);
    assert.equal(controller.getFlightControls().strafe, -1);
});

test('saved Q/E turn assignments remain yaw controls during directed flight', (t) => {
    const previous = globalThis.window;
    globalThis.window = new FakeWindow();
    const controller = new InputController();
    t.after(() => {
        controller.dispose();
        if (previous === undefined) delete globalThis.window;
        else globalThis.window = previous;
    });
    controller.applySavedBindings({ KeyQ: 'rotateLeft', KeyE: 'rotateRight' });
    for (const directional of [true, false]) {
        controller.setDirectionalMovement(directional);
        for (const code of ['KeyQ', 'KeyE']) {
            controller.onKeyDown({ code });
            assert.deepEqual(controller.getFlightControls(), {
                rotateLeft: code === 'KeyQ', rotateRight: code === 'KeyE',
                rollLeft: false, rollRight: false, strafe: 0
            });
            controller.onKeyUp({ code });
        }
    }
});
