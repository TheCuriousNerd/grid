// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createUICapability } from '../src/core/sandbox/UICapability.js';

class Element {
    constructor(tag) {
        this.tagName = tag;
        this.style = {};
        this.children = [];
        this.listeners = new Map();
        this.attributes = new Map();
        this.textContent = '';
        this.disabled = false;
        this.value = '';
        this.checked = false;
    }
    set innerHTML(value) { throw new Error(`Untrusted HTML sink: ${value}`); }
    setAttribute(key, value) { this.attributes.set(key, value); }
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this.children = children; }
    addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn); }
    dispatch(type, extra = {}) {
        for (const fn of [...(this.listeners.get(type) || [])]) fn({ target: this, isTrusted: true, ...extra });
    }
    focus() { document.activeElement = this; }
}

function harness(t, { panelBudget } = {}) {
    const priorDocument = globalThis.document;
    globalThis.document = { createElement: tag => new Element(tag), activeElement: null };
    t.after(() => { globalThis.document = priorDocument; });
    const windows = [], events = [], adopted = [];
    let current = true;
    let generation = 1;
    let failWindow = false;
    const abort = new AbortController();
    const grid = { modules: { get: id => id === 'core.ui' ? { api: { createWindow(options) {
        if (failWindow) throw new Error('Host window failure');
        const panel = { ...options, generation, closed: false, close() {
            if (panel.closed) return;
            panel.closed = true;
            options.onDispose();
        } };
        windows.push(panel);
        return panel;
    } } } : null } };
    const ctx = { signal: abort.signal, use: fn => adopted.push(fn) };
    const capability = createUICapability({ grid, ctx, moduleId: 'ext.test', panelBudget, isCurrent: () => current,
        emit: (event, data) => events.push({ event, data }) });
    t.after(capability.dispose);
    const run = (op, args) => capability.operations[`ui.form.${op}`].run(args);
    const controls = () => walk(windows.at(-1).content).filter(node => node.attributes.has('data-sandbox-control'));
    return { capability, run, windows, events, controls, abort,
        stale: () => { current = false; }, nextUI: () => { generation++; }, failWindow: () => { failWindow = true; }, adopted };
}

function walk(node) { return [node, ...node.children.flatMap(walk)]; }
const button = (id = 'submit') => ({ type: 'button', id, label: 'Submit' });
const open = (h, controls = [button()]) => h.run('open', { title: 'Form', controls });

test('form capability uses managed host-only DOM, literal text, accessible controls and visible execution mode', t => {
    const h = harness(t);
    const handle = open(h, [
        { type: 'text', text: '<img src=x onerror=alert(1)>\nLine 2' },
        button(),
        { type: 'textInput', id: 'name', label: 'Your name', value: '<script>', maxLength: 20 },
        { type: 'number', id: 'count', label: 'Count', value: 2, min: 0, max: 20, step: 1 },
        { type: 'checkbox', id: 'enabled', label: 'Enabled', value: true },
        { type: 'select', id: 'kind', label: 'Kind', value: 'one', options: [{ value: 'one', label: 'One' }] },
    ]);
    assert.match(handle, /^[a-f0-9-]{36}$/);
    const panel = h.windows[0];
    assert.equal(panel.placeable, false);
    assert.match(panel.title, /^ext\.test · sandbox-v1 · Form$/);
    assert.equal(walk(panel.content).find(node => node.tagName === 'p').textContent, '<img src=x onerror=alert(1)>\nLine 2');
    const fields = walk(panel.content).filter(node => node.tagName === 'label');
    assert.deepEqual(fields.map(label => label.children[0].textContent), ['Your name', 'Count', 'Enabled', 'Kind']);
    assert.ok(fields.every(label => ['input', 'select'].includes(label.children[1].tagName)));
    assert.equal(h.events.length, 0, 'initial content never emits input actions');
    assert.ok(Object.values(h.capability.operations).every(op => op.permission === 'ui.controls'));
});

