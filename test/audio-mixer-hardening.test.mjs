import assert from 'node:assert/strict';
import test from 'node:test';

import audioModule from '../src/modules/core/audio/index.js';
import { AudioManager } from '../src/modules/core/audio/AudioManager.js';
import { AudioEnvironment, AudioMixer } from '../src/modules/core/audio/AudioMixer.js';
import { AudioSourceComponentRuntime } from '../src/modules/core/components/builtins/AudioSourceComponent.js';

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
