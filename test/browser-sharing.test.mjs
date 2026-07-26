import assert from 'node:assert/strict';
import test from 'node:test';

import {
    createSharedBrowserCaptureGrantStore,
    createSharedBrowserInputGate,
    isFreshSharedBrowserSignal,
    normalizeSharedBrowserInput,
    parseSharedBrowserParams,
    sharedBrowserParams,
    validateSharedBrowserInputEnvelope
} from '../electron/browser-sharing-policy.js';
import {
    SHARED_BROWSER_SIGNAL,
    SHARED_BROWSER_SIGNAL_LIMITS,
    SharedBrowserManager,
    createSharedBrowserDescriptor,
    normalizeSharedBrowserIceCandidate,
    normalizeSharedBrowserSdp
} from '../src/modules/core/browser/SharedBrowserManager.js';
import browserModule, {
    SHARED_BROWSER_WINDOW_KIND
} from '../src/modules/core/browser/index.js';

const OWNER = 'b'.repeat(130);
const VIEWER = 'a'.repeat(130);
const SHARE_ID = 'share_1234567890abcdef';
const GENERATION = 'generation_1234567890abcdef';
const INPUT_GENERATION = 'input_generation_1234567890abcdef';
const DESCRIPTOR = {
    version: 1,
    shareId: SHARE_ID,
    generation: GENERATION
};

function inputEnvelope(sequence = 1, overrides = {}) {
    return {
        shareId: SHARE_ID,
        generation: GENERATION,
        actor: VIEWER,
        inputGeneration: INPUT_GENERATION,
        sequence,
        input: {
            type: 'pointerDown',
            x: 0.25,
            y: 0.75,
            button: 0,
            buttons: 1,
            modifiers: {}
        },
        ...overrides
    };
}

function verifiedEvent(payload, overrides = {}) {
    return {
        verified: true,
        signer: VIEWER,
        fromPeerId: 'peer-viewer',
        timestamp: 10_000,
        receivedNetworkAt: 10_010,
        receivedAt: Date.now(),
        clockId: 'clock-test',
        receiverClockId: 'clock-test',
        payload,
        ...overrides
    };
}

test('a public shared-browser descriptor cannot carry browsing state', () => {
    const made = sharedBrowserParams({
        shareId: SHARE_ID,
        generation: GENERATION,
        url: 'https://secret.example/?token=bearer',
        history: ['https://secret.example/'],
        cookies: 'session=secret',
        partition: 'persist:private'
    });
    assert.deepEqual(made, DESCRIPTOR);
    for (const forbidden of ['url', 'history', 'cookies', 'partition', 'surfaceId']) {
        assert.equal(forbidden in made, false, forbidden);
    }

    assert.deepEqual(parseSharedBrowserParams({ ...made, url: 'ignored' }), DESCRIPTOR);
    assert.equal(parseSharedBrowserParams({ ...made, generation: 'short' }), null);

    let counter = 0;
    const randomUUID = () => `12345678-1234-1234-1234-${String(++counter).padStart(12, '0')}`;
    const random = createSharedBrowserDescriptor(randomUUID);
    assert.ok(parseSharedBrowserParams(random));
    assert.notEqual(random.shareId, random.generation);
});

