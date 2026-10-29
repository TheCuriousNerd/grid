import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { createBroadcastOutputManager } from '../electron/broadcast-output.js';
import { installMainWindowOpenHandler } from '../electron/main-window-open.js';

const ORIGIN = 'http://localhost:312';
const PRELOAD = '/empty-child-preload.cjs';
const FILE_URL = `${ORIGIN}/api/storage/blob/${'a'.repeat(64)}?contentType=video%2Fmp4`;
const BLOB_URL = `blob:${ORIGIN}/f5bc41ea-cbb0-4a31-8ec4-7556de3f4c0a`;
const IDE_URL = 'http://127.0.0.1:8080/?folder=%2Fworkspace';

function nativeWindow(id) {
    const win = new EventEmitter();
    win.id = id;
    win.webContents = new EventEmitter();
    win.webContents.getURL = () => `${ORIGIN}/index.html`;
    win.webContents.setWindowOpenHandler = (handler) => { win.openHandler = handler; };
    win.isDestroyed = () => win.dead === true;
    win.destroy = () => { win.dead = true; win.emit('closed'); };
    win.setTitle = (title) => { win.title = title; };
    win.setAspectRatio = (ratio) => { win.ratio = ratio; };
    win.setMenu = () => {};
    return win;
}

function harness() {
    const handlers = new Map();
    const owner = nativeWindow(1);
    let time = 0;
    let token = 0;
    const broadcastOutputs = createBroadcastOutputManager({
        ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
        auth: (event) => event.owner || null,
        preloadPath: PRELOAD,
        createToken: () => `test-token-${++token}`,
        now: () => time
    });
    installMainWindowOpenHandler(owner, { broadcastOutputs, preloadPath: PRELOAD });
    const details = (url, frameName = '_blank') => ({ url, frameName, disposition: 'new-window' });
    return {
        owner, broadcastOutputs, details,
        advance: () => { time += 31_000; },
        call: (payload, from = owner) => handlers.get('grid:broadcast-output')({ owner: from }, payload),
        open: (request) => owner.openHandler(request),
        create: (request) => {
            const child = nativeWindow(2);
            owner.webContents.emit('did-create-window', child, request);
            return child;
        }
    };
}

function navigationBlocked(child, eventName, url) {
    let blocked = false;
    child.webContents.emit(eventName, { preventDefault: () => { blocked = true; } }, url);
    return blocked;
}

test('main window restores blob, streamed-file, IDE and ordinary web opens with constrained child preferences', () => {
    const h = harness();
    for (const url of [BLOB_URL, FILE_URL, IDE_URL, 'https://example.com/']) {
        const request = {
            ...h.details(url),
            features: 'nodeIntegration=yes,contextIsolation=no,sandbox=no,webviewTag=yes,preload=/unsafe.cjs'
        };
        const result = h.open(request);
        assert.equal(result.action, 'allow', url);
        const preferences = result.overrideBrowserWindowOptions.webPreferences;
        assert.equal(preferences.sandbox, true);
        assert.equal(preferences.contextIsolation, true);
        assert.equal(preferences.nodeIntegration, false);
        assert.equal(preferences.webviewTag, false);
        assert.equal(preferences.plugins, true, 'preserve the native PDF viewer');
        assert.equal(preferences.preload, PRELOAD, 'never inherit the Grid preload');
        assert.equal(preferences.partition, undefined, 'blob URLs need their creator session');
        const child = h.create(request);
        assert.equal(child.dead, undefined, 'an ordinary child must survive did-create-window');
        assert.equal(child.openHandler(h.details('https://example.com/')).action, 'deny');
        assert.equal(h.call({ action: 'status' }).open, false, 'ordinary children are not broadcast outputs');
    }
});

test('unsupported schemes and blobs from another origin stay blocked', () => {
    const h = harness();
    for (const url of [
        'javascript:alert(1)', 'data:text/html,hello', 'file:///tmp/file.txt',
        'about:blank', 'mailto:someone@example.com', 'not a URL',
        'blob:null/f5bc41ea-cbb0-4a31-8ec4-7556de3f4c0a',
        'blob:https://example.com/f5bc41ea-cbb0-4a31-8ec4-7556de3f4c0a',
        'blob:http://localhost:313/f5bc41ea-cbb0-4a31-8ec4-7556de3f4c0a'
    ]) {
        assert.equal(h.open(h.details(url)).action, 'deny', url);
    }
});

