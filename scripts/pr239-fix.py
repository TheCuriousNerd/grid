from __future__ import annotations

import re
from pathlib import Path


def read(path: str) -> str:
    return Path(path).read_text(encoding="utf-8")


def write(path: str, content: str) -> None:
    Path(path).write_text(content, encoding="utf-8")


def replace(path: str, old: str, new: str, *, count: int = 1) -> None:
    content = read(path)
    found = content.count(old)
    if found != count:
        raise RuntimeError(f"{path}: expected {count} occurrence(s), found {found}: {old[:120]!r}")
    write(path, content.replace(old, new, count))


def regex_replace(path: str, pattern: str, replacement: str, *, count: int = 1, flags: int = 0) -> None:
    content = read(path)
    updated, found = re.subn(pattern, replacement, content, count=count, flags=flags)
    if found != count:
        raise RuntimeError(f"{path}: expected {count} regex match(es), found {found}: {pattern[:120]!r}")
    write(path, updated)


# Profile-scoped browser partition names.
write("electron/browser-partitions.js", r'''import { createHash } from 'node:crypto';

const PROFILE_ID = /^[a-zA-Z0-9-]{8,64}$/;
const PROFILE_SCOPE = /^[a-f0-9]{32}$/;
const PARTITION_TOKEN = /^[a-zA-Z0-9_-]{8,128}$/;

export function normalizeBrowserProfileScope(profileId) {
    if (typeof profileId !== 'string') return null;
    const value = profileId.trim();
    if (!PROFILE_ID.test(value) || value.replaceAll('-', '').length < 8) return null;
    return createHash('sha256')
        .update('grid-browser-profile-v1\0')
        .update(value)
        .digest('hex')
        .slice(0, 32);
}

function checkedScope(scope) {
    if (typeof scope !== 'string' || !PROFILE_SCOPE.test(scope)) {
        throw new TypeError('A valid browser profile scope is required');
    }
    return scope;
}

export function persistentPanelPartition(scope) {
    return `persist:grid-panel-browser-${checkedScope(scope)}`;
}

export function externalBrowserPartition(scope) {
    return `persist:grid-external-browser-${checkedScope(scope)}`;
}

export function incognitoPanelPartition(scope, token) {
    const checkedToken = typeof token === 'string' && PARTITION_TOKEN.test(token) ? token : null;
    if (!checkedToken) throw new TypeError('A valid incognito partition token is required');
    return `grid-panel-browser-incognito-${checkedScope(scope)}-${checkedToken}`;
}
''')

# Random, non-reusable incognito epochs.
write("electron/browser-partition-pool.js", r'''export function createEphemeralPartitionPool({ createPartition, prepare, clear }) {
    if (typeof createPartition !== 'function' || typeof prepare !== 'function'
        || typeof clear !== 'function') {
        throw new TypeError('An ephemeral partition pool needs create, prepare, and clear functions');
    }

    const entries = new Map();
    const liveLeases = new WeakSet();

    return {
        acquire(scope) {
            if (typeof scope !== 'string' || scope === '') {
                throw new TypeError('An ephemeral partition scope is required');
            }
            let entry = entries.get(scope);
            if (!entry) {
                const partition = createPartition(scope);
                entry = { scope, partition, session: prepare(partition), count: 0 };
                entries.set(scope, entry);
            }
            entry.count++;
            const lease = { scope, partition: entry.partition };
            liveLeases.add(lease);
            return lease;
        },

        release(lease) {
            if (!lease || !liveLeases.has(lease)) return { released: false, retired: false };
            liveLeases.delete(lease);
            const entry = entries.get(lease.scope);
            if (!entry || entry.partition !== lease.partition) {
                return { released: false, retired: false };
            }
            entry.count = Math.max(0, entry.count - 1);
            if (entry.count > 0) return { released: true, retired: false };

            entries.delete(lease.scope);
            const cleanup = Promise.resolve().then(() => clear(entry.session, entry.partition));
            void cleanup.catch(() => {});
            return { released: true, retired: true, cleanup };
        },

        current(scope) {
            const entry = entries.get(scope);
            return entry ? { ...entry } : null;
        },

        get size() {
            return entries.size;
        }
    };
}
''')

