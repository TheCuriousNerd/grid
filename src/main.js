import { Engine } from './core/Engine.js';

window.addEventListener('DOMContentLoaded', () => {
    const engine = new Engine();
    window.__grid = engine;
    window.dispatchEvent(new CustomEvent('grid:ready', {
        detail: { engine }
    }));
    console.log('Grid Engine Initialized');
});
