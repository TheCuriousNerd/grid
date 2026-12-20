// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { webcrypto } from 'node:crypto';
import { WebSocket } from 'ws';

import { parseDirectPeerAddress, startServer } from '../server/server.js';

const WAIT_TIMEOUT_MS = 8_000;

function toHex(value) {
    return Array.from(new Uint8Array(value), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function waitFor(predicate, message, timeoutMs = WAIT_TIMEOUT_MS) {
    const startedAt = Date.now();
    while (Date.now() - startedAt < timeoutMs) {
        const value = predicate();
        if (value) return value;
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(message);
}

class MeshClient {
    constructor(name, url, { authenticate = true, claimPublicKey = null } = {}) {
        this.name = name;
        this.publicKey = claimPublicKey;
        this.url = url;
        this.authenticate = authenticate;
        this.keyPair = null;
        this.ws = null;
        this.messages = [];
        this.id = null;
    }

    async connect() {
        if (this.authenticate) {
            this.keyPair = await webcrypto.subtle.generateKey(
                { name: 'ECDSA', namedCurve: 'P-256' },
                true,
                ['sign', 'verify']
            );
            this.publicKey = toHex(
                await webcrypto.subtle.exportKey('raw', this.keyPair.publicKey)
            );
        }
        this.ws = new WebSocket(this.url);
        this.ws.on('message', (raw) => {
            try {
                this.messages.push(JSON.parse(raw.toString()));
            } catch {
                // Ignore malformed messages in this focused routing harness.
            }
        });
        await new Promise((resolve, reject) => {
            this.ws.once('open', resolve);
            this.ws.once('error', reject);
        });
        const challengeMessage = await this.waitFor((message) =>
            message.type === 'identify-challenge'
        );
        const payload = {
            name: this.name,
            publicKey: this.publicKey,
            discoverable: true
        };
        const identify = {
            type: 'identify',
            payload
        };
        if (this.authenticate) {
            const signedData = {
                type: 'identify',
                challenge: challengeMessage.payload.challenge,
                serverPublicKey: challengeMessage.payload.serverPublicKey,
                at: Date.now(),
                payload
            };
            identify.proof = {
                data: signedData,
                signature: toHex(await webcrypto.subtle.sign(
                    { name: 'ECDSA', hash: 'SHA-256' },
                    this.keyPair.privateKey,
                    new TextEncoder().encode(JSON.stringify(signedData))
                )),
                signer: this.publicKey
            };
        }
        this.send(identify);
        const welcome = await this.waitFor((message) => message.type === 'welcome');
        this.id = welcome.payload.id;
        return welcome;
    }

    send(message) {
        this.ws.send(JSON.stringify(message));
    }

    async waitFor(predicate, timeoutMs = WAIT_TIMEOUT_MS) {
        return await waitFor(
            () => this.messages.find(predicate),
            `${this.name} timed out waiting for a mesh message`,
            timeoutMs
        );
    }

    async close() {
        if (!this.ws || this.ws.readyState === WebSocket.CLOSED) return;
        await new Promise((resolve) => {
            this.ws.once('close', resolve);
            this.ws.close();
        });
    }
}

async function closeServer(started) {
    if (!started) return;
    await new Promise((resolve) => started.wss.close(resolve));
    await new Promise((resolve) => started.server.close(resolve));
}

test('direct peer addresses accept private IPs with an optional port', () => {
    assert.deepEqual(parseDirectPeerAddress('192.168.1.42'), {
        address: '192.168.1.42',
        port: 312,
        target: '192.168.1.42:312'
    });
    assert.deepEqual(parseDirectPeerAddress('100.64.0.8:4312'), {
        address: '100.64.0.8',
        port: 4312,
        target: '100.64.0.8:4312'
    });
    assert.deepEqual(parseDirectPeerAddress('[fd7a:115c:a1e0::8]:312'), {
        address: 'fd7a:115c:a1e0::8',
        port: 312,
        target: '[fd7a:115c:a1e0::8]:312'
    });
    assert.throws(() => parseDirectPeerAddress('grid-peer.local'), /valid IPv4 or IPv6/);
    assert.throws(() => parseDirectPeerAddress('8.8.8.8'), /private LAN or Tailscale/);
    assert.throws(() => parseDirectPeerAddress('192.168.1.42:70000'), /valid peer port/);
});

test('local Network API establishes a direct mesh connection by IP address', async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-direct-mesh-'));
    const dataA = path.join(root, 'server-a');
    const dataB = path.join(root, 'server-b');
    await fs.mkdir(dataA);
    await fs.mkdir(dataB);
    await fs.writeFile(path.join(dataA, '.machine_id'), 'direct-a');
    await fs.writeFile(path.join(dataB, '.machine_id'), 'direct-b');

    const previousNoUdp = process.env.GRID_P2P_NO_UDP;
    process.env.GRID_P2P_NO_UDP = 'true';
    let serverA = null;
    let serverB = null;
    let redirectServer = null;
    t.after(async () => {
        if (redirectServer) {
            await new Promise((resolve) => redirectServer.close(resolve));
        }
        await Promise.allSettled([closeServer(serverA), closeServer(serverB)]);
        await fs.rm(root, { recursive: true, force: true });
        if (previousNoUdp === undefined) delete process.env.GRID_P2P_NO_UDP;
        else process.env.GRID_P2P_NO_UDP = previousNoUdp;
    });

    const preferredPort = 32_000 + (process.pid % 8_000);
    serverA = await startServer(preferredPort, dataA);
    serverB = await startServer(serverA.port + 1, dataB);
    const p2pA = await waitFor(() => serverA.getP2P(), 'server A P2P manager did not start');
    const p2pB = await waitFor(() => serverB.getP2P(), 'server B P2P manager did not start');

    const response = await fetch(`http://127.0.0.1:${serverA.port}/api/network/connections`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ address: `127.0.0.1:${serverB.port}` })
    });
    const payload = await response.json();
    assert.equal(response.status, 200);
    assert.equal(payload.connected, true);
    assert.equal(payload.target, `127.0.0.1:${serverB.port}`);
    assert.equal(payload.peerId, `direct-b:${serverB.port}`);
    await waitFor(
        () => p2pA.peers.size === 1 && p2pB.peers.size === 1,
        'direct connection did not form a mesh link'
    );

    redirectServer = http.createServer((_request, redirectResponse) => {
        redirectResponse.writeHead(302, {
            Location: `http://127.0.0.1:${serverB.port}/api/network/identity`
        });
        redirectResponse.end();
    });
    await new Promise((resolve, reject) => {
        redirectServer.once('error', reject);
        redirectServer.listen(0, '127.0.0.1', resolve);
    });
    const redirectPort = redirectServer.address().port;
    const redirectedProbe = await fetch(
        `http://127.0.0.1:${serverA.port}/api/network/connections`,
        {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ address: `127.0.0.1:${redirectPort}` })
        }
    );
    assert.equal(redirectedProbe.status, 502, 'peer identity redirects must not be followed');

    const browserProbe = await fetch(
        `http://127.0.0.1:${serverB.port}/api/network/identity`,
        { headers: { Origin: 'https://example.com' } }
    );
    assert.equal(browserProbe.status, 403, 'a browser origin cannot probe peer identity');
});

