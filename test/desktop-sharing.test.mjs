// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { captureDesktopStream } from '../src/modules/core/desktops/captureDesktopStream.js';
import { configureDesktopAudio, desktopAudioBackend, supportsDesktopAudio } from '../electron/desktop-audio.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import {
    SharedBrowserManager,
    buildSharedBrowserViewer,
    createSharedBrowserDescriptor,
    runSerializedDisplayCapture
} from '../src/modules/core/browser/SharedBrowserManager.js';
import desktops, {
    DESKTOP_SHARE_SIGNAL,
    DESKTOP_SHARE_WINDOW_KIND,
    hasDesktopShareBridge
} from '../src/modules/core/desktops/index.js';
import { buildDesktopSharePanel } from '../src/modules/core/desktops/DesktopSharePanel.js';
import { createDisplayCaptureBroker } from '../electron/display-capture.js';

const OWNER = 'o'.repeat(130);

function fakeDocument() {
    const createElement = (tag) => {
        const listeners = new Map();
        return {
            tag,
            style: {},
            children: [],
            attributes: new Map(),
            textContent: '',
            hidden: false,
            disabled: false,
            srcObject: null,
            setAttribute(name, value) { this.attributes.set(name, value); },
            append(...children) { this.children.push(...children); },
            appendChild(child) { this.children.push(child); return child; },
            addEventListener(type, handler) {
                const handlers = listeners.get(type) || [];
                handlers.push(handler);
                listeners.set(type, handlers);
            },
            removeEventListener(type, handler) {
                const handlers = listeners.get(type) || [];
                listeners.set(type, handlers.filter((entry) => entry !== handler));
            },
            async dispatch(type, event = {}) {
                for (const handler of listeners.get(type) || []) await handler(event);
            },
            play() { return Promise.resolve(); },
            pause() {},
            focus() {},
            blur() {},
            getBoundingClientRect() {
                return { left: 0, top: 0, width: 100, height: 100 };
            }
        };
    };
    return { createElement };
}

function textTree(node) {
    return [
        typeof node?.textContent === 'string' ? node.textContent : '',
        ...(node?.children || []).map(textTree)
    ].join(' ');
}

test('desktop share panel makes native-owner control and explicit selection visible', async () => {
    const doc = fakeDocument();
    const chosen = [];
    const panel = buildDesktopSharePanel(doc, {
        mode: 'window',
        onChooseSource: async (mode) => {
            chosen.push(mode);
            return {
                selected: true,
                selectionId: 'selection_1234567890',
                name: 'Example application',
                type: 'window'
            };
        }
    });

    const result = await panel.chooseSource();
    assert.equal(result.selected, true);
    assert.deepEqual(chosen, ['window']);
    panel.setSource(result);
    assert.equal(panel.element.children[0].children[1].textContent, 'Example application');

    const allText = textTree(panel.element);
    assert.match(allText, /Owner control: use the original OS window/);
    assert.deepEqual(panel.element.children[0].children.filter(node => node.tag === 'button')
        .map(node => node.textContent), ['Change source', 'Pause']);
});

test('desktop share notice dismisses after three seconds and cancels on teardown', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const panel = buildDesktopSharePanel(fakeDocument());
    const stage = panel.element.children.find(node => node.children.includes(panel.video));
    const note = stage.children.find(node => node.textContent.startsWith('Owner control:'));
    panel.setStream({});
    assert.equal(note.hidden, false);
    t.mock.timers.tick(2999);
    assert.equal(note.hidden, false);
    t.mock.timers.tick(1);
    assert.equal(note.hidden, true);
    panel.setStream({});
    assert.equal(note.hidden, false);
    panel.destroy();
    t.mock.timers.tick(3000);
    assert.equal(note.hidden, false, 'destroy cancels the pending DOM mutation');
});

test('desktop share panel treats picker cancellation as idle and reports live only with a stream', async () => {
    const doc = fakeDocument();
    const panel = buildDesktopSharePanel(doc, {
        onChooseSource: async () => ({ selected: false, cancelled: true })
    });

    assert.match(textTree(panel.element), /● READY/);
    await panel.chooseSource();
    assert.match(textTree(panel.element), /Choose an application window or display/);
    assert.doesNotMatch(textTree(panel.element), /No capturable source is available/);

    panel.setStream({ getTracks: () => [] });
    assert.match(textTree(panel.element), /● LIVE/);
    panel.setSharing(false);
    assert.match(textTree(panel.element), /● PAUSED/);
});

test('desktop share panel serializes source selection and pause transitions', async () => {
    const doc = fakeDocument();
    let finishChoose;
    let toggles = 0;
    const panel = buildDesktopSharePanel(doc, {
        onChooseSource: () => new Promise((resolve) => {
            finishChoose = resolve;
        }),
        onToggleSharing: async () => {
            toggles++;
            return true;
        }
    });
    const bar = panel.element.children[0];
    const choose = bar.children[2];
    const pause = bar.children[3];

    const pending = panel.chooseSource();
    while (!finishChoose) await Promise.resolve();
    assert.equal(choose.disabled, true);
    assert.equal(pause.disabled, true);
    await pause.dispatch('click');
    assert.equal(toggles, 0);

    finishChoose({ selected: false, cancelled: true });
    await pending;
    assert.equal(choose.disabled, false);
    assert.equal(pause.disabled, false);
});

test('browser and desktop display capture work is serialized through one queue', async () => {
    const events = [];
    let finishFirst;
    const first = runSerializedDisplayCapture(async () => {
        events.push('first:start');
        await new Promise((resolve) => {
            finishFirst = resolve;
        });
        events.push('first:end');
        return 'first';
    });
    while (!finishFirst) await Promise.resolve();

    const second = runSerializedDisplayCapture(async () => {
        events.push('second:start');
        return 'second';
    });
    await Promise.resolve();
    assert.deepEqual(events, ['first:start']);

    finishFirst();
    assert.deepEqual(await Promise.all([first, second]), ['first', 'second']);
    assert.deepEqual(events, ['first:start', 'first:end', 'second:start']);
});

