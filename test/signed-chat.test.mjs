// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';

import { DirectMessageManager } from '../src/modules/core/chat/DirectMessageManager.js';
import { RoomChatManager, getLayerChatRoomId } from '../src/modules/core/network/RoomChatManager.js';
import { CryptoManager } from '../src/modules/core/crypto/CryptoManager.js';
import { PartyManager } from '../src/modules/core/spaces/PartyManager.js';
import { ChatPanel, normalizeChatTab, placeClearOfWidgets } from '../src/modules/core/ui/ChatPanel.js';

function eventBusApi(extra = {}) {
    const handlers = new Map();
    return {
        handlers,
        on(event, callback) { handlers.set(event, callback); },
        off(event, callback) {
            if (handlers.get(event) === callback) handlers.delete(event);
        },
        ...extra
    };
}

test('chat history bottom tracking drives the jump-to-latest control', async () => {
    const panel = new ChatPanel({ modules: { get: () => null } });
    const messages = {
        scrollHeight: 900,
        clientHeight: 300,
        scrollTop: 0
    };
    const jumpToLatest = { hidden: true };

    panel._syncJumpToLatest(messages, jumpToLatest);
    assert.equal(jumpToLatest.hidden, false,
        'the control appears when the reader is away from the latest message');

    messages.scrollTop = 576;
    panel._syncJumpToLatest(messages, jumpToLatest);
    assert.equal(jumpToLatest.hidden, true,
        'the control disappears within the bottom threshold');

    messages.scrollTop = 120;
    panel._scrollMessagesToBottom(messages, jumpToLatest);
    assert.equal(messages.scrollTop, 900);
    assert.equal(jumpToLatest.hidden, true);

    messages.scrollHeight = 0;
    messages.scrollTop = 0;
    panel._scrollMessagesToBottom(messages, jumpToLatest, { defer: true });
    messages.scrollHeight = 1200;
    await Promise.resolve();
    assert.equal(messages.scrollTop, 1200,
        'opening a detached window retries after its message list has layout');
});

test('chat history anchors a retained visible message when the 200-row window advances', () => {
    const panel = new ChatPanel({ modules: { get: () => null } });
    const messages = {
        scrollHeight: 200,
        clientHeight: 100,
        scrollTop: 50,
        children: [],
        getBoundingClientRect: () => ({ top: 0, bottom: 100 })
    };
    const row = (messageId, contentTop) => ({
        dataset: { messageId },
        getBoundingClientRect: () => ({
            top: contentTop - messages.scrollTop,
            bottom: contentTop - messages.scrollTop + 40
        })
    });
    messages.children = [
        row('message-1', 0),
        row('message-2', 50),
        row('message-3', 100)
    ];

    const anchor = panel._captureMessageViewportAnchor(messages, [
        { id: 'message-2' },
        { id: 'message-3' },
        { id: 'message-4' }
    ]);
    assert.deepEqual(anchor, { messageId: 'message-2', offset: 0 });

    messages.children = [
        row('message-2', 0),
        row('message-3', 50),
        row('message-4', 100)
    ];
    assert.equal(panel._restoreMessageViewportAnchor(messages, anchor), true);
    assert.equal(messages.scrollTop, 0,
        'the retained message stays at the same viewport offset after the first row drops');
});

test('chat tabs normalize layer, party, and whisper targets and persist unique tabs', () => {
    assert.equal(getLayerChatRoomId('OWNER-KEY', -1), 'layer--1');
    assert.equal(getLayerChatRoomId('OWNER-KEY', 3), 'layer-owner-key-3');
    const roomFor = (context, currentKey, activeLayer) => new RoomChatManager({
        modules: { get: (id) => id === 'core.spaces'
            ? { api: { getContext: () => context, getActiveLayer: () => activeLayer } }
            : id === 'core.users'
                ? { api: { getCurrentUser: () => ({ publicKey: currentKey }) } }
                : null }
    }).getActiveRoomId();
    assert.equal(roomFor({ type: 'personal', targetLayer: 3 }, 'owner-key', 3),
        roomFor({ type: 'visiting', owner: 'owner-key', targetLayer: 3 }, 'visitor-key', -2),
        'the layer owner and a visitor resolve the same channel');
    assert.deepEqual(normalizeChatTab({ type: 'whisper', target: 'peer-key', title: 'Peer' }), {
        id: 'dm:peer-key',
        type: 'dm',
        publicKey: 'peer-key',
        title: 'Peer',
        draft: ''
    });

    const persisted = new Map();
    const windowManager = {
        kinds: new Map(),
        windows: new Set(),
        registerKind(kind, builder) {
            this.kinds.set(kind, builder);
            return () => this.kinds.delete(kind);
        }
    };
    const ui = { api: {}, manager: {}, windowManager };
    const modules = new Map([
        ['core.ui', ui],
        ['core.storage', { api: {
            get: (key, fallback) => structuredClone(persisted.get(key) ?? fallback),
            set: (key, value) => persisted.set(key, structuredClone(value))
        } }]
    ]);
    const panel = new ChatPanel({ modules: { get: (id) => modules.get(id) } });
    panel._renderAll = () => {};
    panel._registerWindowKind();
    panel._installApi();
    assert.equal(typeof ui.api.openChat, 'function');
    assert.ok(windowManager.kinds.has('chat'));

    panel._openTab({ type: 'layer', roomId: 'layer-owner-key-3', title: 'Studio' });
    panel._openTab({ type: 'party', partyId: 'party-1', title: 'Party' });
    panel._openTab({ type: 'whisper', target: 'peer-key', title: 'Peer' });
    panel._openTab({ type: 'dm', publicKey: 'peer-key', title: 'Peer renamed' });
    assert.equal(panel.tabs.length, 3, 'the same DM and whisper share one tab');
    assert.equal(panel.activeTabId, 'dm:peer-key');
    assert.equal(persisted.get('chatWindow:v1').tabs.length, 3);

    assert.equal(panel._moveTabNextTo('dm:peer-key', 'layer:layer-owner-key-3', false), true);
    assert.deepEqual(panel.tabs.map((tab) => tab.id), [
        'dm:peer-key',
        'layer:layer-owner-key-3',
        'party:party-1'
    ]);
    assert.deepEqual(persisted.get('chatWindow:v1').tabs.map((tab) => tab.id),
        panel.tabs.map((tab) => tab.id), 'drag order is persisted');
    assert.equal(panel.activeTabId, 'dm:peer-key', 'reordering preserves the active tab');
    assert.equal(panel._moveTabNextTo('missing', 'party:party-1', true), false);
});

