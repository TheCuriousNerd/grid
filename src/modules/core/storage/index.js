import { StorageManager } from './StorageManager.js';

export default {
    async onLoad(grid) {
        this.grid = grid;
        console.log('core.storage loading...');

        this.manager = new StorageManager('grid');

        // Bind API
        this.api.set = this.api.set.bind(this);
        this.api.get = this.api.get.bind(this);
        this.api.remove = this.api.remove.bind(this);
        this.api.clear = this.api.clear.bind(this);
        this.api.saveFile = this.api.saveFile.bind(this);
        this.api.readFile = this.api.readFile.bind(this);
        // Backward-compatible aliases used by some modules.
        this.api.save = this.api.save.bind(this);
        this.api.load = this.api.load.bind(this);
        this.api.listFiles = this.api.listFiles.bind(this);
        this.api.getUserSettings = this.api.getUserSettings.bind(this);
        this.api.setUserSetting = this.api.setUserSetting.bind(this);
        this.api.getIdentity = this.api.getIdentity.bind(this);

        // Initialize user settings file (creates with defaults if missing)
        await this.manager.getUserSettings();
        console.log('core.storage: User settings initialized');
    },

    api: {
        set(key, value) {
            return this.manager.set(key, value);
        },

        get(key, defaultValue) {
            return this.manager.get(key, defaultValue);
        },

        remove(key) {
            this.manager.remove(key);
        },

        clear() {
            this.manager.clear();
        },

        async saveFile(filename, content) {
            return await this.manager.saveFile(filename, content);
        },

        async readFile(filename) {
            return await this.manager.readFile(filename);
        },

        // Backward-compatible aliases
        async save(filename, content) {
            return await this.manager.saveFile(filename, content);
        },

        async load(filename) {
            return await this.manager.readFile(filename);
        },

        async listFiles() {
            return await this.manager.listFiles();
        },

        // User settings with defaults
        async getUserSettings() {
            return await this.manager.getUserSettings();
        },

        async setUserSetting(key, value) {
            return await this.manager.setUserSetting(key, value);
        },

        getIdentity() {
            return {
                instanceId: this.manager.instanceId,
                profileId: this.manager.profileId,
                namespace: this.manager.namespace
            };
        }
    }
};
