// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// The opt-in public mesh: a dedicated TLS listener and an authenticated
// server-to-server handshake for explicitly exposed Grid servers.
//
// The LAN mesh admits a socket on the `x-grid-p2p` header because LAN
// discovery already scoped who can reach it. A public listener has no such
// scope, so this module replaces header trust with cryptographic admission:
// a socket joins `P2PManager` only after BOTH servers prove possession of
// their identity keys by signing a channel-bound transcript containing both
// nonces, both keys, the negotiated protocol version, and the listener's TLS
// certificate fingerprint. A forged header, a replayed proof, or a TLS
// man-in-the-middle (on the raw-IP/self-signed path) all fail before any
// roster or message traffic exists.
//
// Isolation: the listener is its own http(s) server with a three-route
// surface — the identity document, a health probe, and the mesh upgrade.
// It never mounts the Express app, so no renderer, storage, profile,
// update, feedback, or admin route can be reached through public exposure.
//
// Transport rules: dialing is TLS-only and never falls back to `ws://`.
// DNS endpoints use WebPKI validation against the pinned resolution's
// hostname; raw-IP endpoints accept a private/self-signed certificate but
// then REQUIRE the Grid identity proof plus channel binding.
//
// TLS MUST terminate at this listener. That is a security requirement, not a
// deployment preference: the transcript's only channel binding is the leaf
// certificate the listener attests and the dialer independently observed. A
// listener whose TLS terminated at an HTTP reverse proxy could not attest a
// certificate at all, and signing a constant in its place is worthless —
// an attacker who controls DNS for the name can obtain a valid certificate
// for it, accept the victim's connection, relay the victim's nonce and key
// to the real server, and forward back the real server's signature over
// that identical transcript. Both sides would complete the handshake with
// the attacker in the middle. Binding the hostname does not help either,
// because the attacker uses the same hostname. Operators who need a proxy
// must pass TLS through at the TCP/SNI layer so this listener still holds
// the certificate; see docs/PUBLIC_PEERS.md.

import fs from 'fs';
import https from 'https';
import path from 'path';
import tls from 'tls';
import crypto from 'crypto';
import { isIP } from 'net';
import { WebSocket, WebSocketServer } from 'ws';
import forge from 'node-forge';
import { publicPeerId } from './p2p.js';

import {
    parsePeerEndpoint,
    resolvePeerEndpoint,
    formatPinnedHost,
    PeerEndpointError
} from './peer-endpoints.js';
import {
    verifyClaimRecord,
    verifyRotationChain,
    verifySignedObject,
    serverKeyFingerprint,
    isPublicKeyHex,
    isSignatureHex
} from './server-identity.js';

export const PUBLIC_MESH_PATH = '/grid-public-mesh';
export const PUBLIC_MESH_PROTOCOL_VERSIONS = [1];
export const TRANSCRIPT_TYPE = 'grid-public-mesh-transcript-v1';

export const CLOSE_PROTOCOL_ERROR = 4400;
export const CLOSE_AUTH_FAILED = 4401;
export const CLOSE_REFUSED = 4403;
export const CLOSE_TIMEOUT = 4408;
export const CLOSE_DUPLICATE = 4409;
export const CLOSE_TOO_LARGE = 4413;
export const CLOSE_RATE_LIMITED = 4429;

const HANDSHAKE_TIMEOUT_MS = 10_000;
const MAX_HANDSHAKE_MESSAGE_BYTES = 64 * 1024;
// Matches P2PManager's mesh payload bound.
const MAX_MESH_PAYLOAD_BYTES = 8 * 1024 * 1024;
const PENDING_ADMISSION_TTL_MS = 90_000;
const MAX_PENDING_ADMISSIONS = 16;
const MAX_PUBLIC_PEERS = 64;
const MAX_PENDING_PER_IP = 4;
const MAX_ATTEMPTS_PER_IP_PER_MINUTE = 12;
const ATTEMPT_WINDOW_MS = 60_000;
const REDIAL_MIN_INTERVAL_MS = 15_000;
// Post-admission flood brake, coarse on purpose: legitimate mesh traffic is
// roster churn plus targeted transfers, not thousands of frames a second.
const PUBLIC_SOCKET_MAX_MESSAGES_PER_SECOND = 300;
const PUBLIC_SOCKET_MAX_BYTES_PER_SECOND = 4 * 1024 * 1024;

const NONCE_BYTES = 32;
const HEX_64 = /^[0-9a-f]{64}$/;
const DAY_MS = 24 * 60 * 60 * 1000;

function nonceHex() {
    return crypto.randomBytes(NONCE_BYTES).toString('hex');
}

function sha256HexOf(buffer) {
    return crypto.createHash('sha256').update(buffer).digest('hex');
}

export function canonicalTranscript({ v, clientNonce, serverNonce, clientKey, serverKey, tlsBinding }) {
    return {
        type: TRANSCRIPT_TYPE,
        v,
        clientNonce,
        serverNonce,
        clientKey,
        serverKey,
        tlsBinding
    };
}

function isValidNonce(value) {
    return typeof value === 'string' && HEX_64.test(value);
}

// A listener that cannot present this is one whose TLS terminated somewhere
// else, which the handshake cannot authenticate.
function isCertFingerprint(value) {
    return typeof value === 'string' && HEX_64.test(value);
}

function isValidMachineId(value) {
    return typeof value === 'string' && value.length >= 1 && value.length <= 128
        && /^[A-Za-z0-9._:-]+$/.test(value);
}

function isValidPort(value) {
    return Number.isInteger(value) && value >= 1 && value <= 65535;
}

function parseHandshakeMessage(data, expectedType) {
    const text = typeof data === 'string' ? data : data?.toString?.('utf-8') ?? '';
    if (Buffer.byteLength(text, 'utf-8') > MAX_HANDSHAKE_MESSAGE_BYTES) {
        const error = new Error('Handshake message too large');
        error.closeCode = CLOSE_TOO_LARGE;
        throw error;
    }
    let message;
    try {
        message = JSON.parse(text);
    } catch {
        const error = new Error('Handshake message is not JSON');
        error.closeCode = CLOSE_PROTOCOL_ERROR;
        throw error;
    }
    if (!message || typeof message !== 'object' || message.type !== expectedType) {
        const error = new Error(`Expected a ${expectedType} handshake message`);
        error.closeCode = CLOSE_PROTOCOL_ERROR;
        throw error;
    }
    return message;
}

