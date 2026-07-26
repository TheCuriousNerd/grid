import assert from 'node:assert/strict';
import test from 'node:test';

import { ComponentEditor } from '../src/modules/core/ui/ComponentEditor.js';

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