test('LAN mesh routes pings and stale-id layer messages by stable public key', async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-mesh-routing-'));
    const dataA = path.join(root, 'server-a');
    const dataB = path.join(root, 'server-b');
    await fs.mkdir(dataA);
    await fs.mkdir(dataB);
    await fs.writeFile(path.join(dataA, '.machine_id'), 'mesh-a');
    await fs.writeFile(path.join(dataB, '.machine_id'), 'mesh-b');

    const previousNoUdp = process.env.GRID_P2P_NO_UDP;
    process.env.GRID_P2P_NO_UDP = 'true';

    let serverA = null;
    let serverB = null;
    let visitor = null;
    let owner = null;
    let impostor = null;
    t.after(async () => {
        await Promise.allSettled([visitor?.close(), owner?.close(), impostor?.close()]);
        await Promise.allSettled([closeServer(serverA), closeServer(serverB)]);
        await fs.rm(root, { recursive: true, force: true });
        if (previousNoUdp === undefined) delete process.env.GRID_P2P_NO_UDP;
        else process.env.GRID_P2P_NO_UDP = previousNoUdp;
    });

    const preferredPort = 24_000 + (process.pid % 8_000);
    serverA = await startServer(preferredPort, dataA);
    serverB = await startServer(serverA.port + 1, dataB);

    const p2pA = await waitFor(
        () => serverA.getP2P(),
        'server A P2P manager did not start'
    );
    const p2pB = await waitFor(
        () => serverB.getP2P(),
        'server B P2P manager did not start'
    );
    p2pA._connectToPeer('127.0.0.1', serverB.port, p2pB.machineId);
    await waitFor(
        () => p2pA.peers.size === 1 && p2pB.peers.size === 1,
        'servers did not form a mesh link'
    );

    visitor = new MeshClient(
        'Mesh Visitor',
        `ws://127.0.0.1:${serverA.port}`
    );
    owner = new MeshClient(
        'Mesh Owner',
        `ws://127.0.0.1:${serverB.port}`
    );
    await visitor.connect();
    await owner.connect();
    await visitor.waitFor((message) =>
        message.type === 'peer-joined'
        && message.payload?.publicKey === owner.publicKey
    );
    await owner.waitFor((message) =>
        (message.type === 'welcome' && message.payload?.peers?.some(
            (peer) => peer.publicKey === visitor.publicKey
        ))
        || (message.type === 'peer-joined' && message.payload?.publicKey === visitor.publicKey)
    );

    impostor = new MeshClient(
        'Unverified Impostor',
        `ws://127.0.0.1:${serverB.port}`,
        { authenticate: false, claimPublicKey: owner.publicKey }
    );
    await impostor.connect();
    await visitor.waitFor((message) =>
        message.type === 'peer-joined' && message.payload?.id === impostor.id
    );

    visitor.send({ type: 'disconnect-peer', targetId: owner.id });
    await visitor.waitFor(message => message.type === 'peer-left' && message.payload?.id === owner.id);
    visitor.send({ type: 'reconnect-peer', requestId: 'restore-owner', targetPublicKey: owner.publicKey });
    const restored = await visitor.waitFor(message => message.type === 'peer-reconnect-result' && message.payload?.requestId === 'restore-owner');
    assert.equal(restored.payload.peer.id, owner.id, 'reconnect finds the remote peer without any discovery toggle');
    assert.equal(restored.payload.peer.publicKeyVerified, true, 'an impostor claiming the same key cannot be restored');
    owner.send({ type: 'visibility', payload: { discoverable: false } });
    await owner.waitFor(message => message.type === 'peer-left' && message.payload?.id === impostor.id);
    await new Promise(resolve => setTimeout(resolve, 60));
    visitor.send({ type: 'reconnect-peer', requestId: 'hidden-owner', targetPublicKey: owner.publicKey });
    const hidden = await visitor.waitFor(message => message.type === 'peer-reconnect-result' && message.payload?.requestId === 'hidden-owner');
    assert.equal(hidden.payload.peer, null, 'reconnect cannot reveal a hidden peer or use an unverified key claimant');
    owner.send({ type: 'visibility', payload: { discoverable: true } });
    await new Promise(resolve => setTimeout(resolve, 60));

    visitor.send({
        type: 'ping',
        targetId: 'stale-owner-peer-id',
        targetPublicKey: owner.publicKey
    });
    const ping = await owner.waitFor((message) =>
        message.type === 'ping' && message.from === visitor.id
    );
    assert.equal(ping.fromName, visitor.name);
    assert.equal(ping.fromPublicKey, visitor.publicKey);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(
        impostor.messages.some((message) => message.type === 'ping'),
        false,
        'an unverified connection claiming the owner key must not intercept fallback routing'
    );

    visitor.send({
        type: 'direct-message',
        targetId: owner.id,
        targetPublicKey: owner.publicKey,
        data: {
            type: 'space-layer-request',
            requestId: 'exact-id-layer-request'
        }
    });
    await owner.waitFor((message) =>
        message.type === 'direct-message'
        && message.data?.requestId === 'exact-id-layer-request'
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(
        impostor.messages.some((message) =>
            message.type === 'direct-message'
            && message.data?.requestId === 'exact-id-layer-request'
        ),
        false,
        'a valid exact peer id must win over a duplicate public-key claim'
    );

    visitor.send({
        type: 'direct-message',
        targetId: 'stale-owner-peer-id',
        targetPublicKey: owner.publicKey,
        data: {
            type: 'space-layer-request',
            requestId: 'mesh-layer-request',
            ownerPublicKey: owner.publicKey,
            layerId: 0
        }
    });
    const request = await owner.waitFor((message) =>
        message.type === 'direct-message'
        && message.data?.requestId === 'mesh-layer-request'
    );
    assert.equal(request.from, visitor.id);

    owner.send({
        type: 'direct-message',
        targetId: 'stale-visitor-peer-id',
        targetPublicKey: visitor.publicKey,
        data: {
            type: 'space-layer-response',
            requestId: 'mesh-layer-request',
            denied: false
        }
    });
    const response = await visitor.waitFor((message) =>
        message.type === 'direct-message'
        && message.data?.requestId === 'mesh-layer-request'
        && message.data?.type === 'space-layer-response'
    );
    assert.equal(response.from, owner.id);
});
