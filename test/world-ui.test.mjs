// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import {
    normalizeWorldUIDocument,
    renderWorldUIDocument,
    WORLD_UI_LOCALIZATION_HOOK
} from '../src/modules/core/components/WorldUIDocument.js';
import {
    createWorldUIComponentDefinition,
    WorldUIComponentRuntime
} from '../src/modules/core/components/builtins/WorldUIComponent.js';

class MockElement {
    constructor(tagName, ownerDocument) {
        this.tagName = tagName.toUpperCase();
        this.ownerDocument = ownerDocument;
        this.children = [];
        this.parentElement = null;
        this.style = {};
        this.dataset = {};
        this.attributes = new Map();
        this.listeners = new Map();
        this.classList = { add: (...names) => names.forEach((name) => this.classes.add(name)) };
        this.classes = new Set();
        this.value = '';
        this.textContent = '';
        this.scrollLeft = 0;
        this.scrollTop = 0;
        this.removed = false;
        this.removeCount = 0;
    }

    appendChild(child) {
        child.parentElement = this;
        this.children.push(child);
        return child;
    }

    setAttribute(name, value) {
        this.attributes.set(name, String(value));
    }

    addEventListener(name, listener) {
        if (!this.listeners.has(name)) this.listeners.set(name, []);
        this.listeners.get(name).push(listener);
    }

    dispatch(name, event = {}) {
        const payload = { target: this, defaultPrevented: false, ...event };
        payload.preventDefault ||= () => { payload.defaultPrevented = true; };
        payload.stopPropagation ||= () => { payload.propagationStopped = true; };
        for (const listener of this.listeners.get(name) || []) listener(payload);
        return payload;
    }

    contains(node) {
        return node === this || this.children.some((child) => child.contains(node));
    }

    focus() {
        if (this.ownerDocument.activeElement === this) return;
        this.ownerDocument.activeElement?.blur?.();
        this.ownerDocument.activeElement = this;
        this.dispatch('focus');
    }

    blur() {
        if (this.ownerDocument.activeElement !== this) return;
        this.ownerDocument.activeElement = null;
        this.dispatch('blur');
    }

    remove() {
        this.removeCount++;
        this.removed = true;
        if (this.ownerDocument.activeElement && this.contains(this.ownerDocument.activeElement)) {
            this.ownerDocument.activeElement.blur();
        }
        if (this.parentElement) {
            this.parentElement.children = this.parentElement.children.filter((child) => child !== this);
            this.parentElement = null;
        }
    }
}

function createMockDocument() {
    const document = {
        activeElement: null,
        createElement(tagName) {
            return new MockElement(tagName, document);
        }
    };
    return document;
}

function authoredDocument(overrides = {}) {
    return {
        version: 1,
        id: 'hud',
        localeNamespace: 'demo',
        initialFocus: 'primary',
        width: 800,
        height: 450,
        root: {
            id: 'root',
            type: 'canvas',
            style: { display: 'grid', gridColumns: 2, gridRows: 1, gap: 12 },
            children: [
                {
                    id: 'primary',
                    type: 'button',
                    text: { key: 'primary', fallback: '<b>Primary</b>' },
                    events: { activate: 'hud.activate' },
                    navigation: { right: 'name' },
                    anchor: { x: 1, y: 0, pivotX: 1, pivotY: 0, offsetX: -8, offsetY: 8 },
                    style: { width: 120, height: 40 }
                },
                {
                    id: 'name',
                    type: 'input',
                    value: 'authored',
                    maxLength: 12,
                    navigation: { left: 'primary' },
                    placeholder: { key: 'name', fallback: 'Name' }
                },
                {
                    id: 'items',
                    type: 'scroll',
                    style: { width: 200, height: 100, overflow: 'auto' }
                },
                {
                    id: 'hidden-panel',
                    type: 'panel',
                    visible: false,
                    children: [
                        { id: 'hidden-action', type: 'button', text: 'Hidden' }
                    ]
                }
            ]
        },
        ...overrides
    };
}

