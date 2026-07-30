import assert from 'node:assert/strict';
import test from 'node:test';

import {
    createDisplayCaptureBroker,
    displayCaptureFrameKey
} from '../electron/display-capture.js';
import {
    createDesktopSharingSelectionRegistry,
    desktopSharingDescriptor,
    desktopSharingSourceDisplayId,
    filterDesktopSharingSources,
    parseDesktopSharingDescriptor
} from '../electron/desktop-sharing-policy.js';

const DESCRIPTOR = {
    version: 1,
    shareId: 'share_1234567890abcdef',
    generation: 'generation_1234567890abcdef'
};
const OTHER_DESCRIPTOR = {
    version: 1,
    shareId: 'share_abcdefghijklmnop',
    generation: 'generation_abcdefghijklmnop'
};

function fakeSession() {
    return {
        installs: 0,
        setDisplayMediaRequestHandler(handler) {
            this.installs++;
            this.displayHandler = handler;
        }
    };
}

function frame(processId, routingId, top = null) {
    const value = { processId, routingId };
    value.top = top || value;
    return value;
}

function requestCapture(session, requestFrame) {
    return new Promise((resolve) => {
        session.displayHandler({ frame: requestFrame, videoRequested: true }, resolve);
    });
}

test('display-capture broker installs once and consumes exact-frame async grants once', async () => {
    const broker = createDisplayCaptureBroker();
    const session = fakeSession();
    const ownerFrame = frame(12, 34);
    const childFrame = frame(50, 60, ownerFrame);
    const otherFrame = frame(12, 35);
    const video = { id: 'internal-electron-source' };

    broker.prepare({
        session,
        frame: ownerFrame,
        context: { kind: 'desktop', selectionId: 'owner' },
        resolve: async ({ frameKey }) => {
            assert.equal(frameKey, '12:34');
            await Promise.resolve();
            return { video };
        }
    });
    broker.prepare({
        session,
        frame: otherFrame,
        context: { kind: 'browser', surfaceId: 'other' },
        resolve: () => Promise.reject(new Error('source disappeared'))
    });
    assert.equal(session.installs, 1);
    assert.equal(broker.pending(session), 2);

    assert.deepEqual(await requestCapture(session, frame(99, 99)), {},
        'an unprepared frame is denied');
    assert.deepEqual(await requestCapture(session, childFrame), {},
        'a child frame cannot consume the main frame grant');
    assert.deepEqual(await requestCapture(session, ownerFrame), { video },
        'the exact prepared frame consumes its grant');
    assert.deepEqual(await requestCapture(session, ownerFrame), {},
        'the grant is one shot');
    assert.deepEqual(await requestCapture(session, otherFrame), {},
        'resolver rejection denies instead of escaping');
    assert.equal(broker.pending(session), 0);
});

test('display-capture grants reject overlap, expire, and release only exact context', async () => {
    let now = 1_000;
    const timerCallbacks = [];
    const broker = createDisplayCaptureBroker({
        now: () => now,
        ttlMs: 50,
        setTimer: (callback) => {
            timerCallbacks.push(callback);
            return { unref() {} };
        },
        clearTimer() {}
    });
    const session = fakeSession();
    const ownerFrame = frame(7, 8);
    const first = broker.prepare({
        session,
        frame: ownerFrame,
        context: { kind: 'desktop', selectionId: 'first' },
        resolve: () => ({ video: { generation: 1 } })
    });
    assert.throws(() => broker.prepare({
        session,
        frame: ownerFrame,
        context: { kind: 'browser', surfaceId: 'second' },
        resolve: () => ({ video: { generation: 2 } })
    }), /already being prepared/);
    assert.equal(broker.release({
        session,
        frame: ownerFrame,
        context: { kind: 'browser', surfaceId: 'second' }
    }), false, 'another feature cannot release the outstanding grant');
    assert.equal(broker.release({
        session,
        frame: ownerFrame
    }), false, 'omitting the context cannot wildcard-release a grant');
    assert.equal(broker.pending(session), 1);
    timerCallbacks.shift()();
    assert.equal(broker.pending(session), 0,
        'the scheduled expiry removes an unused grant without a media request');
    assert.equal(first.release(), false, 'the timer already retired the exact grant');

    broker.prepare({
        session,
        frame: ownerFrame,
        context: { kind: 'desktop', selectionId: 'expired-on-take' },
        resolve: () => ({ video: { generation: 3 } })
    });
    now += 51;
    assert.deepEqual(await requestCapture(session, ownerFrame), {});
    assert.equal(broker.pending(session), 0);
    assert.equal(displayCaptureFrameKey({ processId: 'bad', routingId: 2 }), null);
});

