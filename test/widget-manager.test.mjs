// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';

import { WidgetManager } from '../src/modules/core/ui/WidgetManager.js';

const WIDGET_LAYOUT_KEY = 'widgetLayout:v1';

function clone(value) {
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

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

    add(...names) {
        const tokens = this._tokens();
        names.forEach((name) => tokens.add(name));
        this._write(tokens);
    }

    remove(...names) {
        const tokens = this._tokens();
        names.forEach((name) => tokens.delete(name));
        this._write(tokens);
    }

    contains(name) {
        return this._tokens().has(name);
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

class FakeNode {
    constructor(nodeType) {
        this.nodeType = nodeType;
        this.parentNode = null;
    }

    remove() {
        this.parentNode?.removeChild(this);
    }
}

class FakeTextNode extends FakeNode {
    constructor(text) {
        super(3);
        this.textContent = text;
    }
}

class FakeElement extends FakeNode {
    constructor(tagName) {
        super(1);
        this.tagName = tagName.toUpperCase();
        this.children = [];
        this.style = {};
        this.dataset = {};
        this.attributes = new Map();
        this.className = '';
        this.classList = new FakeClassList(this);
        this.id = '';
        this.hidden = false;
        this.textContent = '';
        this.listeners = new Map();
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
        if (index === -1) throw new Error('Node is not a child');
        this.children.splice(index, 1);
        node.parentNode = null;
        return node;
    }

    replaceChildren(...nodes) {
        for (const child of this.children) child.parentNode = null;
        this.children = [];
        this.append(...nodes);
    }

    contains(node) {
        return this === node || this.children.some((child) => child.contains?.(node));
    }

    setAttribute(name, value) {
        this.attributes.set(name, String(value));
    }

    getAttribute(name) {
        return this.attributes.get(name) ?? null;
    }

    removeAttribute(name) {
        this.attributes.delete(name);
    }

    addEventListener(type, listener) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push(listener);
    }
}

class FakeDocument {
    constructor() {
        this.head = new FakeElement('head');
        this.body = new FakeElement('body');
    }

    createElement(tagName) {
        return new FakeElement(tagName);
    }

    createTextNode(text) {
        return new FakeTextNode(String(text));
    }

    getElementById(id) {
        const find = (node) => {
            if (node.id === id) return node;
            for (const child of node.children || []) {
                const match = find(child);
                if (match) return match;
            }
            return null;
        };
        return find(this.head) || find(this.body);
    }
}

function createHarness(t, initialLayout = {}) {
    const previousDocument = globalThis.document;
    const document = new FakeDocument();
    const managers = [];
    globalThis.document = document;
    t.after(() => {
        for (const manager of managers.reverse()) manager.destroy();
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    });

    const storage = new Map([[WIDGET_LAYOUT_KEY, clone(initialLayout)]]);
    const storageWrites = [];
    const events = [];
    const contextMenus = [];
    const listeners = new Map();
    const storageApi = {
        get(key, fallback) {
            return storage.has(key) ? clone(storage.get(key)) : fallback;
        },
        set(key, value) {
            const saved = clone(value);
            storage.set(key, saved);
            storageWrites.push({ key, value: saved });
        }
    };
    const grid = {
        moduleId: 'core.ui',
        modules: {
            get(id) {
                if (id === 'core.storage') return { api: storageApi };
                if (id === 'core.ui') {
                    return {
                        api: {
                            showContextMenu(x, y, items, context) {
                                contextMenus.push({ x, y, items, context });
                            }
                        }
                    };
                }
                return null;
            },
            on(event, listener) {
                if (!listeners.has(event)) listeners.set(event, new Set());
                listeners.get(event).add(listener);
            },
            emit(event, payload) {
                events.push({ event, payload });
                for (const listener of listeners.get(event) || []) listener(payload);
            }
        }
    };

    const createUIManager = () => {
        const root = document.createElement('div');
        root.id = 'ui-root';
        document.body.appendChild(root);
        return { root };
    };

    return {
        document, grid, storage, storageWrites, events, contextMenus,
        managers, createUIManager
    };
}

function initManager(harness, previousState = null) {
    const manager = new WidgetManager(harness.grid, harness.createUIManager());
    manager.init(previousState);
    harness.managers.push(manager);
    return manager;
}

test('kind ownership rejects collisions and disposers are token-aware', (t) => {
    const harness = createHarness(t);
    const manager = initManager(harness);

    const disposeFirst = manager.registerKind(
        'example:status',
        () => ({ title: 'First' }),
        { owner: 'ext.first' }
    );
    assert.equal(typeof disposeFirst, 'function');

    const originalWarn = console.warn;
    let warning = '';
    console.warn = (message) => { warning = message; };
    t.after(() => { console.warn = originalWarn; });
    const rejected = manager.registerKind(
        'example:status',
        () => ({ title: 'Rejected' }),
        { owner: 'ext.second' }
    );
    assert.equal(rejected, null);
    assert.match(warning, /already registered by 'ext\.first'/);

    const disposeReplacement = manager.registerKind(
        'example:status',
        () => ({ title: 'Replacement', content: 'Current' }),
        { owner: 'ext.second', replace: true }
    );
    const widget = manager.create({ kind: 'example:status' });
    assert.equal(widget.titleEl.textContent, 'Replacement');

    disposeFirst();
    assert.equal(manager.kinds.get('example:status')?.owner, 'ext.second');
    assert.equal(manager.get(widget.id), widget);

    disposeReplacement();
    assert.equal(manager.kinds.has('example:status'), false);
    assert.equal(manager.get(widget.id), null);
});

test('widget handles show, collapse, and move while persisting layout', (t) => {
    const harness = createHarness(t);
    const manager = initManager(harness);

    manager.registerKind(
        'example:controls',
        () => ({ title: 'Controls', content: 'Ready', singleton: true }),
        { owner: 'ext.controls', defaultPlacement: 'top-left' }
    );
    const widget = manager.create({ kind: 'example:controls', id: 'controls' });

    assert.equal(widget.visible, true);
    assert.equal(widget.placement, 'top-left');
    assert.equal(widget.el.parentNode, manager.regions.get('top-left'));

    widget.update({ status: { text: 'Working', tone: 'warning' } });
    assert.equal(widget.subtitleEl.textContent, 'Working');
    assert.equal(widget.subtitleEl.hidden, false);
    assert.doesNotThrow(() => widget.update({ status: null }));
    assert.equal(widget.subtitleEl.textContent, '');
    assert.equal(widget.subtitleEl.hidden, true);

    widget.hide();
    assert.equal(widget.visible, false);
    assert.equal(widget.el.hidden, true);
    assert.equal(widget.el.getAttribute('aria-hidden'), 'true');

    widget.show();
    widget.collapse();
    assert.equal(widget.visible, true);
    assert.equal(widget.collapsed, true);
    assert.equal(widget.body.hidden, true);
    assert.equal(widget.el.classList.contains('grid-widget--collapsed'), true);

    widget.setPlacement('bottom-right', 7);
    assert.equal(widget.placement, 'bottom-right');
    assert.equal(widget.order, 7);
    assert.equal(widget.el.parentNode, manager.regions.get('bottom-right'));
    assert.equal(widget.el.dataset.placement, 'bottom-right');
    assert.equal(widget.el.style.order, '7');

    assert.deepEqual(harness.storage.get(WIDGET_LAYOUT_KEY), {
        controls: {
            visible: true,
            collapsed: true,
            placement: 'bottom-right',
            order: 7
        }
    });
    assert.ok(harness.storageWrites.length >= 4);
});

test('circular controls sit below desktop windows while panel widgets remain above', (t) => {
    const harness = createHarness(t);
    const manager = initManager(harness);
    const styles = harness.document.getElementById('grid-widget-styles').textContent;

    assert.equal(manager.layer.parentNode, harness.document.body);
    assert.equal(manager.circularLayer.parentNode, harness.document.body);
    assert.match(styles, /#grid-circular-widget-layer\s*\{\s*z-index:\s*9000;\s*\}/,
        'circular controls paint below the first desktop window at 9001');
    assert.match(styles, /#grid-widget-layer\s*\{\s*z-index:\s*9999;\s*\}/,
        'panel widgets keep their established above-window stacking context');

    const panel = manager.create({
        id: 'status-panel',
        owner: 'test.ui',
        title: 'Status',
        content: 'Ready',
        placement: 'top-left'
    });
    const circle = manager.create({
        id: 'circle-launcher',
        owner: 'test.ui',
        chrome: 'bare',
        content: 'Open',
        width: 48,
        placement: 'top-left',
        cornerSnapping: true
    });

    assert.equal(panel.el.parentNode, manager.regions.get('top-left'));
    assert.equal(circle.el.parentNode, manager.circularRegions.get('top-left'));
    panel.setPosition(80, 90);
    circle.setPosition(20, 30);
    assert.equal(panel.el.parentNode, manager.layer);
    assert.equal(circle.el.parentNode, manager.circularLayer);
});

test('widgets persist free positions and expose movement locking from right click', (t) => {
    const harness = createHarness(t);
    const manager = initManager(harness);

    manager.registerKind(
        'example:movable',
        () => ({ title: 'Movable', content: 'Drag me' }),
        { owner: 'ext.movable', defaultPlacement: 'top-left' }
    );
    const widget = manager.create({ id: 'movable', kind: 'example:movable' });

    assert.equal(widget.setPosition(80, 95), true);
    assert.equal(widget.x, 80);
    assert.equal(widget.y, 95);
    assert.equal(widget.el.parentNode, manager.layer);
    assert.equal(widget.el.dataset.placement, 'free');
    assert.equal(widget.el.style.left, '80px');
    assert.equal(widget.el.style.top, '95px');

    const onContextMenu = widget.el.listeners.get('contextmenu')[0];
    let prevented = false;
    let stopped = false;
    onContextMenu({
        clientX: 140,
        clientY: 150,
        preventDefault() { prevented = true; },
        stopPropagation() { stopped = true; }
    });

    assert.equal(prevented, true);
    assert.equal(stopped, true);
    assert.equal(harness.contextMenus.length, 1);
    assert.equal(harness.contextMenus[0].items[0].label, 'Lock widget movement');
    harness.contextMenus[0].items[0].action();
    assert.equal(widget.movementLocked, true);
    assert.equal(widget.el.classList.contains('grid-widget--movement-locked'), true);
    assert.equal(widget.el.dataset.movementLocked, 'true');

    assert.deepEqual(harness.storage.get(WIDGET_LAYOUT_KEY), {
        movable: {
            visible: true,
            collapsed: false,
            placement: 'top-left',
            order: 0,
            x: 80,
            y: 95,
            movementLocked: true
        }
    });

    const state = manager.captureState();
    assert.equal(state.widgets[0].x, 80);
    assert.equal(state.widgets[0].y, 95);
    assert.equal(state.widgets[0].movementLocked, true);

    manager.destroy();
    const restored = initManager(harness, state);
    restored.restore();
    const freshWidget = restored.get('movable');
    assert.ok(freshWidget);
    assert.notEqual(freshWidget, widget);
    assert.equal(freshWidget.x, 80);
    assert.equal(freshWidget.y, 95);
    assert.equal(freshWidget.movementLocked, true);
    assert.equal(freshWidget.el.parentNode, restored.layer);

    freshWidget.setPlacement('bottom-right');
    assert.equal(freshWidget.x, null);
    assert.equal(freshWidget.y, null);
    assert.equal(freshWidget.el.parentNode, restored.regions.get('bottom-right'));
    assert.equal(freshWidget.el.dataset.placement, 'bottom-right');
    assert.deepEqual(harness.storage.get(WIDGET_LAYOUT_KEY).movable, {
        visible: true,
        collapsed: false,
        placement: 'bottom-right',
        order: 0,
        movementLocked: true
    });
});

test('dropping one circular widget onto another creates a persistent inward-opening group', (t) => {
    const harness = createHarness(t);
    const manager = initManager(harness);
    manager.layer.getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 600 });

    const buildCircle = (label) => {
        const button = harness.document.createElement('button');
        button.textContent = label;
        return {
            chrome: 'bare',
            content: button,
            width: 48,
            ariaLabel: label,
            cornerSnapping: { size: 48, gap: 10, edge: 20 }
        };
    };
    manager.registerKind('example:circle', ({ label }) => buildCircle(label), {
        owner: 'ext.circles',
        singleton: false
    });

    const lead = manager.create({
        id: 'circle-a',
        kind: 'example:circle',
        params: { label: 'A' }
    });
    const member = manager.create({
        id: 'circle-b',
        kind: 'example:circle',
        params: { label: 'B' }
    });
    lead.setPosition(376, 530);
    member.setPosition(376, 530);

    assert.equal(member.snapToCorner({ grouping: true }), true);
    assert.equal(member.groupLeadId, lead.id);
    assert.equal(lead.el.classList.contains('grid-widget--group-lead'), true);
    assert.equal(member.el.classList.contains('grid-widget--group-member'), true);
    assert.equal(member.el.inert, true, 'closed group members leave the tab order');
    assert.equal(lead.el.dataset.groupDirection, 'up', 'a bottom group opens toward the center');
    assert.equal(lead._groupPreview, undefined, 'the group face has no corner icon mosaic');
    assert.deepEqual(harness.storage.get(WIDGET_LAYOUT_KEY)['circle-b'].groupLeadId, 'circle-a');

    lead.setCornerSlot({ corner: 'bottom-right', axis: 'horizontal', index: 1 });
    assert.equal(lead.el.dataset.groupDirection, 'up', 'a horizontal bottom row opens vertically');
    lead.setCornerSlot({ corner: 'top-left', axis: 'horizontal', index: 1 });
    assert.equal(lead.el.dataset.groupDirection, 'down', 'a horizontal top row opens vertically');
    lead.setCornerSlot({ corner: 'bottom-right', axis: 'vertical', index: 1 });
    assert.equal(lead.el.dataset.groupDirection, 'left',
        'a non-base right-edge vertical stack opens sideways by default');
    lead.setCornerSlot({ corner: 'bottom-right', axis: 'vertical', index: 0 });
    assert.equal(lead.el.dataset.groupDirection, 'up',
        'the true bottom-right corner preserves its inward vertical fan');
    lead.setCornerSlot({ corner: 'bottom-right', axis: 'vertical', index: 1 });

    const blocker = manager.create({
        id: 'circle-c',
        kind: 'example:circle',
        params: { label: 'C' }
    });
    blocker.setPosition(674, 474);
    manager._layoutGroup(lead);
    assert.equal(lead.el.dataset.groupDirection, 'left',
        'an occupied left slot can move aside instead of changing the automatic direction');

    lead.setCornerSlot({ corner: 'top-left', axis: 'vertical', index: 1 });
    blocker.setPosition(78, 78);
    manager._layoutGroup(lead);
    assert.equal(lead.el.dataset.groupDirection, 'right',
        'an occupied right slot can move aside instead of changing the automatic direction');
    blocker.setVisible(false);
    manager._layoutGroup(lead);
    assert.equal(lead.el.dataset.groupDirection, 'right',
        'hidden widgets do not disturb the sideways stack default');

    lead.setPosition(20, 276);
    assert.equal(lead.el.dataset.groupDirection, 'right');
    lead.setPosition(732, 276);
    assert.equal(lead.el.dataset.groupDirection, 'left');
    lead.setPosition(376, 20);
    assert.equal(lead.el.dataset.groupDirection, 'down');
    lead.setPosition(376, 530);
    assert.equal(lead.el.dataset.groupDirection, 'up');

    lead.el.listeners.get('mouseenter')[0]();
    assert.equal(lead.el.getAttribute('aria-expanded'), 'true');
    assert.equal(member.el.inert, false, 'opening the group restores member focusability');
    assert.equal(member.el.classList.contains('grid-widget--group-open'), true);
    assert.equal(member.el.style['--widget-group-x'], '0px');
    assert.equal(lead.body.style['--widget-group-y'], '0px', 'the desktop lead stays at its anchor');
    assert.equal(member.el.style['--widget-group-y'], '-58px');
    manager._closeGroup(lead);
    assert.equal(member.el.classList.contains('grid-widget--group-open'), false);
    assert.equal(member.el.inert, true);

    member.el.listeners.get('contextmenu')[0]({
        clientX: 10, clientY: 20,
        preventDefault() {},
        stopPropagation() {}
    });
    assert.equal(harness.contextMenus.at(-1).items[0].label, 'Remove from widget group');
    assert.equal(harness.contextMenus.at(-1).items[1].label, 'Preferred pop-out');
    lead.el.listeners.get('contextmenu')[0]({
        clientX: 10, clientY: 20,
        preventDefault() {},
        stopPropagation() {}
    });
    assert.equal(harness.contextMenus.at(-1).items[0].label, 'Ungroup widgets');
    const popoutMenu = harness.contextMenus.at(-1).items[1];
    assert.deepEqual(popoutMenu.submenu.map(({ label }) => label),
        ['Auto', 'Left', 'Right', 'Up', 'Down']);
    assert.equal(popoutMenu.submenu[0].checked, true);
    popoutMenu.submenu.find(({ label }) => label === 'Right').action();
    assert.equal(lead.groupPopoutDirection, 'right');
    assert.equal(lead.el.dataset.groupDirection, 'right');
    assert.equal(harness.storage.get(WIDGET_LAYOUT_KEY)[lead.id].groupPopoutDirection, 'right');

    const state = manager.captureState();
    const memberState = state.widgets.find(({ id }) => id === member.id);
    assert.equal(memberState.groupLeadId, lead.id);
    assert.equal(memberState.groupPopoutDirection, undefined,
        'captured members do not duplicate their group root preference');
    manager.destroy();
    const restored = initManager(harness, state);
    restored.layer.getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 600 });
    restored.restore();
    const freshLead = restored.get(lead.id);
    const freshMember = restored.get(member.id);
    assert.equal(freshMember.groupLeadId, freshLead.id);
    assert.equal(freshLead.groupPopoutDirection, 'right');
    assert.equal(harness.storage.get(WIDGET_LAYOUT_KEY)[freshLead.id].groupPopoutDirection, 'right',
        'restoring the member re-persists the live group root preference');
    assert.equal(freshLead.el.classList.contains('grid-widget--group-lead'), true);
    assert.equal(freshLead.setGroupPopoutDirection('auto'), true);
    assert.equal(harness.storage.get(WIDGET_LAYOUT_KEY)[freshLead.id].groupPopoutDirection, undefined,
        'choosing Auto clears the explicit preference from persisted layout');
    assert.equal(freshLead.setGroupPopoutDirection('right'), true);

    assert.equal(restored.ungroupWidget(freshMember.id, { arrange: false }), true);
    assert.equal(freshMember.groupLeadId, null);
    assert.equal(freshMember.el.inert, false, 'ungrouped widgets return to the tab order');
    assert.equal(freshLead.el.classList.contains('grid-widget--group-lead'), false);
    assert.equal(freshLead.groupPopoutDirection, 'auto',
        'dissolving the group clears its obsolete root preference');
    assert.equal(harness.storage.get(WIDGET_LAYOUT_KEY)[freshLead.id].groupPopoutDirection, undefined);
    assert.equal(harness.storage.get(WIDGET_LAYOUT_KEY)['circle-b'].groupLeadId, undefined);
});

