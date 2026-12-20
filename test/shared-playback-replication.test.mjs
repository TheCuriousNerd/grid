// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
    ReplicationMode,
    RuntimeCommandAccess
} from '../src/modules/core/components/ComponentReplicationContract.js';
import {
    SHARED_PLAYBACK_STATE_VERSION,
    createSharedPlaybackReplication,
    createSharedPlaybackState,
    mayRunSharedPlaybackSideEffects,
    resolveSharedPlaybackState,
    sharedPlaybackDelta,
    sharedPlaybackNow,
    sharedPlaybackResolveNow,
    sharedPlaybackSampleClock,
    usesSharedPlayback,
    validateSharedPlaybackState
} from '../src/modules/core/components/SharedPlaybackReplication.js';
import { createAudioSourceComponentDefinition } from '../src/modules/core/components/builtins/AudioSourceComponent.js';
import { createModelAnimationComponentDefinition } from '../src/modules/core/components/builtins/ModelAnimationComponent.js';
import { createTimelineComponentDefinition } from '../src/modules/core/components/builtins/TimelineComponent.js';
import { createTransformAnimatorComponentDefinition } from '../src/modules/core/components/builtins/TransformAnimatorComponent.js';

function sample(overrides = {}) {
    return createSharedPlaybackState({
        time: 1,
        playing: true,
        direction: 1,
        rate: 1,
        cycle: 0,
        transportRevision: 2,
        sampledAt: 1_000,
        ...overrides
    });
}

function playbackContext({
    shared = true,
    authority = false,
    spaceType = 'personal',
    networkTime = 12_345,
    synchronized = false,
    clockId = ''
} = {}) {
    return {
        replication: {
            isEnabled: () => true,
            isShared: () => shared,
            isAuthority: () => authority
        },
        grid: {
            modules: {
                get(id) {
                    if (id === 'core.network') {
                        return { api: {
                            getNetworkTime: () => typeof networkTime === 'function'
                                ? networkTime() : networkTime,
                            getClockDiagnostics: () => ({ synchronized, clockId })
                        } };
                    }
                    if (id === 'core.spaces') {
                        return { api: { getContext: () => ({ type: spaceType }) } };
                    }
                    return null;
                }
            }
        }
    };
}

test('sparse playback samples extrapolate once, loop, and reverse-loop clocks', () => {
    const once = resolveSharedPlaybackState(sample(), {
        now: 4_000,
        duration: 3,
        mode: 'once'
    });
    assert.equal(once.time, 3);
    assert.equal(once.playing, false);
    assert.equal(once.cycle, 0);

    const loop = resolveSharedPlaybackState(sample({ time: 4.5, cycle: 3 }), {
        now: 3_000,
        duration: 5,
        mode: 'loop'
    });
    assert.equal(loop.time, 1.5);
    assert.equal(loop.playing, true);
    assert.equal(loop.direction, 1);
    assert.equal(loop.cycle, 4);

    const reverse = resolveSharedPlaybackState(sample({
        time: 0.5,
        direction: -1,
        cycle: 7
    }), {
        now: 3_000,
        duration: 5,
        mode: 'repeat'
    });
    assert.equal(reverse.time, 3.5);
    assert.equal(reverse.direction, -1);
    assert.equal(reverse.cycle, 8);
});

test('ping-pong extrapolation preserves phase, direction, and crossed cycles', () => {
    const resolved = resolveSharedPlaybackState(sample({ time: 2, cycle: 4 }), {
        now: 6_500,
        duration: 4,
        mode: 'ping-pong'
    });
    assert.equal(resolved.time, 0.5);
    assert.equal(resolved.direction, -1);
    assert.equal(resolved.playing, true);
    assert.equal(resolved.cycle, 5);
    assert.equal(resolved.sampleAgeSeconds, 5.5);
});

test('paused samples do not extrapolate and future samples never rewind by negative age', () => {
    const paused = resolveSharedPlaybackState(sample({
        time: 2.25,
        playing: false
    }), {
        now: 20_000,
        duration: 5,
        mode: 'loop'
    });
    assert.equal(paused.time, 2.25);
    assert.equal(paused.sampleAgeSeconds, 0);

    const future = resolveSharedPlaybackState(sample({ time: 2, sampledAt: 5_000 }), {
        now: 4_000,
        duration: 5,
        mode: 'loop'
    });
    assert.equal(future.time, 2);
    assert.equal(future.sampleAgeSeconds, 0);
});

