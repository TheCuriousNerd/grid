// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { webcrypto } from 'node:crypto';
import { sha256Hex } from '../../server/server-identity.js';
export async function makeSigningProfile() {
    const pair = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    return { publicKey: Buffer.from(await webcrypto.subtle.exportKey('raw', pair.publicKey)).toString('hex'),
        async sign(data) { return Buffer.from(await webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey,
            new TextEncoder().encode(JSON.stringify(data)))).toString('hex'); } };
}
export async function jsonApi(port, url, body = undefined, method = 'POST') {
    const response = await fetch(`http://127.0.0.1:${port}${url}`, body === undefined ? {} : {
        method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
}
export async function signedRequest(port, profile, action, body = null) {
    const { body: challenge } = await jsonApi(port, '/api/server-identity/challenge', {});
    const data = { type: 'grid-server-ownership-request-v1', action, challenge: challenge.challenge, at: Date.now(), body };
    return { data, signer: profile.publicKey, signature: await profile.sign(data) };
}
export async function claimServerOwner(port, profile) {
    const { body: identity } = await jsonApi(port, '/api/server-identity');
    const issuedAt = Date.now();
    const claim = { type: 'grid-server-ownership-v1', serverPublicKey: identity.serverPublicKey,
        ownerPublicKey: profile.publicKey, generation: 1, issuedAt, validUntil: issuedAt + 86400000 };
    return jsonApi(port, '/api/server-identity/claim', { claim, ownerSignature: await profile.sign(claim),
        requestProof: await signedRequest(port, profile, 'claim', { claimHash: sha256Hex(JSON.stringify(claim)) }) });
}