test('a group toggle previews the first action and reveals that original action beside its folder', (t) => {
    const harness = createHarness(t);
    const manager = initManager(harness);
    harness.grid.modules.emit('settings:changed', { key: 'desktopFolderButtonGroups', value: true });
    manager.layer.getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 600 });
    let actions = 0;
    const action = harness.document.createElement('button');
    action.addEventListener('click', () => { actions++; });
    const options = { owner: 'ext.actions', chrome: 'bare', width: 48, cornerSnapping: true };
    const lead = manager.create({ ...options, id: 'folder-lead', title: 'Avatar', content: action });
    const member = manager.create({ ...options, id: 'folder-member', content: 'Other action' });
    lead.setPosition(376, 530);
    manager.groupWidgets(member.id, lead.id);
    const saved = clone(harness.storage.get(WIDGET_LAYOUT_KEY));
    const toggle = lead._groupToggle;
    assert.equal(toggle.children[0].getAttribute('data-icon'), 'folder');
    assert.equal(toggle.getAttribute('aria-label'), 'Expand Avatar group');
    assert.equal(toggle.getAttribute('aria-expanded'), 'false');
    assert.equal(lead.body.inert, true, 'the collapsed preview cannot activate or take focus');
    assert.equal(lead.body.children[0], action, 'the preview is the live action, without a duplicate');
    assert.ok(lead.el.children.indexOf(toggle) < lead.el.children.indexOf(lead.body),
        'the first action follows the folder in keyboard navigation');

    const compatibilityHover = { sourceCapabilities: { firesTouchEvents: true } };
    lead.el.listeners.get('mouseenter')[0](compatibilityHover);
    manager._revealCircleAtPointer(compatibilityHover);
    assert.equal(toggle.getAttribute('aria-expanded'), 'false',
        'touch compatibility hover cannot open the group before its tap toggles it');

    lead.el.listeners.get('focusin')[0]({ target: toggle });
    assert.equal(toggle.getAttribute('aria-expanded'), 'false', 'focusing the toggle does not preempt its tap');
    toggle.listeners.get('click')[0]();
    assert.equal(actions, 0, 'opening the group does not run its first action');
    assert.equal(toggle.getAttribute('aria-expanded'), 'true');
    assert.equal(lead.body.inert, false);
    assert.equal(lead.body.style['--widget-group-y'], '-58px');
    assert.equal(member.el.style['--widget-group-y'], '-116px');
    const anchorBounds = { left: 376, top: 530, width: 48, height: 48 };
    lead.el.getBoundingClientRect = () => anchorBounds;
    member.el.getBoundingClientRect = () => anchorBounds;
    manager._revealCircleAtPointer({ target: toggle, clientX: 400, clientY: 554 });
    assert.equal(manager._groupCloseTimer, null,
        'a member animating through the anchor cannot close the hovered folder');
    action.listeners.get('click')[0]();
    assert.equal(actions, 1, 'the first action keeps its handler in the expanded list');

    toggle.listeners.get('click')[0]();
    assert.equal(toggle.getAttribute('aria-expanded'), 'false');
    assert.equal(lead.body.inert, true);
    assert.equal(member.el.inert, true);
    assert.equal(actions, 1, 'closing the folder does not run the action');
    toggle.listeners.get('click')[0]();
    manager._onGroupPointerDown({ target: action });
    assert.equal(toggle.getAttribute('aria-expanded'), 'true', 'an action press keeps the group open');
    manager._onGroupPointerDown({ target: harness.document.body });
    assert.equal(toggle.getAttribute('aria-expanded'), 'false', 'a tap outside dismisses the group');
    assert.deepEqual(harness.storage.get(WIDGET_LAYOUT_KEY), saved, 'expansion never rewrites layout');

    manager.ungroupWidget(member.id, { arrange: false });
    assert.equal(lead._groupToggle, null);
    assert.equal(lead.body.inert, false, 'ungrouping restores the standalone action');
    assert.equal(lead.body.getAttribute('aria-hidden'), null);
    assert.equal(lead.body.children[0], action);
    assert.equal(toggle.parentNode, null, 'ungrouping removes the transient folder control');
});