test('opening a shared browser creates a public safe-parameter window kind', async (t) => {
    const windows = [];
    const kinds = new Map();
    const ui = {
        createWindow(options) { windows.push(options); return { close() {} }; },
        registerWindowKind(kind, builder) {
            kinds.set(kind, builder);
            return () => kinds.delete(kind);
        },
        registerHelpPage() { return () => {}; },
        showNotification() {}
    };
    const consoleApi = { registerCommand() {}, log() {} };
    const grid = {
        moduleId: 'core.browser',
        modules: {
            get(id) {
                if (id === 'core.ui') return { api: ui, windowManager: { windows: new Set() } };
                if (id === 'core.console') return { api: consoleApi };
                if (id === 'core.users') {
                    return { api: { getCurrentUser: () => ({ publicKey: OWNER }) } };
                }
                return null;
            },
            getInstalled: () => [],
            on() {}
        }
    };
    const ctx = {
        previousState: null,
        used: [],
        use(disposable) { this.used.push(disposable); return disposable; }
    };
    const previousBuilder = browserModule._buildSharedHost;
    browserModule._buildSharedHost = (_descriptor, { url }) => ({
        title: 'Shared Browser',
        content: { urlSeenOnlyByOwner: url },
        width: 720,
        height: 540,
        privatePlacement: false
    });
    globalThis.gridDesktop = {
        browserPanel: {
            mount() {},
            prepareCapture() {},
            dispatchSharedInput() {}
        }
    };
    globalThis.RTCPeerConnection = class {};
    t.after(() => {
        browserModule._buildSharedHost = previousBuilder;
        browserModule.onUnload(grid, {});
        delete globalThis.gridDesktop;
        delete globalThis.RTCPeerConnection;
    });

    await browserModule.onLoad(grid, ctx);
    const result = await browserModule.api.openShared(
        'https://secret.example/watch?token=never-publish'
    );
    assert.equal(result.shared, true);
    assert.equal(kinds.has(SHARED_BROWSER_WINDOW_KIND), true);
    assert.equal(windows.length, 1);
    assert.equal(windows[0].kind, SHARED_BROWSER_WINDOW_KIND);
    assert.equal(windows[0].privatePlacement, false);
    assert.deepEqual(windows[0].params, {
        version: 1,
        shareId: result.shareId,
        generation: result.generation
    });
    assert.equal(JSON.stringify(windows[0].params).includes('secret.example'), false);
    assert.equal(JSON.stringify(windows[0].params).includes('token'), false);
    assert.equal(windows[0].content.urlSeenOnlyByOwner.includes('token=never-publish'), true);
});

test('shared input is bounded, normalized, ordered, and rate limited', () => {
    assert.deepEqual(
        normalizeSharedBrowserInput({
            type: 'wheel',
            x: 0.5,
            y: 0.5,
            deltaX: -50_000,
            deltaY: 50_000,
            modifiers: { control: true, unknown: true }
        }),
        {
            type: 'wheel',
            x: 0.5,
            y: 0.5,
            deltaX: -1_000,
            deltaY: 1_000,
            modifiers: { alt: false, control: true, meta: false, shift: false }
        }
    );
    assert.equal(normalizeSharedBrowserInput({ type: 'pointerMove', x: -1, y: 0 }), null);
    assert.equal(normalizeSharedBrowserInput({ type: 'paste', text: 'secret' }), null);

    assert.equal(validateSharedBrowserInputEnvelope(inputEnvelope(1), {
        shareId: SHARE_ID,
        generation: GENERATION,
        actor: VIEWER,
        inputGeneration: INPUT_GENERATION
    }).valid, true);
    assert.equal(validateSharedBrowserInputEnvelope(inputEnvelope(1, {
        generation: 'other_generation_123456'
    }), {
        shareId: SHARE_ID,
        generation: GENERATION,
        actor: VIEWER,
        inputGeneration: INPUT_GENERATION
    }).reason, 'wrong-session');
    assert.equal(validateSharedBrowserInputEnvelope(inputEnvelope(1), {
        shareId: SHARE_ID,
        generation: GENERATION,
        actor: VIEWER,
        inputGeneration: 'new_input_generation_123456'
    }).reason, 'wrong-input-generation');

    let now = 1_000;
    const gate = createSharedBrowserInputGate({ now: () => now, limit: 2, windowMs: 1_000 });
    assert.equal(gate.accept(inputEnvelope(1), {
        shareId: SHARE_ID, generation: GENERATION, actor: VIEWER,
        inputGeneration: INPUT_GENERATION
    }).valid, true);
    assert.equal(gate.accept(inputEnvelope(1), {
        shareId: SHARE_ID, generation: GENERATION, actor: VIEWER,
        inputGeneration: INPUT_GENERATION
    }).reason, 'stale-sequence');
    assert.equal(gate.accept(inputEnvelope(2), {
        shareId: SHARE_ID, generation: GENERATION, actor: VIEWER,
        inputGeneration: INPUT_GENERATION
    }).valid, true);
    assert.equal(gate.accept(inputEnvelope(3), {
        shareId: SHARE_ID, generation: GENERATION, actor: VIEWER,
        inputGeneration: INPUT_GENERATION
    }).reason, 'rate-limit');
    now += 1_001;
    assert.equal(gate.accept(inputEnvelope(3), {
        shareId: SHARE_ID, generation: GENERATION, actor: VIEWER,
        inputGeneration: INPUT_GENERATION
    }).valid, true);
    assert.equal(gate.accept(inputEnvelope(1, {
        inputGeneration: 'new_input_generation_123456'
    }), {
        shareId: SHARE_ID,
        generation: GENERATION,
        actor: VIEWER,
        inputGeneration: 'new_input_generation_123456'
    }).valid, true, 'a new signed control generation can restart sequence after reload');
});