# Minimal coherent Chrome client hints.
regex_replace(
    "electron/browser-identity.js",
    r"export function chromeUserAgentMetadata\(\{.*?\n\}\n\n// Pull the version",
    r'''export function chromeUserAgentMetadata({ majorVersion, fullVersion } = {}) {
    if (!majorVersion) return null;
    const brands = [
        { brand: 'Not;A=Brand', version: '99' },
        { brand: 'Google Chrome', version: majorVersion },
        { brand: 'Chromium', version: majorVersion }
    ];
    const full = fullVersion || `${majorVersion}.0.0.0`;
    return {
        brands,
        // Chromium fills omitted optional platform values from the real target.
        fullVersionList: brands.map((brand) => ({
            brand: brand.brand,
            version: brand.brand === 'Not;A=Brand' ? '99.0.0.0' : full
        })),
        mobile: false
    };
}

// Pull the version''',
    flags=re.S,
)
replace(
    "electron/browser-identity.js",
    """export async function applyBrowsedIdentity(guest, {\n    userAgent,\n    fullChromeVersion = process.versions?.chrome || '',\n    platform = process.platform,\n    architecture = process.arch,\n    wow64Marker = process.env.PROCESSOR_ARCHITEW6432 || ''\n} = {}) {""",
    """export async function applyBrowsedIdentity(guest, {\n    userAgent,\n    fullChromeVersion = process.versions?.chrome || ''\n} = {}) {""",
)
replace(
    "electron/browser-identity.js",
    """            userAgentMetadata: chromeUserAgentMetadata({\n                ...versions,\n                platform,\n                architecture,\n                wow64Marker\n            })""",
    """            userAgentMetadata: chromeUserAgentMetadata(versions)""",
)

# Main-process profile binding.
replace(
    "electron/main.js",
    """    registerBrowserPanelIpc,\n    releaseBrowserPanelGeneration,\n    releaseBrowserPanelsForWindow,\n    setupBrowserPanels\n} from './browser-panels.js';""",
    """    registerBrowserPanelIpc,\n    releaseBrowserPanelGeneration,\n    releaseBrowserPanelsForWindow,\n    setupBrowserPanels\n} from './browser-panels.js';\nimport { normalizeBrowserProfileScope } from './browser-partitions.js';""",
)
replace(
    "electron/main.js",
    "import { openExternalBrowser, setupExternalBrowserWindows } from './browser-windows.js';",
    """import {\n    openExternalBrowser,\n    releaseExternalBrowsersForWindow,\n    setupExternalBrowserWindows\n} from './browser-windows.js';""",
)
replace(
    "electron/main.js",
    "const gridWindowGenerations = new Map();",
    """const gridWindowGenerations = new Map();\nconst gridWindowBrowserProfiles = new WeakMap();\nconst browserProfileForWindow = (win) => gridWindowBrowserProfiles.get(win) || null;""",
)
replace(
    "electron/main.js",
    """const gridWindowGeneration = (win) => gridWindowGenerations.get(win) ?? -1;\n\n// Downloads from a browsed page.""",
    """const gridWindowGeneration = (win) => gridWindowGenerations.get(win) ?? -1;\n\nipcMain.handle('grid:browser-profile-bind', (event, payload = {}) => {\n    const win = authorizedGridWindow(event);\n    if (!win) throw new Error('Browser profile binding is not authorized');\n    const scope = normalizeBrowserProfileScope(payload.profileId);\n    if (!scope) throw new Error('Browser profile identity is invalid');\n    const current = browserProfileForWindow(win);\n    if (current && current !== scope) {\n        throw new Error('This Grid window is already bound to another browser profile');\n    }\n    gridWindowBrowserProfiles.set(win, scope);\n    return { bound: true };\n});\n\n// Downloads from a browsed page.""",
)
replace(
    "electron/main.js",
    """        authorizedGridWindow,\n        hardenBrowsedSession\n    });""",
    """        authorizedGridWindow,\n        browserProfileForWindow,\n        hardenBrowsedSession\n    });""",
)
replace(
    "electron/main.js",
    """        gridWindowForContents,\n        hardenBrowsedSession,\n        openExternalBrowser,""",
    """        gridWindowForContents,\n        browserProfileForWindow,\n        hardenBrowsedSession,\n        openExternalBrowser,""",
)
replace(
    "electron/main.js",
    """    win.webContents.on('did-start-navigation', (_event, _url, _isInPlace, isMainFrame) => {\n        if (!isMainFrame) return;\n        retireWindowMissingFileSearches(win);""",
    """    win.webContents.on('did-start-navigation', (_event, _url, _isInPlace, isMainFrame) => {\n        if (!isMainFrame) return;\n        retireWindowMissingFileSearches(win);\n        gridWindowBrowserProfiles.delete(win);\n        releaseExternalBrowsersForWindow(win);""",
)
replace(
    "electron/main.js",
    """    win.webContents.on('render-process-gone', () => {\n        retireWindowMissingFileSearches(win);\n        releaseBrowserPanelGeneration(win, gridWindowGeneration(win));\n    });""",
    """    win.webContents.on('render-process-gone', () => {\n        retireWindowMissingFileSearches(win);\n        gridWindowBrowserProfiles.delete(win);\n        releaseExternalBrowsersForWindow(win);\n        releaseBrowserPanelGeneration(win, gridWindowGeneration(win));\n    });""",
)
replace(
    "electron/main.js",
    """        releaseBrowserPanelsForWindow(win);\n        gridWindows.delete(win);""",
    """        releaseBrowserPanelsForWindow(win);\n        releaseExternalBrowsersForWindow(win);\n        gridWindowBrowserProfiles.delete(win);\n        gridWindows.delete(win);""",
)