test('folder groups default off on desktop, stay on for mobile, and switch without changing layout', (t) => {
    const previousWindow = globalThis.window;
    const listeners = new Set();
    const pointer = {
        matches: false,
        addEventListener(type, listener) { listeners.add(listener); },
        removeEventListener(type, listener) { listeners.delete(listener); }
    };
    globalThis.window = { matchMedia: () => pointer };
    t.after(() => { globalThis.window = previousWindow; });
    const harness = createHarness(t);
    const manager = initManager(harness);
    manager.layer.getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 600 });
    const action = harness.document.createElement('button');
    const options = { owner: 'ext.groups', chrome: 'bare', width: 48, cornerSnapping: true };
    const lead = manager.create({ ...options, id: 'mode-lead', content: action });
    const member = manager.create({ ...options, id: 'mode-member', content: 'Member' });
    lead.setPosition(376, 530);
    manager.groupWidgets(member.id, lead.id);
    const saved = clone(harness.storage.get(WIDGET_LAYOUT_KEY));
    const setDesktop = (value) => harness.grid.modules.emit('settings:changed', {
        key: 'desktopFolderButtonGroups', value
    });
    assert.equal(lead._groupToggle, null, 'desktop preserves its original actionable lead by default');
    assert.equal(lead.body.inert, false);
    assert.equal(member.el.style['--widget-group-y'], '-58px');
    manager._openGroupFor(lead);
    setDesktop(true);
    assert.equal(manager._openGroupLead, null, 'switching style closes the old expansion');
    assert.ok(lead._groupToggle, 'desktop can opt into the folder layout');
    assert.equal(lead.body.inert, true);
    assert.equal(member.el.style['--widget-group-y'], '-116px');
    assert.ok(manager._groupExpansionPlan(lead, 'up').fits);

    pointer.matches = true;
    for (const listener of listeners) listener();
    setDesktop(false);
    assert.ok(lead._groupToggle, 'turning the desktop preference off does not disable mobile folders');
    assert.equal(lead.body.inert, true);
    pointer.matches = false;
    for (const listener of listeners) listener();
    assert.equal(lead._groupToggle, null, 'returning to a desktop pointer restores the saved desktop preference');
    assert.equal(lead.body.inert, false);
    assert.equal(member.el.style['--widget-group-y'], '-58px');
    assert.equal(lead.body.children[0], action, 'switching modes retains the original action');
    assert.deepEqual(harness.storage.get(WIDGET_LAYOUT_KEY), saved);
    manager.destroy();
    assert.equal(listeners.size, 0, 'pointer listeners are removed on unload');
});

test('folder dragging ignores movement and release from every other pointer', (t) => {
    const previousWindow = globalThis.window;
    const listeners = new Map();
    globalThis.window = {
        addEventListener(type, listener) { listeners.set(type, listener); },
        removeEventListener(type, listener) { if (listeners.get(type) === listener) listeners.delete(type); }
    };
    t.after(() => { globalThis.window = previousWindow; });
    const harness = createHarness(t);
    const manager = initManager(harness);
    harness.grid.modules.emit('settings:changed', { key: 'desktopFolderButtonGroups', value: true });
    manager.layer.getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 600 });
    const options = { owner: 'ext.groups', chrome: 'bare', width: 48, cornerSnapping: true };
    const lead = manager.create({ ...options, id: 'pointer-lead', content: 'Action' });
    const member = manager.create({ ...options, id: 'pointer-member', content: 'Member' });
    lead.setPosition(300, 300);
    manager.groupWidgets(member.id, lead.id);
    lead.el.getBoundingClientRect = () => ({ left: lead.x, top: lead.y, width: 48, height: 48 });
    const writes = harness.storageWrites.length;
    lead._groupToggle.listeners.get('pointerdown')[0]({ type: 'pointerdown', button: 0, pointerId: 2, clientX: 324, clientY: 324 });
    listeners.get('pointermove')({ type: 'pointermove', pointerId: 1, clientX: 500, clientY: 500 });
    assert.deepEqual([lead.x, lead.y], [300, 300], 'the joystick finger cannot drag the folder');
    listeners.get('pointerup')({ type: 'pointerup', pointerId: 1 });
    assert.ok(manager._dragState, 'an unrelated release does not end the folder gesture');
    listeners.get('pointercancel')({ type: 'pointercancel', pointerId: 1 });
    assert.ok(manager._dragState, 'an unrelated cancellation does not end the folder gesture');
    assert.equal(harness.storageWrites.length, writes);
    listeners.get('pointerup')({ type: 'pointerup', pointerId: 2 });
    assert.equal(manager._dragState, null);
    lead._groupToggle.listeners.get('click')[0]();
    assert.equal(lead._groupToggle.getAttribute('aria-expanded'), 'true', 'the folder tap still opens the group');

    lead._groupToggle.listeners.get('pointerdown')[0]({ type: 'pointerdown', button: 0, pointerId: 3, clientX: 324, clientY: 324 });
    listeners.get('pointermove')({ type: 'pointermove', pointerId: 3, clientX: 344, clientY: 334 });
    assert.deepEqual([lead.x, lead.y], [320, 310], 'the owning pointer can move the group');
    listeners.get('blur')({ type: 'blur' });
    assert.equal(manager._dragState, null, 'window blur releases the owning drag');
});

test('a secondary touch opens the folder once during navigation and respects drag, cancel and movement lock', (t) => {
    const previousWindow = globalThis.window;
    globalThis.window = { addEventListener() {}, removeEventListener() {} };
    t.after(() => { globalThis.window = previousWindow; });
    const harness = createHarness(t);
    const manager = initManager(harness);
    harness.grid.modules.emit('settings:changed', { key: 'desktopFolderButtonGroups', value: true });
    manager.layer.getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 600 });
    const options = { owner: 'ext.groups', chrome: 'bare', width: 48, cornerSnapping: true };
    const lead = manager.create({ ...options, id: 'secondary-lead', content: 'Action' });
    const member = manager.create({ ...options, id: 'secondary-member', content: 'Member' });
    lead.setPosition(300, 300);
    manager.groupWidgets(member.id, lead.id);
    lead.el.getBoundingClientRect = () => ({ left: lead.x, top: lead.y, width: 48, height: 48 });
    const toggle = lead._groupToggle;
    const event = { type: 'pointerdown', button: 0, pointerType: 'touch', isPrimary: false, pointerId: 2, clientX: 324, clientY: 324 };
    const dispatch = (type, patch = {}) => {
        for (const listener of toggle.listeners.get(type) || []) listener({ ...event, type, ...patch });
    };
    for (const locked of [false, true]) {
        lead.setMovementLocked(locked);
        dispatch('pointerdown');
        dispatch('pointerup', { pointerId: 1 });
        assert.equal(toggle.getAttribute('aria-expanded'), 'false', 'another pointer cannot activate the folder');
        dispatch('pointerup');
        manager._dragState?.up({ ...event, type: 'pointerup' });
        assert.equal(toggle.getAttribute('aria-expanded'), 'true', `secondary tap works with movementLocked=${locked}`);
        dispatch('click', { detail: 1 });
        assert.equal(toggle.getAttribute('aria-expanded'), 'true', 'a browser follow-up click cannot toggle twice');
        dispatch('click', { detail: 0 });
        assert.equal(toggle.getAttribute('aria-expanded'), 'false', 'keyboard activation stays available');

        dispatch('pointerdown');
        dispatch('pointermove', { clientX: 350 });
        dispatch('pointerup');
        manager._dragState?.up({ ...event, type: 'pointerup' });
        assert.equal(toggle.getAttribute('aria-expanded'), 'false', 'a secondary drag is not a tap');
        dispatch('pointerdown');
        dispatch('pointercancel');
        dispatch('pointerup');
        manager._dragState?.up({ ...event, type: 'pointerup' });
        assert.equal(toggle.getAttribute('aria-expanded'), 'false', 'cancellation does not open the group');
        dispatch('pointerdown');
        dispatch('contextmenu');
        dispatch('pointerup');
        manager._dragState?.up({ ...event, type: 'pointerup' });
        assert.equal(toggle.getAttribute('aria-expanded'), 'false', 'a long-press menu does not open the group');
    }
});

test('desktop folder preference loads on reload and a newer toggle wins over pending settings', async (t) => {
    const harness = createHarness(t);
    let resolveSettings;
    const pending = new Promise((resolve) => { resolveSettings = resolve; });
    const get = harness.grid.modules.get;
    harness.grid.modules.get = (id) => id === 'core.storage'
        ? { api: { ...get(id).api, getUserSettings: () => pending } } : get(id);
    const manager = initManager(harness);
    harness.grid.modules.emit('settings:changed', { key: 'desktopFolderButtonGroups', value: false });
    resolveSettings({ desktopFolderButtonGroups: true });
    await Promise.resolve();
    assert.equal(manager._folderButtonGroups, false, 'a pending read cannot undo a more recent toggle');
    manager.destroy();
    const restored = initManager(harness);
    await Promise.resolve();
    assert.equal(restored._folderButtonGroups, true, 'a fresh manager restores the saved desktop setting');
});

test('opening a group fully shifts blockers and displaced hover still closes the fan', async (t) => {
    const harness = createHarness(t);
    const manager = initManager(harness);
    manager.layer.getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 600 });
    manager.registerKind('example:shifting-circle', ({ label }) => ({
        chrome: 'bare', content: label, width: 48, ariaLabel: label,
        cornerSnapping: { size: 48, gap: 10, edge: 20 }
    }), { owner: 'ext.shifting-circles', singleton: false });

    const make = (id) => manager.create({
        id,
        kind: 'example:shifting-circle',
        params: { label: id }
    });
    const lead = make('shift-lead');
    const firstMember = make('shift-member-1');
    const secondMember = make('shift-member-2');
    const nearBlocker = make('shift-blocker-near');
    const farBlocker = make('shift-blocker-far');
    const opposite = make('shift-opposite');
    lead.setPosition(376, 276);
    nearBlocker.setPosition(330, 276);
    farBlocker.setPosition(260, 276);
    opposite.setPosition(434, 276);
    manager.groupWidgets(firstMember.id, lead.id);
    manager.groupWidgets(secondMember.id, lead.id);
    lead.setGroupPopoutDirection('left');

    lead.el.listeners.get('mouseenter')[0]();

    assert.equal(lead.el.dataset.groupDirection, 'left');
    assert.equal(nearBlocker.el.classList.contains('grid-widget--group-displaced'), true);
    assert.equal(farBlocker.el.classList.contains('grid-widget--group-displaced'), true,
        'the rest of the occupied lane shifts with its first blocker');
    assert.equal(nearBlocker.el.style['--widget-group-shift-x'], '-128px',
        'a partial overlap clears the farthest member plus the configured gap');
    assert.equal(farBlocker.el.style['--widget-group-shift-x'], '-128px');
    assert.equal(opposite.el.classList.contains('grid-widget--group-displaced'), false,
        'an icon on the other side remains in place');
    assert.deepEqual([nearBlocker.x, farBlocker.x], [330, 260],
        'temporary collision relief does not rewrite saved widget positions');

    lead.el.listeners.get('mouseleave')[0]();
    const leadCloseTimer = manager._groupCloseTimer;
    nearBlocker.el.listeners.get('mouseenter')[0]();
    assert.equal(manager._groupCloseTimer, leadCloseTimer,
        'entering a displaced standalone launcher does not cancel the group close');
    nearBlocker.el.listeners.get('mouseleave')[0]();
    await new Promise((resolve) => setTimeout(resolve, 180));

    assert.equal(firstMember.el.classList.contains('grid-widget--group-open'), false);
    assert.equal(nearBlocker.el.classList.contains('grid-widget--group-displaced'), false);
    assert.equal(farBlocker.el.classList.contains('grid-widget--group-displaced'), false);
    assert.equal(nearBlocker.el.style['--widget-group-shift-x'], '');
});

