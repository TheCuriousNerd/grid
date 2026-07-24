// In-Grid browser panels: a real browsing session hosted as a <webview> in a
// managed Grid window, so it composites and hit-tests through the CSS3D
// underlay exactly like any other window content — including when the window
// is placed into the world.
//
// The renderer never holds authority here. It asks for a surface, the main
// process mints one and hands back an opaque id plus a partition attribute,
// and every operation on the guest is an audited command validated against
// the surface's owning window and renderer generation. The guest itself has
// no preload and no bridge, so it cannot talk to Grid at all.
//
// The security boundary is two things, both measured:
//   * this file's `will-attach-webview` gate, which refuses any attach whose
//     partition attribute is not a live token minted for that exact embedder.
//     Without it, a module could create its own <webview> on the panel
//     partition and read the cookies of a site the user is signed into.
//   * a trusted main-world bootstrap in the renderer that locks
//     Element.prototype.attachShadow and customElements.define (src/main.js).
// A closed shadow root around the element is defence in depth, not the
// boundary: Electron's own webview implementation calls attachShadow in the
// main world, so hooking it yields the element and its session.

import { ipcMain } from 'electron';

import { isMaterialPopupDisposition, takePopupToken } from './browser-popup-policy.js';
import {
    createSurfaceRegistry,
    guestWebPreferences,
    parseSurfaceToken,
    recordHistory,
    scrubAttachParams,
    surfacePartitionAttribute
} from './browser-panel-policy.js';
import { sanitizeBrowserUrl, sanitizeGuestUrl } from './browser-urls.js';

// No `persist:` prefix: panel cookies are per-session by default. A panel is
// renderer-adjacent in a way the pop-out is not, and a partition holding live
// credentials turns any navigation signal into a read oracle. The two
// partitions are deliberately never unified.
const PANEL_PARTITION = 'grid-panel-browser';
// Opt-in, per panel. Signing in to something and losing it on every restart is
// a poor browser, but a partition holding live credentials turns any
// navigation signal a module can observe into a read oracle — so persistence
// is a deliberate act, never the default. Still never the pop-out's jar.
const PERSISTENT_PANEL_PARTITION = 'persist:grid-panel-browser';

const partitionFor = (record) => (
    record?.persist ? PERSISTENT_PANEL_PARTITION : PANEL_PARTITION
);

let registry = null;
let deps = null;
// Per-embedder FIFO of tokens resolved in will-attach-webview, drained in
// did-attach-webview. Electron processes one embedder's attach IPCs in order,
// so a queue keyed by embedder cannot mis-pair two panels attaching in the
// same tick — which is exactly what restoring two placed panels at boot does.
const pendingAttach = new Map(); // embedder webContents id -> [record]

function pushState(record, extra = {}) {
    const owner = record.ownerKey;
    if (!owner || owner.isDestroyed?.() || owner.webContents?.isDestroyed?.()) return;
    const guest = record.guest;
    const live = guest && !guest.isDestroyed();
    let url = record.currentUrl || '';
    // State carries origin + pathname only. The full address is the panel's
    // own chrome to render; query and fragment are where single-use tokens
    // live, and everything in the renderer is equally privileged.
    try {
        if (url) {
            const parsed = new URL(url);
            url = `${parsed.origin}${parsed.pathname}`;
        }
    } catch { url = ''; }
    owner.webContents.send('grid:browser-surface-state', {
        surfaceId: record.surfaceId,
        state: {
            url,
            title: live ? guest.getTitle() || '' : '',
            loading: live ? guest.isLoading() : false,
            // From our own history, not the guest's. Every place/retract
            // destroys the guest and a fresh one starts with an empty history,
            // so guest.canGoBack() drops to false the moment a panel is placed.
            canGoBack: record.historyIndex > 0,
            canGoForward: record.historyIndex < record.history.length - 1,
            attached: !!live,
            // Reported so a hidden panel can be seen to have gone quiet.
            muted: live ? guest.isAudioMuted() : false,
            findMatches: record.findMatches || 0,
            findActive: record.findActive || 0,
            // Surfaced rather than swallowed, so a page whose popups were
            // refused can say so instead of just appearing broken.
            blockedPopups: record.blockedPopups || 0,
            error: record.lastError || null,
            ...extra
        }
    });
}

