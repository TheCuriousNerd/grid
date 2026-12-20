// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

import {
    DESKTOP_SHARING_IPC,
    registerDesktopSharingIpc
} from '../electron/desktop-sharing.js';
import { createDisplaySourcePickerCoordinator } from '../electron/display-source-picker.js';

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

function fakeIpcMain() {
    const handlers = new Map();
    return {
        handlers,
        handle(channel, handler) {
            if (handlers.has(channel)) throw new Error(`duplicate ${channel}`);
            handlers.set(channel, handler);
        },
        removeHandler(channel) {
            handlers.delete(channel);
        }
    };
}

function fakeEvent(owner, session = {}) {
    const mainFrame = { processId: 11, routingId: 22 };
    return {
        owner,
        sender: { session, mainFrame },
        senderFrame: mainFrame
    };
}

function source(id, name, details = {}) {
    return { id, name, ...details };
}

function registerHarness({
    sources = [source('window:application:0', 'Example app')],
    chooseSource = async ({ sources: choices }) => choices[0] || null,
    excludeSource = null,
    pipeWirePortal = false,
    getSources = null,
    platform = 'linux',
    systemVersion = '26.6.2'
} = {}) {
    const ipcMain = fakeIpcMain();
    const owner = { isDestroyed: () => false };
    let ownerGeneration = 3;
    let id = 0;
    const broker = {
        prepareCalls: [],
        releaseCalls: [],
        prepare(options) {
            this.prepareCalls.push(options);
            return { prepared: true };
        },
        release(options) {
            this.releaseCalls.push(options);
            return true;
        }
    };
    const desktopCapturer = {
        calls: [],
        sources,
        async getSources(options) {
            this.calls.push(options);
            if (typeof getSources === 'function') {
                return await getSources(options, this.calls.length);
            }
            return this.sources;
        }
    };
    const picker = {
        calls: [],
        async choose(options) {
            this.calls.push(options);
            return await chooseSource(options);
        }
    };
    const registration = registerDesktopSharingIpc({
        ipcMain,
        desktopCapturer,
        chooseSource: (options) => picker.choose(options),
        pickerCoordinator: createDisplaySourcePickerCoordinator(),
        auth: (event) => event.owner === owner ? owner : null,
        generation: () => ownerGeneration,
        broker,
        platform,
        systemVersion,
        excludeSource,
        pipeWirePortal,
        createSelectionId: () => `selection_${String(++id).padStart(16, '0')}`
    });
    return {
        ipcMain,
        owner,
        event: fakeEvent(owner),
        broker,
        desktopCapturer,
        picker,
        registration,
        setGeneration(value) {
            ownerGeneration = value;
        }
    };
}

test('desktop IPC picker defaults to Cancel and distinguishes cancel from unavailable', async () => {
    const cancelled = registerHarness({
        chooseSource: async () => null
    });
    const chooseCancelled = cancelled.ipcMain.handlers.get(DESKTOP_SHARING_IPC.choose);
    const result = await chooseCancelled(cancelled.event, {
        descriptor: DESCRIPTOR,
        mode: 'window'
    });
    const options = cancelled.picker.calls[0];
    assert.equal(options.target, 'Grid');
    assert.match(options.privacyMessage, /Everything visible inside the selected source/);
    assert.deepEqual(result, {
        selected: false,
        cancelled: true,
        reason: 'cancelled'
    });
    assert.equal(cancelled.registration.selections.size, 0);
    cancelled.registration.dispose();

    const unavailable = registerHarness({ sources: [] });
    const chooseUnavailable = unavailable.ipcMain.handlers.get(DESKTOP_SHARING_IPC.choose);
    assert.deepEqual(await chooseUnavailable(unavailable.event, {
        descriptor: DESCRIPTOR,
        mode: 'window'
    }), {
        selected: false,
        cancelled: false,
        reason: 'unavailable',
        message: 'No capturable screens or windows are available'
    });
    unavailable.registration.dispose();
});

