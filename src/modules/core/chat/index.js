// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { DirectMessageManager } from './DirectMessageManager.js';

export default {
    async onLoad(grid) {
        this.grid = grid;
        console.log('core.chat loading...');

        this.manager = new DirectMessageManager(grid);
        await this.manager.init();

        // Explicitly expose this module as direct messaging (DM).
        this.api.sendDirectMessage = this.api.sendDirectMessage.bind(this);
        this.api.sendDM = this.api.sendDM.bind(this);
        this.api.getThread = this.api.getThread.bind(this);
        this.api.getDirectThread = this.api.getDirectThread.bind(this);
        this.api.listThreads = this.api.listThreads.bind(this);
        this.api.clearThread = this.api.clearThread.bind(this);
        this.api.getMode = this.api.getMode.bind(this);
        this.api.on = this.api.on.bind(this);
        this.api.off = this.api.off.bind(this);
    },

    async onUnload() {
        if (this.manager) {
            await this.manager.destroy();
        }
    },

    api: {
        async sendDirectMessage(targetPublicKeyOrId, text) {
            return await this.manager.sendDirectMessage(targetPublicKeyOrId, text);
        },

        async sendDM(targetPublicKeyOrId, text) {
            return await this.manager.sendDirectMessage(targetPublicKeyOrId, text);
        },

        getThread(publicKey) {
            return this.manager.getThread(publicKey);
        },

        getDirectThread(publicKey) {
            return this.manager.getThread(publicKey);
        },

        listThreads() {
            return this.manager.listThreads();
        },

        clearThread(publicKey) {
            return this.manager.clearThread(publicKey);
        },

        getMode() {
            return 'direct-messages';
        },

        on(event, callback) {
            this.manager.on(event, callback);
        },

        off(event, callback) {
            this.manager.off(event, callback);
        }
    }
};
