// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';

import { FriendsWindow } from '../src/modules/core/ui/FriendsWindow.js';
import { FriendsManager } from '../src/modules/core/users/FriendsManager.js';

// A DOM small enough to render into, with the queries FriendsWindow uses.
class El {
    constructor(tag, doc) {
        this.tagName = tag.toUpperCase();
        this.ownerDocument = doc;
        this.parentNode = null;
        this.children = [];
        this.dataset = {};
        this.style = {};
        this.className = '';
        this.id = '';
        this.textContent = '';
        this.value = '';
        this.type = '';
        this.placeholder = '';
        this.spellcheck = true;
        this.onclick = null;
        this.onkeydown = null;
    }
    appendChild(node) {
        node.parentNode?.removeChild?.(node);
        node.parentNode = this;
        this.children.push(node);
        return node;
    }
    removeChild(node) {
        const at = this.children.indexOf(node);
        if (at >= 0) this.children.splice(at, 1);
        node.parentNode = null;
        return node;
    }
    remove() { this.parentNode?.removeChild(this); }
    set innerHTML(value) { if (!value) this.children.length = 0; }
    get innerHTML() { return ''; }
    get isConnected() {
        let node = this;
        while (node.parentNode) node = node.parentNode;
        return node === this.ownerDocument?.body || node === this.ownerDocument?.head;
    }
    // Depth-first walk; enough for the class selectors this window uses.
    querySelectorAll(selector) {
        const want = selector.replace('.', '');
        const found = [];
        const walk = (node) => {
            if (node.className.split(' ').includes(want)) found.push(node);
            node.children.forEach(walk);
        };
        this.children.forEach(walk);
        return found;
    }
    get text() {
        return [this.textContent, ...this.children.map((child) => child.text)]
            .filter(Boolean).join(' ');
    }
    find(className) {
        return this.querySelectorAll(`.${className}`);
    }
    button(label) {
        return this.find('friend-action').find((el) => el.textContent === label) || null;
    }
}

class Doc {
    constructor() {
        this.head = new El('head', this);
        this.body = new El('body', this);
    }
    createElement(tag) { return new El(tag, this); }
    getElementById(id) {
        const walk = (node) => {
            if (node.id === id) return node;
            for (const child of node.children) {
                const hit = walk(child);
                if (hit) return hit;
            }
            return null;
        };
        return walk(this.head) || walk(this.body);
    }
    querySelectorAll(selector) { return this.body.querySelectorAll(selector); }
}

// Roster renders are coalesced onto the next frame; wait past that timer.
const flushRender = () => new Promise((resolve) => setTimeout(resolve, 40));

