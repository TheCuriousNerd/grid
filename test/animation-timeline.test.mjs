// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import {
    ANIMATION_CLIP_VERSION,
    ANIMATION_LIMITS,
    ANIMATION_SOURCE_LIBRARY_VERSION,
    TIMELINE_ASSET_VERSION,
    advancePlaybackClock,
    animationBindingKey,
    blendAnimationValues,
    evaluateTimeline,
    interpolateAnimationValue,
    normalizeAnimationClip,
    normalizeAnimationSourceLibrary,
    normalizeTimelineAsset,
    sampleAnimationClip,
    sampleAnimationTrack,
    validateAnimationClip,
    validateAnimationSourceLibrary,
    validateTimelineAsset
} from '../src/modules/core/components/AnimationAssets.js';
import {
    TIMELINE_CLOCK_STATE_VERSION,
    TimelineComponentRuntime,
    createTimelineComponentDefinition
} from '../src/modules/core/components/builtins/TimelineComponent.js';
import { CameraDirector } from '../src/modules/core/scene/CameraDirector.js';

function binding(path = ['transform', 'position', 'x'], valueType = 'number') {
    return {
        target: {
            kind: 'object', scope: 'self', state: 'resolved', objectId: 'self'
        },
        path,
        valueType
    };
}

function clip(overrides = {}) {
    return {
        id: 'move',
        version: ANIMATION_CLIP_VERSION,
        name: 'Move',
        duration: 2,
        clock: 'scaled',
        layers: [{
            id: 'base', priority: 0, weight: 1, blend: 'override',
            muted: false, solo: false, mask: []
        }],
        tracks: [{
            id: 'position-x',
            binding: binding(),
            valueType: 'number',
            interpolation: 'linear',
            layerId: 'base',
            muted: false,
            keys: [{ time: 0, value: 0 }, { time: 2, value: 20 }]
        }],
        events: [{ id: 'middle', time: 1, name: 'middle', payload: { value: 1 }, actions: [] }],
        ...overrides
    };
}

function timeline(overrides = {}) {
    return {
        id: 'main',
        version: TIMELINE_ASSET_VERSION,
        name: 'Main',
        duration: 3,
        tracks: [{
            id: 'clip-track', kind: 'clip', start: 0, duration: 2,
            clipId: 'move', offset: 0, speed: 1, weight: 1,
            blend: 'override', loop: false, muted: false, solo: false, priority: 0
        }],
        ...overrides
    };
}

test('versioned animation clips validate and sample typed interpolation deterministically', () => {
    const source = clip();
    assert.deepEqual(validateAnimationClip(source), []);
    const sampled = sampleAnimationClip(source, 0.5);
    assert.equal(sampled.contributions.length, 1);
    assert.equal(sampled.contributions[0].value, 5);

    const cubic = {
        valueType: 'number', interpolation: 'cubic',
        keys: [
            { time: 0, value: 0, outTangent: 0 },
            { time: 1, value: 10, inTangent: 0 }
        ]
    };
    assert.equal(sampleAnimationTrack(cubic, 0.5), 5);

    const halfway = interpolateAnimationValue(
        'quaternion',
        { x: 0, y: 0, z: 0, w: 1 },
        { x: 0, y: 1, z: 0, w: 0 },
        0.5
    );
    assert.ok(Math.abs(Math.hypot(halfway.x, halfway.y, halfway.z, halfway.w) - 1) < 1e-12);
    assert.ok(Math.abs(halfway.y - Math.SQRT1_2) < 1e-12);
    assert.equal(interpolateAnimationValue('color', '#000000', '#ffffff', 0.5), '#808080');
});

