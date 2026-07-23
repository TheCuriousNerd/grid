// External browser windows for the ext.web-browser module.
//
// Each browser is a real desktop BrowserWindow: a small "shell" page (served
// from the same trusted HTTP origin as the Grid renderer) draws the toolbar,
// and the web content itself lives in a separate BrowserView beneath it. The
// content view runs fully sandboxed with no preload and its own persistent
// session partition, so browsed pages never share cookies, storage, or any
// bridge surface with the Grid renderer.

import { BrowserView, BrowserWindow, ipcMain, session } from 'electron';
import path from 'path';
import { fileURLToPath } from 'url';

import { sanitizeBrowserUrl } from './browser-urls.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const TOOLBAR_HEIGHT = 44;
const BROWSER_PARTITION = 'persist:grid-external-browser';
const MAX_BROWSER_WINDOWS = 24;

const shells = new Map(); // shellId -> shell record
const shellsByWebContentsId = new Map(); // shell webContents.id -> shell record
const shellsByOpener = new Map(); // opener BrowserWindow -> Set<shell record>
let nextShellId = 1;
let browserSessionPrepared = false;
let resolveShellUrl = null;

function prepareBrowserSession() {
    if (browserSessionPrepared) return;
    browserSessionPrepared = true;
    const ses = session.fromPartition(BROWSER_PARTITION);
    // Browsed pages are arbitrary; grant only low-risk capabilities and deny
    // everything that reaches devices, location, or notifications.
    const allowed = new Set(['fullscreen', 'pointerLock', 'clipboard-sanitized-write']);
    ses.setPermissionRequestHandler((_webContents, permission, callback) => {
        callback(allowed.has(permission));
    });
}

function shellState(shell) {
    const contents = shell.view?.webContents;
    if (!contents || contents.isDestroyed()) {
        return { url: '', title: '', loading: false, canGoBack: false, canGoForward: false, error: shell.lastError };
    }
    return {
        url: contents.getURL() || shell.pendingUrl || '',
        title: contents.getTitle() || '',
        loading: contents.isLoading(),
        canGoBack: contents.canGoBack(),
        canGoForward: contents.canGoForward(),
        error: shell.lastError
    };
}

function sendState(shell) {
    const target = shell.win;
    if (!target || target.isDestroyed() || target.webContents.isDestroyed()) return;
    const state = shellState(shell);
    const title = state.title || state.url || 'Browser';
    try { target.setTitle(title); } catch { /* window mid-teardown */ }
    target.webContents.send('grid:browser-shell-state', state);
}

function layoutShell(shell) {
    if (!shell.win || shell.win.isDestroyed()) return;
    const [width, height] = shell.win.getContentSize();
    const top = shell.contentFullscreen ? 0 : TOOLBAR_HEIGHT;
    shell.view.setBounds({ x: 0, y: top, width, height: Math.max(0, height - top) });
}

function trackOpener(opener, shell) {
    let set = shellsByOpener.get(opener);
    if (!set) {
        set = new Set();
        shellsByOpener.set(opener, set);
        // When the Grid window that spawned these browsers goes away, close
        // them too — otherwise unmanaged orphans keep the app alive after
        // the last Grid window closes.
        opener.once('closed', () => {
            const orphans = shellsByOpener.get(opener);
            shellsByOpener.delete(opener);
            for (const record of orphans || []) {
                if (record.win && !record.win.isDestroyed()) record.win.close();
            }
        });
    }
    set.add(shell);
}

