// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Guards for browsed web content: the guest URL policy, per-partition session
// hardening, and the backend's renderer-only WebSocket/storage boundaries.
//
// Grid renders arbitrary third-party pages in two places (the pop-out browser
// window today, an in-Grid panel next). Everything here exists because those
// pages run on the same machine as Grid's own backend and must never be able
// to reach it.

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { WebSocket } from 'ws';
import { createBrowserCameraDrag, createBrowserCameraDragRouter } from '../electron/browser-camera-drag.js';
import { InputController } from '../src/modules/core/input/InputController.js';
import SceneModule from '../src/modules/core/scene/index.js';
import { ModuleContext } from '../src/core/ModuleContext.js';

function cameraDragHarness() {
    const gestures = [], menus = [];
    let enabled = true;
    const drag = createBrowserCameraDrag({
        send: (gesture) => gestures.push(gesture),
        showMenu: (params) => menus.push(params),
        enabled: () => enabled
    });
    const mouse = (type, extra = {}) => {
        let prevented = false;
        drag.mouse({ preventDefault: () => { prevented = true; } }, { type, ...extra });
        return prevented;
    };
    const move = (x, y = 0, held = true) => mouse('mouseMove', {
        movementX: x, movementY: y, modifiers: held ? ['rightButtonDown'] : []
    });
    return { drag, gestures, menus, mouse, move, disable: () => { enabled = false; } };
}

test('browser stationary right-click keeps press-time and release-time menus', () => {
    const h = cameraDragHarness();
    const menu = { menuSourceType: 'mouse', linkURL: 'https://example.com/' };
    h.mouse('mouseDown', { button: 'right' });
    h.drag.menu(menu);
    assert.deepEqual(h.menus, [], 'press-time menus wait for click versus drag');
    h.move(2, 1);
    h.mouse('mouseUp', { button: 'right' });
    assert.deepEqual(h.menus, [menu]);
    assert.deepEqual(h.gestures, []);
    h.mouse('mouseDown', { button: 'right' });
    h.mouse('mouseUp', { button: 'right' });
    h.drag.menu(menu);
    assert.deepEqual(h.menus, [menu, menu]);
});

test('browser right-drag relays only held motion and suppresses the menu', () => {
    const h = cameraDragHarness();
    h.move(50, 20, false);
    h.mouse('mouseDown', { button: 'right' });
    h.drag.menu({ menuSourceType: 'mouse' });
    assert.equal(h.move(3, 0), false);
    assert.equal(h.move(3, 2), true);
    assert.equal(h.move(-4, 1), true);
    h.mouse('mouseUp', { button: 'right' });
    h.drag.menu({ menuSourceType: 'mouse' });
    h.move(100, 100, false);
    assert.deepEqual(h.gestures, [
        { type: 'start', movementX: 6, movementY: 2 },
        { type: 'move', movementX: -4, movementY: 1 },
        { type: 'end', movementX: 0, movementY: 0 }
    ]);
    assert.deepEqual(h.menus, []);
    h.drag.menu({ menuSourceType: 'keyboard' });
    assert.equal(h.menus.length, 1, 'keyboard menus remain usable after dragging');
});

test('native Electron mouse payloads use the held button and screen coordinates', () => {
    const h = cameraDragHarness();
    h.mouse('mouseDown', { button: 'right', globalX: 100, globalY: 200 });
    h.mouse('mouseMove', { button: 'right', globalX: 104, globalY: 201, movementX: 0, movementY: 0 });
    h.mouse('mouseMove', { button: 'right', globalX: 108, globalY: 202, movementX: 0, movementY: 0 });
    // Moving the camera transforms the page underneath the stationary cursor.
    h.mouse('mouseMove', { button: 'right', globalX: 108, globalY: 202, x: -400, y: 800 });
    h.mouse('mouseUp', { button: 'right' });
    h.mouse('mouseMove', { globalX: 130, globalY: 240 });
    assert.deepEqual(h.gestures, [
        { type: 'start', movementX: 8, movementY: 2 },
        { type: 'end', movementX: 0, movementY: 0 }
    ]);
});

test('touch, pen and keyboard menus work after a completed browser camera drag', () => {
    for (const source of ['touch', 'touchMenu', 'longPress', 'longTap', 'touchHandle',
        'stylus', 'adjustSelection', 'adjustSelectionReset', 'keyboard']) {
        for (const idleMove of [false, true]) {
            const h = cameraDragHarness();
            h.mouse('mouseDown', { button: 'right' });
            h.move(12);
            h.mouse('mouseUp', { button: 'right' });
            if (idleMove) h.move(0, 0, false);
            const menu = { menuSourceType: source };
            h.drag.menu(menu);
            assert.deepEqual(h.menus, [menu], `${source}, idle move: ${idleMove}`);
            assert.deepEqual(h.gestures.map(g => g.type), ['start', 'end']);
        }
    }
});

test('completed browser drags suppress only their pending mouse menu', () => {
    const h = cameraDragHarness();
    const menu = { menuSourceType: 'mouse' };
    h.mouse('mouseDown', { button: 'right' });
    h.move(12);
    assert.equal(h.mouse('contextMenu'), true, 'in-drag page menus stay suppressed');
    h.mouse('mouseUp', { button: 'right' });
    assert.equal(h.mouse('contextMenu'), false, 'completed drags do not block later page input');
    h.drag.menu(menu);
    assert.deepEqual(h.menus, [], 'the release-time mouse menu belongs to the drag');
    h.drag.menu(menu);
    assert.deepEqual(h.menus, [menu], 'suppressing that menu consumes the pending suppression');

    h.mouse('mouseDown', { button: 'right' });
    h.move(12);
    h.mouse('mouseUp', { button: 'right' });
    h.move(0, 0, false);
    h.drag.menu(menu);
    assert.deepEqual(h.menus, [menu, menu], 'idle movement ends the previous mouse gesture');
});

async function createBrowserCameraBridgeHarness(t) {
    const oldWindow = globalThis.window;
    const oldDocument = globalThis.document;
    globalThis.window = { addEventListener() {}, removeEventListener() {} };
    globalThis.document = { activeElement: null, pointerLockElement: null };
    const controller = new InputController();
    t.after(() => {
        controller.dispose();
        globalThis.window = oldWindow;
        globalThis.document = oldDocument;
    });
    const scene = {
        renderer: { domElement: { requestPointerLock: () => Promise.reject(new Error('denied')) } },
        grid: { modules: { get: (id) => id === 'core.input' ? { controller } : null } }
    };
    for (const method of ['_bindBrowserCameraDrag', '_cancelBrowserCameraDrag', '_syncBrowserCameraDrag',
        '_canBrowserCameraDrag', 'onBrowserCameraDrag', 'onWindowMouseMove', 'onWindowMouseUp']) {
        scene[method] = SceneModule[method].bind(scene);
    }
    const ipc = new Map();
    let bridge;
    let router;
    let enabled = true;
    let deferEnds = false;
    const pendingEnds = [];
    const context = vm.createContext({
        document: globalThis.document,
        process: { platform: 'linux' },
        require: () => ({
            ipcRenderer: {
                on: (name, listener) => ipc.set(name, listener),
                send: (name, value) => {
                    assert.equal(name, 'grid:browser-camera-drag-enabled');
                    enabled = value;
                    if (!enabled) router.reset();
                }
            },
            contextBridge: { exposeInMainWorld: (_name, value) => { bridge = value; } }
        })
    });
    vm.runInContext(await fs.readFile(new URL('../electron/preload.cjs', import.meta.url), 'utf8'), context);
    vm.runInContext(`
        panelSurfaces.set('A', { element: { blur() {} } });
        panelSurfaces.set('B', { element: { blur() {} } });
    `, context);
    const delivered = [], payloads = [];
    const unsubscribe = bridge.browserPanel.onCameraDrag((gesture) => {
        delivered.push(gesture.type);
        scene.onBrowserCameraDrag(gesture);
    });
    router = createBrowserCameraDragRouter({
        enabled: () => enabled,
        send: (surfaceId, gesture) => {
            const payload = { surfaceId, ...gesture };
            payloads.push(payload);
            if (deferEnds && gesture.type === 'end') pendingEnds.push(payload);
            else ipc.get('grid:browser-surface-camera-drag')({}, payload);
        }
    });
    const mouse = (surface, type, extra = {}) => router.mouse(surface, { preventDefault() {} }, { type, ...extra });
    return {
        controller, scene, bridge, router, ipc, context, mouse, unsubscribe, delivered, payloads,
        deferEnds: () => { deferEnds = true; },
        flushEnds: () => {
            for (const payload of pendingEnds.splice(0)) ipc.get('grid:browser-surface-camera-drag')({}, payload);
        }
    };
}

test('A to B to A browser drags deliver every sample and release through the real preload', async (t) => {
    const { controller, scene, router, context, mouse, delivered, payloads } = await createBrowserCameraBridgeHarness(t);
    mouse('A', 'mouseDown', { button: 'right' });
    mouse('A', 'mouseMove', { button: 'right', movementX: 8, movementY: 1 });
    mouse('B', 'mouseMove', { button: 'right', movementX: 4, movementY: 2 });
    router.cancel('A'); // Closing the guest the pointer left cannot end B's drag.
    mouse('A', 'mouseMove', { button: 'right', movementX: 6, movementY: -1 });
    mouse('A', 'mouseUp', { button: 'right' });
    assert.deepEqual(delivered, ['start', 'move', 'move', 'end']);
    assert.ok(payloads.every(p => p.surfaceId === 'A'), 'one gesture keeps one preload identity across guests');
    assert.deepEqual(controller.getMouseDelta(), { x: 18, y: 2 });
    assert.equal(controller.isRightMouseDown, false);
    assert.equal(scene.rightDown, null, 'release relinquishes avatar-facing ownership');
    controller.onMouseMove({ movementX: 50, movementY: 50 });
    assert.deepEqual(controller.getMouseDelta(), { x: 0, y: 0 }, 'world hover after release cannot rotate the camera');

    mouse('A', 'mouseDown', { button: 'right' });
    mouse('A', 'mouseMove', { button: 'right', movementX: 8, movementY: 0 });
    mouse('B', 'mouseMove', { button: 'right', movementX: 4, movementY: 0 });
    vm.runInContext("panelSurfaces.delete('A')", context);
    router.cancel('A');
    assert.equal(controller.isRightMouseDown, true, 'removing the origin leaves B in control');
    mouse('B', 'mouseUp', { button: 'right' });
    assert.equal(delivered.at(-1), 'end', 'release survives removal of the origin surface');
    assert.equal(controller.isRightMouseDown, false);
    assert.equal(scene.rightDown, null);
});

test('scene teardown releases a held browser drag before removing its preload listener', async (t) => {
    const { controller, scene, bridge, ipc, mouse, unsubscribe, payloads, deferEnds, flushEnds } = await createBrowserCameraBridgeHarness(t);
    unsubscribe(); // Exercise the scene's real subscription as the only listener.
    globalThis.window.gridDesktop = bridge;
    const manager = { hooks: { unregisterOwner() {} } };
    const ctx = new ModuleContext(manager, 'core.scene');
    scene._bindBrowserCameraDrag(ctx);
    mouse('A', 'mouseDown', { button: 'right' });
    mouse('A', 'mouseMove', { button: 'right', movementX: 12, movementY: 3 });
    assert.equal(controller.isRightMouseDown, true);
    assert.equal(scene.rightDown.moved, true);
    deferEnds(); // Main's cancellation end can arrive after the replacement subscribes.

    // onUnload disposes the bridge before destroying the renderer; the context
    // then disposes it a second time after the old renderer is already gone.
    scene._disposeBrowserCameraDrag();
    assert.equal(controller.isRightMouseDown, false, 'the surviving input controller is released synchronously');
    assert.equal(scene.rightDown, null);
    assert.deepEqual(controller.getMouseDelta(), { x: 0, y: 0 }, 'queued drag motion does not enter the replacement scene');
    const oldCanvas = scene.renderer;
    scene.renderer = null;
    ctx.dispose();

    const next = new ModuleContext(manager, 'core.scene');
    t.after(() => next.dispose());
    scene.renderer = oldCanvas;
    scene._bindBrowserCameraDrag(next);
    flushEnds();
    ipc.get('grid:browser-surface-camera-drag')({}, { surfaceId: 'A', type: 'move', movementX: 20, movementY: 0 });
    mouse('A', 'mouseUp', { button: 'right' });
    controller.onMouseMove({ movementX: 50, movementY: 50 });
    assert.equal(controller.isRightMouseDown, false);
    assert.equal(scene.rightDown, null);
    assert.deepEqual(controller.getMouseDelta(), { x: 0, y: 0 });
    assert.deepEqual(payloads.map(p => p.type), ['start', 'end'], 'disabling resets the main-side router too');

    mouse('A', 'mouseDown', { button: 'right' });
    mouse('A', 'mouseMove', { button: 'right', movementX: 8, movementY: 0 });
    assert.equal(controller.isRightMouseDown, true, 'the replacement scene can start a fresh drag');
    assert.equal(scene.rightDown.moved, true);
    SceneModule.onDisable.call(scene);
    assert.equal(controller.isRightMouseDown, false, 'pausing the scene also releases its synthetic press');
    assert.equal(scene.rightDown, null);
});

