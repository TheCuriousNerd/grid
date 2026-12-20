// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Ownership and webPreferences policy for in-Grid browser panels. Pure: no
// Electron imports, so Node test suites can exercise it (same contract as
// browser-urls.js and browser-session.js).
//
// The identity problem this solves, and why it looks the way it does:
//
// A panel's <webview> is re-attached every time the window moves in the DOM,
// which happens at least twice per place-in-3D / retract cycle. Each re-attach
// destroys the guest, creates a new one, and re-fires `will-attach-webview`.
// Measured: one logical panel produced nine attach events across three
// place/retract cycles. So the main process needs a surface identity that
// survives re-attach, and it has very little to work with:
//
//   * `src` is unusable — Electron rewrites the attribute to the live URL on
//     every committed navigation, so a token there is gone after the first
//     page load, including guest-initiated navigation nobody controls.
//   * custom `data-*` attributes are not forwarded to `will-attach-webview`
//     at all. The forwarded set is exactly instanceId, partition, src,
//     httpreferrer, useragent, nodeintegration, nodeintegrationinsubframes,
//     plugins, disablewebsecurity, allowpopups, preload, blinkfeatures,
//     disableblinkfeatures, webpreferences.
//   * `partition` survives navigation and every re-attach.
//
// So the `partition` ATTRIBUTE carries an unguessable, main-minted token, and
// `will-attach-webview` rewrites `webPreferences.partition` to the real shared
// session. The guest gets the rewritten session, not the one its attribute
// names. Identity and session are therefore decoupled — panels share one
// browsing session while each stays individually addressable.
//
// That rewrite is the load-bearing half of the panel security model and it is
// an empirical finding, not a documented Electron contract, so it is re-checked
// on every Electron bump. Verified on Electron 28 and re-verified on Electron
// 43 / Chromium 150: the guest's session is the rewritten partition, and a
// cookie the page sets lands in that jar and not in one named by the token.
// The forwarded attribute set above was re-checked on 43 too and is unchanged.

const SURFACE_PARTITION_PREFIX = 'grid-surface-';

// While a guest holds focus, Chromium routes keys straight to its process and
// the host window receives literally nothing, so every Grid shortcut is dead
// until the user clicks back out with the mouse. `before-input-event` on the
// guest is the only hook that sees them, and this decides which are Grid's.
//
// The chord is `Ctrl|Cmd + Shift + <code>` and the codes are exactly Grid's
// window toggles. Two reasons that vocabulary and not another:
//
//   * A panel user is typing into a web page. Forwarding the bare bindings
//     would open the Space Map when someone types "m" into a search box. Held
//     movement keys (W/A/S/D/Space/Z/Shift/Q/E) are excluded for the same
//     reason, and because a forwarded keydown with no matching keyup would
//     leave the avatar walking forever.
//   * core.input resolves an action from `event.code` alone and never inspects
//     modifiers, so this chord ALREADY triggers the same action everywhere else
//     in Grid. A panel gets a subset of the existing keymap, not a private one.
//
// Undo/redo/duplicate (Ctrl+Z/Y/D) are deliberately absent: each is a live
// in-page shortcut, and they edit a world the panel user is not looking at.
const FORWARDED_PANEL_KEY_CODES = new Set([
    'Backquote', // console
    'KeyM',      // space map
    'KeyO',      // objects
    'KeyI',      // inventory
    'KeyC',      // cyberdeck
    'KeyF',      // friends
    'KeyP',      // party
    'KeyN',      // network
    'KeyH',      // help
    'KeyB'       // browser
]);

export function isForwardedPanelKeyCode(code) {
    return FORWARDED_PANEL_KEY_CODES.has(code);
}

/**
 * Classify a guest key press from `before-input-event`.
 *   'release' — Escape: hand the keyboard back to Grid, page keeps its Escape.
 *   'forward' — a Grid chord: release focus AND replay it into the renderer.
 *   null      — the guest's own key; Grid does not look at it.
 */
