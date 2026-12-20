// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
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

function protectChild(child, details, ownerUrl) {
    const isBlob = new URL(details.url).protocol === 'blob:';
    child.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    const guardNavigation = (event, legacyUrl) => {
        const url = event.url ?? legacyUrl;
        // Chromium's native PDF viewer loads an internal extension subframe.
        // It must remain usable without allowing page-selected extensions or
        // top-level navigation out of the file viewer.
        if (event.isMainFrame === false
            && url?.startsWith('chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/')) return;
        // A creator-session blob is only a passive view of its original bytes.
        // A PDF link must not turn it into an active page in Grid's session.
        const allowed = isBlob
            ? url?.split('#', 1)[0] === details.url.split('#', 1)[0]
            : isOrdinaryWindowUrl(url, ownerUrl) && !url.startsWith('blob:');
        if (!allowed) event.preventDefault();
    };
    for (const event of ['will-navigate', 'will-redirect', 'will-frame-navigate']) {
        child.webContents.on(event, guardNavigation);
    }
}

// The main renderer opens files and Code IDE as well as the OBS canvas. Keep
// broadcast admission and child ownership separate from ordinary web windows;
// a rejected broadcast request must never fall through to the ordinary path.
export function installMainWindowOpenHandler(owner, {
    broadcastOutputs, preloadPath, prepareWebSession, createWebWindow
}) {
    const ordinaryChildren = new Set();
    const trackChild = (child) => {
        ordinaryChildren.add(child);
        child.once('closed', () => ordinaryChildren.delete(child));
    };
    const retireChildren = () => {
        const children = [...ordinaryChildren];
        ordinaryChildren.clear();
        for (const child of children) {
            if (!child.isDestroyed()) child.destroy();
        }
    };
    // Lock/switch/reload replaces the owner document without closing its native
    // window. Retire its file views and authenticated pages with that profile
    // generation, matching main.js's browser-panel and broadcast cleanup.
    owner.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
        if (isMainFrame && !isInPlace) retireChildren();
    });
    owner.webContents.on('render-process-gone', retireChildren);
    owner.once('closed', retireChildren);
    owner.webContents.setWindowOpenHandler((details) => {
        if (isBroadcastRequest(details)) return broadcastOutputs.windowOpen(owner, details);
        const ownerUrl = owner.webContents.getURL();
        if (!isOrdinaryWindowUrl(details.url, ownerUrl)) return { action: 'deny' };
        const isBlob = new URL(details.url).protocol === 'blob:';
        const webPreferences = {
            sandbox: true, nodeIntegration: false, contextIsolation: true,
            webviewTag: false, preload: preloadPath, plugins: true,
            javascript: true
        };
        if (isBlob) {
            return { action: 'allow', overrideBrowserWindowOptions: { webPreferences } };
        }
        // Chromium has already allocated a creator-session WebContents for a
        // native window.open. Electron 43 ignores session/partition overrides
        // on that object. Cancel it and create the GET viewer ourselves so the
        // hardened browsing session is in effect before any page can run.
        if (details.postBody || typeof createWebWindow !== 'function') return { action: 'deny' };
        const partition = prepareWebSession?.();
        if (typeof partition !== 'string' || !partition) return { action: 'deny' };
        const child = createWebWindow({
            width: 1100, height: 780,
            webPreferences: { ...webPreferences, partition }
        });
        protectChild(child, details, ownerUrl);
        trackChild(child);
        // Chromium renders its normal network error page on load failure.
        void child.loadURL(details.url).catch(() => {});
        return { action: 'deny' };
    });
    owner.webContents.on('did-create-window', (child, details) => {
        if (isBroadcastRequest(details)) {
            broadcastOutputs.didCreateWindow(owner, child, details);
            return;
        }
        const ownerUrl = owner.webContents.getURL();
        if (!isOrdinaryWindowUrl(details.url, ownerUrl) || !details.url.startsWith('blob:')) {
            child.destroy();
            return;
        }
        protectChild(child, details, ownerUrl);
        trackChild(child);
    });
}
