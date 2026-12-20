// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { WebSocket } from 'ws';

import {
    PUBLIC_MESH_PATH,
    PUBLIC_MESH_PROTOCOL_VERSIONS,
    PublicMeshError,
    PublicMeshManager,
    canonicalTranscript
} from '../server/public-mesh.js';
import {
    ServerIdentityService,
    canonicalClaim,
    sha256Hex,
    OWNERSHIP_REQUEST_TYPE
} from '../server/server-identity.js';

const subtle = crypto.webcrypto.subtle;

async function createProfile() {
    const pair = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const raw = await subtle.exportKey('raw', pair.publicKey);
    return {
        publicKey: Buffer.from(raw).toString('hex'),
        async sign(data) {
            const signature = await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey,
                new TextEncoder().encode(JSON.stringify(data)));
            return Buffer.from(signature).toString('hex');
        }
    };
}

async function claimServer(service, profile) {
    const claim = canonicalClaim({
        serverPublicKey: service.publicKeyHex,
        ownerPublicKey: profile.publicKey,
        generation: 1,
        issuedAt: Date.now(),
        validUntil: Date.now() + 30 * 24 * 60 * 60 * 1000
    });
    const challenge = service.issueChallenge();
    const request = {
        type: OWNERSHIP_REQUEST_TYPE,
        action: 'claim',
        challenge,
        at: Date.now(),
        body: { claimHash: sha256Hex(JSON.stringify(claim)) }
    };
    return await service.applyClaim({
        claim,
        ownerSignature: await profile.sign(claim),
        requestProof: {
            data: request,
            signature: await profile.sign(request),
            signer: profile.publicKey
        }
    });
}

// A minimal P2PManager stand-in: records what the mesh admits, without UDP,
// timers, or real relaying.
function fakeP2P() {
    return {
        adopted: [],
        remembered: [],
        forgotten: [],
        publicDialer: null,
        adoptAuthenticatedPeer(ws, info) {
            this.adopted.push({ ws, info });
            return `${info.machineId}:${info.port}`;
        },
        rememberPublicServer(info, input) {
            this.remembered.push({ info, input });
        },
        forgetPublicServer(key) {
            this.forgotten.push(key);
        }
    };
}

async function createMesh(t, { machineId, port, claimOwner = null } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grid-public-mesh-'));
    const identity = await ServerIdentityService.load(dir, { machineId });
    if (claimOwner) await claimServer(identity, claimOwner);
    const p2p = fakeP2P();
    const mesh = new PublicMeshManager({
        identity,
        p2p,
        machineId,
        serverPort: port,
        dataDir: dir
    });
    t.after(async () => {
        await mesh.stop();
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* gone */ }
    });
    return { mesh, identity, p2p, dir };
}

// Inbound admission requires an invite or a prior decision to trust that
// server, so a test that expects a connection to succeed has to say which.
function allowInbound(listener, dialer) {
    listener.identity.allowServer(dialer.identity.publicKeyHex, { label: 'test' });
}

function openRawSocket(port, headers = {}) {
    return new WebSocket(`wss://127.0.0.1:${port}${PUBLIC_MESH_PATH}`, {
        rejectUnauthorized: false,
        headers
    });
}

