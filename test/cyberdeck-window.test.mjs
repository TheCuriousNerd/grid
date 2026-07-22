import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import {
    AVATAR_DISC_CENTER_HEIGHT,
    normalizeAvatarDisc
} from '../src/core/avatarDisc.js';
import { CyberdeckWindow, MODULE_MIME } from '../src/modules/core/ui/CyberdeckWindow.js';
import { MainMenu } from '../src/modules/core/ui/MainMenu.js';
import { AvatarEntity } from '../src/modules/core/presence/entities/AvatarEntity.js';
import { PresenceManager } from '../src/modules/core/presence/PresenceManager.js';

test('module chip drag-outs spawn three metres in front of the camera', () => {
    const camera = new THREE.PerspectiveCamera();
    camera.position.set(3, 2, 7);
    camera.lookAt(-2, 1, -1);
    camera.updateMatrixWorld(true);
    const cyberdeck = Object.create(CyberdeckWindow.prototype);
    cyberdeck.grid = {
        modules: { get: (id) => id === 'core.scene' ? { camera } : null }
    };
    const expected = camera.position.clone().addScaledVector(
        camera.getWorldDirection(new THREE.Vector3()),
        3
    );

    assert.deepEqual(cyberdeck._dropPosition(0, 0), {
        x: expected.x,
        y: Math.max(expected.y, 0.6),
        z: expected.z
    });
    assert.deepEqual(cyberdeck._dropPosition(9999, -9999), cyberdeck._dropPosition(0, 0));
});

class FakeClassList {
    constructor(element) {
        this.element = element;
    }

    _classes() {
        return this.element.className.split(/\s+/).filter(Boolean);
    }

    add(...names) {
        const classes = this._classes();
        for (const name of names) {
            if (!classes.includes(name)) classes.push(name);
        }
        this.element.className = classes.join(' ');
    }

    remove(...names) {
        this.element.className = this._classes()
            .filter((name) => !names.includes(name)).join(' ');
    }

    contains(name) {
        return this._classes().includes(name);
    }
}