test('shared playback validation rejects malformed and unbounded state', () => {
    const valid = sample();
    assert.equal(validateSharedPlaybackState(valid), true);
    assert.equal(validateSharedPlaybackState(null), false);
    assert.equal(validateSharedPlaybackState({ ...valid, stateVersion: 99 }), false);
    assert.equal(validateSharedPlaybackState({ ...valid, time: -1 }), false);
    assert.equal(validateSharedPlaybackState({ ...valid, time: Number.NaN }), false);
    assert.equal(validateSharedPlaybackState({ ...valid, direction: 0 }), false);
    assert.equal(validateSharedPlaybackState({ ...valid, rate: 65 }), false);
    assert.equal(validateSharedPlaybackState({ ...valid, phaseAge: -1 }), false);
    assert.equal(validateSharedPlaybackState({ ...valid, phaseAge: 3_601 }), false);
    assert.equal(validateSharedPlaybackState({ ...valid, cycle: -1 }), false);
    assert.equal(validateSharedPlaybackState({
        ...valid,
        transportRevision: Number.MAX_SAFE_INTEGER + 1
    }), false);
    assert.equal(validateSharedPlaybackState(
        { ...valid, status: 'playing' },
        (state) => state.status === 'playing'
    ), true);
    assert.equal(validateSharedPlaybackState(
        { ...valid, status: 'invalid' },
        (state) => state.status === 'playing'
    ), false);
});

test('state creation clamps transport inputs to the shared wire bounds', () => {
    const state = createSharedPlaybackState({
        time: -10,
        direction: 0,
        rate: -100,
        cycle: -2.5,
        transportRevision: -4.2,
        sampledAt: 4_000
    });
    assert.deepEqual(state, {
        stateVersion: SHARED_PLAYBACK_STATE_VERSION,
        enabled: true,
        time: 0,
        playing: false,
        direction: 1,
        rate: 64,
        cycle: 0,
        transportRevision: 0,
        sampledAt: 4_000,
        clockSynchronized: false,
        clockId: '',
        phaseAge: 0
    });
});

test('shared playback reads the synchronized network clock and has a deterministic fallback', () => {
    assert.equal(sharedPlaybackNow(playbackContext({ networkTime: 98_765 }), 111), 98_765);
    assert.equal(sharedPlaybackNow(playbackContext({ networkTime: Number.NaN }), 111), 111);
    assert.equal(sharedPlaybackNow({}, 222), 222);
});

test('clock-domain resolve uses live time only for a matching id and bounded phase age otherwise', () => {
    const context = playbackContext({
        networkTime: 5_000,
        synchronized: true,
        clockId: 'clock-a'
    });
    const matching = sample({
        sampledAt: 1_000,
        clockSynchronized: true,
        clockId: 'clock-a',
        phaseAge: 2
    });
    const foreign = { ...matching, clockId: 'clock-b' };

    assert.equal(sharedPlaybackResolveNow(context, matching), 5_000);
    assert.equal(sharedPlaybackResolveNow(context, foreign), 3_000,
        'a foreign absolute timestamp advances only by its signed presentation age');
    assert.equal(resolveSharedPlaybackState(matching, {
        now: sharedPlaybackResolveNow(context, matching), duration: 10, mode: 'once'
    }).time, 5);
    assert.equal(resolveSharedPlaybackState(foreign, {
        now: sharedPlaybackResolveNow(context, foreign), duration: 10, mode: 'once'
    }).time, 3);
    assert.equal(sharedPlaybackResolveNow(context, { ...foreign, phaseAge: 0 }), 1_000,
        'foreign clock offsets never become unbounded playback age');
});

test('stalled presentation samples map monotonic phase age into the current clock estimate', (t) => {
    let monotonic = 1_000;
    let networkTime = 10_000;
    let clockId = 'clock-a';
    t.mock.method(globalThis.performance, 'now', () => monotonic);
    const context = {
        grid: { modules: { get(id) {
            if (id !== 'core.network') return null;
            return { api: {
                getNetworkTime: () => networkTime,
                getClockDiagnostics: () => ({ synchronized: true, clockId })
            } };
        } } }
    };
    const tracker = {};
    assert.equal(sharedPlaybackDelta(context, tracker, 0), 0);

    monotonic = 3_500;
    networkTime = 100_000;
    clockId = 'clock-b';
    const clock = sharedPlaybackSampleClock(context, tracker);
    assert.deepEqual(clock, {
        now: 97_500,
        synchronized: true,
        id: 'clock-b',
        phaseAge: 2.5
    });

    const foreignReceiver = playbackContext({
        networkTime: 9_000_000,
        synchronized: true,
        clockId: 'clock-c'
    });
    const state = sample({
        sampledAt: clock.now,
        clockSynchronized: true,
        clockId: clock.id,
        phaseAge: clock.phaseAge
    });
    assert.equal(resolveSharedPlaybackState(state, {
        now: sharedPlaybackResolveNow(foreignReceiver, state),
        duration: 10,
        mode: 'once'
    }).time, 3.5, 'mesh peers catch up the stalled authority without comparing server clocks');
});

