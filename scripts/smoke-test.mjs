// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { WebSocket } from 'ws';

import { startServer } from '../server/server.js';

const ASSERT_TIMEOUT_MS = 8000;
const SMOKE_PUBLIC_KEY_A = `04${'a'.repeat(128)}`;
const SMOKE_PUBLIC_KEY_B = `04${'b'.repeat(128)}`;

function assert(condition, message) {
    if (!condition) {
        throw new Error(message);
    }
}

class TestClient {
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
                const msg = JSON.parse(raw.toString());
                this.messages.push(msg);
            } catch {
                // Ignore malformed test messages.
            }
        });

        await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`${this.name} failed to connect`)), ASSERT_TIMEOUT_MS);
            this.ws.once('open', () => {
                clearTimeout(timer);
                resolve();
            });
            this.ws.once('error', (err) => {
                clearTimeout(timer);
                reject(err);
            });
        });

        this.send({
            type: 'identify',
            payload: {
                name: this.name,
                publicKey: this.publicKey,
                discoverable: true
            }
        });

        const welcome = await this.waitFor((msg) => msg.type === 'welcome');
        this.id = welcome.payload?.id;
        assert(this.id, `${this.name} did not receive a client id`);
        return welcome;
    }

    send(msg) {
        assert(this.ws && this.ws.readyState === WebSocket.OPEN, `${this.name} is not connected`);
        this.ws.send(JSON.stringify(msg));
    }

    async waitFor(predicate, timeoutMs = ASSERT_TIMEOUT_MS) {
        const existing = this.messages.find(predicate);
        if (existing) return existing;

        return await new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.ws.off('message', onMessage);
                reject(new Error(`${this.name} timed out waiting for message`));
            }, timeoutMs);

            const onMessage = (raw) => {
                try {
                    const msg = JSON.parse(raw.toString());
                    if (predicate(msg)) {
                        clearTimeout(timer);
                        this.ws.off('message', onMessage);
                        resolve(msg);
                    }
                } catch {
                    // Ignore malformed messages.
                }
            };

            this.ws.on('message', onMessage);
        });
    }

    close() {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            this.ws.close();
        }
    }
}

async function main() {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-smoke-'));
    let serverRef = null;
    let alice = null;
    let bob = null;

    try {
        const { server, port } = await startServer(4312, tempDir);
        serverRef = server;

        const url = `ws://localhost:${port}`;
        alice = new TestClient('Smoke Alice', SMOKE_PUBLIC_KEY_A, url);
        bob = new TestClient('Smoke Bob', SMOKE_PUBLIC_KEY_B, url);

        const aliceWelcome = await alice.connect();
        const bobWelcome = await bob.connect();

        assert(Array.isArray(aliceWelcome.payload?.peers), 'Alice welcome payload missing peers');
        assert(Array.isArray(bobWelcome.payload?.peers), 'Bob welcome payload missing peers');

        await alice.waitFor((msg) =>
            msg.type === 'peer-joined' &&
            msg.payload?.publicKey === SMOKE_PUBLIC_KEY_B
        );

        const bobSawAlice = bobWelcome.payload.peers.some((peer) => peer.publicKey === SMOKE_PUBLIC_KEY_A);
        assert(bobSawAlice, 'Bob did not receive Alice in initial peer list');

        // Clock-domain smoke check. Every client attached to this server must
        // observe one stable server-lifetime identifier in latency probes.
        alice.send({ type: 'latency-ping', id: 'clock-1', sentAt: Date.now() });
        const firstClock = await alice.waitFor((msg) =>
            msg.type === 'latency-pong' && msg.id === 'clock-1');
        alice.send({ type: 'latency-ping', id: 'clock-2', sentAt: Date.now() });
        const secondClock = await alice.waitFor((msg) =>
            msg.type === 'latency-pong' && msg.id === 'clock-2');
        assert(typeof firstClock.clockId === 'string' && firstClock.clockId.length > 0,
            'Latency pong missing server clock id');
        assert(secondClock.clockId === firstClock.clockId,
            'Server clock id changed during one server lifetime');
        assert(Number.isFinite(firstClock.serverReceivedAt)
            && Number.isFinite(firstClock.serverSentAt),
        'Latency pong missing server clock timestamps');

        // Broadcast smoke check (chat room sync path).
        alice.send({
            type: 'broadcast',
            data: {
                type: 'chat',
                delta: {
                    kind: 'message',
                    roomId: 'global',
                    message: { id: 'smoke-msg-1', text: 'hello from smoke' }
                }
            }
        });
        await bob.waitFor((msg) =>
            msg.type === 'broadcast' &&
            msg.data?.type === 'chat'
        );

        // Direct message smoke check (permission sync routing path).
        alice.send({
            type: 'direct-message',
            targetId: bob.id,
            data: {
                type: 'permission-update',
                ownerPublicKey: SMOKE_PUBLIC_KEY_A,
                layerId: 0,
                level: 1
            }
        });
        await bob.waitFor((msg) =>
            msg.type === 'direct-message' &&
            msg.data?.type === 'permission-update' &&
            msg.data?.level === 1
        );

        // Voice setup smoke check (signaling path only).
        alice.send({
            type: 'direct-message',
            targetId: bob.id,
            data: {
                type: 'voice-offer',
                sdp: 'v=0'
            }
        });
        await bob.waitFor((msg) =>
            msg.type === 'direct-message' &&
            msg.data?.type === 'voice-offer'
        );

        console.log('Smoke test passed: boot, peer discovery, chat broadcast, permission message, voice signaling');
    } finally {
        alice?.close();
        bob?.close();
        if (serverRef) {
            await new Promise((resolve) => serverRef.close(resolve));
        }
    }
}

main().then(() => {
    process.exit(0);
}).catch((err) => {
    console.error('Smoke test failed:', err.message);
    process.exit(1);
});
