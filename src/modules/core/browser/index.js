// core.browser — web browsing as a first-class Grid capability.
//
// `browse <url>` opens a managed 2D Grid window that can be placed into the 3D
// world. In the desktop app that window hosts a real browsing session (a
// <webview> guest governed entirely by the Electron main process); everywhere
// else it falls back to a sandboxed iframe. `browse window <url>` instead spawns
// a real desktop browser window with its own toolbar and its own cookie jar.
//
// This began life as an installable external module (`ext.web-browser`, served
// from public/modules/web-browser.js). It is core now because browsing is not an
// optional add-on: the panel's whole security model lives in the Electron main
// process — the attach veto, the surface registry, the URL policy, the session
// hardening — and shipping the renderer half as third-party-installable code
// implied a choice users never actually had. Two consequences are load-bearing
// and preserved below: the legacy window kind is still registered so panels
// placed by the old module keep rebuilding, and a leftover `ext.web-browser`
// install record is retired at load so the two cannot both claim the same
// window kind and console command.

export const CORE_BROWSER_WINDOW_KIND = 'core.browser:browser';
// The kind the external module registered. Placed panels store their kind — for
// a private placement in owner-local storage, otherwise on the replicated
// anchor — so dropping this would turn every already-placed browser panel into
// a dead placeholder. Registered as an alias, never produced for new windows.
export const LEGACY_WEB_BROWSER_WINDOW_KIND = 'ext.web-browser:browser';
// Retained as the historical export name so existing imports keep working.
export const WEB_BROWSER_WINDOW_KIND = CORE_BROWSER_WINDOW_KIND;
export const LEGACY_MODULE_ID = 'ext.web-browser';
// Both ids, because a panel placed by the old module still carries the legacy one
// and the B key should act on it like any other.
export const BROWSER_WINDOW_KINDS = new Set([
    CORE_BROWSER_WINDOW_KIND,
    LEGACY_WEB_BROWSER_WINDOW_KIND
]);
export const DEFAULT_START_URL = 'https://duckduckgo.com/';

