// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import express from 'express';
import { normalizeAvatarNameLabel } from '../shared/avatar-name-label.js';
import { assertPatchedRuntime } from '../shared/runtime-security.js';
import http from 'http';
import https from 'https';
import cors from 'cors';
import bodyParser from 'body-parser';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { WebSocketServer } from 'ws';
import os from 'os'; // Added for os.tmpdir()
import net, { isIP } from 'net';
import crypto from 'crypto';
import { Transform } from 'stream';
import { pipeline } from 'stream/promises';
import { createAddonHost, isExpectedGridBrowserRequest } from './addons.js';
import {
    acceptsGzip,
    compressedStatic,
    createGzipCache,
    isCompressiblePath
} from './compressed-assets.js';
import { CoreImageError, createCoreImageService } from './core-images.js';
import { createUpdateService, UPDATE_CHANNELS } from './update.js';
import {
    createFeedbackRateLimiter,
    createFeedbackService,
    FeedbackError,
    FEEDBACK_REQUEST_LIMIT_BYTES
} from './feedback.js';

import {
    collectLocalHttpsNames,
    ensureLocalHttpsIdentity
} from './local-https.js';
import { ServerIdentityService, isPublicKeyHex } from './server-identity.js';
import { ProfileAdministration, PROFILE_ADMIN_FILE } from './profile-administration.js';
import { PublicMeshManager } from './public-mesh.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR_LOCK_FILE = '.grid-server.lock';
const DATA_DIR_LOCK_INITIALIZATION_GRACE_MS = 30_000;
const HTTP_HEADERS_TIMEOUT_MS = 60_000;
const HTTP_REQUEST_INACTIVITY_TIMEOUT_MS = 2 * 60_000;
const HTTP_STANDARD_REQUEST_TIMEOUT_MS = 5 * 60_000;
const IDENTIFY_CHALLENGE_BYTES = 32;
// How stale a relayed identity proof may be. Only this server issued the nonce
// in a proof it verified itself, so a proof arriving over the mesh cannot be
// checked against a challenge we know. The signed `at` stamp bounds how long a
// captured proof stays replayable instead. Generous enough to absorb clock
// skew between two machines that never agreed on a clock.
// Mesh frames a Grid server legitimately originates, and therefore the only
// types that may be fanned out to local renderer clients. A peer can put any
// JSON on the wire; a renderer must not be asked to act on frame types no
// server ever sends.
const MESH_FANOUT_TYPES = new Set(['peer-joined', 'peer-left', 'broadcast']);
const RELAYED_PROOF_MAX_AGE_MS = 5 * 60_000;
const MAX_REMOTE_ROSTER_PER_LINK = 256;
const MAX_MESH_PROFILE_BYTES = 16 * 1024;

function isHexBytes(value, byteLength) {
    return typeof value === 'string'
        && value.length === byteLength * 2
        && /^[0-9a-f]+$/i.test(value);
}

// Signature check shared by the local and relayed paths: does `signer` really
// hold the key it claims, over exactly the bytes it claims to have signed?
async function verifyProofSignature(proof) {
    const { signer, signature, data } = proof || {};
    if (!isHexBytes(signer, 65)
        || !isHexBytes(signature, 64)
        || data?.type !== 'identify'
        || data.payload?.publicKey !== signer) {
        return false;
    }

    try {
        const publicKey = await crypto.webcrypto.subtle.importKey(
            'raw',
            Buffer.from(signer, 'hex'),
            { name: 'ECDSA', namedCurve: 'P-256' },
            false,
            ['verify']
        );
        return await crypto.webcrypto.subtle.verify(
            { name: 'ECDSA', hash: 'SHA-256' },
            publicKey,
            Buffer.from(signature, 'hex'),
            new TextEncoder().encode(JSON.stringify(data))
        );
    } catch {
        return false;
    }
}

// A roster entry that arrived over the mesh. `publicKeyVerified` on the wire is
// just a claim by whoever sent it — any LAN host can open a mesh link — so it
// is recomputed here from the relayed proof. Trust on first use is preserved:
// nothing has to be known about this key in advance, the holder only has to
// demonstrate possession.
export async function verifyRelayedProof(
    proof,
    publicKey,
    { now = Date.now(), expectedServerKey = null, claimedProfile = null } = {}
) {
    const signedAt = proof?.data?.at;
    if (!isHexBytes(publicKey, 65)
        || proof?.signer !== publicKey
        || !Number.isFinite(signedAt)
        || Math.abs(now - signedAt) > RELAYED_PROOF_MAX_AGE_MS
        || (expectedServerKey && proof?.data?.serverPublicKey !== expectedServerKey)) {
        return false;
    }
    if (claimedProfile) {
        const signedProfile = normalizeMeshProfile(proof?.data?.payload);
        const announcedProfile = normalizeMeshProfile(claimedProfile);
        if (!signedProfile || !announcedProfile
            || stableJson(signedProfile) !== stableJson(announcedProfile)) {
            return false;
        }
    }
    return await verifyProofSignature(proof);
}

async function verifyIdentifyProof(proof, challenge, payload, serverPublicKey = null) {
    const signedData = proof?.data;
    // New proofs bind to this server identity. Missing binding is accepted for
    // an older local client, but a mismatched binding never is; public relays
    // require the binding before granting routing power.
    if (!isHexBytes(challenge, IDENTIFY_CHALLENGE_BYTES)
        || signedData?.challenge !== challenge
        || (signedData?.serverPublicKey && signedData.serverPublicKey !== serverPublicKey)
        || JSON.stringify(signedData.payload) !== JSON.stringify(payload)) {
        return false;
    }
    return await verifyProofSignature(proof);
}

function stableJson(value) {
    if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
    if (value && typeof value === 'object') {
        return `{${Object.keys(value).sort().map((key) =>
            `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
    }
    return JSON.stringify(value);
}

function normalizeMeshProfile(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    if (typeof value.name !== 'string' || !value.name.trim() || value.name.length > 64) return null;
    if (!isHexBytes(value.publicKey, 65)) return null;
    const profile = {
        name: value.name.trim(),
        publicKey: value.publicKey,
        status: typeof value.status === 'string' ? value.status.slice(0, 64) : 'Online',
        color: typeof value.color === 'string' && /^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(value.color)
            ? value.color
            : '#888888',
        bio: typeof value.bio === 'string' ? value.bio.slice(0, 200) : '',
        discoverable: value.discoverable !== false
    };
    if (value.avatarNameLabel) profile.avatarNameLabel = normalizeAvatarNameLabel(value.avatarNameLabel);
    if (value.avatarDisc && typeof value.avatarDisc === 'object') {
        try {
            const serialized = JSON.stringify(value.avatarDisc);
            if (serialized.length <= 8192) profile.avatarDisc = JSON.parse(serialized);
        } catch { /* omit malformed avatar metadata */ }
    }
    return profile;
}

function normalizeMeshRosterPayload(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    if (typeof value.id !== 'string' || !value.id || value.id.length > 128) return null;
    const profile = normalizeMeshProfile(value);
    if (!profile) return null;
    const payload = { id: value.id, ...profile };
    if (Buffer.byteLength(JSON.stringify(payload), 'utf-8') > MAX_MESH_PROFILE_BYTES) return null;
    return payload;
}

function resolveDataDirectory(customDataDir) {
    let dataDir = customDataDir || path.join(process.cwd(), 'grid_data');
    try {
        fs.mkdirSync(dataDir, { recursive: true });
        return dataDir;
    } catch (error) {
        if (customDataDir) throw error;
        dataDir = path.join(os.tmpdir(), 'grid_data');
        console.warn(`Failed to create the default data directory; falling back to ${dataDir}`);
        fs.mkdirSync(dataDir, { recursive: true });
        return dataDir;
    }
}

function processIsAlive(pid) {
    if (!Number.isSafeInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return error?.code === 'EPERM';
    }
}

function acquireDataDirectoryLock(dataDir) {
    const lockPath = path.join(dataDir, DATA_DIR_LOCK_FILE);
    const instanceId = crypto.randomUUID();
    const ownerName = `owner-${instanceId}.json`;
    const ownerPath = path.join(lockPath, ownerName);
    const value = { pid: process.pid, instanceId, createdAt: Date.now() };
    const inUseError = (ownerPid = null, detail = '') => Object.assign(
        new Error(`Grid data directory is already in use: ${dataDir}${detail}`),
        { code: 'EGRIDDATAINUSE', dataDir, ownerPid }
    );

    let acquired = false;
    for (let attempt = 0; attempt < 8; attempt++) {
        let descriptor;
        let createdDirectory = false;
        try {
            // A non-empty directory is the ownership primitive. Reclaimers
            // remove only the exact stale owner filename they observed, then
            // rmdir(). If another contender has acquired the directory in the
            // meantime, its different owner file makes rmdir fail instead of
            // allowing a stale reclaimer to unlink the fresh lock.
            fs.mkdirSync(lockPath, { mode: 0o700 });
            createdDirectory = true;
            descriptor = fs.openSync(ownerPath, 'wx', 0o600);
            fs.writeFileSync(descriptor, JSON.stringify(value));
            fs.fsyncSync(descriptor);
            fs.closeSync(descriptor);
            descriptor = undefined;
            acquired = true;
            break;
        } catch (error) {
            if (descriptor !== undefined) {
                try { fs.closeSync(descriptor); } catch { /* already closed */ }
            }
            if (createdDirectory) {
                try { fs.unlinkSync(ownerPath); } catch { /* best effort after failed initialization */ }
                try { fs.rmdirSync(lockPath); } catch { /* best effort after failed initialization */ }
            }
            // A stale reclaimer may have observed the previous lock directory,
            // then removed our freshly-created replacement during the tiny
            // mkdir-to-owner-file window. No ownership was published, so this
            // contender can safely retry instead of crashing with ENOENT.
            if (createdDirectory && error?.code === 'ENOENT') continue;
            if (error?.code !== 'EEXIST') throw error;

            let stat;
            let entries;
            try {
                stat = fs.statSync(lockPath);
                if (!stat.isDirectory()) {
                    // This protects upgrades from the short-lived file-lock
                    // format without attempting an unsafe check-then-unlink.
                    throw inUseError(null, '; remove the stale legacy lock file after confirming no Grid server is running');
                }
                entries = fs.readdirSync(lockPath);
            } catch (inspectError) {
                if (inspectError?.code === 'ENOENT') continue;
                throw inspectError;
            }

            const ageMs = Date.now() - stat.mtimeMs;
            if (entries.length === 0) {
                // mkdir() and the owner-file fsync are separate operations.
                // A fresh empty directory is an initializing live contender;
                // an old empty directory is residue from a crashed contender.
                if (ageMs < DATA_DIR_LOCK_INITIALIZATION_GRACE_MS) {
                    throw inUseError();
                }
                try {
                    fs.rmdirSync(lockPath);
                } catch (removeError) {
                    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(removeError?.code)) throw removeError;
                }
                continue;
            }

            const staleOwnerPaths = [];
            let initializing = false;
            for (const entry of entries) {
                if (!/^owner-[0-9a-f-]+\.json$/i.test(entry)) {
                    throw inUseError(null, `; unexpected lock entry ${entry}`);
                }
                const observedOwnerPath = path.join(lockPath, entry);
                let owner = null;
                try { owner = JSON.parse(fs.readFileSync(observedOwnerPath, 'utf8')); } catch { /* possibly initializing */ }
                if (owner && processIsAlive(owner.pid)) {
                    throw inUseError(owner.pid);
                }
                if (!owner && ageMs < DATA_DIR_LOCK_INITIALIZATION_GRACE_MS) {
                    initializing = true;
                } else {
                    staleOwnerPaths.push(observedOwnerPath);
                }
            }
            if (initializing) throw inUseError();

            // Exact, instance-specific names are critical: a contender that
            // observed the old directory can never remove a new owner's file.
            for (const staleOwnerPath of staleOwnerPaths) {
                try { fs.unlinkSync(staleOwnerPath); } catch (unlinkError) {
                    if (unlinkError?.code !== 'ENOENT') throw unlinkError;
                }
            }
            try {
                fs.rmdirSync(lockPath);
            } catch (removeError) {
                if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(removeError?.code)) throw removeError;
            }
        }
    }
    if (!acquired) {
        throw Object.assign(
            new Error(`Could not acquire the Grid data-directory lock: ${dataDir}`),
            { code: 'EGRIDDATAINUSE', dataDir }
        );
    }

    let released = false;
    const release = () => {
        if (released) return;
        released = true;
        process.off('exit', release);
        try {
            const owner = JSON.parse(fs.readFileSync(ownerPath, 'utf8'));
            if (owner?.instanceId !== instanceId) return;
            fs.unlinkSync(ownerPath);
            fs.rmdirSync(lockPath);
        } catch (error) {
            if (error?.code !== 'ENOENT') {
                console.warn(`[Storage] Could not release data-directory lock: ${error.message}`);
            }
        }
    };
    process.once('exit', release);
    return { lockPath, release };
}

export function isLoopbackAddress(address = '') {
    return address === '::1' || address === '127.0.0.1' ||
        address.startsWith('::ffff:127.');
}

export function isBuiltInLoopbackHostHeader(host) {
    if (!host) return false;
    try {
        const { hostname } = new URL(`http://${host}`);
        return ['localhost', '127.0.0.1', '[::1]'].includes(hostname);
    } catch {
        return false;
    }
}

// Client addresses the machine-wide Mobile access setting may admit as
// renderers: the user's own LAN and tailnet, never the public internet.
// RFC 1918, CGNAT 100.64/10 (Tailscale addresses live there), IPv4/IPv6
// link-local, and IPv6 ULA (Tailscale's fd7a:… range is inside fc00::/7).
// Loopback is deliberately not this function's job — callers combine it with
// isLoopbackAddress so the baseline path stays visibly unchanged.
export function isPrivateNetworkAddress(address = '') {
    if (typeof address !== 'string' || !address) return false;
    let value = address.trim().toLowerCase();
    const zone = value.indexOf('%');
    if (zone !== -1) value = value.slice(0, zone);
    if (value.startsWith('::ffff:')) value = value.slice(7);

    if (isIP(value) === 4) {
        const [a, b] = value.split('.').map(Number);
        if (a === 10) return true;
        if (a === 172 && b >= 16 && b <= 31) return true;
        if (a === 192 && b === 168) return true;
        if (a === 100 && b >= 64 && b <= 127) return true;
        if (a === 169 && b === 254) return true;
        return false;
    }
    if (isIP(value) === 6) {
        if (value.startsWith('fc') || value.startsWith('fd')) return true;
        return /^fe[89ab]/.test(value);
    }
    return false;
}

export function parseDirectPeerAddress(value, defaultPort = 312) {
    const raw = typeof value === 'string' ? value.trim() : '';
    if (!raw || raw.length > 160) {
        throw new Error('Enter a peer IP address');
    }

    let address = raw;
    let port = defaultPort;
    const bracketed = raw.match(/^\[([^\]]+)](?::(\d+))?$/);
    if (bracketed) {
        address = bracketed[1];
        if (bracketed[2]) port = Number(bracketed[2]);
    } else if (isIP(raw) === 0) {
        const ipv4WithPort = raw.match(/^([^:]+):(\d+)$/);
        if (!ipv4WithPort || isIP(ipv4WithPort[1]) !== 4) {
            throw new Error('Enter a valid IPv4 or IPv6 address');
        }
        address = ipv4WithPort[1];
        port = Number(ipv4WithPort[2]);
    }

    if (isIP(address) === 0) {
        throw new Error('Enter a valid IPv4 or IPv6 address');
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error('Enter a valid peer port');
    }
    if (!isLoopbackAddress(address) && !isPrivateNetworkAddress(address)) {
        throw new Error('Use a private LAN or Tailscale IP address');
    }

    const host = isIP(address) === 6 ? `[${address}]` : address;
    return { address, port, target: `${host}:${port}` };
}

function directPeerIdentityRequestAllowed(req) {
    const address = req?.socket?.remoteAddress;
    if (!isLoopbackAddress(address) && !isPrivateNetworkAddress(address)) return false;
    if (req.get?.('origin')) return false;
    const forwarded = ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto']
        .some((name) => req?.headers?.[name] !== undefined);
    if (forwarded) return false;
    try {
        parseDirectPeerAddress(req.get?.('host'));
        return true;
    } catch {
        return false;
    }
}

async function readDirectPeerIdentity({ address, port }) {
    const host = isIP(address) === 6 ? `[${address}]` : address;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    timer.unref?.();
    try {
        const response = await fetch(`http://${host}:${port}/api/network/identity`, {
            headers: { Accept: 'application/json' },
            redirect: 'error',
            signal: controller.signal
        });
        const text = await response.text();
        if (!response.ok) throw new Error('The address did not identify itself as a Grid peer');
        if (text.length > 4096) throw new Error('The peer identity response was too large');
        const identity = JSON.parse(text);
        if (typeof identity?.machineId !== 'string'
            || identity.machineId.length < 1
            || identity.machineId.length > 128
            || !/^[A-Za-z0-9._:-]+$/.test(identity.machineId)
            || !Number.isInteger(identity.port)
            || identity.port < 1
            || identity.port > 65535) {
            throw new Error('The address returned an invalid Grid peer identity');
        }
        return identity;
    } finally {
        clearTimeout(timer);
    }
}

// Host headers Mobile access accepts, chosen so DNS rebinding stays dead
// without an operator-managed allowlist:
//   * A private-network literal IP involves no DNS at all, so there is
//     nothing to rebind — an attacker's page can only reach this server under
//     a NAME it controls, and the browser writes that name into Host. The
//     private-range restriction matters separately from rebinding: a reverse
//     proxy dials this server over loopback, so a public literal such as
//     https://203.0.113.9 would otherwise pass every name guard and hand a
//     publicly exposed proxy renderer access the switch never promises.
//     LAN and tailnet literals are private by construction, so nothing
//     legitimate is lost.
//   * `*.ts.net` names resolve through Tailscale's DNS to the addresses
//     Tailscale assigned; a tailnet owner cannot point one at loopback or at
//     someone else's LAN, which is what a rebinding attack would need.
// Anything else — including any other DNS name the phone's network invents —
// still requires the explicit GRID_TRUSTED_ORIGINS allowlist.
export function isMobileTrustedHostHeader(host) {
    if (!host) return false;
    let hostname;
    try {
        ({ hostname } = new URL(`https://${host}`));
    } catch {
        return false;
    }
    const bare = hostname.startsWith('[') && hostname.endsWith(']')
        ? hostname.slice(1, -1)
        : hostname;
    if (isIP(bare) !== 0) return isPrivateNetworkAddress(bare);
    return bare.length > '.ts.net'.length && bare.endsWith('.ts.net');
}

// Origins Mobile access accepts as a Grid renderer. HTTPS only, for the same
// two reasons GRID_TRUSTED_ORIGINS is HTTPS-only: the profile gate needs a
// secure context to boot at all, and a rebinding attempt cannot authenticate a
// certificate for the attacker's HTTPS name. That remains true whether TLS is
// terminated by Grid's local listener or by a trusted private proxy.
export function isMobileTrustedBrowserOrigin(origin = '') {
    try {
        const url = new URL(origin);
        if (url.protocol !== 'https:') return false;
        return isMobileTrustedHostHeader(url.host);
    } catch {
        return false;
    }
}

// Static renderer assets carry no private state, but serving them to a direct
// LAN peer would violate the same proxy-only boundary that protects the API
// and renderer socket. Keep the address and Host checks explicit and testable.
// The client-address policy is injectable so the Mobile access setting can
// widen it at runtime; the default stays loopback-only.
export function isAuthorizedStaticRequest(
    request,
    isTrustedHostHeader,
    isTrustedClientAddress = isLoopbackAddress
) {
    return isTrustedClientAddress?.(request?.socket?.remoteAddress) === true &&
        isTrustedHostHeader?.(request?.headers?.host) === true;
}

// A native loopback tool may omit Origin. A browser reached through a reverse
// proxy cannot use that exception: it sends Origin, and the proxy also leaves
// forwarding metadata. Requiring a built-in loopback Host and refusing proxy
// headers keeps a remote caller from becoming a trusted renderer merely
// because its proxy rewrites Host to localhost.
export function isAuthorizedRendererUpgrade(
    request,
    isTrustedBrowserOrigin,
    isTrustedClientAddress = isLoopbackAddress
) {
    const address = request?.socket?.remoteAddress;
    if (isTrustedClientAddress?.(address) !== true) return false;
    if (request?.headers?.origin) {
        return isExpectedGridBrowserRequest(request, isTrustedBrowserOrigin);
    }
    // Browsers always send Origin on WebSocket upgrades, so the no-Origin
    // exception belongs to native local tools alone. Whatever the injected
    // client-address policy admits, this branch stays strictly loopback.
    if (!isLoopbackAddress(address)) return false;
    const headers = request?.headers || {};
    const forwarded = ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto']
        .some((name) => headers[name] !== undefined);
    return !forwarded && isBuiltInLoopbackHostHeader(headers.host);
}

// Extra browser origins that may act as a Grid renderer, from
// GRID_TRUSTED_ORIGINS (comma-separated, e.g.
// "https://my-mac.tailnet.ts.net"). Empty by default: Grid stays loopback-only
// unless an operator opts in.
//
// This relaxes the NAME checks only — the Origin header and the Host header.
// Every ADDRESS check is deliberately left untouched, which is the whole
// safety argument: isLoopbackAddress still gates the storage API and the
// renderer WebSocket upgrade, so an allowlisted origin is still unreachable
// from the LAN or the public internet. The connection must arrive from
// 127.0.0.1 regardless of what name it claims.
//
// That is exactly the shape a reverse proxy has. `tailscale serve` terminates
// on the tailnet, authenticates the caller there, and dials this server over
// loopback — measured: remoteAddress ::ffff:127.0.0.1, Host forwarded intact
// as the ts.net name. So the proxy passes the address checks it should pass
// and fails only the name checks this list exists to satisfy. An attacker who
// merely learns the allowlisted name gains nothing, because they still have to
// originate from loopback to use it.
//
// Consequently the name is not a secret and does not need to be. Do not add an
// origin that something other than a trusted local proxy can present.
export function parseTrustedOrigins(raw = '', logger = console) {
    const origins = new Set();
    const hosts = new Set();

    for (const entry of String(raw).split(',')) {
        const value = entry.trim();
        if (!value) continue;
        let url;
        try {
            url = new URL(value);
        } catch {
            logger?.warn?.(`[Grid] Ignoring malformed GRID_TRUSTED_ORIGINS entry: ${value}`);
            continue;
        }
        // Extra origins are remote by definition. Grid's profile gate needs a
        // secure context, and trusting plaintext HTTP would expose storage
        // through the loopback proxy without ever producing a client that can
        // boot. Loopback HTTP remains covered by the built-in trust path.
        if (url.protocol !== 'https:') {
            logger?.warn?.(`[Grid] Ignoring non-HTTPS GRID_TRUSTED_ORIGINS entry: ${value}`);
            continue;
        }
        origins.add(url.origin);
        // URL.host keeps a non-default port and canonicalizes :443 away. The
        // Host-only static and same-origin GET paths have no Origin header to
        // cross-check, so dropping this port would let another proxy on the
        // same hostname inherit access it was never allowlisted for.
        hosts.add(url.host);
    }

    return { origins, hosts };
}

export function startServer(
    preferredPort = 312,
    customDataDir = null,
    staticDir = null,
    options = {}
) {
    assertPatchedRuntime();
    const dataDir = resolveDataDirectory(customDataDir);
    const dataDirLock = acquireDataDirectoryLock(dataDir);
    try {
        const starting = startServerLocked(
            preferredPort,
            dataDir,
            staticDir,
            dataDirLock.release,
            options
        );
        return Promise.resolve(starting).catch((error) => {
            dataDirLock.release();
            throw error;
        });
    } catch (error) {
        dataDirLock.release();
        throw error;
    }
}

