// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Only this host-owned renderer creates DOM. Sandbox callers supply bounded
// data and receive opaque handles and primitive action values, never elements.
const MAX_CONTROLS = 24;
const MAX_FORM_SIZE = 16000;
const MAX_NUMBER = 1e9;
const forbiddenCharacters = /[\p{Cc}\p{Cf}]/u;
const inputCharacters = /[\p{Cc}\p{Cf}]/gu;

function shape(value, required, optional = []) {
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
        throw new Error('Invalid form object');
    }
    const keys = Reflect.ownKeys(value);
    if (keys.some(key => typeof key !== 'string' || ![...required, ...optional].includes(key)) ||
        required.some(key => !Object.hasOwn(value, key)) ||
        keys.some(key => !Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), 'value'))) {
        throw new Error('Invalid form fields');
    }
}

function text(value, limit, { empty = true, multiline = false } = {}) {
    if (typeof value !== 'string' || value.length > limit || (!empty && !value.trim()) ||
        forbiddenCharacters.test(multiline ? value.replace(/[\n\r\t]/g, '') : value)) {
        throw new Error('Invalid form text');
    }
    return value;
}

function finite(value) {
    if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > MAX_NUMBER) {
        throw new Error('Invalid form number');
    }
    return value;
}

function validateControls(controls) {
    if (!Array.isArray(controls) || controls.length > MAX_CONTROLS) throw new Error('Invalid form controls');
    const ids = new Set();
    const result = Array.from(controls, control => {
        if (control?.type === 'text') {
            shape(control, ['type', 'text']);
            return { type: 'text', text: text(control.text, 8192, { multiline: true }) };
        }
        const optional = ['disabled'];
        if (control?.type === 'textInput') optional.push('maxLength');
        else if (control?.type === 'number') optional.push('min', 'max', 'step');
        const required = ['type', 'id', 'label'];
        if (control?.type !== 'button') required.push('value');
        if (control?.type === 'select') required.push('options');
        shape(control, required, optional);
        if (!['button', 'textInput', 'number', 'checkbox', 'select'].includes(control.type) ||
            typeof control.id !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(control.id) || ids.has(control.id)) {
            throw new Error('Invalid or duplicate form control id');
        }
        ids.add(control.id);
        if (Object.hasOwn(control, 'disabled') && typeof control.disabled !== 'boolean') throw new Error('Invalid disabled value');
        const clean = { type: control.type, id: control.id, label: text(control.label, 120, { empty: false }), disabled: control.disabled === true };
        if (control.type === 'textInput') {
            clean.maxLength = Object.hasOwn(control, 'maxLength') ? control.maxLength : 1024;
            if (!Number.isSafeInteger(clean.maxLength) || clean.maxLength < 1 || clean.maxLength > 2048) throw new Error('Invalid text input limit');
            clean.value = text(control.value, clean.maxLength);
        } else if (control.type === 'number') {
            clean.min = finite(Object.hasOwn(control, 'min') ? control.min : -MAX_NUMBER);
            clean.max = finite(Object.hasOwn(control, 'max') ? control.max : MAX_NUMBER);
            clean.step = finite(Object.hasOwn(control, 'step') ? control.step : 1);
            clean.value = finite(control.value);
            if (clean.min > clean.max || clean.step <= 0 || clean.value < clean.min || clean.value > clean.max) throw new Error('Invalid number bounds');
        } else if (control.type === 'checkbox') {
            if (typeof control.value !== 'boolean') throw new Error('Invalid checkbox value');
            clean.value = control.value;
        } else if (control.type === 'select') {
            if (!Array.isArray(control.options) || control.options.length < 1 || control.options.length > 30) throw new Error('Invalid select options');
            const values = new Set();
            clean.options = Array.from(control.options, option => {
                shape(option, ['value', 'label']);
                const value = text(option.value, 120);
                if (values.has(value)) throw new Error('Duplicate select value');
                values.add(value);
                return { value, label: text(option.label, 120, { empty: false }) };
            });
            if (!values.has(control.value)) throw new Error('Unknown selected value');
            clean.value = control.value;
        }
        return clean;
    });
    // The broker also bounds its complete message. This independent bound
    // prevents a direct capability call from creating an oversized form.
    if (JSON.stringify(result).length > MAX_FORM_SIZE) throw new Error('Form content exceeds size limit');
    return result;
}