// Mirrors electron/browser-urls.js sanitizeBrowserUrl. The Electron main
// process re-validates authoritatively either way; this copy exists because the
// renderer must decide which surface to offer before it asks main for anything,
// and main's copy is not importable from renderer code.
export function normalizeWebUrl(input) {
    if (typeof input !== 'string') return null;
    const trimmed = input.trim();
    if (!trimmed || trimmed.length > 2048) return null;
    let candidate = trimmed;
    if (!/^https?:\/\//i.test(candidate)) {
        if (/^[a-z][a-z0-9+.-]*:/i.test(candidate) && !/^[^:/?#\s]+:\d/.test(candidate)) {
            return null;
        }
        if (/\s/.test(candidate)) return null;
        candidate = `https://${candidate}`;
    }
    try {
        const url = new URL(candidate);
        if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
        if (!url.hostname) return null;
        return url.toString();
    } catch {
        return null;
    }
}

export function hasDesktopBrowserBridge(target = globalThis) {
    return typeof target?.gridDesktop?.openBrowserWindow === 'function';
}

// Does this address name the local machine? A browser panel refuses those —
// its session cancels every loopback request — while a desktop browser window
// opens them, which is how `browse window localhost:5173` reaches a dev
// server. Like normalizeWebUrl above this mirrors logic the Electron main
// process owns authoritatively (isLoopbackHostname in electron/browser-urls.js);
// here it only decides which surface to offer, never whether to allow.
export function isLoopbackWebUrl(input) {
    const url = normalizeWebUrl(input);
    if (!url) return false;
    let hostname;
    try {
        hostname = new URL(url).hostname.toLowerCase();
    } catch {
        return false;
    }
    if (hostname === 'localhost' || hostname.endsWith('.localhost')) return true;
    if (hostname === '[::1]' || hostname === '[::]') return true;
    const octets = hostname.split('.');
    if (octets.length === 4 && octets.every((part) => /^\d{1,3}$/.test(part))) {
        const first = Number(octets[0]);
        return first === 127 || hostname === '0.0.0.0';
    }
    return false;
}

// The in-Grid panel can host a real browsing session only in the desktop app.
// In a plain browser there is no such thing, and the sandboxed iframe below
// stays exactly as it was.
export function hasPanelBrowserBridge(target = globalThis) {
    return typeof target?.gridDesktop?.browserPanel?.mount === 'function';
}

let nextHostId = 1;

// Zoom levels are exponents of 1.2, matching Chromium: level 0 is 100%. The
// bounds are the ends of the preset range Chromium's own UI offers, 25% to 500%,
// derived rather than written as rounded decimals so the ends land exactly on
// those percentages.
const ZOOM_BASE = 1.2;
const zoomLevelForScale = (scale) => Math.log(scale) / Math.log(ZOOM_BASE);
export const PANEL_MIN_ZOOM_LEVEL = zoomLevelForScale(0.25);
export const PANEL_MAX_ZOOM_LEVEL = zoomLevelForScale(5);
export const PANEL_ZOOM_STEP = 0.5;
// Versioned and profile-scoped, like WindowManager's private placements. Keyed by
// HOST alone — no scheme, no port — which is how Chromium keys its own per-origin
// zoom map, so Grid and Chromium never disagree within a session.
export const PANEL_ZOOM_KEY = 'core.browser:zoomByHost:v1';
// User-driven growth in localStorage, so it is bounded. Oldest-written entries go
// first; a zoom nobody has touched in 200 sites is not worth keeping.
const MAX_REMEMBERED_ZOOM_HOSTS = 200;

export function clampPanelZoom(level) {
    const numeric = Number(level);
    if (!Number.isFinite(numeric)) return 0;
    return Math.min(PANEL_MAX_ZOOM_LEVEL, Math.max(PANEL_MIN_ZOOM_LEVEL, numeric));
}

export function formatZoomPercent(level) {
    return Math.round(ZOOM_BASE ** clampPanelZoom(level) * 100);
}

// The panel's state carries origin + pathname only, and '' for anything that is
// not http(s) — so this is deliberately tolerant of both.
export function hostOfPanelUrl(url) {
    if (typeof url !== 'string' || url === '') return null;
    try {
        const { hostname } = new URL(url);
        return hostname || null;
    } catch {
        return null;
    }
}

// Resolved live per call, never cached: core.storage may hot-swap underneath us,
// and a panel outlives any single instance of it.
function zoomStore(grid = globalThis.grid) {
    return grid?.modules?.get?.('core.storage')?.api || null;
}

export function readHostZoom(host, grid = globalThis.grid) {
    if (!host) return null;
    const stored = zoomStore(grid)?.get?.(PANEL_ZOOM_KEY, {});
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return null;
    const level = Number(stored[host]);
    return Number.isFinite(level) ? clampPanelZoom(level) : null;
}

export function rememberHostZoom(host, level, grid = globalThis.grid) {
    const storage = zoomStore(grid);
    if (!host || !storage?.get || !storage?.set) return false;
    const stored = storage.get(PANEL_ZOOM_KEY, {});
    const map = stored && typeof stored === 'object' && !Array.isArray(stored) ? { ...stored } : {};
    const clamped = clampPanelZoom(level);
    // 100% is the default, so store nothing rather than one entry per site the
    // user ever visited and left alone.
    if (clamped === 0) {
        if (!Object.hasOwn(map, host)) return false;
        delete map[host];
    } else {
        // Re-insert so insertion order tracks recency for the eviction below.
        delete map[host];
        map[host] = clamped;
    }
    const hosts = Object.keys(map);
    for (const stale of hosts.slice(0, Math.max(0, hosts.length - MAX_REMEMBERED_ZOOM_HOSTS))) {
        delete map[stale];
    }
    return storage.set(PANEL_ZOOM_KEY, map) !== false;
}

function navButton(doc, label, title) {
    const button = doc.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.title = title;
    button.setAttribute('aria-label', title);
    button.style.cssText = 'flex:none;width:26px;padding:5px 0;border:1px solid #2a3138;' +
        'border-radius:6px;background:#1f252d;color:#cfd8e3;cursor:pointer;line-height:1;';
    return button;
}

// Panel body backed by a real browser guest. The guest element itself is built
// by the Electron preload inside a closed shadow root on this host div, so
// nothing here — and nothing else in the renderer — ever holds a reference to
// it. This function only produces the box it will live in, plus chrome driven
// entirely by main-process state.
export function buildBrowserGuestContent(params = {}, doc = globalThis.document, bridge = globalThis.gridDesktop) {
    const { container, bar, address, go } = buildPanelShell(doc);

    const host = doc.createElement('div');
    const hostId = `grid-browser-${nextHostId++}`;
    host.setAttribute('data-grid-browser-host', hostId);
    // Wheel over a guest never reaches this document at all, so this opt-out
    // only matters for the host's own non-guest area — but it belongs here,
    // because with a closed shadow root elementFromPoint resolves to the host.
    host.setAttribute('data-grid-window-wheel-control', 'true');
    host.style.cssText = 'flex:1;min-height:0;background:#fff;';
    const back = navButton(doc, '‹', 'Back');
    const forward = navButton(doc, '›', 'Forward');
    const reload = navButton(doc, '⟳', 'Reload');
    bar.prepend(back, forward, reload);
    back.disabled = true;
    forward.disabled = true;

    const zoomOut = navButton(doc, '−', 'Zoom out');
    const zoomLabel = doc.createElement('button');
    zoomLabel.type = 'button';
    zoomLabel.textContent = '100%';
    zoomLabel.title = 'Reset zoom';
    zoomLabel.setAttribute('aria-label', zoomLabel.title);
    zoomLabel.style.cssText = 'flex:none;min-width:42px;padding:5px 4px;border:1px solid #2a3138;' +
        'border-radius:6px;background:#1f252d;color:#cfd8e3;cursor:pointer;line-height:1;' +
        'font-size:11px;font-variant-numeric:tabular-nums;';
    const zoomIn = navButton(doc, '+', 'Zoom in');
    const popOut = navButton(doc, '⇱', 'Open in a desktop browser window');
    const staySignedIn = navButton(doc, '🔒', 'Stay signed in on this panel');
    bar.append(zoomOut, zoomLabel, zoomIn, staySignedIn, popOut);

    const status = doc.createElement('div');
    status.style.cssText = 'flex:none;padding:0 8px 6px;background:#181d24;color:#f88;' +
        'font-size:11px;display:none;';

    container.appendChild(bar);
    container.appendChild(status);
    container.appendChild(host);

    let surfaceId = null;
    let loading = false;
    const send = (action, payload) => {
        if (!surfaceId) return;
        bridge.browserPanel.command(surfaceId, action, payload).catch(() => {
            // Main reports the failure through the state channel.
        });
    };
    const navigate = (value) => {
        const url = normalizeWebUrl(value);
        if (url) send('navigate', { url });
    };
    wirePanelBar(address, go, navigate);
    back.addEventListener('click', () => send('back'));
    forward.addEventListener('click', () => send('forward'));
    reload.addEventListener('click', () => send(loading ? 'stop' : 'reload'));

    // Per-host zoom. `zoomLevel` is always what main last reported, so the
    // buttons step from the guest's real level rather than from a local guess
    // that could drift after a ctrl+wheel or a stored level being applied.
    let zoomLevel = 0;
    let zoomHost = null;
    const setZoom = (level) => {
        const next = clampPanelZoom(level);
        send('set-zoom', { level: next });
        // Optimistic, so repeated clicks compound instead of all stepping from
        // the same stale level while the state push is in flight.
        zoomLevel = next;
        syncZoomChrome();
        if (zoomHost) rememberHostZoom(zoomHost, next);
    };
    const syncZoomChrome = () => {
        zoomLabel.textContent = `${formatZoomPercent(zoomLevel)}%`;
        zoomOut.disabled = zoomLevel <= PANEL_MIN_ZOOM_LEVEL;
        zoomIn.disabled = zoomLevel >= PANEL_MAX_ZOOM_LEVEL;
    };
    syncZoomChrome();
    zoomOut.addEventListener('click', () => setZoom(zoomLevel - PANEL_ZOOM_STEP));
    zoomIn.addEventListener('click', () => setZoom(zoomLevel + PANEL_ZOOM_STEP));
    zoomLabel.addEventListener('click', () => setZoom(0));
    popOut.addEventListener('click', async () => {
        if (!surfaceId) return;
        popOut.disabled = true;
        try {
            await bridge.browserPanel.command(surfaceId, 'pop-out');
        } catch {
            popOut.disabled = false;
            return;
        }
        // The surface is gone, so this panel has nothing left to show. Close
        // the window when we own its handle; otherwise say what happened
        // rather than leaving an empty white box.
        //
        // Main released its record as part of the pop-out, so tell the bridge
        // to drop its side too. Clearing _gridBrowserSurface below stops the
        // window's disposal path from ever reaching destroy(), and without
        // this the detached guest element and its host would be retained for
        // the life of the renderer.
        bridge.browserPanel.forget?.(surfaceId);
        surfaceId = null;
        container._gridBrowserSurface = null;
        if (typeof container._gridWindowHandle?.close === 'function') {
            container._gridWindowHandle.close();
            return;
        }
        bar.remove();
        status.remove();
        host.replaceChildren();
        host.style.cssText = 'flex:1;min-height:0;display:flex;align-items:center;' +
            'justify-content:center;background:#11151b;color:#8b97a6;font-size:12px;' +
            'text-align:center;padding:16px;';
        // Say it plainly: the cookie jars are separate on purpose, so a signed-in
        // page will not arrive signed in.
        host.textContent = 'Opened in a desktop browser window. ' +
            'That window has its own separate sign-in.';
    });

    let unsubscribe = null;
    const subscribe = (id) => {
        unsubscribe?.();
        unsubscribe = bridge.browserPanel.onState(id, (state) => {
            if (!state) return;
            // Every value here is computed in the main process from the live
            // guest. The address in particular must never echo what was typed:
            // a panel shares a window — and when placed, a compositing surface
            // — with Grid's own chrome, so a stale address left on screen is a
            // spoofing surface.
            if (state.url && doc.activeElement !== address) address.value = state.url;
            back.disabled = !state.canGoBack;
            forward.disabled = !state.canGoForward;
            loading = !!state.loading;
            reload.textContent = loading ? '✕' : '⟳';
            reload.title = loading ? 'Stop' : 'Reload';
            // A fullscreen page covers this whole window, including the bar
            // these controls live in, so the only useful thing the chrome can
            // do is name the way out — and it has to be readable the moment
            // the page leaves fullscreen again.
            status.textContent = state.error
                || (state.fullscreen ? 'Full screen — press Escape to leave' : '');
            status.style.color = state.error ? '#f88' : '#8b97a6';
            status.style.display = (state.error || state.fullscreen) ? 'block' : 'none';

            if (Number.isFinite(state.zoom)) zoomLevel = state.zoom;
            // Apply a stored level only when the HOST changes, never on every
            // push. State arrives often — each did-navigate-in-page, each
            // loading toggle, each find result — and re-applying on all of them
            // would fight a level the user is in the middle of adjusting.
            const nextHost = hostOfPanelUrl(state.url);
            if (nextHost && nextHost !== zoomHost) {
                zoomHost = nextHost;
                const stored = readHostZoom(nextHost);
                if (stored !== null && stored !== zoomLevel) {
                    zoomLevel = stored;
                    send('set-zoom', { level: stored });
                }
            }
            syncZoomChrome();
        });
    };

    let persist = params.persist === true;
    const syncPersistChrome = () => {
        staySignedIn.style.color = persist ? '#a78bfa' : '#cfd8e3';
        staySignedIn.title = persist
            ? 'Staying signed in on this panel — click to forget on exit'
            : 'Stay signed in on this panel';
        staySignedIn.setAttribute('aria-label', staySignedIn.title);
        staySignedIn.setAttribute('aria-pressed', String(persist));
    };
    syncPersistChrome();

    // A surface's session is fixed when its guest attaches, so changing this
    // means a new surface. The page reloads, which is the same cost placement
    // already has, and the address is carried across.
    staySignedIn.addEventListener('click', async () => {
        staySignedIn.disabled = true;
        const current = address.value;
        const previous = surfaceId;
        surfaceId = null;
        persist = !persist;
        syncPersistChrome();
        try {
            if (previous) await bridge.browserPanel.destroy(previous);
            const next = await bridge.browserPanel.create({ url: current || null, persist });
            surfaceId = next.surfaceId;
            subscribe(next.surfaceId);
            await bridge.browserPanel.mount(next.surfaceId, hostId);
            container._gridBrowserSurface = Promise.resolve(next);
        } catch {
            persist = !persist;
            syncPersistChrome();
        }
        staySignedIn.disabled = false;
    });

    const ready = bridge.browserPanel.create({ url: normalizeWebUrl(params.url) || null, persist })
        .then(async (surface) => {
            surfaceId = surface.surfaceId;
            if (surface.url) address.value = surface.url;
            subscribe(surface.surfaceId);
            await bridge.browserPanel.mount(surface.surfaceId, hostId);
            return surface;
        });
    // For the module's own teardown. The id is opaque and grants nothing
    // without passing main's owner and generation checks.
    container._gridBrowserSurface = ready;
    return container;
}

function buildPanelShell(doc) {
    const container = doc.createElement('div');
    container.style.cssText = 'display:flex;flex-direction:column;width:100%;height:100%;min-height:0;';

    const bar = doc.createElement('div');
    bar.style.cssText = 'display:flex;flex:none;gap:6px;padding:6px;background:#181d24;';

    const address = doc.createElement('input');
    address.type = 'text';
    address.spellcheck = false;
    address.placeholder = 'Enter a web address';
    address.style.cssText = 'flex:1;min-width:0;padding:5px 10px;border:1px solid #2a3138;' +
        'border-radius:12px;background:#0d1116;color:#e8eef5;font-size:12px;outline:none;';

    const go = doc.createElement('button');
    go.textContent = 'Go';
    go.style.cssText = 'flex:none;padding:5px 12px;border:1px solid #2a3138;border-radius:6px;' +
        'background:#1f252d;color:#cfd8e3;cursor:pointer;';

    bar.appendChild(address);
    bar.appendChild(go);
    return { container, bar, address, go };
}

function wirePanelBar(address, go, navigate) {
    go.addEventListener('click', () => navigate(address.value));
    address.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') navigate(address.value);
    });
}

