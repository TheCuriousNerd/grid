// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import test from 'node:test';

import { NetworkManager } from '../src/modules/core/network/NetworkManager.js';
import {
    OWNERSHIP_REQUEST_TYPE,
    ServerIdentityService,
    canonicalClaim,
    canonicalTransfer,
    sha256Hex
} from '../server/server-identity.js';
import { verifyRelayedProof } from '../server/server.js';

const subtle = crypto.webcrypto.subtle;

async function profile() {
    const pair = await subtle.generateKey(
        { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const publicKey = Buffer.from(await subtle.exportKey('raw', pair.publicKey)).toString('hex');
    return {
        publicKey,
        async sign(data) {
            const signature = await subtle.sign(
                { name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey,
                new TextEncoder().encode(JSON.stringify(data)));
            return {
                data,
                signer: publicKey,
                signature: Buffer.from(signature).toString('hex')
            };
        }
    };
}

async function requestProof(service, signer, action, body = null) {
    const data = {
        type: OWNERSHIP_REQUEST_TYPE,
        action,
        challenge: service.issueChallenge(),
        at: Date.now(),
        body
    };
    return await signer.sign(data);
}

async function claim(service, signer) {
    const issuedAt = Date.now();
    const value = canonicalClaim({
        serverPublicKey: service.publicKeyHex,
        ownerPublicKey: signer.publicKey,
        generation: 1,
        issuedAt,
        validUntil: issuedAt + 30 * 24 * 60 * 60 * 1000
    });
    const signed = await signer.sign(value);
    return await service.applyClaim({
        claim: value,
        ownerSignature: signed.signature,
        requestProof: await requestProof(service, signer, 'claim', {
            claimHash: sha256Hex(JSON.stringify(value))
        })
    });
}

test('trusted public servers are machine-wide, durable, and revoke callback permission', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grid-machine-trust-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    let service = await ServerIdentityService.load(dir, { machineId: 'machine-a' });
    const remoteDir = fs.mkdtempSync(path.join(os.tmpdir(), 'grid-machine-trust-remote-'));
    t.after(() => fs.rmSync(remoteDir, { recursive: true, force: true }));
    const remote = await ServerIdentityService.load(remoteDir, { machineId: 'machine-b' });
    const remoteOwner = await profile();
    await claim(remote, remoteOwner);
    const oldRemoteKey = remote.publicKeyHex;
    service.trustServer({
        serverPublicKey: oldRemoteKey,
        fingerprint: remote.fingerprint,
        ownerPublicKey: remoteOwner.publicKey,
        generation: 1,
        rotations: []
    }, {
        address: 'grid.example.com:4312',
        label: 'remote',
        authorizedByPublicKey: remoteOwner.publicKey,
        authorizedByName: 'Owner'
    });
    assert.equal(service.describe().trustedServers.length, 1);
    assert.equal(service.isServerAllowed(oldRemoteKey), true);

    await remote.rotate({
        requestProof: await requestProof(remote, remoteOwner, 'rotate')
    });
    service.trustServer({
        serverPublicKey: remote.publicKeyHex,
        fingerprint: remote.fingerprint,
        ownerPublicKey: remoteOwner.publicKey,
        generation: 1,
        rotations: remote.ownership.rotations.map((entry) => entry.rotation)
    }, { address: 'grid.example.com:4312', label: 'remote' });
    assert.equal(service.describe().trustedServers.length, 1,
        'a verified rotation migrates rather than duplicates machine trust');
    assert.equal(service.isServerAllowed(oldRemoteKey), false);
    assert.equal(service.isServerAllowed(remote.publicKeyHex), true);

    service = await ServerIdentityService.load(dir, { machineId: 'machine-a' });
    assert.equal(service.describe().trustedServers[0].addresses[0], 'grid.example.com:4312');
    assert.equal(service.describe().trustedServers[0].authorizedByName, 'Owner');
    service.disallowServer(remote.publicKeyHex);
    assert.equal(service.describe().trustedServers.length, 0);
    assert.equal(service.isServerAllowed(remote.publicKeyHex), false);
});

test('a pending ownership transfer can only be cancelled by the current owner', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grid-transfer-cancel-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const service = await ServerIdentityService.load(dir, { machineId: 'machine-a' });
    const owner = await profile();
    const recipient = await profile();
    await claim(service, owner);
    const transfer = canonicalTransfer({
        serverPublicKey: service.publicKeyHex,
        fromOwnerPublicKey: owner.publicKey,
        toOwnerPublicKey: recipient.publicKey,
        generation: 2,
        at: Date.now()
    });
    const signed = await owner.sign(transfer);
    await service.beginTransfer({
        transfer,
        ownerSignature: signed.signature,
        requestProof: await requestProof(service, owner, 'transfer', {
            transferHash: sha256Hex(JSON.stringify(transfer))
        })
    });
    await assert.rejects(service.cancelTransfer({}), /Invalid request proof/);
    await service.cancelTransfer({
        requestProof: await requestProof(service, owner, 'transfer-cancel', {
            transferHash: sha256Hex(JSON.stringify(transfer))
        })
    });
    assert.equal(service.describe().pendingTransfer, null);
});

test('a failed rotation persistence rolls back to the old identity', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grid-rotation-rollback-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const service = await ServerIdentityService.load(dir, { machineId: 'machine-a' });
    const owner = await profile();
    await claim(service, owner);
    const oldKey = service.publicKeyHex;
    const originalWrite = service._writeFile.bind(service);
    let failed = false;
    service._writeFile = (name, value) => {
        if (!failed && name === 'ownership.json' && fs.existsSync(
            path.join(dir, 'server_identity', 'rotation-journal.json'))) {
            failed = true;
            throw new Error('simulated disk failure');
        }
        return originalWrite(name, value);
    };
    await assert.rejects(service.rotate({
        requestProof: await requestProof(service, owner, 'rotate')
    }), /simulated disk failure/);
    assert.equal(service.publicKeyHex, oldKey);
    const reloaded = await ServerIdentityService.load(dir, { machineId: 'machine-a' });
    assert.equal(reloaded.publicKeyHex, oldKey);
    assert.equal(reloaded.describe().rotations, 0);
});

