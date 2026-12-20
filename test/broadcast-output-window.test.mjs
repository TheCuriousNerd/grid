// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { createBroadcastOutputManager, normalizeBroadcastWindowOptions } from '../electron/broadcast-output.js';
import { BroadcastOutput } from '../src/modules/core/ui/BroadcastOutput.js';

function nativeHarness() {
    const handlers = new Map();
    const owner = { id: 1, webContents: { getURL: () => 'http://localhost:312/index.html' } };
    const foreign = { id: 2, webContents: { getURL: () => 'http://localhost:312/index.html' } };
    let time = 0;
    const manager = createBroadcastOutputManager({
        ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
        auth: (event) => event.owner || null,
        preloadPath: '/empty-preload.cjs', createToken: () => 'fixed-test-token', now: () => time
    });
    return {
        manager, owner, foreign, advance: () => { time += 31_000; },
        call: (payload, from = owner) => handlers.get('grid:broadcast-output')({ owner: from }, payload)
    };
}

function childWindow() {
    const child = new EventEmitter();
    child.webContents = new EventEmitter();
    child.webContents.setWindowOpenHandler = (handler) => { child.openHandler = handler; };
    child.isDestroyed = () => child.dead === true;
    child.destroy = () => { child.dead = true; child.emit('closed'); };
    child.setTitle = (title) => { child.title = title; };
    child.setAspectRatio = (ratio) => { child.ratio = ratio; };
    child.show = () => { child.shown = true; };
    child.focus = () => { child.focused = true; };
    return child;
}

test('broadcast dimensions are bounded and native frame configuration is explicit', () => {
    assert.deepEqual(normalizeBroadcastWindowOptions(), { width: 1280, height: 720, borderless: false, transparent: false });
    for (const options of [{ width: Infinity }, { height: 2161 }, { width: '1280' }, { borderless: 'yes' }, { transparent: 'yes' }]) {
        assert.throws(() => normalizeBroadcastWindowOptions(options), TypeError);
    }
});

test('alpha output creates a transparent frameless window and cannot change native transparency in place', () => {
    const h = nativeHarness();
    const request = h.call({ action: 'prepare', transparent: true });
    assert.equal(request.transparent, true);
    assert.equal(request.borderless, true, 'alpha uses a frameless window on every platform');
    const options = h.manager.windowOpen(h.owner, request).overrideBrowserWindowOptions;
    assert.equal(options.transparent, true);
    assert.equal(options.backgroundColor, '#00000000');
    assert.equal(options.frame, false);
    assert.equal(options.hasShadow, false);
    assert.equal(options.resizable, false, 'avoid Electron transparent-window resize artifacts');
    const child = childWindow(); h.manager.didCreateWindow(h.owner, child, request);
    assert.throws(() => h.call({ action: 'configure', transparent: false }), /Close the output.*transparency/);
    assert.equal(h.call({ action: 'status' }).transparent, true);
    h.call({ action: 'configure', fps: 60, width: 1920, height: 1080 });
    assert.equal(h.call({ action: 'status' }).transparent, true);
    assert.equal(child.ratio, 16 / 9);
});

test('only the prepared owner, URL, and window name may create one sandboxed output', () => {
    const h = nativeHarness();
    assert.throws(() => h.call({ action: 'prepare' }, null), /not authorized/);
    const request = h.call({ action: 'prepare', borderless: true });
    assert.equal(h.manager.windowOpen(h.foreign, request).action, 'deny');
    assert.equal(h.manager.windowOpen(h.owner, { ...request, frameName: 'forged' }).action, 'deny');
    assert.equal(h.manager.windowOpen(h.owner, { ...request, url: 'https://example.com/' }).action, 'deny');
    const allowed = h.manager.windowOpen(h.owner, request);
    assert.equal(allowed.action, 'allow');
    assert.equal(allowed.overrideBrowserWindowOptions.frame, false);
    assert.deepEqual(allowed.overrideBrowserWindowOptions.webPreferences, {
        sandbox: true, nodeIntegration: false, contextIsolation: true,
        webviewTag: false, backgroundThrottling: false, preload: '/empty-preload.cjs'
    });
    assert.equal(h.manager.windowOpen(h.owner, request).action, 'deny');
});

