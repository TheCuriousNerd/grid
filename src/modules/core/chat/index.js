import { ChatManager } from './ChatManager.js';

export default {
    async onLoad(grid) {
        this.grid = grid;
        console.log('core.chat loading...');

        this.manager = new ChatManager(grid);
        await this.manager.init();

        this.api.sendDirectMessage = this.api.sendDirectMessage.bind(this);
        this.api.getThread = this.api.getThread.bind(this);
        this.api.on = this.api.on.bind(this);
        this.api.off = this.api.off.bind(this);
    },

    onUnload() {
        if (this.manager) {
            this.manager.destroy();
        }
    },

    api: {
        async sendDirectMessage(targetPublicKeyOrId, text) {
            return await this.manager.sendDirectMessage(targetPublicKeyOrId, text);
        },

        getThread(publicKey) {
            return this.manager.getThread(publicKey);
        },

        on(event, callback) {
            this.manager.on(event, callback);
        },

        off(event, callback) {
            this.manager.off(event, callback);
        }
    }
};