test('display capture serialization survives a fresh HMR module generation', async () => {
    const freshModuleUrl = new URL(
        '../src/modules/core/browser/SharedBrowserManager.js',
        import.meta.url
    );
    freshModuleUrl.searchParams.set('queue-generation', `${Date.now()}-${Math.random()}`);
    const {
        runSerializedDisplayCapture: runFromFreshGeneration
    } = await import(freshModuleUrl.href);
    const events = [];
    let finishOldGeneration;
    const oldGeneration = runSerializedDisplayCapture(async () => {
        events.push('old:start');
        await new Promise((resolve) => {
            finishOldGeneration = resolve;
        });
        events.push('old:end');
    });
    while (!finishOldGeneration) await Promise.resolve();

    const freshGeneration = runFromFreshGeneration(async () => {
        events.push('fresh:start');
    });
    await Promise.resolve();
    assert.deepEqual(events, ['old:start']);

    finishOldGeneration();
    await Promise.all([oldGeneration, freshGeneration]);
    assert.deepEqual(events, ['old:start', 'old:end', 'fresh:start']);
});

test('serialized browser and desktop work cannot cross-wire one real broker frame', async () => {
    const broker = createDisplayCaptureBroker();
    const session = {
        setDisplayMediaRequestHandler(handler) {
            this.handler = handler;
        }
    };
    const frame = { processId: 7, routingId: 9 };
    const browserSource = { id: 'browser-guest-frame' };
    const desktopSource = { id: 'window:application:0' };
    const capture = () => new Promise((resolve) => {
        session.handler({ frame }, resolve);
    });
    let letBrowserCaptureProceed;
    let desktopStarted = false;

    const browser = runSerializedDisplayCapture(async () => {
        broker.prepare({
            session,
            frame,
            context: { kind: 'browser', surfaceId: 'surface_1234567890' },
            resolve: () => ({ video: browserSource })
        });
        await new Promise((resolve) => {
            letBrowserCaptureProceed = resolve;
        });
        return await capture();
    });
    while (!letBrowserCaptureProceed) await Promise.resolve();

    const desktop = runSerializedDisplayCapture(async () => {
        desktopStarted = true;
        broker.prepare({
            session,
            frame,
            context: { kind: 'desktop', selectionId: 'selection_1234567890' },
            resolve: () => ({ video: desktopSource })
        });
        return await capture();
    });
    await Promise.resolve();
    assert.equal(desktopStarted, false);
    assert.equal(broker.pending(session), 1);

    letBrowserCaptureProceed();
    assert.deepEqual(await browser, { video: browserSource });
    assert.deepEqual(await desktop, { video: desktopSource });
    assert.equal(broker.pending(session), 0);
});

test('desktop transport uses its own signals, custom capture, and permanently rejects control', async () => {
    const handlers = new Map();
    const network = {
        on(type, handler) { handlers.set(type, handler); },
        off(type, handler) {
            if (handlers.get(type) === handler) handlers.delete(type);
        }
    };
    const grid = {
        modules: {
            get(id) {
                if (id === 'core.network') return { api: network };
                if (id === 'core.users') {
                    return { api: { getCurrentUser: () => ({ publicKey: OWNER }) } };
                }
                if (id === 'core.entities') return { api: { get: () => ({}) } };
                return null;
            }
        }
    };
    const manager = new SharedBrowserManager(grid, {
        signals: DESKTOP_SHARE_SIGNAL,
        document: fakeDocument()
    });
    manager.start();

    for (const type of Object.values(DESKTOP_SHARE_SIGNAL)) {
        assert.equal(handlers.has(type), true, type);
    }
    assert.equal(handlers.has('browser-share-request'), false);

    const descriptor = createSharedBrowserDescriptor(() =>
        '12345678-1234-1234-1234-123456789012');
    let stopped = 0;
    let endedHandler = null;
    let endedSurface = null;
    const stream = {
        getTracks() {
            return [{
                stop() { stopped++; },
                addEventListener(type, handler) {
                    if (type === 'ended') endedHandler = handler;
                }
            }];
        }
    };
    const presented = [];
    let host = manager.registerHost(descriptor, {}, {
        entityId: 'entity-screen',
        controlSupported: false,
        keepCaptureAlive: true,
        reconnectOnCaptureEnd: false,
        captureStream: async ({ surfaceId }) => {
            assert.equal(surfaceId, 'selection_1234567890');
            return stream;
        },
        onStream: (value) => presented.push(value),
        onCaptureEnded: ({ surfaceId }) => {
            endedSurface = surfaceId;
        }
    });

    assert.ok(host);
    assert.equal(await manager.setHostControl(descriptor.shareId, true, host), false);
    await manager.setHostSurface(descriptor.shareId, 'selection_1234567890', host);
    assert.equal(await manager.startHostCapture(descriptor.shareId, host), stream);
    assert.equal(presented.at(-1), stream);

    endedHandler();
    await Promise.resolve();
    assert.equal(stopped, 1);
    assert.equal(host.shareEnabled, false);
    assert.equal(host.surfaceId, null);
    assert.equal(endedSurface, 'selection_1234567890');

    manager.setHostEntity(descriptor.shareId, null, host);
    assert.equal(stopped, 1, 'revoked capture is not restarted during retraction');

    manager.unregisterHost(descriptor.shareId, host);
    assert.equal(stopped, 1);
    assert.equal(presented.at(-1), null);
    manager.destroy();
});

