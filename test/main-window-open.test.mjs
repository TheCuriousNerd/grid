// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { createBroadcastOutputManager } from '../electron/broadcast-output.js';
import { installMainWindowOpenHandler } from '../electron/main-window-open.js';
import { createBrowsedSessionHardener } from '../electron/browser-session.js';

const ORIGIN = 'http://localhost:312';
const PRELOAD = '/empty-child-preload.cjs';
const FILE_URL = `${ORIGIN}/api/storage/blob/${'a'.repeat(64)}?contentType=video%2Fmp4`;
const BLOB_URL = `blob:${ORIGIN}/f5bc41ea-cbb0-4a31-8ec4-7556de3f4c0a`;
const IDE_URL = 'http://127.0.0.1:8080/?folder=%2Fworkspace';

function nativeWindow(id) {
    const win = new EventEmitter();
    win.id = id;
    win.webContents = new EventEmitter();
    win.webContents.session = { trustedGridSession: true };
    win.webContents.getURL = () => `${ORIGIN}/index.html`;
    win.webContents.setWindowOpenHandler = (handler) => { win.openHandler = handler; };
    win.isDestroyed = () => win.dead === true;
    win.destroy = () => { win.dead = true; win.emit('closed'); };
    win.setTitle = (title) => { win.title = title; };
    win.setAspectRatio = (ratio) => { win.ratio = ratio; };
    win.setMenu = () => {};
    return win;
}

function harness({ mediaDecision = false, prepareWebSession } = {}) {
    const handlers = new Map();
    const owner = nativeWindow(1);
    let time = 0;
    let token = 0;
    const prompts = [];
    const webChildren = [];
    const webSession = {
        setPermissionRequestHandler(handler) { this.request = handler; },
        setPermissionCheckHandler(handler) { this.check = handler; },
        setDevicePermissionHandler(handler) { this.device = handler; },
        setDisplayMediaRequestHandler(handler) { this.display = handler; }
    };
    const harden = createBrowsedSessionHardener({
        fromPartition: () => webSession,
        requestMediaPermission: async (request) => { prompts.push(request); return mediaDecision; }
    });
    const prepareSession = prepareWebSession ?? (() => {
        harden('test-web-session', { allowMicrophone: true, allowCamera: true });
        return 'test-web-session';
    });
    const broadcastOutputs = createBroadcastOutputManager({
        ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
        auth: (event) => event.owner || null,
        preloadPath: PRELOAD,
        createToken: () => `test-token-${++token}`,
        now: () => time
    });
    installMainWindowOpenHandler(owner, {
        broadcastOutputs, preloadPath: PRELOAD, prepareWebSession: prepareSession,
        createWebWindow: (options) => {
            const child = nativeWindow(10 + webChildren.length);
            child.options = options;
            child.loadURL = async url => { child.loadedUrl = url; };
            webChildren.push(child);
            return child;
        }
    });
    const details = (url, frameName = '_blank') => ({ url, frameName, disposition: 'new-window' });
    return {
        owner, broadcastOutputs, details, webSession, prompts, webChildren,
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
        const isBlob = url.startsWith('blob:');
        assert.equal(result.action, isBlob ? 'allow' : 'deny', 'native creator-session HTTP popup is cancelled');
        const child = isBlob ? h.create(request) : h.webChildren.at(-1);
        const preferences = isBlob ? result.overrideBrowserWindowOptions.webPreferences : child.options.webPreferences;
        if (!isBlob) assert.equal(child.loadedUrl, url);
        assert.equal(preferences.sandbox, true);
        assert.equal(preferences.contextIsolation, true);
        assert.equal(preferences.nodeIntegration, false);
        assert.equal(preferences.webviewTag, false);
        assert.equal(preferences.plugins, true, 'preserve the native PDF viewer');
        assert.equal(preferences.preload, PRELOAD, 'never inherit the Grid preload');
        assert.equal(preferences.partition, isBlob ? undefined : 'test-web-session');
        assert.equal(preferences.javascript, true, 'Chromium PDF viewer requires JavaScript');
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

    assert.equal(h.open(h.details(IDE_URL)).action, 'deny');
    const browserChild = h.webChildren.at(-1);
    assert.equal(browserChild.loadedUrl, IDE_URL);
    assert.equal(browserChild.dead, undefined);
    assert.equal(output.dead, undefined);
    assert.equal(h.call({ action: 'status' }).open, true);

    h.call({ action: 'close' });
    assert.equal(output.dead, true);
    assert.equal(fileChild.dead, undefined, 'broadcast cleanup must not destroy an ordinary file child');
    assert.equal(browserChild.dead, undefined, 'broadcast cleanup must not destroy an IDE child');
    assert.equal(h.open(h.details(FILE_URL)).action, 'deny');
    assert.equal(h.webChildren.at(-1).loadedUrl, FILE_URL);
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
    assert.equal(h.open(h.details(IDE_URL)).action, 'deny');
    assert.equal(h.webChildren.at(-1).loadedUrl, IDE_URL);

    const retired = h.call({ action: 'prepare' });
    assert.equal(h.open(retired).action, 'allow');
    h.broadcastOutputs.release(h.owner);
    const lateChild = h.create(retired);
    assert.equal(lateChild.dead, true, 'late output creation must retain the generation guard');
    assert.equal(h.open(retired).action, 'deny');
    assert.equal(h.open(h.details(BLOB_URL)).action, 'allow');
});

