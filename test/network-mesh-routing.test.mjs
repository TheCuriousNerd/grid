import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';

import { startServer } from '../server/server.js';

const WAIT_TIMEOUT_MS = 8_000;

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
    constructor(name, publicKey, url) {
        this.name = name;
        this.publicKey = publicKey;
        this.url = url;
        this.ws = null;
        this.messages = [];
        this.id = null;
    }

    async connect() {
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
        this.send({
            type: 'identify',
            payload: {
                name: this.name,
                publicKey: this.publicKey,
                discoverable: true
            }
        });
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
    t.after(async () => {
        await Promise.allSettled([visitor?.close(), owner?.close()]);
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
        'mesh-visitor-public-key',
        `ws://127.0.0.1:${serverA.port}`
    );
    owner = new MeshClient(
        'Mesh Owner',
        'mesh-owner-public-key',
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
