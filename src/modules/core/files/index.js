// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { FileManager } from './FileManager.js';
import { FileEntity } from './entities/FileEntity.js';
import { DirectoryEntity } from './entities/DirectoryEntity.js';
import { MissingFilesWindow } from './MissingFilesWindow.js';
import {
    FILE_MEDIA_PLAYBACK_COMPONENT_ID,
    FileMediaPlaybackRuntime,
    createFileMediaPlaybackRuntimeDefinition
} from './FileMediaPlaybackRuntime.js';
import {
    applyModelOrientationToEntity,
    isGifType,
    isLoopableAnimationType,
    normalizeAnimationSpeed,
    resolveMimeType
} from './FileTypeSupport.js';

const FILE_VISUAL_METHODS = [
    'supportsAnimationLoop',
    'animationLoops',
    'supportsAutoplay',
    'autoplayEnabled',
    '_setAutoplayState',
    '_cancelAutoplayAttempt',
    'applyAutoplay',
    'retryAutoplayAfterTransfer',
    'failAutoplayAfterTransfer',
    '_attemptAutoplay',
    '_ensureMedia',
    '_createMedia',
    '_disposeMediaResources',
    '_disposeMedia',
    'togglePlayback',
    'seekToFraction',
    'registerMediaPlaybackReplication',
    'unregisterMediaPlaybackReplication',
    'mediaPlaybackRuntime',
    'playbackRate',
    'applyPlaybackRate',
    'animationSpeed',
    'applyAnimationLoop',
    'supportsBezel',
    'bezelVisible',
    'applyBezelVisibility',
    '_buildMediaControls',
    'refreshMediaControls',
    'globalPlaybackVolume',
    'setGlobalPlaybackVolume',
    'applyVolume',
    '_ensureMissingFileGroups',
    'createMissingFileGroup',
    'applyMissingFileState',
    '_disposeMissingFileGroup',
    'updateVisualState',
    'applyStoredAppearance',
    '_setMeshOpacity',
    '_setMeshGrayscale',
    '_showOwnerIndicator',
    '_removeOwnerIndicator',
    '_showProgressRing',
    '_removeProgressRing',
    'setTransferProgress',
    'onDestroy',
    'onHoverEnd',
    '_reloadImagePreview',
    '_loadImagePreview',
    '_imagePreviewCurrent',
    '_createAnimatedWorldTexture',
    '_mountAnimatedImageSource',
    '_sharedFilePresentationElapsed',
    '_updateAnimatedImageTexture',
    '_decodeAnimatedImageFrame',
    '_disposeImagePreview',
    'applyImagePreviewLimit'
];

const MODEL_PREVIEW_METHODS = [
    '_load3DModelPreview',
    '_parseModelBlob',
    '_meshFromGeometry',
    '_disposeModelObject',
    '_setModelPreviewStatus',
    '_dispose3DModelPreview',
    'applyModelPreviewLimit',
    'applyModelVisibility'
];

// File entities intentionally survive a core.files reload. Refresh the visual
// behavior surface so already-spawned images, videos, and GIFs do not keep the
// previous module definition's loop, speed, or bezel behavior.
export function refreshFileVisualBehavior(entity) {
    if (entity?.type !== 'core:file') return false;
    for (const method of FILE_VISUAL_METHODS) {
        entity[method] = FileEntity.prototype[method];
    }
    const surface = entity.imagePlane || entity.screenMesh;
    if (surface?.material) surface.material.forceSinglePass = true;
    if (isLoopableAnimationType(entity.data?.mimeType, entity.data?.name)
        && entity.data.loopAnimation === undefined) {
        entity.data.loopAnimation = false;
    }
    if (entity.supportsAutoplay() && entity.data.autoplay === undefined) {
        entity.data.autoplay = false;
    }
    if (isGifType(entity.data?.mimeType, entity.data?.name)) {
        entity.data.animationSpeed = normalizeAnimationSpeed(entity.data.animationSpeed);
    }
    if (entity.supportsBezel() && entity.data.showBezel === undefined) {
        entity.data.showBezel = false;
    }
    return true;
}

