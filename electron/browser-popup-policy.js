// Popup rate limiting for browsed content. Pure: no Electron imports, so Node
// test suites can exercise it.
//
// Both browsed surfaces route `window.open` into a real desktop browser
// window, and both need the same brake. Without one, a page doing
// `for (;;) window.open(...)` synchronously spawns windows up to the global
// cap and then refills every slot the user closes, faster than they can close
// them. A concurrent cap alone does not stop that; the bucket is what limits
// the rate at which slots can be reclaimed.

// Dispositions worth materializing as a window. 'save-to-disk' and 'other'
// are not user-visible windows and must not become one.
const MATERIAL_DISPOSITIONS = new Set(['new-window', 'foreground-tab', 'background-tab']);

export function isMaterialPopupDisposition(disposition) {
    return !disposition || MATERIAL_DISPOSITIONS.has(disposition);
}

// `state` is any object the caller owns; the fields are created on first use so
// a fresh record needs no initialization.
export function takePopupToken(state, { burst = 3, refillMs = 1500, now = () => Date.now() } = {}) {
    if (!state || typeof state !== 'object') return false;
    const at = now();
    if (state.popupTokens === undefined) {
        state.popupTokens = burst;
        state.popupRefilledAt = at;
    } else {
        const refill = Math.floor((at - state.popupRefilledAt) / refillMs);
        if (refill > 0) {
            state.popupTokens = Math.min(burst, state.popupTokens + refill);
            state.popupRefilledAt = at;
        }
    }
    if (state.popupTokens <= 0) return false;
    state.popupTokens -= 1;
    return true;
}
