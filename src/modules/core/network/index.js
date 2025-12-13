import { NetworkManager } from './NetworkManager.js';

export default {
    async onLoad(grid) {
        this.grid = grid;
        console.log('core.network loading...');

        this.manager = new NetworkManager(grid);
        await this.manager.init();

        this.api.toggle = this.api.toggle.bind(this);
    },

    api: {
        toggle() {
            this.manager.toggle();
        }
    }
};
