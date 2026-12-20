// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
export const SHARED_PLAYBACK_STATE_VERSION = 1;

const MAX_PLAYBACK_SECONDS = 365 * 24 * 60 * 60;
const MAX_RATE = 64;
const MAX_CLOCK_AGE_SECONDS = 60 * 60;

function isRecord(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function finite(value, fallback = 0) {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
}

function clamp(value, minimum, maximum) {
    return Math.max(minimum, Math.min(maximum, value));
}

export function sharedPlaybackClock(context, fallback = Date.now()) {
    const api = context?.grid?.modules?.get?.('core.network')?.api;
    const value = api?.getNetworkTime?.(fallback);
    const diagnostics = api?.getClockDiagnostics?.() || {};
    return {
        now: Number.isFinite(Number(value)) ? Number(value) : Number(fallback),
        synchronized: diagnostics.synchronized === true,
        id: typeof diagnostics.clockId === 'string' ? diagnostics.clockId : ''
    };
}

export function sharedPlaybackNow(context, fallback = Date.now()) {
    return sharedPlaybackClock(context, fallback).now;
}

export function sharedPlaybackResolveNow(context, state, fallback = Date.now()) {
    const clock = sharedPlaybackClock(context, fallback);
    const stateClockId = typeof state?.clockId === 'string' ? state.clockId : '';
    return state?.clockSynchronized === true
        && clock.synchronized
        && stateClockId.length > 0
        && stateClockId === clock.id
        ? clock.now
        : finite(state?.sampledAt, clock.now)
            + clamp(finite(state?.phaseAge, 0), 0, MAX_CLOCK_AGE_SECONDS) * 1000;
}

/**
 * Shared playback advances from the same wall-clock domain used by sparse
 * samples. This keeps an authority that was background-throttled aligned with
 * followers that continued extrapolating its last sample. A clock-domain
 * change is bridged with monotonic elapsed time so a new server offset cannot
 * jump presentation.
 */
export function sharedPlaybackDelta(context, tracker, fallbackDelta = 0) {
    const clock = sharedPlaybackClock(context);
    const monotonic = globalThis.performance?.now?.();
    const monotonicNow = Number.isFinite(monotonic) ? monotonic : Date.now();
    const domain = clock.synchronized && clock.id
        ? `network:${clock.id}`
        : 'local-wall';
    let delta = Math.max(0, finite(fallbackDelta, 0));
    if (tracker?.initialized === true) {
        // Per-frame progress must remain monotonic. Network-time estimates can
        // move when a lower-RTT clock sample replaces the current offset; that
        // correction belongs on wire timestamps, not in animation delta.
        const elapsedMs = monotonicNow - tracker.monotonicNow;
        if (Number.isFinite(elapsedMs) && elapsedMs >= 0) delta = elapsedMs / 1000;
    }
    if (tracker && typeof tracker === 'object') {
        tracker.initialized = true;
        tracker.domain = domain;
        tracker.now = clock.now;
        tracker.monotonicNow = monotonicNow;
    }
    return delta;
}

export function sharedPlaybackSampleClock(context, tracker, fallback = Date.now()) {
    const clock = sharedPlaybackClock(context, fallback);
    const monotonic = globalThis.performance?.now?.();
    const monotonicNow = Number.isFinite(monotonic) ? monotonic : Date.now();
    // A background tab may stop rendering while maintenance still publishes
    // baselines. Stamp its last presented phase with the corresponding older
    // clock instant so receivers keep extrapolating instead of treating stale
    // phase as current and snapping backward on every maintenance tick.
    if (tracker?.initialized === true && Number.isFinite(tracker.monotonicNow)) {
        const phaseAge = Math.max(0, monotonicNow - tracker.monotonicNow);
        // Map the last-presented phase into the *current* clock estimate. This
        // remains correct when NTP filtering adjusts the offset or a reconnect
        // changes clock domains while rendering is suspended.
        return {
            ...clock,
            now: clock.now - phaseAge,
            phaseAge: Math.min(MAX_CLOCK_AGE_SECONDS, phaseAge / 1000)
        };
    }
    return { ...clock, phaseAge: 0 };
}

export function reanchorSharedPlaybackDelta(context, tracker) {
    if (tracker && typeof tracker === 'object') tracker.initialized = false;
    sharedPlaybackDelta(context, tracker, 0);
    return tracker;
}

/**
 * Shared playback is deliberately disabled in Plaza until it has a real
 * authority assignment. Personal owners and visitors use the Tier 12 fixed
 * layer-owner contract; standalone/unit runtimes retain their local behavior.
 */
export function usesSharedPlayback(context, enabled = true) {
    if (enabled !== true
        || context?.replication?.isEnabled?.() !== true
        || context?.replication?.isShared?.() !== true) return false;
    const spaceContext = context?.grid?.modules?.get?.('core.spaces')?.api?.getContext?.();
    return spaceContext?.type !== 'plaza';
}

export function mayRunSharedPlaybackSideEffects(context, enabled = true) {
    return !usesSharedPlayback(context, enabled)
        || context?.replication?.isAuthority?.() === true;
}

export function validateSharedPlaybackState(state, validateExtra = null) {
    if (!isRecord(state)
        || state.stateVersion !== SHARED_PLAYBACK_STATE_VERSION
        || typeof state.enabled !== 'boolean'
        || typeof state.clockSynchronized !== 'boolean'
        || typeof state.clockId !== 'string'
        || state.clockId.length > 256
        || !Number.isFinite(state.phaseAge)
        || state.phaseAge < 0
        || state.phaseAge > MAX_CLOCK_AGE_SECONDS
        || typeof state.playing !== 'boolean'
        || ![1, -1].includes(state.direction)
        || !Number.isFinite(state.time)
        || state.time < 0
        || state.time > MAX_PLAYBACK_SECONDS
        || !Number.isFinite(state.rate)
        || state.rate < 0
        || state.rate > MAX_RATE
        || !Number.isFinite(state.sampledAt)
        || !Number.isSafeInteger(state.cycle)
        || state.cycle < 0
        || !Number.isSafeInteger(state.transportRevision)
        || state.transportRevision < 0) return false;
    return typeof validateExtra === 'function' ? validateExtra(state) === true : true;
}

export function createSharedPlaybackState({
    enabled = true,
    time = 0,
    playing = false,
    direction = 1,
    rate = 1,
    cycle = 0,
    transportRevision = 0,
    sampledAt = Date.now(),
    clockSynchronized = false,
    clockId = '',
    phaseAge = 0,
    ...extra
} = {}) {
    return {
        stateVersion: SHARED_PLAYBACK_STATE_VERSION,
        enabled: enabled === true,
        time: clamp(finite(time, 0), 0, MAX_PLAYBACK_SECONDS),
        playing: playing === true,
        direction: direction === -1 ? -1 : 1,
        rate: clamp(Math.abs(finite(rate, 1)), 0, MAX_RATE),
        cycle: Math.max(0, Math.floor(finite(cycle, 0))),
        transportRevision: Math.max(0, Math.floor(finite(transportRevision, 0))),
        sampledAt: finite(sampledAt, Date.now()),
        clockSynchronized: clockSynchronized === true,
        clockId: typeof clockId === 'string' ? clockId.slice(0, 256) : '',
        phaseAge: clamp(finite(phaseAge, 0), 0, MAX_CLOCK_AGE_SECONDS),
        ...extra
    };
}

/**
 * Advance a sparse authority sample to the receiver's synchronized clock.
 * This is presentation correction only: it intentionally returns no crossed
 * segments/events, so followers never replay authority-owned side effects.
 */
export function resolveSharedPlaybackState(state, {
    now = Date.now(),
    duration = 0,
    mode = 'once',
    maxClockAgeSeconds = MAX_CLOCK_AGE_SECONDS
} = {}) {
    const resolved = { ...state };
    const boundedDuration = Math.max(0, finite(duration, 0));
    const age = state?.playing === true
        ? clamp(
            (finite(now, state.sampledAt) - finite(state.sampledAt, now)) / 1000,
            0,
            Math.max(0, finite(maxClockAgeSeconds, MAX_CLOCK_AGE_SECONDS))
        )
        : 0;
    const distance = age * clamp(Math.abs(finite(state?.rate, 1)), 0, MAX_RATE);
    let time = Math.max(0, finite(state?.time, 0));
    let direction = state?.direction === -1 ? -1 : 1;
    let playing = state?.playing === true;
    let cycle = Math.max(0, Math.floor(finite(state?.cycle, 0)));

    if (!playing || distance <= 0) {
        return { ...resolved, time: boundedDuration ? clamp(time, 0, boundedDuration) : time,
            direction, playing, cycle, sampleAgeSeconds: age };
    }
    if (boundedDuration <= 0) {
        return { ...resolved, time: Math.max(0, time + direction * distance),
            direction, playing, cycle, sampleAgeSeconds: age };
    }

    time = clamp(time, 0, boundedDuration);
    if (mode === 'ping-pong') {
        const span = boundedDuration * 2;
        const initialPhase = direction >= 0 ? time : span - time;
        const rawPhase = initialPhase + distance;
        const phase = ((rawPhase % span) + span) % span;
        const crossed = Math.max(0,
            Math.floor(rawPhase / boundedDuration) - Math.floor(initialPhase / boundedDuration));
        cycle += crossed;
        time = phase <= boundedDuration ? phase : span - phase;
        direction = phase < boundedDuration ? 1 : -1;
    } else if (mode === 'loop' || mode === 'repeat') {
        const raw = time + direction * distance;
        if (direction >= 0) cycle += Math.max(0, Math.floor(raw / boundedDuration));
        else cycle += Math.max(0, Math.ceil(-raw / boundedDuration));
        time = ((raw % boundedDuration) + boundedDuration) % boundedDuration;
    } else {
        time += direction * distance;
        if (time >= boundedDuration) {
            time = boundedDuration;
            playing = false;
        } else if (time <= 0) {
            time = 0;
            playing = false;
        }
    }

    return { ...resolved, time, direction, playing, cycle, sampleAgeSeconds: age };
}

export function requestSharedPlaybackCommand(runtime, name, args = {}, source = null) {
    if (!runtime?.usesSharedPlayback?.()) {
        return runtime?.executeReplicatedCommand?.(name, args, source);
    }
    return runtime.context.replication.sendCommand(name, args, {
            localContext: source
        })
        .then((result) => result?.sent === true && result?.accepted !== false)
        .catch((error) => {
            if (error?.code === 'COMPONENT_AUTHORITY_UNREACHABLE') return false;
            throw error;
        });
}

export function createSharedPlaybackReplication({
    commands = [],
    predictedCommands = [],
    mode = 'authoritative-state',
    snapshotHz = 2,
    validateState = null
} = {}) {
    const predicted = new Set(predictedCommands);
    const descriptors = Object.fromEntries(commands.map((name) => [name, {
        mode: 'owner-authored-command',
        allow: 'permitted',
        ...(predicted.has(name) ? { predict: true } : {})
    }]));
    const runtime = {
        mode,
        authority: 'layer-owner',
        stateVersion: SHARED_PLAYBACK_STATE_VERSION,
        snapshotHz,
        interpolationDelayMs: 0,
        budgets: {
            maxStateBytes: 8 * 1024,
            maxDeltaBytes: 4 * 1024,
            maxCommandBytes: 4 * 1024,
            maxPacketBytes: 16 * 1024,
            maxMessagesPerSecond: 20,
            maxBytesPerSecond: 64 * 1024
        },
        captureState(playbackRuntime) {
            return playbackRuntime.captureReplicatedState();
        },
        validateState(state) {
            return validateSharedPlaybackState(state, validateState);
        },
        applyState(playbackRuntime, state, context) {
            return playbackRuntime.applyReplicatedState(state, context);
        },
        validateCommand(playbackRuntime, name, args) {
            return playbackRuntime.usesSharedPlayback?.() === true
                && playbackRuntime.validateReplicatedCommand(name, args) === true;
        },
        async executeCommand(playbackRuntime, name, args, context) {
            if (playbackRuntime.usesSharedPlayback?.() !== true) {
                return {
                    accepted: false,
                    code: 'PLAYBACK_SYNC_DISABLED',
                    reason: 'Synchronized playback is disabled for this component',
                    authoritativeState: playbackRuntime.captureReplicatedState()
                };
            }
            const source = context.localContext || {
                type: 'replicated-playback-command',
                signer: context.signer || null,
                commandId: context.commandId || null
            };
            const accepted = await playbackRuntime.executeReplicatedCommand(name, args, source);
            return accepted
                ? { accepted: true, state: playbackRuntime.captureReplicatedState() }
                : {
                    accepted: false,
                    code: 'PLAYBACK_COMMAND_REJECTED',
                    reason: 'The playback command was invalid in its current state',
                    authoritativeState: playbackRuntime.captureReplicatedState()
                };
        }
    };
    if (mode === 'predicted-presentation') {
        runtime.prediction = true;
        runtime.predictCommand = (playbackRuntime, name, args, context) =>
            playbackRuntime.predictReplicatedCommand(name, args, context);
        runtime.reconcilePrediction = (playbackRuntime, prediction, resolution, context) =>
            playbackRuntime.reconcileReplicatedPrediction(prediction, resolution, context);
    }
    return {
        version: 1,
        fields: { '*': 'authored-configuration' },
        runtime,
        commands: descriptors
    };
}