class FakeElement {
    constructor(tagName, document) {
        this.tagName = tagName.toUpperCase();
        this.ownerDocument = document;
        this.parentNode = null;
        this.children = [];
        this.listeners = new Map();
        this.attributes = new Map();
        this.style = {};
        this.dataset = {};
        this.className = '';
        this.classList = new FakeClassList(this);
        this.id = '';
        this.textContent = '';
        this.value = '';
        this.type = '';
        this.title = '';
        this.disabled = false;
        this.hidden = false;
        this.scrollTop = 0;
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

    remove() {
        this.parentNode?.removeChild(this);
    }

    contains(node) {
        return this === node || this.children.some((child) => child.contains(node));
    }

    matches(selector) {
        return selector.split(',').some((part) => this._matchesOne(part.trim()));
    }

    _matchesOne(selector) {
        if (selector.startsWith('.')) {
            return this.className.split(/\s+/).includes(selector.slice(1));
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

    getBoundingClientRect() {
        return this._rect
            || { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 };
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
            code: '',
            key: '',
            preventDefault() {},
            stopPropagation() {},
            target: this,
            currentTarget: this,
            ...overrides
        };
        for (const listener of this.listeners.get(type) || []) listener(event);
        return event;
    }

    set innerHTML(value) {
        this._innerHTML = String(value);
        for (const child of this.children) child.parentNode = null;
        this.children = [];
    }

    get innerHTML() {
        return this._innerHTML;
    }

    getContext() {
        return {
            clearRect() {},
            fillText() {},
            font: '',
            fillStyle: '',
            textAlign: '',
            textBaseline: ''
        };
    }

    focus() {}

    blur() {
        this.dispatch('blur');
    }

    reset() {
        for (const child of this.querySelectorAll('input')) child.value = '';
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

function createHarness(t) {
    const previousDocument = globalThis.document;
    const document = new FakeDocument();
    globalThis.document = document;

    const listeners = new Map();
    let walkMode = false;
    let originalToggleCalls = 0;
    let replacementToggleCalls = 0;
    let thirdPersonOffsets = {
        position: { x: 0, y: 1.7, z: 4 },
        rotation: { x: 0, y: 0, z: 0 }
    };
    const thirdPersonOffsetCalls = [];

    const grid = {
        modules: {
            get(id) {
                if (id === 'core.scene') return { api: activeSceneApi };
                if (id === 'core.users') {
                    return { api: { on() {}, off() {} } };
                }
                return null;
            },
            on(event, listener) {
                if (!listeners.has(event)) listeners.set(event, new Set());
                listeners.get(event).add(listener);
            },
            emit(event, payload) {
                for (const listener of listeners.get(event) || []) listener(payload);
            },
            list() {
                return [];
            },
            getInstalled() {
                return [];
            },
            getDisabledIds() {
                return [];
            }
        }
    };

    // _refreshAll debounces through grid.ctx.setTimeout. Capture callbacks so
    // tests run refreshes deterministically (or not at all) instead of leaking
    // real 50ms timers past the fake document's lifetime.
    const scheduledRefreshes = [];
    grid.ctx = {
        setTimeout(fn) {
            scheduledRefreshes.push(fn);
            return scheduledRefreshes.length;
        }
    };

    const makeSceneApi = (onToggle) => ({
        getCameraMode: () => 'first',
        setCameraMode() {},
        getCameraFov: () => 75,
        setCameraFov: (value) => Number(value),
        getThirdPersonOffsets: () => structuredClone(thirdPersonOffsets),
        setThirdPersonPositionOffset(value, options = {}) {
            thirdPersonOffsets.position = { ...thirdPersonOffsets.position, ...value };
            thirdPersonOffsetCalls.push({
                group: 'position',
                value: { ...thirdPersonOffsets.position },
                options
            });
            grid.modules.emit('camera:third-person-offsets-changed',
                structuredClone(thirdPersonOffsets));
            return { ...thirdPersonOffsets.position };
        },
        setThirdPersonRotationOffset(value, options = {}) {
            thirdPersonOffsets.rotation = { ...thirdPersonOffsets.rotation, ...value };
            thirdPersonOffsetCalls.push({
                group: 'rotation',
                value: { ...thirdPersonOffsets.rotation },
                options
            });
            grid.modules.emit('camera:third-person-offsets-changed',
                structuredClone(thirdPersonOffsets));
            return { ...thirdPersonOffsets.rotation };
        },
        resetThirdPersonOffsets() {
            thirdPersonOffsets = {
                position: { x: 0, y: 1.7, z: 4 },
                rotation: { x: 0, y: 0, z: 0 }
            };
            thirdPersonOffsetCalls.push({ group: 'reset' });
            grid.modules.emit('camera:third-person-offsets-changed',
                structuredClone(thirdPersonOffsets));
            return structuredClone(thirdPersonOffsets);
        },
        getWalkMode: () => walkMode,
        setWalkMode(enabled) {
            walkMode = enabled === true;
            grid.modules.emit('camera:walk-mode-changed', { enabled: walkMode });
            return walkMode;
        },
        toggleWalkMode() {
            onToggle();
            return this.setWalkMode(!walkMode);
        }
    });
    let activeSceneApi = makeSceneApi(() => { originalToggleCalls++; });

    const windowManager = {
        windows: new Set(),
        registerKind(kind, builder) {
            this.kind = kind;
            this.builder = builder;
        }
    };
    const cyberdeck = new CyberdeckWindow(grid, windowManager);
    cyberdeck.init();

    t.after(() => {
        cyberdeck.destroy();
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    });

    return {
        cyberdeck,
        document,
        grid,
        scheduledRefreshes,
        replaceSceneApi() {
            activeSceneApi = makeSceneApi(() => { replacementToggleCalls++; });
        },
        counts() {
            return { originalToggleCalls, replacementToggleCalls };
        },
        getThirdPersonOffsetCalls() {
            return structuredClone(thirdPersonOffsetCalls);
        }
    };
}

test('Cyberdeck represents persisted source installs as pinned code rows', () => {
    const cyberdeck = Object.create(CyberdeckWindow.prototype);
    const integrity = `sha256-${'a'.repeat(64)}`;
    const code = 'export default {};';
    cyberdeck.grid = {
        modules: {
            list: () => [{
                id: 'ext.pinned',
                state: 'active',
                manifest: { id: 'ext.pinned', type: 'user', source: 'inline' }
            }],
            getInstalled: () => [{
                id: 'ext.pinned', kind: 'code', code, integrity,
                artifact: { hash: 'b'.repeat(64) }
            }],
            getDisabledIds: () => []
        }
    };

    assert.deepEqual(cyberdeck._moduleRows(), [{
        id: 'ext.pinned',
        state: 'active',
        manifest: { id: 'ext.pinned', type: 'user', source: 'inline' },
        isCore: false,
        installKind: 'code',
        code,
        integrity,
        artifact: { hash: 'b'.repeat(64) },
        source: `pinned:${integrity}`,
        installed: true,
        orderIndex: 0,
        disabledPersistent: false
    }]);
});

test('Cyberdeck reloads pinned source through the integrity-aware code path', async (t) => {
    const { cyberdeck, grid } = createHarness(t);
    const integrity = `sha256-${'c'.repeat(64)}`;
    const code = 'export default {};';
    let resolveCall;
    const called = new Promise((resolve) => { resolveCall = resolve; });
    grid.modules.reloadFromCode = (source, options) => {
        resolveCall({ source, options });
        return Promise.resolve();
    };
    cyberdeck._moduleOp = async (fn) => fn();
    const row = cyberdeck._buildModuleRow({
        id: 'ext.pinned',
        state: 'active',
        manifest: { type: 'user' },
        isCore: false,
        installKind: 'code',
        code,
        integrity,
        artifact: null,
        source: `pinned:${integrity}`,
        installed: true
    });
    const actions = row.children[2];

    actions.children[1].onclick({ stopPropagation() {} });

    assert.deepEqual(await called, {
        source: code,
        options: { id: 'ext.pinned', integrity, externalOnly: true }
    });
});

// --- Modules pane: sections, drag lifecycle, reorder, safe mode ---

function makeModuleDataTransfer() {
    return {
        types: [MODULE_MIME],
        effectAllowed: '',
        dropEffect: '',
        payloads: new Map(),
        setData(type, value) {
            this.payloads.set(type, value);
        }
    };
}

function renderModulesPane(harness) {
    const pane = harness.document.createElement('div');
    harness.document.body.appendChild(pane);
    harness.cyberdeck._renderModulesPane(pane);
    return pane;
}

function moduleRowByName(pane, id) {
    return pane.querySelectorAll('.cyb-mod-row')
        .find((row) => row.querySelector('.cyb-mod-name').textContent === id) || null;
}

test('Cyberdeck modules pane splits rows into Core, External load-order, and Disabled sections', (t) => {
    const harness = createHarness(t);
    harness.grid.modules.list = () => [
        { id: 'core.scene', state: 'active', manifest: { id: 'core.scene', type: 'core' } },
        { id: 'core.chat', state: 'disabled', manifest: { id: 'core.chat', type: 'core' } },
        { id: 'ext.active', state: 'active', manifest: { id: 'ext.active', type: 'user' } },
        { id: 'ext.flagged', state: 'active', manifest: { id: 'ext.flagged', type: 'user' } },
        { id: 'ext.parked', state: 'disabled', manifest: { id: 'ext.parked', type: 'user' } }
    ];
    harness.grid.modules.getInstalled = () => [
        { id: 'ext.active', url: '/modules/active.js' },
        { id: 'ext.flagged', url: '/modules/flagged.js' },
        { id: 'ext.skipped', url: '/modules/skipped.js' },
        { id: 'ext.dormant', url: '/modules/dormant.js' },
        { id: 'ext.parked', url: '/modules/parked.js' }
    ];
    harness.grid.modules.getDisabledIds = () => ['ext.flagged', 'ext.skipped', 'ext.parked'];

    const pane = renderModulesPane(harness);

    const idsIn = (selector) => pane.querySelector(selector)
        .querySelectorAll('.cyb-mod-row')
        .map((row) => row.querySelector('.cyb-mod-name').textContent);
    assert.deepEqual(idsIn('.cyb-mod-core'), ['core.scene'],
        'active core modules land in the Core section');
    assert.deepEqual(idsIn('.cyb-mod-externals'), ['ext.active', 'ext.flagged', 'ext.dormant'],
        'enabled externals follow the installed order; a running persist-disabled module stays here');
    assert.deepEqual(idsIn('.cyb-mod-disabled'), ['core.chat', 'ext.parked', 'ext.skipped'],
        'paused, persist-disabled, and disabled-not-loaded rows land under Disabled');

    const subFor = (id) => moduleRowByName(pane, id).querySelector('.cyb-mod-sub').textContent;
    assert.equal(subFor('core.chat'), 'paused (this session only)');
    assert.equal(subFor('ext.parked'), 'disabled — skipped at next launch');
    assert.equal(subFor('ext.skipped'), 'disabled — not loaded');
    assert.equal(subFor('ext.flagged'), 'active');

    // An ACTIVE module flagged for launch-time disable is marked in place
    // instead of appearing as a running module under Disabled.
    const flaggedBadges = moduleRowByName(pane, 'ext.flagged')
        .querySelectorAll('.cyb-mod-badge-warn')
        .map((badge) => badge.textContent);
    assert.deepEqual(flaggedBadges, ['off at launch']);
    assert.deepEqual(
        moduleRowByName(pane, 'ext.active').querySelectorAll('.cyb-mod-badge-warn'), [],
        'a plain active external carries no off-at-launch badge');

    assert.equal(pane.querySelectorAll('.cyb-mod-warnbar').length, 0,
        'no warn bar without load-order violations');
    assert.ok(pane.querySelector('.cyb-mod-disabled').listeners.has('drop'),
        'the Disabled section is wired as a drop target');
    assert.ok(pane.querySelector('.cyb-mod-externals').listeners.has('drop'),
        'the enabled-externals section is wired as a drop target');
});

test('Cyberdeck module rows drag-to-disable through the Disabled section, essentials excepted', (t) => {
    const harness = createHarness(t);
    const setEnabledCalls = [];
    harness.grid.modules.setEnabled = async (...args) => {
        setEnabledCalls.push(args);
    };
    harness.grid.modules.getInstalled = () => [{ id: 'ext.plugin', url: '/modules/plugin.js' }];

    const row = harness.cyberdeck._buildModuleRow({
        id: 'ext.plugin', state: 'active', manifest: { type: 'user', version: '1.0.0' },
        isCore: false, installKind: 'url', code: null, integrity: null, artifact: null,
        source: '/modules/plugin.js', installed: true,
        orderIndex: 0, disabledPersistent: false
    }, { section: 'external', orderable: true });

    const dataTransfer = makeModuleDataTransfer();
    row.dispatch('dragstart', { dataTransfer });

    assert.deepEqual(harness.cyberdeck._modDrag, {
        id: 'ext.plugin',
        isCore: false,
        isEssential: false,
        fromDisabled: false,
        orderable: true,
        installed: true,
        // The source element rides along so a refresh can detect a drag
        // whose source was destroyed (dragend never fires for those).
        sourceEl: row
    });
    assert.equal(dataTransfer.effectAllowed, 'copyMove');
    assert.deepEqual(JSON.parse(dataTransfer.payloads.get(MODULE_MIME)), {
        moduleId: 'ext.plugin',
        moduleType: 'user',
        source: '/modules/plugin.js',
        version: '1.0.0',
        integrity: null,
        artifact: null
    });
    assert.ok(row.classList.contains('cyb-mod-drag-source'));

    const section = harness.document.createElement('div');
    harness.cyberdeck._makeDisabledDropTarget(section);
    let prevented = 0;
    section.dispatch('drop', {
        dataTransfer,
        preventDefault: () => { prevented++; },
        stopPropagation() {}
    });
    assert.equal(prevented, 1);
    assert.deepEqual(setEnabledCalls, [['ext.plugin', false, { persist: true }]],
        'the drop persists the disable so the module is skipped at the next launch');

    // An essential module never disables persistently: the Disabled section
    // refuses the drop entirely (no preventDefault, no setEnabled).
    const essentialRow = harness.cyberdeck._buildModuleRow({
        id: 'core.storage', state: 'active', manifest: { type: 'core' },
        isCore: true, installKind: null, code: null, integrity: null, artifact: null,
        source: null, installed: false, orderIndex: null, disabledPersistent: false
    }, { section: 'core' });
    const essentialTransfer = makeModuleDataTransfer();
    essentialRow.dispatch('dragstart', { dataTransfer: essentialTransfer });
    assert.equal(harness.cyberdeck._modDrag.isEssential, true);

    let essentialPrevented = 0;
    section.dispatch('drop', {
        dataTransfer: essentialTransfer,
        preventDefault: () => { essentialPrevented++; },
        stopPropagation() {}
    });
    assert.equal(essentialPrevented, 0, 'the essential drop is not accepted');
    assert.equal(setEnabledCalls.length, 1, 'no disable was issued for the essential module');
});

test('Cyberdeck reorders the installed load order by drop midpoint and keyboard handle', (t) => {
    const harness = createHarness(t);
    const orderCalls = [];
    harness.grid.modules.getInstalled = () => [
        { id: 'ext.a', url: '/modules/a.js' },
        { id: 'ext.b', url: '/modules/b.js' },
        { id: 'ext.c', url: '/modules/c.js' }
    ];
    harness.grid.modules.setInstalledOrder = (ids) => {
        orderCalls.push(ids);
    };

    harness.cyberdeck._moveInstalledNextTo('ext.c', 'ext.a', false);
    assert.deepEqual(orderCalls, [['ext.c', 'ext.a', 'ext.b']],
        'dropping above the target inserts before it');
    harness.cyberdeck._moveInstalledNextTo('ext.a', 'ext.c', true);
    assert.deepEqual(orderCalls.at(-1), ['ext.b', 'ext.c', 'ext.a'],
        'dropping below the target inserts after it');

    // The keyboard path moves against the VISIBLE orderable sequence
    // (options.orderableIds), not raw installed indices — the installed
    // array may contain hidden disabled entries between visible rows.
    const orderableIds = ['ext.a', 'ext.b', 'ext.c'];
    const row = harness.cyberdeck._buildModuleRow({
        id: 'ext.b', state: 'active', manifest: { type: 'user' },
        isCore: false, installKind: 'url', code: null, integrity: null, artifact: null,
        source: '/modules/b.js', installed: true,
        orderIndex: 1, disabledPersistent: false
    }, { section: 'external', orderable: true, orderableIds });
    const handle = row.querySelector('.cyb-mod-handle');
    assert.equal(handle.textContent, '⠿');

    handle.dispatch('keydown', { key: 'ArrowUp', preventDefault() {}, stopPropagation() {} });
    assert.deepEqual(orderCalls.at(-1), ['ext.b', 'ext.a', 'ext.c'],
        'ArrowUp on the handle moves the row before its visible predecessor');
    assert.deepEqual(harness.cyberdeck._focusHandle, { id: 'ext.b', root: null },
        'the re-render is told to restore keyboard focus to this handle');

    const callsBefore = orderCalls.length;
    const firstRow = harness.cyberdeck._buildModuleRow({
        id: 'ext.a', state: 'active', manifest: { type: 'user' },
        isCore: false, installKind: 'url', code: null, integrity: null, artifact: null,
        source: '/modules/a.js', installed: true,
        orderIndex: 0, disabledPersistent: false
    }, { section: 'external', orderable: true, orderableIds });
    firstRow.querySelector('.cyb-mod-handle')
        .dispatch('keydown', { key: 'ArrowUp', preventDefault() {}, stopPropagation() {} });
    assert.equal(orderCalls.length, callsBefore, 'ArrowUp on the first row is a no-op');
});

test('Cyberdeck defers refreshes while a module drag is in flight and flushes on dragend', (t) => {
    const harness = createHarness(t);
    let renders = 0;
    harness.cyberdeck._render = () => { renders++; };
    const root = harness.document.createElement('div');
    root.className = 'cyb-root';
    harness.document.body.appendChild(root);

    harness.cyberdeck._modDrag = { id: 'ext.plugin', orderable: true };
    harness.cyberdeck._refreshAll();
    assert.equal(harness.scheduledRefreshes.length, 1);

    harness.scheduledRefreshes[0]();
    assert.equal(renders, 0, 'no re-render mid-drag — it would destroy the drag source');
    assert.equal(harness.cyberdeck._refreshDeferred, true);

    for (const listener of harness.document.listeners.get('dragend')) listener({});
    assert.equal(harness.cyberdeck._modDrag, null);
    assert.equal(harness.cyberdeck._refreshDeferred, false);
    assert.equal(harness.scheduledRefreshes.length, 2, 'dragend queues the deferred refresh');

    harness.scheduledRefreshes[1]();
    assert.equal(renders, 1, 'the deferred refresh re-renders once the drag is over');
});

test('Cyberdeck preserves pane scroll across same-tab live refreshes', (t) => {
    const harness = createHarness(t);
    const root = harness.document.createElement('div');
    root.className = 'cyb-root';
    root._cyb = { user: 'peer', tab: 'profile', privateTabs: false };
    root._cybRenderedTab = 'profile';
    const oldPane = harness.document.createElement('div');
    oldPane.className = 'cyb-pane';
    oldPane.scrollTop = 173;
    root.appendChild(oldPane);

    harness.cyberdeck._resolveUser = () => ({
        isSelf: false,
        key: 'peer',
        name: 'Peer',
        profile: null,
        presence: null,
        online: false
    });
    harness.cyberdeck._renderProfilePane = (pane) => {
        pane.appendChild(harness.document.createElement('div'));
    };
    harness.cyberdeck._render(root);

    const refreshedPane = root.querySelector('.cyb-pane');
    assert.notEqual(refreshedPane, oldPane);
    assert.equal(refreshedPane.scrollTop, 173,
        'profile/presence commits keep the user at the same place in the active tab');

    refreshedPane.scrollTop = 91;
    root._cybRenderedTab = 'avatar';
    harness.cyberdeck._render(root);
    assert.equal(root.querySelector('.cyb-pane').scrollTop, 0,
        'switching to a different tab starts that tab at the top');
});

test('Cyberdeck safe mode requires an explicit confirm before entering', async (t) => {
    const harness = createHarness(t);
    const menus = [];
    const notifications = [];
    const baseGet = harness.grid.modules.get;
    harness.grid.modules.get = (id) => id === 'core.ui'
        ? {
            api: {
                showContextMenu: (x, y, items) => { menus.push({ x, y, items }); },
                showNotification: (text, duration) => { notifications.push({ text, duration }); }
            }
        }
        : baseGet(id);
    let safeModeCalls = 0;
    harness.grid.modules.enterSafeMode = async () => {
        safeModeCalls++;
        return { unloaded: [], disabledPersisted: [], reenabled: [], failures: [] };
    };
    harness.grid.modules.list = () => [
        { id: 'core.scene', state: 'active', manifest: { type: 'core' } },
        { id: 'ext.plugin', state: 'active', manifest: { type: 'user' } }
    ];
    harness.grid.modules.getInstalled = () => [{ id: 'ext.plugin', url: '/modules/plugin.js' }];

    const pane = renderModulesPane(harness);
    const [safeBtn] = pane.querySelector('.cyb-mod-toolbar').children;
    assert.equal(safeBtn.textContent, '🛟 Safe mode');

    safeBtn.onclick();
    assert.equal(safeModeCalls, 0, 'clicking the toolbar button only opens the confirm menu');
    assert.equal(menus.length, 1);
    assert.equal(menus[0].items.length, 1);
    assert.equal(menus[0].items[0].icon, '⚠️');
    assert.equal(menus[0].items[0].label,
        'Safe mode: disable all 1 external module, run core only');

    await menus[0].items[0].action();
    assert.equal(safeModeCalls, 1);
    assert.deepEqual(notifications.at(-1), {
        text: 'Safe mode: 0 unloaded, 0 skipped at next launch, 0 core re-enabled',
        duration: 5000
    });
});

test('Cyberdeck surfaces load-order violations as row badges and a pane warn bar', (t) => {
    const harness = createHarness(t);
    const message = 'ext.consumer loads before its dependency ext.provider';
    harness.grid.modules.list = () => [
        { id: 'ext.consumer', state: 'active', manifest: { type: 'user' } },
        { id: 'ext.provider', state: 'active', manifest: { type: 'user' } }
    ];
    harness.grid.modules.getInstalled = () => [
        { id: 'ext.consumer', url: '/modules/consumer.js' },
        { id: 'ext.provider', url: '/modules/provider.js' }
    ];
    harness.grid.modules.checkInstalledOrder = () => [
        { id: 'ext.consumer', kind: 'dependency', message }
    ];

    const pane = renderModulesPane(harness);

    const warnbar = pane.querySelector('.cyb-mod-warnbar');
    assert.ok(warnbar, 'the pane renders a warn bar');
    assert.equal(warnbar.textContent,
        '⚠ 1 load-order issue — Auto-sort fixes ordering problems');
    assert.equal(warnbar.title, message);

    const sortBtn = pane.querySelector('.cyb-mod-toolbar').children[1];
    assert.match(sortBtn.className, /\bcyb-btn-warn\b/,
        'a fixable violation highlights the Auto-sort button');

    const badge = moduleRowByName(pane, 'ext.consumer')
        .querySelectorAll('.cyb-mod-badge')
        .find((el) => el.textContent === '⚠ order');
    assert.ok(badge, 'the violating row carries an order badge');
    assert.match(badge.className, /\bcyb-mod-badge-warn\b/,
        'an ordering violation warns; only a missing dependency escalates to error');
    assert.equal(badge.title, message);
    assert.equal(moduleRowByName(pane, 'ext.provider')
        .querySelectorAll('.cyb-mod-badge')
        .filter((el) => el.textContent === '⚠ order').length, 0,
    'clean rows carry no order badge');
});

test('Cyberdeck Walk Mode uses the live scene API and synchronizes every open copy', (t) => {
    const harness = createHarness(t);
    const info = {
        isSelf: true,
        key: 'local-user',
        name: 'Local User',
        profile: {
            publicKey: 'local-user',
            name: 'Local User',
            color: '#6366f1'
        }
    };
    const panes = [harness.document.createElement('div'), harness.document.createElement('div')];
    for (const pane of panes) {
        harness.document.body.appendChild(pane);
        harness.cyberdeck._renderAvatarPane(pane, info);
    }

    const buttons = panes.map((pane) => pane.querySelector('.cyb-walk-mode-btn'));
    assert.ok(buttons.every(Boolean));
    for (const button of buttons) {
        assert.equal(button.type, 'button');
        assert.equal(button.getAttribute('aria-pressed'), 'false');
        assert.match(button.textContent, /Walk Mode: Off/);
        assert.equal(button.disabled, false);
    }

    const hint = panes[0].querySelector('.cyb-hint');
    assert.ok(panes[0].querySelectorAll('.cyb-label')
        .some((label) => label.textContent === 'Camera & movement'));
    assert.match(hint.textContent, /Walk Mode adds gravity/i);
    assert.match(hint.textContent, /Jump\/Fly Up key once to jump/i);
    assert.match(hint.textContent, /double-press.*Walk and Fly.*Space by default/i);

    let stopped = 0;
    let prevented = 0;
    buttons[0].dispatch('keydown', {
        code: 'Space',
        key: ' ',
        stopPropagation: () => { stopped++; },
        preventDefault: () => { prevented++; }
    });
    buttons[0].dispatch('keyup', {
        code: 'Space',
        key: ' ',
        stopPropagation: () => { stopped++; },
        preventDefault: () => { prevented++; }
    });
    assert.equal(stopped, 1, 'keydown activation does not reach world Space handlers');
    assert.equal(prevented, 0, 'native keyboard click activation remains available');

    harness.replaceSceneApi();
    buttons[0].onclick();
    assert.deepEqual(harness.counts(), {
        originalToggleCalls: 0,
        replacementToggleCalls: 1
    }, 'the click resolves a hot-swapped core.scene API');
    for (const button of buttons) {
        assert.equal(button.getAttribute('aria-pressed'), 'true');
        assert.match(button.textContent, /Walk Mode: On/);
        assert.match(button.className, /\bactive\b/);
    }

    harness.grid.modules.emit('camera:walk-mode-changed', { enabled: false });
    for (const button of buttons) {
        assert.equal(button.getAttribute('aria-pressed'), 'false');
        assert.match(button.textContent, /Walk Mode: Off/);
        assert.doesNotMatch(button.className, /\bactive\b/);
    }
});

test('Cyberdeck exposes live XYZ third-person position and rotation offsets', (t) => {
    const harness = createHarness(t);
    const info = {
        isSelf: true,
        key: 'local-user',
        name: 'Local User',
        profile: {
            publicKey: 'local-user',
            name: 'Local User',
            color: '#6366f1'
        }
    };
    const pane = harness.document.createElement('div');
    harness.document.body.appendChild(pane);
    harness.cyberdeck._renderAvatarPane(pane, info);

    const inputs = pane.querySelectorAll('.cyb-third-person-offset-input');
    assert.equal(inputs.length, 6);
    const positionX = inputs.find((input) =>
        input.dataset.offsetGroup === 'position' && input.dataset.offsetAxis === 'x');
    const positionZ = inputs.find((input) =>
        input.dataset.offsetGroup === 'position' && input.dataset.offsetAxis === 'z');
    const rotationX = inputs.find((input) =>
        input.dataset.offsetGroup === 'rotation' && input.dataset.offsetAxis === 'x');
    const rotationY = inputs.find((input) =>
        input.dataset.offsetGroup === 'rotation' && input.dataset.offsetAxis === 'y');
    assert.equal(positionX.value, '0');
    assert.equal(positionZ.value, '4');
    assert.equal(rotationY.value, '0');
    assert.equal(positionZ.min, '0');
    assert.equal(positionX.getAttribute('aria-label'), 'Third person position X offset');
    assert.equal(rotationY.getAttribute('aria-label'), 'Third person rotation Y offset');
    const cameraHint = pane.querySelectorAll('.cyb-hint').find((element) =>
        element.textContent.includes('Position X and Y are measured'));
    assert.match(cameraHint?.textContent || '',
        /Position X and Y are measured from the active viewing origin \(disc center in Fly Mode, eye height in Walk Mode\); their reset value is 0/);

    positionX.value = '2.5';
    positionX.dispatch('input');
    positionX.dispatch('change');
    rotationY.value = '-15';
    rotationY.dispatch('change');
    rotationX.value = '18';
    rotationX.dispatch('input');
    rotationX.dispatch('keydown', { key: 'Enter' });
    assert.deepEqual(harness.getThirdPersonOffsetCalls().slice(0, 3), [
        {
            group: 'position',
            value: { x: 2.5, y: 1.7, z: 4 },
            options: { persist: false }
        },
        {
            group: 'position',
            value: { x: 2.5, y: 1.7, z: 4 },
            options: { persist: true }
        },
        {
            group: 'rotation',
            value: { x: 0, y: -15, z: 0 },
            options: { persist: true }
        }
    ]);
    assert.deepEqual(harness.getThirdPersonOffsetCalls().slice(3, 5), [
        {
            group: 'rotation',
            value: { x: 18, y: -15, z: 0 },
            options: { persist: false }
        },
        {
            group: 'rotation',
            value: { x: 18, y: -15, z: 0 },
            options: { persist: true }
        }
    ], 'Enter persists a previewed offset through the input blur boundary');

    harness.grid.modules.emit('camera:third-person-offsets-changed', {
        position: { x: 8, y: 9, z: 10 },
        rotation: { x: 11, y: 12, z: 13 }
    });
    assert.equal(positionX.value, '8');
    assert.equal(positionZ.value, '10');
    assert.equal(rotationY.value, '12');

    pane.querySelector('.cyb-third-person-offset-header').querySelector('button').onclick();
    assert.equal(harness.getThirdPersonOffsetCalls().at(-1).group, 'reset');
    assert.equal(positionZ.value, '4');
    assert.equal(rotationY.value, '0');
});

test('Cyberdeck avatar picker previews alpha live and persists only at gesture boundaries', (t) => {
    const harness = createHarness(t);
    const commits = [];
    harness.cyberdeck._commit = (fields) => commits.push(fields);
    const info = {
        isSelf: true,
        key: 'local-user',
        name: 'Local User',
        profile: {
            publicKey: 'local-user',
            name: 'Local User',
            color: '#33669980'
        }
    };
    const pane = harness.document.createElement('div');
    harness.document.body.appendChild(pane);
    harness.cyberdeck._renderAvatarPane(pane, info);

    const picker = pane.querySelector('.cyb-color-picker');
    const alpha = pane.querySelector('.cyb-color-alpha');
    const alphaNumber = pane.querySelector('.cyb-color-alpha-number');
    assert.equal(picker.value, '#336699');
    assert.equal(picker.getAttribute('aria-label'), 'Avatar identity glow color');
    assert.equal(alpha.value, '50');
    assert.equal(alphaNumber.value, '50');
    assert.equal(alpha.getAttribute('aria-label'), 'Avatar color alpha percent');
    assert.match(pane.querySelector('.cyb-avatar').innerHTML, /#33669980/);

    alpha.value = '25';
    alpha.dispatch('input');
    assert.equal(alphaNumber.value, '25');
    assert.deepEqual(commits, [], 'slider previews do not persist on every input tick');
    alpha.dispatch('change');
    assert.deepEqual(commits, [{ color: '#33669940' }]);

    picker.value = '#ff0000';
    picker.dispatch('input');
    assert.equal(commits.length, 1, 'native picker previews without persistence churn');
    picker.dispatch('change');
    assert.deepEqual(commits.at(-1), { color: '#ff000040' });

    alphaNumber.value = '200';
    alphaNumber.dispatch('change');
    assert.equal(alphaNumber.value, '100');
    assert.deepEqual(commits.at(-1), { color: '#ff0000' });
});

test('avatar disc controls compose shell, glow, marker, detail, and motion at commit boundaries', (t) => {
    const harness = createHarness(t);
    const commits = [];
    harness.cyberdeck._commit = (value) => commits.push(value);
    const pane = harness.document.createElement('div');
    harness.cyberdeck._renderAvatarPane(pane, {
        isSelf: true,
        name: 'Local User',
        profile: {
            name: 'Local User',
            publicKey: '04abc123',
            color: '#336699',
            avatarDisc: {
                style: 'data',
                body: '#112233',
                accent: '#00ffaa',
                marker: '#ff00ff',
                detail: 44,
                motion: 12
            }
        }
    });

    assert.deepEqual(
        pane.querySelectorAll('.cyb-disc-pattern').map((button) => button.dataset.discStyle),
        ['classic', 'data', 'relay', 'orbit']
    );
    assert.equal(pane.querySelector('.cyb-avatar').dataset.discStyle, 'data');

    const orbit = pane.querySelectorAll('.cyb-disc-pattern')[3];
    orbit.onclick();
    assert.deepEqual(commits.at(-1), {
        avatarDisc: {
            style: 'orbit',
            body: '#112233',
            accent: '#00ffaa',
            marker: '#ff00ff',
            detail: 62,
            motion: 58
        }
    });
    assert.equal(pane.querySelector('.cyb-avatar').dataset.discStyle, 'orbit');

    const body = pane.querySelector('.cyb-disc-body');
    assert.equal(body.value, '#112233');
    assert.equal(body.getAttribute('aria-label'), 'Avatar disc shell color');
    assert.equal(body.parentNode.querySelector('output').textContent, '#112233');
    body.value = '#445566';
    body.dispatch('input');
    assert.equal(body.parentNode.querySelector('output').textContent, '#445566');
    assert.equal(commits.length, 1, 'body drags only repaint the preview');
    body.dispatch('change');
    assert.equal(commits.at(-1).avatarDisc.body, '#445566');

    const accent = pane.querySelector('.cyb-disc-accent');
    assert.equal(accent.getAttribute('aria-label'), 'Avatar disc secondary glow color');
    accent.value = '#ff8800';
    accent.dispatch('input');
    assert.equal(commits.length, 2, 'accent drags only repaint the preview');
    accent.dispatch('change');
    assert.equal(commits.at(-1).avatarDisc.accent, '#ff8800');

    const marker = pane.querySelector('.cyb-disc-marker');
    assert.equal(marker.getAttribute('aria-label'), 'Avatar disc forward marker color');
    marker.value = '#abcdef';
    marker.dispatch('input');
    assert.equal(commits.length, 3, 'marker drags only repaint the preview');
    assert.match(pane.querySelector('.cyb-avatar').innerHTML, /#abcdef/);
    marker.dispatch('change');
    assert.equal(commits.at(-1).avatarDisc.marker, '#abcdef');

    const detail = pane.querySelector('.cyb-disc-detail').querySelector('input');
    detail.value = '91';
    detail.dispatch('input');
    assert.equal(commits.length, 4, 'detail drags only repaint the preview');
    detail.dispatch('change');
    assert.equal(commits.at(-1).avatarDisc.detail, 91);

    const motion = pane.querySelector('.cyb-disc-motion').querySelector('input');
    motion.value = '0';
    motion.dispatch('input');
    motion.dispatch('change');
    assert.equal(commits.at(-1).avatarDisc.motion, 0);

    assert.match(pane.querySelector('.cyb-disc-default-copy').textContent,
        /Default: Relay .* graphite shell #252936 .* secondary derived from Identity glow .* forward marker matches Identity glow/);
    const reset = pane.querySelector('.cyb-disc-reset');
    assert.equal(reset.textContent, '↺ Reset disc signature');
    assert.match(reset.title, /76% detail, and 34% motion/);
});

test('avatar disc schema normalizes untrusted profile and presence values', () => {
    assert.deepEqual(normalizeAvatarDisc({
        style: 'unknown',
        body: 'not-a-color',
        accent: 'javascript:bad',
        marker: 'transparent',
        detail: 999,
        motion: -12
    }, '#336699'), {
        style: 'relay',
        body: '#252936',
        accent: '#a6c489',
        marker: '#336699',
        detail: 100,
        motion: 0
    });
});

test('first-person removal preserves the authored disc body on third-person respawn', async () => {
    const spawned = [];
    const removed = [];
    const entities = {
        api: {
            async spawn(type, data) {
                spawned.push({ type, data: structuredClone(data) });
                return { id: data.id, mesh: new THREE.Group() };
            },
            remove(id) {
                removed.push(id);
            }
        }
    };
    const scene = {
        api: {
            getCameraMode: () => 'third',
            getPlayerPose: () => ({
                position: { x: 1, y: 2, z: 3 },
                rotation: { y: 0.4 }
            })
        }
    };
    const manager = new PresenceManager({
        modules: {
            get: (id) => id === 'core.entities' ? entities
                : id === 'core.scene' ? scene : null
        }
    });
    manager.localPresence = {
        userId: 'local',
        publicKey: '04local',
        name: 'Local',
        color: '#336699',
        avatarDisc: normalizeAvatarDisc({
            style: 'data',
            body: '#123456',
            accent: '#00ffaa',
            detail: 44,
            motion: 12
        }, '#336699')
    };

    await manager._ensureSelfAvatar();
    manager._removeSelfAvatar();
    await manager._ensureSelfAvatar();

    assert.equal(removed.length, 1);
    assert.equal(spawned.length, 2);
    assert.equal(spawned[0].data.avatarDisc.body, '#123456');
    assert.deepEqual(spawned[1].data.avatarDisc, spawned[0].data.avatarDisc);
});

test('presence broadcasts and remote avatars keep one normalized disc palette', async (t) => {
    const previousDocument = globalThis.document;
    const document = new FakeDocument();
    globalThis.document = document;
    t.after(() => {
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    });

    let broadcast = null;
    const authoredDisc = normalizeAvatarDisc({
        style: 'relay',
        body: '#123456',
        accent: '#00ffaa',
        marker: '#ff00ff',
        detail: 76,
        motion: 34
    }, '#aa2244');
    const sender = new PresenceManager({
        modules: {
            get: (id) => id === 'core.network' ? {
                api: {
                    getConnectionStatus: () => 'connected',
                    broadcast: (message) => { broadcast = structuredClone(message); }
                }
            } : null
        }
    });
    sender.localPresence = {
        publicKey: '04sender',
        userId: 'sender',
        name: 'Sender',
        color: '#aa2244',
        avatarDisc: authoredDisc,
        availability: 'online',
        position: { x: 1, y: 0.3, z: 2 },
        rotation: { y: 0 },
        gaze: {},
        speaking: false,
        audioLevel: 0
    };
    sender._updateLocalPositionFromCamera = () => {};
    sender._getLayerListSnapshot = () => [];
    sender._broadcastPresence();
    assert.deepEqual(broadcast.payload.avatarDisc, authoredDisc);

    const receiverGrid = {
        modules: {
            get: (id) => id === 'core.entities' ? {
                api: {
                    async spawn(type, data) {
                        const avatar = new AvatarEntity(data.id, type, data, receiverGrid);
                        await avatar.onCreate();
                        avatar.applyStoredAppearance();
                        return avatar;
                    }
                }
            } : id === 'core.users' ? {
                api: {
                    getCurrentUser: () => ({ publicKey: '04receiver' }),
                    getRemoteUser: () => null,
                    getRemoteUsers: () => []
                }
            } : id === 'core.network' ? {
                manager: { blockedPeers: new Set() }
            } : null
        }
    };
    const receiver = new PresenceManager(receiverGrid);
    await receiver._spawnAvatar(broadcast.payload);
    const remoteAvatar = receiver.avatarEntities.get('04sender');
    assert.equal(remoteAvatar.discBody.material.color.getHex(), 0x123456);
    const remoteAccent = [];
    remoteAvatar._discVisuals.traverse((object) => {
        if (object.material?.userData?.avatarDiscRole === 'accent') {
            remoteAccent.push(object.material.color.getHex());
        }
    });
    assert.ok(remoteAccent.length > 0);
    assert.ok(remoteAccent.every((hex) => hex === 0x00ffaa));
    assert.equal(remoteAvatar.notch.material.color.getHex(), 0xff00ff);

    const updatedPresence = {
        ...broadcast.payload,
        avatarDisc: {
            ...authoredDisc,
            style: 'orbit',
            body: '#654321',
            accent: '#ff8800',
            marker: '#abcdef'
        }
    };
    receiver.remotePresences.set('04sender', updatedPresence);
    receiver._updateAvatar('04sender', updatedPresence);
    assert.equal(remoteAvatar.data.avatarDisc.style, 'orbit');
    assert.equal(remoteAvatar.discBody.material.color.getHex(), 0x654321);
    const updatedAccent = [];
    remoteAvatar._discVisuals.traverse((object) => {
        if (object.material?.userData?.avatarDiscRole === 'accent') {
            updatedAccent.push(object.material.color.getHex());
        }
    });
    assert.ok(updatedAccent.every((hex) => hex === 0xff8800));
    assert.equal(remoteAvatar.notch.material.color.getHex(), 0xabcdef);

    receiver._handlePresenceUpdate({
        ...updatedPresence,
        avatarDisc: {
            style: 'data',
            body: 'invalid',
            accent: '#3366ff',
            marker: 'invalid',
            detail: 52,
            motion: 18
        }
    }, 'peer-sender');
    assert.equal(receiver.remotePresences.get('04sender').avatarDisc.body, '#252936',
        'the receiver stores the same normalized fallback that it renders');
    assert.equal(receiver.remotePresences.get('04sender').avatarDisc.marker, '#aa2244');
    assert.equal(remoteAvatar.discBody.material.color.getHex(), 0x252936);
});

test('Cyberdeck profile security section exposes password rotation and encrypted backup', (t) => {
    const harness = createHarness(t);
    harness.grid.profileManager = {
        changePassword: async () => true,
        exportCurrentProfile: async () => ({
            profile: { name: 'Local User' },
            vault: { ciphertext: 'encrypted' }
        })
    };

    const section = harness.cyberdeck._buildSecuritySection();
    const buttons = section.querySelectorAll('button').map((button) => button.textContent);
    assert.deepEqual(buttons, [
        'Change password',
        'Export encrypted backup',
        'Update password'
    ]);
    assert.match(section.querySelector('.cyb-security-copy').textContent, /private identity key/i);
    assert.match(section.querySelector('.cyb-security-copy').textContent, /not worlds, messages, or files/i);
    assert.equal(section.querySelector('.cyb-password-form').hidden, true);
});

test('Cyberdeck guest security section offers an in-place profile upgrade', (t) => {
    const harness = createHarness(t);
    harness.grid.profileManager = {
        getSession: () => ({ isGuest: true }),
        upgradeGuestProfile: async () => true
    };

    const section = harness.cyberdeck._buildSecuritySection();
    assert.deepEqual(
        section.querySelectorAll('button').map((button) => button.textContent),
        ['Turn Guest into Full Profile', 'Upgrade Profile']
    );
    assert.match(section.querySelector('.cyb-security-copy').textContent, /same identity/i);
    assert.match(section.querySelector('.cyb-security-copy').textContent, /worlds, messages, and inventory/i);
    assert.equal(section.querySelector('.cyb-password-form').hidden, true);
});

test('Escape menu exposes switch, create, and lock profile actions', async (t) => {
    const harness = createHarness(t);
    const exits = [];
    harness.grid.profileManager = {
        getSession: () => ({ profile: { name: 'Local User' } }),
        exitSession: async (action) => exits.push(action)
    };
    const menu = new MainMenu(harness.grid);
    const section = menu._createProfileSessionPanel();

    assert.equal(section.querySelector('.mm-profile-name').textContent, 'Local User');
    assert.deepEqual(
        section.querySelectorAll('button').map((button) => button.textContent),
        ['Switch Profile', 'Make New Profile', 'Lock Profile']
    );
    await menu._handleProfileAction('create');
    assert.deepEqual(exits, ['create']);
});

test('Escape menu refreshes its guest protection label after profile upgrade', (t) => {
    const harness = createHarness(t);
    let session = { isGuest: true, profile: { name: 'Guest' } };
    harness.grid.profileManager = { getSession: () => session };
    const menu = new MainMenu(harness.grid);
    menu.container = harness.document.createElement('div');
    menu.container.appendChild(menu._createProfileSessionPanel());

    assert.equal(menu.container.querySelector('.mm-profile-label').textContent, 'Active guest · no password');
    session = { isGuest: false, profile: { name: 'Guest' } };
    menu._syncProfileName();
    assert.equal(menu.container.querySelector('.mm-profile-label').textContent, 'Active profile');
});

test('AvatarEntity multiplies authored alpha through live, away, speaking, and border states', async (t) => {
    const previousDocument = globalThis.document;
    const document = new FakeDocument();
    globalThis.document = document;
    t.after(() => {
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    });

    const avatar = new AvatarEntity('avatar-alpha', 'core:avatar', {
        name: 'Alpha',
        color: '#33669980'
    }, { modules: { get: () => null } });
    await avatar.onCreate();

    const initialAlpha = 128 / 255;
    assert.equal(avatar.discGroup.position.y, AVATAR_DISC_CENTER_HEIGHT,
        'the disc starts at the shared stable camera-orbit target');
    assert.equal(avatar.data.color, '#33669980');
    assert.equal(avatar.data.avatarDisc.style, 'relay');
    assert.equal(avatar.data.avatarDisc.body, '#252936');
    assert.equal(avatar.discBody.geometry.type, 'CylinderGeometry');
    assert.equal(avatar.discBody.geometry.parameters.openEnded, true,
        'the physical shell has no solid cap that can hide the signature from below');
    assert.equal(avatar.discBody.castShadow, true,
        'the physical shell casts onto the world');
    assert.equal(avatar.disc.castShadow, true,
        'the open shell face completes the overhead shadow silhouette');
    assert.equal(avatar.discRim.castShadow, false);
    assert.equal(avatar.ring.castShadow, false,
        'decorative identity tracks do not multiply the avatar shadow');
    assert.equal(avatar.notch.castShadow, false);
    assert.ok(avatar._discBackFace,
        'the complete signature is mirrored onto the underside');
    assert.equal(avatar._discBackFace.rotation.y, Math.PI,
        'the complete underside signature receives the requested half-turn');
    const undersideRoles = new Set();
    let undersideMarker = null;
    avatar._discBackFace.traverse((object) => {
        const role = object.material?.userData?.avatarDiscRole;
        if (role) undersideRoles.add(role);
        if (role === 'direction') undersideMarker = object;
    });
    assert.deepEqual([...undersideRoles].sort(),
        ['accent', 'body', 'direction', 'glass', 'primary']);
    avatar._discVisuals.updateMatrixWorld(true);
    const frontMarkerPosition = avatar.notch.getWorldPosition(new THREE.Vector3());
    const undersideMarkerPosition = undersideMarker.getWorldPosition(new THREE.Vector3());
    assert.ok(Math.abs(frontMarkerPosition.z - undersideMarkerPosition.z) < 1e-9,
        'the underside half-turn keeps its dot on the same physical forward edge');
    assert.ok(Math.abs(frontMarkerPosition.x - undersideMarkerPosition.x) < 1e-9);
    assert.equal(avatar.discBody.material.color.getHex(), 0x252936);
    assert.equal(avatar.discBody.material.type, 'MeshStandardMaterial');
    assert.equal(avatar.discBody.material.metalness, 0.18);
    assert.equal(avatar.discBody.material.roughness, 0.72);
    assert.equal(avatar.discBody.material.envMapIntensity, 0.25,
        'the shell keeps scene lighting with a restrained reflection');
    assert.equal(avatar.ring.material.color.getHex(), 0x336699);
    assert.equal(avatar.notch.material.color.getHex(), 0x336699);
    avatar.applyStoredAppearance();
    assert.equal(avatar.discBody.material.color.getHex(), 0x252936,
        'the generic post-spawn appearance pass must not tint the body');
    assert.equal(avatar.ring.material.color.getHex(), 0x336699,
        'the post-spawn appearance pass keeps the primary identity track');
    assert.ok(Math.abs(avatar.ring.material.opacity - 0.9 * initialAlpha) < 1e-9);
    assert.ok(Math.abs(avatar.notch.material.opacity - initialAlpha) < 1e-9);
    assert.ok(Math.abs(avatar.gazeRay.material.opacity - 0.6 * initialAlpha) < 1e-9);

    avatar.setAwayState(true);
    assert.ok(Math.abs(avatar.ring.material.opacity - 0.4 * initialAlpha) < 1e-9);

    avatar.videoBorder = new THREE.Mesh(
        new THREE.RingGeometry(0.12, 0.14, 8),
        new THREE.MeshBasicMaterial({ color: '#ffffff' })
    );
    avatar.setColor('#ff000040');
    const nextAlpha = 64 / 255;
    assert.equal(avatar.data.color, '#ff000040');
    assert.equal(avatar.data.avatarDisc.accent, '#6b6bff',
        'legacy profiles keep an identity-derived accent when their primary color changes');
    assert.equal(avatar.ring.material.color.getHex(), 0xff0000);
    assert.equal(avatar.notch.material.color.getHex(), 0xff0000,
        'an unauthored marker continues to follow the Identity glow');
    assert.ok(Math.abs(avatar.ring.material.opacity - 0.4 * nextAlpha) < 1e-9);
    assert.ok(Math.abs(avatar.notch.material.opacity - nextAlpha) < 1e-9);
    assert.ok(Math.abs(avatar.videoBorder.material.opacity - nextAlpha) < 1e-9);
    assert.equal(avatar.videoBorder.material.transparent, true);

    avatar.speakingAnimTime = 0;
    avatar.animateSpeakingRings();
    assert.ok(Math.abs(
        avatar.speakingRings.children[0].material.opacity - 0.6 * nextAlpha
    ) < 1e-9);

    avatar.setAwayState(false);
    assert.ok(Math.abs(avatar.ring.material.opacity - 0.9 * nextAlpha) < 1e-9);

    avatar.setPresence({
        position: { x: 4, y: 2, z: -3 },
        rotation: { y: Math.PI / 3 },
        avatarDisc: {
            style: 'orbit',
            body: '#123456',
            accent: '#00ffaa',
            marker: '#ff00ff',
            detail: 68,
            motion: 100
        }
    }, { immediate: true });
    assert.deepEqual(avatar.position.toArray(), [4, 2, -3]);
    assert.deepEqual(avatar.targetPosition.toArray(), [4, 2, -3]);
    assert.deepEqual(avatar.mesh.position.toArray(), [4, 2, -3]);
    assert.equal(avatar.discGroup.rotation.y, Math.PI / 3);
    assert.equal(avatar.data.avatarDisc.style, 'orbit');
    assert.equal(avatar.data.avatarDisc.body, '#123456');
    assert.equal(avatar.discBody.material.color.getHex(), 0x123456);
    assert.equal(avatar.notch.material.color.getHex(), 0xff00ff);
    avatar.applyStoredAppearance();
    assert.equal(avatar.discBody.material.color.getHex(), 0x123456,
        'camera-mode respawns preserve the independently authored body');
    const authoredAccentMaterial = [];
    avatar._discVisuals.traverse((object) => {
        if (object.material?.userData?.avatarDiscRole === 'accent') {
            authoredAccentMaterial.push(object.material);
        }
    });
    assert.equal(authoredAccentMaterial[0].color.getHex(), 0x00ffaa,
        'camera-mode respawns preserve the independently authored accent');
    avatar.setColor('#00ff00');
    assert.equal(avatar.data.avatarDisc.accent, '#00ffaa',
        'an explicitly authored accent stays independent from the primary color');
    assert.equal(avatar.notch.material.color.getHex(), 0xff00ff,
        'an explicitly authored forward marker stays independent from Identity glow');
    let animatedLayer = null;
    avatar._discFaceVisuals.traverse((child) => {
        if (!animatedLayer && child.userData.avatarDiscRotation) animatedLayer = child;
    });
    const beforeRotation = animatedLayer.rotation.y;
    avatar.onUpdate(0.5);
    assert.notEqual(avatar.discGroup.position.y, AVATAR_DISC_CENTER_HEIGHT,
        'hover animation remains a visual child offset, not the camera anchor');
    assert.ok(Math.abs(
        avatar.discGroup.position.y - AVATAR_DISC_CENTER_HEIGHT
    ) <= 0.02);
    assert.notEqual(animatedLayer.rotation.y, beforeRotation,
        'authored motion rotates only the patterned data layer');

    avatar.setAvatarDisc({
        style: 'orbit',
        body: '#123456',
        accent: '#00ffaa',
        marker: '#ff00ff',
        detail: 68,
        motion: 0
    });
    assert.equal(avatar.discBody.castShadow, true,
        'live appearance rebuilds preserve physical shadow casting');
    assert.equal(avatar.disc.castShadow, true);
    assert.equal(avatar.ring.castShadow, false);
    assert.equal(avatar.notch.castShadow, false);
    let frozenLayer = null;
    avatar._discFaceVisuals.traverse((child) => {
        if (!frozenLayer && child.userData.avatarDiscRotation) frozenLayer = child;
    });
    const frozenRotation = frozenLayer.rotation.y;
    avatar.onUpdate(0.5);
    assert.equal(frozenLayer.rotation.y, frozenRotation,
        'motion zero leaves the authored disc completely still');
});

test('local self avatar stays non-pickable after a live disc rebuild', async (t) => {
    const previousDocument = globalThis.document;
    const document = new FakeDocument();
    globalThis.document = document;
    t.after(() => {
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    });

    const avatar = new AvatarEntity('avatar-local-self', 'core:avatar', {
        name: 'Local',
        color: '#336699',
        localUser: true
    }, { modules: { get: () => null } });
    await avatar.onCreate();

    // EntityManager applies its generic tags after onCreate; PresenceManager
    // then disables picking for the local camera-rig avatar.
    avatar.mesh.traverse((object) => {
        if (object.isMesh) object.userData.entityId = avatar.id;
    });
    avatar.setRaycastEnabled(false);
    const findTaggedObject = () => {
        let taggedObject = null;
        avatar.mesh.traverse((object) => {
            if (object.userData?.entityId) taggedObject = object;
        });
        return taggedObject;
    };
    assert.equal(findTaggedObject(), null);

    avatar.setPresence({
        avatarDisc: {
            style: 'orbit',
            body: '#123456',
            accent: '#00ffaa',
            marker: '#ff00ff',
            detail: 68,
            motion: 20
        }
    });

    assert.equal(findTaggedObject(), null,
        'pattern changes do not make the local avatar intercept world raycasts');
});
