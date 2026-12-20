// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { privacy, sharedProfile } from '../users/Privacy.js';
import { isStandaloneRuntime, resolveServerEndpoint } from '../../../core/serverEndpoint.js';
import { NetworkPanel } from '../ui/NetworkPanel.js';
import { MAX_SAVED_SERVERS, normalizeSavedServer, readSavedServers } from './SavedServers.js';
import {
    TRUST_STATES,
    evaluateServerTrust,
    findServerPin,
    isAutomaticTrustState,
    isHardStopTrustState
} from './PublicServerTrust.js';

// An ownership claim has a bounded validity, so a server this profile owns
// would silently stop being friend-verified the day its claim lapsed — every
// friend would start seeing an unrecognized-server fingerprint prompt for a
// server that never changed. The owner re-signs on unlock while there is
// still comfortable margin, which is the only moment the signing key is
// reliably available.
const CLAIM_REFRESH_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

const IDENTIFY_FALLBACK_MS = 750;
// Servers relay this connection's identity proof to the rest of the mesh, and
// a relayed proof expires. Re-sign well inside that window so a long-lived
// session is never announced to a newly joined server with a proof it rejects.
const IDENTIFY_REFRESH_MS = 2 * 60_000;
// Frames other modules hand us before identify completes are held, not sent.
// The window is one challenge round-trip over loopback, so this only has to
// absorb a burst — past it, dropping beats growing without bound.
const PENDING_SEND_CAP = 256;

export const NETWORK_CLOCK_LIMITS = Object.freeze({
    maxSamples: 20,
    maxRoundTripMs: 10_000,
    maxAbsOffsetMs: 5 * 60_000,
    maxClockIdLength: 128,
    maxSampleAgeMs: 20_000
});

// Diagnostics retention. The latency history feeds the diagnostics sparkline
// (one point per probe, so ~15 minutes at the 5s probe cadence), and the
// traffic table is capped so a peer cannot grow it with invented message
// types — everything past the cap folds into a single 'other' row.
export const DIAGNOSTICS_LIMITS = Object.freeze({
    latencyHistory: 180,
    log: 200,
    trafficTypes: 48,
    trafficTypeLength: 48,
    // Above this many code units a payload is assumed ASCII (world snapshots
    // and base64 blobs are), so its length is the byte count. Scanning
    // multi-megabyte strings per message just to count bytes is not worth it.
    exactSizeScan: 65_536
});

function monotonicNow() {
    const value = globalThis.performance?.now?.();
    return Number.isFinite(value) ? value : Date.now();
}

function normalizeClockId(value) {
    if (typeof value !== 'string') return null;
    const id = value.trim();
    return id && id.length <= NETWORK_CLOCK_LIMITS.maxClockIdLength
        && /^[A-Za-z0-9._:-]+$/.test(id)
        ? id
        : null;
}

function normalizeIdentifyChallenge(value) {
    return typeof value === 'string'
        && value.length === 64
        && /^[0-9a-f]+$/i.test(value)
        ? value
        : null;
}

/**
 * Calculate one NTP-style server-clock sample. Timestamps are milliseconds:
 * t0/t3 use the client's clock and t1/t2 use the server's clock.
 * Invalid or implausible wire timestamps are rejected instead of moving the
 * shared playback clock by an unbounded amount.
 */
export function computeNetworkClockSample({
    clientSentAt,
    serverReceivedAt,
    serverSentAt,
    clientReceivedAt
}, limits = NETWORK_CLOCK_LIMITS) {
    const timestamps = [clientSentAt, serverReceivedAt, serverSentAt, clientReceivedAt];
    if (!timestamps.every(Number.isFinite)) return null;
    if (clientReceivedAt < clientSentAt || serverSentAt < serverReceivedAt) return null;

    const roundTripMs = clientReceivedAt - clientSentAt;
    const serverProcessingMs = serverSentAt - serverReceivedAt;
    const rttMs = roundTripMs - serverProcessingMs;
    const offsetMs = (
        (serverReceivedAt - clientSentAt) +
        (serverSentAt - clientReceivedAt)
    ) / 2;
    const maxRoundTripMs = Number.isFinite(limits?.maxRoundTripMs)
        ? Math.max(0, limits.maxRoundTripMs)
        : NETWORK_CLOCK_LIMITS.maxRoundTripMs;
    const maxAbsOffsetMs = Number.isFinite(limits?.maxAbsOffsetMs)
        ? Math.max(0, limits.maxAbsOffsetMs)
        : NETWORK_CLOCK_LIMITS.maxAbsOffsetMs;

    if (!Number.isFinite(rttMs) || rttMs < 0 || roundTripMs > maxRoundTripMs) return null;
    if (!Number.isFinite(offsetMs) || Math.abs(offsetMs) > maxAbsOffsetMs) return null;

    return { offsetMs, rttMs, roundTripMs, serverProcessingMs };
}

/**
 * UTF-8 size of an outgoing/incoming frame, used only for the traffic
 * counters. Long payloads short-circuit to their code-unit length (see
 * DIAGNOSTICS_LIMITS.exactSizeScan).
 */
export function measurePayloadBytes(text) {
    if (typeof text !== 'string') {
        return Number.isFinite(text?.byteLength) ? text.byteLength : 0;
    }
    if (text.length > DIAGNOSTICS_LIMITS.exactSizeScan) return text.length;

    let bytes = 0;
    for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        if (code < 0x80) bytes += 1;
        else if (code < 0x800) bytes += 2;
        else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
            // Surrogate pair: one 4-byte code point, two code units.
            bytes += 4;
            i += 1;
        } else bytes += 3;
    }
    return bytes;
}

/** Order-independent summary of a latency sample set (milliseconds). */
export function summarizeLatencySamples(samples = []) {
    const values = [];
    for (const sample of samples) {
        const value = Number.isFinite(sample) ? sample : sample?.ms;
        if (Number.isFinite(value)) values.push(value);
    }
    if (!values.length) {
        return { count: 0, min: null, max: null, avg: null, median: null, p95: null };
    }

    values.sort((a, b) => a - b);
    const quantile = (q) => values[
        Math.min(values.length - 1, Math.max(0, Math.ceil(q * values.length) - 1))
    ];
    const total = values.reduce((sum, value) => sum + value, 0);

    return {
        count: values.length,
        min: values[0],
        max: values[values.length - 1],
        avg: Math.round(total / values.length),
        median: quantile(0.5),
        p95: quantile(0.95)
    };
}

/** Human label for a WebSocket readyState (null when there is no socket). */
export function describeReadyState(state) {
    switch (state) {
        case 0: return 'Connecting';
        case 1: return 'Open';
        case 2: return 'Closing';
        case 3: return 'Closed';
        default: return 'No socket';
    }
}

function createTrafficCounters(now = Date.now()) {
    return {
        since: now,
        sent: { messages: 0, bytes: 0, types: new Map() },
        received: { messages: 0, bytes: 0, types: new Map() }
    };
}

export class NetworkManager {
    // Live module lookups (never cached): hot-swapped modules are always current.
    get ui() { return this.grid.modules.get('core.ui'); }
    get users() { return this.grid.modules.get('core.users'); }
    get crypto() { return this.grid.modules.get('core.crypto'); }

    constructor(grid) {
        this.grid = grid;
        this.panelUI = null; // NetworkPanel (ui/NetworkPanel.js) — all DOM lives there

        this.ws = null;
        this.clientId = null;
        this.peers = []; // Array of { id, name, status, publicKey, etc }
        this.recentConnections = []; // Array of past peers { name, publicKey, lastSeen, ... }
        this.disconnectedPeers = new Set();
        this._peerReconnects = new Map();
        this._peerReconnectSequence = 0;
        // Public Grid servers this profile has explicitly trusted, keyed by
        // the server's identity key rather than its address: a server that
        // moves, changes DNS name, or sits behind a new proxy is still the
        // same server, and an address that changes hands is not.
        this.trustedServers = [];
        this.savedServers = readSavedServers(this.grid.storage?.get?.('savedServers'));
        this.serverConnections = [];
        this.serverConnectionsError = null;
        this._connectionsController = null;
        this._lastConnectionsCheckAt = 0;
        this._connectionsRevision = 0;
        this.blockedPeers = new Set(); // Set of peer IDs we've disconnected from
        this.discoverable = false;
        this.blockedRoutes = new Map();
        this.joinedLinks = new Set(); // Explicit links for this socket only
        // Set when the stored preference could not be read, so this session is
        // hidden because Grid does not know rather than because it was asked.
        this.discoverabilityUnavailable = false;
        this.verifiedPeers = new Map(); // peerId -> publicKey (cached verified keys)
        this.rateLimits = new Map(); // key -> timestamps[]
        this.notificationCooldowns = new Map(); // key -> timestamp

        // Event listeners for network events
        this.eventListeners = new Map(); // event -> Set<callback>
        // Preserve WebSocket wire order across async work such as signature
        // verification; later entity deltas must not overtake an earlier
        // signed full-world replacement.
        this._messageQueue = Promise.resolve();
        this._acceptingMessages = true;

        // Connection health and metrics
        this.connectionStatus = 'disconnected';
        this.connectionHealth = 'good';
        this.metrics = {
            latencyMs: null,
            jitterMs: 0,
            packetLoss: 0,
            reconnectAttempts: 0,
            lastDisconnect: null,
            lastError: null
        };
        this.latencySamples = [];
        this.inflightPings = new Map();
        this.totalPings = 0;
        this.lostPings = 0;
        this.pingInterval = null;
        this.pingFrequencyMs = 5000;
        this.pingTimeoutMs = 4000;
        this.clockSamples = [];
        this.clockOffsetMs = 0;
        this.clockRttMs = null;
        this.clockLastSampleAt = null;
        this.clockLastSampleMonotonicAt = null;
        this.clockId = null;

        // Reconnect/backoff
        this.reconnectTimer = null;
        this.reconnectDelay = 2000;
        this.maxReconnectDelay = 30000;
        this.nextReconnectAt = null;
        this._identifyFallbackTimer = null;
        this._identifyRefreshTimer = null;
        // The server drops any socket that speaks before it identifies, and
        // identify now waits for the server's challenge. Frames other modules
        // hand us in that window wait here instead of killing the connection.
        this._identifySent = false;
        this._pendingSends = [];

        // Diagnostics
        this.diagnosticsLog = [];
        this.peerQuality = new Map(); // peerId -> { quality, metrics }
        this.connectionEndpoint = null;
        this.connectedAt = null; // Start of the CURRENT socket session, if open
        this.sessionCount = 0; // Sockets opened since this manager was created
        this.lanDiscovery = null;
        this._lastLanCheckAt = 0;
        this._lanCheckController = null;
        this.latencyHistory = []; // { at, ms } — ms is null for a lost probe
        this.traffic = createTrafficCounters();

    }

    async init() {

        // Load saved discoverable preference BEFORE connecting
        const savedDiscoverable = await this._loadDiscoverableSetting();
        if (savedDiscoverable !== null) {
            this.discoverable = savedDiscoverable === true;
        }

        // Load recent connections
        await this._loadRecentConnections();

        // Load trusted public servers
        await this._loadTrustedServers();

        // Public server trust is machine-wide because the link and inbound
        // listener are machine-wide. Profile blocks still govern this
        // profile's outbound decision; they do not overwrite global listener
        // policy when another local profile loads.

        // Re-sign this profile's own server claim if it is near expiry.
        void this.refreshOwnedServerClaim();

        // Load blocked peers
        await this._loadBlockedPeers();

        // A standalone page has no Grid server to dial: opening the socket
        // would only feed the reconnect loop forever. The panel still opens
        // so the state is explained rather than looking broken.
        if (isStandaloneRuntime()) {
            this._setStatus('standalone', { skipHealth: true });
        } else {
            this._connect();
        }
        this.panelUI = new NetworkPanel(this);
        this.panelUI.init();
        if (!isStandaloneRuntime()) void this._refreshLanDiscovery();
        this._wireVoiceQuality();
        if (this.discoverabilityUnavailable) {
            this.ui?.api?.showNotification?.(
                'Saved settings did not load, so this session is hidden. Turn Discoverable back on in the Network panel (N).',
                6000
            );
        }

        // Expose helper for other modules
        this.sendToPublicKey = this.sendToPublicKey.bind(this);
    }


