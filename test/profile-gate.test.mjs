import assert from 'node:assert/strict';
import test from 'node:test';

import {
    GRID_AUTHOR,
    GRID_PRODUCT_NAME,
    GRID_VERSION
} from '../src/core/appInfo.js';
import { ProfileGate } from '../src/profiles/ProfileGate.js';

function makeGate() {
    return new ProfileGate(null, {});
}

// Just enough DOM for the gate: it builds elements, nests them, and swaps the
// panel's children. Nothing here needs layout or real events.
class FakeElement {
    constructor(tagName) {
        this.tagName = tagName;
        this.children = [];
        this.parentElement = null;
        this.attributes = new Map();
        this.listeners = new Map();
        this.className = '';
        this.textContent = '';
        this.style = { display: '', setProperty() {} };
        this.classList = {
            add: (...names) => {
                const classes = new Set(this.className.split(' ').filter(Boolean));
                for (const name of names) classes.add(name);
                this.className = [...classes].join(' ');
            },
            remove: (...names) => {
                const classes = this.className.split(' ').filter(Boolean);
                this.className = classes.filter((name) => !names.includes(name)).join(' ');
            },
            contains: (name) => this.className.split(' ').includes(name)
        };
    }

    appendChild(child) {
        child.parentElement?.removeChild?.(child);
        child.parentElement = this;
        this.children.push(child);
        return child;
    }

    append(...nodes) {
        for (const node of nodes) {
            if (typeof node === 'string') this.textContent += node;
            else this.appendChild(node);
        }
    }

    replaceChildren(...nodes) {
        for (const child of this.children) child.parentElement = null;
        this.children = [];
        this.append(...nodes);
    }

    removeChild(child) {
        const index = this.children.indexOf(child);
        if (index >= 0) this.children.splice(index, 1);
        child.parentElement = null;
    }

    remove() {
        this.parentElement?.removeChild(this);
    }

    setAttribute(name, value) { this.attributes.set(name, String(value)); }
    getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
    addEventListener(type, listener) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type).add(listener);
    }

    focus() {}

    *walk() {
        for (const child of this.children) {
            yield child;
            yield* child.walk();
        }
    }
}

class FakeDocument {
    constructor() {
        this.head = new FakeElement('head');
        this.body = new FakeElement('body');
    }

    createElement(tagName) { return new FakeElement(tagName); }

    getElementById(id) {
        for (const node of [...this.head.walk(), ...this.body.walk()]) {
            if (node.id === id) return node;
        }
        return null;
    }
}

function findNode(document, predicate) {
    for (const node of document.body.walk()) {
        if (predicate(node)) return node;
    }
    return null;
}

function makeProfile(id, name) {
    return {
        id,
        name,
        color: '#6366f1',
        publicKey: `04${id.repeat(4)}`,
        lastUsed: Date.now(),
        guest: false
    };
}

function makeManagerStub({
    profiles = [],
    lastUsedId = null,
    stored = {},
    pending = null,
    legacyProfile = null
} = {}) {
    return {
        pending,
        reads: [],
        getProfiles: () => profiles.map((profile) => ({ ...profile })),
        getLegacyProfile: () => legacyProfile,
        getLastUsedProfileId: () => lastUsedId,
        trySessionTimedUnlock: async () => null,
        getPendingDiscoverable() { return this.pending; },
        setPendingDiscoverable(value) {
            this.pending = value === null ? null : value === true;
            return this.pending;
        },
        // Mirrors ProfileManager: nothing is stored for a profile that does not
        // exist yet, and only the legacy view reads the unprefixed document.
        async readStartupDiscoverable({ profileId = null, legacy = false } = {}) {
            this.reads.push(profileId ?? (legacy ? 'legacy' : null));
            if (!profileId && !legacy) return null;
            const saved = stored[profileId ?? 'legacy'];
            return saved === undefined ? null : saved;
        }
    };
}

// The switch repaints from an awaited read, two microtasks past the render.
async function settle() {
    for (let i = 0; i < 4; i++) await Promise.resolve();
}

function switchState(gate) {
    return {
        on: gate.discoverSwitch.getAttribute('aria-checked') === 'true',
        className: gate.discoverSwitch.className
    };
}