for (const kind of ['window', 'screen']) {
    test(`PipeWire ${kind} source is confirmed once and never re-enumerated`, async () => {
        const nativeSource = source(`${kind}:portal:0`, 'Portal selection');
        const h = registerHarness({ pipeWirePortal: true, sources: [nativeSource] });
        const selected = await h.ipcMain.handlers.get(DESKTOP_SHARING_IPC.choose)(h.event, {
            descriptor: DESCRIPTOR, mode: 'screen', shareComputerAudio: true
        });
        assert.equal(selected.selected, true);
        assert.equal(selected.portal, true);
        assert.equal(h.picker.calls[0].shareComputerAudio, true);
        assert.equal(h.desktopCapturer.calls.length, 1);
        assert.deepEqual(h.desktopCapturer.calls[0].types, ['screen', 'window']);
        const prepare = h.ipcMain.handlers.get(DESKTOP_SHARING_IPC.prepare);
        assert.equal((await prepare(h.event, {
            descriptor: DESCRIPTOR, selectionId: selected.selectionId
        })).prepared, true);
        assert.equal(h.desktopCapturer.calls.length, 1);
        assert.deepEqual(await h.broker.prepareCalls[0].resolve(), { video: nativeSource, audio: 'loopback' });
        assert.equal(await h.broker.prepareCalls[0].resolve(), null);
        assert.deepEqual(await prepare(h.event, {
            descriptor: DESCRIPTOR, selectionId: selected.selectionId
        }), { prepared: false });
        assert.equal(h.desktopCapturer.calls.length, 1);
        h.registration.dispose();
    });
}

test('portal cancellation and generation changes cannot mint capture grants', async () => {
    for (const stale of [false, true]) {
        let h;
        h = registerHarness({ pipeWirePortal: true, chooseSource: async ({ sources }) => {
            if (stale) { h.setGeneration(4); return sources[0]; }
            return null;
        }});
        const result = await h.ipcMain.handlers.get(DESKTOP_SHARING_IPC.choose)(h.event, {
            descriptor: DESCRIPTOR, shareComputerAudio: true
        });
        assert.equal(result.selected, false);
        assert.equal(h.registration.selections.size, 0);
        assert.equal(h.broker.prepareCalls.length, 0);
        assert.equal(h.desktopCapturer.calls.length, 1);
    }
});

test('desktop IPC keeps source ids in main and fences prepare/release to the exact capability', async () => {
    const harness = registerHarness({
        sources: [
            source('screen:1:0', 'Primary display', {
                display_id: 'display-1001'
            })
        ]
    });
    const choose = harness.ipcMain.handlers.get(DESKTOP_SHARING_IPC.choose);
    const current = harness.ipcMain.handlers.get(DESKTOP_SHARING_IPC.current);
    const prepare = harness.ipcMain.handlers.get(DESKTOP_SHARING_IPC.prepare);
    const release = harness.ipcMain.handlers.get(DESKTOP_SHARING_IPC.release);

    const selected = await choose(harness.event, {
        descriptor: DESCRIPTOR,
        mode: 'screen'
    });
    assert.equal(selected.selected, true);
    assert.equal(selected.name, 'Primary display');
    assert.equal(JSON.stringify(selected).includes('screen:1:0'), false);
    assert.equal(JSON.stringify(selected).includes('display-1001'), false);
    assert.equal((await current(harness.event, { descriptor: DESCRIPTOR })).selectionId,
        selected.selectionId);

    const refreshedSource = {
        ...source('screen:1:0', 'Primary display', {
            display_id: 'display-1001'
        }),
        refreshed: true
    };
    harness.desktopCapturer.sources = [refreshedSource];
    assert.deepEqual(await prepare(harness.event, {
        descriptor: DESCRIPTOR,
        selectionId: selected.selectionId
    }), { prepared: true, shareComputerAudio: false });
    assert.equal(harness.desktopCapturer.calls.length, 3,
        'selection and prepare both re-enumerate the source for liveness');
    assert.strictEqual(
        (await harness.broker.prepareCalls[0].resolve()).video,
        refreshedSource,
        'the grant uses the freshly verified object, not the pre-dialog source'
    );
    assert.equal(harness.broker.prepareCalls[0].context.kind, 'desktop');
    assert.equal((await current(harness.event, {
        descriptor: DESCRIPTOR
    })).selectionId, selected.selectionId,
    'screen selections remain reusable until explicitly released');

    assert.deepEqual(await release(harness.event, {
        descriptor: DESCRIPTOR,
        selectionId: 'selection_stale_1234567890'
    }), { released: false });
    assert.equal(harness.broker.releaseCalls.length, 0);

    assert.deepEqual(await release(harness.event, {
        descriptor: DESCRIPTOR,
        selectionId: selected.selectionId
    }), { released: true });
    assert.equal(harness.broker.releaseCalls.length, 1);
    assert.deepEqual(harness.broker.releaseCalls[0].context, {
        kind: 'desktop',
        shareId: DESCRIPTOR.shareId,
        generation: DESCRIPTOR.generation,
        selectionId: selected.selectionId
    });
    assert.equal(await harness.broker.prepareCalls[0].resolve(), null,
        'a consumed broker grant rechecks the exact selection after release');
    harness.registration.dispose();
});

