// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';

import {
    LIST_MARQUEE_CSS,
    ListMarquee,
    isDeselectAllShortcut,
    isSelectAllShortcut,
    isTextEntryTarget,
    resolveListClickSelection
} from '../src/modules/core/ui/ListSelection.js';
import {
    INVENTORY_MIME,
    InventoryWindow,
    LOCAL_FILE_MIME,
    localFileDragPayload
} from '../src/modules/core/inventory/InventoryWindow.js';
import { PrefabPane } from '../src/modules/core/inventory/ObjectTemplatePane.js';

// --- Minimal DOM ---------------------------------------------------------

class FakeClassList {
    constructor(element) {
        this.element = element;
    }

    _tokens() {
        return new Set(String(this.element.className || '').split(/\s+/).filter(Boolean));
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
    constructor(tagName, ownerDocument) {
        this.tagName = String(tagName).toUpperCase();
        this.ownerDocument = ownerDocument;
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
        this.hidden = false;
        this.draggable = false;
        this.tabIndex = -1;
        this._rect = null;
        this._innerHTML = '';
    }

    get isConnected() {
        let node = this;
        while (node) {
            if (node === this.ownerDocument?.head || node === this.ownerDocument?.body) return true;
            node = node.parentNode;
        }
        return false;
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

    replaceWith(node) {
        const parent = this.parentNode;
        if (!parent) return;
        const index = parent.children.indexOf(this);
        parent.children.splice(index, 1, node);
        node.parentNode = parent;
        this.parentNode = null;
    }

    remove() {
        this.parentNode?.removeChild(this);
    }

    contains(node) {
        return this === node || this.children.some((child) => child.contains(node));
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

    matches(selector) {
        return String(selector).split(',').some((part) => this._matchesOne(part.trim()));
    }

    // Enough of a selector engine for the class, tag, and [data-*] forms the
    // inventory panes actually query with.
    _matchesOne(selector) {
        const attribute = selector.match(/^(.*?)\[([\w-]+)="(.*)"\]$/);
        if (attribute) {
            const [, head, name, value] = attribute;
            const key = name.startsWith('data-')
                ? name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())
                : name;
            const actual = name.startsWith('data-')
                ? this.dataset[key]
                : this.getAttribute(name);
            if (String(actual ?? '') !== value) return false;
            return head ? this._matchesOne(head) : true;
        }
        const classes = selector.match(/\.[\w-]+/g) || [];
        if (classes.length) {
            return classes.every((entry) => this.classList.contains(entry.slice(1)));
        }
        if (selector.startsWith('#')) return this.id === selector.slice(1);
        return this.tagName === selector.toUpperCase();
    }

    closest(selector) {
        let node = this;
        while (node instanceof FakeElement) {
            if (node.matches(selector)) return node;
            node = node.parentNode;
        }
        return null;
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

    getBoundingClientRect() {
        return this._rect
            || { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
    }

    focus() {
        this.ownerDocument.activeElement = this;
    }

    dispatch(type, overrides = {}) {
        const target = overrides.target || this;
        const event = {
            key: '',
            button: 0,
            clientX: 0,
            clientY: 0,
            defaultPrevented: false,
            preventDefault() { this.defaultPrevented = true; },
            stopPropagation() { this.propagationStopped = true; },
            ...overrides,
            target,
            currentTarget: this
        };
        for (const listener of this.listeners.get(type) || []) listener(event);
        return event;
    }

    addEventListener(type, listener) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push(listener);
    }

    removeEventListener(type, listener) {
        const list = this.listeners.get(type) || [];
        const index = list.indexOf(listener);
        if (index >= 0) list.splice(index, 1);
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

    querySelector(selector) {
        return this.querySelectorAll(selector)[0] || null;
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

// A window whose pointer listeners can be driven by hand, so a drag can be
// played out start to finish without a real event loop.
function createFakeWindow() {
    const handlers = new Map();
    return {
        innerWidth: 1280,
        innerHeight: 800,
        addEventListener(type, listener) {
            if (!handlers.has(type)) handlers.set(type, new Set());
            handlers.get(type).add(listener);
        },
        removeEventListener(type, listener) {
            handlers.get(type)?.delete(listener);
        },
        emit(type, event) {
            for (const listener of [...(handlers.get(type) || [])]) listener(event);
        },
        count(type) {
            return handlers.get(type)?.size || 0;
        }
    };
}

// `autoRestore: false` lets a caller tear its own components down first —
// after hooks run in registration order, and destroy() needs a live document.
function installDom(t, { autoRestore = true } = {}) {
    const previousDocument = globalThis.document;
    const previousWindow = globalThis.window;
    const document = new FakeDocument();
    const fakeWindow = createFakeWindow();
    globalThis.document = document;
    globalThis.window = fakeWindow;
    const restore = () => {
        globalThis.document = previousDocument;
        globalThis.window = previousWindow;
    };
    if (autoRestore) t.after(restore);
    return { document, window: fakeWindow, restore };
}

function installIntersectionObserver(t) {
    const previous = globalThis.IntersectionObserver;
    const instances = [];
    class FakeIntersectionObserver {
        constructor(callback, options = {}) {
            this.callback = callback;
            this.options = options;
            this.targets = new Set();
            this.disconnected = false;
            instances.push(this);
        }

        observe(target) {
            this.targets.add(target);
        }

        disconnect() {
            this.disconnected = true;
            this.targets.clear();
        }

        enter(target) {
            this.callback([{ target, isIntersecting: true }]);
        }
    }
    globalThis.IntersectionObserver = FakeIntersectionObserver;
    t.after(() => {
        if (previous === undefined) delete globalThis.IntersectionObserver;
        else globalThis.IntersectionObserver = previous;
    });
    return instances;
}

// Rows stacked top to bottom, tall enough that a band can pick a subset.
function stackRects(elements, { top = 100, height = 20, left = 10, right = 210 } = {}) {
    elements.forEach((element, index) => {
        const y = top + index * height;
        element._rect = {
            left,
            right,
            top: y,
            bottom: y + height,
            width: right - left,
            height
        };
    });
}

// Two tiles per line, so a rectangle and a band disagree about what is hit.
function gridRects(elements, { top = 100, height = 40, width = 60, columns = 2, left = 10 } = {}) {
    elements.forEach((element, index) => {
        const column = index % columns;
        const row = Math.floor(index / columns);
        const x = left + column * width;
        const y = top + row * height;
        element._rect = {
            left: x,
            right: x + width,
            top: y,
            bottom: y + height,
            width,
            height
        };
    });
}

// --- Harness -------------------------------------------------------------

function createHarness(t, {
    items = [],
    localFiles = [],
    prefabs = null,
    filesApi = {}
} = {}) {
    const dom = installDom(t, { autoRestore: false });
    const notifications = [];
    const contextMenus = [];
    const openedExternally = [];
    const placed = [];
    const saved = [];
    const removedPrefabs = [];
    const prefs = { sortBy: 'name', sortDir: 'asc', view: 'grid' };

    const manager = {
        prefs,
        copyOnDragOut: true,
        isVisiting: () => false,
        nearestValidPath: (path) => path,
        listPath: () => [{ name: 'Inventory' }],
        resolveFolder: (path) => (path.length ? null : { children: items }),
        searchItems: (query, basePath) => items
            .filter((meta) => meta.name.toLowerCase().includes(String(query).toLowerCase()))
            .map((meta) => ({ meta, path: basePath })),
        setPref: (key, value) => { prefs[key] = value; },
        moveRecords: () => {},
        removeRecords: async (records) => records.length,
        placeRecords: async (records, _position, opts) => {
            placed.push(...records);
            placed.lastKeep = opts?.keep;
            return records;
        },
        placeLocalFilesInWorld: async (metas) => {
            placed.push(...metas);
            return metas;
        },
        placeLocalFileInWorld: async (meta) => {
            placed.push(meta);
            return meta;
        },
        dropPosition: () => ({ x: 0, y: 1, z: 0 }),
        openItem: async (meta) => { openedExternally.push(meta.name); return true; },
        saveToDisk: async (meta) => { saved.push(meta); return true; },
        createFolder: async () => null,
        renameItem: () => {},
        getSpawnDescriptor: () => null
    };

    const templateManager = prefabs ? {
        prefabs,
        list: () => [...prefabs],
        placementBasePosition: () => ({ x: 10, y: 2, z: -5 }),
        instantiate: async (id, position = null) => {
            placed.push({ id, position });
            return { id };
        },
        instantiateLinked: async (id, position = null) => {
            placed.push({ id: `${id}:linked`, position });
            return { id };
        },
        remove: async (id) => { removedPrefabs.push(id); return true; },
        rename: async () => true,
        getSpawnDescriptor: () => null,
        get: () => null
    } : null;

    const createdWindows = [];
    const uiApi = {
        registerWindowKind: () => () => {},
        showContextMenu: (x, y, entries) => { contextMenus.push({ x, y, entries }); },
        showNotification: (message) => { notifications.push(message); },
        createWindow: (options) => { createdWindows.push(options); return null; }
    };
    const modulesById = new Map([
        ['core.input', { api: { bind() {}, on() {}, off() {} } }],
        ['core.ui', { api: uiApi, windowManager: { windows: new Set() } }],
        ['core.users', { api: { getCurrentUser: () => ({ publicKey: 'me' }) } }],
        ['core.files', {
            api: {
                listLocalStorageFiles: async () => localFiles.map((file) => ({ ...file })),
                ...filesApi
            }
        }],
        ['core.entities', { api: { get: () => null } }]
    ]);
    const busListeners = new Map();
    const emitted = [];
    const grid = {
        modules: {
            get: (id) => modulesById.get(id) || null,
            on(event, listener) {
                if (!busListeners.has(event)) busListeners.set(event, new Set());
                busListeners.get(event).add(listener);
            },
            emit(event, payload) {
                emitted.push({ event, payload });
                for (const listener of busListeners.get(event) || []) listener(payload);
            }
        }
    };

    const inventoryWindow = new InventoryWindow(grid, manager, templateManager);
    inventoryWindow.init();
    t.after(() => {
        inventoryWindow.destroy();
        dom.restore();
    });
    const root = inventoryWindow._buildOptions({ owner: 'me' }).content;
    dom.document.body.appendChild(root);

    return {
        ...dom,
        grid,
        manager,
        templateManager,
        window: inventoryWindow,
        browserWindow: dom.window,
        root,
        notifications,
        contextMenus,
        createdWindows,
        emitted,
        openedExternally,
        placed,
        saved,
        removedPrefabs
    };
}

function makeItem(cid, name, extra = {}) {
    return { cid, name, size: 100, mimeType: 'text/plain', ...extra };
}

function makeLocalFile(hash, name, extra = {}) {
    return {
        hash: hash.repeat(64).slice(0, 64),
        name,
        size: 2048,
        mimeType: 'image/png',
        storageKind: 'copy',
        available: true,
        ...extra
    };
}

const tiles = (root) => root._invList.querySelectorAll('.ginv-tile');
const selectedCids = (root) => [...root._invState.selection];

// --- ListSelection -------------------------------------------------------

test('modified clicks follow the desktop selection conventions', () => {
    const order = ['a', 'b', 'c', 'd'];

    assert.deepEqual(
        resolveListClickSelection({ selectedIds: ['a'], orderedIds: order, targetId: 'c' }),
        { ids: ['c'], anchorId: 'c' },
        'a plain click replaces the selection and becomes the anchor'
    );

    assert.deepEqual(
        resolveListClickSelection({
            selectedIds: ['a', 'b'], orderedIds: order, anchorId: 'b', targetId: 'b', toggle: true
        }),
        { ids: ['a'], anchorId: 'b' },
        'Ctrl/Cmd click on a selected item removes it'
    );
    assert.deepEqual(
        resolveListClickSelection({
            selectedIds: ['a'], orderedIds: order, anchorId: 'a', targetId: 'c', toggle: true
        }),
        { ids: ['a', 'c'], anchorId: 'c' },
        'Ctrl/Cmd click on an unselected item adds it and moves the anchor'
    );

    const forward = resolveListClickSelection({
        selectedIds: ['a'], orderedIds: order, anchorId: 'a', targetId: 'c', range: true
    });
    assert.deepEqual(forward, { ids: ['a', 'b', 'c'], anchorId: 'a' });
    const shrunk = resolveListClickSelection({
        selectedIds: forward.ids, orderedIds: order, anchorId: forward.anchorId,
        targetId: 'b', range: true
    });
    assert.deepEqual(shrunk, { ids: ['a', 'b'], anchorId: 'a' },
        'the anchor stays put so a second Shift click shrinks the same run');

    assert.deepEqual(
        resolveListClickSelection({
            selectedIds: ['d'], orderedIds: order, anchorId: 'c', targetId: 'a',
            range: true, toggle: true
        }),
        { ids: ['d', 'a', 'b', 'c'], anchorId: 'c' },
        'Shift+Ctrl adds a backwards run to what is already selected'
    );

    assert.deepEqual(
        resolveListClickSelection({
            selectedIds: ['a'], orderedIds: order, anchorId: null, targetId: 'c', range: true
        }),
        { ids: ['c'], anchorId: 'c' },
        'a Shift click with no anchor behaves like a plain click'
    );
    assert.deepEqual(
        resolveListClickSelection({
            selectedIds: ['a'], orderedIds: order, anchorId: 'gone', targetId: 'c', range: true
        }),
        { ids: ['c'], anchorId: 'c' },
        'an anchor that is no longer listed cannot define a range'
    );
});

test('select-all shortcuts ignore modifiers and text entry', () => {
    assert.equal(isSelectAllShortcut({ key: 'a', ctrlKey: true }), true);
    assert.equal(isSelectAllShortcut({ key: 'A', metaKey: true }), true);
    assert.equal(isSelectAllShortcut({ key: 'a' }), false);
    assert.equal(isSelectAllShortcut({ key: 'a', ctrlKey: true, shiftKey: true }), false);
    assert.equal(isSelectAllShortcut({ key: 'a', ctrlKey: true, altKey: true }), false);
    assert.equal(isDeselectAllShortcut({ key: 'a', ctrlKey: true, shiftKey: true }), true);
    assert.equal(isDeselectAllShortcut({ key: 'a', ctrlKey: true }), false);

    assert.equal(isTextEntryTarget({ tagName: 'INPUT', type: 'search' }), true);
    assert.equal(isTextEntryTarget({ tagName: 'TEXTAREA' }), true);
    assert.equal(isTextEntryTarget({ isContentEditable: true }), true);
    assert.equal(isTextEntryTarget({ tagName: 'INPUT', type: 'checkbox' }), false);
    assert.equal(isTextEntryTarget({ tagName: 'DIV' }), false);
    assert.equal(isTextEntryTarget(null), false);

    assert.match(LIST_MARQUEE_CSS, /position: fixed/);
});

test('the drag box reports rows in a band and tiles in a rectangle', (t) => {
    const dom = installDom(t);
    const container = dom.document.createElement('div');
    container._rect = { left: 10, top: 100, right: 210, bottom: 300, width: 200, height: 200 };
    dom.document.body.appendChild(container);
    const items = ['a', 'b', 'c', 'd'].map((id) => {
        const element = dom.document.createElement('div');
        element.className = 'item';
        element.dataset.id = id;
        container.appendChild(element);
        return element;
    });
    gridRects(items);

    const selections = [];
    const marquee = new ListMarquee({
        axis: 'xy',
        itemSelector: '.item',
        onSelect: (ids) => selections.push(ids)
    });

    marquee.start({ clientX: 15, clientY: 105 }, container);
    marquee.update({ clientX: 17, clientY: 107 });
    assert.deepEqual(selections, [], 'a jitter below the threshold is not a drag');

    // A tall, narrow box down the left column: 'a' and 'c', never 'b'/'d'.
    marquee.update({ clientX: 20, clientY: 175 });
    assert.deepEqual(selections.at(-1), ['a', 'c']);
    assert.equal(dom.document.body.querySelectorAll('.grid-list-marquee').length, 1);

    // The overlay is clipped to the container even when the pointer leaves it.
    marquee.update({ clientX: 900, clientY: 900 });
    const overlay = dom.document.body.querySelector('.grid-list-marquee');
    assert.equal(overlay.style.left, '15px');
    assert.equal(overlay.style.top, '105px');
    assert.equal(overlay.style.width, '195px');
    assert.equal(overlay.style.height, '195px');
    assert.deepEqual(selections.at(-1), ['a', 'b', 'c', 'd'],
        'hit testing still uses the unclamped pointer position');

    marquee.finish({});
    assert.equal(dom.document.body.querySelectorAll('.grid-list-marquee').length, 0);
    assert.equal(dom.window.count('pointermove'), 0, 'the drag releases its window listeners');

    // The same geometry in band mode ignores the horizontal extent.
    const band = [];
    const rowMarquee = new ListMarquee({
        axis: 'y',
        itemSelector: '.item',
        onSelect: (ids) => band.push(ids)
    });
    rowMarquee.start({ clientX: 15, clientY: 105 }, container);
    rowMarquee.update({ clientX: 20, clientY: 175 });
    assert.deepEqual(band.at(-1), ['a', 'b', 'c', 'd']);
    rowMarquee.finish({});
});

test('custom marquee hit elements ignore enclosing item whitespace', (t) => {
    const dom = installDom(t);
    const container = dom.document.createElement('div');
    container._rect = { left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100 };
    dom.document.body.appendChild(container);

    const item = dom.document.createElement('div');
    item.className = 'item';
    item.dataset.id = 'a';
    item._rect = { left: 10, top: 10, right: 70, bottom: 70, width: 60, height: 60 };
    const content = dom.document.createElement('span');
    content.className = 'content';
    content._rect = { left: 20, top: 20, right: 60, bottom: 40, width: 40, height: 20 };
    item.appendChild(content);
    container.appendChild(item);

    const selections = [];
    const marquee = new ListMarquee({
        axis: 'xy',
        itemSelector: '.item',
        hitElementsOf: (element) => element.querySelectorAll('.content'),
        onSelect: (ids) => selections.push(ids)
    });

    marquee.start({ clientX: 12, clientY: 12 }, container);
    marquee.update({ clientX: 18, clientY: 18 });
    assert.deepEqual(selections.at(-1), [],
        'touching only the enclosing item background does not select it');

    marquee.update({ clientX: 20, clientY: 20 });
    assert.deepEqual(selections.at(-1), ['a'],
        'contact with the configured content selects the enclosing item');
    marquee.finish({});
});

test('a drag box adds to the selection it started from and a bare click clears it', (t) => {
    const dom = installDom(t);
    const container = dom.document.createElement('div');
    container._rect = { left: 0, top: 0, right: 200, bottom: 400, width: 200, height: 400 };
    dom.document.body.appendChild(container);
    const items = ['a', 'b', 'c'].map((id) => {
        const element = dom.document.createElement('div');
        element.className = 'item';
        element.dataset.id = id;
        container.appendChild(element);
        return element;
    });
    stackRects(items, { top: 0, height: 20, left: 0, right: 200 });

    let latest = null;
    let cleared = 0;
    const marquee = new ListMarquee({
        axis: 'y',
        itemSelector: '.item',
        onSelect: (ids) => { latest = ids; },
        onEmptyClick: () => { cleared++; }
    });

    marquee.start({ clientY: 25, ctrlKey: true }, container, { baseIds: ['a'] });
    marquee.update({ clientY: 55 });
    assert.deepEqual(latest, ['a', 'b', 'c'], 'a modified drag keeps what was already selected');
    marquee.finish({});
    assert.equal(cleared, 0, 'a modified press never clears the selection');

    marquee.start({ clientY: 25 }, container, { baseIds: ['a'] });
    marquee.finish({});
    assert.equal(cleared, 1, 'an unmodified press that never moved clears the selection');

    marquee.start({ clientY: 25 }, container);
    marquee.finish({}, { cancel: true });
    assert.equal(cleared, 1, 'a cancelled drag leaves the selection alone');

    // A long press opened a menu under the finger, or the system took it.
    marquee.start({ clientY: 25 }, container, { baseIds: ['a'] });
    dom.window.emit('pointercancel', {});
    assert.equal(marquee.active, false);
    assert.equal(cleared, 1, 'an interrupted press is not a click on empty space');
    assert.equal(dom.window.count('pointercancel'), 0);
});

// --- Inventory tab -------------------------------------------------------

test('world drags copy into Inventory by default and restore the source pose', async () => {
    const source = { id: 'world-file', type: 'core:file', data: {} };
    const captures = [];
    const preserved = [];
    const manager = {
        copyOnDragOut: true,
        isVisiting: () => false,
        canCaptureEntity: () => true,
        async captureEntities(ids, path, options) {
            captures.push({ ids, path, options });
            return { undo() {}, redo() {} };
        }
    };
    const grid = { modules: { get: (id) => id === 'core.entities'
        ? { api: { get: (entityId) => entityId === source.id ? source : null } }
        : null } };
    const inventory = new InventoryWindow(grid, manager);
    let response;
    let prevented = false;
    const event = {
        detail: {
            entityIds: [source.id],
            altKey: false,
            duplicated: false,
            preserveEntities: (ids) => preserved.push(...ids),
            respondWith: (promise) => { response = promise; }
        },
        preventDefault: () => { prevented = true; }
    };

    inventory._onEntityDrop(event, { _invState: { path: ['folder'] } });
    await response;

    assert.equal(prevented, true);
    assert.deepEqual(preserved, [source.id]);
    assert.deepEqual(captures, [{
        ids: [source.id],
        path: ['folder'],
        options: { keep: true }
    }]);
});

test('Alt inverts the default and moves the original into Inventory', async () => {
    const original = { id: 'original-file', type: 'core:file', data: {} };
    const carriedCopy = { id: 'carried-copy', type: 'core:file', data: {} };
    const entities = new Map([[original.id, original], [carriedCopy.id, carriedCopy]]);
    const captures = [];
    const preserved = [];
    const manager = {
        copyOnDragOut: true,
        isVisiting: () => false,
        canCaptureEntity: () => true,
        async captureEntities(ids, path, options) {
            captures.push({ ids, path, options });
            return { undo() {}, redo() {} };
        }
    };
    const grid = { modules: { get: (id) => id === 'core.entities'
        ? { api: { get: (entityId) => entities.get(entityId) } }
        : null } };
    const inventory = new InventoryWindow(grid, manager);
    let response;
    const event = {
        detail: {
            entityIds: [carriedCopy.id],
            altKey: true,
            duplicated: true,
            sourceEntityIdByDraggedId: new Map([[carriedCopy.id, original.id]]),
            preserveEntities: (ids) => preserved.push(...ids),
            respondWith: (promise) => { response = promise; }
        },
        preventDefault() {}
    };

    inventory._onEntityDrop(event, { _invState: { path: [] } });
    await response;

    assert.deepEqual(preserved, [carriedCopy.id],
        'the temporary Alt-drag copy is discarded by the world drag handler');
    assert.deepEqual(captures, [{
        ids: [original.id],
        path: [],
        options: { keep: false }
    }]);
});

test('an Alt-move with no live original leaves the world drop unconsumed', () => {
    const carriedCopy = { id: 'orphaned-copy', type: 'core:file', data: {} };
    const manager = {
        copyOnDragOut: true,
        isVisiting: () => false,
        canCaptureEntity: () => true,
        captureEntities: () => assert.fail('an unmapped carrier must not be captured')
    };
    const grid = { modules: { get: (id) => id === 'core.entities'
        ? { api: { get: (entityId) => entityId === carriedCopy.id ? carriedCopy : null } }
        : null } };
    const inventory = new InventoryWindow(grid, manager);
    let prevented = false;

    inventory._onEntityDrop({
        detail: {
            entityIds: [carriedCopy.id],
            altKey: true,
            duplicated: true,
            sourceEntityIdByDraggedId: new Map()
        },
        preventDefault: () => { prevented = true; }
    }, { _invState: { path: [] } });

    assert.equal(prevented, false,
        'WorldInteractions remains free to finish the ordinary world drop');
});

test('Alt-copy records copy undo semantics and discards its temporary carrier', async () => {
    const carriedCopy = { id: 'copy-carrier', type: 'core:file', data: {} };
    const captures = [];
    const preserved = [];
    const manager = {
        copyOnDragOut: false,
        isVisiting: () => false,
        canCaptureEntity: () => true,
        async captureEntities(ids, path, options) {
            captures.push({ ids, path, options });
            return { undo() {}, redo() {} };
        }
    };
    const grid = { modules: { get: (id) => id === 'core.entities'
        ? { api: { get: (entityId) => entityId === carriedCopy.id ? carriedCopy : null } }
        : null } };
    const inventory = new InventoryWindow(grid, manager);
    let response;

    inventory._onEntityDrop({
        detail: {
            entityIds: [carriedCopy.id],
            altKey: true,
            duplicated: true,
            preserveEntities: (ids) => preserved.push(...ids),
            respondWith: (promise) => { response = promise; }
        },
        preventDefault() {}
    }, { _invState: { path: [] } });
    await response;

    assert.deepEqual(preserved, [carriedCopy.id]);
    assert.deepEqual(captures, [{
        ids: [carriedCopy.id],
        path: [],
        options: { keep: true }
    }], 'undo removes only the copied Inventory record');
});

test('inventory tiles support click, Ctrl, and Shift range selection', (t) => {
    const harness = createHarness(t, {
        items: ['a', 'b', 'c', 'd'].map((name, i) => makeItem(`c${i}`, name))
    });
    const rendered = tiles(harness.root);
    assert.equal(rendered.length, 4);
    assert.equal(harness.root._invList.getAttribute('role'), 'listbox');
    assert.equal(rendered[0].getAttribute('role'), 'option');

    rendered[0].dispatch('click');
    assert.deepEqual(selectedCids(harness.root), ['c0']);
    assert.equal(rendered[0].classList.contains('ginv-selected'), true);
    assert.equal(rendered[0].getAttribute('aria-selected'), 'true');

    rendered[2].dispatch('click', { shiftKey: true });
    assert.deepEqual(selectedCids(harness.root), ['c0', 'c1', 'c2'],
        'Shift click selects the run from the anchor');

    rendered[1].dispatch('click', { ctrlKey: true });
    assert.deepEqual(selectedCids(harness.root), ['c0', 'c2']);
    assert.equal(rendered[1].classList.contains('ginv-selected'), false);

    rendered[3].dispatch('click');
    assert.deepEqual(selectedCids(harness.root), ['c3'], 'a plain click starts over');

    // The tiles are updated in place: a selection change must not rebuild the
    // list, which would cancel an inline rename or an in-flight drag.
    assert.equal(tiles(harness.root)[3], rendered[3]);
});

test('Ctrl+A selects the listed inventory items and Ctrl+Shift+A clears them', (t) => {
    const harness = createHarness(t, {
        items: ['alpha', 'beta', 'gamma'].map((name, i) => makeItem(`c${i}`, name))
    });

    const handled = harness.root.dispatch('keydown', {
        key: 'a',
        ctrlKey: true,
        target: harness.root._invList
    });
    assert.deepEqual(selectedCids(harness.root), ['c0', 'c1', 'c2']);
    assert.equal(handled.defaultPrevented, true,
        'the shortcut is consumed so KeyA cannot also strafe the avatar');
    assert.equal(harness.notifications.at(-1), 'Selected 3 items');
    assert.match(harness.root._invCount.textContent, /3 selected$/);

    harness.root.dispatch('keydown', {
        key: 'a', ctrlKey: true, shiftKey: true, target: harness.root._invList
    });
    assert.deepEqual(selectedCids(harness.root), []);
    assert.equal(harness.root._invCount.textContent.includes('selected'), false);

    // A search field keeps its own text select-all.
    harness.root.dispatch('keydown', {
        key: 'a', ctrlKey: true, target: harness.root._invToolbar.search
    });
    assert.deepEqual(selectedCids(harness.root), []);
});

test('Ctrl+A over the inventory reaches only the items the search shows', (t) => {
    const harness = createHarness(t, {
        items: [makeItem('c0', 'report.txt'), makeItem('c1', 'notes.txt'), makeItem('c2', 'photo.png')]
    });
    harness.root._invState.query = 'txt';
    harness.window._renderInto(harness.root);

    harness.root.dispatch('keydown', { key: 'a', ctrlKey: true, target: harness.root._invList });
    assert.deepEqual(selectedCids(harness.root).sort(), ['c0', 'c1']);
});

test('a drag box over inventory tiles selects them and feeds the drag payload', (t) => {
    const harness = createHarness(t, {
        items: ['a', 'b', 'c', 'd'].map((name, i) => makeItem(`c${i}`, name))
    });
    const list = harness.root._invList;
    list._rect = { left: 10, top: 100, right: 210, bottom: 300, width: 200, height: 200 };
    gridRects(tiles(harness.root));
    let hitElementQueries = 0;
    for (const tile of tiles(harness.root)) {
        const querySelectorAll = tile.querySelectorAll.bind(tile);
        tile.querySelectorAll = (selector) => {
            if (selector === '.ginv-preview, .ginv-name, .ginv-sub') {
                hitElementQueries += 1;
            }
            return querySelectorAll(selector);
        };
        const rect = tile.getBoundingClientRect();
        tile.querySelector('.ginv-preview')._rect = {
            left: rect.left + 4, top: rect.top + 4,
            right: rect.right - 4, bottom: rect.top + 22,
            width: rect.width - 8, height: 18
        };
        tile.querySelector('.ginv-name')._rect = {
            left: rect.left + 10, top: rect.top + 24,
            right: rect.right - 10, bottom: rect.top + 30,
            width: rect.width - 20, height: 6
        };
        tile.querySelector('.ginv-sub')._rect = {
            left: rect.left + 10, top: rect.top + 32,
            right: rect.right - 10, bottom: rect.top + 38,
            width: rect.width - 20, height: 6
        };
    }

    const slots = list.querySelectorAll('.ginv-tile-slot');
    assert.equal(slots.length, 4);
    assert.equal(tiles(harness.root)[0].parentNode, slots[0],
        'the grid track is separate from the compact draggable tile');
    assert.match(harness.document.getElementById('grid-inventory-styles').textContent,
        /\.ginv-list\.ginv-grid > \.ginv-tile-slot \{[^}]*align-items:flex-start/s,
        'the slot keeps its nested tile sized to the preview and labels');

    // A press in the transparent part of a grid track targets the slot, not
    // its nested draggable tile, and must therefore begin marquee selection.
    list.dispatch('pointerdown', { button: 0, clientX: 10, clientY: 100, target: slots[0] });
    assert.equal(harness.document.activeElement, list, 'the list takes focus for Ctrl+A');
    harness.browserWindow.emit('pointermove', {
        clientX: 13, clientY: 104, preventDefault() {}
    });
    assert.deepEqual(selectedCids(harness.root), [],
        'crossing only tile padding does not highlight the item');
    harness.browserWindow.emit('pointermove', {
        clientX: 20, clientY: 175, preventDefault() {}
    });
    assert.deepEqual(selectedCids(harness.root), ['c0', 'c2'],
        'a narrow box down one column skips the neighbouring column');
    assert.equal(hitElementQueries, 4,
        'grid hit elements are queried once per tile, not on every pointer move');
    harness.browserWindow.emit('pointerup', { preventDefault() {} });

    const transferred = new Map();
    tiles(harness.root)[0].dispatch('dragstart', {
        dataTransfer: {
            setData: (type, value) => transferred.set(type, value),
            getData: (type) => transferred.get(type) || ''
        }
    });
    assert.deepEqual(
        JSON.parse(transferred.get(INVENTORY_MIME)).records.map((record) => record.cid),
        ['c0', 'c2'],
        'dragging a selected tile carries the whole group'
    );

    // A press that never moves clears the selection again.
    list.dispatch('pointerdown', { button: 0, clientX: 15, clientY: 105, target: list });
    harness.browserWindow.emit('pointerup', { preventDefault() {} });
    assert.deepEqual(selectedCids(harness.root), []);
});

test('inventory list view marquee keeps full-row vertical-band hit testing', (t) => {
    const harness = createHarness(t, {
        items: ['a', 'b', 'c'].map((name, i) => makeItem(`c${i}`, name))
    });
    harness.manager.prefs.view = 'list';
    harness.window._renderInto(harness.root);

    const list = harness.root._invList;
    list._rect = { left: 10, top: 100, right: 310, bottom: 300, width: 300, height: 200 };
    for (const [index, tile] of tiles(harness.root).entries()) {
        const top = 110 + index * 44;
        tile._rect = { left: 10, top, right: 310, bottom: top + 36, width: 300, height: 36 };
    }

    // Begin in the inter-row background at the far right. In list view the
    // horizontal extent is irrelevant: crossing a row vertically selects it.
    list.dispatch('pointerdown', { button: 0, clientX: 295, clientY: 105, target: list });
    harness.browserWindow.emit('pointermove', {
        clientX: 295, clientY: 170, preventDefault() {}
    });
    assert.deepEqual(selectedCids(harness.root), ['c0', 'c1']);
    harness.browserWindow.emit('pointerup', { preventDefault() {} });
});

test('the inventory background menu offers Select All and Deselect All', (t) => {
    const harness = createHarness(t, {
        items: ['a', 'b'].map((name, i) => makeItem(`c${i}`, name))
    });
    const list = harness.root._invList;

    list.dispatch('contextmenu', { clientX: 5, clientY: 6, target: list });
    const entries = harness.contextMenus.at(-1).entries;
    const selectAll = entries.find((entry) => entry.label?.startsWith('Select All'));
    assert.equal(selectAll.label, 'Select All (2)');
    assert.equal(entries.find((entry) => entry.label === 'Deselect All').disabled, true);
    selectAll.action();
    assert.deepEqual(selectedCids(harness.root), ['c0', 'c1']);

    list.dispatch('contextmenu', { clientX: 5, clientY: 6, target: list });
    const afterEntries = harness.contextMenus.at(-1).entries;
    assert.equal(afterEntries[0].header, '2 selected');
    afterEntries.find((entry) => entry.label === 'Deselect All').action();
    assert.deepEqual(selectedCids(harness.root), []);
});

test('a right-click inside a multi-selection keeps the group for batch actions', (t) => {
    const harness = createHarness(t, {
        items: ['a', 'b', 'c'].map((name, i) => makeItem(`c${i}`, name))
    });
    const rendered = tiles(harness.root);
    rendered[0].dispatch('click');
    rendered[2].dispatch('click', { shiftKey: true });

    rendered[1].dispatch('contextmenu', { clientX: 1, clientY: 2 });
    const entries = harness.contextMenus.at(-1).entries;
    assert.equal(entries[0].header, '3 items');
    assert.ok(entries.find((entry) => entry.label === 'Place 3 in World'));
    assert.deepEqual(selectedCids(harness.root), ['c0', 'c1', 'c2']);

    // Right-clicking outside it retargets the selection instead.
    rendered[0].dispatch('click');
    rendered[2].dispatch('contextmenu', { clientX: 1, clientY: 2 });
    assert.deepEqual(selectedCids(harness.root), ['c2']);
    assert.equal(harness.contextMenus.at(-1).entries[0].header, 'File');
});

test('a folder right-click opens Properties for that folder', (t) => {
    const harness = createHarness(t, {
        items: [
            makeItem('f0', 'Reference', { isDirectory: true, origin: 'grid', children: [] }),
            makeItem('c1', 'notes.txt')
        ]
    });
    const rendered = tiles(harness.root);

    rendered[0].dispatch('contextmenu', { clientX: 12, clientY: 34 });
    const entries = harness.contextMenus.at(-1).entries;
    assert.equal(entries[0].header, 'Folder');
    assert.ok(entries.find((entry) => entry.label === 'Open'));
    const properties = entries.find((entry) => entry.label === 'Properties');
    assert.ok(properties, 'a folder has its own Properties entry');

    properties.action();
    const opened = harness.createdWindows.at(-1);
    assert.equal(opened.kind, 'stored-item-properties');
    assert.equal(opened.params.source, 'inventory');
    assert.equal(opened.params.cid, 'f0');
    assert.deepEqual(opened.params.path, []);
    assert.equal(opened.x, 12);
    assert.equal(opened.y, 34);

    // Files keep the menu they already had.
    rendered[1].dispatch('contextmenu', { clientX: 1, clientY: 2 });
    const fileEntries = harness.contextMenus.at(-1).entries;
    assert.equal(fileEntries[0].header, 'File');
    assert.ok(fileEntries.find((entry) => entry.label === 'Properties'));
});

test('folder tiles paint their custom colour and fall back to the origin default', (t) => {
    const harness = createHarness(t, {
        items: [
            makeItem('f0', 'Tinted', {
                isDirectory: true, origin: 'grid', color: '#22c55e', children: []
            }),
            makeItem('f1', 'Made here', { isDirectory: true, origin: 'grid', children: [] }),
            makeItem('f2', 'Dropped in', { isDirectory: true, origin: 'imported', children: [] }),
            makeItem('c3', 'notes.txt')
        ]
    });
    const iconColor = (cid) => harness.root._invList
        .querySelector(`.ginv-tile[data-cid="${cid}"]`)
        .querySelector('.ginv-icon').style.color;

    assert.equal(iconColor('f0'), '#22c55e');
    assert.equal(iconColor('f1'), '#6366f1', 'folders made in Grid stay indigo');
    assert.equal(iconColor('f2'), '#ffc107', 'imported folders stay amber');
    assert.equal(iconColor('c3'), undefined, 'files keep the tile colour');
});

test('Open on a stored file shows it in a managed 2D viewer window', async (t) => {
    const hash = 'a'.repeat(64);
    const harness = createHarness(t, {
        items: [makeItem('c0', 'notes.md', { hash, mimeType: '', size: 512 })],
        filesApi: { hasBlobFor: async () => true }
    });
    const [tile] = tiles(harness.root);

    tile.dispatch('contextmenu', { clientX: 1, clientY: 2 });
    const entries = harness.contextMenus.at(-1).entries;
    assert.deepEqual(
        entries.filter((entry) => entry.label).map((entry) => entry.label),
        ['Open', 'Open External', 'Save to Disk', 'Properties', 'Place in World', 'Rename', 'Delete']);

    await entries.find((entry) => entry.label === 'Open').action();
    assert.deepEqual(harness.emitted.filter((entry) => entry.event === 'file:open-viewer'), [{
        event: 'file:open-viewer',
        payload: {
            localFile: { hash, name: 'notes.md', size: 512, mimeType: 'text/markdown' }
        }
    }], 'the viewer target is resolved from the stored name when the record has no MIME type');
    assert.deepEqual(harness.openedExternally, [], 'Open no longer leaves Grid');

    // Double-click agrees with the menu's Open rather than keeping the old
    // OS hand-off.
    tile.dispatch('dblclick');
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(
        harness.emitted.filter((entry) => entry.event === 'file:open-viewer').length, 2);
    assert.deepEqual(harness.openedExternally, []);

    // Open External stays available for the same file.
    await entries.find((entry) => entry.label === 'Open External').action();
    assert.deepEqual(harness.openedExternally, ['notes.md']);
});

test('a stored model carries its up-axis into the viewer target', async (t) => {
    const hash = 'd'.repeat(64);
    const harness = createHarness(t, {
        items: [makeItem('c0', 'part.stl', { hash, mimeType: '', modelUpAxis: 'z-up' })],
        filesApi: { hasBlobFor: async () => true }
    });

    tiles(harness.root)[0].dispatch('contextmenu', { clientX: 1, clientY: 2 });
    await harness.contextMenus.at(-1).entries.find((entry) => entry.label === 'Open').action();

    assert.equal(
        harness.emitted.at(-1).payload.localFile.modelUpAxis, 'z-up',
        'dropping it would open a Z-up asset on its side in the preview');
});

test('an inventory teardown mid-probe cancels the open it was waiting on', async (t) => {
    let releaseProbe;
    const harness = createHarness(t, {
        items: [makeItem('c0', 'notes.md', { hash: 'e'.repeat(64), mimeType: 'text/markdown' })],
        filesApi: {
            hasBlobFor: () => new Promise((resolve) => { releaseProbe = resolve; })
        }
    });

    tiles(harness.root)[0].dispatch('contextmenu', { clientX: 1, clientY: 2 });
    const opening = harness.contextMenus.at(-1).entries
        .find((entry) => entry.label === 'Open').action();

    // core.inventory reloads while the availability probe is still pending.
    harness.window.destroy();
    releaseProbe(true);
    assert.equal(await opening, false);
    assert.deepEqual(harness.emitted.filter((entry) => entry.event === 'file:open-viewer'), [],
        'a dead window must not leave a viewer behind');
    assert.deepEqual(harness.openedExternally, []);
});

test('a stored file Grid cannot preview keeps only the explicit external open', async (t) => {
    const harness = createHarness(t, {
        items: [makeItem('c0', 'backup.zip', {
            hash: 'b'.repeat(64),
            mimeType: 'application/zip'
        })],
        filesApi: { hasBlobFor: async () => true }
    });
    const [tile] = tiles(harness.root);

    tile.dispatch('contextmenu', { clientX: 1, clientY: 2 });
    const entries = harness.contextMenus.at(-1).entries;
    assert.equal(entries.some((entry) => entry.label === 'Open'), false);

    await entries.find((entry) => entry.label === 'Open External').action();
    assert.deepEqual(harness.openedExternally, ['backup.zip']);
    assert.deepEqual(harness.emitted.filter((entry) => entry.event === 'file:open-viewer'), []);
});

test('Open falls back to the external path when the bytes are not on this device', async (t) => {
    const harness = createHarness(t, {
        items: [makeItem('c0', 'poster.png', {
            hash: 'c'.repeat(64),
            mimeType: 'image/png'
        })],
        filesApi: { hasBlobFor: async () => false }
    });
    const [tile] = tiles(harness.root);

    tile.dispatch('contextmenu', { clientX: 1, clientY: 2 });
    await harness.contextMenus.at(-1).entries.find((entry) => entry.label === 'Open').action();

    assert.deepEqual(harness.emitted.filter((entry) => entry.event === 'file:open-viewer'), [],
        'a viewer window would only be able to report the missing copy');
    assert.deepEqual(harness.openedExternally, ['poster.png'],
        'openItem owns the "place it in the world to download it" guidance');
});

test('stored image and video items replace their icons with local thumbnails', async (t) => {
    const imageHash = 'a'.repeat(64);
    const videoHash = 'b'.repeat(64);
    const audioHash = 'c'.repeat(64);
    const harness = createHarness(t, {
        items: [
            makeItem('image', 'photo.png', { hash: imageHash, mimeType: 'image/png' }),
            makeItem('video', 'clip.mp4', { hash: videoHash, mimeType: 'video/mp4' }),
            makeItem('audio', 'song.mp3', { hash: audioHash, mimeType: 'audio/mpeg' })
        ],
        filesApi: {
            getLocalStorageStatus: async (hash) => ({
                available: hash !== audioHash,
                size: 100
            }),
            getBlobUrl: (hash, options) => {
                assert.deepEqual(options, {
                    preview: true,
                    mimeType: hash === imageHash ? 'image/png' : 'video/mp4'
                });
                return `/api/storage/blob/${hash}?preview=1`;
            }
        }
    });

    await new Promise((resolve) => setTimeout(resolve, 0));
    const rendered = tiles(harness.root);
    const imageTile = rendered.find((tile) => tile.dataset.cid === 'image');
    const videoTile = rendered.find((tile) => tile.dataset.cid === 'video');
    const audioTile = rendered.find((tile) => tile.dataset.cid === 'audio');
    const imagePreview = imageTile.querySelector('.ginv-preview');
    const videoPreview = videoTile.querySelector('.ginv-preview');
    const audioPreview = audioTile.querySelector('.ginv-preview');
    const image = imagePreview.querySelector('img');
    const video = videoPreview.querySelector('video');

    assert.equal(image.src, `/api/storage/blob/${imageHash}?preview=1`);
    assert.equal(video.src, `/api/storage/blob/${videoHash}?preview=1`);
    assert.equal(video.muted, true);
    assert.equal(video.preload, 'metadata');
    assert.equal(video.alt, undefined, 'only images receive alt text');
    assert.ok(imagePreview.querySelector('.ginv-icon'),
        'the image icon stays visible until decoding succeeds');
    assert.ok(videoPreview.querySelector('.ginv-icon'),
        'the video icon stays visible until a frame is available');

    image.dispatch('load');
    video.dispatch('loadeddata');
    assert.deepEqual(imagePreview.children, [image]);
    assert.deepEqual(videoPreview.children, [video]);
    assert.ok(audioPreview.querySelector('.ginv-icon'),
        'media without an intrinsic visual thumbnail keeps its type icon');
    assert.equal(audioPreview.querySelector('img'), null);
    assert.equal(audioPreview.querySelector('video'), null);
});

test('thumbnail work starts near the viewport and reuses cached source state', async (t) => {
    const observers = installIntersectionObserver(t);
    const hash = 'd'.repeat(64);
    let statusReads = 0;
    const harness = createHarness(t, {
        items: [makeItem('image', 'photo.png', { hash, mimeType: 'image/png' })],
        filesApi: {
            getLocalStorageStatus: async () => {
                statusReads++;
                return { available: true, size: 100 };
            },
            getBlobUrl: () => `/api/storage/blob/${hash}?preview=1`
        }
    });

    await new Promise((resolve) => setTimeout(resolve, 0));
    let preview = tiles(harness.root)[0].querySelector('.ginv-preview');
    assert.equal(statusReads, 0, 'offscreen rows do not probe storage');
    assert.equal(preview.querySelector('img'), null);
    const firstObserver = observers.find((observer) => observer.targets.has(preview));
    assert.equal(firstObserver.options.rootMargin, '160px');
    firstObserver.enter(preview);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(statusReads, 1);
    assert.ok(preview.querySelector('img'));

    harness.window._renderInto(harness.root);
    assert.equal(firstObserver.disconnected, true, 'a rebuild releases the old observer');
    preview = tiles(harness.root)[0].querySelector('.ginv-preview');
    const secondObserver = observers.find((observer) => observer.targets.has(preview));
    secondObserver.enter(preview);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(statusReads, 1, 'the content-addressed availability result is cached');
    assert.ok(preview.querySelector('img'));
});

// --- Local Files tab -----------------------------------------------------

async function openLocalTab(harness) {
    harness.window._setTab(harness.root, 'local');
    await new Promise((resolve) => setTimeout(resolve, 0));
}

// Open a tab's ⋮ menu and return a way to read and choose its rows.
function openListMenu(harness, toolbar) {
    toolbar.menu.dispatch('click');
    const items = harness.contextMenus.at(-1).entries;
    return {
        labels: items.filter((item) => item.label).map((item) => item.label),
        ticked: items.filter((item) => item.checked).map((item) => item.label),
        choose: (label) => items.find((item) => item.label === label).action()
    };
}

test('every tab keeps sort and view in one menu, leaving search and its actions', async (t) => {
    const harness = createHarness(t, { prefabs: [makePrefab('p1', 'Bench')] });
    await openLocalTab(harness);
    const { root } = harness;
    for (const [{ search, menu }, buttons] of [
        [root._invToolbar, 4], [root._localToolbar, 2], [root._templatePane._templateToolbar, 1]
    ]) {
        const row = search.parentNode.children;
        assert.equal(row[0], search);
        assert.equal(row.at(-1), menu);
        assert.equal(row.length - 1, buttons);
        assert.equal(menu.getAttribute('aria-label'), 'Sort and view options');
    }
    const inventory = openListMenu(harness, root._invToolbar);
    assert.deepEqual(inventory.labels,
        ['Name', 'Type', 'Size', 'Date added', 'Reverse order', 'Grid', 'List']);
    assert.deepEqual(inventory.ticked, ['Name', 'Grid']);
});

test('Local Files sorts and switches view from its own menu', async (t) => {
    const harness = createHarness(t, {
        localFiles: [makeLocalFile('1', 'one.png'), makeLocalFile('2', 'two.png')]
    });
    await openLocalTab(harness);
    const names = () => harness.root._localList
        .querySelectorAll('.ginv-local-name').map((row) => row.textContent);
    const menu = () => openListMenu(harness, harness.root._localToolbar);
    assert.deepEqual(names(), ['one.png', 'two.png']);
    assert.deepEqual(menu().ticked, ['Name', 'List']);

    menu().choose('Reverse order');
    assert.deepEqual(names(), ['two.png', 'one.png']);
    menu().choose('Grid');
    assert.equal(harness.root._localList.classList.contains('ginv-grid'), true);
    assert.deepEqual(menu().ticked, ['Name', 'Reverse order', 'Grid']);
    assert.ok(menu().labels.includes('Refresh'));
    assert.equal(harness.manager.prefs.view, 'grid',
        'the Local Files view does not change the Inventory tab preference');
});

test('Local Files rows use the same image and video thumbnail path', async (t) => {
    const image = makeLocalFile('1', 'one.png');
    const video = makeLocalFile('2', 'two.mp4', { mimeType: 'video/mp4' });
    const harness = createHarness(t, {
        localFiles: [image, video],
        filesApi: {
            getLocalStorageStatus: async () => ({ available: true, size: 2048 }),
            getBlobUrl: (hash) => `/api/storage/blob/${hash}?preview=1`
        }
    });
    await openLocalTab(harness);
    await new Promise((resolve) => setTimeout(resolve, 0));

    const rows = harness.root._localList.querySelectorAll('.ginv-local-file');
    assert.ok(rows[0].querySelector('.ginv-preview img'));
    assert.ok(rows[1].querySelector('.ginv-preview video'));
});

test('Local Files icon view keeps grid-track whitespace available for box selection', async (t) => {
    const harness = createHarness(t, {
        localFiles: ['a', 'b', 'c', 'd'].map((name, index) =>
            makeLocalFile(String(index + 1), `${name}.png`))
    });
    await openLocalTab(harness);
    openListMenu(harness, harness.root._localToolbar).choose('Grid');

    const list = harness.root._localList;
    list._rect = { left: 10, top: 100, right: 210, bottom: 300, width: 200, height: 200 };
    const rows = list.querySelectorAll('.ginv-local-file');
    gridRects(rows);
    let hitElementQueries = 0;
    for (const row of rows) {
        const querySelectorAll = row.querySelectorAll.bind(row);
        row.querySelectorAll = (selector) => {
            if (selector === '.ginv-preview, .ginv-local-name, .ginv-local-meta, .ginv-local-size') {
                hitElementQueries += 1;
            }
            return querySelectorAll(selector);
        };
        const rect = row.getBoundingClientRect();
        row.querySelector('.ginv-preview')._rect = {
            left: rect.left + 4, top: rect.top + 4,
            right: rect.right - 4, bottom: rect.top + 22,
            width: rect.width - 8, height: 18
        };
        row.querySelector('.ginv-local-name')._rect = {
            left: rect.left + 10, top: rect.top + 24,
            right: rect.right - 10, bottom: rect.top + 30,
            width: rect.width - 20, height: 6
        };
        row.querySelector('.ginv-local-meta')._rect = {
            left: rect.left + 10, top: rect.top + 32,
            right: rect.right - 10, bottom: rect.top + 36,
            width: rect.width - 20, height: 4
        };
        row.querySelector('.ginv-local-size')._rect = {
            left: rect.left + 15, top: rect.top + 37,
            right: rect.right - 15, bottom: rect.top + 39,
            width: rect.width - 30, height: 2
        };
    }

    const slots = list.querySelectorAll('.ginv-local-file-slot');
    assert.equal(slots.length, 4);
    assert.equal(rows[0].parentNode, slots[0],
        'the icon-grid track is separate from the draggable local-file card');
    assert.match(harness.document.getElementById('grid-inventory-styles').textContent,
        /\.ginv-local-list\.ginv-grid > \.ginv-local-file-slot \{[^}]*align-items:flex-start/s,
        'the slot exposes the grid track around its compact card');

    list.dispatch('pointerdown', { button: 0, clientX: 10, clientY: 100, target: slots[0] });
    assert.equal(harness.document.activeElement, list, 'the Local Files list takes focus');
    harness.browserWindow.emit('pointermove', {
        clientX: 13, clientY: 104, preventDefault() {}
    });
    assert.deepEqual([...harness.root._localState.selection], [],
        'crossing only the card padding does not select the file');
    harness.browserWindow.emit('pointermove', {
        clientX: 20, clientY: 175, preventDefault() {}
    });
    assert.deepEqual([...harness.root._localState.selection],
        [rows[0].dataset.hash, rows[2].dataset.hash],
        'a narrow box selects only the icon cards it reaches');
    assert.equal(hitElementQueries, 4,
        'icon-view hit elements are captured once at marquee start');
    harness.browserWindow.emit('pointerup', { preventDefault() {} });
});

test('Local Files list view keeps full-row marquee hit testing', async (t) => {
    const harness = createHarness(t, {
        localFiles: ['a', 'b', 'c'].map((name, index) =>
            makeLocalFile(String(index + 1), `${name}.png`))
    });
    await openLocalTab(harness);

    const list = harness.root._localList;
    list._rect = { left: 10, top: 100, right: 310, bottom: 300, width: 300, height: 200 };
    const rows = list.querySelectorAll('.ginv-local-file');
    stackRects(rows, { top: 110, height: 44, left: 10, right: 310 });

    list.dispatch('pointerdown', { button: 0, clientX: 295, clientY: 105, target: list });
    harness.browserWindow.emit('pointermove', {
        clientX: 295, clientY: 170, preventDefault() {}
    });
    assert.deepEqual([...harness.root._localState.selection],
        [rows[0].dataset.hash, rows[1].dataset.hash]);
    harness.browserWindow.emit('pointerup', { preventDefault() {} });
});

test('local file rows select like a list and drag as a group', async (t) => {
    const harness = createHarness(t, {
        localFiles: [
            makeLocalFile('1', 'a.png'),
            makeLocalFile('2', 'b.png'),
            makeLocalFile('3', 'c.png')
        ]
    });
    await openLocalTab(harness);

    const rows = harness.root._localList.querySelectorAll('.ginv-local-file');
    assert.equal(rows.length, 3);
    rows[0].dispatch('click');
    rows[2].dispatch('click', { shiftKey: true });
    assert.equal(harness.root._localState.selection.size, 3);
    assert.equal(rows[1].classList.contains('ginv-selected'), true);
    assert.match(harness.root._localSummary.textContent, /3 selected$/);

    const transferred = new Map();
    rows[1].dispatch('dragstart', {
        dataTransfer: {
            setData: (type, value) => transferred.set(type, value),
            getData: (type) => transferred.get(type) || ''
        }
    });
    const payload = JSON.parse(transferred.get(LOCAL_FILE_MIME));
    assert.deepEqual(payload.files.map((file) => file.name), ['a.png', 'b.png', 'c.png']);
    // Single-file consumers — component asset slots, the Space Map save
    // import, the Cyberdeck module drop — read only `file`, so it has to be
    // the row the pointer picked up rather than the first of the group.
    assert.equal(payload.file.name, 'b.png');

    rows[0].dispatch('click');
    assert.equal(harness.root._localState.selection.size, 1);
});

test('a local drag from within a selection names the dragged row, not the first', async (t) => {
    const harness = createHarness(t, {
        localFiles: [
            makeLocalFile('1', 'a.png'),
            makeLocalFile('2', 'gone.png', { available: false, referenced: true }),
            makeLocalFile('3', 'c.png')
        ]
    });
    await openLocalTab(harness);
    harness.window._selectAllLocalRows(harness.root);

    // Rows sort by name: a.png, c.png, gone.png.
    const rows = harness.root._localList.querySelectorAll('.ginv-local-file');
    const transferred = new Map();
    rows[1].dispatch('dragstart', {
        dataTransfer: {
            setData: (type, value) => transferred.set(type, value),
            getData: (type) => transferred.get(type) || ''
        }
    });
    const payload = JSON.parse(transferred.get(LOCAL_FILE_MIME));
    assert.equal(payload.file.name, 'c.png', 'not a.png, which heads the group');
    assert.deepEqual(payload.files.map((file) => file.name), ['a.png', 'c.png'],
        'the group drops the row whose original is missing');

    // An unavailable row cannot start a drag at all.
    const blocked = rows[2].dispatch('dragstart', {
        dataTransfer: {
            setData: () => assert.fail('an unavailable row must not write a drag payload'),
            getData: () => ''
        }
    });
    assert.equal(blocked.defaultPrevented, true);
});

test('dropping a multi-file local drag into the world places every file', async (t) => {
    const harness = createHarness(t, {
        localFiles: [makeLocalFile('1', 'one.png'), makeLocalFile('2', 'two.png')]
    });
    await openLocalTab(harness);

    const files = [makeLocalFile('1', 'one.png'), makeLocalFile('2', 'two.png')]
        .map((file) => localFileDragPayload(file));
    await harness.window._dropLocalFileIntoWorld({
        clientX: 0,
        clientY: 0,
        dataTransfer: { getData: () => JSON.stringify({ file: files[0], files }) }
    });
    assert.deepEqual(harness.placed.map((file) => file.name), ['one.png', 'two.png']);
    assert.equal(harness.notifications.at(-1), 'Placed copies of 2 local files in the world');

    // A payload written before multi-drag still resolves to its one file.
    harness.placed.length = 0;
    await harness.window._dropLocalFileIntoWorld({
        clientX: 0,
        clientY: 0,
        dataTransfer: { getData: () => JSON.stringify({ file: files[1] }) }
    });
    assert.deepEqual(harness.placed.map((file) => file.name), ['two.png']);
});

test('a local file batch menu places and saves only the available rows', async (t) => {
    const harness = createHarness(t, {
        localFiles: [
            makeLocalFile('1', 'one.png'),
            makeLocalFile('2', 'gone.png', { available: false, referenced: true }),
            makeLocalFile('3', 'three.png')
        ]
    });
    await openLocalTab(harness);

    const count = harness.window._selectAllLocalRows(harness.root);
    assert.equal(count, 3);

    const rows = harness.root._localList.querySelectorAll('.ginv-local-file');
    rows[0].dispatch('contextmenu', { clientX: 1, clientY: 2 });
    const entries = harness.contextMenus.at(-1).entries;
    assert.equal(entries[0].header, '3 local files · 1 missing');

    await entries.find((entry) => entry.label?.startsWith('Place')).action();
    assert.deepEqual(harness.placed.map((file) => file.name), ['one.png', 'three.png'],
        'a row whose bytes are missing is skipped rather than failing the batch');

    await entries.find((entry) => entry.label?.startsWith('Save')).action();
    assert.deepEqual(harness.saved.map((file) => file.name), ['one.png', 'three.png']);

    entries.find((entry) => entry.label === 'Deselect All').action();
    assert.equal(harness.root._localState.selection.size, 0);
});

test('missing Local Files deletion reports removed Inventory items without counting them as recovery',
    async (t) => {
        const file = makeLocalFile('1', 'gone.png', { available: false, referenced: true });
        const harness = createHarness(t, {
            localFiles: [file],
            filesApi: {
                async deleteLocalFiles() {
                    return {
                        cancelled: false,
                        deleted: 0,
                        removedInventoryItems: 1,
                        results: [{ hash: file.hash, success: true, deleted: false }],
                        impact: [{
                            hash: file.hash,
                            usages: [
                                { kind: 'inventory', label: 'Inventory — gone.png' },
                                { kind: 'space', label: 'Studio — Missing image' }
                            ]
                        }]
                    };
                }
            }
        });
        await openLocalTab(harness);

        await harness.window._deleteLocalFiles([file], harness.root, { scope: 'missing' });

        assert.equal(harness.notifications.at(-1),
            'Removed 1 Inventory item. 1 other usage still needs recovery.');
    });

test('Ctrl+A on the Local Files tab selects that pane, not the inventory', async (t) => {
    const harness = createHarness(t, {
        items: [makeItem('c0', 'stored.txt')],
        localFiles: [makeLocalFile('1', 'one.png'), makeLocalFile('2', 'two.png')]
    });
    await openLocalTab(harness);

    harness.root.dispatch('keydown', {
        key: 'a', ctrlKey: true, target: harness.root._localList
    });
    assert.equal(harness.root._localState.selection.size, 2);
    assert.deepEqual(selectedCids(harness.root), []);
    assert.equal(harness.notifications.at(-1), 'Selected 2 local files');

    harness.root.dispatch('keydown', {
        key: 'a', ctrlKey: true, shiftKey: true, target: harness.root._localList
    });
    assert.equal(harness.root._localState.selection.size, 0);
});

test('a local file selection drops rows a refresh no longer lists', async (t) => {
    const localFiles = [makeLocalFile('1', 'one.png'), makeLocalFile('2', 'two.png')];
    const harness = createHarness(t, { localFiles });
    await openLocalTab(harness);
    harness.window._selectAllLocalRows(harness.root);
    assert.equal(harness.root._localState.selection.size, 2);

    localFiles.pop();
    await harness.window._refreshLocalFiles(harness.root);
    assert.deepEqual(
        harness.window._selectedLocalFiles(harness.root).map((file) => file.name),
        ['one.png']
    );
});

// --- Prefabs tab ---------------------------------------------------------

const prefabCards = (root) => root._templatePane._templateList.querySelectorAll('.gtemplate-card');

function makePrefab(id, name) {
    return { id, name, type: 'core:cube', updatedAt: 0, preview: { objectCount: 1 } };
}

test('Prefabs sorts and switches view from its own menu', (t) => {
    const harness = createHarness(t, { prefabs: [makePrefab('p1', 'Bench')] });
    harness.window._setTab(harness.root, 'templates');
    const pane = harness.root._templatePane;
    const menu = () => openListMenu(harness, pane._templateToolbar);
    assert.deepEqual(menu().ticked, ['Recent', 'Reverse order', 'Grid']);
    menu().choose('Name');
    menu().choose('Reverse order');
    menu().choose('List');
    assert.deepEqual(menu().ticked, ['Name', 'List']);
    assert.equal(pane._templateList.classList.contains('ginv-rows'), true);
    assert.equal(harness.manager.prefs.view, 'grid');
});

test('Local Files and Prefabs icon views share Inventory tile geometry', async (t) => {
    const harness = createHarness(t, {
        localFiles: [makeLocalFile('1', 'photo.png')],
        prefabs: [makePrefab('p1', 'Bench')]
    });
    await openLocalTab(harness);
    openListMenu(harness, harness.root._localToolbar).choose('Grid');

    const css = harness.document.getElementById('grid-inventory-styles').textContent;
    assert.match(css,
        /\.ginv-local-list\.ginv-grid \{[^}]*minmax\(74px, 1fr\)/s);
    assert.match(css,
        /\.ginv-local-list\.ginv-grid \.ginv-preview \{ width:64px; height:46px;/s);
    assert.match(css,
        /\.gtemplate-list\.ginv-grid \.gtemplate-actions \{ display:none;/s);
});

test('prefab cards select as a group and expose batch place and delete', async (t) => {
    const harness = createHarness(t, {
        prefabs: [makePrefab('p1', 'Bench'), makePrefab('p2', 'Lamp'), makePrefab('p3', 'Tree')]
    });
    harness.window._setTab(harness.root, 'templates');
    const cards = prefabCards(harness.root);
    assert.equal(cards.length, 3);
    assert.equal(cards[0].getAttribute('role'), 'option');

    cards[0].dispatch('click', { target: cards[0] });
    cards[2].dispatch('click', { shiftKey: true, target: cards[2] });
    assert.deepEqual([...harness.root._templatePane._templateState.selection], ['p1', 'p2', 'p3']);
    assert.match(harness.root._templatePane._templateSummary.textContent, /3 selected$/);

    cards[1].dispatch('contextmenu', { clientX: 1, clientY: 2, target: cards[1] });
    const entries = harness.contextMenus.at(-1).entries;
    assert.equal(entries[0].header, '3 Prefabs');

    // Each Prefab gets its own position: instantiate() re-derives the same
    // camera-forward point on every positionless call, so a bare loop would
    // land the whole group in one pile.
    await entries.find((entry) => entry.label === 'Place 3 in Space').action();
    assert.deepEqual(harness.placed.map((entry) => entry.id), ['p1', 'p2', 'p3']);
    assert.deepEqual(harness.placed.map((entry) => entry.position), [
        { x: 10, y: 2, z: -5 },
        { x: 11.2, y: 2, z: -5 },
        { x: 12.4, y: 2, z: -5 }
    ]);
    assert.equal(harness.notifications.at(-1), 'Placed 3 of 3 Prefabs',
        'a batch reports once instead of one toast per Prefab');

    harness.placed.length = 0;
    await entries.find((entry) => entry.label === 'Place 3 Linked').action();
    assert.deepEqual(
        harness.placed.map((entry) => entry.id),
        ['p1:linked', 'p2:linked', 'p3:linked']
    );
    assert.notDeepEqual(harness.placed[0].position, harness.placed[1].position);
    assert.equal(harness.notifications.at(-1), 'Placed 3 of 3 linked Prefabs');
});

test('a batch Prefab placement keeps stacking behaviour if no base point is available', async (t) => {
    const harness = createHarness(t, {
        prefabs: [makePrefab('p1', 'Bench'), makePrefab('p2', 'Lamp')]
    });
    delete harness.templateManager.placementBasePosition;
    harness.window._setTab(harness.root, 'templates');
    harness.window.templatePane.selectAll(harness.root._templatePane);

    const cards = prefabCards(harness.root);
    cards[0].dispatch('contextmenu', { clientX: 1, clientY: 2, target: cards[0] });
    await harness.contextMenus.at(-1).entries
        .find((entry) => entry.label === 'Place 2 in Space').action();
    assert.deepEqual(harness.placed.map((entry) => entry.position), [null, null],
        'a manager that cannot report a base point falls back to its own placement');
});

test('a prefab batch delete removes every selected definition', async (t) => {
    const harness = createHarness(t, {
        prefabs: [makePrefab('p1', 'Bench'), makePrefab('p2', 'Lamp')]
    });
    harness.window._setTab(harness.root, 'templates');
    const pane = harness.root._templatePane;
    assert.equal(harness.window.templatePane.selectAll(pane), 2);

    prefabCards(harness.root)[0].dispatch('contextmenu', {
        clientX: 1, clientY: 2, target: prefabCards(harness.root)[0]
    });
    const entries = harness.contextMenus.at(-1).entries;
    const remove = entries.find((entry) => entry.label === 'Delete 2 Prefabs');
    await remove.submenu[0].action();
    assert.deepEqual(harness.removedPrefabs, ['p1', 'p2']);
    assert.equal(harness.notifications.at(-1), 'Deleted 2 of 2 Prefabs');
    assert.equal(pane._templateState.selection.size, 0);
});

test('a single prefab card keeps its own menu and clicking a button never selects', (t) => {
    const harness = createHarness(t, { prefabs: [makePrefab('p1', 'Bench')] });
    harness.window._setTab(harness.root, 'templates');
    const card = prefabCards(harness.root)[0];

    const button = card.querySelectorAll('button')[0];
    card.dispatch('click', { target: button });
    assert.equal(harness.root._templatePane._templateState.selection.size, 0,
        'a click on Place must not also change the selection');

    card.dispatch('click', { target: card });
    card.dispatch('contextmenu', { clientX: 1, clientY: 2, target: card });
    const entries = harness.contextMenus.at(-1).entries;
    assert.equal(entries[0].header, 'Bench');
    assert.ok(entries.find((entry) => entry.label === 'Rename'));
});

test('a prefab card shows its rendered preview, with the type icon as fallback', (t) => {
    const dataUrl = 'data:image/webp;base64,UklGRhIAAABXRUJQ';
    const harness = createHarness(t, {
        prefabs: [
            { ...makePrefab('p1', 'Bench'), thumbnail: { dataUrl, width: 128, height: 96 } },
            makePrefab('p2', 'Lamp'),
            { ...makePrefab('p3', 'Tree'), thumbnail: { dataUrl: 'javascript:alert(1)' } }
        ]
    });
    harness.window._setTab(harness.root, 'templates');
    const [bench, lamp, tree] = prefabCards(harness.root);

    const image = bench.querySelector('.gtemplate-thumb');
    assert.equal(image.src, dataUrl);
    assert.equal(image.parentNode.className, 'ginv-preview');
    assert.equal(bench.querySelectorAll('.ginv-icon').length, 0);

    assert.equal(lamp.querySelector('.gtemplate-thumb'), null,
        'a Prefab with no preview keeps its type icon');
    assert.equal(lamp.querySelectorAll('.ginv-icon').length, 1);
    assert.equal(tree.querySelector('.gtemplate-thumb'), null,
        'only inline raster data URLs reach an <img>');

    image.dispatch('error');
    assert.equal(bench.querySelectorAll('.ginv-icon').length, 1,
        'a preview that cannot decode falls back to the icon');

    bench.dispatch('contextmenu', { clientX: 1, clientY: 2, target: bench });
    const benchEntries = harness.contextMenus.at(-1).entries;
    assert.ok(benchEntries.find((entry) => entry.label === 'Update Preview'));
    assert.ok(benchEntries.find((entry) => entry.label === 'Clear Preview'));

    lamp.dispatch('contextmenu', { clientX: 1, clientY: 2, target: lamp });
    const lampEntries = harness.contextMenus.at(-1).entries;
    assert.ok(lampEntries.find((entry) => entry.label === 'Update Preview'));
    assert.equal(lampEntries.find((entry) => entry.label === 'Clear Preview'), undefined,
        'there is nothing to clear until a Prefab has a preview');
});

test('Ctrl+A on the Prefabs tab selects the listed prefabs', (t) => {
    const harness = createHarness(t, {
        prefabs: [makePrefab('p1', 'Bench'), makePrefab('p2', 'Lamp')]
    });
    harness.window._setTab(harness.root, 'templates');

    harness.root.dispatch('keydown', {
        key: 'a', ctrlKey: true, target: harness.root._templatePane._templateList
    });
    assert.equal(harness.root._templatePane._templateState.selection.size, 2);
    assert.equal(harness.notifications.at(-1), 'Selected 2 Prefabs');

    harness.root.dispatch('keydown', {
        key: 'a', ctrlKey: true, shiftKey: true, target: harness.root._templatePane._templateList
    });
    assert.equal(harness.root._templatePane._templateState.selection.size, 0);
});

test('a prefab drag box selects the cards it covers', (t) => {
    const harness = createHarness(t, {
        prefabs: ['p1', 'p2', 'p3', 'p4'].map((id, i) => makePrefab(id, `Prefab ${i}`))
    });
    harness.window._setTab(harness.root, 'templates');
    const pane = harness.root._templatePane;
    const list = pane._templateList;
    list._rect = { left: 10, top: 100, right: 210, bottom: 300, width: 200, height: 200 };
    gridRects(prefabCards(harness.root));

    list.dispatch('pointerdown', { button: 0, clientX: 15, clientY: 105, target: list });
    harness.browserWindow.emit('pointermove', { clientX: 130, clientY: 135, preventDefault() {} });
    assert.deepEqual([...pane._templateState.selection], ['p1', 'p2']);
    harness.browserWindow.emit('pointerup', { preventDefault() {} });
    assert.equal(harness.browserWindow.count('pointermove'), 0);
});

test('a prefab selection drops definitions the search hides', (t) => {
    const harness = createHarness(t, {
        prefabs: [makePrefab('p1', 'Bench'), makePrefab('p2', 'Lamp')]
    });
    harness.window._setTab(harness.root, 'templates');
    const pane = harness.root._templatePane;
    harness.window.templatePane.selectAll(pane);
    assert.equal(pane._templateState.anchorId, 'p1');

    pane._templateState.query = 'Lamp';
    harness.window.templatePane.render(pane);
    assert.deepEqual([...pane._templateState.selection], ['p2'],
        'the filtered-out Prefab leaves the selection');
    assert.equal(pane._templateState.anchorId, null,
        'a range anchor the search hid cannot define the next Shift click');
});

test('VRM file menus import through the live Cyberdeck API and leave other file menus alone', async t => {
    const h = createHarness(t, { items: [makeItem('vrm', 'Avatar.VRM'), makeItem('text', 'notes.txt')] });
    const calls = [];
    const ui = h.grid.modules.get('core.ui').api;
    let owner = 'first';
    ui.importVrmAvatar = source => calls.push({ source, owner });
    const vrm = tiles(h.root).find(tile => tile.dataset.cid === 'vrm');
    vrm.dispatch('contextmenu', { clientX: 1, clientY: 2 });
    const action = h.contextMenus.at(-1).entries.find(item => item.label === 'Import VRM avatar');
    assert.ok(action);
    owner = 'replacement'; await action.action();
    assert.deepEqual(calls, [{ source: { kind: 'inventory', record: { cid: 'vrm', path: [] } }, owner: 'replacement' }]);
    tiles(h.root).find(tile => tile.dataset.cid === 'text').dispatch('contextmenu', { clientX: 1, clientY: 2 });
    assert.equal(h.contextMenus.at(-1).entries.some(item => item.label === 'Import VRM avatar'), false);
    const local = makeLocalFile('a', 'Local.vrm');
    h.window._showLocalFileMenu({ clientX: 1, clientY: 2 }, local);
    await h.contextMenus.at(-1).entries.find(item => item.label === 'Import VRM avatar').action();
    assert.deepEqual(calls.at(-1).source, { kind: 'local', file: local });
    h.window._showLocalFileMenu({ clientX: 1, clientY: 2 }, { ...local, available: false });
    assert.equal(h.contextMenus.at(-1).entries.find(item => item.label === 'Import VRM avatar').disabled, true);
});

test('the computer-file highlight survives crossing the list contents', (t) => {
    const harness = createHarness(t);
    const list = harness.root._invList;
    harness.window._setComputerDropHover(list);
    // Leaving the empty message bubbles a dragleave through the list, which
    // clears the highlight that Grid's own item drags use.
    list.dispatch('dragleave');
    assert.equal(list.classList.contains('ginv-file-hover'), true);
    harness.window._setComputerDropHover(null);
    assert.equal(list.classList.contains('ginv-file-hover'), false);
});

test('Place in World keeps the stored item unless copying is switched off', async (t) => {
    const harness = createHarness(t, { items: [makeItem('c0', 'a.txt')] });
    const choose = async (label) => {
        tiles(harness.root)[0].dispatch('contextmenu', { clientX: 1, clientY: 2 });
        await harness.contextMenus.at(-1).entries.find((entry) => entry.label === label).action();
        return harness.placed.lastKeep;
    };
    assert.equal(await choose('Place in World'), true);
    assert.match(harness.notifications.at(-1), /kept in inventory/);

    harness.manager.copyOnDragOut = false;
    assert.equal(await choose('Move to World'), false);

    harness.manager.isVisiting = () => true;
    assert.equal(await choose('Place in World'), true, 'a visited layer may still refuse the item');
});
