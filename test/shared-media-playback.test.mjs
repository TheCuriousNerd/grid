// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';

import {
    SharedMediaPlaybackController
} from '../src/modules/core/components/builtins/mediaPlayback.js';
import {
    createSharedPlaybackState
} from '../src/modules/core/components/SharedPlaybackReplication.js';
import {
    createFileMediaPlaybackRuntimeDefinition,
    FileMediaPlaybackRuntime
} from '../src/modules/core/files/FileMediaPlaybackRuntime.js';

class FakeMediaElement {
    constructor({ duration = 60, playError = null } = {}) {
        this.currentTime = 0;
        this.duration = duration;
        this.readyState = 1;
        this.paused = true;
        this.ended = false;
        this.loop = false;
        this.playbackRate = 1;
        this.defaultPlaybackRate = 1;
        this.playError = playError;
        this.playCalls = 0;
        this.pauseCalls = 0;
        this.listeners = new Map();
    }

    addEventListener(type, listener) {
        const listeners = this.listeners.get(type) || new Set();
        listeners.add(listener);
        this.listeners.set(type, listeners);
    }

    removeEventListener(type, listener) {
        this.listeners.get(type)?.delete(listener);
    }

    async play() {
        this.playCalls++;
        if (this.playError) throw this.playError;
        this.paused = false;
        this.ended = false;
    }

    pause() {
        this.pauseCalls++;
        this.paused = true;
    }

    dispatch(type) {
        if (type === 'ended') {
            this.currentTime = this.duration;
            this.paused = true;
            this.ended = true;
        }
        for (const listener of this.listeners.get(type) || []) listener();
    }
}

function createContext({
    authority = false,
    now = 5_000,
    spaceType = 'personal'
} = {}) {
    const published = [];
    const commands = [];
    const modules = new Map([
        ['core.network', {
            api: {
                getNetworkTime: () => now,
                getClockDiagnostics: () => ({
                    synchronized: true,
                    clockId: 'media-clock'
                })
            }
        }],
        ['core.spaces', {
            api: { getContext: () => ({ type: spaceType }) }
        }]
    ]);
    return {
        published,
        commands,
        context: {
            grid: { modules: { get: (id) => modules.get(id) } },
            replication: {
                isEnabled: () => true,
                isShared: () => true,
                isAuthority: () => authority,
                async publishBaseline(state) {
                    published.push(state);
                    return true;
                },
                async sendCommand(name, args, options) {
                    commands.push({ name, args, options });
                    return { sent: true, accepted: true };
                }
            }
        }
    };
}

function createController(context, {
    element = null,
    assetId = 'sha256-media',
    rate = 1,
    loop = false,
    onPlaybackBlocked = null,
    onEnsureElement = null
} = {}) {
    let liveElement = element;
    const controller = new SharedMediaPlaybackController(context, {
        enabled: () => true,
        getAssetId: () => assetId,
        getRate: () => rate,
        getLoop: () => loop,
        peekElement: () => liveElement,
        ensureElement: async (options) => {
            onEnsureElement?.(options);
            return liveElement;
        },
        onPlaybackBlocked
    });
    return {
        controller,
        setElement(next) {
            liveElement = next;
            if (next) controller.bindElement(next);
        }
    };
}

async function flushAsyncWork() {
    await Promise.resolve();
    await Promise.resolve();
}

test('follower media catches up from sparse network time after its bytes arrive', async () => {
    const { context } = createContext({ authority: false, now: 5_000 });
    const { controller, setElement } = createController(context);
    const state = createSharedPlaybackState({
        time: 10,
        playing: true,
        rate: 1,
        sampledAt: 1_000,
        clockSynchronized: true,
        clockId: 'media-clock',
        transportRevision: 3,
        status: 'playing',
        loop: false,
        assetId: 'sha256-media'
    });

    assert.equal(controller.applyReplicatedState(state), true);
    await flushAsyncWork();
    assert.ok(controller.pendingReplicatedState,
        'the sparse state remains pending while the blob is unavailable');

    const media = new FakeMediaElement({ duration: 60 });
    setElement(media);
    assert.equal(controller.retryPending(), true);
    await flushAsyncWork();

    assert.equal(media.currentTime, 14);
    assert.equal(media.paused, false);
    assert.equal(media.playCalls, 1);
    assert.equal(controller.pendingReplicatedState, null);
    controller.destroy();
});