test('layer masks and blend modes produce bounded ordered contributions', () => {
    const layered = normalizeAnimationClip(clip({
        layers: [
            { id: 'base', priority: 0, weight: 1, blend: 'override', mask: [] },
            { id: 'add', priority: 1, weight: 0.5, blend: 'additive', mask: ['offset'] }
        ],
        tracks: [
            {
                id: 'position-x', binding: binding(), valueType: 'number',
                interpolation: 'linear', layerId: 'base',
                keys: [{ time: 0, value: 0 }, { time: 2, value: 20 }]
            },
            {
                id: 'offset', binding: binding(), valueType: 'number',
                interpolation: 'linear', layerId: 'add',
                keys: [{ time: 0, value: 4 }, { time: 2, value: 4 }]
            }
        ]
    }));
    const contributions = sampleAnimationClip(layered, 1, { prepared: true }).contributions;
    assert.equal(contributions.length, 2);
    assert.equal(blendAnimationValues(100, contributions), 12,
        'base override is evaluated before the weighted additive layer');

    layered.layers[1].mask = ['missing-track'];
    assert.equal(sampleAnimationClip(layered, 1, { prepared: true }).contributions.length, 1);
});

test('discrete boolean and string overrides select keyed values at full weight', () => {
    assert.equal(blendAnimationValues(false, [{
        valueType: 'boolean', value: true, weight: 1, blend: 'override', priority: 0
    }]), true);
    assert.equal(blendAnimationValues('idle', [{
        valueType: 'string', value: 'running', weight: 1, blend: 'override', priority: 0
    }]), 'running');
    assert.equal(blendAnimationValues('idle', [{
        valueType: 'string', value: 'running', weight: 0.5, blend: 'override', priority: 0
    }]), 'idle', 'partial discrete weights retain the previous step value');
});

test('playback clock splits loop and reverse crossings without duplicate boundaries', () => {
    const looped = advancePlaybackClock({
        time: 0, direction: 1, cycle: 0, playing: true, started: false
    }, 2.5, 1, { mode: 'loop', speed: 1 });
    assert.equal(looped.time, 0.5);
    assert.equal(looped.cycle, 2);
    assert.deepEqual(looped.segments.map((entry) => [entry.from, entry.to, entry.cycle]), [
        [0, 1, 0], [0, 1, 1], [0, 0.5, 2]
    ]);
    assert.deepEqual(looped.segments.map((entry) => entry.includeStart), [true, true, true]);

    const reversed = advancePlaybackClock({
        time: 0.25, direction: -1, cycle: 0, playing: true, started: true
    }, 0.5, 1, { mode: 'ping-pong', speed: 1 });
    assert.equal(reversed.time, 0.25);
    assert.equal(reversed.direction, 1);
    assert.equal(reversed.cycle, 1);
    assert.deepEqual(reversed.segments.map((entry) => [entry.from, entry.to]), [
        [0.25, 0], [0, 0.25]
    ]);

    const resumed = advancePlaybackClock({
        time: 0, direction: 1, cycle: 0, playing: true, started: false
    }, 1000.25, 1, { mode: 'loop', speed: 1 });
    assert.equal(resumed.time, 0.25);
    assert.equal(resumed.cycle, 1000);
    assert.equal(resumed.segments.length, 64, 'event segments remain bounded');
    assert.ok(resumed.truncatedSegments > 0, 'omitted crossings are explicit diagnostics input');

    const resumedPingPong = advancePlaybackClock({
        time: 0, direction: 1, cycle: 0, playing: true, started: false
    }, 1001.25, 1, { mode: 'ping-pong', speed: 1 });
    assert.equal(resumedPingPong.time, 0.75);
    assert.equal(resumedPingPong.direction, -1);
    assert.equal(resumedPingPong.cycle, 1001);
});

test('clip validation rejects mismatched binding and key value types', () => {
    const invalid = clip();
    invalid.tracks[0].binding.valueType = 'vector3';
    const errors = validateAnimationClip(invalid);
    assert.equal(errors.some((entry) => entry.code === 'binding-type-mismatch'), true);
});

