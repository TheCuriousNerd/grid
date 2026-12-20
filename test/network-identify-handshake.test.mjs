// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';

import { NetworkManager } from '../src/modules/core/network/NetworkManager.js';
import { startServer } from '../server/server.js';

// The server closes any socket that speaks before it identifies. Identify now
// waits for the server's challenge, so every frame the renderer produces in
// that window has to be held rather than sent — these tests cover the two ways
// that ordering broke, each of which killed every renderer socket on open and
// left the network UI stuck in "Reconnecting" forever.

// NetworkManager.send() reads WebSocket.OPEN off the global scope, which older
// runtimes do not provide. Importing ws here only binds it in this module, so
// install it globally for the unit tests rather than depending on the runtime.
if (typeof globalThis.WebSocket === 'undefined') {
    globalThis.WebSocket = WebSocket;
}

// A socket stand-in: NetworkManager.send only needs readyState and send().
function fakeSocket() {
    return {
        readyState: 1, // WebSocket.OPEN
        sent: [],
        send(payload) { this.sent.push(JSON.parse(payload)); },
        types() { return this.sent.map((msg) => msg.type); }
    };
}

function manager() {
    const instance = new NetworkManager({ modules: { get: () => null, on: () => {} } });
    instance._renderDiagnostics = () => {};
    instance._renderPeerList = () => {};
    instance._updateStatusWidget = () => {};
    return instance;
}

test('nothing reaches the wire before identify, and held frames keep their order', async (t) => {
    const net = manager();
    const ws = fakeSocket();
    net.ws = ws;
    t.after(() => net._stopLatencySampling());

    // Modules send as soon as the socket opens; identify has not gone out yet.
    assert.equal(net.send({ type: 'latency-ping', id: 'early' }), true);
    assert.equal(net.send({ type: 'broadcast', data: { seq: 1 } }), true);
    assert.equal(net.send({ type: 'visibility', payload: { discoverable: true } }), true);
    assert.deepEqual(ws.types(), [], 'a pre-identify frame would be closed out by the server');

    await net._identify();

    assert.equal(ws.sent[0].type, 'identify', 'identify must be the first frame on the wire');
    assert.deepEqual(
        ws.types().slice(1, 4),
        ['latency-ping', 'broadcast', 'visibility'],
        'held frames flush in the order they were queued'
    );
    // Sampling starts with identify, not with the socket opening.
    assert.ok(net.pingInterval, 'latency sampling starts once identify is on the wire');
    assert.equal(ws.types().at(-1), 'latency-ping');
});

test('a socket that never identifies drops frames instead of buffering forever', () => {
    const net = manager();
    net.ws = fakeSocket();

    let accepted = 0;
    for (let i = 0; i < 1000; i++) {
        if (net.send({ type: 'broadcast', data: { i } })) accepted += 1;
    }

    assert.ok(accepted > 0 && accepted < 1000, 'the pending queue is bounded');
    assert.equal(net._pendingSends.length, accepted);
});

test('identify is not resent, and reconnecting re-arms the gate', async (t) => {
    const net = manager();
    const first = fakeSocket();
    net.ws = first;
    t.after(() => net._stopLatencySampling());

    await net._identify();
    const afterFirst = first.sent.length;
    // A late challenge arriving after the unsigned fallback re-identifies with
    // a proof, but must not restart sampling or re-flush the queue.
    await net._identify('a'.repeat(64));
    assert.equal(first.types().filter((type) => type === 'identify').length, 2);
    assert.equal(first.sent.length, afterFirst + 1, 're-identify sends only the identify frame');

    // onclose re-arms the gate so the next socket also identifies first.
    net._identifySent = false;
    net._pendingSends = [];
    const second = fakeSocket();
    net.ws = second;
    net.send({ type: 'broadcast', data: { seq: 2 } });
    assert.deepEqual(second.types(), [], 'the new socket holds traffic until it identifies too');
});

