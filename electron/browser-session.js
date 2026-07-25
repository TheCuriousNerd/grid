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

// Browsed pages are arbitrary. Grant only capabilities that cannot reach
// devices, location, notifications, or the user's screen.
const BASE_ALLOWED_PERMISSIONS = ['pointerLock', 'clipboard-sanitized-write'];

// Schemes a browsed page legitimately needs on the network. `ws`/`wss` must
// stay — ordinary sites (chat, live dashboards) break without them, and the
// loopback check below is what keeps a page off Grid's own WebSocket router.
const NETWORK_SCHEMES = new Set(['http:', 'https:', 'ws:', 'wss:']);

export function createBrowsedSessionHardener({ fromPartition }) {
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