function harness(t, {
    friends = [],
    peers = [],
    blocked = [],
    requests = { incoming: [], outgoing: [] },
    voiceStates = {},
    voiceAvailable = true,
    selfKey = 'self-key'
} = {}) {
    const previousDocument = globalThis.document;
    const previousWindow = globalThis.window;
    const previousConfirm = globalThis.confirm;
    const doc = new Doc();
    globalThis.document = doc;
    globalThis.window = { innerWidth: 1280, innerHeight: 720 };
    globalThis.confirm = () => true;

    const calls = [];
    const state = { friends, peers, blocked, requests, voiceStates: { ...voiceStates } };
    const voiceListeners = new Map();
    const emitVoice = (event, payload) => {
        for (const listener of voiceListeners.get(event) || []) listener(payload);
    };
    const usersApi = {
        getPublicKey: () => selfKey,
        getFriends: () => state.friends,
        getFriendRequests: () => state.requests,
        getBlockedUsers: () => state.blocked,
        getKnownPeer: (key) => (key === 'known-key' ? { name: 'Known Name' } : null),
        isFriend: (key) => state.friends.some((f) => f.publicKey === key),
        sendFriendRequest: async (key) => {
            calls.push(['sendFriendRequest', key]);
            state.requests.outgoing.push({ publicKey: key, timestamp: 1 });
        },
        acceptFriendRequest: async (key) => calls.push(['accept', key]),
        rejectFriendRequest: (key) => calls.push(['reject', key]),
        cancelFriendRequest: (key) => calls.push(['cancel', key]),
        removeFriend: async (key) => calls.push(['removeFriend', key]),
        blockUser: (key) => calls.push(['blockUser', key]),
        unblockUser: (key) => calls.push(['unblockUser', key])
    };
    const modules = {
        'core.users': { api: usersApi, friends: { on() {}, off() {} } },
        'core.network': {
            api: {
                getPeers: () => state.peers,
                getPeerByPublicKey: (key) =>
                    state.peers.find((peer) => peer.publicKey === key) || null,
                buildPeerContextMenu: () => ({ menuItems: [] }),
                on() {},
                off() {}
            }
        },
        'core.presence': { api: { on() {}, off() {} } },
        ...(voiceAvailable ? { 'core.voice': {
            api: {
                getCallState: (peerId) => state.voiceStates[peerId] || 'idle',
                getConnectedPeers: () => Object.entries(state.voiceStates)
                    .filter(([, value]) => value !== 'idle')
                    .map(([peerId]) => peerId),
                startCall: async (peerId) => {
                    calls.push(['startCall', peerId]);
                    state.voiceStates[peerId] = 'calling';
                    emitVoice('call-started', { peerId });
                },
                endCall: async (peerId) => {
                    calls.push(['endCall', peerId]);
                    state.voiceStates[peerId] = 'idle';
                    emitVoice('call-ended', { peerId });
                },
                on(event, callback) {
                    if (!voiceListeners.has(event)) voiceListeners.set(event, new Set());
                    voiceListeners.get(event).add(callback);
                },
                off(event, callback) {
                    voiceListeners.get(event)?.delete(callback);
                }
            }
        } } : {}),
        'core.ui': { api: {
            confirm: async ({ message }) => globalThis.confirm(message),
            showNotification: (text) => calls.push(['notify', text]),
            showContextMenu: (x, y, items, context) =>
                calls.push(['showContextMenu', x, y, items, context])
        } }
    };
    const grid = { modules: { get: (id) => modules[id] || null } };

    const view = new FriendsWindow(grid);
    const windowManager = {
        registerKind() {
            return () => calls.push(['disposeKind']);
        },
        windows: new Set()
    };
    view.init(windowManager);

    t.after(() => {
        view.destroy();
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
        if (previousConfirm === undefined) delete globalThis.confirm;
        else globalThis.confirm = previousConfirm;
    });

    const open = (params) => {
        const options = view._buildOptions(params);
        doc.body.appendChild(options.content);
        return { root: options.content, options };
    };
    return { view, doc, calls, state, open, emitVoice, windowManager };
}

test('the window opens on three tabs and counts what needs attention', (t) => {
    const { open } = harness(t, {
        blocked: ['blocked-key-a', 'blocked-key-b'],
        requests: { incoming: [{ publicKey: 'asker' }], outgoing: [] }
    });
    const { root } = open();

    const tabs = root.find('friends-tab').map((el) => el.textContent);
    assert.deepEqual(tabs, ['Friends', 'Requests 1', 'Blocked 2']);
    assert.equal(root.dataset.tab, 'friends');
});

test('teardown uses the kind disposer instead of closing a placed Friends window', (t) => {
    const { view, calls, windowManager } = harness(t);
    windowManager.windows.add({
        kind: 'friends',
        entityId: 'friends-anchor',
        close() {
            throw new Error('placed Friends window was retracted during teardown');
        }
    });

    view.destroy();

    assert.ok(calls.some(([name]) => name === 'disposeKind'));
});

test('a friend can be removed, and it asks first', async (t) => {
    const { open, calls } = harness(t, {
        friends: [{ publicKey: 'friend-key', name: 'Bob', status: 'online' }]
    });
    const { root } = open();

    let asked = null;
    globalThis.confirm = (message) => { asked = message; return false; };
    assert.ok(root.button('Remove Friend'), 'the destructive action says exactly what it removes');
    await root.button('Remove Friend').onclick();
    assert.match(asked, /remove Bob/i);
    assert.deepEqual(calls.filter(([name]) => name === 'removeFriend'), [],
        'declining the prompt must not remove anyone');

    globalThis.confirm = () => true;
    await root.button('Remove Friend').onclick();
    assert.deepEqual(calls.at(-1), ['removeFriend', 'friend-key']);
});