test('dragging expanded circle members reorders the group and persists the sequence', (t) => {
    const harness = createHarness(t);
    const manager = initManager(harness);
    const previousWindow = globalThis.window;
    const windowListeners = new Map();
    globalThis.window = {
        addEventListener(type, listener) {
            if (!windowListeners.has(type)) windowListeners.set(type, new Set());
            windowListeners.get(type).add(listener);
        },
        removeEventListener(type, listener) {
            windowListeners.get(type)?.delete(listener);
        }
    };
    t.after(() => {
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
    });
    manager.layer.getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 600 });
    manager.registerKind('example:ordered-circle', ({ label }) => ({
        chrome: 'bare', content: label, width: 48, ariaLabel: label,
        cornerSnapping: { size: 48, gap: 10, edge: 20 }
    }), { owner: 'ext.ordered-circles', singleton: false });

    const make = (id) => manager.create({
        id,
        kind: 'example:ordered-circle',
        params: { label: id }
    });
    const lead = make('order-lead');
    const first = make('order-first');
    const second = make('order-second');
    const third = make('order-third');
    lead.setPosition(300, 300);
    manager.groupWidgets(first.id, lead.id);
    manager.groupWidgets(second.id, lead.id);
    manager.groupWidgets(third.id, lead.id);
    lead.setGroupPopoutDirection('left');
    lead.el.listeners.get('mouseenter')[0]();

    assert.deepEqual(manager._groupMembers(lead).map(({ id }) => id),
        [first.id, second.id, third.id]);

    third.el.getBoundingClientRect = () => ({ left: 126, top: 300, width: 48, height: 48 });
    manager._startDrag(third, { clientX: 126, clientY: 300 });
    assert.equal(third.groupLeadId, lead.id,
        'the drag start positions an expanded member without ungrouping it');
    manager._dragState.move({ clientX: 242, clientY: 300 });
    assert.equal(third.groupLeadId, lead.id, 'dragging along the fan keeps membership');
    assert.deepEqual(manager._groupMembers(lead).map(({ id }) => id),
        [third.id, first.id, second.id]);
    assert.equal(third.el.classList.contains('grid-widget--group-reordering'), true);
    assert.equal(third.el.style['--widget-group-reorder-x'], '-58px');

    manager._dragState.up();
    assert.equal(third.el.classList.contains('grid-widget--group-reordering'), false);
    assert.deepEqual(
        manager._groupMembers(lead).map(({ id, order }) => [id, order]),
        [[third.id, 0], [first.id, 1], [second.id, 2]]
    );
    assert.deepEqual(
        [third, first, second].map((widget) =>
            harness.storage.get(WIDGET_LAYOUT_KEY)[widget.id].order),
        [0, 1, 2]
    );
    assert.ok(harness.events.some(({ event, payload }) =>
        event === 'widget:group-order-changed'
        && payload.groupLeadId === lead.id
        && payload.members.join(',') === [third.id, first.id, second.id].join(',')
    ));

    const state = manager.captureState();
    manager.destroy();
    const restored = initManager(harness, state);
    restored.layer.getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 600 });
    restored.restore();
    assert.deepEqual(restored._groupMembers(restored.get(lead.id)).map(({ id }) => id),
        [third.id, first.id, second.id]);
});

test('regrouping a dragged lead persists every member under the new lead', (t) => {
    const harness = createHarness(t);
    const manager = initManager(harness);
    manager.layer.getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 600 });
    manager.registerKind('example:regroup', ({ label }) => ({
        chrome: 'bare',
        content: label,
        width: 48,
        ariaLabel: label,
        cornerSnapping: { size: 48, gap: 10, edge: 20 }
    }), { owner: 'ext.regroup', singleton: false });

    const firstLead = manager.create({ id: 'regroup-a', kind: 'example:regroup', params: { label: 'A' } });
    const member = manager.create({ id: 'regroup-b', kind: 'example:regroup', params: { label: 'B' } });
    const nextLead = manager.create({ id: 'regroup-c', kind: 'example:regroup', params: { label: 'C' } });
    firstLead.setPosition(300, 300);
    member.setPosition(300, 300);
    assert.equal(manager.groupWidgets(member.id, firstLead.id), true);
    assert.equal(firstLead.setGroupPopoutDirection('left'), true);
    nextLead.setPosition(300, 300);

    manager._dragState = { widget: firstLead, move() {}, up() {} };
    manager._stopDrag();

    assert.equal(firstLead.groupLeadId, nextLead.id);
    assert.equal(firstLead.groupPopoutDirection, 'auto',
        'a former group root drops its preference when it becomes a member');
    assert.equal(member.groupLeadId, nextLead.id);
    assert.equal(harness.storage.get(WIDGET_LAYOUT_KEY)[firstLead.id].groupPopoutDirection, undefined);
    assert.equal(harness.storage.get(WIDGET_LAYOUT_KEY)[member.id].groupLeadId, nextLead.id);
});

test('a temporarily hidden group lead promotes the next available member without rewriting the group', (t) => {
    const harness = createHarness(t);
    const manager = initManager(harness);
    manager.layer.getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 600 });
    manager.registerKind('example:temporary-group', ({ label }) => {
        const button = harness.document.createElement('button');
        button.textContent = label;
        return {
            chrome: 'bare',
            content: button,
            width: 48,
            ariaLabel: label,
            cornerSnapping: { size: 48, gap: 10, edge: 20 }
        };
    }, {
        owner: 'ext.temporary-group',
        singleton: false
    });

    const lead = manager.create({
        id: 'temporary-lead',
        kind: 'example:temporary-group',
        params: { label: 'Lead' }
    });
    const first = manager.create({
        id: 'temporary-first',
        kind: 'example:temporary-group',
        params: { label: 'First' }
    });
    const second = manager.create({
        id: 'temporary-second',
        kind: 'example:temporary-group',
        params: { label: 'Second' }
    });
    lead.setPosition(376, 530);
    first.setPosition(376, 530);
    second.setPosition(376, 530);
    assert.equal(manager.groupWidgets(first.id, lead.id), true);
    assert.equal(manager.groupWidgets(second.id, lead.id), true);

    lead.setTemporarilyVisible(false);
    assert.equal(lead.visible, true, 'temporary absence does not change saved visibility');
    assert.equal(lead.temporarilyHidden, true);
    assert.equal(lead.el.hidden, true);
    assert.equal(first.el.hidden, false);
    assert.equal(first.el.classList.contains('grid-widget--group-lead'), true);
    assert.equal(first.el.classList.contains('grid-widget--group-member'), false);
    assert.equal(second.el.classList.contains('grid-widget--group-member'), true);
    assert.equal(first.groupLeadId, lead.id);
    assert.equal(second.groupLeadId, lead.id);
    assert.equal(harness.storage.get(WIDGET_LAYOUT_KEY)[lead.id].visible, true);
    assert.equal(harness.storage.get(WIDGET_LAYOUT_KEY)[first.id].groupLeadId, lead.id);
    assert.equal(harness.storage.get(WIDGET_LAYOUT_KEY)[second.id].groupLeadId, lead.id);

    first.el.listeners.get('mouseenter')[0]();
    assert.equal(first.el.classList.contains('grid-widget--group-open'), true);
    assert.equal(second.el.classList.contains('grid-widget--group-open'), true,
        'remaining members still expand from the promoted face');
    manager._closeGroup(lead);

    second.setTemporarilyVisible(false);
    assert.equal(first.el.classList.contains('grid-widget--group-lead'), false);
    assert.equal(first.el.classList.contains('grid-widget--group-member'), false);
    assert.equal(first.el.inert, false, 'the sole available member behaves as a standalone widget');

    first.setPosition(220, 240);
    assert.equal(lead.x, 220, 'dragging the promoted face moves the logical group lead');
    assert.equal(first.x, 220);
    assert.equal(second.x, 220);
    assert.equal(first.groupLeadId, lead.id, 'moving the promoted face preserves membership');

    second.setTemporarilyVisible(true);
    lead.setTemporarilyVisible(true);
    assert.equal(lead.el.hidden, false);
    assert.equal(lead.el.classList.contains('grid-widget--group-lead'), true);
    assert.equal(first.el.classList.contains('grid-widget--group-member'), true);
    assert.equal(second.el.classList.contains('grid-widget--group-member'), true);
});

test('ungrouping a free group near the right edge spaces members inward', (t) => {
    const harness = createHarness(t);
    const manager = initManager(harness);
    manager.layer.getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 600 });
    manager.registerKind('example:right-edge', ({ label }) => ({
        chrome: 'bare', content: label, width: 48, ariaLabel: label,
        cornerSnapping: { size: 48, gap: 10, edge: 20 }
    }), { owner: 'ext.right-edge', singleton: false });

    const lead = manager.create({ id: 'right-lead', kind: 'example:right-edge', params: { label: 'L' } });
    const first = manager.create({ id: 'right-first', kind: 'example:right-edge', params: { label: '1' } });
    const second = manager.create({ id: 'right-second', kind: 'example:right-edge', params: { label: '2' } });
    lead.setPosition(732, 276);
    manager.groupWidgets(first.id, lead.id);
    manager.groupWidgets(second.id, lead.id);

    assert.equal(manager.ungroupWidget(lead.id), true);
    assert.deepEqual([first.x, second.x], [674, 616]);
    assert.ok(first.x < lead.x && second.x < first.x);
});

test('rotation follows settled layer geometry, late safe-area changes and cleans up on reload', (t) => {
    const previousWindow = globalThis.window;
    const frames = new Map();
    let nextFrame = 0;
    const observers = [];
    const view = new EventTarget();
    view.visualViewport = new EventTarget();
    view.screen = { orientation: new EventTarget() };
    view.requestAnimationFrame = callback => { frames.set(++nextFrame, callback); return nextFrame; };
    view.cancelAnimationFrame = id => frames.delete(id);
    view.ResizeObserver = class {
        constructor(callback) { this.callback = callback; this.targets = []; observers.push(this); }
        observe(target) { this.targets.push(target); }
        disconnect() { this.disconnected = true; }
    };
    globalThis.window = view;
    t.after(() => {
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
    });
    const h = createHarness(t);
    const manager = initManager(h);
    let bounds = { left: 0, top: 0, width: 800, height: 320 };
    manager.layer.getBoundingClientRect = () => bounds;
    manager.registerKind('example:rotation', () => ({
        chrome: 'bare', content: 'R', width: 48, ariaLabel: 'Rotation',
        cornerSnapping: { size: 48, gap: 10, edge: 20 }
    }), { owner: 'ext.rotation', singleton: false });
    const circle = manager.create({ id: 'rotation-circle', kind: 'example:rotation' });
    circle.el.getBoundingClientRect = () => ({ width: 48, height: 48 });
    circle.setCornerSlot({ corner: 'bottom-right', axis: 'horizontal', index: 1 });
    const logicalSlot = { ...circle.cornerSlot };
    const initialWrites = h.storageWrites.length;
    const tick = () => {
        const callbacks = [...frames.values()]; frames.clear();
        for (const callback of callbacks) callback();
    };

    view.dispatchEvent(new Event('resize'));
    view.screen.orientation.dispatchEvent(new Event('change'));
    assert.equal(frames.size, 1, 'orientation and resize coalesce');
    tick();
    assert.equal(circle.x, 674, 'first frame still has landscape geometry');
    bounds = { ...bounds, width: 390, height: 760 };
    tick();
    assert.deepEqual([circle.x, circle.y], [264, 692]);
    assert.deepEqual(circle.cornerSlot, logicalSlot);
    assert.equal(h.storageWrites.length, initialWrites, 'corner reflow does not rewrite saved layout');
    assert.deepEqual(observers[0].targets, [manager.layer, manager.circularLayer]);

    // Safe-area changes can arrive after the window event has already settled.
    bounds = { ...bounds, width: 370, height: 730 };
    observers[0].callback(); tick(); tick();
    assert.deepEqual([circle.x, circle.y], [244, 662]);
    bounds = { ...bounds, width: 0, height: 0 };
    observers[0].callback(); tick(); tick();
    assert.deepEqual([circle.x, circle.y], [244, 662], 'hidden layers must not overwrite positions with zero bounds');
    view.visualViewport.dispatchEvent(new Event('resize'));
    tick(); // teardown between the first and second browser frame
    manager.destroy();
    assert.equal(frames.size, 0);
    assert.equal(observers[0].disconnected, true);
    view.dispatchEvent(new Event('resize'));
    view.visualViewport.dispatchEvent(new Event('resize'));
    view.screen.orientation.dispatchEvent(new Event('change'));
    observers[0].callback();
    assert.equal(frames.size, 0, 'late callbacks cannot revive a destroyed manager');

    const replacement = initManager(h);
    assert.equal(observers.length, 2);
    view.dispatchEvent(new Event('resize'));
    assert.equal(frames.size, 1, 'only replacement schedules layout');
    replacement.destroy();
    assert.equal(frames.size, 0);
});

