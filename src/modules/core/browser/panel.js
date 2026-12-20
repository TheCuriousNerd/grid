// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// The browser panel's chrome: tab strip, toolbar, home page, history and the
// full-screen layout. One panel owns several tabs, and each tab is its own
// main-process surface — its own guest, its own cookie-jar-shared session and
// its own back/forward stack — so nothing here has authority over a page beyond
// the opaque surface ids main handed it.
//
// Two measured facts shape the whole file:
//
//   * Hiding a tab with `display:none` on its host div keeps the guest alive.
//     Measured on Electron 43: the guest was not destroyed, no re-attach
//     happened, the document kept its identity and its timers kept running,
//     while requestAnimationFrame paused — which is exactly what a background
//     tab should cost. So tabs are N mounted guests, one shown.
//   * A page's full screen cannot be contained by CSS (see
//     electron/browser-fullscreen.js). The guest answers the Fullscreen API
//     itself and fills its own viewport, so the panel makes that viewport the
//     whole 2D window by taking its chrome out of the flow.

import {
    BOOKMARKS_BAR_MODES,
    MAX_BOOKMARKS,
    MAX_PANEL_TABS,
    NEW_TAB_MODES,
    STARTUP_MODES,
    addBookmark,
    clearBookmarks,
    forgetPlacedTabs,
    moveBookmark,
    onBrowserRecordsChanged,
    PANEL_ZOOM_STEP,
    clampPanelZoom,
    formatZoomPercent,
    readBookmarks,
    readBrowserSettings,
    readBrowsingHistory,
    readHomeUrl,
    readHostZoom,
    readSearchUrl,
    recordBrowsingHistory,
    clearBrowsingHistory,
    rememberHostZoom,
    removeBookmark,
    renameBookmark,
    writeBrowserSettings,
    writeHomeUrl,
    writePanelSession,
    writePlacedTabs
} from './store.js';
import { getMediaVolume, onMediaVolumeChanged } from '../../../core/mediaVolume.js';
import {
    CUSTOM_SEARCH_ENGINE_ID,
    DEFAULT_START_URL,
    SEARCH_ENGINES,
    hostOfPanelUrl,
    isSignInFlowUrl,
    labelForUrl,
    normalizeWebUrl,
    resolveBrowserInput
} from './urls.js';
import { appendIconLabel, renderIconValue, setGridIcon } from '../ui/icons/GridIcon.js';

let nextHostId = 1;
let nextTabId = 1;

const BAR_BG = '#181d24';
// Long enough to be read, short enough not to sit on the page.
const LEAVE_FULLSCREEN_FADE_MS = 1300;
// The grab bar along the top of a full-screen panel. The page is inset by exactly
// this much while it shows, which is not cosmetic: see the drag strip below.
// Used only when the window's own title-bar height cannot be measured, as under a
// stub DOM. A real window reports its own.
const FALLBACK_GRIP_HEIGHT = 33;
const BUTTON_CSS = 'flex:none;padding:5px 0;border:1px solid #2a3138;border-radius:6px;' +
    'background:#1f252d;color:#cfd8e3;cursor:pointer;line-height:1;';
const CHROME_MENU_WIDTH = 210;
const CHROME_MENU_MARGIN = 4;
// A bookmark chip is a strip of text, so it needs a ceiling or one long page
// title takes the whole bar.
const BOOKMARK_CHIP_MAX_WIDTH = 160;
// The zoom levels the Settings page offers as a default. Exponents of 1.2, so
// these land on the percentages Chromium's own menu shows.
const DEFAULT_ZOOM_CHOICES = Object.freeze([-2, -1, 0, 1, 2, 3]);
// One full scrub is deliberately a useful adjustment rather than the entire
// 25%-500% domain. The thumb springs back to center, so the gesture can be
// repeated without losing fine control.
const ZOOM_SCRUB_LEVEL_SPAN = PANEL_ZOOM_STEP * 4;

export function navButton(doc, label, title, { width = 26 } = {}) {
    const button = doc.createElement('button');
    button.type = 'button';
    renderIconValue(button, label, { size: 16 });
    button.title = title;
    button.setAttribute('aria-label', title);
    button.style.cssText = `width:${width}px;${BUTTON_CSS}`;
    return button;
}

function relativeTime(at) {
    const seconds = Math.max(0, Math.round((Date.now() - at) / 1000));
    if (seconds < 60) return 'just now';
    const minutes = Math.round(seconds / 60);
    if (minutes < 60) return `${minutes} min ago`;
    const hours = Math.round(minutes / 60);
    if (hours < 24) return `${hours} h ago`;
    return `${Math.round(hours / 24)} d ago`;
}

/**
 * Panel body backed by real browser guests. The guest elements themselves are
 * built by the Electron preload inside closed shadow roots on the host divs
 * below, so nothing here — and nothing else in the renderer — ever holds a
 * reference to one. This function produces the boxes they live in, plus chrome
 * driven entirely by main-process state.
 */