test('browser drag routing keeps menu actions with their originating panel', () => {
    const shown = [], sent = [];
    const router = createBrowserCameraDragRouter({ send: (surface, gesture) => sent.push({ surface, ...gesture }) });
    const mouse = (surface, type, extra = {}) => router.mouse(surface, { preventDefault() {} }, { type, ...extra });
    const menu = { menuSourceType: 'mouse' };
    mouse('A', 'mouseDown', { button: 'right' });
    router.menu(menu, () => shown.push('A'));
    mouse('B', 'mouseUp', { button: 'right' });
    assert.deepEqual(shown, ['A'], 'press-time menu actions stay with A even when release comes from B');
    assert.deepEqual(sent, []);

    mouse('A', 'mouseDown', { button: 'right' });
    mouse('A', 'mouseMove', { button: 'right', globalX: 100, globalY: 100 });
    mouse('A', 'mouseMove', { button: 'right', globalX: 110, globalY: 100 });
    mouse('B', 'mouseMove', { button: 'right', globalX: 300, globalY: 100 });
    mouse('B', 'mouseMove', { button: 'right', globalX: 304, globalY: 100 });
    router.cancel('A');
    router.cancel('B');
    assert.deepEqual(sent, [
        { surface: 'A', type: 'start', movementX: 10, movementY: 0 },
        { surface: 'A', type: 'move', movementX: 4, movementY: 0 },
        { surface: 'A', type: 'end', movementX: 0, movementY: 0 }
    ], 'crossing omits world travel already applied and only the current guest can cancel');
});

test('returning from the host to the same guest does not replay host camera movement', () => {
    const sent = [];
    const router = createBrowserCameraDragRouter({ send: (surface, gesture) => sent.push({ surface, ...gesture }) });
    const mouse = (type, x) => router.mouse('A', { preventDefault() {} }, {
        type, button: 'right', globalX: x, globalY: 100, movementX: 0, movementY: 0
    });
    mouse('mouseDown', 100);
    mouse('mouseMove', 110);
    router.hostMouse({ type: 'mouseMove', button: 'right', globalX: 300, globalY: 100 });
    mouse('mouseMove', 400);
    mouse('mouseMove', 404);
    router.hostMouse({ type: 'mouseUp', button: 'right' });
    router.hostMouse({ type: 'mouseMove' });
    assert.deepEqual(sent, [
        { surface: 'A', type: 'start', movementX: 10, movementY: 0 },
        { surface: 'A', type: 'move', movementX: 4, movementY: 0 },
        { surface: 'A', type: 'end', movementX: 0, movementY: 0 }
    ]);
});

test('world drags crossing a guest recover without a guest mousedown and cannot stick', () => {
    const h = cameraDragHarness();
    h.move(8, -2);
    h.move(0, 0, false); // release went to the host after pointer lock
    h.move(90, 20, false);
    assert.deepEqual(h.gestures.map((g) => g.type), ['start', 'end']);
    h.move(9);
    assert.equal(h.gestures.at(-1).type, 'start', 'a later crossing starts a fresh drag');
    h.drag.cancel(); // guest teardown/navigation
    assert.equal(h.gestures.at(-1).type, 'end');
});

test('disabled browser camera dragging leaves the page input and menus intact', () => {
    const h = cameraDragHarness();
    h.move(8);
    h.disable();
    assert.equal(h.move(10), false);
    assert.equal(h.gestures.at(-1).type, 'end');
    h.mouse('mouseDown', { button: 'right' });
    assert.equal(h.move(10), false);
    h.drag.menu({ menuSourceType: 'mouse' });
    assert.equal(h.menus.length, 1);
    assert.equal(h.gestures.length, 2);
});

import {
    classifyPanelKey,
    createSurfaceRegistry,
    guestWebPreferences,
    isForwardedPanelKeyCode,
    parseSurfaceToken,
    recordHistory,
    scrubAttachParams,
    surfacePartitionAttribute
} from '../electron/browser-panel-policy.js';
import {
    GUEST_MENU_ITEM,
    buildGuestMenuTemplate,
    menuLabelText
} from '../electron/browser-menu-policy.js';
import {
    FULLSCREEN_BINDING_NAME,
    FULLSCREEN_CHANGE_EVENT,
    FULLSCREEN_EXIT_HOOK,
    FULLSCREEN_MARKER_ATTRIBUTE,
    PANEL_FULLSCREEN_SHIM_SOURCE,
    PANEL_FULLSCREEN_WATCHER_SOURCE,
    parseFullscreenSignal,
    parseGuestSignal
} from '../electron/browser-fullscreen.js';
import { isMaterialPopupDisposition, takePopupToken } from '../electron/browser-popup-policy.js';
import {
    createBrowsedSessionHardener,
    normalizeBrowsedUserAgent,
    supportsBrowsedDisplayLoopback
} from '../electron/browser-session.js';
import {
    chromeUserAgentMetadata,
    chromeVersionsFromUserAgent
} from '../electron/browser-identity.js';
import { createEphemeralPartitionPool } from '../electron/browser-partition-pool.js';
import {
    externalBrowserPartition,
    incognitoExternalBrowserPartition,
    incognitoPanelPartition,
    normalizeBrowserProfileScope,
    persistentPanelPartition
} from '../electron/browser-partitions.js';
import { isLoopbackHostname, sanitizeBrowserUrl, sanitizeGuestUrl } from '../electron/browser-urls.js';
import {
    buildWebAuthnAccountMenuTemplate,
    configureWebAuthnPlatformAuthenticator
} from '../electron/browser-webauthn-policy.js';
import { startServer } from '../server/server.js';

process.env.GRID_DISABLE_P2P = 'true';

test('display capture offers Electron loopback audio only on Windows', () => {
    assert.equal(supportsBrowsedDisplayLoopback('win32'), true);
    assert.equal(supportsBrowsedDisplayLoopback('darwin'), false);
    assert.equal(supportsBrowsedDisplayLoopback('linux'), false);
});

test('loopback detection sees through every spelling of the local machine', () => {
    for (const hostname of [
        '127.0.0.1', '127.1', '127.255.255.254', '127.000.000.001',
        '2130706433', '0x7f000001', '0177.0.0.1',   // inet_aton decimal/hex/octal
        '0.0.0.0', '0',
        'localhost', 'foo.localhost', 'FOO.LOCALHOST',
        '[::1]', '[::]', '[0:0:0:0:0:0:0:1]',
        '[::ffff:7f00:1]', '[::ffff:127.0.0.1]',    // IPv4-mapped
        '[::127.0.0.1]',                            // IPv4-compatible
        '[::ffff:0:0]'
    ]) {
        assert.equal(isLoopbackHostname(hostname), true, hostname);
    }

    for (const hostname of [
        'example.com', '8.8.8.8', '1', 'localhost.evil.com', 'notlocalhost',
        '[2001:db8::1]', '[fe80::1]', '[::ffff:8.8.8.8]',
        '', null, undefined, '12345678901234567890'
    ]) {
        assert.equal(isLoopbackHostname(hostname), false, String(hostname));
    }
});

test('guest navigation refuses the local machine while module-initiated opens keep it', () => {
    // Guest-initiated: a browsed page must not reach Grid's backend, its
    // WebSocket router, or Grid's own app.
    for (const url of [
        'http://localhost:312/api/storage/list',
        'http://127.0.0.1:8080',
        'http://2130706433/',
        'http://[::1]/',
        'localhost:5173/page'
    ]) {
        assert.equal(sanitizeGuestUrl(url), null, url);
    }

    assert.equal(sanitizeGuestUrl('example.com'), 'https://example.com/');
    assert.equal(sanitizeGuestUrl('https://github.com/'), 'https://github.com/');
    assert.equal(sanitizeGuestUrl('javascript:alert(1)'), null);
    assert.equal(sanitizeGuestUrl('file:///etc/passwd'), null);

    // The module-initiated policy is deliberately unchanged: `browse window
    // localhost:5173` is a supported way to open a local dev server, and
    // test/web-browser.test.mjs asserts that behavior.
    assert.equal(sanitizeBrowserUrl('localhost:5173/page'), 'https://localhost:5173/page');
    assert.equal(sanitizeBrowserUrl('http://localhost:312/index.html'), 'http://localhost:312/index.html');

    // A name filter cannot see a rebinding host, and the header in
    // browser-urls.js says so. This test pins that documented limitation so a
    // future reader does not mistake the filter for a boundary.
    assert.equal(
        sanitizeGuestUrl('http://127.0.0.1.nip.io:312/api/storage/list'),
        'http://127.0.0.1.nip.io:312/api/storage/list'
    );
});

test('sign-in-sized redirect URLs pass; only the runaway bound refuses', () => {
    // Google's YouTube login ends in a SetSID redirect measured at ~3000
    // characters. Refusing it mid-flow is the bug the bound used to cause, so
    // this pins a real-shaped 3 KiB URL as ACCEPTED.
    const setSid = 'https://accounts.youtube.com/accounts/SetSID?ssdc=1&sidt='
        + 'A'.repeat(2600) + '&continue=' + encodeURIComponent('https://www.youtube.com/signin?next=/');
    assert.ok(setSid.length > 2048, 'the fixture reproduces the failing length');
    assert.equal(sanitizeGuestUrl(setSid), setSid);

    // The bound that remains is a runaway brake, not a shape judgment.
    const runaway = 'https://example.com/?q=' + 'A'.repeat(16384);
    assert.equal(sanitizeGuestUrl(runaway), null);
    assert.equal(sanitizeBrowserUrl(runaway), null);
});

function fakeSession() {
    const calls = { permissionRequest: 0, permissionCheck: 0, device: 0, displayMedia: 0, before: 0 };
    const listeners = new Map();
    return {
        calls,
        listeners,
        setPermissionRequestHandler(fn) { calls.permissionRequest++; this.permission = fn; },
        setPermissionCheckHandler(fn) { calls.permissionCheck++; this.check = fn; },
        setDevicePermissionHandler(fn) { calls.device++; this.device = fn; },
        setDisplayMediaRequestHandler(fn, options) {
            calls.displayMedia++;
            this.display = fn;
            this.displayOptions = options;
        },
        on(event, fn) { listeners.set(event, fn); },
        webRequest: {
            onBeforeRequest(fn) { calls.before++; this.handler = fn; },
            onBeforeSendHeaders(fn) { this.headersHandler = fn; }
        }
    };
}

