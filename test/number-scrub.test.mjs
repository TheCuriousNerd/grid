// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';

import { ComponentEditor } from '../src/modules/core/ui/ComponentEditor.js';
import { enableNumberScrub, scrubValue } from '../src/modules/core/ui/NumberScrub.js';

/** Just enough of a window, document, and number field to drag one. */
function field({ value = '1', min = '', max = '', step = '', options } = {}) {
    const listeners = () => {
        const map = new Map();
        return {
            addEventListener: (type, fn) => map.set(type, [...(map.get(type) || []), fn]),
            removeEventListener: (type, fn) => map.set(type, (map.get(type) || []).filter((entry) => entry !== fn)),
            fire: (type, event = {}) => {
                const full = { type, preventDefault() {}, stopPropagation() {}, ...event };
                for (const fn of map.get(type) || []) fn(full);
            },
            count: () => [...map.values()].flat().length
        };
    };
    const view = { ...listeners(), Event: class { constructor(type) { this.type = type; } } };
    const classes = new Set();
    const doc = {
        defaultView: view,
        activeElement: null,
        documentElement: { classList: { add: (name) => classes.add(name), remove: (name) => classes.delete(name) } }
    };
    const events = [];
    const input = {
        ...listeners(), value, min, max, step, title: '', disabled: false, readOnly: false, ownerDocument: doc,
        focus() { doc.activeElement = input; },
        select() { input.selected = true; },
        dispatchEvent(event) { events.push(`${event.type}:${input.value}`); input.fire(event.type); }
    };
    enableNumberScrub(input, options);
    const press = (extra = {}) =>
        input.fire('pointerdown', { button: 0, isPrimary: true, pointerId: 1, pointerType: 'mouse', clientX: 100, ...extra });
    const move = (clientX, extra = {}) => view.fire('pointermove', { pointerId: 1, clientX, ...extra });
    const release = (clientX) => view.fire('pointerup', { pointerId: 1, clientX });
    return { input, doc, view, events, press, move, release, classes };
}

test('dragging previews every step and commits once', () => {
    const { input, view, events, press, move, release, classes } = field({ value: '1', step: '0.1' });
    press();
    move(110);
    assert.ok(classes.has('grid-scrubbing'));
    move(160);
    move(210);
    release(210);
    assert.deepEqual(events, ['input:2', 'input:3', 'change:3']);
    assert.equal(input.value, '3');
    assert.equal(view.count(), 0, 'no listeners outlive the drag');
    assert.equal(classes.size, 0);
});

test('a drag stops when its field leaves the page', () => {
    for (const end of ['move', 'release', 'escape']) {
        const { input, view, events, press, move, release, classes } = field({ value: '1', step: '0.1' });
        press();
        move(110);
        move(160);
        const before = [...events];
        input.isConnected = false;
        if (end === 'move') move(300);
        else if (end === 'release') release(300);
        else view.fire('keydown', { key: 'Escape' });
        assert.deepEqual(events, before, end);
        assert.equal(view.count(), 0);
        assert.equal(classes.size, 0);
    }
});

test('an edit to a second setting waits for the first one to finish saving', async () => {
    const saved = { width: 1, height: 1 };
    let revision = 1;
    const errors = [];
    const api = {
        getComponents: () => [{ id: 'screen', type: 'screen', properties: { ...saved } }],
        getComponentRevision: () => revision,
        async setComponentProperty(_target, _id, key, value, { expectedRevision } = {}) {
            await new Promise((resolve) => setTimeout(resolve, 10));
            if (expectedRevision !== revision) return false;
            saved[key] = value;
            revision++;
            return true;
        }
    };
    const modules = new Map([['core.components', { api }], ['core.ui', { api: {
        showNotification: (message) => errors.push(message)
    } }]]);
    const editor = new ComponentEditor({ modules: { get: (id) => modules.get(id) || null, emit() {} } }, {
        target: { kind: 'object', id: 'host' }, targetKind: 'object'
    });
    editor.render = () => {};
    const steps = [];
    editor._registerComponentUndo = (before, after) =>
        steps.push([before[0].properties, after[0].properties]);
    editor._components();
    const screen = { id: 'screen' };
    editor._previewProperty(screen, 'width', 5, { final: true });
    editor._previewProperty(screen, 'height', 7);
    editor._previewProperty(screen, 'height', 8, { final: true });
    editor._previewProperty(screen, 'width', 6, { final: true });
    await editor._savingEdit;
    assert.deepEqual(errors, []);
    assert.deepEqual(saved, { width: 6, height: 8 });
    assert.deepEqual(steps, [
        [{ width: 1, height: 1 }, { width: 5, height: 1 }],
        [{ width: 5, height: 1 }, { width: 5, height: 8 }],
        [{ width: 5, height: 8 }, { width: 6, height: 8 }]
    ], 'each setting is its own undo step');
});

