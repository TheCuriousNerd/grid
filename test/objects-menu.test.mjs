import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import {
    DEFAULT_OBJECTS_MENU_VIEW,
    ObjectsMenu,
    formatFileSize,
    getEntityCategory,
    getEntityFileSize,
    getEntityLabel,
    getEntityTags,
    matchesEntityQuery,
    sortObjectMenuEntities
} from '../src/modules/core/ui/ObjectsMenu.js';
import { ContextMenu } from '../src/modules/core/ui/ContextMenu.js';
import {
    WorldInteractions,
    getDefaultFileDoubleClickAction,
    getFileDoubleClickAction,
    getFileDoubleClickActions,
    getGoToPose,
    normalizeFileViewerTarget
} from '../src/modules/core/ui/WorldInteractions.js';
import { PresenceManager } from '../src/modules/core/presence/PresenceManager.js';
import { SpaceManager } from '../src/modules/core/spaces/SpaceManager.js';
import { FileEntity } from '../src/modules/core/files/entities/FileEntity.js';
import {
    COMPONENT_DRAG_MIME,
    ComponentEditor
} from '../src/modules/core/ui/ComponentEditor.js';
import { createTriggerComponentDefinition } from '../src/modules/core/components/builtins/TriggerComponent.js';

class FakeClassList {
    constructor(element) {
        this.element = element;
    }

    _tokens() {
        return new Set(this.element.className.split(/\s+/).filter(Boolean));
    }

    _write(tokens) {
        this.element.className = [...tokens].join(' ');
    }

    contains(name) {
        return this._tokens().has(name);
    }

    add(...names) {
        const tokens = this._tokens();
        for (const name of names) tokens.add(name);
        this._write(tokens);
    }

    remove(...names) {
        const tokens = this._tokens();
        for (const name of names) tokens.delete(name);
        this._write(tokens);
    }

    toggle(name, force) {
        const tokens = this._tokens();
        const enabled = force === undefined ? !tokens.has(name) : !!force;
        if (enabled) tokens.add(name);
        else tokens.delete(name);
        this._write(tokens);
        return enabled;
    }
}

class FakeElement {
    constructor(tagName, document) {
        this.tagName = tagName.toUpperCase();
        this.ownerDocument = document;
        this.parentNode = null;
        this.children = [];
        this.style = {};
        this.dataset = {};
        this.attributes = new Map();
        this.listeners = new Map();
        this.className = '';
        this.classList = new FakeClassList(this);
        this.id = '';
        this.textContent = '';
        this.value = '';
        this.type = '';
        this.title = '';
        this.tabIndex = -1;
        this._innerHTML = '';
    }

    append(...nodes) {
        for (const node of nodes) this.appendChild(node);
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
        for (const child of this.children) child.parentNode = null;
        this.children = [];
        this.append(...nodes);
    }

    remove() {
        this.parentNode?.removeChild(this);
    }

    contains(node) {
        return this === node || this.children.some((child) => child.contains(node));
    }

    get isConnected() {
        let node = this;
        while (node.parentNode) node = node.parentNode;
        return node === this.ownerDocument.body || node === this.ownerDocument.head;
    }

    get firstElementChild() {
        return this.children[0] || null;
    }

    set innerHTML(value) {
        this._innerHTML = String(value);
        this.replaceChildren();
    }

    get innerHTML() {
        return this._innerHTML;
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
        const target = overrides.target || this;
        const event = {
            key: '',
            clientX: 0,
            clientY: 0,
            preventDefault() {},
            stopPropagation() {},
            ...overrides,
            target,
            currentTarget: this
        };
        for (const listener of this.listeners.get(type) || []) listener(event);
        return event;
    }

    matches(selector) {
        if (selector === '.context-menu-item:not(.disabled)') {
            return this.classList.contains('context-menu-item') && !this.classList.contains('disabled');
        }
        if (selector.startsWith('.')) return this.classList.contains(selector.slice(1));
        if (selector.startsWith('#')) return this.id === selector.slice(1);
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

    closest(selector) {
        const selectors = selector.split(',').map((part) => part.trim());
        let node = this;
        while (node) {
            if (selectors.some((candidate) => node.matches(candidate))) return node;
            node = node.parentNode;
        }
        return null;
    }

    getBoundingClientRect() {
        return { left: 10, top: 20, right: 210, bottom: 52, width: 200, height: 32 };
    }

    focus() {
        this.ownerDocument.activeElement = this;
    }
}

class FakeDocument {
    constructor() {
        this.head = new FakeElement('head', this);
        this.body = new FakeElement('body', this);
        this.activeElement = null;
        this.listeners = new Map();
    }

    createElement(tagName) {
        return new FakeElement(tagName, this);
    }

    getElementById(id) {
        return this.head.querySelector(`#${id}`) || this.body.querySelector(`#${id}`);
    }

    querySelectorAll(selector) {
        return [
            ...this.head.querySelectorAll(selector),
            ...this.body.querySelectorAll(selector)
        ];
    }

    addEventListener(type, listener) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type).add(listener);
    }

    removeEventListener(type, listener) {
        this.listeners.get(type)?.delete(listener);
    }
}

function makeEntity(id, type, {
    name = null,
    title = null,
    tags = null,
    tag = null,
    owner = null,
    size = undefined,
    visible = true,
    transient = false,
    position = { x: 0, y: 0, z: 0 }
} = {}) {
    return {
        id,
        type,
        data: { name, title, tags, tag, owner, size, transient },
        position,
        mesh: { visible }
    };
}

function createHarness(t, { entities = [], activeIds = [], currentUser = null, localPresence = null } = {}) {
    const previousDocument = globalThis.document;
    const previousWindow = globalThis.window;
    const document = new FakeDocument();
    globalThis.document = document;
    globalThis.window = {
        innerWidth: 1280,
        innerHeight: 800,
        addEventListener() {},
        removeEventListener() {}
    };

    const storage = new Map();
    const storageWrites = [];
    const contextMenus = [];
    const emitted = [];
    const listeners = new Map();
    const state = { entities, activeIds: new Set(activeIds) };

    const inputApi = {
        bind() {},
        on() {},
        off() {}
    };
    const storageApi = {
        get(key, fallback) {
            return storage.has(key) ? structuredClone(storage.get(key)) : structuredClone(fallback);
        },
        set(key, value) {
            storage.set(key, structuredClone(value));
            storageWrites.push({ key, value: structuredClone(value) });
        }
    };
    const uiApi = {
        showContextMenu(x, y, items, context) {
            contextMenus.push({ x, y, items, context });
        }
    };
    const modulesById = new Map([
        ['core.input', { api: inputApi }],
        ['core.storage', { api: storageApi }],
        ['core.entities', { api: { getAll: () => state.entities } }],
        ['core.spaces', { api: { getActiveEntityIds: () => new Set(state.activeIds) } }],
        ['core.ui', { api: uiApi }]
    ]);
    if (currentUser) {
        modulesById.set('core.users', { api: { getCurrentUser: () => currentUser } });
    }
    if (localPresence) {
        modulesById.set('core.presence', {
            api: {
                getLocalPresence: () => localPresence,
                on() {},
                off() {}
            }
        });
    }
    const grid = {
        modules: {
            get(id) {
                return modulesById.get(id) || null;
            },
            on(event, listener) {
                if (!listeners.has(event)) listeners.set(event, new Set());
                listeners.get(event).add(listener);
            },
            off(event, listener) {
                listeners.get(event)?.delete(listener);
            },
            emit(event, payload) {
                emitted.push({ event, payload });
                for (const listener of listeners.get(event) || []) listener(payload);
            }
        }
    };
    const windowManager = {
        windows: new Set(),
        registerKind(kind, builder) {
            this.kind = kind;
            this.builder = builder;
        },
        create(options) {
            let closed = false;
            const win = {
                ...options,
                entityId: null,
                activateCount: 0,
                activate() { this.activateCount++; },
                setTitle(title) { this.title = title; },
                refresh: null,
                setTab: null,
                close: () => {
                    if (closed) return;
                    closed = true;
                    options.onDispose?.();
                    this.windows.delete(win);
                }
            };
            win.refresh = typeof options.refresh === 'function'
                ? () => options.refresh(win)
                : null;
            win.setTab = typeof options.setTab === 'function'
                ? (name) => options.setTab(name, win)
                : null;
            this.windows.add(win);
            this.created = win;
            return win;
        }
    };
    const menu = new ObjectsMenu(grid, windowManager);
    menu.init();

    t.after(() => {
        menu.destroy();
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
    });

    return {
        document,
        grid,
        menu,
        state,
        storage,
        storageWrites,
        contextMenus,
        emitted,
        listeners,
        windowManager,
        modulesById
    };
}

