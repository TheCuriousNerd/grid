// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { signedRequest } from './helpers/server-owner.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { webcrypto } from 'node:crypto';
import crypto from 'node:crypto';

import { WebSocket } from 'ws';

import { startServer } from '../server/server.js';
import { sha256Hex } from '../server/server-identity.js';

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

// Upgraded WebSockets detach from the HTTP server's tracking, so a noServer
// wss outlives server.close(). Closing it first is what lets the process
// exit — the same order test/network-mesh-routing.test.mjs uses.
async function closeServer(instance) {
    if (!instance?.server) return;
    for (const socket of instance.wss.clients) {
        try { socket.terminate(); } catch { /* already closed */ }
    }
    await new Promise((resolve) => instance.wss.close(resolve));
    await new Promise((resolve) => instance.server.close(resolve));
}

// Stands in for an unlocked profile vault, using the same wire formats.
async function createProfile() {
    const pair = await webcrypto.subtle.generateKey(
        { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const raw = await webcrypto.subtle.exportKey('raw', pair.publicKey);
    return {
        publicKey: Buffer.from(raw).toString('hex'),
        async sign(data) {
            const signature = await webcrypto.subtle.sign(
                { name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey,
                new TextEncoder().encode(JSON.stringify(data)));
            return Buffer.from(signature).toString('hex');
        }
    };
}

function api(port, pathname) {
    return `http://127.0.0.1:${port}${pathname}`;
}

async function post(port, pathname, body, headers = {}) {
    const response = await fetch(api(port, pathname), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body ?? {})
    });
    return { status: response.status, body: await response.json().catch(() => null) };
}

async function get(port, pathname, headers = {}) {
    const response = await fetch(api(port, pathname), { headers });
    return { status: response.status, body: await response.json().catch(() => null) };
}

async function claimThroughRoutes(port, profile) {
    const identity = (await get(port, '/api/server-identity')).body;
    const issuedAt = Date.now();
    const claim = {
        type: 'grid-server-ownership-v1',
        serverPublicKey: identity.serverPublicKey,
        ownerPublicKey: profile.publicKey,
        generation: 1,
        issuedAt,
        validUntil: issuedAt + 30 * 24 * 60 * 60 * 1000
    };
    const { body: challengeBody } = await post(port, '/api/server-identity/challenge', {});
    const request = {
        type: 'grid-server-ownership-request-v1',
        action: 'claim',
        challenge: challengeBody.challenge,
        at: Date.now(),
        body: { claimHash: sha256Hex(JSON.stringify(claim)) }
    };
    return await post(port, '/api/server-identity/claim', {
        claim,
        ownerSignature: await profile.sign(claim),
        requestProof: {
            data: request,
            signature: await profile.sign(request),
            signer: profile.publicKey
        }
    });
}

async function startPair(t, { machineA = 'public-a', machineB = 'public-b' } = {}) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-public-routes-'));
    const dataA = path.join(root, 'a');
    const dataB = path.join(root, 'b');
    await fs.mkdir(dataA);
    await fs.mkdir(dataB);
    await fs.writeFile(path.join(dataA, '.machine_id'), machineA);
    await fs.writeFile(path.join(dataB, '.machine_id'), machineB);

    const previousNoUdp = process.env.GRID_P2P_NO_UDP;
    process.env.GRID_P2P_NO_UDP = 'true';
    let serverA = null;
    let serverB = null;
    t.after(async () => {
        await Promise.allSettled([closeServer(serverA), closeServer(serverB)]);
        await fs.rm(root, { recursive: true, force: true });
        if (previousNoUdp === undefined) delete process.env.GRID_P2P_NO_UDP;
        else process.env.GRID_P2P_NO_UDP = previousNoUdp;
    });

    const preferredPort = 34_000 + (process.pid % 6_000);
    serverA = await startServer(preferredPort, dataA);
    serverB = await startServer(serverA.port + 1, dataB);
    await waitFor(() => serverA.getP2P(), 'server A P2P did not start');
    await waitFor(() => serverB.getP2P(), 'server B P2P did not start');
    await waitFor(() => serverA.getPublicMesh?.(), 'server A public mesh did not start');
    await waitFor(() => serverB.getPublicMesh?.(), 'server B public mesh did not start');
    return { serverA, serverB, dataA, dataB, root };
}

