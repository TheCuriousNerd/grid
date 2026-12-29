// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';

import spacesModule, { registerSpaceConsoleCommands } from '../src/modules/core/spaces/index.js';
import networkModule, { registerNetworkConsoleCommands } from '../src/modules/core/network/index.js';
import {
    NETWORK_CLOCK_LIMITS,
    NetworkManager,
    computeNetworkClockSample
} from '../src/modules/core/network/NetworkManager.js';

function createConsoleHarness(moduleId, modules = {}) {
    const commands = new Map();
    const logs = [];
    const disposers = [];
    const consoleApi = {
        log(message, color, level) {
            logs.push({ message, color, level });
        },
        registerCommand(name, callback, help, options) {
            commands.set(name, { callback, help, options });
            return () => commands.delete(name);
        }
    };
    const registry = new Map(Object.entries(modules));
    registry.set('core.console', { api: consoleApi });
    const grid = {
        moduleId,
        modules: {
            get(id) {
                return registry.get(id) || null;
            }
        }
    };
    const ctx = { use(disposer) { disposers.push(disposer); } };
    return { commands, consoleApi, ctx, disposers, grid, logs, registry };
}

function createSpacesApi(overrides = {}) {
    const layers = [
        { id: 0, name: 'Home', loaded: true, active: true, spaceId: 'home' },
        { id: 2, name: 'Workshop', loaded: false, active: false, spaceId: null }
    ];
    return {
        getContext: () => ({ type: 'personal', owner: 'self-key', targetLayer: 0 }),
        getActiveLayer: () => 0,
        getLayerInfo: (id) => layers.find((layer) => layer.id === id) || null,
        getSpaces: () => ['home', 'void', 'plaza'],
        listLayers: () => layers,
        returnToPlaza: async () => true,
        returnHome: async () => true,
        enterUserLayer: async () => true,
        switchLayer: async () => true,
        createLayer: async () => 3,
        renameLayer: () => true,
        unloadLayer: async () => true,
        deleteLayer: async () => true,
        ...overrides
    };
}

test('layer commands reach every version, however old and on any branch', async () => {
    const hashes = Array.from({ length: 260 }, (_, i) => i.toString(16).padStart(8, '0').padEnd(64, 'a'));
    const calls = [];
    const spacesApi = createSpacesApi({
        // The list is what is shown; it is cut to its limit.
        listLayerCommits: async (id, { limit }) => hashes.slice(0, limit).map((hash) => ({ hash })),
        findLayerCommits: async (id, prefix) => hashes.filter((hash) => hash.startsWith(prefix))
            .map((hash) => ({ hash })),
        getLayerHistory: () => ({ branches: {} }),
        listLayerBranches: () => [],
        listIncomingHistory: () => [{ head: 'b'.repeat(64) }, { head: hashes[255] }],
        checkoutLayerHistory: async (id, commit) => {
            calls.push(['checkout', commit]);
            return { ok: true, commit };
        },
        prepareLayerMerge: async (id, commit) => ({ ok: true, commit, conflicts: [] }),
        mergeLayerCommit: async (id, commit) => {
            calls.push(['merge', commit]);
            return { ok: true, commit };
        }
    });
    const harness = createConsoleHarness('core.spaces', { 'core.spaces': { api: spacesApi } });
    registerSpaceConsoleCommands({ grid: harness.grid, api: spacesApi }, harness.ctx);
    const run = (...args) => harness.commands.get('layer').callback(args);
    await run('checkout', '0', hashes[255]);
    await run('checkout', '0', hashes[254].slice(0, 8));
    await run('merge', '0', hashes[255]);
    await run('merge', '0', 'bbbb');
    assert.deepEqual(calls, [
        ['checkout', hashes[255]], ['checkout', hashes[254]], ['merge', hashes[255]], ['merge', 'b'.repeat(64)]
    ]);
    await run('checkout', '0', '0000');
    assert.match(harness.logs.at(-1).message, /matches 260 commits/);
});

