// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';

import { BehaviorRegistry } from '../src/modules/core/components/BehaviorRegistry.js';
import { ComponentAuthorityProviderRegistry } from
    '../src/modules/core/components/ComponentAuthorityProviderRegistry.js';
import { ComponentRegistry } from '../src/modules/core/components/ComponentRegistry.js';
import { ComponentRuntimeManager } from
    '../src/modules/core/components/ComponentRuntimeManager.js';
import componentsModule, {
    createComponentReplicationAdapter
} from '../src/modules/core/components/index.js';

function sharedDefinition(createRuntime) {
    return {
        type: 'shared-test-runtime',
        version: 1,
        targets: ['object'],
        defaultProperties: {},
        propertySchema: {},
        replication: {
            runtime: {
                mode: 'authoritative-state',
                authority: 'layer-owner',
                captureState: () => ({ value: 1 }),
                applyState: () => true
            }
        },
        createRuntime
    };
}

test('signed adapter delegates authority decisions only to the active scoped provider', async () => {
    const providers = new ComponentAuthorityProviderRegistry();
    const identity = {
        version: 1, layerOwner: 'owner-key', layerId: 3,
        targetKind: 'object', targetId: 'object-1', componentId: 'component-1'
    };
    providers.register(Symbol('authority'), {
        supports: (value) => value.layerId === 3,
        validateAuthorityTransition: ({ packet }) => packet.authority.epoch === 2,
        validateCommandPermission: ({ command }) => command === 'approved'
    }, { owner: 'ext.authority' });
    const grid = { modules: { get: () => null, emit() {} } };
    const adapter = createComponentReplicationAdapter(grid, {
        authorityProviders: providers
    });

    assert.equal(await adapter.validateAuthorityTransition({
        identity, packet: { authority: { epoch: 2 } }
    }), true);
    assert.equal(await adapter.validateAuthorityTransition({
        identity, packet: { authority: { epoch: 1 } }
    }), false);
    assert.equal(await adapter.validateCommandPermission({ identity, command: 'approved' }), true);
    assert.equal(await adapter.validateCommandPermission({ identity, command: 'denied' }), false);
    assert.equal(await adapter.validateCommandPermission({
        identity: { ...identity, layerId: 9 }, command: 'approved'
    }), false);
});

test('component runtimes receive a lifecycle-scoped narrow replication facade', async () => {
    let facade = null;
    let registered = null;
    const authorityController = new AbortController();
    const calls = [];
    const replication = {
        registerRuntime(options) {
            registered = options;
            return () => true;
        },
        getRecord: () => ({ authorityController }),
        isAuthority: () => true,
        getDiagnostics: () => ({ role: 'authority', authorityEpoch: 2 }),
        advanceAuthorityTick(identity, count) {
            calls.push(['tick', identity, count]);
            return 7;
        },
        publishBaseline(identity, state, options) {
            calls.push(['baseline', identity, state, options]);
            return Promise.resolve({ sent: true });
        },
        publishDelta(identity, delta, options) {
            calls.push(['delta', identity, delta, options]);
            return Promise.resolve({ sent: true });
        },
        publishEvent(identity, name, data, options) {
            calls.push(['event', identity, name, data, options]);
            return Promise.resolve({ sent: true });
        },
        sendCommand(identity, name, args, options) {
            calls.push(['command', identity, name, args, options]);
            return Promise.resolve({ sent: true });
        }
    };
    const object = {
        id: 'object-1',
        data: {
            owner: 'object-owner-key',
            components: [{
                id: 'component-1', type: 'shared-test-runtime', version: 1,
                enabled: true, properties: {}
            }]
        }
    };
    const modules = new Map([
        ['core.spaces', { api: {
            getActiveLayer: () => 3,
            getActiveEntityIds: () => new Set([object.id]),
            getContext: () => ({ type: 'personal', owner: 'layer-owner-key' }),
            getLayerInfo: () => ({ owner: 'layer-owner-key' })
        } }],
        ['core.entities', { api: { get: (id) => id === object.id ? object : null } }]
    ]);
    const registry = new ComponentRegistry();
    registry.register(sharedDefinition((context) => {
        facade = context.replication;
        return { start() {}, destroy() {} };
    }));
    const manager = new ComponentRuntimeManager(
        { modules: { get: (id) => modules.get(id), emit() {} } },
        registry,
        new BehaviorRegistry(),
        null,
        { replication }
    );

    manager.attachObject(object);
    await new Promise((resolve) => setImmediate(resolve));
    const expectedIdentity = {
        version: 1,
        layerOwner: 'layer-owner-key',
        layerId: 3,
        targetKind: 'object',
        targetId: 'object-1',
        componentId: 'component-1'
    };
    assert.deepEqual(facade.getIdentity(), expectedIdentity);
    assert.deepEqual(manager.getReplicationIdentity('component-1'), expectedIdentity);
    assert.equal(facade.isShared(), true);
    assert.equal(facade.isAuthority(), true);
    assert.equal(facade.getAuthoritySignal(), authorityController.signal);
    assert.equal(facade.getDiagnostics().authorityEpoch, 2);
    assert.equal(facade.advanceTick(2), 7);
    await facade.publishBaseline({ value: 1 });
    await facade.publishDelta({ value: 2 });
    await facade.publishEvent('finished', { ok: true });
    await facade.sendCommand('move', { x: 1 });
    assert.equal(calls.length, 5);
    assert.equal(registered.ownerPublicKey, 'object-owner-key');
    assert.equal(registered.objectOwnerPublicKey, 'object-owner-key');

    manager.destroy();
    assert.equal(facade.getIdentity(), null);
    assert.equal(facade.isAuthority(), false);
    assert.throws(() => facade.sendCommand('move'), /runtime was replaced/);
});