# Preload/profile startup binding and blank first webview document.
replace(
    "electron/preload.cjs",
    """        available: true,\n\n        async create(options = {}) {""",
    """        available: true,\n\n        async bindProfile(profileId) {\n            return await ipcRenderer.invoke('grid:browser-profile-bind', { profileId });\n        },\n\n        async create(options = {}) {""",
)
replace(
    "electron/preload.cjs",
    "view.setAttribute('src', surface.url || 'about:blank');",
    """// Main owns the first real navigation after installing the browser identity.\n            view.setAttribute('src', 'about:blank');""",
)
replace(
    "src/profiles/ProfileManager.js",
    """        this.#vaultKey = key;\n        this.#vaultPayload = clone(payload);\n        this.#runtimeIdentity = runtimeIdentity || await this._validateIdentityPair(payload.identity);\n        this.session = {""",
    """        const validatedIdentity = runtimeIdentity || await this._validateIdentityPair(payload.identity);\n        const bindBrowserProfile = globalThis.window?.gridDesktop?.browserPanel?.bindProfile;\n        if (typeof bindBrowserProfile === 'function') {\n            await bindBrowserProfile(descriptor.id);\n        }\n        this.#vaultKey = key;\n        this.#vaultPayload = clone(payload);\n        this.#runtimeIdentity = validatedIdentity;\n        this.session = {""",
)

# Pop-out profile scoping and identity barrier.
replace(
    "electron/browser-windows.js",
    "import { applyBrowsedIdentity } from './browser-identity.js';",
    """import { applyBrowsedIdentity } from './browser-identity.js';\nimport { externalBrowserPartition } from './browser-partitions.js';""",
)
replace(
    "electron/browser-windows.js",
    "export const BROWSER_PARTITION = 'persist:grid-external-browser';",
    "// Concrete persistent partitions are derived from the unlocked profile.",
)
replace(
    "electron/browser-windows.js",
    "let hardenSession = null;",
    """let hardenSession = null;\nlet profileForWindow = null;""",
)
replace("electron/browser-windows.js", "function prepareBrowserSession() {", "function prepareBrowserSession(partition) {")
replace("electron/browser-windows.js", "hardenSession(BROWSER_PARTITION, {", "hardenSession(partition, {")
replace(
    "electron/browser-windows.js",
    """    if (shells.size >= MAX_BROWSER_WINDOWS) throw new Error('Too many browser windows are open');\n    prepareBrowserSession();""",
    """    if (shells.size >= MAX_BROWSER_WINDOWS) throw new Error('Too many browser windows are open');\n    const profileScope = profileForWindow?.(opener) || null;\n    if (!profileScope) throw new Error('Unlock a Grid profile before opening a browser window');\n    const partition = externalBrowserPartition(profileScope);\n    prepareBrowserSession(partition);""",
)
replace("electron/browser-windows.js", "partition: BROWSER_PARTITION,", "partition,")
replace(
    "electron/browser-windows.js",
    """        opener,\n        pendingUrl: url,""",
    """        opener,\n        profileScope,\n        partition,\n        pendingUrl: url,""",
)
replace(
    "electron/browser-windows.js",
    """    // The same coherent Chrome identity the panels present.\n    void applyBrowsedIdentity(view.webContents, {\n        userAgent: view.webContents.getUserAgent?.() || ''\n    });""",
    """    const identityReady = applyBrowsedIdentity(view.webContents, {\n        userAgent: view.webContents.getUserAgent?.() || ''\n    });""",
)
replace(
    "electron/browser-windows.js",
    """    win.loadURL(resolveShellUrl()).catch((error) => {\n        console.error('[Browser] Could not load the toolbar shell page:', error);\n    });\n    loadContentUrl(shell, url);\n    return { id: shell.id, url };""",
    """    win.loadURL(resolveShellUrl()).catch((error) => {\n        console.error('[Browser] Could not load the toolbar shell page:', error);\n    });\n    void identityReady.then(() => {\n        if (!shell.view?.webContents || shell.view.webContents.isDestroyed()) return;\n        loadContentUrl(shell, url);\n    });\n    return { id: shell.id, url };""",
)
replace(
    "electron/browser-windows.js",
    """export function setupExternalBrowserWindows({\n    resolveShellUrl: resolver,\n    authorizedGridWindow,\n    hardenBrowsedSession\n}) {\n    resolveShellUrl = resolver;\n    hardenSession = hardenBrowsedSession;""",
    """export function setupExternalBrowserWindows({\n    resolveShellUrl: resolver,\n    authorizedGridWindow,\n    browserProfileForWindow,\n    hardenBrowsedSession\n}) {\n    resolveShellUrl = resolver;\n    hardenSession = hardenBrowsedSession;\n    profileForWindow = browserProfileForWindow;""",
)
replace(
    "electron/browser-windows.js",
    """export function closeExternalBrowser(id, opener) {\n    const shell = shells.get(id);""",
    """export function releaseExternalBrowsersForWindow(opener) {\n    let closed = 0;\n    for (const shell of [...shells.values()]) {\n        if (shell.opener !== opener || !shell.win || shell.win.isDestroyed()) continue;\n        shell.win.close();\n        closed++;\n    }\n    return closed;\n}\n\nexport function closeExternalBrowser(id, opener) {\n    const shell = shells.get(id);""",
)

