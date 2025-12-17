import { ModuleManager } from './ModuleManager.js';
import CoreScene from '../modules/core/scene/index.js';
import CoreInput from '../modules/core/input/index.js';
import CoreEntities from '../modules/core/entities/index.js';
import CoreUI from '../modules/core/ui/index.js';
import CoreSpaces from '../modules/core/spaces/index.js';
import CoreStorage from '../modules/core/storage/index.js';
import CoreUsers from '../modules/core/users/index.js';
import CoreNetwork from '../modules/core/network/index.js';
import CoreAudio from '../modules/core/audio/index.js';
import CoreAssets from '../modules/core/assets/index.js';
import CoreConsole from '../modules/core/console/index.js';
import { CubeEntity } from '../modules/core/entities/default/CubeEntity.js';

export class Engine {
    constructor() {
        this.modules = new ModuleManager(this);
        this.init();
    }

    async init() {
        console.log('Initializing Grid Engine...');

        // Load Core Modules
        await this.modules.loadModule('core.storage', CoreStorage);
        await this.modules.loadModule('core.console', CoreConsole); // Load early to capture logs
        await this.modules.loadModule('core.users', CoreUsers);
        await this.modules.loadModule('core.input', CoreInput);

        // Setup Console Input (now that input is loaded)
        const consoleModule = this.modules.get('core.console');
        if (consoleModule && consoleModule.api.setupInput) {
            consoleModule.api.setupInput();
        }

        await this.modules.loadModule('core.scene', CoreScene);
        await this.modules.loadModule('core.audio', CoreAudio);
        await this.modules.loadModule('core.assets', CoreAssets);
        await this.modules.loadModule('core.ui', CoreUI);
        await this.modules.loadModule('core.network', CoreNetwork);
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

        // Initialize UI
        const ui = this.modules.get('core.ui');
        const storage = this.modules.get('core.storage');
        const users = this.modules.get('core.users');

        if (ui) {
            let welcomeMsg = 'Welcome to Grid OS';
            if (users) {
                const profile = users.api.getCurrentUser();
                if (profile && profile.name) {
                    welcomeMsg = `Welcome, ${profile.name}`;
                }
            }
            ui.api.showNotification(welcomeMsg);

            if (storage) {
                const lastRun = storage.api.get('lastRun');
                if (lastRun) {
                    ui.api.showNotification(`Last login: ${new Date(lastRun).toLocaleTimeString()}`, 5000);
                }
                storage.api.set('lastRun', Date.now());
            }

            ui.api.showNotification('System Initialized', 3000);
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
