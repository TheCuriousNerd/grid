// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { privacy, visible } from '../users/Privacy.js';
import { getDefaultModelUpAxis, resolveMimeType, disableImportedChildBobbing } from './FileTypeSupport.js';
import { safeFileOpenContentType } from './FileOpenContentType.js';
import { PRESENTATION_EPOCH_FIELD } from '../entities/Entity.js';
import { planBatchPlacement } from '../entities/BatchPlacement.js';
import {
    findFileDropTarget,
    isGridInternalDrag,
    snapshotDroppedFiles
} from './ComputerFiles.js';
import { setGridIcon } from '../ui/icons/GridIcon.js';
import { normalizeAvatarModel } from '../../../../shared/avatar-model.js';
import { readAvatarLimits } from '../../../../shared/avatar-limits.js';
import { spaceRequiresIdentityDiscs } from '../presence/SpaceAvatarPolicy.js';
import { allowSpaceUserAction } from '../spaces/SpaceUserPolicy.js';

// Large enough to keep per-file chunk maps compact (a 1 TiB file is ~262k
// chunks) while keeping each in-flight allocation bounded. The transport is
// still JSON/base64 for compatibility; durable partial storage means a later
// binary transport can replace it without changing the UI/API contract.
const TRANSFER_CHUNK_BYTES = 4 * 1024 * 1024;
// This is an inactivity deadline, refreshed after every valid manifest/chunk.
// Five minutes keeps a 4 MiB pull viable on very slow links without allowing a
// silent peer to hold renderer/provider state forever.
const TRANSFER_TIMEOUT_MS = 5 * 60 * 1000;
const TRANSFER_PROGRESS_EVENT_MS = 100;
const COMPETING_PARTIAL_POLL_MS = 250;
// Match the provider's per-peer upload bound so a normal queue from one owner
// does not turn the third item into a busy/rate-limit failure.
const MAX_CONCURRENT_AUTO_DOWNLOADS = 2;
// Layers kept loaded while the user stands elsewhere still receive files a
// visitor drops into them, but that traffic yields to the layer being rendered.
// Two separate bounds, because the interesting case is not admission:
//   * how many background downloads may run while nothing else wants a slot;
//   * how many keep running once foreground work is actually waiting. A
//     download is classified by the layer its file is in, so walking out of a
//     layer reclassifies transfers that are already holding slots — enforcing
//     this only at admission would leave the new layer waiting behind them.
// The second bound is the real reservation and is allowed to reach zero. The
// first is clamped so a single-slot configuration still syncs background layers
// while idle rather than never syncing them at all.
const MAX_BACKGROUND_DOWNLOADS_UNDER_DEMAND = MAX_CONCURRENT_AUTO_DOWNLOADS - 1;
const MAX_BACKGROUND_AUTO_DOWNLOADS = Math.max(1, MAX_BACKGROUND_DOWNLOADS_UNDER_DEMAND);
const MAX_CONCURRENT_LOCAL_INGESTS = 2;
// Provider-side abuse bounds. An upload occupies one slot from its signed
// manifest request until cancellation/timeout; the pull protocol still keeps
// only one chunk in flight per upload.
const MAX_ACTIVE_UPLOADS = 8;
const MAX_ACTIVE_UPLOADS_PER_PEER = 2;
const UPLOAD_REAUTHORIZE_MS = 5000;
const FILE_FETCH_RATE_WINDOW_MS = 10000;
const MAX_FILE_FETCH_REQUESTS_PER_WINDOW = 12;
// A download whose provider is not connected is parked here instead of being a
// dead end, and retried when that identity appears in the roster. Bounded so a
// long session in a heavily populated space cannot grow it without limit.
const MAX_PROVIDER_WAITS = 256;
// Retries a parked download makes on its own before it waits for a roster
// change instead. Stops a peer that always declines from becoming a loop.
const MAX_PROVIDER_WAIT_ATTEMPTS = 4;
// One missing file may be chased across this many peers before it is reported
// unavailable, so a crowded space cannot turn a single download into a storm.
const MAX_PROVIDER_CANDIDATES = 6;
// One file may pull disjoint chunks from this many complete seeders at once.
// Keep this below the candidate cap and small enough that a popular file does
// not reserve every provider upload slot in the room.
const MAX_ACTIVE_SWARM_PROVIDERS = 3;
const FILE_DATA_POLICY_KEY = 'fileDataPolicy:v1';
const FILE_TRANSFER_METRICS_KEY = 'fileTransferMetrics:v1';
const MIB = 1024 * 1024;
const GIB = 1024 * MIB;
const MISSING_FILE_SEARCH_POLL_MS = 750;
const MAX_CLEANUP_DAYS = 36500;
// Preview byte ceilings are deliberately generous — the machine that has to
// parse the file is the one choosing the number — while still bounding what a
// restored or synced policy can ask this renderer to load.
const MAX_PREVIEW_BYTES = 5 * GIB;
const MAX_PREVIEW_VERTICES = 64_000_000;
const MIN_PREVIEW_DIMENSION = 64;
const MAX_PREVIEW_DIMENSION = 16384;
const DIRECT_LOCAL_OPEN_URL_MIN_BYTES = 256 * MIB;
const ASSET_REFERENCE_PRIVATE_KEYS = new Set([
    'blob', 'entry', 'file', 'controller', 'preparedStorage', 'spawnPromise',
    'sourcePath', 'path', 'nativePath', 'localPath', 'referencePath',
    'referenceGrantId', 'referenceCaptureKey', 'url', 'blobUrl', 'objectUrl'
]);
const IGNORED_DIRECTORY_ENTRY_NAMES = new Set(['.DS_Store']);

function sharedPresentationEpochNow(grid) {
    const shared = grid.modules.get('core.components')?.api
        ?.getSharedPresentationTime?.();
    if (shared?.synchronized === true && Number.isFinite(Number(shared.time))) {
        return Math.max(0, Math.floor(Number(shared.time) * 1000));
    }
    const networkNow = grid.modules.get('core.network')?.api
        ?.getNetworkTime?.(Date.now());
    return Number.isFinite(Number(networkNow))
        ? Math.max(0, Math.floor(Number(networkNow)))
        : Date.now();
}

export { isGridInternalDrag };

export const DEFAULT_FILE_DATA_POLICY = Object.freeze({
    // Joining a space is expected to bring its content with it: a visitor who
    // sees a room full of placeholders has no way to know anything is missing.
    // 'always' is bounded by remoteCacheCapBytes and cleaned up by
    // cleanupAfterDays, and remains switchable in Cyberdeck → Data.
    autoDownload: 'always', // never | small | always
    autoDownloadMaxBytes: 25 * MIB,
    remoteCacheCapBytes: 5 * GIB,
    cleanupAfterDays: 30,
    // Source-byte ceiling for automatic in-world model and Gaussian-splat
    // parsing. Parsers can expand files several-fold in renderer and GPU memory, so
    // the default stays well under the 5 GiB a user may configure.
    modelPreviewMaxBytes: 50 * MIB,
    // Geometry budget for the same automatic previews. A small source file can
    // still decompress into tens of millions of vertices or splats, so bytes alone do
    // not bound what a preview costs to draw.
    modelPreviewMaxVertices: 2_000_000,
    // Source-byte ceiling for in-world image/texture previews, plus the pixel
    // ceilings the decoded image is resampled to before upload. Animated
    // formats re-upload their texture every frame, so they get a lower one.
    imagePreviewMaxBytes: 128 * MIB,
    imagePreviewMaxDimension: 2048,
    animatedImagePreviewMaxDimension: 1024,
    // Referencing avoids a second managed copy, but the original path must
    // remain readable and unchanged. Keep the durable-copy behavior as the
    // default. Folder imports cannot safely carry native path authority across
    // Chromium's independent directory traversal, so threshold-sized children
    // are skipped and must be dropped directly instead.
    referenceLargeLocalFiles: false,
    localReferenceThresholdBytes: 1 * GIB
});

function finiteNonNegative(value, fallback) {
    const number = Number(value);
    return Number.isFinite(number) && number >= 0 ? number : fallback;
}

function safeNonNegativeInteger(value, fallback, max = Number.MAX_SAFE_INTEGER) {
    const number = Number(value);
    return Number.isFinite(number) && number >= 0
        ? Math.min(max, Math.floor(number))
        : fallback;
}

function boundedDimension(value, fallback) {
    const number = Number(value);
    if (!Number.isFinite(number) || number <= 0) return fallback;
    return Math.min(MAX_PREVIEW_DIMENSION, Math.max(MIN_PREVIEW_DIMENSION, Math.floor(number)));
}

function optionalFileSize(value) {
    if (value === null || value === undefined || value === '') return null;
    const number = Number(value);
    return Number.isSafeInteger(number) && number >= 0 ? number : null;
}

function cloneShareCapability(value) {
    if (!value || typeof value !== 'object') return null;
    try {
        return structuredClone(value);
    } catch {
        return null;
    }
}

export function normalizeFileDataPolicy(value = {}) {
    const autoDownload = ['never', 'small', 'always'].includes(value?.autoDownload)
        ? value.autoDownload
        : DEFAULT_FILE_DATA_POLICY.autoDownload;
    return {
        autoDownload,
        autoDownloadMaxBytes: safeNonNegativeInteger(
            value?.autoDownloadMaxBytes,
            DEFAULT_FILE_DATA_POLICY.autoDownloadMaxBytes),
        remoteCacheCapBytes: safeNonNegativeInteger(
            value?.remoteCacheCapBytes,
            DEFAULT_FILE_DATA_POLICY.remoteCacheCapBytes),
        cleanupAfterDays: safeNonNegativeInteger(
            value?.cleanupAfterDays,
            DEFAULT_FILE_DATA_POLICY.cleanupAfterDays,
            MAX_CLEANUP_DAYS),
        modelPreviewMaxBytes: safeNonNegativeInteger(
            value?.modelPreviewMaxBytes,
            DEFAULT_FILE_DATA_POLICY.modelPreviewMaxBytes,
            MAX_PREVIEW_BYTES),
        modelPreviewMaxVertices: safeNonNegativeInteger(
            value?.modelPreviewMaxVertices,
            DEFAULT_FILE_DATA_POLICY.modelPreviewMaxVertices,
            MAX_PREVIEW_VERTICES),
        imagePreviewMaxBytes: safeNonNegativeInteger(
            value?.imagePreviewMaxBytes,
            DEFAULT_FILE_DATA_POLICY.imagePreviewMaxBytes,
            MAX_PREVIEW_BYTES),
        imagePreviewMaxDimension: boundedDimension(
            value?.imagePreviewMaxDimension,
            DEFAULT_FILE_DATA_POLICY.imagePreviewMaxDimension),
        animatedImagePreviewMaxDimension: boundedDimension(
            value?.animatedImagePreviewMaxDimension,
            DEFAULT_FILE_DATA_POLICY.animatedImagePreviewMaxDimension),
        referenceLargeLocalFiles: value?.referenceLargeLocalFiles === true,
        localReferenceThresholdBytes: safeNonNegativeInteger(
            value?.localReferenceThresholdBytes,
            DEFAULT_FILE_DATA_POLICY.localReferenceThresholdBytes)
    };
}
export class FileManager {
    constructor(grid) {
        this.grid = grid;
        this.files = new Map(); // fileId -> file metadata
        this.assetReferences = new Map(); // stable component referenceId -> serializable manifest
        this.blobsByHash = new Map(); // hash -> Blob (local provider store + download cache)
        this.transfers = new Map(); // aggregate requestId -> transfer state
        this.transferSessions = new Map(); // provider requestId -> provider session
        this.transfersByHash = new Map(); // hash -> current/recent transfer state
        this.persistedPartialsByHash = new Map(); // hash -> compact server status after restart/reload
        this.activeUploads = new Map(); // requestId -> provider-side cancellation state
        this._uploadRequestRates = new Map(); // verified public key -> request timestamps
        this.localIngests = new Map(); // fileId -> local upload/preparation state
        this.pendingDirectorySpawns = new Map(); // dirId -> reload-adoptable entity spawn
        this._localIngestDraining = false;
        this.autoDownloadQueue = new Map(); // fileId -> compact queued transfer state
        this._autoDownloadDraining = false;
        this._fetchWindows = new Map();
        this._fetchWake = null;
        this._providerWaits = new Map(); // hash -> download parked until a provider connects
        this.eventListeners = new Map();
        this.policy = { ...DEFAULT_FILE_DATA_POLICY };
        this.metrics = {
            session: { uploaded: 0, downloaded: 0, wireUploaded: 0, wireDownloaded: 0 },
            lifetime: { uploaded: 0, downloaded: 0, wireUploaded: 0, wireDownloaded: 0 }
        };
        this._rateSamples = [];
        this._metricsPersistTimer = null;
        this._downloadReservations = new Map(); // hash -> bytes not yet represented in storage stats
        this._admissionTail = Promise.resolve();
        this.bobImportedFiles = true;
        this._destroyed = false;
        this._reloading = false;
        this._lifecycleAbort = new AbortController();
        this._confirmationLifetime = new AbortController();
        this._recoveryControllers = new Set();
        this._directoryStores = new Set(); // storeDirectory calls not yet committed
    }

    async init() {
        const storage = this.grid.modules.get('core.storage');
        this.policy = normalizeFileDataPolicy(storage?.api?.get?.(
            FILE_DATA_POLICY_KEY,
            DEFAULT_FILE_DATA_POLICY));
        const lifetime = storage?.api?.get?.(FILE_TRANSFER_METRICS_KEY, {}) || {};
        for (const key of Object.keys(this.metrics.lifetime)) {
            this.metrics.lifetime[key] = finiteNonNegative(lifetime[key], 0);
        }
        const catalog = await storage?.api?.getBlobStats?.({ details: true });
        this._replacePersistedPartials(catalog?.partials);
        this._setupDragDrop();
        this._setupTransferHandlers();
        for (const [fileId, file] of this.files) {
            if (!file?.preparing || !file?.blob) continue;
            if (file.spawnPromise) this._adoptPendingFileSpawn(fileId, file);
            else this._queueLocalIngest(fileId, file.blob);
        }
        for (const pending of this.pendingDirectorySpawns.values()) {
            this._adoptPendingDirectorySpawn(pending);
        }
        void this._drainLocalIngestQueue();
        void this._drainAutoDownloadQueue();

        // Prune orphaned blobs once per boot, after layer restore has settled.
        this.gcTimer = setTimeout(() => {
            this._runBlobGC().catch((e) => console.warn('[Files] Blob GC failed:', e));
        }, 15000);

        console.log('[Files] Initialized');
    }

    // Collect every content hash still referenced by a file entity —
    // persisted layers, live entities, and this session's in-memory cache —
    // and let the server delete the rest.
    async _runBlobGC(rollbackCandidates = [], excludedIngest = null) {
        const storage = this.grid.modules.get('core.storage');
        if (!storage?.api?.gcBlobs) return;

        const keep = new Set(this.blobsByHash.keys());

        // Ingests publish their entity manifests only at the commit boundary.
        // Protect storage steps already completed by another pending ingest so
        // cancelling the creator of a deduplicated hash cannot delete bytes a
        // sibling directory/file is about to commit.
        for (const file of this.files.values()) {
            if (this._isValidHash(file?.preparedStorage?.hash)) {
                keep.add(file.preparedStorage.hash);
            }
        }
        for (const ingest of [...this.localIngests.values(), ...(this._directoryStores || [])]) {
            if (ingest === excludedIngest) continue;
            for (const child of ingest.completedByPath?.values?.() || []) {
                if (this._isValidHash(child?.hash)) keep.add(child.hash);
            }
        }

        // Folder contents are stored as nested child metadata on directory
        // entities — their blobs are referenced too.
        const keepDirChildren = (children) => {
            for (const child of children || []) {
                if (child?.hash) keep.add(child.hash);
                if (child?.children) keepDirChildren(child.children);
            }
        };
        const keepEntity = (type, data) => {
            if (type === 'core:file' && data?.hash) keep.add(data.hash);
            if (type === 'core:directory') keepDirChildren(data?.children);
            if (type === 'core:module') {
                this._collectHashesDeep(data?.artifact, keep);
            }
            // Components are intentionally schema-extensible, including
            // unknown/plugin-owned definitions. Preserve any referenced blobs
            // without needing a central switch for each component type.
            this._collectHashesDeep(data?.components, keep);
        };

        const entities = this.grid.modules.get('core.entities');
        for (const entity of entities?.api?.getAll?.() || []) {
            keepEntity(entity.type, entity.data);
        }
        // Source-installed modules may have a content-addressed artifact even
        // when the user has not placed a chip in the current space. Keep that
        // exact source readable/exportable from Cyberdeck and future chips.
        for (const entry of this.grid.modules.getInstalled?.() || []) {
            this._collectHashesDeep(entry?.artifact, keep);
        }
        for (const module of this.grid.modules.list?.() || []) {
            this._collectHashesDeep(module?.manifest?.artifact, keep);
        }
        // Module install records are profile-scoped localStorage, while blob
        // bytes are shared by every profile on this origin. Include inactive
        // profiles before asking the shared backend to delete anything.
        // If a matching record cannot be inspected, fail closed: preserving
        // an orphan is safer than deleting another profile's reviewed source.
        if (!this._collectInstalledModuleArtifactHashesAcrossProfiles(keep)) {
            console.warn(
                '[Files] Blob GC skipped (installed module artifacts could not be inspected safely)'
            );
            return;
        }

        const state = await storage.api.readFile?.('space_state.json');
        for (const layer of Object.values(state?.layers || {})) {
            this._collectHashesDeep(layer?.components, keep);
            for (const entityDef of layer?.entities || []) {
                keepEntity(entityDef?.type, entityDef?.data);
            }
        }
        const plazaState = await storage.api.readFile?.('plaza_state.json');
        this._collectHashesDeep(plazaState?.components, keep);
        for (const entityDef of plazaState?.entities || []) {
            keepEntity(entityDef?.type, entityDef?.data);
        }

        // Active component runtimes may hold references that have not reached
        // the next space persistence boundary yet.
        for (const manifest of this._collectCurrentSpaceFileManifests()) {
            if (this._isValidHash(manifest?.hash)) keep.add(manifest.hash);
        }

        // Saved inventories, object templates, and explicit world saves in the
        // active profile reference blobs too. The shared backend independently
        // unions every persisted profile document before deleting anything, so
        // this profile-scoped list cannot hide another profile's assets.
        const files = await storage.api.listFiles?.() || [];
        for (const name of files) {
            const isInventory = /^inventory_[A-Za-z0-9]*\.json$/.test(name);
            const isObjectTemplates = /^object_templates_[A-Za-z0-9]*\.json$/.test(name);
            const isWorldSaves = /^world_saves_[A-Za-z0-9]*\.json$/.test(name);
            if (!isInventory && !isObjectTemplates && !isWorldSaves) continue;
            this._collectHashesDeep(await storage.api.readFile?.(name), keep);
        }

        // Live modules add in-memory references (or veto the run by
        // returning null if they can't answer yet).
        const keepFinal = this.grid.hooks?.filter
            ? await this.grid.hooks.filter('files:gc-keep', keep)
            : keep;
        if (keepFinal === null) {
            console.log('[Files] Blob GC skipped (vetoed by a files:gc-keep hook)');
            return;
        }

        const rollback = Array.from(rollbackCandidates).flatMap((candidate) => (
            candidate && this._isValidHash(candidate.hash) &&
            typeof candidate.rollbackToken === 'string' && candidate.rollbackToken.length > 0
                ? [{ hash: candidate.hash, rollbackToken: candidate.rollbackToken }]
                : []
        ));
        const result = await storage.api.gcBlobs(Array.from(keepFinal), { rollback });
        if (result?.deleted > 0) {
            console.log(`[Files] Blob GC removed ${result.deleted} orphaned blob(s)`);
        }
    }

    _scheduleStorageRollback(candidate, excludedIngest = null, label = 'File') {
        if (!candidate || !this._isValidHash(candidate.hash) ||
            typeof candidate.rollbackToken !== 'string' || !candidate.rollbackToken) return false;
        this.blobsByHash.delete(candidate.hash);
        void this._runBlobGC([candidate], excludedIngest)
            .catch((error) => console.warn(`[Files] ${label} rollback failed:`, error));
        return true;
    }

    // Collect every SHA-256-looking `hash` field anywhere in a JSON tree.
    _collectHashesDeep(node, keep) {
        if (!node || typeof node !== 'object') return;
        if (typeof node.hash === 'string' && /^[0-9a-f]{64}$/.test(node.hash)) {
            keep.add(node.hash);
        }
        for (const value of Object.values(node)) {
            if (value && typeof value === 'object') this._collectHashesDeep(value, keep);
        }
    }

    _collectInstalledModuleArtifactHashesAcrossProfiles(keep) {
        let storage;
        try {
            storage = globalThis.localStorage;
        } catch {
            return false;
        }
        if (!storage) return true;

        const keys = [];
        try {
            for (let index = 0; index < storage.length; index++) {
                const key = storage.key(index);
                if (key === 'grid:installedModules' ||
                    (typeof key === 'string' &&
                        key.startsWith('grid-') &&
                        key.endsWith(':installedModules'))) {
                    keys.push(key);
                }
            }
        } catch {
            return false;
        }

        for (const key of keys) {
            let raw;
            try {
                raw = storage.getItem(key);
            } catch {
                return false;
            }
            if (typeof raw !== 'string') return false;

            let installed;
            try {
                installed = JSON.parse(raw);
            } catch {
                return false;
            }
            if (!Array.isArray(installed) ||
                installed.some((entry) =>
                    !entry || typeof entry !== 'object' || Array.isArray(entry))) {
                return false;
            }
            for (const entry of installed) {
                this._collectHashesDeep(entry.artifact, keep);
            }
        }
        return true;
    }

    _setupDragDrop() {
        // Handlers are kept so destroy() can remove them — otherwise a
        // reloaded module handles every OS file drop twice.
        // Grid-internal drags (inventory items, hierarchy rows, cyberdeck
        // modules, components, and chat tabs) are handled by their own
        // modules, not the OS file drop zone.
        this._dropHandlers = {
            dragover: (e) => {
                if (isGridInternalDrag(e)) {
                    this._hideDropZone();
                    return;
                }
                e.preventDefault();
                e.dataTransfer.dropEffect = 'copy';
                if (this._overFileDropPanel(e)) this._hideDropZone();
                else this._showDropZone(e);
            },
            dragleave: (e) => {
                // Only hide if leaving the window
                if (e.relatedTarget === null) {
                    this._hideDropZone();
                }
            },
            drop: async (e) => {
                if (isGridInternalDrag(e)) {
                    this._hideDropZone();
                    return;
                }
                e.preventDefault();
                this._hideDropZone();
                await this._handleDrop(e);
            },
            // A nested Grid drop target may stop propagation after accepting
            // the payload. Dragend still reaches the document and guarantees
            // a stale OS-file overlay cannot intercept the next interaction.
            dragend: () => this._hideDropZone()
        };

        for (const [event, handler] of Object.entries(this._dropHandlers)) {
            document.addEventListener(event, handler);
        }
    }

    destroy({ reloading = false } = {}) {
        this._destroyed = true;
        this._confirmationLifetime.abort();
        this._reloading = reloading === true;
        for (const controller of this._recoveryControllers) controller.abort();
        this._recoveryControllers.clear();
        if (this._reloading) {
            // The replacement manager will attach its own progress and commit
            // handlers to these same records. Do not abort a multi-hour local
            // copy/reference merely because core.files changed implementation.
            for (const ingest of this.localIngests.values()) {
                ingest.progressListener = null;
            }
        } else {
            this._lifecycleAbort.abort();
            for (const work of this._directoryStores || []) work.controller?.abort();
            this._disposeLocalIngests();
            this.localIngests.clear();
            this._disposePendingDirectorySpawns();
        }
        clearTimeout(this._fetchWake);
        this._fetchWindows.clear();
        for (const queued of this.autoDownloadQueue.values()) queued.admission?.resolve({ ok: false });
        this.autoDownloadQueue.clear();
        this._providerWaits.clear();
        if (this._dropHandlers) {
            for (const [event, handler] of Object.entries(this._dropHandlers)) {
                document.removeEventListener(event, handler);
            }
            this._dropHandlers = null;
        }

        const network = this.grid.modules.get('core.network');
        if (network?.api?.off && this._transferHandlers) {
            for (const [event, handler] of Object.entries(this._transferHandlers)) {
                network.api.off(event, handler);
            }
        }
        if (network?.api?.off && this._rosterHandlers) {
            for (const [event, handler] of Object.entries(this._rosterHandlers)) {
                network.api.off(event, handler);
            }
        }
        this._transferHandlers = null;
        this._rosterHandlers = null;

        clearTimeout(this.gcTimer);
        // Fail in-flight downloads properly so their file entities don't
        // stay stuck showing transfer progress.
        for (const requestId of [...this.transfers.keys()]) {
            this._failTransfer(requestId, 'files module unloaded', null, { quiet: true });
        }
        this.transferSessions.clear();
        // A request that is still awaiting storage or admission exists only as
        // a `starting` reservation, so the loop above cannot see it — but its
        // entities are already showing progress, and updateVisualState writes
        // that into entity.data, which survives this module. Put them back.
        for (const [hash, starting] of this.transfersByHash) {
            if (starting?.state !== 'starting') continue;
            starting.state = 'cancelled';
            starting.updatedAt = Date.now();
            this.transfersByHash.delete(hash);
            for (const id of starting.fileIds || [starting.fileId]) {
                this.grid.modules.get('core.entities')?.api?.get?.(id)
                    ?.updateVisualState?.('remote');
            }
        }
        for (const upload of this.activeUploads.values()) {
            upload.cancelPacing?.();
            upload.cancelled = true;
            clearTimeout(upload.timer);
        }
        this.activeUploads.clear();
        this._uploadRequestRates.clear();

        if (this._metricsPersistTimer) {
            clearTimeout(this._metricsPersistTimer);
            this._metricsPersistTimer = null;
            this.grid.modules.get('core.storage')?.api?.set?.(
                FILE_TRANSFER_METRICS_KEY,
                this.metrics.lifetime);
        }

        this.dropZone?.remove();
        this.dropZone = null;
        this.eventListeners.clear();
    }

    _disposeLocalIngests() {
        const storage = this.grid.modules.get('core.storage')?.api;
        const spaces = this.grid.modules.get('core.spaces')?.api;
        const entities = this.grid.modules.get('core.entities')?.api;
        const rollbackKeys = new Set();
        const rollback = (candidate, ingest, label = 'File') => {
            if (!candidate?.rollbackToken || !this._isValidHash(candidate.hash)) return;
            const key = `${candidate.hash}:${candidate.rollbackToken}`;
            if (rollbackKeys.has(key)) return;
            rollbackKeys.add(key);
            this._scheduleStorageRollback(candidate, ingest, label);
        };

        for (const [fileId, ingest] of this.localIngests) {
            const fileData = this.files.get(fileId);
            ingest.state = 'cancelled';
            ingest.progressListener = null;
            ingest.controller?.abort?.();
            spaces?.discardPendingEntity?.(fileId);
            entities?.remove?.(fileId);
            // Remove this owner before scheduling rollback. GC intentionally
            // treats every preparedStorage still in `files` as keep-wins, so
            // leaving it here would defeat its own generation-token rollback.
            this.files.delete(fileId);

            if (ingest.kind === 'directory') {
                for (const candidate of ingest.rollbackCandidates || []) {
                    rollback(candidate, ingest, 'Directory');
                }
                // A backend that ignores AbortSignal can finish its current
                // child after unload. Re-check the shared candidate list once
                // the directory worker actually settles.
                void Promise.resolve(ingest.workPromise).finally(() => {
                    for (const candidate of ingest.rollbackCandidates || []) {
                        rollback(candidate, ingest, 'Directory');
                    }
                }).catch(() => {});
            } else {
                if (fileData?.blob) {
                    storage?.cancelLocalFileReference?.(fileData.blob, {
                        referencePath: fileData.referencePath || null,
                        referenceGrantId: fileData.referenceGrantId || null,
                        referenceCaptureKey: fileData.referenceCaptureKey || null
                    });
                }
                rollback(fileData?.preparedStorage, ingest);
                // The storage operation may resolve despite an abort. Its
                // generation token still gives us a safe, race-proof rollback.
                void Promise.resolve(ingest.workPromise).then((stored) => {
                    rollback(stored, ingest);
                }).catch(() => {});
            }
        }

        // A file can still be awaiting entities.spawn and therefore not have
        // an ingest record yet. A real unload owns cleanup; a hot reload leaves
        // the promise and File record for the replacement manager to adopt.
        for (const [fileId, fileData] of [...this.files]) {
            if (!fileData?.preparing) continue;
            if (fileData.blob) {
                storage?.cancelLocalFileReference?.(fileData.blob, {
                    referencePath: fileData.referencePath || null,
                    referenceGrantId: fileData.referenceGrantId || null,
                    referenceCaptureKey: fileData.referenceCaptureKey || null
                });
            }
            spaces?.discardPendingEntity?.(fileId);
            entities?.remove?.(fileId);
            void Promise.resolve(fileData.spawnPromise).then(() => {
                entities?.remove?.(fileId);
            }).catch(() => {});
            rollback(fileData.preparedStorage, null);
            this.files.delete(fileId);
        }
    }

    _disposePendingDirectorySpawns() {
        const spaces = this.grid.modules.get('core.spaces')?.api;
        const entities = this.grid.modules.get('core.entities')?.api;
        for (const [dirId, pending] of this.pendingDirectorySpawns) {
            spaces?.discardPendingEntity?.(dirId);
            entities?.remove?.(dirId);
            void Promise.resolve(pending.spawnPromise).then(() => {
                entities?.remove?.(dirId);
            }).catch(() => {});
        }
        this.pendingDirectorySpawns.clear();
    }

    /**
     * Whether a file is being dragged over a panel or window that takes files.
     * The overlay covers the window once shown, so look underneath it.
     */
    _overFileDropPanel(e) {
        const beneath = this.dropZone?.contains(e.target)
            ? document.elementsFromPoint(e.clientX, e.clientY)
                .find((element) => !this.dropZone.contains(element))
            : e.target;
        return !!findFileDropTarget(beneath);
    }

    _showDropZone(e) {
        if (!this.dropZone) {
            this.dropZone = document.createElement('div');
            this.dropZone.id = 'file-drop-zone';
            const content = document.createElement('div');
            content.className = 'drop-zone-content';
            const icon = document.createElement('div');
            icon.className = 'drop-zone-icon';
            setGridIcon(icon, 'folder', { size: 36 });
            const text = document.createElement('div');
            text.className = 'drop-zone-text';
            text.textContent = 'Drop files here';
            content.append(icon, text);
            this.dropZone.appendChild(content);
            this._injectDropZoneStyles();
            document.body.appendChild(this.dropZone);
        }
        this.dropZone.classList.add('visible');
    }

    _hideDropZone() {
        if (this.dropZone) {
            this.dropZone.classList.remove('visible');
        }
    }

    _injectDropZoneStyles() {
        if (document.getElementById('file-drop-zone-styles')) return;

        const style = document.createElement('style');
        style.id = 'file-drop-zone-styles';
        style.textContent = `
            #file-drop-zone {
                position: fixed;
                top: 0;
                left: 0;
                right: 0;
                bottom: 0;
                background: rgba(10, 10, 15, 0.85);
                display: flex;
                align-items: center;
                justify-content: center;
                z-index: 99999;
                opacity: 0;
                pointer-events: none;
                transition: opacity 0.2s ease;
            }

            #file-drop-zone.visible {
                opacity: 1;
                pointer-events: auto;
            }

            .drop-zone-content {
                text-align: center;
                padding: 60px;
                border: 3px dashed rgba(99, 102, 241, 0.5);
                border-radius: 24px;
                background: rgba(99, 102, 241, 0.1);
            }

            .drop-zone-icon {
                font-size: 64px;
                margin-bottom: 16px;
            }

            .drop-zone-text {
                font-size: 24px;
                color: rgba(255, 255, 255, 0.8);
                font-family: 'Inter', sans-serif;
            }
        `;
        document.head.appendChild(style);
    }

    async _handleDrop(e) {
        const { files, directories } = snapshotDroppedFiles(e);
        if (!files.length && !directories.length) return;

        // The protected handles are now retained; asynchronous world-space
        // positioning and entity creation are safe from drag-store expiry.
        const dropPosition = await this._getDropPosition(e.clientX, e.clientY);
        // Snapshot the Flatland scale once so an async multi-item drop keeps
        // even spacing if the view zooms part-way through.
        const positions = planBatchPlacement(
            this.grid, dropPosition, files.length + directories.length,
            { multiplier: this._getPlacementScaleMultiplier() });

        // Items keep the order they were dropped in.
        const dropped = [...files, ...directories]
            .sort((a, b) => a.itemIndex - b.itemIndex);
        for (const [index, item] of dropped.entries()) {
            if (item.entry) {
                await this.spawnDirectoryEntity(item.entry, positions[index]);
                continue;
            }
            await this.spawnFileEntity(item.file, positions[index], {
                referenceEligible: true,
                referencePath: item.referencePath,
                referenceCaptureKey: item.referenceCaptureKey
            });
        }

        this._emit('files-dropped', { fileCount: files.length, directoryCount: directories.length });
    }

    async _getDropPosition(_clientX, _clientY) {
        const scene = this.grid.modules.get('core.scene');
        const placement = scene?.api?.getPlacementPose?.({ distance: 3, minY: 0.5 });
        if (placement?.position) return { ...placement.position };
        if (!scene?.camera) {
            return { x: 0, y: 1, z: -3 };
        }

        const direction = scene.camera.getWorldDirection(
            scene.camera.position.clone().set(0, 0, 0));
        const position = scene.camera.position.clone().addScaledVector(direction, 3);
        return { x: position.x, y: Math.max(position.y, 0.5), z: position.z };
    }

    _getPlacementScaleMultiplier() {
        const scene = this.grid.modules.get('core.scene');
        const multiplier = Number(scene?.api?.getPlacementScaleMultiplier?.());
        return Number.isFinite(multiplier) && multiplier > 0 ? multiplier : 1;
    }

    // Persist a browser File/Blob through the normal content-addressed file
    // pipeline without first materializing a world entity. Inventory imports
    // use this for generated portable files such as world saves.
    async storeFile(file, {
        referenceEligible = false,
        referencePath = null,
        referenceCaptureKey = null
    } = {}) {
        if (this._destroyed || !file || typeof file.name !== 'string') return null;
        const currentUser = this.grid.modules.get('core.users')?.api?.getCurrentUser?.();
        const owner = currentUser?.publicKey || null;
        const shareSpace = this._getTransferSpaceBinding();
        const stored = await this._storeFileBlob(file, {
            origin: 'owned',
            spaceKey: this._getCurrentSpaceKey(),
            referenceEligible: referenceEligible === true,
            referencePath,
            referenceCaptureKey
        });
        const hash = typeof stored === 'string' ? stored : stored?.hash;
        // A reload retires this manager, but the caller still wants its file.
        if (!hash || (this._destroyed && !this._reloading)) return null;
        this._emit('storage-changed', { reason: 'stored', hashes: [hash] });

        const mimeType = resolveMimeType(file.type, file.name);
        return {
            name: file.name,
            size: stored?.size ?? file.size,
            mimeType,
            hash,
            owner,
            lastModified: file.lastModified,
            storageKind: stored?.storageKind || 'copy',
            shareCapability: await this._createShareCapability(hash, owner, shareSpace)
        };
    }

    // The folder counterpart of storeFile: store everything inside an OS
    // directory and hand `commit` the child metadata, without a world entity.
    // The bytes are only referenced once `commit` has recorded them, so blob
    // cleanup is held off until it settles; a refused or failed commit gives
    // back whatever this call newly stored.
    async storeDirectory(entry, commit) {
        if (this._destroyed || !entry?.isDirectory || typeof commit !== 'function') return null;
        const owner = this.grid.modules.get('core.users')?.api
            ?.getCurrentUser?.()?.publicKey || null;
        // Its own controller, carried in the shared set: after a reload the
        // replacement manager is the one that has to cancel this.
        const controller = new AbortController();
        const work = { controller, completedByPath: new Map(), rollbackCandidates: [] };
        const stats = {
            files: 0, stored: 0, skipped: 0, referenceSkipped: 0,
            totalBytes: 0, completedBytes: 0
        };
        this._directoryStores.add(work);
        let committed = false;
        try {
            const children = await this._ingestDirectoryEntry(entry, stats, {
                signal: controller.signal,
                spaceKey: this._getCurrentSpaceKey(),
                owner,
                shareSpace: this._getTransferSpaceBinding(),
                presentationEpoch: sharedPresentationEpochNow(this.grid),
                skipReferenceSizedFiles: true,
                completedByPath: work.completedByPath,
                rollbackCandidates: work.rollbackCandidates
            });
            // A core.files reload retires this manager but not the import: the
            // bytes are shared and the replacement protects them (it adopts
            // _directoryStores). Only a real unload aborts.
            if (controller.signal.aborted) return null;
            committed = await commit({ name: entry.name, children }) !== false;
            if (!committed) return null;
            this._emit('storage-changed', {
                reason: 'stored',
                hashes: [...work.completedByPath.values()].map((child) => child.hash)
            });
            return { name: entry.name, children, stats };
        } finally {
            this._directoryStores.delete(work);
            if (!committed && work.rollbackCandidates.length) {
                // Ask the live manager after a reload: only it knows what has
                // been added since.
                const live = this.grid.modules.get('core.files')?.manager || this;
                void live._runBlobGC(work.rollbackCandidates)
                    .catch((error) => console.warn('[Files] Directory rollback failed:', error));
            }
        }
    }