# Browser panel session model.
replace(
    "electron/browser-panels.js",
    "import { applyBrowsedIdentity } from './browser-identity.js';",
    """import { applyBrowsedIdentity } from './browser-identity.js';\nimport { createEphemeralPartitionPool } from './browser-partition-pool.js';\nimport { incognitoPanelPartition, persistentPanelPartition } from './browser-partitions.js';""",
)
regex_replace(
    "electron/browser-panels.js",
    r"// The incognito jar\..*?const partitionFor = \(record\) => \(.*?\n\);",
    r'''// Ordinary sessions persist per unlocked Grid profile. Incognito sessions
// use a random, non-reusable epoch per profile.
const SHARED_PANEL_PARTITION_PREFIX = 'grid-shared-browser-';
const partitionFor = (record) => record?.partition || null;''',
    flags=re.S,
)
replace("electron/browser-panels.js", "let deps = null;", """let deps = null;\nlet incognitoPartitions = null;""")
replace(
    "electron/browser-panels.js",
    """function sharedPartitionKey(record) {\n    return `${record.generation}:${record.shareId}:${record.shareGeneration}`;\n}""",
    """function panelSessionOptions() {\n    return {\n        allowFullscreen: true,\n        blockLoopback: true,\n        blackholeResolvedLoopback: true,\n        onDownload: deps?.onDownload,\n        restrictSchemes: true\n    };\n}\n\nfunction preparePanelSession(partition) {\n    return deps.hardenBrowsedSession(partition, panelSessionOptions());\n}\n\nasync function clearSessionData(ses, { strict = false } = {}) {\n    const results = await Promise.allSettled(\n        ['clearStorageData', 'clearCache', 'clearAuthCache'].map((method) => {\n            try {\n                return typeof ses?.[method] === 'function' ? Promise.resolve(ses[method]()) : Promise.resolve();\n            } catch (error) {\n                return Promise.reject(error);\n            }\n        })\n    );\n    const failed = results.find((result) => result.status === 'rejected');\n    if (strict && failed) throw failed.reason;\n    return results.every((result) => result.status === 'fulfilled');\n}\n\nfunction sharedPartitionKey(record) {\n    return `${record.generation}:${record.shareId}:${record.shareGeneration}`;\n}""",
)
regex_replace(
    "electron/browser-panels.js",
    r"// Closing the last incognito surface.*?\n}\n\nfunction releaseSharedPartition",
    r'''function releaseEphemeralPartition(record) {
    const lease = record?.ephemeralLease;
    if (!lease || !incognitoPartitions) return false;
    record.ephemeralLease = null;
    return incognitoPartitions.release(lease).released === true;
}

function releaseEphemeralPartitions(records) {
    for (const record of Array.isArray(records) ? records : [records]) {
        releaseEphemeralPartition(record);
    }
}

function releaseSharedPartition''',
    flags=re.S,
)
replace("electron/browser-panels.js", "void Promise.resolve(entry.ses?.clearStorageData?.()).catch(() => {});", "void clearSessionData(entry.ses);")
replace(
    "electron/browser-panels.js",
    """    // One coherent Chrome identity — UA string, client-hint metadata and\n    // navigator.userAgentData from a single description, so they cannot\n    // disagree. browser-identity.js has the measurements, including why the\n    // per-host Firefox impersonation this replaced could never hold.\n    void applyBrowsedIdentity(guest, { userAgent: guest.getUserAgent?.() || '' });""",
    """    record.identityReady = false;\n    const identityReady = applyBrowsedIdentity(guest, {\n        userAgent: guest.getUserAgent?.() || ''\n    });""",
)
replace("electron/browser-panels.js", "void installGuestFullscreenShim(guest, {", """void identityReady\n        .then(() => installGuestFullscreenShim(guest, {""")
replace(
    "electron/browser-panels.js",
    """        }\n    }).then((result) => {\n        if (record.guest !== guest) return;""",
    """        }\n    }))\n        .then((result) => {\n        if (record.guest !== guest) return;""",
)
replace(
    "electron/browser-panels.js",
    """        if (record.guest === guest) registry.markDetached(record);\n        pushState(record);\n    });\n}""",
    """        if (record.guest === guest) registry.markDetached(record);\n        pushState(record);\n    });\n\n    return identityReady;\n}""",
)
replace(
    "electron/browser-panels.js",
    """export function setupBrowserPanels({\n    gridWindowForContents,\n    hardenBrowsedSession,\n    openExternalBrowser,\n    onDownload,\n    createToken\n}) {\n    deps = {\n        gridWindowForContents,\n        openExternalBrowser,\n        hardenBrowsedSession,\n        createToken\n    };\n    registry = createSurfaceRegistry({ createToken });\n\n    for (const partition of [PANEL_PARTITION, PERSISTENT_PANEL_PARTITION]) {\n        hardenBrowsedSession(partition, {\n            // Granted, because refusing it does not degrade gracefully: the\n            // page's requestFullscreen() promise never settles, so a video's\n            // fullscreen button is dead rather than declined. The escalation\n            // this used to prevent is stopped in enterGuestFullscreen instead,\n            // which contains the page to the embedder window's content area.\n            allowFullscreen: true,\n            blockLoopback: true,\n            // The name filter catches literal loopback, which a PAC never sees\n            // (Chromium bypasses proxies for it); the PAC catches hostnames that\n            // RESOLVE to loopback, which no name filter can see. Disjoint, so\n            // both. Panel partitions only — the pop-out is allowed local\n            // addresses by design.\n            blackholeResolvedLoopback: true,\n            onDownload,\n            restrictSchemes: true\n        });\n    }""",
    """export function setupBrowserPanels({\n    gridWindowForContents,\n    browserProfileForWindow,\n    hardenBrowsedSession,\n    openExternalBrowser,\n    onDownload,\n    createToken\n}) {\n    deps = {\n        gridWindowForContents,\n        browserProfileForWindow,\n        openExternalBrowser,\n        hardenBrowsedSession,\n        onDownload,\n        createToken\n    };\n    registry = createSurfaceRegistry({ createToken });\n    incognitoPartitions = createEphemeralPartitionPool({\n        createPartition: (scope) => incognitoPanelPartition(scope, createToken()),\n        prepare: preparePanelSession,\n        clear: (ses) => clearSessionData(ses)\n    });""",
)
replace("electron/browser-panels.js", "maybeClearEphemeralJar(record);", "releaseEphemeralPartition(record);", count=3)
replace("electron/browser-panels.js", "maybeClearEphemeralJar(expired);", "releaseEphemeralPartitions(expired);")
replace("electron/browser-panels.js", "maybeClearEphemeralJar(released);", "releaseEphemeralPartitions(released);", count=2)
replace("electron/browser-panels.js", "return { attach, registry, PANEL_PARTITION };", "return { attach, registry };")
replace(
    "electron/browser-panels.js",
    """        const record = registry.mint(owner, gridWindowGeneration(owner), url);\n        if (!record) throw new Error('Too many browser panels are open');\n        const shared = payload.shared === true;""",
    """        const record = registry.mint(owner, gridWindowGeneration(owner), url);\n        if (!record) throw new Error('Too many browser panels are open');\n        const profileScope = deps.browserProfileForWindow?.(owner) || null;\n        if (!profileScope) {\n            registry.release(record.surfaceId);\n            throw new Error('Unlock a Grid profile before opening browser panels');\n        }\n        record.profileScope = profileScope;\n        const shared = payload.shared === true;""",
)
replace(
    "electron/browser-panels.js",
    """        } else {\n            record.shared = false;\n            // Persistence is the default; an incognito tab (or a module that\n            // asked for an ephemeral panel) says so explicitly.\n            record.persist = payload.persist !== false;\n        }\n        // Recorded on every surface — not just shared ones — so the registry\n        // can count a jar's live surfaces (maybeClearEphemeralJar needs it).\n        record.partition = partitionFor(record);""",
    """        } else {\n            record.shared = false;\n            record.persist = payload.persist !== false;\n            if (record.persist) {\n                record.partition = persistentPanelPartition(profileScope);\n                preparePanelSession(record.partition);\n            } else {\n                record.ephemeralLease = incognitoPartitions.acquire(profileScope);\n                record.partition = record.ephemeralLease.partition;\n            }\n        }""",
)
replace(
    "electron/browser-panels.js",
    """            record.guest = guest;\n            wireGuest(record, guest);\n            pushState(record);""",
    """            record.guest = guest;\n            const identityReady = wireGuest(record, guest);\n            pushState(record);\n            void identityReady.then(() => {\n                if (!registry.get(record.surfaceId) || record.guest !== guest || guest.isDestroyed()) return;\n                record.identityReady = true;\n                const target = sanitizeGuestUrl(record.currentUrl || '');\n                if (target) guest.loadURL(target).catch(() => { /* did-fail-load reports it */ });\n                pushState(record);\n            });""",
)
replace(
    "electron/browser-panels.js",
    """                record.lastError = null;\n                record.currentUrl = url;\n                guest.loadURL(url).catch(() => { /* did-fail-load reports it */ });\n                break;""",
    """                record.lastError = null;\n                record.currentUrl = url;\n                if (record.identityReady) {\n                    guest.loadURL(url).catch(() => { /* did-fail-load reports it */ });\n                }\n                break;""",
)
regex_replace(
    "electron/browser-panels.js",
    r"    ipcMain\.handle\('grid:browser-clear-data', async \(event\) => \{.*?\n        return \{ cleared: true, reloaded \};\n    \}\);",
    r'''    ipcMain.handle('grid:browser-clear-data', async (event) => {
        const owner = authorizedGridWindow(event);
        if (!owner) throw new Error('Browser panel request is not authorized');
        const profileScope = deps.browserProfileForWindow?.(owner) || null;
        if (!profileScope) throw new Error('No browser profile is active');

        const persistent = persistentPanelPartition(profileScope);
        await clearSessionData(preparePanelSession(persistent), { strict: true });
        const incognito = incognitoPartitions.current(profileScope);
        if (incognito) await clearSessionData(incognito.session, { strict: true });

        let reloaded = 0;
        for (const record of registry.all()) {
            if (record.shared || record.profileScope !== profileScope) continue;
            const guest = record.guest;
            if (!guest || guest.isDestroyed()) continue;
            record.lastError = null;
            try {
                guest.reload();
                reloaded++;
            } catch { /* mid-teardown */ }
            pushState(record);
        }
        return { cleared: true, reloaded };
    });''',
    flags=re.S,
)