test('a server identity exists at boot, is stable, and is owner-only on disk', async (t) => {
    const { serverA, dataA } = await startPair(t);
    const identity = await get(serverA.port, '/api/server-identity');
    assert.equal(identity.status, 200);
    assert.match(identity.body.serverPublicKey, /^04[0-9a-f]{128}$/);
    assert.match(identity.body.fingerprint, /^[0-9a-f]{64}$/);
    assert.equal(identity.body.claimState, 'unclaimed');
    assert.equal(identity.body.machineId, 'public-a');
    // The machine id is a routing label and must not be the identity.
    assert.notEqual(identity.body.serverPublicKey, identity.body.machineId);
    // No private key material may cross the HTTP boundary.
    assert.ok(!JSON.stringify(identity.body).includes('privateKey'));
    assert.ok(!JSON.stringify(identity.body).includes('"d"'));

    const keyFile = path.join(dataA, 'server_identity', 'identity.json');
    assert.ok(fsSync.existsSync(keyFile));
    if (process.platform !== 'win32') {
        assert.equal(fsSync.statSync(keyFile).mode & 0o777, 0o600);
    }
});

test('ownership mutations require a local origin and a valid signature', async (t) => {
    const { serverA } = await startPair(t);
    const profile = await createProfile();

    // A browser origin that is not loopback is refused before anything else.
    const foreign = await post(serverA.port, '/api/server-identity/challenge', {},
        { Origin: 'https://evil.example' });
    assert.equal(foreign.status, 403);
    const foreignClaim = await post(serverA.port, '/api/server-identity/claim', {},
        { Origin: 'https://evil.example' });
    assert.equal(foreignClaim.status, 403);
    // A proxied client arrives over loopback but carries proxy headers.
    const proxied = await post(serverA.port, '/api/server-identity/challenge', {},
        { 'X-Forwarded-For': '203.0.113.9' });
    assert.equal(proxied.status, 403);

    // A claim with no proof at all.
    const unsigned = await post(serverA.port, '/api/server-identity/claim', {
        claim: { type: 'grid-server-ownership-v1' }
    });
    assert.equal(unsigned.status, 400);

    const claimed = await claimThroughRoutes(serverA.port, profile);
    assert.equal(claimed.status, 200);
    assert.equal(claimed.body.record.claim.ownerPublicKey, profile.publicKey);

    const after = await get(serverA.port, '/api/server-identity');
    assert.equal(after.body.claimState, 'claimed');
    assert.equal(after.body.claim.claim.ownerPublicKey, profile.publicKey);

    // A second profile cannot take an owned server.
    const other = await createProfile();
    const stolen = await claimThroughRoutes(serverA.port, other);
    assert.equal(stolen.status, 409);
});

test('the public mesh is off by default and opt-in through app settings', async (t) => {
    const { serverA, dataA } = await startPair(t);
    const meshPort = serverA.port + 400;
    const identity = await get(serverA.port, '/api/server-identity');
    assert.equal(identity.body.publicMesh.enabled, false);
    assert.equal(identity.body.publicMeshSettings.enabled, false);

    const settings = await get(serverA.port, '/api/app-settings');
    assert.equal(settings.body.publicMesh.enabled, false);
    assert.equal(settings.body.publicMesh.listener.enabled, false);

    const enabled = await fetch(api(serverA.port, '/api/app-settings'), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ publicMesh: { enabled: true, port: meshPort } })
    });
    assert.equal(enabled.status, 200);
    const enabledBody = await enabled.json();
    assert.equal(enabledBody.publicMesh.enabled, true);
    assert.equal(enabledBody.publicMesh.listener.enabled, true);
    assert.equal(enabledBody.publicMesh.listener.port, meshPort);

    // The setting persists, so a forwarded port is still open after restart.
    const persisted = JSON.parse(await fs.readFile(path.join(dataA, 'app_settings.json'), 'utf-8'));
    assert.equal(persisted.publicMesh.enabled, true);
    assert.equal(persisted.publicMesh.port, meshPort);
    assert.equal(persisted.publicMesh.proxy, undefined,
        'proxy-terminated TLS is not a supported mode');

    const disabled = await fetch(api(serverA.port, '/api/app-settings'), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ publicMesh: { enabled: false, port: meshPort } })
    });
    assert.equal((await disabled.json()).publicMesh.listener.enabled, false);
    const afterDisable = JSON.parse(await fs.readFile(path.join(dataA, 'app_settings.json'), 'utf-8'));
    assert.equal(afterDisable.publicMesh.enabled, false);
});