    _connect() {
        if (this._profileAccessDenied || this._destroyed) return;
        this.connectionEndpoint = this._resolveServerEndpoint();
        this._setStatus(this.reconnectAttempts > 0 ? 'reconnecting' : 'connecting');
        this.ws = new WebSocket(this.connectionEndpoint.url);

        console.log(`[Network] Connecting to ${this.connectionEndpoint.url}`);

        this.ws.onopen = () => {
            console.log('Connected to Grid Network');
            this.connectedAt = Date.now();
            this.sessionCount += 1;
            this._identifySent = false;
            this.challenge = null;
            this.blockedRoutes.clear();
            this.joinedLinks.clear();
            this._pendingSends = [];
            clearTimeout(this._identifyFallbackTimer);
            // Current servers immediately issue a nonce so this connection can
            // prove possession of its profile key. Keep a short unsigned
            // fallback for compatibility with older Grid servers — and for a
            // signer that never settles, which would otherwise leave this
            // socket silent until the server's liveness sweep killed it.
            this._identifyFallbackTimer = setTimeout(() => {
                this._identifyFallbackTimer = null;
                this._identify().catch((error) => {
                    console.warn('[Network] Could not identify with server:', error);
                });
            }, IDENTIFY_FALLBACK_MS);
            this._setStatus('connected');
            this._resetReconnectState();
            // Latency probes are ordinary frames, so they cannot precede
            // identify. Sampling starts from _identify once it is on the wire;
            // starting it here sent the server a pre-identify frame and got
            // every renderer socket closed with 1008 on open.
            this._logDiagnostic('connected', {
                message: `Connection established to ${this.connectionEndpoint?.url || 'server'}`
            });
        };

        this.ws.onmessage = (event) => {
            if (!this._acceptingMessages) return;
            const receivedAt = Date.now();
            const size = measurePayloadBytes(event.data);
            let msg;
            try {
                msg = JSON.parse(event.data);
            } catch (err) {
                this._recordTraffic('received', 'unparsed', size);
                console.error('Network error:', err);
                return;
            }
            this._recordTraffic('received', msg?.type, size);

            this._messageQueue = this._messageQueue
                .then(() => this._handleMessage(msg, receivedAt))
                .catch((err) => console.error('Network error:', err));
        };

        this.ws.onclose = (event) => {
            console.log('Disconnected from Grid Network');
            clearTimeout(this._identifyFallbackTimer);
            this._identifyFallbackTimer = null;
            clearTimeout(this._identifyRefreshTimer);
            this._identifyRefreshTimer = null;
            this._identifySent = false;
            this._pendingSends = [];
            this.connectedAt = null;
            this.peers = [];
            this._updateRemoteUsers();
            this._renderPeerList();
            this._stopLatencySampling();
            this._resetNetworkClock();
            this._setStatus('disconnected');
            this.metrics.lastDisconnect = Date.now();
            this._logDiagnostic('disconnected', { code: event?.code, reason: event?.reason });
            this._scheduleReconnect('close');
        };

        this.ws.onerror = (e) => {
            console.warn('[Network] WebSocket error', e);
            this.metrics.lastError = e?.message || 'Unknown network error';
            this._setStatus('unstable');
            this._logDiagnostic('error', { message: this.metrics.lastError });
        };
    }

    // Best-effort teardown for module unload: silence the socket's
    // auto-reconnect, stop timers, and close the connection. Listeners
    // other modules registered on this manager are carried across a
    // reload by the module's onUnload (copied before this runs).
    async quiesce() {
        // Stop extending the queue, then let every message already received
        // finish while the current listener registry is still intact.
        this._acceptingMessages = false;
        await this._messageQueue.catch(() => {});
    }

    destroy() {
        // Rule 6: a dead instance must not be able to mutate the replacement.
        // The public-peer work starts multi-step network chains from init()
        // (a claim renewal signs and POSTs twice), and a reload shortly after
        // unlock would otherwise leave the old manager finishing them while
        // the new one runs its own.
        this._destroyed = true;
        this._lanCheckController?.abort();
        this._connectionsController?.abort();
        for (const pending of this._peerReconnects.values()) {
            clearTimeout(pending.timer);
            pending.resolve(false);
        }
        this._peerReconnects.clear();
        this._acceptingMessages = false;
        this.panelUI?.destroy?.();
        this.panelUI = null;
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        if (this._identifyFallbackTimer) {
            clearTimeout(this._identifyFallbackTimer);
            this._identifyFallbackTimer = null;
        }
        if (this._identifyRefreshTimer) {
            clearTimeout(this._identifyRefreshTimer);
            this._identifyRefreshTimer = null;
        }
        if (this.pingInterval) {
            clearInterval(this.pingInterval);
            this.pingInterval = null;
        }
        if (this._recentSaveTimer) {
            clearTimeout(this._recentSaveTimer);
            this._recentSaveTimer = null;
        }
        if (this.ws) {
            // Detach onclose first so closing doesn't schedule a reconnect.
            this.ws.onclose = null;
            this.ws.onerror = null;
            this.ws.onmessage = null;
            try { this.ws.close(); } catch (e) { /* already closed */ }
            this.ws = null;
        }
        this.eventListeners?.clear?.();
    }

    _resolveServerEndpoint() {
        // Always dial the same authority approved before profile access.
        const endpoint = resolveServerEndpoint(window.location);

        return {
            protocol: endpoint.wsProtocol,
            host: endpoint.host,
            port: endpoint.port,
            url: `${endpoint.wsProtocol}://${endpoint.host}:${endpoint.port}`
        };
    }

    refreshPrivacy() {
        if (this._identifySent && this.challenge) {
            void this._identify(...this.challenge).catch(() => this.ws?.close());
        }
    }

    joinLink(peerId, join) {
        if (!this.send({ type: 'join-link', peerId, join })) return;
        if (join) this.joinedLinks.add(peerId);
        else this.joinedLinks.delete(peerId);
        this.grid.modules.get('core.presence')?.manager?._markAppearanceChanged?.();
    }

    async _identify(challenge = null, serverPublicKey = null) {
        const currentUser = this.users?.api?.getCurrentUser?.() || { name: 'Unknown', status: 'Online' };
        const publicKey = this.crypto?.api?.getPublicKey?.() || null;
        const payload = {
            ...sharedProfile(currentUser, privacy(this.grid)?.settings),
            publicKey: publicKey,
            discoverable: this.discoverable
        };
        const socket = this.ws;
        const settings = privacy(this.grid)?.settings;
        const normalizedChallenge = normalizeIdentifyChallenge(challenge);
        if (normalizedChallenge) this.challenge = [challenge, serverPublicKey];
        let proof = null;
        if (normalizedChallenge && publicKey && this.crypto?.api?.sign) {
            proof = await this.crypto.api.sign({
                type: 'identify',
                challenge: normalizedChallenge,
                // Servers on the far side of the mesh relay this proof but
                // never issued its challenge, so they bound replay by age
                // instead. The local server checks the challenge and ignores
                // this stamp.
                at: Date.now(),
                // Bind a profile proof to the server that issued the challenge.
                // A different authenticated public server cannot replay it to
                // claim this user is routed through its own link.
                serverPublicKey: /^04[0-9a-f]{128}$/i.test(String(serverPublicKey || ''))
                    ? String(serverPublicKey).toLowerCase()
                    : null,
                payload
            });
        }

        if (socket !== this.ws) return;
        if (settings !== privacy(this.grid)?.settings) return this._identify(challenge, serverPublicKey);
        const sent = this.send({
            type: 'identify',
            payload,
            ...(proof ? { proof } : {})
        });
        if (!sent) return;

        // Identify is on the wire, so the socket may now carry ordinary
        // traffic. Release what other modules queued and start probing.
        clearTimeout(this._identifyFallbackTimer);
        this._identifyFallbackTimer = null;
        if (!this._identifySent) {
            this._identifySent = true;
            this._flushPendingSends();
            this._startLatencySampling();
        }

        // Keep re-proving against the same nonce. The challenge binds the proof
        // to this connection and does not go stale; what ages is the signed
        // timestamp the rest of the mesh checks.
        if (proof) this._scheduleIdentifyRefresh(normalizedChallenge, serverPublicKey);
    }

    _scheduleIdentifyRefresh(challenge, serverPublicKey = null) {
        clearTimeout(this._identifyRefreshTimer);
        this._identifyRefreshTimer = setTimeout(() => {
            this._identifyRefreshTimer = null;
            this._identify(challenge, serverPublicKey).catch((error) => {
                console.warn('[Network] Could not refresh profile proof:', error);
            });
        }, IDENTIFY_REFRESH_MS);
    }

    // Anything sent between 'open' and the identify frame would reach the
    // server as a pre-identify message, and the server closes such sockets
    // with 1008. Hold those frames instead; they go out in order once
    // identify lands. Bounded so a socket that never identifies cannot grow
    // this without limit.
    _flushPendingSends() {
        const pending = this._pendingSends;
        this._pendingSends = [];
        for (const msg of pending) this.send(msg);
    }

    send(msg) {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
        if (!this._identifySent && msg?.type !== 'identify') {
            if (this._pendingSends.length < PENDING_SEND_CAP) {
                this._pendingSends.push(msg);
                return true;
            }
            console.warn('[Network] Dropping frame sent before identify:', msg?.type);
            return false;
        }
        const payload = JSON.stringify(msg);
        this.ws.send(payload);
        this._recordTraffic('sent', msg?.type, measurePayloadBytes(payload));
        return true;
    }

    // Per-direction, per-type frame counters behind the diagnostics Traffic
    // tab. Type keys come off the wire, so they are length-capped and the
    // table folds into 'other' once it is full.
    _recordTraffic(direction, type, bytes) {
        const bucket = this.traffic?.[direction];
        if (!bucket) return;

        const size = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
        bucket.messages += 1;
        bucket.bytes += size;

        let key = typeof type === 'string' && type ? type : 'untyped';
        if (key.length > DIAGNOSTICS_LIMITS.trafficTypeLength) {
            key = `${key.slice(0, DIAGNOSTICS_LIMITS.trafficTypeLength)}…`;
        }
        if (!bucket.types.has(key) && bucket.types.size >= DIAGNOSTICS_LIMITS.trafficTypes) {
            key = 'other';
        }

        const entry = bucket.types.get(key) || { messages: 0, bytes: 0 };
        entry.messages += 1;
        entry.bytes += size;
        bucket.types.set(key, entry);
    }

    // Send a signed message (for important communications)
    async sendSigned(type, payload) {
        if (!this.crypto) {
            console.warn('[Network] Crypto module not available, sending unsigned');
            this.send({ type, payload });
            return;
        }

        const messageData = {
            type,
            payload,
            timestamp: Date.now()
        };

        const signed = await this.crypto.api.sign(messageData);
        this.send({
            type: 'signed-message',
            data: signed.data,
            signature: signed.signature,
            signer: signed.signer
        });
    }

    // Send a signed payload through the existing targeted direct-message
    // route. The outer envelope is transport-only; type/payload/timestamp are
    // covered by the signature and re-emitted as a verified typed event.
    async sendSignedToPeer(peerId, type, payload, { ephemeral = false, isCurrent = null } = {}) {
        if (!this.crypto || !peerId) return false;
        const socket = this.ws;
        const canSend = () => !ephemeral || (this.ws === socket && socket?.readyState === WebSocket.OPEN
            && this._identifySent && this.connectionStatus === 'connected' && socket.bufferedAmount < 65536
            && (!isCurrent || isCurrent()));
        if (!canSend()) return false;

        const messageData = {
            type,
            payload,
            timestamp: this.getNetworkTime(),
            clockId: this.getNetworkClockId()
        };
        const signed = await this.crypto.api.sign(messageData);
        if (!canSend()) return false;
        this.sendMessage(peerId, {
            signed: true,
            data: signed.data,
            signature: signed.signature,
            signer: signed.signer
        });
        return signed;
    }

    // Broadcast a signed message to all peers
    async broadcastSigned(type, payload) {
        if (!this.crypto) {
            console.warn('[Network] Crypto module not available, sending unsigned');
            this.broadcast({ type, payload });
            return;
        }

        const messageData = {
            type,
            payload,
            timestamp: Date.now()
        };

        const signed = await this.crypto.api.sign(messageData);
        this.send({
            type: 'broadcast',
            data: {
                signed: true,
                data: signed.data,
                signature: signed.signature,
                signer: signed.signer
            }
        });
        return signed;
    }

