import { app, BrowserWindow, ipcMain } from 'electron';
import path from 'path';
import { fileURLToPath } from 'url';

import { startServer } from '../server/server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const isDevLocalData = process.env.DEV_LOCAL_DATA === 'true';
const instanceId = process.env.GRID_INSTANCE_ID || 'default';
const profileId = process.env.GRID_PROFILE_ID || 'default';
const attachOnly = process.env.GRID_ATTACH_ONLY === 'true';
const explicitServerHost = process.env.GRID_SERVER_HOST || 'localhost';
const explicitServerPort = Number(process.env.GRID_SERVER_PORT || 312);

const userDataPath = isDevLocalData
    ? path.join(__dirname, '..')
    : app.getPath('userData');
const dataDir = path.join(userDataPath, 'grid_data');

console.log(`Data directory: ${dataDir} (instance: ${instanceId}, profile: ${profileId}, attachOnly: ${attachOnly}, dev local: ${isDevLocalData})`);

let serverHost = explicitServerHost;
let serverPort = explicitServerPort;

// Enable spawning new windows from renderer
ipcMain.on('spawn-client', (event, options) => {
    const { instanceId: newInstance, profileId: newProfile, serverHost: newHost, serverPort: newPort } = options;
    console.log(`Spawning new client: instance=${newInstance}, profile=${newProfile}`);
    
    createWindow({
        instanceId: newInstance || instanceId,
        profileId: newProfile || `user-${Date.now().toString(36)}`,
        serverHost: newHost || serverHost,
        serverPort: newPort || serverPort
    });
});

app.whenReady().then(async () => {
    if (!attachOnly) {
        try {
            const { port } = await startServer(explicitServerPort, dataDir, instanceId);
            serverPort = port;
            console.log(`Background server started on ${serverHost}:${port} for instance ${instanceId}`);
        } catch (e) {
            console.error('Failed to start background server:', e);
        }
    } else {
        console.log(`Attaching renderer to existing server ${serverHost}:${serverPort}`);
    }

    createWindow({ instanceId, profileId, serverHost, serverPort });

    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) {
            createWindow({ instanceId, profileId, serverHost, serverPort });
        }
    });
});

function createWindow(options) {
    const { instanceId: iId, profileId: pId, serverHost: sHost, serverPort: sPort } = options;

    const win = new BrowserWindow({
        width: 1200,
        height: 800,
        webPreferences: {
            nodeIntegration: true,
            contextIsolation: false,
        },
    });

    const queryInfo = `?serverHost=${encodeURIComponent(sHost)}&serverPort=${sPort}&instanceId=${encodeURIComponent(iId)}&profileId=${encodeURIComponent(pId)}`;

    if (process.env.npm_lifecycle_event === 'electron') {
        win.loadURL('http://localhost:5173' + queryInfo);
    } else {
        win.loadFile(path.join(__dirname, '../dist/index.html'), { search: queryInfo });
    }
}

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
        app.quit();
    }
});
