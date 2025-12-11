import express from 'express';
import cors from 'cors';
import bodyParser from 'body-parser';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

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

    app.listen(port, () => {
        console.log(`Grid Server running on port ${port}`);
        console.log(`Storage backend: ${DATA_DIR}`);
    });

    return app;
}

// Auto-start if run directly
if (process.argv[1] === fileURLToPath(import.meta.url)) {
    startServer(312);
}
