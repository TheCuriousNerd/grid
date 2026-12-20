// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
    PRESENTATION_TIME_WRAP_SECONDS,
    updateSharedPresentationTime
} from '../src/modules/core/components/SharedPresentationTime.js';
import {
    SharedPresentationClock,
    resolveSharedPresentationClockIdentity
} from '../src/modules/core/components/SharedPresentationClock.js';
import { createSharedPlaybackState } from
    '../src/modules/core/components/SharedPlaybackReplication.js';

function context(shared, onSelector = null) {
    return {
        host: { layerId: -5 },
        object: { id: 'overlay-object' },
        target: { kind: 'object', id: 'overlay-object' },
        grid: {
            modules: {
                get: (id) => id === 'core.components'
                    ? {
                        api: {
                            getSharedPresentationTime: (selector) => {
                                onSelector?.(selector);
                                return shared;
                            }
                        }
                    }
                    : null
            }
        }
    };
}

test('stateless presentation time aligns peers independently of render delta', () => {
    const shared = {
        time: PRESENTATION_TIME_WRAP_SECONDS + 12.5,
        synchronized: true,
        source: 'replicated-authority'
    };
    let selector = null;
    const first = updateSharedPresentationTime(
        context(shared, (value) => { selector = value; }),
        {},
        1 / 30,
        true
    );
    const second = updateSharedPresentationTime(context(shared), {}, 1 / 144, true);
    assert.equal(first.time, 12.5);
    assert.equal(second.time, 12.5);
    assert.equal(first.synchronized, true);
    assert.equal(second.clockId, 'replicated-authority');
    assert.deepEqual(selector, {
        layerId: -5,
        entityId: 'overlay-object',
        target: { kind: 'object', id: 'overlay-object' }
    });
});

test('presentation time retains local accumulated behavior without a shared clock', () => {
    const shared = { time: 10, synchronized: false, source: 'local-fallback' };
    const tracker = {};
    updateSharedPresentationTime(context(shared), tracker, 0.1, true);
    updateSharedPresentationTime(context(shared), tracker, 0.2, true);
    assert.ok(Math.abs(tracker.time - 0.3) < 1e-12);
    assert.equal(tracker.synchronized, false);

    shared.synchronized = true;
    shared.time = 42;
    updateSharedPresentationTime(context(shared), tracker, 0.01, false);
    assert.ok(Math.abs(tracker.time - 0.31) < 1e-12,
        'an explicit opt-out keeps the local clock even when network time exists');
});

function clockGrid({
    activeLayer,
    context: spaceContext,
    layerContext = spaceContext,
    layerOwner,
    publicKey,
    clockId,
    now
}) {
    const spaces = {
        getActiveLayer: () => activeLayer,
        getContext: () => spaceContext,
        getLayerContext: () => layerContext,
        getLayerInfo: () => ({ owner: layerOwner })
    };
    return {
        modules: {
            get(id) {
                if (id === 'core.spaces') return { api: spaces };
                if (id === 'core.users') {
                    return { api: { getPublicKey: () => publicKey } };
                }
                if (id === 'core.network') {
                    return {
                        api: {
                            getNetworkTime: () => now.value,
                            getClockDiagnostics: () => ({
                                synchronized: true,
                                clockId
                            })
                        }
                    };
                }
                return null;
            }
        }
    };
}

function replicationStub(authority) {
    return {
        runtime: null,
        identity: null,
        registerRuntime(options) {
            this.runtime = options.runtime;
            this.identity = options.identity;
            return () => {};
        },
        isAuthority() {
            return authority;
        },
        restoreRegisteredRuntime: async () => false,
        publishBaseline: async () => true
    };
}

test('presentation clock bridges owner phase into a visitor server clock domain', () => {
    const ownerNow = { value: (PRESENTATION_TIME_WRAP_SECONDS + 321.25) * 1000 };
    const ownerGrid = clockGrid({
        activeLayer: 7,
        context: { type: 'personal', owner: 'owner-key' },
        layerOwner: 'owner-key',
        publicKey: 'owner-key',
        clockId: 'server-owner',
        now: ownerNow
    });
    const ownerReplication = replicationStub(true);
    const ownerClock = new SharedPresentationClock(ownerGrid, ownerReplication);
    ownerClock.sync();
    const state = ownerClock.captureReplicatedState();
    assert.equal(state.time, 321.25);

    const visitorNow = { value: 700_000_000 };
    const visitorGrid = clockGrid({
        activeLayer: -4,
        context: { type: 'visiting', owner: 'owner-key', targetLayer: 7 },
        layerContext: { type: 'visiting', owner: 'owner-key', targetLayer: 7 },
        layerOwner: 'owner-key',
        publicKey: 'visitor-key',
        clockId: 'server-visitor',
        now: visitorNow
    });
    const visitorIdentity = resolveSharedPresentationClockIdentity(visitorGrid);
    assert.deepEqual(visitorIdentity, {
        version: 1,
        layerOwner: 'owner-key',
        layerId: 7,
        targetKind: 'space',
        targetId: '7',
        componentId: 'core:shared-presentation-clock'
    });
    const visitorClock = new SharedPresentationClock(
        visitorGrid,
        replicationStub(false)
    );
    visitorClock.sync();
    visitorClock.applyReplicatedState(state);
    const snapshot = visitorClock.getSnapshot();
    assert.equal(snapshot.synchronized, true);
    assert.equal(snapshot.source, 'replicated-authority');
    assert.ok(Math.abs(snapshot.time - 321.25) < 0.05,
        'the visitor follows the owner phase instead of its unrelated server time');
});

