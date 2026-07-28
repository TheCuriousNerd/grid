// External browser windows for core.browser.
//
// Each browser is a real desktop BrowserWindow: a small "shell" page (served
// from the same trusted HTTP origin as the Grid renderer) draws the toolbar,
// and the web content itself lives in a separate WebContentsView beneath it.
// The content view runs fully sandboxed with no preload and its own persistent
// profile-scoped session partition, so browsed pages never share cookies,
// storage, or any bridge surface with the Grid renderer or another profile.
//
// WebContentsView, not BrowserView: the latter has been deprecated since
// Electron 30. The shapes are close but not identical — the child is attached
// with `win.contentView.addChildView(view)` rather than `win.setBrowserView`,
// it is torn down with `removeChildView` + `webContents.close()`, and it
// defaults to an OPAQUE background where BrowserView was transparent, so the
// explicit transparent background below is load-bearing rather than cosmetic.

import { BrowserWindow, WebContentsView, ipcMain } from 'electron';
import path from 'path';
import { fileURLToPath } from 'url';

import { copyGuestText, showGuestContextMenu } from './browser-menu.js';
import { isMaterialPopupDisposition, takePopupToken } from './browser-popup-policy.js';
import { applyBrowsedIdentity } from './browser-identity.js';
import { externalBrowserPartition } from './browser-partitions.js';
import { resolveBrowserInput, sanitizeBrowserUrl, sanitizeGuestUrl } from './browser-urls.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const TOOLBAR_HEIGHT = 44;
// Concrete persistent partitions are derived from the unlocked profile.
const MAX_BROWSER_WINDOWS = 24;
// A page that calls window.open() in a loop would otherwise spawn desktop
// windows up to MAX_BROWSER_WINDOWS and refill every slot the user closes.
// The cap counts the whole popup tree, including the window the user opened.
const MAX_WINDOWS_PER_ORIGIN = 5;

const shells = new Map(); // shellId -> shell record
const shellsByWebContentsId = new Map(); // shell webContents.id -> shell record
const shellsByOpener = new Map(); // opener BrowserWindow -> Set<shell record>
let nextShellId = 1;
let resolveShellUrl = null;
let hardenSession = null;
let profileForWindow = null;

function prepareBrowserSession(partition) {
    if (typeof hardenSession !== 'function') return;
    // The pop-out deliberately keeps `blockLoopback` and `restrictSchemes` off.
    // It is the surface a user reaches through an explicit `browse window
    // <url>`, and browsing a local dev server is a supported use of it (see
    // sanitizeBrowserUrl's contract in browser-urls.js). Guest-*initiated*
    // navigation is still refused loopback below, and the backend's own
    // origin/Host guards cover cross-origin fetches. `plugins: true` on the
    // content view (Chromium's PDF viewer) is also why the scheme allowlist
    // stays off here.
    hardenSession(partition, {
        allowFullscreen: true,
        blockLoopback: false,
        denyDownloads: false,
        restrictSchemes: false
    });
}

function popupsForOrigin(originId) {
    let count = 0;
    for (const record of shells.values()) {
        if (record.originId === originId) count++;
    }
    return count;
}

// The single path from a pop-out to another pop-out, shared by
// window.open/target=_blank and the context menu's "open link" items, so the
// per-origin cap, the token bucket and the URL policy cannot be routed around by
// whichever caller someone adds next. Threading originId is what keeps
// closeExternalBrowser able to close the whole popup tree.
function openPopupWindow(shell, rawUrl) {
    const refuse = () => {
        shell.blockedPopups++;
        sendState(shell);
        return false;
    };
    const url = sanitizeGuestUrl(rawUrl);
    if (!url) return refuse();
    if (popupsForOrigin(shell.originId) >= MAX_WINDOWS_PER_ORIGIN) return refuse();
    if (!takePopupToken(shell)) return refuse();
    try {
        if (shell.opener.isDestroyed()) return refuse();
        openExternalBrowser(url, shell.opener, shell.originId);
    } catch {
        return refuse(); // rejected URL or window cap
    }
    return true;
}