function layerChatFixture(saved = new Map()) {
    let context = { type: 'personal', targetLayer: 1 };
    let layers = [{ id: 1, name: 'Studio', loaded: true }];
    const handlers = new Map();
    const messages = new Map();
    const renders = [];
    const ui = { api: {}, windowManager: { windows: new Set(), create() {
        assert.fail('joining a layer must not open a chat window');
    } } };
    const modules = new Map([
        ['core.ui', ui],
        ['core.users', { api: { getCurrentUser: () => ({ publicKey: 'owner' }) } }],
        ['core.spaces', { api: {
            getContext: () => context,
            listLayers: () => layers,
            getLayerInfo: (id) => layers.find((layer) => layer.id === id)
        } }],
        ['core.network', { api: { chat: eventBusApi({
            getRoomState: (roomId) => ({ messages: messages.get(roomId) || [] })
        }) } }],
        ['core.storage', { api: {
            get: (key, fallback) => structuredClone(saved.get(key) ?? fallback),
            set: (key, value) => saved.set(key, structuredClone(value))
        } }]
    ]);
    const grid = { modules: {
        get: (id) => modules.get(id),
        on: (event, callback) => handlers.set(event, callback)
    } };
    const createPanel = () => {
        const panel = new ChatPanel(grid);
        for (const method of ['_injectStyles', '_registerWindowKind', '_buildToggle']) panel[method] = () => {};
        panel._renderAll = (options) => renders.push(options);
        panel.init();
        return panel;
    };
    let panel = createPanel();
    return {
        get panel() { return panel; },
        grid, saved, messages, renders, handlers,
        reload() {
            panel._persistState();
            panel = createPanel();
            return panel;
        },
        change(nextContext, nextLayers = []) {
            context = nextContext;
            layers = nextLayers;
            handlers.get('context:changed')();
        }
    };
}

test('layer joins add background chat tabs without opening the window or changing conversations', () => {
    const { panel, change, renders, handlers } = layerChatFixture();
    assert.equal(panel.activeTabId, 'layer:layer-owner-1');
    assert.equal(panel.tabs[0].autoJoined, true);
    panel._openTab({ type: 'dm', publicKey: 'friend', draft: 'still typing' });
    renders.length = 0;

    change({ type: 'visiting', owner: 'host', targetLayer: 3 }, [
        { id: 2, name: 'Background', loaded: true },
        { id: 4, name: 'Unloaded', loaded: false }
    ]);
    assert.equal(panel.activeTabId, 'dm:friend');
    assert.equal(panel._activeTab().draft, 'still typing');
    assert.ok(panel.tabs.some((tab) => tab.roomId === 'layer-host-3'));
    assert.ok(panel.tabs.some((tab) => tab.roomId === 'layer-owner-2'));
    assert.ok(!panel.tabs.some((tab) => tab.roomId === 'layer-owner-4'));
    assert.ok(!panel.tabs.some((tab) => tab.roomId === 'layer-owner-1'), 'unused departed tab is removed');
    handlers.get('layer:runtime-loaded')();
    handlers.get('module:reloaded')({ id: 'core.network' });
    assert.equal(panel.tabs.filter((tab) => tab.roomId === 'layer-host-3').length, 1);
    assert.ok(renders.every((options) => !options?.focus && !options?.scroll));
});

test('leaving layers retains interacted tabs, drafts, unread messages, and history across UI reload', () => {
    for (const reason of ['interaction', 'draft', 'unread', 'history', 'manual']) {
        const { panel, change, messages, grid } = layerChatFixture();
        const first = panel.tabs[0];
        if (reason === 'interaction') panel._switchTab(first.id);
        if (reason === 'draft') first.draft = 'unfinished';
        if (reason === 'unread') panel._handleRoomUpdate({ roomId: first.roomId, remote: true });
        if (reason === 'history') messages.set(first.roomId, [{ id: 'received', text: 'hello' }]);
        if (reason === 'manual') panel._openTab(first);
        change({ type: 'personal', targetLayer: 2 }, [{ id: 2, loaded: true }]);
        assert.ok(panel.tabs.includes(first), `${reason} keeps its tab when leaving`);
        if (reason === 'unread') {
            assert.equal(panel.unread.get(first.id), 1, 'a closed window still counts incoming messages');
        } else {
            const restored = new ChatPanel(grid);
            restored._loadState();
            restored._syncLayerTabs();
            assert.ok(restored.tabs.some((tab) => tab.id === first.id), `${reason} survives reload`);
        }
    }
});

