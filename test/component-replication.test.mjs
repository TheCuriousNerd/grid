// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
    COMPONENT_REPLICATION_MODES,
    DEFAULT_COMPONENT_REPLICATION,
    ReplicationMode,
    RuntimeAuthorityPolicy,
    RuntimeCommandAccess,
    SUBSYSTEM_REPLICATION_POLICIES,
    createSimulationIdentity,
    normalizeComponentReplicationDefinition,
    replicationModeForField,
    sameSimulationIdentity,
    simulationIdentityKey,
    validateComponentReplicationDefinition
} from '../src/modules/core/components/ComponentReplicationContract.js';
import {
    COMPONENT_REPLICATION_MESSAGE_TYPE,
    ComponentReplicationManager,
    INTERNAL_BASELINE_REQUEST_COMMAND,
    ReplicationPacketKind
} from '../src/modules/core/components/ComponentReplicationManager.js';
import {
    StateMachineComponentRuntime,
    createStateMachineComponentDefinition
} from '../src/modules/core/components/builtins/StateMachineComponent.js';

function identity(overrides = {}) {
    return createSimulationIdentity({
        layerOwner: 'key-a',
        layerId: 7,
        targetKind: 'object',
        targetId: 'owner-wire-object-1',
        componentId: 'component-instance-1',
        ...overrides
    });
}

function runtimeState(value = 0) {
    return {
        state: { value },
        applied: [],
        events: [],
        predictions: [],
        reconciliations: []
    };
}

function stateMachineRuntime(component, operations, emitted) {
    const context = {
        target: { kind: 'object', id: 'owner-wire-object-1' },
        host: { target: { kind: 'object', id: 'owner-wire-object-1' } },
        getComponent: () => component,
        setStatus() {},
        manager: {
            async executeTriggerAction(_host, action) {
                operations.push(structuredClone(action));
                return true;
            }
        },
        grid: {
            modules: {
                emit(name, payload) {
                    emitted.push({ name, payload: structuredClone(payload) });
                }
            }
        },
        replication: { isEnabled: () => true }
    };
    return new StateMachineComponentRuntime(context);
}

function sharedDefinition(options = {}) {
    const predicted = options.predicted === true;
    const commandAllow = options.commandAllow || RuntimeCommandAccess.OWNER;
    return {
        id: options.id || 'test:replicated-component',
        propertySchema: {
            value: { type: 'number' }
        },
        replication: {
            version: 1,
            fields: {
                '*': ReplicationMode.AUTHORED_CONFIGURATION,
                value: ReplicationMode.AUTHORED_CONFIGURATION
            },
            runtime: {
                mode: predicted
                    ? ReplicationMode.PREDICTED_PRESENTATION
                    : ReplicationMode.AUTHORITATIVE_STATE,
                authority: options.authority || RuntimeAuthorityPolicy.LAYER_OWNER,
                stateVersion: 1,
                snapshotHz: 10,
                interpolationDelayMs: options.interpolationDelayMs
                    ?? (predicted ? 100 : 0),
                prediction: predicted,
                budgets: options.budgets || {},
                captureState(runtime) {
                    return runtime.state;
                },
                validateState(state) {
                    return !!state && Number.isFinite(state.value);
                },
                applyState(runtime, state, context) {
                    runtime.state = structuredClone(state);
                    runtime.applied.push({ state: structuredClone(state), context });
                },
                executeCommand(_runtime, name, args) {
                    if (name !== 'set') return { accepted: false, reason: 'unknown command' };
                    return { delta: { value: Number(args?.value) } };
                },
                predictCommand(runtime, name, args) {
                    const before = structuredClone(runtime.state);
                    if (name === 'set') runtime.state = { value: Number(args?.value) };
                    const prediction = { before, after: structuredClone(runtime.state) };
                    runtime.predictions.push(prediction);
                    return prediction;
                },
                reconcilePrediction(runtime, prediction, resolution) {
                    if (!resolution.accepted && resolution.authoritativeState) {
                        runtime.state = structuredClone(resolution.authoritativeState);
                    }
                    runtime.reconciliations.push({ prediction, resolution });
                },
                applyEvent(runtime, data, context) {
                    runtime.events.push({ data: structuredClone(data), context });
                }
            },
            commands: {
                set: {
                    mode: ReplicationMode.OWNER_AUTHORED_COMMAND,
                    allow: commandAllow,
                    predict: predicted
                }
            },
            events: {
                pulse: { mode: ReplicationMode.TRANSIENT_EVENT }
            }
        }
    };
}

function register(manager, runtime, options = {}) {
    return manager.registerRuntime({
        identity: options.identity || identity(),
        definition: options.definition || sharedDefinition(options),
        runtime,
        ownerPublicKey: options.ownerPublicKey || 'key-a',
        authorityPublicKey: options.authorityPublicKey || 'key-a',
        epoch: options.epoch || 1,
        acquire: options.acquire === true,
        reportUsage: options.reportUsage
    });
}

function createNetwork({ autoDelivery = false, now = 1_000 } = {}) {
    const clock = { value: now };
    const endpoints = new Map();
    const sent = [];
    const interests = new Map();

    const network = {
        clock,
        endpoints,
        sent,
        autoDelivery,
        setInterest(peerId, interestedPeerIds) {
            interests.set(peerId, new Set(interestedPeerIds));
        },
        add(peerId, publicKey, managerOptions = {}) {
            let id = 0;
            const manager = new ComponentReplicationManager({
                now: () => clock.value,
                networkNow: () => clock.value,
                getNetworkClockId: () => 'clock-server-default',
                randomUUID: () => `${peerId}-uuid-${++id}`,
                getLocalPublicKey: () => publicKey,
                getPeerPublicKey: (candidateId) =>
                    endpoints.get(candidateId)?.publicKey || null,
                resolvePeerForPublicKey: (candidateKey) => {
                    const match = [...endpoints.values()].find(
                        (endpoint) => endpoint.publicKey === candidateKey
                    );
                    return match
                        ? { peerId: match.peerId, publicKey: match.publicKey }
                        : null;
                },
                listInterestedPeers: () => {
                    const selected = interests.get(peerId);
                    return [...endpoints.values()]
                        .filter((endpoint) => endpoint.peerId !== peerId)
                        .filter((endpoint) => !selected || selected.has(endpoint.peerId))
                        .map((endpoint) => ({
                            peerId: endpoint.peerId,
                            publicKey: endpoint.publicKey
                        }));
                },
                sendSigned: async (to, type, payload) => {
                    assert.equal(type, COMPONENT_REPLICATION_MESSAGE_TYPE);
                    const message = {
                        from: peerId,
                        to,
                        packet: structuredClone(payload.packet)
                    };
                    sent.push(message);
                    if (network.autoDelivery && endpoints.has(to)) {
                        await network.deliver(message);
                    }
                    return true;
                },
                setInterval: null,
                ...managerOptions
            });
            const endpoint = { peerId, publicKey, manager };
            endpoints.set(peerId, endpoint);
            return endpoint;
        },
        take() {
            return sent.splice(0, sent.length);
        },
        async deliver(message, provenance = {}) {
            const receiver = endpoints.get(message.to);
            const sender = endpoints.get(message.from);
            assert.ok(receiver, `missing receiver ${message.to}`);
            assert.ok(sender, `missing sender ${message.from}`);
            return await receiver.manager.receive(
                structuredClone(message.packet),
                {
                    verified: true,
                    signer: sender.publicKey,
                    peerId: sender.peerId,
                    timestamp: clock.value,
                    clockId: sender.manager.getNetworkClockId(),
                    receivedAt: clock.value,
                    receiverClockId: receiver.manager.getNetworkClockId(),
                    ...provenance
                }
            );
        }
    };
    return network;
}