test('desktop-sharing descriptors publish only opaque share identity', () => {
    const made = desktopSharingDescriptor({
        ...DESCRIPTOR,
        sourceId: 'window:secret',
        application: 'RustDesk',
        title: 'Private support session'
    });
    assert.deepEqual(made, DESCRIPTOR);
    assert.deepEqual(
        parseDesktopSharingDescriptor({ ...made, sourceId: 'screen:also-secret' }),
        DESCRIPTOR
    );
    assert.equal(parseDesktopSharingDescriptor({ ...made, shareId: 'short' }), null);
    assert.equal(JSON.stringify(made).includes('source'), false);
});

test('desktop source filtering honors modes, Grid exclusion, deduplication, and bounds', () => {
    const sources = [
        { id: 'screen:1:0', name: 'Primary display', display_id: 'display-1001' },
        { id: 'window:grid:0', name: 'Grid' },
        { id: 'window:rustdesk:0', name: `  RustDesk\n${'x'.repeat(200)}  ` },
        { id: 'window:rustdesk:0', name: 'Duplicate' },
        { id: 'unknown:1', name: 'Unknown source' }
    ];
    const entries = filterDesktopSharingSources(sources, {
        mode: 'all',
        maxSources: 2,
        excludeSource: (source) => source.name === 'Grid'
    });
    assert.equal(entries.length, 2);
    assert.deepEqual(entries.map((entry) => entry.type), ['screen', 'window']);
    assert.equal(entries[1].label.startsWith('RustDesk x'), true);
    assert.equal(entries[1].label.length, 120);
    assert.equal(entries[1].source.id, 'window:rustdesk:0',
        'source ids remain available only in the internal picker entry');
    assert.equal(entries[0].displayId, 'display-1001',
        'the native display identity stays in the internal picker entry');

    const screens = filterDesktopSharingSources(sources, { mode: 'screen' });
    assert.deepEqual(screens.map((entry) => entry.source.id), ['screen:1:0']);
    assert.deepEqual(
        filterDesktopSharingSources(sources, {
            mode: 'all',
            excludeSource() {
                throw new Error('could not classify');
            }
        }),
        [],
        'a failed recursive-capture exclusion hook fails closed'
    );
    assert.deepEqual(
        filterDesktopSharingSources([
            { id: 'screen:2:0', name: 'Missing display id' },
            { id: 'screen:3:0', name: 'Empty display id', display_id: '' },
            {
                id: 'screen:4:0',
                name: 'Oversized display id',
                display_id: 'd'.repeat(257)
            },
            {
                id: 'screen:5:0',
                name: 'Control character display id',
                display_id: 'display\n5'
            }
        ], { mode: 'screen' }),
        [],
        'screens without a bounded nonempty native display id fail closed'
    );
    assert.equal(desktopSharingSourceDisplayId(sources[0]), 'display-1001');
    assert.equal(desktopSharingSourceDisplayId({ display_id: '0' }), '0',
        'Electron display id zero is a valid string identity');
    assert.deepEqual(
        filterDesktopSharingSources([
            { id: 'screen:2:0', name: 'Missing display id' },
            { id: 'window:terminal:0', name: 'Terminal' }
        ], { mode: 'all' }).map((entry) => entry.source.id),
        ['window:terminal:0'],
        'an invalid screen does not hide otherwise valid windows'
    );
});

