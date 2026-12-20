// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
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

// Browsed websites currently receive loopback only on Windows. Screen Share
// has a separate cross-platform opt-in policy in desktop-audio.js.
export function supportsBrowsedDisplayLoopback(platform = process.platform) {
    return platform === 'win32';
}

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

// Browsed pages are arbitrary. Grant only capabilities that cannot reach
// devices, location, notifications, or the user's screen without a separate,
// explicit user decision.
const BASE_ALLOWED_PERMISSIONS = ['pointerLock', 'clipboard-sanitized-write'];

// Schemes a browsed page legitimately needs on the network. `ws`/`wss` must
// stay — ordinary sites (chat, live dashboards) break without them, and the
// loopback check below is what keeps a page off Grid's own WebSocket router.
const NETWORK_SCHEMES = new Set(['http:', 'https:', 'ws:', 'wss:']);

function webOrigin(...candidates) {
    for (const candidate of candidates) {
        if (typeof candidate !== 'string' || candidate === '') continue;
        try {
            const url = new URL(candidate);
            if (url.protocol === 'http:' || url.protocol === 'https:') return url.origin;
        } catch { /* try the next source Electron supplied */ }
    }
    return null;
}

function requestedMediaTypes(details) {
    if (!Array.isArray(details?.mediaTypes) || details.mediaTypes.length === 0) return null;
    const mediaTypes = [...new Set(details.mediaTypes)];
    return mediaTypes.every((type) => type === 'audio' || type === 'video')
        ? mediaTypes
        : null;
}

function mediaDecisionsFor(store, origin) {
    let decisions = store.get(origin);
    if (!decisions) {
        decisions = new Set();
        store.set(origin, decisions);
    }
    return decisions;
}

