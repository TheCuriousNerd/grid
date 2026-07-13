import assert from 'node:assert/strict';
import test from 'node:test';

import spacesModule, { registerSpaceConsoleCommands } from '../src/modules/core/spaces/index.js';
import networkModule, { registerNetworkConsoleCommands } from '../src/modules/core/network/index.js';
import { NetworkManager } from '../src/modules/core/network/NetworkManager.js';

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
