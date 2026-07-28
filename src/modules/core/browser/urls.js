// Address handling shared by the module, its persistence and its panel chrome.
// Split out so those three can import it without a cycle; the module re-exports
// every name here, which is the surface other code and the tests use.

export const DEFAULT_START_URL = 'https://duckduckgo.com/';
export const DEFAULT_SEARCH_URL = 'https://duckduckgo.com/?q=';
// Mirrors MAX_URL_LENGTH in electron/browser-urls.js — real sign-in redirects
// (Google's SetSID, ~3 KiB measured) exceed 2048, so both copies moved
// together. Also the budget a search query is encoded into below.
const MAX_URL_LENGTH = 16384;

function buildSearchUrl(query) {
    // Fill the remaining URL budget one complete code point at a time so a
    // long or heavily encoded query is truncated safely instead of ignored.
    let remaining = MAX_URL_LENGTH - DEFAULT_SEARCH_URL.length;
    let encoded = '';
    for (const character of query) {
        const part = encodeURIComponent(character);
        if (part.length > remaining) break;
        encoded += part;
        remaining -= part.length;
    }
    return encoded ? normalizeWebUrl(`${DEFAULT_SEARCH_URL}${encoded}`) : null;
}

// Mirrors electron/browser-urls.js sanitizeBrowserUrl. The Electron main
// process re-validates authoritatively either way; this copy exists because the
// renderer must decide which surface to offer before it asks main for anything,
// and main's copy is not importable from renderer code.
export function normalizeWebUrl(input) {
    if (typeof input !== 'string') return null;
    const trimmed = input.trim();
    if (!trimmed || trimmed.length > MAX_URL_LENGTH) return null;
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

// Resolve text submitted through the browser's address bar. Explicit web URLs,
// recognizable hostnames, IP literals, localhost, and host:port shorthand
// navigate directly. Everything else becomes a DuckDuckGo query, matching the
// behavior users expect from a browser omnibox without weakening the URL
// sanitizer used by persistence and privileged open paths.
export function resolveBrowserInput(input) {
    if (typeof input !== 'string') return null;
    const trimmed = input.trim();
    if (!trimmed) return null;

    const normalized = normalizeWebUrl(trimmed);
    if (normalized) {
        const explicitWebScheme = /^https?:\/\//i.test(trimmed);
        const hostPortShorthand = /^[^/?#@\s]+:\d+(?:[/?#]|$)/.test(trimmed);
        const schemeLessUserInfo = !explicitWebScheme
            && trimmed.split(/[/?#]/, 1)[0].includes('@');
        const ipv6Literal = /^\[[0-9a-f:.]+\](?::\d+)?(?:[/?#]|$)/i.test(trimmed);
        let recognizableHost = false;
        try {
            const { hostname } = new URL(normalized);
            recognizableHost = hostname === 'localhost'
                || hostname.endsWith('.localhost')
                || hostname.includes('.');
        } catch {
            // normalizeWebUrl already parsed this value; this only keeps the
            // address-bar resolver fail-closed if that contract ever changes.
        }
        if (explicitWebScheme || hostPortShorthand
            || (!schemeLessUserInfo && (recognizableHost || ipv6Literal))) {
            return normalized;
        }
    }

    return buildSearchUrl(trimmed);
}

// Is this address part of a sign-in flow rather than a page worth reopening?
// A login cannot be resumed from a bare origin+pathname — its tokens lived in
// the query string the panel deliberately never stores — so a restored
// accounts tab can only ever show a dead flow's error page. Mirrors the host
// set electron/browser-session.js swaps the UA for.
export function isSignInFlowUrl(url) {
    const host = hostOfPanelUrl(url);
    if (!host) return false;
    const name = host.toLowerCase();
    return name === 'accounts.youtube.com'
        || name === 'accounts.google.com'
        || /^accounts\.google\.[a-z]{2,3}(\.[a-z]{2})?$/.test(name);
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

// What a tab shows when the page has no title yet: the host, or a plain label
// for a panel that has not gone anywhere.
export function labelForUrl(url, fallback = 'New tab') {
    return hostOfPanelUrl(url)?.replace(/^www\./, '') || fallback;
}
