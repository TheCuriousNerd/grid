// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';

import {
    buildDisplaySourcePickerDataUrl,
    buildDisplaySourcePickerHtml,
    DISPLAY_SOURCE_PICKER_MAX_URL_LENGTH,
    describeDisplaySources,
    parseDisplaySourceChoice
} from '../electron/display-source-picker-policy.js';
import {
    chooseDisplaySource,
    createDisplaySourcePickerCoordinator,
    DISPLAY_SOURCE_PICKER_TIMEOUT_MS
} from '../electron/display-source-picker.js';

function createPickerWindowClass() {
    class FakeWebContents extends EventEmitter {
        setWindowOpenHandler(handler) {
            this.openHandler = handler;
        }
    }
    return class FakeBrowserWindow extends EventEmitter {
        static last = null;
        static constructed = 0;

        constructor(options) {
            super();
            this.options = options;
            this.webContents = new FakeWebContents();
            this.destroyed = false;
            this.constructor.last = this;
            this.constructor.constructed += 1;
        }

        isDestroyed() {
            return this.destroyed;
        }

        close() {
            this.destroyed = true;
            this.emit('closed');
        }

        show() {
            this.shown = true;
        }

        loadURL(url) {
            this.webContents.loadedUrl = url;
            return Promise.resolve();
        }
    };
}

const sourceWithoutPreview = {
    id: 'screen:1:0',
    name: 'Display'
};

test('display source picker disambiguates duplicate windows without trusting source text', () => {
    const image = (data, empty = false) => ({
        isEmpty: () => empty,
        toDataURL: () => data
    });
    const thumbnail = 'data:image/png;base64,AA==';
    const icon = 'data:image/png;base64,AQ==';
    const descriptors = describeDisplaySources([
        {
            id: 'window:1:0',
            name: '<Same title>',
            thumbnail: image(thumbnail),
            appIcon: image(icon)
        },
        {
            id: 'window:2:0',
            name: '<Same title>',
            thumbnail: image(thumbnail),
            appIcon: image(icon)
        },
        {
            id: 'screen:1:0',
            name: 'Display 1',
            thumbnail: image('', true),
            appIcon: image(icon)
        }
    ]);
    assert.deepEqual(
        descriptors.map(({ kind, name, duplicateLabel, thumbnail: preview, appIcon }) => ({
            kind, name, duplicateLabel, preview, appIcon
        })),
        [
            {
                kind: 'Window', name: '<Same title>', duplicateLabel: '1 of 2',
                preview: thumbnail, appIcon: icon
            },
            {
                kind: 'Window', name: '<Same title>', duplicateLabel: '2 of 2',
                preview: thumbnail, appIcon: icon
            },
            {
                kind: 'Screen', name: 'Display 1', duplicateLabel: null,
                preview: null, appIcon: null
            }
        ]
    );
    const html = buildDisplaySourcePickerHtml(descriptors, {
        target: 'https://calls.example/<unsafe>',
        shareComputerAudio: true,
        privacyMessage: '<Private window titles stay local>'
    });
    assert.match(html, /data:image\/png;base64,AA==/);
    assert.match(html, /1 of 2/);
    assert.match(html, /&lt;Same title&gt;/);
    assert.doesNotMatch(html, /<Same title>/);
    assert.match(html, /https:\/\/calls\.example\/&lt;unsafe&gt;/);
    assert.match(html, /&lt;Private window titles stay local&gt;/);
    assert.match(html, /Computer audio will also be shared/);
    const unavailable = buildDisplaySourcePickerHtml(descriptors, {
        audioUnavailable: true
    });
    assert.match(unavailable, /Computer audio is unavailable/);
});

test('display source picker accepts only bounded choices from its private scheme', () => {
    assert.equal(parseDisplaySourceChoice('grid-capture-source://select/0', 2), 0);
    assert.equal(parseDisplaySourceChoice('grid-capture-source://select/1', 2), 1);
    assert.equal(parseDisplaySourceChoice('grid-capture-source://cancel/', 2), null);
    for (const url of [
        'grid-capture-source://select/2',
        'grid-capture-source://select/-1',
        'grid-capture-source://select/1?extra=1',
        'https://example.com/0',
        'not a url'
    ]) {
        assert.equal(parseDisplaySourceChoice(url, 2), undefined, url);
    }
});

