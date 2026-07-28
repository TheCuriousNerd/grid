// Shared hardening for every Electron session that renders arbitrary browsed
// pages. Pure: no Electron imports, so Node test suites can exercise it. The
// caller supplies `fromPartition` (normally Electron's `session.fromPartition`)
// when it builds the hardener.
//
// Grid has one browsed-content surface today (the pop-out browser window) and
// is adding a second (the in-Grid browser panel). They need *different*
// policies — the pop-out is a deliberate, user-driven desktop window that is
// allowed to browse a local dev server, while a panel shares a window, and
// when placed a compositing surface, with Grid's own UI. So the policy knobs
// are explicit per partition rather than baked in.
//
// Memoization is keyed on the partition string, deliberately. The predecessor
// of this module used a single module-level boolean (`browserSessionPrepared`),
// which in a two-partition world silently leaves whichever partition is
// hardened second with *zero* handlers.

import { isLoopbackHostname } from './browser-urls.js';

// A PAC script that sends anything resolving to a loopback (or unspecified)
// address to a proxy that does not exist, and everything else DIRECT.
//
// This exists because `isLoopbackHostname` is a NAME filter against an ADDRESS
// reachability problem: `127.0.0.1.nip.io`, `localtest.me` and classic DNS
// rebinding all carry an ordinary public hostname that resolves to 127.0.0.1,
// and no amount of string matching can see that. `dnsResolve` can.
//
// It composes with the name filter rather than replacing it, and that is not a
// belt-and-braces flourish — Chromium's implicit proxy bypass sends LITERAL
// loopback (`http://127.0.0.1:312`) DIRECT without ever consulting a PAC, so the
// two cover disjoint cases. Verified on Electron 43: a rebound hostname resolves
// to `PROXY 0.0.0.0:1`, a public host to `DIRECT`, and literal loopback to
// `DIRECT` (i.e. only the name filter stops that one).
//
// Kept as an inline data: URL with no network dependency on purpose. Electron
// treats a PAC as MANDATORY — a script it cannot fetch or parse fails closed
// with ERR_MANDATORY_PROXY_CONFIGURATION_FAILED, which would break all browsing
// in that partition rather than degrading to DIRECT.
//
// What this does NOT fix: rebinding proper. A record whose answer flips to
// loopback after `dnsResolve` returned a public address still gets through, here
// and in any pre-connect check. That is why the backend's own loopback-`Host`
// requirement remains the load-bearing defense for Grid's own API. What this
// does buy is every OTHER service on the user's machine — local model servers,
// notebooks, admin panels, forwarded ports — which Grid's server-side guards
// cannot protect at all.
// Both address families, because `dnsResolve` is IPv4-ONLY: a hostname whose only
// answer is `::1` resolves to nothing it can express and would take the DIRECT
// branch, reaching IPv6-bound local services. Measured on Electron 43 with an
// IPv4-only script: `ip6-localhost` (which this machine resolves to `::1` alone)
// came back DIRECT while `127.0.0.1.nip.io` was correctly blocked.
//
// `dnsResolveEx` returns a semicolon-separated list of ALL addresses and
// `isInNetEx` takes prefix notation; both are Chromium's IPv6-capable PAC
// extensions and both were verified working here. Every address is checked, not
// just the first — a name answering with one public and one loopback address must
// be refused on the loopback one.
const LOOPBACK_BLACKHOLE_PAC = [
    'function FindProxyForURL(url, host) {',
    '  var BLOCK = "PROXY 0.0.0.0:1";',
    '  var v4 = null;',
    '  try { v4 = dnsResolve(host); } catch (e) { v4 = null; }',
    '  if (v4 && isInNet(v4, "127.0.0.0", "255.0.0.0")) return BLOCK;',
    '  if (v4 && isInNet(v4, "0.0.0.0", "255.255.255.255")) return BLOCK;',
    '  var all = null;',
    '  try { all = dnsResolveEx(host); } catch (e) { all = null; }',
    '  if (!all) return "DIRECT";',
    '  var list = all.split(";");',
    '  for (var i = 0; i < list.length; i++) {',
    '    var ip = list[i].replace(/^\\s+|\\s+$/g, "");',
    '    if (!ip) continue;',
    '    if (isInNetEx(ip, "127.0.0.0/8")) return BLOCK;',
    '    if (isInNetEx(ip, "0.0.0.0/32")) return BLOCK;',
    '    if (isInNetEx(ip, "::1/128")) return BLOCK;',
    '    if (isInNetEx(ip, "::/128")) return BLOCK;',
    // The IPv4-mapped and IPv4-compatible spellings of the same addresses.
    '    if (isInNetEx(ip, "::ffff:127.0.0.0/104")) return BLOCK;',
    '    if (isInNetEx(ip, "::ffff:0.0.0.0/128")) return BLOCK;',
    '    if (isInNetEx(ip, "::127.0.0.0/104")) return BLOCK;',
    '  }',
    '  return "DIRECT";',
    '}'
].join('\n');