    // Verify a signed message
    async _verifySignedMessage(msg) {
        if (!this.crypto) {
            console.warn('[Network] Crypto module not available, cannot verify');
            return { verified: false, data: msg.data };
        }

        const verified = await this.crypto.api.verify({
            data: msg.data,
            signature: msg.signature,
            signer: msg.signer
        });

        if (verified) {
            // Cache the verified public key
            this.verifiedPeers.set(msg.signer, true);
        }

        return { verified, data: msg.data, signer: msg.signer, signature: msg.signature };
    }

    _validateSignerMatchesPeer(fromPeerId, signerKey) {
        const peer = this.peers.find(p => p.id === fromPeerId);
        if (!peer) return true; // Unknown peer, allow but log
        if (peer.publicKey && signerKey && peer.publicKey !== signerKey) {
            console.warn(`[Network] Signer key mismatch for peer ${fromPeerId}`);
            return false;
        }
        return true;
    }

    async _maybeHandleFriendEvent(fromPeerId, data, signer) {
        if (!data) return false;

        // Friend events are wrapped either directly or in signed envelopes
        const eventPayload = await this._validateFriendPayload(fromPeerId, data, signer);
        if (!eventPayload) return false;

        if (this.blockedPeers.has(fromPeerId) || (signer && this.blockedPeers.has(signer))) {
            console.log('[Network] Ignoring friend event from blocked peer');
            return true;
        }

        // Rate limit to prevent spam
        if (!this._checkRateLimit(`friend:${fromPeerId}`, 2000, 3)) {
            console.warn('[Network] Dropping friend event due to rate limit');
            return true;
        }

        const senderPublicKey = signer
            || (data.signed ? data.signer : null)
            || this.getPeerById(fromPeerId)?.publicKey
            || null;
        if (privacy(this.grid)?.blocked(senderPublicKey)) return true;
        if (!senderPublicKey) {
            console.warn('[Network] Dropping friend event without an authenticated sender');
            return true;
        }

        this._emit('friend-event', { from: fromPeerId, senderPublicKey, event: eventPayload });
        return true;
    }

    async _validateFriendPayload(fromPeerId, data, signer) {
        // If message is wrapped in signed envelope
        if (data.signed) {
            const verified = await this._verifySignedMessage({
                data: data.data,
                signature: data.signature,
                signer: data.signer
            });

            if (!verified.verified) {
                console.warn('[Network] Friend event signature invalid');
                return null;
            }

            if (!this._validateSignerMatchesPeer(fromPeerId, verified.signer)) {
                return null;
            }
            return verified.data?.type === 'friend-event' ? verified.data : null;
        }

        if (data.type === 'friend-event') {
            if (!signer && privacy(this.grid)) return null;
            if (signer && !this._validateSignerMatchesPeer(fromPeerId, signer)) {
                return null;
            }
            return data;
        }

        return null;
    }

    _checkRateLimit(key, windowMs = 1000, maxEvents = 1) {
        const now = Date.now();
        const window = this.rateLimits.get(key) || [];
        const recent = window.filter(ts => now - ts < windowMs);
        if (recent.length >= maxEvents) {
            this.rateLimits.set(key, recent);
            return false;
        }
        recent.push(now);
        this.rateLimits.set(key, recent);
        return true;
    }

    getVerifiedPeers() {
        return Array.from(this.verifiedPeers.keys());
    }

    isPeerVerified(publicKey) {
        return this.verifiedPeers.has(publicKey);
    }

    _verifiedTypedEvent(data, {
        fromPeerId,
        signer,
        signature
    }, receivedAt = Date.now()) {
        const localReceivedAt = Number.isFinite(receivedAt) ? receivedAt : Date.now();
        return {
            ...data,
            fromPeerId,
            signer,
            signature,
            verified: true,
            // These fields are appended after the signed payload is expanded,
            // so a remote signer cannot spoof the receiver's local freshness
            // boundary or active server clock domain.
            receivedAt: localReceivedAt,
            receivedNetworkAt: this.getNetworkTime(localReceivedAt),
            receiverClockId: this.getNetworkClockId()
        };
    }

    async _handleMessage(msg, receivedAt = Date.now()) {
        const ui = this.ui?.api;

        const policy = privacy(this.grid);
        const blocked = key => key && (this.blockedPeers.has(key) || policy?.blocked(key));
        const hide = peer => {
            if (!blocked(peer.publicKey) && !blocked(peer.id)) return false;
            this.blockedRoutes.set(peer.id, peer.publicKey);
            return true;
        };
        if (msg.from && (blocked(msg.from) || blocked(this.blockedRoutes.get(msg.from))
            || blocked(this.getPeerById(msg.from)?.publicKey) || blocked(msg.data?.signer)
            || blocked(msg.signer) || blocked(msg.fromPublicKey))) return;
        switch (msg.type) {
            case 'link-ended':
                this.joinedLinks.delete(msg.peerId);
                this._renderPeerList();
                break;
            case 'profile-access-denied':
                if (this._profileAccessDenied || this._destroyed) break;
                this._profileAccessDenied = true;
                this._acceptingMessages = false;
                // Session shutdown quiesces this same message queue. Let the
                // handler finish so teardown can drain it before clearing keys.
                void Promise.resolve().then(() => {
                    if (!this._destroyed) return this.grid.profileManager?.exitSession?.('lock');
                }).catch(error => console.error('[Network] Could not lock rejected profile:', error));
                break;
            case 'identify-challenge': {
                const challenge = normalizeIdentifyChallenge(msg.payload?.challenge);
                if (!challenge) break;
                // The fallback timer stays armed until _identify actually puts
                // a frame on the wire. Cancelling it here instead would leave
                // the socket permanently silent if signing rejects or hangs.
                try {
                    await this._identify(challenge, msg.payload?.serverPublicKey ?? null);
                } catch (error) {
                    console.warn('[Network] Could not prove profile identity:', error);
                    await this._identify();
                }
                break;
            }

            case 'welcome':
                this.clientId = msg.payload.id;
                this.peers = msg.payload.peers.filter(peer => !hide(peer));
                this._updateRemoteUsers();
                this._renderPeerList();
                if (ui?.showNotification) ui.showNotification('Joined Network');
                this._logDiagnostic('welcome', {
                    message: `Joined as ${this.clientId} with ${this.peers.length} peer(s) visible`
                });
                this._emit('connected', { clientId: this.clientId, peers: this.peers });
                break;

            case 'peer-joined':
                // Check if this peer is blocked (by publicKey for persistence)
                if (hide(msg.payload)) {
                    console.log(`[Network] Ignoring peer-joined from blocked peer ${msg.payload.publicKey}`);
                    break;
                }
                const existing = this.peers.find(peer => peer.id === msg.payload.id);
                if (existing && existing.publicKey === msg.payload.publicKey && msg.payload.publicKeyVerified) {
                    Object.assign(existing, msg.payload);
                    this._updateRemoteUsers();
                    this._renderPeerList();
                }
                // Check if already exists to avoid dupes (though server shouldn't send dupes)
                if (!this.peers.find(p => p.id === msg.payload.id)) {
                    this.disconnectedPeers.delete(msg.payload.publicKey);
                    this.peers.push(msg.payload);
                    this._updateRemoteUsers();
                    this._renderPeerList();
                    if (ui?.showNotification) ui.showNotification(`${msg.payload.name} joined`);
                    this._logDiagnostic('peer-joined', {
                        message: `${msg.payload.name || 'Unknown user'} joined`,
                        peerId: msg.payload.id
                    });
                    this._emit('peer-joined', msg.payload);
                }
                break;

            case 'peer-reconnect-result': {
                const pending = this._peerReconnects.get(msg.payload?.requestId);
                if (!pending) break;
                this._peerReconnects.delete(msg.payload.requestId);
                clearTimeout(pending.timer);
                const peer = msg.payload.peer;
                const matches = peer?.publicKey === pending.publicKey && peer?.publicKeyVerified === true;
                if (matches && !this.blockedPeers.has(pending.publicKey)) {
                    await this._handleMessage({ type: 'peer-joined', payload: peer });
                    pending.resolve(true);
                } else pending.resolve(false);
                break;
            }

            case 'peer-left':
                this.blockedRoutes.delete(msg.payload.id);
                const peer = this.peers.find(p => p.id === msg.payload.id);
                this.peers = this.peers.filter(p => p.id !== msg.payload.id);
                // Remove from verified peers cache
                if (peer?.publicKey) {
                    this.verifiedPeers.delete(peer.publicKey);
                }
                this.peerQuality.delete(msg.payload.id);
                // Add to recent connections
                if (peer) {
                    this._addRecentConnection(peer);
                }
                this._updateRemoteUsers();
                this._renderPeerList();
                if (peer && ui?.showNotification) ui.showNotification(`${peer.name} left`);
                this._logDiagnostic('peer-left', {
                    message: `${peer?.name || 'Unknown user'} left`,
                    peerId: msg.payload.id
                });
                this._emit('peer-left', peer || msg.payload);
                break;

            case 'ping':
                // Try to find name, otherwise use ID
                const sender = this.peers.find(p => p.id === msg.from);
                const name = sender?.name || msg.fromName || 'Unknown';

                if (ui?.showNotification) {
                    ui.showNotification(`Ping from ${name}!`);
                }
                console.log(`[Network] Ping received from ${name} (${msg.from})`);
                this._emit('ping', { from: msg.from, name });
                break;

            case 'direct-message':
                // Handle direct messages from peers
                if (msg.data?.signed && !msg.data?.type) {
                    const direct = await this._verifySignedMessage(msg.data);
                    if (!direct.verified || !this._validateSignerMatchesPeer(msg.from, direct.signer)) {
                        console.warn('[Network] Received direct message with invalid signature from', msg.from);
                        break;
                    }
                    // A local Disconnect hides presence, while DMs still use
                    // the shared server route. Restore a known sender from the
                    // server's current roster, never from stale cached details.
                    if (direct.data?.type === 'direct-chat' && this.disconnectedPeers.has(direct.signer)
                        && !this.blockedPeers.has(direct.signer)) {
                        void this.reconnectPeer(direct.signer).catch(() => {});
                    }

                    const signedPayload = {
                        from: msg.from,
                        data: direct.data,
                        signer: direct.signer,
                        signature: direct.signature,
                        verified: true
                    };
                    this._emit('signed-message', signedPayload);
                    if (direct.data?.type && typeof direct.data.type === 'string') {
                        await this._emitAsync(direct.data.type, this._verifiedTypedEvent(
                            direct.data,
                            {
                                fromPeerId: msg.from,
                                signer: direct.signer,
                                signature: direct.signature
                            },
                            receivedAt
                        ));
                    }
                    break;
                }
                if (await this._maybeHandleFriendEvent(msg.from, msg.data) || msg.data?.type === 'friend-event') {
                    break;
                }
                this._emit('message', { from: msg.from, data: msg.data });
                // Also emit typed events for module-specific routing.
                if (msg.data?.type && typeof msg.data.type === 'string') {
                    await this._emitAsync(msg.data.type, {
                        ...msg.data,
                        fromPeerId: msg.from,
                        signer: null,
                        verified: false
                    });
                }
                break;

            case 'broadcast':
                // Handle broadcast messages from peers
                console.log('[Network] Received broadcast from', msg.from, ':', msg.data);

                // Check if sender is blocked
                if (this.blockedPeers.has(msg.from)) {
                    console.log(`[Network] Ignoring broadcast from blocked peer ${msg.from}`);
                    return;
                }

                // Check if it's a signed broadcast
                if (msg.data?.signed) {
                    const result = await this._verifySignedMessage(msg.data);
                    if (result.verified) {
                        this._emit('broadcast', { from: msg.from, data: result.data, signer: result.signer, verified: true });
                        if (result.data?.type && typeof result.data.type === 'string') {
                            await this._emitAsync(result.data.type, this._verifiedTypedEvent(
                                result.data,
                                {
                                    fromPeerId: msg.from,
                                    signer: result.signer,
                                    signature: result.signature
                                },
                                receivedAt
                            ));
                        }
                    } else {
                        console.warn('[Network] Received broadcast with invalid signature from', msg.from);
                        this._emit('broadcast', { from: msg.from, data: result.data, verified: false });
                    }
                } else {
                    this._emit('broadcast', { from: msg.from, data: msg.data, verified: false });
                    if (msg.data?.type && msg.data.type !== 'friend-event' && typeof msg.data.type === 'string') {
                        this._emit(msg.data.type, { ...msg.data, fromPeerId: msg.from, verified: false });
                    }
                }
                break;

            case 'signed-message':
                // Handle signed direct messages
                const verified = await this._verifySignedMessage(msg);
                const payload = { from: msg.from, data: verified.data, signer: verified.signer, verified: verified.verified };
                if (verified.verified) {
                    if (await this._maybeHandleFriendEvent(msg.from, verified.data, verified.signer)) {
                        break;
                    }
                    this._emit('signed-message', payload);
                    if (verified.data?.type && typeof verified.data.type === 'string') {
                        await this._emitAsync(verified.data.type, this._verifiedTypedEvent(
                            verified.data,
                            {
                                fromPeerId: msg.from,
                                signer: verified.signer,
                                signature: verified.signature
                            },
                            receivedAt
                        ));
                    }
                } else {
                    console.warn('[Network] Received message with invalid signature from', msg.from);
                    this._emit('signed-message', payload);
                }
                break;

            case 'latency-pong':
                this._handleLatencyPong(msg, receivedAt);
                break;
        }
    }