function once(ws, event, timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${event}`)), timeoutMs);
        timer.unref?.();
        ws.once(event, (...args) => { clearTimeout(timer); resolve(args); });
    });
}

async function fetchJson(url) {
    const response = await fetch(url, { headers: { Accept: 'application/json' } });
    return { status: response.status, body: await response.text() };
}

test('an authenticated dial admits the socket and reports the owner', async (t) => {
    const alice = await createProfile();
    const listener = await createMesh(t, { machineId: 'srv-a', port: 3121, claimOwner: alice });
    const dialer = await createMesh(t, { machineId: 'srv-b', port: 3122 });
    const { port } = await listener.mesh.configure({ enabled: true, port: 0 });
    allowInbound(listener, dialer);

    const result = await dialer.mesh.connect(`127.0.0.1:${port}`, { allowPrivate: true });
    assert.ok(result.pending, 'a fresh server is held for the renderer trust decision');
    assert.equal(result.summary.serverPublicKey, listener.identity.publicKeyHex);
    assert.equal(result.summary.ownerPublicKey, alice.publicKey);
    assert.equal(result.summary.claimState, 'valid');
    assert.equal(result.summary.fingerprint, listener.identity.fingerprint);
    assert.equal(result.transport.tls, 'grid-bound');
    assert.equal(dialer.p2p.adopted.length, 0, 'nothing joins the mesh before confirmation');

    const completed = dialer.mesh.complete(result.pending, true);
    assert.equal(completed.connected, true);
    assert.equal(completed.peerId, 'srv-a:3121');
    assert.equal(dialer.p2p.adopted.length, 1);
    assert.equal(dialer.p2p.adopted[0].info.machineId, 'srv-a');
    assert.equal(dialer.p2p.adopted[0].info.publicTransport, true);
    assert.equal(listener.p2p.adopted.length, 1, 'the listener admits its side too');
});

test('declining a pending connection closes it without joining the mesh', async (t) => {
    const listener = await createMesh(t, { machineId: 'srv-a', port: 3121 });
    const dialer = await createMesh(t, { machineId: 'srv-b', port: 3122 });
    const { port } = await listener.mesh.configure({ enabled: true, port: 0 });

    allowInbound(listener, dialer);
    const result = await dialer.mesh.connect(`127.0.0.1:${port}`, { allowPrivate: true });
    assert.equal(result.summary.claimState, 'unclaimed');
    const outcome = dialer.mesh.complete(result.pending, false);
    assert.equal(outcome.connected, false);
    assert.equal(dialer.p2p.adopted.length, 0);
    assert.throws(() => dialer.mesh.complete(result.pending, true), /no longer waiting/);
});

test('a forged x-grid-p2p header never reaches the mesh', async (t) => {
    const listener = await createMesh(t, { machineId: 'srv-a', port: 3121 });
    const { port } = await listener.mesh.configure({ enabled: true, port: 0 });

    const ws = openRawSocket(port, {
        'x-grid-p2p': 'true',
        'x-grid-machine-id': 'attacker',
        'x-grid-port': '9999'
    });
    await once(ws, 'open');
    // The socket exists at the WebSocket layer but has proved nothing, so it
    // is not in the peer table and gets closed when it fails the handshake.
    assert.equal(listener.p2p.adopted.length, 0);
    ws.send(JSON.stringify({ type: 'hello', versions: [1], nonce: 'x' }));
    const [code] = await once(ws, 'close');
    assert.equal(code, 4400);
    assert.equal(listener.p2p.adopted.length, 0);
});

test('a peer that cannot sign the transcript is rejected', async (t) => {
    const listener = await createMesh(t, { machineId: 'srv-a', port: 3121 });
    const impostor = await createProfile();
    const { port } = await listener.mesh.configure({ enabled: true, port: 0 });

    const ws = openRawSocket(port);
    await once(ws, 'open');
    ws.send(JSON.stringify({
        type: 'hello',
        versions: PUBLIC_MESH_PROTOCOL_VERSIONS,
        nonce: crypto.randomBytes(32).toString('hex'),
        // A well-formed key the sender does not hold the private half of.
        serverPublicKey: impostor.publicKey,
        machineId: 'impostor',
        port: 4312
    }));
    const [raw] = await once(ws, 'message');
    const hello = JSON.parse(raw.toString());
    assert.equal(hello.type, 'hello');
    // Sign garbage instead of the transcript.
    ws.send(JSON.stringify({
        type: 'join',
        signature: 'ab'.repeat(64),
        identity: null
    }));
    const [code] = await once(ws, 'close');
    assert.equal(code, 4401, 'a failed identity proof closes with the auth code');
    assert.equal(listener.p2p.adopted.length, 0);
});

test('a replayed transcript signature from another session is rejected', async (t) => {
    const listener = await createMesh(t, { machineId: 'srv-a', port: 3121 });
    const peer = await createMesh(t, { machineId: 'srv-b', port: 3122 });
    const { port } = await listener.mesh.configure({ enabled: true, port: 0 });

    // Capture a genuine signature from one handshake…
    const first = openRawSocket(port);
    await once(first, 'open');
    const clientNonce = crypto.randomBytes(32).toString('hex');
    first.send(JSON.stringify({
        type: 'hello',
        versions: PUBLIC_MESH_PROTOCOL_VERSIONS,
        nonce: clientNonce,
        serverPublicKey: peer.identity.publicKeyHex,
        machineId: 'srv-b',
        port: 3122
    }));
    const [rawFirst] = await once(first, 'message');
    const helloFirst = JSON.parse(rawFirst.toString());
    const transcript = canonicalTranscript({
        v: helloFirst.v,
        clientNonce,
        serverNonce: helloFirst.nonce,
        clientKey: peer.identity.publicKeyHex,
        serverKey: listener.identity.publicKeyHex,
        tlsBinding: helloFirst.tlsFingerprint
    });
    const goodSignature = await peer.identity.sign(transcript);
    first.close();

    // …and replay it against a second handshake, whose server nonce differs.
    const second = openRawSocket(port);
    await once(second, 'open');
    second.send(JSON.stringify({
        type: 'hello',
        versions: PUBLIC_MESH_PROTOCOL_VERSIONS,
        nonce: clientNonce,
        serverPublicKey: peer.identity.publicKeyHex,
        machineId: 'srv-b',
        port: 3122
    }));
    const [rawSecond] = await once(second, 'message');
    const helloSecond = JSON.parse(rawSecond.toString());
    assert.notEqual(helloSecond.nonce, helloFirst.nonce, 'each handshake must use a fresh nonce');
    second.send(JSON.stringify({ type: 'join', signature: goodSignature, identity: null }));
    const [code] = await once(second, 'close');
    assert.equal(code, 4401);
});

test('the listener refuses a version it does not speak and malformed hellos', async (t) => {
    const listener = await createMesh(t, { machineId: 'srv-a', port: 3121 });
    const peer = await createMesh(t, { machineId: 'srv-b', port: 3122 });
    const { port } = await listener.mesh.configure({ enabled: true, port: 0 });

    const ws = openRawSocket(port);
    await once(ws, 'open');
    ws.send(JSON.stringify({
        type: 'hello',
        versions: [99],
        nonce: crypto.randomBytes(32).toString('hex'),
        serverPublicKey: peer.identity.publicKeyHex,
        machineId: 'srv-b',
        port: 3122
    }));
    const [code] = await once(ws, 'close');
    assert.equal(code, 4400);

    const bad = openRawSocket(port);
    await once(bad, 'open');
    bad.send('not json at all');
    const [badCode] = await once(bad, 'close');
    assert.equal(badCode, 4400);
});

test('the public listener exposes only identity, health, and the mesh path', async (t) => {
    const listener = await createMesh(t, { machineId: 'srv-a', port: 3121 });
    const { port } = await listener.mesh.configure({ enabled: true, port: 0 });
    const base = `https://127.0.0.1:${port}`;
    const previous = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    t.after(() => {
        if (previous === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
        else process.env.NODE_TLS_REJECT_UNAUTHORIZED = previous;
    });

    const identity = await fetchJson(`${base}/api/public/identity`);
    assert.equal(identity.status, 200);
    const doc = JSON.parse(identity.body);
    assert.equal(doc.grid, 'public-mesh');
    assert.deepEqual(doc.versions, PUBLIC_MESH_PROTOCOL_VERSIONS);
    assert.equal(doc.fingerprint, listener.identity.fingerprint);
    // The identity document must not leak the private key or claim internals.
    assert.ok(!identity.body.includes('privateKey'));

    assert.equal((await fetchJson(`${base}/healthz`)).status, 200);

    // Every renderer, storage, profile, update, feedback, and admin route is
    // absent from this listener — public exposure cannot widen them.
    for (const route of [
        '/api/storage/list',
        '/api/storage/load/profile_index.json',
        '/api/app-settings',
        '/api/update/status',
        '/api/feedback/status',
        '/api/network/identity',
        '/api/server-identity',
        '/index.html'
    ]) {
        const response = await fetchJson(`${base}${route}`);
        assert.equal(response.status, 404, `${route} must not exist on the public listener`);
    }
});

