// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Tabbed desktop browser windows for core.browser.
//
// Each window has one trusted shell page and one sandboxed WebContentsView per
// tab. Only the selected/restored tab is materialized; after a tab has been
// selected its view stays alive while hidden so forms, media and scroll position
// survive normal tab switching. Browsed pages never receive a preload or Node
// access and ordinary/incognito tabs use separate profile-scoped sessions.

import { BrowserWindow, WebContentsView, ipcMain } from 'electron';
import crypto from 'crypto';
import path from 'path';
import { fileURLToPath } from 'url';

import {
    copyGuestText,
    showGuestContextMenu
} from './browser-menu.js';
import { isMaterialPopupDisposition, takePopupToken } from './browser-popup-policy.js';
import { applyBrowsedIdentity } from './browser-identity.js';
import { createEphemeralPartitionPool } from './browser-partition-pool.js';
import {
    MAX_EXTERNAL_BROWSER_TABS,
    normalizeExternalBrowserRestore
} from './browser-window-policy.js';
import {
    externalBrowserPartition,
    incognitoExternalBrowserPartition
} from './browser-partitions.js';
import { resolveBrowserInput, sanitizeBrowserUrl, sanitizeGuestUrl } from './browser-urls.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const DEFAULT_CHROME_HEIGHT = 78;
const MIN_CHROME_HEIGHT = 70;
// Menus and history live in the trusted shell, above (never inside) browsed
// content. Expanding the shell pushes the WebContentsView down so those controls
// cannot be covered by an arbitrary page.
const MAX_CHROME_HEIGHT = 420;
const MAX_BROWSER_WINDOWS = 24;
export { MAX_EXTERNAL_BROWSER_TABS } from './browser-window-policy.js';

const ZOOM_BASE = 1.2;
const MIN_ZOOM_LEVEL = Math.log(0.25) / Math.log(ZOOM_BASE);
const MAX_ZOOM_LEVEL = Math.log(5) / Math.log(ZOOM_BASE);
const ZOOM_STEP = 0.5;
const clampZoomLevel = (level) =>
    Math.min(MAX_ZOOM_LEVEL, Math.max(MIN_ZOOM_LEVEL, Number(level) || 0));

const shells = new Map();
const shellsByWebContentsId = new Map();
const shellsByOpener = new Map();
let nextShellId = 1;
let nextTabId = 1;
let resolveShellUrl = null;
let hardenSession = null;
let profileForWindow = null;
let onDownload = null;
let incognitoPartitions = null;

async function clearSessionData(ses, { strict = false } = {}) {
    const results = await Promise.allSettled(
        ['clearStorageData', 'clearCache', 'clearAuthCache'].map((method) => {
            try {
                return typeof ses?.[method] === 'function'
                    ? Promise.resolve(ses[method]())
                    : Promise.resolve();
            } catch (error) {
                return Promise.reject(error);
            }
        })
    );
    const failed = results.find((result) => result.status === 'rejected');
    if (strict && failed) throw failed.reason;
    return results.every((result) => result.status === 'fulfilled');
}

function prepareBrowserSession(partition) {
    if (typeof hardenSession !== 'function') return null;
    return hardenSession(partition, {
        allowFullscreen: true,
        allowMicrophone: true,
        allowCamera: true,
        allowDisplayCapture: true,
        permissionContext: 'desktop browser',
        // Explicit toolbar navigation may reach a local development server.
        // Page-created popups still pass through sanitizeGuestUrl below.
        blockLoopback: false,
        denyDownloads: false,
        onDownload,
        restrictSchemes: false
    });
}

function activeTab(shell) {
    return shell.tabs.find((tab) => tab.id === shell.activeTabId) || null;
}

function tabContents(tab) {
    const contents = tab?.view?.webContents;
    return contents && !contents.isDestroyed() ? contents : null;
}

function tabHistory(tab) {
    return tabContents(tab)?.navigationHistory || null;
}

