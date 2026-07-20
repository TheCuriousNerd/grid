import assert from 'node:assert/strict';
import test from 'node:test';

import { BehaviorRegistry } from '../src/modules/core/components/BehaviorRegistry.js';
import { ComponentRegistry } from '../src/modules/core/components/ComponentRegistry.js';
import { ComponentRuntimeManager } from '../src/modules/core/components/ComponentRuntimeManager.js';
import { createComponentReplicationAdapter } from '../src/modules/core/components/index.js';
import {
    COMPONENT_REPLICATION_MESSAGE_TYPE,
    ComponentReplicationManager
} from '../src/modules/core/components/ComponentReplicationManager.js';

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

test('replication interest follows verified presence activity for one owned layer only', () => {
    const owner = { id: 'owner-peer', publicKey: 'owner-key' };
    const visitor = { id: 'visitor-peer', publicKey: 'visitor-key' };
    const other = { id: 'other-peer', publicKey: 'other-key' };
    const peers = [owner, visitor, other];
    const verified = new Set(peers.map((peer) => peer.publicKey));
    let context = { type: 'personal', owner: 'local-key', targetLayer: 2 };
    let blocked = [];
    const presences = [
        {
            publicKey: 'visitor-key',
            activity: { context: 'visiting', owner: 'local-key', layerId: 2 }
        },
        {
            publicKey: 'other-key',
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
            getActiveLayer: () => context.targetLayer
        } }],
        ['core.presence', { api: { getRemotePresences: () => presences } }]
    ]);
    const adapter = createComponentReplicationAdapter({
        modules: { get: (id) => modules.get(id), emit() {} }
    });

    assert.deepEqual(adapter.listInterestedPeers({
        layerOwner: 'local-key', layerId: 2
    }), [{ peerId: 'visitor-peer', publicKey: 'visitor-key' }]);

    verified.delete('visitor-key');
    assert.deepEqual(adapter.listInterestedPeers({
        layerOwner: 'local-key', layerId: 2
    }), []);
    verified.add('visitor-key');
    blocked = [{ publicKey: 'visitor-key' }];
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

test('replication transport detaches from its owning emitter and rebinds across network reloads', () => {
    const createNetwork = (name) => {
        const listeners = new Map();
        let detached = 0;
        return {
            name,
            listeners,
            get detached() { return detached; },
            api: {
                on(type, listener) { listeners.set(type, listener); },
                off(type, listener) {
                    if (listeners.get(type) !== listener) return;
                    listeners.delete(type);
                    detached += 1;
                }
            }
        };
    };
    const first = createNetwork('first');
    const second = createNetwork('second');
    const third = createNetwork('third');
    const modules = new Map([
        ['core.network', first],
        ['core.users', { api: { getPublicKey: () => 'local-key' } }]
    ]);
    const adapter = createComponentReplicationAdapter({
        modules: { get: (id) => modules.get(id), emit() {} }
    });
    const manager = new ComponentReplicationManager({
        ...adapter,
        setInterval: null
    });

    assert.equal(manager.start(), true);
    assert.equal(first.listeners.has(COMPONENT_REPLICATION_MESSAGE_TYPE), true);

    // Rebinding after the module getter changes must still dispose the listener
    // from the original emitter, not call off() on the replacement.
    modules.set('core.network', second);
    assert.equal(manager.rebindTransport(), true);
    assert.equal(first.detached, 1);
    assert.equal(first.listeners.size, 0);
    assert.equal(second.listeners.has(COMPONENT_REPLICATION_MESSAGE_TYPE), true);

    modules.set('core.network', third);
    assert.equal(manager.rebindTransport(), true);
    assert.equal(second.detached, 1);
    assert.equal(second.listeners.size, 0);
    assert.equal(third.listeners.has(COMPONENT_REPLICATION_MESSAGE_TYPE), true);

    assert.equal(manager.destroy(), true);
    assert.equal(third.detached, 1);
    assert.equal(third.listeners.size, 0);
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