test('public relay proofs are bound to the server identity that issued the challenge', async () => {
    const user = await profile();
    const payload = { name: 'User', publicKey: user.publicKey, discoverable: true };
    const serverA = `04${'a'.repeat(128)}`;
    const serverB = `04${'b'.repeat(128)}`;
    const proof = await user.sign({
        type: 'identify',
        challenge: 'ab'.repeat(32),
        at: Date.now(),
        serverPublicKey: serverA,
        payload
    });
    assert.equal(await verifyRelayedProof(proof, user.publicKey, {
        expectedServerKey: serverA,
        claimedProfile: payload
    }), true);
    assert.equal(await verifyRelayedProof(proof, user.publicKey, {
        expectedServerKey: serverB,
        claimedProfile: payload
    }), false);
    assert.equal(await verifyRelayedProof(proof, user.publicKey, {
        expectedServerKey: serverA,
        claimedProfile: { ...payload, name: 'Impostor' }
    }), false, 'the signed profile fields cannot be rewritten by the routing server');
});

test('a valid pairing invite auto-completes instead of offering fake cancellation', async () => {
    const manager = Object.create(NetworkManager.prototype);
    manager._postLocalApi = async () => ({
        pending: 'a'.repeat(32),
        target: 'grid.example.com:4312',
        invited: true,
        summary: {
            serverPublicKey: `04${'c'.repeat(128)}`,
            fingerprint: 'd'.repeat(64),
            ownerPublicKey: null,
            claimState: 'unclaimed'
        }
    });
    manager.evaluatePublicServer = () => ({
        state: 'unclaimed', title: 'Paired with an invite', canConnect: true,
        requiresConfirmation: false
    });
    let completion = null;
    manager.completePublicConnection = async (pending, accept) => {
        completion = [pending, accept];
        return { connected: true };
    };
    manager._logDiagnostic = () => {};
    const result = await manager.connectPublicPeer('grid.example.com:4312', {
        inviteToken: 'invite-token-abcdefghijkl'
    });
    assert.deepEqual(completion, ['a'.repeat(32), true]);
    assert.equal(result.connected, true);
});

test('guest profiles cannot become durable public server owners', () => {
    const manager = Object.create(NetworkManager.prototype);
    manager.grid = {
        profileManager: { getSession: () => ({ isGuest: true }) },
        modules: {
            get(id) {
                if (id === 'core.crypto') {
                    return { api: { sign() {}, getPublicKey: () => `04${'e'.repeat(128)}` } };
                }
                return null;
            }
        }
    };
    assert.throws(() => manager._requireFullOwnershipProfile(), /Full Profile/);
});
