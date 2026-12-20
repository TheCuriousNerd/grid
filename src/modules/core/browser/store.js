// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Everything the browser remembers between panels, reloads and restarts, in
// profile-scoped localStorage through core.storage.
//
// Conventions follow the records already in the repo (ChatPanel's 'chatWindow:v1'
// is the fullest): a module-prefixed ':v1' key, an in-payload `version` checked
// on read, a hard entry cap enforced on both read and write, and validation of
// every entry rather than trust in what was stored. None of this is replicated
// or shared — a browsing history is the most private thing Grid holds, so it
// stays in the profile's own localStorage and never reaches an anchor, a space
// save or a peer.

import {
    CUSTOM_SEARCH_ENGINE_ID,
    SEARCH_ENGINES,
    normalizeWebUrl,
    searchUrlForEngine
} from './urls.js';

const VERSION = 1;
const SEARCH_ENGINE_IDS = new Set(SEARCH_ENGINES.map((engine) => engine.id));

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
export const PANEL_HOME_KEY = 'core.browser:home:v1';
export const PANEL_HISTORY_KEY = 'core.browser:history:v1';
export const PANEL_SESSION_KEY = 'core.browser:session:v1';
export const PANEL_PLACED_TABS_KEY = 'core.browser:placedTabs:v1';
export const PANEL_BOOKMARKS_KEY = 'core.browser:bookmarks:v1';
export const PANEL_SETTINGS_KEY = 'core.browser:settings:v1';

// User-driven growth in localStorage, so it is bounded. Oldest-written entries go
// first; a zoom nobody has touched in 200 sites is not worth keeping.
const MAX_REMEMBERED_ZOOM_HOSTS = 200;
// Roughly a week of ordinary browsing, and small enough that the whole record
// stays well inside a localStorage value.
export const MAX_HISTORY_ENTRIES = 300;
// The tab cap a panel enforces, so a restored session can never exceed it.
export const MAX_PANEL_TABS = 8;
// Placed panels whose tabs are remembered. Oldest-written entity goes first.
const MAX_PLACED_PANELS = 32;
// Bookmarks are a hand-curated list rather than something browsing grows, so
// the cap is a guard against a runaway caller rather than a working limit. It
// is enforced by REFUSING the next one: silently dropping the oldest bookmark
// to make room would throw away something the user deliberately kept.
export const MAX_BOOKMARKS = 200;
const MAX_PERSISTED_URL_LENGTH = 4096;
const MAX_HISTORY_RECORD_BYTES = 512 * 1024;
const MAX_PLACED_TABS_RECORD_BYTES = 512 * 1024;
const MAX_BOOKMARKS_RECORD_BYTES = 512 * 1024;
const MAX_TITLE_LENGTH = 300;

function serializedBytes(value) {
    try {
        return new TextEncoder().encode(JSON.stringify(value)).byteLength;
    } catch {
        return Number.POSITIVE_INFINITY;
    }
}

function normalizePersistedUrl(value) {
    const normalized = normalizeWebUrl(value);
    return normalized && normalized.length <= MAX_PERSISTED_URL_LENGTH ? normalized : null;
}

// Resolved live per call, never cached: core.storage may hot-swap underneath us,
// and a panel outlives any single instance of it.
function storage(grid = globalThis.grid) {
    return grid?.modules?.get?.('core.storage')?.api || null;
}

function readRecord(key, grid) {
    const stored = storage(grid)?.get?.(key, null);
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return null;
    if (stored.version !== VERSION) return null;
    return stored;
}

function writeRecord(key, value, grid) {
    const api = storage(grid);
    if (!api?.set) return false;
    try {
        return api.set(key, { version: VERSION, ...value }) !== false;
    } catch (error) {
        console.warn(`[Browser] Could not persist ${key}:`, error?.message || error);
        return false;
    }
}