test('manually closed layer tabs stay closed until rejoin or a new incoming message', () => {
    const { panel, change, handlers } = layerChatFixture();
    const first = panel.tabs[0];
    panel._closeTab(first.id);
    handlers.get('layer:renamed')();
    assert.ok(!panel.tabs.some((tab) => tab.id === first.id));
    panel._handleRoomUpdate({ roomId: first.roomId, remote: true });
    assert.ok(panel.tabs.some((tab) => tab.id === first.id));
    assert.equal(panel.unread.get(first.id), 1);
    panel._closeTab(first.id);
    change({ type: 'plaza' });
    change({ type: 'personal', targetLayer: 1 }, [{ id: 1, loaded: true }]);
    assert.ok(panel.tabs.some((tab) => tab.id === first.id));
});

test('automatic layer tabs preserve their cleanup state and respect the tab limit', () => {
    const { panel, grid, change } = layerChatFixture();
    const restored = new ChatPanel(grid);
    restored._loadState();
    assert.equal(restored.tabs[0].autoJoined, true);
    change({ type: 'plaza' });
    restored._syncLayerTabs();
    assert.ok(!restored.tabs.some((tab) => tab.roomId === 'layer-owner-1'));
    for (let i = panel.tabs.length; i < 32; i++) panel._openTab({ type: 'dm', publicKey: `friend-${i}` });
    const active = panel.activeTabId;
    change({ type: 'personal', targetLayer: 5 }, [{ id: 5, loaded: true }]);
    assert.equal(panel.tabs.length, 32);
    assert.equal(panel.activeTabId, active);
});

test('closed layer tabs remain closed across UI reload, including an empty tab strip', () => {
    const fixture = layerChatFixture();
    let { panel } = fixture;
    const first = panel.tabs[0];
    panel._closeTab(first.id);
    panel = fixture.reload();
    assert.ok(!panel.tabs.some((tab) => tab.id === first.id));
    fixture.handlers.get('module:reloaded')({ id: 'core.spaces' });
    assert.ok(!panel.tabs.some((tab) => tab.id === first.id));

    for (const tab of [...panel.tabs]) panel._closeTab(tab.id);
    assert.equal(panel.tabs.length, 0, 'closing the last tab does not recreate the current layer');
    panel = fixture.reload();
    assert.equal(panel.tabs.length, 0, 'default-tab initialization respects saved suppression');
    panel._handleRoomUpdate({ roomId: first.roomId, remote: true });
    assert.ok(panel.tabs.some((tab) => tab.id === first.id));
    assert.equal(panel.unread.get(first.id), 1, 'an incoming message still restores the tab');
    assert.equal(panel.activeTabId, first.id, 'the first restored tab can be selected from an empty strip');
    panel._closeTab(first.id);
    panel = fixture.reload();
    fixture.change({ type: 'plaza' });
    fixture.change({ type: 'personal', targetLayer: 1 }, [{ id: 1, loaded: true }]);
    assert.ok(panel.tabs.some((tab) => tab.id === first.id), 'an actual rejoin restores the tab');
});

test('manual and incoming conversations evict only unused background tabs at capacity', () => {
    for (const kind of ['manual-layer', 'manual-dm', 'incoming-dm', 'incoming-party', 'incoming-layer']) {
        const fixture = layerChatFixture();
        const { panel, messages } = fixture;
        fixture.change({ type: 'personal', targetLayer: 1 },
            Array.from({ length: 40 }, (_, i) => ({ id: i + 1, loaded: true })));
        assert.equal(panel.tabs.length, 32);
        const active = panel.activeTabId;
        const protectedTabs = panel.tabs.slice(0, 5);
        panel._retainTab(protectedTabs[1]);
        protectedTabs[2].draft = 'unfinished';
        panel.unread.set(protectedTabs[3].id, 1);
        messages.set(protectedTabs[4].roomId, [{ id: 'history', text: 'keep me' }]);
        const closed = panel.tabs.at(-1);
        panel._closeTab(closed.id);
        panel._openTab({ type: 'dm', publicKey: 'existing' }, { activate: false });
        const evicted = panel.tabs.find((tab) => !protectedTabs.includes(tab) && tab.autoJoined);
        fixture.renders.length = 0;

        let targetId;
        if (kind === 'manual-layer') {
            targetId = panel._openTab({ type: 'layer', roomId: 'layer-owner-40' })?.id;
        } else if (kind === 'manual-dm') {
            targetId = panel._openTab({ type: 'dm', publicKey: 'new-friend' })?.id;
        } else if (kind === 'incoming-dm') {
            panel._handleDirectMessage({ publicKey: 'new-friend', message: { direction: 'in' } });
            targetId = 'dm:new-friend';
        } else if (kind === 'incoming-party') {
            panel._handlePartyMessage({ partyId: 'party-1', message: { direction: 'in' } });
            targetId = 'party:party-1';
        } else {
            panel._handleRoomUpdate({ roomId: closed.roomId, remote: true });
            targetId = closed.id;
        }

        assert.ok(panel.tabs.some((tab) => tab.id === targetId), `${kind} is admitted`);
        assert.equal(panel.tabs.length, 32);
        assert.ok(!panel.tabs.includes(evicted), `${kind} evicts the first unused background tab`);
        assert.ok(protectedTabs.every((tab) => panel.tabs.includes(tab)),
            'selected, interacted, drafted, unread, and historical tabs are preserved');
        if (kind.startsWith('incoming')) {
            assert.equal(panel.activeTabId, active);
            assert.equal(panel.unread.get(targetId), 1);
            assert.ok(fixture.renders.every((options) => !options?.focus && !options?.scroll));
        } else {
            assert.equal(panel.activeTabId, targetId);
        }
        panel._syncLayerTabs();
        assert.ok(!panel.tabs.some((tab) => tab.id === evicted.id), 'sync does not restore the evicted tab');
        assert.ok(!fixture.reload().tabs.some((tab) => tab.id === evicted.id),
            'reload does not restore the evicted tab');
    }
});

