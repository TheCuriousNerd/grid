// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import crypto from 'crypto';
import { ProfileReloadSessionStore } from './profile-reload-session.js';
import {
    app,
    BrowserWindow,
    desktopCapturer,
    dialog,
    ipcMain,
    Menu,
    safeStorage,
    session,
    shell,
    systemPreferences,
    webContents
} from 'electron';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createReleaseVerifier } from './release-verification.js';
import electronUpdater from 'electron-updater';
import { load as loadYaml } from 'js-yaml';

import { startServer } from '../server/server.js';

import { assertPatchedRuntime } from '../shared/runtime-security.js';
import {
    createReleaseUpdater,
    githubReleaseFeedFromPackage,
    githubReleaseFeedFromUpdateConfig,
    releaseUpdaterSupport
} from './release-updater.js';
import {
    registerBrowserPanelIpc,
    releaseBrowserPanelGeneration,
    releaseBrowserPanelsForWindow,
    setupBrowserPanels
} from './browser-panels.js';
import { configureDesktopAudio } from './desktop-audio.js';
import { registerDesktopSharingIpc } from './desktop-sharing.js';
import { createDisplayCaptureBroker } from './display-capture.js';
import { externalBrowserPartition, normalizeBrowserProfileScope } from './browser-partitions.js';
import {
    createBrowsedSessionHardener,
    supportsBrowsedDisplayLoopback
} from './browser-session.js';
import { createBrowsedDisplayMediaRequester } from './browsed-display-capture.js';
import {
    chooseDisplaySource,
    createDisplaySourcePickerCoordinator
} from './display-source-picker.js';
import {
    configureWebAuthnPlatformAuthenticator,
    installWebAuthnAccountPicker
} from './browser-webauthn.js';
import {
    openExternalBrowser,
    releaseExternalBrowsersForWindow,
    setupExternalBrowserWindows
} from './browser-windows.js';
import { resolveGridUserDataPath } from './data-paths.js';
import { launchQueryParams, parseLaunchFlags, spendLaunchFlags } from './launch-flags.js';
import { TimedProfileUnlockStore } from './timed-profile-unlock.js';
import { registerSandboxNetworkIpc } from './sandbox-network.js';
import { registerSandboxProcessIpc } from './sandbox-process.js';
import { registerSystemPermissionsIpc } from './system-permissions.js';
import { registerVMCIpc } from './vmc.js';
import { createBroadcastOutputManager } from './broadcast-output.js';
import { installMainWindowOpenHandler } from './main-window-open.js';
import { registerSvnPublish } from './svn-publish.js';
import { registerSvnHistory } from './svn-history.js';
import { registerHistoryRepository } from './history-repository.js';
import { registerFolderAccess } from './folder-access.js';
import { gridApplicationMenuTemplate, registerGridWindowControls } from './grid-window-controls.js';

assertPatchedRuntime();
configureDesktopAudio(app);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const releaseFeedConfig = (() => {
    try {
        const packagedConfigPath = path.join(process.resourcesPath, 'app-update.yml');
        if (fs.existsSync(packagedConfigPath)) {
            const updateConfig = loadYaml(fs.readFileSync(packagedConfigPath, 'utf-8'));
            return githubReleaseFeedFromUpdateConfig(updateConfig);
        }
        const packageData = JSON.parse(
            fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf-8')
        );
        return githubReleaseFeedFromPackage(packageData);
    } catch (error) {
        console.warn('Release update configuration unavailable:', error?.message || error);
        return null;
    }
})();

const isViteRendererDev = process.env.npm_lifecycle_event === 'electron';
const pipeWirePortal = process.platform === 'linux'
    && (String(process.env.XDG_SESSION_TYPE || '').toLowerCase() === 'wayland'
        || Boolean(process.env.WAYLAND_DISPLAY));