export function classifyPanelKey(input) {
    if (!input || input.type !== 'keyDown') return null;
    if (input.key === 'Escape') return 'release';
    // Auto-repeat only for the chord branch: nine of Grid's ten toggle handlers
    // do not guard against key repeat, so a held chord would flap a window open
    // and closed. Escape is idempotent and keeps its existing behaviour.
    if (input.isAutoRepeat) return null;
    if (input.alt) return null;
    if (!input.shift) return null;
    if (!input.control && !input.meta) return null;
    return isForwardedPanelKeyCode(input.code) ? 'forward' : null;
}

export function surfacePartitionAttribute(token) {
    return `${SURFACE_PARTITION_PREFIX}${token}`;
}

// Recover a token from a `partition` attribute. Returns null for anything that
// is not one of ours, including a partition an attacker picked themselves.
export function parseSurfaceToken(partition) {
    if (typeof partition !== 'string') return null;
    if (!partition.startsWith(SURFACE_PARTITION_PREFIX)) return null;
    const token = partition.slice(SURFACE_PARTITION_PREFIX.length);
    return /^[A-Za-z0-9_-]{16,128}$/.test(token) ? token : null;
}

// Every flag is forced, never merely left absent. The main process can grant a
// guest capabilities the renderer never asked for, so the safe posture is to
// state the whole set rather than to trust what did not appear.
export function guestWebPreferences(partition) {
    return {
        partition,
        preload: undefined,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        sandbox: true,
        contextIsolation: true,
        webSecurity: true,
        allowRunningInsecureContent: false,
        javascript: true,
        // No Chromium PDF plugin in a panel: the pop-out is where a linked PDF
        // opens in place, and a plugin cannot draw inside a CSS 3D transform.
        plugins: false,
        // A guest may never itself host guests.
        webviewTag: false
    };
}

// Attributes the renderer must not be able to choose. Deleting them is belt
// and braces — guestWebPreferences already overrides the preferences these
// map to — but it keeps a hostile value from ever reaching Electron's own
// param handling.
const FORBIDDEN_ATTACH_PARAMS = [
    'preload', 'nodeintegration', 'nodeintegrationinsubframes', 'disablewebsecurity',
    'webpreferences', 'allowpopups', 'enableblinkfeatures', 'disableblinkfeatures',
    'blinkfeatures', 'plugins'
];

export function scrubAttachParams(params) {
    if (!params || typeof params !== 'object') return params;
    for (const key of FORBIDDEN_ATTACH_PARAMS) delete params[key];
    return params;
}

const MAX_HISTORY = 50;

// Grid keeps the history a panel's back button walks, because the guest's own
// history does not survive placement: re-parenting the window destroys the
// guest, and its replacement starts empty — measured as canGoBack flipping
// true to false the moment a panel is placed. Entries are appended only for
// navigations Grid did not itself drive.
export function recordHistory(record, url) {
    if (!record || !url || url === 'about:blank') return record;
    if (record.replayingHistory) {
        // This navigation IS the back/forward step; it must not become a new
        // entry or the stack would grow every time the user walked it.
        record.replayingHistory = false;
        return record;
    }
    // A fresh guest re-loading the URL it was already showing is a re-attach,
    // not a new visit — and that happens twice per place/retract cycle.
    if (record.history[record.historyIndex] === url) return record;
    record.history = record.history.slice(0, record.historyIndex + 1);
    record.history.push(url);
    if (record.history.length > MAX_HISTORY) record.history.shift();
    record.historyIndex = record.history.length - 1;
    return record;
}