export function loopbackBlackholePacUrl(encode = (value) => Buffer.from(value).toString('base64')) {
    return `data:application/x-ns-proxy-autoconfig;base64,${encode(LOOPBACK_BLACKHOLE_PAC)}`;
}

// What a browsed page reads in `navigator.userAgent`. Electron's default
// carries an `Electron/x.y.z` product token (and, in packaged builds, an
// app-name token), and identity providers refuse embedded browsers by exactly
// that kind of token — Google's "This browser or app may not be secure" is the
// canonical case. A browsed page has no legitimate use for knowing it is
// inside Grid, so every browsed session advertises the plain Chrome UA that
// remains once the embedder tokens are gone. Measured on Electron 43: the
// guest UA was `Mozilla/5.0 (...) Chrome/150.0.7871.129 Electron/43.2.0
// Safari/537.36`, and Google served its real sign-in flow once only the
// Chrome tokens were left. Grid's own renderer windows are untouched — this
// runs only per browsed partition, never on the app default session.
export function normalizeBrowsedUserAgent(userAgent, products = []) {
    if (typeof userAgent !== 'string' || userAgent === '') return null;
    let cleaned = userAgent;
    for (const product of ['Electron', ...products]) {
        if (typeof product !== 'string' || product === '') continue;
        const escaped = product.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        cleaned = cleaned.replace(new RegExp(`\\s?\\b${escaped}/\\S+`, 'gi'), '');
    }
    // Real Chrome has sent a REDUCED version in the UA string since Chromium's
    // UA-reduction shipped — `Chrome/150.0.0.0` — with the full build version
    // available only through client hints. Electron leaves the full build in
    // the string, and "full version in the UA, reduced-format everywhere real
    // Chrome roams" is exactly the kind of inconsistency sign-in bot checks
    // key on. Measured on Google's rejected page: the string carried
    // 150.0.7871.129 where a real Chrome says 150.0.0.0.
    cleaned = cleaned.replace(/\b(Chrome\/\d+)\.\d+\.\d+\.\d+/, '$1.0.0.0');
    cleaned = cleaned.replace(/ {2,}/g, ' ').trim();
    return cleaned || null;
}

// The one deliberate exception to the Chrome UA: Google's sign-in hosts see
// Firefox. Measured 2026-07-28 on Electron 43, from a clean run — byte-exact
// reduced Chrome UA, Chromium-only client-hint brands, fresh profile, no
// DevTools port — accounts.google.com's full sign-in flow still answered
// "This browser or app may not be secure". Its JavaScript reads the runtime,
// not the headers, and Electron differs from real Chrome in ways no header
// can hide (`window.chrome` is an empty object, for one); shimming main-world
// Chrome artifacts into arbitrary pages is an arms race Grid does not enter.
// A Firefox UA gets Google's basic sign-in flow, which runs none of that —
// the long-standing answer used by Electron wrapper apps. Exactly the
// accounts hosts are swapped, main-frame documents only, so YouTube, Gmail
// and the signed-in web keep seeing Chrome once the login lands.
const GOOGLE_ACCOUNTS_HOSTS = new Set(['accounts.google.com', 'accounts.youtube.com']);

export function isGoogleAccountsUrl(url) {
    let hostname;
    try {
        hostname = new URL(url).hostname.toLowerCase();
    } catch {
        return false;
    }
    if (GOOGLE_ACCOUNTS_HOSTS.has(hostname)) return true;
    // Google's ccTLD account hosts (accounts.google.de, accounts.google.co.uk)
    // appear in cross-domain sign-in chains. Anchored, so a lookalike host
    // that merely STARTS with accounts.google. cannot ride along.
    return /^accounts\.google\.[a-z]{2,3}(\.[a-z]{2})?$/.test(hostname);
}

