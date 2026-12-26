// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';

import audioModule from '../src/modules/core/audio/index.js';
import { AudioManager } from '../src/modules/core/audio/AudioManager.js';
import { AudioEnvironment, AudioMixer } from '../src/modules/core/audio/AudioMixer.js';
import { createSharedPlaybackState } from '../src/modules/core/components/SharedPlaybackReplication.js';
import { AudioSourceComponentRuntime } from '../src/modules/core/components/builtins/AudioSourceComponent.js';

function flushAsyncWork() {
    return new Promise((resolve) => setImmediate(resolve));
}

function sharedAudioHarness(propertyOverrides = {}) {
    let networkTime = 10_000;
    const component = {
        id: 'shared-audio-source',
        properties: {
            asset: { hash: 'a'.repeat(64), name: 'audio.ogg', mimeType: 'audio/ogg' },
            syncPlayback: true,
            loop: false,
            volume: 1,
            fadeIn: 1,
            fadeOut: 1,
            spatial: false,
            ...propertyOverrides
        }
    };
    const context = {
        target: { kind: 'space', id: '1' },
        getComponent: () => component,
        setStatus() {},
        replication: {
            isEnabled: () => true,
            isShared: () => true,
            isAuthority: () => false
        },
        grid: { modules: { get(id) {
            if (id === 'core.spaces') {
                return { api: { getContext: () => ({ type: 'visiting' }) } };
            }
            if (id === 'core.network') {
                return { api: {
                    getNetworkTime: () => networkTime,
                    getClockDiagnostics: () => ({
                        synchronized: true,
                        clockId: 'clock-audio'
                    })
                } };
            }
            return null;
        } } }
    };
    return {
        component,
        context,
        setNetworkTime(value) { networkTime = value; }
    };
}

function audioState({
    status = 'playing',
    playing = status === 'playing',
    time = 2,
    transportRevision = 1
} = {}) {
    return createSharedPlaybackState({
        enabled: true,
        time,
        playing,
        direction: 1,
        rate: 1,
        cycle: 0,
        transportRevision,
        sampledAt: 10_000,
        clockSynchronized: true,
        clockId: 'clock-audio',
        phaseAge: 0,
        status
    });
}

class MockParam {
    constructor(context, value = 0) {
        this.context = context;
        this.value = value;
        this.events = [];
    }

    cancelScheduledValues(time) {
        this.events.push(['cancel', time]);
    }

    setValueAtTime(value, time) {
        this.value = value;
        this.events.push(['set', value, time]);
    }

    linearRampToValueAtTime(value, time) {
        this.value = value;
        this.events.push(['ramp', value, time]);
    }
}

class MockNode {
    constructor(context, type) {
        this.context = context;
        this.type = type;
        this.connections = [];
        this.disconnects = 0;
    }

    connect(target) {
        this.connections.push(target);
        return target;
    }

    disconnect() {
        this.disconnects++;
        this.connections = [];
    }
}

function createAudioContext() {
    const context = {
        currentTime: 4,
        sampleRate: 32,
        createGain() {
            const node = new MockNode(context, 'gain');
            node.gain = new MockParam(context, 1);
            return node;
        },
        createAnalyser() {
            const node = new MockNode(context, 'analyser');
            node.fftSize = 256;
            node.getFloatTimeDomainData = (values) => values.fill(0);
            return node;
        },
        createBiquadFilter() {
            const node = new MockNode(context, 'filter');
            node.frequency = new MockParam(context, 20000);
            node.Q = new MockParam(context, 1);
            return node;
        },
        createDynamicsCompressor() {
            const node = new MockNode(context, 'compressor');
            for (const name of ['threshold', 'knee', 'ratio', 'attack', 'release']) {
                node[name] = new MockParam(context, 0);
            }
            return node;
        },
        createConvolver() {
            return new MockNode(context, 'convolver');
        },
        createBuffer(channels, length) {
            const data = Array.from({ length: channels }, () => new Float32Array(length));
            return {
                numberOfChannels: channels,
                getChannelData: (channel) => data[channel]
            };
        }
    };
    context.destination = new MockNode(context, 'destination');
    return context;
}