test('stalled presentation phase survives a stale authority network clock', (t) => {
    let monotonic = 1_000;
    t.mock.method(globalThis.performance, 'now', () => monotonic);
    const authority = playbackContext({
        networkTime: 100_000,
        synchronized: false,
        clockId: ''
    });
    const tracker = {};
    assert.equal(sharedPlaybackDelta(authority, tracker, 0), 0);

    monotonic = 61_000;
    const clock = sharedPlaybackSampleClock(authority, tracker);
    const state = sample({
        time: 10,
        sampledAt: clock.now,
        clockSynchronized: clock.synchronized,
        clockId: clock.id,
        phaseAge: clock.phaseAge
    });
    const follower = playbackContext({
        networkTime: 9_000_000,
        synchronized: true,
        clockId: 'clock-follower'
    });
    const resolvedNow = sharedPlaybackResolveNow(follower, state);

    assert.equal(clock.phaseAge, 60);
    assert.equal(resolvedNow - state.sampledAt, 60_000);
    assert.equal(resolveSharedPlaybackState(state, {
        now: resolvedNow,
        duration: 100,
        mode: 'once'
    }).time, 70, 'clock freshness may degrade without discarding monotonic phase age');
});

test('shared playback and side effects are gated by space authority', () => {
    const visitor = playbackContext({ authority: false });
    const owner = playbackContext({ authority: true });
    const plaza = playbackContext({ authority: false, spaceType: 'plaza' });
    const local = playbackContext({ shared: false, authority: false });

    assert.equal(usesSharedPlayback(visitor), true);
    assert.equal(mayRunSharedPlaybackSideEffects(visitor), false);
    assert.equal(mayRunSharedPlaybackSideEffects(owner), true);
    assert.equal(usesSharedPlayback(plaza), false);
    assert.equal(mayRunSharedPlaybackSideEffects(plaza), true);
    assert.equal(usesSharedPlayback(local), false);
    assert.equal(mayRunSharedPlaybackSideEffects(local), true);
    assert.equal(usesSharedPlayback(owner, false), false);
});

test('shared descriptor delegates validation and returns bounded command rejections', async () => {
    const descriptor = createSharedPlaybackReplication({
        commands: ['play', 'seek'],
        predictedCommands: ['play'],
        mode: ReplicationMode.PREDICTED_PRESENTATION,
        validateState: (state) => state.status === 'playing'
    });
    const runtime = {
        accepted: false,
        usesSharedPlayback: () => true,
        captureReplicatedState: () => sample({ status: 'paused' }),
        applyReplicatedState: () => true,
        validateReplicatedCommand: (name) => name === 'play',
        executeReplicatedCommand() {
            return this.accepted;
        },
        predictReplicatedCommand: () => ({ prediction: true }),
        reconcileReplicatedPrediction: () => true
    };

    assert.equal(descriptor.runtime.validateState(sample({ status: 'playing' })), true);
    assert.equal(descriptor.runtime.validateState(sample({ status: 'paused' })), false);
    assert.equal(descriptor.runtime.validateCommand(runtime, 'play', {}), true);
    assert.equal(descriptor.runtime.validateCommand(runtime, 'seek', {}), false);
    assert.equal(descriptor.commands.play.predict, true);
    assert.equal(descriptor.commands.seek.predict, undefined);

    const rejection = await descriptor.runtime.executeCommand(runtime, 'play', {}, {});
    assert.deepEqual(rejection, {
        accepted: false,
        code: 'PLAYBACK_COMMAND_REJECTED',
        reason: 'The playback command was invalid in its current state',
        authoritativeState: sample({ status: 'paused' })
    });
    runtime.accepted = true;
    const acceptance = await descriptor.runtime.executeCommand(runtime, 'play', {}, {});
    assert.equal(acceptance.accepted, true);
    assert.deepEqual(acceptance.state, sample({ status: 'paused' }));

    runtime.usesSharedPlayback = () => false;
    assert.equal(descriptor.runtime.validateCommand(runtime, 'play', {}), false);
    assert.equal((await descriptor.runtime.executeCommand(
        runtime, 'play', {}, {}
    )).code, 'PLAYBACK_SYNC_DISABLED');
});

