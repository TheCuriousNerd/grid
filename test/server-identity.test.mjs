// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

import {
    CLAIM_CLOCK_SKEW_MS,
    DEFAULT_CLAIM_VALIDITY_MS,
    OWNERSHIP_CLAIM_TYPE,
    OWNERSHIP_REQUEST_TYPE,
    ServerIdentityService,
    canonicalClaim,
    canonicalRevocation,
    canonicalRotation,
    canonicalTransfer,
    isPublicKeyHex,
    serverKeyFingerprint,
    sha256Hex,
    verifyClaimRecord,
    verifyRotationChain,
    verifySignedObject
} from '../server/server-identity.js';

const subtle = crypto.webcrypto.subtle;

// A stand-in for an unlocked profile vault: the same P-256 keys, the same
// raw-hex public key and IEEE-P1363 signature wire forms the renderer uses.
async function createProfile() {
    const pair = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const raw = await subtle.exportKey('raw', pair.publicKey);
    const publicKey = Buffer.from(raw).toString('hex');
    return {
        publicKey,
        async sign(data) {
            const signature = await subtle.sign(
                { name: 'ECDSA', hash: 'SHA-256' },
                pair.privateKey,
                new TextEncoder().encode(JSON.stringify(data))
            );
            return Buffer.from(signature).toString('hex');
        }
    };
}

function tempDir(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grid-identity-'));
    t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* gone */ } });
    return dir;
}

async function requestProof(service, profile, action, body = null) {
    const challenge = service.issueChallenge();
    const canonical = {
        type: OWNERSHIP_REQUEST_TYPE,
        action,
        challenge,
        at: Date.now(),
        body
    };
    return { data: canonical, signature: await profile.sign(canonical), signer: profile.publicKey };
}

function buildClaim(service, profile, { generation = 1, now = Date.now(), validity = DEFAULT_CLAIM_VALIDITY_MS } = {}) {
    return canonicalClaim({
        serverPublicKey: service.publicKeyHex,
        ownerPublicKey: profile.publicKey,
        generation,
        issuedAt: now,
        validUntil: now + validity
    });
}

async function claimServer(service, profile, options = {}) {
    const claim = buildClaim(service, profile, options);
    const ownerSignature = await profile.sign(claim);
    const proof = await requestProof(service, profile, options.action ?? 'claim', {
        claimHash: sha256Hex(JSON.stringify(claim))
    });
    return await service.applyClaim(
        { claim, ownerSignature, requestProof: proof },
        options.action ? { action: options.action } : {}
    );
}

test('generates a stable identity key and reloads it', async (t) => {
    const dir = tempDir(t);
    const first = await ServerIdentityService.load(dir, { machineId: 'm1' });
    assert.ok(isPublicKeyHex(first.publicKeyHex));
    assert.equal(first.fingerprint, serverKeyFingerprint(first.publicKeyHex));
    assert.equal(first.describe().claimState, 'unclaimed');

    const second = await ServerIdentityService.load(dir, { machineId: 'm1' });
    assert.equal(second.publicKeyHex, first.publicKeyHex,
        'the identity must survive a restart or peers lose their pin');

    const keyFile = path.join(dir, 'server_identity', 'identity.json');
    const mode = fs.statSync(keyFile).mode & 0o777;
    if (process.platform !== 'win32') {
        assert.equal(mode, 0o600, 'the private key file must be owner-only');
    }
});

test('a corrupt key file fails loudly instead of minting a new identity', async (t) => {
    const dir = tempDir(t);
    const service = await ServerIdentityService.load(dir, { machineId: 'm1' });
    const keyFile = path.join(dir, 'server_identity', 'identity.json');
    fs.writeFileSync(keyFile, JSON.stringify({ publicKeyHex: 'nope' }));
    await assert.rejects(
        ServerIdentityService.load(dir, { machineId: 'm1' }),
        /Malformed server identity/
    );
    assert.ok(service.publicKeyHex);
});