function diagnosticsSource(mixer, sourceId) {
    return mixer.getDiagnostics().sources.find((source) => source.id === sourceId);
}

test('AudioMixer restores desired buses after removal and re-registration', () => {
    const mixer = new AudioMixer();
    const source = mixer.registerSource({ id: 'source', bus: 'effects' });
    assert.deepEqual(diagnosticsSource(mixer, 'source'), {
        id: 'source',
        bus: 'master',
        requestedBus: 'effects',
        priority: 0,
        requested: true,
        audible: true,
        scheduledAt: null,
        environmentalGain: 1,
        lowpass: 24000,
        reverb: 0,
        spatial: true
    });

    const effects = mixer.registerBus({ id: 'effects', voiceLimit: 4 });
    assert.equal(diagnosticsSource(mixer, 'source').bus, 'effects');
    effects.destroy();
    assert.equal(diagnosticsSource(mixer, 'source').bus, 'master');
    assert.equal(diagnosticsSource(mixer, 'source').requestedBus, 'effects');
    mixer.registerBus({ id: 'effects', voiceLimit: 4 });
    assert.equal(diagnosticsSource(mixer, 'source').bus, 'effects');

    source.destroy();
    mixer.destroy();
});

test('AudioManager reset clears authored mixer state without losing accessibility policy', () => {
    const emitted = [];
    const manager = Object.assign(Object.create(AudioManager.prototype), {
        grid: { modules: { get: () => null, emit: (name, value) => emitted.push([name, value]) } },
        listener: { parent: null },
        mixer: new AudioMixer(),
        environment: new AudioEnvironment({ settings: { dynamicRange: 'night' } }),
        mixerOwner: null,
        mixerBusHandles: [],
        defaultVoiceLimit: 64,
        listenerPolicy: 'local-navigation-camera',
        spatialPolicyListeners: new Set(),
        setup() {}
    });
    manager.mixer.setDynamicRange('night');
    const source = manager.mixer.registerSource({ id: 'effect', bus: 'effects' });
    const owner = Symbol('owner');
    manager.applyConfiguration(owner, {
        buses: [
            {
                id: 'master', gain: 0.25, mute: true, solo: true, voiceLimit: 1,
                filter: { type: 'lowpass', frequency: 900, q: 3 },
                sends: [{ bus: 'effects', gain: 0.5 }]
            },
            { id: 'effects', gain: 0.5, voiceLimit: 1 }
        ],
        snapshots: [{ id: 'quiet', values: { master: { gain: 0.1 } } }],
        voiceLimit: 1,
        listenerPolicy: 'non-spatial'
    });
    assert.equal(manager.mixer.buses.get('master').filterConfig.type, 'lowpass');
    assert.equal(manager.mixer.snapshots.size, 1);
    assert.equal(manager.mixer.limits.maxVoices, 1);
    assert.equal(diagnosticsSource(manager.mixer, 'effect').bus, 'effects');

    manager.applyConfiguration(owner, {
        buses: [{ id: 'effects', voiceLimit: 80 }],
        voiceLimit: 100,
        listenerPolicy: 'non-spatial'
    });
    assert.equal(manager.mixer.buses.get('effects').voiceLimit, 80,
        'bus limits are normalized against the new global limit, not the prior one');
    assert.equal(manager.mixer.buses.get('master').gain, 1,
        'omitting a prior master override restores the baseline on reconfiguration');
    assert.equal(manager.mixer.buses.get('master').mute, false);

    assert.equal(manager.resetConfiguration(owner), true);
    const master = manager.mixer.buses.get('master');
    assert.deepEqual({
        parent: master.parent,
        gain: master.gain,
        mute: master.mute,
        solo: master.solo,
        voiceLimit: master.voiceLimit,
        filter: master.filterConfig,
        sends: master.sends
    }, {
        parent: '',
        gain: 1,
        mute: false,
        solo: false,
        voiceLimit: 64,
        filter: { type: 'none', frequency: 20000, q: 1 },
        sends: []
    });
    assert.equal(manager.mixer.buses.size, 1);
    assert.equal(manager.mixer.snapshots.size, 0);
    assert.equal(manager.mixer.limits.maxVoices, 64);
    assert.equal(manager.mixer.dynamicRange, 'night');
    assert.equal(manager.listenerPolicy, 'local-navigation-camera');
    assert.equal(diagnosticsSource(manager.mixer, 'effect').bus, 'master');
    assert.equal(diagnosticsSource(manager.mixer, 'effect').requestedBus, 'effects');
    assert.equal(emitted.some(([name]) => name === 'audio:spatial-policy-changed'), true);

    manager.applyConfiguration(owner, { buses: [{ id: 'effects' }], voiceLimit: 64 });
    assert.equal(diagnosticsSource(manager.mixer, 'effect').bus, 'effects');
    source.destroy();
    manager._clearMixerConfiguration();
    manager.environment.destroy();
    manager.mixer.destroy();
});