test('playback component definitions opt into sparse layer-owner replication', () => {
    const transform = createTransformAnimatorComponentDefinition();
    const model = createModelAnimationComponentDefinition();
    const audio = createAudioSourceComponentDefinition();
    const timeline = createTimelineComponentDefinition();

    for (const definition of [transform, model, audio, timeline]) {
        assert.equal(definition.replication.version, 1, definition.type);
        assert.equal(definition.replication.runtime.authority, 'layer-owner', definition.type);
        assert.equal(definition.replication.runtime.snapshotHz, 2, definition.type);
        assert.equal(definition.replication.runtime.interpolationDelayMs, 0, definition.type);
        for (const command of Object.values(definition.replication.commands)) {
            assert.equal(command.mode, ReplicationMode.OWNER_AUTHORED_COMMAND, definition.type);
            assert.equal(command.allow, RuntimeCommandAccess.PERMITTED, definition.type);
        }
    }

    assert.equal(transform.replication.runtime.mode, ReplicationMode.PREDICTED_PRESENTATION);
    assert.equal(transform.replication.runtime.prediction, true);
    assert.deepEqual(Object.keys(transform.replication.commands), [
        'play', 'pause', 'reverse', 'toggle', 'reset', 'finish'
    ]);
    assert.equal(transform.replication.commands.play.predict, true);
    assert.equal(transform.replication.commands.pause.predict, true);
    assert.equal(transform.replication.commands.reverse.predict, true);
    assert.equal(transform.replication.commands.toggle.predict, true);
    assert.equal(transform.replication.commands.reset.predict, undefined);

    for (const definition of [model, audio, timeline]) {
        assert.equal(definition.replication.runtime.mode, ReplicationMode.AUTHORITATIVE_STATE);
        assert.equal(definition.replication.runtime.prediction, undefined);
    }
    assert.deepEqual(Object.keys(model.replication.commands), [
        'play', 'pause', 'stop', 'toggle', 'restart'
    ]);
    assert.deepEqual(Object.keys(audio.replication.commands), [
        'play', 'pause', 'stop', 'toggle', 'seek'
    ]);
    assert.deepEqual(Object.keys(timeline.replication.commands), [
        'play', 'pause', 'stop', 'reverse', 'seek'
    ]);
});

test('playback synchronization defaults align new animations and preserve explicit opt-out', () => {
    const transform = createTransformAnimatorComponentDefinition();
    const model = createModelAnimationComponentDefinition();
    const audio = createAudioSourceComponentDefinition();
    const timeline = createTimelineComponentDefinition();

    assert.equal(transform.defaultProperties.syncPlayback, true);
    assert.equal(model.defaultProperties.syncPlayback, true);
    assert.equal(audio.defaultProperties.syncPlayback, true);
    assert.equal(timeline.defaultProperties.clock, 'replicated');
    assert.equal(timeline.defaultProperties.replicateClock, true);
    assert.equal(transform.version, 1);
    assert.equal(model.version, 1);
    assert.equal(audio.version, 2);
    const audioOptOut = audio.migrations[1]({
        properties: { syncPlayback: false }
    });
    assert.equal(audioOptOut.properties.syncPlayback, false);
});

test('built-in descriptors reject component-specific malformed state', () => {
    const model = createModelAnimationComponentDefinition().replication.runtime;
    const audio = createAudioSourceComponentDefinition().replication.runtime;
    const timeline = createTimelineComponentDefinition().replication.runtime;

    assert.equal(model.validateState(sample({ status: 'playing', clip: 'Walk' })), true);
    assert.equal(model.validateState(sample({ status: 'playing', clip: 123 })), false);
    assert.equal(audio.validateState(sample({ status: 'stopped', playing: false })), true);
    assert.equal(audio.validateState(sample({ status: 'finished' })), false);
    assert.equal(timeline.validateState(sample({ status: 'ended', playing: false })), true);
    assert.equal(timeline.validateState(sample({ status: 'stopped', playing: false })), true);
    assert.equal(timeline.validateState(sample({ status: 'invalid' })), false);
});
