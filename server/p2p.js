// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.

import dgram from 'dgram';
import { WebSocket, WebSocketServer } from 'ws';
import { EventEmitter } from 'events';
import os from 'os';
import fs from 'fs';
import path from 'path';
import { isIP } from 'net';

const BROADCAST_PORT = 31200;
const BROADCAST_INTERVAL = 2000;
// Mesh links must be probed here, not by the main server's sweep: that sweep
// walks wss.clients, which only ever holds the sockets a peer dialed INTO us.
// The socket we dialed OUT is tracked solely in this.peers, so nothing else
// can tell that it died. Without this, a link lost without a FIN/RST — a
// sleeping laptop, a dropped Wi-Fi link — stays readyState OPEN on the dialing
// side forever, so the roster keeps a peer that can no longer be reached and
// the prune sweep never re-dials it.
const HEARTBEAT_INTERVAL = 10000;
// How long the side that does not own the dial waits before dialing anyway.
// Long enough that the normal handshake always wins the race, short enough that
// a one-way inbound block does not leave two machines permanently unlinked.
const FALLBACK_DIAL_AFTER_MS = 20000;
const SEEN_MESSAGE_TTL = 60000;
const SEEN_MESSAGE_CAP = 10000;
// Matches the main server: a 4 MiB file chunk is ~5.34 MiB after base64 plus
// a small JSON envelope, so 8 MiB is sufficient without ws's 100 MiB default.
const MAX_MESH_PAYLOAD_BYTES = 8 * 1024 * 1024;
// Old servers rebuild messages when relaying, stripping _meshId, so id dedup
// can't see their echoes. Byte-identical messages arriving again within this
// window are dropped instead. Kept short so legitimate identical
// re-announcements (e.g. peer-joined after a reconnect) still get through.
const CONTENT_DEDUP_TTL = 3000;
const DIRECT_CONNECT_TIMEOUT_MS = 5000;

// One derivation of a public peer's table key, so the sweep and the
// admission path cannot drift apart.
export function publicPeerId(serverPublicKey) {
    return `public:${String(serverPublicKey).slice(2, 34)}`;
}

export function formatPeerWebSocketUrl(address, port) {
    const host = isIP(address) === 6 ? `[${address}]` : address;
    return `ws://${host}:${port}`;
}

export class P2PManager extends EventEmitter {
    constructor(machineId, serverPort, dataDir) {
        super();
        this.machineId = machineId;
        this.serverPort = serverPort;
        this.dataDir = dataDir;
        this.peers = new Map(); // Map<peerId, { ws, machineId, address, port, queue }>
        this.knownServers = new Map(); // "ip:port" -> { lastSeen, info }
        // Explicit disconnects last for this server session, including inbound
        // reconnects and discovery retries. Only a user's Connect resumes one.
        this.pausedConnections = new Map();
        // Set by PublicMeshManager: redials `publicEndpoint` records through
        // the authenticated TLS path instead of _connectToPeer.
        this.publicDialer = null;
        // Mesh messages carry a _meshId; remembering recently seen ids lets us
        // drop echoes (self-connections, misbehaving/old servers that re-relay)
        // so a broadcast can't circulate the mesh forever.
        this.seenMessages = new Map(); // _meshId -> timestamp
        this._msgCounter = 0;
        // Per-process nonce: machineId and port survive restarts, so without
        // it a relaunched server would reuse ids (machine:port:1...) that
        // peers still hold in their seen-cache and drop as duplicates.
        this._instanceNonce = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
        this.broadcastInterval = null;
        this.pruneInterval = null;
        this.presenceInterval = null;
        this.heartbeatInterval = null;
        this.fsWatcher = null;
        this.presenceFile = null;
        this._exitHandler = null;
        this._started = false;
        this._stopped = false;
        this.discoveryStartedAt = null;
        this.discoverySocketErrorCode = null;
        this.discoverySendErrorCode = null;

        // UDP Socket for Discovery
        try {
            this.udpSocket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
        } catch (e) {
            console.error('[P2P] Failed to create UDP socket:', e);
        }

        // P2P WebSocket Server (for server-to-server connections)
        // We reuse the main HTTP server for incoming WS, so we don't start a new WSS here.
        // Instead, we initiate outgoing connections.
    }