test('shared signaling must be verified and fresh', () => {
    assert.equal(isFreshSharedBrowserSignal(verifiedEvent({})), true);
    assert.equal(isFreshSharedBrowserSignal(verifiedEvent({}, { verified: false })), false);
    assert.equal(isFreshSharedBrowserSignal(verifiedEvent({}, {
        timestamp: -100_000
    })), false);
    assert.equal(isFreshSharedBrowserSignal(verifiedEvent({}, {
        timestamp: 20_000
    })), false);
    assert.equal(isFreshSharedBrowserSignal(verifiedEvent({}, {
        timestamp: -100_000,
        clockId: 'clock-server-a',
        receiverClockId: 'clock-server-b',
        receivedAt: 5_000
    }), {
        localNow: 5_010,
        localClockId: 'clock-server-b'
    }), true, 'foreign signed clocks use the trusted local receipt boundary');
    assert.equal(isFreshSharedBrowserSignal(verifiedEvent({}, {
        clockId: 'clock-server-a',
        receiverClockId: 'clock-server-b',
        receivedAt: 1
    }), {
        localNow: 50_000,
        localClockId: 'clock-server-b'
    }), false, 'foreign clocks still reject a stale local receipt');
    assert.equal(isFreshSharedBrowserSignal(verifiedEvent({}, {
        clockId: 'clock-server-a',
        receiverClockId: 'clock-server-old',
        receivedAt: 50_000
    }), {
        localNow: 50_010,
        localClockId: 'clock-server-b'
    }), false, 'receipt metadata from an old local clock domain is rejected');
    assert.equal(isFreshSharedBrowserSignal(verifiedEvent({}, {
        clockId: { forged: true }
    })), false);
});

test('shared signaling bounds SDP, ICE shape, queue memory, and actor rate', () => {
    assert.equal(normalizeSharedBrowserSdp('owner-offer'), 'owner-offer');
    assert.equal(normalizeSharedBrowserSdp(`v=0\0secret`), null);
    assert.equal(normalizeSharedBrowserSdp(
        'x'.repeat(SHARED_BROWSER_SIGNAL_LIMITS.maxSdpBytes + 1)
    ), null);
    assert.deepEqual(normalizeSharedBrowserIceCandidate({
        candidate: 'candidate:1 1 UDP 1 127.0.0.1 1234 typ host',
        sdpMid: '0',
        sdpMLineIndex: 0,
        usernameFragment: 'fragment',
        ignored: 'not forwarded'
    }), {
        candidate: 'candidate:1 1 UDP 1 127.0.0.1 1234 typ host',
        sdpMid: '0',
        sdpMLineIndex: 0,
        usernameFragment: 'fragment'
    });
    assert.equal(normalizeSharedBrowserIceCandidate({
        candidate: 'x'.repeat(SHARED_BROWSER_SIGNAL_LIMITS.maxIceCandidateBytes + 1)
    }), null);
    assert.equal(normalizeSharedBrowserIceCandidate({
        candidate: 'candidate:valid',
        sdpMLineIndex: -1
    }), null);

    const harness = managerHarness();
    for (let index = 0;
        index < SHARED_BROWSER_SIGNAL_LIMITS.maxPendingIceCandidates + 10;
        index++) {
        harness.manager._queueIce(DESCRIPTOR, VIEWER, {
            candidate: `candidate:${index}`
        });
    }
    assert.equal(
        harness.manager.pendingIce.get(
            harness.manager._iceKey(DESCRIPTOR, VIEWER)
        ).length,
        SHARED_BROWSER_SIGNAL_LIMITS.maxPendingIceCandidates
    );
    const event = verifiedEvent({});
    for (let index = 0; index < SHARED_BROWSER_SIGNAL_LIMITS.maxIcePerWindow; index++) {
        assert.equal(
            harness.manager._acceptSignalRate(event, SHARED_BROWSER_SIGNAL.ice),
            true
        );
    }
    assert.equal(
        harness.manager._acceptSignalRate(event, SHARED_BROWSER_SIGNAL.ice),
        false
    );
});

