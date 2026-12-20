// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { webcrypto } from 'node:crypto';
import { WebSocket } from 'ws';

import { startServer } from '../server/server.js';

// The identify challenge proves a socket holds the key it advertises. That
// check is local to the socket that answered the nonce, so a roster entry
// crossing the mesh has to carry the proof with it and be re-checked here:
// the mesh is open to any LAN host, so `publicKeyVerified` arriving on the
// wire is a claim, not a fact. Trust on first use still holds — nothing needs
// to be known about a key in advance, its holder only has to demonstrate
// possession.

// Mirrors RELAYED_PROOF_MAX_AGE_MS in server/server.js.
const RELAYED_PROOF_MAX_AGE_MS = 5 * 60_000;

const toHex = (buffer) => Array.from(new Uint8Array(buffer), (byte) =>
    byte.toString(16).padStart(2, '0')).join('');

async function waitFor(predicate, message, timeoutMs = 8000) {
    const startedAt = Date.now();
    while (Date.now() - startedAt < timeoutMs) {
        const value = predicate();
        if (value) return value;
        await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(message);
}

async function makeIdentity(name) {
    const keyPair = await webcrypto.subtle.generateKey(
        { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']
    );
    const publicKey = toHex(await webcrypto.subtle.exportKey('raw', keyPair.publicKey));
    const sign = async (data) => ({
        data,
        signer: publicKey,
        signature: toHex(await webcrypto.subtle.sign(
            { name: 'ECDSA', hash: 'SHA-256' }, keyPair.privateKey,
            new TextEncoder().encode(JSON.stringify(data))
        ))
    });
    return { name, publicKey, sign };
}

// A renderer that identifies with a real proof, exactly as NetworkManager does.
async function connectClient(identity, port, { at = Date.now() } = {}) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    const messages = [];
    let challenge = null;
    ws.on('message', async (raw) => {
        const message = JSON.parse(raw.toString());
        messages.push(message);
        if (message.type !== 'identify-challenge') return;
        challenge = message.payload.challenge;
        const payload = {
            name: identity.name,
            publicKey: identity.publicKey,
            discoverable: true
        };
        ws.send(JSON.stringify({
            type: 'identify',
            payload,
            proof: await identity.sign({
                type: 'identify',
                challenge: message.payload.challenge,
                at,
                payload
            })
        }));
    });
    await new Promise((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
    });
    const welcome = await waitFor(() => messages.find((m) => m.type === 'welcome'),
        `${identity.name} never got a welcome`);
    return { ws, messages, id: welcome.payload.id, identity, get challenge() { return challenge; } };
}

// A bare mesh link. The x-grid-p2p header is the only gate on it. Two links
// must announce different machine ids, or they collapse onto one peer entry.
async function connectMeshLink(port, { machineId = 'other-machine', meshPort = '9999' } = {}) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, {
        headers: {
            'x-grid-p2p': 'true',
            'x-grid-machine-id': machineId,
            'x-grid-port': meshPort
        }
    });
    const messages = [];
    ws.on('message', (raw) => messages.push(JSON.parse(raw.toString())));
    await new Promise((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
    });
    return { ws, messages };
}

async function withServer(t, fn) {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-mesh-identity-'));
    const previous = process.env.GRID_P2P_NO_UDP;
    process.env.GRID_P2P_NO_UDP = 'true';
    const started = await startServer(22_000 + (process.pid % 9_000), dataDir);
    const sockets = [];
    t.after(async () => {
        for (const ws of sockets) { try { ws.terminate(); } catch { /* gone */ } }
        await new Promise((resolve) => started.wss.close(resolve));
        await new Promise((resolve) => started.server.close(resolve));
        await fs.rm(dataDir, { recursive: true, force: true });
        if (previous === undefined) delete process.env.GRID_P2P_NO_UDP;
        else process.env.GRID_P2P_NO_UDP = previous;
    });
    return await fn(started, (ws) => { sockets.push(ws); return ws; });
}