function replayHistory(record, index) {
    const guest = record.guest;
    const url = record.history[index];
    if (!url || !guest || guest.isDestroyed()) return false;
    record.historyIndex = index;
    record.replayingHistory = true;
    record.currentUrl = url;
    guest.loadURL(url).catch(() => { /* did-fail-load reports it */ });
    return true;
}

function refuseNavigation(record, details) {
    record.lastError = 'That address cannot be opened in a browser panel';
    details.preventDefault();
    pushState(record);
}

function wireGuest(record, guest) {
    // Guest-initiated navigation may not reach the local machine. will-navigate
    // alone is not enough: it does not fire for server-side redirects, and it
    // does not fire at all for a programmatic `src` assignment.
    for (const event of ['will-navigate', 'will-redirect', 'will-frame-navigate']) {
        guest.on(event, (details) => {
            if (!sanitizeGuestUrl(details?.url)) refuseNavigation(record, details);
        });
    }

    // The real enforcement point. Setting `webview.src` is a programmatic
    // guest loadURL, which none of the will-* events observe, so a `file://`
    // or Grid-origin src would otherwise commit unchecked.
    guest.on('did-start-navigation', (_event, url, _isInPlace, isMainFrame) => {
        if (!isMainFrame) return;
        if (url === 'about:blank' || sanitizeGuestUrl(url)) return;
        record.lastError = 'That address cannot be opened in a browser panel';
        try {
            guest.stop();
            guest.loadURL('about:blank').catch(() => { /* teardown race */ });
        } catch { /* already gone */ }
        pushState(record);
    });

    for (const event of ['did-navigate', 'did-navigate-in-page', 'page-title-updated',
        'did-start-loading', 'did-stop-loading']) {
        guest.on(event, () => {
            if (event === 'did-navigate') record.lastError = null;
            if (!guest.isDestroyed()) record.currentUrl = guest.getURL() || record.currentUrl;
            if (event === 'did-navigate' || event === 'did-navigate-in-page') {
                recordHistory(record, record.currentUrl);
            }
            pushState(record);
        });
    }

    guest.on('did-fail-load', (_event, code, description, failedUrl, isMainFrame) => {
        // -3 is Chromium's benign ERR_ABORTED.
        if (!isMainFrame || code === -3) return;
        record.lastError = `Could not load ${failedUrl} (${description || code})`;
        pushState(record);
    });

    // A page must never go fullscreen over a window that also hosts Grid's own
    // chrome. The permission allowlist denies the request first; this is the
    // backstop for anything that slips past it.
    guest.on('enter-html-full-screen', () => {
        try { guest.executeJavaScript('document.exitFullscreen?.()').catch(() => {}); } catch { /* gone */ }
    });

    // Popups become pop-out browser windows, never new panels. A panel is
    // placeable, so letting window.open() mint one would let a page spawn
    // geometry in the user's world.
    guest.setWindowOpenHandler(({ url, disposition }) => {
        const refuse = () => {
            record.blockedPopups = (record.blockedPopups || 0) + 1;
            pushState(record);
            return { action: 'deny' };
        };
        const target = sanitizeGuestUrl(url);
        if (!target) return refuse();
        if (!isMaterialPopupDisposition(disposition)) return refuse();
        if (typeof deps.openExternalBrowser !== 'function') return refuse();
        // Same brake as the pop-out: a concurrent cap alone cannot stop a
        // window.open() loop from refilling slots as fast as they are freed.
        if (!takePopupToken(record)) return refuse();
        try {
            if (record.ownerKey.isDestroyed()) return refuse();
            deps.openExternalBrowser(target, record.ownerKey);
        } catch {
            return refuse(); // URL rejected or window cap reached
        }
        return { action: 'deny' };
    });

    // While a guest has focus the host window receives literally nothing —
    // Escape, F5, arrows and "/" all go to the guest's own process, so every
    // Grid shortcut is dead until the user clicks back out with the mouse.
    // Escape is Grid's universal cancel, so it doubles as the way out.
    //
    // Deliberately not preventDefault: the page still gets its Escape and can
    // close its own menu or dialog. Focus returns to Grid either way, which
    // means one Escape both dismisses in-page UI and gives the keyboard back.
    guest.on('before-input-event', (_event, input) => {
        if (input.type !== 'keyDown' || input.key !== 'Escape') return;
        const owner = record.ownerKey;
        if (!owner || owner.isDestroyed?.() || owner.webContents?.isDestroyed?.()) return;
        owner.webContents.send('grid:browser-surface-release-focus', {
            surfaceId: record.surfaceId
        });
    });

    guest.on('found-in-page', (_event, result) => {
        record.findMatches = result?.matches ?? 0;
        record.findActive = result?.activeMatchOrdinal ?? 0;
        pushState(record);
    });

    guest.on('render-process-gone', () => {
        record.lastError = 'The page crashed';
        pushState(record);
    });

    guest.once('destroyed', () => {
        // A re-parent detaches and re-attaches within milliseconds, so this is
        // not necessarily a close. Start the grace window and let the sweep
        // decide.
        if (record.guest === guest) registry.markDetached(record);
        pushState(record);
    });
}

