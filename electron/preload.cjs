// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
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
const panelOpenTabListeners = new Map(); // surfaceId -> Set<callback>
const panelPageActivatedListeners = new Map(); // surfaceId -> Set<callback>
const panelCameraDragListeners = new Set();
let panelCameraDragSurfaceId = null;
// A closed shadow root is unreachable by design — `host.shadowRoot` is always
// null, even to the code that created it — so a host can never be asked
// whether it already has one. attachShadow() throws on a second call, which
// would blank the panel whenever a surface is replaced on a host that already
// mounted one (toggling "stay signed in" does exactly that). Keep our own
// reference. Weak, so a discarded host does not pin its tree.
const panelShadowRoots = new WeakMap(); // host element -> ShadowRoot

// Keys inside a guest that belong to Grid. Escape asks for the keyboard back;
// a Ctrl|Cmd+Shift chord additionally has to be replayed, because the guest
// swallowed the real one. Both have to happen in the renderer: focusing and
// blurring the ELEMENT is what actually moves keyboard focus between the
// embedder and a guest, while webContents.focus() from the main process does
// not.
//
// The allowlist is duplicated here as a second gate. Main is the authority on
// which keys may be relayed, and this side refuses anything else so a bug or a
// hostile message on the channel cannot turn the panel into a keylogger.
const REPLAYABLE_PANEL_KEY_CODES = new Set([
    'Backquote', 'KeyM', 'KeyO', 'KeyI', 'KeyC', 'KeyF', 'KeyP', 'KeyN', 'KeyH', 'KeyB'
]);

function replayPanelKey(replay) {
    if (!replay || !REPLAYABLE_PANEL_KEY_CODES.has(replay.code)) return false;
    if (!replay.control && !replay.meta) return false;
    const init = {
        code: replay.code,
        key: typeof replay.key === 'string' ? replay.key : '',
        // core.input listens on `window`, so the event has to bubble to reach it.
        bubbles: true,
        cancelable: true,
        ctrlKey: !!replay.control,
        metaKey: !!replay.meta,
        shiftKey: true,
        altKey: false
    };
    // The keyup is not optional. core.input tracks held movement keys by code,
    // and a lone keydown on a code that happens to be bound to movement would
    // leave the avatar walking until that key was pressed again for real.
    document.dispatchEvent(new KeyboardEvent('keydown', init));
    document.dispatchEvent(new KeyboardEvent('keyup', init));
    return true;
}

ipcRenderer.on('grid:browser-surface-release-focus', (_event, payload = {}) => {
    const surface = panelSurfaces.get(payload.surfaceId);
    if (!surface?.element) return;
    try {
        surface.element.blur();
        // Blurring the guest leaves focus on the panel's HOST, because focus
        // retargets out of a closed shadow root — comparing against the element
        // itself never matches. Grid's own key handling treats a focused host as
        // "typing in a panel" and suppresses shortcuts, so focus has to leave it
        // before any replay is dispatched.
        if (surface.host && document.activeElement === surface.host) {
            document.body?.focus?.();
            if (document.activeElement === surface.host) surface.host.blur?.();
        }
    } catch { /* the panel may be mid-teardown */ }
    if (payload.replay) {
        try { replayPanelKey(payload.replay); } catch { /* nothing to recover */ }
    }
});

ipcRenderer.on('grid:browser-surface-state', (_event, payload = {}) => {
    const listeners = panelStateListeners.get(payload.surfaceId);
    if (!listeners) return;
    for (const callback of listeners) {
        try { callback(payload.state); } catch { /* a listener must not break the rest */ }
    }
});

ipcRenderer.on('grid:browser-surface-open-tab', (_event, payload = {}) => {
    const listeners = panelOpenTabListeners.get(payload.surfaceId);
    if (!listeners || typeof payload.url !== 'string') return;
    for (const callback of listeners) {
        try { callback(payload.url); } catch { /* a listener must not break the rest */ }
    }
});

ipcRenderer.on('grid:browser-surface-page-activated', (_event, payload = {}) => {
    const listeners = panelPageActivatedListeners.get(payload.surfaceId);
    if (!listeners) return;
    for (const callback of listeners) {
        try { callback(); } catch { /* a listener must not break the rest */ }
    }
});