test('a remote client cannot enable the public mesh', async (t) => {
    const { serverA } = await startPair(t);
    const response = await fetch(api(serverA.port, '/api/app-settings'), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Origin: 'https://phone.example' },
        body: JSON.stringify({ publicMesh: { enabled: true, port: 0 } })
    });
    assert.equal(response.status, 403);
    const identity = await get(serverA.port, '/api/server-identity');
    assert.equal(identity.body.publicMesh.enabled, false);
});

test('an invalid public mesh setting is rejected without half-applying', async (t) => {
    const { serverA } = await startPair(t);
    for (const publicMesh of [
        { enabled: true, port: 0 },
        { enabled: true, port: 0.5 },
        { enabled: true, port: 70000 },
        'yes',
        null
    ]) {
        const response = await fetch(api(serverA.port, '/api/app-settings'), {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ publicMesh })
        });
        assert.equal(response.status, 400, `${JSON.stringify(publicMesh)} should be refused`);
    }
    // A certificate path that cannot be read fails the request, and the
    // listener must not persist as enabled-but-broken.
    const badCert = await fetch(api(serverA.port, '/api/app-settings'), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            publicMesh: {
                enabled: true, port: serverA.port + 700,
                certPath: '/nonexistent/cert.pem', keyPath: '/nonexistent/key.pem'
            }
        })
    });
    assert.ok(badCert.status >= 400, 'an unreadable certificate must fail the request');
    const identity = await get(serverA.port, '/api/server-identity');
    assert.equal(identity.body.publicMeshSettings.enabled, false);
    assert.equal(identity.body.publicMesh.enabled, false);
});

test('two servers connect over the authenticated public path and join the mesh', async (t) => {
    const { serverA, serverB } = await startPair(t);
    const alice = await createProfile();
    await claimThroughRoutes(serverB.port, alice);

    const enable = await fetch(api(serverB.port, '/api/app-settings'), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ publicMesh: { enabled: true, port: serverB.port + 500 } })
    });
    const listenerPort = (await enable.json()).publicMesh.listener.port;

    // 127.0.0.1 is private, so the public path refuses it by default. The
    // mesh manager's own allowPrivate escape hatch is what makes this
    // testable without a public address; the HTTP route never sets it.
    const refused = await post(serverA.port, '/api/network/public-connect', {
        address: `127.0.0.1:${listenerPort}`
    });
    assert.equal(refused.status, 400);
    assert.match(refused.body.error, /private address/);
    assert.equal(refused.body.code, 'private-endpoint');

    const meshA = serverA.getPublicMesh();
    // Inbound admission is explicit: B must have issued an invite or already
    // trusted A. Redeem a real invite, which is the operator-facing path.
    const invite = (await post(serverB.port, '/api/server-identity/invite', {})).body;
    const attempt = await meshA.connect(`127.0.0.1:${listenerPort}`, {
        allowPrivate: true, inviteToken: invite.token
    });
    assert.ok(attempt.pending);
    assert.equal(attempt.summary.claimState, 'valid');
    assert.equal(attempt.summary.ownerPublicKey, alice.publicKey);

    const p2pA = serverA.getP2P();
    const p2pB = serverB.getP2P();
    assert.equal(p2pA.peers.size, 0, 'nothing joins the peer table before confirmation');

    const completed = meshA.complete(attempt.pending, true);
    assert.equal(completed.connected, true);
    await waitFor(() => p2pA.peers.size === 1 && p2pB.peers.size === 1,
        'the confirmed public connection did not form a mesh link');

    // Linking servers does not automatically list profiles on either side.
    const sockets = [];
    t.after(() => sockets.forEach(ws => ws.terminate()));
    async function openClient(server, name, discoverable) {
        const user = await createProfile();
        const ws = new WebSocket('ws://127.0.0.1:' + server.port);
        sockets.push(ws);
        const frames = [];
        ws.on('message', bytes => frames.push(JSON.parse(bytes.toString())));
        const challenge = await waitFor(() => frames.find(m => m.type === 'identify-challenge'), 'challenge');
        const payload = { name, publicKey: user.publicKey, discoverable };
        const data = { type: 'identify', at: Date.now(), ...challenge.payload, payload };
        const send = m => ws.send(JSON.stringify(m));
        send({ type: 'identify', payload, proof: { data, signer: user.publicKey, signature: await user.sign(data) } });
        const welcome = await waitFor(() => frames.find(m => m.type === 'welcome'), 'welcome');
        assert.equal(welcome.payload.peers.length, 0);
        return { frames, send, join: join => send({ type: 'join-link', join, peerId: [...server.getP2P().peers.keys()][0] }) };
    }
    const a = await openClient(serverA, 'LAN only', true);
    const b = await openClient(serverB, 'Hidden', false);
    const joined = client => client.frames.find(m => m.type === 'peer-joined');
    a.join(true);
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.ok(!joined(b), 'link still private on B');
    b.join(true);
    await waitFor(() => joined(a) && joined(b), 'direct link should work even when discovery is off');
    assert.equal(joined(a).payload.publicKeyVerified, true);
    b.join(false);
    await waitFor(() => a.frames.some(m => m.type === 'peer-left'), 'leaving retracts the announcement');
    a.send({ type: 'broadcast', data: { type: 'after-leave' } });
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.ok(!b.frames.some(m => m.data?.type === 'after-leave'));

});