test('a mesh peer cannot claim a key by asserting it is verified', async (t) => {
    await withServer(t, async (started, track) => {
        const alice = await makeIdentity('Alice');
        const absentFriend = await makeIdentity('Friend');

        const client = await connectClient(alice, started.port);
        track(client.ws);
        const mesh = await connectMeshLink(started.port);
        track(mesh.ws);

        // No proof at all — just the flag, which is what the wire used to be
        // believed on.
        mesh.ws.send(JSON.stringify({
            type: 'peer-joined',
            payload: {
                id: 'impostor-peer',
                name: 'Friend',
                publicKey: absentFriend.publicKey,
                publicKeyVerified: true
            }
        }));

        const announced = await waitFor(
            () => client.messages.find((m) => m.type === 'peer-joined' && m.payload.id === 'impostor-peer'),
            'the roster entry never reached the local client'
        );
        // The peer is still discoverable — anyone may announce themselves, and
        // nothing is known about this key in advance. It simply carries no
        // proof, so it earns no routing power.
        assert.equal(announced.payload.publicKeyVerified, false,
            'an unproven claim must not arrive as verified');
        assert.equal(announced.payload.proof, undefined,
            'the proof is never forwarded to local clients');

        // Key-addressed delivery must not resolve to the impostor.
        client.ws.send(JSON.stringify({
            type: 'direct-message',
            targetId: 'a-stale-id',
            targetPublicKey: absentFriend.publicKey,
            data: { type: 'private-note', text: 'for the real friend only' }
        }));
        await new Promise((resolve) => setTimeout(resolve, 300));

        const captured = mesh.messages.find((m) =>
            m.type === 'direct-message' && m.data?.text === 'for the real friend only');
        assert.ok(!captured || captured.targetId !== 'impostor-peer',
            'an unproven peer must never be resolved as the holder of that key');
    });
});

test('a relayed roster entry with a valid proof is accepted and routable', async (t) => {
    await withServer(t, async (started, track) => {
        const alice = await makeIdentity('Alice');
        const remote = await makeIdentity('Remote');

        const client = await connectClient(alice, started.port);
        track(client.ws);
        const mesh = await connectMeshLink(started.port);
        track(mesh.ws);

        const payload = {
            name: 'Remote',
            publicKey: remote.publicKey,
            discoverable: true
        };
        mesh.ws.send(JSON.stringify({
            type: 'peer-joined',
            payload: {
                ...payload,
                id: 'remote-peer',
                publicKeyVerified: false, // the claim is ignored either way
                proof: await remote.sign({
                    type: 'identify',
                    challenge: 'cd'.repeat(32),
                    at: Date.now(),
                    payload
                })
            }
        }));

        const announced = await waitFor(
            () => client.messages.find((m) => m.type === 'peer-joined' && m.payload.id === 'remote-peer'),
            'the remote peer never reached the local client'
        );
        assert.equal(announced.payload.publicKeyVerified, true,
            'possession of the key was demonstrated, so the entry is verified');
        assert.equal(announced.payload.proof, undefined);

        // A stale id now recovers through the key, which is what the proof buys.
        client.ws.send(JSON.stringify({
            type: 'direct-message',
            targetId: 'a-stale-id',
            targetPublicKey: remote.publicKey,
            data: { type: 'private-note', text: 'routed by key' }
        }));

        const routed = await waitFor(
            () => mesh.messages.find((m) =>
                m.type === 'direct-message' && m.data?.text === 'routed by key'),
            'a proven remote peer must stay reachable by key'
        );
        assert.equal(routed.targetId, 'remote-peer');
    });
});

test('a captured proof stops being accepted once it ages out', async (t) => {
    await withServer(t, async (started, track) => {
        const alice = await makeIdentity('Alice');
        const victim = await makeIdentity('Victim');

        const client = await connectClient(alice, started.port);
        track(client.ws);
        const mesh = await connectMeshLink(started.port);
        track(mesh.ws);

        const payload = {
            name: 'Victim',
            publicKey: victim.publicKey,
            discoverable: true
        };
        // A real proof, signed well outside the replay window — what an
        // attacker who recorded mesh traffic earlier would be holding.
        mesh.ws.send(JSON.stringify({
            type: 'peer-joined',
            payload: {
                ...payload,
                id: 'replayed-peer',
                proof: await victim.sign({
                    type: 'identify',
                    challenge: 'ef'.repeat(32),
                    at: Date.now() - 30 * 60_000,
                    payload
                })
            }
        }));

        const announced = await waitFor(
            () => client.messages.find((m) => m.type === 'peer-joined' && m.payload.id === 'replayed-peer'),
            'the replayed entry never reached the local client'
        );
        assert.equal(announced.payload.publicKeyVerified, false,
            'a proof older than the replay window confers nothing');
    });
});

