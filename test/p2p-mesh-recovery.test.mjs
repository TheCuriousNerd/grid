// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { EventEmitter } from 'node:events';

import { formatPeerWebSocketUrl, P2PManager } from '../server/p2p.js';
import { startServer } from '../server/server.js';

// UDP discovery dials a server on the beacon that first introduces it; every
// later beacon only refreshes lastSeen. A link that fails to open, or drops
// while both machines stay up and keep broadcasting, therefore has to be
// rebuilt by the prune sweep — otherwise the two machines stop seeing each
// other until one of them restarts.

async function waitFor(predicate, message, timeoutMs = 20_000) {
    const startedAt = Date.now();
    while (Date.now() - startedAt < timeoutMs) {
        const value = predicate();
        if (value) return value;
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(message);
}

test('mesh WebSocket URLs bracket IPv6 peer addresses', () => {
    assert.equal(
        formatPeerWebSocketUrl('fd7a:115c:a1e0::8', 312),
        'ws://[fd7a:115c:a1e0::8]:312'
    );
    assert.equal(
        formatPeerWebSocketUrl('192.168.1.42', 4312),
        'ws://192.168.1.42:4312'
    );
});

test('LAN discovery reports access failures, recovery, and an empty LAN without exposing endpoints', (t) => {
    const previous = process.env.GRID_P2P_NO_UDP;
    delete process.env.GRID_P2P_NO_UDP;
    t.after(() => {
        if (previous === undefined) delete process.env.GRID_P2P_NO_UDP;
        else process.env.GRID_P2P_NO_UDP = previous;
    });
    t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1000 });
    const manager = new P2PManager('local', 312);
    manager.udpSocket.close();
    let sendError = { code: 'EHOSTUNREACH' };
    let boundPort = 31200;
    manager.udpSocket = Object.assign(new EventEmitter(), {
        send(...args) { args.at(-1)(sendError); }, close() {}, bind() {}, setBroadcast() {},
        address: () => ({ address: '0.0.0.0', port: boundPort })
    });
    t.after(() => manager.stop());
    manager.discoveryStartedAt = Date.now();
    manager._setupDiscovery();
    manager._startBroadcasting();
    t.mock.timers.tick(2000);
    assert.equal(manager.getDiscoveryStatus().state, 'access-failed');
    sendError = null;
    t.mock.timers.tick(2000);
    assert.equal(manager.getDiscoveryStatus().state, 'searching');
    t.mock.timers.tick(15000);
    assert.equal(manager.getDiscoveryStatus().state, 'no-peers');
    manager.udpSocket.emit('error', { code: 'EADDRINUSE' });
    t.mock.timers.tick(2000);
    assert.equal(manager.getDiscoveryStatus().state, 'error', 'successful sends cannot hide a failed listener');
    // After a failed explicit bind, send() can implicitly bind an ephemeral
    // port and emit listening. It can send, but cannot receive LAN beacons.
    boundPort = 49152;
    manager.udpSocket.emit('listening');
    t.mock.timers.tick(2000);
    assert.equal(manager.getDiscoveryStatus().state, 'error', 'an implicit bind must not clear the discovery failure');
    assert.equal(manager.getDiscoveryStatus().errorCode, 'EADDRINUSE');
    boundPort = 31200;
    manager.udpSocket.emit('listening');
    assert.equal(manager.getDiscoveryStatus().state, 'no-peers');
    manager.peers.set('remote', { ws: { readyState: 1, terminate() {} }, address: '192.168.1.50' });
    const status = manager.getDiscoveryStatus();
    assert.equal(status.state, 'connected');
    assert.equal(JSON.stringify(status).includes('192.168'), false);
    process.env.GRID_P2P_NO_UDP = 'true';
    assert.equal(manager.getDiscoveryStatus().state, 'disabled');
});