// Determine data directory: use project folder for dev, App Support for production
const isDevLocalData = process.env.DEV_LOCAL_DATA === 'true';
const userDataPath = resolveGridUserDataPath({
    appDataPath: app.getPath('appData'),
    projectRoot: path.join(__dirname, '..'),
    devLocalData: isDevLocalData,
    userDataOverride: process.env.GRID_USER_DATA_DIR || ''
});
if (!isDevLocalData || process.env.GRID_USER_DATA_DIR) {
    fs.mkdirSync(userDataPath, { recursive: true });
    app.setPath('userData', userDataPath);
}
const dataDir = path.join(userDataPath, 'grid_data');
const profileReloadSessions = new ProfileReloadSessionStore();
const timedProfileUnlock = new TimedProfileUnlockStore({
    filePath: path.join(dataDir, '.timed-profile-unlock.json'),
    safeStorage
});

console.log(`Data directory: ${dataDir} (dev local: ${isDevLocalData})`);

let launchFlags = parseLaunchFlags(process.argv);
if (launchFlags.guest || launchFlags.discoverable !== null) {
    console.log(`Launch flags: guest=${launchFlags.guest}, discoverable=${launchFlags.discoverable ?? 'profile default'}`);
}
for (const ignored of launchFlags.ignored) {
    console.warn(`Ignored launch flag with an unreadable value: ${ignored}`);
}

let serverPort = 312;
let createFileReferenceToken = null;
let startMissingFileSearchJob = null;
let startKnownLocationMissingFileSearchJob = null;
let cancelMissingFileSearchJob = null;
const gridWindows = new Set();
const gridWindowOrigins = new Map();
const missingFileJobsByWindow = new Map();
const gridWindowGenerations = new Map();
const gridWindowBrowserProfiles = new WeakMap();
const displayCaptureBroker = createDisplayCaptureBroker();
const displaySourcePickerCoordinator = createDisplaySourcePickerCoordinator();
let desktopSharing = null;
const browserProfileForWindow = (win) => gridWindowBrowserProfiles.get(win) || null;

// Sharing Grid itself recursively is almost always an accidental
// hall-of-mirrors and may expose another local profile window. A whole display
// can still contain Grid when the user explicitly chooses it.
const isGridOwnedWindowSource = (source, { type } = {}) => {
    if (type !== 'window') return false;
    // BrowserWindow.getAllWindows() is process-local, so this also covers
    // Grid-owned external browser shells without excluding unrelated Electron
    // applications.
    for (const win of BrowserWindow.getAllWindows()) {
        try {
            if (!win.isDestroyed() && win.getMediaSourceId?.() === source?.id) {
                return true;
            }
        } catch {
            // A closing Grid window is already unusable as a source.
        }
    }
    return false;
};

function browsedMediaName(mediaTypes = []) {
    const microphone = mediaTypes.includes('audio');
    const camera = mediaTypes.includes('video');
    if (microphone && camera) return 'microphone and camera';
    if (camera) return 'camera';
    return 'microphone';
}

async function requestBrowsedMediaPermission({
    webContents,
    origin,
    mediaTypes = [],
    context = 'browser'
}) {
    if (typeof origin !== 'string' || origin === '') return false;
    const parent = BrowserWindow.fromWebContents(webContents) || BrowserWindow.getFocusedWindow();
    const hardware = browsedMediaName(mediaTypes);
    const shared = context === 'shared browser';
    const options = {
        type: 'question',
        buttons: ['Allow', 'Block'],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
        title: 'Hardware permission',
        message: `Allow ${origin} to use your ${hardware}?`,
        detail: `${shared ? 'This is a shared browser, but only this local choice can grant access. ' : ''}`
            + `The site can use the ${hardware} while its page is open. `
            + 'Grid remembers this choice until it quits.'
    };
    const result = parent && !parent.isDestroyed()
        ? await dialog.showMessageBox(parent, options)
        : await dialog.showMessageBox(options);
    return result.response === 0;
}

const requestBrowsedDisplayMedia = createBrowsedDisplayMediaRequester({
    BrowserWindowClass: BrowserWindow,
    webContentsModule: webContents,
    desktopCapturer,
    chooseSource: (options) => chooseDisplaySource(BrowserWindow, options),
    pickerCoordinator: displaySourcePickerCoordinator,
    excludeSource: isGridOwnedWindowSource,
    supportsLoopback: supportsBrowsedDisplayLoopback,
    pipeWirePortal
});

