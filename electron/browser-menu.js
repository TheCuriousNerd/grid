// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// The Electron half of the guest context menu: turn the pure descriptors from
// browser-menu-policy.js into a native popup menu. Kept deliberately thin —
// everything that decides WHAT appears is in the pure module and unit tested.
//
// Native rather than a DOM menu drawn by Grid, for three reasons:
//   * the pop-out has no Grid renderer to draw one in, only its toolbar shell;
//   * a Grid-drawn menu would have to carry full, attacker-controlled link URLs
//     and selection text into Grid's privileged renderer — exactly what the
//     panel's own state channel refuses to do, since it strips query and
//     fragment before telling the renderer anything;
//   * a right-click over a guest never reaches Grid's document at all.

import { Menu, clipboard } from 'electron';

import { buildGuestMenuTemplate } from './browser-menu-policy.js';

// One open menu per window, held so it cannot be collected while displayed and
// so teardown can close it.
const openMenus = new Map(); // BrowserWindow -> Menu

export function closeGuestContextMenu(window) {
    const menu = openMenus.get(window);
    openMenus.delete(window);
    if (!menu) return false;
    try { menu.closePopup(window); } catch { /* already gone */ }
    return true;
}

/**
 * Pop a context menu for a right-click on guest content.
 *
 * @param window  the real BrowserWindow to anchor to. Menu.popup silently falls
 *                back to the focused window (then the first window) when this is
 *                not a live window, so passing a webContents by mistake would
 *                put the menu somewhere else entirely instead of throwing.
 * @param actions id -> handler. Each handler runs LATER, so every one must
 *                re-validate its surface first: a place/retract destroys and
 *                recreates a guest within milliseconds.
 */
export function showGuestContextMenu({ params, window, surface, actions }) {
    if (!window || window.isDestroyed?.()) return false;
    const template = buildGuestMenuTemplate(params, surface);
    if (!template.length) return false;

    closeGuestContextMenu(window);
    const menu = Menu.buildFromTemplate(template.map((item) => {
        if (item.separator) return { type: 'separator' };
        return {
            label: item.label,
            enabled: item.enabled !== false,
            // Never a role — see browser-menu-policy.js for what each one would
            // actually have done.
            click: () => {
                try {
                    actions?.[item.id]?.(item);
                } catch (error) {
                    // A dead surface must not take the main process down.
                    console.warn('[Browser] Context menu action failed:', error);
                }
            }
        };
    }));
    openMenus.set(window, menu);
    // No x/y: Electron defaults to the current cursor position, and
    // 'context-menu' is dispatched synchronously from the click, so the menu
    // lands exactly where the user clicked — including for a panel placed in 3D,
    // with no matrix work at all. Passing params.x/y would be wrong here anyway:
    // measured on Electron 43, a guest reports them in its OWN coordinate space
    // (they were embedder-space on Electron 28).
    menu.popup({
        window,
        sourceType: params?.menuSourceType,
        callback: () => {
            if (openMenus.get(window) === menu) openMenus.delete(window);
        }
    });
    return true;
}

// Only ever the sanitized URL a descriptor carries, never params.linkURL or
// params.srcURL raw. Grid's own world paste turns clipboard text into a
// persisted, replicated file entity, so the clipboard is an ingress into Grid
// and not just into the OS.
export function copyGuestText(text) {
    if (typeof text !== 'string' || text === '') return false;
    clipboard.writeText(text);
    return true;
}
