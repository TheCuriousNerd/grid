// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';

import { BehaviorRegistry } from '../src/modules/core/components/BehaviorRegistry.js';
import { ComponentRegistry } from '../src/modules/core/components/ComponentRegistry.js';
import { ComponentRuntimeManager } from '../src/modules/core/components/ComponentRuntimeManager.js';
import {
    createComponentReplicationAdapter,
    resolveCoreEntityReplicationIdentity
} from '../src/modules/core/components/index.js';
import {
    COMPONENT_REPLICATION_MESSAGE_TYPE,
    ComponentReplicationManager
} from '../src/modules/core/components/ComponentReplicationManager.js';
import { createStateMachineComponentDefinition } from
    '../src/modules/core/components/builtins/StateMachineComponent.js';

function baseDefinition(overrides = {}) {
    return {
        type: 'test-runtime',
        version: 1,
        targets: ['object'],
        defaultProperties: { speed: 1 },
        propertySchema: { speed: { type: 'number' } },
        ...overrides
    };
}

test('component registry gives every definition one immutable replication contract', () => {
    const registry = new ComponentRegistry();
    registry.register(baseDefinition());
    const definition = registry.get('test-runtime');
    assert.equal(definition.replication.version, 1);
    assert.equal(definition.replication.runtime.mode, 'local-only');
    assert.equal(definition.replication.fields['*'], 'authored-configuration');
    assert.equal(Object.isFrozen(definition.replication), true);

    const carried = new ComponentRegistry(new Map([['legacy-plugin', {
        owner: 'ext.plugin',
        definition: baseDefinition({ type: 'legacy-plugin' })
    }]]));
    assert.equal(carried.get('legacy-plugin').replication.runtime.mode, 'local-only');

    assert.throws(() => registry.register(baseDefinition({
        type: 'invalid-replication',
        replication: { fields: { missing: 'local-only' } }
    })), /does not match a declared property/);
});

test('network adapter accepts only verified peer-bound signed messages and has no implicit interest fan-out', async () => {
    const listeners = new Map();
    const peer = { id: 'peer-1', publicKey: 'peer-key' };
    let sends = 0;
    const network = {
        api: {
            getPeerById(id) { return id === peer.id ? peer : null; },
            getPeerByPublicKey(key) { return key === peer.publicKey ? peer : null; },
            getConnectionStatus() { return 'connected'; },
            getNetworkTime(localNow = Date.now()) { return localNow + 25; },
            getNetworkClockId() { return 'clock-server-a'; },
            on(type, listener) { listeners.set(type, listener); },
            off(type, listener) {
                if (listeners.get(type) === listener) listeners.delete(type);
            },
            async sendSignedToPeer(peerId, type, payload) {
                sends++;
                return { peerId, type, payload, signature: 'signed' };
            }
        }
    };
    const modules = new Map([
        ['core.network', network],
        ['core.users', {
            api: {
                getPublicKey: () => 'local-key',
                getBlockedUsers: () => []
            }
        }]
    ]);
    const adapter = createComponentReplicationAdapter({
        modules: {
            get: (id) => modules.get(id),
            emit() {}
        }
    });

    assert.deepEqual(adapter.listInterestedPeers(), []);
    assert.equal(adapter.getNetworkClockId(), 'clock-server-a');
    assert.equal(adapter.getLocalPublicKey(), 'local-key');
    assert.deepEqual(adapter.resolvePeerForPublicKey('peer-key'), {
        peerId: 'peer-1', publicKey: 'peer-key'
    });
    assert.ok(await adapter.sendSigned('peer-1', 'component-runtime-v1', { packet: 1 }));
    assert.equal(sends, 1);
    assert.equal(await adapter.sendSigned('missing', 'component-runtime-v1', {}), false);

    const accepted = [];
    const dispose = adapter.subscribeSigned('component-runtime-v1', (message) => accepted.push(message));
    listeners.get('component-runtime-v1')({
        verified: false, fromPeerId: 'peer-1', signer: 'peer-key'
    });
    listeners.get('component-runtime-v1')({
        verified: true, fromPeerId: 'peer-1', signer: 'wrong-key'
    });
    listeners.get('component-runtime-v1')({
        verified: true, fromPeerId: 'peer-1', signer: 'peer-key', payload: { packet: 1 }
    });
    assert.equal(accepted.length, 1);
    assert.equal(dispose(), true);
    assert.equal(listeners.has('component-runtime-v1'), false);
});