// Managed-window fallback content: URL bar + sandboxed iframe. Same iframe
// posture as the Media Screen web surface — credentialless, no referrer,
// scripts allowed but no ambient cookies/storage. Sites that send
// X-Frame-Options/frame-ancestors will refuse to render here; the Electron
// browser window has no such limitation.
export function buildBrowserPanelContent(params = {}, doc = globalThis.document) {
    // In the desktop app the panel gets a real browsing session, which renders
    // the frame-refusing sites the iframe below cannot. Everywhere else the
    // iframe stays exactly as it was.
    if (hasPanelBrowserBridge()) {
        try {
            return buildBrowserGuestContent(params, doc);
        } catch {
            // Over the surface cap, or the bridge failed. An iframe that shows
            // some sites beats an empty panel.
        }
    }

    const { container, bar, address, go } = buildPanelShell(doc);

    const frameHost = doc.createElement('div');
    frameHost.style.cssText = 'flex:1;min-height:0;background:#fff;';

    const iframe = doc.createElement('iframe');
    iframe.title = 'Web Browser';
    iframe.referrerPolicy = 'no-referrer';
    iframe.setAttribute('sandbox', 'allow-scripts allow-forms');
    iframe.setAttribute('credentialless', '');
    iframe.style.cssText = 'display:block;width:100%;height:100%;border:0;';
    frameHost.appendChild(iframe);

    const navigate = (value) => {
        const url = normalizeWebUrl(value);
        if (!url) return;
        address.value = url;
        iframe.src = url;
    };
    wirePanelBar(address, go, navigate);

    container.appendChild(bar);
    container.appendChild(frameHost);

    // No (valid) start URL leaves the panel on its empty address bar. Search
    // engines and most big sites refuse cross-origin framing, so there is no
    // remote start page that could reliably render here.
    const startUrl = normalizeWebUrl(params.url);
    if (startUrl) navigate(startUrl);
    return container;
}