test('removing a friend ends their active voice call before the row disappears', async (t) => {
    const { open, calls } = harness(t, {
        friends: [{ publicKey: 'friend-key', name: 'Bob', status: 'online' }],
        peers: [{ id: 'peer-1', publicKey: 'friend-key', name: 'Bob' }],
        voiceStates: { 'peer-1': 'connected' }
    });
    const { root } = open();

    assert.ok(root.button('End Call'));
    await root.button('Remove Friend').onclick();

    const actions = calls.filter(([name]) => name === 'endCall' || name === 'removeFriend');
    assert.deepEqual(actions, [
        ['endCall', 'peer-1'],
        ['removeFriend', 'friend-key']
    ]);
    assert.equal(
        calls.some(([kind, message]) =>
            kind === 'notify' && /voice call ended/i.test(message)),
        false,
        'friend removal does not add a separate hang-up success toast'
    );
});

test('friend actions explain themselves on hover', (t) => {
    const { open } = harness(t, {
        friends: [{ publicKey: 'friend-key', name: 'Bob', status: 'online' }],
        peers: [{ id: 'peer-1', publicKey: 'friend-key', name: 'Bob' }]
    });
    const { root } = open();

    for (const [label, description] of [
        ['Invite', /current space/i],
        ['DM', /private message/i],
        ['Voice', /voice call/i],
        ['Share', /screen sharing/i],
        ['More', /more actions/i],
        ['Remove Friend', /after confirmation/i]
    ]) {
        assert.match(root.button(label)?.title || '', description, `${label} has a useful tooltip`);
    }
});

test('More opens its menu where the action was clicked', (t) => {
    const { open, calls } = harness(t, {
        friends: [{ publicKey: 'friend-key', name: 'Bob', status: 'online' }]
    });
    const { root } = open();

    root.button('More').onclick({ clientX: 0, clientY: 234 });

    const menuCall = calls.find(([name]) => name === 'showContextMenu');
    assert.deepEqual(menuCall?.slice(0, 3), ['showContextMenu', 0, 234]);
});

test('keyboard activation opens the More menu at the action button edge', (t) => {
    const { open, calls } = harness(t, {
        friends: [{ publicKey: 'friend-key', name: 'Bob', status: 'online' }]
    });
    const { root } = open();
    const more = root.button('More');
    more.getBoundingClientRect = () => ({ right: 456, bottom: 345 });

    more.onclick({ clientX: 0, clientY: 0, currentTarget: more });

    const menuCall = calls.find(([name]) => name === 'showContextMenu');
    assert.deepEqual(menuCall?.slice(0, 3), ['showContextMenu', 456, 345]);
});

test('the voice action reflects call state and can cancel or end a call', async (t) => {
    const friend = { publicKey: 'friend-key', name: 'Bob', status: 'online' };
    const peer = { id: 'peer-1', publicKey: 'friend-key', name: 'Bob' };
    const { open, calls, state, emitVoice } = harness(t, {
        friends: [friend],
        peers: [peer],
        voiceStates: { 'peer-1': 'calling' }
    });
    const { root } = open();

    assert.ok(root.button('Cancel Call'), 'an in-flight offer is not presented as connected');
    assert.match(root.button('Cancel Call').title, /cancel/i);
    await root.button('Cancel Call').onclick();
    assert.ok(calls.some(([name, id]) => name === 'endCall' && id === 'peer-1'));
    assert.ok(root.button('Voice'), 'ending returns the action to its idle state');

    state.voiceStates['peer-1'] = 'connected';
    emitVoice('call-state-changed', { peerId: 'peer-1', state: 'connected' });
    await flushRender();

    assert.ok(root.button('End Call'), 'a connected call exposes an explicit hang-up action');
    assert.match(root.button('End Call').title, /End your voice call with Bob/);
    await root.button('End Call').onclick();
    assert.equal(state.voiceStates['peer-1'], 'idle');
    assert.ok(root.button('Voice'));
});

test('voice action reports an unavailable voice module instead of false success', async (t) => {
    const { open, calls } = harness(t, {
        friends: [{ publicKey: 'friend-key', name: 'Bob', status: 'online' }],
        peers: [{ id: 'peer-1', publicKey: 'friend-key', name: 'Bob' }],
        voiceAvailable: false
    });
    const { root } = open();

    await root.button('Voice').onclick();

    assert.equal(calls.some(([name]) => name === 'startCall'), false);
    assert.match(calls.find(([name]) => name === 'notify')?.[1] || '', /unavailable/i);
    assert.equal(
        calls.some(([name, message]) =>
            name === 'notify' && /Starting voice call/i.test(message)),
        false
    );
});