test('replication interest follows each visible local or network layer context', () => {
    const owner = { id: 'owner-peer', publicKey: 'owner-key' };
    const visitorA = { id: 'visitor-a-peer', publicKey: 'visitor-a-key' };
    const visitorB = { id: 'visitor-b-peer', publicKey: 'visitor-b-key' };
    const peers = [owner, visitorA, visitorB];
    const verified = new Set(peers.map((peer) => peer.publicKey));
    const allowedVisitors = new Set(['visitor-a-key', 'visitor-b-key']);
    let context = { type: 'personal', owner: 'local-key', targetLayer: 2 };
    let visibleLayerIds = [2, 1];
    const loadedPresentationClockLayers = new Set([1]);
    let blocked = [];
    const presences = [
        {
            publicKey: 'visitor-a-key',
            activity: { context: 'visiting', owner: 'local-key', layerId: 2 }
        },
        {
            publicKey: 'visitor-b-key',
            activity: { context: 'visiting', owner: 'local-key', layerId: 1 }
        },
        {
            publicKey: 'owner-key',
            activity: { context: 'personal', owner: 'owner-key', layerId: 2 }
        }
    ];
    const modules = new Map([
        ['core.network', { api: {
            getPeerById: (id) => peers.find((peer) => peer.id === id) || null,
            getPeerByPublicKey: (key) => peers.find((peer) => peer.publicKey === key) || null,
            isPeerVerified: (key) => verified.has(key)
        } }],
        ['core.users', { api: {
            getPublicKey: () => 'local-key',
            getBlockedUsers: () => blocked
        } }],
        ['core.spaces', { api: {
            getContext: () => context,
            getActiveLayer: () => context.targetLayer,
            getVisibleLayerIds: () => [...visibleLayerIds],
            listLayerComposition: () => [{
                source: 'network',
                ownerPublicKey: 'owner-key',
                id: 2,
                runtimeLayerId: -2,
                overlay: true
            }],
            getLayerContext: (layerId) => layerId === -2
                ? { type: 'visiting', owner: 'owner-key', targetLayer: 2 }
                : context
        } }],
        ['core.permissions', { api: {
            canUserVisitLayer: (publicKey) => allowedVisitors.has(publicKey)
        } }],
        ['core.presence', { api: { getRemotePresences: () => presences } }],
        ['core.components', {
            presentationClock: {
                hasIdentity: (identity) =>
                    identity?.componentId === 'core:shared-presentation-clock'
                    && loadedPresentationClockLayers.has(Number(identity.layerId))
            }
        }]
    ]);
    const adapter = createComponentReplicationAdapter({
        modules: { get: (id) => modules.get(id), emit() {} }
    });

    assert.deepEqual(adapter.listInterestedPeers({
        layerOwner: 'local-key', layerId: 2
    }), [{ peerId: 'visitor-a-peer', publicKey: 'visitor-a-key' }]);
    assert.deepEqual(adapter.listInterestedPeers({
        layerOwner: 'local-key', layerId: 1
    }), [{ peerId: 'visitor-b-peer', publicKey: 'visitor-b-key' }]);
    assert.deepEqual(adapter.listInterestedPeers({
        layerOwner: 'owner-key', layerId: 2
    }), [{ peerId: 'owner-peer', publicKey: 'owner-key' }],
        'a network overlay resolves interest from its own runtime context');

    allowedVisitors.delete('visitor-b-key');
    assert.deepEqual(adapter.listInterestedPeers({
        layerOwner: 'local-key', layerId: 1
    }), [], 'a visible private layer does not trust self-asserted visitor activity');
    allowedVisitors.add('visitor-b-key');

    visibleLayerIds = [2];
    assert.deepEqual(adapter.listInterestedPeers({
        layerOwner: 'local-key', layerId: 1
    }), [], 'a retained visitor is not interested once its layer is no longer visible');
    assert.deepEqual(adapter.listInterestedPeers({
        layerOwner: 'local-key',
        layerId: 1,
        componentId: 'core:shared-presentation-clock'
    }), [{ peerId: 'visitor-b-peer', publicKey: 'visitor-b-key' }],
        'a loaded layer clock remains routable to its authorized visitor while hidden');
    loadedPresentationClockLayers.clear();
    assert.deepEqual(adapter.listInterestedPeers({
        layerOwner: 'local-key',
        layerId: 1,
        componentId: 'core:shared-presentation-clock'
    }), [], 'a released layer cannot retain synthetic clock interest');

    verified.delete('visitor-a-key');
    assert.deepEqual(adapter.listInterestedPeers({
        layerOwner: 'local-key', layerId: 2
    }), []);
    verified.add('visitor-a-key');
    blocked = [{ publicKey: 'visitor-a-key' }];
    assert.deepEqual(adapter.listInterestedPeers({
        layerOwner: 'local-key', layerId: 2
    }), []);

    blocked = [];
    context = { type: 'visiting', owner: 'owner-key', targetLayer: 2 };
    assert.deepEqual(adapter.listInterestedPeers({
        layerOwner: 'owner-key', layerId: 2
    }), [{ peerId: 'owner-peer', publicKey: 'owner-key' }]);
    assert.deepEqual(adapter.listInterestedPeers({
        layerOwner: 'owner-key', layerId: 1
    }), []);

    context = { type: 'plaza', owner: null, targetLayer: -1 };
    assert.deepEqual(adapter.listInterestedPeers({
        layerOwner: 'grid:plaza', layerId: -1
    }), []);
});