test('space and layer commands register as module-owned commands with help metadata', () => {
    const spacesApi = createSpacesApi();
    const harness = createConsoleHarness('core.spaces', {
        'core.spaces': { api: spacesApi }
    });

    assert.equal(registerSpaceConsoleCommands({ grid: harness.grid, api: spacesApi }, harness.ctx), true);
    assert.deepEqual([...harness.commands.keys()], ['space', 'layer']);
    assert.equal(harness.commands.get('space').options.owner, 'core.spaces');
    assert.equal(harness.commands.get('space').options.category, 'Spaces');
    assert.match(harness.commands.get('space').options.usage, /visit <user>/);
    assert.deepEqual(harness.commands.get('layer').options.aliases, ['layers']);
    assert.equal(harness.disposers.length, 2);
});

test('space home and layer switch use returnHome when leaving a non-personal context', async () => {
    const calls = [];
    const spacesApi = createSpacesApi({
        getContext: () => ({ type: 'plaza', owner: null, targetLayer: -1 }),
        returnHome: async (layerId) => {
            calls.push(['returnHome', layerId]);
            return true;
        },
        switchLayer: async (layerId) => {
            calls.push(['switchLayer', layerId]);
            return true;
        }
    });
    const harness = createConsoleHarness('core.spaces', {
        'core.spaces': { api: spacesApi }
    });
    registerSpaceConsoleCommands({ grid: harness.grid, api: spacesApi }, harness.ctx);

    await harness.commands.get('space').callback(['home', '2']);
    await harness.commands.get('layer').callback(['switch', '2']);

    assert.deepEqual(calls, [['returnHome', 2], ['returnHome', 2]]);
    assert.equal(harness.logs.filter((entry) => entry.level === 'error').length, 0);
});

test('space visit resolves a known user and validates the layer ID and API result', async () => {
    const visits = [];
    const peer = { id: 'peer-1', publicKey: 'alice-public-key', name: 'Alice' };
    const spacesApi = createSpacesApi({
        enterUserLayer: async (publicKey, layerId) => {
            visits.push([publicKey, layerId]);
            return true;
        }
    });
    const networkApi = {
        getPeers: () => [peer],
        getPeerByPublicKey: (key) => key === peer.publicKey ? peer : null,
        getPeerById: (id) => id === peer.id ? peer : null
    };
    const harness = createConsoleHarness('core.spaces', {
        'core.spaces': { api: spacesApi },
        'core.network': { api: networkApi },
        'core.users': {
            api: {
                getCurrentUser: () => ({ id: 'self', publicKey: 'self-key', name: 'Me' }),
                getRemoteUsers: () => []
            }
        }
    });
    registerSpaceConsoleCommands({ grid: harness.grid, api: spacesApi }, harness.ctx);

    await harness.commands.get('space').callback(['visit', 'Alice', '2']);
    await harness.commands.get('space').callback(['visit', 'Alice', '-1']);

    assert.deepEqual(visits, [['alice-public-key', 2]]);
    assert.match(harness.logs.at(-1).message, /Invalid layer ID '-1'/);
    assert.equal(harness.logs.at(-1).level, 'error');
});

test('layer clear and delete require --yes and surface rejected operations', async () => {
    const calls = [];
    const spacesApi = createSpacesApi({
        unloadLayer: async (id) => {
            calls.push(['clear', id]);
            return true;
        },
        deleteLayer: async (id) => {
            calls.push(['delete', id]);
            return false;
        }
    });
    const harness = createConsoleHarness('core.spaces', {
        'core.spaces': { api: spacesApi }
    });
    registerSpaceConsoleCommands({ grid: harness.grid, api: spacesApi }, harness.ctx);

    await harness.commands.get('layer').callback(['clear', '2']);
    assert.deepEqual(calls, []);
    assert.match(harness.logs.at(-1).message, /Re-run: layer clear 2 --yes/);

    await harness.commands.get('layer').callback(['clear', '2', 'typo', '--yes']);
    await harness.commands.get('layer').callback(['delete', '2', 'typo', '--yes']);
    assert.deepEqual(calls, []);
    assert.match(harness.logs.at(-2).message, /Usage: layer clear <id> --yes/);
    assert.match(harness.logs.at(-1).message, /Usage: layer delete <id> --yes/);

    await harness.commands.get('layer').callback(['clear', '2', '--yes']);
    await harness.commands.get('layer').callback(['delete', '2', '--yes']);
    assert.deepEqual(calls, [['clear', 2], ['delete', 2]]);
    assert.match(harness.logs.at(-1).message, /Could not delete layer 2/);
    assert.equal(harness.logs.at(-1).level, 'error');
});