export function openExternalBrowser(rawUrl, opener, originId = null) {
    const url = sanitizeBrowserUrl(rawUrl);
    if (!url) throw new Error('Only http(s) web addresses can be opened');
    if (typeof resolveShellUrl !== 'function') throw new Error('External browser windows are unavailable');
    if (shells.size >= MAX_BROWSER_WINDOWS) throw new Error('Too many browser windows are open');
    prepareBrowserSession();

    const win = new BrowserWindow({
        width: 1100,
        height: 780,
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true,
            preload: path.join(__dirname, 'browser-shell-preload.cjs')
        }
    });

    const view = new BrowserView({
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true,
            partition: BROWSER_PARTITION,
            // Chromium's built-in PDF viewer so linked PDFs open in place.
            plugins: true
        }
    });

    const shell = {
        id: nextShellId++,
        win,
        view,
        opener,
        pendingUrl: url,
        lastError: null,
        contentFullscreen: false
    };
    // Popups (window.open/target=_blank) never surface an id to the renderer
    // module, so they inherit the module-opened ancestor's id. Closing that
    // id closes the whole popup tree — a real module unload leaves nothing
    // unmanaged behind.
    shell.originId = originId ?? shell.id;
    shells.set(shell.id, shell);
    shellsByWebContentsId.set(win.webContents.id, shell);
    trackOpener(opener, shell);

    // The shell page is trusted chrome from our own origin. It must never
    // navigate anywhere else or open windows of its own.
    win.webContents.on('will-navigate', (event) => event.preventDefault());
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('did-finish-load', () => sendState(shell));

    // Browsed content stays on the web. Middle/ctrl-clicked links and
    // window.open spawn another managed browser window for the same opener.
    view.webContents.on('will-navigate', (event, targetUrl) => {
        if (!sanitizeBrowserUrl(targetUrl)) event.preventDefault();
    });
    view.webContents.setWindowOpenHandler(({ url: targetUrl }) => {
        try {
            if (!opener.isDestroyed()) openExternalBrowser(targetUrl, opener, shell.originId);
        } catch { /* rejected URL or window cap */ }
        return { action: 'deny' };
    });

    for (const event of ['did-navigate', 'did-navigate-in-page', 'page-title-updated',
        'did-start-loading', 'did-stop-loading']) {
        view.webContents.on(event, () => {
            if (event === 'did-navigate') shell.lastError = null;
            sendState(shell);
        });
    }
    view.webContents.on('did-fail-load', (_event, code, description, failedUrl, isMainFrame) => {
        // -3 is Chromium's benign ERR_ABORTED (e.g. a cancelled navigation).
        if (!isMainFrame || code === -3) return;
        shell.lastError = `Could not load ${failedUrl} (${description || code})`;
        sendState(shell);
    });
    view.webContents.on('enter-html-full-screen', () => {
        shell.contentFullscreen = true;
        layoutShell(shell);
    });
    view.webContents.on('leave-html-full-screen', () => {
        shell.contentFullscreen = false;
        layoutShell(shell);
    });

    win.setBrowserView(view);
    for (const event of ['resize', 'maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen']) {
        win.on(event, () => layoutShell(shell));
    }
    layoutShell(shell);

    win.once('closed', () => {
        shells.delete(shell.id);
        shellsByWebContentsId.delete(win.webContents.id);
        shellsByOpener.get(opener)?.delete(shell);
        try { shell.view.webContents.destroy?.(); } catch { /* already gone */ }
    });

    win.loadURL(resolveShellUrl()).catch((error) => {
        console.error('[Browser] Could not load the toolbar shell page:', error);
    });
    loadContentUrl(shell, url);
    return { id: shell.id, url };
}

// loadURL rejects on ordinary browsing failures (bad DNS, refused
// connections). Route those into the shared error/state path instead of
// leaving an unhandled rejection in the main process; did-fail-load usually
// records the detailed error first, so don't overwrite it.
function loadContentUrl(shell, url) {
    shell.view.webContents.loadURL(url).catch((error) => {
        if (!shell.lastError) {
            shell.lastError = `Could not load ${url} (${error?.message || error})`;
        }
        sendState(shell);
    });
}

export function closeExternalBrowser(id, opener) {
    const shell = shells.get(id);
    if (!shell || shell.opener !== opener) return false;
    // Close the shell and every popup it (transitively) spawned.
    for (const record of shells.values()) {
        if (record.originId !== shell.originId) continue;
        if (record.win && !record.win.isDestroyed()) record.win.close();
    }
    return true;
}

// Resolve the shell record for a toolbar IPC sender, or null when the sender
// is not the main frame of a shell window this process created.
function authorizedShell(event) {
    const shell = shellsByWebContentsId.get(event.sender.id);
    if (!shell) return null;
    if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame) return null;
    return shell;
}

export function setupExternalBrowserWindows({ resolveShellUrl: resolver, authorizedGridWindow }) {
    resolveShellUrl = resolver;

    // The Grid renderer's narrow bridge: open/close a browser window. URLs
    // are re-validated here; the renderer's own normalization is only UX.
    ipcMain.handle('grid:browser-open', (event, payload = {}) => {
        const opener = authorizedGridWindow(event);
        if (!opener) throw new Error('Browser window request is not authorized');
        return openExternalBrowser(payload.url, opener);
    });

    ipcMain.handle('grid:browser-close', (event, payload = {}) => {
        const opener = authorizedGridWindow(event);
        if (!opener) throw new Error('Browser window request is not authorized');
        return { closed: closeExternalBrowser(payload.id, opener) };
    });

    // Toolbar commands from a shell window's own chrome page.
    ipcMain.handle('grid:browser-shell-command', (event, payload = {}) => {
        const shell = authorizedShell(event);
        if (!shell) throw new Error('Browser command is not authorized');
        const contents = shell.view?.webContents;
        if (!contents || contents.isDestroyed()) return shellState(shell);
        switch (payload.action) {
            case 'navigate': {
                const url = sanitizeBrowserUrl(payload.url);
                if (url) {
                    shell.lastError = null;
                    loadContentUrl(shell, url);
                }
                break;
            }
            case 'back':
                if (contents.canGoBack()) contents.goBack();
                break;
            case 'forward':
                if (contents.canGoForward()) contents.goForward();
                break;
            case 'reload':
                shell.lastError = null;
                contents.reload();
                break;
            case 'stop':
                contents.stop();
                break;
            default:
                break;
        }
        return shellState(shell);
    });
}
