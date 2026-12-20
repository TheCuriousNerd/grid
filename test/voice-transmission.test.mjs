// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';

import { VoiceManager } from '../src/modules/core/voice/VoiceManager.js';
import { registerVoiceConsoleCommand } from '../src/modules/core/voice/index.js';
import { readSoundPreferences } from '../src/core/soundPreferences.js';

class FakeParam {
    constructor(value = 0) {
        this.value = value;
    }

    setValueAtTime(value) {
        this.value = value;
        return this;
    }
}

class FakeNode {
    constructor() {
        this.outputs = [];
        this.disconnected = 0;
    }

    connect(node) {
        this.outputs.push(node);
        return node;
    }

    disconnect() {
        this.disconnected++;
        this.outputs = [];
    }
}

class FakeAudioContext {
    constructor() {
        this.listener = {
            positionX: new FakeParam(),
            positionY: new FakeParam(),
            positionZ: new FakeParam(),
            forwardX: new FakeParam(),
            forwardY: new FakeParam(),
            forwardZ: new FakeParam(-1),
            upX: new FakeParam(),
            upY: new FakeParam(1),
            upZ: new FakeParam()
        };
        this.destination = new FakeNode();
        this.state = 'running';
        this.currentTime = 0;
        this.closed = false;
        this.sinkIds = [];
    }

    createAnalyser() {
        const analyser = new FakeNode();
        analyser.fftSize = 2048;
        analyser.smoothingTimeConstant = 0;
        analyser.frequencyBinCount = 8;
        analyser.getByteFrequencyData = (array) => array.fill(0);
        return analyser;
    }

    createMediaStreamSource(stream) {
        const node = new FakeNode();
        node.stream = stream;
        return node;
    }

    createPanner() {
        const panner = new FakeNode();
        panner.positionX = new FakeParam();
        panner.positionY = new FakeParam();
        panner.positionZ = new FakeParam();
        return panner;
    }

    createGain() {
        const gain = new FakeNode();
        gain.gain = new FakeParam(1);
        return gain;
    }

    resume() {}

    close() {
        this.closed = true;
    }
}

function fakeTrack(kind = 'audio') {
    return { kind, enabled: true, stopped: false, stop() { this.stopped = true; } };
}

function fakeStream(label = 'default') {
    const tracks = [fakeTrack()];
    return {
        label,
        getTracks: () => tracks,
        getAudioTracks: () => tracks.filter((track) => track.kind === 'audio')
    };
}

// The renderer globals VoiceManager reaches for, swapped for the length of one
// test and put back afterwards.
function voiceHarness(t, { streams = null, network = null } = {}) {
    const previous = new Map();
    const requested = [];
    const queue = streams ? [...streams] : null;

    const define = (name, value) => {
        previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
        Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    };

    define('window', { AudioContext: FakeAudioContext });
    define('requestAnimationFrame', () => 1);
    define('cancelAnimationFrame', () => {});
    define('Audio', class {
        constructor() {
            this.volume = 1;
            this.autoplay = false;
            this.srcObject = null;
        }

        pause() {}
    });
    define('navigator', {
        mediaDevices: {
            getUserMedia: async (constraints) => {
                requested.push(constraints);
                return queue?.length ? queue.shift() : fakeStream();
            }
        }
    });

    t.after(() => {
        for (const [name, descriptor] of previous) {
            if (descriptor) Object.defineProperty(globalThis, name, descriptor);
            else delete globalThis[name];
        }
    });

    const grid = {
        modules: {
            get: (id) => id === 'core.network' ? network : null,
            on() {},
            off() {},
            emit() {}
        }
    };
    return { grid, requested };
}

test('voice listener follows the grounded Flatland player pose', async (t) => {
    const harness = voiceHarness(t);
    const fallbackGet = harness.grid.modules.get;
    const scene = {
        camera: { position: { x: -40, y: 80, z: 90 } },
        api: {
            getViewMode: () => 'flatland',
            getPlayerPose: () => ({
                position: { x: 8, y: 1, z: -2 },
                rotation: { x: 0, y: Math.PI / 2, z: 0 }
            }),
            getNavigationCamera: () => ({ position: { x: 8, y: 251, z: -2 } })
        }
    };
    harness.grid.modules.get = (id) => id === 'core.scene' ? scene : fallbackGet(id);
    const voice = new VoiceManager(harness.grid);
    await voice.init();

    voice._updateListenerPosition();

    assert.deepEqual([
        voice.listener.positionX.value,
        voice.listener.positionY.value,
        voice.listener.positionZ.value
    ], [8, 1, -2]);
    assert.ok(Math.abs(voice.listener.forwardX.value + 1) < 1e-12);
    assert.equal(voice.listener.forwardY.value, 0);
    assert.ok(Math.abs(voice.listener.forwardZ.value) < 1e-12);
    voice.destroy();
});