test('expired preparations fail and closing an owner closes only its output', () => {
    const h = nativeHarness();
    let request = h.call({ action: 'prepare' });
    h.advance();
    assert.equal(h.manager.windowOpen(h.owner, request).action, 'deny');
    request = h.call({ action: 'prepare' });
    h.manager.windowOpen(h.owner, request);
    const child = childWindow();
    h.manager.didCreateWindow(h.owner, child, request);
    assert.equal(h.call({ action: 'status' }).open, true);
    h.call({ action: 'show' });
    assert.equal(child.shown, true);
    assert.equal(child.focused, true);
    assert.equal(child.openHandler().action, 'deny');
    let blocked = false;
    child.webContents.emit('will-navigate', { preventDefault: () => { blocked = true; } }, request.url);
    assert.equal(blocked, false, 'the initial prepared document must be allowed to commit');
    child.webContents.emit('will-navigate', { preventDefault: () => { blocked = true; } });
    assert.equal(blocked, true);
    assert.throws(() => h.call({ action: 'configure', borderless: true }), /Close the output/);
    h.call({ action: 'configure', width: 720, height: 1280 });
    assert.equal(child.ratio, 720 / 1280);
    h.manager.release(h.foreign);
    assert.equal(child.dead, undefined);
    h.manager.release(h.owner);
    assert.equal(child.dead, true);
    assert.equal(h.call({ action: 'status' }).open, false);
});

test('a child created after its owner generation is retired is destroyed', () => {
    const h = nativeHarness();
    const request = h.call({ action: 'prepare' });
    h.manager.windowOpen(h.owner, request);
    h.manager.release(h.owner);
    const child = childWindow();
    h.manager.didCreateWindow(h.owner, child, request);
    assert.equal(child.dead, true);
});

function rendererHarness() {
    const calls = [];
    const oldCanvas = { id: 'grid-broadcast-canvas', replaceWith: (next) => { oldCanvas.replacement = next; } };
    const child = {
        closed: false, document: {
            getElementById: () => oldCanvas,
            createElement: () => ({ setAttribute() {} })
        },
        close() { this.closed = true; }, focus() { calls.push('focus'); }
    };
    let interval;
    let opens = 0;
    const windowObject = {
        addEventListener() {}, removeEventListener() {},
        open() { opens++; return child; },
        setInterval(fn) { interval = fn; return 1; }, clearInterval() { interval = null; },
        setTimeout
    };
    let currentScene = {
        state: { running: false },
        getBroadcastState() { return this.state; },
        startBroadcastOutput(canvas, options) { this.state = { running: true }; calls.push(['start', canvas, options]); },
        stopBroadcastOutput() { this.state = { running: false }; calls.push('stop'); },
        configureBroadcastOutput(options) { calls.push(['configure', options]); }
    };
    let moduleState = 'active';
    const output = new BroadcastOutput({ modules: { get: () => ({ api: currentScene }), getState: () => moduleState } }, {
        windowObject, desktop: { broadcastOutput: async (request) => {
            calls.push(request.action);
            return { url: 'http://localhost:312/broadcast-output.html?session=test', frameName: 'test' };
        } }
    });
    return { output, child, oldCanvas, calls, get opens() { return opens; },
        tick: () => interval?.(), replaceScene: (next) => { currentScene = next; },
        disableScene: () => { moduleState = 'disabled'; } };
}

test('camera configuration reuses the captured native window and close releases rendering', async () => {
    const h = rendererHarness();
    await h.output.open(undefined, { width: 1280, height: 720 });
    await h.output.open(undefined, { width: 1920, height: 1080 });
    assert.equal(h.opens, 1);
    assert.equal(h.output.getState().open, true);
    assert.ok(h.calls.some((call) => Array.isArray(call) && call[0] === 'configure'));
    h.child.closed = true;
    h.tick();
    assert.ok(h.calls.includes('stop'));
    assert.equal(h.output.getState().open, false);
    h.output.destroy();
});

test('scene reload rebinds a fresh canvas without reopening the native capture window', async () => {
    const h = rendererHarness();
    await h.output.open(undefined, { transparent: true });
    let rebound, retained;
    h.replaceScene({
        getBroadcastState: () => ({ running: false, cameraId: 'latest-camera', width: 1920, height: 1080, fps: 60, transparent: true }),
        startBroadcastOutput: (canvas, options) => { rebound = canvas; retained = options; }, stopBroadcastOutput() {}
    });
    h.tick();
    assert.equal(rebound, h.oldCanvas.replacement);
    assert.equal(h.opens, 1);
    assert.equal(retained.cameraId, 'latest-camera');
    assert.equal(retained.width, 1920);
    assert.equal(retained.transparent, true);
    assert.equal(retained.borderless, true);
    h.output.destroy();
});

test('disabling the scene closes output instead of restarting the disabled renderer', async () => {
    const h = rendererHarness();
    await h.output.open();
    h.disableScene();
    h.tick();
    assert.equal(h.output.getState().open, false);
    assert.equal(h.child.closed, true);
    h.output.destroy();
});
