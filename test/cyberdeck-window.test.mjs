import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { CyberdeckWindow } from '../src/modules/core/ui/CyberdeckWindow.js';
import { MainMenu } from '../src/modules/core/ui/MainMenu.js';
import { AvatarEntity } from '../src/modules/core/presence/entities/AvatarEntity.js';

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
        this.id = '';
        this.textContent = '';
        this.value = '';
        this.type = '';
        this.title = '';
        this.disabled = false;
        this.hidden = false;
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
        if (selector.startsWith('.')) {
            return this.className.split(/\s+/).includes(selector.slice(1));
        }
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
            }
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
            get: (id) => id === 'core.storage' ? {
                api: {
                    get: () => [{
                        id: 'ext.pinned', kind: 'code', code, integrity,
                        artifact: { hash: 'b'.repeat(64) }
                    }]
                }
            } : null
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
        installed: true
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
    assert.equal(picker.getAttribute('aria-label'), 'Avatar color');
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
    assert.equal(avatar.data.color, '#33669980');
    assert.equal(avatar.ring.material.color.getHex(), 0x336699);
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
    assert.equal(avatar.ring.material.color.getHex(), 0xff0000);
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
        rotation: { y: Math.PI / 3 }
    }, { immediate: true });
    assert.deepEqual(avatar.position.toArray(), [4, 2, -3]);
    assert.deepEqual(avatar.targetPosition.toArray(), [4, 2, -3]);
    assert.deepEqual(avatar.mesh.position.toArray(), [4, 2, -3]);
    assert.equal(avatar.discGroup.rotation.y, Math.PI / 3);
});
