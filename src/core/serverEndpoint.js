// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Where the renderer looks for its own Grid server.
//
// Three deployments need three different answers, and the difference is not a
// preference — getting it wrong makes the client fetch from a machine that is
// not running Grid:
//
//   * Vite dev serves the page from localhost:5173 while the server listens on
//     312, and packaged Electron serves the page from the server's own port.
//     Both are loopback, and in dev the page's port is the wrong one, so the
//     server port has to be named rather than inferred.
//   * A reverse proxy (Tailscale Serve) publishes ONE origin that fronts both
//     the app bundle and /api on a port that is neither the page's idea of 312
//     nor reachable under that name. Same-origin is the only correct answer
//     there, and it is correct for every proxy, not just Tailscale.
//   * `?serverHost=`/`?serverPort=`/`?serverProtocol=` override both, so the
//     two-instance local testing recipe still works from any origin.
//
// A built Grid can also serve its own page on a loopback port other than 312
// (`GRID_PORT=4431 npm run serve:remote`, or the companion HTTPS listener).
// The synchronous rules below cannot tell that page from a Vite one, so boot
// first runs pinOwnServer(), which asks the page's own origin and records the
// answer as an ordinary `serverPort`.
//
// The loopback/non-loopback split is not a guess. server.js only serves the app
// bundle to a loopback Host header, so a non-loopback origin serving Grid at
// all means an operator deliberately put a proxy in front of it — the same
// condition that makes same-origin the right answer.

import { stripLaunchParams } from './launchOptions.js';

// Deliberately the same three spellings server.js accepts in
// isLoopbackHostHeader. A browser reports an IPv6 literal host with brackets.
// Keeping the two lists identical means a host the server would reject can
// never be one the client treats as a local server.
const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

export const DEFAULT_SERVER_PORT = 312;

export function isLoopbackHostname(hostname = '') {
    return LOOPBACK_HOSTNAMES.has(hostname);
}

// True when the page was served by something that also fronts the Grid API, so
// relative URLs reach the server and absolute ones would not.
export function isProxiedOrigin(location = globalThis.location) {
    const protocol = location?.protocol || '';
    if (protocol !== 'http:' && protocol !== 'https:') return false;
    return !isLoopbackHostname(location?.hostname || '');
}

function endpointProtocol(value, secureDefault = false) {
    const normalized = String(value || '').trim().toLowerCase().replace(/:$/, '');
    if (normalized === 'wss' || normalized === 'https') {
        return { ws: 'wss', http: 'https:' };
    }
    if (normalized === 'ws' || normalized === 'http') {
        return { ws: 'ws', http: 'http:' };
    }
    return secureDefault
        ? { ws: 'wss', http: 'https:' }
        : { ws: 'ws', http: 'http:' };
}

function endpointPort(value, fallback) {
    const port = Number(value);
    return Number.isInteger(port) && port > 0 && port <= 65535 ? port : fallback;
}

// Resolve storage and renderer WebSocket transport from one policy so query
// overrides and proxy inference cannot silently send the two boot paths to
// different machines.
export function resolveServerEndpoint(location = globalThis.location, saved = {}) {
    const params = new URLSearchParams(location?.search || '');
    const hostParam = params.get('serverHost');
    const portParam = params.get('serverPort');
    const protocolParam = params.get('serverProtocol');
    const explicit = !!(hostParam || portParam || protocolParam);
    const securePage = location?.protocol === 'https:';
    const proxied = isProxiedOrigin(location);

    // A saved endpoint is a network-only preference from older builds. It may
    // still be useful on a loopback page, but it must never override a proxied
    // page's own atomic endpoint or a phone will dial its own localhost.
    const baseProtocol = endpointProtocol(
        proxied ? null : saved?.protocol,
        securePage
    );
    const baseHost = proxied
        ? location.hostname
        : (saved?.host || location?.hostname || 'localhost');
    const basePort = proxied
        ? endpointPort(location.port, securePage ? 443 : 80)
        : endpointPort(saved?.port, DEFAULT_SERVER_PORT);
    const protocol = protocolParam
        ? endpointProtocol(protocolParam, securePage)
        : baseProtocol;

    // Query parameters override one coordinate at a time. A phone opening
    // ?serverPort=313 still means this proxied host on 313, not the phone's
    // localhost; a protocol-only override likewise keeps the inferred host and
    // port. Any override makes the storage URL absolute so it can actually
    // express the requested endpoint.
    return {
        host: hostParam || baseHost,
        port: portParam ? endpointPort(portParam, basePort) : basePort,
        wsProtocol: protocol.ws,
        httpProtocol: protocol.http,
        sameOrigin: proxied && !explicit
    };
}

// Base URL for a server API prefix. Behind a proxy this is a path on the
// page's own origin, resolved against the page's directory — identical to the
// old root-relative answer for the supported root-fronting proxies, and
// correct when an operator serves the bundle under a subpath (the built
// assets already resolve relatively via base './'). Loopback pages get an
// absolute URL naming the server port; both interpolate the same way at call
// sites.
export function resolveServerApiBase(prefix, location = globalThis.location) {
    const endpoint = resolveServerEndpoint(location);
    if (endpoint.sameOrigin) {
        const directory = (location?.pathname || '/').replace(/[^/]*$/, '');
        return `${directory.replace(/\/$/, '')}${prefix}`;
    }
    return `${endpoint.httpProtocol}//${endpoint.host}:${endpoint.port}${prefix}`;
}