// Every panel in a profile reads the records below, so a write in one has to
// reach the others: a page bookmarked in one panel belongs on every bookmarks
// bar at once, and a settings change applies to the panels already open rather
// than only to the next one opened. Deliberately renderer-local and
// fire-and-forget — nothing here crosses a process, a profile or a peer.
//
// Only the records a panel keeps on screen announce themselves. Browsing
// history is written on every navigation and read when its overlay opens, so
// broadcasting each visit would be churn for something nobody is looking at;
// clearing it does announce, because that is a change a stale open overlay
// would otherwise keep showing.
const recordListeners = new Set();

export function onBrowserRecordsChanged(handler) {
    if (typeof handler !== 'function') return () => {};
    recordListeners.add(handler);
    return () => recordListeners.delete(handler);
}

function announce(key) {
    for (const handler of [...recordListeners]) {
        try {
            handler(key);
        } catch (error) {
            // One panel's render failing must not stop the others updating.
            console.warn('[Browser] A record listener failed:', error?.message || error);
        }
    }
}

export function clampPanelZoom(level) {
    const numeric = Number(level);
    if (!Number.isFinite(numeric)) return 0;
    return Math.min(PANEL_MAX_ZOOM_LEVEL, Math.max(PANEL_MIN_ZOOM_LEVEL, numeric));
}

export function formatZoomPercent(level) {
    return Math.round(ZOOM_BASE ** clampPanelZoom(level) * 100);
}

export function readHostZoom(host, grid = globalThis.grid) {
    if (!host) return null;
    const stored = storage(grid)?.get?.(PANEL_ZOOM_KEY, {});
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return null;
    const level = Number(stored[host]);
    return Number.isFinite(level) ? clampPanelZoom(level) : null;
}

export function rememberHostZoom(host, level, grid = globalThis.grid) {
    const api = storage(grid);
    if (!host || !api?.get || !api?.set) return false;
    const stored = api.get(PANEL_ZOOM_KEY, {});
    const map = stored && typeof stored === 'object' && !Array.isArray(stored) ? { ...stored } : {};
    const clamped = clampPanelZoom(level);
    // 0 (100%) is STORED rather than treated as "no entry". It used to be a
    // delete sentinel, which was right while a missing entry meant "leave the
    // guest alone" — but Settings can now set a default zoom, so a missing
    // entry means "use the default" and deleting would make 100% the one level
    // a site could never be pinned at. This does not grow the map from passive
    // browsing: the only caller is an explicit zoom gesture.
    // Re-inserted so insertion order tracks recency for the eviction below.
    delete map[host];
    map[host] = clamped;
    const hosts = Object.keys(map);
    for (const stale of hosts.slice(0, Math.max(0, hosts.length - MAX_REMEMBERED_ZOOM_HOSTS))) {
        delete map[stale];
    }
    return api.set(PANEL_ZOOM_KEY, map) !== false;
}

// ---------------------------------------------------------------------------
// Home page
// ---------------------------------------------------------------------------

/** The home page, or null when the user has never set one (callers use the default). */
export function readHomeUrl(grid = globalThis.grid) {
    const record = readRecord(PANEL_HOME_KEY, grid);
    return normalizeWebUrl(record?.url) || null;
}

/** Set the home page. A null or unusable address clears it back to the default. */
export function writeHomeUrl(url, grid = globalThis.grid) {
    const api = storage(grid);
    if (!api?.set) return false;
    const normalized = normalizeWebUrl(url);
    if (!normalized) {
        api.remove?.(PANEL_HOME_KEY);
        announce(PANEL_HOME_KEY);
        return true;
    }
    const written = writeRecord(PANEL_HOME_KEY, { url: normalized }, grid);
    if (written) announce(PANEL_HOME_KEY);
    return written;
}

// ---------------------------------------------------------------------------
// Browsing history
// ---------------------------------------------------------------------------