// The difference between "no identity file" and "an identity file I cannot
// read" is the difference between a first run and a catastrophe: treating a
// truncated file as absent mints a brand-new server key and strands every
// peer that pinned the old one. Nothing recovers from that, so it must abort.
test('a corrupt identity file aborts instead of minting a new identity', async (t) => {
    const dir = tempDir(t);
    const first = await ServerIdentityService.load(dir, { machineId: 'm1' });
    const original = first.publicKeyHex;
    const keyFile = path.join(dir, 'server_identity', 'identity.json');

    for (const damage of [
        '',                                   // truncated to nothing
        '{"publicKeyHex": "04aaa',            // truncated mid-write
        'not json at all',
        '\u0000\u0000\u0000'
    ]) {
        fs.writeFileSync(keyFile, damage);
        await assert.rejects(
            ServerIdentityService.load(dir, { machineId: 'm1' }),
            (error) => {
                assert.match(error.message, /Corrupt server state file|Malformed server identity/);
                return true;
            },
            `writing ${JSON.stringify(damage.slice(0, 12))} must abort, not regenerate`
        );
        // And the file is left alone for the operator to restore.
        assert.equal(fs.readFileSync(keyFile, 'utf-8'), damage);
    }

    // A genuinely absent file is still a first run, which is the distinction
    // the whole fix rests on.
    fs.rmSync(keyFile);
    const fresh = await ServerIdentityService.load(dir, { machineId: 'm1' });
    assert.notEqual(fresh.publicKeyHex, original,
        'a missing file legitimately starts a new identity');
});

test('recoverable state files degrade instead of aborting', async (t) => {
    const dir = tempDir(t);
    const service = await ServerIdentityService.load(dir, { machineId: 'm1' });
    const owner = await createProfile();
    await claimServer(service, owner);
    const identityKey = service.publicKeyHex;

    // A damaged claim, invite, or trust file is recoverable — re-claim,
    // re-issue, re-block — so refusing to boot over one would be the worse
    // failure. The identity itself is the only unrecoverable file.
    for (const name of ['ownership.json', 'invites.json', 'trust.json']) {
        fs.writeFileSync(path.join(dir, 'server_identity', name), '{ broken');
    }
    const reloaded = await ServerIdentityService.load(dir, { machineId: 'm1' });
    assert.equal(reloaded.publicKeyHex, identityKey, 'the identity survives');
    assert.equal(reloaded.activeClaim, null, 'the unreadable claim is dropped, not guessed');
    assert.equal(reloaded.describe().claimState, 'unclaimed');
});

test('claims a server for a profile and verifies as a remote peer would', async (t) => {
    const service = await ServerIdentityService.load(tempDir(t), { machineId: 'm1' });
    const owner = await createProfile();
    const record = await claimServer(service, owner);

    assert.equal(record.claim.type, OWNERSHIP_CLAIM_TYPE);
    assert.equal(record.claim.ownerPublicKey, owner.publicKey);
    assert.equal(record.claim.generation, 1);
    assert.equal(service.ownerPublicKey, owner.publicKey);
    assert.equal(service.describe().claimState, 'claimed');

    const verdict = await verifyClaimRecord(record, { expectedServerKey: service.publicKeyHex });
    assert.deepEqual(verdict, { valid: true, reason: null });

    // The public identity block is exactly what the handshake discloses.
    const published = service.getPublicIdentity();
    assert.deepEqual(Object.keys(published).sort(),
        ['claim', 'revocation', 'rotations', 'serverPublicKey']);
});

test('rejects forged, replayed, mismatched, and unchallenged claims', async (t) => {
    const service = await ServerIdentityService.load(tempDir(t), { machineId: 'm1' });
    const owner = await createProfile();
    const attacker = await createProfile();

    // A claim signed by someone other than the named owner.
    const claim = buildClaim(service, owner);
    const forged = await attacker.sign(claim);
    await assert.rejects(
        service.applyClaim({
            claim,
            ownerSignature: forged,
            requestProof: await requestProof(service, owner, 'claim', {
                claimHash: sha256Hex(JSON.stringify(claim))
            })
        }),
        /owner signature is invalid/
    );

    // A request proof signed by a different profile than the claim names.
    await assert.rejects(
        service.applyClaim({
            claim,
            ownerSignature: await owner.sign(claim),
            requestProof: await requestProof(service, attacker, 'claim', {
                claimHash: sha256Hex(JSON.stringify(claim))
            })
        }),
        /signed by the wrong profile/
    );

    // A proof whose body does not cover the submitted claim.
    await assert.rejects(
        service.applyClaim({
            claim,
            ownerSignature: await owner.sign(claim),
            requestProof: await requestProof(service, owner, 'claim', { claimHash: sha256Hex('other') })
        }),
        /does not match the submitted record/
    );

    // Replay: the same challenge cannot be used twice.
    const proof = await requestProof(service, owner, 'claim', {
        claimHash: sha256Hex(JSON.stringify(claim))
    });
    await service.applyClaim({ claim, ownerSignature: await owner.sign(claim), requestProof: proof });
    await assert.rejects(
        service.applyClaim({
            claim,
            ownerSignature: await owner.sign(claim),
            requestProof: proof
        }, { action: 'refresh' }),
        /Unknown or expired challenge/
    );

    // An unknown challenge value never issued by this server.
    const invented = {
        type: OWNERSHIP_REQUEST_TYPE,
        action: 'refresh',
        challenge: crypto.randomBytes(32).toString('hex'),
        at: Date.now(),
        body: { claimHash: sha256Hex(JSON.stringify(claim)) }
    };
    await assert.rejects(
        service.applyClaim({
            claim,
            ownerSignature: await owner.sign(claim),
            requestProof: { data: invented, signature: await owner.sign(invented), signer: owner.publicKey }
        }, { action: 'refresh' }),
        /Unknown or expired challenge/
    );
});