ipcRenderer.on('grid:browser-surface-camera-drag', (_event, payload = {}) => {
    const surface = panelSurfaces.get(payload.surfaceId);
    if (!['start', 'move', 'end'].includes(payload.type)
        || !Number.isFinite(payload.movementX) || !Number.isFinite(payload.movementY)) return;
    if (payload.type === 'start') {
        if (!surface?.element || surface.shared === true) return;
        panelCameraDragSurfaceId = payload.surfaceId;
        // As with Escape, focus must leave both the guest and its shadow host
        // so the same drag can resume keyboard movement in the world.
        try {
            surface.element.blur();
            if (document.activeElement === surface.host) surface.host?.blur?.();
        } catch { /* the guest may be detaching during placement */ }
    }
    // Main keeps the start surface as this window-wide gesture's identity,
    // including samples and release from any other guest it crosses.
    if (panelCameraDragSurfaceId !== payload.surfaceId) return;
    if (payload.type === 'end') panelCameraDragSurfaceId = null;
    const gesture = {
        type: payload.type,
        movementX: payload.movementX,
        movementY: payload.movementY
    };
    for (const callback of panelCameraDragListeners) {
        try { callback(gesture); } catch { /* a stale listener cannot break input */ }
    }
});

// Focus containment for a guest.
//
// `before-input-event` + preventDefault on Tab is the wrong tool and would be a
// regression: preventing it stops the key reaching the guest's renderer at all,
// so Tab would stop moving focus INSIDE the page. The escape is not a key event
// in the embedder either — the traversal happens in Chromium's focus manager
// once the guest reports no further focusable element, so there is no Tab for
// the embedder to cancel.
//
// So: a tab-reachable sentinel on each side of the guest, inside the same closed
// shadow root, and a focusin listener that bounces focus back in. `focusin`
// bubbles and is composed, so a listener on the ROOT sees the real sentinel as
// its target; anything outside the closed root would only ever see the host.
// Root -> the guest currently inside it. A Map rather than a flag, because
// mount() legitimately replaces the guest in an existing root (toggling "stay
// signed in" destroys the surface and creates a new one on the same host), and a
// listener that closed over the guest present when it was first registered would
// keep bouncing focus into a detached element.
const containedGuests = new WeakMap(); // ShadowRoot -> current <webview>

function makeFocusSentinel() {
    const sentinel = document.createElement('span');
    sentinel.tabIndex = 0;
    sentinel.setAttribute('aria-hidden', 'true');
    sentinel.dataset.gridGuestSentinel = 'true';
    // Focusable but invisible and zero-area, so it never takes layout from the
    // guest or shows up as a stray focus ring.
    sentinel.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden;' +
        'opacity:0;pointer-events:none;';
    return sentinel;
}

function containGuestFocus(root, host, view) {
    // Always retarget, even when the listener is already installed, so a replaced
    // guest becomes the bounce target.
    const alreadyContained = containedGuests.has(root);
    containedGuests.set(root, view);
    if (alreadyContained) return;
    // The sentinels are absolutely positioned, and the host is authored by the
    // module without a `position`, so without this they would escape its box.
    if (!host.style.position) host.style.position = 'relative';
    root.addEventListener('focusin', (event) => {
        if (event.target?.dataset?.gridGuestSentinel !== 'true') return;
        // Read the CURRENT guest rather than the one captured at registration.
        const current = containedGuests.get(root);
        try {
            // Put focus back where it was: inside the guest.
            current?.focus?.();
            // If that was a no-op — or the guest is gone — park focus on the
            // document instead. Same outcome as Escape, and still far better than
            // silently landing in a sibling panel's page.
            if (current && document.activeElement === host) return;
            event.target.blur?.();
            document.body?.focus?.();
        } catch { /* the panel may be mid-teardown */ }
    });
}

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

// Only Grid's top-level renderer gets this bridge. Main rechecks the sender,
// owner and session on every call; a sandbox Worker receives none of it.
const sandboxProcessListeners = new Map();
ipcRenderer.on('grid:sandbox-process-message', (_event, payload = {}) => {
    const listeners = sandboxProcessListeners.get(payload.sessionId);
    if (!listeners) return;
    for (const callback of listeners) {
        try { callback(payload); } catch { /* A listener cannot break the bridge. */ }
    }
});

