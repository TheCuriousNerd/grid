// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';

import { createBrowsedDisplayMediaRequester } from '../electron/browsed-display-capture.js';
import { createDisplaySourcePickerCoordinator } from '../electron/display-source-picker.js';

function harness({
    getSources,
    chooseSource = async ({ sources }) => sources[0],
    supportsLoopback = () => false,
    excludeSource = null,
    pipeWirePortal = false
} = {}) {
    const owner = { isDestroyed: () => false };
    const contents = new EventEmitter();
    const frame = {
        url: 'https://calls.example/room',
        origin: 'https://calls.example',
        detached: false,
        isDestroyed: () => false
    };
    frame.top = frame;
    const desktopCapturer = {
        calls: [],
        async getSources(options) {
            this.calls.push(options);
            return await getSources(options, this.calls.length);
        }
    };
    const request = createBrowsedDisplayMediaRequester({
        BrowserWindowClass: {
            fromWebContents(value) {
                return value === contents ? owner : null;
            }
        },
        webContentsModule: {
            fromFrame(value) {
                return value === frame ? contents : null;
            }
        },
        desktopCapturer,
        chooseSource,
        pickerCoordinator: createDisplaySourcePickerCoordinator(),
        excludeSource,
        supportsLoopback,
        pipeWirePortal
    });
    return { request, owner, frame, contents, desktopCapturer };
}

test('browsed display capture offers screens and windows, then returns only a live source', async () => {
    const first = { id: 'window:discord:0', name: 'Discord' };
    const live = { ...first, live: true };
    const pickerCalls = [];
    const setup = harness({
        getSources: async (_options, call) => call === 1 ? [first] : [live],
        chooseSource: async (options) => {
            pickerCalls.push(options);
            return options.sources[0];
        },
        supportsLoopback: () => true
    });
    const result = await setup.request({
        origin: 'https://calls.example',
        request: {
            frame: setup.frame,
            audioRequested: true
        },
        context: 'shared browser'
    });
    assert.deepEqual(setup.desktopCapturer.calls, [
        {
            types: ['screen', 'window'],
            thumbnailSize: { width: 320, height: 180 },
            fetchWindowIcons: true
        },
        {
            types: ['screen', 'window'],
            thumbnailSize: { width: 0, height: 0 },
            fetchWindowIcons: false
        }
    ]);
    assert.equal(pickerCalls[0].parent, setup.owner);
    assert.equal(pickerCalls[0].target, 'https://calls.example');
    assert.equal(pickerCalls[0].shared, true);
    assert.equal(pickerCalls[0].shareComputerAudio, true);
    assert.strictEqual(result.video, live);
    assert.equal(result.audio, 'loopback');
});

test('browsed display capture denies a source that changes or a frame that navigates', async () => {
    const sharedPrefix = 'D'.repeat(120);
    const first = { id: 'window:discord:0', name: `${sharedPrefix} one` };
    const renamed = { id: 'window:discord:0', name: `${sharedPrefix} two` };
    const changedSource = harness({
        getSources: async (_options, call) => call === 1 ? [first] : [renamed]
    });
    assert.equal(await changedSource.request({
        origin: 'https://calls.example',
        request: { frame: changedSource.frame }
    }), null);

    let finishPicker;
    const navigated = harness({
        getSources: async () => [first],
        chooseSource: ({ sources }) => new Promise((resolve) => {
            finishPicker = () => resolve(sources[0]);
        })
    });
    const pending = navigated.request({
        origin: 'https://calls.example',
        request: { frame: navigated.frame }
    });
    while (!finishPicker) await Promise.resolve();
    navigated.frame.url = 'https://calls.example/next';
    finishPicker();
    assert.equal(await pending, null);
    assert.equal(navigated.desktopCapturer.calls.length, 1,
        'a navigated document cannot reach the post-choice verification');
});

test('browsed display capture closes its picker as soon as the requesting page navigates', async () => {
    const first = { id: 'window:discord:0', name: 'Discord' };
    let pickerSignal;
    const navigated = harness({
        getSources: async () => [first],
        chooseSource: ({ signal }) => new Promise((resolve) => {
            pickerSignal = signal;
            signal.addEventListener('abort', () => resolve(null), { once: true });
        })
    });
    const pending = navigated.request({
        origin: 'https://calls.example',
        request: { frame: navigated.frame }
    });
    while (!pickerSignal) await Promise.resolve();
    assert.equal(pickerSignal.aborted, false);
    navigated.contents.emit('did-start-navigation', {
        frame: navigated.frame,
        isMainFrame: true
    });
    assert.equal(await pending, null);
    assert.equal(pickerSignal.aborted, true);
    assert.equal(navigated.contents.listenerCount('did-start-navigation'), 0);
    assert.equal(navigated.desktopCapturer.calls.length, 1);
});

test('browsed display capture closes its picker when the requesting renderer is lost', async () => {
    for (const eventName of ['destroyed', 'render-process-gone']) {
        const first = { id: 'window:discord:0', name: 'Discord' };
        let pickerSignal;
        const tornDown = harness({
            getSources: async () => [first],
            chooseSource: ({ signal }) => new Promise((resolve) => {
                pickerSignal = signal;
                signal.addEventListener('abort', () => resolve(null), { once: true });
            })
        });
        const pending = tornDown.request({
            origin: 'https://calls.example',
            request: { frame: tornDown.frame }
        });
        while (!pickerSignal) await Promise.resolve();
        tornDown.contents.emit(eventName);
        assert.equal(await pending, null, eventName);
        assert.equal(pickerSignal.aborted, true, eventName);
        assert.equal(tornDown.contents.listenerCount('destroyed'), 0, eventName);
        assert.equal(tornDown.contents.listenerCount('render-process-gone'), 0, eventName);
    }
});

test('browsed display capture excludes Grid windows before they reach the picker', async () => {
    const grid = { id: 'window:grid:0', name: 'Grid' };
    const discord = { id: 'window:discord:0', name: 'Discord' };
    const seen = [];
    const setup = harness({
        getSources: async () => [grid, discord],
        chooseSource: async ({ sources }) => {
            seen.push(...sources);
            return sources[0];
        },
        excludeSource: (source) => source === grid
    });
    const result = await setup.request({
        origin: 'https://calls.example',
        request: { frame: setup.frame }
    });
    assert.deepEqual(seen, [discord]);
    assert.equal(result.video.id, discord.id);
});

test('browsed display capture accepts a one-shot screen without a native display id', async () => {
    const first = { id: 'screen:1:0', name: 'Primary display' };
    const live = { ...first, live: true };
    const setup = harness({
        getSources: async (_options, call) => call === 1 ? [first] : [live]
    });

    const result = await setup.request({
        origin: 'https://calls.example',
        request: { frame: setup.frame }
    });

    assert.strictEqual(result.video, live);
    assert.equal(setup.desktopCapturer.calls.length, 2);
});

test('browsed display capture fails closed on PipeWire before enumerating sources', async () => {
    let pickerCalls = 0;
    const setup = harness({
        getSources: async () => {
            throw new Error('PipeWire enumeration must not run');
        },
        chooseSource: async () => {
            pickerCalls++;
            return null;
        },
        pipeWirePortal: true
    });

    assert.equal(await setup.request({
        origin: 'https://calls.example',
        request: { frame: setup.frame }
    }), null);
    assert.equal(setup.desktopCapturer.calls.length, 0);
    assert.equal(pickerCalls, 0);
});