export function refreshModelPreviewBehavior(entity) {
    if (entity?.type !== 'core:file') return false;
    for (const method of MODEL_PREVIEW_METHODS) {
        entity[method] = FileEntity.prototype[method];
    }
    // Pre-feature FileEntity instances survive core.files reload and retain
    // the old placeholder children, but the solid inner mesh was previously
    // only a constructor-local variable. Recover it so status recoloring is
    // complete without rebuilding or disrupting the live object.
    if (!entity.modelPreviewInner && entity.placeholderGroup?.children) {
        entity.modelPreviewInner = entity.placeholderGroup.children.find((child) =>
            child?.userData?.gridModelPreviewPart === 'inner')
            || entity.placeholderGroup.children.find((child) =>
                child !== entity.modelPreview && child?.isMesh)
            || null;
    }
    return true;
}

// Retain the existing export for callers/tests written against the first GIF
// hot-reload implementation.
export const refreshAnimationLoopBehavior = refreshFileVisualBehavior;

export function applyMediaSpawnOrientation(data, type, {
    spawnFlat = false,
    viewMode = 'spatial',
    getRotation = null
} = {}) {
    if (type !== 'core:file' || data?.rotation !== undefined) return data;
    const mimeType = resolveMimeType(data?.mimeType, data?.name);
    // Only new Flatland image placement authors this grid-aligned transform.
    // Explicit rotations (restores, copies and deliberate edits) remain intact.
    if (viewMode === 'flatland' && mimeType.startsWith('image/')) {
        return { ...data, rotation: { x: -Math.PI / 2, y: 0, z: 0 } };
    }
    if (!spawnFlat || typeof getRotation !== 'function') return data;
    if (!mimeType.startsWith('image/') && mimeType !== 'application/pdf') return data;
    return {
        ...data,
        rotation: getRotation(data.position, { flat: true })
    };
}