test('a blocked owner or server is refused at the listener', async (t) => {
    const alice = await createProfile();
    const listener = await createMesh(t, { machineId: 'srv-a', port: 3121 });
    const dialer = await createMesh(t, { machineId: 'srv-b', port: 3122, claimOwner: alice });
    const { port } = await listener.mesh.configure({ enabled: true, port: 0 });

    allowInbound(listener, dialer);
    listener.identity.setBlockedKeys({ blockedOwners: [alice.publicKey] });
    await assert.rejects(
        dialer.mesh.connect(`127.0.0.1:${port}`, { allowPrivate: true }),
        (error) => error instanceof PublicMeshError && /refused/i.test(error.message)
    );
    assert.equal(listener.p2p.adopted.length, 0);

    listener.identity.setBlockedKeys({ blockedOwners: [], blockedServers: [dialer.identity.publicKeyHex] });
    await assert.rejects(
        dialer.mesh.connect(`127.0.0.1:${port}`, { allowPrivate: true }),
        (error) => error instanceof PublicMeshError
    );
});

test('pairing invites gate an unclaimed server and are single use', async (t) => {
    const listener = await createMesh(t, { machineId: 'srv-a', port: 3121 });
    const dialer = await createMesh(t, { machineId: 'srv-b', port: 3122 });
    const { port } = await listener.mesh.configure({ enabled: true, port: 0 });
    const invite = listener.identity.createInvite();

    const result = await dialer.mesh.connect(`127.0.0.1:${port}`, {
        allowPrivate: true,
        inviteToken: invite.token,
        expectedFingerprint: invite.fingerprint
    });
    assert.equal(result.invited, true);
    dialer.mesh.complete(result.pending, true);

    await assert.rejects(
        dialer.mesh.connect(`127.0.0.1:${port}`, { allowPrivate: true, inviteToken: invite.token }),
        (error) => /refused|invite/i.test(error.message)
    );
});