test('the tab limit still protects conversations when no unused automatic tab can be evicted', () => {
    const { panel, change } = layerChatFixture();
    change({ type: 'personal', targetLayer: 1 },
        Array.from({ length: 40 }, (_, i) => ({ id: i + 1, loaded: true })));
    for (const tab of panel.tabs) panel._retainTab(tab);
    const before = [...panel.tabs];
    assert.equal(panel._openTab({ type: 'dm', publicKey: 'new-friend' }), null);
    assert.deepEqual(panel.tabs, before);
});

test('joining a current layer at capacity replaces only an unused background tab', () => {
    for (const type of ['personal', 'visiting']) {
        const fixture = layerChatFixture();
        const { panel, messages } = fixture;
        const layers = Array.from({ length: 40 }, (_, i) => ({ id: i + 1, loaded: true }));
        fixture.change({ type: 'personal', targetLayer: 1 }, layers);
        const protectedTabs = panel.tabs.slice(0, 5);
        panel._retainTab(protectedTabs[1]);
        protectedTabs[2].draft = 'unfinished';
        panel.unread.set(protectedTabs[3].id, 1);
        messages.set(protectedTabs[4].roomId, [{ id: 'history' }]);
        const selected = panel.activeTabId;
        const evicted = panel.tabs[5];
        fixture.renders.length = 0;

        fixture.change({ type, owner: type === 'visiting' ? 'host' : 'owner', targetLayer: 41 },
            type === 'personal' ? [...layers, { id: 41, loaded: true }] : layers);
        const roomId = `layer-${type === 'visiting' ? 'host' : 'owner'}-41`;
        assert.ok(panel.tabs.some((tab) => tab.roomId === roomId), `${type} layer gets its tab`);
        assert.equal(panel.tabs.length, 32);
        assert.equal(panel.activeTabId, selected);
        assert.ok(protectedTabs.every((tab) => panel.tabs.includes(tab)));
        assert.ok(!panel.tabs.includes(evicted));
        assert.ok(fixture.renders.every((options) => !options?.focus && !options?.scroll));
        panel._syncLayerTabs();
        assert.equal(panel.tabs.filter((tab) => tab.roomId === roomId).length, 1);
        assert.ok(!fixture.reload().tabs.some((tab) => tab.id === evicted.id));
    }
});

test('capacity-skipped layers retry after reload and when closing a tab frees room', () => {
    const fixture = layerChatFixture();
    let { panel } = fixture;
    for (const tab of panel.tabs) panel._retainTab(tab);
    while (panel.tabs.length < 32) panel._openTab({ type: 'dm', publicKey: `friend-${panel.tabs.length}` });
    const selected = panel.activeTabId;
    fixture.change({ type: 'personal', targetLayer: 5 }, [{ id: 5, loaded: true }]);
    assert.ok(!panel.tabs.some((tab) => tab.roomId === 'layer-owner-5'));
    assert.ok(!panel._joinedLayerRooms.has('layer-owner-5'), 'a skipped room is not suppressed');
    panel = fixture.reload();
    assert.ok(!panel._joinedLayerRooms.has('layer-owner-5'));
    panel._closeTab(panel.tabs[0].id);
    const added = panel.tabs.find((tab) => tab.roomId === 'layer-owner-5');
    assert.ok(added, 'the waiting current layer takes the freed slot');
    assert.equal(panel.tabs.length, 32);
    assert.equal(panel.activeTabId, selected);
    panel._closeTab(added.id);
    assert.ok(!fixture.reload().tabs.some((tab) => tab.id === added.id),
        'closing the admitted tab is still respected across reload');
});

test('chat message authors expose standard user context menus', () => {
    const shownMenus = [];
    const peer = { id: 'peer-1', publicKey: 'peer-key', name: 'Peer' };
    const ui = { api: {
        showContextMenu: (x, y, items, context) => shownMenus.push({ x, y, items, context }),
        showUserProfile() {}
    } };
    const network = { api: {
        getPeerByPublicKey: (publicKey) => publicKey === peer.publicKey ? peer : null,
        buildPeerContextMenu: (target) => ({
            menuItems: [{ header: target.name }, { label: 'Send Message' }]
        })
    } };
    const users = { api: {
        getCurrentUser: () => ({ publicKey: 'own-key', name: 'Own User' })
    } };
    const directChat = { api: {
        getThread: () => [
            { id: 'out', text: 'hello', timestamp: 1, direction: 'out', verified: true },
            { id: 'in', text: 'hi', timestamp: 2, direction: 'in', verified: true }
        ]
    } };
    const modules = new Map([
        ['core.ui', ui],
        ['core.network', network],
        ['core.users', users],
        ['core.chat', directChat]
    ]);
    const panel = new ChatPanel({ modules: { get: (id) => modules.get(id) } });

    const messages = panel._messagesFor({ type: 'dm', publicKey: peer.publicKey });
    assert.deepEqual(messages.map((message) => message.publicKey), ['own-key', 'peer-key']);

    panel._showUserContextMenu(24, 48, { publicKey: peer.publicKey, name: peer.name });
    assert.deepEqual(shownMenus[0].items.map((item) => item.header || item.label),
        ['Peer', 'Send Message']);
    assert.deepEqual(shownMenus[0].context, { publicKey: peer.publicKey, source: 'chat' });

    panel._showUserContextMenu(12, 18, { publicKey: 'own-key', name: 'Own User' });
    assert.deepEqual(shownMenus[1].items.filter((item) => item.label).map((item) => item.label),
        ['View Profile', 'Customize Avatar']);
});