test('versioned source and timeline assets round-trip through saved JSON deterministically', () => {
    const authored = {
        sourceAssets: normalizeAnimationSourceLibrary({
            version: ANIMATION_SOURCE_LIBRARY_VERSION,
            clips: [clip()],
            timelines: []
        }),
        timelineAsset: normalizeTimelineAsset(timeline())
    };
    const reloaded = JSON.parse(JSON.stringify(authored));
    assert.deepEqual(normalizeAnimationSourceLibrary(reloaded.sourceAssets), authored.sourceAssets);
    assert.deepEqual(normalizeTimelineAsset(reloaded.timelineAsset), authored.timelineAsset);
    assert.equal(Object.hasOwn(reloaded, 'playhead'), false,
        'transient playback state is not part of the authored save record');
});

test('timeline action cues are JSON-serialized and bounded before runtime dispatch', () => {
    const actions = Array.from({ length: ANIMATION_LIMITS.maxActionsPerCue + 5 }, (_, index) => ({
        type: 'emit-message',
        target: { kind: 'object', objectId: 'self' },
        message: `cue-${index}`,
        payload: { index }
    }));
    const authored = timeline({
        tracks: [{
            id: 'bounded-actions', kind: 'action', start: 0.25,
            actions, payload: { nested: ['safe'] },
            muted: false, solo: false, priority: 0
        }]
    });
    const validation = validateTimelineAsset(authored);
    assert.equal(validation.some((entry) => entry.code === 'cue-action-budget'), true);

    const normalized = normalizeTimelineAsset(authored);
    assert.equal(normalized.tracks[0].actions.length, ANIMATION_LIMITS.maxActionsPerCue);
    assert.deepEqual(normalized, JSON.parse(JSON.stringify(normalized)),
        'normalized action cues contain only serialized JSON values');
    actions[0].payload.index = 999;
    assert.equal(normalized.tracks[0].actions[0].payload.index, 0,
        'normalized cues do not retain authored object references');

    const cyclicPayload = {};
    cyclicPayload.self = cyclicPayload;
    const invalidPayload = timeline({
        tracks: [{
            id: 'cyclic-marker', kind: 'marker', start: 0.25,
            name: 'cyclic', payload: cyclicPayload,
            muted: false, solo: false, priority: 0
        }]
    });
    assert.equal(validateTimelineAsset(invalidPayload).some((entry) =>
        entry.code === 'non-serializable-cue'), true);
});

test('timeline evaluation combines clips, camera cuts, cues, markers, and bounded nesting', () => {
    const child = {
        id: 'child', version: 1, name: 'Child', duration: 1,
        tracks: [{
            id: 'child-marker', kind: 'marker', start: 0.2, name: 'nested',
            muted: false, solo: false, priority: 0
        }]
    };
    const sourceLibrary = {
        version: ANIMATION_SOURCE_LIBRARY_VERSION,
        clips: [clip()],
        timelines: [child]
    };
    const main = timeline({ tracks: [
        timeline().tracks[0],
        {
            id: 'shot', kind: 'camera', start: 0, duration: 1,
            cameraId: 'shot-camera', blendSeconds: 0.25,
            muted: false, solo: false, priority: 3
        },
        {
            id: 'model', kind: 'model-animation', start: 0.25, duration: 1,
            target: {
                kind: 'component', scope: 'space', state: 'resolved',
                objectId: 'model-object', componentId: 'model-animation'
            },
            action: 'play', clip: 'Walk', speed: 1, fadeSeconds: 0.2,
            muted: false, solo: false, priority: 4
        },
        {
            id: 'marker', kind: 'marker', start: 0.5, name: 'half',
            payload: { half: true }, muted: false, solo: false, priority: 5
        },
        {
            id: 'nested', kind: 'timeline', start: 1, duration: 1,
            timelineId: 'child', offset: 0, speed: 1, weight: 1,
            blend: 'override', loop: false, muted: false, solo: false, priority: 6
        }
    ] });
    assert.deepEqual(validateAnimationSourceLibrary(sourceLibrary), []);
    assert.deepEqual(validateTimelineAsset(main, {
        clips: sourceLibrary.clips,
        timelines: sourceLibrary.timelines
    }), []);

    const preparedLibrary = normalizeAnimationSourceLibrary(sourceLibrary);
    const first = evaluateTimeline(normalizeTimelineAsset(main), {
        clips: new Map(preparedLibrary.clips.map((entry) => [entry.id, entry])),
        timelines: new Map(preparedLibrary.timelines.map((entry) => [entry.id, entry]))
    }, 0.5, {
        prepared: true,
        segments: [{ from: 0, to: 0.5, direction: 1, cycle: 0, includeStart: true }]
    });
    assert.equal(first.contributions[0].value, 5);
    assert.equal(first.camera.cameraId, 'shot-camera');
    assert.deepEqual(first.cues.map((cue) => cue.kind), ['model-animation', 'marker']);

    const nested = evaluateTimeline(normalizeTimelineAsset(main), {
        clips: new Map(preparedLibrary.clips.map((entry) => [entry.id, entry])),
        timelines: new Map(preparedLibrary.timelines.map((entry) => [entry.id, entry]))
    }, 1.2, {
        prepared: true,
        segments: [{ from: 0.9, to: 1.2, direction: 1, cycle: 0, includeStart: false }]
    });
    assert.equal(nested.cues.some((cue) => cue.name === 'nested'), true);
});