    async spawnFileEntity(file, position, {
        referenceEligible = false,
        referencePath = null,
        referenceCaptureKey = null,
        canCommit = null
    } = {}) {
        const entities = this.grid.modules.get('core.entities');
        const users = this.grid.modules.get('core.users');
        if (this._destroyed || !entities
            || (typeof canCommit === 'function' && canCommit() !== true)
            || !allowSpaceUserAction(
            this.grid, 'entity:spawn', { entityType: 'core:file' })) {
            this.grid.modules.get('core.storage')?.api?.cancelLocalFileReference?.(
                file, { referencePath, referenceCaptureKey });
            return null;
        }

        const currentUser = users?.api?.getCurrentUser?.();
        const fileId = crypto.randomUUID();
        const spaceKey = this._getCurrentSpaceKey();
        const shareSpace = this._getTransferSpaceBinding();
        const presentationEpoch = sharedPresentationEpochNow(this.grid);

        // Spawn a local transient placeholder immediately. Hashing/copying a
        // TiB file can take hours; it must not block this drop or every file
        // behind it. The entity becomes persistent/shareable only after the
        // streaming server ingest returns its verified content hash.
        const fileData = {
            id: fileId,
            name: file.name,
            size: file.size,
            mimeType: resolveMimeType(file.type, file.name),
            hash: null,
            lastModified: file.lastModified,
            owner: currentUser?.publicKey || null,
            blob: file,
            preparing: true,
            referenceEligible: referenceEligible === true,
            referencePath: typeof referencePath === 'string' ? referencePath : null,
            referenceCaptureKey: typeof referenceCaptureKey === 'string'
                ? referenceCaptureKey
                : null,
            spaceKey,
            shareSpace,
            [PRESENTATION_EPOCH_FIELD]: presentationEpoch
        };
        this.files.set(fileId, fileData);

        // Keep the entity creation promise with the private File record. A
        // frame-boundary reload can then adopt the pending spawn without the
        // old manager deleting state now shared with its replacement.
        try {
            const modelUpAxis = getDefaultModelUpAxis(fileData.mimeType, file.name);
            const spawnPromise = Promise.resolve(entities.api.spawn('core:file', {
                id: fileId,
                position,
                bob: this.bobImportedFiles,
                ...(modelUpAxis ? { modelUpAxis } : {}),
                name: file.name,
                size: file.size,
                mimeType: fileData.mimeType,
                hash: null,
                lastModified: file.lastModified,
                owner: currentUser?.publicKey || null,
                state: 'transferring',
                preparing: true,
                transient: true,
                [PRESENTATION_EPOCH_FIELD]: presentationEpoch
            }, {
                placement: true,
                ...(typeof canCommit === 'function' ? { canCommit } : {})
            }));
            fileData.spawnPromise = spawnPromise;
            const entity = await spawnPromise;

            if (this._destroyed && this._reloading) return entity || null;
            if (!entity || this._destroyed) {
                this._cleanupPendingFileSpawn(fileId, fileData);
                return null;
            }

            this._activatePendingFileSpawn(fileId, fileData, entity);

            return entity;
        } catch (e) {
            if (this._destroyed && this._reloading) return null;
            console.error('[Files] Failed to spawn file entity:', e);
            this._cleanupPendingFileSpawn(fileId, fileData);
            return null;
        }
    }

    _adoptPendingFileSpawn(fileId, fileData) {
        const spawnPromise = fileData?.spawnPromise;
        if (!spawnPromise || fileData.spawnAdopted || this._destroyed) return;
        void Promise.resolve(spawnPromise).then((entity) => {
            if (this._destroyed || this.files.get(fileId) !== fileData) return;
            if (!entity) {
                this._cleanupPendingFileSpawn(fileId, fileData);
                return;
            }
            this._activatePendingFileSpawn(fileId, fileData, entity);
        }).catch((error) => {
            if (this._destroyed || this.files.get(fileId) !== fileData) return;
            console.error('[Files] Failed to restore pending file entity spawn:', error);
            this._cleanupPendingFileSpawn(fileId, fileData);
        });
    }

    _activatePendingFileSpawn(fileId, fileData, entity) {
        if (this._destroyed || this.files.get(fileId) !== fileData || fileData.spawnAdopted) return;
        fileData.spawnAdopted = true;
        delete fileData.spawnPromise;
        entity.updateVisualState?.('transferring');
        this.grid.modules.get('core.spaces')?.api?.registerPendingEntity?.(entity.id);
        this._emit('file-preparing', {
            fileId,
            name: fileData.name,
            size: fileData.size
        });
        this._queueLocalIngest(fileId, fileData.blob);
    }

    _cleanupPendingFileSpawn(fileId, fileData) {
        if (this.files.get(fileId) !== fileData) return;
        this.grid.modules.get('core.storage')?.api?.cancelLocalFileReference?.(
            fileData.blob, {
                referencePath: fileData.referencePath || null,
                referenceGrantId: fileData.referenceGrantId || null,
                referenceCaptureKey: fileData.referenceCaptureKey || null
            });
        this.grid.modules.get('core.spaces')?.api?.discardPendingEntity?.(fileId);
        this.grid.modules.get('core.entities')?.api?.remove?.(fileId);
        this.files.delete(fileId);
    }

    _queueLocalIngest(fileId, file) {
        if (this._destroyed || this.localIngests.has(fileId) || !file) return;
        const fileData = this.files.get(fileId);
        if (!fileData?.preparing) return;

        const totalChunks = Math.max(1, Math.ceil(finiteNonNegative(file.size, 0) / TRANSFER_CHUNK_BYTES));
        const ingest = {
            fileId,
            fileIds: [fileId],
            hash: null,
            state: 'queued',
            size: finiteNonNegative(file.size, 0),
            receivedBytes: 0,
            total: totalChunks,
            completedChunks: 0,
            availableChunks: totalChunks,
            completedRanges: [],
            availableRanges: [[0, totalChunks - 1]],
            chunkSize: TRANSFER_CHUNK_BYTES,
            startedAt: Date.now(),
            updatedAt: Date.now(),
            controller: null
        };
        this.localIngests.set(fileId, ingest);
        this._emit('transfer-started', this._snapshotTransfer(ingest));
        void this._drainLocalIngestQueue();
    }

    _drainLocalIngestQueue() {
        if (this._localIngestDraining || this._destroyed) return;
        this._localIngestDraining = true;
        try {
            while ([...this.localIngests.values()]
                .filter((ingest) => ingest.state === 'preparing').length < MAX_CONCURRENT_LOCAL_INGESTS) {
                const next = [...this.localIngests.entries()]
                    .find(([, ingest]) => ingest.state === 'queued');
                if (!next) break;
                const [fileId, ingest] = next;
                const source = ingest.kind === 'directory'
                    ? ingest.entry
                    : this.files.get(fileId)?.blob;
                if (!source) {
                    this.localIngests.delete(fileId);
                    continue;
                }
                if (ingest.kind === 'directory') {
                    this._startDirectoryIngest(fileId, source, ingest);
                } else {
                    this._startLocalIngest(fileId, source, ingest);
                }
            }
        } finally {
            this._localIngestDraining = false;
        }
    }

    _startLocalIngest(fileId, file, ingest = this.localIngests.get(fileId)) {
        if (this._destroyed || !file || !ingest || ingest.state !== 'queued') return;
        const fileData = this.files.get(fileId);
        if (!fileData?.preparing) return;

        const controller = ingest.controller && !ingest.controller.signal?.aborted
            ? ingest.controller
            : new AbortController();
        const abortForLifecycle = () => controller.abort();
        this._lifecycleAbort.signal.addEventListener('abort', abortForLifecycle, { once: true });
        ingest.state = 'preparing';
        ingest.controller = controller;
        ingest.startedAt = Date.now();
        ingest.updatedAt = Date.now();
        this._emit('transfer-progress', this._snapshotTransfer(ingest));

        const onProgress = ({ loaded = 0, total = file.size } = {}) => {
            if (controller.signal.aborted || this._destroyed) return;
            ingest.receivedBytes = finiteNonNegative(loaded, 0);
            ingest.size = finiteNonNegative(total, ingest.size);
            ingest.completedChunks = Math.min(
                ingest.total,
                Math.floor(ingest.receivedBytes / TRANSFER_CHUNK_BYTES));
            ingest.completedRanges = ingest.completedChunks > 0
                ? [[0, ingest.completedChunks - 1]]
                : [];
            ingest.updatedAt = Date.now();
            const snapshot = this._snapshotTransfer(ingest);
            this.grid.modules.get('core.entities')?.api?.get?.(fileId)
                ?.setTransferProgress?.(snapshot.progress);
            this._emit('transfer-progress', snapshot);
        };
        ingest.progressListener = onProgress;

        const storeMeta = {
            origin: 'owned',
            spaceKey: fileData.spaceKey || this._getCurrentSpaceKey(),
            referenceEligible: fileData.referenceEligible === true,
            referencePath: fileData.referencePath || null,
            referenceGrantId: fileData.referenceGrantId || null,
            referenceCaptureKey: fileData.referenceCaptureKey || null,
            referenceState: fileData
        };
        if (!ingest.workPromise) {
            const reportProgress = (progress) => ingest.progressListener?.(progress);
            ingest.workPromise = fileData.preparedStorage
                ? Promise.resolve(fileData.preparedStorage)
                : this._storeFileBlob(file, storeMeta, reportProgress, controller.signal);
        }
        const storePromise = ingest.workPromise;
        void storePromise.then(async (stored) => {
            const hash = typeof stored === 'string' ? stored : stored?.hash;
            const storageKind = stored?.storageKind || stored?.storageMode || 'copy';
            if (!hash) return;
            const current = this.files.get(fileId);
            if (!current) {
                if (stored?.rollbackToken && !this._destroyed && !this._reloading) {
                    this._scheduleStorageRollback(stored, ingest);
                }
                return;
            }

            // Persist the completed storage step across a core.files reload.
            // A reference grant may already have been released, and a TiB
            // managed copy must not be uploaded twice merely because signing
            // or the frame-boundary reload interrupted the final commit.
            current.preparedStorage = {
                hash,
                storageKind,
                size: stored?.size ?? file.size,
                rollbackToken: stored?.rollbackToken || null
            };
            if (controller.signal.aborted || this._destroyed) return;
            const entity = this.grid.modules.get('core.entities')?.api?.get?.(fileId);
            if (!entity) return;

            const shareCapability = await this._createShareCapability(
                hash,
                current.owner,
                current.shareSpace || this._getTransferSpaceBinding());
            if (controller.signal.aborted || this._destroyed ||
                this.files.get(fileId) !== current) return;

            current.hash = hash;
            current.shareCapability = shareCapability;
            current.preparing = false;
            current.storageKind = storageKind;
            delete current.preparedStorage;
            // A browser File can still depend on its external source after a
            // successful copy. Release it once ingestion completes: future
            // viewers must read Grid's durable bytes, not that mutable source.
            current.blob = null;
            if (storageKind === 'reference') {
                this.blobsByHash.delete(hash);
            }
            entity.data.hash = hash;
            entity.data.shareCapability = shareCapability;
            entity.data.preparing = false;
            entity.data.state = 'local';
            delete entity.data.transient;
            entity.updateVisualState?.('local');
            entity.setTransferProgress?.(1);
            // Re-adding the same content repairs every existing placeholder
            // for that hash (including an older broken reference) without
            // changing its content-addressed identity.
            for (const candidate of this.grid.modules.get('core.entities')?.api?.getAll?.() || []) {
                if (candidate.type === 'core:file' && candidate.data?.hash === hash) {
                    candidate.updateVisualState?.('local');
                }
            }
            this.localIngests.delete(fileId);

            // Publish into the exact layer/context where the drop happened,
            // even if a TiB ingest finished after the user moved elsewhere.
            const spaces = this.grid.modules.get('core.spaces');
            if (!spaces?.api?.commitPendingEntity?.(entity.id)) {
                // Compatibility fallback for a storage/files-only harness.
                this.grid.modules.emit('entity:spawned', {
                    id: entity.id,
                    type: entity.type,
                    entity
                });
            }
            console.log(`[Files] Prepared file entity: ${file.name}`);
            this._emit('file-spawned', { fileId, name: file.name, hash, storageKind });
            this._emit('storage-changed', { reason: 'stored', hashes: [hash] });
        }).catch((error) => {
            if (controller.signal.aborted || this._destroyed) return;
            console.error('[Files] Local file ingest failed:', error);
        }).finally(() => {
            this._lifecycleAbort.signal.removeEventListener('abort', abortForLifecycle);
            if (ingest.progressListener === onProgress) ingest.progressListener = null;
            if (!this._destroyed) queueMicrotask(() => this._drainLocalIngestQueue());
            if (controller.signal.aborted || this._destroyed) return;
            if (this.localIngests.get(fileId) !== ingest) return;
            const failedStorage = this.files.get(fileId)?.preparedStorage || null;
            this.localIngests.delete(fileId);
            this.files.delete(fileId);
            this.grid.modules.get('core.entities')?.api?.remove?.(fileId);
            this._scheduleStorageRollback(failedStorage, ingest);
            this.grid.modules.get('core.ui')?.api?.showNotification?.(
                `Could not prepare ${file.name || 'file'} for storage`, 4000);
        });
    }

    async spawnDirectoryEntity(entry, position) {
        const entities = this.grid.modules.get('core.entities');
        const users = this.grid.modules.get('core.users');
        if (!entities || !allowSpaceUserAction(
            this.grid, 'entity:spawn', { entityType: 'core:directory' })) return null;

        const currentUser = users?.api?.getCurrentUser?.();
        const dirId = crypto.randomUUID();
        const presentationEpoch = sharedPresentationEpochNow(this.grid);
        const pending = {
            dirId,
            entry,
            spaceKey: this._getCurrentSpaceKey(),
            owner: currentUser?.publicKey || null,
            shareSpace: this._getTransferSpaceBinding(),
            presentationEpoch,
            spawnPromise: null,
            activated: false
        };

        try {
            // The folder exists in the world immediately. Its byte scan and
            // streaming copy share the same bounded local-ingest queue as
            // large individual files, so a TiB child never blocks the drop.
            pending.spawnPromise = Promise.resolve(entities.api.spawn('core:directory', {
                id: dirId,
                position,
                bob: this.bobImportedFiles,
                name: entry.name,
                origin: 'imported',
                children: [],
                owner: currentUser?.publicKey || null,
                expanded: false,
                preparing: true,
                transient: true,
                [PRESENTATION_EPOCH_FIELD]: presentationEpoch
            }, { placement: true }));
            this.pendingDirectorySpawns.set(dirId, pending);
            const entity = await pending.spawnPromise;

            if (this._destroyed && this._reloading) return entity || null;
            if (!entity || this._destroyed) {
                this._cleanupPendingDirectorySpawn(pending, entity);
                return null;
            }

            this._activatePendingDirectorySpawn(pending, entity);
            return entity;
        } catch (e) {
            if (this._destroyed && this._reloading) return null;
            console.error('[Files] Failed to spawn directory entity:', e);
            this._cleanupPendingDirectorySpawn(pending);
            return null;
        }
    }

    _adoptPendingDirectorySpawn(pending) {
        if (!pending?.spawnPromise || pending.activated || this._destroyed) return;
        void Promise.resolve(pending.spawnPromise).then((entity) => {
            if (this._destroyed || this.pendingDirectorySpawns.get(pending.dirId) !== pending) return;
            if (!entity) {
                this._cleanupPendingDirectorySpawn(pending);
                return;
            }
            this._activatePendingDirectorySpawn(pending, entity);
        }).catch((error) => {
            if (this._destroyed || this.pendingDirectorySpawns.get(pending.dirId) !== pending) return;
            console.error('[Files] Failed to restore pending directory entity spawn:', error);
            this._cleanupPendingDirectorySpawn(pending);
        });
    }

    _activatePendingDirectorySpawn(pending, entity) {
        if (this._destroyed || pending.activated ||
            this.pendingDirectorySpawns.get(pending.dirId) !== pending) return;
        pending.activated = true;
        this.pendingDirectorySpawns.delete(pending.dirId);
        this.grid.modules.get('core.spaces')?.api?.registerPendingEntity?.(entity.id);
        this._queueDirectoryIngest(
            pending.dirId,
            pending.entry,
            pending.spaceKey,
            pending.owner,
            pending.shareSpace,
            true,
            pending.presentationEpoch);
        this._emit('directory-preparing', {
            dirId: pending.dirId,
            name: pending.entry?.name
        });
    }

    _cleanupPendingDirectorySpawn(pending, entity = null) {
        if (this.pendingDirectorySpawns.get(pending.dirId) !== pending) return;
        this.pendingDirectorySpawns.delete(pending.dirId);
        this.grid.modules.get('core.spaces')?.api?.discardPendingEntity?.(pending.dirId);
        this.grid.modules.get('core.entities')?.api?.remove?.(entity?.id || pending.dirId);
    }

    _queueDirectoryIngest(dirId, entry, spaceKey, owner = null, shareSpace = null,
        skipReferenceSizedFiles = false, presentationEpoch = Date.now()) {
        if (this._destroyed || this.localIngests.has(dirId) || !entry) return;
        const ingest = {
            kind: 'directory',
            entry,
            spaceKey,
            owner,
            shareSpace,
            presentationEpoch,
            skipReferenceSizedFiles: skipReferenceSizedFiles === true,
            fileId: dirId,
            fileIds: [dirId],
            hash: null,
            state: 'queued',
            size: 0,
            receivedBytes: 0,
            total: 1,
            completedChunks: 0,
            availableChunks: 1,
            completedRanges: [],
            availableRanges: [[0, 0]],
            chunkSize: TRANSFER_CHUNK_BYTES,
            startedAt: Date.now(),
            updatedAt: Date.now(),
            controller: null,
            completedByPath: new Map(),
            rollbackCandidates: []
        };
        this.localIngests.set(dirId, ingest);
        this._emit('transfer-started', this._snapshotTransfer(ingest));
        void this._drainLocalIngestQueue();
    }

    _startDirectoryIngest(dirId, entry, ingest = this.localIngests.get(dirId)) {
        if (this._destroyed || !entry || !ingest || ingest.state !== 'queued') return;
        const controller = ingest.controller && !ingest.controller.signal?.aborted
            ? ingest.controller
            : new AbortController();
        const abortForLifecycle = () => controller.abort();
        this._lifecycleAbort.signal.addEventListener('abort', abortForLifecycle, { once: true });
        ingest.state = 'preparing';
        ingest.controller = controller;
        ingest.startedAt = Date.now();
        ingest.updatedAt = Date.now();
        this._emit('transfer-progress', this._snapshotTransfer(ingest));

        ingest.completedByPath = ingest.completedByPath instanceof Map
            ? ingest.completedByPath
            : new Map();
        ingest.rollbackCandidates = Array.isArray(ingest.rollbackCandidates)
            ? ingest.rollbackCandidates
            : [];
        let committed = false;
        const stats = ingest.stats || {
            files: 0,
            stored: 0,
            skipped: 0,
            referenceSkipped: 0,
            totalBytes: 0,
            completedBytes: 0,
            completedByPath: ingest.completedByPath,
            rollbackCandidates: ingest.rollbackCandidates
        };
        ingest.stats = stats;
        const onProgress = ({ loaded = 0, total = stats.totalBytes } = {}) => {
            if (controller.signal.aborted || this._destroyed) return;
            ingest.size = finiteNonNegative(total, stats.totalBytes);
            ingest.receivedBytes = Math.min(
                ingest.size,
                finiteNonNegative(loaded, stats.completedBytes));
            ingest.total = Math.max(1, Math.ceil(ingest.size / TRANSFER_CHUNK_BYTES));
            ingest.availableChunks = ingest.total;
            ingest.availableRanges = [[0, ingest.total - 1]];
            ingest.completedChunks = ingest.receivedBytes >= ingest.size && ingest.size > 0
                ? ingest.total
                : Math.min(ingest.total, Math.floor(ingest.receivedBytes / TRANSFER_CHUNK_BYTES));
            ingest.completedRanges = ingest.completedChunks > 0
                ? [[0, ingest.completedChunks - 1]]
                : [];
            ingest.updatedAt = Date.now();
            this._emit('transfer-progress', this._snapshotTransfer(ingest));
        };
        ingest.progressListener = onProgress;

        if (!ingest.workPromise) {
            const reportProgress = (progress) => ingest.progressListener?.(progress);
            ingest.workPromise = this._ingestDirectoryEntry(entry, stats, {
                signal: controller.signal,
                spaceKey: ingest.spaceKey,
                owner: ingest.owner,
                shareSpace: ingest.shareSpace,
                presentationEpoch: ingest.presentationEpoch,
                skipReferenceSizedFiles: ingest.skipReferenceSizedFiles === true,
                completedByPath: ingest.completedByPath,
                rollbackCandidates: ingest.rollbackCandidates,
                onProgress: reportProgress
            });
        }
        const workPromise = ingest.workPromise;
        void workPromise.then((children) => {
            if (controller.signal.aborted || this._destroyed) return;
            const entity = this.grid.modules.get('core.entities')?.api?.get?.(dirId);
            if (!entity) return;
            // The folder records the preference at drop time, even if the
            // user changes their default during a long directory ingest.
            if (entity.data.bob === false) disableImportedChildBobbing(children);
            entity.setChildren?.(children);
            if (!entity.setChildren) entity.data.children = children;
            entity.data.preparing = false;
            delete entity.data.transient;
            this.localIngests.delete(dirId);
            this.grid.modules.get('core.spaces')?.api?.commitPendingEntity?.(dirId);
            committed = true;
            console.log(`[Files] Prepared directory entity: ${entry.name} with ${stats.files} file(s)`);
            if (stats.referenceSkipped > 0) {
                const otherSkipped = Math.max(0, stats.skipped - stats.referenceSkipped);
                this.grid.modules.get('core.ui')?.api?.showNotification?.(
                    `${entry.name}: imported ${stats.stored}; skipped ${stats.referenceSkipped} ` +
                    `large file${stats.referenceSkipped === 1 ? '' : 's'} — drop ` +
                    `individually to reference${otherSkipped ? ` (${otherSkipped} other skipped)` : ''}`,
                    6000);
            } else if (stats.skipped > 0) {
                this.grid.modules.get('core.ui')?.api?.showNotification?.(
                    `${entry.name}: imported ${stats.stored} files, skipped ${stats.skipped}`, 4000);
            }
            this._emit('directory-spawned', {
                dirId,
                name: entry.name,
                childCount: children.length,
                fileCount: stats.files
            });
            this._emit('storage-changed', { reason: 'stored' });
        }).catch((error) => {
            if (controller.signal.aborted || this._destroyed) return;
            console.error('[Files] Directory ingest failed:', error);
        }).finally(() => {
            this._lifecycleAbort.signal.removeEventListener('abort', abortForLifecycle);
            if (ingest.progressListener === onProgress) ingest.progressListener = null;
            if (!committed && !this._destroyed) {
                for (const candidate of ingest.rollbackCandidates) {
                    this.blobsByHash.delete(candidate.hash);
                }
                void this._runBlobGC(ingest.rollbackCandidates, ingest)
                    .catch((error) => console.warn('[Files] Directory rollback failed:', error));
            }
            if (!this._destroyed) queueMicrotask(() => this._drainLocalIngestQueue());
            if (controller.signal.aborted || this._destroyed) return;
            if (this.localIngests.get(dirId) !== ingest) return;
            this.localIngests.delete(dirId);
            this.grid.modules.get('core.entities')?.api?.remove?.(dirId);
            this.grid.modules.get('core.ui')?.api?.showNotification?.(
                `Could not prepare ${entry.name || 'folder'} for storage`, 4000);
        });
    }

    // Recursively read a dropped OS directory into child metadata:
    // { cid, name, isDirectory, size, mimeType, hash, lastModified } for
    // files (bytes stored in the blob store), { cid, name, isDirectory,
    // children } for subdirectories.
    async _ingestDirectoryEntry(dirEntry, stats, options = {}) {
        if (options.signal?.aborted) {
            throw Object.assign(new Error('Directory ingest cancelled'), { name: 'AbortError' });
        }
        const entries = await this._readEntries(dirEntry);
        const children = [];
        for (const entry of entries) {
            if (options.signal?.aborted) {
                throw Object.assign(new Error('Directory ingest cancelled'), { name: 'AbortError' });
            }
            // Finder metadata is machine-local bookkeeping, not user content.
            // Importing it creates noisy missing-file records as soon as macOS
            // rewrites or removes the file, so omit it at the traversal edge.
            if (IGNORED_DIRECTORY_ENTRY_NAMES.has(entry.name)) continue;
            if (entry.isDirectory) {
                children.push({
                    cid: crypto.randomUUID(),
                    name: entry.name,
                    isDirectory: true,
                    ...(Number.isFinite(Number(options.presentationEpoch))
                        ? {
                            [PRESENTATION_EPOCH_FIELD]:
                                Math.max(0, Math.floor(Number(options.presentationEpoch)))
                        }
                        : {}),
                    children: await this._ingestDirectoryEntry(entry, stats, options)
                });
                continue;
            }
            const referencePath = entry.fullPath || null;
            const completed = referencePath
                ? options.completedByPath?.get?.(referencePath)
                : null;
            if (completed) {
                const resumed = { ...completed };
                if (resumed[PRESENTATION_EPOCH_FIELD] === undefined
                    && Number.isFinite(Number(options.presentationEpoch))) {
                    resumed[PRESENTATION_EPOCH_FIELD] = Math.max(
                        0,
                        Math.floor(Number(options.presentationEpoch))
                    );
                }
                if (!resumed.shareCapability && this._isValidHash(resumed.hash)) {
                    resumed.shareCapability = await this._createShareCapability(
                        resumed.hash, options.owner, options.shareSpace);
                    options.completedByPath?.set?.(referencePath, { ...resumed });
                }
                const size = finiteNonNegative(completed.size, 0);
                stats.files++;
                stats.stored++;
                stats.totalBytes += size;
                stats.completedBytes += size;
                children.push(resumed);
                options.onProgress?.({ loaded: stats.completedBytes, total: stats.totalBytes });
                continue;
            }
            const file = await new Promise((resolve) => entry.file(resolve, () => resolve(null)));
            if (!file) {
                stats.skipped++;
                continue;
            }
            stats.files++;
            const fileSize = finiteNonNegative(file.size, 0);
            stats.totalBytes += fileSize;
            options.onProgress?.({ loaded: stats.completedBytes, total: stats.totalBytes });
            if (options.skipReferenceSizedFiles === true &&
                this.policy.referenceLargeLocalFiles === true &&
                fileSize >= this.policy.localReferenceThresholdBytes) {
                stats.skipped++;
                stats.referenceSkipped = finiteNonNegative(stats.referenceSkipped, 0) + 1;
                stats.completedBytes += fileSize;
                options.onProgress?.({ loaded: stats.completedBytes, total: stats.totalBytes });
                continue;
            }
            let stored = null;
            try {
                stored = await this._storeFileBlob(file, {
                    origin: 'owned',
                    spaceKey: options.spaceKey || this._getCurrentSpaceKey(),
                    referenceEligible: false
                }, ({ loaded = 0 } = {}) => {
                    options.onProgress?.({
                        loaded: stats.completedBytes + finiteNonNegative(loaded, 0),
                        total: stats.totalBytes
                    });
                }, options.signal);
            } catch (error) {
                if (options.signal?.aborted || error?.name === 'AbortError') throw error;
                // A directory is a collection, not a transaction. One source
                // disappearing must not orphan every successfully prepared
                // sibling; count it in the existing skipped-file result.
                console.warn(`[Files] Skipped ${file.name || 'directory child'}:`, error?.message || error);
            }
            stats.completedBytes += fileSize;
            options.onProgress?.({ loaded: stats.completedBytes, total: stats.totalBytes });
            const hash = typeof stored === 'string' ? stored : stored?.hash;
            if (!hash) {
                stats.skipped++;
                continue;
            }
            if (stored?.rollbackToken) {
                options.rollbackCandidates?.push?.({
                    hash,
                    rollbackToken: stored.rollbackToken
                });
            }
            const mimeType = resolveMimeType(file.type, file.name);
            const modelUpAxis = getDefaultModelUpAxis(mimeType, file.name);
            const child = {
                cid: crypto.randomUUID(),
                name: file.name,
                isDirectory: false,
                size: file.size,
                mimeType,
                ...(modelUpAxis ? { modelUpAxis } : {}),
                hash,
                owner: options.owner || null,
                ...(Number.isFinite(Number(options.presentationEpoch))
                    ? {
                        [PRESENTATION_EPOCH_FIELD]:
                            Math.max(0, Math.floor(Number(options.presentationEpoch)))
                    }
                    : {}),
                lastModified: file.lastModified
            };
            child.shareCapability = await this._createShareCapability(
                hash, options.owner, options.shareSpace);
            children.push(child);
            if (referencePath) options.completedByPath?.set?.(referencePath, { ...child });
            stats.stored++;
        }
        return children;
    }

    async _readEntries(dirEntry) {
        return new Promise((resolve) => {
            const reader = dirEntry.createReader();
            const entries = [];

            const readBatch = () => {
                reader.readEntries((results) => {
                    if (results.length === 0) {
                        resolve(entries);
                    } else {
                        entries.push(...results);
                        readBatch(); // readEntries returns batches of ~100
                    }
                }, () => resolve(entries));
            };

            readBatch();
        });
    }

    // Hash a File/Blob and either persist a managed copy or, when the explicit
    // desktop-only policy applies, register a private reference to the
    // original path. Returns { hash, storageKind }; paths never leave the
    // Electron/storage boundary or enter entity manifests.
    async _storeFileBlob(file, meta = {}, onProgress = null, signal = null) {
        const storage = this.grid.modules.get('core.storage');

        const referenceRequested = meta.referenceEligible === true &&
            this.policy.referenceLargeLocalFiles === true &&
            finiteNonNegative(file?.size, 0) >= this.policy.localReferenceThresholdBytes;
        if (referenceRequested) {
            const supported = storage?.api?.canReferenceLocalFile?.(file, meta) === true;
            if (!supported || typeof storage?.api?.referenceBlob !== 'function') {
                throw new Error(
                    'Referencing original files is available only in the Grid desktop app. ' +
                    'Turn off “Reference large files in place” to import a managed copy.');
            }
            try {
                const result = await storage.api.referenceBlob(file, meta, onProgress, signal);
                const hash = typeof result === 'string' ? result : result?.hash;
                if (!hash) throw new Error(`Could not reference ${file.name || 'the selected file'}`);
                const storageKind = result?.storageKind || result?.storageMode || 'reference';
                this.blobsByHash.delete(hash);
                return {
                    hash,
                    storageKind,
                    size: result?.size ?? file.size,
                    created: result?.created === true,
                    rollbackToken: result?.rollbackToken || null
                };
            } catch (error) {
                if (!signal?.aborted && error?.name !== 'AbortError') {
                    storage?.api?.cancelLocalFileReference?.(file, meta);
                }
                throw error;
            }
        }

        try {
            // The server streams the upload and hashes incrementally. This avoids
            // allocating the entire File in the renderer (the old arrayBuffer()
            // path made multi-gigabyte drops an OOM hazard).
            if (storage?.api?.storeBlob) {
                const result = await storage.api.storeBlob(file, meta, onProgress, signal);
                const hash = typeof result === 'string' ? result : result?.hash;
                if (hash) {
                    this.blobsByHash.delete(hash);
                    return {
                        hash,
                        storageKind: 'copy',
                        size: result?.size ?? file.size,
                        created: result?.created === true,
                        rollbackToken: result?.rollbackToken || null
                    };
                }
                console.warn(`[Files] Failed to stream blob for ${file.name || 'file'}`);
                return null;
            }

            // Backward-compatible fallback for an older storage backend.
            const hash = await this._computeFileHash(file, signal);
            if (!hash) return null;
            if (signal?.aborted) return null;
            const ok = await storage?.api?.saveBlob?.(hash, file, meta, onProgress, signal);
            if (ok) this.blobsByHash.delete(hash);
            else {
                this.blobsByHash.set(hash, file);
                console.warn(`[Files] Failed to persist blob for ${file.name || 'file'}`);
            }
            return {
                hash,
                storageKind: 'copy',
                size: file.size,
                created: false,
                rollbackToken: null
            };
        } finally {
            // Even when reference mode is disabled or the file is below its
            // threshold, Electron 28 captured a trusted path before the Grid
            // drop handler. Release it after the managed-copy path finishes so
            // large directory drops cannot fill the bounded grant queue.
            if (!signal?.aborted) storage?.api?.releaseLocalFileReference?.(file, meta);
        }
    }

    async _computeFileHash(file, signal = null) {
        try {
            if (signal?.aborted) return null;
            const buffer = await file.arrayBuffer();
            if (signal?.aborted) return null;
            const hashBuffer = await crypto.subtle.digest('SHA-256', buffer);
            if (signal?.aborted) return null;
            return Array.from(new Uint8Array(hashBuffer))
                .map(b => b.toString(16).padStart(2, '0'))
                .join('');
        } catch (e) {
            console.warn('[Files] Failed to compute file hash:', e);
            return null;
        }
    }

    // Get file blob for local files (falls back to the hash cache so
    // downloaded copies of the same content are shared across entities)
    getFileBlob(fileId) {
        const fileData = this.files.get(fileId);
        if (fileData?.blob) {
            // Electron's legacy File object carries a private absolute `path`.
            // Public module APIs need the bytes, not filesystem authority, so
            // return a path-free Blob view rather than the native File object.
            return new Blob([fileData.blob], { type: fileData.blob.type || '' });
        }

        const entity = this.grid.modules.get('core.entities')?.api?.get?.(fileId);
        const hash = entity?.data?.hash;
        const cached = (hash && this.blobsByHash.get(hash)) || null;
        return cached && typeof cached.path === 'string'
            ? new Blob([cached], { type: cached.type || '' })
            : cached;
    }

    // Resolve the bytes for a file entity: memory first, then the persistent
    // blob store (bytes held before a restart). Blobs from the store come
    // back as application/octet-stream, so re-type them from the entity's
    // metadata — otherwise browsers download previews instead of showing them.
    // `meta` ({ hash, mimeType }) lets an entity resolve its own bytes even
    // before it's registered in the entity registry (mid-onCreate).
    async ensureBlob(fileId, meta = null) {
        const fileData = this.files.get(fileId);
        const entity = this.grid.modules.get('core.entities')?.api?.get?.(fileId);
        const hash = entity?.data?.hash || fileData?.hash || meta?.hash || null;
        const mimeType = entity?.data?.mimeType || fileData?.mimeType || meta?.mimeType || null;
        const storage = this.grid.modules.get('core.storage');
        const localStatus = hash
            ? await storage?.api?.getBlobStatus?.(hash)
            : null;
        const referenced = localStatus?.referenced === true &&
            localStatus?.storageKind === 'reference';

        // A viewer may need a short-lived Blob for a small referenced file,
        // but it must never become a provider cache. Otherwise later P2P reads
        // would bypass the backend's path fingerprint checks after the source
        // is moved or modified.
        if (referenced && hash) this.blobsByHash.delete(hash);

        let blob = !referenced && (fileData?.blob || (hash && this.blobsByHash.get(hash))) || null;

        if (blob) {
            try {
                // Old sessions may still hold File-backed Blob views (even
                // new Blob([file]) retains the backing file). A bounded read
                // detects a stale source before an object URL fails to fetch.
                await blob.slice(0, Math.min(1, blob.size)).arrayBuffer();
            } catch {
                if (fileData?.blob === blob) fileData.blob = null;
                if (hash && this.blobsByHash.get(hash) === blob) this.blobsByHash.delete(hash);
                blob = null;
            }
        }

        if (!blob && hash) {
            blob = await storage?.api?.loadBlob?.(hash);
        }
        if (!blob) return null;

        if (mimeType && blob.type !== mimeType) {
            blob = new Blob([blob], { type: mimeType });
        }
        if (hash && !referenced) {
            this.blobsByHash.set(hash, blob);
        }
        return typeof blob.path === 'string'
            ? new Blob([blob], { type: blob.type || mimeType || '' })
            : blob;
    }