test('a replayed proof cannot take over a peer id held by another link', async (t) => {
    // A relayed proof is a bearer credential — it is not bound to the link that
    // carried it. Without a route guard, a mesh participant replaying a fresh
    // captured proof could re-announce someone else's peer id, repoint `via` at
    // itself, and collect their direct messages.
    await withServer(t, async (started, track) => {
        const alice = await makeIdentity('Alice');
        const remote = await makeIdentity('Remote');

        const client = await connectClient(alice, started.port);
        track(client.ws);
        const honest = await connectMeshLink(started.port);
        track(honest.ws);
        const attacker = await connectMeshLink(started.port, {
            machineId: 'attacker-machine',
            meshPort: '9998'
        });
        track(attacker.ws);

        const payload = { name: 'Remote', publicKey: remote.publicKey, discoverable: true };
        const proof = await remote.sign({
            type: 'identify', challenge: 'ab'.repeat(32), at: Date.now(), payload
        });
        const announcement = {
            type: 'peer-joined',
            payload: { ...payload, id: 'remote-peer', proof }
        };

        honest.ws.send(JSON.stringify(announcement));
        await waitFor(
            () => client.messages.find((m) => m.type === 'peer-joined' && m.payload.id === 'remote-peer'),
            'the honest announcement never landed'
        );

        // Same peer id and the same still-valid proof, over a different link.
        // The display name differs so the mesh's byte-identical content dedup
        // cannot mask the takeover this guards against.
        attacker.ws.send(JSON.stringify({
            type: 'peer-joined',
            payload: { ...announcement.payload, name: 'Remote (impostor)' }
        }));
        await new Promise((resolve) => setTimeout(resolve, 300));

        client.ws.send(JSON.stringify({
            type: 'direct-message',
            targetId: 'remote-peer',
            targetPublicKey: remote.publicKey,
            data: { type: 'private-note', text: 'for the real remote peer' }
        }));

        const delivered = await waitFor(
            () => honest.messages.find((m) =>
                m.type === 'direct-message' && m.data?.text === 'for the real remote peer'),
            'the message did not stay on the original route'
        );
        assert.ok(delivered, 'the honest link keeps the route it announced');
        assert.ok(
            !attacker.messages.some((m) => m.type === 'direct-message'
                && m.data?.text === 'for the real remote peer'),
            'a replayed proof must not repoint an established route'
        );
    });
});

test('a long-lived client re-proves, so mesh announcements never carry a stale proof', async (t) => {
    // Mesh announcements send the proof captured at identify. A relayed proof
    // expires, so without a refresh path any session older than the replay
    // window would be announced to a newly joined server with a proof that
    // server rejects, silently dropping a legitimate peer to unverified.
    await withServer(t, async (started, track) => {
        const alice = await makeIdentity('Alice');

        // Identify with a proof already too old to relay.
        const stale = await connectClient(alice, started.port, {
            at: Date.now() - 30 * 60_000
        });
        track(stale.ws);

        const mesh = await connectMeshLink(started.port);
        track(mesh.ws);

        const firstAnnounce = await waitFor(
            () => mesh.messages.find((m) => m.type === 'peer-joined'
                && m.payload?.publicKey === alice.publicKey),
            'the client was never announced to the mesh'
        );
        assert.ok(firstAnnounce.payload.proof, 'the announcement carries a proof');
        assert.ok(
            Date.now() - firstAnnounce.payload.proof.data.at > RELAYED_PROOF_MAX_AGE_MS,
            'this proof is too old for a receiving server to accept'
        );

        // The client re-proves against the same nonce with a fresh stamp, as
        // NetworkManager does on its refresh timer.
        const payload = { name: 'Alice', publicKey: alice.publicKey, discoverable: true };
        stale.ws.send(JSON.stringify({
            type: 'identify',
            payload,
            proof: await alice.sign({
                type: 'identify',
                challenge: stale.challenge,
                at: Date.now(),
                payload
            })
        }));

        const refreshed = await waitFor(
            () => mesh.messages.filter((m) => m.type === 'peer-joined'
                && m.payload?.publicKey === alice.publicKey)
                .find((m) => Date.now() - m.payload.proof.data.at < RELAYED_PROOF_MAX_AGE_MS),
            'the refresh was not re-announced to the mesh with a fresh proof'
        );
        assert.equal(refreshed.payload.publicKeyVerified, true);

        // A refresh must not look like a new join to local clients.
        assert.equal(
            stale.messages.filter((m) => m.type === 'welcome').length, 1,
            'a re-identify does not issue a second welcome'
        );
    });
});