test('push to talk keeps the microphone closed until the key is held', async (t) => {
    const harness = voiceHarness(t);
    const voice = new VoiceManager(harness.grid);
    await voice.init();
    const stream = await voice.enableMicrophone();
    const [track] = stream.getAudioTracks();

    assert.equal(track.enabled, true, 'voice activation leaves the microphone open');
    assert.equal(voice.isTransmitting(), true);

    voice.setTransmitMode('push-to-talk');
    assert.equal(track.enabled, false, 'switching modes closes it immediately');
    assert.equal(voice.isTransmitting(), false);

    voice.setPushToTalkActive(true);
    assert.equal(track.enabled, true);

    // Mute is the stronger statement: a held key must not defeat it.
    voice.mute();
    assert.equal(track.enabled, false);
    voice.unmute();
    assert.equal(track.enabled, true, 'and unmuting resumes the hold that is still on');

    voice.setPushToTalkActive(false);
    assert.equal(track.enabled, false);

    voice.setTransmitMode('voice-activity');
    assert.equal(track.enabled, true, 'leaving push to talk reopens the microphone');

    voice.destroy();
});

test('scoped transmission blocks stay independent from user mute and other blockers', async (t) => {
    const harness = voiceHarness(t);
    const voice = new VoiceManager(harness.grid);
    await voice.init();
    const stream = await voice.enableMicrophone();
    const [track] = stream.getAudioTracks();
    const partyReason = 'core.spaces:party-group-mute';

    voice.mute();
    voice.setTransmissionBlocked(partyReason, true);
    voice.setTransmissionBlocked(partyReason, false);
    assert.equal(voice.isMuted(), true, 'releasing Party never clears a preexisting user mute');
    assert.equal(track.enabled, false);

    voice.unmute();
    voice.setTransmissionBlocked(partyReason, true);
    assert.equal(track.enabled, false);
    voice.mute();
    voice.unmute();
    assert.equal(voice.isMuted(), false, 'the user mute preference still toggles normally');
    assert.equal(track.enabled, false, 'unmuting cannot bypass an active Party block');

    voice.setTransmissionBlocked('test:recording-lock', true);
    voice.setTransmissionBlocked(partyReason, false);
    assert.equal(voice.isTransmissionBlocked(partyReason), false);
    assert.equal(voice.isTransmissionBlocked('test:recording-lock'), true);
    assert.equal(track.enabled, false, 'releasing Party preserves another subsystem block');

    voice.setTransmissionBlocked('test:recording-lock', false);
    assert.equal(track.enabled, true);
    voice.destroy();
});

test('a level above the threshold is not speaking while push to talk is up', async (t) => {
    const harness = voiceHarness(t);
    const voice = new VoiceManager(harness.grid);
    await voice.init();
    await voice.enableMicrophone();
    voice.setTransmitMode('push-to-talk');

    // Loud input, but nothing is leaving this device, so nothing should tell
    // the rest of Grid that this user is talking.
    voice.analyser.getByteFrequencyData = (array) => array.fill(255);
    voice._vadLoop();
    assert.equal(voice.audioLevel > voice.vadThreshold, true, 'the meter still reads the room');
    assert.equal(voice.speaking, false);

    voice.setPushToTalkActive(true);
    voice._vadLoop();
    assert.equal(voice.speaking, true);

    voice.destroy();
});

