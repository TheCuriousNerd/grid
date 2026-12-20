// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Stable cryptographic server identity and profile-owned ownership claims.
//
// The opaque `.machine_id` remains a routing label; it proves nothing. This
// service gives a Grid server what issue #299 calls its real identity: a
// machine-level ECDSA P-256 signing keypair, plus a durable, profile-signed
// claim that exactly one local profile owns this server. Remote peers verify
// that claim during the public-mesh handshake and compare the owner key to
// their own friends list — endpoint changes never change identity, and a DNS
// or TLS attacker cannot mint a claim without both the owner's profile key
// and this server's private key.
//
// Wire compatibility: identical formats to profile identities everywhere —
// 130-hex uncompressed P-256 public keys, 128-hex IEEE-P1363 signatures,
// SHA-256, and JSON.stringify insertion-order canonicalization. Every signed
// object carries a distinct `type` so no signature can be replayed across
// protocols (the renderer identify proof is `type: 'identify'`; nothing here
// reuses it).
//
// All mutating operations are challenge-bound: the caller first obtains a
// single-use challenge, then submits a signed request proof over
// { type: 'grid-server-ownership-request-v1', action, challenge, at, body }.
// Durable artifacts (the claim, transfers, revocations, rotations) are
// signed separately WITHOUT the challenge, because remote peers must verify
// them without ever knowing it.

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

const subtle = crypto.webcrypto.subtle;

export const OWNERSHIP_CLAIM_TYPE = 'grid-server-ownership-v1';
export const OWNERSHIP_COUNTERSIGN_TYPE = 'grid-server-ownership-countersign-v1';
export const OWNERSHIP_REQUEST_TYPE = 'grid-server-ownership-request-v1';
export const OWNERSHIP_TRANSFER_TYPE = 'grid-server-ownership-transfer-v1';
export const OWNERSHIP_REVOCATION_TYPE = 'grid-server-ownership-revocation-v1';
export const SERVER_ROTATION_TYPE = 'grid-server-rotation-v1';

export const DEFAULT_CLAIM_VALIDITY_MS = 90 * 24 * 60 * 60 * 1000;
// Peer clocks disagree; a claim a few minutes from validity in either
// direction is not evidence of forgery.
export const CLAIM_CLOCK_SKEW_MS = 10 * 60 * 1000;
const CHALLENGE_TTL_MS = 2 * 60 * 1000;
const CHALLENGE_CAP = 32;
const REQUEST_PROOF_MAX_AGE_MS = 5 * 60 * 1000;
const INVITE_TTL_MS = 15 * 60 * 1000;
const INVITE_CAP = 32;
// A rotation chain a client must verify link by link is an amplification
// vector if unbounded.
export const MAX_ROTATION_CHAIN = 8;
// Inbound admissions are explicit, so this list stays small in practice; the
// cap is a runaway guard, not a product limit.
const MAX_ALLOWED_SERVERS = 256;
const MAX_TRUSTED_SERVERS = 50;

const IDENTITY_DIR_NAME = 'server_identity';
const IDENTITY_FILE = 'identity.json';
const OWNERSHIP_FILE = 'ownership.json';
const INVITES_FILE = 'invites.json';
const TRUST_FILE = 'trust.json';
const ROTATION_JOURNAL_FILE = 'rotation-journal.json';

const HEX_130 = /^[0-9a-f]{130}$/;
const HEX_128 = /^[0-9a-f]{128}$/;
const HEX_64 = /^[0-9a-f]{64}$/;

export function isPublicKeyHex(value) {
    return typeof value === 'string' && HEX_130.test(value) && value.startsWith('04');
}

export function isSignatureHex(value) {
    return typeof value === 'string' && HEX_128.test(value);
}

export function sha256Hex(input) {
    return crypto.createHash('sha256').update(input).digest('hex');
}

export function serverKeyFingerprint(publicKeyHex) {
    if (!isPublicKeyHex(publicKeyHex)) return null;
    return sha256Hex(Buffer.from(publicKeyHex, 'hex'));
}


function cloneJson(value) {
    return value == null ? value : JSON.parse(JSON.stringify(value));
}

function normalizeTrustedServer(entry) {
    if (!entry || !isPublicKeyHex(entry.serverPublicKey)) return null;
    const fingerprint = typeof entry.fingerprint === 'string' && HEX_64.test(entry.fingerprint)
        ? entry.fingerprint
        : serverKeyFingerprint(entry.serverPublicKey);
    const ownerPublicKey = entry.ownerPublicKey == null
        ? null
        : (isPublicKeyHex(entry.ownerPublicKey) ? entry.ownerPublicKey : null);
    const generation = Number.isInteger(entry.generation) && entry.generation >= 1
        ? entry.generation
        : null;
    const addresses = Array.isArray(entry.addresses)
        ? [...new Set(entry.addresses
            .filter((value) => typeof value === 'string' && value.trim() && value.length <= 260)
            .map((value) => value.trim()))].slice(0, 8)
        : [];
    return {
        serverPublicKey: entry.serverPublicKey,
        fingerprint,
        ownerPublicKey,
        generation,
        label: typeof entry.label === 'string' && entry.label.trim()
            ? entry.label.trim().slice(0, 128)
            : null,
        addresses,
        firstTrustedAt: Number.isFinite(entry.firstTrustedAt) ? entry.firstTrustedAt : Date.now(),
        lastConnectedAt: Number.isFinite(entry.lastConnectedAt) ? entry.lastConnectedAt : Date.now(),
        authorizedByPublicKey: isPublicKeyHex(entry.authorizedByPublicKey)
            ? entry.authorizedByPublicKey
            : null,
        authorizedByName: typeof entry.authorizedByName === 'string' && entry.authorizedByName.trim()
            ? entry.authorizedByName.trim().slice(0, 64)
            : null
    };
}