async function startServerLocked(
    preferredPort,
    DATA_DIR,
    staticDir,
    releaseDataDirLock,
    options = {}
) {
    const app = express();
    // Identifies this server clock for the lifetime of this server instance.
    // Clients on one server may exchange signed messages with clients reached
    // through the LAN mesh on another server, whose wall clock is a different
    // freshness domain even when both clocks happen to be close.
    const clockId = crypto.randomUUID();

    const trusted = parseTrustedOrigins(process.env.GRID_TRUSTED_ORIGINS || '');
    if (trusted.origins.size > 0) {
        console.log(`[Grid] Trusting additional renderer origins: ${[...trusted.origins].join(', ')}`);
        console.log('[Grid] Connections must still arrive over loopback; LAN clients remain refused.');
    }

    // Machine-wide application settings — cross-profile by design. Mobile
    // access is the profile picker's switch that lets a phone on the user's
    // own LAN or tailnet act as a renderer while Grid runs. Consulted live by
    // the guards below, so flipping the switch needs no restart. A missing or
    // unreadable file fails closed to loopback-only.
    const APP_SETTINGS_FILE = path.join(DATA_DIR, 'app_settings.json');
    const appSettings = {
        mobileAccess: false,
        guestProfilesAllowed: true,
        githubToken: null,
        // The explicit opt-in for the public mesh listener. Disabled by
        // default; GRID_PUBLIC_P2P* environment variables override it for
        // one session without persisting.
        publicMesh: { enabled: false, port: 4312, certPath: null, keyPath: null }
    };
    const normalizePublicMeshSettings = (value) => {
        if (!value || typeof value !== 'object') return null;
        const port = value.port === undefined ? 4312 : Number(value.port);
        if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
        const asPath = (candidate) => (
            typeof candidate === 'string' && candidate.trim() && candidate.length <= 1024
                ? candidate.trim()
                : null
        );
        return {
            enabled: value.enabled === true,
            port,
            certPath: asPath(value.certPath),
            keyPath: asPath(value.keyPath)
        };
    };
    // A GitHub token is a single secret-shaped line; anything else (objects,
    // whitespace runs, kilobytes of noise) is a mistake, not a token.
    const normalizeGithubToken = (value) => {
        if (typeof value !== 'string') return null;
        const token = value.trim();
        return token && token.length <= 255 && /^[\x21-\x7e]+$/.test(token) ? token : null;
    };
    // The file can hold the GitHub token, so it stays owner-only. chmod also
    // repairs files an older version created with the default umask — a
    // creation-time mode alone would leave those readable.
    const restrictAppSettingsFile = () => {
        try {
            fs.chmodSync(APP_SETTINGS_FILE, 0o600);
        } catch { /* e.g. Windows ACLs; the write mode below still applies */ }
    };
    try {
        if (fs.existsSync(APP_SETTINGS_FILE)) {
            restrictAppSettingsFile();
            const raw = JSON.parse(fs.readFileSync(APP_SETTINGS_FILE, 'utf-8'));
            appSettings.mobileAccess = raw?.mobileAccess === true;
            appSettings.guestProfilesAllowed = raw?.guestProfilesAllowed === undefined
                ? true : raw.guestProfilesAllowed === true;
            appSettings.githubToken = normalizeGithubToken(raw?.githubToken);
            const publicMeshSettings = normalizePublicMeshSettings(raw?.publicMesh);
            if (publicMeshSettings) appSettings.publicMesh = publicMeshSettings;
        }
    } catch (error) {
        appSettings.guestProfilesAllowed = false;
        console.warn(`[Grid] Ignoring unreadable app settings: ${error.message}`);
    }
    const mobileAccessEnabled = () => appSettings.mobileAccess === true;
    // Persist before the live values move: a failed write must leave the
    // running guards, the stored state, and what callers report all agreeing.
    // Mutating first would widen access in memory while the endpoint returns
    // 500 and the switch still shows off.
    const persistAppSettings = (next) => {
        fs.writeFileSync(
            APP_SETTINGS_FILE,
            JSON.stringify(next, null, 2),
            { mode: 0o600 }
        );
        // writeFileSync applies its mode only when creating the file.
        restrictAppSettingsFile();
        Object.assign(appSettings, next);
    };
    const setMobileAccess = (enabled) => {
        persistAppSettings({ ...appSettings, mobileAccess: enabled === true });
    };
    // The self-update GitHub token, stored machine-wide because updates are a
    // machine concern, not a profile one. Read-only repo access is all it
    // should ever carry; it is written through the host-machine-guarded
    // app-settings route and never reported back out — routes expose only
    // whether one is configured.
    const setGithubToken = (token) => {
        persistAppSettings({ ...appSettings, githubToken: normalizeGithubToken(token) });
    };
    const githubTokenConfigured = () => !!appSettings.githubToken;
    const setPublicMeshSettings = (settings) => {
        persistAppSettings({ ...appSettings, publicMesh: settings });
    };
    // Environment variables force the listener on for one session (headless
    // operators); otherwise the persisted app setting decides.
    const resolvePublicMeshBootConfig = () => {
        if (process.env.GRID_PUBLIC_P2P === 'true') {
            const port = Number(process.env.GRID_PUBLIC_P2P_PORT);
            return {
                enabled: true,
                port: Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 4312,
                certPath: process.env.GRID_PUBLIC_P2P_CERT || null,
                keyPath: process.env.GRID_PUBLIC_P2P_KEY || null
            };
        }
        return { ...appSettings.publicMesh };
    };

    let shellVersion = '0.0.0';
    try {
        shellVersion = JSON.parse(
            fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')
        ).version || shellVersion;
    } catch (error) {
        console.warn(`[CoreImages] Could not read the shell version: ${error.message}`);
    }
    const coreImageService = createCoreImageService({
        dataDir: DATA_DIR,
        shellVersion,
        trustedKeys: options?.coreImages?.trustedKeys || null,
        fetchImpl: options?.coreImages?.fetchImpl || globalThis.fetch,
        now: options?.coreImages?.now,
        sessionId: options?.coreImages?.sessionId,
        logger: options?.coreImages?.logger || console
    });
    if (mobileAccessEnabled()) {
        console.log('[Grid] Mobile access is enabled: LAN/tailnet clients may connect as renderers.');
    }

    // The client-address policy every renderer surface shares. Loopback
    // always; the user's own private networks only while Mobile access is on.
    // The public internet is never admitted by this function.
    const isRendererClientAddress = (address) =>
        isLoopbackAddress(address) ||
        (mobileAccessEnabled() && isPrivateNetworkAddress(address));

    // Packaged/static launches may ask this process to terminate HTTPS
    // directly as well as keeping the ordinary localhost HTTP listener.
    // A persistent per-install CA lets a phone trust this Grid once; the
    // server leaf is then reissued as private LAN/tailnet addresses change.
    const localHttpsOptions = options?.localHttps === true
        ? {}
        : (options?.localHttps || null);
    const localHttpsState = {
        material: null,
        server: null,
        port: null,
        error: null
    };
    if (localHttpsOptions) {
        try {
            const names = collectLocalHttpsNames({
                extraHosts: localHttpsOptions.hosts
                    ?? process.env.GRID_HTTPS_HOSTS
                    ?? '',
                allowAddress: (address) =>
                    isLoopbackAddress(address) || isPrivateNetworkAddress(address)
            });
            localHttpsState.material = ensureLocalHttpsIdentity(DATA_DIR, names);
        } catch (error) {
            localHttpsState.error = error;
            console.warn(`[Grid] Local HTTPS is unavailable: ${error.message}`);
        }
    }

    const isTrustedBrowserOrigin = (origin = '') => {
        try {
            const url = new URL(origin);
            if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
            return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
                trusted.origins.has(url.origin) ||
                (mobileAccessEnabled() && isMobileTrustedBrowserOrigin(origin));
        } catch {
            return false;
        }
    };
    // The Host header of a request that already arrived over loopback. During
    // DNS rebinding this is the one header still carrying the attacker's
    // hostname, because the browser resolved that name to 127.0.0.1. An absent
    // Host is treated as local: HTTP/1.1 requires it and browsers both always
    // send it and forbid scripts from setting it, so only a native tool can
    // produce a request without one.
    const isLoopbackHostHeader = (host) => {
        if (!host) return true;
        if (isBuiltInLoopbackHostHeader(host)) return true;
        if (mobileAccessEnabled() && isMobileTrustedHostHeader(host)) return true;
        try {
            // Extra origins are HTTPS-only. Parsing as https canonicalizes a
            // bare Host and an explicit :443 to the same trusted authority
            // while retaining every non-default port.
            return trusted.hosts.has(new URL(`https://${host}`).host);
        } catch {
            return false;
        }
    };
    // Renderer WebSocket upgrades. `wss` carries the room roster, chat,
    // direct messages, and voice signaling, and anything that upgrades here is
    // fanned out to every local client and into the LAN mesh — so the socket
    // must belong to this machine's own Grid renderer.
    //
    // Two independent conditions, because they stop different attackers:
    //   * a loopback peer address stops the LAN and the public internet
    //     (`server.listen(port)` binds every interface);
    //   * a trusted, port-matched Origin stops a page from some *other* origin
    //     in a browser on this machine, which connects from loopback and so
    //     passes the first test. A native local tool may omit Origin, but then
    //     its Host must still be a built-in loopback name: a reverse proxy also
    //     makes remote callers look loopback, and its forwarded external Host
    //     must not bypass GRID_TRUSTED_ORIGINS.
    // Mesh links are gated separately by the `x-grid-p2p` header, which no
    // browser can set, and never reach this function.
    // Storage contains private local bytes. Browser access is limited to the
    // local Grid renderer; server-to-server mesh traffic uses WebSockets and
    // does not need these HTTP routes. This also makes CORS preflights stop an
    // arbitrary web page from filling or deleting localhost storage.
    // Baseline response headers. `frame-ancestors 'self'` keeps an arbitrary
    // page — including one browsed inside Grid itself — from framing Grid's
    // own app or its storage responses, without touching anything else about
    // how the page loads.
    //
    // It must stay `'self'` and not `'none'`: the PDF plugin fallback frames a
    // `blob:` URL created by the Grid document (WorldInteractions.js:5413), and
    // a `blob:` document inherits its creator's CSP, so `'none'` would blank
    // the documented fallback that the verification matrix covers.
    //
    // Note what this does NOT do: `frame-ancestors` constrains framing only. It
    // is no defense against a browsed page *navigating* to Grid's origin —
    // that is what sanitizeGuestUrl and the navigation handlers in
    // electron/browser-windows.js are for.
    app.use((_req, res, next) => {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Content-Security-Policy', "frame-ancestors 'self'");
        next();
    });
    app.use(cors({
        origin(origin, callback) {
            callback(null, !origin || isTrustedBrowserOrigin(origin));
        }
    }));
    // Whether this HTTP request may act as a Grid renderer. Address first —
    // loopback, or the user's own private network while Mobile access is on.
    // Then one of two name paths:
    //   * Never trust Origin merely because it matches Host: both values use
    //     the attacker's hostname during a DNS-rebinding request to loopback.
    //   * The no-Origin branch exists for native local tools, but browsers
    //     also omit Origin on same-origin GETs — so a page on a rebound
    //     hostname (evil.test resolving to 127.0.0.1) arrives here with no
    //     Origin, `Sec-Fetch-Site: same-origin`, and a loopback peer address,
    //     and would otherwise read storage. The Host header is the one value
    //     that still carries the attacker's name in that request, so it must
    //     pass the same trust rules; every name Mobile access adds there is
    //     rebinding-proof by construction (literal IPs and *.ts.net).
    const isAuthorizedRendererHttpRequest = (req) => {
        if (!isRendererClientAddress(req.socket.remoteAddress)) return false;
        const origin = req.get('origin');
        const fetchSite = req.get('sec-fetch-site');
        const trustedBrowser = origin && isTrustedBrowserOrigin(origin);
        const trustedLocalTool = !origin &&
            (!fetchSite || ['same-origin', 'same-site', 'none'].includes(fetchSite)) &&
            isLoopbackHostHeader(req.get('host'));
        return !!(trustedBrowser || trustedLocalTool);
    };
    app.use('/api/storage', (req, res, next) => {
        // Origin/Host headers are attacker-controlled. The storage API is for
        // the renderer running on this machine — or, with Mobile access on,
        // for the user's own device on their own network — so an arbitrary
        // client never gets to these routes by forging a same-origin-looking
        // request.
        if (isAuthorizedRendererHttpRequest(req)) return next();
        return res.status(403).json({ error: 'Local Grid storage access only' });
    });
    app.use('/api/feedback', (req, res, next) => {
        if (isAuthorizedRendererHttpRequest(req)) return next();
        return res.status(403).json({ error: 'Local Grid feedback access only' });
    });
    app.use('/api/core-images', (req, res, next) => {
        if (isAuthorizedRendererHttpRequest(req)) return next();
        return res.status(403).json({ error: 'Local Grid core-image access only' });
    });
    // Feedback is a small text form. Parse it under a tight cap before the
    // general storage-oriented JSON parser below; body-parser marks the
    // request as parsed, so the later 50 MiB parser leaves it alone.
    app.use('/api/feedback', bodyParser.json({ limit: FEEDBACK_REQUEST_LIMIT_BYTES }));
    app.use('/api/feedback', (error, _req, res, next) => {
        if (!error) return next();
        if (error?.type === 'entity.too.large') {
            return res.status(413).json({ error: 'Feedback is too large' });
        }
        if (error instanceof SyntaxError) {
            return res.status(400).json({ error: 'Feedback must be valid JSON' });
        }
        return next(error);
    });
    // A .gridcore artifact is JSON containing base64 files. Its decoded image
    // is capped at 48 MiB by the verifier; base64 expansion needs a slightly
    // larger parser ceiling on this one host-authorized endpoint.
    app.use('/api/core-images/install', bodyParser.json({ limit: '70mb' }));
    app.use('/api/core-images/install', (error, _req, res, next) => {
        if (!error) return next();
        if (error?.type === 'entity.too.large') {
            return res.status(413).json({ error: 'Core image artifact is too large' });
        }
        if (error instanceof SyntaxError) {
            return res.status(400).json({ error: 'Core image artifact must be valid JSON' });
        }
        return next(error);
    });
    app.use((req, res, next) => {
        const isLongBlobIngest = req.method === 'POST' &&
            /^\/api\/storage\/blob(?:\/[a-f0-9]{64})?\/?$/.test(req.path) &&
            req.is('application/octet-stream');
        if (isLongBlobIngest) return next();

        // Replacing Node's global parser deadline must not make ordinary JSON
        // or unknown routes unbounded. Only the loopback-authorized streaming
        // blob endpoints above are exempt from this absolute body deadline.
        const timer = setTimeout(() => {
            if (!res.headersSent) {
                res.status(408).set('Connection', 'close').end();
            }
            req.destroy();
        }, HTTP_STANDARD_REQUEST_TIMEOUT_MS);
        timer.unref?.();
        const clear = () => clearTimeout(timer);
        req.once('end', clear);
        req.once('aborted', clear);
        res.once('close', clear);
        next();
    });
    app.use(bodyParser.json({ limit: '50mb' }));

    const coreImageRouteError = (res, error, action) => {
        const expected = error instanceof CoreImageError;
        if (!expected) console.error(`[CoreImages] ${action} failed:`, error);
        return res.status(expected ? error.status : 500).json({
            error: expected ? error.message : `Core image ${action.toLowerCase()} failed`,
            code: expected ? error.code : 'core-image-error'
        });
    };

    // Boot is separate from passive status: asking to render the settings
    // pane must never start the candidate's crash-detection clock.
    app.post('/api/core-images/boot', (_req, res) => {
        try {
            res.set('Cache-Control', 'no-store');
            return res.json(coreImageService.bootSelection());
        } catch (error) {
            return coreImageRouteError(res, error, 'Boot selection');
        }
    });
    app.post('/api/core-images/boot-confirmed', (req, res) => {
        try {
            return res.json(coreImageService.confirmBoot(req.body));
        } catch (error) {
            return coreImageRouteError(res, error, 'Boot confirmation');
        }
    });
    app.post('/api/core-images/boot-failed', (req, res) => {
        try {
            return res.json(coreImageService.reportBootFailure(req.body));
        } catch (error) {
            return coreImageRouteError(res, error, 'Boot rollback');
        }
    });
    // Shared by the built app and core images; see compressed-assets.js for why
    // no other route may use it. A proxy also dials over loopback, but keeps
    // the public Host, so only this machine's own windows skip compression.
    const gzipCache = createGzipCache();
    const isOwnMachineRequest = (req) => isLoopbackAddress(req.socket.remoteAddress) &&
        isBuiltInLoopbackHostHeader(req.get('host'));
    app.use('/api/core-images/active', async (req, res) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
            return res.status(405).set('Allow', 'GET, HEAD').end();
        }
        let requested = '';
        try { requested = decodeURIComponent(req.path).replace(/^\/+/, ''); } catch {
            return res.status(400).json({ error: 'Invalid core image path' });
        }
        const [imageId, ...pathParts] = requested.split('/');
        const file = coreImageService.resolveImageFile(imageId, pathParts.join('/'));
        if (!file) return res.status(404).json({ error: 'Core image file not found' });
        const { absolute, relative, manifest, bytes } = file;
        const descriptor = manifest.files[relative];
        const compressible = isCompressiblePath(relative);
        let body = null;
        if (compressible && !isOwnMachineRequest(req) && acceptsGzip(req)) {
            // Keyed by the signed hash, so a cached copy can only ever be of
            // these exact bytes. The plain file remains the fallback.
            body = await gzipCache.get(descriptor.sha256, () => bytes).catch(() => null);
        }
        res.set({
            'Cache-Control': 'no-store',
            'Content-Length': body ? body.length : descriptor.size,
            'X-Core-Image-Id': manifest.imageId
        });
        if (compressible) res.vary('Accept-Encoding');
        if (body) res.set('Content-Encoding', 'gzip');
        res.type(path.extname(relative) || 'application/octet-stream');
        if (req.method === 'HEAD') return res.end();
        if (body) return res.end(body);
        const stream = fs.createReadStream(absolute);
        stream.once('error', (error) => {
            console.warn(`[CoreImages] Could not stream ${relative}: ${error.message}`);
            if (!res.headersSent) res.status(500).end();
            else res.destroy();
        });
        return stream.pipe(res);
    });

    // Direct peer discovery is server-to-server only. It exposes only the
    // opaque machine id and listening port needed to establish a mesh socket;
    // browser Origins, forwarded requests, and public source/Host addresses
    // are refused. The variables are filled before the server begins accepting
    // requests, while declaring the route here keeps packaged static middleware
    // from swallowing the private-network probe.
    let machineId = null;
    let p2pManager = null;
    let serverIdentity = null;
    let serverIdentityError = null;
    const profileAdministration = new ProfileAdministration(DATA_DIR, () => serverIdentity,
        { guestProfilesAllowed: () => appSettings.guestProfilesAllowed });
    let publicMesh = null;
    const ensurePublicMesh = async () => {
        if (publicMesh || !serverIdentity || !p2pManager) return publicMesh;
        publicMesh = new PublicMeshManager({
            identity: serverIdentity,
            p2p: p2pManager,
            machineId,
            serverPort: p2pManager.serverPort,
            dataDir: DATA_DIR
        });
        const meshBootConfig = resolvePublicMeshBootConfig();
        if (meshBootConfig.enabled) {
            try {
                await publicMesh.configure(meshBootConfig);
            } catch (error) {
                console.error(`[PublicMesh] Listener failed to start: ${error.message}`);
            }
        }
        return publicMesh;
    };
    const challengeLocalProfiles = () => {
        if (!serverIdentity) return;
        for (const client of clients.values()) {
            client.ws.identifyChallenge = crypto.randomBytes(IDENTIFY_CHALLENGE_BYTES).toString('hex');
            try {
                client.ws.send(JSON.stringify({
                    type: 'identify-challenge',
                    payload: {
                        challenge: client.ws.identifyChallenge,
                        serverPublicKey: serverIdentity.publicKeyHex
                    }
                }));
            } catch { /* renderer disconnected */ }
        }
    };
    app.get('/api/network/identity', (req, res) => {
        if (!directPeerIdentityRequestAllowed(req)) {
            return res.status(403).json({ error: 'Grid peer identity is private-network only' });
        }
        if (!machineId || !p2pManager) {
            return res.status(503).json({ error: 'Grid peer networking is still starting' });
        }
        res.set('Cache-Control', 'no-store');
        return res.json({ machineId, port: p2pManager.serverPort });
    });
    app.get('/api/network/discovery', (req, res) => {
        if (!isHostMachineWriteRequest(req)) {
            return res.status(403).json({ error: 'LAN diagnostics are only available on this machine' });
        }
        res.set('Cache-Control', 'no-store');
        return res.json(p2pManager?.getDiscoveryStatus() || {
            platform: process.platform,
            state: process.env.GRID_DISABLE_P2P === 'true' ? 'disabled' : 'searching'
        });
    });

    // Serve the built app (packaged Electron passes dist/). Loading over
    // http instead of file:// keeps the whole web platform available —
    // real Workers, fetch of wasm/font assets (pdf.js image decoding),
    // blob workers — none of which work from file URLs.
    if (staticDir && fs.existsSync(staticDir)) {
        // Same Host requirement as the storage guard above, for the same
        // rebinding reason. Every /api route already sat behind that guard, so
        // the bundle was the one thing a page on a rebound hostname
        // (evil.test, or 127.0.0.1.nip.io, resolving to 127.0.0.1) could still
        // fetch — Grid's own app shell, served at an origin that is not Grid's.
        // The renderer now uses same-origin storage behind an opted-in proxy,
        // so the bundle must retain the peer-address boundary too; trusting a
        // Host name alone would let a LAN client forge that name and fetch it.
        app.use((req, res, next) => {
            if (isAuthorizedStaticRequest(req, isLoopbackHostHeader, isRendererClientAddress)) {
                return next();
            }
            return res.status(403).type('text/plain').send('Local Grid access only');
        }, compressedStatic(staticDir, {
            cache: gzipCache,
            skip: isOwnMachineRequest
        }), express.static(staticDir));
        console.log(`Serving app from ${staticDir}`);
    }

    // Writes that alter the HOST MACHINE — applying an update, flipping
    // machine-wide settings — belong to the machine's owner alone. Unlike the
    // renderer predicate above, this refuses Mobile access clients and
    // proxied origins: the request must arrive from loopback with a loopback
    // browser Origin, or as a genuine no-Origin local tool carrying no proxy
    // metadata. A proxied or mobile renderer arrives over loopback too, but
    // its Origin is the proxy's or tailnet's name, so it can read host state
    // and never mutate it.
    const isLoopbackBrowserOrigin = (origin = '') => {
        try {
            const url = new URL(origin);
            if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
            return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
        } catch {
            return false;
        }
    };
    const isHostMachineWriteRequest = (req) => {
        if (!isLoopbackAddress(req.socket.remoteAddress)) return false;
        const origin = req.get('origin');
        const fetchSite = req.get('sec-fetch-site');
        const forwarded = ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto']
            .some((name) => req.headers[name] !== undefined);
        const localBrowser = origin && isLoopbackBrowserOrigin(origin);
        const localTool = !origin && !forwarded &&
            (!fetchSite || ['same-origin', 'same-site', 'none'].includes(fetchSite)) &&
            isBuiltInLoopbackHostHeader(req.get('host'));
        return !!(localBrowser || localTool);
    };

    app.get('/api/core-images/status', (_req, res) => {
        try {
            res.set('Cache-Control', 'no-store');
            return res.json(coreImageService.getStatus());
        } catch (error) {
            return coreImageRouteError(res, error, 'Status');
        }
    });
    app.put('/api/core-images/developer-mode', (req, res) => {
        if (!isHostMachineWriteRequest(req)) {
            return res.status(403).json({
                error: 'Core image Developer Mode can only be changed from this machine'
            });
        }
        if (typeof req.body?.enabled !== 'boolean') {
            return res.status(400).json({ error: 'enabled must be a boolean' });
        }
        try {
            return res.json(coreImageService.setDeveloperMode(req.body.enabled));
        } catch (error) {
            return coreImageRouteError(res, error, 'Developer Mode change');
        }
    });
    app.post('/api/core-images/install', async (req, res) => {
        if (!isHostMachineWriteRequest(req)) {
            return res.status(403).json({
                error: 'Core images can only be installed from this machine'
            });
        }
        try {
            if (typeof req.body?.url === 'string') {
                return res.json(await coreImageService.installFromUrl(req.body.url, {
                    githubToken: appSettings.githubToken || process.env.GH_TOKEN ||
                        process.env.GITHUB_TOKEN || null
                }));
            }
            const artifact = req.body?.artifact || req.body;
            return res.json(coreImageService.installArtifact(artifact));
        } catch (error) {
            return coreImageRouteError(res, error, 'Install');
        }
    });
    app.delete('/api/core-images/:imageId', (req, res) => {
        if (!isHostMachineWriteRequest(req)) {
            return res.status(403).json({ error: 'Core images can only be deleted from this machine' });
        }
        try {
            return res.json(coreImageService.remove(req.params.imageId));
        } catch (error) {
            return coreImageRouteError(res, error, 'Delete');
        }
    });
    app.post('/api/core-images/activate', (req, res) => {
        if (!isHostMachineWriteRequest(req)) {
            return res.status(403).json({
                error: 'Core images can only be activated from this machine'
            });
        }
        try {
            if (req.body?.source === 'bundled') {
                return res.json(coreImageService.useBundled());
            }
            return res.json(coreImageService.activate(req.body?.imageId));
        } catch (error) {
            return coreImageRouteError(res, error, 'Activation');
        }
    });

    app.get('/api/network/connections', (req, res) => {
        if (!isHostMachineWriteRequest(req)) {
            return res.status(403).json({ error: 'Server connections can only be viewed from this machine' });
        }
        if (!p2pManager) return res.status(503).json({ error: 'Grid peer networking is still starting' });
        res.set('Cache-Control', 'no-store');
        return res.json({ connections: p2pManager.getConnections() });
    });
    app.post('/api/network/connections/disconnect', (req, res) => {
        if (!isHostMachineWriteRequest(req)) {
            return res.status(403).json({ error: 'Server connections can only be stopped from this machine' });
        }
        if (typeof req.body?.peerId !== 'string' || req.body.peerId.length > 512) {
            return res.status(400).json({ error: 'Choose a server connection to disconnect' });
        }
        if (!p2pManager) return res.status(503).json({ error: 'Grid peer networking is still starting' });
        if (!p2pManager.disconnectPeer(req.body.peerId)) {
            return res.status(404).json({ error: 'That server connection is no longer available' });
        }
        return res.json({ disconnected: true, connections: p2pManager.getConnections() });
    });

    app.post('/api/network/connections', async (req, res) => {
        if (!isHostMachineWriteRequest(req)) {
            return res.status(403).json({
                error: 'Direct peer connections can only be started from this machine'
            });
        }

        let requested;
        try {
            requested = parseDirectPeerAddress(req.body?.address);
        } catch (error) {
            return res.status(400).json({ error: error.message });
        }
        if (!p2pManager) {
            return res.status(503).json({ error: 'Grid peer networking is still starting' });
        }

        try {
            const identity = await readDirectPeerIdentity(requested);
            const connected = await p2pManager.connectDirect(
                requested.address,
                identity.port,
                identity.machineId
            );
            const host = isIP(requested.address) === 6
                ? `[${requested.address}]`
                : requested.address;
            return res.json({
                connected: true,
                target: `${host}:${identity.port}`,
                peerId: connected.peerId
            });
        } catch (error) {
            const message = error?.name === 'AbortError'
                ? 'Timed out while contacting that Grid peer'
                : (error?.message || 'Could not connect to that Grid peer');
            console.warn(`[P2P] Direct connection to ${requested.target} failed: ${message}`);
            const code = error?.cause?.code || error?.code;
            const lanAccessFailed = ['EPERM', 'EACCES', 'EHOSTUNREACH', 'ENETUNREACH'].includes(code);
            return res.status(502).json({ error: message, lanAccessFailed });
        }
    });

    // ----- Server identity, ownership claims, and the public mesh ----------
    //
    // Reads follow the ordinary renderer guard; every mutation uses the
    // strict host-machine guard, and the destructive/durable ones are
    // additionally challenge-bound and signature-verified inside
    // ServerIdentityService. The renderer signs with the unlocked profile's
    // vault key; only signed artifacts ever reach these routes.
    const identityMutation = (failure, handler) => async (req, res) => {
        if (!isHostMachineWriteRequest(req)) {
            return res.status(403).json({ error: 'Server ownership can only be changed from this machine' });
        }
        if (!serverIdentity) {
            return res.status(503).json({ error: 'Server identity is unavailable' });
        }
        try {
            return res.json(await handler(req));
        } catch (error) {
            const status = Number.isInteger(error?.status) ? error.status : 500;
            return res.status(status).json({ error: error?.message || failure });
        }
    };

    app.get('/api/server-identity', (req, res) => {
        if (!isAuthorizedRendererHttpRequest(req)) {
            return res.status(403).json({ error: 'Local Grid access only' });
        }
        res.set('Cache-Control', 'no-store');
        const canManage = isHostMachineWriteRequest(req);
        const publicMeshSettings = {
            ...appSettings.publicMesh,
            certPath: canManage ? appSettings.publicMesh.certPath : null,
            keyPath: canManage ? appSettings.publicMesh.keyPath : null,
            certificateConfigured: !!(
                appSettings.publicMesh.certPath && appSettings.publicMesh.keyPath)
        };
        if (!serverIdentity) {
            return res.json({
                unavailable: true,
                error: serverIdentityError
                    ? `Server identity is unavailable: ${serverIdentityError}`
                    : 'Server identity is unavailable',
                recoveryPhrase: canManage ? 'RESET CORRUPT SERVER IDENTITY' : null,
                publicMesh: null,
                publicMeshSettings,
                publicMeshEnvForced: process.env.GRID_PUBLIC_P2P === 'true',
                publicMeshCanManage: canManage
            });
        }
        return res.json({
            ...serverIdentity.describe(),
            privacy: String(process.env.GRID_SERVER_PRIVACY || '').slice(0, 1500),
            administration: { mobileAccess: mobileAccessEnabled(),
                guestProfilesAllowed: appSettings.guestProfilesAllowed,
                localHttpsPort: localHttpsState.port || null,
                admins: Object.keys(profileAdministration.state.admins).filter(key => profileAdministration.role(key) === 'admin'),
                canManage: canManage },
            publicMesh: publicMesh ? publicMesh.status() : null,
            publicMeshSettings,
            publicMeshEnvForced: process.env.GRID_PUBLIC_P2P === 'true',
            publicMeshCanManage: canManage
        });
    });
    app.post('/api/server-identity/recover', async (req, res) => {
        if (!isHostMachineWriteRequest(req)) {
            return res.status(403).json({ error: 'Server identity recovery can only run on this machine' });
        }
        if (serverIdentity) {
            return res.status(409).json({ error: 'The server identity is healthy; use the normal reset action' });
        }
        if (req.body?.confirm !== 'RESET CORRUPT SERVER IDENTITY') {
            return res.status(400).json({ error: 'Type "RESET CORRUPT SERVER IDENTITY" to recover' });
        }
        const identityDir = path.join(DATA_DIR, 'server_identity');
        const quarantine = path.join(DATA_DIR, `server_identity.corrupt-${Date.now()}`);
        let moved = false;
        try {
            if (fs.existsSync(identityDir)) {
                fs.renameSync(identityDir, quarantine);
                moved = true;
            }
            serverIdentity = await ServerIdentityService.load(DATA_DIR, { machineId });
            serverIdentityError = null;
            await ensurePublicMesh();
            challengeLocalProfiles();
            console.warn(`[Identity] Quarantined the damaged identity as ${path.basename(quarantine)}`);
            return res.json({
                recovered: true,
                quarantined: moved ? path.basename(quarantine) : null,
                ...serverIdentity.describe(),
                publicMesh: publicMesh ? publicMesh.status() : null
            });
        } catch (error) {
            serverIdentity = null;
            serverIdentityError = error.message;
            try { fs.rmSync(identityDir, { recursive: true, force: true }); } catch { /* best effort */ }
            if (moved) {
                try { fs.renameSync(quarantine, identityDir); } catch { /* preserve quarantine */ }
            }
            return res.status(500).json({ error: `Could not recover the server identity: ${error.message}` });
        }
    });

    app.post('/api/server-identity/challenge', identityMutation('Could not issue a challenge', async () => ({
        challenge: serverIdentity.issueChallenge(),
        serverPublicKey: serverIdentity.publicKeyHex
    })));
    app.get('/api/profile-administration/access/:id', (req, res) => {
        if (!isAuthorizedRendererHttpRequest(req)) return res.status(403).json({ error: 'Local Grid access only' });
        res.set('Cache-Control', 'no-store');
        try { res.json(profileAdministration.access(req.params.id)); }
        catch (error) { res.status(error.status || 500).json({ error: error.message }); }
    });
    app.post('/api/profile-administration/list', identityMutation('Could not list profiles', async req => {
        await profileAdministration.authorize('profiles-list', null, req.body?.requestProof);
        return { profiles: profileAdministration.list() };
    }));
    app.post('/api/profile-administration/guest-access', identityMutation('Could not change guest access', async req => {
        const body = { guestProfilesAllowed: req.body?.guestProfilesAllowed };
        if (typeof body.guestProfilesAllowed !== 'boolean') throw Object.assign(new Error('guestProfilesAllowed must be a boolean'), { status: 400 });
        await profileAdministration.authorize('guest-access', body, req.body?.requestProof);
        persistAppSettings({ ...appSettings, ...body });
        if (!body.guestProfilesAllowed) {
            for (const [socket, client] of clients) {
                if (!profileAdministration.denied(client.user?.publicKey)) continue;
                socket.send(JSON.stringify({ type: 'profile-access-denied' }));
                socket.close(1008, 'Guest profiles disabled by the server administrator');
            }
        }
        return body;
    }));
    app.post('/api/profile-administration/update', identityMutation('Could not update the profile', async req => {
        const body = req.body?.operation;
        if (!body || typeof body !== 'object') throw Object.assign(new Error('Missing profile operation'), { status: 400 });
        const actor = await profileAdministration.authorize('profiles-update', body, req.body?.requestProof,
            { ownerOnly: ['grant-admin', 'revoke-admin'].includes(body.action) });
        const result = profileAdministration.update(actor, body);
        if (['disable', 'delete'].includes(body.action)) {
            for (const [socket, client] of clients) {
                if (client.user?.publicKey !== body.publicKey) continue;
                socket.send(JSON.stringify({ type: 'profile-access-denied' }));
                socket.close(1008, 'Profile disabled by the server administrator');
            }
        }
        return result;
    }));
    app.post('/api/server-identity/claim', identityMutation('Could not claim this server', async (req) => {
        if (profileAdministration.denied(req.body?.claim?.ownerPublicKey)) throw Object.assign(new Error('Enable this profile before claiming the server'), { status: 403 });
        return { record: await serverIdentity.applyClaim(req.body || {}) };
    }));
    app.post('/api/server-identity/refresh', identityMutation('Could not refresh the claim', async (req) => ({
        record: await serverIdentity.applyClaim(req.body || {}, { action: 'refresh' })
    })));
    app.post('/api/server-identity/transfer', identityMutation('Could not start the transfer', async (req) => ({
        pendingTransfer: await serverIdentity.beginTransfer(req.body || {})
    })));
    app.post('/api/server-identity/transfer-accept', identityMutation('Could not accept the transfer', async (req) => {
        if (profileAdministration.denied(req.body?.claim?.ownerPublicKey)) throw Object.assign(new Error('Enable this profile before accepting ownership'), { status: 403 });
        return { record: await serverIdentity.acceptTransfer(req.body || {}) };
    }));
    app.post('/api/server-identity/transfer-cancel', identityMutation(
        'Could not cancel the transfer', async (req) => {
            await serverIdentity.cancelTransfer(req.body || {});
            return { pendingTransfer: null };
        }
    ));
    app.post('/api/server-identity/revoke', identityMutation('Could not revoke the claim', async (req) => {
        const revocation = await serverIdentity.revoke(req.body || {});
        return { revocation };
    }));
    app.post('/api/server-identity/rotate', identityMutation('Could not rotate the server identity', async (req) => {
        const rotation = await serverIdentity.rotate(req.body || {});
        challengeLocalProfiles();
        return rotation;
    }));
    app.post('/api/server-identity/reset', identityMutation('Could not reset the server identity', async (req) => {
        // Destructive recovery: an explicit confirmation phrase stands in
        // for a signature, because this path exists precisely for the case
        // where the owner's identity is lost.
        const shortFingerprint = serverIdentity.fingerprint.slice(0, 20)
            .toUpperCase().match(/.{4}/g).join('-');
        const expected = `RESET ${shortFingerprint}`;
        if (req.body?.confirm !== expected) {
            const error = new Error(`Type "${expected}" to reset this server identity`);
            error.status = 400;
            throw error;
        }
        if (serverIdentity.ownerPublicKey) await profileAdministration.authorize('reset', { confirm: req.body.confirm }, req.body.requestProof, { ownerOnly: true });
        const result = await serverIdentity.reset();
        publicMesh?.dropAuthenticatedPeers();
        challengeLocalProfiles();
        console.warn('[Identity] Server identity was destructively reset');
        return result;
    }));
    app.post('/api/server-identity/invite', identityMutation('Could not create a pairing invite', async () => (
        serverIdentity.createInvite()
    )));
    app.post('/api/server-identity/trust', identityMutation('Could not update the block lists', async (req) => {
        const trust = serverIdentity.setBlockedKeys(req.body || {});
        // Forgetting a server has to withdraw its standing permission to call
        // in, not just the renderer's own pin — otherwise "forget" leaves the
        // server able to reconnect inbound forever.
        const disallow = req.body?.disallowServers;
        if (disallow !== undefined) {
            if (!Array.isArray(disallow) || disallow.length > 1000) {
                const error = new Error('disallowServers must be an array of server keys');
                error.status = 400;
                throw error;
            }
            for (const key of disallow) serverIdentity.disallowServer(key);
        }
        publicMesh?.enforceBlocks();
        return { trust: serverIdentity.trust };
    }));

    // Authenticated public connections. The handshake and its verification
    // run here; the renderer applies trust policy (friend keys, pins,
    // first-connection confirmation) and then completes or declines the
    // pending admission.
    app.post('/api/network/public-connect', async (req, res) => {
        if (!isHostMachineWriteRequest(req)) {
            return res.status(403).json({ error: 'Public peer connections can only be started from this machine' });
        }
        if (!publicMesh || !serverIdentity) {
            return res.status(503).json({ error: 'Public peer networking is unavailable' });
        }
        const inviteToken = typeof req.body?.inviteToken === 'string'
            && req.body.inviteToken.length >= 16 && req.body.inviteToken.length <= 128
            ? req.body.inviteToken
            : null;
        const expectedFingerprint = typeof req.body?.fingerprint === 'string'
            && /^[0-9a-f]{64}$/.test(req.body.fingerprint)
            ? req.body.fingerprint
            : null;
        try {
            const result = await publicMesh.connect(req.body?.address, {
                inviteToken,
                expectedFingerprint
            });
            return res.json(result);
        } catch (error) {
            const status = Number.isInteger(error?.status) ? error.status : 502;
            return res.status(status).json({
                error: error?.message || 'Could not connect to that Grid server',
                code: error?.code ?? null
            });
        }
    });
    app.post('/api/network/public-connect/complete', async (req, res) => {
        if (!isHostMachineWriteRequest(req)) {
            return res.status(403).json({ error: 'Public peer connections can only be completed from this machine' });
        }
        if (!publicMesh) {
            return res.status(503).json({ error: 'Public peer networking is unavailable' });
        }
        const token = req.body?.pending;
        if (typeof token !== 'string' || !/^[0-9a-f]{32}$/.test(token)) {
            return res.status(400).json({ error: 'Provide the pending connection token' });
        }
        try {
            return res.json(publicMesh.complete(token, req.body?.accept === true, {
                authorizedByPublicKey: typeof req.body?.authorizedByPublicKey === 'string'
                    ? req.body.authorizedByPublicKey.toLowerCase()
                    : null,
                authorizedByName: typeof req.body?.authorizedByName === 'string'
                    ? req.body.authorizedByName
                    : null
            }));
        } catch (error) {
            const status = Number.isInteger(error?.status) ? error.status : 500;
            return res.status(status).json({ error: error?.message || 'Could not complete the connection' });
        }
    });

    // Legacy API callers must configure a relay or dedicated Issues credential.
    // The GitHub Issues launcher makes no request to this service.
    const feedbackService = createFeedbackService({ repoRoot: path.join(__dirname, '..') });
    const feedbackRateLimiter = createFeedbackRateLimiter();
    app.get('/api/feedback/status', (_req, res) => {
        res.set('Cache-Control', 'no-store');
        return res.json(feedbackService.status());
    });
    app.post('/api/feedback', async (req, res) => {
        const clientKey = req.socket.remoteAddress || 'local';
        if (!feedbackRateLimiter.check(clientKey)) {
            return res.status(429).json({
                error: 'Too many feedback submissions; please wait before trying again',
                code: 'feedback-rate-limited'
            });
        }
        try {
            return res.status(201).json(await feedbackService.submit(req.body));
        } catch (error) {
            if (error instanceof FeedbackError) {
                return res.status(error.status).json({
                    error: error.message,
                    code: error.code
                });
            }
            console.error('[Feedback] Submission failed:', error);
            return res.status(500).json({
                error: 'Feedback submission failed',
                code: 'feedback-failed'
            });
        }
    });

    // Self-update (core.update): fast-forward this checkout to its upstream
    // and rebuild, or answer release-channel version checks. Status and check
    // follow the ordinary renderer rules so a phone or proxied client can see
    // update state; APPLY runs child processes and replaces the host's code,
    // so it requires the strict host-machine guard above. No free-form
    // parameters anywhere — the service runs a fixed git/npm command
    // sequence, and packaged installs (no .git) report the source channel
    // unsupported instead of mounting an ability they cannot honor.
    const updateService = createUpdateService({
        repoRoot: path.join(__dirname, '..'),
        // The update service falls back to the operator's environment.
        githubToken: () => appSettings.githubToken
    });
    app.use('/api/update', (req, res, next) => {
        if (isAuthorizedRendererHttpRequest(req)) return next();
        return res.status(403).json({ error: 'Local Grid update access only' });
    });
    app.get('/api/update/status', async (_req, res) => {
        try {
            res.json(await updateService.getStatus());
        } catch (error) {
            console.error('[Update] Status failed:', error);
            res.status(500).json({ error: 'Update status failed' });
        }
    });
    // The one accepted parameter is a closed channel enum — it selects which
    // fixed read-only check runs (git fetch vs a GitHub Releases lookup) and
    // never reaches a command line.
    app.post('/api/update/check', async (req, res) => {
        const channel = req.body?.channel;
        if (channel !== undefined && !UPDATE_CHANNELS.includes(channel)) {
            return res.status(400).json({ error: 'Unknown update channel' });
        }
        try {
            res.json(await updateService.check({ channel }));
        } catch (error) {
            console.error('[Update] Check failed:', error);
            res.status(500).json({ error: 'Update check failed' });
        }
    });
    // Starts the job and returns immediately; progress and the outcome are
    // polled through /api/update/status. An install or build can outlast any
    // sensible HTTP deadline, so the response never waits for the job.
    app.post('/api/update/apply', async (req, res) => {
        if (!isHostMachineWriteRequest(req)) {
            return res.status(403).json({ error: 'Updates can only be applied from this machine' });
        }
        try {
            res.json(await updateService.apply());
        } catch (error) {
            console.error('[Update] Apply failed:', error);
            res.status(500).json({ error: 'Update apply failed' });
        }
    });

    // Machine-wide application settings. Reads follow ordinary renderer guards;
    // writes remain host-local. Mobile access additionally requires a fresh
    // signed request from the owner or an appointed administrator.
    app.get('/api/app-settings', (req, res) => {
        if (!isAuthorizedRendererHttpRequest(req)) {
            return res.status(403).json({ error: 'Local Grid access only' });
        }
        const localHttps = localHttpsState.material && localHttpsState.port
            ? {
                port: localHttpsState.port,
                caPath: '/api/local-https-ca.cer',
                caFingerprint: localHttpsState.material.caFingerprint,
                certificateHosts: localHttpsState.material.names
            }
            : null;
        return res.json({
            mobileAccess: mobileAccessEnabled(),
            guestProfilesAllowed: appSettings.guestProfilesAllowed,
            // Presence only — the token itself is never readable over HTTP.
            githubTokenConfigured: githubTokenConfigured(),
            localHttps,
            publicMesh: {
                ...appSettings.publicMesh,
                certPath: isHostMachineWriteRequest(req) ? appSettings.publicMesh.certPath : null,
                keyPath: isHostMachineWriteRequest(req) ? appSettings.publicMesh.keyPath : null,
                certificateConfigured: !!(
                    appSettings.publicMesh.certPath && appSettings.publicMesh.keyPath),
                canManage: isHostMachineWriteRequest(req),
                envForced: process.env.GRID_PUBLIC_P2P === 'true',
                listener: publicMesh ? publicMesh.status() : null
            }
        });
    });
    app.get('/api/local-https-ca.cer', (req, res) => {
        if (!isAuthorizedRendererHttpRequest(req)) {
            return res.status(403).json({ error: 'Local Grid access only' });
        }
        if (!localHttpsState.material || !localHttpsState.port) {
            return res.status(404).json({ error: 'Local HTTPS is unavailable' });
        }
        res.set({
            'Cache-Control': 'no-store',
            'Content-Type': 'application/x-x509-ca-cert',
            'Content-Disposition': 'attachment; filename="grid-local-https-ca.cer"',
            'X-Content-Type-Options': 'nosniff'
        });
        return res.send(localHttpsState.material.caDer);
    });
    app.put('/api/app-settings', async (req, res) => {
        if (!isHostMachineWriteRequest(req)) {
            return res.status(403).json({ error: 'App settings can only be changed on this machine' });
        }
        const hasMobileAccess = req.body?.mobileAccess !== undefined;
        const hasGithubToken = Object.prototype.hasOwnProperty.call(req.body || {}, 'githubToken');
        const hasPublicMesh = Object.prototype.hasOwnProperty.call(req.body || {}, 'publicMesh');
        if (!hasMobileAccess && !hasGithubToken && !hasPublicMesh) {
            return res.status(400).json({ error: 'Provide mobileAccess, githubToken, and/or publicMesh' });
        }
        if (hasMobileAccess) {
            if (typeof req.body.mobileAccess !== 'boolean') return res.status(400).json({ error: 'mobileAccess must be a boolean' });
            try { await profileAdministration.authorize('mobile-access', { mobileAccess: req.body.mobileAccess }, req.body.requestProof); }
            catch (error) { return res.status(error.status || 500).json({ error: error.message }); }
        }
        let nextPublicMesh = null;
        const previousPublicMesh = { ...appSettings.publicMesh };
        if (hasPublicMesh) {
            nextPublicMesh = normalizePublicMeshSettings(req.body.publicMesh);
            if (!nextPublicMesh) {
                return res.status(400).json({ error: 'publicMesh must carry enabled, a valid port, and optional certPath/keyPath' });
            }
        }
        // Unlike the pure switches above, the listener is applied BEFORE the
        // setting persists: a certificate path that cannot load should fail
        // this request, not persist as enabled-but-broken for the next boot.
        if (nextPublicMesh) {
            if (publicMesh) {
                try {
                    await publicMesh.configure(nextPublicMesh);
                } catch (error) {
                    return res.status(error?.status ?? 500).json({
                        error: `Could not apply the public mesh settings: ${error.message}`
                    });
                }
            } else if (nextPublicMesh.enabled) {
                const reason = process.env.GRID_DISABLE_P2P === 'true'
                    ? 'peer networking is disabled (GRID_DISABLE_P2P)'
                    : 'peer networking is still starting';
                return res.status(503).json({ error: `Cannot enable the public mesh: ${reason}` });
            }
        }
        if (hasMobileAccess && typeof req.body.mobileAccess !== 'boolean') {
            return res.status(400).json({ error: 'mobileAccess must be a boolean' });
        }
        // null or '' clears the stored token; anything else must survive
        // normalization (one printable line, at most 255 characters).
        if (hasGithubToken && req.body.githubToken !== null && req.body.githubToken !== '' &&
            !normalizeGithubToken(req.body.githubToken)) {
            return res.status(400).json({ error: 'githubToken must be one printable line of at most 255 characters, or null to clear it' });
        }
        try {
            if (hasMobileAccess) setMobileAccess(req.body.mobileAccess);
            if (hasGithubToken) setGithubToken(req.body.githubToken);
            if (nextPublicMesh) setPublicMeshSettings(nextPublicMesh);
        } catch (error) {
            if (nextPublicMesh && publicMesh) {
                try { await publicMesh.configure(previousPublicMesh); } catch (rollbackError) {
                    console.error(`[PublicMesh] Could not restore settings after persistence failed: ${rollbackError.message}`);
                }
            }
            return res.status(500).json({ error: `Could not persist app settings: ${error.message}` });
        }
        if (hasMobileAccess) {
            console.log(`[Grid] Mobile access ${mobileAccessEnabled() ? 'enabled' : 'disabled'} by a server administrator`);
        }
        if (hasGithubToken) {
            // The value never reaches the log; only the transition does.
            console.log(`[Grid] Self-update GitHub token ${githubTokenConfigured() ? 'stored' : 'cleared'}`);
        }
        if (nextPublicMesh) {
            console.log(`[Grid] Public mesh ${nextPublicMesh.enabled ? `enabled on port ${nextPublicMesh.port}` : 'disabled'} from settings`);
        }
        return res.json({
            mobileAccess: mobileAccessEnabled(),
            githubTokenConfigured: githubTokenConfigured(),
            publicMesh: {
                ...appSettings.publicMesh,
                envForced: process.env.GRID_PUBLIC_P2P === 'true',
                listener: publicMesh ? publicMesh.status() : null
            }
        });
    });

    // API Routes
    // Generic document storage is intentionally separate from server-owned
    // catalogs. In particular, blob_references.json contains private absolute
    // source paths and fingerprints and must never be readable, listable, or
    // writable through the renderer-facing filename API. app_settings.json is
    // reserved for a different reason: it is written only through the
    // loopback-gated /api/app-settings route, and reaching it by filename
    // would let a remote renderer rewrite the next boot's Mobile access state
    // that the dedicated route exists to deny it.
    const RESERVED_STORAGE_FILES = new Set([
        'blob_metadata.json',
        'blob_references.json',
        'app_settings.json',
        PROFILE_ADMIN_FILE
    ]);
    const publicStorageName = (value, { includeBlocked = false } = {}) => {
        if (typeof value !== 'string' || value.length === 0 || value.length > 255) return null;
        const safeName = path.basename(value);
        if (safeName !== value || safeName.startsWith('.')) return null;
        const normalized = safeName.toLowerCase();
        for (const reserved of RESERVED_STORAGE_FILES) {
            if (normalized === reserved || normalized.startsWith(`${reserved}.`)) return null;
        }
        if (!includeBlocked && profileAdministration.blockedFile(safeName)) return null;
        return safeName;
    };

    app.post('/api/storage/save', (req, res) => {
        const { filename, content, type } = req.body;

        if (!filename || !content) {
            return res.status(400).json({ error: 'Missing filename or content' });
        }

        const safeName = publicStorageName(filename);
        if (!safeName) return res.status(403).json({ error: 'Filename is reserved' });
        const filePath = path.join(DATA_DIR, safeName);
        const tempPath = path.join(DATA_DIR, `.${safeName}.${crypto.randomUUID()}.tmp`);

        try {
            profileAdministration.validateGuestWrite(safeName, content);
            const serialized = typeof content === 'object' ? JSON.stringify(content, null, 2) : content;
            fs.writeFileSync(tempPath, serialized, { mode: 0o600 });
            fs.renameSync(tempPath, filePath);
            console.log(`Saved file: ${safeName}`);
            res.json({ success: true, path: safeName });
        } catch (err) {
            try { fs.unlinkSync(tempPath); } catch { /* best effort after failed atomic save */ }
            console.error('Save error:', err);
            res.status(err.status || 500).json({ error: err.message });
        }
    });

    app.get('/api/storage/load/:filename', (req, res) => {
        const safeName = publicStorageName(req.params.filename);
        if (!safeName) return res.status(404).json({ error: 'File not found' });
        const filePath = path.join(DATA_DIR, safeName);

        let stat = null;
        try { stat = fs.lstatSync(filePath); } catch { /* handled as missing */ }
        if (!stat?.isFile()) {
            return res.status(404).json({ error: 'File not found' });
        }

        try {
            const content = fs.readFileSync(filePath, 'utf-8');
            try {
                res.json(JSON.parse(content));
            } catch {
                res.send(content);
            }
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    app.delete('/api/storage/file/:filename', (req, res) => {
        const safeName = publicStorageName(req.params.filename);
        if (!safeName) return res.status(404).json({ error: 'File not found' });
        const filePath = path.join(DATA_DIR, safeName);

        try {
            profileAdministration.validateGuestDelete(safeName);
            const stat = fs.lstatSync(filePath);
            if (!stat.isFile()) return res.status(404).json({ error: 'File not found' });
            fs.unlinkSync(filePath);
            console.log(`Deleted file: ${safeName}`);
            return res.json({ success: true, deleted: true });
        } catch (err) {
            if (err?.code === 'ENOENT') {
                return res.status(404).json({ error: 'File not found' });
            }
            console.error('Delete error:', err);
            return res.status(err.status || 500).json({ error: err.message });
        }
    });

    app.get('/api/storage/list', (req, res) => {
        try {
            const files = fs.readdirSync(DATA_DIR, { withFileTypes: true })
                .filter((entry) => entry.isFile() && publicStorageName(entry.name))
                .map((entry) => entry.name);
            res.json(files);
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // --- Content-addressed blob store (shared file bytes, keyed by SHA-256) ---
    // Blob request bodies intentionally bypass body-parser. They are streamed to
    // disk so the renderer and server never need a file-sized Buffer allocation.
    const BLOB_DIR = path.join(DATA_DIR, 'blobs');
    const PARTIAL_DIR = path.join(DATA_DIR, 'partials');
    const BLOB_METADATA_FILE = path.join(DATA_DIR, 'blob_metadata.json');
    // Absolute source paths are private local-machine data. Keep them in a
    // catalog that is never returned by an HTTP endpoint or synchronized in a
    // space manifest; public blob metadata remains path-free.
    const BLOB_REFERENCES_FILE = path.join(DATA_DIR, 'blob_references.json');
    const isValidHash = (hash) => /^[a-f0-9]{64}$/.test(hash);
    const blobPath = (hash) => path.join(BLOB_DIR, hash);
    const partialPath = (hash) => path.join(PARTIAL_DIR, `${hash}.part`);
    const partialMetadataPath = (hash) => path.join(PARTIAL_DIR, `${hash}.json`);
    const MAX_PARTIAL_CHUNKS = 100_000_000;
    const MAX_PARTIAL_CHUNK_BYTES = 64 * 1024 * 1024;
    const METADATA_TOUCH_WRITE_MS = 30_000;
    const PARTIAL_SYNC_BYTES = 256 * 1024 * 1024;
    const PARTIAL_SYNC_INTERVAL_MS = 5_000;
    const PARTIAL_SESSION_TOMBSTONE_MS = 24 * 60 * 60 * 1000;
    const MAX_PARTIAL_SESSION_TOMBSTONE_HASHES = 10_000;
    const MAX_PARTIAL_SESSION_TOMBSTONES_PER_HASH = 32;
    const REFERENCE_TOKEN_TTL_MS = 5 * 60 * 1000;
    const REFERENCE_JOB_RETENTION_MS = 60 * 60 * 1000;
    const MAX_REFERENCE_TOKENS = 1024;
    const MAX_REFERENCE_JOBS = 1024;
    const RECOVERY_JOB_RETENTION_MS = 60 * 60 * 1000;
    const MAX_RECOVERY_JOBS = 8;
    const MAX_RECOVERY_TARGETS = 10_000;
    const RECOVERY_REFERENCE_BATCH_SIZE = 64;
    const MAX_REFERENCE_REVALIDATIONS = 2;
    const GC_GRACE_MS = 60 * 60 * 1000;
    const ROLLBACK_CAPABILITY_TTL_MS = GC_GRACE_MS;
    const MAX_ROLLBACK_CAPABILITIES = 100_000;
    // A 4 MiB file chunk expands to about 5.34 MiB in base64. Keep room for
    // the signed/direct-message envelope without accepting ws's 100 MiB default.
    const MAX_WEBSOCKET_PAYLOAD_BYTES = 8 * 1024 * 1024;
    const partialLocks = new Map();
    const activePartialSessions = new Map();
    const partialSyncStates = new Map();
    // One warning per process when the filesystem will not flush on demand,
    // instead of one per chunk of every transfer.
    let partialSyncWarned = false;
    const cancelledPartialSessions = new Map();
    const blobMetadataFlushTimes = new Map();
    const referenceMetadataFlushTimes = new Map();
    const referenceTokens = new Map();
    const referenceJobs = new Map();
    const recoveryJobs = new Map();
    const referenceRevalidations = new Map();
    const referenceRevalidationQueue = [];
    let activeReferenceRevalidations = 0;
    // Rollback is a short-lived capability for one exact storage generation,
    // never a hash-level delete permission. A later ingest of the same hash
    // invalidates the prior generation before that adopter receives a response.
    const rollbackCapabilities = new Map();
    const rollbackGenerations = new Map();

    const forgetRollbackCapability = (token) => {
        const capability = rollbackCapabilities.get(token);
        if (!capability) return;
        rollbackCapabilities.delete(token);
        const current = rollbackGenerations.get(capability.hash);
        if (current?.token === token && current.generation === capability.generation) {
            rollbackGenerations.delete(capability.hash);
        }
    };
    const invalidateRollbackGeneration = (hash) => {
        const current = rollbackGenerations.get(hash);
        if (current) forgetRollbackCapability(current.token);
    };
    const pruneRollbackCapabilities = () => {
        const now = Date.now();
        for (const [token, capability] of rollbackCapabilities) {
            if (capability.expiresAt <= now) forgetRollbackCapability(token);
        }
        while (rollbackCapabilities.size >= MAX_ROLLBACK_CAPABILITIES) {
            const oldest = rollbackCapabilities.keys().next().value;
            if (!oldest) break;
            forgetRollbackCapability(oldest);
        }
    };
    const issueRollbackCapability = (hash, storageKind) => {
        invalidateRollbackGeneration(hash);
        pruneRollbackCapabilities();
        const token = crypto.randomBytes(32).toString('base64url');
        const generation = crypto.randomUUID();
        const capability = {
            token,
            hash,
            storageKind,
            generation,
            expiresAt: Date.now() + ROLLBACK_CAPABILITY_TTL_MS
        };
        rollbackCapabilities.set(token, capability);
        rollbackGenerations.set(hash, capability);
        return token;
    };
    const authorizeRollback = (hash, token) => {
        if (typeof token !== 'string') return null;
        const capability = rollbackCapabilities.get(token);
        if (!capability || capability.hash !== hash) return null;
        if (capability.expiresAt <= Date.now()) {
            forgetRollbackCapability(token);
            return null;
        }
        const current = rollbackGenerations.get(hash);
        if (!current || current.token !== token ||
            current.generation !== capability.generation ||
            current.storageKind !== capability.storageKind) return null;
        return capability;
    };

    const ensureDirectory = (directory) => {
        if (!fs.existsSync(directory)) fs.mkdirSync(directory, { recursive: true });
    };

    const writeJsonAtomic = (filePath, value) => {
        ensureDirectory(path.dirname(filePath));
        const tempPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
        try {
            fs.writeFileSync(tempPath, JSON.stringify(value, null, 2));
            fs.renameSync(tempPath, filePath);
        } catch (err) {
            try { fs.unlinkSync(tempPath); } catch { /* already absent */ }
            throw err;
        }
    };

    const writePrivateJsonAtomic = (filePath, value) => {
        ensureDirectory(path.dirname(filePath));
        const tempPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
        try {
            fs.writeFileSync(tempPath, JSON.stringify(value, null, 2), { mode: 0o600 });
            fs.renameSync(tempPath, filePath);
            // rename preserves the temporary file's mode, but chmod also
            // repairs catalogs created by an older build with a broader umask.
            try { fs.chmodSync(filePath, 0o600); } catch { /* ignored on filesystems without POSIX modes */ }
        } catch (err) {
            try { fs.unlinkSync(tempPath); } catch { /* already absent */ }
            throw err;
        }
    };

    const readJson = (filePath, fallback) => {
        try {
            return JSON.parse(fs.readFileSync(filePath, 'utf8'));
        } catch {
            return fallback;
        }
    };

    // Blob bytes are shared by every local profile, while renderer document
    // listings are intentionally profile-scoped. Never trust one renderer's
    // keep-list as a complete view of this data directory: union in every
    // persisted JSON reference before either destructive blob endpoint runs.
    // If any stored JSON document is unreadable, fail closed rather than risk
    // treating its referenced bytes as orphaned.
    const collectPersistedBlobReferences = () => {
        const references = new Map();
        const collect = (root, filename) => {
            const pending = [root];
            while (pending.length > 0) {
                const value = pending.pop();
                if (!value || typeof value !== 'object') continue;
                if (isValidHash(value.hash)) {
                    if (!references.has(value.hash)) references.set(value.hash, new Set());
                    references.get(value.hash).add(filename);
                }
                for (const child of Object.values(value)) {
                    if (child && typeof child === 'object') pending.push(child);
                }
            }
        };

        for (const entry of fs.readdirSync(DATA_DIR, { withFileTypes: true })) {
            if (!entry.isFile()) continue;
            // Disabled accounts retain their data, including blob references.
            const safeName = publicStorageName(entry.name, { includeBlocked: true });
            if (!safeName || path.extname(safeName).toLowerCase() !== '.json') continue;
            try {
                collect(JSON.parse(fs.readFileSync(path.join(DATA_DIR, safeName), 'utf8')), safeName);
            } catch (error) {
                const failure = new Error(`Could not safely inspect stored document ${safeName}`);
                failure.code = 'EGRIDBLOBGCUNREADABLE';
                failure.cause = error;
                throw failure;
            }
        }
        return references;
    };

    const addPersistedBlobReferences = (keep) => {
        for (const hash of collectPersistedBlobReferences().keys()) keep.add(hash);
    };

    // A process can disappear after streaming hundreds of GiB but before the
    // atomic rename/final cleanup. These names are private implementation
    // details and never valid user blobs or resumable partials, so remove
    // exact matches when the single-writer storage backend starts again.
    const scavengeTemporaryStorageFiles = () => {
        const candidates = [
            {
                directory: BLOB_DIR,
                matches: (name) => /^\.upload-[0-9a-f-]+\.tmp$/i.test(name)
            },
            {
                directory: PARTIAL_DIR,
                matches: (name) => /^\.[a-f0-9]{64}-\d+-[0-9a-f-]+\.chunk$/i.test(name) ||
                    /^[a-f0-9]{64}\.json\.\d+\.[0-9a-f-]+\.tmp$/i.test(name)
            },
            {
                directory: DATA_DIR,
                matches: (name) => /^blob_metadata\.json\.\d+\.[0-9a-f-]+\.tmp$/i.test(name) ||
                    /^blob_references\.json\.\d+\.[0-9a-f-]+\.tmp$/i.test(name)
            }
        ];
        let removed = 0;
        for (const { directory, matches } of candidates) {
            if (!fs.existsSync(directory)) continue;
            for (const name of fs.readdirSync(directory)) {
                if (!matches(name)) continue;
                try {
                    const filePath = path.join(directory, name);
                    if (!fs.statSync(filePath).isFile()) continue;
                    fs.unlinkSync(filePath);
                    removed++;
                } catch (err) {
                    if (err.code !== 'ENOENT') {
                        console.warn(`[Storage] Could not remove temporary file ${name}:`, err);
                    }
                }
            }
        }
        if (removed > 0) console.log(`[Storage] Removed ${removed} interrupted temporary file(s)`);
        return removed;
    };

    let blobMetadata = readJson(BLOB_METADATA_FILE, {});
    if (!blobMetadata || typeof blobMetadata !== 'object' || Array.isArray(blobMetadata)) {
        blobMetadata = {};
    }
    const blobStatsCache = new Map();
    const invalidateBlobStats = () => blobStatsCache.clear();
    const normalizeOrigin = (origin) => (
        origin === 'owned' || origin === 'remote' ? origin : 'unknown'
    );

    const normalizeSpaceKey = (spaceKey) => (
        typeof spaceKey === 'string' && spaceKey.length > 0
            ? spaceKey.slice(0, 512)
            : null
    );

    const canonicalDataDirectory = fs.realpathSync(DATA_DIR);
    const isPathInsideDataDirectory = (candidate) => {
        const relative = path.relative(canonicalDataDirectory, candidate);
        return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) &&
            !path.isAbsolute(relative));
    };
    const fingerprintFromStat = (stat) => {
        if (!stat.isFile() || stat.size < 0n || stat.size > BigInt(Number.MAX_SAFE_INTEGER)) return null;
        return {
            dev: String(stat.dev),
            ino: String(stat.ino),
            size: String(stat.size),
            mtimeNs: String(stat.mtimeNs),
            ctimeNs: String(stat.ctimeNs)
        };
    };
    const descriptorFingerprint = (descriptor) => (
        fingerprintFromStat(fs.fstatSync(descriptor, { bigint: true }))
    );
    const descriptorFingerprintAsync = (descriptor) => new Promise((resolve, reject) => {
        fs.fstat(descriptor, { bigint: true }, (error, stat) => {
            if (error) reject(error);
            else resolve(fingerprintFromStat(stat));
        });
    });
    const normalizeFingerprint = (value) => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
        const normalized = {};
        for (const key of ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs']) {
            if (typeof value[key] !== 'string' || !/^\d+$/.test(value[key])) return null;
            normalized[key] = value[key];
        }
        return normalized;
    };
    const fingerprintsEqual = (left, right) => (
        !!left && !!right && ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs']
            .every((key) => left[key] === right[key])
    );
    const fingerprintsDifferOnlyByDevice = (left, right) => (
        !!left && !!right && left.dev !== right.dev &&
        ['ino', 'size', 'mtimeNs', 'ctimeNs'].every((key) => left[key] === right[key])
    );
    const safeReferencePath = (sourcePath) => {
        if (typeof sourcePath !== 'string' || sourcePath.length < 1 || sourcePath.length > 32768 ||
            !path.isAbsolute(sourcePath)) return null;
        let initial;
        try { initial = fs.lstatSync(sourcePath); } catch { return null; }
        // A final-component symlink can be atomically retargeted after the user
        // grants it. Resolve parent-directory aliases, but reject the source
        // itself when it is a symlink.
        if (initial.isSymbolicLink()) return null;
        let canonical;
        try { canonical = fs.realpathSync.native?.(sourcePath) || fs.realpathSync(sourcePath); } catch { return null; }
        if (isPathInsideDataDirectory(canonical)) return null;
        return canonical;
    };
    const openReadOnlyNoFollow = (sourcePath) => {
        const noFollow = Number.isInteger(fs.constants.O_NOFOLLOW) ? fs.constants.O_NOFOLLOW : 0;
        return fs.openSync(sourcePath, fs.constants.O_RDONLY | noFollow);
    };
    const openReadOnlyNoFollowAsync = (sourcePath) => new Promise((resolve, reject) => {
        const noFollow = Number.isInteger(fs.constants.O_NOFOLLOW) ? fs.constants.O_NOFOLLOW : 0;
        fs.open(sourcePath, fs.constants.O_RDONLY | noFollow, (error, descriptor) => {
            if (error) reject(error);
            else resolve(descriptor);
        });
    });
    const closeDescriptorAsync = (descriptor) => new Promise((resolve) => {
        fs.close(descriptor, () => resolve());
    });

    const rawReferenceDocument = readJson(BLOB_REFERENCES_FILE, {});
    const rawReferences = rawReferenceDocument?.version === 1 &&
        rawReferenceDocument.references && typeof rawReferenceDocument.references === 'object'
        ? rawReferenceDocument.references
        : rawReferenceDocument;
    let blobReferences = {};
    if (rawReferences && typeof rawReferences === 'object' && !Array.isArray(rawReferences)) {
        for (const [hash, value] of Object.entries(rawReferences)) {
            const fingerprint = normalizeFingerprint(value?.fingerprint);
            if (!isValidHash(hash) || !fingerprint || typeof value?.sourcePath !== 'string' ||
                !path.isAbsolute(value.sourcePath) || isPathInsideDataDirectory(value.sourcePath)) continue;
            const size = Number(value.size);
            if (!Number.isSafeInteger(size) || size < 0 || fingerprint.size !== String(size)) continue;
            blobReferences[hash] = {
                sourcePath: value.sourcePath,
                size,
                fingerprint,
                origin: 'owned',
                spaceKey: normalizeSpaceKey(value.spaceKey),
                createdAt: Number.isFinite(value.createdAt) ? value.createdAt : Date.now(),
                lastAccessAt: Number.isFinite(value.lastAccessAt) ? value.lastAccessAt : Date.now(),
                // Startup/catalog reads must not open retained paths: doing so
                // can summon macOS privacy prompts before the user has asked
                // Grid to touch a file. Remember only health learned during a
                // user-visible read or an explicit verification pass.
                lastKnownAvailable: value.lastKnownAvailable !== false,
                lastKnownReason: typeof value.lastKnownReason === 'string'
                    ? value.lastKnownReason
                    : null
            };
        }
    }
    const writeReferenceCatalog = () => {
        writePrivateJsonAtomic(BLOB_REFERENCES_FILE, { version: 1, references: blobReferences });
        invalidateBlobStats();
    };
    const referenceFailureReason = (error) => {
        if (['ENOENT', 'ENOTDIR'].includes(error?.code)) return 'source-missing';
        if (['EACCES', 'EPERM'].includes(error?.code)) return 'source-unreadable';
        if (error?.code === 'ELOOP') return 'source-changed';
        return 'source-unavailable';
    };
    const openBlobReference = (hash) => {
        const reference = blobReferences[hash];
        if (!reference) return { reference: null, descriptor: null, reason: 'not-found' };
        let descriptor;
        try {
            descriptor = openReadOnlyNoFollow(reference.sourcePath);
            const fingerprint = descriptorFingerprint(descriptor);
            if (!fingerprint || !fingerprintsEqual(fingerprint, reference.fingerprint)) {
                fs.closeSync(descriptor);
                return {
                    reference,
                    descriptor: null,
                    reason: fingerprintsDifferOnlyByDevice(fingerprint, reference.fingerprint)
                        ? 'source-device-changed'
                        : 'source-changed'
                };
            }
            return { reference, descriptor, fingerprint, reason: null };
        } catch (error) {
            if (descriptor !== undefined) {
                try { fs.closeSync(descriptor); } catch { /* already closed */ }
            }
            return { reference, descriptor: null, reason: referenceFailureReason(error) };
        }
    };
    const inspectBlobReference = (hash) => {
        const inspection = openBlobReference(hash);
        if (inspection.descriptor !== null) {
            try { fs.closeSync(inspection.descriptor); } catch { /* already closed */ }
            inspection.descriptor = null;
        }
        return inspection;
    };
    // Retained originals can live on sleeping disks, network mounts, or cloud
    // providers. Runtime HTTP requests must not call openSync/fstatSync on
    // those paths because one stalled provider would freeze every renderer and
    // WebSocket sharing this embedded server.
    const openBlobReferenceAsync = async (hash) => {
        const reference = blobReferences[hash];
        if (!reference) return { reference: null, descriptor: null, reason: 'not-found' };
        let descriptor;
        try {
            descriptor = await openReadOnlyNoFollowAsync(reference.sourcePath);
            const fingerprint = await descriptorFingerprintAsync(descriptor);
            if (!fingerprint || !fingerprintsEqual(fingerprint, reference.fingerprint)) {
                await closeDescriptorAsync(descriptor);
                return {
                    reference,
                    descriptor: null,
                    reason: fingerprintsDifferOnlyByDevice(fingerprint, reference.fingerprint)
                        ? 'source-device-changed'
                        : 'source-changed'
                };
            }
            return { reference, descriptor, fingerprint, reason: null };
        } catch (error) {
            if (descriptor !== undefined) await closeDescriptorAsync(descriptor);
            return { reference, descriptor: null, reason: referenceFailureReason(error) };
        }
    };
    const inspectBlobReferenceAsync = async (hash) => {
        const inspection = await openBlobReferenceAsync(hash);
        if (inspection.descriptor !== null) {
            await closeDescriptorAsync(inspection.descriptor);
            inspection.descriptor = null;
        }
        return inspection;
    };
    const touchReferenceMetadata = (hash) => {
        const reference = blobReferences[hash];
        if (!reference) return;
        const now = Date.now();
        reference.lastAccessAt = now;
        const lastFlush = referenceMetadataFlushTimes.get(hash) ?? 0;
        if (now - lastFlush >= METADATA_TOUCH_WRITE_MS) {
            writeReferenceCatalog();
            referenceMetadataFlushTimes.set(hash, now);
        }
    };
    const applyKnownReferenceHealth = (reference, inspection) => {
        if (!reference || !inspection) return false;
        const available = inspection.reason === null;
        const reason = available ? null : inspection.reason;
        if (reference.lastKnownAvailable === available &&
            reference.lastKnownReason === reason) return false;
        reference.lastKnownAvailable = available;
        reference.lastKnownReason = reason;
        return true;
    };
    const sanitizedReferenceEntry = (hash, reference, inspection = null, { passive = false } = {}) => {
        const checked = passive ? null : (inspection || inspectBlobReference(hash));
        const managed = fs.existsSync(blobPath(hash));
        const available = managed || (passive
            ? reference.lastKnownAvailable !== false
            : checked.reason === null);
        const broken = !managed && !available;
        return {
            hash,
            size: reference.size,
            origin: 'owned',
            spaceKey: normalizeSpaceKey(reference.spaceKey),
            createdAt: reference.createdAt,
            lastAccessAt: reference.lastAccessAt,
            storageKind: available ? (managed ? 'copy' : 'reference') : 'missing',
            referenced: true,
            available,
            broken,
            reason: broken
                ? (passive ? reference.lastKnownReason : checked.reason) || 'source-unavailable'
                : null
        };
    };

    const metadataFromRequest = (req, fallbackOrigin = 'unknown') => {
        const rawSpaceKey = req.get('x-grid-space-key');
        return {
            origin: normalizeOrigin(req.get('x-grid-blob-origin') || fallbackOrigin),
            spaceKey: rawSpaceKey === undefined ? undefined : normalizeSpaceKey(rawSpaceKey)
        };
    };

    const mergeBlobMetadata = (hash, size, incoming = {}) => {
        // Every successful upload/finalize adopts this content hash. Revoke a
        // creator's rollback right before publishing the adopting response so
        // a cancelled earlier ingest cannot remove the adopted generation.
        invalidateRollbackGeneration(hash);
        const now = Date.now();
        const previous = blobMetadata[hash] || {};
        const requestedOrigin = normalizeOrigin(incoming.origin);
        let origin = normalizeOrigin(previous.origin);
        // Once bytes are known to be locally owned, a later remote download of
        // the same content must never downgrade them into evictable cache data.
        if (origin !== 'owned') {
            origin = requestedOrigin === 'owned'
                ? 'owned'
                : (requestedOrigin === 'remote' || origin === 'remote' ? 'remote' : 'unknown');
        }

        blobMetadata[hash] = {
            size,
            origin,
            spaceKey: incoming.spaceKey !== undefined
                ? normalizeSpaceKey(incoming.spaceKey)
                : normalizeSpaceKey(previous.spaceKey),
            createdAt: Number.isFinite(previous.createdAt) ? previous.createdAt : now,
            lastAccessAt: now
        };
        writeJsonAtomic(BLOB_METADATA_FILE, blobMetadata);
        invalidateBlobStats();
        // The first subsequent GET is persisted immediately; later range GETs
        // are throttled by touchBlobMetadata.
        blobMetadataFlushTimes.delete(hash);
        return blobMetadata[hash];
    };

    const touchBlobMetadata = (hash) => {
        const filePath = blobPath(hash);
        if (!fs.existsSync(filePath)) return;
        const stat = fs.statSync(filePath);
        const previous = blobMetadata[hash] || {};
        const now = Date.now();
        blobMetadata[hash] = {
            size: stat.size,
            origin: normalizeOrigin(previous.origin),
            spaceKey: normalizeSpaceKey(previous.spaceKey),
            createdAt: Number.isFinite(previous.createdAt)
                ? previous.createdAt
                : (stat.birthtimeMs || stat.mtimeMs),
            lastAccessAt: now
        };
        // Range-serving a large file can issue hundreds of thousands of GETs.
        // Keep every touch in memory, but bound durable metadata churn.
        const lastFlush = blobMetadataFlushTimes.get(hash) ?? 0;
        if (now - lastFlush >= METADATA_TOUCH_WRITE_MS) {
            writeJsonAtomic(BLOB_METADATA_FILE, blobMetadata);
            blobMetadataFlushTimes.set(hash, now);
        }
    };

    const reconcileBlobMetadata = () => {
        const previousMetadata = blobMetadata;
        const next = {};
        if (fs.existsSync(BLOB_DIR)) {
            for (const hash of fs.readdirSync(BLOB_DIR)) {
                if (!isValidHash(hash)) continue;
                const stat = fs.statSync(blobPath(hash));
                if (!stat.isFile()) continue;
                const previous = blobMetadata[hash] || {};
                next[hash] = {
                    size: stat.size,
                    origin: normalizeOrigin(previous.origin),
                    spaceKey: normalizeSpaceKey(previous.spaceKey),
                    createdAt: Number.isFinite(previous.createdAt)
                        ? previous.createdAt
                        : (stat.birthtimeMs || stat.mtimeMs),
                    lastAccessAt: Number.isFinite(previous.lastAccessAt)
                        ? previous.lastAccessAt
                        : stat.mtimeMs
                };
            }
        }
        const previousHashes = Object.keys(previousMetadata);
        const nextHashes = Object.keys(next);
        const changed = previousHashes.length !== nextHashes.length || nextHashes.some((hash) => {
            const before = previousMetadata[hash];
            const after = next[hash];
            return !before || before.size !== after.size || before.origin !== after.origin ||
                before.spaceKey !== after.spaceKey || before.createdAt !== after.createdAt ||
                before.lastAccessAt !== after.lastAccessAt;
        });
        blobMetadata = next;
        if (changed) {
            writeJsonAtomic(BLOB_METADATA_FILE, blobMetadata);
            const flushedAt = Date.now();
            for (const hash of Object.keys(blobMetadata)) blobMetadataFlushTimes.set(hash, flushedAt);
        }
    };

    const requestError = (message, status = 400) => Object.assign(new Error(message), { status });
    const isValidPartialSession = (session) => (
        typeof session === 'string' && /^[A-Za-z0-9._~-]{16,128}$/.test(session)
    );
    const partialSessionFromRequest = (req) => (
        req.get('x-grid-partial-session') || req.query?.session || req.body?.session || null
    );
    const pruneCancelledPartialSessions = (hash) => {
        const sessions = cancelledPartialSessions.get(hash);
        if (!sessions) return null;
        const active = activePartialSessions.get(hash);
        const now = Date.now();
        for (const [session, expiresAt] of sessions) {
            // A cancellation is a correctness fence, not merely cache data.
            // Keep it pinned while a PUT/finalize using that generation is
            // active, even if hashing an enormous file outlives the TTL.
            if (expiresAt <= now && !active?.has(session)) sessions.delete(session);
        }
        if (sessions.size === 0) {
            cancelledPartialSessions.delete(hash);
            return null;
        }
        return sessions;
    };
    const isPartialSessionCancelled = (hash, session) => (
        !!pruneCancelledPartialSessions(hash)?.has(session)
    );
    const cancelPartialSession = (hash, session) => {
        let sessions = pruneCancelledPartialSessions(hash);
        if (!sessions) {
            if (cancelledPartialSessions.size >= MAX_PARTIAL_SESSION_TOMBSTONE_HASHES) {
                for (const candidateHash of cancelledPartialSessions.keys()) {
                    if (activePartialSessions.has(candidateHash)) continue;
                    cancelledPartialSessions.delete(candidateHash);
                    break;
                }
            }
            sessions = new Map();
        }
        const active = activePartialSessions.get(hash);
        if (!sessions.has(session) &&
            sessions.size >= MAX_PARTIAL_SESSION_TOMBSTONES_PER_HASH) {
            for (const candidateSession of sessions.keys()) {
                if (active?.has(candidateSession)) continue;
                sessions.delete(candidateSession);
                break;
            }
        }
        sessions.set(session, Date.now() + PARTIAL_SESSION_TOMBSTONE_MS);
        cancelledPartialSessions.set(hash, sessions);
    };
    const requireActivePartialSession = (hash, session) => {
        if (!isValidPartialSession(session)) {
            throw requestError('A valid partial session token is required', 400);
        }
        if (isPartialSessionCancelled(hash, session)) {
            throw requestError('Partial session has been cancelled or retired', 410);
        }
    };

    const streamRequestToFile = async (req, destination, expectedSize = null) => {
        let size = 0;
        const digest = crypto.createHash('sha256');
        const counter = new Transform({
            transform(chunk, _encoding, callback) {
                size += chunk.length;
                if (expectedSize !== null && size > expectedSize) {
                    callback(requestError(`Chunk exceeds expected size of ${expectedSize} bytes`));
                    return;
                }
                digest.update(chunk);
                callback(null, chunk);
            }
        });

        try {
            await pipeline(req, counter, fs.createWriteStream(destination, { flags: 'wx' }));
            if (expectedSize !== null && size !== expectedSize) {
                throw requestError(`Expected ${expectedSize} bytes, received ${size}`);
            }
            return { size, hash: digest.digest('hex') };
        } catch (err) {
            try { fs.unlinkSync(destination); } catch { /* already absent */ }
            throw err;
        }
    };

    const streamRequestToPosition = async (req, destination, start, expectedSize) => {
        let size = 0;
        const counter = new Transform({
            transform(chunk, _encoding, callback) {
                size += chunk.length;
                if (size > expectedSize) {
                    callback(requestError(`Chunk exceeds expected size of ${expectedSize} bytes`));
                    return;
                }
                callback(null, chunk);
            }
        });

        await pipeline(
            req,
            counter,
            fs.createWriteStream(destination, { flags: 'r+', start })
        );
        if (size !== expectedSize) {
            throw requestError(`Expected ${expectedSize} bytes, received ${size}`);
        }
        return size;
    };

    const consumeRequest = async (req, expectedSize) => {
        let size = 0;
        for await (const chunk of req) {
            size += chunk.length;
            if (size > expectedSize) {
                throw requestError(`Chunk exceeds expected size of ${expectedSize} bytes`);
            }
        }
        if (size !== expectedSize) {
            throw requestError(`Expected ${expectedSize} bytes, received ${size}`);
        }
    };

    const checkpointPartialData = (hash, addedBytes = 0, force = false) => {
        const now = Date.now();
        const state = partialSyncStates.get(hash) || { bytes: 0, at: now };
        state.bytes += addedBytes;
        const shouldSync = force || state.bytes >= PARTIAL_SYNC_BYTES ||
            now - state.at >= PARTIAL_SYNC_INTERVAL_MS;
        if (!shouldSync) {
            partialSyncStates.set(hash, state);
            return;
        }
        // 'r+' rather than 'r': Windows refuses to flush a handle that was not
        // opened for writing (FlushFileBuffers wants write access) and fails the
        // whole download with EPERM, while POSIX allows it — so this only ever
        // broke on Windows.
        try {
            const descriptor = fs.openSync(partialPath(hash), 'r+');
            try { fs.fdatasyncSync(descriptor); } finally { fs.closeSync(descriptor); }
        } catch (error) {
            // This checkpoint buys resumability if the machine dies mid-transfer.
            // It is not what makes the bytes correct, so a filesystem that will
            // not flush on demand must not cost the user their download.
            if (!partialSyncWarned) {
                partialSyncWarned = true;
                console.warn(
                    `[Storage] Partial-download checkpoints are unavailable on this filesystem (${error.code || error.message}); `
                    + 'transfers continue but will restart rather than resume after a crash.'
                );
            }
        }
        partialSyncStates.set(hash, { bytes: 0, at: now });
    };

    const flushPartialCheckpoints = () => {
        for (const hash of partialSyncStates.keys()) {
            if (!fs.existsSync(partialPath(hash))) continue;
            try { checkpointPartialData(hash, 0, true); } catch (error) {
                console.warn(`[Storage] Could not checkpoint partial ${hash.slice(0, 12)}:`, error.message);
            }
        }
    };

    const hashFile = async (filePath) => {
        const digest = crypto.createHash('sha256');
        for await (const chunk of fs.createReadStream(filePath)) digest.update(chunk);
        return digest.digest('hex');
    };

    const commitUploadedBlob = (tempPath, hash, size, metadata) => {
        ensureDirectory(BLOB_DIR);
        const destination = blobPath(hash);
        const created = !fs.existsSync(destination);
        // The temporary file has just been verified against `hash`. Replacing
        // the destination also repairs a truncated/bit-rotted file that happens
        // to retain the expected content-addressed filename.
        fs.renameSync(tempPath, destination);
        console.log(`Stored blob ${hash.slice(0, 12)}... (${size} bytes)`);
        const merged = mergeBlobMetadata(hash, fs.statSync(destination).size, metadata);
        const rollbackToken = created && normalizeOrigin(merged.origin) !== 'remote'
            ? issueRollbackCapability(hash, 'copy')
            : null;
        return { created, rollbackToken };
    };

    const requireOctetStream = (req, res) => {
        if (req.is('application/octet-stream')) return true;
        res.status(415).json({ error: 'Expected application/octet-stream body' });
        return false;
    };

    const parseSafeInteger = (value, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) => {
        if (typeof value !== 'string' && typeof value !== 'number') return null;
        const parsed = Number(value);
        return Number.isSafeInteger(parsed) && parsed >= min && parsed <= max ? parsed : null;
    };

    const pruneReferenceState = () => {
        const now = Date.now();
        pruneRollbackCapabilities();
        for (const [token, capability] of referenceTokens) {
            if (capability.expiresAt <= now) referenceTokens.delete(token);
        }
        for (const [jobId, job] of referenceJobs) {
            if (['queued', 'hashing'].includes(job.state)) continue;
            if ((job.finishedAt || job.updatedAt || job.createdAt) + REFERENCE_JOB_RETENTION_MS <= now) {
                referenceJobs.delete(jobId);
            }
        }
        for (const [jobId, job] of recoveryJobs) {
            if (['queued', 'scanning'].includes(job.state)) continue;
            if ((job.finishedAt || job.updatedAt || job.createdAt) + RECOVERY_JOB_RETENTION_MS <= now) {
                recoveryJobs.delete(jobId);
            }
        }
        if (referenceJobs.size >= MAX_REFERENCE_JOBS) {
            for (const [jobId, job] of referenceJobs) {
                if (['queued', 'hashing'].includes(job.state)) continue;
                referenceJobs.delete(jobId);
                if (referenceJobs.size < MAX_REFERENCE_JOBS) break;
            }
        }
        if (recoveryJobs.size > MAX_RECOVERY_JOBS) {
            for (const [jobId, job] of recoveryJobs) {
                if (['queued', 'scanning'].includes(job.state)) continue;
                recoveryJobs.delete(jobId);
                if (recoveryJobs.size <= MAX_RECOVERY_JOBS) break;
            }
        }
    };
    const referenceStateTimer = setInterval(pruneReferenceState, 60_000);
    referenceStateTimer.unref?.();
    let referenceStateStopped = false;
    const stopReferenceState = () => {
        if (referenceStateStopped) return;
        referenceStateStopped = true;
        clearInterval(referenceStateTimer);
        referenceTokens.clear();
        rollbackCapabilities.clear();
        rollbackGenerations.clear();
        for (const job of referenceJobs.values()) {
            if (['queued', 'hashing'].includes(job.state)) job.controller?.abort?.();
        }
        for (const job of recoveryJobs.values()) {
            if (['queued', 'scanning'].includes(job.state)) job.controller?.abort?.();
        }
        for (const entry of referenceRevalidations.values()) entry.controller.abort();
        for (const queued of referenceRevalidationQueue.splice(0)) {
            queued.reject(Object.assign(new Error('cancelled'), { code: 'ABORT_ERR' }));
        }
        recoveryJobs.clear();
        try { writeReferenceCatalog(); } catch (error) {
            console.warn('[Storage] Could not flush file reference catalog:', error?.code || 'error');
        }
    };

    // This authority is returned directly by startServer() and is deliberately
    // not mounted as an HTTP route. Electron can exchange a user-selected path
    // for a short-lived opaque capability; localhost HTTP clients never submit
    // or receive an absolute source path.
    const createFileReferenceToken = (sourcePath, {
        expectedSize = undefined,
        expectedLastModified = undefined
    } = {}) => {
        pruneReferenceState();
        if (referenceTokens.size >= MAX_REFERENCE_TOKENS) {
            for (const token of referenceTokens.keys()) {
                referenceTokens.delete(token);
                if (referenceTokens.size < MAX_REFERENCE_TOKENS) break;
            }
        }
        const canonical = safeReferencePath(sourcePath);
        if (!canonical) throw requestError('Selected file cannot be referenced', 400);
        let descriptor;
        try {
            descriptor = openReadOnlyNoFollow(canonical);
            const fingerprint = descriptorFingerprint(descriptor);
            if (!fingerprint) throw requestError('Selected file is not a regular file', 400);
            const size = Number(fingerprint.size);
            const parsedExpectedSize = expectedSize === undefined || expectedSize === null
                ? null
                : parseSafeInteger(expectedSize);
            if (parsedExpectedSize === null && expectedSize !== undefined && expectedSize !== null) {
                throw requestError('Selected file size is invalid', 400);
            }
            if (parsedExpectedSize !== null && parsedExpectedSize !== size) {
                throw requestError('Selected file changed before it could be referenced', 409);
            }
            if (expectedLastModified !== undefined && expectedLastModified !== null) {
                const expected = Number(expectedLastModified);
                const actual = Number(BigInt(fingerprint.mtimeNs) / 1_000_000n);
                if (!Number.isFinite(expected) || Math.abs(Math.trunc(expected) - actual) > 1) {
                    throw requestError('Selected file changed before it could be referenced', 409);
                }
            }
            const token = crypto.randomBytes(32).toString('base64url');
            referenceTokens.set(token, {
                sourcePath: canonical,
                fingerprint,
                size,
                createdAt: Date.now(),
                expiresAt: Date.now() + REFERENCE_TOKEN_TTL_MS
            });
            return { token, size };
        } catch (error) {
            if (error?.status) throw error;
            throw requestError('Selected file cannot be referenced', 400);
        } finally {
            if (descriptor !== undefined) {
                try { fs.closeSync(descriptor); } catch { /* already closed */ }
            }
        }
    };

    const sanitizedReferenceJob = (job) => {
        const rollbackToken = job.hash && job.rollbackToken &&
            authorizeRollback(job.hash, job.rollbackToken)
            ? job.rollbackToken
            : null;
        return {
            jobId: job.id,
            state: job.state,
            receivedBytes: job.receivedBytes,
            totalBytes: job.totalBytes,
            hash: job.hash || null,
            size: job.size ?? null,
            storageKind: job.storageKind || null,
            referenced: job.storageKind === 'reference',
            available: job.state === 'complete',
            broken: false,
            created: job.created === true,
            ...(rollbackToken ? { rollbackToken } : {}),
            error: job.error || null
        };
    };

    const runReferenceJob = async (job) => {
        let descriptor;
        let stream;
        const abort = () => stream?.destroy?.(Object.assign(new Error('cancelled'), { code: 'ABORT_ERR' }));
        try {
            if (job.controller.signal.aborted) {
                throw Object.assign(new Error('cancelled'), { code: 'ABORT_ERR' });
            }
            job.state = 'hashing';
            job.updatedAt = Date.now();
            descriptor = openReadOnlyNoFollow(job.sourcePath);
            const before = descriptorFingerprint(descriptor);
            if (!before || !fingerprintsEqual(before, job.fingerprint)) {
                throw Object.assign(new Error('source changed'), { code: 'EREFERENCECHANGED' });
            }
            const digest = crypto.createHash('sha256');
            stream = fs.createReadStream(job.sourcePath, {
                fd: descriptor,
                autoClose: false,
                highWaterMark: 4 * 1024 * 1024
            });
            job.controller.signal.addEventListener('abort', abort, { once: true });
            if (job.controller.signal.aborted) abort();
            for await (const chunk of stream) {
                if (job.controller.signal.aborted) throw Object.assign(new Error('cancelled'), { code: 'ABORT_ERR' });
                digest.update(chunk);
                job.receivedBytes += chunk.length;
                job.updatedAt = Date.now();
            }
            if (job.controller.signal.aborted) throw Object.assign(new Error('cancelled'), { code: 'ABORT_ERR' });
            const after = descriptorFingerprint(descriptor);
            if (!after || !fingerprintsEqual(before, after) || job.receivedBytes !== job.totalBytes) {
                throw Object.assign(new Error('source changed'), { code: 'EREFERENCECHANGED' });
            }

            const hash = digest.digest('hex');
            const now = Date.now();
            if (fs.existsSync(blobPath(hash))) {
                mergeBlobMetadata(hash, fs.statSync(blobPath(hash)).size, {
                    origin: 'owned',
                    spaceKey: job.spaceKey
                });
                job.storageKind = 'copy';
                job.created = false;
                job.rollbackToken = null;
            } else {
                // A same-hash reference is an adoption of the existing
                // generation. Invalidate its rollback capability even when
                // this job merely replaces/repairs the private source record.
                invalidateRollbackGeneration(hash);
                const previous = blobReferences[hash];
                blobReferences[hash] = {
                    sourcePath: job.sourcePath,
                    size: job.totalBytes,
                    fingerprint: after,
                    origin: 'owned',
                    spaceKey: normalizeSpaceKey(job.spaceKey),
                    createdAt: Number.isFinite(previous?.createdAt) ? previous.createdAt : now,
                    lastAccessAt: now,
                    lastKnownAvailable: true,
                    lastKnownReason: null
                };
                writeReferenceCatalog();
                referenceMetadataFlushTimes.delete(hash);
                job.storageKind = 'reference';
                job.created = !previous;
                job.rollbackToken = !previous
                    ? issueRollbackCapability(hash, 'reference')
                    : null;
            }
            job.hash = hash;
            job.size = job.totalBytes;
            job.receivedBytes = job.totalBytes;
            job.state = 'complete';
            job.error = null;
        } catch (error) {
            if (job.controller.signal.aborted || error?.code === 'ABORT_ERR') {
                job.state = 'cancelled';
                job.error = 'cancelled';
            } else if (error?.code === 'EREFERENCECHANGED') {
                job.state = 'failed';
                job.error = 'source-changed';
            } else if (['ENOENT', 'ENOTDIR'].includes(error?.code)) {
                job.state = 'failed';
                job.error = 'source-missing';
            } else if (['EACCES', 'EPERM'].includes(error?.code)) {
                job.state = 'failed';
                job.error = 'source-unreadable';
            } else {
                console.warn('[Storage] File reference hashing failed:', error?.code || error?.name || 'error');
                job.state = 'failed';
                job.error = 'storage-error';
            }
        } finally {
            job.controller.signal.removeEventListener('abort', abort);
            // Destroying an already-ended fs.ReadStream closes its supplied fd
            // even with autoClose:false. Leave a clean EOF alone, otherwise a
            // later manual close produces an asynchronous EBADF error.
            if (stream && !stream.readableEnded && !stream.destroyed) stream.destroy();
            if (descriptor !== undefined) {
                try { fs.closeSync(descriptor); } catch { /* already closed */ }
            }
            job.updatedAt = Date.now();
            job.finishedAt = Date.now();
            delete job.sourcePath;
            delete job.fingerprint;
            delete job.controller;
        }
    };

    const recoveryAbortError = () => Object.assign(new Error('cancelled'), { code: 'ABORT_ERR' });
    const isPathInsideRoot = (root, candidate) => {
        const relative = path.relative(root, candidate);
        return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) &&
            !path.isAbsolute(relative));
    };
    const canonicalRecoveryRoot = (sourcePath) => {
        if (typeof sourcePath !== 'string' || sourcePath.length < 1 || sourcePath.length > 32768 ||
            !path.isAbsolute(sourcePath)) return null;
        let initial;
        try { initial = fs.lstatSync(sourcePath); } catch { return null; }
        if (initial.isSymbolicLink() || !initial.isDirectory()) return null;
        let canonical;
        try { canonical = fs.realpathSync.native?.(sourcePath) || fs.realpathSync(sourcePath); } catch { return null; }
        if (isPathInsideDataDirectory(canonical)) return null;
        return canonical;
    };
    const normalizeRecoveryTargets = (targets) => {
        if (!Array.isArray(targets) || targets.length < 1) {
            throw requestError('At least one missing file target is required', 400);
        }
        if (targets.length > MAX_RECOVERY_TARGETS) {
            throw requestError(`At most ${MAX_RECOVERY_TARGETS} missing files can be searched at once`, 400);
        }
        const normalized = new Map();
        for (const target of targets) {
            const hash = target?.hash;
            const rawSize = target?.size;
            const size = rawSize === null || rawSize === undefined
                ? null
                : (typeof rawSize === 'number' ? parseSafeInteger(rawSize) : null);
            if (!isValidHash(hash) || (rawSize !== null && rawSize !== undefined && size === null)) {
                throw requestError('Missing file targets require a valid SHA-256 hash and size', 400);
            }
            const previous = normalized.get(hash);
            if (previous && previous.size !== null && size !== null && previous.size !== size) {
                throw requestError('Conflicting sizes were supplied for one missing file hash', 400);
            }
            if (!previous || (previous.size === null && size !== null)) {
                normalized.set(hash, { hash, size });
            }
        }
        return normalized;
    };
    const recoveryTargetNeedsRepair = (hash) => {
        if (fs.existsSync(blobPath(hash))) return false;
        const inspection = inspectBlobReference(hash);
        return !inspection.reference || inspection.reason !== null;
    };
    const sanitizedRecoveryJob = (job) => {
        // A match is renderer-visible only after it is already backed by a
        // managed copy, a healthy existing reference, or a successfully
        // persisted recovery catalog batch. Pending paths remain private and
        // cannot be mistaken for restored bytes if a later batch fails.
        const matches = job.matches.filter((match) => job.committedHashes?.has(match.hash));
        return {
            jobId: job.id,
            state: job.state,
            scannedFiles: job.scannedFiles,
            scannedDirectories: job.scannedDirectories,
            candidateFiles: job.candidateFiles,
            hashedFiles: job.hashedFiles,
            hashedBytes: job.hashedBytes,
            totalTargets: job.totalTargets,
            matchedCount: matches.length,
            remainingCount: Math.max(0, job.totalTargets - matches.length),
            matches: matches.map((match) => ({ ...match })),
            skippedEntries: job.skippedEntries,
            error: job.error || null
        };
    };
    const hashRecoveryCandidate = async (job, sourcePath) => {
        let descriptor;
        let stream;
        const abort = () => stream?.destroy?.(recoveryAbortError());
        try {
            if (job.controller.signal.aborted || referenceStateStopped) throw recoveryAbortError();
            descriptor = openReadOnlyNoFollow(sourcePath);
            const before = descriptorFingerprint(descriptor);
            if (!before) return null;
            const size = Number(before.size);
            if (!job.hashesBySize.has(size) && job.unknownHashes.size === 0) return null;

            const digest = crypto.createHash('sha256');
            stream = fs.createReadStream(sourcePath, {
                fd: descriptor,
                autoClose: false,
                highWaterMark: 4 * 1024 * 1024
            });
            job.controller.signal.addEventListener('abort', abort, { once: true });
            if (job.controller.signal.aborted) abort();
            for await (const chunk of stream) {
                if (job.controller.signal.aborted || referenceStateStopped) throw recoveryAbortError();
                digest.update(chunk);
                job.hashedBytes = Math.min(Number.MAX_SAFE_INTEGER, job.hashedBytes + chunk.length);
                job.updatedAt = Date.now();
            }
            job.hashedFiles++;
            if (job.controller.signal.aborted || referenceStateStopped) throw recoveryAbortError();
            const after = descriptorFingerprint(descriptor);
            if (!after || !fingerprintsEqual(before, after)) return null;
            return { hash: digest.digest('hex'), size, fingerprint: after };
        } finally {
            job.controller.signal.removeEventListener('abort', abort);
            if (stream && !stream.readableEnded && !stream.destroyed) stream.destroy();
            if (descriptor !== undefined) {
                try { fs.closeSync(descriptor); } catch { /* already closed */ }
            }
        }
    };
    const drainReferenceRevalidationQueue = () => {
        while (!referenceStateStopped &&
            activeReferenceRevalidations < MAX_REFERENCE_REVALIDATIONS &&
            referenceRevalidationQueue.length > 0) {
            const queued = referenceRevalidationQueue.shift();
            activeReferenceRevalidations++;
            Promise.resolve()
                .then(() => queued.operation(queued.entry.controller))
                .then(queued.resolve, queued.reject)
                .finally(() => {
                    activeReferenceRevalidations--;
                    drainReferenceRevalidationQueue();
                });
        }
    };
    const queueReferenceRevalidation = (hash, operation) => {
        const existing = referenceRevalidations.get(hash);
        if (existing) return existing.promise;
        const entry = { controller: new AbortController(), promise: null };
        entry.promise = new Promise((resolve, reject) => {
            referenceRevalidationQueue.push({ entry, operation, resolve, reject });
            drainReferenceRevalidationQueue();
        }).finally(() => {
            if (referenceRevalidations.get(hash) === entry) referenceRevalidations.delete(hash);
        });
        referenceRevalidations.set(hash, entry);
        return entry.promise;
    };
    const revalidateBlobReference = (hash) => queueReferenceRevalidation(
        hash,
        async (controller) => {
            if (controller.signal.aborted || referenceStateStopped) throw recoveryAbortError();
            const reference = blobReferences[hash];
            if (!reference || fs.existsSync(blobPath(hash))) return false;
            const sourcePath = safeReferencePath(reference.sourcePath);
            if (!sourcePath || sourcePath !== reference.sourcePath) return false;
            const fingerprint = { ...reference.fingerprint };
            const job = {
                controller,
                hashesBySize: new Map([[reference.size, new Set([hash])]]),
                unknownHashes: new Set(),
                hashedFiles: 0,
                hashedBytes: 0,
                updatedAt: Date.now()
            };
            const candidate = await hashRecoveryCandidate(job, sourcePath);
            if (!candidate || candidate.hash !== hash || candidate.size !== reference.size ||
                controller.signal.aborted || referenceStateStopped) return false;

            // Another ingest or recovery may have replaced this record while
            // the full-file hash was running. Only repair the exact catalog
            // generation we inspected. A matching SHA-256 makes metadata-only
            // ctime drift and an exact replacement at the retained path safe
            // to adopt without weakening the descriptor checks used for reads.
            const current = blobReferences[hash];
            if (!current || current.sourcePath !== sourcePath ||
                !fingerprintsEqual(current.fingerprint, fingerprint)) return false;
            current.fingerprint = candidate.fingerprint;
            current.lastAccessAt = Date.now();
            writeReferenceCatalog();
            referenceMetadataFlushTimes.delete(hash);
            return true;
        }
    );
    const restoreStagedRecoveryTarget = (job, hash, staged) => {
        job.targets.set(hash, staged.target);
        if (staged.target.size === null) {
            job.unknownHashes.add(hash);
        } else {
            if (!job.hashesBySize.has(staged.target.size)) {
                job.hashesBySize.set(staged.target.size, new Set());
            }
            job.hashesBySize.get(staged.target.size).add(hash);
        }
        job.committedHashes.delete(hash);
        job.matches = job.matches.filter((match) => match.hash !== hash);
        job.remainingCount = Math.max(0, job.totalTargets - job.committedHashes.size);
    };
    const stagedRecoverySourceIsStable = (job, staged) => {
        let descriptor;
        try {
            const canonical = safeReferencePath(staged.sourcePath);
            const recoveryRoot = staged.rootPath || job.rootPath;
            // Re-establish the user's directory grant at commit time. A parent
            // directory may have been swapped for a symlink or junction during
            // a long scan even though the exact inode fingerprint still exists.
            if (!canonical || canonical !== staged.sourcePath ||
                !recoveryRoot || !isPathInsideRoot(recoveryRoot, canonical) ||
                isPathInsideDataDirectory(canonical)) return null;
            descriptor = openReadOnlyNoFollow(canonical);
            const fingerprint = descriptorFingerprint(descriptor);
            return fingerprint && fingerprintsEqual(fingerprint, staged.fingerprint)
                ? canonical
                : null;
        } catch {
            return null;
        } finally {
            if (descriptor !== undefined) {
                try { fs.closeSync(descriptor); } catch { /* already closed */ }
            }
        }
    };
    const commitRecoveryReferences = (job) => {
        if (!job.pendingReferences?.size) return;
        const applied = [];
        for (const [hash, staged] of job.pendingReferences) {
            const match = job.matches.find((candidate) => candidate.hash === hash);
            if (fs.existsSync(blobPath(hash))) {
                if (match) match.storageKind = 'copy';
                job.committedHashes.add(hash);
                continue;
            }
            const current = inspectBlobReference(hash);
            if (current.reference && current.reason === null) {
                if (match) match.storageKind = 'reference';
                job.committedHashes.add(hash);
                continue;
            }
            // The source was exact when hashed, but a long scan may finish
            // much later. Re-open it under O_NOFOLLOW and compare the stable
            // descriptor fingerprint before publishing any private reference.
            const validatedSourcePath = stagedRecoverySourceIsStable(job, staged);
            if (!validatedSourcePath) {
                restoreStagedRecoveryTarget(job, hash, staged);
                continue;
            }

            const previous = blobReferences[hash];
            const now = Date.now();
            blobReferences[hash] = {
                sourcePath: validatedSourcePath,
                size: staged.size,
                fingerprint: staged.fingerprint,
                origin: 'owned',
                spaceKey: normalizeSpaceKey(previous?.spaceKey),
                createdAt: Number.isFinite(previous?.createdAt) ? previous.createdAt : now,
                lastAccessAt: now,
                lastKnownAvailable: true,
                lastKnownReason: null
            };
            applied.push({ hash, previous, staged });
            if (match) match.storageKind = 'reference';
        }
        job.pendingReferences.clear();
        if (!applied.length) {
            job.remainingCount = Math.max(0, job.totalTargets - job.committedHashes.size);
            return;
        }
        try {
            // One atomic catalog replacement commits the whole recovery batch;
            // scan size no longer multiplies synchronous full-catalog writes.
            writeReferenceCatalog();
        } catch (error) {
            for (const { hash, previous, staged } of applied.reverse()) {
                if (previous) blobReferences[hash] = previous;
                else delete blobReferences[hash];
                restoreStagedRecoveryTarget(job, hash, staged);
            }
            throw error;
        }
        // Rollback generations and flush bookkeeping change only after the
        // atomic catalog replacement succeeds; a disk-write failure must leave
        // the prior reference transaction fully usable.
        for (const { hash } of applied) {
            invalidateRollbackGeneration(hash);
            referenceMetadataFlushTimes.delete(hash);
            job.committedHashes.add(hash);
        }
        job.remainingCount = Math.max(0, job.totalTargets - job.committedHashes.size);
    };
    const adoptRecoveryMatch = (job, sourcePath, candidate, recoveryRoot = job.rootPath) => {
        const target = job.targets.get(candidate.hash);
        if (!target || (target.size !== null && target.size !== candidate.size)) return false;
        if (job.controller.signal.aborted || referenceStateStopped) throw recoveryAbortError();

        let storageKind = 'copy';
        let committed = true;
        if (!fs.existsSync(blobPath(candidate.hash))) {
            const current = inspectBlobReference(candidate.hash);
            if (current.reference && current.reason === null) {
                // Another recovery completed while this candidate was hashing.
                // Preserve that healthy source instead of replacing it with a
                // stale target from an older UI snapshot.
                storageKind = 'reference';
            } else {
                job.pendingReferences.set(candidate.hash, {
                    sourcePath,
                    rootPath: recoveryRoot,
                    size: candidate.size,
                    fingerprint: candidate.fingerprint,
                    target
                });
                storageKind = 'reference';
                committed = false;
            }
        }

        job.targets.delete(candidate.hash);
        if (target.size === null) {
            job.unknownHashes.delete(candidate.hash);
        } else {
            const sameSize = job.hashesBySize.get(target.size);
            sameSize?.delete(candidate.hash);
            if (sameSize?.size === 0) job.hashesBySize.delete(target.size);
        }
        job.matches.push({ hash: candidate.hash, size: candidate.size, storageKind });
        if (committed) job.committedHashes.add(candidate.hash);
        job.remainingCount = Math.max(0, job.totalTargets - job.committedHashes.size);
        job.updatedAt = Date.now();
        if (job.pendingReferences.size >= RECOVERY_REFERENCE_BATCH_SIZE) {
            commitRecoveryReferences(job);
        }
        return true;
    };
    const runRecoveryJob = async (job) => {
        try {
            if (job.controller.signal.aborted || referenceStateStopped) throw recoveryAbortError();
            job.state = 'scanning';
            job.updatedAt = Date.now();
            const knownCandidates = Array.isArray(job.knownCandidates)
                ? job.knownCandidates
                : null;
            if (knownCandidates) {
                for (const known of knownCandidates) {
                    if (job.controller.signal.aborted || referenceStateStopped) throw recoveryAbortError();
                    if (job.targets.size === 0) break;
                    const target = job.targets.get(known.hash);
                    if (!target) continue;
                    let stat;
                    try { stat = await fs.promises.lstat(known.sourcePath); } catch {
                        job.skippedEntries++;
                        continue;
                    }
                    if (stat.isSymbolicLink() || !stat.isFile()) {
                        job.skippedEntries++;
                        continue;
                    }
                    job.scannedFiles++;
                    job.updatedAt = Date.now();
                    if (target.size !== null && target.size !== stat.size) continue;
                    const canonicalFile = safeReferencePath(known.sourcePath);
                    if (!canonicalFile || canonicalFile !== known.sourcePath) {
                        job.skippedEntries++;
                        continue;
                    }
                    const recoveryRoot = path.dirname(canonicalFile);
                    job.candidateFiles++;
                    let candidate;
                    try {
                        candidate = await hashRecoveryCandidate(job, canonicalFile);
                    } catch (error) {
                        if (error?.code === 'ABORT_ERR') throw error;
                        job.skippedEntries++;
                        continue;
                    }
                    if (!candidate || candidate.hash !== known.hash ||
                        !job.targets.has(candidate.hash)) continue;
                    adoptRecoveryMatch(job, canonicalFile, candidate, recoveryRoot);
                }
            }

            const directories = job.rootPath ? [job.rootPath] : [];
            while (!knownCandidates && directories.length > 0 && job.targets.size > 0) {
                if (job.controller.signal.aborted || referenceStateStopped) throw recoveryAbortError();
                const requestedDirectory = directories.pop();
                let canonicalDirectory;
                try {
                    canonicalDirectory = fs.realpathSync.native?.(requestedDirectory) ||
                        fs.realpathSync(requestedDirectory);
                } catch (error) {
                    if (requestedDirectory === job.rootPath) {
                        throw Object.assign(new Error('root unavailable'), { code: 'ERECOVERYROOT' });
                    }
                    job.skippedEntries++;
                    continue;
                }
                if (!isPathInsideRoot(job.rootPath, canonicalDirectory) ||
                    isPathInsideDataDirectory(canonicalDirectory)) {
                    job.skippedEntries++;
                    continue;
                }

                let directory;
                try {
                    directory = await fs.promises.opendir(canonicalDirectory);
                } catch (error) {
                    if (requestedDirectory === job.rootPath) {
                        throw Object.assign(new Error('root unavailable'), { code: 'ERECOVERYROOT' });
                    }
                    job.skippedEntries++;
                    continue;
                }
                job.scannedDirectories++;
                try {
                    for await (const entry of directory) {
                        if (job.controller.signal.aborted || referenceStateStopped) throw recoveryAbortError();
                        if (job.targets.size === 0) break;
                        const entryPath = path.join(canonicalDirectory, entry.name);
                        let stat;
                        try { stat = await fs.promises.lstat(entryPath); } catch {
                            job.skippedEntries++;
                            continue;
                        }
                        if (stat.isSymbolicLink()) {
                            job.skippedEntries++;
                            continue;
                        }
                        if (stat.isDirectory()) {
                            let nested;
                            try { nested = await fs.promises.realpath(entryPath); } catch {
                                job.skippedEntries++;
                                continue;
                            }
                            if (!isPathInsideRoot(job.rootPath, nested) || isPathInsideDataDirectory(nested)) {
                                job.skippedEntries++;
                                continue;
                            }
                            directories.push(nested);
                            continue;
                        }
                        if (!stat.isFile()) continue;
                        job.scannedFiles++;
                        job.updatedAt = Date.now();
                        if (!job.hashesBySize.has(stat.size) && job.unknownHashes.size === 0) continue;

                        const canonicalFile = safeReferencePath(entryPath);
                        if (!canonicalFile || !isPathInsideRoot(job.rootPath, canonicalFile)) {
                            job.skippedEntries++;
                            continue;
                        }
                        job.candidateFiles++;
                        let candidate;
                        try {
                            candidate = await hashRecoveryCandidate(job, canonicalFile);
                        } catch (error) {
                            if (error?.code === 'ABORT_ERR') throw error;
                            job.skippedEntries++;
                            continue;
                        }
                        if (!candidate || !job.targets.has(candidate.hash)) continue;
                        adoptRecoveryMatch(job, canonicalFile, candidate);
                    }
                } finally {
                    try { await directory.close(); } catch { /* for-await closes it normally */ }
                }
            }

            if (job.controller.signal.aborted || referenceStateStopped) throw recoveryAbortError();
            commitRecoveryReferences(job);
            job.state = 'complete';
            job.error = null;
        } catch (error) {
            if (job.controller.signal.aborted || referenceStateStopped || error?.code === 'ABORT_ERR') {
                if (referenceStateStopped) {
                    // Server shutdown releases the data-directory lock without
                    // awaiting jobs. Never write after a replacement server may
                    // have acquired that lock; staged paths are intentionally
                    // discarded on process/server teardown.
                    job.state = 'cancelled';
                    job.error = 'cancelled';
                } else {
                    try {
                        // Keep exact matches found before an explicit user or
                        // owning-window cancellation.
                        commitRecoveryReferences(job);
                        job.state = 'cancelled';
                        job.error = 'cancelled';
                    } catch (commitError) {
                        console.warn('[Storage] Missing-file recovery commit failed:',
                            commitError?.code || commitError?.name || 'error');
                        job.state = 'failed';
                        job.error = 'storage-error';
                    }
                }
            } else if (error?.code === 'ERECOVERYROOT') {
                job.state = 'failed';
                job.error = 'search-root-unavailable';
            } else {
                console.warn('[Storage] Missing-file recovery failed:', error?.code || error?.name || 'error');
                job.state = 'failed';
                job.error = 'storage-error';
            }
        } finally {
            job.remainingCount = Math.max(0, job.totalTargets - job.committedHashes.size);
            job.updatedAt = Date.now();
            job.finishedAt = Date.now();
            const completed = sanitizedRecoveryJob(job);
            job.resolveDone?.(completed);
            delete job.rootPath;
            delete job.targets;
            delete job.hashesBySize;
            delete job.unknownHashes;
            delete job.knownCandidates;
            delete job.pendingReferences;
            delete job.controller;
            delete job.resolveDone;
        }
    };
    const startMissingFileSearch = (sourcePath, targets) => {
        if (referenceStateStopped) throw requestError('Missing-file search is unavailable', 503);
        pruneReferenceState();
        if (recoveryJobs.size >= MAX_RECOVERY_JOBS) {
            for (const [jobId, job] of recoveryJobs) {
                if (['queued', 'scanning'].includes(job.state)) continue;
                recoveryJobs.delete(jobId);
                if (recoveryJobs.size < MAX_RECOVERY_JOBS) break;
            }
        }
        if (recoveryJobs.size >= MAX_RECOVERY_JOBS) {
            throw requestError('Too many missing-file searches are active', 503);
        }
        const rootPath = canonicalRecoveryRoot(sourcePath);
        if (!rootPath) throw requestError('Selected directory cannot be searched', 400);
        const normalized = normalizeRecoveryTargets(targets);
        for (const hash of [...normalized.keys()]) {
            if (!recoveryTargetNeedsRepair(hash)) normalized.delete(hash);
        }
        const hashesBySize = new Map();
        const unknownHashes = new Set();
        for (const target of normalized.values()) {
            if (target.size === null) {
                unknownHashes.add(target.hash);
                continue;
            }
            if (!hashesBySize.has(target.size)) hashesBySize.set(target.size, new Set());
            hashesBySize.get(target.size).add(target.hash);
        }

        const jobId = crypto.randomUUID();
        let resolveDone;
        const done = new Promise((resolve) => { resolveDone = resolve; });
        const job = {
            id: jobId,
            state: 'queued',
            rootPath,
            targets: normalized,
            hashesBySize,
            unknownHashes,
            pendingReferences: new Map(),
            committedHashes: new Set(),
            scannedFiles: 0,
            scannedDirectories: 0,
            candidateFiles: 0,
            hashedFiles: 0,
            hashedBytes: 0,
            totalTargets: normalized.size,
            remainingCount: normalized.size,
            matches: [],
            skippedEntries: 0,
            error: null,
            controller: new AbortController(),
            done,
            resolveDone,
            createdAt: Date.now(),
            updatedAt: Date.now(),
            finishedAt: null
        };
        recoveryJobs.set(jobId, job);
        setImmediate(() => { void runRecoveryJob(job); });
        return { jobId, done };
    };
    // A quick, path-private recovery pass for broken reference-backed files.
    // The renderer supplies only hashes and sizes. The backend looks up each
    // exact original path in its private catalog and re-hashes that file; it
    // does not enumerate the containing directory or expose any path.
    const startKnownLocationMissingFileSearch = (targets) => {
        if (referenceStateStopped) throw requestError('Missing-file search is unavailable', 503);
        pruneReferenceState();
        if (recoveryJobs.size >= MAX_RECOVERY_JOBS) {
            for (const [jobId, job] of recoveryJobs) {
                if (['queued', 'scanning'].includes(job.state)) continue;
                recoveryJobs.delete(jobId);
                if (recoveryJobs.size < MAX_RECOVERY_JOBS) break;
            }
        }
        if (recoveryJobs.size >= MAX_RECOVERY_JOBS) {
            throw requestError('Too many missing-file searches are active', 503);
        }
        const normalized = normalizeRecoveryTargets(targets);
        for (const hash of [...normalized.keys()]) {
            if (!recoveryTargetNeedsRepair(hash)) normalized.delete(hash);
        }
        const hashesBySize = new Map();
        const unknownHashes = new Set();
        for (const target of normalized.values()) {
            if (target.size === null) unknownHashes.add(target.hash);
            else {
                if (!hashesBySize.has(target.size)) hashesBySize.set(target.size, new Set());
                hashesBySize.get(target.size).add(target.hash);
            }
        }
        const knownCandidates = [];
        for (const target of normalized.values()) {
            const sourcePath = blobReferences[target.hash]?.sourcePath;
            if (typeof sourcePath === 'string') {
                knownCandidates.push({ hash: target.hash, sourcePath });
            }
        }
        const jobId = crypto.randomUUID();
        let resolveDone;
        const done = new Promise((resolve) => { resolveDone = resolve; });
        const job = {
            id: jobId,
            state: 'queued',
            rootPath: null,
            knownCandidates,
            targets: normalized,
            hashesBySize,
            unknownHashes,
            pendingReferences: new Map(),
            committedHashes: new Set(),
            scannedFiles: 0,
            scannedDirectories: 0,
            candidateFiles: 0,
            hashedFiles: 0,
            hashedBytes: 0,
            totalTargets: normalized.size,
            remainingCount: normalized.size,
            matches: [],
            skippedEntries: 0,
            error: null,
            controller: new AbortController(),
            done,
            resolveDone,
            createdAt: Date.now(),
            updatedAt: Date.now(),
            finishedAt: null
        };
        recoveryJobs.set(jobId, job);
        setImmediate(() => { void runRecoveryJob(job); });
        return { jobId, done };
    };
    const cancelMissingFileSearch = (jobId) => {
        if (typeof jobId !== 'string') return false;
        const job = recoveryJobs.get(jobId);
        if (!job) return false;
        if (['queued', 'scanning'].includes(job.state)) job.controller?.abort?.();
        return true;
    };

    const runPartialLocked = async (hash, operation) => {
        const previous = partialLocks.get(hash) || Promise.resolve();
        const current = previous.catch(() => {}).then(operation);
        partialLocks.set(hash, current);
        try {
            return await current;
        } finally {
            if (partialLocks.get(hash) === current) partialLocks.delete(hash);
        }
    };

    const runPartialSessionLocked = async (hash, session, operation) => {
        let sessions = activePartialSessions.get(hash);
        if (!sessions) {
            sessions = new Map();
            activePartialSessions.set(hash, sessions);
        }
        sessions.set(session, (sessions.get(session) || 0) + 1);
        try {
            return await runPartialLocked(hash, operation);
        } finally {
            const remaining = (sessions.get(session) || 1) - 1;
            if (remaining > 0) sessions.set(session, remaining);
            else sessions.delete(session);
            if (sessions.size === 0) activePartialSessions.delete(hash);
        }
    };

    const bitCounts = Uint8Array.from({ length: 256 }, (_, value) => {
        let count = 0;
        for (let bits = value; bits; bits >>>= 1) count += bits & 1;
        return count;
    });

    const readPartialMetadata = (hash) => {
        const metadata = readJson(partialMetadataPath(hash), null);
        if (!metadata || metadata.hash !== hash ||
            !Number.isSafeInteger(metadata.totalChunks) || metadata.totalChunks < 1 ||
            metadata.totalChunks > MAX_PARTIAL_CHUNKS ||
            !Number.isSafeInteger(metadata.totalSize) || metadata.totalSize < 0 ||
            !Number.isSafeInteger(metadata.chunkSize) || metadata.chunkSize < 1 ||
            metadata.chunkSize > MAX_PARTIAL_CHUNK_BYTES ||
            Math.max(1, Math.ceil(metadata.totalSize / metadata.chunkSize)) !== metadata.totalChunks ||
            !Number.isSafeInteger(metadata.completedChunks) || metadata.completedChunks < 0 ||
            metadata.completedChunks > metadata.totalChunks ||
            !Number.isSafeInteger(metadata.downloadedBytes) || metadata.downloadedBytes < 0 ||
            metadata.downloadedBytes > metadata.totalSize ||
            typeof metadata.bitmap !== 'string' ||
            (metadata.session != null && !isValidPartialSession(metadata.session))) {
            return null;
        }
        const bitmap = Buffer.from(metadata.bitmap, 'base64');
        if (bitmap.length !== Math.ceil(metadata.totalChunks / 8)) return null;

        const trailingBits = metadata.totalChunks % 8;
        if (trailingBits !== 0) {
            const validMask = (1 << trailingBits) - 1;
            if ((bitmap[bitmap.length - 1] & ~validMask) !== 0) return null;
        }

        let completedChunks = 0;
        for (const byte of bitmap) completedChunks += bitCounts[byte];
        const lastSeq = metadata.totalChunks - 1;
        const lastComplete = (bitmap[Math.floor(lastSeq / 8)] & (1 << (lastSeq % 8))) !== 0;
        const nonFinalChunks = completedChunks - (lastComplete ? 1 : 0);
        const finalChunkBytes = metadata.totalSize - (lastSeq * metadata.chunkSize);
        const downloadedBytes = (nonFinalChunks * metadata.chunkSize) +
            (lastComplete ? finalChunkBytes : 0);
        if (completedChunks !== metadata.completedChunks ||
            downloadedBytes !== metadata.downloadedBytes) {
            return null;
        }
        return metadata;
    };

    const reconcilePartialStorage = () => {
        if (!fs.existsSync(PARTIAL_DIR)) return 0;
        const hashes = new Set();
        for (const name of fs.readdirSync(PARTIAL_DIR)) {
            const match = /^([a-f0-9]{64})\.(?:part|json)$/.exec(name);
            if (match) hashes.add(match[1]);
        }

        let removed = 0;
        for (const hash of hashes) {
            const hasPart = fs.existsSync(partialPath(hash));
            const hasMetadata = fs.existsSync(partialMetadataPath(hash));
            const metadata = hasPart && hasMetadata ? readPartialMetadata(hash) : null;
            let valid = !!metadata;
            if (valid) {
                try {
                    const stat = fs.statSync(partialPath(hash));
                    valid = stat.isFile() && stat.size === metadata.totalSize;
                } catch {
                    valid = false;
                }
            }
            if (valid) continue;
            removePartialFiles(hash);
            removed++;
        }
        if (removed > 0) {
            console.log(`[Storage] Removed ${removed} orphaned or corrupt partial download(s)`);
        }
        return removed;
    };

    const bitmapToRanges = (encoded, total, limit = 1_000_000) => {
        const bitmap = Buffer.from(encoded || '', 'base64');
        const ranges = [];
        let start = null;
        let truncated = false;
        for (let seq = 0; seq < total; seq++) {
            const complete = (bitmap[Math.floor(seq / 8)] & (1 << (seq % 8))) !== 0;
            if (complete && start === null) start = seq;
            if (!complete && start !== null) {
                ranges.push([start, seq - 1]);
                start = null;
                if (ranges.length >= limit) {
                    truncated = true;
                    break;
                }
            }
        }
        if (!truncated && start !== null) ranges.push([start, total - 1]);
        return { ranges, truncated };
    };

    const partialStatus = (metadata, includeRanges = true) => {
        const completed = includeRanges
            ? bitmapToRanges(metadata.bitmap, metadata.totalChunks)
            : { ranges: [], truncated: false };
        return {
            hash: metadata.hash,
            total: metadata.totalChunks,
            totalChunks: metadata.totalChunks,
            size: metadata.totalSize,
            totalSize: metadata.totalSize,
            totalBytes: metadata.totalSize,
            chunkSize: metadata.chunkSize,
            completedChunks: metadata.completedChunks,
            downloadedBytes: metadata.downloadedBytes,
            receivedBytes: metadata.downloadedBytes,
            bitmap: metadata.bitmap,
            chunkBitmap: metadata.bitmap,
            completedBitmap: metadata.bitmap,
            completedRanges: completed.ranges,
            rangesTruncated: completed.truncated,
            origin: normalizeOrigin(metadata.origin),
            spaceKey: metadata.spaceKey ?? null,
            session: metadata.session ?? null,
            createdAt: metadata.createdAt,
            updatedAt: metadata.updatedAt,
            complete: metadata.completedChunks === metadata.totalChunks
        };
    };

    const removePartialFiles = (hash) => {
        for (const filePath of [partialPath(hash), partialMetadataPath(hash)]) {
            try { fs.unlinkSync(filePath); } catch (err) {
                if (err.code !== 'ENOENT') throw err;
            }
        }
        partialSyncStates.delete(hash);
        invalidateBlobStats();
    };

    // Reconcile legacy/on-disk blobs once at boot. All mutations after this
    // point flow through the routes below and update the in-memory catalog.
    scavengeTemporaryStorageFiles();
    reconcilePartialStorage();
    reconcileBlobMetadata();

    // Electron first exchanges a user-selected source path for an opaque,
    // short-lived capability through the direct startServer authority. HTTP
    // only ever receives that token; paths and filesystem fingerprints remain
    // private to this process and the mode-0600 reference catalog.
    app.post('/api/storage/references/jobs', (req, res) => {
        pruneReferenceState();
        const token = req.get('x-grid-reference-token');
        const capability = typeof token === 'string' ? referenceTokens.get(token) : null;
        if (!capability || capability.expiresAt <= Date.now()) {
            if (token) referenceTokens.delete(token);
            return res.status(401).json({ error: 'Invalid or expired file reference token' });
        }
        // Consume before allocating the job so replay can never launch a second
        // full-disk hash of the same user grant.
        referenceTokens.delete(token);
        if (referenceJobs.size >= MAX_REFERENCE_JOBS) {
            return res.status(503).json({ error: 'Too many file reference jobs' });
        }
        const jobId = crypto.randomUUID();
        const requestMetadata = metadataFromRequest(req, 'owned');
        const job = {
            id: jobId,
            state: 'queued',
            sourcePath: capability.sourcePath,
            fingerprint: capability.fingerprint,
            spaceKey: requestMetadata.spaceKey,
            receivedBytes: 0,
            totalBytes: capability.size,
            hash: null,
            size: null,
            storageKind: null,
            rollbackToken: null,
            error: null,
            controller: new AbortController(),
            createdAt: Date.now(),
            updatedAt: Date.now(),
            finishedAt: null
        };
        referenceJobs.set(jobId, job);
        res.status(202).json({ jobId });
        setImmediate(() => { void runReferenceJob(job); });
    });

    app.get('/api/storage/references/jobs/:jobId', (req, res) => {
        pruneReferenceState();
        const job = referenceJobs.get(req.params.jobId);
        if (!job) return res.status(404).json({ error: 'File reference job not found' });
        res.json(sanitizedReferenceJob(job));
    });

    app.delete('/api/storage/references/jobs/:jobId', (req, res) => {
        const job = referenceJobs.get(req.params.jobId);
        if (!job) return res.status(404).json({ error: 'File reference job not found' });
        if (['queued', 'hashing'].includes(job.state)) job.controller?.abort?.();
        res.json({ success: true, jobId: job.id });
    });

    // Missing-file scans are started only through the direct authority returned
    // by startServer(). HTTP can observe or cancel an opaque job id, but it can
    // never submit a local directory path for the backend to traverse.
    app.get('/api/storage/recovery/jobs/:jobId', (req, res) => {
        pruneReferenceState();
        const job = recoveryJobs.get(req.params.jobId);
        if (!job) return res.status(404).json({ error: 'Missing-file search not found' });
        res.json(sanitizedRecoveryJob(job));
    });

    app.delete('/api/storage/recovery/jobs/:jobId', async (req, res) => {
        const job = recoveryJobs.get(req.params.jobId);
        if (!job) return res.status(404).json({ error: 'Missing-file search not found' });
        const done = job.done;
        cancelMissingFileSearch(job.id);
        // Wait until any already-hashed matches have either committed or been
        // discarded. This gives the renderer one authoritative, path-free
        // cancellation result instead of racing its refresh against the batch.
        const status = await done;
        res.json({ success: true, jobId: job.id, status });
    });

    // Hash-unknown ingest: stream once, compute SHA-256, and atomically promote.
    app.post('/api/storage/blob', async (req, res) => {
        if (!requireOctetStream(req, res)) return;
        ensureDirectory(BLOB_DIR);
        const tempPath = path.join(BLOB_DIR, `.upload-${crypto.randomUUID()}.tmp`);
        try {
            const { hash, size } = await streamRequestToFile(req, tempPath);
            const committed = commitUploadedBlob(
                tempPath, hash, size, metadataFromRequest(req, 'unknown'));
            res.json({
                success: true,
                hash,
                size,
                created: committed.created,
                ...(committed.rollbackToken ? { rollbackToken: committed.rollbackToken } : {})
            });
        } catch (err) {
            console.error('Blob store error:', err);
            if (!res.headersSent) res.status(err.status || 500).json({ error: err.message });
        } finally {
            try { fs.unlinkSync(tempPath); } catch { /* promoted or already absent */ }
        }
    });

    // Known-hash ingest remains backward compatible, but verifies while streaming.
    app.post('/api/storage/blob/:hash', async (req, res) => {
        const { hash } = req.params;
        if (!isValidHash(hash)) return res.status(400).json({ error: 'Invalid hash' });
        if (!requireOctetStream(req, res)) return;

        ensureDirectory(BLOB_DIR);
        const tempPath = path.join(BLOB_DIR, `.upload-${crypto.randomUUID()}.tmp`);
        try {
            const streamed = await streamRequestToFile(req, tempPath);
            if (streamed.hash !== hash) {
                fs.unlinkSync(tempPath);
                return res.status(400).json({ error: 'Content does not match hash' });
            }
            const committed = commitUploadedBlob(
                tempPath, hash, streamed.size, metadataFromRequest(req, 'unknown'));
            res.json({
                success: true,
                hash,
                size: streamed.size,
                created: committed.created,
                ...(committed.rollbackToken ? { rollbackToken: committed.rollbackToken } : {})
            });
        } catch (err) {
            console.error('Blob store error:', err);
            if (!res.headersSent) res.status(err.status || 500).json({ error: err.message });
        } finally {
            try { fs.unlinkSync(tempPath); } catch { /* promoted or already absent */ }
        }
    });

    // Garbage-collect blobs not referenced by any file entity. This preserves
    // the original keep-list + one-hour mtime grace behavior.
    app.post('/api/storage/blobs/gc', (req, res) => {
        const keepList = Array.isArray(req.body?.keep) ? req.body.keep : null;
        if (!keepList) return res.status(400).json({ error: 'Expected { keep: [hashes] }' });

        const keep = new Set(keepList.filter(isValidHash));
        try {
            addPersistedBlobReferences(keep);
        } catch (err) {
            console.error('Blob GC reference scan error:', err);
            return res.status(500).json({ error: 'Could not verify persisted blob references' });
        }
        pruneRollbackCapabilities();
        const rollback = new Map();
        for (const candidate of Array.isArray(req.body?.rollback) ? req.body.rollback : []) {
            if (!candidate || typeof candidate !== 'object' ||
                !isValidHash(candidate.hash) || keep.has(candidate.hash)) continue;
            const authorized = authorizeRollback(candidate.hash, candidate.rollbackToken);
            if (authorized) rollback.set(candidate.hash, authorized);
        }
        let deleted = 0, deletedBlobs = 0, deletedReferences = 0;
        let kept = 0, skippedRecent = 0, skippedRemote = 0;

        try {
            if (fs.existsSync(BLOB_DIR)) {
                for (const file of fs.readdirSync(BLOB_DIR)) {
                    if (!isValidHash(file)) continue;
                    if (keep.has(file)) {
                        kept++;
                        continue;
                    }
                    const rollbackGeneration = rollback.get(file);
                    const rollbackNow = rollbackGeneration?.storageKind === 'copy' &&
                        blobMetadata[file]?.origin !== 'remote';

                    // Remote-cache expiry is policy-driven (age, cap, current
                    // space protections) through /blobs/cleanup. The legacy
                    // orphan GC must not silently evict another space's cache on
                    // startup just because its filesystem mtime is old.
                    if (blobMetadata[file]?.origin === 'remote') {
                        skippedRemote++;
                        continue;
                    }

                    const filePath = blobPath(file);
                    if (!rollbackNow && Date.now() - fs.statSync(filePath).mtimeMs < GC_GRACE_MS) {
                        skippedRecent++;
                        continue;
                    }

                    fs.unlinkSync(filePath);
                    delete blobMetadata[file];
                    blobMetadataFlushTimes.delete(file);
                    if (rollbackNow) forgetRollbackCapability(rollbackGeneration.token);
                    else invalidateRollbackGeneration(file);
                    deleted++;
                    deletedBlobs++;
                }
            }

            // A reference owns only the catalog record. Orphan collection must
            // never unlink, truncate, chmod, or otherwise mutate the user's
            // original source file.
            for (const [hash, reference] of Object.entries(blobReferences)) {
                if (keep.has(hash)) {
                    kept++;
                    continue;
                }
                const newestUse = Math.max(reference.createdAt || 0, reference.lastAccessAt || 0);
                const rollbackGeneration = rollback.get(hash);
                const rollbackNow = rollbackGeneration?.storageKind === 'reference';
                if (!rollbackNow && Date.now() - newestUse < GC_GRACE_MS) {
                    skippedRecent++;
                    continue;
                }
                delete blobReferences[hash];
                referenceMetadataFlushTimes.delete(hash);
                if (rollbackNow) forgetRollbackCapability(rollbackGeneration.token);
                else invalidateRollbackGeneration(hash);
                deleted++;
                deletedReferences++;
            }

            writeJsonAtomic(BLOB_METADATA_FILE, blobMetadata);
            writeReferenceCatalog();
            invalidateBlobStats();
            if (deleted > 0) {
                console.log(`Blob GC: deleted ${deleted}, kept ${kept}, skipped ${skippedRecent} recent`);
            }
            res.json({
                deleted,
                deletedBlobs,
                deletedReferences,
                kept,
                skippedRecent,
                skippedRemote
            });
        } catch (err) {
            console.error('Blob GC error:', err);
            res.status(500).json({ error: err.message });
        }
    });

    app.get('/api/storage/blobs/stats', async (req, res) => {
        try {
            const includeDetails = req.query.details === '1' || req.query.details === 'true';
            const passive = req.query.passive === '1' || req.query.passive === 'true';
            const cacheKey = `${includeDetails ? 'details' : 'summary'}:${passive ? 'passive' : 'verify'}`;
            const cached = blobStatsCache.get(cacheKey);
            if (cached && Date.now() - cached.at < 2000) return res.json(cached.value);
            const byOrigin = {
                owned: { count: 0, bytes: 0 },
                remote: { count: 0, bytes: 0 },
                unknown: { count: 0, bytes: 0 }
            };
            const bySpace = Object.create(null);
            const blobs = Object.entries(blobMetadata).map(([hash, metadata]) => {
                const origin = normalizeOrigin(metadata.origin);
                byOrigin[origin].count++;
                byOrigin[origin].bytes += metadata.size;
                if (metadata.spaceKey) {
                    bySpace[metadata.spaceKey] ||= { count: 0, bytes: 0 };
                    bySpace[metadata.spaceKey].count++;
                    bySpace[metadata.spaceKey].bytes += metadata.size;
                }
                return {
                    hash,
                    ...metadata,
                    origin,
                    storageKind: 'copy',
                    referenced: false,
                    available: true,
                    broken: false,
                    reason: null
                };
            });

            // References include only sanitized state. Absolute source paths
            // and descriptor fingerprints never cross the storage boundary.
            let referenceHealthChanged = false;
            const references = [];
            for (const [hash, reference] of Object.entries(blobReferences)) {
                if (passive) {
                    references.push(sanitizedReferenceEntry(
                        hash, reference, null, { passive: true }));
                    continue;
                }
                const inspection = await inspectBlobReferenceAsync(hash);
                referenceHealthChanged = applyKnownReferenceHealth(reference, inspection)
                    || referenceHealthChanged;
                references.push(sanitizedReferenceEntry(hash, reference, inspection));
            }
            if (referenceHealthChanged) writeReferenceCatalog();
            const availableReferences = references.filter((entry) =>
                entry.available && entry.storageKind === 'reference');
            const brokenReferences = references.filter((entry) => entry.broken);
            const entries = [...blobs, ...availableReferences];

            const partials = [];
            let partialBytes = 0;
            let partialRemoteBytes = 0;
            let partialAllocatedBytes = 0;
            if (fs.existsSync(PARTIAL_DIR)) {
                for (const file of fs.readdirSync(PARTIAL_DIR)) {
                    const match = /^([a-f0-9]{64})\.json$/.exec(file);
                    if (!match) continue;
                    const metadata = readPartialMetadata(match[1]);
                    if (!metadata || !fs.existsSync(partialPath(match[1]))) continue;
                    partials.push(partialStatus(metadata, includeDetails));
                    partialBytes += metadata.downloadedBytes;
                    if (normalizeOrigin(metadata.origin) !== 'owned') {
                        partialRemoteBytes += metadata.downloadedBytes;
                    }
                    const stat = fs.statSync(partialPath(match[1]));
                    partialAllocatedBytes += Number.isFinite(stat.blocks) ? stat.blocks * 512 : metadata.downloadedBytes;
                }
            }

            const totalBytes = blobs.reduce((sum, item) => sum + item.size, 0);
            const referencedBytes = availableReferences.reduce((sum, item) => sum + item.size, 0);
            const value = {
                count: entries.length,
                totalCount: new Set([
                    ...blobs.map((entry) => entry.hash),
                    ...references.map((entry) => entry.hash)
                ]).size,
                totalBytes,
                ownedBytes: byOrigin.owned.bytes,
                referencedBytes,
                referenceCount: availableReferences.length,
                brokenReferenceCount: brokenReferences.length,
                // Legacy blobs predate provenance metadata. Treat them as
                // protected unknown data instead of risking deletion of a
                // user's original file during a cache cleanup.
                remoteBytes: byOrigin.remote.bytes,
                remoteCacheBytes: byOrigin.remote.bytes + partialRemoteBytes,
                byOrigin,
                bySpace,
                partialCount: partials.length,
                partialBytes,
                partialAllocatedBytes,
                entries: includeDetails ? entries : undefined,
                blobs: includeDetails ? blobs : undefined,
                references: includeDetails ? references : undefined,
                partials: includeDetails ? partials : undefined
            };
            blobStatsCache.set(cacheKey, { at: Date.now(), value });
            res.json(value);
        } catch (err) {
            console.error('Blob stats error:', err);
            res.status(500).json({ error: err.message });
        }
    });

    // Metadata-aware cleanup for the Data manager. Only confirmed remote cache
    // bytes are evictable; owned and legacy-unknown blobs are protected.
    app.post('/api/storage/blobs/cleanup', (req, res) => {
        const keepList = req.body?.keep ?? [];
        const olderThanMs = req.body?.olderThanMs ?? 0;
        const requestedTarget = req.body?.targetRemoteBytes;
        if (!Array.isArray(keepList)) return res.status(400).json({ error: 'keep must be an array' });
        const age = parseSafeInteger(olderThanMs);
        const target = requestedTarget === undefined
            ? 0
            : parseSafeInteger(requestedTarget);
        if (age === null) return res.status(400).json({ error: 'olderThanMs must be a non-negative integer' });
        if (target === null) return res.status(400).json({ error: 'targetRemoteBytes must be a non-negative integer' });

        try {
            reconcileBlobMetadata();
            const keep = new Set(keepList.filter(isValidHash));
            addPersistedBlobReferences(keep);
            const cutoff = Date.now() - age;
            let kept = 0, skippedOwned = 0, skippedRecent = 0;
            let remoteBytes = 0;
            const eligible = [];

            for (const [hash, metadata] of Object.entries(blobMetadata)) {
                if (metadata.origin !== 'remote') {
                    skippedOwned++;
                    continue;
                }
                remoteBytes += metadata.size;
                if (keep.has(hash)) {
                    kept++;
                } else if (metadata.lastAccessAt > cutoff) {
                    skippedRecent++;
                } else {
                    eligible.push({ kind: 'blob', hash, ...metadata });
                }
            }

            if (fs.existsSync(PARTIAL_DIR)) {
                for (const file of fs.readdirSync(PARTIAL_DIR)) {
                    const match = /^([a-f0-9]{64})\.json$/.exec(file);
                    if (!match) continue;
                    const hash = match[1];
                    const metadata = readPartialMetadata(hash);
                    if (!metadata || !fs.existsSync(partialPath(hash))) continue;
                    const size = Number.isSafeInteger(metadata.downloadedBytes)
                        ? metadata.downloadedBytes
                        : 0;
                    if (normalizeOrigin(metadata.origin) === 'owned') {
                        skippedOwned++;
                        continue;
                    }
                    remoteBytes += size;
                    if (partialLocks.has(hash)) {
                        kept++;
                        continue;
                    }
                    if (keep.has(hash)) {
                        kept++;
                    } else if ((metadata.updatedAt || metadata.createdAt || 0) > cutoff) {
                        skippedRecent++;
                    } else {
                        eligible.push({
                            kind: 'partial',
                            hash,
                            size,
                            lastAccessAt: metadata.updatedAt || metadata.createdAt || 0,
                            createdAt: metadata.createdAt || 0
                        });
                    }
                }
            }

            eligible.sort((a, b) => a.lastAccessAt - b.lastAccessAt || a.createdAt - b.createdAt || a.hash.localeCompare(b.hash));
            let deleted = 0, deletedBlobs = 0, deletedPartials = 0, deletedBytes = 0;
            for (const metadata of eligible) {
                if (remoteBytes <= target) break;
                if (metadata.kind === 'partial') {
                    removePartialFiles(metadata.hash);
                    deletedPartials++;
                } else {
                    try {
                        fs.unlinkSync(blobPath(metadata.hash));
                    } catch (err) {
                        if (err.code !== 'ENOENT') throw err;
                    }
                    delete blobMetadata[metadata.hash];
                    blobMetadataFlushTimes.delete(metadata.hash);
                    invalidateRollbackGeneration(metadata.hash);
                    deletedBlobs++;
                }
                remoteBytes -= metadata.size;
                deletedBytes += metadata.size;
                deleted++;
            }
            writeJsonAtomic(BLOB_METADATA_FILE, blobMetadata);
            invalidateBlobStats();
            res.json({
                deleted,
                deletedBlobs,
                deletedPartials,
                deletedBytes,
                count: deleted,
                removed: deleted,
                freedBytes: deletedBytes,
                bytesFreed: deletedBytes,
                bytes: deletedBytes,
                remainingRemoteBytes: remoteBytes,
                targetRemoteBytes: target,
                kept,
                skippedOwned,
                skippedRecent
            });
        } catch (err) {
            console.error('Blob cleanup error:', err);
            res.status(500).json({ error: err.message });
        }
    });

    app.get('/api/storage/partial/:hash', (req, res) => {
        const { hash } = req.params;
        if (!isValidHash(hash)) return res.status(400).json({ error: 'Invalid hash' });
        const metadata = readPartialMetadata(hash);
        if (!metadata || !fs.existsSync(partialPath(hash))) {
            return res.status(404).json({ error: 'Partial download not found' });
        }
        res.json(partialStatus(metadata));
    });

    app.put('/api/storage/partial/:hash/:seq', async (req, res) => {
        const { hash } = req.params;
        if (!isValidHash(hash)) return res.status(400).json({ error: 'Invalid hash' });
        if (!requireOctetStream(req, res)) return;
        const session = partialSessionFromRequest(req);
        try {
            requireActivePartialSession(hash, session);
        } catch (error) {
            return res.status(error.status || 400).json({ error: error.message });
        }

        const seq = parseSafeInteger(req.params.seq);
        const total = parseSafeInteger(req.query.total ?? req.get('x-grid-total-chunks'), { min: 1, max: MAX_PARTIAL_CHUNKS });
        const totalSize = parseSafeInteger(req.query.size ?? req.get('x-grid-total-size'));
        const chunkSize = parseSafeInteger(req.query.chunkSize ?? req.get('x-grid-chunk-size'), { min: 1, max: MAX_PARTIAL_CHUNK_BYTES });
        if (seq === null || total === null || totalSize === null || chunkSize === null || seq >= total) {
            return res.status(400).json({ error: 'Invalid partial chunk metadata' });
        }
        if (Math.max(1, Math.ceil(totalSize / chunkSize)) !== total) {
            return res.status(400).json({ error: 'total does not match size and chunkSize' });
        }

        const expectedSize = seq === total - 1
            ? totalSize - (seq * chunkSize)
            : chunkSize;
        const contentLength = req.get('content-length');
        if (contentLength !== undefined && parseSafeInteger(contentLength) !== expectedSize) {
            return res.status(400).json({ error: `Expected ${expectedSize} chunk bytes` });
        }

        try {
            const result = await runPartialSessionLocked(hash, session, async () => {
                requireActivePartialSession(hash, session);
                ensureDirectory(PARTIAL_DIR);
                let metadata = readPartialMetadata(hash);
                if (metadata && !fs.existsSync(partialPath(hash))) {
                    try { fs.unlinkSync(partialMetadataPath(hash)); } catch { /* already absent */ }
                    metadata = null;
                }
                if (metadata && (
                    metadata.totalChunks !== total ||
                    metadata.totalSize !== totalSize ||
                    metadata.chunkSize !== chunkSize
                )) {
                    throw requestError('Partial metadata does not match existing download', 409);
                }
                if (metadata?.session && metadata.session !== session) {
                    throw requestError('Partial belongs to a different session', 409);
                }

                if (!metadata) {
                    const now = Date.now();
                    const requestMetadata = metadataFromRequest(req, 'remote');
                    metadata = {
                        hash,
                        totalChunks: total,
                        totalSize,
                        chunkSize,
                        completedChunks: 0,
                        downloadedBytes: 0,
                        bitmap: Buffer.alloc(Math.ceil(total / 8)).toString('base64'),
                        session,
                        origin: requestMetadata.origin === 'owned' ? 'owned' : 'remote',
                        spaceKey: requestMetadata.spaceKey ?? null,
                        createdAt: now,
                        updatedAt: now
                    };
                    const descriptor = fs.openSync(partialPath(hash), 'w');
                    try { fs.ftruncateSync(descriptor, totalSize); } finally { fs.closeSync(descriptor); }
                    writeJsonAtomic(partialMetadataPath(hash), metadata);
                } else if (!metadata.session) {
                    // Claim resumable metadata written by a pre-session server.
                    metadata.session = session;
                    metadata.updatedAt = Date.now();
                    writeJsonAtomic(partialMetadataPath(hash), metadata);
                }

                const bitmap = Buffer.from(metadata.bitmap, 'base64');
                const mask = 1 << (seq % 8);
                const alreadyComplete = (bitmap[Math.floor(seq / 8)] & mask) !== 0;
                if (alreadyComplete) {
                    // Preserve idempotency without letting a duplicate request
                    // overwrite a chunk whose durable bitmap bit is already set.
                    await consumeRequest(req, expectedSize);
                } else {
                    // A failed/short write leaves the bitmap untouched, so a retry
                    // safely overwrites the same bounded range. This avoids a full
                    // extra temp-file write and copy for every 4 MiB chunk.
                    await streamRequestToPosition(
                        req,
                        partialPath(hash),
                        seq * chunkSize,
                        expectedSize
                    );
                    requireActivePartialSession(hash, session);
                    const completing = metadata.completedChunks + 1 === metadata.totalChunks;
                    checkpointPartialData(hash, expectedSize, completing);
                    bitmap[Math.floor(seq / 8)] |= mask;
                    metadata.bitmap = bitmap.toString('base64');
                    metadata.completedChunks++;
                    metadata.downloadedBytes += expectedSize;
                    metadata.updatedAt = Date.now();
                    writeJsonAtomic(partialMetadataPath(hash), metadata);
                    invalidateBlobStats();
                }
                requireActivePartialSession(hash, session);
                return partialStatus(metadata, false);
            });
            res.json(result);
        } catch (err) {
            console.error('Partial chunk store error:', err);
            if (!res.headersSent) res.status(err.status || 500).json({ error: err.message });
        }
    });

    app.post('/api/storage/partial/:hash/finalize', async (req, res) => {
        const { hash } = req.params;
        if (!isValidHash(hash)) return res.status(400).json({ error: 'Invalid hash' });
        const session = partialSessionFromRequest(req);
        try {
            requireActivePartialSession(hash, session);
        } catch (error) {
            return res.status(error.status || 400).json({ error: error.message });
        }

        try {
            const result = await runPartialSessionLocked(hash, session, async () => {
                requireActivePartialSession(hash, session);
                const metadata = readPartialMetadata(hash);
                if (!metadata || !fs.existsSync(partialPath(hash))) {
                    throw requestError('Partial download not found', 404);
                }
                if (metadata.session && metadata.session !== session) {
                    throw requestError('Partial belongs to a different session', 409);
                }
                if (!metadata.session) {
                    metadata.session = session;
                    metadata.updatedAt = Date.now();
                    writeJsonAtomic(partialMetadataPath(hash), metadata);
                }
                if (metadata.completedChunks !== metadata.totalChunks) {
                    throw requestError('Partial download is incomplete', 409);
                }
                const completed = bitmapToRanges(metadata.bitmap, metadata.totalChunks, 2);
                if (completed.truncated || completed.ranges.length !== 1 ||
                    completed.ranges[0][0] !== 0 || completed.ranges[0][1] !== metadata.totalChunks - 1) {
                    throw requestError('Partial chunk bitmap is incomplete', 409);
                }
                const stat = fs.statSync(partialPath(hash));
                if (stat.size !== metadata.totalSize) {
                    throw requestError('Partial file size does not match manifest', 409);
                }
                checkpointPartialData(hash, 0, true);
                const actualHash = await hashFile(partialPath(hash));
                requireActivePartialSession(hash, session);
                if (actualHash !== hash) {
                    // A complete-but-corrupt partial can never succeed on
                    // Retry. Discard it so the next request starts clean.
                    cancelPartialSession(hash, session);
                    removePartialFiles(hash);
                    throw requestError('Partial content does not match hash', 400);
                }

                ensureDirectory(BLOB_DIR);
                // The partial has just passed a full SHA-256 verification. An
                // atomic replacement repairs an existing corrupt destination.
                fs.renameSync(partialPath(hash), blobPath(hash));
                cancelPartialSession(hash, session);
                try { fs.unlinkSync(partialMetadataPath(hash)); } catch { /* already absent */ }
                partialSyncStates.delete(hash);

                const bodyMetadata = req.body && typeof req.body === 'object' ? req.body : {};
                mergeBlobMetadata(hash, fs.statSync(blobPath(hash)).size, {
                    origin: ['owned', 'remote', 'unknown'].includes(bodyMetadata.origin)
                        ? bodyMetadata.origin
                        : (metadata.origin || 'remote'),
                    spaceKey: bodyMetadata.spaceKey !== undefined
                        ? normalizeSpaceKey(bodyMetadata.spaceKey)
                        : normalizeSpaceKey(metadata.spaceKey)
                });
                return { success: true, hash, size: metadata.totalSize };
            });
            res.json(result);
        } catch (err) {
            console.error('Partial finalize error:', err);
            res.status(err.status || 500).json({ error: err.message });
        }
    });

    app.delete('/api/storage/partial/:hash', async (req, res) => {
        const { hash } = req.params;
        if (!isValidHash(hash)) return res.status(400).json({ error: 'Invalid hash' });
        const session = partialSessionFromRequest(req);
        if (!isValidPartialSession(session)) {
            return res.status(400).json({ error: 'A valid partial session token is required' });
        }
        const observedMetadata = readPartialMetadata(hash);
        if (observedMetadata?.session && observedMetadata.session !== session) {
            return res.status(409).json({ error: 'Partial belongs to a different session' });
        }
        // Tombstone synchronously, before waiting behind an in-flight PUT or
        // finalize. Those operations re-check after every await and cannot
        // publish progress or promote bytes once cancellation has been seen.
        cancelPartialSession(hash, session);
        try {
            const removed = await runPartialLocked(hash, async () => {
                const metadata = readPartialMetadata(hash);
                if (metadata?.session && metadata.session !== session) {
                    throw requestError('Partial belongs to a different session', 409);
                }
                const existed = fs.existsSync(partialPath(hash)) ||
                    fs.existsSync(partialMetadataPath(hash));
                removePartialFiles(hash);
                return existed;
            });
            res.json({ success: true, hash, session, removed });
        } catch (err) {
            console.error('Partial delete error:', err);
            res.status(500).json({ error: err.message });
        }
    });

    const applyBlobDownloadHeader = (req, res) => {
        if (typeof req.query.download !== 'string' || req.query.download.length === 0) return;
        const safeName = path.basename(req.query.download)
            .replace(/[\r\n"]/g, '_')
            .slice(0, 255) || 'file';
        res.attachment(safeName);
    };
    // These are the only response types a renderer needs the browser itself to
    // decode. Keep active document types (HTML, SVG, XML, JavaScript, CSS) out:
    // `contentType` is a URL hint and therefore attacker-controlled, while blob
    // bytes share Grid's origin. Unknown or unsafe hints stay download-safe
    // application/octet-stream and retain the global nosniff policy.
    const browserDecodedBlobContentTypes = new Set([
        'image/apng',
        'image/avif',
        'image/avif-sequence',
        'image/bmp',
        'image/gif',
        'image/jpeg',
        'image/png',
        'image/webp',
        'image/x-icon',
        'video/3gpp',
        'video/3gpp2',
        'video/mp4',
        'video/quicktime',
        'video/webm',
        'video/x-m4v',
        'audio/3gpp',
        'audio/3gpp2',
        'audio/aac',
        'audio/aiff',
        'audio/flac',
        'audio/mp4',
        'audio/mpeg',
        'audio/ogg',
        'audio/wav',
        'audio/x-aiff',
        'audio/x-m4a',
        'audio/x-wav'
    ]);
    const blobResponseContentType = (req) => {
        const contentType = req.query.contentType;
        if (typeof contentType !== 'string' || contentType.length > 127) {
            return 'application/octet-stream';
        }
        const requested = contentType.trim().toLowerCase();
        return browserDecodedBlobContentTypes.has(requested)
            ? requested
            : 'application/octet-stream';
    };
    const parseReferenceRange = (header, size) => {
        if (!header) return { start: 0, end: Math.max(0, size - 1), partial: false };
        if (typeof header !== 'string' || header.includes(',')) return null;
        const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
        if (!match || size <= 0 || (!match[1] && !match[2])) return null;
        let start;
        let end;
        if (!match[1]) {
            const suffix = Number(match[2]);
            if (!Number.isSafeInteger(suffix) || suffix <= 0) return null;
            start = Math.max(0, size - suffix);
            end = size - 1;
        } else {
            start = Number(match[1]);
            end = match[2] ? Number(match[2]) : size - 1;
            if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 ||
                start >= size || end < start) return null;
            end = Math.min(end, size - 1);
        }
        return { start, end, partial: true };
    };
    const serveBlobReference = (req, res, hash, inspection, { touch = true } = {}) => {
        const { reference, descriptor } = inspection;
        const range = parseReferenceRange(req.get('range'), reference.size);
        if (!range) {
            try { fs.closeSync(descriptor); } catch { /* already closed */ }
            res.status(416).set('Content-Range', `bytes */${reference.size}`).end();
            return;
        }
        if (touch) {
            try { touchReferenceMetadata(hash); } catch (error) {
                console.warn('[Storage] Could not persist reference access metadata:', error?.code || 'error');
            }
        }
        res.status(range.partial ? 206 : 200);
        res.setHeader('Content-Type', blobResponseContentType(req));
        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('Content-Length', reference.size === 0 ? 0 : range.end - range.start + 1);
        res.setHeader('ETag', `"${hash}"`);
        if (range.partial) {
            res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${reference.size}`);
        }
        applyBlobDownloadHeader(req, res);
        if (req.method === 'HEAD' || reference.size === 0) {
            try { fs.closeSync(descriptor); } catch { /* already closed */ }
            res.end();
            return;
        }

        const stream = fs.createReadStream(reference.sourcePath, {
            fd: descriptor,
            autoClose: true,
            start: range.start,
            end: range.end
        });
        stream.once('error', (error) => {
            console.warn('[Storage] Referenced blob read failed:', error?.code || 'error');
            if (!res.headersSent) res.status(500).json({ error: 'Blob read failed' });
            else res.destroy();
        });
        stream.once('end', () => {
            try {
                const after = descriptorFingerprint(descriptor);
                if (!fingerprintsEqual(after, reference.fingerprint)) invalidateBlobStats();
            } catch { invalidateBlobStats(); }
        });
        res.once('close', () => {
            if (!stream.destroyed) stream.destroy();
        });
        stream.pipe(res);
    };

    app.get('/api/storage/blob/:hash/status', async (req, res) => {
        res.set('Cache-Control', 'no-store');
        const { hash } = req.params;
        if (!isValidHash(hash)) return res.status(400).json({ error: 'Invalid hash' });
        if (fs.existsSync(blobPath(hash))) {
            const metadata = blobMetadata[hash] || {};
            return res.json({
                hash,
                size: fs.statSync(blobPath(hash)).size,
                storageKind: 'copy',
                referenced: false,
                available: true,
                broken: false,
                reason: null,
                origin: normalizeOrigin(metadata.origin),
                spaceKey: normalizeSpaceKey(metadata.spaceKey)
            });
        }
        const reference = blobReferences[hash];
        if (!reference) {
            return res.json({
                hash,
                size: null,
                storageKind: 'missing',
                referenced: false,
                available: false,
                broken: false,
                reason: 'not-found'
            });
        }
        const passive = req.query.passive === '1' || req.query.passive === 'true';
        if (passive) {
            return res.json(sanitizedReferenceEntry(hash, reference, null, { passive: true }));
        }
        const inspection = await inspectBlobReferenceAsync(hash);
        if (applyKnownReferenceHealth(reference, inspection)) writeReferenceCatalog();
        res.json(sanitizedReferenceEntry(hash, reference, inspection));
    });

    // Explicitly revalidate one retained local source against its content
    // address. Ordinary HEAD/status probes remain passive, while startup and
    // recovery code can repair harmless filesystem metadata drift before it
    // incorrectly falls back to an offline peer provider.
    app.post('/api/storage/blob/:hash/revalidate', async (req, res) => {
        res.set('Cache-Control', 'no-store');
        const { hash } = req.params;
        if (!isValidHash(hash)) return res.status(400).json({ error: 'Invalid hash' });
        if (fs.existsSync(blobPath(hash))) {
            const metadata = blobMetadata[hash] || {};
            return res.json({
                hash,
                size: fs.statSync(blobPath(hash)).size,
                storageKind: 'copy',
                referenced: false,
                available: true,
                broken: false,
                reason: null,
                origin: normalizeOrigin(metadata.origin),
                spaceKey: normalizeSpaceKey(metadata.spaceKey),
                repaired: false
            });
        }
        const before = await inspectBlobReferenceAsync(hash);
        if (!before.reference) {
            return res.json({
                hash,
                size: null,
                storageKind: 'missing',
                referenced: false,
                available: false,
                broken: false,
                reason: 'not-found',
                repaired: false
            });
        }
        let repaired = false;
        if (before.reason === 'source-changed' || before.reason === 'source-device-changed') {
            try {
                repaired = await revalidateBlobReference(hash);
            } catch (error) {
                if (error?.code !== 'ABORT_ERR') {
                    console.warn('[Storage] Referenced blob revalidation failed:',
                        error?.code || error?.name || 'error');
                }
            }
        }
        const reference = blobReferences[hash];
        if (!reference) {
            return res.json({
                hash,
                size: null,
                storageKind: 'missing',
                referenced: false,
                available: false,
                broken: false,
                reason: 'not-found',
                repaired: false
            });
        }
        const inspection = await inspectBlobReferenceAsync(hash);
        if (applyKnownReferenceHealth(reference, inspection)) writeReferenceCatalog();
        return res.json({
            ...sanitizedReferenceEntry(hash, reference, inspection),
            repaired
        });
    });

    // Remove only Grid's managed copy and/or private reference record. A
    // retained source path is metadata: this endpoint never deletes the user's
    // original file outside grid_data. Higher layers must show usage impact and
    // obtain confirmation before calling this destructive primitive.
    app.delete('/api/storage/blob/:hash', (req, res) => {
        res.set('Cache-Control', 'no-store');
        const { hash } = req.params;
        if (!isValidHash(hash)) return res.status(400).json({ error: 'Invalid hash' });
        const requestedProfileId = req.get('x-grid-profile-id');
        if (requestedProfileId !== undefined &&
            !/^[A-Za-z0-9]{1,128}$/.test(requestedProfileId)) {
            return res.status(400).json({ error: 'Invalid profile id' });
        }
        let persistedReferences;
        try {
            persistedReferences = collectPersistedBlobReferences();
        } catch (error) {
            console.error('[Storage] Local blob deletion reference scan failed:', error);
            return res.status(500).json({
                error: 'Could not verify persisted blob references'
            });
        }
        const activePrefix = requestedProfileId
            ? `profile_${requestedProfileId}_`
            : null;
        const protectedDocuments = [...(persistedReferences.get(hash) || [])]
            .filter((filename) => !activePrefix || !filename.startsWith(activePrefix));
        if (protectedDocuments.length > 0) {
            return res.status(409).json({
                success: false,
                deleted: false,
                protectedByOtherProfiles: true,
                protectedUsageCount: protectedDocuments.length,
                error: 'This local file is still used by another profile on this device'
            });
        }
        const filePath = blobPath(hash);
        const hadCopy = fs.existsSync(filePath);
        const hadReference = !!blobReferences[hash];
        let freedBytes = 0;
        try {
            if (hadCopy) {
                freedBytes = fs.statSync(filePath).size;
                fs.unlinkSync(filePath);
                delete blobMetadata[hash];
                blobMetadataFlushTimes.delete(hash);
                writeJsonAtomic(BLOB_METADATA_FILE, blobMetadata);
            }
            if (hadReference) {
                delete blobReferences[hash];
                referenceMetadataFlushTimes.delete(hash);
                writeReferenceCatalog();
            }
            invalidateRollbackGeneration(hash);
            invalidateBlobStats();
            return res.json({
                success: true,
                deleted: hadCopy || hadReference,
                deletedCopy: hadCopy,
                deletedReference: hadReference,
                freedBytes
            });
        } catch (error) {
            console.error('[Storage] Local blob deletion failed:', error);
            return res.status(500).json({ error: 'Could not delete Grid local file data' });
        }
    });

    // GET also answers HEAD (Express dispatches HEAD to GET handlers). Managed
    // copies retain sendFile's range handling; when no copy exists, a validated
    // descriptor for the private reference is streamed instead.
    app.get('/api/storage/blob/:hash', async (req, res) => {
        const { hash } = req.params;
        const preview = req.query.preview === '1';
        if (!isValidHash(hash)) return res.status(400).json({ error: 'Invalid hash' });
        if (!fs.existsSync(blobPath(hash))) {
            // HEAD is an existence/size probe used heavily during startup. It
            // reports remembered health without opening a retained path; a
            // real GET or explicit status verification remains authoritative.
            if (req.method === 'HEAD') {
                const reference = blobReferences[hash];
                if (!reference) {
                    return res.status(404).set('Cache-Control', 'no-store').end();
                }
                if (reference.lastKnownAvailable === false) {
                    return res.status(410).set('Cache-Control', 'no-store').end();
                }
                const range = parseReferenceRange(req.get('range'), reference.size);
                if (!range) {
                    return res.status(416)
                        .set('Content-Range', `bytes */${reference.size}`)
                        .end();
                }
                res.status(range.partial ? 206 : 200);
                res.setHeader('Content-Type', blobResponseContentType(req));
                res.setHeader('Accept-Ranges', 'bytes');
                res.setHeader('Content-Length', reference.size === 0
                    ? 0
                    : range.end - range.start + 1);
                res.setHeader('ETag', `"${hash}"`);
                if (range.partial) {
                    res.setHeader('Content-Range',
                        `bytes ${range.start}-${range.end}/${reference.size}`);
                }
                applyBlobDownloadHeader(req, res);
                return res.end();
            }

            let inspection = await openBlobReferenceAsync(hash);
            // A mount/device renumber or metadata-only ctime update can
            // invalidate a reference even though its bytes are unchanged.
            // A real GET already asks Grid to read this exact retained file, so
            // re-hash just that source (never its directory) and repair the
            // fingerprint only after SHA-256 proves the content still matches.
            // HEAD/status probes remain side-effect free and keep reporting the
            // reference as unavailable until a user-visible read or an explicit
            // recovery search revalidates it.
            if (req.method !== 'HEAD' && inspection.descriptor === null &&
                (inspection.reason === 'source-device-changed' ||
                    inspection.reason === 'source-changed')) {
                try {
                    await revalidateBlobReference(hash);
                    inspection = await openBlobReferenceAsync(hash);
                } catch (error) {
                    if (error?.code !== 'ABORT_ERR') {
                        console.warn('[Storage] Referenced blob revalidation failed:',
                            error?.code || error?.name || 'error');
                    }
                }
            }
            if (inspection.reference && applyKnownReferenceHealth(inspection.reference, inspection)) {
                try { writeReferenceCatalog(); } catch (error) {
                    console.error('[Storage] Could not persist retained-file health:', error);
                }
            }
            if (inspection.descriptor === null) {
                const status = inspection.reference ? 410 : 404;
                // 404 and 410 are cacheable by HTTP clients. Blob availability
                // is intentionally mutable, so a missing response must not
                // survive recovery or a later peer transfer.
                return res.status(status).set('Cache-Control', 'no-store').json({
                    error: inspection.reference ? 'Referenced source is unavailable' : 'Blob not found',
                    reason: inspection.reference ? inspection.reason : 'not-found'
                });
            }
            serveBlobReference(req, res, hash, inspection, { touch: !preview });
            return;
        }

        if (!preview) {
            try {
                touchBlobMetadata(hash);
            } catch (err) {
                console.error('Blob access metadata error:', err);
            }
        }
        res.setHeader('Content-Type', blobResponseContentType(req));
        res.setHeader('Accept-Ranges', 'bytes');
        applyBlobDownloadHeader(req, res);
        // Serve relative to BLOB_DIR: with an absolute path, sendFile treats
        // any dotted directory in it (e.g. a .claude worktree checkout) as a
        // hidden file and 404s the blob.
        res.sendFile(hash, { root: BLOB_DIR, acceptRanges: true }, (err) => {
            if (err && !res.headersSent) {
                res.set('Cache-Control', 'no-store')
                    .status(err.status || 500)
                    .json({ error: 'Blob read failed' });
            }
        });
    });

    // Server-capable external modules are discovered as self-contained add-on
    // packages. Each package owns an exact, reserved /api/addons/<slug> route;
    // its server entry activates on the first trusted runtime connection by
    // default. Add-on sockets never enter the renderer roster, broadcast
    // fan-out, heartbeat, or P2P mesh.
    const addonHost = await createAddonHost({
        staticDir,
        dataDir: DATA_DIR,
        repoDir: process.cwd(),
        isLoopbackAddress,
        isTrustedBrowserOrigin
    });

    // WebSocket Server
    const wss = new WebSocketServer({
        noServer: true,
        maxPayload: MAX_WEBSOCKET_PAYLOAD_BYTES
    });
    const clients = new Map();

    // Machine ID Persistence
    const MACHINE_ID_FILE = path.join(DATA_DIR, '.machine_id');
    try {
        if (fs.existsSync(MACHINE_ID_FILE)) {
            machineId = fs.readFileSync(MACHINE_ID_FILE, 'utf-8').trim();
        } else {
            machineId = Date.now().toString(36) + Math.random().toString(36).substr(2);
            fs.writeFileSync(MACHINE_ID_FILE, machineId);
        }
    } catch (e) {
        machineId = 'temp-' + Date.now();
    }
    console.log(`Machine ID: ${machineId}`);

    // The machine id above is a routing label. The server's cryptographic
    // identity — the key the public mesh authenticates and ownership claims
    // bind to — is separate and lives under server_identity/. Failure to
    // load it disables ownership and the public mesh, never the LAN server.
    try {
        serverIdentity = await ServerIdentityService.load(DATA_DIR, { machineId });
        console.log(`[Identity] Server identity ${serverIdentity.fingerprint.slice(0, 16)}…`);
    } catch (error) {
        // The LAN server keeps running: a damaged identity file is no reason
        // to take away local Grid. But a silently degraded server is its own
        // failure — public peers simply cannot connect and nothing says why —
        // so the reason is kept and reported through /api/server-identity
        // rather than living only in a startup log line.
        serverIdentityError = error.message;
        console.error(`[Identity] Server identity unavailable: ${error.message}`);
        console.error('[Identity] Ownership and public peer connections are disabled until this is resolved.');
    }

    let shuttingDown = false;
    // The public mesh owns a listening socket and outbound TLS sockets, so
    // its teardown is awaited like an add-on's rather than fired and
    // forgotten: an unclosed listener keeps the process alive after
    // server.close() reports done.
    let publicMeshShutdown = null;
    const stopPublicMesh = () => {
        if (!publicMesh) return Promise.resolve();
        if (!publicMeshShutdown) {
            publicMeshShutdown = Promise.resolve()
                .then(() => publicMesh.stop())
                .catch((error) => console.warn('[PublicMesh] Shutdown failed:', error.message));
        }
        return publicMeshShutdown;
    };
    const stopP2P = () => {
        shuttingDown = true;
        void stopPublicMesh();
        try { p2pManager?.stop?.(); } catch (error) {
            console.warn('[P2P] Shutdown failed:', error.message);
        }
    };
    const closeWss = wss.close.bind(wss);
    wss.close = (callback) => {
        // noServer WebSocket instances outlive the HTTP listener. Stop mesh
        // sockets before ws waits for all clients, otherwise close() can hang
        // indefinitely on an upgraded P2P connection.
        stopP2P();
        return closeWss(callback);
    };

    // Users connected to OTHER servers on the mesh, learned via relayed
    // peer-joined/peer-left events. Included in the welcome peer list so
    // late-joining clients see cross-server peers. Each entry remembers which
    // mesh link it came from so the roster can be cleaned when that link dies.
    const remotePeers = new Map(); // peerId -> { payload, via, seenAt }
    const remotePeerCounts = new Map(); // mesh peer id -> roster entries
    // The LAN switch never opts a profile into a public TLS connection,
    // even if a different local profile has already connected the machine.
    const publicLink = id => id?.startsWith('public:');
    const sharesLink = (client, id) => client?.links?.has(id)
        || (!!client?.discoverable && !publicLink(id));
    const announce = client => p2pManager?.broadcastToMesh({
        type: 'peer-joined', payload: describeClientForMesh(client)
    }, id => sharesLink(client, id));
    const describeClient = (client) => {
        const normalized = normalizeMeshRosterPayload({
            id: client.id,
            name: client.user?.name || 'Unknown',
            publicKey: client.user?.publicKey || null,
            status: client.user?.status,
            color: client.user?.color,
            bio: client.user?.bio,
            avatarDisc: client.user?.avatarDisc,
            avatarNameLabel: client.user?.avatarNameLabel,
            discoverable: client.discoverable
        }) || {
            id: client.id,
            name: 'Unknown',
            publicKey: null,
            status: 'Online',
            color: '#888888',
            bio: '',
            discoverable: client.discoverable !== false
        };
        normalized.publicKeyVerified = client.publicKeyVerified === true;
        return normalized;
    };

    // The mesh variant carries the proof itself, because the receiving server
    // cannot take our word for `publicKeyVerified` — it has no way to know we
    // are not lying, and neither do we about anyone else. The proof is kept off
    // the local fan-out: local clients already have a verified roster, and
    // handing them a replayable proof only widens where one can leak from.
    const describeClientForMesh = (client) => {
        const payload = describeClient(client);
        if (client.publicKeyVerified === true && client.identifyProof) {
            payload.proof = client.identifyProof;
        }
        return payload;
    };

    // Public keys are stable across renderer reconnects; server-assigned peer
    // ids are not. Exact live ids remain authoritative. A key can recover a
    // stale route only after that connection proves it controls the key.
    const findLocalTarget = (targetId, targetPublicKey) => {
        const local = Array.from(clients.values());
        const byId = targetId
            ? local.find((client) => client.id === targetId) || null
            : null;
        if (byId) return byId;
        if (targetPublicKey) {
            const byKey = local
                .filter((client) => client.publicKeyVerified === true
                    && client.user?.publicKey === targetPublicKey)
                .at(-1);
            if (byKey) return byKey;
        }
        return null;
    };

    const findRemoteTarget = (targetId, targetPublicKey) => {
        const byId = targetId ? remotePeers.get(targetId) || null : null;
        if (byId) return byId;
        if (targetPublicKey) {
            let newest = null;
            for (const entry of remotePeers.values()) {
                if (entry.payload?.publicKeyVerified !== true
                    || entry.payload?.publicKey !== targetPublicKey) continue;
                if (!newest || entry.seenAt >= newest.seenAt) newest = entry;
            }
            if (newest) return newest;
        }
        return null;
    };

    const handleUpgrade = (request, socket, head) => {
        try { new URL(request.url || '/', 'http://localhost'); } catch {
            socket.destroy();
            return;
        }
        if (addonHost.handleUpgrade(request, socket, head)) return;
        const isP2P = request.headers['x-grid-p2p'] === 'true';

        // Mesh links on THIS port carry a header no browser can set, and that
        // header is their whole admission — there is no cryptography on this
        // path. That is acceptable only because the peers it serves are
        // private by construction: LAN discovery, Tailscale (CGNAT/ULA), and
        // the direct-connection path, which refuses anything but a private
        // address. So the address is checked here too.
        //
        // Without this, an Internet host could join the server mesh with one
        // header and no proof — and since exposing a Grid server is now a
        // documented thing to do, that port is reachable. Public peers have
        // their own listener, which authenticates them cryptographically
        // before they reach P2PManager; they never arrive here.
        const peerAddress = request.socket.remoteAddress;
        if (isP2P && !isLoopbackAddress(peerAddress) && !isPrivateNetworkAddress(peerAddress)) {
            socket.destroy();
            return;
        }

        // Everything else is a renderer socket and belongs to this
        // machine: a page on the public web (or on the LAN) must not be able
        // to upgrade here, get a welcome frame, and then ride `broadcast` and
        // `broadcastToMesh`.
        if (!isP2P && !isAuthorizedRendererUpgrade(
            request,
            isTrustedBrowserOrigin,
            isRendererClientAddress
        )) {
            socket.destroy();
            return;
        }

        wss.handleUpgrade(request, socket, head, (ws) => {
            if (isP2P && p2pManager) {
                // P2P sockets bypass the normal connection handler, so they
                // need their own heartbeat bookkeeping or the liveness sweep
                // terminates them after one interval. They still land in
                // wss.clients, so client fan-out must skip them.
                ws.isP2P = true;
                ws.isAlive = true;
                ws.on('pong', () => { ws.isAlive = true; });
                p2pManager.handleConnection(ws, request);
            } else if (isP2P) {
                // Dynamic mesh initialization is brief. Do not let an early
                // server link fall through as an unidentified renderer
                // client; discovery will reconnect it.
                ws.close(1013, 'Mesh is still starting');
            } else {
                wss.emit('connection', ws, request);
            }
        });
    };

    const configureRequestServer = (server) => {
        server.setTimeout(HTTP_REQUEST_INACTIVITY_TIMEOUT_MS, (socket) => {
            socket.destroy();
        });
        server.on('upgrade', handleUpgrade);
        return server;
    };

    // Grid listens on every interface. macOS lets that share a port with a
    // program already listening on one loopback address only, and then gives
    // that program every request to that address meant for Grid. `localhost`,
    // which the desktop app opens, can mean either address. Ask for both first,
    // so that a port held there counts as in use. Port 0 resolves to a free one.
    const claimLoopbackPortOn = (host, port) => new Promise((resolve, reject) => {
        const probe = net.createServer();
        probe.once('error', (error) => {
            if (error.code === 'EADDRINUSE') reject(error);
            // Loopback can fail where every interface works: macOS refuses ports
            // below 1024 there, and IPv6 can be off. Let the real listener decide.
            else resolve(port);
        });
        probe.listen(port, host, () => {
            const claimed = probe.address().port;
            probe.close(() => resolve(claimed));
        });
    });
    const claimLoopbackPort = async (port) =>
        claimLoopbackPortOn('::1', await claimLoopbackPortOn('127.0.0.1', port));
    const listenOnFreePort = (server, port) => claimLoopbackPort(port).then(
        (claimed) => server.listen(claimed),
        (error) => server.emit('error', error)
    );

    const nextAvailableHttpsPort = (current, httpPort) => {
        let next = current >= 65535 ? 1024 : current + 1;
        if (next === httpPort) next = next >= 65535 ? 1024 : next + 1;
        return next;
    };

    const listenLocalHttps = (httpPort) => {
        if (!localHttpsState.material) return Promise.resolve(null);
        const configured = Number(localHttpsOptions?.port);
        let preferred = localHttpsOptions?.port === 0
            ? 0
            : (Number.isInteger(configured) && configured > 0 && configured <= 65535
                ? configured
                : (httpPort >= 65535 ? httpPort - 1 : httpPort + 1));
        if (preferred === httpPort) preferred = nextAvailableHttpsPort(preferred, httpPort);

        const trySecurePort = (port, attempts = 0) => new Promise((resolve, reject) => {
            if (attempts >= 100) {
                reject(new Error('Could not find an available local HTTPS port'));
                return;
            }
            // Large requests need the same timeout policy under TLS as they do
            // on the localhost HTTP listener. Both servers dispatch into the
            // same app and WebSocket router.
            const secureServer = configureRequestServer(https.createServer({
                key: localHttpsState.material.key,
                cert: localHttpsState.material.cert,
                minVersion: 'TLSv1.2',
                requestTimeout: 0,
                headersTimeout: HTTP_HEADERS_TIMEOUT_MS
            }, app));

            const onStartupError = (error) => {
                if (error.code === 'EADDRINUSE') {
                    resolve(trySecurePort(
                        port === 0 ? 0 : nextAvailableHttpsPort(port, httpPort),
                        attempts + 1
                    ));
                    return;
                }
                reject(error);
            };
            secureServer.once('error', onStartupError);
            secureServer.once('listening', () => {
                secureServer.removeListener('error', onStartupError);
                secureServer.on('error', (error) => {
                    console.warn(`[Grid] Local HTTPS listener error: ${error.message}`);
                });
                const listeningPort = Number(secureServer.address()?.port) || port;
                console.log(`Grid HTTPS running on port ${listeningPort}`);
                console.log(
                    `[Grid] Local HTTPS CA fingerprint: ${localHttpsState.material.caFingerprint}`
                );
                resolve({ server: secureServer, port: listeningPort });
            });
            listenOnFreePort(secureServer, port);
        });

        return trySecurePort(preferred);
    };

    const tryListen = (port) => {
        return new Promise((resolve, reject) => {
            // Large local blob ingests may remain actively streaming for many
            // hours, so an absolute parser deadline would reject valid TiB
            // files. Header parsing remains bounded, and the socket-level
            // inactivity timeout below resets whenever traffic makes progress.
            const server = configureRequestServer(http.createServer({
                requestTimeout: 0,
                headersTimeout: HTTP_HEADERS_TIMEOUT_MS
            }, app));

            server.on('error', (e) => {
                if (e.code === 'EADDRINUSE') {
                    const next = port === 0 ? 0 : port + 1;
                    console.log(`Port ${port} in use, trying ${next}...`);
                    server.close();
                    resolve(tryListen(next));
                } else {
                    reject(e);
                }
            });

            server.once('listening', async () => {
                const listeningPort = Number(server.address()?.port) || port;
                console.log(`Grid Server running on port ${listeningPort}`);
                console.log(`Storage backend: ${DATA_DIR}`);
                try {
                    const secure = await listenLocalHttps(listeningPort);
                    localHttpsState.server = secure?.server || null;
                    localHttpsState.port = secure?.port || null;
                } catch (error) {
                    localHttpsState.error = error;
                    console.warn(`[Grid] Local HTTPS failed to listen: ${error.message}`);
                }
                let resolveCloseCleanup;
                const closeCleanup = new Promise((resolve) => {
                    resolveCloseCleanup = resolve;
                });
                server.once('close', () => {
                    stopP2P();
                    stopReferenceState();
                    flushPartialCheckpoints();
                    void Promise.all([addonHost.close(), stopPublicMesh()]).finally(() => {
                        // Add-ons may own child processes and private state in
                        // the same data directory. Do not release the lock
                        // until their async shutdown is actually complete.
                        releaseDataDirLock();
                        resolveCloseCleanup();
                    });
                });

                // Preserve Node's familiar server.close(callback) surface,
                // but make its callback mean the whole Grid server is closed,
                // including server add-ons and their child processes.
                const closeHttpServer = server.close.bind(server);
                let gracefulClose = null;
                server.close = (callback) => {
                    if (!gracefulClose) {
                        gracefulClose = (async () => {
                            await addonHost.close();
                            await stopPublicMesh();
                            if (localHttpsState.server?.listening) {
                                await new Promise((resolveHttps, rejectHttps) => {
                                    localHttpsState.server.close((error) =>
                                        error ? rejectHttps(error) : resolveHttps());
                                });
                            }
                            await new Promise((resolve, reject) => {
                                closeHttpServer((error) => error ? reject(error) : resolve());
                            });
                            await closeCleanup;
                        })();
                    }
                    if (typeof callback === 'function') {
                        gracefulClose.then(() => callback(), (error) => callback(error));
                    }
                    return server;
                };

                // Start P2P Manager once port is confirmed (unless disabled for tests/tools)
                if (process.env.GRID_DISABLE_P2P === 'true') {
                    console.log('[P2P] Disabled by GRID_DISABLE_P2P');
                } else {
                    import('./p2p.js').then(({ P2PManager }) => {
                        if (shuttingDown) return;
                        p2pManager = new P2PManager(machineId, listeningPort, DATA_DIR);

                        // Verifying a relayed identity proof is asynchronous, so
                        // mesh messages are chained rather than handled as they
                        // arrive. Letting them overlap would allow a peer-left
                        // to be applied before the peer-joined it retracts,
                        // stranding a ghost peer in the roster forever.
                        let meshChain = Promise.resolve();
                        p2pManager.on('message', (msg, info) => {
                            meshChain = meshChain
                                .then(() => handleMeshMessage(msg, info))
                                .catch((error) => console.error('[P2P] Error handling mesh message:', error));
                        });

                        const handleMeshMessage = async (msg, info) => {
                            // Targeted messages: deliver to the local client only.
                            // The public-key fallback survives a renderer reconnect
                            // between roster discovery and delivery.
                            if ((msg.type === 'direct-message' || msg.type === 'ping')
                                && (msg.targetId || msg.targetPublicKey)) {
                                const sender = typeof msg.from === 'string'
                                    ? remotePeers.get(msg.from)
                                    : null;
                                // The link that owns the sender's roster route
                                // is the only link allowed to speak as it.
                                if (!sender || sender.via !== info?.peerId) return;
                                if (msg.fromPublicKey
                                    && msg.fromPublicKey !== sender.payload.publicKey) return;
                                const target = findLocalTarget(msg.targetId, msg.targetPublicKey);
                                if (target && sharesLink(target, info?.peerId)) {
                                    target.ws.send(JSON.stringify(msg.type === 'ping'
                                        ? {
                                            type: 'ping',
                                            from: sender.payload.id,
                                            fromName: sender.payload.name,
                                            fromPublicKey: sender.payload.publicKey
                                        }
                                        : {
                                            type: 'direct-message',
                                            from: sender.payload.id,
                                            data: msg.data
                                        }));
                                }
                                return;
                            }

                            // Track cross-server rosters for the welcome peer list.
                            if (msg.type === 'peer-joined' && msg.payload?.id) {
                                // An echoed announcement of one of our own clients
                                // must not enter the remote roster.
                                const isLocal = Array.from(clients.values()).some(c => c.id === msg.payload.id);
                                if (isLocal) return;

                                // A relayed proof is a bearer credential: it is
                                // not bound to the link that carried it, so a
                                // mesh participant replaying a captured one
                                // could otherwise re-announce a peer id it does
                                // not own and take over its route. A live entry
                                // is therefore only updated by the link that
                                // owns it. When that link dies, peer-disconnected
                                // drops its entries, and the id is free again.
                                const held = remotePeers.get(msg.payload.id);
                                if (held && held.via !== info?.peerId) return;

                                // Everything in this payload is a claim by
                                // whoever sent it; the mesh is open to any LAN
                                // host. Recompute the one field that grants
                                // routing power, then drop the proof so it is
                                // neither stored nor forwarded any further.
                                const { proof, ...rawPayload } = msg.payload;
                                const payload = normalizeMeshRosterPayload(rawPayload);
                                if (!payload) return;
                                payload.publicKeyVerified = await verifyRelayedProof(
                                    proof,
                                    payload.publicKey,
                                    {
                                        expectedServerKey: info?.publicTransport === true
                                            ? info?.serverPublicKey
                                            : null,
                                        claimedProfile: payload
                                    }
                                );
                                // A public server is authenticated, so a user it
                                // routes must present a fresh profile proof bound
                                // to that exact server identity. Otherwise a peer
                                // could replay a captured proof through itself.
                                if (info?.publicTransport === true && !payload.publicKeyVerified) return;
                                if (!held) {
                                    const count = remotePeerCounts.get(info?.peerId) ?? 0;
                                    if (count >= MAX_REMOTE_ROSTER_PER_LINK) return;
                                    remotePeerCounts.set(info?.peerId, count + 1);
                                }
                                payload.linkId = info?.peerId;
                                msg.payload = payload;

                                remotePeers.set(payload.id, {
                                    payload,
                                    via: info?.peerId,
                                    seenAt: Date.now()
                                });
                            } else if (msg.type === 'peer-left' && msg.payload?.id) {
                                const held = remotePeers.get(msg.payload.id);
                                if (!held || held.via !== info?.peerId) return;
                                remotePeers.delete(msg.payload.id);
                                remotePeerCounts.set(
                                    held.via,
                                    Math.max(0, (remotePeerCounts.get(held.via) ?? 1) - 1)
                                );
                                msg.payload = { id: msg.payload.id };
                            }

                            if (msg.type === 'broadcast') {
                                const sender = typeof msg.from === 'string'
                                    ? remotePeers.get(msg.from)
                                    : null;
                                if (!sender || sender.via !== info?.peerId) return;
                                msg.from = sender.payload.id;
                            }

                            // Only frame types a Grid server legitimately puts
                            // on the mesh reach local renderers. Without this
                            // allow-list, ANY type a peer invents is fanned
                            // out verbatim — and a renderer acts on some of
                            // them. `identify-challenge` is the sharp example:
                            // a client receiving one re-signs against the
                            // attacker's challenge, and the server then drops
                            // that client's verified status and re-announces
                            // the downgrade to the whole mesh. One frame
                            // would strip key verification from every local
                            // user.
                            //
                            // The legitimate set is exactly these three:
                            // targeted `direct-message`/`ping` return earlier,
                            // and every server-originated mesh frame is a
                            // peer-joined, a peer-left, or a broadcast.
                            if (!MESH_FANOUT_TYPES.has(msg.type)) return;

                            // Broadcast to LOCAL clients only
                            connectionBroadcast(msg, null, true, null, info?.peerId);
                        };

                        p2pManager.on('peer-disconnected', ({ peerId }) => {
                            // The mesh link died without peer-left messages for the
                            // users behind it — synthesize them so local clients
                            // don't keep ghost peers, and the roster stays clean.
                            for (const [id, entry] of remotePeers) {
                                if (entry.via !== peerId) continue;
                                remotePeers.delete(id);
                                remotePeerCounts.set(
                                    peerId,
                                    Math.max(0, (remotePeerCounts.get(peerId) ?? 1) - 1)
                                );
                                connectionBroadcast({
                                    type: 'peer-left',
                                    payload: { id }
                                }, null, true, null, peerId);
                            }
                            remotePeerCounts.delete(peerId);
                            for (const client of clients.values()) {
                                if (client.links.delete(peerId)) client.ws.send(JSON.stringify({ type: 'link-ended', peerId }));
                            }
                        });

                        p2pManager.on('peer-connected', () => {
                            // A new server joined the mesh: announce our local
                            // clients so its users see peers that connected
                            // before the mesh link existed.
                            Array.from(clients.values())
                                .filter(c => c.user).forEach(announce);
                        });

                        p2pManager.start().catch((error) => {
                            console.error('[P2P] Failed to initialize:', error);
                            stopP2P();
                        });

                        // The public mesh needs both the identity service and
                        // the peer table; it stays dormant unless configured.
                        if (serverIdentity) void ensurePublicMesh();
                        if (shuttingDown) stopP2P();
                    }).catch((error) => {
                        console.error('[P2P] Failed to start:', error);
                    });
                }

                // wss and the p2p manager are exposed so embedders/tests can
                // reach sockets that outlive server.close() (upgraded
                // connections detach from the http server's tracking).
                resolve({
                    server,
                    port: listeningPort,
                    httpsServer: localHttpsState.server,
                    httpsPort: localHttpsState.port,
                    httpsCaFingerprint: localHttpsState.material?.caFingerprint || null,
                    wss,
                    getP2P: () => p2pManager,
                    getServerIdentity: () => serverIdentity,
                    getPublicMesh: () => publicMesh,
                    addonHost,
                    createFileReferenceToken,
                    startMissingFileSearch,
                    startKnownLocationMissingFileSearch,
                    cancelMissingFileSearch,
                    updateService,
                    coreImageService
                });
            });
            listenOnFreePort(server, port);
        });
    };

    wss.on('connection', (ws) => {
        const clientId = Date.now().toString(36) + Math.random().toString(36).substr(2);

        ws.isAlive = true;
        ws.on('pong', () => { ws.isAlive = true; });
        ws.on('error', (error) => {
            console.warn(`[WebSocket] Client ${clientId} error:`, error.message);
        });

        // Handling one frame is asynchronous (identify awaits signature
        // verification), so frames must be chained rather than run as they
        // arrive. Without this, the frame behind `identify` starts while
        // identify is still awaiting, sees no entry in `clients` yet, and is
        // closed out as a pre-identify message.
        let messageChain = Promise.resolve();
        ws.on('message', (data) => {
            const serverReceivedAt = Date.now();
            messageChain = messageChain
                .then(() => handleClientMessage(data, serverReceivedAt))
                .catch((error) => console.error('Failed to handle message:', error));
        });

        const handleClientMessage = async (data, serverReceivedAt) => {
            try {
                const msg = JSON.parse(data);
                if (profileAdministration.denied(clients.get(ws)?.user?.publicKey)) { ws.close(1008, 'Profile disabled'); return; }

                if (!clients.has(ws) && msg.type !== 'identify') {
                    console.warn(`[WebSocket] Client ${clientId} sent '${msg.type}' before identifying`);
                    ws.close(1008, 'Identify before sending messages');
                    return;
                }

                if (msg.type === 'identify') {
                    if (!msg.payload || typeof msg.payload !== 'object' || Array.isArray(msg.payload)) {
                        ws.close(1008, 'Invalid identify payload');
                        return;
                    }
                    const publicKeyVerified = await verifyIdentifyProof(
                        msg.proof,
                        ws.identifyChallenge,
                        msg.payload,
                        serverIdentity?.publicKeyHex ?? null
                    );
                    const user = { ...msg.payload };
                    delete user.publicKeyVerified;
                    if (profileAdministration.denied(user.publicKey)) {
                        ws.send(JSON.stringify({ type: 'profile-access-denied' }));
                        ws.close(1008, 'Profile disabled by the server administrator');
                        return;
                    }

                    // A client that is already identified is re-proving, not
                    // joining. Mesh announcements carry the stored proof, and a
                    // relayed proof expires — so without this, any session
                    // older than RELAYED_PROOF_MAX_AGE_MS would be announced to
                    // a newly joined server with a proof that server rejects,
                    // silently dropping a legitimate peer to unverified and
                    // disabling its key-addressed routing. Refresh quietly: no
                    // second welcome, no local re-announce, but do re-announce
                    // to the mesh so the fresh proof propagates.
                    const identified = clients.get(ws);
                    if (identified) {
                        identified.user = user;
                        identified.publicKeyVerified = publicKeyVerified;
                        identified.identifyProof = publicKeyVerified ? msg.proof : null;
                        announce(identified);
                        return;
                    }

                    // Use discoverable from payload if provided, default to true
                    const clientDiscoverable = user.discoverable !== undefined
                        ? user.discoverable
                        : true;

                    clients.set(ws, {
                        id: clientId,
                        user,
                        publicKeyVerified,
                        // Kept so other servers can check this identity for
                        // themselves rather than believing our claim about it.
                        identifyProof: publicKeyVerified ? msg.proof : null,
                        discoverable: clientDiscoverable,
                        links: new Set(),
                        ws
                    });

                    // Get peer list (only discoverable peers)
                    // If client is not discoverable, they get an empty peer list (stealth mode)
                    let peerList = [];
                    if (clientDiscoverable !== false) {
                        peerList = Array.from(clients.values())
                            .filter(c => c.ws !== ws && c.discoverable !== false)
                            .map(describeClient);

                        // Include users connected to other servers on the mesh.
                        peerList = peerList.concat(Array.from(remotePeers.values()).filter(e => !publicLink(e.via)).map(e => e.payload));
                    }

                    ws.send(JSON.stringify({
                        type: 'welcome',
                        payload: {
                            id: clientId,
                            peers: peerList
                        }
                    }));

                    // Broadcast to others that a new peer joined (only if discoverable)
                    const client = clients.get(ws);
                    if (client.discoverable !== false) {
                        // Server-assigned id must win over any id in the client's
                        // identify payload, so peer ids match message 'from' fields.
                        connectionBroadcast({
                            type: 'peer-joined',
                            payload: describeClient(client)
                        }, ws, false, {
                            type: 'peer-joined',
                            payload: describeClientForMesh(client)
                        });
                    }
                } else if (msg.type === 'join-link') {
                    const client = clients.get(ws);
                    const link = msg.peerId;
                    if (!client || typeof link !== 'string' || !p2pManager?.peers?.has(link)) return;
                    if (msg.join === true) client.links.add(link);
                    else client.links.delete(link);
                    const active = sharesLink(client, link);
                    p2pManager.sendToPeer(link, active
                        ? { type: 'peer-joined', payload: describeClientForMesh(client) }
                        : { type: 'peer-left', payload: { id: client.id } });
                    for (const remote of remotePeers.values()) {
                        if (remote.via !== link) continue;
                        ws.send(JSON.stringify(active
                            ? { type: 'peer-joined', payload: remote.payload }
                            : { type: 'peer-left', payload: { id: remote.payload.id } }));
                    }
                } else if (msg.type === 'visibility') {
                    // Handle discoverability toggle
                    const client = clients.get(ws);
                    if (client) {
                        const wasDiscoverable = client.discoverable;
                        client.discoverable = msg.payload.discoverable === true;
                        for (const remote of remotePeers.values()) {
                            if (publicLink(remote.via) || client.links.has(remote.via)) continue;
                            ws.send(JSON.stringify(client.discoverable
                                ? { type: 'peer-joined', payload: remote.payload }
                                : { type: 'peer-left', payload: { id: remote.payload.id } }));
                        }
                        console.log(`Client ${clientId} discoverability: ${client.discoverable}`);

                        if (wasDiscoverable && !client.discoverable) {
                            // Going invisible - notify others that we "left"
                            connectionBroadcast({
                                type: 'peer-left',
                                payload: { id: client.id }
                            }, ws, false);

                            // Also send peer-left for all current peers to this client
                            // so they don't see anyone (stealth mode)
                            Array.from(clients.values())
                                .filter(c => c.ws !== ws)
                                .forEach(c => {
                                    ws.send(JSON.stringify({
                                        type: 'peer-left',
                                        payload: { id: c.id }
                                    }));
                                });
                        } else if (client.discoverable) {
                            // Becoming visible OR staying visible - refresh peer list
                            // This handles both invisible→visible AND visible→visible (refresh)
                            if (!wasDiscoverable) {
                                // Becoming visible - notify others that we "joined"
                                console.log(`[Server] ${clientId} becoming visible, broadcasting peer-joined to others`);
                                connectionBroadcast({
                                    type: 'peer-joined',
                                    payload: describeClient(client)
                                }, ws, false, {
                                    type: 'peer-joined',
                                    payload: describeClientForMesh(client)
                                });
                            }

                            // Always send current discoverable peers to this client (refresh)
                            console.log(`[Server] Sending ${Array.from(clients.values()).filter(c => c.ws !== ws && c.discoverable !== false).length} peers to ${clientId}`);
                            Array.from(clients.values())
                                .filter(c => c.ws !== ws && c.discoverable !== false)
                                .forEach(c => {
                                    ws.send(JSON.stringify({
                                        type: 'peer-joined',
                                        payload: describeClient(c)
                                    }));
                                });
                        }
                    }
                } else if (msg.type === 'ping') {
                    if (msg.targetId || msg.targetPublicKey) {
                        const target = findLocalTarget(msg.targetId, msg.targetPublicKey);
                        const sender = clients.get(ws);
                        if (target) {
                            target.ws.send(JSON.stringify({
                                type: 'ping',
                                from: clientId,
                                fromName: sender?.user?.name || null,
                                fromPublicKey: sender?.user?.publicKey || null
                            }));
                        } else if (p2pManager) {
                            const remote = findRemoteTarget(msg.targetId, msg.targetPublicKey);
                            const meshMessage = {
                                type: 'ping',
                                targetId: remote?.payload?.id || msg.targetId,
                                targetPublicKey: msg.targetPublicKey || remote?.payload?.publicKey || null,
                                from: clientId,
                                fromName: sender?.user?.name || null,
                                fromPublicKey: sender?.user?.publicKey || null
                            };
                            if (remote?.via && !sharesLink(sender, remote.via)) return;
                            const routed = !!remote?.via
                                && p2pManager.sendToPeer(remote.via, meshMessage);
                            if (!routed) p2pManager.broadcastToMesh(meshMessage, id => sharesLink(sender, id));
                        }
                    }
                } else if (msg.type === 'latency-ping') {
                    const serverSentAt = Date.now();
                    ws.send(JSON.stringify({
                        type: 'latency-pong',
                        id: msg.id,
                        sentAt: msg.sentAt || serverReceivedAt,
                        clockId,
                        serverReceivedAt,
                        serverSentAt
                    }));
                } else if (msg.type === 'direct-message') {
                    // Send message to specific peer
                    if (msg.targetId || msg.targetPublicKey) {
                        const target = findLocalTarget(msg.targetId, msg.targetPublicKey);
                        if (target) {
                            target.ws.send(JSON.stringify({
                                type: 'direct-message',
                                from: clientId,
                                data: msg.data
                            }));
                        } else if (p2pManager) {
                            // Target is not local. Prefer the server link that
                            // announced this peer; flooding is only a fallback
                            // for an incomplete/stale roster route.
                            const remote = findRemoteTarget(msg.targetId, msg.targetPublicKey);
                            const meshMessage = {
                                type: 'direct-message',
                                targetId: remote?.payload?.id || msg.targetId,
                                targetPublicKey: msg.targetPublicKey || remote?.payload?.publicKey || null,
                                from: clientId,
                                data: msg.data
                            };
                            const route = remote?.via;
                            const directType = msg.data?.type || msg.data?.data?.type || '';
                            const isFileTransfer = typeof directType === 'string' &&
                                directType.startsWith('file-fetch-');
                            if (route && !sharesLink(clients.get(ws), route)) return;
                            const routed = !!route && p2pManager.sendToPeer(route, meshMessage);
                            if (!routed) {
                                if (isFileTransfer || directType === 'presence') {
                                    console.warn(`[P2P] Dropping unroutable ${directType}; file payloads are never mesh-flooded`);
                                } else {
                                    p2pManager.broadcastToMesh(meshMessage, id => sharesLink(clients.get(ws), id));
                                }
                            }
                        }
                    }
                } else if (msg.type === 'broadcast') {
                    // Send message to all peers (except blocked ones and non-discoverable)
                    const senderClient = clients.get(ws);
                    const senderId = senderClient?.id || clientId;

                    if (senderClient?.discoverable) wss.clients.forEach((client) => {
                        if (client !== ws && client.readyState === 1 && !client.isP2P) {
                            const clientData = clients.get(client);
                            // Don't send to non-discoverable clients (stealth mode)
                            if (clientData?.discoverable === false) {
                                console.log(`[Broadcast] Skipping non-discoverable client ${clientData?.id}`);
                                return;
                            }
                            // Check if sender is blocked by recipient
                            if (clientData?.blockedPeers?.has(senderId)) {
                                console.log(`[Broadcast] Skipping blocked sender ${senderId} for client ${clientData?.id}`);
                                return; // Don't send to clients who blocked this sender
                            }
                            client.send(JSON.stringify({
                                type: 'broadcast',
                                from: senderId,
                                data: msg.data
                            }));
                        }
                    });

                    // Also broadcast to mesh
                    if (p2pManager) {
                        p2pManager.broadcastToMesh({
                            type: 'broadcast',
                            from: senderId,
                            data: msg.data
                        }, id => sharesLink(senderClient, id));
                    }
                } else if (msg.type === 'reconnect-peer') {
                    const client = clients.get(ws);
                    if (!client || typeof msg.requestId !== 'string' || msg.requestId.length > 80) return;
                    // Refresh one peer from the current roster. A reconnect
                    // neither changes discoverability nor revives departed or
                    // hidden people, and key fallback requires verified identity.
                    let peer = null;
                    if (client.discoverable !== false && isPublicKeyHex(msg.targetPublicKey)) {
                        const local = findLocalTarget(null, msg.targetPublicKey);
                        if (local && local.ws !== ws && local.discoverable !== false) peer = describeClient(local);
                        if (!peer) {
                            const remote = findRemoteTarget(null, msg.targetPublicKey);
                            if (remote && sharesLink(client, remote.via)) peer = remote.payload;
                        }
                    }
                    ws.send(JSON.stringify({ type: 'peer-reconnect-result', payload: { requestId: msg.requestId, peer } }));
                } else if (msg.type === 'disconnect-peer') {
                    // Client wants to hide a specific peer from their view
                    // NOTE: This is NOT blocking - just removes them from this client's view
                    // Permanent blocking is handled client-side with persistence
                    const client = clients.get(ws);
                    if (client && msg.targetId) {
                        // Send peer-left to this client only (hides the peer)
                        ws.send(JSON.stringify({
                            type: 'peer-left',
                            payload: { id: msg.targetId }
                        }));
                        console.log(`Client ${clientId} disconnected from peer ${msg.targetId}`);
                    }
                }
            } catch (e) {
                // A malformed frame is still a pre-identification message.
                // Do not leave anonymous sockets alive simply because JSON
                // parsing (or shape access) failed before the type check.
                if (!clients.has(ws)) {
                    ws.close(1008, 'Identify before sending messages');
                    return;
                }
                console.error('Failed to parse message:', e);
            }
        };

        ws.on('close', () => {
            const client = clients.get(ws);
            if (client) {
                clients.delete(ws);
                // Only broadcast peer-left if they were discoverable
                if (client.discoverable || client.links.size) {
                    connectionBroadcast({
                        type: 'peer-left',
                        payload: { id: client.id }
                    }, null, false);
                }
            }
        });

        ws.identifyChallenge = crypto.randomBytes(IDENTIFY_CHALLENGE_BYTES).toString('hex');
        ws.send(JSON.stringify({
            type: 'identify-challenge',
            payload: {
                challenge: ws.identifyChallenge,
                serverPublicKey: serverIdentity?.publicKeyHex ?? null
            }
        }));
    });

    const interval = setInterval(() => {
        wss.clients.forEach((ws) => {
            if (ws.isAlive === false) return ws.terminate();
            ws.isAlive = false;
            ws.ping();
        });
    }, 30000);

    wss.on('close', () => {
        clearInterval(interval);
        stopP2P();
    });




    // Wrap broadcast to handle mesh syncing more intentionally
    const connectionBroadcast = (msg, sourceWs = null, fromMesh = false, meshMsg = null, link = null) => {
        const data = JSON.stringify(msg);

        // 1. Send to local clients (respecting discoverable status)
        wss.clients.forEach((client) => {
            if (client !== sourceWs && client.readyState === 1 && !client.isP2P) {
                const clientData = clients.get(client);
                // Skip sockets that haven't identified yet — their roster
                // arrives with the welcome message; sending events before it
                // duplicates peers. Also skip non-discoverable clients.
                if (!clientData || (link ? !sharesLink(clientData, link) : !clientData.discoverable)) {
                    return;
                }
                client.send(data);
            }
        });

        // 2. Send to Mesh (if not already from mesh). Roster announcements send
        // a different body here — one carrying the identity proof that local
        // clients neither need nor should be handed.
        if (p2pManager && !fromMesh) {
            const sender = clients.get(sourceWs);
            p2pManager.broadcastToMesh(meshMsg || msg, id => msg.type === 'peer-left'
                ? !sender?.links.has(id) : sharesLink(sender, id));
        }
    };

    // Replace the old broadcast function with this new logic reference (or update calls)
    // For minimal diff, let's just use a new name and update calls.
    const broadcast = (msg, sourceWs) => connectionBroadcast(msg, sourceWs, false);

    return tryListen(preferredPort).catch(async (error) => {
        // A failed bind happens after add-on discovery and after the Grid WSS
        // heartbeat has been created. Tear both down here so callers can
        // retry cleanly without leaking child processes, intervals, or the
        // data-directory lock.
        clearInterval(interval);
        stopP2P();
        stopReferenceState();
        flushPartialCheckpoints();
        for (const socket of wss.clients) {
            try { socket.terminate(); } catch {}
        }
        await addonHost.close();
        releaseDataDirLock();
        throw error;
    });
}

// Auto-start if run directly
if (process.argv[1] === fileURLToPath(import.meta.url)) {
    Promise.resolve().then(() => startServer(312)).then(({ port }) => {
        console.log(`Server started successfully on port ${port}`);
    }).catch(err => {
        console.error('Failed to start server:', err);
        process.exitCode = 1;
    });
}