test('AudioManager rebinds its listener after a navigation-camera swap', () => {
    const listener = { parent: null };
    const camera = (id) => ({
        id,
        add(child) {
            child.parent?.remove?.(child);
            child.parent = this;
        },
        remove(child) {
            if (child.parent === this) child.parent = null;
        }
    });
    const spatial = camera('spatial');
    const flatland = camera('flatland');
    let navigation = spatial;
    const manager = Object.assign(Object.create(AudioManager.prototype), {
        grid: { modules: { get: () => ({
            api: { getNavigationCamera: () => navigation }
        }) } },
        listener,
        listenerPolicy: 'local-navigation-camera',
        isSpatialAudioEnabled: () => true
    });

    manager.setup();
    assert.equal(listener.parent, spatial);
    navigation = flatland;
    manager.setup();
    assert.equal(listener.parent, flatland);
});

test('AudioMixer wires reverb sends and applies dynamic-range compression', () => {
    const context = createAudioContext();
    const mixer = new AudioMixer({ context, destination: context.destination });
    const sourceNode = new MockNode(context, 'source');
    const source = mixer.registerSource({ id: 'reverb-source', node: sourceNode });
    source.setEnvironment({ reverb: 0.65, lowpass: 1800, gain: 0.8, smoothing: 0.2 });

    const record = mixer.sources.get('reverb-source');
    assert.equal(record.reverbSend.gain.value, 0.65);
    assert.equal(record.filter.frequency.value, 1800);
    assert.ok(record.reverbSend.connections.includes(mixer.reverbInput));
    assert.ok(mixer.reverbOutput.connections.includes(mixer.buses.get('master').input));
    assert.ok(mixer.compressor.connections.includes(context.destination));

    assert.equal(mixer.setDynamicRange('night'), 'night');
    assert.equal(mixer.compressor.threshold.value, -28);
    assert.equal(mixer.compressor.ratio.value, 10);
    assert.equal(mixer.setDynamicRange('invalid'), 'full');
    assert.equal(mixer.compressor.ratio.value, 1);
    source.destroy();
    mixer.destroy();
});