    async start() {
        if (this._started) return;
        if (this._stopped) throw new Error('P2P manager has already been stopped');
        this._started = true;
        this.discoveryStartedAt = Date.now();
        // File-based discovery still works with UDP off; used by local
        // multi-server testing to keep test meshes off the real LAN.
        if (process.env.GRID_P2P_NO_UDP === 'true') {
            console.log('[P2P] UDP discovery disabled (GRID_P2P_NO_UDP)');
        } else {
            this._setupDiscovery();
            this._startBroadcasting();
        }
        this._setupFileDiscovery();
        this._startPruning();
        this._startHeartbeat();
    }

    // Drop a mesh link whose peer stopped answering. The close handler removes
    // it from this.peers, which lets the prune sweep dial it again.
    _startHeartbeat() {
        this.heartbeatInterval = setInterval(() => {
            for (const [peerId, peer] of this.peers) {
                const ws = peer.ws;
                if (ws.readyState !== WebSocket.OPEN) continue;
                if (ws._meshAlive === false) {
                    console.log(`[P2P] Peer ${peerId} stopped answering, dropping link`);
                    try { ws.terminate(); } catch {
                        try { ws.close(); } catch { /* already gone */ }
                    }
                    continue;
                }
                ws._meshAlive = false;
                try { ws.ping(); } catch { /* socket is on its way out */ }
            }
        }, HEARTBEAT_INTERVAL);
    }

    _setupFileDiscovery() {
        if (!this.dataDir) return;

        const peerDir = path.join(this.dataDir, 'peers');
        if (!fs.existsSync(peerDir)) {
            fs.mkdirSync(peerDir, { recursive: true });
        }

        // 1. Write our presence file
        this.presenceFile = path.join(peerDir, `${this.machineId}-${this.serverPort}.json`);
        const updatePresence = () => {
            const presenceData = JSON.stringify({
                machineId: this.machineId,
                port: this.serverPort,
                ip: 'localhost', // Assume localhost availability for file-based
                lastSeen: Date.now()
            });
            fs.writeFileSync(this.presenceFile, presenceData);
        };
        updatePresence();

        // Update presence periodically to show liveness
        this.presenceInterval = setInterval(() => {
            if (this.presenceFile) updatePresence();
        }, 5000);

        // 2. Watch for other peers
        console.log(`[P2P] Watching for peers in ${peerDir}`);

        const scanPeers = () => {
            try {
                const files = fs.readdirSync(peerDir);
                for (const file of files) {
                    if (file === path.basename(this.presenceFile)) continue; // Skip self
                    if (!file.endsWith('.json')) continue;

                    try {
                        const content = fs.readFileSync(path.join(peerDir, file), 'utf-8');
                        const peerInfo = JSON.parse(content);

                        // Check if valid and active (e.g. within last 15s)
                        if (Date.now() - peerInfo.lastSeen > 15000) continue;

                        this._connectToPeer('localhost', peerInfo.port, peerInfo.machineId);
                    } catch (e) {
                        // ignore read errors (race conditions)
                    }
                }
            } catch (e) {
                console.error('[P2P] Error scanning peer dir:', e);
            }
        };

        // Initial scan
        scanPeers();

        // Watch
        this.fsWatcher = fs.watch(peerDir, (eventType, filename) => {
            scanPeers();
        });

        // Cleanup on exit
        this._exitHandler = () => this._cleanupFileDiscovery();
        process.once('exit', this._exitHandler);
    }