test('contract exposes six modes, safe defaults, and strict definition validation', () => {
    assert.deepEqual(COMPONENT_REPLICATION_MODES, [
        'authored-configuration',
        'owner-authored-command',
        'authoritative-state',
        'transient-event',
        'predicted-presentation',
        'local-only'
    ]);

    const defaults = normalizeComponentReplicationDefinition({
        propertySchema: { speed: { type: 'number' } }
    });
    assert.equal(defaults.runtime.mode, ReplicationMode.LOCAL_ONLY);
    assert.equal(defaults.fields['*'], ReplicationMode.AUTHORED_CONFIGURATION);
    assert.equal(replicationModeForField(defaults, 'speed'),
        ReplicationMode.AUTHORED_CONFIGURATION);
    assert.equal(DEFAULT_COMPONENT_REPLICATION.runtime.prediction, false);

    const fieldNames = ['authored', 'command', 'state', 'event', 'predicted', 'local'];
    const allModes = normalizeComponentReplicationDefinition({
        propertySchema: Object.fromEntries(fieldNames.map((name) => [name, { type: 'json' }])),
        replication: {
            fields: Object.fromEntries(fieldNames.map((name, index) => [
                name,
                COMPONENT_REPLICATION_MODES[index]
            ]))
        }
    });
    assert.deepEqual(fieldNames.map((name) => allModes.fields[name]),
        COMPONENT_REPLICATION_MODES);

    const missingExecutor = validateComponentReplicationDefinition({
        replication: {
            runtime: {
                mode: ReplicationMode.AUTHORITATIVE_STATE,
                snapshotHz: 10,
                captureState() { return {}; },
                applyState() {}
            },
            commands: { launch: ReplicationMode.OWNER_AUTHORED_COMMAND }
        }
    });
    assert.equal(missingExecutor.valid, false);
    assert.match(missingExecutor.errors[0].message, /executeCommand/);

    assert.throws(() => normalizeComponentReplicationDefinition({
        propertySchema: { speed: { type: 'number' } },
        replication: { fields: { missing: ReplicationMode.LOCAL_ONLY } }
    }), /does not match a declared property/);
    assert.throws(() => normalizeComponentReplicationDefinition({
        replication: {
            runtime: {
                mode: ReplicationMode.PREDICTED_PRESENTATION,
                snapshotHz: 10,
                captureState() { return {}; },
                applyState() {}
            }
        }
    }), /reconcilePrediction/);
    assert.throws(() => normalizeComponentReplicationDefinition({
        replication: {
            runtime: {
                mode: ReplicationMode.AUTHORITATIVE_STATE,
                snapshotHz: 10,
                prediction: true,
                captureState() { return {}; },
                applyState() {},
                reconcilePrediction() {}
            }
        }
    }), /Only predicted-presentation/);
    assert.throws(() => normalizeComponentReplicationDefinition({
        replication: { runtime: { isActive: true } }
    }), /isActive must be a function/);
});

test('simulation identity is stable, owner-wire based, and collision safe', () => {
    const first = identity();
    const same = identity({ targetId: 'owner-wire-object-1' });
    const otherLayer = identity({ layerId: 8 });
    assert.equal(simulationIdentityKey(first), simulationIdentityKey(same));
    assert.equal(sameSimulationIdentity(first, same), true);
    assert.equal(sameSimulationIdentity(first, otherLayer), false);
    assert.ok(Object.isFrozen(first));
    assert.throws(() => createSimulationIdentity({
        layerOwner: 'key-a',
        layerId: 7,
        targetKind: 'space',
        targetId: 'different-local-id',
        componentId: 'space-component'
    }), /targetId must equal its layerId/);
});

test('subsystem policy enables tested shared playback and authored Prefab paths', () => {
    assert.equal(SUBSYSTEM_REPLICATION_POLICIES['state-machine'].mode,
        ReplicationMode.AUTHORITATIVE_STATE);
    assert.equal(SUBSYSTEM_REPLICATION_POLICIES['state-machine'].enabled, true);
    assert.equal(SUBSYSTEM_REPLICATION_POLICIES['transform-animator'].mode,
        ReplicationMode.PREDICTED_PRESENTATION);
    assert.equal(SUBSYSTEM_REPLICATION_POLICIES['transform-animator'].enabled, true);
    for (const name of [
        'timelines', 'model-animation', 'audio-source', 'physics', 'particles', 'media-audio'
    ]) {
        assert.equal(SUBSYSTEM_REPLICATION_POLICIES[name].mode,
            ReplicationMode.AUTHORITATIVE_STATE);
        assert.equal(SUBSYSTEM_REPLICATION_POLICIES[name].enabled, true);
    }
    for (const name of ['ai', 'creator-runtime']) {
        assert.equal(SUBSYSTEM_REPLICATION_POLICIES[name].mode, ReplicationMode.LOCAL_ONLY);
        assert.equal(SUBSYSTEM_REPLICATION_POLICIES[name].enabled, false);
    }
    assert.equal(SUBSYSTEM_REPLICATION_POLICIES['linked-prefab'].enabled, true);
    assert.equal(SUBSYSTEM_REPLICATION_POLICIES['linked-prefab'].mode,
        ReplicationMode.AUTHORED_CONFIGURATION);
});