test('dormant replicated baselines do not materialize media until playback or seek needs it', async () => {
    const { context } = createContext({ authority: false, now: 5_000 });
    const ensureCalls = [];
    const { controller } = createController(context, {
        onEnsureElement: (options) => ensureCalls.push(options)
    });
    const stopped = createSharedPlaybackState({
        time: 0,
        playing: false,
        sampledAt: 4_000,
        clockSynchronized: true,
        clockId: 'media-clock',
        transportRevision: 1,
        status: 'stopped',
        loop: false,
        assetId: 'sha256-media'
    });

    assert.equal(controller.applyReplicatedState(stopped), true);
    await flushAsyncWork();
    assert.deepEqual(ensureCalls, []);
    assert.equal(controller.pendingReplicatedState, null);
    assert.equal(controller.desiredStatus, 'stopped');

    const ended = createSharedPlaybackState({
        ...stopped,
        time: 60,
        transportRevision: 2,
        status: 'ended'
    });
    assert.equal(controller.applyReplicatedState(ended), true);
    await flushAsyncWork();
    assert.deepEqual(ensureCalls, []);
    assert.equal(controller.desiredStatus, 'ended');

    const pausedSeek = createSharedPlaybackState({
        ...stopped,
        time: 12,
        transportRevision: 3,
        status: 'paused'
    });
    assert.equal(controller.applyReplicatedState(pausedSeek), true);
    await flushAsyncWork();
    assert.deepEqual(ensureCalls, [{ automatic: true }],
        'a non-zero paused position is an explicit readiness/seek need');
    assert.ok(controller.pendingReplicatedState);
    controller.destroy();
});

test('file runtime replacement detaches cleanly without stopping its live media element', async () => {
    const media = new FakeMediaElement({ duration: 60 });
    const firstContext = createContext({ authority: true, now: 5_000 }).context;
    const first = createController(firstContext, { element: media }).controller;
    assert.equal(await first.play({ seconds: 8 }), true);
    const carriedState = first.captureReplicatedState();

    assert.equal(first.destroy(), true);
    assert.equal(media.paused, false,
        'core.files/core.components reload must not audibly stop a surviving FileEntity');
    assert.equal(media.listeners.get('ended')?.size || 0, 0);

    const ensureCalls = [];
    const replacementContext = createContext({ authority: true, now: 5_000 }).context;
    const replacement = createController(replacementContext, {
        element: media,
        onEnsureElement: (options) => ensureCalls.push(options)
    }).controller;
    assert.equal(replacement.applyReplicatedState(carriedState), true);
    await flushAsyncWork();
    assert.deepEqual(ensureCalls, [],
        'a replacement reuses the live element instead of materializing another');
    assert.equal(media.paused, false);
    assert.equal(media.listeners.get('ended')?.size || 0, 1);
    replacement.destroy();
});

test('browser autoplay refusal does not change the shared desired transport', async () => {
    const blocked = [];
    const notAllowed = Object.assign(new Error('user interaction is required'), {
        name: 'NotAllowedError'
    });
    const media = new FakeMediaElement({ playError: notAllowed });
    const { context, commands } = createContext({ authority: true, now: 2_000 });
    const { controller } = createController(context, {
        element: media,
        onPlaybackBlocked: (error) => blocked.push(error)
    });

    assert.equal(await controller.play({ seconds: 7 }), true);
    assert.equal(controller.desiredStatus, 'playing');
    assert.equal(controller.captureReplicatedState().playing, true);
    assert.equal(media.currentTime, 7);
    assert.deepEqual(blocked, [notAllowed]);

    media.playError = null;
    assert.equal(await controller.requestCommand('toggle'), true);
    assert.equal(media.paused, false);
    assert.deepEqual(commands, [],
        'the permission-grant gesture retries locally instead of pausing every peer');
    controller.destroy();
});

test('ended, replay, rate, and loop stay explicit authority transport state', async () => {
    const media = new FakeMediaElement({ duration: 20 });
    const { context, published } = createContext({ authority: true, now: 8_000 });
    const { controller } = createController(context, { element: media });

    await controller.play({ seconds: 4 });
    media.dispatch('ended');
    await flushAsyncWork();
    assert.equal(controller.desiredStatus, 'ended');
    assert.equal(published.at(-1)?.status, 'ended');
    assert.equal(published.at(-1)?.time, 20);

    assert.equal(await controller.replay(), true);
    assert.equal(controller.desiredStatus, 'playing');
    assert.equal(media.currentTime, 0);

    assert.equal(controller.setRate({ rate: 1.5 }), true);
    assert.equal(media.playbackRate, 1.5);
    assert.equal(controller.setLoop({ loop: true }), true);
    assert.equal(media.loop, true);
    const before = published.length;
    media.dispatch('ended');
    await flushAsyncWork();
    assert.equal(controller.desiredStatus, 'playing',
        'a looping element does not publish a terminal transport state');
    assert.equal(published.length, before);
    controller.destroy();
});