// One hardener for the whole app, so its per-partition memo is shared by every
// browsed-content surface.
const hardenBrowsedSession = createBrowsedSessionHardener({
    fromPartition: (partition) => session.fromPartition(partition),
    // The dev UA carries only an Electron token, but a packaged build's also
    // carries the app-name token; both mark an embedded browser to sign-in
    // flows, so both go.
    userAgentProducts: [app.getName()],
    requestMediaPermission: requestBrowsedMediaPermission,
    requestDisplayMedia: requestBrowsedDisplayMedia,
    configureDisplayCaptureSession: (ses, options) =>
        displayCaptureBroker.configureSession(ses, options),
    // Passkeys: without this picker, an authenticator holding two accounts
    // for one site has the whole sign-in cancelled (see browser-webauthn.js).
    prepare: (ses) => installWebAuthnAccountPicker(ses)
});

// macOS Touch ID passkeys — inert until a signed build supplies the keychain
// access group its entitlement grants (GRID_WEBAUTHN_KEYCHAIN_GROUP).
configureWebAuthnPlatformAuthenticator(app);

const authorizedGridWindow = (event) => {
    try {
        const win = BrowserWindow.fromWebContents(event.sender);
        const senderUrl = new URL(event.senderFrame?.url || '');
        const trustedOrigin = senderUrl.protocol === 'http:' && senderUrl.hostname === 'localhost' &&
            senderUrl.origin === gridWindowOrigins.get(win);
        const isMainFrame = event.senderFrame && event.senderFrame === event.sender.mainFrame;
        // `BrowserWindow.fromWebContents` walks an embedded guest (a <webview>)
        // up to its embedder, so a guest navigated to Grid's own origin would
        // otherwise satisfy every other clause here. Requiring the sender to be
        // the window's own top-level webContents makes that class structurally
        // unreachable rather than merely unreachable because guests currently
        // ship without a preload.
        const isWindowContents = !!win && event.sender === win.webContents;
        return win && isWindowContents && gridWindows.has(win) && isMainFrame && trustedOrigin
            ? win
            : null;
    } catch {
        return null;
    }
};

registerSandboxNetworkIpc({ ipcMain, auth: authorizedGridWindow });
const gridWindowControls = registerGridWindowControls({
    ipcMain,
    auth: authorizedGridWindow,
    windows: gridWindows,
    createWindow: (options) => createWindow(options),
    preferencesPath: path.join(dataDir, 'window-preferences.json')
});
const sandboxProcesses = registerSandboxProcessIpc({
    ipcMain, BrowserWindowClass: BrowserWindow, session, app, webContentsModule: webContents, auth: authorizedGridWindow,
    preloadPath: path.join(__dirname, 'sandbox-runner-preload.cjs')
});

registerSystemPermissionsIpc({ ipcMain, auth: authorizedGridWindow, systemPreferences, shell });
const vmc = registerVMCIpc({ ipcMain, auth: authorizedGridWindow });
const broadcastOutputs = createBroadcastOutputManager({
    ipcMain, auth: authorizedGridWindow,
    preloadPath: path.join(__dirname, 'broadcast-output-preload.cjs')
});

ipcMain.handle('grid:profile-reload-session', (event, payload = {}) => {
    const win = authorizedGridWindow(event);
    if (!win) throw new Error('Profile reload session is not authorized');
    const url = event.senderFrame.url;
    if (payload.action === 'arm') return { armed: profileReloadSessions.arm(win.id, url, payload.profileId, payload.vaultKey) };
    if (payload.action === 'consume') return profileReloadSessions.consume(win.id, url);
    if (payload.action === 'revoke') return { revoked: profileReloadSessions.revoke(win.id) };
    throw new Error('Unknown profile reload session action');
});

// A narrow, host-only bridge for the optional timed profile unlock. The
// renderer supplies only the already-derived vault key; main seals it with the
// operating system and never stores the profile password. Every verb is bound
// to a Grid window's own top-level frame by authorizedGridWindow().
ipcMain.handle('grid:timed-profile-unlock', async (event, payload = {}) => {
    if (!authorizedGridWindow(event)) throw new Error('Timed profile unlock is not authorized');
    const profileId = payload.profileId;
    switch (payload.action) {
        case 'status':
            return await timedProfileUnlock.status(profileId);
        case 'configure':
            return await timedProfileUnlock.configure(
                profileId,
                payload.durationMs,
                payload.vaultKey
            );
        case 'arm':
            return await timedProfileUnlock.arm(profileId, payload.vaultKey);
        case 'consume':
            return await timedProfileUnlock.consume(profileId);
        case 'consume-session':
            return await timedProfileUnlock.consumeSession(profileId);
        case 'authorize-switch':
            return { authorized: timedProfileUnlock.authorizeSwitch(profileId) };
        case 'revoke':
            return { revoked: timedProfileUnlock.revoke(profileId) };
        case 'revoke-session':
            return { revoked: timedProfileUnlock.revokeSessionCredentials() };
        case 'disable':
            return { disabled: timedProfileUnlock.revoke(profileId, { disable: true }) };
        default:
            throw new Error('Unknown timed profile unlock action');
    }
});