function createNetworkApi(peer, calls, overrides = {}) {
    let peers = [peer];
    let discoverable = true;
    return {
        getPeers: () => peers,
        getConnectionStatus: () => 'connected',
        getConnectionHealth: () => 'good',
        getDiscoverable: () => discoverable,
        setDiscoverable: async (value) => {
            discoverable = value;
            calls.push(['discoverable', value]);
            return true;
        },
        getClientId: () => 'client-1',
        getMetrics: () => ({ latencyMs: 12, jitterMs: 2, packetLoss: 0, health: 'good' }),
        getDiagnostics: () => ({
            metrics: { latencyMs: 12, jitterMs: 2, packetLoss: 0, health: 'good' },
            log: [{ timestamp: 1000, type: 'connected', message: 'Connection established' }]
        }),
        getRecentConnections: () => [],
        getPeerByPublicKey: (key) => peers.find((candidate) => candidate.publicKey === key) || null,
        getPeerById: (id) => peers.find((candidate) => candidate.id === id) || null,
        getPeerQuality: (id) => id
            ? { quality: 'excellent', metrics: { latencyMs: 10, jitterMs: 1, packetLoss: 0 } }
            : [{ peerId: peer.id, quality: 'excellent' }],
        pingPeer: async (id) => {
            calls.push(['ping', id]);
            return true;
        },
        retryConnection: () => {
            calls.push(['retry']);
            return true;
        },
        disconnectPeer: async (id) => {
            calls.push(['disconnect', id]);
            peers = peers.filter((candidate) => candidate.id !== id);
            return true;
        },
        ...overrides
    };
}

test('net target commands resolve peers and disconnect only with confirmation', async () => {
    const calls = [];
    const peer = { id: 'peer-1', publicKey: 'alice-public-key', name: 'Alice' };
    const networkApi = createNetworkApi(peer, calls);
    const harness = createConsoleHarness('core.network', {
        'core.network': { api: networkApi },
        'core.users': { api: { getCurrentUser: () => null, getRemoteUsers: () => [] } }
    });
    registerNetworkConsoleCommands({ grid: harness.grid, api: networkApi }, harness.ctx);

    await harness.commands.get('net').callback(['ping', 'Alice']);
    await harness.commands.get('net').callback(['disconnect', 'Alice']);
    assert.deepEqual(calls, [['ping', 'peer-1']]);
    assert.match(harness.logs.at(-1).message, /Re-run with --yes/);

    await harness.commands.get('net').callback(['disconnect', 'Alice', '--yes']);
    assert.deepEqual(calls, [['ping', 'peer-1'], ['disconnect', 'peer-1']]);
    assert.match(harness.logs.at(-1).message, /Disconnected Alice/);
});

test('net validates discoverability values and prints status and diagnostics', async () => {
    const calls = [];
    const peer = { id: 'peer-1', publicKey: 'alice-public-key', name: 'Alice' };
    const networkApi = createNetworkApi(peer, calls);
    const harness = createConsoleHarness('core.network', {
        'core.network': { api: networkApi },
        'core.users': { api: { getCurrentUser: () => null, getRemoteUsers: () => [] } }
    });
    registerNetworkConsoleCommands({ grid: harness.grid, api: networkApi }, harness.ctx);

    const command = harness.commands.get('net');
    assert.equal(command.options.owner, 'core.network');
    assert.equal(command.options.category, 'Network');
    assert.deepEqual(command.options.aliases, ['network']);

    await command.callback(['status']);
    await command.callback(['diagnostics']);
    await command.callback(['discoverable', 'maybe']);
    assert.match(harness.logs.at(-1).message, /Usage: net discoverable on \| off/);

    await command.callback(['discoverable', 'off']);
    assert.deepEqual(calls, [['discoverable', false]]);
    assert.match(harness.logs.at(-1).message, /discoverability is off/);
});