test('AudioMixer owns delayed-start and fade-out timers through teardown', () => {
    let nextTimer = 0;
    const timers = new Map();
    const mixer = new AudioMixer({
        now: () => 10,
        setTimer(callback) {
            const timer = ++nextTimer;
            timers.set(timer, callback);
            return timer;
        },
        clearTimer(timer) {
            timers.delete(timer);
        }
    });
    let plays = 0;
    let pauses = 0;
    const delayed = mixer.registerSource({
        id: 'delayed',
        active: false,
        transport: {
            play: () => { plays++; },
            pause: () => { pauses++; }
        }
    });
    delayed.start({ delay: 2 });
    const delayedCallback = [...timers.values()][0];
    assert.equal(timers.size, 1);
    delayed.destroy();
    assert.equal(timers.size, 0);
    delayedCallback();
    assert.equal(plays, 0, 'a cleared delayed start stays inert even if a stale callback is invoked');

    let stopped = 0;
    const fading = mixer.registerSource({
        id: 'fading',
        transport: { pause: () => { pauses++; } }
    });
    fading.stop({ fade: 3, onStopped: () => { stopped++; } });
    assert.equal(diagnosticsSource(mixer, 'fading').requested, true);
    assert.equal(timers.size, 1);
    const fadeCallback = [...timers.values()][0];
    fadeCallback();
    assert.equal(diagnosticsSource(mixer, 'fading').requested, false);
    assert.equal(pauses, 2, 'teardown pause plus completed fade pause are both deterministic');
    assert.equal(stopped, 1);

    fading.destroy();
    mixer.destroy();
});

test('AudioEnvironment normalizes accessibility settings and bypasses spatial work', async () => {
    let queries = 0;
    const environment = new AudioEnvironment({
        query: () => { queries++; return [{}]; }
    });
    assert.deepEqual(environment.setSettings({
        spatial: 'false',
        occlusion: 0,
        reverb: false,
        dynamicRange: 'extreme',
        unknown: true
    }), {
        spatial: true,
        occlusion: true,
        reverb: false,
        dynamicRange: 'full'
    });
    assert.deepEqual(environment.setSettings({
        spatial: false,
        occlusion: false,
        reverb: true,
        dynamicRange: 'reduced'
    }), {
        spatial: false,
        occlusion: false,
        reverb: true,
        dynamicRange: 'reduced'
    });
    environment.registerZone({ id: 'room', radius: 10, gain: 0.2, lowpass: 400, reverb: 1 });
    const applied = [];
    await environment.evaluate([{
        id: 'source',
        spatial: true,
        position: { x: 0, y: 0, z: 0 },
        handle: { setEnvironment: (value) => applied.push(value) }
    }], { x: 0, y: 0, z: 0 });
    assert.equal(queries, 0);
    assert.deepEqual(applied[0], {
        gain: 1,
        lowpass: 24000,
        reverb: 0,
        spatial: false,
        smoothing: 0.08
    });
});

test('Audio Source rebuilds positional media when local spatial policy changes', async () => {
    let spatialEnabled = true;
    let policyListener = null;
    let disposed = 0;
    let resumed = 0;
    const component = {
        id: 'audio-source',
        properties: { spatial: true, showVolume: false }
    };
    const replacement = {
        spatial: false,
        element: { currentTime: 0, paused: true, ended: false }
    };
    const runtime = new AudioSourceComponentRuntime({
        target: { kind: 'object', id: 'host' },
        getComponent: () => component,
        grid: { modules: { get: (id) => id === 'core.audio' ? { api: {
            isSpatialAudioEnabled: () => spatialEnabled,
            onSpatialPolicyChanged(listener) {
                policyListener = listener;
                return () => { policyListener = null; };
            }
        } } : null } },
        setStatus() {}
    });
    runtime.media = {
        spatial: true,
        element: { currentTime: 12.5, paused: false, ended: false }
    };
    runtime._disposeMedia = async () => {
        disposed++;
        runtime.media = null;
    };
    runtime._ensureMedia = async () => {
        runtime.media = replacement;
        return replacement;
    };
    runtime._beginPlayback = async () => { resumed++; return true; };
    runtime._bindSpatialPolicy();
    assert.equal(runtime._shouldUseSpatialAudio(), true);
    spatialEnabled = false;
    await policyListener({ enabled: false });
    assert.equal(runtime._shouldUseSpatialAudio(), false);
    assert.equal(disposed, 1);
    assert.equal(runtime.media.spatial, false);
    assert.equal(runtime.media.element.currentTime, 12.5);
    assert.equal(resumed, 1);
    runtime.spatialPolicyDisposer?.();
});

