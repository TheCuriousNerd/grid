// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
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

    // Simple selectors plus descendant combinators ("a b c"), which is what
    // the panel's own queries and their assertions use. Each step narrows the
    // search into the previous step's subtree, so document order is
    // preserved and a node is never returned twice.
    querySelectorAll(selector) {
        const steps = String(selector).trim().split(/\s+/).filter(Boolean);
        let scopes = [this];
        for (const step of steps) {
            const found = [];
            for (const scope of scopes) {
                for (const match of scope._matchDescendants(step)) {
                    if (!found.includes(match)) found.push(match);
                }
            }
            scopes = found;
        }
        return scopes === this ? [] : scopes;
    }

    _matchDescendants(simpleSelector) {
        const matches = [];
        for (const child of this.children) {
            if (child.matches(simpleSelector)) matches.push(child);
            matches.push(...child._matchDescendants(simpleSelector));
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
        trustedServers: [],
        getTrustedServers() {
            return this.trustedServers;
        },
        async forgetTrustedServer(serverPublicKey) {
            calls.push(['forget-server', serverPublicKey]);
            this.trustedServers = this.trustedServers.filter(
                (entry) => entry.serverPublicKey !== serverPublicKey);
            return true;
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
        ['Status', 'Connections', 'Directory']
    );
    const directoryTab = root.querySelectorAll('.gn-tab')[2];
    assert.equal(directoryTab.disabled, true);
    assert.equal(directoryTab.getAttribute('aria-selected'), 'false');
    assert.equal(directoryTab.getAttribute('aria-disabled'), 'true');
    assert.equal(directoryTab.getAttribute('tabindex'), '-1');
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

test('diagnostics tabs translate the mouse wheel into horizontal scrolling', (t) => {
    const { document, panel } = createHarness(t);
    const root = document.createElement('div');
    root._diag = { tab: 'overview' };
    const strip = panel.diagnostics._buildTabStrip(root, {
        connection: { peerCount: 0 },
        log: []
    });
    strip.clientWidth = 200;
    strip.scrollWidth = 600;
    strip.scrollLeft = 0;

    let prevented = 0;
    let stopped = 0;
    strip.listeners.get('wheel')[0]({
        deltaX: 0,
        deltaY: 80,
        deltaMode: 0,
        preventDefault() { prevented += 1; },
        stopPropagation() { stopped += 1; }
    });

    assert.equal(strip.getAttribute('data-grid-tab-strip'), 'true');
    assert.equal(strip.scrollLeft, 80);
    assert.equal(prevented, 1);
    assert.equal(stopped, 1);
});

test('Connections tab reports direct connection errors without leaving controls disabled', async (t) => {
    const { panel } = createHarness(t, {
        async connectDirectPeer() {
            throw new Error('The peer refused the connection');
        }
    });
    const root = panel._buildNetworkOptions().content;
    const input = root.querySelector('.gn-direct-address');
    const form = root.querySelector('.gn-direct-form');
    const button = root.querySelector('.gn-direct-connect');
    input.value = '192.168.1.42';

    await form.onsubmit({ preventDefault() {} });

    assert.equal(root.querySelector('.gn-direct-result').textContent,
        'The peer refused the connection');
    assert.equal(input.disabled, false);
    assert.equal(button.disabled, false);
    assert.equal(button.textContent, 'Connect');
});

// The routing split: a private literal keeps the plaintext LAN path, and
// anything an attacker could point at the Internet goes through the
// authenticated TLS handshake instead.
test('Connections tab routes hostnames and public IPs to the authenticated public path', async (t) => {
    const { calls, panel } = createHarness(t, {
        async connectPublicPeer(address, options) {
            calls.push(['connect-public', address, options.inviteToken, options.fingerprint]);
            return {
                connected: true,
                target: address,
                decision: { title: 'Verified server owned by Ada', state: 'verified-friend', canConnect: true }
            };
        }
    });
    const root = panel._buildNetworkOptions().content;
    const input = root.querySelector('.gn-direct-address');
    const form = root.querySelector('.gn-direct-form');

    for (const address of ['grid.example.com:4312', '8.8.8.8', '[2606:4700::1111]:4312']) {
        input.value = address;
        await form.onsubmit({ preventDefault() {} });
    }
    for (const address of ['192.168.1.42', '10.0.0.5:312', '[fd7a:115c::1]:312', '127.0.0.1']) {
        input.value = address;
        await form.onsubmit({ preventDefault() {} });
    }

    assert.deepEqual(calls.map((entry) => entry.slice(0, 2)), [
        ['connect-public', 'grid.example.com:4312'],
        ['connect-public', '8.8.8.8'],
        ['connect-public', '[2606:4700::1111]:4312'],
        ['connect-direct', '192.168.1.42'],
        ['connect-direct', '10.0.0.5:312'],
        ['connect-direct', '[fd7a:115c::1]:312'],
        ['connect-direct', '127.0.0.1']
    ]);
    assert.equal(root.querySelector('.gn-direct-result').textContent,
        'Connected to 127.0.0.1:312.');
});

test('an unrecognized public server waits for explicit confirmation before joining the mesh', async (t) => {
    const completions = [];
    const { calls, panel } = createHarness(t, {
        async connectPublicPeer(address) {
            calls.push(['connect-public', address]);
            return {
                pending: 'token-1',
                target: address,
                connected: false,
                transport: { tls: 'webpki', pinnedAddress: '203.0.113.20' },
                decision: {
                    state: 'unclaimed',
                    title: 'Unrecognized server',
                    detail: 'Confirm the fingerprint AAAA-BBBB-CCCC-DDDD-EEEE before connecting.',
                    fingerprint: 'a'.repeat(64),
                    owner: null,
                    canConnect: true,
                    requiresConfirmation: true
                }
            };
        },
        async completePublicConnection(pending, accept) {
            completions.push([pending, accept]);
            return { connected: accept, target: 'grid.example.com:4312' };
        }
    });
    const root = panel._buildNetworkOptions().content;
    const input = root.querySelector('.gn-direct-address');
    const form = root.querySelector('.gn-direct-form');
    input.value = 'grid.example.com:4312';
    await form.onsubmit({ preventDefault() {} });

    const confirm = root.querySelector('.gn-server-confirm');
    assert.equal(confirm.hidden, false);
    assert.match(confirm.querySelector('.gn-server-confirm-detail').textContent, /Confirm the fingerprint/);
    assert.deepEqual(
        confirm.querySelectorAll('.gn-server-facts dt').map((node) => node.textContent),
        ['Server', 'Privacy (self-reported)', 'Owner', 'Transport']
    );
    assert.deepEqual(completions, [], 'nothing is completed before the user chooses');

    await confirm.querySelector('.gn-server-accept').onclick();
    assert.deepEqual(completions, [['token-1', true]]);
    assert.equal(root.querySelector('.gn-direct-result').textContent,
        'Connected to grid.example.com:4312.');
    assert.equal(root.querySelector('.gn-server-confirm').hidden, true);
});

test('a hard-stop trust state offers no way to connect', async (t) => {
    const { panel } = createHarness(t, {
        async connectPublicPeer(address) {
            return {
                pending: null,
                closed: true,
                connected: false,
                target: address,
                decision: {
                    state: 'ownership-changed',
                    title: 'Ownership changed',
                    detail: 'Forget the saved server before connecting again.',
                    fingerprint: 'c'.repeat(64),
                    owner: `04${'2'.repeat(128)}`,
                    canConnect: false,
                    requiresConfirmation: false
                }
            };
        }
    });
    const root = panel._buildNetworkOptions().content;
    const input = root.querySelector('.gn-direct-address');
    input.value = 'grid.example.com';
    await root.querySelector('.gn-direct-form').onsubmit({ preventDefault() {} });

    const confirm = root.querySelector('.gn-server-confirm');
    assert.equal(confirm.hidden, false);
    assert.equal(confirm.querySelector('.gn-server-accept'), null);
    assert.equal(root.querySelector('.gn-direct-result').className, 'gn-direct-result error');
    assert.match(root.querySelector('.gn-direct-result').textContent, /Ownership changed/);
});

test('a pasted pairing invite carries its token and fingerprint to the backend', async (t) => {
    const { calls, panel } = createHarness(t, {
        async connectPublicPeer(address, options) {
            calls.push(['connect-public', address, options.inviteToken, options.fingerprint]);
            return { connected: true, target: address, decision: { title: 'Paired with an invite' } };
        }
    });
    const root = panel._buildNetworkOptions().content;
    const input = root.querySelector('.gn-direct-address');
    input.value = `grid://connect?host=203.0.113.20&port=4312&key=${'d'.repeat(64)}&token=abcdefghijklmnop`;
    await root.querySelector('.gn-direct-form').onsubmit({ preventDefault() {} });

    assert.deepEqual(calls, [
        ['connect-public', '203.0.113.20:4312', 'abcdefghijklmnop', 'd'.repeat(64)]
    ]);
});

test('saved servers list their identity and can be forgotten', async (t) => {
    const { calls, panel } = createHarness(t, {
        trustedServers: [{
            serverPublicKey: `04${'a'.repeat(128)}`,
            fingerprint: 'e'.repeat(64),
            ownerPublicKey: `04${'1'.repeat(128)}`,
            generation: 1,
            addresses: ['grid.example.com:4312'],
            label: null
        }]
    });
    const root = panel._buildNetworkOptions().content;
    const rows = root.querySelectorAll('.gn-trusted-list .gn-peer-item');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].querySelector('.gn-peer-name').textContent, 'grid.example.com:4312');
    // The fingerprint leads and is never truncated: owner-plus-fingerprint
    // overflows this row, and the ellipsis used to land mid-fingerprint —
    // clipping the one value a user would actually compare.
    assert.equal(rows[0].querySelector('.gn-peer-machine').textContent, 'EEEE-EEEE-EEEE-EEEE-EEEE');
    assert.match(rows[0].querySelector('.gn-peer-machine').title, /Owner 0411111111…111111/);
    assert.match(rows[0].querySelector('.gn-peer-machine').title, /Seen at grid\.example\.com:4312/);
    assert.equal(root.querySelector('.gn-trusted-section .gn-section-count').textContent, '1');

    await rows[0].querySelector('.gn-trusted-forget').onclick();
    assert.deepEqual(calls, [['forget-server', `04${'a'.repeat(128)}`]]);
});