export function googleAccountsUserAgent(platform = process.platform) {
    const os = platform === 'darwin'
        ? 'Macintosh; Intel Mac OS X 10.15'
        : platform === 'win32'
            ? 'Windows NT 10.0; Win64; x64'
            : 'X11; Linux x86_64';
    // Firefox froze its OS token years ago; only the version advances, and
    // Google only needs to see a supported Firefox.
    return `Mozilla/5.0 (${os}; rv:140.0) Gecko/20100101 Firefox/140.0`;
}

/**
 * Follow a browsed webContents' main-frame navigation in and out of Google's
 * sign-in hosts, swapping its UA so `navigator.userAgent` and every
 * subresource header agree with the document being shown. The session-level
 * header rewrite in the hardener covers the document request itself, which
 * can be in flight before these events run.
 */
export function installGoogleAccountsUaSwap(contents, {
    accountsUserAgent,
    isAccountsUrl = isGoogleAccountsUrl
} = {}) {
    if (!contents?.on || typeof contents.setUserAgent !== 'function') return;
    if (typeof accountsUserAgent !== 'string' || accountsUserAgent === '') return;
    const defaultUserAgent = contents.getUserAgent?.() || '';
    const set = (wanted) => {
        if (!wanted) return;
        if ((contents.getUserAgent?.() || '') !== wanted) contents.setUserAgent(wanted);
    };
    // Entering the flow happens before the request goes out; LEAVING it waits
    // for the new document to commit. That asymmetry is the point. A sign-in
    // ends by redirecting off the accounts host (Google's lands on
    // youtube.com/google.com), and flipping the UA back at the start of that
    // hop changes identity in the middle of the handshake that is completing
    // the login — measured symptom: the 2-Step Verification page sits on its
    // progress bar forever while the sign-in has in fact succeeded, and a
    // manual reload shows the user signed in. Every request belonging to the
    // flow, redirects included, therefore carries the same Firefox identity,
    // and the return to Chrome happens only once the next document is safely
    // committed.
    const enter = (url) => { if (isAccountsUrl(url)) set(accountsUserAgent); };
    for (const event of ['will-navigate', 'will-redirect']) {
        contents.on(event, (details) => {
            // will-navigate is main-frame by definition; will-redirect carries
            // the flag. An iframe must never flip its embedder's UA.
            if (details?.isMainFrame === false) return;
            if (typeof details?.url === 'string') enter(details.url);
        });
    }
    // A programmatic src assignment reaches neither will-* event, but its
    // subresources still follow the webContents UA set here.
    contents.on('did-start-navigation', (_event, url, _isInPlace, isMainFrame) => {
        if (isMainFrame && typeof url === 'string') enter(url);
    });
    contents.on('did-navigate', (_event, url) => {
        if (typeof url === 'string' && !isAccountsUrl(url)) set(defaultUserAgent);
    });
}

// Browsed pages are arbitrary. Grant only capabilities that cannot reach
// devices, location, notifications, or the user's screen.
const BASE_ALLOWED_PERMISSIONS = ['pointerLock', 'clipboard-sanitized-write'];

// Schemes a browsed page legitimately needs on the network. `ws`/`wss` must
// stay — ordinary sites (chat, live dashboards) break without them, and the
// loopback check below is what keeps a page off Grid's own WebSocket router.
const NETWORK_SCHEMES = new Set(['http:', 'https:', 'ws:', 'wss:']);