test('looped clip and nested-timeline cue segments split across local wraps', () => {
    const loopClip = clip({
        duration: 1,
        tracks: [],
        events: [{
            id: 'after-wrap', time: 0.05, name: 'clip-after-wrap',
            payload: null, actions: []
        }, {
            id: 'before-wrap', time: 0.95, name: 'clip-before-wrap',
            payload: null, actions: []
        }]
    });
    const child = {
        id: 'loop-child', version: TIMELINE_ASSET_VERSION, name: 'Loop child', duration: 1,
        tracks: [{
            id: 'child-after-wrap', kind: 'marker', start: 0.05,
            name: 'nested-after-wrap', muted: false, solo: false, priority: 0
        }, {
            id: 'child-before-wrap', kind: 'marker', start: 0.95,
            name: 'nested-before-wrap', muted: false, solo: false, priority: 1
        }]
    };
    const source = normalizeAnimationSourceLibrary({
        version: ANIMATION_SOURCE_LIBRARY_VERSION,
        clips: [loopClip],
        timelines: [child]
    });
    const main = normalizeTimelineAsset(timeline({
        duration: 3,
        tracks: [
            {
                id: 'looped-clip', kind: 'clip', start: 0, duration: 3,
                clipId: 'move', offset: 0, speed: 1, weight: 1,
                blend: 'override', loop: true, muted: false, solo: false, priority: 0
            },
            {
                id: 'looped-child', kind: 'timeline', start: 0, duration: 3,
                timelineId: 'loop-child', offset: 0, speed: 1, weight: 1,
                blend: 'override', loop: true, muted: false, solo: false, priority: 1
            }
        ]
    }));
    const library = {
        clips: new Map(source.clips.map((entry) => [entry.id, entry])),
        timelines: new Map(source.timelines.map((entry) => [entry.id, entry]))
    };

    const once = evaluateTimeline(main, library, 1.1, {
        prepared: true,
        segments: [{ from: 0.9, to: 1.1, direction: 1, cycle: 0, includeStart: false }]
    });
    assert.equal(once.cues.filter((cue) => cue.name === 'clip-after-wrap').length, 1);
    assert.equal(once.cues.filter((cue) => cue.name === 'nested-after-wrap').length, 1);

    const multi = evaluateTimeline(main, library, 2.1, {
        prepared: true,
        segments: [{ from: 0.9, to: 2.1, direction: 1, cycle: 0, includeStart: false }]
    });
    const clipCues = multi.cues.filter((cue) => cue.name === 'clip-after-wrap');
    const nestedCues = multi.cues.filter((cue) => cue.name === 'nested-after-wrap');
    assert.equal(clipCues.length, 2);
    assert.equal(nestedCues.length, 2);
    assert.equal(new Set([...clipCues, ...nestedCues].map((cue) => cue.id)).size, 4,
        'each local loop produces a distinct cue identity');

    const reverse = evaluateTimeline(main, library, 0.9, {
        prepared: true,
        segments: [{ from: 1.1, to: 0.9, direction: -1, cycle: 3, includeStart: false }]
    });
    assert.equal(reverse.cues.filter((cue) => cue.name === 'clip-before-wrap').length, 1);
    assert.equal(reverse.cues.filter((cue) => cue.name === 'nested-before-wrap').length, 1);

    const finiteTracks = normalizeTimelineAsset(timeline({
        duration: 3,
        tracks: [
            {
                id: 'finite-clip', kind: 'clip', start: 0.5, duration: 1,
                clipId: 'move', offset: 0, speed: 1, weight: 1,
                blend: 'override', loop: false, muted: false, solo: false, priority: 0
            },
            {
                id: 'finite-child', kind: 'timeline', start: 0.5, duration: 1,
                timelineId: 'loop-child', offset: 0, speed: 1, weight: 1,
                blend: 'override', loop: false, muted: false, solo: false, priority: 1
            }
        ]
    }));
    const crossedWholeTrack = evaluateTimeline(finiteTracks, library, 2, {
        prepared: true,
        segments: [{ from: 0, to: 2, direction: 1, cycle: 0, includeStart: true }]
    });
    assert.equal(crossedWholeTrack.cues.filter(
        (cue) => cue.name === 'clip-after-wrap'
    ).length, 1, 'a frame ending after the clip still emits crossed clip events');
    assert.equal(crossedWholeTrack.cues.filter(
        (cue) => cue.name === 'nested-after-wrap'
    ).length, 1, 'a frame ending after the nested track still emits crossed cues');

    const crossedWholeTrackReverse = evaluateTimeline(finiteTracks, library, 0, {
        prepared: true,
        segments: [{ from: 2, to: 0, direction: -1, cycle: 4, includeStart: false }]
    });
    assert.equal(crossedWholeTrackReverse.cues.filter(
        (cue) => cue.name === 'clip-before-wrap'
    ).length, 1);
    assert.equal(crossedWholeTrackReverse.cues.filter(
        (cue) => cue.name === 'nested-before-wrap'
    ).length, 1);
});

