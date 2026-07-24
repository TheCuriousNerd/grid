const { contextBridge, ipcRenderer, webUtils } = require('electron');

// Sandboxed Electron preloads have a deliberately tiny `require` surface and
// cannot load local CommonJS modules. Keep this small authority queue inline
// so context isolation and the renderer sandbox remain enabled.
const DEFAULT_GRANT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_GRANT_LIMIT = 4096;

function normalizeCaptureKey(value) {
    if (value === null || value === undefined || value === '') return '';
    if (typeof value !== 'string' || value.length > 64) return null;
    const match = /^(\d+(?:\.\d+)?):(\d+)$/.exec(value);
    if (!match) return null;
    const timestamp = Number(match[1]);
    const itemIndex = Number(match[2]);
    if (!Number.isFinite(timestamp) || timestamp < 0 || timestamp > Number.MAX_SAFE_INTEGER ||
        !Number.isSafeInteger(itemIndex) || itemIndex < 0 || itemIndex > 100000) return null;
    return `${String(timestamp)}:${String(itemIndex)}`;
}

function grantMetadataKey(value, referencePath = null, captureKey = null) {
    if (!value || typeof value !== 'object') return null;
    const normalizedCaptureKey = normalizeCaptureKey(captureKey);
    if (normalizedCaptureKey === null) return null;
    const name = typeof value.name === 'string' ? value.name : null;
    const size = Number(value.size);
    const lastModified = Number(value.lastModified);
    const type = typeof value.type === 'string' ? value.type : '';
    const relativePath = typeof referencePath === 'string' && referencePath.length > 0
        ? referencePath
        : (typeof value.webkitRelativePath === 'string' ? value.webkitRelativePath : '');
    if (name === null || !Number.isSafeInteger(size) || size < 0 ||
        !Number.isFinite(lastModified) || lastModified < 0) return null;
    return JSON.stringify([
        name, size, Math.trunc(lastModified), type, relativePath, normalizedCaptureKey
    ]);
}

