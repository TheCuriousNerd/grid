import { Engine } from './core/Engine.js';

window.addEventListener('DOMContentLoaded', () => {
    const engine = new Engine();
    // Exposed for the in-game console, debugging, and automated smoke tests.
    window.grid = engine;
    console.log('Grid Engine Initialized');
});