test('leave-before-request ordering retires the delayed viewer generation', async () => {
    const grid = { modules: { get: () => null } };
    const manager = new SharedBrowserManager(grid, {
        bridge: null,
        document: fakeDocument(),
        signals: DESKTOP_SHARE_SIGNAL
    });
    manager._validEvent = () => true;
    manager._canView = () => true;
    const descriptor = createSharedBrowserDescriptor(() =>
        '12345678-1234-1234-1234-123456789012');
    let host = manager.registerHost(descriptor, {}, {
        entityId: 'entity-screen',
        initialShareEnabled: false,
        maxViewers: 1
    });
    const viewer = 'v'.repeat(130);
    const oldInputGeneration = 'input_generation_old_1234567890';
    const negotiationId = 'negotiation_old_1234567890';

    assert.equal(manager._onLeave({
        signer: viewer,
        payload: {
            ...descriptor,
            inputGeneration: oldInputGeneration,
            negotiationId
        }
    }), true, 'an early leave records a tombstone before its request exists');
    assert.equal(host.viewers.size, 0);

    manager.unregisterHost(descriptor.shareId, host, { notify: false });
    host = manager.registerHost(descriptor, {}, {
        entityId: 'entity-screen',
        initialShareEnabled: false,
        maxViewers: 1
    });
    assert.equal(host.retiredInputGenerations.get(viewer)?.has(oldInputGeneration), true,
        'the retirement survives a same-anchor host rebuild');

    assert.equal(await manager._onRequest({
        signer: viewer,
        timestamp: 1,
        receivedNetworkAt: 1,
        payload: {
            ...descriptor,
            inputGeneration: oldInputGeneration,
            negotiationId
        }
    }), false);
    assert.equal(host.viewers.size, 0, 'the delayed old request cannot occupy the slot');

    const freshInputGeneration = 'input_generation_new_1234567890';
    await manager._onRequest({
        signer: viewer,
        timestamp: 2,
        receivedNetworkAt: 2_000,
        payload: {
            ...descriptor,
            inputGeneration: freshInputGeneration,
            negotiationId: 'negotiation_new_1234567890'
        }
    });
    assert.equal(host.viewers.has(viewer), true,
        'a new generation can reclaim the bounded viewer slot');
    manager.destroy();
});

test('retired viewer generations stay bounded under signer churn', () => {
    const grid = { modules: { get: () => null } };
    const manager = new SharedBrowserManager(grid, {
        bridge: null,
        document: fakeDocument(),
        signals: DESKTOP_SHARE_SIGNAL
    });
    manager._validEvent = () => true;
    const descriptor = createSharedBrowserDescriptor(() =>
        '12345678-1234-1234-1234-123456789012');
    const host = manager.registerHost(descriptor, {}, {
        entityId: 'entity-screen',
        initialShareEnabled: false,
        maxViewers: 1
    });

    for (let index = 0; index < 80; index++) {
        const signer = `${String(index).padStart(3, '0')}${'v'.repeat(127)}`;
        assert.equal(manager._onLeave({
            signer,
            payload: {
                ...descriptor,
                inputGeneration: `input_generation_${String(index).padStart(4, '0')}`,
                negotiationId: `negotiation_generation_${String(index).padStart(4, '0')}`
            }
        }), true);
    }
    assert.equal(host.retiredInputGenerations.size, 32);
    assert.equal(host.retiredInputGenerations.has(`${'079'}${'v'.repeat(127)}`), true);
    manager.destroy();
});

test('carried viewer slots expire when they do not reconnect after a host rebuild', () => {
    const grid = { modules: { get: () => null } };
    const manager = new SharedBrowserManager(grid, {
        bridge: null,
        document: fakeDocument(),
        signals: DESKTOP_SHARE_SIGNAL
    });
    manager._canView = () => true;
    const descriptor = createSharedBrowserDescriptor(() =>
        '12345678-1234-1234-1234-123456789012');
    let host = manager.registerHost(descriptor, {}, {
        entityId: 'entity-screen',
        initialShareEnabled: false,
        maxViewers: 1
    });
    const viewer = 'v'.repeat(130);
    host.viewers.add(viewer);
    host.inputGenerations.set(viewer, 'input_generation_1234567890');

    manager.unregisterHost(descriptor.shareId, host, { notify: false });
    host = manager.registerHost(descriptor, {}, {
        entityId: 'entity-screen',
        initialShareEnabled: false,
        maxViewers: 1
    });
    assert.equal(host.viewers.has(viewer), true);
    assert.equal(host.carriedViewers.has(viewer), true);

    host.carriedViewerDeadline = Date.now() - 1;
    manager._revalidateHosts();
    assert.equal(host.viewers.has(viewer), false);
    assert.equal(host.carriedViewers.size, 0);
    manager.destroy();
});

test('an unfinished viewer request cannot reserve the bounded slot forever', async () => {
    const grid = { modules: { get: () => null } };
    const manager = new SharedBrowserManager(grid, {
        bridge: null,
        document: fakeDocument(),
        signals: DESKTOP_SHARE_SIGNAL
    });
    manager._validEvent = () => true;
    manager._canView = () => true;
    const descriptor = createSharedBrowserDescriptor(() =>
        '12345678-1234-1234-1234-123456789012');
    const host = manager.registerHost(descriptor, {}, {
        entityId: 'entity-screen',
        initialShareEnabled: false,
        maxViewers: 1
    });
    const firstViewer = 'v'.repeat(130);
    const secondViewer = 'w'.repeat(130);
    await manager._onRequest({
        signer: firstViewer,
        timestamp: 1,
        receivedNetworkAt: 1,
        payload: {
            ...descriptor,
            inputGeneration: 'input_generation_first_1234567890',
            negotiationId: 'negotiation_first_1234567890'
        }
    });
    assert.equal(host.viewers.has(firstViewer), true);

    host.viewerActivityAt.set(firstViewer, Date.now() - 60_000);
    await manager._onRequest({
        signer: secondViewer,
        timestamp: 2,
        receivedNetworkAt: 2_000,
        payload: {
            ...descriptor,
            inputGeneration: 'input_generation_second_1234567890',
            negotiationId: 'negotiation_second_1234567890'
        }
    });
    assert.equal(host.viewers.has(firstViewer), false);
    assert.equal(host.viewers.has(secondViewer), true);
    manager.destroy();
});