// Resolve an embedder's webContents back to the Grid window that owns it, or
// null. Deliberately the window's own top-level contents only — a webview
// guest walks up to its embedder, and must never be mistaken for it.
const gridWindowForContents = (contents) => {
    try {
        const win = BrowserWindow.fromWebContents(contents);
        return win && gridWindows.has(win) && win.webContents === contents ? win : null;
    } catch {
        return null;
    }
};

const gridWindowGeneration = (win) => gridWindowGenerations.get(win) ?? -1;

ipcMain.handle('grid:browser-profile-bind', (event, payload = {}) => {
    const win = authorizedGridWindow(event);
    if (!win) throw new Error('Browser profile binding is not authorized');
    const scope = normalizeBrowserProfileScope(payload.profileId);
    if (!scope) throw new Error('Browser profile identity is invalid');
    const current = browserProfileForWindow(win);
    if (current && current !== scope) {
        throw new Error('This Grid window is already bound to another browser profile');
    }
    gridWindowBrowserProfiles.set(win, scope);
    return { bound: true };
});

// Downloads from a browsed page. Nothing is written without the user choosing
// a destination in the system save dialog — Electron shows it whenever a
// download is neither prevented nor given an explicit save path — so a page
// cannot drop a file anywhere on its own. The dialog is pointed at the OS
// Downloads folder so the default destination is never Grid's data directory,
// where an arbitrary write could corrupt spaces, blobs, or profile vaults.
const onBrowsedDownload = (_event, item) => {
    try {
        const name = item.getFilename() || 'download';
        item.setSaveDialogOptions({
            title: 'Save file from a browser panel',
            defaultPath: path.join(app.getPath('downloads'), name)
        });
    } catch {
        // The download was already resolved. The native dialog still runs;
        // only its default location is lost.
    }
};

const cancelWindowMissingFileSearches = (win) => {
    const jobs = missingFileJobsByWindow.get(win);
    missingFileJobsByWindow.delete(win);
    if (!jobs || typeof cancelMissingFileSearchJob !== 'function') return;
    for (const jobId of jobs) {
        try { cancelMissingFileSearchJob(jobId); } catch { /* best effort during teardown */ }
    }
};

const retireWindowMissingFileSearches = (win) => {
    const generation = (gridWindowGenerations.get(win) || 0) + 1;
    gridWindowGenerations.set(win, generation);
    desktopSharing?.releaseGeneration?.(win, generation);
    cancelWindowMissingFileSearches(win);
};

const trackWindowMissingFileSearch = (win, started) => {
    let jobs = missingFileJobsByWindow.get(win);
    if (!jobs) {
        jobs = new Set();
        missingFileJobsByWindow.set(win, jobs);
    }
    jobs.add(started.jobId);
    void Promise.resolve(started.done).finally(() => {
        const current = missingFileJobsByWindow.get(win);
        current?.delete(started.jobId);
        if (current?.size === 0) missingFileJobsByWindow.delete(win);
    });
};