test('chat launcher stays visible while the chat window is open and retitles itself', () => {
    const windows = new Set();
    const panel = new ChatPanel({
        modules: {
            get: (id) => id === 'core.ui' ? { windowManager: { windows } } : null
        }
    });
    const badge = { hidden: false, textContent: '' };
    const attributes = new Map();
    panel.toggleButton = {
        hidden: false,
        title: '',
        setAttribute(name, value) { attributes.set(name, value); },
        querySelector: () => badge
    };
    const chatWindow = { kind: 'chat', entityId: null };

    panel._syncToggle();
    assert.equal(panel.toggleButton.hidden, false);
    assert.equal(panel.toggleButton.title, 'Open chat');

    windows.add(chatWindow);
    panel._syncToggle();
    assert.equal(panel.toggleButton.hidden, false,
        'the launcher outlives the window it opened');
    assert.equal(panel.toggleButton.title, 'Close chat',
        'the button that opened chat says what its next click does');
    assert.equal(attributes.get('aria-label'), 'Close chat');

    chatWindow.minimized = true;
    panel._syncToggle();
    assert.equal(panel.toggleButton.title, 'Show chat',
        'a minimized window comes back up rather than closing again');
    chatWindow.minimized = false;

    chatWindow.entityId = 'chat-anchor';
    panel._syncToggle();
    assert.equal(panel.toggleButton.hidden, false);
    assert.equal(panel.toggleButton.title, 'Bring chat back to the desktop');

    windows.delete(chatWindow);
    panel._syncToggle();
    assert.equal(panel.toggleButton.hidden, false);
    assert.equal(panel.toggleButton.title, 'Open chat');
});

test('a new chat window opens clear of the launcher that opened it', () => {
    const circle = (top) => ({ left: 1212, top, right: 1260, bottom: top + 48, width: 48, height: 48 });
    const desired = { x: 692, y: 252, width: 560, height: 440 };

    assert.deepEqual(placeClearOfWidgets(desired, [circle(652)]), { x: 692, y: 202 },
        'the window lifts above the launcher rather than under its Send button');

    assert.deepEqual(placeClearOfWidgets({ ...desired, height: 300 }, [circle(652)]),
        { x: 692, y: 252 },
        'a window already clear of the widgets keeps the placement it asked for');

    const rail = [circle(420), circle(478), circle(536), circle(594), circle(652)];
    assert.deepEqual(placeClearOfWidgets(desired, rail), { x: 642, y: 252 },
        'a rail with no headroom above it moves the window beside the whole rail');

    assert.deepEqual(placeClearOfWidgets(desired, [circle(652), { width: 0, height: 0 }]),
        { x: 692, y: 202 },
        'a hidden or grouped-away widget measures zero and blocks nothing');

    assert.deepEqual(
        placeClearOfWidgets({ x: 20, y: 20, width: 1240, height: 680 }, [circle(420)]),
        { x: 20, y: 20 },
        'a window with nowhere to go keeps the placement it asked for');

    assert.deepEqual(placeClearOfWidgets(desired, []), { x: 692, y: 252 },
        'no widgets, no adjustment');
});

test('chat measures visible blockers across the panel and circular widget layers', () => {
    const rects = [
        { left: 20, top: 20, right: 340, bottom: 220, width: 320, height: 200 },
        { left: 1132, top: 851, right: 1180, bottom: 899, width: 48, height: 48 }
    ];
    const widgetManager = {
        list: () => rects.map((rect) => ({
            el: { getBoundingClientRect: () => rect }
        }))
    };
    const panel = new ChatPanel({
        modules: { get: (id) => id === 'core.ui' ? { widgetManager } : null }
    });

    assert.deepEqual(panel._widgetRects(), rects);
});

test('chat launcher retracts a placed chat window back to the desktop', async () => {
    const windows = new Set();
    const windowManager = {
        windows,
        registerKind() { return () => {}; }
    };
    const panel = new ChatPanel({
        modules: {
            get: (id) => id === 'core.ui' ? { windowManager } : null
        }
    });
    panel._ensureDefaultTab = () => {};
    let focused = 0;
    panel._focusComposer = () => { focused++; };
    const badge = { hidden: false, textContent: '' };
    panel.toggleButton = {
        hidden: false,
        title: '',
        setAttribute() {},
        querySelector: () => badge
    };
    let activated = 0;
    let retracted = 0;
    const chatWindow = {
        kind: 'chat',
        entityId: 'chat-anchor',
        activate() { activated++; },
        async toggle3D() {
            retracted++;
            this.entityId = null;
        }
    };
    windows.add(chatWindow);

    const opened = panel.open();
    assert.equal(opened, chatWindow);
    assert.equal(retracted, 1);
    assert.equal(panel.toggleButton.hidden, false,
        'the launcher stays put while the placed window is retracting');

    await Promise.resolve();
    await Promise.resolve();
    assert.equal(chatWindow.entityId, null);
    assert.equal(activated, 1);
    assert.equal(focused, 1);
    assert.equal(panel.toggleButton.hidden, false,
        'the launcher remains once chat is usable on the desktop');
    assert.equal(panel.toggleButton.title, 'Close chat');
});