test('disposing object Properties releases the active component editor', (t) => {
    const object = makeEntity('component-host', 'core:cube', {
        name: 'Component Host',
        owner: 'local-user'
    });
    const harness = createHarness(t, {
        entities: [object],
        activeIds: [object.id]
    });
    harness.modulesById.get('core.entities').api.get = (id) => id === object.id ? object : null;
    const beforeComponent = harness.listeners.get('component:changed')?.size || 0;
    const beforeEntity = harness.listeners.get('entity:changed')?.size || 0;
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);

    const options = interactions._buildPropertiesOptions(
        object.id,
        'Components',
        { entityId: object.id, tab: 'Components' }
    );
    assert.equal(harness.listeners.get('component:changed')?.size, beforeComponent + 1);
    assert.equal(harness.listeners.get('entity:changed')?.size, beforeEntity + 1);

    options.onDispose();
    options.onDispose();
    assert.equal(harness.listeners.get('component:changed')?.size || 0, beforeComponent);
    assert.equal(harness.listeners.get('entity:changed')?.size || 0, beforeEntity);
});

test('Properties windows stay pinned per object and reuse only the same object', (t) => {
    const first = makeEntity('radio', 'core:cube', { name: 'Old Radio' });
    const second = makeEntity('lamp', 'core:sphere', { name: 'Desk Lamp' });
    const harness = createHarness(t, {
        entities: [first, second],
        activeIds: [first.id, second.id]
    });
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    interactions._buildPropertiesOptions = (entityId, initialTab, params) => ({
        title: interactions._propertiesWindowTitle(
            entityId === first.id ? first : second),
        content: harness.document.createElement('div'),
        setTab(name) { params.tab = name; },
        onDispose() {}
    });

    const firstWindow = interactions._showProperties(first, 20, 30);
    const secondWindow = interactions._showProperties(second, 50, 60);
    assert.equal(harness.windowManager.windows.size, 2);
    assert.equal(firstWindow.title, 'Properties — Old Radio');
    assert.equal(secondWindow.title, 'Properties — Desk Lamp');

    assert.equal(interactions._showProperties(first, 80, 90), firstWindow);
    assert.equal(firstWindow.activateCount, 1);
    assert.equal(harness.windowManager.windows.size, 2);
    interactions._showProperties(first, 80, 90, 'Info');
    assert.equal(firstWindow.params.tab, 'Info');
    assert.equal(firstWindow.activateCount, 2);

    firstWindow.close();
    assert.equal(harness.windowManager.windows.size, 1);
    assert.equal(harness.windowManager.windows.has(secondWindow), true);
});

test('a pinned Properties window shows unavailable state and reconnects on same-ID respawn', (t) => {
    const object = makeEntity('returning-object', 'core:cube', { name: 'Returning Object' });
    object.position = new THREE.Vector3();
    object.rotation = new THREE.Euler();
    object.scale = new THREE.Vector3(1, 1, 1);
    object.mesh = new THREE.Mesh(
        new THREE.BoxGeometry(1, 1, 1),
        new THREE.MeshBasicMaterial({ color: 0xabcdef })
    );
    const harness = createHarness(t, {
        entities: [object],
        activeIds: [object.id]
    });
    harness.modulesById.get('core.entities').api.get = (id) =>
        harness.state.entities.find((entity) => entity.id === id) || null;
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    interactions.init();
    const win = interactions._showProperties(object, 20, 30);

    harness.state.entities = [];
    harness.grid.modules.emit('entity:removed', { id: object.id, reason: 'delete' });
    assert.equal(win.title, 'Properties — Unavailable object');
    assert.equal(win.content.querySelector('strong')?.textContent,
        'This object is no longer available');

    harness.state.entities = [object];
    harness.grid.modules.emit('entity:spawned', { entity: object });
    assert.equal(win.title, 'Properties — Returning Object');
    assert.equal(win.content.querySelectorAll('button')[0]?.textContent, 'Properties');

    object.data.name = 'Renamed Object';
    harness.grid.modules.emit('entity:changed', { id: object.id, entity: object });
    assert.equal(win.title, 'Properties — Renamed Object');
    interactions.destroy();
    object.mesh.geometry.dispose();
    object.mesh.material.dispose();
});

test('an owned placed Properties window persists its selected tab on the anchor', (t) => {
    const object = makeEntity('placed-target', 'core:cube', { name: 'Placed Target' });
    object.position = new THREE.Vector3();
    object.rotation = new THREE.Euler();
    object.scale = new THREE.Vector3(1, 1, 1);
    object.mesh = new THREE.Mesh(
        new THREE.BoxGeometry(1, 1, 1),
        new THREE.MeshBasicMaterial()
    );
    const anchor = makeEntity('properties-anchor', 'core:window');
    anchor.data.params = { entityId: object.id, tab: 'Properties' };
    const harness = createHarness(t, {
        entities: [object, anchor],
        activeIds: [object.id, anchor.id]
    });
    harness.modulesById.get('core.entities').api.get = (id) =>
        harness.state.entities.find((entity) => entity.id === id) || null;
    const commits = [];
    harness.modulesById.get('core.spaces').api.commitEntityTransform = (id) => commits.push(id);
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    const win = interactions._showProperties(object, 20, 30);
    win.entityId = anchor.id;
    win.ownsEntity = true;

    win.content.querySelectorAll('button')
        .find((button) => button.textContent === 'Components')
        .dispatch('click');

    assert.equal(win.params.tab, 'Components');
    assert.equal(anchor.data.params.tab, 'Components');
    assert.deepEqual(commits, [anchor.id]);
    win.close();
    object.mesh.geometry.dispose();
    object.mesh.material.dispose();
});

test('trigger-only interactions supply the context label and own double-click', (t) => {
    const object = makeEntity('trigger-object', 'core:cube', { name: 'Radio' });
    const harness = createHarness(t, {
        entities: [object],
        activeIds: [object.id]
    });
    harness.modulesById.get('core.entities').api.get = (id) => id === object.id ? object : null;
    const dispatched = [];
    harness.modulesById.set('core.components', { api: {
        getInteraction: () => ({ componentId: 'radio-trigger', label: 'Turn radio on/off' }),
        dispatchObjectEvent: (...args) => dispatched.push(args)
    } });
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);

    interactions._onEntityRightClick({
        entityId: object.id, screenX: 10, screenY: 20, source: 'world'
    });
    const item = harness.contextMenus.at(-1).items.find((candidate) =>
        candidate.label === 'Turn radio on/off');
    assert.ok(item);
    item.action();
    interactions._onEntityDoubleClick({ entityId: object.id });

    assert.deepEqual(dispatched, [
        [object.id, 'interact', { source: 'context-menu' }],
        [object.id, 'interact', { source: 'double-click' }]
    ]);
});

