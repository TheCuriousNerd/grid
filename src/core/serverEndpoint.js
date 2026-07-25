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

// Base URL for /api/storage. Returns a root-relative path behind a proxy, an
// absolute loopback URL otherwise; both interpolate the same way at call sites.
export function resolveStorageApiBase(location = globalThis.location) {
    const params = new URLSearchParams(location?.search || '');
    const host = params.get('serverHost');
    const portParam = params.get('serverPort');

    // An explicit override names a server directly and outranks everything,
    // including a proxy: that is what the multi-instance recipe depends on.
    if (host || portParam) {
        // serverProtocol is documented as ws|wss because NetworkManager owns
        // the parameter, so the same switch has to pick the HTTP scheme here.
        // Reading it as http|https instead silently downgrades an explicitly
        // secure endpoint, and the browser then blocks the fetch as mixed
        // content before the profile gate can finish.
        const requested = params.get('serverProtocol');
        const protocol = requested === 'wss' || requested === 'https' ? 'https:' : 'http:';
        const port = portParam || DEFAULT_SERVER_PORT;
        return `${protocol}//${host || 'localhost'}:${port}/api/storage`;
    }

    if (isProxiedOrigin(location)) return '/api/storage';

    return `http://localhost:${DEFAULT_SERVER_PORT}/api/storage`;
}