test('strict form schemas reject unknown keys, HTML/style/URLs, malformed types, duplicate IDs and oversized values before opening', t => {
    const h = harness(t);
    const invalid = [
        [{ type: 'html', text: 'x' }],
        [{ ...button(), html: '<b>x</b>' }],
        [{ ...button(), style: 'position:fixed' }],
        [{ ...button(), url: 'https://example.com' }],
        [button(), button()],
        [{ ...button(), id: '../../victim' }],
        [{ ...button(), label: '' }],
        [{ ...button(), label: 'x\u202ey' }],
        [{ ...button(), disabled: 'false' }],
        [{ type: 'text', text: 'x'.repeat(8193) }],
        [{ type: 'textInput', id: 'x', label: 'X', value: 'x', maxLength: null }],
        [{ type: 'textInput', id: 'x', label: 'X', value: 'x', maxLength: 0 }],
        [{ type: 'textInput', id: 'x', label: 'X', value: 'x'.repeat(2049), maxLength: 2048 }],
        [{ type: 'number', id: 'x', label: 'X', value: NaN }],
        [{ type: 'number', id: 'x', label: 'X', value: 2, min: 3 }],
        [{ type: 'number', id: 'x', label: 'X', value: 2, max: 1 }],
        [{ type: 'number', id: 'x', label: 'X', value: 2, step: 0 }],
        [{ type: 'number', id: 'x', label: 'X', value: 2, min: null }],
        [{ type: 'checkbox', id: 'x', label: 'X', value: 1 }],
        [{ type: 'select', id: 'x', label: 'X', value: 'other', options: [{ value: 'a', label: 'A' }] }],
        [{ type: 'select', id: 'x', label: 'X', value: 'a', options: [{ value: 'a', label: 'A' }, { value: 'a', label: 'A' }] }],
        Array.from({ length: 25 }, (_, i) => button(`id${i}`)),
        [{ type: 'text', text: 'x'.repeat(8192) }, { type: 'text', text: 'x'.repeat(8192) }],
        Array(1),
    ];
    for (const controls of invalid) assert.throws(() => open(h, controls));
    assert.throws(() => h.run('open', { title: 'X', controls: [], caller: 'ext.victim' }), /fields/);
    assert.throws(() => h.run('open', { title: 'x'.repeat(81), controls: [] }), /text/);
    assert.equal(h.windows.length, 0);
});

test('only trusted interactions from declared controls emit sanitized primitive actions', t => {
    const h = harness(t);
    const handle = open(h, [button(), { ...button('disabled'), disabled: true },
        { type: 'textInput', id: 'name', label: 'Name', value: '', maxLength: 5 },
        { type: 'number', id: 'count', label: 'Count', value: 2, min: 0, max: 5 },
        { type: 'checkbox', id: 'enabled', label: 'Enabled', value: false },
        { type: 'select', id: 'kind', label: 'Kind', value: 'a', options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] },
    ]);
    const [submit, disabled, name, count, enabled, kind] = h.controls();
    submit.dispatch('click', { isTrusted: false });
    submit.dispatch('click', { target: disabled });
    disabled.dispatch('click');
    assert.equal(h.events.length, 0);
    submit.dispatch('click');
    name.value = 'ab\u0000\u202ecdef'; name.dispatch('change');
    count.value = ''; count.dispatch('change');
    count.value = 'Infinity'; count.dispatch('change');
    count.value = '6'; count.dispatch('change');
    count.value = '3'; count.dispatch('change');
    enabled.checked = true; enabled.dispatch('change');
    kind.value = 'unknown'; kind.dispatch('change');
    kind.value = 'b'; kind.dispatch('change');
    assert.deepEqual(h.events, [
        { event: 'ui.action', data: { handle, id: 'submit', value: null } },
        { event: 'ui.action', data: { handle, id: 'name', value: 'abcde' } },
        { event: 'ui.action', data: { handle, id: 'count', value: 3 } },
        { event: 'ui.action', data: { handle, id: 'enabled', value: true } },
        { event: 'ui.action', data: { handle, id: 'kind', value: 'b' } },
    ]);
});