test('public authority assignment API validates ownership and persists handoff fail-closed', async () => {
    const identity = {
        version: 1, layerOwner: 'owner-key', layerId: 3,
        targetKind: 'object', targetId: 'object-1', componentId: 'component-1'
    };
    const token = Symbol('authority');
    const providers = new ComponentAuthorityProviderRegistry();
    const persisted = [];
    providers.register(token, {
        validateAssignment: ({ assignment }) => assignment.epoch >= 2,
        async persistAuthorityAssignment(details) {
            persisted.push(details);
            return true;
        }
    }, { owner: 'ext.authority' });
    const calls = [];
    const replication = {
        getRecord: () => ({ registered: true }),
        getDiagnostics: () => ({
            authorityOwner: 'owner-key', authorityEpoch: 1, tick: 4
        }),
        adoptAuthorityAssignment(value, assignment) {
            calls.push(['adopt', value, assignment]);
            return true;
        },
        transferAuthority(value, next, options) {
            calls.push(['transfer', value, next, options]);
            return {
                version: 1, identity: value, fromPublicKey: 'owner-key',
                toPublicKey: next, previousEpoch: 1, epoch: options.epoch,
                effectiveAfterTick: options.effectiveAfterTick,
                reason: options.reason || 'transfer'
            };
        },
        releaseAuthority(value, options) {
            calls.push(['release', value, options]);
            return true;
        }
    };
    const scope = {
        authorityProviders: providers,
        replication,
        runtime: {
            getRecord: (id) => id === 'component-1' ? { id } : null,
            getReplicationIdentity: (id) => id === 'component-1' ? identity : null
        },
        _runtimeReplicationEntry: componentsModule._runtimeReplicationEntry,
        _requireOwnedAuthorityProvider: componentsModule._requireOwnedAuthorityProvider
    };

    assert.equal(await componentsModule.api.applyRuntimeAuthorityAssignment.call(
        scope,
        token,
        'component-1',
        { authorityPublicKey: 'owner-key', epoch: 2 }
    ), true);
    const transfer = await componentsModule.api.transferRuntimeAuthority.call(
        scope,
        token,
        'component-1',
        'next-key',
        { reason: 'test handoff' }
    );
    assert.equal(transfer.epoch, 2);
    assert.equal(transfer.effectiveAfterTick, 5);
    assert.equal(persisted.length, 1);
    assert.deepEqual(calls.map((call) => call[0]), ['adopt', 'transfer']);

    await assert.rejects(() => componentsModule.api.applyRuntimeAuthorityAssignment.call(
        scope,
        Symbol('wrong-owner'),
        'component-1',
        { authorityPublicKey: 'owner-key', epoch: 2 }
    ), /not the active authority provider/);
});

test('failed authority persistence leaves the runtime released', async () => {
    const identity = {
        version: 1, layerOwner: 'owner-key', layerId: 3,
        targetKind: 'object', targetId: 'object-1', componentId: 'component-1'
    };
    const token = Symbol('authority');
    const providers = new ComponentAuthorityProviderRegistry();
    providers.register(token, {
        validateAssignment: () => true,
        persistAuthorityAssignment: () => false
    }, { owner: 'ext.authority' });
    let released = false;
    const scope = {
        authorityProviders: providers,
        replication: {
            getRecord: () => ({ registered: true }),
            getDiagnostics: () => ({
                authorityOwner: 'owner-key', authorityEpoch: 1, tick: 1
            }),
            transferAuthority(value, next, options) {
                return {
                    version: 1, identity: value, fromPublicKey: 'owner-key',
                    toPublicKey: next, previousEpoch: 1, epoch: options.epoch,
                    effectiveAfterTick: options.effectiveAfterTick
                };
            },
            releaseAuthority() {
                released = true;
                return true;
            }
        },
        runtime: {
            getRecord: () => ({}),
            getReplicationIdentity: () => identity
        },
        _runtimeReplicationEntry: componentsModule._runtimeReplicationEntry,
        _requireOwnedAuthorityProvider: componentsModule._requireOwnedAuthorityProvider
    };
    await assert.rejects(() => componentsModule.api.transferRuntimeAuthority.call(
        scope, token, 'component-1', 'next-key'
    ), /persistence failed/);
    assert.equal(released, true);
});