function runtimeHarness(properties, {
    shared = false,
    authority = true,
    publishBaseline = async () => true,
    networkTime = () => 10_000,
    clockId = 'clock-timeline'
} = {}) {
    const navigation = new THREE.PerspectiveCamera();
    const director = new CameraDirector({ navigationCamera: navigation });
    director.setAutomaticConsent(true);
    const shot = new THREE.PerspectiveCamera();
    director.register(Symbol('shot'), {
        id: 'shot-camera', camera: shot, activationPolicy: 'timeline'
    });
    const applied = new Map();
    const cleared = [];
    const emitted = [];
    const invoked = [];
    const messages = [];
    const component = {
        id: 'timeline-component', type: 'timeline', version: 1,
        enabled: true, properties
    };
    const animationBindings = {
        applyAnimationContributions(owner, contributions, options) {
            applied.set(owner, { contributions: structuredClone(contributions), options });
            return { applied: contributions.length, diagnostics: [] };
        },
        clearAnimationContributions(owner) {
            cleared.push(owner);
            applied.delete(owner);
            return true;
        },
        captureAnimationBindings(bindings) {
            return new Map(bindings.map((entry, index) => [animationBindingKey(entry), 100 + index]));
        }
    };
    const manager = {
        animationBindings,
        invokeComponentAction(componentId, action, args) {
            invoked.push({ componentId, action, args });
            return true;
        },
        executeTriggerAction(_host, action) {
            invoked.push({ action });
            return true;
        },
        emitMessage(_target, name, payload) {
            messages.push({ name, payload });
            return true;
        },
        module: { api: {} }
    };
    const context = {
        component,
        target: { kind: 'object', id: 'timeline-object' },
        host: { target: { kind: 'object', id: 'timeline-object' } },
        manager,
        grid: {
            modules: {
                get: (id) => {
                    if (id === 'core.scene') return { cameraDirector: director };
                    if (shared && id === 'core.spaces') {
                        return { api: { getContext: () => ({ type: 'personal' }) } };
                    }
                    if (shared && id === 'core.network') {
                        return { api: {
                            getNetworkTime: () => networkTime(),
                            getClockDiagnostics: () => ({ synchronized: true, clockId })
                        } };
                    }
                    return null;
                },
                emit: (name, payload) => emitted.push({ name, payload })
            }
        },
        getComponent: () => component,
        setStatus() {}
    };
    if (shared) {
        context.replication = {
            isEnabled: () => true,
            isShared: () => true,
            isAuthority: () => authority,
            publishBaseline
        };
    }
    return {
        runtime: new TimelineComponentRuntime(context),
        component, director, navigation, shot, applied, cleared, emitted, invoked, messages
    };
}