test('authority handoff increments epochs and stops the previous authority first', () => {
    const first = new ComponentReplicationManager({
        getLocalPublicKey: () => 'key-a',
        setInterval: null
    });
    register(first, runtimeState(), { acquire: true });
    assert.equal(first.isAuthority(identity()), true);
    first.advanceAuthorityTick(identity(), 3);

    const transfer = first.transferAuthority(identity(), 'key-b', {
        reason: 'object ownership changed'
    });
    assert.equal(first.isAuthority(identity()), false);
    assert.equal(transfer.previousEpoch, 1);
    assert.equal(transfer.epoch, 2);
    assert.equal(transfer.effectiveAfterTick, 4);
    assert.ok(Object.isFrozen(transfer));

    const second = new ComponentReplicationManager({
        getLocalPublicKey: () => 'key-b',
        setInterval: null
    });
    register(second, runtimeState(), {
        authorityPublicKey: 'key-b',
        epoch: transfer.epoch,
        acquire: true
    });
    assert.equal(second.isAuthority(identity()), true);
    assert.equal(second.adoptAuthorityAssignment(identity(), {
        authorityPublicKey: 'key-a', epoch: 1
    }), false);
    assert.equal(second.releaseAuthority(identity()), true);
    assert.equal(second.isAuthority(identity()), false);
    first.destroy();
    second.destroy();
});

test('object-owner authority requires the actual object owner and never falls back to the layer', () => {
    const manager = new ComponentReplicationManager({
        getLocalPublicKey: () => 'object-owner-key',
        setInterval: null
    });
    const definition = sharedDefinition({ authority: RuntimeAuthorityPolicy.OBJECT_OWNER });

    assert.throws(() => manager.registerRuntime({
        identity: identity(), definition, runtime: runtimeState()
    }), (error) => error.code === 'COMPONENT_OBJECT_OWNER_REQUIRED');
    assert.throws(() => manager.registerRuntime({
        identity: identity(),
        definition,
        runtime: runtimeState(),
        ownerPublicKey: 'different-owner-key',
        objectOwnerPublicKey: 'object-owner-key'
    }), (error) => error.code === 'COMPONENT_OBJECT_OWNER_REQUIRED');

    const dispose = manager.registerRuntime({
        identity: identity(),
        definition,
        runtime: runtimeState(),
        ownerPublicKey: 'object-owner-key',
        objectOwnerPublicKey: 'object-owner-key'
    });
    const record = manager.getRecord(identity());
    assert.equal(record.ownerPublicKey, 'object-owner-key');
    assert.equal(record.authorityPublicKey, 'object-owner-key');
    dispose();
    manager.destroy();
});

test('signed baseline, delta, and event streams converge and deduplicate', async () => {
    const usage = [];
    const network = createNetwork({ autoDelivery: true });
    const authority = network.add('a', 'key-a');
    const follower = network.add('b', 'key-b');
    const authorityRuntime = runtimeState(0);
    const followerRuntime = runtimeState(-1);
    register(authority.manager, authorityRuntime, { acquire: true });
    register(follower.manager, followerRuntime, {
        reportUsage: (metrics) => usage.push(metrics)
    });

    const baseline = await authority.manager.publishBaseline(identity(), { value: 0 });
    assert.equal(baseline.sent, 1);
    assert.equal(baseline.revision, 1);
    const delta = await authority.manager.publishDelta(identity(), { value: 5 });
    assert.equal(delta.revision, 2);
    await authority.manager.publishEvent(identity(), 'pulse', { count: 2 });

    assert.deepEqual(followerRuntime.state, { value: 5 });
    assert.equal(followerRuntime.events.length, 1);
    assert.deepEqual(followerRuntime.events[0].data, { count: 2 });

    const duplicate = network.sent.at(-1);
    assert.equal(await network.deliver(duplicate), false);
    const diagnostics = follower.manager.getDiagnostics(identity());
    assert.equal(diagnostics.revision, 2);
    assert.equal(diagnostics.diagnostics.duplicatePackets, 1);
    assert.ok(diagnostics.bandwidth.receivedBytes > 0);
    assert.ok(usage.some((entry) => entry.networkBytes > 0
        && entry.networkMessages === 1));
    assert.equal(follower.manager.getProfilerSnapshot().runtimes.length, 1);
    authority.manager.destroy();
    follower.manager.destroy();
});

test('State Machine commands execute once, converge followers, and restore replacement runtimes', async () => {
    const network = createNetwork({ autoDelivery: true });
    const authority = network.add('a', 'key-a', {
        validateCommandPermission: () => true
    });
    const follower = network.add('b', 'key-b');
    const component = {
        id: 'component-instance-1',
        type: 'state-machine',
        version: 1,
        enabled: true,
        properties: {
            initialState: 'closed',
            runInitialActions: false,
            states: [
                { name: 'closed', onEnter: [], onExit: [] },
                {
                    name: 'open',
                    onEnter: [{ id: 'authority-only-action', type: 'test-action' }],
                    onExit: []
                }
            ],
            variables: { unlocked: false },
            transitions: [{
                event: 'open', from: 'closed', to: 'open',
                conditions: [{ variable: 'unlocked', operator: 'equals', value: true }],
                actions: []
            }]
        }
    };
    const authorityOperations = [];
    const followerOperations = [];
    const authorityEvents = [];
    const followerEvents = [];
    const authorityRuntime = stateMachineRuntime(
        component, authorityOperations, authorityEvents);
    const followerRuntime = stateMachineRuntime(
        component, followerOperations, followerEvents);
    await authorityRuntime.start();
    await followerRuntime.start();
    const definition = createStateMachineComponentDefinition();
    register(authority.manager, authorityRuntime, { acquire: true, definition });
    const disposeFollowerRegistration = register(
        follower.manager, followerRuntime, { definition });

    await authority.manager.publishBaseline(identity());
    assert.deepEqual(followerRuntime.captureReplicatedState(), {
        state: 'closed', variables: { unlocked: false }
    });
    assert.equal((await follower.manager.sendCommand(
        identity(), 'set-variable', { name: 'unlocked', value: true })).sent, true);
    assert.equal((await follower.manager.sendCommand(
        identity(), 'trigger', { event: 'open' })).sent, true);

    assert.deepEqual(authorityRuntime.captureReplicatedState(), {
        state: 'open', variables: { unlocked: true }
    });
    assert.deepEqual(followerRuntime.captureReplicatedState(), {
        state: 'open', variables: { unlocked: true }
    });
    assert.equal(authorityOperations.length, 1,
        'the authority executes the authored onEnter action exactly once');
    assert.equal(followerOperations.length, 0,
        'followers apply state without executing authored action chains');
    assert.equal(followerEvents.some((entry) =>
        entry.name === 'component:state-changed'
        && entry.payload.replicated === true), true);
    assert.equal(authority.manager.getDiagnostics(identity()).diagnostics.acceptedCommands, 2);

    disposeFollowerRegistration();
    followerRuntime.destroy();
    const replacementOperations = [];
    const replacementEvents = [];
    const replacementRuntime = stateMachineRuntime(
        component, replacementOperations, replacementEvents);
    await replacementRuntime.start();
    register(follower.manager, replacementRuntime, { definition });
    assert.deepEqual(replacementRuntime.captureReplicatedState(), {
        state: 'closed', variables: { unlocked: false }
    }, 'the replacement starts from its authored defaults');
    assert.equal(await follower.manager.restoreRegisteredRuntime(identity()), true);
    assert.deepEqual(replacementRuntime.captureReplicatedState(), {
        state: 'open', variables: { unlocked: true }
    }, 'the same-identity runtime immediately restores the last validated baseline');
    assert.equal(replacementOperations.length, 0,
        'restoring follower state never replays authority-owned onEnter actions');
    assert.equal(follower.manager.getRecord(identity()).incoming.hasBaseline, true,
        'runtime replacement does not discard the live ordered transport stream');

    authorityRuntime.destroy();
    replacementRuntime.destroy();
    authority.manager.destroy();
    follower.manager.destroy();
});