test('window selections authorize one capture and then require a fresh choice', async () => {
    const harness = registerHarness();
    const choose = harness.ipcMain.handlers.get(DESKTOP_SHARING_IPC.choose);
    const current = harness.ipcMain.handlers.get(DESKTOP_SHARING_IPC.current);
    const prepare = harness.ipcMain.handlers.get(DESKTOP_SHARING_IPC.prepare);
    const selected = await choose(harness.event, {
        descriptor: DESCRIPTOR,
        mode: 'window'
    });
    const refreshedSource = {
        ...source('window:application:0', 'Example app'),
        refreshed: true
    };
    harness.desktopCapturer.sources = [refreshedSource];

    assert.deepEqual(await prepare(harness.event, {
        descriptor: DESCRIPTOR,
        selectionId: selected.selectionId
    }), { prepared: true, shareComputerAudio: false });
    assert.equal((await current(harness.event, {
        descriptor: DESCRIPTOR
    })).selectionId, selected.selectionId,
    'prepare alone does not consume a window selection');
    assert.strictEqual(
        (await harness.broker.prepareCalls[0].resolve()).video,
        refreshedSource
    );
    assert.deepEqual(await current(harness.event, {
        descriptor: DESCRIPTOR
    }), {
        selected: false,
        cancelled: false
    });
    assert.deepEqual(await prepare(harness.event, {
        descriptor: DESCRIPTOR,
        selectionId: selected.selectionId
    }), { prepared: false },
    'pause, reload, or source loss cannot reuse the consumed window capability');
    assert.equal(harness.registration.selections.size, 0);
    harness.registration.dispose();
});

test('desktop IPC rejects a picker result after renderer generation changes', async () => {
    let pickerSignal;
    let pickerCalls = 0;
    const harness = registerHarness({
        chooseSource: ({ sources, signal }) => {
            pickerCalls++;
            if (pickerCalls > 1) return Promise.resolve(sources[0]);
            return new Promise((resolve) => {
                pickerSignal = signal;
                signal.addEventListener('abort', () => resolve(null), { once: true });
            });
        }
    });
    const choose = harness.ipcMain.handlers.get(DESKTOP_SHARING_IPC.choose);
    const pending = choose(harness.event, {
        descriptor: DESCRIPTOR,
        mode: 'window'
    });
    while (!pickerSignal) await Promise.resolve();
    harness.setGeneration(4);
    assert.equal(harness.registration.releaseGeneration(harness.owner, 4), 0);
    assert.equal(pickerSignal.aborted, true);

    assert.deepEqual(await pending, {
        selected: false,
        cancelled: true,
        reason: 'stale'
    });
    assert.equal(harness.registration.selections.size, 0);
    assert.equal((await choose(harness.event, {
        descriptor: DESCRIPTOR,
        mode: 'window'
    })).selected, true,
    'retiring the stale generation releases the owner-wide picker lease');
    harness.registration.dispose();
});