test('timeline runtime preview is owner-scoped, reversible, cue-free, and non-persistent', async () => {
    const properties = {
        sourceAssets: {
            version: 1,
            clips: [clip()],
            timelines: []
        },
        timelineAsset: timeline({ tracks: [
            timeline().tracks[0],
            {
                id: 'shot', kind: 'camera', start: 0, duration: 2,
                cameraId: 'shot-camera', blendSeconds: 0,
                muted: false, solo: false, priority: 2
            },
            {
                id: 'marker', kind: 'marker', start: 0.5, name: 'half',
                payload: { half: true }, muted: false, solo: false, priority: 3
            }
        ] }),
        autoplay: false,
        loopMode: 'once',
        speed: 1,
        clock: 'scaled',
        replicateClock: false
    };
    const harness = runtimeHarness(properties);
    const authoredBefore = structuredClone(harness.component.properties);
    harness.runtime.start();

    assert.equal(harness.runtime.beginPreview({ seconds: 0.5 }), true);
    assert.equal(harness.director.getActiveCamera(), harness.shot);
    assert.equal(harness.applied.size, 1);
    assert.equal(harness.emitted.length, 0, 'scrubbing does not dispatch timeline cues');
    assert.deepEqual(harness.component.properties, authoredBefore,
        'preview does not mutate authored component data');

    assert.equal(harness.runtime.endPreview(), true);
    assert.equal(harness.director.getActiveCamera(), harness.navigation);
    assert.equal(harness.applied.size, 0, 'ending preview clears only its presentation lease');
    assert.ok(harness.cleared.length >= 1);

    harness.runtime.play();
    harness.runtime.updateFrame(0.5, { acceptedRealDelta: 0.5 });
    harness.runtime.presentFrame(0.5);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(harness.emitted.some((entry) =>
        entry.name === 'component:timeline-marker'), true);
    assert.equal(harness.messages.some((entry) => entry.name === 'timeline-marker'), true);
    assert.equal(harness.runtime.getEditorState().timeline.currentTime, 0.5);
    assert.deepEqual(harness.component.properties, authoredBefore,
        'runtime playback remains transient');

    harness.runtime.destroy();
    assert.equal(harness.director.getActiveCamera(), harness.navigation);
});