export function createBrowsedSessionHardener({
    fromPartition,
    userAgentProducts = [],
    // The hardener stays pure: Electron's main process supplies the actual
    // permission UI. Resolves true only after the user chose to grant this
    // origin the exact microphone/camera capabilities named in `mediaTypes`.
    requestMediaPermission = null,
    // Screen capture needs both a local source picker and an Electron-flavoured
    // DesktopCapturerSource. Main supplies both and returns the streams object
    // that Electron's display-media callback accepts.
    requestDisplayMedia = null,
    // Electron permits only one display-media handler per Session. Main can
    // supply the shared broker so exact Grid grants and ordinary website
    // requests are multiplexed without either feature replacing the other.
    configureDisplayCaptureSession = null,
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
        allowMicrophone = false,
        allowCamera = false,
        allowDisplayCapture = false,
        permissionContext = 'browser',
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

        const allowed = new Set(
            allowFullscreen ? [...BASE_ALLOWED_PERMISSIONS, 'fullscreen'] : BASE_ALLOWED_PERMISSIONS
        );
        if (allowDisplayCapture) allowed.add('display-capture');
        const mediaGrants = new Map();
        const mediaDenials = new Map();
        const pendingMediaPrompts = new Map();

        // Prompted permissions.
        ses.setPermissionRequestHandler?.((webContents, permission, callback, details = {}) => {
            if (allowed.has(permission)) {
                callback(true);
                return;
            }
            // Electron 43 reports a getDisplayMedia() permission request as
            // `media` with an exact empty mediaTypes array before it invokes
            // setDisplayMediaRequestHandler. Camera/microphone requests always
            // name their device types, so this narrow shape can pass without
            // bypassing the separate hardware prompt.
            if (permission === 'media'
                && Array.isArray(details.mediaTypes)
                && details.mediaTypes.length === 0) {
                callback(allowDisplayCapture && typeof requestDisplayMedia === 'function');
                return;
            }
            // `media` covers camera AND microphone. Unknown media kinds fail
            // closed, and every requested kind must be enabled for this surface
            // before the exact missing set can reach the local prompt.
            const mediaTypes = requestedMediaTypes(details);
            if (permission !== 'media'
                || typeof requestMediaPermission !== 'function'
                || !mediaTypes
                || (mediaTypes.includes('audio') && !allowMicrophone)
                || (mediaTypes.includes('video') && !allowCamera)) {
                callback(false);
                return;
            }
            const origin = webOrigin(
                details.requestingUrl,
                details.securityOrigin,
                webContents?.getURL?.()
            );
            if (!origin) {
                callback(false);
                return;
            }
            const grantedTypes = mediaDecisionsFor(mediaGrants, origin);
            const deniedTypes = mediaDecisionsFor(mediaDenials, origin);
            const missingTypes = mediaTypes.filter((type) => !grantedTypes.has(type));
            if (missingTypes.length === 0) {
                callback(true);
                return;
            }
            // A blocked page cannot loop getUserMedia() to carpet the desktop
            // with native dialogs. Like grants, denials are per capability and
            // last for this browsing session (or until an ephemeral jar retires).
            if (missingTypes.some((type) => deniedTypes.has(type))) {
                callback(false);
                return;
            }
            const promptKey = `${origin}\0${[...missingTypes].sort().join(',')}`;
            let decision = pendingMediaPrompts.get(promptKey);
            if (!decision) {
                decision = Promise.resolve()
                    .then(() => requestMediaPermission({
                        webContents,
                        origin,
                        requestingUrl: details.requestingUrl || origin,
                        mediaTypes: [...missingTypes],
                        context: permissionContext
                    }))
                    .then((granted) => granted === true)
                    .catch(() => false)
                    .finally(() => pendingMediaPrompts.delete(promptKey));
                pendingMediaPrompts.set(promptKey, decision);
            }
            void decision.then((granted) => {
                const store = granted ? grantedTypes : deniedTypes;
                for (const type of missingTypes) store.add(type);
                callback(granted);
            });
        });
        // Silent capability checks take a separate path and default to allowed
        // when unset, so an unhardened check handler quietly re-grants what the
        // request handler just refused.
        ses.setPermissionCheckHandler?.((
            _webContents,
            permission,
            requestingOrigin,
            details = {}
        ) => {
            if (allowed.has(permission)) return true;
            if (permission !== 'media'
                || !['audio', 'video'].includes(details.mediaType)
                || (details.mediaType === 'audio' && !allowMicrophone)
                || (details.mediaType === 'video' && !allowCamera)) {
                return false;
            }
            const origin = webOrigin(
                requestingOrigin,
                details.securityOrigin,
                details.requestingUrl
            );
            return !!origin && mediaGrants.get(origin)?.has(details.mediaType) === true;
        });
        // WebUSB/HID/Serial do not flow through the permission handlers at all.
        ses.setDevicePermissionHandler?.(() => false);
        // getDisplayMedia has its own source-selection path. Even on a surface
        // that permits it, the request needs a real user gesture and a local
        // picker decision before any DesktopCapturerSource crosses back.
        const displayMediaFallback = ({ request } = {}) => {
            if (!allowDisplayCapture
                || typeof requestDisplayMedia !== 'function'
                || request?.userGesture !== true
                || request?.videoRequested !== true) {
                return null;
            }
            const origin = webOrigin(
                request.securityOrigin,
                request.frame?.url
            );
            if (!origin) return null;
            return requestDisplayMedia({
                origin,
                request,
                session: ses,
                context: permissionContext
            });
        };
        if (typeof configureDisplayCaptureSession === 'function') {
            configureDisplayCaptureSession(ses, {
                fallback: displayMediaFallback
            });
        } else {
            // The broker is optional for this pure module's isolated tests and
            // embedders. Explicitly disable Electron's experimental macOS
            // system picker: when available it bypasses this handler entirely.
            ses.setDisplayMediaRequestHandler?.((request, callback) => {
                let result;
                try {
                    result = displayMediaFallback({ request });
                } catch {
                    callback({});
                    return;
                }
                if (!result) {
                    callback({});
                    return;
                }
                void Promise.resolve(result)
                    .then((streams) => callback(
                        streams && typeof streams === 'object' ? streams : {}
                    ))
                    .catch(() => callback({}));
            }, { useSystemPicker: false });
        }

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