test('call state returns to idle after start failure, cancellation, disconnect, and peer departure', async (t) => {
    const networkListeners = new Map();
    const network = {
        api: {
            on(event, callback) {
                if (!networkListeners.has(event)) networkListeners.set(event, new Set());
                networkListeners.get(event).add(callback);
            },
            off(event, callback) {
                networkListeners.get(event)?.delete(callback);
            },
            sendMessage() {}
        }
    };
    const harness = voiceHarness(t, { network });
    const voice = new VoiceManager(harness.grid);
    await voice.init();
    voice.localStream = fakeStream('local');

    const lifecycle = [];
    voice.on('call-state-changed', (detail) => lifecycle.push(['state', detail]));
    voice.on('call-ended', (detail) => lifecycle.push(['ended', detail]));

    const failedPc = {
        connectionState: 'new',
        addTrack() {},
        createOffer: async () => { throw new Error('offer failed'); },
        close() { this.connectionState = 'closed'; }
    };
    voice._createPeerConnection = () => failedPc;

    await assert.rejects(() => voice.startCall('failed-peer'), /offer failed/);
    assert.equal(voice.getCallState('failed-peer'), 'idle');
    assert.equal(voice.peerConnections.has('failed-peer'), false,
        'a rejected start does not reserve the peer forever');
    assert.deepEqual(
        lifecycle.filter(([type]) => type === 'state').map(([, detail]) => detail.state),
        ['calling', 'idle']
    );
    assert.equal(
        lifecycle.find(([type, detail]) =>
            type === 'ended' && detail.peerId === 'failed-peer')?.[1].reason,
        'start-failed'
    );

    lifecycle.length = 0;
    let releaseMicrophone;
    let createdOffer = false;
    const cancelledPc = {
        connectionState: 'new',
        addTrack() {},
        createOffer: async () => {
            createdOffer = true;
            return { type: 'offer', sdp: 'late' };
        },
        setLocalDescription: async () => {},
        close() { this.connectionState = 'closed'; }
    };
    voice.localStream = null;
    voice._createPeerConnection = () => cancelledPc;
    voice.enableMicrophone = () => new Promise((resolve) => {
        releaseMicrophone = () => {
            voice.localStream = fakeStream('late-local');
            resolve(voice.localStream);
        };
    });

    const starting = voice.startCall('cancelled-peer');
    assert.equal(voice.getCallState('cancelled-peer'), 'calling',
        'the call is reserved before microphone permission resolves');
    await voice.endCall('cancelled-peer');
    releaseMicrophone();
    assert.equal(await starting, false);
    assert.equal(voice.getCallState('cancelled-peer'), 'idle');
    assert.equal(createdOffer, false, 'cancelling at the microphone prompt sends no offer');

    lifecycle.length = 0;
    const disconnectedPc = {
        connectionState: 'connected',
        close() { this.connectionState = 'closed'; }
    };
    voice.peerConnections.set('disconnected-peer', disconnectedPc);
    assert.equal(voice.getCallState('disconnected-peer'), 'connected');
    voice._handlePeerConnectionStateChange('disconnected-peer', disconnectedPc);
    disconnectedPc.connectionState = 'disconnected';
    voice._handlePeerConnectionStateChange('disconnected-peer', disconnectedPc);

    assert.equal(voice.getCallState('disconnected-peer'), 'idle');
    assert.equal(
        lifecycle.find(([type, detail]) =>
            type === 'ended' && detail.peerId === 'disconnected-peer')?.[1].reason,
        'disconnected'
    );

    lifecycle.length = 0;
    const departedPc = {
        connectionState: 'connected',
        close() { this.connectionState = 'closed'; }
    };
    voice.peerConnections.set('departed-peer', departedPc);
    for (const callback of networkListeners.get('peer-left') || []) {
        callback({ id: 'departed-peer' });
    }

    assert.equal(voice.getCallState('departed-peer'), 'idle');
    assert.equal(
        lifecycle.find(([type, detail]) =>
            type === 'state' && detail.peerId === 'departed-peer')?.[1].reason,
        'peer-left'
    );
    assert.equal(
        lifecycle.find(([type, detail]) =>
            type === 'ended' && detail.peerId === 'departed-peer')?.[1].reason,
        'peer-left'
    );

    voice.destroy();
});

test('an incoming call cancelled during microphone permission never sends an answer', async (t) => {
    const sent = [];
    const network = {
        api: {
            on() {},
            off() {},
            sendMessage(peerId, data) {
                sent.push([peerId, data.type]);
            }
        }
    };
    const harness = voiceHarness(t, { network });
    const voice = new VoiceManager(harness.grid);
    await voice.init();

    for (const cancellation of ['remote', 'local']) {
        const peerId = `${cancellation}-cancelled-peer`;
        let releaseMicrophone;
        let touchedSdp = false;
        const pc = {
            connectionState: 'new',
            getSenders: () => [],
            addTrack() {},
            setRemoteDescription: async () => { touchedSdp = true; },
            createAnswer: async () => {
                touchedSdp = true;
                return { type: 'answer', sdp: 'must-not-send' };
            },
            setLocalDescription: async () => { touchedSdp = true; },
            close() { this.connectionState = 'closed'; }
        };
        voice.localStream = null;
        voice._createPeerConnection = () => pc;
        voice.enableMicrophone = () => new Promise((resolve) => {
            releaseMicrophone = () => {
                voice.localStream = fakeStream(`${cancellation}-mic`);
                resolve(voice.localStream);
            };
        });

        const handling = voice._handleVoiceOffer(peerId, { sdp: 'offer' });
        assert.equal(voice.peerConnections.get(peerId), pc,
            'the inbound peer is reserved before microphone permission yields');

        if (cancellation === 'remote') voice._handleVoiceEnd(peerId);
        else await voice.endCall(peerId);
        releaseMicrophone();

        assert.equal(await handling, false);
        assert.equal(voice.getCallState(peerId), 'idle');
        assert.equal(touchedSdp, false, 'cancelled offers never enter SDP negotiation');
        assert.equal(
            sent.some(([id, type]) => id === peerId && type === 'voice-answer'),
            false,
            'neither cancellation path answers the retired offer'
        );
    }

    voice.destroy();
});