test('a resumable pause advertises probes that renew the viewer lease', async () => {
    const grid = { modules: { get: () => null } };
    const manager = new SharedBrowserManager(grid, {
        bridge: null,
        document: fakeDocument(),
        signals: DESKTOP_SHARE_SIGNAL
    });
    manager._validEvent = () => true;
    manager._canView = () => true;
    const broadcasts = [];
    manager._broadcastHostState = async (_host, status, overrides = {}) => {
        broadcasts.push({ status, overrides });
    };
    const descriptor = createSharedBrowserDescriptor(() =>
        '12345678-1234-1234-1234-123456789012');
    const host = manager.registerHost(descriptor, {}, {
        entityId: 'entity-screen',
        initialShareEnabled: true,
        maxViewers: 1
    });
    const viewer = 'v'.repeat(130);
    host.viewers.add(viewer);
    host.viewerActivityAt.set(viewer, Date.now() - 60_000);

    assert.equal(await manager.setHostShareEnabled(
        descriptor.shareId,
        false,
        host
    ), true);
    assert.equal(broadcasts.at(-1).overrides.reconnect, true);
    manager._revalidateHosts();
    assert.equal(host.viewers.has(viewer), true,
        'pausing starts the non-peer lease when the old active request is stale');

    host.viewerActivityAt.set(viewer, Date.now() - 60_000);
    await manager._onRequest({
        signer: viewer,
        timestamp: 2,
        receivedNetworkAt: 2_000,
        payload: {
            ...descriptor,
            inputGeneration: 'input_generation_probe_1234567890',
            negotiationId: 'negotiation_probe_1234567890'
        }
    });
    assert.equal(host.viewers.has(viewer), true);
    assert.ok(Date.now() - host.viewerActivityAt.get(viewer) < 1_000);

    assert.equal(await manager.setHostShareEnabled(
        descriptor.shareId,
        true,
        host
    ), true);
    assert.equal(broadcasts.at(-1).status, 'Sharing resumed');
    assert.equal(host.viewers.has(viewer), true);
    manager.destroy();
});

test('terminal destroy notifies the bounded roster retained across suspend', async () => {
    const sent = [];
    const network = {
        on() {},
        off() {},
        sendSignedToPublicKey(publicKey, type, payload) {
            sent.push({ publicKey, type, payload });
            return true;
        }
    };
    const grid = {
        modules: {
            get(id) {
                if (id === 'core.network') return { api: network };
                return null;
            }
        }
    };
    const manager = new SharedBrowserManager(grid, {
        bridge: null,
        document: fakeDocument(),
        signals: DESKTOP_SHARE_SIGNAL
    });
    manager.start();
    const descriptor = createSharedBrowserDescriptor(() =>
        '12345678-1234-1234-1234-123456789012');
    const host = manager.registerHost(descriptor, {}, {
        entityId: 'entity-screen',
        initialShareEnabled: false,
        maxViewers: 4
    });
    const viewer = 'v'.repeat(130);
    host.viewers.add(viewer);
    host.inputGenerations.set(viewer, 'input_generation_1234567890');
    host.negotiations.set(viewer, 'negotiation_generation_1234567890');

    assert.equal(manager.suspend(), true);
    assert.equal(host.viewers.size, 0);
    assert.equal(host.suspendedSubscribers.has(viewer), true);
    manager.destroy({ notify: true });
    await Promise.resolve();
    assert.ok(sent.some((entry) =>
        entry.publicKey === viewer
        && entry.type === DESKTOP_SHARE_SIGNAL.state
        && entry.payload.status === 'Owner stopped sharing'
        && entry.payload.sharing === false));
});

test('paused state responses use a bounded keepalive cadence', async () => {
    const grid = { modules: { get: () => null } };
    const manager = new SharedBrowserManager(grid, {
        bridge: null,
        document: fakeDocument(),
        signals: DESKTOP_SHARE_SIGNAL
    });
    manager._validEvent = () => true;
    const descriptor = createSharedBrowserDescriptor(() =>
        '12345678-1234-1234-1234-123456789012');
    const owner = 'h'.repeat(130);
    const inputGeneration = 'input_generation_probe_1234567890';
    const negotiationId = 'negotiation_probe_1234567890';
    const lifecycleId = 'lifecycle_probe_1234567890';
    let scheduledDelay = null;
    manager._scheduleViewerRetry = (viewer, { allowPaused } = {}) => {
        assert.equal(allowPaused, true);
        scheduledDelay = viewer.retryMs;
    };
    const viewer = {
        descriptor,
        ownerKey: owner,
        controller: {
            setState() {},
            setStream() {},
            destroy() {}
        },
        pc: null,
        inputGeneration,
        negotiationId,
        negotiationLifecycleId: null,
        probeNegotiationId: negotiationId,
        lifecycleId: null,
        retryTimer: null,
        retryMs: 1_500,
        revision: 0,
        reconnectLifecycleId: null,
        reconnectRevision: 0,
        sharing: true,
        allowControl: false,
        resumeOnOwnerJoin: false
    };
    manager.viewers.set(descriptor.shareId, viewer);

    assert.equal(await manager._onState({
        signer: owner,
        payload: {
            ...descriptor,
            inputGeneration,
            negotiationId,
            lifecycleId,
            revision: 1,
            sharing: false,
            reconnect: true
        }
    }), true);
    assert.equal(scheduledDelay, 15_000);
    assert.equal(viewer.retryMs, 15_000);
    manager.destroy();
});

test('pausing revokes tracks and peers before a stalled state send can settle', async () => {
    const grid = { modules: { get: () => null } };
    const manager = new SharedBrowserManager(grid, {
        bridge: null,
        document: fakeDocument(),
        signals: DESKTOP_SHARE_SIGNAL
    });
    const descriptor = createSharedBrowserDescriptor(() =>
        '12345678-1234-1234-1234-123456789012');
    let stopped = 0;
    let closed = 0;
    let finishBroadcast;
    const stream = {
        getTracks: () => [{ stop() { stopped++; } }]
    };
    const host = manager.registerHost(descriptor, {}, {
        initialShareEnabled: true
    });
    host.surfaceId = 'selection_1234567890';
    host.captureSurfaceId = host.surfaceId;
    host.stream = stream;
    host.peers.set('viewer', {
        pc: { close() { closed++; } },
        inputGeneration: 'input_1234567890',
        negotiationId: 'negotiation_1234567890',
        lifecycleId: host.lifecycleId
    });
    manager._broadcastHostState = () => new Promise((resolve) => {
        finishBroadcast = resolve;
    });

    const paused = manager.setHostShareEnabled(descriptor.shareId, false, host);
    assert.equal(stopped, 1);
    assert.equal(closed, 1);
    assert.equal(host.stream, null);
    assert.equal(await paused, true);
    finishBroadcast();
    manager.destroy();
});