test('an Audio Source without a file accepts edits instead of trying to play', async () => {
    const component = { id: 'audio-source', properties: { asset: null, autoplay: true, volume: 1 } };
    const statuses = [];
    const runtime = new AudioSourceComponentRuntime({
        target: { kind: 'object', id: 'host' },
        getComponent: () => component,
        grid: { modules: { get: () => null } },
        setStatus: (state) => statuses.push(state)
    });
    let disposed = 0;
    runtime._disposeMedia = async () => { disposed++; };
    runtime.play = async () => { throw new Error('nothing to play'); };
    const before = (properties) => JSON.stringify({ properties });
    await runtime.update(component, before({ asset: { hash: 'a' }, autoplay: true, volume: 1 }));
    assert.equal(disposed, 1, 'clearing the file releases the old sound');
    await runtime.update(component, before({ asset: null, autoplay: true, volume: 2 }));
    runtime.pendingReplicatedState = { enabled: true, status: 'stopped', playing: false };
    assert.equal(await runtime._applyPendingReplicatedState(), false);
    assert.deepEqual(statuses, ['ready', 'ready'], 'synchronized playback reports no error either');
});

test('Audio Source applies authored fade-out before pause or reset', () => {
    const component = { properties: { fadeOut: 1.75 } };
    const stops = [];
    let pauses = 0;
    const runtime = new AudioSourceComponentRuntime({
        getComponent: () => component
    });
    runtime.media = {
        element: {
            currentTime: 8,
            pause: () => { pauses++; }
        },
        mixerHandle: {
            stop: (options) => stops.push(options)
        }
    };

    assert.equal(runtime.pause(), true);
    assert.equal(stops[0].fade, 1.75);
    stops[0].onStopped();
    assert.equal(runtime.media.element.currentTime, 8);
    assert.equal(pauses, 0, 'the mixer owns the deferred transport pause');

    assert.equal(runtime.stop(), true);
    assert.equal(stops[1].fade, 1.75);
    stops[1].onStopped();
    assert.equal(runtime.media.element.currentTime, 0);
});

test('Audio Source applies each replicated transport edge once across repeated baselines', async () => {
    const harness = sharedAudioHarness();
    let starts = 0;
    const stops = [];
    const element = {
        currentTime: 0,
        duration: 20,
        readyState: 4,
        paused: true
    };
    const media = { element };
    const runtime = new AudioSourceComponentRuntime(harness.context);
    runtime.media = media;
    runtime._ensureMedia = async () => media;
    runtime._beginPlayback = async () => {
        starts++;
        element.paused = false;
        return true;
    };
    runtime._endPlayback = (options) => {
        stops.push({ ...options });
        element.paused = true;
        if (options.reset) element.currentTime = 0;
        return true;
    };

    const applyTwice = async (state) => {
        assert.equal(runtime.applyReplicatedState(state), true);
        await flushAsyncWork();
        assert.equal(runtime.applyReplicatedState({ ...state }), true);
        await flushAsyncWork();
    };
    await applyTwice(audioState({ status: 'playing', transportRevision: 1 }));
    assert.equal(starts, 1, 'a same-revision playing baseline does not restart fade-in');

    await applyTwice(audioState({
        status: 'paused', playing: false, time: 4, transportRevision: 2
    }));
    assert.equal(stops.length, 1, 'a same-revision paused baseline does not restart fade-out');
    assert.equal(stops[0].reset, false);

    await applyTwice(audioState({
        status: 'stopped', playing: false, time: 0, transportRevision: 3
    }));
    assert.equal(stops.length, 2, 'a same-revision stopped baseline does not restart reset fade');
    assert.equal(stops[1].reset, true);
});

