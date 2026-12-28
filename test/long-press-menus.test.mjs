// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';

import CoreInput from '../src/modules/core/input/index.js';
import { LongPressMenus } from '../src/modules/core/input/LongPressMenus.js';
import { LONG_PRESS_MS } from '../src/modules/core/input/TouchControls.js';

// Just enough DOM to give events a real capture and bubble path, because the
// order in which listeners see an event is most of what is being tested.
class Node {
    constructor(tagName, attributes = {}) {
        this.tagName = tagName.toUpperCase();
        this.nodeType = 1;
        this.attributes = { ...attributes };
        this.children = [];
        this.parent = null;
        this.listeners = [];
        this.isConnected = true;
        this.type = attributes.type;
        const classes = new Set();
        this.classList = {
            add: (name) => classes.add(name),
            remove: (name) => classes.delete(name),
            contains: (name) => classes.has(name)
        };
    }
    append(child) { child.parent = this; this.children.push(child); return child; }
    appendChild(child) { return this.append(child); }
    remove() {
        if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this);
        this.parent = null;
        this.isConnected = false;
    }
    getAttribute(name) { return this.attributes[name] ?? null; }
    contains(other) {
        for (let node = other; node; node = node.parent) if (node === this) return true;
        return false;
    }
    matches(selector) {
        const attribute = /^\[([\w-]+)(?:="([^"]*)")?\]$/.exec(selector);
        if (!attribute) return this.tagName === selector.toUpperCase();
        const value = this.getAttribute(attribute[1]);
        return attribute[2] === undefined ? value !== null : value === attribute[2];
    }
    closest(selectors) {
        const list = selectors.split(',').map((s) => s.trim());
        for (let node = this; node?.matches; node = node.parent) {
            if (list.some((s) => node.matches(s))) return node;
        }
        return null;
    }
    addEventListener(type, fn, options) {
        const capture = typeof options === 'boolean' ? options : !!options?.capture;
        if (this.listeners.some((l) => l.type === type && l.fn === fn && l.capture === capture)) return;
        this.listeners.push({ type, fn, capture, passive: options?.passive });
    }
    removeEventListener(type, fn, options) {
        const capture = typeof options === 'boolean' ? options : !!options?.capture;
        this.listeners = this.listeners.filter(
            (l) => !(l.type === type && l.fn === fn && l.capture === capture));
    }
    dispatchEvent(event) { return dispatch(this, event); }
}

function makeEvent(type, init = {}) {
    const event = {
        isTrusted: true, cancelable: true, bubbles: true, detail: 1, ...init, type,
        defaultPrevented: false, stopped: false, halted: false,
        preventDefault() { if (event.cancelable) event.defaultPrevented = true; },
        stopPropagation() { event.stopped = true; },
        stopImmediatePropagation() { event.stopped = true; event.halted = true; }
    };
    return event;
}

function dispatch(target, event) {
    event.target ??= target;
    const path = [];
    for (let node = target; node; node = node.parent) path.push(node);
    const run = (node, capture) => {
        for (const listener of [...node.listeners]) {
            if (event.halted) return;
            if (listener.type !== event.type) continue;
            if (node !== target && listener.capture !== capture) continue;
            if (node === target && listener.capture !== capture) continue;
            listener.fn(event);
        }
    };
    for (const node of [...path].reverse()) {
        if (event.stopped) break;
        run(node, true);
    }
    for (const node of event.bubbles ? path : [target]) {
        if (event.stopped) break;
        run(node, false);
    }
    return !event.defaultPrevented;
}