test('component reorder controls require stable IDs and retain keyboard focus', async (t) => {
    const harness = createHarness(t);
    const definition = createTriggerComponentDefinition();
    const components = [
        {
            id: 'first-trigger', type: 'trigger', version: 1, enabled: true,
            properties: { actions: [] }
        },
        {
            id: 'second-trigger', type: 'trigger', version: 1, enabled: true,
            properties: { event: 'interact', actions: [] }
        },
        {
            id: 'duplicate', type: 'trigger', version: 1, enabled: true,
            properties: { event: 'interact', actions: [] }
        },
        {
            id: 'duplicate', type: 'trigger', version: 1, enabled: true,
            properties: { event: 'interact', actions: [] }
        },
        {
            type: 'future:opaque', version: 7, enabled: true, properties: { keep: true }
        }
    ];
    const api = {
        moveComponent(target, id, placement) {
            const from = components.findIndex((component) => component.id === id);
            const anchorId = placement.beforeId || placement.afterId;
            const anchor = components.findIndex((component) => component.id === anchorId);
            const [moved] = components.splice(from, 1);
            let destination = anchor + (placement.afterId ? 1 : 0);
            if (from < destination) destination--;
            components.splice(destination, 0, moved);
            return true;
        },
        validateComponent: () => ({ valid: true, errors: [] }),
        getComponentStatus: () => ({ state: 'ready' })
    };
    harness.modulesById.set('core.components', { api });
    const editor = new ComponentEditor(harness.grid, {
        target: { kind: 'object', id: 'component-host' },
        targetKind: 'object'
    });
    editor.root = harness.document.createElement('div');
    harness.document.body.appendChild(editor.root);
    editor.expanded.add('first-trigger');
    editor.render = () => editor.root.replaceChildren(...components.map((component) =>
        editor._buildCard(
            component,
            component.type === 'trigger' ? definition : null,
            components
        )));
    editor.render();

    const firstCard = editor.root.children.find((card) =>
        card.dataset.componentId === 'first-trigger');
    assert.ok(firstCard.querySelectorAll('.ce-field-label')
        .some((label) => label.textContent === 'Interaction label'),
    'conditional fields use component defaults when legacy data omits event');

    const handles = editor.root.querySelectorAll('.ce-drag-handle');
    assert.equal(handles[0].disabled, false);
    assert.equal(handles[1].disabled, false);
    assert.equal(handles[2].disabled, true);
    assert.equal(handles[3].disabled, true);
    assert.equal(handles[4].disabled, true);

    const dragData = new Map();
    handles[0].dispatch('dragstart', { dataTransfer: {
        effectAllowed: 'none',
        setData: (type, value) => dragData.set(type, value)
    } });
    assert.equal(dragData.get(COMPONENT_DRAG_MIME), 'first-trigger');
    handles[0].dispatch('dragend');

    handles[1].dispatch('keydown', { key: 'ArrowUp' });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(components.slice(0, 2).map((component) => component.id), [
        'second-trigger', 'first-trigger'
    ]);
    assert.equal(
        harness.document.activeElement.parentNode.parentNode.dataset.componentId,
        'second-trigger'
    );
    editor.destroy();
});

test('component color fields use native color controls for properties and trigger values', async (t) => {
    const harness = createHarness(t);
    const changes = [];
    harness.modulesById.set('core.components', { api: {
        async setComponentProperty(target, componentId, key, value) {
            changes.push({ target, componentId, key, value });
            return true;
        }
    } });
    const editor = new ComponentEditor(harness.grid, {
        target: { kind: 'space', id: '4' },
        targetKind: 'space'
    });
    const component = {
        id: 'lighting-1',
        type: 'space-lighting',
        version: 1,
        enabled: true,
        properties: { skyColor: '#123456' }
    };
    const definition = {
        type: 'space-lighting',
        version: 1,
        defaultProperties: { skyColor: '#111111' },
        propertySchema: { skyColor: { type: 'color', label: 'Sky color' } }
    };

    const field = editor._buildField(
        component,
        definition,
        'skyColor',
        definition.propertySchema.skyColor,
        [component]
    );
    const propertyControl = field.children[1];
    assert.equal(propertyControl.type, 'color');
    assert.equal(propertyControl.value, '#123456');
    propertyControl.value = '#abcdef';
    propertyControl.dispatch('change');
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(changes, [{
        target: { kind: 'space', id: '4' },
        componentId: 'lighting-1',
        key: 'skyColor',
        value: '#abcdef'
    }]);

    let actionValue = null;
    const actionControl = editor._buildActionValueControl(
        '#010203',
        definition.propertySchema.skyColor,
        (value) => { actionValue = value; }
    );
    assert.equal(actionControl.type, 'color');
    actionControl.value = '#fedcba';
    actionControl.dispatch('change');
    assert.equal(actionValue, '#fedcba');
    editor.destroy();
});

test('entity metadata supports core, player, extension, and normalized tags', () => {
    const titled = makeEntity('note-1', 'ext.notes:sticky-note', {
        title: 'Sprint plan',
        tags: [' Planning ', 'favorite', 'FAVORITE'],
        tag: 'yellow, planning'
    });

    assert.equal(getEntityLabel(titled), 'Sprint plan');
    assert.equal(getEntityCategory(titled), 'other');
    assert.equal(getEntityCategory(makeEntity('cube', 'core:cube')), 'object');
    assert.equal(getEntityCategory(makeEntity('avatar', 'core:avatar')), 'player');
    assert.deepEqual(getEntityTags(titled), ['Planning', 'favorite', 'yellow']);
});

test('search matches names, types, ids, owners, tags, and scoped tokens', () => {
    const entity = makeEntity('entity-ABC-123', 'ext.notes:sticky-note', {
        name: 'Launch Checklist',
        owner: 'owner-public-key',
        tags: ['Level Design', 'Interactive']
    });

    for (const query of [
        'launch',
        'sticky',
        'abc-123',
        'public-key',
        'interactive',
        '#inter',
        'tag:"level design"',
        'type:notes',
        'id:abc',
        'owner:public'
    ]) {
        assert.equal(matchesEntityQuery(entity, query), true, query);
    }
    assert.equal(matchesEntityQuery(entity, 'launch #interactive type:sticky'), true);
    assert.equal(matchesEntityQuery(entity, 'launch #missing'), false);
    assert.equal(matchesEntityQuery(entity, 'type:file'), false);
});

test('sorting is stable and deterministic by name or type in both directions', () => {
    const entities = [
        makeEntity('b', 'core:sphere', { name: 'Item 10' }),
        makeEntity('c', 'core:cube', { name: 'Alpha' }),
        makeEntity('a', 'core:sphere', { name: 'Item 2' })
    ];

    assert.deepEqual(
        sortObjectMenuEntities(entities, { sortBy: 'name', sortDirection: 'asc' }).map((e) => e.id),
        ['c', 'a', 'b']
    );
    assert.deepEqual(
        sortObjectMenuEntities(entities, { sortBy: 'name', sortDirection: 'desc' }).map((e) => e.id),
        ['b', 'a', 'c']
    );
    assert.deepEqual(
        sortObjectMenuEntities(entities, { sortBy: 'type', sortDirection: 'asc' }).map((e) => e.id),
        ['c', 'a', 'b']
    );
});

