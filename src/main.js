import { Engine } from './core/Engine.js';
import { lockGuestIsolation } from './core/guestIsolation.js';
import { activateLocalGridStore } from './core/LocalGridStore.js';
import { detectGridServer, resolveStandalonePreference } from './core/serverEndpoint.js';
import { LocalProfileTransport } from './profiles/LocalProfileTransport.js';
import { ProfileManager } from './profiles/ProfileManager.js';

// Before anything else runs, and long before any external module is loaded:
// the browser panel's guest must stay unreachable from renderer code.
lockGuestIsolation();

// In-browser storage instead of a Grid server: forced by ?standalone=1 or a
// non-http(s) page, forbidden by explicit server coordinates, otherwise probed.
// The store is activated (and its blob handles warmed) before the engine
// exists so StorageManager can adopt it synchronously in its constructor.
async function prepareStandaloneTransport() {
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

    try {
        await profileManager.start();
        const engine = new Engine(profileManager);
        // Exposed for the in-game console, debugging, and automated smoke tests.
        window.grid = engine;
        await engine.ready;
        console.log('Grid Engine Initialized');
    } catch (error) {
        console.error('[Profiles] Grid could not start:', error);
        profileManager.gate?.showFatalError?.(error);
    }
});