function createDroppedFileReferenceQueue({
    now = () => Date.now(),
    ttlMs = DEFAULT_GRANT_TTL_MS,
    maxEntries = DEFAULT_GRANT_LIMIT
} = {}) {
    const entryLimit = Number.isSafeInteger(maxEntries) && maxEntries > 0
        ? maxEntries
        : DEFAULT_GRANT_LIMIT;
    const grants = [];
    const captures = new Map();
    const prune = () => {
        const cutoff = now() - ttlMs;
        for (let index = grants.length - 1; index >= 0; index--) {
            if (grants[index].createdAt <= cutoff) grants.splice(index, 1);
        }
        for (const [id, capture] of captures) {
            if (capture.createdAt <= cutoff) captures.delete(id);
        }
    };
    const beginCapture = (file, referencePath = null, captureKey = null) => {
        const key = grantMetadataKey(file, referencePath, captureKey);
        if (!key) return null;
        prune();
        if (captures.size >= entryLimit) return null;
        const id = globalThis.crypto.randomUUID();
        captures.set(id, {
            id,
            key,
            createdAt: now(),
            claimed: false,
            cancelled: false
        });
        return id;
    };
    const removeCapture = (id) => {
        const capture = captures.get(id);
        if (!capture) return false;
        captures.delete(id);
        const grantIndex = grants.findIndex((entry) => entry.id === id);
        if (grantIndex >= 0) grants.splice(grantIndex, 1);
        return true;
    };
    return Object.freeze({
        beginCapture,
        grant(file, sourcePath, referencePath = null, captureId = null, captureKey = null) {
            const key = grantMetadataKey(file, referencePath, captureKey);
            if (!key || typeof sourcePath !== 'string' || sourcePath.length === 0) return false;
            prune();
            let capture = captureId ? captures.get(captureId) : null;
            if (captureId && (!capture || capture.key !== key || capture.cancelled)) return false;
            if (grants.length >= entryLimit) return false;
            if (!capture) {
                captureId = beginCapture(file, referencePath, captureKey);
                capture = captureId ? captures.get(captureId) : null;
            }
            if (!capture) return false;
            grants.push({
                id: capture.id,
                key,
                sourcePath,
                expectedSize: Number(file.size),
                expectedLastModified: Number(file.lastModified),
                createdAt: now()
            });
            return true;
        },
        has(candidate, referencePath = null, captureKey = null) {
            const key = grantMetadataKey(candidate, referencePath, captureKey);
            if (!key) return false;
            prune();
            return grants.some((entry) => entry.key === key);
        },
        claim(candidate, referencePath = null, grantId = null, captureKey = null) {
            const key = grantMetadataKey(candidate, referencePath, captureKey);
            if (!key) return null;
            prune();
            const capture = typeof grantId === 'string' && grantId.length > 0
                ? captures.get(grantId)
                : Array.from(captures.values()).find((entry) =>
                    entry.key === key && !entry.claimed && !entry.cancelled);
            if (!capture || capture.key !== key || capture.cancelled) return null;
            capture.claimed = true;
            return capture.id;
        },
        isCapturePending(captureId) {
            prune();
            const capture = captures.get(captureId);
            return !!capture && !capture.cancelled;
        },
        acquire(candidate, referencePath = null, grantId = null, captureKey = null) {
            const key = grantMetadataKey(candidate, referencePath, captureKey);
            if (!key) return null;
            prune();
            const index = typeof grantId === 'string' && grantId.length > 0
                ? grants.findIndex((entry) => entry.id === grantId && entry.key === key)
                : grants.findIndex((entry) => entry.key === key && entry.leased !== true);
            if (index < 0) return null;
            const entry = grants[index];
            entry.leased = true;
            return {
                grantId: entry.id,
                sourcePath: entry.sourcePath,
                expectedSize: entry.expectedSize,
                expectedLastModified: entry.expectedLastModified
            };
        },
        release(candidate, referencePath = null, grantId = null, captureKey = null) {
            const key = grantMetadataKey(candidate, referencePath, captureKey);
            if (!key) return false;
            prune();
            const index = typeof grantId === 'string' && grantId.length > 0
                ? grants.findIndex((entry) => entry.id === grantId && entry.key === key)
                : grants.findIndex((entry) => entry.key === key && entry.leased !== true);
            if (index < 0) return false;
            return removeCapture(grants[index].id);
        },
        cancel(candidate, referencePath = null, grantId = null, captureKey = null) {
            const key = grantMetadataKey(candidate, referencePath, captureKey);
            if (!key) return false;
            prune();
            const capture = typeof grantId === 'string' && grantId.length > 0
                ? captures.get(grantId)
                : Array.from(captures.values()).find((entry) =>
                    entry.key === key && !entry.cancelled);
            if (!capture || capture.key !== key) return false;
            return removeCapture(capture.id);
        }
    });
}

const droppedFiles = createDroppedFileReferenceQueue();
function supportedPathFor(file) {
    if (!file || typeof file !== 'object' || !webUtils?.getPathForFile) return null;
    try {
        const sourcePath = webUtils.getPathForFile(file);
        return typeof sourcePath === 'string' && sourcePath.length > 0 ? sourcePath : null;
    } catch {
        // webUtils brand-checks genuine disk-backed File objects. A fabricated
        // plain object is not a file authority.
        return null;
    }
}

function trustedLegacyPath(file) {
    // Electron 28 predates webUtils.getPathForFile. Read File.path only here,
    // while handling a genuine trusted browser event; bridge method arguments
    // are never consulted for a path.
    try {
        return typeof file?.path === 'string' && file.path.length > 0 ? file.path : null;
    } catch {
        return null;
    }
}