test('the chat launcher closes the window it opened', () => {
    const windows = new Set();
    const created = [];
    const windowManager = {
        windows,
        registerKind() { return () => {}; },
        create(options) {
            const win = { ...options, kind: options.kind, entityId: null, minimized: false };
            win.close = () => { windows.delete(win); };
            win.activate = () => { activated++; };
            windows.add(win);
            created.push(win);
            return win;
        }
    };
    const panel = new ChatPanel({
        modules: {
            get: (id) => id === 'core.ui' ? { windowManager } : null
        }
    });
    panel._ensureDefaultTab = () => {};
    panel._focusComposer = () => {};
    panel._buildWindowOptions = () => ({ width: 560, height: 440 });
    panel._widgetRects = () => [];
    let activated = 0;

    const previousWindow = globalThis.window;
    globalThis.window = { innerWidth: 1280, innerHeight: 800 };
    try {
        const opened = panel.toggle();
        assert.equal(created.length, 1, 'the first click opens chat');
        assert.equal(windows.has(opened), true);

        assert.equal(panel.toggle(), null, 'the second click closes it');
        assert.equal(windows.size, 0);
        assert.equal(created.length, 1, 'closing does not open a replacement');

        panel.toggle();
        assert.equal(created.length, 2, 'and the next click opens chat again');

        created[1].minimized = true;
        panel.toggle();
        assert.equal(activated, 1, 'a minimized window is restored, not closed');
        assert.equal(windows.size, 1);
        assert.equal(created.length, 2);
    } finally {
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
    }
});

test('crypto signatures verify the original envelope and reject tampering', async () => {
    const cryptoManager = new CryptoManager({ modules: { get: () => null } });
    await cryptoManager.generateKeyPair();
    const signed = await cryptoManager.sign({
        type: 'direct-chat',
        payload: { text: 'hello', from: 'a', to: 'b' },
        timestamp: 42
    });

    assert.equal(await cryptoManager.verify(signed), true);
    assert.equal(await cryptoManager.verify({
        ...signed,
        data: { ...signed.data, payload: { ...signed.data.payload, text: 'changed' } }
    }), false);
});

test('direct messages use signed transport, reject unsigned input, and persist signatures', async () => {
    const files = new Map();
    const peer = { id: 'peer-1', publicKey: 'peer-key', name: 'Peer' };
    const networkApi = eventBusApi({
        getPeers: () => [peer],
        async sendSignedToPeer(peerId, type, payload) {
            assert.equal(peerId, peer.id);
            assert.equal(type, 'direct-chat');
            return {
                signer: 'own-key',
                signature: 'out-signature',
                data: { type, payload, timestamp: payload.timestamp + 1 }
            };
        }
    });
    const modules = new Map([
        ['core.network', { api: networkApi }],
        ['core.users', { api: { getPublicKey: () => 'own-key' } }],
        ['core.crypto', { api: {
            verify: async ({ data, signature, signer }) =>
                data?.type === 'direct-chat' && Boolean(signature) && Boolean(signer)
                    && (data.payload?.id !== 'incoming' || data.clockId === 'remote-clock')
        } }],
        ['core.storage', { api: {
            get: () => null,
            readFile: async (filename) => structuredClone(files.get(filename) || null),
            saveFile: async (filename, value) => files.set(filename, structuredClone(value))
        } }],
        ['core.ui', { api: { showNotification() {} } }]
    ]);
    const manager = new DirectMessageManager({ modules: { get: (id) => modules.get(id) } });
    await manager.init();

    const outgoing = await manager.sendDirectMessage('peer-key', 'hello');
    assert.equal(outgoing.verified, true);
    assert.equal(outgoing.signature, 'out-signature');

    const receive = networkApi.handlers.get('direct-chat');
    receive({
        verified: false,
        signer: 'peer-key',
        payload: { id: 'bad', from: 'peer-key', to: 'own-key', text: 'forged' }
    });
    receive({
        verified: true,
        signer: 'peer-key',
        signature: 'in-signature',
        timestamp: Date.now(),
        clockId: 'remote-clock',
        fromPeerId: 'peer-1',
        payload: {
            id: 'incoming',
            from: 'peer-key',
            to: 'own-key',
            text: 'authenticated',
            timestamp: Date.now()
        }
    });

    const thread = manager.getThread('peer-key');
    assert.equal(thread.length, 2);
    assert.equal(thread[1].text, 'authenticated');
    assert.equal(thread[1].signature, 'in-signature');
    await manager.destroy();
    assert.equal(files.get('direct_messages.json').threads[0][1].length, 2);

    const reopened = new DirectMessageManager({ modules: { get: (id) => modules.get(id) } });
    await reopened.init();
    assert.equal(reopened.getThread('peer-key').length, 2);
    assert.equal(reopened.getThread('peer-key')[1].verified, true);
});