test('an unused display-capture grant expires and is removed', () => {
    let now = 1_000;
    let pending = null;
    const store = createSharedBrowserCaptureGrantStore({
        now: () => now,
        setTimer(callback) {
            pending = callback;
            return 7;
        },
        clearTimer() {},
        ttlMs: 5_000
    });
    store.set('frame', { surfaceId: 'surface' });
    assert.equal(store.size, 1);
    now += 5_001;
    pending();
    assert.equal(store.size, 0);
    assert.equal(store.take('frame'), null);
});

function managerHarness() {
    const sent = [];
    const dispatched = [];
    let colocated = true;
    let networkClockId = 'clock-test';
    const network = {
        on() {},
        off() {},
        getNetworkClockId() { return networkClockId; },
        async sendSignedToPublicKey(publicKey, type, payload) {
            sent.push({ publicKey, type, payload });
            return { signature: 'signed' };
        }
    };
    const modules = new Map([
        ['core.network', { api: network }],
        ['core.users', { api: { getCurrentUser: () => ({ publicKey: OWNER }) } }],
        ['core.presence', {
            api: { isColocated: (key, options) => colocated && key === VIEWER && options.requireActivity }
        }],
        ['core.spaces', { api: { getEntityLayerId: () => 7 } }],
        ['core.permissions', {
            api: { canUserVisitLayer: (key, layerId) => key === VIEWER && layerId === 7 }
        }]
    ]);
    const grid = { modules: { get: (id) => modules.get(id) || null } };
    const bridge = {
        async dispatchSharedInput(surfaceId, shareId, generation, envelope) {
            dispatched.push({ surfaceId, shareId, generation, envelope });
            return { accepted: true };
        }
    };
    const manager = new SharedBrowserManager(grid, { bridge });
    return {
        manager,
        sent,
        dispatched,
        modules,
        setColocated(value) { colocated = value; },
        setNetworkClockId(value) { networkClockId = value; }
    };
}

test('remote input requires control permission, colocation, generation, and sequence', async () => {
    const harness = managerHarness();
    const host = {
        descriptor: DESCRIPTOR,
        entityId: 'window-entity',
        shareEnabled: true,
        allowControl: false,
        surfaceId: 'opaque-surface',
        peers: new Map(),
        viewers: new Set(),
        inputGenerations: new Map([[VIEWER, INPUT_GENERATION]]),
        inputGate: createSharedBrowserInputGate()
    };
    harness.manager.hosts.set(SHARE_ID, host);

    assert.equal(await harness.manager._onInput(verifiedEvent(inputEnvelope(1))), false);
    host.allowControl = true;
    harness.setColocated(false);
    assert.equal(await harness.manager._onInput(verifiedEvent(inputEnvelope(2))), false);
    harness.setColocated(true);

    assert.equal(await harness.manager._onInput(verifiedEvent(inputEnvelope(3))), true);
    assert.equal(harness.dispatched.length, 1);
    assert.equal(harness.dispatched[0].envelope.actor, VIEWER);
    assert.equal(await harness.manager._onInput(verifiedEvent(inputEnvelope(3))), false,
        'replayed sequence');
    assert.equal(await harness.manager._onInput(verifiedEvent(inputEnvelope(4, {
        generation: 'wrong_generation_123456'
    }))), false);
    assert.equal(harness.dispatched.length, 1);
});

