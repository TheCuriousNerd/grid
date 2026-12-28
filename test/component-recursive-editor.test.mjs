// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';

import { COMPONENT_TARGET_DRAG_MIME, ComponentEditor } from '../src/modules/core/ui/ComponentEditor.js';

class FakeClassList {
    constructor(owner) {
        this.owner = owner;
    }

    _set() {
        return new Set(String(this.owner.className || '').split(/\s+/).filter(Boolean));
    }

    _write(set) {
        this.owner.className = [...set].join(' ');
    }

    add(...names) {
        const set = this._set();
        names.forEach((name) => set.add(name));
        this._write(set);
    }

    remove(...names) {
        const set = this._set();
        names.forEach((name) => set.delete(name));
        this._write(set);
    }

    toggle(name, force) {
        const set = this._set();
        const next = force === undefined ? !set.has(name) : !!force;
        if (next) set.add(name);
        else set.delete(name);
        this._write(set);
        return next;
    }

    contains(name) {
        return this._set().has(name);
    }
}

class FakeElement {
    constructor(tagName) {
        this.tagName = String(tagName).toUpperCase();
        this.children = [];
        this.parentNode = null;
        this.listeners = new Map();
        this.attributes = new Map();
        this.className = '';
        this.textContent = '';
        this.value = '';
        this.type = '';
        this.disabled = false;
        this.checked = false;
        this.style = {};
        this.dataset = {};
        this.isConnected = true;
        this.classList = new FakeClassList(this);
    }

    getBoundingClientRect() {
        return {
            left: 0,
            top: 0,
            width: Number(this.width) || 280,
            height: Number(this.height) || 96
        };
    }

    append(...nodes) {
        nodes.forEach((node) => this.appendChild(node));
    }

    appendChild(node) {
        if (node.parentNode) node.parentNode.removeChild(node);
        this.children.push(node);
        node.parentNode = this;
        return node;
    }

    removeChild(node) {
        const index = this.children.indexOf(node);
        if (index >= 0) this.children.splice(index, 1);
        node.parentNode = null;
        return node;
    }

    remove() {
        this.parentNode?.removeChild(this);
    }

    replaceChildren(...nodes) {
        this.children.forEach((child) => { child.parentNode = null; });
        this.children = [];
        this.append(...nodes);
    }

    setAttribute(name, value) {
        this.attributes.set(name, String(value));
    }

    getAttribute(name) {
        return this.attributes.get(name) ?? null;
    }

    addEventListener(type, listener) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push(listener);
    }

    dispatch(type, overrides = {}) {
        const event = {
            target: this,
            currentTarget: this,
            preventDefault() {},
            stopPropagation() {},
            ...overrides
        };
        for (const listener of this.listeners.get(type) || []) listener(event);
        return event;
    }

    matches(selector) {
        if (selector.startsWith('.')) {
            const classes = selector.slice(1).split('.');
            const own = new Set(this.className.split(/\s+/).filter(Boolean));
            return classes.every((entry) => own.has(entry));
        }
        return this.tagName === selector.toUpperCase();
    }

    querySelector(selector) {
        return this.querySelectorAll(selector)[0] || null;
    }

    querySelectorAll(selector) {
        const matches = [];
        const visit = (node) => {
            for (const child of node.children) {
                if (child.matches(selector)) matches.push(child);
                visit(child);
            }
        };
        visit(this);
        return matches;
    }
}

function installDOM(t) {
    const previousDocument = globalThis.document;
    const previousOption = globalThis.Option;
    globalThis.document = { createElement: (tagName) => new FakeElement(tagName) };
    globalThis.Option = function Option(label, value) {
        const option = new FakeElement('option');
        option.textContent = String(label);
        option.value = String(value);
        return option;
    };
    t.after(() => {
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
        if (previousOption === undefined) delete globalThis.Option;
        else globalThis.Option = previousOption;
    });
}

function createEditor({ readOnly = false } = {}) {
    const entities = [{ id: 'entity-2', type: 'core:cube', data: { name: 'Cube' } }];
    const modules = new Map([
        ['core.entities', { api: { getAll: () => entities } }],
        ['core.spaces', { api: { getActiveEntityIds: () => new Set(['entity-2']) } }],
        ['core.ui', { api: { pickEntity: async () => 'entity-2' } }],
        ['core.components', { api: {
            getComponents: () => [{ id: 'component-2', type: 'probe' }],
            listDefinitions: () => [{ type: 'probe', displayName: 'Probe' }]
        } }]
    ]);
    return new ComponentEditor({ modules: {
        get: (id) => modules.get(id) || null,
        emit() {}
    } }, {
        target: { kind: 'object', id: 'entity-1' },
        targetKind: 'object',
        readOnly
    });
}

function buttonWithText(root, text) {
    return root.querySelectorAll('button').find((button) => button.textContent === text);
}

test('recursive struct, list, map, optional, union, and conditional controls preserve saved data', (t) => {
    installDOM(t);
    const editor = createEditor();
    const changes = [];
    const value = {
        mode: 'advanced',
        nested: { amount: 2, unknownNested: { kept: true } },
        items: ['one'],
        labels: { first: 1 },
        note: null,
        choice: { kind: 'text', text: 'hello', unknownChoice: 7 },
        threshold: 4,
        unknownRoot: ['preserved']
    };
    const schema = {
        type: 'struct',
        fields: {
            mode: { type: 'enum', options: ['simple', 'advanced'] },
            nested: {
                type: 'struct',
                fields: { amount: { type: 'number', default: 1 } }
            },
            items: { type: 'list', items: { type: 'string', default: 'new item' } },
            labels: { type: 'map', values: { type: 'integer', default: 0 } },
            note: { type: 'optional', value: { type: 'string', default: 'note' } },
            choice: {
                type: 'union',
                discriminator: 'kind',
                variants: [
                    { tag: 'text', label: 'Text', schema: {
                        type: 'struct', fields: {
                            kind: { type: 'string' },
                            text: { type: 'string', default: '' }
                        }
                    } },
                    { tag: 'count', label: 'Count', schema: {
                        type: 'struct', fields: {
                            kind: { type: 'string' },
                            count: { type: 'integer', default: 1 }
                        }
                    } }
                ]
            },
            threshold: {
                type: 'conditional',
                when: { property: 'mode', equals: 'advanced' },
                then: { type: 'number', default: 5 },
                else: { type: 'string', default: 'automatic' }
            }
        }
    };
    const control = editor._buildSchemaValueControl(
        value, schema, (next) => changes.push(next), { root: value, parent: value });

    const nested = control.querySelector('.ce-schema-struct').querySelectorAll('input')
        .find((input) => input.type === 'number' && input.value === '2');
    const nestedLabelId = nested.getAttribute('aria-labelledby');
    assert.ok(nestedLabelId, 'nested leaf controls keep an accessible name');
    const nestedLabel = control.querySelectorAll('.ce-field-label')
        .find((label) => label.id === nestedLabelId);
    assert.equal(nestedLabel?.textContent, 'Amount');
    nested.value = '9';
    nested.dispatch('change');
    assert.deepEqual(changes.at(-1).nested, {
        amount: 9,
        unknownNested: { kept: true }
    });
    assert.deepEqual(changes.at(-1).unknownRoot, ['preserved']);

    buttonWithText(control.querySelector('.ce-schema-list'), '+ Add item').dispatch('click');
    assert.deepEqual(changes.at(-1).items, ['one', 'new item']);
    assert.deepEqual(changes.at(-1).unknownRoot, ['preserved']);

    const optional = control.querySelector('.ce-schema-optional');
    const toggle = optional.querySelector('input');
    toggle.checked = true;
    toggle.dispatch('change');
    assert.equal(changes.at(-1).note, 'note');

    const map = control.querySelector('.ce-schema-map');
    buttonWithText(map, '+ Add entry').dispatch('click');
    assert.equal(changes.at(-1).labels.key, 0);

    const union = control.querySelector('.ce-schema-union');
    const variant = union.querySelector('.ce-schema-variant');
    variant.value = '1';
    variant.dispatch('change');
    assert.deepEqual(changes.at(-1).choice, {
        kind: 'count',
        text: 'hello',
        unknownChoice: 7,
        count: 1
    }, 'switching compatible struct variants retains unknown and prior fields');

    const conditional = control.querySelector('.ce-schema-conditional');
    assert.equal(conditional.querySelector('input').type, 'number',
        'the condition reads its containing struct rather than an out-of-scope variable');
});

function shaderEditor(uniforms) {
    return new ComponentEditor({ modules: {
        get: (id) => id === 'core.components'
            ? { api: { getComponentRuntimeState: () => ({ uniforms }) } }
            : null,
        emit() {}
    } }, { target: { kind: 'object', id: 'entity-1' }, targetKind: 'object' });
}