    // Open locally held bytes with the same semantics as a world FileEntity.
    // Keep browser-decoded media/PDF types, but display active document source
    // as plain text: blob windows share Grid's origin even with noopener.
    // Stream very large files so the renderer never owns a giant Blob.
    async openLocalFile(meta) {
        if (!this._isValidHash(meta?.hash)) return false;
        const available = await this.hasBlobFor(meta.hash);
        if (!available) return false;
        const size = await this.getAuthoritativeFileSize(null, meta);
        if (Number(size) >= DIRECT_LOCAL_OPEN_URL_MIN_BYTES) {
            const directUrl = this.getBlobUrl(meta.hash, {
                // Resolve the name before filtering. Passing it onward could
                // turn an octet-stream fallback back into an active type.
                mimeType: safeFileOpenContentType(resolveMimeType(meta.mimeType, meta.name))
            });
            if (!directUrl) return false;
            window.open(directUrl, '_blank', 'noopener');
            return true;
        }

        const blob = await this.ensureBlob(null, meta);
        if (!blob) return false;
        // Rewrap only the outgoing view. In-world consumers and cached bytes
        // retain their original type (for example SVG image previews).
        const openBlob = new Blob([blob], { type: safeFileOpenContentType(blob.type) });
        window.open(URL.createObjectURL(openBlob), '_blank', 'noopener');
        return true;
    }

    // Get file metadata
    getFileInfo(fileId) {
        const file = this.files.get(fileId);
        if (!file) return null;
        const {
            blob: _blob,
            entry: _entry,
            controller: _controller,
            sourcePath: _sourcePath,
            path: _path,
            referenceEligible: _referenceEligible,
            referencePath: _referencePath,
            referenceGrantId: _referenceGrantId,
            referenceCaptureKey: _referenceCaptureKey,
            preparedStorage: _preparedStorage,
            spawnPromise: _spawnPromise,
            spawnAdopted: _spawnAdopted,
            ...metadata
        } = file;
        try {
            return structuredClone(metadata);
        } catch {
            return { ...metadata };
        }
    }

    // Component runtimes register stable, path-free manifests so the existing
    // transfer/provider pipeline can address assets without media payloads in
    // object snapshots. Runtime-only values and native path authority are
    // deliberately stripped at this boundary.
    registerAssetReference(referenceId, manifest) {
        const normalized = this._normalizeAssetReferenceManifest(referenceId, manifest);
        if (!normalized || !this._registerAssetReferenceFile(normalized)) return false;
        this.assetReferences.set(normalized.referenceId, normalized);
        return true;
    }

    unregisterAssetReference(referenceId) {
        if (typeof referenceId !== 'string' || !referenceId) return false;
        const removed = this.assetReferences.delete(referenceId);
        if (this.autoDownloadQueue.get(referenceId)?.admission) {
            void this.cancelTransfer(referenceId);
        }
        const tracked = this.files.get(referenceId);
        if (tracked?.assetReference === true && tracked.referenceId === referenceId) {
            this.files.delete(referenceId);
            return true;
        }
        return removed;
    }

    _normalizeAssetReferenceManifest(referenceId, manifest) {
        if (typeof referenceId !== 'string' || referenceId.length < 1 ||
            referenceId.length > 512 || !manifest || typeof manifest !== 'object' ||
            Array.isArray(manifest)) return null;
        let normalized;
        try {
            const json = JSON.stringify(manifest, (key, value) => {
                if (ASSET_REFERENCE_PRIVATE_KEYS.has(key)) return undefined;
                if (['function', 'symbol', 'bigint'].includes(typeof value)) return undefined;
                return value;
            });
            normalized = JSON.parse(json);
        } catch {
            return null;
        }
        if (!normalized || typeof normalized !== 'object' || Array.isArray(normalized) ||
            !this._isValidHash(normalized.hash)) return null;
        normalized.referenceId = referenceId;
        normalized.id = referenceId;
        normalized.assetReference = true;
        normalized.name = typeof normalized.name === 'string' && normalized.name
            ? normalized.name
            : 'Component asset';
        normalized.mimeType = typeof normalized.mimeType === 'string'
            ? normalized.mimeType
            : 'application/octet-stream';
        // Some legacy/plugin manifests know the content hash but predate a
        // persisted byte count. Preserve that distinction so recovery can hash
        // candidates of any size instead of treating the file as zero bytes.
        normalized.size = optionalFileSize(normalized.size);
        return normalized;
    }

    _registerAssetReferenceFile(manifest) {
        const referenceId = manifest?.referenceId;
        if (!referenceId || !this._isValidHash(manifest?.hash)) return false;
        const existing = this.files.get(referenceId);
        if (existing && existing.assetReference !== true) {
            if (existing.hash === manifest.hash) return true;
            console.warn(`[Files] Asset reference ${referenceId} conflicts with a tracked file ID`);
            return false;
        }
        this.files.set(referenceId, { ...(existing || {}), ...manifest });
        return true;
    }

    _collectComponentAssetReferences() {
        const manifests = new Map(this.assetReferences);
        const collected = this.grid.modules.get('core.components')?.api
            ?.collectAssetReferences?.({ activeOnly: true });
        const entries = collected instanceof Map
            ? [...collected.entries()].map(([referenceId, manifest]) => ({ referenceId, manifest }))
            : Array.isArray(collected) ? collected : [];
        for (const entry of entries) {
            const manifest = entry?.manifest && typeof entry.manifest === 'object'
                ? entry.manifest
                : entry;
            const referenceId = entry?.referenceId || manifest?.referenceId || manifest?.id;
            const normalized = this._normalizeAssetReferenceManifest(referenceId, manifest);
            if (normalized) manifests.set(referenceId, normalized);
        }
        // Stable references collected from active configuration are derived,
        // not permanent file records. Drop any that disappeared so a removed
        // component neither pins a blob nor remains an authorized transfer ID.
        for (const [fileId, tracked] of this.files) {
            if (tracked?.assetReference === true && !manifests.has(fileId)) {
                this.files.delete(fileId);
            }
        }
        return manifests;
    }

    // Do we hold (or persistently store) the bytes for this content hash?
    async hasBlobFor(hash) {
        if (!hash) return false;
        if (this.blobsByHash.has(hash)) return true;
        const storage = this.grid.modules.get('core.storage');
        if (await storage?.api?.hasBlob?.(hash)) return true;
        // Retained originals are guarded by descriptor fingerprints. macOS can
        // change ctime for metadata-only operations, and restoring the exact
        // bytes at the same path can legitimately change the inode. Re-hash
        // only this already-authorized source through the bounded backend path
        // before deciding the content must come from a peer.
        const revalidated = await storage?.api?.revalidateBlobReference?.(hash);
        return revalidated?.available === true;
    }

    async getLocalStorageStatus(hash) {
        if (!this._isValidHash(hash)) {
            return { storageKind: 'missing', available: false, referenced: false, broken: false };
        }
        const status = await this.grid.modules.get('core.storage')?.api?.getBlobStatus?.(hash);
        if (status?.referenced || status?.available) {
            if (status.referenced) this.blobsByHash.delete(hash);
            return status;
        }
        if (this.blobsByHash.has(hash)) {
            return { storageKind: 'memory', available: true, referenced: false, broken: false };
        }
        if (status) return status;
        const available = await this.hasBlobFor(hash);
        return {
            storageKind: available ? 'copy' : 'missing',
            available,
            referenced: false,
            broken: false
        };
    }

    // Inventory items can be placed into a different space long after they
    // were captured. Rebind locally held bytes to that destination so the
    // downloader becomes an authenticated provider there; a capability from
    // some other space is never silently reused.
    async prepareManifestForCurrentSpace(manifest) {
        if (!manifest || typeof manifest !== 'object') return manifest;
        const currentUser = this.grid.modules.get('core.users')?.api?.getCurrentUser?.();
        const owner = currentUser?.publicKey || null;
        const space = this._getTransferSpaceBinding();

        const prepareAssetManifest = async (item) => {
            if (!item || typeof item !== 'object') return item;
            const prepared = { ...item };
            if (!this._isValidHash(prepared.hash)) {
                delete prepared.shareCapability;
                return prepared;
            }

            if (owner && space && await this.hasBlobFor(prepared.hash)) {
                prepared.owner = owner;
                const capability = await this._createShareCapability(prepared.hash, owner, space);
                if (capability) prepared.shareCapability = capability;
                else delete prepared.shareCapability;
                return prepared;
            }

            // Preserve a remote provider's grant only when it already binds
            // this exact destination. Otherwise the item remains a visible,
            // unavailable placeholder instead of forging redistribution.
            const validExisting = prepared.owner && space &&
                await this._verifyShareCapability(
                    prepared, prepared.hash, prepared.owner, space);
            if (!validExisting) delete prepared.shareCapability;
            return prepared;
        };

        const prepareComponentTree = async (value, seen = new WeakMap()) => {
            if (!value || typeof value !== 'object') return value;
            if (seen.has(value)) return seen.get(value);
            if (Array.isArray(value)) {
                const list = [];
                seen.set(value, list);
                for (const child of value) list.push(await prepareComponentTree(child, seen));
                return list;
            }
            const prepared = await prepareAssetManifest(value);
            seen.set(value, prepared);
            // Capabilities are signed opaque data. Recurse through authored
            // component properties, but never reinterpret a capability's own
            // nested hash as another asset manifest.
            for (const [key, child] of Object.entries(value)) {
                if (key === 'shareCapability' || !child || typeof child !== 'object') continue;
                prepared[key] = await prepareComponentTree(child, seen);
            }
            return prepared;
        };

        const prepare = async (item) => {
            if (!item || typeof item !== 'object') return item;
            let prepared;
            if (Array.isArray(item.children)) {
                prepared = { ...item, children: [] };
                for (const child of item.children) prepared.children.push(await prepare(child));
                if (owner) prepared.owner = owner;
                delete prepared.shareCapability;
            } else {
                prepared = await prepareAssetManifest(item);
            }
            if (Array.isArray(item.components)) {
                prepared.components = await prepareComponentTree(item.components);
            }
            return prepared;
        };

        return await prepare(manifest);
    }

    getBlobUrl(hash, options = {}) {
        if (!this._isValidHash(hash)) return null;
        const namedType = options.mimeType || options.name || options.downloadName
            ? resolveMimeType(options.mimeType, options.name || options.downloadName || '')
            : null;
        return this.grid.modules.get('core.storage')?.api?.getBlobUrl?.(hash, {
            ...options,
            ...(namedType ? { mimeType: namedType } : {})
        }) || null;
    }

    // Remove file from tracking
    removeFile(fileId) {
        const ingest = this.localIngests.get(fileId);
        const fileData = this.files.get(fileId);
        const preparedStorage = fileData?.preparedStorage || null;
        if (ingest) {
            ingest.state = 'cancelled';
            ingest.controller?.abort?.();
            this.localIngests.delete(fileId);
            queueMicrotask(() => this._drainLocalIngestQueue());
        }
        if (ingest?.kind !== 'directory' && fileData?.blob) {
            this.grid.modules.get('core.storage')?.api?.cancelLocalFileReference?.(
                fileData.blob, {
                    referencePath: fileData.referencePath || null,
                    referenceGrantId: fileData.referenceGrantId || null,
                    referenceCaptureKey: fileData.referenceCaptureKey || null
                });
        }
        this.grid.modules.get('core.spaces')?.api?.discardPendingEntity?.(fileId);
        this.files.delete(fileId);
        this._scheduleStorageRollback(preparedStorage, ingest);
    }

    // Rename a tracked file (entity data is updated by the caller; this
    // keeps transfer manifests and file lookups consistent).
    renameFile(fileId, name) {
        const fileData = this.files.get(fileId);
        if (fileData) fileData.name = name;
        this._emit('file-renamed', { fileId, name });
    }

    // --- Peer file transfer (manifest-based, fetched on demand) ---
    _setupTransferHandlers() {
        const network = this.grid.modules.get('core.network');
        if (!network?.api?.on) {
            console.warn('[Files] Network unavailable, peer file transfer disabled');
            return;
        }

        // Foreign-emitter handlers are retained for exact teardown on reload.
        this._transferHandlers = {};

        // Provider side: advertise the manifest, then serve one requested chunk
        // at a time. The pull protocol is deliberate backpressure: even a 1 TiB
        // file cannot fill the WebSocket send queue or renderer heap.
        this._transferHandlers['file-fetch-request'] = async (data) => {
            const message = this._unwrapSignedTransferMessage(data);
            const { requestId, hash } = message.payload;
            const { fromPeerId, signer } = message;
            if (!this._isValidRequestId(requestId) || !this._isValidHash(hash)) return;
            if (!this._isAuthenticatedTransferPeer(message)) return;
            if (this._isBlockedTransferPeer(fromPeerId, signer)) return;

            const net = this.grid.modules.get('core.network');
            if (!net?.api?.sendSignedToPeer) return;
            const respond = (payload) => this._sendSignedTransferPayload(
                fromPeerId, 'file-fetch-response', { requestId, ...payload });

            if (!this._checkUploadRequestRate(signer)) {
                await respond({ ok: false, reason: 'too many file requests; try again shortly' });
                return;
            }
            if (this.activeUploads.has(requestId)) {
                await respond({ ok: false, reason: 'duplicate transfer request' });
                return;
            }
            const spaceBinding = this._normalizeTransferSpaceBinding(message.payload.space);
            const avatar = message.payload.purpose === 'avatar';
            const authorize = (size) => avatar
                ? this._authorizeAvatarUpload(hash, signer, spaceBinding, size)
                : this._authorizeUploadHash(hash, signer, spaceBinding);
            if (!spaceBinding ||
                !(await authorize())) {
                await respond({ ok: false, reason: 'content not available on this peer' });
                return;
            }
            const activeForPeer = [...this.activeUploads.values()]
                .filter((upload) => !upload.cancelled && upload.peerPublicKey === signer)
                .length;
            if (this.activeUploads.size >= MAX_ACTIVE_UPLOADS ||
                activeForPeer >= MAX_ACTIVE_UPLOADS_PER_PEER) {
                await respond({ ok: false, reason: 'provider upload limit reached; try again shortly' });
                return;
            }

            const size = await this._getBlobSize(hash);
            if (!Number.isFinite(size) || size < 0) {
                await respond({ ok: false, reason: 'content not available on this peer' });
                return;
            }

            // The manifest/blob may have changed while storage was queried.
            if (this.activeUploads.has(requestId)) {
                await respond({ ok: false, reason: 'duplicate transfer request' });
                return;
            }
            if (this._destroyed || this._isBlockedTransferPeer(fromPeerId, signer) || !(await authorize(size))) {
                await respond({ ok: false, reason: 'content not available on this peer' });
                return;
            }
            if (this.activeUploads.size >= MAX_ACTIVE_UPLOADS ||
                [...this.activeUploads.values()].filter((upload) =>
                    !upload.cancelled && upload.peerPublicKey === signer).length >=
                    MAX_ACTIVE_UPLOADS_PER_PEER) {
                await respond({ ok: false, reason: 'provider upload limit reached; try again shortly' });
                return;
            }

            const total = Math.max(1, Math.ceil(size / TRANSFER_CHUNK_BYTES));
            const haveRanges = this._normalizeRanges(message.payload.haveRanges, total);
            const now = Date.now();
            const upload = {
                requestId,
                hash,
                fromPeerId,
                peerPublicKey: signer,
                spaceBinding,
                avatar,
                size,
                total,
                chunkSize: TRANSFER_CHUNK_BYTES,
                haveRanges,
                servedSet: new Set(),
                remainingByteBudget: Math.max(
                    0,
                    size - this._byteCountForChunkRanges(
                        haveRanges, total, TRANSFER_CHUNK_BYTES, size)),
                createdAt: now,
                lastAuthorizedAt: now,
                cancelled: false,
                inFlight: false,
                timer: null
            };
            this.activeUploads.set(requestId, upload);
            this._armUploadTimeout(upload);
            const sent = await respond({
                ok: true, size, total, chunkSize: TRANSFER_CHUNK_BYTES
            });
            if (!sent) {
                upload.cancelled = true;
                clearTimeout(upload.timer);
                this.activeUploads.delete(requestId);
            }
        };

        this._transferHandlers['file-fetch-chunk-request'] = async (data) => {
            const upload = this.activeUploads.get(data?.requestId);
            const fromPeerId = data?.fromPeerId;
            const seq = Number(data?.seq);
            if (!upload || upload.cancelled || upload.inFlight ||
                fromPeerId !== upload.fromPeerId ||
                !Number.isSafeInteger(seq) || seq < 0 || seq >= upload.total ||
                this._rangeContains(upload.haveRanges, seq) ||
                upload.servedSet.has(seq)) return;

            // Blocking is immediate. Space/manifest authorization is refreshed
            // frequently during long transfers so a revoked visit or removed
            // share stops disclosure instead of running for hours.
            if (this._isBlockedTransferPeer(upload.fromPeerId, upload.peerPublicKey)) {
                this._cancelUpload(upload);
                return;
            }
            if (upload.avatar || Date.now() - (upload.lastAuthorizedAt || 0) >= UPLOAD_REAUTHORIZE_MS) {
                const authorized = upload.avatar
                    ? this._authorizeAvatarUpload(upload.hash, upload.peerPublicKey, upload.spaceBinding, upload.size)
                    : await this._authorizeUploadHash(upload.hash, upload.peerPublicKey, upload.spaceBinding);
                if (this.activeUploads.get(upload.requestId) !== upload || upload.cancelled) return;
                if (!authorized) {
                    this._cancelUpload(upload);
                    return;
                }
                upload.lastAuthorizedAt = Date.now();
            }

            const expectedBytes = this._chunkByteLength(
                seq, upload.total, upload.chunkSize, upload.size);
            if (expectedBytes > upload.remainingByteBudget) {
                upload.cancelled = true;
                clearTimeout(upload.timer);
                this.activeUploads.delete(upload.requestId);
                return;
            }

            upload.inFlight = true;
            this._armUploadTimeout(upload);
            try {
                const bytes = await this._readBlobChunk(
                    upload.hash, seq, upload.chunkSize, upload.size);
                if (!bytes) throw new Error('content became unavailable');
                if (bytes.byteLength !== expectedBytes) throw new Error('provider chunk size mismatch');
                if (upload.cancelled) return;
                if (upload.avatar && !this._authorizeAvatarUpload(
                    upload.hash, upload.peerPublicKey, upload.spaceBinding, upload.size)) {
                    this._cancelUpload(upload);
                    return;
                }
                const policy = privacy(this.grid);
                const limit = policy?.settings.upload;
                if (limit) {
                    await this._paceUpload(upload, bytes.byteLength, limit);
                }
                if (upload.cancelled || this._destroyed || policy?.blocked(upload.peerPublicKey)) return;
                if (policy && !upload.avatar && (!policy.settings.redistribution || limit)
                    && !await this._authorizeUploadHash(upload.hash, upload.peerPublicKey, upload.spaceBinding)) {
                    this._cancelUpload(upload);
                    return;
                }
                if (upload.cancelled || (upload.avatar && !this._authorizeAvatarUpload(
                    upload.hash, upload.peerPublicKey, upload.spaceBinding, upload.size))) return;
                const encoded = this._bytesToBase64(bytes);
                const sent = await this._sendSignedTransferPayload(fromPeerId, 'file-fetch-chunk', {
                    requestId: upload.requestId,
                    seq,
                    total: upload.total,
                    chunkSize: upload.chunkSize,
                    data: encoded
                });
                if (!sent) throw new Error('requester is offline');
                upload.servedSet.add(seq);
                upload.remainingByteBudget = Math.max(
                    0, upload.remainingByteBudget - bytes.byteLength);
                this._recordTransferBytes('upload', bytes.byteLength, encoded.length);
            } catch (error) {
                if (!upload.cancelled) {
                    await this._sendSignedTransferPayload(fromPeerId, 'file-fetch-response', {
                        requestId: upload.requestId,
                        ok: false,
                        reason: error?.message || 'provider read failed'
                    });
                }
            } finally {
                upload.inFlight = false;
                this._armUploadTimeout(upload);
            }
        };

        this._transferHandlers['file-fetch-cancel'] = (data) => {
            const message = this._unwrapSignedTransferMessage(data);
            const upload = this.activeUploads.get(message.payload.requestId);
            if (upload && this._isAuthenticatedTransferPeer(
                message, upload.peerPublicKey, upload.fromPeerId)) {
                this._cancelUpload(upload);
            }
        };

        this._transferHandlers['file-fetch-response'] = async (data) => {
            const message = this._unwrapSignedTransferMessage(data);
            const payload = message.payload;
            const session = this._providerSessionForRequest(payload.requestId);
            const transfer = session?.transfer;
            if (!transfer || !session) return;
            if (!this._isAuthenticatedTransferPeer(
                message, session.provider, session.providerPeerId)) return;
            if (!this._checkAvatarTransfer(transfer)) return;
            if (this._recordedProviderIsBlocked(transfer)) {
                this._failTransfer(transfer.requestId, 'provider is blocked');
                return;
            }
            if (this._isBlockedTransferPeer(message.fromPeerId, message.signer)) {
                await this._retireProviderSession(
                    transfer, session, 'provider is blocked', { replenish: true });
                return;
            }
            if (!payload.ok) {
                const reason = payload.reason || 'provider declined';
                await this._retireProviderSession(
                    transfer, session, reason, { replenish: true });
                return;
            }
            await this._queueProviderManifest(transfer, session, payload);
        };

        this._transferHandlers['file-fetch-chunk'] = async (data) => {
            const message = this._unwrapSignedTransferMessage(data);
            const payload = message.payload;
            const session = this._providerSessionForRequest(payload?.requestId);
            const transfer = session?.transfer;
            if (!transfer || !session || transfer.state !== 'downloading') return;
            if (!this._isAuthenticatedTransferPeer(
                message, session.provider, session.providerPeerId)) return;
            if (!this._checkAvatarTransfer(transfer)) return;
            if (this._recordedProviderIsBlocked(transfer)) {
                this._failTransfer(transfer.requestId, 'provider is blocked');
                return;
            }
            if (this._isBlockedTransferPeer(message.fromPeerId, message.signer)) {
                await this._retireProviderSession(
                    transfer, session, 'provider is blocked', { replenish: true });
                return;
            }
            const seq = Number(payload.seq);
            const requestedSeq = session.legacy ? transfer.requestedSeq : session.requestedSeq;
            if (!Number.isSafeInteger(seq) || seq < 0 ||
                (transfer.total && seq >= transfer.total) || transfer.receivedSet.has(seq) ||
                requestedSeq === null || seq !== requestedSeq ||
                (!session.legacy && transfer.inFlightSeqs?.get(seq) !== session.requestId)) return;

            const total = transfer.total || Number(payload.total);
            const chunkSize = transfer.chunkSize || Number(payload.chunkSize) || TRANSFER_CHUNK_BYTES;
            const expected = transfer.size === 0
                ? 0
                : Math.min(chunkSize, Math.max(0, transfer.size - seq * chunkSize));
            if (!this._isExpectedBase64Chunk(payload.data, expected)) {
                await this._retireProviderSession(
                    transfer, session, `invalid chunk ${seq}`, { replenish: true });
                return;
            }
            let bytes;
            try {
                bytes = this._base64ToBytes(payload.data);
            } catch {
                await this._retireProviderSession(
                    transfer, session, `invalid chunk ${seq}`, { replenish: true });
                return;
            }
            if (bytes.byteLength !== expected) {
                await this._retireProviderSession(
                    transfer, session, `invalid chunk ${seq}`, { replenish: true });
                return;
            }
            const storage = this.grid.modules.get('core.storage');
            if (storage?.api?.savePartialChunk) {
                const save = () => storage.api.savePartialChunk(
                    transfer.hash,
                    seq,
                    bytes,
                    {
                        total,
                        size: transfer.size,
                        chunkSize,
                        session: transfer.partialSession,
                        origin: transfer.storageOrigin || 'remote',
                        spaceKey: transfer.spaceKey
                    },
                    null,
                    transfer.controller?.signal
                );
                let saved = await (transfer.pendingWrite = save());
                if (saved?.status === 409 &&
                    this._providerSessionIsActive(transfer, session) &&
                    transfer.state === 'downloading') {
                    // Two renderers sharing one local backend can both observe
                    // "no partial" before either writes chunk zero. The first
                    // write establishes the durable session. The loser must not
                    // adopt that cancellable token: it observes the winner until
                    // the blob is published or the partial is released.
                    const partial = await storage.api.getPartial?.(transfer.hash);
                    const compatible = partial &&
                        partial.total === total &&
                        partial.size === transfer.size &&
                        partial.chunkSize === chunkSize &&
                        typeof partial.session === 'string' &&
                        partial.session !== transfer.partialSession;
                    if (compatible &&
                        this._providerSessionIsActive(transfer, session) &&
                        transfer.state === 'downloading') {
                        // A different renderer owns the durable partial. Stop
                        // every seeder before observing it so this aggregate
                        // cannot keep producing losing writes in parallel.
                        void this._cancelAllProviderSessions(transfer);
                        const outcome = await this._observeCompetingPartial(
                            transfer,
                            { total, size: transfer.size, chunkSize },
                            partial
                        );
                        if (outcome === 'available') {
                            try {
                                await this._completeTransfer(transfer.requestId, {
                                    alreadyStored: true
                                });
                            } catch (error) {
                                this._failTransfer(
                                    transfer.requestId,
                                    error?.message || 'failed to use completed local file'
                                );
                            }
                            return;
                        }
                        if (outcome === 'released') {
                            await this._restartTransferAfterCompetingPartial(transfer);
                            return;
                        }
                        if (outcome === 'conflict') {
                            this._failTransfer(
                                transfer.requestId,
                                'local partial metadata changed during download');
                            return;
                        }
                        if (outcome === 'retired') return;
                    }
                }
                if (!saved || saved.error) {
                    // A pause/cancel/failure may have replaced this transfer
                    // while the durable write was pending. Do not mutate the
                    // retired object or fail a newer transfer for the hash.
                    if (this._providerSessionIsActive(transfer, session) &&
                        transfer.state === 'downloading') {
                        this._failTransfer(
                            transfer.requestId,
                            saved?.error || `failed to store chunk ${seq}`);
                    }
                    return;
                }
            } else {
                transfer.chunks[seq] = bytes;
            }

            if (!this._providerSessionIsActive(transfer, session) ||
                transfer.state !== 'downloading') return;
            // The durable write is the one long await in this path, and on the
            // final chunk the next step publishes the file. A block applied
            // during that gap has to land before the bytes become readable.
            if (!this._checkAvatarTransfer(transfer)) return;
            if (this._transferIsBlocked(transfer, message)) {
                this._failTransfer(transfer.requestId, 'provider is blocked');
                return;
            }

            clearTimeout(session.timer);
            session.timer = null;
            transfer.inFlightSeqs?.delete(seq);
            session.requestedSeq = null;
            session.state = 'ready';
            if (session.requestId === transfer.requestId || session.legacy) {
                transfer.requestedSeq = null;
            }
            transfer.receivedSet.add(seq);
            transfer.completedRanges = this._addSeqToRanges(transfer.completedRanges, seq);
            transfer.receivedBytes += bytes.byteLength;
            session.contributedBytes = (session.contributedBytes || 0) + bytes.byteLength;
            transfer.contributorProviders?.add(session.provider);
            transfer.provider = session.provider;
            transfer.providerPeerId = session.providerPeerId;
            await this._setDownloadReservation(
                transfer.hash,
                Math.max(0, transfer.size - transfer.receivedBytes));
            if (this.transfers.get(transfer.requestId) !== transfer ||
                transfer.state !== 'downloading') return;
            transfer.updatedAt = Date.now();
            this._recordTransferBytes('download', bytes.byteLength, String(payload.data || '').length);

            const entity = this.grid.modules.get('core.entities')?.api?.get?.(transfer.fileId);
            entity?.setTransferProgress?.(transfer.receivedSet.size / (transfer.total || total || 1));
            this._emitTransferProgress(transfer);

            if (transfer.total && transfer.receivedSet.size >= transfer.total) {
                this._completeTransfer(transfer.requestId).catch((error) => {
                    console.error('[Files] Failed to finalize transfer:', error);
                    this._failTransfer(
                        transfer.requestId,
                        error?.message || 'failed to finalize file');
                });
            } else {
                this._scheduleTransferChunks(transfer);
                void this._fillProviderSlots(transfer);
            }
        };

        // A download parked on an offline provider resumes by itself as soon as
        // that identity joins the roster, so entering a room before the host's
        // client is visible is a delay rather than a permanent failure. These
        // are foreign-emitter registrations and are removed explicitly in
        // destroy(); the module context does not track them.
        this._rosterHandlers = {
            'peer-joined': (peer) => {
                for (const transfer of this.transfers.values()) {
                    if (!['queued', 'downloading'].includes(transfer.state)) continue;
                    const candidates = transfer.avatar ? [transfer.avatar.publicKey]
                        : this._transferProviderCandidates(transfer.recordedProvider);
                    if (peer?.publicKey && candidates.includes(peer.publicKey)) {
                        if (!transfer.remainingProviders?.includes(peer.publicKey) &&
                            !transfer.failedProviders?.has(peer.publicKey)) {
                            transfer.remainingProviders?.push(peer.publicKey);
                        }
                        void this._fillProviderSlots(transfer);
                    }
                }
                void this._retryProviderWaits(peer?.publicKey || null);
            },
            connected: () => {
                for (const transfer of this.transfers.values()) {
                    if (['queued', 'downloading'].includes(transfer.state)) {
                        void this._fillProviderSlots(transfer);
                    }
                }
                void this._retryProviderWaits(null);
            }
        };

        for (const [event, handler] of Object.entries(this._transferHandlers)) {
            network.api.on(event, handler);
        }
        for (const [event, handler] of Object.entries(this._rosterHandlers)) {
            network.api.on(event, handler);
        }
    }

    // Avatar bytes use the normal bounded, signed and hash-verified transport,
    // but only the avatar's owner is a provider. No world-file manifest or
    // reusable share capability is created for an equipped inventory item.
    async requestAvatarTransfer(publicKey, value) {
        for (const transfer of this.transfersByHash.values()) {
            if (['starting', 'queued', 'downloading', 'verifying'].includes(transfer.state)) this._checkAvatarTransfer(transfer);
        }
        const selection = normalizeAvatarModel(value);
        if (selection.kind !== 'vrm') return { ok: false, reason: 'no-avatar' };
        const limits = await readAvatarLimits(this.grid, false);
        if (selection.size > limits.bytes) return { ok: false, reason: 'avatar-size-limit' };
        return this.requestTransfer(`avatar:${publicKey}:${selection.hash}`, publicKey, {
            automatic: true,
            manifest: selection,
            avatar: { publicKey, size: selection.size }
        });
    }

    _avatarManifest(publicKey, hash) {
        if (spaceRequiresIdentityDiscs(this.grid, publicKey)) return null;
        const presence = this.grid.modules.get('core.presence')?.api;
        const me = this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey;
        const model = normalizeAvatarModel((publicKey === me
            ? presence?.getLocalPresence?.() : presence?.getPresence?.(publicKey))?.avatarModel);
        if (model.kind !== 'vrm') return null;
        return [model, model.fallback].find(item => item?.hash === hash) || null;
    }

    _avatarPeerIsHere(publicKey, space) {
        return !this._destroyed && !!publicKey && !!space
            && !this._isBlockedTransferPeer(null, publicKey)
            && JSON.stringify(space) === JSON.stringify(this._getTransferSpaceBinding())
            && this.grid.modules.get('core.presence')?.api?.isColocated?.(
                publicKey, { requireActivity: true }) === true;
    }

    _authorizeAvatarUpload(hash, requester, space, size) {
        const policy = privacy(this.grid);
        if (policy && !visible(policy.settings.avatar, policy.friend(requester))) return false;
        if (!this._avatarPeerIsHere(requester, space)) return false;
        const me = this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey;
        const manifest = this._avatarManifest(me, hash);
        if (!manifest || (size !== undefined && manifest.size !== size)) return false;
        if (space.type === 'personal' && space.ownerPublicKey === me) {
            try {
                return this.grid.modules.get('core.permissions')?.api?.canUserVisitLayer?.(
                    requester, space.layerId) === true;
            } catch { return false; }
        }
        return true;
    }

    _checkAvatarTransfer(transfer) {
        if (transfer?.fileHandoff) return false;
        if (!transfer?.avatar) return true;
        const { publicKey, size } = transfer.avatar;
        if (this._avatarPeerIsHere(publicKey, transfer.sourceSpace)
            && this._avatarManifest(publicKey, transfer.hash)?.size === size) return true;
        this._failTransfer(transfer.requestId, 'avatar is no longer shared in this space', transfer, { quiet: true });
        return false;
    }

    _handoffAvatarTransferToFile(transfer) {
        if (transfer.fileHandoff) return transfer.fileHandoff;
        // Keep the hash reserved while retiring the avatar-only authorization.
        // A normal file request must negotiate its own space/provider policy;
        // the verified partial can be reused, but the avatar session cannot.
        clearTimeout(transfer.timer);
        transfer.timer = null;
        transfer.state = 'superseded';
        transfer.controller?.abort?.();
        this.transfers.delete(transfer.requestId);
        transfer.fileHandoff = Promise.resolve().then(async () => {
            await this._cancelAllProviderSessions(transfer);
            await Promise.allSettled([transfer.manifestTail, transfer.pendingWrite]);
            await this._releaseDownloadReservation(transfer.hash);
            this._compactTransferState(transfer);
            if (this.transfersByHash.get(transfer.hash) === transfer) {
                this.transfersByHash.delete(transfer.hash);
            }
        });
        return transfer.fileHandoff;
    }