// Hand this window's page back to the Grid window that opened it, which turns it
// into a panel that can be placed in the world. Shared by the toolbar's `pop-in`
// command and the context menu item. Only the address travels — the two
// partitions are never unified, so a signed-in page arrives signed out.
function popInShell(shell) {
    const contents = shell.view?.webContents;
    const target = sanitizeGuestUrl(contents?.getURL() || shell.pendingUrl || '');
    const opener = shell.opener;
    if (!target || !opener || opener.isDestroyed()) return false;
    opener.webContents.send('grid:browser-pop-in', { url: target });
    opener.focus();
    // Close this whole popup tree; the panel is the page's home now.
    closeExternalBrowser(shell.id, opener);
    return true;
}

function shellState(shell) {
    const contents = shell.view?.webContents;
    if (!contents || contents.isDestroyed()) {
        return {
            url: '', title: '', loading: false, canGoBack: false, canGoForward: false,
            error: shell.lastError, blockedPopups: shell.blockedPopups || 0
        };
    }
    return {
        url: contents.getURL() || shell.pendingUrl || '',
        title: contents.getTitle() || '',
        loading: contents.isLoading(),
        // navigationHistory.*, not the top-level canGoBack/goBack pair, which
        // has been deprecated since Electron 32. Unlike a panel, a pop-out's
        // view is never re-parented, so the guest's own history is authoritative
        // here — the panel deliberately keeps its own (see browser-panels.js).
        canGoBack: contents.navigationHistory.canGoBack(),
        canGoForward: contents.navigationHistory.canGoForward(),
        error: shell.lastError,
        // Surfaced rather than swallowed: a page whose popups were refused
        // should be able to say so instead of appearing simply broken.
        blockedPopups: shell.blockedPopups || 0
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
    const profileScope = profileForWindow?.(opener) || null;
    if (!profileScope) throw new Error('Unlock a Grid profile before opening a browser window');
    const partition = externalBrowserPartition(profileScope);
    prepareBrowserSession(partition);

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

    const view = new WebContentsView({
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true,
            partition,
            // Chromium's built-in PDF viewer so linked PDFs open in place.
            plugins: true
        }
    });
    // WebContentsView paints opaque white by default, which flashes over the
    // toolbar strip during layout. BrowserView did not.
    view.setBackgroundColor('#00000000');

    const shell = {
        id: nextShellId++,
        win,
        view,
        opener,
        profileScope,
        partition,
        pendingUrl: url,
        lastError: null,
        contentFullscreen: false,
        blockedPopups: 0
    };
    // Popups (window.open/target=_blank) never surface an id to the renderer
    // module, so they inherit the module-opened ancestor's id. Closing that
    // id closes the whole popup tree — a real module unload leaves nothing
    // unmanaged behind.
    shell.originId = originId ?? shell.id;
    shells.set(shell.id, shell);
    // Captured now, because by the time 'closed' fires the window is destroyed
    // and reading win.webContents throws "Object has been destroyed".
    const shellContentsId = win.webContents.id;
    shellsByWebContentsId.set(shellContentsId, shell);
    trackOpener(opener, shell);

    // The shell page is trusted chrome from our own origin. It must never
    // navigate anywhere else or open windows of its own.
    win.webContents.on('will-navigate', (event) => event.preventDefault());
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('did-finish-load', () => sendState(shell));

    // Browsed content stays on the web, and never reaches the local machine:
    // Grid's backend, its WebSocket router, and Grid's own app all live on
    // loopback, so guest-initiated navigation uses sanitizeGuestUrl while the
    // module-initiated open above keeps sanitizeBrowserUrl.
    //
    // `will-navigate` alone is not enough. It does not fire for server-side
    // redirects, so a public URL that 302s to http://localhost:312 would
    // otherwise commit unchecked.
    // All three take a `details` event object carrying `.url`; the positional
    // url argument is long deprecated, and 'will-frame-navigate' never had one.
    // Subframes are checked too — an iframe pointed at Grid's backend is
    // exactly the case worth refusing.
    for (const event of ['will-navigate', 'will-redirect', 'will-frame-navigate']) {
        view.webContents.on(event, (details) => {
            if (!sanitizeGuestUrl(details?.url)) details.preventDefault();
        });
    }
    const identityReady = applyBrowsedIdentity(view.webContents, {
        userAgent: view.webContents.getUserAgent?.() || ''
    });
    // Middle/ctrl-clicked links and window.open spawn another managed browser
    // window for the same opener, subject to a per-origin cap and a token
    // bucket so a `for(;;) window.open()` cannot carpet the desktop.
    view.webContents.setWindowOpenHandler(({ url: targetUrl, disposition }) => {
        if (!isMaterialPopupDisposition(disposition)) {
            shell.blockedPopups++;
            sendState(shell);
            return { action: 'deny' };
        }
        openPopupWindow(shell, targetUrl);
        return { action: 'deny' };
    });

    // Electron provides no default context menu for a webContents, so a
    // right-click in the pop-out did nothing either. Same menu as the panel, so
    // the two surfaces stay consistent.
    view.webContents.on('context-menu', (_event, params) => {
        const contents = shell.view?.webContents;
        if (!shell.win || shell.win.isDestroyed() || !contents || contents.isDestroyed()) return;
        const alive = () => !shell.win.isDestroyed()
            && !!shell.view?.webContents && !shell.view.webContents.isDestroyed();
        const withState = (run) => () => {
            if (!alive()) return;
            run();
            sendState(shell);
        };
        const history = () => shell.view.webContents.navigationHistory;
        showGuestContextMenu({
            params,
            window: shell.win,
            surface: {
                kind: 'window',
                // Unlike a panel, a pop-out's view is never re-parented, so the
                // guest's own history is authoritative here.
                canGoBack: history().canGoBack(),
                canGoForward: history().canGoForward(),
                canPopIn: true,
                allowDownloads: true
            },
            actions: {
                back: withState(() => { if (history().canGoBack()) history().goBack(); }),
                forward: withState(() => { if (history().canGoForward()) history().goForward(); }),
                reload: withState(() => { shell.lastError = null; shell.view.webContents.reload(); }),
                undo: withState(() => shell.view.webContents.undo()),
                redo: withState(() => shell.view.webContents.redo()),
                cut: withState(() => shell.view.webContents.cut()),
                copy: withState(() => shell.view.webContents.copy()),
                paste: withState(() => shell.view.webContents.paste()),
                'select-all': withState(() => shell.view.webContents.selectAll()),
                'open-link': (item) => { if (alive()) openPopupWindow(shell, item.url); },
                'open-image': (item) => { if (alive()) openPopupWindow(shell, item.url); },
                'copy-link': (item) => copyGuestText(item.url),
                'copy-image-address': (item) => copyGuestText(item.url),
                'save-image': (item) => { if (alive()) shell.view.webContents.downloadURL(item.url); },
                'pop-in': () => { if (alive()) popInShell(shell); }
            }
        });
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

    win.contentView.addChildView(view);
    for (const event of ['resize', 'maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen']) {
        win.on(event, () => layoutShell(shell));
    }
    layoutShell(shell);

    win.once('closed', () => {
        shells.delete(shell.id);
        shellsByWebContentsId.delete(shellContentsId);
        shellsByOpener.get(opener)?.delete(shell);
        // A child view is not destroyed with its window; close its contents
        // explicitly or the browsed page keeps running after the window goes.
        try { shell.view.webContents.close(); } catch { /* already gone */ }
    });

    win.loadURL(resolveShellUrl()).catch((error) => {
        console.error('[Browser] Could not load the toolbar shell page:', error);
    });
    void identityReady.then(() => {
        if (!shell.view?.webContents || shell.view.webContents.isDestroyed()) return;
        loadContentUrl(shell, url);
    });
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

export function releaseExternalBrowsersForWindow(opener) {
    let closed = 0;
    for (const shell of [...shells.values()]) {
        if (shell.opener !== opener || !shell.win || shell.win.isDestroyed()) continue;
        shell.win.close();
        closed++;
    }
    return closed;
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

export function setupExternalBrowserWindows({
    resolveShellUrl: resolver,
    authorizedGridWindow,
    browserProfileForWindow,
    hardenBrowsedSession
}) {
    resolveShellUrl = resolver;
    hardenSession = hardenBrowsedSession;
    profileForWindow = browserProfileForWindow;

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
                const url = resolveBrowserInput(payload.url);
                if (url) {
                    shell.lastError = null;
                    loadContentUrl(shell, url);
                }
                break;
            }
            case 'back':
                if (contents.navigationHistory.canGoBack()) contents.navigationHistory.goBack();
                break;
            case 'forward':
                if (contents.navigationHistory.canGoForward()) contents.navigationHistory.goForward();
                break;
            case 'reload':
                shell.lastError = null;
                contents.reload();
                break;
            case 'stop':
                contents.stop();
                break;
            case 'pop-in':
                if (popInShell(shell)) return shellState(shell);
                break;
            default:
                break;
        }
        return shellState(shell);
    });
}