test('voice listeners rebind to a reloaded network and disconnect tears calls down', async (t) => {
    const makeNetwork = () => {
        const listeners = new Map();
        return {
            listeners,
            api: {
                on(event, callback) {
                    if (!listeners.has(event)) listeners.set(event, new Set());
                    listeners.get(event).add(callback);
                },
                off(event, callback) {
                    listeners.get(event)?.delete(callback);
                },
                sendMessage() {}
            },
            emit(event, payload) {
                for (const callback of listeners.get(event) || []) callback(payload);
            }
        };
    };

    const first = makeNetwork();
    const second = makeNetwork();
    let current = first;
    const moduleListeners = new Map();
    const harness = voiceHarness(t);
    harness.grid.modules = {
        get: (id) => id === 'core.network' ? current : null,
        on(event, callback) {
            if (!moduleListeners.has(event)) moduleListeners.set(event, new Set());
            moduleListeners.get(event).add(callback);
        },
        off(event, callback) {
            moduleListeners.get(event)?.delete(callback);
        },
        emit(event, payload) {
            for (const callback of moduleListeners.get(event) || []) callback(payload);
        }
    };

    const voice = new VoiceManager(harness.grid);
    await voice.init();
    for (const event of ['message', 'peer-left', 'peer-disconnected']) {
        assert.equal(first.listeners.get(event)?.size, 1);
    }

    current = second;
    harness.grid.modules.emit('module:reloaded', { id: 'core.network' });
    for (const event of ['message', 'peer-left', 'peer-disconnected']) {
        assert.equal(first.listeners.get(event)?.size || 0, 0,
            `${event} is released from the previous network`);
        assert.equal(second.listeners.get(event)?.size, 1,
            `${event} is attached to the replacement network`);
    }

    // Repeated load/reload events refresh rather than stack the stable callbacks.
    harness.grid.modules.emit('module:loaded', { id: 'core.network' });
    assert.equal(second.listeners.get('peer-disconnected').size, 1);

    const lifecycle = [];
    voice.on('call-state-changed', (detail) => lifecycle.push(['state', detail]));
    voice.on('call-ended', (detail) => lifecycle.push(['ended', detail]));
    const pc = {
        connectionState: 'connected',
        close() { this.connectionState = 'closed'; }
    };
    voice.peerConnections.set('blocked-peer', pc);
    second.emit('peer-disconnected', { id: 'blocked-peer' });

    assert.equal(voice.getCallState('blocked-peer'), 'idle');
    assert.equal(
        lifecycle.find(([type, detail]) =>
            type === 'state' && detail.peerId === 'blocked-peer')?.[1].reason,
        'peer-disconnected'
    );
    assert.equal(
        lifecycle.find(([type, detail]) =>
            type === 'ended' && detail.peerId === 'blocked-peer')?.[1].reason,
        'peer-disconnected'
    );

    voice.destroy();
    for (const event of ['message', 'peer-left', 'peer-disconnected']) {
        assert.equal(second.listeners.get(event)?.size || 0, 0);
    }
    assert.equal(moduleListeners.get('module:loaded')?.size || 0, 0);
    assert.equal(moduleListeners.get('module:reloaded')?.size || 0, 0);
});

test('the voice level scales both halves of a peer\'s audio path', async (t) => {
    const harness = voiceHarness(t);
    const voice = new VoiceManager(harness.grid);
    await voice.init();
    voice._setupRemoteStream('peer-1', fakeStream('remote'));
    const remote = voice.remoteStreams.get('peer-1');

    assert.equal(remote.gain.gain.value, 1);
    assert.equal(remote.audio.volume, 1);

    voice.setMasterVolume(0.5);
    assert.equal(remote.gain.gain.value, 0.5, 'the spatial path is attenuated');
    assert.equal(remote.audio.volume, 0.5, 'and so is the element path');

    // A per-peer level multiplies the device level rather than replacing it.
    voice.setVolume('peer-1', 0.5);
    assert.equal(remote.gain.gain.value, 0.25);

    voice._cleanupPeerConnection('peer-1');
    assert.equal(remote.gain.disconnected, 1, 'and the gain leaves with the call');

    voice.destroy();
});

