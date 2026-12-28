// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { trustProfileHost } from './modules/core/users/ServerTrust.js';
import { Engine } from './core/Engine.js';
import { isSafeBoot } from './core/ModuleManager.js';
import { loadCoreImage } from './core/CoreImageLoader.js';
import { lockGuestIsolation } from './core/guestIsolation.js';
import { activateLocalGridStore } from './core/LocalGridStore.js';
import { detectGridServer, pinOwnServer, resolveStandalonePreference } from './core/serverEndpoint.js';
import { LocalProfileTransport } from './profiles/LocalProfileTransport.js';
import { ProfileManager } from './profiles/ProfileManager.js';
import { takeCoreReloadSession, finishCoreReloadTransition } from './core/CoreReload.js';

// Before anything else runs, and long before any external module is loaded:
// the browser panel's guest must stay unreachable from renderer code.
lockGuestIsolation();

// In-browser storage instead of a Grid server: forced by ?standalone=1 or a
// non-http(s) page, forbidden by explicit server coordinates, otherwise probed.
// The store is activated (and its blob handles warmed) before the engine
// exists so StorageManager can adopt it synchronously in its constructor.
async function prepareStandaloneTransport() {
    // Before any request or preference reads the URL: a page served by a Grid
    // on another loopback port belongs to that Grid, not the one on 312.
    await pinOwnServer();
    const preference = resolveStandalonePreference();
    if (preference === 'server') return null;
    if (preference === 'auto' && await detectGridServer()) return null;
    const store = await activateLocalGridStore();
    window.gridStandalone = true;
    console.log('[Grid] Running standalone: storage lives in this browser, no Grid server');
    return new LocalProfileTransport(store);
}

window.addEventListener('DOMContentLoaded', async () => {
    let transport = null;
    try {
        transport = await prepareStandaloneTransport();
    } catch (error) {
        // IndexedDB can be unavailable (storage-denying private modes). The
        // server transport is the only remaining option; if it is absent too,
        // the profile gate's fatal screen reports the boot failure below.
        console.warn('[Grid] Standalone storage unavailable, trying a Grid server:', error);
    }
    const profileManager = new ProfileManager(transport ? { transport } : {});
    let coreImage = null;

    try {
        if (!transport) profileManager.hostInfo = await trustProfileHost();
        await profileManager.start();
        coreImage = transport ? null : await loadCoreImage();
        const engine = new Engine(profileManager, coreImage ? { coreImage } : {});
        // Exposed for the in-game console, debugging, and automated smoke tests.
        window.grid = engine;
        window.gridCoreRuntime = {
            source: engine.coreImage.source,
            shellVersion: engine.coreImage.shellVersion || null,
            image: engine.coreImage.image || null,
            fallbackReason: engine.coreImage.fallbackReason || null
        };
        await engine.ready;
        const desktopSession = takeCoreReloadSession(profileManager.session?.profileId);
        try {
            if (!isSafeBoot(location.search)) {
                engine.modules.get('core.ui')?.windowManager?.restoreDesktopSession?.(desktopSession);
            }
        } catch (restoreError) {
            // Optional presentation must not turn a healthy core into a failed
            // boot (including when trying older/custom window managers).
            console.warn('[CoreImages] Could not restore desktop windows:', restoreError);
        }
        try {
            const confirmation = await engine.coreImage.confirmBoot?.();
            if (confirmation?.confirmed && window.gridCoreRuntime?.image) {
                window.gridCoreRuntime.image = {
                    ...window.gridCoreRuntime.image,
                    pending: false,
                    active: true
                };
            }
        } catch (confirmationError) {
            // The running core is healthy. Leave it pending so a later boot can
            // retry confirmation rather than tearing down a usable session.
            console.warn('[CoreImages] Could not confirm the successful core boot:', confirmationError);
        }
        console.log('Grid Engine Initialized');
        finishCoreReloadTransition();
    } catch (error) {
        console.error('[Profiles] Grid could not start:', error);
        if (coreImage?.source === 'overlay') {
            try {
                const recovery = await coreImage.reportBootFailure?.(error);
                if (recovery?.rolledBack) {
                    console.warn('[CoreImages] Reloading with the last known-good core');
                    globalThis.location?.reload?.();
                    return;
                }
            } catch (recoveryError) {
                console.error('[CoreImages] Could not complete automatic rollback:', recoveryError);
            }
        }
        profileManager.gate?.showFatalError?.(error);
        finishCoreReloadTransition();
    }
});