test('a dropped mesh link is rebuilt while the peer keeps broadcasting', async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-mesh-recovery-'));
    // Separate data directories, so file discovery cannot see across the two
    // servers and the UDP-side retry is the only thing that can heal the link.
    const dataA = path.join(root, 'server-a');
    const dataB = path.join(root, 'server-b');
    await fs.mkdir(dataA);
    await fs.mkdir(dataB);
    await fs.writeFile(path.join(dataA, '.machine_id'), 'recovery-a');
    await fs.writeFile(path.join(dataB, '.machine_id'), 'recovery-b');

    const previousNoUdp = process.env.GRID_P2P_NO_UDP;
    process.env.GRID_P2P_NO_UDP = 'true';

    let serverA = null;
    let serverB = null;
    t.after(async () => {
        for (const started of [serverA, serverB]) {
            if (!started) continue;
            await new Promise((resolve) => started.wss.close(resolve));
            await new Promise((resolve) => started.server.close(resolve));
        }
        await fs.rm(root, { recursive: true, force: true });
        if (previousNoUdp === undefined) delete process.env.GRID_P2P_NO_UDP;
        else process.env.GRID_P2P_NO_UDP = previousNoUdp;
    });

    const preferredPort = 25_000 + (process.pid % 7_000);
    serverA = await startServer(preferredPort, dataA);
    serverB = await startServer(serverA.port + 1, dataB);

    const p2pA = await waitFor(() => serverA.getP2P(), 'server A P2P manager did not start');
    const p2pB = await waitFor(() => serverB.getP2P(), 'server B P2P manager did not start');

    const diagnosticsUrl = `http://127.0.0.1:${serverA.port}/api/network/discovery`;
    const diagnostics = await fetch(diagnosticsUrl);
    assert.equal(diagnostics.status, 200);
    assert.equal((await diagnostics.json()).state, 'disabled');
    assert.equal((await fetch(diagnosticsUrl, { headers: { Origin: 'https://example.com' } })).status, 403);
    assert.equal((await fetch(diagnosticsUrl, { headers: { 'X-Forwarded-For': '192.168.1.50' } })).status, 403);

    // What a UDP beacon from B leaves behind on A.
    p2pA.knownServers.set(`127.0.0.1:${serverB.port}`, {
        lastSeen: Date.now(),
        address: '127.0.0.1',
        info: { machineId: p2pB.machineId, serverPort: serverB.port }
    });
    // B keeps broadcasting, so its record never ages out of A's table.
    const beacon = setInterval(() => {
        const record = p2pA.knownServers.get(`127.0.0.1:${serverB.port}`);
        if (record) record.lastSeen = Date.now();
    }, 1000);
    t.after(() => clearInterval(beacon));

    p2pA._connectToPeer('127.0.0.1', serverB.port, p2pB.machineId);
    await waitFor(
        () => p2pA.peers.size === 1 && p2pB.peers.size === 1,
        'servers did not form a mesh link'
    );

    // A Wi-Fi blip, a sleep/wake, or a peer restart: the link dies with both
    // servers still up.
    for (const peer of p2pA.peers.values()) peer.ws.terminate();
    await waitFor(() => p2pA.peers.size === 0, 'mesh link did not drop');

    await waitFor(
        () => p2pA.peers.size === 1 && p2pB.peers.size === 1,
        'mesh link was never rebuilt — the machines would stay unlinked until a restart'
    );

    const connectionsUrl = `http://127.0.0.1:${serverA.port}/api/network/connections`;
    const peerId = `${p2pB.machineId}:${serverB.port}`;
    const before = await (await fetch(connectionsUrl)).json();
    assert.ok(before.connections.some(peer => peer.peerId === peerId && peer.status === 'connected'));
    for (const headers of [{ Origin: 'https://example.com' }, { 'X-Forwarded-For': '192.168.1.50' }]) {
        assert.equal((await fetch(connectionsUrl, { headers })).status, 403);
        assert.equal((await fetch(`${connectionsUrl}/disconnect`, { method: 'POST',
            headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ peerId }) })).status, 403);
    }
    const disconnected = await fetch(`${connectionsUrl}/disconnect`, { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ peerId }) });
    assert.equal(disconnected.status, 200);
    assert.equal((await disconnected.json()).connections.find(row => row.peerId === peerId).status, 'disconnected');
    await waitFor(() => p2pB.peers.size === 0, 'remote link did not close');
    for (const record of p2pA.knownServers.values()) p2pA._redialIfLinkLost(record);
    assert.equal(p2pA.peers.size, 0, 'discovery cannot undo an explicit disconnect');
    const inbound = p2pB._connectToPeer('127.0.0.1', serverA.port, p2pA.machineId, { force: true });
    await new Promise(resolve => inbound.ws.once('close', resolve));
    assert.equal(p2pA.peers.size, 0, 'the other server cannot immediately reconnect either');
    const reconnected = await fetch(connectionsUrl, { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ address: `127.0.0.1:${serverB.port}` }) });
    assert.equal(reconnected.status, 200);
    assert.equal((await reconnected.json()).connected, true);
    assert.equal(p2pA.pausedConnections.size, 0);
    assert.equal(p2pA.getConnections().find(row => row.peerId === peerId).transport, 'direct');
});