    async requestTransfer(fileId, providerPublicKey = null, options = {}) {
        // A retry sweep or auto-download drain can still be mid-await when the
        // module unloads. Starting a transfer here would arm timers and network
        // handlers on a manager that is already gone.
        if (this._destroyed) return { ok: false, reason: 'unloaded' };
        const ui = this.grid.modules.get('core.ui');
        const network = this.grid.modules.get('core.network');
        const entity = this.grid.modules.get('core.entities')?.api?.get?.(fileId);
        const fileData = this.files.get(fileId);
        const manifest = options?.manifest && typeof options.manifest === 'object'
            ? options.manifest
            : null;
        const hash = entity?.data?.hash || fileData?.hash || manifest?.hash;
        const provider = providerPublicKey || entity?.data?.owner || fileData?.owner
            || manifest?.owner || null;
        const automatic = options?.automatic === true;
        const currentUserKey = this.grid.modules.get('core.users')?.api
            ?.getCurrentUser?.()?.publicKey || null;
        const avatar = options.avatar || null;
        const sourceSpace = avatar ? this._getTransferSpaceBinding() : this._transferSpaceBindingForFile(fileId);
        if (avatar && (avatar.publicKey !== provider
            || !this._avatarPeerIsHere(provider, sourceSpace)
            || this._avatarManifest(provider, hash)?.size !== avatar.size)) {
            return { ok: false, reason: 'avatar-not-shared' };
        }
        const requestedCustody = options?.requiredCustody === true
            || fileData?.requiredCustody === true;
        const custodySpace = this._validatedRequiredCustodyBinding(
            fileId, hash, sourceSpace, requestedCustody);
        const requiredCustody = !!custodySpace;
        const queued = this.autoDownloadQueue.get(fileId);
        if (queued?.admission && automatic) return queued.admission.promise;
        queued?.admission?.resolve({ ok: false, reason: 'superseded' });
        this.autoDownloadQueue.delete(fileId);

        if (!this._isValidHash(hash)) {
            if (!automatic) ui?.api?.showNotification?.('File has no content hash — cannot fetch', 3000);
            return { ok: false, reason: 'no-hash' };
        }

        const existing = this.transfersByHash.get(hash);
        if (existing?.fileHandoff || (!avatar && existing?.avatar
            && ['starting', 'queued', 'downloading', 'verifying'].includes(existing.state))) {
            await this._handoffAvatarTransferToFile(existing);
            return this.requestTransfer(fileId, providerPublicKey, options);
        }
        if (existing && ['starting', 'queued', 'downloading', 'verifying'].includes(existing.state)
            && this._checkAvatarTransfer(existing)) {
            // Avatar consumers wake on the hash's completion event; synthetic
            // avatar IDs must never become ordinary, re-seedable file records.
            if (!avatar && !existing.fileIds.includes(fileId)) existing.fileIds.push(fileId);
            if (requiredCustody) {
                await this._promoteTransferToRequiredCustody(existing, fileId, custodySpace);
            }
            entity?.updateVisualState?.('transferring');
            return { ok: true, requestId: existing.requestId, shared: true };
        }
        // Component runtimes resolve assets concurrently on space entry.
        // Keep their scoped references alive until admission, so teardown can
        // cancel queued work and a later start still has the right manifest.
        if (automatic && fileData?.assetReference && !options.admitted && !avatar) {
            const admission = Promise.withResolvers();
            this._enqueueDownload(fileId, hash, provider, finiteNonNegative(fileData.size, 0),
                requiredCustody, entity, admission);
            return admission.promise;
        }
        // AvatarEntity retries missing bytes at a bounded interval while it is
        // visible; it yields to active file transfers instead of growing a queue
        // of profiles that may already have left the space.
        if (avatar && this._activeTransferCount() >= MAX_CONCURRENT_AUTO_DOWNLOADS) {
            return { ok: false, reason: 'download-limit' };
        }

        // Reserve the hash synchronously, before the first storage/policy await.
        // Repeated double-clicks and the auto-download drain therefore share one
        // admission/finalize path instead of racing two partial writers.
        const starting = {
            requestId: crypto.randomUUID(),
            fileId,
            fileIds: [fileId],
            hash,
            provider,
            automatic,
            avatar,
            sourceSpace,
            requiredCustody,
            custodySpace,
            state: 'starting',
            error: null,
            receivedSet: null,
            completedRanges: [],
            receivedBytes: 0,
            total: null,
            size: finiteNonNegative(entity?.data?.size ?? fileData?.size ?? manifest?.size, 0),
            chunkSize: TRANSFER_CHUNK_BYTES,
            startedAt: Date.now(),
            updatedAt: Date.now(),
            timer: null
        };
        this.transfersByHash.set(hash, starting);
        entity?.updateVisualState?.('transferring');
        // An unload during any of the awaits below retires this start: the
        // manager is gone, so nothing may register handlers or arm timers on it.
        const startIsActive = () => !this._destroyed &&
            this.transfersByHash.get(hash) === starting &&
            starting.state === 'starting' && this._checkAvatarTransfer(starting);
        const updateStartingVisualState = (state) => {
            for (const id of starting.fileIds) {
                this.grid.modules.get('core.entities')?.api?.get?.(id)?.updateVisualState?.(state);
            }
        };
        const storage = this.grid.modules.get('core.storage');

        // A shared server-side cache is authoritative; avoid loading a huge
        // Blob merely to decide whether the transfer is necessary.
        if (await this.hasBlobFor(hash)) {
            if (!startIsActive()) return { ok: false, reason: 'cancelled' };
            const storedSize = await storage?.api?.getBlobSize?.(hash);
            if (!startIsActive()) return { ok: false, reason: 'cancelled' };
            if (Number.isSafeInteger(storedSize) && storedSize >= 0) {
                starting.size = storedSize;
                this._applyAuthoritativeSize(hash, storedSize, starting.fileIds);
            }
            starting.state = 'available';
            starting.receivedBytes = starting.size;
            starting.updatedAt = Date.now();
            this._providerWaits.delete(hash);
            updateStartingVisualState('local');
            this._emit('transfer-complete', this._snapshotTransfer(starting));
            return { ok: true, requestId: starting.requestId, cached: true };
        }
        if (!startIsActive()) return { ok: false, reason: 'cancelled' };

        const localStatus = await storage?.api?.getBlobStatus?.(hash);
        if (!startIsActive()) return { ok: false, reason: 'cancelled' };
        if (localStatus?.referenced && localStatus?.available === false) {
            Object.assign(starting, {
                state: 'unavailable',
                error: localStatus.reason || 'referenced-source-unavailable',
                updatedAt: Date.now()
            });
            updateStartingVisualState('unavailable');
            if (!automatic) {
                ui?.api?.showNotification?.(
                    'The referenced original was moved, changed, or is currently offline. Re-add the original file to restore it.',
                    5000);
            }
            this._emit('transfer-unavailable', {
                ...this._snapshotTransfer(starting),
                reason: starting.error,
                referenced: true
            });
            return { ok: false, reason: starting.error };
        }

        const declaredSize = finiteNonNegative(
            entity?.data?.size ?? fileData?.size ?? manifest?.size,
            0
        );
        const partial = await storage?.api?.getPartial?.(hash);
        starting.partialSession = partial?.session || crypto.randomUUID();
        if (!startIsActive()) return { ok: false, reason: 'cancelled' };
        if (!avatar && partial?.complete && storage?.api?.finalizePartial) {
            const finalized = await this._finalizePersistedPartial(
                fileId, hash, partial, provider, automatic,
                starting.requiredCustody === true,
                starting.custodySpace || custodySpace);
            return finalized
                ? { ok: true, finalized: true }
                : { ok: false, reason: 'verification-failed' };
        }
        const size = finiteNonNegative(partial?.size, declaredSize);
        const partialBytes = finiteNonNegative(partial?.receivedBytes, 0);
        const remainingBytes = Math.max(0, size - partialBytes);
        const policyResult = await this._allowRemoteDownload(remainingBytes, {
            automatic,
            requiredCustody: starting.requiredCustody === true,
            fileSize: size,
            keepHash: hash
        });
        if (!startIsActive()) {
            if (policyResult.ok && !starting.fileHandoff) await this._releaseDownloadReservation(hash);
            return { ok: false, reason: 'cancelled' };
        }
        if (!policyResult.ok) {
            updateStartingVisualState('remote');
            if (!automatic) ui?.api?.showNotification?.(policyResult.message, 4000);
            Object.assign(starting, {
                size,
                state: 'blocked',
                error: policyResult.reason,
                updatedAt: Date.now()
            });
            this._emit('transfer-blocked', this._snapshotTransfer(starting));
            return { ok: false, reason: policyResult.reason };
        }

        const locallyOwned = !!provider && provider === currentUserKey;
        const { blocked, candidates, reachable } = this._resolveTransferProviders(
            provider, sourceSpace, avatar, options.providers);
        const swarmWidth = this._swarmWidthForSize(
            finiteNonNegative(partial?.size, size),
            Number.isSafeInteger(partial?.total) ? partial.total : null);
        const selected = reachable.slice(0, swarmWidth);
        const selectedKeys = new Set(selected.map(({ key }) => key));
        const lastSelectedIndex = selected.reduce(
            (last, { key }) => Math.max(last, candidates.indexOf(key)),
            -1);
        const providerPeer = selected[0]?.peer || null;
        const sourceProvider = selected[0]?.key || provider;
        const locallyOwnedLayer = sourceSpace?.type === 'personal' &&
            sourceSpace.ownerPublicKey === currentUserKey;
        if (!sourceSpace || !network?.api?.sendSignedToPeer || !providerPeer) {
            await this._releaseDownloadReservation(hash);
            if (!startIsActive()) return { ok: false, reason: 'cancelled' };
            starting.state = 'unavailable';
            starting.error = blocked
                ? 'provider-blocked'
                : (locallyOwned ? 'owned-file-unavailable' : 'provider-unreachable');
            starting.updatedAt = Date.now();
            updateStartingVisualState('unavailable');
            // A provider that is merely offline is a wait, not a failure: park
            // the request so it resumes by itself once that identity connects.
            if (!blocked && !locallyOwned && sourceSpace) {
                this._recordProviderWait(
                    hash, starting.fileIds, provider, candidates, automatic,
                    starting.requiredCustody === true);
            }
            if (!automatic) ui?.api?.showNotification?.(
                blocked
                    ? 'File provider is blocked'
                    : (locallyOwned
                        ? 'This is your file, but its local bytes are unavailable. Use Find Missing Files to restore it.'
                        : (locallyOwnedLayer
                            ? 'This file is in your space, but Grid has no retained local copy and the original uploader is offline. Grid will retry, or use Find Missing Files to restore it now.'
                            : 'File provider is offline — Grid will retry when they reconnect')), 4000);
            this._emit('transfer-unavailable', {
                ...this._snapshotTransfer(starting),
                reason: starting.error
            });
            return { ok: false, reason: starting.error };
        }
        // The wait deliberately stays until the bytes actually arrive.
        // `sendSignedToPeer` resolves as soon as the payload is signed, even
        // when the socket underneath has already closed, so clearing it here
        // would strand a download whose request was never delivered.

        const completedRanges = this._normalizeRanges(
            partial?.completedRanges,
            Number.isSafeInteger(partial?.total) ? partial.total : Number.MAX_SAFE_INTEGER);
        const receivedSet = this._rangesToSet(completedRanges, partial?.total);
        const requestId = starting.requestId;
        const transfer = {
            requestId,
            fileId,
            fileIds: [...starting.fileIds],
            hash,
            provider: sourceProvider,
            // Every later retry starts from the manifest owner again, so a peer
            // that only stood in for an offline uploader is never remembered as
            // this file's owner.
            recordedProvider: provider,
            candidateProviders: [...candidates],
            remainingProviders: candidates
                .slice(lastSelectedIndex + 1)
                .filter((key) => !selectedKeys.has(key)),
            providerPeerId: providerPeer.id,
            sourceSpace,
            avatar,
            storageOrigin: avatar ? 'remote' : starting.requiredCustody === true
                ? 'owned'
                : this._downloadStorageOrigin(sourceSpace),
            automatic,
            requiredCustody: starting.requiredCustody === true,
            custodySpace: starting.custodySpace || custodySpace,
            state: 'queued',
            error: null,
            lastProviderError: null,
            retryableProviderError: null,
            hasUnreachableProviders: false,
            receivedSet,
            completedRanges,
            receivedBytes: finiteNonNegative(partial?.receivedBytes, 0),
            total: Number.isSafeInteger(partial?.total) ? partial.total : null,
            size: finiteNonNegative(partial?.size, size),
            chunkSize: Number.isSafeInteger(partial?.chunkSize)
                ? partial.chunkSize
                : TRANSFER_CHUNK_BYTES,
            chunks: [], // old-storage fallback only
            hadPartial: receivedSet.size > 0,
            requestedSeq: null,
            nextSeqHint: 0,
            inFlightSeqs: new Map(),
            providerSessions: new Map(),
            contributorProviders: new Set(),
            // Candidates skipped before the last selected reachable peer were
            // already known offline for this attempt. Do not loop back to them
            // after a later peer gives an authoritative decline.
            failedProviders: new Set(
                candidates.slice(0, lastSelectedIndex)
                    .filter((key) => !selectedKeys.has(key))),
            spaceKey: starting.requiredCustody === true
                ? this._spaceKeyForTransferBinding(starting.custodySpace || custodySpace)
                : this._spaceKeyForFile(fileId),
            startedAt: starting.startedAt,
            updatedAt: Date.now(),
            lastProgressEventAt: 0,
            timer: null,
            controller: new AbortController(),
            partialSession: starting.partialSession
        };

        // Register before sending: same-process providers can respond quickly.
        this.transfers.set(requestId, transfer);
        this.transfersByHash.set(hash, transfer);
        const started = await Promise.all(selected.map(({ key, peer }, index) =>
            this._startProviderSession(transfer, key, peer, {
                requestId: index === 0 ? requestId : crypto.randomUUID(),
                deferTerminal: true
            })));
        const requestIsActive = !this._destroyed &&
            this.transfers.get(requestId) === transfer &&
            this.transfersByHash.get(hash) === transfer &&
            transfer.recoveredByLocalSearch !== true;
        if (!requestIsActive) {
            // A same-process provider can decline or even finish a tiny file
            // before the signed send Promise resumes here. The request still
            // started successfully; its terminal event carries the outcome.
            if (started.some(Boolean) && !this._destroyed &&
                transfer.recoveredByLocalSearch !== true &&
                ['failed', 'available'].includes(transfer.state)) {
                return { ok: true, requestId };
            }
            // Recovery or cancellation can retire this transfer while the
            // signed handshake is awaiting the network module. If the request
            // did reach the provider, cancel it again now that ordering is
            // known; never re-arm a retired transfer or its unavailable state.
            if (started.some(Boolean)) void this._cancelAllProviderSessions(transfer);
            return { ok: false, reason: 'cancelled' };
        }
        if (!started.some(Boolean)) {
            this._failTransfer(requestId, 'provider is offline', transfer, { quiet: automatic });
            this._emit('transfer-unavailable', {
                ...this._snapshotTransfer(transfer),
                reason: 'offline'
            });
            return { ok: false, reason: 'provider-offline' };
        }
        if (transfer.providerSessions.size === 0) {
            // A signed request was delivered and its response is already
            // retiring the session. Let that response publish the terminal
            // event instead of rewriting it as a local send failure.
            return { ok: true, requestId };
        }

        entity?.updateVisualState?.('transferring');
        this._emit('transfer-started', this._snapshotTransfer(transfer));
        return { ok: true, requestId };
    }

    async _finalizePersistedPartial(fileId, hash, partial, provider, automatic,
        requiredCustody = false, custodySpace = null) {
        const requestId = crypto.randomUUID();
        const fileIds = new Set([fileId]);
        for (const [id, file] of this.files) {
            if (file?.hash === hash) fileIds.add(id);
        }
        for (const entity of this.grid.modules.get('core.entities')?.api?.getAll?.() || []) {
            if (entity.type === 'core:file' && entity.data?.hash === hash) fileIds.add(entity.id);
        }
        const total = finiteNonNegative(partial.total ?? partial.totalChunks, 0);
        const size = finiteNonNegative(partial.size ?? partial.totalSize, 0);
        const transfer = {
            requestId,
            fileId,
            fileIds: [...fileIds],
            hash,
            provider,
            providerPeerId: null,
            automatic,
            requiredCustody,
            custodySpace,
            state: 'downloading',
            error: null,
            receivedSet: null,
            receivedBytes: size,
            completedChunks: total,
            availableChunks: total,
            completedRanges: total > 0 ? [[0, total - 1]] : [],
            availableRanges: total > 0 ? [[0, total - 1]] : [],
            total,
            size,
            chunkSize: finiteNonNegative(partial.chunkSize, TRANSFER_CHUNK_BYTES),
            chunks: null,
            requestedSeq: null,
            spaceKey: requiredCustody
                ? this._spaceKeyForTransferBinding(custodySpace)
                : (partial.spaceKey || this._spaceKeyForFile(fileId)),
            startedAt: Date.now(),
            updatedAt: Date.now(),
            lastProgressEventAt: 0,
            timer: null,
            controller: new AbortController(),
            partialSession: partial.session || crypto.randomUUID(),
            storageOrigin: requiredCustody || partial.origin === 'owned'
                ? 'owned'
                : this._downloadStorageOrigin(this._transferSpaceBindingForFile(fileId))
        };
        this.transfers.set(requestId, transfer);
        this.transfersByHash.set(hash, transfer);
        try {
            await this._completeTransfer(requestId);
            return transfer.state === 'available';
        } catch (error) {
            this._failTransfer(
                requestId,
                error?.message || 'failed to verify completed download',
                transfer,
                { quiet: automatic });
            return false;
        }
    }

    async pauseTransfer(fileId) {
        const transfer = this._findTransferForFile(fileId);
        if (!transfer || !['queued', 'downloading'].includes(transfer.state)) return false;
        clearTimeout(transfer.timer);
        transfer.timer = null;
        transfer.controller?.abort?.();
        transfer.state = 'paused';
        transfer.updatedAt = Date.now();
        this.transfers.delete(transfer.requestId);
        await this._cancelAllProviderSessions(transfer);
        await this._releaseDownloadReservation(transfer.hash);
        this._compactTransferState(transfer);
        for (const id of transfer.fileIds || [fileId]) {
            this.grid.modules.get('core.entities')?.api?.get?.(id)?.updateVisualState?.('remote');
        }
        this._emit('transfer-paused', this._snapshotTransfer(transfer));
        void this._drainAutoDownloadQueue();
        return true;
    }

    async resumeTransfer(fileId) {
        const transfer = this._findTransferForFile(fileId);
        if (!transfer) {
            // Durable partials are hydrated as compact snapshots rather than
            // live transfer objects after restart/reload.
            return await this.requestTransfer(fileId);
        }
        if (!['paused', 'failed', 'blocked'].includes(transfer.state)) return false;
        if (transfer.avatar) {
            return this.requestAvatarTransfer(transfer.avatar.publicKey,
                this._avatarManifest(transfer.avatar.publicKey, transfer.hash));
        }
        return await this.requestTransfer(
            fileId,
            transfer.recordedProvider || transfer.provider,
            { userInitiated: true });
    }

    async cancelTransfer(fileId) {
        const cancelledHash = this.grid.modules.get('core.entities')?.api?.get?.(fileId)?.data?.hash
            || this.files.get(fileId)?.hash;
        if (cancelledHash) this._providerWaits.delete(cancelledHash);
        const ingest = this.localIngests.get(fileId);
        if (ingest) {
            const fileData = this.files.get(fileId);
            const preparedStorage = fileData?.preparedStorage || null;
            clearTimeout(ingest.timer);
            ingest.state = 'cancelled';
            ingest.updatedAt = Date.now();
            ingest.controller?.abort?.();
            this.localIngests.delete(fileId);
            if (ingest.kind !== 'directory' && fileData?.blob) {
                this.grid.modules.get('core.storage')?.api?.cancelLocalFileReference?.(
                    fileData.blob, {
                        referencePath: fileData.referencePath || null,
                        referenceGrantId: fileData.referenceGrantId || null,
                        referenceCaptureKey: fileData.referenceCaptureKey || null
                    });
            }
            this.files.delete(fileId);
            this.grid.modules.get('core.entities')?.api?.remove?.(fileId);
            this.grid.modules.get('core.spaces')?.api?.discardPendingEntity?.(fileId);
            this._scheduleStorageRollback(preparedStorage, ingest);
            this._emit('transfer-cancelled', this._snapshotTransfer(ingest));
            queueMicrotask(() => this._drainLocalIngestQueue());
            return true;
        }

        const autoQueued = this.autoDownloadQueue.get(fileId);
        if (autoQueued) {
            this.autoDownloadQueue.delete(fileId);
            autoQueued.admission?.resolve({ ok: false, reason: 'cancelled' });
            autoQueued.state = 'cancelled';
            autoQueued.updatedAt = Date.now();
            this.grid.modules.get('core.entities')?.api?.get?.(fileId)?.updateVisualState?.('remote');
            this._emit('transfer-cancelled', this._snapshotTransfer(autoQueued));
            return true;
        }

        const transfer = this._findTransferForFile(fileId);
        if (!transfer) {
            const entity = this.grid.modules.get('core.entities')?.api?.get?.(fileId);
            const hash = entity?.data?.hash || this.files.get(fileId)?.hash;
            const partial = hash && this.persistedPartialsByHash.get(hash);
            if (!partial) return false;
            await this.grid.modules.get('core.storage')?.api?.deletePartial?.(
                hash,
                partial.session || crypto.randomUUID());
            this.persistedPartialsByHash.delete(hash);
            entity?.updateVisualState?.('remote');
            this._emit('transfer-cancelled', {
                ...this._snapshotPersistedPartial(fileId, partial, entity?.data || this.files.get(fileId)),
                state: 'cancelled'
            });
            return true;
        }
        if (transfer.state === 'available') return false;
        clearTimeout(transfer.timer);
        transfer.timer = null;
        transfer.controller?.abort?.();
        transfer.state = 'cancelled';
        transfer.updatedAt = Date.now();
        this.transfers.delete(transfer.requestId);
        this.transfersByHash.delete(transfer.hash);
        await this._cancelAllProviderSessions(transfer);
        const storage = this.grid.modules.get('core.storage');
        let partialSession = transfer.partialSession;
        if (!partialSession) {
            const status = await storage?.api?.getPartial?.(transfer.hash);
            partialSession = status?.session || crypto.randomUUID();
        }
        await storage?.api?.deletePartial?.(transfer.hash, partialSession);
        this.persistedPartialsByHash.delete(transfer.hash);
        await this._releaseDownloadReservation(transfer.hash);
        this._compactTransferState(transfer);
        for (const id of transfer.fileIds || [fileId]) {
            this.grid.modules.get('core.entities')?.api?.get?.(id)?.updateVisualState?.('remote');
        }
        this._emit('transfer-cancelled', this._snapshotTransfer(transfer));
        void this._drainAutoDownloadQueue();
        return true;
    }

    async maybeAutoDownloadManifest(manifest, spaceBinding, {
        requiredCustody = false
    } = {}) {
        const fileId = typeof manifest?.id === 'string' ? manifest.id : null;
        const binding = this._normalizeTransferSpaceBinding(spaceBinding);
        if (!fileId || !this._isValidHash(manifest?.hash) || !binding) return false;

        const currentUserKey = this.grid.modules.get('core.users')?.api
            ?.getCurrentUser?.()?.publicKey || null;
        const ownsBinding = binding.type === 'personal' && !!currentUserKey
            && binding.ownerPublicKey === currentUserKey;
        // Required custody is authority, not a caller preference: only the
        // owner of a personal layer may bypass remote-cache download policy,
        // and the exact id/hash must already exist in that owner's authoritative
        // live or persisted layer state. Module bus events are advisory and can
        // be emitted by extensions, so the event alone is never that authority.
        const custodyBinding = ownsBinding
            ? this._validatedRequiredCustodyBinding(
                fileId, manifest.hash, binding, requiredCustody === true)
            : null;
        const custody = !!custodyBinding;
        if (requiredCustody === true && !custody) return false;
        const existing = this.files.get(fileId) || {};
        const next = {
            ...existing,
            ...manifest,
            id: fileId,
            requiredCustody: existing.requiredCustody === true || custody
        };
        if (custody) next.sourceSpace = custodyBinding;
        else if (existing.requiredCustody !== true) delete next.sourceSpace;
        this.files.set(fileId, next);
        return await this.maybeAutoDownload(fileId);
    }

    _validatedRequiredCustodyBinding(fileId, hash, spaceBinding, requested = false) {
        if (!requested || !this._isValidHash(hash)) return null;
        const binding = this._normalizeTransferSpaceBinding(spaceBinding);
        const currentUserKey = this.grid.modules.get('core.users')?.api
            ?.getCurrentUser?.()?.publicKey || null;
        if (binding?.type !== 'personal' || !currentUserKey
            || binding.ownerPublicKey !== currentUserKey) return null;
        return this._ownedLayerContainsFileManifest(fileId, hash, binding.layerId)
            ? binding
            : null;
    }

    async _promoteTransferToRequiredCustody(transfer, fileId, custodySpace) {
        const binding = this._normalizeTransferSpaceBinding(custodySpace);
        if (!transfer || !binding) return false;
        if (!Array.isArray(transfer.fileIds)) {
            transfer.fileIds = transfer.fileId ? [transfer.fileId] : [];
        }
        if (fileId && !transfer.fileIds.includes(fileId)) transfer.fileIds.push(fileId);
        transfer.requiredCustody = true;
        transfer.custodySpace = binding;
        transfer.storageOrigin = 'owned';
        transfer.spaceKey = this._spaceKeyForTransferBinding(binding);
        await this._releaseDownloadReservation(transfer.hash);
        return true;
    }

    _ownedLayerContainsFileManifest(fileId, hash, layerId) {
        const spacesModule = this.grid.modules.get('core.spaces');
        const manager = spacesModule?.manager;
        const numericLayer = Number(layerId);
        if (!manager || !Number.isSafeInteger(numericLayer) || numericLayer < 0) return false;
        const currentUserKey = this.grid.modules.get('core.users')?.api
            ?.getCurrentUser?.()?.publicKey || null;
        const info = manager.layerInfo?.get?.(numericLayer);
        if (info?.owner && info.owner !== currentUserKey) return false;

        if (manager.layerEntities instanceof Map && manager.layerEntities.has(numericLayer)) {
            if (!manager.layerEntities.get(numericLayer)?.has?.(fileId)) return false;
            const entity = this.grid.modules.get('core.entities')?.api?.get?.(fileId);
            return entity?.type === 'core:file' && entity.data?.hash === hash;
        }

        const snapshot = manager.persistedState?.layers?.[numericLayer]
            || manager.persistedState?.layers?.[String(numericLayer)] || null;
        if (snapshot?.layerInfo?.owner && snapshot.layerInfo.owner !== currentUserKey) return false;
        return snapshot?.entities?.some?.((entity) =>
            entity?.id === fileId && entity?.type === 'core:file' && entity.data?.hash === hash) === true;
    }

    async maybeAutoDownload(fileId) {
        const entity = this.grid.modules.get('core.entities')?.api?.get?.(fileId);
        const fileData = this.files.get(fileId);
        if ((!entity || entity.type !== 'core:file') && !fileData) return false;
        const data = entity?.data || fileData;
        if (data?.state === 'local') return false;
        const requiredCustody = fileData?.requiredCustody === true;
        const mode = this.policy.autoDownload;
        const size = finiteNonNegative(data?.size, 0);
        if (!requiredCustody && (mode === 'never'
            || (mode === 'small' && size > this.policy.autoDownloadMaxBytes))) return false;
        if (this.autoDownloadQueue.has(fileId)) return true;
        const existingTransfer = this._findTransferForFile(fileId);
        if (existingTransfer?.fileHandoff || (existingTransfer?.avatar
            && ['starting', 'queued', 'downloading', 'verifying'].includes(existingTransfer.state))) {
            const result = await this.requestTransfer(fileId, data?.owner, { automatic: true, requiredCustody });
            return result.ok;
        }
        if (existingTransfer && ['starting', 'queued', 'downloading', 'verifying']
            .includes(existingTransfer.state)) {
            if (!Array.isArray(existingTransfer.fileIds)) {
                existingTransfer.fileIds = existingTransfer.fileId
                    ? [existingTransfer.fileId]
                    : [];
            }
            if (!existingTransfer.fileIds.includes(fileId)) {
                existingTransfer.fileIds.push(fileId);
            }
            if (requiredCustody) {
                await this._promoteTransferToRequiredCustody(
                    existingTransfer,
                    fileId,
                    fileData?.sourceSpace);
            }
            entity?.updateVisualState?.('transferring');
            return true;
        }
        const hash = data?.hash;
        if (!this._isValidHash(hash)) return false;
        const localStatus = await this.getLocalStorageStatus(hash);
        if (localStatus?.referenced && localStatus?.available === false) {
            entity?.updateVisualState?.('unavailable');
            return false;
        }
        return this._enqueueDownload(fileId, hash, data?.owner, size, requiredCustody, entity);
    }

    _enqueueDownload(fileId, hash, provider, size, requiredCustody, entity, admission = null) {
        const total = Math.max(1, Math.ceil(size / TRANSFER_CHUNK_BYTES));
        this.autoDownloadQueue.set(fileId, {
            admission,
            fileId,
            fileIds: [fileId],
            hash,
            provider: provider || null,
            automatic: true,
            requiredCustody,
            state: 'queued',
            error: null,
            receivedBytes: 0,
            completedChunks: 0,
            availableChunks: 0,
            total,
            size,
            chunkSize: TRANSFER_CHUNK_BYTES,
            startedAt: Date.now(),
            updatedAt: Date.now()
        });
        entity?.updateVisualState?.('transferring');
        this._emit('transfer-started', this._snapshotTransfer(this.autoDownloadQueue.get(fileId)));
        void this._drainAutoDownloadQueue();
        return true;
    }

    // Where a queued download sits relative to what the user is looking at:
    // 0 for a layer being rendered, 1 for one we merely keep loaded. An object
    // no layer claims (a directory child, or one already removed) counts as
    // foreground — those come from a deliberate action, not background sync.
    _downloadLayerRank(fileIds) {
        const spaces = this.grid.modules.get('core.spaces')?.api;
        if (typeof spaces?.getEntityLayerId !== 'function') return 0;
        const visible = new Set();
        for (const layerId of spaces.getVisibleLayerIds?.() || []) {
            if (Number.isSafeInteger(layerId)) visible.add(layerId);
        }
        const active = spaces.getActiveLayer?.();
        if (Number.isSafeInteger(active)) visible.add(active);

        let rank = 0;
        for (const fileId of fileIds || []) {
            const layerId = spaces.getEntityLayerId(fileId);
            if (Number.isSafeInteger(layerId)) {
                if (visible.has(layerId)) return 0;
                rank = 1;
                continue;
            }
            // A cold owned-layer delta has no live entity or runtime layer by
            // design. Its recorded personal-layer binding still lets the queue
            // classify it as background instead of treating it as a deliberate
            // foreground download.
            const file = this.files.get(fileId);
            const binding = file?.requiredCustody === true
                ? this._normalizeTransferSpaceBinding(file.sourceSpace)
                : null;
            const currentUserKey = this.grid.modules.get('core.users')?.api
                ?.getCurrentUser?.()?.publicKey || null;
            if (binding?.type === 'personal' && !!currentUserKey
                && binding.ownerPublicKey === currentUserKey) {
                if (visible.has(binding.layerId)) return 0;
                rank = 1;
            }
        }
        return rank;
    }

    _backgroundTransferCount() {
        let background = 0;
        for (const transfer of this.transfersByHash.values()) {
            if (!['starting', 'queued', 'downloading', 'verifying'].includes(transfer.state)) {
                continue;
            }
            if (this._downloadLayerRank(this._transferFileIds(transfer)) > 0) background++;
        }
        return background;
    }

    _backgroundDownloadSlotFree() {
        return this._backgroundTransferCount() < MAX_BACKGROUND_AUTO_DOWNLOADS;
    }

    _transferFileIds(transfer) {
        return transfer?.fileIds?.length
            ? transfer.fileIds
            : [transfer?.fileId].filter(Boolean);
    }

    // Mirror the provider's rolling request budget. A burst of small models
    // can otherwise exhaust all retries before the window opens again.
    _fetchWindowFull(provider) {
        const recent = this._fetchWindows.get(provider);
        if (!recent) return false;
        const now = Date.now();
        // Leave a little room for differences in request transit time.
        const windowMs = FILE_FETCH_RATE_WINDOW_MS + 50;
        while (recent.length && now - recent[0] >= windowMs) recent.shift();
        if (recent.length < MAX_FILE_FETCH_REQUESTS_PER_WINDOW) return false;
        const wake = recent[0] + windowMs;
        if (!this._fetchWake || wake < this._fetchWakeAt) {
            clearTimeout(this._fetchWake);
            this._fetchWakeAt = wake;
            this._fetchWake = setTimeout(() => {
                this._fetchWake = null;
                void this._drainAutoDownloadQueue();
            }, wake - now);
        }
        return true;
    }

    // The layer the user is standing in is the one they are waiting on, so it
    // drains first; a background layer's files take only the slots the
    // foreground is not using. Insertion order still separates equal ranks.
    _nextAutoDownload() {
        const backgroundAllowed = this._backgroundDownloadSlotFree();
        let background = null;
        for (const [fileId, queued] of this.autoDownloadQueue) {
            // Keep the recorded owner for authorization, but charge the window
            // of the peer that will receive the request, including a fallback.
            if (this._fetchWindows.size) {
                const { reachable } = this._resolveTransferProviders(
                    queued.provider, this._transferSpaceBindingForFile(fileId));
                if (this._fetchWindowFull(reachable[0]?.key ?? queued.provider)) continue;
            }
            const rank = this._downloadLayerRank(
                queued.fileIds?.length ? queued.fileIds : [fileId]);
            if (rank === 0) return { fileId, queued };
            if (backgroundAllowed && !background) background = { fileId, queued };
        }
        return background;
    }

    // A transfer belongs to the layer its file is in, so entering another layer
    // turns downloads that are already running into background ones — still
    // holding the slots the layer now on screen needs. Admission control cannot
    // see that; reclaim the slot instead. Pausing keeps the durable partial, so
    // the yielded download resumes from where it stopped rather than restarting.
    //
    // Only automatic downloads yield. A download the user asked for by name is
    // never demoted because they walked somewhere, whichever layer it is in.
    async _yieldBackgroundSlotForForeground(hasForegroundDemand) {
        if (hasForegroundDemand !== true) return false;
        const yielding = [...this.transfersByHash.values()]
            .filter((transfer) => transfer.automatic === true &&
                ['queued', 'downloading'].includes(transfer.state) &&
                this._downloadLayerRank(this._transferFileIds(transfer)) > 0)
            // Newest first: the longest-running background download is the
            // closest to being finished with the slot anyway.
            .sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
        if (yielding.length <= MAX_BACKGROUND_DOWNLOADS_UNDER_DEMAND) return false;
        const [victim] = yielding;
        if (!(await this.pauseTransfer(victim.fileId))) return false;
        // Back onto the queue rather than left paused: it is still wanted, just
        // behind the layer on screen. The reservation keeps it from restarting
        // into the slot it just gave up.
        await this.maybeAutoDownload(victim.fileId);
        return true;
    }

    _hasQueuedForegroundDownload() {
        for (const [fileId, queued] of this.autoDownloadQueue) {
            const rank = this._downloadLayerRank(
                queued.fileIds?.length ? queued.fileIds : [fileId]);
            if (rank === 0) return true;
        }
        return false;
    }

    async _drainAutoDownloadQueue() {
        if (this._autoDownloadDraining || this._destroyed) return;
        this._autoDownloadDraining = true;
        try {
            while (!this._destroyed && this.autoDownloadQueue.size > 0) {
                // Shared with the parked-wait sweep. The provider's per-peer
                // upload limit does not care which queue a download came from,
                // so both must read one count or they overshoot it together.
                if (this._activeTransferCount() >= MAX_CONCURRENT_AUTO_DOWNLOADS) {
                    // Every slot is taken. If background downloads outstayed
                    // their reservation, one yields; each yield frees exactly
                    // one slot, so this cannot spin.
                    const yielded = await this._yieldBackgroundSlotForForeground(
                        this._hasQueuedForegroundDownload());
                    if (!yielded) break;
                    continue;
                }
                const next = this._nextAutoDownload();
                // Only background work is left and its slots are full. Every
                // terminal transfer re-runs this drain, so it resumes there.
                if (!next) break;
                this.autoDownloadQueue.delete(next.fileId);
                try {
                    const result = await this.requestTransfer(next.fileId, next.queued.provider, {
                        automatic: true, admitted: true,
                        requiredCustody: next.queued.requiredCustody === true
                    });
                    next.queued.admission?.resolve(result);
                    // Each component has its own disposable reference, but all
                    // are refreshed by the same hash completion event.
                    if (next.queued.admission && result.ok) {
                        for (const [id, other] of this.autoDownloadQueue) {
                            if (!other.admission || other.hash !== next.queued.hash) continue;
                            this.autoDownloadQueue.delete(id);
                            other.admission.resolve({ ...result, shared: true });
                        }
                    }
                } catch (error) {
                    if (!next.queued.admission) throw error;
                    next.queued.admission.reject(error);
                }
            }
        } finally {
            this._autoDownloadDraining = false;
        }
    }

    async _observeCompetingPartial(transfer, expected, initialPartial) {
        const storage = this.grid.modules.get('core.storage');
        let partial = initialPartial;
        let progressMarker = null;
        const active = () => !this._destroyed &&
            this.transfers.get(transfer.requestId) === transfer &&
            transfer.state === 'downloading' &&
            !transfer.controller?.signal?.aborted;
        const compatible = (candidate) => candidate &&
            candidate.total === expected.total &&
            candidate.size === expected.size &&
            candidate.chunkSize === expected.chunkSize &&
            typeof candidate.session === 'string';

        while (active()) {
            if (await this.hasBlobFor(transfer.hash)) {
                return active() ? 'available' : 'retired';
            }
            if (!active()) return 'retired';

            partial = await storage?.api?.getPartial?.(transfer.hash);
            if (!active()) return 'retired';
            if (!partial) {
                // Finalize renames the partial before the blob probe can observe
                // it. Close that narrow gap before deciding the owner cancelled.
                if (await this.hasBlobFor(transfer.hash)) {
                    return active() ? 'available' : 'retired';
                }
                return active() ? 'released' : 'retired';
            }
            if (!compatible(partial)) return 'conflict';
            if (partial.session === transfer.partialSession) return 'released';

            const nextMarker = `${partial.session}:${partial.updatedAt || 0}:` +
                `${partial.receivedBytes || 0}`;
            if (nextMarker !== progressMarker) {
                progressMarker = nextMarker;
                transfer.updatedAt = Date.now();
                this._armTransferTimeout(transfer);
            }

            await new Promise((resolve) => {
                const signal = transfer.controller?.signal;
                let timer = null;
                const finish = () => {
                    clearTimeout(timer);
                    signal?.removeEventListener?.('abort', finish);
                    resolve();
                };
                timer = setTimeout(finish, COMPETING_PARTIAL_POLL_MS);
                signal?.addEventListener?.('abort', finish, { once: true });
            });
        }
        return 'retired';
    }