    _cleanupFileDiscovery() {
        const presenceFile = this.presenceFile;
        this.presenceFile = null;
        if (presenceFile && fs.existsSync(presenceFile)) {
            try {
                fs.unlinkSync(presenceFile);
            } catch (e) { }
        }
    }

    _setupDiscovery() {
        this.udpSocket.on('message', (msg, rinfo) => {
            try {
                const data = JSON.parse(msg.toString());

                // Ignore self
                if (data.machineId === this.machineId && data.serverPort === this.serverPort) return;

                const key = `${rinfo.address}:${data.serverPort}`;

                if (!this.knownServers.has(key)) {
                    // New server discovered
                    console.log(`[P2P] Discovered server: ${key} (Machine: ${data.machineId})`);
                    this.knownServers.set(key, {
                        lastSeen: Date.now(),
                        info: data,
                        address: rinfo.address
                    });

                    this._connectToPeer(rinfo.address, data.serverPort, data.machineId);
                } else {
                    // Update heartbeat
                    const record = this.knownServers.get(key);
                    record.lastSeen = Date.now();
                    record.info = data; // Update info in case it changed
                }

            } catch (e) {
                // Ignore malformed packets
            }
        });

        this.udpSocket.on('listening', () => {
            const address = this.udpSocket.address();
            // send() can implicitly bind an ephemeral port after the explicit
            // discovery bind fails. Sending works there, receiving beacons does not.
            if (address.port === BROADCAST_PORT) this.discoverySocketErrorCode = null;
            this.udpSocket.setBroadcast(true);
            try {
                // Try adding to multicast group for better local discovery if needed, 
                // but broadcast 255.255.255.255 is usually enough for simple LAN.
            } catch (e) { }
            const label = address.port === BROADCAST_PORT ? 'Discovery' : 'Broadcast socket';
            console.log(`[P2P] ${label} listening on ${address.address}:${address.port}`);
        });

        this.udpSocket.on('error', (err) => {
            this.discoverySocketErrorCode = err?.code || 'UNKNOWN';
            console.error(`[P2P] UDP Socket blocked or error:`, err);
            // If EADDRINUSE, we might need to fallback or just warn
        });

        this.udpSocket.bind(BROADCAST_PORT);
    }

    _startBroadcasting() {
        this.broadcastInterval = setInterval(() => {
            const message = JSON.stringify({
                machineId: this.machineId,
                serverPort: this.serverPort,
                timestamp: Date.now()
            });

            this.udpSocket.send(message, 0, message.length, BROADCAST_PORT, '255.255.255.255', (error) => {
                if (this._stopped) return;
                this.discoverySendErrorCode = error?.code || null;
            });
        }, BROADCAST_INTERVAL);
    }

    getDiscoveryStatus(now = Date.now()) {
        const disabled = process.env.GRID_P2P_NO_UDP === 'true';
        const errorCode = this.discoverySocketErrorCode || this.discoverySendErrorCode;
        const accessFailure = ['EPERM', 'EACCES', 'EHOSTUNREACH', 'ENETUNREACH'].includes(errorCode);
        const connected = [...this.peers.values()].some(peer => peer.ws.readyState === WebSocket.OPEN);
        return {
            platform: process.platform,
            state: disabled ? 'disabled' : accessFailure ? 'access-failed'
                : errorCode ? 'error' : connected ? 'connected'
                    : now - (this.discoveryStartedAt ?? now) >= 15000 ? 'no-peers' : 'searching',
            errorCode,
            // Counts only: no peer addresses or identities in diagnostics.
            discoveredServers: this.knownServers.size
        };
    }