test('a mesh peer that stops answering pings has its link dropped', async (t) => {
    // The socket a server dialed OUT lives only in P2PManager.peers — it is
    // not in wss.clients, so the main server's liveness sweep cannot see it.
    // Without a heartbeat here, a link lost with no FIN/RST (sleeping laptop,
    // dropped Wi-Fi) stays readyState OPEN on the dialing side forever.
    const manager = new P2PManager('heartbeat-local', 100, null);
    t.after(() => manager.stop());

    const events = [];
    const socket = {
        readyState: 1, // OPEN
        pings: 0,
        terminated: false,
        listeners: {},
        on(event, cb) { this.listeners[event] = cb; },
        ping() { this.pings += 1; },
        terminate() { this.terminated = true; this.readyState = 3; this.listeners.close?.(); },
        close() {},
        send() {}
    };
    manager.on('peer-disconnected', ({ peerId }) => events.push(peerId));
    manager._handlePeerSocket(socket, '192.168.1.50', 200, 'heartbeat-remote');
    assert.equal(manager.peers.size, 1);

    manager._startHeartbeat();
    const sweep = () => manager.heartbeatInterval._onTimeout();

    // A peer that answers keeps its link.
    sweep();
    assert.equal(socket.pings, 1);
    socket.listeners.pong();
    sweep();
    assert.equal(socket.terminated, false, 'an answering peer must keep its link');
    assert.equal(manager.peers.size, 1);

    // A peer that goes quiet loses it, and the roster hears about it.
    sweep();
    assert.equal(socket.terminated, true, 'a silent peer must be dropped');
    assert.equal(manager.peers.size, 0, 'the link is released so the prune sweep can re-dial');
    assert.deepEqual(events, ['heartbeat-remote:200']);
});

test('the waiting side eventually dials when the other never reaches it', () => {
    // Only one side of a pair owns the dial. If that side cannot reach us at
    // all — a Windows firewall with no inbound rule is the case in the wild —
    // waiting for it means never linking, so after a grace period the other
    // side dials instead.
    const dialed = [];
    const state = {
        // Larger composed id, so this side is NOT the one that normally dials.
        machineId: 'zzz-local',
        serverPort: 100,
        peers: new Map(),
        _connectToPeer(address, port, machineId, options) {
            dialed.push({ peer: `${machineId}:${port}`, force: options?.force === true });
        },
        _redialIfLinkLost: P2PManager.prototype._redialIfLinkLost
    };
    const record = {
        address: '192.168.1.50',
        info: { machineId: 'aaa-remote', serverPort: 200 },
        // Down since long enough that the grace period has passed.
        downSince: Date.now() - 60_000
    };

    state._redialIfLinkLost(record);
    assert.deepEqual(dialed, [{ peer: 'aaa-remote:200', force: true }],
        'the waiting side dials with force once the other side has had its chance');

    // Inside the grace period it still defers.
    dialed.length = 0;
    state._redialIfLinkLost({
        address: '192.168.1.51',
        info: { machineId: 'aaa-other', serverPort: 200 },
        downSince: Date.now()
    });
    assert.deepEqual(dialed, [{ peer: 'aaa-other:200', force: false }],
        'before the grace period expires the dial is left to the owning side');
});