    async _restartTransferAfterCompetingPartial(transfer) {
        if (this.transfers.get(transfer.requestId) !== transfer ||
            transfer.state !== 'downloading') return false;

        clearTimeout(transfer.timer);
        transfer.timer = null;
        await this._cancelAllProviderSessions(transfer);
        if (this.transfers.get(transfer.requestId) !== transfer ||
            transfer.state !== 'downloading') return false;

        transfer.controller?.abort?.();
        transfer.state = 'superseded';
        transfer.updatedAt = Date.now();
        this.transfers.delete(transfer.requestId);
        if (this.transfersByHash.get(transfer.hash) === transfer) {
            this.transfersByHash.delete(transfer.hash);
        }
        await this._releaseDownloadReservation(transfer.hash);
        this._compactTransferState(transfer);
        if (this._destroyed) return false;

        const providers = [
            transfer.provider,
            ...(Array.isArray(transfer.candidateProviders) ? transfer.candidateProviders : []),
            ...(Array.isArray(transfer.remainingProviders) ? transfer.remainingProviders : [])
        ].filter((value, index, values) =>
            typeof value === 'string' && value && values.indexOf(value) === index);
        return await this.requestTransfer(
            transfer.fileId,
            transfer.recordedProvider || transfer.provider,
            {
                automatic: transfer.automatic,
                requiredCustody: transfer.requiredCustody === true,
                providers,
                avatar: transfer.avatar,
                manifest: transfer.avatar ? { hash: transfer.hash, size: transfer.avatar.size } : undefined
            }
        );
    }

    async _completeTransfer(requestId, { alreadyStored = false } = {}) {
        const transfer = this.transfers.get(requestId);
        if (!transfer || transfer.state === 'verifying' || transfer.state === 'available') return;
        clearTimeout(transfer.timer);
        transfer.timer = null;
        transfer.state = 'verifying';
        transfer.updatedAt = Date.now();
        await this._cancelAllProviderSessions(transfer);
        if (this.transfers.get(requestId) !== transfer || transfer.state !== 'verifying') return;
        // Last gate before the bytes are committed and readable.
        if (!this._checkAvatarTransfer(transfer)) return;
        if (this._transferIsBlocked(transfer)) {
            this._failTransfer(requestId, 'provider is blocked');
            return;
        }
        this._emitTransferProgress(transfer, true);

        const storage = this.grid.modules.get('core.storage');
        let stored = alreadyStored && await this.hasBlobFor(transfer.hash);
        if (alreadyStored && !stored) {
            throw new Error('completed local file is no longer available');
        } else if (!alreadyStored && storage?.api?.finalizePartial) {
            const result = await (transfer.pendingWrite = storage.api.finalizePartial(transfer.hash, {
                origin: transfer.storageOrigin || 'remote', spaceKey: transfer.spaceKey,
                session: transfer.partialSession
            }, transfer.controller?.signal));
            stored = result === true || result?.success === true || result?.ok === true;
            if (!stored) throw new Error(result?.error || 'hash verification failed');
        } else if (!alreadyStored) {
            const buffer = new Uint8Array(transfer.size || 0);
            let offset = 0;
            for (let seq = 0; seq < transfer.total; seq++) {
                const chunk = transfer.chunks[seq];
                if (!chunk) throw new Error('missing chunk');
                buffer.set(chunk, offset);
                offset += chunk.byteLength;
            }
            const digest = await crypto.subtle.digest('SHA-256', buffer);
            const actual = Array.from(new Uint8Array(digest))
                .map((byte) => byte.toString(16).padStart(2, '0')).join('');
            if (actual !== transfer.hash) throw new Error('hash mismatch');
            if (this.transfers.get(requestId) !== transfer || transfer.state !== 'verifying') return;
            const blob = new Blob([buffer]);
            stored = !!(await (transfer.pendingWrite = storage?.api?.saveBlob?.(transfer.hash, blob, {
                origin: transfer.storageOrigin || 'remote', spaceKey: transfer.spaceKey
            })));
            if (!stored) throw new Error('failed to persist completed file');
            // Only fallback storage retains the assembled browser Blob.
            this.blobsByHash.set(transfer.hash, blob);
        }

        if (this.transfers.get(requestId) !== transfer || transfer.state !== 'verifying') return;

        if (!this._checkAvatarTransfer(transfer)) return;

        this.transfers.delete(requestId);
        // Verification has committed the blob, so cancellation no longer has
        // a partial transfer to stop. Publish the terminal state before the
        // reservation cleanup yields.
        transfer.state = 'available';
        transfer.updatedAt = Date.now();
        transfer.receivedBytes = transfer.size;
        transfer.completedChunks = transfer.total;
        transfer.completedRanges = transfer.total > 0 ? [[0, transfer.total - 1]] : [];
        transfer.availableChunks = transfer.total;
        transfer.availableRanges = transfer.completedRanges;
        transfer.receivedSet = null;
        transfer.chunks = null;
        transfer.inFlightSeqs?.clear?.();
        transfer.providerSessions?.clear?.();
        transfer.manifestTail = null;
        transfer.pendingWrite = null;
        transfer.fillProviderPromise = null;
        this.persistedPartialsByHash.delete(transfer.hash);
        this._providerWaits.delete(transfer.hash);
        await this._releaseDownloadReservation(transfer.hash);

        // A directory child has a stable manifest cid in the Data window but
        // receives a fresh runtime entity id whenever its folder is expanded.
        // Complete every local view of the same content hash so an expanded
        // child does not remain visually remote after its manifest download.
        const completedFileIds = new Set(transfer.fileIds || [transfer.fileId]);
        for (const [id, file] of this.files) {
            if (file?.hash === transfer.hash) completedFileIds.add(id);
        }
        for (const entity of this.grid.modules.get('core.entities')?.api?.getAll?.() || []) {
            if (entity.type === 'core:file' && entity.data?.hash === transfer.hash) {
                completedFileIds.add(entity.id);
            }
        }
        transfer.fileIds = [...completedFileIds];

        for (const id of transfer.fileIds) {
            const entity = this.grid.modules.get('core.entities')?.api?.get?.(id);
            if (transfer.avatar && !entity && !this.files.has(id)) continue;
            const existing = this.files.get(id) || {};
            const mimeType = entity?.data?.mimeType || existing.mimeType || 'application/octet-stream';
            this.files.set(id, {
                ...existing,
                id,
                name: entity?.data?.name || existing.name || 'file',
                size: transfer.size,
                mimeType,
                hash: transfer.hash,
                owner: entity?.data?.owner || existing.owner ||
                    transfer.recordedProvider || transfer.provider || null
            });
            if (entity?.data) entity.data.size = transfer.size;
            entity?.updateVisualState?.('local');
        }

        const primary = this.grid.modules.get('core.entities')?.api?.get?.(transfer.fileId);
        const primaryFile = this.files.get(transfer.fileId);
        if (!transfer.avatar) this.grid.modules.get('core.ui')?.api?.showNotification?.(
            `Downloaded ${primary?.data?.name || primaryFile?.name || 'file'}`, 3000);
        const snapshot = this._snapshotTransfer(transfer);
        this._emit('transfer-progress', snapshot);
        this._emit('transfer-complete', snapshot);
        this._trimTransferHistory();
        void this._drainAutoDownloadQueue();
        // A slot just freed: let the next parked download take it.
        void this._retryProviderWaits();
    }

    _failTransfer(requestId, reason, transferOverride = null, options = {}) {
        const transfer = transferOverride || this.transfers.get(requestId);
        if (!transfer || transfer.fileHandoff || transfer.recoveredByLocalSearch === true) return;
        clearTimeout(transfer.timer);
        transfer.timer = null;
        transfer.controller?.abort?.();
        void this._cancelAllProviderSessions(transfer);
        this.transfers.delete(requestId);
        void this._releaseDownloadReservation(transfer.hash);
        transfer.state = 'failed';
        transfer.error = reason;
        transfer.updatedAt = Date.now();
        this._compactTransferState(transfer);

        for (const id of transfer.fileIds || [transfer.fileId]) {
            this.grid.modules.get('core.entities')?.api?.get?.(id)?.updateVisualState?.('unavailable');
        }
        if (!options.quiet && !transfer.avatar) {
            this.grid.modules.get('core.ui')?.api?.showNotification?.(
                `File download failed: ${reason}`, 3000);
        }
        // "Try again shortly" is what a provider says when its upload slots are
        // full, which is exactly what a room full of parked downloads provokes
        // when a host reconnects. Park those again so they drain as the
        // provider frees capacity instead of turning into permanent
        // placeholders.
        if (!this._destroyed && this._isRetryableTransferFailure(reason)) {
            this._recordProviderWait(
                transfer.hash,
                transfer.fileIds || [transfer.fileId],
                transfer.recordedProvider || transfer.provider,
                [
                    transfer.provider,
                    ...(transfer.candidateProviders || []),
                    ...(transfer.remainingProviders || [])
                ],
                transfer.automatic,
                transfer.requiredCustody === true);
        }
        this._emit('transfer-failed', this._snapshotTransfer(transfer));
        this._trimTransferHistory();
        void this._drainAutoDownloadQueue();
        void this._retryProviderWaits();
    }

    // Failures that say "this peer cannot serve you right now" rather than
    // "this content is not coming".
    _isRetryableTransferFailure(reason) {
        const text = String(reason || '').toLowerCase();
        return [
            'upload limit reached',
            'too many file requests',
            'provider is offline',
            'requester is offline',
            'transfer timed out',
            'provider did not respond'
        ].some((phrase) => text.includes(phrase));
    }

    _trimTransferHistory(limit = 256) {
        if (this.transfersByHash.size <= limit) return;
        const terminal = [...this.transfersByHash.entries()]
            .filter(([, transfer]) => ['available', 'failed', 'blocked', 'cancelled'].includes(transfer.state))
            .sort((a, b) => (a[1].updatedAt || 0) - (b[1].updatedAt || 0));
        while (this.transfersByHash.size > limit && terminal.length) {
            const [hash] = terminal.shift();
            this.transfersByHash.delete(hash);
        }
    }

    _armTransferTimeout(transfer) {
        clearTimeout(transfer.timer);
        transfer.timer = setTimeout(async () => {
            // A peer that went quiet before sending anything is indistinguishable
            // from one that cannot serve the file. Try the next holder before
            // giving up; a stalled mid-download stays a failure so its durable
            // partial is reported rather than silently re-raced.
            if (transfer.state === 'queued' &&
                await this._advanceToNextProvider(transfer, 'provider did not respond')) return;
            this._failTransfer(transfer.requestId, 'transfer timed out');
        }, TRANSFER_TIMEOUT_MS);
    }

    _armProviderSessionTimeout(transfer, session) {
        clearTimeout(session?.timer);
        if (!this._providerSessionIsActive(transfer, session) ||
            !['queued', 'downloading'].includes(transfer.state)) return;
        session.timer = setTimeout(() => {
            const reason = session.state === 'queued'
                ? 'provider did not respond'
                : 'transfer timed out';
            void this._retireProviderSession(
                transfer, session, reason, { replenish: true });
        }, TRANSFER_TIMEOUT_MS);
    }

    // Space chunks across all active uploads. Even eight simultaneous
    // 4 MiB chunks fit the five-minute deadline at the 128 KiB/s minimum.
    async _paceUpload(upload, bytes, limit) {
        const now = Date.now();
        const duration = bytes * 1000 / (1024 * limit);
        this._uploadAfter = Math.max(now, this._uploadAfter || 0) + duration;
        await new Promise(resolve => {
            const timer = setTimeout(resolve, this._uploadAfter - now);
            const slot = this._uploadAfter;
            upload.cancelPacing = () => {
                clearTimeout(timer);
                if (this._uploadAfter === slot) this._uploadAfter = Math.max(Date.now(), slot - duration);
                resolve();
            };
        });
        delete upload.cancelPacing;
    }

    _armUploadTimeout(upload) {
        clearTimeout(upload?.timer);
        if (!upload || upload.cancelled || !this.activeUploads.has(upload.requestId)) return;
        upload.timer = setTimeout(() => {
            this._cancelUpload(upload);
        }, TRANSFER_TIMEOUT_MS);
    }

    _cancelUpload(upload) {
        if (!upload) return;
        upload.cancelled = true;
        upload.cancelPacing?.();
        clearTimeout(upload.timer);
        if (this.activeUploads.get(upload.requestId) === upload) {
            this.activeUploads.delete(upload.requestId);
        }
    }

    _sendTransferMessage(transfer, payload) {
        const network = this.grid.modules.get('core.network')?.api;
        if (!network?.sendMessage || !transfer?.providerPeerId) return false;
        // Chunk requests stay unsigned for throughput, but only after a signed
        // handshake has bound the unguessable requestId to this exact peer.
        network.sendMessage(transfer.providerPeerId, payload);
        return true;
    }

    async _sendSignedTransferMessage(transfer, payload) {
        if (!transfer?.providerPeerId || !payload?.type) return false;
        const { type, ...body } = payload;
        return await this._sendSignedTransferPayload(transfer.providerPeerId, type, body);
    }

    async _sendSignedTransferPayload(peerId, type, payload) {
        const sendSigned = this.grid.modules.get('core.network')?.api?.sendSignedToPeer;
        if (!sendSigned || !peerId || !type) return false;
        try {
            return !!(await sendSigned(peerId, type, payload));
        } catch (error) {
            console.warn(`[Files] Failed to sign ${type}:`, error);
            return false;
        }
    }

    _unwrapSignedTransferMessage(data) {
        const payload = data?.payload && typeof data.payload === 'object'
            ? data.payload
            : {};
        return {
            payload,
            fromPeerId: data?.fromPeerId || null,
            signer: data?.signer || null,
            verified: data?.verified === true
        };
    }

    _isAuthenticatedTransferPeer(message, expectedPublicKey = null, expectedPeerId = null) {
        if (!message?.verified || !message.fromPeerId || !message.signer) return false;
        if (expectedPeerId && message.fromPeerId !== expectedPeerId) return false;
        if (expectedPublicKey && message.signer !== expectedPublicKey) return false;
        const peer = this.grid.modules.get('core.network')?.api?.getPeerById?.(message.fromPeerId);
        return !!peer?.id && peer.id === message.fromPeerId &&
            !!peer.publicKey && peer.publicKey === message.signer;
    }

    // Blocking is checked against the peer actually sending as well as the
    // uploader whose file this is. A stand-in serving on behalf of an offline
    // uploader must stop the moment either identity is blocked, otherwise
    // blocking someone mid-transfer would still deliver their file.
    _recordedProviderIsBlocked(transfer) {
        const recorded = transfer?.recordedProvider || transfer?.provider;
        return !!recorded && this._isBlockedTransferPeer(null, recorded);
    }

    _transferIsBlocked(transfer, message = null) {
        if (message &&
            this._isBlockedTransferPeer(message.fromPeerId, message.signer)) return true;
        if (this._recordedProviderIsBlocked(transfer)) return true;
        for (const session of this._activeProviderSessions(transfer)) {
            if (this._isBlockedTransferPeer(
                session.providerPeerId, session.provider)) return true;
        }
        for (const provider of transfer?.contributorProviders || []) {
            if (this._isBlockedTransferPeer(null, provider)) return true;
        }
        return false;
    }

    _isBlockedTransferPeer(peerId, publicKey) {
        const blockedUsers = this.grid.modules.get('core.users')?.api?.getBlockedUsers?.() || [];
        if (blockedUsers.includes(publicKey) || blockedUsers.includes(peerId)) return true;

        // The network API predates getBlockedPeers, so tolerate either a
        // future public method or today's manager-owned set without caching it
        // across a core.network reload.
        const network = this.grid.modules.get('core.network');
        const blockedPeers = network?.api?.getBlockedPeers?.() ||
            network?.manager?.getBlockedPeers?.() ||
            network?.manager?.blockedPeers || [];
        return blockedPeers instanceof Set
            ? blockedPeers.has(publicKey) || blockedPeers.has(peerId)
            : blockedPeers.includes?.(publicKey) || blockedPeers.includes?.(peerId);
    }

    _checkUploadRequestRate(publicKey) {
        const now = Date.now();
        if (this._uploadRequestRates.size > 256) {
            for (const [key, timestamps] of this._uploadRequestRates) {
                if (!timestamps.some((timestamp) => now - timestamp < FILE_FETCH_RATE_WINDOW_MS)) {
                    this._uploadRequestRates.delete(key);
                }
            }
        }
        const recent = (this._uploadRequestRates.get(publicKey) || [])
            .filter((timestamp) => now - timestamp < FILE_FETCH_RATE_WINDOW_MS);
        if (recent.length >= MAX_FILE_FETCH_REQUESTS_PER_WINDOW) {
            this._uploadRequestRates.set(publicKey, recent);
            return false;
        }
        recent.push(now);
        this._uploadRequestRates.set(publicKey, recent);
        return true;
    }

    async _isHashSharedInCurrentSpace(
        hash,
        providerPublicKey = null,
        spaceBinding = null,
        { authoritative = false } = {}
    ) {
        if (!this._isValidHash(hash)) return false;
        const activeIds = this.grid.modules.get('core.spaces')?.api?.getActiveEntityIds?.();
        if (!(activeIds instanceof Set)) return false;
        for (const manifest of this._collectCurrentSpaceFileManifests()) {
            if (manifest?.hash !== hash || manifest?.preparing === true ||
                (providerPublicKey && !authoritative &&
                    manifest.owner !== providerPublicKey)) continue;
            // Object/space component JSON is editable by collaborators. Never
            // treat its serialized owner field as proof that the provider
            // intentionally shared a private hash; require the existing signed,
            // destination-bound capability for every component asset.
            if (manifest.assetReference === true) {
                if (providerPublicKey && spaceBinding && await this._verifyShareCapability(
                    manifest, hash, providerPublicKey, spaceBinding)) return true;
                continue;
            }
            return true;
        }
        return false;
    }

    _shareCapabilityData(hash, owner, spaceBinding) {
        const space = this._normalizeTransferSpaceBinding(spaceBinding);
        if (!this._isValidHash(hash) || !owner || !space) return null;
        return { type: 'grid-file-share-v1', hash, owner, space };
    }

    async _createShareCapability(hash, owner, spaceBinding) {
        const data = this._shareCapabilityData(hash, owner, spaceBinding);
        const sign = this.grid.modules.get('core.crypto')?.api?.sign;
        if (!data || typeof sign !== 'function') return null;
        try {
            const signed = await sign(data);
            return signed?.signature && signed?.signer === owner
                ? { version: 1, data: signed.data, signature: signed.signature, signer: signed.signer }
                : null;
        } catch (error) {
            console.warn('[Files] Could not sign file share capability:', error);
            return null;
        }
    }

    async _verifyShareCapability(manifest, hash, providerPublicKey, spaceBinding) {
        const capability = manifest?.shareCapability;
        const expected = this._shareCapabilityData(hash, providerPublicKey, spaceBinding);
        if (!capability || capability.version !== 1 || !expected ||
            capability.signer !== providerPublicKey) return false;
        const actualSpace = this._normalizeTransferSpaceBinding(capability.data?.space);
        if (capability.data?.type !== expected.type || capability.data?.hash !== expected.hash ||
            capability.data?.owner !== expected.owner ||
            JSON.stringify(actualSpace) !== JSON.stringify(expected.space)) return false;
        try {
            return await this.grid.modules.get('core.crypto')?.api?.verify?.(capability) === true;
        } catch {
            return false;
        }
    }

    _findEntityDefinitionManifests(definitions, hash) {
        const matches = [];
        const visitChildren = (children, inheritedOwner = null) => {
            for (const child of children || []) {
                if (child?.isDirectory) visitChildren(child.children, child.owner || inheritedOwner);
                else if (child?.hash === hash) {
                    matches.push({ ...child, owner: child.owner || inheritedOwner || null });
                }
            }
        };
        for (const definition of definitions || []) {
            const data = definition?.data || {};
            if (definition?.type === 'core:file' && data.hash === hash &&
                data.preparing !== true && !data.transient) matches.push(data);
            if (definition?.type === 'core:directory') visitChildren(data.children, data.owner || null);
            if (definition?.type === 'core:module' && data.artifact?.hash === hash) {
                matches.push({
                    ...data.artifact,
                    owner: data.artifact.owner || data.owner || null,
                    assetReference: true
                });
            }
            matches.push(...this._findComponentDefinitionManifests(
                data.components, hash, data.owner || null));
        }
        return matches;
    }

    _findComponentDefinitionManifests(components, hash, inheritedOwner = null) {
        const matches = [];
        const seen = new Set();
        const visit = (value) => {
            if (!value || typeof value !== 'object' || seen.has(value)) return;
            seen.add(value);
            if (!Array.isArray(value) && value.hash === hash &&
                this._isValidHash(value.hash)) {
                matches.push({
                    ...value,
                    owner: value.owner || inheritedOwner || null,
                    assetReference: true
                });
            }
            for (const child of Array.isArray(value) ? value : Object.values(value)) visit(child);
        };
        visit(components);
        return matches;
    }

    async _manifestsAuthorizeShare(manifests, hash, providerPublicKey, spaceBinding) {
        for (const manifest of manifests || []) {
            if (manifest?.owner !== providerPublicKey) continue;
            if (await this._verifyShareCapability(
                manifest, hash, providerPublicKey, spaceBinding)) return true;
        }
        return false;
    }

    async _personalLayerManifestsAuthorizeShare(
        manifests,
        hash,
        providerPublicKey,
        spaceBinding,
        { authoritative = false } = {}
    ) {
        for (const manifest of manifests || []) {
            // `authoritative` means this is our own personal layer and the
            // caller has already confirmed the requester may visit it. Such a
            // requester receives the whole layer snapshot on entry — names,
            // sizes, and hashes included — so re-seeding a file another user
            // placed there widens the route, not the audience. Component and
            // module assets stay owner-signed: that JSON is collaborator
            // editable, which is exactly what the capability defends against.
            if (!authoritative && manifest?.owner !== providerPublicKey) continue;
            if (manifest.assetReference !== true) return true;
            if (manifest?.owner !== providerPublicKey) continue;
            if (await this._verifyShareCapability(
                manifest, hash, providerPublicKey, spaceBinding)) return true;
        }
        return false;
    }

    _normalizeTransferSpaceBinding(value) {
        if (!value || typeof value !== 'object') return null;
        if (value.type === 'plaza') return { type: 'plaza' };
        const ownerPublicKey = value.ownerPublicKey;
        const layerId = Number(value.layerId);
        if (value.type !== 'personal' || typeof ownerPublicKey !== 'string' ||
            ownerPublicKey.length < 1 || ownerPublicKey.length > 16384 ||
            !Number.isSafeInteger(layerId) || layerId < 0) return null;
        return { type: 'personal', ownerPublicKey, layerId };
    }

    _resolveTransferProviders(provider, sourceSpace, avatar = null, providers = null) {
        const network = this.grid.modules.get('core.network');
        // The recorded uploader is the preferred source, but it is only one of
        // the peers holding this content: a file placed by a visitor who has
        // since left, or a space restored from a save another identity authored,
        // still lives in the host's layer. Walk the candidates in preference
        // order rather than dead-ending on the first one that is offline.
        // Blocking that uploader still blocks the file — a stand-in must never
        // become a way around the block.
        const isBlocked = (key) => this._isBlockedTransferPeer(
            network?.api?.getPeerByPublicKey?.(key)?.id || null, key);
        const blocked = !!provider && isBlocked(provider);
        // `providers` carries the peers a previous attempt has not tried
        // yet, so walking the list never restarts from a peer that just declined.
        const candidates = blocked
            ? []
            : (avatar ? [provider] : Array.isArray(providers)
                ? providers
                : this._transferProviderCandidates(provider, sourceSpace)
            ).filter((key) => typeof key === 'string' && key && !isBlocked(key));
        const reachable = candidates
            .map((key) => ({ key, peer: network?.api?.getPeerByPublicKey?.(key) }))
            .filter(({ key, peer }) => !!peer?.id && peer.publicKey === key);
        return { blocked, candidates, reachable };
    }

    // Peers worth asking for a hash, most likely to hold it first: the manifest
    // owner uploaded it; the host of the space we are standing in serves that
    // space's content; anyone else in this space may have downloaded it already
    // and can re-seed it. Bounded so one missing file cannot fan out into a
    // request storm across a crowded space.
    _transferProviderCandidates(recordedProvider, spaceBinding = null) {
        const candidates = [];
        const self = this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey;
        const push = (key) => {
            if (typeof key !== 'string' || !key || key === self) return;
            if (!candidates.includes(key)) candidates.push(key);
        };
        push(recordedProvider);
        // The host of the space holding this file, which for a layer we keep
        // loaded in the background is not the space we are standing in.
        const binding = spaceBinding || this._getTransferSpaceBinding();
        if (binding?.type === 'personal') push(binding.ownerPublicKey);
        const colocated = this.grid.modules.get('core.presence')
            ?.api?.getColocatedPublicKeys?.({ requireActivity: true }) || [];
        for (const key of colocated) {
            if (candidates.length >= MAX_PROVIDER_CANDIDATES) break;
            push(key);
        }
        return candidates.slice(0, MAX_PROVIDER_CANDIDATES);
    }

    _swarmWidthForSize(size, total = null) {
        // Synchronized entity metadata is only a hint: it may overstate the
        // blob that a provider actually has. Until either a durable partial or
        // the first authenticated provider manifest supplies `total`, reserve
        // only one upload slot. The accepted manifest re-enters
        // _fillProviderSlots() and widens the swarm against its authoritative
        // chunk count.
        const chunkCount = Number.isSafeInteger(total) && total > 0 ? total : 1;
        return Math.max(1, Math.min(MAX_ACTIVE_SWARM_PROVIDERS, chunkCount));
    }

    _providerSessionForRequest(requestId) {
        const session = this.transferSessions.get(requestId);
        if (session) return session;
        // Compact unit fixtures and reload-era records predate provider
        // sessions. Treat their one request as a legacy session so malformed
        // payload and recovery paths retain the same fail-closed behavior.
        const transfer = this.transfers.get(requestId);
        if (!transfer) return null;
        return {
            legacy: true,
            transfer,
            requestId,
            provider: transfer.provider,
            providerPeerId: transfer.providerPeerId,
            requestedSeq: transfer.requestedSeq,
            state: transfer.state
        };
    }

    _providerSessionIsActive(transfer, session) {
        if (!transfer || !session ||
            this.transfers.get(transfer.requestId) !== transfer) return false;
        if (session.legacy) return true;
        return transfer.providerSessions?.get(session.requestId) === session &&
            this.transferSessions.get(session.requestId) === session;
    }

    _activeProviderSessions(transfer) {
        return [...(transfer?.providerSessions?.values?.() || [])]
            .filter((session) =>
                this.transferSessions.get(session.requestId) === session &&
                !['failed', 'cancelled'].includes(session.state));
    }

    async _startProviderSession(transfer, provider, peer, {
        requestId = crypto.randomUUID(),
        deferTerminal = false
    } = {}) {
        if (!this._providerSessionIsActive(transfer, {
            legacy: true,
            transfer
        }) || !provider || !peer?.id || peer.publicKey !== provider) return false;
        if (!this._checkAvatarTransfer(transfer)) return false;
        if (transfer.avatar && provider !== transfer.avatar.publicKey) return false;
        if (this._recordedProviderIsBlocked(transfer) ||
            this._isBlockedTransferPeer(peer.id, provider)) return false;
        if (this._activeProviderSessions(transfer).some(
            (session) => session.provider === provider)) return false;

        const session = {
            transfer,
            requestId,
            provider,
            providerPeerId: peer.id,
            state: 'queued',
            requestedSeq: null,
            contributedBytes: 0,
            startedAt: Date.now(),
            updatedAt: Date.now(),
            timer: null
        };
        transfer.providerSessions.set(requestId, session);
        this.transferSessions.set(requestId, session);
        if (transfer.providerSessions.size === 1) {
            transfer.provider = provider;
            transfer.providerPeerId = peer.id;
        }

        if (this._fetchWindows.size > 256) {
            for (const [key, times] of this._fetchWindows) {
                if (!times.length || Date.now() - times.at(-1) >= FILE_FETCH_RATE_WINDOW_MS) {
                    this._fetchWindows.delete(key);
                }
            }
        }
        const recent = this._fetchWindows.get(provider) || [];
        recent.push(Date.now());
        if (recent.length > MAX_FILE_FETCH_REQUESTS_PER_WINDOW) recent.shift();
        this._fetchWindows.set(provider, recent);
        let sent = false;
        try {
            sent = await this.grid.modules.get('core.network')?.api?.sendSignedToPeer?.(
                peer.id,
                'file-fetch-request',
                {
                    requestId,
                    hash: transfer.hash,
                    haveRanges: transfer.completedRanges || [],
                    space: transfer.sourceSpace,
                    ...(transfer.avatar ? { purpose: 'avatar' } : {})
                }
            );
        } catch (error) {
            console.warn('[Files] Failed to sign file request:', error);
        }

        if (!this._providerSessionIsActive(transfer, session)) {
            if (sent) {
                void this._sendSignedTransferPayload(peer.id, 'file-fetch-cancel', { requestId });
            }
            return !!sent;
        }
        if (!sent) {
            clearTimeout(session.timer);
            transfer.providerSessions.delete(requestId);
            this.transferSessions.delete(requestId);
            transfer.failedProviders?.add(provider);
            transfer.lastProviderError = 'provider is offline';
            // Do not let a later, authoritative decline from another seeder
            // erase this reconnect path. Exhaustion prefers the remembered
            // retryable condition and parks the aggregate for a roster-driven
            // retry.
            transfer.retryableProviderError = 'provider is offline';
            if (!deferTerminal) await this._handleProviderExhaustion(transfer);
            return false;
        }

        this._armProviderSessionTimeout(transfer, session);
        return true;
    }

    _queueProviderManifest(transfer, session, payload) {
        const previous = transfer.manifestTail || Promise.resolve();
        const pending = previous
            .catch(() => {})
            .then(() => this._acceptProviderManifest(transfer, session, payload));
        transfer.manifestTail = pending;
        return pending;
    }

    async _acceptProviderManifest(transfer, session, payload) {
        if (!this._providerSessionIsActive(transfer, session) ||
            !['queued', 'downloading'].includes(transfer.state)) return;

        if (!this._checkAvatarTransfer(transfer)) return;
        const size = Number(payload.size);
        if (transfer.avatar && size !== transfer.avatar.size) {
            this._failTransfer(transfer.requestId, 'avatar size mismatch');
            return;
        }
        const total = Number(payload.total);
        const chunkSize = Number(payload.chunkSize) || TRANSFER_CHUNK_BYTES;
        const expectedTotal = Math.max(1, Math.ceil(size / chunkSize));
        if (!Number.isSafeInteger(total) || total !== expectedTotal ||
            chunkSize !== TRANSFER_CHUNK_BYTES ||
            !Number.isFinite(size) || size < 0) {
            await this._retireProviderSession(
                transfer, session, 'invalid transfer manifest', { replenish: true });
            return;
        }

        if (transfer.state === 'queued') {
            if (transfer.hadPartial && (
                transfer.total !== total ||
                transfer.size !== size ||
                transfer.chunkSize !== chunkSize
            )) {
                const deletePartial = this.grid.modules.get('core.storage')?.api?.deletePartial;
                if (deletePartial) {
                    const deleted = await deletePartial(transfer.hash, transfer.partialSession);
                    if (!deleted) {
                        this._failTransfer(
                            transfer.requestId,
                            'failed to discard incompatible partial file');
                        return;
                    }
                }
                if (this.transfers.get(transfer.requestId) !== transfer ||
                    transfer.state !== 'queued') return;
                transfer.receivedSet.clear();
                transfer.completedRanges = [];
                transfer.receivedBytes = 0;
                transfer.hadPartial = false;
                transfer.partialSession = crypto.randomUUID();
                transfer.total = total;
                transfer.size = size;
                transfer.chunkSize = chunkSize;
                await this._restartProviderSessionsAfterPartialReset(transfer);
                return;
            }

            const policyResult = await this._allowRemoteDownload(
                Math.max(0, size - transfer.receivedBytes),
                {
                    automatic: transfer.automatic,
                    requiredCustody: transfer.requiredCustody === true,
                    fileSize: size,
                    keepHash: transfer.hash
                });
            if (this.transfers.get(transfer.requestId) !== transfer ||
                transfer.state !== 'queued') {
                if (policyResult.ok && !transfer.fileHandoff) await this._releaseDownloadReservation(transfer.hash);
                return;
            }
            if (!policyResult.ok) {
                this._failTransfer(
                    transfer.requestId,
                    policyResult.message,
                    transfer,
                    { quiet: transfer.automatic });
                return;
            }

            transfer.total = total;
            transfer.size = size;
            transfer.chunkSize = chunkSize;
            transfer.availableChunks = total;
            transfer.availableRanges = total > 0 ? [[0, total - 1]] : [];
            transfer.state = 'downloading';
            this._applyAuthoritativeSize(transfer.hash, size, transfer.fileIds);
            this._emitTransferProgress(transfer, true);
        } else if (
            transfer.total !== total ||
            transfer.size !== size ||
            transfer.chunkSize !== chunkSize
        ) {
            await this._retireProviderSession(
                transfer, session, 'provider manifest does not match the active transfer',
                { replenish: true });
            return;
        }

        if (!this._checkAvatarTransfer(transfer)) return;
        if (!this._providerSessionIsActive(transfer, session) ||
            transfer.state !== 'downloading') return;
        clearTimeout(session.timer);
        session.timer = null;
        session.state = 'ready';
        session.updatedAt = Date.now();
        transfer.provider = session.provider;
        transfer.providerPeerId = session.providerPeerId;

        if (transfer.receivedSet.size >= total) {
            this._completeTransfer(transfer.requestId).catch((error) =>
                this._failTransfer(
                    transfer.requestId,
                    error?.message || 'failed to finalize file'));
            return;
        }
        this._scheduleTransferChunks(transfer);
        void this._fillProviderSlots(transfer);
    }

    async _restartProviderSessionsAfterPartialReset(transfer) {
        const providers = [
            ...this._activeProviderSessions(transfer).map((session) => session.provider),
            ...(transfer.remainingProviders || []),
            ...(transfer.candidateProviders || [])
        ].filter((value, index, values) =>
            typeof value === 'string' && value && values.indexOf(value) === index);
        void this._cancelAllProviderSessions(transfer);
        transfer.failedProviders?.clear();
        transfer.lastProviderError = null;
        transfer.retryableProviderError = null;
        transfer.remainingProviders = providers;
        transfer.inFlightSeqs?.clear();
        transfer.requestedSeq = null;
        await this._fillProviderSlots(transfer);
        await this._handleProviderExhaustion(transfer);
    }

    async _retireProviderSession(transfer, session, reason, {
        replenish = false,
        markFailed = true,
        sendCancel = true
    } = {}) {
        if (!transfer || !session) return false;
        if (session.legacy) {
            this._failTransfer(transfer.requestId, reason, transfer, {
                quiet: transfer.automatic
            });
            return true;
        }
        if (!this._providerSessionIsActive(transfer, session)) return false;

        clearTimeout(session.timer);
        session.timer = null;
        session.state = 'failed';
        session.updatedAt = Date.now();
        if (session.requestedSeq !== null) {
            transfer.inFlightSeqs?.delete(session.requestedSeq);
            session.requestedSeq = null;
        }
        if (session.requestId === transfer.requestId) transfer.requestedSeq = null;
        transfer.providerSessions.delete(session.requestId);
        this.transferSessions.delete(session.requestId);
        if (markFailed) transfer.failedProviders?.add(session.provider);
        transfer.lastProviderError = reason;
        if (this._isRetryableTransferFailure(reason)) {
            transfer.retryableProviderError = reason;
        }
        if (sendCancel) {
            void this._sendSignedTransferPayload(
                session.providerPeerId,
                'file-fetch-cancel',
                { requestId: session.requestId });
        }

        if (!['queued', 'downloading'].includes(transfer.state) ||
            this.transfers.get(transfer.requestId) !== transfer) return true;
        if (transfer.state === 'downloading') this._scheduleTransferChunks(transfer);
        if (replenish) await this._fillProviderSlots(transfer);
        await this._handleProviderExhaustion(transfer);
        return true;
    }