test('updates validate atomically, retire detached callbacks, preserve declared focus and replace IDs', t => {
    const h = harness(t);
    const handle = open(h);
    const oldButton = h.controls()[0];
    const detachedListener = [...oldButton.listeners.get('click')][0];
    oldButton.focus();
    assert.throws(() => h.run('update', { handle, controls: [{ ...button(), html: 'bad' }] }));
    oldButton.dispatch('click');
    assert.equal(h.events.length, 1, 'invalid replacement leaves current form usable');
    h.run('update', { handle, controls: [button()] });
    const newButton = h.controls()[0];
    assert.equal(document.activeElement, newButton);
    detachedListener({ isTrusted: true, target: oldButton });
    assert.equal(oldButton.listeners.get('click').size, 0);
    assert.equal(h.events.length, 1, 'retained old callbacks cannot emit after replacement');
    newButton.dispatch('click');
    assert.equal(h.events.length, 2);
    h.run('update', { handle, controls: [button('replacement')] });
    h.controls()[0].dispatch('click');
    assert.equal(h.events.at(-1).data.id, 'replacement');
});

test('random handles are runtime-owned; actual close retires quota and emits ui.closed only once', t => {
    const h = harness(t);
    const a = open(h), b = open(h);
    assert.notEqual(a, b);
    assert.throws(() => open(h), /quota/);
    const other = harness(t);
    assert.throws(() => other.run('close', { handle: a }), /stale/);
    h.windows[0].close();
    h.windows[0].close();
    assert.deepEqual(h.events, [{ event: 'ui.closed', data: { handle: a } }]);
    assert.throws(() => h.run('update', { handle: a, controls: [] }), /stale/);
    const c = open(h);
    assert.notEqual(c, a);
    h.run('close', { handle: b });
    assert.equal(h.events.length, 1, 'explicit API close does not masquerade as a user action');
    assert.throws(() => h.run('close', { handle: b }), /stale/);
    assert.throws(() => h.run('close', { handle: c, id: 'caller' }), /fields/);
});

test('abort, explicit disposal and stale generations close owned windows and suppress all late events', t => {
    for (const stop of ['abort', 'dispose', 'stale']) {
        const h = harness(t);
        const handle = open(h);
        const element = h.controls()[0];
        const late = [...element.listeners.get('click')][0];
        if (stop === 'abort') h.abort.abort();
        else if (stop === 'dispose') h.capability.dispose();
        else h.stale();
        late({ isTrusted: true, target: element });
        assert.equal(h.events.length, 0);
        assert.throws(() => h.run('update', { handle, controls: [] }), /revoked/);
        assert.equal(h.windows[0].closed, true);
        assert.equal(element.listeners.get('click').size, 0);
        h.capability.dispose();
        assert.equal(h.events.length, 0);
    }
});

test('new panels resolve the live core.ui instance and ModuleContext owns cleanup', t => {
    const h = harness(t);
    open(h);
    h.nextUI();
    open(h);
    assert.deepEqual(h.windows.map(window => window.generation), [1, 2]);
    assert.equal(h.adopted.length, 1);
    h.adopted[0]();
    assert.ok(h.windows.every(window => window.closed));
    assert.equal(h.events.length, 0);
});

test('optional shared panel budget reserves before creation and releases exactly once on close, errors and disposal', t => {
    let used = 0;
    const panelBudget = {
        acquire() { if (used >= 2) return false; used++; },
        release() { used--; assert.ok(used >= 0, 'a panel cannot release its lease twice'); },
    };
    const a = harness(t, { panelBudget });
    const b = harness(t, { panelBudget });
    open(a); open(b);
    assert.equal(used, 2);
    assert.throws(() => open(a), /shared panel quota/);
    assert.equal(used, 2);
    b.windows[0].close();
    assert.equal(used, 1);
    open(a);
    assert.equal(used, 2);
    a.capability.dispose(); b.capability.dispose();
    assert.equal(used, 0);
    const failing = harness(t, { panelBudget });
    failing.failWindow();
    assert.throws(() => open(failing), /Host window failure/);
    assert.equal(used, 0, 'failed creation returns its reservation');
});
