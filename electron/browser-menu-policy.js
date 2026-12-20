// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// What a right-click on browsed content offers. Pure: no Electron imports, so
// Node test suites can exercise it (same contract as browser-urls.js,
// browser-session.js and browser-panel-policy.js).
//
// Electron provides no context menu for a webContents at all, so before this
// right-clicking inside a browser panel or the pop-out did nothing whatsoever.
//
// This module produces plain descriptors — `{ id, label, enabled, url? }` and
// `{ separator: true }` — and never a click handler, an Electron type, or a
// `role`. The impure half (electron/browser-menu.js) maps them onto MenuItems.
//
// NEVER a `role`. The built-in roles look like exactly what this needs and are
// all wrong here:
//   * `role: 'reload'` reloads the WINDOW, i.e. Grid's own renderer — which
//     bumps the window generation and releases every browser panel surface.
//   * `role: 'toggleDevTools'` opens DevTools on the owner Grid window's
//     privileged renderer, from a menu raised by an arbitrary web page.
//   * the edit roles act on `webContents.getFocusedWebContents()` or, on macOS,
//     dispatch a Cocoa selector to the first responder — never reliably on the
//     guest that was right-clicked.
// Every item therefore closes over the exact webContents that raised the event.

import { sanitizeGuestUrl } from './browser-urls.js';

export const GUEST_MENU_ITEM = {
    BACK: 'back',
    FORWARD: 'forward',
    RELOAD: 'reload',
    OPEN_LINK: 'open-link',
    OPEN_LINK_WINDOW: 'open-link-window',
    COPY_LINK: 'copy-link',
    OPEN_IMAGE: 'open-image',
    OPEN_IMAGE_WINDOW: 'open-image-window',
    COPY_IMAGE_ADDRESS: 'copy-image-address',
    SAVE_IMAGE: 'save-image',
    UNDO: 'undo',
    REDO: 'redo',
    CUT: 'cut',
    COPY: 'copy',
    PASTE: 'paste',
    SELECT_ALL: 'select-all',
    POP_OUT: 'pop-out',
    POP_IN: 'pop-in'
};

const SEPARATOR = { separator: true };

// Page-supplied text (link text, a selection, a title) must never reach a label
// raw: '&' is a mnemonic marker on Windows and Linux, control and bidi
// characters can rewrite how a label reads, and a long one would stretch the
// menu off screen. No v1 label embeds page text — this exists so the first
// feature that wants to (say "Search the web for …") has it and is tested.
//
// The class is C0/C1 control characters, then the bidi marks, embeddings,
// overrides and isolates. Built from a string of escapes rather than literal
// characters so the source stays readable and cannot be mangled by an editor,
// a diff, or a terminal.
const MENU_LABEL_CONTROLS = new RegExp(
    '[\\u0000-\\u001f\\u007f-\\u009f\\u200e\\u200f\\u202a-\\u202e\\u2066-\\u2069]',
    'g'
);