// Wait for exactly one handshake frame. Attaching per-message listeners keeps
// the handshake serial: anything unexpected is a protocol error, and the
// socket owns no P2P listeners until admission.
function nextHandshakeMessage(ws, expectedType, timeoutMs) {
    return new Promise((resolve, reject) => {
        const cleanup = () => {
            clearTimeout(timer);
            ws.off('message', onMessage);
            ws.off('close', onClose);
            ws.off('error', onError);
        };
        const timer = setTimeout(() => {
            cleanup();
            const error = new Error('Handshake timed out');
            error.closeCode = CLOSE_TIMEOUT;
            reject(error);
        }, timeoutMs);
        timer.unref?.();
        const onMessage = (data) => {
            cleanup();
            try {
                resolve(parseHandshakeMessage(data, expectedType));
            } catch (error) {
                reject(error);
            }
        };
        const onClose = (code, reason) => {
            cleanup();
            const error = new Error(describeCloseFrame(code, reason));
            error.closeCode = code;
            reject(error);
        };
        const onError = (err) => {
            cleanup();
            reject(err instanceof Error ? err : new Error('Socket error during the handshake'));
        };
        ws.once('message', onMessage);
        ws.once('close', onClose);
        ws.once('error', onError);
    });
}

function closeWith(ws, code, reason) {
    try { ws.close(code, reason?.slice?.(0, 100)); } catch {
        try { ws.terminate(); } catch { /* already gone */ }
    }
}

// A rejection arrives as a close code plus reason, and the reason is the only
// thing that can tell a user WHY a server refused them (blocked, duplicate,
// bad invite). Dropping it would surface every refusal as an indistinguishable
// "the connection closed", so the close frame is translated into the error.
export function describeCloseFrame(code, reason) {
    const detail = typeof reason === 'string' && reason
        ? reason
        : (reason?.toString?.() || '');
    const fallback = {
        [CLOSE_PROTOCOL_ERROR]: 'The server rejected the handshake',
        [CLOSE_AUTH_FAILED]: 'Authentication with that server failed',
        [CLOSE_REFUSED]: 'That server refused the connection',
        [CLOSE_TIMEOUT]: 'The handshake timed out',
        [CLOSE_DUPLICATE]: 'That server is already connected',
        [CLOSE_TOO_LARGE]: 'The handshake message was too large',
        [CLOSE_RATE_LIMITED]: 'That server is rate limiting connections'
    }[code] || 'The peer closed the connection during the handshake';
    return detail ? `${fallback}: ${detail}` : fallback;
}

// Validate a remote identity block: null, or a claim record (with optional
// revocation and rotation chain) whose signatures all verify against the
// handshake-proven server key. Returns a normalized summary.
async function evaluateRemoteIdentity(identity, provenServerKey) {
    const summary = {
        serverPublicKey: provenServerKey,
        fingerprint: serverKeyFingerprint(provenServerKey),
        ownerPublicKey: null,
        claimState: 'unclaimed',
        generation: null,
        validUntil: null,
        rotations: []
    };
    if (!identity || typeof identity !== 'object') return summary;

    // Rotation chain entries are verified independently of the claim so a
    // client pinned to a pre-rotation key can follow verified links only.
    if (Array.isArray(identity.rotations) && identity.rotations.length > 0) {
        const links = identity.rotations.slice(0, 8);
        const verified = [];
        for (const entry of links) {
            const rotation = entry?.rotation;
            if (!rotation || !isPublicKeyHex(rotation.oldServerPublicKey)
                || !isPublicKeyHex(rotation.newServerPublicKey)
                || !isSignatureHex(entry.signature)) {
                continue;
            }
            const chainOk = await verifyRotationChain(
                rotation.oldServerPublicKey, rotation.newServerPublicKey, [entry]);
            if (chainOk) {
                verified.push({
                    oldServerPublicKey: rotation.oldServerPublicKey,
                    newServerPublicKey: rotation.newServerPublicKey,
                    at: rotation.at
                });
            }
        }
        summary.rotations = verified;
    }

    if (identity.claim) {
        const verdict = await verifyClaimRecord(identity.claim, { expectedServerKey: provenServerKey });
        if (verdict.valid) {
            summary.claimState = 'valid';
            summary.ownerPublicKey = identity.claim.claim.ownerPublicKey;
            summary.generation = identity.claim.claim.generation;
            summary.validUntil = identity.claim.claim.validUntil;
        } else {
            summary.claimState = verdict.reason === 'expired' ? 'expired' : 'invalid';
            // An expired claim still names its owner for display purposes,
            // but the caller must not treat it as verified.
            if (verdict.reason === 'expired') {
                summary.ownerPublicKey = identity.claim.claim?.ownerPublicKey ?? null;
                summary.generation = identity.claim.claim?.generation ?? null;
            }
        }
    } else if (identity.revocation) {
        summary.claimState = 'revoked';
    }
    return summary;
}

function generateSelfSignedTls(storeDir) {
    const keyPath = path.join(storeDir, 'public-tls-key.pem');
    const certPath = path.join(storeDir, 'public-tls-cert.pem');
    try {
        if (fs.existsSync(keyPath) && fs.existsSync(certPath)) {
            const key = fs.readFileSync(keyPath, 'utf-8');
            const cert = fs.readFileSync(certPath, 'utf-8');
            const parsed = forge.pki.certificateFromPem(cert);
            if (parsed.validity.notAfter.getTime() > Date.now() + 30 * DAY_MS) {
                return { key, cert };
            }
        }
    } catch { /* regenerate below */ }

    const keys = forge.pki.rsa.generateKeyPair(2048);
    const certificate = forge.pki.createCertificate();
    certificate.publicKey = keys.publicKey;
    const serial = crypto.randomBytes(16);
    serial[0] &= 0x7f;
    certificate.serialNumber = serial.toString('hex');
    certificate.validity.notBefore = new Date(Date.now() - DAY_MS);
    certificate.validity.notAfter = new Date(Date.now() + 397 * DAY_MS);
    const attributes = [{ name: 'commonName', value: 'Grid Public Mesh' }];
    certificate.setSubject(attributes);
    certificate.setIssuer(attributes);
    certificate.setExtensions([
        { name: 'basicConstraints', cA: false, critical: true },
        { name: 'keyUsage', digitalSignature: true, keyEncipherment: true, critical: true },
        { name: 'extKeyUsage', serverAuth: true }
    ]);
    certificate.sign(keys.privateKey, forge.md.sha256.create());
    const key = forge.pki.privateKeyToPem(keys.privateKey);
    const cert = forge.pki.certificateToPem(certificate);
    fs.writeFileSync(keyPath, key, { mode: 0o600 });
    fs.writeFileSync(certPath, cert, { mode: 0o600 });
    return { key, cert };
}