# Persistence byte budgets.
replace(
    "src/modules/core/browser/store.js",
    "const MAX_PLACED_PANELS = 32;",
    """const MAX_PLACED_PANELS = 32;\nconst MAX_PERSISTED_URL_LENGTH = 4096;\nconst MAX_HISTORY_RECORD_BYTES = 512 * 1024;\nconst MAX_PLACED_TABS_RECORD_BYTES = 512 * 1024;\n\nfunction serializedBytes(value) {\n    try {\n        return new TextEncoder().encode(JSON.stringify(value)).byteLength;\n    } catch {\n        return Number.POSITIVE_INFINITY;\n    }\n}\n\nfunction normalizePersistedUrl(value) {\n    const normalized = normalizeWebUrl(value);\n    return normalized && normalized.length <= MAX_PERSISTED_URL_LENGTH ? normalized : null;\n}""",
)
replace(
    "src/modules/core/browser/store.js",
    """function writeRecord(key, value, grid) {\n    const api = storage(grid);\n    if (!api?.set) return false;\n    return api.set(key, { version: VERSION, ...value }) !== false;\n}""",
    """function writeRecord(key, value, grid) {\n    const api = storage(grid);\n    if (!api?.set) return false;\n    try {\n        return api.set(key, { version: VERSION, ...value }) !== false;\n    } catch (error) {\n        console.warn(`[Browser] Could not persist ${key}:`, error?.message || error);\n        return false;\n    }\n}""",
)
replace("src/modules/core/browser/store.js", "const url = normalizeWebUrl(entry.url);", "const url = normalizePersistedUrl(entry.url);")
replace(
    "src/modules/core/browser/store.js",
    """    entries.unshift(sanitized);\n    return writeRecord(PANEL_HISTORY_KEY, {\n        entries: entries.slice(0, MAX_HISTORY_ENTRIES)\n    }, grid);""",
    """    entries.unshift(sanitized);\n    const bounded = entries.slice(0, MAX_HISTORY_ENTRIES);\n    while (bounded.length > 0\n        && serializedBytes({ version: VERSION, entries: bounded }) > MAX_HISTORY_RECORD_BYTES) {\n        bounded.pop();\n    }\n    return writeRecord(PANEL_HISTORY_KEY, { entries: bounded }, grid);""",
)
replace(
    "src/modules/core/browser/store.js",
    ".map((tab) => normalizeWebUrl(typeof tab === 'string' ? tab : tab?.url))",
    ".map((tab) => normalizePersistedUrl(typeof tab === 'string' ? tab : tab?.url))",
)
replace(
    "src/modules/core/browser/store.js",
    """    for (const stale of Object.keys(panels).slice(0, Math.max(0, Object.keys(panels).length - MAX_PLACED_PANELS))) {\n        delete panels[stale];\n    }\n    return writeRecord(PANEL_PLACED_TABS_KEY, { panels }, grid);""",
    """    for (const stale of Object.keys(panels).slice(0, Math.max(0, Object.keys(panels).length - MAX_PLACED_PANELS))) {\n        delete panels[stale];\n    }\n    while (Object.keys(panels).length > 0\n        && serializedBytes({ version: VERSION, panels }) > MAX_PLACED_TABS_RECORD_BYTES) {\n        delete panels[Object.keys(panels)[0]];\n    }\n    return writeRecord(PANEL_PLACED_TABS_KEY, { panels }, grid);""",
)