test('file-size sorting is numeric, preserves zero, and keeps unknown sizes last', () => {
    const entities = [
        makeEntity('unknown-file', 'core:file', { name: 'Alpha unknown' }),
        makeEntity('large', 'core:file', { name: 'Large', size: 10 * 1024 * 1024 }),
        makeEntity('non-file', 'core:cube', { name: 'Beta object', size: 1 }),
        makeEntity('zero', 'core:file', { name: 'Zero', size: 0 }),
        makeEntity('small-b', 'core:file', { name: 'Small B', size: 1024 }),
        makeEntity('small-a', 'core:file', { name: 'Small A', size: 1024 }),
        makeEntity('invalid', 'core:file', { name: 'Gamma invalid', size: -1 })
    ];

    assert.equal(getEntityFileSize(entities[3]), 0);
    assert.equal(getEntityFileSize(entities[0]), null);
    assert.equal(getEntityFileSize(entities[2]), null);
    assert.equal(formatFileSize(0), '0 B');
    assert.equal(formatFileSize(1024), '1 KB');
    assert.equal(formatFileSize(10 * 1024 * 1024), '10 MB');

    assert.deepEqual(
        sortObjectMenuEntities(entities, { sortBy: 'size', sortDirection: 'asc' }).map((e) => e.id),
        ['zero', 'small-a', 'small-b', 'large', 'unknown-file', 'non-file', 'invalid']
    );
    assert.deepEqual(
        sortObjectMenuEntities(entities, { sortBy: 'size', sortDirection: 'desc' }).map((e) => e.id),
        ['large', 'small-b', 'small-a', 'zero', 'invalid', 'non-file', 'unknown-file']
    );
});

test('hierarchy filters to active entities, keeps queries per window, and includes users on demand', (t) => {
    const cube = makeEntity('cube-1', 'core:cube', { name: 'Stage', tags: ['environment'] });
    const extension = makeEntity('light-1', 'ext.lights:spot', { name: 'Key Light', tags: ['lighting'] });
    const inactive = makeEntity('old-1', 'core:file', { name: 'Other layer' });
    const colocatedPlayer = makeEntity('avatar-alex', 'core:avatar', { name: 'Alex' });
    const remotePlayer = makeEntity('avatar-away', 'core:avatar', { name: 'Away', visible: false });
    const harness = createHarness(t, {
        entities: [cube, extension, inactive, colocatedPlayer, remotePlayer],
        activeIds: ['cube-1', 'light-1']
    });

    const first = harness.menu._buildOptions().content;
    const second = harness.menu._buildOptions().content;
    harness.document.body.append(first, second);

    assert.deepEqual(
        first.querySelectorAll('.objects-menu-row').map((row) => row.dataset.entityId),
        ['light-1', 'cube-1']
    );
    assert.equal(first.querySelector('.objects-menu-summary-count').textContent, '2 of 3');

    const firstSearch = first.querySelector('.objects-menu-search');
    firstSearch.value = 'tag:lighting';
    firstSearch.dispatch('input');
    assert.deepEqual(
        first.querySelectorAll('.objects-menu-row').map((row) => row.dataset.entityId),
        ['light-1']
    );
    assert.equal(second.querySelectorAll('.objects-menu-row').length, 2);

    first.querySelector('.objects-menu-view-button').dispatch('click');
    const usersItem = harness.contextMenus.at(-1).items.find((item) => item.label?.startsWith('Users'));
    assert.equal(usersItem.label, 'Users (1)');
    assert.equal(usersItem.role, 'menuitemcheckbox');
    assert.equal(usersItem.checked, false);
    usersItem.action();

    assert.equal(harness.menu.preferences.includePlayers, true);
    assert.equal(harness.storageWrites.at(-1).key, 'objectsMenuView:v1');
    assert.equal(second.querySelectorAll('.objects-menu-row').length, 3);
    assert.equal(firstSearch.value, 'tag:lighting');
    assert.equal(first.querySelectorAll('.objects-menu-row').length, 1);
});

test('users view makes the local user actionable through a self-safe menu', (t) => {
    const remoteUser = makeEntity('avatar-remote', 'core:avatar', { name: 'Remote User' });
    const harness = createHarness(t, {
        entities: [remoteUser],
        currentUser: {
            id: 'local-id',
            publicKey: 'local-public-key',
            name: 'Local User',
            color: '#123456'
        },
        localPresence: {
            name: 'Local User',
            publicKey: 'local-public-key',
            position: { x: 1, y: 2, z: 3 }
        }
    });
    harness.menu._updatePreferences({ includePlayers: true });
    const profileCalls = [];
    harness.modulesById.get('core.ui').api.showUserProfile = (...args) => profileCalls.push(args);
    const root = harness.menu._buildOptions().content;
    harness.document.body.appendChild(root);

    const rows = root.querySelectorAll('.objects-menu-row');
    assert.deepEqual(rows.map((row) => row.dataset.entityId), [
        'objects-menu-local-user-local-public-key',
        'avatar-remote'
    ]);
    assert.equal(root.querySelector('.objects-menu-summary-count').textContent, '2 of 2');
    assert.equal(root.querySelector('.objects-menu-summary-scope').textContent, 'objects + users + other · name ↑');
    assert.equal(rows[0].querySelector('.objects-menu-row-name').textContent, 'Local User');
    assert.deepEqual(
        rows[0].querySelectorAll('.objects-menu-player-badge').map((badge) => badge.textContent),
        ['USER', 'YOU']
    );
    assert.equal(rows[0].querySelector('.objects-menu-position').textContent, '1.0  2.0  3.0');
    const localAction = rows[0].querySelector('.objects-menu-row-action');
    assert.equal(localAction.tagName, 'BUTTON');

    localAction.dispatch('click');
    let selfMenu = harness.contextMenus.at(-1);
    assert.deepEqual(
        selfMenu.items.filter((item) => item.label).map((item) => item.label),
        ['View Profile', 'Customize Avatar']
    );
    assert.equal(selfMenu.items.some((item) => item.label === 'Ping'), false);
    assert.equal(selfMenu.items.some((item) => item.label?.startsWith('Block')), false);
    assert.equal(selfMenu.context.localUser, true);
    assert.equal(harness.emitted.length, 0);

    selfMenu.items.find((item) => item.label === 'View Profile').action();
    selfMenu.items.find((item) => item.label === 'Customize Avatar').action();
    assert.deepEqual(profileCalls, [
        ['local-public-key', undefined],
        ['local-public-key', 'avatar']
    ]);

    rows[0].dispatch('contextmenu', { clientX: 44, clientY: 55 });
    selfMenu = harness.contextMenus.at(-1);
    assert.equal(selfMenu.x, 44);
    assert.equal(selfMenu.y, 55);
    assert.equal(harness.emitted.length, 0);

    rows[0].dispatch('keydown', { key: 'Enter', target: rows[0] });
    assert.equal(harness.contextMenus.at(-1).context.localUser, true);
    assert.equal(harness.emitted.length, 0);

    rows[1].dispatch('contextmenu', { clientX: 66, clientY: 77 });
    assert.deepEqual(harness.emitted.at(-1), {
        event: 'entity:rightclicked',
        payload: {
            entityId: 'avatar-remote',
            screenX: 66,
            screenY: 77,
            source: 'objects-menu'
        }
    });
});