test('shared browser authorization fails closed while layer dependencies reload', () => {
    const harness = managerHarness();
    const host = {
        descriptor: DESCRIPTOR,
        entityId: 'window-entity',
        shareEnabled: true
    };
    assert.equal(harness.manager._canView(VIEWER, host), true);
    harness.modules.delete('core.permissions');
    assert.equal(harness.manager._canView(VIEWER, host), false);
    harness.modules.set('core.permissions', {
        api: { canUserVisitLayer: () => true }
    });
    harness.modules.delete('core.spaces');
    assert.equal(harness.manager._canView(VIEWER, host), false);
});

class FakePeerConnection {
    constructor() {
        this.senders = [];
        this.candidates = [];
        this.closed = false;
    }
    addTrack(track) {
        this.senders.push({ track, async replaceTrack(next) { this.track = next; } });
    }
    getSenders() { return this.senders; }
    async createOffer() { return { type: 'offer', sdp: 'host-offer' }; }
    async createAnswer() { return { type: 'answer', sdp: 'viewer-answer' }; }
    async setLocalDescription(description) { this.localDescription = description; }
    async setRemoteDescription(description) { this.remoteDescription = description; }
    async addIceCandidate(candidate) { this.candidates.push(candidate); }
    close() { this.closed = true; }
}

test('view negotiation and ICE use signed targeted signaling and clean up on leave', async () => {
    const harness = managerHarness();
    harness.manager.RTCPeerConnection = FakePeerConnection;
    const videoTrack = { kind: 'video' };
    const audioTrack = { kind: 'audio' };
    harness.manager._captureHost = async () => ({
        getTracks: () => [videoTrack, audioTrack]
    });
    const host = {
        descriptor: DESCRIPTOR,
        entityId: 'window-entity',
        shareEnabled: true,
        allowControl: false,
        surfaceId: 'opaque-surface',
        peers: new Map(),
        viewers: new Set(),
        inputGenerations: new Map(),
        inputGate: createSharedBrowserInputGate()
    };
    harness.manager.hosts.set(SHARE_ID, host);

    assert.equal(await harness.manager._onRequest(verifiedEvent({
        ...DESCRIPTOR,
        inputGeneration: INPUT_GENERATION
    })), true);
    assert.equal(host.peers.has(VIEWER), true);
    assert.deepEqual(
        harness.sent.map((message) => message.type),
        [SHARED_BROWSER_SIGNAL.offer, SHARED_BROWSER_SIGNAL.state]
    );
    assert.equal(harness.sent[0].publicKey, VIEWER);
    assert.equal(harness.sent[0].payload.sdp, 'host-offer');
    assert.equal(await harness.manager._onRequest(verifiedEvent({
        ...DESCRIPTOR,
        inputGeneration: INPUT_GENERATION
    })), false, 'the same signed view request cannot be replayed');

    assert.equal(await harness.manager._onAnswer(verifiedEvent({
        ...DESCRIPTOR,
        sdp: 'x'.repeat(SHARED_BROWSER_SIGNAL_LIMITS.maxSdpBytes + 1)
    })), false, 'oversized SDP never reaches WebRTC');
    assert.equal(await harness.manager._onIce(verifiedEvent({
        ...DESCRIPTOR,
        candidate: { candidate: 'valid', sdpMLineIndex: -1 }
    })), false, 'malformed ICE is rejected before queueing');
    assert.equal(await harness.manager._onIce(verifiedEvent({
        ...DESCRIPTOR,
        candidate: { candidate: 'ice' }
    })), true);
    assert.deepEqual(host.peers.get(VIEWER).pc.candidates, [],
        'ICE waits until the answer installs a remote description');
    assert.equal(await harness.manager._onAnswer(verifiedEvent({
        ...DESCRIPTOR,
        sdp: 'viewer-answer'
    })), true);
    assert.deepEqual(host.peers.get(VIEWER).pc.candidates, [{ candidate: 'ice' }]);

    const pc = host.peers.get(VIEWER).pc;
    assert.equal(await harness.manager.setHostShareEnabled(SHARE_ID, false), true);
    assert.equal(pc.closed, true);
    assert.equal(host.viewers.has(VIEWER), true, 'paused viewers stay subscribed for resume');
    assert.equal(harness.sent.at(-1).payload.sharing, false);
    assert.equal(await harness.manager.setHostShareEnabled(SHARE_ID, true), true);
    assert.equal(harness.sent.at(-1).payload.sharing, true);

    assert.equal(harness.manager._onLeave(verifiedEvent(DESCRIPTOR)), true);
    assert.equal(host.peers.size, 0);
    assert.equal(host.viewers.size, 0);
});

