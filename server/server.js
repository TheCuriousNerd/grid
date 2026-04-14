import express from 'express';
import http from 'http';
import cors from 'cors';
import bodyParser from 'body-parser';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { WebSocketServer } from 'ws';
import os from 'os'; // Added for os.tmpdir()

const __dirname = path.dirname(fileURLToPath(import.meta.url));


export function startServer(preferredPort = 312, customDataDir = null, instanceId = 'default') {
    const app = express();

    // Determine data directory
    const DATA_DIR = customDataDir || path.join(process.cwd(), 'grid_data');

    // Helper to get instance/profile specific path
    const getStoragePath = (req, filename = null) => {
        const reqInstanceId = req.query.instanceId || instanceId || 'default';
        const reqProfileId = req.query.profileId || 'default';
        
        // Profiles live inside instances
        const targetDir = path.join(DATA_DIR, 'instances', reqInstanceId, 'profiles', reqProfileId);
        
        if (!fs.existsSync(targetDir)) {
            fs.mkdirSync(targetDir, { recursive: true });
        }
        
        return filename ? path.join(targetDir, path.basename(filename)) : targetDir;
    };

    // Ensure data dir exists
    if (!fs.existsSync(DATA_DIR)) {
        try {
            fs.mkdirSync(DATA_DIR, { recursive: true });
        } catch (e) {
            console.error(`Failed to create data directory at ${DATA_DIR}:`, e);
            // Fallback to temp dir if cwd fails (e.g. read-only fs)
            if (!customDataDir) {
                const fallback = path.join(os.tmpdir(), 'grid_data');
                console.log(`Falling back to ${fallback}`);
                fs.mkdirSync(fallback, { recursive: true });
            }
        }
    }

    app.use(cors());
    app.use(bodyParser.json({ limit: '50mb' }));
    app.use(bodyParser.raw({ limit: '50mb', type: 'application/octet-stream' }));

    // API Routes
    app.post('/api/storage/save', (req, res) => {
        const { filename, content } = req.body;
        console.log(`[Storage] Save request: ${filename} (Instance: ${req.query.instanceId}, Profile: ${req.query.profileId})`);

        if (!filename || !content) {
            return res.status(400).json({ error: 'Missing filename or content' });
        }

        const filePath = getStoragePath(req, filename);

        try {
            fs.writeFileSync(filePath, typeof content === 'object' ? JSON.stringify(content, null, 2) : content);
            console.log(`Saved file: ${path.basename(filePath)} for instance ${req.query.instanceId}`);
            res.json({ success: true, path: path.basename(filePath) });
        } catch (err) {
            console.error('Save error:', err);
            res.status(500).json({ error: err.message });
        }
    });

    app.get('/api/storage/load/:filename', (req, res) => {
        const filePath = getStoragePath(req, req.params.filename);

        if (!fs.existsSync(filePath)) {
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

    app.get('/api/storage/list', (req, res) => {
        try {
            const targetDir = getStoragePath(req);
            const files = fs.readdirSync(targetDir);
            res.json(files);
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // WebSocket Server
    const wss = new WebSocketServer({ noServer: true });
    const clients = new Map();

    const getClientInstanceId = (client) => client?.user?.instanceId || 'default';
    const canAcceptIncomingConnections = (client) => client?.user?.allowIncomingConnections !== false;
    const canClientSeePeer = (viewerClient, peerClient) => {
        if (!viewerClient || !peerClient) return false;
        if (viewerClient.ws === peerClient.ws) return false;
        if (viewerClient.discoverable === false || peerClient.discoverable === false) return false;
        if (getClientInstanceId(viewerClient) !== getClientInstanceId(peerClient)) return false;
        if (!canAcceptIncomingConnections(viewerClient)) return false;
        if (!canAcceptIncomingConnections(peerClient)) return false;
        return true;
    };
    const getPeersForClient = (ws) => {
        const currentClient = clients.get(ws);

        return Array.from(clients.values())
            .filter(c => canClientSeePeer(currentClient, c))
            .map(c => ({ ...c.user, id: c.id }));
    };

    const syncInstancePeerLists = (sourceWs = null) => {
        const sourceClient = sourceWs ? clients.get(sourceWs) : null;
        const sourceInstanceId = getClientInstanceId(sourceClient);

        Array.from(clients.values())
            .filter(client => !sourceWs || getClientInstanceId(client) === sourceInstanceId)
            .forEach((client) => {
                if (client.ws.readyState !== 1) return;
                client.ws.send(JSON.stringify({
                    type: 'peer-list',
                    payload: { peers: getPeersForClient(client.ws) }
                }));
            });
    };

    const broadcastToInstance = (msg, sourceWs = null) => {
        const sourceClient = sourceWs ? clients.get(sourceWs) : null;
        const sourceInstanceId = getClientInstanceId(sourceClient);
        const data = JSON.stringify(msg);

        wss.clients.forEach((client) => {
            if (client === sourceWs || client.readyState !== 1) return;
            const clientData = clients.get(client);
            if (!clientData || !sourceClient) return;
            if (!canClientSeePeer(clientData, sourceClient)) return;
            client.send(data);
        });
    };

    // Machine ID Persistence
    let machineId;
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

    let p2pManager;

    const tryListen = (port) => {
        return new Promise((resolve, reject) => {
            const server = http.createServer(app);

            server.on('error', (e) => {
                if (e.code === 'EADDRINUSE') {
                    console.log(`Port ${port} in use, trying ${port + 1}...`);
                    server.close();
                    resolve(tryListen(port + 1));
                } else {
                    reject(e);
                }
            });

            server.on('upgrade', (request, socket, head) => {
                const isP2P = request.headers['x-grid-p2p'] === 'true';

                wss.handleUpgrade(request, socket, head, (ws) => {
                    if (isP2P && p2pManager) {
                        p2pManager.handleConnection(ws, request);
                    } else {
                        wss.emit('connection', ws, request);
                    }
                });
            });

            server.listen(port, () => {
                console.log(`Grid Server running on port ${port}`);
                console.log(`Storage backend: ${DATA_DIR}`);

                // Start P2P Manager once port is confirmed (unless disabled for tests/tools)
                if (process.env.GRID_DISABLE_P2P === 'true') {
                    console.log('[P2P] Disabled by GRID_DISABLE_P2P');
                } else {
                    import('./p2p.js').then(({ P2PManager }) => {
                        p2pManager = new P2PManager(machineId, port, DATA_DIR, instanceId);

                        p2pManager.on('message', (msg, info) => {
                            // Received message from the Mesh
                            // Broadcast to LOCAL clients only
                            connectionBroadcast(msg, null, true);
                        });

                        p2pManager.start();
                    });
                }

                resolve({ server, port });
            });
        });
    };

    wss.on('connection', (ws) => {
        const clientId = Date.now().toString(36) + Math.random().toString(36).substr(2);

        ws.isAlive = true;
        ws.on('pong', () => { ws.isAlive = true; });

        ws.on('message', (data) => {
            try {
                const msg = JSON.parse(data);

                if (msg.type === 'identify') {
                    // Use discoverable from payload if provided, default to true
                    const clientDiscoverable = msg.payload.discoverable !== undefined
                        ? msg.payload.discoverable
                        : true;

                    clients.set(ws, {
                        id: clientId,
                        user: msg.payload,
                        discoverable: clientDiscoverable,
                        ws
                    });

                    // Get peer list (only discoverable peers in the same instance)
                    // If client is not discoverable, they get an empty peer list (stealth mode)
                    let peerList = [];
                    if (clientDiscoverable !== false) {
                        peerList = getPeersForClient(ws);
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
                        broadcastToInstance({
                            type: 'peer-joined',
                            payload: { id: clientId, ...msg.payload }
                        }, ws);
                    }
                    syncInstancePeerLists(ws);
                } else if (msg.type === 'visibility') {
                    // Handle discoverability toggle
                    const client = clients.get(ws);
                    if (client) {
                        const wasDiscoverable = client.discoverable;
                        client.discoverable = msg.payload.discoverable;
                        console.log(`Client ${clientId} discoverability: ${client.discoverable}`);

                        if (wasDiscoverable && !client.discoverable) {
                            // Going invisible - notify others that we "left"
                            broadcastToInstance({
                                type: 'peer-left',
                                payload: { id: client.id }
                            }, ws);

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
                                broadcastToInstance({
                                    type: 'peer-joined',
                                    payload: { id: client.id, ...client.user }
                                }, ws);
                            }

                            // Always send current discoverable peers to this client (refresh)
                            const peersForClient = getPeersForClient(ws);
                            console.log(`[Server] Sending ${peersForClient.length} peers to ${clientId}`);
                            ws.send(JSON.stringify({
                                type: 'peer-list',
                                payload: { peers: peersForClient }
                            }));
                        }
                        syncInstancePeerLists(ws);
                    }
                } else if (msg.type === 'incoming-connections') {
                    const client = clients.get(ws);
                    if (client) {
                        client.user = {
                            ...client.user,
                            allowIncomingConnections: msg.payload?.allowIncomingConnections !== false
                        };
                        syncInstancePeerLists(ws);
                    }
                } else if (msg.type === 'refresh-peers') {
                    const client = clients.get(ws);
                    const peerList = client?.discoverable === false ? [] : getPeersForClient(ws);

                    ws.send(JSON.stringify({
                        type: 'peer-list',
                        payload: { peers: peerList }
                    }));
                } else if (msg.type === 'ping') {
                    if (msg.targetId) {
                        const target = Array.from(clients.values()).find(c => c.id === msg.targetId);
                        const sourceClient = clients.get(ws);
                        if (target && canClientSeePeer(target, sourceClient)) {
                            target.ws.send(JSON.stringify({
                                type: 'ping',
                                from: clientId
                            }));
                        }
                    }
                } else if (msg.type === 'latency-ping') {
                    ws.send(JSON.stringify({
                        type: 'latency-pong',
                        id: msg.id,
                        sentAt: msg.sentAt || Date.now()
                    }));
                } else if (msg.type === 'direct-message') {
                    // Send message to specific peer
                    if (msg.targetId) {
                        const target = Array.from(clients.values()).find(c => c.id === msg.targetId);
                        const sourceClient = clients.get(ws);
                        if (target && canClientSeePeer(target, sourceClient)) {
                            target.ws.send(JSON.stringify({
                                type: 'direct-message',
                                from: clientId,
                                data: msg.data
                            }));
                        }
                    }
                } else if (msg.type === 'broadcast') {
                    // Send message to all peers (except blocked ones and non-discoverable)
                    const senderClient = clients.get(ws);
                    const senderId = senderClient?.id || clientId;

                    wss.clients.forEach((client) => {
                        if (client !== ws && client.readyState === 1) {
                            const clientData = clients.get(client);
                            if (!canClientSeePeer(clientData, senderClient)) {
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
                        });
                    }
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
                console.error('Failed to parse message:', e);
            }
        });

        ws.on('close', () => {
            const client = clients.get(ws);
            if (client) {
                // Only broadcast peer-left if they were discoverable
                if (client.discoverable !== false) {
                    broadcastToInstance({
                        type: 'peer-left',
                        payload: { id: client.id }
                    }, ws);
                }
                clients.delete(ws);
                syncInstancePeerLists();
            }
        });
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
    });




    // Wrap broadcast to handle mesh syncing more intentionally
    const connectionBroadcast = (msg, sourceWs = null, fromMesh = false) => {
        const data = JSON.stringify(msg);

        // 1. Send to local clients (respecting discoverable status)
        wss.clients.forEach((client) => {
            if (client !== sourceWs && client.readyState === 1) {
                const clientData = clients.get(client);
                // Don't send to non-discoverable clients (stealth mode)
                if (clientData?.discoverable === false) {
                    return;
                }
                client.send(data);
            }
        });

        // 2. Send to Mesh (if not already from mesh)
        if (p2pManager && !fromMesh) {
            p2pManager.broadcastToMesh(msg);
        }
    };

    // Replace the old broadcast function with this new logic reference (or update calls)
    // For minimal diff, let's just use a new name and update calls.
    const broadcast = (msg, sourceWs) => connectionBroadcast(msg, sourceWs, false);

    return tryListen(preferredPort);
}

// Auto-start if run directly
if (process.argv[1] === fileURLToPath(import.meta.url)) {
    startServer(312).then(({ port }) => {
        console.log(`Server started successfully on port ${port}`);
    }).catch(err => {
        console.error('Failed to start server:', err);
    });
}
