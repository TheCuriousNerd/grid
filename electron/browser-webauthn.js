// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Passkeys (WebAuthn) for browsed content. What Electron 43 actually provides
// differs sharply by platform, and this module implements the two pieces that
// are Grid's to implement rather than pretending the rest exists:
//
//   * An account picker for `select-webauthn-account`. When an authenticator
//     returns more than one discoverable credential for a site (two Google
//     accounts on one security key), Chromium asks the embedder to choose —
//     and an app with NO listener has the whole request cancelled with
//     `NotAllowedError`. So the listener is not an enhancement; without it,
//     multi-account passkey sign-in is silently broken. Grid shows a native
//     menu over the window that owns the requesting page.
//
//   * macOS Touch ID / Secure Enclave passkeys, via `app.configureWebAuthn`
//     (see browser-webauthn-policy.js). This only functions in a SIGNED build
//     whose `keychain-access-groups` entitlement contains the same access
//     group — in an unsigned dev run the platform authenticator stays
//     unavailable, `isUserVerifyingPlatformAuthenticatorAvailable()` reports
//     false, and sites fall back to passwords on their own. Grid has no
//     signing pipeline configured today, so the group is supplied by the
//     packaging environment (`GRID_WEBAUTHN_KEYCHAIN_GROUP`) rather than
//     hardcoded against a team id that does not exist yet. Credentials minted
//     this way are device-bound (no iCloud Keychain sync).
//
// What is NOT available in Electron 43 and therefore deliberately absent
// here: the QR "use a passkey from your phone" hybrid flow on macOS/Linux
// (Chromium keeps that UI in its browser layer, which Electron does not
// ship), and PIN entry for security keys on macOS/Linux. On Windows none of
// this matters — Chromium hands WebAuthn to the OS dialog, which does
// passkeys, QR-to-phone and key PINs natively with no code here.
//
// USB security keys themselves need nothing from this file: Chromium's own
// FIDO stack drives them, and none of the session hardening can interfere —
// WebAuthn never passes through the permission handlers, and FIDO's HID usage
// page is blocklisted out of WebHID, so `setDevicePermissionHandler(false)`
// cannot reach it either.

import { BrowserWindow, Menu, webContents } from 'electron';

import { buildWebAuthnAccountMenuTemplate } from './browser-webauthn-policy.js';

export { configureWebAuthnPlatformAuthenticator } from './browser-webauthn-policy.js';

// Sessions that already have a picker; registering twice would offer the
// same choice twice and answer the request's callback twice.
const pickedSessions = new WeakSet();

function windowForFrame(frame) {
    try {
        const top = frame?.top || frame;
        const contents = top ? webContents.fromFrame(top) : null;
        // A panel guest's contents walk up to the Grid window that embeds it;
        // a pop-out's walk up to its shell window. Either is the right anchor.
        return (contents && BrowserWindow.fromWebContents(contents)) || null;
    } catch {
        return null;
    }
}

/**
 * Install the account picker on a browsed session. Idempotent per session.
 */
export function installWebAuthnAccountPicker(ses) {
    if (!ses?.on || pickedSessions.has(ses)) return;
    pickedSessions.add(ses);
    ses.on('select-webauthn-account', (_event, details, callback) => {
        // The callback must be answered exactly once, whatever the menu does.
        let settled = false;
        const choose = (credentialId) => {
            if (settled) return;
            settled = true;
            try { callback(credentialId ?? null); } catch { /* request already gone */ }
        };
        let template;
        try {
            template = buildWebAuthnAccountMenuTemplate(details, choose);
        } catch {
            choose(null);
            return;
        }
        if (template.length <= 2) {
            // No usable accounts: decline rather than show an empty menu.
            choose(null);
            return;
        }
        const owner = windowForFrame(details?.frame);
        try {
            const menu = Menu.buildFromTemplate(template);
            menu.popup({
                ...(owner && !owner.isDestroyed?.() ? { window: owner } : {}),
                // Dismissing the menu declines the request; the page reports
                // its own "sign-in was cancelled" rather than hanging.
                callback: () => choose(null)
            });
        } catch {
            choose(null);
        }
    });
}