test('a browsed session advertises a Chrome UA with the embedder tokens gone', () => {
    // The measured Electron 43 dev UA, plus the app-name token a packaged
    // build adds. Google's sign-in refuses embedded browsers on these tokens,
    // and real Chrome sends the REDUCED Chrome version, so the result is
    // exactly what a real Chrome 150 puts on the wire.
    assert.equal(
        normalizeBrowsedUserAgent(
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 '
            + '(KHTML, like Gecko) grid/0.1.0 Chrome/150.0.7871.129 Electron/43.2.0 Safari/537.36',
            ['grid']
        ),
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 '
        + '(KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36'
    );
    // Nothing to strip is not an error, and junk input is refused rather than set.
    assert.equal(
        normalizeBrowsedUserAgent('Mozilla/5.0 Chrome/150.0.0.0 Safari/537.36', ['grid']),
        'Mozilla/5.0 Chrome/150.0.0.0 Safari/537.36'
    );
    assert.equal(normalizeBrowsedUserAgent('', ['grid']), null);
    assert.equal(normalizeBrowsedUserAgent(undefined, ['grid']), null);

    // The hardener applies it to the session it prepares.
    const ses = {
        ...fakeSession(),
        userAgent: 'Mozilla/5.0 (X) Chrome/150.0.0.0 Electron/43.2.0 Safari/537.36',
        getUserAgent() { return this.userAgent; },
        setUserAgent(next) { this.userAgent = next; }
    };
    const harden = createBrowsedSessionHardener({
        fromPartition: () => ses,
        userAgentProducts: ['grid']
    });
    harden('grid-panel-browser', {});
    assert.equal(ses.userAgent, 'Mozilla/5.0 (X) Chrome/150.0.0.0 Safari/537.36');
});

test('a browsed guest presents one Chrome identity, string and metadata agreeing', () => {
    // The version comes from the UA string the session already advertises, so
    // the two can never drift apart.
    assert.deepEqual(
        chromeVersionsFromUserAgent(
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 '
            + '(KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36', '150.0.7871.129'),
        { majorVersion: '150', fullVersion: '150.0.7871.129' }
    );
    // No Chrome token at all (a Firefox string, say) means nothing to derive.
    assert.equal(chromeVersionsFromUserAgent('Mozilla/5.0 Firefox/140.0'), null);
    // A nonsense full version falls back rather than being passed through.
    assert.equal(
        chromeVersionsFromUserAgent('Chrome/150.0.0.0', 'not-a-version').fullVersion,
        '150.0.0.0'
    );

    const metadata = chromeUserAgentMetadata({
        majorVersion: '150',
        fullVersion: '150.0.7871.129',
        platform: 'darwin',
        architecture: 'arm64'
    });
    // The measured contradiction this exists to remove: Electron's own
    // metadata reports Chromium with NO "Google Chrome" brand, which no real
    // Chrome does — the tell that survived every UA-string fix.
    const brands = metadata.brands.map((entry) => entry.brand);
    assert.ok(brands.includes('Google Chrome'), 'a real Chrome reports itself');
    assert.ok(brands.includes('Chromium'));
    assert.equal(metadata.brands.every((entry) => entry.brand === 'Not;A=Brand'
        || entry.version === '150'), true, 'every brand agrees with the UA string');
    assert.equal(metadata.fullVersionList.find((entry) => entry.brand === 'Google Chrome').version,
        '150.0.7871.129');
    assert.equal(metadata.mobile, false);
    for (const key of ['fullVersion', 'uaFullVersion', 'platform', 'platformVersion',
        'architecture', 'model', 'bitness', 'wow64']) {
        assert.equal(Object.hasOwn(metadata, key), false, key);
    }
});

test('browser partitions are stable per profile and isolated across profiles', () => {
    const first = normalizeBrowserProfileScope('11111111-1111-4111-8111-111111111111');
    const same = normalizeBrowserProfileScope('11111111-1111-4111-8111-111111111111');
    const second = normalizeBrowserProfileScope('22222222-2222-4222-8222-222222222222');
    assert.equal(first, same);
    assert.notEqual(first, second);
    assert.match(first, /^[a-f0-9]{32}$/);
    assert.notEqual(persistentPanelPartition(first), persistentPanelPartition(second));
    assert.notEqual(externalBrowserPartition(first), externalBrowserPartition(second));
    assert.notEqual(
        incognitoPanelPartition(first, 'epoch-token-a'),
        incognitoPanelPartition(first, 'epoch-token-b')
    );
    assert.notEqual(
        incognitoExternalBrowserPartition(first, 'epoch-token-a'),
        incognitoExternalBrowserPartition(first, 'epoch-token-b')
    );
    assert.notEqual(
        incognitoExternalBrowserPartition(first, 'epoch-token-a'),
        incognitoPanelPartition(first, 'epoch-token-a'),
        'panel and desktop incognito jars never meet'
    );
    assert.equal(normalizeBrowserProfileScope('bad'), null);
});

test('the last incognito lease retires its epoch before asynchronous cleanup', async () => {
    let serial = 0;
    let finishCleanup;
    const pool = createEphemeralPartitionPool({
        createPartition: (scope) => `${scope}-epoch-${++serial}`,
        prepare: (partition) => ({ partition }),
        clear: () => new Promise((resolve) => { finishCleanup = resolve; })
    });
    const first = pool.acquire('profile-a');
    const overlapping = pool.acquire('profile-a');
    assert.equal(first.partition, overlapping.partition);
    assert.equal(pool.current('profile-a').count, 2);
    assert.equal(pool.release(first).retired, false);
    const retired = pool.release(overlapping);
    assert.equal(retired.retired, true);
    assert.equal(pool.current('profile-a'), null);
    const next = pool.acquire('profile-a');
    assert.notEqual(next.partition, first.partition);
    await Promise.resolve();
    finishCleanup();
    await retired.cleanup;
    assert.equal(pool.current('profile-a').partition, next.partition);
});

test('the passkey account menu is bounded, filtered, and routes the chosen credential', () => {
    const chosen = [];
    const template = buildWebAuthnAccountMenuTemplate({
        relyingPartyId: 'google.com',
        accounts: [
            { credentialId: 'cred-a', name: 'alex@example.com', displayName: 'Alex' },
            { credentialId: 'cred-b', name: 'x'.repeat(300) },
            { credentialId: 'cred-c', name: 'Line one\n\tLine two\u0000' },
            { credentialId: '', name: 'no-credential' },
            { name: 'also-no-credential' }
        ]
    }, (id) => chosen.push(id));

    // Heading and separator, then only the accounts that can be chosen.
    assert.equal(template[0].enabled, false);
    assert.equal(template[0].label, 'Sign in to google.com as…');
    assert.equal(template[1].type, 'separator');
    assert.equal(template.length, 5);
    assert.equal(template[2].label, 'Alex (alex@example.com)');
    // Page-controlled text is clipped, and no descriptor carries a role.
    assert.ok(template[3].label.length <= 80);
    assert.equal(template[4].label, 'Line one Line two');
    assert.equal(template.some((item) => 'role' in item), false);

    template[2].click();
    template[3].click();
    template[4].click();
    assert.deepEqual(chosen, ['cred-a', 'cred-b', 'cred-c']);

    // No usable accounts leaves just the heading rows — the caller declines.
    assert.equal(buildWebAuthnAccountMenuTemplate({ accounts: [] }, () => {}).length, 2);
});

test('the Touch ID authenticator is configured only where it can function', () => {
    const calls = [];
    const app = { configureWebAuthn: (options) => calls.push(options) };

    // Not macOS, no API, or no entitlement group: inert.
    assert.equal(configureWebAuthnPlatformAuthenticator(app, {
        platform: 'win32', keychainAccessGroup: 'T.com.grid.app.webauthn'
    }), false);
    assert.equal(configureWebAuthnPlatformAuthenticator({}, {
        platform: 'darwin', keychainAccessGroup: 'T.com.grid.app.webauthn'
    }), false);
    assert.equal(configureWebAuthnPlatformAuthenticator(app, {
        platform: 'darwin', keychainAccessGroup: '   '
    }), false);
    assert.equal(calls.length, 0);

    // macOS with a group from the signing environment: configured, trimmed.
    assert.equal(configureWebAuthnPlatformAuthenticator(app, {
        platform: 'darwin', keychainAccessGroup: ' T.com.grid.app.webauthn '
    }), true);
    assert.equal(calls[0].touchID.keychainAccessGroup, 'T.com.grid.app.webauthn');
    assert.ok(calls[0].touchID.promptReason.includes('$1'));

    // A refusing runtime is reported, not thrown.
    assert.equal(configureWebAuthnPlatformAuthenticator({
        configureWebAuthn() { throw new Error('unsigned build'); }
    }, { platform: 'darwin', keychainAccessGroup: 'T.g' }), false);
});

test('session hardening is memoized per partition, not globally', () => {
    const made = new Map();
    const harden = createBrowsedSessionHardener({
        fromPartition(partition) {
            if (!made.has(partition)) made.set(partition, fakeSession());
            return made.get(partition);
        }
    });

    const first = harden('persist:one', { restrictSchemes: true, blockLoopback: true });
    const second = harden('persist:two', { restrictSchemes: true, blockLoopback: true });

    // The predecessor used a single module-level boolean, which would leave
    // whichever partition was hardened second with zero handlers.
    for (const [label, ses] of [['first', first], ['second', second]]) {
        assert.equal(ses.calls.permissionRequest, 1, label);
        assert.equal(ses.calls.permissionCheck, 1, label);
        assert.equal(ses.calls.device, 1, label);
        assert.equal(ses.calls.displayMedia, 1, label);
        assert.equal(ses.calls.before, 1, label);
    }

    // Re-hardening the same partition is a no-op rather than a second install.
    harden('persist:one', { restrictSchemes: true });
    assert.equal(first.calls.permissionRequest, 1);
    assert.equal(first, harden('persist:one'));
});