test('suspending fences a capture that was already in flight', async () => {
    const grid = { modules: { get: () => null } };
    const manager = new SharedBrowserManager(grid, {
        bridge: null,
        document: fakeDocument(),
        signals: DESKTOP_SHARE_SIGNAL
    });
    const descriptor = createSharedBrowserDescriptor(() =>
        '12345678-1234-1234-1234-123456789012');
    let finishCapture;
    let stopped = 0;
    const host = manager.registerHost(descriptor, {}, {
        initialShareEnabled: true,
        captureStream: () => new Promise((resolve) => {
            finishCapture = resolve;
        })
    });
    host.surfaceId = 'selection_1234567890';
    const pending = manager.startHostCapture(descriptor.shareId, host);
    while (!finishCapture) await Promise.resolve();

    manager.suspend();
    finishCapture({
        getTracks: () => [{ stop() { stopped++; } }]
    });
    assert.equal(await pending, null);
    assert.equal(stopped, 1);
    assert.equal(host.stream, null);
    manager.destroy();
});

test('manager destroy initiates terminal host state before becoming inert', () => {
    const sent = [];
    const network = {
        on() {},
        off() {},
        sendSignedToPublicKey(publicKey, type, payload) {
            sent.push({ publicKey, type, payload });
            return true;
        }
    };
    const grid = {
        modules: {
            get(id) {
                if (id === 'core.network') return { api: network };
                return null;
            }
        }
    };
    const manager = new SharedBrowserManager(grid, {
        bridge: null,
        document: fakeDocument(),
        signals: DESKTOP_SHARE_SIGNAL
    });
    manager.start();
    const descriptor = createSharedBrowserDescriptor(() =>
        '12345678-1234-1234-1234-123456789012');
    const host = manager.registerHost(descriptor, {});
    const viewer = 'v'.repeat(130);
    host.viewers.add(viewer);
    host.inputGenerations.set(viewer, 'input_generation_1234567890');

    manager.destroy({ notify: true });
    assert.ok(sent.some((entry) =>
        entry.publicKey === viewer
        && entry.type === DESKTOP_SHARE_SIGNAL.state
        && entry.payload.status === 'Owner stopped sharing'
        && entry.payload.sharing === false));
});

test('stale Screen Share disposal cannot release a replacement selection', async () => {
    const descriptor = createSharedBrowserDescriptor(() =>
        '12345678-1234-1234-1234-123456789012');
    const oldRegistration = {};
    const replacementRegistration = {};
    const released = [];
    const cancelled = [];
    const previousDesktop = globalThis.gridDesktop;
    globalThis.gridDesktop = {
        desktopShare: {
            async cancelPicker(...args) {
                cancelled.push(args);
                return { cancelled: true };
            },
            async release(...args) {
                released.push(args);
                return { released: true };
            }
        }
    };
    desktops.localShares = new Map([[
        descriptor.shareId,
        {
            descriptor,
            registration: replacementRegistration,
            selection: { selectionId: 'selection_1234567890' }
        }
    ]]);
    const options = desktops._windowOptions({}, descriptor, {
        owner: true,
        manager: {
            isHostAnchorLive: () => false,
            unregisterHost: () => false
        },
        registration: oldRegistration
    });

    options.onDispose();
    await Promise.resolve();
    assert.equal(released.length, 0);
    assert.equal(cancelled.length, 0);
    assert.equal(desktops.localShares.get(descriptor.shareId).registration,
        replacementRegistration);
    globalThis.gridDesktop = previousDesktop;
});

test('a delayed current lookup cannot replace a newly chosen source', async (t) => {
    const descriptor = createSharedBrowserDescriptor(() =>
        '12345678-1234-1234-1234-123456789012');
    const previousDesktop = globalThis.gridDesktop;
    const previousDocument = globalThis.document;
    let resolveCurrent;
    const released = [];
    const surfaces = [];
    const oldSelection = {
        selected: true,
        selectionId: 'selection_old_1234567890',
        name: 'Old window',
        type: 'window'
    };
    const newSelection = {
        selected: true,
        selectionId: 'selection_new_1234567890',
        name: 'New window',
        type: 'window'
    };
    globalThis.document = fakeDocument();
    globalThis.gridDesktop = {
        desktopShare: {
            choose: async () => newSelection,
            async cancelPicker() { return { cancelled: false }; },
            current: () => new Promise((resolve) => {
                resolveCurrent = resolve;
            }),
            async prepare() { return { prepared: true }; },
            async release(_descriptor, selectionId) {
                released.push(selectionId);
                return { released: true };
            }
        }
    };
    const hosts = new Map();
    desktops.disabled = false;
    desktops.localShares = new Map();
    desktops.manager = {
        hosts,
        canRegisterHost: () => true,
        registerHost(active, _content, options) {
            const host = {
                descriptor: active,
                shareEnabled: options.initialShareEnabled === true
            };
            hosts.set(active.shareId, host);
            return host;
        },
        async setHostSurface(_shareId, surfaceId) {
            surfaces.push(surfaceId);
            return true;
        },
        async setHostShareEnabled(_shareId, enabled, host) {
            host.shareEnabled = enabled === true;
            return true;
        }
    };
    t.after(() => {
        desktops.localShares?.get(descriptor.shareId)?.panel?.destroy?.();
        globalThis.gridDesktop = previousDesktop;
        globalThis.document = previousDocument;
    });

    assert.ok(desktops._buildHost(descriptor, { mode: 'window' }));
    const local = desktops.localShares.get(descriptor.shareId);
    assert.deepEqual(await local.panel.chooseSource(), newSelection);
    assert.equal(local.selection.selectionId, newSelection.selectionId);

    resolveCurrent(oldSelection);
    await local.currentLookup;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(local.selection.selectionId, newSelection.selectionId);
    assert.deepEqual(surfaces, [newSelection.selectionId]);
    assert.deepEqual(released, [oldSelection.selectionId]);

    const pause = local.panel.element.children[0].children[3];
    await pause.dispatch('click');
    assert.equal(local.selection, null);
    assert.deepEqual(surfaces, [newSelection.selectionId, null]);
    assert.deepEqual(released, [
        oldSelection.selectionId,
        newSelection.selectionId
    ]);
    assert.match(textTree(local.panel.element), /Choose the source again to resume/);
});