test('file rows display their known size and expose file-size sorting in View', (t) => {
    const known = makeEntity('known', 'core:file', { name: 'Known', size: 1536 });
    const unknown = makeEntity('unknown', 'core:file', { name: 'Unknown' });
    const harness = createHarness(t, {
        entities: [known, unknown],
        activeIds: ['known', 'unknown']
    });
    const root = harness.menu._buildOptions().content;
    harness.document.body.appendChild(root);

    const rows = root.querySelectorAll('.objects-menu-row');
    assert.equal(rows[0].querySelector('.objects-menu-file-size').textContent, '1.5 KB');
    assert.equal(rows[1].querySelector('.objects-menu-file-size'), null);

    root.querySelector('.objects-menu-view-button').dispatch('click');
    const fileSizeItem = harness.contextMenus.at(-1).items.find((item) => item.label === 'File size');
    assert.equal(fileSizeItem.role, 'menuitemradio');
    assert.equal(fileSizeItem.checked, false);
    fileSizeItem.action();

    assert.equal(harness.menu.preferences.sortBy, 'size');
    assert.equal(harness.storageWrites.at(-1).value.sortBy, 'size');
    assert.equal(root.querySelector('.objects-menu-summary-scope').textContent,
        'objects + other · file size ↑');
});

test('tag chips filter their own hierarchy and row actions reuse the entity context event', (t) => {
    const entity = makeEntity('note-1', 'ext.notes:sticky', {
        name: 'Review notes',
        tags: ['needs review'],
        position: { x: 1, y: 2, z: 3 }
    });
    const harness = createHarness(t, { entities: [entity], activeIds: ['note-1'] });
    const root = harness.menu._buildOptions().content;
    harness.document.body.appendChild(root);

    const chip = root.querySelector('.objects-menu-tag');
    chip.dispatch('click');
    const search = root.querySelector('.objects-menu-search');
    assert.equal(search.value, 'tag:"needs review"');
    assert.equal(harness.document.activeElement, search);
    assert.equal(root.querySelectorAll('.objects-menu-row').length, 1);

    const row = root.querySelector('.objects-menu-row');
    row.dispatch('contextmenu', { clientX: 55, clientY: 66 });
    assert.deepEqual(harness.emitted.at(-1), {
        event: 'entity:rightclicked',
        payload: {
            entityId: 'note-1',
            screenX: 55,
            screenY: 66,
            source: 'objects-menu'
        }
    });

    row.querySelector('.objects-menu-row-action').dispatch('click');
    assert.equal(harness.emitted.at(-1).event, 'entity:rightclicked');
    assert.equal(harness.emitted.at(-1).payload.entityId, 'note-1');
    assert.equal(harness.emitted.at(-1).payload.source, 'objects-menu');

    const beforeNestedKey = harness.emitted.length;
    row.dispatch('keydown', {
        key: 'Enter',
        target: row.querySelector('.objects-menu-row-action')
    });
    assert.equal(harness.emitted.length, beforeNestedKey);
});

test('object and player hierarchy menus expose Go To', () => {
    const entity = {
        id: 'cube-1',
        type: 'core:cube',
        data: {},
        position: new THREE.Vector3(4, 1, -2),
        mesh: new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1))
    };
    entity.mesh.position.copy(entity.position);

    const shown = [];
    const navigated = [];
    const modules = new Map([
        ['core.entities', { api: { get: (id) => id === entity.id ? entity : null } }],
        ['core.ui', { api: {
            showContextMenu: (x, y, items) => shown.push(items),
            goToEntity: (id) => navigated.push(id)
        } }],
        ['core.network', { api: {
            buildPeerContextMenu: () => ({
                menuItems: [{ header: 'Alex' }, { separator: true }, { label: 'View Profile' }]
            })
        } }]
    ]);
    const grid = { modules: { get: (id) => modules.get(id) || null } };

    const interactions = new WorldInteractions(grid);
    interactions.goToEntity = (id) => navigated.push(id);
    interactions._onEntityRightClick({
        entityId: entity.id,
        screenX: 10,
        screenY: 20,
        source: 'objects-menu'
    });
    const objectGoTo = shown.at(-1).find((item) => item.label === 'Go To');
    assert.ok(objectGoTo);
    objectGoTo.action();

    const presence = new PresenceManager(grid);
    presence._showAvatarContextMenu(10, 20, {
        publicKey: 'alex-key',
        presence: { name: 'Alex' },
        entity: { id: 'avatar-alex' },
        source: 'objects-menu'
    });
    const playerGoTo = shown.at(-1).find((item) => item.label === 'Go To');
    assert.ok(playerGoTo);
    playerGoTo.action();

    assert.deepEqual(navigated, ['cube-1', 'avatar-alex']);
});

test('Go To frames the entity from the current side and looks at its center', () => {
    const entity = {
        position: new THREE.Vector3(5, 2, -4),
        mesh: new THREE.Mesh(new THREE.BoxGeometry(2, 4, 2))
    };
    entity.mesh.position.copy(entity.position);
    const camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 1000);
    camera.position.set(-8, 7, 12);
    camera.lookAt(entity.position);
    camera.updateMatrixWorld(true);

    const beforeSide = camera.position.clone().sub(entity.position).normalize();
    const pose = getGoToPose(entity, camera);
    assert.ok(pose);
    assert.ok(pose.distance > 2.25);
    assert.ok(pose.position.clone().sub(pose.target).normalize().distanceTo(beforeSide) < 1e-9);

    const scene = { camera, velocity: new THREE.Vector3(1, 2, 3), freeLookDelta: { x: 4, y: 5 } };
    const grid = { modules: { get: (id) => {
        if (id === 'core.entities') return { api: { get: () => entity } };
        if (id === 'core.scene') return scene;
        return null;
    } } };
    const interactions = new WorldInteractions(grid);
    assert.equal(interactions.goToEntity('target'), true);

    const forward = camera.getWorldDirection(new THREE.Vector3());
    const towardTarget = pose.target.clone().sub(camera.position).normalize();
    assert.ok(forward.distanceTo(towardTarget) < 1e-9);
    assert.deepEqual(scene.velocity.toArray(), [0, 0, 0]);
    assert.deepEqual(scene.freeLookDelta, { x: 0, y: 0 });
});

test('shift box selection toggles selected objects while adding unselected objects', async (t) => {
    const harness = createHarness(t);
    globalThis.window.innerWidth = 100;
    globalThis.window.innerHeight = 100;
    const camera = new THREE.PerspectiveCamera(75, 1, 0.1, 1000);
    camera.position.set(0, 0, 10);
    camera.lookAt(0, 0, 0);
    camera.updateMatrixWorld(true);
    camera.updateProjectionMatrix();

    const scene = new THREE.Scene();
    const makeSelectable = (id, x) => {
        const position = new THREE.Vector3(x, 0, 0);
        const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1));
        mesh.position.copy(position);
        scene.add(mesh);
        return { id, type: 'core:cube', data: {}, position, mesh };
    };
    const left = makeSelectable('left', -2);
    const middle = makeSelectable('middle', 0);
    const right = makeSelectable('right', 2);
    harness.state.entities.push(left, middle, right);
    harness.modulesById.set('core.scene', { camera, scene });

    const screenX = (entity) => (entity.position.clone().project(camera).x + 1) * 50;
    const interactions = new WorldInteractions(harness.grid);
    globalThis.window.addEventListener = () => {};
    globalThis.window.removeEventListener = () => {};

    interactions._selectInRect(screenX(left) - 2, 0, screenX(middle) + 2, 100);
    assert.deepEqual([...interactions.selection.keys()], ['left', 'middle']);

    // The gesture remembers Shift from mouse-down, so releasing the key just
    // before mouse-up still applies toggle semantics to the completed box.
    interactions._onWorldMouseDown({
        screenX: screenX(middle) - 2,
        screenY: 0,
        shift: true
    });
    interactions._onBoxMouseMove({ clientX: screenX(right) + 2, clientY: 100 });
    interactions._onBoxMouseUp({ button: 0, shiftKey: false });
    assert.deepEqual([...interactions.selection.keys()], ['left', 'right']);

    interactions._clearSelection();
    for (const entity of [left, middle, right]) entity.mesh.geometry.dispose();
    await new Promise((resolve) => setTimeout(resolve, 0));
});