test('presentation clock leaves Plaza local because Plaza has no signer authority', () => {
    const grid = clockGrid({
        activeLayer: -1,
        context: { type: 'plaza' },
        layerOwner: 'grid:plaza',
        publicKey: 'visitor-key',
        clockId: 'plaza-server',
        now: { value: 1234 }
    });
    assert.equal(resolveSharedPresentationClockIdentity(grid), null);
    const clock = new SharedPresentationClock(grid, replicationStub(false));
    clock.sync();
    assert.equal(clock.getSnapshot().synchronized, false);
});

test('overlaid visiting layers retain separate owner presentation phases', () => {
    const now = { value: 900_000 };
    const contexts = new Map([
        [-4, { type: 'visiting', owner: 'owner-a', targetLayer: 7 }],
        [-5, { type: 'visiting', owner: 'owner-b', targetLayer: 9 }]
    ]);
    let loadedLayerIds = [-4, -5];
    let visibleLayerIds = [-4, -5];
    const spaces = {
        getActiveLayer: () => -4,
        getContext: () => contexts.get(-4),
        getLayerContext: (layerId) => contexts.get(Number(layerId)) || null,
        getLayerInfo: () => null,
        getLoadedLayerIds: () => [...loadedLayerIds],
        getVisibleLayerIds: () => [...visibleLayerIds],
        getEntityLayerId: (entityId) => entityId === 'overlay-b' ? -5 : -4
    };
    const grid = {
        modules: {
            get(id) {
                if (id === 'core.spaces') return { api: spaces };
                if (id === 'core.users') {
                    return { api: { getPublicKey: () => 'visitor-key' } };
                }
                if (id === 'core.network') {
                    return {
                        api: {
                            getNetworkTime: () => now.value,
                            getClockDiagnostics: () => ({
                                synchronized: true,
                                clockId: 'visitor-server'
                            })
                        }
                    };
                }
                return null;
            }
        }
    };
    const runtimes = new Map();
    const forgotten = [];
    const replication = {
        registerRuntime(options) {
            runtimes.set(options.identity.layerOwner, options.runtime);
            return () => runtimes.delete(options.identity.layerOwner);
        },
        forgetIdentity(identity) {
            forgotten.push(identity.layerOwner);
            return true;
        },
        isAuthority: () => false,
        restoreRegisteredRuntime: async () => false,
        publishBaseline: async () => true
    };
    const clock = new SharedPresentationClock(grid, replication);
    clock.sync();

    assert.equal(runtimes.size, 2);
    assert.equal(resolveSharedPresentationClockIdentity(grid, 7), null,
        'an unknown local runtime id cannot borrow the active visitor context');
    runtimes.get('owner-a').applyReplicatedState(createSharedPlaybackState({
        time: 100,
        playing: true,
        sampledAt: 1000,
        clockSynchronized: true,
        clockId: 'owner-a-server'
    }));
    runtimes.get('owner-b').applyReplicatedState(createSharedPlaybackState({
        time: 250,
        playing: true,
        sampledAt: 2000,
        clockSynchronized: true,
        clockId: 'owner-b-server'
    }));

    const active = clock.getSnapshot();
    const overlay = clock.getSnapshot({ entityId: 'overlay-b' });
    assert.equal(active.synchronized, true);
    assert.equal(overlay.synchronized, true);
    assert.ok(active.time >= 100 && active.time < 101);
    assert.ok(overlay.time >= 250 && overlay.time < 251);
    assert.ok(overlay.time - active.time > 149,
        'the overlay resolves its own layer owner instead of the active layer clock');

    loadedLayerIds = [-4];
    visibleLayerIds = [-4];
    clock.sync();
    assert.deepEqual(forgotten, ['owner-b'],
        'releasing a layer also retires its synthetic replication identity');
    clock.destroy({ preserveReplication: true });
    assert.deepEqual(forgotten, ['owner-b'],
        'whole-module reload preserves the remaining clock record for restoration');
});
