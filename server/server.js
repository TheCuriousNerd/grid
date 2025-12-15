import express from 'express';
import cors from 'cors';
import bodyParser from 'body-parser';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { WebSocketServer } from 'ws';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(process.cwd(), 'grid_data');

// Ensure data dir exists
if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
}

export function startServer(port = 312) {
    const app = express();

    app.use(cors());
    app.use(bodyParser.json({ limit: '50mb' }));
    app.use(bodyParser.raw({ limit: '50mb', type: 'application/octet-stream' }));

    // API Routes
    app.post('/api/storage/save', (req, res) => {
        const { filename, content, type } = req.body;

        if (!filename || !content) {
            return res.status(400).json({ error: 'Missing filename or content' });
        }

        const safeName = path.basename(filename);
        const filePath = path.join(DATA_DIR, safeName);

        // TODO: Handle binary buffers if needed (req.body might be different)
        // For now assuming JSON/String content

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
            // Determine logic based on extension or just send file
            // res.sendFile(filePath); // Simple way

            // Or read and return JSON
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



    // WebSocket Server
    const wss = new WebSocketServer({ noServer: true });
    const clients = new Map();

    const server = app.listen(port, () => {
        console.log(`Grid Server running on port ${port}`);
        console.log(`Storage backend: ${DATA_DIR}`);
    });

    server.on('upgrade', (request, socket, head) => {
        wss.handleUpgrade(request, socket, head, (ws) => {
            wss.emit('connection', ws, request);
        });
    });

    server.on('error', (e) => {
        if (e.code === 'EADDRINUSE') {
            console.log(`Port ${port} is already in use. Assuming server is running.`);
        } else {
            console.error('Server error:', e);
        }
    });

    wss.on('connection', (ws) => {
        const clientId = Date.now().toString(36) + Math.random().toString(36).substr(2);

        ws.isAlive = true;
        ws.on('pong', () => { ws.isAlive = true; });

        ws.on('message', (data) => {
            try {
                const msg = JSON.parse(data);

                if (msg.type === 'identify') {
                    // Store client info
                    clients.set(ws, {
                        id: clientId,
                        user: msg.payload,
                        ws
                    });

                    // Send welcome packet with own ID and peer list
                    const peerList = Array.from(clients.values())
                        .filter(c => c.ws !== ws) // Exclude self from list (optional, but usually helpful to know others)
                        .map(c => ({ id: c.id, ...c.user }));

                    ws.send(JSON.stringify({
                        type: 'welcome',
                        payload: {
                            id: clientId,
                            peers: peerList
                        }
                    }));

                    // Broadcast to others that a new peer joined
                    broadcast({
                        type: 'peer-joined',
                        payload: { id: clientId, ...msg.payload }
                    }, ws); // Exclude sender
                } else if (msg.type === 'ping') {
                    // Forward ping to specific target if intended, or broadcast (mock behavior was random latency)
                    // For now, let's assume pings are directed or just ignored by server if not handled
                    // But to match previous "Ping" UI feature which seemed local, we'll implement a real ping relay.

                    if (msg.targetId) {
                        const target = Array.from(clients.values()).find(c => c.id === msg.targetId);
                        if (target) {
                            target.ws.send(JSON.stringify({
                                type: 'ping',
                                from: clientId
                            }));
                        }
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
                broadcast({
                    type: 'peer-left',
                    payload: { id: client.id }
                });
            }
        });
    });

    // Keep-alive interval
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

    function broadcast(msg, excludeWs) {
        const data = JSON.stringify(msg);
        wss.clients.forEach((client) => {
            if (client !== excludeWs && client.readyState === 1) {
                client.send(data);
            }
        });
    }

    return app;
}

// Auto-start if run directly
if (process.argv[1] === fileURLToPath(import.meta.url)) {
    startServer(312);
}