test('a wrong invite fingerprint aborts before admission', async (t) => {
    const listener = await createMesh(t, { machineId: 'srv-a', port: 3121 });
    const dialer = await createMesh(t, { machineId: 'srv-b', port: 3122 });
    const { port } = await listener.mesh.configure({ enabled: true, port: 0 });

    allowInbound(listener, dialer);
    await assert.rejects(
        dialer.mesh.connect(`127.0.0.1:${port}`, {
            allowPrivate: true,
            expectedFingerprint: 'f'.repeat(64)
        }),
        /does not match the invite or saved fingerprint/
    );
    assert.equal(dialer.p2p.adopted.length, 0);
});

test('an unexpected server identity key aborts the redial path', async (t) => {
    const listener = await createMesh(t, { machineId: 'srv-a', port: 3121 });
    const dialer = await createMesh(t, { machineId: 'srv-b', port: 3122 });
    const { port } = await listener.mesh.configure({ enabled: true, port: 0 });

    allowInbound(listener, dialer);
    await assert.rejects(
        dialer.mesh.connect(`127.0.0.1:${port}`, {
            allowPrivate: true,
            autoAdmit: true,
            expectedServerKey: `04${'b'.repeat(128)}`
        }),
        (error) => error.status === 409 && /identity key has changed/.test(error.message)
    );
    assert.equal(dialer.p2p.adopted.length, 0);
});

test('a server cannot connect to itself', async (t) => {
    const mesh = await createMesh(t, { machineId: 'srv-a', port: 3121 });
    const { port } = await mesh.mesh.configure({ enabled: true, port: 0 });
    // Either side may notice first: the listener sees its own key in the
    // hello, and the dialer sees its own key in the reply.
    await assert.rejects(
        mesh.mesh.connect(`127.0.0.1:${port}`, { allowPrivate: true }),
        /this Grid server|is this server/
    );
    assert.equal(mesh.p2p.adopted.length, 0);
});

test('duplicate links from one server key are refused', async (t) => {
    const listener = await createMesh(t, { machineId: 'srv-a', port: 3121 });
    const dialer = await createMesh(t, { machineId: 'srv-b', port: 3122 });
    const { port } = await listener.mesh.configure({ enabled: true, port: 0 });

    allowInbound(listener, dialer);
    const first = await dialer.mesh.connect(`127.0.0.1:${port}`, { allowPrivate: true });
    dialer.mesh.complete(first.pending, true);
    await assert.rejects(
        dialer.mesh.connect(`127.0.0.1:${port}`, { allowPrivate: true }),
        (error) => error instanceof PublicMeshError
    );
});

// Completing the handshake proves WHO is calling, not that this machine
// wants to talk to them — and on an inbound connection there is no user to
// ask. Without this gate anyone who can reach the port joins the mesh.
test('an unsolicited inbound connection is refused', async (t) => {
    const listener = await createMesh(t, { machineId: 'srv-a', port: 3121 });
    const stranger = await createMesh(t, { machineId: 'srv-x', port: 3199 });
    const { port } = await listener.mesh.configure({ enabled: true, port: 0 });

    await assert.rejects(
        stranger.mesh.connect(`127.0.0.1:${port}`, { allowPrivate: true }),
        (error) => error instanceof PublicMeshError
            && /does not accept unsolicited connections/.test(error.message)
    );
    assert.equal(listener.p2p.adopted.length, 0);
    assert.equal(listener.mesh.authenticatedByKey.size, 0);
});

test('redeeming an invite also authorizes the peer to call back', async (t) => {
    const listener = await createMesh(t, { machineId: 'srv-a', port: 3121 });
    const dialer = await createMesh(t, { machineId: 'srv-b', port: 3122 });
    const { port } = await listener.mesh.configure({ enabled: true, port: 0 });
    const invite = listener.identity.createInvite();

    assert.equal(listener.identity.isServerAllowed(dialer.identity.publicKeyHex), false);
    const paired = await dialer.mesh.connect(`127.0.0.1:${port}`, {
        allowPrivate: true, inviteToken: invite.token
    });
    dialer.mesh.complete(paired.pending, true);
    assert.equal(listener.identity.isServerAllowed(dialer.identity.publicKeyHex), true,
        'a paired peer must be able to re-establish a dropped link');

    // Which means a later connection needs no second invite.
    listener.mesh.dropAuthenticatedPeers('test');
    await new Promise((resolve) => setTimeout(resolve, 50));
    const again = await dialer.mesh.connect(`127.0.0.1:${port}`, { allowPrivate: true });
    assert.ok(again.pending || again.connected);
});