test('shader uniform overrides get a control typed by their declaration', (t) => {
    installDOM(t);
    const editor = shaderEditor([
        { name: 'uGain', type: 'float', min: 0, max: 4, default: 0.5 },
        { name: 'uTint', type: 'color', default: '#ff8800' },
        { name: 'uOn', type: 'boolean', default: true },
        { name: 'uMap', type: 'texture', assetKind: 'image/' }
    ]);
    const writes = [];
    editor._setProperty = (component, key, value) => writes.push([key, value]);

    const control = editor._buildShaderUniformsControl(
        { id: 'shader-1', type: 'shader-material' },
        'uniforms',
        { runtimeOptions: 'uniforms' },
        { uGain: 1.25 }
    );

    assert.deepEqual(
        control.querySelectorAll('.ce-field-label').map((node) => node.textContent),
        ['uGain', 'uTint', 'uOn', 'uMap'],
        'every declared uniform gets a row, in declaration order'
    );
    const numeric = control.querySelectorAll('input').find((input) => input.type === 'number');
    assert.equal(numeric.value, '1.25', 'the saved override populates the control');
    assert.equal(numeric.min, '0');
    assert.equal(numeric.max, '4', 'the declared range bounds the control');
    assert.ok(
        control.querySelectorAll('input').some((input) => input.type === 'checkbox'),
        'a boolean uniform is a checkbox, not typed JSON'
    );

    numeric.value = '2';
    numeric.dispatch('change');
    assert.deepEqual(writes.at(-1), ['uniforms', { uGain: 2 }]);
});

test('a shader uniform reverts to its declared default and keeps siblings', (t) => {
    installDOM(t);
    const editor = shaderEditor([
        { name: 'uGain', type: 'float', default: 0.5 },
        { name: 'uTint', type: 'color', default: '#ff8800' }
    ]);
    const writes = [];
    editor._setProperty = (component, key, value) => writes.push(value);
    const control = editor._buildShaderUniformsControl(
        { id: 'shader-1' }, 'uniforms', {}, { uGain: 1.25, uTint: '#00ff00' }
    );

    const resets = control.querySelectorAll('button')
        .filter((button) => button.textContent === 'Use default');
    assert.equal(resets.length, 2, 'only overridden uniforms offer a reset');
    resets[0].dispatch('click');
    assert.deepEqual(writes.at(-1), { uTint: '#00ff00' },
        'clearing one override leaves the other in place');
});

test('a shader uniform override left behind by a rename stays visible', (t) => {
    installDOM(t);
    const editor = shaderEditor([{ name: 'uGain', type: 'float', default: 0 }]);
    const writes = [];
    editor._setProperty = (component, key, value) => writes.push(value);
    const control = editor._buildShaderUniformsControl(
        { id: 'shader-1' }, 'uniforms', {}, { uGain: 1, uOldName: 7 }
    );

    const labels = control.querySelectorAll('.ce-field-label').map((node) => node.textContent);
    assert.ok(labels.includes('uOldName (not declared)'),
        'a stale override is surfaced rather than silently carried');
    buttonWithText(control, 'Remove').dispatch('click');
    assert.deepEqual(writes.at(-1), { uGain: 1 });
});

test('an asset with no declared uniforms says so instead of rendering nothing', (t) => {
    installDOM(t);
    const editor = shaderEditor([]);
    const control = editor._buildShaderUniformsControl({ id: 'shader-1' }, 'uniforms', {}, {});
    const message = control.querySelectorAll('.ce-message')[0];
    assert.ok(message, 'an empty declaration list still explains itself');
    assert.match(message.textContent, /declares no uniforms yet/);
});

test('the layer-mask control edits bits instead of decimal arithmetic', (t) => {
    installDOM(t);
    const editor = createEditor();
    const changes = [];
    // 9 == layers 0 and 3, the exact sum an author would otherwise compute.
    const control = editor._buildBitmaskControl(9, { min: 1 }, (next) => changes.push(next));

    const boxes = control.querySelectorAll('input');
    assert.equal(boxes.length, 32, 'Three.js exposes 32 render layers');
    assert.deepEqual(
        boxes.map((box, bit) => (box.checked ? bit : -1)).filter((bit) => bit >= 0),
        [0, 3],
        'the saved mask is decomposed into its bits'
    );

    boxes[5].checked = true;
    boxes[5].dispatch('change');
    assert.equal(changes.at(-1), 9 + 32, 'ticking layer 5 adds its bit');

    boxes[0].checked = false;
    boxes[0].dispatch('change');
    assert.equal(changes.at(-1), 8 + 32);
});

test('the layer-mask control refuses a mask below the schema minimum', (t) => {
    installDOM(t);
    const editor = createEditor();
    const changes = [];
    const control = editor._buildBitmaskControl(1, { min: 1 }, (next) => changes.push(next));
    const boxes = control.querySelectorAll('input');

    boxes[0].checked = false;
    boxes[0].dispatch('change');
    assert.deepEqual(changes, [], 'clearing the last layer would fall under min and is refused');

    const none = buttonWithText(control, 'None');
    assert.equal(none.disabled, true, 'None is unavailable when a layer is required');
});

test('the layer-mask control round-trips the high bit without going negative', (t) => {
    installDOM(t);
    const editor = createEditor();
    const changes = [];
    const control = editor._buildBitmaskControl(0, { min: 0 }, (next) => changes.push(next));
    const boxes = control.querySelectorAll('input');

    boxes[31].checked = true;
    boxes[31].dispatch('change');
    assert.equal(changes.at(-1), 2 ** 31, 'bit 31 stays a positive integer');

    buttonWithText(control, 'All').dispatch('click');
    assert.equal(changes.at(-1), 2 ** 32 - 1);
    buttonWithText(control, 'None').dispatch('click');
    assert.equal(changes.at(-1), 0);
});

test('a string property can adopt the object picker without changing its shape', (t) => {
    installDOM(t);
    const editor = createEditor();
    const changes = [];
    const control = editor._buildObjectRefControl(
        '',
        (next) => changes.push(next),
        { selfValue: 'self', selfLabel: 'This object', emptyValue: '' }
    );
    const input = control.querySelector('input');
    input.dispatch('focus');
    assert.deepEqual(
        control.querySelectorAll('.ce-target-picker-option').map((option) => option.textContent).slice(0, 2),
        ['(none)', 'This object'],
        'the self sentinel is a named choice, not a typed id'
    );
    const choose = (label) => {
        input.dispatch('focus');
        control.querySelectorAll('.ce-target-picker-option')
            .find((option) => option.textContent.includes(label)).dispatch('click');
    };
    choose('Cube');
    assert.equal(changes.at(-1), 'entity-2');
    choose('(none)');
    assert.equal(changes.at(-1), '', 'a string-typed field keeps committing an empty string');
    choose('This object');
    assert.equal(changes.at(-1), 'self');
});

test('a saved self sentinel is not reported as a missing object', (t) => {
    installDOM(t);
    const editor = createEditor();
    const control = editor._buildObjectRefControl('self', () => {}, { selfValue: 'self' });
    const labels = [control.querySelector('input').value];
    assert.ok(!labels.some((label) => label.includes('missing')), labels.join(' | '));

    const orphan = editor._buildObjectRefControl('gone-id', () => {}, { selfValue: 'self' });
    assert.ok(
        orphan.querySelector('input').value.includes('(missing)'),
        'a genuinely absent object is still flagged'
    );
});

test('nested runtime-enum fields offer the live options a runtime publishes', (t) => {
    installDOM(t);
    const slots = [
        { id: 'root/Body[0]#0', label: 'Paint' },
        { id: 'root/Glass[1]#0', label: 'Glass' }
    ];
    const editor = new ComponentEditor({ modules: {
        get: (id) => id === 'core.components'
            ? { api: { getComponentRuntimeState: () => ({ slots }) } }
            : null,
        emit() {}
    } }, { target: { kind: 'object', id: 'entity-1' }, targetKind: 'object' });

    const component = { id: 'mesh-renderer-1', type: 'mesh-renderer' };
    const schema = {
        type: 'list',
        items: { type: 'string', editor: 'runtime-enum', runtimeOptions: 'slots' }
    };
    const changes = [];
    const control = editor._buildSchemaValueControl(
        ['root/Glass[1]#0'],
        schema,
        (next) => changes.push(next),
        { root: [], parent: [], component }
    );

    const select = control.querySelector('select');
    assert.ok(select, 'a list item resolves the live option list instead of a text box');
    assert.deepEqual(
        select.querySelectorAll('option').map((option) => option.textContent),
        ['Paint', 'Glass']
    );
    select.value = 'root/Body[0]#0';
    select.dispatch('change');
    assert.deepEqual(changes.at(-1), ['root/Body[0]#0']);
});

test('a nested runtime-enum still allows authoring before the runtime reports options', (t) => {
    installDOM(t);
    const editor = new ComponentEditor({ modules: {
        get: (id) => id === 'core.components'
            ? { api: { getComponentRuntimeState: () => ({ slots: [] }) } }
            : null,
        emit() {}
    } }, { target: { kind: 'object', id: 'entity-1' }, targetKind: 'object' });

    const changes = [];
    const control = editor._buildSchemaValueControl(
        'saved-slot',
        { type: 'string', editor: 'runtime-enum', runtimeOptions: 'slots' },
        (next) => changes.push(next),
        { component: { id: 'c1' } }
    );
    assert.equal(control.tagName, 'INPUT', 'an empty option list degrades to free text');
    assert.equal(control.value, 'saved-slot', 'the saved value is preserved, not blanked');
});

