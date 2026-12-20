// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createClipboardPasteWindow } from '../src/modules/core/ui/ClipboardPasteWindow.js';

class Element {
    constructor(tagName, documentRef) {
        this.tagName = tagName.toUpperCase();
        this.ownerDocument = documentRef;
        this.children = [];
        this.parentNode = null;
        this.attributes = new Map();
        this.listeners = new Map();
        this.style = {};
        this.value = '';
        this.disabled = false;
        this.hidden = false;
    }
    append(...children) {
        for (const child of children) {
            child.remove();
            child.parentNode = this;
            this.children.push(child);
        }
    }
    remove() {
        if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(child => child !== this);
        this.parentNode = null;
    }
    setAttribute(name, value) { this.attributes.set(name, String(value)); }
    getAttribute(name) { return this.attributes.get(name) ?? null; }
    addEventListener(type, listener) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type).add(listener);
    }
    removeEventListener(type, listener) { this.listeners.get(type)?.delete(listener); }
    dispatch(type, details = {}) {
        const event = {
            type, target: this, defaultPrevented: false, propagationStopped: false,
            preventDefault() { this.defaultPrevented = true; },
            stopPropagation() { this.propagationStopped = true; },
            ...details
        };
        const results = [...(this.listeners.get(type) || [])].map(listener => listener(event));
        return { event, settled: Promise.all(results) };
    }
    focus() { this.ownerDocument.activeElement = this; }
    blur() { if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = this.ownerDocument.body; }
    find(className) {
        if (this.className === className) return this;
        for (const child of this.children) {
            const found = child.find(className);
            if (found) return found;
        }
        return null;
    }
}

function harness(t, callbacks = {}) {
    const previousDocument = globalThis.document;
    const previousWindow = globalThis.window;
    const documentRef = { createElement: tag => new Element(tag, documentRef) };
    documentRef.body = documentRef.createElement('body');
    documentRef.activeElement = documentRef.body;
    globalThis.document = documentRef;
    globalThis.window = { innerWidth: 390, innerHeight: 844 };
    const windows = [];
    const calls = [];
    let cancellations = 0;
    let closes = 0;
    const manager = { create(options) {
        const el = documentRef.createElement('section');
        el.append(options.content);
        documentRef.body.append(el);
        let closed = false;
        const win = {
            el, options, activated: 0, closed: false,
            activate() { this.activated++; },
            close() {
                if (closed) return;
                closed = true;
                this.closed = true;
                el.remove();
                options.onDispose?.();
            },
            minimize() { options.onVisibilityChange?.(false); }
        };
        windows.push(win);
        return win;
    } };
    const win = createClipboardPasteWindow({
        windowManager: manager,
        onPaste: callbacks.onPaste || ((payload, options) => { calls.push({ payload, options }); return 1; }),
        onCancel: () => { cancellations++; callbacks.onCancel?.(); },
        onClose: () => { closes++; callbacks.onClose?.(); }
    });
    t.after(() => {
        for (const window of windows) window.close();
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
    });
    return {
        win, calls, document: documentRef,
        target: win.options.content.find('grid-clipboard-paste-target'),
        status: win.options.content.find('grid-clipboard-paste-status'),
        addText: win.options.content.find('grid-clipboard-paste-add-text'),
        cancel: win.options.content.find('grid-clipboard-paste-cancel'),
        get cancellations() { return cancellations; },
        get closes() { return closes; }
    };
}

const textClipboard = text => ({ files: [], items: [], getData: type => type === 'text/plain' ? text : '' });

test('fallback is a temporary accessible window with a visible native paste target', t => {
    const h = harness(t);
    assert.equal(h.win.options.placeable, false);
    assert.equal(h.win.options.kind, null);
    assert.equal(h.win.el.getAttribute('role'), 'dialog');
    assert.equal(h.win.el.getAttribute('aria-label'), 'Paste into Grid');
    assert.equal(h.target.tagName, 'TEXTAREA');
    assert.equal(h.target.getAttribute('aria-label'), 'Paste text or files here');
    assert.match(h.target.style.cssText, /font:16px/);
    assert.match(h.target.style.cssText, /-webkit-touch-callout:default/);
    assert.equal(h.document.activeElement, h.document.body, 'creating the window does not read or activate the clipboard');
    assert.equal(h.win.focusPasteTarget(), true);
    assert.equal(h.document.activeElement, h.target);
    assert.equal(h.calls.length, 0);
});