function sanitizeHistoryEntry(entry) {
    if (!entry || typeof entry !== 'object') return null;
    const url = normalizePersistedUrl(entry.url);
    if (!url) return null;
    const at = Number(entry.at);
    return {
        url,
        // Page-controlled text: kept short, and every consumer writes it with
        // textContent rather than markup.
        title: typeof entry.title === 'string' ? entry.title.slice(0, 300) : '',
        at: Number.isFinite(at) ? at : 0
    };
}

/** Visited pages, newest first. */
export function readBrowsingHistory(grid = globalThis.grid) {
    const record = readRecord(PANEL_HISTORY_KEY, grid);
    if (!Array.isArray(record?.entries)) return [];
    return record.entries
        .map(sanitizeHistoryEntry)
        .filter(Boolean)
        .slice(0, MAX_HISTORY_ENTRIES);
}

/**
 * Record a visit: one entry per address, ordered by when it was last seen, the
 * way a browser's own history list reads.
 *
 * Moving a repeat to the front rather than appending is what keeps the record
 * honest once a panel has tabs. A page's title arrives after its navigation,
 * and several tabs push state at once, so the same address legitimately arrives
 * more than once and never in a predictable order: appending would fill the list
 * with duplicates, and collapsing only against the newest entry would strand a
 * title behind whatever another tab reported in between.
 */
export function recordBrowsingHistory(entry, grid = globalThis.grid) {
    const sanitized = sanitizeHistoryEntry({ at: Date.now(), ...entry });
    if (!sanitized) return false;
    const entries = readBrowsingHistory(grid);
    const seen = entries.findIndex((existing) => existing.url === sanitized.url);
    if (seen !== -1) {
        const [existing] = entries.splice(seen, 1);
        // A later visit must never blank a title that was already learned.
        if (!sanitized.title) sanitized.title = existing.title;
        // Already the newest entry with nothing new to say: not worth a write.
        if (seen === 0 && existing.title === sanitized.title) return false;
    }
    entries.unshift(sanitized);
    const bounded = entries.slice(0, MAX_HISTORY_ENTRIES);
    while (bounded.length > 0
        && serializedBytes({ version: VERSION, entries: bounded }) > MAX_HISTORY_RECORD_BYTES) {
        bounded.pop();
    }
    return writeRecord(PANEL_HISTORY_KEY, { entries: bounded }, grid);
}

export function clearBrowsingHistory(grid = globalThis.grid) {
    const api = storage(grid);
    if (!api?.remove) return false;
    api.remove(PANEL_HISTORY_KEY);
    announce(PANEL_HISTORY_KEY);
    return true;
}

// ---------------------------------------------------------------------------
// Which pages a panel had open
// ---------------------------------------------------------------------------

function sanitizeSession(value) {
    if (!value || typeof value !== 'object') return null;
    const tabs = Array.isArray(value.tabs) ? value.tabs : [];
    const urls = tabs
        .map((tab) => normalizePersistedUrl(typeof tab === 'string' ? tab : tab?.url))
        .filter(Boolean)
        .slice(0, MAX_PANEL_TABS);
    if (urls.length === 0) return null;
    const index = Number(value.activeIndex);
    return {
        tabs: urls,
        activeIndex: Number.isInteger(index) && index >= 0 && index < urls.length ? index : 0
    };
}

/**
 * The pages the last desktop panel had open. Restored into the next desktop
 * panel opened without an explicit address — "carry on where I left off", which
 * is what closing and reopening a browser is expected to do.
 */
export function readPanelSession(grid = globalThis.grid) {
    return sanitizeSession(readRecord(PANEL_SESSION_KEY, grid));
}

export function writePanelSession(session, grid = globalThis.grid) {
    const sanitized = sanitizeSession(session);
    if (!sanitized) {
        // An empty panel is a real state to remember: it stops a stale session
        // reappearing after the user deliberately closed every tab.
        storage(grid)?.remove?.(PANEL_SESSION_KEY);
        return true;
    }
    return writeRecord(PANEL_SESSION_KEY, sanitized, grid);
}