export function createUICapability({ grid, ctx, moduleId, isCurrent, emit, panelBudget }) {
    if (panelBudget && (typeof panelBudget.acquire !== 'function' || typeof panelBudget.release !== 'function')) {
        throw new Error('Invalid shared sandbox panel budget');
    }
    const panels = new Map();
    let disposed = false;
    const active = () => !disposed && !ctx.signal.aborted && isCurrent();
    const assertCurrent = () => {
        if (!active()) { dispose(); throw new Error('Sandbox generation revoked'); }
    };
    const notify = (event, payload) => {
        if (!active()) return;
        try { emit(event, payload); } catch { /* A closed runtime has no event receiver. */ }
    };
    const release = panel => {
        panels.delete(panel.handle);
        panel.view?.dispose();
        panel.view = null;
        if (panel.leased) {
            panel.leased = false;
            panelBudget.release();
        }
    };
    const closePanel = panel => {
        release(panel);
        try { panel.window?.close(); } catch { /* UI may already be disposed. */ }
    };
    function dispose() {
        if (disposed) return;
        disposed = true;
        for (const panel of [...panels.values()]) closePanel(panel);
        ctx.signal.removeEventListener('abort', dispose);
    }
    // Dynamic control listeners are released at replacement/close, rather than
    // retained in ModuleContext's listener list until this module unloads.
    ctx.signal.addEventListener('abort', dispose, { once: true });
    ctx.use(dispose);

    function render(panel, controls) {
        const root = document.createElement('div');
        root.style.cssText = 'display:flex;flex-direction:column;gap:12px;padding:4px;overflow-wrap:anywhere';
        const listeners = [];
        let live = true;
        const inputs = new Map();
        const view = { root, inputs, dispose() {
            live = false;
            for (const [element, type, listener] of listeners) element.removeEventListener(type, listener);
            listeners.length = 0;
        } };
        for (const control of controls) {
            if (control.type === 'text') {
                const paragraph = document.createElement('p');
                paragraph.textContent = control.text;
                paragraph.style.cssText = 'margin:0;white-space:pre-wrap';
                root.append(paragraph);
                continue;
            }
            const element = document.createElement(control.type === 'button' ? 'button' : control.type === 'select' ? 'select' : 'input');
            element.disabled = control.disabled;
            element.setAttribute('data-sandbox-control', control.id);
            element.style.cssText = 'font:inherit;max-width:100%;box-sizing:border-box;min-height:32px';
            inputs.set(control.id, element);
            if (control.type === 'button') {
                element.type = 'button';
                element.textContent = control.label;
                root.append(element);
            } else {
                const label = document.createElement('label');
                label.style.cssText = 'display:flex;flex-direction:column;gap:5px';
                const caption = document.createElement('span');
                caption.textContent = control.label;
                label.append(caption, element);
                root.append(label);
                if (control.type === 'select') {
                    for (const option of control.options) {
                        const node = document.createElement('option');
                        node.value = option.value;
                        node.textContent = option.label;
                        element.append(node);
                    }
                    element.value = control.value;
                } else if (control.type === 'checkbox') {
                    element.type = 'checkbox';
                    element.checked = control.value;
                } else {
                    element.type = control.type === 'number' ? 'number' : 'text';
                    element.value = String(control.value);
                    if (control.type === 'number') {
                        element.min = String(control.min);
                        element.max = String(control.max);
                        element.step = String(control.step);
                    } else {
                        element.maxLength = control.maxLength;
                        element.autocomplete = 'off';
                        element.spellcheck = false;
                    }
                }
            }
            const eventType = control.type === 'button' ? 'click' : 'change';
            const listener = event => {
                if (!live || !active() || panels.get(panel.handle) !== panel || panel.view !== view ||
                    control.disabled || element.disabled || event.isTrusted !== true || event.target !== element) return;
                let value = null;
                if (control.type === 'textInput') {
                    value = String(element.value).replace(inputCharacters, '').slice(0, control.maxLength);
                    element.value = value;
                } else if (control.type === 'number') {
                    if (typeof element.value !== 'string' || !element.value.trim()) return;
                    value = Number(element.value);
                    if (!Number.isFinite(value) || value < control.min || value > control.max || element.validity?.valid === false) return;
                } else if (control.type === 'checkbox') value = element.checked === true;
                else if (control.type === 'select') {
                    if (!control.options.some(option => option.value === element.value)) return;
                    value = element.value;
                }
                notify('ui.action', { handle: panel.handle, id: control.id, value });
            };
            element.addEventListener(eventType, listener);
            listeners.push([element, eventType, listener]);
        }
        return view;
    }

    function owned(args, updating = false) {
        assertCurrent();
        shape(args, updating ? ['handle', 'controls'] : ['handle']);
        if (typeof args.handle !== 'string') throw new Error('Invalid panel handle');
        const panel = panels.get(args.handle);
        if (!panel) throw new Error('Unknown or stale panel handle');
        return panel;
    }

    return {
        operations: {
            'ui.form.open': { permission: 'ui.controls', run(args) {
                assertCurrent();
                shape(args, ['title', 'controls']);
                const title = text(args.title, 80);
                const controls = validateControls(args.controls);
                if (panels.size >= 2) throw new Error('Sandbox form panel quota exceeded');
                const ui = grid.modules.get('core.ui')?.api;
                if (!ui?.createWindow) throw new Error('Host UI unavailable');
                const panel = { handle: crypto.randomUUID(), content: null, view: null, window: null, leased: false };
                try {
                    if (panelBudget) {
                        if (panelBudget.acquire() === false) throw new Error('Sandbox shared panel quota exceeded');
                        panel.leased = true;
                    }
                    panel.content = document.createElement('div');
                    panel.view = render(panel, controls);
                    panel.content.append(panel.view.root);
                    panels.set(panel.handle, panel);
                    panel.window = ui.createWindow({ title: `${moduleId} · sandbox-v1 · ${title}`, content: panel.content,
                        width: 380, height: 400, minWidth: 240, minHeight: 120, placeable: false,
                        onDispose: () => {
                            const ownedPanel = panels.get(panel.handle) === panel;
                            release(panel);
                            if (ownedPanel) notify('ui.closed', { handle: panel.handle });
                        } });
                    if (!panel.window?.close) throw new Error('Host UI did not return a managed window');
                    assertCurrent();
                    return panel.handle;
                } catch (error) { closePanel(panel); throw error; }
            } },
            'ui.form.update': { permission: 'ui.controls', run(args) {
                const panel = owned(args, true);
                const controls = validateControls(args.controls);
                const focused = [...panel.view.inputs].find(([, element]) => element === document.activeElement)?.[0];
                const view = render(panel, controls);
                panel.view.dispose();
                panel.view = view;
                panel.content.replaceChildren(view.root);
                if (focused) view.inputs.get(focused)?.focus?.({ preventScroll: true });
                return null;
            } },
            'ui.form.close': { permission: 'ui.controls', run(args) {
                closePanel(owned(args));
                return null;
            } },
        },
        dispose,
    };
}