    _startPruning() {
        this.pruneInterval = setInterval(() => {
            const now = Date.now();
            for (const [key, record] of this.knownServers) {
                if (!record.direct && now - record.lastSeen > 10000) { // 10s timeout
                    console.log(`[P2P] Lost server: ${key}`);
                    this.knownServers.delete(key);
                    // We might also want to close the WS connection if it's still open,
                    // but usually WS close event handles that.
                    continue;
                }

                // A server is dialed on the beacon that first introduces it;
                // later beacons only refresh lastSeen. Without this retry a
                // link that fails to open, or drops while both machines stay
                // up and keep broadcasting, is never rebuilt — the two
                // machines stop seeing each other until one restarts.
                // _connectToPeer is a no-op when a link is already live or
                // pending, or when the peer is the side that should dial.
                this._redialIfLinkLost(record);
            }

            for (const [id, expiresAt] of this.seenMessages) {
                if (now > expiresAt) this.seenMessages.delete(id);
            }
        }, 5000);
    }

    // Re-dial a still-broadcasting server whose mesh link is gone. Logging is
    // limited to the first attempt per peer so an unreachable machine (a
    // firewall prompt nobody answered) cannot fill the log at the sweep rate.
    _redialIfLinkLost(record) {
        const { machineId, serverPort } = record.info || {};
        if (!machineId || !serverPort) return;

        // An authenticated public link is keyed by its proven identity, not
        // by machineId:port, so it has to be looked up under that key — check
        // the wrong one and every healthy public link looks dead, and the
        // sweep opens a TLS connection every interval only to have it refused
        // as a duplicate.
        const peerId = record.publicEndpoint?.peerId || `${machineId}:${serverPort}`;
        if (this.pausedConnections?.has(peerId)) return;
        const existing = this.peers.get(peerId);
        if (existing && (existing.ws.readyState === WebSocket.OPEN
            || existing.ws.readyState === WebSocket.CONNECTING)) {
            record.redialing = false;
            record.downSince = null;
            return;
        }

        // Public-mesh routes never re-dial through the plaintext LAN path:
        // they were admitted by the authenticated TLS handshake and must be
        // re-established the same way. The public dialer throttles itself.
        if (record.publicEndpoint) {
            if (!record.redialing) {
                record.redialing = true;
                console.log(`[P2P] Public mesh link to ${peerId} is down, retrying over TLS`);
            }
            this.publicDialer?.(record);
            return;
        }

        // Only one side of a pair dials (see _connectToPeer), so the other
        // normally just waits. But if that side cannot reach us at all, waiting
        // never ends — so after a grace period, dial anyway.
        const weDial = `${machineId}:${serverPort}` > `${this.machineId}:${this.serverPort}`;
        if (!record.downSince) record.downSince = Date.now();
        const force = record.direct === true ||
            (!weDial && Date.now() - record.downSince >= FALLBACK_DIAL_AFTER_MS);

        if (!record.redialing && (weDial || force)) {
            record.redialing = true;
            console.log(record.direct
                ? `[P2P] Direct mesh link to ${peerId} is down, retrying`
                : (force
                    ? `[P2P] ${peerId} has not dialed us; connecting from this side instead`
                    : `[P2P] Mesh link to ${peerId} is down, retrying`));
        }
        this._connectToPeer(record.address, serverPort, machineId, { force });
    }

    stop() {
        if (this._stopped) return;
        this._stopped = true;
        this._started = false;

        for (const name of ['presenceInterval', 'broadcastInterval', 'pruneInterval', 'heartbeatInterval']) {
            if (this[name]) clearInterval(this[name]);
            this[name] = null;
        }
        if (this.fsWatcher) {
            try { this.fsWatcher.close(); } catch { /* already closed */ }
            this.fsWatcher = null;
        }
        if (this._exitHandler) {
            process.off('exit', this._exitHandler);
            this._exitHandler = null;
        }
        this._cleanupFileDiscovery();

        for (const peer of this.peers.values()) {
            try { peer.ws.terminate(); } catch {
                try { peer.ws.close(); } catch { /* already closed */ }
            }
        }
        this.peers.clear();
        this.knownServers.clear();
        this.seenMessages.clear();

        if (this.udpSocket) {
            try { this.udpSocket.close(); } catch { /* socket was never bound/already closed */ }
            this.udpSocket = null;
        }
    }