test('a nearby peer can be added, and people already handled are not offered', (t) => {
    const { open, calls, state } = harness(t, {
        friends: [{ publicKey: 'already-friend', name: 'Bob' }],
        blocked: ['blocked-peer'],
        requests: { incoming: [], outgoing: [{ publicKey: 'already-asked' }] },
        peers: [
            { id: '1', publicKey: 'newcomer', name: 'Newcomer' },
            { id: '2', publicKey: 'already-friend', name: 'Bob' },
            { id: '3', publicKey: 'already-asked', name: 'Pending' },
            { id: '4', publicKey: 'blocked-peer', name: 'Blocked' },
            { id: '5', publicKey: 'self-key', name: 'Me' }
        ]
    });
    const { root } = open();

    const offered = root.find('friends-nearby-row').map((row) =>
        row.find('friend-name')[0].textContent);
    assert.deepEqual(offered, ['Newcomer'],
        'friends, pending requests, blocked users, and yourself are all filtered out');

    root.find('friends-nearby-row')[0].button('Add').onclick();
    assert.deepEqual(calls[0], ['sendFriendRequest', 'newcomer']);
    assert.ok(state.requests.outgoing.some((r) => r.publicKey === 'newcomer'));
});

test('a pasted public key sends a request, and obvious mistakes are caught', async (t) => {
    const { open, calls } = harness(t, {
        friends: [{ publicKey: 'already-friend', name: 'Bob' }],
        blocked: ['blocked-key']
    });
    const { root } = open();
    const input = root.find('friends-key-input')[0];
    const send = root.button('Send Request');

    input.value = '  pasted-key  ';
    send.onclick();
    await Promise.resolve();
    assert.deepEqual(calls[0], ['sendFriendRequest', 'pasted-key'], 'the key is trimmed');

    for (const [key, expected] of [
        ['self-key', /your own key/],
        ['already-friend', /already a friend/],
        ['blocked-key', /blocked/]
    ]) {
        calls.length = 0;
        input.value = key;
        send.onclick();
        await Promise.resolve();
        assert.deepEqual(calls.filter(([name]) => name === 'sendFriendRequest'), [],
            `${key} must not produce a request`);
        assert.match(calls.find(([name]) => name === 'notify')?.[1] || '', expected);
    }
});

test('the blocked tab lists whole keys with names and unblocks', (t) => {
    const { open, calls } = harness(t, { blocked: ['known-key', 'a'.repeat(130)] });
    const { root } = open({ tab: 'blocked' });

    assert.equal(root.dataset.tab, 'blocked');
    const names = root.find('friend-name').map((el) => el.textContent);
    assert.deepEqual(names, ['Known Name', 'aaaaaaaa'],
        'a blocked key resolves through the known-peer directory when it can');

    // The whole key, not a prefix: unblocking the wrong person is worse than
    // a wrapped line.
    const keys = root.find('friend-key').map((el) => el.textContent);
    assert.deepEqual(keys, ['known-key', 'a'.repeat(130)]);

    root.find('friend-row')[0].button('Unblock').onclick();
    assert.deepEqual(calls.filter(([name]) => name === 'unblockUser'), [['unblockUser', 'known-key']]);
    assert.match(calls.find(([name]) => name === 'notify')?.[1] || '', /Unblocked Known Name/);
});

test('requests can be accepted, rejected, blocked, and withdrawn', async (t) => {
    const { open, calls } = harness(t, {
        requests: {
            incoming: [{ publicKey: 'asker', message: 'hello there' }],
            outgoing: [{ publicKey: 'asked' }]
        }
    });
    const { root } = open({ tab: 'requests' });

    const [incoming, outgoing] = root.find('friend-row');
    assert.match(incoming.text, /hello there/);

    incoming.button('Accept').onclick();
    assert.deepEqual(calls.at(-1), ['accept', 'asker']);
    incoming.button('Reject').onclick();
    assert.deepEqual(calls.at(-1), ['reject', 'asker']);
    await incoming.button('Block').onclick();
    assert.deepEqual(calls.at(-1), ['blockUser', 'asker']);

    outgoing.button('Cancel').onclick();
    assert.deepEqual(calls.at(-1), ['cancel', 'asked']);
});

