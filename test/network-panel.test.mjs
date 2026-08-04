import assert from 'node:assert/strict';
import test from 'node:test';

import { NetworkPanel } from '../src/modules/core/ui/NetworkPanel.js';

class FakeElement {
    constructor(tagName, ownerDocument) {
        this.tagName = String(tagName).toUpperCase();
        this.ownerDocument = ownerDocument;
        this.parentNode = null;
        this.children = [];
        this.attributes = new Map();
        this.listeners = new Map();
        this.style = {};
        this.className = '';
        this.id = '';
        this.type = '';
        this.title = '';
        this.checked = false;
        this.scrollTop = 0;
        this._textContent = '';
        this._innerHTML = '';
    }

    append(...nodes) {
        for (const node of nodes) this.appendChild(node);
    }

    appendChild(node) {
        node.parentNode?.removeChild(node);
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

    set textContent(value) {
        this._textContent = String(value ?? '');
        this._innerHTML = '';
        this.replaceChildren();
    }

    get textContent() {
        if (this.children.length) return this.children.map((child) => child.textContent).join('');
        return this._textContent;
    }

    set innerHTML(value) {
        this._innerHTML = String(value ?? '');
        this._textContent = '';
        this.replaceChildren();
    }

    get innerHTML() {
        return this._innerHTML;
    }

    get firstChild() {
        return this.children[0] || null;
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

    click() {
        this.onclick?.({ currentTarget: this });
    }

    focus() {
        this.ownerDocument.activeElement = this;
    }

    getBoundingClientRect() {
        return { left: 18, top: 24, right: 82, bottom: 52, width: 64, height: 28 };
    }

    matches(selector) {
        if (selector.startsWith('.')) {
            return this.className.split(/\s+/).filter(Boolean).includes(selector.slice(1));
        }
        if (selector.startsWith('#')) return this.id === selector.slice(1);
        return this.tagName === selector.toUpperCase();
    }

    closest(selector) {
        let node = this;
        while (node) {
            if (node.matches?.(selector)) return node;
            node = node.parentNode;
        }
        return null;
    }

    querySelector(selector) {
        return this.querySelectorAll(selector)[0] || null;
    }

    querySelectorAll(selector) {
        const matches = [];
        for (const child of this.children) {
            if (child.matches(selector)) matches.push(child);
            matches.push(...child.querySelectorAll(selector));
        }
        return matches;
    }
}

class FakeDocument {
    constructor() {
        this.head = new FakeElement('head', this);
        this.body = new FakeElement('body', this);
        this.activeElement = null;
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
}

function createHarness(t, overrides = {}) {
    const previousDocument = globalThis.document;
    const document = new FakeDocument();
    globalThis.document = document;
    t.after(() => {
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    });

    const calls = [];
    const modules = new Map([
        ['core.spaces', {
            api: {
                enterUserLayer: async (publicKey, layer) => {
                    calls.push(['enter-layer', publicKey, layer]);
                    return true;
                }
            }
        }]
    ]);
    const grid = {
        modules: {
            get(id) {
                return modules.get(id) || null;
            }
        }
    };
    const net = {
        grid,
        discoverable: true,
        connectionStatus: 'connected',
        connectionHealth: 'good',
        metrics: { latencyMs: 18, jitterMs: 2, packetLoss: 0 },
        peers: [
            {
                id: 'peer-a',
                name: 'Alexandra with a very long device name',
                publicKey: 'public-a',
                machineId: 'machine-a'
            }
        ],
        peerQuality: new Map([
            ['peer-a', { quality: 'good' }]
        ]),
        recent: [
            { name: 'Casey', publicKey: 'public-c', lastSeen: Date.now() - 60_000 }
        ],
        getRecentConnections() {
            return this.recent;
        },
        retryConnection() {
            calls.push(['retry']);
        },
        async connectDirectPeer(address) {
            calls.push(['connect-direct', address]);
            return { connected: true, target: address.includes(':') ? address : `${address}:312` };
        },
        setDiscoverable: async (value) => {
            net.discoverable = value;
            calls.push(['discoverable', value]);
        },
        _pingPeer(peer) {
            calls.push(['ping', peer.id]);
        },
        ...overrides
    };
    const panel = new NetworkPanel(net);
    panel.toggleDiagnostics = () => calls.push(['diagnostics']);
    panel.toggleFriends = () => calls.push(['friends']);
    panel.toggleParty = () => calls.push(['party']);
    return { calls, document, modules, net, panel };
}

test('network window uses one scrollable roster and a responsive managed-window frame', (t) => {
    const { calls, panel } = createHarness(t);
    const options = panel._buildNetworkOptions();
    const root = options.content;

    assert.deepEqual(
        {
            width: options.width,
            height: options.height,
            minWidth: options.minWidth,
            minHeight: options.minHeight,
            resizable: options.resizable
        },
        { width: 400, height: 520, minWidth: 300, minHeight: 360, resizable: true }
    );
    assert.equal(root.className, 'gn-net-root');
    assert.deepEqual(
        root.querySelectorAll('.gn-tab').map((tab) => tab.textContent),
        ['Status', 'Connections']
    );
    assert.equal(root.querySelector('.gn-status-panel').hidden, false);
    assert.equal(root.querySelector('.gn-connections-panel').hidden, true);
    assert.equal(root.querySelectorAll('.gn-roster-scroll').length, 1);
    assert.ok(root.querySelector('.gn-nearby-section'));
    assert.ok(root.querySelector('.gn-recent-section'));
    assert.equal(root.querySelector('.gn-nearby-list').getAttribute('role'), 'list');
    assert.equal(root.querySelector('.gn-recent-list').getAttribute('role'), 'list');

    const footer = root.querySelector('.gn-footer-row');
    const buttons = footer.querySelectorAll('button');
    assert.deepEqual(buttons.map((button) => button.textContent), [
        'Retry',
        'Diagnostics',
        'Friends',
        'Party'
    ]);
    assert.ok(buttons.every((button) => button.type === 'button'));
    assert.ok(buttons.every((button) => button.title && button.getAttribute('aria-label')));

    for (const button of buttons) button.onclick();
    assert.deepEqual(calls, [['retry'], ['diagnostics'], ['friends'], ['party']]);
});

test('Connections tab establishes a direct peer connection by IP address', async (t) => {
    const { calls, panel } = createHarness(t);
    const root = panel._buildNetworkOptions().content;
    const [statusTab, connectionsTab] = root.querySelectorAll('.gn-tab');
    const statusPanel = root.querySelector('.gn-status-panel');
    const connectionsPanel = root.querySelector('.gn-connections-panel');

    connectionsTab.onclick();
    assert.equal(statusTab.getAttribute('aria-selected'), 'false');
    assert.equal(connectionsTab.getAttribute('aria-selected'), 'true');
    assert.equal(statusPanel.hidden, true);
    assert.equal(connectionsPanel.hidden, false);

    const input = connectionsPanel.querySelector('.gn-direct-address');
    const form = connectionsPanel.querySelector('.gn-direct-form');
    input.value = '100.64.0.8:4312';
    await form.onsubmit({ preventDefault() {} });

    assert.deepEqual(calls, [['connect-direct', '100.64.0.8:4312']]);
    assert.equal(
        connectionsPanel.querySelector('.gn-direct-result').textContent,
        'Connected to 100.64.0.8:4312.'
    );

    statusTab.onclick();
    assert.equal(statusPanel.hidden, false);
    assert.equal(connectionsPanel.hidden, true);
});

test('network tabs support standard arrow, Home, and End keyboard navigation', (t) => {
    const { document, panel } = createHarness(t);
    const root = panel._buildNetworkOptions().content;
    const [statusTab, connectionsTab] = root.querySelectorAll('.gn-tab');
    let prevented = 0;
    const press = (tab, key) => tab.onkeydown({
        key,
        preventDefault() {
            prevented += 1;
        }
    });

    press(statusTab, 'ArrowRight');
    assert.equal(connectionsTab.getAttribute('aria-selected'), 'true');
    assert.equal(document.activeElement, connectionsTab);

    press(connectionsTab, 'ArrowRight');
    assert.equal(statusTab.getAttribute('aria-selected'), 'true');
    assert.equal(document.activeElement, statusTab);

    press(statusTab, 'End');
    assert.equal(connectionsTab.getAttribute('aria-selected'), 'true');
    press(connectionsTab, 'Home');
    assert.equal(statusTab.getAttribute('aria-selected'), 'true');
    assert.equal(prevented, 4);

    press(statusTab, 'Tab');
    assert.equal(prevented, 4);
});

test('Connections tab reports direct connection errors without leaving controls disabled', async (t) => {
    const { panel } = createHarness(t, {
        async connectDirectPeer() {
            throw new Error('Use a private LAN or Tailscale IP address');
        }
    });
    const root = panel._buildNetworkOptions().content;
    const input = root.querySelector('.gn-direct-address');
    const form = root.querySelector('.gn-direct-form');
    const button = root.querySelector('.gn-direct-connect');
    input.value = '8.8.8.8';

    await form.onsubmit({ preventDefault() {} });

    assert.equal(root.querySelector('.gn-direct-result').textContent,
        'Use a private LAN or Tailscale IP address');
    assert.equal(input.disabled, false);
    assert.equal(button.disabled, false);
    assert.equal(button.textContent, 'Connect');
});

test('nearby and recent rosters update in place without losing the shared scroll position', (t) => {
    const { document, net, panel } = createHarness(t, {
        peers: [],
        peerQuality: new Map(),
        recent: []
    });
    const root = panel._buildNetworkOptions().content;
    document.body.appendChild(root);

    const roster = root.querySelector('.gn-roster-scroll');
    roster.scrollTop = 73;
    assert.equal(root.querySelector('.gn-nearby-section').querySelector('.gn-section-count').textContent, '0');
    assert.equal(root.querySelector('.gn-recent-section').querySelector('.gn-section-count').textContent, '0');
    assert.equal(root.querySelector('.gn-recent-list').textContent, 'No recent connections yet.');

    net.peers = [
        { id: 'peer-a', name: 'Alex', publicKey: 'key-a' },
        { id: 'peer-b', name: 'Blair', publicKey: 'key-b' }
    ];
    net.recent = [
        { name: 'Casey', publicKey: 'key-c', lastSeen: Date.now() - 5_000 }
    ];
    panel.renderPeerList();

    assert.equal(roster.scrollTop, 73);
    assert.equal(root.querySelector('.gn-nearby-section').querySelector('.gn-section-count').textContent, '2');
    assert.equal(root.querySelector('.gn-recent-section').querySelector('.gn-section-count').textContent, '1');
    assert.equal(root.querySelector('.gn-nearby-list').querySelectorAll('.gn-peer-item').length, 2);
    assert.equal(root.querySelector('.gn-recent-list').querySelectorAll('.gn-peer-item').length, 1);
});

test('discoverability changes refresh the empty nearby copy in every open window', async (t) => {
    const { document, net, panel } = createHarness(t, {
        peers: [],
        peerQuality: new Map(),
        recent: []
    });
    const first = panel._buildNetworkOptions().content;
    const second = panel._buildNetworkOptions().content;
    document.body.append(first, second);

    const nearbyText = (root) => root.querySelector('.gn-nearby-list').textContent;
    const firstToggle = first.querySelector('.gn-discoverable-input');
    const secondToggle = second.querySelector('.gn-discoverable-input');
    assert.match(nearbyText(first), /Scanning for nearby peers/);
    assert.match(nearbyText(second), /Scanning for nearby peers/);

    firstToggle.checked = false;
    await firstToggle.onchange();

    assert.equal(net.discoverable, false);
    assert.equal(secondToggle.checked, false);
    assert.match(nearbyText(first), /Turn on Discoverable/);
    assert.match(nearbyText(second), /Turn on Discoverable/);

    secondToggle.checked = true;
    await secondToggle.onchange();

    assert.equal(net.discoverable, true);
    assert.equal(firstToggle.checked, true);
    assert.match(nearbyText(first), /Scanning for nearby peers/);
    assert.match(nearbyText(second), /Scanning for nearby peers/);
});

test('nearby and recent peers expose keyboard-focusable More actions', (t) => {
    const { calls, panel } = createHarness(t);
    panel.showPeerContextMenu = (x, y, peer) =>
        calls.push(['more', x, y, peer.publicKey]);
    const root = panel._buildNetworkOptions().content;
    const moreButtons = root.querySelectorAll('.gn-more-btn');

    assert.equal(moreButtons.length, 2);
    assert.ok(moreButtons.every((button) => button.tagName === 'BUTTON'));
    assert.ok(moreButtons.every((button) => button.getAttribute('aria-haspopup') === 'menu'));

    for (const button of moreButtons) {
        button.onclick({ currentTarget: button, stopPropagation() {} });
    }
    assert.deepEqual(calls, [
        ['more', 18, 56, 'public-a'],
        ['more', 18, 56, 'public-c']
    ]);
});

test('network styles keep the roster flexible and footer actions adaptive', (t) => {
    const { document, panel } = createHarness(t);
    panel.injectStyles();

    const css = document.getElementById('grid-network-styles').textContent;
    assert.match(css, /\.gn-net-root\s*\{[^}]*height:\s*100%/s);
    assert.match(css, /\.gn-status-panel\s*\{[^}]*flex:\s*1 1 auto/s);
    assert.match(css, /\.gn-roster-scroll\s*\{[^}]*flex:\s*1 1 auto[^}]*overflow-y:\s*auto/s);
    assert.match(css, /\.gn-footer-row\s*\{[^}]*repeat\(2,\s*minmax\(0,\s*1fr\)\)/s);
    assert.match(css, /@container\s*\(min-width:\s*540px\)[\s\S]*repeat\(4,\s*minmax\(0,\s*1fr\)\)/);
    assert.doesNotMatch(css, /@import/);
    assert.doesNotMatch(css, /\.gn-peer-list\s*\{[^}]*max-height/s);
});

test('network status widget defaults off when no prior preference exists', async (t) => {
    const { modules, panel } = createHarness(t);
    const visibility = [];
    let registration = null;
    const widget = { setStatus() {} };
    const widgetManager = {
        hasSavedState: () => false,
        registerKind(kind, builder, options) {
            registration = { kind, builder, options };
        },
        create() {
            return widget;
        },
        get() {
            return widget;
        },
        setVisible(id, visible) {
            visibility.push([id, visible]);
        }
    };
    modules.set('core.ui', { api: {}, widgetManager });
    modules.set('core.storage', {
        api: { readUserSettings: async () => ({ settings: {}, failed: false }) }
    });
    panel.grid.modules.on = () => {};

    panel.createStatusWidget();
    panel._applyWidgetSetting();
    await Promise.resolve();

    assert.equal(registration.kind, 'core.network:status');
    assert.equal(registration.options.defaultVisible, false);
    assert.deepEqual(visibility, [['core.network:status', false]]);
});

test('network widget migration waits for settings and preserves an explicit opt-in', async (t) => {
    const { modules, panel } = createHarness(t);
    const visibility = [];
    let result = { settings: {}, failed: true };
    modules.set('core.storage', {
        api: { readUserSettings: async () => result }
    });
    panel.grid.modules.on = () => {};
    panel._hadStatusWidgetLayout = false;
    panel.setWidgetVisible = (visible) => visibility.push(visible);

    panel._applyWidgetSetting();
    await Promise.resolve();
    assert.deepEqual(visibility, [], 'a failed read must not create widget layout');

    result = { settings: {}, failed: false };
    panel._applyWidgetSetting();
    await Promise.resolve();
    assert.deepEqual(visibility, [false], 'an unset legacy preference should default hidden');

    result = { settings: { showNetworkWidget: true }, failed: false };
    panel._applyWidgetSetting();
    await Promise.resolve();
    assert.deepEqual(visibility, [false, true], 'an explicit legacy opt-in should stay visible');
});

test('teardown uses kind disposers instead of closing placed Network windows', (t) => {
    const { calls, modules, panel } = createHarness(t);
    modules.set('core.ui', {
        windowManager: {
            windows: new Set([{
                kind: 'network',
                entityId: 'network-anchor',
                close() {
                    throw new Error('placed Network window was retracted during teardown');
                }
            }])
        },
        widgetManager: { unregisterKind() {} }
    });
    panel.diagnostics.destroy = () => {};
    panel._disposeNetworkKind = () => calls.push(['dispose-network-kind']);
    panel._disposeDiagnosticsKind = () => calls.push(['dispose-diagnostics-kind']);

    panel.destroy();

    assert.deepEqual(calls, [
        ['dispose-diagnostics-kind'],
        ['dispose-network-kind']
    ]);
});