test('Audio Source late-join hydration starts at current gain without replaying fade-in', async () => {
    const harness = sharedAudioHarness({ fadeIn: 10, volume: 0.65 });
    const updates = [];
    let starts = 0;
    let fades = 0;
    const element = {
        currentTime: 0,
        duration: 60,
        readyState: 4,
        paused: true,
        async play() { this.paused = false; },
        pause() { this.paused = true; }
    };
    const media = {
        element,
        mixerHandle: {
            update(options) { updates.push(options); },
            start() { starts++; },
            fadeTo() { fades++; }
        }
    };
    const runtime = new AudioSourceComponentRuntime(harness.context);
    runtime.media = media;
    runtime._ensureMedia = async () => media;

    assert.equal(runtime.applyReplicatedState(audioState({
        status: 'playing', time: 30, transportRevision: 7
    })), true);
    await flushAsyncWork();

    assert.equal(element.currentTime, 30);
    assert.equal(starts, 1);
    assert.equal(fades, 0, 'a hydration baseline does not restart a long local fade');
    assert.ok(updates.some((entry) => entry.gain === 0.65));
});

test('Audio Source play is envelope-idempotent while already running', async () => {
    const harness = sharedAudioHarness({ fadeIn: 5 });
    let plays = 0;
    let fades = 0;
    const element = {
        currentTime: 2,
        duration: 20,
        readyState: 4,
        paused: false,
        async play() { plays++; },
        pause() { this.paused = true; }
    };
    const media = {
        element,
        mixerHandle: {
            update() {},
            start() {},
            fadeTo() { fades++; }
        }
    };
    const runtime = new AudioSourceComponentRuntime(harness.context);
    runtime.media = media;
    runtime._ensureMedia = async () => media;
    runtime.desiredPlaybackState = 'playing';

    assert.equal(await runtime.play({ seconds: 6 }), true);
    assert.equal(element.currentTime, 6);
    assert.equal(plays, 0);
    assert.equal(fades, 0);
});

test('Audio Source paused fade keeps its logical anchor while native media is still moving', (t) => {
    let monotonic = 1_000;
    t.mock.method(globalThis.performance, 'now', () => monotonic);
    const harness = sharedAudioHarness({ fadeOut: 2 });
    const stops = [];
    const element = {
        currentTime: 8,
        duration: 20,
        paused: false,
        pause() { this.paused = true; }
    };
    const runtime = new AudioSourceComponentRuntime(harness.context);
    runtime.media = {
        element,
        mixerHandle: { stop: (options) => { stops.push(options); return true; } }
    };
    runtime.desiredPlaybackState = 'playing';
    runtime._setTransportAnchor(8, {
        now: 10_000, synchronized: true, id: 'clock-audio'
    });

    assert.equal(runtime.pause(), true);
    assert.equal(stops.length, 1);
    assert.equal(stops[0].fade, 2);
    element.currentTime = 9.5;
    monotonic += 1_500;
    harness.setNetworkTime(11_500);
    const state = runtime.captureReplicatedState();
    assert.equal(state.status, 'paused');
    assert.equal(state.playing, false);
    assert.equal(state.time, 8,
        'the fade tail cannot advance the paused logical transport anchor');
});

test('Audio Source rejects a stale asynchronous play completion after pause wins', async () => {
    const harness = sharedAudioHarness({ fadeIn: 1, fadeOut: 0 });
    let releasePlay;
    let transportPauses = 0;
    let starts = 0;
    let fades = 0;
    const element = {
        currentTime: 0,
        duration: 20,
        readyState: 4,
        paused: true,
        play() {
            return new Promise((resolve) => {
                releasePlay = () => {
                    this.paused = false;
                    resolve();
                };
            });
        },
        pause() {
            transportPauses++;
            this.paused = true;
        }
    };
    const mixerHandle = {
        update() {},
        start() { starts++; },
        fadeTo() { fades++; },
        stop() { return true; }
    };
    const media = { element, mixerHandle };
    const runtime = new AudioSourceComponentRuntime(harness.context);
    runtime.media = media;
    runtime._ensureMedia = async () => media;

    const pendingPlay = runtime.play();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(typeof releasePlay, 'function');
    assert.equal(runtime.pause(), true);
    releasePlay();
    assert.equal(await pendingPlay, true);

    assert.equal(runtime.desiredPlaybackState, 'paused');
    assert.equal(element.paused, true);
    assert.ok(transportPauses >= 1, 'the stale native play is actively returned to paused');
    assert.equal(starts, 0, 'stale play never acquires a mixer voice');
    assert.equal(fades, 0, 'stale play never starts a fade-in envelope');
});

