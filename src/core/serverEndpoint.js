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
// The loopback/non-loopback split is not a guess. server.js only serves the app
// bundle to a loopback Host header, so a non-loopback origin serving Grid at
// all means an operator deliberately put a proxy in front of it — the same
// condition that makes same-origin the right answer.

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

// Base URL for a server API prefix. Returns a root-relative path behind a
// proxy, an absolute loopback URL otherwise; both interpolate the same way at
// call sites.
export function resolveServerApiBase(prefix, location = globalThis.location) {
    const endpoint = resolveServerEndpoint(location);
    if (endpoint.sameOrigin) return prefix;
    return `${endpoint.httpProtocol}//${endpoint.host}:${endpoint.port}${prefix}`;
}

export function resolveStorageApiBase(location = globalThis.location) {
    return resolveServerApiBase('/api/storage', location);
}