test('native file paste snapshots synchronously, preserves File identity, and ignores companion text', async t => {
    let complete;
    let submitted;
    const h = harness(t, { onPaste: (payload, options) => {
        submitted = { payload, options };
        return new Promise(resolve => { complete = resolve; });
    } });
    const file = new File(['GIF89a'], 'animation.gif', { type: 'image/gif' });
    let protectedStore = false;
    let textReads = 0;
    const clipboardData = {
        get files() { if (protectedStore) throw new Error('protected'); return [file]; },
        get items() { if (protectedStore) throw new Error('protected'); return [{ kind: 'file', getAsFile: () => file }]; },
        getData() { textReads++; return 'animation.gif'; }
    };
    const paste = h.target.dispatch('paste', { clipboardData });
    protectedStore = true;
    assert.equal(paste.event.defaultPrevented, true);
    assert.equal(paste.event.propagationStopped, true);
    assert.equal(submitted.payload.files[0], file);
    assert.equal(submitted.payload.text, '');
    assert.equal(textReads, 0);
    assert.equal(h.target.disabled, true);
    complete(1);
    await paste.settled;
    assert.equal(h.win.closed, true);
    assert.equal(h.cancellations, 0);
    assert.equal(h.closes, 1);
    assert.equal(submitted.options.signal.aborted, true);
});

test('native text paste is consumed once and clears private staging text on success', async t => {
    const h = harness(t);
    const paste = h.target.dispatch('paste', { clipboardData: textClipboard('Two lines\nwith text') });
    await paste.settled;
    assert.equal(h.calls.length, 1);
    assert.deepEqual(h.calls[0].payload, { files: [], text: 'Two lines\nwith text' });
    assert.equal(h.win.closed, true);
    assert.equal(h.target.value, '');
    h.target.dispatch('input');
    h.addText.dispatch('click');
    assert.equal(h.calls.length, 1, 'removed listeners cannot submit the consumed payload again');
});

test('input-only delivery or typing requires an explicit Add text action', async t => {
    const h = harness(t);
    const empty = h.target.dispatch('paste', { clipboardData: textClipboard('') });
    await empty.settled;
    assert.equal(empty.event.defaultPrevented, false, 'native editable insertion remains available');
    assert.equal(empty.event.propagationStopped, false);
    assert.match(h.status.textContent, /system did not provide/);
    assert.doesNotMatch(h.status.textContent, /clipboard is empty/i);
    h.target.value = 'Text delivered through input';
    h.target.dispatch('input');
    assert.equal(h.calls.length, 0);
    assert.match(h.status.textContent, /Choose Add text/);
    await h.addText.dispatch('click').settled;
    assert.equal(h.calls.length, 1);
    assert.deepEqual(h.calls[0].payload, { files: [], text: 'Text delivered through input' });
});

test('unreadable advertised files never degrade into companion filename text', async t => {
    const h = harness(t);
    const paste = h.target.dispatch('paste', { clipboardData: {
        files: [], items: [{ kind: 'file', getAsFile: () => null }], getData: () => 'copied-video.mp4'
    } });
    await paste.settled;
    assert.equal(h.calls.length, 0);
    assert.equal(paste.event.defaultPrevented, true);
    assert.equal(paste.event.propagationStopped, true);
    assert.equal(h.target.value, '');
    assert.match(h.status.textContent, /readable file data/);
    assert.equal(h.win.closed, false);
});

test('a Files type without readable entries never degrades into companion text', async t => {
    for (const shape of ['empty items', 'unavailable items', 'DOMStringList types']) {
        await t.test(shape, async t => {
            const h = harness(t);
            const clipboardData = {
                files: [], items: [],
                types: ['Files', 'text/plain'],
                getData: () => 'copied-video.mp4'
            };
            if (shape === 'unavailable items') Object.defineProperty(clipboardData, 'items', {
                get() { throw new Error('protected items'); }
            });
            if (shape === 'DOMStringList types') clipboardData.types = {
                contains: type => type === 'Files'
            };
            const paste = h.target.dispatch('paste', { clipboardData });
            await paste.settled;
            assert.equal(h.calls.length, 0);
            assert.equal(paste.event.defaultPrevented, true);
            assert.equal(paste.event.propagationStopped, true);
            assert.equal(h.target.value, '');
            assert.match(h.status.textContent, /readable file data/);
            assert.equal(h.win.closed, false);
        });
    }
});

