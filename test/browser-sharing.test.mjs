// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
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
const NEGOTIATION_ID = 'negotiation_1234567890abcdef';
const REPLACEMENT_NEGOTIATION_ID = 'negotiation_replacement_1234567890';
const LIFECYCLE_ID = 'lifecycle_1234567890abcdef';
const REPLACEMENT_LIFECYCLE_ID = 'lifecycle_replacement_1234567890';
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
        negotiationId: NEGOTIATION_ID,
        lifecycleId: LIFECYCLE_ID,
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
    const kindOptions = new Map();
    const ui = {
        createWindow(options) { windows.push(options); return { close() {} }; },
        registerWindowKind(kind, builder, options = {}) {
            kinds.set(kind, builder);
            kindOptions.set(kind, options);
            return () => {
                kinds.delete(kind);
                kindOptions.delete(kind);
            };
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

    const copied = kindOptions.get(SHARED_BROWSER_WINDOW_KIND)
        ?.duplicateParams?.(windows[0].params);
    assert.ok(parseSharedBrowserParams(copied));
    assert.notEqual(copied.shareId, result.shareId,
        'a duplicated anchor names an independent shared browser');
    assert.notEqual(copied.generation, result.generation);
    assert.deepEqual(Object.keys(copied).sort(), ['generation', 'shareId', 'version']);
    assert.equal(
        kindOptions.get(SHARED_BROWSER_WINDOW_KIND)?.duplicateParams?.({ version: 1 }),
        null,
        'malformed shared anchors cannot fall back to aliased source params'
    );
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
    assert.equal(normalizeSharedBrowserInput({
        type: 'keyDown',
        key: 'A\0B',
        code: 'KeyA'
    }), null);
    assert.equal(normalizeSharedBrowserInput({
        type: 'keyUp',
        key: 'A',
        code: 'KeyA\0'
    }), null);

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
    harness.manager._queueIce(
        DESCRIPTOR,
        VIEWER,
        INPUT_GENERATION,
        'negotiation_stale_1234567890',
        LIFECYCLE_ID,
        { candidate: 'candidate:stale' }
    );
    harness.manager._clearPendingIceRoute(DESCRIPTOR, VIEWER);
    assert.equal(harness.manager.pendingIce.size, 0,
        'a new request retires every older ICE route for that viewer');
    for (let index = 0;
        index < SHARED_BROWSER_SIGNAL_LIMITS.maxPendingIceCandidates + 10;
        index++) {
        harness.manager._queueIce(
            DESCRIPTOR,
            VIEWER,
            INPUT_GENERATION,
            NEGOTIATION_ID,
            LIFECYCLE_ID,
            {
            candidate: `candidate:${index}`
            }
        );
    }
    assert.equal(
        harness.manager.pendingIce.get(
            harness.manager._iceKey(
                DESCRIPTOR,
                VIEWER,
                INPUT_GENERATION,
                NEGOTIATION_ID,
                LIFECYCLE_ID
            )
        ).length,
        SHARED_BROWSER_SIGNAL_LIMITS.maxPendingIceCandidates
    );
    harness.manager._queueIce(
        DESCRIPTOR,
        VIEWER,
        INPUT_GENERATION,
        NEGOTIATION_ID,
        REPLACEMENT_LIFECYCLE_ID,
        { candidate: 'candidate:replacement-lifecycle' }
    );
    assert.equal(
        harness.manager.pendingIce.has(
            harness.manager._iceKey(
                DESCRIPTOR,
                VIEWER,
                INPUT_GENERATION,
                NEGOTIATION_ID,
                LIFECYCLE_ID
            )
        ),
        false,
        'a replacement lifecycle retires queued ICE from the old host incarnation'
    );
    assert.deepEqual(
        harness.manager.pendingIce.get(
            harness.manager._iceKey(
                DESCRIPTOR,
                VIEWER,
                INPUT_GENERATION,
                NEGOTIATION_ID,
                REPLACEMENT_LIFECYCLE_ID
            )
        ),
        [{ candidate: 'candidate:replacement-lifecycle' }]
    );
    assert.equal(harness.manager.pendingIce.size, 1,
        'only the current bounded negotiation and lifecycle route remains');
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

function sharedViewerDocument() {
    return {
        createElement(tagName) {
            return {
                tagName,
                style: {},
                textContent: '',
                tabIndex: -1,
                children: [],
                append(...children) { this.children.push(...children); },
                setAttribute() {},
                addEventListener() {},
                removeEventListener() {},
                focus() {},
                blur() {},
                pause() {},
                play() { return Promise.resolve(); },
                getBoundingClientRect() {
                    return { left: 0, top: 0, width: 640, height: 360 };
                }
            };
        }
    };
}

test('duplicate live descriptors cannot evict hosts or survive stale host callbacks', async () => {
    const harness = managerHarness();
    const first = harness.manager.registerHost(DESCRIPTOR, {
        _gridBrowserPanel: { activeSurfaceId: 'surface-original' }
    }, { entityId: null });
    assert.ok(first);

    // The ordinary desktop -> world placement updates the same registration;
    // it does not construct or replace a host.
    assert.equal(
        harness.manager.setHostEntity(SHARE_ID, 'anchor-original', first),
        true
    );
    assert.equal(first.entityId, 'anchor-original');

    assert.equal(
        harness.manager.canRegisterHost(DESCRIPTOR, { entityId: 'anchor-copy' }),
        false
    );
    assert.equal(harness.manager.registerHost(DESCRIPTOR, {}, {
        entityId: 'anchor-copy'
    }), null);
    assert.equal(harness.manager.hosts.get(SHARE_ID), first,
        'the first anchor remains authoritative');
    assert.equal(
        harness.manager.canCreateViewer(DESCRIPTOR, VIEWER, { entityId: 'foreign-copy' }),
        false,
        'the same local descriptor cannot cross from host to viewer'
    );

    // Rebuilding the same anchor is legitimate. Its old DOM callbacks and
    // disposer are fenced by the exact record identity, and remote viewers
    // must remain in reconnect mode instead of receiving a terminal stop.
    first.viewers.add(VIEWER);
    first.inputGenerations.set(VIEWER, INPUT_GENERATION);
    first.allowControl = true;
    const replacement = harness.manager.registerHost(DESCRIPTOR, {
        _gridBrowserPanel: { activeSurfaceId: 'surface-replacement' }
    }, { entityId: 'anchor-original' });
    assert.ok(replacement);
    assert.notEqual(replacement, first);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(
        harness.sent.some((message) => (
            message.type === SHARED_BROWSER_SIGNAL.state
            && message.payload.sharing === false
        )),
        false
    );
    assert.equal(
        harness.sent.some((message) => (
            message.type === SHARED_BROWSER_SIGNAL.state
            && message.payload.sharing === true
            && message.payload.reconnect === true
        )),
        true
    );
    assert.equal(harness.manager.hosts.get(SHARE_ID), replacement);
    assert.equal(
        await harness.manager.setHostSurface(SHARE_ID, 'surface-stale', first),
        false
    );
    assert.equal(
        await harness.manager.setHostShareEnabled(SHARE_ID, false, first),
        false
    );
    assert.equal(
        await harness.manager.setHostControl(SHARE_ID, true, first),
        false
    );
    assert.equal(
        harness.manager.setHostEntity(SHARE_ID, null, first),
        false
    );
    assert.equal(harness.manager.unregisterHost(SHARE_ID, first), false);
    assert.equal(replacement.surfaceId, 'surface-replacement');
    assert.equal(replacement.shareEnabled, true);
    assert.equal(replacement.allowControl, false, 'a rebuilt panel must obtain fresh control grants');
    assert.equal(replacement.viewers.has(VIEWER), true);
    assert.equal(replacement.entityId, 'anchor-original');
    assert.equal(harness.manager.hosts.get(SHARE_ID), replacement);

    // Removing an owned anchor returns its live window to the desktop. Keep
    // the last anchor identity so undo may restore that exact entity, while a
    // copied anchor with the same descriptor remains rejected.
    assert.equal(
        harness.manager.setHostEntity(SHARE_ID, null, replacement),
        true
    );
    assert.equal(replacement.entityId, null);
    assert.equal(replacement.anchorEntityId, 'anchor-original');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(harness.sent.at(-1).payload.sharing, false);
    assert.equal(
        harness.manager.setHostEntity(SHARE_ID, 'anchor-original', replacement),
        true
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(harness.sent.at(-1).payload.sharing, true);
    assert.equal(harness.sent.at(-1).payload.reconnect, true);
    assert.equal(
        harness.manager.canRegisterHost(DESCRIPTOR, { entityId: 'anchor-original' }),
        true
    );
    assert.equal(
        harness.manager.canRegisterHost(DESCRIPTOR, { entityId: 'anchor-copy' }),
        false
    );
    const restored = harness.manager.registerHost(DESCRIPTOR, {
        _gridBrowserPanel: { activeSurfaceId: 'surface-restored' }
    }, { entityId: 'anchor-original' });
    assert.ok(restored);
    assert.equal(restored.anchorEntityId, 'anchor-original');
    assert.equal(harness.manager.unregisterHost(SHARE_ID, replacement), false);
    assert.equal(harness.manager.unregisterHost(SHARE_ID, restored), true);
});

test('a delayed surface capture cannot publish state after its host is replaced', async () => {
    const harness = managerHarness();
    const capture = deferred();
    const first = harness.manager.registerHost(DESCRIPTOR, {
        _gridBrowserPanel: { activeSurfaceId: 'surface-original' }
    }, { entityId: 'anchor-original' });
    first.stream = {
        getTracks: () => [{ stop() {} }]
    };
    first.captureSurfaceId = 'surface-original';
    first.viewers.add(VIEWER);
    first.inputGenerations.set(VIEWER, INPUT_GENERATION);
    harness.manager._captureHost = async () => capture.promise;

    const pendingSwitch = harness.manager.setHostSurface(
        SHARE_ID,
        'surface-delayed',
        first
    );
    const replacement = harness.manager.registerHost(DESCRIPTOR, {
        _gridBrowserPanel: { activeSurfaceId: 'surface-replacement' }
    }, { entityId: 'anchor-original' });
    assert.ok(replacement);
    await new Promise((resolve) => setImmediate(resolve));
    const sentAfterReplacement = harness.sent.length;
    const oldRevisionAfterReplacement = first.revision;

    capture.resolve(null);
    assert.equal(await pendingSwitch, false);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(harness.manager.hosts.get(SHARE_ID), replacement);
    assert.equal(first.revision, oldRevisionAfterReplacement);
    assert.equal(harness.sent.length, sentAfterReplacement,
        'the stale surface callback sends no replacement-host lifecycle state');
});

test('rapid surface switches finish on the newest capture even while track replacement waits', async () => {
    const harness = managerHarness();
    const replacementStarted = deferred();
    const releaseReplacement = deferred();
    const stopped = new Set();
    const makeTrack = (id) => ({
        id,
        kind: 'video',
        stop() { stopped.add(id); },
        addEventListener() {}
    });
    const trackA = makeTrack('track-a');
    const trackB = makeTrack('track-b');
    const trackC = makeTrack('track-c');
    const streamA = { getTracks: () => [trackA] };
    const streamB = { getTracks: () => [trackB] };
    const streamC = { getTracks: () => [trackC] };
    const replacements = [];
    const sender = {
        track: trackA,
        async replaceTrack(next) {
            replacements.push(next);
            if (next === trackB) {
                replacementStarted.resolve();
                await releaseReplacement.promise;
            }
            this.track = next;
        }
    };
    const host = harness.manager.registerHost(DESCRIPTOR, {
        _gridBrowserPanel: { activeSurfaceId: 'surface-a' }
    }, { entityId: 'anchor-original' });
    host.stream = streamA;
    host.captureSurfaceId = 'surface-a';
    host.viewers.add(VIEWER);
    host.inputGenerations.set(VIEWER, INPUT_GENERATION);
    host.peers.set(VIEWER, {
        pc: {
            getSenders: () => [sender],
            close() {}
        },
        inputGeneration: INPUT_GENERATION,
        negotiationId: NEGOTIATION_ID,
        lifecycleId: host.lifecycleId,
        revision: host.revision
    });
    harness.manager.bridge.prepareCapture = async () => ({ prepared: true });
    const captures = [streamB, streamC];
    harness.manager.mediaDevices = {
        getDisplayMedia: async () => captures.shift()
    };

    const switchToB = harness.manager.setHostSurface(
        SHARE_ID,
        'surface-b',
        host
    );
    await replacementStarted.promise;
    const switchToC = harness.manager.setHostSurface(
        SHARE_ID,
        'surface-c',
        host
    );
    releaseReplacement.resolve();

    assert.equal(await switchToB, false,
        'the superseded B switch cannot claim the later C surface');
    assert.equal(await switchToC, true);
    assert.equal(host.surfaceId, 'surface-c');
    assert.equal(host.captureSurfaceId, 'surface-c');
    assert.equal(host.stream, streamC);
    assert.equal(sender.track, trackC);
    assert.equal(replacements.includes(trackB), true);
    assert.equal(replacements.at(-1), trackC);
    assert.equal(stopped.has('track-a'), true);
    assert.equal(stopped.has('track-b'), true);
    assert.equal(stopped.has('track-c'), false);
    harness.manager.destroy({ notify: false });
});

test('a successful surface switch rejects old-page input and forces media reconnect', async () => {
    const harness = managerHarness();
    const replacementStarted = deferred();
    const releaseReplacement = deferred();
    let oldStopped = false;
    let replacementStopped = false;
    let peerClosed = false;
    const oldTrack = {
        kind: 'video',
        stop() { oldStopped = true; }
    };
    const replacementTrack = {
        kind: 'video',
        stop() { replacementStopped = true; },
        addEventListener() {}
    };
    const sender = {
        track: oldTrack,
        async replaceTrack(next) {
            replacementStarted.resolve();
            await releaseReplacement.promise;
            this.track = next;
        }
    };
    const host = harness.manager.registerHost(DESCRIPTOR, {
        _gridBrowserPanel: { activeSurfaceId: 'surface-old' }
    }, { entityId: 'anchor-original' });
    host.lifecycleId = LIFECYCLE_ID;
    host.allowControl = true;
    host.stream = { getTracks: () => [oldTrack] };
    host.captureSurfaceId = 'surface-old';
    host.viewers.add(VIEWER);
    host.inputGenerations.set(VIEWER, INPUT_GENERATION);
    host.negotiations.set(VIEWER, NEGOTIATION_ID);
    host.peers.set(VIEWER, {
        pc: {
            getSenders: () => [sender],
            close() { peerClosed = true; }
        },
        inputGeneration: INPUT_GENERATION,
        negotiationId: NEGOTIATION_ID,
        lifecycleId: LIFECYCLE_ID,
        revision: host.revision
    });
    harness.manager.bridge.prepareCapture = async () => ({ prepared: true });
    harness.manager.mediaDevices = {
        getDisplayMedia: async () => ({ getTracks: () => [replacementTrack] })
    };

    const switching = harness.manager.setHostSurface(
        SHARE_ID,
        'surface-replacement',
        host
    );
    await replacementStarted.promise;
    assert.equal(host.negotiations.has(VIEWER), false,
        'the old input route is invalidated before replacement reaches the viewer');
    assert.equal(await harness.manager._onInput(verifiedEvent(inputEnvelope(1))), false);
    assert.equal(harness.dispatched.length, 0,
        'delayed input from the old page cannot land on the replacement surface');

    releaseReplacement.resolve();
    assert.equal(await switching, true);
    assert.equal(host.captureSurfaceId, 'surface-replacement');
    assert.equal(sender.track, replacementTrack);
    assert.equal(oldStopped, true);
    assert.equal(replacementStopped, false);
    assert.equal(peerClosed, true);
    assert.equal(host.peers.size, 0);
    assert.equal(
        harness.sent.some((message) => (
            message.type === SHARED_BROWSER_SIGNAL.state
            && message.payload.reconnect === true
            && message.payload.sharing === true
        )),
        true,
        'viewers receive an explicit reconnect boundary after a successful tab switch'
    );
    harness.manager.destroy({ notify: false });
});

test('failed track replacement stops both the old and replacement captures', async () => {
    const harness = managerHarness();
    let oldStopped = false;
    let replacementStopped = false;
    const oldTrack = {
        kind: 'video',
        stop() { oldStopped = true; }
    };
    const replacementTrack = {
        kind: 'video',
        stop() { replacementStopped = true; },
        addEventListener() {}
    };
    const host = harness.manager.registerHost(DESCRIPTOR, {
        _gridBrowserPanel: { activeSurfaceId: 'surface-old' }
    }, { entityId: 'anchor-original' });
    host.stream = { getTracks: () => [oldTrack] };
    host.captureSurfaceId = 'surface-old';
    host.peers.set(VIEWER, {
        pc: {
            getSenders: () => [{
                track: oldTrack,
                async replaceTrack() {
                    throw new Error('replace failed');
                }
            }],
            close() {}
        },
        inputGeneration: INPUT_GENERATION,
        negotiationId: NEGOTIATION_ID,
        lifecycleId: host.lifecycleId,
        revision: host.revision
    });
    harness.manager.bridge.prepareCapture = async () => ({ prepared: true });
    harness.manager.mediaDevices = {
        getDisplayMedia: async () => ({ getTracks: () => [replacementTrack] })
    };
    const previousWarn = console.warn;
    console.warn = () => {};
    try {
        assert.equal(await harness.manager.setHostSurface(
            SHARE_ID,
            'surface-replacement',
            host
        ), true);
    } finally {
        console.warn = previousWarn;
    }

    assert.equal(oldStopped, true);
    assert.equal(replacementStopped, true);
    assert.equal(host.stream, null);
    assert.equal(host.captureSurfaceId, null);
    harness.manager.destroy({ notify: false });
});

test('disposing a placed host with a surviving anchor keeps viewers reconnecting', async (t) => {
    const harness = managerHarness();
    harness.modules.set('core.entities', {
        api: {
            get(entityId) {
                return entityId === 'anchor-original' ? { id: entityId } : null;
            }
        }
    });
    const content = {};
    const registration = harness.manager.registerHost(
        DESCRIPTOR,
        content,
        { entityId: 'anchor-original' }
    );
    registration.viewers.add(VIEWER);
    registration.inputGenerations.set(VIEWER, INPUT_GENERATION);

    const previousPanelContents = browserModule.panelContents;
    browserModule.panelContents = new Set();
    t.after(() => {
        browserModule.panelContents = previousPanelContents;
        harness.manager.destroy({ notify: false });
    });

    const options = browserModule._sharedWindowOptions(content, DESCRIPTOR, {
        owner: true,
        manager: harness.manager,
        registration
    });
    assert.equal(
        harness.manager.isHostAnchorLive(SHARE_ID, registration),
        true
    );
    options.onDispose();
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(harness.manager.hosts.has(SHARE_ID), false);
    assert.equal(
        harness.sent.some((message) => (
            message.type === SHARED_BROWSER_SIGNAL.state
            && message.payload.reconnect === true
            && message.payload.sharing === true
        )),
        true
    );
});

test('paused host state and known viewers survive UI and module rebuilds', async () => {
    const harness = managerHarness();
    const first = harness.manager.registerHost(
        DESCRIPTOR,
        {},
        { entityId: 'anchor-original' }
    );
    first.shareEnabled = false;
    first.allowControl = false;
    first.viewers.add(VIEWER);
    first.inputGenerations.set(VIEWER, INPUT_GENERATION);

    const replacement = harness.manager.registerHost(
        DESCRIPTOR,
        {},
        { entityId: 'anchor-original' }
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(replacement.shareEnabled, false);
    assert.equal(replacement.allowControl, false);
    assert.equal(replacement.viewers.has(VIEWER), true);
    assert.equal(harness.sent.at(-1).payload.sharing, false);
    assert.equal(harness.sent.at(-1).payload.reconnect, true);
    assert.equal(harness.sent.at(-1).payload.status, 'Host reconnecting…');

    const reloadHosts = harness.manager.captureReloadState();
    assert.equal(reloadHosts[0].lifecycleId, replacement.lifecycleId,
        'a hot rebuild carries the same host lifecycle epoch');
    const reloaded = new SharedBrowserManager(harness.manager.grid, { reloadHosts });
    assert.equal(
        reloaded.canRegisterHost(DESCRIPTOR, { entityId: 'anchor-copy' }),
        false,
        'the carried descriptor stays reserved for its original anchor'
    );
    const restored = reloaded.registerHost(
        DESCRIPTOR,
        {},
        { entityId: 'anchor-original' }
    );
    assert.ok(restored);
    assert.equal(restored.shareEnabled, false);
    assert.equal(restored.allowControl, false);
    assert.equal(restored.lifecycleId, replacement.lifecycleId);
    assert.deepEqual([...restored.viewers], [VIEWER]);

    assert.equal(await reloaded.setHostShareEnabled(SHARE_ID, true, restored), true);
    assert.equal(restored.shareEnabled, true);
    harness.manager.destroy({ notify: false });
    reloaded.destroy({ notify: false });
});

test('duplicate viewer descriptors are rejected before build and stale disposal is fenced', async () => {
    const harness = managerHarness();
    harness.manager.document = sharedViewerDocument();
    // This manager is acting as the foreign viewer in this test.
    harness.modules.set('core.users', {
        api: { getCurrentUser: () => ({ publicKey: VIEWER }) }
    });

    const firstContent = harness.manager.createViewer(
        DESCRIPTOR,
        OWNER,
        { entityId: 'anchor-original' }
    );
    const first = firstContent?._gridSharedBrowserRegistration;
    assert.ok(first);
    assert.equal(
        harness.manager.canCreateViewer(DESCRIPTOR, OWNER, { entityId: 'anchor-copy' }),
        false
    );
    assert.equal(
        harness.manager.createViewer(DESCRIPTOR, OWNER, { entityId: 'anchor-copy' }),
        null
    );
    assert.equal(harness.manager.viewers.get(SHARE_ID), first);
    assert.equal(
        harness.manager.canRegisterHost(DESCRIPTOR, { entityId: 'local-copy' }),
        false,
        'the same local descriptor cannot cross from viewer to host'
    );

    const replacementContent = harness.manager.createViewer(
        DESCRIPTOR,
        OWNER,
        { entityId: 'anchor-original' }
    );
    const replacement = replacementContent?._gridSharedBrowserRegistration;
    assert.ok(replacement);
    assert.notEqual(replacement, first);
    assert.equal(harness.manager.unregisterViewer(SHARE_ID, first), false);
    assert.equal(harness.manager.viewers.get(SHARE_ID), replacement);
    replacement.allowControl = true;
    assert.equal(
        harness.manager._queueViewerInput(SHARE_ID, {
            type: 'pointerDown',
            x: 0.5,
            y: 0.5,
            button: 0,
            buttons: 1,
            modifiers: {}
        }, first),
        false,
        'a stale viewer controller cannot send through its successor'
    );
    assert.equal(harness.manager.unregisterViewer(SHARE_ID, replacement), true);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(harness.manager.timers.size, 0);
});

test('stale request completion cannot overwrite or retry a newer negotiation', async () => {
    const harness = managerHarness();
    const sends = [];
    harness.modules.get('core.network').api.sendSignedToPublicKey = (
        publicKey,
        type,
        payload
    ) => {
        const result = deferred();
        sends.push({ publicKey, type, payload, result });
        return result.promise;
    };
    const states = [];
    const viewer = {
        descriptor: DESCRIPTOR,
        ownerKey: OWNER,
        controller: {
            setStream() {},
            setState(state) { states.push(state); },
            destroy() {}
        },
        pc: null,
        sequence: 0,
        sendChain: Promise.resolve(),
        requestedAt: 0,
        retryTimer: null,
        retryMs: 1_500,
        inputGeneration: INPUT_GENERATION,
        negotiationId: null,
        negotiationLifecycleId: null,
        lifecycleId: null,
        revision: 0,
        peerRevision: null,
        peerNegotiationId: null,
        peerLifecycleId: null,
        sharing: true,
        allowControl: false,
        resumeOnOwnerJoin: false
    };
    harness.manager.viewers.set(SHARE_ID, viewer);

    harness.manager._requestViewer(viewer);
    const firstNegotiation = viewer.negotiationId;
    viewer.requestedAt = 0;
    harness.manager._requestViewer(viewer);
    const secondNegotiation = viewer.negotiationId;
    assert.notEqual(secondNegotiation, firstNegotiation);

    sends[0].result.resolve(false);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(harness.manager.timers.size, 0,
        'the stale request cannot arm the current negotiation retry');
    assert.equal(states.at(-1).status, 'Requesting live view…');

    viewer.pc = new FakePeerConnection();
    viewer.peerRevision = 1;
    viewer.peerNegotiationId = secondNegotiation;
    viewer.controller.setState({ status: 'Connecting media…' });
    sends[1].result.resolve(false);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(harness.manager.timers.size, 0,
        'a settled request cannot overwrite or retry its accepted offer');
    assert.equal(states.at(-1).status, 'Connecting media…');
    assert.equal(viewer.negotiationId, secondNegotiation);
    harness.manager.viewers.clear();
    harness.manager.destroy({ notify: false });
});

test('a new request retires the old peer before its failure can clear the new nonce', async () => {
    const harness = managerHarness();
    harness.manager.RTCPeerConnection = FakePeerConnection;
    const viewer = {
        descriptor: DESCRIPTOR,
        ownerKey: OWNER,
        controller: {
            setStream() {},
            setState() {},
            destroy() {}
        },
        pc: null,
        sequence: 0,
        sendChain: Promise.resolve(),
        requestedAt: 0,
        retryTimer: null,
        retryMs: 1_500,
        inputGeneration: INPUT_GENERATION,
        negotiationId: NEGOTIATION_ID,
        negotiationLifecycleId: null,
        lifecycleId: null,
        revision: 0,
        peerRevision: null,
        peerNegotiationId: null,
        peerLifecycleId: null,
        sharing: true,
        allowControl: false,
        resumeOnOwnerJoin: false
    };
    harness.manager.viewers.set(SHARE_ID, viewer);
    assert.equal(await harness.manager._onOffer(verifiedEvent({
        ...DESCRIPTOR,
        inputGeneration: INPUT_GENERATION,
        negotiationId: NEGOTIATION_ID,
        lifecycleId: LIFECYCLE_ID,
        revision: 1,
        sdp: 'owner-offer',
        sharing: true,
        allowControl: false
    }, {
        signer: OWNER,
        fromPeerId: 'peer-owner'
    })), true);
    const oldPc = viewer.pc;

    viewer.requestedAt = 0;
    harness.manager._requestViewer(viewer);
    const newNegotiation = viewer.negotiationId;
    assert.notEqual(newNegotiation, NEGOTIATION_ID);
    assert.equal(oldPc.closed, true);
    assert.equal(viewer.pc, null);

    oldPc.connectionState = 'failed';
    oldPc.onconnectionstatechange();
    assert.equal(viewer.negotiationId, newNegotiation);
    await new Promise((resolve) => setImmediate(resolve));
    harness.manager.destroy({ notify: false });
});

test('a proactive request replaces an armed retry without losing the next retry', async () => {
    const harness = managerHarness();
    const oldPc = new FakePeerConnection();
    const oldTimer = setTimeout(() => {}, 60_000);
    const viewer = {
        descriptor: DESCRIPTOR,
        ownerKey: OWNER,
        controller: {
            setStream() {},
            setState() {},
            destroy() {}
        },
        pc: oldPc,
        sequence: 0,
        sendChain: Promise.resolve(),
        requestedAt: 0,
        retryTimer: oldTimer,
        retryMs: 1_500,
        inputGeneration: INPUT_GENERATION,
        negotiationId: NEGOTIATION_ID,
        negotiationLifecycleId: LIFECYCLE_ID,
        probeNegotiationId: null,
        lifecycleId: LIFECYCLE_ID,
        revision: 1,
        peerRevision: 1,
        peerNegotiationId: NEGOTIATION_ID,
        peerLifecycleId: LIFECYCLE_ID,
        sharing: true,
        allowControl: false,
        resumeOnOwnerJoin: false
    };
    harness.manager.viewers.set(SHARE_ID, viewer);
    harness.manager.timers.add(oldTimer);

    harness.manager._requestViewer(viewer);
    const replacementNegotiationId = viewer.negotiationId;
    assert.notEqual(replacementNegotiationId, NEGOTIATION_ID);
    assert.equal(oldPc.closed, true);
    assert.equal(viewer.retryTimer, null,
        'the proactive request clears the older retry before it can fire');
    assert.equal(harness.manager.timers.has(oldTimer), false);

    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(viewer.retryTimer,
        'the replacement request arms its own full retry after send completion');
    assert.notEqual(viewer.retryTimer, oldTimer);
    assert.equal(harness.manager.timers.has(viewer.retryTimer), true);
    assert.equal(viewer.negotiationId, replacementNegotiationId);
    harness.manager.destroy({ notify: false });
});

test('a reconnect revokes old control until the current host response grants it', async () => {
    const harness = managerHarness();
    harness.manager.RTCPeerConnection = FakePeerConnection;
    harness.modules.set('core.users', {
        api: { getCurrentUser: () => ({ publicKey: VIEWER }) }
    });
    const states = [];
    const viewer = {
        descriptor: DESCRIPTOR,
        ownerKey: OWNER,
        controller: {
            setStream() {},
            setState(state) { states.push(state); },
            destroy() {}
        },
        pc: new FakePeerConnection(),
        sequence: 4,
        sendChain: Promise.resolve(),
        requestedAt: 0,
        retryTimer: null,
        retryMs: 1_500,
        inputGeneration: INPUT_GENERATION,
        negotiationId: NEGOTIATION_ID,
        negotiationLifecycleId: LIFECYCLE_ID,
        probeNegotiationId: null,
        lifecycleId: LIFECYCLE_ID,
        revision: 1,
        peerRevision: 1,
        peerNegotiationId: NEGOTIATION_ID,
        peerLifecycleId: LIFECYCLE_ID,
        sharing: true,
        allowControl: true,
        mediaReady: true,
        resumeOnOwnerJoin: false
    };
    harness.manager.viewers.set(SHARE_ID, viewer);

    harness.manager._requestViewer(viewer);
    const currentNegotiationId = viewer.negotiationId;
    assert.notEqual(currentNegotiationId, NEGOTIATION_ID);
    assert.equal(viewer.allowControl, false);
    assert.equal(viewer.mediaReady, false);
    assert.equal(states.at(-1).allowControl, false,
        'the controller disables input in the same turn that reconnect begins');
    assert.equal(harness.manager._queueViewerInput(SHARE_ID, {
        type: 'pointerDown',
        x: 0.5,
        y: 0.5,
        button: 0,
        buttons: 1,
        modifiers: {}
    }, viewer), false);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(
        harness.sent.some((message) => message.type === SHARED_BROWSER_SIGNAL.input),
        false,
        'a click before the new offer cannot queue under the old control grant'
    );

    assert.equal(await harness.manager._onOffer(verifiedEvent({
        ...DESCRIPTOR,
        inputGeneration: INPUT_GENERATION,
        negotiationId: currentNegotiationId,
        lifecycleId: LIFECYCLE_ID,
        revision: 2,
        sdp: 'current-host-offer',
        sharing: true,
        allowControl: true
    }, {
        signer: OWNER,
        fromPeerId: 'peer-owner'
    })), true);
    assert.equal(viewer.allowControl, true,
        'only the accepted current response restores remote control');
    assert.equal(viewer.mediaReady, false);
    assert.equal(harness.manager._queueViewerInput(SHARE_ID, {
        type: 'pointerDown',
        x: 0.5,
        y: 0.5,
        button: 0,
        buttons: 1,
        modifiers: {}
    }, viewer), false,
    'the control grant cannot target a surface until current video is rendered');

    const stream = {
        id: 'current-owner-video',
        getVideoTracks: () => [{ kind: 'video' }]
    };
    viewer.pc.ontrack({
        track: { kind: 'video' },
        streams: [stream]
    });
    assert.equal(viewer.mediaReady, true);
    assert.equal(harness.manager._queueViewerInput(SHARE_ID, {
        type: 'pointerDown',
        x: 0.5,
        y: 0.5,
        button: 0,
        buttons: 1,
        modifiers: {}
    }, viewer), true);
    await viewer.sendChain;
    assert.equal(
        harness.sent.filter(
            (message) => message.type === SHARED_BROWSER_SIGNAL.input
        ).length,
        1
    );

    viewer.requestedAt = 0;
    harness.manager._requestViewer(viewer);
    assert.equal(viewer.mediaReady, false,
        'the next reconnect immediately retires the old rendered surface');
    assert.equal(viewer.allowControl, false);
    harness.manager.destroy({ notify: false });
});

test('a stale-epoch viewer close cleans up its current restarted-host request', async () => {
    const harness = managerHarness();
    harness.manager.RTCPeerConnection = FakePeerConnection;
    const capture = deferred();
    let captureStopped = false;
    harness.manager.bridge.prepareCapture = async () => ({ prepared: true });
    harness.manager.mediaDevices = {
        getDisplayMedia: async () => await capture.promise
    };
    const host = {
        descriptor: DESCRIPTOR,
        entityId: 'window-entity',
        shareEnabled: true,
        allowControl: false,
        lifecycleId: REPLACEMENT_LIFECYCLE_ID,
        surfaceId: 'opaque-surface',
        peers: new Map(),
        viewers: new Set(),
        inputGenerations: new Map(),
        inputGate: createSharedBrowserInputGate()
    };
    harness.manager.hosts.set(SHARE_ID, host);
    const request = harness.manager._onRequest(verifiedEvent({
        ...DESCRIPTOR,
        inputGeneration: INPUT_GENERATION,
        negotiationId: REPLACEMENT_NEGOTIATION_ID
    }));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(host.viewers.has(VIEWER), true);
    assert.equal(host.negotiations.get(VIEWER), REPLACEMENT_NEGOTIATION_ID);

    const viewer = {
        descriptor: DESCRIPTOR,
        ownerKey: OWNER,
        inputGeneration: INPUT_GENERATION,
        negotiationId: REPLACEMENT_NEGOTIATION_ID,
        negotiationLifecycleId: null,
        probeNegotiationId: null,
        lifecycleId: LIFECYCLE_ID,
        revision: 9,
        peerRevision: null,
        peerNegotiationId: null,
        peerLifecycleId: null,
        sharing: true,
        allowControl: false,
        sequence: 0,
        sendChain: Promise.resolve(),
        requestedAt: Date.now(),
        retryTimer: null,
        retryMs: 1_500,
        pc: null,
        controller: {
            setStream() {},
            setState() {},
            destroy() {}
        }
    };
    harness.manager.viewers.set(SHARE_ID, viewer);
    assert.equal(harness.manager.unregisterViewer(SHARE_ID, viewer), true);
    const leave = harness.sent.find(
        (message) => message.type === SHARED_BROWSER_SIGNAL.leave
    );
    assert.ok(leave);
    assert.equal(leave.payload.inputGeneration, INPUT_GENERATION);
    assert.equal(leave.payload.negotiationId, REPLACEMENT_NEGOTIATION_ID);
    assert.equal('lifecycleId' in leave.payload, false,
        'the old lifecycle is omitted until the current negotiation accepts the restarted host');
    assert.equal(harness.manager._onLeave(verifiedEvent(leave.payload)), true);

    capture.resolve({
        getTracks: () => [{
            kind: 'video',
            stop() { captureStopped = true; },
            addEventListener() {}
        }]
    });
    assert.equal(await request, false);
    assert.equal(host.viewers.size, 0);
    assert.equal(host.peers.size, 0);
    assert.equal(host.inputGenerations.size, 0);
    assert.equal(host.negotiations.size, 0);
    assert.equal(host.stream, null);
    assert.equal(host.capturePromise, null);
    assert.equal(captureStopped, true);
    harness.manager.destroy({ notify: false });
});

test('remote input requires control permission, colocation, generation, and sequence', async () => {
    const harness = managerHarness();
    const host = {
        descriptor: DESCRIPTOR,
        entityId: 'window-entity',
        shareEnabled: true,
        allowControl: false,
        lifecycleId: LIFECYCLE_ID,
        surfaceId: 'opaque-surface',
        peers: new Map([[VIEWER, {
            pc: new FakePeerConnection(),
            inputGeneration: INPUT_GENERATION,
            negotiationId: NEGOTIATION_ID,
            lifecycleId: LIFECYCLE_ID
        }]]),
        viewers: new Set(),
        inputGenerations: new Map([[VIEWER, INPUT_GENERATION]]),
        inputSequences: new Map(),
        negotiations: new Map([[VIEWER, NEGOTIATION_ID]]),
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

test('hot host rebuild carries input ordering while rebinding the media negotiation', async () => {
    const harness = managerHarness();
    const first = harness.manager.registerHost(DESCRIPTOR, {
        _gridBrowserPanel: { activeSurfaceId: 'surface-original' }
    }, { entityId: 'anchor-original' });
    first.lifecycleId = LIFECYCLE_ID;
    first.allowControl = true;
    first.viewers.add(VIEWER);
    first.inputGenerations.set(VIEWER, INPUT_GENERATION);
    first.negotiations.set(VIEWER, NEGOTIATION_ID);
    first.peers.set(VIEWER, {
        pc: new FakePeerConnection(),
        inputGeneration: INPUT_GENERATION,
        negotiationId: NEGOTIATION_ID,
        lifecycleId: LIFECYCLE_ID,
        revision: first.revision
    });

    assert.equal(await harness.manager._onInput(verifiedEvent(inputEnvelope(7))), true);
    assert.equal(first.inputSequences.get(VIEWER), 7);
    assert.deepEqual(
        harness.manager.captureReloadState()[0].inputSequences,
        [[VIEWER, 7]]
    );

    const replacement = harness.manager.registerHost(DESCRIPTOR, {
        _gridBrowserPanel: { activeSurfaceId: 'surface-original' }
    }, { entityId: 'anchor-original' });
    assert.ok(replacement);
    assert.equal(replacement.lifecycleId, LIFECYCLE_ID);
    assert.equal(replacement.inputGenerations.get(VIEWER), INPUT_GENERATION);
    assert.equal(replacement.inputSequences.get(VIEWER), 7);
    assert.equal(replacement.allowControl, false);
    // Simulate the owner granting control again. Sequence checks must still
    // reject the pre-rebuild input even after this fresh grant.
    replacement.allowControl = true;
    replacement.negotiations.set(VIEWER, REPLACEMENT_NEGOTIATION_ID);
    replacement.peers.set(VIEWER, {
        pc: new FakePeerConnection(),
        inputGeneration: INPUT_GENERATION,
        negotiationId: REPLACEMENT_NEGOTIATION_ID,
        lifecycleId: LIFECYCLE_ID,
        revision: replacement.revision
    });

    assert.equal(await harness.manager._onInput(verifiedEvent(inputEnvelope(7, {
        negotiationId: REPLACEMENT_NEGOTIATION_ID
    }))), false, 'replay of the last pre-rebuild input remains rejected');
    assert.equal(await harness.manager._onInput(verifiedEvent(inputEnvelope(8, {
        negotiationId: NEGOTIATION_ID
    }))), false, 'a delayed next input cannot use the pre-rebuild negotiation');
    assert.equal(await harness.manager._onInput(verifiedEvent(inputEnvelope(9, {
        negotiationId: REPLACEMENT_NEGOTIATION_ID
    }))), true);
    assert.equal(replacement.inputSequences.get(VIEWER), 9);
    assert.deepEqual(
        harness.dispatched.map((entry) => entry.envelope.sequence),
        [7, 9]
    );
    harness.manager.destroy({ notify: false });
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

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((onResolve, onReject) => {
        resolve = onResolve;
        reject = onReject;
    });
    return { promise, resolve, reject };
}

test('view negotiation and ICE use signed targeted signaling and clean up on leave', async () => {
    const harness = managerHarness();
    harness.manager.RTCPeerConnection = FakePeerConnection;
    const videoTrack = { kind: 'video', stop() {} };
    const audioTrack = { kind: 'audio', stop() {} };
    harness.manager._captureHost = async (host) => {
        host.stream = {
            getTracks: () => [videoTrack, audioTrack]
        };
        host.captureSurfaceId = host.surfaceId;
        return host.stream;
    };
    const host = {
        descriptor: DESCRIPTOR,
        entityId: 'window-entity',
        shareEnabled: true,
        allowControl: false,
        lifecycleId: LIFECYCLE_ID,
        surfaceId: 'opaque-surface',
        peers: new Map(),
        viewers: new Set(),
        inputGenerations: new Map(),
        inputGate: createSharedBrowserInputGate()
    };
    harness.manager.hosts.set(SHARE_ID, host);

    assert.equal(await harness.manager._onRequest(verifiedEvent({
        ...DESCRIPTOR,
        inputGeneration: INPUT_GENERATION,
        negotiationId: NEGOTIATION_ID
    })), true);
    assert.equal(host.peers.has(VIEWER), true);
    assert.deepEqual(
        harness.sent.map((message) => message.type),
        [SHARED_BROWSER_SIGNAL.offer, SHARED_BROWSER_SIGNAL.state]
    );
    assert.equal(harness.sent[0].publicKey, VIEWER);
    assert.equal(harness.sent[0].payload.sdp, 'host-offer');
    assert.equal(harness.sent[0].payload.inputGeneration, INPUT_GENERATION);
    assert.equal(harness.sent[0].payload.negotiationId, NEGOTIATION_ID);
    assert.equal(harness.sent[0].payload.lifecycleId, LIFECYCLE_ID);
    const offerRevision = harness.sent[0].payload.revision;
    assert.equal(Number.isSafeInteger(offerRevision), true);
    assert.equal(await harness.manager._onRequest(verifiedEvent({
        ...DESCRIPTOR,
        inputGeneration: INPUT_GENERATION,
        negotiationId: NEGOTIATION_ID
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
        inputGeneration: INPUT_GENERATION,
        negotiationId: NEGOTIATION_ID,
        lifecycleId: LIFECYCLE_ID,
        revision: offerRevision,
        candidate: { candidate: 'ice' }
    })), true);
    assert.deepEqual(host.peers.get(VIEWER).pc.candidates, [],
        'ICE waits until the answer installs a remote description');
    assert.equal(await harness.manager._onAnswer(verifiedEvent({
        ...DESCRIPTOR,
        inputGeneration: INPUT_GENERATION,
        negotiationId: NEGOTIATION_ID,
        lifecycleId: LIFECYCLE_ID,
        revision: offerRevision,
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

    assert.equal(harness.manager._onLeave(verifiedEvent({
        ...DESCRIPTOR,
        inputGeneration: INPUT_GENERATION,
        lifecycleId: LIFECYCLE_ID
    })), true);
    assert.equal(host.peers.size, 0);
    assert.equal(host.viewers.size, 0);
});

test('a delayed leave from a replaced viewer cannot close its successor', async () => {
    const harness = managerHarness();
    harness.manager.RTCPeerConnection = FakePeerConnection;
    harness.manager._captureHost = async (host) => {
        host.stream = {
            getTracks: () => [{ kind: 'video', stop() {} }]
        };
        host.captureSurfaceId = host.surfaceId;
        return host.stream;
    };
    const host = {
        descriptor: DESCRIPTOR,
        entityId: 'window-entity',
        shareEnabled: true,
        allowControl: false,
        lifecycleId: LIFECYCLE_ID,
        surfaceId: 'opaque-surface',
        peers: new Map(),
        viewers: new Set(),
        inputGenerations: new Map(),
        inputGate: createSharedBrowserInputGate()
    };
    harness.manager.hosts.set(SHARE_ID, host);

    assert.equal(await harness.manager._onRequest(verifiedEvent({
        ...DESCRIPTOR,
        inputGeneration: INPUT_GENERATION,
        negotiationId: NEGOTIATION_ID
    })), true);
    const replacementGeneration = 'replacement_input_generation_123456';
    assert.equal(await harness.manager._onRequest(verifiedEvent({
        ...DESCRIPTOR,
        inputGeneration: replacementGeneration,
        negotiationId: REPLACEMENT_NEGOTIATION_ID
    }, {
        timestamp: 11_000,
        receivedNetworkAt: 11_010
    })), true);
    const replacementPeer = host.peers.get(VIEWER).pc;

    assert.equal(harness.manager._onLeave(verifiedEvent({
        ...DESCRIPTOR,
        inputGeneration: INPUT_GENERATION,
        lifecycleId: LIFECYCLE_ID
    }, {
        timestamp: 10_500,
        receivedNetworkAt: 11_020
    })), false);
    assert.equal(host.viewers.has(VIEWER), true);
    assert.equal(host.peers.get(VIEWER).pc, replacementPeer);
    assert.equal(replacementPeer.closed, false);

    assert.equal(harness.manager._onLeave(verifiedEvent({
        ...DESCRIPTOR,
        inputGeneration: replacementGeneration,
        lifecycleId: LIFECYCLE_ID
    }, {
        timestamp: 11_100,
        receivedNetworkAt: 11_110
    })), true);
    assert.equal(replacementPeer.closed, true);
    assert.equal(host.viewers.has(VIEWER), false);
});

test('view request replay protection follows sender, input, and receiver clock epochs', async () => {
    const harness = managerHarness();
    harness.manager.RTCPeerConnection = FakePeerConnection;
    harness.manager._captureHost = async (host) => {
        host.stream = {
            getTracks: () => [{ kind: 'video', stop() {} }]
        };
        host.captureSurfaceId = host.surfaceId;
        return host.stream;
    };
    const host = {
        descriptor: DESCRIPTOR,
        entityId: 'window-entity',
        shareEnabled: true,
        allowControl: false,
        lifecycleId: LIFECYCLE_ID,
        surfaceId: 'opaque-surface',
        peers: new Map(),
        viewers: new Set(),
        inputGenerations: new Map(),
        inputGate: createSharedBrowserInputGate()
    };
    harness.manager.hosts.set(SHARE_ID, host);
    const request = (inputGeneration, overrides, negotiationId = NEGOTIATION_ID) => verifiedEvent({
        ...DESCRIPTOR,
        inputGeneration,
        negotiationId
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
    }, REPLACEMENT_NEGOTIATION_ID)), true,
    'a migrated sender clock may restart at an earlier timestamp');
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
    }, 'negotiation_new_input_1234567890')), true,
    'a fresh input generation may restart its signed timestamp');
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
    }, 'negotiation_new_clock_1234567890')), true,
    'a new receiver clock domain resets only the receiver-time throttle');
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
        lifecycleId: LIFECYCLE_ID,
        surfaceId: 'opaque-surface',
        peers: new Map([[VIEWER, { pc, lifecycleId: LIFECYCLE_ID }]]),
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

test('a nonterminal host rebuild closes a viewer peer and requests immediately', async () => {
    const harness = managerHarness();
    let closed = false;
    const states = [];
    const viewer = {
        descriptor: DESCRIPTOR,
        ownerKey: OWNER,
        entityId: 'window-entity',
        inputGeneration: INPUT_GENERATION,
        controller: {
            setStream() {},
            setState(state) { states.push(state); },
            destroy() {}
        },
        pc: {
            close() { closed = true; }
        },
        sequence: 0,
        sendChain: Promise.resolve(),
        requestedAt: Date.now(),
        retryTimer: null,
        retryMs: 15_000,
        negotiationId: NEGOTIATION_ID,
        negotiationLifecycleId: LIFECYCLE_ID,
        probeNegotiationId: null,
        lifecycleId: LIFECYCLE_ID,
        revision: 1,
        peerRevision: 1,
        peerNegotiationId: NEGOTIATION_ID,
        peerLifecycleId: LIFECYCLE_ID,
        sharing: true,
        allowControl: true
    };
    harness.manager.viewers.set(SHARE_ID, viewer);

    assert.equal(await harness.manager._onState(verifiedEvent({
        ...DESCRIPTOR,
        inputGeneration: INPUT_GENERATION,
        lifecycleId: LIFECYCLE_ID,
        revision: 2,
        sharing: true,
        allowControl: true,
        reconnect: true,
        status: 'Host reconnecting…'
    }, {
        signer: OWNER,
        fromPeerId: 'peer-owner'
    })), true);
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(closed, true);
    assert.equal(viewer.pc, null);
    assert.equal(viewer.requestedAt > 0, true);
    assert.equal(viewer.retryMs, 3_000);
    assert.equal(states.at(-1).status, 'Requesting live view…');
    assert.equal(
        harness.sent.some((message) => (
            message.type === SHARED_BROWSER_SIGNAL.request
            && message.publicKey === OWNER
            && message.payload.inputGeneration === INPUT_GENERATION
        )),
        true
    );
    harness.manager.destroy({ notify: false });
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
        inputGeneration: INPUT_GENERATION,
        negotiationId: NEGOTIATION_ID,
        negotiationLifecycleId: null,
        lifecycleId: null,
        revision: 0,
        peerRevision: null,
        peerNegotiationId: null,
        peerLifecycleId: null,
        sharing: true,
        allowControl: false
    };
    harness.manager.viewers.set(SHARE_ID, viewer);
    const offer = {
        ...DESCRIPTOR,
        inputGeneration: INPUT_GENERATION,
        negotiationId: NEGOTIATION_ID,
        lifecycleId: LIFECYCLE_ID,
        revision: 1,
        sdp: 'owner-offer',
        sharing: true,
        allowControl: true
    };

    assert.equal(await harness.manager._onOffer(verifiedEvent(offer)), false,
        'a different verified signer is still not the anchor owner');
    assert.equal(await harness.manager._onIce(verifiedEvent({
        ...DESCRIPTOR,
        inputGeneration: INPUT_GENERATION,
        negotiationId: NEGOTIATION_ID,
        lifecycleId: LIFECYCLE_ID,
        revision: 1,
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

test('an equal-revision reconnect state cannot replace the peer established by its offer', async () => {
    const harness = managerHarness();
    harness.manager.RTCPeerConnection = FakePeerConnection;
    const states = [];
    const viewer = {
        descriptor: DESCRIPTOR,
        ownerKey: OWNER,
        controller: {
            setStream() {},
            setState(state) { states.push(state); },
            destroy() {}
        },
        pc: null,
        sequence: 0,
        sendChain: Promise.resolve(),
        requestedAt: Date.now(),
        retryTimer: null,
        retryMs: 1_500,
        inputGeneration: INPUT_GENERATION,
        negotiationId: NEGOTIATION_ID,
        negotiationLifecycleId: LIFECYCLE_ID,
        probeNegotiationId: null,
        lifecycleId: LIFECYCLE_ID,
        revision: 4,
        reconnectLifecycleId: LIFECYCLE_ID,
        reconnectRevision: 4,
        peerRevision: null,
        peerNegotiationId: null,
        peerLifecycleId: null,
        sharing: true,
        allowControl: false,
        mediaReady: false,
        resumeOnOwnerJoin: false
    };
    harness.manager.viewers.set(SHARE_ID, viewer);

    assert.equal(await harness.manager._onOffer(verifiedEvent({
        ...DESCRIPTOR,
        inputGeneration: INPUT_GENERATION,
        negotiationId: NEGOTIATION_ID,
        lifecycleId: LIFECYCLE_ID,
        revision: 5,
        sdp: 'current-owner-offer',
        sharing: true,
        allowControl: false
    }, {
        signer: OWNER,
        fromPeerId: 'peer-owner'
    })), true);
    const establishedPeer = viewer.pc;
    assert.ok(establishedPeer);
    assert.equal(viewer.peerRevision, 5);
    const requestsBeforeState = harness.sent.filter(
        (message) => message.type === SHARED_BROWSER_SIGNAL.request
    ).length;
    const reconnectState = {
        ...DESCRIPTOR,
        inputGeneration: INPUT_GENERATION,
        negotiationId: NEGOTIATION_ID,
        lifecycleId: LIFECYCLE_ID,
        revision: 5,
        sharing: true,
        allowControl: false,
        reconnect: true,
        status: 'Host reconnecting…'
    };

    assert.equal(await harness.manager._onState(verifiedEvent(reconnectState, {
        signer: OWNER,
        fromPeerId: 'peer-owner'
    })), true);
    assert.equal(viewer.pc, establishedPeer);
    assert.equal(establishedPeer.closed, false);
    assert.equal(viewer.negotiationId, NEGOTIATION_ID);
    assert.equal(viewer.reconnectLifecycleId, LIFECYCLE_ID);
    assert.equal(viewer.reconnectRevision, 5);

    assert.equal(await harness.manager._onState(verifiedEvent(reconnectState, {
        signer: OWNER,
        fromPeerId: 'peer-owner'
    })), true, 'replay is a harmless state refresh');
    assert.equal(viewer.pc, establishedPeer);
    assert.equal(establishedPeer.closed, false);
    assert.equal(
        harness.sent.filter(
            (message) => message.type === SHARED_BROWSER_SIGNAL.request
        ).length,
        requestsBeforeState,
        'neither delayed nor replayed reconnect state mints another request'
    );
    assert.equal(states.at(-1).status, 'Host reconnecting…');
    harness.manager.destroy({ notify: false });
});

test('a terminal state invalidates its request before a delayed offer can resurrect it', async () => {
    const harness = managerHarness();
    harness.manager.RTCPeerConnection = FakePeerConnection;
    const states = [];
    const viewer = {
        descriptor: DESCRIPTOR,
        ownerKey: OWNER,
        controller: {
            setStream() {},
            setState(state) { states.push(state); }
        },
        pc: null,
        sequence: 0,
        sendChain: Promise.resolve(),
        retryTimer: null,
        retryMs: 1_500,
        inputGeneration: INPUT_GENERATION,
        negotiationId: NEGOTIATION_ID,
        negotiationLifecycleId: LIFECYCLE_ID,
        lifecycleId: LIFECYCLE_ID,
        revision: 1,
        peerRevision: null,
        peerNegotiationId: null,
        peerLifecycleId: null,
        sharing: true,
        allowControl: true
    };
    harness.manager.viewers.set(SHARE_ID, viewer);

    assert.equal(await harness.manager._onState(verifiedEvent({
        ...DESCRIPTOR,
        inputGeneration: INPUT_GENERATION,
        lifecycleId: LIFECYCLE_ID,
        revision: 2,
        sharing: false,
        allowControl: false,
        status: 'Owner stopped sharing'
    }, {
        signer: OWNER,
        fromPeerId: 'peer-owner'
    })), true);
    assert.equal(viewer.negotiationId, null);
    assert.equal(viewer.sharing, false);

    assert.equal(await harness.manager._onOffer(verifiedEvent({
        ...DESCRIPTOR,
        inputGeneration: INPUT_GENERATION,
        negotiationId: NEGOTIATION_ID,
        lifecycleId: LIFECYCLE_ID,
        revision: 1,
        sdp: 'late-owner-offer',
        sharing: true,
        allowControl: true
    }, {
        signer: OWNER,
        fromPeerId: 'peer-owner'
    })), false);
    assert.equal(await harness.manager._onState(verifiedEvent({
        ...DESCRIPTOR,
        inputGeneration: INPUT_GENERATION,
        lifecycleId: LIFECYCLE_ID,
        revision: 1,
        sharing: true,
        allowControl: true,
        status: 'Late live state'
    }, {
        signer: OWNER,
        fromPeerId: 'peer-owner'
    })), false);
    assert.equal(viewer.pc, null);
    assert.equal(viewer.sharing, false);
    assert.equal(states.at(-1).status, 'Owner stopped sharing');
});

test('a newer control state does not strand an older in-flight media offer', async () => {
    const harness = managerHarness();
    harness.manager.RTCPeerConnection = FakePeerConnection;
    const viewer = {
        descriptor: DESCRIPTOR,
        ownerKey: OWNER,
        controller: {
            setStream() {},
            setState() {}
        },
        pc: null,
        sequence: 0,
        sendChain: Promise.resolve(),
        retryTimer: null,
        retryMs: 1_500,
        inputGeneration: INPUT_GENERATION,
        negotiationId: NEGOTIATION_ID,
        negotiationLifecycleId: LIFECYCLE_ID,
        lifecycleId: LIFECYCLE_ID,
        revision: 2,
        peerRevision: null,
        peerNegotiationId: null,
        peerLifecycleId: null,
        sharing: true,
        allowControl: false
    };
    harness.manager.viewers.set(SHARE_ID, viewer);

    assert.equal(await harness.manager._onOffer(verifiedEvent({
        ...DESCRIPTOR,
        inputGeneration: INPUT_GENERATION,
        negotiationId: NEGOTIATION_ID,
        lifecycleId: LIFECYCLE_ID,
        revision: 1,
        sdp: 'owner-offer-before-control-change',
        sharing: true,
        allowControl: true
    }, {
        signer: OWNER,
        fromPeerId: 'peer-owner'
    })), true);
    assert.equal(viewer.revision, 2);
    assert.equal(viewer.allowControl, false,
        'the older offer cannot roll back the newer permission state');
    assert.equal(harness.sent.at(-1).type, SHARED_BROWSER_SIGNAL.answer);
    assert.equal(harness.sent.at(-1).payload.revision, 1);
});

test('stale viewer offer cleanup cannot close a replacement negotiation', async () => {
    const harness = managerHarness();
    const oldRemote = deferred();
    const peers = [];
    harness.manager.RTCPeerConnection = class extends FakePeerConnection {
        constructor() {
            super();
            peers.push(this);
        }
        async setRemoteDescription(description) {
            if (this === peers[0]) await oldRemote.promise;
            await super.setRemoteDescription(description);
        }
    };
    const viewer = {
        descriptor: DESCRIPTOR,
        ownerKey: OWNER,
        controller: {
            setStream() {},
            setState() {}
        },
        pc: null,
        sequence: 0,
        sendChain: Promise.resolve(),
        retryTimer: null,
        retryMs: 1_500,
        inputGeneration: INPUT_GENERATION,
        negotiationId: NEGOTIATION_ID,
        negotiationLifecycleId: null,
        lifecycleId: null,
        revision: 0,
        peerRevision: null,
        peerNegotiationId: null,
        peerLifecycleId: null,
        sharing: true,
        allowControl: false
    };
    harness.manager.viewers.set(SHARE_ID, viewer);
    const offer = (negotiationId, sdp) => verifiedEvent({
        ...DESCRIPTOR,
        inputGeneration: INPUT_GENERATION,
        negotiationId,
        lifecycleId: LIFECYCLE_ID,
        revision: 1,
        sdp,
        sharing: true,
        allowControl: false
    }, {
        signer: OWNER,
        fromPeerId: 'peer-owner'
    });

    const oldAttempt = harness.manager._onOffer(
        offer(NEGOTIATION_ID, 'old-owner-offer')
    );
    assert.equal(viewer.pc, peers[0]);
    viewer.negotiationId = REPLACEMENT_NEGOTIATION_ID;
    viewer.negotiationLifecycleId = null;
    assert.equal(await harness.manager._onOffer(
        offer(REPLACEMENT_NEGOTIATION_ID, 'replacement-owner-offer')
    ), true);
    const replacement = viewer.pc;

    oldRemote.reject(new Error('old offer failed after replacement'));
    assert.equal(await oldAttempt, false);
    assert.equal(viewer.pc, replacement);
    assert.equal(replacement.closed, false);
    assert.equal(peers[0].closed, true);
});

test('answers stay bound to their peer while control revisions and replacements advance', async () => {
    const harness = managerHarness();
    const oldPc = new FakePeerConnection();
    const oldPeer = {
        pc: oldPc,
        peerId: 'peer-viewer',
        inputGeneration: INPUT_GENERATION,
        negotiationId: NEGOTIATION_ID,
        lifecycleId: LIFECYCLE_ID,
        revision: 1
    };
    const host = {
        descriptor: DESCRIPTOR,
        entityId: 'window-entity',
        shareEnabled: true,
        allowControl: true,
        lifecycleId: LIFECYCLE_ID,
        revision: 2,
        surfaceId: 'opaque-surface',
        peers: new Map([[VIEWER, oldPeer]]),
        viewers: new Set([VIEWER]),
        inputGenerations: new Map([[VIEWER, INPUT_GENERATION]]),
        negotiations: new Map([[VIEWER, NEGOTIATION_ID]]),
        inputGate: createSharedBrowserInputGate()
    };
    harness.manager.hosts.set(SHARE_ID, host);
    const answer = (negotiationId, revision = 1) => verifiedEvent({
        ...DESCRIPTOR,
        inputGeneration: INPUT_GENERATION,
        negotiationId,
        lifecycleId: LIFECYCLE_ID,
        revision,
        sdp: 'viewer-answer'
    });

    assert.equal(await harness.manager._onAnswer(answer(NEGOTIATION_ID)), true,
        'a control-only lifecycle revision does not invalidate the media answer');

    const oldRemote = deferred();
    oldPc.setRemoteDescription = async () => {
        await oldRemote.promise;
    };
    const pendingOldAnswer = harness.manager._onAnswer(answer(NEGOTIATION_ID));
    const replacementPc = new FakePeerConnection();
    const replacementPeer = {
        pc: replacementPc,
        peerId: 'peer-viewer',
        inputGeneration: INPUT_GENERATION,
        negotiationId: REPLACEMENT_NEGOTIATION_ID,
        lifecycleId: LIFECYCLE_ID,
        revision: 2
    };
    host.peers.set(VIEWER, replacementPeer);
    host.negotiations.set(VIEWER, REPLACEMENT_NEGOTIATION_ID);
    oldRemote.reject(new Error('stale answer failed'));

    assert.equal(await pendingOldAnswer, false);
    assert.equal(host.peers.get(VIEWER), replacementPeer);
    assert.equal(replacementPc.closed, false);
    assert.equal(oldPc.closed, true);
});

test('a viewer accepts a restarted host lifecycle only through its current negotiation', async () => {
    const harness = managerHarness();
    harness.manager.RTCPeerConnection = FakePeerConnection;
    const states = [];
    const oldPc = new FakePeerConnection();
    const viewer = {
        descriptor: DESCRIPTOR,
        ownerKey: OWNER,
        inputGeneration: INPUT_GENERATION,
        negotiationId: NEGOTIATION_ID,
        negotiationLifecycleId: LIFECYCLE_ID,
        probeNegotiationId: null,
        lifecycleId: LIFECYCLE_ID,
        revision: 9,
        peerRevision: 9,
        peerNegotiationId: NEGOTIATION_ID,
        peerLifecycleId: LIFECYCLE_ID,
        sharing: true,
        allowControl: true,
        resumeOnOwnerJoin: false,
        sequence: 0,
        sendChain: Promise.resolve(),
        requestedAt: Date.now(),
        retryTimer: null,
        retryMs: 15_000,
        pc: oldPc,
        controller: {
            setStream() {},
            setState(state) { states.push(state); },
            destroy() {}
        }
    };
    harness.manager.viewers.set(SHARE_ID, viewer);

    harness.manager._onPeerLeft({ publicKey: OWNER });
    harness.manager._onPeerJoined({ publicKey: OWNER });
    await new Promise((resolve) => setImmediate(resolve));
    const currentNegotiationId = viewer.negotiationId;
    const currentInputGeneration = viewer.inputGeneration;
    assert.notEqual(currentNegotiationId, NEGOTIATION_ID);
    assert.equal(currentInputGeneration, INPUT_GENERATION);
    assert.equal(viewer.negotiationLifecycleId, null);

    const replacementOffer = {
        ...DESCRIPTOR,
        inputGeneration: currentInputGeneration,
        negotiationId: currentNegotiationId,
        lifecycleId: REPLACEMENT_LIFECYCLE_ID,
        revision: 1,
        sdp: 'replacement-host-offer',
        sharing: true,
        allowControl: false
    };
    assert.equal(await harness.manager._onOffer(verifiedEvent(replacementOffer, {
        signer: OWNER,
        fromPeerId: 'peer-owner-restarted'
    })), true);
    assert.equal(viewer.lifecycleId, REPLACEMENT_LIFECYCLE_ID);
    assert.equal(viewer.negotiationLifecycleId, REPLACEMENT_LIFECYCLE_ID);
    assert.equal(viewer.peerLifecycleId, REPLACEMENT_LIFECYCLE_ID);
    assert.equal(viewer.revision, 1,
        'the authenticated replacement lifecycle may restart its revision counter');

    assert.equal(await harness.manager._onState(verifiedEvent({
        ...DESCRIPTOR,
        inputGeneration: currentInputGeneration,
        negotiationId: currentNegotiationId,
        lifecycleId: LIFECYCLE_ID,
        revision: 99,
        sharing: true,
        allowControl: true,
        status: 'Delayed old host'
    }, {
        signer: OWNER,
        fromPeerId: 'peer-owner-old'
    })), false, 'the old lifecycle cannot flip back after the replacement wins');
    assert.equal(await harness.manager._onOffer(verifiedEvent({
        ...replacementOffer,
        lifecycleId: LIFECYCLE_ID,
        revision: 99,
        sdp: 'delayed-old-host-offer'
    }, {
        signer: OWNER,
        fromPeerId: 'peer-owner-old'
    })), false);
    assert.equal(viewer.lifecycleId, REPLACEMENT_LIFECYCLE_ID);
    assert.equal(viewer.revision, 1);

    assert.equal(await harness.manager._onState(verifiedEvent({
        ...DESCRIPTOR,
        inputGeneration: currentInputGeneration,
        negotiationId: currentNegotiationId,
        lifecycleId: REPLACEMENT_LIFECYCLE_ID,
        revision: 2,
        sharing: false,
        allowControl: false,
        status: 'Sharing paused'
    }, {
        signer: OWNER,
        fromPeerId: 'peer-owner-restarted'
    })), true);
    assert.equal(viewer.lifecycleId, REPLACEMENT_LIFECYCLE_ID);
    assert.equal(viewer.revision, 2);
    assert.equal(viewer.sharing, false);
    assert.equal(viewer.pc, null);
    assert.equal(states.at(-1).status, 'Sharing paused');
    harness.manager.destroy({ notify: false });
});

test('owner departure tears down a viewer and owner rejoin requests a fresh stream', async () => {
    const harness = managerHarness();
    const states = [];
    let stream = {};
    const pc = new FakePeerConnection();
    const viewer = {
        descriptor: DESCRIPTOR,
        ownerKey: OWNER,
        inputGeneration: INPUT_GENERATION,
        negotiationId: NEGOTIATION_ID,
        negotiationLifecycleId: LIFECYCLE_ID,
        probeNegotiationId: null,
        lifecycleId: LIFECYCLE_ID,
        peerRevision: 1,
        peerNegotiationId: NEGOTIATION_ID,
        peerLifecycleId: LIFECYCLE_ID,
        sharing: true,
        allowControl: false,
        resumeOnOwnerJoin: false,
        requestedAt: Date.now(),
        retryTimer: null,
        retryMs: 15_000,
        pc,
        controller: {
            setStream(next) { stream = next; },
            setState(next) { states.push(next); },
            destroy() {}
        }
    };
    harness.manager.viewers.set(SHARE_ID, viewer);
    harness.manager._onPeerLeft({ publicKey: OWNER });
    assert.equal(pc.closed, true);
    assert.equal(viewer.pc, null);
    assert.equal(stream, null);
    assert.deepEqual(states.at(-1), { status: 'Owner left', sharing: false });

    harness.manager._onPeerJoined({ publicKey: OWNER });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(viewer.sharing, true);
    assert.notEqual(viewer.negotiationId, NEGOTIATION_ID);
    assert.equal(harness.sent.at(-1).type, SHARED_BROWSER_SIGNAL.request);
    assert.equal(harness.sent.at(-1).payload.negotiationId, viewer.negotiationId);
    assert.equal(states.at(-1).status, 'Requesting live view…');
    harness.manager.destroy({ notify: false });
});

test('a paused viewer probes once on owner rejoin and resumes only from that negotiation', async () => {
    const harness = managerHarness();
    const states = [];
    const viewer = {
        descriptor: DESCRIPTOR,
        ownerKey: OWNER,
        inputGeneration: INPUT_GENERATION,
        negotiationId: null,
        negotiationLifecycleId: null,
        probeNegotiationId: null,
        lifecycleId: LIFECYCLE_ID,
        revision: 4,
        peerRevision: null,
        peerNegotiationId: null,
        peerLifecycleId: null,
        sharing: false,
        allowControl: false,
        resumeOnOwnerJoin: false,
        sequence: 0,
        sendChain: Promise.resolve(),
        requestedAt: 0,
        retryTimer: null,
        retryMs: 15_000,
        pc: null,
        controller: {
            setStream() {},
            setState(state) { states.push(state); },
            destroy() {}
        }
    };
    harness.manager.viewers.set(SHARE_ID, viewer);

    harness.manager._onPeerLeft({ publicKey: OWNER });
    assert.equal(viewer.resumeOnOwnerJoin, false);
    harness.manager._onPeerJoined({ publicKey: OWNER });
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(viewer.sharing, false);
    assert.ok(viewer.probeNegotiationId);
    assert.equal(viewer.negotiationId, viewer.probeNegotiationId);
    const probeNegotiationId = viewer.probeNegotiationId;
    const probeInputGeneration = viewer.inputGeneration;
    assert.equal(probeInputGeneration, INPUT_GENERATION);
    const requests = harness.sent.filter(
        (message) => message.type === SHARED_BROWSER_SIGNAL.request
    );
    assert.equal(requests.length, 1);
    assert.equal(requests[0].payload.negotiationId, probeNegotiationId);
    assert.equal(requests[0].payload.inputGeneration, probeInputGeneration);
    assert.equal(
        states.some((state) => state.sharing === true),
        false,
        'the subscription probe does not optimistically unpause the viewer UI'
    );

    harness.manager._onPeerJoined({ publicKey: OWNER });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(
        harness.sent.filter(
            (message) => message.type === SHARED_BROWSER_SIGNAL.request
        ).length,
        1,
        'repeated join notifications cannot multiply the paused subscription probe'
    );

    assert.equal(await harness.manager._onState(verifiedEvent({
        ...DESCRIPTOR,
        inputGeneration: probeInputGeneration,
        negotiationId: NEGOTIATION_ID,
        lifecycleId: REPLACEMENT_LIFECYCLE_ID,
        revision: 1,
        sharing: true,
        allowControl: false,
        status: 'Live'
    }, {
        signer: OWNER,
        fromPeerId: 'peer-owner-restarted'
    })), false, 'a live state outside the paused viewer current probe is ignored');
    assert.equal(viewer.sharing, false);

    assert.equal(await harness.manager._onState(verifiedEvent({
        ...DESCRIPTOR,
        inputGeneration: probeInputGeneration,
        negotiationId: probeNegotiationId,
        lifecycleId: REPLACEMENT_LIFECYCLE_ID,
        revision: 1,
        sharing: true,
        allowControl: false,
        status: 'Live'
    }, {
        signer: OWNER,
        fromPeerId: 'peer-owner-restarted'
    })), true);
    assert.equal(viewer.sharing, true);
    assert.equal(viewer.lifecycleId, REPLACEMENT_LIFECYCLE_ID);
    assert.equal(viewer.revision, 1);
    assert.equal(viewer.probeNegotiationId, null);
    assert.equal(states.at(-1).status, 'Live');
    harness.manager.destroy({ notify: false });
});

test('paused subscription probes keep one bounded retry across send failures and lost responses', async () => {
    const nativeSetTimeout = globalThis.setTimeout;
    const nativeClearTimeout = globalThis.clearTimeout;
    const scheduled = new Map();
    let nextTimerId = 1;
    globalThis.setTimeout = (callback, delay) => {
        const timer = nextTimerId++;
        scheduled.set(timer, { callback, delay });
        return timer;
    };
    globalThis.clearTimeout = (timer) => {
        scheduled.delete(timer);
    };
    const fire = (timer) => {
        const pending = scheduled.get(timer);
        assert.ok(pending);
        scheduled.delete(timer);
        pending.callback();
    };

    try {
        for (const firstOutcome of ['false', 'reject']) {
            const harness = managerHarness();
            const network = harness.modules.get('core.network').api;
            const send = network.sendSignedToPublicKey.bind(network);
            let requestAttempts = 0;
            network.sendSignedToPublicKey = async (publicKey, type, payload) => {
                const result = await send(publicKey, type, payload);
                if (type === SHARED_BROWSER_SIGNAL.request) {
                    requestAttempts += 1;
                    if (requestAttempts === 1) {
                        if (firstOutcome === 'reject') throw new Error('offline');
                        return false;
                    }
                }
                return result;
            };
            const states = [];
            const viewer = {
                descriptor: DESCRIPTOR,
                ownerKey: OWNER,
                inputGeneration: INPUT_GENERATION,
                negotiationId: null,
                negotiationLifecycleId: null,
                probeNegotiationId: null,
                lifecycleId: LIFECYCLE_ID,
                revision: 4,
                peerRevision: null,
                peerNegotiationId: null,
                peerLifecycleId: null,
                sharing: false,
                allowControl: false,
                mediaReady: false,
                resumeOnOwnerJoin: false,
                sequence: 0,
                sendChain: Promise.resolve(),
                requestedAt: 0,
                retryTimer: null,
                retryMs: 1_500,
                pc: null,
                controller: {
                    setStream() {},
                    setState(state) { states.push(state); },
                    destroy() {}
                }
            };
            harness.manager.viewers.set(SHARE_ID, viewer);

            harness.manager._onPeerJoined({ publicKey: OWNER });
            await new Promise((resolve) => setImmediate(resolve));
            assert.equal(requestAttempts, 1);
            assert.equal(viewer.sharing, false);
            const firstProbe = viewer.probeNegotiationId;
            const firstRetry = viewer.retryTimer;
            assert.ok(firstProbe);
            assert.ok(firstRetry);
            assert.equal(harness.manager.timers.size, 1);
            assert.equal(scheduled.size, 1);

            harness.manager._onPeerJoined({ publicKey: OWNER });
            assert.equal(viewer.probeNegotiationId, firstProbe);
            assert.equal(viewer.retryTimer, firstRetry);
            assert.equal(requestAttempts, 1);
            assert.equal(harness.manager.timers.size, 1,
                'a duplicate join neither cancels nor multiplies the armed probe retry');

            fire(firstRetry);
            await new Promise((resolve) => setImmediate(resolve));
            assert.equal(requestAttempts, 2);
            assert.notEqual(viewer.probeNegotiationId, firstProbe);
            assert.equal(viewer.sharing, false);
            const secondProbe = viewer.probeNegotiationId;
            const secondRetry = viewer.retryTimer;
            assert.ok(secondRetry,
                'a successfully sent probe with no response still retains one retry');
            assert.equal(harness.manager.timers.size, 1);
            assert.equal(scheduled.size, 1);

            harness.manager._onPeerJoined({ publicKey: OWNER });
            assert.equal(viewer.probeNegotiationId, secondProbe);
            assert.equal(viewer.retryTimer, secondRetry);
            assert.equal(requestAttempts, 2);
            assert.equal(harness.manager.timers.size, 1);

            fire(secondRetry);
            await new Promise((resolve) => setImmediate(resolve));
            assert.equal(requestAttempts, 3);
            assert.notEqual(viewer.probeNegotiationId, secondProbe);
            assert.equal(viewer.sharing, false);
            assert.equal(harness.manager.timers.size, 1);
            assert.equal(scheduled.size, 1);
            assert.equal(states.some((state) => state.sharing === true), false);
            harness.manager.destroy({ notify: false });
            assert.equal(scheduled.size, 0);
        }
    } finally {
        globalThis.setTimeout = nativeSetTimeout;
        globalThis.clearTimeout = nativeClearTimeout;
    }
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


test('only native browser guests request extra resize clearance', (t) => {
    const previousDesktop = globalThis.gridDesktop;
    const previousContents = browserModule.panelContents;
    t.after(() => {
        if (previousDesktop === undefined) delete globalThis.gridDesktop;
        else globalThis.gridDesktop = previousDesktop;
        browserModule.panelContents = previousContents;
    });
    browserModule.panelContents = new Set();
    delete globalThis.gridDesktop;
    assert.equal(browserModule._windowOptions({}).guestResizeClearance, false);
    globalThis.gridDesktop = { browserPanel: { mount() {} } };
    assert.equal(browserModule._windowOptions({}).guestResizeClearance, true);
    assert.equal(browserModule._sharedWindowOptions({}, DESCRIPTOR, { owner: true }).guestResizeClearance, true);
    assert.equal(browserModule._sharedWindowOptions({}, DESCRIPTOR, { owner: false }).guestResizeClearance, false);
});