test('the public listener refuses every renderer, storage, and admin route', async (t) => {
    const { serverB } = await startPair(t);
    const enable = await fetch(api(serverB.port, '/api/app-settings'), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ publicMesh: { enabled: true, port: serverB.port + 600 } })
    });
    const listenerPort = (await enable.json()).publicMesh.listener.port;

    const previous = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    t.after(() => {
        if (previous === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
        else process.env.NODE_TLS_REJECT_UNAUTHORIZED = previous;
    });

    const base = `https://127.0.0.1:${listenerPort}`;
    // The renderer surface is a different listener entirely, so none of this
    // exists on the public port even though both belong to one process.
    for (const route of [
        '/api/storage/list',
        '/api/storage/blob/' + 'a'.repeat(64),
        '/api/app-settings',
        '/api/server-identity',
        '/api/server-identity/claim',
        '/api/network/identity',
        '/api/network/connections',
        '/api/update/status',
        '/api/feedback/status',
        '/api/local-https-ca.cer',
        '/index.html',
        '/'.repeat(1) + 'assets/index.js'
    ]) {
        const response = await fetch(`${base}${route}`).catch((error) => ({ status: -1, error }));
        assert.equal(response.status, 404, `${route} must not be served publicly`);
    }

    const identity = await fetch(`${base}/api/public/identity`);
    assert.equal(identity.status, 200);
    const doc = await identity.json();
    assert.equal(doc.grid, 'public-mesh');
    assert.ok(doc.fingerprint);
    // The public document names the server, never its owner's private data
    // or the machine's renderer state.
    assert.deepEqual(Object.keys(doc).sort(), ['claimState', 'fingerprint', 'grid', 'versions']);
});

test('destructive recovery replaces the identity and keeps no chain to the old one', async (t) => {
    const { serverA } = await startPair(t);
    const profile = await createProfile();
    await claimThroughRoutes(serverA.port, profile);
    const before = (await get(serverA.port, '/api/server-identity')).body;

    const unconfirmed = await post(serverA.port, '/api/server-identity/reset', {});
    assert.equal(unconfirmed.status, 400);

    const shortFingerprint = before.fingerprint.slice(0, 20)
        .toUpperCase().match(/.{4}/g).join('-');
    const reset = await post(serverA.port, '/api/server-identity/reset', {
        confirm: `RESET ${shortFingerprint}`,
        requestProof: await signedRequest(serverA.port, profile, 'reset', { confirm: `RESET ${shortFingerprint}` })
    });
    assert.equal(reset.status, 200);
    const after = (await get(serverA.port, '/api/server-identity')).body;
    assert.notEqual(after.serverPublicKey, before.serverPublicKey);
    assert.equal(after.claimState, 'unclaimed');
    assert.equal(after.rotations, 0);
});

