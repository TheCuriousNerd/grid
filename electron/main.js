import { app, BrowserWindow } from 'electron';
import path from 'path';
import { fileURLToPath } from 'url';

import { startServer } from '../server/server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));


// Determine data directory: use project folder for dev, App Support for production
const isDevLocalData = process.env.DEV_LOCAL_DATA === 'true';
const userDataPath = isDevLocalData
    ? path.join(__dirname, '..')
    : app.getPath('userData');
const dataDir = path.join(userDataPath, 'grid_data');

console.log(`Data directory: ${dataDir} (dev local: ${isDevLocalData})`);

let serverPort = 312;

app.whenReady().then(async () => {
    try {
        // The server also serves the built app (dist/) so the window loads
        // over http://localhost instead of file:// — file URLs can't spawn
        // Workers or fetch wasm/font assets (pdf.js image decoding).
        const { port } = await startServer(312, dataDir, path.join(__dirname, '../dist'));
        serverPort = port;
        console.log(`Background server started on port ${port}`);
    } catch (e) {
        console.error('Failed to start background server:', e);
    }

    createWindow();

    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) {
            createWindow();
        }
    });
});

const createWindow = () => {
    const win = new BrowserWindow({
        width: 1200,
        height: 800,
        webPreferences: {
            nodeIntegration: true,
            contextIsolation: false, // For simplicity in this demo, usually true + preload
            // Keep rAF/timers running while minimized or unfocused so the
            // engine loop, presence, and sync stay live in the background.
            backgroundThrottling: false,
            // Chromium's built-in PDF viewer (used by the file viewer's
            // iframe fallback) is a plugin and is disabled by default.
            plugins: true,
        },
    });

    const queryInfo = `?serverPort=${serverPort}`;

    // In dev, load vite server
    if (process.env.npm_lifecycle_event === 'electron') {
        win.loadURL('http://localhost:5173' + queryInfo);
    } else {
        // Production: the bundled server serves dist/ (see whenReady) —
        // loading over http keeps Workers and asset fetches working.
        win.loadURL(`http://localhost:${serverPort}/index.html` + queryInfo);
    }
};


app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
        app.quit();
    }
});
