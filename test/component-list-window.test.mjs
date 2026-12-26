// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';

import {
    COMPONENT_TEMPLATE_DRAG_MIME,
    ComponentDraftEditor,
    ComponentEditor
} from '../src/modules/core/ui/ComponentEditor.js';
import { createComponentClipboardPayload } from '../src/modules/core/components/ComponentClipboard.js';
import { ComponentListWindow } from '../src/modules/core/components/ComponentListWindow.js';
import { ComponentRegistry } from '../src/modules/core/components/ComponentRegistry.js';

class FakeElement {
    constructor(tagName) {
        this.tagName = String(tagName).toUpperCase();
        this.children = [];
        this.parentNode = null;
        this.listeners = new Map();
        this.attributes = new Map();
        this.dataset = {};
        this.className = '';
        this.classList = {
            add: (...names) => {
                const tokens = new Set(this.className.split(/\s+/).filter(Boolean));
                for (const name of names) tokens.add(name);
                this.className = [...tokens].join(' ');
            },
            remove: (...names) => {
                const removed = new Set(names);
                this.className = this.className.split(/\s+/)
                    .filter((name) => name && !removed.has(name)).join(' ');
            },
            toggle: (name, force) => {
                const tokens = new Set(this.className.split(/\s+/).filter(Boolean));
                const enabled = force === undefined ? !tokens.has(name) : !!force;
                if (enabled) tokens.add(name);
                else tokens.delete(name);
                this.className = [...tokens].join(' ');
                return enabled;
            }
        };
        this.textContent = '';
        this.value = '';
        this.disabled = false;
        this.hidden = false;
        // Emptying a node drops the offset of every scroll container it sits
        // in, which is what sends a rebuilt list back to the top.
        this.scrollTop = 0;
        this.scrollLeft = 0;
    }

    _dropAncestorScroll() {
        for (let node = this; node; node = node.parentNode) {
            node.scrollTop = 0;
            node.scrollLeft = 0;
        }
    }

    append(...nodes) {
        for (const node of nodes) this.appendChild(node);
    }

    appendChild(node) {
        this.children.push(node);
        node.parentNode = this;
        return node;
    }

    replaceChildren(...nodes) {
        this.children = [];
        this._dropAncestorScroll();
        this.append(...nodes);
    }

    setAttribute(name, value) {
        this.attributes.set(name, String(value));
    }

