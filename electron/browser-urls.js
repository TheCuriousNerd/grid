// Address-bar URL normalization shared by the external browser windows and
// tests. Pure: no Electron imports, so Node test suites can exercise it.

const MAX_URL_LENGTH = 2048;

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
