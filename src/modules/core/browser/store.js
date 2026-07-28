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

import { normalizeWebUrl } from './urls.js';

const VERSION = 1;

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
const MAX_PERSISTED_URL_LENGTH = 4096;
const MAX_HISTORY_RECORD_BYTES = 512 * 1024;
const MAX_PLACED_TABS_RECORD_BYTES = 512 * 1024;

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
        return true;
    }
    return writeRecord(PANEL_HOME_KEY, { url: normalized }, grid);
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