    removeAttribute(name) {
        this.attributes.delete(name);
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

    click() {
        this.dispatch('click');
    }

    matches(selector) {
        if (selector.startsWith('.')) {
            return this.className.split(/\s+/).includes(selector.slice(1));
        }
        return this.tagName === selector.toUpperCase();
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

    querySelector(selector) {
        return this.querySelectorAll(selector)[0] || null;
    }

    getBoundingClientRect() {
        return { top: 0, height: 40 };
    }
}

function installMinimalDOM(t) {
    const previous = globalThis.document;
    globalThis.document = {
        createElement: (tagName) => new FakeElement(tagName),
        createDocumentFragment: () => new FakeElement('#document-fragment'),
        getElementById: () => null,
        head: new FakeElement('head')
    };
    t.after(() => {
        if (previous === undefined) delete globalThis.document;
        else globalThis.document = previous;
    });
}

function definition(overrides = {}) {
    return {
        type: 'test:motion',
        version: 1,
        targets: ['object'],
        displayName: 'Motion',
        category: 'Movement',
        description: 'Moves an object.',
        allowMultiple: false,
        defaultProperties: { speed: 2, axis: 'x' },
        propertySchema: {
            speed: { type: 'number', min: 0, default: 2 },
            axis: { type: 'enum', options: ['x', 'y', 'z'], default: 'x' }
        },
        ...overrides
    };
}

function gridWithComponents(api = {}, moduleRows = []) {
    const notifications = [];
    const components = { api };
    const ui = {
        api: {
            showNotification(message) {
                notifications.push(message);
            },
            createWindow(options) {
                return { kind: options.kind, options };
            }
        }
    };
    return {
        grid: {
            modules: {
                get(id) {
                    if (id === 'core.components') return components;
                    if (id === 'core.ui') return ui;
                    return null;
                },
                list() {
                    return moduleRows;
                },
                on() {},
                off() {},
                emit() {}
            }
        },
        notifications
    };
}

test('component-list drafts reset on reopen unless temporary values are locked', () => {
    const registry = new ComponentRegistry();
    const motion = definition();
    registry.register(motion, { owner: 'test.owner' });
    const { grid } = gridWithComponents();
    const list = new ComponentListWindow(grid, () => registry);
    list.init = () => true;
    list.windowManager = { windows: [] };
    list._buildOptions = () => ({ title: 'Component List' });

    const draft = list._draftFor(registry.get(motion.type));
    list._setDraft(motion, {
        ...draft,
        properties: { ...draft.properties, speed: 9 }
    });
    assert.equal(list._draftFor(motion).properties.speed, 9);
    assert.deepEqual(list.captureState(), {
        locked: false,
        activeTab: 'built-in',
        drafts: []
    });

    list.open();
    assert.equal(list._draftFor(motion).properties.speed, 2);

    list._setDraft(motion, {
        ...list._draftFor(motion),
        properties: { speed: 7, axis: 'z' }
    });
    list.locked = true;
    list.open();
    assert.equal(list._draftFor(motion).properties.speed, 7);

    const restored = new ComponentListWindow(grid, () => registry, list.captureState());
    assert.equal(restored.locked, true);
    assert.equal(restored._draftFor(motion).properties.speed, 7);

    restored.resetAll();
    assert.equal(restored._draftFor(motion).properties.speed, 2);
});

test('component-list separates built-ins from external modules and nests external categories', (t) => {
    installMinimalDOM(t);
    const registry = new ComponentRegistry();
    registry.register(definition({
        type: 'core:motion',
        displayName: 'Core Motion'
    }), { owner: 'core.components' });
    registry.register(definition({
        type: 'ext.ai-dev:launcher',
        displayName: 'AI Dev Launcher',
        category: 'Development'
    }), { owner: 'ext.ai-dev' });
    const { grid } = gridWithComponents({}, [{
        id: 'ext.ai-dev',
        manifest: { name: 'AI Dev' }
    }]);
    const list = new ComponentListWindow(grid, () => registry);
    const root = list._buildContent();
    const tabs = root.querySelectorAll('.cl-tab');

    assert.deepEqual(tabs.map((tab) => tab.textContent), [
        'Built-in (1)', 'External (1)'
    ]);
    assert.equal(root.querySelectorAll('.cl-card')[0].dataset.componentType, 'core:motion');

    tabs[1].click();
    assert.equal(list.activeTab, 'external');
    assert.deepEqual(root.querySelectorAll('.cl-module-title').map((heading) =>
        heading.textContent), ['AI Dev']);
    assert.deepEqual(root.querySelectorAll('h3').map((heading) => heading.textContent), [
        'Development'
    ]);
    assert.equal(root.querySelectorAll('.cl-card')[0].dataset.componentType,
        'ext.ai-dev:launcher');
    assert.equal(list.captureState().activeTab, 'external');
});

test('Component List search finds what the add field finds', (t) => {
    installMinimalDOM(t);
    const registry = new ComponentRegistry();
    const add = (type, displayName, extra = {}) => registry.register(definition({
        type, displayName, category: 'Physics', description: '', ...extra
    }), { owner: 'core.components' });
    add('core:joint', 'Physics Joint');
    add('core:body', 'Rigid Body', { keywords: ['fall'] });
    add('core:model', 'Model', { category: 'Appearance', description: 'Shows a waterfall.' });
    add('core:sky', 'Sky', { category: 'Space', targets: ['space'] });
    const list = new ComponentListWindow(gridWithComponents().grid, () => registry);
    const root = list._buildContent();
    const search = root.querySelector('.cl-search');
    const find = (query) => {
        search.value = query;
        search.dispatch('input');
        return root.querySelectorAll('.cl-card').map((card) => card.dataset.componentType);
    };
    assert.deepEqual(find('physics joint'), ['core:joint'], 'a full match rules out partial ones');
    assert.deepEqual(find('fall'), ['core:body'], 'letters inside another word do not count');
    assert.deepEqual(find('space'), ['core:sky']);
    assert.equal(find('').length, 4);
});

test('expanding a card leaves the component list where the user scrolled it', (t) => {
    installMinimalDOM(t);
    const registry = new ComponentRegistry();
    registry.register(definition({ type: 'core:motion' }), { owner: 'core.components' });
    registry.register(definition({ type: 'core:spin', displayName: 'Spin' }), {
        owner: 'core.components'
    });
    const { grid } = gridWithComponents({ validateComponent: () => [] });
    const list = new ComponentListWindow(grid, () => registry);
    const root = list._buildContent();
    // The list itself does not scroll; the window body around it does.
    const windowBody = document.createElement('div');
    windowBody.appendChild(root);
    windowBody.scrollTop = 260;

    root.querySelectorAll('.cl-expand')[1].click();

    assert.equal(list.roots.size, 1);
    assert.equal(root.querySelectorAll('.component-draft-editor').length, 1,
        'the card expanded into a draft editor');
    assert.equal(windowBody.scrollTop, 260,
        'rebuilding every card must not drop the reader at the top of the list');
});

test('locked drafts are discarded when a different owner replaces the definition', () => {
    const registry = new ComponentRegistry();
    const motion = definition();
    registry.register(motion, { owner: 'first.owner' });
    const { grid } = gridWithComponents();
    const list = new ComponentListWindow(grid, () => registry);
    const draft = list._draftFor(registry.get(motion.type));
    list._setDraft(motion, {
        ...draft,
        properties: { ...draft.properties, speed: 99 }
    });
    list.locked = true;

    registry.unregister(motion.type, 'first.owner');
    registry.register(definition({ defaultProperties: { speed: 4, axis: 'y' } }), {
        owner: 'replacement.owner'
    });

    assert.equal(list._draftFor(registry.get(motion.type)).properties.speed, 4);
    assert.equal(list._draftFor(registry.get(motion.type)).properties.axis, 'y');
});

test('draft editor changes local configuration without invoking live component mutation APIs', () => {
    let liveMutationCalls = 0;
    const changes = [];
    const motion = definition();
    const component = {
        id: 'draft-1',
        type: motion.type,
        version: 1,
        enabled: true,
        properties: { speed: 2, axis: 'x' }
    };
    const { grid } = gridWithComponents({
        setComponentProperty() {
            liveMutationCalls += 1;
        }
    });
    const editor = new ComponentDraftEditor(grid, {
        definition: motion,
        component,
        onChange: (next) => changes.push(next)
    });

    editor._setProperty(component, 'speed', 5);
    editor._setProperties(component, { speed: 6, axis: 'z' });
    editor._previewProperty(component, 'speed', 8);
    editor.setEnabled(false);

    assert.equal(liveMutationCalls, 0);
    assert.equal(changes.length, 4);
    assert.deepEqual(editor.getComponent(), {
        ...component,
        enabled: false,
        properties: { speed: 8, axis: 'z' }
    });
});

test('editing a property leaves the component editor where the user scrolled it', (t) => {
    installMinimalDOM(t);
    const motion = definition();
    const component = {
        id: 'draft-1',
        type: motion.type,
        version: 1,
        enabled: true,
        properties: { speed: 2, axis: 'x' }
    };
    const { grid } = gridWithComponents({ validateComponent: () => [] });
    const editor = new ComponentDraftEditor(grid, { definition: motion, component });
    const windowBody = document.createElement('div');
    windowBody.appendChild(editor.build());
    windowBody.scrollTop = 320;

    // Every property edit replaces the editor's whole DOM.
    editor._setProperty(component, 'speed', 5);

    assert.equal(editor.getComponent().properties.speed, 5);
    assert.equal(windowBody.scrollTop, 320,
        'a rebuild must not scroll the panel back while the user is mid-edit');
});

test('adding a component uses its start values, and Reset returns to them', async (t) => {
    installMinimalDOM(t);
    const registry = new ComponentRegistry();
    registry.register(definition({ startProperties: { speed: 9, unknown: true } }), { owner: 'core.components' });
    const motion = registry.get('test:motion');
    assert.deepEqual(motion.startProperties, { speed: 9 });
    let added = null;
    const { grid } = gridWithComponents({
        async addComponent(_target, _type, properties) { added = properties; return { id: 'new' }; }
    });
    const editor = new ComponentEditor(grid, { target: { kind: 'object', id: 'o' }, targetKind: 'object' });
    let pending = null;
    editor._mutate = (operation) => (pending = operation(null));
    const quickAdd = editor._buildQuickAdd([motion], []);
    quickAdd.querySelector('input').value = 'motion';
    quickAdd.querySelector('input').dispatch('input');
    quickAdd.querySelector('.ce-definition').click();
    await pending;
    assert.deepEqual(added, { speed: 9 });
    assert.equal(new ComponentListWindow(grid, () => registry)._draftFor(motion).properties.speed, 9);

    const field = (speed) => editor._buildField(
        { id: 'c', type: motion.type, properties: { speed } }, motion, 'speed', motion.propertySchema.speed, []);
    assert.equal(field(9).querySelector('.ce-field-reset'), null);
    let reset = null;
    editor._setProperty = (_component, _key, value) => { reset = value; };
    field(2).querySelector('.ce-field-reset').click();
    assert.equal(reset, 9);
});

test('component editors expose an immediate search-and-add field', async (t) => {
    installMinimalDOM(t);
    const motion = definition();
    let addCall = null;
    const { grid } = gridWithComponents({
        async addComponent(target, type, properties, options) {
            addCall = { target, type, properties, options };
            return { id: 'added-motion' };
        }
    });
    const editor = new ComponentEditor(grid, {
        target: { kind: 'object', id: 'object-1' },
        targetKind: 'object'
    });
    let mutationPromise = null;
    editor._mutate = (operation) => {
        mutationPromise = operation('revision-2');
        return mutationPromise;
    };

    const quickAdd = editor._buildQuickAdd([motion], []);
    const search = quickAdd.querySelector('input');
    const results = quickAdd.querySelector('.ce-quick-results');
    assert.match(search.placeholder, /search and add/i);
    assert.equal(results.hidden, true);

    search.value = 'motion';
    search.dispatch('input');
    assert.equal(results.hidden, false);
    const row = results.querySelector('.ce-definition');
    assert.ok(row, 'the whole row is the add button');
    row.click();
    await mutationPromise;

    assert.deepEqual(addCall, {
        target: { kind: 'object', id: 'object-1' },
        type: motion.type,
        properties: {},
        options: { expectedRevision: 'revision-2' }
    });
    assert.equal(editor.expanded.has('added-motion'), true);
    assert.equal(editor.addQuery, '');
});

test('quick add shows all definitions for whitespace and hides them when cleared', (t) => {
    installMinimalDOM(t);
    const { grid } = gridWithComponents();
    const editor = new ComponentEditor(grid, {
        target: { kind: 'object', id: 'object-1' },
        targetKind: 'object'
    });
    const panel = editor._buildQuickAdd([
        definition(),
        definition({ type: 'test:other', displayName: 'Other' })
    ], []);
    const search = panel.querySelector('input');
    const results = panel.querySelector('.ce-quick-results');
    for (const query of [' ', '   ']) {
        search.value = query;
        search.dispatch('input');
        assert.equal(results.hidden, false);
        assert.equal(results.querySelectorAll('.ce-definition').length, 2);
        assert.equal(editor.addQuery, query);
    }
    search.value = 'other';
    search.dispatch('input');
    assert.equal(results.querySelectorAll('.ce-definition').length, 1);
    search.value = '';
    search.dispatch('input');
    search.dispatch('blur');
    assert.equal(results.hidden, true);
    assert.equal(results.children.length, 0);
});

test('quick add opens on focus and is driven by the arrow keys and Enter', async (t) => {
    installMinimalDOM(t);
    const added = [];
    const { grid } = gridWithComponents({
        async addComponent(_target, type) {
            added.push(type);
            return { id: `added-${type}` };
        }
    });
    const editor = new ComponentEditor(grid, {
        target: { kind: 'object', id: 'object-1' },
        targetKind: 'object'
    });
    editor._mutate = (operation) => operation(null);
    const panel = editor._buildQuickAdd([
        definition({ type: 'light', displayName: 'Light' }),
        definition({ type: 'rigid-body', displayName: 'Rigid Body', allowMultiple: false }),
        definition({ type: 'audio-source', displayName: 'Audio Source' }),
        definition({ type: 'test:rare', displayName: 'Rare' })
    ], [{ type: 'rigid-body' }]);
    const search = panel.querySelector('input');
    const results = panel.querySelector('.ce-quick-results');
    const types = () => results.querySelectorAll('.ce-definition').map((row) => row.dataset.componentType);
    const active = () => results.querySelector('.active')?.dataset.componentType;

    search.dispatch('focus');
    assert.deepEqual(types(), ['rigid-body', 'audio-source', 'light'], 'common components, not a blank box');
    assert.equal(active(), 'audio-source', 'an already attached single component is skipped');

    search.dispatch('keydown', { key: 'ArrowDown' });
    assert.equal(active(), 'light');
    search.dispatch('keydown', { key: 'ArrowDown' });
    assert.equal(active(), 'audio-source', 'the highlight wraps past the disabled row');
    search.dispatch('keydown', { key: 'ArrowUp' });
    search.dispatch('keydown', { key: 'Enter' });
    assert.deepEqual(added, ['light']);

    search.dispatch('blur');
    assert.equal(results.hidden, true, 'the common list closes with the field');
    search.value = 'rigid';
    search.dispatch('input');
    search.dispatch('keydown', { key: 'Enter' });
    assert.deepEqual(added, ['light'], 'Enter never adds a second copy');
    search.dispatch('keydown', { key: 'Escape' });
    assert.equal(results.hidden, true);
    assert.equal(editor.addQuery, '');
});

test('a steady drag previews on the way and commits one undo entry', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let stored = [{ id: 'c1', type: 'test:motion', version: 1, enabled: true, properties: { speed: 0 } }];
    const writes = [];
    const undos = [];
    const { grid } = gridWithComponents({
        getComponents: () => structuredClone(stored),
        async setComponentProperty(_target, _id, key, value) {
            if (value === 13) throw new Error('refused');
            writes.push(value);
            stored = [{ ...stored[0], properties: { ...stored[0].properties, [key]: value } }];
            return stored[0];
        },
        restoreComponentsSnapshot: async () => true
    });
    grid.modules.get('core.ui').api.registerUndo = (entry) => undos.push(entry);
    const editor = new ComponentEditor(grid, {
        target: { kind: 'object', id: 'object-1' },
        targetKind: 'object'
    });
    let renders = 0;
    editor.render = () => { renders++; };
    const settle = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };

    for (let value = 1; value <= 13; value++) {
        editor._previewProperty(stored[0], 'speed', value);
        t.mock.timers.tick(25);
        await settle();
    }
    assert.ok(writes.length >= 3, `previewed during the drag: ${writes}`);
    assert.equal(renders, 0, 'a refused value part-way does not rebuild the panel under the pointer');
    editor._previewProperty(stored[0], 'speed', 20, { final: true });
    await settle();
    assert.equal(writes.at(-1), 20);
    assert.equal(undos.length, 1);
    assert.equal(renders, 1);
    assert.equal(editor._liveEdits.size, 0);

    // Typing in the next axis of a vector while the last one commits.
    editor._previewProperty(stored[0], 'speed', 21, { final: true });
    editor._previewProperty(stored[0], 'speed', 22);
    await settle();
    assert.equal(renders, 1, 'the rebuild waits for the edit that is still being typed');
    editor._previewProperty(stored[0], 'speed', 23, { final: true });
    await settle();
    assert.equal(renders, 2);
    assert.equal(undos.length, 3);
    assert.equal(stored[0].properties.speed, 23);
});