test('every open copy re-renders, and each keeps its own tab', async (t) => {
    const { view, open } = harness(t, { blocked: ['blocked-key'] });
    const first = open().root;
    const second = open({ tab: 'blocked' }).root;

    assert.equal(first.dataset.tab, 'friends');
    assert.equal(second.dataset.tab, 'blocked');

    view._onRosterChanged();
    await flushRender();

    assert.equal(first.dataset.tab, 'friends', 'a shared re-render must not reset tabs');
    assert.equal(second.dataset.tab, 'blocked');
    assert.ok(second.text.includes('Unblock'), 'the blocked copy still shows its own tab');
});

test('friend events are received even though core.users loads before core.network', async () => {
    // Engine loads core.users (identity) ahead of core.network and
    // core.presence. Subscribing only in init() therefore bound nothing on a
    // cold start, and every incoming friend request was silently dropped.
    const emitters = {};
    const makeEmitter = () => {
        const listeners = new Map();
        return {
            listeners,
            on(event, cb) {
                if (!listeners.has(event)) listeners.set(event, new Set());
                listeners.get(event).add(cb);
            },
            off(event, cb) { listeners.get(event)?.delete(cb); },
            emit(event, payload) {
                for (const cb of listeners.get(event) || []) cb(payload);
            }
        };
    };

    const moduleListeners = new Map();
    const modules = {
        get: (id) => {
            if (id === 'core.storage') {
                return {
                    api: {
                        getUserSettings: async () => ({}),
                        setUserSetting: async () => {}
                    }
                };
            }
            return emitters[id] ? { api: emitters[id] } : null;
        },
        on(event, handler) {
            if (!moduleListeners.has(event)) moduleListeners.set(event, new Set());
            moduleListeners.get(event).add(handler);
        },
        off(event, handler) { moduleListeners.get(event)?.delete(handler); },
        emit(event, payload) {
            for (const handler of moduleListeners.get(event) || []) handler(payload);
        }
    };

    const friends = new FriendsManager({ modules });
    // core.network does not exist yet, exactly as on a cold start.
    await friends.init();

    emitters['core.network'] = makeEmitter();
    modules.emit('module:loaded', { id: 'core.network' });

    emitters['core.network'].emit('friend-event', {
        senderPublicKey: 'asker-key',
        event: { event: 'request', from: 'asker-key', message: 'hi', timestamp: 1 }
    });

    assert.deepEqual(
        friends.getFriendRequests().incoming.map((r) => r.publicKey),
        ['asker-key'],
        'a request arriving after core.network loads must still be recorded'
    );

    // Re-binding on a later load must not double-deliver.
    modules.emit('module:loaded', { id: 'core.network' });
    assert.equal(emitters['core.network'].listeners.get('friend-event').size, 1);

    friends.destroy();
    assert.equal(emitters['core.network'].listeners.get('friend-event').size, 0);
    assert.equal(moduleListeners.get('module:loaded').size, 0,
        'destroy releases the module-load hook');
});

test('the window binds its roster sources once core.network arrives', (t) => {
    // core.ui initializes before core.network and core.presence, so binding
    // only in init() subscribed to nothing on a cold boot and an open window
    // never noticed a peer joining or leaving.
    const previousDocument = globalThis.document;
    const previousWindow = globalThis.window;
    const doc = new Doc();
    globalThis.document = doc;
    globalThis.window = { innerWidth: 1280, innerHeight: 720 };

    const netListeners = new Map();
    const net = {
        api: {
            getPeers: () => [],
            on(event, cb) {
                if (!netListeners.has(event)) netListeners.set(event, new Set());
                netListeners.get(event).add(cb);
            },
            off(event, cb) { netListeners.get(event)?.delete(cb); }
        }
    };
    const present = {};
    const moduleListeners = new Map();
    const grid = {
        modules: {
            get: (id) => present[id] || null,
            on(event, handler) {
                if (!moduleListeners.has(event)) moduleListeners.set(event, new Set());
                moduleListeners.get(event).add(handler);
            },
            off(event, handler) { moduleListeners.get(event)?.delete(handler); },
            emit(event, payload) {
                for (const handler of moduleListeners.get(event) || []) handler(payload);
            }
        }
    };

    const view = new FriendsWindow(grid);
    t.after(() => {
        view.destroy();
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
    });

    // core.network does not exist yet, exactly as on a cold boot.
    view.init({ registerKind() {}, unregisterKind() {}, windows: new Set() });
    assert.equal(netListeners.size, 0);

    present['core.network'] = net;
    grid.modules.emit('module:loaded', { id: 'core.network' });

    assert.equal(netListeners.get('peer-joined')?.size, 1);
    assert.equal(netListeners.get('peer-left')?.size, 1);

    // A later load must not stack duplicates.
    grid.modules.emit('module:loaded', { id: 'core.network' });
    assert.equal(netListeners.get('peer-joined').size, 1);

    view.destroy();
    assert.equal(netListeners.get('peer-joined').size, 0);
});

