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
        const { port } = await startServer(312, dataDir);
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
        },
    });

    const queryInfo = `?serverPort=${serverPort}`;

    // In dev, load vite server
    if (process.env.npm_lifecycle_event === 'electron') {
        win.loadURL('http://localhost:5173' + queryInfo);
    } else {
        win.loadFile(path.join(__dirname, '../dist/index.html'), { search: queryInfo });
    }
};


app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
        app.quit();
    }
});