test('one owner cannot stack source pickers across different share descriptors', async () => {
    let finishFirst;
    let pickerCount = 0;
    const harness = registerHarness({
        chooseSource: ({ sources }) => {
            pickerCount++;
            if (pickerCount > 1) return Promise.resolve(sources[0]);
            return new Promise((resolve) => {
                finishFirst = () => resolve(sources[0]);
            });
        }
    });
    const choose = harness.ipcMain.handlers.get(DESKTOP_SHARING_IPC.choose);
    const first = choose(harness.event, {
        descriptor: DESCRIPTOR,
        mode: 'window'
    });
    while (!finishFirst) await Promise.resolve();
    assert.deepEqual(await choose(harness.event, {
        descriptor: OTHER_DESCRIPTOR,
        mode: 'window'
    }), {
        selected: false,
        cancelled: false,
        reason: 'busy',
        message: 'A source picker is already open for this Grid window'
    });
    assert.equal(pickerCount, 1);

    finishFirst();
    const selected = await first;
    assert.equal(selected.selected, true);
    assert.equal(harness.registration.selections.current({
        owner: harness.owner,
        ownerGeneration: 3,
        descriptor: DESCRIPTOR
    }).selectionId, selected.selectionId);
    assert.equal((await choose(harness.event, {
        descriptor: OTHER_DESCRIPTOR,
        mode: 'window'
    })).selected, true, 'the owner mutex is released after the first picker settles');
    assert.equal(pickerCount, 2);
    harness.registration.dispose();
});

test('picker cancellation is fenced to the exact desktop-share descriptor', async () => {
    let pickerSignal;
    let pickerCalls = 0;
    const harness = registerHarness({
        chooseSource: ({ sources, signal }) => {
            pickerCalls++;
            if (pickerCalls > 1) return Promise.resolve(sources[0]);
            return new Promise((resolve) => {
                pickerSignal = signal;
                signal.addEventListener('abort', () => resolve(null), { once: true });
            });
        }
    });
    const choose = harness.ipcMain.handlers.get(DESKTOP_SHARING_IPC.choose);
    const cancelPicker = harness.ipcMain.handlers.get(
        DESKTOP_SHARING_IPC.cancelPicker
    );
    const pending = choose(harness.event, {
        descriptor: DESCRIPTOR,
        mode: 'window'
    });
    while (!pickerSignal) await Promise.resolve();

    assert.deepEqual(await cancelPicker(harness.event, {
        descriptor: OTHER_DESCRIPTOR
    }), { cancelled: false });
    assert.equal(pickerSignal.aborted, false);
    assert.deepEqual(await cancelPicker(harness.event, {
        descriptor: DESCRIPTOR
    }), { cancelled: true });
    assert.equal(pickerSignal.aborted, true);
    assert.deepEqual(await pending, {
        selected: false,
        cancelled: true,
        reason: 'stale'
    });
    assert.equal((await choose(harness.event, {
        descriptor: OTHER_DESCRIPTOR,
        mode: 'window'
    })).selected, true, 'exact cancellation releases the owner-wide picker lease');
    harness.registration.dispose();
});

test('screen identity is bound to the native display id after choice and before capture', async () => {
    const changedDuringPicker = registerHarness({
        getSources: async (_options, call) => [
            source('screen:1:0', 'Primary display', {
                display_id: call === 1 ? 'display-1001' : 'display-2002'
            })
        ]
    });
    const chooseChanged = changedDuringPicker.ipcMain.handlers.get(
        DESKTOP_SHARING_IPC.choose
    );
    assert.deepEqual(await chooseChanged(changedDuringPicker.event, {
        descriptor: DESCRIPTOR,
        mode: 'screen'
    }), {
        selected: false,
        cancelled: false,
        reason: 'source-changed',
        message: 'The selected source changed or closed. Choose it again.'
    });
    assert.equal(changedDuringPicker.registration.selections.size, 0);
    changedDuringPicker.registration.dispose();

    const harness = registerHarness({
        sources: [
            source('screen:1:0', 'Primary display', {
                display_id: 'display-1001'
            })
        ]
    });
    const choose = harness.ipcMain.handlers.get(DESKTOP_SHARING_IPC.choose);
    const prepare = harness.ipcMain.handlers.get(DESKTOP_SHARING_IPC.prepare);
    const selected = await choose(harness.event, {
        descriptor: DESCRIPTOR,
        mode: 'screen'
    });
    assert.equal(selected.selected, true);
    assert.equal(JSON.stringify(selected).includes('display-1001'), false);

    harness.desktopCapturer.sources = [
        source('screen:1:0', 'Primary display', {
            display_id: 'display-2002'
        })
    ];
    assert.deepEqual(await prepare(harness.event, {
        descriptor: DESCRIPTOR,
        selectionId: selected.selectionId
    }), { prepared: false, reason: 'source-ended' });
    assert.equal(harness.registration.selections.size, 0);
    assert.equal(harness.broker.prepareCalls.length, 0);
    harness.registration.dispose();
});