test('an established link is not dropped for a racing one', () => {
    // Both sides can dial now, so two sockets can race for one peer.
    const manager = new P2PManager('local', 100, null);
    const socket = (readyState) => ({
        readyState,
        closed: false,
        terminated: false,
        listeners: {},
        on(event, cb) { this.listeners[event] = cb; },
        close() { this.closed = true; },
        terminate() { this.terminated = true; },
        send() {}
    });

    const established = socket(1); // OPEN
    manager._handlePeerSocket(established, '192.168.1.50', 200, 'remote');
    assert.equal(manager.peers.get('remote:200').ws, established);

    const latecomer = socket(0); // CONNECTING
    manager._handlePeerSocket(latecomer, '192.168.1.50', 200, 'remote');
    assert.equal(manager.peers.get('remote:200').ws, established,
        'a working link is kept');
    assert.equal(latecomer.closed, true, 'the racing socket is dropped');

    // A merely pending socket has proved nothing and gives way.
    manager.peers.get('remote:200').ws.readyState = 0;
    const connected = socket(1);
    manager._handlePeerSocket(connected, '192.168.1.50', 200, 'remote');
    assert.equal(manager.peers.get('remote:200').ws, connected);
    assert.equal(established.terminated, true);

    manager.stop();
});

test('a live link is not re-dialed, and the retry logs once per outage', () => {
    const dialed = [];
    // The real implementation, run against a hand-built state so the socket
    // states under test can be set exactly.
    const state = {
        // Smaller composed id, so this side is the one that dials.
        machineId: 'local',
        serverPort: 100,
        peers: new Map(),
        _connectToPeer(address, port, machineId) { dialed.push(`${machineId}:${port}`); },
        _redialIfLinkLost: P2PManager.prototype._redialIfLinkLost
    };
    const record = {
        address: '192.168.1.50',
        info: { machineId: 'remote', serverPort: 200 }
    };

    // No link yet: dial, and say so once.
    state._redialIfLinkLost(record);
    assert.deepEqual(dialed, ['remote:200']);
    assert.equal(record.redialing, true);

    // Still down on the next sweep: dial again, without logging again.
    state._redialIfLinkLost(record);
    assert.deepEqual(dialed, ['remote:200', 'remote:200']);

    // Link came up: leave it alone and re-arm the log for the next outage.
    state.peers.set('remote:200', { ws: { readyState: 1 } }); // OPEN
    state._redialIfLinkLost(record);
    assert.deepEqual(dialed, ['remote:200', 'remote:200'], 'a live link must not be re-dialed');
    assert.equal(record.redialing, false);

    // A pending dial is also left alone.
    state.peers.set('remote:200', { ws: { readyState: 0 } }); // CONNECTING
    state._redialIfLinkLost(record);
    assert.equal(dialed.length, 2);

    // A record with no beacon payload is not actionable.
    state.peers.clear();
    state._redialIfLinkLost({ address: '192.168.1.51', info: null });
    assert.equal(dialed.length, 2);

    // On the side that never dials, the outage is not announced as a retry —
    // that log would send a reader after the wrong machine's firewall.
    const listener = { ...state, machineId: 'zzz-local', serverPort: 100 };
    const quiet = { address: '192.168.1.50', info: { machineId: 'remote', serverPort: 200 } };
    listener._redialIfLinkLost(quiet);
    assert.notEqual(quiet.redialing, true);
});
