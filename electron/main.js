import { app, BrowserWindow, ipcMain } from 'electron';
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
let createFileReferenceToken = null;
const gridWindows = new Set();
const gridWindowOrigins = new Map();

// The renderer can ask the embedded backend to prepare an opaque capability,
// but the absolute source path never crosses the local HTTP API. Only a
// BrowserWindow created by this process may use the authority.
ipcMain.handle('grid:prepare-file-reference', async (event, payload = {}) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    let senderUrl = null;
    try { senderUrl = new URL(event.senderFrame?.url || ''); } catch { /* unauthorized below */ }
    const trustedOrigin = senderUrl?.protocol === 'http:' && senderUrl.hostname === 'localhost' &&
        senderUrl.origin === gridWindowOrigins.get(win);
    const isMainFrame = event.senderFrame && event.senderFrame === event.sender.mainFrame;
    if (!win || !gridWindows.has(win) || !isMainFrame || !trustedOrigin) {
        throw new Error('File reference request is not authorized');
    }
    if (typeof createFileReferenceToken !== 'function') {
        throw new Error('Local file references are unavailable');
    }
    try {
        return createFileReferenceToken(payload.sourcePath, {
            expectedSize: payload.expectedSize,
            expectedLastModified: payload.expectedLastModified
        });
    } catch (error) {
        // Backend reference errors are intentionally path-free. Preserve the
        // actionable reason without serializing a Node filesystem error.
        throw new Error(error?.message || 'Could not prepare the selected file');
    }
});

app.whenReady().then(async () => {
    try {
        // The server also serves the built app (dist/) so the window loads
        // over http://localhost instead of file:// — file URLs can't spawn
        // Workers or fetch wasm/font assets (pdf.js image decoding).
        const started = await startServer(312, dataDir, path.join(__dirname, '../dist'));
        const { port } = started;
        serverPort = port;
        createFileReferenceToken = started.createFileReferenceToken;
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
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true,
            preload: path.join(__dirname, 'preload.cjs'),
            // Keep rAF/timers running while minimized or unfocused so the
            // engine loop, presence, and sync stay live in the background.
            backgroundThrottling: false,
            // Chromium's built-in PDF viewer (used by the file viewer's
            // iframe fallback) is a plugin and is disabled by default.
            plugins: true,
        },
    });
    gridWindows.add(win);
    win.once('closed', () => {
        gridWindows.delete(win);
        gridWindowOrigins.delete(win);
    });

    const queryInfo = `?serverPort=${serverPort}`;
    const targetUrl = process.env.npm_lifecycle_event === 'electron'
        ? `http://localhost:5173${queryInfo}`
        : `http://localhost:${serverPort}/index.html${queryInfo}`;
    gridWindowOrigins.set(win, new URL(targetUrl).origin);

    // In dev, load vite server
    // Production uses the bundled server's dist/ path; both modes stay on HTTP
    // so Workers and PDF runtime assets remain available.
    win.loadURL(targetUrl);
};


app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
        app.quit();
    }
});