test('source liveness rejects closed, renamed, or newly excluded window handles', async () => {
    const sharedPrefix = 'R'.repeat(120);
    const renamedDuringPicker = registerHarness({
        getSources: async (_options, call) => [
            source(
                'window:application:0',
                `${sharedPrefix}${call === 1 ? ' first' : ' second'}`
            )
        ]
    });
    const chooseRenamed = renamedDuringPicker.ipcMain.handlers.get(
        DESKTOP_SHARING_IPC.choose
    );
    assert.equal((await chooseRenamed(renamedDuringPicker.event, {
        descriptor: DESCRIPTOR,
        mode: 'window'
    })).reason, 'source-changed',
    'a long same-prefix rename is detected after the picker');
    renamedDuringPicker.registration.dispose();

    let excluded = false;
    const preparePrefix = 'P'.repeat(120);
    const harness = registerHarness({
        sources: [source('window:application:0', `${preparePrefix} first`)],
        excludeSource: () => excluded
    });
    const choose = harness.ipcMain.handlers.get(DESKTOP_SHARING_IPC.choose);
    const prepare = harness.ipcMain.handlers.get(DESKTOP_SHARING_IPC.prepare);
    const selected = await choose(harness.event, {
        descriptor: DESCRIPTOR,
        mode: 'window'
    });
    assert.equal(selected.selected, true);

    harness.desktopCapturer.sources = [
        source('window:application:0', `${preparePrefix} second`)
    ];
    assert.deepEqual(await prepare(harness.event, {
        descriptor: DESCRIPTOR,
        selectionId: selected.selectionId
    }), { prepared: false, reason: 'source-ended' });
    assert.equal(harness.registration.selections.size, 0);

    const selectedAgain = await choose(harness.event, {
        descriptor: DESCRIPTOR,
        mode: 'window'
    });
    assert.equal(selectedAgain.selected, true);
    excluded = true;
    assert.deepEqual(await prepare(harness.event, {
        descriptor: DESCRIPTOR,
        selectionId: selectedAgain.selectionId
    }), { prepared: false, reason: 'source-ended' });
    assert.equal(harness.broker.prepareCalls.length, 0);
    harness.registration.dispose();
});

test('prepare fails closed when renderer generation changes during liveness enumeration', async () => {
    let finishLiveness;
    const stable = [source('window:application:0', 'Example app')];
    const harness = registerHarness({
        getSources: async (_options, call) => {
            if (call < 3) return stable;
            return await new Promise((resolve) => {
                finishLiveness = resolve;
            });
        }
    });
    const choose = harness.ipcMain.handlers.get(DESKTOP_SHARING_IPC.choose);
    const prepare = harness.ipcMain.handlers.get(DESKTOP_SHARING_IPC.prepare);
    const selected = await choose(harness.event, {
        descriptor: DESCRIPTOR,
        mode: 'window'
    });
    const pending = prepare(harness.event, {
        descriptor: DESCRIPTOR,
        selectionId: selected.selectionId
    });
    while (!finishLiveness) await Promise.resolve();
    harness.setGeneration(4);
    finishLiveness(stable);

    assert.deepEqual(await pending, { prepared: false, reason: 'stale' });
    assert.equal(harness.broker.prepareCalls.length, 0);
    harness.registration.dispose();
});