test('shared file media commands route through authority and reject malformed state', async () => {
    const { context, commands } = createContext({ authority: false });
    const { controller } = createController(context);
    assert.equal(await controller.requestCommand('seek', { seconds: 12 }), true);
    assert.deepEqual(commands, [{
        name: 'seek',
        args: { seconds: 12 },
        options: { localContext: null }
    }]);

    const validate = createFileMediaPlaybackRuntimeDefinition()
        .replication.runtime.validateState;
    const valid = createSharedPlaybackState({
        status: 'paused',
        playing: false,
        loop: false,
        assetId: 'sha256-media'
    });
    assert.equal(validate(valid), true);
    assert.equal(validate({ ...valid, status: 'buffering' }), false);
    assert.equal(validate({ ...valid, assetId: 'x'.repeat(257) }), false);
    controller.destroy();
});

test('Plaza fails closed to local playback instead of inventing an authority', async () => {
    const media = new FakeMediaElement();
    const { context, commands } = createContext({
        authority: false,
        spaceType: 'plaza'
    });
    const { controller } = createController(context, { element: media });

    assert.equal(controller.usesSharedPlayback(), false);
    assert.equal(await controller.requestCommand('play'), true);
    assert.equal(media.paused, false);
    assert.deepEqual(commands, []);
    controller.destroy();
});

test('file GIF and model presentation phases bridge foreign server clock domains', () => {
    const createVisualRuntime = ({ authority, clockId, networkTime }) => {
        const entity = {
            data: {
                hash: 'visual-file-hash',
                name: 'preview.gif',
                mimeType: 'image/gif',
                syncVisualTime: true
            },
            isMediaFile: () => false,
            supportsSynchronizedVisualPresentation: () => true
        };
        const modules = new Map([
            ['core.spaces', { api: { getContext: () => ({ type: 'personal' }) } }],
            ['core.network', {
                api: {
                    getNetworkTime: () => networkTime,
                    getClockDiagnostics: () => ({ synchronized: true, clockId })
                }
            }]
        ]);
        const context = {
            grid: { modules: { get: (id) => modules.get(id) } },
            replication: {
                isEnabled: () => true,
                isShared: () => true,
                isAuthority: () => authority
            }
        };
        return new FileMediaPlaybackRuntime(context, entity);
    };

    const authority = createVisualRuntime({
        authority: true,
        clockId: 'visual-clock-a',
        networkTime: 20_000
    });
    assert.equal(authority.getVisualElapsed(0.45), 0.45);
    const state = authority.captureReplicatedState();
    assert.equal(state.visual.clockId, 'visual-clock-a');

    const follower = createVisualRuntime({
        authority: false,
        clockId: 'visual-clock-b',
        networkTime: 8_000_000
    });
    assert.equal(follower.applyReplicatedState(state), true);
    const followerPhase = follower.getVisualElapsed(0.2);
    assert.ok(followerPhase >= 0.45 && followerPhase < 0.5,
        'foreign server offset is not converted into visual age');

    const lateJoin = createVisualRuntime({
        authority: false,
        clockId: 'visual-clock-b',
        networkTime: 8_000_000
    });
    assert.equal(lateJoin.applyReplicatedState(state), true);
    const latePhase = lateJoin.getVisualElapsed(0.001);
    assert.ok(Math.abs(latePhase - followerPhase) < 0.05,
        'late join continues from the same authority phase in its local monotonic domain');

    authority.destroy();
    follower.destroy();
    lateJoin.destroy();
});

test('shared GIF speed changes preserve phase continuity and publish the new slope', () => {
    let speed = 1;
    const entity = {
        data: {
            hash: 'speed-change-gif',
            name: 'speed-change.gif',
            mimeType: 'image/gif',
            syncVisualTime: true
        },
        isMediaFile: () => false,
        is3DModelFile: () => false,
        animationSpeed: () => speed,
        supportsSynchronizedVisualPresentation: () => true
    };
    const { context, published } = createContext({
        authority: true,
        now: 12_000
    });
    const runtime = new FileMediaPlaybackRuntime(context, entity);

    assert.equal(runtime.getVisualElapsed(0.5), 0.5);
    speed = 2;
    assert.equal(runtime.syncVisualSettings(), true);
    const baseline = published.at(-1);
    assert.equal(baseline.visual.rate, 2);
    assert.ok(baseline.visual.time >= 0.5 && baseline.visual.time < 0.55,
        'the old phase is anchored instead of being multiplied by session age');

    // Re-anchor the delta sampler so the explicit test delta describes the
    // next presentation interval deterministically.
    runtime.visualClockTracker = {};
    assert.equal(runtime.getVisualElapsed(0.25), baseline.visual.time + 0.5);
    runtime.destroy();
});