test('a missing current capability makes a carried host inert', async (t) => {
    const descriptor = createSharedBrowserDescriptor(() =>
        '12345678-1234-1234-1234-123456789012');
    const previousDesktop = globalThis.gridDesktop;
    const previousDocument = globalThis.document;
    const calls = [];
    globalThis.document = fakeDocument();
    globalThis.gridDesktop = {
        desktopShare: {
            async choose() { return { selected: false, cancelled: true }; },
            async cancelPicker() { return { cancelled: false }; },
            async current() { return { selected: false }; },
            async prepare() { return { prepared: false }; },
            async release() { return { released: false }; }
        }
    };
    const hosts = new Map();
    desktops.disabled = false;
    desktops.localShares = new Map();
    desktops.manager = {
        hosts,
        canRegisterHost: () => true,
        registerHost(active) {
            const host = { descriptor: active, shareEnabled: true };
            hosts.set(active.shareId, host);
            return host;
        },
        async setHostShareEnabled(_shareId, enabled, host) {
            calls.push(['enabled', enabled]);
            host.shareEnabled = enabled === true;
            return true;
        },
        async setHostSurface(_shareId, surfaceId) {
            calls.push(['surface', surfaceId]);
            return true;
        }
    };
    t.after(() => {
        desktops.localShares?.get(descriptor.shareId)?.panel?.destroy?.();
        globalThis.gridDesktop = previousDesktop;
        globalThis.document = previousDocument;
    });

    assert.ok(desktops._buildHost(descriptor, { entityId: 'placed-share' }));
    const local = desktops.localShares.get(descriptor.shareId);
    await local.currentLookup;
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(calls, [
        ['enabled', false],
        ['surface', null]
    ]);
    assert.equal(local.registration.shareEnabled, false);
});

test('disabling core.desktops stops capture, releases the exact source, and suspends transport', async () => {
    const descriptor = createSharedBrowserDescriptor(() =>
        '12345678-1234-1234-1234-123456789012');
    const registration = {};
    const calls = [];
    const panel = {
        setSource(value) { calls.push(['source', value]); },
        setSharing(value) { calls.push(['sharing', value]); },
        setStatus(value) { calls.push(['status', value]); }
    };
    const previousDesktop = globalThis.gridDesktop;
    globalThis.gridDesktop = {
        desktopShare: {
            async release(value, selectionId) {
                calls.push(['release', value, selectionId]);
                return { released: true };
            }
        }
    };
    desktops.disabled = false;
    desktops.localShares = new Map([[
        descriptor.shareId,
        {
            descriptor,
            registration,
            selection: { selectionId: 'selection_1234567890' },
            panel
        }
    ]]);
    desktops.manager = {
        async setHostShareEnabled(shareId, enabled, expected) {
            calls.push(['enabled', shareId, enabled, expected]);
            return true;
        },
        async setHostSurface(shareId, surfaceId, expected) {
            calls.push(['surface', shareId, surfaceId, expected]);
            return true;
        },
        suspend() { calls.push(['suspend']); },
        resume() { calls.push(['resume']); }
    };

    await desktops.onDisable();
    assert.equal(desktops.disabled, true);
    assert.equal(desktops.localShares.get(descriptor.shareId).selection, null);
    assert.ok(calls.some((entry) => entry[0] === 'enabled' && entry[2] === false));
    assert.ok(calls.some((entry) => entry[0] === 'release'
        && entry[2] === 'selection_1234567890'));
    assert.ok(calls.some((entry) => entry[0] === 'suspend'));

    desktops.onEnable();
    assert.equal(desktops.disabled, false);
    assert.ok(calls.some((entry) => entry[0] === 'resume'));
    globalThis.gridDesktop = previousDesktop;
});

test('module reload releases unplaced 2D selections and carries only live anchors', async () => {
    const placed = createSharedBrowserDescriptor(() =>
        '12345678-1234-1234-1234-123456789012');
    const desktop = createSharedBrowserDescriptor(() =>
        '22345678-1234-1234-1234-123456789012');
    const released = [];
    const cancelled = [];
    const destroyedPanels = [];
    const previousDesktop = globalThis.gridDesktop;
    globalThis.gridDesktop = {
        desktopShare: {
            async cancelPicker(descriptor) {
                cancelled.push(descriptor.shareId);
                return { cancelled: true };
            },
            async release(descriptor, selectionId) {
                released.push([descriptor.shareId, selectionId]);
                return { released: true };
            }
        }
    };
    desktops.manager = {
        isHostAnchorLive(shareId) {
            return shareId === placed.shareId;
        },
        destroy() {},
        captureReloadState() {
            return [
                { descriptor: placed },
                { descriptor: desktop }
            ];
        }
    };
    desktops.localShares = new Map([
        [placed.shareId, {
            descriptor: placed,
            registration: {},
            selection: { selectionId: 'selection_placed_1234' },
            mode: 'window',
            panel: { destroy() { destroyedPanels.push(placed.shareId); } }
        }],
        [desktop.shareId, {
            descriptor: desktop,
            registration: {},
            selection: { selectionId: 'selection_desktop_123' },
            mode: 'screen',
            panel: { destroy() { destroyedPanels.push(desktop.shareId); } }
        }]
    ]);
    desktops.reloadShareOptions = new Map();
    desktops.disabled = false;

    const state = await desktops.onUnload({}, { reloading: true });
    assert.deepEqual(state.hosts.map((record) => record.descriptor.shareId), [placed.shareId]);
    assert.deepEqual(state.localOptions, [{
        shareId: placed.shareId,
        mode: 'window'
    }]);
    assert.deepEqual(released, [[desktop.shareId, 'selection_desktop_123']]);
    assert.deepEqual(new Set(cancelled), new Set([placed.shareId, desktop.shareId]));
    assert.deepEqual(new Set(destroyedPanels), new Set([placed.shareId, desktop.shareId]));
    globalThis.gridDesktop = previousDesktop;
});

