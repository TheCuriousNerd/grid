import { ModuleManager } from './ModuleManager.js';
import CoreScene from '../modules/core/scene/index.js';
import CoreInput from '../modules/core/input/index.js';
import CoreEntities from '../modules/core/entities/index.js';
import CoreUI from '../modules/core/ui/index.js';
import CoreSpaces from '../modules/core/spaces/index.js';
import { CubeEntity } from '../modules/core/entities/default/CubeEntity.js';

export class Engine {
    constructor() {
        this.modules = new ModuleManager(this);
        this.init();
    }

    async init() {
        console.log('Initializing Grid Engine...');

        // Load Core Modules
        await this.modules.loadModule('core.input', CoreInput);
        await this.modules.loadModule('core.scene', CoreScene);
        await this.modules.loadModule('core.ui', CoreUI);
        const entitiesModule = await this.modules.loadModule('core.entities', CoreEntities);
        const spacesModule = await this.modules.loadModule('core.spaces', CoreSpaces);

        // Register default types
        if (entitiesModule && entitiesModule.api) {
            entitiesModule.api.registerType('core:cube', CubeEntity);
        }

        // Load Home Space
        if (spacesModule && spacesModule.api) {
            console.log('Loading Home Space...');
            await spacesModule.api.load('home');
        }

        // Show welcome message
        const ui = this.modules.get('core.ui');
        if (ui) {
            ui.api.showNotification('Welcome to Grid OS v0.1');
            ui.api.showNotification('System Initialized', 5000);
        }

        // Start Loop
        this.animate();
    }

    animate() {
        requestAnimationFrame(this.animate.bind(this));

        const deltaTime = 0.016;

        this.modules.update(deltaTime);
    }
}