test('desktop preload release requires and forwards an exact selection id', async () => {
    const preload = await fs.readFile(
        path.join(process.cwd(), 'electron', 'preload.cjs'),
        'utf8'
    );
    const calls = [];
    let exposed = null;
    const context = {
        require(specifier) {
            assert.equal(specifier, 'electron');
            return {
                contextBridge: {
                    exposeInMainWorld(_name, value) { exposed = value; }
                },
                ipcRenderer: {
                    on() {},
                    removeListener() {},
                    async invoke(channel, payload) {
                        calls.push({ channel, payload });
                        return { released: true };
                    }
                },
                webUtils: {
                    getPathForFile() { throw new Error('not used'); }
                }
            };
        },
        process: { platform: 'win32' },
        window: { addEventListener() {} },
        document: { addEventListener() {} },
        setTimeout,
        clearTimeout
    };
    vm.runInNewContext(preload, context, { filename: 'electron/preload.cjs' });
    assert.equal('rustDesk' in exposed, false, 'preload exposes no built-in RustDesk launcher');

    await assert.rejects(
        exposed.desktopShare.release(DESCRIPTOR),
        /Desktop sharing selection is required/
    );
    assert.equal(calls.length, 0, 'missing selection authority never reaches IPC');

    const selectionId = 'selection_1234567890';
    assert.deepEqual(
        await exposed.desktopShare.release(DESCRIPTOR, selectionId),
        { released: true }
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0].channel, DESKTOP_SHARING_IPC.release);
    assert.equal(calls[0].payload.descriptor, DESCRIPTOR);
    assert.equal(calls[0].payload.selectionId, selectionId);
});

test('every desktop-sharing IPC verb rejects an unauthorized sender', async () => {
    const harness = registerHarness();
    const unauthorized = fakeEvent({ isDestroyed: () => false });
    const calls = [
        [DESKTOP_SHARING_IPC.capabilities, { descriptor: DESCRIPTOR }],
        [DESKTOP_SHARING_IPC.choose, { descriptor: DESCRIPTOR, mode: 'window' }],
        [DESKTOP_SHARING_IPC.cancelPicker, { descriptor: DESCRIPTOR }],
        [DESKTOP_SHARING_IPC.current, { descriptor: DESCRIPTOR }],
        [DESKTOP_SHARING_IPC.prepare, {
            descriptor: DESCRIPTOR,
            selectionId: 'selection_1234567890'
        }],
        [DESKTOP_SHARING_IPC.release, {
            descriptor: DESCRIPTOR,
            selectionId: 'selection_1234567890'
        }]
    ];
    for (const [channel, payload] of calls) {
        await assert.rejects(
            Promise.resolve().then(() =>
                harness.ipcMain.handlers.get(channel)(unauthorized, payload)),
            /not authorized/
        );
    }
    harness.registration.dispose();
});

for (const platform of ['win32', 'darwin', 'linux']) {
    for (const requested of [false, true]) {
        test(`desktop audio grant requires opt-in and supported platform: ${platform}/${requested}`, async () => {
            const h = registerHarness({ platform });
            const selected = await h.ipcMain.handlers.get(DESKTOP_SHARING_IPC.choose)(h.event, {
                descriptor: DESCRIPTOR, mode: 'window', shareComputerAudio: requested
            });
            const expected = requested;
            assert.equal(selected.shareComputerAudio, expected);
            assert.equal(h.picker.calls[0].shareComputerAudio, expected);
            const prepared = await h.ipcMain.handlers.get(DESKTOP_SHARING_IPC.prepare)(h.event, {
                descriptor: DESCRIPTOR, selectionId: selected.selectionId,
                shareComputerAudio: true // Cannot escalate a video-only selection.
            });
            assert.equal(prepared.shareComputerAudio, expected);
            const grant = await h.broker.prepareCalls[0].resolve();
            assert.equal(grant.audio, expected ? 'loopback' : undefined);
            assert.equal(await h.broker.prepareCalls[0].resolve(), null);
        });
    }
}

test('older macOS cannot request audio but can still select video', async () => {
    const h = registerHarness({ platform: 'darwin', systemVersion: '12.7.6' });
    assert.deepEqual(await h.ipcMain.handlers.get(DESKTOP_SHARING_IPC.capabilities)(h.event, {
        descriptor: DESCRIPTOR
    }), { audioSupported: false });
    const choose = h.ipcMain.handlers.get(DESKTOP_SHARING_IPC.choose);
    assert.equal((await choose(h.event, { descriptor: DESCRIPTOR, shareComputerAudio: true })).reason, 'audio-unsupported');
    assert.equal(h.desktopCapturer.calls.length, 0);
    assert.equal((await choose(h.event, { descriptor: DESCRIPTOR })).selected, true);
});