test('web child navigation and redirects preserve HTTP(S) URLs but refuse creator blobs, unsafe and broadcast destinations', () => {
    const h = harness();
    const request = h.details(FILE_URL);
    assert.equal(h.open(request).action, 'deny');
    const child = h.webChildren.at(-1);
    for (const eventName of ['will-navigate', 'will-redirect', 'will-frame-navigate']) {
        for (const url of [FILE_URL, IDE_URL, 'https://example.com/next']) {
            assert.equal(navigationBlocked(child, eventName, url), false, `${eventName}: ${url}`);
        }
        for (const url of [
            'file:///tmp/private.txt', 'javascript:alert(1)', 'data:text/html,hello',
            BLOB_URL, 'blob:https://example.com/other', `${ORIGIN}/broadcast-output.html?session=forged`,
            `${ORIGIN}/%62roadcast-output.html`, `${ORIGIN}/BROADCAST-OUTPUT.HTML`
        ]) {
            assert.equal(navigationBlocked(child, eventName, url), true, `${eventName}: ${url}`);
        }
    }
});

test('blob children cannot navigate or embed active pages in the creator session', () => {
    const h = harness();
    const child = h.create(h.details(BLOB_URL));
    for (const eventName of ['will-navigate', 'will-redirect', 'will-frame-navigate']) {
        assert.equal(navigationBlocked(child, eventName, BLOB_URL), false);
        assert.equal(navigationBlocked(child, eventName, `${BLOB_URL}#page=2`), false);
        for (const url of [IDE_URL, FILE_URL, 'https://example.com/', `blob:${ORIGIN}/other`, 'about:blank']) {
            assert.equal(navigationBlocked(child, eventName, url), true, `${eventName}: ${url}`);
        }
        let blocked = false;
        child.webContents.emit(eventName, { url: IDE_URL, preventDefault: () => { blocked = true; } });
        assert.equal(blocked, true, 'Electron event-details signature must also be guarded');
    }
});

test('HTTP opening fails closed when a hardened session is unavailable without affecting blob or broadcast opening', () => {
    const h = harness({ prepareWebSession: () => null });
    assert.equal(h.open(h.details(IDE_URL)).action, 'deny');
    assert.equal(h.webChildren.length, 0);
    assert.equal(h.open(h.details(BLOB_URL)).action, 'allow');
    assert.equal(h.open(h.call({ action: 'prepare' })).action, 'allow');
});

test('native PDF subframes load without granting arbitrary extension or top-level navigation', () => {
    const h = harness();
    const child = h.create(h.details(BLOB_URL));
    const viewer = 'chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/pdf-document';
    for (const [url, isMainFrame, expected] of [
        [viewer, false, false], [viewer, true, true],
        ['chrome-extension://another-extension/pdf-document', false, true],
        ['https://example.com/', false, true]
    ]) {
        let blocked = false;
        child.webContents.emit('will-frame-navigate', {
            url, isMainFrame, preventDefault: () => { blocked = true; }
        });
        assert.equal(blocked, expected, `${url}, main=${isMainFrame}`);
    }
});

