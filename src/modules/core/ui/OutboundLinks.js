// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
/**
 * One policy for every link Grid's own UI renders but does not author the
 * target of: previewed Markdown from another profile or peer, and Help pages
 * registered by external modules.
 *
 * Such a link never gets to navigate Grid's own window, and never reaches
 * Electron's ordinary file/web popup path. Those sandboxed native children
 * are separate from Grid's managed browser surfaces and broadcast output.
 * Web pages go to core.browser (or the desktop bridge behind it) and only a
 * plain browser tab is left as the fallback. core.browser is resolved live and
 * stays optional: it can be disabled for the session like any core module, and
 * the old installable module id is accepted so a profile that has not yet
 * migrated still works.
 */

const SAFE_OUTBOUND_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);

// Normalizes an outbound href, or null for anything Grid will not hand on
// (javascript:, data:, file:, relative paths, unparseable input).
export function safeOutboundUrl(value) {
    const href = String(value ?? '').trim();
    if (!href) return null;
    try {
        const url = new URL(href);
        return SAFE_OUTBOUND_PROTOCOLS.has(url.protocol) ? url.href : null;
    } catch {
        return null;
    }
}

export function isWebOutboundUrl(value) {
    return /^https?:\/\//i.test(String(value ?? '').trim());
}

/**
 * Open a link Grid rendered but does not own. Resolves true when something
 * took the address, false when the user was told about it instead.
 *
 * `nonWebNotice` names the surface the link came from for the desktop case
 * where no window can take a mailto: address.
 */
export async function openOutboundLink(grid, rawUrl, {
    nonWebNotice = (url) => `This link points to ${url}`
} = {}) {
    const ui = () => grid?.modules?.get?.('core.ui')?.api;
    const url = safeOutboundUrl(rawUrl);
    if (!url) {
        ui()?.showNotification?.(
            'That link cannot be opened — only web and mailto addresses are supported',
            4000
        );
        return false;
    }

    const isWebPage = isWebOutboundUrl(url);
    if (isWebPage) {
        const browser = grid?.modules?.get?.('core.browser')?.api
            || grid?.modules?.get?.('ext.web-browser')?.api;
        if (typeof browser?.open === 'function') {
            try {
                await browser.open(url, { mode: 'auto' });
                return true;
            } catch (error) {
                ui()?.showNotification?.(
                    `Could not open ${url}: ${error?.message || error}`, 4000);
                return false;
            }
        }
        if (typeof globalThis.gridDesktop?.openBrowserWindow === 'function') {
            try {
                await globalThis.gridDesktop.openBrowserWindow(url);
                return true;
            } catch (error) {
                ui()?.showNotification?.(
                    `Could not open ${url}: ${error?.message || error}`, 4000);
                return false;
            }
        }
    }

    if (globalThis.gridDesktop) {
        // Desktop app with no managed target for this link. Showing the
        // address beats handing it to Electron's default popup path.
        ui()?.showNotification?.(
            isWebPage ? `Enable the Web Browser to open ${url}` : nonWebNotice(url),
            5000
        );
        return false;
    }

    // Plain web build (or a mailto: address there): the host browser owns it.
    globalThis.open?.(url, '_blank', 'noopener,noreferrer');
    return true;
}