test('a saved runtime-enum value survives dropping out of the live list', (t) => {
    installDOM(t);
    const editor = new ComponentEditor({ modules: {
        get: (id) => id === 'core.components'
            ? { api: { getComponentRuntimeState: () => ({ slots: ['present'] }) } }
            : null,
        emit() {}
    } }, { target: { kind: 'object', id: 'entity-1' }, targetKind: 'object' });

    const control = editor._buildSchemaValueControl(
        'removed-slot',
        { type: 'string', editor: 'runtime-enum', runtimeOptions: 'slots' },
        () => {},
        { component: { id: 'c1' } }
    );
    assert.deepEqual(
        control.querySelectorAll('option').map((option) => option.textContent),
        ['present', 'removed-slot (not in list)']
    );
    assert.equal(control.value, 'removed-slot');
});

test('discriminated union initial values seed the selected tag in nested list and map additions', (t) => {
    installDOM(t);
    const editor = createEditor();
    const changes = [];
    const union = {
        type: 'union',
        discriminator: 'kind',
        select: (value) => value?.kind === 'text' ? 'text' : 'count',
        variants: [
            { tag: 'text', schema: {
                type: 'struct',
                fields: {
                    kind: { type: 'string' },
                    text: { type: 'string', default: 'hello' }
                }
            } },
            { tag: 'count', schema: {
                type: 'struct',
                fields: {
                    kind: { type: 'string' },
                    count: { type: 'integer', default: 3 }
                }
            } }
        ]
    };

    assert.deepEqual(editor._schemaInitialValue(union), { count: 3, kind: 'count' },
        'the discriminator identifies the variant selected for an empty value');

    const value = { items: [], entries: {} };
    const control = editor._buildSchemaValueControl(value, {
        type: 'struct',
        fields: {
            items: { type: 'list', items: union },
            entries: { type: 'map', values: union }
        }
    }, (next) => changes.push(next), { root: value, parent: value });

    buttonWithText(control.querySelector('.ce-schema-list'), '+ Add item').dispatch('click');
    assert.deepEqual(changes.at(-1).items, [{ count: 3, kind: 'count' }]);

    buttonWithText(control.querySelector('.ce-schema-map'), '+ Add entry').dispatch('click');
    assert.deepEqual(changes.at(-1).entries, {
        key: { count: 3, kind: 'count' }
    });
});

test('canonical and legacy references keep their respective serialized shapes', (t) => {
    installDOM(t);
    const editor = createEditor();
    const canonicalChanges = [];
    const canonical = editor._buildSchemaValueControl({
        kind: 'object',
        scope: 'space',
        objectId: 'entity-2',
        required: true,
        state: 'missing',
        extension: { preserved: true }
    }, {
        type: 'reference',
        targetKind: 'object',
        allowedScopes: ['self', 'space'],
        required: true
    }, (next) => canonicalChanges.push(next));
    const scope = canonical.querySelector('.ce-ref-scope');
    scope.value = 'self';
    scope.dispatch('change');
    assert.deepEqual(canonicalChanges.at(-1), {
        kind: 'object',
        scope: 'self',
        required: true,
        state: 'resolved',
        extension: { preserved: true }
    });

    const legacyChanges = [];
    const legacy = editor._buildSchemaValueControl(
        'entity-2', { type: 'objectRef' }, (next) => legacyChanges.push(next));
    legacy.querySelector('input').dispatch('focus');
    legacy.querySelectorAll('.ce-target-picker-option')[0].dispatch('click');
    assert.equal(legacyChanges.at(-1), null);
});

test('schema and editor read-only state disable every nested mutation', (t) => {
    installDOM(t);
    const editor = createEditor();
    const changes = [];
    const control = editor._buildSchemaValueControl({ items: [1] }, {
        type: 'struct',
        readOnly: true,
        fields: { items: { type: 'list', items: { type: 'integer' } } }
    }, (next) => changes.push(next));
    const interactive = [
        ...control.querySelectorAll('input'),
        ...control.querySelectorAll('select'),
        ...control.querySelectorAll('button'),
        ...control.querySelectorAll('textarea')
    ];
    assert.ok(interactive.length > 0);
    assert.ok(interactive.every((element) => element.disabled));
    buttonWithText(control, '+ Add item').dispatch('click');
    assert.deepEqual(changes, []);

    const wholeEditor = createEditor({ readOnly: true });
    const topLevel = wholeEditor._buildSchemaValueControl(
        ['saved'], { type: 'list', items: { type: 'string' } }, () => changes.push('changed'));
    buttonWithText(topLevel, '+ Add item').dispatch('click');
    assert.deepEqual(changes, []);
});

test('curve key row edits and removes the selected key, not its neighbor', (t) => {
    installDOM(t);
    const editor = createEditor();
    const selectionKey = 'component-1:sizeOverLife';
    editor._curveSelections.set(selectionKey, 1);
    const keys = [{ t: 0, v: 0 }, { t: 0.5, v: 5 }, { t: 1, v: 10 }];
    const changes = [];
    const control = editor._buildCurveControl(
        keys,
        { label: 'Size over lifetime', minValue: 0, maxValue: 100 },
        (next) => changes.push(next),
        { selectionKey }
    );
    const label = control.querySelectorAll('.ce-curve-key-label')[0];
    assert.equal(label.textContent, 'Key 2/3');

    // The numeric value input commits to the selected key and clamps to the
    // schema range.
    const valueInput = control.querySelectorAll('.ce-curve-number')[1];
    valueInput.value = '250';
    valueInput.dispatch('change');
    assert.equal(changes.length, 1);
    assert.deepEqual(changes[0].map((key) => key.v), [0, 100, 10]);

    // Every commit rebuilds the control; Remove must delete the key the row
    // displays, not the neighbor the selection falls back to afterwards.
    const rebuilt = editor._buildCurveControl(
        changes[0],
        { label: 'Size over lifetime', minValue: 0, maxValue: 100 },
        (next) => changes.push(next),
        { selectionKey }
    );
    buttonWithText(rebuilt, 'Remove').dispatch('click');
    assert.equal(changes.length, 2);
    assert.deepEqual(changes[1].map((key) => key.v), [0, 10],
        'the selected middle key must be the one removed');
    assert.equal(editor._curveSelections.get(selectionKey), 0,
        'selection falls back to the previous key');
});

test('curve drags preview live values, commit on release, and restore on cancel', (t) => {
    installDOM(t);
    const editor = createEditor();
    const previews = [];
    const changes = [];
    const original = [{ t: 0, v: 0 }, { t: 1, v: 10 }];
    const control = editor._buildCurveControl(
        original,
        { label: 'Size over lifetime', minValue: 0, maxValue: 10 },
        (next) => changes.push(next),
        { onInput: (next) => previews.push(next) }
    );
    const canvas = control.querySelector('.ce-curve-canvas');

    // Key 1 sits at t=0, v=0 → pixel (26, 82) inside the 280x96 canvas.
    canvas.dispatch('pointerdown', { button: 0, pointerId: 7, clientX: 26, clientY: 82 });
    canvas.dispatch('pointermove', { pointerId: 7, clientX: 149, clientY: 45 });
    assert.equal(previews.length, 1, 'dragging previews the moved key');
    assert.equal(changes.length, 0, 'no commit while the drag is live');
    assert.ok(Math.abs(previews[0][0].t - 0.5) < 0.01);
    assert.ok(Math.abs(previews[0][0].v - 5) < 0.2);

    canvas.dispatch('pointerup', { pointerId: 7, clientX: 149, clientY: 45 });
    assert.equal(changes.length, 1, 'releasing the drag commits once');

    // A cancelled drag must restore the original keys through a final commit
    // so the live-preview edit session is closed rather than left pending.
    const cancelPreviews = [];
    const cancelChanges = [];
    const cancelControl = editor._buildCurveControl(
        original,
        { label: 'Size over lifetime', minValue: 0, maxValue: 10 },
        (next) => cancelChanges.push(next),
        { onInput: (next) => cancelPreviews.push(next) }
    );
    const cancelCanvas = cancelControl.querySelector('.ce-curve-canvas');
    cancelCanvas.dispatch('pointerdown', { button: 0, pointerId: 8, clientX: 26, clientY: 82 });
    cancelCanvas.dispatch('pointermove', { pointerId: 8, clientX: 149, clientY: 45 });
    cancelCanvas.dispatch('pointercancel', { pointerId: 8 });
    assert.equal(cancelChanges.length, 1);
    assert.deepEqual(cancelChanges[0], [{ t: 0, v: 0 }, { t: 1, v: 10 }],
        'cancel commits the original keys back');
});

test('curve context menu removal keeps at least one key', (t) => {
    installDOM(t);
    const editor = createEditor();
    const changes = [];
    const single = editor._buildCurveControl(
        [{ t: 0.5, v: 5 }],
        { label: 'Size over lifetime', minValue: 0, maxValue: 10 },
        (next) => changes.push(next),
        {}
    );
    assert.equal(single.querySelector('.ce-curve-canvas').getAttribute('data-grid-long-press'), 'off',
        'a finger resting on a key before dragging it must not delete it');
    // The only key sits at t=0.5, v=5 → pixel (149, 45).
    single.querySelector('.ce-curve-canvas')
        .dispatch('contextmenu', { clientX: 149, clientY: 45 });
    assert.equal(changes.length, 0, 'the last key cannot be removed');

    const pair = editor._buildCurveControl(
        [{ t: 0, v: 0 }, { t: 1, v: 10 }],
        { label: 'Size over lifetime', minValue: 0, maxValue: 10 },
        (next) => changes.push(next),
        {}
    );
    pair.querySelector('.ce-curve-canvas')
        .dispatch('contextmenu', { clientX: 26, clientY: 82 });
    assert.equal(changes.length, 1, 'removal still works above one key');
    assert.deepEqual(changes[0], [{ t: 1, v: 10 }]);
});