function grantTrustedFile(file, referencePath = null, captureKey = null) {
    const sourcePath = supportedPathFor(file) || trustedLegacyPath(file);
    if (!sourcePath) return false;
    // Electron 29+ can recover a genuine File's path at bridge-call time, so
    // it does not need to occupy the legacy Electron 28 authority queue.
    if (supportedPathFor(file)) return true;
    const captureId = droppedFiles.beginCapture(file, referencePath, captureKey);
    if (!captureId) return false;
    if (droppedFiles.grant(file, sourcePath, referencePath, captureId, captureKey)) return true;
    droppedFiles.cancel(file, referencePath, captureId, captureKey);
    return false;
}

// Capture before Grid's document-level drop handler starts an ingest. Only a
// browser-generated trusted event can seed this path queue; synthetic events
// and direct calls to window.gridDesktop cannot add an arbitrary path.
window.addEventListener('drop', (event) => {
    if (!event.isTrusted) return;
    const items = Array.from(event.dataTransfer?.items || []);
    if (items.length > 0) {
        // getAsFile() is synchronous. Capture direct items in their exact
        // DataTransfer order so identical public metadata cannot swap disk
        // paths. Directories are deliberately not traversed here.
        for (let index = 0; index < items.length; index++) {
            const item = items[index];
            if (item.kind !== 'file') continue;
            const entry = item.webkitGetAsEntry?.() || null;
            if (entry?.isDirectory) continue;
            const file = item.getAsFile?.() || null;
            if (!file) continue;
            const captureKey = normalizeCaptureKey(`${String(event.timeStamp)}:${index}`);
            if (captureKey) grantTrustedFile(file, entry?.fullPath || null, captureKey);
        }
        return;
    }
}, true);

async function waitForLegacyGrant(file, referencePath = null, grantId = null, captureKey = null) {
    // Electron 28 has no webUtils brand check, so only a coordinate captured
    // from the same trusted direct-drop event may resolve filesystem authority.
    // Missing/invalid keys fail immediately; there is no metadata-only FIFO.
    if (!captureKey) return null;
    const captureId = droppedFiles.claim(file, referencePath, grantId, captureKey);
    if (!captureId || !droppedFiles.isCapturePending(captureId)) return null;
    return droppedFiles.acquire(file, referencePath, captureId, captureKey);
}

// In-Grid browser panels. The guest element is built here, in the preload's
// isolated world, and the module never receives a reference to it.
//
// Two constraints shape this, both measured in Electron 28:
//   * `window.customElements` is null in a sandboxed preload's isolated world,
//     and an element created here upgrades in the MAIN world — so this code
//     can set attributes and styles but cannot call any webview method. That
//     is the stronger design anyway: all guest control goes through the main
//     process, which validates every command against the surface's owner.
//   * a DOM node cannot be handed across contextBridge, so `mount` takes the
//     host element's id and finds the real node in this world instead of
//     receiving a proxy of it.
const panelSurfaces = new Map();   // surfaceId -> { partition, element, host }
const panelStateListeners = new Map(); // surfaceId -> Set<callback>
// A closed shadow root is unreachable by design — `host.shadowRoot` is always
// null, even to the code that created it — so a host can never be asked
// whether it already has one. attachShadow() throws on a second call, which
// would blank the panel whenever a surface is replaced on a host that already
// mounted one (toggling "stay signed in" does exactly that). Keep our own
// reference. Weak, so a discarded host does not pin its tree.
const panelShadowRoots = new WeakMap(); // host element -> ShadowRoot

// Escape inside a guest asks for the keyboard back. This has to happen in the
// renderer: focusing and blurring the ELEMENT is what actually moves keyboard
// focus between the embedder and a guest, while webContents.focus() from the
// main process does not.
ipcRenderer.on('grid:browser-surface-release-focus', (_event, payload = {}) => {
    const surface = panelSurfaces.get(payload.surfaceId);
    if (!surface?.element) return;
    try {
        surface.element.blur();
        // Blurring the guest leaves focus on the document, which is where
        // Grid's own key handling expects it.
        if (document.activeElement === surface.element) document.body?.focus?.();
    } catch { /* the panel may be mid-teardown */ }
});