/**
 * The pages a panel placed in the world had open, keyed by its anchor entity.
 * A placed panel's own `params` only ever carried the address it was opened
 * with, so before this a restart rebuilt it on that first page with every other
 * tab gone.
 */
export function readPlacedTabs(entityId, grid = globalThis.grid) {
    if (!entityId) return null;
    const record = readRecord(PANEL_PLACED_TABS_KEY, grid);
    if (!record?.panels || typeof record.panels !== 'object') return null;
    return sanitizeSession(record.panels[entityId]);
}

export function writePlacedTabs(entityId, session, grid = globalThis.grid) {
    if (!entityId) return false;
    const record = readRecord(PANEL_PLACED_TABS_KEY, grid);
    const panels = record?.panels && typeof record.panels === 'object' && !Array.isArray(record.panels)
        ? { ...record.panels }
        : {};
    const sanitized = sanitizeSession(session);
    // Re-insert so insertion order tracks recency for the eviction below.
    delete panels[entityId];
    if (sanitized) panels[entityId] = sanitized;
    for (const stale of Object.keys(panels).slice(0, Math.max(0, Object.keys(panels).length - MAX_PLACED_PANELS))) {
        delete panels[stale];
    }
    while (Object.keys(panels).length > 0
        && serializedBytes({ version: VERSION, panels }) > MAX_PLACED_TABS_RECORD_BYTES) {
        delete panels[Object.keys(panels)[0]];
    }
    return writeRecord(PANEL_PLACED_TABS_KEY, { panels }, grid);
}

export function forgetPlacedTabs(entityId, grid = globalThis.grid) {
    return writePlacedTabs(entityId, null, grid);
}

// ---------------------------------------------------------------------------
// Bookmarks
// ---------------------------------------------------------------------------

function sanitizeBookmark(entry) {
    if (!entry || typeof entry !== 'object') return null;
    const url = normalizePersistedUrl(entry.url);
    if (!url) return null;
    const at = Number(entry.at);
    return {
        url,
        // A name the user may have typed, or a title the page supplied. Every
        // consumer writes it with textContent rather than markup.
        title: typeof entry.title === 'string' ? entry.title.slice(0, MAX_TITLE_LENGTH) : '',
        at: Number.isFinite(at) ? at : 0
    };
}

/**
 * The bookmarks bar's order IS the stored order, so this list is never sorted
 * on read — it is exactly what the user arranged. One entry per address: an
 * address bookmarked twice is one bookmark, which is what makes the star a
 * toggle rather than a counter.
 */
export function readBookmarks(grid = globalThis.grid) {
    const record = readRecord(PANEL_BOOKMARKS_KEY, grid);
    if (!Array.isArray(record?.entries)) return [];
    const seen = new Set();
    const entries = [];
    for (const candidate of record.entries) {
        const bookmark = sanitizeBookmark(candidate);
        if (!bookmark || seen.has(bookmark.url)) continue;
        seen.add(bookmark.url);
        entries.push(bookmark);
        if (entries.length >= MAX_BOOKMARKS) break;
    }
    return entries;
}

export function writeBookmarks(entries, grid = globalThis.grid) {
    const api = storage(grid);
    if (!api?.set) return false;
    // Only an explicit empty LIST clears the record. Something that is not a
    // list at all, or a list whose every entry turns out to be unusable, is a
    // caller with a bug — and must not be able to erase a list the user built
    // by hand. Clearing on purpose is clearBookmarks(), or writeBookmarks([]).
    if (!Array.isArray(entries)) return false;
    const seen = new Set();
    const bounded = [];
    for (const candidate of entries) {
        const bookmark = sanitizeBookmark(candidate);
        if (!bookmark || seen.has(bookmark.url)) continue;
        seen.add(bookmark.url);
        bounded.push(bookmark);
        if (bounded.length >= MAX_BOOKMARKS) break;
    }
    if (bounded.length === 0) {
        if (entries.length > 0) return false;
        api.remove?.(PANEL_BOOKMARKS_KEY);
        announce(PANEL_BOOKMARKS_KEY);
        return true;
    }
    // REFUSED rather than trimmed. History trims because its oldest entries are
    // incidental; every bookmark here was kept on purpose, so a rename or a
    // reorder that would not fit must leave the record alone instead of eating
    // whatever sat at the end of the bar.
    if (serializedBytes({ version: VERSION, entries: bounded }) > MAX_BOOKMARKS_RECORD_BYTES) {
        return false;
    }
    const written = writeRecord(PANEL_BOOKMARKS_KEY, { entries: bounded }, grid);
    if (written) announce(PANEL_BOOKMARKS_KEY);
    return written;
}

