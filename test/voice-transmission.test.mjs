import assert from 'node:assert/strict';
import test from 'node:test';

import { VoiceManager } from '../src/modules/core/voice/VoiceManager.js';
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
        this.listener = {};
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
function voiceHarness(t, { streams = null } = {}) {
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

    const grid = { modules: { get: () => null, on() {}, off() {}, emit() {} } };
    return { grid, requested };
}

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