export function resolveStorageApiBase(location = globalThis.location) {
    return resolveServerApiBase('/api/storage', location);
}

// Whether this boot chose in-browser storage. main.js sets the flag before
// the engine exists, so every module constructed afterwards can read it
// synchronously; server-only surfaces (network, update, feedback) use it to
// stand down instead of fetching endpoints that do not exist here.
export function isStandaloneRuntime() {
    return globalThis.window?.gridStandalone === true;
}

// URL for rebooting this page into or out of standalone storage. Enabling
// pins ?standalone=1 so later reloads stay standalone; disabling removes the
// flag so the next boot probes for a server again (explicit ?serverHost/Port
// coordinates keep meaning a server on their own).
export function standaloneModeUrl(enable, location = globalThis.location) {
    const url = new URL(location.href);
    // A mode switch is an explicit session exit and promises the other
    // mode's profile picker. `guest` survives ordinary reloads by design
    // (it names the profile this window opens), so it must be stripped here
    // explicitly — left in place, a `--guest` window would skip the picker
    // and silently mint the target mode's guest profile. `profileAction` and
    // `discoverable` are one-shot boot instructions that are normally spent
    // and cleared during boot; deleting them too covers a boot that could
    // not rewrite the URL.
    stripLaunchParams(url);
    url.searchParams.delete('profileAction');
    if (enable) url.searchParams.set('standalone', '1');
    else url.searchParams.delete('standalone');
    return url.toString();
}

// Whether this page should use in-browser (IndexedDB) storage instead of a
// Grid server. 'local' and 'server' are decided; 'auto' means probe with
// detectGridServer. Explicit ?serverHost/Port/Protocol coordinates always mean
// a server: the two-instance testing recipe must fail loudly when its target
// is down rather than silently booting a divergent standalone world.
export function resolveStandalonePreference(location = globalThis.location) {
    const params = new URLSearchParams(location?.search || '');
    const requested = params.get('standalone');
    if (requested === '1' || requested === 'true') return 'local';
    if (requested === '0' || requested === 'false') return 'server';
    if (params.get('serverHost') || params.get('serverPort') || params.get('serverProtocol')) {
        return 'server';
    }
    // A non-http(s) page (file://, a saved copy) has no origin a server could
    // answer on.
    const protocol = location?.protocol || '';
    if (protocol !== 'http:' && protocol !== 'https:') return 'local';
    return 'auto';
}

// Boot-time answer to "is the page's own address a Grid server?" for loopback
// pages on a port other than the default. Without it such a page would read and
// save through whichever Grid happens to hold port 312.
//
// The answer is written into the URL as `serverPort`, the coordinate Electron
// already passes, instead of a private flag: core images bundle their own copy
// of this file, and an image that did not know about the flag would talk to
// port 312 while the shell used the right server. Returns true when it pinned.
export async function pinOwnServer(location = globalThis.location, {
    history = globalThis.history,
    fetchImpl = globalThis.fetch,
    timeoutMs = 2000
} = {}) {
    // Forced standalone, a non-HTTP page, or coordinates that already name a server.
    if (resolveStandalonePreference(location) === 'local') return false;
    const url = new URL(location.href);
    if (['serverHost', 'serverPort', 'serverProtocol'].some((name) => url.searchParams.get(name))) {
        return false;
    }
    if (!isLoopbackHostname(url.hostname)) return false;
    const secure = url.protocol === 'https:';
    const port = endpointPort(url.port || undefined, secure ? 443 : 80);
    if (port === DEFAULT_SERVER_PORT) return false;

    url.searchParams.set('serverPort', String(port));
    if (!await detectGridServer(url, { fetchImpl, timeoutMs })) return false;
    history.replaceState(history.state, '', url.toString());
    return true;
}

// The exact denial server.js sends a renderer it does not trust. Accepting
// only this string (and not arbitrary error JSON) keeps a static host or
// gateway that serves JSON 404s from masquerading as a reachable Grid.
const GRID_DENIAL_ERROR = 'Local Grid access only';

// True when something that speaks the Grid API answers at the resolved
// endpoint. A static host fronting only the bundle answers /api/app-settings
// with its 404 page (or the SPA's HTML), never with Grid's JSON — so require
// a JSON body carrying either the settings shape or Grid's own denial text
// (a reachable server may still refuse a remote renderer with it).
export async function detectGridServer(location = globalThis.location, {
    fetchImpl = globalThis.fetch,
    timeoutMs = 4000
} = {}) {
    const url = resolveServerApiBase('/api/app-settings', location);
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    try {
        const response = await fetchImpl(url, {
            cache: 'no-store',
            ...(controller ? { signal: controller.signal } : {})
        });
        const contentType = String(response.headers?.get?.('content-type') || '').toLowerCase();
        if (!contentType.includes('application/json')) return false;
        const payload = await response.json().catch(() => null);
        if (!payload || typeof payload !== 'object') return false;
        return typeof payload.mobileAccess === 'boolean' || payload.error === GRID_DENIAL_ERROR;
    } catch {
        return false;
    } finally {
        if (timer) clearTimeout(timer);
    }
}