test('typing in the next axis while the last one is still saving keeps both', async () => {
    let revision = 1;
    let stored = [{ id: 'c1', type: 'test:motion', version: 1, enabled: true, properties: { speed: 0 } }];
    const undos = [];
    const { grid, notifications } = gridWithComponents({
        getComponents: () => structuredClone(stored),
        getComponentRevision: () => `r${revision}`,
        async setComponentProperty(_target, _id, key, value, { expectedRevision } = {}) {
            await new Promise((resolve) => setTimeout(resolve, 15));
            if (expectedRevision !== `r${revision}`) throw new Error('Component revision changed');
            revision++;
            stored = [{ ...stored[0], properties: { ...stored[0].properties, [key]: value } }];
            return stored[0];
        },
        restoreComponentsSnapshot: async () => true
    });
    grid.modules.get('core.ui').api.registerUndo = (entry) => undos.push(entry);
    const editor = new ComponentEditor(grid, {
        target: { kind: 'object', id: 'object-1' },
        targetKind: 'object'
    });
    editor.render = () => {};
    editor._revision = 'r1';
    editor._previewProperty(stored[0], 'speed', 5, { final: true });
    editor._previewProperty(stored[0], 'speed', 6, { final: true });
    await editor._savingEdit;
    assert.equal(stored[0].properties.speed, 6);
    assert.deepEqual(notifications, []);
    assert.equal(undos.length, 2);
    editor.destroy();
});