test('periodic authority baselines recover late join and reconnect without a new mutation', async () => {
    const network = createNetwork({ autoDelivery: true, now: 1_000 });
    const authority = network.add('a', 'key-a');
    const follower = network.add('b', 'key-b');
    const authorityRuntime = runtimeState(4);
    const followerRuntime = runtimeState(-1);
    register(authority.manager, authorityRuntime, { acquire: true });
    register(follower.manager, followerRuntime);

    await authority.manager._maintenance();
    assert.deepEqual(followerRuntime.state, { value: 4 },
        'the first periodic baseline initializes a late follower');

    network.setInterest('a', []);
    authorityRuntime.state = { value: 9 };
    network.clock.value += 1_000;
    await authority.manager._maintenance();
    assert.deepEqual(followerRuntime.state, { value: 4 },
        'an uninterested follower receives no offline state');

    network.setInterest('a', ['b']);
    network.clock.value += 1_000;
    await authority.manager._maintenance();
    assert.deepEqual(followerRuntime.state, { value: 9 },
        're-established interest receives current state without another mutation');
    assert.equal(authority.manager.getDiagnostics(identity()).revision, 1,
        'catch-up snapshots do not manufacture persistent runtime revisions');

    authority.manager.destroy();
    follower.manager.destroy();
});

test('inactive shared runtimes suppress baseline traffic and resume convergence when active', async () => {
    const network = createNetwork({ now: 1_000 });
    const authority = network.add('a', 'key-a');
    const follower = network.add('b', 'key-b');
    const definition = sharedDefinition();
    definition.replication.runtime.isActive = (runtime) => runtime.active === true;
    const authorityRuntime = { ...runtimeState(4), active: false };
    const followerRuntime = { ...runtimeState(-1), active: false };
    authority.manager.start();
    follower.manager.start();
    register(authority.manager, authorityRuntime, { acquire: true, definition });
    register(follower.manager, followerRuntime, { definition });

    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(network.take(), [],
        'an inactive late follower does not request a baseline at registration');
    await authority.manager._maintenance();
    await follower.manager._maintenance();
    assert.deepEqual(network.take(), [],
        'inactive authority and follower maintenance consume no wire budget');

    followerRuntime.active = true;
    await follower.manager._maintenance();
    const inactiveAuthorityRequest = network.take()[0];
    assert.equal(inactiveAuthorityRequest?.packet?.payload?.name,
        INTERNAL_BASELINE_REQUEST_COMMAND);
    assert.equal(await network.deliver(inactiveAuthorityRequest), false,
        'an inactive authority does not capture or answer a baseline request');
    assert.deepEqual(network.take(), []);

    authorityRuntime.active = true;
    network.clock.value += 1_001;
    await follower.manager._maintenance();
    const retry = network.take()[0];
    assert.equal(retry?.packet?.payload?.name, INTERNAL_BASELINE_REQUEST_COMMAND);
    assert.equal(await network.deliver(retry), true);
    const baseline = network.take()[0];
    assert.equal(baseline?.packet?.kind, ReplicationPacketKind.BASELINE);
    assert.equal(await network.deliver(baseline), true);
    assert.deepEqual(followerRuntime.state, { value: 4 },
        'becoming active resumes ordinary baseline recovery');

    authorityRuntime.active = false;
    followerRuntime.active = false;
    authorityRuntime.state = { value: 9 };
    network.clock.value += 1_000;
    await authority.manager._maintenance();
    await follower.manager._maintenance();
    assert.deepEqual(network.take(), [],
        'a runtime that becomes inactive stops periodic publication');

    authorityRuntime.active = true;
    followerRuntime.active = true;
    network.clock.value += 100;
    await authority.manager._maintenance();
    const resumed = network.take()[0];
    assert.equal(resumed?.packet?.kind, ReplicationPacketKind.BASELINE);
    assert.equal(await network.deliver(resumed), true);
    assert.deepEqual(followerRuntime.state, { value: 9 },
        'periodic publication resumes on the first eligible maintenance pass');

    authority.manager.destroy();
    follower.manager.destroy();
});

test('periodic interpolated snapshots use ordered deltas after the initial baseline', async () => {
    const network = createNetwork({ autoDelivery: true, now: 1_000 });
    const authority = network.add('a', 'key-a');
    const follower = network.add('b', 'key-b');
    const definition = sharedDefinition({ interpolationDelayMs: 100 });
    definition.replication.runtime.reduceDelta = (_current, delta) => delta;
    definition.replication.runtime.interpolateState = (from, to, alpha) => ({
        value: from.value + (to.value - from.value) * alpha
    });
    const authorityRuntime = runtimeState(4);
    const followerRuntime = runtimeState(-1);
    register(authority.manager, authorityRuntime, { acquire: true, definition });
    register(follower.manager, followerRuntime, { definition });

    await authority.manager._maintenance();
    assert.equal(network.take().at(-1)?.packet?.kind, ReplicationPacketKind.BASELINE);
    assert.deepEqual(followerRuntime.state, { value: 4 });

    authorityRuntime.state = { value: 9 };
    network.clock.value += 100;
    await authority.manager._maintenance();
    assert.equal(network.take().at(-1)?.packet?.kind, ReplicationPacketKind.DELTA);
    assert.deepEqual(followerRuntime.state, { value: 4 },
        'an interpolation-buffered delta is not applied as a visible snap');

    network.clock.value += 50;
    await follower.manager.update();
    assert.deepEqual(followerRuntime.state, { value: 6.5 });
    assert.equal(followerRuntime.applied.at(-1).context.interpolated, true);

    authority.manager.destroy();
    follower.manager.destroy();
});