export function createBrowsedSessionHardener({
    fromPartition,
    userAgentProducts = [],
    // Called once per fresh partition, after the policy above is installed.
    // This is where the caller attaches Electron-flavored extras this pure
    // module cannot know about (today: the WebAuthn account picker).
    prepare = null
}) {
    if (typeof fromPartition !== 'function') {
        throw new TypeError('createBrowsedSessionHardener needs a fromPartition function');
    }
    const hardened = new Map();

    return function hardenBrowsedSession(partition, {
        allowFullscreen = true,
        blockLoopback = false,
        denyDownloads = false,
        onDownload = null,
        restrictSchemes = false,
        // Separate from blockLoopback because it fails differently: the name
        // filter cancels a request, while this makes the connection fail. A
        // surface that opts into it must be one where NO local address is ever
        // legitimate — never the pop-out, which exists partly so
        // `browse window localhost:5173` can reach a dev server.
        blackholeResolvedLoopback = false
    } = {}) {
        if (typeof partition !== 'string' || partition === '') {
            throw new TypeError('hardenBrowsedSession needs a partition string');
        }
        const existing = hardened.get(partition);
        if (existing) return existing;

        const ses = fromPartition(partition);
        hardened.set(partition, ses);

        // Every browsed surface presents the same clean Chrome UA; see
        // normalizeBrowsedUserAgent for why.
        const cleanedUserAgent = normalizeBrowsedUserAgent(
            ses.getUserAgent?.(), userAgentProducts);
        if (cleanedUserAgent) ses.setUserAgent?.(cleanedUserAgent);

        // The Google sign-in exception, at the header layer: the first hop
        // into an accounts host can be a server redirect that is already in
        // flight before any webContents-level swap runs, so the document
        // header is decided here. Main-frame documents only — an accounts
        // iframe embedded in someone else's page must not flip that page's
        // own requests.
        const accountsUserAgent = googleAccountsUserAgent();
        ses.webRequest?.onBeforeSendHeaders?.((details, callback) => {
            const requestHeaders = { ...details.requestHeaders };
            if (details.resourceType === 'mainFrame' && isGoogleAccountsUrl(details.url)) {
                requestHeaders['User-Agent'] = accountsUserAgent;
            }
            // A request that presents Firefox must present ONLY Firefox.
            // Chromium attaches Sec-CH-UA client-hint brands to every request
            // regardless of the UA override, and real Firefox sends none —
            // "Firefox/140" beside "Chromium";v="150" brands is precisely the
            // spoof signature a sign-in risk check reads. Applies to the
            // swapped document request above and to every subresource sent
            // while the webContents itself rides the Firefox UA.
            if ((requestHeaders['User-Agent'] || '').includes(' Firefox/')) {
                for (const name of Object.keys(requestHeaders)) {
                    if (name.toLowerCase().startsWith('sec-ch-ua')) delete requestHeaders[name];
                }
            }
            callback({ requestHeaders });
        });

        const allowed = new Set(
            allowFullscreen ? [...BASE_ALLOWED_PERMISSIONS, 'fullscreen'] : BASE_ALLOWED_PERMISSIONS
        );

        // Prompted permissions.
        ses.setPermissionRequestHandler?.((_webContents, permission, callback) => {
            callback(allowed.has(permission));
        });
        // Silent capability checks take a separate path and default to allowed
        // when unset, so an unhardened check handler quietly re-grants what the
        // request handler just refused.
        ses.setPermissionCheckHandler?.((_webContents, permission) => allowed.has(permission));
        // WebUSB/HID/Serial do not flow through the permission handlers at all.
        ses.setDevicePermissionHandler?.(() => false);
        // getDisplayMedia has its own handler; an empty result denies it.
        ses.setDisplayMediaRequestHandler?.((_request, callback) => callback({}));

        // A download policy is supplied rather than decided here, because
        // choosing a destination needs Electron APIs this module deliberately
        // does not import. `denyDownloads` remains the fallback for a surface
        // that has no policy of its own.
        if (typeof onDownload === 'function') {
            ses.on?.('will-download', (event, item, webContents) => {
                onDownload(event, item, webContents);
            });
        } else if (denyDownloads) {
            ses.on?.('will-download', (event) => event.preventDefault());
        }

        if (blackholeResolvedLoopback && typeof ses.setProxy === 'function') {
            // Not awaited: hardening runs during setup, and a partition's first
            // guest cannot attach in the same tick. A rejection is logged rather
            // than thrown so a proxy failure cannot stop the rest of the
            // hardening from being installed.
            Promise.resolve(ses.setProxy({
                mode: 'pac_script',
                pacScript: loopbackBlackholePacUrl()
            })).catch((error) => {
                console.error(
                    `[Browser] Could not blackhole resolved loopback for '${partition}':`, error);
            });
        }

        if (typeof prepare === 'function') {
            try {
                prepare(ses, partition);
            } catch (error) {
                console.error(`[Browser] Session prepare hook failed for '${partition}':`, error);
            }
        }

        if (restrictSchemes || blockLoopback) {
            // No filter argument: match every request this session makes.
            ses.webRequest?.onBeforeRequest?.((details, callback) => {
                let url;
                try {
                    url = new URL(details.url);
                } catch {
                    // Not a parseable URL: nothing legitimate looks like this.
                    callback({ cancel: true });
                    return;
                }
                if (restrictSchemes && !NETWORK_SCHEMES.has(url.protocol)) {
                    callback({ cancel: true });
                    return;
                }
                if (blockLoopback && isLoopbackHostname(url.hostname)) {
                    callback({ cancel: true });
                    return;
                }
                callback({});
            });
        }

        return ses;
    };
}