function setup(options = {}) {
    const view = new Node('window');
    const document = view.append(new Node('document'));
    delete document.matches;
    document.documentElement = document.append(new Node('html'));
    document.head = document.documentElement.append(new Node('head'));
    document.body = document.documentElement.append(new Node('body'));
    document.createElement = (tag) => new Node(tag);
    document.elementFromPoint = () => options.underFinger?.() ?? null;
    document.getSelection = () => options.selection ?? null;
    const vibrations = [];
    view.navigator = { vibrate: (ms) => vibrations.push(ms) };

    let clock = 0;
    let nextId = 1;
    const timers = new Map();
    const advance = (ms) => {
        const until = clock + ms;
        for (;;) {
            const due = [...timers].filter(([, t]) => t.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
            if (!due) break;
            timers.delete(due[0]);
            clock = due[1].at;
            due[1].fn();
        }
        clock = until;
    };

    // InputController prevents the browser menu for every right click here.
    view.addEventListener('contextmenu', (event) => event.preventDefault());

    const canvas = document.body.append(new Node('canvas'));
    const carried = [];
    const longPress = new LongPressMenus({
        documentRef: document,
        view,
        resolveCanvas: () => canvas,
        onCarry: () => carried.push(true),
        createEvent: (kind, type, init) => makeEvent(type, { ...init, kind, isTrusted: false }),
        setTimeoutFn: (fn, ms) => { timers.set(nextId, { fn, at: clock + ms }); return nextId++; },
        clearTimeoutFn: (id) => timers.delete(id)
    });
    longPress.enable();

    const touch = (type, target, x = 100, y = 100, { id = 1, others = [], ...rest } = {}) => {
        const point = { identifier: id, clientX: x, clientY: y, target };
        const down = type === 'touchstart' || type === 'touchmove';
        const event = makeEvent(type, {
            touches: down ? [...others, point] : others, changedTouches: [point], ...rest
        });
        dispatch(target, event);
        return event;
    };
    const pointer = (type, target, init = {}) => {
        const event = makeEvent(type, { pointerId: 7, pointerType: 'touch', ...init });
        dispatch(target, event);
        return event;
    };
    const send = (type, target, init = {}) => {
        const event = makeEvent(type, init);
        dispatch(target, event);
        return event;
    };
    const press = (target, x, y) => {
        pointer('pointerdown', target);
        touch('touchstart', target, x, y);
    };
    // An element whose menu opens the way every Grid window opens one.
    const withMenu = (node, parent = document.body) => {
        const opened = [];
        node.addEventListener('contextmenu', (event) => {
            event.preventDefault();
            opened.push({ x: event.clientX, y: event.clientY, button: event.button, target: event.target });
        });
        parent.append(node);
        return opened;
    };
    const heard = (node, ...types) => {
        const seen = [];
        for (const type of types) node.addEventListener(type, () => seen.push(type));
        return seen;
    };
    const held = () => document.documentElement.classList.contains('grid-long-press-held');
    return {
        view, document, canvas, longPress, advance, timers, touch, pointer, send, press,
        withMenu, heard, held, vibrations, carried
    };
}

test('a still press opens the menu once, at the finger, before release', () => {
    const h = setup();
    const card = new Node('div');
    const label = new Node('span');
    const opened = h.withMenu(card);
    card.append(label);

    h.press(label, 40, 60);
    h.advance(LONG_PRESS_MS - 1);
    assert.deepEqual(opened, [], 'not before the hold is long enough');
    h.advance(1);
    assert.deepEqual(opened, [{ x: 40, y: 60, button: 2, target: label }]);
    assert.deepEqual(h.vibrations, [20]);
    h.advance(5000);
    assert.equal(opened.length, 1, 'holding on does not open it again');
});

test('natural finger jitter still counts as a still press', () => {
    const h = setup();
    const row = new Node('div');
    const opened = h.withMenu(row);
    h.press(row, 100, 100);
    h.touch('touchmove', row, 106, 104);
    h.advance(LONG_PRESS_MS);
    assert.equal(opened.length, 1);
});

test('movement, early release, cancellation, blur and page exit end the press', () => {
    for (const [name, act] of Object.entries({
        movement: (h, row) => h.touch('touchmove', row, 100, 120),
        release: (h, row) => h.touch('touchend', row),
        touchcancel: (h, row) => h.touch('touchcancel', row),
        blur: (h) => h.send('blur', h.view),
        pagehide: (h) => h.send('pagehide', h.view)
    })) {
        const h = setup();
        const row = new Node('div');
        const opened = h.withMenu(row);
        h.press(row);
        h.advance(300);
        act(h, row);
        h.advance(5000);
        assert.deepEqual(opened, [], name);
        assert.equal(h.timers.size, 0, `${name} leaves no timer`);
    }
});

test('scrolling the pressed list cancels; another area scrolling does not', () => {
    for (const [own, expected] of [[true, 0], [false, 1]]) {
        const h = setup();
        const list = h.document.body.append(new Node('div'));
        const log = h.document.body.append(new Node('div'));
        const row = new Node('div');
        const opened = h.withMenu(row, list);
        h.press(row);
        h.advance(200);
        h.send('scroll', own ? list : log, { bubbles: false });
        h.advance(1000);
        assert.equal(opened.length, expected);
    }
});

test('a second finger cancels, on the same element or anywhere else', () => {
    for (const elsewhere of [false, true]) {
        const h = setup();
        const row = new Node('div');
        const opened = h.withMenu(row);
        h.press(row);
        h.advance(200);
        h.touch('touchstart', elsewhere ? h.canvas : row, 200, 200, {
            id: 2, others: [{ identifier: 1, clientX: 100, clientY: 100 }]
        });
        h.advance(5000);
        assert.deepEqual(opened, []);
    }
});

test('a pen or mouse going down cancels a waiting press, as a second finger does', () => {
    for (const pointerType of ['pen', 'mouse']) {
        const h = setup();
        const row = new Node('div');
        const opened = h.withMenu(row);
        const button = h.document.body.append(new Node('button'));
        const seen = h.heard(button, 'click');
        h.press(row);
        h.advance(300);
        h.pointer('pointerdown', button, { pointerId: 8, pointerType, clientX: 300, clientY: 300 });
        h.advance(5000);
        h.send('click', button, { pointerId: 8, pointerType, clientX: 300, clientY: 300 });
        assert.deepEqual(opened, [], pointerType);
        assert.deepEqual(seen, ['click']);
    }
});

test('the release after a menu does not click, dismiss or select anything', () => {
    const h = setup();
    const row = new Node('button');
    const opened = h.withMenu(row);
    const seen = h.heard(row, 'pointerup', 'mousedown', 'mouseup', 'click', 'selectstart');
    h.press(row);
    h.advance(LONG_PRESS_MS);
    assert.equal(opened.length, 1);
    assert.equal(h.held(), true, 'text is unselectable while the finger rests');

    h.pointer('pointerup', row);
    assert.equal(h.touch('touchend', row).defaultPrevented, true);
    for (const type of ['mousedown', 'mouseup', 'click', 'selectstart']) {
        assert.equal(h.send(type, row).defaultPrevented, true, type);
    }
    assert.deepEqual(seen, []);

    // The menu itself is then used normally: a new touch is a new gesture.
    h.press(row, 10, 10);
    assert.equal(h.held(), false);
    h.touch('touchend', row, 10, 10);
    h.send('click', row);
    assert.deepEqual(seen, ['click']);
});

test('leftovers stop being swallowed once the press has settled', () => {
    const h = setup();
    const row = new Node('button');
    h.withMenu(row);
    const seen = h.heard(row, 'click');
    h.press(row);
    h.advance(LONG_PRESS_MS);
    h.touch('touchend', row);
    h.advance(1000);
    assert.equal(h.held(), false);
    h.send('click', row);
    assert.deepEqual(seen, ['click']);
});

test('a mouse, a keyboard click and a scripted click are never leftovers', () => {
    const h = setup();
    const row = new Node('button');
    h.withMenu(row);
    const seen = h.heard(row, 'click');
    h.press(row);
    h.advance(LONG_PRESS_MS);
    h.touch('touchend', row);
    h.send('click', row, { detail: 0 });
    h.send('click', row, { isTrusted: false });
    h.pointer('pointerdown', row, { pointerType: 'mouse', pointerId: 1 });
    h.send('click', row);
    assert.equal(seen.length, 3);
});

// A finger rests on a row whose menu has opened, at 100,100.
function resting(attributes) {
    const h = setup();
    const row = new Node('div', attributes);
    const opened = h.withMenu(row);
    h.pointer('pointerdown', row, { clientX: 100, clientY: 100 });
    h.touch('touchstart', row);
    h.advance(LONG_PRESS_MS);
    assert.equal(opened.length, 1);
    const first = [{ identifier: 1, clientX: 100, clientY: 100 }];
    const item = h.document.body.append(new Node('button'));
    // Another pointer goes down on the item: a finger unless told otherwise.
    const another = (init = {}) => {
        h.pointer('pointerdown', item, { pointerId: 8, clientX: 300, clientY: 300, ...init });
        if (!init.pointerType) h.touch('touchstart', item, 300, 300, { id: 2, others: first });
    };
    return { h, row, item, opened, first, another };
}

const FOLLOW_UPS = ['mousedown', 'mouseup', 'click', 'contextmenu', 'dragstart', 'selectstart'];
// What each event carries: only click and contextmenu can name their pointer,
// and selectstart has no position either.
const followUp = (type, x, y, pointer = {}) => ({
    ...(type === 'selectstart' ? {} : { clientX: x, clientY: y }),
    ...(type === 'click' || type === 'contextmenu' ? pointer : {})
});

test('another finger, pen or mouse works while the first finger still rests', () => {
    for (const init of [{}, { pointerType: 'pen' }, { pointerType: 'mouse', pointerId: 1 }]) {
        for (const draggable of [undefined, 'true']) {
            const { h, item, another } = resting({ draggable });
            const seen = h.heard(item, ...FOLLOW_UPS);
            another(init);
            for (const type of FOLLOW_UPS) {
                const event = h.send(type, item, followUp(type, 300, 300, { pointerId: 8, pointerType: 'touch', ...init }));
                // The harness prevents every contextmenu at the window, as Grid does.
                assert.equal(event.defaultPrevented, type === 'contextmenu', type);
            }
            assert.deepEqual(seen, FOLLOW_UPS, JSON.stringify({ init, draggable }));
            assert.equal(h.held(), true, 'the first press goes on');
            h.advance(5000);
        }
    }
});

test('an event with a missing or unknown pointer id belongs to the nearest pointer', () => {
    for (const pointer of [{}, { pointerId: -1, pointerType: '' }, { pointerId: 1, pointerType: 'pen' }]) {
        const { h, row, item, opened, another } = resting();
        const seen = h.heard(item, 'click', 'contextmenu');
        const own = h.heard(row, 'click');
        another();
        h.send('contextmenu', item, followUp('contextmenu', 298, 303, pointer));
        h.send('click', item, followUp('click', 298, 303, pointer));
        assert.deepEqual(seen, ['contextmenu', 'click']);
        h.send('contextmenu', row, followUp('contextmenu', 102, 99, pointer));
        assert.equal(h.send('click', row, followUp('click', 102, 99, pointer)).defaultPrevented, true);
        assert.deepEqual(own, []);
        assert.equal(opened.length, 1);
    }
});

test('a second pointer does not free the first press from its own leftovers', () => {
    const { h, row, opened, another } = resting();
    const seen = h.heard(row, 'pointerup', 'mousedown', 'mouseup', 'click', 'selectstart');
    another();
    h.touch('touchend', row, 100, 100, { others: [{ identifier: 2, clientX: 300, clientY: 300 }] });
    h.pointer('pointerup', row);
    for (const type of FOLLOW_UPS) {
        const event = h.send(type, row, followUp(type, 100, 100, { pointerId: 7, pointerType: 'touch' }));
        assert.equal(event.defaultPrevented, true, type);
    }
    assert.deepEqual(seen, []);
    assert.equal(opened.length, 1, 'Chrome on Windows sends contextmenu on release');
});

test('a second finger still down when the first lifts can finish its tap', () => {
    const { h, row, item, another } = resting();
    const seen = h.heard(item, 'pointerup', 'mousedown', 'mouseup', 'click');
    another();
    h.touch('touchend', row, 100, 100, { others: [{ identifier: 2, clientX: 300, clientY: 300 }] });
    h.pointer('pointerup', item, { pointerId: 8 });
    assert.equal(h.touch('touchend', item, 300, 300, { id: 2 }).defaultPrevented, false);
    for (const type of ['mousedown', 'mouseup', 'click']) {
        h.send(type, item, followUp(type, 300, 300, { pointerId: 8, pointerType: 'touch' }));
    }
    assert.deepEqual(seen, ['pointerup', 'mousedown', 'mouseup', 'click']);
    h.advance(1000);
    assert.equal(h.held(), false);
    assert.equal(h.timers.size, 0);
});

test('a second finger never starts a long press of its own', () => {
    for (const liftFirst of [false, true]) {
        const { h, row, first } = resting();
        const pane = new Node('div');
        const opened = h.withMenu(pane);
        h.pointer('pointerdown', pane, { pointerId: 8, clientX: 300, clientY: 300 });
        h.touch('touchstart', pane, 300, 300, { id: 2, others: first });
        if (liftFirst) h.touch('touchend', row, 100, 100, { others: [{ identifier: 2, clientX: 300, clientY: 300 }] });
        h.advance(5000);
        assert.deepEqual(opened, []);
    }
});

test('a second pointer does not stop a draggable row from being carried off', () => {
    const { h, row, another } = resting({ draggable: 'true' });
    another();
    const down = h.send('mousedown', row, followUp('mousedown', 100, 100));
    assert.equal(down.defaultPrevented, false);
    assert.equal(h.send('dragstart', row, followUp('dragstart', 100, 100)).defaultPrevented, false);
    h.touch('touchcancel', row, 100, 100, { cancelable: false });
    assert.equal(h.carried.length, 1);
});

test('another pointer dragging something is not mistaken for the held row lifting', () => {
    const { h, row, item, another } = resting({ draggable: 'true' });
    another({ pointerType: 'mouse', pointerId: 1 });
    h.send('dragstart', item, followUp('dragstart', 300, 300));
    h.touch('touchcancel', row, 100, 100, { cancelable: false });
    assert.equal(h.carried.length, 0, 'the menu stays open');
});

test('a press nobody answers is left completely alone', () => {
    const h = setup();
    const row = h.document.body.append(new Node('button'));
    const seen = h.heard(row, 'pointermove', 'pointerup', 'pointercancel', 'mousedown', 'click');
    h.press(row);
    h.advance(LONG_PRESS_MS + 200);
    assert.equal(h.held(), false);
    assert.deepEqual(h.vibrations, []);
    h.pointer('pointermove', row);
    h.pointer('pointerup', row);
    assert.equal(h.touch('touchend', row).defaultPrevented, false);
    h.send('mousedown', row);
    h.send('click', row);
    assert.deepEqual(seen, ['pointermove', 'pointerup', 'mousedown', 'click']);
});

test('a listener that only stops the event also counts as an answer', () => {
    const h = setup();
    const row = h.document.body.append(new Node('div'));
    row.addEventListener('contextmenu', (event) => event.stopPropagation());
    h.press(row);
    h.advance(LONG_PRESS_MS);
    assert.equal(h.held(), true);
});

test('the browser sending contextmenu itself never opens a second menu', () => {
    // Android Chrome: during the hold, ahead of Grid's own timer.
    const before = setup();
    const row = new Node('div');
    const opened = before.withMenu(row);
    before.press(row);
    before.advance(500);
    before.send('contextmenu', row, { clientX: 1, clientY: 1 });
    before.advance(5000);
    assert.equal(opened.length, 1);

    // Chrome on Windows: when the finger lifts, after Grid's menu is open.
    const after = setup();
    const other = new Node('div');
    const openedAfter = after.withMenu(other);
    after.press(other);
    after.advance(LONG_PRESS_MS);
    after.touch('touchend', other);
    const native = after.send('contextmenu', other);
    assert.equal(openedAfter.length, 1);
    assert.equal(native.defaultPrevented, true, 'and the browser menu stays shut');
});

test('text fields keep the system long press', () => {
    for (const node of [
        new Node('input'), new Node('input', { type: 'text' }), new Node('input', { type: 'range' }),
        new Node('textarea'), new Node('select'), new Node('div', { contenteditable: 'true' })
    ]) {
        const h = setup();
        const pane = new Node('div');
        const opened = h.withMenu(pane);
        pane.append(node);
        h.press(node);
        h.advance(5000);
        assert.deepEqual(opened, [], `${node.tagName} ${JSON.stringify(node.attributes)}`);
        assert.equal(h.timers.size, 0);
    }
});

test('controls that hold no text still open menus', () => {
    for (const node of [
        new Node('button'), new Node('input', { type: 'checkbox' }),
        new Node('div', { contenteditable: 'false' }),
        new Node('input', { type: 'text', 'data-grid-mobile-keyboard-proxy': 'true' })
    ]) {
        const h = setup();
        const opened = h.withMenu(node);
        h.press(node);
        h.advance(LONG_PRESS_MS);
        assert.equal(opened.length, 1, `${node.tagName} ${JSON.stringify(node.attributes)}`);
    }
});

test('a press on text that is already selected is left to the system', () => {
    const row = new Node('div');
    const h = setup({ selection: { isCollapsed: false, containsNode: (node) => node === row } });
    const opened = h.withMenu(row);
    h.press(row);
    h.advance(5000);
    assert.deepEqual(opened, []);
});

test('the world canvas and opted-out controls are not touched', () => {
    const h = setup();
    const onCanvas = [];
    h.canvas.addEventListener('contextmenu', () => onCanvas.push(true));
    h.press(h.canvas);
    h.advance(5000);
    assert.deepEqual(onCanvas, []);
    h.touch('touchend', h.canvas);

    const widget = new Node('div');
    const opened = h.withMenu(widget);
    const mic = widget.append(new Node('button', { 'data-grid-long-press': 'off' }));
    h.press(mic);
    h.advance(5000);
    assert.deepEqual(opened, []);
});

test('opening the menu ends a drag the same finger had started', () => {
    const h = setup();
    const widget = new Node('button');
    h.withMenu(widget);
    const seen = [];
    for (const type of ['pointermove', 'pointerup', 'pointercancel']) {
        h.view.addEventListener(type, (event) => seen.push([type, event.pointerId]), true);
    }
    h.press(widget);
    h.advance(LONG_PRESS_MS);
    assert.deepEqual(seen, [['pointercancel', 7]]);
    h.pointer('pointermove', widget);
    h.pointer('pointerup', widget);
    assert.equal(seen.length, 1, 'the gesture hears nothing more from that finger');
    h.pointer('pointermove', widget, { pointerId: 8 });
    assert.equal(seen.length, 2, 'another pointer is unaffected');
    assert.equal(h.touch('touchmove', widget, 100, 160).defaultPrevented, true,
        'the resting finger cannot scroll beneath the menu');
});

test('a row replaced during the hold gives its menu to the row now there', () => {
    let current = null;
    const h = setup({ underFinger: () => current });
    const list = h.document.body.append(new Node('div'));
    const old = new Node('div');
    h.withMenu(old, list);
    h.press(old);
    h.advance(200);
    old.remove();
    current = new Node('div');
    const opened = h.withMenu(current, list);
    h.advance(LONG_PRESS_MS);
    assert.equal(opened.length, 1);

    // Touch events keep going to the removed row, outside the document.
    assert.equal(h.touch('touchend', old).defaultPrevented, true);
    h.advance(1000);
    assert.equal(h.held(), false);
    assert.equal(old.listeners.filter((l) => l.type.startsWith('touch')).length, 0);
});

test('releasing on a removed row cancels the press', () => {
    let current = null;
    const h = setup({ underFinger: () => current });
    const old = new Node('div');
    h.withMenu(old);
    h.press(old);
    old.remove();
    current = new Node('div');
    const opened = h.withMenu(current);
    h.touch('touchend', old);
    h.advance(5000);
    assert.deepEqual(opened, []);
});

test('a draggable row can still be carried off after its menu opens', () => {
    const h = setup();
    const row = new Node('div', { draggable: 'true' });
    h.withMenu(row);
    const seen = h.heard(row, 'mousedown', 'dragstart');
    h.press(row);
    h.advance(LONG_PRESS_MS);
    const down = h.send('mousedown', row);
    assert.equal(down.defaultPrevented, false, 'preventing it would cancel the drag');
    assert.deepEqual(seen, [], 'but it must not dismiss the menu');
    assert.equal(h.send('dragstart', row).defaultPrevented, false);
    assert.deepEqual(seen, ['dragstart']);
    assert.equal(h.carried.length, 0);
    h.touch('touchcancel', row, 100, 100, { cancelable: false });
    assert.equal(h.carried.length, 1, 'the menu closes once the row leaves');
});

test('dispose removes every listener, style and timer, mid-press or after', () => {
    for (const wait of [100, LONG_PRESS_MS]) {
        const h = setup();
        const row = new Node('div');
        const opened = h.withMenu(row);
        h.press(row);
        h.advance(wait);
        const before = opened.length;
        h.longPress.dispose();
        h.advance(5000);
        assert.equal(opened.length, before);
        assert.equal(h.timers.size, 0);
        assert.equal(h.held(), false);
        assert.deepEqual(h.document.listeners, []);
        assert.deepEqual(h.view.listeners.map((l) => l.type), ['contextmenu'], 'only the harness is left');
        assert.deepEqual(row.listeners.map((l) => l.type), ['contextmenu']);
        assert.equal(h.document.head.children.length, 0);
    }
});

test('touch listeners can cancel, which WebKit fixes when the touch starts', () => {
    const h = setup();
    const touch = h.document.listeners.filter((l) => l.type.startsWith('touch'));
    assert.equal(touch.length, 4);
    assert.ok(touch.every((l) => l.passive === false && l.capture));
});

test('core.input owns one handler, whatever the touch setting, and reload replaces it', async () => {
    const h = setup();
    h.longPress.dispose();
    const previous = { window: globalThis.window, document: globalThis.document };
    globalThis.window = h.view;
    globalThis.document = h.document;
    h.view.document = h.document;
    try {
        const grid = {
            modules: {
                get: (id) => (id === 'core.storage'
                    ? { api: { get: (key, fallback) => (key === 'touchControls' ? 'off' : fallback), set() {} } }
                    : null),
                on() {}, off() {}, emit() {}
            }
        };
        const count = () => h.document.listeners.filter((l) => l.type === 'touchstart').length;
        const baseline = count();
        let module = { ...CoreInput, api: { ...CoreInput.api } };
        await module.onLoad(grid, {});
        assert.equal(module.longPress.enabled, true);
        const loaded = count();
        assert.equal(h.document.head.children.filter((n) => n.id === 'grid-long-press-styles').length, 1);
        for (let i = 0; i < 2; i++) {
            const state = module.onUnload(grid, { reloading: true });
            assert.equal(module.longPress, null);
            assert.equal(count(), baseline);
            module = { ...CoreInput, api: { ...CoreInput.api } };
            await module.onLoad(grid, { previousState: state });
            assert.equal(count(), loaded, 'a reload does not stack handlers');
        }
        module.onUnload(grid, {});
        assert.equal(count(), baseline);
    } finally {
        for (const key of ['window', 'document']) {
            if (previous[key] === undefined) delete globalThis[key];
            else globalThis[key] = previous[key];
        }
    }
});
