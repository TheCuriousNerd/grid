// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';

import { PartyHUD } from '../src/modules/core/ui/PartyHUD.js';

class El {
    constructor(tag, doc) {
        this.tagName = tag.toUpperCase();
        this.ownerDocument = doc;
        this.parentNode = null;
        this.children = [];
        this.className = '';
        this.id = '';
        this.textContent = '';
        this.type = '';
        this.title = '';
        this.disabled = false;
        this.hidden = false;
        this.onclick = null;
        this.scrollTop = 0;
        this.attributes = new Map();
        this.dataset = {};
        this.style = {
            setProperty: (name, value) => { this.style[name] = value; }
        };
    }
    appendChild(node) {
        node.parentNode?.removeChild?.(node);
        node.parentNode = this;
        this.children.push(node);
        return node;
    }
    append(...nodes) {
        for (const node of nodes) this.appendChild(node);
    }
    removeChild(node) {
        const at = this.children.indexOf(node);
        if (at >= 0) this.children.splice(at, 1);
        node.parentNode = null;
        return node;
    }
    remove() { this.parentNode?.removeChild(this); }
    set innerHTML(value) {
        if (!value) {
            if (this.ownerDocument.activeElement && this.contains(this.ownerDocument.activeElement)) {
                this.ownerDocument.activeElement = null;
            }
            for (const child of this.children) child.parentNode = null;
            this.children.length = 0;
        }
    }
    get innerHTML() { return ''; }
    setAttribute(name, value) { this.attributes.set(name, String(value)); }
    getAttribute(name) { return this.attributes.get(name) ?? null; }
    getBoundingClientRect() {
        return { left: 24, top: 40, width: 100, height: 30, right: 124, bottom: 70 };
    }
    contains(target) {
        if (target === this) return true;
        return this.children.some((child) => child.contains(target));
    }
    focus() { this.ownerDocument.activeElement = this; }
    querySelectorAll(selector) {
        const className = selector.startsWith('.') ? selector.slice(1) : null;
        const found = [];
        const walk = (node) => {
            if (className && node.className.split(/\s+/).includes(className)) found.push(node);
            for (const child of node.children) walk(child);
        };
        for (const child of this.children) walk(child);
        return found;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    find(className) { return this.querySelectorAll(`.${className}`); }
    button(label) {
        return this.find('party-window__button').find((button) => button.textContent === label) || null;
    }
    toggle(label) {
        return this.find('party-window__toggle').find((button) => button.text.includes(label)) || null;
    }
    get text() {
        return [this.textContent, ...this.children.map((child) => child.text)]
            .filter(Boolean).join(' ');
    }
}

class Doc {
    constructor() {
        this.head = new El('head', this);
        this.body = new El('body', this);
        this.activeElement = null;
    }
    createElement(tag) { return new El(tag, this); }
    getElementById(id) {
        const walk = (node) => {
            if (node.id === id) return node;
            for (const child of node.children) {
                const match = walk(child);
                if (match) return match;
            }
            return null;
        };
        return walk(this.head) || walk(this.body);
    }
}

function createEmitter(extra = {}) {
    const listeners = new Map();
    return {
        listeners,
        on(event, handler) {
            if (!listeners.has(event)) listeners.set(event, new Set());
            listeners.get(event).add(handler);
        },
        off(event, handler) { listeners.get(event)?.delete(handler); },
        emit(event, payload) {
            for (const handler of listeners.get(event) || []) handler(payload);
        },
        ...extra
    };
}

function activeParty() {
    return {
        id: 'party-one',
        leader: 'self-key',
        controls: { followLeader: true, groupMute: false, sharedWaypoints: [] },
        members: [
            {
                publicKey: 'self-key',
                name: 'Alex Rivera',
                role: 'leader',
                online: true,
                status: 'active',
                activity: { speaking: false, typing: false, streaming: false, audioLevel: 0 }
            },
            {
                publicKey: 'friend-key',
                name: 'Sam',
                role: 'member',
                online: true,
                status: 'active',
                activity: { speaking: true, typing: false, streaming: false, audioLevel: 0.65 }
            }
        ]
    };
}

function harness(t, {
    initialParty = null,
    initialInvites = [],
    capabilities = null,
    targets = [{ publicKey: 'friend-two', name: 'Taylor', isFriend: true }]
} = {}) {
    const previousDocument = globalThis.document;
    const previousWindow = globalThis.window;
    const previousConfirm = globalThis.confirm;
    const doc = new Doc();
    globalThis.document = doc;
    globalThis.window = { innerWidth: 1280, innerHeight: 720 };
    globalThis.confirm = () => true;

    const calls = [];
    const state = {
        party: initialParty ? structuredClone(initialParty) : null,
        invites: structuredClone(initialInvites),
        capabilities
    };
    const party = createEmitter({
        getParty: () => state.party ? structuredClone(state.party) : null,
        getCapabilities: () => state.capabilities || {
            inParty: !!state.party,
            isLeader: state.party?.leader === 'self-key',
            canInvite: !!state.party,
            canControl: !!state.party
        },
        getPendingInvites: () => structuredClone(state.invites),
        getInviteTargets: () => structuredClone(targets),
        createParty() {
            calls.push(['create']);
            state.party = activeParty();
            return this.getParty();
        },
        async acceptInvite(token) {
            calls.push(['accept', token]);
            state.invites = state.invites.filter((invite) => invite.token !== token);
            state.party = activeParty();
            return true;
        },
        async declineInvite(token) {
            calls.push(['decline', token]);
            state.invites = state.invites.filter((invite) => invite.token !== token);
            return true;
        },
        async inviteUser(publicKey) {
            calls.push(['invite', publicKey]);
            state.invites.push({
                token: 'sent-token',
                partyId: state.party.id,
                direction: 'outgoing',
                method: 'user',
                target: { publicKey, name: 'Taylor' }
            });
            return true;
        },
        leaveParty(reason) {
            calls.push(['leave', reason]);
            state.party = null;
            return true;
        },
        setFollowLeader(enabled) {
            calls.push(['follow', enabled]);
            state.party.controls.followLeader = enabled;
            return true;
        },
        setGroupMute(enabled) {
            calls.push(['mute', enabled]);
            state.party.controls.groupMute = enabled;
            return true;
        }
    });

    const input = createEmitter({ bind: (...args) => calls.push(['bind', ...args]) });
    const moduleEvents = createEmitter();
    const modules = {
        'core.spaces': { party },
        'core.users': { api: { getCurrentUser: () => ({ publicKey: 'self-key', name: 'Alex' }) } },
        'core.input': { api: input },
        'core.ui': { api: { confirm: async ({ message }) => globalThis.confirm(message) } }
    };
    const grid = {
        moduleId: 'core.ui',
        modules: {
            get: (id) => modules[id] || null,
            on: moduleEvents.on,
            off: moduleEvents.off
        }
    };

    let registeredKind = null;
    let builder = null;
    const windows = new Set();
    const windowManager = {
        windows,
        registerKind(kind, nextBuilder) {
            registeredKind = kind;
            builder = nextBuilder;
            return () => {
                for (const win of [...windows]) {
                    if (win.kind !== kind) continue;
                    // Mirror WindowManager's registered-kind disposer: close
                    // desktop copies, but detach placed copies without calling
                    // their destructive close path.
                    if (win.entityId) {
                        windows.delete(win);
                        win.content.remove();
                        win.onDispose?.();
                    } else {
                        win.close();
                    }
                }
                if (registeredKind === kind) {
                    registeredKind = null;
                    builder = null;
                }
            };
        },
        create(options) {
            const win = {
                ...options,
                entityId: null,
                minimized: false,
                activated: false,
                activate() {
                    this.minimized = false;
                    this.activated = true;
                },
                close() {
                    if (!windows.delete(this)) return;
                    this.content.remove();
                    this.onDispose?.();
                }
            };
            windows.add(win);
            doc.body.appendChild(options.content);
            return win;
        }
    };
    const uiApi = {
        showNotification: (text) => calls.push(['notify', text]),
        showContextMenu: (x, y, items, context) => calls.push(
            ['menu', x, y, items, context]
        )
    };
    const widgetManager = {
        unregisterKind: (kind) => calls.push(['unregister-widget', kind])
    };
    const view = new PartyHUD(grid);
    view.init(windowManager, uiApi, widgetManager);

    t.after(() => {
        view.destroy();
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
        if (previousConfirm === undefined) delete globalThis.confirm;
        else globalThis.confirm = previousConfirm;
    });

    return {
        view,
        party,
        input,
        state,
        calls,
        windows,
        moduleEvents,
        modules,
        get registeredKind() { return registeredKind; },
        open() {
            const params = {};
            const options = builder(params);
            const win = windowManager.create({ ...options, kind: registeredKind, params });
            return { win, root: options.content, options };
        }
    };
}

test('P toggles a formal managed Party window and retires the legacy widget', (t) => {
    const h = harness(t);
    assert.equal(h.registeredKind, 'party');
    assert.ok(h.calls.some(([name, kind]) =>
        name === 'unregister-widget' && kind === 'core.ui:party'));
    assert.ok(h.calls.some(([name, key, action]) =>
        name === 'bind' && key === 'KeyP' && action === 'toggleParty'));

    h.input.emit('toggleParty', { repeat: false });
    assert.equal(h.windows.size, 1);
    const [win] = h.windows;
    assert.equal(win.kind, 'party');
    assert.equal(win.resizable, true);
    assert.equal(win.placeable, true);
    assert.equal(win.privatePlacement, true);
    assert.equal(win.width, 420);
    assert.equal(win.height, 560);
    assert.equal(win.minWidth, 290);
    assert.equal(win.minHeight, 320);
    assert.match(
        globalThis.document.getElementById('party-window-styles').textContent,
        /\.party-window__body\s*\{[^}]*overflow-y:\s*auto;/s,
        'short windows scroll their body while the footer stays outside it'
    );
    assert.equal(win.content.children.at(-1).className, 'party-window__footer');

    h.input.emit('toggleParty', { repeat: false });
    assert.equal(h.windows.size, 0, 'P closes only the desktop copy');
});

test('the no-party state can create a party and accept or decline invitations', async (t) => {
    const invite = {
        token: 'invite-one',
        partyId: 'party-one',
        direction: 'incoming',
        method: 'user',
        memberCount: 2,
        from: { publicKey: 'friend-key', name: 'Sam' },
        target: { publicKey: 'self-key', name: 'Alex' }
    };
    const h = harness(t, { initialInvites: [invite] });
    const { root } = h.open();
    assert.match(root.text, /Sam/);
    assert.match(root.text, /Accept/);
    assert.match(root.text, /Decline/);

    await root.button('Decline').onclick();
    assert.deepEqual(h.calls.find(([name]) => name === 'decline'), ['decline', 'invite-one']);
    assert.doesNotMatch(root.text, /Invited you/);

    // The rebuilt empty state keeps Create in the stable footer as the window
    // shrinks; it is never positioned against the viewport.
    await root.button('Create party').onclick();
    assert.ok(h.calls.some(([name]) => name === 'create'));
    assert.match(root.text, /Active party/);

    h.state.party = null;
    h.state.invites = [invite];
    h.party.emit('party:invite', invite);
    await root.button('Accept').onclick();
    assert.deepEqual(h.calls.find(([name]) => name === 'accept'), ['accept', 'invite-one']);
    assert.match(root.text, /Alex Rivera/);
});

test('active party actions reflect permissions and operate on live state', async (t) => {
    const h = harness(t, { initialParty: activeParty() });
    const { root } = h.open();

    assert.match(root.text, /2 members/);
    assert.match(root.text, /Alex Rivera/);
    assert.match(root.text, /Sam/);
    assert.match(root.text, /Speaking/);
    assert.equal(root.find('party-window__members').length, 1,
        'the roster has one bounded scroll region');

    const follow = root.toggle('Follow leader');
    const mute = root.toggle('Group mute');
    assert.equal(follow.getAttribute('aria-pressed'), 'true');
    assert.equal(mute.getAttribute('aria-pressed'), 'false');
    follow.onclick();
    mute.onclick();
    assert.ok(h.calls.some(([name, enabled]) => name === 'follow' && enabled === false));
    assert.ok(h.calls.some(([name, enabled]) => name === 'mute' && enabled === true));

    const invite = root.button('Invite');
    invite.onclick({ currentTarget: invite });
    const menu = h.calls.find(([name]) => name === 'menu');
    assert.ok(menu, 'Invite opens the shared context menu');
    assert.equal(menu[3][0].label, 'Taylor');
    assert.equal(menu[3][0].icon, 'grid:users');
    await menu[3][0].action();
    await Promise.resolve();
    assert.ok(h.calls.some(([name, key]) => name === 'invite' && key === 'friend-two'));

    await root.button('Dissolve party').onclick();
    assert.ok(h.calls.some(([name, reason]) => name === 'leave' && reason === 'left'));
    assert.match(root.text, /Your group, in one place/);
});

test('non-controllers see disabled shared controls and conflicting invites explain why', (t) => {
    const h = harness(t, {
        initialParty: activeParty(),
        capabilities: {
            inParty: true,
            isLeader: false,
            canInvite: false,
            canControl: false
        },
        initialInvites: [{
            token: 'other-party-invite',
            partyId: 'party-two',
            direction: 'incoming',
            method: 'user',
            memberCount: 3,
            from: { publicKey: 'other-leader', name: 'Morgan' },
            target: { publicKey: 'self-key', name: 'Alex' }
        }]
    });
    const { root } = h.open();

    assert.equal(root.toggle('Follow leader').disabled, true);
    assert.equal(root.toggle('Group mute').disabled, true);
    assert.equal(root.button('Invite').disabled, true);
    assert.equal(root.button('Accept').disabled, true);
    assert.match(root.button('Accept').title, /Leave your current party/);
    assert.ok(root.button('Leave party'));
});

test('accept is disabled for stale invitations to the party already joined', (t) => {
    const h = harness(t, {
        initialParty: activeParty(),
        initialInvites: [{
            token: 'stale-same-party',
            partyId: 'party-one',
            direction: 'incoming',
            method: 'user',
            memberCount: 2,
            from: { publicKey: 'friend-key', name: 'Sam' },
            target: { publicKey: 'self-key', name: 'Alex' }
        }]
    });
    const { root } = h.open();
    assert.equal(root.button('Accept').disabled, true);
    assert.match(root.button('Accept').title, /already belong/);
});

test('pending invite acceptance renders Joining and a failed attempt becomes Retry', (t) => {
    const invite = {
        token: 'pending-accept',
        partyId: 'party-one',
        direction: 'incoming',
        method: 'user',
        memberCount: 2,
        accepting: true,
        acceptError: null,
        acceptAttempts: 1,
        from: { publicKey: 'friend-key', name: 'Sam' },
        target: { publicKey: 'self-key', name: 'Alex' }
    };
    const h = harness(t, { initialInvites: [invite] });
    const { root } = h.open();

    assert.equal(root.button('Joining…').disabled, true);
    assert.match(root.button('Joining…').title, /Waiting for the party leader/);
    assert.match(root.button('Decline').title, /Cancel this join request/);

    h.state.invites[0].accepting = false;
    h.state.invites[0].acceptError = 'timeout';
    h.party.emit('party:invite-accepting', {});
    assert.equal(root.button('Retry').disabled, false);
    assert.match(root.button('Retry').title, /Retry joining Sam/);
});

test('a pending join disables Accept on every other party invitation', (t) => {
    const h = harness(t, {
        initialInvites: [
            {
                token: 'pending-first',
                partyId: 'party-one',
                direction: 'incoming',
                method: 'user',
                memberCount: 2,
                accepting: true,
                acceptError: null,
                acceptAttempts: 1,
                from: { publicKey: 'first-leader', name: 'Sam' },
                target: { publicKey: 'self-key', name: 'Alex' }
            },
            {
                token: 'waiting-second',
                partyId: 'party-two',
                direction: 'incoming',
                method: 'user',
                memberCount: 3,
                accepting: false,
                acceptError: null,
                acceptAttempts: 0,
                from: { publicKey: 'second-leader', name: 'Morgan' },
                target: { publicKey: 'self-key', name: 'Alex' }
            }
        ]
    });
    const { root } = h.open();

    assert.equal(root.button('Joining…').disabled, true);
    assert.equal(root.button('Accept').disabled, true);
    assert.match(root.button('Accept').title, /current party join/);
    assert.equal(root.find('party-window__button')
        .filter((button) => button.textContent === 'Decline').length, 2,
    'either invitation can still be declined while the join is pending');
});

test('party events refresh every open copy and teardown releases the source', (t) => {
    const h = harness(t, { initialParty: activeParty() });
    const first = h.open().root;
    const second = h.open().root;
    h.state.party.members[1].name = 'Updated Sam';
    h.party.emit('party:activity', {});

    assert.match(first.text, /Updated Sam/);
    assert.match(second.text, /Updated Sam/);
    assert.equal(h.party.listeners.get('party:invite-declined')?.size, 1);
    assert.equal(h.party.listeners.get('party:invite-response')?.size, 1);

    h.view.destroy();
    assert.equal(h.party.listeners.get('party:activity')?.size, 0);
    assert.equal(h.windows.size, 0);
});

test('core.spaces unload detaches the dead manager and renders an empty Party state', async (t) => {
    const h = harness(t, { initialParty: activeParty() });
    const { root } = h.open();
    assert.match(root.text, /Active party/);
    assert.equal(h.party.listeners.get('party:update')?.size, 1);

    await h.moduleEvents.emit('module:unloaded', { id: 'core.spaces' });
    assert.equal(h.party.listeners.get('party:update')?.size || 0, 0);
    assert.match(root.text, /Your group, in one place/);
    assert.doesNotMatch(root.text, /Alex Rivera/);

    await h.moduleEvents.emit('module:loaded', { id: 'core.spaces' });
    assert.equal(h.party.listeners.get('party:update')?.size, 1);
    assert.match(root.text, /Alex Rivera/);
});

test('activity updates patch member rows without stealing focused controls', (t) => {
    const h = harness(t, { initialParty: activeParty() });
    const { root } = h.open();
    const invite = root.button('Invite');
    const friendRow = root.find('party-window__member')
        .find((row) => row.dataset.publicKey === 'friend-key');
    invite.focus();

    h.state.party.members[1].name = 'Sam Updated';
    h.state.party.members[1].activity.speaking = false;
    h.state.party.members[1].activity.typing = true;
    h.party.emit('party:activity', { member: h.state.party.members[1] });

    assert.equal(globalThis.document.activeElement, invite);
    assert.equal(root.button('Invite'), invite, 'the focused footer control is not rebuilt');
    assert.equal(
        root.find('party-window__member')
            .find((row) => row.dataset.publicKey === 'friend-key'),
        friendRow,
        'activity refreshes the existing member row'
    );
    assert.match(friendRow.text, /Sam Updated/);
    assert.match(friendRow.text, /Typing/);
});

test('teardown delegates placed-window cleanup to the non-destructive kind disposer', (t) => {
    const h = harness(t, { initialParty: activeParty() });
    const { win } = h.open();
    win.entityId = 'party-anchor';
    win.close = () => {
        throw new Error('placed Party window was retracted during teardown');
    };

    h.view.destroy();

    assert.equal(h.windows.size, 0);
    assert.equal(h.registeredKind, null);
});