test('dropping a configured draft uses the normal paste boundary for a compatible target', async () => {
    const motion = definition();
    const component = {
        id: 'temporary-draft-id',
        type: motion.type,
        version: 1,
        enabled: true,
        properties: { speed: 12, axis: 'y' }
    };
    let pasteCall = null;
    const { grid } = gridWithComponents({
        listDefinitions: () => [motion],
        getComponents: () => [],
        getComponentRevision: () => 'revision-1',
        async pasteComponent(target, payload, options) {
            pasteCall = { target, payload, options };
            return { ...payload.component, id: 'attached-component-id' };
        }
    });
    const editor = new ComponentEditor(grid, {
        target: { kind: 'object', id: 'object-1' },
        targetKind: 'object'
    });
    editor.root = {
        classList: { remove() {} },
        contains() { return false; }
    };
    editor.render = () => {};
    let mutationPromise = null;
    editor._mutate = (operation) => {
        mutationPromise = operation('revision-1');
        return mutationPromise;
    };
    let prevented = false;
    let stopped = false;
    const serialized = JSON.stringify(createComponentClipboardPayload(component));

    editor._handleTemplateDrop({
        dataTransfer: {
            types: [COMPONENT_TEMPLATE_DRAG_MIME],
            getData: (type) => type === COMPONENT_TEMPLATE_DRAG_MIME ? serialized : ''
        },
        preventDefault() { prevented = true; },
        stopPropagation() { stopped = true; }
    });
    await mutationPromise;

    assert.equal(prevented, true);
    assert.equal(stopped, true);
    assert.deepEqual(pasteCall, {
        target: { kind: 'object', id: 'object-1' },
        payload: createComponentClipboardPayload(component),
        options: { expectedRevision: 'revision-1' }
    });
    assert.equal(editor.expanded.has('attached-component-id'), true);
});