test('ordinary web children require an origin-specific device decision on both permission paths', async () => {
    for (const grant of [false, true]) {
        const h = harness({ mediaDecision: grant });
        assert.equal(h.open(h.details(IDE_URL)).action, 'deny');
        assert.equal(h.webChildren.at(-1).options.webPreferences.partition, 'test-web-session');
        const session = h.webSession;
        const origin = new URL(IDE_URL).origin;
        assert.notEqual(session, h.owner.webContents.session);
        assert.equal(session.check(null, 'media', origin, { mediaType: 'audio' }), false);
        const allowed = await new Promise(resolve => session.request(null, 'media', resolve, {
            requestingUrl: IDE_URL, mediaTypes: ['audio']
        }));
        assert.equal(allowed, grant);
        assert.equal(h.prompts.length, 1, 'device access must reach the site permission prompt');
        assert.equal(h.prompts[0].origin, origin);
        assert.deepEqual(h.prompts[0].mediaTypes, ['audio']);
        assert.equal(session.check(null, 'media', origin, { mediaType: 'audio' }), grant);
        assert.equal(session.check(null, 'media', origin, { mediaType: 'video' }), false);
        assert.equal(session.check(null, 'media', 'https://other.example', { mediaType: 'audio' }), false);
        assert.equal(session.device({ deviceType: 'hid' }), false);
        assert.equal(await new Promise(resolve => session.request(null, 'geolocation', resolve)), false);
        assert.equal(h.owner.webContents.session.request, undefined, 'trusted Grid session stays unchanged');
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

test('managed HTTP windows close with their owner and reject POST fallback', () => {
    const h = harness();
    assert.equal(h.open({ ...h.details(IDE_URL), postBody: { data: [] } }).action, 'deny');
    assert.equal(h.webChildren.length, 0);
    h.open(h.details(IDE_URL));
    const child = h.webChildren.at(-1);
    h.owner.destroy();
    assert.equal(child.dead, true);
    assert.equal(h.owner.listenerCount('closed'), 0);
});

test('profile navigation retires only that owner\'s ordinary children, preserving same-document and subframe loads', () => {
    const h = harness();
    const other = harness();
    h.open(h.details(IDE_URL));
    other.open(other.details(IDE_URL));
    const web = h.webChildren.at(-1);
    const blob = h.create(h.details(BLOB_URL));
    h.owner.webContents.emit('did-start-navigation', {}, `${ORIGIN}/index.html#camera`, true, true);
    h.owner.webContents.emit('did-start-navigation', {}, IDE_URL, false, false);
    assert.equal(web.dead, undefined);
    assert.equal(blob.dead, undefined);

    h.owner.webContents.emit('did-start-navigation', {}, `${ORIGIN}/profile-picker.html`, false, true);
    assert.equal(web.dead, true);
    assert.equal(blob.dead, true);
    assert.equal(other.webChildren.at(-1).dead, undefined);
    assert.equal(h.owner.dead, undefined, 'profile exit keeps the owner window alive');

    h.open(h.details(IDE_URL));
    const nextGeneration = h.webChildren.at(-1);
    h.owner.webContents.emit('did-start-navigation', {}, `${ORIGIN}/index.html`, false, true);
    assert.equal(nextGeneration.dead, true, 'cleanup remains active across profile generations');
});

test('renderer failure retires web and blob children, including after an earlier child closes itself', () => {
    const h = harness();
    h.open(h.details(IDE_URL));
    h.webChildren.at(-1).destroy();
    h.open(h.details(IDE_URL));
    const web = h.webChildren.at(-1);
    const blob = h.create(h.details(BLOB_URL));
    h.owner.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
    assert.equal(web.dead, true);
    assert.equal(blob.dead, true);
    assert.doesNotThrow(() => h.owner.destroy(), 'repeated retirement is harmless');
});