test('space and network public wrappers expose useful success results', async () => {
    const homeCalls = [];
    const homeContext = {
        manager: {
            loadPersonalLayer: async (id) => {
                homeCalls.push(id);
                return true;
            }
        }
    };
    assert.equal(await spacesModule.api.returnHome.call(homeContext, 4), true);
    assert.deepEqual(homeCalls, [4]);

    const peer = { id: 'peer-1' };
    const networkCalls = [];
    const networkContext = {
        manager: {
            peers: [peer],
            discoverable: true,
            getPeerById: (id) => id === peer.id ? peer : null,
            _pingPeer: (target) => networkCalls.push(['ping', target.id]),
            disconnectPeer: (id) => networkCalls.push(['disconnect', id]),
            setDiscoverable: async (value) => {
                networkContext.manager.discoverable = value;
            }
        }
    };

    assert.equal(networkModule.api.pingPeer.call(networkContext, 'missing'), false);
    assert.equal(networkModule.api.pingPeer.call(networkContext, 'peer-1'), true);
    assert.equal(networkModule.api.disconnectPeer.call(networkContext, 'peer-1'), true);
    assert.equal(await networkModule.api.setDiscoverable.call(networkContext, false), true);
    assert.deepEqual(networkCalls, [['ping', 'peer-1'], ['disconnect', 'peer-1']]);
});

test('manual network retry does not replace a live WebSocket', () => {
    const manager = new NetworkManager({ modules: { get: () => null } });
    let connectCalls = 0;
    manager._connect = () => { connectCalls++; };
    manager._setStatus = () => {};
    manager._logDiagnostic = () => {};

    manager.ws = { readyState: 1 };
    assert.equal(manager.retryConnection(), false);
    assert.equal(connectCalls, 0);

    manager.ws = { readyState: 3 };
    assert.equal(manager.retryConnection(), true);
    assert.equal(connectCalls, 1);
});

test('network clock samples use NTP timestamps and reject malformed or extreme values', () => {
    assert.deepEqual(computeNetworkClockSample({
        clientSentAt: 1_000,
        serverReceivedAt: 1_520,
        serverSentAt: 1_525,
        clientReceivedAt: 1_045
    }), {
        offsetMs: 500,
        rttMs: 40,
        roundTripMs: 45,
        serverProcessingMs: 5
    });

    assert.equal(computeNetworkClockSample({
        clientSentAt: 1_000,
        serverReceivedAt: 1_020,
        serverSentAt: 1_100,
        clientReceivedAt: 1_050
    }), null, 'server processing cannot exceed the observed client round trip');
    assert.equal(computeNetworkClockSample({
        clientSentAt: 1_000,
        serverReceivedAt: 1_000 + NETWORK_CLOCK_LIMITS.maxAbsOffsetMs + 1,
        serverSentAt: 1_001 + NETWORK_CLOCK_LIMITS.maxAbsOffsetMs + 1,
        clientReceivedAt: 1_002
    }), null, 'an extreme offset is rejected');
    assert.equal(computeNetworkClockSample({
        clientSentAt: Number.NaN,
        serverReceivedAt: 1_020,
        serverSentAt: 1_021,
        clientReceivedAt: 1_040
    }), null, 'non-finite timestamps are rejected');
});