test('ordinary text and URI types remain eligible for text paste', async t => {
    const h = harness(t);
    const paste = h.target.dispatch('paste', { clipboardData: {
        ...textClipboard('https://example.test/file.mp4'),
        types: ['text/plain', 'text/uri-list']
    } });
    await paste.settled;
    assert.equal(h.calls.length, 1);
    assert.deepEqual(h.calls[0].payload, { files: [], text: 'https://example.test/file.mp4' });
    assert.equal(h.win.closed, true);
});

test('empty Add text is truthful and a failed ingest remains retryable', async t => {
    let attempts = 0;
    const h = harness(t, { onPaste: () => ++attempts === 1 ? 0 : 1 });
    await h.addText.dispatch('click').settled;
    assert.equal(attempts, 0);
    assert.match(h.status.textContent, /enter text/);
    h.target.value = 'Retry this text';
    await h.addText.dispatch('click').settled;
    assert.equal(h.win.closed, false);
    assert.equal(h.target.disabled, false);
    assert.equal(h.addText.disabled, false);
    assert.equal(h.target.value, 'Retry this text');
    assert.match(h.status.textContent, /Nothing was added/);
    await h.addText.dispatch('click').settled;
    assert.equal(h.win.closed, true);
    assert.equal(attempts, 2);
});

test('ingest rejection exposes no raw error contents and preserves retry controls', async t => {
    const h = harness(t, { onPaste: async () => { throw new Error('private fixture details'); } });
    h.target.value = 'Try again';
    await h.addText.dispatch('click').settled;
    assert.equal(h.win.closed, false);
    assert.equal(h.addText.disabled, false);
    assert.equal(h.target.disabled, false);
    assert.doesNotMatch(h.status.textContent, /private fixture details/);
    assert.match(h.status.textContent, /Try Paste again/);
});

test('cancel during ingest aborts once and late completion cannot reopen or resubmit', async t => {
    let complete;
    let signal;
    let calls = 0;
    const h = harness(t, { onPaste: (payload, options) => {
        calls++;
        signal = options.signal;
        return new Promise(resolve => { complete = resolve; });
    } });
    h.win.focusPasteTarget();
    const first = h.target.dispatch('paste', { clipboardData: textClipboard('first') });
    const second = h.target.dispatch('paste', { clipboardData: textClipboard('second') });
    assert.equal(second.event.defaultPrevented, true);
    assert.equal(calls, 1);
    assert.equal(h.win.focusPasteTarget(), false, 'busy input cannot regain focus');
    await h.cancel.dispatch('click').settled;
    assert.equal(signal.aborted, true);
    assert.equal(h.document.activeElement, h.document.body);
    assert.equal(h.cancellations, 1);
    assert.equal(h.closes, 1);
    complete(1);
    await first.settled;
    await second.settled;
    assert.equal(h.cancellations, 1);
    assert.equal(h.closes, 1);
    assert.equal(h.win.focusPasteTarget(), false);
    for (const element of [h.target, h.addText, h.cancel, h.win.el]) {
        assert.ok([...element.listeners.values()].every(listeners => listeners.size === 0));
    }
});

test('minimizing revokes and closes the temporary paste target', t => {
    const h = harness(t);
    h.win.minimize();
    assert.equal(h.win.closed, true);
    assert.equal(h.cancellations, 1);
    assert.equal(h.closes, 1);
});

test('ordinary close revokes the paste target exactly once', t => {
    const h = harness(t);
    h.win.close();
    h.win.close();
    assert.equal(h.cancellations, 1);
    assert.equal(h.closes, 1);
});

test('Escape closes the fallback while ordinary editable typing keeps its native default', async t => {
    const h = harness(t);
    const typing = h.win.el.dispatch('keydown', { key: 'a' });
    assert.equal(typing.event.propagationStopped, true);
    assert.equal(typing.event.defaultPrevented, false);
    assert.equal(h.win.closed, false);
    const escape = h.win.el.dispatch('keydown', { key: 'Escape' });
    await escape.settled;
    assert.equal(escape.event.defaultPrevented, true);
    assert.equal(h.win.closed, true);
    assert.equal(h.cancellations, 1);
});

test('failed creation cancels safely without an unmanaged clipboard reader', t => {
    const h = harness(t);
    let cancelled = 0;
    let closed = 0;
    const result = createClipboardPasteWindow({
        windowManager: { create() { throw new Error('no window'); } },
        onPaste() { assert.fail('creation cannot paste'); },
        onCancel() { cancelled++; },
        onClose() { closed++; }
    });
    assert.equal(result, null);
    assert.equal(cancelled, 1);
    assert.equal(closed, 1);
    assert.equal(h.calls.length, 0);
});
