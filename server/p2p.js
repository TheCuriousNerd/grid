
import dgram from 'dgram';
import { WebSocket, WebSocketServer } from 'ws';
import { EventEmitter } from 'events';
import os from 'os';
import fs from 'fs';
import path from 'path';

const BROADCAST_PORT = 31200;
const BROADCAST_INTERVAL = 2000;

export class P2PManager extends EventEmitter {
    constructor(machineId, serverPort, dataDir, instanceId = 'default') {
        super();
        this.machineId = machineId;
        this.serverPort = serverPort;
        this.dataDir = dataDir;
        this.instanceId = instanceId;
        this.allowLocalMesh = process.env.GRID_ALLOW_LOCAL_MESH === 'true';
        this.peers = new Map(); // Map<peerId, { ws, machineId, instanceId, address, port, queue }>
        this.knownServers = new Map(); // "ip:port" -> { lastSeen, info }
        this.broadcastInterval = null;
        this.pruneInterval = null;
        this.fsWatcher = null;
        this.presenceFile = null;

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
        this._setupDiscovery();
        this._setupFileDiscovery();
        this._startBroadcasting();
        this._startPruning();
    }

    _setupFileDiscovery() {
        if (!this.dataDir) return;

        const peerDir = path.join(this.dataDir, 'peers');
        if (!fs.existsSync(peerDir)) {
            fs.mkdirSync(peerDir, { recursive: true });
        }

        // 1. Write our presence file
        this.presenceFile = path.join(peerDir, `${this.machineId}-${this.instanceId}-${this.serverPort}.json`);
        const updatePresence = () => {
            const presenceData = JSON.stringify({
                machineId: this.machineId,
                instanceId: this.instanceId,
                port: this.serverPort,
                ip: 'localhost', // Assume localhost availability for file-based
                lastSeen: Date.now()
            });
            fs.writeFileSync(this.presenceFile, presenceData);
        };
        updatePresence();

        // Update presence periodically to show liveness
        setInterval(() => {
            if (this.presenceFile) updatePresence();
        }, 5000);

        // 2. Watch for other peers
        console.log(`[P2P] Watching for peers in ${peerDir}`);

        const scanPeers = () => {
            try {
                const files = fs.readdirSync(peerDir);
                const ownPresenceFile = this.presenceFile ? path.basename(this.presenceFile) : null;
                for (const file of files) {
                    if (ownPresenceFile && file === ownPresenceFile) continue; // Skip self
                    if (!file.endsWith('.json')) continue;

                    try {
                        const content = fs.readFileSync(path.join(peerDir, file), 'utf-8');
                        const peerInfo = JSON.parse(content);

                        // Check if valid and active (e.g. within last 15s)
                        if (Date.now() - peerInfo.lastSeen > 15000) continue;

                        if (!this.allowLocalMesh && peerInfo.machineId === this.machineId) continue;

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
        process.on('exit', () => this._cleanupFileDiscovery());
        process.on('SIGINT', () => { this._cleanupFileDiscovery(); process.exit(); });
    }

    _cleanupFileDiscovery() {
        if (this.presenceFile && fs.existsSync(this.presenceFile)) {
            try {
                fs.unlinkSync(this.presenceFile);
                this.presenceFile = null;
            } catch (e) { }
        }
    }

    _setupDiscovery() {
        this.udpSocket.on('message', (msg, rinfo) => {
            try {
                const data = JSON.parse(msg.toString());

                // Ignore only this exact server instance, and by default ignore
                // other servers from this same machine unless explicitly enabled.
                if (data.machineId === this.machineId && data.instanceId === this.instanceId && data.serverPort === this.serverPort) return;
                if (!this.allowLocalMesh && data.machineId === this.machineId) return;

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
            this.udpSocket.setBroadcast(true);
            try {
                // Try adding to multicast group for better local discovery if needed, 
                // but broadcast 255.255.255.255 is usually enough for simple LAN.
            } catch (e) { }
            const address = this.udpSocket.address();
            console.log(`[P2P] Discovery listening on ${address.address}:${address.port}`);
        });

        this.udpSocket.on('error', (err) => {
            console.error(`[P2P] UDP Socket blocked or error:`, err);
            // If EADDRINUSE, we might need to fallback or just warn
        });

        this.udpSocket.bind(BROADCAST_PORT);
    }

    _startBroadcasting() {
        setInterval(() => {
            const message = JSON.stringify({
                machineId: this.machineId,
                instanceId: this.instanceId,
                serverPort: this.serverPort,
                timestamp: Date.now()
            });

            this.udpSocket.send(message, 0, message.length, BROADCAST_PORT, '255.255.255.255');
        }, BROADCAST_INTERVAL);
    }

    _startPruning() {
        setInterval(() => {
            const now = Date.now();
            for (const [key, record] of this.knownServers) {
                if (now - record.lastSeen > 10000) { // 10s timeout
                    console.log(`[P2P] Lost server: ${key}`);
                    this.knownServers.delete(key);
                    // We might also want to close the WS connection if it's still open,
                    // but usually WS close event handles that.
                }
            }
        }, 5000);
    }

    _connectToPeer(address, port, remoteMachineId) {
        // Deterministic Connection Strategy:
        // Only connect if remoteMachineId > localId OR (remoteMachineId == localId && remotePort > localPort)
        // This prevents double connections (A->B and B->A).
        // Actually, for robust mesh, A->B and B->A is fine if we handle dedupe, but single link is better.

        const remoteIdComposed = `${remoteMachineId}:${port}`;
        const localIdComposed = `${this.machineId}:${this.serverPort}`;

        if (remoteIdComposed <= localIdComposed) {
            // Let the other side initiate the connection
            return;
        }

        if (this.peers.has(remoteIdComposed)) {
            return;
        }

        const wsUrl = `ws://${address}:${port}`;
        console.log(`[P2P] Initiating connection to peer: ${wsUrl}`);

        const ws = new WebSocket(wsUrl, {
            headers: {
                'x-grid-p2p': 'true',
                'x-grid-machine-id': this.machineId,
                'x-grid-port': this.serverPort
            }
        });

        this._handlePeerSocket(ws, address, port, remoteMachineId);
    }

    // Handle incoming or outgoing peer socket
    handleConnection(ws, req) {
        // Check if it's a P2P connection
        const isP2P = req.headers['x-grid-p2p'] === 'true';
        if (!isP2P) return false; // Not a P2P connection

        const remoteMachineId = req.headers['x-grid-machine-id'];
        const remotePort = parseInt(req.headers['x-grid-port']);
        const address = req.socket.remoteAddress;

        console.log(`[P2P] Incoming connection from ${remoteMachineId} (${address}:${remotePort})`);

        if (!this.allowLocalMesh && remoteMachineId === this.machineId) {
            ws.close();
            return true;
        }

        this._handlePeerSocket(ws, address, remotePort, remoteMachineId);
        return true;
    }

    _handlePeerSocket(ws, address, port, remoteMachineId) {
        const peerId = `${remoteMachineId}:${port}`; // Unique ID for this peer connection

        const peerRecord = {
            ws,
            machineId: remoteMachineId,
            address,
            port,
            queue: []
        };
        this.peers.set(peerId, peerRecord);

        ws.on('open', () => {
            console.log(`[P2P] Connected to ${peerId}`);
            this._flushQueue(peerRecord);
        });

        // If already open (incoming connections might be), flush
        if (ws.readyState === WebSocket.OPEN) {
            this._flushQueue(peerRecord);
        }

        ws.on('message', (data) => {
            try {
                const msg = JSON.parse(data);
                // Propagate to local clients
                this.emit('message', msg, { machineId: remoteMachineId, fromPeer: true });
            } catch (e) {
                console.error('[P2P] Error parsing message:', e);
            }
        });

        ws.on('close', () => {
            console.log(`[P2P] Connection closed: ${peerId}`);
            this.peers.delete(peerId);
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

    broadcastToMesh(msg) {
        if (this.peers.size === 0) {
            return;
        }

        const debugP2P = process.env.GRID_DEBUG_P2P === 'true';
        if (debugP2P) {
            console.log('[P2P] Broadcasting to mesh:', msg.type);
        }

        const data = JSON.stringify(msg);
        for (const [peerId, peer] of this.peers) {
            if (peer.ws.readyState === WebSocket.OPEN) {
                if (debugP2P) {
                    console.log(`[P2P] Sending to peer ${peerId}`);
                }
                peer.ws.send(data);
            } else if (peer.ws.readyState === WebSocket.CONNECTING) {
                if (debugP2P) {
                    console.log(`[P2P] Peer ${peerId} connecting, queuing message`);
                }
                peer.queue.push(data);
            } else if (debugP2P) {
                console.log(`[P2P] Peer ${peerId} not ready (${peer.ws.readyState})`);
            }
        }
    }
}
