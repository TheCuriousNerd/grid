const { contextBridge, ipcRenderer, webUtils } = require('electron');

// Local-file references.
//
// `webUtils.getPathForFile` is the whole mechanism: it brand-checks a genuine,
// browser-vended File and returns its disk path. Measured on Electron 43 —
// a forged plain object carrying the same public metadata (including its own
// `path` field) THROWS, and a synthetic `new File([...])` with no disk backing
// returns an empty string. So the authority is bound to an object only the
// browser can mint, and no capture queue is needed to prove provenance.
//
// This replaces an Electron 28 shaped mechanism: back then the nonstandard
// `File.path` was the only way to recover a path, it could only be trusted
// while handling a real trusted `drop` event, and a bounded, TTL'd queue
// carried each grant from that event to the later bridge call. `File.path` was
// removed in Electron 32, so that queue could never again be populated — it
// was unreachable code implementing a security mechanism, which is the worst
// kind to leave lying around.
//
// One behavior change falls out of this: the old queue deliberately did not
// traverse dropped directories, so files inside one could never be referenced
// and were always copied. That was a limitation of metadata-keyed matching,
// not a policy, and the brand check does not share it.

function supportedPathFor(file) {
    if (!file || typeof file !== 'object' || !webUtils?.getPathForFile) return null;
    try {
        const sourcePath = webUtils.getPathForFile(file);
        return typeof sourcePath === 'string' && sourcePath.length > 0 ? sourcePath : null;
    } catch {
        // The brand check throws for anything that is not a genuine File, so a
        // fabricated plain object is not a filesystem authority.
        return null;
    }
}


// In-Grid browser panels. The guest element is built here, in the preload's
// isolated world, and the module never receives a reference to it.
//
// Two constraints shape this, both measured on Electron 28 and still true on 43:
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

    canReferenceFile(file) {
        return supportedPathFor(file) !== null;
    },

    async prepareFileReference(file) {
        const sourcePath = supportedPathFor(file);
        if (!sourcePath) {
            throw new Error('The selected file does not have a user-granted disk reference');
        }
        const prepared = await ipcRenderer.invoke('grid:prepare-file-reference', {
            sourcePath,
            expectedSize: Number.isSafeInteger(file?.size) ? file.size : null,
            expectedLastModified: Number.isFinite(file?.lastModified) ? file.lastModified : null
        });
        // The renderer still threads a lease id through its reference flow.
        // There is no lease to hold any more — authority is re-derived from the
        // File itself on every call — so the field stays, always null, rather
        // than forcing a rename through StorageManager and FileManager.
        return { ...prepared, referenceGrantId: null };
    },

    // Retained so the renderer's reference flow keeps its shape. There is no
    // bounded queue left to release into or cancel out of: a genuine File
    // resolves on demand and a forged one never resolves at all.
    releaseFileReference() {
        return true;
    },

    cancelFileReference() {
        return true;
    }
}));