test('Audio Source quiesces a stale replaced element even when the new transport is playing', async () => {
    const harness = sharedAudioHarness({ fadeIn: 0 });
    let releasePlay;
    let pauses = 0;
    const element = {
        paused: true,
        play() {
            return new Promise((resolve) => {
                releasePlay = () => {
                    this.paused = false;
                    resolve();
                };
            });
        },
        pause() { pauses++; this.paused = true; }
    };
    const staleMedia = { element };
    const runtime = new AudioSourceComponentRuntime(harness.context);
    runtime.media = staleMedia;
    runtime.desiredPlaybackState = 'playing';

    const pending = runtime._startPlayback(staleMedia, { generation: 0 });
    await Promise.resolve();
    runtime.media = { element: { paused: false } };
    releasePlay();

    assert.equal(await pending, false);
    assert.equal(element.paused, true);
    assert.equal(pauses, 1);
});

test('Audio Source releases its mixer voice when native media playback ends', () => {
    const stops = [];
    const runtime = new AudioSourceComponentRuntime({});
    const media = {
        element: { ended: true },
        mixerHandle: { stop: (options) => { stops.push(options); return true; } }
    };
    runtime.media = media;
    assert.equal(runtime._handleMediaEnded(media), true);
    assert.deepEqual(stops, [{ fade: 0 }]);
    assert.equal(runtime._handleMediaEnded({ ...media }), false,
        'a stale media element cannot stop the replacement voice');
    runtime.destroyed = true;
    assert.equal(runtime._handleMediaEnded(media), false);
});

test('AudioManager helper sounds clean mixer and scene ownership on end or explicit stop', () => {
    const manager = Object.assign(Object.create(AudioManager.prototype), {
        helperSounds: new Map()
    });
    let naturalCleanup = 0;
    let inheritedEnds = 0;
    const natural = {
        onEnded() { inheritedEnds++; },
        stop() { return this; }
    };
    manager._ownHelperSound(natural, () => { naturalCleanup++; });
    natural.onEnded();
    natural.onEnded();
    assert.equal(naturalCleanup, 1);
    assert.equal(inheritedEnds, 2);
    assert.equal(manager.helperSounds.size, 0);

    let stops = 0;
    let explicitCleanup = 0;
    const looping = { stop() { stops++; return this; } };
    manager._ownHelperSound(looping, () => { explicitCleanup++; });
    assert.equal(looping.stop(), looping);
    assert.equal(stops, 1);
    assert.equal(explicitCleanup, 1);
    assert.equal(manager.helperSounds.size, 0);
});

test('core.audio serializes environment updates and contains sync/async failures', async () => {
    let calls = 0;
    let rejectUpdate;
    const runtime = {
        ...audioModule,
        manager: {
            update() {
                calls++;
                return new Promise((resolve, reject) => { rejectUpdate = reject; });
            }
        },
        _updatePending: null
    };
    const originalWarn = console.warn;
    const warnings = [];
    console.warn = (...args) => warnings.push(args);
    try {
        runtime.onUpdate(0.2);
        runtime.onUpdate(0.2);
        await Promise.resolve();
        assert.equal(calls, 1);
        const first = runtime._updatePending;
        rejectUpdate(new Error('query failed'));
        await first;
        assert.equal(runtime._updatePending, null);

        runtime.manager.update = () => { throw new Error('sync failure'); };
        runtime.onUpdate(0.2);
        const second = runtime._updatePending;
        await second;
        assert.equal(runtime._updatePending, null);
        assert.equal(warnings.length, 2);
    } finally {
        console.warn = originalWarn;
    }
});