test('desktop selections are bounded and exact-owner/generation/descriptor capabilities', () => {
    let id = 0;
    const registry = createDesktopSharingSelectionRegistry({
        maxGlobal: 2,
        maxPerOwner: 1,
        createSelectionId: () => `selection_${String(++id).padStart(16, '0')}`
    });
    const owner = {};
    const otherOwner = {};
    const firstSource = { id: 'window:rustdesk:0', name: 'RustDesk session' };
    const replacementSource = {
        id: 'screen:1:0',
        name: 'Primary display',
        display_id: 'display-1001'
    };

    const first = registry.select({
        owner,
        ownerGeneration: 3,
        descriptor: DESCRIPTOR,
        mode: 'window',
        source: firstSource
    });
    assert.ok(first);
    assert.deepEqual(Object.keys(first).sort(),
        ['descriptor', 'mode', 'selectionId', 'source']);
    assert.deepEqual(first.source, { type: 'window', label: 'RustDesk session' });
    assert.equal(JSON.stringify(first).includes('window:rustdesk:0'), false,
        'public summaries never carry Electron source ids');
    assert.equal(registry.current({
        owner,
        ownerGeneration: 4,
        descriptor: DESCRIPTOR
    }), null, 'renderer generations cannot inherit a selection');
    assert.equal(registry.resolve({
        owner: otherOwner,
        ownerGeneration: 3,
        descriptor: DESCRIPTOR,
        selectionId: first.selectionId
    }), null, 'another Grid window cannot use the local capability');
    assert.equal(registry.resolve({
        owner,
        ownerGeneration: 3,
        descriptor: OTHER_DESCRIPTOR,
        selectionId: first.selectionId
    }), null, 'the capability is bound to its public share descriptor');
    assert.equal(
        registry.resolve({
            owner,
            ownerGeneration: 3,
            descriptor: DESCRIPTOR,
            selectionId: first.selectionId
        }).source,
        firstSource,
        'the source object is available only through the main-process resolver'
    );

    assert.equal(registry.select({
        owner,
        ownerGeneration: 3,
        descriptor: OTHER_DESCRIPTOR,
        mode: 'screen',
        source: replacementSource
    }), null, 'the per-owner cap is enforced');

    const replacement = registry.select({
        owner,
        ownerGeneration: 3,
        descriptor: DESCRIPTOR,
        mode: 'screen',
        source: replacementSource
    });
    assert.ok(replacement, 're-selecting the same share is allowed at the cap');
    assert.notEqual(replacement.selectionId, first.selectionId);
    assert.equal(JSON.stringify(replacement).includes('display-1001'), false,
        'public summaries never carry native display ids');
    assert.equal(registry.resolve({
        owner,
        ownerGeneration: 3,
        descriptor: DESCRIPTOR,
        selectionId: replacement.selectionId
    }).displayId, 'display-1001',
    'the native display id is available only through the main-process resolver');
    assert.equal(registry.resolve({
        owner,
        ownerGeneration: 3,
        descriptor: DESCRIPTOR,
        selectionId: first.selectionId
    }), null, 're-selection revokes the stale capability');

    assert.ok(registry.select({
        owner: otherOwner,
        ownerGeneration: 0,
        descriptor: OTHER_DESCRIPTOR,
        mode: 'window',
        source: firstSource
    }));
    assert.equal(registry.size, 2);
    assert.equal(registry.select({
        owner: {},
        ownerGeneration: 0,
        descriptor: DESCRIPTOR,
        mode: 'screen',
        source: replacementSource
    }), null, 'the global cap is enforced');

    assert.equal(registry.releaseGeneration(owner, 4), 1);
    assert.equal(registry.size, 1);
    assert.equal(registry.releaseOwner(otherOwner), 1);
    assert.equal(registry.size, 0);
});

test('window selections can be consumed exactly once without weakening capability fencing', () => {
    let id = 0;
    const registry = createDesktopSharingSelectionRegistry({
        createSelectionId: () => `selection_${String(++id).padStart(16, '0')}`
    });
    const owner = {};
    const source = { id: 'window:rustdesk:0', name: 'RustDesk session' };
    const selected = registry.select({
        owner,
        ownerGeneration: 7,
        descriptor: DESCRIPTOR,
        mode: 'window',
        source
    });
    const criteria = {
        owner,
        ownerGeneration: 7,
        descriptor: DESCRIPTOR,
        selectionId: selected.selectionId
    };

    assert.equal(registry.consumeForCapture({
        ...criteria,
        ownerGeneration: 8
    }), null, 'another renderer generation cannot consume the capability');
    assert.strictEqual(registry.consumeForCapture(criteria).source, source);
    assert.equal(registry.consumeForCapture(criteria), null,
        'the window capability is one shot');
    assert.equal(registry.current({
        owner,
        ownerGeneration: 7,
        descriptor: DESCRIPTOR
    }), null);
});