test('model double-click policy exposes deliberate actions and bypasses stale methods', () => {
    const calls = { stale: 0, visibility: 0, commits: 0, viewer: 0, open: 0 };
    const model = {
        id: 'legacy-model',
        type: 'core:file',
        data: {
            name: 'legacy.glb',
            mimeType: 'model/gltf-binary',
            showModel: true
        },
        applyModelVisibility: () => { calls.visibility += 1; },
        open: () => { calls.open += 1; }
    };

    assert.deepEqual(
        getFileDoubleClickActions(model),
        ['none', 'toggle-model', 'viewer', 'external']
    );
    assert.equal(getDefaultFileDoubleClickAction(model), 'none');
    assert.equal(getFileDoubleClickAction(model), 'none');

    model.onInteract = () => { calls.stale += 1; };
    const folder = {
        id: 'folder',
        type: 'core:directory',
        data: {},
        onInteract: () => { folder.interactions += 1; },
        interactions: 0
    };
    let current = model;
    const interactions = new WorldInteractions({
        modules: {
            get: (id) => {
                if (id === 'core.entities') return { api: { get: () => current } };
                if (id === 'core.spaces') {
                    return { api: { commitEntityTransform: () => { calls.commits += 1; } } };
                }
                return null;
            },
            emit: () => { calls.viewer += 1; }
        }
    });

    interactions._onEntityDoubleClick({ entityId: model.id });
    model.data.dblClickAction = 'toggle-model';
    interactions._onEntityDoubleClick({ entityId: model.id });
    model.data.dblClickAction = 'viewer';
    interactions._onEntityDoubleClick({ entityId: model.id });
    model.data.dblClickAction = 'external';
    interactions._onEntityDoubleClick({ entityId: model.id });
    assert.deepEqual(calls, { stale: 0, visibility: 1, commits: 1, viewer: 1, open: 1 });
    assert.equal(model.data.showModel, false);

    current = folder;
    interactions._onEntityDoubleClick({ entityId: folder.id });
    assert.equal(folder.interactions, 1);
});

test('model up-axis property absorbs a legacy correction and undo restores both layers', async (t) => {
    const harness = createHarness(t);
    const previousOption = globalThis.Option;
    globalThis.Option = function Option(text, value) {
        const option = harness.document.createElement('option');
        option.textContent = text;
        option.value = value;
        return option;
    };
    t.after(() => {
        if (previousOption === undefined) delete globalThis.Option;
        else globalThis.Option = previousOption;
    });

    const model = {
        id: 'legacy-model',
        type: 'core:file',
        data: {
            name: 'legacy.obj',
            mimeType: 'model/obj'
        },
        position: new THREE.Vector3(),
        rotation: new THREE.Euler(-Math.PI / 2, 0, 0),
        scale: new THREE.Vector3(1, 1, 1),
        mesh: new THREE.Group(),
        modelGroup: new THREE.Group(),
        applyModelVisibility() {}
    };
    model.mesh.add(model.modelGroup);
    let commits = 0;
    harness.modulesById.get('core.entities').api.get = () => model;
    harness.modulesById.set('core.spaces', {
        api: {
            commitEntityTransform() { commits++; }
        }
    });

    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    const pane = interactions._buildPropertiesPane(model);
    const axisRow = pane.children.find((row) => row.children[0]?.textContent === 'Model up');
    assert.ok(axisRow);
    const select = axisRow.children[1];
    assert.deepEqual(select.children.map((option) => option.textContent), [
        'Current (legacy)', 'Auto (Z-up)', 'Y-up', 'Z-up'
    ]);

    select.value = 'auto';
    select.dispatch('change');
    assert.equal(model.data.modelUpAxis, 'auto');
    assert.ok(Math.abs(model.rotation.x) < 1e-9);
    assert.equal(model.modelGroup.rotation.x, -Math.PI / 2);
    assert.equal(commits, 1);

    await interactions.history.undo();
    assert.equal(Object.prototype.hasOwnProperty.call(model.data, 'modelUpAxis'), false);
    assert.equal(model.rotation.x, -Math.PI / 2);
    assert.ok(Math.abs(model.modelGroup.rotation.x) < 1e-9);

    await interactions.history.redo();
    assert.equal(model.data.modelUpAxis, 'auto');
    assert.ok(Math.abs(model.rotation.x) < 1e-9);
    assert.equal(model.modelGroup.rotation.x, -Math.PI / 2);
});

test('GIF properties expose a persisted loop toggle', (t) => {
    const harness = createHarness(t);
    const previousOption = globalThis.Option;
    globalThis.Option = function Option(text, value) {
        const option = harness.document.createElement('option');
        option.textContent = text;
        option.value = value;
        return option;
    };
    t.after(() => {
        if (previousOption === undefined) delete globalThis.Option;
        else globalThis.Option = previousOption;
    });

    let loopUpdates = 0;
    const commits = [];
    const gifEntity = Object.assign(Object.create(FileEntity.prototype), {
        id: 'animation-gif',
        type: 'core:file',
        data: {
            name: 'animation.gif',
            mimeType: 'image/gif',
            loopAnimation: false
        },
        position: new THREE.Vector3(),
        rotation: new THREE.Euler(),
        scale: new THREE.Vector3(1, 1, 1),
        mesh: new THREE.Group(),
        applyAnimationLoop() { loopUpdates++; }
    });
    harness.modulesById.set('core.spaces', {
        api: {
            commitEntityTransform(entityId, properties) {
                commits.push({ entityId, properties });
            }
        }
    });

    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    const pane = interactions._buildPropertiesPane(gifEntity);
    const loopRow = pane.children.find((row) => row.children[0]?.textContent === 'Loop');
    assert.ok(loopRow);
    const checkbox = loopRow.children[1];
    assert.equal(checkbox.checked, false);

    checkbox.checked = true;
    checkbox.dispatch('change');
    assert.equal(gifEntity.data.loopAnimation, true);
    assert.equal(loopUpdates, 1);
    assert.equal(commits.length, 1);
    assert.equal(commits[0].entityId, gifEntity.id);

    const childMeta = { cid: 'child-gif', name: 'animation.gif', loopAnimation: true };
    const parent = {
        id: 'folder',
        data: {},
        children: [childMeta],
        _commitRoot() {
            harness.modulesById.get('core.spaces').api.commitEntityTransform(this.id);
        }
    };
    gifEntity.data.parentDir = parent.id;
    gifEntity.data.childId = childMeta.cid;
    harness.modulesById.get('core.entities').api.get = (id) => id === parent.id ? parent : null;

    checkbox.checked = false;
    checkbox.dispatch('change');
    assert.equal(Object.prototype.hasOwnProperty.call(childMeta, 'loopAnimation'), false);
    assert.equal(commits.length, 2);
    assert.equal(commits[1].entityId, parent.id);
});

