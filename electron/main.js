import { app, BrowserWindow } from 'electron';
import path from 'path';
import { fileURLToPath } from 'url';

import { startServer } from '../server/server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));


// Start backend
const userDataPath = app.getPath('userData');
const dataDir = path.join(userDataPath, 'grid_data');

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
