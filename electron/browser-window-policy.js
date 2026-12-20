// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Pure state validation for the trusted desktop-browser shell.
//
// The main process consumes this before creating any WebContentsView, so a
// stale or hand-edited localStorage record cannot create an unbounded tab set
// or smuggle a non-web URL into a restored guest.

import { sanitizeBrowserUrl } from './browser-urls.js';

export const MAX_EXTERNAL_BROWSER_TABS = 8;

export function normalizeExternalBrowserRestore(payload = {}) {
    const source = Array.isArray(payload.tabs) ? payload.tabs : [];
    const tabs = source
        .map((entry) => sanitizeBrowserUrl(typeof entry === 'string' ? entry : entry?.url))
        .filter(Boolean)
        .slice(0, MAX_EXTERNAL_BROWSER_TABS);
    const requested = Number(payload.activeIndex);
    const activeIndex = Number.isInteger(requested)
        && requested >= 0
        && requested < tabs.length
        ? requested
        : 0;
    return { tabs, activeIndex };
}