    async _fillProviderSlots(transfer) {
        if (!transfer || !['queued', 'downloading'].includes(transfer.state) ||
            this.transfers.get(transfer.requestId) !== transfer) return 0;
        if (this._recordedProviderIsBlocked(transfer)) {
            this._failTransfer(transfer.requestId, 'provider is blocked');
            return 0;
        }
        if (transfer.fillProviderPromise) return await transfer.fillProviderPromise;

        const fill = async () => {
            const refreshed = transfer.avatar ? [transfer.avatar.publicKey]
                : this._transferProviderCandidates(transfer.recordedProvider);
            transfer.candidateProviders ||= [];
            transfer.remainingProviders ||= [];
            for (const key of refreshed) {
                const peer = this.grid.modules.get('core.network')
                    ?.api?.getPeerByPublicKey?.(key);
                if (this._isBlockedTransferPeer(peer?.id || null, key)) {
                    transfer.failedProviders?.add(key);
                    continue;
                }
                if (!transfer.candidateProviders.includes(key)) {
                    transfer.candidateProviders.push(key);
                }
                const active = this._activeProviderSessions(transfer)
                    .some((session) => session.provider === key);
                if (!active && !transfer.failedProviders?.has(key) &&
                    !transfer.remainingProviders.includes(key)) {
                    transfer.remainingProviders.push(key);
                }
            }

            const target = this._swarmWidthForSize(transfer.size, transfer.total);
            let started = 0;
            while (this._activeProviderSessions(transfer).length < target) {
                const network = this.grid.modules.get('core.network')?.api;
                const index = transfer.remainingProviders.findIndex((key) => {
                    if (transfer.failedProviders?.has(key)) return false;
                    const peer = network?.getPeerByPublicKey?.(key);
                    return !!peer?.id && peer.publicKey === key &&
                        !this._isBlockedTransferPeer(peer.id, key);
                });
                if (index < 0) break;
                const [provider] = transfer.remainingProviders.splice(index, 1);
                const peer = network.getPeerByPublicKey(provider);
                if (await this._startProviderSession(
                    transfer, provider, peer, { deferTerminal: true })) {
                    started++;
                }
                if (this.transfers.get(transfer.requestId) !== transfer ||
                    !['queued', 'downloading'].includes(transfer.state)) break;
            }
            transfer.hasUnreachableProviders = transfer.remainingProviders.some((key) => {
                if (transfer.failedProviders?.has(key)) return false;
                const peer = this.grid.modules.get('core.network')?.api?.getPeerByPublicKey?.(key);
                return !peer?.id || peer.publicKey !== key;
            });
            return started;
        };
        transfer.fillProviderPromise = fill();
        try {
            return await transfer.fillProviderPromise;
        } finally {
            transfer.fillProviderPromise = null;
        }
    }

    async _handleProviderExhaustion(transfer) {
        if (!transfer || !['queued', 'downloading'].includes(transfer.state) ||
            this.transfers.get(transfer.requestId) !== transfer ||
            this._activeProviderSessions(transfer).length > 0) return false;
        const reason = transfer.hasUnreachableProviders
            ? 'provider is offline'
            : (transfer.retryableProviderError ||
                transfer.lastProviderError ||
                'content not available on any peer');
        this._failTransfer(transfer.requestId, reason, transfer, {
            quiet: transfer.automatic
        });
        return true;
    }

    _cancelAllProviderSessions(transfer) {
        const pending = [];
        for (const session of this._activeProviderSessions(transfer)) {
            clearTimeout(session.timer);
            session.timer = null;
            session.state = 'cancelled';
            if (session.requestedSeq !== null) {
                transfer.inFlightSeqs?.delete(session.requestedSeq);
                session.requestedSeq = null;
            }
            transfer.providerSessions.delete(session.requestId);
            this.transferSessions.delete(session.requestId);
            pending.push(this._sendSignedTransferPayload(
                session.providerPeerId,
                'file-fetch-cancel',
                { requestId: session.requestId }));
        }
        transfer.requestedSeq = null;
        return Promise.allSettled(pending);
    }

    // A provider that cannot serve the hash is not the end of the download:
    // retire this attempt and ask the next peer that might hold it.
    async _advanceToNextProvider(transfer, reason) {
        const session = this._activeProviderSessions(transfer)[0];
        if (!session || this._destroyed) return false;
        console.warn(`[Files] ${reason}; replacing a peer serving ${transfer.hash.slice(0, 8)}`);
        await this._retireProviderSession(
            transfer, session, reason, { replenish: true });
        return this.transfers.get(transfer.requestId) === transfer &&
            ['queued', 'downloading'].includes(transfer.state);
    }

    _recordProviderWait(hash, fileIds, recordedProvider, providers, automatic,
        requiredCustody = false) {
        if (this.transfersByHash.get(hash)?.avatar) return;
        if (!this._isValidHash(hash)) return;
        const existing = this._providerWaits.get(hash);
        const ids = new Set([...(existing?.fileIds || []), ...(fileIds || [])]);
        if (!existing && this._providerWaits.size >= MAX_PROVIDER_WAITS) {
            // Oldest first: a wait nobody has looked at for the longest is the
            // least likely to still matter to the user.
            const oldest = [...this._providerWaits.entries()]
                .sort((a, b) => (a[1].updatedAt || 0) - (b[1].updatedAt || 0))[0];
            if (oldest) this._providerWaits.delete(oldest[0]);
        }
        this._providerWaits.set(hash, {
            hash,
            fileIds: [...ids],
            // The manifest owner is remembered separately: a walk can park with
            // only the peers it had left to try, and the retry must still start
            // from the uploader rather than from whoever was next in that list.
            recordedProvider: recordedProvider || existing?.recordedProvider || null,
            providers: [...new Set([
                recordedProvider,
                ...(providers || []),
                ...(existing?.providers || [])
            ])].filter((key) => typeof key === 'string' && key),
            // Only a wait whose every attempt was automatic retries quietly; a
            // deliberate Download makes the retry user-initiated so its outcome
            // is reported the way the user expects.
            automatic: automatic === true && (existing ? existing.automatic : true),
            requiredCustody: requiredCustody === true || existing?.requiredCustody === true,
            // A wait that keeps being turned away stops retrying itself and
            // waits for a fresh roster event, so a peer that always declines
            // cannot become a retry loop.
            attempts: existing?.attempts || 0,
            updatedAt: Date.now()
        });
    }

    // Every download that is holding, or about to hold, one of the provider's
    // upload slots. `transfersByHash` is the right map to scan rather than
    // `transfers`: a request reserves its hash there as `starting` and then
    // awaits storage and admission before it registers, and two drains running
    // back to back would each read a stale count and admit one more.
    _activeTransferCount() {
        let active = 0;
        for (const transfer of this.transfersByHash.values()) {
            if (['starting', 'queued', 'downloading', 'verifying'].includes(transfer.state)) {
                active++;
            }
        }
        return active;
    }

    // Retry parked downloads once a provider identity appears in the roster.
    // `publicKey` is null for a fresh connection or a freed transfer slot,
    // where every parked wait is worth re-examining.
    async _retryProviderWaits(publicKey = null) {
        if (this._destroyed || this._providerWaits.size === 0) return;
        if (this._retryingProviderWaits) return;
        const network = this.grid.modules.get('core.network');
        if (!network?.api?.getPeerByPublicKey) return;
        this._retryingProviderWaits = true;
        try {
            // Same priority as the auto-download queue: waits on the layer being
            // rendered are retried first, and a background layer's waits take
            // only the slots the foreground leaves free.
            const ordered = [...this._providerWaits]
                .map(([hash, wait]) => ({
                    hash, wait, rank: this._downloadLayerRank(wait.fileIds)
                }))
                .sort((a, b) => a.rank - b.rank);
            for (const { hash, wait, rank } of ordered) {
                if (this._destroyed) return;
                if (this._providerWaits.get(hash) !== wait) continue;
                const fileId = wait.fileIds.find((id) =>
                    this.grid.modules.get('core.entities')?.api?.get?.(id) || this.files.has(id))
                    || wait.fileIds[0];
                if (!fileId) {
                    this._providerWaits.delete(hash);
                    continue;
                }
                const providers = this._transferProviderCandidates(
                    wait.recordedProvider,
                    this._transferSpaceBindingForFile(fileId));
                for (const key of wait.providers) {
                    if (!providers.includes(key)) providers.push(key);
                }
                const named = !!publicKey && providers.includes(publicKey);
                const reachable = publicKey
                    ? named
                    : providers.some((key) => {
                        const peer = network.api.getPeerByPublicKey(key);
                        return !!peer?.id && peer.publicKey === key;
                    });
                if (!reachable) continue;
                // A provider that has just appeared is new information, so it
                // earns this wait a fresh set of attempts.
                if (named) wait.attempts = 0;
                if (wait.attempts >= MAX_PROVIDER_WAIT_ATTEMPTS) continue;
                const active = this.transfersByHash.get(hash);
                if (active && ['starting', 'queued', 'downloading', 'verifying'].includes(active.state)) {
                    continue;
                }
                // A provider serves only MAX_ACTIVE_UPLOADS_PER_PEER transfers
                // at once, so starting every parked download the moment a host
                // reconnects turns most of a room into 'upload limit reached'.
                // Leave the rest parked; each finished transfer re-runs this
                // sweep, which drains them at the rate the provider accepts.
                if (this._activeTransferCount() >= MAX_CONCURRENT_AUTO_DOWNLOADS) {
                    if (!(await this._yieldBackgroundSlotForForeground(rank === 0))) return;
                    // Pausing re-drives the drain, which may take the freed slot
                    // for a queued foreground file. Either way the foreground
                    // got it; do not start a third transfer on top.
                    if (this._activeTransferCount() >= MAX_CONCURRENT_AUTO_DOWNLOADS) return;
                }
                // Ranked waits are sorted foreground-first, so the rest of this
                // sweep is background too once the reserved slot is taken.
                if (rank > 0 && !this._backgroundDownloadSlotFree()) return;
                if (await this.hasBlobFor(hash)) {
                    this._providerWaits.delete(hash);
                    continue;
                }
                if (this._destroyed) return;
                wait.attempts++;
                await this.requestTransfer(fileId, wait.recordedProvider || null, {
                    automatic: wait.automatic,
                    requiredCustody: wait.requiredCustody === true
                });
            }
        } finally {
            this._retryingProviderWaits = false;
        }
    }

    _spaceBindingForContext(context) {
        if (context?.type === 'plaza') return { type: 'plaza' };
        const spaces = this.grid.modules.get('core.spaces')?.api;
        const currentUser = this.grid.modules.get('core.users')?.api?.getCurrentUser?.();
        const ownerPublicKey = context?.type === 'visiting'
            ? context.owner
            : (context?.owner || currentUser?.publicKey);
        const layerId = context?.targetLayer ?? spaces?.getActiveLayer?.();
        return this._normalizeTransferSpaceBinding({
            type: 'personal', ownerPublicKey, layerId
        });
    }

    _getTransferSpaceBinding() {
        return this._spaceBindingForContext(
            this.grid.modules.get('core.spaces')?.api?.getContext?.());
    }

    // The layer an object actually lives in, which is not always the one we are
    // standing in: a layer kept loaded in the background keeps receiving objects
    // from the visitors in it. Anything that names a space on this object's
    // behalf — the capability a provider checks, the storage scope its bytes are
    // filed under — has to name that layer rather than the camera's, or the
    // provider is asked to authorize a room the file was never placed in.
    _entityLayerContext(fileId) {
        const spaces = this.grid.modules.get('core.spaces')?.api;
        const runtimeLayerId = spaces?.getEntityLayerId?.(fileId);
        if (!Number.isSafeInteger(runtimeLayerId)) return null;
        return spaces?.getLayerContext?.(runtimeLayerId) || null;
    }

    _transferSpaceBindingForFile(fileId) {
        const context = this._entityLayerContext(fileId);
        if (context) return this._spaceBindingForContext(context);
        const file = this.files.get(fileId);
        // Component assets can be reviewed before entry or used by a loaded
        // background layer. Providers still verify this signed space binding
        // and the requester's access; the camera's current space is irrelevant.
        if (file?.assetReference === true) {
            const binding = this._normalizeTransferSpaceBinding(file.shareCapability?.data?.space);
            if (binding) return binding;
        }
        const recorded = file?.requiredCustody === true
            ? this._normalizeTransferSpaceBinding(file.sourceSpace)
            : null;
        if (recorded) return recorded;
        return this._getTransferSpaceBinding();
    }

    _spaceKeyForFile(fileId) {
        const context = this._entityLayerContext(fileId);
        if (context) return this._spaceKeyForContext(context);
        const file = this.files.get(fileId);
        if (file?.assetReference === true) {
            const binding = this._normalizeTransferSpaceBinding(file.shareCapability?.data?.space);
            if (binding) return this._spaceKeyForTransferBinding(binding);
        }
        const recorded = file?.requiredCustody === true
            ? this._normalizeTransferSpaceBinding(file.sourceSpace)
            : null;
        if (recorded) return this._spaceKeyForTransferBinding(recorded);
        return this._getCurrentSpaceKey();
    }

    _spaceKeyForTransferBinding(value) {
        const binding = this._normalizeTransferSpaceBinding(value);
        if (!binding) return this._getCurrentSpaceKey();
        if (binding.type === 'plaza') return 'plaza';
        const currentUser = this.grid.modules.get('core.users')?.api?.getCurrentUser?.();
        const currentKey = currentUser?.publicKey || currentUser?.id || 'local';
        return binding.ownerPublicKey === currentUser?.publicKey
            ? `personal:${currentKey}:${binding.layerId}`
            : `visiting:${binding.ownerPublicKey}:${binding.layerId}`;
    }

    // Bytes retained by the owner of a personal layer are durable layer data,
    // even when another identity originally uploaded them. Keep the manifest's
    // uploader/capability intact for authorization, but classify the local
    // copy as owned so cache cleanup cannot erase content the host persists.
    _downloadStorageOrigin(spaceBinding) {
        const binding = this._normalizeTransferSpaceBinding(spaceBinding);
        const currentUserKey = this.grid.modules.get('core.users')?.api
            ?.getCurrentUser?.()?.publicKey || null;
        return binding?.type === 'personal' && !!currentUserKey &&
            binding.ownerPublicKey === currentUserKey
            ? 'owned'
            : 'remote';
    }

    // Content-addressed storage means every downloader is also a seed. A peer
    // that is standing in the same space as the requester may serve a plain
    // file hash that space contains, so a room's content survives its uploader
    // going offline instead of becoming unreachable.
    //
    // Three conditions, each closing a different hole:
    //   * the requested space binding must be the space we are actually in, so
    //     a hash cannot be pulled out of a room we merely visited once;
    //   * the requester must report standing in it too, checked strictly so an
    //     unplaceable peer counts as absent rather than present;
    //   * the hash must appear in that space's live content as a plain file.
    //     Component and module assets are excluded here exactly as they are
    //     everywhere else — that JSON is collaborator editable, so only the
    //     manifest owner's signed capability may release those.
    //
    // Deliberate consequence: once a peer has the bytes, the layer owner can no
    // longer withdraw them from someone still in the room. That is inherent to
    // re-seeding — the peer already holds the file — and matches how the rest
    // of the space content behaves.
    async _mayReseedInSpace(hash, requesterPublicKey, spaceBinding) {
        if (privacy(this.grid)?.settings.redistribution === false) return false;
        if (!this._isValidHash(hash) || !requesterPublicKey || !spaceBinding) return false;
        const context = this.grid.modules.get('core.spaces')?.api?.getContext?.();
        if (!context) return false;
        const here = spaceBinding.type === 'plaza'
            ? context.type === 'plaza'
            : context.type === 'visiting' &&
                context.owner === spaceBinding.ownerPublicKey &&
                (context.targetLayer ?? 0) === spaceBinding.layerId;
        if (!here) return false;
        const colocated = this.grid.modules.get('core.presence')
            ?.api?.isColocated?.(requesterPublicKey, { requireActivity: true });
        if (colocated !== true) return false;
        if (!(await this.hasBlobFor(hash))) return false;
        return this._collectCurrentSpaceFileManifests().some((manifest) =>
            manifest?.hash === hash && manifest?.preparing !== true &&
            manifest?.assetReference !== true);
    }

    async _authorizeUploadHash(hash, requesterPublicKey, spaceBinding) {
        if (!this._isValidHash(hash) || !requesterPublicKey || !spaceBinding) return false;
        const spacesModule = this.grid.modules.get('core.spaces');
        const spaces = spacesModule?.api;
        const context = spaces?.getContext?.() || null;
        const providerPublicKey = this.grid.modules.get('core.users')
            ?.api?.getCurrentUser?.()?.publicKey;
        if (!providerPublicKey) return false;

        if (spaceBinding.type === 'plaza') {
            // Plaza is public, but a peer may not forge another provider's
            // manifest. The provider signature binds the exact hash to Plaza.
            const manifests = context?.type === 'plaza'
                ? this._collectCurrentSpaceFileManifests().filter((item) => item.hash === hash)
                : [
                    ...this._findEntityDefinitionManifests(
                        spacesModule?.manager?.plazaState?.entities, hash),
                    ...this._findComponentDefinitionManifests(
                        spacesModule?.manager?.plazaState?.components, hash)
                ];
            return await this._manifestsAuthorizeShare(
                manifests, hash, providerPublicKey, spaceBinding)
                || await this._mayReseedInSpace(hash, requesterPublicKey, spaceBinding);
        }

        // A provider may intentionally put its own file into another user's
        // layer. In that case it is not authoritative for the layer, so only
        // its own signed, space-bound capability can authorize serving bytes —
        // or the re-seeding rule below, which requires standing in that space
        // rather than owning the content.
        if (spaceBinding.ownerPublicKey !== providerPublicKey) {
            const manifests = [
                ...this._collectCurrentSpaceFileManifests()
                    .filter((manifest) => manifest?.hash === hash),
                ...[...this.files.values()]
                    .filter((manifest) => manifest?.hash === hash)
            ];
            return await this._manifestsAuthorizeShare(
                manifests, hash, providerPublicKey, spaceBinding)
                || await this._mayReseedInSpace(hash, requesterPublicKey, spaceBinding);
        }

        // We are authoritative only for our own personal layers. Apply the
        // same owner-side visit check used by space snapshot requests before
        // revealing or serving any hash from that layer.
        let allowed = requesterPublicKey === providerPublicKey;
        if (!allowed) {
            const canVisit = this.grid.modules.get('core.permissions')?.api?.canUserVisitLayer;
            if (!canVisit) return false;
            try {
                allowed = canVisit(requesterPublicKey, spaceBinding.layerId) === true;
            } catch {
                return false;
            }
        }
        if (!allowed) return false;

        // We own this layer and the requester is allowed into it, so we are the
        // authority for what it contains — including a file some other visitor
        // placed here and whose uploader may now be offline.
        const authoritative = true;
        const layerId = spaceBinding.layerId;
        if (context?.type === 'personal' &&
            (context.targetLayer ?? spaces?.getActiveLayer?.()) === layerId &&
            await this._isHashSharedInCurrentSpace(
                hash, providerPublicKey, spaceBinding, { authoritative })) {
            return true;
        }

        // Loaded inactive layers remain in SpaceManager's layer registry. It
        // is newer than the debounced disk snapshot, so treat it as
        // authoritative (including a recent deletion).
        const manager = spacesModule?.manager;
        if (manager?.layerEntities instanceof Map && manager.layerEntities.has(layerId)) {
            const ids = manager.layerEntities.get(layerId);
            const entities = this.grid.modules.get('core.entities')?.api;
            const manifests = [];
            for (const id of ids || []) {
                const entity = entities?.get?.(id);
                manifests.push(...this._findEntityDefinitionManifests([entity], hash));
            }
            manifests.push(...this._findComponentDefinitionManifests(
                manager.layerComponents?.get?.(layerId), hash));
            return await this._personalLayerManifestsAuthorizeShare(
                manifests, hash, providerPublicKey, spaceBinding, { authoritative });
        }

        let snapshot = manager?.persistedState?.layers?.[layerId] ||
            manager?.persistedState?.layers?.[String(layerId)] || null;
        if (!snapshot) {
            try {
                const state = await this.grid.modules.get('core.storage')?.api?.readFile?.('space_state.json');
                snapshot = state?.layers?.[layerId] || state?.layers?.[String(layerId)] || null;
            } catch {
                return false;
            }
        }
        if (!snapshot) return false;
        const recordedOwner = snapshot.layerInfo?.owner;
        if (recordedOwner && recordedOwner !== providerPublicKey) return false;
        const manifests = [
            ...this._findEntityDefinitionManifests(snapshot.entities, hash),
            ...this._findComponentDefinitionManifests(snapshot.components, hash)
        ];
        return await this._personalLayerManifestsAuthorizeShare(
            manifests, hash, providerPublicKey, spaceBinding, { authoritative });
    }

    _chunkByteLength(seq, total, chunkSize, size) {
        if (!Number.isSafeInteger(seq) || seq < 0 || seq >= total) return 0;
        return Math.max(0, Math.min(chunkSize, size - seq * chunkSize));
    }

    _byteCountForChunkRanges(ranges, total, chunkSize, size) {
        let bytes = 0;
        for (const [start, end] of ranges || []) {
            const chunkCount = end - start + 1;
            bytes += chunkCount * chunkSize;
            if (end === total - 1) {
                bytes -= chunkSize - this._chunkByteLength(end, total, chunkSize, size);
            }
        }
        return Math.min(size, Math.max(0, bytes));
    }

    _findNextMissingUploadSeq(haveRanges, servedSet, start, total) {
        let seq = Math.max(0, start || 0);
        while (seq < total) {
            if (!this._rangeContains(haveRanges, seq) && !servedSet.has(seq)) return seq;
            seq++;
        }
        return null;
    }

    _isExpectedBase64Chunk(value, expectedBytes) {
        if (typeof value !== 'string' || !Number.isSafeInteger(expectedBytes) || expectedBytes < 0) {
            return false;
        }
        const expectedLength = 4 * Math.ceil(expectedBytes / 3);
        if (value.length !== expectedLength) return false;
        if (expectedBytes === 0) return value.length === 0;

        const padding = expectedBytes % 3 === 0 ? 0 : 3 - (expectedBytes % 3);
        const bodyEnd = value.length - padding;
        for (let i = 0; i < value.length; i++) {
            const code = value.charCodeAt(i);
            if (i >= bodyEnd) {
                if (code !== 61) return false; // '='
                continue;
            }
            const valid = (code >= 65 && code <= 90) ||
                (code >= 97 && code <= 122) ||
                (code >= 48 && code <= 57) || code === 43 || code === 47;
            if (!valid) return false;
        }
        return true;
    }

    _nextUnassignedChunk(transfer) {
        if (!transfer?.total) return null;
        const start = Math.max(0, Math.min(
            transfer.total - 1,
            Number.isSafeInteger(transfer.nextSeqHint) ? transfer.nextSeqHint : 0));
        const available = (seq) =>
            !transfer.receivedSet.has(seq) && !transfer.inFlightSeqs?.has(seq);
        for (let seq = start; seq < transfer.total; seq++) {
            if (available(seq)) return seq;
        }
        for (let seq = 0; seq < start; seq++) {
            if (available(seq)) return seq;
        }
        return null;
    }

    _sendProviderSessionMessage(session, payload) {
        const network = this.grid.modules.get('core.network')?.api;
        if (!network?.sendMessage || !session?.providerPeerId) return false;
        // Chunk requests stay unsigned for throughput, but only after a signed
        // handshake has bound this unguessable requestId to this exact peer.
        network.sendMessage(session.providerPeerId, payload);
        return true;
    }

    _scheduleTransferChunks(transfer) {
        if (!transfer || transfer.state !== 'downloading' ||
            this.transfers.get(transfer.requestId) !== transfer) return false;
        let scheduled = false;
        for (const session of this._activeProviderSessions(transfer)) {
            if (session.state !== 'ready' || session.requestedSeq !== null) continue;
            const seq = this._nextUnassignedChunk(transfer);
            if (seq === null) break;
            session.requestedSeq = seq;
            session.updatedAt = Date.now();
            transfer.inFlightSeqs.set(seq, session.requestId);
            transfer.nextSeqHint = (seq + 1) % Math.max(1, transfer.total);
            if (session.requestId === transfer.requestId) {
                transfer.requestedSeq = seq;
            }
            transfer.updatedAt = Date.now();
            const sent = this._sendProviderSessionMessage(session, {
                type: 'file-fetch-chunk-request',
                requestId: session.requestId,
                seq
            });
            if (!sent) {
                transfer.inFlightSeqs.delete(seq);
                session.requestedSeq = null;
                if (session.requestId === transfer.requestId) transfer.requestedSeq = null;
                void this._retireProviderSession(
                    transfer, session, 'provider is offline', { replenish: true });
                continue;
            }
            session.state = 'downloading';
            this._armProviderSessionTimeout(transfer, session);
            scheduled = true;
        }

        if (transfer.receivedSet.size >= transfer.total) {
            this._completeTransfer(transfer.requestId).catch((error) =>
                this._failTransfer(
                    transfer.requestId,
                    error?.message || 'failed to finalize file'));
            return true;
        }
        return scheduled;
    }

    // Compatibility for the pre-swarm internal helper name.
    _requestNextChunk(transfer) {
        return this._scheduleTransferChunks(transfer);
    }

    _emitTransferProgress(transfer, force = false) {
        const now = Date.now();
        if (!force && now - (transfer.lastProgressEventAt || 0) < TRANSFER_PROGRESS_EVENT_MS) return;
        transfer.lastProgressEventAt = now;
        this._emit('transfer-progress', this._snapshotTransfer(transfer));
    }

    _snapshotTransfer(transfer) {
        if (!transfer) return null;
        const totalChunks = transfer.total || 0;
        const completedChunks = finiteNonNegative(
            transfer.completedChunks,
            transfer.receivedSet?.size || 0);
        const availableChunks = finiteNonNegative(
            transfer.availableChunks,
            completedChunks);
        const totalBytes = finiteNonNegative(transfer.size, 0);
        const bytesReceived = transfer.state === 'available'
            ? totalBytes
            : finiteNonNegative(transfer.receivedBytes, 0);
        const elapsed = Math.max(0.001, (Date.now() - (transfer.startedAt || Date.now())) / 1000);
        const rate = bytesReceived / elapsed;
        const activeProviders = this._activeProviderSessions(transfer)
            .map((session) => session.provider);
        const contributors = [...(transfer.contributorProviders || [])];
        const providers = [...new Set([...contributors, ...activeProviders])]
            .filter((provider) => typeof provider === 'string' && provider);
        return {
            fileId: transfer.fileId,
            fileIds: [...(transfer.fileIds || [transfer.fileId])],
            requestId: transfer.requestId || null,
            hash: transfer.hash,
            state: transfer.state,
            error: transfer.error || null,
            provider: transfer.provider || null,
            providers,
            activeProviderCount: activeProviders.length,
            contributorCount: contributors.length,
            bytesReceived,
            totalBytes,
            completedChunks,
            availableChunks,
            totalChunks,
            chunkSize: transfer.chunkSize || TRANSFER_CHUNK_BYTES,
            completedRanges: transfer.completedRanges ||
                this._setToRanges(transfer.receivedSet || new Set()),
            availableRanges: transfer.availableRanges ||
                (availableChunks === totalChunks && totalChunks > 0 ? [[0, totalChunks - 1]] : []),
            progress: totalBytes > 0
                ? Math.min(1, bytesReceived / totalBytes)
                : (transfer.state === 'available' ? 1 : (totalChunks ? completedChunks / totalChunks : 0)),
            rate,
            eta: rate > 0 && totalBytes > bytesReceived ? (totalBytes - bytesReceived) / rate : null,
            startedAt: transfer.startedAt || null,
            updatedAt: transfer.updatedAt || null
        };
    }

    getTransferSnapshot(fileId, manifest = null) {
        const ingest = this.localIngests.get(fileId);
        if (ingest) return this._snapshotTransfer(ingest);
        const autoQueued = this.autoDownloadQueue.get(fileId);
        if (autoQueued) return this._snapshotTransfer(autoQueued);
        const live = this._findTransferForFile(fileId, manifest);
        if (live) return this._snapshotTransfer(live);
        const entity = this.grid.modules.get('core.entities')?.api?.get?.(fileId);
        const file = this.files.get(fileId);
        const hash = entity?.data?.hash || file?.hash || manifest?.hash;
        const partial = hash && this.persistedPartialsByHash.get(hash);
        if (!partial) return null;
        return this._snapshotPersistedPartial(fileId, partial, entity?.data || file || manifest || {});
    }

    async getAuthoritativeFileSize(fileId, meta = null) {
        const entity = this.grid.modules.get('core.entities')?.api?.get?.(fileId);
        const file = this.files.get(fileId);
        const hash = entity?.data?.hash || file?.hash || meta?.hash || null;
        const transfer = this._findTransferForFile(fileId);
        if (Number.isSafeInteger(transfer?.size) && transfer.size >= 0) return transfer.size;
        const memory = hash && this.blobsByHash.get(hash);
        if (Number.isSafeInteger(memory?.size) && memory.size >= 0) return memory.size;
        if (this._isValidHash(hash)) {
            const stored = await this.grid.modules.get('core.storage')?.api?.getBlobSize?.(hash);
            if (Number.isSafeInteger(stored) && stored >= 0) return stored;
        }
        const declared = entity?.data?.size ?? file?.size ?? meta?.size;
        return Number.isSafeInteger(declared) && declared >= 0 ? declared : null;
    }

    _applyAuthoritativeSize(hash, size, fileIds = []) {
        if (!this._isValidHash(hash) || !Number.isSafeInteger(size) || size < 0) return;
        const ids = new Set(fileIds || []);
        for (const [id, file] of this.files) {
            if (file?.hash !== hash) continue;
            file.size = size;
            ids.add(id);
        }
        for (const entity of this.grid.modules.get('core.entities')?.api?.getAll?.() || []) {
            if (entity.type !== 'core:file' || entity.data?.hash !== hash) continue;
            entity.data.size = size;
            ids.add(entity.id);
        }
        return ids;
    }

    _replacePersistedPartials(partials) {
        if (!Array.isArray(partials)) return;
        this.persistedPartialsByHash = new Map(partials
            .filter((partial) => this._isValidHash(partial?.hash))
            .map((partial) => [partial.hash, partial]));
    }

    _snapshotPersistedPartial(fileId, partial, manifest = {}) {
        const totalChunks = finiteNonNegative(partial.totalChunks ?? partial.total, 0);
        const completedChunks = finiteNonNegative(partial.completedChunks, 0);
        const totalBytes = finiteNonNegative(partial.totalSize ?? partial.size, manifest.size || 0);
        const bytesReceived = finiteNonNegative(
            partial.receivedBytes ?? partial.downloadedBytes,
            0);
        return {
            fileId,
            fileIds: [fileId],
            requestId: null,
            hash: partial.hash,
            state: partial.complete ? 'ready' : 'paused',
            error: null,
            provider: manifest.owner || null,
            bytesReceived,
            totalBytes,
            completedChunks,
            availableChunks: completedChunks,
            totalChunks,
            chunkSize: partial.chunkSize || TRANSFER_CHUNK_BYTES,
            completedRanges: partial.completedRanges || [],
            availableRanges: [],
            chunkBitmap: partial.chunkBitmap || partial.bitmap || null,
            progress: totalChunks ? completedChunks / totalChunks : 0,
            rate: 0,
            eta: null,
            startedAt: partial.createdAt || null,
            updatedAt: partial.updatedAt || null
        };
    }

    _findTransferForFile(fileId, manifest = null) {
        const entity = this.grid.modules.get('core.entities')?.api?.get?.(fileId);
        const hash = entity?.data?.hash || this.files.get(fileId)?.hash || manifest?.hash;
        if (hash && this.transfersByHash.has(hash)) return this.transfersByHash.get(hash);
        for (const transfer of this.transfersByHash.values()) {
            if (transfer.fileId === fileId || transfer.fileIds?.includes(fileId)) return transfer;
        }
        return null;
    }

