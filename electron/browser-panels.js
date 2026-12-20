// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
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

import {
    installGuestFullscreenShim,
    requestGuestFullscreenExit,
    restoreGuestScroll
} from './browser-fullscreen.js';
import { copyGuestText, showGuestContextMenu } from './browser-menu.js';
import { createBrowserCameraDragRouter } from './browser-camera-drag.js';
import { isMaterialPopupDisposition, takePopupToken } from './browser-popup-policy.js';
import {
    classifyPanelKey,
    createSurfaceRegistry,
    guestWebPreferences,
    parseSurfaceToken,
    recordHistory,
    scrubAttachParams,
    surfacePartitionAttribute
} from './browser-panel-policy.js';
import {
    createSharedBrowserInputGate,
    isSharedBrowserActorId,
    isSharedBrowserOpaqueId
} from './browser-sharing-policy.js';
import { applyBrowsedIdentity } from './browser-identity.js';
import { createEphemeralPartitionPool } from './browser-partition-pool.js';
import { incognitoPanelPartition, persistentPanelPartition } from './browser-partitions.js';
import { sanitizeBrowserUrl, sanitizeGuestUrl } from './browser-urls.js';

// Ordinary sessions persist per unlocked Grid profile. Incognito sessions
// use a random, non-reusable epoch per profile.
const SHARED_PANEL_PARTITION_PREFIX = 'grid-shared-browser-';
const cameraDragOwners = new WeakMap();
const cameraDragRouters = new WeakMap();
const partitionFor = (record) => record?.partition || null;

// ERR_PROXY_CONNECTION_FAILED and ERR_MANDATORY_PROXY_CONFIGURATION_FAILED. The
// panel partitions route anything resolving to loopback at a proxy that does not
// exist, so these mean "refused", not "broken".
const PROXY_REFUSAL_CODES = new Set([-130, -131]);

// Chromium's own zoom range, as levels of 1.2^level: 25% at the bottom and 500%
// at the top, matching the presets its UI offers, and derived so the ends land
// exactly on those percentages. The previous [-3, 4] was roughly 58%-207% and a
// comment described it as Chromium's range, which it is not. The renderer's copy
// of these bounds lives in src/modules/core/browser/index.js; this one is
// authoritative, because a level can also arrive from ctrl+wheel.
const ZOOM_BASE = 1.2;
const MIN_ZOOM_LEVEL = Math.log(0.25) / Math.log(ZOOM_BASE);
const MAX_ZOOM_LEVEL = Math.log(5) / Math.log(ZOOM_BASE);
const ZOOM_STEP = 0.5;

const clampZoomLevel = (level) => Math.min(MAX_ZOOM_LEVEL, Math.max(MIN_ZOOM_LEVEL, level));

let registry = null;
let deps = null;
let incognitoPartitions = null;
// A shared panel gets a fresh, non-persistent cookie jar. Tabs in that one
// panel share the jar, as browser tabs should, but no private panel, pop-out,
// other shared panel, or future app run can observe it.
const sharedPartitionsByOwner = new WeakMap(); // BrowserWindow -> Map<descriptor, record>

function panelSessionOptions() {
    return {
        allowFullscreen: true,
        allowMicrophone: true,
        allowCamera: true,
        allowDisplayCapture: true,
        blockLoopback: true,
        blackholeResolvedLoopback: true,
        onDownload: deps?.onDownload,
        restrictSchemes: true
    };
}

function preparePanelSession(partition) {
    return deps.hardenBrowsedSession(partition, panelSessionOptions());
}

async function clearSessionData(ses, { strict = false } = {}) {
    const results = await Promise.allSettled(
        ['clearStorageData', 'clearCache', 'clearAuthCache'].map((method) => {
            try {
                return typeof ses?.[method] === 'function' ? Promise.resolve(ses[method]()) : Promise.resolve();
            } catch (error) {
                return Promise.reject(error);
            }
        })
    );
    const failed = results.find((result) => result.status === 'rejected');
    if (strict && failed) throw failed.reason;
    return results.every((result) => result.status === 'fulfilled');
}

function sharedPartitionKey(record) {
    return `${record.generation}:${record.shareId}:${record.shareGeneration}`;
}

function getOrCreateSharedPartition(record) {
    let partitions = sharedPartitionsByOwner.get(record.ownerKey);
    if (!partitions) {
        partitions = new Map();
        sharedPartitionsByOwner.set(record.ownerKey, partitions);
    }
    const key = sharedPartitionKey(record);
    let entry = partitions.get(key);
    if (entry) return entry;
    const partition = `${SHARED_PANEL_PARTITION_PREFIX}${deps.createToken()}`;
    const ses = deps.hardenBrowsedSession(partition, {
        allowFullscreen: true,
        // Remote control may cause a site to ask, but it can never grant the
        // owner's hardware: every microphone/camera request still needs the
        // local native prompt and every display request needs the local picker.
        allowMicrophone: true,
        allowCamera: true,
        allowDisplayCapture: true,
        permissionContext: 'shared browser',
        blockLoopback: true,
        blackholeResolvedLoopback: true,
        // Remote clicks may request a download, but only the page's host can
        // decide where local bytes go. Shared sessions deny it outright.
        denyDownloads: true,
        restrictSchemes: true
    });
    entry = { partition, ses };
    partitions.set(key, entry);
    return entry;
}