test('a press without movement focuses the field for typing', () => {
    const { input, doc, events, press, move, release } = field();
    press();
    move(101);
    release(101);
    assert.equal(doc.activeElement, input);
    assert.equal(input.selected, true);
    assert.deepEqual(events, []);
    press();
    move(200);
    assert.deepEqual(events, [], 'a focused field keeps its text selection');
});

test('drags respect bounds, whole numbers, and disabled fields', () => {
    const bounded = field({ value: '0.5', min: '0', max: '1', step: '0.05' });
    bounded.press(); bounded.move(110); bounded.move(2000); bounded.move(-3000); bounded.release(-3000);
    assert.deepEqual(bounded.events, ['input:1', 'input:0', 'change:0']);

    const whole = field({ value: '4', min: '1', max: '8', step: '1', options: { integer: true } });
    whole.press(); whole.move(110);
    for (let x = 111; x < 200; x += 7) whole.move(x);
    assert.ok(whole.events.every((entry) => Number.isInteger(Number(entry.split(':')[1]))));

    const disabled = field();
    disabled.input.disabled = true;
    disabled.press(); disabled.move(200); disabled.release(200);
    assert.deepEqual(disabled.events, []);
});

test('Escape and a cancelled touch put the starting value back', () => {
    for (const end of [
        ({ view }) => view.fire('keydown', { key: 'Escape' }),
        ({ view }) => view.fire('pointercancel', { pointerId: 1 })
    ]) {
        const drag = field({ value: '2' });
        drag.press(); drag.move(110); drag.move(200);
        assert.notEqual(drag.input.value, '2');
        end(drag);
        assert.equal(drag.input.value, '2');
        assert.equal(drag.events.at(-1), 'change:2');
        drag.move(300);
        assert.equal(drag.input.value, '2');
    }
});

test('Shift is finer, Ctrl snaps, and changing modifiers never jumps', () => {
    const { input, press, move } = field({ value: '1', step: '0.1' });
    press(); move(110); move(160);
    assert.equal(input.value, '2');
    move(160, { shiftKey: true });
    assert.equal(input.value, '2');
    move(210, { shiftKey: true });
    assert.equal(input.value, '2.1');
    assert.equal(scrubValue(1.03, 7, { step: 0.5, snap: true }), 1.5);
    assert.equal(scrubValue(0, 90, { step: 15, speed: 0.5, snap: true }), 45);
    assert.equal(scrubValue(0, 3, { step: 15, speed: 0.5, quantum: 1 }), 2);
});

test('rounding keeps the precision of the step and never leaves the bounds', () => {
    assert.equal(scrubValue(100.25, 0, { min: 0, max: 10000, step: 0.25 }), 100.25);
    assert.equal(scrubValue(0, 1, { step: 0.125, snap: true, speed: 0.125 }), 0.125);
    assert.equal(scrubValue(0.001, -50, { min: 0.001, max: 1, step: 0.05 }), 0.001);
    assert.equal(scrubValue(0.9, 500, { min: 0, max: 0.999, step: 0.05 }), 0.999);
});

test('speed suits the size of the value and never leaves float noise', () => {
    assert.equal(scrubValue(0, 300, { min: 0, max: 1, step: 0.05 }), 1, '300 px covers a 0 to 1 range');
    assert.equal(scrubValue(1, 100, { min: 0.0001, max: 1e6, step: 0.1 }), 3);
    assert.equal(scrubValue(500, 100, { min: 0, max: 1e6, step: 0.1 }), 1000);
    assert.equal(scrubValue(96, -7, { min: 8, max: 256, step: 1 }), 90, 'whole-step fields stay whole');
    for (let pixels = -200; pixels <= 200; pixels++) {
        const text = String(scrubValue(1.1, pixels, { step: 0.1 }));
        assert.ok(text.length <= 5, text);
    }
});