test('gradient stop row exposes an exact position input', (t) => {
    installDOM(t);
    const editor = createEditor();
    const changes = [];
    const control = editor._buildGradientControl(
        { id: 'component-3' },
        'colorOverLife',
        [{ t: 0, color: '#ff0000' }, { t: 1, color: '#00ff00' }],
        (next) => changes.push(next)
    );
    const positionInput = control.querySelectorAll('.ce-curve-number')[0];
    assert.ok(positionInput, 'the selected stop has a position input');
    assert.equal(positionInput.value, '0');
    positionInput.value = '25';
    positionInput.dispatch('change');
    assert.equal(changes.length, 1);
    assert.ok(Math.abs(changes[0][0].t - 0.25) < 1e-9,
        'typing a percent moves the selected stop exactly');
    assert.equal(changes[0][0].color.toLowerCase().slice(0, 7), '#ff0000');
});

test('grouped fields render one collapsible section with modified-state defaults', (t) => {
    installDOM(t);
    const editor = createEditor();
    const definition = {
        type: 'probe',
        defaultProperties: { rate: 20, looping: true },
        propertySchema: {}
    };
    const section = {
        name: 'Emission',
        entries: [
            ['rate', { type: 'number', label: 'Rate', group: 'Emission' }],
            ['looping', { type: 'boolean', label: 'Looping', group: 'Emission' }]
        ]
    };
    const modified = editor._buildFieldGroup(
        { id: 'component-4', properties: { rate: 55 } }, definition, section, []);
    assert.equal(modified.tagName, 'DETAILS');
    assert.equal(modified.open, true, 'sections holding changed values start open');
    assert.ok(modified.querySelector('.ce-group-modified'), 'changed sections are marked');
    assert.equal(modified.querySelector('.ce-group-count').textContent, '2');
    assert.equal(modified.querySelectorAll('.ce-field').length, 2);

    const pristine = editor._buildFieldGroup(
        { id: 'component-4', properties: {} }, definition, section, []);
    assert.equal(pristine.open, false, 'untouched sections start collapsed');

    // A user toggle wins over the modified-state default on rebuild.
    modified.open = false;
    modified.dispatch('toggle');
    const rebuilt = editor._buildFieldGroup(
        { id: 'component-4', properties: { rate: 55 } }, definition, section, []);
    assert.equal(rebuilt.open, false, 'the stored toggle is preserved across rebuilds');
});

function createEditorWithFiles(files) {
    const modules = new Map([
        ['core.files', { api: files }],
        ['core.components', { api: {
            getComponents: () => [],
            listDefinitions: () => []
        } }]
    ]);
    return new ComponentEditor({ modules: {
        get: (id) => modules.get(id) || null,
        emit() {}
    } }, {
        target: { kind: 'object', id: 'entity-1' },
        targetKind: 'object'
    });
}

test('asset thumbnails preview local images and videos and fall back to kind icons', (t) => {
    installDOM(t);
    const hash = 'a'.repeat(64);
    const editor = createEditorWithFiles({
        getBlobUrl: (requested) => `/api/storage/blob/${requested}`
    });

    const image = editor._buildAssetThumbnail(
        { hash, name: 'photo.png', mimeType: 'image/png' });
    const imageMedia = image.querySelector('.ce-asset-thumb-media');
    assert.ok(imageMedia, 'a locally available image loads a preview');
    assert.equal(imageMedia.tagName, 'IMG');
    assert.equal(imageMedia.src, `/api/storage/blob/${hash}`);

    const video = editor._buildAssetThumbnail(
        { hash, name: 'clip.mp4', mimeType: 'video/mp4' });
    const videoMedia = video.querySelector('.ce-asset-thumb-media');
    assert.equal(videoMedia?.tagName, 'VIDEO');
    assert.equal(videoMedia.muted, true);
    assert.equal(videoMedia.preload, 'metadata');

    const model = editor._buildAssetThumbnail(
        { hash, name: 'ship.glb', mimeType: 'model/gltf-binary' });
    assert.equal(model.querySelector('.ce-asset-thumb-media'), null,
        'models keep the kind icon');
    assert.equal(model.querySelector('.ce-asset-thumb-icon').children[0].dataset.icon, 'model');

    const remote = editor._buildAssetThumbnail(
        { hash, name: 'far.png', mimeType: 'image/png', available: false });
    assert.equal(remote.querySelector('.ce-asset-thumb-media'), null,
        'remote-only assets never fetch bytes for a thumbnail');
});

function installIntersectionObserver(t) {
    const previous = globalThis.IntersectionObserver;
    const instances = [];
    globalThis.IntersectionObserver = class {
        constructor(callback) {
            this.callback = callback;
            this.targets = new Set();
            this.disconnects = 0;
            instances.push(this);
        }

        observe(element) { this.targets.add(element); }

        unobserve(element) { this.targets.delete(element); }

        disconnect() {
            this.disconnects++;
            this.targets.clear();
        }
    };
    t.after(() => {
        if (previous === undefined) delete globalThis.IntersectionObserver;
        else globalThis.IntersectionObserver = previous;
    });
    return instances;
}

test('picker thumbnail observers release their rows on rerender and retire on close', async (t) => {
    installDOM(t);
    const instances = installIntersectionObserver(t);
    const hash = 'b'.repeat(64);
    const editor = createEditorWithFiles({
        getBlobUrl: (requested) => `/api/storage/blob/${requested}`,
        listCurrentSpaceFiles: async () => [
            { hash, name: 'pic.png', mimeType: 'image/png', size: 10, available: true }
        ],
        listLocalStorageFiles: async () => []
    });
    const control = editor._buildAssetControl(
        { id: 'component-7', properties: {} }, 'texture', { assetKind: 'image/' }, null);
    const choose = control.querySelectorAll('button')
        .find((button) => button.textContent === 'Choose');

    choose.dispatch('click');
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(instances.length, 1, 'opening the picker creates one observer');
    assert.equal(editor._thumbObservers.size, 1);
    assert.equal(instances[0].targets.size, 1, 'the image row thumbnail is observed');

    const search = control.querySelector('.ce-search');
    search.value = 'pic';
    search.dispatch('input');
    assert.ok(instances[0].disconnects >= 1,
        'a list rerender drops the replaced rows from the observer');
    assert.equal(instances[0].targets.size, 1, 'the fresh rows are observed again');

    choose.dispatch('click');
    assert.equal(control.querySelector('.ce-asset-picker'), null, 'the picker closed');
    assert.equal(editor._thumbObservers.size, 0,
        'closing the picker retires its observer instead of keeping it for the editor lifetime');
});

test('a file field takes a file from the device without placing it in the world', async (t) => {
    installDOM(t);
    const stored = [];
    const editor = createEditorWithFiles({
        listCurrentSpaceFiles: async () => [],
        listLocalStorageFiles: async () => [],
        async storeFile(file) {
            stored.push(file.name);
            return { name: file.name, hash: 'c'.repeat(64), mimeType: file.type, size: 4 };
        },
        spawnFileEntity() { throw new Error('must not be placed in the world'); }
    });
    const notices = [];
    const get = editor.grid.modules.get.bind(editor.grid.modules);
    editor.grid.modules.get = (id) => id === 'core.ui'
        ? { api: { showNotification: (message) => notices.push(message) } }
        : get(id);
    const values = [];
    editor._setProperty = (_component, key, value) => values.push([key, value.name]);
    const control = editor._buildAssetControl(
        { id: 'component-8', properties: {} }, 'sound', { assetKind: 'audio' }, null);
    control.querySelectorAll('button').find((button) => button.textContent === 'Choose').dispatch('click');
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.ok(control.querySelector('.ce-asset-add'), 'an empty list still offers a way forward');

    const drop = (file) => {
        const event = { stopped: false, preventDefault() {}, stopPropagation() { this.stopped = true; },
            dataTransfer: { types: ['Files'], files: [file] } };
        control.dispatch('drop', event);
        return new Promise((resolve) => setTimeout(resolve, 0));
    };
    await drop({ name: 'bell.wav', type: 'audio/wav' });
    assert.deepEqual(values, [['sound', 'bell.wav']]);
    await drop({ name: 'notes.txt', type: 'text/plain' });
    assert.deepEqual(stored, ['bell.wav'], 'a file that cannot work here is never stored');
    assert.match(notices[0], /notes\.txt/);
});