test('the selected tab is written into the params reconstruction reads', async (t) => {
    // WindowManager serializes `kind` + `params` when a window is placed into
    // 3D space. Keeping the tab only in the DOM meant a placed copy came back
    // on whatever tab it was first opened with.
    const { view, open } = harness(t, { blocked: ['blocked-key'] });
    const { root, options } = open();

    assert.equal(options.params.tab, 'friends', 'the initial tab is recorded');

    [...root.find('friends-tab')].find((b) => b.textContent.startsWith('Blocked')).onclick();
    assert.equal(root.dataset.tab, 'blocked');
    assert.equal(options.params.tab, 'blocked', 'clicking a tab updates the serialized params');

    options.setTab('requests');
    assert.equal(options.params.tab, 'requests', 'setTab updates them too');

    // A re-render driven from outside must not lose the association.
    view._onRosterChanged();
    await flushRender();
    assert.equal(options.params.tab, 'requests');

    // Rebuilding from those params restores the tab.
    const rebuilt = view._buildOptions({ ...options.params });
    assert.equal(rebuilt.content.dataset.tab, 'requests');
});

test('a request for someone offline is queued and sent when they appear', async () => {
    const stored = {};
    const netListeners = new Map();
    let peers = [];
    const sent = [];
    const network = {
        api: {
            getPeerByPublicKey: (key) => peers.find((p) => p.publicKey === key) || null,
            sendFriendEvent: async (peerId, payload) => { sent.push([peerId, payload.event]); },
            on(event, cb) {
                if (!netListeners.has(event)) netListeners.set(event, new Set());
                netListeners.get(event).add(cb);
            },
            off(event, cb) { netListeners.get(event)?.delete(cb); }
        }
    };
    const modules = {
        get: (id) => {
            if (id === 'core.storage') {
                return {
                    api: {
                        getUserSettings: async () => ({}),
                        setUserSetting: async (key, value) => { stored[key] = value; }
                    }
                };
            }
            return id === 'core.network' ? network : null;
        },
        on() {}, off() {}, emit() {}
    };

    const friends = new FriendsManager({ modules });
    await friends.init();

    // Nobody on the network: the paste-a-key case the UI advertises.
    assert.equal(await friends.sendFriendRequest('absent-key', 'hello'), 'queued');
    assert.deepEqual(sent, [], 'nothing could be delivered yet');
    assert.equal(friends.getFriendRequests().outgoing[0].undelivered, true);
    assert.deepEqual(stored.friendRequests.pending, { 'absent-key': 'hello' },
        'the queue survives a restart');

    // They show up.
    peers = [{ id: 'peer-1', publicKey: 'absent-key' }];
    for (const cb of netListeners.get('peer-joined')) cb({ publicKey: 'absent-key' });
    await new Promise((resolve) => setTimeout(resolve, 10));

    assert.deepEqual(sent, [['peer-1', 'request']], 'the queued request goes out');
    assert.equal(friends.getFriendRequests().outgoing[0].undelivered, false);
    assert.deepEqual(stored.friendRequests.pending, {});

    // Someone already reachable is delivered immediately.
    peers.push({ id: 'peer-2', publicKey: 'present-key' });
    assert.equal(await friends.sendFriendRequest('present-key'), 'sent');
    assert.deepEqual(sent.at(-1), ['peer-2', 'request']);

    // Withdrawing drops the queued send too.
    await friends.sendFriendRequest('gone-key');
    assert.equal(friends.cancelFriendRequest('gone-key'), true);
    assert.equal(friends.pendingRequestMessages.has('gone-key'), false);
});

