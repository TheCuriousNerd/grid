import { Engine } from './core/Engine.js';
import { ProfileManager } from './profiles/ProfileManager.js';

window.addEventListener('DOMContentLoaded', async () => {
    const profileManager = new ProfileManager();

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