test('trusting a server outbound authorizes it to call back', async (t) => {
    const listener = await createMesh(t, { machineId: 'srv-a', port: 3121 });
    const dialer = await createMesh(t, { machineId: 'srv-b', port: 3122 });
    const { port: listenerPort } = await listener.mesh.configure({ enabled: true, port: 0 });
    const { port: dialerPort } = await dialer.mesh.configure({ enabled: true, port: 0 });
    allowInbound(listener, dialer);

    // The dialer accepts the listener outbound...
    const result = await dialer.mesh.connect(`127.0.0.1:${listenerPort}`, { allowPrivate: true });
    dialer.mesh.complete(result.pending, true);
    // ...which is what lets the listener reach the dialer later.
    assert.equal(dialer.identity.isServerAllowed(listener.identity.publicKeyHex), true);

    // Drop the live link first: one link per server key, so the reverse dial
    // would otherwise be refused as a duplicate rather than by the gate.
    listener.mesh.dropAuthenticatedPeers('test');
    dialer.mesh.dropAuthenticatedPeers('test');
    await new Promise((resolve) => setTimeout(resolve, 50));

    const back = await listener.mesh.connect(`127.0.0.1:${dialerPort}`, { allowPrivate: true });
    assert.ok(back.pending, 'the previously trusted peer is admitted for a trust decision');
});

test('a redial refuses a server whose owner changed', async (t) => {
    const alice = await createProfile();
    const listener = await createMesh(t, { machineId: 'srv-a', port: 3121, claimOwner: alice });
    const dialer = await createMesh(t, { machineId: 'srv-b', port: 3122 });
    const { port } = await listener.mesh.configure({ enabled: true, port: 0 });
    allowInbound(listener, dialer);

    // An automatic redial that finds a different owner must refuse rather
    // than silently reconnect — the user never saw this ownership.
    await assert.rejects(
        dialer.mesh.connect(`127.0.0.1:${port}`, {
            allowPrivate: true,
            autoAdmit: true,
            expectedServerKey: listener.identity.publicKeyHex,
            expectedOwner: `04${'9'.repeat(128)}`
        }),
        (error) => error.status === 409 && /owner has changed/.test(error.message)
    );
    assert.equal(dialer.p2p.adopted.length, 0);

    // A rolled-back generation is refused the same way.
    await assert.rejects(
        dialer.mesh.connect(`127.0.0.1:${port}`, {
            allowPrivate: true,
            autoAdmit: true,
            expectedServerKey: listener.identity.publicKeyHex,
            expectedOwner: alice.publicKey,
            expectedGeneration: 5
        }),
        (error) => error.status === 409 && /older ownership claim/.test(error.message)
    );

    // The matching owner and generation still reconnect.
    const ok = await dialer.mesh.connect(`127.0.0.1:${port}`, {
        allowPrivate: true,
        autoAdmit: true,
        expectedServerKey: listener.identity.publicKeyHex,
        expectedOwner: alice.publicKey,
        expectedGeneration: 1
    });
    assert.equal(ok.connected, true);
});

// The redial ownership check is only real if the ownership actually survives
// into the record the redial reads. An earlier version threaded it through
// _admit but dropped it in rememberPublicServer, so every redial compared
// against undefined and admitted anything — the check existed and did
// nothing. This drives the recorded path rather than passing the expectation
// in by hand.
test('a redial reads the ownership recorded at admission', async (t) => {
    const alice = await createProfile();
    const listener = await createMesh(t, { machineId: 'srv-a', port: 3121, claimOwner: alice });
    const dialer = await createMesh(t, { machineId: 'srv-b', port: 3122 });
    const { port } = await listener.mesh.configure({ enabled: true, port: 0 });
    allowInbound(listener, dialer);

    const result = await dialer.mesh.connect(`127.0.0.1:${port}`, { allowPrivate: true });
    dialer.mesh.complete(result.pending, true);

    assert.equal(dialer.p2p.remembered.length, 1);
    const recorded = dialer.p2p.remembered[0].info;
    assert.equal(recorded.serverPublicKey, listener.identity.publicKeyHex);
    assert.equal(recorded.ownerPublicKey, alice.publicKey,
        'the redial has nothing to compare against unless the owner is recorded');
    assert.equal(recorded.generation, 1);
});