function tabHistoryEntries(tab) {
    const history = tabHistory(tab);
    if (!history?.getAllEntries || !history?.getActiveIndex) {
        return { backEntries: [], forwardEntries: [] };
    }
    try {
        const entries = history.getAllEntries();
        const activeIndex = history.getActiveIndex();
        const item = (entry, index) => ({
            index,
            url: sanitizeBrowserUrl(entry?.url) || '',
            title: typeof entry?.title === 'string' ? entry.title.slice(0, 300) : ''
        });
        return {
            backEntries: entries.slice(0, activeIndex)
                .map(item)
                .filter((entry) => entry.url)
                .reverse(),
            forwardEntries: entries.slice(activeIndex + 1)
                .map((entry, offset) => item(entry, activeIndex + 1 + offset))
                .filter((entry) => entry.url)
        };
    } catch {
        return { backEntries: [], forwardEntries: [] };
    }
}

function tabState(tab) {
    const contents = tabContents(tab);
    if (!contents) {
        return {
            id: tab.id,
            url: tab.pendingUrl || '',
            title: tab.title || '',
            loading: false,
            ready: false,
            incognito: tab.incognito,
            audible: false,
            muted: tab.muted === true,
            error: tab.lastError || null,
            blockedPopups: tab.blockedPopups || 0,
            findMatches: 0,
            findActive: 0,
            zoom: tab.zoom || 0,
            canGoBack: false,
            canGoForward: false,
            backEntries: [],
            forwardEntries: []
        };
    }
    const history = tabHistory(tab);
    return {
        id: tab.id,
        url: contents.getURL() || tab.pendingUrl || '',
        title: contents.getTitle() || tab.title || '',
        loading: contents.isLoading(),
        ready: true,
        incognito: tab.incognito,
        audible: contents.isCurrentlyAudible?.() === true,
        muted: contents.isAudioMuted?.() === true,
        error: tab.lastError || null,
        blockedPopups: tab.blockedPopups || 0,
        findMatches: tab.findMatches || 0,
        findActive: tab.findActive || 0,
        zoom: Number.isFinite(tab.zoom) ? tab.zoom : (contents.getZoomLevel?.() || 0),
        canGoBack: history?.canGoBack?.() === true,
        canGoForward: history?.canGoForward?.() === true,
        ...tabHistoryEntries(tab)
    };
}

function shellState(shell) {
    const tabs = shell.tabs.map(tabState);
    const active = tabs.find((tab) => tab.id === shell.activeTabId) || null;
    const activeDetails = active ? { ...active } : null;
    if (activeDetails) delete activeDetails.id;
    return {
        id: shell.id,
        initialized: shell.initialized,
        restoreRequested: shell.restoreRequested,
        storageScope: shell.profileScope,
        maxTabs: MAX_EXTERNAL_BROWSER_TABS,
        activeId: shell.activeTabId,
        tabs,
        ...(activeDetails || {
            url: '',
            title: '',
            loading: false,
            canGoBack: false,
            canGoForward: false,
            error: null,
            blockedPopups: 0,
            findMatches: 0,
            findActive: 0,
            zoom: 0,
            backEntries: [],
            forwardEntries: []
        })
    };
}

function sendState(shell) {
    const target = shell.win;
    if (!target || target.isDestroyed() || target.webContents.isDestroyed()) return;
    const state = shellState(shell);
    const title = state.title || state.url || 'Browser';
    try {
        target.setTitle(state.tabs.length > 1 ? `${title} — ${state.tabs.length} tabs` : title);
    } catch { /* window mid-teardown */ }
    target.webContents.send('grid:browser-shell-state', state);
}

function notifyPageActivated(shell) {
    const target = shell.win;
    if (!target || target.isDestroyed() || target.webContents.isDestroyed()) return;
    target.webContents.send('grid:browser-shell-page-activated');
}

function notifyShortcut(shell, shortcut) {
    const target = shell.win;
    if (!target || target.isDestroyed() || target.webContents.isDestroyed()) return;
    target.webContents.send('grid:browser-shell-shortcut', shortcut);
}