test('display source picker strips images before its encoded URL can exceed Chromium limits', () => {
    const pathologicalImage = {
        isEmpty: () => false,
        toDataURL: () => `data:image/png;base64,${'+'.repeat(399_970)}`
    };
    const descriptors = describeDisplaySources([
        { id: 'screen:1:0', name: 'Display 1', thumbnail: pathologicalImage },
        { id: 'screen:2:0', name: 'Display 2', thumbnail: pathologicalImage },
        { id: 'screen:3:0', name: 'Display 3', thumbnail: pathologicalImage }
    ]);
    assert.equal(descriptors.every(({ thumbnail }) => Boolean(thumbnail)), true,
        'the source-level image budget accepts the test payloads');

    const url = buildDisplaySourcePickerDataUrl(descriptors);
    assert.equal(typeof url, 'string');
    assert.equal(url.length <= DISPLAY_SOURCE_PICKER_MAX_URL_LENGTH, true);
    assert.equal(url.length < 2_097_152, true);
    const html = decodeURIComponent(url.slice(url.indexOf(',') + 1));
    assert.doesNotMatch(html, /\+{100}/);
    assert.equal((html.match(/No preview/g) || []).length, 3);
    assert.match(html, /Display 1/);
    assert.match(html, /Display 3/);
});

test('display source picker normalizes malformed source text before URL encoding', async () => {
    const descriptors = describeDisplaySources([
        { id: 'window:1:0', name: 'bad\ud800title' },
        { id: 'window:2:0', name: `${'a'.repeat(158)}😀z` }
    ]);
    const url = buildDisplaySourcePickerDataUrl(descriptors, {
        target: 'site\udfff'
    });
    assert.equal(typeof url, 'string');
    const html = decodeURIComponent(url.slice(url.indexOf(',') + 1));
    assert.match(html, /bad�title/);
    assert.match(html, /site�/);
    assert.match(html, new RegExp(`${'a'.repeat(158)}😀z`),
        'the truncation boundary never splits a surrogate pair');

    const FakeBrowserWindow = createPickerWindowClass();
    const pending = chooseDisplaySource(FakeBrowserWindow, {
        sources: [{ id: 'window:1:0', name: 'bad\ud800title' }],
        target: 'site\udfff'
    });
    assert.equal(FakeBrowserWindow.constructed, 1);
    FakeBrowserWindow.last.webContents.emit(
        'will-navigate',
        { preventDefault() {} },
        'grid-capture-source://cancel/'
    );
    assert.equal(await pending, null);
});

test('display source picker is sandboxed, reveals after load, and returns the chosen source', async () => {
    class FakeWebContents extends EventEmitter {
        setWindowOpenHandler(handler) {
            this.openHandler = handler;
        }
    }
    class FakeBrowserWindow extends EventEmitter {
        static last = null;

        constructor(options) {
            super();
            this.options = options;
            this.webContents = new FakeWebContents();
            this.destroyed = false;
            FakeBrowserWindow.last = this;
        }

        isDestroyed() {
            return this.destroyed;
        }

        close() {
            this.destroyed = true;
            this.emit('closed');
        }

        show() {
            this.shown = true;
        }

        loadURL(url) {
            this.webContents.loadedUrl = url;
            return Promise.resolve();
        }
    }
    const parent = new EventEmitter();
    parent.isDestroyed = () => false;
    const image = {
        isEmpty: () => false,
        toDataURL: () => 'data:image/png;base64,AA=='
    };
    const sources = [
        { id: 'screen:1:0', name: 'Display', thumbnail: image },
        { id: 'window:2:0', name: 'Window', thumbnail: image, appIcon: image }
    ];
    const selection = chooseDisplaySource(FakeBrowserWindow, {
        parent,
        sources,
        target: 'https://calls.example',
        shareComputerAudio: true
    });
    const picker = FakeBrowserWindow.last;
    assert.equal(picker.options.parent, parent);
    assert.equal(picker.options.modal, true);
    assert.deepEqual(
        picker.options.webPreferences,
        {
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
            webviewTag: false
        }
    );
    assert.deepEqual(picker.webContents.openHandler(), { action: 'deny' });
    assert.match(decodeURIComponent(picker.webContents.loadedUrl), /Choose what to share/);
    await Promise.resolve();
    assert.equal(picker.shown, true,
        'load completion reveals the picker even if ready-to-show never fires');

    let blocked = false;
    picker.webContents.emit(
        'will-navigate',
        { preventDefault() { blocked = true; } },
        'https://example.com/'
    );
    assert.equal(blocked, true);
    assert.equal(picker.destroyed, false);
    picker.webContents.emit(
        'will-navigate',
        { preventDefault() {} },
        'grid-capture-source://select/1'
    );
    assert.equal(await selection, sources[1]);
    assert.equal(picker.destroyed, true);
    assert.equal(parent.listenerCount('closed'), 0);
});