// Keying public peers by identity means the prune sweep has to look them up
// under that key too. Checking machineId:port instead makes every healthy
// public link look dead, and the sweep then opens a TLS connection every
// interval only to have it refused as a duplicate.
test('the prune sweep leaves a healthy public link alone', async (t) => {
    const { P2PManager, publicPeerId } = await import('../server/p2p.js');
    const p2p = new P2PManager('srv-b', 3122, null);
    t.after(() => p2p.stop());

    const serverKey = `04${'c'.repeat(128)}`;
    p2p.rememberPublicServer(
        { machineId: 'srv-a', port: 3121, serverPublicKey: serverKey, ownerPublicKey: null, generation: 1 },
        '203.0.113.20:4312');

    // A live socket under the key the admission path actually uses.
    p2p.peers.set(publicPeerId(serverKey), {
        ws: { readyState: 1 },
        machineId: 'srv-a',
        port: 3121,
        queue: []
    });

    let redials = 0;
    p2p.publicDialer = () => { redials += 1; };
    for (const record of p2p.knownServers.values()) p2p._redialIfLinkLost(record);
    assert.equal(redials, 0, 'a healthy public link must not be redialed');

    // And a dead one still is.
    p2p.peers.delete(publicPeerId(serverKey));
    for (const record of p2p.knownServers.values()) p2p._redialIfLinkLost(record);
    assert.equal(redials, 1);
});

test('an authenticated public peer is keyed by its proven identity', async (t) => {
    const listener = await createMesh(t, { machineId: 'srv-a', port: 3121 });
    const dialer = await createMesh(t, { machineId: 'srv-b', port: 3122 });
    const { port } = await listener.mesh.configure({ enabled: true, port: 0 });
    allowInbound(listener, dialer);

    const result = await dialer.mesh.connect(`127.0.0.1:${port}`, { allowPrivate: true });
    dialer.mesh.complete(result.pending, true);

    // The machine id a peer sends is self-asserted, so it must not be what
    // the peer table keys on — otherwise a public peer could name itself
    // after a LAN peer and take over its entry.
    const adopted = dialer.p2p.adopted[0].info;
    assert.equal(adopted.serverPublicKey, listener.identity.publicKeyHex);
    assert.equal(adopted.publicTransport, true);
});

test('private and unroutable endpoints are refused on the public path', async (t) => {
    const dialer = await createMesh(t, { machineId: 'srv-b', port: 3122 });
    for (const [address, pattern] of [
        ['192.168.1.7:4312', /private address/],
        ['127.0.0.1:4312', /private address/],
        ['203.0.113.20:4312', /reserved address/],
        ['ws://grid.example.com', /without a URL scheme/],
        ['grid.example.com/path', /without a path/]
    ]) {
        await assert.rejects(
            dialer.mesh.connect(address),
            (error) => error instanceof PublicMeshError && error.status === 400 && pattern.test(error.message),
            `${address} should be refused`
        );
    }
});

// The raw-IP path deliberately accepts a self-signed certificate and leans on
// the Grid identity proof instead. The DNS path must NOT inherit that
// leniency: a hostname is exactly the case a public CA can vouch for, and
// accepting an untrusted certificate there would hand a network attacker the
// TLS layer before the application handshake ever runs.
// Driven at _openTlsSocket rather than through connect(), because the
// resolver correctly refuses to point a DNS name at a private address — so
// the only way to reach this branch with a real listener is to hand it the
// pinned endpoint directly. The property under test is the TLS branch, not
// the resolver: a DNS endpoint must validate against the public trust store.
test('a DNS endpoint requires a publicly trusted certificate', async (t) => {
    const listener = await createMesh(t, { machineId: 'srv-a', port: 3121 });
    const dialer = await createMesh(t, { machineId: 'srv-b', port: 3122 });
    const { port } = await listener.mesh.configure({ enabled: true, port: 0 });

    const dnsEndpoint = {
        input: `grid.example.com:${port}`,
        kind: 'dns',
        hostname: 'grid.example.com',
        port,
        explicitPort: true,
        display: `grid.example.com:${port}`,
        mode: 'public',
        addresses: ['127.0.0.1'],
        pinnedAddress: '127.0.0.1'
    };
    await assert.rejects(
        dialer.mesh._openTlsSocket(dnsEndpoint),
        (error) => {
            assert.ok(error instanceof PublicMeshError);
            assert.match(error.message, /certificate|TLS/i);
            return true;
        },
        'a self-signed certificate must not satisfy a DNS endpoint'
    );
    assert.equal(listener.mesh.authenticatedByKey.size, 0);

    // The same listener and the same certificate ARE acceptable for a raw-IP
    // endpoint, where the Grid identity proof carries authentication instead.
    const ipEndpoint = { ...dnsEndpoint, kind: 'ipv4', hostname: '127.0.0.1', display: `127.0.0.1:${port}` };
    const opened = await dialer.mesh._openTlsSocket(ipEndpoint);
    assert.equal(opened.webpki, false);
    assert.match(opened.observedTlsFingerprint, /^[0-9a-f]{64}$/);
    opened.ws.close();
});