// The renderer can ask the embedded backend to prepare an opaque capability,
// but the absolute source path never crosses the local HTTP API. Only a
// BrowserWindow created by this process may use the authority.
ipcMain.handle('grid:prepare-file-reference', async (event, payload = {}) => {
    if (!authorizedGridWindow(event)) {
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

// A selected directory is passed directly to the embedded backend authority.
// Neither the renderer bridge nor localhost HTTP ever receives the path.
ipcMain.handle('grid:start-missing-file-search', async (event, payload = {}) => {
    const win = authorizedGridWindow(event);
    if (!win) throw new Error('Missing-file search is not authorized');
    const generation = gridWindowGenerations.get(win) || 0;
    // Authorization is proved ONCE, synchronously, above. Re-running
    // authorizedGridWindow() after the await would re-read event.senderFrame,
    // which Electron 33 documents may be null or detached on late access — so
    // a legitimate search could be cancelled for a reason unrelated to the
    // renderer's liveness. The window handle and its generation counter carry
    // the same guarantee (a reload or crash bumps the generation) without
    // touching the frame.
    const ownerStillCurrent = () => !win.isDestroyed() &&
        gridWindows.has(win) &&
        gridWindowGenerations.get(win) === generation;
    if (typeof startMissingFileSearchJob !== 'function') {
        throw new Error('Missing-file search is unavailable');
    }

    let selection;
    try {
        selection = await dialog.showOpenDialog(win, {
            title: 'Find missing Grid files',
            buttonLabel: 'Search this folder',
            // Electron 43 defaults an unset defaultPath to the Downloads
            // folder, which replaced the OS's own last-used-directory memory.
            // Missing Grid files are rarely in Downloads; start at the user's
            // home directory, which is at least an ancestor of most of them.
            defaultPath: app.getPath('home'),
            properties: ['openDirectory']
        });
    } catch {
        if (!ownerStillCurrent()) return { cancelled: true };
        throw new Error('Could not open the folder picker');
    }
    // The native dialog is awaited. Revalidate its owning renderer before a
    // selected path can start work, because it may have closed or crashed
    // while the picker was open.
    if (!ownerStillCurrent()) return { cancelled: true };
    if (selection.canceled || selection.filePaths.length !== 1) return { cancelled: true };
    try {
        const started = startMissingFileSearchJob(selection.filePaths[0], payload.targets);
        trackWindowMissingFileSearch(win, started);
        return { cancelled: false, jobId: started.jobId };
    } catch (error) {
        // Backend validation errors are deliberately path-free. Do not serialize
        // the native dialog result or a raw filesystem error back to the page.
        throw new Error(error?.message || 'Could not search the selected folder');
    }
});

// Retry the exact original paths retained in the backend's private reference
// catalog. The native confirmation is the per-search user authority: renderer
// code can request the prompt, but no retained path is read until the user
// explicitly approves this bounded pass. No path crosses the IPC boundary.
ipcMain.handle('grid:start-known-location-missing-file-search', async (event, payload = {}) => {
    const win = authorizedGridWindow(event);
    if (!win) throw new Error('Missing-file search is not authorized');
    const generation = gridWindowGenerations.get(win) || 0;
    const ownerStillCurrent = () => !win.isDestroyed() &&
        gridWindows.has(win) &&
        gridWindowGenerations.get(win) === generation;
    if (typeof startKnownLocationMissingFileSearchJob !== 'function') {
        throw new Error('Known-location file search is unavailable');
    }

    let confirmation;
    try {
        confirmation = await dialog.showMessageBox(win, {
            type: 'question',
            buttons: ['Check Known Locations', 'Cancel'],
            defaultId: 1,
            cancelId: 1,
            noLink: true,
            title: 'Check original file locations?',
            message: 'Allow Grid to check the original locations of these missing files?',
            detail: 'Grid will read and hash only the exact file paths it retained when '
                + 'these files were imported. It will not scan their folders.'
        });
    } catch {
        if (!ownerStillCurrent()) return { cancelled: true };
        throw new Error('Could not request permission to check known file locations');
    }
    if (!ownerStillCurrent() || confirmation.response !== 0) return { cancelled: true };
    try {
        const started = startKnownLocationMissingFileSearchJob(payload.targets);
        trackWindowMissingFileSearch(win, started);
        return { cancelled: false, jobId: started.jobId };
    } catch (error) {
        throw new Error(error?.message || 'Could not check known file locations');
    }
});

// Relaunch after a self-update (core.update). The new process re-parses the
// original argv, so a launch flag the first run spent is spent again — the
// same thing a user relaunching by hand would get. Only a Grid window's own
// top-level renderer may ask.
ipcMain.handle('grid:relaunch', (event) => {
    if (!authorizedGridWindow(event)) {
        throw new Error('Relaunch is not authorized');
    }
    app.relaunch();
    app.quit();
    return true;
});

// Packaged-build updates (core.update's release channel). Replacing the
// installed app is main-process authority; the renderer only sees a bounded
// state machine and a closed set of verbs. Unsupported builds (dev runs, the
// Windows portable target) report why instead of pretending.
// The autoUpdater export is a lazy getter that constructs against the live
// Electron app; guard it so an exotic environment degrades to "unsupported"
// instead of failing startup.
let autoUpdaterInstance = null;
try {
    autoUpdaterInstance = electronUpdater.autoUpdater;
} catch (error) {
    console.warn('electron-updater unavailable:', error?.message || error);
}
// The stored self-update token lives in the server's machine-wide app
// settings file. Read it fresh per updater verb (the file is a few hundred
// bytes) so a token stored or cleared in Cyberdeck → System reaches the next
// download without an app restart. A packaged app launched from
// Finder/Explorer has no shell environment, so GH_TOKEN alone cannot cover
// private-repo downloads there.
const storedGithubToken = () => {
    let stored = null;
    try {
        const raw = JSON.parse(fs.readFileSync(path.join(dataDir, 'app_settings.json'), 'utf-8'));
        const token = typeof raw?.githubToken === 'string' ? raw.githubToken.trim() : '';
        // Same shape rule as the server's normalization: one printable line.
        // Control characters or newlines must never reach a request header.
        stored = token && token.length <= 255 && /^[\x21-\x7e]+$/.test(token) ? token : null;
    } catch {
        // No settings file yet, or unreadable — fall through.
    }
    return stored || process.env.GH_TOKEN || process.env.GITHUB_TOKEN || null;
};
const releaseUpdater = createReleaseUpdater({
    autoUpdater: autoUpdaterInstance,
    support: releaseUpdaterSupport({
        isPackaged: app.isPackaged,
        resourcesPath: process.resourcesPath,
        existsSync: fs.existsSync,
        joinPath: path.join
    }),
    verifyRelease: createReleaseVerifier({ currentVersion: app.getVersion(), userData: userDataPath }),
    getAuthToken: storedGithubToken,
    getFeedConfig: () => releaseFeedConfig
});
releaseUpdater.onChange((state) => {
    for (const win of gridWindows) {
        try {
            win.webContents.send('grid:release-update-state', state);
        } catch { /* the window may be mid-teardown */ }
    }
});
const RELEASE_UPDATE_ACTIONS = new Set(['state', 'check', 'download', 'install']);
ipcMain.handle('grid:release-update', async (event, payload = {}) => {
    if (!authorizedGridWindow(event)) {
        throw new Error('Release update is not authorized');
    }
    const action = payload.action;
    if (!RELEASE_UPDATE_ACTIONS.has(action)) {
        throw new Error('Unknown release update action');
    }
    if (action === 'state') return releaseUpdater.getState();
    if (action === 'check') return await releaseUpdater.check();
    if (action === 'download') return await releaseUpdater.download();
    return releaseUpdater.install();
});

app.whenReady().then(async () => {
    registerSvnPublish({
        ipcMain, auth: authorizedGridWindow, dialog, generation: gridWindowGeneration,
        journalDir: path.join(app.getPath('userData'), '.svn-publications')
    });
    registerSvnHistory({
        ipcMain, auth: authorizedGridWindow, dialog, generation: gridWindowGeneration, home: app.getPath('home'), dataDir
    });
    registerHistoryRepository({
        ipcMain, auth: authorizedGridWindow, dialog, generation: gridWindowGeneration, home: app.getPath('home'), dataDir
    });
    registerFolderAccess({
        ipcMain,
        session: session.defaultSession,
        dialog,
        auth: authorizedGridWindow,
        isGridContents: (contents) => gridWindows.has(BrowserWindow.fromWebContents(contents)),
        windowFor: (contents) => BrowserWindow.fromWebContents(contents),
        // A leading dot keeps this out of the storage API, so nothing in the page
        // can answer the question by writing the file.
        preferencesPath: path.join(dataDir, '.folder-access.json'),
        home: app.getPath('home'),
        dataDir
    });
    try {
        // Vite owns renderer assets during `npm run electron`, so add-on
        // discovery must use the matching source modules instead of any stale
        // dist/modules left by an earlier build. Static and packaged launches
        // still use dist/ over HTTP because file URLs cannot spawn Workers or
        // fetch wasm/font assets used by PDF.js.
        const staticDir = isViteRendererDev ? null : path.join(__dirname, '../dist');
        const configuredHttpsPort = Number(process.env.GRID_HTTPS_PORT);
        const started = await startServer(312, dataDir, staticDir, {
            // Keep Electron itself on trusted localhost HTTP, and add a
            // companion HTTPS listener for direct phone/tablet access when
            // this packaged/static renderer is available.
            localHttps: staticDir
                ? {
                    port: Number.isInteger(configuredHttpsPort)
                        && configuredHttpsPort > 0
                        && configuredHttpsPort <= 65535
                        ? configuredHttpsPort
                        : undefined,
                    hosts: process.env.GRID_HTTPS_HOSTS || ''
                }
                : null
        });
        const { port } = started;
        serverPort = port;
        createFileReferenceToken = started.createFileReferenceToken;
        startMissingFileSearchJob = started.startMissingFileSearch;
        startKnownLocationMissingFileSearchJob = started.startKnownLocationMissingFileSearch;
        cancelMissingFileSearchJob = started.cancelMissingFileSearch;
        console.log(`Background server started on port ${port}`);
        if (started.httpsPort) {
            console.log(`Direct mobile HTTPS available on port ${started.httpsPort}`);
        }
    } catch (e) {
        console.error('Failed to start background server:', e);
    }

    // External browser windows (core.browser). The toolbar shell
    // page is served from the same trusted HTTP origin as the Grid renderer.
    setupExternalBrowserWindows({
        resolveShellUrl: () => isViteRendererDev
            ? 'http://localhost:5173/browser-shell.html'
            : `http://localhost:${serverPort}/browser-shell.html`,
        authorizedGridWindow,
        browserProfileForWindow,
        hardenBrowsedSession,
        onBrowsedDownload
    });

    // In-Grid browser panels. The attach gate must exist before any Grid
    // window does, or a guest could attach before there is anything to veto it.
    const panels = setupBrowserPanels({
        gridWindowForContents,
        browserProfileForWindow,
        hardenBrowsedSession,
        openExternalBrowser,
        onDownload: onBrowsedDownload,
        // base64url keeps the token inside the alphabet the partition
        // attribute parser accepts; 24 bytes is well past guessable.
        createToken: () => crypto.randomBytes(24).toString('base64url')
    });
    app.on('web-contents-created', (_event, contents) => panels.attach(contents));
    registerBrowserPanelIpc({
        authorizedGridWindow,
        gridWindowGeneration,
        displayCaptureBroker
    });

    desktopSharing = registerDesktopSharingIpc({
        ipcMain,
        desktopCapturer,
        chooseSource: (options) => chooseDisplaySource(BrowserWindow, options),
        pickerCoordinator: displaySourcePickerCoordinator,
        auth: authorizedGridWindow,
        generation: gridWindowGeneration,
        broker: displayCaptureBroker,
        // PipeWire sources are single-use portal grants, never re-enumerated.
        pipeWirePortal,
        excludeSource: isGridOwnedWindowSource
    });

    Menu.setApplicationMenu(Menu.buildFromTemplate(gridApplicationMenuTemplate({
        createWindow: (options) => createWindow(options)
    })));
    createWindow();

    app.on('activate', () => {
        if (gridWindows.size === 0) {
            createWindow();
        }
    });
});

const createWindow = ({ pickProfile = false } = {}) => {
    const win = new BrowserWindow({
        backgroundColor: '#10121a',
        width: 1200,
        height: 800,
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true,
            preload: path.join(__dirname, 'preload.cjs'),
            // Browser panels are <webview> guests. Enabled on Grid windows
            // only — never on the pop-out shell — and every attach is vetoed
            // in browser-panels.js unless it carries a live, main-minted
            // surface token, so this does not let renderer code create a
            // browsing session of its own.
            webviewTag: true,
            // Keep rAF/timers running while minimized or unfocused so the
            // engine loop, presence, and sync stay live in the background.
            backgroundThrottling: false,
            // Chromium's built-in PDF viewer (used by the file viewer's
            // iframe fallback) is a plugin and is disabled by default.
            plugins: true,
        },
    });
    gridWindows.add(win);
    gridWindowControls.apply(win);
    installMainWindowOpenHandler(win, {
        broadcastOutputs,
        preloadPath: path.join(__dirname, 'window-content-preload.cjs'),
        createWebWindow: (options) => new BrowserWindow(options),
        prepareWebSession: () => {
            const scope = browserProfileForWindow(win);
            if (!scope) return null;
            // Same profile-scoped policy as the desktop browser: local IDE
            // URLs work, while hardware access needs the existing site prompt.
            const partition = externalBrowserPartition(scope);
            hardenBrowsedSession(partition, {
                allowFullscreen: true,
                allowMicrophone: true,
                allowCamera: true,
                allowDisplayCapture: true,
                permissionContext: 'desktop browser',
                blockLoopback: false,
                denyDownloads: false,
                onDownload: onBrowsedDownload,
                restrictSchemes: false
            });
            return partition;
        }
    });
    gridWindowGenerations.set(win, 0);
    win.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
        // Profile startup spends one-shot query parameters with history.replaceState.
        // Electron reports that as a same-document navigation, but the renderer,
        // its profile binding, and its browser guests are all still the same.
        if (isMainFrame) profileReloadSessions.navigate(win.id, _url, isInPlace);
        if (!isMainFrame || isInPlace) return;
        broadcastOutputs.release(win);
        sandboxProcesses.stopForOwner(win);
        vmc.stopForOwner(win);
        retireWindowMissingFileSearches(win);
        gridWindowBrowserProfiles.delete(win);
        releaseExternalBrowsersForWindow(win);
        // The reloading renderer can no longer address the surfaces the old
        // one held, so they would otherwise sit in the registry occupying the
        // window's cap until the window closed.
        releaseBrowserPanelGeneration(win, gridWindowGeneration(win));
    });
    win.webContents.on('did-fail-load', (_event, _code, _description, _url, isMainFrame) => {
        if (isMainFrame) profileReloadSessions.revoke(win.id);
    });
    win.webContents.on('did-redirect-navigation', (_event, _url, _inPlace, isMainFrame) => {
        if (isMainFrame) profileReloadSessions.revoke(win.id);
    });
    win.webContents.on('render-process-gone', (_event, details = {}) => {
        broadcastOutputs.release(win);
        sandboxProcesses.stopForOwner(win);
        vmc.stopForOwner(win);
        profileReloadSessions.revoke(win.id);
        // A renderer crash is not a clean close and must never start a fresh
        // no-password window on the next launch. Do not treat Chromium's
        // ordinary clean exit during app shutdown as a crash.
        if (details.reason !== 'clean-exit') timedProfileUnlock.revokeSessionCredentials();
        retireWindowMissingFileSearches(win);
        gridWindowBrowserProfiles.delete(win);
        releaseExternalBrowsersForWindow(win);
        releaseBrowserPanelGeneration(win, gridWindowGeneration(win));
    });
    win.once('closed', () => {
        broadcastOutputs.release(win);
        sandboxProcesses.stopForOwner(win);
        vmc.stopForOwner(win);
        profileReloadSessions.revoke(win.id);
        retireWindowMissingFileSearches(win);
        desktopSharing?.releaseOwner?.(win);
        releaseBrowserPanelsForWindow(win);
        releaseExternalBrowsersForWindow(win);
        gridWindowBrowserProfiles.delete(win);
        gridWindows.delete(win);
        gridWindowOrigins.delete(win);
        gridWindowGenerations.delete(win);
    });

    const query = new URLSearchParams({
        serverPort: String(serverPort),
        ...(pickProfile ? { profileAction: 'switch' } : launchQueryParams(launchFlags))
    });
    launchFlags = spendLaunchFlags(launchFlags);
    const targetUrl = isViteRendererDev
        ? `http://localhost:5173/?${query}`
        : `http://localhost:${serverPort}/index.html?${query}`;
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

// Commit the window only once Electron has completed window teardown and the
// application can no longer cancel its quit. On macOS closing the red window
// leaves the process running, so it intentionally does not count.
app.on('quit', () => {
    vmc.close();
    timedProfileUnlock.markCleanQuit();
});