test('a temporarily missing group lead does not prevent resize clamping', (t) => {
    const harness = createHarness(t, {
        orphan: {
            visible: true, collapsed: false, placement: 'top-right', order: 0,
            x: 900, y: 700, groupLeadId: 'reloading-lead'
        }
    });
    const manager = initManager(harness);
    manager.layer.getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 600 });
    manager.registerKind('example:orphan', () => ({
        chrome: 'bare', content: 'O', width: 48, ariaLabel: 'Orphan',
        cornerSnapping: { size: 48, gap: 10, edge: 20 }
    }), { owner: 'ext.orphan' });
    const orphan = manager.create({ id: 'orphan', kind: 'example:orphan' });
    orphan.el.getBoundingClientRect = () => ({ width: 48, height: 48 });

    manager._onWindowResize();

    assert.deepEqual([orphan.x, orphan.y], [752, 552]);
    assert.equal(orphan.groupLeadId, 'reloading-lead');
});

test('a lead module reload preserves and restores cross-owner group membership', (t) => {
    const harness = createHarness(t);
    const manager = initManager(harness);
    manager.layer.getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 600 });
    const build = ({ label }) => ({
        chrome: 'bare', content: label, width: 48, ariaLabel: label,
        cornerSnapping: { size: 48, gap: 10, edge: 20 }
    });
    manager.registerKind('example:reload-lead', build, { owner: 'ext.lead' });
    manager.registerKind('example:reload-member', build, { owner: 'ext.member' });
    const lead = manager.create({ id: 'reload-lead', kind: 'example:reload-lead', params: { label: 'L' } });
    const member = manager.create({ id: 'reload-member', kind: 'example:reload-member', params: { label: 'M' } });
    lead.setPosition(300, 300);
    member.setPosition(300, 300);
    manager.groupWidgets(member.id, lead.id);

    harness.grid.modules.emit('module:before-unload', { id: 'ext.lead', reloading: true });
    manager.unregisterKind('example:reload-lead');
    harness.grid.modules.emit('module:unloaded', { id: 'ext.lead', reloading: true });

    assert.equal(member.groupLeadId, lead.id);
    assert.equal(member.el.inert, false, 'the member is usable while its lead is absent');
    assert.equal(harness.storage.get(WIDGET_LAYOUT_KEY)[member.id].groupLeadId, lead.id);

    manager.registerKind('example:reload-lead', build, { owner: 'ext.lead' });
    const restoredLead = manager.create({
        id: 'reload-lead', kind: 'example:reload-lead', params: { label: 'L' }
    });
    assert.equal(member.groupLeadId, restoredLead.id);
    assert.equal(restoredLead.el.classList.contains('grid-widget--group-lead'), true);
    assert.equal(member.el.inert, true);
});

test('hot-reload capture and restore rebuilds one fresh foreign widget', (t) => {
    const harness = createHarness(t);
    let buildCount = 0;
    const builtContent = [];
    const builder = (params) => {
        buildCount += 1;
        const content = harness.document.createElement('div');
        content.textContent = `${params.label}:${buildCount}`;
        builtContent.push(content);
        return { title: 'Network', content, singleton: true };
    };

    const first = initManager(harness);
    first.registerKind('ext:network', builder, {
        owner: 'core.network',
        defaultPlacement: 'top-center'
    });
    const oldWidget = first.create({
        id: 'network-status',
        kind: 'ext:network',
        params: { label: 'Connected' }
    });
    oldWidget.hide();
    oldWidget.collapse();
    oldWidget.setPlacement('bottom-center', 4);

    const state = first.captureState();
    assert.equal(state.kinds.get('ext:network')?.owner, 'core.network');
    assert.deepEqual(state.widgets, [{
        id: 'network-status',
        kind: 'ext:network',
        params: { label: 'Connected' },
        owner: 'core.network',
        placement: 'bottom-center',
        order: 4,
        visible: false,
        collapsed: true
    }]);

    first.destroy();
    assert.equal(oldWidget.el.parentNode, null);

    const restored = initManager(harness, state);
    assert.equal(restored.widgets.size, 0);
    assert.equal(restored.pendingWidgets.length, 1);

    restored.restore();
    restored.restore();

    const freshWidget = restored.get('network-status');
    assert.ok(freshWidget);
    assert.equal(buildCount, 2);
    assert.equal(restored.widgets.size, 1);
    assert.equal(restored.pendingWidgets.length, 0);
    assert.notEqual(freshWidget.el, oldWidget.el);
    assert.notEqual(builtContent[1], builtContent[0]);
    assert.equal(freshWidget.body.children[0], builtContent[1]);
    assert.equal(freshWidget.visible, false);
    assert.equal(freshWidget.collapsed, true);
    assert.equal(freshWidget.placement, 'bottom-center');
    assert.equal(freshWidget.order, 4);
    assert.deepEqual(restored.regions.get('bottom-center').children, [freshWidget.el]);
});

test('instance ids reject cross-kind reuse and explicit owner takeover replaces the live widget', (t) => {
    const harness = createHarness(t);
    const manager = initManager(harness);

    manager.registerKind('example:alpha', () => ({ title: 'Alpha' }), { owner: 'ext.first' });
    manager.registerKind('example:beta', () => ({ title: 'Beta' }), { owner: 'ext.first' });
    const original = manager.create({ id: 'shared-id', kind: 'example:alpha' });
    assert.equal(manager.create({ id: 'shared-id', kind: 'example:alpha' }), original);

    const originalWarn = console.warn;
    let crossKind;
    let warning = '';
    try {
        console.warn = (message) => { warning = message; };
        crossKind = manager.create({ id: 'shared-id', kind: 'example:beta' });
    } finally {
        console.warn = originalWarn;
    }
    assert.equal(crossKind, null);
    assert.equal(manager.get('shared-id'), original);
    assert.match(warning, /Instance id 'shared-id'/);

    manager.registerKind(
        'example:alpha',
        () => ({ title: 'Replacement' }),
        { owner: 'ext.second', replace: true }
    );
    assert.equal(manager.get('shared-id'), null);
    assert.equal(original.el.parentNode, null);

    const replacement = manager.create({ id: 'shared-id', kind: 'example:alpha' });
    assert.ok(replacement);
    assert.notEqual(replacement, original);
    assert.equal(replacement.id, 'shared-id');
    assert.equal(replacement.owner, 'ext.second');
    assert.equal(replacement.titleEl.textContent, 'Replacement');
    assert.equal(manager.get('shared-id'), replacement);
});

test('restored non-singletons allocate the next free generated id', (t) => {
    const harness = createHarness(t);
    const builder = () => ({ title: 'Item' });

    const first = initManager(harness);
    first.registerKind('example:item', builder, { owner: 'ext.items', singleton: false });
    const firstItem = first.create({ kind: 'example:item' });
    const secondItem = first.create({ kind: 'example:item' });
    assert.deepEqual([firstItem.id, secondItem.id], ['example:item:1', 'example:item:2']);

    const state = first.captureState();
    first.destroy();

    const restored = initManager(harness, state);
    restored.restore();
    const nextItem = restored.create({ kind: 'example:item' });

    assert.equal(restored.widgets.size, 3);
    assert.equal(nextItem.id, 'example:item:3');
});

test('unresolved pending descriptors survive repeated capture and restore', (t) => {
    const harness = createHarness(t);
    const descriptor = {
        id: 'missing-widget',
        kind: 'ext:missing',
        params: { recordId: 42 },
        owner: 'ext.missing',
        placement: 'bottom-left',
        order: 2,
        visible: true,
        collapsed: false
    };

    const first = initManager(harness, { kinds: new Map(), widgets: [descriptor] });
    first.restore();
    assert.deepEqual(first.pendingWidgets, [descriptor]);
    const capturedOnce = first.captureState();
    assert.deepEqual(capturedOnce.widgets, [descriptor]);
    first.destroy();

    const second = initManager(harness, capturedOnce);
    second.restore();
    const capturedTwice = second.captureState();
    assert.deepEqual(second.pendingWidgets, [descriptor]);
    assert.deepEqual(capturedTwice.widgets, [descriptor]);
});

test('resetting the layout rebuilds every kind on its shipped defaults', (t) => {
    const harness = createHarness(t, {
        'circle-a': {
            visible: false, placement: 'top-left', x: 120, y: 64,
            groupPopoutDirection: 'left'
        },
        'circle-b': { visible: true, placement: 'top-left', x: 400, y: 300 }
    });
    const manager = initManager(harness);
    manager.layer.getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 600 });

    const buildCircle = ({ label, slot, lead }) => ({
        chrome: 'bare',
        content: harness.document.createElement('button'),
        width: 48,
        ariaLabel: label,
        cornerSnapping: { size: 48, gap: 10, edge: 20 },
        ...(lead ? { groupLeadId: lead } : { cornerSlot: slot })
    });
    manager.registerKind('example:circle', (params) => buildCircle(params), {
        owner: 'ext.circles',
        singleton: false
    });

    const created = () => ([
        manager.create({
            id: 'circle-a',
            kind: 'example:circle',
            params: {
                label: 'A',
                slot: { corner: 'bottom-right', axis: 'vertical', index: 0 }
            }
        }),
        manager.create({
            id: 'circle-b',
            kind: 'example:circle',
            params: { label: 'B', lead: 'circle-a' }
        })
    ]);
    created();
    const inline = manager.create({
        id: 'inline-note',
        owner: 'ext.inline',
        title: 'Inline',
        content: 'No kind to rebuild from'
    });
    inline.setPosition(200, 200);

    // The saved layout is what the manager came up on: A hidden and parked at
    // 120,64, B loose at 400,300, neither of them grouped.
    assert.equal(manager.get('circle-a').visible, false);
    assert.equal(manager.get('circle-b').groupLeadId, null);

    const result = manager.resetLayout();

    assert.deepEqual(result, {
        restored: ['circle-a', 'circle-b'],
        skipped: ['inline-note'],
        failed: []
    });
    assert.deepEqual(harness.storage.get(WIDGET_LAYOUT_KEY)['circle-a'], {
        visible: true,
        collapsed: false,
        placement: 'top-right',
        order: 0,
        x: 732,
        y: 532,
        cornerSlot: { corner: 'bottom-right', axis: 'vertical', index: 0 }
    });

    const lead = manager.get('circle-a');
    const member = manager.get('circle-b');
    assert.notEqual(lead, null, 'the instance comes back under the same id');
    assert.equal(lead.visible, true, 'a hidden default returns visible');
    assert.deepEqual([lead.x, lead.y], [732, 532]);
    assert.deepEqual(lead.cornerSlot, { corner: 'bottom-right', axis: 'vertical', index: 0 });
    assert.equal(lead.groupPopoutDirection, 'auto', 'a chosen fan direction is a saved choice too');
    assert.equal(member.groupLeadId, 'circle-a', 'the shipped group is rebuilt');
    assert.deepEqual([member.x, member.y], [lead.x, lead.y]);

    // Nothing to rebuild an inline widget from, so it is reported rather than
    // silently destroyed or silently left out of the count.
    assert.equal(manager.get('inline-note'), inline);
    assert.deepEqual([inline.x, inline.y], [200, 200]);
    // And it keeps its saved entry: storage has to keep describing the screen,
    // or the next restart would move something the reset explicitly left alone.
    assert.deepEqual(harness.storage.get(WIDGET_LAYOUT_KEY)['inline-note'], {
        visible: true,
        collapsed: false,
        placement: 'top-right',
        order: 0,
        x: 200,
        y: 200
    });

    assert.ok(harness.events.some(({ event, payload }) =>
        event === 'widget:layout-reset'
        && payload.restored.includes('circle-a')
        && payload.skipped.includes('inline-note')
    ));
});