    // Sync peers with user module for remote user tracking
    _updateRemoteUsers() {
        if (!this.users?.api) return;

        const activePeerIds = new Set();

        for (const peer of this.peers) {
            if (!peer?.id) continue;
            activePeerIds.add(peer.id);
            this.users.api.addRemoteUser({
                id: peer.id,
                publicKey: peer.publicKey,
                name: peer.name,
                color: peer.color
            });
        }

        const knownRemoteUsers = this.users.api.getRemoteUsers?.() || [];
        for (const user of knownRemoteUsers) {
            if (user?.id && !activePeerIds.has(user.id)) {
                this.users.api.removeRemoteUser?.(user.id);
            }
        }
    }

    getPeerByPublicKey(publicKey) {
        if (!publicKey) return null;
        return this.peers.find(p => p.publicKey === publicKey) || null;
    }

    getPeerById(peerId) {
        if (!peerId) return null;
        return this.peers.find(p => p.id === peerId) || null;
    }

    // Event emitter methods
    _emit(event, data) {
        const listeners = this.eventListeners.get(event);
        if (listeners) {
            listeners.forEach(cb => {
                try {
                    cb(data);
                } catch (e) {
                    console.error(`[Network] Error in ${event} listener:`, e);
                }
            });
        }
    }

    async _emitAsync(event, data) {
        const listeners = this.eventListeners.get(event);
        if (!listeners) return;

        const pending = [];
        for (const cb of listeners) {
            try {
                pending.push(Promise.resolve(cb(data)));
            } catch (e) {
                console.error(`[Network] Error in ${event} listener:`, e);
            }
        }
        const results = await Promise.allSettled(pending);
        for (const result of results) {
            if (result.status === 'rejected') {
                console.error(`[Network] Error in async ${event} listener:`, result.reason);
            }
        }
    }

    on(event, callback) {
        if (!this.eventListeners.has(event)) {
            this.eventListeners.set(event, new Set());
        }
        this.eventListeners.get(event).add(callback);
    }

    off(event, callback) {
        const listeners = this.eventListeners.get(event);
        if (listeners) {
            listeners.delete(callback);
        }
    }

    // Messaging methods
    sendMessage(peerId, data, { targetPublicKey = null } = {}) {
        this.send({
            type: 'direct-message',
            targetId: peerId,
            ...(targetPublicKey ? { targetPublicKey } : {}),
            data: data
        });
    }

    sendToPublicKey(publicKey, data) {
        if (!publicKey) {
            console.warn('[Network] sendToPublicKey: no publicKey provided');
            return false;
        }
        const peer = this.peers.find(p => p.publicKey === publicKey);
        console.log(`[Network] Found peer:`, peer);
        if (!peer?.id) {
            console.warn(`[Network] sendToPublicKey: no peer found with publicKey ${publicKey.slice(0, 8)}...`);
            console.log('[Network] Available peers:', this.peers.map(p => ({ id: p.id, publicKey: p.publicKey?.slice(0, 8) })));
            return false;
        }
        this.sendMessage(peer.id, data, { targetPublicKey: publicKey });
        return true;
    }

    async sendSignedToPublicKey(publicKey, type, payload) {
        if (!this.crypto || !publicKey) return false;

        const messageData = {
            type,
            payload,
            timestamp: this.getNetworkTime(),
            clockId: this.getNetworkClockId()
        };
        const signed = await this.crypto.api.sign(messageData);
        const sent = this.sendToPublicKey(publicKey, {
            signed: true,
            data: signed.data,
            signature: signed.signature,
            signer: signed.signer
        });
        return sent ? signed : false;
    }

    broadcast(data) {
        this.send({
            type: 'broadcast',
            data: data
        });
    }

    // Send a validated friend/social event to a peer
    async sendFriendEvent(peerId, event) {
        if (!peerId || !event) return;
        const basePayload = {
            ...event,
            type: 'friend-event',
            timestamp: Date.now()
        };

        // Signed envelope for validation
        if (this.crypto) {
            const signed = await this.crypto.api.sign(basePayload);
            this.sendMessage(peerId, {
                type: 'friend-event',
                signed: true,
                data: signed.data,
                signature: signed.signature,
                signer: signed.signer
            });
        } else {
            this.sendMessage(peerId, basePayload);
        }
    }

    // --- Panel UI delegation (DOM lives in ui/NetworkPanel.js) ---
    _renderPeerList() { this.panelUI?.renderPeerList(); }
    _updateStatusWidget() { this.panelUI?.updateStatusWidget(); }
    _renderDiagnostics() { this.panelUI?.renderDiagnostics(); }
    _toggleDiagnostics(show, tab = null) { this.panelUI?.toggleDiagnostics(show, tab); }
    toggle() { this.panelUI?.toggle(); }

    _pingPeer(peer) {
        this.send({
            type: 'ping',
            targetId: peer.id,
            ...(peer.publicKey ? { targetPublicKey: peer.publicKey } : {})
        });

        const ui = this.ui?.api;
        if (ui?.showNotification) {
            ui.showNotification(`Ping sent to ${peer.name}`);
        }
        console.log(`[Network] Ping sent to ${peer.name} (${peer.id})`);
    }

    async setDiscoverable(value) {
        // Never announce an opt-in that could not be saved. Hide immediately.
        const change = this.discoveryChange = Symbol();
        const saved = !value || await this._saveDiscoverableSetting(true);
        if (change !== this.discoveryChange) return;
        if (!saved) {
            value = false;
            this.ui?.api?.showNotification?.('Could not save discovery. Staying hidden.');
        }
        this.discoverable = value === true;
        // Match the mesh proof to the new visibility before announcing a join.
        if (this.discoverable && this._identifySent && this.challenge) {
            try { await this._identify(...this.challenge); }
            catch { this.discoverable = false; }
        }
        if (change !== this.discoveryChange) return;
        value = this.discoverable;
        this.grid.modules.get('core.presence')?.manager?._markAppearanceChanged?.();
        // Notify server of visibility change
        this.send({
            type: 'visibility',
            payload: { discoverable: value }
        });
        console.log(`Network discoverability set to: ${value}`);
        // Persist to storage
        if (!value && !await this._saveDiscoverableSetting(false)) {
            this.ui?.api?.showNotification?.('Hidden now. Could not save for next time.');
        }
        globalThis.document?.querySelectorAll?.('.gn-discoverable-input').forEach(el => { el.checked = this.discoverable; });
        this._renderPeerList();
        this.grid.modules.emit?.('privacy:changed');
    }

    openDiagnostics(tab = null) {
        this._toggleDiagnostics(true, tab);
    }

    closeDiagnostics() {
        this._toggleDiagnostics(false);
    }

    _setStatus(status, options = {}) {
        this.connectionStatus = status;
        this._emit('status-changed', {
            status,
            health: this.connectionHealth,
            nextReconnectAt: this.nextReconnectAt
        });
        this._updateStatusWidget();
        if (!options.skipHealth) {
            this._updateHealthFromMetrics();
        }
    }

    _resetNetworkClock() {
        this.clockSamples = [];
        this.clockOffsetMs = 0;
        this.clockRttMs = null;
        this.clockLastSampleAt = null;
        this.clockLastSampleMonotonicAt = null;
        this.clockId = null;
    }

    _resetReconnectState() {
        this.reconnectAttempts = 0;
        this.metrics.reconnectAttempts = 0;
        this.reconnectDelay = 2000;
        this.nextReconnectAt = null;
        this.totalPings = 0;
        this.lostPings = 0;
        this.latencySamples = [];
        this.metrics.latencyMs = null;
        this.metrics.jitterMs = 0;
        this.metrics.packetLoss = 0;
        this._resetNetworkClock();
        this._renderDiagnostics();
    }

    _scheduleReconnect(reason = 'unknown') {
        if (this._profileAccessDenied || this._destroyed) return;
        if (isStandaloneRuntime()) {
            this._setStatus('standalone', { skipHealth: true });
            return;
        }
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
        }

        this.reconnectAttempts += 1;
        this.metrics.reconnectAttempts = this.reconnectAttempts;
        this.reconnectDelay = Math.min(this.maxReconnectDelay, this.reconnectDelay * (this.reconnectAttempts > 1 ? 2 : 1));
        this.nextReconnectAt = Date.now() + this.reconnectDelay;

        this._setStatus('reconnecting', { skipHealth: true });
        this._logDiagnostic('reconnect-scheduled', { reason, delay: this.reconnectDelay });