test('cancelling a sent request drops it without touching incoming ones', async () => {
    const stored = {};
    const grid = {
        modules: {
            get: (id) => (id === 'core.storage'
                ? {
                    api: {
                        getUserSettings: async () => ({}),
                        setUserSetting: async (key, value) => { stored[key] = value; }
                    }
                }
                : null),
            emit() {}
        }
    };
    const friends = new FriendsManager(grid);
    await friends.init();

    friends.outgoingRequests.set('asked', Date.now());
    friends.incomingRequests.set('asker', { message: '', timestamp: Date.now() });

    const events = [];
    friends.on('request-cancelled', (payload) => events.push(payload.publicKey));

    assert.equal(friends.cancelFriendRequest('nobody'), false);
    assert.equal(friends.cancelFriendRequest('asked'), true);
    assert.deepEqual(events, ['asked']);
    assert.deepEqual(friends.getFriendRequests().outgoing, []);
    assert.equal(friends.getFriendRequests().incoming.length, 1,
        'withdrawing a sent request must leave incoming ones alone');
});

test('friend presence ticks use bounded lastSeen checkpoints without flooding settings', async () => {
    const writes = [];
    const grid = {
        modules: {
            get: (id) => (id === 'core.storage'
                ? {
                    api: {
                        getUserSettings: async () => ({
                            friends: [{
                                publicKey: 'friend-key',
                                status: 'offline',
                                activity: null,
                                lastSeen: 1
                            }]
                        }),
                        setUserSetting: async (key, value) => {
                            writes.push({ key, value });
                            return true;
                        }
                    }
                }
                : null),
            on() {},
            off() {},
            emit() {}
        }
    };
    const friends = new FriendsManager(grid);
    await friends.init();

    friends._handlePresenceChange({
        publicKey: 'friend-key',
        availability: 'online',
        activity: { label: 'Layer 0' },
        lastUpdate: 10
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(writes.map(({ key }) => key),
        ['friends', 'friendRequests', 'blockedUsers'],
        'the transition online is durable');

    writes.length = 0;
    for (let tick = 11; tick <= 30; tick++) {
        friends._handlePresenceChange({
            publicKey: 'friend-key',
            availability: 'online',
            activity: { label: 'Layer 0' },
            lastUpdate: tick
        });
    }
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(writes, [],
        'movement ticks with the same roster state never enqueue settings writes');
    assert.equal(friends.friends.get('friend-key').lastSeen, 30,
        'the in-memory roster still tracks the newest packet');

    friends._lastPresencePersistAt = 0;
    friends._handlePresenceChange({
        publicKey: 'friend-key',
        availability: 'online',
        activity: { label: 'Layer 0' },
        lastUpdate: 31
    });
    friends._handlePresenceChange({
        publicKey: 'friend-key',
        availability: 'online',
        activity: { label: 'Layer 0' },
        lastUpdate: 32
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(writes.map(({ key }) => key),
        ['friends', 'friendRequests', 'blockedUsers'],
        'an unchanged roster periodically checkpoints the latest lastSeen once');
    assert.equal(writes[0].value[0].lastSeen, 32,
        'the checkpoint durably captures the newest lastSeen available to its queued write');

    writes.length = 0;
    friends._handlePresenceChange({
        publicKey: 'friend-key',
        availability: 'away',
        activity: { label: 'Layer 0' },
        lastUpdate: 33
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(writes.map(({ key }) => key),
        ['friends', 'friendRequests', 'blockedUsers'],
        'a real status transition still persists');
});

test('the add section shows your own key with a way to copy it', async (t) => {
    const selfKey = '04bb7ca0308b1111111111111111111159e7a6';
    const { view, calls } = harness(t, { selfKey });
    const section = view._buildAddSection(null);
    assert.match(section.text, /Swap public keys/);
    const [value] = section.find('friends-own-key-value');
    assert.equal(value.textContent, '04bb7ca0308b…59e7a6');

    const previous = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    t.after(() => Object.defineProperty(globalThis, 'navigator', previous));
    const copied = [];
    const clipboard = { writeText: async (text) => { copied.push(text); } };
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard } });
    await section.button('Copy').onclick();
    assert.deepEqual(copied, [selfKey]);
    assert.ok(calls.some(([kind, text]) => kind === 'notify' && /copied/.test(text)));

    clipboard.writeText = async () => { throw new Error('denied'); };
    await section.button('Copy').onclick();
    assert.equal(value.textContent, selfKey, 'a refused clipboard leaves the full key selectable');
});