test('mesh roster events are applied in the order they arrive', async (t) => {
    // Verifying a proof is asynchronous. If mesh messages were handled as they
    // arrived rather than in sequence, a peer-left could be applied before the
    // peer-joined it retracts, stranding a ghost peer in the roster.
    await withServer(t, async (started, track) => {
        const alice = await makeIdentity('Alice');
        const remote = await makeIdentity('Remote');

        const client = await connectClient(alice, started.port);
        track(client.ws);
        const mesh = await connectMeshLink(started.port);
        track(mesh.ws);

        const payload = { name: 'Remote', publicKey: remote.publicKey, discoverable: true };
        mesh.ws.send(JSON.stringify({
            type: 'peer-joined',
            payload: {
                ...payload,
                id: 'ordered-peer',
                proof: await remote.sign({
                    type: 'identify', challenge: '12'.repeat(32), at: Date.now(), payload
                })
            }
        }));
        // Same tick, immediately behind it.
        mesh.ws.send(JSON.stringify({ type: 'peer-left', payload: { id: 'ordered-peer' } }));

        await waitFor(
            () => client.messages.find((m) => m.type === 'peer-left' && m.payload.id === 'ordered-peer'),
            'the peer-left never arrived'
        );

        // The roster is authoritative in the welcome list: reconnect and look.
        const late = await connectClient(await makeIdentity('Late'), started.port);
        track(late.ws);
        const welcome = late.messages.find((m) => m.type === 'welcome');
        assert.ok(!welcome.payload.peers.some((peer) => peer.id === 'ordered-peer'),
            'the departed peer must not linger in the roster');
    });
});

test('one mesh link cannot remove a roster entry owned by another link', async (t) => {
    await withServer(t, async (started, track) => {
        const alice = await makeIdentity('Alice');
        const remote = await makeIdentity('Remote');
        const client = await connectClient(alice, started.port);
        track(client.ws);
        const ownerLink = await connectMeshLink(started.port, {
            machineId: 'owner-link', meshPort: '9001'
        });
        const attackerLink = await connectMeshLink(started.port, {
            machineId: 'attacker-link', meshPort: '9002'
        });
        track(ownerLink.ws);
        track(attackerLink.ws);
        const payload = { name: 'Remote', publicKey: remote.publicKey, discoverable: true };
        ownerLink.ws.send(JSON.stringify({
            type: 'peer-joined',
            payload: {
                ...payload,
                id: 'owned-route',
                proof: await remote.sign({
                    type: 'identify',
                    challenge: 'cd'.repeat(32),
                    at: Date.now(),
                    payload
                })
            }
        }));
        await waitFor(() => client.messages.find(
            (m) => m.type === 'peer-joined' && m.payload.id === 'owned-route'),
        'the owner link never announced its route');

        attackerLink.ws.send(JSON.stringify({
            type: 'direct-message',
            from: 'owned-route',
            targetId: client.id,
            data: { type: 'spoof', text: 'must not arrive' }
        }));
        attackerLink.ws.send(JSON.stringify({
            type: 'peer-left', payload: { id: 'owned-route' }
        }));
        await new Promise((resolve) => setTimeout(resolve, 250));
        assert.equal(client.messages.some(
            (m) => m.type === 'direct-message' && m.data?.text === 'must not arrive'), false);
        assert.equal(client.messages.some(
            (m) => m.type === 'peer-left' && m.payload.id === 'owned-route'), false);
    });
});