test('changing microphone moves a live call instead of dropping it', async (t) => {
    const first = fakeStream('built-in');
    const second = fakeStream('headset');
    const harness = voiceHarness(t, { streams: [first, second] });
    const voice = new VoiceManager(harness.grid);
    await voice.init();
    await voice.enableMicrophone();

    const replaced = [];
    voice.peerConnections.set('peer-1', {
        close() {},
        getSenders: () => [{
            track: first.getAudioTracks()[0],
            replaceTrack: async (track) => replaced.push(track)
        }]
    });

    assert.equal(await voice.setInputDevice('headset-mic'), true);
    assert.deepEqual(harness.requested.at(-1).audio.deviceId, { exact: 'headset-mic' },
        'an exact id is what makes the choice stick instead of being a hint');
    assert.deepEqual(replaced, second.getAudioTracks(),
        'the call keeps its negotiation and just swaps the track');
    assert.equal(first.getAudioTracks()[0].stopped, true, 'the old device is released');
    assert.equal(voice.localStream, second);

    // Re-selecting the same device is not a reason to reopen anything.
    const before = harness.requested.length;
    assert.equal(await voice.setInputDevice('headset-mic'), false);
    assert.equal(harness.requested.length, before);

    voice.destroy();
});

test('stored sound preferences drive the mode and the level together', async (t) => {
    const harness = voiceHarness(t);
    const voice = new VoiceManager(harness.grid);
    await voice.init();
    voice._setupRemoteStream('peer-1', fakeStream('remote'));

    await voice.applySoundPreferences(readSoundPreferences({
        masterVolume: 0.5,
        voiceVolume: 0.5,
        voiceTransmitMode: 'push-to-talk',
        audioInputDeviceId: 'mic-a'
    }));

    assert.equal(voice.getTransmitMode(), 'push-to-talk');
    assert.equal(voice.remoteStreams.get('peer-1').gain.gain.value, 0.25,
        'master multiplies the voice level');
    assert.equal(voice.inputDeviceId, 'mic-a');

    voice.destroy();
});

test('voice diagnostics expose sanitized runtime state and the console command reads it live', () => {
    const manager = Object.create(VoiceManager.prototype);
    Object.assign(manager, {
        enabled: true,
        muted: false,
        speaking: false,
        audioLevel: 0.25,
        transmitMode: 'voice-activity',
        transmissionBlocks: new Set(),
        audioContext: { state: 'running' },
        inputDeviceId: 'microphone-id-is-not-exposed',
        outputDeviceId: '',
        outputSinkApplied: false,
        outputVolume: 0.75,
        peerConnections: new Map([['peer-1', { connectionState: 'connected' }]]),
        remoteStreams: new Map([['peer-1', {}]]),
        peerQuality: new Map([['peer-1', {
            quality: 'good', metrics: { latencyMs: 42 }
        }]])
    });
    manager.isTransmitting = () => false;
    const diagnostics = manager.getDiagnostics();
    assert.equal(diagnostics.inputDevice, 'custom');
    assert.equal(JSON.stringify(diagnostics).includes('microphone-id-is-not-exposed'), false);
    const logs = [];
    const commands = new Map();
    let disposed = false;
    const consoleApi = {
        log: (message, color, level) => logs.push({ message, color, level }),
        registerCommand: (name, callback, help, metadata) => {
            commands.set(name, { callback, help, metadata });
            return () => { disposed = true; };
        }
    };
    const voiceApi = { getDiagnostics: () => diagnostics };
    const networkApi = { getPeerById: () => ({ name: 'Morgan' }) };
    const grid = {
        moduleId: 'core.voice',
        modules: {
            get: (id) => ({
                'core.console': { api: consoleApi },
                'core.voice': { api: voiceApi },
                'core.network': { api: networkApi }
            })[id] || null
        }
    };
    const disposers = [];
    assert.equal(registerVoiceConsoleCommand({ grid, api: voiceApi }, {
        use: (dispose) => disposers.push(dispose)
    }), true);
    assert.equal(commands.get('voice').metadata.owner, 'core.voice');

    commands.get('voice').callback(['status']);
    commands.get('voice').callback(['devices']);
    commands.get('voice').callback(['peers']);
    assert.ok(logs.some((entry) => entry.message.includes('microphone on')));
    assert.ok(logs.some((entry) => entry.message.includes('input custom')));
    assert.ok(logs.some((entry) => entry.message.includes('Morgan · connected · good')));

    disposers[0]();
    assert.equal(disposed, true);
});
