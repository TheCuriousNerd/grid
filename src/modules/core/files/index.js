import { FileManager } from './FileManager.js';
import { FileEntity } from './entities/FileEntity.js';
import { DirectoryEntity } from './entities/DirectoryEntity.js';
import { applyModelOrientationToEntity, isLoopableAnimationType } from './FileTypeSupport.js';

const LOOP_METHODS = [
    'supportsAnimationLoop',
    'animationLoops',
    'applyAnimationLoop',
    '_reloadImagePreview',
    '_loadImagePreview',
    '_createAnimatedWorldTexture',
    '_mountAnimatedImageSource',
    '_updateAnimatedImageTexture',
    '_decodeAnimatedImageFrame',
    '_disposeImagePreview'
];

// File entities intentionally survive a core.files reload. Refresh the small
// method surface needed by the loop feature so already-spawned videos/GIFs do
// not keep the previous module definition's behavior.
export function refreshAnimationLoopBehavior(entity) {
    if (entity?.type !== 'core:file') return false;
    for (const method of LOOP_METHODS) {
        entity[method] = FileEntity.prototype[method];
    }
    if (isLoopableAnimationType(entity.data?.mimeType, entity.data?.name)
        && entity.data.loopAnimation === undefined) {
        entity.data.loopAnimation = false;
    }
    return true;
}

export default {
    async onLoad(grid, ctx) {
        this.grid = grid;
        console.log('core.files loading...');

        // This module owns the file entity types; registering them here
        // (not in the Engine) means a hot reload refreshes the classes.
        const entities = grid.modules.get('core.entities');
        entities?.api?.registerType?.('core:file', FileEntity, { owner: grid.moduleId, replace: true });
        entities?.api?.registerType?.('core:directory', DirectoryEntity, { owner: grid.moduleId, replace: true });

        this.manager = new FileManager(grid);
        // Hot reload: memory-only bytes (session files, module-chip docs)
        // must survive the manager swap or their entities go dead.
        const previous = ctx?.previousState;
        if (previous) {
            if (previous.files) this.manager.files = previous.files;
            if (previous.blobsByHash) this.manager.blobsByHash = previous.blobsByHash;
        }
        await this.manager.init();

        // File entities intentionally survive a core.files hot reload. Apply
        // the current axis policy to those stale instances now and whenever
        // a synchronized property patch changes their metadata.
        this._orientationChanged = ({ entity } = {}) => {
            if (entity?.type === 'core:file') applyModelOrientationToEntity(entity);
        };
        grid.modules.on('entity:changed', this._orientationChanged);
        for (const entity of entities?.api?.getAll?.() || []) {
            if (entity?.type === 'core:file') {
                applyModelOrientationToEntity(entity);
                refreshAnimationLoopBehavior(entity);
                if (!entity._previewLoading) entity.applyAnimationLoop();
            }
        }

        // Bind API methods
        this.api.spawnFileEntity = this.api.spawnFileEntity.bind(this);
        this.api.spawnDirectoryEntity = this.api.spawnDirectoryEntity.bind(this);
        this.api.getFileBlob = this.api.getFileBlob.bind(this);
        this.api.ensureBlob = this.api.ensureBlob.bind(this);
        this.api.getFileInfo = this.api.getFileInfo.bind(this);
        this.api.hasBlobFor = this.api.hasBlobFor.bind(this);
        this.api.removeFile = this.api.removeFile.bind(this);
        this.api.renameFile = this.api.renameFile.bind(this);
        this.api.requestTransfer = this.api.requestTransfer.bind(this);
        this.api.applyAnimationLoop = this.api.applyAnimationLoop.bind(this);
        this.api.on = this.api.on.bind(this);
        this.api.off = this.api.off.bind(this);
    },

    onUnload(grid, { reloading } = {}) {
        // Capture before destroy (which leaves the maps intact).
        const state = reloading && this.manager
            ? { files: this.manager.files, blobsByHash: this.manager.blobsByHash }
            : null;
        this.manager?.destroy?.();
        this.manager = null;
        this._orientationChanged = null;
        if (state) return state;
    },

    api: {
        // Spawn a file entity from a File object
        async spawnFileEntity(file, position) {
            return await this.manager.spawnFileEntity(file, position);
        },

        // Spawn a directory entity from a directory entry
        async spawnDirectoryEntity(entry, position) {
            return await this.manager.spawnDirectoryEntity(entry, position);
        },

        // Get the blob for a local file
        getFileBlob(fileId) {
            return this.manager.getFileBlob(fileId);
        },

        // Get the blob, restoring from the persistent store if needed
        async ensureBlob(fileId, meta = null) {
            return await this.manager.ensureBlob(fileId, meta);
        },

        // Get file metadata
        getFileInfo(fileId) {
            return this.manager.getFileInfo(fileId);
        },

        // Whether the bytes for a content hash are held locally (memory or disk)
        async hasBlobFor(hash) {
            return await this.manager.hasBlobFor(hash);
        },

        // Remove file from tracking
        removeFile(fileId) {
            this.manager.removeFile(fileId);
        },

        // Rename a tracked file
        renameFile(fileId, name) {
            this.manager.renameFile(fileId, name);
        },

        // Request file transfer from peer
        async requestTransfer(fileId, fromPeerId) {
            return await this.manager.requestTransfer(fileId, fromPeerId);
        },

        // Apply with the current module definition even when the entity itself
        // survived a core.files hot reload with an older prototype.
        applyAnimationLoop(fileId) {
            const entity = this.grid.modules.get('core.entities')?.api?.get?.(fileId);
            if (!refreshAnimationLoopBehavior(entity)) return false;
            entity.applyAnimationLoop();
            return true;
        },

        // Event listeners
        on(event, callback) {
            this.manager.on(event, callback);
        },

        off(event, callback) {
            this.manager.off(event, callback);
        }
    }
};