test('sky gradient stop insertion preserves linear radiance and alpha', async (t) => {
    installDOM(t);
    const { createSpaceLightingComponentDefinition } = await import('../src/modules/core/components/builtins/SpaceLightingComponent.js');
    const { skyPaletteConfiguration, sampleSkyGradient } = await import('../src/modules/core/components/builtins/skyPalette.js');
    const schema = createSpaceLightingComponentDefinition().propertySchema.skyGradient;
    const original = [{ t: 0, color: '#ff000040' }, { t: 1, color: '#0000ffc0' }];
    for (const [options, expected] of [[schema, '#bc00bc80'], [{}, '#80008080']]) {
        const changes = [];
        const control = createEditor()._buildGradientControl(
            { id: 'sky-colors' }, 'skyGradient', original, (next) => changes.push(next), options);
        const bar = control.querySelector('.ce-gradient-bar');
        bar.dispatch('pointerdown', { button: 0, clientX: 140 });
        assert.equal(changes.length, 1);
        assert.equal(changes[0][1].color, expected);
        if (options !== schema) continue;
        assert.match(control.querySelector('.ce-gradient-fill').style.background, /in srgb-linear/);
        const before = skyPaletteConfiguration({ skyColorMode: 'gradient', skyGradient: original });
        const after = skyPaletteConfiguration({ skyColorMode: 'gradient', skyGradient: changes[0] });
        for (const elevation of [0, 0.2, 0.5, 0.8, 1]) {
            const y = Math.sin(elevation * Math.PI / 2);
            const a = sampleSkyGradient(y, before);
            const b = sampleSkyGradient(y, after);
            a.forEach((channel, index) => assert.ok(Math.abs(channel - b[index]) < 0.003,
                'inserting a stop preserves sampled RGBA within 8-bit serialization precision'));
        }
    }
});

test('specific user picker adds known identities or pasted keys, deduplicates, removes, and honors read-only mode', (t) => {
    installDOM(t);
    const key = `04${'a'.repeat(128)}`;
    const offlineKey = `04${'b'.repeat(128)}`;
    const editor = createEditor();
    const get = editor.grid.modules.get;
    editor.grid.modules.get = (id) => id === 'core.users' ? { api: {
        getKnownPeers: () => [{ publicKey: key, name: '<Alex>' }]
    } } : get(id);
    const writes = [];
    editor._setProperty = (_component, _key, value) => writes.push(value);
    const component = { id: 'users', type: 'space-users' };
    let control = editor._buildUserListControl(component, 'identityDiscExemptUsers', []);
    const select = control.querySelector('select');
    assert.ok(select.children.some((option) => option.value === key && option.textContent.includes('<Alex>')));
    select.value = key;
    select.dispatch('change');
    buttonWithText(control, 'Add user exemption').dispatch('click');
    assert.deepEqual(writes, [[key]]);
    control = editor._buildUserListControl(component, 'identityDiscExemptUsers', [key]);
    control.querySelector('input').value = key;
    buttonWithText(control, 'Add user exemption').dispatch('click');
    assert.equal(writes.length, 1, 'duplicate entries are ignored');
    control.querySelector('input').value = 'a display name';
    buttonWithText(control, 'Add user exemption').dispatch('click');
    assert.equal(writes.length, 1, 'partial names cannot exempt the wrong identity');
    control.querySelector('input').value = offlineKey;
    buttonWithText(control, 'Add user exemption').dispatch('click');
    assert.deepEqual(writes.at(-1), [key, offlineKey]);
    buttonWithText(control, 'Remove').dispatch('click');
    assert.deepEqual(writes.at(-1), []);
    editor.readOnly = true;
    control = editor._buildUserListControl(component, 'identityDiscExemptUsers', [offlineKey]);
    assert.ok(control.querySelectorAll('button').every((button) => button.disabled));
    assert.equal(control.querySelector('select').disabled, true);
    assert.equal(control.querySelector('input').disabled, true);
});


test('required module purposes are editable per entry and survive editor reconstruction', (t) => {
    installDOM(t);
    const editor = createEditor();
    editor.grid.modules.getInstalled = () => [];
    const entries = [
        { moduleId: 'ext.dependency', purpose: 'Migrated purpose', url: 'https://example.com/dep.js', integrity: 'pin' },
        { moduleId: 'ext.game', purpose: '', artifact: { hash: 'source-hash', shareCapability: { signed: true } }, custom: 42 }
    ];
    const component = { id: 'requirement', properties: { modules: entries } };
    const writes = [];
    editor._setProperty = (target, key, value) => {
        assert.equal(target, component);
        assert.equal(key, 'modules');
        writes.push(value);
    };
    let control = editor._buildModuleListControl(component, 'modules', entries);
    let fields = control.querySelectorAll('textarea');
    assert.equal(fields.length, 2);
    assert.equal(fields[0].value, 'Migrated purpose');
    assert.equal(fields[1].getAttribute('aria-label'), 'Purpose for ext.game');
    fields[1].value = 'Runs the puzzle <rules> & score display';
    fields[1].dispatch('change');
    assert.deepEqual(writes.at(-1), [entries[0], { ...entries[1], purpose: fields[1].value }]);
    assert.equal(entries[1].purpose, '', 'editing does not mutate the saved snapshot');
    control = editor._buildModuleListControl(component, 'modules', JSON.parse(JSON.stringify(writes.at(-1))));
    fields = control.querySelectorAll('textarea');
    assert.equal(fields[0].value, 'Migrated purpose');
    assert.equal(fields[1].value, 'Runs the puzzle <rules> & score display');
    editor.readOnly = true;
    control = editor._buildModuleListControl(component, 'modules', writes.at(-1));
    assert.ok(control.querySelectorAll('textarea').every((field) => field.disabled));
});


test('target picker filters scene names without committing search text and supports keyboard choice', (t) => {
    installDOM(t);
    const editor = createEditor();
    const changes = [];
    const control = editor._buildObjectRefControl(null, (next) => changes.push(next));
    const input = control.querySelector('input');
    assert.equal(input.getAttribute('role'), 'combobox');
    input.dispatch('focus');
    assert.equal(input.getAttribute('aria-expanded'), 'true');
    input.value = 'cuB';
    input.dispatch('input');
    assert.deepEqual(changes, []);
    const options = control.querySelectorAll('.ce-target-picker-option');
    assert.equal(options.length, 1);
    assert.match(options[0].textContent, /Cube/);
    input.dispatch('keydown', { key: 'ArrowDown' });
    input.dispatch('keydown', { key: 'Enter' });
    assert.deepEqual(changes, ['entity-2']);
    assert.match(input.value, /Cube/);
    input.value = 'no match';
    input.dispatch('input');
    assert.equal(control.querySelectorAll('.ce-target-picker-option').length, 0);
    input.dispatch('keydown', { key: 'Escape' });
    assert.deepEqual(changes, ['entity-2']);
    assert.match(input.value, /Cube/);
    assert.equal(input.getAttribute('aria-expanded'), 'false');
});

test('component reference searches selected object components and preserves missing saved IDs', (t) => {
    installDOM(t);
    const editor = createEditor();
    const changes = [];
    const control = editor._buildComponentRefControl(
        { componentId: 'unavailable-component' }, (next) => changes.push(next));
    const inputs = control.querySelectorAll('input');
    assert.match(inputs[1].value, /unavailable-component.*missing/);
    inputs[0].dispatch('focus');
    inputs[0].value = 'Cube';
    inputs[0].dispatch('input');
    inputs[0].dispatch('keydown', { key: 'Enter' });
    assert.deepEqual(changes, []);
    inputs[1].dispatch('focus');
    inputs[1].value = 'Probe';
    inputs[1].dispatch('input');
    inputs[1].dispatch('keydown', { key: 'Enter' });
    assert.deepEqual(changes, [{ objectId: 'entity-2', componentId: 'component-2' }]);
});

test('read-only reference pickers cannot open or commit a target', (t) => {
    installDOM(t);
    const editor = createEditor({ readOnly: true });
    const changes = [];
    const control = editor._buildComponentRefControl(null, (next) => changes.push(next));
    for (const input of control.querySelectorAll('input')) {
        assert.equal(input.disabled, true);
        input.dispatch('focus');
        input.dispatch('keydown', { key: 'Enter' });
        assert.equal(input.getAttribute('aria-expanded'), 'false');
    }
    assert.deepEqual(changes, []);
});

test('cross-object actions browse compatible components and keep incomplete choices in drafts', (t) => {
    installDOM(t);
    const editor = createEditor();
    editor.render = () => {};
    editor.apiOverride = {
        listDefinitions: () => [
            { type: 'audio-source', displayName: 'Audio Source' },
            { type: 'light', displayName: 'Light' }
        ],
        getComponents: ({ id }) => id === 'entity-2' ? [
            { id: 'cube-audio', type: 'audio-source' }, { id: 'cube-light', type: 'light' }
        ] : []
    };
    const owner = { id: 'owner' };
    let actions = [{ id: 'action', type: 'play-audio', target: {
        kind: 'component', objectId: 'self', componentId: 'old-audio'
    } }];
    const update = (next) => { actions = next; };
    const build = () => editor._buildActionsControl(owner, 'actions', actions, [], update);
    let control = build();
    const scope = control.querySelector('.ce-action-grid').querySelector('select');
    scope.value = 'object';
    scope.dispatch('change');
    assert.equal(actions[0].target.objectId, 'self', 'empty targets never reach persistence');
    control = build();
    let input = control.querySelector('input');
    input.dispatch('focus');
    input.value = 'Cube';
    input.dispatch('input');
    input.dispatch('keydown', { key: 'Enter' });
    assert.equal(actions[0].target.objectId, 'self', 'object selection waits for a component');
    control = build();
    input = control.querySelector('.ce-component-target').querySelector('input');
    input.dispatch('focus');
    const labels = control.querySelector('.ce-component-target')
        .querySelectorAll('.ce-target-picker-option').map((option) => option.textContent);
    assert.ok(labels.some((label) => label.includes('Audio Source')));
    assert.ok(!labels.some((label) => label.includes('Light')));
    input.value = 'audio';
    input.dispatch('input');
    input.dispatch('keydown', { key: 'Enter' });
    assert.deepEqual(actions[0].target, {
        kind: 'component', objectId: 'entity-2', componentId: 'cube-audio'
    });
    control = build();
    input = control.querySelector('input');
    input.value = 'unfinished search';
    input.dispatch('input');
    input.dispatch('keydown', { key: 'Enter' });
    assert.equal(actions[0].target.objectId, 'entity-2', 'arbitrary search is not an ID commit');
    input.dispatch('keydown', { key: 'Escape' });
    assert.match(input.value, /Cube/);
});

