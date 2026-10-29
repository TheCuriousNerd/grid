import { BROADCAST_OUTPUT_PATH } from './broadcast-output.js';

function isBroadcastRequest({ url, frameName } = {}) {
    if (typeof frameName === 'string' && frameName.startsWith('grid-broadcast-')) return true;
    try {
        return decodeURIComponent(new URL(url).pathname).toLowerCase() === BROADCAST_OUTPUT_PATH;
    } catch {
        return false;
    }
}

function isOrdinaryWindowUrl(url, ownerUrl) {
    try {
        const target = new URL(url);
        if (isBroadcastRequest({ url })) return false;
        if (target.protocol === 'http:' || target.protocol === 'https:') return true;
        // Blob URLs belong to the creating session. A separate browser-panel
        // partition cannot resolve the bytes opened by FileManager.
        const owner = new URL(ownerUrl);
        return target.protocol === 'blob:' && owner.origin !== 'null'
            && target.origin === owner.origin;
    } catch {
        return false;
    }
}

// The main renderer opens files and Code IDE as well as the OBS canvas. Keep
// broadcast admission and child ownership separate from ordinary web windows;
// a rejected broadcast request must never fall through to the ordinary path.
export function installMainWindowOpenHandler(owner, { broadcastOutputs, preloadPath }) {
    owner.webContents.setWindowOpenHandler((details) => {
        if (isBroadcastRequest(details)) return broadcastOutputs.windowOpen(owner, details);
        if (!isOrdinaryWindowUrl(details.url, owner.webContents.getURL())) return { action: 'deny' };
        return {
            action: 'allow',
            overrideBrowserWindowOptions: {
                webPreferences: {
                    sandbox: true, nodeIntegration: false, contextIsolation: true,
                    webviewTag: false, preload: preloadPath, plugins: true
                }
            }
        };
    });
    owner.webContents.on('did-create-window', (child, details) => {
        if (isBroadcastRequest(details)) {
            broadcastOutputs.didCreateWindow(owner, child, details);
            return;
        }
        const ownerUrl = owner.webContents.getURL();
        if (!isOrdinaryWindowUrl(details.url, ownerUrl)) {
            child.destroy();
            return;
        }
        child.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
        const guardNavigation = (event, url) => {
            if (!isOrdinaryWindowUrl(url, ownerUrl)) event.preventDefault();
        };
        child.webContents.on('will-navigate', guardNavigation);
        child.webContents.on('will-redirect', guardNavigation);
    });
}