test('interpolation uses the local receipt timeline across server clock domains', async () => {
    let authorityNow = 900_000;
    let followerNow = 500_000;
    let followerWallNow = 50_000;
    const network = createNetwork({ now: followerWallNow });
    const authority = network.add('a', 'key-a', {
        networkNow: () => authorityNow,
        getNetworkClockId: () => 'clock-server-a'
    });
    const follower = network.add('b', 'key-b', {
        now: () => followerWallNow,
        networkNow: () => followerNow,
        getNetworkClockId: () => 'clock-server-b'
    });
    const definition = sharedDefinition({ interpolationDelayMs: 100 });
    definition.replication.runtime.reduceDelta = (_current, delta) => delta;
    definition.replication.runtime.interpolateState = (from, to, alpha) => ({
        value: from.value + (to.value - from.value) * alpha
    });
    const authorityRuntime = runtimeState(0);
    const followerRuntime = runtimeState(-1);
    register(authority.manager, authorityRuntime, { acquire: true, definition });
    register(follower.manager, followerRuntime, { definition });

    await authority.manager.publishBaseline(identity(), { value: 0 });
    const [baseline] = network.take();
    assert.equal(await network.deliver(baseline, {
        timestamp: authorityNow,
        clockId: 'clock-server-a',
        receivedAt: followerWallNow,
        receiverClockId: 'clock-server-b'
    }), true);

    authorityNow += 100;
    followerNow += 100;
    followerWallNow += 100;
    await authority.manager.publishDelta(identity(), { value: 10 });
    const [delta] = network.take();
    assert.equal(await network.deliver(delta, {
        timestamp: authorityNow,
        clockId: 'clock-server-a',
        receivedAt: followerWallNow,
        receiverClockId: 'clock-server-b'
    }), true);

    followerNow += 50;
    await follower.manager.update();
    assert.deepEqual(followerRuntime.state, { value: 5 },
        'a 400-second server skew does not clamp interpolation to one endpoint');

    authority.manager.destroy();
    follower.manager.destroy();
});

test('a started late follower requests its first baseline and retries after presence interest arrives', async () => {
    const network = createNetwork({ now: 1_000 });
    const authority = network.add('a', 'key-a');
    const follower = network.add('b', 'key-b');
    const followerRuntime = runtimeState(-1);
    register(authority.manager, runtimeState(7), { acquire: true });
    network.setInterest('a', []);
    follower.manager.start();
    register(follower.manager, followerRuntime);

    await new Promise((resolve) => setImmediate(resolve));
    const initialRequest = network.take()[0];
    assert.equal(initialRequest?.packet?.payload?.name,
        INTERNAL_BASELINE_REQUEST_COMMAND);
    assert.equal(await network.deliver(initialRequest), false,
        'the authority fails closed until the visitor is in its interest set');
    assert.deepEqual(followerRuntime.state, { value: -1 });

    network.setInterest('a', ['b']);
    network.clock.value += 1_001;
    await follower.manager._maintenance();
    const retry = network.take()[0];
    assert.equal(retry?.packet?.payload?.name, INTERNAL_BASELINE_REQUEST_COMMAND);
    assert.equal(await network.deliver(retry), true);
    const baseline = network.take()[0];
    assert.equal(baseline?.packet?.kind, ReplicationPacketKind.BASELINE);
    assert.equal(await network.deliver(baseline), true);
    assert.deepEqual(followerRuntime.state, { value: 7 });

    network.clock.value += 1_001;
    await follower.manager._maintenance();
    assert.deepEqual(network.take(), [],
        'maintenance stops requesting once the first baseline is applied');
    authority.manager.destroy();
    follower.manager.destroy();
});

test('concurrent authority publishes serialize state reduction and wire revisions', async () => {
    let releaseFirst;
    const firstMayFinish = new Promise((resolve) => { releaseFirst = resolve; });
    const reducerStarts = [];
    const definition = sharedDefinition();
    definition.replication.runtime.reduceDelta = async (state, delta) => {
        reducerStarts.push(delta.add);
        if (delta.add === 1) await firstMayFinish;
        return { value: state.value + delta.add };
    };
    const network = createNetwork();
    const authority = network.add('a', 'key-a');
    network.add('b', 'key-b');
    register(authority.manager, runtimeState(0), { acquire: true, definition });
    await authority.manager.publishBaseline(identity(), { value: 0 });
    network.take();

    const first = authority.manager.publishDelta(identity(), { add: 1 });
    await Promise.resolve();
    const second = authority.manager.publishDelta(identity(), { add: 2 });
    await Promise.resolve();
    assert.deepEqual(reducerStarts, [1]);
    releaseFirst();
    const [firstResult, secondResult] = await Promise.all([first, second]);

    assert.deepEqual(reducerStarts, [1, 2]);
    assert.equal(firstResult.revision, 2);
    assert.equal(secondResult.revision, 3);
    assert.deepEqual(authority.manager.getRecord(identity()).currentState, { value: 3 });
    const packets = network.take().map((message) => message.packet);
    assert.deepEqual(packets.map((packet) => packet.sequence), [2, 3]);
    assert.deepEqual(packets.map((packet) => packet.revision), [2, 3]);
    authority.manager.destroy();
});

test('provenance fails closed and a validation hook can tighten signed transport', async () => {
    let hookCalls = 0;
    const network = createNetwork();
    const authority = network.add('a', 'key-a');
    const follower = network.add('b', 'key-b', {
        validateProvenance({ packet }) {
            hookCalls += 1;
            return packet.payload?.state?.allowed === true
                || packet.kind !== ReplicationPacketKind.BASELINE;
        }
    });
    register(authority.manager, runtimeState(), { acquire: true });
    const followerRuntime = runtimeState(-1);
    register(follower.manager, followerRuntime);

    await authority.manager.publishBaseline(identity(), { value: 1, allowed: true });
    const [message] = network.take();
    assert.equal(await network.deliver(message, { signer: 'forged-key' }), false);
    assert.equal(hookCalls, 0);
    assert.equal(await network.deliver(message), true);
    assert.equal(hookCalls, 1);
    assert.deepEqual(followerRuntime.state, { value: 1, allowed: true });
    authority.manager.destroy();
    follower.manager.destroy();
});