for (const portal of [false, true]) {
test(`module reload revokes a placed ${portal ? 'portal screen' : 'window'} source and carries an inert host`, async () => {
    const descriptor = createSharedBrowserDescriptor(() =>
        '12345678-1234-1234-1234-123456789012');
    const calls = [];
    const previousDesktop = globalThis.gridDesktop;
    globalThis.gridDesktop = {
        desktopShare: {
            async cancelPicker(active) {
                calls.push(['cancel-picker', active.shareId]);
                return { cancelled: true };
            },
            async release(active, selectionId) {
                calls.push(['release', active.shareId, selectionId]);
                return { released: false };
            }
        }
    };
    desktops.manager = {
        isHostAnchorLive: () => true,
        async setHostShareEnabled(shareId, enabled) {
            calls.push(['enabled', shareId, enabled]);
            return true;
        },
        async setHostSurface(shareId, surfaceId) {
            calls.push(['surface', shareId, surfaceId]);
            return true;
        },
        destroy() {},
        captureReloadState() {
            return [{
                descriptor,
                shareEnabled: true,
                allowControl: false
            }];
        }
    };
    desktops.localShares = new Map([[
        descriptor.shareId,
        {
            descriptor,
            registration: {},
            selection: {
                selected: true,
                selectionId: 'selection_window_1234567890',
                type: portal ? 'screen' : 'window',
                portal
            },
            mode: 'window',
            panel: { destroy() {} }
        }
    ]]);
    desktops.reloadShareOptions = new Map();
    desktops.disabled = false;

    const state = await desktops.onUnload({}, { reloading: true });
    assert.equal(state.hosts[0].shareEnabled, false);
    assert.equal(state.hosts[0].allowControl, false);
    assert.ok(calls.some((entry) => entry[0] === 'enabled' && entry[2] === false));
    assert.ok(calls.some((entry) => entry[0] === 'surface' && entry[2] === null));
    assert.ok(calls.some((entry) => entry[0] === 'release'
        && entry[2] === 'selection_window_1234567890'));
    assert.ok(calls.some((entry) => entry[0] === 'cancel-picker'
        && entry[1] === descriptor.shareId));
    globalThis.gridDesktop = previousDesktop;
});

}

test('core.desktops opens a public safe descriptor and registers mode-specific commands', async (t) => {
    const windows = [];
    const kinds = new Map();
    const commands = new Map();
    const buildCalls = [];
    const logs = [];
    let chooseCalls = 0;
    const ui = {
        createWindow(options) { windows.push(options); },
        registerWindowKind(kind, builder, options) {
            kinds.set(kind, { builder, options });
            return () => kinds.delete(kind);
        }
    };
    const consoleApi = {
        registerCommand(name, callback, help, options) {
            commands.set(name, { callback, help, options });
        },
        log(message) { logs.push(message); }
    };
    const grid = {
        moduleId: 'core.desktops',
        modules: {
            get(id) {
                if (id === 'core.ui') return { api: ui };
                if (id === 'core.console') return { api: consoleApi };
                if (id === 'core.users') {
                    return { api: { getCurrentUser: () => ({ publicKey: OWNER }) } };
                }
                return null;
            },
            on() {}
        }
    };
    const ctx = {
        previousState: null,
        use(value) { return value; }
    };
    const previousBuild = desktops._buildHost;
    desktops._buildHost = function (descriptor, options = {}) {
        buildCalls.push(options);
        this.localShares.set(descriptor.shareId, {
            descriptor,
            panel: {
                chooseSource: async () => {
                    chooseCalls++;
                    return { selected: true };
                },
                setStatus() {},
                destroy() {}
            }
        });
        return {
            title: 'Screen Share',
            content: {},
            width: 760,
            height: 560,
            privatePlacement: false
        };
    };
    globalThis.gridDesktop = {
        desktopShare: {
            async choose() {},
            async cancelPicker() {},
            async current() {},
            async prepare() {},
            async release() {}
        }
    };
    globalThis.RTCPeerConnection = class {};
    t.after(async () => {
        desktops._buildHost = previousBuild;
        await desktops.onUnload(grid, {});
        delete globalThis.gridDesktop;
        delete globalThis.RTCPeerConnection;
    });

    assert.equal(hasDesktopShareBridge(), true);
    await desktops.onLoad(grid, ctx);
    const opened = await desktops.api.openShare({ mode: 'window' });

    assert.equal(opened.selected, true);
    assert.equal(windows.length, 1);
    assert.equal(windows[0].kind, DESKTOP_SHARE_WINDOW_KIND);
    assert.equal(windows[0].privatePlacement, false);
    assert.deepEqual(Object.keys(windows[0].params).sort(), ['generation', 'shareId', 'version']);
    assert.equal('sourceId' in windows[0].params, false);
    assert.equal('name' in windows[0].params, false);
    assert.equal(kinds.has(DESKTOP_SHARE_WINDOW_KIND), true);
    assert.equal(commands.has('screen-share'), true);
    assert.equal(commands.has('window-share'), true);
    assert.equal(commands.get('share').options.aliases, undefined);
    const disabledDescriptor = createSharedBrowserDescriptor(() =>
        '32345678-1234-1234-1234-123456789012');
    desktops.disabled = true;
    assert.ok(kinds.get(DESKTOP_SHARE_WINDOW_KIND).builder(disabledDescriptor, {
        entity: {
            id: 'screen-share-disabled',
            data: { owner: OWNER }
        }
    }), 'a disabled module still rebuilds an inert placed view');
    desktops.disabled = false;
    assert.equal(buildCalls[0].mode, 'window');
    assert.equal(chooseCalls, 1);

    await commands.get('screen-share').callback();
    await commands.get('window-share').callback();
    assert.equal(buildCalls.at(-2).mode, 'screen');
    assert.equal(buildCalls.at(-1).mode, 'window');
    assert.equal(chooseCalls, 3);

    for (const [args, mode] of [[[], 'all'], [['window'], 'window'], [['screen'], 'screen']]) {
        await commands.get('share').callback(args);
        assert.deepEqual(buildCalls.at(-1), { mode });
    }
    assert.equal(chooseCalls, 6);
    const windowCount = windows.length;
    for (const unsupported of ['rustdesk', 'unknown']) {
        await commands.get('share').callback([unsupported]);
        assert.equal(windows.length, windowCount, 'unsupported modes must not open a share');
        assert.equal(chooseCalls, 6, 'unsupported modes must not open the source picker');
        assert.equal(logs.at(-1), 'Usage: share [window|screen]');
    }
    assert.doesNotMatch(commands.get('share').help, /rustdesk/i);

    const copied = kinds.get(DESKTOP_SHARE_WINDOW_KIND).options.duplicateParams(windows[0].params);
    assert.notEqual(copied.shareId, windows[0].params.shareId);
    assert.deepEqual(Object.keys(copied).sort(), ['generation', 'shareId', 'version']);
});

