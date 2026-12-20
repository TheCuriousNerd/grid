// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Address-bar URL normalization shared by the external browser windows and
// tests. Pure: no Electron imports, so Node test suites can exercise it.
//
// There are deliberately TWO policies here, and the split is the contract:
//
//   sanitizeBrowserUrl  module-initiated opens (`browse <url>`). The caller
//                       already holds renderer authority, and browsing a local
//                       dev server is a supported use — loopback is allowed.
//   sanitizeGuestUrl    every guest-initiated path (will-navigate,
//                       will-redirect, will-frame-navigate, did-start-
//                       navigation, setWindowOpenHandler). Loopback is
//                       refused, so a browsed page cannot reach Grid's own
//                       backend or re-open Grid's own app at Grid's origin.
//
// isLoopbackHostname is a *name* filter against an *address* reachability
// problem. It cannot see through `*.nip.io`, `localtest.me`, or classic DNS
// rebinding, because those resolve to a loopback address at connect time
// while carrying an ordinary public hostname.
//
// Three things cover that gap, and none of them subsumes another:
//   * the backend's own guards — the loopback-`Host` requirement on
//     /api/storage and the static bundle, and the origin-checked WebSocket
//     upgrade in server/server.js. These are the PRIMARY defense for Grid's own
//     API, and the only one that survives true rebinding (a record that flips
//     to loopback after any pre-connect check).
//   * a per-session PAC on the panel partitions (browser-session.js) that asks
//     DNS instead of matching strings, which is what catches a rebinding NAME.
//   * this filter, which is what catches LITERAL loopback — Chromium's implicit
//     proxy bypass sends those DIRECT without ever consulting a PAC, so the PAC
//     cannot replace this and this cannot replace the PAC.

// Generous but bounded. 2048 was the original cap and it broke real sign-ins:
// Google's YouTube login ends by redirecting through
// `accounts.youtube.com/accounts/SetSID?ssdc=1&sidt=<signed token>&continue=…`,
// measured at 2980 and 3048 characters on a real login — the refusal the user
// sees as "That address cannot be opened in a browser panel" mid-flow. SAML and
// OAuth redirects carry whole signed assertions in the query string, so any cap
// tight enough to feel principled will eventually eat one. This bound exists
// only so a hostile page cannot grow panel history records without limit
// (history keeps at most 50 entries per surface, so 16 KiB × 50 is the worst
// case), not to model what a "reasonable" URL looks like.
const MAX_URL_LENGTH = 16384;
export const DEFAULT_SEARCH_URL = 'https://duckduckgo.com/?q=';

// Mirrors buildSearchUrl in src/modules/core/browser/urls.js, minus the
// configurable engine — the renderer resolves a search against the engine the
// user chose and hands this side a finished address, so what reaches here is
// the fallback for callers that pass raw text.
function buildSearchUrl(query) {
    const room = MAX_URL_LENGTH - DEFAULT_SEARCH_URL.length;
    const characters = [...query];
    // Fill the budget one complete code point at a time so a long or heavily
    // encoded query is truncated safely instead of ignored.
    const encodeUpTo = (count) => {
        let remaining = room;
        let encoded = '';
        for (const character of characters.slice(0, count)) {
            const part = encodeURIComponent(character);
            if (part.length > remaining) break;
            encoded += part;
            remaining -= part.length;
        }
        return encoded;
    };
    // encodeURIComponent leaves a few characters raw that URL SERIALIZATION
    // then percent-escapes — an apostrophe in a query becomes %27 — so the
    // budget above can undercount and the finished address can run past the
    // bound. Measuring the serialized result and shrinking is the only exact
    // way; it converges in a handful of rounds and almost always in one.
    let count = characters.length;
    while (count > 0) {
        const encoded = encodeUpTo(count);
        if (!encoded) return null;
        const url = sanitizeBrowserUrl(`${DEFAULT_SEARCH_URL}${encoded}`);
        if (!url) return null;
        if (url.length <= MAX_URL_LENGTH) return url;
        count = Math.floor(count * (MAX_URL_LENGTH / url.length));
    }
    return null;
}

// Accept only web URLs. Scheme-less input ("example.com", "localhost:5173")
// is promoted to https://; every other scheme (javascript:, file:, data:,
// chrome:, app-internal protocols) is rejected rather than repaired.
export function sanitizeBrowserUrl(input) {
    if (typeof input !== 'string') return null;
    const trimmed = input.trim();
    if (!trimmed || trimmed.length > MAX_URL_LENGTH) return null;

    let candidate = trimmed;
    if (!/^https?:\/\//i.test(candidate)) {
        // A "scheme:" prefix that is not host:port shorthand is some other
        // protocol and must not be promoted into a fetchable https URL.
        if (/^[a-z][a-z0-9+.-]*:/i.test(candidate) && !/^[^:/?#\s]+:\d/.test(candidate)) {
            return null;
        }
        if (/\s/.test(candidate)) return null;
        candidate = `https://${candidate}`;
    }

    let url;
    try {
        url = new URL(candidate);
    } catch {
        return null;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (!url.hostname) return null;
    return url.toString();
}

// User-entered toolbar text is an omnibox input, not a privileged open
// request. Navigate recognizable web addresses directly and safely turn plain
// text into a search URL. Callers that already require an address must continue
// to use sanitizeBrowserUrl().
export function resolveBrowserInput(input) {
    if (typeof input !== 'string') return null;
    const trimmed = input.trim();
    if (!trimmed) return null;

    const normalized = sanitizeBrowserUrl(trimmed);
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
            // sanitizeBrowserUrl already parsed this value; keep this resolver
            // fail-closed if that contract changes.
        }
        if (explicitWebScheme || hostPortShorthand
            || (!schemeLessUserInfo && (recognizableHost || ipv6Literal))) {
            return normalized;
        }
    }

    return buildSearchUrl(trimmed);
}