test('World UI normalization is idempotent and validates authored references', () => {
    const normalized = normalizeWorldUIDocument(authoredDocument());
    assert.deepEqual(normalizeWorldUIDocument(normalized), normalized);
    assert.deepEqual(
        normalizeWorldUIDocument(JSON.parse(JSON.stringify(normalized))),
        normalized,
        'the persisted JSON document restores to the same normalized model'
    );
    assert.deepEqual(normalized.root.children[0].anchor, {
        x: 1, y: 0, pivotX: 1, pivotY: 0, offsetX: -8, offsetY: 8
    });
    assert.equal(normalized.root.style.gridColumns, 2);
    assert.equal(normalized.root.children[0].events.activate, 'hud.activate');

    assert.throws(() => normalizeWorldUIDocument(authoredDocument({ version: 2 })), /version/);
    assert.throws(() => normalizeWorldUIDocument(authoredDocument({
        initialFocus: 'missing'
    })), /initial focus/);
    const badNavigation = authoredDocument();
    badNavigation.root.children[0].navigation.right = 'missing';
    assert.throws(() => normalizeWorldUIDocument(badNavigation), /navigation\.right/);
    const badEvent = authoredDocument();
    badEvent.root.children[0].events.activate = '<script>';
    assert.throws(() => normalizeWorldUIDocument(badEvent), /must use letters/);
    const unsafeId = authoredDocument();
    unsafeId.root.children[0].id = '__proto__';
    assert.throws(() => normalizeWorldUIDocument(unsafeId), /stable identifier/);
});

