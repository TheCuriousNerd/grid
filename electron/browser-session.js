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
        restrictSchemes = false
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