test('display source picker coordinator serializes the whole task per owner', async () => {
    const coordinator = createDisplaySourcePickerCoordinator();
    const owner = {};
    const otherOwner = {};
    let finishFirst;
    const first = coordinator.run(owner, () => new Promise((resolve) => {
        finishFirst = resolve;
    }));
    while (!finishFirst) await Promise.resolve();
    assert.equal(coordinator.isBusy(owner), true);
    assert.deepEqual(await coordinator.run(owner, async () => 'overlap'), {
        acquired: false,
        reason: 'busy'
    });
    assert.deepEqual(await coordinator.run(otherOwner, async () => 'independent'), {
        acquired: true,
        value: 'independent'
    });
    finishFirst('first');
    assert.deepEqual(await first, { acquired: true, value: 'first' });
    assert.equal(coordinator.isBusy(owner), false);
    assert.deepEqual(await coordinator.run(owner, async () => 'next'), {
        acquired: true,
        value: 'next'
    });
});

test('display source picker settles and releases its coordinator after renderer loss', async () => {
    for (const eventName of ['render-process-gone', 'destroyed']) {
        const FakeBrowserWindow = createPickerWindowClass();
        const coordinator = createDisplaySourcePickerCoordinator();
        const owner = {};
        const first = coordinator.run(owner, () => chooseDisplaySource(FakeBrowserWindow, {
            sources: [sourceWithoutPreview]
        }));
        const picker = FakeBrowserWindow.last;
        assert.equal(coordinator.isBusy(owner), true, eventName);
        picker.webContents.emit(eventName);
        assert.deepEqual(await first, { acquired: true, value: null }, eventName);
        assert.equal(picker.destroyed, true, eventName);
        assert.equal(coordinator.isBusy(owner), false, eventName);
        assert.deepEqual(await coordinator.run(owner, async () => 'next'), {
            acquired: true,
            value: 'next'
        });
    }
});

test('display source picker supports cancellation and a bounded timeout', async () => {
    const abortedBeforeOpen = new AbortController();
    abortedBeforeOpen.abort();
    const NeverOpenedWindow = createPickerWindowClass();
    assert.equal(await chooseDisplaySource(NeverOpenedWindow, {
        sources: [sourceWithoutPreview],
        signal: abortedBeforeOpen.signal
    }), null);
    assert.equal(NeverOpenedWindow.constructed, 0);

    const abortController = new AbortController();
    const AbortableWindow = createPickerWindowClass();
    const abortedSelection = chooseDisplaySource(AbortableWindow, {
        sources: [sourceWithoutPreview],
        signal: abortController.signal
    });
    const abortedPicker = AbortableWindow.last;
    abortController.abort();
    assert.equal(await abortedSelection, null);
    assert.equal(abortedPicker.destroyed, true);
    assert.equal(abortController.signal.onabort, null);

    const TimedWindow = createPickerWindowClass();
    const timedSelection = chooseDisplaySource(TimedWindow, {
        sources: [sourceWithoutPreview],
        timeoutMs: 1
    });
    const timedPicker = TimedWindow.last;
    assert.equal(await timedSelection, null);
    assert.equal(timedPicker.destroyed, true);
    assert.equal(DISPLAY_SOURCE_PICKER_TIMEOUT_MS, 120_000);
});
