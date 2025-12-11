import { SpaceManager } from './SpaceManager.js';
import { HomeSpace } from './default/home.js';

export default {
    async onLoad(grid) {
        this.grid = grid;
        console.log('core.spaces loading...');

        this.manager = new SpaceManager(grid);

        // Register default spaces
        this.manager.register('home', HomeSpace);

        // Bind API
        this.api.load = this.api.load.bind(this);
        this.api.register = this.api.register.bind(this);
    },

    api: {
        async load(id) {
            return await this.manager.load(id);
        },

        register(id, definition) {
            this.manager.register(id, definition);
        }
    }
};