test('actions start useful, read as a sentence, and follow a component dropped from another object', (t) => {
    installDOM(t);
    const editor = createEditor();
    editor.render = () => {};
    const door = { type: 'door', displayName: 'Door', actions: {
        play: { displayName: 'Play' }, toggle: { displayName: 'Open or close' }
    } };
    const remote = [{ id: 'cube-light', type: 'light' }];
    editor.apiOverride = {
        listDefinitions: () => [door, { type: 'light', displayName: 'Light', category: 'Appearance' }],
        getComponents: ({ id }) => id === 'entity-2' ? remote : []
    };
    editor.grid.modules.get('core.entities').api.get = (id) =>
        id === 'entity-2' ? { id, type: 'core:cube', data: { name: 'Cube' } } : null;
    const owner = { id: 'owner', type: 'trigger', properties: { event: 'interact', activation: 'single-click' } };
    const components = [owner, { id: 'door-1', type: 'door' }, { id: 'door-2', type: 'door' }];
    let actions = [];
    const build = () => editor._buildActionsControl(
        owner, 'actions', actions, components, (next) => { actions = next; });
    build().children.at(-1).dispatch('click');
    assert.equal(actions[0].actionName, 'toggle', 'a new action opens or closes the door');
    assert.equal(actions[0].target.componentId, 'door-1');

    let control = build();
    const type = control.querySelector('.ce-action-head').querySelector('select');
    assert.equal(type.value, 'run:door-1:toggle');
    assert.match(control.querySelector('.ce-actions-sentence').textContent,
        /^When clicked, run “Open or close” from Door on this object\.$/);
    type.value = 'run:door-2:play';
    type.dispatch('change');
    assert.equal(actions[0].target.componentId, 'door-2');
    assert.equal(actions[0].actionName, 'play');
    assert.match(build().querySelector('.ce-actions-sentence').textContent, /“Play” from Door 2 on/);

    actions = [{ id: 'a', type: 'toggle-component', target: {
        kind: 'component', objectId: 'self', componentId: 'door-1'
    } }];
    build().querySelector('.ce-component-target').dispatch('drop', { dataTransfer: {
        getData: (mime) => mime === COMPONENT_TARGET_DRAG_MIME ? JSON.stringify({
            componentId: 'cube-light', target: { kind: 'object', id: 'entity-2' }
        }) : ''
    } });
    assert.deepEqual(actions[0].target, {
        kind: 'component', objectId: 'entity-2', componentId: 'cube-light'
    }, 'the drop brings its object along');
    assert.match(build().querySelector('.ce-actions-sentence').textContent, /turn on or off Light on Cube\.$/);
});

async function targetDefinitions() {
    const modules = await Promise.all([
        import('../src/modules/core/components/builtins/ParentAttachmentComponent.js'),
        import('../src/modules/core/components/builtins/PortalSpawnComponent.js'),
        import('../src/modules/core/physics/index.js'),
        import('../src/modules/core/navigation/NavigationComponents.js'),
        import('../src/modules/core/components/builtins/TriggerComponent.js'),
        import('../src/modules/core/components/builtins/TimerSequenceComponent.js'),
        import('../src/modules/core/components/builtins/StateMachineComponent.js'),
        import('../src/modules/core/components/builtins/ModelAnimationComponent.js'),
        import('../src/modules/core/components/builtins/TransformAnimatorComponent.js'),
        import('../src/modules/core/components/builtins/TimelineComponent.js')
    ]);
    return modules.flatMap((module) => Object.entries(module)
        .filter(([name]) => /^create.*ComponentDefinition$/.test(name))
        .map(([, factory]) => factory()));
}

function actualTargetEditor(definitions, { readOnly = false, targetKind = 'object' } = {}) {
    const records = [
        { id: 'body-target', type: 'rigid-body' },
        { id: 'sensor-target', type: 'ai-perception' },
        { id: 'audio-target', type: 'audio-source' },
        { id: 'model-target', type: 'model-animation' },
        { id: 'camera-target', type: 'camera' },
        { id: 'alternate-camera', type: 'camera' }
    ];
    const spaceRecords = [{ id: 'mesh-target', type: 'navigation-mesh' }];
    const entities = [{ id: 'entity-2', type: 'core:cube', data: { name: 'Named target' } }];
    const api = {
        listDefinitions: () => [...definitions, { type: 'rigid-body', displayName: 'Rigid Body' },
            { type: 'audio-source', displayName: 'Audio Source' }, { type: 'camera', displayName: 'Camera' }],
        getComponents: (target) => target?.kind === 'space' ? spaceRecords : target?.id === 'entity-2' ? records : []
    };
    const modules = new Map([
        ['core.entities', { api: { getAll: () => entities } }],
        ['core.spaces', { api: { getActiveLayer: () => 0, getActiveEntityIds: () => new Set(['entity-2']) } }],
        ['core.components', { api }]
    ]);
    const editor = new ComponentEditor({ modules: { get: (id) => modules.get(id), emit() {} } }, {
        target: { kind: targetKind, id: targetKind === 'space' ? '0' : 'entity-1' }, api, readOnly
    });
    editor.render = () => {};
    return editor;
}

function chooseTarget(control, inputIndex, query) {
    const input = control.querySelectorAll('input')[inputIndex];
    input.dispatch('focus');
    input.value = query;
    input.dispatch('input');
    input.dispatch('keydown', { key: 'Enter' });
}

test('actual parent, portal, physics and navigation fields render searchable pickers and store valid references', async (t) => {
    installDOM(t);
    const definitions = await targetDefinitions();
    const editor = actualTargetEditor(definitions);
    const cases = [
        ['parent-attachment', 'parentObjectId', 'Named target', 'entity-2'],
        ['portal-spawn', 'targetObjectId', 'Named target', 'entity-2'],
        ['physics-joint', 'bodyA', 'Rigid Body', { objectId: 'entity-2', componentId: 'body-target' }],
        ['physics-joint', 'bodyB', 'Rigid Body', { objectId: 'entity-2', componentId: 'body-target' }],
        ['navigation-agent', 'targetObject', 'Named target', 'entity-2'],
        ['navigation-agent', 'navigationMesh', 'Navigation Mesh', { componentId: 'mesh-target' }],
        ['navigation-obstacle', 'navigationMesh', 'Navigation Mesh', { componentId: 'mesh-target' }],
        ['behavior-tree', 'perceptionSensor', 'AI Perception', { objectId: 'entity-2', componentId: 'sensor-target' }]
    ];
    for (const [type, key, query, expected] of cases) {
        const definition = definitions.find((entry) => entry.type === type);
        assert.ok(definition, type);
        const component = { id: `owner-${type}`, type, properties: structuredClone(definition.defaultProperties) };
        let written;
        editor._setProperty = (_component, _key, next) => { written = next; };
        const control = editor._buildField(component, definition, key, definition.propertySchema[key], [component]);
        const inputs = control.querySelectorAll('input');
        const comboboxes = inputs.filter((input) => input.getAttribute('role') === 'combobox');
        assert.equal(comboboxes.length, typeof expected === 'string' ? 1 : 2, `${type}.${key}`);
        const picker = control.querySelector('.ce-ref-control');
        chooseTarget(picker, 0, key === 'navigationMesh' ? 'This space' : 'Named target');
        if (typeof expected !== 'string') chooseTarget(picker, 1, query);
        assert.deepEqual(written, expected, `${type}.${key} stores its existing serialized shape`);
        assert.ok(!JSON.stringify(written).includes('object:entity-2'), 'picker keys never persist');
    }
});

test('typed component IDs cannot bypass actual physics and navigation type filters', async (t) => {
    installDOM(t);
    const definitions = await targetDefinitions();
    const editor = actualTargetEditor(definitions);
    const cases = [
        ['physics-joint', 'bodyA', 'audio-target', 'Named target', 'body-target', { objectId: 'entity-2', componentId: 'body-target' }],
        ['physics-joint', 'bodyB', 'audio-target', 'Named target', 'body-target', { objectId: 'entity-2', componentId: 'body-target' }],
        ['navigation-agent', 'navigationMesh', 'body-target', 'This space', 'mesh-target', { componentId: 'mesh-target' }],
        ['navigation-obstacle', 'navigationMesh', 'body-target', 'This space', 'mesh-target', { componentId: 'mesh-target' }],
        ['behavior-tree', 'perceptionSensor', 'body-target', 'Named target', 'sensor-target', { objectId: 'entity-2', componentId: 'sensor-target' }]
    ];
    for (const [type, key, incompatibleId, host, compatibleId, expected] of cases) {
        const definition = definitions.find((entry) => entry.type === type);
        const component = { id: `owner-${type}`, type, properties: structuredClone(definition.defaultProperties) };
        const writes = [];
        editor._setProperty = (_component, _key, next) => writes.push(next);
        const control = editor._buildField(component, definition, key, definition.propertySchema[key], [component]);
        chooseTarget(control, 0, 'Named target');
        const input = control.querySelectorAll('input')[1];
        const componentPicker = control.querySelectorAll('.ce-target-picker')[1];
        input.dispatch('focus');
        input.value = incompatibleId;
        input.dispatch('input');
        assert.equal(componentPicker.querySelectorAll('.ce-target-picker-option').length, 0, `${type}.${key} must not offer the incompatible ID`);
        input.dispatch('keydown', { key: 'ArrowDown' });
        input.dispatch('keydown', { key: 'Enter' });
        assert.deepEqual(writes, [], `${type}.${key} must not persist the incompatible ID`);
        chooseTarget(control, 0, host);
        chooseTarget(control, 1, compatibleId);
        assert.deepEqual(writes, [expected], `${type}.${key} still accepts a pasted compatible ID`);
    }
});