function pemCertificateFingerprint(certPem) {
    const match = /-----BEGIN CERTIFICATE-----([^-]+)-----END CERTIFICATE-----/.exec(certPem);
    if (!match) return null;
    const der = Buffer.from(match[1].replace(/\s+/g, ''), 'base64');
    return sha256HexOf(der);
}

export class PublicMeshError extends Error {
    constructor(message, status = 502, code = null) {
        super(message);
        this.name = 'PublicMeshError';
        this.status = status;
        this.code = code;
    }
}

export class PublicMeshManager {
    constructor({ identity, p2p, machineId, serverPort, dataDir }) {
        this.identity = identity;   // ServerIdentityService
        this.p2p = p2p;             // P2PManager
        this.machineId = machineId;
        this.serverPort = serverPort;
        this.dataDir = dataDir;
        this.listener = null;       // http(s).Server
        this.listenerWss = null;
        this.listenerConfig = { enabled: false, port: null };
        this.listenerFingerprint = null; // sha256 of our own leaf cert (hex)
        this.listenerMaterial = null; // in-memory key/cert for transactional restore
        this.lastError = null;
        this.pendingAdmissions = new Map(); // token -> { ws, summary, endpoint, expiresAt, timer }
        this.authenticatedByKey = new Map(); // serverPublicKey -> ws
        this.ownerByServerKey = new Map(); // serverPublicKey -> ownerPublicKey|null
        this.attemptsByIp = new Map(); // ip -> { count, resetAt }
        this.pendingByIp = new Map();  // ip -> count
        // serverPublicKey -> endpoint input; what redials may reconnect to
        // without a fresh renderer confirmation.
        this.sessionTrust = new Map();
        this._redialInFlight = new Set();
        this._stopped = false;

        if (this.p2p) {
            this.p2p.publicDialer = (record) => { this._redial(record); };
        }
    }

    // ----- listener --------------------------------------------------------

    status() {
        return {
            enabled: !!this.listener,
            port: this.listener?.address?.()?.port ?? this.listenerConfig.port ?? null,
            tlsFingerprint: this.listenerFingerprint,
            authenticatedPeers: this.authenticatedByKey.size,
            error: this.lastError
        };
    }

    _loadTlsMaterial({ certPath = null, keyPath = null } = {}) {
        let key;
        let cert;
        try {
            if (certPath || keyPath) {
                if (!certPath || !keyPath) {
                    throw new PublicMeshError(
                        'Public mesh TLS needs both a certificate and a key', 400);
                }
                key = fs.readFileSync(keyPath, 'utf-8');
                cert = fs.readFileSync(certPath, 'utf-8');
            } else {
                ({ key, cert } = generateSelfSignedTls(this.identity.dir));
            }
            // Parse the pair before disrupting a working listener. This catches
            // unreadable PEM, mismatched key/certificate, and unsupported keys.
            tls.createSecureContext({ key, cert, minVersion: 'TLSv1.2' });
        } catch (error) {
            if (error instanceof PublicMeshError) throw error;
            throw new PublicMeshError(`Could not load public mesh TLS: ${error.message}`, 400);
        }
        const fingerprint = pemCertificateFingerprint(cert);
        if (!fingerprint) throw new PublicMeshError('Could not read the public mesh certificate', 500);
        return { key, cert, fingerprint };
    }