function releaseEphemeralPartition(record) {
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

function releaseSharedPartition(record) {
    if (!record?.shared || !record.partition) return;
    if (registry?.countForPartition(record.partition) > 0) return;
    const partitions = sharedPartitionsByOwner.get(record.ownerKey);
    const key = sharedPartitionKey(record);
    const entry = partitions?.get(key);
    if (!entry || entry.partition !== record.partition) return;
    partitions.delete(key);
    if (partitions.size === 0) sharedPartitionsByOwner.delete(record.ownerKey);
    // Non-persistent partitions die with the app, but clearing immediately
    // makes "stop sharing" a real credential boundary within the same run too.
    void clearSessionData(entry.ses);
}
// Grid windows whose `fullscreenable` flag this module has cleared, and the
// surfaces currently in HTML fullscreen on each. See containWindowFullscreen.
const containedWindows = new Set(); // owner BrowserWindow
const fullscreenGuests = new Map(); // owner BrowserWindow -> Set<record>

// A page's fullscreen must fill the BROWSER SURFACE, never the display.
//
// Measured on Electron 43, every state:
//   * Deny the `fullscreen` permission (what a panel did before): the page's
//     requestFullscreen() promise never settles at all — it neither resolves
//     nor rejects — so a video's fullscreen button is simply dead, forever,
//     with no error the page could react to.
//   * Allow it and do nothing else: Chromium promotes the guest's surface AND
//     Electron fullscreens the embedder BrowserWindow, so the page covers the
//     entire display. That is the case the old refusal existed to prevent.
//   * Allow it with the embedder window's `fullscreenable` flag already clear:
//     the guest is promoted to the window's CONTENT size, `enter-full-screen`
//     never fires on the window, its bounds are preserved exactly, and the page
//     can leave again — exitFullscreen() resolves and the guest returns to its
//     panel box.
//
// The flag must be STABLE across a whole enter/exit cycle. Clearing it when a
// guest enters and restoring it when it leaves — the obvious shape — is a trap:
// measured, the guest enters fine but can never leave. exitFullscreen()'s
// promise never settles, `document.fullscreenElement` stays set, and the main
// process sees leave events the page never acts on, so the page is stuck
// covering the window. So the flag is cleared once, when a window first gets a
// panel, and restored only when that window has no panels left and none of them
// is mid-fullscreen.
//
// The cost is explicit: while a Grid window hosts a browser panel, that window
// cannot enter OS fullscreen. `maximize()` is a separate capability and still
// works, which is what the window chrome's maximize control uses.
function containWindowFullscreen(owner) {
    if (!owner || owner.isDestroyed?.() || containedWindows.has(owner)) return;
    try {
        // If Grid is ALREADY OS-fullscreen, the flag cannot be cleared now:
        // changing it mid-state is the unstable case above. "Fill the Grid
        // window" also already means "fill the display" while it is, so nothing
        // is lost yet — but the moment the user leaves OS fullscreen the window
        // would be left uncontained, and the next requestFullscreen() would
        // escalate. So arm a one-shot for that transition instead of returning.
        if (owner.isFullScreen()) {
            armFullscreenContainmentOnLeave(owner);
            return;
        }
        owner.setFullScreenable(false);
        containedWindows.add(owner);
    } catch { /* window mid-teardown */ }
}

// Grid windows waiting to leave OS fullscreen before they can be contained. The
// listener is registered once per window and removed when it fires or when the
// window's surfaces are all gone.
const pendingContainment = new Map(); // owner BrowserWindow -> listener

function armFullscreenContainmentOnLeave(owner) {
    if (pendingContainment.has(owner)) return;
    const onLeave = () => {
        disarmFullscreenContainment(owner);
        // Only if the window still has a panel to contain — the user may have
        // closed it while Grid was fullscreen.
        if (registry && registry.countForOwner(owner) > 0) containWindowFullscreen(owner);
    };
    pendingContainment.set(owner, onLeave);
    owner.on('leave-full-screen', onLeave);
}

function disarmFullscreenContainment(owner) {
    const onLeave = pendingContainment.get(owner);
    if (!onLeave) return;
    pendingContainment.delete(owner);
    if (!owner.isDestroyed?.()) {
        try { owner.removeListener('leave-full-screen', onLeave); } catch { /* gone */ }
    }
}

function releaseWindowFullscreenContainment(owner) {
    if (!owner) return;
    // Never restore while a guest is still fullscreen — that is exactly the
    // mid-cycle change that strands the page.
    if (fullscreenGuests.get(owner)?.size) return;
    if (registry && registry.countForOwner(owner) > 0) return;
    // A window with no panels left has nothing to contain, so stop waiting for a
    // fullscreen exit it no longer needs.
    disarmFullscreenContainment(owner);
    if (!containedWindows.has(owner)) return;
    containedWindows.delete(owner);
    if (owner.isDestroyed?.()) return;
    try { owner.setFullScreenable(true); } catch { /* mid-teardown */ }
}

// Full screen has two possible sources and they overlap for a few milliseconds:
// the shim's own emulated full screen ('emulated'), and a real one Chromium
// granted before the shim's converter took it back ('real' — the native
// <video controls> button is the path that cannot be intercepted in JavaScript).
// Tracking them as reasons rather than a boolean keeps `record.fullscreen`
// steady across that handover instead of flapping false and resizing the guest
// twice in 2ms.
function fullscreenReasons(record) {
    if (!record.fullscreenReasons) record.fullscreenReasons = new Set();
    return record.fullscreenReasons;
}

function enterGuestFullscreen(record, reason = 'emulated', { push = true } = {}) {
    const owner = record.ownerKey;
    if (!owner || owner.isDestroyed?.()) return;
    let guests = fullscreenGuests.get(owner);
    if (!guests) {
        guests = new Set();
        fullscreenGuests.set(owner, guests);
    }
    guests.add(record);
    fullscreenReasons(record).add(reason);
    record.fullscreen = true;
    if (push) pushState(record);
}

function leaveGuestFullscreen(record, { push = true, reason = null } = {}) {
    const reasons = fullscreenReasons(record);
    // No reason names the whole thing: the panel is being released, popped out
    // or re-generated, and every source of full screen goes with it.
    if (reason === null) reasons.clear();
    else reasons.delete(reason);
    if (reasons.size > 0) {
        if (push) pushState(record);
        return;
    }
    record.fullscreen = false;
    const owner = record.ownerKey;
    const guests = owner ? fullscreenGuests.get(owner) : null;
    if (guests) {
        guests.delete(record);
        if (guests.size === 0) fullscreenGuests.delete(owner);
    }
    if (push) pushState(record);
    if (owner) releaseWindowFullscreenContainment(owner);
}

// Ask the page to drop out of fullscreen. Used whenever Grid — not the page —
// decides the fullscreen must end: the panel was hidden, placed, retracted, or
// released. A guest left fullscreen while its panel is off-screen would keep a
// promoted, window-sized surface alive with nothing on screen to dismiss it.
function exitGuestFullscreen(record) {
    const guest = record.guest;
    if (!record.fullscreen || !guest || guest.isDestroyed()) return false;
    const asked = requestGuestFullscreenExit(guest);
    // Grid asked, so Grid decides: the emulated reason is dropped here rather
    // than waiting for the page to report that it left. A page that simply never
    // reports would otherwise keep the panel's chrome hidden for good, with its
    // own signal the only thing that could ever bring it back. A real full screen
    // is Chromium's to end, and its leave event clears that reason.
    leaveGuestFullscreen(record, { reason: 'emulated' });
    return asked;
}
// Per-embedder FIFO of tokens resolved in will-attach-webview, drained in
// did-attach-webview. Electron processes one embedder's attach IPCs in order,
// so a queue keyed by embedder cannot mis-pair two panels attaching in the
// same tick — which is exactly what restoring two placed panels at boot does.
const pendingAttach = new Map(); // embedder webContents id -> [record]

// State carries origin + pathname only. The full address is the panel's own
// chrome to render; query and fragment are where single-use tokens live, and
// everything in the renderer is equally privileged. Only http(s) has a
// meaningful origin+pathname — `about:blank`, which this file loads on the
// refusal path, has a null origin, and the join produced the literal string
// "nullblank" that the panel then wrote into its address bar.
function statePathFor(url) {
    try {
        if (!url) return '';
        const parsed = new URL(url);
        return parsed.protocol === 'http:' || parsed.protocol === 'https:'
            ? `${parsed.origin}${parsed.pathname}`
            : '';
    } catch {
        return '';
    }
}

// How many entries either way the back/forward menus can offer. Chromium's own
// menus stop at 12ish; the whole stack is at most MAX_HISTORY anyway, and this
// keeps the state message a bounded size no matter how a page navigates.
const HISTORY_MENU_DEPTH = 12;

// The walkable history around where the panel is now, newest step first in each
// direction, as {index, url} against Grid's own stack — the index is what the
// `go-history` command takes, so the renderer never has to model the stack.
function historyEntriesFor(record, direction) {
    const entries = [];
    const step = direction === 'back' ? -1 : 1;
    for (let offset = 1; offset <= HISTORY_MENU_DEPTH; offset++) {
        const index = record.historyIndex + step * offset;
        if (index < 0 || index > record.history.length - 1) break;
        const url = statePathFor(record.history[index]);
        if (!url) continue;
        entries.push({ index, url });
    }
    return entries;
}

function pushState(record, extra = {}) {
    const owner = record.ownerKey;
    if (!owner || owner.isDestroyed?.() || owner.webContents?.isDestroyed?.()) return;
    const guest = record.guest;
    const live = guest && !guest.isDestroyed();
    const url = statePathFor(record.currentUrl || '');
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
            // The same stack as a walkable list, so right-clicking back or
            // forward can offer more than one step at a time.
            backEntries: historyEntriesFor(record, 'back'),
            forwardEntries: historyEntriesFor(record, 'forward'),
            attached: !!live,
            // Reported so a hidden panel can be seen to have gone quiet.
            muted: live ? guest.isAudioMuted() : false,
            // While true the page has taken over its panel, so the chrome gets
            // out of the way and Grid draws the way back.
            fullscreen: live ? record.fullscreen === true : false,
            // Whether that full screen is contained to the panel (the shim is
            // installed) or is a real one filling the whole Grid window. The
            // panel says something different in each case, because in the
            // second the user is looking at a page over all of Grid.
            fullscreenContained: record.fullscreenShim === true
                && !(record.fullscreenReasons?.has('real') === true),
            // Whether a gesture — or Chromium's own grant — stands behind it. The
            // panel keeps its way out permanently on screen when nothing does.
            fullscreenTrusted: record.fullscreenTrusted === true,
            // So a tab can show that it is the one making noise, and be silenced
            // without being found and paused first.
            audible: live ? guest.isCurrentlyAudible() : false,
            // So the panel can show the current percentage and so the renderer
            // can tell an applied per-host zoom from one the user just set.
            zoom: live ? guest.getZoomLevel() : 0,
            // Bumped on every navigation, including one that changes only the
            // query. Carries no part of the address itself.
            navigation: record.navigation || 0,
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

// Hand a URL from a guest to another tab in the SAME panel. The single path for
// it, shared by window.open/target=_blank and the context menu's "open link"
// items, so the rate limit and URL policy cannot be routed around by whichever
// one someone adds next. Main still decides which URL may cross; the renderer
// only owns the tab strip and receives the already-sanitized result.
function requestGuestTab(record, rawUrl) {
    const refuse = () => {
        record.blockedPopups = (record.blockedPopups || 0) + 1;
        pushState(record);
        return false;
    };
    const target = sanitizeGuestUrl(rawUrl);
    if (!target) return refuse();
    if (!takePopupToken(record)) return refuse();
    try {
        const owner = record.ownerKey;
        if (owner.isDestroyed() || owner.webContents?.isDestroyed?.()) return refuse();
        owner.webContents.send('grid:browser-surface-open-tab', {
            surfaceId: record.surfaceId,
            url: target
        });
    } catch {
        return refuse();
    }
    return true;
}

// Open a sanitized guest link in a separate managed browser window without
// moving or closing the source tab. This is always an explicit Grid action
// (the native context-menu item or the panel's own browser menu); page-created
// target=_blank/window.open continues to mean a tab in the same panel.
function requestGuestWindow(record, rawUrl, { allowLocal = false } = {}) {
    const refuse = (message = 'That link could not be opened in a browser window') => {
        record.lastError = message;
        pushState(record);
        return false;
    };
    const target = allowLocal
        ? sanitizeBrowserUrl(rawUrl)
        : sanitizeGuestUrl(rawUrl);
    if (!target) return refuse();
    try {
        const owner = record.ownerKey;
        if (owner.isDestroyed() || owner.webContents?.isDestroyed?.()) return refuse();
        openExternalBrowserRef(target, owner);
    } catch (error) {
        return refuse(error?.message || 'That link could not be opened in a browser window');
    }
    return true;
}

// Walk Grid's own history, which is what a panel's back/forward means. The
// guest's history cannot be used: a re-parent destroys the guest and its
// replacement starts empty.
function stepGuestHistory(record, delta) {
    const next = record.historyIndex + delta;
    if (next < 0 || next > record.history.length - 1) return false;
    return replayHistory(record, next);
}

// Hand the page to a desktop browser window and give up the surface. Shared by
// the panel's `pop-out` command and the context menu item, so the registry
// release, the guest close and the window open stay in one place.
//
// Order matters and used to be the other way round, which is why this button
// looked broken: the surface was released and the guest closed FIRST, and then
// the open was skipped entirely whenever the address did not sanitize. A panel
// that has not navigated sits on 'about:blank', so the overwhelmingly common
// case — press B, click the pop-out button — destroyed the panel and opened
// nothing. Any throw from the open (the 24-window cap) did the same, leaving a
// live-looking panel whose every later command failed. So: resolve an address,
// open the window, and only give up the surface once there is somewhere for the
// page to have gone.
function popOutGuest(record, { url: requestedUrl = null } = {}) {
    const owner = record.ownerKey;
    if (owner.isDestroyed()) throw new Error('That Grid window is closing');
    // The panel's own address wins; the renderer's suggestion covers a panel
    // sitting on about:blank, where the user's intent is plainly "open a browser
    // window", not "throw this panel away".
    const url = sanitizeBrowserUrl(record.currentUrl || '') || sanitizeBrowserUrl(requestedUrl || '');
    if (!url) throw new Error('There is no page here to open in a browser window');
    const opened = openExternalBrowserRef(url, owner);
    leaveGuestFullscreen(record, { push: false });
    registry.release(record.surfaceId);
    clearTimeout(record.realFullscreenTimer);
    if (record.guest && !record.guest.isDestroyed()) {
        try { record.guest.close(); } catch { /* already gone */ }
    }
    releaseEphemeralPartition(record);
    releaseWindowFullscreenContainment(owner);
    return { poppedOut: true, ...opened };
}

function wireGuest(record, guest) {
    const cameraSurface = { record, guest };
    const owner = record.ownerKey;
    let cameraState = cameraDragRouters.get(owner);
    if (!cameraState || cameraState.generation !== record.generation) {
        cameraState = {
            generation: record.generation,
            router: createBrowserCameraDragRouter({
                enabled: (surface) => !!surface && surface.record.shared !== true
                    && surface.record.guest === surface.guest
                    && cameraDragOwners.get(owner) === surface.record.generation,
                send: (origin, gesture) => {
                    if (owner.isDestroyed?.() || owner.webContents?.isDestroyed?.()) return;
                    owner.webContents.send('grid:browser-surface-camera-drag', {
                        surfaceId: origin.record.surfaceId,
                        ...gesture
                    });
                }
            })
        };
        cameraDragRouters.set(owner, cameraState);
    }
    const cameraDrag = cameraState.router;
    // Guest-initiated navigation may not reach the local machine. will-navigate
    // alone is not enough: it does not fire for server-side redirects, and it
    // does not fire at all for a programmatic `src` assignment.
    for (const event of ['will-navigate', 'will-redirect', 'will-frame-navigate']) {
        guest.on(event, (details) => {
            if (!sanitizeGuestUrl(details?.url)) refuseNavigation(record, details);
        });
    }

    record.identityReady = false;
    const identityReady = applyBrowsedIdentity(guest, {
        userAgent: guest.getUserAgent?.() || ''
    });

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

    // A document carries the emulated full screen, so a navigation ends it: the
    // next document gets a fresh shim with nothing on its stack and will never
    // send the leave signal for a page that no longer exists. Without this the
    // panel stays with its chrome hidden around a page that is not full screen,
    // and the only way out is a control the user cannot see.
    guest.on('did-navigate', () => {
        if (fullscreenReasons(record).has('emulated')) {
            leaveGuestFullscreen(record, { reason: 'emulated', push: false });
        }
        // Going somewhere else clears the offset kept for the page being left, and
        // re-arms the one-shot restore for the page being loaded.
        if (record.scroll && record.scroll.url !== (guest.isDestroyed() ? '' : guest.getURL())) {
            record.scroll = null;
        }
        record.scrollRestoredFor = null;
    });

    for (const event of ['did-navigate', 'did-navigate-in-page', 'page-title-updated',
        'did-start-loading', 'did-stop-loading']) {
        guest.on(event, () => {
            if (event === 'did-navigate') record.lastError = null;
            if (!guest.isDestroyed()) record.currentUrl = guest.getURL() || record.currentUrl;
            if (event === 'did-navigate' || event === 'did-navigate-in-page') {
                // The address the renderer is told about is reduced to
                // origin+pathname, so two pages that differ only in their query
                // — one video and the next — look identical to it. This counter
                // is how it can tell that the page changed at all without being
                // handed the part that was withheld.
                record.navigation = (record.navigation || 0) + 1;
                recordHistory(record, record.currentUrl);
            }
            pushState(record);
        });
    }

    // A re-parent destroys the guest and its replacement reloads the address, so
    // this is where the page comes back to where it was. Only for a reload of the
    // SAME address, and only once, so it never fights the user's own scrolling or
    // a page that restores its own position.
    guest.on('did-finish-load', () => {
        const saved = record.scroll;
        if (!saved || guest.isDestroyed()) return;
        if (saved.url !== (record.currentUrl || '')) return;
        if (record.scrollRestoredFor === saved.url) return;
        record.scrollRestoredFor = saved.url;
        restoreGuestScroll(guest, saved);
    });

    guest.on('did-fail-load', (_event, code, description, failedUrl, isMainFrame) => {
        // -3 is Chromium's benign ERR_ABORTED.
        if (!isMainFrame || code === -3) return;
        // A hostname that RESOLVES to loopback is refused by the partition's PAC
        // (see browser-session.js), which surfaces as a proxy failure. Reporting
        // that verbatim would tell the user Grid is misconfigured; it is not, so
        // say the same thing the name filter says.
        record.lastError = PROXY_REFUSAL_CODES.has(code)
            ? 'That address cannot be opened in a browser panel'
            : `Could not load ${failedUrl} (${description || code})`;
        pushState(record);
    });

    // A page's full screen fills the PANEL, not the window and not the display.
    // browser-fullscreen.js has the measurements: Chromium cannot be made to do
    // that, so the guest answers the Fullscreen API itself and the real one is
    // only ever an intermediate state the shim's converter takes back.
    void identityReady
        .then(() => installGuestFullscreenShim(guest, {
        onScroll: ({ x, y }) => {
            if (record.guest !== guest || guest.isDestroyed()) return;
            // Kept against the address it belongs to: a re-parent reloads the page
            // it was read from, and putting one page's offset onto another would be
            // worse than not restoring at all.
            record.scroll = { url: record.currentUrl || '', x, y };
        },
        onSignal: ({ active, gesture }) => {
            if (record.guest !== guest || guest.isDestroyed()) return;
            if (!active) {
                leaveGuestFullscreen(record, { reason: 'emulated' });
                return;
            }
            // The panel always follows the page here. Refusing used to be the
            // anti-spoofing measure — an address bar a page can hide unprompted is
            // a spoofing surface — but the page had already gone full screen inside
            // its own viewport by then, so refusing produced the worst of both: a
            // page filling the panel with the toolbar still sitting over it.
            //
            // What the gesture buys instead is how insistent the way out is. A
            // deliberate full screen gets the affordance that fades; one Grid
            // cannot tie to a gesture keeps it on screen for as long as it lasts,
            // so a page that hid the chrome unprompted always wears a badge saying
            // so. The reading comes from the isolated world, in whichever frame was
            // clicked, and cannot be faked.
            //
            // Chromium's own grant counts too, and has to: entering a real full
            // screen CONSUMES the transient activation, so by the time the
            // converter has taken it back and re-applied a contained one there is
            // no gesture left to read. Measured — the native <video controls>
            // button, the one path that cannot be intercepted in JavaScript,
            // arrives here with `gesture` false every time.
            const granted = Date.now() - (record.realFullscreenAt || 0) < 3000;
            record.fullscreenTrusted = gesture || granted;
            enterGuestFullscreen(record, 'emulated');
        }
    }))
        .then((result) => {
        if (record.guest !== guest) return;
        record.fullscreenShim = result.installed === true;
        if (!result.installed) {
            // Worth saying once: the panel falls back to a full screen contained
            // to the Grid window, which is the pre-shim behaviour.
            console.warn('[Browser] Panel full screen stays window-sized:', result.reason);
        }
        pushState(record);
    });

    // The real full screen. With the shim installed this is the 2ms window
    // before its converter hands the page an emulated one, so it deliberately
    // does not push state — the guest would resize twice for nothing. The timer
    // is the safety net: if a real full screen somehow persists, the panel still
    // learns about it and can say how to leave.
    guest.on('enter-html-full-screen', () => {
        // Chromium granted this one, which is what lets the converted full screen
        // that follows hide the panel's chrome without a gesture to show for it.
        record.realFullscreenAt = Date.now();
        enterGuestFullscreen(record, 'real', { push: !record.fullscreenShim });
        if (!record.fullscreenShim) return;
        clearTimeout(record.realFullscreenTimer);
        record.realFullscreenTimer = setTimeout(() => {
            if (fullscreenReasons(record).has('real')) pushState(record);
        }, 500);
        record.realFullscreenTimer.unref?.();
    });
    guest.on('leave-html-full-screen', () => {
        clearTimeout(record.realFullscreenTimer);
        leaveGuestFullscreen(record, { reason: 'real', push: !record.fullscreenShim });
    });

    // Popups become tabs in THIS panel, never external windows and never new
    // placeable panels. The tab strip remains user-owned geometry while normal
    // browser link behavior stays inside the browser.
    guest.setWindowOpenHandler(({ url, disposition }) => {
        if (!isMaterialPopupDisposition(disposition)) {
            record.blockedPopups = (record.blockedPopups || 0) + 1;
            pushState(record);
            return { action: 'deny' };
        }
        requestGuestTab(record, url);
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
    guest.on('before-input-event', (event, input) => {
        const decision = classifyPanelKey(input);
        if (!decision) return;
        if (decision === 'release' && record.fullscreen === true) {
            // While the page is fullscreen, Escape means "leave fullscreen", and
            // Grid has to do that itself: measured on Electron 43, Chromium does
            // NOT exit a <webview> guest's fullscreen on Escape the way it does
            // for an ordinary tab.
            exitGuestFullscreen(record);
            // Whether Escape ALSO hands the keyboard back depends on which kind
            // of full screen this is, and that distinction is a boundary rather
            // than a nicety. A real one covers the whole Grid window, so blurring
            // the guest would leave a window-sized page with no keyboard route
            // out — Escape stops here. An emulated one is contained to the panel
            // and is entered on the page's own say-so, so stopping here would let
            // a page that claims to be full screen keep Grid's keyboard for good.
            if (fullscreenReasons(record).has('real')) return;
        }
        const owner = record.ownerKey;
        if (!owner || owner.isDestroyed?.() || owner.webContents?.isDestroyed?.()) return;
        // A Grid chord is Grid's, so the page must not also act on it. Escape is
        // deliberately NOT prevented: the page still gets to close its own menu
        // or dialog, and focus returns to Grid either way — so one Escape both
        // dismisses in-page UI and gives the keyboard back.
        if (decision === 'forward') event.preventDefault();
        owner.webContents.send('grid:browser-surface-release-focus', {
            surfaceId: record.surfaceId,
            // The allowlist lives here, in the main process, on purpose. If the
            // renderer could name the keys to relay, a module could ask main to
            // stream keystrokes out of a page the user is typing a password
            // into. Escape already leaks one bit; this set is the whole budget.
            replay: decision === 'forward'
                ? {
                    code: input.code,
                    key: input.key,
                    control: !!input.control,
                    meta: !!input.meta
                }
                : null
        });
    });

    // Mouse input inside a <webview> never bubbles into Grid's renderer.
    // Right-drags can hand camera control back; ordinary presses only report
    // activation so renderer-owned chrome such as the ⋯ menu can dismiss.
    guest.on('before-mouse-event', (event, input) => {
        if (record.guest !== guest) return;
        cameraDrag.mouse(cameraSurface, event, input);
        if (input?.type !== 'mouseDown') return;
        const owner = record.ownerKey;
        if (!owner || owner.isDestroyed?.() || owner.webContents?.isDestroyed?.()) return;
        owner.webContents.send('grid:browser-surface-page-activated', {
            surfaceId: record.surfaceId
        });
    });

    // Electron provides no default context menu for a webContents, so before
    // this a right-click inside a panel did nothing at all.
    const showPanelContextMenu = (params) => {
        const owner = record.ownerKey;
        if (!owner || owner.isDestroyed?.()) return;
        if (record.guest !== guest || guest.isDestroyed()) return;
        // The menu is asynchronous and a place/retract destroys and recreates the
        // guest within milliseconds, so every action re-checks that the surface
        // it was raised for is still the live one.
        const alive = () => !!registry.get(record.surfaceId)
            && record.guest === guest && !guest.isDestroyed();
        const withState = (run) => () => {
            if (!alive()) return;
            run();
            pushState(record);
        };
        showGuestContextMenu({
            params,
            window: owner,
            surface: {
                kind: 'panel',
                // Grid's own history, not the guest's — see stepGuestHistory.
                canGoBack: record.historyIndex > 0,
                canGoForward: record.historyIndex < record.history.length - 1,
                canPopOut: record.shared !== true,
                allowDownloads: record.shared !== true,
                allowOpen: true,
                allowOpenWindow: true
            },
            actions: {
                back: withState(() => stepGuestHistory(record, -1)),
                forward: withState(() => stepGuestHistory(record, 1)),
                reload: withState(() => { record.lastError = null; guest.reload(); }),
                undo: withState(() => guest.undo()),
                redo: withState(() => guest.redo()),
                cut: withState(() => guest.cut()),
                copy: withState(() => guest.copy()),
                paste: withState(() => guest.paste()),
                'select-all': withState(() => guest.selectAll()),
                'open-link': (item) => { if (alive()) requestGuestTab(record, item.url); },
                'open-image': (item) => { if (alive()) requestGuestTab(record, item.url); },
                'open-link-window': (item) => {
                    if (alive()) requestGuestWindow(record, item.url);
                },
                'open-image-window': (item) => {
                    if (alive()) requestGuestWindow(record, item.url);
                },
                // item.url is already the sanitizeGuestUrl output. Never the raw
                // params value: Grid's world paste turns clipboard text into a
                // persisted, replicated file entity.
                'copy-link': (item) => copyGuestText(item.url),
                'copy-image-address': (item) => copyGuestText(item.url),
                // Lands on the existing download policy, which only sets the save
                // dialog's default location — nothing is written without the user
                // choosing a destination.
                'save-image': (item) => {
                    if (alive() && !record.shared) guest.downloadURL(item.url);
                },
                'pop-out': () => {
                    if (!alive()) return;
                    try { popOutGuest(record); } catch { /* window cap or dead owner */ }
                }
            }
        });
    };
    guest.on('context-menu', (_event, params) => {
        if (record.guest !== guest) return;
        cameraDrag.menu(params, showPanelContextMenu);
    });

    // Ctrl/Cmd+wheel over a guest. Electron reports the intent and applies
    // nothing, and Chromium's visual (pinch) zoom is off by default, so without
    // this the gesture does nothing at all in a panel.
    guest.on('zoom-changed', (_event, direction) => {
        if (guest.isDestroyed()) return;
        const step = direction === 'in' ? ZOOM_STEP : -ZOOM_STEP;
        guest.setZoomLevel(clampZoomLevel(guest.getZoomLevel() + step));
        pushState(record);
    });

    // So the tab strip can show which tab is making noise, and stop showing it.
    guest.on('audio-state-changed', () => pushState(record));

    guest.on('found-in-page', (_event, result) => {
        record.findMatches = result?.matches ?? 0;
        record.findActive = result?.activeMatchOrdinal ?? 0;
        pushState(record);
    });

    guest.on('render-process-gone', () => {
        cameraDrag.cancel(cameraSurface);
        record.lastError = 'The page crashed';
        pushState(record);
    });

    guest.once('destroyed', () => {
        cameraDrag.cancel(cameraSurface);
        // A re-parent detaches and re-attaches within milliseconds, so this is
        // not necessarily a close. Start the grace window and let the sweep
        // decide.
        //
        // A destroyed guest never fires leave-html-full-screen, so release the
        // window's fullscreenable flag here or placing a fullscreen panel would
        // leave Grid's own window unable to go fullscreen for the rest of the
        // session.
        leaveGuestFullscreen(record, { push: false });
        if (record.guest === guest) registry.markDetached(record);
        pushState(record);
    });

    return identityReady;
}

export function setupBrowserPanels({
    gridWindowForContents,
    browserProfileForWindow,
    hardenBrowsedSession,
    openExternalBrowser,
    onDownload,
    createToken
}) {
    deps = {
        gridWindowForContents,
        browserProfileForWindow,
        openExternalBrowser,
        hardenBrowsedSession,
        onDownload,
        createToken
    };
    registry = createSurfaceRegistry({ createToken });
    incognitoPartitions = createEphemeralPartitionPool({
        createPartition: (scope) => incognitoPanelPartition(scope, createToken()),
        prepare: preparePanelSession,
        clear: (ses) => clearSessionData(ses)
    });

    const sweep = setInterval(() => {
        const expired = registry.sweepExpired();
        for (const record of expired) {
            const guest = record.guest;
            if (guest && !guest.isDestroyed()) guest.close();
            clearTimeout(record.realFullscreenTimer);
            // A swept record leaves the registry without going through any of the
            // release paths, so without this its window kept `fullscreenable`
            // cleared for the rest of the session.
            leaveGuestFullscreen(record, { push: false });
            record.sharedInputGate?.clear?.();
            releaseSharedPartition(record);
        }
        releaseEphemeralPartitions(expired);
    }, 5000);
    sweep.unref?.();

    // One handler, registered once, that decides. A permissive per-window
    // handler layered under a global default-deny cannot work: preventDefault
    // is monotonic across listeners on a single dispatch, so the deny would
    // always win and no panel guest would ever attach.
    const attach = (contents) => {
        contents.on('before-mouse-event', (_event, input) => {
            const owner = deps.gridWindowForContents(contents);
            if (owner) cameraDragRouters.get(owner)?.router.hostMouse(input);
        });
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
            // the actual session. Verified on Electron 28 and re-verified on
            // Electron 43 that the rewrite wins.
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
            const identityReady = wireGuest(record, guest);
            pushState(record);
            void identityReady.then(() => {
                if (!registry.get(record.surfaceId) || record.guest !== guest || guest.isDestroyed()) return;
                record.identityReady = true;
                const target = sanitizeGuestUrl(record.currentUrl || '');
                if (target) guest.loadURL(target).catch(() => { /* did-fail-load reports it */ });
                pushState(record);
            });
        });
    };

    return { attach, registry };
}

function openExternalBrowserRef(url, owner) {
    if (typeof deps?.openExternalBrowser !== 'function') {
        throw new Error('Browser windows are unavailable');
    }
    return deps.openExternalBrowser(url, owner);
}

function cdpModifiers(modifiers = {}) {
    return (modifiers.alt ? 1 : 0)
        | (modifiers.control ? 2 : 0)
        | (modifiers.meta ? 4 : 0)
        | (modifiers.shift ? 8 : 0);
}

async function ensureGuestDebugger(guest) {
    if (!guest?.debugger) throw new Error('Browser guest input is unavailable');
    if (!guest.debugger.isAttached?.()) {
        try {
            guest.debugger.attach('1.3');
        } catch (error) {
            // The fullscreen watcher may have attached between the check and
            // this call. Only continue when somebody did attach successfully.
            if (!guest.debugger.isAttached?.()) throw error;
        }
    }
    return guest.debugger;
}

async function dispatchSharedGuestInput(record, input) {
    const guest = record?.guest;
    if (!guest || guest.isDestroyed?.()) return false;
    const debuggerApi = await ensureGuestDebugger(guest);
    const metrics = await debuggerApi.sendCommand('Page.getLayoutMetrics');
    const viewport = metrics?.cssLayoutViewport || metrics?.layoutViewport;
    const width = Number(viewport?.clientWidth);
    const height = Number(viewport?.clientHeight);
    if (!(width > 0) || !(height > 0)) return false;
    const modifiers = cdpModifiers(input.modifiers);

    if (input.type.startsWith('pointer') || input.type === 'wheel') {
        const x = input.x * width;
        const y = input.y * height;
        const buttonNames = ['left', 'middle', 'right', 'back', 'forward'];
        if (input.type === 'wheel') {
            await debuggerApi.sendCommand('Input.dispatchMouseEvent', {
                type: 'mouseWheel',
                x,
                y,
                deltaX: input.deltaX,
                deltaY: input.deltaY,
                modifiers
            });
            return true;
        }
        const type = input.type === 'pointerMove'
            ? 'mouseMoved'
            : input.type === 'pointerDown'
                ? 'mousePressed'
                : 'mouseReleased';
        await debuggerApi.sendCommand('Input.dispatchMouseEvent', {
            type,
            x,
            y,
            button: type === 'mouseMoved' && input.buttons === 0
                ? 'none'
                : buttonNames[input.button] || 'none',
            buttons: input.buttons,
            clickCount: input.type === 'pointerMove' ? 0 : 1,
            modifiers
        });
        return true;
    }

    try { guest.focus(); } catch { /* an off-screen placed guest can still receive CDP input */ }
    const keyDown = input.type === 'keyDown';
    const printable = keyDown
        && input.key.length === 1
        && !input.modifiers.alt
        && !input.modifiers.control
        && !input.modifiers.meta;
    await debuggerApi.sendCommand('Input.dispatchKeyEvent', {
        type: keyDown ? 'keyDown' : 'keyUp',
        key: input.key,
        code: input.code,
        modifiers,
        autoRepeat: input.repeat === true,
        ...(printable ? { text: input.key, unmodifiedText: input.key } : {})
    });
    return true;
}

export function registerBrowserPanelIpc({
    authorizedGridWindow,
    gridWindowGeneration,
    displayCaptureBroker
}) {
    ipcMain.on('grid:browser-camera-drag-enabled', (event, enabled) => {
        const owner = authorizedGridWindow(event);
        if (!owner) return;
        if (enabled === true) cameraDragOwners.set(owner, gridWindowGeneration(owner));
        else {
            cameraDragOwners.delete(owner);
            cameraDragRouters.get(owner)?.router.reset();
        }
    });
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
        const profileScope = deps.browserProfileForWindow?.(owner) || null;
        if (!profileScope) {
            registry.release(record.surfaceId);
            throw new Error('Unlock a Grid profile before opening browser panels');
        }
        record.profileScope = profileScope;
        const shared = payload.shared === true;
        if (shared) {
            if (!isSharedBrowserOpaqueId(payload.shareId)
                || !isSharedBrowserOpaqueId(payload.shareGeneration)) {
                registry.release(record.surfaceId);
                throw new Error('Shared browser identity is invalid');
            }
            record.shared = true;
            record.persist = false;
            record.shareId = payload.shareId;
            record.shareGeneration = payload.shareGeneration;
            const sharedPartition = getOrCreateSharedPartition(record);
            record.partition = sharedPartition.partition;
            record.sharedSession = sharedPartition.ses;
            record.sharedInputGate = createSharedBrowserInputGate();
        } else {
            record.shared = false;
            record.persist = payload.persist !== false;
            if (record.persist) {
                record.partition = persistentPanelPartition(profileScope);
                preparePanelSession(record.partition);
            } else {
                record.ephemeralLease = incognitoPartitions.acquire(profileScope);
                record.partition = record.ephemeralLease.partition;
            }
        }
        // Done at mint, before any guest exists, so the flag is already stable
        // by the time a page can ask for fullscreen.
        containWindowFullscreen(owner);
        return {
            surfaceId: record.surfaceId,
            partition: surfacePartitionAttribute(record.token),
            persist: record.persist,
            shared: record.shared,
            url
        };
    });

    ipcMain.handle('grid:browser-surface-capture-prepare', (event, payload = {}) => {
        const record = resolve(event, payload.surfaceId);
        if (!record.shared
            || payload.shareId !== record.shareId
            || payload.shareGeneration !== record.shareGeneration) {
            throw new Error('Only the matching shared browser may be captured');
        }
        if (!record.guest || record.guest.isDestroyed?.()) {
            return { prepared: false, attached: false };
        }
        if (typeof displayCaptureBroker?.prepare !== 'function') {
            throw new Error('Shared browser capture broker is unavailable');
        }
        displayCaptureBroker.prepare({
            session: event.sender?.session,
            frame: event.senderFrame,
            context: {
                kind: 'browser',
                surfaceId: record.surfaceId
            },
            resolve: () => {
                const current = registry?.get(record.surfaceId);
                const guest = current?.guest;
                if (current !== record
                    || !record.shared
                    || !record.ownerKey
                    || record.ownerKey.isDestroyed?.()
                    || !guest
                    || guest.isDestroyed?.()
                    || !guest.mainFrame) {
                    return null;
                }
                // Electron 43 accepts a WebFrameMain here, so Chromium captures
                // the guest directly instead of copying bitmaps through JS.
                return {
                    video: guest.mainFrame,
                    // A WebFrameMain captures this guest's audio only. The
                    // "loopback" alternative captures unrelated system audio.
                    audio: guest.mainFrame,
                    // Capturing a frame mutes it locally by default; the owner
                    // remains a participant in this shared browser.
                    enableLocalEcho: true
                };
            }
        });
        return { prepared: true, attached: true };
    });

    ipcMain.handle('grid:browser-surface-shared-input', async (event, payload = {}) => {
        const record = resolve(event, payload.surfaceId);
        if (!record.shared
            || payload.shareId !== record.shareId
            || payload.shareGeneration !== record.shareGeneration) {
            return { accepted: false, reason: 'wrong-session' };
        }
        const envelope = payload.envelope;
        const actor = envelope?.actor;
        if (!isSharedBrowserActorId(actor)) {
            return { accepted: false, reason: 'invalid-actor' };
        }
        if (!isSharedBrowserOpaqueId(envelope?.inputGeneration)) {
            return { accepted: false, reason: 'invalid-input-generation' };
        }
        const parsed = record.sharedInputGate.accept(envelope, {
            shareId: record.shareId,
            generation: record.shareGeneration,
            actor,
            inputGeneration: envelope.inputGeneration
        });
        if (!parsed.valid) return { accepted: false, reason: parsed.reason };
        try {
            const dispatched = await dispatchSharedGuestInput(record, parsed.input);
            return { accepted: dispatched === true };
        } catch (error) {
            console.warn('[Browser] Could not dispatch shared input:', error?.message || error);
            return { accepted: false, reason: 'dispatch-failed' };
        }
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
            if (record.shared) {
                throw new Error('Stop sharing before opening this page in another browser');
            }
            try {
                return popOutGuest(record, { url: payload.url || null });
            } catch (error) {
                throw new Error(error?.message || 'Could not open a browser window');
            }
        }
        // The full current address, for the one explicit user action that needs
        // it. Routine state pushes stay reduced to origin+pathname
        // (statePathFor) because that is where single-use tokens live and those
        // pushes feed records the renderer keeps — history, the session, placed
        // tabs. A bookmark is the user naming THIS page, and for a page whose
        // identity is in its query (a video, a search, a deep link) the reduced
        // form is simply the wrong destination. 'open-window' below already
        // hands the same value back for the same reason.
        if (payload.action === 'current-url') {
            return { url: sanitizeBrowserUrl(record.currentUrl || '') || null };
        }
        if (payload.action === 'open-window') {
            const target = sanitizeBrowserUrl(record.currentUrl || '')
                || sanitizeBrowserUrl(payload.url || '');
            if (!target) throw new Error('There is no page here to open in a browser window');
            if (!requestGuestWindow(record, target, { allowLocal: true })) {
                throw new Error(record.lastError || 'Could not open a browser window');
            }
            return { openedWindow: true, url: target };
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
                if (record.identityReady) {
                    guest.loadURL(url).catch(() => { /* did-fail-load reports it */ });
                }
                break;
            }
            case 'back': stepGuestHistory(record, -1); break;
            case 'forward': stepGuestHistory(record, 1); break;
            // Jump several steps at once, from the back/forward menus. The
            // index is Grid's own stack position, re-checked here rather than
            // trusted: the renderer's copy can be a frame stale, and the stack
            // it names is the same one the URL policy already governs.
            case 'go-history': {
                const index = Number(payload.index);
                if (!Number.isInteger(index)) break;
                if (index < 0 || index > record.history.length - 1) break;
                if (index === record.historyIndex) break;
                record.lastError = null;
                replayHistory(record, index);
                break;
            }
            case 'reload': record.lastError = null; guest.reload(); break;
            case 'stop': guest.stop(); break;
            case 'set-visible':
                // Deliberately does NOT mute any more. A hidden panel used to go
                // silent, on the reasoning that noise from nowhere is worse than
                // stopping the page — but B now hides the panel instead of closing
                // it, so that reasoning would silence a video every time it is put
                // away and back. A tab that is making noise says so and can be
                // muted from the tab strip, which is where every other browser
                // puts that control.
                //
                // A full screen only has to end if it is a REAL one: that covers
                // the whole Grid window, so a hidden panel would leave a page on
                // screen with nothing to dismiss it. A contained one is inside the
                // panel that just went away, and survives being put back.
                if (payload.visible === false && !record.fullscreenShim) {
                    exitGuestFullscreen(record);
                }
                break;
            case 'set-muted':
                guest.setAudioMuted(payload.muted === true);
                break;
            case 'find': {
                const query = typeof payload.query === 'string' ? payload.query.slice(0, 200) : '';
                if (!query) { guest.stopFindInPage('clearSelection'); break; }
                // Electron's `findNext` reads like "go to the next match" and means
                // the opposite: it is "begin a NEW finding session", true for the
                // first request and false to walk the matches of an existing one.
                // Taken literally — as this did, unexercised, before the panel grew
                // a find bar — the first search reports no matches at all, because
                // it continues a session that was never started. So the panel says
                // which it means and the translation lives here, once.
                guest.findInPage(query, {
                    forward: payload.forward !== false,
                    findNext: !payload.step
                });
                break;
            }
            case 'stop-find': guest.stopFindInPage('clearSelection'); break;
            // Grid's own way out of a page's full screen. The panel draws this
            // over the page precisely because the page is covering the panel's
            // chrome: the affordance for leaving must not be one the page owns.
            case 'exit-fullscreen': exitGuestFullscreen(record); break;
            case 'set-zoom': {
                const level = Number(payload.level);
                if (Number.isFinite(level)) guest.setZoomLevel(clampZoomLevel(level));
                break;
            }
            default: break;
        }
        pushState(record);
        return { attached: true };
    });

    ipcMain.handle('grid:browser-surface-destroy', (event, payload = {}) => {
        const record = resolve(event, payload.surfaceId);
        leaveGuestFullscreen(record, { push: false });
        registry.release(record.surfaceId);
        clearTimeout(record.realFullscreenTimer);
        const guest = record.guest;
        // Close the guest BEFORE restoring the flag. close() is asynchronous, so
        // restoring first left a live page able to ask for full screen at a
        // moment when nothing was containing it any more.
        if (guest && !guest.isDestroyed()) {
            try { guest.close(); } catch { /* already gone */ }
        }
        record.sharedInputGate?.clear?.();
        releaseSharedPartition(record);
        releaseEphemeralPartition(record);
        releaseWindowFullscreenContainment(record.ownerKey);
        return { destroyed: true };
    });

    // Verification hook for the hot-reload matrix: no ids, just a count.
    ipcMain.handle('grid:browser-surface-count', (event) => {
        const owner = authorizedGridWindow(event);
        if (!owner) throw new Error('Browser panel request is not authorized');
        return { count: registry.countForOwner(owner), total: registry.size };
    });

    // "Clear browsing data…": empty the active profile's persistent panel
    // jar and current incognito epoch, then reload that profile's live panel
    // guests so no page keeps rendering a session that no longer exists.
    // Window-authorized rather than surface-authorized on purpose: each jar is
    // shared by that profile's panels across windows, so no one surface owns
    // the operation. Other profiles and shared browsers are untouched.
    ipcMain.handle('grid:browser-clear-data', async (event) => {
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
    });
}