export function isBookmarked(url, grid = globalThis.grid) {
    const normalized = normalizePersistedUrl(url);
    if (!normalized) return false;
    return readBookmarks(grid).some((entry) => entry.url === normalized);
}

/**
 * Bookmark a page. New bookmarks go to the END of the list, so the bar grows
 * rightward and nothing the user already placed moves underneath their pointer.
 * Bookmarking an address that is already bookmarked only fills in a name it did
 * not have yet — it never moves the entry and never overwrites a name the user
 * typed, because the page's own title arrives after the navigation and would
 * otherwise undo a rename on the next visit.
 */
export function addBookmark(entry, grid = globalThis.grid) {
    const sanitized = sanitizeBookmark({ at: Date.now(), ...entry });
    if (!sanitized) return false;
    const entries = readBookmarks(grid);
    const index = entries.findIndex((existing) => existing.url === sanitized.url);
    if (index !== -1) {
        if (!sanitized.title || entries[index].title) return false;
        entries[index] = { ...entries[index], title: sanitized.title };
        return writeBookmarks(entries, grid);
    }
    if (entries.length >= MAX_BOOKMARKS) return false;
    entries.push(sanitized);
    // writeBookmarks refuses a record that would not fit, so this is a straight
    // pass-through of "was it kept" rather than "was something written".
    return writeBookmarks(entries, grid);
}

export function removeBookmark(url, grid = globalThis.grid) {
    const normalized = normalizePersistedUrl(url);
    if (!normalized) return false;
    const entries = readBookmarks(grid);
    const remaining = entries.filter((entry) => entry.url !== normalized);
    if (remaining.length === entries.length) return false;
    return writeBookmarks(remaining, grid);
}

/** Rename a bookmark. An empty name goes back to showing the address's host. */
export function renameBookmark(url, title, grid = globalThis.grid) {
    const normalized = normalizePersistedUrl(url);
    if (!normalized) return false;
    const entries = readBookmarks(grid);
    const index = entries.findIndex((entry) => entry.url === normalized);
    if (index === -1) return false;
    const named = typeof title === 'string' ? title.trim().slice(0, MAX_TITLE_LENGTH) : '';
    if (named === entries[index].title) return false;
    entries[index] = { ...entries[index], title: named };
    return writeBookmarks(entries, grid);
}

/** Move a bookmark along the bar. Returns false at either end. */
export function moveBookmark(url, delta, grid = globalThis.grid) {
    const normalized = normalizePersistedUrl(url);
    const step = Number(delta);
    if (!normalized || !Number.isFinite(step) || step === 0) return false;
    const entries = readBookmarks(grid);
    const from = entries.findIndex((entry) => entry.url === normalized);
    if (from === -1) return false;
    const to = Math.min(entries.length - 1, Math.max(0, from + Math.trunc(step)));
    if (to === from) return false;
    const [moving] = entries.splice(from, 1);
    entries.splice(to, 0, moving);
    return writeBookmarks(entries, grid);
}

export function clearBookmarks(grid = globalThis.grid) {
    const api = storage(grid);
    if (!api?.remove) return false;
    api.remove(PANEL_BOOKMARKS_KEY);
    announce(PANEL_BOOKMARKS_KEY);
    return true;
}

// ---------------------------------------------------------------------------
// Browser settings
// ---------------------------------------------------------------------------