test('a builder that declines during a reset is queued, not lost', (t) => {
    const harness = createHarness(t, {
        'example:fragile': { visible: true, placement: 'bottom-left', x: 300, y: 120 }
    });
    const manager = initManager(harness);

    let declining = false;
    const builder = () => (declining ? null : { title: 'Fragile', content: 'Live' });
    manager.registerKind('example:fragile', builder, { owner: 'ext.fragile' });
    manager.create({ id: 'example:fragile', kind: 'example:fragile' });
    assert.deepEqual([manager.get('example:fragile').x, manager.get('example:fragile').y],
        [300, 120]);

    // The old instance and its saved position are already gone by the time the
    // builder refuses, so claiming this one as restored would report a widget
    // that is not on screen and has nothing left to come back to.
    declining = true;
    assert.deepEqual(manager.resetLayout(), {
        restored: [],
        skipped: [],
        failed: ['example:fragile']
    });
    assert.equal(manager.get('example:fragile'), null);

    declining = false;
    manager.registerKind('example:fragile', builder, { owner: 'ext.fragile' });
    const rebuilt = manager.get('example:fragile');
    assert.ok(rebuilt, 'the queued descriptor comes back on the next registration');
    assert.equal(rebuilt.cornerSlot, null, 'and comes back on defaults, not the old position');
    assert.equal(harness.storage.get(WIDGET_LAYOUT_KEY)['example:fragile'].x, undefined);
});

test('module unload purges an inline widget owned by that module', (t) => {
    const harness = createHarness(t);
    const manager = initManager(harness);
    const widget = manager.create({
        id: 'inline-owned',
        owner: 'ext.inline',
        title: 'Inline',
        content: 'Owned content'
    });
    const survivor = manager.create({
        id: 'inline-survivor',
        owner: 'ext.other',
        title: 'Other'
    });

    harness.grid.modules.emit('module:unloaded', { id: 'ext.inline' });

    assert.equal(manager.get('inline-owned'), null);
    assert.equal(widget.el.parentNode, null);
    assert.equal(manager.get('inline-survivor'), survivor);
    assert.ok(harness.events.some(({ event, payload }) =>
        event === 'widget:removed' && payload.id === 'inline-owned'
    ));
});

test('window hit targets never reveal covered circles; exposed controls and fans stay usable', (t) => {
    const harness = createHarness(t);
    const manager = initManager(harness);
    const lead = manager.create({ id: 'hover-circle', chrome: 'bare', cornerSnapping: true, width: 48 });
    const member = manager.create({ id: 'hover-member', chrome: 'bare', cornerSnapping: true, width: 48 });
    manager.groupWidgets(member.id, lead.id);
    const windowTarget = harness.document.createElement('div');
    windowTarget.className = 'grid-window';
    // The native hit target changes at the actual window edge, even when a
    // button's authored rectangle continues behind the window.
    const hover = (target, buttons = 0) => manager._revealCircleAtPointer({
        target, clientX: 124, clientY: 124, buttons
    });
    hover(windowTarget);
    assert.equal(manager._openGroupLead, null);
    assert.ok(!manager.circularLayer.style.zIndex);
    hover(lead.el, 1);
    assert.equal(manager._openGroupLead, null, 'pressed window drags cannot open groups');
    hover(lead.body);
    assert.equal(manager._openGroupLead, lead, 'an exposed portion opens the group');
    assert.ok(!manager.circularLayer.style.zIndex, 'opening never promotes covered pixels above windows');
    hover(member.body);
    assert.equal(manager._groupCloseTimer, null, 'exposed fan members remain reachable');
    hover(windowTarget);
    assert.ok(manager._groupCloseTimer, 'moving back over the window leaves the group');
    manager._closeGroup(lead);
    lead.hide();
    hover(lead.el);
    assert.equal(manager._openGroupLead, null, 'hidden controls never reveal');
});

test('pointer movement over windows and unrelated overlays skips widget hit-testing', (t) => {
    const harness = createHarness(t);
    const manager = initManager(harness);
    manager.widgets.values = () => assert.fail('Covered or unrelated pointer movement must not iterate widgets');
    for (const className of ['grid-window', 'context-menu', 'modal-backdrop']) {
        const target = harness.document.createElement('div');
        target.className = className;
        manager._revealCircleAtPointer({ buttons: 0, clientX: 200, clientY: 200, target });
    }
    delete manager.widgets.values;
});

test('reset restores visible and hidden panels and survives repeat, restart, and UI reload', (t) => {
    const harness = createHarness(t);
    const manager = initManager(harness);
    const register = (target) => {
        for (const [kind, visible] of [['shown', true], ['hidden', false]]) {
            target.registerKind(`example:${kind}`, () => ({ title: kind, content: kind }),
                { owner: 'ext.example', defaultPlacement: 'bottom-left', defaultVisible: visible });
        }
    };
    register(manager);
    for (const kind of ['shown', 'hidden']) manager.create({ id: kind, kind: `example:${kind}` });
    manager.setVisible('shown', false);
    manager.setVisible('hidden', true);
    manager.setPosition('shown', 100, 200);
    manager.setCollapsed('shown', true);
    manager.setMovementLocked('shown', true);
    manager.resetLayout();
    assert.equal(manager.get('shown').visible, true);
    assert.equal(manager.get('hidden').visible, false);
    assert.equal(manager.get('shown').collapsed, false);
    assert.equal(manager.get('shown').movementLocked, false);
    assert.equal(manager.get('shown').placement, 'bottom-left');
    const defaults = clone(harness.storage.get(WIDGET_LAYOUT_KEY));
    manager.resetLayout();
    assert.deepEqual(harness.storage.get(WIDGET_LAYOUT_KEY), defaults);
    const snapshot = manager.captureState();
    manager.destroy();
    const hot = initManager(harness, snapshot);
    hot.restore();
    assert.equal(hot.get('shown').visible, true);
    assert.equal(hot.get('hidden').visible, false);
    const secondSnapshot = hot.captureState();
    hot.destroy();
    const secondHot = initManager(harness, secondSnapshot);
    secondHot.restore();
    assert.equal(secondHot.get('shown').visible, true);
    assert.equal(secondHot.get('hidden').visible, false);
    secondHot.destroy();
    const restarted = initManager(harness);
    register(restarted);
    for (const kind of ['shown', 'hidden']) restarted.create({ id: kind, kind: `example:${kind}` });
    assert.equal(restarted.get('shown').visible, true);
    assert.equal(restarted.get('hidden').visible, false);
    assert.equal(restarted.get('shown').placement, 'bottom-left');
});

test('reset clears layout overrides held by pending reload descriptors', (t) => {
    const harness = createHarness(t);
    const manager = initManager(harness, { widgets: [{
        id: 'pending', kind: 'example:pending', owner: 'ext.example', params: { note: 'keep' },
        visible: true, placement: 'top-right', collapsed: true, movementLocked: true,
        x: 150, y: 200, groupLeadId: 'old-group'
    }] });
    manager.resetLayout();
    manager.registerKind('example:pending', (params) => ({ title: params.note, content: 'Pending' }),
        { owner: 'ext.example', defaultVisible: false, defaultPlacement: 'bottom-left' });
    const widget = manager.get('pending');
    assert.equal(widget.visible, false);
    assert.equal(widget.placement, 'bottom-left');
    assert.equal(widget.collapsed, false);
    assert.equal(widget.movementLocked, false);
    assert.equal(widget.groupLeadId, null);
    assert.deepEqual(widget.params, { note: 'keep' });
});

test('auto-hide is reversible presentation for buttons, with edge, focus and drag protection', (t) => {
    const previousWindow = globalThis.window;
    globalThis.window = { innerWidth: 800, innerHeight: 600 };
    t.after(() => { globalThis.window = previousWindow; });
    const harness = createHarness(t);
    const manager = initManager(harness);
    const circle = manager.create({ id: 'auto-circle', chrome: 'bare', cornerSnapping: true, width: 48 });
    const panel = manager.create({ id: 'auto-panel', title: 'Panel' });
    circle.el.getBoundingClientRect = () => ({ left: 700, right: 748, top: 250, bottom: 298, width: 48, height: 48 });
    const before = manager.captureState();
    const writes = harness.storageWrites.length;
    const auto = manager.buttonAutoHide;
    assert.equal(auto.enabled, false);
    auto.setEnabled(true);
    auto.revealed.clear();
    auto.refresh(false);
    assert.equal(circle.el.dataset.autoHideEdge, 'right');
    assert.equal(circle.el.classList.contains('grid-button-tucked'), true);
    assert.equal(panel.el.classList.contains('grid-button-auto-hide'), false);
    assert.deepEqual(manager.captureState(), before);
    assert.equal(harness.storageWrites.length, writes);
    auto.pressed = true;
    auto.pointer = { x: 799, y: 275 };
    auto.refresh(false);
    assert.equal(circle.el.classList.contains('grid-button-tucked'), true, 'unrelated pressed drags do not reveal');
    auto.pressed = false;
    auto.pointer = { x: 799, y: 275 };
    auto.refresh(false);
    assert.equal(circle.el.classList.contains('grid-button-tucked'), false);
    auto.pointer = { x: 725, y: 275 };
    auto.refresh(false);
    assert.equal(circle.el.classList.contains('grid-button-tucked'), false, 'journey from edge to button stays usable');
    auto.pointer = null;
    harness.document.activeElement = circle.el;
    auto.refresh(false);
    assert.equal(circle.el.classList.contains('grid-button-tucked'), false);
    harness.document.activeElement = null;
    manager._dragState = { widget: circle };
    auto.refresh(false);
    assert.equal(circle.el.classList.contains('grid-button-tucked'), false);
    manager._dragState = null;
    auto.revealed.clear();
    auto.refresh(false);
    assert.equal(circle.el.classList.contains('grid-button-tucked'), true);
    auto.coarse = { matches: true };
    auto.refresh(false);
    assert.equal(circle.el.classList.contains('grid-button-tucked'), false, 'touch fallback remains visible');
    auto.coarse = null;
    auto.setEnabled(false);
    assert.equal(circle.el.classList.contains('grid-button-tucked'), false);
    assert.equal(circle.el.classList.contains('grid-button-auto-hide'), false);
});

test('auto-hide toggles immediately and reveals from the tucked button footprint', (t) => {
    const previousWindow = globalThis.window;
    globalThis.window = { innerWidth: 800, innerHeight: 600 };
    t.after(() => { globalThis.window = previousWindow; });
    const harness = createHarness(t);
    const manager = initManager(harness);
    const circle = manager.create({ id: 'slot-circle', chrome: 'bare', cornerSnapping: true, width: 48 });
    circle.el.getBoundingClientRect = () => ({ left: 700, right: 748, top: 250, bottom: 298, width: 48, height: 48 });
    const auto = manager.buttonAutoHide;
    for (let cycle = 0; cycle < 3; cycle++) {
        auto.pointer = { x: 400, y: 300 };
        auto.setEnabled(true);
        assert.equal(circle.el.classList.contains('grid-button-tucked'), true);
        auto.pointer = { x: 725, y: 275 };
        auto.refresh();
        assert.equal(circle.el.classList.contains('grid-button-tucked'), false, 'the original footprint reveals without touching the screen edge');
        auto.setEnabled(false);
        assert.equal(circle.el.classList.contains('grid-button-auto-hide'), false);
        assert.equal(circle.el.classList.contains('grid-button-tucked'), false);
        assert.equal(auto.timers.size, 0);
    }
});