    async _bindListener(config, material) {
        const state = { active: false };
        const server = https.createServer({
            key: material.key,
            cert: material.cert,
            minVersion: 'TLSv1.2'
        }, this._handleListenerRequest.bind(this));
        const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESH_PAYLOAD_BYTES });
        server.on('upgrade', (request, socket, head) => {
            if (!state.active) {
                socket.destroy();
                return;
            }
            this._handleListenerUpgrade(request, socket, head, wss);
        });
        try {
            await new Promise((resolve, reject) => {
                const onError = (error) => {
                    server.off('listening', onListening);
                    reject(error);
                };
                const onListening = () => {
                    server.off('error', onError);
                    resolve();
                };
                server.once('error', onError);
                server.once('listening', onListening);
                server.listen(config.port);
            });
        } catch (error) {
            try { wss.close(); } catch { /* never started */ }
            try { server.close(); } catch { /* never started */ }
            throw new PublicMeshError(
                `Could not bind the public mesh listener: ${error.message}`, 500);
        }
        return {
            server,
            wss,
            state,
            material,
            fingerprint: material.fingerprint,
            config: {
                enabled: true,
                port: server.address().port,
                certPath: config.certPath,
                keyPath: config.keyPath
            }
        };
    }

    _publishListener(bound) {
        this.listener = bound.server;
        this.listenerWss = bound.wss;
        this.listenerFingerprint = bound.fingerprint;
        this.listenerMaterial = bound.material;
        this.listenerConfig = bound.config;
        this.lastError = null;
        bound.state.active = true;
        console.log(`[PublicMesh] TLS listener on port ${this.listenerConfig.port}`);
    }

    // Reconfiguration is transactional. Certificate/key validation happens
    // before a working listener is touched, and a failed same-port rebind
    // restores the previous listener rather than persisting an outage.
    async configure({ enabled = false, port = 4312, certPath = null, keyPath = null } = {}) {
        if (this._stopped) return this.status();
        if (!enabled) {
            await this.stopListener();
            this.lastError = null;
            return this.status();
        }
        if (!isValidPort(port) && port !== 0) {
            throw new PublicMeshError('Invalid public mesh port', 400);
        }

        const nextConfig = { enabled: true, port, certPath, keyPath };
        let nextMaterial;
        try {
            nextMaterial = this._loadTlsMaterial(nextConfig);
        } catch (error) {
            this.lastError = error.message;
            throw error;
        }
        const previous = this.listener ? { ...this.listenerConfig } : null;
        const previousMaterial = previous ? this.listenerMaterial : null;
        const samePort = !!previous && port !== 0 && previous.port === port;

        // A different port can bind before the current listener is closed.
        // Its upgrades remain disabled until it becomes the published listener.
        if (previous && !samePort) {
            const candidate = await this._bindListener(nextConfig, nextMaterial);
            if (this._stopped) {
                candidate.state.active = true;
                for (const client of candidate.wss.clients) client.terminate();
                try { candidate.wss.close(); } catch { /* no clients */ }
                await new Promise((resolve) => candidate.server.close(() => resolve()));
                return this.status();
            }
            await this.stopListener();
            this._publishListener(candidate);
            return this.status();
        }

        if (previous) await this.stopListener();
        try {
            const candidate = await this._bindListener(nextConfig, nextMaterial);
            if (this._stopped) {
                candidate.state.active = true;
                try { candidate.wss.close(); } catch { /* no clients */ }
                await new Promise((resolve) => candidate.server.close(() => resolve()));
                return this.status();
            }
            this._publishListener(candidate);
            return this.status();
        } catch (error) {
            this.lastError = error.message;
            if (previous && !this._stopped && previousMaterial) {
                try {
                    const restored = await this._bindListener(previous, previousMaterial);
                    this._publishListener(restored);
                    this.lastError = error.message;
                } catch (restoreError) {
                    error.message += `; the previous listener also could not be restored: ${restoreError.message}`;
                    this.lastError = error.message;
                }
            }
            throw error;
        }
    }

    async stopListener() {
        const server = this.listener;
        const wss = this.listenerWss;
        this.listener = null;
        this.listenerWss = null;
        this.listenerFingerprint = null;
        this.listenerMaterial = null;
        this.listenerConfig = { enabled: false, port: null };
        if (!server) return;

        // A socket that upgraded but has not finished the handshake is in
        // neither pendingAdmissions nor authenticatedByKey, and an upgraded
        // socket is no longer tracked by the HTTP server — so neither
        // stop()'s sweeps nor closeAllConnections() reach it, and it would
        // outlive this call until its own handshake timeout. The WebSocket
        // server is the only thing that still knows about it.
        if (wss) {
            for (const client of wss.clients) {
                try { client.terminate(); } catch { /* already gone */ }
            }
            await new Promise((resolve) => {
                try { wss.close(() => resolve()); } catch { resolve(); }
                setTimeout(resolve, 500).unref?.();
            });
        }

        await new Promise((resolve) => {
            try { server.close(() => resolve()); } catch { resolve(); }
            // Close cannot finish while sockets hold the server open.
            try { server.closeAllConnections?.(); } catch { /* best effort */ }
            setTimeout(resolve, 1000).unref?.();
        });
    }

    async stop() {
        this._stopped = true;
        for (const pending of this.pendingAdmissions.values()) {
            clearTimeout(pending.timer);
            closeWith(pending.ws, 1001, 'Server shutting down');
        }
        this.pendingAdmissions.clear();
        // Outbound public links are client sockets this manager dialed. The
        // peer table adopted them, but shutdown must not depend on that
        // teardown running first — an unclosed TLS socket keeps the process
        // alive with no listener left to serve it.
        for (const ws of this.authenticatedByKey.values()) {
            closeWith(ws, 1001, 'Server shutting down');
            try { ws.terminate?.(); } catch { /* already closing */ }
        }
        this.authenticatedByKey.clear();
        this.ownerByServerKey.clear();
        this.sessionTrust.clear();
        await this.stopListener();
    }

    // The whole public HTTP surface. Anything else on this port is a 404 —
    // renderer, storage, profile, update, and admin APIs do not exist here.
    _handleListenerRequest(req, res) {
        const url = (req.url || '/').split('?')[0];
        if (req.method === 'GET' && (url === '/api/public/identity' || url === '/')) {
            res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify({
                grid: 'public-mesh',
                versions: PUBLIC_MESH_PROTOCOL_VERSIONS,
                fingerprint: this.identity.fingerprint,
                claimState: this.identity.activeClaim ? 'claimed' : 'unclaimed'
            }));
            return;
        }
        if (req.method === 'GET' && url === '/healthz') {
            res.writeHead(200, { 'Content-Type': 'text/plain' });
            res.end('ok');
            return;
        }
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not found' }));
    }

    _rateLimitConnection(ip) {
        const now = Date.now();
        let attempts = this.attemptsByIp.get(ip);
        if (!attempts || attempts.resetAt <= now) {
            attempts = { count: 0, resetAt: now + ATTEMPT_WINDOW_MS };
            this.attemptsByIp.set(ip, attempts);
        }
        attempts.count += 1;
        if (this.attemptsByIp.size > 4096) {
            for (const [key, value] of this.attemptsByIp) {
                if (value.resetAt <= now) this.attemptsByIp.delete(key);
            }
        }
        if (attempts.count > MAX_ATTEMPTS_PER_IP_PER_MINUTE) return false;
        if ((this.pendingByIp.get(ip) ?? 0) >= MAX_PENDING_PER_IP) return false;
        return true;
    }

    _handleListenerUpgrade(request, socket, head, wss) {
        const url = (request.url || '').split('?')[0];
        if (url !== PUBLIC_MESH_PATH) {
            socket.destroy();
            return;
        }
        const ip = request.socket.remoteAddress || 'unknown';
        if (!this._rateLimitConnection(ip)) {
            socket.destroy();
            return;
        }
        if (this.authenticatedByKey.size >= MAX_PUBLIC_PEERS) {
            socket.destroy();
            return;
        }
        // Count the pending handshake only once the upgrade actually
        // succeeded. ws abandons a malformed upgrade (bad method, bad key,
        // bad version) without ever invoking this callback, so incrementing
        // beforehand would leak a slot per malformed request and permanently
        // exhaust the per-IP budget — a denial of service that costs the
        // attacker four TCP connections.
        wss.handleUpgrade(request, socket, head, (ws) => {
            this.pendingByIp.set(ip, (this.pendingByIp.get(ip) ?? 0) + 1);
            let released = false;
            const release = () => {
                if (released) return;
                released = true;
                const count = (this.pendingByIp.get(ip) ?? 1) - 1;
                if (count <= 0) this.pendingByIp.delete(ip);
                else this.pendingByIp.set(ip, count);
            };
            // A socket that dies mid-handshake releases its slot too, rather
            // than waiting on the handshake promise's own timeout.
            ws.once('close', release);
            this._runListenerHandshake(ws, ip).catch((error) => {
                // Only the curated protocol reasons go out. An unexpected
                // internal error (a filesystem failure, for instance) carries
                // local paths and usernames in its message, and a remote peer
                // has no business reading those.
                const code = error?.closeCode ?? CLOSE_PROTOCOL_ERROR;
                closeWith(ws, code, error?.closeCode ? error.message : 'Handshake failed');
            }).finally(release);
        });
    }

    // The whole handshake shares one deadline rather than one per stage, so
    // a peer cannot hold a socket open indefinitely by answering each step
    // just before its own timeout.
    async _runListenerHandshake(ws, ip) {
        const deadline = Date.now() + HANDSHAKE_TIMEOUT_MS;
        const hello = await nextHandshakeMessage(
            ws, 'hello', Math.max(1000, deadline - Date.now()));
        if (!Array.isArray(hello.versions) || !isValidNonce(hello.nonce)
            || !isPublicKeyHex(hello.serverPublicKey)
            || !isValidMachineId(hello.machineId) || !isValidPort(hello.port)) {
            const error = new Error('Malformed hello');
            error.closeCode = CLOSE_PROTOCOL_ERROR;
            throw error;
        }
        const version = PUBLIC_MESH_PROTOCOL_VERSIONS
            .filter((v) => hello.versions.includes(v)).pop();
        if (!version) {
            const error = new Error('No common protocol version');
            error.closeCode = CLOSE_PROTOCOL_ERROR;
            throw error;
        }
        if (hello.serverPublicKey === this.identity.publicKeyHex) {
            const error = new Error('That server is this server');
            error.closeCode = CLOSE_DUPLICATE;
            throw error;
        }

        const serverNonce = nonceHex();
        // Always a real certificate fingerprint: the listener holds its own
        // TLS, so there is no case where this is a placeholder.
        const tlsBinding = this.listenerFingerprint;
        const transcript = canonicalTranscript({
            v: version,
            clientNonce: hello.nonce,
            serverNonce,
            clientKey: hello.serverPublicKey,
            serverKey: this.identity.publicKeyHex,
            tlsBinding
        });
        const signature = await this.identity.sign(transcript);
        ws.send(JSON.stringify({
            type: 'hello',
            v: version,
            nonce: serverNonce,
            serverPublicKey: this.identity.publicKeyHex,
            machineId: this.machineId,
            port: this.serverPort,
            tlsFingerprint: this.listenerFingerprint,
            identity: this.identity.getPublicIdentity(),
            privacy: String(process.env.GRID_SERVER_PRIVACY || '').slice(0, 1500),
            signature
        }));

        const join = await nextHandshakeMessage(
            ws, 'join', Math.max(1000, deadline - Date.now()));
        const proofOk = await verifySignedObject(
            hello.serverPublicKey, transcript, join.signature);
        if (!proofOk) {
            const error = new Error('Peer identity proof failed');
            error.closeCode = CLOSE_AUTH_FAILED;
            throw error;
        }

        const summary = await evaluateRemoteIdentity(join.identity ?? null, hello.serverPublicKey);

        if (this.identity.isServerBlocked(hello.serverPublicKey)
            || (summary.ownerPublicKey && this.identity.isOwnerBlocked(summary.ownerPublicKey))) {
            const error = new Error('This server does not accept that connection');
            error.closeCode = CLOSE_REFUSED;
            throw error;
        }

        // Inbound admission is NOT implied by a completed handshake. The
        // handshake proves which server is calling; it says nothing about
        // whether this machine wants to talk to it, and there is no user to
        // ask on this side. Without this gate, anyone who can reach the port
        // gets a mesh link and everything that rides on one. So an inbound
        // peer must either redeem an invite the operator issued, or already
        // be a server this machine chose to trust outbound.
        let invited = false;
        if (join.inviteToken !== undefined) {
            invited = this.identity.consumeInvite(join.inviteToken);
            if (!invited) {
                const error = new Error('Invalid or expired pairing invite');
                error.closeCode = CLOSE_AUTH_FAILED;
                throw error;
            }
            this.identity.allowServer(hello.serverPublicKey, { label: hello.machineId });
        } else if (!this.identity.isServerAllowed(hello.serverPublicKey)) {
            const error = new Error(
                'This server does not accept unsolicited connections; ask its operator for an invite');
            error.closeCode = CLOSE_REFUSED;
            throw error;
        }

        const existing = this.authenticatedByKey.get(hello.serverPublicKey);
        if (existing && existing.readyState === WebSocket.OPEN && existing !== ws) {
            const error = new Error('That server is already connected');
            error.closeCode = CLOSE_DUPLICATE;
            throw error;
        }

        ws.send(JSON.stringify({ type: 'welcome', accepted: true, invited }));
        this._admit(ws, {
            serverPublicKey: hello.serverPublicKey,
            ownerPublicKey: summary.ownerPublicKey,
            generation: summary.generation,
            machineId: hello.machineId,
            port: hello.port,
            address: ip,
            inbound: true
        });
        console.log(`[PublicMesh] Authenticated inbound peer ${hello.machineId} `
            + `(${serverKeyFingerprint(hello.serverPublicKey)?.slice(0, 16)}…)`);
    }

    // Post-handshake: register with P2PManager and track by server key.
    _admit(ws, { serverPublicKey, ownerPublicKey = null, generation = null, machineId, port, address, inbound }) {
        if (this.p2p.pausedConnections?.has(publicPeerId(serverPublicKey))) {
            closeWith(ws, CLOSE_REFUSED, 'Disconnected by this server');
            throw new PublicMeshError('This connection is paused; use Connect to resume it', 423);
        }
        this.authenticatedByKey.set(serverPublicKey, ws);
        this.ownerByServerKey.set(serverPublicKey, ownerPublicKey);
        ws.once('close', () => {
            if (this.authenticatedByKey.get(serverPublicKey) === ws) {
                this.authenticatedByKey.delete(serverPublicKey);
                this.ownerByServerKey.delete(serverPublicKey);
            }
        });

        // Flood brake for public links; the LAN mesh has no equivalent
        // because LAN membership is already an explicit trust decision.
        let windowStart = Date.now();
        let windowCount = 0;
        let windowBytes = 0;
        ws.on('message', (data) => {
            const now = Date.now();
            if (now - windowStart >= 1000) {
                windowStart = now;
                windowCount = 0;
                windowBytes = 0;
            }
            windowCount += 1;
            windowBytes += Buffer.isBuffer(data)
                ? data.byteLength
                : Buffer.byteLength(String(data ?? ''), 'utf-8');
            if (windowCount > PUBLIC_SOCKET_MAX_MESSAGES_PER_SECOND
                || windowBytes > PUBLIC_SOCKET_MAX_BYTES_PER_SECOND) {
                closeWith(ws, CLOSE_RATE_LIMITED, 'Message or byte rate limit exceeded');
            }
        });

        this.p2p.adoptAuthenticatedPeer(ws, {
            serverPublicKey,
            machineId,
            port,
            address,
            publicTransport: true
        });
        if (!inbound) {
            // Outbound links remember how to redial through the public path,
            // including the ownership a redial must find unchanged.
            this.p2p.rememberPublicServer({
                machineId,
                port,
                serverPublicKey,
                ownerPublicKey,
                generation
            }, this.sessionTrust.get(serverPublicKey) ?? null);
        }
    }

    // ----- dialing ---------------------------------------------------------

    // Full authenticated dial. Resolves with a pending admission the caller
    // must complete (the renderer applies trust policy first), or with
    // `{ connected: true }` when `autoAdmit` is set (trusted redials).
    async connect(input, {
        inviteToken = null,
        expectedFingerprint = null,
        autoAdmit = false,
        expectedServerKey = null,
        expectedOwner = undefined,
        expectedGeneration = undefined,
        lookup = undefined,
        allowPrivate = false
    } = {}) {
        let endpoint;
        try {
            endpoint = await resolvePeerEndpoint(parsePeerEndpoint(input), lookup ? { lookup } : {});
        } catch (error) {
            if (error instanceof PeerEndpointError) {
                throw new PublicMeshError(error.message, 400, error.code);
            }
            throw error;
        }
        if (endpoint.mode !== 'public' && !allowPrivate) {
            // The renderer routes this to the existing LAN/Tailscale path.
            throw new PublicMeshError(
                'That is a private address; use the LAN/Tailscale direct connection path',
                400, 'private-endpoint');
        }

        const { ws, observedTlsFingerprint, webpki } = await this._openTlsSocket(endpoint);
        try {
            const result = await this._runDialHandshake(ws, {
                endpoint,
                observedTlsFingerprint,
                webpki,
                inviteToken,
                expectedFingerprint
            });

            if (expectedServerKey && result.summary.serverPublicKey !== expectedServerKey) {
                const chained = await verifyRotationChain(
                    expectedServerKey,
                    result.summary.serverPublicKey,
                    (result.rawIdentity?.rotations) ?? []);
                if (!chained) {
                    const error = new PublicMeshError('The server\'s identity key has changed', 409);
                    closeWith(ws, CLOSE_AUTH_FAILED, error.message);
                    throw error;
                }
            }

            if (autoAdmit) {
                // A redial reconnects without asking anyone, so it has to
                // re-check the things the user was asked about the first
                // time. The server key already matched above; ownership can
                // still have changed underneath it, and an owner change is a
                // hard stop rather than something to reconnect through.
                if (expectedOwner !== undefined && expectedOwner !== null
                    && result.summary.ownerPublicKey !== expectedOwner) {
                    const error = new PublicMeshError(
                        'That server\'s owner has changed since you trusted it', 409);
                    closeWith(ws, CLOSE_REFUSED, error.message);
                    throw error;
                }
                if (Number.isInteger(expectedGeneration)
                    && Number.isInteger(result.summary.generation)
                    && result.summary.generation < expectedGeneration) {
                    const error = new PublicMeshError(
                        'That server presented an older ownership claim than the one you trusted', 409);
                    closeWith(ws, CLOSE_REFUSED, error.message);
                    throw error;
                }
                this._admit(ws, {
                    serverPublicKey: result.summary.serverPublicKey,
                    ownerPublicKey: result.summary.ownerPublicKey,
                    generation: result.summary.generation,
                    machineId: result.remote.machineId,
                    port: result.remote.port,
                    address: endpoint.pinnedAddress,
                    inbound: false
                });
                this.sessionTrust.set(result.summary.serverPublicKey, endpoint.input);
                return {
                    connected: true,
                    peerId: `${result.remote.machineId}:${result.remote.port}`,
                    target: endpoint.display,
                    summary: result.summary
                };
            }
            return this._holdForAdmission(ws, endpoint, result);
        } catch (error) {
            if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
                closeWith(ws, CLOSE_PROTOCOL_ERROR, error?.message);
            }
            if (error instanceof PublicMeshError) throw error;
            // Everything the caller sees from a dial is a PublicMeshError, so
            // the HTTP layer can map one status and the UI one shape. A
            // refusal the peer explained keeps its close-frame text.
            const status = error?.closeCode === CLOSE_REFUSED
                || error?.closeCode === CLOSE_AUTH_FAILED ? 403 : 502;
            throw new PublicMeshError(
                error?.message || 'Could not connect to that Grid server', status);
        }
    }

    async _openTlsSocket(endpoint) {
        const webpki = endpoint.kind === 'dns';
        const host = formatPinnedHost(endpoint.pinnedAddress);
        const url = `wss://${host}:${endpoint.port}${PUBLIC_MESH_PATH}`;
        const options = {
            maxPayload: MAX_MESH_PAYLOAD_BYTES,
            handshakeTimeout: 8000,
            // The dial goes to the pinned resolved address; SNI and WebPKI
            // validation use the DNS hostname. Retries re-resolve upstream.
            headers: {}
        };
        if (webpki) {
            options.servername = endpoint.hostname;
            options.headers.Host = `${endpoint.hostname}:${endpoint.port}`;
            options.rejectUnauthorized = true;
            options.checkServerIdentity = (_host, cert) =>
                tls.checkServerIdentity(endpoint.hostname, cert);
        } else {
            // Raw IP: a self-signed or mismatched certificate is allowed at
            // the TLS layer, and the Grid handshake's channel binding plus
            // identity proof carries authentication instead.
            options.rejectUnauthorized = false;
        }

        const ws = new WebSocket(url, options);
        await new Promise((resolve, reject) => {
            const onOpen = () => { cleanup(); resolve(); };
            const onError = (error) => {
                cleanup();
                reject(new PublicMeshError(this._describeDialError(error, endpoint), 502));
            };
            const cleanup = () => {
                ws.off('open', onOpen);
                ws.off('error', onError);
            };
            ws.once('open', onOpen);
            ws.once('error', onError);
        });

        let observedTlsFingerprint = null;
        const socket = ws._socket;
        if (socket && typeof socket.getPeerCertificate === 'function') {
            const cert = socket.getPeerCertificate();
            if (cert?.raw) observedTlsFingerprint = sha256HexOf(cert.raw);
        }
        if (!observedTlsFingerprint) {
            closeWith(ws, CLOSE_PROTOCOL_ERROR, 'No TLS certificate');
            throw new PublicMeshError('The connection did not present a TLS certificate', 502);
        }
        return { ws, observedTlsFingerprint, webpki };
    }

    _describeDialError(error, endpoint) {
        const code = error?.code ?? '';
        if (code === 'CERT_HAS_EXPIRED') return `The TLS certificate for ${endpoint.display} has expired`;
        if (code === 'ERR_TLS_CERT_ALTNAME_INVALID') {
            return `The TLS certificate does not match ${endpoint.hostname}`;
        }
        if (typeof code === 'string' && code.startsWith('ERR_TLS')) {
            return `TLS to ${endpoint.display} failed (${code})`;
        }
        if (code === 'ECONNREFUSED') return `${endpoint.display} refused the connection`;
        if (code === 'ETIMEDOUT' || error?.message === 'Opening handshake has timed out') {
            return `Timed out connecting to ${endpoint.display}`;
        }
        if (/self.signed|unable to verify|certificate/i.test(error?.message ?? '')) {
            return `Could not validate the TLS certificate for ${endpoint.display}`;
        }
        return error?.message || `Could not connect to ${endpoint.display}`;
    }

    async _runDialHandshake(ws, {
        endpoint, observedTlsFingerprint, webpki, inviteToken, expectedFingerprint = null
    }) {
        // One deadline for the whole exchange, matching the listener side.
        const deadline = Date.now() + HANDSHAKE_TIMEOUT_MS;
        const clientNonce = nonceHex();
        ws.send(JSON.stringify({
            type: 'hello',
            versions: PUBLIC_MESH_PROTOCOL_VERSIONS,
            nonce: clientNonce,
            serverPublicKey: this.identity.publicKeyHex,
            machineId: this.machineId,
            port: this.serverPort
        }));

        const hello = await nextHandshakeMessage(
            ws, 'hello', Math.max(1000, deadline - Date.now()));
        if (!PUBLIC_MESH_PROTOCOL_VERSIONS.includes(hello.v)
            || !isValidNonce(hello.nonce)
            || !isPublicKeyHex(hello.serverPublicKey)
            || !isValidMachineId(hello.machineId)
            || !isValidPort(hello.port)
            || !isSignatureHex(hello.signature)) {
            throw new PublicMeshError('The server sent a malformed handshake', 502);
        }
        if (hello.serverPublicKey === this.identity.publicKeyHex) {
            throw new PublicMeshError('That address belongs to this Grid server', 400);
        }

        // Channel binding, and the whole reason a relayed signature cannot
        // impersonate a server: the listener attests the certificate it
        // serves, and that must be byte-identical to the one TLS actually
        // presented here. A man in the middle necessarily terminates TLS on
        // its own certificate, so it can never produce the real server's
        // signature over a transcript naming its own fingerprint.
        if (!isCertFingerprint(hello.tlsFingerprint)) {
            throw new PublicMeshError(
                'That server did not attest its TLS certificate; it may be running behind a '
                + 'TLS-terminating proxy, which Grid cannot authenticate', 409);
        }
        if (hello.tlsFingerprint !== observedTlsFingerprint) {
            throw new PublicMeshError(
                'TLS interception detected: the certificate does not belong to that Grid server', 502);
        }
        const tlsBinding = hello.tlsFingerprint;

        const transcript = canonicalTranscript({
            v: hello.v,
            clientNonce,
            serverNonce: hello.nonce,
            clientKey: this.identity.publicKeyHex,
            serverKey: hello.serverPublicKey,
            tlsBinding
        });
        const proofOk = await verifySignedObject(hello.serverPublicKey, transcript, hello.signature);
        if (!proofOk) {
            throw new PublicMeshError('The server failed its identity proof', 502);
        }

        const rawIdentity = hello.identity ?? null;
        const summary = await evaluateRemoteIdentity(rawIdentity, hello.serverPublicKey);
        if (typeof hello.privacy === 'string') summary.privacy = hello.privacy.slice(0, 1500);

        // An invite token is a one-use bearer secret. Check the identity named
        // by the invite before the token appears on the wire. A saved pin may
        // legitimately name a pre-rotation fingerprint, but only a verified
        // old-key -> current-key chain can bridge that mismatch.
        if (expectedFingerprint && summary.fingerprint !== expectedFingerprint) {
            let followsRotation = false;
            const rotations = Array.isArray(rawIdentity?.rotations) ? rawIdentity.rotations : [];
            for (const entry of rotations) {
                const oldKey = entry?.rotation?.oldServerPublicKey;
                if (serverKeyFingerprint(oldKey) !== expectedFingerprint) continue;
                if (await verifyRotationChain(oldKey, summary.serverPublicKey, rotations)) {
                    followsRotation = true;
                    break;
                }
            }
            if (!followsRotation) {
                throw new PublicMeshError(
                    'The server\'s identity does not match the invite or saved fingerprint', 409);
            }
        }

        const signature = await this.identity.sign(transcript);
        const join = {
            type: 'join',
            signature,
            identity: this.identity.getPublicIdentity()
        };
        if (inviteToken) join.inviteToken = inviteToken;
        ws.send(JSON.stringify(join));

        const welcome = await nextHandshakeMessage(
            ws, 'welcome', Math.max(1000, deadline - Date.now()));
        if (welcome.accepted !== true) {
            throw new PublicMeshError('The server refused the connection', 502);
        }

        return {
            summary,
            rawIdentity,
            // Whether an invite was redeemed is OUR fact, not the peer's. A
            // hostile server could otherwise claim `invited` for a token we
            // never sent and suppress the fingerprint confirmation the user
            // should have seen.
            invited: !!inviteToken && welcome.invited === true,
            remote: { machineId: hello.machineId, port: hello.port },
            transport: {
                display: endpoint.display,
                pinnedAddress: endpoint.pinnedAddress,
                tls: webpki ? 'webpki' : 'grid-bound',
                tlsFingerprint: observedTlsFingerprint
            }
        };
    }

    _holdForAdmission(ws, endpoint, result) {
        if (this.pendingAdmissions.size >= MAX_PENDING_ADMISSIONS) {
            closeWith(ws, CLOSE_RATE_LIMITED, 'Too many pending connections');
            throw new PublicMeshError('Too many connections are waiting for confirmation', 429);
        }
        const token = crypto.randomBytes(16).toString('hex');
        const timer = setTimeout(() => {
            const pending = this.pendingAdmissions.get(token);
            if (!pending) return;
            this.pendingAdmissions.delete(token);
            closeWith(pending.ws, CLOSE_TIMEOUT, 'Connection confirmation timed out');
        }, PENDING_ADMISSION_TTL_MS);
        timer.unref?.();
        ws.once('close', () => {
            const pending = this.pendingAdmissions.get(token);
            if (pending?.ws === ws) {
                clearTimeout(pending.timer);
                this.pendingAdmissions.delete(token);
            }
        });
        this.pendingAdmissions.set(token, { ws, endpoint, result, timer, expiresAt: Date.now() + PENDING_ADMISSION_TTL_MS });
        return {
            pending: token,
            summary: result.summary,
            invited: result.invited,
            transport: result.transport,
            remote: result.remote,
            target: endpoint.display
        };
    }

    // Renderer trust policy resolution: admit or drop a held connection.
    complete(token, accept, {
        authorizedByPublicKey = null,
        authorizedByName = null
    } = {}) {
        const pending = this.pendingAdmissions.get(token);
        if (!pending) {
            throw new PublicMeshError('That connection is no longer waiting; connect again', 410);
        }
        this.pendingAdmissions.delete(token);
        clearTimeout(pending.timer);
        if (!accept) {
            closeWith(pending.ws, 1000, 'Connection declined');
            return { connected: false };
        }
        if (pending.ws.readyState !== WebSocket.OPEN) {
            throw new PublicMeshError('The server dropped the connection while it waited; connect again', 410);
        }
        const { result, endpoint } = pending;
        // Persist the machine-wide trust record before the socket joins the
        // peer table. A disk failure therefore fails closed instead of telling
        // the renderer the relationship was saved when it was not.
        try {
            this.identity.trustServer(result.summary, {
                address: endpoint.input,
                label: result.remote.machineId,
                authorizedByPublicKey,
                authorizedByName
            });
        } catch (error) {
            closeWith(pending.ws, CLOSE_REFUSED, 'Could not save this server trust');
            throw new PublicMeshError(
                `Could not save this server trust: ${error.message}`, 500);
        }
        this.p2p.resumePeer?.(publicPeerId(result.summary.serverPublicKey));
        // Record the dial address before admission records its retry route.
        this.sessionTrust.set(result.summary.serverPublicKey, endpoint.input);
        this._admit(pending.ws, {
            serverPublicKey: result.summary.serverPublicKey,
            ownerPublicKey: result.summary.ownerPublicKey,
            generation: result.summary.generation,
            machineId: result.remote.machineId,
            port: result.remote.port,
            address: endpoint.pinnedAddress,
            inbound: false
        });
        // trustServer also grants the symmetric inbound permission needed
        // for either side to re-establish a dropped link.
        this.sessionTrust.set(result.summary.serverPublicKey, endpoint.input);
        // _admit already recorded this route, with the ownership a redial
        // has to re-check. Recording it again here without that ownership
        // would overwrite the good record with a blank one, and the redial
        // check would then compare against nothing and admit anything.
        return {
            connected: true,
            peerId: `${result.remote.machineId}:${result.remote.port}`,
            target: endpoint.display,
            summary: result.summary,
            trustedServers: this.identity.listTrustedServers()
        };
    }

    // Apply the machine block lists to live links: a newly blocked owner or
    // server is disconnected and its automatic redial authority is revoked.
    enforceBlocks() {
        for (const [serverKey, ws] of [...this.authenticatedByKey]) {
            const owner = this.ownerByServerKey.get(serverKey);
            if (this.identity.isServerBlocked(serverKey)
                || (owner && this.identity.isOwnerBlocked(owner))) {
                this.sessionTrust.delete(serverKey);
                this.p2p.forgetPublicServer(serverKey);
                closeWith(ws, CLOSE_REFUSED, 'Blocked on this server');
            }
        }
    }

    // Destructive identity recovery severs every authenticated link: the key
    // those peers authenticated no longer exists, and they must re-evaluate
    // this server as a brand-new one.
    dropAuthenticatedPeers(reason = 'Server identity was reset') {
        for (const [serverKey, ws] of [...this.authenticatedByKey]) {
            this.sessionTrust.delete(serverKey);
            this.p2p.forgetPublicServer(serverKey);
            closeWith(ws, CLOSE_AUTH_FAILED, reason);
        }
        this.sessionTrust.clear();
    }

    // Redial a lost public link. Only session-trusted endpoints (the
    // renderer already accepted this exact server key) reconnect
    // automatically, and the fresh handshake must present the same key or a
    // verified rotation from it.
    async _redial(record) {
        if (this._stopped) return;
        const serverKey = record?.publicEndpoint?.serverPublicKey;
        const input = record?.publicEndpoint?.input ?? this.sessionTrust.get(serverKey);
        if (!serverKey || !input) return;
        if (this._redialInFlight.has(serverKey)) return;
        const last = record.publicEndpoint.lastAttemptAt ?? 0;
        if (Date.now() - last < REDIAL_MIN_INTERVAL_MS) return;
        record.publicEndpoint.lastAttemptAt = Date.now();
        this._redialInFlight.add(serverKey);
        try {
            await this.connect(input, {
                autoAdmit: true,
                expectedServerKey: serverKey,
                expectedOwner: record.publicEndpoint.ownerPublicKey ?? null,
                expectedGeneration: record.publicEndpoint.generation ?? undefined,
                allowPrivate: record.publicEndpoint.allowPrivate === true
            });
            console.log(`[PublicMesh] Re-established public link to ${record.info?.machineId}`);
        } catch (error) {
            if (error instanceof PublicMeshError && error.status === 409) {
                // Identity changed: never silently reconnect. Forget the
                // route so the sweep stops retrying a server we no longer
                // trust; the user must reconnect explicitly.
                this.p2p.forgetPublicServer(serverKey);
                this.sessionTrust.delete(serverKey);
                console.warn(`[PublicMesh] Dropped public route: ${error.message}`);
            }
        } finally {
            this._redialInFlight.delete(serverKey);
        }
    }
}
