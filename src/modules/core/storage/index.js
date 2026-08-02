import { StorageManager } from './StorageManager.js';

export default {
    async onLoad(grid) {
        this.grid = grid;
        console.log('core.storage loading...');

        this.manager = new StorageManager(
            'grid',
            grid.profileManager?.getSession?.(),
            grid.profileManager
        );

        if (this.manager.legacyFiles) {
            const migrated = await this.manager.completeLegacyFileMigration();
            if (!migrated) {
                console.warn('core.storage: Legacy profile documents remain available for retry');
            }
        }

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
        this.api.storeBlob = this.api.storeBlob.bind(this);
        this.api.saveBlob = this.api.saveBlob.bind(this);
        this.api.canReferenceLocalFile = this.api.canReferenceLocalFile.bind(this);
        this.api.referenceBlob = this.api.referenceBlob.bind(this);
        this.api.releaseLocalFileReference = this.api.releaseLocalFileReference.bind(this);
        this.api.cancelLocalFileReference = this.api.cancelLocalFileReference.bind(this);
        this.api.canSearchMissingFiles = this.api.canSearchMissingFiles.bind(this);
        this.api.canSearchKnownFileLocations = this.api.canSearchKnownFileLocations.bind(this);
        this.api.startMissingFileSearch = this.api.startMissingFileSearch.bind(this);
        this.api.startKnownLocationMissingFileSearch =
            this.api.startKnownLocationMissingFileSearch.bind(this);
        this.api.getMissingFileSearch = this.api.getMissingFileSearch.bind(this);
        this.api.cancelMissingFileSearch = this.api.cancelMissingFileSearch.bind(this);
        this.api.loadBlob = this.api.loadBlob.bind(this);
        this.api.loadBlobRange = this.api.loadBlobRange.bind(this);
        this.api.hasBlob = this.api.hasBlob.bind(this);
        this.api.getBlobStatus = this.api.getBlobStatus.bind(this);
        this.api.revalidateBlobReference = this.api.revalidateBlobReference.bind(this);
        this.api.deleteBlob = this.api.deleteBlob.bind(this);
        this.api.getBlobUrl = this.api.getBlobUrl.bind(this);
        this.api.gcBlobs = this.api.gcBlobs.bind(this);
        this.api.getBlobStats = this.api.getBlobStats.bind(this);
        this.api.getBlobSize = this.api.getBlobSize.bind(this);
        this.api.cleanupBlobs = this.api.cleanupBlobs.bind(this);
        this.api.getPartial = this.api.getPartial.bind(this);
        this.api.savePartialChunk = this.api.savePartialChunk.bind(this);
        this.api.finalizePartial = this.api.finalizePartial.bind(this);
        this.api.deletePartial = this.api.deletePartial.bind(this);
        this.api.getUserSettings = this.api.getUserSettings.bind(this);
        this.api.readUserSettings = this.api.readUserSettings.bind(this);
        this.api.setUserSetting = this.api.setUserSetting.bind(this);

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

        // Content-addressed blob storage (shared file bytes)
        async storeBlob(blob, meta = {}, onProgress = null, signal = null) {
            return await this.manager.storeBlob(blob, meta, onProgress, signal);
        },

        async saveBlob(hash, blob, meta = {}, onProgress = null, signal = null) {
            return await this.manager.saveBlob(hash, blob, meta, onProgress, signal);
        },

        canReferenceLocalFile(file, meta = {}) {
            return this.manager.canReferenceLocalFile(file, meta);
        },

        async referenceBlob(file, meta = {}, onProgress = null, signal = null) {
            return await this.manager.referenceBlob(file, meta, onProgress, signal);
        },

        releaseLocalFileReference(file, meta = {}) {
            return this.manager.releaseLocalFileReference(file, meta);
        },

        cancelLocalFileReference(file, meta = {}) {
            return this.manager.cancelLocalFileReference(file, meta);
        },

        canSearchMissingFiles() {
            return this.manager.canSearchMissingFiles();
        },

        canSearchKnownFileLocations() {
            return this.manager.canSearchKnownFileLocations();
        },

        async startMissingFileSearch(targets) {
            return await this.manager.startMissingFileSearch(targets);
        },

        async startKnownLocationMissingFileSearch(targets) {
            return await this.manager.startKnownLocationMissingFileSearch(targets);
        },

        async getMissingFileSearch(jobId) {
            return await this.manager.getMissingFileSearch(jobId);
        },

        async cancelMissingFileSearch(jobId) {
            return await this.manager.cancelMissingFileSearch(jobId);
        },

        async loadBlob(hash) {
            return await this.manager.loadBlob(hash);
        },

        async loadBlobRange(hash, start, end) {
            return await this.manager.loadBlobRange(hash, start, end);
        },

        async hasBlob(hash) {
            return await this.manager.hasBlob(hash);
        },

        async getBlobStatus(hash, options = {}) {
            return await this.manager.getBlobStatus(hash, options);
        },

        async revalidateBlobReference(hash) {
            return await this.manager.revalidateBlobReference(hash);
        },

        async deleteBlob(hash) {
            return await this.manager.deleteBlob(hash);
        },

        getBlobUrl(hash, options = {}) {
            return this.manager.getBlobUrl(hash, options);
        },

        async gcBlobs(keepHashes, { rollback = [] } = {}) {
            return await this.manager.gcBlobs(keepHashes, { rollback });
        },

        async getBlobStats(options = {}) {
            return await this.manager.getBlobStats(options);
        },

        async getBlobSize(hash) {
            return await this.manager.getBlobSize(hash);
        },

        async cleanupBlobs(options = {}) {
            return await this.manager.cleanupBlobs(options);
        },

        async getPartial(hash) {
            return await this.manager.getPartial(hash);
        },

        async savePartialChunk(hash, seq, chunk, meta = {}, onProgress = null, signal = null) {
            return await this.manager.savePartialChunk(hash, seq, chunk, meta, onProgress, signal);
        },

        async finalizePartial(hash, meta = {}, signal = null) {
            return await this.manager.finalizePartial(hash, meta, signal);
        },

        async deletePartial(hash, session = undefined) {
            return await this.manager.deletePartial(hash, session);
        },

        // User settings with defaults
        async getUserSettings() {
            return await this.manager.getUserSettings();
        },

        // { settings, failed } — `failed` marks defaults standing in for a
        // read that did not land. Use this instead of getUserSettings when
        // the answer decides whether to write the file back.
        async readUserSettings() {
            return await this.manager.readUserSettings();
        },

        async setUserSetting(key, value) {
            return await this.manager.setUserSetting(key, value);
        }
    }
};