test('provenance uses signed time only inside one clock domain and local receipt time across servers', async () => {
    const network = createNetwork({ now: 500_000 });
    const authority = network.add('a', 'key-a', {
        networkNow: () => 900_000,
        getNetworkClockId: () => 'clock-server-a'
    });
    const follower = network.add('b', 'key-b', {
        networkNow: () => 500_000,
        getNetworkClockId: () => 'clock-server-b'
    });
    register(authority.manager, runtimeState(4), { acquire: true });
    const followerRuntime = runtimeState(-1);
    register(follower.manager, followerRuntime);

    await authority.manager.publishBaseline(identity(), { value: 4 });
    const [crossDomain] = network.take();
    assert.equal(await network.deliver(crossDomain, {
        timestamp: -50_000_000,
        clockId: 'clock-server-a',
        receivedAt: 500_000,
        receiverClockId: 'clock-server-b'
    }), true, 'foreign signed clocks use the fresh trusted local receipt boundary');
    assert.deepEqual(followerRuntime.state, { value: 4 });
    assert.equal(follower.manager.getDiagnostics(identity()).diagnostics.latencyMs, 0);

    await authority.manager.publishBaseline(identity(), { value: 5 });
    const [sameDomainStale] = network.take();
    assert.equal(await network.deliver(sameDomainStale, {
        timestamp: -50_000_000,
        clockId: 'clock-server-b',
        receivedAt: 500_000,
        receiverClockId: 'clock-server-b'
    }), false, 'matching domains compare the signed timestamp even with a fresh receipt');

    await authority.manager.publishBaseline(identity(), { value: 6 });
    const [staleReceipt] = network.take();
    assert.equal(await network.deliver(staleReceipt, {
        timestamp: 900_000,
        clockId: 'clock-server-a',
        receivedAt: 1,
        receiverClockId: 'clock-server-b'
    }), false, 'foreign domains fail closed when local receipt time is stale');

    await authority.manager.publishBaseline(identity(), { value: 7 });
    const [wrongReceiverDomain] = network.take();
    assert.equal(await network.deliver(wrongReceiverDomain, {
        timestamp: 900_000,
        clockId: 'clock-server-a',
        receivedAt: 500_000,
        receiverClockId: 'clock-server-old'
    }), false, 'queued receipt metadata from another local domain is rejected');

    await authority.manager.publishBaseline(identity(), { value: 8 });
    const [malformedDomain] = network.take();
    assert.equal(await network.deliver(malformedDomain, {
        timestamp: 900_000,
        clockId: { forged: true },
        receivedAt: 500_000,
        receiverClockId: 'clock-server-b'
    }), false, 'malformed signed clock metadata is rejected');
    authority.manager.destroy();
    follower.manager.destroy();
});

test('gap recovery is peer-local and catch-up baselines do not create other revision gaps', async () => {
    const network = createNetwork();
    const authority = network.add('a', 'key-a');
    const followerB = network.add('b', 'key-b');
    const followerC = network.add('c', 'key-c');
    const runtimeB = runtimeState(-1);
    const runtimeC = runtimeState(-1);
    register(authority.manager, runtimeState(0), { acquire: true });
    register(followerB.manager, runtimeB);
    register(followerC.manager, runtimeC);

    await authority.manager.publishBaseline(identity(), { value: 0 });
    for (const message of network.take()) assert.equal(await network.deliver(message), true);

    await authority.manager.publishDelta(identity(), { value: 1 });
    const firstDelta = network.take();
    assert.equal(await network.deliver(firstDelta.find((item) => item.to === 'c')), true);
    // Drop B's sequence 2.

    await authority.manager.publishDelta(identity(), { value: 2 });
    const secondDelta = network.take();
    assert.equal(await network.deliver(secondDelta.find((item) => item.to === 'c')), true);
    assert.equal(await network.deliver(secondDelta.find((item) => item.to === 'b')), false);
    const [request] = network.take();
    assert.equal(request.packet.payload.name, INTERNAL_BASELINE_REQUEST_COMMAND);
    assert.equal(await network.deliver(request), true);
    const [catchUp] = network.take();
    assert.equal(catchUp.packet.kind, ReplicationPacketKind.BASELINE);
    assert.equal(catchUp.packet.revision, 3);
    assert.equal(await network.deliver(catchUp), true);

    await authority.manager.publishDelta(identity(), { value: 3 });
    const finalDelta = network.take();
    for (const message of finalDelta) {
        assert.equal(await network.deliver(message), true,
            `follower ${message.to} should accept revision 4`);
    }
    assert.deepEqual(runtimeB.state, { value: 3 });
    assert.deepEqual(runtimeC.state, { value: 3 });
    assert.equal(followerB.manager.getDiagnostics(identity()).diagnostics.gapCount, 1);
    assert.equal(followerC.manager.getDiagnostics(identity()).diagnostics.gapCount, 0);
    authority.manager.destroy();
    followerB.manager.destroy();
    followerC.manager.destroy();
});

test('baseline catch-up requires the requester to remain interested with the same public key', async () => {
    const network = createNetwork();
    const authority = network.add('a', 'key-a');
    const follower = network.add('b', 'key-b');
    register(authority.manager, runtimeState(0), { acquire: true });
    register(follower.manager, runtimeState(-1));

    await authority.manager.publishBaseline(identity(), { value: 0 });
    assert.equal(await network.deliver(network.take()[0]), true);
    await authority.manager.publishDelta(identity(), { value: 1 });
    network.take(); // Drop sequence 2.
    await authority.manager.publishDelta(identity(), { value: 2 });
    assert.equal(await network.deliver(network.take()[0]), false);
    const firstRequest = network.take()[0];
    assert.equal(firstRequest.packet.payload.name, INTERNAL_BASELINE_REQUEST_COMMAND);

    authority.manager.listInterestedPeers = () => [];
    assert.equal(await network.deliver(firstRequest), false);
    assert.deepEqual(network.take(), []);

    network.clock.value += 1_001;
    authority.manager.listInterestedPeers = () => [{
        peerId: 'b', publicKey: 'different-key'
    }];
    assert.equal(await follower.manager._requestBaseline(
        follower.manager.getRecord(identity()), 'a'), true);
    assert.equal(await network.deliver(network.take()[0]), false);
    assert.deepEqual(network.take(), []);

    network.clock.value += 1_001;
    authority.manager.listInterestedPeers = () => [{ peerId: 'b', publicKey: 'key-b' }];
    assert.equal(await follower.manager._requestBaseline(
        follower.manager.getRecord(identity()), 'a'), true);
    assert.equal(await network.deliver(network.take()[0]), true);
    const catchUp = network.take()[0];
    assert.equal(catchUp.packet.kind, ReplicationPacketKind.BASELINE);
    assert.equal(await network.deliver(catchUp), true);

    authority.manager.destroy();
    follower.manager.destroy();
});