test('view request replay protection follows sender, input, and receiver clock epochs', async () => {
    const harness = managerHarness();
    harness.manager.RTCPeerConnection = FakePeerConnection;
    harness.manager._captureHost = async () => ({
        getTracks: () => [{ kind: 'video' }]
    });
    const host = {
        descriptor: DESCRIPTOR,
        entityId: 'window-entity',
        shareEnabled: true,
        allowControl: false,
        surfaceId: 'opaque-surface',
        peers: new Map(),
        viewers: new Set(),
        inputGenerations: new Map(),
        inputGate: createSharedBrowserInputGate()
    };
    harness.manager.hosts.set(SHARE_ID, host);
    const request = (inputGeneration, overrides) => verifiedEvent({
        ...DESCRIPTOR,
        inputGeneration
    }, {
        receivedAt: Date.now(),
        ...overrides
    });

    assert.equal(await harness.manager._onRequest(request(INPUT_GENERATION, {
        clockId: 'clock-viewer-a',
        timestamp: 10_000,
        receivedNetworkAt: 10_010
    })), true);
    assert.equal(await harness.manager._onRequest(request(INPUT_GENERATION, {
        clockId: 'clock-viewer-a',
        timestamp: 10_000,
        receivedNetworkAt: 10_810
    })), false, 'the same sender-clock and input epoch rejects a delayed replay');

    assert.equal(await harness.manager._onRequest(request(INPUT_GENERATION, {
        clockId: 'clock-viewer-b',
        timestamp: 100,
        receivedNetworkAt: 11_610
    })), true, 'a migrated sender clock may restart at an earlier timestamp');
    assert.equal(await harness.manager._onRequest(request(INPUT_GENERATION, {
        clockId: 'clock-viewer-a',
        timestamp: 10_000,
        receivedNetworkAt: 12_410
    })), false, 'returning to an older sender epoch does not reopen its replay');

    const nextInputGeneration = 'new_input_generation_123456';
    assert.equal(await harness.manager._onRequest(request(nextInputGeneration, {
        clockId: 'clock-viewer-b',
        timestamp: 50,
        receivedNetworkAt: 13_210
    })), true, 'a fresh input generation may restart its signed timestamp');
    assert.equal(await harness.manager._onRequest(request(nextInputGeneration, {
        clockId: 'clock-viewer-b',
        timestamp: 50,
        receivedNetworkAt: 14_010
    })), false, 'the fresh input epoch still rejects its own replay');

    harness.setNetworkClockId('clock-host-b');
    assert.equal(await harness.manager._onRequest(request(nextInputGeneration, {
        clockId: 'clock-viewer-b',
        receiverClockId: 'clock-host-b',
        timestamp: 100,
        receivedNetworkAt: 100
    })), true, 'a new receiver clock domain resets only the receiver-time throttle');
    assert.equal(host.requestSignedAt.get(VIEWER).size, 3,
        'distinct sender epochs retain separate replay history');
});

test('an active stream is revoked when its viewer is no longer colocated', () => {
    const harness = managerHarness();
    const pc = new FakePeerConnection();
    const host = {
        descriptor: DESCRIPTOR,
        entityId: 'window-entity',
        shareEnabled: true,
        allowControl: true,
        surfaceId: 'opaque-surface',
        peers: new Map([[VIEWER, { pc }]]),
        viewers: new Set([VIEWER]),
        requestAt: new Map([[VIEWER, 1]]),
        requestSignedAt: new Map([[VIEWER, 1]]),
        inputGenerations: new Map([[VIEWER, INPUT_GENERATION]]),
        inputGate: createSharedBrowserInputGate()
    };
    harness.manager.hosts.set(SHARE_ID, host);
    harness.setColocated(false);
    harness.manager._revalidateHosts();
    assert.equal(pc.closed, true);
    assert.equal(host.peers.size, 0);
    assert.equal(host.viewers.size, 0);
    assert.equal(host.inputGenerations.has(VIEWER), false);
});