test('custom component IDs remain supported for unavailable hosts and are rechecked at selection', async (t) => {
    installDOM(t);
    const editor = actualTargetEditor(await targetDefinitions());
    const writes = [];
    let control = editor._buildComponentRefControl(
        { objectId: 'unavailable-object', componentId: 'saved-body' }, (next) => writes.push(next),
        { componentTypes: ['rigid-body'] });
    let input = control.querySelectorAll('input')[1];
    assert.match(input.value, /saved-body.*missing/);
    input.dispatch('focus');
    input.value = 'unavailable-body';
    input.dispatch('input');
    assert.match(control.querySelectorAll('.ce-target-picker')[1].querySelector('.ce-target-picker-option').textContent, /Use ID: unavailable-body/);
    input.dispatch('keydown', { key: 'ArrowDown' });
    input.dispatch('keydown', { key: 'Enter' });
    assert.deepEqual(writes, [{ objectId: 'unavailable-object', componentId: 'unavailable-body' }]);

    writes.length = 0;
    control = editor._buildComponentRefControl(null, (next) => writes.push(next), { componentTypes: ['rigid-body'] });
    chooseTarget(control, 0, 'Named target');
    input = control.querySelectorAll('input')[1];
    input.dispatch('focus');
    input.value = 'newly-available-audio';
    input.dispatch('input');
    assert.match(control.querySelectorAll('.ce-target-picker')[1].querySelector('.ce-target-picker-option').textContent, /Use ID/);
    editor._api().getComponents({ kind: 'object', id: 'entity-2' })
        .push({ id: 'newly-available-audio', type: 'audio-source' });
    input.dispatch('keydown', { key: 'ArrowDown' });
    input.dispatch('keydown', { key: 'Enter' });
    assert.deepEqual(writes, [], 'a newly known incompatible component cannot commit through a stale custom option');
});

test('cross-object audio action IDs cannot bypass compatibility filtering', async (t) => {
    installDOM(t);
    const editor = actualTargetEditor(await targetDefinitions());
    const actions = [{ id: 'audio-action', type: 'play-audio', target: {
        kind: 'component', objectId: 'entity-2', componentId: 'audio-target'
    } }];
    const writes = [];
    const control = editor._buildActionsControl({ id: 'owner' }, 'actions', actions, [], (next) => writes.push(next));
    const componentPicker = control.querySelector('.ce-component-target');
    const input = componentPicker.querySelector('input');
    input.dispatch('focus');
    input.value = 'model-target';
    input.dispatch('input');
    assert.equal(componentPicker.querySelectorAll('.ce-target-picker-option').length, 0);
    input.dispatch('keydown', { key: 'ArrowDown' });
    input.dispatch('keydown', { key: 'Enter' });
    assert.deepEqual(writes, []);
    assert.equal(actions[0].target.componentId, 'audio-target');
    input.value = 'unavailable-audio';
    input.dispatch('input');
    input.dispatch('keydown', { key: 'ArrowDown' });
    input.dispatch('keydown', { key: 'Enter' });
    assert.equal(writes.at(-1)[0].target.componentId, 'unavailable-audio', 'unknown external IDs remain usable');
});

test('actual Navigation Mesh source list and Look At behavior use the shared object picker', async (t) => {
    installDOM(t);
    const definitions = await targetDefinitions();
    const { STARTER_BEHAVIORS } = await import('../src/modules/core/components/builtins/StarterBehaviors.js');
    const { createBehaviorComponentDefinition } = await import('../src/modules/core/components/builtins/BehaviorComponent.js');
    const editor = actualTargetEditor(definitions, { targetKind: 'space' });
    const mesh = definitions.find((entry) => entry.type === 'navigation-mesh');
    const component = { id: 'mesh', type: mesh.type, properties: { ...mesh.defaultProperties, sourceObjects: [] } };
    let written;
    editor._setProperty = (_component, _key, next) => { written = next; };
    const control = editor._buildField(component, mesh, 'sourceObjects', mesh.propertySchema.sourceObjects, [component]);
    chooseTarget(control, 0, 'Named target');
    assert.deepEqual(written, ['entity-2']);

    const behavior = STARTER_BEHAVIORS.find((entry) => entry.type === 'look-at');
    const behaviorDefinition = createBehaviorComponentDefinition();
    editor.apiOverride.listBehaviors = () => [behavior];
    const look = { id: 'look', type: 'behavior', properties: {
        ...behaviorDefinition.defaultProperties, behaviorType: 'look-at',
        properties: { ...behavior.defaultProperties, target: 'object' }
    } };
    const fields = editor._buildField(look, behaviorDefinition, 'properties',
        behaviorDefinition.propertySchema.properties, [look]);
    chooseTarget(fields.querySelector('.ce-ref-control'), 0, 'Named target');
    assert.equal(written.objectId, 'entity-2');
});

test('canonical component reference selection updates scope and clears stale host metadata', async (t) => {
    installDOM(t);
    const editor = actualTargetEditor(await targetDefinitions());
    let written;
    const control = editor._buildSchemaValueControl({ kind: 'component', scope: 'self',
        componentId: 'missing', state: 'missing', extension: 7 },
    { type: 'reference', targetKind: 'component' }, (next) => { written = next; });
    chooseTarget(control, 0, 'This space');
    chooseTarget(control, 1, 'Navigation Mesh');
    assert.equal(written.scope, 'space');
    assert.equal(written.spaceId, '0');
    assert.equal(written.componentId, 'mesh-target');
    assert.equal(written.objectId, undefined);
    assert.equal(written.extension, 7);
});

test('every actual action-list component and State Machine action slot exposes searchable target fields', async (t) => {
    installDOM(t);
    const definitions = await targetDefinitions();
    const editor = actualTargetEditor(definitions);
    const action = { id: 'cue', type: 'toggle-component',
        target: { kind: 'component', objectId: 'entity-2', componentId: 'audio-target' } };
    for (const definition of definitions) {
        for (const [key, schema] of Object.entries(definition.propertySchema || {})) {
            if (schema.type !== 'actions') continue;
            const component = { id: `owner-${definition.type}`, type: definition.type,
                properties: { ...definition.defaultProperties, [key]: [action] } };
            const control = editor._buildField(component, definition, key, schema, [component]);
            assert.equal(control.querySelectorAll('.ce-target-picker').length, 2, `${definition.type}.${key}`);
        }
    }
    const state = definitions.find((definition) => definition.type === 'state-machine');
    const component = { id: 'owner-state', type: state.type, properties: {
        ...state.defaultProperties, states: [{ name: 'idle', onEnter: [action], onExit: [action] }],
        transitions: [{ id: 'transition', from: 'idle', to: 'idle', event: 'go', actions: [action] }]
    } };
    const fields = editor._buildField(component, state, 'states', state.propertySchema.states, [component]);
    assert.equal(fields.querySelectorAll('.ce-component-target').length, 3);
    assert.equal(fields.querySelectorAll('.ce-target-picker').length, 6);
});

test('Visual Graph component arguments are searchable and remain restricted to their runtime host', async (t) => {
    installDOM(t);
    const { VisualGraphSession } = await import('../src/modules/core/components/VisualGraphEditorWindow.js');
    const editor = actualTargetEditor(await targetDefinitions());
    const graph = new VisualGraphSession({ grid: editor.grid }, { targetKind: 'object', targetId: 'entity-2', componentId: 'graph' });
    let written;
    const control = graph._componentPicker('audio-target', (next) => { written = next; });
    assert.equal(control.querySelector('input').getAttribute('role'), 'combobox');
    chooseTarget(control, 0, 'camera-target');
    assert.equal(written, 'camera-target');
    control.querySelector('input').dispatch('focus');
    const labels = control.querySelectorAll('.ce-target-picker-option').map((option) => option.textContent);
    assert.ok(!labels.some((label) => label.includes('Navigation Mesh')), 'space components are not sibling graph targets');
    const bound = graph._valueEditor({ from: 'variables', path: 'picked.id' }, 'component-id', () => {});
    assert.equal(bound.querySelector('.ce-target-picker'), null, 'dynamic bindings remain dynamic');
    const { visualGraphOperation } = await import('../src/modules/core/components/VisualGraphModel.js');
    assert.equal(visualGraphOperation('queries.object').args[0].kind, 'object-id');
    assert.equal(visualGraphOperation('queries.objectByLabel').args[0].kind, 'object-label');
    const object = graph._valueEditor(null, 'object-id', (next) => { written = next; });
    chooseTarget(object, 0, 'Named target');
    assert.equal(written, 'entity-2');
    editor.grid.modules.get('core.entities').api.getAll()[0].data.displayLabel = 'Explicit label';
    const label = graph._valueEditor('', 'object-label', (next) => { written = next; });
    chooseTarget(label, 0, 'Explicit label');
    assert.equal(written, 'Explicit label', 'label queries preserve the label contract rather than writing an ID');
});