test('unknown component packets remain opaque and replay after definition registration', async () => {
    const network = createNetwork();
    const authority = network.add('a', 'key-a');
    const lateFollower = network.add('b', 'key-b');
    register(authority.manager, runtimeState(8), { acquire: true });

    await authority.manager.publishBaseline(identity(), { value: 8 });
    const [message] = network.take();
    assert.equal(await network.deliver(message), true);
    assert.equal(lateFollower.manager.getDiagnostics().opaque.packets, 1);

    const lateRuntime = runtimeState(-1);
    register(lateFollower.manager, lateRuntime);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(lateRuntime.state, { value: 8 });
    assert.equal(lateFollower.manager.getDiagnostics().opaque.packets, 0);
    authority.manager.destroy();
    lateFollower.manager.destroy();
});

test('interest sets, state byte caps, and token buckets bound outbound work', async () => {
    const budgets = {
        maxStateBytes: 256,
        maxMessagesPerSecond: 1,
        messageBurst: 1
    };
    const network = createNetwork();
    const authority = network.add('a', 'key-a');
    const follower = network.add('b', 'key-b');
    network.add('c', 'key-c');
    network.setInterest('a', ['b']);
    register(authority.manager, runtimeState(), {
        acquire: true,
        definition: sharedDefinition({ budgets })
    });
    register(follower.manager, runtimeState(), {
        definition: sharedDefinition({ budgets })
    });

    const baseline = await authority.manager.publishBaseline(identity(), { value: 0 });
    assert.equal(baseline.sent, 1);
    assert.deepEqual(network.take().map((message) => message.to), ['b']);
    const throttled = await authority.manager.publishEvent(identity(), 'pulse', { count: 1 });
    assert.equal(throttled.sent, 0);
    assert.equal(throttled.attempted, 1);
    assert.equal(authority.manager.getDiagnostics(identity()).diagnostics.droppedPackets, 1);
    await assert.rejects(
        () => authority.manager.publishBaseline(identity(), {
            value: 1,
            blob: 'x'.repeat(500)
        }),
        (error) => error.code === 'COMPONENT_STATE_BUDGET_EXHAUSTED'
    );
    authority.manager.destroy();
    follower.manager.destroy();
});

test('per-peer instance budgets sustain a 10 Hz stream for three followers', async () => {
    const network = createNetwork();
    const authority = network.add('a', 'key-a');
    const followers = [
        network.add('b', 'key-b'),
        network.add('c', 'key-c'),
        network.add('d', 'key-d')
    ];
    network.setInterest('a', followers.map(({ peerId }) => peerId));
    const definition = sharedDefinition({
        budgets: {
            maxMessagesPerSecond: 10,
            messageBurst: 1,
            maxBytesPerSecond: 64 * 1024,
            byteBurst: 64 * 1024
        }
    });
    register(authority.manager, runtimeState(), {
        acquire: true,
        definition
    });

    for (let tick = 0; tick < 30; tick++) {
        if (tick > 0) network.clock.value += 100;
        const result = await authority.manager.publishBaseline(
            identity(),
            { value: tick }
        );
        assert.equal(result.sent, 3, `all followers receive snapshot ${tick}`);
    }
    const perPeer = Object.fromEntries(followers.map(({ peerId }) => [
        peerId,
        network.sent.filter((message) => message.to === peerId).length
    ]));
    assert.deepEqual(perPeer, { b: 30, c: 30, d: 30 });
    authority.manager.destroy();
    for (const follower of followers) follower.manager.destroy();
});

test('expired peer streams and per-peer buckets are pruned after roster churn', async () => {
    const network = createNetwork();
    const authority = network.add('a', 'key-a');
    const follower = network.add('b', 'key-b');
    network.setInterest('a', ['b']);
    register(authority.manager, runtimeState(), { acquire: true });
    await authority.manager.publishBaseline(identity(), { value: 1 });
    const record = authority.manager.getRecord(identity());
    assert.equal(record.outgoingPeers.has('b'), true);
    assert.equal([...authority.manager.buckets.keys()].some((key) =>
        key.includes(':peer:b:')), true);

    network.setInterest('a', []);
    network.clock.value += authority.manager.limits.maxPacketAgeMs + 1;
    await authority.manager.publishBaseline(identity(), { value: 2 });
    assert.equal(record.outgoingPeers.has('b'), false);
    assert.equal([...authority.manager.buckets.keys()].some((key) =>
        key.includes(':peer:b:')), false);
    authority.manager.destroy();
    follower.manager.destroy();
});

test('predicted commands reconcile on authoritative rejection', async () => {
    const network = createNetwork({ autoDelivery: true });
    const authority = network.add('a', 'key-a');
    const follower = network.add('b', 'key-b');
    const definition = sharedDefinition({ predicted: true });
    const authorityRuntime = runtimeState(0);
    const followerRuntime = runtimeState(0);
    register(authority.manager, authorityRuntime, {
        acquire: true,
        definition
    });
    register(follower.manager, followerRuntime, { definition });
    await authority.manager.publishBaseline(identity(), { value: 0 });

    const result = await follower.manager.sendCommand(identity(), 'set', { value: 9 });
    assert.equal(result.sent, true);
    assert.equal(result.predicted, true);
    assert.equal(followerRuntime.predictions.length, 1);
    assert.equal(followerRuntime.reconciliations.length, 1);
    assert.equal(followerRuntime.reconciliations[0].resolution.accepted, false);
    assert.deepEqual(
        followerRuntime.reconciliations[0].resolution.authoritativeState,
        { value: 0 }
    );
    assert.deepEqual(followerRuntime.state, { value: 0 });
    assert.equal(follower.manager.getDiagnostics(identity()).queues.predictions, 0);
    authority.manager.destroy();
    follower.manager.destroy();
});

