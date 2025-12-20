import { SpaceManager } from './SpaceManager.js';
import { HomeSpace } from './default/home.js';
import { VoidSpace } from './default/void.js';
import { PlazaSpace } from './default/plaza.js';

export default {
    async onLoad(grid) {
        this.grid = grid;
        console.log('core.spaces loading...');

        this.manager = new SpaceManager(grid);

        // Register default spaces
        this.manager.register('home', HomeSpace);
        this.manager.register('void', VoidSpace);
        this.manager.register('plaza', PlazaSpace);

        // Bind API
        this.api.load = this.api.load.bind(this);
        this.api.register = this.api.register.bind(this);
        this.api.getSpaces = this.api.getSpaces.bind(this);
        this.api.getLayers = this.api.getLayers.bind(this);
        this.api.getActiveLayer = this.api.getActiveLayer.bind(this);
        this.api.switchLayer = this.api.switchLayer.bind(this);
        this.api.unloadLayer = this.api.unloadLayer.bind(this);
        this.api.createLayer = this.api.createLayer.bind(this);
        this.api.deleteLayer = this.api.deleteLayer.bind(this);
        this.api.getLayerInfo = this.api.getLayerInfo.bind(this);
        this.api.enterUserLayer = this.api.enterUserLayer.bind(this);
        this.api.returnToPlaza = this.api.returnToPlaza.bind(this);
        this.api.getContext = this.api.getContext.bind(this);
        this.api.getStartupPreference = this.api.getStartupPreference.bind(this);
        this.api.setStartupPreference = this.api.setStartupPreference.bind(this);
    },

    api: {
        async load(id, layer = 0) {
            return await this.manager.load(id, layer);
        },

        register(id, definition) {
            this.manager.register(id, definition);
        },

        getSpaces() {
            return Array.from(this.manager.spaces.keys());
        },

        getLayers() {
            return new Map(this.manager.layers);
        },

        getActiveLayer() {
            return this.manager.activeLayer;
        },

        switchLayer(layerId) {
            this.manager.switchLayer(layerId);
        },

        unloadLayer(layerId) {
            this.manager.unloadLayer(layerId);
        },

        async createLayer(options = {}) {
            return await this.manager.createLayer(options);
        },

        async deleteLayer(layerId) {
            return await this.manager.deleteLayer(layerId);
        },

        getLayerInfo(layerId) {
            return this.manager.getLayerInfo(layerId);
        },

        // Enter another user's layer
        async enterUserLayer(publicKey, layerId = 0) {
            return await this.manager.enterUserLayer(publicKey, layerId);
        },

        // Return to the public Plaza
        async returnToPlaza() {
            return await this.manager.returnToPlaza();
        },

        // Get current context (plaza, personal, or visiting)
        getContext() {
            return this.manager.getContext();
        },

        // Get startup preference (plaza or layer0)
        async getStartupPreference() {
            const storage = this.grid.modules.get('core.storage');
            if (!storage) return 'layer0';

            const settings = await storage.api.readFile('settings.json');
            return settings?.startupLocation || 'layer0';
        },

        // Set startup preference
        async setStartupPreference(preference) {
            const storage = this.grid.modules.get('core.storage');
            if (!storage) return false;

            // Read existing settings
            let settings = await storage.api.readFile('settings.json') || {};
            settings.startupLocation = preference; // 'plaza' or 'layer0'

            await storage.api.saveFile('settings.json', settings);
            return true;
        }
    }
};