// Release the guest behind a panel body, if it has one. Safe to call for the
// iframe path and safe to call twice.
export async function releaseBrowserGuest(content, bridge = globalThis.gridDesktop) {
    const pending = content?._gridBrowserSurface;
    if (!pending || !bridge?.browserPanel?.destroy) return null;
    content._gridBrowserSurface = null;
    try {
        const surface = await pending;
        if (!surface?.surfaceId) return null;
        await bridge.browserPanel.destroy(surface.surfaceId);
        return surface.surfaceId;
    } catch {
        // The surface may already be gone with its renderer generation.
        return null;
    }
}

// Send a command to the guest behind a panel body, once its surface exists.
// A no-op for the iframe path.
export async function commandBrowserGuest(content, action, payload = {}, bridge = globalThis.gridDesktop) {
    const pending = content?._gridBrowserSurface;
    if (!pending || !bridge?.browserPanel?.command) return null;
    try {
        const surface = await pending;
        if (!surface?.surfaceId) return null;
        return await bridge.browserPanel.command(surface.surfaceId, action, payload);
    } catch {
        // The surface may have gone with its window or renderer generation.
        return null;
    }
}

export default {
    // Shared window options for both producers: the `browse` command and the
    // kind builder that rebuilds a placed panel after a reload.
    _windowOptions(content) {
        this.panelContents.add(content);
        return {
            title: 'Web Browser',
            content,
            width: 720,
            height: 540,
            resizable: true,
            // Placing a window publicly serializes its `params` onto a
            // replicated, persisted anchor — for this kind that is the address
            // being browsed. A private placement keeps kind and params in
            // owner-local storage and gives peers a generic anchor.
            privatePlacement: true,
            // Closing the window must release the guest; it is a main-process
            // resource that the window's DOM teardown alone does not account
            // for in the surface registry.
            onDispose: () => {
                this.panelContents.delete(content);
                void releaseBrowserGuest(content);
            },
            // Hiding a window only stops it being drawn. A browsed page keeps
            // running, and anything it is playing keeps playing — so a
            // minimized panel, or one on a layer the user has switched away
            // from, would keep making noise from nowhere.
            onVisibilityChange: (visible) => {
                void commandBrowserGuest(content, 'set-visible', { visible });
            }
        };
    },

    // B, matching every other Grid window toggle. Toggles the DESKTOP panel only;
    // copies placed into the world stay, exactly as I does for the Inventory.
    //
    // A second press closes the panel, which discards that browsing session — the
    // uniform behaviour of Grid's toggles is worth more than special-casing this
    // one, and `browse <url>` still opens additional panels for anyone who wants
    // several. The topmost panel is chosen rather than an arbitrary match, so with
    // more than one open the key acts on the one the user is looking at.
    toggle() {
        const windowManager = this.grid?.modules?.get?.('core.ui')?.windowManager;
        if (!windowManager) return false;
        const desktopPanels = [...windowManager.windows].filter(
            (win) => BROWSER_WINDOW_KINDS.has(win.kind) && !win.entityId);
        const topmost = desktopPanels.reduce((best, win) => {
            const depth = Number.parseInt(win.el?.style?.zIndex || '0', 10) || 0;
            const bestDepth = Number.parseInt(best?.el?.style?.zIndex || '0', 10) || 0;
            return !best || depth >= bestDepth ? win : best;
        }, null);
        if (topmost) {
            // Minimized counts as "not on screen", so bring it back rather than
            // closing something the user cannot currently see.
            if (topmost.minimized) topmost.activate();
            else topmost.close();
            return true;
        }
        this.api?.open?.(null, { mode: 'panel' }).catch(() => {
            // Over the panel cap, or core.ui is mid-reload.
        });
        return true;
    },

    // One-time migration off the installable `ext.web-browser`. Uses the public
    // uninstall path so the disable flag is pruned too, and stays quiet when
    // there is nothing to migrate (the overwhelmingly common case).
    async _retireLegacyModule(grid) {
        try {
            const installed = grid.modules.getInstalled?.() || [];
            if (!installed.some((entry) => entry?.id === LEGACY_MODULE_ID)) return false;
            await grid.modules.uninstall(LEGACY_MODULE_ID);
            console.log(
                `[Browser] Removed the installed '${LEGACY_MODULE_ID}' module; ` +
                'web browsing is built in now. Panels it placed keep working.'
            );
            grid.modules.get('core.ui')?.api?.showNotification?.(
                'Web browsing is built in now — the installed Web Browser module was removed', 6000
            );
            return true;
        } catch (error) {
            // A stale record left behind only costs one skipped load and a
            // console error at the next boot; browsing still works.
            console.warn(`[Browser] Could not retire '${LEGACY_MODULE_ID}':`, error);
            return false;
        }
    },

    async onLoad(grid, ctx) {
        this.grid = grid;
        // Electron browser window ids we spawned. Carried across a module
        // hot reload (the windows themselves live in the main process and
        // survive it); closed on a real unload.
        this.desktopWindowIds = new Set(ctx.previousState?.desktopWindowIds || []);
        // Panel bodies that own a browser guest. Unlike the desktop windows
        // above these do NOT survive our reload: a guest belongs to its DOM
        // node, and core.ui destroys the window element while disposing our
        // registrations. So there is nothing to carry — only to release.
        this.panelContents = new Set();

        const ui = grid.modules.get('core.ui')?.api;

        // Window kind for the fallback panel so placed/persisted browser
        // windows rebuild after reloads. Builders must return fresh DOM.
        //
        // The owner gate is a boundary, not a nicety. Adoption reads `kind`
        // and `params` straight off a public anchor entity, and anchors
        // replicate between peers and persist into saved spaces — so without
        // this check, any peer (or any downloaded world) could make every
        // client that has this module installed build a browser panel at an
        // address of the sender's choosing. Resolve core.users live; it may
        // hot-swap underneath us.
        const buildPanel = (params = {}, context) => {
            const me = grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey;
            // Fail closed: no identity means no adoption of a foreign anchor.
            if (context?.entity && (!me || context.entity.data?.owner !== me)) return null;
            return this._windowOptions(buildBrowserPanelContent(params));
        };
        // Both kinds resolve to the same builder. The legacy id is what panels
        // placed by the external module recorded, and a kind that no longer
        // resolves leaves a dead placeholder rather than failing loudly.
        for (const kind of [CORE_BROWSER_WINDOW_KIND, LEGACY_WEB_BROWSER_WINDOW_KIND]) {
            ctx.use(ui?.registerWindowKind?.(kind, buildPanel));
        }

        // B opens the browser, alongside M/O/I/C/F/P/N/H. `bind` records a default
        // that defers to a saved custom layout, so a user who rebound B keeps
        // their choice. core.input's emitter is not context tracked (hot-reload
        // rule 2), so the handler reference is kept and removed with off().
        const input = grid.modules.get('core.input')?.api;
        if (input?.bind && input?.on) {
            input.bind('KeyB', 'toggleBrowser');
            this._toggleHandler = () => this.toggle();
            input.on('toggleBrowser', this._toggleHandler);
            ctx.use(() => {
                // Resolved live: core.input may have hot-swapped since load.
                const live = this.grid?.modules?.get?.('core.input')?.api;
                if (this._toggleHandler) live?.off?.('toggleBrowser', this._toggleHandler);
                this._toggleHandler = null;
            });
        }

        // Retire the external module this one replaces. Both would register the
        // same window kind and the same `browse` command, and the registries
        // refuse a second owner rather than silently letting one win — so this
        // is required for correctness, not tidiness. Core modules load before
        // loadInstalled() reads the install list, so pruning the record here
        // keeps it from ever being evaluated. Deliberately not awaited into the
        // load path: a storage failure must not stop browsing from working.
        void this._retireLegacyModule(grid);

        ctx.use(ui?.registerHelpPage?.({
            id: `${grid.moduleId}:manual`,
            icon: '🌐',
            title: 'Web Browser',
            blurb: 'Browse the web in a placeable Grid panel or a desktop browser window.',
            section: 'Create & Organize',
            order: 170,
            keywords: ['browser', 'web', 'internet', 'url', 'browse', 'full screen'],
            related: ['console', 'windows'],
            html: `
                <p>Press <strong>B</strong> to open a browser panel, or run
                <code>browse &lt;url&gt;</code> in the Console to go straight to a
                page. Only <code>http(s)</code> addresses are accepted; a bare host
                like <code>example.com</code> is opened over https. B toggles the
                panel on your desktop — panels you have placed into the world stay
                where they are.</p>
                <p>The page opens inside Grid: a managed window that can be placed
                into the 3D world like any other Grid window. Running
                <code>browse</code> with no address opens the panel on its empty
                address bar.</p>
                <p>In the desktop app the panel hosts a real browsing session, so
                sites that refuse to be embedded in a frame still render, and you
                can sign in. Placing the panel in the world or bringing it back
                reloads the page — the panel keeps its own back/forward history
                across that. In a plain browser the panel falls back to a
                sandboxed frame, and frame-refusing sites stay blank there.</p>
                <p>A panel's session is forgotten when Grid exits. Click the
                padlock to keep it signed in instead; that switches the panel to a
                persistent session, which reloads the page.</p>
                <p>Full screen works inside the panel: it fills the Grid window
                rather than taking over the whole display, and Escape leaves it.
                While a window has a browser panel in it, that window cannot
                itself be put into full screen — maximizing still works.</p>
                <p>Zoom with the −/+ controls or Ctrl/Cmd and the scroll wheel,
                and click the percentage to go back to 100%. A site's zoom is
                remembered per site, for this profile, and applies the next time
                you open it.</p>
                <p>While a panel has focus its page receives your typing, so Grid's
                single-key shortcuts belong to the page. Grid's window shortcuts
                are still reachable as Ctrl/Cmd+Shift with the same key — so
                Ctrl/Cmd+Shift and the backquote key opens the Console. Escape
                hands the keyboard back to Grid.</p>
                <p>Right-click a page for back/forward/reload, the usual
                copy/paste items, and actions for whatever is under the
                pointer.</p>
                <p>Addresses on this machine — <code>localhost</code>,
                <code>127.0.0.1</code> and the like — open in a desktop browser
                window instead of a panel. A panel browses in a session that is
                deliberately cut off from the local machine, so your dev server
                would not load in one.</p>
                <p>In the desktop app, <code>browse window &lt;url&gt;</code>
                instead spawns a real browser window with back/forward/reload
                controls and an isolated cookie session, separate both from Grid
                and from the panel's. It renders frame-refusing sites too, and
                links that open new tabs spawn additional browser windows. A page
                can be handed either way between the two surfaces, but the cookie
                jars are deliberately never shared, so it arrives signed out.</p>
            `
        }, { owner: grid.moduleId }));

        // A pop-out window handing its page back to a placeable panel.
        // Registered through ctx.use so a module reload does not leave two
        // listeners opening two panels for one click.
        if (typeof globalThis.gridDesktop?.browserPanel?.onPopIn === 'function') {
            ctx.use(globalThis.gridDesktop.browserPanel.onPopIn((url) => {
                if (!normalizeWebUrl(url)) return;
                this.api.open(url, { mode: 'panel' }).catch(() => {
                    // Over the panel cap, or core.ui is mid-reload.
                });
            }));
        }

        const consoleApi = grid.modules.get('core.console')?.api;
        consoleApi?.registerCommand?.('browse', async (args = []) => {
            const rest = [...args];
            let mode = 'auto';
            const first = (rest[0] || '').toLowerCase();
            if (first === 'panel' || first === 'window') {
                mode = first;
                rest.shift();
            }
            const requested = rest.join(' ').trim();
            if (requested && !normalizeWebUrl(requested)) {
                consoleApi.log(`Not a web address: ${requested}`, '#f66');
                return;
            }
            try {
                const opened = await this.api.open(requested || null, { mode });
                consoleApi.log(
                    opened.redirectedFromPanel
                        ? `Opened a browser window for ${opened.url} — local addresses cannot open in a panel`
                        : opened.desktop
                            ? `Opened browser window for ${opened.url}`
                            : opened.url
                                ? `Opened browser panel for ${opened.url}`
                                : 'Opened an empty browser panel',
                    '#0f8'
                );
            } catch (error) {
                consoleApi.log(
                    `Could not open ${requested || 'a browser window'}: ${error?.message || error}`,
                    '#f66'
                );
            }
        }, 'browse [window] <url> — open a page in a 2D Grid window, or a desktop browser window', { owner: grid.moduleId });

        // Public surface for other modules: open(url, { mode }) resolves to
        // { desktop, url, id? }. mode 'auto' (default) opens a managed 2D
        // Grid window, falling back to a desktop browser window only when
        // core.ui cannot build one; 'panel' requires the Grid window and
        // 'window' requires the Electron desktop bridge. Resolve core.ui
        // live per call — it may hot-swap underneath us.
        const self = this;
        this.api = {
            async open(rawUrl, { mode = 'auto' } = {}) {
                // No URL is allowed: a panel opens on its empty address bar,
                // a desktop window on the default start page.
                const requested = typeof rawUrl === 'string' && rawUrl.trim() !== '';
                const url = requested ? normalizeWebUrl(rawUrl) : null;
                if (requested && !url) throw new Error('Only http(s) web addresses can be opened');
                const openDesktopWindow = async () => {
                    const target = url || DEFAULT_START_URL;
                    const opened = await globalThis.gridDesktop.openBrowserWindow(target);
                    if (opened?.id != null) self.desktopWindowIds.add(opened.id);
                    return { desktop: true, url: opened?.url || target, id: opened?.id };
                };
                if (mode === 'window') {
                    if (!hasDesktopBrowserBridge()) {
                        throw new Error('Desktop browser windows need the Grid desktop app');
                    }
                    return openDesktopWindow();
                }
                // A panel backed by a real browsing session cannot open the
                // local machine: its partition cancels every loopback request,
                // so a local address would produce a blank panel. A desktop
                // browser window can, and is where a dev server belongs. This
                // only applies with the panel bridge — the plain-browser iframe
                // has no such restriction and keeps loading localhost fine.
                if (url && hasPanelBrowserBridge() && isLoopbackWebUrl(url)) {
                    if (mode === 'panel') {
                        throw new Error(
                            'Local addresses open in a desktop browser window: try browse window ' + url
                        );
                    }
                    return { ...await openDesktopWindow(), redirectedFromPanel: true };
                }
                const uiApi = self.grid.modules.get('core.ui')?.api;
                if (typeof uiApi?.createWindow !== 'function') {
                    if (mode === 'auto' && hasDesktopBrowserBridge()) return openDesktopWindow();
                    throw new Error('Grid windows are unavailable (core.ui is not ready)');
                }
                const params = url ? { url } : {};
                const content = buildBrowserPanelContent(params);
                const handle = uiApi.createWindow({
                    kind: WEB_BROWSER_WINDOW_KIND,
                    params,
                    ...self._windowOptions(content)
                });
                // Lets the panel close its own window after handing the page
                // to a desktop browser window. Adopted panels are rebuilt by
                // the kind builder and have no handle; they show a note
                // instead.
                content._gridWindowHandle = handle;
                return { desktop: false, url };
            }
        };
    },

    onUnload(grid, { reloading } = {}) {
        // Panel guests go either way. core.ui disposes our window kind while
        // tearing down this module's registrations, which removes the window
        // element — and a guest belongs to its element. Releasing here keeps
        // the main process's surface registry from holding records whose
        // guests are already gone.
        for (const content of this.panelContents) void releaseBrowserGuest(content);
        this.panelContents.clear();

        if (reloading) {
            // The desktop windows live in the main process; keep tracking
            // them across our own hot reload.
            return { desktopWindowIds: [...this.desktopWindowIds] };
        }
        if (hasDesktopBrowserBridge()) {
            for (const id of this.desktopWindowIds) {
                globalThis.gridDesktop.closeBrowserWindow(id).catch(() => {
                    // The user may have closed it already; nothing to clean.
                });
            }
        }
        this.desktopWindowIds.clear();
        // Our window kind disposer (via ctx.use) closes fallback panels.
    },
};