test('the saved servers list shows an empty state when nothing is pinned', (t) => {
    const { panel } = createHarness(t);
    const root = panel._buildNetworkOptions().content;
    assert.equal(root.querySelector('.gn-trusted-list .gn-empty-state').textContent,
        'No trusted public servers yet.');
    assert.equal(root.querySelector('.gn-trusted-section .gn-section-count').textContent, '');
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

test('LAN failures explain the macOS permission refresh and recovery restores the peer list', (t) => {
    const { panel, net, document } = createHarness(t, {
        peers: [], lanDiscovery: { platform: 'darwin', state: 'access-failed' }
    });
    const root = panel._buildNetworkOptions().content;
    document.body.append(root);
    const text = () => root.querySelector('.gn-nearby-list').textContent;
    assert.match(text(), /could not access the local network/);
    assert.match(text(), /Switch Grid Zero off and back on/);
    net.lanDiscovery.state = 'no-peers';
    panel.renderPeerList();
    assert.match(text(), /No discoverable peers found/);
    net.peers = [{ id: 'friend', name: 'Friend' }];
    panel.renderPeerList();
    assert.match(text(), /Friend/);
    assert.doesNotMatch(text(), /System Settings/);
});

test('an empty LAN stops claiming it is scanning, including on older servers', (t) => {
    const { panel } = createHarness(t, { peers: [], connectedAt: Date.now() - 16000 });
    assert.match(panel._buildNetworkOptions().content.querySelector('.gn-nearby-list').textContent,
        /No discoverable peers found/);
});

test('the macOS recovery action opens only Local Network settings', async (t) => {
    const previousWindow = globalThis.window;
    const opened = [];
    globalThis.window = { gridDesktop: { systemPermissions: { open: async id => opened.push(id) } } };
    t.after(() => {
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
    });
    const { panel } = createHarness(t, { peers: [], lanDiscovery: { platform: 'darwin', state: 'no-peers' } });
    const root = panel._buildNetworkOptions().content;
    const button = root.querySelector('.gn-nearby-list').querySelector('button');
    assert.equal(button.textContent, 'Open Local Network Settings');
    await button.onclick();
    assert.deepEqual(opened, ['local-network']);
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

test('Connections lists live links, pauses one, and saves an address without dialing or granting trust', async t => {
    const h = createHarness(t, {
        serverConnections: [{ peerId: 'remote:312', machineId: 'remote', target: '192.168.1.8:312', address: '192.168.1.8:312', transport: 'direct', status: 'connected' }],
        saved: [], getSavedServers() { return this.saved; },
        saveServer(address, name) { const entry = { address, name }; this.saved.push(entry); h.panel.renderSavedServers(); return entry; },
        removeSavedServer(address) { this.saved = this.saved.filter(s => s.address !== address); h.panel.renderSavedServers(); },
        async disconnectServer(peerId) { h.calls.push(['disconnect-server', peerId]); this.serverConnections[0].status = 'disconnected'; h.panel.renderServerConnections(); },
        async refreshServerConnections() { h.calls.push(['refresh-servers']); }
    });
    const root = h.panel._buildNetworkOptions().content;
    h.document.body.appendChild(root);
    await root.querySelectorAll('.gn-tab')[1].onclick();
    assert.ok(root.querySelector('.gn-server-links').textContent.includes('Direct · Connected'));
    await root.querySelector('.gn-server-disconnect').onclick();
    assert.deepEqual(h.calls, [['refresh-servers'], ['disconnect-server', 'remote:312']]);
    assert.ok(root.querySelector('.gn-server-links').textContent.includes('Disconnected (paused)'));
    const address = root.querySelector('.gn-saved-address'); address.value = 'grid.example.com:4312';
    root.querySelector('.gn-saved-name').value = '<b>My server</b>';
    root.querySelector('.gn-saved-form').onsubmit({ preventDefault() {} });
    assert.equal(h.net.saved.length, 1);
    assert.equal(h.net.trustedServers.length, 0);
    assert.ok(root.querySelector('.gn-saved-servers').textContent.includes('<b>My server</b>'));
    assert.equal(h.calls.length, 2, 'Save does not connect');
    await root.querySelector('.gn-saved-remove').onclick();
    assert.equal(h.net.saved.length, 0);
    await root.querySelector('.gn-server-connect').onclick();
    assert.deepEqual(h.calls.at(-1), ['connect-direct', '192.168.1.8:312']);
});

test('recent peers keep a reconnect control and explain local disconnect while the server stays connected', async t => {
    const h = createHarness(t, { disconnectedPeers: new Set(['public-c']), async reconnectPeer(key) { h.calls.push(['reconnect', key]); return true; } });
    const root = h.panel._buildNetworkOptions().content;
    assert.ok(root.querySelector('.gn-recent-list').textContent.includes('Disconnected locally · messages still enabled'));
    await root.querySelector('.gn-peer-reconnect').onclick();
    assert.deepEqual(h.calls, [['reconnect', 'public-c']]);
});

test('server bookmarks persist by profile, validate addresses, deduplicate, and survive a manager replacement', async t => {
    const { NetworkManager } = await import('../src/modules/core/network/NetworkManager.js');
    const { normalizeSavedServer } = await import('../src/modules/core/network/SavedServers.js');
    const data = new Map();
    const grid = { modules: { get: () => null }, storage: { get: key => data.get(key), set: (key, value) => data.set(key, structuredClone(value)) } };
    const first = new NetworkManager(grid);
    first.saveServer('GRID.Example.com:4312', 'Studio');
    first.saveServer('grid.example.com:4312', 'Home');
    first.saveServer('[fd7a:115c:a1e0::8]:312', 'LAN');
    const second = new NetworkManager(grid);
    assert.equal(second.getSavedServers().length, 2);
    assert.equal(second.getSavedServers()[0].name, 'Home');
    assert.deepEqual(second.getTrustedServers(), []);
    for (const bad of ['https://grid.example.com', 'grid.example.com:0', 'grid.example.com:65536', 'user:password@grid.example.com', 'grid.example.com?token=secret', '127.1', 'grid.example.com/path']) {
        assert.throws(() => normalizeSavedServer(bad));
    }
    grid.storage.set = () => false;
    assert.throws(() => second.removeSavedServer('grid.example.com:4312'), /Could not save/);
    assert.equal(second.getSavedServers().length, 2, 'failed write leaves in-memory state intact');
    assert.deepEqual(new NetworkManager({ modules: grid.modules, storage: { get() {} } }).getSavedServers(), [], 'another profile has no bookmarks');
});

test('peer reconnect restores only a fresh verified server reply; a signed DM requests that refresh and teardown settles requests', async t => {
    const { NetworkManager } = await import('../src/modules/core/network/NetworkManager.js');
    const manager = new NetworkManager({ modules: { get: () => null } });
    t.after(() => manager.destroy());
    const sent = [];
    manager.ws = { readyState: 1, close() {} };
    manager.send = msg => sent.push(msg);
    manager._renderPeerList = () => {};
    manager._updateRemoteUsers = () => {};
    manager.discoverable = true;
    const waiting = manager.reconnectPeer('alice');
    await manager._handleMessage({ type: 'peer-reconnect-result', payload: { requestId: sent.at(-1).requestId,
        peer: { id: 'new-id', publicKey: 'alice', publicKeyVerified: true, name: 'Alice' } } });
    assert.equal(await waiting, true);
    assert.equal(manager.peers[0].id, 'new-id');
    manager._saveRecentConnections = () => {};
    manager.disconnectPeer('new-id');
    assert.equal(manager.peers.length, 0);
    assert.ok(manager.disconnectedPeers.has('alice'));
    manager._verifySignedMessage = async () => ({ verified: true, signer: 'alice', data: { type: 'avatar-emote' } });
    manager._validateSignerMatchesPeer = () => true;
    await manager._handleMessage({ type: 'direct-message', from: 'new-id', data: { signed: true } });
    assert.equal(manager._peerReconnects.size, 0, 'background avatar traffic does not undo local disconnect');
    manager._verifySignedMessage = async () => ({ verified: true, signer: 'alice', data: { type: 'direct-chat' } });
    await manager._handleMessage({ type: 'direct-message', from: 'new-id', data: { signed: true } });
    assert.equal(sent.at(-1).type, 'reconnect-peer', 'verified contact restores presence through a fresh roster request');
    const pending = [...manager._peerReconnects.values()][0].promise;
    manager.destroy();
    assert.equal(await pending, false);
});