export function setupBrowserPanels({
    gridWindowForContents,
    hardenBrowsedSession,
    openExternalBrowser,
    onDownload,
    createToken
}) {
    deps = { gridWindowForContents, openExternalBrowser };
    registry = createSurfaceRegistry({ createToken });

    for (const partition of [PANEL_PARTITION, PERSISTENT_PANEL_PARTITION]) {
        hardenBrowsedSession(partition, {
            allowFullscreen: false,
            blockLoopback: true,
            onDownload,
            restrictSchemes: true
        });
    }

    const sweep = setInterval(() => {
        for (const record of registry.sweepExpired()) {
            const guest = record.guest;
            if (guest && !guest.isDestroyed()) guest.close();
        }
    }, 5000);
    sweep.unref?.();

    // One handler, registered once, that decides. A permissive per-window
    // handler layered under a global default-deny cannot work: preventDefault
    // is monotonic across listeners on a single dispatch, so the deny would
    // always win and no panel guest would ever attach.
    const attach = (contents) => {
        contents.on('will-attach-webview', (event, webPreferences, params) => {
            // Only a real Grid window may embed a guest. Pop-out shells and
            // guests themselves never can.
            const owner = deps.gridWindowForContents(contents);
            if (!owner) return event.preventDefault();
            const token = parseSurfaceToken(params.partition);
            const record = token && registry.resolveAttach(token, owner);
            if (!record) return event.preventDefault();

            const partition = partitionFor(record);
            Object.assign(webPreferences, guestWebPreferences(partition));
            delete webPreferences.preload;
            scrubAttachParams(params);
            // The attribute is identity only; the line above is what decides
            // the actual session. Verified in Electron 28 that the rewrite wins.
            params.partition = partition;

            const queue = pendingAttach.get(contents.id) || [];
            queue.push(record);
            pendingAttach.set(contents.id, queue);
        });

        contents.on('did-attach-webview', (_event, guest) => {
            const queue = pendingAttach.get(contents.id) || [];
            const record = queue.shift();
            if (!record || !registry.get(record.surfaceId)) {
                // Fail closed: an unpaired guest is one we cannot govern.
                try { guest.close(); } catch { /* already gone */ }
                return;
            }
            record.guest = guest;
            wireGuest(record, guest);
            pushState(record);
        });
    };

    return { attach, registry, PANEL_PARTITION };
}

function openExternalBrowserRef(url, owner) {
    if (typeof deps?.openExternalBrowser !== 'function') {
        throw new Error('Browser windows are unavailable');
    }
    return deps.openExternalBrowser(url, owner);
}