test('replication transport detaches from its owning emitter and rebinds across network reloads', async () => {
    const createNetwork = (name) => {
        const listeners = new Map();
        const sends = [];
        let detached = 0;
        const authorityPeer = {
            id: `${name}-authority-peer`,
            publicKey: 'authority-key'
        };
        return {
            name,
            listeners,
            sends,
            get detached() { return detached; },
            api: {
                on(type, listener) { listeners.set(type, listener); },
                off(type, listener) {
                    if (listeners.get(type) !== listener) return;
                    listeners.delete(type);
                    detached += 1;
                },
                getPeerById(id) {
                    return id === authorityPeer.id ? authorityPeer : null;
                },
                getPeerByPublicKey(publicKey) {
                    return publicKey === authorityPeer.publicKey ? authorityPeer : null;
                },
                getConnectionStatus() { return 'connected'; },
                async sendSignedToPeer(peerId, type, payload) {
                    sends.push({ peerId, type, payload: structuredClone(payload) });
                    return { signature: `${name}-signature` };
                }
            }
        };
    };
    const first = createNetwork('first');
    const second = createNetwork('second');
    const third = createNetwork('third');
    const fourth = createNetwork('fourth');
    const diagnosticEvents = [];
    const modules = new Map([
        ['core.network', first],
        ['core.users', { api: { getPublicKey: () => 'local-key' } }]
    ]);
    const adapter = createComponentReplicationAdapter({
        modules: {
            get: (id) => modules.get(id),
            emit(type, payload) {
                if (type === 'component:replication-diagnostic') {
                    diagnosticEvents.push(structuredClone(payload));
                }
            }
        }
    });
    const manager = new ComponentReplicationManager({
        ...adapter,
        setInterval: null
    });

    assert.equal(manager.start(), true);
    assert.equal(first.listeners.has(COMPONENT_REPLICATION_MESSAGE_TYPE), true);

    const replicationIdentity = {
        version: 1,
        layerOwner: 'authority-key',
        layerId: 0,
        targetKind: 'object',
        targetId: 'owner-wire-object-1',
        componentId: 'component-network-reload'
    };
    const runtime = { state: { value: 4 } };
    const definition = {
        propertySchema: { speed: { type: 'number' } },
        replication: {
            version: 1,
            fields: {
                '*': 'authored-configuration',
                speed: 'authored-configuration'
            },
            runtime: {
                mode: 'authoritative-state',
                authority: 'layer-owner',
                stateVersion: 1,
                snapshotHz: 2,
                captureState: (activeRuntime) => activeRuntime.state,
                validateState: (state) => Number.isFinite(state?.value),
                applyState(activeRuntime, state) {
                    activeRuntime.state = structuredClone(state);
                }
            }
        }
    };
    manager.registerRuntime({
        identity: replicationIdentity,
        definition,
        runtime,
        ownerPublicKey: 'authority-key',
        authorityPublicKey: 'authority-key'
    });
    const record = manager.getRecord(replicationIdentity);
    record.incoming = {
        epoch: 1,
        lastSequence: 12,
        hasBaseline: true,
        revision: 5
    };
    record.tick = 5;
    record.stateRevision = 5;
    record.currentState = { value: 4 };

    // Rebinding after the module getter changes must still dispose the listener
    // from the original emitter, not call off() on the replacement. A new
    // server peer id also restarts the authority's per-peer packet sequence, so
    // the follower must accept one fresh baseline rather than dropping it as a
    // duplicate of the previous transport stream.
    modules.set('core.network', second);
    assert.equal(manager.rebindTransport(), true);
    assert.equal(first.detached, 1);
    assert.equal(first.listeners.size, 0);
    assert.equal(second.listeners.has(COMPONENT_REPLICATION_MESSAGE_TYPE), true);
    assert.deepEqual(record.incoming, {
        epoch: 1,
        lastSequence: 0,
        hasBaseline: false,
        revision: 0
    });
    assert.deepEqual(runtime.state, { value: 4 },
        'transport replacement preserves the last presented follower state');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(second.sends.length, 1,
        'the first replacement proactively requests a baseline');
    const restartedBaseline = manager._packet(record, 'baseline', {
        stateVersion: 1,
        state: { value: 9 }
    }, {
        id: 'replacement-baseline-1',
        sequence: 1,
        tick: 5,
        revision: 5
    });
    second.listeners.get(COMPONENT_REPLICATION_MESSAGE_TYPE)({
        verified: true,
        fromPeerId: 'second-authority-peer',
        signer: 'authority-key',
        timestamp: Date.now(),
        receivedAt: Date.now(),
        payload: { packet: restartedBaseline }
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(runtime.state, { value: 9 },
        'a fresh baseline starting at sequence one is accepted after rebind');
    assert.equal(record.incoming.hasBaseline, true);
    assert.equal(record.incoming.lastSequence, 1);

    modules.set('core.network', third);
    assert.equal(manager.rebindTransport(), true);
    assert.equal(second.detached, 1);
    assert.equal(second.listeners.size, 0);
    assert.equal(third.listeners.has(COMPONENT_REPLICATION_MESSAGE_TYPE), true);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(third.sends.length, 1,
        'a repeated replacement bypasses the old request cooldown');
    assert.equal(third.sends[0].payload.packet.payload.name, '@baseline-request');

    // A reconnect can rebuild the remote object immediately after transport
    // rebind. The old generation's queued request must cancel quietly while
    // the replacement generation issues its own request.
    modules.set('core.network', fourth);
    assert.equal(manager.rebindTransport(), true);
    manager.registerRuntime({
        identity: replicationIdentity,
        definition,
        runtime: { state: { value: -1 } },
        ownerPublicKey: 'authority-key',
        authorityPublicKey: 'authority-key'
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(fourth.sends.length, 1,
        'only the replacement runtime sends a baseline request');
    assert.equal(diagnosticEvents.some((event) =>
        event.type === 'lifecycle-operation-cancelled'
        && event.code === 'COMPONENT_RUNTIME_REPLACED'
        && event.operation === 'transport-rebaseline-failed'), true);
    assert.equal(manager.getDiagnostics(replicationIdentity).diagnostics.lastError, null);
    assert.equal(manager.getDiagnostics().global.lastError, null);

    assert.equal(manager.destroy(), true);
    assert.equal(fourth.detached, 1);
    assert.equal(fourth.listeners.size, 0);
});

test('runtime manager owns animation bindings and replication registration through teardown', async () => {
    const registrations = [];
    let disposed = 0;
    const replication = {
        registerRuntime(options) {
            registrations.push(options);
            return () => {
                disposed++;
                return true;
            };
        }
    };
    const object = {
        id: 'object-1',
        data: {
            owner: 'object-owner-key',
            components: [{
                id: 'component-1', type: 'test-runtime', version: 1,
                enabled: true, properties: { speed: 1 }
            }]
        }
    };
    const activeIds = new Set([object.id]);
    const modules = new Map([
        ['core.spaces', {
            api: {
                getActiveLayer: () => 3,
                getActiveEntityIds: () => activeIds,
                getContext: () => ({ type: 'personal', targetLayer: 3 }),
                getLayerInfo: () => ({ owner: 'layer-owner-key' })
            }
        }],
        ['core.entities', { api: { get: (id) => id === object.id ? object : null } }]
    ]);
    const grid = { modules: { get: (id) => modules.get(id), emit() {} } };
    const registry = new ComponentRegistry();
    registry.register(baseDefinition({
        createRuntime() {
            return { start() {}, destroy() {} };
        }
    }));
    const manager = new ComponentRuntimeManager(
        grid,
        registry,
        new BehaviorRegistry(),
        null,
        { replication }
    );

    manager.attachObject(object);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(registrations.length, 1);
    assert.deepEqual(registrations[0].identity, {
        version: 1,
        layerOwner: 'layer-owner-key',
        layerId: 3,
        targetKind: 'object',
        targetId: 'object-1',
        componentId: 'component-1'
    });
    assert.equal(registrations[0].definition.replication.runtime.mode, 'local-only');
    assert.equal(registrations[0].ownerPublicKey, 'object-owner-key');
    assert.equal(registrations[0].objectOwnerPublicKey, 'object-owner-key');
    assert.ok(manager.animationBindings);

    manager.destroy();
    assert.equal(disposed, 1);
    assert.equal(manager.animationBindings, null);
});

test('media runtimes register replication while local asset hydration is still pending', async () => {
    const registrations = [];
    let finishStart;
    let startFinished = false;
    const startGate = new Promise((resolve) => {
        finishStart = () => {
            startFinished = true;
            resolve();
        };
    });
    const replication = {
        registerRuntime(options) {
            registrations.push(options);
            return () => true;
        }
    };
    const object = {
        id: 'pending-media-object',
        data: {
            owner: 'layer-owner-key',
            components: [{
                id: 'pending-media-component',
                type: 'pending-media-runtime',
                version: 1,
                enabled: true,
                properties: { speed: 1 }
            }]
        }
    };
    const modules = new Map([
        ['core.spaces', {
            api: {
                getActiveLayer: () => 3,
                getActiveEntityIds: () => new Set([object.id]),
                getContext: () => ({
                    type: 'personal', owner: 'layer-owner-key', targetLayer: 3
                }),
                getLayerInfo: () => ({ owner: 'layer-owner-key' })
            }
        }],
        ['core.entities', {
            api: { get: (id) => id === object.id ? object : null }
        }]
    ]);
    const grid = { modules: { get: (id) => modules.get(id), emit() {} } };
    const registry = new ComponentRegistry();
    registry.register(baseDefinition({
        type: 'pending-media-runtime',
        createRuntime: () => ({
            registerReplicationBeforeStart: true,
            start: () => startGate,
            destroy() {}
        })
    }));
    const manager = new ComponentRuntimeManager(
        grid, registry, new BehaviorRegistry(), null, { replication });

    manager.attachObject(object);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(startFinished, false);
    assert.equal(registrations.length, 1,
        'the logical runtime can receive transport state before bytes finish loading');
    assert.equal(registrations[0].runtime.registerReplicationBeforeStart, true);

    finishStart();
    await new Promise((resolve) => setImmediate(resolve));
    manager.destroy();
});

test('runtime manager auto-acquires fixed layer-owner authority only for the matching signer', async () => {
    const registrations = [];
    const replication = {
        registerRuntime(options) {
            registrations.push(options);
            return () => true;
        }
    };
    const object = {
        id: 'shared-object',
        data: {
            owner: 'object-owner-key',
            components: [{
                id: 'shared-component', type: 'shared-runtime', version: 1,
                enabled: true, properties: { speed: 1 }
            }]
        }
    };
    const modules = new Map([
        ['core.spaces', {
            api: {
                getActiveLayer: () => 3,
                getActiveEntityIds: () => new Set([object.id]),
                getContext: () => ({
                    type: 'personal', owner: 'layer-owner-key', targetLayer: 3
                }),
                getLayerInfo: () => ({ owner: 'layer-owner-key' })
            }
        }],
        ['core.users', {
            api: { getCurrentUser: () => ({ publicKey: 'layer-owner-key' }) }
        }],
        ['core.entities', { api: { get: (id) => id === object.id ? object : null } }]
    ]);
    const grid = { modules: { get: (id) => modules.get(id), emit() {} } };
    const registry = new ComponentRegistry();
    registry.register(baseDefinition({
        type: 'shared-runtime',
        replication: {
            runtime: {
                mode: 'authoritative-state', authority: 'layer-owner',
                snapshotHz: 1,
                captureState: () => ({ value: 1 }),
                applyState() {}
            }
        },
        createRuntime: () => ({ start() {}, destroy() {} })
    }));
    const manager = new ComponentRuntimeManager(
        grid, registry, new BehaviorRegistry(), null, { replication });

    manager.attachObject(object);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(registrations.length, 1);
    assert.equal(registrations[0].acquire, true);

    manager.destroy();
});

test('runtime manager rebinds overlaid network runtimes after their stable wire identity is committed', async () => {
    const registrations = [];
    let disposed = 0;
    const replication = {
        registerRuntime(options) {
            registrations.push(options);
            return () => {
                disposed++;
                return true;
            };
        }
    };
    const object = {
        id: 'local-object-id',
        data: {
            owner: 'layer-owner-key',
            components: [{
                id: 'shared-component', type: 'shared-runtime', version: 1,
                enabled: true, properties: { speed: 1 }
            }]
        }
    };
    const context = { type: 'personal', owner: 'visitor-key', targetLayer: 0 };
    const remoteContext = { type: 'visiting', owner: 'layer-owner-key', targetLayer: 7 };
    const remoteEntityIdMap = new Map();
    const spaces = {
        api: {
            getActiveLayer: () => 0,
            getActiveEntityIds: () => new Set([object.id]),
            getVisibleLayerIds: () => new Set([0, -2]),
            getContext: () => context,
            getLayerContext: (layerId) => layerId === -2 ? remoteContext : context,
            getLayerInfo: () => null,
            getEntityLayerId: () => -2,
            getRemoteWireEntityId: (runtimeLayerId, localEntityId) => {
                if (runtimeLayerId !== -2) return null;
                return [...remoteEntityIdMap].find(([, localId]) =>
                    localId === localEntityId)?.[0] || null;
            }
        }
    };
    const modules = new Map([
        ['core.spaces', spaces],
        ['core.users', {
            api: { getCurrentUser: () => ({ publicKey: 'visitor-key' }) }
        }],
        ['core.entities', { api: { get: (id) => id === object.id ? object : null } }]
    ]);
    const grid = { modules: { get: (id) => modules.get(id), emit() {} } };
    const registry = new ComponentRegistry();
    registry.register(baseDefinition({
        type: 'shared-runtime',
        runtimeScope: 'visible',
        replication: {
            runtime: {
                mode: 'authoritative-state', authority: 'layer-owner',
                snapshotHz: 1,
                captureState: () => ({ value: 1 }),
                applyState() {}
            }
        },
        createRuntime: () => ({ start() {}, destroy() {} })
    }));
    const manager = new ComponentRuntimeManager(
        grid, registry, new BehaviorRegistry(), null, { replication });

    manager.attachObject(object);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(registrations.length, 0,
        'the pre-commit network overlay has no trustworthy replication identity');

    remoteEntityIdMap.set('wire-object-id', object.id);
    assert.equal(manager.refreshReplicationRegistrations(), 1);
    assert.deepEqual(registrations[0].identity, {
        version: 1,
        layerOwner: 'layer-owner-key',
        layerId: 7,
        targetKind: 'object',
        targetId: 'wire-object-id',
        componentId: 'shared-component'
    });
    assert.equal(registrations[0].acquire, false);
    assert.equal(manager.refreshReplicationRegistrations(), 0,
        'a stable identity does not register twice');

    manager.destroy();
    assert.equal(disposed, 1);
});

test('State Machine remote commands reuse object mutation permissions', async () => {
    const identity = {
        version: 1,
        layerOwner: 'layer-owner-key',
        layerId: 3,
        targetKind: 'object',
        targetId: 'object-1',
        componentId: 'state-machine-1'
    };
    const permissionChecks = [];
    const object = {
        id: 'object-1',
        data: {
            owner: 'object-owner-key',
            mutationAccess: { mode: 'specific', users: ['editor-key'] }
        }
    };
    const runtimeRecord = {
        definition: { type: 'state-machine' },
        host: { object }
    };
    const components = {
        runtime: {
            getRecord: (id) => id === identity.componentId ? runtimeRecord : null,
            getReplicationIdentity: (id) => id === identity.componentId ? identity : null
        }
    };
    const modules = new Map([
        ['core.components', components],
        ['core.permissions', {
            api: {
                canUser(signer, action, options) {
                    permissionChecks.push({ signer, action, options });
                    return signer === 'editor-key';
                }
            }
        }]
    ]);
    const adapter = createComponentReplicationAdapter({
        modules: { get: (id) => modules.get(id), emit() {} }
    });

    assert.equal(await adapter.validateCommandPermission({
        identity, signer: 'editor-key', command: 'trigger'
    }), true);
    assert.equal(await adapter.validateCommandPermission({
        identity, signer: 'viewer-key', command: 'trigger'
    }), false);
    assert.deepEqual(permissionChecks[0], {
        signer: 'editor-key',
        action: 'entity:modify',
        options: {
            layerId: 3,
            targetOwnerId: 'object-owner-key',
            targetAccess: { mode: 'specific', users: ['editor-key'] }
        }
    });
});

test('core file media resolves the authored layer wire identity and rejects Plaza', () => {
    const object = { id: 'local-file-id', data: { owner: 'file-owner-key' } };
    let context = { type: 'personal', owner: 'layer-owner-key', targetLayer: 3 };
    let entityLayer = 3;
    const spaces = {
        manager: { remoteEntityIdMap: new Map([['wire-file-id', 'local-file-id']]) },
        api: {
            getContext: () => context,
            getEntityLayerId: () => entityLayer,
            getActiveLayer: () => entityLayer,
            getLayerContext: () => context,
            getLayerInfo: () => ({ owner: context.owner }),
            getRemoteWireEntityId: () => context.type === 'visiting'
                ? 'wire-file-id'
                : null
        }
    };
    const grid = {
        modules: { get: (id) => id === 'core.spaces' ? spaces : null }
    };

    assert.deepEqual(resolveCoreEntityReplicationIdentity(
        grid, object, 'core:file-media-playback'
    ), {
        version: 1,
        layerOwner: 'layer-owner-key',
        layerId: 3,
        targetKind: 'object',
        targetId: 'local-file-id',
        componentId: 'core:file-media-playback'
    });

    context = {
        type: 'visiting',
        owner: 'remote-layer-owner-key',
        targetLayer: 7
    };
    entityLayer = -2;
    assert.deepEqual(resolveCoreEntityReplicationIdentity(
        grid, object, 'core:file-media-playback'
    ), {
        version: 1,
        layerOwner: 'remote-layer-owner-key',
        layerId: 7,
        targetKind: 'object',
        targetId: 'wire-file-id',
        componentId: 'core:file-media-playback'
    });

    context = { type: 'plaza' };
    assert.equal(resolveCoreEntityReplicationIdentity(
        grid, object, 'core:file-media-playback'
    ), null);
});

test('transient directory media derives one wire identity from root and child ancestry', () => {
    const makeClient = (suffix) => {
        const root = {
            id: `local-root-${suffix}`,
            type: 'core:directory',
            data: { owner: 'remote-layer-owner-key' }
        };
        const nested = {
            id: `local-folder-${suffix}`,
            type: 'core:directory',
            data: {
                transient: true,
                parentDir: root.id,
                childId: 'stable-folder-cid',
                owner: 'remote-layer-owner-key'
            }
        };
        const file = {
            id: `local-file-${suffix}`,
            type: 'core:file',
            data: {
                transient: true,
                parentDir: nested.id,
                childId: 'stable-file-cid',
                owner: 'remote-layer-owner-key'
            }
        };
        const entities = new Map([
            [root.id, root],
            [nested.id, nested],
            [file.id, file]
        ]);
        const context = {
            type: 'visiting',
            owner: 'remote-layer-owner-key',
            targetLayer: 7
        };
        const spaces = {
            manager: {
                remoteEntityIdMap: new Map([['wire-root-directory-id', root.id]])
            },
            api: {
                getContext: () => context,
                getEntityLayerId: (id) => id === root.id ? -2 : null,
                getActiveLayer: () => -2,
                getLayerContext: () => context,
                getLayerInfo: () => ({ owner: context.owner }),
                getRemoteWireEntityId: (_runtimeLayerId, id) =>
                    id === root.id ? 'wire-root-directory-id' : null
            }
        };
        const grid = {
            modules: {
                get(id) {
                    if (id === 'core.entities') return { api: { get: (key) => entities.get(key) } };
                    if (id === 'core.spaces') return spaces;
                    return null;
                }
            }
        };
        return { grid, file };
    };
    const first = makeClient('a');
    const second = makeClient('b');
    const firstIdentity = resolveCoreEntityReplicationIdentity(
        first.grid, first.file, 'core:file-media-playback');
    const secondIdentity = resolveCoreEntityReplicationIdentity(
        second.grid, second.file, 'core:file-media-playback');

    assert.deepEqual(firstIdentity, secondIdentity);
    assert.deepEqual(firstIdentity, {
        version: 1,
        layerOwner: 'remote-layer-owner-key',
        layerId: 7,
        targetKind: 'object',
        targetId: 'wire-root-directory-id',
        componentId:
            'core:file-media-playback:directory-child:v1:' +
            '17:stable-folder-cid15:stable-file-cid'
    });
});

test('transient directory media identity fails closed for incomplete or cyclic ancestry', () => {
    const root = {
        id: 'root',
        data: { owner: 'owner-key' }
    };
    const malformed = {
        id: 'malformed-child',
        data: {
            transient: true,
            parentDir: root.id,
            owner: 'owner-key'
        }
    };
    const cycleA = {
        id: 'cycle-a',
        data: {
            transient: true,
            parentDir: 'cycle-b',
            childId: 'a',
            owner: 'owner-key'
        }
    };
    const cycleB = {
        id: 'cycle-b',
        data: {
            transient: true,
            parentDir: cycleA.id,
            childId: 'b',
            owner: 'owner-key'
        }
    };
    const entities = new Map([
        [root.id, root],
        [malformed.id, malformed],
        [cycleA.id, cycleA],
        [cycleB.id, cycleB]
    ]);
    const spaces = {
        api: {
            getContext: () => ({ type: 'personal', owner: 'owner-key' }),
            getEntityLayerId: () => 3,
            getActiveLayer: () => 3,
            getLayerContext: () => ({ type: 'personal', owner: 'owner-key' }),
            getLayerInfo: () => ({ owner: 'owner-key' })
        }
    };
    const grid = {
        modules: {
            get(id) {
                if (id === 'core.entities') return { api: { get: (key) => entities.get(key) } };
                if (id === 'core.spaces') return spaces;
                return null;
            }
        }
    };

    assert.equal(resolveCoreEntityReplicationIdentity(
        grid, malformed, 'core:file-media-playback'), null);
    assert.equal(resolveCoreEntityReplicationIdentity(
        grid, cycleA, 'core:file-media-playback'), null);

    const validChild = {
        id: 'untracked-child',
        data: {
            transient: true,
            parentDir: root.id,
            childId: 'valid-cid',
            owner: 'owner-key'
        }
    };
    entities.set(validChild.id, validChild);
    spaces.api.getEntityLayerId = () => null;
    assert.equal(resolveCoreEntityReplicationIdentity(
        grid, validChild, 'core:file-media-playback'), null);
});

test('core file media transport is available to Viewers without entity mutation', async () => {
    const identity = {
        version: 1,
        layerOwner: 'layer-owner-key',
        layerId: 3,
        targetKind: 'object',
        targetId: 'file-object-1',
        componentId: 'core:file-media-playback'
    };
    const object = {
        id: identity.targetId,
        data: {
            owner: 'file-owner-key',
            mutationAccess: { mode: 'specific', users: ['collaborator-key'] }
        }
    };
    const key = [
        identity.version,
        identity.layerOwner,
        identity.layerId,
        identity.targetKind,
        identity.targetId,
        identity.componentId
    ].join('\u0000');
    const components = {
        _externalReplicationRuntimes: new Map([[key, {
            identity,
            definition: { type: 'file-media-playback' },
            host: { object }
        }]])
    };
    const modules = new Map([
        ['core.components', components],
        ['core.permissions', {
            api: {
                canUser(signer, action, options) {
                    return ['collaborator-key', 'viewer-key'].includes(signer)
                        && action === 'entity:media-control'
                        && options.targetOwnerId === object.data.owner
                        && options.targetAccess === object.data.mutationAccess;
                }
            }
        }]
    ]);
    const adapter = createComponentReplicationAdapter({
        modules: { get: (id) => modules.get(id), emit() {} }
    });

    assert.equal(await adapter.validateCommandPermission({
        identity,
        signer: 'collaborator-key',
        command: 'seek'
    }), true);
    assert.equal(await adapter.validateCommandPermission({
        identity,
        signer: 'viewer-key',
        command: 'play'
    }), true);
    assert.equal(await adapter.validateCommandPermission({
        identity,
        signer: 'revoked-key',
        command: 'play'
    }), false);
});

test('built-in media uses Viewer transport permission while effects retain mutation permission', async () => {
    const permittedTypes = [
        'media-screen',
        'audio-source',
        'rigid-body',
        'particle-effects',
        'vfx-graph'
    ];
    const object = {
        id: 'shared-effects-object',
        data: {
            owner: 'object-owner-key',
            mutationAccess: { mode: 'specific', users: ['collaborator-key'] }
        }
    };
    const permissionChecks = [];
    const components = {
        runtime: {
            getRecord(componentId) {
                const type = componentId.replace(/^component-/, '');
                return permittedTypes.includes(type)
                    ? { definition: { type }, host: { object } }
                    : null;
            },
            getReplicationIdentity(componentId) {
                const type = componentId.replace(/^component-/, '');
                return permittedTypes.includes(type)
                    ? {
                        version: 1,
                        layerOwner: 'layer-owner-key',
                        layerId: 3,
                        targetKind: 'object',
                        targetId: object.id,
                        componentId
                    }
                    : null;
            }
        }
    };
    const modules = new Map([
        ['core.components', components],
        ['core.permissions', {
            api: {
                canUser(signer, action, options) {
                    permissionChecks.push({ signer, action, options });
                    const permitted = action === 'entity:media-control'
                        ? ['collaborator-key', 'viewer-key'].includes(signer)
                        : action === 'entity:modify' && signer === 'collaborator-key';
                    return permitted
                        && options.targetOwnerId === object.data.owner
                        && options.targetAccess === object.data.mutationAccess;
                }
            }
        }]
    ]);
    const adapter = createComponentReplicationAdapter({
        modules: { get: (id) => modules.get(id), emit() {} }
    });

    for (const type of permittedTypes) {
        const identity = components.runtime.getReplicationIdentity(`component-${type}`);
        const expectedAction = ['media-screen', 'audio-source'].includes(type)
            ? 'entity:media-control'
            : 'entity:modify';
        assert.equal(await adapter.validateCommandPermission({
            identity,
            signer: 'collaborator-key',
            command: 'test-command'
        }), true, `${type} collaborator command is allowed`);
        assert.equal(permissionChecks.at(-1).action, expectedAction);
        assert.equal(await adapter.validateCommandPermission({
            identity,
            signer: 'viewer-key',
            command: 'test-command'
        }), expectedAction === 'entity:media-control',
        `${type} viewer command follows its narrow transport permission`);
    }
    assert.equal(permissionChecks.length, permittedTypes.length * 2);
});

test('fixed-owner authority may advance its epoch without widening designated handoff', async () => {
    const identity = {
        version: 1,
        layerOwner: 'layer-owner-key',
        layerId: 3,
        targetKind: 'object',
        targetId: 'object-1',
        componentId: 'state-machine-1'
    };
    const runtimeRecord = {
        definition: {
            replication: { runtime: { authority: 'layer-owner' } }
        },
        host: { object: { data: { owner: 'object-owner-key' } } }
    };
    const components = {
        runtime: {
            getRecord: (id) => id === identity.componentId ? runtimeRecord : null,
            getReplicationIdentity: (id) => id === identity.componentId ? identity : null
        }
    };
    const modules = new Map([['core.components', components]]);
    const adapter = createComponentReplicationAdapter({
        modules: { get: (id) => modules.get(id), emit() {} }
    });
    const transition = {
        identity,
        currentAuthority: 'layer-owner-key',
        currentEpoch: 1,
        packet: { authority: { publicKey: 'layer-owner-key', epoch: 2 } },
        provenance: { signer: 'layer-owner-key' }
    };

    assert.equal(await adapter.validateAuthorityTransition(transition), true);
    assert.equal(await adapter.validateAuthorityTransition({
        ...transition,
        provenance: { signer: 'visitor-key' }
    }), false);
    assert.equal(await adapter.validateAuthorityTransition({
        ...transition,
        packet: { authority: { publicKey: 'visitor-key', epoch: 2 } },
        provenance: { signer: 'visitor-key' }
    }), false);

    runtimeRecord.definition.replication.runtime.authority = 'designated';
    assert.equal(await adapter.validateAuthorityTransition(transition), false,
        'designated transitions still require a registered authority provider');
});

test('the synthetic shared presentation clock accepts only its layer owner epoch', async () => {
    const identity = {
        version: 1,
        layerOwner: 'layer-owner-key',
        layerId: 3,
        targetKind: 'space',
        targetId: '3',
        componentId: 'core:shared-presentation-clock'
    };
    const modules = new Map([['core.components', {
        presentationClock: {
            identity: null,
            getIdentity(candidate) {
                return candidate?.layerOwner === identity.layerOwner
                    && Number(candidate?.layerId) === identity.layerId
                    && candidate?.targetKind === identity.targetKind
                    && String(candidate?.targetId) === identity.targetId
                    && candidate?.componentId === identity.componentId
                    ? identity
                    : null;
            }
        }
    }]]);
    const adapter = createComponentReplicationAdapter({
        modules: { get: (id) => modules.get(id), emit() {} }
    });
    const transition = {
        identity,
        currentAuthority: 'layer-owner-key',
        currentEpoch: 2,
        packet: { authority: { publicKey: 'layer-owner-key', epoch: 3 } },
        provenance: { signer: 'layer-owner-key' }
    };

    assert.equal(await adapter.validateAuthorityTransition(transition), true);
    assert.equal(await adapter.validateAuthorityTransition({
        ...transition,
        provenance: { signer: 'visitor-key' }
    }), false);
    assert.equal(await adapter.validateAuthorityTransition({
        ...transition,
        identity: { ...identity, targetId: 'forged-layer' }
    }), false);
});

test('State Machine follower actions fail closed without poisoning runtime status', async () => {
    const registry = new ComponentRegistry();
    registry.register(createStateMachineComponentDefinition());
    const component = registry.create('state-machine', {
        initialState: 'idle',
        states: [{ name: 'idle', onEnter: [], onExit: [] }],
        variables: {},
        transitions: []
    }, { id: 'state-machine-1', targetKind: 'object' });
    const object = {
        id: 'object-1',
        data: { owner: 'layer-owner-key', components: [component] }
    };
    const modules = new Map([
        ['core.spaces', {
            api: {
                getActiveLayer: () => 3,
                getActiveEntityIds: () => new Set([object.id]),
                getContext: () => ({
                    type: 'personal', owner: 'layer-owner-key', targetLayer: 3
                }),
                getLayerInfo: () => ({ owner: 'layer-owner-key' })
            }
        }],
        ['core.users', {
            api: { getCurrentUser: () => ({ publicKey: 'visitor-key' }) }
        }],
        ['core.entities', { api: { get: (id) => id === object.id ? object : null } }]
    ]);
    const grid = { modules: { get: (id) => modules.get(id), emit() {} } };
    const replication = new ComponentReplicationManager({
        getLocalPublicKey: () => 'visitor-key',
        resolvePeerForPublicKey: () => null,
        setInterval: null
    });
    const runtime = new ComponentRuntimeManager(
        grid, registry, new BehaviorRegistry(), null, { replication });

    runtime.attachObject(object);
    for (let turn = 0; turn < 4; turn++) {
        await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(await runtime.invokeComponentAction(component.id, 'reset'), false);
    assert.equal(runtime.getStatus({ kind: 'object', id: object.id }, component.id).state,
        'ready');

    runtime.destroy();
    replication.destroy();
});

test('owner-local State Machine actions use replication and publish the final chained state', async () => {
    const emitted = [];
    const registry = new ComponentRegistry();
    registry.register(createStateMachineComponentDefinition());
    const chainedAction = {
        id: 'to-c-action',
        type: 'invoke-component-action',
        target: {
            kind: 'component', objectId: 'self', componentId: 'state-machine-1'
        },
        actionName: 'trigger',
        args: { event: 'to-c' }
    };
    const component = registry.create('state-machine', {
        initialState: 'a',
        states: [
            { name: 'a', onEnter: [], onExit: [] },
            { name: 'b', onEnter: [chainedAction], onExit: [] },
            { name: 'c', onEnter: [], onExit: [] }
        ],
        variables: {},
        transitions: [
            { event: 'to-b', from: 'a', to: 'b', conditions: [], actions: [] },
            { event: 'to-c', from: 'b', to: 'c', conditions: [], actions: [] }
        ]
    }, { id: 'state-machine-1', targetKind: 'object' });
    const object = {
        id: 'object-1',
        data: { owner: 'layer-owner-key', components: [component] }
    };
    const modules = new Map([
        ['core.spaces', {
            api: {
                getActiveLayer: () => 3,
                getActiveEntityIds: () => new Set([object.id]),
                getContext: () => ({
                    type: 'personal', owner: 'layer-owner-key', targetLayer: 3
                }),
                getLayerInfo: () => ({ owner: 'layer-owner-key' })
            }
        }],
        ['core.users', {
            api: { getCurrentUser: () => ({ publicKey: 'layer-owner-key' }) }
        }],
        ['core.entities', { api: { get: (id) => id === object.id ? object : null } }]
    ]);
    const grid = {
        modules: {
            get: (id) => modules.get(id),
            emit(name, payload) { emitted.push({ name, payload }); }
        }
    };
    const replication = new ComponentReplicationManager({
        getLocalPublicKey: () => 'layer-owner-key',
        listInterestedPeers: () => [],
        setInterval: null
    });
    const runtime = new ComponentRuntimeManager(
        grid, registry, new BehaviorRegistry(), null, { replication });

    runtime.attachObject(object);
    for (let turn = 0; turn < 6; turn++) {
        await new Promise((resolve) => setImmediate(resolve));
    }
    const identity = runtime.getReplicationIdentity(component.id);
    assert.equal(replication.isAuthority(identity), true);
    assert.equal((await Promise.race([
        runtime.invokeComponentAction(component.id, 'trigger', { event: 'to-b' }),
        new Promise((_, reject) => setTimeout(
            () => reject(new Error('replicated State Machine action timed out')), 1000))
    ])), true);

    const state = runtime.getRecord(component.id).runtime.captureReplicatedState();
    assert.deepEqual(state, { state: 'c', variables: {} });
    assert.deepEqual(replication.getRecord(identity).currentState, state,
        'the command publishes after its reentrant transition queue drains');
    assert.equal(emitted.some((entry) =>
        entry.name === 'component:action-blocked'), false);

    const beforeReload = replication.getDiagnostics(identity);
    const reloadState = replication.exportReloadState();
    runtime.destroy();
    replication.destroy();

    const reloadedReplication = new ComponentReplicationManager({
        getLocalPublicKey: () => 'layer-owner-key',
        listInterestedPeers: () => [],
        setInterval: null,
        reloadState
    });
    const reloadedRuntime = new ComponentRuntimeManager(
        grid, registry, new BehaviorRegistry(), null,
        { replication: reloadedReplication });
    reloadedRuntime.attachObject(object);
    for (let turn = 0; turn < 6; turn++) {
        await new Promise((resolve) => setImmediate(resolve));
    }
    const reloadedIdentity = reloadedRuntime.getReplicationIdentity(component.id);
    const afterReload = reloadedReplication.getDiagnostics(reloadedIdentity);
    assert.deepEqual(
        reloadedRuntime.getRecord(component.id).runtime.captureReplicatedState(),
        { state: 'c', variables: {} },
        'hot reload restores transient authority state instead of replaying authored actions'
    );
    assert.equal(afterReload.authorityEpoch, beforeReload.authorityEpoch + 1,
        'hot reload advances the authority epoch for unreloaded followers');
    assert.equal(afterReload.revision, beforeReload.revision,
        'the new epoch may preserve the current state revision');
    const profilerEntry = reloadedRuntime.getProfilerSnapshot().instances.find(
        (entry) => entry.id === component.id);
    assert.equal(profilerEntry.type, 'state-machine');
    assert.equal(profilerEntry.replication.role, 'authority',
        'unscheduled shared runtimes still surface in the Component Profiler');

    reloadedRuntime.destroy();
    reloadedReplication.destroy();
});