test('session policy knobs match what each browsed surface needs', async () => {
    const made = new Map();
    const mediaPrompts = [];
    const displayPrompts = [];
    const harden = createBrowsedSessionHardener({
        fromPartition(partition) {
            if (!made.has(partition)) made.set(partition, fakeSession());
            return made.get(partition);
        },
        async requestMediaPermission(request) {
            mediaPrompts.push(request);
            return request.origin !== 'https://blocked.example';
        },
        async requestDisplayMedia(request) {
            displayPrompts.push(request);
            return { video: { id: 'screen:1:0', name: 'Screen 1' } };
        }
    });

    // The pop-out keeps fullscreen and downloads, and does not filter requests
    // (its content view runs Chromium's PDF plugin, and browsing a local dev
    // server through it is supported).
    const popout = harden('persist:popout', {
        allowFullscreen: true, allowMicrophone: true, allowCamera: true,
        allowDisplayCapture: true,
        blockLoopback: false, denyDownloads: false, restrictSchemes: false
    });
    assert.equal(popout.listeners.has('will-download'), false);
    assert.equal(popout.calls.before, 0);
    let granted = null;
    popout.permission(null, 'fullscreen', (value) => { granted = value; });
    assert.equal(granted, true);
    popout.permission(
        null,
        'media',
        (value) => { granted = value; },
        { mediaTypes: [], requestingUrl: 'https://calls.example/room' }
    );
    assert.equal(granted, true,
        'Electron 43 display-media preflight reaches the picker instead of being denied');
    assert.equal(mediaPrompts.length, 0,
        'display-media preflight never grants or prompts for camera/microphone');
    popout.permission(
        { getURL: () => 'https://calls.example/room' },
        'media',
        (value) => { granted = value; },
        { mediaTypes: ['audio'], requestingUrl: 'https://calls.example/room' }
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(granted, true);
    assert.equal(mediaPrompts.length, 1);
    granted = null;
    popout.permission(
        null,
        'media',
        (value) => { granted = value; },
        { mediaTypes: ['audio'], requestingUrl: 'https://calls.example/another-room' }
    );
    assert.equal(granted, true, 'an allowed origin does not prompt again this session');
    assert.equal(mediaPrompts.length, 1);
    assert.equal(mediaPrompts[0].origin, 'https://calls.example');
    assert.deepEqual(mediaPrompts[0].mediaTypes, ['audio']);
    assert.equal(
        popout.check(null, 'media', 'https://calls.example', { mediaType: 'audio' }),
        true,
        'the allowed origin can keep using its microphone in this session'
    );
    assert.equal(
        popout.check(null, 'media', 'https://other.example', { mediaType: 'audio' }),
        false,
        'a grant never crosses origins'
    );
    // Camera gets its own grant. Once audio and video are both granted, a mixed
    // call request proceeds without a third prompt.
    popout.permission(
        null,
        'media',
        (value) => { granted = value; },
        { mediaTypes: ['video'], requestingUrl: 'https://calls.example/room' }
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(granted, true);
    assert.equal(mediaPrompts.length, 2);
    assert.deepEqual(mediaPrompts[1].mediaTypes, ['video']);
    assert.equal(
        popout.check(null, 'media', 'https://calls.example', { mediaType: 'video' }),
        true
    );
    popout.permission(
        null,
        'media',
        (value) => { granted = value; },
        { mediaTypes: ['audio', 'video'], requestingUrl: 'https://calls.example/room' }
    );
    assert.equal(granted, true);
    assert.equal(mediaPrompts.length, 2);

    // A fresh origin requesting both devices gets one combined local decision.
    popout.permission(
        null,
        'media',
        (value) => { granted = value; },
        { mediaTypes: ['audio', 'video'], requestingUrl: 'https://meeting.example/room' }
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(granted, true);
    assert.deepEqual(mediaPrompts.at(-1).mediaTypes, ['audio', 'video']);

    // Missing and unknown media requests fail closed. The exact empty array is
    // reserved for Electron 43's display-media preflight above.
    for (const mediaTypes of [undefined, ['audio', 'speaker']]) {
        granted = null;
        popout.permission(
            null,
            'media',
            (value) => { granted = value; },
            { mediaTypes, requestingUrl: 'https://calls.example/room' }
        );
        assert.equal(granted, false, JSON.stringify(mediaTypes));
    }
    assert.equal(mediaPrompts.length, 3);

    // Display capture is a separate, gesture-bound source picker.
    let displayStreams = null;
    popout.display({
        securityOrigin: 'https://calls.example',
        userGesture: false,
        videoRequested: true,
        audioRequested: true
    }, (value) => { displayStreams = value; });
    assert.deepEqual(displayStreams, {}, 'a script-only display request never opens the picker');
    popout.display({
        securityOrigin: 'https://calls.example',
        userGesture: true,
        videoRequested: true,
        audioRequested: true
    }, (value) => { displayStreams = value; });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(displayStreams, { video: { id: 'screen:1:0', name: 'Screen 1' } });
    assert.equal(displayPrompts.length, 1);
    assert.equal(popout.displayOptions.useSystemPicker, false,
        'the experimental macOS picker would bypass Grid’s handler entirely');

    const deniedMicrophone = harden('persist:denied-microphone', { allowMicrophone: true });
    deniedMicrophone.permission(
        null,
        'media',
        (value) => { granted = value; },
        { mediaTypes: ['audio'], requestingUrl: 'https://blocked.example/call' }
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(granted, false);
    assert.equal(mediaPrompts.length, 4);
    deniedMicrophone.permission(
        null,
        'media',
        (value) => { granted = value; },
        { mediaTypes: ['audio'], requestingUrl: 'https://blocked.example/retry' }
    );
    assert.equal(granted, false, 'a blocked site cannot spam native permission dialogs');
    assert.equal(mediaPrompts.length, 4);

    // Every knob is independent, so a surface that refuses fullscreen still gets
    // the rest of the hardening. (The real panel now GRANTS fullscreen and
    // contains it to the embedder window instead — refusing it left the page's
    // requestFullscreen() promise permanently unsettled rather than declined.
    // This case exercises the knob, not the panel's current policy.)
    const panel = harden('panel', {
        allowFullscreen: false, blockLoopback: true, denyDownloads: true, restrictSchemes: true
    });
    assert.equal(panel.listeners.has('will-download'), true);
    panel.permission(null, 'fullscreen', (value) => { granted = value; });
    assert.equal(granted, false);
    panel.permission(null, 'pointerLock', (value) => { granted = value; });
    assert.equal(granted, true);
    panel.permission(
        null,
        'media',
        (value) => { granted = value; },
        { mediaTypes: [], requestingUrl: 'https://calls.example/room' }
    );
    assert.equal(granted, false,
        'a surface without display capture still denies Electron’s empty-media preflight');
    for (const permission of ['geolocation', 'notifications', 'media', 'display-capture', 'midi']) {
        panel.permission(null, permission, (value) => { granted = value; });
        assert.equal(granted, false, permission);
        assert.equal(panel.check(null, permission), false, permission);
    }
    assert.equal(panel.device(), false);

    // Devices, screen capture and non-network schemes are all refused.
    let denied = null;
    panel.display(null, (result) => { denied = result; });
    assert.deepEqual(denied, {});

    const filter = panel.webRequest.handler;
    const decide = (url) => {
        let out;
        filter({ url }, (result) => { out = result; });
        return out;
    };
    assert.deepEqual(decide('https://example.com/x'), {});
    assert.deepEqual(decide('wss://example.com/socket'), {}, 'ordinary sites need WebSockets');
    assert.deepEqual(decide('ws://localhost:312/'), { cancel: true }, "Grid's own router");
    assert.deepEqual(decide('http://127.0.0.1:312/api/storage/list'), { cancel: true });
    assert.deepEqual(decide('file:///etc/passwd'), { cancel: true });
    assert.deepEqual(decide('not a url'), { cancel: true });
});

test('the popup brake limits the rate, not just the count', () => {
    let clock = 0;
    const now = () => clock;
    const options = { burst: 3, refillMs: 1500, now };
    const page = {};

    // A synchronous window.open() loop gets the burst and nothing more.
    assert.deepEqual(
        [1, 2, 3, 4, 5].map(() => takePopupToken(page, options)),
        [true, true, true, false, false]
    );

    // Slots come back with time, one per interval, and never above the burst.
    clock += 1500;
    assert.equal(takePopupToken(page, options), true);
    assert.equal(takePopupToken(page, options), false);
    clock += 10_000;
    assert.deepEqual(
        [1, 2, 3, 4].map(() => takePopupToken(page, options)),
        [true, true, true, false],
        'idle time does not bank unlimited popups'
    );

    // Each page gets its own bucket.
    assert.equal(takePopupToken({}, options), true);

    // Only dispositions that mean a visible window are materialized.
    for (const disposition of [undefined, 'new-window', 'foreground-tab', 'background-tab']) {
        assert.equal(isMaterialPopupDisposition(disposition), true, String(disposition));
    }
    for (const disposition of ['save-to-disk', 'other']) {
        assert.equal(isMaterialPopupDisposition(disposition), false, disposition);
    }
});

function makeRegistry(options = {}) {
    let counter = 0;
    let clock = 1000;
    const registry = createSurfaceRegistry({
        createToken: () => `tok${String(++counter).padStart(16, '0')}`,
        now: () => clock,
        ...options
    });
    return { registry, tick: (ms) => { clock += ms; } };
}

test('a surface token survives every re-attach a placed panel causes', () => {
    const { registry } = makeRegistry();
    const owner = { window: 'a' };
    const surface = registry.mint(owner, 0, 'https://example.com/');
    assert.ok(surface.surfaceId);

    // Placing and retracting a window re-parents its element, and each
    // re-parent destroys the guest and re-fires will-attach-webview. One panel
    // was measured producing nine attach events across three cycles, so the
    // token must resolve every time or the panel blanks on first placement.
    for (let attach = 1; attach <= 9; attach++) {
        assert.equal(registry.resolveAttach(surface.token, owner), surface, `attach ${attach}`);
    }
    assert.equal(surface.attachCount, 9);

    // But only for its own window, and never after release.
    assert.equal(registry.resolveAttach(surface.token, { window: 'b' }), null);
    assert.equal(registry.resolveAttach('tok0000000000000000', owner), null);
    registry.release(surface.surfaceId);
    assert.equal(registry.resolveAttach(surface.token, owner), null);
});

test('surface authorization checks window, panel and renderer generation', () => {
    const { registry } = makeRegistry();
    const owner = { window: 'a' };
    const other = { window: 'b' };
    const mine = registry.mint(owner, 3);

    assert.equal(registry.authorize(mine.surfaceId, owner, 3), mine);
    assert.equal(registry.authorize(mine.surfaceId, other, 3), null, 'foreign window');
    assert.equal(registry.authorize(mine.surfaceId, owner, 4), null, 'stale generation');
    assert.equal(registry.authorize('s1', owner, 3), null, 'unknown surface');

    // Every surface in a window shares an owner and a generation, so the id is
    // the only thing separating one panel from another to a caller that
    // already passed the window check. It must not be guessable, and it must
    // not be the partition token — a module holding its own id could otherwise
    // build partition="grid-surface-<id>" and attach a guest of its own to the
    // signed-in panel session.
    assert.notEqual(mine.surfaceId, mine.token);
    assert.match(mine.surfaceId, /^tok0*\d+$/, 'minted from the token generator, not a counter');
    assert.equal(registry.resolveAttach(mine.surfaceId, owner), null,
        'a surface id must never resolve as an attach token');

    // A renderer reload bumps the generation and orphans everything the old
    // one held; the current generation survives.
    const fresh = registry.mint(owner, 4);
    assert.deepEqual(registry.releaseGeneration(owner, 4).map((r) => r.surfaceId), [mine.surfaceId]);
    assert.equal(registry.authorize(fresh.surfaceId, owner, 4), fresh);

    registry.mint(other, 0);
    assert.equal(registry.releaseOwner(other).length, 1);
    assert.equal(registry.size, 1);
});

test('the registry enumerates live records for whole-jar operations', () => {
    const { registry } = makeRegistry();
    const first = registry.mint('window-a', 1);
    const second = registry.mint('window-b', 1);
    assert.deepEqual(
        registry.all().map((record) => record.surfaceId).sort(),
        [first.surfaceId, second.surfaceId].sort()
    );
    // A copy: releasing while walking the snapshot must be safe, and the
    // released record no longer appears on the next ask.
    for (const record of registry.all()) registry.release(record.surfaceId);
    assert.deepEqual(registry.all(), []);
});

test('surface caps are enforced per window and globally', () => {
    const { registry } = makeRegistry({ maxGlobal: 3, maxPerOwner: 2 });
    const a = { window: 'a' };
    const b = { window: 'b' };
    assert.ok(registry.mint(a, 0));
    assert.ok(registry.mint(a, 0));
    assert.equal(registry.mint(a, 0), null, 'per-window cap');
    assert.ok(registry.mint(b, 0));
    assert.equal(registry.mint(b, 0), null, 'global cap');
    assert.equal(registry.size, 3);
});

test('a detached surface is reaped only after it fails to come back', () => {
    const { registry, tick } = makeRegistry({ graceMs: 15_000 });
    const owner = { window: 'a' };
    const surface = registry.mint(owner, 0);

    // A place/retract detach lasts milliseconds, not seconds.
    registry.markDetached(surface);
    tick(200);
    assert.deepEqual(registry.sweepExpired(), []);
    assert.equal(registry.resolveAttach(surface.token, owner), surface, 're-attached in time');
    assert.equal(surface.detachedAt, null);

    tick(60_000);
    assert.deepEqual(registry.sweepExpired(), [], 'an attached surface never expires');

    registry.markDetached(surface);
    tick(15_001);
    assert.deepEqual(registry.sweepExpired().map((r) => r.surfaceId), [surface.surfaceId]);
    assert.equal(registry.size, 0);
});

test('panel history is kept by Grid, because the guest loses its own on placement', () => {
    const { registry } = makeRegistry();
    const record = registry.mint({ window: 'a' }, 0, 'https://start.example/');
    assert.deepEqual(record.history, ['https://start.example/']);
    assert.equal(record.historyIndex, 0);

    recordHistory(record, 'https://second.example/');
    recordHistory(record, 'https://third.example/');
    assert.equal(record.historyIndex, 2);

    // Re-parenting a placed window destroys the guest; its replacement reloads
    // the URL it was already showing. That is a re-attach, not a new visit.
    recordHistory(record, 'https://third.example/');
    assert.equal(record.history.length, 3, 'no duplicate entry for a re-attach');

    // Walking back is Grid driving the guest, so it must not append either.
    record.replayingHistory = true;
    record.historyIndex = 1;
    recordHistory(record, 'https://second.example/');
    assert.equal(record.history.length, 3);
    assert.equal(record.historyIndex, 1);
    assert.equal(record.replayingHistory, false, 'the flag is one-shot');

    // Navigating from the middle truncates what was ahead, as a browser does.
    recordHistory(record, 'https://branch.example/');
    assert.deepEqual(record.history, [
        'https://start.example/', 'https://second.example/', 'https://branch.example/'
    ]);
    assert.equal(record.historyIndex, 2);

    // about:blank is the sentinel a guest starts on, never a visit.
    recordHistory(record, 'about:blank');
    assert.equal(record.history.length, 3);

    // Bounded, and the index follows the shift.
    for (let i = 0; i < 60; i++) recordHistory(record, `https://n${i}.example/`);
    assert.equal(record.history.length, 50);
    assert.equal(record.historyIndex, 49);
    assert.equal(record.history.at(-1), 'https://n59.example/');
});

test('only Grid chords are taken from a focused guest, and only as a whole key', () => {
    const key = (over = {}) => ({
        type: 'keyDown', key: 'm', code: 'KeyM',
        control: false, meta: false, shift: false, alt: false, isAutoRepeat: false,
        ...over
    });

    // Escape is the way out, and it is not conditional on any modifier.
    assert.equal(classifyPanelKey(key({ key: 'Escape', code: 'Escape' })), 'release');

    // A bare binding is the PAGE's key. Forwarding it would open the Space Map
    // while someone types "m" into a search box.
    assert.equal(classifyPanelKey(key()), null);
    assert.equal(classifyPanelKey(key({ control: true })), null, 'ctrl alone is not the chord');
    assert.equal(classifyPanelKey(key({ shift: true })), null, 'shift alone is not the chord');

    // The chord, on either platform's modifier.
    assert.equal(classifyPanelKey(key({ control: true, shift: true })), 'forward');
    assert.equal(classifyPanelKey(key({ meta: true, shift: true })), 'forward');
    // Alt is somebody else's chord.
    assert.equal(classifyPanelKey(key({ control: true, shift: true, alt: true })), null);

    // Auto-repeat is dropped for chords: nine of the ten toggle handlers do not
    // guard against key repeat, so a held chord would flap a window open/closed.
    assert.equal(classifyPanelKey(key({ control: true, shift: true, isAutoRepeat: true })), null);
    // ...but Escape keeps its behaviour, being idempotent.
    assert.equal(
        classifyPanelKey(key({ key: 'Escape', code: 'Escape', isAutoRepeat: true })), 'release');

    // Only keyDown, and only a real input object.
    assert.equal(classifyPanelKey(key({ type: 'keyUp', control: true, shift: true })), null);
    assert.equal(classifyPanelKey(null), null);
    assert.equal(classifyPanelKey({}), null);

    // The forwarded set is exactly Grid's window toggles.
    for (const code of ['Backquote', 'KeyM', 'KeyO', 'KeyI', 'KeyC', 'KeyF', 'KeyP', 'KeyN', 'KeyH', 'KeyB']) {
        assert.equal(isForwardedPanelKeyCode(code), true, code);
        assert.equal(classifyPanelKey(key({ code, control: true, shift: true })), 'forward', code);
    }
    // Held movement is excluded: a forwarded keydown for a movement code with no
    // matching keyup would leave the avatar walking forever, and there is no
    // meaningful discrete "press" of a held action.
    for (const code of ['KeyW', 'KeyA', 'KeyS', 'KeyD', 'Space', 'KeyZ', 'ShiftLeft', 'KeyQ', 'KeyE']) {
        assert.equal(isForwardedPanelKeyCode(code), false, code);
        assert.equal(classifyPanelKey(key({ code, control: true, shift: true })), null, code);
    }
    // World editing is excluded: every one is a live in-page shortcut, and they
    // edit a world the panel user is not looking at.
    for (const code of ['KeyZ', 'KeyY', 'KeyD']) {
        assert.equal(classifyPanelKey(key({ code, control: true, shift: true })), null, code);
    }
});

test('guest preferences and attach params are forced, not merely defaulted', () => {
    // The renderer writes the token into the `partition` attribute because it
    // is the only forwarded value that survives navigation and re-parent; main
    // then rewrites the real session. Verified on Electron 28, re-verified on
    // Electron 43 / Chromium 150.
    const attribute = surfacePartitionAttribute('tok0000000000000001');
    assert.equal(attribute, 'grid-surface-tok0000000000000001');
    assert.equal(parseSurfaceToken(attribute), 'tok0000000000000001');
    for (const hostile of [
        'persist:grid-external-browser',  // the pop-out's jar
        'grid-surface-',                  // empty token
        'grid-surface-../../etc',         // outside the alphabet
        'grid-surface-short',             // too short to be unguessable
        'persist:grid-surface-tok0000000000000001',
        '', null, undefined, 42
    ]) {
        assert.equal(parseSurfaceToken(hostile), null, String(hostile));
    }

    const prefs = guestWebPreferences('persist:grid-panel');
    assert.equal(prefs.partition, 'persist:grid-panel');
    assert.equal(prefs.preload, undefined);
    for (const off of ['nodeIntegration', 'nodeIntegrationInSubFrames', 'allowRunningInsecureContent',
        'plugins', 'webviewTag']) {
        assert.equal(prefs[off], false, off);
    }
    for (const on of ['sandbox', 'contextIsolation', 'webSecurity', 'javascript']) {
        assert.equal(prefs[on], true, on);
    }

    const params = {
        src: 'https://example.com/', partition: 'grid-surface-x', useragent: 'ok',
        preload: 'file:///evil.js', nodeintegration: 'on', nodeintegrationinsubframes: 'on',
        disablewebsecurity: 'on', webpreferences: 'nodeIntegration=1', allowpopups: 'on',
        enableblinkfeatures: 'x', disableblinkfeatures: 'y', blinkfeatures: 'z', plugins: 'on'
    };
    scrubAttachParams(params);
    assert.deepEqual(Object.keys(params).sort(), ['partition', 'src', 'useragent']);
});

function openSocket(port, headers) {
    return new Promise((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers });
        const settle = (outcome) => { try { ws.close(); } catch { /* already gone */ } resolve(outcome); };
        ws.on('open', () => settle('open'));
        ws.on('error', () => settle('rejected'));
        setTimeout(() => settle('timeout'), 4000).unref?.();
    });
}

// Raw http.request, deliberately: node's fetch() silently rewrites the Host
// header, which makes every rebinding assertion below pass for the wrong reason.
function request(port, headers, requestPath = '/api/storage/list') {
    return new Promise((resolve, reject) => {
        const req = http.request(
            { host: '127.0.0.1', port, path: requestPath, headers },
            (res) => {
                res.resume();
                res.on('end', () => resolve({ status: res.statusCode, headers: res.headers }));
            }
        );
        req.on('error', reject);
        req.end();
    });
}

test('the backend accepts renderer sockets only, and refuses a rebound Host', async (t) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-browser-guards-'));
    const started = await startServer(4400, dataDir, null);
    t.after(async () => {
        await new Promise((resolve) => started.wss.close(resolve));
        await new Promise((resolve) => started.server.close(resolve));
        await fs.rm(dataDir, { recursive: true, force: true });
    });
    const { port } = started;

    // Native local tools (the smoke suite, scripts) send no Origin.
    assert.equal(await openSocket(port, {}), 'open');
    // Grid's own renderer, in both the packaged and the Vite dev shape.
    assert.equal(await openSocket(port, { Origin: `http://localhost:${port}` }), 'open');
    assert.equal(await openSocket(port, { Origin: 'http://localhost:5173' }), 'open');

    // A page from anywhere else must not upgrade: this socket receives the
    // room roster and is fanned out to every client and into the LAN mesh.
    assert.equal(await openSocket(port, { Origin: 'https://evil.example' }), 'rejected');
    assert.equal(await openSocket(port, { Origin: 'http://192.168.1.50:312' }), 'rejected');
    assert.equal(await openSocket(port, { Origin: `http://evil.test:${port}` }), 'rejected');

    // Mesh links carry a header no browser can set and keep their own path.
    assert.equal(
        await openSocket(port, { 'x-grid-p2p': 'true', Origin: 'https://evil.example' }),
        'open'
    );

    // A browser omits Origin on same-origin GETs, so a page on a rebound
    // hostname reaches the storage guard looking exactly like a local tool.
    // The Host header is what still carries the attacker's name.
    assert.equal(
        (await request(port, { Host: `evil.test:${port}`, 'Sec-Fetch-Site': 'same-origin' })).status,
        403
    );
    assert.equal((await request(port, { Host: `127.0.0.1:${port}` })).status, 200);
    const renderer = await request(port, {
        Host: `localhost:${port}`, Origin: `http://localhost:${port}`
    });
    assert.equal(renderer.status, 200);

    assert.equal(renderer.headers['x-content-type-options'], 'nosniff');
    // 'self', not 'none': the PDF plugin fallback frames a blob: URL created by
    // the Grid document, and a blob: document inherits its creator's CSP.
    assert.equal(renderer.headers['content-security-policy'], "frame-ancestors 'self'");
});

const menuIds = (template) => template.filter((item) => !item.separator).map((item) => item.id);
const menuItem = (template, id) => template.find((item) => item.id === id);
const PANEL_SURFACE = {
    kind: 'panel', canGoBack: false, canGoForward: false, canPopOut: true, allowDownloads: true
};

test('the guest context menu offers a link group only for a URL a guest may open', () => {
    // params.linkURL is whatever the page put in an href. The same filter that
    // governs guest navigation governs what the menu will act on, so a link the
    // guest could never follow produces no items rather than dead ones.
    for (const linkURL of [
        'javascript:alert(1)',
        'file:///etc/passwd',
        'data:text/html,<b>x',
        'http://localhost:312/api/storage/list',
        'http://127.0.0.1:8080/',
        '',
        undefined
    ]) {
        const template = buildGuestMenuTemplate({ linkURL }, PANEL_SURFACE);
        assert.equal(menuItem(template, GUEST_MENU_ITEM.OPEN_LINK), undefined, String(linkURL));
        assert.equal(menuItem(template, GUEST_MENU_ITEM.COPY_LINK), undefined, String(linkURL));
    }

    // The URL on the descriptor is the NORMALIZED one, because that is what gets
    // written to the clipboard and handed to the window opener.
    const template = buildGuestMenuTemplate({ linkURL: 'example.com/x' }, PANEL_SURFACE);
    assert.equal(menuItem(template, GUEST_MENU_ITEM.OPEN_LINK).url, 'https://example.com/x');
    assert.equal(menuItem(template, GUEST_MENU_ITEM.OPEN_LINK).label, 'Open link in new tab');
    assert.equal(
        menuItem(template, GUEST_MENU_ITEM.OPEN_LINK_WINDOW).label,
        'Open link in new browser window'
    );
    assert.equal(menuItem(template, GUEST_MENU_ITEM.COPY_LINK).url, 'https://example.com/x');
    // A tab stays inside the existing panel; page content still cannot mint
    // another placeable panel in the user's world.
    assert.equal(menuIds(template).some((id) => /panel/.test(id)), false);
});

test('a shared guest opens links as tabs without escaping its temporary session', () => {
    const surface = {
        ...PANEL_SURFACE,
        canPopOut: false,
        allowDownloads: false,
        allowOpen: true
    };
    const template = buildGuestMenuTemplate({
        linkURL: 'https://example.com/account',
        mediaType: 'image',
        hasImageContents: true,
        srcURL: 'https://example.com/private.png'
    }, surface);
    assert.equal(menuItem(template, GUEST_MENU_ITEM.OPEN_LINK).label, 'Open link in new tab');
    assert.equal(menuItem(template, GUEST_MENU_ITEM.OPEN_IMAGE).label, 'Open image in new tab');
    assert.equal(
        menuItem(template, GUEST_MENU_ITEM.OPEN_LINK_WINDOW).label,
        'Open link in new browser window'
    );
    assert.equal(
        menuItem(template, GUEST_MENU_ITEM.OPEN_IMAGE_WINDOW).label,
        'Open image in new browser window'
    );
    assert.equal(menuItem(template, GUEST_MENU_ITEM.POP_OUT), undefined);
    assert.equal(menuItem(template, GUEST_MENU_ITEM.SAVE_IMAGE), undefined);
    assert.notEqual(menuItem(template, GUEST_MENU_ITEM.COPY_LINK), undefined);
    assert.notEqual(menuItem(template, GUEST_MENU_ITEM.COPY_IMAGE_ADDRESS), undefined);
});

test('the image group needs a real image, and Save obeys the download policy', () => {
    const image = { mediaType: 'image', hasImageContents: true, srcURL: 'https://cdn.example/a.png' };
    const shown = buildGuestMenuTemplate(image, PANEL_SURFACE);
    assert.equal(menuItem(shown, GUEST_MENU_ITEM.OPEN_IMAGE).url, 'https://cdn.example/a.png');
    assert.equal(
        menuItem(shown, GUEST_MENU_ITEM.OPEN_IMAGE_WINDOW).url,
        'https://cdn.example/a.png'
    );
    assert.equal(menuItem(shown, GUEST_MENU_ITEM.COPY_IMAGE_ADDRESS).url, 'https://cdn.example/a.png');
    assert.equal(menuItem(shown, GUEST_MENU_ITEM.SAVE_IMAGE).url, 'https://cdn.example/a.png');

    // A surface that does not take downloads offers no way to start one.
    const noDownloads = buildGuestMenuTemplate(image, { ...PANEL_SURFACE, allowDownloads: false });
    assert.equal(menuItem(noDownloads, GUEST_MENU_ITEM.SAVE_IMAGE), undefined);
    assert.notEqual(menuItem(noDownloads, GUEST_MENU_ITEM.COPY_IMAGE_ADDRESS), undefined);

    for (const params of [
        { mediaType: 'image', hasImageContents: false, srcURL: 'https://cdn.example/a.png' },
        { mediaType: 'video', hasImageContents: true, srcURL: 'https://cdn.example/a.mp4' },
        { mediaType: 'image', hasImageContents: true, srcURL: 'data:image/gif;base64,AA' },
        { mediaType: 'none' }
    ]) {
        const template = buildGuestMenuTemplate(params, PANEL_SURFACE);
        assert.equal(menuItem(template, GUEST_MENU_ITEM.OPEN_IMAGE), undefined, JSON.stringify(params));
    }
});

test('edit items keep a stable shape and take enablement from the renderer', () => {
    const template = buildGuestMenuTemplate({
        isEditable: false,
        editFlags: { canCopy: true, canPaste: true, canSelectAll: true, canCut: true }
    }, PANEL_SURFACE);
    // Copy needs a selection, not a text field...
    assert.equal(menuItem(template, GUEST_MENU_ITEM.COPY).enabled, true);
    // ...while paste and cut need somewhere to put it, even when the renderer
    // says it could. editFlags are documented as what the renderer BELIEVES.
    assert.equal(menuItem(template, GUEST_MENU_ITEM.PASTE).enabled, false);
    assert.equal(menuItem(template, GUEST_MENU_ITEM.CUT).enabled, false);

    const editable = buildGuestMenuTemplate({
        isEditable: true, editFlags: { canPaste: true, canCut: true, canUndo: true }
    }, PANEL_SURFACE);
    assert.equal(menuItem(editable, GUEST_MENU_ITEM.PASTE).enabled, true);
    assert.equal(menuItem(editable, GUEST_MENU_ITEM.CUT).enabled, true);
    assert.equal(menuItem(editable, GUEST_MENU_ITEM.UNDO).enabled, true);
    assert.equal(menuItem(editable, GUEST_MENU_ITEM.REDO).enabled, false);

    // Present but disabled rather than absent, so the menu does not reshuffle
    // under the cursor as the selection changes.
    const empty = buildGuestMenuTemplate({}, PANEL_SURFACE);
    for (const id of [GUEST_MENU_ITEM.UNDO, GUEST_MENU_ITEM.REDO, GUEST_MENU_ITEM.CUT,
        GUEST_MENU_ITEM.COPY, GUEST_MENU_ITEM.PASTE, GUEST_MENU_ITEM.SELECT_ALL]) {
        assert.equal(menuItem(empty, id).enabled, false, id);
    }
});

test('back and forward come from the surface, never from the page', () => {
    // A panel keeps its own history because a re-parent destroys the guest's, so
    // the menu must not be able to learn navigability from params.
    const stuck = buildGuestMenuTemplate({ linkURL: 'https://example.com/' }, PANEL_SURFACE);
    assert.equal(menuItem(stuck, GUEST_MENU_ITEM.BACK).enabled, false);
    assert.equal(menuItem(stuck, GUEST_MENU_ITEM.FORWARD).enabled, false);
    // Reload is always available.
    assert.equal(menuItem(stuck, GUEST_MENU_ITEM.RELOAD).enabled, true);

    const walkable = buildGuestMenuTemplate({}, {
        ...PANEL_SURFACE, canGoBack: true, canGoForward: true
    });
    assert.equal(menuItem(walkable, GUEST_MENU_ITEM.BACK).enabled, true);
    assert.equal(menuItem(walkable, GUEST_MENU_ITEM.FORWARD).enabled, true);
});

test('each browsed surface offers only its own handoff', () => {
    const panel = buildGuestMenuTemplate({}, PANEL_SURFACE);
    assert.notEqual(menuItem(panel, GUEST_MENU_ITEM.POP_OUT), undefined);
    assert.equal(menuItem(panel, GUEST_MENU_ITEM.POP_IN), undefined);

    const popOut = buildGuestMenuTemplate({}, {
        kind: 'window', canGoBack: false, canGoForward: false, canPopIn: true, allowDownloads: true
    });
    assert.notEqual(menuItem(popOut, GUEST_MENU_ITEM.POP_IN), undefined);
    assert.equal(menuItem(popOut, GUEST_MENU_ITEM.POP_OUT), undefined);
});

test('a desktop browser context menu offers both a tab and an explicit window', () => {
    const template = buildGuestMenuTemplate({
        linkURL: 'https://example.com/page',
        mediaType: 'image',
        hasImageContents: true,
        srcURL: 'https://example.com/image.png'
    }, {
        kind: 'window',
        canGoBack: false,
        canGoForward: false,
        canPopIn: true,
        allowDownloads: true,
        allowOpenWindow: true
    });
    assert.equal(menuItem(template, GUEST_MENU_ITEM.OPEN_LINK).label, 'Open link in new tab');
    assert.equal(
        menuItem(template, GUEST_MENU_ITEM.OPEN_LINK_WINDOW).label,
        'Open link in new browser window'
    );
    assert.equal(menuItem(template, GUEST_MENU_ITEM.OPEN_IMAGE).label, 'Open image in new tab');
    assert.equal(
        menuItem(template, GUEST_MENU_ITEM.OPEN_IMAGE_WINDOW).label,
        'Open image in new browser window'
    );
});

test('no menu descriptor ever carries a role', () => {
    // The regression this guards is severe, and every one of these looks like
    // exactly the right tool: role 'reload' reloads GRID's renderer (releasing
    // every panel surface), role 'toggleDevTools' opens DevTools on the owner
    // Grid window, and the edit roles act on getFocusedWebContents() or, on
    // macOS, the Cocoa first responder — never reliably on the guest that was
    // right-clicked.
    const permutations = [
        [{}, PANEL_SURFACE],
        [{ linkURL: 'https://example.com/' }, PANEL_SURFACE],
        [{ mediaType: 'image', hasImageContents: true, srcURL: 'https://cdn.example/a.png' }, PANEL_SURFACE],
        [{ isEditable: true, editFlags: { canPaste: true } }, PANEL_SURFACE],
        [{
            linkURL: 'https://example.com/', mediaType: 'image',
            hasImageContents: true, srcURL: 'https://cdn.example/a.png'
        }, { ...PANEL_SURFACE, canGoBack: true, canGoForward: true }],
        [{}, { kind: 'window', canPopIn: true, allowDownloads: false }]
    ];
    let inspected = 0;
    for (const [params, surface] of permutations) {
        for (const item of buildGuestMenuTemplate(params, surface)) {
            inspected++;
            assert.equal('role' in item, false, JSON.stringify(item));
            assert.equal(typeof item.click, 'undefined', 'templates carry no handlers');
            if (item.separator) continue;
            assert.equal(typeof item.id, 'string');
            assert.equal(typeof item.label, 'string');
            assert.equal(typeof item.enabled, 'boolean');
        }
    }
    assert.ok(inspected > 40, `inspected ${inspected} descriptors`);
});

test('page text can never rewrite a menu label', () => {
    // No v1 label embeds page text; this pins the helper the first one will use.
    assert.equal(menuLabelText('Save & Continue'), 'Save && Continue');
    assert.equal(menuLabelText('line one\nbreak'), 'line one break');
    // A bidi override can otherwise make a label read back to front.
    assert.equal(menuLabelText('a‮b'), 'a b');
    assert.equal(menuLabelText('ab'), 'a b');
    assert.equal(menuLabelText('   spaced   out  '), 'spaced out');
    assert.equal(menuLabelText('x'.repeat(80)).length, 40);
    assert.match(menuLabelText('x'.repeat(80)), /…$/);
    assert.equal(menuLabelText(null), '');
    assert.equal(menuLabelText(undefined), '');
});

test('a panel partition blackholes hostnames that RESOLVE to loopback', () => {
    // isLoopbackHostname is a NAME filter against an ADDRESS problem, which the
    // test above pins as a known limitation. This is the half that closes it:
    // a PAC that asks DNS instead of matching strings.
    const made = new Map();
    const harden = createBrowsedSessionHardener({
        fromPartition(partition) {
            if (!made.has(partition)) {
                const session = fakeSession();
                session.proxies = [];
                session.setProxy = (config) => {
                    session.proxies.push(config);
                    return Promise.resolve();
                };
                made.set(partition, session);
            }
            return made.get(partition);
        }
    });

    const panel = harden('panel', { blockLoopback: true, blackholeResolvedLoopback: true });
    assert.equal(panel.proxies.length, 1);
    assert.equal(panel.proxies[0].mode, 'pac_script');
    // Inline data: URL, never a fetched one. Electron treats a PAC as MANDATORY:
    // a script it cannot fetch fails CLOSED with
    // ERR_MANDATORY_PROXY_CONFIGURATION_FAILED, breaking all browsing in the
    // partition rather than degrading to DIRECT.
    assert.match(panel.proxies[0].pacScript, /^data:application\/x-ns-proxy-autoconfig;base64,/);

    // Run the actual script the way a PAC engine would, with a stub resolver.
    const script = Buffer.from(
        panel.proxies[0].pacScript.replace(/^data:[^,]+,/, ''), 'base64'
    ).toString('utf8');
    // Answers per family. `dnsResolve` is IPv4-ONLY, which is the whole reason
    // the script also consults dnsResolveEx: a name answering only with `::1`
    // returns nothing dnsResolve can express.
    const v4 = {
        'example.com': '93.184.216.34',
        '127.0.0.1.nip.io': '127.0.0.1',
        'localtest.me': '127.0.0.1',
        'zero.example': '0.0.0.0',
        'dual.example': '93.184.216.34'
    };
    const all = {
        'example.com': '93.184.216.34',
        '127.0.0.1.nip.io': '127.0.0.1',
        'localtest.me': '127.0.0.1',
        'zero.example': '0.0.0.0',
        // IPv6 loopback only — the case an IPv4-only script sends DIRECT.
        'ip6.example': '::1',
        'ip6-unspecified.example': '::',
        'mapped.example': '::ffff:127.0.0.1',
        // A public answer AND a loopback one, so every address must be checked
        // rather than only the first.
        'dual.example': '93.184.216.34;::1'
    };
    const toV6 = (ip) => {
        // Enough of an expansion for the prefixes this script uses.
        if (ip.includes('.') && !ip.includes(':')) {
            const [a, b, c, d] = ip.split('.').map(Number);
            return [0, 0, 0, 0, 0, 0, (a << 8) | b, (c << 8) | d];
        }
        if (ip.startsWith('::ffff:') && ip.includes('.')) {
            const [a, b, c, d] = ip.slice(7).split('.').map(Number);
            return [0, 0, 0, 0, 0, 0xffff, (a << 8) | b, (c << 8) | d];
        }
        const halves = ip.split('::');
        const parse = (part) => (part ? part.split(':').filter(Boolean).map((g) => parseInt(g, 16)) : []);
        const head = parse(halves[0]);
        const tail = halves.length > 1 ? parse(halves[1]) : [];
        return [...head, ...new Array(8 - head.length - tail.length).fill(0), ...tail];
    };
    const sandbox = {
        dnsResolve: (host) => v4[host] ?? null,
        dnsResolveEx: (host) => all[host] ?? null,
        isInNet: (ip, pattern, mask) => {
            if (!ip || ip.includes(':')) return false;
            const octets = (value) => value.split('.').map(Number);
            const [a, b, c, d] = octets(ip);
            const [pa, pb, pc, pd] = octets(pattern);
            const [ma, mb, mc, md] = octets(mask);
            return ((a & ma) === (pa & ma)) && ((b & mb) === (pb & mb))
                && ((c & mc) === (pc & mc)) && ((d & md) === (pd & md));
        },
        // Prefix form, matching Chromium's IPv6-capable extension.
        isInNetEx: (ip, prefix) => {
            if (!ip) return false;
            const [pattern, bitsText] = prefix.split('/');
            const bits = Number(bitsText);
            const isV4Prefix = pattern.includes('.') && !pattern.includes(':');
            if (isV4Prefix) {
                if (ip.includes(':')) return false;
                const value = (text) => text.split('.').reduce((acc, part) => (acc << 8) | Number(part), 0) >>> 0;
                const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
                return (value(ip) & mask) === (value(pattern) & mask);
            }
            const left = toV6(ip);
            const right = toV6(pattern);
            let remaining = bits;
            for (let index = 0; index < 8 && remaining > 0; index++) {
                const width = Math.min(16, remaining);
                const mask = width === 0 ? 0 : (0xffff << (16 - width)) & 0xffff;
                if ((left[index] & mask) !== (right[index] & mask)) return false;
                remaining -= width;
            }
            return true;
        }
    };
    // eslint-disable-next-line no-new-func
    const FindProxyForURL = new Function(
        'dnsResolve', 'dnsResolveEx', 'isInNet', 'isInNetEx',
        `${script}; return FindProxyForURL;`
    )(sandbox.dnsResolve, sandbox.dnsResolveEx, sandbox.isInNet, sandbox.isInNetEx);

    // A public host browses normally.
    assert.equal(FindProxyForURL('https://example.com/', 'example.com'), 'DIRECT');
    // The IPv4 cases the name filter cannot see.
    assert.equal(FindProxyForURL('http://127.0.0.1.nip.io:312/', '127.0.0.1.nip.io'), 'PROXY 0.0.0.0:1');
    assert.equal(FindProxyForURL('http://localtest.me/', 'localtest.me'), 'PROXY 0.0.0.0:1');
    assert.equal(FindProxyForURL('http://zero.example/', 'zero.example'), 'PROXY 0.0.0.0:1');
    // IPv6, which an IPv4-only script sends DIRECT. Verified against real
    // Electron 43 too: `ip6-localhost` resolves to ::1 alone on this machine and
    // was DIRECT before this and is refused after.
    assert.equal(FindProxyForURL('http://ip6.example/', 'ip6.example'), 'PROXY 0.0.0.0:1');
    assert.equal(FindProxyForURL('http://ip6-unspecified.example/', 'ip6-unspecified.example'), 'PROXY 0.0.0.0:1');
    assert.equal(FindProxyForURL('http://mapped.example/', 'mapped.example'), 'PROXY 0.0.0.0:1');
    // One public answer does not excuse a loopback one alongside it.
    assert.equal(FindProxyForURL('http://dual.example/', 'dual.example'), 'PROXY 0.0.0.0:1');
    // A name that does not resolve is left alone rather than being blackholed —
    // the load fails on its own, and guessing would break split-horizon DNS.
    assert.equal(FindProxyForURL('http://unresolvable.invalid/', 'unresolvable.invalid'), 'DIRECT');

    // The pop-out must NEVER get this: `browse window localhost:5173` reaching a
    // dev server is a supported use of it.
    const popout = harden('persist:popout', { blockLoopback: false });
    assert.deepEqual(popout.proxies, [], 'no proxy is configured for the pop-out');
});

test('the two loopback defenses cover disjoint cases, so both stay', () => {
    // Chromium's implicit proxy bypass sends LITERAL loopback DIRECT without ever
    // consulting a PAC (verified on Electron 43), so the PAC cannot replace the
    // name filter — and the name filter cannot see a rebinding host, so it cannot
    // replace the PAC.
    assert.equal(isLoopbackHostname('127.0.0.1'), true, 'the name filter catches this one');
    assert.equal(isLoopbackHostname('127.0.0.1.nip.io'), false, 'and cannot catch this one');

    const made = new Map();
    const harden = createBrowsedSessionHardener({
        fromPartition() {
            const session = fakeSession();
            session.proxies = [];
            session.setProxy = (config) => { session.proxies.push(config); return Promise.resolve(); };
            made.set('panel', session);
            return session;
        }
    });
    const panel = harden('panel', { blockLoopback: true, blackholeResolvedLoopback: true });
    // Both installed on the same partition.
    assert.equal(panel.calls.before, 1, 'the request filter is installed');
    assert.equal(panel.proxies.length, 1, 'and so is the PAC');

    // The request filter still cancels literal loopback.
    let verdict = null;
    panel.webRequest.handler({ url: 'http://127.0.0.1:312/api/storage/list' }, (result) => { verdict = result; });
    assert.deepEqual(verdict, { cancel: true });
    // And leaves ordinary web traffic alone.
    panel.webRequest.handler({ url: 'https://example.com/' }, (result) => { verdict = result; });
    assert.deepEqual(verdict, {});
});

test('the built bundle is behind the same rebound-Host guard as the API', async (t) => {
    // Every /api route already sat behind the storage guard, which left the
    // static bundle as the one thing a page on a rebound hostname could still
    // fetch: Grid's own app shell, served at an origin that is not Grid's.
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-static-guard-'));
    const staticDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-static-dist-'));
    await fs.writeFile(path.join(staticDir, 'index.html'), '<!doctype html><title>Grid</title>');
    const started = await startServer(4500, dataDir, staticDir);
    t.after(async () => {
        await new Promise((resolve) => started.wss.close(resolve));
        await new Promise((resolve) => started.server.close(resolve));
        await fs.rm(dataDir, { recursive: true, force: true });
        await fs.rm(staticDir, { recursive: true, force: true });
    });
    const { port } = started;

    // The real renderer, in both the packaged and the Vite dev shape.
    assert.equal((await request(port, { Host: `localhost:${port}` }, '/index.html')).status, 200);
    assert.equal((await request(port, { Host: `127.0.0.1:${port}` }, '/index.html')).status, 200);
    // A native local tool sends no Host at all, which HTTP/1.1 forbids for
    // browsers and which scripts cannot forge.
    assert.equal((await request(port, {}, '/index.html')).status, 200);

    // A rebound hostname gets nothing, matching the API.
    for (const host of [`evil.test:${port}`, `127.0.0.1.nip.io:${port}`, `localtest.me:${port}`]) {
        assert.equal(
            (await request(port, { Host: host }, '/index.html')).status, 403, host);
        assert.equal(
            (await request(port, { Host: host }, '/api/storage/list')).status, 403, host);
    }
});

// ---------------------------------------------------------------------------
// Page full screen contained to the panel (electron/browser-fullscreen.js)
//
// The shim is the only reason a page's full screen fills the 2D window instead
// of the whole Grid window or the display, and it runs inside arbitrary pages —
// so it is exercised here as source, in a sandbox, rather than trusted.
// ---------------------------------------------------------------------------

test('a scroll signal from a guest is parsed and bounded', () => {
    assert.deepEqual(parseGuestSignal('{"kind":"scroll","x":0,"y":1200}'),
        { kind: 'scroll', x: 0, y: 1200 });
    // Fractions round; a hostile magnitude is clamped rather than stored and later
    // handed back to a page.
    assert.deepEqual(parseGuestSignal('{"kind":"scroll","x":1.6,"y":9e99}'),
        { kind: 'scroll', x: 2, y: 2_000_000 });
    assert.deepEqual(parseGuestSignal('{"kind":"scroll","x":-40,"y":-1}'),
        { kind: 'scroll', x: 0, y: 0 });
    for (const hostile of ['{"kind":"scroll"}', '{"kind":"scroll","x":"a","y":0}',
        '{"kind":"scroll","x":null,"y":null}']) {
        assert.equal(parseGuestSignal(hostile), null, hostile);
    }
    // The two kinds do not answer for each other.
    assert.equal(parseFullscreenSignal('{"kind":"scroll","x":0,"y":10}'), null);
    assert.equal(parseGuestSignal('{"active":true}').kind, 'fullscreen');
});

test('a full-screen signal from a page is parsed as hostile input', () => {
    assert.deepEqual(parseFullscreenSignal('{"active":true}'), { active: true, gesture: false });
    assert.deepEqual(parseFullscreenSignal('{"active":false}'), { active: false, gesture: false });
    assert.deepEqual(parseFullscreenSignal('{"active":true,"gesture":true}'),
        { active: true, gesture: true });
    // Anything but a literal true is no gesture at all.
    for (const claim of ['1', '"true"', 'null', '{}']) {
        assert.deepEqual(parseFullscreenSignal(`{"active":true,"gesture":${claim}}`),
            { active: true, gesture: false }, claim);
    }
    // Extra keys are dropped rather than carried into Grid's state.
    assert.deepEqual(parseFullscreenSignal('{"active":true,"owner":"evil"}'),
        { active: true, gesture: false });
    for (const hostile of [
        null, undefined, 42, {}, '', 'true', '{"active":"yes"}', '{"active":1}',
        '{}', '[]', '[{"active":true}]', 'not json', `{"active":true,"pad":"${'x'.repeat(600)}"}`
    ]) {
        assert.equal(parseFullscreenSignal(hostile), null, String(hostile).slice(0, 40));
    }
});

// A DOM small enough to read and large enough to run the shim: prototypes for
// the properties it redefines, elements with the style/attribute surface it
// touches, and the globals it feels for.
function runShimSandbox({ activation = true } = {}) {
    // Inline style and the style ATTRIBUTE are the same storage in a real DOM,
    // which is what the shim's restore path relies on: it saves the attribute
    // before touching anything and writes it back to undo every property at
    // once. A fake that kept them apart would pass a broken restore.
    class FakeStyle {
        constructor() { this.props = new Map(); }
        setProperty(name, value, priority) { this.props.set(name, { value, priority }); }
        get(name) { return this.props.get(name)?.value; }
        priority(name) { return this.props.get(name)?.priority; }
        get cssText() {
            return [...this.props].map(([name, { value, priority }]) =>
                `${name}:${value}${priority ? ' !important' : ''}`).join(';');
        }
        set cssText(text) {
            this.props.clear();
            for (const part of String(text).split(';')) {
                const [name, ...rest] = part.split(':');
                if (!name.trim() || rest.length === 0) continue;
                const raw = rest.join(':').trim();
                const important = /!important$/.test(raw);
                this.props.set(name.trim(), {
                    value: raw.replace(/\s*!important$/, ''),
                    priority: important ? 'important' : ''
                });
            }
        }
    }
    class FakeElement {
        constructor(tagName) {
            this.tagName = String(tagName).toUpperCase();
            this.nodeType = 1;
            this.isConnected = true;
            this.style = new FakeStyle();
            this.attributes = new Map();
            this.events = [];
            this.id = '';
        }
        setAttribute(name, value) {
            if (name === 'style') { this.style.cssText = value; return; }
            this.attributes.set(name, String(value));
            if (name === FULLSCREEN_MARKER_ATTRIBUTE) this.ownerSandbox?.__marked.push(this);
        }
        getAttribute(name) {
            if (name === 'style') return this.style.props.size ? this.style.cssText : null;
            return this.attributes.has(name) ? this.attributes.get(name) : null;
        }
        removeAttribute(name) {
            if (name === 'style') { this.style.props.clear(); return; }
            this.attributes.delete(name);
        }
        matches(selector) {
            return String(selector).split(',').some((part) => part.trim().toUpperCase() === this.tagName);
        }
        dispatchEvent(event) { this.events.push(event.type); return true; }
        addEventListener() {}
    }
    class FakeDocument extends FakeElement {
        constructor() {
            super('#document');
            this.listeners = new Map();
            this.documentElement = new FakeElement('html');
            this.body = new FakeElement('body');
            this.iframes = [];
            this.realFullscreenElement = null;
        }
        addEventListener(type, handler) { this.listeners.set(type, handler); }
        getElementsByTagName() { return this.iframes; }
        dispatchEvent(event) {
            this.events.push(event.type);
            this.listeners.get(event.type)?.(event);
            return true;
        }
    }

    const document = new FakeDocument();
    const sandbox = {
        Element: FakeElement,
        Document: FakeDocument,
        MutationObserver: class { observe() {} disconnect() {} },
        Event: class { constructor(type, options = {}) { this.type = type; Object.assign(this, options); } },
        TypeError,
        Promise,
        JSON,
        navigator: { userActivation: { isActive: activation } },
        document,
        console
    };
    // The real API the shim keeps a handle on, so the converter can take a real
    // full screen back.
    let nativeExitCalls = 0;
    FakeDocument.prototype.exitFullscreen = function exitFullscreen() {
        nativeExitCalls++;
        this.realFullscreenElement = null;
        return Promise.resolve();
    };
    Object.defineProperty(FakeDocument.prototype, 'fullscreenElement', {
        configurable: true,
        get() { return this.realFullscreenElement; }
    });

    const signals = [];
    sandbox.window = sandbox;
    sandbox.top = sandbox;
    sandbox.parent = sandbox;
    sandbox.addEventListener = () => {};
    // Both scripts share the DOM and nothing else, which is the arrangement CDP
    // gives them: the shim in the page's own world, the watcher in an isolated
    // one holding the only binding.
    sandbox[FULLSCREEN_BINDING_NAME] = (payload) => signals.push(payload);
    document.querySelector = (selector) => (
        selector === `[${FULLSCREEN_MARKER_ATTRIBUTE}]`
            ? sandbox.__marked.find((element) => element.getAttribute(FULLSCREEN_MARKER_ATTRIBUTE) !== null) || null
            : null);
    sandbox.__marked = [];
    vm.createContext(sandbox);
    vm.runInContext(PANEL_FULLSCREEN_WATCHER_SOURCE, sandbox);
    vm.runInContext(PANEL_FULLSCREEN_SHIM_SOURCE, sandbox);
    return {
        sandbox,
        document,
        signals,
        element: (tag = 'div') => {
            const element = new FakeElement(tag);
            element.ownerSandbox = sandbox;
            return element;
        },
        nativeExitCalls: () => nativeExitCalls
    };
}

test('the panel full-screen shim fills the guest viewport instead of the display', async () => {
    const { sandbox, document, signals, element } = runShimSandbox();
    const target = element('div');
    target.id = 'player';
    // The page's own inline styles, which must come back exactly as they were.
    target.setAttribute('style', 'color:red;width:320px');

    const result = await sandbox.Element.prototype.requestFullscreen.call(target);
    assert.equal(result, undefined, 'resolves like the real API');

    // Viewport-filling within the guest — which IS the panel — and never a real
    // full screen, so nothing can reach the Grid window or the display.
    assert.equal(target.style.get('position'), 'fixed');
    assert.equal(target.style.priority('position'), 'important');
    for (const [name, value] of [['left', '0'], ['top', '0'], ['right', '0'], ['bottom', '0'],
        ['width', '100%'], ['height', '100%'], ['transform', 'none']]) {
        assert.equal(target.style.get(name), value, name);
        assert.equal(target.style.priority(name), 'important', name);
    }
    assert.equal(target.getAttribute('data-grid-panel-fullscreen'), '');
    assert.equal(document.realFullscreenElement, null);

    // Reported to the page exactly as the real API would.
    assert.equal(document.fullscreenElement, target);
    assert.equal(document.fullscreenEnabled, true);
    assert.ok(target.events.includes('fullscreenchange'));
    assert.ok(target.events.includes('webkitfullscreenchange'));
    // And reported to Grid, so the panel can take its chrome out of the way.
    assert.deepEqual(signals.map((s) => JSON.parse(s).active), [true]);

    await sandbox.Document.prototype.exitFullscreen.call(document);
    assert.equal(document.fullscreenElement, null);
    assert.equal(target.getAttribute('data-grid-panel-fullscreen'), null);
    // The page's own inline styles come back untouched, not merely cleared.
    assert.equal(target.style.get('position'), undefined);
    assert.equal(target.style.get('color'), 'red');
    assert.equal(target.style.get('width'), '320px');
    assert.deepEqual(signals.map((s) => JSON.parse(s).active), [true, false]);
});

test('only the isolated watcher reports full screen, and it reports the real gesture', async () => {
    const { sandbox, document, signals, element } = runShimSandbox();
    // The page's own world has no channel to Grid: the shim rings a bell in the
    // DOM and the watcher — which holds the only binding — answers.
    assert.match(PANEL_FULLSCREEN_SHIM_SOURCE, new RegExp(FULLSCREEN_CHANGE_EVENT));
    assert.equal(PANEL_FULLSCREEN_SHIM_SOURCE.includes(FULLSCREEN_BINDING_NAME), false,
        'the page-facing script never names the binding');
    assert.ok(PANEL_FULLSCREEN_WATCHER_SOURCE.includes(FULLSCREEN_BINDING_NAME));

    await sandbox.Element.prototype.requestFullscreen.call(element('div'));
    assert.deepEqual(JSON.parse(signals.at(-1)),
        { kind: 'fullscreen', active: true, gesture: true });

    // A page can still write the marker and ring the bell itself — it owns the
    // DOM. What it cannot fake is the gesture, read in the isolated world, so a
    // forged claim arrives with gesture false and Grid refuses to act on it.
    signals.length = 0;
    const forged = element('div');
    forged.setAttribute(FULLSCREEN_MARKER_ATTRIBUTE, '');
    sandbox.navigator.userActivation.isActive = false;
    document.dispatchEvent(new sandbox.Event(FULLSCREEN_CHANGE_EVENT));
    assert.deepEqual(JSON.parse(signals.at(-1)),
        { kind: 'fullscreen', active: true, gesture: false });
});

test('the shim answers every prefixed spelling of the Fullscreen API', () => {
    const { sandbox } = runShimSandbox();
    for (const name of ['requestFullscreen', 'webkitRequestFullscreen', 'webkitRequestFullScreen',
        'mozRequestFullScreen', 'msRequestFullscreen']) {
        assert.equal(typeof sandbox.Element.prototype[name], 'function', name);
    }
    for (const name of ['exitFullscreen', 'webkitExitFullscreen', 'webkitCancelFullScreen',
        'mozCancelFullScreen', 'msExitFullscreen']) {
        assert.equal(typeof sandbox.Document.prototype[name], 'function', name);
    }
    for (const name of ['fullscreenElement', 'webkitFullscreenElement',
        'webkitCurrentFullScreenElement', 'mozFullScreenElement', 'msFullscreenElement',
        'fullscreenEnabled', 'webkitFullscreenEnabled', 'mozFullScreenEnabled']) {
        assert.ok(Object.getOwnPropertyDescriptor(sandbox.Document.prototype, name)?.get, name);
    }
});

test('the shim needs a user gesture, so a page cannot cover its own panel unprompted', async () => {
    const { sandbox, document, signals, element } = runShimSandbox({ activation: false });
    const target = element('div');
    await assert.rejects(
        () => sandbox.Element.prototype.requestFullscreen.call(target),
        (error) => error instanceof sandbox.TypeError || error instanceof TypeError);
    assert.equal(document.fullscreenElement, null);
    assert.equal(target.style.get('position'), undefined);
    assert.deepEqual(signals, [], 'the panel chrome is never asked to get out of the way');
    assert.ok(target.events.includes('fullscreenerror'));
});

test("Grid's way out of full screen cannot be shadowed by the page", async () => {
    const { sandbox, document, element } = runShimSandbox();
    const hook = Object.getOwnPropertyDescriptor(sandbox, FULLSCREEN_EXIT_HOOK);
    assert.equal(typeof hook.value, 'function');
    assert.equal(hook.writable, false);
    assert.equal(hook.configurable, false);

    const target = element('div');
    await sandbox.Element.prototype.requestFullscreen.call(target);
    // A page that replaces document.exitFullscreen used to be able to make
    // Escape a no-op while covering the panel.
    sandbox.Document.prototype.exitFullscreen = () => Promise.resolve();
    assert.equal(sandbox[FULLSCREEN_EXIT_HOOK](), true);
    assert.equal(document.fullscreenElement, null);
    assert.equal(sandbox[FULLSCREEN_EXIT_HOOK](), false, 'idempotent when nothing is full screen');
});

test("Grid's exit path can leave a real full screen the converter failed to reclaim", async () => {
    // The converter takes a real full screen back within milliseconds, but if it
    // ever does not, an exit that only knew about the emulated stack would strand
    // the page over the whole Grid window with no way out.
    const { sandbox, document, element } = runShimSandbox();
    const video = element('video');
    document.realFullscreenElement = video;
    assert.equal(document.fullscreenElement, video, 'the real one is reported');

    assert.equal(sandbox[FULLSCREEN_EXIT_HOOK](), true);
    assert.equal(document.realFullscreenElement, null);
    assert.equal(document.fullscreenElement, null);

    // The same is true through the page-facing API, which Grid falls back to for
    // a guest with no shim at all.
    document.realFullscreenElement = video;
    await sandbox.Document.prototype.exitFullscreen.call(document);
    assert.equal(document.realFullscreenElement, null);
});

test('a real full screen the shim cannot intercept is converted, not left alone', async () => {
    // Blink's own media controls enter full screen from C++, so a bare
    // <video controls> button never reaches the JavaScript API.
    const { sandbox, document, signals, element, nativeExitCalls } = runShimSandbox();
    const video = element('video');
    video.id = 'vid';
    document.realFullscreenElement = video;

    const onChange = document.listeners.get('fullscreenchange');
    assert.equal(typeof onChange, 'function', 'the converter is registered');
    onChange();
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(nativeExitCalls(), 1, 'the real full screen is given back');
    assert.equal(document.realFullscreenElement, null);
    // ...and re-applied as the contained one, on the element that asked.
    assert.equal(document.fullscreenElement, video);
    assert.equal(video.style.get('height'), '100%');
    // A video keeps its own backdrop; only a plain element gets one painted.
    assert.equal(video.style.get('background-color'), undefined);
    assert.deepEqual(signals.map((s) => JSON.parse(s).active), [true]);
});

test('the surface registry has room for tabbed panels', () => {
    // Every tab is its own guest, so the caps bound tabs across a window rather
    // than panels. A panel offers 8 tabs; two full panels must fit.
    const { registry } = makeRegistry();
    const owner = { id: 'grid-window' };
    for (let i = 0; i < 16; i++) {
        assert.ok(registry.mint(owner, 1, 'https://example.com/'), `surface ${i + 1}`);
    }
    assert.equal(registry.mint(owner, 1), null, 'the per-window cap still bites');
    assert.equal(registry.countForOwner(owner), 16);
});