function makeButton(label) {
    return { textContent: label, disabled: false, isConnected: true };
}

async function withinMs(promise, ms, label) {
    let timer;
    const guard = new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} did not settle within ${ms}ms`)), ms);
    });
    try {
        return await Promise.race([promise, guard]);
    } finally {
        clearTimeout(timer);
    }
}

test('profile actions do not hang when requestAnimationFrame never fires (hidden tab)', async () => {
    const rafCallbacks = [];
    globalThis.requestAnimationFrame = (callback) => {
        rafCallbacks.push(callback);
        return rafCallbacks.length;
    };
    try {
        const gate = makeGate();
        const button = makeButton('Unlock Profile');
        const status = { textContent: 'stale error' };
        let ran = false;

        const pending = gate._run(button, status, 'Unlocking…', async () => { ran = true; });
        assert.equal(button.disabled, true);
        assert.equal(button.textContent, 'Unlocking…');
        assert.equal(status.textContent, '');

        await withinMs(pending, 2000, 'profile action');
        assert.equal(ran, true);
        assert.equal(rafCallbacks.length, 1);
        assert.equal(button.disabled, false);
        assert.equal(button.textContent, 'Unlock Profile');
        assert.equal(gate._busy, false);
    } finally {
        delete globalThis.requestAnimationFrame;
    }
});

test('_nextPaint resolves from the animation frame without waiting for the timeout', async () => {
    globalThis.requestAnimationFrame = (callback) => {
        setTimeout(callback, 0);
        return 1;
    };
    try {
        await withinMs(makeGate()._nextPaint(5000), 2000, '_nextPaint');
    } finally {
        delete globalThis.requestAnimationFrame;
    }
});

test('profile actions complete and surface errors without a requestAnimationFrame global', async () => {
    assert.equal(globalThis.requestAnimationFrame, undefined);
    const gate = makeGate();
    const button = makeButton('Unlock Profile');
    const status = { textContent: '' };

    await withinMs(gate._run(button, status, 'Unlocking…', async () => {
        throw new Error('Wrong password');
    }), 2000, 'profile action');

    assert.equal(status.textContent, 'Wrong password');
    assert.equal(button.disabled, false);
    assert.equal(button.textContent, 'Unlock Profile');
    assert.equal(gate._busy, false);
});

test('the profile picker footer identifies the version and maker', async () => {
    const document = new FakeDocument();
    const gate = new ProfileGate(makeManagerStub(), document);

    gate.open({});
    await settle();

    const about = findNode(document, (node) => node.className === 'profile-about');
    assert.ok(about);
    assert.equal(GRID_PRODUCT_NAME, 'Grid Zero');
    assert.equal(about.textContent,
        `${GRID_PRODUCT_NAME} ${GRID_VERSION} · Made by ${GRID_AUTHOR}`);
    assert.equal(findNode(document, (node) => node.className === 'profile-brand').textContent,
        'GRID ZERO');
});

test('profile inputs keep the keyboard from magnifying the app viewport at any width', () => {
    const document = new FakeDocument();
    const gate = new ProfileGate(makeManagerStub(), document);

    gate._injectStyles();

    const styles = document.getElementById('grid-profile-gate-styles')?.textContent || '';
    const inputRuleStart = styles.indexOf('.profile-field input {');
    const inputRuleEnd = styles.indexOf('}', inputRuleStart);
    const mobileRulesStart = styles.indexOf('@media (max-width:600px)');
    assert.ok(inputRuleStart >= 0 && inputRuleStart < mobileRulesStart);
    assert.match(styles.slice(inputRuleStart, inputRuleEnd), /font:16px inherit/);
});

test('the corner switch follows the profile each view would open', async () => {
    const document = new FakeDocument();
    const alex = makeProfile('aaaaaaaa', 'Alex');
    const hidden = makeProfile('bbbbbbbb', 'Hidden');
    const manager = makeManagerStub({
        profiles: [alex, hidden],
        lastUsedId: alex.id,
        stored: { [alex.id]: true, [hidden.id]: false }
    });
    const gate = new ProfileGate(manager, document);

    gate.open({});
    await settle();
    assert.equal(switchState(gate).on, true);
    assert.equal(manager.reads.at(-1), alex.id);

    const card = findNode(document, (node) =>
        node.getAttribute('aria-label') === 'Unlock Hidden');
    card.onclick();
    await settle();

    // Untouched, the switch reports what that profile actually saved, and
    // nothing is staged for the session.
    assert.equal(switchState(gate).on, false);
    assert.equal(switchState(gate).className, 'profile-discover-switch');
    assert.equal(manager.pending, null);
});

test('touching the switch stages the choice and stops following the selection', async () => {
    const document = new FakeDocument();
    const alex = makeProfile('aaaaaaaa', 'Alex');
    const hidden = makeProfile('bbbbbbbb', 'Hidden');
    const manager = makeManagerStub({
        profiles: [alex, hidden],
        lastUsedId: alex.id,
        stored: { [alex.id]: true, [hidden.id]: false }
    });
    const gate = new ProfileGate(manager, document);

    gate.open({});
    await settle();
    gate.discoverSwitch.onclick();
    assert.equal(manager.pending, false);
    assert.equal(switchState(gate).on, false);

    // A profile whose saved preference is the opposite must not silently
    // overwrite what the user just chose for this launch.
    findNode(document, (node) => node.getAttribute('aria-label') === 'Unlock Alex').onclick();
    await settle();
    assert.equal(switchState(gate).on, false);
    assert.equal(manager.pending, false);

    gate.discoverSwitch.onclick();
    assert.equal(manager.pending, true);
    assert.equal(switchState(gate).on, true);
    assert.equal(switchState(gate).className, 'profile-discover-switch on');
});

test('a launch flag owns the switch instead of the stored preference', async () => {
    const document = new FakeDocument();
    const alex = makeProfile('aaaaaaaa', 'Alex');
    const manager = makeManagerStub({
        profiles: [alex],
        lastUsedId: alex.id,
        stored: { [alex.id]: true },
        pending: false
    });
    const gate = new ProfileGate(manager, document);

    gate.open({});
    await settle();
    assert.equal(switchState(gate).on, false);
    assert.equal(manager.pending, false);
});

test('a guest launch failure is shown once on the picker it falls back to', async () => {
    const document = new FakeDocument();
    const manager = makeManagerStub({
        profiles: [makeProfile('aaaaaaaa', 'Alex')],
        lastUsedId: 'aaaaaaaa'
    });
    const gate = new ProfileGate(manager, document);

    gate.setNotice('Guest profile vault is damaged');
    gate.open({});
    await settle();
    assert.ok(findNode(document, (node) =>
        node.textContent === 'Guest profile vault is damaged'));

    gate._renderPicker();
    assert.equal(findNode(document, (node) =>
        node.textContent === 'Guest profile vault is damaged'), null);
});

test('the switch is withdrawn when the profile store is unreachable', async () => {
    const document = new FakeDocument();
    const gate = new ProfileGate(makeManagerStub(), document);

    gate.open({});
    await settle();
    assert.ok(gate.discoverSwitch);

    gate.showFatalError(new Error('storage offline'));
    assert.equal(gate.discoverSwitch, null);
    assert.equal(findNode(document, (node) =>
        node.className?.startsWith?.('profile-discover-switch')), null);
});

test('creating a profile shows the default it will connect with, not a legacy value', async () => {
    const document = new FakeDocument();
    // A hidden preference exists in the unprefixed document, but a brand new
    // profile does not inherit it, so the switch must not promise otherwise.
    const manager = makeManagerStub({ stored: { legacy: false } });
    const gate = new ProfileGate(manager, document);

    gate.open({});
    await settle();
    assert.equal(findNode(document, (node) => node.tagName === 'h1')?.textContent,
        'Create your Grid profile');
    assert.equal(switchState(gate).on, true);
    assert.equal(manager.reads.at(-1), null);
    assert.equal(manager.pending, null);
});

test('securing a legacy profile shows the preference that install already saved', async () => {
    const document = new FakeDocument();
    const manager = makeManagerStub({
        stored: { legacy: false },
        legacyProfile: { name: 'Existing User', publicKey: `04${'c'.repeat(20)}` }
    });
    const gate = new ProfileGate(manager, document);

    gate.open({});
    await settle();
    assert.equal(findNode(document, (node) => node.tagName === 'h1')?.textContent,
        'Secure your existing profile');
    assert.equal(switchState(gate).on, false);
    assert.equal(manager.reads.at(-1), 'legacy');
});

test('the mobile access switch appears only when the backend supports it', async () => {
    // Old servers and in-memory transports have no app-settings surface; the
    // switch must not render a control that cannot do anything.
    const withoutSupport = new ProfileGate(makeManagerStub(), new FakeDocument());
    withoutSupport.open({});
    await settle();
    assert.equal(withoutSupport.mobileRow.style.display, 'none');

    const document = new FakeDocument();
    const manager = makeManagerStub();
    manager.mobileAccess = false;
    manager.writes = [];
    manager.readMobileAccess = async () => manager.mobileAccess;
    manager.readMobileAccessInfo = async () => ({
        mobileAccess: manager.mobileAccess,
        localHttps: { port: 314 }
    });
    manager.setMobileAccess = async (value) => {
        manager.writes.push(value);
        manager.mobileAccess = value === true;
        return manager.mobileAccess;
    };
    const gate = new ProfileGate(manager, document);
    gate.open({});
    await settle();

    assert.equal(gate.mobileRow.style.display, '');
    assert.equal(gate.mobileSwitch.getAttribute('aria-checked'), 'false');
    assert.equal(gate.mobilePort.style.display, 'none');

    gate.mobileSwitch.onclick();
    await settle();
    assert.deepEqual(manager.writes, [true]);
    assert.equal(gate.mobileSwitch.getAttribute('aria-checked'), 'true');
    assert.equal(gate.mobilePort.textContent, 'HTTPS 314');
    assert.match(gate.mobileSwitch.getAttribute('aria-label'), /HTTPS port 314/);
    assert.ok(gate.switchNote.textContent.includes('Mobile access is on'));

    gate.mobileSwitch.onclick();
    await settle();
    assert.deepEqual(manager.writes, [true, false]);
    assert.equal(gate.mobileSwitch.getAttribute('aria-checked'), 'false');
    assert.equal(gate.mobilePort.style.display, 'none');
});

test('the legacy mobile access fallback clears a previously reported HTTPS port', async () => {
    const document = new FakeDocument();
    const manager = makeManagerStub();
    manager.readMobileAccessInfo = async () => ({
        mobileAccess: true,
        localHttps: { port: 314 }
    });
    manager.readMobileAccess = async () => true;
    manager.setMobileAccess = async (value) => value === true;
    const gate = new ProfileGate(manager, document);
    gate.open({});
    await settle();

    assert.equal(gate.mobilePort.textContent, 'HTTPS 314');
    assert.match(gate.mobileSwitch.getAttribute('aria-label'), /HTTPS port 314/);

    manager.readMobileAccessInfo = null;
    await gate._syncMobileAccess();

    assert.equal(gate.mobileSwitch.getAttribute('aria-checked'), 'true');
    assert.equal(gate.mobilePort.textContent, '');
    assert.equal(gate.mobilePort.style.display, 'none');
    assert.doesNotMatch(gate.mobileSwitch.getAttribute('aria-label'), /HTTPS port/);
});

test('a refused mobile access write reverts the switch and says why', async () => {
    const document = new FakeDocument();
    const manager = makeManagerStub();
    manager.readMobileAccess = async () => false;
    manager.setMobileAccess = async () => {
        throw new Error('App settings can only be changed on this machine');
    };
    const gate = new ProfileGate(manager, document);
    gate.open({});
    await settle();

    gate.mobileSwitch.onclick();
    await settle();
    // The server is the authority: a refused write leaves the display on the
    // confirmed state and explains itself, which is exactly what a proxied
    // phone tapping the switch should see.
    assert.equal(gate.mobileSwitch.getAttribute('aria-checked'), 'false');
    assert.equal(
        gate.switchNote.textContent,
        'App settings can only be changed on this machine'
    );
});

test('an insecure context explains the HTTPS path instead of a crypto failure', async () => {
    const hadOwn = Object.prototype.hasOwnProperty.call(globalThis, 'isSecureContext');
    const previous = globalThis.isSecureContext;
    globalThis.isSecureContext = false;
    try {
        const document = new FakeDocument();
        const gate = new ProfileGate(makeManagerStub({
            profiles: [makeProfile('aaaaaaaa', 'Alex')]
        }), document);
        gate.open({});

        assert.equal(
            findNode(document, (node) => node.tagName === 'h1')?.textContent,
            'Grid needs a secure connection'
        );
        assert.ok(findNode(document, (node) =>
            node.textContent?.toLowerCase?.().includes?.('tailscale serve')));
        assert.ok(findNode(document, (node) =>
            node.textContent?.includes?.('HTTPS proxy')));
        assert.equal(findNode(document, (node) =>
            node.textContent?.includes?.('secure address below')), null,
            'the fallback does not promise a direct link the server did not expose');
        // Neither switch pretends to work where no profile can open.
        assert.equal(gate.discoverSwitch, null);
        assert.equal(gate.mobileSwitch, null);
    } finally {
        if (hadOwn) globalThis.isSecureContext = previous;
        else delete globalThis.isSecureContext;
    }
});

test('the insecure screen links the phone to the generated CA and HTTPS port', async () => {
    const hadSecure = Object.prototype.hasOwnProperty.call(globalThis, 'isSecureContext');
    const previousSecure = globalThis.isSecureContext;
    const hadLocation = Object.prototype.hasOwnProperty.call(globalThis, 'location');
    const previousLocation = globalThis.location;
    globalThis.isSecureContext = false;
    globalThis.location = {
        href: 'http://mac.tailnet.ts.net:312/index.html'
    };
    try {
        const document = new FakeDocument();
        const manager = makeManagerStub({
            profiles: [makeProfile('aaaaaaaa', 'Alex')]
        });
        manager.readMobileAccessInfo = async () => ({
            mobileAccess: true,
            localHttps: {
                port: 313,
                caPath: '/api/local-https-ca.cer',
                caFingerprint: 'AA:BB:CC',
                certificateHosts: {
                    dns: ['localhost'],
                    ips: ['127.0.0.1', '192.168.1.8', '100.92.10.4']
                }
            }
        });
        const gate = new ProfileGate(manager, document);
        gate.open({});
        await settle();

        const certificate = findNode(document, (node) =>
            node.textContent === '1. Download local certificate');
        const secure = findNode(document, (node) =>
            node.textContent === '2. Open secure Grid');
        assert.equal(
            certificate?.href,
            'http://mac.tailnet.ts.net:312/api/local-https-ca.cer'
        );
        assert.equal(
            secure?.href,
            'https://100.92.10.4:313/index.html'
        );
        assert.ok(findNode(document, (node) =>
            node.textContent?.includes?.('AA:BB:CC')));
        assert.ok(findNode(document, (node) =>
            node.textContent?.includes?.('secure address below')));
    } finally {
        if (hadSecure) globalThis.isSecureContext = previousSecure;
        else delete globalThis.isSecureContext;
        if (hadLocation) globalThis.location = previousLocation;
        else delete globalThis.location;
    }
});

test('the switch describes the card the user is about to click', async () => {
    const document = new FakeDocument();
    const alex = makeProfile('aaaaaaaa', 'Alex');
    const guest = { ...makeProfile('bbbbbbbb', 'Guest'), guest: true };
    const manager = makeManagerStub({
        profiles: [alex, guest],
        lastUsedId: alex.id,
        stored: { [alex.id]: false, [guest.id]: true }
    });
    const gate = new ProfileGate(manager, document);

    gate.open({});
    await settle();
    assert.equal(switchState(gate).on, false, 'the last-used profile is hidden');

    // A guest card enters immediately, so hovering it has to correct the
    // switch before the click rather than after.
    const card = findNode(document, (node) =>
        node.getAttribute('aria-label') === 'Enter Guest without a password');
    card.onpointerenter();
    await settle();
    assert.equal(switchState(gate).on, true);
    assert.equal(manager.reads.at(-1), guest.id);

    // Keyboard users reach the same card by focus.
    findNode(document, (node) => node.getAttribute('aria-label') === 'Unlock Alex').onfocus();
    await settle();
    assert.equal(switchState(gate).on, false);
    // Following a card is display only; nothing is staged for the session.
    assert.equal(manager.pending, null);
});
