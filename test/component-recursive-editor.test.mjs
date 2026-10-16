import assert from 'node:assert/strict';
import test from 'node:test';

import { ComponentEditor } from '../src/modules/core/ui/ComponentEditor.js';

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
    const select = control.querySelectorAll('select')[0];
    assert.deepEqual(
        select.querySelectorAll('option').map((option) => option.textContent).slice(0, 2),
        ['(none)', 'This object'],
        'the self sentinel is a named choice, not a typed id'
    );

    select.value = 'entity-2';
    select.dispatch('change');
    assert.equal(changes.at(-1), 'entity-2');

    select.value = '';
    select.dispatch('change');
    assert.equal(changes.at(-1), '', 'a string-typed field keeps committing an empty string');

    select.value = 'self';
    select.dispatch('change');
    assert.equal(changes.at(-1), 'self');
});

test('a saved self sentinel is not reported as a missing object', (t) => {
    installDOM(t);
    const editor = createEditor();
    const control = editor._buildObjectRefControl('self', () => {}, { selfValue: 'self' });
    const labels = control.querySelectorAll('option').map((option) => option.textContent);
    assert.ok(!labels.some((label) => label.includes('missing')), labels.join(' | '));

    const orphan = editor._buildObjectRefControl('gone-id', () => {}, { selfValue: 'self' });
    assert.ok(
        orphan.querySelectorAll('option').some((option) => option.textContent.includes('(missing)')),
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
    const select = legacy.querySelector('select');
    select.value = '';
    select.dispatch('change');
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