# Clean page-controlled passkey labels.
replace(
    "electron/browser-webauthn-policy.js",
    """function accountLabel(account, index) {\n    const name = typeof account?.name === 'string' && account.name.trim() !== ''\n        ? account.name.trim()\n        : null;\n    const display = typeof account?.displayName === 'string' && account.displayName.trim() !== ''\n        ? account.displayName.trim()\n        : null;""",
    """function cleanMenuText(value) {\n    if (typeof value !== 'string') return null;\n    const clean = value.replace(/[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029]+/g, ' ')\n        .replace(/\\s+/g, ' ')\n        .trim();\n    return clean || null;\n}\n\nfunction accountLabel(account, index) {\n    const name = cleanMenuText(account?.name);\n    const display = cleanMenuText(account?.displayName);""",
)
replace(
    "electron/browser-webauthn-policy.js",
    """    const site = typeof details?.relyingPartyId === 'string' && details.relyingPartyId !== ''\n        ? details.relyingPartyId\n        : 'this site';""",
    """    const site = cleanMenuText(details?.relyingPartyId) || 'this site';""",
)

# Tests.
replace(
    "test/browser-panels.test.mjs",
    """import {\n    chromeUserAgentMetadata,\n    chromeVersionsFromUserAgent\n} from '../electron/browser-identity.js';""",
    """import {\n    chromeUserAgentMetadata,\n    chromeVersionsFromUserAgent\n} from '../electron/browser-identity.js';\nimport { createEphemeralPartitionPool } from '../electron/browser-partition-pool.js';\nimport {\n    externalBrowserPartition,\n    incognitoPanelPartition,\n    normalizeBrowserProfileScope,\n    persistentPanelPartition\n} from '../electron/browser-partitions.js';""",
)
regex_replace(
    "test/browser-panels.test.mjs",
    r"    // Real Chrome reduces the string and keeps the true build in the hints\..*?    assert\.equal\(metadata\.bitness, '64'\);",
    r'''    assert.equal(metadata.fullVersionList.find((entry) => entry.brand === 'Google Chrome').version,
        '150.0.7871.129');
    assert.equal(metadata.mobile, false);
    for (const key of ['fullVersion', 'uaFullVersion', 'platform', 'platformVersion',
        'architecture', 'model', 'bitness', 'wow64']) {
        assert.equal(Object.hasOwn(metadata, key), false, key);
    }''',
    flags=re.S,
)
replace(
    "test/browser-panels.test.mjs",
    "test('the passkey account menu is bounded, filtered, and routes the chosen credential', () => {",
    r'''test('browser partitions are stable per profile and isolated across profiles', () => {
    const first = normalizeBrowserProfileScope('11111111-1111-4111-8111-111111111111');
    const same = normalizeBrowserProfileScope('11111111-1111-4111-8111-111111111111');
    const second = normalizeBrowserProfileScope('22222222-2222-4222-8222-222222222222');
    assert.equal(first, same);
    assert.notEqual(first, second);
    assert.match(first, /^[a-f0-9]{32}$/);
    assert.notEqual(persistentPanelPartition(first), persistentPanelPartition(second));
    assert.notEqual(externalBrowserPartition(first), externalBrowserPartition(second));
    assert.notEqual(
        incognitoPanelPartition(first, 'epoch-token-a'),
        incognitoPanelPartition(first, 'epoch-token-b')
    );
    assert.equal(normalizeBrowserProfileScope('bad'), null);
});

test('the last incognito lease retires its epoch before asynchronous cleanup', async () => {
    let serial = 0;
    let finishCleanup;
    const pool = createEphemeralPartitionPool({
        createPartition: (scope) => `${scope}-epoch-${++serial}`,
        prepare: (partition) => ({ partition }),
        clear: () => new Promise((resolve) => { finishCleanup = resolve; })
    });
    const first = pool.acquire('profile-a');
    const overlapping = pool.acquire('profile-a');
    assert.equal(first.partition, overlapping.partition);
    assert.equal(pool.current('profile-a').count, 2);
    assert.equal(pool.release(first).retired, false);
    const retired = pool.release(overlapping);
    assert.equal(retired.retired, true);
    assert.equal(pool.current('profile-a'), null);
    const next = pool.acquire('profile-a');
    assert.notEqual(next.partition, first.partition);
    finishCleanup();
    await retired.cleanup;
    assert.equal(pool.current('profile-a').partition, next.partition);
});

test('the passkey account menu is bounded, filtered, and routes the chosen credential', () => {''',
)
replace(
    "test/browser-panels.test.mjs",
    "            { credentialId: 'cred-b', name: 'x'.repeat(300) },",
    """            { credentialId: 'cred-b', name: 'x'.repeat(300) },\n            { credentialId: 'cred-c', name: 'Line one\\n\\tLine two\\u0000' },""",
)
replace("test/browser-panels.test.mjs", "assert.equal(template.length, 4);", "assert.equal(template.length, 5);")
replace(
    "test/browser-panels.test.mjs",
    """    assert.ok(template[3].label.length <= 80);\n    assert.equal(template.some((item) => 'role' in item), false);\n\n    template[2].click();\n    template[3].click();\n    assert.deepEqual(chosen, ['cred-a', 'cred-b']);""",
    """    assert.ok(template[3].label.length <= 80);\n    assert.equal(template[4].label, 'Line one Line two');\n    assert.equal(template.some((item) => 'role' in item), false);\n\n    template[2].click();\n    template[3].click();\n    template[4].click();\n    assert.deepEqual(chosen, ['cred-a', 'cred-b', 'cred-c']);""",
)
replace(
    "test/web-browser.test.mjs",
    """    const entries = readBrowsingHistory(grid);\n    assert.equal(entries.length, 300);\n    assert.equal(entries[0].url, 'https://n399.example/');\n\n    clearBrowsingHistory(grid);""",
    """    const entries = readBrowsingHistory(grid);\n    assert.equal(entries.length, 300);\n    assert.equal(entries[0].url, 'https://n399.example/');\n\n    for (let i = 0; i < 300; i++) {\n        recordBrowsingHistory({\n            url: `https://budget-${i}.example/${'x'.repeat(3500)}`,\n            title: `budget-${i}`\n        }, grid);\n    }\n    assert.ok(Buffer.byteLength(JSON.stringify(documents.get(PANEL_HISTORY_KEY)), 'utf8')\n        <= 512 * 1024);\n    assert.ok(readBrowsingHistory(grid).length < 300);\n\n    clearBrowsingHistory(grid);""",
)
replace(
    "test/web-browser.test.mjs",
    """    // Oldest-written anchors go first.\n    assert.equal(Object.hasOwn(panels, 'entity-1'), false);\n    assert.equal(Object.hasOwn(panels, 'bulk-39'), true);\n});""",
    """    // Oldest-written anchors go first.\n    assert.equal(Object.hasOwn(panels, 'entity-1'), false);\n    assert.equal(Object.hasOwn(panels, 'bulk-39'), true);\n\n    for (let i = 0; i < 40; i++) {\n        writePlacedTabs(`large-${i}`, {\n            tabs: Array.from({ length: MAX_PANEL_TABS }, (_, tab) =>\n                `https://large-${i}-${tab}.example/${'y'.repeat(3500)}`),\n            activeIndex: 0\n        }, grid);\n    }\n    const bounded = documents.get(PANEL_PLACED_TABS_KEY);\n    assert.ok(Buffer.byteLength(JSON.stringify(bounded), 'utf8') <= 512 * 1024);\n    assert.equal(Object.hasOwn(bounded.panels, 'large-39'), true);\n});""",
)
replace(
    "test/profile-manager.test.mjs",
    "test('guest profile opens without a password and upgrades in place', async () => {",
    r'''test('profile activation binds the desktop browser scope before the session returns', async (t) => {
    const bound = [];
    globalThis.window = {
        gridDesktop: { browserPanel: { bindProfile: async (id) => { bound.push(id); } } }
    };
    t.after(() => { delete globalThis.window; });
    const transport = new MemoryTransport();
    const manager = makeManager(transport);
    await manager._loadIndex();
    const session = await manager.createProfile({
        name: 'Scoped',
        password: 'a sufficiently long password'
    });
    assert.deepEqual(bound, [session.profileId]);
    assert.equal(globalThis.window.gridProfileSession.profileId, session.profileId);
});

test('guest profile opens without a password and upgrades in place', async () => {''',
)

# Keep the maintenance contract current.
replace(
    "AGENTS.md",
    """- The sign-in follow-up flipped panel persistence: ordinary tabs share\n  `persist:grid-panel-browser` by default (so one Google login covers every\n  panel), and the ephemeral partition became the incognito jar — per-tab""",
    """- The sign-in follow-up flipped panel persistence: ordinary tabs share a\n  profile-scoped `persist:grid-panel-browser-<opaque scope>` partition by default\n  (so one login covers every panel in that unlocked profile but never another\n  Grid profile), and a random per-profile epoch became the incognito jar — per-tab""",
)
replace(
    "AGENTS.md",
    """  incognito surfaces (`persist: false`), excluded from session restore,\n  browsing history and per-site zoom writes, with the jar cleared when its\n  last surface releases (`maybeClearEphemeralJar`; every surface now records\n  `record.partition` so the registry can count a jar's survivors).""",
    """  incognito surfaces (`persist: false`), excluded from session restore,\n  browsing history and per-site zoom writes. Overlapping tabs lease one random\n  epoch; the last release retires that partition synchronously before asynchronous\n  storage/cache/auth cleanup, so an immediate reopen cannot reuse or race it.""",
)

print('PR #239 hardening patch applied successfully')
