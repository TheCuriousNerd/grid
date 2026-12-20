// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { CryptoManager } from './CryptoManager.js';

export default {
    async onLoad(grid) {
        this.grid = grid;
        console.log('core.crypto loading...');

        this.manager = new CryptoManager(grid);
        await this.manager.init();

        // Bind API methods
        this.api.getPublicKey = this.api.getPublicKey.bind(this);
        this.api.getPublicKeyJwk = this.api.getPublicKeyJwk.bind(this);
        this.api.getUserId = this.api.getUserId.bind(this);
        this.api.sign = this.api.sign.bind(this);
        this.api.verify = this.api.verify.bind(this);
        this.api.generateColorFromKey = this.api.generateColorFromKey.bind(this);
        this.api.generateKeyPair = this.api.generateKeyPair.bind(this);
    },

    api: {
        getPublicKey() {
            return this.manager.getPublicKey();
        },

        getPublicKeyJwk() {
            return this.manager.getPublicKeyJwk();
        },

        getUserId() {
            return this.manager.getUserId();
        },

        async sign(data) {
            return await this.manager.sign(data);
        },

        async verify(signedData) {
            return await this.manager.verify(signedData);
        },

        generateColorFromKey(publicKeyHex) {
            return this.manager.generateColorFromKey(publicKeyHex);
        },

        async generateKeyPair() {
            return await this.manager.generateKeyPair();
        }
    }
};