test('a failed command send does not consume the contiguous command sequence', async () => {
    const network = createNetwork();
    const authority = network.add('a', 'key-a', {
        validateCommandPermission: () => true
    });
    let failNextSend = true;
    const follower = network.add('b', 'key-b', {
        sendSigned: async (to, type, payload) => {
            assert.equal(type, COMPONENT_REPLICATION_MESSAGE_TYPE);
            if (failNextSend) {
                failNextSend = false;
                return false;
            }
            network.sent.push({
                from: 'b', to, packet: structuredClone(payload.packet)
            });
            return true;
        }
    });
    const definition = sharedDefinition({ commandAllow: RuntimeCommandAccess.PERMITTED });
    const authorityRuntime = runtimeState(0);
    register(authority.manager, authorityRuntime, { acquire: true, definition });
    register(follower.manager, runtimeState(0), { definition });
    await authority.manager.publishBaseline(identity(), { value: 0 });
    assert.equal(await network.deliver(network.take()[0]), true);

    const failed = await follower.manager.sendCommand(identity(), 'set', { value: 4 });
    assert.equal(failed.sent, false);
    assert.equal(follower.manager.getRecord(identity()).commandSequence, 0);
    assert.deepEqual(network.take(), []);

    const retried = await follower.manager.sendCommand(identity(), 'set', { value: 7 });
    assert.equal(retried.sent, true);
    assert.equal(follower.manager.getRecord(identity()).commandSequence, 1);
    const command = network.take()[0];
    assert.equal(command.packet.sequence, 1);
    assert.equal(await network.deliver(command), true);
    assert.deepEqual(authority.manager.getRecord(identity()).currentState, { value: 7 });
    assert.equal(authority.manager.getDiagnostics(identity()).rejectedCommands, 0);

    authority.manager.destroy();
    follower.manager.destroy();
});

test('predicted presentation interpolates authoritative samples behind the clock', async () => {
    const network = createNetwork({ now: 1_000 });
    const authority = network.add('a', 'key-a');
    const follower = network.add('b', 'key-b');
    const definition = sharedDefinition({ predicted: true, interpolationDelayMs: 100 });
    const followerRuntime = runtimeState(-1);
    register(authority.manager, runtimeState(0), { acquire: true, definition });
    register(follower.manager, followerRuntime, { definition });

    await authority.manager.publishBaseline(identity(), { value: 0 });
    assert.equal(await network.deliver(network.take()[0]), true);
    network.clock.value = 1_100;
    await authority.manager.publishDelta(identity(), { value: 10 });
    assert.equal(await network.deliver(network.take()[0]), true);
    assert.deepEqual(followerRuntime.state, { value: 0 });

    await follower.manager.update(1_150);
    assert.equal(followerRuntime.state.value, 5);
    assert.equal(followerRuntime.applied.at(-1).context.interpolated, true);
    assert.equal(followerRuntime.applied.at(-1).context.alpha, 0.5);
    authority.manager.destroy();
    follower.manager.destroy();
});

test('start and destroy own transport, timers, authority signals, and queues', () => {
    let subscribed = 0;
    let disposed = 0;
    let intervalCallback = null;
    const intervalCadences = [];
    let cleared = null;
    const timerToken = { unref() {} };
    const manager = new ComponentReplicationManager({
        getLocalPublicKey: () => 'key-a',
        subscribeSigned(type, handler) {
            assert.equal(type, COMPONENT_REPLICATION_MESSAGE_TYPE);
            assert.equal(typeof handler, 'function');
            subscribed += 1;
            return () => { disposed += 1; };
        },
        setInterval(callback, intervalMs) {
            intervalCallback = callback;
            intervalCadences.push(intervalMs);
            return timerToken;
        },
        clearInterval(token) {
            cleared = token;
        }
    });
    assert.equal(manager.start(), true);
    assert.equal(manager.start(), true);
    assert.equal(subscribed, 1);
    assert.equal(typeof intervalCallback, 'function');
    assert.deepEqual(intervalCadences, [1000]);
    register(manager, runtimeState(), { acquire: true });
    assert.deepEqual(intervalCadences, [1000, 100],
        'maintenance tightens to the fastest registered snapshot contract');
    const authoritySignal = manager.getRecord(identity()).authorityController.signal;

    assert.equal(manager.destroy(), true);
    assert.equal(manager.destroy(), false);
    assert.equal(authoritySignal.aborted, true);
    assert.equal(disposed, 1);
    assert.equal(cleared, timerToken);
    assert.equal(manager.getDiagnostics().runtimes.length, 0);
    assert.throws(() => register(manager, runtimeState()), /destroyed/);
});

import { SpaceLightingComponentRuntime, createSpaceLightingComponentDefinition } from '../src/modules/core/components/builtins/SpaceLightingComponent.js';
import { resolveMoon } from '../src/modules/core/components/builtins/skyTime.js';

test('two sky clients converge through authority packets after delayed join and reconnect', async () => {
    const network=createNetwork({now:1000000});
    const owner=network.add('sky-owner','key-a'),visitor=network.add('sky-visitor','key-b');
    const id=identity({targetKind:'space',targetId:'7',componentId:'sky-clock'});
    const definition=createSpaceLightingComponentDefinition();
    const component={version:2,properties:{skySunControl:'time',skyTimeOfDay:17,skyCycle:true,skyDayMinutes:1}};
    function make(endpoint,authority){
        const runtime=new SpaceLightingComponentRuntime({getComponent:()=>component,grid:{modules:{get(name){
            if(name==='core.network')return {api:{getNetworkTime:()=>network.clock.value,getClockDiagnostics:()=>({synchronized:true,clockId:'clock-server-default'})}};
            if(name==='core.spaces')return {api:{getContext:()=>({type:'personal'})}};
            return {api:{applyLighting:()=>true,resetLighting(){}}};
        }}},replication:{isEnabled:()=>true,isShared:()=>true,isAuthority:()=>authority,
            publishBaseline:async()=>{}}});
        runtime.start();register(endpoint.manager,runtime,{identity:id,definition,acquire:authority});return runtime;
    }
    const a=make(owner,true),b=make(visitor,false);
    await owner.manager.publishBaseline(id,a.captureReplicatedState());
    const packets=network.take();assert.ok(packets.length>0);
    network.clock.value+=15000;
    for(const packet of packets)await network.deliver(packet);
    assert.ok(Math.abs(b.elapsed-15)<.02,'late visitor extrapolates owner timestamp');
    assert.ok(Math.abs(resolveMoon(component.properties,b.elapsed).phase-resolveMoon(component.properties,15).phase)<1e-4);
    a.elapsed=40;a.clockTracker={};
    network.clock.value+=25000;
    await owner.manager.publishBaseline(id,a.captureReplicatedState());
    for(const packet of network.take())await network.deliver(packet);
    assert.ok(Math.abs(b.elapsed-40)<.02,'reconnected visitor accepts current authority phase');
    a.destroy();b.destroy();owner.manager.destroy();visitor.manager.destroy();
});
