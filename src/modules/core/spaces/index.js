import { SpaceManager } from './SpaceManager.js';
import { HomeSpace } from './default/home.js';
import { VoidSpace } from './default/void.js';

export default {
    async onLoad(grid) {
        this.grid = grid;
        console.log('core.spaces loading...');

        this.manager = new SpaceManager(grid);

        // Register default spaces
        this.manager.register('home', HomeSpace);
        this.manager.register('void', VoidSpace);

        // Bind API
        this.api.load = this.api.load.bind(this);
        this.api.register = this.api.register.bind(this);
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
        }
    }
};