// Every value is one of a fixed set, so a hand-edited or corrupted record can
// only ever fall back to the default rather than putting the panel into a state
// its chrome cannot represent.
export const STARTUP_MODES = Object.freeze(['restore', 'home']);
export const NEW_TAB_MODES = Object.freeze(['home', 'blank']);
export const BOOKMARKS_BAR_MODES = Object.freeze(['always', 'home', 'never']);

export const DEFAULT_BROWSER_SETTINGS = Object.freeze({
    // What a panel opened with no address does. 'restore' is the behavior that
    // shipped before there was a setting, so it stays the default.
    startup: 'restore',
    newTab: 'home',
    searchEngine: 'duckduckgo',
    // Only consulted while searchEngine is 'custom'; kept even when it is not,
    // so switching away from a custom engine and back does not lose it.
    searchUrl: '',
    bookmarksBar: 'always',
    // A zoom level (an exponent of 1.2, as everywhere else here) applied to
    // sites with no remembered level of their own.
    defaultZoom: 0,
    saveHistory: true
});

const oneOf = (value, allowed, fallback) => (allowed.includes(value) ? value : fallback);

/** The settings, always complete: unknown or missing values read as defaults. */
export function readBrowserSettings(grid = globalThis.grid) {
    const record = readRecord(PANEL_SETTINGS_KEY, grid) || {};
    const knownEngine = record.searchEngine === CUSTOM_SEARCH_ENGINE_ID
        || SEARCH_ENGINE_IDS.has(record.searchEngine);
    return {
        startup: oneOf(record.startup, STARTUP_MODES, DEFAULT_BROWSER_SETTINGS.startup),
        newTab: oneOf(record.newTab, NEW_TAB_MODES, DEFAULT_BROWSER_SETTINGS.newTab),
        searchEngine: knownEngine ? record.searchEngine : DEFAULT_BROWSER_SETTINGS.searchEngine,
        searchUrl: normalizeWebUrl(record.searchUrl) || DEFAULT_BROWSER_SETTINGS.searchUrl,
        bookmarksBar: oneOf(
            record.bookmarksBar, BOOKMARKS_BAR_MODES, DEFAULT_BROWSER_SETTINGS.bookmarksBar
        ),
        defaultZoom: clampPanelZoom(record.defaultZoom),
        saveHistory: record.saveHistory !== false
    };
}

/** Change some settings. Everything not named keeps its current value. */
export function writeBrowserSettings(patch, grid = globalThis.grid) {
    if (!patch || typeof patch !== 'object') return false;
    const next = { ...readBrowserSettings(grid), ...patch };
    const written = writeRecord(PANEL_SETTINGS_KEY, {
        startup: oneOf(next.startup, STARTUP_MODES, DEFAULT_BROWSER_SETTINGS.startup),
        newTab: oneOf(next.newTab, NEW_TAB_MODES, DEFAULT_BROWSER_SETTINGS.newTab),
        searchEngine: next.searchEngine === CUSTOM_SEARCH_ENGINE_ID
            || SEARCH_ENGINE_IDS.has(next.searchEngine)
            ? next.searchEngine
            : DEFAULT_BROWSER_SETTINGS.searchEngine,
        searchUrl: normalizeWebUrl(next.searchUrl) || DEFAULT_BROWSER_SETTINGS.searchUrl,
        bookmarksBar: oneOf(
            next.bookmarksBar, BOOKMARKS_BAR_MODES, DEFAULT_BROWSER_SETTINGS.bookmarksBar
        ),
        defaultZoom: clampPanelZoom(next.defaultZoom),
        saveHistory: next.saveHistory !== false
    }, grid);
    if (written) announce(PANEL_SETTINGS_KEY);
    return written;
}

/** The address a search from the address bar goes to, per the settings. */
export function readSearchUrl(grid = globalThis.grid) {
    const settings = readBrowserSettings(grid);
    return searchUrlForEngine(settings.searchEngine, settings.searchUrl);
}
