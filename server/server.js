import express from 'express';
import http from 'http';
import cors from 'cors';
import bodyParser from 'body-parser';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { WebSocketServer } from 'ws';
import os from 'os'; // Added for os.tmpdir()
import crypto from 'crypto';

const __dirname = path.dirname(fileURLToPath(import.meta.url));


export function startServer(preferredPort = 312, customDataDir = null, staticDir = null) {
    const app = express();

    // Determine data directory
    const DATA_DIR = customDataDir || path.join(process.cwd(), 'grid_data');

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

    // Serve the built app (packaged Electron passes dist/). Loading over
    // http instead of file:// keeps the whole web platform available —
    // real Workers, fetch of wasm/font assets (pdf.js image decoding),
    // blob workers — none of which work from file URLs.
    if (staticDir && fs.existsSync(staticDir)) {
        app.use(express.static(staticDir));
        console.log(`Serving app from ${staticDir}`);
    }

    // API Routes
    app.post('/api/storage/save', (req, res) => {
        const { filename, content, type } = req.body;

        if (!filename || !content) {
            return res.status(400).json({ error: 'Missing filename or content' });
        }

        const safeName = path.basename(filename);
        const filePath = path.join(DATA_DIR, safeName);

        try {
            fs.writeFileSync(filePath, typeof content === 'object' ? JSON.stringify(content, null, 2) : content);
            console.log(`Saved file: ${safeName}`);
            res.json({ success: true, path: safeName });
        } catch (err) {
            console.error('Save error:', err);
            res.status(500).json({ error: err.message });
        }
    });

    app.get('/api/storage/load/:filename', (req, res) => {
        const safeName = path.basename(req.params.filename);
        const filePath = path.join(DATA_DIR, safeName);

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
            const files = fs.readdirSync(DATA_DIR);
            res.json(files);
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // --- Content-addressed blob store (shared file bytes, keyed by SHA-256) ---
    const BLOB_DIR = path.join(DATA_DIR, 'blobs');
    const isValidHash = (hash) => /^[a-f0-9]{64}$/.test(hash);
    const blobPath = (hash) => path.join(BLOB_DIR, hash);

    app.post('/api/storage/blob/:hash', (req, res) => {
        const { hash } = req.params;
        if (!isValidHash(hash)) {
            return res.status(400).json({ error: 'Invalid hash' });
        }
        if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
            return res.status(400).json({ error: 'Expected raw octet-stream body' });
        }

        // Content-addressed: verify the bytes actually match the claimed hash.
        const actual = crypto.createHash('sha256').update(req.body).digest('hex');
        if (actual !== hash) {
            return res.status(400).json({ error: 'Content does not match hash' });
        }

        try {
            if (!fs.existsSync(BLOB_DIR)) {
                fs.mkdirSync(BLOB_DIR, { recursive: true });
            }
            if (!fs.existsSync(blobPath(hash))) {
                fs.writeFileSync(blobPath(hash), req.body);
                console.log(`Stored blob ${hash.slice(0, 12)}... (${req.body.length} bytes)`);
            }
            res.json({ success: true, hash, size: req.body.length });
        } catch (err) {
            console.error('Blob store error:', err);
            res.status(500).json({ error: err.message });
        }
    });

    // Garbage-collect blobs not referenced by any file entity. The client
    // sends the set of hashes still in use; anything else older than the
    // grace period is deleted (recent blobs are spared so in-flight uploads
    // and not-yet-persisted drops can't be swept).
    const GC_GRACE_MS = 60 * 60 * 1000;
    app.post('/api/storage/blobs/gc', (req, res) => {
        const keepList = Array.isArray(req.body?.keep) ? req.body.keep : null;
        if (!keepList) {
            return res.status(400).json({ error: 'Expected { keep: [hashes] }' });
        }

        const keep = new Set(keepList.filter(isValidHash));
        let deleted = 0, kept = 0, skippedRecent = 0;

        try {
            if (!fs.existsSync(BLOB_DIR)) {
                return res.json({ deleted, kept, skippedRecent });
            }

            for (const file of fs.readdirSync(BLOB_DIR)) {
                if (!isValidHash(file)) continue;
                if (keep.has(file)) {
                    kept++;
                    continue;
                }

                const filePath = blobPath(file);
                if (Date.now() - fs.statSync(filePath).mtimeMs < GC_GRACE_MS) {
                    skippedRecent++;
                    continue;
                }

                fs.unlinkSync(filePath);
                deleted++;
            }

            if (deleted > 0) {
                console.log(`Blob GC: deleted ${deleted}, kept ${kept}, skipped ${skippedRecent} recent`);
            }
            res.json({ deleted, kept, skippedRecent });
        } catch (err) {
            console.error('Blob GC error:', err);
            res.status(500).json({ error: err.message });
        }
    });

    // GET also answers HEAD (express handles HEAD on GET routes) for existence checks.
    app.get('/api/storage/blob/:hash', (req, res) => {
        const { hash } = req.params;
        if (!isValidHash(hash)) {
            return res.status(400).json({ error: 'Invalid hash' });
        }
        if (!fs.existsSync(blobPath(hash))) {
            return res.status(404).json({ error: 'Blob not found' });
        }

        res.setHeader('Content-Type', 'application/octet-stream');
        // Serve relative to BLOB_DIR: with an absolute path, sendFile treats
        // any dotted directory in it (e.g. a .claude worktree checkout) as a
        // hidden file and 404s the blob.
        res.sendFile(hash, { root: BLOB_DIR }, (err) => {
            if (err && !res.headersSent) {
                res.status(err.status || 500).json({ error: 'Blob read failed' });
            }
        });
    });

    // WebSocket Server
    const wss = new WebSocketServer({ noServer: true });
    const clients = new Map();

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

    // Users connected to OTHER servers on the mesh, learned via relayed
    // peer-joined/peer-left events. Included in the welcome peer list so
    // late-joining clients see cross-server peers. Each entry remembers which
    // mesh link it came from so the roster can be cleaned when that link dies.
    const remotePeers = new Map(); // peerId -> { payload, via }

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
                        // P2P sockets bypass the normal connection handler, so
                        // they need their own heartbeat bookkeeping or the
                        // liveness sweep terminates them after one interval.
                        // They still land in wss.clients (ws tracks every
                        // upgraded socket), so client fan-out must skip them —
                        // otherwise every broadcast re-enters the mesh and
                        // ping-pongs between servers forever.
                        ws.isP2P = true;
                        ws.isAlive = true;
                        ws.on('pong', () => { ws.isAlive = true; });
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
                        p2pManager = new P2PManager(machineId, port, DATA_DIR);

                        p2pManager.on('message', (msg, info) => {
                            // Targeted messages: deliver to the local client only.
                            if (msg.type === 'direct-message' && msg.targetId) {
                                const target = Array.from(clients.values()).find(c => c.id === msg.targetId);
                                if (target) {
                                    target.ws.send(JSON.stringify({
                                        type: 'direct-message',
                                        from: msg.from,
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
                                remotePeers.set(msg.payload.id, { payload: msg.payload, via: info?.peerId });
                            } else if (msg.type === 'peer-left' && msg.payload?.id) {
                                remotePeers.delete(msg.payload.id);
                            }

                            // Broadcast to LOCAL clients only
                            connectionBroadcast(msg, null, true);
                        });

                        p2pManager.on('peer-disconnected', ({ peerId }) => {
                            // The mesh link died without peer-left messages for the
                            // users behind it — synthesize them so local clients
                            // don't keep ghost peers, and the roster stays clean.
                            for (const [id, entry] of remotePeers) {
                                if (entry.via !== peerId) continue;
                                remotePeers.delete(id);
                                connectionBroadcast({
                                    type: 'peer-left',
                                    payload: { id }
                                }, null, true);
                            }
                        });

                        p2pManager.on('peer-connected', () => {
                            // A new server joined the mesh: announce our local
                            // clients so its users see peers that connected
                            // before the mesh link existed.
                            Array.from(clients.values())
                                .filter(c => c.discoverable !== false && c.user)
                                .forEach(c => {
                                    p2pManager.broadcastToMesh({
                                        type: 'peer-joined',
                                        payload: { ...c.user, id: c.id }
                                    });
                                });
                        });

                        p2pManager.start();
                    });
                }

                // wss and the p2p manager are exposed so embedders/tests can
                // reach sockets that outlive server.close() (upgraded
                // connections detach from the http server's tracking).
                resolve({ server, port, wss, getP2P: () => p2pManager });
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

                    // Get peer list (only discoverable peers)
                    // If client is not discoverable, they get an empty peer list (stealth mode)
                    let peerList = [];
                    if (clientDiscoverable !== false) {
                        peerList = Array.from(clients.values())
                            .filter(c => c.ws !== ws && c.discoverable !== false)
                            .map(c => ({ ...c.user, id: c.id }));

                        // Include users connected to other servers on the mesh.
                        peerList = peerList.concat(Array.from(remotePeers.values(), e => e.payload));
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
                            payload: { ...msg.payload, id: clientId }
                        }, ws, false);
                    }
                } else if (msg.type === 'visibility') {
                    // Handle discoverability toggle
                    const client = clients.get(ws);
                    if (client) {
                        const wasDiscoverable = client.discoverable;
                        client.discoverable = msg.payload.discoverable;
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
                                    payload: { ...client.user, id: client.id }
                                }, ws, false);
                            }

                            // Always send current discoverable peers to this client (refresh)
                            console.log(`[Server] Sending ${Array.from(clients.values()).filter(c => c.ws !== ws && c.discoverable !== false).length} peers to ${clientId}`);
                            Array.from(clients.values())
                                .filter(c => c.ws !== ws && c.discoverable !== false)
                                .forEach(c => {
                                    ws.send(JSON.stringify({
                                        type: 'peer-joined',
                                        payload: { ...c.user, id: c.id }
                                    }));
                                });
                        }
                    }
                } else if (msg.type === 'ping') {
                    if (msg.targetId) {
                        const target = Array.from(clients.values()).find(c => c.id === msg.targetId);
                        if (target) {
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
                        if (target) {
                            target.ws.send(JSON.stringify({
                                type: 'direct-message',
                                from: clientId,
                                data: msg.data
                            }));
                        } else if (p2pManager) {
                            // Target is not local — relay across the mesh so
                            // direct messages work between servers.
                            p2pManager.broadcastToMesh({
                                type: 'direct-message',
                                targetId: msg.targetId,
                                from: clientId,
                                data: msg.data
                            });
                        }
                    }
                } else if (msg.type === 'broadcast') {
                    // Send message to all peers (except blocked ones and non-discoverable)
                    const senderClient = clients.get(ws);
                    const senderId = senderClient?.id || clientId;

                    wss.clients.forEach((client) => {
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
                clients.delete(ws);
                // Only broadcast peer-left if they were discoverable
                if (client.discoverable !== false) {
                    connectionBroadcast({
                        type: 'peer-left',
                        payload: { id: client.id }
                    }, null, false);
                }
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
            if (client !== sourceWs && client.readyState === 1 && !client.isP2P) {
                const clientData = clients.get(client);
                // Skip sockets that haven't identified yet — their roster
                // arrives with the welcome message; sending events before it
                // duplicates peers. Also skip non-discoverable clients.
                if (!clientData || clientData.discoverable === false) {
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