test('timeline recording returns one authored patch and never writes during sampling', async () => {
    const properties = {
        sourceAssets: { version: 1, clips: [clip()], timelines: [] },
        timelineAsset: timeline(),
        autoplay: false, loopMode: 'once', speed: 1, clock: 'scaled', replicateClock: false
    };
    const harness = runtimeHarness(properties);
    const before = structuredClone(harness.component.properties.sourceAssets);
    harness.runtime.start();
    harness.runtime.seek({ seconds: 0.75 });
    assert.equal(harness.runtime.startRecord({ rateHz: 10 }), true,
        'the bounded UI defaults recording to the first source clip');
    harness.runtime.presentFrame(0.1);
    const patch = await harness.runtime.stopRecord({ commit: false });
    assert.equal(patch.property, 'sourceAssets');
    const recorded = patch.value.clips[0].tracks[0].keys
        .find((key) => Math.abs(key.time - 0.75) < 1e-9);
    assert.equal(recorded.value, 100);
    assert.deepEqual(harness.component.properties.sourceAssets, before,
        'recording draft does not mutate or persist the source library');

    const keyPatch = await harness.runtime.recordKeyframe({
        seconds: 1.25, commit: false
    });
    assert.equal(keyPatch.value.clips[0].tracks[0].keys
        .some((key) => Math.abs(key.time - 1.25) < 1e-9), true);
    harness.runtime.destroy();

    const definition = createTimelineComponentDefinition();
    assert.equal(definition.replication.runtime.mode, 'authoritative-state');
    assert.deepEqual(definition.targets, ['object', 'space']);
    assert.equal(definition.propertySchema.sourceAssets.editor, 'animation-targets');
    assert.equal(definition.propertySchema.timelineAsset.editor, 'animation-targets');
    assert.equal(definition.runtimeControls.some((entry) =>
        entry.type === 'time-progress' && entry.action === 'seek-preview'), true);
    assert.equal(definition.runtimeControls.some((entry) =>
        entry.action === 'stop-record' && entry.requiresWrite === true), true);
});

test('timeline cue playback covers model, audio, actions, markers, replay, and reverse', async () => {
    const cueTarget = {
        kind: 'component', scope: 'space', state: 'resolved',
        objectId: 'target-object', componentId: 'target-component'
    };
    const properties = {
        sourceAssets: { version: 1, clips: [], timelines: [] },
        timelineAsset: timeline({
            duration: 1,
            tracks: [
                {
                    id: 'model', kind: 'model-animation', start: 0.25, duration: 0.5,
                    target: cueTarget, action: 'play', clip: 'Walk', speed: 1,
                    fadeSeconds: 0.1, muted: false, solo: false, priority: 0
                },
                {
                    id: 'audio', kind: 'audio', start: 0.25, duration: 0.5,
                    target: cueTarget, action: 'play', offset: 0.1,
                    muted: false, solo: false, priority: 1
                },
                {
                    id: 'action', kind: 'action', start: 0.25,
                    actions: [{ type: 'test-action' }],
                    muted: false, solo: false, priority: 2
                },
                {
                    id: 'marker', kind: 'marker', start: 0.25, name: 'quarter',
                    muted: false, solo: false, priority: 3
                }
            ]
        }),
        autoplay: false, loopMode: 'once', speed: 1, clock: 'scaled', replicateClock: false
    };
    const harness = runtimeHarness(properties);
    harness.runtime.start();

    const playAcrossCue = async () => {
        harness.runtime.play();
        harness.runtime.updateFrame(0.5);
        harness.runtime.presentFrame(0.5);
        await new Promise((resolve) => setImmediate(resolve));
    };
    await playAcrossCue();
    assert.deepEqual(
        harness.invoked.map((entry) => entry.componentId || entry.action?.type),
        ['target-component', 'target-component', 'test-action']
    );
    assert.equal(harness.emitted.filter((entry) =>
        entry.name === 'component:timeline-marker').length, 1);

    harness.runtime.stop();
    await playAcrossCue();
    assert.equal(harness.invoked.length, 6, 'a new playback run dispatches its cues again');
    assert.equal(harness.emitted.filter((entry) =>
        entry.name === 'component:timeline-marker').length, 2);

    harness.runtime.stop();
    assert.equal(harness.runtime.reverse(), true);
    assert.equal(harness.runtime.getEditorState().timeline.currentTime, 1,
        'reverse from the start begins at the opposite deterministic boundary');
    harness.runtime.updateFrame(0.8);
    harness.runtime.presentFrame(0.8);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(harness.emitted.filter((entry) =>
        entry.name === 'component:timeline-marker').length, 3,
        'reverse crossings dispatch their own marker event');
    harness.runtime.destroy();
});

