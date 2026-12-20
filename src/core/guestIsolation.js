// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Boot-time lock that keeps renderer code out of a browser panel's guest.
//
// A browser panel's <webview> is built by the Electron preload inside a closed
// shadow root, so no DOM traversal, elementFromPoint, event path or
// getElementById reaches it. That is not sufficient on its own. Electron's own
// webview implementation calls `attachShadow` in the MAIN world when the
// element upgrades, so anything that hooks `Element.prototype.attachShadow`
// receives a shadow root whose `.host` is the confined element — and can then
// call `executeJavaScript` against a session the user is signed into.
// Hooking `customElements.define('webview', ...)` with a subclass captures
// every instance the same way. Both were verified reading real cookies.
//
// Re-verified on Electron 43 / Chromium 150, because this lock is only worth
// keeping if the hole it closes is still open: with the lock absent, main-world
// code that hooks `attachShadow` still captures the WEBVIEW element (Electron
// upgrades it with `mode: 'open'` in the main world) and still reads the
// guest's `document.cookie`. With the lock installed at boot, a strict-mode
// assignment and `Object.defineProperty` both throw, the method is unchanged,
// and a guest mounted afterwards still upgrades, attaches and loads normally.
//
// Locking the two entry points as non-writable and non-configurable closes
// both, and does not disturb the element's upgrade or the guest's loading.
// The session escape that needs no element at all — a module creating its own
// <webview> on the panel partition — is refused separately, in the main
// process, by the attach gate in electron/browser-panels.js. Neither control
// substitutes for the other.
//
// This is deliberately irreversible, unlike the module-owned patches that
// AGENTS.md requires be restorable on unload: it runs once at boot, before any
// external module is evaluated, and a lock a module could lift is not a lock.
// Grid's renderer is not a trust boundary against its own modules in general
// (docs/PERMISSIONS.md), so this narrows one specific capability — reading a
// logged-in browsing session — rather than claiming to sandbox modules.

function lockMethod(target, name) {
    if (!target) return false;
    const descriptor = Object.getOwnPropertyDescriptor(target, name);
    if (!descriptor || typeof descriptor.value !== 'function') return false;
    if (!descriptor.configurable) return true; // already locked
    try {
        Object.defineProperty(target, name, {
            value: descriptor.value,
            writable: false,
            configurable: false,
            enumerable: descriptor.enumerable
        });
        return true;
    } catch {
        return false;
    }
}

export function lockGuestIsolation(scope = globalThis) {
    const locked = {
        attachShadow: lockMethod(scope.Element?.prototype, 'attachShadow'),
        customElementsDefine: lockMethod(
            Object.getPrototypeOf(scope.customElements || {}) || null,
            'define'
        )
    };
    // `customElements` is a CustomElementRegistry instance, so `define` lives
    // on its prototype — but guard the own-property case too in case a host
    // exposes it directly.
    if (!locked.customElementsDefine && scope.customElements) {
        locked.customElementsDefine = lockMethod(scope.customElements, 'define');
    }
    return locked;
}
