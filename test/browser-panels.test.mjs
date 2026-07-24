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
import { WebSocket } from 'ws';

import { createBrowsedSessionHardener } from '../electron/browser-session.js';
import { isLoopbackHostname, sanitizeBrowserUrl, sanitizeGuestUrl } from '../electron/browser-urls.js';
import { startServer } from '../server/server.js';

process.env.GRID_DISABLE_P2P = 'true';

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

function fakeSession() {
    const calls = { permissionRequest: 0, permissionCheck: 0, device: 0, displayMedia: 0, before: 0 };
    const listeners = new Map();
    return {
        calls,
        listeners,
        setPermissionRequestHandler(fn) { calls.permissionRequest++; this.permission = fn; },
        setPermissionCheckHandler(fn) { calls.permissionCheck++; this.check = fn; },
        setDevicePermissionHandler(fn) { calls.device++; this.device = fn; },
        setDisplayMediaRequestHandler(fn) { calls.displayMedia++; this.display = fn; },
        on(event, fn) { listeners.set(event, fn); },
        webRequest: {
            onBeforeRequest(fn) { calls.before++; this.handler = fn; }
        }
    };
}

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

test('session policy knobs match what each browsed surface needs', () => {
    const made = new Map();
    const harden = createBrowsedSessionHardener({
        fromPartition(partition) {
            if (!made.has(partition)) made.set(partition, fakeSession());
            return made.get(partition);
        }
    });

    // The pop-out keeps fullscreen and downloads, and does not filter requests
    // (its content view runs Chromium's PDF plugin, and browsing a local dev
    // server through it is supported).
    const popout = harden('persist:popout', {
        allowFullscreen: true, blockLoopback: false, denyDownloads: false, restrictSchemes: false
    });
    assert.equal(popout.listeners.has('will-download'), false);
    assert.equal(popout.calls.before, 0);
    let granted = null;
    popout.permission(null, 'fullscreen', (value) => { granted = value; });
    assert.equal(granted, true);

    // The in-Grid panel shares a window with Grid's own chrome, so a page must
    // not be able to go fullscreen over it.
    const panel = harden('panel', {
        allowFullscreen: false, blockLoopback: true, denyDownloads: true, restrictSchemes: true
    });
    assert.equal(panel.listeners.has('will-download'), true);
    panel.permission(null, 'fullscreen', (value) => { granted = value; });
    assert.equal(granted, false);
    panel.permission(null, 'pointerLock', (value) => { granted = value; });
    assert.equal(granted, true);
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

function openSocket(port, headers) {
    return new Promise((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers });
        const settle = (outcome) => { try { ws.close(); } catch { /* already gone */ } resolve(outcome); };
        ws.on('open', () => settle('open'));
        ws.on('error', () => settle('rejected'));
        setTimeout(() => settle('timeout'), 4000).unref?.();
    });
}

function request(port, headers) {
    return new Promise((resolve, reject) => {
        const req = http.request(
            { host: '127.0.0.1', port, path: '/api/storage/list', headers },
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