// A surface is one live guest WebContents, and a panel with tabs holds one per
// tab, so these bound tabs across every panel in a window rather than bounding
// panels. They are a safety valve against a runaway renderer, not the tab limit
// the user meets — that is MAX_PANEL_TABS in src/modules/core/browser, which is
// smaller and reports itself.
export function createSurfaceRegistry({
    maxGlobal = 24,
    maxPerOwner = 16,
    graceMs = 15_000,
    now = () => Date.now(),
    createToken
} = {}) {
    if (typeof createToken !== 'function') {
        throw new TypeError('createSurfaceRegistry needs a createToken function');
    }
    const surfaces = new Map();   // surfaceId -> record
    const byToken = new Map();    // token -> record

    const countForOwner = (ownerKey) => {
        let count = 0;
        for (const record of surfaces.values()) {
            if (record.ownerKey === ownerKey) count++;
        }
        return count;
    };

    const drop = (record) => {
        surfaces.delete(record.surfaceId);
        byToken.delete(record.token);
    };

    return {
        get size() { return surfaces.size; },

        countForOwner,

        countForPartition(partition) {
            let count = 0;
            for (const record of surfaces.values()) {
                if (record.partition === partition) count++;
            }
            return count;
        },

        // For whole-jar operations (clearing browsing data reloads every live
        // panel). A copy, so callers can release records while walking it.
        all() {
            return [...surfaces.values()];
        },

        mint(ownerKey, generation, url = null) {
            if (!ownerKey) return null;
            if (surfaces.size >= maxGlobal) return null;
            if (countForOwner(ownerKey) >= maxPerOwner) return null;
            const token = createToken();
            if (parseSurfaceToken(surfacePartitionAttribute(token)) !== token) {
                throw new Error('createToken produced a token outside the accepted alphabet');
            }
            const record = {
                // Independently random, and never derived from the token.
                //
                // Sequential ids ("s1", "s2") were guessable, which let any
                // module in the renderer drive another panel's guest — every
                // surface in a window shares the same owner and generation, so
                // authorize() has nothing else to go on. And if the id were
                // ever the token itself, a module holding its own id could
                // build partition="grid-surface-<id>" and attach a guest of
                // its own to a session the user is signed into. Two separate
                // secrets, one that reaches the renderer and one that does not.
                surfaceId: createToken(),
                token,
                ownerKey,
                generation,
                currentUrl: url,
                // Grid's own back/forward stack. The guest's history cannot be
                // used: re-parenting the window on placement destroys the
                // guest, and its replacement starts empty.
                history: url ? [url] : [],
                historyIndex: url ? 0 : -1,
                replayingHistory: false,
                guest: null,
                attachCount: 0,
                detachedAt: null
            };
            surfaces.set(record.surfaceId, record);
            byToken.set(token, record);
            return record;
        },

        // Deliberately repeatable for the life of the surface. A single-use
        // token would veto the second attach and blank the panel the instant
        // the user placed it in the world — the headline feature failing on
        // first use. Attaches are counted, not consumed.
        resolveAttach(token, ownerKey) {
            if (!token || !ownerKey) return null;
            const record = byToken.get(token);
            if (!record || record.ownerKey !== ownerKey) return null;
            record.attachCount++;
            record.detachedAt = null;
            return record;
        },

        // Three-part check: which window (proved by the caller against its own
        // authorization), which panel, and which renderer generation — so a
        // reload or crash invalidates every surface the old renderer held.
        authorize(surfaceId, ownerKey, generation) {
            const record = surfaces.get(surfaceId);
            if (!record || record.ownerKey !== ownerKey) return null;
            if (record.generation !== generation) return null;
            return record;
        },

        get(surfaceId) {
            return surfaces.get(surfaceId) || null;
        },

        markDetached(record) {
            if (!record || !surfaces.has(record.surfaceId)) return;
            record.guest = null;
            record.detachedAt = now();
        },

        release(surfaceId) {
            const record = surfaces.get(surfaceId);
            if (!record) return null;
            drop(record);
            return record;
        },

        releaseOwner(ownerKey) {
            const released = [];
            for (const record of [...surfaces.values()]) {
                if (record.ownerKey !== ownerKey) continue;
                drop(record);
                released.push(record);
            }
            return released;
        },

        releaseGeneration(ownerKey, generation) {
            const released = [];
            for (const record of [...surfaces.values()]) {
                if (record.ownerKey !== ownerKey || record.generation === generation) continue;
                drop(record);
                released.push(record);
            }
            return released;
        },

        // A re-parent detaches and re-attaches within milliseconds, so a
        // detached surface is not a closed one. Only reap records whose guest
        // never came back.
        sweepExpired() {
            const expired = [];
            const cutoff = now() - graceMs;
            for (const record of [...surfaces.values()]) {
                if (record.detachedAt === null || record.detachedAt > cutoff) continue;
                drop(record);
                expired.push(record);
            }
            return expired;
        }
    };
}