test('Video properties expose autoplay state and duplication preserves the setting', (t) => {
    const harness = createHarness(t);
    const previousOption = globalThis.Option;
    globalThis.Option = function Option(text, value) {
        const option = harness.document.createElement('option');
        option.textContent = text;
        option.value = value;
        return option;
    };
    t.after(() => {
        if (previousOption === undefined) delete globalThis.Option;
        else globalThis.Option = previousOption;
    });

    const commits = [];
    let autoplayUpdates = 0;
    const video = Object.assign(Object.create(FileEntity.prototype), {
        id: 'autoplay-video',
        type: 'core:file',
        data: {
            name: 'trailer.mp4',
            mimeType: 'video/mp4',
            autoplay: false,
            loopAnimation: false,
            showBezel: true
        },
        autoplayState: 'blocked',
        autoplayStatusMessage: 'Browser blocked unmuted autoplay; press Play',
        position: new THREE.Vector3(1, 2, 3),
        rotation: new THREE.Euler(0.1, 0.2, 0.3),
        scale: new THREE.Vector3(1, 1, 1),
        mesh: new THREE.Group()
    });
    harness.modulesById.set('core.files', {
        api: {
            applyAutoplay(entityId) {
                assert.equal(entityId, video.id);
                autoplayUpdates++;
                return true;
            }
        }
    });
    harness.modulesById.set('core.spaces', {
        api: {
            commitEntityTransform(entityId) {
                commits.push(entityId);
            }
        }
    });

    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    const pane = interactions._buildPropertiesPane(video);
    const autoplayRow = pane.children.find((row) => row.children[0]?.textContent === 'Autoplay');
    assert.ok(autoplayRow);
    const checkbox = autoplayRow.children[1];
    const status = autoplayRow.children[2];
    assert.equal(checkbox.checked, false);
    assert.equal(status.textContent, 'Blocked — press Play');

    checkbox.checked = true;
    checkbox.dispatch('change');
    assert.equal(video.data.autoplay, true);
    assert.equal(autoplayUpdates, 1);
    assert.deepEqual(commits, [video.id]);

    const duplicate = interactions._cloneData(video, { x: 2, y: 0, z: -1 });
    assert.equal(duplicate.autoplay, true);
    assert.deepEqual(duplicate.position, { x: 3, y: 2, z: 2 });
    assert.equal(duplicate.id, undefined);

    const folderMeta = interactions._folderMetaFromEntity(video);
    assert.equal(folderMeta.autoplay, true);
});