test('World UI anchors, focus navigation, localization, and events stay DOM-free', async () => {
    const document = createMockDocument();
    const localizedRequests = [];
    const events = [];
    const view = renderWorldUIDocument(authoredDocument(), {
        document,
        localize: async (key, fallback, metadata) => {
            localizedRequests.push({ key, fallback, metadata });
            return key === 'demo.primary' ? '<i>Localized</i>' : fallback;
        },
        onEvent: (event) => events.push(event)
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    const primary = view.nodes.get('primary');
    assert.equal(primary.textContent, '<i>Localized</i>');
    assert.equal(primary.children.length, 0, 'localized markup remains text, never HTML');
    assert.equal(primary.style.left, '100%');
    assert.equal(primary.style.top, '0%');
    assert.match(primary.style.transform, /translate\(-100%, 0%\)/);
    assert.equal(view.nodes.get('name').placeholder, 'Name');
    assert.ok(localizedRequests.some((request) => request.metadata.nodeId === 'primary'));

    assert.equal(view.focusInitial(), true);
    assert.equal(document.activeElement, primary);
    const keydown = primary.dispatch('keydown', { key: 'ArrowRight' });
    assert.equal(keydown.defaultPrevented, true);
    assert.equal(document.activeElement, view.nodes.get('name'));
    assert.equal(view.activate('primary'), true);
    assert.equal(view.focus('hidden-action'), false);
    assert.equal(view.activate('hidden-action'), false);
    assert.ok(events.some((event) => event.event === 'hud.activate'));
    assert.ok(events.every((event) => {
        assert.doesNotThrow(() => JSON.stringify(event));
        return !Object.values(event).includes(primary);
    }));
    const eventCount = events.length;
    assert.equal(view.setInteractive(false), true);
    assert.equal(view.element.inert, true);
    assert.equal(view.element.dataset.gridWorldUiInteractive, 'false');
    primary.dispatch('click');
    assert.equal(view.activate('primary'), false);
    assert.equal(view.focus('primary'), false);
    assert.equal(events.length, eventCount,
        'native descendants and programmatic controls are gated while inert');
    assert.equal(view.setInteractive(true), true);
    primary.dispatch('click');
    assert.equal(events.length, eventCount + 1);
    view.destroy();
});

test('World UI transient state survives compatible rebuilds without overriding authored values', () => {
    const firstDocument = createMockDocument();
    const first = renderWorldUIDocument(authoredDocument(), { document: firstDocument });
    assert.equal(first.setValue('name', 'local-edit'), true);
    first.nodes.get('items').scrollLeft = 7;
    first.nodes.get('items').scrollTop = 42;
    first.focus('name');
    const state = first.captureState();

    const secondDocument = createMockDocument();
    const second = renderWorldUIDocument(authoredDocument(), { document: secondDocument });
    assert.equal(second.restoreState(state), true);
    assert.equal(second.nodes.get('name').value, 'local-edit');
    assert.equal(second.nodes.get('items').scrollLeft, 7);
    assert.equal(second.nodes.get('items').scrollTop, 42);
    assert.equal(secondDocument.activeElement, second.nodes.get('name'));

    const changed = authoredDocument();
    changed.root.children[1].value = 'new-authored';
    const third = renderWorldUIDocument(changed, { document: createMockDocument() });
    assert.equal(third.restoreState(state), true);
    assert.equal(third.nodes.get('name').value, 'new-authored');
    assert.equal(third.restoreState({ ...state, documentId: 'other' }), false);

    first.destroy();
    second.destroy();
    third.destroy();
});

test('World UI runtime remounts authored documents and disposes its local surface once', async () => {
    const previousDocument = globalThis.document;
    const document = createMockDocument();
    globalThis.document = document;
    try {
        let component = {
            id: 'world-ui-1',
            type: 'world-ui',
            properties: {
                document: authoredDocument(),
                offset: { x: 1, y: 2, z: 3 },
                scale: 2,
                interactive: true,
                doubleSided: false
            }
        };
        let destroyedSurfaces = 0;
        const compositingModes = [];
        const messages = [];
        const localizationRequests = [];
        const ui = {
            api: {
                createWorldSurface({ element, anchor, interactive, compositingMode }) {
                    compositingModes.push(compositingMode);
                    return {
                        element,
                        anchor,
                        interactive,
                        setInteractive(value) { this.interactive = value; return true; },
                        destroy() { destroyedSurfaces++; element.remove(); return true; }
                    };
                }
            }
        };
        const context = {
            target: { kind: 'object', id: 'object-1' },
            object: { mesh: new THREE.Group() },
            component,
            grid: {
                modules: { get: (id) => id === 'core.ui' ? ui : null },
                hooks: {
                    async first(name, request) {
                        localizationRequests.push({ name, request });
                        return request.key === 'demo.primary' ? 'Localized runtime' : undefined;
                    }
                }
            },
            getComponent: () => component,
            setStatus() {},
            manager: {
                emitMessage(target, name, payload) {
                    messages.push({ target, name, payload });
                    return true;
                }
            },
            resolveAsset: async () => { throw new Error('not used'); },
            releaseAsset() {}
        };
        const runtime = new WorldUIComponentRuntime(context);
        runtime.start();
        assert.deepEqual(compositingModes, ['overlay'],
            'authored DOM alpha stays above the canvas instead of exposing a full punch');
        assert.equal(context.object.mesh.children.length, 1);
        assert.deepEqual(runtime.anchor.position.toArray(), [1, 2, 3]);
        assert.equal(runtime.setValue('name', 'local-edit'), true);
        assert.equal(runtime.focus('name'), true);
        assert.equal(runtime.activate('primary'), true);
        assert.equal(messages.at(-1).name, 'hud.activate');
        assert.equal(messages.at(-1).payload.source, 'world-ui');
        const interactiveMessages = messages.length;
        assert.equal(runtime.setInteractive(false), true);
        runtime.view.nodes.get('primary').dispatch('click');
        assert.equal(runtime.activate('primary'), false);
        assert.equal(messages.length, interactiveMessages);
        assert.equal(runtime.view.element.inert, true);
        assert.equal(runtime.setInteractive(true), true);
        assert.equal(runtime.focus('name'), true);
        assert.doesNotThrow(() => JSON.stringify(messages.at(-1).payload));
        const messageCount = messages.length;
        const firstElement = runtime.view.element;

        component = {
            ...component,
            properties: {
                ...component.properties,
                document: {
                    ...component.properties.document,
                    width: 900
                }
            }
        };
        runtime.update();
        assert.deepEqual(compositingModes, ['overlay', 'overlay']);
        assert.equal(runtime.model.width, 900);
        assert.equal(runtime.view.nodes.get('name').value, 'local-edit');
        assert.equal(runtime.view.diagnostics.activeNodeId, 'name');
        assert.equal(destroyedSurfaces, 1);
        assert.equal(firstElement.removeCount, 1,
            'the surface owner removes the retired DOM tree exactly once');
        assert.equal(messages.length, messageCount, 'reload teardown does not synthesize blur events');

        await new Promise((resolve) => setTimeout(resolve, 0));
        assert.ok(localizationRequests.some(({ name }) => name === WORLD_UI_LOCALIZATION_HOOK));
        runtime.destroy();
        runtime.destroy();
        assert.equal(destroyedSurfaces, 2);
        assert.equal(messages.length, messageCount, 'destroy teardown does not synthesize blur events');
        assert.equal(context.object.mesh.children.length, 0);

        const definition = createWorldUIComponentDefinition();
        assert.equal(definition.replication.runtime, 'local-only');
        assert.deepEqual(Object.keys(definition.replication.events).sort(), [
            'activate', 'blur', 'change', 'focus', 'input'
        ]);
        assert.ok(Object.values(definition.replication.events)
            .every((mode) => mode === 'local-only'));
    } finally {
        globalThis.document = previousDocument;
    }
});

test('World UI overlays stay rendered but inert until their host layer is active', () => {
    const previousDocument = globalThis.document;
    const document = createMockDocument();
    globalThis.document = document;
    try {
        let hostActive = false;
        const component = {
            id: 'world-ui-overlay',
            type: 'world-ui',
            properties: {
                document: authoredDocument(),
                offset: { x: 0, y: 0, z: 0.01 },
                scale: 1,
                interactive: true,
                doubleSided: false
            }
        };
        const initialInteractionModes = [];
        const messages = [];
        let destroyedSurfaces = 0;
        const ui = {
            api: {
                createWorldSurface({ element, anchor, interactive }) {
                    initialInteractionModes.push(interactive);
                    return {
                        element,
                        anchor,
                        interactive,
                        setInteractive(value) {
                            this.interactive = value === true;
                            return true;
                        },
                        destroy() {
                            destroyedSurfaces++;
                            element.remove();
                            return true;
                        }
                    };
                }
            }
        };
        const context = {
            target: { kind: 'object', id: 'overlay-object' },
            object: { mesh: new THREE.Group() },
            component,
            grid: {
                modules: { get: (id) => id === 'core.ui' ? ui : null },
                hooks: { first: async (_name, request) => request.fallback }
            },
            isHostActive: () => hostActive,
            getComponent: () => component,
            setStatus() {},
            manager: {
                emitMessage(target, name, payload) {
                    messages.push({ target, name, payload });
                    return true;
                }
            },
            resolveAsset: async () => { throw new Error('not used'); },
            releaseAsset() {}
        };

        const runtime = new WorldUIComponentRuntime(context);
        runtime.start();
        assert.deepEqual(initialInteractionModes, [false]);
        assert.equal(context.object.mesh.children.length, 1,
            'the inactive-layer overlay remains visually mounted');
        assert.equal(runtime.surface.interactive, false);
        assert.equal(runtime.view.element.inert, true);
        runtime.view.nodes.get('primary').dispatch('click');
        assert.equal(runtime.activate('primary'), false);
        assert.equal(runtime.focus('primary'), false);
        assert.equal(runtime.navigate('right', 'primary'), false);
        assert.equal(runtime.setValue('name', 'blocked', { emit: true }), false);
        assert.equal(runtime.setInteractive(true), false,
            'enableInput cannot bypass the inactive-layer gate');
        assert.equal(messages.length, 0);

        hostActive = true;
        assert.equal(runtime.setHostActive(true), true);
        assert.equal(runtime.surface.interactive, true);
        assert.equal(runtime.view.element.inert, false);
        runtime.view.nodes.get('primary').dispatch('click');
        assert.equal(messages.at(-1).name, 'hud.activate',
            'the authored active-layer interaction remains unchanged');

        assert.equal(runtime.setInteractive(false), true);
        hostActive = false;
        runtime.setHostActive(false);
        assert.equal(runtime.setInteractive(true), false);
        hostActive = true;
        runtime.setHostActive(true);
        assert.equal(runtime.surface.interactive, false,
            'a refused overlay enable does not overwrite the runtime input preference');
        assert.equal(runtime.setInteractive(true), true);

        const activeMessages = messages.length;
        hostActive = false;
        runtime.view.nodes.get('primary').dispatch('click');
        assert.equal(runtime.activate('primary'), false);
        assert.equal(messages.length, activeMessages,
            'event-boundary activity checks reject stale DOM input before reconciliation');
        assert.equal(runtime.surface.interactive, false);
        assert.equal(destroyedSurfaces, 0,
            'scope changes do not tear down the visual overlay');

        runtime.destroy();
        assert.equal(destroyedSurfaces, 1);
    } finally {
        globalThis.document = previousDocument;
    }
});