// Parse an IPv4 literal the way inet_aton (and therefore Chromium) does:
// 1-4 dot-separated parts, each decimal, octal (leading 0) or hex (0x), with
// the final part absorbing the remaining bytes ("127.1" is 127.0.0.1).
// Returns a 32-bit host-order number, or null when the input is not an IPv4
// literal at all. WHATWG `new URL()` already normalizes these to dotted-quad,
// so this only matters for hostnames that did not come through URL parsing.
function parseIPv4(hostname) {
    const parts = hostname.split('.');
    if (parts.length > 4) return null;
    const values = [];
    for (const part of parts) {
        if (part === '') return null;
        let value;
        if (/^0[xX][0-9a-fA-F]+$/.test(part)) value = Number.parseInt(part.slice(2), 16);
        else if (/^0[0-7]+$/.test(part)) value = Number.parseInt(part.slice(1), 8);
        else if (/^\d+$/.test(part)) value = Number.parseInt(part, 10);
        else return null;
        if (!Number.isSafeInteger(value) || value < 0) return null;
        values.push(value);
    }
    const last = values.pop();
    // Every leading part is one byte; the last absorbs whatever is left.
    if (values.some((value) => value > 0xff)) return null;
    if (last > 2 ** (32 - 8 * values.length) - 1) return null;
    let address = last;
    for (let index = 0; index < values.length; index++) {
        address += values[index] * 2 ** (32 - 8 * (index + 1));
    }
    return address >>> 0;
}

// Expand an IPv6 literal (brackets already stripped) into eight 16-bit groups,
// including the IPv4-in-IPv6 tail forms `::ffff:127.0.0.1` and `::127.0.0.1`.
// Returns null when the input is not an IPv6 literal.
function parseIPv6(hostname) {
    let text = hostname;
    const tail = [];
    const dotted = text.lastIndexOf(':') + 1;
    if (text.slice(dotted).includes('.')) {
        const address = parseIPv4(text.slice(dotted));
        if (address === null) return null;
        tail.push((address >>> 16) & 0xffff, address & 0xffff);
        text = text.slice(0, dotted);
        if (!text.endsWith(':')) return null;
        text = text.slice(0, -1);
        // A trailing "::" collapses to nothing here; keep the marker intact.
        if (text.endsWith(':')) text += ':';
    }
    const halves = text.split('::');
    if (halves.length > 2) return null;
    const toGroups = (segment) => {
        if (segment === '') return [];
        const groups = [];
        for (const part of segment.split(':')) {
            if (!/^[0-9a-fA-F]{1,4}$/.test(part)) return null;
            groups.push(Number.parseInt(part, 16));
        }
        return groups;
    };
    const head = toGroups(halves[0]);
    const rest = halves.length === 2 ? toGroups(halves[1]) : [];
    if (head === null || rest === null) return null;
    const groups = halves.length === 2
        ? [...head, ...new Array(8 - tail.length - head.length - rest.length).fill(0), ...rest, ...tail]
        : [...head, ...tail];
    if (groups.length !== 8 || groups.some((group) => !Number.isInteger(group))) return null;
    return groups;
}

// True for any hostname that names the local machine: `localhost` and its
// subdomains (reserved for loopback by RFC 6761), 127.0.0.0/8 in any of the
// inet_aton spellings, the unspecified addresses 0.0.0.0 and ::, ::1, and the
// IPv4-mapped/compatible IPv6 forms of all of those.
export function isLoopbackHostname(hostname) {
    if (typeof hostname !== 'string' || hostname === '') return false;
    const name = hostname.toLowerCase();

    if (name.startsWith('[') && name.endsWith(']')) {
        const groups = parseIPv6(name.slice(1, -1));
        if (!groups) return false;
        const leadingZero = groups.slice(0, 5).every((group) => group === 0);
        if (!leadingZero) return false;
        // ::ffff:a.b.c.d (mapped) and ::a.b.c.d (compatible) both carry a v4
        // address in the last two groups; anything else must be ::1 or ::.
        if (groups[5] === 0xffff || groups[5] === 0) {
            const address = ((groups[6] << 16) | groups[7]) >>> 0;
            if (groups[5] === 0 && address === 1) return true;      // ::1
            if (groups[5] === 0 && groups[6] === 0 && groups[7] === 0) return true; // ::
            return address >>> 24 === 127 || address === 0;
        }
        return false;
    }

    if (name === 'localhost' || name.endsWith('.localhost')) return true;

    const address = parseIPv4(name);
    if (address === null) return false;
    return address >>> 24 === 127 || address === 0;
}

// Guest-initiated navigation policy: a browsed page may go anywhere on the
// public web, but never to the local machine. Grid's backend, its WebSocket
// router, and Grid's own app all live on loopback, and a page that could
// navigate or window.open() there would be reaching inside the app that hosts
// it. Module-initiated opens keep using sanitizeBrowserUrl.
export function sanitizeGuestUrl(input) {
    const url = sanitizeBrowserUrl(input);
    if (!url) return null;
    try {
        if (isLoopbackHostname(new URL(url).hostname)) return null;
    } catch {
        return null;
    }
    return url;
}