    _isValidHash(hash) {
        return typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash);
    }

    _isValidRequestId(requestId) {
        return typeof requestId === 'string' &&
            /^[A-Za-z0-9_-]{8,128}$/.test(requestId);
    }

    async _getBlobSize(hash) {
        const memory = this.blobsByHash.get(hash);
        if (memory) return memory.size;
        const storedSize = await this.grid.modules.get('core.storage')?.api?.getBlobSize?.(hash);
        if (Number.isFinite(storedSize)) return storedSize;
        const manifest = this._findManifestByHash(hash);
        return Number.isFinite(manifest?.size) ? manifest.size : null;
    }

    _findManifestByHash(hash) {
        for (const file of this.files.values()) {
            if (file?.hash === hash) return file;
        }
        const all = this.grid.modules.get('core.entities')?.api?.getAll?.() || [];
        const findChildren = (children) => {
            for (const child of children || []) {
                if (!child?.isDirectory && child?.hash === hash) return child;
                const nested = findChildren(child?.children);
                if (nested) return nested;
            }
            return null;
        };
        for (const entity of all) {
            if (entity.type === 'core:file' && entity.data?.hash === hash) return entity.data;
            if (entity.type === 'core:directory') {
                const child = findChildren(entity.data?.children);
                if (child) return child;
            }
        }
        return null;
    }

    async _readBlobChunk(hash, seq, chunkSize, size) {
        const start = seq * chunkSize;
        const end = Math.min(size, start + chunkSize);
        let memory = this.blobsByHash.get(hash);
        const storage = this.grid.modules.get('core.storage');
        let referenceRead = false;

        // A referenced original is mutable outside Grid. Check immediately
        // before reading and never prefer a viewer-created memory Blob over
        // the backend's descriptor/fingerprint validation.
        if (storage?.api?.getBlobStatus) {
            const status = await storage.api.getBlobStatus(hash, { verifyReference: true });
            if (status?.referenced === true) {
                referenceRead = true;
                memory = null;
                this.blobsByHash.delete(hash);
                if (status.available !== true || status.broken === true ||
                    status.storageKind !== 'reference') return null;
            } else if (!status && !memory) {
                // Without a status response we cannot distinguish an old
                // backend copy from a private original, so fail closed.
                return null;
            }
        }

        let blob = memory?.slice?.(start, end) || null;
        if (!blob && storage?.api?.loadBlobRange) {
            blob = await storage.api.loadBlobRange(hash, start, end);
        }
        if (!blob && storage?.api?.loadBlob) {
            const whole = await storage.api.loadBlob(hash);
            blob = whole?.slice?.(start, end) || null;
            // Cache only modest blobs. Keeping a multi-gigabyte response alive
            // defeats the bounded provider path.
            if (whole && whole.size <= 64 * MIB) this.blobsByHash.set(hash, whole);
        }
        if (!blob) return null;
        const bytes = new Uint8Array(await blob.arrayBuffer());

        // The source can be edited while a range is being read. Re-open and
        // fingerprint it after the bytes are materialized, before a peer ever
        // receives them. If a managed copy appeared concurrently, reject this
        // one range and let the next request read that stable copy instead.
        if (referenceRead) {
            const after = await storage.api.getBlobStatus(hash, { verifyReference: true });
            if (after?.referenced !== true || after?.available !== true ||
                after?.broken === true || after?.storageKind !== 'reference') return null;
        }
        return bytes;
    }

    _normalizeRanges(ranges, total = Number.MAX_SAFE_INTEGER) {
        if (!Array.isArray(ranges)) return [];
        const normalized = [];
        for (const pair of ranges.slice(0, 1_000_000)) {
            if (!Array.isArray(pair) || pair.length < 2) continue;
            const start = Math.max(0, Math.trunc(Number(pair[0])));
            const end = Math.min(total - 1, Math.trunc(Number(pair[1])));
            if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) continue;
            normalized.push([start, end]);
        }
        normalized.sort((a, b) => a[0] - b[0]);
        const merged = [];
        for (const range of normalized) {
            const previous = merged.at(-1);
            if (previous && range[0] <= previous[1] + 1) previous[1] = Math.max(previous[1], range[1]);
            else merged.push([...range]);
        }
        return merged;
    }

    _rangeContains(ranges, seq) {
        for (const [start, end] of ranges) {
            if (seq < start) return false;
            if (seq <= end) return true;
        }
        return false;
    }

    _rangesToSet(ranges, total = null) {
        const set = new Set();
        const limit = Number.isSafeInteger(total) ? total : Number.MAX_SAFE_INTEGER;
        for (const [start, end] of this._normalizeRanges(ranges, limit)) {
            for (let seq = start; seq <= end; seq++) set.add(seq);
        }
        return set;
    }

    _addSeqToRanges(ranges, seq) {
        if (!Number.isSafeInteger(seq) || seq < 0) return ranges || [];
        const next = Array.isArray(ranges) ? ranges : [];
        // Pulls are normally sequential, so this is the hot O(1) path.
        const last = next.at(-1);
        if (!last || seq > last[1] + 1) {
            next.push([seq, seq]);
            return next;
        }
        if (seq >= last[0]) {
            last[1] = Math.max(last[1], seq);
            return next;
        }
        // Resumed sparse downloads can fill an earlier gap. Merge only then;
        // this avoids sorting a 262k-entry Set on every progress snapshot.
        return this._normalizeRanges([...next, [seq, seq]]);
    }

    _compactTransferState(transfer) {
        if (!transfer) return;
        if (!Array.isArray(transfer.completedRanges)) {
            transfer.completedRanges = this._setToRanges(transfer.receivedSet || new Set());
        }
        transfer.completedChunks = finiteNonNegative(
            transfer.completedChunks,
            transfer.receivedSet?.size || 0);
        transfer.receivedSet = null;
        transfer.chunks = null;
        transfer.requestedSeq = null;
        transfer.inFlightSeqs?.clear?.();
        transfer.providerSessions?.clear?.();
        transfer.manifestTail = null;
        transfer.pendingWrite = null;
        transfer.fillProviderPromise = null;
    }

    _setToRanges(values) {
        const sorted = [...(values || [])]
            .filter((value) => Number.isSafeInteger(value) && value >= 0)
            .sort((a, b) => a - b);
        const ranges = [];
        for (const value of sorted) {
            const last = ranges.at(-1);
            if (last && value <= last[1] + 1) last[1] = Math.max(last[1], value);
            else ranges.push([value, value]);
        }
        return ranges;
    }

    _recordTransferBytes(direction, rawBytes, wireBytes) {
        const rawKey = direction === 'upload' ? 'uploaded' : 'downloaded';
        const wireKey = direction === 'upload' ? 'wireUploaded' : 'wireDownloaded';
        this.metrics.session[rawKey] += rawBytes;
        this.metrics.session[wireKey] += wireBytes;
        this.metrics.lifetime[rawKey] += rawBytes;
        this.metrics.lifetime[wireKey] += wireBytes;
        const now = Date.now();
        this._rateSamples.push({ at: now, direction, bytes: wireBytes });
        this._rateSamples = this._rateSamples.filter((sample) => now - sample.at <= 5000);
        this._persistMetricsSoon();
        this._emit('metrics-changed', { ...this.metrics });
    }

    _persistMetricsSoon() {
        if (this._metricsPersistTimer) return;
        this._metricsPersistTimer = setTimeout(() => {
            this._metricsPersistTimer = null;
            this.grid.modules.get('core.storage')?.api?.set?.(
                FILE_TRANSFER_METRICS_KEY,
                this.metrics.lifetime);
        }, 1000);
    }

    async _withAdmissionLock(operation) {
        const previous = this._admissionTail;
        let release;
        this._admissionTail = new Promise((resolve) => { release = resolve; });
        await previous;
        try {
            return await operation();
        } finally {
            release();
        }
    }

    async _setDownloadReservation(hash, bytes) {
        if (!this._isValidHash(hash)) return;
        await this._withAdmissionLock(async () => {
            const remaining = finiteNonNegative(bytes, 0);
            if (remaining > 0 && this.policy.remoteCacheCapBytes > 0) {
                this._downloadReservations.set(hash, remaining);
            } else {
                this._downloadReservations.delete(hash);
            }
        });
    }

    async _releaseDownloadReservation(hash) {
        if (!hash) return;
        await this._withAdmissionLock(async () => {
            this._downloadReservations.delete(hash);
        });
    }

    async _allowRemoteDownload(size, {
        automatic = false,
        requiredCustody = false,
        fileSize = size,
        keepHash = null
    } = {}) {
        const requestedBytes = finiteNonNegative(size, 0);
        return await this._withAdmissionLock(async () => {
            const reject = (result) => {
                if (keepHash) this._downloadReservations.delete(keepHash);
                return result;
            };
            const reserve = () => {
                if (keepHash && requestedBytes > 0) {
                    this._downloadReservations.set(keepHash, requestedBytes);
                }
                return { ok: true };
            };

            if (automatic && !requiredCustody) {
                if (this.policy.autoDownload === 'never') {
                    return reject({
                        ok: false,
                        reason: 'auto-download-disabled',
                        message: 'Automatic downloads are disabled'
                    });
                }
                if (this.policy.autoDownload === 'small' && fileSize > this.policy.autoDownloadMaxBytes) {
                    return reject({
                        ok: false,
                        reason: 'auto-download-size',
                        message: 'File is larger than the automatic-download limit'
                    });
                }
            }

            // Bytes accepted into a layer this profile owns are durable layer
            // data, not an evictable remote cache. The owner already authorized
            // the spawn, so cache preferences and caps must not turn that
            // accepted edit into a metadata-only missing file.
            if (requiredCustody) {
                if (keepHash) this._downloadReservations.delete(keepHash);
                return { ok: true };
            }

            const cap = finiteNonNegative(this.policy.remoteCacheCapBytes, 0);
            if (cap <= 0) {
                if (keepHash) this._downloadReservations.delete(keepHash);
                return { ok: true };
            }
            const reservedByOthers = [...this._downloadReservations.entries()]
                .reduce((sum, [hash, bytes]) => hash === keepHash ? sum : sum + bytes, 0);
            let stats = await this.grid.modules.get('core.storage')?.api?.getBlobStats?.();
            let remoteBytes = finiteNonNegative(
                stats?.remoteCacheBytes ??
                    ((stats?.remoteBytes ?? stats?.storage?.remote ?? 0) +
                        (stats?.partialBytes ?? stats?.storage?.partial ?? 0)),
                0);
            if (remoteBytes + reservedByOthers + requestedBytes <= cap) return reserve();
            if (automatic) {
                return reject({ ok: false, reason: 'storage-cap', message: 'Remote file cache is full' });
            }

            // Explicit downloads may reclaim old remote cache, but never current
            // space content or locally owned source blobs. Existing reservations
            // are included so concurrent admissions cannot race past the cap.
            try {
                await this.clearOldRemoteData({
                    targetRemoteBytes: Math.max(0, cap - reservedByOthers - requestedBytes),
                    olderThanMs: 0,
                    keep: keepHash ? [keepHash] : []
                });
            } catch {
                return reject({
                    ok: false,
                    reason: 'storage-cleanup-failed',
                    message: 'Could not inspect or clear the remote-file cache'
                });
            }
            stats = await this.grid.modules.get('core.storage')?.api?.getBlobStats?.();
            remoteBytes = finiteNonNegative(
                stats?.remoteCacheBytes ??
                    ((stats?.remoteBytes ?? stats?.storage?.remote ?? 0) +
                        (stats?.partialBytes ?? stats?.storage?.partial ?? 0)),
                0);
            return remoteBytes + reservedByOthers + requestedBytes <= cap
                ? reserve()
                : reject({
                    ok: false,
                    reason: 'storage-cap',
                    message: 'Not enough remote-cache space. Raise the cap or clear cached files in Cyberdeck → Data.'
                });
        });
    }

    getDownloadCachePolicy() {
        return { ...this.policy };
    }

    getModelPreviewLimitBytes() {
        return this.policy.modelPreviewMaxBytes;
    }

    /**
     * Every automatic-preview budget in one snapshot. Preview loaders read
     * this instead of the raw policy so a stored value that predates a knob
     * still resolves to that knob's default.
     */
    getPreviewLimits() {
        return {
            modelMaxBytes: this.policy.modelPreviewMaxBytes,
            modelMaxVertices: this.policy.modelPreviewMaxVertices,
            imageMaxBytes: this.policy.imagePreviewMaxBytes,
            imageMaxDimension: this.policy.imagePreviewMaxDimension,
            animatedImageMaxDimension: this.policy.animatedImagePreviewMaxDimension
        };
    }

    async setDownloadCachePolicy(policy, { enforceCap = true } = {}) {
        const previous = this.policy;
        this.policy = normalizeFileDataPolicy({ ...previous, ...policy });
        try {
            if (enforceCap) {
                await this.clearOldRemoteData({
                    targetRemoteBytes: this.policy.remoteCacheCapBytes,
                    olderThanMs: this.policy.cleanupAfterDays * 24 * 60 * 60 * 1000
                });
            }
        } catch (error) {
            this.policy = previous;
            throw error;
        }
        if (this.policy.autoDownload === 'never') {
            for (const [fileId, queued] of this.autoDownloadQueue) {
                this.grid.modules.get('core.entities')?.api?.get?.(fileId)?.updateVisualState?.('remote');
                queued.admission?.resolve({ ok: false, reason: 'cancelled' });
                queued.state = 'cancelled';
            }
            this.autoDownloadQueue.clear();
            for (const [hash, wait] of [...this._providerWaits]) {
                if (wait.automatic) this._providerWaits.delete(hash);
            }
            const automaticStarts = [...this.transfersByHash.values()]
                .filter((transfer) => transfer.automatic &&
                    ['starting', 'queued', 'downloading', 'verifying'].includes(transfer.state));
            for (const transfer of automaticStarts) {
                await this.cancelTransfer(transfer.fileId);
            }
        }
        this.grid.modules.get('core.storage')?.api?.set?.(FILE_DATA_POLICY_KEY, this.policy);
        this._emit('policy-changed', { ...this.policy });
        this._refreshPreviewsForPolicyChange(previous);
        return { ...this.policy };
    }

    /**
     * Re-apply preview budgets to already-spawned file objects. Model and
     * image previews are refreshed independently so raising one budget does
     * not tear down and reload the other kind's textures.
     */
    _refreshPreviewsForPolicyChange(previous = {}) {
        const limits = this.getPreviewLimits();
        const modelChanged = this.policy.modelPreviewMaxBytes !== previous.modelPreviewMaxBytes
            || this.policy.modelPreviewMaxVertices !== previous.modelPreviewMaxVertices;
        const imageChanged = this.policy.imagePreviewMaxBytes !== previous.imagePreviewMaxBytes
            || this.policy.imagePreviewMaxDimension !== previous.imagePreviewMaxDimension
            || this.policy.animatedImagePreviewMaxDimension
                !== previous.animatedImagePreviewMaxDimension;
        if (!modelChanged && !imageChanged) return;
        for (const entity of this.grid.modules.get('core.entities')?.api?.getAll?.() || []) {
            if (entity?.type !== 'core:file') continue;
            if (modelChanged && entity.modelGroup
                && typeof entity.applyModelPreviewLimit === 'function') {
                Promise.resolve(entity.applyModelPreviewLimit(limits.modelMaxBytes))
                    .catch((error) => console.warn(
                        `[Files] Could not refresh model preview for ${entity.id}:`, error));
            }
            if (imageChanged && entity.imagePlane
                && typeof entity.applyImagePreviewLimit === 'function') {
                Promise.resolve(entity.applyImagePreviewLimit(limits))
                    .catch((error) => console.warn(
                        `[Files] Could not refresh image preview for ${entity.id}:`, error));
            }
        }
    }

    async getDataUsageSnapshot() {
        const stats = await this.grid.modules.get('core.storage')?.api?.getBlobStats?.() || {};
        const completedBytes = finiteNonNegative(stats.totalBytes ?? stats.storage?.total, 0);
        const partialBytes = finiteNonNegative(stats.partialBytes ?? stats.storage?.partial, 0);
        const now = Date.now();
        this._rateSamples = this._rateSamples.filter((sample) => now - sample.at <= 5000);
        const rates = { upload: 0, download: 0 };
        for (const sample of this._rateSamples) rates[sample.direction] += sample.bytes / 5;
        // Usage totals only need manifests. Avoid one HEAD request per file on
        // every Overview refresh; availability is resolved by the file runtime
        // on its slower cache cycle.
        const files = this._collectCurrentSpaceFileManifests();
        const unique = new Map();
        let logical = 0;
        for (const file of files) {
            logical += finiteNonNegative(file.size, 0);
            if (file.hash && !unique.has(file.hash)) unique.set(file.hash, finiteNonNegative(file.size, 0));
        }
        return {
            rates,
            session: { ...this.metrics.session },
            lifetime: { ...this.metrics.lifetime },
            storage: {
                owned: finiteNonNegative(stats.ownedBytes ?? stats.storage?.owned, 0),
                remote: finiteNonNegative(stats.remoteBytes ?? stats.storage?.remote, 0),
                partial: partialBytes,
                total: completedBytes + partialBytes,
                cap: this.policy.remoteCacheCapBytes,
                count: finiteNonNegative(stats.count, 0),
                // Referenced originals are logical locally available bytes,
                // but consume no Grid-managed blob-store space.
                referencedBytes: finiteNonNegative(stats.referencedBytes, 0),
                referenceCount: finiteNonNegative(stats.referenceCount, 0),
                brokenReferenceCount: finiteNonNegative(stats.brokenReferenceCount, 0)
            },
            currentSpace: {
                logical,
                unique: [...unique.values()].reduce((sum, value) => sum + value, 0),
                fileCount: files.length
            },
            policy: { ...this.policy }
        };
    }

    async listCurrentSpaceFiles() {
        const manifests = this._collectCurrentSpaceFileManifests();
        const catalog = await this.grid.modules.get('core.storage')?.api?.getBlobStats?.({ details: true });
        this._replacePersistedPartials(catalog?.partials);
        const availableHashes = Array.isArray(catalog?.entries)
            ? new Set(catalog.entries.map((entry) => entry?.hash).filter(Boolean))
            : null;
        if (availableHashes && Array.isArray(catalog?.references)) {
            for (const reference of catalog.references) {
                if (reference?.available && this._isValidHash(reference.hash)) {
                    availableHashes.add(reference.hash);
                }
            }
        }
        const entities = this.grid.modules.get('core.entities')?.api;
        const network = this.grid.modules.get('core.network')?.api;
        const grouped = new Map();
        for (const manifest of manifests) {
            const key = this._isValidHash(manifest.hash)
                ? `hash:${manifest.hash}`
                : `id:${manifest.id}`;
            const current = grouped.get(key);
            if (!current) {
                grouped.set(key, {
                    manifests: [manifest],
                    aliases: new Set([manifest.name].filter(Boolean)),
                    instanceIds: new Set([manifest.id].filter(Boolean))
                });
                continue;
            }
            current.manifests.push(manifest);
            if (manifest.name) current.aliases.add(manifest.name);
            if (manifest.id) current.instanceIds.add(manifest.id);
        }

        const rankManifest = (manifest) => {
            const transfer = manifest.id ? this.getTransferSnapshot(manifest.id, manifest) : null;
            const active = transfer
                && ['starting', 'queued', 'downloading', 'verifying'].includes(transfer.state)
                && transfer.fileId === manifest.id;
            const reachable = !!(manifest.owner
                && network?.getPeerByPublicKey?.(manifest.owner));
            const grant = !!cloneShareCapability(manifest.shareCapability);
            return [
                active ? 1 : 0,
                reachable && grant ? 1 : 0,
                reachable ? 1 : 0,
                grant ? 1 : 0,
                manifest.owner ? 1 : 0,
                entities?.get?.(manifest.id) ? 1 : 0
            ];
        };
        const compareRank = (left, right) => {
            for (let index = 0; index < left.length; index++) {
                if (left[index] !== right[index]) return left[index] - right[index];
            }
            return 0;
        };

        return [...grouped.values()].map(({ manifests, aliases, instanceIds }) => {
            let manifest = manifests[0];
            let rank = rankManifest(manifest);
            for (const candidate of manifests.slice(1)) {
                const candidateRank = rankManifest(candidate);
                if (compareRank(candidateRank, rank) > 0) {
                    manifest = candidate;
                    rank = candidateRank;
                }
            }
            const detailsManifest = manifests.find((candidate) => entities?.get?.(candidate.id));
            // A failed bulk catalog must not degrade into one HEAD request per
            // manifest. The next five-second refresh can retry the catalog;
            // in-memory sources remain known immediately.
            const available = availableHashes
                ? availableHashes.has(manifest.hash)
                : this.blobsByHash.has(manifest.hash);
            const transfer = manifest.id ? this.getTransferSnapshot(manifest.id, manifest) : null;
            const activeTransfer = transfer && transfer.state !== 'available'
                ? transfer
                : null;
            const shareCapability = cloneShareCapability(manifest.shareCapability);
            return {
                id: manifest.id,
                fileId: manifest.id,
                detailsId: detailsManifest?.id || null,
                name: manifest.name || 'file',
                size: finiteNonNegative(manifest.size, 0),
                mimeType: manifest.mimeType || 'application/octet-stream',
                hash: manifest.hash || null,
                owner: manifest.owner || null,
                aliases: [...aliases].filter((name) => name !== manifest.name),
                instanceCount: instanceIds.size,
                instanceIds: [...instanceIds],
                ...(shareCapability ? { shareCapability } : {}),
                available,
                state: available ? 'available' : (activeTransfer?.state || 'manifest'),
                progress: available ? 1 : (activeTransfer?.progress || 0),
                transfer: activeTransfer
            };
        });
    }

    _valueContainsFileHash(value, hash, seen = new Set()) {
        if (!value || typeof value !== 'object' || seen.has(value)) return false;
        seen.add(value);
        if (value.hash === hash) return true;
        for (const child of Object.values(value)) {
            if (this._valueContainsFileHash(child, hash, seen)) return true;
        }
        return false;
    }

    // Return user-facing, path-free places that still depend on one content
    // hash. This is deliberately read-only: deletion confirmation can explain
    // the impact without loading an inactive layer or touching retained paths.
    async inspectFileUsage(hash) {
        if (!this._isValidHash(hash)) return [];
        const usages = [];
        const keys = new Set();
        const add = (usage) => {
            if (!usage?.label) return;
            const key = usage.key || [usage.kind, usage.layerId, usage.objectId, usage.label].join(':');
            if (keys.has(key)) return;
            keys.add(key);
            const { key: _key, ...publicUsage } = usage;
            usages.push(publicUsage);
        };
        const spaces = this.grid.modules.get('core.spaces')?.manager;
        const layerName = (layerId, snapshot = null) =>
            spaces?.layerInfo?.get?.(Number(layerId))?.name
            || snapshot?.layerInfo?.name
            || (Number(layerId) === -1 ? 'Public Plaza' : `Layer ${layerId}`);
        const addSpaceRecord = (record, layerId, snapshot, source = 'saved') => {
            if (!this._valueContainsFileHash(record, hash)) return;
            const objectId = record?.id || record?.data?.id || record?.objectId || null;
            const objectName = record?.data?.name || record?.name
                || (objectId ? `Object ${String(objectId).slice(0, 8)}` : 'Space component');
            const spaceName = layerName(layerId, snapshot);
            add({
                kind: 'space',
                layerId: Number(layerId),
                spaceName,
                objectId,
                objectName,
                source,
                label: `${spaceName} — ${objectName}`,
                key: `space:${layerId}:${objectId || objectName}`
            });
        };

        for (const [rawLayerId, snapshot] of Object.entries(spaces?.persistedState?.layers || {})) {
            const layerId = Number(rawLayerId);
            for (const entity of snapshot?.entities || []) {
                addSpaceRecord(entity, layerId, snapshot, 'saved');
            }
            for (const component of snapshot?.components || []) {
                addSpaceRecord(component, layerId, snapshot, 'saved');
            }
        }
        for (const entity of this.grid.modules.get('core.entities')?.api?.getAll?.() || []) {
            if (!this._valueContainsFileHash(entity?.data, hash)) continue;
            const layerId = spaces?.getEntityLayerId?.(entity.id)
                ?? spaces?.activeLayer
                ?? 0;
            addSpaceRecord({ id: entity.id, data: entity.data }, layerId,
                spaces?._getPersistedLayerSnapshot?.(layerId), 'live');
        }

        const inventory = this.grid.modules.get('core.inventory')?.manager;
        const walkInventory = (items, names = []) => {
            for (const item of items || []) {
                const nextNames = [...names, item?.name || 'Unnamed item'];
                if (item?.isDirectory) {
                    walkInventory(item.children, nextNames);
                } else if (this._valueContainsFileHash(item, hash)) {
                    add({
                        kind: 'inventory',
                        objectId: item.cid || null,
                        objectName: item.name || 'Inventory item',
                        label: `Inventory — ${nextNames.join(' › ')}`,
                        key: `inventory:${item.cid || nextNames.join('/')}`
                    });
                }
            }
        };
        walkInventory(inventory?.items || []);

        const storage = this.grid.modules.get('core.storage')?.api;
        for (const item of storage?.trash?.list?.() || []) {
            if (!this._valueContainsFileHash(item, hash)) continue;
            add({
                kind: 'trash',
                objectId: item.id,
                objectName: item.name,
                label: `Trash — ${item.name}`,
                key: `trash:${item.id}`
            });
        }
        const filenames = await storage?.listFiles?.() || [];
        for (const filename of filenames.filter((name) =>
            /^object_templates_[A-Za-z0-9]*\.json$/.test(name)
            || /^world_saves_[A-Za-z0-9]*\.json$/.test(name))) {
            const document = await storage.readFile(filename).catch(() => null);
            if (!this._valueContainsFileHash(document, hash)) continue;
            if (filename.startsWith('world_saves_')) {
                let found = false;
                for (const save of document?.saves || []) {
                    if (!this._valueContainsFileHash(save, hash)) continue;
                    found = true;
                    const name = save?.name || 'Unnamed save';
                    add({
                        kind: 'world-save',
                        objectId: save?.id || filename,
                        objectName: name,
                        label: `World save — ${name}`,
                        key: `world-save:${filename}:${save?.id || name}`
                    });
                }
                if (!found) {
                    add({
                        kind: 'world-save',
                        objectId: filename,
                        objectName: 'World saves',
                        label: 'World saves',
                        key: `world-save:${filename}`
                    });
                }
                continue;
            }

            const prefabs = [
                ...(Array.isArray(document?.prefabs) ? document.prefabs : []),
                ...(Array.isArray(document?.templates) ? document.templates : [])
            ];
            let found = false;
            const seenPrefabs = new Set();
            for (const prefab of prefabs) {
                if (!this._valueContainsFileHash(prefab, hash)) continue;
                const id = prefab?.id || prefab?.name || 'unnamed';
                if (seenPrefabs.has(id)) continue;
                seenPrefabs.add(id);
                found = true;
                const name = prefab?.name || 'Unnamed Prefab';
                add({
                    kind: 'prefab',
                    objectId: prefab?.id || filename,
                    objectName: name,
                    label: `Prefab — ${name}`,
                    key: `prefab:${filename}:${id}`
                });
            }
            if (!found) {
                add({
                    kind: 'prefab',
                    objectId: filename,
                    objectName: 'Prefab library',
                    label: 'Prefab library',
                    key: `prefab:${filename}`
                });
            }
        }
        return usages.sort((left, right) => left.label.localeCompare(right.label));
    }

    async inspectFileDeletion(files = []) {
        const normalized = [];
        const seen = new Set();
        for (const file of files || []) {
            const hash = typeof file === 'string' ? file : file?.hash;
            if (!this._isValidHash(hash) || seen.has(hash)) continue;
            seen.add(hash);
            normalized.push({
                hash,
                name: typeof file?.name === 'string' && file.name.trim()
                    ? file.name.trim()
                    : `File ${hash.slice(0, 8)}`
            });
        }
        return await Promise.all(normalized.map(async (file) => ({
            ...file,
            usages: await this.inspectFileUsage(file.hash)
        })));
    }

    _inventoryRecordsForHashes(hashes) {
        const wanted = hashes instanceof Set ? hashes : new Set(hashes || []);
        if (!wanted.size) return [];
        const wantedHashes = [...wanted];
        const records = [];
        const walk = (items, path = []) => {
            for (const item of items || []) {
                if (!item || typeof item !== 'object') continue;
                if (item.isDirectory) {
                    walk(item.children, [...path, item.cid]);
                    continue;
                }
                if (!wantedHashes.some((hash) => this._valueContainsFileHash(item, hash))) continue;
                records.push({ cid: item.cid, path: [...path], meta: item });
            }
        };
        walk(this.grid.modules.get('core.inventory')?.manager?.items || []);
        return records;
    }

    async _removeMissingInventoryReferences(hashes) {
        const inventory = this.grid.modules.get('core.inventory')?.manager;
        if (typeof inventory?.removeRecords !== 'function') return 0;
        const records = this._inventoryRecordsForHashes(hashes);
        return records.length ? await inventory.removeRecords(records) : 0;
    }

    _pruneDirectoryChildren(children, hashes) {
        if (!Array.isArray(children) || !hashes?.size) return 0;
        let removed = 0;
        for (let index = children.length - 1; index >= 0; index--) {
            const child = children[index];
            if (!child || typeof child !== 'object') continue;
            if (child.isDirectory === true) {
                removed += this._pruneDirectoryChildren(child.children, hashes);
            } else if (hashes.has(child.hash)) {
                children.splice(index, 1);
                removed++;
            }
        }
        return removed;
    }

    _pruneDirectoryManifests(value, hashes, seen = new Set()) {
        if (!value || typeof value !== 'object' || seen.has(value)) return 0;
        seen.add(value);
        let removed = 0;
        if (value.isDirectory === true && Array.isArray(value.children)) {
            removed += this._pruneDirectoryChildren(value.children, hashes);
        }
        if (value.type === 'core:directory') {
            const candidates = [value.data?.children, value.children];
            const visited = new Set();
            for (const children of candidates) {
                if (!Array.isArray(children) || visited.has(children)) continue;
                visited.add(children);
                removed += this._pruneDirectoryChildren(children, hashes);
            }
        }
        for (const child of Object.values(value)) {
            removed += this._pruneDirectoryManifests(child, hashes, seen);
        }
        return removed;
    }

    _pruneEntityLists(value, hashes, seen = new Set()) {
        if (!value || typeof value !== 'object' || seen.has(value)) return 0;
        seen.add(value);
        let removed = 0;
        for (const [key, child] of Object.entries(value)) {
            if (key === 'entities' && Array.isArray(child)) {
                for (let index = child.length - 1; index >= 0; index--) {
                    const entity = child[index];
                    if (entity?.type === 'core:file' && hashes.has(entity?.data?.hash)) {
                        child.splice(index, 1);
                        removed++;
                    }
                }
            }
            removed += this._pruneEntityLists(child, hashes, seen);
        }
        return removed;
    }

    _prefabHasStandaloneFile(prefab, hashes) {
        if (prefab?.type === 'core:file' && hashes.has(prefab?.data?.hash)) return true;
        return Array.isArray(prefab?.nodes) && prefab.nodes.some((node) =>
            node?.type === 'core:file' && hashes.has(node?.data?.hash));
    }

    _prunePrefabDocument(document, hashes) {
        const prefabs = [
            ...(Array.isArray(document?.prefabs) ? document.prefabs : []),
            ...(Array.isArray(document?.templates) ? document.templates : [])
        ];
        const removedIds = new Set(prefabs
            .filter((prefab) => this._prefabHasStandaloneFile(prefab, hashes))
            .map((prefab) => prefab?.id)
            .filter(Boolean));
        let removed = 0;
        for (const key of ['prefabs', 'templates']) {
            if (!Array.isArray(document?.[key])) continue;
            const before = document[key].length;
            document[key] = document[key].filter((prefab) =>
                !removedIds.has(prefab?.id)
                && !this._prefabHasStandaloneFile(prefab, hashes));
            removed += before - document[key].length;
        }
        return removed + this._pruneDirectoryManifests(document, hashes);
    }

    _pruneStoredFileDocument(filename, document, hashes) {
        if (!document || typeof document !== 'object') return 0;
        if (filename.startsWith('object_templates_')) {
            return this._prunePrefabDocument(document, hashes);
        }
        return this._pruneEntityLists(document, hashes)
            + this._pruneDirectoryManifests(document, hashes);
    }

    async _removeManagedWorldSaveReferences(spaces, hashes) {
        if (!spaces?.worldSavesLoaded || !Array.isArray(spaces.worldSaves)
            || typeof spaces._queueWorldSaveMutation !== 'function'
            || typeof spaces._persistWorldSaves !== 'function') return 0;
        return await spaces._queueWorldSaveMutation(async () => {
            const previous = structuredClone(spaces.worldSaves);
            const affectedIds = spaces.worldSaves
                .filter((save) => [...hashes].some((hash) =>
                    this._valueContainsFileHash(save, hash)))
                .map((save) => save.id);
            const removed = this._pruneEntityLists(spaces.worldSaves, hashes)
                + this._pruneDirectoryManifests(spaces.worldSaves, hashes);
            if (!removed) return 0;
            try {
                await spaces._persistWorldSaves();
            } catch (error) {
                spaces.worldSaves = previous;
                throw error;
            }
            for (const id of affectedIds) {
                this.grid.modules.emit?.('world-save:overwritten', { id });
            }
            return removed;
        });
    }

    async _removeManagedPrefabReferences(prefabs, hashes) {
        if (!prefabs?.loaded || !Array.isArray(prefabs.templates)
            || typeof prefabs._changed !== 'function') return 0;
        await Promise.resolve(prefabs._saving).catch(() => {});
        const previous = structuredClone(prefabs.templates);
        const document = { templates: prefabs.templates };
        const removed = this._prunePrefabDocument(document, hashes);
        if (!removed) return 0;
        prefabs.templates = document.templates;
        try {
            await prefabs._changed();
        } catch (error) {
            prefabs.templates = previous;
            throw error;
        }
        return removed;
    }

    async _removeMissingStoredReferences(hashes) {
        const storage = this.grid.modules.get('core.storage')?.api;
        if (typeof storage?.listFiles !== 'function' || typeof storage?.readFile !== 'function'
            || typeof storage?.saveFile !== 'function') return 0;
        const spaces = this.grid.modules.get('core.spaces')?.manager;
        const prefabs = this.grid.modules.get('core.inventory')?.templateManager;
        const currentWorldSaveFile = spaces?.worldSavesLoaded
            ? spaces?._worldSavesFilename?.()
            : null;
        const currentPrefabFile = prefabs?.loaded ? prefabs?._storeFilename?.() : null;
        let removed = await this._removeManagedWorldSaveReferences(spaces, hashes);
        removed += await this._removeManagedPrefabReferences(prefabs, hashes);

        // Legacy identity-scoped documents have no live manager and therefore
        // no concurrent mutation queue. They can be cleaned directly; current
        // managed documents above must never be rewritten from a stale read.
        const filenames = (await storage.listFiles()).filter((name) =>
            (/^object_templates_[A-Za-z0-9]*\.json$/.test(name)
                || /^world_saves_[A-Za-z0-9]*\.json$/.test(name))
            && name !== currentWorldSaveFile
            && name !== currentPrefabFile);
        for (const filename of filenames) {
            const document = await storage.readFile(filename).catch(() => null);
            const count = this._pruneStoredFileDocument(filename, document, hashes);
            if (!count) continue;
            const result = await storage.saveFile(filename, document);
            if (result?.error) throw new Error(result.error);
            removed += count;
        }
        return removed;
    }

    _removeMissingLiveReferences(hashes) {
        const uiApi = this.grid.modules.get('core.ui')?.api;
        if (typeof uiApi?.removeFileReferences !== 'function') return 0;
        return Number(uiApi.removeFileReferences(
            [...hashes], 'forget missing file')) || 0;
    }

    async _removeMissingGridReferences(hashes) {
        if (!hashes?.size) return 0;
        const stored = await this._removeMissingStoredReferences(hashes);
        const live = this._removeMissingLiveReferences(hashes);
        return stored + live;
    }

    _fileDeletionPrompt(impact, scope = 'local') {
        const usageCount = impact.reduce((sum, file) => sum + file.usages.length, 0);
        const names = impact.map((file) => `“${file.name}”`).join(', ');
        const heading = scope === 'inventory'
            ? `Remove ${names} from Inventory?`
            : scope === 'missing'
                ? `Remove ${names} from Grid?`
                : `Delete Grid's local copy of ${names}?`;
        const scopeText = scope === 'inventory'
            ? 'It moves to Trash, where you can restore it for 30 days. Placed objects and local file data stay where they are.'
            : scope === 'missing'
                ? 'Matching Inventory entries, removable space objects, Prefabs, world-save records, and Grid-managed local data will be removed. Unsupported asset attachments stay in place and remain missing. This never deletes the original file outside Grid.'
                : 'This never deletes the original file outside Grid. The usages below will become missing until the file is recovered or downloaded again.';
        const lines = [heading, '', scopeText];
        if (usageCount) {
            lines.push('', `Used in ${usageCount} place${usageCount === 1 ? '' : 's'}:`);
            const labels = impact.flatMap((file) => file.usages.map((usage) => usage.label));
            for (const label of labels) lines.push(`• ${label}`);
        } else {
            lines.push('', 'No Inventory item, space object, Prefab, or world save currently refers to it.');
        }
        return lines.join('\n');
    }

    async confirmFileDeletion(files, { scope = 'local' } = {}) {
        const impact = await this.inspectFileDeletion(files);
        if (!impact.length) return { confirmed: false, impact };
        const confirmed = await this.grid.modules.get('core.ui')?.api?.confirm?.({
            title: scope === 'inventory' ? 'Remove from Inventory?' : scope === 'missing' ? 'Remove missing files?' : 'Delete local files?',
            message: this._fileDeletionPrompt(impact, scope),
            confirmLabel: scope === 'local' ? 'Delete files' : 'Remove files',
            signal: this._confirmationLifetime.signal
        });
        if (!confirmed || this._destroyed) return { confirmed: false, impact };
        const currentImpact = await this.inspectFileDeletion(files);
        if (this._destroyed || JSON.stringify(currentImpact) !== JSON.stringify(impact)) {
            this.grid.modules.get('core.ui')?.api?.showNotification?.(
                'File usage changed while confirmation was open. Review the deletion again.', 5000);
            return { confirmed: false, impact: currentImpact };
        }
        return { confirmed: true, impact };
    }

    async deleteLocalFiles(files, { scope = 'local', confirmed = false } = {}) {
        const review = confirmed
            ? { confirmed: true, impact: await this.inspectFileDeletion(files) }
            : await this.confirmFileDeletion(files, { scope });
        if (!review.confirmed) return { cancelled: true, deleted: 0, impact: review.impact };
        const storage = this.grid.modules.get('core.storage')?.api;
        if (typeof storage?.deleteBlob !== 'function') {
            throw new Error('Local file deletion is unavailable');
        }
        const results = [];
        for (const file of review.impact) {
            const result = await storage.deleteBlob(file.hash);
            results.push({ hash: file.hash, ...result });
            if (result?.success) {
                this.blobsByHash.delete(file.hash);
                for (const tracked of this.files.values()) {
                    if (tracked?.hash !== file.hash) continue;
                    delete tracked.blob;
                    delete tracked.file;
                    delete tracked.entry;
                    delete tracked.preparedStorage;
                }
                for (const entity of this.grid.modules.get('core.entities')?.api?.getAll?.() || []) {
                    if (entity?.type === 'core:file' && entity.data?.hash === file.hash) {
                        entity.applyMissingFileState?.('remote');
                    }
                }
            }
        }
        const removableHashes = new Set(results
            .filter((result) => result.success)
            .map((result) => result.hash));
        const removedInventoryItems = scope === 'missing'
            ? await this._removeMissingInventoryReferences(removableHashes)
            : 0;
        if (scope === 'missing') {
            await this._removeMissingGridReferences(removableHashes);
        }
        const successfulInitialGridUsageCount = review.impact
            .filter((file) => removableHashes.has(file.hash))
            .reduce((sum, file) =>
                sum + file.usages.filter((usage) => usage?.kind !== 'inventory').length, 0);
        const successfulRemainingUsages = scope === 'missing'
            ? (await Promise.all([...removableHashes].map((hash) =>
                this.inspectFileUsage(hash))))
                .flat()
                .filter((usage) => usage?.kind !== 'inventory')
            : [];
        const failedRemainingUsages = scope === 'missing'
            ? review.impact
                .filter((file) => !removableHashes.has(file.hash))
                .flatMap((file) => file.usages)
                .filter((usage) => usage?.kind !== 'inventory')
            : [];
        const remainingUsages = [...successfulRemainingUsages, ...failedRemainingUsages];
        const removedGridReferences = scope === 'missing'
            ? Math.max(0, successfulInitialGridUsageCount - successfulRemainingUsages.length)
            : 0;
        const deleted = results.filter((result) => result.success && result.deleted).length;
        this._emit('storage-changed', { reason: 'local-delete', hashes: review.impact.map((file) => file.hash) });
        this._emit('local-files-deleted', {
            deleted,
            removedInventoryItems,
            removedGridReferences,
            remainingUsages,
            results,
            impact: review.impact
        });
        return {
            cancelled: false,
            deleted,
            removedInventoryItems,
            removedGridReferences,
            remainingUsages,
            results,
            impact: review.impact
        };
    }

    // List every content hash the active profile still knows about but cannot
    // currently read. Metadata comes from live entities, inventory, persisted
    // spaces, templates, and saves; the backend catalog contributes broken
    // reference records even when their last manifest is not currently loaded.
    // Results are deliberately path-free and deduplicated by content hash.
    async listMissingFiles({ verifyReferences = false } = {}) {
        const storage = this.grid.modules.get('core.storage')?.api;
        const [catalog, metadataByHash] = await Promise.all([
            storage?.getBlobStats?.({ details: true, verifyReferences }) || null,
            this._collectLocalStorageMetadata(storage)
        ]);
        const statusByHash = new Map();
        const mergeStatus = (entry, { referenceRecord = false } = {}) => {
            if (!entry || !this._isValidHash(entry.hash)) return;
            const normalized = {
                hash: entry.hash,
                size: optionalFileSize(entry.size),
                storageKind: entry.storageKind || (referenceRecord ? 'reference' : 'copy'),
                referenced: entry.referenced === true || referenceRecord,
                available: entry.available !== false && entry.broken !== true &&
                    entry.storageKind !== 'missing',
                broken: entry.broken === true,
                reason: typeof entry.reason === 'string' ? entry.reason : null
            };
            const current = statusByHash.get(entry.hash);
            if (!current) {
                statusByHash.set(entry.hash, normalized);
                return;
            }
            // A verified managed copy wins over a stale reference. Otherwise
            // preserve the more informative broken reference reason.
            const preferred = normalized.available && !current.available
                ? normalized
                : (!normalized.available && current.available)
                    ? current
                    : (normalized.broken && !current.broken) ? normalized : current;
            statusByHash.set(entry.hash, {
                ...preferred,
                referenced: current.referenced || normalized.referenced
            });
        };

        for (const entry of catalog?.blobs || []) mergeStatus(entry);
        for (const entry of catalog?.entries || []) mergeStatus(entry);
        for (const entry of catalog?.references || []) {
            mergeStatus(entry, { referenceRecord: true });
        }

        // Session-only bytes are authoritative even if a catalog refresh races
        // their persistence. A private source File is likewise local while its
        // owning manager record remains live.
        for (const hash of this.blobsByHash.keys()) {
            if (this._isValidHash(hash)) {
                mergeStatus({ hash, available: true, storageKind: 'memory' });
            }
        }
        for (const file of this.files.values()) {
            if (file?.blob && this._isValidHash(file.hash)) {
                mergeStatus({ hash: file.hash, size: file.blob.size,
                    available: true, storageKind: 'memory' });
            }
        }

        // A legacy/test backend may not expose a detailed catalog. Probe only
        // in that fallback; the normal detailed route avoids one request per
        // manifest.
        if (!catalog && typeof storage?.getBlobStatus === 'function') {
            await Promise.all([...metadataByHash.keys()].map(async (hash) => {
                const status = await storage.getBlobStatus(hash, {
                    verifyReference: verifyReferences
                });
                if (status) mergeStatus({ hash, ...status }, {
                    referenceRecord: status.referenced === true
                });
            }));
        }

        const currentSpaceCounts = new Map();
        for (const manifest of this._collectCurrentSpaceFileManifests()) {
            if (!this._isValidHash(manifest?.hash)) continue;
            currentSpaceCounts.set(manifest.hash, (currentSpaceCounts.get(manifest.hash) || 0) + 1);
        }

        const missingByHash = new Map();
        const addMissing = (hash, metadata = null, status = null) => {
            if (!this._isValidHash(hash) || status?.available === true || missingByHash.has(hash)) return;
            const aliases = Array.isArray(metadata?.aliases)
                ? [...new Set(metadata.aliases.filter((value) =>
                    typeof value === 'string' && value.trim()).map((value) => value.trim()))]
                : [];
            const name = typeof metadata?.name === 'string' && metadata.name.trim()
                ? metadata.name.trim()
                : `Missing file ${hash.slice(0, 8)}`;
            if (!aliases.includes(name)) aliases.unshift(name);
            // Backend storage status is authoritative when a broken reference
            // still retains its original size. Older manifests may omit size;
            // preserve that as null so recovery hashes candidates of any size.
            const declaredSize = optionalFileSize(status?.size) ??
                optionalFileSize(metadata?.size);
            missingByHash.set(hash, {
                hash,
                name,
                aliases: aliases.filter((alias) => alias !== name),
                size: declaredSize,
                mimeType: typeof metadata?.mimeType === 'string' && metadata.mimeType
                    ? metadata.mimeType
                    : 'application/octet-stream',
                referenced: status?.referenced === true,
                broken: status?.broken === true,
                reason: status?.reason || (status?.referenced ? 'source-unavailable' : 'not-found'),
                usageCount: Math.max(1, safeNonNegativeInteger(metadata?.usageCount, 1)),
                inCurrentSpace: currentSpaceCounts.has(hash),
                currentSpaceCount: currentSpaceCounts.get(hash) || 0
            });
        };

        for (const [hash, metadata] of metadataByHash) {
            addMissing(hash, metadata, statusByHash.get(hash) || null);
        }
        // Broken private references remain actionable even when the active
        // profile no longer has a named manifest for that globally stored hash.
        for (const [hash, status] of statusByHash) {
            if (status.referenced && !status.available) {
                addMissing(hash, metadataByHash.get(hash) || null, status);
            }
        }

        return [...missingByHash.values()].sort((left, right) =>
            left.name.localeCompare(right.name) || left.hash.localeCompare(right.hash));
    }

    _createRecoveryAbortScope(signal = null) {
        const controller = new AbortController();
        const sources = [signal, this._lifecycleAbort?.signal].filter(Boolean);
        const abort = (event) => {
            if (!controller.signal.aborted) controller.abort(event?.target?.reason);
        };
        for (const source of sources) {
            if (source.aborted) abort({ target: source });
            else source.addEventListener?.('abort', abort, { once: true });
        }
        if (this._destroyed) controller.abort();
        this._recoveryControllers.add(controller);
        return {
            controller,
            signal: controller.signal,
            cleanup: () => {
                for (const source of sources) source.removeEventListener?.('abort', abort);
                this._recoveryControllers.delete(controller);
            }
        };
    }

    _throwIfRecoveryAborted(signal) {
        if (signal?.aborted || this._destroyed) {
            throw new DOMException('Missing file recovery aborted', 'AbortError');
        }
    }

    _reportRecoveryProgress(callback, snapshot) {
        if (typeof callback !== 'function') return;
        try {
            callback(snapshot);
        } catch (error) {
            console.warn('[Files] Missing-file progress listener failed:', error);
        }
    }

    async _hashRecoveryFile(file, createSHA256, { signal = null, onProgress = null } = {}) {
        this._throwIfRecoveryAborted(signal);
        const hasher = await createSHA256();
        hasher.init();
        const size = Number(file?.size);
        if (!Number.isSafeInteger(size) || size < 0 || typeof file?.slice !== 'function') {
            throw new TypeError('Missing-file recovery requires browser File objects');
        }
        let loaded = 0;
        while (loaded < size) {
            this._throwIfRecoveryAborted(signal);
            const end = Math.min(size, loaded + TRANSFER_CHUNK_BYTES);
            const chunk = new Uint8Array(await file.slice(loaded, end).arrayBuffer());
            this._throwIfRecoveryAborted(signal);
            hasher.update(chunk);
            loaded = end;
            onProgress?.({ loaded, total: size });
        }
        this._throwIfRecoveryAborted(signal);
        return hasher.digest('hex');
    }

    _retireTransferStateForRecoveredHash(hash) {
        const transfer = this.transfersByHash.get(hash) || null;
        const partial = this.persistedPartialsByHash.get(hash) || null;

        if (transfer) {
            clearTimeout(transfer.timer);
            transfer.timer = null;
            transfer.recoveredByLocalSearch = true;
            transfer.state = 'available';
            transfer.error = null;
            transfer.updatedAt = Date.now();
            transfer.controller?.abort?.();
            if (this.transfers.get(transfer.requestId) === transfer) {
                this.transfers.delete(transfer.requestId);
            }
            void this._cancelAllProviderSessions(transfer);
            void this._releaseDownloadReservation(hash);
            this._compactTransferState(transfer);
        }
        this.transfersByHash.delete(hash);

        for (const [fileId, queued] of this.autoDownloadQueue) {
            if (queued?.hash === hash) {
                queued.admission?.resolve({ ok: false, reason: 'cancelled' });
                this.autoDownloadQueue.delete(fileId);
            }
        }

        this.persistedPartialsByHash.delete(hash);
        const partialSession = transfer?.partialSession || partial?.session;
        if (partialSession) {
            const deletion = this.grid.modules.get('core.storage')?.api?.deletePartial?.(
                hash, partialSession);
            void Promise.resolve(deletion).catch((error) =>
                console.warn('[Files] Could not discard a recovered file partial:', error));
        }
        void this._drainAutoDownloadQueue();
    }

    // Publish local availability for every view of one content hash. Recovery
    // is receiver-local state: it must not spawn, persist, or rewrite a world
    // entity merely to make its bytes usable again.
    _markHashAvailable(hash, {
        size = null,
        storageKind = 'copy',
        source = 'recovery'
    } = {}) {
        if (!this._isValidHash(hash)) return null;
        // Local recovery is now the authoritative source for this hash. Retire
        // stale history, durable partials, and live peer work before publishing
        // availability so a late timeout/finalize callback cannot flip the
        // recovered views back to unavailable.
        this._retireTransferStateForRecoveredHash(hash);
        const authoritativeSize = Number(size);
        const hasSize = Number.isSafeInteger(authoritativeSize) && authoritativeSize >= 0;
        const fileIds = new Set();
        for (const [fileId, file] of this.files) {
            if (file?.hash !== hash) continue;
            fileIds.add(fileId);
            file.storageKind = storageKind;
            file.preparing = false;
            if (hasSize) file.size = authoritativeSize;
        }
        for (const entity of this.grid.modules.get('core.entities')?.api?.getAll?.() || []) {
            if (entity?.type !== 'core:file' || entity.data?.hash !== hash) continue;
            fileIds.add(entity.id);
            const existing = this.files.get(entity.id) || {};
            this.files.set(entity.id, {
                ...existing,
                id: entity.id,
                name: entity.data?.name || existing.name || 'file',
                size: hasSize ? authoritativeSize : finiteNonNegative(
                    entity.data?.size ?? existing.size, 0),
                mimeType: entity.data?.mimeType || existing.mimeType || 'application/octet-stream',
                hash,
                owner: entity.data?.owner || existing.owner || null,
                storageKind,
                preparing: false
            });
            if (hasSize && entity.data) entity.data.size = authoritativeSize;
            entity.updateVisualState?.('local');
        }
        const payload = {
            hash,
            size: hasSize ? authoritativeSize : null,
            storageKind,
            source,
            state: 'available',
            progress: 1,
            fileId: fileIds.values().next().value || null,
            fileIds: [...fileIds]
        };
        this._emit('missing-file-restored', payload);
        // Existing viewers, autoplay, and component assets already refresh on
        // transfer-complete. Recovery reaches the same content-available
        // boundary even though no peer transfer was needed.
        this._emit('transfer-complete', payload);
        return payload;
    }

    // Browser fallback: a user explicitly selects files or a folder. Compare
    // declared sizes before hashing, stream SHA-256 in bounded chunks, and only
    // upload a candidate through the known-hash endpoint after an exact match.
    async restoreMissingFiles(files, { onProgress = null, signal = null } = {}) {
        const storage = this.grid.modules.get('core.storage')?.api;
        if (typeof storage?.saveBlob !== 'function') {
            throw new Error('Missing-file recovery storage is unavailable');
        }
        const scope = this._createRecoveryAbortScope(signal);
        try {
            const missing = await this.listMissingFiles();
            this._throwIfRecoveryAborted(scope.signal);
            const unresolved = new Map(missing.map((target) => [target.hash, target]));
            const targetsBySize = new Map();
            const targetsWithoutSize = new Set();
            for (const target of missing) {
                if (!Number.isSafeInteger(target.size) || target.size < 0) {
                    targetsWithoutSize.add(target.hash);
                    continue;
                }
                if (!targetsBySize.has(target.size)) targetsBySize.set(target.size, new Set());
                targetsBySize.get(target.size).add(target.hash);
            }

            const selected = Array.from(files || []);
            const matchedHashes = new Set();
            const summary = {
                state: 'scanning',
                totalMissing: missing.length,
                selectedFiles: selected.length,
                scannedFiles: 0,
                candidateFiles: 0,
                hashedFiles: 0,
                hashedBytes: 0,
                matchedCount: 0,
                restoredCount: 0,
                restored: [],
                recovered: [],
                failed: []
            };
            this._reportRecoveryProgress(onProgress, { ...summary });
            if (unresolved.size === 0 || selected.length === 0) {
                summary.state = 'complete';
                summary.remainingCount = unresolved.size;
                this._emit('missing-files-restored', { ...summary });
                this._reportRecoveryProgress(onProgress, { ...summary });
                return summary;
            }

            const { createSHA256 } = await import('hash-wasm');
            for (const file of selected) {
                this._throwIfRecoveryAborted(scope.signal);
                if (unresolved.size === 0) break;
                summary.scannedFiles++;
                const candidateHashes = targetsBySize.get(Number(file?.size));
                const candidateTargets = new Set([
                    ...(candidateHashes || []),
                    ...targetsWithoutSize
                ].filter((hash) => unresolved.has(hash)));
                if (!candidateTargets?.size) {
                    this._reportRecoveryProgress(onProgress, {
                        ...summary,
                        phase: 'scanning',
                        currentFile: typeof file?.name === 'string' ? file.name : 'file'
                    });
                    continue;
                }

                summary.candidateFiles++;
                const fileName = typeof file?.name === 'string' && file.name ? file.name : 'file';
                const hash = await this._hashRecoveryFile(file, createSHA256, {
                    signal: scope.signal,
                    onProgress: ({ loaded, total }) => {
                        this._reportRecoveryProgress(onProgress, {
                            ...summary,
                            phase: 'hashing',
                            currentFile: fileName,
                            loaded,
                            total,
                            currentFileBytes: loaded,
                            currentFileSize: total,
                            hashedBytes: summary.hashedBytes + loaded
                        });
                    }
                });
                summary.hashedFiles++;
                summary.hashedBytes += Number(file.size) || 0;
                if (!candidateTargets.has(hash) || !unresolved.has(hash)) continue;

                matchedHashes.add(hash);
                summary.matchedCount = matchedHashes.size;
                const target = unresolved.get(hash);
                const saved = await storage.saveBlob(hash, file, {
                    origin: 'owned',
                    spaceKey: this._getCurrentSpaceKey()
                }, ({ loaded = 0, total = file.size } = {}) => {
                    this._reportRecoveryProgress(onProgress, {
                        ...summary,
                        phase: 'restoring',
                        currentFile: fileName,
                        hash,
                        loaded: finiteNonNegative(loaded, 0),
                        total: finiteNonNegative(total, file.size),
                        savedBytes: finiteNonNegative(loaded, 0),
                        saveSize: finiteNonNegative(total, file.size)
                    });
                }, scope.signal);
                this._throwIfRecoveryAborted(scope.signal);
                const stored = saved === true || saved?.success === true || saved?.ok === true;
                if (!stored) {
                    const failure = {
                        hash,
                        name: target.name,
                        error: saved?.error || 'Could not store the matched file'
                    };
                    const failedIndex = summary.failed.findIndex((entry) => entry.hash === hash);
                    if (failedIndex >= 0) summary.failed[failedIndex] = failure;
                    else summary.failed.push(failure);
                    continue;
                }

                unresolved.delete(hash);
                summary.failed = summary.failed.filter((entry) => entry.hash !== hash);
                const restored = this._markHashAvailable(hash, {
                    size: file.size,
                    storageKind: 'copy',
                    source: 'browser-recovery'
                });
                summary.restoredCount++;
                const recovered = {
                    hash,
                    name: target.name,
                    size: file.size,
                    storageKind: 'copy',
                    fileIds: restored?.fileIds || []
                };
                summary.restored.push(recovered);
                summary.recovered.push(recovered);
                this._reportRecoveryProgress(onProgress, {
                    ...summary,
                    phase: 'restored',
                    currentFile: fileName,
                    hash
                });
            }

            summary.state = 'complete';
            summary.remainingCount = unresolved.size;
            summary.unresolved = [...unresolved.values()].map(({ hash, name, size, reason }) =>
                ({ hash, name, size, reason }));
            if (summary.restoredCount > 0) {
                this._emit('storage-changed', {
                    source: 'missing-file-recovery',
                    restoredCount: summary.restoredCount,
                    hashes: summary.restored.map((entry) => entry.hash)
                });
            }
            this._emit('missing-files-restored', { ...summary });
            this._reportRecoveryProgress(onProgress, { ...summary });
            return summary;
        } finally {
            scope.cleanup();
        }
    }

    _desktopMissingSearchSnapshot(status, jobId, totalTargets) {
        const matches = Array.isArray(status?.matches)
            ? status.matches.flatMap((match) => this._isValidHash(match?.hash)
                ? [{
                    hash: match.hash,
                    size: Number.isSafeInteger(Number(match.size)) && Number(match.size) >= 0
                        ? Number(match.size)
                        : null,
                    storageKind: match.storageKind === 'copy' ? 'copy' : 'reference'
                }]
                : [])
            : [];
        return {
            jobId,
            state: typeof status?.state === 'string' ? status.state : 'queued',
            cancelled: status?.state === 'cancelled',
            scannedFiles: safeNonNegativeInteger(status?.scannedFiles, 0),
            scannedDirectories: safeNonNegativeInteger(status?.scannedDirectories, 0),
            candidateFiles: safeNonNegativeInteger(status?.candidateFiles, 0),
            hashedFiles: safeNonNegativeInteger(status?.hashedFiles, 0),
            hashedBytes: safeNonNegativeInteger(status?.hashedBytes, 0),
            totalTargets: safeNonNegativeInteger(status?.totalTargets, totalTargets),
            matchedCount: safeNonNegativeInteger(status?.matchedCount, matches.length),
            remainingCount: safeNonNegativeInteger(
                status?.remainingCount, Math.max(0, totalTargets - matches.length)),
            skippedEntries: safeNonNegativeInteger(status?.skippedEntries, 0),
            matches,
            error: typeof status?.error === 'string' ? status.error : null
        };
    }

    async _finalizeDesktopMissingSearch(snapshot, {
        signal = null,
        ignoreAbort = false,
        onProgress = null
    } = {}) {
        const restored = [];
        for (const match of snapshot.matches) {
            if (this._destroyed) break;
            if (!ignoreAbort) this._throwIfRecoveryAborted(signal);
            const local = await this.getLocalStorageStatus(match.hash);
            if (this._destroyed) break;
            if (!ignoreAbort) this._throwIfRecoveryAborted(signal);
            if (local?.available !== true) continue;
            const event = this._markHashAvailable(match.hash, {
                size: Number.isSafeInteger(local.size) ? local.size : match.size,
                storageKind: local.storageKind || match.storageKind,
                source: 'desktop-recovery'
            });
            restored.push({
                hash: match.hash,
                size: Number.isSafeInteger(local.size) ? local.size : match.size,
                storageKind: local.storageKind || match.storageKind,
                fileIds: event?.fileIds || []
            });
        }
        const result = {
            ...snapshot,
            restoredCount: restored.length,
            restored,
            recovered: restored
        };
        if (!this._destroyed && restored.length > 0) {
            this._emit('storage-changed', {
                source: 'missing-file-recovery',
                restoredCount: restored.length,
                hashes: restored.map((entry) => entry.hash)
            });
        }
        if (!this._destroyed) {
            this._emit('missing-files-restored', result);
            this._reportRecoveryProgress(onProgress, result);
        }
        return result;
    }

    async _waitForMissingSearchPoll(delayMs, signal) {
        this._throwIfRecoveryAborted(signal);
        await new Promise((resolve, reject) => {
            let timer;
            const cleanup = () => signal?.removeEventListener?.('abort', abort);
            const abort = () => {
                clearTimeout(timer);
                cleanup();
                reject(new DOMException('Missing file search aborted', 'AbortError'));
            };
            timer = setTimeout(() => {
                cleanup();
                resolve();
            }, delayMs);
            signal?.addEventListener?.('abort', abort, { once: true });
            if (signal?.aborted) abort();
        });
    }

    // Desktop search keeps directory selection and native paths behind the
    // storage/Electron boundary. FileManager supplies only immutable hash/size
    // targets, polls path-free progress, and publishes matches after the
    // backend has fingerprinted and registered their exact source files.
    async searchMissingFilesOnDesktop(targets = null, {
        onProgress = null,
        signal = null,
        knownLocations = false
    } = {}) {
        const storage = this.grid.modules.get('core.storage')?.api;
        const canStart = knownLocations
            ? storage?.canSearchKnownFileLocations?.() === true
            : storage?.canSearchMissingFiles?.() === true;
        const startSearch = knownLocations
            ? storage?.startKnownLocationMissingFileSearch
            : storage?.startMissingFileSearch;
        if (!canStart || typeof startSearch !== 'function' ||
            typeof storage.getMissingFileSearch !== 'function' ||
            typeof storage.cancelMissingFileSearch !== 'function') {
            throw new Error(knownLocations
                ? 'Checking known file locations requires the Grid desktop app'
                : 'Searching this computer requires the Grid desktop app');
        }
        const sourceTargets = targets == null ? await this.listMissingFiles() : Array.from(targets || []);
        const deduped = new Map();
        for (const target of sourceTargets) {
            const hash = target?.hash;
            const size = optionalFileSize(target?.size);
            if (!this._isValidHash(hash)) continue;
            const existing = deduped.get(hash);
            if (!existing || (existing.size === null && size !== null)) {
                deduped.set(hash, { hash, size });
            }
        }
        const searchTargets = [...deduped.values()];
        if (searchTargets.length === 0) {
            const complete = this._desktopMissingSearchSnapshot(
                { state: 'complete', totalTargets: 0, remainingCount: 0 }, null, 0);
            this._emit('missing-files-restored', complete);
            this._reportRecoveryProgress(onProgress, complete);
            return complete;
        }

        const scope = this._createRecoveryAbortScope(signal);
        let jobId = null;
        try {
            const started = await startSearch.call(storage, searchTargets);
            jobId = started?.jobId || null;
            this._throwIfRecoveryAborted(scope.signal);
            if (started?.cancelled === true) {
                const cancelled = this._desktopMissingSearchSnapshot(
                    { state: 'cancelled', totalTargets: searchTargets.length },
                    null,
                    searchTargets.length);
                this._emit('missing-files-restored', cancelled);
                this._reportRecoveryProgress(onProgress, cancelled);
                return cancelled;
            }
            if (typeof jobId !== 'string' || !jobId) {
                throw new Error('Desktop missing-file search did not start');
            }

            let snapshot;
            while (true) {
                this._throwIfRecoveryAborted(scope.signal);
                const status = await storage.getMissingFileSearch(jobId);
                this._throwIfRecoveryAborted(scope.signal);
                if (!status) throw new Error('Desktop missing-file search is unavailable');
                snapshot = this._desktopMissingSearchSnapshot(
                    status, jobId, searchTargets.length);
                this._reportRecoveryProgress(onProgress, snapshot);
                if (['complete', 'failed', 'cancelled'].includes(snapshot.state)) break;
                await this._waitForMissingSearchPoll(MISSING_FILE_SEARCH_POLL_MS, scope.signal);
            }
            const result = await this._finalizeDesktopMissingSearch(snapshot, {
                signal: scope.signal,
                onProgress
            });
            if (snapshot.state === 'failed') {
                const failure = new Error(snapshot.error || 'Desktop missing-file search failed');
                failure.recoveryResult = result;
                throw failure;
            }
            return result;
        } catch (error) {
            let cancellationResult = null;
            if (jobId) {
                try { cancellationResult = await storage.cancelMissingFileSearch(jobId); } catch {
                    /* best effort */
                }
            }
            // The backend commits already-hashed exact matches before resolving
            // cancellation. Reconcile that terminal result even though the
            // caller's signal is intentionally aborted, then preserve the
            // ordinary AbortError contract for the caller.
            if (scope.signal.aborted && cancellationResult &&
                typeof cancellationResult === 'object' && !this._destroyed) {
                try {
                    const cancelled = this._desktopMissingSearchSnapshot(
                        cancellationResult.status || cancellationResult,
                        jobId,
                        searchTargets.length);
                    await this._finalizeDesktopMissingSearch(cancelled, {
                        ignoreAbort: true,
                        onProgress
                    });
                } catch (reconcileError) {
                    console.warn('[Files] Could not reconcile cancelled file recovery:', reconcileError);
                }
            }
            throw error;
        } finally {
            scope.cleanup();
        }
    }

    async searchMissingFilesAtKnownLocations(targets = null, options = {}) {
        return await this.searchMissingFilesOnDesktop(targets, {
            ...options,
            knownLocations: true
        });
    }

    // Browse every complete local storage entry, including desktop references
    // whose bytes remain at their original path. The storage catalog is keyed
    // by hash and deliberately contains no private paths or user-facing names,
    // so recover display metadata from the manifests that keep those hashes
    // alive (spaces, inventories, and explicit world saves).
    async listLocalStorageFiles() {
        const storage = this.grid.modules.get('core.storage')?.api;
        // Rendering a catalog must never touch every retained external path.
        // A sleeping disk or unavailable network mount can make a synchronous
        // filesystem probe block the backend event loop, taking WebSockets and
        // every storage request down with it. The catalog reports persisted
        // last-known health; explicit missing-file recovery is the verification
        // boundary that may open retained paths.
        const catalog = await storage?.getBlobStats?.({ details: true });
        if (!catalog) return [];

        const metadataByHash = await this._collectLocalStorageMetadata(storage);
        const entriesByHash = new Map();
        const addEntry = (entry, { referenceRecord = false } = {}) => {
            if (!entry || !this._isValidHash(entry.hash)) return;
            const current = entriesByHash.get(entry.hash);
            if (!current) {
                entriesByHash.set(entry.hash, {
                    ...entry,
                    referenced: entry.referenced === true || referenceRecord
                });
                return;
            }

            // A managed copy is the authoritative storage form when both a
            // copy and an old reference record exist for the same hash.
            const currentIsCopy = current.storageKind === 'copy' && current.available !== false;
            const nextIsCopy = entry.storageKind === 'copy' && entry.available !== false;
            const preferred = nextIsCopy && !currentIsCopy ? entry : current;
            entriesByHash.set(entry.hash, {
                ...preferred,
                referenced: current.referenced === true || entry.referenced === true || referenceRecord
            });
        };

        const blobs = Array.isArray(catalog.blobs) ? catalog.blobs : [];
        const references = Array.isArray(catalog.references) ? catalog.references : [];
        if (blobs.length || references.length) {
            for (const entry of blobs) addEntry(entry);
            for (const entry of references) addEntry(entry, { referenceRecord: true });
        } else {
            // Backward-compatible shape from a storage backend that exposes
            // only the combined available-entry catalog.
            for (const entry of Array.isArray(catalog.entries) ? catalog.entries : []) addEntry(entry);
        }

        const currentSpaceCounts = new Map();
        for (const manifest of this._collectCurrentSpaceFileManifests()) {
            if (!this._isValidHash(manifest?.hash)) continue;
            currentSpaceCounts.set(manifest.hash, (currentSpaceCounts.get(manifest.hash) || 0) + 1);
        }

        return [...entriesByHash.values()].map((entry) => {
            const metadata = metadataByHash.get(entry.hash);
            const aliases = metadata?.aliases || [];
            const name = metadata?.name || `Stored file ${entry.hash.slice(0, 8)}`;
            return {
                hash: entry.hash,
                name,
                aliases: aliases.filter((alias) => alias !== name),
                size: finiteNonNegative(entry.size ?? metadata?.size, 0),
                mimeType: metadata?.mimeType || 'application/octet-stream',
                storageKind: entry.storageKind || (entry.referenced ? 'reference' : 'copy'),
                referenced: entry.referenced === true,
                available: entry.available !== false && entry.broken !== true,
                broken: entry.broken === true,
                reason: entry.reason || null,
                inCurrentSpace: currentSpaceCounts.has(entry.hash),
                currentSpaceCount: currentSpaceCounts.get(entry.hash) || 0,
                origin: entry.origin || 'unknown',
                spaceKey: entry.spaceKey || null,
                createdAt: finiteNonNegative(entry.createdAt ?? metadata?.date, 0),
                lastAccessAt: finiteNonNegative(entry.lastAccessAt ?? entry.createdAt ?? metadata?.date, 0)
            };
        });
    }

    async _collectLocalStorageMetadata(storage) {
        const byHash = new Map();
        const seen = new Set();
        const add = (value, priority = 10) => {
            if (!value || typeof value !== 'object' || value.isDirectory === true ||
                !this._isValidHash(value.hash) || typeof value.name !== 'string' ||
                !value.name.trim()) return;
            const hash = value.hash;
            const name = value.name.trim();
            const mimeType = typeof value.mimeType === 'string' && value.mimeType
                ? value.mimeType
                : null;
            const date = Math.max(
                finiteNonNegative(value.addedAt, 0),
                finiteNonNegative(value.lastModified, 0),
                finiteNonNegative(value.createdAt, 0));
            const current = byHash.get(hash);
            const size = optionalFileSize(value.size);
            if (!current) {
                byHash.set(hash, {
                    name,
                    aliases: [name],
                    mimeType,
                    size,
                    date,
                    priority,
                    usageCount: 1
                });
                return;
            }
            current.usageCount = safeNonNegativeInteger(current.usageCount, 1) + 1;
            if (!current.aliases.includes(name)) current.aliases.push(name);
            if (current.size === null && size !== null) current.size = size;
            if (priority < current.priority || (priority === current.priority && date > current.date)) {
                current.name = name;
                current.mimeType = mimeType || current.mimeType;
                current.size = size ?? current.size;
                current.date = date;
                current.priority = priority;
            } else if (!current.mimeType && mimeType) {
                current.mimeType = mimeType;
            }
        };
        const walk = (value, priority = 10) => {
            if (!value || typeof value !== 'object' || seen.has(value)) return;
            seen.add(value);
            add(value, priority);
            for (const child of Object.values(value)) walk(child, priority);
        };

        // Prefer live metadata because it reflects unsaved renames and the
        // active profile, then fall back through manager state and disk.
        for (const file of this.files.values()) add(file, 0);
        for (const entity of this.grid.modules.get('core.entities')?.api?.getAll?.() || []) {
            walk(entity?.data, 1);
        }
        walk(this.grid.modules.get('core.inventory')?.manager?.items, 2);
        const spaces = this.grid.modules.get('core.spaces')?.manager;
        walk(spaces?.persistedState, 3);
        walk(spaces?.plazaState, 3);

        const filenames = await storage?.listFiles?.() || [];
        const manifestFiles = filenames.filter((name) =>
            name === 'space_state.json' || name === 'plaza_state.json' || name === 'trash.json' ||
            /^inventory_[A-Za-z0-9]*\.json$/.test(name) ||
            /^object_templates_[A-Za-z0-9]*\.json$/.test(name) ||
            /^world_saves_[A-Za-z0-9]*\.json$/.test(name));
        const documents = await Promise.all(manifestFiles.map((name) =>
            storage.readFile(name).catch(() => null)));
        for (const document of documents) walk(document, 4);
        return byHash;
    }

    _collectCurrentSpaceFileManifests() {
        return this._collectFileManifests(
            this.grid.modules.get('core.spaces')?.api?.getActiveEntityIds?.());
    }

    // Every loaded layer, not just the one being rendered. Authorization must
    // keep using the current-space collector — widening it would let a peer pull
    // a hash out of a layer they are not in — but cache retention is the
    // opposite: bytes a background layer is still holding are not stale.
    _collectLoadedSpaceFileManifests() {
        const spaces = this.grid.modules.get('core.spaces')?.api;
        return this._collectFileManifests(
            spaces?.getLoadedEntityIds?.() ?? spaces?.getActiveEntityIds?.());
    }

    _collectFileManifests(activeIds) {
        const entities = this.grid.modules.get('core.entities');
        const all = entities?.api?.getAll?.() || [];
        const files = [];
        const manifestsById = new Map();
        const addManifest = (manifest) => {
            const id = manifest?.id;
            if (typeof id !== 'string' || !id) return false;
            const existing = manifestsById.get(id);
            if (existing) return existing.hash === manifest.hash;
            manifestsById.set(id, manifest);
            files.push(manifest);
            return true;
        };
        const addChildren = (children, owner, prefix) => {
            for (const child of children || []) {
                const id = child.cid || `${prefix}/${child.name || 'item'}`;
                if (child.isDirectory) addChildren(child.children, owner, id);
                else {
                    const manifest = { ...child, id, owner: child.owner || owner || null };
                    addManifest(manifest);
                    // Directory children are manifests rather than standalone
                    // world entities. Register their metadata so the shared
                    // transfer API can still resolve hash/provider/progress.
                    if (this._isValidHash(manifest.hash)) {
                        this.files.set(id, { ...(this.files.get(id) || {}), ...manifest });
                    }
                }
            }
        };
        for (const entity of all) {
            if (entity.data?.transient && !this.localIngests.has(entity.id)) continue;
            if (activeIds instanceof Set && !activeIds.has(entity.id)) continue;
            if (entity.type === 'core:file') addManifest({ ...entity.data, id: entity.id });
            else if (entity.type === 'core:directory') {
                addChildren(entity.data?.children, entity.data?.owner, entity.id);
            } else if (entity.type === 'core:module' &&
                this._isValidHash(entity.data?.artifact?.hash)) {
                addManifest({
                    ...entity.data.artifact,
                    id: `${entity.id}:artifact`,
                    owner: entity.data.artifact.owner || entity.data.owner || null,
                    assetReference: true
                });
            }
        }
        const componentManifests = [...this._collectComponentAssetReferences().values()];
        const runtimeSuffix = /:\d+:\d+$/;
        const stableReferenceIds = new Set(componentManifests
            .map((manifest) => manifest?.referenceId || manifest?.id)
            .filter((id) => typeof id === 'string' && !runtimeSuffix.test(id)));
        for (const manifest of componentManifests) {
            this._registerAssetReferenceFile(manifest);
            const id = manifest?.referenceId || manifest?.id;
            const stableId = typeof id === 'string' ? id.replace(runtimeSuffix, '') : id;
            // Runtime generations stay independently registered so stale
            // cleanup cannot unregister a replacement. When the matching
            // stable configuration reference exists, count only that stable
            // record as the logical asset shown in storage and usage UI.
            if (stableId !== id && stableReferenceIds.has(stableId)) continue;
            addManifest(manifest);
        }
        return files;
    }

    async clearOldRemoteData(options = {}) {
        const keep = new Set(Array.isArray(options.keep) ? options.keep.filter((hash) => this._isValidHash(hash)) : []);
        const presence = this.grid.modules.get('core.presence')?.api;
        for (const key of presence?.getColocatedPublicKeys?.({ requireActivity: true }) || []) {
            const model = normalizeAvatarModel(presence.getPresence?.(key)?.avatarModel);
            if (model.kind !== 'vrm') continue;
            for (const item of [model, model.fallback]) {
                if (item && this._avatarManifest(key, item.hash)) keep.add(item.hash);
            }
        }
        for (const file of this._collectLoadedSpaceFileManifests()) {
            if (this._isValidHash(file.hash)) keep.add(file.hash);
        }
        for (const transfer of this.transfersByHash.values()) {
            if (['queued', 'downloading', 'verifying', 'paused'].includes(transfer.state)) keep.add(transfer.hash);
        }
        for (const upload of this.activeUploads.values()) {
            if (this._isValidHash(upload.hash)) keep.add(upload.hash);
        }
        const olderThanMs = safeNonNegativeInteger(
            options.olderThanMs,
            this.policy.cleanupAfterDays * 24 * 60 * 60 * 1000);
        const targetRemoteBytes = safeNonNegativeInteger(
            options.targetRemoteBytes,
            0);
        const result = await this.grid.modules.get('core.storage')?.api?.cleanupBlobs?.({
            keep: [...keep], olderThanMs, targetRemoteBytes
        });
        if (!result) throw new Error('Remote cache cleanup failed');
        this._emit('storage-changed', result || {});
        return result || { deleted: 0, freedBytes: 0 };
    }

    _spaceKeyForContext(context) {
        const spaces = this.grid.modules.get('core.spaces')?.api;
        const resolved = context || { type: 'personal' };
        const layer = resolved.targetLayer ?? spaces?.getActiveLayer?.() ?? 0;
        if (resolved.type === 'plaza') return 'plaza';
        if (resolved.type === 'visiting') return `visiting:${resolved.owner || 'unknown'}:${layer}`;
        const me = this.grid.modules.get('core.users')?.api?.getCurrentUser?.();
        return `personal:${me?.publicKey || me?.id || 'local'}:${layer}`;
    }

    _getCurrentSpaceKey() {
        return this._spaceKeyForContext(
            this.grid.modules.get('core.spaces')?.api?.getContext?.());
    }

    _bytesToBase64(bytes) {
        let binary = '';
        for (let i = 0; i < bytes.byteLength; i += 0x8000) {
            binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        }
        return btoa(binary);
    }

    _base64ToBytes(base64) {
        const binary = atob(base64 || '');
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) {
            bytes[i] = binary.charCodeAt(i);
        }
        return bytes;
    }

    // Event system
    _emit(event, data) {
        // Catalog views in other modules listen on the module bus, which
        // survives a core.files reload; this manager's own listeners do not.
        if (event === 'storage-changed') {
            this.grid?.modules?.emit?.('files:storage-changed', data);
        }
        const listeners = this.eventListeners.get(event);
        if (listeners) {
            listeners.forEach(cb => {
                try {
                    cb(data);
                } catch (e) {
                    console.error(`[Files] Error in ${event} listener:`, e);
                }
            });
        }
    }

    on(event, callback) {
        if (!this.eventListeners.has(event)) {
            this.eventListeners.set(event, new Set());
        }
        this.eventListeners.get(event).add(callback);
    }

    off(event, callback) {
        const listeners = this.eventListeners.get(event);
        if (listeners) {
            listeners.delete(callback);
        }
    }
}