export function releaseBrowserPanelsForWindow(win) {
    if (!registry) return;
    const released = registry.releaseOwner(win);
    for (const record of released) {
        leaveGuestFullscreen(record, { push: false });
        clearTimeout(record.realFullscreenTimer);
        if (record.guest && !record.guest.isDestroyed()) record.guest.close();
        record.sharedInputGate?.clear?.();
        releaseSharedPartition(record);
    }
    releaseEphemeralPartitions(released);
    // The window is going away; drop its bookkeeping rather than leaving it as
    // a Map/Set key. No flag to restore — the window is closing — but the
    // fullscreen listener must come off before the window is destroyed.
    disarmFullscreenContainment(win);
    fullscreenGuests.delete(win);
    containedWindows.delete(win);
}

export function releaseBrowserPanelGeneration(win, generation) {
    if (!registry) return;
    const released = registry.releaseGeneration(win, generation);
    for (const record of released) {
        leaveGuestFullscreen(record, { push: false });
        clearTimeout(record.realFullscreenTimer);
        if (record.guest && !record.guest.isDestroyed()) record.guest.close();
        record.sharedInputGate?.clear?.();
        releaseSharedPartition(record);
    }
    releaseEphemeralPartitions(released);
    // A reloading renderer keeps its window, so the flag must come back if it
    // has no panels left — otherwise reloading Grid once would cost the window
    // its OS fullscreen for the rest of the session.
    releaseWindowFullscreenContainment(win);
}