contextBridge.exposeInMainWorld('gridDesktop', Object.freeze({
    windows: Object.freeze({
        create: () => ipcRenderer.invoke('grid:new-window'),
        canHideMenuBar: process.platform === 'win32',
        status: () => ipcRenderer.invoke('grid:window-preferences', { action: 'status' }),
        setMenuBarHidden: hidden => ipcRenderer.invoke('grid:window-preferences', {
            action: 'set-menu-bar-hidden', hidden
        }),
        onPreferencesChanged(callback) {
            if (typeof callback !== 'function') return () => {};
            const handler = (_event, state) => callback(state);
            ipcRenderer.on('grid:window-preferences-changed', handler);
            return () => ipcRenderer.removeListener('grid:window-preferences-changed', handler);
        }
    }),
    prepareSvnPublish: request => ipcRenderer.invoke('grid:svn-prepare', request),
    finishSvnPublish: token => ipcRenderer.invoke('grid:svn-finish', token),
    cancelSvnPublish: token => ipcRenderer.invoke('grid:svn-abandon', token),
    readSvnHistory: (id, url) => ipcRenderer.invoke('grid:svn-read', id, url),
    cancelSvnHistory: id => ipcRenderer.invoke('grid:svn-cancel', id),
    importHistoryRepository: () => ipcRenderer.invoke('grid:history-repository'),
    folders: Object.freeze({
        status: () => ipcRenderer.invoke('grid:folder-access', { action: 'status' }),
        setAsk: ask => ipcRenderer.invoke('grid:folder-access', { action: 'set-ask', ask })
    }),
    broadcastOutput: (options = {}) => ipcRenderer.invoke('grid:broadcast-output', options),
    sandboxProcess: Object.freeze({
        start: moduleId => ipcRenderer.invoke('grid:sandbox-process-start', { moduleId }),
        activate: (sessionId, code, previousState, permissions) =>
            ipcRenderer.invoke('grid:sandbox-process-activate', { sessionId, code, previousState, permissions }),
        send: (sessionId, message) => ipcRenderer.invoke('grid:sandbox-process-send', { sessionId, message }),
        stop: sessionId => ipcRenderer.invoke('grid:sandbox-process-stop', { sessionId }),
        onMessage(sessionId, callback) {
            if (typeof sessionId !== 'string' || typeof callback !== 'function') throw new Error('Invalid sandbox process listener');
            if (!sandboxProcessListeners.has(sessionId)) sandboxProcessListeners.set(sessionId, new Set());
            const listeners = sandboxProcessListeners.get(sessionId);
            listeners.add(callback);
            return () => {
                listeners.delete(callback);
                if (!listeners.size) sandboxProcessListeners.delete(sessionId);
            };
        }
    }),
    sandboxNetwork: Object.freeze({
        request: (requestId, request, networkOrigins) => ipcRenderer.invoke('grid:sandbox-network-request', { requestId, request, networkOrigins }),
        cancel: requestId => ipcRenderer.invoke('grid:sandbox-network-cancel', { requestId })
    }),
    vmc: Object.freeze({
        start: port => ipcRenderer.invoke('grid:vmc', { action: 'start', port }),
        stop: () => ipcRenderer.invoke('grid:vmc', { action: 'stop' }),
        status: () => ipcRenderer.invoke('grid:vmc', { action: 'status' }),
        onFrame(callback) {
            if (typeof callback !== 'function') return () => {};
            const handler = (_event, frame) => callback(frame);
            ipcRenderer.on('grid:vmc-frame', handler);
            return () => ipcRenderer.removeListener('grid:vmc-frame', handler);
        }
    }),
    systemPermissions: Object.freeze({
        status: () => ipcRenderer.invoke('grid:system-permissions-status'),
        open: (id) => ipcRenderer.invoke('grid:system-permissions-open', id)
    }),
    // Profile timed unlock. Main owns OS secure storage and validates the
    // calling top-level Grid window; the renderer never receives a filesystem
    // path or a general encryption primitive.
    profileReloadSession: Object.freeze({
        arm: (profileId, vaultKey) => ipcRenderer.invoke('grid:profile-reload-session', { action: 'arm', profileId, vaultKey }),
        consume: () => ipcRenderer.invoke('grid:profile-reload-session', { action: 'consume' }),
        revoke: () => ipcRenderer.invoke('grid:profile-reload-session', { action: 'revoke' })
    }),
    timedProfileUnlock: Object.freeze({
        async status(profileId) {
            return await ipcRenderer.invoke('grid:timed-profile-unlock', {
                action: 'status', profileId
            });
        },

        async configure(profileId, durationMs, vaultKey) {
            return await ipcRenderer.invoke('grid:timed-profile-unlock', {
                action: 'configure', profileId, durationMs, vaultKey
            });
        },

        async arm(profileId, vaultKey) {
            return await ipcRenderer.invoke('grid:timed-profile-unlock', {
                action: 'arm', profileId, vaultKey
            });
        },

        async consume(profileId) {
            return await ipcRenderer.invoke('grid:timed-profile-unlock', {
                action: 'consume', profileId
            });
        },

        async consumeSession(profileId) {
            return await ipcRenderer.invoke('grid:timed-profile-unlock', {
                action: 'consume-session', profileId
            });
        },

        async authorizeSwitch(profileId) {
            return await ipcRenderer.invoke('grid:timed-profile-unlock', {
                action: 'authorize-switch', profileId
            });
        },

        async revoke(profileId) {
            return await ipcRenderer.invoke('grid:timed-profile-unlock', {
                action: 'revoke', profileId
            });
        },

        async revokeSession() {
            return await ipcRenderer.invoke('grid:timed-profile-unlock', {
                action: 'revoke-session'
            });
        },

        async disable(profileId) {
            return await ipcRenderer.invoke('grid:timed-profile-unlock', {
                action: 'disable', profileId
            });
        }
    }),

    // Spawn a real desktop browser window (core.browser). The URL
    // is validated in the main process; only http(s) pages can be opened and
    // the content runs in an isolated session with no bridge of its own.
    async openBrowserWindow(url, options = {}) {
        return await ipcRenderer.invoke('grid:browser-open', {
            url,
            restore: options.restore === true
        });
    },

    async closeBrowserWindow(id) {
        return await ipcRenderer.invoke('grid:browser-close', { id });
    },

    // First-party OS window/display sharing. Electron main owns the real
    // DesktopCapturerSource and returns only a short-lived opaque selection id;
    // the MediaStream remains in this trusted renderer.
    desktopShare: Object.freeze({
        available: true,
        async capabilities(descriptor) {
            return await ipcRenderer.invoke('grid:desktop-sharing-capabilities', { descriptor });
        },

        async choose(descriptor, mode = 'all', shareComputerAudio = false) {
            return await ipcRenderer.invoke('grid:desktop-sharing-choose', {
                descriptor,
                mode,
                shareComputerAudio: shareComputerAudio === true
            });
        },

        async current(descriptor) {
            return await ipcRenderer.invoke('grid:desktop-sharing-current', {
                descriptor
            });
        },

        async cancelPicker(descriptor) {
            return await ipcRenderer.invoke('grid:desktop-sharing-cancel-picker', {
                descriptor
            });
        },

        async prepare(selectionId, descriptor) {
            return await ipcRenderer.invoke('grid:desktop-sharing-prepare', {
                selectionId,
                descriptor
            });
        },

        async release(descriptor, selectionId) {
            if (typeof selectionId !== 'string' || selectionId.length === 0) {
                throw new TypeError('Desktop sharing selection is required');
            }
            return await ipcRenderer.invoke('grid:desktop-sharing-release', {
                descriptor,
                selectionId
            });
        }
    }),

    browserPanel: Object.freeze({
        available: true,

        setCameraDragEnabled(enabled) {
            ipcRenderer.send('grid:browser-camera-drag-enabled', enabled === true);
        },

        onCameraDrag(callback) {
            if (typeof callback !== 'function') return () => {};
            panelCameraDragListeners.add(callback);
            return () => {
                panelCameraDragListeners.delete(callback);
                if (!panelCameraDragListeners.size) panelCameraDragSurfaceId = null;
            };
        },

        async bindProfile(profileId) {
            return await ipcRenderer.invoke('grid:browser-profile-bind', { profileId });
        },

        async create(options = {}) {
            const surface = await ipcRenderer.invoke('grid:browser-surface-create', {
                url: options.url || null,
                // Persistence is the default; only an explicit false (an
                // incognito tab, or a module asking for an ephemeral panel)
                // opts out. Keep this in step with the main-process default.
                persist: options.persist !== false,
                shared: options.shared === true,
                shareId: options.shared === true ? options.shareId : null,
                shareGeneration: options.shared === true ? options.shareGeneration : null
            });
            panelSurfaces.set(surface.surfaceId, {
                partition: surface.partition,
                url: surface.url || null,
                shared: surface.shared === true,
                element: null,
                host: null
            });
            // The partition attribute is this surface's identity and never
            // leaves the preload; the module only ever holds the opaque id.
            return {
                surfaceId: surface.surfaceId,
                url: surface.url || null,
                persist: surface.persist === true,
                shared: surface.shared === true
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
            // Main owns the first real navigation after installing the browser identity.
            view.setAttribute('src', 'about:blank');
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
            // Tab out of the last link on a page used to land in the NEXT
            // panel's guest. A <webview> is an out-of-process iframe and
            // sequential focus navigation flattens across that boundary into the
            // embedder's order — which contains every other panel's guest.
            root.replaceChildren(makeFocusSentinel(), view, makeFocusSentinel());
            containGuestFocus(root, host, view);
            surface.element = view;
            surface.host = host;
            return { mounted: true };
        },

        async command(surfaceId, action, payload = {}) {
            return await ipcRenderer.invoke('grid:browser-surface-command', {
                surfaceId, action, ...payload
            });
        },

        // Arms one exact shared guest for the immediately following
        // getDisplayMedia() call. The capture stream itself stays in the main
        // renderer and never crosses contextBridge.
        async prepareCapture(surfaceId, shareId, shareGeneration) {
            return await ipcRenderer.invoke('grid:browser-surface-capture-prepare', {
                surfaceId, shareId, shareGeneration
            });
        },

        async dispatchSharedInput(surfaceId, shareId, shareGeneration, envelope) {
            return await ipcRenderer.invoke('grid:browser-surface-shared-input', {
                surfaceId, shareId, shareGeneration, envelope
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
            panelOpenTabListeners.delete(surfaceId);
            panelPageActivatedListeners.delete(surfaceId);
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

        onOpenTab(surfaceId, callback) {
            if (typeof callback !== 'function') return () => {};
            let listeners = panelOpenTabListeners.get(surfaceId);
            if (!listeners) {
                listeners = new Set();
                panelOpenTabListeners.set(surfaceId, listeners);
            }
            listeners.add(callback);
            return () => { listeners.delete(callback); };
        },

        onPageActivated(surfaceId, callback) {
            if (typeof callback !== 'function') return () => {};
            let listeners = panelPageActivatedListeners.get(surfaceId);
            if (!listeners) {
                listeners = new Set();
                panelPageActivatedListeners.set(surfaceId, listeners);
            }
            listeners.add(callback);
            return () => { listeners.delete(callback); };
        },

        async count() {
            return await ipcRenderer.invoke('grid:browser-surface-count');
        },

        // Empty both panel jars — the shared signed-in session and the
        // incognito one. Main clears the sessions and reloads every affected
        // guest itself; this only carries the ask.
        async clearData() {
            return await ipcRenderer.invoke('grid:browser-clear-data');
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

    // Relaunch the desktop app, used by core.update after a self-update
    // touched server/electron code the running process cannot pick up. Main
    // revalidates the sender; nothing about the relaunch is parameterized.
    async relaunchApp() {
        return await ipcRenderer.invoke('grid:relaunch');
    },

    // Packaged-build updates (core.update's release channel). A closed verb
    // set; main owns download/install authority and revalidates the sender.
    releaseUpdates: Object.freeze({
        async state() {
            return await ipcRenderer.invoke('grid:release-update', { action: 'state' });
        },
        async check() {
            return await ipcRenderer.invoke('grid:release-update', { action: 'check' });
        },
        async download() {
            return await ipcRenderer.invoke('grid:release-update', { action: 'download' });
        },
        async install() {
            return await ipcRenderer.invoke('grid:release-update', { action: 'install' });
        },
        onState(callback) {
            if (typeof callback !== 'function') return () => {};
            const handler = (_event, state) => {
                try { callback(state); } catch { /* listener's problem */ }
            };
            ipcRenderer.on('grid:release-update-state', handler);
            return () => ipcRenderer.removeListener('grid:release-update-state', handler);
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

    async startKnownLocationMissingFileSearch(targets) {
        if (Array.isArray(targets) && targets.length > 10_000) {
            throw new Error('Too many missing files were supplied');
        }
        const pathFreeTargets = Array.isArray(targets)
            ? targets.map((target) => ({ hash: target?.hash, size: target?.size }))
            : targets;
        return await ipcRenderer.invoke('grid:start-known-location-missing-file-search', {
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