test('GIF speed and image bezel properties persist standalone and in folders', (t) => {
    const harness = createHarness(t);
    const previousOption = globalThis.Option;
    globalThis.Option = function Option(text, value) {
        const option = harness.document.createElement('option');
        option.textContent = text;
        option.value = value;
        return option;
    };
    t.after(() => {
        if (previousOption === undefined) delete globalThis.Option;
        else globalThis.Option = previousOption;
    });
    let bezelUpdates = 0;
    const commits = [];
    const gifEntity = Object.assign(Object.create(FileEntity.prototype), {
        id: 'styled-gif',
        type: 'core:file',
        data: {
            name: 'animation.gif',
            mimeType: 'image/gif',
            animationSpeed: 1,
            showBezel: true
        },
        position: new THREE.Vector3(),
        rotation: new THREE.Euler(),
        scale: new THREE.Vector3(1, 1, 1),
        mesh: new THREE.Group(),
        applyBezelVisibility() { bezelUpdates++; }
    });
    harness.modulesById.set('core.spaces', {
        api: {
            commitEntityTransform(entityId) {
                commits.push(entityId);
            }
        }
    });

    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    const pane = interactions._buildPropertiesPane(gifEntity);
    const speedRow = pane.children.find((row) => row.children[0]?.textContent === 'GIF speed');
    const bezelRow = pane.children.find((row) => row.children[0]?.textContent === 'Bezel');
    assert.ok(speedRow);
    assert.ok(bezelRow);

    const speedSlider = speedRow.children[1];
    speedSlider.value = '200';
    speedSlider.dispatch('input');
    speedSlider.dispatch('change');
    assert.equal(gifEntity.data.animationSpeed, 2);
    assert.deepEqual(commits, [gifEntity.id]);

    const bezelBox = bezelRow.children[1];
    bezelBox.checked = false;
    bezelBox.dispatch('change');
    assert.equal(gifEntity.data.showBezel, false);
    assert.equal(bezelUpdates, 1);
    assert.deepEqual(commits, [gifEntity.id, gifEntity.id]);

    const childMeta = {
        cid: 'child-gif',
        name: 'animation.gif',
        animationSpeed: 2,
        showBezel: false
    };
    const parent = {
        id: 'folder',
        children: [childMeta],
        _commitRoot() {
            harness.modulesById.get('core.spaces').api.commitEntityTransform(this.id);
        }
    };
    gifEntity.data.parentDir = parent.id;
    gifEntity.data.childId = childMeta.cid;
    harness.modulesById.get('core.entities').api.get = (id) => id === parent.id ? parent : null;

    speedSlider.value = '100';
    speedSlider.dispatch('input');
    speedSlider.dispatch('change');
    bezelBox.checked = true;
    bezelBox.dispatch('change');
    assert.equal(Object.prototype.hasOwnProperty.call(childMeta, 'animationSpeed'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(childMeta, 'showBezel'), false);
    assert.deepEqual(commits.slice(-2), [parent.id, parent.id]);
});

test('runtime double-click policy bypasses stale file defaults', () => {
    const calls = [];
    const makeFile = (data, methods = {}) => ({
        id: data.name,
        type: 'core:file',
        data,
        // Simulate the pre-change instance method that survived core.files HMR.
        onInteract: () => calls.push(`stale:${data.name}`),
        ...methods
    });
    const media = makeFile({ name: 'song.mp3', mimeType: 'audio/mpeg' }, {
        togglePlayback: () => calls.push('play')
    });
    const generic = makeFile({ name: 'archive.zip', mimeType: 'application/zip' }, {
        open: () => calls.push('open')
    });
    const external = makeFile({
        name: 'explicit.zip',
        mimeType: 'application/zip',
        dblClickAction: 'external'
    }, { open: () => calls.push('external') });
    let current = media;
    const interactions = new WorldInteractions({
        modules: {
            get: () => ({ api: { get: () => current } }),
            emit: () => calls.push('viewer')
        }
    });

    interactions._onEntityDoubleClick({ entityId: media.id });
    current = generic;
    interactions._onEntityDoubleClick({ entityId: generic.id });
    current = external;
    interactions._onEntityDoubleClick({ entityId: external.id });

    assert.deepEqual(calls, ['external']);
});

test('stale file objects still receive type-appropriate double-click choices', () => {
    const media = {
        type: 'core:file',
        data: { name: 'clip.mp4', mimeType: 'video/mp4' }
    };
    const generic = {
        type: 'core:file',
        data: { name: 'archive.zip', mimeType: 'application/zip' }
    };

    assert.deepEqual(getFileDoubleClickActions(media), ['none', 'play', 'external']);
    assert.equal(getFileDoubleClickAction(media), 'none');
    assert.deepEqual(getFileDoubleClickActions(generic), ['none', 'external']);
    assert.equal(getFileDoubleClickAction(generic), 'none');
});

test('local storage files open through serializable managed viewer targets', (t) => {
    const harness = createHarness(t);
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    interactions._buildFileViewerOptions = () => ({
        title: 'Local notes',
        content: harness.document.createElement('div'),
        width: 480,
        height: 520
    });
    const source = {
        localFile: {
            hash: 'A'.repeat(64),
            name: '  notes.txt  ',
            size: 12.8,
            mimeType: 'application/octet-stream',
            sourcePath: '/private/notes.txt'
        }
    };

    assert.deepEqual(normalizeFileViewerTarget(source), {
        localFile: {
            hash: 'a'.repeat(64),
            name: 'notes.txt',
            size: 12,
            mimeType: 'text/plain'
        }
    });
    interactions._openFileViewer(source);
    assert.deepEqual(harness.windowManager.created.params, {
        localFile: {
            hash: 'a'.repeat(64),
            name: 'notes.txt',
            size: 12,
            mimeType: 'text/plain'
        }
    });
    assert.equal('sourcePath' in harness.windowManager.created.params.localFile, false);
});

test('model file viewers route local bytes through the interactive 3D preview', async (t) => {
    const model = {
        id: 'model-file',
        type: 'core:file',
        data: {
            name: 'preview.obj',
            mimeType: 'model/obj',
            hash: 'abc123'
        }
    };
    const harness = createHarness(t, { entities: [model], activeIds: [model.id] });
    harness.modulesById.get('core.entities').api.get = () => model;
    const blob = new Blob(['o Preview\nv 0 0 0\n'], { type: 'model/obj' });
    harness.modulesById.set('core.files', {
        api: { ensureBlob: async () => blob }
    });
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    let mounted = null;
    interactions._mountModelViewer = async (content, entity, receivedBlob) => {
        mounted = { content, entity, blob: receivedBlob };
    };

    const options = interactions._buildFileViewerOptions(model.id);
    harness.document.body.appendChild(options.content);
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(options.width, 560);
    assert.equal(options.height, 560);
    assert.equal(mounted?.entity, model);
    assert.equal(mounted?.blob, blob);
});

test('local catalog models open in the managed 3D viewer without a world entity', async (t) => {
    const hash = 'c'.repeat(64);
    const blob = new Blob(['o Stored\nv 0 0 0\n'], { type: 'model/obj' });
    const harness = createHarness(t);
    harness.modulesById.set('core.files', {
        api: {
            ensureBlob: async (fileId, meta) => {
                assert.equal(fileId, null);
                assert.equal(meta.hash, hash);
                return blob;
            },
            hasBlobFor: async () => true,
            getAuthoritativeFileSize: async () => blob.size,
            getBlobUrl: () => `/api/storage/blob/${hash}`
        }
    });
    const interactions = new WorldInteractions(harness.grid, harness.windowManager);
    let mounted = null;
    interactions._mountModelViewer = async (content, entity, receivedBlob) => {
        mounted = { content, entity, blob: receivedBlob };
    };

    const options = interactions._buildFileViewerOptions({
        localFile: {
            hash,
            name: 'stored.obj',
            size: blob.size,
            mimeType: 'model/obj'
        }
    });
    harness.document.body.appendChild(options.content);
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(options.title, 'stored.obj');
    assert.equal(options.width, 560);
    assert.equal(mounted?.entity?.type, 'core:file');
    assert.equal(mounted?.entity?.data?.hash, hash);
    assert.equal(mounted?.blob, blob);
});

test('spawn refresh waits for spaces to record layer membership', async (t) => {
    const harness = createHarness(t);
    const root = harness.menu._buildOptions().content;
    harness.document.body.appendChild(root);

    const spawned = makeEntity('spawned-1', 'core:cube', { name: 'New Cube' });
    harness.state.entities.push(spawned);
    // core.ui registers first in the real load order; core.spaces tracks the
    // entity later in the same event dispatch.
    harness.grid.modules.on('entity:spawned', () => {
        harness.state.activeIds.add(spawned.id);
    });
    harness.grid.modules.emit('entity:spawned', { entity: spawned });

    assert.equal(root.querySelectorAll('.objects-menu-row').length, 0);
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.deepEqual(
        root.querySelectorAll('.objects-menu-row').map((row) => row.dataset.entityId),
        ['spawned-1']
    );
});

test('presence events refresh colocated user visibility after module load', async (t) => {
    const player = makeEntity('avatar-1', 'core:avatar', { name: 'Nearby', visible: false });
    const harness = createHarness(t, { entities: [player] });
    harness.menu._updatePreferences({ includePlayers: true });
    const root = harness.menu._buildOptions().content;
    harness.document.body.appendChild(root);
    assert.equal(root.querySelectorAll('.objects-menu-row').length, 0);

    const presenceListeners = new Map();
    harness.modulesById.set('core.presence', {
        api: {
            on(event, listener) {
                if (!presenceListeners.has(event)) presenceListeners.set(event, new Set());
                presenceListeners.get(event).add(listener);
            },
            off(event, listener) {
                presenceListeners.get(event)?.delete(listener);
            }
        }
    });
    harness.grid.modules.emit('module:loaded', { id: 'core.presence' });

    player.mesh.visible = true;
    for (const listener of presenceListeners.get('status-change') || []) listener({});
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.deepEqual(
        root.querySelectorAll('.objects-menu-row').map((row) => row.dataset.entityId),
        ['avatar-1']
    );
});

test('live refresh preserves row-action and context-menu return focus', async (t) => {
    const entity = makeEntity('cube-1', 'core:cube', { name: 'Focusable Cube' });
    const harness = createHarness(t, { entities: [entity], activeIds: ['cube-1'] });
    const root = harness.menu._buildOptions().content;
    harness.document.body.appendChild(root);

    const oldAction = root.querySelector('.objects-menu-row-action');
    oldAction.focus();
    const ui = harness.modulesById.get('core.ui');
    ui.contextMenu = { returnFocus: oldAction };

    entity.data.name = 'Updated Cube';
    harness.grid.modules.emit('entity:changed', { id: entity.id, entity });
    await new Promise((resolve) => setTimeout(resolve, 5));

    const newAction = root.querySelector('.objects-menu-row-action');
    assert.notEqual(newAction, oldAction);
    assert.equal(harness.document.activeElement, newAction);
    assert.equal(ui.contextMenu.returnFocus, newAction);
    assert.equal(newAction.isConnected, true);
});

test('active entity ids are returned as a defensive snapshot', () => {
    const manager = new SpaceManager({});
    manager.activeLayer = 2;
    manager.layerEntities.set(2, new Set(['one', 'two']));

    const result = manager.getActiveEntityIds();
    result.delete('one');

    assert.deepEqual([...manager.getActiveEntityIds()], ['one', 'two']);
});

test('shared context-menu actions are keyboard focusable and return focus', (t) => {
    const harness = createHarness(t);
    const trigger = harness.document.createElement('button');
    harness.document.body.appendChild(trigger);
    trigger.focus();

    const contextMenu = new ContextMenu(harness.grid);
    contextMenu.init();

    let activated = 0;
    contextMenu.show(20, 30, [
        { header: 'Sort by' },
        { label: 'Name', action: () => { activated++; } },
        { label: 'Disabled', disabled: true }
    ]);

    const items = contextMenu.container.querySelectorAll('.context-menu-item');
    assert.equal(contextMenu.container.getAttribute('role'), 'menu');
    assert.equal(items[0].getAttribute('role'), 'menuitem');
    assert.equal(items[0].tabIndex, 0);
    assert.equal(items[1].tabIndex, -1);
    assert.equal(harness.document.activeElement, items[0]);

    items[0].dispatch('keydown', { key: 'Enter' });
    assert.equal(activated, 1);
    assert.equal(contextMenu.visible, false);
    assert.equal(harness.document.activeElement, trigger);
    contextMenu.destroy();
});

test('default hierarchy view preserves the prior objects-and-extensions listing', () => {
    assert.deepEqual(DEFAULT_OBJECTS_MENU_VIEW, {
        includeObjects: true,
        includePlayers: false,
        includeOtherEntities: true,
        showTags: true,
        sortBy: 'name',
        sortDirection: 'asc'
    });
});