export default {
    async onLoad(grid, ctx) {
        this.grid = grid;
        console.log('core.files loading...');
        const entities = grid.modules.get('core.entities');

        const userSettings = await grid.modules.get('core.storage')?.api?.getUserSettings?.() || {};
        this.spawnImagesAndPdfsFlat = userSettings.spawnImagesAndPdfsFlat === true;
        grid.modules.on('settings:changed', ({ key, value }) => {
            if (key === 'bobImportedFiles' && this.manager) this.manager.bobImportedFiles = value !== false;
            if (key === 'spawnImagesAndPdfsFlat') {
                this.spawnImagesAndPdfsFlat = value === true;
            }
        });
        grid.hooks?.register?.('entity:spawn', (data, type) =>
            applyMediaSpawnOrientation(data, type, {
                spawnFlat: this.spawnImagesAndPdfsFlat,
                viewMode: this.grid.modules.get('core.scene')?.api?.getViewMode?.(),
                // Resolve core.entities live so its hot reload cannot leave
                // this hook calling a stale module instance.
                getRotation: (position, options) => this.grid.modules
                    .get('core.entities')?.api?.getSpawnFacingRotation?.(position, options)
            }));

        this.manager = new FileManager(grid);
        this.manager.bobImportedFiles = userSettings.bobImportedFiles !== false;
        this.mediaPlaybackRegistrations = new Map();
        this.mediaPlaybackDefinition = createFileMediaPlaybackRuntimeDefinition();
        // Hot reload: memory-only bytes (session files, module-chip docs)
        // must survive the manager swap or their entities go dead.
        const previous = ctx?.previousState;
        this._missingFinderAutoOpened = previous?.missingFinderAutoOpened === true;
        this._missingFinderCheckInFlight = false;
        if (previous) {
            if (previous.files) this.manager.files = previous.files;
            if (previous.assetReferences instanceof Map) {
                this.manager.assetReferences = previous.assetReferences;
            }
            if (previous.blobsByHash) this.manager.blobsByHash = previous.blobsByHash;
            if (previous.metrics) this.manager.metrics = previous.metrics;
            if (previous.policy) this.manager.policy = previous.policy;
            // Folder imports in flight finish on the manager that began them;
            // sharing the set keeps their bytes safe from this one's cleanup.
            if (previous.directoryStores instanceof Set) {
                this.manager._directoryStores = previous.directoryStores;
            }
            if (previous.localIngests instanceof Map) {
                // Keep the exact records: they own the active AbortController,
                // raw storage/directory Promise, progress state, and rollback
                // generations. The replacement manager only reattaches UI and
                // commit handlers; it must not restart the bytes operation.
                this.manager.localIngests = previous.localIngests;
                for (const ingest of this.manager.localIngests.values()) {
                    if (!['queued', 'preparing'].includes(ingest?.state)) continue;
                    ingest.state = 'queued';
                    ingest.progressListener = null;
                    ingest.updatedAt = Date.now();
                }
            }
            if (previous.pendingDirectorySpawns instanceof Map) {
                this.manager.pendingDirectorySpawns = previous.pendingDirectorySpawns;
            }
            for (const queued of previous.autoDownloadQueue || []) {
                if (!queued?.fileId) continue;
                this.manager.autoDownloadQueue.set(queued.fileId, {
                    ...queued,
                    state: 'queued',
                    updatedAt: Date.now()
                });
            }
            // A download waiting for its provider to come online must outlive
            // a core.files reload, or reloading silently strands it.
            for (const wait of previous.providerWaits || []) {
                if (!wait?.hash) continue;
                this.manager._providerWaits.set(wait.hash, { ...wait });
            }
        }
        // An accepted visitor spawn may land in an owned layer that is only a
        // persisted snapshot. That cold path intentionally creates no entity,
        // so FileEntity's normal auto-download hook cannot run. Assume durable
        // owner custody directly from the sanitized manifest while the uploader
        // is still connected; FileManager keeps it at background priority. The
        // listener must exist before manager.init() yields during a hot reload,
        // so buffer accepted manifests until transfer handlers are ready.
        const pendingVisitorFileSpawns = [];
        let visitorFileCustodyReady = false;
        const assumeVisitorFileCustody = ({ entity, layerId } = {}) => {
            if (entity?.type !== 'core:file' || !entity.id || !entity.data) return;
            const ownerPublicKey = this.grid.modules.get('core.users')?.api
                ?.getCurrentUser?.()?.publicKey || null;
            if (!ownerPublicKey || !Number.isSafeInteger(layerId) || layerId < 0) return;
            const accepted = { entity, layerId, ownerPublicKey };
            if (!visitorFileCustodyReady) {
                pendingVisitorFileSpawns.push(accepted);
                return;
            }
            const manager = this.manager;
            void manager?.maybeAutoDownloadManifest?.(
                { ...entity.data, id: entity.id },
                { type: 'personal', ownerPublicKey, layerId },
                { requiredCustody: true }
            );
        };
        grid.modules.on('space:visitor-spawn-accepted', assumeVisitorFileCustody);

        await this.manager.init();
        this.missingFilesWindow = new MissingFilesWindow(grid);
        this.missingFilesWindow.init();
        visitorFileCustodyReady = true;
        for (const accepted of pendingVisitorFileSpawns.splice(0)) {
            assumeVisitorFileCustody(accepted);
        }

        // Autoplay gets exactly one retry when a remote video's bytes become
        // available. Keep this manager-owned so live FileEntity instances can
        // survive a core.files reload and adopt the replacement behavior/API.
        this._autoplayTransferComplete = (snapshot = {}) => {
            this.grid.modules.emit('files:transfer-complete', { hash: snapshot.hash });
            const fileIds = new Set(snapshot.fileIds || []);
            if (snapshot.fileId) fileIds.add(snapshot.fileId);
            for (const fileId of fileIds) {
                // core.entities may hot-swap while this manager stays live.
                // Resolve it at delivery time so a transfer never retries an
                // entity owned by the unloaded registry instance.
                const entity = this.grid.modules.get('core.entities')?.api?.get?.(fileId);
                if (!refreshFileVisualBehavior(entity)) continue;
                this.mediaPlaybackRegistrations.get(String(fileId))
                    ?.runtime?.retryPending?.();
                entity.retryAutoplayAfterTransfer();
            }
        };
        this.manager.on('transfer-complete', this._autoplayTransferComplete);
        this._autoplayTransferTerminal = (snapshot = {}) => {
            const fileIds = new Set(snapshot.fileIds || []);
            if (snapshot.fileId) fileIds.add(snapshot.fileId);
            for (const fileId of fileIds) {
                const entity = this.grid.modules.get('core.entities')?.api?.get?.(fileId);
                if (!refreshFileVisualBehavior(entity)) continue;
                entity.failAutoplayAfterTransfer(snapshot);
            }
        };
        this._autoplayTerminalEvents = [
            'transfer-failed',
            'transfer-blocked',
            'transfer-unavailable',
            'transfer-cancelled'
        ];
        for (const event of this._autoplayTerminalEvents) {
            this.manager.on(event, this._autoplayTransferTerminal);
        }
        for (const transfer of previous?.resumeTransfers || []) {
            void this.manager.requestTransfer(
                transfer.fileId,
                transfer.provider,
                {
                    automatic: transfer.automatic === true,
                    requiredCustody: transfer.requiredCustody === true
                });
        }

        // File entities intentionally survive a core.files hot reload. Apply
        // the current axis policy to those stale instances now and whenever
        // a synchronized property patch changes their metadata.
        this._orientationChanged = ({ entity, reason } = {}) => {
            if (entity?.type !== 'core:file') return;
            applyModelOrientationToEntity(entity);
            if (['pending-layer-membership', 'layer-membership', 'implementation-replaced']
                .includes(reason) && !entity.isUnavailableType) {
                this._registerMediaPlaybackEntity(entity, { force: true });
            }
        };
        grid.modules.on('entity:changed', this._orientationChanged);
        // Expanded directory children are transient and never receive a layer
        // membership event. Register them after EntityRegistry has inserted
        // them so core.components can resolve their tracked root directory and
        // stable childId ancestry immediately.
        grid.modules.on('entity:spawned', ({ entity } = {}) => {
            if (entity?.type === 'core:file') this._registerMediaPlaybackEntity(entity);
        });
        for (const entity of entities?.api?.getAll?.() || []) {
            if (entity?.type === 'core:file') {
                applyModelOrientationToEntity(entity);
                refreshFileVisualBehavior(entity);
                refreshModelPreviewBehavior(entity);
                entity._ensureMissingFileGroups();
                // The missing group is new on pre-feature live entities, so
                // reapply opacity, grayscale, owner/progress chrome, and
                // visibility together rather than only toggling the groups.
                entity.updateVisualState(entity.data?.state || 'remote');
                entity.refreshMediaControls();
                if (!entity._previewLoading) entity.applyAnimationLoop();
                entity.applyBezelVisibility();
                this._registerMediaPlaybackEntity(entity);
            }
        }
        grid.modules.on('module:loaded', ({ id }) => {
            if (id !== 'core.components') return;
            for (const entity of this.grid.modules.get('core.entities')?.api?.getAll?.() || []) {
                if (entity?.type === 'core:file') {
                    this._registerMediaPlaybackEntity(entity, { force: true });
                }
            }
        });
        // core.components owns every external replication handle. Drop our
        // mirror before it unloads so a Play press during a disable/reload
        // cannot call a destroyed runtime; module:loaded above re-registers
        // live files and restores their carried replication state.
        grid.modules.on('module:before-unload', ({ id }) => {
            if (id !== 'core.components') return;
            for (const registration of this.mediaPlaybackRegistrations?.values?.() || []) {
                registration.handle?.dispose?.();
            }
            this.mediaPlaybackRegistrations?.clear?.();
        });

        // Bind API methods
        this.api.shouldBobImportedFiles = this.api.shouldBobImportedFiles.bind(this);
        this.api.spawnFileEntity = this.api.spawnFileEntity.bind(this);
        this.api.storeFile = this.api.storeFile.bind(this);
        this.api.storeDirectory = this.api.storeDirectory.bind(this);
        this.api.listAssetReferences = this.api.listAssetReferences.bind(this);
        this.api.spawnDirectoryEntity = this.api.spawnDirectoryEntity.bind(this);
        this.api.getFileBlob = this.api.getFileBlob.bind(this);
        this.api.ensureBlob = this.api.ensureBlob.bind(this);
        this.api.openLocalFile = this.api.openLocalFile.bind(this);
        this.api.getFileInfo = this.api.getFileInfo.bind(this);
        this.api.registerAssetReference = this.api.registerAssetReference.bind(this);
        this.api.unregisterAssetReference = this.api.unregisterAssetReference.bind(this);
        this.api.hasBlobFor = this.api.hasBlobFor.bind(this);
        this.api.getLocalStorageStatus = this.api.getLocalStorageStatus.bind(this);
        this.api.prepareManifestForCurrentSpace =
            this.api.prepareManifestForCurrentSpace.bind(this);
        this.api.getBlobUrl = this.api.getBlobUrl.bind(this);
        this.api.removeFile = this.api.removeFile.bind(this);
        this.api.renameFile = this.api.renameFile.bind(this);
        this.api.requestTransfer = this.api.requestTransfer.bind(this);
        this.api.requestAvatarTransfer = this.api.requestAvatarTransfer.bind(this);
        this.api.pauseTransfer = this.api.pauseTransfer.bind(this);
        this.api.resumeTransfer = this.api.resumeTransfer.bind(this);
        this.api.cancelTransfer = this.api.cancelTransfer.bind(this);
        this.api.maybeAutoDownload = this.api.maybeAutoDownload.bind(this);
        this.api.getTransferSnapshot = this.api.getTransferSnapshot.bind(this);
        this.api.getAuthoritativeFileSize = this.api.getAuthoritativeFileSize.bind(this);
        this.api.getDataUsageSnapshot = this.api.getDataUsageSnapshot.bind(this);
        this.api.listCurrentSpaceFiles = this.api.listCurrentSpaceFiles.bind(this);
        this.api.listLocalStorageFiles = this.api.listLocalStorageFiles.bind(this);
        this.api.listMissingFiles = this.api.listMissingFiles.bind(this);
        this.api.inspectFileUsage = this.api.inspectFileUsage.bind(this);
        this.api.inspectFileDeletion = this.api.inspectFileDeletion.bind(this);
        this.api.confirmFileDeletion = this.api.confirmFileDeletion.bind(this);
        this.api.deleteLocalFiles = this.api.deleteLocalFiles.bind(this);
        this.api.restoreMissingFiles = this.api.restoreMissingFiles.bind(this);
        this.api.searchMissingFilesOnDesktop = this.api.searchMissingFilesOnDesktop.bind(this);
        this.api.searchMissingFilesAtKnownLocations =
            this.api.searchMissingFilesAtKnownLocations.bind(this);
        this.api.openMissingFileFinder = this.api.openMissingFileFinder.bind(this);
        this.api.clearOldRemoteData = this.api.clearOldRemoteData.bind(this);
        this.api.getDownloadCachePolicy = this.api.getDownloadCachePolicy.bind(this);
        this.api.getModelPreviewLimitBytes = this.api.getModelPreviewLimitBytes.bind(this);
        this.api.getPreviewLimits = this.api.getPreviewLimits.bind(this);
        this.api.setDownloadCachePolicy = this.api.setDownloadCachePolicy.bind(this);
        this.api.applyAnimationLoop = this.api.applyAnimationLoop.bind(this);
        this.api.applyAutoplay = this.api.applyAutoplay.bind(this);
        this.api.applyAnimationSpeed = this.api.applyAnimationSpeed.bind(this);
        this.api.applyPlaybackRate = this.api.applyPlaybackRate.bind(this);
        this.api.applyBezelVisibility = this.api.applyBezelVisibility.bind(this);
        this.api.registerMediaPlaybackEntity =
            this.api.registerMediaPlaybackEntity.bind(this);
        this.api.unregisterMediaPlaybackEntity =
            this.api.unregisterMediaPlaybackEntity.bind(this);
        this.api.getMediaPlaybackRuntime =
            this.api.getMediaPlaybackRuntime.bind(this);
        this.api.on = this.api.on.bind(this);
        this.api.off = this.api.off.bind(this);

        // Register only after the manager, carried blobs and bound API are
        // ready. Type replacement immediately constructs existing file entities,
        // whose previews can ask for bytes before onLoad returns.
        entities?.api?.registerType?.('core:file', FileEntity, {
            owner: grid.moduleId,
            replace: true,
            flatlandPresentation: 'camera-facing'
        });
        entities?.api?.registerType?.('core:directory', DirectoryEntity, {
            owner: grid.moduleId,
            replace: true,
            flatlandPresentation: 'upright'
        });
    },

    onSpaceEnter() {
        if (this._missingFinderAutoOpened || this._missingFinderCheckInFlight) return;
        const manager = this.manager;
        const finder = this.missingFilesWindow;
        if (!manager || !finder) return;
        this._missingFinderCheckInFlight = true;
        void finder.openIfMissing(() => manager.listMissingFiles({ verifyReferences: false }))
            .then((windowHandle) => {
                if (this.manager !== manager || this.missingFilesWindow !== finder) return;
                if (windowHandle) this._missingFinderAutoOpened = true;
            })
            .catch((error) => {
                if (this.manager === manager && this.missingFilesWindow === finder) {
                    console.warn('[Files] Could not check whether the missing-file finder is needed:',
                        error?.message || String(error));
                }
            })
            .finally(() => {
                if (this.manager === manager && this.missingFilesWindow === finder) {
                    this._missingFinderCheckInFlight = false;
                }
            });
    },

    onUnload(grid, { reloading } = {}) {
        // Capture before destroy (which leaves the maps intact).
        const state = reloading && this.manager
            ? {
                files: this.manager.files,
                assetReferences: this.manager.assetReferences,
                blobsByHash: this.manager.blobsByHash,
                metrics: this.manager.metrics,
                policy: this.manager.policy,
                localIngests: this.manager.localIngests,
                directoryStores: this.manager._directoryStores,
                pendingDirectorySpawns: this.manager.pendingDirectorySpawns,
                autoDownloadQueue: [...this.manager.autoDownloadQueue.values()]
                    .map((queued) => ({ ...queued })),
                providerWaits: [...this.manager._providerWaits.values()]
                    .map((wait) => ({ ...wait })),
                missingFinderAutoOpened: this._missingFinderAutoOpened === true,
                // `starting` records live only in transfersByHash: the request
                // reserved its hash and is still awaiting storage or admission.
                // They resume like any other in-flight transfer.
                resumeTransfers: [
                    ...this.manager.transfers.values(),
                    ...[...this.manager.transfersByHash.values()]
                        .filter((transfer) => transfer.state === 'starting')
                ]
                    .filter((transfer) => !transfer.avatar && ['starting', 'queued', 'downloading', 'verifying']
                        .includes(transfer.state))
                    .map((transfer) => ({
                        fileId: transfer.fileId,
                        provider: transfer.recordedProvider || transfer.provider,
                        automatic: transfer.automatic === true,
                        requiredCustody: transfer.requiredCustody === true
                    }))
            }
            : null;
        this.missingFilesWindow?.destroy?.();
        this.missingFilesWindow = null;
        if (this._autoplayTransferComplete) {
            this.manager?.off?.('transfer-complete', this._autoplayTransferComplete);
        }
        this._autoplayTransferComplete = null;
        if (this._autoplayTransferTerminal) {
            for (const event of this._autoplayTerminalEvents || []) {
                this.manager?.off?.(event, this._autoplayTransferTerminal);
            }
        }
        this._autoplayTransferTerminal = null;
        this._autoplayTerminalEvents = null;
        for (const registration of this.mediaPlaybackRegistrations?.values?.() || []) {
            registration.handle?.dispose?.();
        }
        this.mediaPlaybackRegistrations?.clear?.();
        this.mediaPlaybackRegistrations = null;
        this.mediaPlaybackDefinition = null;
        this.manager?.destroy?.({ reloading });
        this.manager = null;
        this._orientationChanged = null;
        this._missingFinderAutoOpened = false;
        this._missingFinderCheckInFlight = false;
        this.spawnImagesAndPdfsFlat = false;
        if (state) return state;
    },

    _registerMediaPlaybackEntity(entity, { force = false } = {}) {
        if (!entity?.id || entity.type !== 'core:file'
            || (entity.isMediaFile?.() !== true
                && entity.supportsSynchronizedVisualPresentation?.() !== true)) return false;
        const key = String(entity.id);
        const existing = this.mediaPlaybackRegistrations?.get(key);
        if (existing && !force) {
            existing.runtime?.syncAuthoredSettings?.({ publish: false });
            return true;
        }
        existing?.handle?.dispose?.();
        this.mediaPlaybackRegistrations?.delete(key);
        const components = this.grid.modules.get('core.components');
        const handle = components?.api?.registerCoreEntityRuntime?.({
            owner: 'core.files',
            object: entity,
            componentId: FILE_MEDIA_PLAYBACK_COMPONENT_ID,
            definition: this.mediaPlaybackDefinition,
            createRuntime: (context) => new FileMediaPlaybackRuntime(context, entity)
        });
        if (!handle) return false;
        this.mediaPlaybackRegistrations.set(key, {
            entity,
            handle,
            runtime: handle.runtime
        });
        if (entity._media?.el) handle.runtime.bindElement(entity._media.el);
        return true;
    },

    api: {
        registerMediaPlaybackEntity(entity, options = {}) {
            return this._registerMediaPlaybackEntity(entity, options);
        },

        unregisterMediaPlaybackEntity(fileId) {
            const key = String(fileId || '');
            const registration = this.mediaPlaybackRegistrations?.get(key);
            if (!registration) return false;
            this.mediaPlaybackRegistrations.delete(key);
            registration.handle?.dispose?.();
            return true;
        },

        getMediaPlaybackRuntime(fileId) {
            return this.mediaPlaybackRegistrations?.get(String(fileId || ''))?.runtime || null;
        },

        // Spawn a file entity from a File object
        shouldBobImportedFiles() {
            return this.manager?.bobImportedFiles !== false;
        },

        async spawnFileEntity(file, position, options = {}) {
            const safeOptions = options && typeof options === 'object' ? options : {};
            return await this.manager.spawnFileEntity(file, position, safeOptions);
        },

        async storeFile(file, options = {}) {
            const safeOptions = options && typeof options === 'object' ? options : {};
            return await this.manager.storeFile(file, safeOptions);
        },

        // Store an OS directory's contents without a world entity. `commit`
        // receives { name, children } and records them; return false to refuse.
        async storeDirectory(entry, commit) {
            return await this.manager.storeDirectory(entry, commit);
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

        async openLocalFile(meta) {
            return await this.manager.openLocalFile(meta);
        },

        // Get file metadata
        getFileInfo(fileId) {
            return this.manager.getFileInfo(fileId);
        },

        registerAssetReference(referenceId, manifest) {
            return this.manager.registerAssetReference(referenceId, manifest);
        },

        // Explicit module registrations only; this is not an enumeration of
        // the machine-wide blob store or private native file references.
        listAssetReferences() {
            return [...(this.manager?.assetReferences?.values?.() || [])].map(asset => ({
                hash: asset.hash, name: asset.name, mimeType: asset.mimeType, size: asset.size,
                ...(asset.owner ? { owner: asset.owner } : {}),
                ...(asset.shareCapability ? { shareCapability: JSON.parse(JSON.stringify(asset.shareCapability)) } : {})
            }));
        },

        unregisterAssetReference(referenceId) {
            return this.manager.unregisterAssetReference(referenceId);
        },

        // Whether the bytes for a content hash are held locally (memory or disk)
        async hasBlobFor(hash) {
            return await this.manager.hasBlobFor(hash);
        },

        async getLocalStorageStatus(hash) {
            return await this.manager.getLocalStorageStatus(hash);
        },

        async prepareManifestForCurrentSpace(manifest) {
            return await this.manager.prepareManifestForCurrentSpace(manifest);
        },

        getBlobUrl(hash, options = {}) {
            return this.manager.getBlobUrl(hash, options);
        },

        // Remove file from tracking
        removeFile(fileId) {
            // Entity-type retirement can finish after onUnload released the
            // manager, before the replacement finishes loading preferences.
            this.manager?.removeFile(fileId);
        },

        // Rename a tracked file
        renameFile(fileId, name) {
            this.manager.renameFile(fileId, name);
        },

        // Request file transfer from peer
        async requestAvatarTransfer(publicKey, selection) {
            return this.manager.requestAvatarTransfer(publicKey, selection);
        },

        async requestTransfer(fileId, fromPeerId, options = {}) {
            return await this.manager.requestTransfer(fileId, fromPeerId, options);
        },

        async pauseTransfer(fileId) {
            return await this.manager.pauseTransfer(fileId);
        },

        async resumeTransfer(fileId) {
            return await this.manager.resumeTransfer(fileId);
        },

        async cancelTransfer(fileId) {
            return await this.manager.cancelTransfer(fileId);
        },

        async maybeAutoDownload(fileId) {
            return await this.manager.maybeAutoDownload(fileId);
        },

        getTransferSnapshot(fileId, manifest = null) {
            return this.manager.getTransferSnapshot(fileId, manifest);
        },

        async getAuthoritativeFileSize(fileId, meta = null) {
            return await this.manager.getAuthoritativeFileSize(fileId, meta);
        },

        async getDataUsageSnapshot() {
            return await this.manager.getDataUsageSnapshot();
        },

        async listCurrentSpaceFiles() {
            return await this.manager.listCurrentSpaceFiles();
        },

        async listLocalStorageFiles() {
            return await this.manager.listLocalStorageFiles();
        },

        async listMissingFiles(options = {}) {
            return await this.manager.listMissingFiles(options);
        },

        async inspectFileUsage(hash) {
            return await this.manager.inspectFileUsage(hash);
        },

        async inspectFileDeletion(files) {
            return await this.manager.inspectFileDeletion(files);
        },

        async confirmFileDeletion(files, options = {}) {
            return await this.manager.confirmFileDeletion(files, options);
        },

        async deleteLocalFiles(files, options = {}) {
            return await this.manager.deleteLocalFiles(files, options);
        },

        async restoreMissingFiles(files, options = {}) {
            return await this.manager.restoreMissingFiles(files, options);
        },

        async searchMissingFilesOnDesktop(targets, options = {}) {
            return await this.manager.searchMissingFilesOnDesktop(targets, options);
        },

        async searchMissingFilesAtKnownLocations(targets, options = {}) {
            return await this.manager.searchMissingFilesAtKnownLocations(targets, options);
        },

        openMissingFileFinder() {
            return this.missingFilesWindow?.open?.() || null;
        },

        async clearOldRemoteData(options = {}) {
            return await this.manager.clearOldRemoteData(options);
        },

        getDownloadCachePolicy() {
            return this.manager.getDownloadCachePolicy();
        },

        getModelPreviewLimitBytes() {
            return this.manager.getModelPreviewLimitBytes();
        },

        getPreviewLimits() {
            return this.manager.getPreviewLimits();
        },

        async setDownloadCachePolicy(policy, options = {}) {
            return await this.manager.setDownloadCachePolicy(policy, options);
        },

        // Apply with the current module definition even when the entity itself
        // survived a core.files hot reload with an older prototype.
        applyAnimationLoop(fileId) {
            const entity = this.grid.modules.get('core.entities')?.api?.get?.(fileId);
            if (!refreshFileVisualBehavior(entity)) return false;
            entity.applyAnimationLoop();
            return true;
        },

        applyAutoplay(fileId) {
            const entity = this.grid.modules.get('core.entities')?.api?.get?.(fileId);
            if (!refreshFileVisualBehavior(entity)) return false;
            return entity.applyAutoplay();
        },

        // Anchor the replicated phase at its old speed before adopting the new
        // multiplier, so dragging the slider changes slope rather than
        // multiplying the entire session age and jumping frames.
        applyAnimationSpeed(fileId) {
            const entity = this.grid.modules.get('core.entities')?.api?.get?.(fileId);
            if (!refreshFileVisualBehavior(entity)) return false;
            entity.data.animationSpeed = normalizeAnimationSpeed(entity.data.animationSpeed);
            this.mediaPlaybackRegistrations?.get(String(fileId))
                ?.runtime?.syncVisualSettings?.();
            return true;
        },

        applyPlaybackRate(fileId) {
            const entity = this.grid.modules.get('core.entities')?.api?.get?.(fileId);
            if (!refreshFileVisualBehavior(entity) || !entity.isMediaFile?.()) return false;
            entity.applyPlaybackRate();
            return true;
        },

        applyBezelVisibility(fileId) {
            const entity = this.grid.modules.get('core.entities')?.api?.get?.(fileId);
            if (!refreshFileVisualBehavior(entity)) return false;
            entity.applyBezelVisibility();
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