test('network manager keeps a bounded lowest-RTT clock and preserves latency metrics', () => {
    const manager = new NetworkManager({ modules: { get: () => null } });
    assert.equal(manager.getNetworkTime(12_345), 12_345);
    assert.deepEqual(manager.getClockDiagnostics(), {
        synchronized: false,
        clockId: null,
        offsetMs: 0,
        rttMs: null,
        sampleCount: 0,
        lastSampleAt: null
    });

    for (let index = 0; index < NETWORK_CLOCK_LIMITS.maxSamples + 3; index++) {
        const id = `clock-${index}`;
        const sentAt = 10_000 + (index * 100);
        const rttMs = index === 1 ? 20 : 40 + index;
        const offsetMs = index === 1 ? 250 : 500 + index;
        const oneWayMs = rttMs / 2;
        manager.inflightPings.set(id, { sentAt, timeout: null });
        manager._handleLatencyPong({
            id,
            sentAt,
            clockId: 'clock-server-a',
            serverReceivedAt: sentAt + oneWayMs + offsetMs,
            serverSentAt: sentAt + oneWayMs + offsetMs
        }, sentAt + rttMs);
    }

    const diagnostics = manager.getClockDiagnostics();
    assert.equal(diagnostics.synchronized, true);
    assert.equal(diagnostics.clockId, 'clock-server-a');
    assert.equal(diagnostics.sampleCount, NETWORK_CLOCK_LIMITS.maxSamples);
    assert.equal(diagnostics.offsetMs, 503,
        'once the oldest low-delay sample rolls out, the best retained RTT wins');
    assert.equal(diagnostics.rttMs, 43);
    assert.equal(manager.getNetworkTime(20_000), 20_503);
    assert.equal(manager.metrics.latencyMs, 62,
        'the existing latency metric remains the full client round trip');
    assert.equal(manager.latencySamples.length, NETWORK_CLOCK_LIMITS.maxSamples);
});

test('network public API exposes aligned time and clock diagnostics', () => {
    const clock = {
        synchronized: true,
        clockId: 'clock-server-a',
        offsetMs: 25,
        rttMs: 8,
        sampleCount: 3,
        lastSampleAt: 4_000
    };
    const networkContext = {
        manager: {
            getNetworkTime: (localNow) => localNow + 25,
            getNetworkClockId: () => clock.clockId,
            getClockDiagnostics: () => ({ ...clock }),
            metrics: {},
            connectionHealth: 'good',
            diagnosticsLog: []
        }
    };

    assert.equal(networkModule.api.getNetworkTime.call(networkContext, 1_000), 1_025);
    assert.equal(networkModule.api.getNetworkClockId.call(networkContext), 'clock-server-a');
    assert.deepEqual(networkModule.api.getClockDiagnostics.call(networkContext), clock);
    assert.deepEqual(networkModule.api.getDiagnostics.call(networkContext).clock, clock);
});

test('network clock samples reset instead of blending when the server clock id changes', () => {
    const manager = new NetworkManager({ modules: { get: () => null } });
    const sample = (id, clockId, sentAt, offsetMs, rttMs) => {
        manager.inflightPings.set(id, { sentAt, timeout: null });
        manager._handleLatencyPong({
            id,
            sentAt,
            clockId,
            serverReceivedAt: sentAt + (rttMs / 2) + offsetMs,
            serverSentAt: sentAt + (rttMs / 2) + offsetMs
        }, sentAt + rttMs);
    };

    sample('a', 'clock-server-a', 1_000, 100, 20);
    sample('b', 'clock-server-a', 2_000, 200, 40);
    assert.equal(manager.getClockDiagnostics().sampleCount, 2);
    assert.equal(manager.getNetworkTime(3_000), 3_100);

    sample('c', 'clock-server-b', 3_000, -50, 30);
    assert.deepEqual(manager.getClockDiagnostics(), {
        synchronized: true,
        clockId: 'clock-server-b',
        offsetMs: -50,
        rttMs: 30,
        sampleCount: 1,
        lastSampleAt: 3_030
    });
    assert.equal(manager.getNetworkTime(4_000), 3_950);

    sample('invalid', 'not a valid clock id', 4_000, 300, 20);
    assert.equal(manager.getClockDiagnostics().synchronized, false,
        'a malformed replacement domain clears the stale clock without accepting a sample');
    assert.equal(manager.getNetworkClockId(), null);
});