test('cross-editor component drops copy at the indicated destination position', async () => {
    const motion = definition();
    const copied = {
        id: 'source-component',
        type: motion.type,
        version: 1,
        enabled: true,
        properties: { speed: 6, axis: 'z' }
    };
    let pasteCall = null;
    const { grid } = gridWithComponents({
        listDefinitions: () => [motion],
        getComponents: () => [],
        async pasteComponent(target, payload, options) {
            pasteCall = { target, payload, options };
            return { ...payload.component, id: 'copied-component' };
        }
    });
    const editor = new ComponentEditor(grid, {
        target: { kind: 'space', id: 'destination-space' },
        targetKind: 'space'
    });
    motion.targets = ['object', 'space'];
    editor.root = { classList: { remove() {} } };
    editor.render = () => {};
    let mutationPromise = null;
    editor._mutate = (operation) => {
        mutationPromise = operation('destination-revision');
        return mutationPromise;
    };
    const serialized = JSON.stringify(createComponentClipboardPayload(copied));

    assert.equal(editor._pasteTransferredComponent({
        getData: (type) => type === COMPONENT_TEMPLATE_DRAG_MIME ? serialized : ''
    }, {
        index: 2,
        source: { componentId: copied.id, target: { kind: 'object', id: 'source-object' } }
    }), true);
    await mutationPromise;

    assert.deepEqual(pasteCall, {
        target: { kind: 'space', id: 'destination-space' },
        payload: createComponentClipboardPayload(copied),
        options: { expectedRevision: 'destination-revision', index: 2 }
    });
    assert.equal(editor.expanded.has('copied-component'), true);
});