test('computer audio is opt-in, platform gated, and local preview remains muted', async () => {
    for (const supported of [true, false]) {
        const calls = [];
        const panel = buildDesktopSharePanel(fakeDocument(), {
            audioSupported: supported,
            onChooseSource: async (...args) => { calls.push(args); }
        });
        const checkbox = panel.element.children[1].children[0];
        assert.equal(checkbox.disabled, !supported);
        await panel.chooseSource();
        assert.equal(calls[0][1], false);
        checkbox.checked = true;
        await panel.chooseSource();
        assert.equal(calls[1][1], supported);
        assert.equal(panel.video.muted, true);
        panel.destroy();
    }
});

test('shared viewer exposes local mute and volume only for audio streams', async () => {
    const viewer = buildSharedBrowserViewer(createSharedBrowserDescriptor(() => 'audio_share_1234567890'), fakeDocument());
    assert.equal(viewer.video.attributes.get('data-grid-long-press'), 'off',
        'a held finger is input for the shared page');
    const banner = viewer.element.children[0];
    const mute = banner.children[3];
    const volume = banner.children[4];
    assert.equal(mute.hidden, true);
    viewer.setStream({ getAudioTracks: () => [{}] });
    assert.equal(mute.hidden, false);
    await mute.dispatch('click');
    assert.equal(viewer.video.muted, true);
    await mute.dispatch('click');
    assert.equal(viewer.video.muted, false);
    volume.value = '0.4';
    await volume.dispatch('input');
    assert.equal(viewer.video.volume, 0.4);
    viewer.setStream(null);
    assert.equal(mute.hidden, true);
    viewer.destroy();
});

test('desktop audio platform support and Linux flags preserve caller features', () => {
    for (const version of ['13.0', '14.1', '14.2', '26.6.2']) assert.equal(supportsDesktopAudio('darwin', version), true);
    for (const version of ['', 'unknown', '12.7.6', '13bad']) assert.equal(supportsDesktopAudio('darwin', version), false);
    assert.equal(supportsDesktopAudio('linux'), true);
    assert.equal(supportsDesktopAudio('win32'), true);
    assert.equal(supportsDesktopAudio('freebsd'), false);
    let features = 'ExistingFeature';
    const app = { commandLine: {
        getSwitchValue: () => features,
        appendSwitch: (name, value) => { assert.equal(name, 'enable-features'); features = value; }
    }};
    configureDesktopAudio(app, 'linux');
    configureDesktopAudio(app, 'linux');
    assert.equal(features, 'ExistingFeature,PulseaudioLoopbackForScreenShare');
    configureDesktopAudio(app, 'darwin');
    assert.equal(features, 'ExistingFeature,PulseaudioLoopbackForScreenShare');
});

test('audio capture rejects missing/dead tracks and stops all acquired media', async () => {
    for (const state of [null, 'ended', 'live']) {
        let stopped = 0;
        const stream = { getAudioTracks: () => state ? [{ readyState: state }] : [],
            getTracks: () => [{ stop: () => stopped++ }] };
        const mediaDevices = { getDisplayMedia: async (constraints) => {
            assert.deepEqual(constraints.audio, { echoCancellation: false, noiseSuppression: false, autoGainControl: false });
            return stream;
        }};
        if (state === 'live') {
            assert.equal(await captureDesktopStream(mediaDevices, true), stream);
            assert.equal(stopped, 0);
        } else {
            await assert.rejects(captureDesktopStream(mediaDevices, true), /Could not start computer audio/);
            assert.equal(stopped, 1);
        }
    }
    await assert.rejects(captureDesktopStream({ getDisplayMedia: async () => { throw new Error('denied'); } }, true), /recording permissions/);
    const videoOnly = {};
    assert.equal(await captureDesktopStream({ getDisplayMedia: async ({audio}) => {
        assert.equal(audio, false); return videoOnly;
    }}), videoOnly);
});

test('malformed audio-track lists produce the capture error and stop acquired video', async () => {
    for (const result of [undefined, null, {}, 'audio', [null], [undefined]]) {
        let stopped = 0;
        const stream = {
            getAudioTracks: () => result,
            getTracks: () => [{ stop: () => stopped++ }]
        };
        await assert.rejects(captureDesktopStream({ getDisplayMedia: async () => stream }, true),
            (error) => error.message.startsWith('Could not start computer audio.')
                && error.cause?.message === 'The system did not provide a live audio track');
        assert.equal(stopped, 1);
    }
    let stopped = 0;
    const stream = { getTracks: () => [{ stop: () => stopped++ }] };
    await assert.rejects(captureDesktopStream({ getDisplayMedia: async () => stream }, true),
        /Could not start computer audio/);
    assert.equal(stopped, 1);
});

test('older macOS automatically selects ScreenCaptureKit before audio capture', () => {
    for (const version of ['13', '13.0', '13.6.9', '14', '14.0', '14.1', '14.1.2']) {
        assert.equal(desktopAudioBackend('darwin', version), 'screencapturekit');
        const switches = new Map([
            ['enable-features', 'UserEnabledFeature'],
            ['disable-features', 'UserDisabledFeature']
        ]);
        const app = { commandLine: {
            getSwitchValue: (name) => switches.get(name),
            appendSwitch: (name, value) => switches.set(name, value)
        }};
        configureDesktopAudio(app, 'darwin', version);
        configureDesktopAudio(app, 'darwin', version);
        assert.equal(switches.get('enable-features'), 'UserEnabledFeature');
        assert.equal(switches.get('disable-features'),
            'UserDisabledFeature,MacCatapLoopbackAudioForScreenShare');
    }
});

test('modern macOS retains CoreAudio Tap and unsupported systems do not change flags', () => {
    for (const version of ['14.2', '14.2.1', '14.7', '15.0', '26.6.2']) {
        assert.equal(desktopAudioBackend('darwin', version), 'coreaudio-tap');
        configureDesktopAudio({ commandLine: {
            getSwitchValue: () => assert.fail('modern macOS must retain existing feature settings'),
            appendSwitch: () => assert.fail('modern macOS must retain existing feature settings')
        }}, 'darwin', version);
    }
    for (const version of ['12.7.6', '', 'unknown', undefined, null, 13]) {
        assert.equal(desktopAudioBackend('darwin', version), null);
        configureDesktopAudio({}, 'darwin', version);
    }
});