export function menuLabelText(text, max = 40) {
    if (typeof text !== 'string') return '';
    const collapsed = text
        .replace(MENU_LABEL_CONTROLS, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    const clipped = collapsed.length > max
        ? `${collapsed.slice(0, max - 1)}\u2026`
        : collapsed;
    return clipped.replace(/&/g, '&&');
}

/**
 * Build the menu for a right-click on guest content.
 *
 * @param params  Electron's ContextMenuParams (only read, never trusted).
 * @param surface Grid's own view of the surface:
 *   kind          'panel' | 'window'
 *   canGoBack     from the CALLER, never from params — a panel keeps its own
 *   canGoForward  history because a re-parent destroys the guest's.
 *   canPopOut / canPopIn
 *   allowDownloads
 *   allowOpen
 *   allowOpenWindow
 */
export function buildGuestMenuTemplate(params = {}, surface = {}) {
    const link = sanitizeGuestUrl(params.linkURL);
    const image = params.mediaType === 'image' && params.hasImageContents === true
        ? sanitizeGuestUrl(params.srcURL)
        : null;
    const editFlags = params.editFlags || {};
    const isEditable = params.isEditable === true;
    const groups = [];

    groups.push([
        { id: GUEST_MENU_ITEM.BACK, label: 'Back', enabled: surface.canGoBack === true },
        { id: GUEST_MENU_ITEM.FORWARD, label: 'Forward', enabled: surface.canGoForward === true },
        { id: GUEST_MENU_ITEM.RELOAD, label: 'Reload', enabled: true }
    ]);

    // Omitted entirely when the href does not sanitize, so a javascript:, data:,
    // file: or loopback link simply offers nothing rather than a dead item.
    // Both browser surfaces keep the ordinary action inside their own tab
    // strip and offer a separate, explicit desktop-window action. Neither path
    // lets page content create Grid world geometry.
    if (link) {
        groups.push([
            ...(surface.allowOpen === false
                ? []
                : [{
                    id: GUEST_MENU_ITEM.OPEN_LINK,
                    label: 'Open link in new tab',
                    enabled: true,
                    url: link
                }]),
            ...(surface.allowOpenWindow !== false
                ? [{
                    id: GUEST_MENU_ITEM.OPEN_LINK_WINDOW,
                    label: 'Open link in new browser window',
                    enabled: true,
                    url: link
                }]
                : []),
            { id: GUEST_MENU_ITEM.COPY_LINK, label: 'Copy link address', enabled: true, url: link }
        ]);
    }

    if (image) {
        const items = [
            ...(surface.allowOpen === false
                ? []
                : [{
                    id: GUEST_MENU_ITEM.OPEN_IMAGE,
                    label: 'Open image in new tab',
                    enabled: true,
                    url: image
                }]),
            ...(surface.allowOpenWindow !== false
                ? [{
                    id: GUEST_MENU_ITEM.OPEN_IMAGE_WINDOW,
                    label: 'Open image in new browser window',
                    enabled: true,
                    url: image
                }]
                : []),
            { id: GUEST_MENU_ITEM.COPY_IMAGE_ADDRESS, label: 'Copy image address', enabled: true, url: image }
        ];
        if (surface.allowDownloads === true) {
            items.push({ id: GUEST_MENU_ITEM.SAVE_IMAGE, label: 'Save image…', enabled: true, url: image });
        }
        groups.push(items);
    }

    // Always present, enabled from the renderer's own advisory flags, so the menu
    // keeps a stable shape instead of jumping around as the selection changes.
    groups.push([
        { id: GUEST_MENU_ITEM.UNDO, label: 'Undo', enabled: editFlags.canUndo === true },
        { id: GUEST_MENU_ITEM.REDO, label: 'Redo', enabled: editFlags.canRedo === true },
        { id: GUEST_MENU_ITEM.CUT, label: 'Cut', enabled: isEditable && editFlags.canCut === true },
        // Copy needs a selection, not an editable field.
        { id: GUEST_MENU_ITEM.COPY, label: 'Copy', enabled: editFlags.canCopy === true },
        // Paste needs somewhere to put it.
        { id: GUEST_MENU_ITEM.PASTE, label: 'Paste', enabled: isEditable && editFlags.canPaste === true },
        { id: GUEST_MENU_ITEM.SELECT_ALL, label: 'Select all', enabled: editFlags.canSelectAll === true }
    ]);

    const handoff = [];
    if (surface.kind === 'panel' && surface.canPopOut === true) {
        handoff.push({
            id: GUEST_MENU_ITEM.POP_OUT,
            label: 'Move current tab to a browser window',
            enabled: true
        });
    }
    if (surface.kind === 'window' && surface.canPopIn === true) {
        handoff.push({ id: GUEST_MENU_ITEM.POP_IN, label: 'Open in a Grid panel', enabled: true });
    }
    if (handoff.length) groups.push(handoff);

    const template = [];
    for (const group of groups) {
        if (!group.length) continue;
        if (template.length) template.push(SEPARATOR);
        template.push(...group);
    }
    return template;
}