test('a pairing invite is issued once and never stored in plaintext', async (t) => {
    const { serverA, dataA } = await startPair(t);
    const invite = await post(serverA.port, '/api/server-identity/invite', {});
    assert.equal(invite.status, 200);
    assert.ok(invite.body.token.length >= 16);
    assert.match(invite.body.fingerprint, /^[0-9a-f]{64}$/);

    const stored = await fs.readFile(path.join(dataA, 'server_identity', 'invites.json'), 'utf-8');
    assert.ok(!stored.includes(invite.body.token));
    assert.ok(stored.includes(sha256Hex(invite.body.token)));

    const remote = await post(serverA.port, '/api/server-identity/invite', {},
        { Origin: 'https://evil.example' });
    assert.equal(remote.status, 403);
});

test('the public-connect completion route validates its token shape', async (t) => {
    const { serverA } = await startPair(t);
    for (const pending of [undefined, '', 'not-hex', 'a'.repeat(31), 'a'.repeat(33)]) {
        const response = await post(serverA.port, '/api/network/public-connect/complete',
            { pending, accept: true });
        assert.equal(response.status, 400, `${pending} should be refused`);
    }
    const unknown = await post(serverA.port, '/api/network/public-connect/complete', {
        pending: crypto.randomBytes(16).toString('hex'),
        accept: true
    });
    assert.equal(unknown.status, 410);
});

// A mesh peer can put any JSON on the wire. Only the frame types a Grid
// server legitimately originates may be fanned out to local renderers —
// `identify-challenge` is the sharp case, because a renderer receiving one
// re-signs against the attacker's challenge and the server then drops that
// client's verified status.
test('only legitimate mesh frame types reach local renderer clients', async (t) => {
    const { serverA, serverB } = await startPair(t, { machineA: 'fan-a', machineB: 'fan-b' });

    // Link the two servers over the ordinary LAN path so a real mesh socket
    // exists, then inject frames from B and watch what a renderer on A sees.
    const linked = await post(serverA.port, '/api/network/connections', {
        address: `127.0.0.1:${serverB.port}`
    });
    assert.equal(linked.status, 200);
    const p2pA = serverA.getP2P();
    await waitFor(() => p2pA.peers.size === 1, 'mesh link did not form');

    const received = [];
    const ws = new WebSocket(`ws://127.0.0.1:${serverA.port}`);
    t.after(() => { try { ws.terminate(); } catch { /* already closed */ } });
    // Attach before awaiting open: the server sends its identify challenge
    // immediately, and a handler added after the open event can miss it.
    ws.on('message', (data) => {
        try { received.push(JSON.parse(data.toString())); } catch { /* ignore */ }
    });
    await new Promise((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
    });
    // Identify so the socket is eligible for fan-out at all.
    const challengeFrame = await waitFor(
        () => received.find((frame) => frame.type === 'identify-challenge'),
        'no identify challenge');
    const profile = await createProfile();
    const payload = { name: 'Fan', publicKey: profile.publicKey, discoverable: true };
    const proofData = {
        type: 'identify',
        challenge: challengeFrame.payload.challenge,
        at: Date.now(),
        serverPublicKey: challengeFrame.payload.serverPublicKey,
        payload
    };
    ws.send(JSON.stringify({
        type: 'identify',
        payload,
        proof: {
            data: proofData,
            signature: await profile.sign(proofData),
            signer: profile.publicKey
        }
    }));
    await waitFor(() => received.some((frame) => frame.type === 'welcome'), 'no welcome');

    // A legitimate broadcast is authored by a renderer, not by the remote
    // server's machine id. Announce one proven remote renderer first so the
    // provenance guard has a real route to validate.
    const p2pB = serverB.getP2P();
    const remoteProfile = await createProfile();
    const remotePayload = {
        name: 'Remote Fan',
        publicKey: remoteProfile.publicKey,
        discoverable: true
    };
    const remoteProofData = {
        type: 'identify',
        challenge: 'b'.repeat(64),
        at: Date.now(),
        payload: remotePayload
    };
    p2pB.broadcastToMesh({
        type: 'peer-joined',
        payload: {
            ...remotePayload,
            id: 'fan-b-user',
            proof: {
                data: remoteProofData,
                signature: await remoteProfile.sign(remoteProofData),
                signer: remoteProfile.publicKey
            }
        }
    });
    await waitFor(
        () => received.some((frame) => frame.type === 'peer-joined'
            && frame.payload?.id === 'fan-b-user'),
        'the proven remote renderer never joined'
    );
    const before = received.length;

    // Inject from the far server, straight onto the mesh socket.
    for (const type of ['identify-challenge', 'welcome', 'invented-type', 'latency-pong']) {
        p2pB.broadcastToMesh({ type, payload: { challenge: 'a'.repeat(64) } });
    }
    // And one legitimate frame from the announced renderer, so the test cannot
    // pass merely because every frame was dropped.
    p2pB.broadcastToMesh({ type: 'broadcast', from: 'fan-b-user', data: { hello: true } });

    await waitFor(
        () => received.slice(before).some((frame) => frame.type === 'broadcast'),
        'the legitimate mesh frame never arrived, so the negative assertions prove nothing');

    const injected = received.slice(before).map((frame) => frame.type);
    // Close before the servers do: wss.close() waits for its clients, so a
    // renderer socket left open here stalls the whole suite's teardown.
    ws.terminate();
    for (const type of ['identify-challenge', 'welcome', 'invented-type', 'latency-pong']) {
        assert.ok(!injected.includes(type),
            `a mesh peer must not be able to deliver a ${type} frame to a renderer`);
    }
});