test('replicated timeline clock rejects stale consumed samples and versions handoffs', () => {
    const properties = {
        sourceAssets: { version: 1, clips: [], timelines: [] },
        timelineAsset: timeline({ tracks: [] }),
        autoplay: false, loopMode: 'loop', speed: 1,
        clock: 'replicated', replicateClock: true
    };
    const harness = runtimeHarness(properties);
    harness.runtime.start();
    assert.equal(harness.runtime.applyReplicatedClock({
        stateVersion: TIMELINE_CLOCK_STATE_VERSION,
        sessionId: 'authority-a', revision: 1, tick: 10, time: 0.75
    }), true);
    harness.runtime.updateFrame(0);
    assert.equal(harness.runtime.getEditorState().timeline.currentTime, 0.75);
    assert.equal(harness.runtime.applyReplicatedClock({
        sessionId: 'authority-a', revision: 1, tick: 9, time: 0.25
    }), false, 'a stale sample stays rejected after the newer sample was consumed');
    assert.equal(harness.runtime.applyReplicatedClock({
        sessionId: 'authority-b', revision: 1, tick: 11, time: 0.25
    }), false, 'same-revision authority changes are ambiguous and fail closed');
    assert.equal(harness.runtime.applyReplicatedClock({
        sessionId: 'authority-b', revision: 2, tick: 0, time: 1.25
    }), true, 'a higher revision can transfer clock authority and reset its tick');
    harness.runtime.updateFrame(0);
    assert.equal(harness.runtime.getEditorState().timeline.currentTime, 1.25);
    assert.equal(harness.runtime.applyReplicatedClock({
        stateVersion: 99, sessionId: 'authority-b', revision: 3, tick: 0, time: 2
    }), false);
    harness.runtime.destroy();
});

test('replicated timeline seek updates playback behind a private preview and rejects malformed args', () => {
    const properties = {
        sourceAssets: { version: 1, clips: [clip()], timelines: [] },
        timelineAsset: timeline({ tracks: [] }),
        autoplay: false, loopMode: 'loop', speed: 1,
        clock: 'replicated', replicateClock: true
    };
    const harness = runtimeHarness(properties);
    harness.runtime.start();
    assert.equal(harness.runtime.beginPreview({ seconds: 0.5 }), true);
    assert.equal(harness.runtime.previewTime, 0.5);

    assert.equal(harness.runtime.executeReplicatedCommand('seek', { seconds: 2 }), true);
    assert.equal(harness.runtime.playhead, 2,
        'authority seek updates shared playback even while this user privately previews');
    assert.equal(harness.runtime.previewTime, 0.5,
        'a remote transport command never hijacks the private preview playhead');
    assert.equal(harness.runtime.endPreview(), true);
    assert.equal(harness.runtime.previewTime, 2,
        'ending preview reveals the updated shared transport position');

    for (const args of [null, [], '2', { seconds: 'not-a-number' }]) {
        assert.equal(harness.runtime.validateReplicatedCommand('seek', args), false);
        assert.equal(harness.runtime.executeReplicatedCommand('seek', args), false);
    }
    assert.equal(harness.runtime.validateReplicatedCommand('play', null), false);
    assert.equal(harness.runtime.validateReplicatedCommand('reverse', []), false);
    assert.equal(harness.runtime.playhead, 2);
    harness.runtime.destroy();
});

test('shared timeline advances by monotonic wall time rather than a stalled frame delta', async (t) => {
    let monotonic = 1_000;
    t.mock.method(globalThis.performance, 'now', () => monotonic);
    const properties = {
        sourceAssets: { version: 1, clips: [], timelines: [] },
        timelineAsset: timeline({ duration: 3, tracks: [] }),
        autoplay: true, loopMode: 'loop', speed: 1,
        clock: 'replicated', replicateClock: true
    };
    const harness = runtimeHarness(properties, { shared: true });
    harness.runtime.start();
    await harness.runtime.onReplicationRegistered();

    harness.runtime.updateFrame(999);
    assert.equal(harness.runtime.playhead, 0,
        'a synthetic scheduler delta cannot jump synchronized playback');
    monotonic += 400;
    harness.runtime.updateFrame(0);
    assert.ok(Math.abs(harness.runtime.playhead - 0.4) < 1e-9);
    harness.runtime.destroy();
});