test('template-only card drops preserve the highlighted insertion position', async (t) => {
    installMinimalDOM(t);
    const motion = definition();
    const anchorDefinition = definition({
        type: 'test:anchor',
        displayName: 'Anchor',
        allowMultiple: true,
        defaultProperties: {},
        propertySchema: {}
    });
    const anchor = {
        id: 'anchor-component',
        type: anchorDefinition.type,
        version: 1,
        enabled: true,
        properties: {}
    };
    const draft = {
        id: 'temporary-draft-id',
        type: motion.type,
        version: 1,
        enabled: true,
        properties: { speed: 9, axis: 'z' }
    };
    let pasteCall = null;
    const { grid } = gridWithComponents({
        listDefinitions: () => [anchorDefinition, motion],
        getComponents: () => [anchor],
        async pasteComponent(target, payload, options) {
            pasteCall = { target, payload, options };
            return { ...payload.component, id: 'inserted-component' };
        }
    });
    const editor = new ComponentEditor(grid, {
        target: { kind: 'object', id: 'object-1' },
        targetKind: 'object'
    });
    editor.root = document.createElement('div');
    editor.render = () => {};
    let mutationPromise = null;
    editor._mutate = (operation) => {
        mutationPromise = operation('revision-3');
        return mutationPromise;
    };
    const card = editor._buildCard(anchor, anchorDefinition, [anchor]);
    editor.root.appendChild(card);
    const serialized = JSON.stringify(createComponentClipboardPayload(draft));
    const dataTransfer = {
        types: [COMPONENT_TEMPLATE_DRAG_MIME],
        getData: (type) => type === COMPONENT_TEMPLATE_DRAG_MIME ? serialized : ''
    };

    card.dispatch('dragover', { dataTransfer, clientY: 0 });
    assert.equal(card.dataset.dropPosition, 'before');
    card.dispatch('drop', { dataTransfer });
    await mutationPromise;

    assert.deepEqual(pasteCall, {
        target: { kind: 'object', id: 'object-1' },
        payload: createComponentClipboardPayload(draft),
        options: { expectedRevision: 'revision-3', index: 0 }
    });
});

test('dropping a draft rejects incompatible targets before mutation', () => {
    const motion = definition();
    let pasteCalls = 0;
    const { grid, notifications } = gridWithComponents({
        listDefinitions: () => [motion],
        getComponents: () => [],
        pasteComponent() {
            pasteCalls += 1;
        }
    });
    const editor = new ComponentEditor(grid, {
        target: { kind: 'space', id: '1' },
        targetKind: 'space'
    });
    editor.root = { classList: { remove() {} }, contains() { return false; } };
    editor.render = () => {};
    const serialized = JSON.stringify(createComponentClipboardPayload({
        id: 'draft-1',
        type: motion.type,
        version: 1,
        enabled: true,
        properties: { speed: 3, axis: 'x' }
    }));

    editor._handleTemplateDrop({
        dataTransfer: {
            types: [COMPONENT_TEMPLATE_DRAG_MIME],
            getData: () => serialized
        },
        preventDefault() {},
        stopPropagation() {}
    });

    assert.equal(pasteCalls, 0);
    assert.match(editor.mutationError, /cannot be attached to a space/i);
    assert.match(notifications.at(-1), /cannot be attached to a space/i);
});