test('a viewer accepts media only from the anchor owner and renders its stream', async () => {
    const harness = managerHarness();
    harness.manager.RTCPeerConnection = FakePeerConnection;
    let rendered = null;
    const states = [];
    const viewer = {
        descriptor: DESCRIPTOR,
        ownerKey: OWNER,
        controller: {
            setStream(stream) { rendered = stream; },
            setState(state) { states.push(state); }
        },
        pc: null,
        sequence: 0,
        sendChain: Promise.resolve(),
        retryTimer: null,
        retryMs: 1_500,
        sharing: true,
        allowControl: false
    };
    harness.manager.viewers.set(SHARE_ID, viewer);
    const offer = {
        ...DESCRIPTOR,
        sdp: 'owner-offer',
        sharing: true,
        allowControl: true
    };

    assert.equal(await harness.manager._onOffer(verifiedEvent(offer)), false,
        'a different verified signer is still not the anchor owner');
    assert.equal(await harness.manager._onIce(verifiedEvent({
        ...DESCRIPTOR,
        candidate: { candidate: 'owner-ice' }
    }, {
        signer: OWNER,
        fromPeerId: 'peer-owner'
    })), true);
    assert.equal(await harness.manager._onOffer(verifiedEvent(offer, {
        signer: OWNER,
        fromPeerId: 'peer-owner'
    })), true);
    assert.equal(viewer.pc.remoteDescription.sdp, 'owner-offer');
    assert.equal(harness.sent.at(-1).type, SHARED_BROWSER_SIGNAL.answer);
    assert.equal(viewer.allowControl, true);
    assert.deepEqual(viewer.pc.candidates, [{ candidate: 'owner-ice' }]);

    const stream = { id: 'captured-owner-frame' };
    viewer.pc.ontrack({ streams: [stream] });
    assert.equal(rendered, stream);
    assert.equal(states.some((state) => state.status === 'Connecting media…'), true);
});

test('owner departure tears down a viewer and marks the stream unavailable', () => {
    const harness = managerHarness();
    const states = [];
    let stream = {};
    const pc = new FakePeerConnection();
    const viewer = {
        descriptor: DESCRIPTOR,
        ownerKey: OWNER,
        pc,
        controller: {
            setStream(next) { stream = next; },
            setState(next) { states.push(next); }
        }
    };
    harness.manager.viewers.set(SHARE_ID, viewer);
    harness.manager._onPeerLeft({ publicKey: OWNER });
    assert.equal(pc.closed, true);
    assert.equal(viewer.pc, null);
    assert.equal(stream, null);
    assert.deepEqual(states.at(-1), { status: 'Owner left', sharing: false });
});

test('shared browser signaling rebinds to a replacement network module', () => {
    const makeNetwork = () => {
        const listeners = new Map();
        return {
            listeners,
            on(type, handler) { listeners.set(type, handler); },
            off(type, handler) {
                if (listeners.get(type) === handler) listeners.delete(type);
            }
        };
    };
    const first = makeNetwork();
    const second = makeNetwork();
    const modules = new Map([['core.network', { api: first }]]);
    const manager = new SharedBrowserManager({
        modules: { get: (id) => modules.get(id) || null }
    });
    assert.equal(manager.start(), true);
    assert.equal(first.listeners.has(SHARED_BROWSER_SIGNAL.request), true);

    modules.set('core.network', { api: second });
    assert.equal(manager.rebindNetwork(), true);
    assert.equal(first.listeners.size, 0);
    assert.equal(second.listeners.has(SHARED_BROWSER_SIGNAL.request), true);

    manager.destroy();
    assert.equal(second.listeners.size, 0);
});