// Canonical projections. JSON.stringify insertion order is the signing
// canonicalization everywhere in Grid, so every record that gets signed or
// verified is rebuilt through one of these — a record parsed from disk or
// the wire re-serializes byte-identically no matter what order it arrived in.
export function canonicalClaim(claim) {
    return {
        type: OWNERSHIP_CLAIM_TYPE,
        serverPublicKey: claim?.serverPublicKey,
        ownerPublicKey: claim?.ownerPublicKey,
        generation: claim?.generation,
        issuedAt: claim?.issuedAt,
        validUntil: claim?.validUntil
    };
}

export function canonicalTransfer(transfer) {
    return {
        type: OWNERSHIP_TRANSFER_TYPE,
        serverPublicKey: transfer?.serverPublicKey,
        fromOwnerPublicKey: transfer?.fromOwnerPublicKey,
        toOwnerPublicKey: transfer?.toOwnerPublicKey,
        generation: transfer?.generation,
        at: transfer?.at
    };
}

export function canonicalRevocation(revocation) {
    return {
        type: OWNERSHIP_REVOCATION_TYPE,
        serverPublicKey: revocation?.serverPublicKey,
        ownerPublicKey: revocation?.ownerPublicKey,
        generation: revocation?.generation,
        at: revocation?.at
    };
}

export function canonicalRotation(rotation) {
    return {
        type: SERVER_ROTATION_TYPE,
        oldServerPublicKey: rotation?.oldServerPublicKey,
        newServerPublicKey: rotation?.newServerPublicKey,
        at: rotation?.at
    };
}

function canonicalCountersignBody(claim, ownerSignature) {
    return {
        type: OWNERSHIP_COUNTERSIGN_TYPE,
        claim: canonicalClaim(claim),
        ownerSignature
    };
}

async function importVerifyKey(publicKeyHex) {
    return await subtle.importKey(
        'raw',
        Buffer.from(publicKeyHex, 'hex'),
        { name: 'ECDSA', namedCurve: 'P-256' },
        false,
        ['verify']
    );
}

// Verify a P-256 signature over the canonical JSON of `data`.
export async function verifySignedObject(signerHex, data, signatureHex) {
    if (!isPublicKeyHex(signerHex) || !isSignatureHex(signatureHex)) return false;
    try {
        const key = await importVerifyKey(signerHex);
        return await subtle.verify(
            { name: 'ECDSA', hash: 'SHA-256' },
            key,
            Buffer.from(signatureHex, 'hex'),
            new TextEncoder().encode(JSON.stringify(data))
        );
    } catch {
        return false;
    }
}

// Verify a complete ownership claim record as a remote peer would: owner
// signature over the canonical claim, server countersignature over
// { claim, ownerSignature }, shape and validity checks. `expectedServerKey`
// binds the claim to the key the handshake actually proved.
export async function verifyClaimRecord(record, { expectedServerKey = null, now = Date.now() } = {}) {
    const claim = record?.claim;
    if (!claim || claim.type !== OWNERSHIP_CLAIM_TYPE) return { valid: false, reason: 'malformed' };
    if (!isPublicKeyHex(claim.serverPublicKey) || !isPublicKeyHex(claim.ownerPublicKey)) {
        return { valid: false, reason: 'malformed' };
    }
    if (!Number.isInteger(claim.generation) || claim.generation < 1 || claim.generation > 1_000_000) {
        return { valid: false, reason: 'malformed' };
    }
    if (!Number.isFinite(claim.issuedAt) || !Number.isFinite(claim.validUntil)) {
        return { valid: false, reason: 'malformed' };
    }
    if (expectedServerKey && claim.serverPublicKey !== expectedServerKey) {
        return { valid: false, reason: 'server-key-mismatch' };
    }
    if (claim.issuedAt > now + CLAIM_CLOCK_SKEW_MS) return { valid: false, reason: 'not-yet-valid' };
    const expired = claim.validUntil < now - CLAIM_CLOCK_SKEW_MS;

    const ownerOk = await verifySignedObject(
        claim.ownerPublicKey, canonicalClaim(claim), record.ownerSignature);
    if (!ownerOk) return { valid: false, reason: 'bad-owner-signature' };
    const serverOk = await verifySignedObject(
        claim.serverPublicKey,
        canonicalCountersignBody(claim, record.ownerSignature),
        record.serverSignature
    );
    if (!serverOk) return { valid: false, reason: 'bad-server-signature' };
    if (expired) return { valid: false, reason: 'expired' };
    return { valid: true, reason: null };
}

// Verify that `rotations` cryptographically chains `fromKey` to `toKey`:
// each link is signed by the key it retires. Used by clients whose pin
// predates a key rotation.
export async function verifyRotationChain(fromKey, toKey, rotations) {
    if (fromKey === toKey) return true;
    if (!Array.isArray(rotations) || rotations.length === 0) return false;
    if (rotations.length > MAX_ROTATION_CHAIN) return false;
    let current = fromKey;
    for (const entry of rotations) {
        const rotation = entry?.rotation;
        if (!rotation || rotation.type !== SERVER_ROTATION_TYPE) return false;
        if (rotation.oldServerPublicKey !== current) {
            // A server that has rotated more than once publishes its whole
            // chain, and this client's pin may sit anywhere in it — so links
            // predating the pin are skipped rather than treated as forgeries.
            // Skipping is safe because `current` only ever advances across a
            // signature made by `current` itself, so unrelated links cannot
            // move it.
            if (current === fromKey) continue;
            return false;
        }
        if (!isPublicKeyHex(rotation.newServerPublicKey)) return false;
        const ok = await verifySignedObject(
            rotation.oldServerPublicKey, canonicalRotation(rotation), entry.signature);
        if (!ok) return false;
        current = rotation.newServerPublicKey;
        if (current === toKey) return true;
    }
    return current === toKey;
}