test('server identify challenges bind the advertised profile to a signed nonce and server route', async () => {
    const challenge = 'ab'.repeat(32);
    const serverPublicKey = `04${'c'.repeat(128)}`;
    let signedData = null;
    let identifyMessage = null;
    const manager = new NetworkManager({
        modules: {
            get(id) {
                if (id === 'core.users') {
                    return { api: { getCurrentUser: () => ({ name: 'Alice', status: 'Online' }) } };
                }
                if (id === 'core.crypto') {
                    return {
                        api: {
                            getPublicKey: () => 'alice-public-key',
                            async sign(data) {
                                signedData = structuredClone(data);
                                return {
                                    data,
                                    signature: 'identify-signature',
                                    signer: 'alice-public-key'
                                };
                            }
                        }
                    };
                }
                return null;
            }
        }
    });
    manager.send = (message) => { identifyMessage = message; };

    await manager._handleMessage({
        type: 'identify-challenge',
        payload: { challenge, serverPublicKey }
    });

    // The stamp lets a server on the far side of the mesh — which relays this
    // proof but never issued its challenge — bound how long it stays replayable.
    assert.ok(Math.abs(Date.now() - signedData.at) < 60_000,
        'the proof carries a fresh signed timestamp');
    assert.deepEqual({ ...signedData, at: undefined }, {
        type: 'identify',
        challenge,
        at: undefined,
        serverPublicKey,
        payload: {
            name: 'Alice',
            id: undefined, color: undefined, bio: '', website: '',
            avatarDisc: undefined, avatarNameLabel: undefined,
            publicKey: 'alice-public-key',
            discoverable: false
        }
    });
    assert.equal(identifyMessage.type, 'identify');
    assert.deepEqual(identifyMessage.payload, signedData.payload);
    assert.equal(identifyMessage.proof.signer, 'alice-public-key');
    assert.equal(identifyMessage.proof.signature, 'identify-signature');
});

test('signed targeted messages cover the sender clock id and verified events add trusted receipt metadata', async () => {
    let signedInput = null;
    let directMessage = null;
    const cryptoModule = {
        api: {
            async sign(value) {
                signedInput = structuredClone(value);
                return { data: value, signature: 'signature', signer: 'local-key' };
            },
            async verify() { return true; }
        }
    };
    const manager = new NetworkManager({
        modules: {
            get(id) {
                return id === 'core.crypto' ? cryptoModule : null;
            }
        }
    });
    manager.clockId = 'clock-server-local';
    manager.clockSamples = [{ offsetMs: 25, rttMs: 4, receivedAt: 1_000 }];
    manager.clockOffsetMs = 25;
    manager.clockLastSampleMonotonicAt = performance.now();
    manager.sendMessage = (peerId, data) => { directMessage = { peerId, data }; };

    await manager.sendSignedToPeer('peer-1', 'component-runtime-v1', { packet: 1 });
    assert.deepEqual(signedInput, {
        type: 'component-runtime-v1',
        payload: { packet: 1 },
        timestamp: signedInput.timestamp,
        clockId: 'clock-server-local'
    });
    assert.equal(Number.isFinite(signedInput.timestamp), true);
    assert.equal(directMessage.peerId, 'peer-1');

    manager.peers = [{ id: 'stale-peer-id', publicKey: 'peer-key' }];
    let keyAddressedMessage = null;
    manager.sendMessage = (peerId, data, options) => {
        keyAddressedMessage = { peerId, data, options };
    };
    await manager.sendSignedToPublicKey(
        'peer-key',
        'space-layer-request',
        { requestId: 'request-1' }
    );
    assert.equal(keyAddressedMessage.peerId, 'stale-peer-id');
    assert.equal(keyAddressedMessage.options.targetPublicKey, 'peer-key');
    assert.equal(keyAddressedMessage.data.signed, true);
    assert.equal(keyAddressedMessage.data.data.type, 'space-layer-request');

    manager.peers = [{ id: 'peer-1', publicKey: 'peer-key' }];
    let typedEvent = null;
    manager.on('component-runtime-v1', (event) => { typedEvent = event; });
    await manager._handleMessage({
        type: 'direct-message',
        from: 'peer-1',
        data: {
            signed: true,
            data: {
                type: 'component-runtime-v1',
                payload: { packet: 2 },
                timestamp: 50,
                clockId: 'clock-server-remote',
                receivedAt: -1,
                receiverClockId: 'spoofed-clock'
            },
            signature: 'peer-signature',
            signer: 'peer-key'
        }
    }, 5_000);

    assert.equal(typedEvent.clockId, 'clock-server-remote',
        'the signed sender domain remains intact');
    assert.equal(typedEvent.receivedAt, 5_000,
        'the local transport overwrites spoofed receipt metadata');
    assert.equal(typedEvent.receivedNetworkAt, 5_025);
    assert.equal(typedEvent.receiverClockId, 'clock-server-local');
    assert.equal(typedEvent.verified, true);
    assert.equal(typedEvent.signer, 'peer-key');
});