test('party chat targets current members, rejects outsiders, and restores verified history', async () => {
    const sent = [];
    const stored = new Map();
    const member = { id: 'member-peer', publicKey: 'member-key', name: 'Member' };
    const outsider = { id: 'outsider-peer', publicKey: 'outsider-key', name: 'Outsider' };
    const networkApi = eventBusApi({
        getPeers: () => [member, outsider],
        async sendSignedToPeer(peerId, type, payload) {
            sent.push({ peerId, type, payload });
            return {
                signer: 'own-key',
                signature: 'party-signature',
                data: { type, payload, timestamp: payload.timestamp + 1, clockId: 'clock-1' }
            };
        },
        async broadcastSigned() {
            return { signer: 'own-key', signature: 'party-state-signature' };
        }
    });
    const presenceApi = eventBusApi();
    const modules = new Map([
        ['core.network', { api: networkApi }],
        ['core.users', { api: { getCurrentUser: () => ({ publicKey: 'own-key', name: 'Own' }) } }],
        ['core.storage', { api: {
            get: (key) => structuredClone(stored.get(key) || null),
            set: (key, value) => stored.set(key, structuredClone(value))
        } }],
        ['core.crypto', { api: { verify: async ({ data, signature, signer }) =>
            data?.type === 'party-chat' && Boolean(signature) && Boolean(signer)
                && (data.payload?.id !== 'member-message-null-clock'
                    || (Object.hasOwn(data, 'clockId') && data.clockId === null)) } }],
        ['core.presence', { api: presenceApi }],
        ['core.ui', { api: { showNotification() {} } }]
    ]);
    const grid = { modules: { get: (id) => modules.get(id) } };
    const manager = new PartyManager(grid);
    await manager.init();
    manager.createParty({ id: 'party-1' });
    manager._addOrUpdateMember(member, { role: 'member' });

    const outgoing = await manager.sendPartyMessage('hello party');
    assert.equal(outgoing.verified, true);
    assert.deepEqual(sent.map(({ peerId, type }) => ({ peerId, type })), [
        { peerId: 'member-peer', type: 'party-chat' }
    ], 'party chat is sent only to connected members');

    const receive = networkApi.handlers.get('party-chat');
    receive({
        verified: true,
        signer: 'outsider-key',
        signature: 'outsider-signature',
        timestamp: Date.now(),
        fromPeerId: 'outsider-peer',
        payload: {
            id: 'outsider-message',
            partyId: 'party-1',
            from: 'outsider-key',
            text: 'not allowed',
            timestamp: Date.now()
        }
    });
    assert.equal(manager.getPartyMessages('party-1').length, 1);

    const incomingTimestamp = Date.now();
    receive({
        verified: true,
        signer: 'member-key',
        signature: 'member-signature',
        timestamp: incomingTimestamp + 1,
        clockId: 'clock-2',
        fromPeerId: 'member-peer',
        payload: {
            id: 'member-message',
            partyId: 'party-1',
            from: 'member-key',
            text: 'authenticated reply',
            timestamp: incomingTimestamp
        }
    });
    receive({
        verified: true,
        signer: 'member-key',
        signature: 'member-null-clock-signature',
        timestamp: incomingTimestamp + 2,
        clockId: null,
        fromPeerId: 'member-peer',
        payload: {
            id: 'member-message-null-clock',
            partyId: 'party-1',
            from: 'member-key',
            text: 'authenticated before clock sync',
            timestamp: incomingTimestamp + 1
        }
    });
    assert.equal(manager.getPartyMessages('party-1').length, 3);
    assert.equal(manager.getPartyMessages('party-1')[2].envelope.clockId, null);
    assert.equal(Object.hasOwn(manager.getPartyMessages('party-1')[2].envelope, 'clockId'), true);
    manager.destroy();

    const reopened = new PartyManager(grid);
    await reopened.init();
    assert.equal(reopened.getPartyMessages('party-1').length, 3);
    assert.ok(reopened.getPartyMessages('party-1').every((message) => message.verified));
    reopened.destroy();
});

