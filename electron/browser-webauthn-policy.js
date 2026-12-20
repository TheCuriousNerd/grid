// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// The pure half of passkey support: what the account-picker menu contains and
// when the macOS platform authenticator may be configured. No Electron
// imports, so Node test suites can exercise it (same contract as the other
// *-policy.js files); electron/browser-webauthn.js owns the native menu and
// session wiring.

function cleanMenuText(value) {
    if (typeof value !== 'string') return null;
    const clean = value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    return clean || null;
}

function accountLabel(account, index) {
    const name = cleanMenuText(account?.name);
    const display = cleanMenuText(account?.displayName);
    if (name && display && name !== display) return `${display} (${name})`.slice(0, 80);
    // Page-controlled text in a native menu: keep it one line and bounded.
    return (name || display || `Account ${index + 1}`).slice(0, 80);
}

/**
 * The menu template for a set of discoverable credentials. `choose` receives
 * the chosen credentialId; accounts without one are dropped rather than
 * rendered as dead entries. Two leading rows are the heading and separator,
 * so a template of length 2 means "nothing to offer".
 */
export function buildWebAuthnAccountMenuTemplate(details, choose) {
    const accounts = Array.isArray(details?.accounts) ? details.accounts : [];
    const site = cleanMenuText(details?.relyingPartyId) || 'this site';
    return [
        { label: `Sign in to ${site} as…`.slice(0, 100), enabled: false },
        { type: 'separator' },
        ...accounts
            .filter((account) => typeof account?.credentialId === 'string'
                && account.credentialId !== '')
            .map((account, index) => ({
                label: accountLabel(account, index),
                click: () => choose(account.credentialId)
            }))
    ];
}

/**
 * Enable the macOS Touch ID platform authenticator when the packaging
 * environment provides the keychain access group its code-signing entitlement
 * grants (typically `<TEAM_ID>.<BUNDLE_ID>.webauthn`). Deliberately inert
 * everywhere else — on every other platform, and in every unsigned dev run,
 * where the Secure Enclave authenticator cannot function anyway and sites
 * fall back to passwords.
 */
export function configureWebAuthnPlatformAuthenticator(app, {
    platform = process.platform,
    keychainAccessGroup = process.env.GRID_WEBAUTHN_KEYCHAIN_GROUP || ''
} = {}) {
    if (platform !== 'darwin') return false;
    if (typeof app?.configureWebAuthn !== 'function') return false;
    if (typeof keychainAccessGroup !== 'string' || keychainAccessGroup.trim() === '') return false;
    try {
        app.configureWebAuthn({
            touchID: {
                keychainAccessGroup: keychainAccessGroup.trim(),
                promptReason: 'sign in on $1'
            }
        });
        return true;
    } catch (error) {
        console.warn('[Browser] Touch ID passkeys unavailable:', error?.message || error);
        return false;
    }
}