ipcRenderer.on('grid:browser-surface-state', (_event, payload = {}) => {
    const listeners = panelStateListeners.get(payload.surfaceId);
    if (!listeners) return;
    for (const callback of listeners) {
        try { callback(payload.state); } catch { /* a listener must not break the rest */ }
    }
});

function findPanelHost(hostId) {
    // The module creates the host div as part of its window content, which
    // core.ui appends during window construction — so it may not be in the
    // document yet when mount() is called, and during adoption it may still be
    // re-parented afterwards.
    const selector = `[data-grid-browser-host="${CSS.escape(hostId)}"]`;
    const existing = document.querySelector(selector);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve) => {
        const observer = new MutationObserver(() => {
            const found = document.querySelector(selector);
            if (!found) return;
            observer.disconnect();
            resolve(found);
        });
        observer.observe(document.documentElement, { childList: true, subtree: true });
        setTimeout(() => { observer.disconnect(); resolve(null); }, 10_000);
    });
}

contextBridge.exposeInMainWorld('gridDesktop', Object.freeze({
    // Spawn a real desktop browser window (ext.web-browser module). The URL
    // is validated in the main process; only http(s) pages can be opened and
    // the content runs in an isolated session with no bridge of its own.
    async openBrowserWindow(url) {
        return await ipcRenderer.invoke('grid:browser-open', { url });
    },

    async closeBrowserWindow(id) {
        return await ipcRenderer.invoke('grid:browser-close', { id });
    },

    browserPanel: Object.freeze({
        available: true,

        async create(options = {}) {
            const surface = await ipcRenderer.invoke('grid:browser-surface-create', {
                url: options.url || null,
                persist: options.persist === true
            });
            panelSurfaces.set(surface.surfaceId, {
                partition: surface.partition,
                url: surface.url || null,
                element: null,
                host: null
            });
            // The partition attribute is this surface's identity and never
            // leaves the preload; the module only ever holds the opaque id.
            return {
                surfaceId: surface.surfaceId,
                url: surface.url || null,
                persist: surface.persist === true
            };
        },

        async mount(surfaceId, hostId) {
            const surface = panelSurfaces.get(surfaceId);
            if (!surface) throw new Error('Unknown browser panel surface');
            const host = await findPanelHost(hostId);
            if (!host) throw new Error('Browser panel host never appeared');
            if (surface.element && surface.host === host) return { mounted: true };

            let root = panelShadowRoots.get(host);
            if (!root) {
                root = host.attachShadow({ mode: 'closed' });
                panelShadowRoots.set(host, root);
            }
            const view = document.createElement('webview');
            view.setAttribute('partition', surface.partition);
            view.setAttribute('src', surface.url || 'about:blank');
            // Without this a <webview> drops window.open and target=_blank on
            // the floor and never consults setWindowOpenHandler, so links that
            // open a new tab silently do nothing. It has to be the element
            // attribute — mutating params.allowpopups in will-attach-webview
            // was verified not to take effect.
            //
            // Permission to ask is not permission to open: the main process
            // denies every request and decides for itself whether to route it
            // to a pop-out window, subject to a rate limit. Setting it here,
            // in first-party preload code, is also why the renderer cannot
            // choose it for a guest of its own — and such a guest is refused
            // at attach anyway.
            view.setAttribute('allowpopups', '');
            // Only these two. Setting `display` desyncs guest sizing from the
            // element box and it never recovers across a forced relayout.
            view.style.width = '100%';
            view.style.height = '100%';
            root.replaceChildren(view);
            surface.element = view;
            surface.host = host;
            return { mounted: true };
        },

        async command(surfaceId, action, payload = {}) {
            return await ipcRenderer.invoke('grid:browser-surface-command', {
                surfaceId, action, ...payload
            });
        },

        async destroy(surfaceId) {
            this.forget(surfaceId);
            try {
                return await ipcRenderer.invoke('grid:browser-surface-destroy', { surfaceId });
            } catch {
                // The surface may already be gone with its renderer generation.
                return { destroyed: false };
            }
        },

        // Drop this side's references without telling main, for surfaces main
        // has already released — popping out is the case that matters. Without
        // it the maps keep the detached <webview>, its host and the state
        // callbacks alive, so opening and popping out panels repeatedly grows
        // the renderer's memory without bound.
        forget(surfaceId) {
            const surface = panelSurfaces.get(surfaceId);
            panelSurfaces.delete(surfaceId);
            panelStateListeners.delete(surfaceId);
            if (surface?.element) surface.element.remove();
            return { forgotten: !!surface };
        },

        onState(surfaceId, callback) {
            if (typeof callback !== 'function') return () => {};
            let listeners = panelStateListeners.get(surfaceId);
            if (!listeners) {
                listeners = new Set();
                panelStateListeners.set(surfaceId, listeners);
            }
            listeners.add(callback);
            return () => { listeners.delete(callback); };
        },

        async count() {
            return await ipcRenderer.invoke('grid:browser-surface-count');
        },

        // A pop-out window asking to become a panel again. Only the address
        // arrives; the panel browses in its own session.
        onPopIn(callback) {
            if (typeof callback !== 'function') return () => {};
            const handler = (_event, payload = {}) => {
                try { callback(payload.url || null); } catch { /* listener's problem */ }
            };
            ipcRenderer.on('grid:browser-pop-in', handler);
            return () => ipcRenderer.removeListener('grid:browser-pop-in', handler);
        }
    }),

    async startMissingFileSearch(targets) {
        if (Array.isArray(targets) && targets.length > 10_000) {
            throw new Error('Too many missing files were supplied');
        }
        const pathFreeTargets = Array.isArray(targets)
            ? targets.map((target) => ({ hash: target?.hash, size: target?.size }))
            : targets;
        return await ipcRenderer.invoke('grid:start-missing-file-search', {
            targets: pathFreeTargets
        });
    },

    canReferenceFile(file, referencePath = null, captureKey = null) {
        return supportedPathFor(file) !== null ||
            droppedFiles.has(file, referencePath, captureKey);
    },

    async prepareFileReference(file, referencePath = null, grantId = null, captureKey = null) {
        const supportedPath = supportedPathFor(file);
        const grant = supportedPath
            ? {
                sourcePath: supportedPath,
                expectedSize: Number.isSafeInteger(file?.size) ? file.size : null,
                expectedLastModified: Number.isFinite(file?.lastModified) ? file.lastModified : null
            }
            : await waitForLegacyGrant(file, referencePath, grantId, captureKey);
        if (!grant) {
            throw new Error('The selected file does not have a recent user-granted disk reference');
        }
        try {
            const prepared = await ipcRenderer.invoke('grid:prepare-file-reference', grant);
            return {
                ...prepared,
                referenceGrantId: grant.grantId || null
            };
        } catch (error) {
            // Token creation failed before the renderer learned the opaque
            // lease id. Release that exact legacy grant here or repeated bad
            // paths could occupy the bounded queue for its full TTL.
            if (grant.grantId) {
                droppedFiles.release(file, referencePath, grant.grantId, captureKey);
            }
            throw error;
        }
    },

    releaseFileReference(file, referencePath = null, grantId = null, captureKey = null) {
        if (supportedPathFor(file)) return true;
        return droppedFiles.release(file, referencePath, grantId, captureKey);
    },

    cancelFileReference(file, referencePath = null, grantId = null, captureKey = null) {
        if (supportedPathFor(file)) return true;
        return droppedFiles.cancel(file, referencePath, grantId, captureKey);
    }
}));
