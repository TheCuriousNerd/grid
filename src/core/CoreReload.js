// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// A one-shot, tab-local handoff, never part of a saved/shared world. It carries
// presentation only: profile authentication still goes through ProfileManager.
export const CORE_RELOAD_KEY = 'grid-core-reload-v1';
const MAX_AGE = 120_000;
const MAX_BYTES = 256 * 1024;

export function takeCoreReloadSession(profileId, {
    storage = globalThis.sessionStorage, href = globalThis.location?.href, now = Date.now()
} = {}) {
    try {
        const raw = storage.getItem(CORE_RELOAD_KEY);
        storage.removeItem(CORE_RELOAD_KEY);
        if (!raw || raw.length > MAX_BYTES) return null;
        const record = JSON.parse(raw);
        if (record.version !== 1 || !profileId || record.profileId !== profileId
            || record.href !== href || !Number.isFinite(record.createdAt)
            || now < record.createdAt || now - record.createdAt > MAX_AGE) return null;
        return record.windows;
    } catch { return null; }
}

export async function reloadCoreRenderer(grid, { canReload = () => true } = {}) {
    if (grid.modules.get('core.scene')?.renderer?.xr?.isPresenting) {
        throw new Error('Exit immersive XR before reloading');
    }
    if (!canReload()) return false;
    const curtain = globalThis.document?.getElementById('grid-core-transition');
    if (curtain?.dataset.reloading === 'true') return false;
    if (curtain) {
        curtain.dataset.reloading = 'true';
        curtain.hidden = false;
    }
    // Let the curtain paint before replacing the document. This also avoids
    // destroying a clicked window while it is still processing its event.
    await new Promise(resolve => setTimeout(resolve, 180));
    if (!canReload()) {
        if (curtain) { curtain.hidden = true; delete curtain.dataset.reloading; }
        return false;
    }
    try {
        const record = JSON.stringify({
            version: 1,
            createdAt: Date.now(),
            href: globalThis.location.href,
            profileId: grid.profileManager?.session?.profileId,
            windows: grid.modules.get('core.ui')?.windowManager?.captureDesktopSession?.() || []
        });
        globalThis.sessionStorage.removeItem(CORE_RELOAD_KEY);
        if (record.length <= MAX_BYTES) globalThis.sessionStorage.setItem(CORE_RELOAD_KEY, record);
    } catch (error) {
        console.warn('[CoreImages] Could not retain desktop windows for reload:', error);
    }
    // Extensions can retain a bounded, separately authenticated connection
    // handoff. Credentials never enter the desktop presentation record above.
    await grid.hooks?.run?.('core:before-reload');
    if (!canReload()) {
        if (curtain) { curtain.hidden = true; delete curtain.dataset.reloading; }
        return false;
    }
    globalThis.location?.reload?.();
    return true;
}

export function finishCoreReloadTransition() {
    const curtain = globalThis.document?.getElementById('grid-core-transition');
    if (!curtain || curtain.hidden) return;
    // Reveal only after the new scene has had a chance to render.
    requestAnimationFrame(() => requestAnimationFrame(() => {
        curtain.style.opacity = '0';
        setTimeout(() => { curtain.hidden = true; curtain.style.opacity = ''; }, 180);
    }));
}