test('the LAN direct-connection path still works unchanged', async (t) => {
    const { serverA, serverB } = await startPair(t, { machineA: 'lan-a', machineB: 'lan-b' });
    const response = await post(serverA.port, '/api/network/connections', {
        address: `127.0.0.1:${serverB.port}`
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.connected, true);
    assert.equal(response.body.peerId, `lan-b:${serverB.port}`);
    await waitFor(
        () => serverA.getP2P().peers.size === 1 && serverB.getP2P().peers.size === 1,
        'the existing LAN direct path regressed'
    );

    // And a public IP is still refused on that route, with the same message.
    const publicAddress = await post(serverA.port, '/api/network/connections', {
        address: '8.8.8.8:312'
    });
    assert.equal(publicAddress.status, 400);
    assert.match(publicAddress.body.error, /private LAN or Tailscale/);
});

test('a corrupt identity can be quarantined and recovered from the local API', async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-corrupt-recovery-'));
    await fs.mkdir(path.join(dir, 'server_identity'));
    await fs.writeFile(path.join(dir, 'server_identity', 'identity.json'), '{broken');
    const previousNoUdp = process.env.GRID_P2P_NO_UDP;
    process.env.GRID_P2P_NO_UDP = 'true';
    const started = await startServer(39_000 + (process.pid % 1_000), dir);
    t.after(async () => {
        await closeServer(started);
        await fs.rm(dir, { recursive: true, force: true });
        if (previousNoUdp === undefined) delete process.env.GRID_P2P_NO_UDP;
        else process.env.GRID_P2P_NO_UDP = previousNoUdp;
    });

    const broken = await get(started.port, '/api/server-identity');
    assert.equal(broken.status, 200);
    assert.equal(broken.body.unavailable, true);
    assert.equal(broken.body.recoveryPhrase, 'RESET CORRUPT SERVER IDENTITY');

    const recovered = await post(started.port, '/api/server-identity/recover', {
        confirm: broken.body.recoveryPhrase
    });
    assert.equal(recovered.status, 200);
    assert.match(recovered.body.serverPublicKey, /^04[0-9a-f]{128}$/);
    const entries = await fs.readdir(dir);
    assert.ok(entries.some((name) => name.startsWith('server_identity.corrupt-')));
});