export function registerBrowserPanelIpc({ authorizedGridWindow, gridWindowGeneration }) {
    const resolve = (event, surfaceId) => {
        const owner = authorizedGridWindow(event);
        if (!owner) throw new Error('Browser panel request is not authorized');
        const record = registry.authorize(surfaceId, owner, gridWindowGeneration(owner));
        if (!record) throw new Error('Browser panel is not available');
        return record;
    };

    ipcMain.handle('grid:browser-surface-create', (event, payload = {}) => {
        const owner = authorizedGridWindow(event);
        if (!owner) throw new Error('Browser panel request is not authorized');
        // A panel's URL policy has to match its session policy. The panel
        // partition cancels every loopback request, so accepting a loopback
        // URL here would mint a surface whose first navigation is then killed
        // by the request filter, leaving a blank panel and no explanation.
        // Refuse it up front instead; `browse window <url>` is the surface that
        // can open a local dev server, and its session permits loopback.
        const url = payload.url ? sanitizeGuestUrl(payload.url) : null;
        if (payload.url && !url) {
            throw new Error(
                sanitizeBrowserUrl(payload.url)
                    ? 'Local addresses open in a desktop browser window, not a panel'
                    : 'Only http(s) web addresses can be opened'
            );
        }
        const record = registry.mint(owner, gridWindowGeneration(owner), url);
        if (!record) throw new Error('Too many browser panels are open');
        record.persist = payload.persist === true;
        return {
            surfaceId: record.surfaceId,
            partition: surfacePartitionAttribute(record.token),
            persist: record.persist,
            url
        };
    });

    ipcMain.handle('grid:browser-surface-command', (event, payload = {}) => {
        const record = resolve(event, payload.surfaceId);
        // Hand the page to a real desktop browser window and give up the
        // surface. Deliberately handled before the attached check: a panel
        // whose guest is mid-reattach can still be popped out, because the URL
        // lives in Grid's own record rather than in the guest.
        //
        // The handoff carries the URL and nothing else. The two partitions are
        // never unified: a panel guest is renderer-adjacent — modules can ask
        // main to navigate it and observe the result — while the pop-out is
        // not, so merging the cookie jars would silently downgrade the pop-out
        // to the panel's weaker posture. The user may have to sign in again,
        // and that is the correct trade.
        if (payload.action === 'pop-out') {
            const url = sanitizeBrowserUrl(record.currentUrl || '');
            const owner = record.ownerKey;
            registry.release(record.surfaceId);
            if (record.guest && !record.guest.isDestroyed()) record.guest.close();
            if (url && !owner.isDestroyed()) {
                try {
                    return { poppedOut: true, ...openExternalBrowserRef(url, owner) };
                } catch (error) {
                    throw new Error(error?.message || 'Could not open a browser window');
                }
            }
            return { poppedOut: true };
        }
        const guest = record.guest;
        if (!guest || guest.isDestroyed()) return { attached: false };
        switch (payload.action) {
            case 'navigate': {
                const url = sanitizeGuestUrl(payload.url);
                if (!url) {
                    record.lastError = 'That address cannot be opened in a browser panel';
                    break;
                }
                record.lastError = null;
                record.currentUrl = url;
                guest.loadURL(url).catch(() => { /* did-fail-load reports it */ });
                break;
            }
            case 'back':
                if (record.historyIndex > 0) replayHistory(record, record.historyIndex - 1);
                break;
            case 'forward':
                if (record.historyIndex < record.history.length - 1) {
                    replayHistory(record, record.historyIndex + 1);
                }
                break;
            case 'reload': record.lastError = null; guest.reload(); break;
            case 'stop': guest.stop(); break;
            case 'set-visible': guest.setAudioMuted(payload.visible === false); break;
            case 'find': {
                const query = typeof payload.query === 'string' ? payload.query.slice(0, 200) : '';
                if (!query) { guest.stopFindInPage('clearSelection'); break; }
                guest.findInPage(query, { forward: payload.forward !== false, findNext: !!payload.findNext });
                break;
            }
            case 'stop-find': guest.stopFindInPage('clearSelection'); break;
            case 'set-zoom': {
                // Chromium's own range; anything wider makes a placed panel
                // unreadable or unusable rather than merely zoomed.
                const level = Number(payload.level);
                if (Number.isFinite(level)) guest.setZoomLevel(Math.max(-3, Math.min(4, level)));
                break;
            }
            default: break;
        }
        pushState(record);
        return { attached: true };
    });

    ipcMain.handle('grid:browser-surface-destroy', (event, payload = {}) => {
        const record = resolve(event, payload.surfaceId);
        registry.release(record.surfaceId);
        const guest = record.guest;
        if (guest && !guest.isDestroyed()) guest.close();
        return { destroyed: true };
    });

    // Verification hook for the hot-reload matrix: no ids, just a count.
    ipcMain.handle('grid:browser-surface-count', (event) => {
        const owner = authorizedGridWindow(event);
        if (!owner) throw new Error('Browser panel request is not authorized');
        return { count: registry.countForOwner(owner), total: registry.size };
    });
}

export function releaseBrowserPanelsForWindow(win) {
    if (!registry) return;
    for (const record of registry.releaseOwner(win)) {
        if (record.guest && !record.guest.isDestroyed()) record.guest.close();
    }
}

export function releaseBrowserPanelGeneration(win, generation) {
    if (!registry) return;
    for (const record of registry.releaseGeneration(win, generation)) {
        if (record.guest && !record.guest.isDestroyed()) record.guest.close();
    }
}