test('layer chat targets only authorized visitors and rejects unauthorized room injection', async () => {
    const deliveries = [];
    const stored = new Map();
    const visitor = { id: 'visitor-peer', publicKey: 'visitor-key', name: 'Visitor' };
    const outsider = { id: 'outsider-peer', publicKey: 'outsider-key', name: 'Outsider' };
    const peers = [visitor, outsider];
    const roomId = getLayerChatRoomId('own-key', 3);
    const networkApi = eventBusApi({
        getConnectionStatus: () => 'connected',
        getPeers: () => peers,
        getPeerById: (peerId) => peers.find((peer) => peer.id === peerId) || null,
        async sendSignedToPeer(peerId, type, payload) {
            deliveries.push({ peerId, type, payload });
            return {
                signer: 'own-key',
                signature: 'room-signature',
                data: { type, payload, timestamp: Date.now() }
            };
        }
    });
    const modules = new Map([
        ['core.network', { api: networkApi, manager: { blockedPeers: new Set() } }],
        ['core.storage', { api: {
            get: (key) => structuredClone(stored.get(key) || null),
            set: (key, value) => stored.set(key, structuredClone(value)),
            saveFile: async () => ({ success: true })
        } }],
        ['core.crypto', { api: { verify: async ({ data, signature, signer }) =>
            Boolean(signature) && Boolean(signer)
                && (data?.payload?.delta?.message?.id !== 'remote-message'
                    || data.clockId === 'remote-room-clock') } }],
        ['core.users', { api: { getCurrentUser: () => ({
            id: 'own-id', publicKey: 'own-key', name: 'Own User', color: '#fff'
        }) } }],
        ['core.presence', { api: {
            getLocalPresence: () => ({ status: 'active' }),
            getPresence: (publicKey) => publicKey === visitor.publicKey
                ? { publicKey, activity: { context: 'visiting', owner: 'own-key', layerId: 3 } }
                : { publicKey, activity: { context: 'visiting', owner: 'own-key', layerId: 3 } }
        } }],
        ['core.permissions', { api: {
            canUserVisitLayer: (publicKey, layerId) => publicKey === visitor.publicKey && layerId === 3
        } }],
        ['core.spaces', { api: {
            getContext: () => ({ type: 'personal', owner: 'own-key', targetLayer: 3 }),
            getActiveLayer: () => 3,
            listLayers: () => [{ id: 3, loaded: true }]
        } }]
    ]);
    const manager = new RoomChatManager({ modules: { get: (id) => modules.get(id) } });
    await manager.init();

    const outgoing = manager.sendMessage('signed room hello');
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(deliveries.map(({ peerId, type }) => ({ peerId, type })), [
        { peerId: visitor.id, type: 'room-chat' }
    ], 'an unrelated connected peer never receives a private layer delta');
    assert.equal(outgoing.authentication.verified, true);
    assert.equal(outgoing.authentication.signature, 'room-signature');

    const receive = networkApi.handlers.get('room-chat');
    const remoteMessage = {
        id: 'remote-message',
        roomId,
        text: 'remote signed room hello',
        createdAt: Date.now(),
        author: { id: 'visitor-id', publicKey: visitor.publicKey, name: 'Visitor' }
    };
    receive({ verified: false, payload: { delta: { kind: 'message', message: remoteMessage } } });
    assert.equal(manager.getRoomState(roomId).messages.length, 1);

    receive({
        verified: true,
        signer: outsider.publicKey,
        signature: 'outsider-room-signature',
        timestamp: Date.now(),
        fromPeerId: outsider.id,
        payload: { delta: { kind: 'message', message: {
            ...remoteMessage,
            id: 'outsider-message',
            author: { id: 'outsider-id', publicKey: outsider.publicKey, name: 'Outsider' }
        } } }
    });
    assert.equal(manager.getRoomState(roomId).messages.length, 1,
        'a signed peer without layer access cannot inject into the room');

    receive({
        verified: true,
        signer: visitor.publicKey,
        signature: 'arbitrary-room-signature',
        timestamp: Date.now(),
        fromPeerId: visitor.id,
        payload: { delta: { kind: 'message', message: {
            ...remoteMessage,
            id: 'arbitrary-room-message',
            roomId: 'layer-someone-else-99'
        } } }
    });
    assert.equal(manager.rooms.has('layer-someone-else-99'), false,
        'a signed arbitrary room id is not materialized locally');

    receive({
        verified: true,
        signer: visitor.publicKey,
        signature: 'remote-room-signature',
        timestamp: Date.now(),
        clockId: 'remote-room-clock',
        fromPeerId: visitor.id,
        payload: { delta: { kind: 'message', message: remoteMessage } }
    });
    const storedRemote = manager.getRoomState(roomId).messages[1];
    assert.equal(storedRemote.authentication.verified, true);
    assert.equal(storedRemote.authentication.signer, visitor.publicKey);

    manager.destroy();
    const reopened = new RoomChatManager({ modules: { get: (id) => modules.get(id) } });
    await reopened.init();
    assert.equal(reopened.getRoomState(roomId).messages[0].authentication.verified, true);
    assert.equal(reopened.getRoomState(roomId).messages[1].authentication.verified, true,
        'targeted envelopes retain their signed clock domain in cached history');

    const tamperedCache = stored.get('chatCache');
    tamperedCache.rooms[roomId].messages[0].text = 'tampered after signing';
    stored.set('chatCache', tamperedCache);
    reopened.destroy();
    const tampered = new RoomChatManager({ modules: { get: (id) => modules.get(id) } });
    await tampered.init();
    assert.equal(tampered.getRoomState(roomId).messages[0].authentication, undefined);
});

test('signed non-message room deltas do not get requeued or block offline chat', async () => {
    let connected = true;
    const broadcasts = [];
    const stored = new Map();
    const networkApi = eventBusApi({
        getConnectionStatus: () => connected ? 'connected' : 'disconnected',
        async broadcastSigned(type, payload) {
            broadcasts.push({ type, payload });
            return {
                signer: 'own-key',
                signature: `signature-${broadcasts.length}`,
                data: { type, payload, timestamp: Date.now() }
            };
        }
    });
    const modules = new Map([
        ['core.network', { api: networkApi, manager: { blockedPeers: new Set() } }],
        ['core.storage', { api: {
            get: (key) => structuredClone(stored.get(key) || null),
            set: (key, value) => stored.set(key, structuredClone(value)),
            saveFile: async () => ({ success: true })
        } }],
        ['core.crypto', { api: { verify: async () => true } }],
        ['core.users', { api: { getCurrentUser: () => ({
            id: 'own-id', publicKey: 'own-key', name: 'Own User', color: '#fff'
        }) } }],
        ['core.presence', { api: { getLocalPresence: () => ({ status: 'active' }) } }],
        ['core.spaces', { api: {
            getContext: () => ({ type: 'plaza', targetLayer: -1 }),
            getActiveLayer: () => -1
        } }]
    ]);
    const manager = new RoomChatManager({ modules: { get: (id) => modules.get(id) } });
    await manager.init();

    const plazaRoomId = getLayerChatRoomId(null, -1);
    manager.updatePlanItem(plazaRoomId, 'agenda', 'online plan change');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(manager.offlineQueue.length, 0);
    assert.equal(broadcasts[0].payload.delta.kind, 'plan');

    connected = false;
    manager.pinToPlan(plazaRoomId, { id: 'queued-pin', label: 'queued plan change' });
    const queuedMessage = manager.sendMessage('queued after plan delta');
    assert.deepEqual(manager.offlineQueue.map((delta) => delta.kind), ['plan', 'message']);

    connected = true;
    await manager._flushOfflineQueue();
    assert.equal(manager.offlineQueue.length, 0);
    assert.deepEqual(broadcasts.slice(1).map(({ payload }) => payload.delta.kind), ['plan', 'message']);
    assert.equal(queuedMessage.authentication.verified, true);

    manager.destroy();
});