test('actual Timeline fields expose camera, media, clip-binding and action targets without altering cue data', async (t) => {
    installDOM(t);
    const definitions = await targetDefinitions();
    const editor = actualTargetEditor(definitions);
    const definition = definitions.find((entry) => entry.type === 'timeline');
    const action = { id: 'cue', type: 'toggle-component',
        target: { kind: 'component', objectId: 'entity-2', componentId: 'audio-target' } };
    const timeline = { id: 'timeline', version: 1, duration: 3, extension: 'keep', tracks: [
        { id: 'camera', kind: 'camera', cameraId: 'camera-target', duration: 1 },
        { id: 'audio', kind: 'audio', target: { kind: 'component', objectId: 'entity-2', componentId: 'audio-target' }, payload: { kept: true } },
        { id: 'model', kind: 'model-animation', target: { kind: 'component', objectId: 'entity-2', componentId: 'model-target' } },
        { id: 'action', kind: 'action', actions: [action] }
    ] };
    const library = { version: 1, clips: [{ id: 'clip', tracks: [
        { id: 'object-track', binding: { target: { kind: 'object', scope: 'space', objectId: 'entity-2' } } },
        { id: 'component-track', binding: { target: { kind: 'component', scope: 'space', objectId: 'entity-2', componentId: 'audio-target' } } }
    ], events: [{ name: 'finish', actions: [action] }] }], timelines: [timeline] };
    const component = { id: 'owner-timeline', type: definition.type,
        properties: { ...definition.defaultProperties, timelineAsset: timeline, sourceAssets: library } };
    let written;
    editor._setProperty = (_owner, key, value) => { written = { key, value }; };
    const fields = editor._buildField(component, definition, 'timelineAsset', definition.propertySchema.timelineAsset, [component]);
    assert.equal(fields.querySelectorAll('.ce-target-picker').length, 8);
    const camera = fields.querySelector('.ce-ref-control');
    chooseTarget(camera, 0, 'Named target');
    // Select the current component explicitly after switching host; camera id remains a scalar.
    chooseTarget(camera, 1, 'alternate-camera');
    assert.equal(written.value.tracks[0].cameraId, 'alternate-camera');
    assert.equal(written.value.extension, 'keep');
    assert.deepEqual(written.value.tracks.slice(1), timeline.tracks.slice(1));
    const sourceFields = editor._buildField(component, definition, 'sourceAssets', definition.propertySchema.sourceAssets, [component]);
    assert.equal(sourceFields.querySelectorAll('.ce-target-picker').length, 13);
    const object = sourceFields.querySelector('.ce-ref-control');
    chooseTarget(object, 0, 'This object');
    assert.equal(written.key, 'sourceAssets');
    assert.equal(written.value.clips[0].tracks[0].binding.target.objectId, 'self');
    assert.deepEqual(written.value.timelines, library.timelines, 'unrelated timeline data survives target edits');
    assert.equal(component.properties.sourceAssets.clips[0].tracks[0].binding.target.objectId, 'entity-2', 'input values are never mutated');
});

test('World UI and VFX Graph documents are edited as JSON and refuse a broken one', async (t) => {
    installDOM(t);
    const { createWorldUIComponentDefinition } =
        await import('../src/modules/core/components/builtins/WorldUIComponent.js');
    const { createVFXGraphComponentDefinition } =
        await import('../src/modules/core/components/builtins/RenderingFamilyComponents.js');
    const { ComponentRegistry } = await import('../src/modules/core/components/ComponentRegistry.js');
    const registry = new ComponentRegistry();
    for (let [definition, key] of [
        [createWorldUIComponentDefinition(), 'document'],
        [createVFXGraphComponentDefinition(), 'asset']
    ]) {
        const editor = createEditor();
        const saved = [];
        editor._setProperty = (_component, property, value) => saved.push([property, value]);
        // The registered definition is what the editor receives.
        registry.register(definition);
        definition = registry.get(definition.type);
        const component = { id: 'c', type: definition.type, properties: structuredClone(definition.defaultProperties) };
        const box = editor._buildField(component, definition, key, definition.propertySchema[key], [component])
            .querySelector('textarea');
        assert.ok(box, `${definition.type} shows a JSON box`);
        assert.deepEqual(JSON.parse(box.value), component.properties[key]);
        let problem = '';
        box.setCustomValidity = (message) => { problem = message; };
        for (const broken of ['{"version":', '"text"', 'null', '[]',
            // World UI's own validator refuses a version it does not know.
            // Leaving out initialFocus brings back the default, which names a
            // button this document no longer has.
            ...(key === 'document' ? ['{"version":99}', '{"root":{"id":"root","type":"canvas","children":[]}}'] : [])]) {
            box.value = broken;
            box.dispatch('change');
            assert.ok(problem, `${definition.type} explains ${broken}`);
            assert.equal(box.value, broken, 'the typed text stays to be corrected');
        }
        assert.deepEqual(saved, []);
        if (key === 'document') assert.match(problem, /unknown node 'action'.*keeps its default/);
        const next = { ...component.properties[key], id: 'renamed' };
        box.value = JSON.stringify(next);
        box.dispatch('change');
        assert.equal(problem, '');
        assert.deepEqual(saved, [[key, next]], 'a valid document is saved as an object');
        if (key !== 'document') continue;
        // A document that leaves keys out is sent the way it will be stored.
        // Otherwise the store fills the gaps, sees a different record, and
        // refuses the save as a conflicting edit.
        const short = { initialFocus: '', root: { id: 'root', type: 'canvas', children: [] } };
        box.value = JSON.stringify(short);
        box.dispatch('change');
        const stored = registry.prepare({
            ...component, version: definition.version, properties: { ...component.properties, [key]: short }
        }).component.properties[key];
        assert.deepEqual(saved.at(-1), [key, stored]);
        assert.equal(stored.width, 640);
        assert.deepEqual(stored.root.children, []);
    }
});

test('a trigger never targets itself unless it is chosen by hand', (t) => {
    installDOM(t);
    const editor = createEditor();
    editor.render = () => {};
    editor.apiOverride = {
        listDefinitions: () => [{ type: 'trigger', displayName: 'Trigger / Actions' }],
        getComponents: () => []
    };
    const owner = { id: 'owner', type: 'trigger', properties: { event: 'interact' } };
    let actions = [{ id: 'a', type: 'wait', seconds: 1 }];
    const build = () => editor._buildActionsControl(owner, 'actions', actions, [owner], (next) => { actions = next; });
    const choose = (index, value) => {
        const select = build().querySelector('.ce-action').querySelectorAll('select')[index];
        select.value = value;
        select.dispatch('change');
    };
    const scope = () => build().querySelector('.ce-action').querySelectorAll('select')[1]?.value;

    choose(0, 'toggle-component');
    assert.equal(actions[0].type, 'wait', 'nothing is saved until a target is chosen');
    assert.equal(scope(), 'object', 'it asks for another object');
    choose(0, 'disable-component');
    assert.equal(scope(), 'object', 'changing the action keeps asking');
    choose(0, 'wait');
    choose(0, 'emit-message');
    assert.equal(actions[0].target.objectId, 'self', 'waiting forgets the unanswered object');
    assert.equal(scope(), 'self');

    choose(0, 'toggle-component');
    choose(1, 'self');
    const target = build().querySelector('.ce-component-target');
    chooseTarget(target, 0, 'Trigger');
    assert.equal(actions[0].type, 'toggle-component');
    assert.equal(actions[0].target.componentId, 'owner', 'choosing itself on purpose still works');
});

test('action sentences use the label a person gave the object', (t) => {
    installDOM(t);
    const editor = createEditor();
    const data = { name: 'Red cube', displayLabel: 'Gallery lamp' };
    editor.grid.modules.get('core.entities').api.get = () => ({ id: 'entity-2', type: 'core:cube', data });
    assert.equal(editor._entityName('entity-2'), 'Gallery lamp');
    delete data.displayLabel;
    assert.equal(editor._entityName('entity-2'), 'Red cube');
});

test('a component added here scrolls into view once, and one added elsewhere does not', (t) => {
    installDOM(t);
    const editor = createEditor();
    const scrolled = [];
    editor.root = document.createElement('div');
    editor._renderContent = () => {
        editor.root.replaceChildren(...['old', 'new', 'remote'].map((id) => {
            const card = document.createElement('section');
            card.className = 'ce-card';
            card.dataset.componentId = id;
            card.scrollIntoView = (options) => scrolled.push([id, options.block]);
            return card;
        }));
    };
    editor.render();
    assert.deepEqual(scrolled, []);
    editor._showAdded({ id: 'new' });
    assert.ok(editor.expanded.has('new'));
    editor.render();
    editor.render();
    assert.deepEqual(scrolled, [['new', 'nearest']]);
});