// Reading a state file has two failure modes that must not be confused:
// the file is absent (first run — create it), or the file is there and
// unreadable (corruption — do NOT treat it as absent). Collapsing both to
// `null` is how a truncated identity.json would silently mint a brand-new
// server key and strand every peer that had pinned the old one.
//
// `required: true` therefore throws on an existing-but-unparseable file.
// Callers whose state is recoverable (a lost claim can be re-signed, a lost
// invite re-issued) pass it as false and continue with defaults, because
// refusing to boot over a damaged invites file would be the worse failure.
function readJsonFile(filePath, { required = false } = {}) {
    if (!fs.existsSync(filePath)) return null;
    let raw;
    try {
        raw = fs.readFileSync(filePath, 'utf-8');
    } catch (error) {
        if (required) throw new Error(`Could not read ${filePath}: ${error.message}`);
        return null;
    }
    try {
        return JSON.parse(raw);
    } catch (error) {
        if (required) {
            throw new Error(
                `Corrupt server state file: ${filePath} (${error.message}). `
                + 'Restore it from a backup, or delete it to start a NEW server identity '
                + 'that every peer will have to trust again.'
            );
        }
        console.warn(`[Identity] Ignoring unreadable ${path.basename(filePath)}: ${error.message}`);
        return null;
    }
}

export class ServerIdentityError extends Error {
    constructor(message, status = 400) {
        super(message);
        this.name = 'ServerIdentityError';
        this.status = status;
    }
}

export class ServerIdentityService {
    constructor(dataDir, { machineId = null } = {}) {
        this.dataDir = dataDir;
        this.machineId = machineId;
        this.dir = path.join(dataDir, IDENTITY_DIR_NAME);
        this.publicKeyHex = null;
        this._privateKey = null;
        this._publicJwk = null;
        // { record: { claim, ownerSignature, serverSignature }, revocation?, pendingTransfer?, rotations: [], archive: [] }
        this.ownership = { record: null, revocation: null, pendingTransfer: null, rotations: [], archive: [] };
        this.challenges = new Map(); // challenge hex -> expiresAt
        this.invites = []; // { tokenHash, createdAt, expiresAt }
        this.trust = {
            blockedOwners: [],
            blockedServers: [],
            allowedServers: [],
            trustedServers: []
        };
    }

    static async load(dataDir, options = {}) {
        const service = new ServerIdentityService(dataDir, options);
        await service._init();
        return service;
    }

    async _init() {
        fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
        try { fs.chmodSync(this.dir, 0o700); } catch { /* best effort on exotic filesystems */ }
        this._recoverRotationJournal();

        const stored = readJsonFile(path.join(this.dir, IDENTITY_FILE), { required: true });
        if (stored?.publicKeyHex && stored?.privateKeyJwk && isPublicKeyHex(stored.publicKeyHex)) {
            try {
                await this._importIdentity(stored);
            } catch {
                // An unreadable key file is corruption, not a reason to mint a
                // fresh identity underneath peers who pinned the old one.
                throw new Error(`Unreadable server identity key file: ${path.join(this.dir, IDENTITY_FILE)}`);
            }
        } else if (stored) {
            throw new Error(`Malformed server identity key file: ${path.join(this.dir, IDENTITY_FILE)}`);
        } else {
            await this._generateIdentity();
        }

        const ownership = readJsonFile(path.join(this.dir, OWNERSHIP_FILE));
        if (ownership && typeof ownership === 'object') {
            this.ownership = {
                record: ownership.record ?? null,
                revocation: ownership.revocation ?? null,
                pendingTransfer: ownership.pendingTransfer ?? null,
                rotations: Array.isArray(ownership.rotations) ? ownership.rotations : [],
                archive: Array.isArray(ownership.archive) ? ownership.archive : []
            };
        }
        const invites = readJsonFile(path.join(this.dir, INVITES_FILE));
        if (Array.isArray(invites?.invites)) this.invites = invites.invites;
        const trust = readJsonFile(path.join(this.dir, TRUST_FILE));
        if (trust && typeof trust === 'object') {
            this.trust = {
                blockedOwners: Array.isArray(trust.blockedOwners)
                    ? trust.blockedOwners.filter(isPublicKeyHex) : [],
                blockedServers: Array.isArray(trust.blockedServers)
                    ? trust.blockedServers.filter(isPublicKeyHex) : [],
                allowedServers: Array.isArray(trust.allowedServers)
                    ? trust.allowedServers.filter(
                        (entry) => isPublicKeyHex(entry?.serverPublicKey)).slice(0, MAX_ALLOWED_SERVERS)
                    : [],
                trustedServers: Array.isArray(trust.trustedServers)
                    ? trust.trustedServers.map(normalizeTrustedServer).filter(Boolean).slice(0, MAX_TRUSTED_SERVERS)
                    : []
            };
        }
    }