export function buildBrowserGuestContent(
    params = {},
    doc = globalThis.document,
    bridge = globalThis.gridDesktop,
    options = {}
) {
    const sharedMode = options.shared === true;
    const container = doc.createElement('div');
    container.style.cssText = 'display:flex;flex-direction:column;width:100%;height:100%;min-height:0;';

    // Everything the page must be able to cover when it goes full screen.
    const chrome = doc.createElement('div');
    // Positioned so the home-page menu below can sit under its own button.
    chrome.style.cssText = 'display:flex;flex-direction:column;flex:none;min-width:0;position:relative;';

    const tabStrip = doc.createElement('div');
    tabStrip.style.cssText = 'display:flex;flex:none;gap:4px;padding:5px 6px 0;background:' +
        BAR_BG + ';overflow-x:auto;scrollbar-width:none;';
    tabStrip.setAttribute('role', 'tablist');

    const bar = doc.createElement('div');
    bar.style.cssText = `display:flex;flex:none;gap:6px;padding:6px;background:${BAR_BG};`;

    const back = navButton(doc, 'grid:chevronLeft', 'Back');
    const forward = navButton(doc, 'grid:chevronRight', 'Forward');
    const reload = navButton(doc, 'grid:refresh', 'Reload');
    const home = navButton(doc, 'grid:home', 'Home — right-click for home page options');
    back.disabled = true;
    forward.disabled = true;

    const address = doc.createElement('input');
    address.type = 'text';
    address.spellcheck = false;
    address.placeholder = 'Search or enter a web address';
    address.style.cssText = 'flex:1;min-width:0;padding:5px 10px;border:1px solid #2a3138;' +
        'border-radius:12px;background:#0d1116;color:#e8eef5;font-size:12px;outline:none;';

    // An arrow rather than the word "Go": every other control on this row is an
    // icon, and the row has to stay narrow enough for a panel dragged small.
    const go = navButton(doc, 'grid:arrowRight', 'Go');

    // The star sits with the address it acts on. A shared browser has none:
    // its session is temporary and its window is public, so a private list of
    // pages has no business being reachable from it.
    const bookmarkButton = navButton(doc, 'grid:star', 'Bookmark this page');
    bookmarkButton.style.display = sharedMode ? 'none' : '';

    const shareLive = navButton(
        doc,
        sharedMode ? 'LIVE' : 'grid:share',
        sharedMode ? 'Live browser sharing is on' : 'Share this page live',
        { width: sharedMode ? 42 : 26 }
    );
    const allowControl = navButton(
        doc,
        'View',
        'View only — remote control is off',
        { width: 46 }
    );
    // Everything that is not navigation or the address lives behind one ⋯ menu
    // on the right — find, history, zoom, incognito, the desktop-browser
    // handoff and clearing data — so the toolbar row stays as narrow as the
    // panel can be dragged.
    const menuButton = navButton(doc, 'grid:menu', 'Browser menu');

    bar.append(back, forward, reload, home, address, go, bookmarkButton,
        shareLive, allowControl, menuButton);
    allowControl.style.display = sharedMode ? '' : 'none';

    // The bookmarks bar, directly under the address it is navigated from.
    // Horizontally scrollable rather than wrapping, so the page below never
    // loses height to a bar that grew a second row.
    const bookmarksBar = doc.createElement('div');
    bookmarksBar.style.cssText = 'display:none;flex:none;align-items:center;gap:4px;' +
        `padding:0 6px 5px;background:${BAR_BG};overflow-x:auto;scrollbar-width:none;`;
    bookmarksBar.setAttribute('role', 'toolbar');
    bookmarksBar.setAttribute('aria-label', 'Bookmarks');

    // Find on page. The main process has had findInPage and its match counts all
    // along with nothing in the renderer to reach them.
    const findRow = doc.createElement('div');
    findRow.style.cssText = `display:none;flex:none;gap:6px;padding:0 6px 6px;background:${BAR_BG};`;
    const findInput = doc.createElement('input');
    findInput.type = 'text';
    findInput.spellcheck = false;
    findInput.placeholder = 'Find on page';
    findInput.style.cssText = 'flex:1;min-width:0;padding:4px 10px;border:1px solid #2a3138;' +
        'border-radius:12px;background:#0d1116;color:#e8eef5;font-size:12px;outline:none;';
    const findCount = doc.createElement('span');
    findCount.style.cssText = 'flex:none;align-self:center;min-width:56px;text-align:right;' +
        'color:#8b97a6;font:11px system-ui,sans-serif;font-variant-numeric:tabular-nums;';
    const findPrev = navButton(doc, 'grid:chevronLeft', 'Previous match');
    const findNext = navButton(doc, 'grid:chevronRight', 'Next match');
    const findClose = navButton(doc, 'grid:close', 'Close find');
    findRow.append(findInput, findCount, findPrev, findNext, findClose);

    const status = doc.createElement('div');
    status.style.cssText = 'flex:none;padding:0 8px 6px;background:' + BAR_BG + ';color:#f88;' +
        'font-size:11px;display:none;';

    chrome.append(tabStrip, bar, bookmarksBar, findRow, status);

    // The tab hosts stack here; exactly one is displayed.
    const stack = doc.createElement('div');
    stack.style.cssText = 'flex:1;min-height:0;position:relative;background:#fff;';

    // Grid's own way out of a page's full screen. It has to be Grid's, drawn
    // over the page: while the page covers the panel, an affordance the page
    // owns is no affordance at all.
    const leaveFullscreen = doc.createElement('button');
    leaveFullscreen.type = 'button';
    appendIconLabel(leaveFullscreen, 'minimize', 'Leave full screen (Esc)', { size: 16 });
    leaveFullscreen.title = 'Leave full screen';
    leaveFullscreen.style.cssText = 'position:absolute;top:10px;right:10px;z-index:9;display:none;' +
        'padding:6px 10px;border:1px solid rgba(255,255,255,0.25);border-radius:8px;' +
        'background:rgba(12,15,20,0.72);color:#e8eef5;font:12px system-ui,sans-serif;' +
        'cursor:pointer;backdrop-filter:blur(4px);opacity:1;' +
        'transition:opacity 220ms ease;';

    // The corner the button lives in, kept as a target after the button itself has
    // faded. Pointer events over a page never reach this document — the guest
    // consumes them — so a plain mouseover on the page cannot bring the button
    // back; something of Grid's has to be sitting above the guest to be entered.
    // Transparent and only as big as the button's reach, so it costs the page
    // nothing anywhere else.
    const fullscreenHotspot = doc.createElement('div');
    fullscreenHotspot.style.cssText = 'position:absolute;top:0;right:0;width:220px;height:64px;' +
        'z-index:8;display:none;background:transparent;';

    // One full-panel overlay, shown for whichever of History, Bookmarks or
    // Settings was asked for. They are mutually exclusive by construction: each
    // covers the page completely, so two at once could only read as a stuck one.
    const overlay = doc.createElement('div');
    overlay.style.cssText = 'position:absolute;inset:0;z-index:7;display:none;' +
        'flex-direction:column;background:#11151b;color:#e8eef5;font:12px system-ui,sans-serif;';

    stack.append(overlay, fullscreenHotspot, leaveFullscreen);
    container.append(chrome, stack);

    const panel = {
        tabs: [],
        activeId: null,
        // Signing in and keeping it is what a browser does, so persistence is
        // the default; forgetting is the deliberate act, chosen per tab with an
        // incognito tab. A module may still ask for an ephemeral panel with
        // `persist: false`, which opens every tab incognito.
        persist: !sharedMode && params.persist !== false,
        shareEnabled: sharedMode,
        allowControl: false,
        fullscreen: false,
        contained: false,
        trusted: false
    };

    // Read once and refreshed when something writes them, so the paths that run
    // on every main-process state push never touch storage. A write from
    // ANOTHER panel arrives the same way, which is what keeps one profile's
    // panels from disagreeing about the bookmarks bar or the search engine.
    let settings = readBrowserSettings();
    // Cached for the same reason, and refreshed the same way: the star's state
    // is part of the toolbar, and the toolbar is re-synced on every push.
    let bookmarks = readBookmarks();
    const bookmarkFor = (url) => bookmarks.find((entry) => entry.url === url) || null;

    // ----------------------------------------------------------------- tabs
    const activeTab = () => panel.tabs.find((tab) => tab.id === panel.activeId) || null;

    const send = (tab, action, payload) => {
        if (!tab?.surfaceId) return;
        bridge.browserPanel.command(tab.surfaceId, action, payload).catch(() => {
            // Main reports the failure through the state channel.
        });
    };

    // A guest exposes mute and nothing else — Electron gives the renderer no
    // way to attenuate a page — so Settings → Hardware → Sound can only silence browser
    // panels, and it does that at zero. The tab strip's own 🔇 stays the
    // per-tab control, which is why the two intents are tracked separately:
    // tab.muted is what the user asked for and what the strip shows, while
    // the guest is muted for either reason.
    let mediaSilenced = getMediaVolume() === 0;
    const applyTabMute = (tab) => send(tab, 'set-muted', { muted: tab.muted || mediaSilenced });
    const toggleTabMute = (tab) => {
        tab.muted = !tab.muted;
        applyTabMute(tab);
        renderTabs();
    };
    const stopWatchingMediaVolume = onMediaVolumeChanged((level) => {
        const silenced = level === 0;
        if (silenced === mediaSilenced) return;
        mediaSilenced = silenced;
        for (const tab of panel.tabs) applyTabMute(tab);
    });

    // Where this panel's open pages are remembered: against its anchor entity
    // while placed in the world, otherwise as "the last desktop panel", which is
    // what reopening with B restores.
    let scope = options.entityId || null;
    let persistTimer = null;
    let released = false;
    const captureSession = () => {
        if (sharedMode) return null;
        // Only tabs with an address can be restored, so the active index has to be
        // counted among those — against the full list it points at the wrong page
        // whenever an earlier tab is still on its empty address bar. Incognito
        // tabs are never written: an address that survives the tab in a
        // localStorage record is exactly what incognito promises not to leave.
        // Sign-in pages are never written either — a login flow cannot be
        // resumed from a stored address, so restoring one can only re-show a
        // dead flow's error page.
        const restorable = panel.tabs.filter((tab) => tab.url && !tab.incognito
            && !isSignInFlowUrl(tab.url));
        // Which of those to reopen on. When the active tab is itself one that
        // is never written — an incognito tab, or one parked on a sign-in
        // page — falling back to index 0 would silently reshuffle the panel:
        // merely switching to an incognito tab would make a restart reopen on
        // the FIRST tab rather than where the user was working. So the nearest
        // restorable tab before the active one stands in for it.
        const activePosition = panel.tabs.findIndex((tab) => tab.id === panel.activeId);
        let activeIndex = restorable.findIndex((tab) => tab.id === panel.activeId);
        if (activeIndex === -1) {
            activeIndex = 0;
            for (const [index, tab] of restorable.entries()) {
                if (panel.tabs.indexOf(tab) < activePosition) activeIndex = index;
            }
        }
        return { tabs: restorable.map((tab) => tab.url), activeIndex };
    };
    const writeSession = () => {
        const session = captureSession();
        if (!session) return;
        if (scope) {
            writePlacedTabs(scope, session);
            return;
        }
        writePanelSession(session);
    };

    // Releasing a tab's guest. A surface whose create() is still in flight has no
    // id here yet, and one that never attaches has no detach time to expire from
    // either — so a tab closed in that window would strand a live guest in the
    // main process for the life of the window. Waiting for the id is the only way
    // to hand it back.
    const releaseTabSurface = async (tab) => {
        tab.unsubscribe?.();
        tab.unsubscribe = null;
        tab.unsubscribeOpenTab?.();
        tab.unsubscribeOpenTab = null;
        tab.unsubscribePageActivated?.();
        tab.unsubscribePageActivated = null;
        if (!tab.surfaceId) {
            try {
                const surface = await tab.ready;
                tab.surfaceId = surface?.surfaceId || null;
            } catch {
                return; // create() failed, so there is nothing to release
            }
        }
        if (!tab.surfaceId) return;
        const id = tab.surfaceId;
        tab.surfaceId = null;
        try { await bridge.browserPanel.destroy(id); } catch { /* already gone */ }
    };
    // Throttled: the first visit lands at once, then at most one write per window,
    // so a page calling pushState in a loop cannot spend the renderer's time
    // rewriting this record or push every real page out of it.
    let historyTimer = null;
    let pendingVisit = null;
    const rememberVisit = (entry) => {
        // Turning history off stops new entries; what is already stored stays
        // until it is cleared, which is the user's own separate decision.
        if (!settings.saveHistory) return;
        if (historyTimer) { pendingVisit = entry; return; }
        recordBrowsingHistory(entry);
        historyTimer = setTimeout(() => {
            historyTimer = null;
            const next = pendingVisit;
            pendingVisit = null;
            if (next) rememberVisit(next);
        }, 400);
    };

    const persistSession = () => {
        if (sharedMode) return;
        clearTimeout(persistTimer);
        // Debounced: state arrives on every in-page navigation and loading
        // toggle, and this is a localStorage write.
        persistTimer = setTimeout(writeSession, 400);
    };
    const flushSession = () => {
        if (sharedMode) return;
        clearTimeout(persistTimer);
        persistTimer = null;
        writeSession();
    };

    // Main pushes state on every loading toggle and in-page navigation, and the
    // strip is rebuilt from scratch, so it is only rebuilt when something it
    // actually shows changed — otherwise a tab's hover and the pointer's grip on
    // its close button would be dropped several times a second.
    let stripSignature = null;
    // The live chip element per tab, and the trailing + button, so a drag can move
    // a node without rebuilding the strip — a rebuild would destroy the element the
    // pointer is captured on and end the gesture.
    const chipsByTab = new Map();
    let newTabButton = null;
    let drag = null;

    const endDrag = (event) => {
        if (!drag) return;
        if (event?.pointerId !== undefined && drag.pointerId !== undefined
            && event.pointerId !== drag.pointerId) return;
        const { chip, moved } = drag;
        chip.style.opacity = '';
        chip.style.cursor = '';
        drag = null;
        if (!moved) {
            if (stripSignature === null) renderTabs();
            return;
        }
        // Rebuild once, so aria-selected and the rest are consistent again, and
        // remember the new order.
        stripSignature = null;
        renderTabs();
        persistSession();
    };

    // Which slot is the pointer over? Compared against the midpoints of the other
    // chips, which is what makes a drag feel like it swaps as you cross a tab.
    const dragTo = (clientX) => {
        const from = panel.tabs.findIndex((tab) => tab.id === drag.id);
        if (from === -1) return;
        let to = from;
        for (const [index, tab] of panel.tabs.entries()) {
            if (tab.id === drag.id) continue;
            const rect = chipsByTab.get(tab.id)?.getBoundingClientRect?.();
            if (!rect?.width) continue;
            const middle = rect.left + rect.width / 2;
            if (index < from && clientX < middle) to = Math.min(to, index);
            else if (index > from && clientX > middle) to = Math.max(to, index);
        }
        if (to === from) return;
        const [moving] = panel.tabs.splice(from, 1);
        panel.tabs.splice(to, 0, moving);
        const after = panel.tabs[to + 1];
        tabStrip.insertBefore(drag.chip, (after && chipsByTab.get(after.id)) || newTabButton);
    };

    const moveDrag = (event) => {
        if (!drag) return;
        if (event?.pointerId !== undefined && drag.pointerId !== undefined
            && event.pointerId !== drag.pointerId) return;
        // A few pixels of slack, so a click on a tab stays a click.
        if (!drag.moved && Math.abs((event.clientX ?? 0) - drag.startX) < 5) return;
        if (!drag.moved) {
            drag.moved = true;
            drag.chip.style.opacity = '0.6';
            drag.chip.style.cursor = 'grabbing';
        }
        dragTo(event.clientX ?? 0);
    };

    // Pointer capture is reliable in an ordinary desktop panel, while placed
    // windows may receive forwarded pointer events whose synthetic pointer cannot
    // be captured. Document listeners cover both paths. The chip listeners below
    // remain as a fallback for the deliberately small DOM used by focused tests.
    const moveDragFromDocument = (event) => moveDrag(event);
    const endDragFromDocument = (event) => endDrag(event);
    doc.addEventListener('pointermove', moveDragFromDocument, true);
    doc.addEventListener('pointerup', endDragFromDocument, true);
    doc.addEventListener('pointercancel', endDragFromDocument, true);

    const moveTabBy = (tab, delta) => {
        const from = panel.tabs.findIndex((candidate) => candidate.id === tab.id);
        const to = Math.min(panel.tabs.length - 1, Math.max(0, from + delta));
        if (from === -1 || to === from) return false;
        const [moving] = panel.tabs.splice(from, 1);
        panel.tabs.splice(to, 0, moving);
        stripSignature = null;
        renderTabs();
        persistSession();
        return true;
    };

    const renderTabs = () => {
        const signature = panel.tabs.map((tab) => [tab.id, tab.title || labelForUrl(tab.url),
            tab.loading ? 1 : 0, tab.id === panel.activeId ? 1 : 0,
            tab.audible ? 1 : 0, tab.muted ? 1 : 0, tab.incognito ? 1 : 0].join(' ')).join('\n');
        if (signature === stripSignature) return;
        // Main may report a title/loading change in the middle of a gesture.
        // Replacing the captured chip would cancel that drag, so defer the rebuild
        // until endDrag() performs one with the final state and order.
        if (drag) {
            stripSignature = null;
            return;
        }
        stripSignature = signature;
        const nodes = panel.tabs.map((tab) => {
            const chip = doc.createElement('div');
            const active = tab.id === panel.activeId;
            chip.setAttribute('role', 'tab');
            chip.setAttribute('aria-selected', String(active));
            // An incognito tab wears its jar on the chip — violet, with the
            // glasses — so which tabs will be forgotten is never a surprise.
            const activeBg = tab.incognito ? '#1a1226' : '#0d1116';
            const idleBg = tab.incognito ? '#221a30' : '#151a21';
            chip.style.cssText = 'display:flex;align-items:center;gap:4px;flex:0 1 auto;' +
                'min-width:0;max-width:180px;padding:4px 6px;border:1px solid ' +
                `${tab.incognito ? '#43325e' : '#2a3138'};` +
                'border-bottom:none;border-radius:6px 6px 0 0;cursor:pointer;font-size:11px;' +
                'user-select:none;touch-action:none;' +
                `background:${active ? activeBg : idleBg};color:${active ? '#e8eef5' : '#9aa7b6'};`;
            chip.title = tab.incognito
                ? 'Incognito tab — nothing is saved; drag to reorder; right-click for tab options'
                : 'Drag to reorder; right-click for tab options';

            if (tab.incognito) {
                const mark = doc.createElement('span');
                setGridIcon(mark, 'visibilityOff', { size: 14 });
                mark.setAttribute('aria-hidden', 'true');
                mark.style.cssText = 'flex:none;font-size:10px;line-height:14px;';
                chip.appendChild(mark);
            }

            const label = doc.createElement('span');
            label.textContent = tab.loading && !tab.title
                ? 'Loading…'
                : (tab.title || labelForUrl(tab.url, tab.incognito ? 'Incognito tab' : 'New tab'));
            label.title = tab.url || (tab.incognito ? 'Incognito tab' : 'New tab');
            label.style.cssText = 'flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;' +
                'white-space:nowrap;';
            chip.appendChild(label);

            // Which tab is making noise, and the way to stop it without hunting
            // through the page for a pause button. Shown while a tab is audible or
            // for as long as it stays muted, so unmuting is always possible.
            if (tab.audible || tab.muted) {
                const sound = doc.createElement('button');
                sound.type = 'button';
                setGridIcon(sound, tab.muted ? 'volumeOff' : 'volume', { size: 14 });
                sound.title = tab.muted ? 'Unmute this tab' : 'Mute this tab';
                sound.setAttribute('aria-label', sound.title);
                sound.setAttribute('aria-pressed', String(tab.muted));
                sound.style.cssText = 'flex:none;width:16px;height:16px;padding:0;border:none;' +
                    'border-radius:4px;background:transparent;color:inherit;cursor:pointer;' +
                    'font-size:10px;line-height:14px;';
                // Without this boundary, the chip captures the pointer and
                // Chromium retargets the release/click away from the button.
                sound.addEventListener('pointerdown', (event) => event.stopPropagation());
                sound.addEventListener('click', (event) => {
                    event.stopPropagation();
                    toggleTabMute(tab);
                });
                chip.appendChild(sound);
            }

            const close = doc.createElement('button');
            close.type = 'button';
            setGridIcon(close, 'close', { size: 14 });
            close.title = 'Close tab';
            close.setAttribute('aria-label', `Close ${label.textContent}`);
            close.style.cssText = 'flex:none;width:16px;height:16px;padding:0;border:none;' +
                'border-radius:4px;background:transparent;color:inherit;cursor:pointer;' +
                'font-size:13px;line-height:14px;';
            close.addEventListener('pointerdown', (event) => event.stopPropagation());
            close.addEventListener('click', (event) => {
                event.stopPropagation();
                void closeTab(tab.id);
            });
            chip.appendChild(close);

            chip.addEventListener('click', () => activateTab(tab.id));

            // Reordering. Pointer events rather than HTML drag-and-drop: a placed
            // panel lives under a CSS 3D transform, where native drag is unreliable
            // and its drag image is drawn in the wrong place, while pointer
            // coordinates stay correct.
            chip.addEventListener('pointerdown', (event) => {
                if (event.button !== 0) return;
                // Buttons own their gestures. This is defensive in addition to
                // their stopPropagation() handlers, so future tab controls do not
                // silently inherit the same pointer-capture bug.
                if (event.target?.tagName === 'BUTTON') return;
                event.preventDefault();
                drag = {
                    id: tab.id,
                    chip,
                    pointerId: event.pointerId,
                    startX: event.clientX ?? 0,
                    moved: false
                };
                try { chip.setPointerCapture?.(event.pointerId); } catch { /* synthetic event */ }
            });
            chip.addEventListener('pointermove', moveDrag);
            chip.addEventListener('pointerup', endDrag);
            chip.addEventListener('pointercancel', endDrag);
            chip.addEventListener('contextmenu', (event) => {
                event.preventDefault();
                event.stopPropagation();
                openTabMenu(tab, chip);
            });
            // Middle-click closes, as everywhere else tabs exist.
            chip.addEventListener('auxclick', (event) => {
                if (event.button !== 1) return;
                event.preventDefault();
                void closeTab(tab.id);
            });
            chipsByTab.set(tab.id, chip);
            return chip;
        });
        for (const id of [...chipsByTab.keys()]) {
            if (!panel.tabs.some((tab) => tab.id === id)) chipsByTab.delete(id);
        }

        const capped = panel.tabs.length >= MAX_PANEL_TABS;
        const newTab = doc.createElement('button');
        newTab.type = 'button';
        setGridIcon(newTab, 'plus', { size: 15 });
        newTab.title = capped
            ? `A panel holds up to ${MAX_PANEL_TABS} tabs`
            : 'New tab — right-click for a new incognito tab';
        newTab.setAttribute('aria-label', 'New tab');
        newTab.disabled = capped;
        newTab.style.cssText = 'flex:none;width:24px;padding:4px 0;margin-left:2px;border:none;' +
            'border-radius:6px;background:transparent;color:#9aa7b6;cursor:pointer;font-size:14px;' +
            'line-height:1;';
        newTab.addEventListener('click', () => { void openTab({ url: newTabUrl(), activate: true }); });
        newTab.addEventListener('contextmenu', (event) => {
            event.preventDefault();
            event.stopPropagation();
            openIncognitoTab();
        });
        newTabButton = newTab;
        nodes.push(newTab);
        tabStrip.replaceChildren(...nodes);
    };

    const syncToolbar = () => {
        const tab = activeTab();
        back.disabled = !tab?.canGoBack;
        forward.disabled = !tab?.canGoForward;
        setGridIcon(reload, tab?.loading ? 'close' : 'refresh', { size: 16 });
        reload.title = tab?.loading ? 'Stop' : 'Reload';
        reload.setAttribute('aria-label', reload.title);
        if (tab && doc.activeElement !== address) address.value = tab.url || '';
        // The address bar shares the tab's telling: violet means this page is
        // in the incognito jar.
        address.style.background = tab?.incognito ? '#160f20' : '#0d1116';
        address.style.borderColor = tab?.incognito ? '#43325e' : '#2a3138';
        address.title = tab?.incognito
            ? 'Incognito tab — history and sign-ins are not saved'
            : '';

        const fullscreenNote = panel.fullscreen
            ? (panel.contained
                ? 'Full screen — press Escape to leave'
                : 'Full screen fills the Grid window — press Escape to leave')
            : '';
        status.textContent = tab?.error || fullscreenNote;
        status.style.color = tab?.error ? '#f88' : '#8b97a6';
        status.style.display = (tab?.error || fullscreenNote) ? 'block' : 'none';

        // The star describes the address above, and the bookmarks bar can be
        // set to appear only on some pages, so both belong to this sync.
        syncBookmarkChrome();
    };

    // A page in full screen fills its guest's viewport, and the guest's viewport
    // is this panel — so the panel becomes the whole 2D window by lifting its
    // content out of the window body and over the title bar. Deliberately not
    // touching the window element itself: an inline transform on it is what
    // WindowManager uses elsewhere to mean "this window is placed in the world".
    // The button announces itself, then gets out of the way — it sits over the
    // page, and a permanent one is just clutter. It stays put in one case: when
    // Grid could not tie this full screen to a gesture, because then it is the only
    // sign that a page hid the panel's toolbar on its own.
    let fadeTimer = null;
    const showLeaveButton = ({ fade = true } = {}) => {
        clearTimeout(fadeTimer);
        leaveFullscreen.style.display = 'block';
        leaveFullscreen.style.opacity = '1';
        leaveFullscreen.style.pointerEvents = 'auto';
        if (!fade) return;
        fadeTimer = setTimeout(() => {
            leaveFullscreen.style.opacity = '0';
            // Not display:none — the fade should be visible, and a button that
            // cannot be clicked while invisible is what the hotspot is for.
            leaveFullscreen.style.pointerEvents = 'none';
        }, LEAVE_FULLSCREEN_FADE_MS);
    };

    // Full screen takes the whole window except its title bar, and leaving that bar
    // alone is what keeps the window movable.
    //
    // A drag cannot be handed over from inside the window's body. Measured with a
    // panel in full screen: a press on an overlay of the panel's own does reach it —
    // the handler runs — and then every move goes to the guest, so the window never
    // follows. True with mouse events and with pointer events, with and without
    // pointer capture, and whether or not the overlay overlaps the guest. What
    // decides it is CLEARANCE from the guest: pressing 6px above the guest's top
    // edge loses the drag, 9px keeps it, and the window's own title bar sits 16px
    // clear. So the panel does not cover the title bar and does not try to replace
    // it — the bar stays exactly as it is, with its buttons, and the page takes
    // everything below it.
    const applyFullscreen = (on) => {
        // The body's offset inside the window IS the title bar's height, so this
        // needs nothing from core.ui.
        const barHeight = (on && container.parentNode?.offsetTop) || FALLBACK_GRIP_HEIGHT;
        if (on) {
            container.style.position = 'absolute';
            container.style.inset = '0';
            container.style.top = `${barHeight}px`;
            // The panel is sized by its own width/height at 100% normally, and that
            // wins over the inset while positioned — which pushed the page past the
            // bottom of the window by exactly the height of the title bar, with the
            // overflow clipped and simply missing. The insets are the size here.
            container.style.width = 'auto';
            container.style.height = 'auto';
            container.style.zIndex = '6';
            chrome.style.display = 'none';
            fullscreenHotspot.style.display = 'block';
            showLeaveButton({ fade: panel.trusted });
        } else {
            clearTimeout(fadeTimer);
            container.style.position = '';
            container.style.inset = '';
            container.style.top = '';
            // Back to filling the window body, which is what it does when the page
            // is not covering everything.
            container.style.width = '100%';
            container.style.height = '100%';
            container.style.zIndex = '';
            chrome.style.display = 'flex';
            fullscreenHotspot.style.display = 'none';
            leaveFullscreen.style.display = 'none';
        }
    };

    const applyState = (tab, state) => {
        // Every value here is computed in the main process from the live guest.
        // The address in particular must never echo what was typed: a panel
        // shares a window — and when placed, a compositing surface — with Grid's
        // own chrome, so a stale address left on screen is a spoofing surface.
        const previousUrl = tab.url;
        const previousTitle = tab.title;
        const wasLoading = tab.loading;
        if (typeof state.url === 'string') tab.url = state.url;
        tab.title = typeof state.title === 'string' ? state.title : '';
        tab.loading = !!state.loading;
        tab.canGoBack = !!state.canGoBack;
        tab.canGoForward = !!state.canGoForward;
        // Main's walkable stack, already reduced to origin+pathname, for the
        // back/forward menus. Absent in older state payloads, so default.
        tab.backEntries = Array.isArray(state.backEntries) ? state.backEntries : [];
        tab.forwardEntries = Array.isArray(state.forwardEntries) ? state.forwardEntries : [];
        tab.error = state.error || null;
        tab.findMatches = state.findMatches || 0;
        tab.findActive = state.findActive || 0;
        tab.audible = state.audible === true;
        // While the device level silences every panel, the guest is muted for
        // a reason the tab strip does not represent, so reading its mute back
        // would show — and then toggle — an intent the user never expressed.
        if (!mediaSilenced) tab.muted = state.muted === true;
        if (Number.isFinite(state.zoom)) tab.zoom = state.zoom;

        // What level this host should be at. A site's own remembered level wins;
        // a site with none gets the default from Settings, which is 100% unless
        // it was changed — so with the default setting this behaves exactly as
        // it always did.
        //
        // Asserting it is deliberately event-driven rather than continuous.
        // Measured on Electron 43: a level set while a document is loading is
        // discarded — Chromium re-initializes a guest's zoom from the session as
        // the page comes up, so the default arrived and was then thrown away —
        // while a level set on an idle page sticks. So it is asserted once when
        // the address changes and once more when loading finishes, and never on
        // the pushes in between, which arrive several times a second and would
        // both fight the user and re-enter through main's own state push.
        const nextHost = hostOfPanelUrl(tab.url);
        const navigated = tab.url !== previousUrl;
        const finishedLoading = wasLoading && !tab.loading;
        const assertZoom = () => {
            if (!Number.isFinite(tab.zoomIntent) || tab.zoomIntent === tab.zoom) return;
            tab.zoom = tab.zoomIntent;
            send(tab, 'set-zoom', { level: tab.zoomIntent });
        };
        if (nextHost && (navigated || nextHost !== tab.zoomHost)) {
            tab.zoomHost = nextHost;
            const stored = readHostZoom(nextHost);
            tab.zoomIntent = stored === null ? settings.defaultZoom : stored;
            assertZoom();
        } else if (nextHost && finishedLoading) {
            assertZoom();
        } else if (nextHost && !tab.loading && Number.isFinite(tab.zoomIntent)
            && tab.zoom !== tab.zoomIntent) {
            // An idle page reporting a different level is the user's own
            // Ctrl/Cmd+wheel: main applies that itself and only reports it.
            // Remembering it here is what makes the wheel as durable as the ⋯
            // menu's control, which is what Help has always said per-site zoom
            // does.
            tab.zoomIntent = tab.zoom;
            if (!tab.incognito) rememberHostZoom(nextHost, tab.zoom);
        }

        // State arrives on every loading toggle and in-page navigation, so only
        // touch the stored records when something they hold actually changed.
        // An incognito tab leaves no trace in the profile's browsing history.
        const titleArrived = tab.title && tab.title !== previousTitle;
        if (tab.url && (tab.url !== previousUrl || titleArrived) && !tab.incognito) {
            rememberVisit({ url: tab.url, title: tab.title });
        }
        // A navigation makes the full address the star acts on stale. Main's
        // counter is what catches the case the address alone cannot: one video
        // to the next differs only in a query, which the state channel strips.
        const navigation = Number.isFinite(state.navigation) ? state.navigation : null;
        if (tab.url !== previousUrl || (navigation !== null && navigation !== tab.navigation)) {
            tab.navigation = navigation;
            tab.fullUrl = null;
            refreshFullUrl(tab);
        }
        if (tab.url !== previousUrl) persistSession();

        const isActive = tab.id === panel.activeId;
        if (isActive) {
            const fullscreen = !!state.fullscreen;
            const contained = state.fullscreenContained !== false;
            panel.trusted = state.fullscreenTrusted === true;
            if (fullscreen !== panel.fullscreen || contained !== panel.contained) {
                panel.fullscreen = fullscreen;
                panel.contained = contained;
                // Only a contained full screen is worth rearranging the panel for.
                // An uncontained one covers the whole Grid window anyway, so
                // hiding this chrome would achieve nothing except leaving the note
                // that says how to get out somewhere the user cannot read it.
                applyFullscreen(fullscreen && contained);
            }
            syncToolbar();
            syncFindChrome();
        } else if (state.fullscreen) {
            // Only the tab the user is looking at may cover the panel.
            send(tab, 'exit-fullscreen');
        }
        renderTabs();
    };

    const ensureTabSurface = (tab) => {
        if (!tab || tab.ready) return tab?.ready || null;
        tab.ready = bridge.browserPanel.create({
            url: tab.url || null,
            persist: panel.persist && !tab.incognito,
            ...(sharedMode
                ? {
                    shared: true,
                    shareId: options.shareId,
                    shareGeneration: options.shareGeneration
                }
                : {})
        })
            .then(async (surface) => {
                tab.surfaceId = surface.surfaceId;
                if (surface.url) tab.url = surface.url;
                tab.unsubscribe = bridge.browserPanel.onState(surface.surfaceId, (state) => {
                    if (state) applyState(tab, state);
                });
                tab.unsubscribeOpenTab = bridge.browserPanel.onOpenTab?.(
                    surface.surfaceId,
                    (url) => {
                        // A new browsing context inherits the source tab's
                        // ordinary/incognito boundary. Shared mode supplies its
                        // own isolated partition through the normal open path.
                        void openTab({ url, activate: true, incognito: tab.incognito })
                            .then((opened) => {
                                if (opened) return;
                                tab.error = `This panel already has ${MAX_PANEL_TABS} tabs`;
                                if (tab.id === panel.activeId) syncToolbar();
                                renderTabs();
                            });
                    }
                ) || null;
                tab.unsubscribePageActivated = bridge.browserPanel.onPageActivated?.(
                    surface.surfaceId,
                    () => {
                        if (tab.id === panel.activeId) closeMenu?.();
                    }
                ) || null;
                await bridge.browserPanel.mount(surface.surfaceId, tab.hostId);
                // A tab muted before its surface finished mounting — or minted
                // while the device level is zero — still has to be told here.
                if (mediaSilenced || tab.muted) applyTabMute(tab);
                syncToolbar();
                if (tab.id === panel.activeId) {
                    options.onActiveSurface?.(tab.surfaceId);
                }
                return surface;
            })
            .catch((error) => {
                tab.error = error?.message || 'This tab could not be opened';
                syncToolbar();
                renderTabs();
                throw error;
            });
        // Marks the rejection handled without consuming it: callers that await
        // this promise still see the failure, but a tab nobody awaited does not
        // become an unhandled rejection.
        void tab.ready.catch(() => {});
        return tab.ready;
    };

    async function openTab({
        url = null,
        activate = true,
        incognito = false,
        // Restore builds the whole strip before selecting its remembered tab.
        // Without this, the first restored tab briefly becomes active and loads
        // even when the user last left a different one selected.
        deferActivation = false
    } = {}) {
        if (panel.tabs.length >= MAX_PANEL_TABS) return null;
        const host = doc.createElement('div');
        const hostId = `grid-browser-${nextHostId++}`;
        host.setAttribute('data-grid-browser-host', hostId);
        // Wheel over a guest never reaches this document at all, so this opt-out
        // only matters for the host's own non-guest area — but it belongs here,
        // because with a closed shadow root elementFromPoint resolves to the host.
        host.setAttribute('data-grid-window-wheel-control', 'true');
        host.style.cssText = 'position:absolute;inset:0;display:none;background:#fff;';
        stack.appendChild(host);

        const tab = {
            id: nextTabId++,
            host,
            hostId,
            surfaceId: null,
            url: normalizeWebUrl(url) || '',
            title: '',
            loading: false,
            canGoBack: false,
            canGoForward: false,
            zoom: 0,
            // The address main reports is reduced to origin+pathname, so the
            // full one is fetched per navigation for the star to act on. Null
            // until it arrives, or when there is nothing to fetch.
            fullUrl: null,
            navigation: null,
            zoomHost: null,
            // The level this tab's host is meant to be at, as opposed to the
            // level the guest currently reports.
            zoomIntent: null,
            audible: false,
            muted: false,
            error: null,
            backEntries: [],
            forwardEntries: [],
            unsubscribe: null,
            unsubscribeOpenTab: null,
            unsubscribePageActivated: null,
            ready: null,
            // An ephemeral-panel tab IS an incognito tab and says so, rather
            // than quietly behaving like one.
            incognito: !sharedMode && (incognito === true || !panel.persist)
        };
        // A pointer event inside the guest never reaches this document, but
        // focus does cross the closed shadow boundary and retargets to its host.
        // Treat that as the page click it represents, so a toolbar menu does not
        // stay stranded over a page the user has gone back to using.
        host.addEventListener('focusin', () => {
            if (tab.id === panel.activeId) closeMenu?.();
        });
        panel.tabs.push(tab);
        if (activate || (!deferActivation && panel.activeId === null)) {
            leaveActiveTab();
            panel.activeId = tab.id;
        }
        renderTabs();
        showActiveHost();

        // Only the selected tab gets a guest. In particular, restoring a panel
        // with several tabs must not make all of those sites load on startup.
        // Once a tab has been selected its guest stays mounted when backgrounded,
        // preserving the existing timers/state behavior within this run.
        if (tab.id === panel.activeId) {
            container._gridBrowserSurface = ensureTabSurface(tab);
        }
        persistSession();
        return tab;
    }

    const showActiveHost = () => {
        for (const tab of panel.tabs) {
            tab.host.style.display = tab.id === panel.activeId ? 'block' : 'none';
        }
    };

    const activateTab = (id) => {
        if (panel.activeId === id) return;
        leaveActiveTab();
        panel.activeId = id;
        const tab = activeTab();
        const ready = ensureTabSurface(tab);
        container._gridBrowserSurface = ready;
        if (tab?.surfaceId) options.onActiveSurface?.(tab.surfaceId);
        else void ready?.then(() => {
            if (panel.activeId === id && tab.surfaceId) options.onActiveSurface?.(tab.surfaceId);
        }).catch(() => {});
        showActiveHost();
        renderTabs();
        syncToolbar();
        persistSession();
    };

    async function closeTab(id) {
        const index = panel.tabs.findIndex((tab) => tab.id === id);
        if (index === -1) return false;
        const [tab] = panel.tabs.splice(index, 1);
        if (panel.activeId === id) leaveActiveTab({ exitFullscreen: false });
        tab.host.remove();
        const releasing = releaseTabSurface(tab);
        if (panel.activeId === id) {
            panel.fullscreen = false;
            applyFullscreen(false);
            const next = panel.tabs[Math.min(index, panel.tabs.length - 1)];
            panel.activeId = next?.id ?? null;
            const ready = ensureTabSurface(next);
            container._gridBrowserSurface = ready;
            if (next?.surfaceId) options.onActiveSurface?.(next.surfaceId);
            else if (ready) void ready.then(() => {
                if (panel.activeId === next.id && next.surfaceId) {
                    options.onActiveSurface?.(next.surfaceId);
                }
            }).catch(() => {});
        }
        showActiveHost();
        renderTabs();
        syncToolbar();
        persistSession();
        await releasing;
        // Closing the last tab closes the panel, as it closes a browser window.
        // An adopted panel has no handle of its own, so it opens a fresh tab
        // instead of becoming an empty white box.
        if (panel.tabs.length === 0) {
            if (typeof container._gridWindowHandle?.close === 'function') {
                container._gridWindowHandle.close();
            } else {
                await openTab({ url: newTabUrl(), activate: true });
            }
        }
        return true;
    }

    // ------------------------------------------------------------ home page
    const homeUrl = () => readHomeUrl() || DEFAULT_START_URL;
    // What + opens. Shared panels honor this too: a host who asked for blank new
    // tabs did so to stop a personal start page loading, and in a shared window
    // that page would be rendered to every viewer.
    const newTabUrl = () => (settings.newTab === 'blank' ? null : homeUrl());

    const navigate = (value, tab = activeTab()) => {
        // A search goes to the engine chosen in Settings; an address is
        // unaffected by it. Read live, because the choice is one setting a user
        // is likely to change and then immediately try out.
        const url = resolveBrowserInput(value, { searchUrl: readSearchUrl() });
        if (url && tab) send(tab, 'navigate', { url });
    };

    let closeMenu = null;
    const openChromeMenu = ({ label, left, top, items, afterRun = null }) => {
        closeMenu?.();
        const menu = doc.createElement('div');
        menu.setAttribute('role', 'menu');
        menu.setAttribute('aria-label', label);
        menu.style.cssText = `position:absolute;z-index:9;box-sizing:border-box;width:${CHROME_MENU_WIDTH}px;` +
            `min-width:0;max-width:calc(100% - ${CHROME_MENU_MARGIN * 2}px);padding:4px;` +
            'border:1px solid #2a3138;border-radius:8px;background:#11151b;' +
            'box-shadow:0 8px 24px rgba(0,0,0,0.5);font:12px system-ui,sans-serif;';
        const chromeWidth = Number(chrome.clientWidth) || 0;
        const effectiveWidth = chromeWidth > 0
            ? Math.min(CHROME_MENU_WIDTH, Math.max(0, chromeWidth - CHROME_MENU_MARGIN * 2))
            : CHROME_MENU_WIDTH;
        const maxLeft = chromeWidth > 0
            ? Math.max(CHROME_MENU_MARGIN, chromeWidth - effectiveWidth - CHROME_MENU_MARGIN)
            : Math.max(CHROME_MENU_MARGIN, Number(left) || CHROME_MENU_MARGIN);
        const clampedLeft = Math.min(
            Math.max(CHROME_MENU_MARGIN, Number(left) || CHROME_MENU_MARGIN),
            maxLeft
        );
        menu.style.left = `${clampedLeft}px`;
        menu.style.top = `${top}px`;
        for (const item of items) {
            if (typeof item.render === 'function') {
                const custom = item.render();
                if (!custom) continue;
                if (item.divider) custom.style.borderTop = '1px solid #2a3138';
                menu.appendChild(custom);
                continue;
            }
            const entry = doc.createElement('button');
            entry.type = 'button';
            entry.textContent = item.label;
            entry.disabled = !item.enabled;
            entry.setAttribute('role', 'menuitem');
            entry.style.cssText = 'display:block;width:100%;padding:6px 8px;border:none;' +
                `border-top:${item.divider ? '1px solid #2a3138' : 'none'};` +
                'border-radius:6px;background:transparent;text-align:left;cursor:pointer;' +
                `color:${item.enabled ? '#e8eef5' : '#5d6875'};`;
            entry.addEventListener('click', () => {
                closeMenu?.();
                if (!item.enabled) return;
                item.run();
                afterRun?.();
            });
            menu.appendChild(entry);
        }
        const dismiss = (event) => {
            if (event?.type === 'keydown' && event.key !== 'Escape') return;
            if (event?.type === 'pointerdown' && menu.contains(event.target)) return;
            closeMenu?.();
        };
        closeMenu = () => {
            menu.remove();
            doc.removeEventListener('pointerdown', dismiss, true);
            doc.removeEventListener('keydown', dismiss, true);
            closeMenu = null;
        };
        chrome.appendChild(menu);
        doc.addEventListener('pointerdown', dismiss, true);
        doc.addEventListener('keydown', dismiss, true);
    };

    const openTabMenu = (tab, chip) => {
        const index = panel.tabs.findIndex((candidate) => candidate.id === tab.id);
        if (index === -1) return;
        const closeOthers = () => {
            activateTab(tab.id);
            const ids = panel.tabs.filter((candidate) => candidate.id !== tab.id)
                .map((candidate) => candidate.id);
            void Promise.all(ids.map((id) => closeTab(id)));
        };
        const closeToRight = () => {
            const ids = panel.tabs.slice(index + 1).map((candidate) => candidate.id);
            void Promise.all(ids.map((id) => closeTab(id)));
        };
        openChromeMenu({
            label: 'Tab options',
            left: (tabStrip.offsetLeft || 0) + (chip.offsetLeft || 0)
                - (Number(tabStrip.scrollLeft) || 0),
            top: (tabStrip.offsetTop || 0) + (tabStrip.offsetHeight || 30),
            items: [
                {
                    label: tab.muted ? 'Unmute tab' : 'Mute tab',
                    enabled: true,
                    run: () => toggleTabMute(tab)
                },
                {
                    label: 'New incognito tab',
                    enabled: panel.tabs.length < MAX_PANEL_TABS && !sharedMode,
                    run: openIncognitoTab
                },
                {
                    label: 'Move tab left',
                    enabled: index > 0,
                    run: () => moveTabBy(tab, -1)
                },
                {
                    label: 'Move tab right',
                    enabled: index < panel.tabs.length - 1,
                    run: () => moveTabBy(tab, 1)
                },
                {
                    label: 'Close tab',
                    enabled: true,
                    divider: true,
                    run: () => { void closeTab(tab.id); }
                },
                {
                    label: 'Close other tabs',
                    enabled: panel.tabs.length > 1,
                    run: closeOthers
                },
                {
                    label: 'Close tabs to the right',
                    enabled: index < panel.tabs.length - 1,
                    run: closeToRight
                }
            ]
        });
    };

    const openHomeMenu = () => {
        const tab = activeTab();
        openChromeMenu({
            label: 'Home page options',
            left: Math.max(4, home.offsetLeft || 4),
            top: (bar.offsetTop || 0) + (bar.offsetHeight || 34),
            items: [
                {
                    label: 'Set current page as home',
                    enabled: !!normalizeWebUrl(tab?.url),
                    run: () => writeHomeUrl(tab?.url)
                },
                {
                    label: 'Open home page in a new tab',
                    enabled: panel.tabs.length < MAX_PANEL_TABS,
                    run: () => { void openTab({ url: homeUrl(), activate: true }); }
                },
                {
                    label: 'Use the default home page',
                    enabled: !!readHomeUrl(),
                    run: () => writeHomeUrl(null)
                }
            ],
            afterRun: () => {
                home.title = readHomeUrl()
                    ? `Home — ${labelForUrl(readHomeUrl(), 'home page')} (right-click for options)`
                    : 'Home — right-click for home page options';
            }
        });
    };

    // ------------------------------------------------------------- overlays
    // History, Bookmarks and Settings all cover the page and share one frame.
    let overlayKind = null;

    const overlayHeader = (heading, { closeTitle, extras = [] } = {}) => {
        const header = doc.createElement('div');
        header.style.cssText = 'display:flex;flex:none;align-items:center;gap:8px;padding:8px 10px;' +
            'border-bottom:1px solid #2a3138;';
        const title = doc.createElement('strong');
        title.textContent = heading;
        title.style.cssText = 'flex:1;min-width:0;font-size:12px;';
        const close = doc.createElement('button');
        close.type = 'button';
        setGridIcon(close, 'close', { size: 15 });
        close.title = closeTitle;
        close.style.cssText = `width:24px;padding:4px 0;${BUTTON_CSS}`;
        close.addEventListener('click', () => showOverlay(null));
        header.append(title, ...extras, close);
        return header;
    };

    // align-self, because these also sit inside the Settings page's column
    // sections, where the default stretch would make one button span the panel.
    const overlayButton = (label, title, onClick) => {
        const button = doc.createElement('button');
        button.type = 'button';
        button.textContent = label;
        button.title = title || label;
        button.style.cssText = `align-self:flex-start;padding:4px 10px;${BUTTON_CSS}`;
        button.addEventListener('click', onClick);
        return button;
    };

    const overlayList = () => {
        const list = doc.createElement('div');
        list.style.cssText = 'flex:1;min-height:0;overflow:auto;padding:4px;';
        return list;
    };

    // What is half-typed in an overlay's text fields, keyed by field.
    //
    // Load-bearing rather than a nicety: any write to a shared record — this
    // panel's own next click, or another panel of the same profile — re-runs the
    // open overlay's renderer, which rebuilds every input. Without this the
    // rebuilt field comes back holding the STORED value and the characters just
    // typed are gone with nothing on screen to say so.
    const drafts = new Map();

    const overlayNote = (text) => {
        const note = doc.createElement('p');
        note.textContent = text;
        note.style.cssText = 'margin:10px;color:#8b97a6;';
        return note;
    };

    // -------------------------------------------------------------- history
    const renderHistory = () => {
        const clear = overlayButton('Clear', 'Clear browsing history', () => {
            clearBrowsingHistory();
            renderHistory();
        });
        const header = overlayHeader('History', {
            closeTitle: 'Close history',
            extras: [clear]
        });

        const list = overlayList();
        const entries = readBrowsingHistory();
        if (!settings.saveHistory) {
            list.appendChild(overlayNote(
                'Saving history is off in Settings, so new pages are not being added.'
            ));
        }
        if (entries.length === 0) {
            list.appendChild(overlayNote(
                'Nothing here yet. Pages you visit in a panel are listed here, for this profile only.'
            ));
        }
        for (const entry of entries) {
            const row = doc.createElement('button');
            row.type = 'button';
            row.title = entry.url;
            row.style.cssText = 'display:flex;box-sizing:border-box;width:100%;gap:8px;' +
                'align-items:baseline;padding:6px 8px;border:none;border-radius:6px;' +
                'background:transparent;color:#e8eef5;text-align:left;cursor:pointer;';
            const title = doc.createElement('span');
            // Page-controlled text, written as text and never as markup.
            title.textContent = entry.title || labelForUrl(entry.url, entry.url);
            title.style.cssText = 'flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;' +
                'white-space:nowrap;';
            const host = doc.createElement('span');
            host.textContent = labelForUrl(entry.url, '');
            host.style.cssText = 'flex:none;color:#8b97a6;font-size:11px;';
            const when = doc.createElement('span');
            when.textContent = entry.at ? relativeTime(entry.at) : '';
            when.style.cssText = 'flex:none;color:#5d6875;font-size:11px;';
            row.append(title, host, when);
            row.addEventListener('click', () => {
                showOverlay(null);
                navigate(entry.url);
            });
            list.appendChild(row);
        }
        overlay.replaceChildren(header, list);
    };

    const toggleHistory = (open = overlayKind !== 'history') =>
        showOverlay(open ? 'history' : null);

    // ------------------------------------------------------------ bookmarks
    // A page is bookmarked by its exact address, which is what makes the star a
    // toggle: the same page reached twice is the same entry.
    //
    // The address that reaches the renderer through the state channel is
    // deliberately reduced to origin+pathname, which is the wrong destination
    // for any page whose identity is in its query — a video, a search, a deep
    // link. So the full one is asked for once per navigation and used here,
    // falling back to what state reported if that request could not be
    // answered.
    const bookmarkableUrl = () => {
        if (sharedMode) return null;
        const tab = activeTab();
        return normalizeWebUrl(tab?.fullUrl) || normalizeWebUrl(tab?.url);
    };

    const refreshFullUrl = (tab) => {
        if (sharedMode || !tab?.surfaceId || !tab.url) return;
        const askedAt = tab.navigation;
        const askedFor = tab.url;
        bridge.browserPanel.command(tab.surfaceId, 'current-url').then((result) => {
            // The page may have moved on while this was in flight, in which
            // case a later request owns the answer.
            if (tab.navigation !== askedAt || tab.url !== askedFor) return;
            tab.fullUrl = normalizeWebUrl(result?.url) || null;
            if (tab.id === panel.activeId) syncBookmarkChrome();
        }).catch(() => {
            // Main reports its own failures through the state channel; the
            // reduced address stands in until the next navigation.
        });
    };

    const toggleBookmark = () => {
        const tab = activeTab();
        const url = bookmarkableUrl();
        if (!url) return false;
        if (bookmarkFor(url)) {
            removeBookmark(url);
            return true;
        }
        addBookmark({ url, title: tab?.title || '' });
        if (!bookmarkFor(url) && tab) {
            // The only way an add is refused: the list is full. Say so where
            // every other browser failure is said, rather than failing silently
            // on a click that visibly did nothing.
            tab.error = `Bookmarks are full — ${MAX_BOOKMARKS} is the limit`;
            syncToolbar();
            return false;
        }
        return true;
    };

    // Which bookmark row is being renamed, so a re-render caused by another
    // panel's write does not throw away half-typed text.
    let renamingBookmark = null;

    const renderBookmarks = () => {
        const addCurrent = overlayButton('Add page', 'Bookmark the current page', () => {
            toggleBookmark();
            renderBookmarks();
        });
        addCurrent.disabled = !bookmarkableUrl() || !!bookmarkFor(bookmarkableUrl());
        if (addCurrent.disabled) addCurrent.style.color = '#5d6875';
        const header = overlayHeader('Bookmarks', {
            closeTitle: 'Close bookmarks',
            extras: [addCurrent]
        });

        const list = overlayList();
        // Focused after the list is IN the document: focus does not move to a
        // node that is still detached, and every row below is built into a list
        // that only becomes the overlay's child at the end of this function.
        let focusTarget = null;
        const entries = bookmarks;
        if (entries.length === 0) {
            list.appendChild(overlayNote(
                'No bookmarks yet. Use the ☆ next to the address to keep a page here, ' +
                'for this profile only.'
            ));
        }
        const iconAction = (icon, label, enabled, run) => {
            const button = doc.createElement('button');
            button.type = 'button';
            setGridIcon(button, icon, { size: 14 });
            button.title = label;
            button.setAttribute('aria-label', label);
            button.disabled = !enabled;
            button.style.cssText = `width:24px;padding:3px 0;${BUTTON_CSS}` +
                (enabled ? '' : 'opacity:0.4;cursor:default;');
            if (enabled) button.addEventListener('click', run);
            return button;
        };

        for (const [index, entry] of entries.entries()) {
            const row = doc.createElement('div');
            // border-box, because the row is padded and this document has no
            // global reset: content-box plus width:100% overflows its own list.
            row.style.cssText = 'display:flex;box-sizing:border-box;width:100%;gap:6px;' +
                'align-items:center;padding:4px 6px;border-radius:6px;';

            if (renamingBookmark === entry.url) {
                const draftKey = `rename:${entry.url}`;
                const input = doc.createElement('input');
                input.type = 'text';
                input.spellcheck = false;
                input.value = drafts.has(draftKey) ? drafts.get(draftKey) : (entry.title || '');
                input.placeholder = labelForUrl(entry.url, entry.url);
                input.title = 'A name for this bookmark — empty uses the site name';
                input.setAttribute('aria-label', 'Bookmark name');
                input.style.cssText = 'flex:1;min-width:0;padding:4px 8px;border:1px solid #3d7bd9;' +
                    'border-radius:6px;background:#0d1116;color:#e8eef5;font-size:12px;outline:none;';
                input.addEventListener('input', () => drafts.set(draftKey, input.value));
                const commit = () => {
                    const typed = input.value;
                    drafts.delete(draftKey);
                    renamingBookmark = null;
                    // Renaming announces, which re-renders this overlay; the row
                    // is already out of edit mode by then.
                    if (!renameBookmark(entry.url, typed)) renderBookmarks();
                };
                input.addEventListener('keydown', (event) => {
                    if (event.key === 'Enter') commit();
                    else if (event.key === 'Escape') {
                        drafts.delete(draftKey);
                        renamingBookmark = null;
                        renderBookmarks();
                    }
                });
                const save = overlayButton('Save', 'Save this name', commit);
                row.append(input, save);
                list.appendChild(row);
                focusTarget = input;
                continue;
            }

            const open = doc.createElement('button');
            open.type = 'button';
            open.title = entry.url;
            open.style.cssText = 'display:flex;flex:1;min-width:0;gap:8px;align-items:baseline;' +
                'padding:4px 4px;border:none;border-radius:6px;background:transparent;' +
                'color:#e8eef5;text-align:left;cursor:pointer;';
            const title = doc.createElement('span');
            // Page- or user-supplied text, written as text and never as markup.
            title.textContent = entry.title || labelForUrl(entry.url, entry.url);
            title.style.cssText = 'flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;' +
                'white-space:nowrap;';
            const host = doc.createElement('span');
            host.textContent = labelForUrl(entry.url, '');
            host.style.cssText = 'flex:none;color:#8b97a6;font-size:11px;';
            open.append(title, host);
            open.addEventListener('click', () => {
                showOverlay(null);
                navigate(entry.url);
            });

            row.append(
                open,
                iconAction('chevronUp', 'Move left on the bar', index > 0, () => {
                    moveBookmark(entry.url, -1);
                    renderBookmarks();
                }),
                iconAction('chevronDown', 'Move right on the bar', index < entries.length - 1, () => {
                    moveBookmark(entry.url, 1);
                    renderBookmarks();
                }),
                iconAction('edit', 'Rename this bookmark', true, () => {
                    renamingBookmark = entry.url;
                    renderBookmarks();
                }),
                iconAction('delete', 'Remove this bookmark', true, () => {
                    removeBookmark(entry.url);
                    renderBookmarks();
                })
            );
            list.appendChild(row);
        }
        overlay.replaceChildren(header, list);
        focusTarget?.focus?.();
    };

    const showBookmarks = () => {
        renamingBookmark = null;
        showOverlay('bookmarks');
    };

    // Leaving an overlay abandons whatever was half-typed in it, so the next
    // visit starts from what is actually stored.
    const forgetDrafts = () => {
        drafts.clear();
        homeError = '';
    };

    // The bar itself. Rebuilt only when what it shows changed, for the same
    // reason the tab strip is: state arrives several times a second and a
    // rebuild drops the pointer's grip on whatever it was over.
    let bookmarksSignature = null;
    // Main reduces a tab's address to origin+pathname before it reaches the
    // renderer (query and fragment are where single-use tokens live), so a home
    // page carrying either could never equal it. Both sides are reduced the same
    // way before they are compared.
    const pageIdentity = (url) => {
        try {
            const parsed = new URL(url);
            return `${parsed.origin}${parsed.pathname}`;
        } catch {
            return null;
        }
    };

    const bookmarksBarVisible = () => {
        if (sharedMode || panel.fullscreen) return false;
        if (settings.bookmarksBar === 'never') return false;
        if (settings.bookmarksBar === 'always') return true;
        // 'home': a tab that has not gone anywhere yet, or is sitting on the
        // home page — the moments a bookmark is what you are looking for.
        const url = activeTab()?.url || '';
        return url === '' || pageIdentity(url) === pageIdentity(homeUrl());
    };

    const openBookmarkChipMenu = (entry, chip) => {
        openChromeMenu({
            label: 'Bookmark options',
            left: (bookmarksBar.offsetLeft || 0) + (chip.offsetLeft || 0)
                - (Number(bookmarksBar.scrollLeft) || 0),
            top: (bookmarksBar.offsetTop || 0) + (bookmarksBar.offsetHeight || 26),
            items: [
                {
                    label: 'Open',
                    enabled: true,
                    run: () => navigate(entry.url)
                },
                {
                    label: 'Open in a new tab',
                    enabled: panel.tabs.length < MAX_PANEL_TABS,
                    run: () => { void openTab({ url: entry.url, activate: true }); }
                },
                {
                    label: 'Rename…',
                    enabled: true,
                    divider: true,
                    run: () => { renamingBookmark = entry.url; showOverlay('bookmarks'); }
                },
                {
                    label: 'Remove',
                    enabled: true,
                    run: () => removeBookmark(entry.url)
                },
                {
                    label: 'Manage bookmarks…',
                    enabled: true,
                    divider: true,
                    run: showBookmarks
                },
                {
                    label: 'Hide the bookmarks bar',
                    enabled: true,
                    run: () => applySettings({ bookmarksBar: 'never' })
                }
            ]
        });
    };

    const renderBookmarksBar = () => {
        const visible = bookmarksBarVisible();
        const entries = visible ? bookmarks : [];
        const signature = visible
            // \u0000 escaped rather than literal: it cannot occur in an address
            // or a title, which is what makes it a safe separator, but a raw NUL
            // byte in source trips editors and diff tooling.
            ? entries.map((entry) => `${entry.url}\u0000${entry.title}`).join('\n')
            : null;
        bookmarksBar.style.display = visible ? 'flex' : 'none';
        if (!visible || signature === bookmarksSignature) {
            if (!visible) bookmarksSignature = null;
            return;
        }
        bookmarksSignature = signature;
        const nodes = entries.map((entry) => {
            const chip = doc.createElement('button');
            chip.type = 'button';
            chip.textContent = entry.title || labelForUrl(entry.url, entry.url);
            chip.title = `${entry.url}\nRight-click for bookmark options`;
            chip.style.cssText = 'flex:0 1 auto;min-width:0;' +
                `max-width:${BOOKMARK_CHIP_MAX_WIDTH}px;overflow:hidden;text-overflow:ellipsis;` +
                'white-space:nowrap;padding:3px 8px;border:1px solid #232a32;border-radius:6px;' +
                'background:#151a21;color:#c3ccd8;cursor:pointer;font-size:11px;line-height:1.4;';
            chip.addEventListener('click', () => navigate(entry.url));
            chip.addEventListener('auxclick', (event) => {
                // Middle-click opens in a new tab, as it does everywhere a link
                // and a bookmark look the same.
                if (event.button !== 1) return;
                event.preventDefault();
                void openTab({ url: entry.url, activate: true });
            });
            chip.addEventListener('contextmenu', (event) => {
                event.preventDefault();
                event.stopPropagation();
                openBookmarkChipMenu(entry, chip);
            });
            return chip;
        });
        if (nodes.length === 0) {
            const hint = doc.createElement('span');
            hint.textContent = 'Bookmark a page with ☆ to keep it here';
            hint.style.cssText = 'flex:none;padding:3px 2px;color:#5d6875;font-size:11px;';
            nodes.push(hint);
        }
        const manage = doc.createElement('button');
        manage.type = 'button';
        setGridIcon(manage, 'bookmarks', { size: 14 });
        manage.title = 'Manage bookmarks';
        manage.setAttribute('aria-label', 'Manage bookmarks');
        manage.style.cssText = 'flex:none;width:22px;margin-left:auto;padding:3px 0;border:none;' +
            'border-radius:6px;background:transparent;color:#8b97a6;cursor:pointer;line-height:1;';
        manage.addEventListener('click', showBookmarks);
        nodes.push(manage);
        bookmarksBar.replaceChildren(...nodes);
    };

    const syncBookmarkChrome = () => {
        const url = bookmarkableUrl();
        const marked = !!url && !!bookmarkFor(url);
        setGridIcon(bookmarkButton, 'star', { size: 16, tone: marked ? 'warning' : 'default' });
        bookmarkButton.disabled = !url;
        bookmarkButton.title = !url
            ? 'Bookmark this page — this tab has no address yet'
            : marked
                ? 'Remove this bookmark — right-click for bookmark options'
                : 'Bookmark this page — right-click for bookmark options';
        bookmarkButton.setAttribute('aria-label', bookmarkButton.title);
        bookmarkButton.setAttribute('aria-pressed', String(marked));
        renderBookmarksBar();
    };

    const openBookmarkMenu = () => {
        const url = bookmarkableUrl();
        const marked = !!url && !!bookmarkFor(url);
        openChromeMenu({
            label: 'Bookmark options',
            left: Math.max(4, bookmarkButton.offsetLeft || 4),
            top: (bar.offsetTop || 0) + (bar.offsetHeight || 34),
            items: [
                {
                    label: marked ? 'Remove this bookmark' : 'Bookmark this page',
                    enabled: !!url,
                    run: () => { toggleBookmark(); }
                },
                {
                    label: 'Rename this bookmark…',
                    enabled: marked,
                    run: () => { renamingBookmark = url; showOverlay('bookmarks'); }
                },
                {
                    label: 'Manage bookmarks…',
                    enabled: true,
                    divider: true,
                    run: showBookmarks
                },
                {
                    label: settings.bookmarksBar === 'never'
                        ? 'Show the bookmarks bar'
                        : 'Hide the bookmarks bar',
                    enabled: true,
                    run: () => applySettings({
                        bookmarksBar: settings.bookmarksBar === 'never' ? 'always' : 'never'
                    })
                },
                {
                    label: 'Browser settings…',
                    enabled: true,
                    divider: true,
                    run: () => showOverlay('settings')
                }
            ]
        });
    };

    // --------------------------------------------------------------- settings
    // Shown in place of the Home page section's note until the field is usable
    // again, so a typo is not silently ignored.
    let homeError = '';

    // Writing is all this does: the store announces the change, which refreshes
    // `settings` and re-renders the chrome in every panel of this profile —
    // including this one, so nothing here has to remember to redraw itself.
    const applySettings = (patch) => writeBrowserSettings(patch);

    // Deliberately hand-built rows rather than <select>: a placed panel lives
    // under a CSS 3D transform, where Chromium draws a native popup at the
    // element's untransformed box, and every other control in this chrome is
    // already a button.
    const settingSection = (heading) => {
        const section = doc.createElement('div');
        section.style.cssText = 'display:flex;flex-direction:column;gap:4px;padding:10px 12px;' +
            'border-bottom:1px solid #1d232b;';
        const title = doc.createElement('strong');
        title.textContent = heading;
        title.style.cssText = 'font-size:12px;color:#e8eef5;';
        section.appendChild(title);
        return section;
    };

    const settingNote = (text) => {
        const note = doc.createElement('span');
        note.textContent = text;
        note.style.cssText = 'color:#8b97a6;font-size:11px;line-height:1.45;';
        return note;
    };

    const settingChoices = (choices, current, onPick) => {
        const row = doc.createElement('div');
        row.setAttribute('role', 'group');
        row.style.cssText = 'display:flex;flex-wrap:wrap;gap:4px;margin-top:2px;';
        for (const choice of choices) {
            const button = doc.createElement('button');
            button.type = 'button';
            button.textContent = choice.label;
            button.title = choice.title || choice.label;
            const active = choice.value === current;
            button.setAttribute('aria-pressed', String(active));
            button.style.cssText = 'flex:none;padding:4px 10px;border-radius:6px;cursor:pointer;' +
                `border:1px solid ${active ? '#3d7bd9' : '#2a3138'};` +
                `background:${active ? '#1b2a41' : '#1f252d'};` +
                `color:${active ? '#e8eef5' : '#a9b4c2'};`;
            button.addEventListener('click', () => { if (!active) onPick(choice.value); });
            row.appendChild(button);
        }
        return row;
    };

    // An address the user types, committed on Enter or on its own button — never
    // on every keystroke, which would write a partial address to storage and
    // then apply it.
    const settingAddress = (
        { key, value, placeholder, label, commitLabel, onCommit, extras = [] }
    ) => {
        const row = doc.createElement('div');
        row.style.cssText = 'display:flex;flex-wrap:wrap;gap:4px;margin-top:2px;';
        const input = doc.createElement('input');
        input.type = 'text';
        input.spellcheck = false;
        input.value = drafts.has(key) ? drafts.get(key) : (value || '');
        input.placeholder = placeholder;
        input.setAttribute('aria-label', label);
        input.style.cssText = 'flex:1 1 180px;min-width:0;padding:4px 9px;border:1px solid #2a3138;' +
            'border-radius:6px;background:#0d1116;color:#e8eef5;font-size:12px;outline:none;';
        input.addEventListener('input', () => drafts.set(key, input.value));
        const commit = () => {
            const typed = input.value;
            drafts.delete(key);
            onCommit(typed);
        };
        input.addEventListener('keydown', (event) => {
            if (event.key === 'Enter') commit();
        });
        row.append(input, overlayButton(commitLabel, label, commit), ...extras);
        return row;
    };

    const renderSettings = () => {
        const header = overlayHeader('Browser settings', { closeTitle: 'Close settings' });
        const list = overlayList();
        list.style.cssText = 'flex:1;min-height:0;overflow:auto;';

        const startup = settingSection('On startup');
        startup.append(
            settingNote('What a browser panel opened with no address shows.'),
            settingChoices([
                {
                    value: STARTUP_MODES[0],
                    label: 'Reopen my pages',
                    title: 'Come back to the tabs the last panel had open'
                },
                {
                    value: STARTUP_MODES[1],
                    label: 'Open the home page',
                    title: 'Start on the home page every time'
                }
            ], settings.startup, (value) => applySettings({ startup: value }))
        );

        const homePage = settingSection('Home page');
        const currentHome = readHomeUrl();
        homePage.append(
            settingNote(homeError || (currentHome
                ? 'Where ⌂ goes, and what a new tab opens.'
                : `Where ⌂ goes. Not set, so the default (${DEFAULT_START_URL}) is used.`)),
            settingAddress({
                key: 'home',
                value: currentHome || '',
                placeholder: DEFAULT_START_URL,
                label: 'Home page address',
                commitLabel: 'Save',
                onCommit: (value) => {
                    // An empty box means "back to the default". Text that is not
                    // an address is a typo, not a request to forget the home
                    // page that is already set, so it is reported and kept.
                    if (value.trim() && !normalizeWebUrl(value)) {
                        drafts.set('home', value);
                        homeError = 'That is not a web address — try example.com';
                        renderSettings();
                        return;
                    }
                    homeError = '';
                    writeHomeUrl(value.trim() ? value : null);
                    renderSettings();
                },
                extras: [
                    overlayButton('Use current page', 'Make the page in this tab the home page', () => {
                        const url = normalizeWebUrl(activeTab()?.url);
                        if (!url) return;
                        writeHomeUrl(url);
                        renderSettings();
                    }),
                    overlayButton('Default', 'Go back to the default home page', () => {
                        writeHomeUrl(null);
                        renderSettings();
                    })
                ]
            })
        );

        const newTab = settingSection('New tabs');
        newTab.append(
            settingNote('What + and a new incognito tab open on.'),
            settingChoices([
                { value: NEW_TAB_MODES[0], label: 'Home page', title: 'Open the home page' },
                { value: NEW_TAB_MODES[1], label: 'Blank page', title: 'Open an empty address bar' }
            ], settings.newTab, (value) => applySettings({ newTab: value }))
        );

        const search = settingSection('Search');
        search.append(
            settingNote('Where the address bar sends anything that is not an address.'),
            settingChoices([
                ...SEARCH_ENGINES.map((engine) => ({
                    value: engine.id,
                    label: engine.label,
                    title: engine.searchUrl
                })),
                {
                    value: CUSTOM_SEARCH_ENGINE_ID,
                    label: 'Custom',
                    title: 'Use a search address of your own'
                }
            ], settings.searchEngine, (value) => applySettings({ searchEngine: value }))
        );
        if (settings.searchEngine === CUSTOM_SEARCH_ENGINE_ID) {
            search.append(
                settingNote('The address a search starts from. Mark where the words belong with ' +
                    '%s, or leave it off and they are added at the end.'),
                settingAddress({
                    key: 'search',
                    value: settings.searchUrl,
                    placeholder: 'https://example.com/search?q=%s',
                    label: 'Custom search address',
                    commitLabel: 'Save',
                    onCommit: (value) => {
                        applySettings({ searchUrl: value });
                        renderSettings();
                    }
                })
            );
            if (!settings.searchUrl) {
                search.appendChild(settingNote(
                    'No custom address yet, so searches still go to DuckDuckGo.'
                ));
            }
        }

        const bookmarks = settingSection('Bookmarks bar');
        bookmarks.append(
            settingNote('The row of bookmarks under the address bar.'),
            settingChoices([
                { value: BOOKMARKS_BAR_MODES[0], label: 'Always', title: 'Always show the bar' },
                {
                    value: BOOKMARKS_BAR_MODES[1],
                    label: 'Only on blank and home pages',
                    title: 'Show it on a new tab and on the home page, and hide it on other pages'
                },
                { value: BOOKMARKS_BAR_MODES[2], label: 'Never', title: 'Never show the bar' }
            ], settings.bookmarksBar, (value) => applySettings({ bookmarksBar: value })),
            overlayButton('Manage bookmarks…', 'Open the bookmarks list', showBookmarks)
        );

        const zoom = settingSection('Page zoom');
        zoom.append(
            settingNote('The zoom a site gets before you set one for it yourself.'),
            settingChoices(
                DEFAULT_ZOOM_CHOICES.map((level) => ({
                    value: level,
                    label: `${formatZoomPercent(level)}%`,
                    title: `Show new sites at ${formatZoomPercent(level)}%`
                })),
                settings.defaultZoom,
                (value) => applySettings({ defaultZoom: value })
            )
        );

        const privacy = settingSection('History and data');
        const dataRow = doc.createElement('div');
        dataRow.style.cssText = 'display:flex;flex-wrap:wrap;gap:4px;margin-top:4px;';
        dataRow.append(
            overlayButton('Clear history', 'Forget the pages listed in History', () => {
                clearBrowsingHistory();
                renderSettings();
            }),
            overlayButton('Remove all bookmarks', 'Delete every bookmark', () => {
                clearBookmarks();
                renderSettings();
            }),
            overlayButton(
                'Clear browsing data…',
                'Sign out of every site and empty this profile’s browser storage',
                () => {
                    showOverlay(null);
                    openClearDataConfirm();
                }
            )
        );
        privacy.append(
            settingNote('Grid keeps history, bookmarks, the home page and per-site zoom for this ' +
                'profile on this machine only. They are never placed in the world, saved into a ' +
                'space or sent to a peer.'),
            settingChoices([
                { value: true, label: 'Save history', title: 'Add pages you visit to History' },
                { value: false, label: 'Do not save history', title: 'Stop adding pages to History' }
            ], settings.saveHistory, (value) => applySettings({ saveHistory: value })),
            dataRow
        );

        list.append(startup, homePage, newTab, search, bookmarks, zoom, privacy);
        overlay.replaceChildren(header, list);
    };

    // Built after the three renderers above, because it names them.
    const overlayRenderers = {
        history: renderHistory,
        bookmarks: renderBookmarks,
        settings: renderSettings
    };

    function showOverlay(kind) {
        const next = kind && overlayRenderers[kind] ? kind : null;
        // Half-typed text belongs to the page it was typed on. Cleared BEFORE
        // the renderer runs and only when the overlay actually changes, so the
        // rename row a caller just asked for still opens on its own draft.
        if (next !== overlayKind) forgetDrafts();
        if (!next) renamingBookmark = null;
        overlayKind = next;
        // Shown BEFORE it is filled: a renderer may focus a field it just built
        // — the rename row does — and focus does not move to an element inside
        // a display:none subtree.
        overlay.style.display = next ? 'flex' : 'none';
        // The chrome menus dismiss on a real pointer press, so an overlay
        // opened FROM one has to close it explicitly or it is left standing.
        if (next) {
            closeMenu?.();
            overlayRenderers[next]();
        } else {
            overlay.replaceChildren();
        }
    }

    // Another panel — or this one — changing a shared record. Refreshing the
    // cached settings here is what makes every panel in a profile agree.
    const stopWatchingRecords = onBrowserRecordsChanged(() => {
        if (released) return;
        settings = readBrowserSettings();
        bookmarks = readBookmarks();
        syncBookmarkChrome();
        if (overlayKind) overlayRenderers[overlayKind]();
    });

    // ------------------------------------------------------------------- find
    let findOpen = false;
    const syncFindChrome = () => {
        const tab = activeTab();
        const query = findInput.value.trim();
        if (!query) {
            findCount.textContent = '';
        } else if (!tab?.findMatches) {
            findCount.textContent = 'No results';
        } else {
            findCount.textContent = `${tab.findActive || 0}/${tab.findMatches}`;
        }
        findPrev.disabled = !query || !tab?.findMatches;
        findNext.disabled = findPrev.disabled;
    };
    // `step` distinguishes a fresh search from walking the matches of the one
    // already running; main turns that into Electron's inverted `findNext`.
    const runFind = ({ forward = true, step = false } = {}) => {
        const tab = activeTab();
        const query = findInput.value.trim();
        if (!query) {
            send(tab, 'stop-find');
            if (tab) { tab.findMatches = 0; tab.findActive = 0; }
            syncFindChrome();
            return;
        }
        send(tab, 'find', { query, forward, step });
    };
    const toggleFind = (open = !findOpen) => {
        findOpen = open;
        findRow.style.display = open ? 'flex' : 'none';
        if (open) {
            closeMenu?.();
            findInput.focus?.();
            if (findInput.value.trim()) runFind();
        } else {
            send(activeTab(), 'stop-find');
        }
        syncFindChrome();
    };

    // Whatever belonged to the page the user is walking away from. Shared by
    // switching tab and by opening a new one, which also changes which page the
    // chrome is describing.
    const leaveActiveTab = ({ exitFullscreen = true } = {}) => {
        const leaving = activeTab();
        // A tab left full screen would keep the panel's chrome hidden from behind
        // a host that is no longer shown. A tab being closed needs no telling.
        if (exitFullscreen && leaving && panel.fullscreen) {
            send(leaving, 'exit-fullscreen');
            panel.fullscreen = false;
            applyFullscreen(false);
        }
        // A find, and its match counts, belong to the page it ran against.
        if (findOpen) toggleFind(false);
    };

    // ---------------------------------------------------------------- wiring
    go.addEventListener('click', () => navigate(address.value));
    address.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') navigate(address.value);
    });
    back.addEventListener('click', () => send(activeTab(), 'back'));
    forward.addEventListener('click', () => send(activeTab(), 'forward'));

    // Right-click either arrow for the pages that way, so going back four
    // steps is one gesture rather than four. The entries — and the indices the
    // command takes — are main's, against the history Grid keeps itself
    // (a placed panel's guest loses its own on every re-parent).
    const openHistoryMenu = (button, direction) => {
        const tab = activeTab();
        const entries = (direction === 'back' ? tab?.backEntries : tab?.forwardEntries) || [];
        // Nothing that way: no empty menu, and whatever menu was open is
        // dismissed rather than left standing over an unrelated click.
        if (entries.length === 0) { closeMenu?.(); return; }
        openChromeMenu({
            label: direction === 'back' ? 'Go back to' : 'Go forward to',
            left: Math.max(4, button.offsetLeft || 4),
            top: (bar.offsetTop || 0) + (bar.offsetHeight || 34),
            // Host AND path: every entry in one panel's history is usually the
            // same site, so a host-only label would list the same word N times.
            // The scheme goes because it is never what tells two entries apart.
            items: entries.map((entry) => ({
                label: entry.url.replace(/^https?:\/\//, '').slice(0, 64) || entry.url,
                enabled: true,
                run: () => send(activeTab(), 'go-history', { index: entry.index })
            }))
        });
    };
    for (const [button, direction] of [[back, 'back'], [forward, 'forward']]) {
        button.addEventListener('contextmenu', (event) => {
            event.preventDefault();
            event.stopPropagation();
            openHistoryMenu(button, direction);
        });
    }
    reload.addEventListener('click', () => {
        const tab = activeTab();
        send(tab, tab?.loading ? 'stop' : 'reload');
    });
    home.addEventListener('click', () => navigate(homeUrl()));
    home.addEventListener('contextmenu', (event) => {
        event.preventDefault();
        event.stopPropagation();
        openHomeMenu();
    });
    bookmarkButton.addEventListener('click', () => { toggleBookmark(); });
    bookmarkButton.addEventListener('contextmenu', (event) => {
        event.preventDefault();
        event.stopPropagation();
        openBookmarkMenu();
    });
    // Right-clicking the bar itself, rather than a bookmark on it.
    bookmarksBar.addEventListener('contextmenu', (event) => {
        event.preventDefault();
        event.stopPropagation();
        openBookmarkMenu();
    });
    findInput.addEventListener('input', () => runFind());
    findInput.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') { toggleFind(false); return; }
        if (event.key !== 'Enter') return;
        runFind({ forward: !event.shiftKey, step: true });
    });
    findPrev.addEventListener('click', () => runFind({ forward: false, step: true }));
    findNext.addEventListener('click', () => runFind({ forward: true, step: true }));
    findClose.addEventListener('click', () => toggleFind(false));

    const buildZoomControl = () => {
        const section = doc.createElement('div');
        section.setAttribute('role', 'group');
        section.setAttribute('aria-label', 'Page zoom');
        section.style.cssText = 'display:flex;flex-direction:column;gap:5px;padding:7px 8px 5px;';

        const readout = doc.createElement('div');
        readout.style.cssText = 'color:#e8eef5;font-variant-numeric:tabular-nums;';

        const scrubRow = doc.createElement('div');
        scrubRow.style.cssText = 'display:flex;align-items:center;gap:6px;color:#8b97a6;';
        const out = doc.createElement('span');
        setGridIcon(out, 'minus', { size: 15 });
        out.setAttribute('aria-hidden', 'true');
        const slider = doc.createElement('input');
        slider.type = 'range';
        slider.min = '-100';
        slider.max = '100';
        slider.step = '1';
        slider.value = '0';
        slider.title = 'Drag left to zoom out or right to zoom in';
        slider.setAttribute('aria-label', 'Adjust page zoom');
        slider.style.cssText = 'flex:1;min-width:0;margin:0;accent-color:#7aa2f7;cursor:ew-resize;';
        const into = doc.createElement('span');
        setGridIcon(into, 'plus', { size: 15 });
        into.setAttribute('aria-hidden', 'true');
        scrubRow.append(out, slider, into);

        const reset = doc.createElement('button');
        reset.type = 'button';
        reset.textContent = 'Reset zoom';
        reset.title = 'Reset zoom to 100%';
        reset.setAttribute('role', 'menuitem');
        reset.style.cssText = 'width:100%;padding:5px 7px;border:1px solid #2a3138;' +
            'border-radius:6px;background:#1f252d;text-align:center;color:#e8eef5;cursor:pointer;';

        let baseline = activeTab()?.zoom || 0;
        const sync = () => {
            const level = activeTab()?.zoom || 0;
            readout.textContent = `Zoom — ${formatZoomPercent(level)}%`;
            reset.disabled = level === 0;
            reset.style.color = reset.disabled ? '#5d6875' : '#e8eef5';
            reset.style.cursor = reset.disabled ? 'default' : 'pointer';
        };
        const recenter = () => {
            slider.value = '0';
            baseline = activeTab()?.zoom || 0;
            sync();
        };
        slider.addEventListener('pointerdown', () => {
            baseline = activeTab()?.zoom || 0;
        });
        slider.addEventListener('input', () => {
            const offset = Number(slider.value);
            if (!Number.isFinite(offset)) return;
            setZoom(baseline + (offset / 100) * ZOOM_SCRUB_LEVEL_SPAN);
            sync();
        });
        for (const type of ['pointerup', 'pointercancel', 'change']) {
            slider.addEventListener(type, recenter);
        }
        // A spring-loaded control has no meaningful min/max keyboard position.
        // Arrow keys make one normal zoom step and leave the thumb centered.
        slider.addEventListener('keydown', (event) => {
            const direction = ['ArrowRight', 'ArrowUp'].includes(event.key)
                ? 1
                : (['ArrowLeft', 'ArrowDown'].includes(event.key) ? -1 : 0);
            if (!direction) {
                if (event.key === 'Home' || event.key === 'End') {
                    event.preventDefault();
                    recenter();
                }
                return;
            }
            event.preventDefault();
            setZoom((activeTab()?.zoom || 0) + direction * PANEL_ZOOM_STEP);
            recenter();
        });
        reset.addEventListener('click', () => {
            if (reset.disabled) return;
            setZoom(0);
            recenter();
        });
        section.append(readout, scrubRow, reset);
        sync();
        return section;
    };

    // The ⋯ menu: everything that reads or reshapes the current page, kept off
    // the toolbar row so the address bar keeps its width. Items are built at
    // open, so zoom bounds and the pop-out's availability are current.
    const openBrowserMenu = () => {
        const tab = activeTab();
        openChromeMenu({
            label: 'Browser menu',
            left: (menuButton.offsetLeft || 0) + (menuButton.offsetWidth || 26)
                - CHROME_MENU_WIDTH,
            top: (bar.offsetTop || 0) + (bar.offsetHeight || 34),
            items: [
                {
                    label: 'New window',
                    enabled: !!tab?.surfaceId && typeof options.onOpenWindow === 'function',
                    run: () => { void openActiveInNewGridWindow(); }
                },
                {
                    label: 'New incognito tab',
                    enabled: !sharedMode && panel.tabs.length < MAX_PANEL_TABS,
                    run: openIncognitoTab
                },
                {
                    label: 'New external window',
                    enabled: !!tab?.surfaceId,
                    run: () => { void openActiveInNewExternalWindow(); }
                },
                {
                    label: 'Find on page',
                    enabled: true,
                    divider: true,
                    run: () => toggleFind(true)
                },
                {
                    label: 'History',
                    enabled: true,
                    run: () => toggleHistory(true)
                },
                {
                    label: 'Bookmarks',
                    enabled: !sharedMode,
                    run: showBookmarks
                },
                {
                    render: buildZoomControl,
                    divider: true,
                },
                {
                    label: 'Settings',
                    enabled: !sharedMode,
                    divider: true,
                    run: () => showOverlay('settings')
                },
                {
                    label: 'Move current tab to a browser window',
                    enabled: !sharedMode && !!tab?.surfaceId,
                    divider: true,
                    run: () => { void popOutActiveTab(); }
                },
                {
                    label: 'Clear browsing data…',
                    enabled: !sharedMode
                        && typeof bridge.browserPanel.clearData === 'function',
                    divider: true,
                    run: () => openClearDataConfirm()
                }
            ]
        });
    };
    menuButton.addEventListener('click', openBrowserMenu);

    // Clearing signs every panel out of every site, so the menu asks twice —
    // the second menu IS the confirmation, in the same chrome idiom, with the
    // harmless answer listed last where a hasty second click lands.
    const openClearDataConfirm = () => {
        openChromeMenu({
            label: 'Clear browsing data',
            left: (menuButton.offsetLeft || 0) + (menuButton.offsetWidth || 26)
                - CHROME_MENU_WIDTH,
            top: (bar.offsetTop || 0) + (bar.offsetHeight || 34),
            items: [
                {
                    label: 'Sign out of every site and clear data',
                    enabled: true,
                    run: () => { void clearBrowsingData(); }
                },
                {
                    label: 'Keep browsing data',
                    enabled: true,
                    run: () => {}
                }
            ]
        });
    };
    let clearingData = false;
    const clearBrowsingData = async () => {
        if (clearingData) return;
        clearingData = true;
        try {
            // Main empties both jars and reloads every affected guest itself,
            // in every window — nothing more to drive from here.
            await bridge.browserPanel.clearData();
        } catch (error) {
            const tab = activeTab();
            if (tab) {
                tab.error = error?.message || 'Could not clear browsing data';
                syncToolbar();
            }
        } finally {
            clearingData = false;
        }
    };
    // Pointer events, and the capture, are both load-bearing. Measured: the press
    // lands on this strip as a trusted mousedown, and then not one move follows —
    // once the pointer is over the page the compositor routes moves to the guest,
    // and both drags that matter (the window's own, and the world's entity drag)
    // listen for `mousemove` on `window`. So the pointer is captured here and the
    // gesture relayed as the mouse events those drags already understand, which
    // keeps one drag implementation rather than a second one for full screen.
    for (const target of [fullscreenHotspot, leaveFullscreen]) {
        // Reaching for the corner brings it back; leaving starts the fade again.
        target.addEventListener('pointerenter', () => showLeaveButton({ fade: false }));
        target.addEventListener('pointermove', () => showLeaveButton({ fade: false }));
        target.addEventListener('pointerleave', () => {
            if (panel.fullscreen) showLeaveButton({ fade: panel.trusted });
        });
    }
    leaveFullscreen.addEventListener('click', () => {
        send(activeTab(), 'exit-fullscreen');
        // Optimistic, like the zoom controls: the chrome comes back on the click
        // rather than on the round trip, so the way out cannot be held up by the
        // page whose full screen is being left.
        panel.fullscreen = false;
        applyFullscreen(false);
        syncToolbar();
    });

    const setZoom = (level) => {
        const tab = activeTab();
        if (!tab) return;
        const next = clampPanelZoom(level);
        send(tab, 'set-zoom', { level: next });
        // Optimistic, so repeated steps compound instead of all stepping from
        // the same stale level while the state push is in flight. An incognito
        // tab reads the profile's remembered zoom but never writes it.
        tab.zoom = next;
        tab.zoomIntent = next;
        if (tab.zoomHost && !tab.incognito) rememberHostZoom(tab.zoomHost, next);
    };

    // Sessions persist by default, so the deliberate act is the ephemeral one:
    // a fresh incognito tab in the shared in-memory jar, which main clears when
    // the last incognito surface anywhere closes. This replaced the old
    // per-panel "stay signed in" toggle when persistence became the default —
    // per tab is both what browsers trained everyone to expect and a smaller
    // boundary to reason about than a whole panel flipping jars at once. It is
    // reached from the ⋯ menu, from the tab menu, and by right-clicking +.
    const openIncognitoTab = () => {
        void openTab({ url: newTabUrl(), activate: true, incognito: true });
    };

    const syncSharingChrome = () => {
        if (!sharedMode) return;
        shareLive.textContent = panel.shareEnabled ? 'LIVE' : 'Paused';
        shareLive.style.color = panel.shareEnabled ? '#5ee7a0' : '#f5b85c';
        shareLive.title = panel.shareEnabled
            ? 'Live browser sharing is on — click to pause'
            : 'Browser sharing is paused — click to resume';
        shareLive.setAttribute('aria-label', shareLive.title);
        shareLive.setAttribute('aria-pressed', String(panel.shareEnabled));
        allowControl.textContent = panel.allowControl ? 'Control' : 'View';
        allowControl.style.color = panel.allowControl ? '#a78bfa' : '#cfd8e3';
        allowControl.title = panel.allowControl
            ? 'Remote control is allowed — click for view only'
            : 'View only — click to allow remote control';
        allowControl.setAttribute('aria-label', allowControl.title);
        allowControl.setAttribute('aria-pressed', String(panel.allowControl));
    };
    syncSharingChrome();

    shareLive.addEventListener('click', async () => {
        if (!sharedMode) {
            if (shareLive.disabled) return;
            shareLive.disabled = true;
            const tab = activeTab();
            try {
                await options.onShareRequested?.({
                    // The address starts a new owner-local, ephemeral guest.
                    // The public window carries opaque sharing ids only.
                    url: tab?.url || normalizeWebUrl(address.value) || null
                });
            } finally {
                shareLive.disabled = false;
            }
            return;
        }
        if (shareLive.disabled) return;
        shareLive.disabled = true;
        const next = !panel.shareEnabled;
        try {
            const accepted = await options.onShareEnabledChanged?.(next);
            panel.shareEnabled = accepted !== false ? next : panel.shareEnabled;
            if (!panel.shareEnabled) panel.allowControl = false;
            syncSharingChrome();
        } finally {
            shareLive.disabled = false;
        }
    });

    allowControl.addEventListener('click', async () => {
        if (!sharedMode || !panel.shareEnabled || allowControl.disabled) return;
        allowControl.disabled = true;
        const next = !panel.allowControl;
        try {
            const accepted = await options.onControlChanged?.(next);
            panel.allowControl = accepted !== false ? next : panel.allowControl;
            syncSharingChrome();
        } finally {
            allowControl.disabled = false;
        }
    });

    let popOutBusy = false;
    let openGridWindowBusy = false;
    let openExternalWindowBusy = false;
    const currentPageUrl = () =>
        normalizeWebUrl(activeTab()?.url) || normalizeWebUrl(address.value) || homeUrl();

    const openActiveInNewGridWindow = async () => {
        const tab = activeTab();
        if (!tab?.surfaceId
            || typeof options.onOpenWindow !== 'function'
            || openGridWindowBusy) return;
        openGridWindowBusy = true;
        try {
            await options.onOpenWindow({ url: currentPageUrl() });
        } catch (error) {
            tab.error = error?.message || 'Could not open a new window';
            syncToolbar();
        } finally {
            openGridWindowBusy = false;
        }
    };

    const openActiveInNewExternalWindow = async () => {
        const tab = activeTab();
        if (!tab?.surfaceId || openExternalWindowBusy) return;
        openExternalWindowBusy = true;
        try {
            const result = await bridge.browserPanel.command(tab.surfaceId, 'open-window', {
                url: currentPageUrl()
            });
            if (!result?.openedWindow) throw new Error('No external window opened');
        } catch (error) {
            tab.error = error?.message || 'Could not open an external window';
            syncToolbar();
        } finally {
            openExternalWindowBusy = false;
        }
    };

    const popOutActiveTab = async () => {
        const tab = activeTab();
        if (!tab?.surfaceId || popOutBusy) return;
        popOutBusy = true;
        try {
            // The address is a suggestion for a panel sitting on about:blank;
            // main prefers the page it actually has.
            const result = await bridge.browserPanel.command(tab.surfaceId, 'pop-out', {
                url: normalizeWebUrl(address.value) || homeUrl()
            });
            if (!result?.poppedOut) throw new Error('No browser window opened');
            // Main released the surface as part of the pop-out, so tell the
            // bridge to drop its side too; without this the detached guest
            // element and its host stay retained for the life of the renderer.
            bridge.browserPanel.forget?.(tab.surfaceId);
            tab.surfaceId = null;
            await closeTab(tab.id);
        } catch (error) {
            // The surface is intact — main opens the window before it gives it
            // up — so say what happened and leave the tab alone.
            tab.error = error?.message || 'Could not open a browser window';
            syncToolbar();
        } finally {
            popOutBusy = false;
        }
    };

    // ------------------------------------------------------------- controller
    // What the module drives the panel through, so it never touches surface ids
    // or tabs directly.
    container._gridBrowserPanel = {
        captureSession,
        get tabCount() { return panel.tabs.length; },
        get activeSurfaceId() { return activeTab()?.surfaceId || null; },
        get shareEnabled() { return panel.shareEnabled; },
        get allowControl() { return panel.allowControl; },
        setSharingState({ shareEnabled, allowControl } = {}) {
            if (!sharedMode) return false;
            panel.shareEnabled = shareEnabled === true;
            panel.allowControl = panel.shareEnabled && allowControl === true;
            syncSharingChrome();
            return true;
        },
        setVisible(visible) {
            for (const tab of panel.tabs) send(tab, 'set-visible', { visible });
        },
        // Placement decides where the open pages are remembered, so a panel put
        // into the world keeps its tabs against its anchor and a retracted one
        // goes back to being "the last desktop panel".
        setScope(nextScope) {
            const next = nextScope || null;
            if (next === scope) return;
            const previous = scope;
            scope = next;
            if (sharedMode) return;
            // The pages move with the panel, so the record they came from goes.
            if (previous) forgetPlacedTabs(previous);
            flushSession();
        },
        async release() {
            released = true;
            drag = null;
            doc.removeEventListener('pointermove', moveDragFromDocument, true);
            doc.removeEventListener('pointerup', endDragFromDocument, true);
            doc.removeEventListener('pointercancel', endDragFromDocument, true);
            stopWatchingMediaVolume();
            // The store keeps a strong reference to this panel's listener, so a
            // panel that is not released here outlives its own window.
            stopWatchingRecords();
            clearTimeout(fadeTimer);
            // Flush before releasing: the debounced write is what remembers the
            // open pages, and closing the panel is exactly when it matters.
            flushSession();
            clearTimeout(historyTimer);
            historyTimer = null;
            pendingVisit = null;
            closeMenu?.();
            const releasing = panel.tabs.map((tab) => releaseTabSurface(tab));
            panel.tabs = [];
            panel.activeId = null;
            options.onActiveSurface?.(null);
            await Promise.all(releasing);
        },
        openTab
    };

    syncToolbar();

    // Opening tabs is the LAST thing this does, deliberately: a caller that
    // cannot build this chrome at all (a plain browser without the panel bridge,
    // or a DOM missing a method) falls back to the iframe panel and drops this
    // container, so no surface may exist before the chrome is known to be built.
    const restore = Array.isArray(options.restoreTabs) && options.restoreTabs.length > 0
        ? options.restoreTabs.slice(0, MAX_PANEL_TABS)
        : null;
    if (restore) {
        const activeIndex = Number.isInteger(options.restoreActiveIndex)
            ? Math.min(Math.max(0, options.restoreActiveIndex), restore.length - 1)
            : 0;
        for (const url of restore) {
            void openTab({ url, activate: false, deferActivation: true });
        }
        activateTab(panel.tabs[activeIndex]?.id);
    } else {
        void openTab({ url: normalizeWebUrl(params.url) || null, activate: true });
    }
    return container;
}