test('a second profile cannot claim an owned server, and only the owner refreshes', async (t) => {
    const service = await ServerIdentityService.load(tempDir(t), { machineId: 'm1' });
    const owner = await createProfile();
    const other = await createProfile();
    await claimServer(service, owner);

    await assert.rejects(claimServer(service, other), /already owned by another profile/);

    // The owner re-claiming is treated as a refresh and keeps the generation.
    const refreshed = await claimServer(service, owner);
    assert.equal(refreshed.claim.generation, 1);
    assert.equal(service.ownerPublicKey, owner.publicKey);
});

test('an expired claim verifies as expired rather than valid', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grid-identity-'));
    try {
        const service = await ServerIdentityService.load(dir, { machineId: 'm1' });
        const owner = await createProfile();
        const now = Date.now();
        // Build a claim whose window already closed. applyClaim refuses it
        // (its issuedAt is not current), so verify the record shape directly
        // the way a remote peer receiving a stale claim would.
        const claim = canonicalClaim({
            serverPublicKey: service.publicKeyHex,
            ownerPublicKey: owner.publicKey,
            generation: 1,
            issuedAt: now - (2 * DEFAULT_CLAIM_VALIDITY_MS),
            validUntil: now - DEFAULT_CLAIM_VALIDITY_MS
        });
        const ownerSignature = await owner.sign(claim);
        const serverSignature = await service.sign({
            type: 'grid-server-ownership-countersign-v1',
            claim,
            ownerSignature
        });
        const verdict = await verifyClaimRecord({ claim, ownerSignature, serverSignature },
            { expectedServerKey: service.publicKeyHex });
        assert.equal(verdict.valid, false);
        assert.equal(verdict.reason, 'expired');

        // Within the clock-skew allowance, a just-expired claim still fails.
        const edge = canonicalClaim({ ...claim, issuedAt: now - 1000, validUntil: now - CLAIM_CLOCK_SKEW_MS - 1000 });
        const edgeOwner = await owner.sign(edge);
        const edgeServer = await service.sign({
            type: 'grid-server-ownership-countersign-v1',
            claim: edge,
            ownerSignature: edgeOwner
        });
        const edgeVerdict = await verifyClaimRecord(
            { claim: edge, ownerSignature: edgeOwner, serverSignature: edgeServer },
            { expectedServerKey: service.publicKeyHex });
        assert.equal(edgeVerdict.reason, 'expired');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('a claim naming a different server key is refused', async (t) => {
    const serviceA = await ServerIdentityService.load(tempDir(t), { machineId: 'a' });
    const serviceB = await ServerIdentityService.load(tempDir(t), { machineId: 'b' });
    const owner = await createProfile();
    const record = await claimServer(serviceA, owner);

    const verdict = await verifyClaimRecord(record, { expectedServerKey: serviceB.publicKeyHex });
    assert.equal(verdict.valid, false);
    assert.equal(verdict.reason, 'server-key-mismatch');

    // Submitting A's claim to B fails before any signature check matters.
    await assert.rejects(
        serviceB.applyClaim({
            claim: record.claim,
            ownerSignature: record.ownerSignature,
            requestProof: await requestProof(serviceB, owner, 'claim', {
                claimHash: sha256Hex(JSON.stringify(record.claim))
            })
        }),
        /does not name this server/
    );
});

test('transfers ownership with an incremented generation', async (t) => {
    const service = await ServerIdentityService.load(tempDir(t), { machineId: 'm1' });
    const owner = await createProfile();
    const heir = await createProfile();
    const stranger = await createProfile();
    await claimServer(service, owner);

    const transfer = canonicalTransfer({
        serverPublicKey: service.publicKeyHex,
        fromOwnerPublicKey: owner.publicKey,
        toOwnerPublicKey: heir.publicKey,
        generation: 2,
        at: Date.now()
    });
    await service.beginTransfer({
        transfer,
        ownerSignature: await owner.sign(transfer),
        requestProof: await requestProof(service, owner, 'transfer', {
            transferHash: sha256Hex(JSON.stringify(transfer))
        })
    });
    assert.ok(service.describe().pendingTransfer);

    // A third party cannot accept the transfer.
    const strangerClaim = buildClaim(service, stranger, { generation: 2 });
    await assert.rejects(
        service.acceptTransfer({
            claim: strangerClaim,
            ownerSignature: await stranger.sign(strangerClaim),
            requestProof: await requestProof(service, stranger, 'transfer-accept', {
                claimHash: sha256Hex(JSON.stringify(strangerClaim))
            })
        }),
        /Only the transfer recipient/
    );

    const heirClaim = buildClaim(service, heir, { generation: 2 });
    const record = await service.acceptTransfer({
        claim: heirClaim,
        ownerSignature: await heir.sign(heirClaim),
        requestProof: await requestProof(service, heir, 'transfer-accept', {
            claimHash: sha256Hex(JSON.stringify(heirClaim))
        })
    });
    assert.equal(record.claim.ownerPublicKey, heir.publicKey);
    assert.equal(record.claim.generation, 2);
    assert.equal(service.describe().pendingTransfer, null);
    assert.equal((await verifyClaimRecord(record, { expectedServerKey: service.publicKeyHex })).valid, true);
});

test('a superseded generation-1 claim no longer represents the server', async (t) => {
    const service = await ServerIdentityService.load(tempDir(t), { machineId: 'm1' });
    const owner = await createProfile();
    const heir = await createProfile();
    const old = await claimServer(service, owner);

    const transfer = canonicalTransfer({
        serverPublicKey: service.publicKeyHex,
        fromOwnerPublicKey: owner.publicKey,
        toOwnerPublicKey: heir.publicKey,
        generation: 2,
        at: Date.now()
    });
    await service.beginTransfer({
        transfer,
        ownerSignature: await owner.sign(transfer),
        requestProof: await requestProof(service, owner, 'transfer', {
            transferHash: sha256Hex(JSON.stringify(transfer))
        })
    });
    const heirClaim = buildClaim(service, heir, { generation: 2 });
    await service.acceptTransfer({
        claim: heirClaim,
        ownerSignature: await heir.sign(heirClaim),
        requestProof: await requestProof(service, heir, 'transfer-accept', {
            claimHash: sha256Hex(JSON.stringify(heirClaim))
        })
    });

    // The old claim still verifies cryptographically — that is why clients
    // compare generations — but the server no longer publishes it.
    assert.equal((await verifyClaimRecord(old, { expectedServerKey: service.publicKeyHex })).valid, true);
    assert.equal(service.getPublicIdentity().claim.claim.generation, 2);
    assert.ok(old.claim.generation < service.getPublicIdentity().claim.claim.generation);
});

test('revokes a claim and stops publishing it', async (t) => {
    const service = await ServerIdentityService.load(tempDir(t), { machineId: 'm1' });
    const owner = await createProfile();
    await claimServer(service, owner);

    const revocation = canonicalRevocation({
        serverPublicKey: service.publicKeyHex,
        ownerPublicKey: owner.publicKey,
        generation: 1,
        at: Date.now()
    });
    await service.revoke({
        revocation,
        ownerSignature: await owner.sign(revocation),
        requestProof: await requestProof(service, owner, 'revoke', {
            revocationHash: sha256Hex(JSON.stringify(revocation))
        })
    });
    assert.equal(service.activeClaim, null);
    assert.equal(service.describe().claimState, 'revoked');
    assert.equal(service.getPublicIdentity().claim, null);
    assert.ok(service.getPublicIdentity().revocation);
});

test('rotates the server key with a chain the old key signs', async (t) => {
    const service = await ServerIdentityService.load(tempDir(t), { machineId: 'm1' });
    const owner = await createProfile();
    await claimServer(service, owner);
    const oldKey = service.publicKeyHex;

    const { newServerPublicKey } = await service.rotate({
        requestProof: await requestProof(service, owner, 'rotate')
    });
    assert.notEqual(newServerPublicKey, oldKey);
    assert.equal(service.publicKeyHex, newServerPublicKey);
    // The pre-rotation claim named the old key, so it is withdrawn until the
    // owner signs a fresh one.
    assert.equal(service.activeClaim, null);

    const chain = service.getPublicIdentity().rotations;
    assert.equal(await verifyRotationChain(oldKey, newServerPublicKey, chain), true);
    assert.equal(await verifyRotationChain(oldKey, oldKey, chain), true);

    // A forged link cannot extend the chain.
    const impostor = await createProfile();
    const forgedRotation = canonicalRotation({
        oldServerPublicKey: newServerPublicKey,
        newServerPublicKey: impostor.publicKey,
        at: Date.now()
    });
    const forged = [...chain, {
        rotation: forgedRotation,
        signature: await impostor.sign(forgedRotation)
    }];
    assert.equal(await verifyRotationChain(oldKey, impostor.publicKey, forged), false);

    // The owner re-claims the rotated server at the same generation.
    const record = await claimServer(service, owner, { action: 'claim' });
    assert.equal(record.claim.serverPublicKey, newServerPublicKey);
});

test('a pin anywhere in a multi-link rotation chain still follows it', async (t) => {
    const service = await ServerIdentityService.load(tempDir(t), { machineId: 'm1' });
    const owner = await createProfile();
    await claimServer(service, owner);

    const first = service.publicKeyHex;
    await service.rotate({ requestProof: await requestProof(service, owner, 'rotate') });
    const second = service.publicKeyHex;
    await claimServer(service, owner);
    await service.rotate({ requestProof: await requestProof(service, owner, 'rotate') });
    const third = service.publicKeyHex;

    const chain = service.getPublicIdentity().rotations;
    assert.equal(chain.length, 2);
    // A client pinned before either rotation, and one pinned between them,
    // both reach the current key.
    assert.equal(await verifyRotationChain(first, third, chain), true);
    assert.equal(await verifyRotationChain(second, third, chain), true);
    assert.equal(await verifyRotationChain(first, second, chain), true);
    // A key that was never part of the chain does not.
    const stranger = await createProfile();
    assert.equal(await verifyRotationChain(stranger.publicKey, third, chain), false);
    assert.equal(await verifyRotationChain(first, stranger.publicKey, chain), false);
    // Reordering the chain breaks it rather than letting links be reused.
    assert.equal(await verifyRotationChain(first, third, [...chain].reverse()), false);
});

test('a non-owner cannot rotate the server key', async (t) => {
    const service = await ServerIdentityService.load(tempDir(t), { machineId: 'm1' });
    const owner = await createProfile();
    const attacker = await createProfile();
    await claimServer(service, owner);
    await assert.rejects(
        service.rotate({ requestProof: await requestProof(service, attacker, 'rotate') }),
        /signed by the wrong profile/
    );
});

test('destructive recovery produces a brand-new untrusted identity', async (t) => {
    const service = await ServerIdentityService.load(tempDir(t), { machineId: 'm1' });
    const owner = await createProfile();
    await claimServer(service, owner);
    const oldKey = service.publicKeyHex;

    await service.reset();
    assert.notEqual(service.publicKeyHex, oldKey);
    assert.equal(service.activeClaim, null);
    assert.equal(service.getPublicIdentity().rotations.length, 0,
        'recovery must not chain the old identity to the new one');
    assert.equal(await verifyRotationChain(oldKey, service.publicKeyHex, []), false);
});

test('pairing invites are single use, hashed at rest, and expire', async (t) => {
    const dir = tempDir(t);
    const service = await ServerIdentityService.load(dir, { machineId: 'm1' });
    const { token, expiresAt } = service.createInvite();
    assert.ok(token.length >= 16);
    assert.ok(expiresAt > Date.now());

    const stored = JSON.parse(fs.readFileSync(path.join(dir, 'server_identity', 'invites.json'), 'utf-8'));
    assert.equal(stored.invites.length, 1);
    assert.equal(stored.invites[0].tokenHash, sha256Hex(token));
    assert.ok(!JSON.stringify(stored).includes(token), 'the plaintext token must never be persisted');

    assert.equal(service.consumeInvite(token), true);
    assert.equal(service.consumeInvite(token), false, 'a replayed invite must be refused');
    assert.equal(service.consumeInvite('not-a-real-token-value'), false);

    const expiring = service.createInvite();
    service.invites[0].expiresAt = Date.now() - 1;
    assert.equal(service.consumeInvite(expiring.token), false, 'an expired invite must be refused');
});

test('block lists persist and are queryable', async (t) => {
    const dir = tempDir(t);
    const service = await ServerIdentityService.load(dir, { machineId: 'm1' });
    const owner = await createProfile();
    const other = await ServerIdentityService.load(tempDir(t), { machineId: 'm2' });

    service.setBlockedKeys({ blockedOwners: [owner.publicKey], blockedServers: [other.publicKeyHex] });
    assert.equal(service.isOwnerBlocked(owner.publicKey), true);
    assert.equal(service.isServerBlocked(other.publicKeyHex), true);
    assert.equal(service.isOwnerBlocked(other.publicKeyHex), false);

    assert.throws(() => service.setBlockedKeys({ blockedOwners: ['nope'] }), /Invalid blocked owner list/);

    const reloaded = await ServerIdentityService.load(dir, { machineId: 'm1' });
    assert.equal(reloaded.isOwnerBlocked(owner.publicKey), true);
});

// Every signed object in Grid shares one envelope and one canonicalization,
// so the `type` field is the only thing separating protocols. These assert
// that separation actually holds — a signature harvested from one protocol
// must be worthless in another.
test('a signature from one protocol does not verify in another', async (t) => {
    const service = await ServerIdentityService.load(tempDir(t), { machineId: 'm1' });
    const owner = await createProfile();
    const now = Date.now();

    // The renderer's existing identify proof, signed by the same key.
    const identify = {
        type: 'identify',
        challenge: 'a'.repeat(64),
        at: now,
        payload: { publicKey: owner.publicKey }
    };
    const identifySignature = await owner.sign(identify);
    const claim = buildClaim(service, owner, { now });
    assert.equal(await verifySignedObject(owner.publicKey, claim, identifySignature), false);

    // And the reverse: a claim signature offered as an identify proof.
    const claimSignature = await owner.sign(claim);
    assert.equal(await verifySignedObject(owner.publicKey, identify, claimSignature), false);

    // A request proof for one action does not authorize another.
    const revokeProof = await requestProof(service, owner, 'revoke', { x: 1 });
    assert.equal(
        await verifySignedObject(owner.publicKey,
            { ...revokeProof.data, action: 'rotate' }, revokeProof.signature),
        false);
});

test('a tampered or self-countersigned claim never verifies', async (t) => {
    const service = await ServerIdentityService.load(tempDir(t), { machineId: 'm1' });
    const owner = await createProfile();
    const impostor = await createProfile();
    const record = await claimServer(service, owner);

    for (const [label, mutated] of [
        ['owner swapped', { ...record.claim, ownerPublicKey: impostor.publicKey }],
        ['generation bumped', { ...record.claim, generation: 99 }],
        ['validity extended', { ...record.claim, validUntil: record.claim.validUntil + 86_400_000 }],
        ['server key swapped', { ...record.claim, serverPublicKey: impostor.publicKey }]
    ]) {
        const verdict = await verifyClaimRecord({ ...record, claim: mutated },
            { expectedServerKey: service.publicKeyHex });
        assert.equal(verdict.valid, false, `${label} must invalidate the claim`);
    }

    // A claim the owner countersigned for themselves — no server key involved.
    const selfSigned = {
        claim: record.claim,
        ownerSignature: record.ownerSignature,
        serverSignature: await owner.sign({
            type: 'grid-server-ownership-countersign-v1',
            claim: record.claim,
            ownerSignature: record.ownerSignature
        })
    };
    const verdict = await verifyClaimRecord(selfSigned, { expectedServerKey: service.publicKeyHex });
    assert.equal(verdict.valid, false);
    assert.equal(verdict.reason, 'bad-server-signature');
});

test('signs and verifies with the profile wire formats', async (t) => {
    const service = await ServerIdentityService.load(tempDir(t), { machineId: 'm1' });
    const payload = { type: 'test', n: 1 };
    const signature = await service.sign(payload);
    assert.match(signature, /^[0-9a-f]{128}$/);
    assert.equal(await verifySignedObject(service.publicKeyHex, payload, signature), true);
    assert.equal(await verifySignedObject(service.publicKeyHex, { type: 'test', n: 2 }, signature), false);
    assert.equal(await verifySignedObject('04' + 'a'.repeat(128), payload, signature), false);
});