function layoutShell(shell) {
    if (!shell.win || shell.win.isDestroyed()) return;
    const [width, height] = shell.win.getContentSize();
    const top = shell.contentFullscreen ? 0 : shell.chromeHeight;
    for (const tab of shell.tabs) {
        if (!tab.view) continue;
        tab.view.setBounds({ x: 0, y: top, width, height: Math.max(0, height - top) });
    }
}

function trackOpener(opener, shell) {
    let set = shellsByOpener.get(opener);
    if (!set) {
        set = new Set();
        shellsByOpener.set(opener, set);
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

function loadTabUrl(tab, rawUrl) {
    const url = sanitizeBrowserUrl(rawUrl);
    const contents = tabContents(tab);
    if (!url || !contents) return false;
    tab.pendingUrl = url;
    tab.lastError = null;
    contents.loadURL(url).catch((error) => {
        if (!tab.lastError) {
            tab.lastError = `Could not load ${url} (${error?.message || error})`;
        }
        sendState(tab.shell);
    });
    return true;
}

function openExplicitWindow(shell, rawUrl) {
    const url = sanitizeBrowserUrl(rawUrl);
    if (!url || shell.opener.isDestroyed()) return false;
    try {
        openExternalBrowser(url, shell.opener, shell.originId);
        return true;
    } catch {
        return false;
    }
}

function releaseTab(tab) {
    if (!tab) return;
    const shell = tab.shell;
    if (tab.view) {
        try { shell.win.contentView.removeChildView(tab.view); } catch { /* detached */ }
        try { tab.view.webContents.close(); } catch { /* already gone */ }
        tab.view = null;
    }
    if (tab.ephemeralLease && incognitoPartitions) {
        incognitoPartitions.release(tab.ephemeralLease);
        tab.ephemeralLease = null;
    }
}

function closeTab(shell, tabId, { closeEmptyWindow = true } = {}) {
    const index = shell.tabs.findIndex((tab) => tab.id === tabId);
    if (index === -1) return false;
    const [tab] = shell.tabs.splice(index, 1);
    const wasActive = shell.activeTabId === tabId;
    releaseTab(tab);
    if (wasActive) {
        shell.contentFullscreen = false;
        const next = shell.tabs[Math.min(index, shell.tabs.length - 1)] || null;
        shell.activeTabId = next?.id || null;
        if (next) activateTab(shell, next.id);
    }
    if (shell.tabs.length === 0 && closeEmptyWindow && !shell.win.isDestroyed()) {
        shell.win.close();
        return true;
    }
    layoutShell(shell);
    sendState(shell);
    return true;
}

function moveTab(shell, tabId, targetIndex) {
    const from = shell.tabs.findIndex((tab) => tab.id === tabId);
    const numeric = Number(targetIndex);
    if (from < 0 || !Number.isInteger(numeric)) return false;
    const to = Math.max(0, Math.min(shell.tabs.length - 1, numeric));
    if (from === to) return false;
    const [tab] = shell.tabs.splice(from, 1);
    shell.tabs.splice(to, 0, tab);
    sendState(shell);
    return true;
}

function popInTab(shell, tab = activeTab(shell)) {
    const contents = tabContents(tab);
    const target = sanitizeGuestUrl(contents?.getURL() || tab?.pendingUrl || '');
    const opener = shell.opener;
    if (!target || !opener || opener.isDestroyed()) return false;
    opener.webContents.send('grid:browser-pop-in', { url: target });
    opener.focus();
    closeTab(shell, tab.id);
    return true;
}

function wireTab(shell, tab) {
    const contents = tabContents(tab);
    if (!contents) return;

    for (const event of ['will-navigate', 'will-redirect', 'will-frame-navigate']) {
        contents.on(event, (details) => {
            if (!sanitizeGuestUrl(details?.url)) details.preventDefault();
        });
    }

    const identityReady = applyBrowsedIdentity(contents, {
        userAgent: contents.getUserAgent?.() || ''
    });

    // Page-created windows stay in this browser's tab strip. A separate OS
    // window always requires the local chrome or context-menu action.
    contents.setWindowOpenHandler(({ url, disposition }) => {
        const target = sanitizeGuestUrl(url);
        if (!target || !isMaterialPopupDisposition(disposition) || !takePopupToken(tab)) {
            tab.blockedPopups++;
            sendState(shell);
            return { action: 'deny' };
        }
        const opened = createTab(shell, {
            url: target,
            incognito: tab.incognito,
            activate: disposition !== 'background-tab'
        });
        if (!opened) {
            tab.blockedPopups++;
            sendState(shell);
        }
        return { action: 'deny' };
    });

    contents.on('context-menu', (_event, params) => {
        if (!tabContents(tab) || shell.win.isDestroyed()) return;
        const alive = () => !shell.win.isDestroyed() && !!tabContents(tab);
        const withState = (run) => () => {
            if (!alive()) return;
            run();
            sendState(shell);
        };
        const history = () => tabHistory(tab);
        showGuestContextMenu({
            params,
            window: shell.win,
            surface: {
                kind: 'window',
                canGoBack: history()?.canGoBack?.() === true,
                canGoForward: history()?.canGoForward?.() === true,
                canPopIn: true,
                allowDownloads: true,
                allowOpenWindow: true
            },
            actions: {
                back: withState(() => { if (history()?.canGoBack()) history().goBack(); }),
                forward: withState(() => { if (history()?.canGoForward()) history().goForward(); }),
                reload: withState(() => { tab.lastError = null; tabContents(tab)?.reload(); }),
                undo: withState(() => tabContents(tab)?.undo()),
                redo: withState(() => tabContents(tab)?.redo()),
                cut: withState(() => tabContents(tab)?.cut()),
                copy: withState(() => tabContents(tab)?.copy()),
                paste: withState(() => tabContents(tab)?.paste()),
                'select-all': withState(() => tabContents(tab)?.selectAll()),
                'open-link': (item) => {
                    if (alive()) createTab(shell, {
                        url: item.url,
                        incognito: tab.incognito,
                        activate: true
                    });
                },
                'open-link-window': (item) => {
                    if (alive()) openExplicitWindow(shell, item.url);
                },
                'open-image': (item) => {
                    if (alive()) createTab(shell, {
                        url: item.url,
                        incognito: tab.incognito,
                        activate: true
                    });
                },
                'open-image-window': (item) => {
                    if (alive()) openExplicitWindow(shell, item.url);
                },
                'copy-link': (item) => copyGuestText(item.url),
                'copy-image-address': (item) => copyGuestText(item.url),
                'save-image': (item) => {
                    if (alive()) tabContents(tab)?.downloadURL(item.url);
                },
                'pop-in': () => { if (alive()) popInTab(shell, tab); }
            }
        });
    });

    for (const event of [
        'did-navigate',
        'did-navigate-in-page',
        'page-title-updated',
        'did-start-loading',
        'did-stop-loading',
        'media-started-playing',
        'media-paused'
    ]) {
        contents.on(event, () => {
            if (event === 'did-navigate') tab.lastError = null;
            if (event === 'did-navigate' || event === 'did-navigate-in-page') {
                tab.zoom = contents.getZoomLevel?.() || 0;
            }
            tab.pendingUrl = contents.getURL() || tab.pendingUrl;
            tab.title = contents.getTitle() || tab.title;
            sendState(shell);
        });
    }
    contents.on('did-fail-load', (_event, code, description, failedUrl, isMainFrame) => {
        if (!isMainFrame || code === -3) return;
        tab.lastError = `Could not load ${failedUrl} (${description || code})`;
        sendState(shell);
    });
    contents.on('found-in-page', (_event, result) => {
        tab.findMatches = result?.matches || 0;
        tab.findActive = result?.activeMatchOrdinal || 0;
        sendState(shell);
    });
    contents.on('zoom-changed', (_event, direction) => {
        const step = direction === 'in' ? ZOOM_STEP : direction === 'out' ? -ZOOM_STEP : 0;
        if (!step) return;
        tab.zoom = clampZoomLevel(contents.getZoomLevel() + step);
        contents.setZoomLevel(tab.zoom);
        sendState(shell);
    });
    contents.on('focus', () => {
        if (shell.activeTabId === tab.id) notifyPageActivated(shell);
    });
    contents.on('before-input-event', (event, input = {}) => {
        const modifier = process.platform === 'darwin' ? input.meta : input.control;
        if (!modifier || input.type !== 'keyDown' || input.alt) return;
        const key = String(input.key || '').toLowerCase();
        if (key === 'l' || key === 't' || key === 'w' || key === 'f') {
            event.preventDefault();
            notifyShortcut(shell, key);
        }
    });
    contents.on('enter-html-full-screen', () => {
        if (shell.activeTabId !== tab.id) {
            try { contents.executeJavaScript('document.exitFullscreen?.()'); }
            catch { /* page gone */ }
            return;
        }
        shell.contentFullscreen = true;
        layoutShell(shell);
    });
    contents.on('leave-html-full-screen', () => {
        shell.contentFullscreen = false;
        layoutShell(shell);
    });

    void identityReady.then(() => {
        if (!tabContents(tab)) return;
        const target = sanitizeBrowserUrl(tab.pendingUrl || '');
        if (target) loadTabUrl(tab, target);
        sendState(shell);
    });
}

function ensureTabView(tab) {
    if (tab.view) return tab.view;
    const shell = tab.shell;
    const view = new WebContentsView({
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true,
            partition: tab.partition,
            plugins: true
        }
    });
    view.setBackgroundColor('#00000000');
    view.setVisible(tab.id === shell.activeTabId);
    tab.view = view;
    shell.win.contentView.addChildView(view);
    wireTab(shell, tab);
    if (tab.muted) view.webContents.setAudioMuted(true);
    layoutShell(shell);
    return view;
}

function activateTab(shell, tabId) {
    const tab = shell.tabs.find((candidate) => candidate.id === tabId);
    if (!tab) return false;
    if (shell.contentFullscreen && shell.activeTabId !== tabId) {
        try { tabContents(activeTab(shell))?.executeJavaScript('document.exitFullscreen?.()'); }
        catch { /* old page gone */ }
        shell.contentFullscreen = false;
    }
    shell.activeTabId = tab.id;
    ensureTabView(tab);
    for (const candidate of shell.tabs) {
        candidate.view?.setVisible(candidate.id === tab.id);
    }
    layoutShell(shell);
    sendState(shell);
    return true;
}

function createTab(shell, {
    url,
    incognito = false,
    activate = true,
    lazy = false
} = {}) {
    if (shell.tabs.length >= MAX_EXTERNAL_BROWSER_TABS) return null;
    const target = sanitizeBrowserUrl(url);
    if (!target) return null;
    let partition = shell.partition;
    let ephemeralLease = null;
    if (incognito) {
        ephemeralLease = incognitoPartitions.acquire(shell.profileScope);
        partition = ephemeralLease.partition;
    }
    const tab = {
        id: nextTabId++,
        shell,
        partition,
        ephemeralLease,
        incognito: incognito === true,
        pendingUrl: target,
        title: '',
        lastError: null,
        blockedPopups: 0,
        findMatches: 0,
        findActive: 0,
        muted: false,
        zoom: 0,
        view: null
    };
    shell.tabs.push(tab);
    if (activate || shell.activeTabId == null) shell.activeTabId = tab.id;
    if (!lazy && tab.id === shell.activeTabId) activateTab(shell, tab.id);
    else sendState(shell);
    return tab;
}

function initializeShell(shell, payload = {}) {
    if (shell.initialized) return shellState(shell);
    shell.initialized = true;
    const restoredState = shell.restoreRequested
        ? normalizeExternalBrowserRestore(payload)
        : { tabs: [], activeIndex: 0 };
    const restored = restoredState.tabs;
    if (restored.length) {
        for (const tab of shell.tabs.splice(0)) releaseTab(tab);
        shell.activeTabId = null;
        for (const url of restored) {
            createTab(shell, { url, lazy: true, activate: false });
        }
        const index = restoredState.activeIndex;
        shell.activeTabId = shell.tabs[index]?.id || shell.tabs[0]?.id || null;
    }
    if (!shell.tabs.length) {
        createTab(shell, { url: shell.initialUrl, lazy: true, activate: false });
        shell.activeTabId = shell.tabs[0]?.id || null;
    }
    activateTab(shell, shell.activeTabId);
    return shellState(shell);
}

export function openExternalBrowser(rawUrl, opener, originId = null, options = {}) {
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

    const shell = {
        id: nextShellId++,
        win,
        opener,
        profileScope,
        partition,
        initialUrl: url,
        restoreRequested: options.restore === true,
        initialized: false,
        chromeHeight: DEFAULT_CHROME_HEIGHT,
        contentFullscreen: false,
        tabs: [],
        activeTabId: null
    };
    shell.originId = originId ?? shell.id;
    createTab(shell, { url, activate: false, lazy: true });
    shell.activeTabId = shell.tabs[0]?.id || null;

    shells.set(shell.id, shell);
    const shellContentsId = win.webContents.id;
    shellsByWebContentsId.set(shellContentsId, shell);
    trackOpener(opener, shell);

    win.webContents.on('will-navigate', (event) => event.preventDefault());
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('did-finish-load', () => sendState(shell));

    for (const event of ['resize', 'maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen']) {
        win.on(event, () => layoutShell(shell));
    }

    win.once('closed', () => {
        shells.delete(shell.id);
        shellsByWebContentsId.delete(shellContentsId);
        shellsByOpener.get(opener)?.delete(shell);
        for (const tab of shell.tabs.splice(0)) releaseTab(tab);
    });

    win.loadURL(resolveShellUrl()).catch((error) => {
        console.error('[Browser] Could not load the toolbar shell page:', error);
    });
    return { id: shell.id, url };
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
    for (const record of shells.values()) {
        if (record.originId !== shell.originId) continue;
        if (record.win && !record.win.isDestroyed()) record.win.close();
    }
    return true;
}

function authorizedShell(event) {
    const shell = shellsByWebContentsId.get(event.sender.id);
    if (!shell) return null;
    if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame) return null;
    return shell;
}