    async _generateIdentity() {
        const pair = await subtle.generateKey(
            { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
        const raw = await subtle.exportKey('raw', pair.publicKey);
        const publicKeyHex = Buffer.from(raw).toString('hex');
        const privateKeyJwk = await subtle.exportKey('jwk', pair.privateKey);
        const publicKeyJwk = await subtle.exportKey('jwk', pair.publicKey);
        this._writeFile(IDENTITY_FILE, {
            version: 1,
            createdAt: Date.now(),
            publicKeyHex,
            publicKeyJwk,
            privateKeyJwk
        });
        await this._importIdentity({ publicKeyHex, privateKeyJwk });
    }

    async _importIdentity({ publicKeyHex, privateKeyJwk }) {
        // Non-extractable sign-only import: nothing downstream can re-export
        // the private key, matching the profile vault's own discipline.
        this._privateKey = await subtle.importKey(
            'jwk', privateKeyJwk,
            { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
        const publicKey = await importVerifyKey(publicKeyHex);
        const challenge = new TextEncoder().encode('grid-server-identity-self-test-v1');
        const signature = await subtle.sign(
            { name: 'ECDSA', hash: 'SHA-256' }, this._privateKey, challenge);
        const verified = await subtle.verify(
            { name: 'ECDSA', hash: 'SHA-256' }, publicKey, signature, challenge);
        if (!verified) throw new Error('Server identity private key does not match its public key');
        this.publicKeyHex = publicKeyHex;
    }

    _writeFile(name, value) {
        const filePath = path.join(this.dir, name);
        const tmpPath = `${filePath}.tmp`;
        fs.writeFileSync(tmpPath, JSON.stringify(value, null, 2), { mode: 0o600 });
        fs.renameSync(tmpPath, filePath);
        try { fs.chmodSync(filePath, 0o600); } catch { /* best effort */ }
    }


    _persistTrust() {
        this._writeFile(TRUST_FILE, { version: 1, ...this.trust });
    }

    _recoverRotationJournal() {
        const journalPath = path.join(this.dir, ROTATION_JOURNAL_FILE);
        if (!fs.existsSync(journalPath)) return;
        const journal = readJsonFile(journalPath, { required: true });
        if (journal?.version !== 1 || !journal.oldIdentity || !journal.newIdentity
            || !journal.oldOwnership || !journal.newOwnership) {
            throw new Error(`Malformed server rotation journal: ${journalPath}`);
        }
        const onDiskIdentity = readJsonFile(path.join(this.dir, IDENTITY_FILE));
        const onDiskOwnership = readJsonFile(path.join(this.dir, OWNERSHIP_FILE));
        const targetRotation = journal.newOwnership?.rotations?.at?.(-1)?.rotation;
        const committed = onDiskIdentity?.publicKeyHex === journal.newIdentity.publicKeyHex
            && targetRotation?.newServerPublicKey === journal.newIdentity.publicKeyHex
            && onDiskOwnership?.rotations?.some((entry) =>
                entry?.rotation?.oldServerPublicKey === targetRotation?.oldServerPublicKey
                && entry?.rotation?.newServerPublicKey === targetRotation?.newServerPublicKey);
        if (!committed) {
            console.warn('[Identity] Rolling back an interrupted server identity rotation');
            this._writeFile(IDENTITY_FILE, journal.oldIdentity);
            this._writeFile(OWNERSHIP_FILE, journal.oldOwnership);
        }
        fs.rmSync(journalPath, { force: true });
    }

    _persistOwnership() {
        this._writeFile(OWNERSHIP_FILE, { version: 1, ...this.ownership });
    }

    get fingerprint() {
        return serverKeyFingerprint(this.publicKeyHex);
    }

    async sign(data) {
        const signature = await subtle.sign(
            { name: 'ECDSA', hash: 'SHA-256' },
            this._privateKey,
            new TextEncoder().encode(JSON.stringify(data))
        );
        return Buffer.from(signature).toString('hex');
    }

    // ----- challenges ------------------------------------------------------

    issueChallenge() {
        const now = Date.now();
        for (const [value, expiresAt] of this.challenges) {
            if (expiresAt <= now) this.challenges.delete(value);
        }
        while (this.challenges.size >= CHALLENGE_CAP) {
            this.challenges.delete(this.challenges.keys().next().value);
        }
        const challenge = crypto.randomBytes(32).toString('hex');
        this.challenges.set(challenge, now + CHALLENGE_TTL_MS);
        return challenge;
    }

    _consumeChallenge(challenge) {
        if (typeof challenge !== 'string' || !HEX_64.test(challenge)) return false;
        const expiresAt = this.challenges.get(challenge);
        this.challenges.delete(challenge);
        return typeof expiresAt === 'number' && expiresAt > Date.now();
    }

    // Verify a challenge-bound request proof: a single-use challenge, a
    // fresh timestamp, one of the expected actions, and a signature by
    // `expectedSigner` (when known) over the canonical request body.
    //
    // `actions` is a set because a caller cannot always know which action its
    // request will become: an owner re-asserting ownership signs `claim`, and
    // the service decides from stored state whether that is a first claim or
    // a refresh. Both mean the same assertion, and the generation/owner rules
    // are enforced separately.
    async _verifyRequestProof(proof, actions, { expectedSigner = null, body = null } = {}) {
        const allowed = Array.isArray(actions) ? actions : [actions];
        const data = proof?.data;
        if (!data || data.type !== OWNERSHIP_REQUEST_TYPE || !allowed.includes(data.action)) {
            throw new ServerIdentityError('Invalid request proof');
        }
        if (!Number.isFinite(data.at) || Math.abs(Date.now() - data.at) > REQUEST_PROOF_MAX_AGE_MS) {
            throw new ServerIdentityError('Stale request proof');
        }
        if (!this._consumeChallenge(data.challenge)) {
            throw new ServerIdentityError('Unknown or expired challenge');
        }
        if (expectedSigner && proof.signer !== expectedSigner) {
            throw new ServerIdentityError('Request proof signed by the wrong profile');
        }
        if (body !== null && JSON.stringify(data.body) !== JSON.stringify(body)) {
            throw new ServerIdentityError('Request proof does not match the submitted record');
        }
        const canonical = {
            type: OWNERSHIP_REQUEST_TYPE,
            action: data.action,
            challenge: data.challenge,
            at: data.at,
            body: data.body ?? null
        };
        const ok = await verifySignedObject(proof.signer, canonical, proof.signature);
        if (!ok) throw new ServerIdentityError('Request proof signature is invalid');
        return proof.signer;
    }

    async verifyProfileRequest(proof, action, body, signer) {
        return this._verifyRequestProof(proof, action, { expectedSigner: signer, body });
    }

    // ----- claim / refresh -------------------------------------------------

    get activeClaim() {
        return this.ownership.record;
    }

    get ownerPublicKey() {
        return this.ownership.record?.claim?.ownerPublicKey ?? null;
    }

    async applyClaim({ claim, ownerSignature, requestProof }, { action = 'claim' } = {}) {
        const canonical = canonicalClaim(claim);
        if (canonical.serverPublicKey !== this.publicKeyHex) {
            throw new ServerIdentityError('The claim does not name this server\'s identity key');
        }
        if (!isPublicKeyHex(canonical.ownerPublicKey)) {
            throw new ServerIdentityError('The claim owner key is invalid');
        }
        const now = Date.now();
        if (!Number.isFinite(canonical.issuedAt) || Math.abs(now - canonical.issuedAt) > CLAIM_CLOCK_SKEW_MS) {
            throw new ServerIdentityError('The claim issue time is not current');
        }
        if (!Number.isFinite(canonical.validUntil)
            || canonical.validUntil <= canonical.issuedAt
            || canonical.validUntil - canonical.issuedAt > DEFAULT_CLAIM_VALIDITY_MS + CLAIM_CLOCK_SKEW_MS) {
            throw new ServerIdentityError('The claim validity window is invalid');
        }

        const existing = this.ownership.record;
        if (action === 'claim' && existing) {
            const sameOwner = existing.claim.ownerPublicKey === canonical.ownerPublicKey;
            if (!sameOwner) {
                throw new ServerIdentityError(
                    'This server is already owned by another profile; transfer or reset ownership first', 409);
            }
            action = 'refresh';
        }
        if (action === 'refresh') {
            if (!existing) throw new ServerIdentityError('There is no claim to refresh', 409);
            if (existing.claim.ownerPublicKey !== canonical.ownerPublicKey) {
                throw new ServerIdentityError('Only the current owner can refresh the claim', 403);
            }
            if (canonical.generation !== existing.claim.generation) {
                throw new ServerIdentityError('A refresh must keep the current generation');
            }
        } else if (canonical.generation !== 1) {
            throw new ServerIdentityError('A first claim must be generation 1');
        }

        await this._verifyRequestProof(requestProof, ['claim', 'refresh'], {
            expectedSigner: canonical.ownerPublicKey,
            body: { claimHash: sha256Hex(JSON.stringify(canonical)) }
        });

        const ownerOk = await verifySignedObject(canonical.ownerPublicKey, canonical, ownerSignature);
        if (!ownerOk) throw new ServerIdentityError('The claim owner signature is invalid');

        const serverSignature = await this.sign(canonicalCountersignBody(canonical, ownerSignature));
        const record = { claim: canonical, ownerSignature, serverSignature };
        if (existing && action === 'refresh') {
            // Keep one archived copy per generation, not one per refresh.
            this.ownership.archive = this.ownership.archive.filter(
                (entry) => entry?.record?.claim?.generation !== existing.claim.generation
                    || entry?.reason !== 'refreshed');
            this.ownership.archive.push({ reason: 'refreshed', at: now, record: existing });
        }
        this.ownership.record = record;
        this.ownership.revocation = null;
        this._persistOwnership();
        return record;
    }

    // ----- transfer --------------------------------------------------------

    async beginTransfer({ transfer, ownerSignature, requestProof }) {
        const existing = this.ownership.record;
        if (!existing) throw new ServerIdentityError('This server has no owner to transfer from', 409);
        const canonical = canonicalTransfer(transfer);
        if (canonical.serverPublicKey !== this.publicKeyHex
            || canonical.fromOwnerPublicKey !== existing.claim.ownerPublicKey
            || !isPublicKeyHex(canonical.toOwnerPublicKey)
            || canonical.toOwnerPublicKey === canonical.fromOwnerPublicKey
            || canonical.generation !== existing.claim.generation + 1
            || !Number.isFinite(canonical.at)) {
            throw new ServerIdentityError('The transfer record is invalid');
        }
        await this._verifyRequestProof(requestProof, 'transfer', {
            expectedSigner: existing.claim.ownerPublicKey,
            body: { transferHash: sha256Hex(JSON.stringify(canonical)) }
        });
        const ok = await verifySignedObject(canonical.fromOwnerPublicKey, canonical, ownerSignature);
        if (!ok) throw new ServerIdentityError('The transfer signature is invalid');
        this.ownership.pendingTransfer = { transfer: canonical, ownerSignature, at: Date.now() };
        this._persistOwnership();
        return this.ownership.pendingTransfer;
    }

    async acceptTransfer({ claim, ownerSignature, requestProof }) {
        const pending = this.ownership.pendingTransfer;
        if (!pending) throw new ServerIdentityError('There is no pending ownership transfer', 409);
        const canonical = canonicalClaim(claim);
        if (canonical.ownerPublicKey !== pending.transfer.toOwnerPublicKey) {
            throw new ServerIdentityError('Only the transfer recipient can accept it', 403);
        }
        if (canonical.generation !== pending.transfer.generation) {
            throw new ServerIdentityError('The accepting claim must use the transfer generation');
        }
        if (canonical.serverPublicKey !== this.publicKeyHex) {
            throw new ServerIdentityError('The claim does not name this server\'s identity key');
        }
        const now = Date.now();
        if (!Number.isFinite(canonical.issuedAt) || Math.abs(now - canonical.issuedAt) > CLAIM_CLOCK_SKEW_MS) {
            throw new ServerIdentityError('The claim issue time is not current');
        }
        if (!Number.isFinite(canonical.validUntil)
            || canonical.validUntil <= canonical.issuedAt
            || canonical.validUntil - canonical.issuedAt > DEFAULT_CLAIM_VALIDITY_MS + CLAIM_CLOCK_SKEW_MS) {
            throw new ServerIdentityError('The claim validity window is invalid');
        }
        await this._verifyRequestProof(requestProof, 'transfer-accept', {
            expectedSigner: canonical.ownerPublicKey,
            body: { claimHash: sha256Hex(JSON.stringify(canonical)) }
        });
        const ownerOk = await verifySignedObject(canonical.ownerPublicKey, canonical, ownerSignature);
        if (!ownerOk) throw new ServerIdentityError('The claim owner signature is invalid');

        const serverSignature = await this.sign(canonicalCountersignBody(canonical, ownerSignature));
        const previous = this.ownership.record;
        if (previous) {
            this.ownership.archive.push({ reason: 'transferred', at: now, record: previous, transfer: pending });
        }
        this.ownership.record = { claim: canonical, ownerSignature, serverSignature };
        this.ownership.pendingTransfer = null;
        this.ownership.revocation = null;
        this._persistOwnership();
        return this.ownership.record;
    }

    async cancelTransfer({ requestProof } = {}) {
        const pending = this.ownership.pendingTransfer;
        const owner = this.ownership.record?.claim?.ownerPublicKey ?? null;
        if (!pending || !owner) {
            throw new ServerIdentityError('There is no pending ownership transfer', 409);
        }
        const transfer = canonicalTransfer(pending.transfer);
        await this._verifyRequestProof(requestProof, 'transfer-cancel', {
            expectedSigner: owner,
            body: { transferHash: sha256Hex(JSON.stringify(transfer)) }
        });
        this.ownership.pendingTransfer = null;
        this._persistOwnership();
    }

    // ----- revocation ------------------------------------------------------

    async revoke({ revocation, ownerSignature, requestProof }) {
        const existing = this.ownership.record;
        if (!existing) throw new ServerIdentityError('This server has no claim to revoke', 409);
        const canonical = canonicalRevocation(revocation);
        if (canonical.serverPublicKey !== this.publicKeyHex
            || canonical.ownerPublicKey !== existing.claim.ownerPublicKey
            || canonical.generation !== existing.claim.generation
            || !Number.isFinite(canonical.at)) {
            throw new ServerIdentityError('The revocation record is invalid');
        }
        await this._verifyRequestProof(requestProof, 'revoke', {
            expectedSigner: existing.claim.ownerPublicKey,
            body: { revocationHash: sha256Hex(JSON.stringify(canonical)) }
        });
        const ok = await verifySignedObject(canonical.ownerPublicKey, canonical, ownerSignature);
        if (!ok) throw new ServerIdentityError('The revocation signature is invalid');
        this.ownership.archive.push({ reason: 'revoked', at: Date.now(), record: existing });
        this.ownership.record = null;
        this.ownership.pendingTransfer = null;
        this.ownership.revocation = { revocation: canonical, ownerSignature };
        this._persistOwnership();
        return this.ownership.revocation;
    }

    // ----- key rotation ----------------------------------------------------

    // The old key signs the handover, which is what lets a client pinned to
    // it follow the chain; the owner's endorsement of the new key is the
    // fresh claim the UI issues immediately afterwards.
    async rotate({ requestProof }) {
        const owner = this.ownership.record?.claim?.ownerPublicKey ?? null;
        if (!owner) {
            throw new ServerIdentityError('Only an owned server can rotate its identity; reset instead', 409);
        }
        await this._verifyRequestProof(requestProof, 'rotate', { expectedSigner: owner });
        if (this.ownership.rotations.length >= MAX_ROTATION_CHAIN) {
            throw new ServerIdentityError(
                'Rotation limit reached; use destructive recovery to start a fresh identity', 409);
        }

        const oldIdentity = readJsonFile(path.join(this.dir, IDENTITY_FILE), { required: true });
        const oldOwnership = { version: 1, ...cloneJson(this.ownership) };
        const oldKey = this.publicKeyHex;
        const pair = await subtle.generateKey(
            { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
        const raw = await subtle.exportKey('raw', pair.publicKey);
        const newKey = Buffer.from(raw).toString('hex');
        const rotation = canonicalRotation({
            oldServerPublicKey: oldKey,
            newServerPublicKey: newKey,
            at: Date.now()
        });
        const signature = await this.sign(rotation);
        const newIdentity = {
            version: 1,
            createdAt: Date.now(),
            publicKeyHex: newKey,
            publicKeyJwk: await subtle.exportKey('jwk', pair.publicKey),
            privateKeyJwk: await subtle.exportKey('jwk', pair.privateKey)
        };
        const nextOwnership = cloneJson(this.ownership);
        nextOwnership.rotations.push({ rotation, signature });
        if (nextOwnership.record) {
            nextOwnership.archive.push({
                reason: 'rotated', at: Date.now(), record: nextOwnership.record
            });
            nextOwnership.record = null;
        }
        const newOwnership = { version: 1, ...nextOwnership };
        this._writeFile(ROTATION_JOURNAL_FILE, {
            version: 1,
            createdAt: Date.now(),
            oldIdentity,
            oldOwnership,
            newIdentity,
            newOwnership
        });

        try {
            this._writeFile(IDENTITY_FILE, newIdentity);
            this._writeFile(OWNERSHIP_FILE, newOwnership);
            await this._importIdentity(newIdentity);
            this.ownership = nextOwnership;
            fs.rmSync(path.join(this.dir, ROTATION_JOURNAL_FILE), { force: true });
        } catch (error) {
            this._writeFile(IDENTITY_FILE, oldIdentity);
            this._writeFile(OWNERSHIP_FILE, oldOwnership);
            await this._importIdentity(oldIdentity);
            this.ownership = cloneJson(oldOwnership);
            delete this.ownership.version;
            fs.rmSync(path.join(this.dir, ROTATION_JOURNAL_FILE), { force: true });
            throw error;
        }
        return { rotation, signature, newServerPublicKey: newKey };
    }

    // ----- destructive recovery -------------------------------------------

    // Loses the private key and every claim on purpose. Peers must see a
    // brand-new untrusted server afterwards; nothing chains old to new.
    async reset() {
        for (const name of [
            IDENTITY_FILE, OWNERSHIP_FILE, INVITES_FILE, TRUST_FILE, ROTATION_JOURNAL_FILE
        ]) {
            try { fs.rmSync(path.join(this.dir, name), { force: true }); } catch { /* best effort */ }
        }
        this.ownership = { record: null, revocation: null, pendingTransfer: null, rotations: [], archive: [] };
        this.invites = [];
        this.trust = {
            blockedOwners: [], blockedServers: [], allowedServers: [], trustedServers: []
        };
        this.challenges.clear();
        await this._generateIdentity();
        return { serverPublicKey: this.publicKeyHex };
    }

    // ----- pairing invites -------------------------------------------------

    createInvite() {
        const now = Date.now();
        this.invites = this.invites.filter((invite) => invite.expiresAt > now);
        if (this.invites.length >= INVITE_CAP) {
            throw new ServerIdentityError('Too many outstanding invites; wait for one to expire', 429);
        }
        const token = crypto.randomBytes(24).toString('base64url');
        const invite = {
            tokenHash: sha256Hex(token),
            createdAt: now,
            expiresAt: now + INVITE_TTL_MS
        };
        this.invites.push(invite);
        this._writeFile(INVITES_FILE, { version: 1, invites: this.invites });
        // The plaintext token exists only in this return value.
        return { token, expiresAt: invite.expiresAt, fingerprint: this.fingerprint };
    }

    consumeInvite(token) {
        if (typeof token !== 'string' || token.length < 16 || token.length > 128) return false;
        const hash = sha256Hex(token);
        const now = Date.now();
        const expected = Buffer.from(hash);
        const index = this.invites.findIndex((invite) => {
            if (!(invite?.expiresAt > now)) return false;
            // timingSafeEqual throws on a length mismatch, which a truncated
            // or hand-edited invites file would produce — compare lengths
            // first so a damaged record is a miss rather than an exception
            // thrown out of the middle of a handshake.
            if (typeof invite.tokenHash !== 'string' || invite.tokenHash.length !== hash.length) {
                return false;
            }
            return crypto.timingSafeEqual(Buffer.from(invite.tokenHash), expected);
        });
        if (index === -1) return false;
        this.invites.splice(index, 1); // single use
        this._writeFile(INVITES_FILE, { version: 1, invites: this.invites });
        return true;
    }

    // ----- machine trust (listener-side blocks) ---------------------------

    // Servers this machine will admit INBOUND. Outbound connections apply the
    // connecting profile's trust policy with a user in the loop; an inbound
    // connection has no user to ask, so completing the handshake cannot be
    // sufficient on its own — otherwise anyone who can reach the port joins
    // the mesh with full peer powers. A key lands here when this machine
    // deliberately trusts that server outbound, or when the peer redeems a
    // pairing invite the operator issued.
    allowServer(serverPublicKey, { label = null, persist = true } = {}) {
        if (!isPublicKeyHex(serverPublicKey)) {
            throw new ServerIdentityError('Invalid server key');
        }
        const existing = this.trust.allowedServers.find(
            (entry) => entry.serverPublicKey === serverPublicKey);
        if (existing) return this.trust.allowedServers;
        const previousTrust = persist ? cloneJson(this.trust) : null;
        try {
            this.trust.allowedServers = [
                { serverPublicKey, label, allowedAt: Date.now() },
                ...this.trust.allowedServers
            ].slice(0, MAX_ALLOWED_SERVERS);
            if (persist) this._persistTrust();
            return this.trust.allowedServers;
        } catch (error) {
            if (previousTrust) this.trust = previousTrust;
            throw error;
        }
    }

    trustServer(summary, {
        address = null,
        label = null,
        authorizedByPublicKey = null,
        authorizedByName = null
    } = {}) {
        if (!isPublicKeyHex(summary?.serverPublicKey)) {
            throw new ServerIdentityError('Invalid trusted server identity');
        }
        const key = summary.serverPublicKey;
        const rotations = Array.isArray(summary.rotations) ? summary.rotations : [];
        const byOldKey = new Map(rotations
            .filter((entry) => isPublicKeyHex(entry?.oldServerPublicKey)
                && isPublicKeyHex(entry?.newServerPublicKey))
            .map((entry) => [entry.oldServerPublicKey, entry.newServerPublicKey]));
        const predecessorKeys = new Set();
        for (const trusted of this.trust.trustedServers) {
            let cursor = trusted.serverPublicKey;
            let reachesCurrent = false;
            for (let step = 0; step <= byOldKey.size; step += 1) {
                const next = byOldKey.get(cursor);
                if (!next) break;
                if (next === key) {
                    reachesCurrent = true;
                    break;
                }
                cursor = next;
            }
            if (reachesCurrent) predecessorKeys.add(trusted.serverPublicKey);
        }
        const existing = this.trust.trustedServers.find(
            (entry) => entry.serverPublicKey === key || predecessorKeys.has(entry.serverPublicKey)) || null;
        const addresses = existing?.addresses ? [...existing.addresses] : [];
        if (typeof address === 'string' && address.trim()) {
            const normalized = address.trim().slice(0, 260);
            const index = addresses.indexOf(normalized);
            if (index !== -1) addresses.splice(index, 1);
            addresses.unshift(normalized);
        }
        const record = normalizeTrustedServer({
            serverPublicKey: key,
            fingerprint: summary.fingerprint || serverKeyFingerprint(key),
            ownerPublicKey: summary.ownerPublicKey ?? existing?.ownerPublicKey ?? null,
            generation: Number.isInteger(summary.generation)
                ? Math.max(summary.generation, existing?.generation ?? summary.generation)
                : existing?.generation ?? null,
            label: label || existing?.label || null,
            addresses: addresses.slice(0, 8),
            firstTrustedAt: existing?.firstTrustedAt ?? Date.now(),
            lastConnectedAt: Date.now(),
            authorizedByPublicKey: isPublicKeyHex(authorizedByPublicKey)
                ? authorizedByPublicKey
                : existing?.authorizedByPublicKey ?? null,
            authorizedByName: authorizedByName || existing?.authorizedByName || null
        });
        const previousTrust = cloneJson(this.trust);
        try {
            this.trust.trustedServers = [
                record,
                ...this.trust.trustedServers.filter((entry) =>
                    entry.serverPublicKey !== key && !predecessorKeys.has(entry.serverPublicKey))
            ].slice(0, MAX_TRUSTED_SERVERS);
            this.trust.allowedServers = this.trust.allowedServers.filter((entry) =>
                entry.serverPublicKey === key || !predecessorKeys.has(entry.serverPublicKey));
            this.allowServer(key, { label: label || null, persist: false });
            this._persistTrust();
            return cloneJson(record);
        } catch (error) {
            this.trust = previousTrust;
            throw error;
        }
    }

    listTrustedServers() {
        return cloneJson(this.trust.trustedServers);
    }

    disallowServer(serverPublicKey) {
        const previousTrust = cloneJson(this.trust);
        const allowedBefore = this.trust.allowedServers.length;
        const trustedBefore = this.trust.trustedServers.length;
        try {
            this.trust.allowedServers = this.trust.allowedServers.filter(
                (entry) => entry.serverPublicKey !== serverPublicKey);
            this.trust.trustedServers = this.trust.trustedServers.filter(
                (entry) => entry.serverPublicKey !== serverPublicKey);
            if (this.trust.allowedServers.length !== allowedBefore
                || this.trust.trustedServers.length !== trustedBefore) {
                this._persistTrust();
            }
            return this.trust.allowedServers;
        } catch (error) {
            this.trust = previousTrust;
            throw error;
        }
    }

    isServerAllowed(serverPublicKey) {
        return this.trust.allowedServers.some(
            (entry) => entry.serverPublicKey === serverPublicKey);
    }

    setBlockedKeys({ blockedOwners, blockedServers }) {
        const previousTrust = cloneJson(this.trust);
        if (blockedOwners !== undefined) {
            if (!Array.isArray(blockedOwners) || blockedOwners.length > 1000
                || !blockedOwners.every(isPublicKeyHex)) {
                throw new ServerIdentityError('Invalid blocked owner list');
            }
            this.trust.blockedOwners = [...new Set(blockedOwners)];
        }
        if (blockedServers !== undefined) {
            if (!Array.isArray(blockedServers) || blockedServers.length > 1000
                || !blockedServers.every(isPublicKeyHex)) {
                throw new ServerIdentityError('Invalid blocked server list');
            }
            this.trust.blockedServers = [...new Set(blockedServers)];
        }
        try {
            this._persistTrust();
            return this.trust;
        } catch (error) {
            this.trust = previousTrust;
            throw error;
        }
    }

    isOwnerBlocked(ownerPublicKey) {
        return this.trust.blockedOwners.includes(ownerPublicKey);
    }

    isServerBlocked(serverPublicKey) {
        return this.trust.blockedServers.includes(serverPublicKey);
    }

    // ----- serialization ---------------------------------------------------

    // What the public mesh handshake may disclose: the identity, the public
    // claim, the revocation that ended one, and the rotation chain. Never
    // the archive, pending transfers, invites, or trust lists.
    getPublicIdentity() {
        return {
            serverPublicKey: this.publicKeyHex,
            claim: this.ownership.record ?? null,
            revocation: this.ownership.revocation ?? null,
            rotations: this.ownership.rotations
        };
    }

    // Machine-local status for the renderer's Settings surface.
    describe() {
        const record = this.ownership.record;
        return {
            machineId: this.machineId,
            serverPublicKey: this.publicKeyHex,
            fingerprint: this.fingerprint,
            claim: record,
            claimState: record ? 'claimed' : (this.ownership.revocation ? 'revoked' : 'unclaimed'),
            pendingTransfer: this.ownership.pendingTransfer,
            rotations: this.ownership.rotations.length,
            blockedOwners: this.trust.blockedOwners.length,
            blockedServers: this.trust.blockedServers.length,
            allowedServers: this.trust.allowedServers.length,
            trustedServers: this.listTrustedServers()
        };
    }
}