test('ordinary opens neither consume a preparation nor replace or close an active broadcast', () => {
    const h = harness();
    const request = h.call({ action: 'prepare', width: 1920, height: 1080 });
    assert.equal(h.open(h.details(BLOB_URL)).action, 'allow');
    const fileChild = h.create(h.details(BLOB_URL));
    assert.equal(h.call({ action: 'status' }).prepared, true);
    assert.equal(h.open(request).action, 'allow');
    const output = h.create(request);
    assert.equal(output.dead, undefined);
    assert.equal(output.title, 'Grid Zero Broadcast');
    assert.equal(output.ratio, 16 / 9);
    assert.equal(h.call({ action: 'status' }).open, true);

    assert.equal(h.open(h.details(IDE_URL)).action, 'allow');
    const browserChild = h.create(h.details(IDE_URL));
    assert.equal(browserChild.dead, undefined);
    assert.equal(output.dead, undefined);
    assert.equal(h.call({ action: 'status' }).open, true);

    h.call({ action: 'close' });
    assert.equal(output.dead, true);
    assert.equal(fileChild.dead, undefined, 'broadcast cleanup must not destroy an ordinary file child');
    assert.equal(browserChild.dead, undefined, 'broadcast cleanup must not destroy an IDE child');
    assert.equal(h.open(h.details(FILE_URL)).action, 'allow');
});

test('reserved broadcast paths and names cannot use the ordinary-open fallback', () => {
    const h = harness();
    for (const request of [
        h.details(`${ORIGIN}/broadcast-output.html`),
        h.details(`${ORIGIN}/%62roadcast-output.html?session=forged`),
        h.details(`${ORIGIN}/BROADCAST-OUTPUT.HTML?session=forged`),
        h.details('https://example.com/broadcast-output.html'),
        h.details(IDE_URL, 'grid-broadcast-forged'),
        h.details(BLOB_URL, 'grid-broadcast-forged')
    ]) {
        assert.equal(h.open(request).action, 'deny', JSON.stringify(request));
    }

    const request = h.call({ action: 'prepare' });
    assert.equal(h.open({ ...request, frameName: '_blank' }).action, 'deny');
    assert.equal(h.open({ ...request, url: IDE_URL }).action, 'deny');
    const foreign = nativeWindow(3);
    installMainWindowOpenHandler(foreign, { broadcastOutputs: h.broadcastOutputs, preloadPath: PRELOAD });
    assert.equal(foreign.openHandler(request).action, 'deny');
    assert.equal(h.call({ action: 'status' }).prepared, true, 'forged opens must not consume the real request');
    assert.equal(h.open(request).action, 'allow');
    const output = h.create(request);
    assert.equal(output.dead, undefined);
    assert.equal(h.open(request).action, 'deny', 'a used broadcast request cannot fall through');
    const replayChild = h.create(request);
    assert.equal(replayChild.dead, true, 'the broadcast manager still rejects duplicate children');
    assert.equal(output.dead, undefined);
});

test('expired and retired broadcast requests remain denied while ordinary opening still works', () => {
    const h = harness();
    const expired = h.call({ action: 'prepare' });
    h.advance();
    assert.equal(h.open(expired).action, 'deny');
    assert.equal(h.open(h.details(IDE_URL)).action, 'allow');

    const retired = h.call({ action: 'prepare' });
    assert.equal(h.open(retired).action, 'allow');
    h.broadcastOutputs.release(h.owner);
    const lateChild = h.create(retired);
    assert.equal(lateChild.dead, true, 'late output creation must retain the generation guard');
    assert.equal(h.open(retired).action, 'deny');
    assert.equal(h.open(h.details(BLOB_URL)).action, 'allow');
});

test('ordinary child navigation and redirects preserve supported URLs but refuse unsafe or broadcast destinations', () => {
    const h = harness();
    const request = h.details(FILE_URL);
    assert.equal(h.open(request).action, 'allow');
    const child = h.create(request);
    for (const eventName of ['will-navigate', 'will-redirect']) {
        for (const url of [FILE_URL, BLOB_URL, IDE_URL, 'https://example.com/next']) {
            assert.equal(navigationBlocked(child, eventName, url), false, `${eventName}: ${url}`);
        }
        for (const url of [
            'file:///tmp/private.txt', 'javascript:alert(1)', 'data:text/html,hello',
            'blob:https://example.com/other', `${ORIGIN}/broadcast-output.html?session=forged`,
            `${ORIGIN}/%62roadcast-output.html`, `${ORIGIN}/BROADCAST-OUTPUT.HTML`
        ]) {
            assert.equal(navigationBlocked(child, eventName, url), true, `${eventName}: ${url}`);
        }
    }
});

test('broadcast children retain their stricter navigation and popup restrictions', () => {
    const h = harness();
    const request = h.call({ action: 'prepare', transparent: true });
    const result = h.open(request);
    assert.equal(result.action, 'allow');
    assert.equal(result.overrideBrowserWindowOptions.transparent, true);
    assert.equal(result.overrideBrowserWindowOptions.frame, false);
    const child = h.create(request);
    assert.equal(navigationBlocked(child, 'will-navigate', request.url), false);
    assert.equal(navigationBlocked(child, 'will-navigate', IDE_URL), true);
    assert.equal(navigationBlocked(child, 'will-navigate', FILE_URL), true);
    assert.equal(navigationBlocked(child, 'will-redirect', request.url), true);
    assert.equal(child.openHandler(h.details(BLOB_URL)).action, 'deny');
});
