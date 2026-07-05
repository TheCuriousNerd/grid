import { ModuleManager } from './ModuleManager.js';
import CoreScene from '../modules/core/scene/index.js';
import CoreInput from '../modules/core/input/index.js';
import CoreEntities from '../modules/core/entities/index.js';
import CoreUI from '../modules/core/ui/index.js';
import CoreSpaces from '../modules/core/spaces/index.js';
import CoreStorage from '../modules/core/storage/index.js';
import CoreCrypto from '../modules/core/crypto/index.js';
import CoreUsers from '../modules/core/users/index.js';
import CoreNetwork from '../modules/core/network/index.js';
import CorePermissions from '../modules/core/permissions/index.js';
import CorePresence from '../modules/core/presence/index.js';
import CoreFiles from '../modules/core/files/index.js';
import CoreVoice from '../modules/core/voice/index.js';
import CoreChat from '../modules/core/chat/index.js';
import CoreAudio from '../modules/core/audio/index.js';
import CoreAssets from '../modules/core/assets/index.js';
import CoreConsole from '../modules/core/console/index.js';
import { CubeEntity } from '../modules/core/entities/default/CubeEntity.js';
import { PrimitiveEntity } from '../modules/core/entities/default/PrimitiveEntity.js';
import { AvatarEntity } from '../modules/core/presence/entities/AvatarEntity.js';
import { FileEntity } from '../modules/core/files/entities/FileEntity.js';
import { DirectoryEntity } from '../modules/core/files/entities/DirectoryEntity.js';

export class Engine {
    constructor() {
        this.modules = new ModuleManager(this);
        this.init();
    }

    async init() {
        console.log('Initializing Grid Engine...');

        // Phase 1: Foundation - Storage and Crypto (required for identity)
        await this.modules.loadModule('core.storage', CoreStorage);
        await this.modules.loadModule('core.crypto', CoreCrypto);
        await this.modules.loadModule('core.console', CoreConsole); // Load early to capture logs
        await this.modules.loadModule('core.users', CoreUsers); // Depends on crypto for identity
        await this.modules.loadModule('core.input', CoreInput);

        // Setup Console Input (now that input is loaded)
        const consoleModule = this.modules.get('core.console');
        if (consoleModule && consoleModule.api.setupInput) {
            consoleModule.api.setupInput();
        }

        // Phase 2: Scene and UI
        await this.modules.loadModule('core.scene', CoreScene);
        await this.modules.loadModule('core.audio', CoreAudio);
        await this.modules.loadModule('core.assets', CoreAssets);
        await this.modules.loadModule('core.ui', CoreUI);

        // Phase 3: Network and Collaboration
        await this.modules.loadModule('core.network', CoreNetwork);
        await this.modules.loadModule('core.chat', CoreChat);
        await this.modules.loadModule('core.permissions', CorePermissions);
        const entitiesModule = await this.modules.loadModule('core.entities', CoreEntities);
        const spacesModule = await this.modules.loadModule('core.spaces', CoreSpaces);
        await this.modules.loadModule('core.presence', CorePresence);

        // Phase 4: Files
        await this.modules.loadModule('core.files', CoreFiles);

        // Phase 5: Voice
        await this.modules.loadModule('core.voice', CoreVoice);

        // Register entity types
        if (entitiesModule && entitiesModule.api) {
            entitiesModule.api.registerType('core:cube', CubeEntity);
            entitiesModule.api.registerType('core:sphere', PrimitiveEntity);
            entitiesModule.api.registerType('core:pyramid', PrimitiveEntity);
            entitiesModule.api.registerType('core:avatar', AvatarEntity);
            entitiesModule.api.registerType('core:file', FileEntity);
            entitiesModule.api.registerType('core:directory', DirectoryEntity);
        }

        // Load startup space based on preference
        if (spacesModule && spacesModule.api) {
            const startupPref = await spacesModule.api.getStartupPreference();
            console.log(`Startup preference: ${startupPref}`);

            if (startupPref === 'plaza') {
                console.log('Loading Plaza...');
                await spacesModule.manager.loadPlaza();
            } else {
                const savedLayer = spacesModule.manager.getSavedActiveLayer?.() ?? 0;
                console.log(`Loading Personal Layer ${savedLayer}...`);
                await spacesModule.manager.loadPersonalLayer(savedLayer);
            }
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