test('a DNS endpoint whose answers are not all public never dials', async (t) => {
    const dialer = await createMesh(t, { machineId: 'srv-b', port: 3122 });
    await assert.rejects(
        dialer.mesh.connect('rebind.example.com:4312', {
            lookup: async () => [
                { address: '8.8.8.8', family: 4 },
                { address: '127.0.0.1', family: 4 }
            ]
        }),
        (error) => error.status === 400 && /does not resolve to a public address/.test(error.message)
    );
});

test('the listener stops cleanly and stops answering', async (t) => {
    const listener = await createMesh(t, { machineId: 'srv-a', port: 3121 });
    const { port } = await listener.mesh.configure({ enabled: true, port: 0 });
    assert.equal(listener.mesh.status().enabled, true);
    await listener.mesh.configure({ enabled: false });
    assert.equal(listener.mesh.status().enabled, false);

    const dialer = await createMesh(t, { machineId: 'srv-b', port: 3122 });
    await assert.rejects(
        dialer.mesh.connect(`127.0.0.1:${port}`, { allowPrivate: true }),
        (error) => error instanceof PublicMeshError
    );
});

// The listener MUST hold its own certificate. If it could not attest one,
// the transcript would carry no channel binding, and an attacker who
// terminated TLS in the middle could relay the real server's signature
// verbatim: it would sign the victim's nonce and key, which the attacker
// forwards unchanged. Both sides would complete the handshake around the
// attacker. That is why there is no proxy-terminated mode, and why a
// listener that presents no fingerprint is refused rather than trusted.
test('the listener always attests a real certificate', async (t) => {
    const listener = await createMesh(t, { machineId: 'srv-a', port: 3121 });
    const status = await listener.mesh.configure({ enabled: true, port: 0 });
    assert.match(status.tlsFingerprint, /^[0-9a-f]{64}$/);
    assert.equal(status.proxy, undefined, 'proxy-terminated TLS is not a supported mode');

    // A dialer must refuse a listener that omits the fingerprint, since that
    // is exactly the shape a relay would present.
    const dialer = await createMesh(t, { machineId: 'srv-b', port: 3122 });
    const original = listener.mesh.listenerFingerprint;
    listener.mesh.listenerFingerprint = null;
    allowInbound(listener, dialer);
    await assert.rejects(
        dialer.mesh.connect(`127.0.0.1:${status.port}`, { allowPrivate: true }),
        (error) => error instanceof PublicMeshError
            && /did not attest its TLS certificate/.test(error.message)
    );
    listener.mesh.listenerFingerprint = original;
    assert.equal(dialer.p2p.adopted.length, 0);
});

test('a relayed transcript signature cannot authenticate a man in the middle', async (t) => {
    const listener = await createMesh(t, { machineId: 'srv-a', port: 3121 });
    const relay = await createMesh(t, { machineId: 'srv-m', port: 3199 });
    const { port } = await listener.mesh.configure({ enabled: true, port: 0 });
    allowInbound(listener, relay);

    // The relay opens its own connection and captures the real server's
    // signature over a transcript naming a victim's nonce and key.
    const victimNonce = crypto.randomBytes(32).toString('hex');
    const victimKey = relay.identity.publicKeyHex;
    const ws = openRawSocket(port);
    await once(ws, 'open');
    ws.send(JSON.stringify({
        type: 'hello',
        versions: PUBLIC_MESH_PROTOCOL_VERSIONS,
        nonce: victimNonce,
        serverPublicKey: victimKey,
        machineId: 'srv-m',
        port: 3199
    }));
    const [raw] = await once(ws, 'message');
    const hello = JSON.parse(raw.toString());
    ws.close();

    // The captured signature is over the LISTENER's certificate fingerprint.
    // A victim reaching a relay observes the RELAY's certificate, so the
    // transcript it builds differs and the signature does not verify.
    const asVictimWouldBuild = canonicalTranscript({
        v: hello.v,
        clientNonce: victimNonce,
        serverNonce: hello.nonce,
        clientKey: victimKey,
        serverKey: listener.identity.publicKeyHex,
        tlsBinding: 'a'.repeat(64) // whatever certificate the relay serves
    });
    const { verifySignedObject } = await import('../server/server-identity.js');
    assert.equal(
        await verifySignedObject(listener.identity.publicKeyHex, asVictimWouldBuild, hello.signature),
        false,
        'a signature bound to the real certificate must not verify under another one'
    );

    // And it does verify under the real fingerprint, proving the test is
    // exercising the binding rather than a malformed transcript.
    const genuine = canonicalTranscript({
        v: hello.v,
        clientNonce: victimNonce,
        serverNonce: hello.nonce,
        clientKey: victimKey,
        serverKey: listener.identity.publicKeyHex,
        tlsBinding: hello.tlsFingerprint
    });
    assert.equal(
        await verifySignedObject(listener.identity.publicKeyHex, genuine, hello.signature),
        true);
});