    // Record a mesh message key; returns false if it was already seen and
    // hasn't expired yet.
    _markSeen(key, ttl = SEEN_MESSAGE_TTL) {
        const now = Date.now();
        const expiresAt = this.seenMessages.get(key);
        if (expiresAt && expiresAt > now) return false;
        this.seenMessages.set(key, now + ttl);
        // Hard cap between prune sweeps (Map iterates in insertion order).
        if (this.seenMessages.size > SEEN_MESSAGE_CAP) {
            this.seenMessages.delete(this.seenMessages.keys().next().value);
        }
        return true;
    }

    async connectDirect(address, port, remoteMachineId, {
        timeoutMs = DIRECT_CONNECT_TIMEOUT_MS
    } = {}) {
        if (remoteMachineId === this.machineId && port === this.serverPort) {
            throw new Error('That address belongs to this Grid server');
        }

        this.resumePeer(`${remoteMachineId}:${port}`);
        const attempt = this._connectToPeer(address, port, remoteMachineId, { force: true });
        const ws = attempt?.ws;
        if (!ws) throw new Error('Could not start the peer connection');
        if (ws.readyState === WebSocket.OPEN) {
            this._rememberDirectServer(address, port, remoteMachineId);
            return { peerId: attempt.peerId, connected: true };
        }

        return await new Promise((resolve, reject) => {
            let settled = false;
            const finish = (error = null) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                ws.off('open', onOpen);
                ws.off('error', onError);
                ws.off('close', onClose);
                if (error) reject(error);
                else {
                    this._rememberDirectServer(address, port, remoteMachineId);
                    resolve({ peerId: attempt.peerId, connected: true });
                }
            };
            const onOpen = () => finish();
            const onError = () => finish(new Error('The peer refused the connection'));
            const onClose = () => finish(new Error('The peer closed the connection'));
            const timer = setTimeout(() => {
                if (this.peers.get(attempt.peerId)?.ws === ws) {
                    try { ws.terminate(); } catch {
                        try { ws.close(); } catch { /* already closed */ }
                    }
                }
                finish(new Error('The peer connection timed out'));
            }, Math.max(250, Number(timeoutMs) || DIRECT_CONNECT_TIMEOUT_MS));
            timer.unref?.();
            ws.once('open', onOpen);
            ws.once('error', onError);
            ws.once('close', onClose);
        });
    }

    _rememberDirectServer(address, port, machineId) {
        this.knownServers.set(`${address}:${port}`, {
            lastSeen: Date.now(),
            info: { machineId, serverPort: port },
            address,
            direct: true
        });
    }

    getConnections() {
        const rows = new Map();
        const target = (address, port) => address
            ? `${address.includes(':') ? `[${address}]` : address}:${port}` : null;
        for (const record of this.knownServers.values()) {
            const { machineId, serverPort } = record.info || {};
            if (!machineId || !serverPort) continue;
            const peerId = record.publicEndpoint?.peerId || `${machineId}:${serverPort}`;
            const address = record.publicEndpoint?.input || (!record.publicEndpoint ? target(record.address, serverPort) : null);
            rows.set(peerId, { peerId, machineId, address, target: address || machineId,
                transport: record.publicEndpoint ? 'public' : record.direct ? 'direct' : 'lan', status: 'reconnecting' });
        }
        for (const [peerId, peer] of this.peers) {
            const previous = rows.get(peerId);
            const address = previous?.address || (!peer.publicTransport ? target(peer.address, peer.port) : null);
            rows.set(peerId, { peerId, machineId: peer.machineId, address, target: address || peer.machineId,
                transport: peer.publicTransport ? 'public' : previous?.transport || 'lan',
                status: peer.ws.readyState === WebSocket.OPEN ? 'connected' : 'connecting' });
        }
        for (const [peerId, row] of this.pausedConnections) rows.set(peerId, { ...row, status: 'disconnected' });
        return [...rows.values()].sort((a, b) => a.target.localeCompare(b.target));
    }

    disconnectPeer(peerId) {
        const row = this.getConnections().find(item => item.peerId === peerId);
        if (!row) return false;
        this.pausedConnections.set(peerId, row);
        const peer = this.peers.get(peerId);
        if (peer) {
            // Remove its routing authority immediately, before the async close.
            this.peers.delete(peerId);
            this.emit('peer-disconnected', { peerId, machineId: peer.machineId });
            peer.ws.terminate();
        }
        return true;
    }

    resumePeer(peerId) { this.pausedConnections.delete(peerId); }

    // Register a socket the public mesh already authenticated. The header
    // path never sees these; by the time a socket reaches here both sides
    // have proved possession of their identity keys, so it joins the same
    // peer table (heartbeat, queueing, relay) as any LAN link.
    //
    // The peer id comes from the PROVEN server key, not from the machine id
    // the peer claimed. A machine id is self-asserted and only charset
    // checked, so keying on it would let a public peer name itself after a
    // LAN peer and take over that peer's entry — inheriting its targeted
    // routes and displacing its socket on the next flap. The key the
    // handshake actually proved cannot be borrowed that way.
    adoptAuthenticatedPeer(ws, { serverPublicKey, machineId, port, address, publicTransport = true } = {}) {
        const peerId = publicTransport && serverPublicKey
            ? publicPeerId(serverPublicKey)
            : `${machineId}:${port}`;
        if (this._handlePeerSocket(ws, address, port, machineId, { peerId }) === false) return null;
        const record = this.peers.get(peerId);
        if (record) {
            record.publicTransport = publicTransport;
            record.serverPublicKey = serverPublicKey ?? null;
        }
        return peerId;
    }

    // Track a public server for the prune sweep's redial. Keyed by identity
    // rather than address because DNS endpoints re-resolve on every retry.
    // The ownership recorded here is what a later redial must find
    // unchanged. Dropping it would make the redial's ownership check pass
    // vacuously — it would compare against undefined and admit anything.
    rememberPublicServer({ machineId, port, serverPublicKey, ownerPublicKey = null, generation = null }, input) {
        this.knownServers.set(`public:${serverPublicKey.slice(0, 32)}`, {
            lastSeen: Date.now(),
            info: { machineId, serverPort: port },
            address: null,
            direct: true,
            publicEndpoint: {
                serverPublicKey,
                // The peer-table key this route's socket lives under, so the
                // prune sweep can tell a healthy link from a dead one.
                peerId: publicPeerId(serverPublicKey),
                ownerPublicKey,
                generation,
                input,
                lastAttemptAt: Date.now()
            }
        });
    }

    forgetPublicServer(serverPublicKey) {
        for (const [key, record] of this.knownServers) {
            if (record.publicEndpoint?.serverPublicKey === serverPublicKey) {
                this.knownServers.delete(key);
            }
        }
    }

    _connectToPeer(address, port, remoteMachineId, { force = false } = {}) {
        // Deterministic Connection Strategy:
        // Only connect if remoteMachineId > localId OR (remoteMachineId == localId && remotePort > localPort)
        // This prevents double connections (A->B and B->A).
        // Actually, for robust mesh, A->B and B->A is fine if we handle dedupe, but single link is better.

        const remoteIdComposed = `${remoteMachineId}:${port}`;
        const localIdComposed = `${this.machineId}:${this.serverPort}`;
        if (this.pausedConnections.has(remoteIdComposed)) {
            return { status: 'disconnected', peerId: remoteIdComposed, ws: null };
        }

        // `force` is the escape hatch for a one-way block: if the side that owns
        // the dial cannot reach us (a Windows firewall with no inbound rule, for
        // instance) then waiting for it means never linking at all, even though
        // a dial in the other direction would connect fine.
        if (!force && remoteIdComposed <= localIdComposed) {
            // Let the other side initiate the connection
            return { status: 'deferred', peerId: remoteIdComposed, ws: null };
        }

        // Already have a live or pending link to this peer — don't stack
        // duplicate sockets (they duplicate every relayed message).
        const existing = this.peers.get(remoteIdComposed);
        if (existing && (existing.ws.readyState === WebSocket.OPEN || existing.ws.readyState === WebSocket.CONNECTING)) {
            return {
                status: existing.ws.readyState === WebSocket.OPEN ? 'connected' : 'connecting',
                peerId: remoteIdComposed,
                ws: existing.ws
            };
        }

        const wsUrl = formatPeerWebSocketUrl(address, port);
        console.log(`[P2P] Initiating connection to peer: ${wsUrl}`);

        const ws = new WebSocket(wsUrl, {
            maxPayload: MAX_MESH_PAYLOAD_BYTES,
            headers: {
                'x-grid-p2p': 'true',
                'x-grid-machine-id': this.machineId,
                'x-grid-port': this.serverPort
            }
        });

        this._handlePeerSocket(ws, address, port, remoteMachineId);
        return { status: 'connecting', peerId: remoteIdComposed, ws };
    }

    // Handle incoming or outgoing peer socket
    handleConnection(ws, req) {
        // Check if it's a P2P connection
        const isP2P = req.headers['x-grid-p2p'] === 'true';
        if (!isP2P) return false; // Not a P2P connection

        const remoteMachineId = req.headers['x-grid-machine-id'];
        const remotePort = parseInt(req.headers['x-grid-port']);
        const address = req.socket.remoteAddress;

        // A stale/lying peers file can make a server dial its own port under a
        // wrong machine id; the resulting self-link echoes every broadcast back.
        if (remoteMachineId === this.machineId && remotePort === this.serverPort) {
            console.warn('[P2P] Rejecting connection from self');
            ws.close();
            return true;
        }

        console.log(`[P2P] Incoming connection from ${remoteMachineId} (${address}:${remotePort})`);

        this._handlePeerSocket(ws, address, remotePort, remoteMachineId);
        return true;
    }

    // `overridePeerId` is how an authenticated public link keys itself by its
    // proven identity instead of a self-asserted machine id.
    _handlePeerSocket(ws, address, port, remoteMachineId, { peerId: overridePeerId = null } = {}) {
        const peerId = overridePeerId || `${remoteMachineId}:${port}`;
        if (this.pausedConnections.has(peerId)) {
            ws.close(1000, 'Disconnected by this server');
            return false;
        }

        // Both sides may now dial (see the `force` path in _connectToPeer), so
        // two sockets can race for one peer. An established link always wins:
        // dropping it for a newcomer would break a working mesh, while a socket
        // that is merely pending has proved nothing yet and is replaced.
        const current = this.peers.get(peerId);
        if (current && current.ws !== ws) {
            if (current.ws.readyState === WebSocket.OPEN) {
                try { ws.close(); } catch { /* nothing to close yet */ }
                return;
            }
            try { current.ws.terminate(); } catch {
                try { current.ws.close(); } catch { /* already gone */ }
            }
        }

        const peerRecord = {
            ws,
            machineId: remoteMachineId,
            address,
            port,
            queue: []
        };
        this.peers.set(peerId, peerRecord);

        // Own flag, so this sweep and the main server's (which also pings the
        // mesh sockets dialed into us) cannot clear each other's evidence.
        ws._meshAlive = true;
        ws.on('pong', () => { ws._meshAlive = true; });

        ws.on('open', () => {
            console.log(`[P2P] Connected to ${peerId}`);
            this._flushQueue(peerRecord);
            this.emit('peer-connected', { peerId, machineId: remoteMachineId });
        });

        // If already open (incoming connections might be), flush
        if (ws.readyState === WebSocket.OPEN) {
            this._flushQueue(peerRecord);
            this.emit('peer-connected', { peerId, machineId: remoteMachineId });
        }

        ws.on('message', (data) => {
            if (this.peers.get(peerId) !== peerRecord) return;
            try {
                const raw = data.toString();
                const msg = JSON.parse(raw);
                // Drop echoes: our own messages coming back, or a message
                // relayed to us again by another server. Messages without a
                // _meshId (old servers strip it when re-relaying) fall back
                // to short-window content dedup so their loops still break.
                const fresh = msg._meshId
                    ? this._markSeen(`id:${msg._meshId}`)
                    : this._markSeen(`raw:${raw}`, CONTENT_DEDUP_TTL);
                if (!fresh) return;
                delete msg._meshId;
                // Propagate with the authenticated server identity attached
                // out-of-band. A public peer cannot overwrite this field in JSON.
                this.emit('message', msg, {
                    peerId,
                    machineId: remoteMachineId,
                    fromPeer: true,
                    publicTransport: peerRecord.publicTransport === true,
                    serverPublicKey: peerRecord.serverPublicKey ?? null
                });
            } catch (e) {
                console.error('[P2P] Error parsing message:', e);
            }
        });

        ws.on('close', () => {
            console.log(`[P2P] Connection closed: ${peerId}`);
            // A reconnect may have already replaced this record; only forget
            // the peer if this socket is still the tracked one.
            if (this.peers.get(peerId)?.ws === ws) {
                this.peers.delete(peerId);
                this.emit('peer-disconnected', { peerId, machineId: remoteMachineId });
            }
        });

        ws.on('error', (err) => {
            console.error(`[P2P] Error with peer ${peerId}:`, err);
        });
    }

    _flushQueue(peer) {
        if (peer.queue.length > 0) {
            console.log(`[P2P] Flushing ${peer.queue.length} messages to ${peer.machineId}:${peer.port}`);
            while (peer.queue.length > 0) {
                const msg = peer.queue.shift();
                peer.ws.send(msg);
            }
        }
    }

    // Send a mesh message over one known server link. Direct client messages
    // use the roster's `via` link so file chunks and other private payloads do
    // not fan out to every server. Returns false when the route is unavailable.
    sendToPeer(peerId, msg) {
        const peer = this.peers.get(peerId);
        if (!peer) return false;

        const outgoing = { ...msg };
        if (!outgoing._meshId) {
            outgoing._meshId = `${this.machineId}:${this.serverPort}:${this._instanceNonce}:${++this._msgCounter}`;
        }
        this._markSeen(`id:${outgoing._meshId}`);
        const data = JSON.stringify(outgoing);

        if (peer.ws.readyState === WebSocket.OPEN) {
            try {
                peer.ws.send(data);
                return true;
            } catch (err) {
                console.warn(`[P2P] Targeted send to ${peerId} failed:`, err.message);
                return false;
            }
        }
        if (peer.ws.readyState === WebSocket.CONNECTING) {
            peer.queue.push(data);
            return true;
        }
        return false;
    }

    broadcastToMesh(msg, include = null) {
        console.log('[P2P] Broadcasting to mesh:', msg.type);
        // Stamp an id and remember it so any echo of this message (self-link,
        // old server re-relaying) is dropped on receipt.
        if (!msg._meshId) {
            msg._meshId = `${this.machineId}:${this.serverPort}:${this._instanceNonce}:${++this._msgCounter}`;
        }
        this._markSeen(`id:${msg._meshId}`);
        const data = JSON.stringify(msg);
        for (const [peerId, peer] of this.peers) {
            if (include && !include(peerId)) continue;
            if (peer.ws.readyState === WebSocket.OPEN) {
                console.log(`[P2P] Sending to peer ${peerId}`);
                peer.ws.send(data);
            } else if (peer.ws.readyState === WebSocket.CONNECTING) {
                console.log(`[P2P] Peer ${peerId} connecting, queuing message`);
                peer.queue.push(data);
            } else {
                console.log(`[P2P] Peer ${peerId} not ready (${peer.ws.readyState})`);
            }
        }
    }
}
