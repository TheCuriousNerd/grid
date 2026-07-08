import { AudioManager } from './AudioManager.js';

export default {
    async onLoad(grid) {
        this.grid = grid;
        console.log('core.audio loading...');

        this.manager = new AudioManager(grid);

        // We need to wait for scene to be ready/loaded if it's not already
        // But since load order is manual in Engine.js, we assume scene is loaded or we check in setup
        this.manager.setup();

        // Bind API
        this.api.playGlobal = this.api.playGlobal.bind(this);
        this.api.playSpatial = this.api.playSpatial.bind(this);
        this.api.getListener = this.api.getListener.bind(this);
    },

    api: {
        async playGlobal(url, volume, loop) {
            return await this.manager.playGlobal(url, volume, loop);
        },

        async playSpatial(url, position, volume, refDistance, loop) {
            return await this.manager.playSpatial(url, position, volume, refDistance, loop);
        },

        // The camera-attached AudioListener — entities that emit positional
        // audio (media files, etc.) build their THREE audio nodes off this.
        getListener() {
            return this.manager.listener;
        }
    }
};