        this.reconnectTimer = setTimeout(() => {
            this._connect();
        }, this.reconnectDelay);
        this._renderDiagnostics();
    }

    retryConnection() {
        if (isStandaloneRuntime()) {
            this._logDiagnostic('manual-retry-skipped', {
                message: 'Standalone page: there is no Grid server to connect to'
            });
            return false;
        }
        const closedState = globalThis.WebSocket?.CLOSED ?? 3;
        if (this.ws && this.ws.readyState !== closedState) {
            this._logDiagnostic('manual-retry-skipped', {
                message: 'Connection is already active or still changing state'
            });
            return false;
        }
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        this._setStatus('reconnecting', { skipHealth: true });
        this._logDiagnostic('manual-retry', { message: 'User requested immediate retry' });
        this._connect();
        return true;
    }

    async connectDirectPeer(address) {
        if (isStandaloneRuntime()) {
            this._logDiagnostic('direct-connect-failed', {
                message: 'Standalone page: peer connections need a Grid server', address
            });
            throw new Error('This Grid runs standalone in your browser; connecting to peers needs the Grid app or server');
        }
        const endpoint = this.connectionEndpoint || this._resolveServerEndpoint();
        const url = new URL(endpoint.url);
        url.protocol = endpoint.protocol === 'wss' ? 'https:' : 'http:';
        url.pathname = '/api/network/connections';
        url.search = '';
        url.hash = '';

        let response;
        let payload = null;
        try {
            response = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ address })
            });
            payload = await response.json().catch(() => null);
        } catch (error) {
            this._logDiagnostic('direct-connect-failed', {
                message: error?.message || 'Could not reach the local Grid server'
            });
            throw new Error('Could not reach the local Grid server');
        }

        if (!response.ok || payload?.connected !== true) {
            if (!this._destroyed && payload?.lanAccessFailed === true) {
                this.lanDiscovery = { ...this.lanDiscovery, state: 'access-failed' };
                this._renderPeerList();
            }
            const message = payload?.error || 'Could not connect to that Grid peer';
            this._logDiagnostic('direct-connect-failed', { message, address });
            throw new Error(message);
        }

        this._logDiagnostic('direct-connect', {
            message: `Connected directly to ${payload.target || address}`,
            peerId: payload.peerId || null
        });
        void this.refreshServerConnections();
        return payload;
    }

    getSavedServers() { return this.savedServers.map(item => ({ ...item })); }

    saveServer(address, name = '') {
        const server = normalizeSavedServer(address, name);
        const next = this.savedServers.filter(item => item.address !== server.address);
        if (next.length >= MAX_SAVED_SERVERS) throw new Error(`You can save up to ${MAX_SAVED_SERVERS} servers.`);
        next.push(server);
        this._saveServerBookmarks(next);
        return server;
    }

    removeSavedServer(address) {
        this._saveServerBookmarks(this.savedServers.filter(item => item.address !== address));
    }

    _saveServerBookmarks(next) {
        if (this._destroyed) throw new Error('Network is reloading; try again.');
        if (!this.grid.storage?.set || this.grid.storage.set('savedServers', next) === false) {
            throw new Error('Could not save your server list.');
        }
        this.savedServers = next;
        this.panelUI?.renderSavedServers();
    }

    async refreshServerConnections() {
        if (this._destroyed || this._connectionsController) return;
        this._lastConnectionsCheckAt = Date.now();
        const controller = this._connectionsController = new AbortController();
        const revision = this._connectionsRevision;
        const timer = setTimeout(() => controller.abort(), 4000);
        try {
            if (isStandaloneRuntime()) throw new Error('Server connections require the Grid app or server.');
            const response = await fetch(this._localApiUrl('/api/network/connections'), { signal: controller.signal });
            const payload = await response.json().catch(() => null);
            if (!response.ok || !Array.isArray(payload?.connections)) {
                throw new Error(payload?.error || 'Connection controls need an updated Grid server on this machine.');
            }
            if (this._destroyed || controller.signal.aborted || revision !== this._connectionsRevision) return;
            this.serverConnections = payload.connections;
            this.serverConnectionsError = null;
        } catch (error) {
            if (this._destroyed || revision !== this._connectionsRevision) return;
            this.serverConnectionsError = controller.signal.aborted ? 'Could not refresh server connections.' : error.message;
        } finally {
            clearTimeout(timer);
            if (this._connectionsController === controller) this._connectionsController = null;
        }
        if (!this._destroyed) this.panelUI?.renderServerConnections();
    }

    async disconnectServer(peerId) {
        // A pending poll must not paint the pre-disconnect list over this result.
        this._connectionsRevision++;
        this._connectionsController?.abort();
        const result = await this._postLocalApi('/api/network/connections/disconnect', { peerId },
            { failure: 'Could not disconnect that server.' });
        if (this._destroyed) return;
        if (result.disconnected !== true || !Array.isArray(result.connections)) throw new Error('Could not disconnect that server.');
        this.serverConnections = result.connections;
        this.serverConnectionsError = null;
        this.panelUI?.renderServerConnections();
    }

    async _refreshLanDiscovery() {
        if (this._destroyed || this._lanCheckController || !this.connectionEndpoint) return;
        this._lastLanCheckAt = Date.now();
        const controller = this._lanCheckController = new AbortController();
        const timer = setTimeout(() => controller.abort(), 3000);
        try {
            const url = new URL(this.connectionEndpoint.url);
            url.protocol = this.connectionEndpoint.protocol === 'wss' ? 'https:' : 'http:';
            url.pathname = '/api/network/discovery';
            url.search = ''; url.hash = '';
            const response = await fetch(url, { signal: controller.signal });
            if (!response.ok) return; // Older and remote servers need no warning.
            const status = await response.json();
            if (this._destroyed || controller.signal.aborted) return;
            if (!['searching', 'connected', 'no-peers', 'access-failed', 'error', 'disabled'].includes(status?.state)) return;
            this.lanDiscovery = status;
        } catch { /* Diagnostics must not interrupt the connection. */ }
        finally {
            clearTimeout(timer);
            if (this._lanCheckController === controller) this._lanCheckController = null;
            // Polling must not replace a healthy roster under keyboard focus.
            if (!this._destroyed && !this.peers.length) this._renderPeerList();
        }
    }

    // Build a URL on the local Grid server's own origin. Public connections
    // are started by this machine's backend, never by the browser: the
    // renderer has no business dialing an arbitrary Internet host, and the
    // handshake needs Node's TLS layer anyway.
    _localApiUrl(pathname) {
        const endpoint = this.connectionEndpoint || this._resolveServerEndpoint();
        const url = new URL(endpoint.url);
        url.protocol = endpoint.protocol === 'wss' ? 'https:' : 'http:';
        url.pathname = pathname;
        url.search = '';
        url.hash = '';
        return url;
    }

    async _postLocalApi(pathname, body, { failure = 'Could not reach the local Grid server' } = {}) {
        if (isStandaloneRuntime()) {
            throw new Error('This Grid runs standalone in your browser; connecting to peers needs the Grid app or server');
        }
        let response;
        let payload = null;
        try {
            response = await fetch(this._localApiUrl(pathname), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body ?? {})
            });
            payload = await response.json().catch(() => null);
        } catch {
            throw new Error(failure);
        }
        if (!response.ok) {
            const error = new Error(payload?.error || failure);
            error.status = response.status;
            error.code = payload?.code ?? null;
            throw error;
        }
        return payload ?? {};
    }

    async _getLocalApi(pathname, { failure = 'Could not reach the local Grid server' } = {}) {
        if (isStandaloneRuntime()) throw new Error(failure);
        let response;
        let payload = null;
        try {
            response = await fetch(this._localApiUrl(pathname), {
                headers: { Accept: 'application/json' }
            });
            payload = await response.json().catch(() => null);
        } catch {
            throw new Error(failure);
        }
        if (!response.ok) {
            const error = new Error(payload?.error || failure);
            error.status = response.status;
            throw error;
        }
        return payload ?? {};
    }

    // Start an authenticated public connection. The backend performs the TLS
    // dial and the mutual signed handshake, then HOLDS the socket; this
    // method applies the profile's trust policy to what the handshake proved
    // and either completes the connection, or returns a decision the UI must
    // present. Nothing joins the mesh until `completePublicConnection` runs.
    async connectPublicPeer(address, { inviteToken = null, fingerprint = null } = {}) {
        const result = await this._postLocalApi('/api/network/public-connect', {
            address, inviteToken, fingerprint
        }, { failure: 'Could not reach the local Grid server' });

        if (!result.pending) {
            throw new Error('That server did not offer a connection to confirm');
        }

        const decision = this.evaluatePublicServer(result.summary, { invited: result.invited === true });
        const pending = {
            pending: result.pending,
            target: result.target,
            transport: result.transport ?? null,
            summary: result.summary,
            decision
        };

        // A hard stop is closed immediately rather than left waiting: leaving
        // an authenticated socket parked for a server the user must not talk
        // to is exactly the state this policy exists to prevent.
        if (isHardStopTrustState(decision.state)) {
            await this.completePublicConnection(result.pending, false).catch(() => {});
            this._logDiagnostic('public-connect-refused', {
                message: `${decision.title}: ${result.target}`,
                state: decision.state
            });
            return { ...pending, connected: false, closed: true };
        }

        if (result.invited === true || isAutomaticTrustState(decision.state)) {
            // A fingerprint-bound one-time invite is already an explicit trust
            // decision. Complete immediately; offering Cancel after the remote
            // server consumed the token would be fake reversibility.
            const completed = await this.completePublicConnection(result.pending, true);
            return { ...pending, ...completed };
        }

        return pending;
    }

    // Resolve a held connection. Accepting also records the pin that turns
    // this server into a "previously trusted" one next time.
    async completePublicConnection(pending, accept, { label = null } = {}) {
        const currentUser = this.users?.api?.getCurrentUser?.() || null;
        const result = await this._postLocalApi('/api/network/public-connect/complete', {
            pending,
            accept: accept === true,
            authorizedByPublicKey: this.crypto?.api?.getPublicKey?.() ?? null,
            authorizedByName: currentUser ? sharedProfile(currentUser, privacy(this.grid)?.settings).name : null
        }, { failure: 'Could not reach the local Grid server' });

        if (accept === true && result.connected && result.summary?.serverPublicKey) {
            if (Array.isArray(result.trustedServers)) {
                this.trustedServers = result.trustedServers;
                this._emit('trusted-servers-changed', {
                    serverPublicKey: result.summary.serverPublicKey,
                    removed: false
                });
            }
            this._logDiagnostic('public-connect', {
                message: `Connected to ${result.target || 'a public Grid server'}`,
                peerId: result.peerId || null
            });
            void this.refreshServerConnections();
        }
        return result;
    }

    // Apply this profile's friends, blocks, and pins to a verified server.
    evaluatePublicServer(summary, { invited = false } = {}) {
        const users = this.users?.api;
        const friendKeys = (users?.getFriends?.() || [])
            .map((friend) => friend?.publicKey)
            .filter(Boolean);
        const blockedKeys = users?.getBlockedUsers?.() || [];
        const peerNames = {};
        for (const friend of users?.getFriends?.() || []) {
            if (friend?.publicKey && friend?.name) peerNames[friend.publicKey] = friend.name;
        }
        return evaluateServerTrust(summary, {
            friendKeys,
            blockedKeys,
            peerNames,
            invited,
            // Resolved through any rotation the handshake verified: a pin is
            // keyed by the identity that was current when it was made, so a
            // server that has since rotated would otherwise read as
            // unrecognized despite months of trust.
            pin: findServerPin(this.trustedServers, summary)
        });
    }

    getTrustedServers() {
        return this.trustedServers;
    }

    getTrustedServer(serverPublicKey) {
        if (!serverPublicKey) return null;
        return this.trustedServers.find((entry) => entry.serverPublicKey === serverPublicKey) || null;
    }

    // Public server pins live on the machine, not in one profile's settings:
    // one accepted server link is shared by every renderer attached here.
    async forgetTrustedServer(serverPublicKey) {
        const result = await this._postLocalApi('/api/server-identity/trust', {
            disallowServers: [serverPublicKey]
        }, { failure: 'Could not revoke that server\'s machine-wide trust' });
        this.trustedServers = Array.isArray(result?.trust?.trustedServers)
            ? result.trust.trustedServers
            : this.trustedServers.filter((entry) => entry.serverPublicKey !== serverPublicKey);
        this._emit('trusted-servers-changed', { serverPublicKey, removed: true });
        return true;
    }

    async _loadTrustedServers() {
        try {
            const identity = await this.getServerIdentity();
            this.trustedServers = Array.isArray(identity?.trustedServers)
                ? identity.trustedServers
                : [];
        } catch (error) {
            console.error('[Network] Failed to load machine-wide trusted servers:', error);
        }
    }

    // ----- machine-local server identity and ownership --------------------
    //
    // These front the host-machine-guarded backend routes. Every mutation is
    // signed by the unlocked profile's own key against a server-issued
    // single-use challenge; the private key never leaves the vault, and only
    // the resulting signed artifact is sent.

    async getServerIdentity() {
        return await this._getLocalApi('/api/server-identity', {
            failure: 'Could not read this server\'s identity'
        });
    }

    async setServerMobileAccess(enabled) {
        const body = { mobileAccess: enabled === true };
        const requestProof = await this._signOwnershipRequest('mobile-access', body);
        const manager = this.grid.profileManager;
        if (!manager?.transport?.saveAppSettings) throw new Error('Server settings are unavailable');
        return manager.transport.saveAppSettings({ ...body, requestProof });
    }

    async listServerProfiles() {
        const requestProof = await this._signOwnershipRequest('profiles-list');
        return this._postLocalApi('/api/profile-administration/list', { requestProof }, { failure: 'Could not list local profiles' });
    }

    async setServerGuestProfilesAllowed(allowed) {
        const body = { guestProfilesAllowed: allowed === true };
        const requestProof = await this._signOwnershipRequest('guest-access', body);
        return this._postLocalApi('/api/profile-administration/guest-access', { ...body, requestProof },
            { failure: 'Could not change guest profile access' });
    }

    async administerServerProfile(operation) {
        const requestProof = await this._signOwnershipRequest('profiles-update', operation);
        return this._postLocalApi('/api/profile-administration/update', { operation, requestProof }, { failure: 'Could not update the local profile' });
    }

    async recoverServerIdentity(confirm) {
        return await this._postLocalApi('/api/server-identity/recover', { confirm }, {
            failure: 'Could not recover this server identity'
        });
    }

    // Every ownership operation needs a signing identity; without one the
    // failure should name the cause rather than surface as a TypeError from
    // whichever call happened to reach for `sign` first.
    _requireSigningProfile() {
        const api = this.crypto?.api;
        if (!api?.sign || !api.getPublicKey?.()) {
            throw new Error('Unlock a profile before changing server ownership');
        }
        return api;
    }


    _requireFullOwnershipProfile() {
        const session = this.grid.profileManager?.getSession?.()
            ?? globalThis.window?.gridProfileSession
            ?? null;
        if (session?.isGuest === true) {
            throw new Error(
                'Turn this guest into a Full Profile before owning or changing a public Grid server');
        }
        return this._requireSigningProfile();
    }

    async _signOwnershipRequest(action, body = null) {
        const crypto = this._requireSigningProfile();
        const { challenge } = await this._postLocalApi('/api/server-identity/challenge', {}, {
            failure: 'Could not start an ownership request'
        });
        // Field order is the canonicalization on both sides; do not reorder.
        const signed = await crypto.sign({
            type: 'grid-server-ownership-request-v1',
            action,
            challenge,
            at: Date.now(),
            body
        });
        return { data: signed.data, signature: signed.signature, signer: signed.signer };
    }

    async claimServer({ validityMs = 90 * 24 * 60 * 60 * 1000 } = {}) {
        const crypto = this._requireFullOwnershipProfile();
        const identity = await this.getServerIdentity();
        const ownerPublicKey = crypto.getPublicKey();
        const existing = identity.claim?.claim;
        const issuedAt = Date.now();
        const claim = {
            type: 'grid-server-ownership-v1',
            serverPublicKey: identity.serverPublicKey,
            ownerPublicKey,
            generation: existing?.ownerPublicKey === ownerPublicKey ? existing.generation : 1,
            issuedAt,
            validUntil: issuedAt + validityMs
        };
        const signed = await crypto.sign(claim);
        const requestProof = await this._signOwnershipRequest('claim', {
            claimHash: await this._sha256Hex(JSON.stringify(claim))
        });
        return await this._postLocalApi('/api/server-identity/claim', {
            claim, ownerSignature: signed.signature, requestProof
        }, { failure: 'Could not claim this server' });
    }

    async revokeServerClaim() {
        this._requireFullOwnershipProfile();
        const identity = await this.getServerIdentity();
        const claim = identity.claim?.claim;
        if (!claim) throw new Error('This server has no ownership claim to revoke');
        const crypto = this._requireSigningProfile();
        const revocation = {
            type: 'grid-server-ownership-revocation-v1',
            serverPublicKey: claim.serverPublicKey,
            ownerPublicKey: claim.ownerPublicKey,
            generation: claim.generation,
            at: Date.now()
        };
        const signed = await crypto.sign(revocation);
        const requestProof = await this._signOwnershipRequest('revoke', {
            revocationHash: await this._sha256Hex(JSON.stringify(revocation))
        });
        return await this._postLocalApi('/api/server-identity/revoke', {
            revocation, ownerSignature: signed.signature, requestProof
        }, { failure: 'Could not revoke the ownership claim' });
    }

    async transferServerOwnership(toOwnerPublicKey) {
        this._requireFullOwnershipProfile();
        if (!/^04[0-9a-f]{128}$/i.test(String(toOwnerPublicKey || ''))) {
            throw new Error('Enter the new owner\'s full profile public key');
        }
        const identity = await this.getServerIdentity();
        const claim = identity.claim?.claim;
        if (!claim) throw new Error('This server has no owner to transfer from');
        const crypto = this._requireSigningProfile();
        const transfer = {
            type: 'grid-server-ownership-transfer-v1',
            serverPublicKey: claim.serverPublicKey,
            fromOwnerPublicKey: claim.ownerPublicKey,
            toOwnerPublicKey: String(toOwnerPublicKey).toLowerCase(),
            generation: claim.generation + 1,
            at: Date.now()
        };
        const signed = await crypto.sign(transfer);
        const requestProof = await this._signOwnershipRequest('transfer', {
            transferHash: await this._sha256Hex(JSON.stringify(transfer))
        });
        return await this._postLocalApi('/api/server-identity/transfer', {
            transfer, ownerSignature: signed.signature, requestProof
        }, { failure: 'Could not start the ownership transfer' });
    }

    async acceptServerOwnership({ validityMs = 90 * 24 * 60 * 60 * 1000 } = {}) {
        this._requireFullOwnershipProfile();
        const identity = await this.getServerIdentity();
        const pending = identity.pendingTransfer?.transfer;
        if (!pending) throw new Error('This server has no pending ownership transfer');
        const crypto = this._requireSigningProfile();
        const ownerPublicKey = crypto.getPublicKey();
        if (ownerPublicKey !== pending.toOwnerPublicKey) {
            throw new Error('This transfer names a different profile');
        }
        const issuedAt = Date.now();
        const claim = {
            type: 'grid-server-ownership-v1',
            serverPublicKey: pending.serverPublicKey,
            ownerPublicKey,
            generation: pending.generation,
            issuedAt,
            validUntil: issuedAt + validityMs
        };
        const signed = await crypto.sign(claim);
        const requestProof = await this._signOwnershipRequest('transfer-accept', {
            claimHash: await this._sha256Hex(JSON.stringify(claim))
        });
        return await this._postLocalApi('/api/server-identity/transfer-accept', {
            claim, ownerSignature: signed.signature, requestProof
        }, { failure: 'Could not accept the ownership transfer' });
    }


    async cancelServerOwnershipTransfer() {
        this._requireFullOwnershipProfile();
        const identity = await this.getServerIdentity();
        const transfer = identity.pendingTransfer?.transfer;
        if (!transfer) throw new Error('This server has no pending ownership transfer');
        const requestProof = await this._signOwnershipRequest('transfer-cancel', {
            transferHash: await this._sha256Hex(JSON.stringify({
                type: 'grid-server-ownership-transfer-v1',
                serverPublicKey: transfer.serverPublicKey,
                fromOwnerPublicKey: transfer.fromOwnerPublicKey,
                toOwnerPublicKey: transfer.toOwnerPublicKey,
                generation: transfer.generation,
                at: transfer.at
            }))
        });
        return await this._postLocalApi('/api/server-identity/transfer-cancel', {
            requestProof
        }, { failure: 'Could not cancel the ownership transfer' });
    }

    async rotateServerIdentity() {
        this._requireFullOwnershipProfile();
        const requestProof = await this._signOwnershipRequest('rotate');
        const result = await this._postLocalApi('/api/server-identity/rotate', { requestProof }, {
            failure: 'Could not rotate this server\'s identity'
        });
        // The old claim named the retired key, so the owner immediately signs
        // a fresh one. Do not hide this failure: the identity has changed and
        // the operator must know if the server is now advertising unclaimed.
        try {
            await this.claimServer();
        } catch (error) {
            throw new Error(
                `Server identity rotated, but the new ownership claim failed: ${error.message}. `
                + 'Open This Grid server and claim it again before sharing it.'
            );
        }
        return result;
    }

    async resetServerIdentity(confirm) {
        return await this._postLocalApi('/api/server-identity/reset', {
            confirm, requestProof: await this._signOwnershipRequest('reset', { confirm })
        }, { failure: 'Could not reset this server\'s identity' });
    }

    async createPairingInvite() {
        return await this._postLocalApi('/api/server-identity/invite', {}, {
            failure: 'Could not create a pairing invite'
        });
    }

    // Push this profile's blocked identities down to the listener.
    //
    // Blocking is a profile-level decision, but the public listener runs at
    // the machine level and accepts connections whether or not anyone is
    // looking. Without this the listening side of a block does nothing: a
    // blocked owner's server could still open an inbound link, which is
    // exactly what a user who blocked them would not expect. Failures are
    // swallowed — a server too old for the route, or a profile that never
    // blocked anyone, must not break connecting.
    // Renew this profile's own server claim when it is close to lapsing.
    //
    // Only the owning profile can sign one, and its key is only in memory
    // while that profile is unlocked — so unlock is the moment to do it.
    // Everything here fails quietly on purpose: a profile that owns no
    // server, a renderer that is not on the host machine, and a standalone
    // page all reach this and none of them has anything to renew.
    async refreshOwnedServerClaim({ now = Date.now() } = {}) {
        const ownerPublicKey = this.crypto?.api?.getPublicKey?.();
        if (!ownerPublicKey) return null;

        let identity;
        try {
            identity = await this.getServerIdentity();
        } catch {
            return null;
        }
        if (this._destroyed) return null;
        const claim = identity?.claim?.claim;
        if (!claim || claim.ownerPublicKey !== ownerPublicKey) return null;

        // Renew inside the last stretch of the window, or a third of the
        // window for claims issued with a short validity — whichever is
        // longer, so a short-lived claim still gets renewed in good time
        // rather than only in its final fortnight.
        const validity = Number(claim.validUntil) - Number(claim.issuedAt);
        const remaining = Number(claim.validUntil) - now;
        if (!Number.isFinite(remaining)) return null;
        const threshold = Math.max(
            CLAIM_REFRESH_WINDOW_MS,
            Number.isFinite(validity) && validity > 0 ? validity / 3 : 0
        );
        if (remaining > threshold) return null;

        try {
            const renewed = await this.claimServer();
            if (this._destroyed) return renewed;
            this._logDiagnostic('server-claim-refreshed', {
                message: remaining <= 0
                    ? 'Renewed this server\'s expired ownership claim'
                    : 'Renewed this server\'s ownership claim before it expires'
            });
            return renewed;
        } catch {
            // A non-host renderer cannot sign for this machine, and should
            // not nag about it.
            return null;
        }
    }

    async setPublicMeshSettings(settings) {
        const url = this._localApiUrl('/api/app-settings');
        let response;
        let payload = null;
        try {
            response = await fetch(url, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ publicMesh: settings })
            });
            payload = await response.json().catch(() => null);
        } catch {
            throw new Error('Could not reach the local Grid server');
        }
        if (!response.ok) throw new Error(payload?.error || 'Could not change the public mesh setting');
        return payload;
    }

    async _sha256Hex(text) {
        const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
        return Array.from(new Uint8Array(digest))
            .map((byte) => byte.toString(16).padStart(2, '0'))
            .join('');
    }

    _startLatencySampling() {
        this._stopLatencySampling();
        this._sendLatencyPing();
        this.pingInterval = setInterval(() => this._sendLatencyPing(), this.pingFrequencyMs);
    }

    _stopLatencySampling() {
        if (this.pingInterval) {
            clearInterval(this.pingInterval);
            this.pingInterval = null;
        }
        this.inflightPings.forEach((record) => clearTimeout(record.timeout));
        this.inflightPings.clear();
    }

    _sendLatencyPing() {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
        if (this.panelUI && Date.now() - this._lastLanCheckAt >= 10000) void this._refreshLanDiscovery();
        if (this.panelUI?.hasConnectionPanels() && Date.now() - this._lastConnectionsCheckAt >= 5000) {
            void this.refreshServerConnections();
        }

        const id = `ping-${Date.now()}-${Math.random().toString(36).substr(2, 5)}`;
        const sentAt = Date.now();
        const timeout = setTimeout(() => this._handlePingTimeout(id), this.pingTimeoutMs);
        this.inflightPings.set(id, { sentAt, timeout });
        this.totalPings += 1;

        this.send({
            type: 'latency-ping',
            id,
            sentAt
        });
    }

    _handleLatencyPong(msg, receivedAt = Date.now()) {
        const record = this.inflightPings.get(msg.id);
        if (record) {
            clearTimeout(record.timeout);
            this.inflightPings.delete(msg.id);
        }

        if (!record) return;

        const latency = Math.max(0, receivedAt - record.sentAt);
        this.metrics.latencyMs = latency;
        this.latencySamples.push(latency);
        if (this.latencySamples.length > 20) this.latencySamples.shift();
        this._recordLatencySample(latency, receivedAt);

        const nextClockId = normalizeClockId(msg.clockId);
        if (this.clockId && this.clockId !== nextClockId) {
            // Never blend samples from two server lifetimes or LAN servers.
            this._resetNetworkClock();
        }
        const clockSample = nextClockId && computeNetworkClockSample({
            clientSentAt: record.sentAt,
            serverReceivedAt: msg.serverReceivedAt,
            serverSentAt: msg.serverSentAt,
            clientReceivedAt: receivedAt
        }, {
            maxRoundTripMs: this.pingTimeoutMs,
            maxAbsOffsetMs: NETWORK_CLOCK_LIMITS.maxAbsOffsetMs
        });
        if (clockSample) {
            this.clockId = nextClockId;
            this._recordClockSample(clockSample, receivedAt);
        }

        // Calculate jitter as average delta between samples
        if (this.latencySamples.length > 1) {
            let totalDelta = 0;
            for (let i = 1; i < this.latencySamples.length; i++) {
                totalDelta += Math.abs(this.latencySamples[i] - this.latencySamples[i - 1]);
            }
            this.metrics.jitterMs = Math.round(totalDelta / (this.latencySamples.length - 1));
        }

        this.metrics.packetLoss = this.totalPings
            ? Math.min(100, Math.max(0, Math.round((this.lostPings / this.totalPings) * 100)))
            : 0;

        this._updateHealthFromMetrics();
    }

    _recordClockSample(sample, receivedAt = Date.now()) {
        this.clockSamples.push({ ...sample, receivedAt });
        if (this.clockSamples.length > NETWORK_CLOCK_LIMITS.maxSamples) {
            this.clockSamples.splice(0, this.clockSamples.length - NETWORK_CLOCK_LIMITS.maxSamples);
        }

        // The lowest-delay observation has the smallest unknown asymmetric
        // network component, matching the clock-filter step used by NTP.
        const best = this.clockSamples.reduce((selected, candidate) => (
            !selected || candidate.rttMs <= selected.rttMs ? candidate : selected
        ), null);
        this.clockOffsetMs = best?.offsetMs ?? 0;
        this.clockRttMs = best?.rttMs ?? null;
        this.clockLastSampleAt = receivedAt;
        this.clockLastSampleMonotonicAt = monotonicNow();
    }

    _hasFreshNetworkClock() {
        return this.clockSamples.length > 0
            && Number.isFinite(this.clockLastSampleMonotonicAt)
            && monotonicNow() - this.clockLastSampleMonotonicAt
                <= NETWORK_CLOCK_LIMITS.maxSampleAgeMs;
    }

    getNetworkTime(localNow = Date.now()) {
        if (!Number.isFinite(localNow)) return null;
        if (!this._hasFreshNetworkClock()) return localNow;
        return localNow + this.clockOffsetMs;
    }

    getNetworkClockId() {
        return this._hasFreshNetworkClock() ? this.clockId : null;
    }

    getClockDiagnostics() {
        const synchronized = this._hasFreshNetworkClock();
        return {
            synchronized,
            clockId: this.getNetworkClockId(),
            offsetMs: synchronized ? this.clockOffsetMs : 0,
            rttMs: synchronized ? this.clockRttMs : null,
            sampleCount: this.clockSamples.length,
            lastSampleAt: this.clockLastSampleAt
        };
    }

    _handlePingTimeout(id) {
        if (this.inflightPings.has(id)) {
            this.inflightPings.delete(id);
            this.lostPings += 1;
            this.metrics.packetLoss = this.totalPings
                ? Math.min(100, Math.max(0, Math.round((this.lostPings / this.totalPings) * 100)))
                : 0;
            this._recordLatencySample(null);
            this._logDiagnostic('ping-timeout', {
                message: `Latency probe timed out after ${this.pingTimeoutMs} ms`
            });
            this._updateHealthFromMetrics();
        }
    }

    // One point per probe for the diagnostics sparkline. A null reading is a
    // lost probe and is drawn as a gap rather than interpolated over.
    _recordLatencySample(ms, at = Date.now()) {
        this.latencyHistory.push({ at, ms: Number.isFinite(ms) ? ms : null });
        const overflow = this.latencyHistory.length - DIAGNOSTICS_LIMITS.latencyHistory;
        if (overflow > 0) this.latencyHistory.splice(0, overflow);
    }

    // Send one probe outside the sampling interval (diagnostics "Probe now").
    // Reads OPEN off globalThis like retryConnection() reads CLOSED, so a
    // mocked socket stays usable where there is no WebSocket constructor.
    probeNow() {
        const openState = globalThis.WebSocket?.OPEN ?? 1;
        if (!this.ws || this.ws.readyState !== openState) return false;
        this._sendLatencyPing();
        return true;
    }

    getLatencyStats() {
        const history = this.latencyHistory.map((sample) => ({ ...sample }));
        return {
            ...summarizeLatencySamples(history),
            history,
            last: this.metrics.latencyMs,
            jitterMs: this.metrics.jitterMs,
            packetLoss: this.metrics.packetLoss,
            probesSent: this.totalPings,
            probesLost: this.lostPings,
            probesInflight: this.inflightPings.size,
            intervalMs: this.pingFrequencyMs,
            timeoutMs: this.pingTimeoutMs
        };
    }

    getTrafficStats(now = Date.now()) {
        const bucket = (source) => ({
            messages: source.messages,
            bytes: source.bytes,
            types: [...source.types.entries()]
                .map(([type, entry]) => ({ type, ...entry }))
                .sort((a, b) => b.bytes - a.bytes
                    || b.messages - a.messages
                    || a.type.localeCompare(b.type))
        });

        return {
            since: this.traffic.since,
            elapsedMs: Math.max(0, now - this.traffic.since),
            sent: bucket(this.traffic.sent),
            received: bucket(this.traffic.received)
        };
    }

    resetTraffic() {
        this.traffic = createTrafficCounters();
        this._renderDiagnostics();
    }

    getConnectionInfo(now = Date.now()) {
        const endpoint = this.connectionEndpoint || {};
        const readyState = this.ws ? this.ws.readyState : null;

        return {
            status: this.connectionStatus,
            health: this.connectionHealth,
            url: endpoint.url || null,
            protocol: endpoint.protocol || null,
            host: endpoint.host || null,
            port: endpoint.port ?? null,
            clientId: this.clientId,
            discoverable: this.discoverable,
            discoverabilityUnavailable: this.discoverabilityUnavailable === true,
            readyState,
            readyStateLabel: describeReadyState(readyState),
            connectedAt: this.connectedAt,
            uptimeMs: this.connectedAt ? Math.max(0, now - this.connectedAt) : null,
            sessionCount: this.sessionCount,
            reconnectAttempts: this.metrics.reconnectAttempts,
            reconnectDelayMs: this.reconnectDelay,
            nextReconnectAt: this.nextReconnectAt,
            lastDisconnect: this.metrics.lastDisconnect,
            lastError: this.metrics.lastError,
            bufferedBytes: Number.isFinite(this.ws?.bufferedAmount) ? this.ws.bufferedAmount : 0,
            peerCount: this.peers.length,
            verifiedPeerCount: this.verifiedPeers.size,
            blockedPeerCount: this.blockedPeers.size,
            recentCount: this.recentConnections.length,
            online: typeof navigator === 'undefined' ? null : navigator.onLine !== false
        };
    }

    clearDiagnosticsLog() {
        this.diagnosticsLog = [];
        this._renderDiagnostics();
    }

    _updateHealthFromMetrics() {
        let nextHealth = this.connectionHealth;
        const degraded = (this.metrics.latencyMs ?? 0) > 250 ||
            this.metrics.jitterMs > 50 ||
            this.metrics.packetLoss > 5;

        if (['connecting', 'reconnecting', 'disconnected'].includes(this.connectionStatus)) {
            nextHealth = 'reconnecting';
        } else {
            nextHealth = degraded ? 'unstable' : 'good';
            if (degraded && this.connectionStatus === 'connected') {
                this._setStatus('unstable', { skipHealth: true });
            } else if (!degraded && this.connectionStatus === 'unstable') {
                this._setStatus('connected', { skipHealth: true });
            }
        }

        this.connectionHealth = nextHealth;
        this._emit('metrics', { ...this.metrics, health: this.connectionHealth });
        this._updateStatusWidget();
        this._renderDiagnostics();
    }

    _logDiagnostic(type, details = {}) {
        this.diagnosticsLog.unshift({
            type,
            timestamp: Date.now(),
            ...details
        });
        if (this.diagnosticsLog.length > DIAGNOSTICS_LIMITS.log) {
            this.diagnosticsLog = this.diagnosticsLog.slice(0, DIAGNOSTICS_LIMITS.log);
        }
        this._renderDiagnostics();
    }

    _wireVoiceQuality() {
        const voice = this.grid.modules.get('core.voice');
        if (!voice?.api?.on) {
            setTimeout(() => this._wireVoiceQuality(), 2000);
            return;
        }
        voice.api.on('quality-update', ({ peerId, quality, metrics }) => {
            this._setPeerQuality(peerId, quality, metrics);
        });
    }

    _setPeerQuality(peerId, quality, metrics = {}) {
        this.peerQuality.set(peerId, { quality, metrics });
        this._renderPeerList();
    }

    // Disconnect from a specific peer
    disconnectPeer(peerId) {
        this.send({
            type: 'disconnect-peer',
            targetId: peerId
        });

        // NOTE: We no longer add to blockedPeers here.
        // Disconnect is temporary; use blockPeer() for permanent blocking.

        // Remove peer from local list immediately for responsive UI
        const peer = this.peers.find(p => p.id === peerId);
        if (peer?.publicKey && !this.blockedPeers.has(peer.publicKey)) this.disconnectedPeers.add(peer.publicKey);
        this.peers = this.peers.filter(p => p.id !== peerId);

        // Remove from verified peers cache
        if (peer?.publicKey) {
            this.verifiedPeers.delete(peer.publicKey);
        }

        // Add to recent connections before removing
        if (peer) {
            this._addRecentConnection(peer);
        }
        this.peerQuality.delete(peerId);

        this._updateRemoteUsers();
        this._renderPeerList();
        this._logDiagnostic('peer-disconnected', {
            message: `Disconnected ${peer?.name || peerId}`,
            peerId
        });
        this._emit('peer-disconnected', peer || { id: peerId });
    }

    async reconnectPeer(publicKey) {
        if (this._destroyed || !this.discoverable) throw new Error('Turn on Discoverable before reconnecting to a peer.');
        if (!publicKey || this.blockedPeers.has(publicKey)) throw new Error('Unblock this user before reconnecting.');
        if (this.peers.some(peer => peer.publicKey === publicKey && peer.publicKeyVerified === true)) return true;
        if (!this.ws || this.ws.readyState !== 1) throw new Error('Reconnect to your Grid server first.');
        const existing = [...this._peerReconnects.values()].find(item => item.publicKey === publicKey);
        if (existing) return existing.promise;
        if (this._peerReconnects.size >= 20) throw new Error('Other reconnect requests are still waiting.');
        const requestId = `reconnect-${++this._peerReconnectSequence}`;
        let resolve;
        const promise = new Promise(done => { resolve = done; });
        const timer = setTimeout(() => {
            this._peerReconnects.delete(requestId);
            resolve(false);
        }, 4000);
        this._peerReconnects.set(requestId, { publicKey, promise, resolve, timer });
        this.send({ type: 'reconnect-peer', requestId, targetPublicKey: publicKey });
        return promise;
    }

    // Block a peer permanently (uses publicKey for identity persistence)
    blockPeer(peer) {
        const publicKey = peer.publicKey || peer.id;
        if (!publicKey) return;

        this.blockedPeers.add(publicKey);
        if (peer.id) this.blockedRoutes.set(peer.id, publicKey);
        privacy(this.grid)?.accepted.delete('calls:' + publicKey);
        privacy(this.grid)?.accepted.delete('messages:' + publicKey);
        if (!this.users?.friends?.blockedUsers?.has(publicKey)) this.users?.api?.blockUser?.(publicKey);
        this.disconnectedPeers.delete(publicKey);
        console.log(`[Network] Blocked peer: ${publicKey}`);
        this._logDiagnostic('peer-blocked', {
            message: `Blocked ${peer.name || publicKey.slice(0, 12)}`
        });

        // Also disconnect them immediately if they have an active session
        if (peer.id) {
            this.disconnectPeer(peer.id);
        }

        // Persist blocked list
        this._saveBlockedPeers();
    }

    // Unblock a peer
    unblockPeer(publicKey) {
        if (!this.blockedPeers.delete(publicKey)) return false;
        this.users?.api?.unblockUser?.(publicKey);
        console.log(`[Network] Unblocked peer: ${publicKey}`);
        this._logDiagnostic('peer-unblocked', {
            message: `Unblocked ${String(publicKey).slice(0, 12)}`
        });
        this._saveBlockedPeers();
        return true;
    }

    // Get list of blocked peers
    getBlockedPeers() {
        return Array.from(this.blockedPeers);
    }

    // Add a peer to recent connections list
    _addRecentConnection(peer) {
        if (!peer || !peer.publicKey) return;

        // Remove existing entry if present
        this.recentConnections = this.recentConnections.filter(
            p => p.publicKey !== peer.publicKey
        );

        // Add to front of list
        this.recentConnections.unshift({
            name: peer.name || 'Unknown',
            publicKey: peer.publicKey,
            machineId: peer.machineId,
            lastSeen: Date.now()
        });

        // Cap at 20 entries
        if (this.recentConnections.length > 20) {
            this.recentConnections = this.recentConnections.slice(0, 20);
        }

        // Persist
        this._saveRecentConnections();
    }

    // Save recent connections to storage. Debounced: a peer-left storm (mesh
    // churn) must not turn into hundreds of storage requests per second —
    // that exhausts the browser's network stack and takes the whole tab down.
    _saveRecentConnections() {
        if (this._recentSaveTimer) return;

        this._recentSaveTimer = setTimeout(async () => {
            this._recentSaveTimer = null;
            const storage = this.grid.modules.get('core.storage');
            if (!storage?.api?.setUserSetting) return;

            try {
                await storage.api.setUserSetting('recentConnections', this.recentConnections);
            } catch (e) {
                console.error('[Network] Failed to save recent connections:', e);
            }
        }, 2000);
    }

    // Load recent connections from storage
    async _loadRecentConnections() {
        const storage = this.grid.modules.get('core.storage');
        if (!storage?.api?.getUserSettings) return;

        try {
            const settings = await storage.api.getUserSettings();
            if (Array.isArray(settings.recentConnections)) {
                this.recentConnections = settings.recentConnections;
            }
        } catch (e) {
            console.error('[Network] Failed to load recent connections:', e);
        }
    }

    // Get recent connections
    getRecentConnections() {
        return this.recentConnections;
    }

    getPeerQuality(peerId = null) {
        if (peerId) return this.peerQuality.get(peerId) || null;
        return Array.from(this.peerQuality.entries()).map(([id, data]) => ({
            peerId: id,
            ...data
        }));
    }

    // Build context menu items for a peer (shared helper for all UI components)
    buildPeerContextMenu(peer, options = {}) {
        const peerName = peer.name || peer.machineId?.substr(0, 8) || 'Unknown';
        const publicKey = peer.publicKey || peer.machineId || peer.id;
        const ui = this.ui?.api;
        const { onAction } = options; // Optional callback after actions

        const menuItems = [
            { header: peerName },
            { separator: true },
            {
                label: 'View Profile',
                icon: 'grid:profile',
                action: () => {
                    // Live lookup: core.ui can hot-swap under this closure.
                    const liveUi = this.grid.modules.get('core.ui')?.api;
                    if (liveUi?.showUserProfile) {
                        liveUi.showUserProfile(publicKey);
                    } else {
                        ui?.showNotification?.(`Profile: ${peerName}`, 3000);
                    }
                    onAction?.('view-profile');
                }
            },
            {
                label: 'Enter Layer',
                icon: 'grid:exit',
                submenu: this._buildEnterLayerSubmenu(publicKey, onAction)
            },
            {
                label: 'Permissions',
                icon: 'grid:permission',
                submenu: this._buildPermissionsSubmenu(publicKey, peerName)
            },
            { separator: true },
            {
                label: 'Send Message',
                icon: 'grid:messages',
                action: () => {
                    // Resolve this entry point live so the menu remains valid
                    // when core.ui hot-swaps.
                    const liveUi = this.grid.modules.get('core.ui')?.api;
                    if (!peer.publicKey) {
                        liveUi?.showNotification?.('This peer has no messaging identity yet', 2500);
                        onAction?.('send-message');
                        return;
                    }
                    const opened = liveUi?.openChat?.({
                        type: 'dm',
                        publicKey: peer.publicKey,
                        title: peerName
                    });
                    if (!opened) liveUi?.showNotification?.('Chat is not available yet', 2000);
                    onAction?.('send-message');
                }
            },
            {
                label: 'Ping',
                icon: 'grid:network',
                action: () => {
                    // Find peer by publicKey if we only have that
                    let targetPeer = peer;
                    if (!peer.id && peer.publicKey) {
                        targetPeer = this.peers.find(p => p.publicKey === peer.publicKey);
                    }
                    if (targetPeer?.id) {
                        this._pingPeer(targetPeer);
                    } else {
                        ui?.showNotification?.(`Cannot ping ${peerName}`, 2000);
                    }
                    onAction?.('ping');
                }
            },
            {
                label: 'Mute',
                icon: 'grid:volumeOff',
                action: () => {
                    ui?.showNotification?.(`Muted ${peerName}`, 2000);
                    onAction?.('mute');
                }
            },
            { separator: true },
            {
                label: 'Block User',
                icon: 'grid:ban',
                action: () => {
                    this.grid.modules.get('core.users')?.api?.blockUser?.(publicKey);
                    this.blockPeer(peer);
                    ui?.showNotification?.(`Blocked ${peerName}`, 2000);
                    onAction?.('block');
                }
            },
            {
                label: this.peers.some(item => item.id === peer.id || item.publicKey === peer.publicKey) ? 'Disconnect' : 'Reconnect',
                icon: 'grid:disconnect',
                action: async () => {
                    const active = this.peers.find(item => item.id === peer.id || item.publicKey === peer.publicKey);
                    if (!active && peer.publicKey) {
                        try {
                            const connected = await this.reconnectPeer(peer.publicKey);
                            ui?.showNotification?.(connected ? `Reconnected to ${peerName}` : `${peerName} is not currently discoverable on your connected servers.`, 3000);
                        } catch (error) { ui?.showNotification?.(error.message, 3000); }
                        onAction?.('reconnect');
                        return;
                    }
                    // Find peer by publicKey if we only have that
                    let targetPeer = peer;
                    if (!peer.id && peer.publicKey) {
                        console.log(`[Network] Looking for peer with publicKey: ${peer.publicKey}`);
                        console.log(`[Network] Available peers:`, this.peers.map(p => ({ id: p.id, publicKey: p.publicKey })));
                        targetPeer = this.peers.find(p => p.publicKey === peer.publicKey);
                    }

                    if (targetPeer?.id) {
                        this.disconnectPeer(targetPeer.id);
                        ui?.showNotification?.(`Disconnected from ${peerName}`, 2000);
                    } else {
                        // Even if we can't find by id, emit the disconnect event with publicKey
                        // so the avatar gets removed
                        console.log(`[Network] Peer not found in active peers, emitting disconnect anyway`);
                        this._emit('peer-disconnected', { publicKey: peer.publicKey, name: peerName });
                        ui?.showNotification?.(`Disconnected from ${peerName}`, 2000);
                    }
                    onAction?.('disconnect');
                }
            }
        ];

        return { menuItems, peerName, publicKey };
    }

    // Build the per-peer Permissions submenu: one entry per owned layer,
    // each with a level submenu (None/Viewer/Editor/Admin + Kick).
    _buildPermissionsSubmenu(publicKey, peerName) {
        const permissions = this.grid.modules.get('core.permissions');
        const spaces = this.grid.modules.get('core.spaces');
        const users = this.grid.modules.get('core.users');
        const ui = this.ui?.api;

        if (!permissions || !spaces || !users) {
            return [{ label: 'Permissions unavailable', disabled: true }];
        }

        const currentUser = users.api.getCurrentUser?.();
        const activeLayer = spaces.api.getActiveLayer?.() ?? 0;
        const levelNames = ['None', 'Viewer', 'Editor', 'Admin', 'Owner'];

        // Only layers the local user owns can be granted on
        const ownedLayers = (spaces.api.listLayers?.() || [])
            .filter(l => !l.owner || l.owner === currentUser?.publicKey);

        if (!ownedLayers.length) {
            return [{ label: 'No owned layers', disabled: true }];
        }

        return ownedLayers.map(layer => {
            const currentLevel = permissions.api.getLevel?.(publicKey, layer.id) || 0;

            const setLevel = (level) => () => {
                if (level === 0) {
                    permissions.api.disallowUser?.(publicKey, layer.id);
                    permissions.api.revoke?.(publicKey, layer.id);
                    ui?.showNotification?.(`Removed ${peerName} from ${layer.name}`);
                } else {
                    permissions.api.allowUser?.(publicKey, layer.id);
                    permissions.api.grant?.(publicKey, level, layer.id);
                    ui?.showNotification?.(`${peerName}: ${levelNames[level]} on ${layer.name}`);
                }
            };

            return {
                label: `${layer.name}${layer.id === activeLayer ? ' (current)' : ''} · ${levelNames[currentLevel]}`,
                icon: currentLevel > 0 ? 'grid:lockOpen' : 'grid:lock',
                submenu: [
                    { header: `${peerName} · ${layer.name}` },
                    { label: 'None (Revoke Access)', icon: currentLevel === 0 ? 'grid:check' : null, action: setLevel(0) },
                    { separator: true },
                    { label: 'Viewer (Can View Only)', icon: currentLevel === 1 ? 'grid:check' : null, action: setLevel(1) },
                    { label: 'Editor (Can Spawn/Modify)', icon: currentLevel === 2 ? 'grid:check' : null, action: setLevel(2) },
                    { label: 'Admin (Can Manage Space)', icon: currentLevel === 3 ? 'grid:check' : null, action: setLevel(3) },
                    { separator: true },
                    {
                        label: 'Kick From Layer Now',
                        icon: 'grid:userRemove',
                        action: () => {
                            const kicked = spaces.api.kickVisitor?.(publicKey, layer.id);
                            ui?.showNotification?.(kicked
                                ? `Kicked ${peerName} from ${layer.name}`
                                : `${peerName} is not reachable`);
                        }
                    }
                ]
            };
        });
    }

    // Build submenu for entering a user's layers
    _buildEnterLayerSubmenu(publicKey, onAction) {
        const spaces = this.grid.modules.get('core.spaces');
        const ui = this.ui?.api;

        // Only the owner's signed, requester-filtered catalog supplies targets.
        // Presence from older peers may include private layers; never use it or
        // guess layer IDs when a catalog is empty or has not arrived yet.
        spaces?.api?.refreshNetworkLayers?.();
        const layers = (spaces?.api?.listNetworkLayers?.() || [])
            .filter(layer => layer.ownerPublicKey === publicKey);
        if (!layers.length) {
            return [{ label: 'No accessible layers', disabled: true }];
        }

        return layers.map(layer => {
            const layerName = layer.name || `Layer ${layer.id}`;
            return {
                label: layerName,
                icon: layer.id === 0 ? 'grid:home' : 'grid:folder',
                action: async () => {
                    console.log(`[Network] Attempting to enter ${layerName} (layer ${layer.id}) for user ${publicKey?.slice(0, 8)}...`);
                    if (spaces?.api?.enterUserLayer) {
                        try {
                            const entered = await spaces.api.enterUserLayer(publicKey, layer.id);
                            if (entered) {
                                ui?.showNotification?.(`Entered ${layerName}`);
                            }
                        } catch (error) {
                            console.error(`[Network] Failed to enter ${layerName}:`, error);
                            ui?.showNotification?.(`Failed to enter ${layerName}`);
                        }
                    } else {
                        console.error('[Network] enterUserLayer API not available');
                    }
                    onAction?.('enter-layer', layer.id);
                }
            };
        });
    }

    // Save discoverable preference to grid_data
    async _saveDiscoverableSetting(value) {
        const storage = this.grid.modules.get('core.storage');
        if (!storage?.api?.setUserSetting) return;

        try {
            if (await storage.api.setUserSetting('discoverable', value) === false) return false;
            return true;
        } catch (e) {
            console.error('[Network] Failed to save discoverable setting:', e);
        }
    }

    // Load discoverable preference from grid_data
    async _loadDiscoverableSetting() {
        const storage = this.grid.modules.get('core.storage');
        if (!storage?.api?.readUserSettings) return null;

        try {
            const { settings, failed } = await storage.api.readUserSettings();
            // Settings that did not load are not permission to announce this
            // session. A profile that stored "hidden" — or was launched with
            // --hidden, which the picker refuses to enter without saving —
            // must not come back discoverable because storage hiccuped.
            if (failed) return this._hideForUnreadableSettings();
            return settings.discoverable;
        } catch (e) {
            console.error('[Network] Failed to load discoverable setting:', e);
            return this._hideForUnreadableSettings();
        }
    }

    // Being hidden looks exactly like the LAN not finding anyone, so this state
    // says so out loud rather than leaving the user to debug their firewall.
    _hideForUnreadableSettings() {
        console.warn('[Network] Stored settings unavailable; staying hidden this session');
        this.discoverabilityUnavailable = true;
        return false;
    }

    // Save blocked peers to grid_data
    async _saveBlockedPeers() {
        const storage = this.grid.modules.get('core.storage');
        if (!storage?.api?.setUserSetting) return;

        try {
            await storage.api.setUserSetting('blockedPeers', Array.from(this.blockedPeers));
            console.log(`[Network] Blocked peers saved: ${this.blockedPeers.size} peers`);
        } catch (e) {
            console.error('[Network] Failed to save blocked peers:', e);
        }
    }

    // Load blocked peers from grid_data
    async _loadBlockedPeers() {
        const storage = this.grid.modules.get('core.storage');
        if (!storage?.api?.getUserSettings) return;

        try {
            const settings = await storage.api.getUserSettings();
            if (Array.isArray(settings.blockedPeers)) {
                this.blockedPeers = new Set(settings.blockedPeers);
                console.log(`[Network] Loaded ${this.blockedPeers.size} blocked peers`);
            }
        } catch (e) {
            console.error('[Network] Failed to load blocked peers:', e);
        }
    }
}
