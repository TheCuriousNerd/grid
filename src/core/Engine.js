import { ModuleManager } from './ModuleManager.js';
import CoreScene from '../modules/core/scene/index.js';
import CoreInput from '../modules/core/input/index.js';

export class Engine {
    constructor() {
        this.modules = new ModuleManager(this); // Pass Engine or just 'this' as grid context?
        // Actually, ModuleManager expects 'grid' object. 
        // In this architecture, 'Engine' instance IS the 'grid' root object usually, 
        // or we expose a wrapper. Let's pass 'this' and ensure 'this' has what we need.

        // We expose the module manager on the grid object
        this.modules = new ModuleManager(this);

        this.init();
    }

    async init() {
        console.log('Initializing Grid Engine...');

        // Load Core Modules
        // Note: functionality that was in Engine is now in these modules
        await this.modules.loadModule('core.input', CoreInput);
        await this.modules.loadModule('core.scene', CoreScene);

        // Start Loop
        this.animate();
    }

    animate() {
        requestAnimationFrame(this.animate.bind(this));

        const deltaTime = 0.016; // Fixed step for now, or calculate real delta

        this.modules.update(deltaTime);
    }
}