test('auto-hide writes CSS custom properties for each edge and refreshes them on resize', (t) => {
    const previousWindow = globalThis.window;
    globalThis.window = { innerWidth: 800, innerHeight: 600 };
    t.after(() => { globalThis.window = previousWindow; });
    const manager = initManager(createHarness(t));
    const cases = [
        ['left', 16, 250, '-76px', '0px'],
        ['right', 736, 250, '76px', '0px'],
        ['top', 375, 16, '0px', '-76px'],
        ['bottom', 375, 536, '0px', '76px']
    ];
    const widgets = cases.map(([edge, left, top]) => {
        const widget = manager.create({ id: `css-${edge}`, chrome: 'bare', cornerSnapping: true, width: 48 });
        widget.el.getBoundingClientRect = () => ({ left, right: left + 48, top, bottom: top + 48, width: 48, height: 48 });
        // Browser custom properties live in the CSS declaration, independently
        // of JavaScript expando properties on the style object.
        const declarations = new Map();
        widget.el.style.setProperty = (key, value) => declarations.set(key, value);
        widget.el.style.getPropertyValue = key => declarations.get(key) || '';
        return widget;
    });
    manager.buttonAutoHide.setEnabled(true);
    widgets.forEach((widget, index) => {
        assert.equal(widget.el.style.getPropertyValue('--button-hide-x'), cases[index][3]);
        assert.equal(widget.el.style.getPropertyValue('--button-hide-y'), cases[index][4]);
    });
    globalThis.window.innerWidth = 900;
    manager.buttonAutoHide.refresh(false);
    assert.equal(widgets[1].el.style.getPropertyValue('--button-hide-x'), '176px');
});

test('auto-hide delay starts on leaving each edge and unrelated mouse motion cannot postpone it', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const previousWindow = globalThis.window;
    globalThis.window = { innerWidth: 800, innerHeight: 600 };
    t.after(() => { globalThis.window = previousWindow; });
    const harness = createHarness(t);
    const manager = initManager(harness);
    const right = manager.create({ id: 'right-circle', chrome: 'bare', cornerSnapping: true, width: 48 });
    const left = manager.create({ id: 'left-circle', chrome: 'bare', cornerSnapping: true, width: 48 });
    right.el.getBoundingClientRect = () => ({ left: 700, right: 748, top: 250, bottom: 298, width: 48, height: 48 });
    left.el.getBoundingClientRect = () => ({ left: 20, right: 68, top: 250, bottom: 298, width: 48, height: 48 });
    const auto = manager.buttonAutoHide;
    auto.pointer = { x: 725, y: 275 };
    auto.setEnabled(true);
    t.mock.timers.tick(1500);
    assert.equal(right.el.classList.contains('grid-button-tucked'), false, 'hover stays revealed');
    auto.pointer = { x: 400, y: 300 }; auto.refresh();
    t.mock.timers.tick(500);
    auto.pointer = { x: 410, y: 310 }; auto.refresh();
    t.mock.timers.tick(300);
    auto.pointer = { x: 40, y: 275 }; auto.refresh();
    t.mock.timers.tick(100);
    assert.equal(right.el.classList.contains('grid-button-tucked'), true, 'right edge hides on time even while left is hovered');
    assert.equal(left.el.classList.contains('grid-button-tucked'), false);
    auto.pointer = { x: 785, y: 275 }; auto.refresh();
    assert.equal(right.el.classList.contains('grid-button-tucked'), false, 'corridor between button and edge reveals');
    auto.pointer = { x: 400, y: 300 }; auto.refresh();
    t.mock.timers.tick(800);
    auto.pointer = { x: 725, y: 275 }; auto.refresh();
    t.mock.timers.tick(200);
    assert.equal(right.el.classList.contains('grid-button-tucked'), false, 'returning cancels the pending hide');
    manager.destroy();
    assert.equal(auto.timers.size, 0);
});

test('auto-hide loads preferences, respects a newer toggle and removes pending resources on unload', async (t) => {
    const harness = createHarness(t);
    let resolveSettings;
    const get = harness.grid.modules.get;
    harness.grid.modules.get = (id) => id === 'core.storage'
        ? { api: { ...get(id).api, getUserSettings: () => new Promise((resolve) => { resolveSettings = resolve; }) } }
        : get(id);
    const manager = initManager(harness);
    const auto = manager.buttonAutoHide;
    harness.grid.modules.emit('settings:changed', { key: 'autoHideButtons', value: true });
    resolveSettings({ autoHideButtons: false });
    await Promise.resolve();
    assert.equal(auto.enabled, true, 'late storage read cannot override the toggle');
    const layer = auto.layer;
    manager.destroy();
    assert.equal(layer.parentNode, null);
    assert.equal(auto.destroyed, true);
    assert.equal(auto.disposers.length, 0);
    const replacement = initManager(harness);
    resolveSettings({ autoHideButtons: true });
    await Promise.resolve();
    assert.equal(replacement.buttonAutoHide.enabled, true);
    assert.equal(harness.document.body.children.filter((el) => el.className === 'grid-button-edges').length, 1);
});


test('auto-hide corner controls reveal from either adjoining edge without exposing other rails', (t) => {
    const previousWindow = globalThis.window;
    globalThis.window = { innerWidth: 800, innerHeight: 600 };
    t.after(() => { globalThis.window = previousWindow; });
    const harness = createHarness(t);
    const manager = initManager(harness);
    const make = (id, left, top) => {
        const widget = manager.create({ id, chrome: 'bare', cornerSnapping: true, width: 48 });
        widget.el.getBoundingClientRect = () => ({ left, top, right: left + 48, bottom: top + 48, width: 48, height: 48 });
        return widget;
    };
    const corners = [make('tl', 20, 20), make('tr', 732, 20), make('bl', 20, 532), make('br', 732, 532)];
    const rails = [make('left', 20, 250), make('right', 732, 250), make('top', 376, 20), make('bottom', 376, 532)];
    const auto = manager.buttonAutoHide;
    const cases = [
        [{ x: 400, y: 599 }, [2, 3], 3],
        [{ x: 400, y: 1 }, [0, 1], 2],
        [{ x: 1, y: 300 }, [0, 2], 0],
        [{ x: 799, y: 300 }, [1, 3], 1]
    ];
    for (const [pointer, visibleCorners, visibleRail] of cases) {
        auto.pointer = null;
        auto.setEnabled(true);
        auto.pointer = pointer;
        auto.refresh(false);
        corners.forEach((widget, index) => assert.equal(widget.el.classList.contains('grid-button-tucked'), !visibleCorners.includes(index), widget.id));
        rails.forEach((widget, index) => assert.equal(widget.el.classList.contains('grid-button-tucked'), index !== visibleRail, widget.id));
    }
    auto.pointer = null;
    auto.setEnabled(true);
    harness.document.activeElement = auto.targets.get('bottom');
    auto.refresh(false);
    assert.equal(corners[2].el.classList.contains('grid-button-tucked'), false);
    assert.equal(corners[3].el.classList.contains('grid-button-tucked'), false);
    manager.destroy();
});


test('auto-hide respects live native hit-testing for partial/full overlap, layout changes and overlays', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const previousWindow = globalThis.window;
    globalThis.window = { innerWidth: 800, innerHeight: 600 };
    t.after(() => { globalThis.window = previousWindow; });
    const harness = createHarness(t);
    const manager = initManager(harness);
    const circle = manager.create({ id: 'covered', chrome: 'bare', cornerSnapping: true, width: 48 });
    circle.el.getBoundingClientRect = () => ({ left: 700, right: 748, top: 250, bottom: 298, width: 48, height: 48 });
    const overlay = harness.document.createElement('div');
    overlay.className = 'grid-window';
    let bounds = { left: 650, top: 200, right: 725, bottom: 400 };
    let pointerEvents = true;
    harness.document.elementFromPoint = (x, y) => bounds && pointerEvents
        && x >= bounds.left && x <= bounds.right && y >= bounds.top && y <= bounds.bottom
        ? overlay : harness.document.body;
    const auto = manager.buttonAutoHide;
    const move = (x, y) => { auto.pointer = { x, y }; auto.refresh(); };
    const tucked = () => circle.el.classList.contains('grid-button-tucked');
    auto.setEnabled(true);
    move(710, 274);
    assert.equal(tucked(), true, 'covered half of the original footprint cannot reveal');
    move(740, 274);
    assert.equal(tucked(), false, 'the exposed half reveals normally');
    assert.ok(!manager.circularLayer.style.zIndex, 'revealing leaves window hit-testing intact');
    move(710, 274);
    t.mock.timers.tick(900);
    assert.equal(tucked(), true, 'covered pixels cannot hold the button open');
    bounds.right = 800;
    move(740, 274);
    assert.equal(tucked(), true, 'full overlap blocks the entire footprint');
    move(799, 274);
    assert.equal(tucked(), true, 'a window-covered edge corridor cannot reveal either');
    bounds.right = 725; // window resize exposes the same stationary pointer
    auto.refresh();
    assert.equal(tucked(), false);
    bounds = { left: 760, top: 200, right: 800, bottom: 400 }; // move under the pointer
    auto.refresh();
    t.mock.timers.tick(900);
    assert.equal(tucked(), true);
    bounds = null; // window close
    auto.refresh();
    assert.equal(tucked(), false, 'closing the window restores normal hover');
    for (const className of ['context-menu', 'modal-backdrop', 'grid-widget']) {
        overlay.className = className;
        bounds = { left: 0, top: 0, right: 800, bottom: 600 };
        auto.revealed.clear();
        auto.refresh();
        assert.equal(tucked(), true, className);
    }
    pointerEvents = false;
    auto.refresh();
    assert.equal(tucked(), false, 'pointer-events:none overlays pass hover through');
    auto.pointer = null;
    harness.document.activeElement = circle.body;
    auto.refresh();
    assert.equal(tucked(), false, 'keyboard focus remains a supported reveal path');
    harness.document.activeElement = null;
    const canvas = harness.document.createElement('canvas');
    canvas.className = 'grid-scene-canvas';
    harness.document.elementFromPoint = () => canvas;
    move(725, 274);
    assert.equal(tucked(), false, 'the scene canvas permits ordinary footprint hover');
});

function pointerWindow(t) {
    const previous = globalThis.window;
    const listeners = new Map();
    const idle = new Set();
    globalThis.window = {
        addEventListener(type, listener) {
            if (!listeners.has(type)) listeners.set(type, new Set());
            listeners.get(type).add(listener);
        },
        removeEventListener(type, listener) { listeners.get(type)?.delete(listener); }
    };
    t.after(() => { globalThis.window = previous; });
    return {
        fire(type, event = {}) {
            for (const handler of [...(listeners.get(type) || [])]) handler({ type, ...event });
        },
        markIdle() { for (const handlers of listeners.values()) for (const fn of handlers) idle.add(fn); },
        active() { return [...listeners.values()].reduce((sum, handlers) => sum + [...handlers].filter(fn => !idle.has(fn)).length, 0); }
    };
}

function circularPointerFixture(t, options = {}) {
    const win = pointerWindow(t);
    const harness = createHarness(t);
    const manager = initManager(harness);
    win.markIdle();
    manager.layer.getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 600 });
    const widget = manager.create({
        id: 'finger-circle', owner: 'ext.touch-circles', chrome: 'bare',
        width: 48, cornerSnapping: { size: 48, gap: 10, edge: 20, snapDistance: 80 }, ...options
    });
    widget.setPosition(300, 300);
    widget.el.getBoundingClientRect = () => ({ left: widget.x, top: widget.y, width: 48, height: 48 });
    let prevented = 0;
    let stopped = 0;
    const event = (type, values = {}) => ({
        type, target: widget.el, button: 0, pointerType: 'touch', pointerId: 7,
        clientX: 324, clientY: 324, detail: 1,
        preventDefault() { prevented++; },
        stopImmediatePropagation() { stopped++; }, ...values
    });
    return {
        win, harness, manager, widget, event,
        dispatch(type, values) {
            const value = event(type, values);
            for (const handler of widget.el.listeners.get(type) || []) handler(value);
            return value;
        },
        counts: () => ({ prevented, stopped })
    };
}