test('blocks applied after admission drop the live link', async (t) => {
    const alice = await createProfile();
    const listener = await createMesh(t, { machineId: 'srv-a', port: 3121 });
    const dialer = await createMesh(t, { machineId: 'srv-b', port: 3122, claimOwner: alice });
    const { port } = await listener.mesh.configure({ enabled: true, port: 0 });

    allowInbound(listener, dialer);
    const result = await dialer.mesh.connect(`127.0.0.1:${port}`, { allowPrivate: true });
    dialer.mesh.complete(result.pending, true);
    assert.equal(listener.mesh.authenticatedByKey.size, 1);

    listener.identity.setBlockedKeys({ blockedOwners: [alice.publicKey] });
    listener.mesh.enforceBlocks();
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(listener.mesh.authenticatedByKey.size, 0);
    assert.ok(listener.p2p.forgotten.length >= 1);
});

test('an invite fingerprint is checked before its bearer token is sent', async (t) => {
    const intended = await createMesh(t, { machineId: 'srv-intended', port: 3131 });
    const malicious = await createMesh(t, { machineId: 'srv-malicious', port: 3132 });
    const dialer = await createMesh(t, { machineId: 'srv-dialer', port: 3133 });
    const { port } = await malicious.mesh.configure({ enabled: true, port: 0 });
    const invite = intended.identity.createInvite();
    let captured = null;
    malicious.identity.consumeInvite = (token) => {
        captured = token;
        return false;
    };

    await assert.rejects(
        dialer.mesh.connect(`127.0.0.1:${port}`, {
            allowPrivate: true,
            inviteToken: invite.token,
            expectedFingerprint: invite.fingerprint
        }),
        /identity does not match/
    );
    assert.equal(captured, null, 'a wrong server must never receive the invite token');
    assert.equal(intended.identity.consumeInvite(invite.token), true,
        'the intended server invite must remain unused');
});

test('invalid replacement TLS settings leave the working listener online', async (t) => {
    const listener = await createMesh(t, { machineId: 'srv-a', port: 3121 });
    const before = await listener.mesh.configure({ enabled: true, port: 0 });
    await assert.rejects(listener.mesh.configure({
        enabled: true,
        port: before.port,
        certPath: '/definitely/missing/cert.pem',
        keyPath: '/definitely/missing/key.pem'
    }), /Could not load public mesh TLS/);
    const after = listener.mesh.status();
    assert.equal(after.enabled, true);
    assert.equal(after.port, before.port);
});

test('public disconnect pauses retries and inbound admission until an explicit confirmed connect', async t => {
    const { P2PManager, publicPeerId } = await import('../server/p2p.js');
    const listener = await createMesh(t, { machineId: 'srv-pause-a', port: 3121 });
    const dialer = await createMesh(t, { machineId: 'srv-pause-b', port: 3122 });
    const p2p = new P2PManager('srv-pause-b', 3122, null);
    t.after(() => p2p.stop());
    dialer.mesh.p2p = p2p;
    const { port } = await listener.mesh.configure({ enabled: true, port: 0 });
    allowInbound(listener, dialer);
    const first = await dialer.mesh.connect(`127.0.0.1:${port}`, { allowPrivate: true });
    dialer.mesh.complete(first.pending, true);
    const key = listener.identity.publicKeyHex, id = publicPeerId(key);
    assert.equal(p2p.getConnections()[0].transport, 'public');
    assert.equal(p2p.getConnections()[0].address, `127.0.0.1:${port}`);
    assert.equal(p2p.disconnectPeer(id), true);
    let retries = 0;
    p2p.publicDialer = () => retries++;
    for (const record of p2p.knownServers.values()) p2p._redialIfLinkLost(record);
    assert.equal(retries, 0);
    let refused = false;
    assert.throws(() => dialer.mesh._admit({ readyState: 1, close() { refused = true; } }, {
        serverPublicKey: key, machineId: 'srv-pause-a', port: 3121, address: '127.0.0.1', inbound: true
    }), /paused/);
    assert.equal(refused, true);
    assert.equal(p2p.peers.size, 0);
    await new Promise(resolve => setTimeout(resolve, 60));
    const second = await dialer.mesh.connect(`127.0.0.1:${port}`, { allowPrivate: true });
    dialer.mesh.complete(second.pending, true);
    assert.equal(p2p.pausedConnections.size, 0);
    assert.equal(p2p.getConnections()[0].status, 'connected');
    assert.equal(dialer.identity.listTrustedServers().length, 1, 'disconnect preserved the existing trust pin');
});