test('layer menu preserves the spaces failure notice and only announces completed entry', async () => {
    const notifications = [];
    let enterResult = false;
    const grid = {
        modules: {
            get(id) {
                if (id === 'core.ui') {
                    return { api: { showNotification: (message) => notifications.push(message) } };
                }
                if (id === 'core.spaces') {
                    return { api: {
                        enterUserLayer: async () => enterResult,
                        listNetworkLayers: () => [{ ownerPublicKey: 'owner-key', id: 0, name: 'Home' }]
                    } };
                }
                if (id === 'core.presence') {
                    return {
                        api: {
                            getPresence: () => ({
                                layers: [{ id: 0, name: 'Home' }]
                            })
                        }
                    };
                }
                return null;
            }
        }
    };
    const manager = new NetworkManager(grid);
    const [home] = manager._buildEnterLayerSubmenu('owner-key');

    await home.action();
    assert.deepEqual(notifications, [],
        'a failed entry keeps the detailed notification emitted by SpaceManager visible');

    enterResult = true;
    await home.action();
    assert.deepEqual(notifications, ['Entered Home']);
});

test('network clock falls back when its last valid sample is stale', () => {
    const manager = new NetworkManager({ modules: { get: () => null } });
    manager.clockId = 'clock-server-local';
    manager.clockSamples = [{ offsetMs: 250, rttMs: 5, receivedAt: 1_000 }];
    manager.clockOffsetMs = 250;
    manager.clockRttMs = 5;
    manager.clockLastSampleAt = 1_000;
    manager.clockLastSampleMonotonicAt = performance.now()
        - NETWORK_CLOCK_LIMITS.maxSampleAgeMs - 1;

    assert.equal(manager.getNetworkTime(5_000), 5_000);
    assert.equal(manager.getNetworkClockId(), null);
    assert.equal(manager.getClockDiagnostics().synchronized, false);
});


test('layer menu ignores legacy presence and never invents inaccessible targets', () => {
    let layers = [];
    let refreshes = 0;
    const manager = new NetworkManager({ modules: { get(id) {
        if (id === 'core.spaces') return { api: {
            listNetworkLayers: () => layers,
            refreshNetworkLayers: () => { refreshes++; }
        } };
        if (id === 'core.presence') return { api: {
            getPresence: () => ({ layers: [{ id: 5, name: 'Private Lab' }] })
        } };
        return null;
    } } });
    assert.deepEqual(manager._buildEnterLayerSubmenu('owner'), [
        { label: 'No accessible layers', disabled: true }
    ]);
    layers = [
        { ownerPublicKey: 'owner', id: 8, name: 'Shared Gallery' },
        { ownerPublicKey: 'other', id: 5, name: 'Other Owner' }
    ];
    assert.deepEqual(manager._buildEnterLayerSubmenu('owner').map(item => item.label),
        ['Shared Gallery']);
    layers = [];
    assert.equal(manager._buildEnterLayerSubmenu('owner')[0].disabled, true);
    assert.equal(refreshes, 3);
});