test('circular widgets accept finger and pen drags without activating their action or another pointer', (t) => {
    const { win, harness, manager, widget, event, dispatch, counts } = circularPointerFixture(t);
    const capture = new Set();
    widget.el.setPointerCapture = id => capture.add(id);
    widget.el.hasPointerCapture = id => capture.has(id);
    widget.el.releasePointerCapture = id => capture.delete(id);
    const writes = harness.storageWrites.length;
    dispatch('pointerdown');
    assert.deepEqual(counts(), { prevented: 0, stopped: 0 }, 'a native tap retains its focus/default behavior');
    dispatch('mousedown');
    assert.deepEqual(counts(), { prevented: 1, stopped: 1 }, 'compatibility mouse cannot start the action’s second drag');
    win.fire('pointermove', event('pointermove', { pointerId: 1, clientX: 500 }));
    win.fire('pointerup', { pointerId: 1 });
    win.fire('pointercancel', { pointerId: 1 });
    assert.deepEqual([widget.x, widget.y], [300, 300]);
    assert.ok(manager._dragState);
    dispatch('pointerdown', { pointerId: 8 });
    assert.equal(manager._dragState.pointerId, 7, 'another finger does not replace the owning gesture');
    win.fire('pointermove', event('pointermove', { clientX: 327 }));
    assert.equal(harness.storageWrites.length, writes, 'jitter does not move or persist');
    win.fire('pointermove', event('pointermove', { clientX: 424, clientY: 374 }));
    assert.deepEqual([widget.x, widget.y], [400, 350]);
    assert.equal(capture.has(7), true);
    win.fire('lostpointercapture', { pointerId: 7, target: new FakeElement('button') });
    assert.ok(manager._dragState, 'transferring implicit child capture to the widget keeps dragging');
    assert.equal(harness.storageWrites.length, writes, 'movement is persisted only on release');
    win.fire('pointerup', { pointerId: 7 });
    assert.equal(manager._dragState, null);
    assert.equal(capture.size, 0);
    assert.equal(win.active(), 0, 'every gesture listener is removed');
    assert.deepEqual([harness.storage.get(WIDGET_LAYOUT_KEY)[widget.id].x, harness.storage.get(WIDGET_LAYOUT_KEY)[widget.id].y], [400, 350]);
    const afterMove = counts();
    dispatch('click', { pointerId: 99 });
    assert.deepEqual(counts(), afterMove, 'a different pointer’s click is not swallowed');
    dispatch('click', { detail: 0 });
    assert.deepEqual(counts(), afterMove, 'keyboard/programmatic activation remains available');
    dispatch('click');
    assert.equal(counts().stopped, afterMove.stopped + 1, 'the real drag cannot open the action');
    dispatch('pointerdown', { pointerType: 'pen', pointerId: 8, clientX: 424, clientY: 374 });
    win.fire('pointermove', event('pointermove', { pointerType: 'pen', pointerId: 8, clientX: 484, clientY: 414 }));
    win.fire('pointerup', { pointerId: 8 });
    assert.deepEqual([widget.x, widget.y], [460, 390], 'pen uses the same persistent placement path');
});

test('a stationary circular-control tap keeps its native click and the next tap works after a drag', (t) => {
    const { win, widget, event, dispatch, counts } = circularPointerFixture(t);
    dispatch('pointerdown');
    win.fire('pointerup', { pointerId: 7 });
    dispatch('click');
    assert.deepEqual(counts(), { prevented: 0, stopped: 0 });
    dispatch('pointerdown');
    win.fire('pointermove', event('pointermove', { clientX: 400 }));
    win.fire('pointerup', { pointerId: 7 });
    const before = counts();
    dispatch('pointerdown');
    win.fire('pointerup', { pointerId: 7 });
    dispatch('click');
    assert.deepEqual(counts(), before, 'a new deliberate tap retires old drag-click suppression');
    assert.equal(widget._suppressPointerClickUntil, 0);
});

test('circular native keyboard input keeps focus on taps and blurs only for a real drag', (t) => {
    const { win, manager, event, dispatch, counts } = circularPointerFixture(t);
    const proxy = new FakeElement('input');
    proxy.setAttribute('data-grid-mobile-keyboard-proxy', 'true');
    let blur = 0;
    proxy.blur = () => blur++;
    proxy.closest = selector => selector.startsWith('input,') || selector === '[data-grid-mobile-keyboard-proxy]' ? proxy : null;
    dispatch('pointerdown', { target: proxy });
    assert.deepEqual(counts(), { prevented: 0, stopped: 0 }, 'touch browsers retain the editable input’s default focus');
    win.fire('pointermove', event('pointermove', { clientX: 326 }));
    assert.equal(blur, 0);
    win.fire('pointerup', { pointerId: 7 });
    assert.equal(blur, 0);
    dispatch('mousedown', { target: proxy });
    assert.deepEqual(counts(), { prevented: 0, stopped: 0 }, 'the stationary compatibility mouse default can focus the real input');
    dispatch('pointerdown', { target: proxy });
    win.fire('pointermove', event('pointermove', { clientX: 380 }));
    assert.equal(blur, 1);
    win.fire('pointerup', { pointerId: 7 });
    assert.equal(manager._dragState, null);
    const beforeMouse = counts();
    dispatch('mousedown', { target: proxy });
    assert.deepEqual(counts(), { prevented: beforeMouse.prevented + 1, stopped: beforeMouse.stopped + 1 }, 'a real drag cannot refocus the keyboard through compatibility mouse');
    dispatch('pointerdown', { target: proxy });
    win.fire('pointerup', { pointerId: 7 });
    const beforeTap = counts();
    dispatch('mousedown', { target: proxy });
    assert.deepEqual(counts(), beforeTap, 'the next deliberate tap focuses normally');
    proxy.removeAttribute('data-grid-mobile-keyboard-proxy');
    dispatch('pointerdown', { target: proxy });
    assert.equal(manager._dragState, null, 'ordinary editable controls retain text-selection and editing gestures');
});

test('circle pointer cancellation, capture loss, lock, removal and unload all release gesture listeners', (t) => {
    const { win, manager, widget, event, dispatch } = circularPointerFixture(t);
    for (const type of ['pointercancel', 'lostpointercapture', 'blur', 'pagehide']) {
        dispatch('pointerdown');
        win.fire('pointermove', event('pointermove', { clientX: widget.x + 34, clientY: widget.y + 24 }));
        win.fire(type, { pointerId: 7 });
        assert.equal(manager._dragState, null, type);
        assert.equal(win.active(), 0, type);
    }
    dispatch('pointerdown');
    widget.setMovementLocked(true);
    assert.equal(manager._dragState, null);
    dispatch('pointerdown');
    assert.equal(manager._dragState, null, 'movement lock is authoritative');
    widget.setMovementLocked(false);
    widget._options.pointerDrag = false;
    dispatch('pointerdown');
    assert.equal(manager._dragState, null, 'specialized hold controls can own their pointer contract');
    widget._options.pointerDrag = true;
    dispatch('pointerdown', { pointerType: 'mouse' });
    assert.equal(manager._dragState, null, 'desktop mouse remains on the existing handler');
    assert.equal(widget._compatibilityMouseUntil, 0, 'real mouse input retires stale compatibility suppression');
    dispatch('pointerdown');
    manager.remove(widget.id);
    assert.equal(win.active(), 0);
    assert.equal(manager._dragState, null);
    manager.destroy();
    assert.equal(win.active(), 0);
});

test('touch dragging a circle uses the existing corner snap and expanded group reorder paths', (t) => {
    const { win, harness, manager, widget, event, dispatch } = circularPointerFixture(t);
    dispatch('pointerdown');
    win.fire('pointermove', event('pointermove', { clientX: 754, clientY: 554 }));
    win.fire('pointerup', { pointerId: 7 });
    assert.deepEqual(widget.cornerSlot, { corner: 'bottom-right', axis: 'vertical', index: 0 });
    assert.deepEqual(harness.storage.get(WIDGET_LAYOUT_KEY)[widget.id].cornerSlot, widget.cornerSlot);
    const make = (id) => manager.create({ id, owner: 'ext.touch-circles', chrome: 'bare', content: id, width: 48, cornerSnapping: true });
    const first = make('finger-member-first');
    const second = make('finger-member-second');
    widget.setPosition(400, 300);
    manager.groupWidgets(first.id, widget.id);
    manager.groupWidgets(second.id, widget.id);
    widget.setGroupPopoutDirection('left');
    manager._openGroupFor(widget);
    second.el.getBoundingClientRect = () => ({ left: 284, top: 300, width: 48, height: 48 });
    for (const handler of second.el.listeners.get('pointerdown') || []) handler(event('pointerdown', { target: second.el, clientX: 284, clientY: 300 }));
    win.fire('pointermove', event('pointermove', { clientX: 342, clientY: 300 }));
    assert.equal(second.groupLeadId, widget.id);
    assert.deepEqual(manager._groupMembers(widget).map(({ id }) => id), [second.id, first.id]);
    win.fire('pointerup', { pointerId: 7 });
    assert.deepEqual([harness.storage.get(WIDGET_LAYOUT_KEY)[second.id].order, harness.storage.get(WIDGET_LAYOUT_KEY)[first.id].order], [0, 1]);
    assert.equal(manager._groupReorderState, null);
});


test('hiding circular widgets or backgrounding the page ends an active pointer gesture', (t) => {
    const { win, harness, manager, widget, event, dispatch } = circularPointerFixture(t);
    const docListeners = new Map();
    harness.document.addEventListener = (type, fn) => {
        if (!docListeners.has(type)) docListeners.set(type, new Set());
        docListeners.get(type).add(fn);
    };
    harness.document.removeEventListener = (type, fn) => docListeners.get(type)?.delete(fn);
    const begin = () => {
        dispatch('pointerdown', { clientX: widget.x + 24, clientY: widget.y + 24 });
        win.fire('pointermove', event('pointermove', { clientX: widget.x + 34, clientY: widget.y + 24 }));
        assert.ok(manager._dragState);
    };
    begin();
    widget.hide();
    assert.equal(manager._dragState, null);
    assert.equal(win.active(), 0);
    assert.equal(docListeners.get('visibilitychange').size, 0);
    widget.show();
    begin();
    widget.setTemporarilyVisible(false);
    assert.equal(manager._dragState, null);
    assert.equal(win.active(), 0);
    widget.setTemporarilyVisible(true);
    begin();
    harness.document.visibilityState = 'hidden';
    for (const fn of [...docListeners.get('visibilitychange')]) fn();
    assert.equal(manager._dragState, null);
    assert.equal(win.active(), 0);
    assert.equal(docListeners.get('visibilitychange').size, 0);
});

test('reset keeps a widget that the current view is hiding off screen', (t) => {
    const harness = createHarness(t);
    const manager = initManager(harness);
    for (const id of ['flat', 'spatial']) {
        manager.registerKind(`example:${id}`, () => ({ title: id, content: id }), { owner: 'ext.example' });
        manager.create({ id, kind: `example:${id}` });
    }
    manager.setTemporarilyVisible('flat', false);
    manager.resetLayout();
    assert.equal(manager.get('flat').visible, true, 'the user setting is still the default');
    assert.equal(manager.get('flat').temporarilyHidden, true);
    assert.equal(manager.get('spatial').temporarilyHidden, false);
    manager.setTemporarilyVisible('flat', true);
    assert.equal(manager.get('flat').temporarilyHidden, false, 'the view can still bring it back');
});