async function clearBrowserDataFor(shell) {
    const persistent = prepareBrowserSession(shell.partition);
    await clearSessionData(persistent, { strict: true });
    const incognito = incognitoPartitions.current(shell.profileScope);
    if (incognito) await clearSessionData(incognito.session, { strict: true });
    let reloaded = 0;
    for (const record of shells.values()) {
        if (record.profileScope !== shell.profileScope) continue;
        for (const tab of record.tabs) {
            const contents = tabContents(tab);
            if (!contents) continue;
            tab.lastError = null;
            contents.reload();
            reloaded++;
        }
        sendState(record);
    }
    return { cleared: true, reloaded };
}

export function setupExternalBrowserWindows({
    resolveShellUrl: resolver,
    authorizedGridWindow,
    browserProfileForWindow,
    hardenBrowsedSession,
    onBrowsedDownload = null
}) {
    resolveShellUrl = resolver;
    hardenSession = hardenBrowsedSession;
    profileForWindow = browserProfileForWindow;
    onDownload = onBrowsedDownload;
    incognitoPartitions = createEphemeralPartitionPool({
        createPartition: (scope) => incognitoExternalBrowserPartition(
            scope,
            crypto.randomBytes(24).toString('base64url')
        ),
        prepare: prepareBrowserSession,
        clear: (ses) => clearSessionData(ses)
    });

    ipcMain.handle('grid:browser-open', (event, payload = {}) => {
        const opener = authorizedGridWindow(event);
        if (!opener) throw new Error('Browser window request is not authorized');
        return openExternalBrowser(payload.url, opener, null, {
            restore: payload.restore === true
        });
    });

    ipcMain.handle('grid:browser-close', (event, payload = {}) => {
        const opener = authorizedGridWindow(event);
        if (!opener) throw new Error('Browser window request is not authorized');
        return { closed: closeExternalBrowser(payload.id, opener) };
    });

    ipcMain.handle('grid:browser-shell-command', async (event, payload = {}) => {
        const shell = authorizedShell(event);
        if (!shell) throw new Error('Browser command is not authorized');
        if (payload.action === 'initialize') return initializeShell(shell, payload);
        if (!shell.initialized) initializeShell(shell);
        const tab = activeTab(shell);
        const contents = tabContents(tab);

        switch (payload.action) {
            case 'new-tab':
                createTab(shell, {
                    url: sanitizeBrowserUrl(payload.url) || shell.initialUrl,
                    activate: payload.activate !== false
                });
                break;
            case 'new-incognito-tab':
                createTab(shell, {
                    url: sanitizeBrowserUrl(payload.url) || shell.initialUrl,
                    incognito: true,
                    activate: payload.activate !== false
                });
                break;
            case 'activate-tab':
                activateTab(shell, Number(payload.tabId));
                break;
            case 'close-tab':
                closeTab(shell, Number(payload.tabId));
                break;
            case 'move-tab':
                moveTab(shell, Number(payload.tabId), Number(payload.index));
                break;
            case 'navigate': {
                const url = resolveBrowserInput(payload.url);
                if (url && tab) {
                    ensureTabView(tab);
                    loadTabUrl(tab, url);
                }
                break;
            }
            case 'back':
                if (tabHistory(tab)?.canGoBack()) tabHistory(tab).goBack();
                break;
            case 'forward':
                if (tabHistory(tab)?.canGoForward()) tabHistory(tab).goForward();
                break;
            case 'go-history': {
                const index = Number(payload.index);
                const entries = tabHistory(tab)?.getAllEntries?.() || [];
                if (Number.isInteger(index) && index >= 0 && index < entries.length) {
                    tabHistory(tab).goToIndex(index);
                }
                break;
            }
            case 'reload':
                if (contents) {
                    tab.lastError = null;
                    contents.reload();
                }
                break;
            case 'stop':
                contents?.stop();
                break;
            case 'set-muted':
                {
                    const target = shell.tabs.find(
                        (candidate) => candidate.id === Number(payload.tabId)
                    ) || tab;
                    const targetContents = tabContents(target);
                    if (target) {
                        target.muted = payload.muted === true;
                        targetContents?.setAudioMuted(target.muted);
                    }
                }
                break;
            case 'find': {
                const query = typeof payload.query === 'string' ? payload.query.slice(0, 200) : '';
                if (!query) contents?.stopFindInPage('clearSelection');
                else contents?.findInPage(query, {
                    forward: payload.forward !== false,
                    findNext: !payload.step
                });
                break;
            }
            case 'stop-find':
                contents?.stopFindInPage('clearSelection');
                if (tab) {
                    tab.findMatches = 0;
                    tab.findActive = 0;
                }
                break;
            case 'set-zoom':
                if (contents && Number.isFinite(Number(payload.level))) {
                    tab.zoom = clampZoomLevel(payload.level);
                    contents.setZoomLevel(tab.zoom);
                }
                break;
            case 'new-window': {
                const opened = openExplicitWindow(
                    shell,
                    sanitizeBrowserUrl(payload.url) || contents?.getURL() || tab?.pendingUrl
                );
                if (!opened && tab) {
                    tab.lastError = 'Could not open a new browser window';
                }
                break;
            }
            case 'pop-in':
                popInTab(shell, tab);
                break;
            case 'clear-data': {
                const cleared = await clearBrowserDataFor(shell);
                return { ...shellState(shell), ...cleared };
            }
            case 'chrome-height': {
                const height = Number(payload.height);
                if (Number.isFinite(height)) {
                    shell.chromeHeight = Math.round(
                        Math.min(MAX_CHROME_HEIGHT, Math.max(MIN_CHROME_HEIGHT, height))
                    );
                    layoutShell(shell);
                }
                break;
            }
            default:
                break;
        }
        sendState(shell);
        return shellState(shell);
    });
}