test('a frame arriving right behind identify is not treated as pre-identify', async (t) => {
    // The server awaits signature verification inside the identify handler, so
    // the next frame must not be handled while that await is pending.
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-identify-order-'));
    const previousP2P = process.env.GRID_DISABLE_P2P;
    process.env.GRID_DISABLE_P2P = 'true';

    const started = await startServer(23_000 + (process.pid % 9_000), dataDir);
    let ws = null;
    t.after(async () => {
        try { ws?.terminate(); } catch { /* already gone */ }
        await new Promise((resolve) => started.wss.close(resolve));
        await new Promise((resolve) => started.server.close(resolve));
        await fs.rm(dataDir, { recursive: true, force: true });
        if (previousP2P === undefined) delete process.env.GRID_DISABLE_P2P;
        else process.env.GRID_DISABLE_P2P = previousP2P;
    });

    ws = new WebSocket(`ws://127.0.0.1:${started.port}`);
    const received = [];
    let closed = null;
    ws.on('close', (code, reason) => { closed = { code, reason: reason.toString() }; });
    ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString());
        received.push(msg);
        if (msg.type !== 'identify-challenge') return;
        ws.send(JSON.stringify({
            type: 'identify',
            payload: { name: 'Ordered', publicKey: null, discoverable: true }
        }));
        // Same tick, immediately behind identify — what _identify does now.
        ws.send(JSON.stringify({ type: 'latency-ping', id: 'p1', sentAt: Date.now() }));
    });
    await new Promise((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
    });

    const deadline = Date.now() + 5000;
    while (Date.now() < deadline
        && !closed
        && !received.some((msg) => msg.type === 'latency-pong')) {
        await new Promise((resolve) => setTimeout(resolve, 20));
    }

    assert.equal(closed, null, `server closed the socket: ${JSON.stringify(closed)}`);
    assert.ok(received.some((msg) => msg.type === 'welcome'), 'identify was accepted');
    assert.ok(received.some((msg) => msg.type === 'latency-pong'), 'the trailing frame was handled');
});

// The picker refuses to enter a profile whose "hidden" choice could not be
// saved, so the socket must not undo that by announcing the session when the
// same settings document cannot be read back.
test('settings that will not load identify as hidden rather than discoverable', async (t) => {
    const cases = [
        { label: 'storage did not answer', api: { readUserSettings: async () => ({ settings: { discoverable: true }, failed: true }) } },
        { label: 'the read threw', api: { readUserSettings: async () => { throw new Error('offline'); } } },
        { label: 'the profile stored hidden', api: { readUserSettings: async () => ({ settings: { discoverable: false }, failed: false }) } },
        { label: 'the profile stored discoverable', api: { readUserSettings: async () => ({ settings: { discoverable: true }, failed: false }) } }
    ];
    const expected = [false, false, false, true];
    const warnings = [];
    const originalWarn = console.warn;
    const originalError = console.error;
    console.warn = (...args) => warnings.push(args.join(' '));
    console.error = () => {};
    t.after(() => { console.warn = originalWarn; console.error = originalError; });

    for (const [index, { label, api }] of cases.entries()) {
        const net = new NetworkManager({
            modules: { get: (id) => (id === 'core.storage' ? { api } : null), on: () => {} }
        });
        assert.equal(await net._loadDiscoverableSetting(), expected[index], label);
    }

    assert.ok(warnings.some((line) => line.includes('staying hidden')));

    // Hidden-because-unreadable has to be distinguishable from hidden-because-
    // asked, or it reads as the LAN discovery failing.
    const unreadable = new NetworkManager({
        modules: {
            get: (id) => (id === 'core.storage'
                ? { api: { readUserSettings: async () => ({ settings: {}, failed: true }) } }
                : null),
            on: () => {}
        }
    });
    await unreadable._loadDiscoverableSetting();
    assert.equal(unreadable.discoverabilityUnavailable, true);
    assert.equal(unreadable.getConnectionInfo().discoverabilityUnavailable, true);

    const asked = new NetworkManager({
        modules: {
            get: (id) => (id === 'core.storage'
                ? { api: { readUserSettings: async () => ({ settings: { discoverable: false }, failed: false }) } }
                : null),
            on: () => {}
        }
    });
    await asked._loadDiscoverableSetting();
    assert.equal(asked.discoverabilityUnavailable, false);
    assert.equal(asked.getConnectionInfo().discoverabilityUnavailable, false);

    // A build without the failure-aware read leaves the default alone rather
    // than guessing in either direction.
    const legacy = new NetworkManager({ modules: { get: () => ({ api: {} }), on: () => {} } });
    assert.equal(await legacy._loadDiscoverableSetting(), null);
});
