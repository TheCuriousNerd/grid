// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { normalizeAvatarRoleLevels } from '../../../../shared/avatar-role-levels.js';
import { TransformPreview, normalizeTransformPreview } from './TransformPreview.js';
import { normalizeAnimationSpeed } from '../files/FileTypeSupport.js';
import { restoredName } from '../storage/restoredName.js';
import { normalizeStrokeData } from '../entities/default/StrokeEntity.js';
import { clampWindowPanelPixels } from '../entities/default/WindowEntity.js';
import {
    getEntityPersistenceTransform,
    normalizePresentationEpoch,
    normalizeObjectRotationSpeed,
    PRESENTATION_EPOCH_FIELD,
    reconcileEntityPersistenceTransform
} from '../entities/Entity.js';
import { normalizeObjectMutationAccess } from '../permissions/PermissionManager.js';
import { SPACE_COMPONENTS_ATTRIBUTION_ID, isHistoryHash } from '../history/History.js';
import { refineSvnMerge } from '../history/SvnMerge.js';
import { describeSerializedEntity } from '../history/HistoryDiff.js';
import {
    copiedEntityId,
    matchCopiedEntities,
    originalEntityId,
    resolveMerge,
    sharesEntities,
    threeWayMergeTrees
} from '../history/HistoryMerge.js';
import { isZipFile } from '../history/HistoryGit.js';
import { HistoryStore } from '../history/HistoryStore.js';
import { historyService } from '../history/HistoryService.js';
import {
    WORLD_SAVE_FILE_EXTENSION,
    WORLD_SAVE_FILE_FORMAT,
    WORLD_SAVE_FILE_MAX_BYTES,
    WORLD_SAVE_FILE_MIME,
    WORLD_SAVE_FILE_VERSION,
    isWorldSaveFileMeta,
    normalizeWorldSavePreview,
    worldSaveFilename
} from './WorldSaveFile.js';

// Special layer IDs.
const PLAZA_LAYER = -1;
const VISITING_LAYER = -2;

// Personal layers a fresh profile starts with.
const DEFAULT_LAYER_COUNT = 3;

const SPACE_STATE_FILE = 'space_state.json';
const PLAZA_STATE_FILE = 'plaza_state.json';
const WORLD_SAVE_VERSION = 1;
const WORLD_SNAPSHOT_VERSION = 1;
const SPACE_TEMPLATE_SAVE_PREFIX = 'space-template:';
const CORE_SPACE_OWNER = 'core.spaces';
const SPACE_DEFINITION_ID_RE = /^[a-z0-9](?:[a-z0-9._:-]{0,127})$/;
const WORLD_SNAPSHOT_REPLACED = 'world-snapshot-replaced';
const WORLD_REVISIONS_KEY = 'worldRevisions:v2';
// Uncommitted edit attribution is normally bounded by the objects touched since
// the last commit; this caps a session that never commits.
const PENDING_AUTHOR_LIMIT = 10000;
// 'unstable' grades the health of a socket that is still open (latency, jitter,
// or loss past a threshold) — it is not a connectivity state. Packet loss is
// counted cumulatively per socket, so one lost probe holds a session over the
// 5% line for ~95s; reading that as a disconnect emptied every remote layer
// catalog, and the flap back to 'connected' re-requested them from every peer.
const LIVE_NETWORK_STATUSES = new Set(['connected', 'unstable']);
const WORLD_REPLACEMENT_MAX_AGE_MS = 5 * 60 * 1000;
const WORLD_REPLACEMENT_MAX_FUTURE_MS = 60 * 1000;
const REMOTE_REQUEST_TIMEOUT_MS = 10000;
const NETWORK_LAYER_CATALOG_MAX_LAYERS = 128;
const NETWORK_LAYER_CATALOG_MAX_NAME_LENGTH = 80;
const NETWORK_LAYER_CATALOG_REQUEST_INTERVAL_MS = 1500;
const MODEL_UP_AXIS_VALUES = new Set(['auto', 'y-up', 'z-up']);
const PREFAB_METADATA_MAX_BYTES = 512 * 1024;

function normalizePrefabMetadata(value, { root = false } = {}) {
    if (value === null) return null;
    if (!value || typeof value !== 'object' || Array.isArray(value) || value.version !== 1) {
        return undefined;
    }
    if (typeof value.instanceId !== 'string' || !value.instanceId
        || value.instanceId.length > 4096) return undefined;
    if (root && (typeof value.definitionId !== 'string' || !value.definitionId)) {
        return undefined;
    }
    if (!root && (typeof value.rootObjectId !== 'string' || !value.rootObjectId)) {
        return undefined;
    }
    try {
        const serialized = JSON.stringify(value);
        if (serialized.length > PREFAB_METADATA_MAX_BYTES) return undefined;
        return JSON.parse(serialized);
    } catch {
        return undefined;
    }
}

function sameObjectMutationAccess(left, right) {
    const a = normalizeObjectMutationAccess(left);
    const b = normalizeObjectMutationAccess(right);
    return a.mode === b.mode
        && a.users.length === b.users.length
        && a.users.every((publicKey) => b.users.includes(publicKey));
}

// How long remove-tombstones for plaza entities are kept. They block stale
// peers from resurrecting deleted entities during sync merges.
const PLAZA_TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export class SpaceManager {
    constructor(grid) {
        this.grid = grid;
        this.transformPreview = new TransformPreview(this);
        this.spaces = new Map();
        // id -> { id, definition, owner, builtIn }. Keep registration
        // ownership separate from the compatibility Map above so existing
        // loaders can continue resolving definitions by id.
        this.spaceRegistrations = new Map();
        this._onSpaceOwnerUnloaded = null;

        // Layers: Map<LayerID (int), SpaceID (string)> reference to what space is where
        this.layers = new Map();

        // Layer Metadata: Map<LayerID, { name, owner, spaceId, created, ... }>
        this.layerInfo = new Map();

        // Layer Entities: Map<LayerID, Set<EntityID>> tracks entities belonging to a layer
        this.layerEntities = new Map();

        // Space-level component configuration is kept separately from objects,
        // but follows the same layer lifecycle and snapshot boundaries.
        // Runtime-only component state remains owned by core.components.
        this.layerComponents = new Map();

        // Personal layers are normally materialized only while active. Users
        // can explicitly retain selected layers as hidden runtimes so their
        // background-safe components continue to advance. This is local
        // runtime preference, not part of portable world snapshots.
        this.backgroundLoadedLayers = new Set();
        // Loaded personal layers can also be shown alongside the active layer.
        // Overlay membership is local presentation state: objects remain owned
        // by their original layer and ordinary editing stays active-layer-only.
        this.overlayLayers = new Set();
        // Personal layer order drives both Space Map presentation and the
        // renderer priority applied to overlapping layer objects.
        this.layerOrder = [];
        // A composition may include personal layers and ephemeral network
        // runtimes at the same time. Remote owners can reuse the same numeric
        // layer ids, so every loaded network layer receives a private negative
        // runtime id while its stable identity remains owner + layer id.
        this.remoteLayerRuntimes = new Map();
        this.remoteEntityIdMaps = new Map();
        this.overlayOrder = [];
        this._nextRemoteRuntimeId = VISITING_LAYER;
        // Safe boot suppresses persisted background selections without erasing
        // them. A user can still explicitly start an individual layer during
        // that recovery session.
        this._backgroundRuntimeSuppressed = false;
        this._sessionBackgroundLayers = new Set();

        // Large local files are shown while their bytes are streamed and
        // hashed, but are not persistent/shareable until the hash is verified.
        // Keep their original layer/context stable across long ingests.
        this.pendingLocalEntities = new Map();
        this.layerGenerations = new Map();
        this._releasingLayers = new Map();

        this.activeLayer = 0;

        // Context tracking: where the user currently is
        // type: 'plaza' | 'personal' | 'visiting'
        // owner: publicKey of the layer owner (for 'visiting' mode)
        this.context = {
            type: 'personal',
            owner: null,
            targetLayer: 0
        };

        this.persistedState = null;
        this.persistTimer = null;
        this._persistSuspendDepth = 0;
        this._persistPending = false;
        this._persistQueue = Promise.resolve();
        this._persistedStateGeneration = 0;
        this.pendingLayerRequests = new Map();

        // Explicit named snapshots shown in Space Map > Saves. They are
        // stored per identity rather than mixed into the automatic layer
        // persistence above.
        this.worldSaves = [];
        this.worldSavesLoaded = false;

        // Durable per-layer history: a content-addressed commit DAG in the
        // blob store, plus the attribution the owner node observes as it
        // applies edits. Layer -> (entityId -> last edit), last writer
        // wins, drained into the next commit once its refs are durable.
        this.layerHistory = historyService.open(grid, 'world');
        this._pendingAuthors = new Map();

        this._worldSaveMutations = Promise.resolve();
        this._worldRestoreQueue = Promise.resolve();
        this._remoteLayerWork = Promise.resolve();
        this._authoritativeBroadcastQueue = Promise.resolve();
        this._restoringLayers = new Set();
        this._deferredEntityDeltas = new Map();
        this._acceptingWorldSaveOperations = true;
        this.worldRevisions = new Map();
        this.remoteEntityIdMap = new Map();
        this._pendingLayerEntry = null;
        this._resyncPromise = null;
        this._resyncRequested = false;
        this._lastRemapSkipped = 0;
        this._lastSnapshotSkipped = 0;
        this._lastSnapshotUnavailable = 0;
        this._lastSnapshotUnavailableTypes = [];
        // Connected owners answer a targeted, signed catalog request with
        // only the personal layers the requester may actually visit.
        // Catalogs are ephemeral navigation data, never persistence authority.
        this.networkLayerCatalogs = new Map();
        this._networkLayerCatalogRequestedAt = new Map();
        // Last connectivity state seen, so a health flap is not read as a drop.
        this._networkWasLive = false;

        // Shared plaza content, replicated peer-to-peer. Every node persists
        // this (even while not in the plaza) so the plaza only "goes down"
        // when no node holding it remains.
        // entities: community-spawned entities; removed: id -> timestamp
        // tombstones; overrides: transform overrides for baseline (space
        // definition) entities that were moved.
        this.plazaState = { entities: [], removed: {}, overrides: {} };
        this.plazaPersistTimer = null;

        // While > 0, entity spawn/remove events are bulk operations (layer
        // loads/unloads, remote deltas) and must not be re-broadcast to peers.
        this._syncSuspendDepth = 0;

        this._onEntitySpawned = this._onEntitySpawned.bind(this);
        this._onEntityRemoved = this._onEntityRemoved.bind(this);
        this._onLayerRequest = this._onLayerRequest.bind(this);
        this._onLayerResponse = this._onLayerResponse.bind(this);
        this._onNetworkLayerCatalogRequest = this._onNetworkLayerCatalogRequest.bind(this);
        this._onNetworkLayerCatalogResponse = this._onNetworkLayerCatalogResponse.bind(this);
        this._onRemoteEntityBroadcast = this._onRemoteEntityBroadcast.bind(this);
        this._onSignedLayerEntity = this._onSignedLayerEntity.bind(this);
        this._onLayerEntityRequest = this._onLayerEntityRequest.bind(this);
        this._onLayerEntityResponse = this._onLayerEntityResponse.bind(this);
        this._onLayerKick = this._onLayerKick.bind(this);
        this._onWorldSnapshotReplaced = this._onWorldSnapshotReplaced.bind(this);
        this._onPlazaSyncRequest = this._onPlazaSyncRequest.bind(this);
        this._onPlazaSyncResponse = this._onPlazaSyncResponse.bind(this);
        this._onPeerJoined = this._onPeerJoined.bind(this);
        this._onPeerLeft = this._onPeerLeft.bind(this);
        this._onNetworkStatusChanged = this._onNetworkStatusChanged.bind(this);
        this._onNetworkConnected = this._onNetworkConnected.bind(this);
        this._publishNetworkLayerCatalogs = this._publishNetworkLayerCatalogs.bind(this);
    }

    // previousState: live space state carried across a hot reload of this
    // module. Adopting it (instead of re-reading the persisted snapshot)
    // is what keeps a reload from seeing an empty layerEntities map and
    // then persisting an empty world over the real one.
    async init(previousState = null) {
        if (previousState?.worldRevisions instanceof Map) {
            this.worldRevisions = previousState.worldRevisions;
        } else {
            this._loadWorldRevisions();
        }

        // Foreign definitions stay live while core.spaces itself reloads.
        // Built-ins are recreated by the new core module instance below, so
        // they are deliberately absent from the captured registry state.
        this._adoptSpaceRegistrations(previousState?.spaceRegistrations);

        if (previousState) {
            this.layers = previousState.layers;
            this.layerInfo = previousState.layerInfo;
            this.layerEntities = previousState.layerEntities;
            this.layerComponents = previousState.layerComponents instanceof Map
                ? previousState.layerComponents
                : new Map();
            this.backgroundLoadedLayers = previousState.backgroundLoadedLayers instanceof Set
                ? new Set(previousState.backgroundLoadedLayers)
                : new Set();
            this.overlayLayers = previousState.overlayLayers instanceof Set
                ? new Set(previousState.overlayLayers)
                : new Set();
            this.layerOrder = Array.isArray(previousState.layerOrder)
                ? [...previousState.layerOrder]
                : [];
            this.remoteLayerRuntimes = previousState.remoteLayerRuntimes instanceof Map
                ? new Map(previousState.remoteLayerRuntimes)
                : new Map();
            this.remoteEntityIdMaps = previousState.remoteEntityIdMaps instanceof Map
                ? new Map(previousState.remoteEntityIdMaps)
                : new Map();
            this.overlayOrder = Array.isArray(previousState.overlayOrder)
                ? [...previousState.overlayOrder]
                : [];
            this._nextRemoteRuntimeId = Number.isSafeInteger(previousState.nextRemoteRuntimeId)
                ? previousState.nextRemoteRuntimeId
                : VISITING_LAYER;
            this._backgroundRuntimeSuppressed = previousState.backgroundRuntimeSuppressed === true;
            this._sessionBackgroundLayers = previousState.sessionBackgroundLayers instanceof Set
                ? new Set(previousState.sessionBackgroundLayers)
                : new Set();
            this.pendingLocalEntities = previousState.pendingLocalEntities instanceof Map
                ? previousState.pendingLocalEntities
                : new Map();
            this.layerGenerations = previousState.layerGenerations instanceof Map
                ? previousState.layerGenerations
                : new Map();
            for (const pending of this.pendingLocalEntities.values()) {
                const layerKey = pending.layerKey
                    || this._layerGenerationKey(pending.layerId, pending.context);
                pending.layerKey = layerKey;
                if (!Number.isSafeInteger(pending.generation) || pending.generation < 0) {
                    pending.generation = this.layerGenerations.get(layerKey) || 0;
                }
            }
            this.activeLayer = previousState.activeLayer;
            this.context = previousState.context;
            this.persistedState = previousState.persistedState;
            this._persistedStateGeneration = Number.isSafeInteger(
                previousState.persistedStateGeneration
            ) ? previousState.persistedStateGeneration : 0;
            const carriedPlaza = previousState.plazaState || {};
            this.plazaState = {
                entities: Array.isArray(carriedPlaza.entities) ? carriedPlaza.entities : [],
                removed: carriedPlaza.removed && typeof carriedPlaza.removed === 'object'
                    ? carriedPlaza.removed
                    : {},
                overrides: carriedPlaza.overrides && typeof carriedPlaza.overrides === 'object'
                    ? carriedPlaza.overrides
                    : {}
            };
            this.remoteEntityIdMap = previousState.remoteEntityIdMap instanceof Map
                ? previousState.remoteEntityIdMap
                : new Map();
            this.networkLayerCatalogs = previousState.networkLayerCatalogs instanceof Map
                ? previousState.networkLayerCatalogs
                : new Map();
            if (Array.isArray(previousState.worldSaves)) {
                this.worldSaves = previousState.worldSaves;
                this.worldSavesLoaded = true;
            } else {
                await this._loadWorldSaves();
            }
            // Re-reading the refs document across a reload would be correct but
            // would also race a commit that is mid-write, so carry live state.
            if (previousState.pendingAuthors instanceof Map) {
                this._pendingAuthors = previousState.pendingAuthors;
            }
            if (!this.layerHistory.adoptState(previousState.layerHistory)) {
                await this.layerHistory.load();
            }
        } else {
            await this._loadPersistedState();
            await this._loadPlazaState();
            await this._loadWorldSaves();
            await this.layerHistory.load();
            this._ensureDefaultLayers();
        }
        if (this.context.type === 'visiting' && this.activeLayer <= VISITING_LAYER) {
            const info = this.layerInfo.get(this.activeLayer) || {};
            if (!this.remoteLayerRuntimes.has(this.activeLayer)) {
                this.remoteLayerRuntimes.set(this.activeLayer, {
                    runtimeLayerId: this.activeLayer,
                    ownerPublicKey: this.context.owner,
                    ownerName: info.ownerName || null,
                    layerId: this.context.targetLayer ?? 0,
                    name: info.name || `Remote Layer ${this.context.targetLayer ?? 0}`,
                    accessLevel: info.accessLevel ?? 1
                });
            }
            if (!this.remoteEntityIdMaps.has(this.activeLayer)) {
                this.remoteEntityIdMaps.set(this.activeLayer, this.remoteEntityIdMap);
            }
        }
        this._reconcileLayerOrder();
        this._reconcileOverlayLayers();
        this._reconcileOverlayOrder();
        this._setupSpaceRegistrationLifecycle();
        this._setupEntityTracking();
        this._setupNetworkListeners();
        for (const event of [
            'layer:created',
            'layer:deleted',
            'layer:renamed',
            'permissions:changed',
            'space:components-changed',
            'friends:changed'
        ]) {
            this.grid.modules.on?.(event, this._publishNetworkLayerCatalogs);
        }
        this._applyAllLayerRenderOrder();
        this._refreshAllLayerVisibility();
        const retriedPendingVisitorSpawn = this._refreshPendingEntityVisibility();
        if (previousState && this.remoteLayerRuntimes.size) {
            queueMicrotask(() => this._refreshRemoteLayerRuntimes(null, {
                excludeRuntimeLayerId: retriedPendingVisitorSpawn
                    ? this.activeLayer
                    : null
            }).catch((error) => {
                console.error('[Spaces] Failed to refresh remote layers after reload:', error);
            }));
        }
    }

    captureState() {
        return {
            layers: this.layers,
            layerInfo: this.layerInfo,
            layerEntities: this.layerEntities,
            layerComponents: this.layerComponents,
            backgroundLoadedLayers: this.backgroundLoadedLayers,
            overlayLayers: this.overlayLayers,
            layerOrder: this.layerOrder,
            remoteLayerRuntimes: this.remoteLayerRuntimes,
            remoteEntityIdMaps: this.remoteEntityIdMaps,
            overlayOrder: this.overlayOrder,
            nextRemoteRuntimeId: this._nextRemoteRuntimeId,
            backgroundRuntimeSuppressed: this._backgroundRuntimeSuppressed,
            sessionBackgroundLayers: this._sessionBackgroundLayers,
            pendingLocalEntities: this.pendingLocalEntities,
            layerGenerations: this.layerGenerations,
            activeLayer: this.activeLayer,
            context: this.context,
            persistedState: this.persistedState,
            persistedStateGeneration: this._persistedStateGeneration,
            plazaState: this.plazaState,
            worldSaves: this.worldSaves,
            layerHistory: this.layerHistory.captureState(),
            pendingAuthors: this._pendingAuthors,
            worldRevisions: this.worldRevisions,
            remoteEntityIdMap: this.remoteEntityIdMap,
            networkLayerCatalogs: this.networkLayerCatalogs,
            spaceRegistrations: this.captureSpaceRegistrations(),
        };
    }

    async quiesce() {
        // Stop accepting new save/restore work, then let any operation that is
        // already mutating the shared entity/layer registries finish before a
        // hot-reload successor adopts those registries.
        this._acceptingWorldSaveOperations = false;
        this._requiredModuleReview?.abort();
        for (const pending of this.pendingLayerRequests.values()) {
            clearTimeout(pending.timer);
            pending.reject(new Error('spaces module quiescing'));
        }
        this.pendingLayerRequests.clear();
        await Promise.allSettled([
            this._worldSaveMutations,
            this._worldRestoreQueue,
            this._remoteLayerWork,
            this._persistQueue
        ]);
        await this._authoritativeBroadcastQueue.catch(() => {});
        await this.layerHistory.close();
    }

    destroy() {
        this.transformPreview.destroy();
        // Flush pending debounced persists instead of dropping them.
        if (this.persistTimer) {
            clearTimeout(this.persistTimer);
            this.persistTimer = null;
            this._persistState().catch((e) => console.error('[Spaces] Final persist failed:', e));
        }
        if (this.plazaPersistTimer) {
            clearTimeout(this.plazaPersistTimer);
            this.plazaPersistTimer = null;
            this._persistPlazaState().catch((e) => console.error('[Spaces] Final plaza persist failed:', e));
        }

        for (const pending of this.pendingLayerRequests.values()) {
            clearTimeout(pending.timer);
            pending.reject(new Error('spaces module unloaded'));
        }
        this.pendingLayerRequests.clear();

        if (this._onSpaceOwnerUnloaded) {
            this.grid.modules.off?.('module:unloaded', this._onSpaceOwnerUnloaded);
            this._onSpaceOwnerUnloaded = null;
        }

        const network = this.grid.modules.get('core.network');
        if (network?.api?.off) {
            network.api.off('space-layer-request', this._onLayerRequest);
            network.api.off('space-layer-response', this._onLayerResponse);
            network.api.off('space-layer-catalog-request', this._onNetworkLayerCatalogRequest);
            network.api.off('space-layer-catalog-response', this._onNetworkLayerCatalogResponse);
            network.api.off('broadcast', this._onRemoteEntityBroadcast);
            network.api.off('layer-entity', this._onSignedLayerEntity);
            network.api.off('layer-entity-request', this._onLayerEntityRequest);
            network.api.off('layer-entity-response', this._onLayerEntityResponse);
            network.api.off('layer-kick', this._onLayerKick);
            network.api.off(WORLD_SNAPSHOT_REPLACED, this._onWorldSnapshotReplaced);
            network.api.off('broadcast', this._onPlazaSyncRequest);
            network.api.off('plaza-sync-response', this._onPlazaSyncResponse);
            network.api.off('peer-joined', this._onPeerJoined);
            network.api.off('peer-left', this._onPeerLeft);
            network.api.off('peer-disconnected', this._onPeerLeft);
            network.api.off('status-changed', this._onNetworkStatusChanged);
            network.api.off('connected', this._onNetworkConnected);
        }
        for (const event of [
            'layer:created',
            'layer:deleted',
            'layer:renamed',
            'permissions:changed',
            'space:components-changed',
            'friends:changed'
        ]) {
            this.grid.modules.off?.(event, this._publishNetworkLayerCatalogs);
        }
    }

    // Only seed Home when creating the initial personal layers. An existing
    // empty layer is a saved choice and must stay empty.
    _ensureDefaultLayers() {
        const hasPersonalLayers = [...this.layerInfo.keys()].some(id => id >= 0)
            || Object.keys(this.persistedState?.layers || {}).some(k => Number(k) >= 0);
        if (hasPersonalLayers) return;

        const users = this.grid.modules.get('core.users');
        const owner = users?.api?.getCurrentUser?.()?.publicKey || null;

        for (let i = 0; i < DEFAULT_LAYER_COUNT; i++) {
            this.layerInfo.set(i, {
                id: i,
                name: i === 0 ? 'Home' : `Layer ${i}`,
                owner,
                spaceId: null,
                created: Date.now()
            });
        }
        // The first save can finish before the engine enters Home. Give it
        // the same template snapshot that startup will load in either order.
        const home = this._spaceTemplateSave(SPACE_TEMPLATE_SAVE_PREFIX + 'home');
        if (home) {
            const info = this.layerInfo.get(0);
            info.spaceId = 'home';
            this.persistedState ??= { version: 1, activeLayer: 0, savedAt: Date.now(), layers: {} };
            this.persistedState.layers[0] = {
                ...home.snapshot,
                spaceId: 'home',
                layerInfo: { ...info }
            };
        }
        this._reconcileLayerOrder();
        this._schedulePersist();
    }

    // Every personal layer that exists, loaded or not. `layers` only tracks
    // loaded layers, so enumeration has to come from layerInfo.
    _isBackgroundLayerEnabled(layerId) {
        return this.backgroundLoadedLayers.has(layerId)
            && (!this._backgroundRuntimeSuppressed
                || this._sessionBackgroundLayers.has(layerId));
    }

    _reconcileLayerOrder() {
        const existing = [...this.layerInfo.keys()]
            .filter((id) => Number.isSafeInteger(id) && id >= 0)
            .sort((a, b) => a - b);
        const existingSet = new Set(existing);
        const normalized = [];
        for (const rawId of this.layerOrder || []) {
            const id = Number(rawId);
            if (!existingSet.has(id) || normalized.includes(id)) continue;
            normalized.push(id);
        }
        for (const id of existing) {
            if (!normalized.includes(id)) normalized.push(id);
        }
        this.layerOrder = normalized;
        return normalized;
    }

    _reconcileOverlayLayers() {
        if (!(this.overlayLayers instanceof Set)) this.overlayLayers = new Set();
        if (!(this.remoteLayerRuntimes instanceof Map)) {
            this.remoteLayerRuntimes = new Map();
        }
        const knownPersonalLayers = new Set(
            [...this.layerInfo.keys()].filter((id) => id >= 0)
        );
        this.overlayLayers = new Set(
            [...this.overlayLayers]
                .map(Number)
                .filter((id) => Number.isSafeInteger(id)
                    && id !== this.activeLayer
                    && (id >= 0
                        ? knownPersonalLayers.has(id)
                            && this.backgroundLoadedLayers.has(id)
                        : this.remoteLayerRuntimes.has(id)
                            && this.layerEntities.has(id)))
        );
        return this.overlayLayers;
    }

    _reconcileOverlayOrder() {
        if (!(this.overlayLayers instanceof Set)) this.overlayLayers = new Set();
        if (!Array.isArray(this.overlayOrder)) this.overlayOrder = [];
        const overlays = new Set(this.overlayLayers);
        const normalized = [];
        for (const rawId of this.overlayOrder || []) {
            const id = Number(rawId);
            if (!overlays.has(id) || normalized.includes(id)) continue;
            normalized.push(id);
        }
        const personalOrder = this._reconcileLayerOrder();
        for (const id of personalOrder) {
            if (overlays.has(id) && !normalized.includes(id)) normalized.push(id);
        }
        for (const id of overlays) {
            if (!normalized.includes(id)) normalized.push(id);
        }
        this.overlayOrder = normalized;
        return normalized;
    }

    _isLayerVisible(layerId) {
        return layerId === this.activeLayer
            || (this.context?.type !== 'plaza'
                && this.overlayLayers?.has?.(layerId) === true);
    }

    _networkLayerKey(ownerPublicKey, layerId) {
        return `network:${ownerPublicKey || ''}:${Number(layerId)}`;
    }

    _compositionKeyForRuntime(layerId) {
        if (layerId === PLAZA_LAYER) return 'plaza';
        if (layerId >= 0) return `local:${layerId}`;
        const remote = this.remoteLayerRuntimes?.get?.(layerId);
        return remote
            ? this._networkLayerKey(remote.ownerPublicKey, remote.layerId)
            : `runtime:${layerId}`;
    }

    _findRemoteLayerRuntime(ownerPublicKey, layerId) {
        const requestedId = Number(layerId);
        for (const [runtimeLayerId, remote] of this.remoteLayerRuntimes || []) {
            if (remote.ownerPublicKey === ownerPublicKey
                && remote.layerId === requestedId) return runtimeLayerId;
        }
        if (this.context?.type === 'visiting'
            && this.context.owner === ownerPublicKey
            && Number(this.context.targetLayer ?? 0) === requestedId
            && Number.isSafeInteger(this.activeLayer)
            && this.activeLayer <= VISITING_LAYER) {
            return this.activeLayer;
        }
        return null;
    }

    _allocateRemoteRuntimeId() {
        let candidate = Math.min(this._nextRemoteRuntimeId, VISITING_LAYER);
        while (candidate === PLAZA_LAYER
            || this.layerEntities.has(candidate)
            || this.remoteLayerRuntimes.has(candidate)) {
            candidate--;
        }
        this._nextRemoteRuntimeId = candidate - 1;
        return candidate;
    }

    _remoteIdMapForRuntime(runtimeLayerId) {
        if (!(this.remoteEntityIdMaps instanceof Map)) {
            this.remoteEntityIdMaps = new Map();
        }
        const mapped = this.remoteEntityIdMaps.get(runtimeLayerId);
        if (mapped instanceof Map) return mapped;
        if (runtimeLayerId === this.activeLayer && this.remoteEntityIdMap instanceof Map) {
            this.remoteEntityIdMaps.set(runtimeLayerId, this.remoteEntityIdMap);
            return this.remoteEntityIdMap;
        }
        const created = new Map();
        this.remoteEntityIdMaps.set(runtimeLayerId, created);
        return created;
    }

    getRemoteWireEntityId(runtimeLayerId, localEntityId) {
        const idMap = this._remoteIdMapForRuntime(Number(runtimeLayerId));
        for (const [wireId, localId] of idMap) {
            if (String(localId) === String(localEntityId)) return wireId;
        }
        return null;
    }

    getLayerContext(layerId = this.activeLayer) {
        const id = Number(layerId);
        if (id === PLAZA_LAYER) {
            return { type: 'plaza', owner: null, targetLayer: PLAZA_LAYER };
        }
        if (id >= 0) {
            return {
                type: 'personal',
                owner: this.layerInfo.get(id)?.owner || null,
                targetLayer: id
            };
        }
        const remote = this.remoteLayerRuntimes?.get?.(id);
        if (remote) return {
            type: 'visiting',
            owner: remote.ownerPublicKey,
            targetLayer: remote.layerId
        };
        if (id === this.activeLayer && this.context?.type === 'visiting') {
            return { ...this.context };
        }
        return null;
    }

    listLayerComposition() {
        const runtimeIds = [
            this.activeLayer,
            ...this._reconcileOverlayOrder()
        ].filter((id, index, all) =>
            Number.isSafeInteger(id) && all.indexOf(id) === index);
        const priorities = new Map(
            runtimeIds.map((id, index) => [id, runtimeIds.length - index])
        );
        return runtimeIds.map((runtimeLayerId) => {
            if (runtimeLayerId === PLAZA_LAYER) {
                return {
                    key: 'plaza',
                    runtimeLayerId,
                    source: 'plaza',
                    id: PLAZA_LAYER,
                    name: 'Public Plaza',
                    ownerPublicKey: null,
                    ownerName: null,
                    active: runtimeLayerId === this.activeLayer,
                    overlay: this.overlayLayers?.has?.(runtimeLayerId) === true,
                    priority: priorities.get(runtimeLayerId) || 0
                };
            }
            if (runtimeLayerId >= 0) {
                const info = this.layerInfo.get(runtimeLayerId);
                if (!info) return null;
                return {
                    key: this._compositionKeyForRuntime(runtimeLayerId),
                    runtimeLayerId,
                    source: 'local',
                    id: runtimeLayerId,
                    name: info.name || `Layer ${runtimeLayerId}`,
                    ownerPublicKey: info.owner || null,
                    ownerName: 'You',
                    active: runtimeLayerId === this.activeLayer,
                    overlay: this.overlayLayers?.has?.(runtimeLayerId) === true,
                    priority: priorities.get(runtimeLayerId) || 0
                };
            }
            const remote = this.remoteLayerRuntimes?.get?.(runtimeLayerId)
                || (runtimeLayerId === this.activeLayer
                    && this.context?.type === 'visiting'
                    ? {
                        ownerPublicKey: this.context.owner,
                        ownerName: this.layerInfo.get(runtimeLayerId)?.ownerName,
                        layerId: this.context.targetLayer ?? 0,
                        name: this.layerInfo.get(runtimeLayerId)?.name,
                        accessLevel: this.layerInfo.get(runtimeLayerId)?.accessLevel
                    }
                    : null);
            if (!remote) return null;
            return {
                key: this._compositionKeyForRuntime(runtimeLayerId),
                runtimeLayerId,
                source: 'network',
                id: remote.layerId,
                name: remote.name || `Layer ${remote.layerId}`,
                ownerPublicKey: remote.ownerPublicKey,
                ownerName: remote.ownerName || 'Unknown User',
                accessLevel: remote.accessLevel ?? 1,
                active: runtimeLayerId === this.activeLayer,
                overlay: this.overlayLayers?.has?.(runtimeLayerId) === true,
                priority: priorities.get(runtimeLayerId) || 0
            };
        }).filter(Boolean);
    }

    reorderLayerComposition(orderedRuntimeLayerIds) {
        if (!Array.isArray(orderedRuntimeLayerIds)) return false;
        const overlays = new Set(this.overlayLayers);
        const requested = [];
        for (const rawId of orderedRuntimeLayerIds) {
            const id = Number(rawId);
            if (!overlays.has(id) || requested.includes(id)) continue;
            requested.push(id);
        }
        if (!requested.length && overlays.size) return false;
        this.overlayOrder = [
            ...requested,
            ...this._reconcileOverlayOrder().filter((id) => !requested.includes(id))
        ];
        const personalComposition = [
            ...(this.activeLayer >= 0 ? [this.activeLayer] : []),
            ...this.overlayOrder.filter((id) => id >= 0)
        ];
        if (personalComposition.length) {
            const currentPersonalOrder = this._reconcileLayerOrder();
            this.layerOrder = [
                ...personalComposition,
                ...currentPersonalOrder.filter(
                    (id) => !personalComposition.includes(id)
                )
            ];
        }
        this._applyAllLayerRenderOrder();
        this.grid.modules.emit('layer:reordered', {
            composition: this.listLayerComposition()
        });
        this._schedulePersist();
        return true;
    }

    _getLayerPriority(layerId) {
        const composition = this.listLayerComposition();
        const compositionIndex = composition.findIndex(
            (layer) => layer.runtimeLayerId === Number(layerId)
        );
        if (compositionIndex >= 0) return composition.length - compositionIndex;
        const order = this._reconcileLayerOrder();
        const index = order.indexOf(Number(layerId));
        return index < 0 ? 0 : order.length - index;
    }

    _applyEntityLayerRenderOrder(entity, layerId) {
        const root = entity?.mesh;
        if (!root) return false;
        const priority = this._getLayerPriority(layerId);
        const offset = priority * 10000;
        const apply = (node) => {
            if (node !== root
                && !node?.isMesh
                && !node?.isLine
                && !node?.isPoints
                && !node?.isSprite) return;
            if (!node.userData || typeof node.userData !== 'object') node.userData = {};
            const state = node.userData.gridLayerRenderOrder;
            const current = Number.isFinite(Number(node.renderOrder))
                ? Number(node.renderOrder)
                : 0;
            const base = state && current === state.expected
                ? state.base
                : current;
            node.renderOrder = base + offset;
            node.userData.gridLayerRenderOrder = {
                base,
                offset,
                expected: node.renderOrder,
                layerId,
                priority
            };
        };
        if (typeof root.traverse === 'function') root.traverse(apply);
        else apply(root);
        return true;
    }

    _applyLayerRenderOrder(layerId) {
        const entities = this.grid.modules.get('core.entities');
        if (!entities?.api?.get) return false;
        for (const id of this.layerEntities.get(layerId) || []) {
            this._applyEntityLayerRenderOrder(entities.api.get(id), layerId);
        }
        return true;
    }

    _applyAllLayerRenderOrder() {
        for (const layerId of this.layerEntities.keys()) {
            this._applyLayerRenderOrder(layerId);
        }
    }

    _refreshAllLayerVisibility() {
        for (const layerId of this.layerEntities.keys()) {
            this._setLayerVisibility(layerId, this._isLayerVisible(layerId));
        }
    }

    _reassertHiddenLayerVisibility() {
        for (const layerId of this.layerEntities.keys()) {
            if (!this._isLayerVisible(layerId)) {
                this._setLayerVisibility(layerId, false);
            }
        }
    }

    listLayers() {
        const order = this._reconcileLayerOrder();
        const priorities = new Map(order.map((id, index) => [id, order.length - index]));
        return [...this.layerInfo.entries()]
            .filter(([id]) => id >= 0)
            .map(([id, info]) => ({
                ...info,
                id,
                spaceId: this.layers.get(id) ?? info.spaceId ?? null,
                loaded: this.layers.has(id),
                running: id === this.activeLayer
                    || (this._isBackgroundLayerEnabled(id) && this.layers.has(id)),
                retained: this._isBackgroundLayerEnabled(id),
                selected: this.backgroundLoadedLayers.has(id),
                overlay: this.overlayLayers.has(id),
                priority: priorities.get(id) || 0,
                active: id === this.activeLayer
            }))
            .sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
    }

    reorderLayers(orderedLayerIds) {
        if (!Array.isArray(orderedLayerIds)) return false;
        const current = this._reconcileLayerOrder();
        const known = new Set(current);
        const requested = [];
        for (const rawId of orderedLayerIds) {
            const id = Number(rawId);
            if (!known.has(id) || requested.includes(id)) continue;
            requested.push(id);
        }
        if (!requested.length) return false;
        this.layerOrder = [
            ...requested,
            ...current.filter((id) => !requested.includes(id))
        ];
        this._applyAllLayerRenderOrder();
        this.grid.modules.emit('layer:reordered', { layerOrder: [...this.layerOrder] });
        this._schedulePersist();
        return true;
    }

    register(id, definition, {
        owner = CORE_SPACE_OWNER,
        builtIn = null,
        notify = true
    } = {}) {
        if (typeof id !== 'string' || !SPACE_DEFINITION_ID_RE.test(id)) {
            throw new TypeError(
                "Space definition ids must be lowercase letters, numbers, '.', '_', ':', or '-' and at most 128 characters"
            );
        }
        if (!definition || typeof definition !== 'object' || Array.isArray(definition)) {
            throw new TypeError(`Space definition '${id}' requires a definition object`);
        }
        if (typeof owner !== 'string' || !owner || owner.length > 128 || owner.trim() !== owner) {
            throw new TypeError(
                'Space definition registrations require an exact owner module id of at most 128 characters'
            );
        }

        const isCoreOwner = owner === CORE_SPACE_OWNER;
        if (builtIn === true && !isCoreOwner) {
            throw new TypeError('Only core.spaces can register built-in space definitions');
        }
        const existing = this.spaceRegistrations.get(id);
        if (existing && existing.owner !== owner) {
            console.warn(
                `[Spaces] Definition '${id}' is already registered by '${existing.owner}'; ` +
                `registration by '${owner}' was refused`
            );
            return null;
        }
        if (!isCoreOwner && !id.startsWith(`${owner}:`)) {
            console.warn(
                `[Spaces] Definition '${id}' is not namespaced to its owner; ` +
                `prefer '${owner}:${id}'`
            );
        }

        const entry = {
            id,
            definition,
            owner,
            builtIn: isCoreOwner
        };
        this.spaceRegistrations.set(id, entry);
        this.spaces.set(id, definition);
        if (notify) {
            this._emitSpaceDefinitionsChanged(existing ? 'replaced' : 'registered', entry);
        }

        // Redirect cleanup through the live core.spaces instance. This makes
        // a disposer retained by an external module keep working after the
        // registry itself is carried across a core.spaces hot reload. Identity
        // protects a newer same-owner replacement from an older disposer.
        return () => {
            const manager = this.grid.modules.get('core.spaces')?.manager || this;
            if (manager.spaceRegistrations?.get(id) === entry) {
                manager.unregisterSpace(id, { owner });
            }
        };
    }

    unregisterSpace(id, { owner = null } = {}) {
        const entry = this.spaceRegistrations.get(id);
        if (!entry || entry.builtIn || (owner && entry.owner !== owner)) return false;
        this.spaceRegistrations.delete(id);
        this.spaces.delete(id);
        this._emitSpaceDefinitionsChanged('unregistered', entry);
        return true;
    }

    purgeSpaceDefinitionsByOwner(owner) {
        if (!owner || owner === CORE_SPACE_OWNER) return 0;
        let removed = 0;
        for (const [id, entry] of [...this.spaceRegistrations]) {
            if (entry.owner !== owner) continue;
            if (this.unregisterSpace(id, { owner })) removed++;
        }
        return removed;
    }

    captureSpaceRegistrations() {
        return new Map([...this.spaceRegistrations].filter(([, entry]) =>
            entry?.owner && entry.owner !== CORE_SPACE_OWNER
        ));
    }

    _adoptSpaceRegistrations(previousRegistrations) {
        if (!(previousRegistrations instanceof Map)) return;
        for (const [id, entry] of previousRegistrations) {
            if (!entry?.definition || entry.owner === CORE_SPACE_OWNER) continue;
            if (!SPACE_DEFINITION_ID_RE.test(id) || this.spaceRegistrations.has(id)) continue;
            // If the module manager can answer ownership liveness, discard
            // entries whose producer disappeared while core.spaces reloaded.
            if (typeof this.grid.modules.has === 'function' && !this.grid.modules.has(entry.owner)) {
                continue;
            }
            this.spaceRegistrations.set(id, entry);
            this.spaces.set(id, entry.definition);
        }
    }

    _setupSpaceRegistrationLifecycle() {
        if (this._onSpaceOwnerUnloaded) return;
        this._onSpaceOwnerUnloaded = ({ id } = {}) => {
            this.purgeSpaceDefinitionsByOwner(id);
        };
        this.grid.modules.on?.('module:unloaded', this._onSpaceOwnerUnloaded);
    }

    _emitSpaceDefinitionsChanged(type, entry) {
        this.grid.modules.emit?.('space:definitions-changed', {
            type,
            id: entry.id,
            owner: entry.owner,
            builtIn: entry.builtIn
        });
    }

    getSavedActiveLayer() {
        const saved = this.persistedState?.activeLayer;
        return typeof saved === 'number' && saved >= 0 ? saved : 0;
    }

    // Get layer metadata
    getLayerInfo(layerId) {
        return this.layerInfo.get(layerId) || null;
    }

    getActiveEntityIds() {
        const active = new Set(this.layerEntities.get(this.activeLayer) || []);
        for (const [id, pending] of this.pendingLocalEntities) {
            if (this._pendingContextIsActive(pending)) active.add(id);
        }
        return active;
    }

    // Presentation consumers that have their own render path (notably CSS3D
    // windows) need active plus overlaid objects. Editing, picking, physics,
    // and navigation deliberately continue using getActiveEntityIds().
    getVisibleEntityIds() {
        const visible = this.getActiveEntityIds();
        for (const layerId of this.overlayLayers) {
            if (!this._isLayerVisible(layerId)) continue;
            for (const id of this.layerEntities.get(layerId) || []) visible.add(id);
        }
        for (const [id, pending] of this.pendingLocalEntities) {
            if (this._pendingContextIsVisible(pending)) visible.add(id);
        }
        return visible;
    }

    // Component presentation runtimes need the layer-level equivalent of
    // getVisibleEntityIds(): the active layer plus explicitly shown local or
    // network overlays. This remains narrower than getLoadedLayerIds(), so a
    // retained-but-hidden layer only runs components that opt into background
    // execution.
    getVisibleLayerIds() {
        const visible = new Set();
        if (Number.isSafeInteger(this.activeLayer)) visible.add(this.activeLayer);
        for (const layerId of this.overlayLayers) {
            if (this._isLayerVisible(layerId) && this.layerEntities.has(layerId)) {
                visible.add(layerId);
            }
        }
        return [...visible];
    }

    // Runtime consumers use this broader set. Picking, minimap, and ordinary
    // object queries intentionally continue using getActiveEntityIds.
    getLoadedEntityIds() {
        const loaded = new Set();
        for (const layerId of this.getLoadedLayerIds()) {
            for (const id of this.layerEntities.get(layerId) || []) loaded.add(id);
        }
        for (const [id, pending] of this.pendingLocalEntities) {
            if (pending.layerId === this.activeLayer
                || this._isBackgroundLayerEnabled(pending.layerId)) loaded.add(id);
        }
        return loaded;
    }

    getLoadedLayerIds() {
        const loaded = new Set(this.layers.keys());
        if (Number.isSafeInteger(this.activeLayer)) loaded.add(this.activeLayer);
        return [...loaded].filter((id) => this.layerEntities.has(id));
    }

    getEntityLayerId(entityId) {
        const requested = String(entityId || '');
        if (!requested) return null;
        for (const [layerId, ids] of this.layerEntities) {
            if (ids?.has?.(requested)) return layerId;
        }
        return this.pendingLocalEntities.get(requested)?.layerId ?? null;
    }

    // Move live entities between two loaded personal-layer runtimes without
    // destroying their instances. Membership for the whole batch changes
    // before component reconciliation runs, so attachment graphs never spend a
    // reconciliation pass split across layers. Network layers deliberately
    // stay out of this API: transferring across owners would need an
    // acknowledged cross-owner transaction to avoid duplication or data loss.
    moveEntitiesToLayer(entityIds, targetLayerId) {
        const ids = [...new Set((Array.isArray(entityIds) ? entityIds : [])
            .map((id) => String(id || ''))
            .filter(Boolean))];
        const targetLayer = Number(targetLayerId);
        const sourceLayers = new Set(ids.map((id) => this.getEntityLayerId(id)));
        if (!ids.length
            || sourceLayers.size !== 1
            || !Number.isSafeInteger(targetLayer)
            || targetLayer < 0
        ) {
            return false;
        }
        const [sourceLayer] = sourceLayers;
        if (!Number.isSafeInteger(sourceLayer)
            || sourceLayer < 0
            || sourceLayer === targetLayer
            || !this.layerEntities.has(sourceLayer)
            || !this.layerEntities.has(targetLayer)
            || !this.layers.has(sourceLayer)
            || !this.layers.has(targetLayer)
            || this._releasingLayers.has(sourceLayer)
            || this._releasingLayers.has(targetLayer)
            || this._restoringLayers.has(sourceLayer)
            || this._restoringLayers.has(targetLayer)) {
            return false;
        }

        const entities = this.grid.modules.get('core.entities');
        const records = ids.map((id) => ({
            id,
            entity: entities?.api?.get?.(id)
        }));
        if (records.some(({ id, entity }) =>
            !entity
            || !this._shouldTrackEntity(entity)
            || this.pendingLocalEntities.has(id)
            || !this.layerEntities.get(sourceLayer).has(id)
            || this.layerEntities.get(targetLayer).has(id))) {
            return false;
        }

        const ownerPublicKey = this.grid.modules.get('core.users')?.api
            ?.getCurrentUser?.()?.publicKey;
        if (!ownerPublicKey) return false;

        for (const record of records) {
            record.serialized = this._serializeEntity(record.entity);
        }
        for (const { id, entity } of records) {
            this.layerEntities.get(sourceLayer).delete(id);
            this.layerEntities.get(targetLayer).add(id);
            this._applyEntityLayerRenderOrder(entity, targetLayer);
        }

        for (const { id, entity } of records) {
            this.grid.modules.emit('entity:changed', {
                id,
                entity,
                reason: 'layer-membership',
                fromLayerId: sourceLayer,
                toLayerId: targetLayer
            });
        }
        // Component reconciliation can restore presentation state captured in
        // the old layer. Reassert the destination's visibility after listeners
        // have adopted the new membership.
        for (const { id } of records) this.refreshEntityVisibility(id);
        this._reassertHiddenLayerVisibility();

        this._schedulePersist();
        for (const { id, serialized } of records) {
            this._broadcastEntityDelta('remove', { entityId: id }, {
                context: 'layer',
                ownerPublicKey,
                layerId: sourceLayer
            });
            this._broadcastEntityDelta('spawn', { entity: serialized }, {
                context: 'layer',
                ownerPublicKey,
                layerId: targetLayer
            });
        }
        return true;
    }

    moveEntityToLayer(entityId, targetLayerId) {
        return this.moveEntitiesToLayer([entityId], targetLayerId);
    }

    // Module teardown is broader than an active-world edit: module-owned
    // objects may have been parked in unloaded personal layers. Only the
    // current profile's explicitly tagged objects are eligible. Named saves
    // remain user-authored archives and are deliberately not rewritten.
    removeOwnedEntitiesByTag(tag, ownerPublicKey) {
        const owner = this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey;
        if (!owner || ownerPublicKey !== owner || typeof tag !== 'string'
            || !/^[a-zA-Z][a-zA-Z0-9_:-]{0,119}$/.test(tag)) return 0;
        const matches = entity => entity?.data?.owner === owner
            && Object.hasOwn(entity.data, tag) && entity.data[tag] === true;
        const entities = this.grid.modules.get('core.entities')?.api;
        const layers = new Set([
            ...this.layerEntities.keys(),
            ...Object.keys(this.persistedState?.layers || {}).map(Number),
            PLAZA_LAYER
        ]);
        let removed = 0;
        for (const layerId of layers) {
            if (!Number.isSafeInteger(layerId)) continue;
            const loaded = this.layerEntities.get(layerId);
            const records = loaded
                ? [...loaded].map(id => entities?.get?.(id))
                : layerId === PLAZA_LAYER ? this.plazaState.entities
                    : layerId >= 0 ? this._getPersistedLayerSnapshot(layerId)?.entities : [];
            const targets = (records || []).filter(matches);
            if (!targets.length) continue;
            const context = this.getLayerContext(layerId);
            for (const entity of targets) {
                if (loaded) {
                    this._syncSuspendDepth++;
                    try {
                        entities.remove(entity.id);
                        // Entity removal normally emits this synchronously.
                        // Keep membership correct even for an inert provider.
                        if (loaded.has(entity.id)) this._onEntityRemoved({ id: entity.id });
                    } finally {
                        this._syncSuspendDepth--;
                    }
                } else if (layerId >= 0) {
                    this._applyDeltaCold({ action: 'remove', entityId: entity.id }, layerId);
                }
                if (context?.type === 'visiting') {
                    this._sendEntityRequest('remove', { entityId: entity.id }, context);
                } else {
                    this._broadcastEntityDelta('remove', { entityId: entity.id }, layerId === PLAZA_LAYER
                        ? { context: 'plaza' }
                        : { context: 'layer', ownerPublicKey: owner, layerId });
                }
                removed++;
            }
            if (loaded && layerId >= 0) this._stagePersistedLayerSnapshot(layerId);
        }
        if (removed) this._schedulePersist();
        return removed;
    }

    _cloneComponentRecords(value, fallback = []) {
        if (!Array.isArray(value)) return fallback;
        try {
            return this._cloneJSON(value);
        } catch {
            return fallback;
        }
    }

    // Read-only by default. core.components explicitly requests the mutable
    // collection while applying an editor operation, then calls
    // commitSpaceComponents() to persist and synchronize the change.
    getSpaceComponents(layerId = this.activeLayer, { mutable = false } = {}) {
        const id = Number(layerId);
        if (!Number.isSafeInteger(id)) return mutable ? null : [];

        let components = this.layerComponents.get(id);
        if (!Array.isArray(components)) {
            const persisted = this._getPersistedLayerSnapshot(id);
            components = this._cloneComponentRecords(persisted?.components, []);
            if (mutable) this.layerComponents.set(id, components);
        }
        return mutable ? components : this._cloneComponentRecords(components, []);
    }

    commitSpaceComponents(layerId = this.activeLayer) {
        const id = Number(layerId);
        // Plaza deltas are intentionally unsigned and community-replicated.
        // Until Plaza has an explicit signed authority for whole-space
        // settings, only trusted components from its static definition run.
        if (id === PLAZA_LAYER) return false;
        const live = this.layerComponents.get(id);
        if (!Number.isSafeInteger(id) || !Array.isArray(live)) return false;

        const components = this._cloneComponentRecords(live, null);
        if (!components) return false;
        this.grid.modules.emit('space:components-changed', { layerId: id, components });

        if (id >= 0) this._schedulePersist();
        const payload = { components, updatedAt: Date.now() };
        if (id !== this.activeLayer) {
            if (!this._isBackgroundLayerEnabled(id) || !this.layerEntities.has(id)) return true;
            const ownerPublicKey = this.layerInfo.get(id)?.owner
                || this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey;
            if (ownerPublicKey) {
                this._broadcastEntityDelta('space-components', payload, {
                    context: 'layer', ownerPublicKey, layerId: id
                });
            }
            return true;
        }

        if (this.context.type === 'visiting') {
            this._sendEntityRequest('space-components', payload);
        } else {
            this._broadcastEntityDelta('space-components', payload);
        }
        return true;
    }

    _setEntityLayerVisibility(entity, layerVisible) {
        if (!entity?.mesh) return false;
        if (typeof entity.applyVisibility === 'function') {
            return entity.applyVisibility(layerVisible === true);
        }
        entity.mesh.visible = layerVisible === true && entity.data?.visible !== false;
        return true;
    }

    refreshEntityVisibility(entityId) {
        const entity = this.grid.modules.get('core.entities')?.api?.get?.(entityId);
        if (!entity?.mesh) return false;

        const pending = this.pendingLocalEntities.get(entityId);
        if (pending) {
            return this._setEntityLayerVisibility(
                entity,
                this._pendingContextIsActive(pending)
            );
        }

        let layerVisible = true;
        for (const [layerId, entityIds] of this.layerEntities) {
            if (!entityIds.has(entityId)) continue;
            layerVisible = this._isLayerVisible(layerId);
            this._applyEntityLayerRenderOrder(entity, layerId);
            break;
        }
        return this._setEntityLayerVisibility(entity, layerVisible);
    }

    registerPendingEntity(entityId) {
        const entity = this.grid.modules.get('core.entities')?.api?.get?.(entityId);
        if (!entity) return null;
        const layerKey = this._layerGenerationKey(this.activeLayer, this.context);
        const pending = {
            layerId: this.activeLayer,
            context: { ...this.context },
            layerKey,
            generation: this.layerGenerations.get(layerKey) || 0,
            ready: false
        };
        this.pendingLocalEntities.set(entityId, pending);
        this._setEntityLayerVisibility(entity, this._pendingContextIsVisible(pending));
        this.grid.modules.emit('entity:changed', {
            id: entityId,
            entity,
            reason: 'pending-layer-membership'
        });
        return { layerId: pending.layerId, context: { ...pending.context } };
    }

    commitPendingEntity(entityId) {
        const pending = this.pendingLocalEntities.get(entityId);
        const entities = this.grid.modules.get('core.entities');
        const entity = entities?.api?.get?.(entityId);
        if (!pending || !entity) return false;

        const layerKey = pending.layerKey
            || this._layerGenerationKey(pending.layerId, pending.context);
        const generation = this.layerGenerations.get(layerKey) || 0;
        const layerStillExists = pending.layerId < 0 || this.layerInfo.has(pending.layerId);
        if (pending.generation !== generation || !layerStillExists) {
            // The async ingest belongs to a layer incarnation that was
            // deleted or replaced. Retire the placeholder and report the
            // completion as handled so callers cannot fall back to spawning
            // it into whichever layer happens to be active now.
            this.pendingLocalEntities.delete(entityId);
            entities?.api?.remove?.(entityId, { reason: 'stale-pending-ingest' });
            return true;
        }

        // A remote layer can move between primary and overlay roles during a
        // long ingest. Keep the ready file hidden until that exact remote
        // context is primary again, because only the primary layer is editable.
        if (pending.context.type === 'visiting' && !this._pendingContextIsActive(pending)) {
            pending.ready = true;
            this._setEntityLayerVisibility(entity, false);
            return true;
        }

        const serialized = this._serializeEntity(entity);
        if (pending.context.type === 'visiting') {
            pending.ready = true;
            if (!this._sendEntityRequest('spawn', { entity: serialized }, pending.context)) {
                // Preserve the pending record across disconnects. A context
                // refresh, reconnect, or owner peer-join retries it without
                // publishing the entity into an unrelated local layer.
                return true;
            }
        }

        const broadcastLocalSpawn = () => {
            if (pending.context.type === 'visiting') return;
            const scope = pending.context.type === 'plaza'
                ? { context: 'plaza' }
                : {
                    context: 'layer',
                    ownerPublicKey: pending.context.owner,
                    layerId: pending.layerId
                };
            this._broadcastEntityDeltaNow('spawn', { entity: serialized }, scope);
        };

        // Before unload, completions stay live and force another flush. Once
        // unloading starts, queue them for the inactive snapshot instead of
        // recreating a partial runtime layer in the await boundary.
        const releaseState = pending.context.type === 'personal'
            ? this._releasingLayers.get(pending.layerId)
            : null;
        if (releaseState && releaseState.phase !== 'live') {
            this.pendingLocalEntities.delete(entityId);
            releaseState.queued.set(entityId, serialized);
            broadcastLocalSpawn();
            entities?.api?.remove?.(entityId, { reason: 'releasing-pending-ingest-committed' });
            return true;
        }

        // A personal layer can be released while a large file or directory is
        // still preparing. Merge that completion into the durable staged
        // snapshot instead of recreating a partial live layer containing only
        // the newly completed entity.
        const inactivePersonalLayer = pending.context.type === 'personal'
            && pending.layerId >= 0
            && pending.layerId !== this.activeLayer
            && !this.layerEntities.has(pending.layerId);
        if (inactivePersonalLayer) {
            if (!this._stagePendingEntitySnapshot(pending.layerId, serialized)) return false;
            this.pendingLocalEntities.delete(entityId);
            broadcastLocalSpawn();
            entities?.api?.remove?.(entityId, { reason: 'inactive-pending-ingest-committed' });
            this._schedulePersist();
            return true;
        }

        this.pendingLocalEntities.delete(entityId);
        if (!this.layerEntities.has(pending.layerId)) {
            this.layerEntities.set(pending.layerId, new Set());
        }
        this.layerEntities.get(pending.layerId).add(entityId);
        this._setEntityLayerVisibility(entity, this._pendingContextIsVisible(pending));
        this._applyEntityLayerRenderOrder(entity, pending.layerId);
        this.grid.modules.emit('entity:changed', {
            id: entityId,
            entity,
            reason: 'layer-membership'
        });

        if (releaseState?.phase === 'live') releaseState.dirty = true;
        broadcastLocalSpawn();
        if (pending.layerId >= 0) this._schedulePersist();
        return true;
    }

    discardPendingEntity(entityId) {
        return this.pendingLocalEntities.delete(entityId);
    }

    _layerGenerationKey(layerId, context = null) {
        if (layerId === VISITING_LAYER || context?.type === 'visiting') {
            return `visiting:${context?.owner || ''}:${context?.targetLayer ?? 0}`;
        }
        return `layer:${layerId}`;
    }

    _invalidatePendingLayer(layerId, context = null) {
        const layerKey = this._layerGenerationKey(layerId, context);
        this.layerGenerations.set(layerKey, (this.layerGenerations.get(layerKey) || 0) + 1);

        const entities = this.grid.modules.get('core.entities');
        for (const [id, pending] of [...this.pendingLocalEntities]) {
            const pendingKey = pending.layerKey
                || this._layerGenerationKey(pending.layerId, pending.context);
            if (pendingKey !== layerKey) continue;
            this.pendingLocalEntities.delete(id);
            entities?.api?.remove?.(id, { reason: 'layer-replaced' });
        }
    }

    _pendingContextIsActive(pending) {
        if (!pending || pending.layerId !== this.activeLayer ||
            pending.context?.type !== this.context.type) return false;
        if (pending.context.type === 'visiting') {
            return pending.context.owner === this.context.owner &&
                pending.context.targetLayer === this.context.targetLayer;
        }
        return true;
    }

    _pendingContextIsVisible(pending) {
        if (this._pendingContextIsActive(pending)) return true;
        if (!pending || !this.overlayLayers.has(pending.layerId)) return false;
        if (this.context.type === 'plaza') return false;
        const layerContext = this.getLayerContext(pending.layerId);
        return !!layerContext
            && layerContext.type === pending.context?.type
            && (layerContext.type !== 'visiting'
                || (layerContext.owner === pending.context.owner
                    && layerContext.targetLayer === pending.context.targetLayer));
    }

    _refreshPendingEntityVisibility() {
        const entities = this.grid.modules.get('core.entities');
        const ready = [];
        for (const [id, pending] of this.pendingLocalEntities) {
            const matches = this._pendingContextIsVisible(pending);
            const entity = entities?.api?.get?.(id);
            this._setEntityLayerVisibility(entity, matches);
            if (matches && pending.ready) ready.push(id);
        }
        for (const id of ready) this.commitPendingEntity(id);
        return ready.length > 0;
    }

    _retryPendingVisitingEntities() {
        if (this.context.type !== 'visiting') return false;
        let found = false;
        for (const [id, pending] of [...this.pendingLocalEntities]) {
            if (!pending.ready || !this._pendingContextIsActive(pending)) continue;
            found = true;
            this.commitPendingEntity(id);
        }
        return found;
    }

    // Summaries only: callers should never be able to mutate the stored
    // snapshot objects through the UI-facing API.
    listWorldSaves() {
        return this.worldSaves
            .map((save) => ({
                id: save.id,
                name: save.name,
                createdAt: save.createdAt,
                source: save.source ? { ...save.source } : null,
                preview: save.preview ? { ...save.preview } : null,
                objectCount: save.snapshot?.entities?.length || 0
            }))
            .sort((a, b) => b.createdAt - a.createdAt);
    }

    listWorldEntries() {
        const templates = [...this.spaceRegistrations.values()]
            .map(({ id: spaceId, definition, owner, builtIn }) => ({
                id: `${SPACE_TEMPLATE_SAVE_PREFIX}${spaceId}`,
                kind: 'space-template',
                // Registered definitions are module-owned rather than user
                // saves, so neither kind is deletable from the World Library.
                // builtIn is separate: external module content must never be
                // presented as trusted core content merely because protected.
                protected: true,
                builtIn,
                owner,
                spaceId,
                name: String(definition?.name || spaceId),
                description: String(definition?.description || ''),
                createdAt: null,
                source: {
                    context: 'template',
                    layerName: builtIn ? 'Built-in Space' : `Module: ${owner}`,
                    spaceId,
                    owner,
                    builtIn
                },
                preview: null,
                objectCount: Array.isArray(definition?.entities)
                    ? definition.entities.length
                    : 0
            }))
            .sort((a, b) => a.name.localeCompare(b.name));
        return [...templates, ...this.listWorldSaves()];
    }

    _spaceTemplateSave(saveId) {
        if (typeof saveId !== 'string' || !saveId.startsWith(SPACE_TEMPLATE_SAVE_PREFIX)) {
            return null;
        }
        const spaceId = saveId.slice(SPACE_TEMPLATE_SAVE_PREFIX.length);
        const registration = this.spaceRegistrations.get(spaceId);
        const definition = registration?.definition;
        if (!definition) return null;

        const entities = (definition.entities || []).map((entityDef) => {
            const data = this._cloneJSON(entityDef?.data || {});
            const id = typeof data.id === 'string' && data.id
                ? data.id
                : crypto.randomUUID();
            data.id = id;
            return { id, type: entityDef.type, data };
        });
        return {
            id: saveId,
            name: String(definition.name || spaceId),
            kind: 'space-template',
            protected: true,
            builtIn: registration.builtIn,
            owner: registration.owner,
            source: {
                context: 'template',
                spaceId,
                owner: registration.owner,
                builtIn: registration.builtIn,
                layerName: registration.builtIn
                    ? 'Built-in Space'
                    : `Module: ${registration.owner}`
            },
            snapshot: {
                version: WORLD_SNAPSHOT_VERSION,
                components: this._cloneComponentRecords(definition.components, []),
                entities
            }
        };
    }

    exportWorldSave(saveId) {
        const save = this.worldSaves.find((entry) => entry.id === saveId);
        if (!save) return null;

        const portableSave = this._cloneJSON({
            name: save.name,
            createdAt: save.createdAt,
            source: save.source || null,
            preview: save.preview || null,
            snapshot: save.snapshot
        });
        return {
            name: worldSaveFilename(save.name),
            mimeType: WORLD_SAVE_FILE_MIME,
            lastModified: save.createdAt,
            text: JSON.stringify({
                format: WORLD_SAVE_FILE_FORMAT,
                version: WORLD_SAVE_FILE_VERSION,
                exportedAt: Date.now(),
                save: portableSave
            })
        };
    }

    async importWorldSaveFile(file, meta = {}) {
        if (!this._acceptingWorldSaveOperations) return null;
        const fileMeta = {
            name: meta?.name || file?.name || '',
            mimeType: meta?.mimeType || file?.type || ''
        };
        if (!isWorldSaveFileMeta(fileMeta)) {
            throw new Error(`World save files must end in ${WORLD_SAVE_FILE_EXTENSION}`);
        }

        const declaredSize = typeof file === 'string'
            ? new Blob([file]).size
            : Number(file?.size);
        if (Number.isFinite(declaredSize) && declaredSize > WORLD_SAVE_FILE_MAX_BYTES) {
            throw new Error('World save file is too large');
        }
        const text = typeof file === 'string'
            ? file
            : await file?.text?.();
        if (typeof text !== 'string') throw new Error('World save file bytes are unavailable');
        if (new Blob([text]).size > WORLD_SAVE_FILE_MAX_BYTES) {
            throw new Error('World save file is too large');
        }

        let envelope;
        try {
            envelope = JSON.parse(text);
        } catch {
            throw new Error('World save file is not valid JSON');
        }
        const imported = this._normalizeImportedWorldSave(envelope, fileMeta.name);
        if (!imported) throw new Error('World save file is malformed or incompatible');

        return await this._queueWorldSaveMutation(async () => {
            if (!this._acceptingWorldSaveOperations) return null;
            this.worldSaves.push(imported);
            try {
                await this._persistWorldSaves();
            } catch (error) {
                this.worldSaves = this.worldSaves.filter((save) => save.id !== imported.id);
                throw error;
            }

            this.grid.modules.emit('world-save:imported', { id: imported.id });
            return this.listWorldSaves().find((save) => save.id === imported.id) || null;
        });
    }

    _normalizeImportedWorldSave(envelope, fallbackFilename = '') {
        if (!envelope || envelope.format !== WORLD_SAVE_FILE_FORMAT
            || envelope.version !== WORLD_SAVE_FILE_VERSION
            || !envelope.save || typeof envelope.save !== 'object'
            || Array.isArray(envelope.save)) return null;

        const raw = envelope.save;
        const snapshot = raw.snapshot;
        if (!snapshot || snapshot.version !== WORLD_SNAPSHOT_VERSION
            || !Array.isArray(snapshot.entities)
            || (snapshot.components !== undefined && !Array.isArray(snapshot.components))) {
            return null;
        }

        const seen = new Set();
        for (const entity of snapshot.entities) {
            const id = entity?.id || entity?.data?.id;
            if (!entity || typeof entity.type !== 'string' || !entity.type
                || entity.type.length > 256
                || !entity.data || typeof entity.data !== 'object' || Array.isArray(entity.data)
                || typeof id !== 'string' || !id || id.length > 512 || seen.has(id)
                || entity.type === 'core:avatar' || entity.data.transient === true) {
                return null;
            }
            seen.add(id);
        }

        let clonedSnapshot;
        let source = null;
        const preview = normalizeWorldSavePreview(raw.preview);
        try {
            clonedSnapshot = this._cloneJSON({
                version: WORLD_SNAPSHOT_VERSION,
                components: snapshot.components || [],
                entities: snapshot.entities
            });
            if (raw.source && typeof raw.source === 'object' && !Array.isArray(raw.source)) {
                source = this._cloneJSON(raw.source);
            }
        } catch {
            return null;
        }

        const fallback = String(fallbackFilename || '')
            .replace(new RegExp(`${WORLD_SAVE_FILE_EXTENSION.replace('.', '\\.')}$`, 'i'), '');
        const name = String(raw.name || fallback || 'Imported World Save')
            .trim()
            .slice(0, 80) || 'Imported World Save';
        return {
            id: crypto.randomUUID(),
            name,
            createdAt: Date.now(),
            source,
            ...(preview ? { preview } : {}),
            snapshot: clonedSnapshot
        };
    }

    // A restore is deliberately stricter than space:modify: admins can edit
    // objects, but only the actual owner may replace the whole world.
    canRestoreWorldSave() {
        if (this.context.type !== 'personal' || this.activeLayer < 0) return false;

        const currentKey = this.grid.modules.get('core.users')
            ?.api?.getCurrentUser?.()?.publicKey || null;
        const ownerKey = this.layerInfo.get(this.activeLayer)?.owner || null;
        if (!currentKey || currentKey !== ownerKey) return false;

        const permissions = this.grid.modules.get('core.permissions');
        return permissions?.api?.can
            ? permissions.api.can('space:restore', { layerId: this.activeLayer })
            : true;
    }

    // Read-only capture is allowed in personal layers, visited layers, and the
    // plaza. Avatars/transient folder views are excluded by _snapshotLayer.
    createWorldSave(name = '', preview = null, options = {}) {
        if (!this._acceptingWorldSaveOperations) return Promise.resolve(null);
        return this._queueWorldSaveMutation(async () => {
            const normalizedPreview = preview == null ? null : normalizeWorldSavePreview(preview);
            if (preview != null && !normalizedPreview) {
                throw new Error('World save preview is invalid or too large');
            }
            const save = await this._captureWorldSave(name, crypto.randomUUID(), normalizedPreview, options);
            if (!save) return null;

            this.worldSaves.push(save);
            try {
                await this._persistWorldSaves();
            } catch (e) {
                this.worldSaves = this.worldSaves.filter((saved) => saved.id !== save.id);
                throw e;
            }

            this.grid.modules.emit('world-save:created', { id: save.id });
            await this._recordHistoryCheckpoint(this.activeLayer, `Saved '${save.name}'`);
            return this.listWorldSaves().find((saved) => saved.id === save.id) || null;
        });
    }

    // Checkpoints piggyback on moments the world already treats as
    // significant, so history has a recorded state to compare against without
    // the user having to commit first. They sit beside the versions a person
    // records, are thinned out as they age, and never fail their trigger.
    async _recordHistoryCheckpoint(layerId, message) {
        if (!this.canCommitLayerHistory(layerId)) return null;
        try {
            return await this._commitLayerNow(layerId, { message, checkpoint: true });
        } catch (error) {
            console.warn('[Spaces] Could not record a layer history checkpoint:', error);
            return null;
        }
    }

    // Replace one named save with a fresh capture while preserving its stable
    // ID and name. Saves are per identity, so this remains available to
    // visitors just like createWorldSave; only destructive world restore is
    // owner-restricted.
    overwriteWorldSave(saveId, preview = undefined) {
        if (!this._acceptingWorldSaveOperations) return Promise.resolve(null);
        return this._queueWorldSaveMutation(async () => {
            const index = this.worldSaves.findIndex((save) => save.id === saveId);
            if (index < 0) return null;

            const previous = this.worldSaves[index];
            const normalizedPreview = preview === undefined
                ? (previous.preview || null)
                : normalizeWorldSavePreview(preview);
            if (preview !== undefined && preview != null && !normalizedPreview) {
                throw new Error('World save preview is invalid or too large');
            }
            const replacement = await this._captureWorldSave(
                previous.name,
                previous.id,
                normalizedPreview
            );
            if (!replacement) return null;
            const replace = async () => {
                this.worldSaves[index] = replacement;
                try {
                    await this._persistWorldSaves();
                } catch (e) {
                    this.worldSaves[index] = previous;
                    throw e;
                }
                return true;
            };
            if (await this._recordReplacedSave(previous)) await replace();
            else await this._discardWorldSave(previous, replace, `${previous.name} (old copy)`);

            this.grid.modules.emit('world-save:overwritten', { id: replacement.id });
            await this._recordHistoryCheckpoint(this.activeLayer, `Saved '${replacement.name}'`);
            return this.listWorldSaves().find((save) => save.id === replacement.id) || null;
        });
    }

    // Whether the history of the layer a save was made from holds its content.
    // That stores only what differs, so it is where a save about to be replaced
    // belongs. A visited world, an imported save, or a layer that is gone has no
    // history here, and a layer made since may only share the number.
    async _recordReplacedSave(save) {
        const layerId = save.source?.layerId;
        const info = this.layerInfo.get(layerId);
        if (!this.canCommitLayerHistory(layerId) || !this._worldSaveMatchesTarget(save, layerId)
            || info.created > save.createdAt) return false;
        try {
            const result = await this.layerHistory.commit({
                layerId,
                snapshot: save.snapshot,
                layerInfo: { ...info, name: save.source.layerName, spaceId: save.source.spaceId },
                authorPublicKey: info.owner,
                message: `Before saving over '${save.name}'`,
                checkpoint: true
            });
            if (result?.committed) {
                this.grid.modules.emit('layer-history:committed', {
                    layerId, commit: result.hash, checkpoint: true
                });
            }
            return !!result;
        } catch (error) {
            console.warn('[Spaces] Could not record a world save before replacing it:', error);
            return false;
        }
    }

    async _discardWorldSave(save, remove, name = save.name) {
        const trash = this.grid.modules.get('core.storage')?.api?.trash;
        if (!trash) return await remove();
        return await trash.discard({
            module: 'core.spaces',
            kind: 'world-save',
            name,
            from: 'World Library',
            icon: 'grid:save',
            payload: { save }
        }, remove);
    }

    async _captureWorldSave(name = '', id = crypto.randomUUID(), preview = null, options = {}) {
        // A layer entry can discover a dropped revision while it drains
        // buffered messages and immediately require another signed snapshot.
        // Do not capture the intermediate, known-stale view.
        while (this._pendingLayerEntry?.completion || this._resyncPromise) {
            const entry = this._pendingLayerEntry;
            if (entry?.completion) {
                await entry.completion;
                continue;
            }
            await this._resyncPromise.catch(() => {});
        }

        return await this._queueRemoteLayerWork(async () => {
            if (!this._acceptingWorldSaveOperations) return null;
            await this._worldRestoreQueue.catch(() => {});
            if (!this._acceptingWorldSaveOperations) return null;

            if (options.signal?.aborted || options.isCurrent?.() === false) throw new Error('Space save was cancelled because the active world changed');
            const createdAt = Date.now();
            const current = this._snapshotLayer(this.activeLayer);
            const snapshot = {
                version: WORLD_SNAPSHOT_VERSION,
                components: this._cloneComponentRecords(current.components, []),
                entities: this._cloneJSON(current.entities || [])
            };
            const source = this._describeCurrentWorld(current.spaceId || null);
            const trimmed = String(name || '').trim().slice(0, 80);
            return {
                id,
                name: trimmed || `${source.layerName} ${new Date(createdAt).toLocaleString()}`,
                createdAt,
                source,
                ...(preview ? { preview } : {}),
                snapshot
            };
        });
    }

    setWorldSavePreview(saveId, preview) {
        if (!this._acceptingWorldSaveOperations) return Promise.resolve(null);
        const normalizedPreview = normalizeWorldSavePreview(preview);
        if (!normalizedPreview) {
            return Promise.reject(new Error('World save preview is invalid or too large'));
        }
        return this._queueWorldSaveMutation(async () => {
            if (!this._acceptingWorldSaveOperations) return null;
            const index = this.worldSaves.findIndex((save) => save.id === saveId);
            if (index < 0) return null;

            const previous = this.worldSaves[index];
            this.worldSaves[index] = { ...previous, preview: normalizedPreview };
            try {
                await this._persistWorldSaves();
            } catch (e) {
                this.worldSaves[index] = previous;
                throw e;
            }

            this.grid.modules.emit('world-save:preview-changed', { id: saveId, hasPreview: true });
            return this.listWorldSaves().find((save) => save.id === saveId) || null;
        });
    }

    clearWorldSavePreview(saveId) {
        if (!this._acceptingWorldSaveOperations) return Promise.resolve(false);
        return this._queueWorldSaveMutation(async () => {
            if (!this._acceptingWorldSaveOperations) return false;
            const index = this.worldSaves.findIndex((save) => save.id === saveId);
            if (index < 0) return false;
            const previous = this.worldSaves[index];
            if (!previous.preview) return true;

            const replacement = { ...previous };
            delete replacement.preview;
            this.worldSaves[index] = replacement;
            try {
                await this._persistWorldSaves();
            } catch (e) {
                this.worldSaves[index] = previous;
                throw e;
            }

            this.grid.modules.emit('world-save:preview-changed', { id: saveId, hasPreview: false });
            return true;
        });
    }

    deleteWorldSave(saveId) {
        if (!this._acceptingWorldSaveOperations) return Promise.resolve(false);
        return this._queueWorldSaveMutation(async () => {
            const index = this.worldSaves.findIndex((save) => save.id === saveId);
            if (index < 0) return false;

            // Every change to the saves waits for this queue, so what is
            // copied into Trash is exactly what is removed.
            const remove = async () => {
                const [removed] = this.worldSaves.splice(index, 1);
                try {
                    await this._persistWorldSaves();
                } catch (e) {
                    this.worldSaves.splice(index, 0, removed);
                    throw e;
                }
                return true;
            };
            const deleted = await this._discardWorldSave(this.worldSaves[index], remove);
            if (deleted) this.grid.modules.emit('world-save:deleted', { id: saveId });
            return deleted;
        });
    }

    // Trash hands back what this module put there.
    async restoreTrashItem(item, payload) {
        if (item.kind === 'world-save') return await this._restoreTrashedSave(payload?.save);
        if (item.kind === 'layer') return await this._restoreTrashedLayer(payload);
        return null;
    }

    _restoreTrashedSave(stored) {
        if (!this._acceptingWorldSaveOperations || !this._isStoredWorldSave(stored)) {
            return Promise.resolve(null);
        }
        return this._queueWorldSaveMutation(async () => {
            const save = this._cloneJSON(stored);
            if (this.worldSaves.some((entry) => entry.id === save.id)) save.id = crypto.randomUUID();
            const named = (name) => this.worldSaves.some((entry) => entry.name === name);
            if (named(save.name)) save.name = restoredName(save.name, named);
            this.worldSaves.push(save);
            try {
                await this._persistWorldSaves();
            } catch (error) {
                this.worldSaves = this.worldSaves.filter((entry) => entry !== save);
                throw error;
            }
            this.grid.modules.emit('world-save:created', { id: save.id });
            return { message: `Restored “${save.name}” to the World Library` };
        });
    }

    // A layer's number is part of its objects' identity, so a deleted layer
    // keeps its number for as long as it could still come back.
    _trashedLayerIds() {
        return new Set((this.grid.modules.get('core.storage')?.api?.trash?.list?.() || [])
            .filter((item) => item.module === 'core.spaces' && item.kind === 'layer')
            .map((item) => item.ref));
    }

    async _restoreTrashedLayer({ layer, history = null, permissions: access } = {}) {
        if (!layer?.layerInfo || !Array.isArray(layer.entities)) return null;
        const owner = layer.layerInfo.owner || null;
        const user = this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey || null;
        if (owner && owner !== user) return null;

        let layerId = Number(layer.layerInfo.id);
        let record = this._cloneJSON(layer);
        const taken = (id) => this.layers.has(id) || this.layerInfo.has(id);
        const original = Number.isSafeInteger(layerId) && layerId >= 0 && !taken(layerId);
        if (!original) {
            const reserved = this._trashedLayerIds();
            const used = (id) => taken(id) || reserved.has(id) || this.layerHistory.getLayerRefs(id);
            for (layerId = 0; used(layerId);) layerId++;
        }
        // Versions know objects by id, so only ids in use elsewhere change.
        const idMap = this._collidingEntityIds(record, layerId);
        record = this._withEntityIds(record, idMap);
        if (history) await this.layerHistory.restoreHistory(layerId, history);
        record.layerInfo = { ...record.layerInfo, id: layerId };
        const named = (name) => [...this.layerInfo.values()].some((info) => info.name === name);
        if (named(record.layerInfo.name)) record.layerInfo.name = restoredName(record.layerInfo.name, named);

        const permissions = this.grid.modules.get('core.permissions')?.api;
        if (access) permissions?.setLayerPermissions?.(layerId, access);
        this.persistedState = {
            version: 1,
            savedAt: Date.now(),
            activeLayer: this.activeLayer,
            ...this.persistedState,
            layers: { ...this.persistedState?.layers, [layerId]: record }
        };
        this.layerInfo.set(layerId, record.layerInfo);
        this._reconcileLayerOrder();
        this._markPersistedStateMutation();
        try {
            await this._persistState();
        } catch (error) {
            this.layerInfo.delete(layerId);
            delete this.persistedState.layers[layerId];
            this._reconcileLayerOrder();
            this._markPersistedStateMutation();
            if (history) {
                await this.layerHistory.dropLayer(layerId).catch((failure) =>
                    console.warn(`[Spaces] Could not drop layer ${layerId} history:`, failure));
            }
            throw error;
        }
        this.grid.modules.emit('layer:created', { layerId, name: record.layerInfo.name, owner });
        return { message: `Restored the layer “${record.layerInfo.name}”` };
    }

    restoreWorldSave(saveId) {
        if (!this._acceptingWorldSaveOperations) return Promise.resolve(false);
        return this._queueWorldRestore(() => this._restoreWorldSaveNow(saveId));
    }

    async _restoreWorldSaveNow(saveId) {
        if (!this.canRestoreWorldSave()) {
            console.warn('[Spaces] Only the active layer owner can restore a world save');
            return false;
        }

        const save = this.worldSaves.find((entry) => entry.id === saveId)
            || this._spaceTemplateSave(saveId);
        if (!save) return false;

        const layerId = this.activeLayer;
        const rawSnapshot = this._worldSaveMatchesTarget(save, layerId)
            ? save.snapshot
            : this._remapWorldSnapshotIds(save.snapshot);
        const snapshot = this._normalizeWorldSnapshot(rawSnapshot, layerId);
        if (!snapshot) {
            console.warn(`[Spaces] Refusing malformed or incompatible world save '${saveId}'`);
            return false;
        }

        const unchanged = this._historyReplacementGuard(layerId);
        // Legacy storage adapters without blob support have no history service.
        if (this.grid.modules.get('core.storage')?.api?.saveBlob
            && !await this._recordCheckpointBeforeReplace(layerId, `Before loading '${save.name}'`)) return false;
        if (layerId !== this.activeLayer || !this.canRestoreWorldSave() || !unchanged()) return false;
        const reason = save.kind === 'space-template' ? 'space-template' : 'world-save';
        if (!await this._applyAuthoritativeSnapshot(snapshot, layerId, reason)) return false;

        this.grid.modules.emit('world-save:restored', {
            id: save.id,
            name: save.name,
            layerId,
            protected: save.protected === true,
            kind: save.kind || 'world-save',
            remote: false
        });
        return true;
    }

    // The one owner-authoritative whole-world replacement sequence: atomic
    // rollback-safe replace, world revision advance, signed snapshot broadcast,
    // deferred-delta flush, then `world:replaced`. Every caller that swaps a
    // whole layer (world save restore, history revert) must go through this —
    // _replaceLayerTransaction alone leaves visitors on a stale world.
    async _applyAuthoritativeSnapshot(snapshot, layerId, reason, history = null) {
        this._restoringLayers.add(layerId);
        try {
            const replaced = await this._replaceLayerTransaction(snapshot, layerId, {
                persist: true,
                reason,
                history,
                manageLock: false,
                emitReplaced: false
            });
            if (!replaced) return false;
            // Deferred edits below belong to the replacement. Do not carry
            // credit for discarded work across a checkout or a world load.
            if (reason !== 'layer-history-merge') this._pendingAuthors.delete(layerId);

            const ownerPublicKey = this.layerInfo.get(layerId)?.owner || null;
            if (ownerPublicKey) {
                try {
                    await this._queueAuthoritativeBroadcast(async () => {
                        const revision = this._nextWorldRevision(ownerPublicKey, layerId);
                        const network = this.grid.modules.get('core.network');
                        if (!LIVE_NETWORK_STATUSES.has(network?.api?.getConnectionStatus?.())
                            || !network?.api?.broadcastSigned) {
                            return;
                        }
                        await network.api.broadcastSigned(WORLD_SNAPSHOT_REPLACED, {
                            ownerPublicKey,
                            layerId,
                            replacementId: crypto.randomUUID(),
                            revision,
                            snapshot
                        });
                    });
                } catch (e) {
                    console.warn('[Spaces] Could not broadcast restored world:', e);
                }
            }

            // Any local edit made while the replacement was being signed is
            // sent after the full snapshot, preserving wire order for visitors.
            this._flushDeferredEntityDeltas(layerId);
            this.grid.modules.emit('world:replaced', { layerId, reason });
            return true;
        } finally {
            this._restoringLayers.delete(layerId);
            this._flushDeferredEntityDeltas(layerId);
        }
    }

    // Moving head to a version makes the layer that version, its name and space
    // included. Left behind, they would read as unrecorded work at once, and the
    // next commit would undo them. The world and its name are saved together.
    async _applyHistoryVersion(snapshot, layerInfo, layerId, reason, advance = null) {
        if (!this.layerHistory.writable) return false;
        const info = this.layerInfo.get(layerId);
        const before = { name: info?.name, spaceId: info?.spaceId, loaded: this.layers.get(layerId) };
        if (info && layerInfo) {
            // Imported versions are other people's data.
            const { name, spaceId } = layerInfo;
            if (typeof name === 'string' && name.trim()) info.name = name.slice(0, 160);
            info.spaceId = typeof spaceId === 'string' ? spaceId : null;
            this.layers.set(layerId, info.spaceId);
        }
        const applied = await this._applyAuthoritativeSnapshot(snapshot, layerId, reason, {
            advance,
            restoreMetadata: () => {
                if (!info) return;
                info.name = before.name;
                info.spaceId = before.spaceId;
                this.layers.set(layerId, before.loaded);
            }
        });
        if (applied && info && info.name !== before.name) {
            this.grid.modules.emit('layer:renamed', { layerId, name: info.name });
        }
        return applied;
    }

    // --- Layer history ----------------------------------------------------
    // History is owner-authoritative and identity scoped: only the owner of a
    // personal layer records or applies commits. Visited and network layers are
    // read-only sources, and the Plaza is out of scope.
    canCommitLayerHistory(layerId = this.activeLayer) {
        if (!Number.isSafeInteger(layerId) || layerId < 0) return false;
        const ownerKey = this.layerInfo.get(layerId)?.owner || null;
        const currentKey = this.grid.modules.get('core.users')
            ?.api?.getCurrentUser?.()?.publicKey || null;
        return !!currentKey && currentKey === ownerKey;
    }

    // Reverting replaces the live world, so it is exactly as restricted as
    // restoring a world save: the active layer's owner, holding space:restore.
    canRevertLayerToCommit(layerId = this.activeLayer) {
        return layerId === this.activeLayer
            && this.layerHistory.writable
            && this.canCommitLayerHistory(layerId)
            && this.canRestoreWorldSave();
    }

    getLayerHistory(layerId = this.activeLayer) {
        const refs = this.layerHistory.getLayerRefs(layerId);
        return {
            layerId,
            head: refs?.head || null,
            branch: refs?.branch ?? null,
            detached: refs?.detached === true,
            branches: refs?.branches || {},
            checkpoints: refs?.checkpoints || [],
            // Set when a newer Grid wrote this index: it can be viewed, and
            // nothing here may change it.
            newerFormat: [...this.layerHistory.newerFormat],
            // Fork lineage, so a reader can see where this layer came from and
            // a merge can find the version the two sides share.
            upstream: refs?.upstream || null,
            canCommit: this.canCommitLayerHistory(layerId) && this.layerHistory.writable,
            canRevert: this.canRevertLayerToCommit(layerId)
        };
    }

    listLayerCommits(layerId = this.activeLayer, options = {}) {
        return this.layerHistory.listCommits(layerId, options);
    }

    findLayerCommits(layerId, prefix) {
        return this.layerHistory.findCommits(layerId, prefix);
    }

    inspectLayerCommitAccess(commitHash) {
        return this.layerHistory.inspectAccess(commitHash);
    }

    listLayerCheckpoints(layerId = this.activeLayer) {
        return this.layerHistory.listCheckpoints(layerId);
    }

    keepLayerCheckpoint(layerId, commitHash, keep = true) {
        return this._changeCheckpoint(layerId, () => (
            this.layerHistory.keepCheckpoint(layerId, commitHash, keep)
        ));
    }

    deleteLayerCheckpoint(layerId, commitHash) {
        return this._changeCheckpoint(layerId, () => (
            this.layerHistory.deleteCheckpoint(layerId, commitHash)
        ));
    }

    _changeCheckpoint(layerId, change) {
        if (!this._acceptingWorldSaveOperations) return Promise.resolve(false);
        return this._queueWorldSaveMutation(async () => {
            if (!this.canCommitLayerHistory(layerId)) return false;
            const changed = await change();
            if (changed) this.grid.modules.emit('layer-history:checkpoints-changed', { layerId });
            return changed;
        });
    }

    // Whether a version may be put into a live world. One this build only
    // partly understands may be viewed or copied to a new layer, where its
    // newer parts are kept as they are, but it must not replace the original.
    async _usableHistoryVersion(commitHash, entityIds = null) {
        const access = await this.layerHistory.inspectAccess(commitHash);
        if (access.level === 'full') return true;
        if (access.level === 'view' && entityIds
            && !entityIds.some((id) => access.objects.includes(id))) return true;
        console.warn(
            `[Spaces] Version '${commitHash}' cannot replace this world (${access.level}): `
            + ([...access.missing, ...(access.unreadable || [])].join(', ') || 'missing or unreadable')
        );
        return false;
    }

    readLayerCommit(commitHash) {
        return this.layerHistory.readCommit(commitHash);
    }

    summarizeLayerCommit(commitHash) {
        return this.layerHistory.summarizeCommit(commitHash);
    }

    // Semantic per-object changes one commit introduced, relative to its first
    // parent unless another base is named.
    diffLayerCommit(commitHash, baseHash = undefined) {
        return this.layerHistory.diffCommit(commitHash, baseHash);
    }

    // What applying a commit to the live layer would do, phrased in that
    // direction: `added` would come back, `removed` would be deleted.
    diffLayerAgainstCommit(layerId, commitHash) {
        const current = this._snapshotLayer(layerId);
        return this.layerHistory.diffSnapshotToCommit(
            {
                version: WORLD_SNAPSHOT_VERSION,
                components: this._cloneComponentRecords(current.components, []),
                entities: this._cloneJSON(current.entities || [])
            },
            this.layerInfo.get(layerId) || current.layerInfo || null,
            commitHash
        );
    }

    commitLayer(layerId = this.activeLayer, options = {}) {
        if (!this._acceptingWorldSaveOperations) return Promise.resolve(null);
        return this._queueWorldSaveMutation(() => this._commitLayerNow(layerId, options));
    }

    // awaitRestore is false only for the follow-up commit a revert records:
    // that call already runs inside the restore queue, so waiting on the queue
    // would be waiting on itself.
    async _commitLayerNow(layerId, {
        message = '', checkpoint = false, awaitRestore = true, forkedFrom = null, source, changeSet, allowEmpty = false
    } = {}) {
        if (!this._acceptingWorldSaveOperations) return null;
        if (!this.canCommitLayerHistory(layerId)) {
            console.warn('[Spaces] Only a personal layer owner can record its history');
            return null;
        }
        // A capture taken while a restore is mid-flight would record neither
        // the old world nor the new one.
        if (awaitRestore) await this._worldRestoreQueue.catch(() => {});
        if (!this._acceptingWorldSaveOperations) return null;

        // One atomic capture: snapshot, metadata, revision, and attribution are
        // read synchronously, before any hashing or storage await can let the
        // world move underneath them. The metadata is cloned because
        // renameLayer and the space load/clear paths mutate the live record in
        // place, and the tree reads its name and space only after the hashing.
        const current = this._snapshotLayer(layerId);
        const snapshot = {
            version: WORLD_SNAPSHOT_VERSION,
            components: this._cloneComponentRecords(current.components, []),
            entities: this._cloneJSON(current.entities || [])
        };
        const layerInfo = this._cloneJSON(this.layerInfo.get(layerId) || current.layerInfo || null);
        const ownerPublicKey = layerInfo?.owner || null;
        const worldRevision = this._getWorldRevision(ownerPublicKey, layerId);
        const { included, authors } = this._snapshotPendingAuthors(layerId);

        // The ownership check above ran before the restore queue was awaited,
        // and deleteLayer can finish in that gap. Re-check here, where nothing
        // can interleave between the answer and the store enqueueing the
        // write — otherwise a deleted layer gets refs back, and layer ids are
        // reused, so the next layer to take this number would inherit them.
        if (!this.canCommitLayerHistory(layerId)) return null;

        const result = await this.layerHistory.commit({
            layerId,
            snapshot,
            layerInfo,
            authorPublicKey: ownerPublicKey,
            message,
            worldRevision,
            authors,
            forkedFrom,
            source,
            changeSet,
            checkpoint, allowEmpty
        });

        if (!result?.committed) return result || null;

        // Only a durable branch version consumes credit. Automatic checkpoints
        // are omitted from backups, and edits made during the write stay pending.
        if (!checkpoint) this._clearIncludedAuthors(layerId, included);
        this.grid.modules.emit('layer-history:committed', {
            layerId,
            commit: result.hash,
            checkpoint: checkpoint === true
        });
        return result;
    }

    // Entity IDs are global across every loaded layer. A commit's objects
    // belong to this layer, but one of them may have been moved elsewhere
    // since; restoring would then try to spawn an ID that is already live.
    _historyIdCollisions(entities, layerId) {
        const collisions = [];
        for (const definition of entities || []) {
            for (const [otherLayerId, ids] of this.layerEntities.entries()) {
                if (otherLayerId === layerId) continue;
                if (ids.has(definition?.id)) collisions.push(definition.id);
            }
        }
        return collisions;
    }

    revertLayerToCommit(layerId, commitHash, options = {}) {
        if (!this._acceptingWorldSaveOperations) return Promise.resolve(false);
        return this._queueWorldRestore(
            () => this._revertLayerToCommitNow(layerId, commitHash, options)
        );
    }

    // Recheck synchronously before acquiring the restore lock. Local edits
    // during history reads need not bump a wire revision.
    _historyReplacementGuard(layerId) {
        const capture = () => JSON.stringify(this._snapshotLayer(layerId));
        const state = capture();
        // The first safety checkpoint creates refs without advancing HEAD.
        const currentHead = () => this.layerHistory.getLayerRefs(layerId)?.head ?? null;
        const head = currentHead();
        return (expected = head) => head === expected
            && currentHead() === head && capture() === state;
    }

    // git-revert semantics: the world moves back, history moves forward. The
    // reverted state is recorded as a new commit whose parent is the current
    // head, so nothing in the recorded past is rewritten or lost.
    async _revertLayerToCommitNow(layerId, commitHash, { force = false } = {}) {
        if (!this.canRevertLayerToCommit(layerId)) {
            console.warn('[Spaces] Only the active layer owner can revert it to a commit');
            return false;
        }
        // Reverting replaces the world exactly as checking out does, so it owes
        // the user the same protection: the forward commit it records captures
        // the reverted state, which is no help to work that was never recorded.
        const unchanged = this._historyReplacementGuard(layerId);
        if (!force && await this.hasUncommittedLayerChanges(layerId)) {
            console.warn('[Spaces] Refusing to revert over uncommitted changes');
            return false;
        }

        let materialized = null;
        try {
            if (!await this._usableHistoryVersion(commitHash)) return false;
            materialized = await this.layerHistory.materialize(commitHash);
        } catch (error) {
            console.warn('[Spaces] Could not read layer history commit:', error);
            return false;
        }
        if (!materialized) {
            console.warn(`[Spaces] Layer history commit '${commitHash}' is missing or unreadable`);
            return false;
        }

        const collisions = this._historyIdCollisions(materialized.snapshot.entities, layerId);
        if (collisions.length > 0) {
            console.warn(
                `[Spaces] Refusing revert: ${collisions.length} object(s) from this commit are ` +
                'currently loaded in another layer'
            );
            return false;
        }

        const snapshot = this._normalizeWorldSnapshot(materialized.snapshot, layerId);
        if (!snapshot) {
            console.warn(`[Spaces] Refusing malformed layer history commit '${commitHash}'`);
            return false;
        }

        if (force && !await this._recordCheckpointBeforeReplace(layerId)) return false;
        if (!this.canRevertLayerToCommit(layerId) || !unchanged()) return false;
        if (!await this._applyHistoryVersion(snapshot, materialized.layerInfo, layerId, 'layer-history')) {
            return false;
        }

        this.grid.modules.emit('layer-history:restored', { layerId, commit: commitHash });

        try {
            await this._commitLayerNow(layerId, {
                message: `Revert to ${commitHash.slice(0, 8)}`,
                awaitRestore: false
            });
        } catch (error) {
            // The world is already the reverted one and persisted; a failed
            // follow-up commit is a history gap, not a lost world.
            console.warn('[Spaces] Could not record the revert commit:', error);
        }
        return true;
    }

    // Replacing unrecorded work was approved; it is still worth being able to
    // come back to. Runs inside the restore queue, so it must not wait on it.
    async _recordCheckpointBeforeReplace(layerId, message = 'Before going to another version', allowEmpty = false) {
        try {
            const result = await this._commitLayerNow(layerId, {
                message,
                checkpoint: true, allowEmpty,
                awaitRestore: false
            });
            return result?.committed === true || result?.reason === 'no-changes';
        } catch (error) {
            console.warn('[Spaces] Could not record a checkpoint before replacing the world:', error);
            return false;
        }
    }

    // --- Branches and checkout ---------------------------------------------
    listLayerBranches(layerId = this.activeLayer) {
        const refs = this.layerHistory.getLayerRefs(layerId);
        return Object.entries(refs?.branches || {})
            .map(([name, commit]) => ({
                name,
                commit,
                current: !refs.detached && refs.branch === name
            }))
            .sort((a, b) => a.name.localeCompare(b.name));
    }

    createLayerBranch(layerId, name, fromCommit = null) {
        if (!this._acceptingWorldSaveOperations) return Promise.resolve(null);
        return this._queueWorldSaveMutation(async () => {
            if (!this.canCommitLayerHistory(layerId)) {
                throw new Error('Only this layer\'s owner can branch it');
            }
            const result = await this.layerHistory.createBranch(layerId, name, fromCommit);
            this.grid.modules.emit('layer-history:branches-changed', { layerId });
            return result;
        });
    }

    deleteLayerBranch(layerId, name) {
        if (!this._acceptingWorldSaveOperations) return Promise.resolve(false);
        return this._queueWorldSaveMutation(async () => {
            if (!this.canCommitLayerHistory(layerId)) {
                throw new Error('Only this layer\'s owner can delete its branches');
            }
            const dropped = await this.layerHistory.deleteBranch(layerId, name);
            if (dropped) this.grid.modules.emit('layer-history:branches-changed', { layerId });
            return dropped;
        });
    }

    // Whether the live world differs from what head recorded. Checking out
    // over unrecorded work would discard it with no way back, so this is the
    // gate the checkout paths ask before replacing anything.
    async hasUncommittedLayerChanges(layerId = this.activeLayer) {
        const refs = this.layerHistory.getLayerRefs(layerId);
        if (!refs?.head) return true;
        const head = await this.layerHistory.readCommit(refs.head);
        if (!head) return true;

        const current = this._snapshotLayer(layerId);
        const { treeEncoded } = await this.layerHistory.buildTree(
            {
                version: WORLD_SNAPSHOT_VERSION,
                components: this._cloneComponentRecords(current.components, []),
                entities: this._cloneJSON(current.entities || [])
            },
            this.layerInfo.get(layerId) || current.layerInfo || null
        );
        return treeEncoded.hash !== head.tree;
    }

    /**
     * Move the layer to a branch tip or to a bare commit.
     *
     * Unlike a revert, this moves head rather than recording a new commit —
     * checking out `main` and committing must extend `main`, not a chain that
     * happens to contain it. A bare commit produces an explicitly detached
     * head, so the next commit does not silently land on whatever branch was
     * last current.
     */
    checkoutLayerHistory(layerId, target, options = {}) {
        if (!this._acceptingWorldSaveOperations) return Promise.resolve(null);
        return this._queueWorldRestore(
            () => this._checkoutLayerHistoryNow(layerId, target, options)
        );
    }

    async _checkoutLayerHistoryNow(layerId, target, { force = false } = {}) {
        if (!this.layerHistory.writable) return { ok: false, reason: 'read-only' };
        if (!this.canRevertLayerToCommit(layerId)) {
            console.warn('[Spaces] Only the active layer owner can check out its history');
            return { ok: false, reason: 'not-permitted' };
        }

        const refs = this.layerHistory.getLayerRefs(layerId);
        const branchName = typeof target === 'string' && refs?.branches?.[target]
            ? target
            : null;
        const commitHash = branchName ? refs.branches[branchName] : target;
        if (!isHistoryHash(commitHash)) return { ok: false, reason: 'unknown-target' };
        if (commitHash === refs?.head && branchName === (refs?.branch ?? null)) {
            return { ok: true, reason: 'already-current', commit: commitHash };
        }

        const unchanged = this._historyReplacementGuard(layerId);
        if (!force && await this.hasUncommittedLayerChanges(layerId)) {
            return { ok: false, reason: 'uncommitted-changes' };
        }

        const materialized = await this.layerHistory.materialize(commitHash);
        if (!materialized) return { ok: false, reason: 'unreadable-commit' };
        if (!await this._usableHistoryVersion(commitHash)) {
            return { ok: false, reason: 'newer-version' };
        }

        const collisions = this._historyIdCollisions(materialized.snapshot.entities, layerId);
        if (collisions.length > 0) return { ok: false, reason: 'id-collision' };

        const snapshot = this._normalizeWorldSnapshot(materialized.snapshot, layerId);
        if (!snapshot) return { ok: false, reason: 'malformed-commit' };

        if (force && !await this._recordCheckpointBeforeReplace(layerId)) {
            return { ok: false, reason: 'checkpoint-failed' };
        }
        if (!this.canRevertLayerToCommit(layerId)) return { ok: false, reason: 'not-permitted' };
        if (!unchanged()) return { ok: false, reason: 'uncommitted-changes' };
        if (!await this._applyHistoryVersion(
            snapshot, materialized.layerInfo, layerId, 'layer-history-checkout',
            () => this.layerHistory.setHead(layerId, { commit: commitHash, branch: branchName })
        )) {
            return { ok: false, reason: 'restore-failed' };
        }

        this.grid.modules.emit('layer-history:checked-out', {
            layerId,
            commit: commitHash,
            branch: branchName
        });
        return { ok: true, commit: commitHash, branch: branchName };
    }

    // --- Forking ------------------------------------------------------------
    // Entity IDs are global across loaded layers and are also reserved by
    // persisted-but-unloaded ones, which would collide the moment they load.
    // Both are checked, because a fork's whole value is that its IDs still
    // match its source's wherever they safely can.
    _reservedEntityIds(exceptLayerId) {
        const reserved = new Set();
        for (const [layerId, ids] of this.layerEntities.entries()) {
            if (layerId === exceptLayerId) continue;
            for (const id of ids) reserved.add(id);
        }
        for (const [rawId, layer] of Object.entries(this.persistedState?.layers || {})) {
            if (Number(rawId) === exceptLayerId) continue;
            for (const entity of layer?.entities || []) {
                if (entity?.id) reserved.add(entity.id);
            }
        }
        return reserved;
    }

    // New ids for the objects whose own id another layer is using.
    _collidingEntityIds(snapshot, layerId, originalId = (id) => id) {
        const reserved = this._reservedEntityIds(layerId);
        const idMap = new Map();
        for (const entity of snapshot.entities || []) {
            if (!entity?.id || !reserved.has(entity.id)) continue;
            const copy = copiedEntityId(originalId(entity.id), (id) => reserved.has(id));
            reserved.add(copy);
            idMap.set(entity.id, copy);
        }
        return idMap;
    }

    _withEntityIds(snapshot, idMap) {
        if (idMap.size === 0) return snapshot;
        return {
            ...snapshot,
            components: this._remapDeepIds(snapshot.components || [], idMap),
            entities: snapshot.entities.map((entity) => {
                const id = idMap.get(entity.id) || entity.id;
                const data = this._remapDeepIds(entity.data || {}, idMap);
                data.id = id;
                return { ...entity, id, data };
            })
        };
    }

    /**
     * Copy a layer — or a commit of one, or a layer being visited — into a new
     * personal layer, preserving entity IDs.
     *
     * IDs are what lineage is made of: merge matches objects by ID, so a fork
     * that rewrote every ID could never be merged back. Only IDs that actually
     * collide with something already reserved change, and the new ones still
     * carry the original.
     */
    forkLayer(sourceLayerId, options = {}) {
        if (!this._acceptingWorldSaveOperations) return Promise.resolve(null);
        return this._queueWorldSaveMutation(() => this._forkLayerNow(sourceLayerId, options));
    }

    async _forkLayerNow(sourceLayerId, { commit = null, name = '', importId, importedBranch, snapshotOnly = false } = {}) {
        if (!this.layerHistory.writable) return null;
        const source = await this._resolveForkSource(sourceLayerId, commit, importId, importedBranch);
        if (!source) {
            console.warn(`[Spaces] Layer ${sourceLayerId} cannot be forked`);
            return null;
        }

        // An object being visited may go by a local name here; its owner's name
        // is the one a merge has to find.
        const visited = this.remoteLayerRuntimes.has(sourceLayerId);
        const idMap = this._collidingEntityIds(source.snapshot, null, (id) => (
            (visited && this.getRemoteWireEntityId(sourceLayerId, id)) || id
        ));
        // Remapping even one ID would replace a restored Git history with a
        // new root. Only do that for an explicitly requested snapshot copy.
        const restoring = source.imported && !snapshotOnly;
        if (restoring && idMap.size) {
            throw Object.assign(new Error('Another layer uses these object IDs. Restore in a different profile to keep all branches.'), {
                code: 'RESTORE_ID_COLLISION'
            });
        }
        const snapshot = this._withEntityIds(source.snapshot, idMap);
        const layerId = await this.createLayer({
            name: String(name || '').trim() || (restoring ? source.label : `${source.label} (fork)`)
        });
        if (!Number.isSafeInteger(layerId) || layerId < 0) return null;

        const normalized = this._normalizeWorldSnapshot(snapshot, layerId);
        if (!normalized) {
            await this.deleteLayer(layerId, { keep: false }).catch(() => {});
            return null;
        }
        try {
            const spaceId = typeof source.spaceId === 'string' ? source.spaceId : null;
            await this._loadSnapshotIntoLayer({ ...normalized, spaceId }, layerId);
            if (source.imported && normalized.entities.some(({ id }) => !this.layerEntities.get(layerId)?.has(id))) {
                throw new Error('Could not load every object in the backup');
            }
            this.layerInfo.get(layerId).spaceId = spaceId;
            await this._persistState();

            const upstream = source.upstream;
            if (source.commit && !idMap.size && !snapshotOnly) {
                // Nothing had to change, so the fork can share the source
                // commit itself — the most exact lineage there is.
                // An opened backup is that layer again, not a fork of it.
                await this.layerHistory.adoptHistory(layerId, {
                    commit: source.commit,
                    branch: source.branch,
                    branches: source.branches,
                    upstream: source.imported ? null : upstream,
                    restored: source.imported === true,
                    importId: source.importId || importId, importedBranch
                });
            } else {
                const result = await this._commitLayerNow(layerId, {
                    message: `Forked from ${source.label}`,
                    awaitRestore: false,
                    forkedFrom: upstream
                });
                if (!result?.committed) throw new Error('Could not record the snapshot copy');
                await this.layerHistory.setLineage(layerId, { upstream });
            }
        } catch (error) {
            // A failed refs write leaves the import pending. Remove the
            // incomplete world from both memory and the persisted layer list.
            await this.deleteLayer(layerId, { keep: false });
            await this._persistState();
            throw error;
        }

        this.grid.modules.emit('layer-history:forked', {
            layerId,
            sourceLayerId,
            commit: source.commit || null,
            remapped: idMap.size
        });
        return layerId;
    }

    async _resolveForkSource(sourceLayerId, commit, importId, importedBranch) {
        // A layer being visited is a read-only source: what we fork is the
        // signed snapshot the owner already sent us.
        const remote = this.remoteLayerRuntimes.get(sourceLayerId);
        if (remote) {
            const current = this._snapshotLayer(sourceLayerId);
            return {
                label: remote.name || `Layer ${remote.layerId}`,
                spaceId: this.layerInfo.get(sourceLayerId)?.spaceId,
                commit: null,
                snapshot: {
                    version: WORLD_SNAPSHOT_VERSION,
                    components: this._cloneComponentRecords(current.components, []),
                    entities: this._cloneJSON(current.entities || [])
                },
                upstream: { ownerPublicKey: remote.ownerPublicKey, commit: null }
            };
        }

        // An imported history belongs to no layer here. Opening it brings the
        // branches that arrived with it, so a restored backup is whole.
        const incoming = this.layerHistory.listIncoming();
        const imported = commit && sourceLayerId === null
            ? incoming.find((entry) => entry.head === commit && (!importId || entry.importId === importId)
                && (importedBranch === undefined || entry.branch === importedBranch))
            : null;
        if (imported) {
            const materialized = await this.layerHistory.materialize(commit);
            if (!materialized) return null;
            const together = incoming.filter(({ importId, branch }) => (
                branch && importId === imported.importId && HistoryStore.isValidBranchName(branch)
            ));
            return {
                imported: true,
                importId: imported.importId,
                label: String(materialized.layerInfo?.name || imported.label || 'Imported layer').slice(0, 160),
                spaceId: materialized.layerInfo?.spaceId,
                commit,
                snapshot: materialized.snapshot,
                branch: imported.detached ? null : imported.branch || undefined,
                branches: Object.fromEntries(together.map(({ branch, head }) => [branch, head])),
                upstream: { ownerPublicKey: materialized.commit.authorPublicKey || null, commit }
            };
        }

        if (!Number.isSafeInteger(sourceLayerId) || sourceLayerId < 0) return null;
        const info = this.layerInfo.get(sourceLayerId);
        if (!info) return null;
        const label = info.name || `Layer ${sourceLayerId}`;
        const upstream = { ownerPublicKey: info.owner || null, commit: null };

        const refs = this.layerHistory.getLayerRefs(sourceLayerId);
        const target = commit || refs?.head || null;
        if (target) {
            const materialized = await this.layerHistory.materialize(target);
            if (materialized) {
                return {
                    label,
                    spaceId: materialized.layerInfo?.spaceId,
                    commit: target,
                    snapshot: materialized.snapshot,
                    upstream: { ...upstream, commit: target }
                };
            }
            // The layer as it is now is not the version that was asked for.
            if (commit) return null;
        }

        const current = this._snapshotLayer(sourceLayerId);
        return {
            label,
            spaceId: info.spaceId,
            commit: null,
            snapshot: {
                version: WORLD_SNAPSHOT_VERSION,
                components: this._cloneComponentRecords(current.components, []),
                entities: this._cloneJSON(current.entities || [])
            },
            upstream
        };
    }

    // --- Backups --------------------------------------------------------------
    async exportLayerHistoryRepository(layerId = this.activeLayer, { currentOnly = false, lfs = false, ...options } = {}) {
        return await this.layerHistory.exportRepository(layerId, {
            ...options, currentOnly, lfs,
            label: this.layerInfo.get(layerId)?.name || `Layer ${layerId}`
        });
    }

    async publishLayerSvn(layerId, url, message, signal, choose) {
        return this._queueWorldSaveMutation(async () => {
            const stable = this._historyReplacementGuard(layerId);
            if (await this.hasUncommittedLayerChanges(layerId)) throw new Error('Record the current layer first.');
            return this.layerHistory.publishSvn(layerId, url, message, { signal, choose,
                current: () => this._acceptingWorldSaveOperations && stable() && this.canRevertLayerToCommit(layerId) });
        });
    }

    // Reading Git or SVN history never touches a world: it makes the versions
    // in it readable, so the owner can compare them and take what they want.
    async importLayerHistoryFile(file, options) {
        if (!options?.svn && !await isZipFile(file)) throw new Error('This is not a Grid backup. Choose a .zip or .bundle file');
        if (!this._acceptingWorldSaveOperations) return null;
        const bytes = options?.svn ? null : new Uint8Array(await file.arrayBuffer());
        return await this._queueWorldSaveMutation(async () => {
            if (!this._acceptingWorldSaveOperations) return null;
            const result = options?.svn ? await this.layerHistory.importSvn(options.svn, options)
                : await this.layerHistory.importRepository(bytes, options);
            if (!result) return null;
            this.grid.modules.emit('layer-history:imported', {
                head: result.head,
                commits: result.commits.length,
                missingAssets: result.missingAssets.length
            });
            return result;
        });
    }

    // --- Merging -------------------------------------------------------------
    /**
     * Work out how a commit would merge into a layer, without changing
     * anything.
     *
     * Resolving the merge base is two steps because a fork can be disjoint
     * from what it forked: the DAG is asked first, and when the two histories
     * share no commit — which is exactly what happens when colliding IDs
     * forced the fork to write its own root — the place where they parted
     * stands in.
     */
    async prepareLayerMerge(layerId, theirCommitHash, importId) {
        const refs = this.layerHistory.getLayerRefs(layerId);
        if (!refs?.head) return { ok: false, reason: 'no-history' };
        if (refs.head === theirCommitHash) return { ok: false, reason: 'already-merged' };

        const theirs = await this.layerHistory.readCommit(theirCommitHash);
        if (!theirs) return { ok: false, reason: 'unknown-commit' };
        if (await this.layerHistory.isAncestor(theirCommitHash, refs.head)) {
            return { ok: false, reason: 'already-merged' };
        }

        const svn = theirs.source?.type === 'svn';
        let baseHash = svn ? await this.layerHistory.svnMergeBase(layerId, refs.head, theirCommitHash)
            : await this.layerHistory.findMergeBase(refs.head, theirCommitHash);
        if (svn && !baseHash) return { ok: false, reason: 'svn-base',
            detail: 'No matching SVN base. Open this history as a separate layer.' };
        if (!baseHash && refs.upstream?.commit
            && await this.layerHistory.isAncestor(refs.upstream.commit, theirCommitHash)) {
            baseHash = refs.upstream.commit;
        }
        // A missing merge base in a shallow clone does not prove these
        // layers are unrelated. Do not infer deletions from a partial DAG.
        if ((!baseHash || this.layerHistory.isMissingParent(baseHash))
            && (await this.layerHistory.hasShallowAncestor(refs.head)
                || await this.layerHistory.hasShallowAncestor(theirCommitHash))) {
            return { ok: false, reason: 'shallow-history' };
        }
        try {
            await this.layerHistory.preflightGitMerge(layerId, theirCommitHash, importId);
        } catch (error) {
            return { ok: false, reason: 'git-conflict', detail: error.message };
        }
        const fork = baseHash ? null : await this._forkPoint(layerId, refs, theirCommitHash, theirs);
        baseHash ||= fork?.base || null;

        // Both sides and the base participate in destructive decisions.
        for (const hash of [refs.head, theirCommitHash, baseHash]) {
            if (!hash) continue;
            const { level } = await this.layerHistory.inspectAccess(hash);
            if (level === 'missing') return { ok: false, reason: hash === baseHash ? 'unreadable-base' : 'unreadable-tree' };
            if (level !== 'full') return { ok: false, reason: 'newer-version' };
        }
        const ourCommit = await this.layerHistory.readCommit(refs.head);
        const ourTree = ourCommit ? await this.layerHistory.readTree(ourCommit.tree) : null;
        const baseCommit = baseHash ? await this.layerHistory.readCommit(baseHash) : null;
        const rawBaseTree = baseCommit
            ? await this.layerHistory.readTree(baseCommit.tree)
            : null;
        const rawTheirTree = await this.layerHistory.readTree(theirs.tree);
        if (!ourTree || !rawTheirTree) return { ok: false, reason: 'unreadable-tree' };
        // A base that was chosen but cannot be read is not the same as no base
        // at all. Merging against null makes everything either side deleted
        // look untouched on the other, so the deletion silently loses and the
        // object comes back — the opposite of the rule this merge states.
        if (baseHash && !rawBaseTree) return { ok: false, reason: 'unreadable-base' };

        // Copies are matched by the original id they carry, under our names.
        const copies = matchCopiedEntities(ourTree, rawBaseTree, rawTheirTree);
        // One of theirs that is new here may be loaded in another layer, such as
        // the one it came from.
        const reserved = this._reservedEntityIds(layerId);
        for (const id of Object.keys(rawTheirTree.entities)) {
            if (copies.has(id) || !reserved.has(id) || ourTree.entities[id] || rawBaseTree?.entities[id]) continue;
            const copy = copiedEntityId(id, (candidate) => reserved.has(candidate));
            reserved.add(copy);
            copies.set(id, copy);
        }
        const translatedTheirs = await this.layerHistory.translateTree(rawTheirTree, copies);
        const translatedBase = rawBaseTree
            ? await this.layerHistory.translateTree(rawBaseTree, copies)
            : { tree: null, pendingWrites: [] };
        if (fork?.source) {
            translatedBase.tree = await this._withoutUnheld(
                translatedBase.tree,
                fork.source === refs.head ? ourTree : translatedTheirs.tree,
                fork.source
            );
        }

        // A layer's name and space are its own: a copy called "Home (fork)" is
        // not asking to rename the original. Its own branches are, even those
        // it had before it was copied and got another history id.
        const sameLayer = svn || await this.layerHistory.historyIdOf(theirCommitHash) === refs.id
            || await this.layerHistory.holdsVersion(layerId, theirCommitHash);
        const own = (tree) => (tree && !sameLayer
            ? { ...tree, layerInfo: ourTree.layerInfo }
            : tree);
        const merged = threeWayMergeTrees(
            own(translatedBase.tree), ourTree, own(translatedTheirs.tree)
        );
        return {
            ok: true,
            layerId,
            base: baseHash, svn,
            ourHead: refs.head,
            theirHead: theirCommitHash,
            // Nothing to match by, so every object of theirs would be added.
            unrelated: !baseHash && !sharesEntities(ourTree, translatedTheirs.tree)
                ? Object.keys(rawTheirTree.entities).length
                : 0,
            merged,
            conflicts: merged.conflicts,
            names: await this._describeMergeIds(merged.conflicts, ourTree, translatedTheirs.tree),
            pendingWrites: [...translatedBase.pendingWrites, ...translatedTheirs.pendingWrites]
        };
    }

    /**
     * Where two histories without a shared version parted: `{ base, source }`.
     *
     * A fork's first version says whom it was made from. If it names a version
     * the other side has, that is the base. A copy made while visiting cannot
     * name one, so its own first version stands in, and `source` is the head of
     * the side it came from. Layer numbers say nothing here: they are reused,
     * and differ between computers.
     *
     * An imported version need not be signed, so this is only a claim. A forger
     * gains nothing by it that naming our own head as a parent would not
     * already give them.
     */
    async _forkPoint(layerId, refs, theirHead, theirs) {
        const sides = [
            { fork: theirHead, source: refs.head, owner: this.layerInfo.get(layerId)?.owner },
            { fork: refs.head, source: theirHead, owner: theirs.authorPublicKey }
        ];
        for (const { fork, source, owner } of sides) {
            const first = await this.layerHistory.firstVersion(fork);
            const from = first?.commit.forkedFrom;
            if (!from) continue;
            if (from.commit && await this.layerHistory.isAncestor(from.commit, source)) {
                return { base: from.commit, source: null };
            }
            if (!owner || from.ownerPublicKey !== owner) continue;
            const head = await this.layerHistory.readCommit(source);
            // Anything recorded before the copy was made is not news to it, and
            // comparing with it would undo what the copy already has.
            if (source === theirHead && head.committedAt < first.commit.committedAt) continue;
            const [firstTree, headTree] = await Promise.all(
                [first.commit, head].map(({ tree }) => this.layerHistory.readTree(tree))
            );
            if (sharesEntities(firstTree, headTree)) return { base: first.hash, source };
        }
        return null;
    }

    // A fork's first version can hold objects its source has no record of: they
    // were never recorded there, or it was another layer of the same owner. Their
    // absence from the source is not a deletion, so they do not count as shared.
    async _withoutUnheld(baseTree, sourceTree, sourceHead) {
        const present = new Set(Object.keys(sourceTree.entities).map(originalEntityId));
        const absent = Object.keys(baseTree.entities).filter((id) => !present.has(originalEntityId(id)));
        const held = await this.layerHistory.everHeld(sourceHead, absent);
        const entities = { ...baseTree.entities };
        for (const id of absent) if (!held.has(originalEntityId(id))) delete entities[id];
        return { ...baseTree, entities };
    }

    // Display names for conflicting objects, read from whichever side still
    // has the object — a delete conflict has one side that does not.
    async _describeMergeIds(conflicts, ourTree, theirTree) {
        const names = {};
        for (const conflict of conflicts) {
            const hash = ourTree?.entities?.[conflict.id] || theirTree?.entities?.[conflict.id];
            if (!hash) continue;
            const object = await this.layerHistory.readObject(hash);
            if (object) names[conflict.id] = describeSerializedEntity(object).name;
        }
        return names;
    }

    /**
     * Merge a commit into the layer and record it.
     *
     * Owner-authoritative, like every other whole-world change: the merged
     * world goes out through the same signed replacement path, and the merge
     * commit keeps both parents so the lineage stays honest about what was
     * combined. Unresolved conflicts stop the merge rather than defaulting to
     * a side.
     */
    mergeLayerCommit(layerId, theirCommitHash, options = {}) {
        if (!this._acceptingWorldSaveOperations) return Promise.resolve(null);
        return this._queueWorldRestore(
            () => this._mergeLayerCommitNow(layerId, theirCommitHash, options)
        );
    }

    async _mergeLayerCommitNow(layerId, theirCommitHash, {
        resolutions = {}, message = '', allowUnrelated = false, importId, reviewedHead, signal
    } = {}) {
        if (!this.canRevertLayerToCommit(layerId)) {
            console.warn('[Spaces] Only the active layer owner can merge into it');
            return { ok: false, reason: 'not-permitted' };
        }
        const unchanged = this._historyReplacementGuard(layerId);
        if (await this.hasUncommittedLayerChanges(layerId)) {
            return { ok: false, reason: 'uncommitted-changes' };
        }

        const prepared = await this.prepareLayerMerge(layerId, theirCommitHash, importId);
        if (!prepared.ok) return prepared;
        if (!await this._usableHistoryVersion(theirCommitHash)) {
            return { ok: false, reason: 'newer-version' };
        }
        if (prepared.unrelated && !allowUnrelated) {
            return { ok: false, reason: 'unrelated', adds: prepared.unrelated };
        }

        if (prepared.svn) {
            if (Object.keys(resolutions).length && reviewedHead !== prepared.ourHead) {
                return { ok: false, reason: 'uncommitted-changes' };
            }
            const conflicts = await refineSvnMerge(this.layerHistory, prepared, resolutions);
            if (conflicts.length) return { ok: false, reason: 'conflicts', svn: true, conflicts,
                ourHead: prepared.ourHead, base: prepared.base };
        }
        const resolved = resolveMerge(prepared.merged, resolutions);
        if (!resolved.resolved) {
            return {
                ok: false,
                reason: 'conflicts',
                conflicts: resolved.unresolved,
                names: prepared.names,
                base: prepared.base
            };
        }

        const merged = {
            entities: resolved.entities,
            components: resolved.components,
            layerInfo: resolved.layerInfo
        };
        const snapshot = await this._materializeMergedTree(merged, prepared.pendingWrites);
        if (!snapshot) return { ok: false, reason: 'unreadable-tree' };

        const collisions = this._historyIdCollisions(snapshot.entities, layerId);
        if (collisions.length > 0) return { ok: false, reason: 'id-collision' };

        const normalized = this._normalizeWorldSnapshot(snapshot, layerId);
        if (!normalized) return { ok: false, reason: 'malformed-merge' };
        if (prepared.svn) {
            if (signal?.aborted || !unchanged(prepared.ourHead) || !this.canRevertLayerToCommit(layerId)) {
                return { ok: false, reason: 'uncommitted-changes' };
            }
            if (!await this._recordCheckpointBeforeReplace(layerId, 'Before SVN merge', true)) {
                return { ok: false, reason: 'checkpoint-failed' };
            }
        }
        // No await between this check and acquiring the restore lock.
        if (signal?.aborted || !this.canRevertLayerToCommit(layerId)) return { ok: false, reason: 'not-permitted' };
        if (!unchanged(prepared.ourHead)) {
            return { ok: false, reason: 'uncommitted-changes' };
        }
        const { included, authors } = this._snapshotPendingAuthors(layerId);
        let result;
        const advance = async () => {
            result = await this.layerHistory.commitMerge({
                layerId,
                ourHead: prepared.ourHead,
                theirHead: prepared.theirHead,
                importId,
                merged,
                pendingWrites: prepared.pendingWrites,
                authorPublicKey: this.layerInfo.get(layerId)?.owner || null,
                worldRevision: this._getWorldRevision(this.layerInfo.get(layerId)?.owner, layerId),
                authors,
                message: message || `Merged ${theirCommitHash.slice(0, 8)}`
            });
        };
        if (!await this._applyHistoryVersion(
            normalized, merged.layerInfo, layerId, 'layer-history-merge', advance
        )) {
            return { ok: false, reason: 'restore-failed' };
        }
        this._clearIncludedAuthors(layerId, included);

        this.grid.modules.emit('layer-history:merged', {
            layerId,
            commit: result.hash,
            theirCommit: theirCommitHash,
            base: prepared.base
        });
        return { ok: true, commit: result.hash, base: prepared.base };
    }

    // A merged tree names blobs, not payloads; turn it back into a snapshot the
    // authoritative restore path can apply. Entities an ID-space translation
    // rewrote are not in the blob store yet — the merge writes them only if it
    // commits — so they are read from the prepared batch instead.
    async _materializeMergedTree(merged, pendingWrites = []) {
        const translated = new Map((pendingWrites || []).map((entry) => [entry.hash, entry.value]));
        const entities = [];
        for (const id of Object.keys(merged.entities).sort()) {
            const hash = merged.entities[id];
            const object = translated.get(hash) || await this.layerHistory.readObject(hash);
            if (!object || object.id !== id) return null;
            entities.push({ id: object.id, type: object.type, data: object.data ?? {} });
        }
        return {
            version: WORLD_SNAPSHOT_VERSION,
            components: Array.isArray(merged.components) ? merged.components : [],
            entities
        };
    }

    // --- Incoming proposals --------------------------------------------------
    listIncomingHistory() {
        return this.layerHistory.listIncoming();
    }

    discardIncomingHistory(head, importId, branch) {
        if (!this._acceptingWorldSaveOperations) return Promise.resolve(false);
        return this._queueWorldSaveMutation(async () => {
            const dropped = await this.layerHistory.discardIncoming(head, importId, branch);
            if (dropped) this.grid.modules.emit('layer-history:incoming-changed', { head });
            return dropped;
        });
    }

    // --- Applying part of a commit -----------------------------------------
    // One authored object change, applied exactly the way an owner's own edit
    // is: apply locally (live or cold), then broadcast it as a signed delta.
    // The broadcast helper also records the attribution.
    async _applyAuthoredObjectDelta(layerId, action, payload, { replaceExisting = false } = {}) {
        const ownerPublicKey = this.layerInfo.get(layerId)?.owner || null;
        if (!ownerPublicKey) return false;

        const scope = { context: 'layer', ownerPublicKey, layerId };
        const applied = this.layerEntities.has(layerId)
            ? await this._applyDeltaLive({ action, ...payload }, layerId, { replaceExisting, historyRestore: true })
            : this._applyDeltaCold({ action, ...payload }, layerId);
        if (!applied) return false;

        // Visitors add an object only when they do not have one by that name.
        if (replaceExisting) this._broadcastEntityDelta('remove', { entityId: payload.entity.id }, scope);
        this._broadcastEntityDelta(action, payload, scope);
        return true;
    }

    // Restoring one object replaces it outright rather than patching it.
    // `_applyEntityPropertyPatch` is the replication allow-list; a historical
    // object must come back with the complete authored payload it was stored
    // with, including fields replication never carries. The live one goes only
    // when the other is ready, so a module that refuses it costs nothing.
    async _replaceLayerObject(layerId, serialized) {
        if (!serialized?.id || !serialized.type) return false;
        try {
            return await this._applyAuthoredObjectDelta(layerId, 'spawn', {
                entity: this._cloneJSON(serialized)
            }, { replaceExisting: this.layerEntities.get(layerId)?.has(serialized.id) === true });
        } catch (error) {
            console.warn(`[Spaces] Could not restore object '${serialized.id}':`, error);
            return false;
        }
    }

    _serializedLayerEntity(layerId, entityId) {
        const entity = this.grid.modules.get('core.entities')?.api?.get?.(entityId);
        if (this.layerEntities.has(layerId)) {
            return entity && this.layerEntities.get(layerId).has(entityId) ? this._serializeEntity(entity) : null;
        }
        const persisted = this._getPersistedLayerSnapshot(layerId);
        const stored = (persisted?.entities || []).find((entry) => entry?.id === entityId);
        return stored ? this._cloneJSON(stored) : null;
    }

    /**
     * Apply the selected objects from a commit to the live layer.
     *
     * This is one mechanism for three user-facing actions: reverting a single
     * object, reverting one component (through a merged record), and the
     * review flow's "apply selected". An object the commit does not contain is
     * removed, which is what makes the checkbox next to a "would be removed"
     * row mean what it says.
     */
    applyLayerCommitObjects(layerId, commitHash, entityIds) {
        if (!this._acceptingWorldSaveOperations) return Promise.resolve(null);
        return this._queueWorldRestore(
            () => this._applyLayerCommitObjectsNow(layerId, commitHash, entityIds)
        );
    }

    async _applyLayerCommitObjectsNow(layerId, commitHash, entityIds) {
        if (!this.canRevertLayerToCommit(layerId)) {
            console.warn('[Spaces] Only the active layer owner can apply commit objects to it');
            return null;
        }

        const selected = [...new Set(
            (Array.isArray(entityIds) ? entityIds : [entityIds])
                .filter((id) => typeof id === 'string' && id)
        )];
        if (!selected.length) return { applied: [], removed: [], failed: [] };

        const result = { applied: [], removed: [], failed: [] };
        const state = id => JSON.stringify(this._serializedLayerEntity(layerId, id));
        const reviewed = new Map(selected.map(id => [id, state(id)]));
        if (!await this._usableHistoryVersion(commitHash, selected)) {
            return { ...result, failed: selected };
        }
        for (const entityId of selected) {
            let stored = null;
            try {
                stored = await this.layerHistory.readEntityAt(commitHash, entityId);
            } catch (error) {
                console.warn(`[Spaces] Could not read '${entityId}' at ${commitHash}:`, error);
                result.failed.push(entityId);
                continue;
            }

            if (!this.canRevertLayerToCommit(layerId) || reviewed.get(entityId) !== state(entityId)) {
                result.failed.push(entityId);
                continue;
            }
            if (!stored) {
                // Absent at that commit means applying it removes the object.
                if (!this.layerEntities.get(layerId)?.has(entityId)) continue;
                const removed = await this._applyAuthoredObjectDelta(layerId, 'remove', { entityId });
                (removed ? result.removed : result.failed).push(entityId);
                continue;
            }

            if (this._historyIdCollisions([stored], layerId).length > 0) {
                console.warn(`[Spaces] Object '${entityId}' is loaded in another layer; skipping`);
                result.failed.push(entityId);
                continue;
            }
            const replaced = await this._replaceLayerObject(layerId, stored);
            (replaced ? result.applied : result.failed).push(entityId);
        }

        const changed = result.applied.length + result.removed.length;
        if (changed > 0) {
            this.grid.modules.emit('layer-history:objects-applied', {
                layerId,
                commit: commitHash,
                applied: [...result.applied],
                removed: [...result.removed]
            });
            try {
                await this._commitLayerNow(layerId, {
                    message: `Applied ${changed} object${changed === 1 ? '' : 's'} `
                        + `from ${commitHash.slice(0, 8)}`,
                    awaitRestore: false
                });
            } catch (error) {
                console.warn('[Spaces] Could not record the selective-apply commit:', error);
            }
        }
        return result;
    }

    /**
     * Revert one component of one object to how a commit stored it, leaving
     * the rest of the live object alone. A component absent at that commit is
     * removed; one that is present but missing locally is reinserted at the
     * position it held there, because component order is authored data.
     */
    restoreLayerObjectComponent(layerId, commitHash, entityId, componentId) {
        if (!this._acceptingWorldSaveOperations) return Promise.resolve(false);
        return this._queueWorldRestore(
            () => this._restoreLayerObjectComponentNow(layerId, commitHash, entityId, componentId)
        );
    }

    async _restoreLayerObjectComponentNow(layerId, commitHash, entityId, componentId) {
        if (!this.canRevertLayerToCommit(layerId)) {
            console.warn('[Spaces] Only the active layer owner can revert one of its components');
            return false;
        }

        const componentState = object => JSON.stringify(object?.data?.components?.find?.(c => c?.id === componentId));
        const original = this._serializedLayerEntity(layerId, entityId);
        if (!original) return false;
        const expected = componentState(original);
        if (!await this._usableHistoryVersion(commitHash, [entityId])) return false;

        let stored = null;
        try {
            stored = await this.layerHistory.readEntityAt(commitHash, entityId);
        } catch (error) {
            console.warn(`[Spaces] Could not read '${entityId}' at ${commitHash}:`, error);
            return false;
        }
        if (!stored) return false;

        // Apply to the latest object, preserving unrelated edits. A change to
        // the requested component itself requires a fresh review.
        if (!this.canRevertLayerToCommit(layerId)) return false;
        const live = this._serializedLayerEntity(layerId, entityId);
        if (!live || live.type !== original.type || componentState(live) !== expected) return false;
        const storedComponents = Array.isArray(stored.data?.components) ? stored.data.components : [];
        const storedIndex = storedComponents.findIndex((record) => record?.id === componentId);
        const components = Array.isArray(live.data?.components)
            ? this._cloneJSON(live.data.components)
            : [];
        const liveIndex = components.findIndex((record) => record?.id === componentId);

        if (storedIndex < 0 && liveIndex < 0) return false;
        if (storedIndex < 0) components.splice(liveIndex, 1);
        else if (liveIndex >= 0) components[liveIndex] = this._cloneJSON(storedComponents[storedIndex]);
        else {
            components.splice(
                Math.min(storedIndex, components.length),
                0,
                this._cloneJSON(storedComponents[storedIndex])
            );
        }

        const replaced = await this._replaceLayerObject(layerId, {
            ...live,
            data: { ...live.data, components }
        });
        if (!replaced) return false;

        this.grid.modules.emit('layer-history:component-restored', {
            layerId,
            commit: commitHash,
            entityId,
            componentId
        });
        try {
            await this._commitLayerNow(layerId, {
                message: `Reverted a component of ${entityId.slice(0, 8)} to ${commitHash.slice(0, 8)}`,
                awaitRestore: false
            });
        } catch (error) {
            console.warn('[Spaces] Could not record the component revert commit:', error);
        }
        return true;
    }

    // Create a new layer with permissions
    async createLayer(options = {}) {
        const { name, spaceId, owner } = options;

        // Get current user as owner if not specified
        const users = this.grid.modules.get('core.users');
        const currentUser = users?.api?.getCurrentUser?.();
        const layerOwner = owner || currentUser?.publicKey;

        // Find next available layer ID. layerInfo also counts: a layer can
        // exist (metadata, persisted snapshot) without being loaded.
        let layerId = 0;
        const reserved = this._trashedLayerIds();
        while (this.layers.has(layerId) || this.layerInfo.has(layerId) || reserved.has(layerId)
            || this.layerHistory.getLayerRefs(layerId)) {
            layerId++;
        }

        // Initialize layer metadata
        this.layerInfo.set(layerId, {
            id: layerId,
            name: name || `Layer ${layerId}`,
            owner: layerOwner,
            spaceId: spaceId || null,
            created: Date.now()
        });

        // Set up permissions for this layer
        const permissions = this.grid.modules.get('core.permissions');
        if (permissions) {
            permissions.api.setLayerPermissions(layerId, {
                mode: 'whitelist',
                allowed: [layerOwner],
                capabilities: {
                    canView: true,
                    canSpawn: true,
                    canModify: 'own',
                    canDelete: 'own'
                },
                users: {
                    [layerOwner]: 4 // OWNER level
                }
            });
        }

        // Load space if specified
        if (spaceId) {
            await this.load(spaceId, layerId);
        } else {
            this.layers.set(layerId, null);
            this.layerEntities.set(layerId, new Set());
            this.layerComponents.set(layerId, []);
        }

        this.grid.modules.emit('layer:created', {
            layerId,
            name: name || `Layer ${layerId}`,
            owner: layerOwner
        });

        this._reconcileLayerOrder();
        this._schedulePersist();
        return layerId;
    }

    // Rename a personal layer
    renameLayer(layerId, name) {
        const info = this.layerInfo.get(layerId);
        const trimmed = String(name || '').trim();
        if (!info || layerId < 0 || !trimmed) return false;

        info.name = trimmed.slice(0, 40);
        // Inactive layers are restored from persistedState before the
        // debounced disk write runs. Keep that in-memory snapshot in sync so
        // switching layers immediately after a rename cannot restore the old
        // name over the live metadata.
        const persisted = this._getPersistedLayerSnapshot(layerId);
        if (persisted) {
            persisted.layerInfo = {
                ...(persisted.layerInfo || {}),
                ...info,
                id: layerId
            };
            this._markPersistedStateMutation();
        }
        this.grid.modules.emit('layer:renamed', { layerId, name: info.name });
        this._schedulePersist();
        return true;
    }

    // Delete a layer (owner only)
    // `keep: false` skips Trash, for a half-made layer nobody has seen.
    async deleteLayer(layerId, { keep = true } = {}) {
        const permissions = this.grid.modules.get('core.permissions');
        if (permissions && !permissions.api.can('layer:delete', { layerId })) {
            console.warn(`[Spaces] Not authorized to delete layer ${layerId}`);
            return false;
        }

        // The layer the user is standing in can't be deleted out from under them.
        if (layerId === this.activeLayer) {
            console.warn(`[Spaces] Cannot delete the active layer ${layerId}`);
            return false;
        }

        const remove = async () => {
            this.backgroundLoadedLayers.delete(layerId);
            this.overlayLayers.delete(layerId);
            this._sessionBackgroundLayers.delete(layerId);
            await this.unloadLayer(layerId, { clearPersisted: true });
            this.layerInfo.delete(layerId);
            this.layerOrder = this.layerOrder.filter((id) => id !== layerId);
        };
        const deleted = async () => {
            this._pendingAuthors.delete(layerId);
            // Its objects can be cleaned up once neither another layer nor
            // Trash names them. A failure here only wastes space.
            try {
                await this.layerHistory.dropLayer(layerId);
            } catch (error) {
                console.warn(`[Spaces] Could not drop layer ${layerId} history:`, error);
            }
            this.grid.modules.emit('layer:deleted', { layerId });
            this._schedulePersist();
            return true;
        };
        const trash = this.grid.modules.get('core.storage')?.api?.trash;
        if (!keep || !trash || layerId < 0 || !this.layerInfo.has(layerId)) {
            await remove();
            return await deleted();
        }

        // A layer still running in the background keeps changing, so stop it
        // first: what is copied is then what is deleted.
        const running = this.layerEntities.has(layerId);
        const overlaid = this.overlayLayers.has(layerId);
        if (running) {
            this._stagePersistedLayerSnapshot(layerId);
            this.backgroundLoadedLayers.delete(layerId);
            this._sessionBackgroundLayers.delete(layerId);
            await this.unloadLayer(layerId);
        }
        const history = await this.layerHistory.captureHistory(layerId);
        const layer = this._cloneJSON(this._snapshotLayer(layerId));
        let gone = false;
        const discarded = trash.discard({
            module: 'core.spaces',
            kind: 'layer',
            name: layer.layerInfo?.name || `Layer ${layerId}`,
            from: 'Layers',
            ref: layerId,
            icon: 'grid:layers',
            payload: {
                layer,
                history,
                permissions: this._cloneJSON(permissions?.api?.getLayerPermissions?.(layerId) || null)
            }
        }, async () => {
            if (!await this.layerHistory.matchesHistory(layerId, history)) {
                throw new Error('The layer changed while it was moving to Trash. Try again.');
            }
            if (layerId === this.activeLayer
                || JSON.stringify(this._cloneJSON(this._snapshotLayer(layerId))) !== JSON.stringify(layer)) {
                return false;
            }
            const info = this._cloneJSON(this.layerInfo.get(layerId));
            const order = [...this.layerOrder];
            await remove();
            try {
                await this._persistState();
            } catch (error) {
                this.layerInfo.set(layerId, info);
                this.layerOrder = order;
                if (this.persistedState?.layers) this.persistedState.layers[layerId] = layer;
                this._reconcileLayerOrder();
                this._schedulePersist();
                throw error;
            }
            return await deleted();
        });
        try {
            return gone = await discarded;
        } finally {
            if (!gone && running && layerId !== this.activeLayer) {
                if (overlaid) this.overlayLayers.add(layerId);
                await this.loadLayerRuntime(layerId);
            }
        }
    }

    /**
     * Load a space into a specific layer.
     * @param {string} id - The Space ID to load
     * @param {number} layer - The layer index (default 0)
     */
    async load(id, layer = 0, { notifyLifecycle = true } = {}) {
        console.log(`Loading space: ${id} into layer ${layer}`);
        const definition = this.spaces.get(id);

        if (!definition) {
            console.error(`Space not found: ${id}`);
            return false;
        }

        // 1. Loading a definition replaces this layer incarnation. Pending
        // ingests from the previous contents must not finish into the new one.
        this._invalidatePendingLayer(layer, layer === this.activeLayer
            ? this.context
            : {
                type: 'personal',
                owner: this.layerInfo.get(layer)?.owner || null,
                targetLayer: layer
            });
        const isLayerActive = (layer === this.activeLayer);
        if (notifyLifecycle && isLayerActive) {
            await this._notifySpaceLeave(layer, this.context);
        }
        await this.unloadLayer(layer);

        // 2. Set up layer metadata if not already present
        if (!this.layerInfo.has(layer)) {
            const users = this.grid.modules.get('core.users');
            const currentUser = users?.api?.getCurrentUser?.();
            this.layerInfo.set(layer, {
                id: layer,
                name: definition.name || `Layer ${layer}`,
                owner: currentUser?.publicKey || null,
                spaceId: id,
                created: Date.now()
            });

            // Set up default permissions
            const permissions = this.grid.modules.get('core.permissions');
            if (permissions && currentUser?.publicKey) {
                permissions.api.setLayerPermissions(layer, {
                    mode: 'whitelist',
                    allowed: [currentUser.publicKey],
                    capabilities: {
                        canView: true,
                        canSpawn: true,
                        canModify: 'own',
                        canDelete: 'own'
                    },
                    users: {
                        [currentUser.publicKey]: 4 // OWNER level
                    }
                });
            }
        }
        const info = this.layerInfo.get(layer);
        if (info) info.spaceId = id;

        const components = this._cloneComponentRecords(definition.components, []);

        // Loading a definition into an inactive personal layer should update
        // its durable snapshot, not create a second hidden scene. The objects
        // are instantiated only when the user switches to that layer.
        if (layer >= 0 && !isLayerActive && !this._isBackgroundLayerEnabled(layer)) {
            if (!this.persistedState || typeof this.persistedState !== 'object') {
                this.persistedState = {
                    version: 1,
                    savedAt: Date.now(),
                    activeLayer: this.activeLayer,
                    layers: {}
                };
            }
            if (!this.persistedState.layers || typeof this.persistedState.layers !== 'object') {
                this.persistedState.layers = {};
            }
            const entities = (definition.entities || []).map((entityDef) => {
                const data = this._cloneJSON(entityDef.data || {});
                const entityId = typeof data.id === 'string' && data.id
                    ? data.id
                    : crypto.randomUUID();
                data.id = entityId;
                return { id: entityId, type: entityDef.type, data };
            });
            this.persistedState.layers[layer] = {
                spaceId: id,
                layerInfo: this._cloneJSON(info || null),
                components,
                entities
            };
            this.persistedState.savedAt = Date.now();
            this._markPersistedStateMutation();
            this.grid.modules.emit('space:components-changed', { layerId: layer, components: [] });
            this._schedulePersist();
            return true;
        }

        // 3. Initialize active/special layer runtime tracking.
        this.layers.set(layer, id);
        this.layerEntities.set(layer, new Set());
        this.layerComponents.set(layer, components);

        // 4. Spawn new entities
        const entitiesModule = this.grid.modules.get('core.entities');

        if (definition.entities && entitiesModule) {
            this._syncSuspendDepth++;
            try {
                for (const entityDef of definition.entities) {
                    // Spawn the entity
                    const entityData = this._cloneJSON(entityDef.data || {});
                    const entity = await entitiesModule.api.spawn(
                        entityDef.type,
                        entityData,
                        {
                            allowUnavailableType: true,
                            ...(entityData.id ? { requiredId: entityData.id } : {})
                        }
                    );

                    if (entity) {
                        // Track it
                        this.layerEntities.get(layer).add(entity.id);

                        // Set visibility based on active layer
                        this._setEntityLayerVisibility(entity, this._isLayerVisible(layer));
                        this._applyEntityLayerRenderOrder(entity, layer);
                    }
                }
            } finally {
                this._syncSuspendDepth--;
            }
        }

        // 5. Update state (if active layer, notify)
        if (isLayerActive) {
            this.grid.modules.emit('space:loaded', {
                id,
                layer,
                name: definition.name || id
            });
            this.grid.modules.emit('space:components-changed', {
                layerId: layer,
                components: this.getSpaceComponents(layer)
            });
        } else if (this._isBackgroundLayerEnabled(layer)) {
            this.grid.modules.emit('layer:runtime-loaded', { layerId: layer });
            this.grid.modules.emit('space:components-changed', {
                layerId: layer,
                components: this.getSpaceComponents(layer)
            });
        }

        if (layer >= 0) {
            this._schedulePersist();
        }

        if (notifyLifecycle && isLayerActive) {
            await this._notifySpaceEnter(layer, this.context);
        }

        return true;
    }

    async unloadLayer(layer, { clearPersisted = false } = {}) {
        if (clearPersisted) {
            this.backgroundLoadedLayers.delete(layer);
            this.overlayLayers.delete(layer);
            this._sessionBackgroundLayers.delete(layer);
        }
        if (clearPersisted) {
            this._invalidatePendingLayer(layer, layer === this.activeLayer
                ? this.context
                : {
                    type: 'personal',
                    owner: this.layerInfo.get(layer)?.owner || null,
                    targetLayer: layer
                });
        }
        // Clearing must drop the persisted snapshot even if the layer isn't
        // currently loaded, otherwise old content resurrects on next switch.
        if (clearPersisted && this.persistedState?.layers) {
            delete this.persistedState.layers[layer];
            delete this.persistedState.layers[String(layer)];
            if (layer >= 0) {
                this._schedulePersist();
            }
        }

        if (clearPersisted) {
            const info = this.layerInfo.get(layer);
            if (info) info.spaceId = null;
            this._markPersistedStateMutation();
        }

        if (clearPersisted) this.layerComponents.delete(layer);

        const entitiesModule = this.grid.modules.get('core.entities');
        const entityIds = this.layerEntities.get(layer) || new Set();

        if (this.layerEntities.has(layer)) {
            console.log(`Unloading layer ${layer}`);
        }
        if (entitiesModule && entityIds.size) {
            this._syncSuspendDepth++;
            try {
                for (const id of entityIds) {
                    entitiesModule.api.remove(id, {
                        reason: clearPersisted ? 'layer-cleared' : 'layer-unload'
                    });
                }
            } finally {
                this._syncSuspendDepth--;
            }
        }

        this.layerEntities.delete(layer);
        this.layerComponents.delete(layer);
        this.layers.delete(layer);
        if (layer < 0) {
            this.layerInfo.delete(layer);
            this.overlayLayers.delete(layer);
            this.overlayOrder = this.overlayOrder.filter((id) => id !== layer);
            this.remoteLayerRuntimes.delete(layer);
            this.remoteEntityIdMaps.delete(layer);
        }

        if (layer >= 0) {
            this._schedulePersist();
        }
        this.grid.modules.emit('space:components-changed', { layerId: layer, components: [] });
    }

    async loadLayerRuntime(layerId) {
        const id = Number(layerId);
        if (!Number.isSafeInteger(id) || id < 0 || !this.layerInfo.has(id)) return false;
        if (id === this.activeLayer) return true;
        this._sessionBackgroundLayers.add(id);
        if (this.layerEntities.has(id)) {
            this.backgroundLoadedLayers.add(id);
            this._schedulePersist();
            return true;
        }

        this.backgroundLoadedLayers.add(id);
        try {
            const raw = this._getPersistedLayerSnapshot(id);
            if (raw?.entities) {
                const snapshot = this._normalizeWorldSnapshot({
                    version: WORLD_SNAPSHOT_VERSION,
                    components: raw.components || [],
                    entities: raw.entities
                }, id);
                if (!snapshot) {
                    throw new Error(`Layer ${id} contains conflicting or unavailable objects`);
                }
                await this._loadSnapshotIntoLayer({
                    ...raw,
                    components: snapshot.components,
                    entities: snapshot.entities
                }, id, { isRemote: false });
            } else {
                await this.load('home', id, { notifyLifecycle: false });
            }
            this._setLayerVisibility(id, this._isLayerVisible(id));
            this._applyLayerRenderOrder(id);
            this.grid.modules.emit('layer:runtime-loaded', { layerId: id });
            this._schedulePersist();
            return true;
        } catch (error) {
            this.backgroundLoadedLayers.delete(id);
            this.overlayLayers.delete(id);
            this._sessionBackgroundLayers.delete(id);
            try { await this.unloadLayer(id); } catch { /* best-effort rollback */ }
            console.warn(`[Spaces] Could not load layer ${id} in the background:`, error);
            return false;
        }
    }

    async releaseLayerRuntime(layerId) {
        const id = Number(layerId);
        if (!Number.isSafeInteger(id) || id < 0 || id === this.activeLayer) return false;
        const wasRetained = this.backgroundLoadedLayers.delete(id);
        const wasOverlay = this.overlayLayers.delete(id);
        const wasSessionEnabled = this._sessionBackgroundLayers.delete(id);
        try {
            if (this.layerEntities.has(id)) {
                await this._releaseLayerRuntime(id, { notifyLifecycle: false });
            }
        } catch (error) {
            if (wasRetained) this.backgroundLoadedLayers.add(id);
            if (wasOverlay) this.overlayLayers.add(id);
            if (wasSessionEnabled) this._sessionBackgroundLayers.add(id);
            console.warn(`[Spaces] Could not unload background layer ${id}:`, error);
            return false;
        }
        if (wasRetained) {
            this.grid.modules.emit('layer:runtime-released', { layerId: id });
            if (wasOverlay) {
                this.grid.modules.emit('layer:overlay-changed', {
                    layerId: id,
                    overlay: false
                });
            }
            this._schedulePersist();
        }
        return wasRetained;
    }

    async setLayerRuntimeLoaded(layerId, loaded) {
        const id = Number(layerId);
        if (!Number.isSafeInteger(id) || id < 0 || !this.layerInfo.has(id)) return false;
        const retain = loaded === true;

        // The active runtime cannot be loaded or released again, but its future
        // deactivation policy can still be changed in place. Recording it here
        // makes "Keep Loaded" durable without forcing the user to leave the
        // layer first. An explicit choice also overrides safe-boot suppression
        // for this session, matching loadLayerRuntime() for inactive layers.
        if (id === this.activeLayer) {
            const wasSelected = this.backgroundLoadedLayers.has(id);
            const wasSessionEnabled = this._sessionBackgroundLayers.has(id);
            if (retain) {
                this.backgroundLoadedLayers.add(id);
                this._sessionBackgroundLayers.add(id);
            } else {
                this.backgroundLoadedLayers.delete(id);
                this._sessionBackgroundLayers.delete(id);
            }
            if (wasSelected !== retain || wasSessionEnabled !== retain) {
                this.grid.modules.emit('layer:runtime-retention-changed', {
                    layerId: id,
                    retained: retain
                });
                this._schedulePersist();
            }
            return true;
        }

        return retain
            ? this.loadLayerRuntime(id)
            : this.releaseLayerRuntime(id);
    }

    async setLayerOverlay(layerId, enabled) {
        const id = Number(layerId);
        if (!Number.isSafeInteger(id)
            || id < 0
            || !this.layerInfo.has(id)
            || id === this.activeLayer
            || (enabled === true && this.context?.type === 'plaza')) return false;

        if (enabled) {
            if (!await this.loadLayerRuntime(id)) return false;
            this.overlayLayers.add(id);
            if (!this.overlayOrder.includes(id)) this.overlayOrder.push(id);
            this._setLayerVisibility(id, true);
        } else {
            if (!this.overlayLayers.delete(id)) return true;
            this.overlayOrder = this.overlayOrder.filter((candidate) => candidate !== id);
            this._setLayerVisibility(id, false);
        }
        this._applyAllLayerRenderOrder();
        this.grid.modules.emit('layer:overlay-changed', {
            layerId: id,
            overlay: enabled === true
        });
        // Visible-scoped renderer runtimes tear down synchronously in response
        // to the event above. Some restore the mesh visibility they captured
        // while the layer was shown, so reassert the layer-owned visibility
        // after every listener has reconciled.
        this._reassertHiddenLayerVisibility();
        this._schedulePersist();
        return true;
    }

    async setNetworkLayerOverlay(ownerPublicKey, layerId, enabled) {
        const remoteLayerId = Number(layerId);
        if (typeof ownerPublicKey !== 'string' || !ownerPublicKey
            || !Number.isSafeInteger(remoteLayerId)
            || remoteLayerId < 0
            || (enabled === true && this.context?.type === 'plaza')) return false;

        const existingRuntime = this._findRemoteLayerRuntime(
            ownerPublicKey,
            remoteLayerId
        );
        if (enabled !== true) {
            if (existingRuntime === null) return true;
            if (existingRuntime === this.activeLayer) return false;
            const wasOverlay = this.overlayLayers.delete(existingRuntime);
            this.overlayOrder = this.overlayOrder.filter((id) => id !== existingRuntime);
            await this._queueRemoteLayerWork(
                () => this.unloadLayer(existingRuntime)
            );
            this._applyAllLayerRenderOrder();
            if (wasOverlay) {
                this.grid.modules.emit('layer:overlay-changed', {
                    layerId: existingRuntime,
                    ownerPublicKey,
                    remoteLayerId,
                    overlay: false
                });
            }
            this._reassertHiddenLayerVisibility();
            return true;
        }

        if (existingRuntime !== null) {
            if (existingRuntime === this.activeLayer) return false;
            this.overlayLayers.add(existingRuntime);
            if (!this.overlayOrder.includes(existingRuntime)) {
                this.overlayOrder.push(existingRuntime);
            }
            this._setLayerVisibility(existingRuntime, true);
            this._applyAllLayerRenderOrder();
            this.grid.modules.emit('layer:overlay-changed', {
                layerId: existingRuntime,
                ownerPublicKey,
                remoteLayerId,
                overlay: true
            });
            return true;
        }

        return await this._enterRemoteLayer(ownerPublicKey, remoteLayerId, {
            asOverlay: true
        });
    }

    async activateLayerComposition(runtimeLayerId) {
        const targetLayer = Number(runtimeLayerId);
        if (!Number.isSafeInteger(targetLayer)
            || targetLayer === this.activeLayer
            || !this.overlayLayers.has(targetLayer)
            || !this.layerEntities.has(targetLayer)) return false;

        const targetContext = this.getLayerContext(targetLayer);
        if (!targetContext || targetContext.type === 'plaza') return false;
        if (targetContext.type === 'visiting'
            && !await this._reviewRequiredModulesForEntry(this.layerComponents.get(targetLayer), { owner: targetContext.owner, layerId: targetContext.targetLayer })) return false;

        let entered = false;
        try {
            const previousLayer = this.activeLayer;
            const previousContext = { ...this.context };
            const targetIndex = this._reconcileOverlayOrder().indexOf(targetLayer);
            await this._notifySpaceLeave(previousLayer, previousContext);

            // Switching the primary layer is a role swap. The old primary remains
            // visible at the promoted layer's former place in the stack.
            if (previousLayer >= 0) {
                this.backgroundLoadedLayers.add(previousLayer);
                this._sessionBackgroundLayers.add(previousLayer);
                this._stagePersistedLayerSnapshot(previousLayer);
            }
            const keepPrevious = previousLayer !== PLAZA_LAYER
                && this.layerEntities.has(previousLayer);
            if (keepPrevious) this.overlayLayers.add(previousLayer);

            this.overlayLayers.delete(targetLayer);
            this.overlayOrder = this.overlayOrder.filter((id) =>
                id !== targetLayer && id !== previousLayer);
            if (keepPrevious) {
                const insertionIndex = targetIndex < 0
                    ? this.overlayOrder.length
                    : Math.min(targetIndex, this.overlayOrder.length);
                this.overlayOrder.splice(insertionIndex, 0, previousLayer);
            }

            this.activeLayer = targetLayer;
            this.context = targetContext;
            if (targetContext.type === 'visiting') {
                this.remoteEntityIdMap = this._remoteIdMapForRuntime(targetLayer);
            }

            if (previousLayer === PLAZA_LAYER) {
                await this.unloadLayer(PLAZA_LAYER);
            }
            this._refreshAllLayerVisibility();
            this._refreshPendingEntityVisibility();
            this._applyAllLayerRenderOrder();
            this.grid.modules.emit('context:changed', this.context);
            this.grid.modules.emit('layer:changed', {
                from: previousLayer,
                to: targetLayer,
                spaceId: this.layers.get(targetLayer)
            });
            this.grid.modules.emit('layer:overlay-changed', {
                layerId: targetLayer,
                overlay: false,
                promoted: true
            });
            if (keepPrevious) {
                this.grid.modules.emit('layer:overlay-changed', {
                    layerId: previousLayer,
                    overlay: true,
                    demoted: true
                });
            }
            this._reassertHiddenLayerVisibility();
            await this._notifySpaceEnter(targetLayer, this.context);
            this._schedulePersist();
            entered = true;
            return true;
        } finally {
            await this.grid.modules.finalizeSpaceModuleJoin?.({ owner: targetContext.owner, layerId: targetContext.targetLayer }, entered);
        }
    }

    async restoreBackgroundLayers({ enabled = true } = {}) {
        this._backgroundRuntimeSuppressed = !enabled;
        this._sessionBackgroundLayers.clear();
        if (!enabled) return [];
        const restored = [];
        const order = this._reconcileLayerOrder();
        const candidates = [...this.backgroundLoadedLayers]
            .filter((id) => id >= 0 && id !== this.activeLayer && this.layerInfo.has(id))
            .sort((a, b) => order.indexOf(a) - order.indexOf(b));
        for (const layerId of candidates) {
            if (await this.loadLayerRuntime(layerId)) restored.push(layerId);
        }
        this._refreshAllLayerVisibility();
        return restored;
    }

    async _deactivatePersonalLayer(layerId, { notifyLifecycle = true } = {}) {
        if (notifyLifecycle) await this._notifySpaceLeave(layerId, this.context);
        if (this._isBackgroundLayerEnabled(layerId)) {
            this._setLayerVisibility(layerId, this.overlayLayers.has(layerId));
            this._stagePersistedLayerSnapshot(layerId);
            this._schedulePersist();
            this.grid.modules.emit('layer:runtime-backgrounded', { layerId });
            return true;
        }
        return this._releaseLayerRuntime(layerId, { notifyLifecycle: false });
    }

    async switchLayer(layerId) {
        if (this.activeLayer === layerId) return;
        if (this.overlayLayers.has(Number(layerId))) {
            return await this.activateLayerComposition(Number(layerId));
        }

        console.log(`Switching to layer ${layerId}`);
        const previousLayer = this.activeLayer;
        const wasOverlay = this.overlayLayers.delete(layerId);

        if (previousLayer >= 0) {
            await this._deactivatePersonalLayer(previousLayer);
        } else {
            await this._notifySpaceLeave(previousLayer, this.context);
            this._setLayerVisibility(previousLayer, false);
        }
        this.activeLayer = layerId;

        if (this.layerEntities.has(layerId)) {
            this._setLayerVisibility(layerId, true);
        } else {
            // First time on this layer this session — restore persisted content.
            const snapshot = this._getPersistedLayerSnapshot(layerId);
            if (snapshot && Array.isArray(snapshot.entities)) {
                await this._loadSnapshotIntoLayer(snapshot, layerId, { isRemote: false });
            }
        }

        // Personal layer switches change where presence/visitors should find us.
        if (layerId >= 0) {
            const users = this.grid.modules.get('core.users');
            this.context = {
                type: 'personal',
                owner: users?.api?.getCurrentUser?.()?.publicKey || null,
                targetLayer: layerId
            };
            this._refreshPendingEntityVisibility();
            this.grid.modules.emit('context:changed', this.context);
        }

        this.grid.modules.emit('layer:changed', {
            from: previousLayer,
            to: this.activeLayer,
            spaceId: this.layers.get(this.activeLayer)
        });
        if (wasOverlay) {
            this.grid.modules.emit('layer:overlay-changed', {
                layerId,
                overlay: false
            });
        }
        // Context/layer listeners can destroy presentation runtimes whose
        // cleanup restores root mesh state. Layer visibility remains the final
        // authority after those synchronous listeners finish.
        this._reassertHiddenLayerVisibility();

        await this._notifySpaceEnter(layerId, this.context);

        if (layerId >= 0) {
            this._schedulePersist();
        }
    }

    _setLayerVisibility(layerId, visible) {
        const entitiesModule = this.grid.modules.get('core.entities');
        if (!entitiesModule) return;

        const entityIds = this.layerEntities.get(layerId) || [];
        for (const id of entityIds) {
            const entity = entitiesModule.api.get(id);
            this._setEntityLayerVisibility(entity, visible);
            if (visible) this._applyEntityLayerRenderOrder(entity, layerId);
        }
        for (const [id, pending] of this.pendingLocalEntities) {
            if (pending.layerId !== layerId) continue;
            const entity = entitiesModule.api.get(id);
            this._setEntityLayerVisibility(
                entity,
                visible && this._pendingContextIsVisible(pending)
            );
        }
    }

    // Get current context
    getContext() {
        return { ...this.context };
    }

    _spaceLifecycleDescriptor(layer = this.activeLayer, context = this.context) {
        const info = this.layerInfo.get(layer) || null;
        return {
            id: this.layers.get(layer) ?? info?.spaceId ?? null,
            layer,
            name: info?.name || null,
            owner: info?.owner ?? context?.owner ?? null,
            context: { ...(context || {}) }
        };
    }

    async _notifySpaceLeave(layer = this.activeLayer, context = this.context) {
        await this.grid.engine?.modules?.notifySpaceLeave?.(
            this._spaceLifecycleDescriptor(layer, context)
        );
    }

    async _notifySpaceEnter(layer = this.activeLayer, context = this.context) {
        await this.grid.engine?.modules?.notifySpaceEnter?.(
            this._spaceLifecycleDescriptor(layer, context)
        );
    }

    // Load the Plaza (public space)
    async loadPlaza() {
        console.log('[Spaces] Loading Plaza...');

        const previousActiveLayer = this.activeLayer;
        if (this.activeLayer === VISITING_LAYER) {
            await this._notifySpaceLeave(previousActiveLayer, this.context);
            await this.unloadLayer(VISITING_LAYER);
        } else if (this.activeLayer >= 0) {
            await this._deactivatePersonalLayer(this.activeLayer);
        } else {
            await this._notifySpaceLeave(previousActiveLayer, this.context);
            if (this.activeLayer !== PLAZA_LAYER) {
                await this.unloadLayer(this.activeLayer);
            }
        }

        // Set activeLayer BEFORE loading so entities are spawned visible
        this.activeLayer = PLAZA_LAYER;

        // Load plaza into the special plaza layer
        await this.load('plaza', PLAZA_LAYER, { notifyLifecycle: false });

        // Overlay the replicated community state (persisted locally), then
        // ask connected peers for anything we missed while away/offline.
        await this._applyPlazaStateLive();
        this._requestPlazaSync();

        // Update context
        this.context = {
            type: 'plaza',
            owner: null,
            targetLayer: PLAZA_LAYER
        };
        this._refreshAllLayerVisibility();
        this._refreshPendingEntityVisibility();

        this.grid.modules.emit('context:changed', this.context);
        this._reassertHiddenLayerVisibility();
        await this._notifySpaceEnter(PLAZA_LAYER, this.context);
        if (previousActiveLayer >= 0) this._schedulePersist();
        return true;
    }

    // Return to Plaza from anywhere
    async returnToPlaza() {
        return await this.loadPlaza();
    }

    // Enter another user's layer. If that layer is already part of the visible
    // composition, promoting it preserves the other layers instead of
    // needlessly fetching and rebuilding the same remote snapshot.
    async enterUserLayer(publicKey, layerId = 0) {
        const existingRuntime = this._findRemoteLayerRuntime(publicKey, layerId);
        if (existingRuntime !== null
            && existingRuntime !== this.activeLayer
            && this.overlayLayers.has(existingRuntime)) {
            return await this.activateLayerComposition(existingRuntime);
        }
        return await this._enterRemoteLayer(publicKey, layerId, {
            runtimeLayerId: existingRuntime
        });
    }

    _avatarRolesForLayer(layerId) {
        const enabled = this.getSpaceComponents(layerId).some((component) =>
            component?.type === 'space-users' && component.enabled !== false
            && component.properties?.forceIdentityDiscs === true
            && (component.properties.exemptIdentityDiscAdmins === true
                || component.properties.exemptIdentityDiscEditors === true));
        if (!enabled) return null;
        const permissions = this.grid.modules.get('core.permissions')?.api?.getLayerPermissions?.(layerId);
        return normalizeAvatarRoleLevels(permissions?.users || {});
    }

    // Display policy only: remote role hints cannot authorize mutations.
    getAvatarPermissionLevel(publicKey, runtimeLayerId = this.activeLayer) {
        const context = this.getLayerContext(runtimeLayerId);
        if (!context || !publicKey) return null;
        if (publicKey === context.owner) return 4;
        const permissions = this.grid.modules.get('core.permissions')?.api;
        if (context.type === 'personal') {
            const grants = permissions?.getLayerPermissions?.(runtimeLayerId)?.users;
            return grants && Object.hasOwn(grants, publicKey) ? grants[publicKey] : 0;
        }
        if (context.type !== 'visiting') return 0;
        const localKey = this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey;
        if (publicKey === localKey) {
            return permissions?.getLevel?.(publicKey, context.targetLayer, { ownerPublicKey: context.owner }) ?? 0;
        }
        const remote = this.remoteLayerRuntimes.get(runtimeLayerId);
        const catalog = this.networkLayerCatalogs.get(context.owner)?.layers?.find((layer) =>
            layer.id === context.targetLayer);
        const roles = (catalog?.avatarRoleUpdatedAt || 0) >= (remote?.avatarRoleUpdatedAt || 0)
            ? catalog?.avatarRoles ?? remote?.avatarRoles
            : remote?.avatarRoles;
        return roles && Object.hasOwn(roles, publicKey) ? roles[publicKey] : 0;
    }

    async _reviewRequiredModulesForEntry(components = [], space = null) {
        if (!Array.isArray(components) || !components.some((component) => component?.type === 'space-required-module'
            && component.enabled !== false && component.properties?.kickOnDecline === true)) return true;
        if (this._requiredModuleReview) return false;
        const controller = new AbortController();
        this._requiredModuleReview = controller;
        const sourceLayer = this.activeLayer;
        const sourceContext = JSON.stringify(this.context);
        const isCurrent = () => !controller.signal.aborted
            && this._acceptingWorldSaveOperations
            && this.activeLayer === sourceLayer && JSON.stringify(this.context) === sourceContext;
        try {
            const review = this.grid.modules.get('core.components')?.api?.reviewSpaceRequirements;
            if (!review || await review(components, { signal: controller.signal, isCurrent, space }) !== true || !isCurrent()) {
                await this.grid.modules.finalizeSpaceModuleJoin?.(space, false);
                this.grid.modules.get('core.ui')?.api?.showNotification?.('Join cancelled: required modules were not accepted. You can try joining again to review and accept them.', 6000);
                return false;
            }
            return isCurrent();
        } catch (error) {
            await this.grid.modules.finalizeSpaceModuleJoin?.(space, false);
            throw error;
        } finally {
            this._requiredModuleReview = null;
        }
    }

    async _enterRemoteLayer(publicKey, layerId = 0, {
        asOverlay = false,
        runtimeLayerId = null
    } = {}) {
        console.log(`[Spaces] Attempting to ${asOverlay ? 'overlay' : 'enter'} `
            + `${publicKey.slice(0, 8)}...'s layer ${layerId}`);

        if (this._pendingLayerEntry) {
            console.warn('[Spaces] A layer sync is already in progress');
            return false;
        }

        // Local permission state may be stale after reconnect; server-side owner check is authoritative.
        const permissions = this.grid.modules.get('core.permissions');
        if (permissions?.api?.canVisitLayer
            && !permissions.api.canVisitLayer(publicKey, layerId)) {
            console.log('[Spaces] Local permission cache does not currently allow this layer, requesting authoritative check...');
        }

        const network = this.grid.modules.get('core.network');
        if (!network?.api?.sendToPublicKey && !network?.api?.sendSignedToPublicKey) {
            console.warn('[Spaces] Network module not available for remote layer sync');
            const ui = this.grid.modules.get('core.ui');
            ui?.api?.showNotification?.('Layer sync is unavailable right now', 2500);
            return false;
        }

        const requestId = crypto.randomUUID();
        const entry = {
            requestId,
            ownerPublicKey: publicKey,
            layerId,
            buffer: []
        };
        let resolveEntryCompletion;
        entry.completion = new Promise((resolve) => { resolveEntryCompletion = resolve; });
        const finishEntry = () => {
            if (entry.finished) return;
            entry.finished = true;
            if (this._pendingLayerEntry === entry) this._pendingLayerEntry = null;
            resolveEntryCompletion();
        };
        this._pendingLayerEntry = entry;
        const requestPayload = {
            requestId,
            ownerPublicKey: publicKey,
            layerId
        };
        // Register the waiter before sending. A colocated peer can answer within
        // the same turn, especially in tests or over a loopback server.
        const responsePromise = this._waitForLayerResponse(requestId, publicKey);
        let sent;
        try {
            sent = network.api.sendSignedToPublicKey
                ? await network.api.sendSignedToPublicKey(
                    publicKey,
                    'space-layer-request',
                    requestPayload
                )
                : network.api.sendToPublicKey(publicKey, {
                    type: 'space-layer-request',
                    ...requestPayload
                });
        } catch (error) {
            this._cancelLayerResponse(requestId);
            finishEntry();
            console.error('[Spaces] Failed to send layer request:', error);
            const ui = this.grid.modules.get('core.ui');
            ui?.api?.showNotification?.('Layer request could not be sent', 2500);
            return false;
        }

        if (!sent) {
            this._cancelLayerResponse(requestId);
            finishEntry();
            const ui = this.grid.modules.get('core.ui');
            ui?.api?.showNotification?.('User is not reachable', 2500);
            return false;
        }

        let response;
        try {
            response = await responsePromise;
        } catch (e) {
            finishEntry();
            const ui = this.grid.modules.get('core.ui');
            ui?.api?.showNotification?.('Layer request timed out', 3000);
            return false;
        }

        if (!response || response.denied) {
            finishEntry();
            permissions?.api?.clearRemoteAccess?.(publicKey, layerId);
            const ui = this.grid.modules.get('core.ui');
            ui?.api?.showNotification?.('Access denied to this layer', 3000);
            return false;
        }

        let entered = false;
        try {
            if (!asOverlay && !await this._reviewRequiredModulesForEntry(response.snapshot?.components, { owner: publicKey, layerId })) {
                // A declined join must not be retried by a queued resync.
                entry.needsResync = false;
                return false;
            }
            const joined = await this._queueRemoteLayerWork(() => this._queueWorldRestore(async () => {
                if (!this._acceptingWorldSaveOperations) return false;
                if (!Number.isSafeInteger(response.worldRevision) || response.worldRevision < 0) {
                    console.warn('[Spaces] Ignoring layer snapshot with an invalid revision');
                    return false;
                }

                const targetRuntimeLayer = Number.isSafeInteger(runtimeLayerId)
                    ? runtimeLayerId
                    : this._findRemoteLayerRuntime(publicKey, layerId)
                        ?? this._allocateRemoteRuntimeId();
                const targetWasLoaded = this.remoteLayerRuntimes.has(targetRuntimeLayer)
                    || this.layerEntities.has(targetRuntimeLayer);
                const targetIdMap = this._remoteIdMapForRuntime(targetRuntimeLayer);
                const remapped = this._remapRemoteSnapshot(
                    response.snapshot || { entities: [] },
                    {
                        lenient: true,
                        runtimeLayerId: targetRuntimeLayer,
                        idMap: targetIdMap
                    }
                );
                if (!remapped) {
                    if (!targetWasLoaded) {
                        this.remoteEntityIdMaps.delete(targetRuntimeLayer);
                    }
                    console.warn('[Spaces] Ignoring malformed remote layer snapshot');
                    return false;
                }
                const remapSkipped = this._lastRemapSkipped;
                // Visiting: keep what can be shown rather than refusing the
                // whole layer over one object this client has no module for.
                const normalized = this._normalizeWorldSnapshot({
                    version: WORLD_SNAPSHOT_VERSION,
                    components: remapped.snapshot.components,
                    entities: remapped.snapshot.entities
                }, targetRuntimeLayer, { lenient: true });
                if (!normalized) {
                    if (!targetWasLoaded) {
                        this.remoteEntityIdMaps.delete(targetRuntimeLayer);
                    }
                    console.warn('[Spaces] Ignoring incompatible remote layer snapshot');
                    return false;
                }
                const skippedEntities = remapSkipped + this._lastSnapshotSkipped;

                // Hide the current context only after the signed snapshot has
                // passed all non-destructive validation.
                const previousActiveLayer = this.activeLayer;
                const previousContext = { ...this.context };
                if (!asOverlay) {
                    await this._notifySpaceLeave(previousActiveLayer, previousContext);
                    if (previousActiveLayer >= 0) {
                        this._stagePersistedLayerSnapshot(previousActiveLayer);
                        await this._persistState();
                    }
                    this._setLayerVisibility(previousActiveLayer, false);
                    this.activeLayer = targetRuntimeLayer;
                }
                const replaced = await this._replaceLayerTransaction(
                    normalized,
                    targetRuntimeLayer,
                    {
                        persist: false,
                        reason: 'remote-layer-sync',
                        // A normal re-entry/resync is not a destructive user
                        // replacement. Keep locally prepared visitor additions so
                        // they can retry after the fresh owner snapshot lands.
                        invalidatePending: false
                    }
                );
                if (!replaced) {
                    if (!asOverlay) {
                        this.activeLayer = previousActiveLayer;
                        this.context = previousContext;
                        this._setLayerVisibility(previousActiveLayer, true);
                        this._refreshPendingEntityVisibility();
                        await this._notifySpaceEnter(previousActiveLayer, previousContext);
                    }
                    if (!targetWasLoaded) {
                        await this.unloadLayer(targetRuntimeLayer);
                    }
                    return false;
                }

                if (!asOverlay && previousActiveLayer !== targetRuntimeLayer) {
                    if (previousActiveLayer >= 0) {
                        // Keep the personal runtime authoritative until the
                        // remote snapshot has been constructed successfully.
                        // A large ingest can finish while that construction is
                        // awaiting async entity work, so take the same stable
                        // flush/release path used by personal layer switches.
                        try {
                            await this._deactivatePersonalLayer(previousActiveLayer, {
                                notifyLifecycle: false
                            });
                        } catch (error) {
                            // The remote runtime is not committed until the
                            // previous personal layer is durably released. A
                            // live-phase write failure leaves that runtime in
                            // memory; a later queued-write failure leaves its
                            // complete staged snapshot. Roll back either form.
                            try {
                                await this.unloadLayer(targetRuntimeLayer);
                            } catch (rollbackError) {
                                console.error('[Spaces] Failed to discard remote entry after release error:', rollbackError);
                            }
                            this.activeLayer = previousActiveLayer;
                            this.context = previousContext;
                            if (this.layerEntities.has(previousActiveLayer)) {
                                this._setLayerVisibility(previousActiveLayer, true);
                            } else {
                                const previousSnapshot = this._getPersistedLayerSnapshot(previousActiveLayer);
                                if (previousSnapshot) {
                                    try {
                                        await this._loadSnapshotIntoLayer(
                                            previousSnapshot,
                                            previousActiveLayer,
                                            { isRemote: false }
                                        );
                                    } catch (rollbackError) {
                                        console.error('[Spaces] Failed to restore personal layer after release error:', rollbackError);
                                    }
                                }
                            }
                            this._refreshPendingEntityVisibility();
                            await this._notifySpaceEnter(previousActiveLayer, previousContext);
                            throw error;
                        }
                    } else {
                        await this.unloadLayer(previousActiveLayer);
                    }
                }

                const spaceId = remapped.snapshot.spaceId || null;
                const catalogLayer = this.listNetworkLayers().find((candidate) =>
                    candidate.ownerPublicKey === publicKey
                    && candidate.id === Number(layerId));
                const accessLevel = Number.isInteger(response.accessLevel)
                    && response.accessLevel >= 1
                    && response.accessLevel <= 3
                    ? response.accessLevel
                    : catalogLayer?.accessLevel ?? 1;
                const remoteDescriptor = {
                    runtimeLayerId: targetRuntimeLayer,
                    ownerPublicKey: publicKey,
                    ownerName: catalogLayer?.ownerName || null,
                    layerId: Number(layerId),
                    name: catalogLayer?.name || `Remote Layer ${layerId}`,
                    accessLevel,
                    avatarRoles: normalizeAvatarRoleLevels(response.avatarRoles),
                    avatarRoleUpdatedAt: response.timestamp || 0
                };
                this.remoteLayerRuntimes.set(targetRuntimeLayer, remoteDescriptor);
                this.remoteEntityIdMaps.set(targetRuntimeLayer, remapped.idMap);
                this.layers.set(targetRuntimeLayer, spaceId);
                this.layerInfo.set(targetRuntimeLayer, {
                    id: targetRuntimeLayer,
                    name: remoteDescriptor.name,
                    owner: publicKey,
                    ownerName: remoteDescriptor.ownerName,
                    remoteLayerId: Number(layerId),
                    accessLevel,
                    spaceId,
                    created: Date.now()
                });
                if (asOverlay) {
                    this.overlayLayers.add(targetRuntimeLayer);
                    if (!this.overlayOrder.includes(targetRuntimeLayer)) {
                        this.overlayOrder.push(targetRuntimeLayer);
                    }
                } else {
                    this.overlayLayers.delete(targetRuntimeLayer);
                    this.overlayOrder = this.overlayOrder.filter(
                        (candidate) => candidate !== targetRuntimeLayer
                    );
                    this.remoteEntityIdMap = remapped.idMap;
                    this.context = {
                        type: 'visiting',
                        owner: publicKey,
                        targetLayer: Number(layerId)
                    };
                }
                this._refreshAllLayerVisibility();
                // The owner's signed response is the authority for visibility-
                // based access (public/friends) that has no durable grant.
                permissions?.api?.recordRemoteAccess?.(publicKey, layerId, accessLevel);
                this._refreshPendingEntityVisibility();
                // A fresh, request-bound owner signature makes this snapshot
                // the authoritative baseline, even if local revision storage
                // was stale or corrupt.
                this._setWorldRevision(publicKey, layerId, response.worldRevision);

                // Messages received after the owner captured the response may
                // arrive while asynchronous entity construction is still in
                // progress. Apply them in wire order before ending entry mode.
                while (entry.buffer.length) {
                    const buffered = entry.buffer.shift();
                    if (buffered.kind === 'replacement') {
                        await this._applyWorldSnapshotReplacedNow(buffered.message);
                    } else {
                        await this._applySignedLayerEntityNow(buffered.message);
                    }
                }

                this._reassertHiddenLayerVisibility();
                if (asOverlay) {
                    this._applyAllLayerRenderOrder();
                    this.grid.modules.emit('layer:overlay-changed', {
                        layerId: targetRuntimeLayer,
                        ownerPublicKey: publicKey,
                        remoteLayerId: Number(layerId),
                        overlay: true
                    });
                } else {
                    this.grid.modules.emit('context:changed', this.context);
                    await this._notifySpaceEnter(targetRuntimeLayer, this.context);
                    this.grid.modules.emit('layer:visiting', {
                        owner: publicKey,
                        layerId
                    });
                }

                // Report degraded content only after the layer transaction and
                // lifecycle transition have both committed. A failed join must
                // never leave behind a success-looking module warning.
                const unavailableEntities = [...(this.layerEntities.get(targetRuntimeLayer) || [])]
                    .reduce((count, id) => count + (
                        this.grid.modules.get('core.entities')?.api?.get?.(id)
                            ?.isUnavailableType === true ? 1 : 0
                    ), 0);
                if (unavailableEntities || skippedEntities) {
                    const details = [];
                    if (unavailableEntities) {
                        details.push(
                            `${unavailableEntities} unavailable object`
                            + `${unavailableEntities === 1 ? '' : 's'} shown as `
                            + `${unavailableEntities === 1 ? 'a safe placeholder' : 'safe placeholders'}`
                        );
                    }
                    if (skippedEntities) {
                        details.push(
                            `${skippedEntities} invalid object`
                            + `${skippedEntities === 1 ? '' : 's'} ignored`
                        );
                    }
                    this.grid.modules.get('core.ui')?.api?.showNotification?.(
                        `Layer loaded — ${details.join('; ')}`,
                        5000
                    );
                }

                return true;
            }));
            entered = joined === true;
            return joined;
        } finally {
            try {
                await this.grid.modules.finalizeSpaceModuleJoin?.({ owner: publicKey, layerId }, entered);
            } finally {
                const needsResync = entry.needsResync;
                finishEntry();
                // Start the mandatory follow-up before completion waiters resume,
                // so Save cannot slip between a stale baseline and its resync.
                if (needsResync) {
                    this._resyncRemoteLayer(publicKey, Number(layerId));
                }
            }
        }
    }

    // Load personal layer (Layer 0 by default)
    async loadPersonalLayer(layerId = 0) {
        console.log(`[Spaces] Loading personal layer ${layerId}...`);

        const previousActiveLayer = this.activeLayer;
        if (this.overlayLayers.has(Number(layerId))) {
            return await this.activateLayerComposition(Number(layerId));
        }
        const wasOverlay = this.overlayLayers.delete(layerId);
        if (previousActiveLayer === layerId && this.layerEntities.has(layerId)) {
            this._setLayerVisibility(layerId, true);
            return true;
        }
        if (previousActiveLayer !== layerId) {
            if (previousActiveLayer >= 0) {
                await this._deactivatePersonalLayer(previousActiveLayer);
            } else {
                await this._notifySpaceLeave(previousActiveLayer, this.context);
                await this.unloadLayer(previousActiveLayer);
            }
        }

        // Set activeLayer BEFORE loading so entities are spawned visible
        this.activeLayer = layerId;

        const snapshot = this._getPersistedLayerSnapshot(layerId);
        if (snapshot && Array.isArray(snapshot.entities)) {
            await this._loadSnapshotIntoLayer(snapshot, layerId, { isRemote: false });
            this.grid.modules.emit('space:loaded', {
                id: snapshot.spaceId || 'saved-layer',
                layer: layerId,
                name: snapshot.layerInfo?.name || `Layer ${layerId}`
            });
        } else {
            // Load default home space into the layer
            await this.load('home', layerId, { notifyLifecycle: false });
        }

        // Update context
        const users = this.grid.modules.get('core.users');
        const currentUser = users?.api?.getCurrentUser?.();

        this.context = {
            type: 'personal',
            owner: currentUser?.publicKey || null,
            targetLayer: layerId
        };
        this._refreshAllLayerVisibility();
        this._refreshPendingEntityVisibility();

        this.grid.modules.emit('context:changed', this.context);
        if (wasOverlay) {
            this.grid.modules.emit('layer:overlay-changed', {
                layerId,
                overlay: false
            });
        }
        this._reassertHiddenLayerVisibility();
        await this._notifySpaceEnter(layerId, this.context);
        this._markPersistedStateMutation();
        this._schedulePersist();
        return true;
    }

    _setupEntityTracking() {
        if (!this.grid.modules?.on) return;

        this.grid.modules.on('entity:spawned', this._onEntitySpawned);
        this.grid.modules.on('entity:removed', this._onEntityRemoved);
    }

    _onEntitySpawned({ entity }) {
        if (!entity || !this._shouldTrackEntity(entity)) return;

        // Bulk operations (layer loads, remote deltas) track entities themselves.
        if (this._syncSuspendDepth > 0) return;

        // Already tracked in some layer.
        for (const ids of this.layerEntities.values()) {
            if (ids.has(entity.id)) {
                return;
            }
        }

        const targetLayer = this.activeLayer;
        if (!this.layerEntities.has(targetLayer)) {
            this.layerEntities.set(targetLayer, new Set());
        }

        this.layerEntities.get(targetLayer).add(entity.id);

        this.grid.modules.emit('entity:changed', {
            id: entity.id,
            entity,
            reason: 'layer-membership'
        });

        if (targetLayer >= 0) {
            this._schedulePersist();
        }

        if (this.context.type === 'visiting') {
            this._sendEntityRequest('spawn', { entity: this._serializeEntity(entity) });
        } else {
            this._broadcastEntityDelta('spawn', { entity: this._serializeEntity(entity) });
        }
    }

    _onEntityRemoved({ id }) {
        if (!id) return;
        this.transformPreview.clear(id);

        this.pendingLocalEntities.delete(id);

        let removedFromActiveLayer = false;
        let changed = false;
        for (const [layerId, ids] of this.layerEntities.entries()) {
            if (ids.delete(id)) {
                changed = true;
                if (layerId === this.activeLayer) {
                    removedFromActiveLayer = true;
                }
                if (layerId >= 0) {
                    this._schedulePersist();
                }
            }
        }

        if (changed) {
            this._schedulePersist();
        }

        if (removedFromActiveLayer && this._syncSuspendDepth === 0) {
            if (this.context.type === 'visiting') {
                this._sendEntityRequest('remove', { entityId: id });
            } else {
                this._broadcastEntityDelta('remove', { entityId: id });
            }
        }
    }

    // Called after an entity's transform was changed locally (e.g. move tool)
    // so the change is persisted and synced.
    _entityPropertyPatch(entity, { includeComponents = true, propertyOverrides = null } = {}) {
        const patch = {};
        if (includeComponents && Array.isArray(entity?.data?.components)) {
            patch.components = this._cloneComponentRecords(entity.data.components, []);
        }
        if (Object.prototype.hasOwnProperty.call(entity?.data || {}, 'animate')) {
            patch.animate = entity.data.animate === true;
        }
        for (const flag of ['rotate', 'rotateX', 'rotateZ']) {
            if (Object.prototype.hasOwnProperty.call(entity?.data || {}, flag)) {
                patch[flag] = entity.data[flag] === true;
            }
        }
        if (Object.prototype.hasOwnProperty.call(entity?.data || {}, 'rotationSpeed')) {
            patch.rotationSpeed = normalizeObjectRotationSpeed(entity.data.rotationSpeed);
        }
        if (Object.prototype.hasOwnProperty.call(entity?.data || {}, PRESENTATION_EPOCH_FIELD)) {
            const epoch = normalizePresentationEpoch(entity.data[PRESENTATION_EPOCH_FIELD]);
            if (epoch !== null) patch[PRESENTATION_EPOCH_FIELD] = epoch;
        }
        if (entity?.data?.flatlandPresentation === 'ground') patch.flatlandPresentation = 'ground';
        if (entity?.data?.flatlandOrder === 1 || entity?.data?.flatlandOrder === -1) {
            patch.flatlandOrder = entity.data.flatlandOrder;
        }
        if (Object.prototype.hasOwnProperty.call(entity?.data || {}, 'movementLocked')) {
            patch.movementLocked = entity.data.movementLocked === true;
        }
        if (Object.prototype.hasOwnProperty.call(entity?.data || {}, 'mutationAccess')) {
            patch.mutationAccess = normalizeObjectMutationAccess(entity.data.mutationAccess);
        }
        if (Object.prototype.hasOwnProperty.call(entity?.data || {}, 'displayLabel')) {
            patch.displayLabel = typeof entity.data.displayLabel === 'string'
                ? entity.data.displayLabel.trim().slice(0, 128)
                : '';
        }
        if (Object.prototype.hasOwnProperty.call(entity?.data || {}, 'visible')) {
            patch.visible = entity.data.visible !== false;
        }
        if (Object.prototype.hasOwnProperty.call(entity?.data || {}, 'bob')) {
            patch.bob = entity.data.bob === true;
        }
        if (Object.prototype.hasOwnProperty.call(entity?.data || {}, 'showNameTag')) {
            patch.showNameTag = entity.data.showNameTag !== false;
        }
        if (Object.prototype.hasOwnProperty.call(entity?.data || {}, 'wireframe')) {
            patch.wireframe = entity.data.wireframe === true;
        }
        const prefabLink = normalizePrefabMetadata(entity?.data?.prefabLink);
        if (prefabLink) patch.prefabLink = prefabLink;
        const prefabInstance = normalizePrefabMetadata(entity?.data?.prefabInstance, { root: true });
        if (prefabInstance) patch.prefabInstance = prefabInstance;

        if (entity?.type === 'core:directory') {
            patch.directoryChildren = JSON.parse(JSON.stringify(
                entity.children || entity.data?.children || []
            ));
        }

        // A placed window's pixel size travels on EVERY commit, not only the one
        // that changed it. The owner can resize with the native corner, which
        // has no discrete gesture end, so a size commit is debounced and can be
        // missed — by a peer that was offline, or one whose delta was dropped.
        // Carrying the current size on every ordinary move/rotate/scale commit
        // is what lets such a peer reconverge instead of showing the original
        // size forever.
        if (entity?.type === 'core:window') {
            for (const key of ['width', 'height']) {
                if (Object.prototype.hasOwnProperty.call(entity.data || {}, key)) {
                    patch[key] = clampWindowPanelPixels(entity.data[key], undefined);
                }
            }
        }

        if (entity?.type === 'core:file') {
            patch.modelUpAxis = Object.prototype.hasOwnProperty.call(entity.data || {}, 'modelUpAxis')
                ? entity.data.modelUpAxis
                : null;
            if (Object.prototype.hasOwnProperty.call(entity.data || {}, 'loopAnimation')) {
                patch.loopAnimation = entity.data.loopAnimation === true;
            }
            if (Object.prototype.hasOwnProperty.call(entity.data || {}, 'autoplay')) {
                patch.autoplay = entity.data.autoplay === true;
            }
            if (Object.prototype.hasOwnProperty.call(entity.data || {}, 'animationSpeed')) {
                patch.animationSpeed = normalizeAnimationSpeed(entity.data.animationSpeed);
            }
            if (Object.prototype.hasOwnProperty.call(entity.data || {}, 'volume')
                && Number.isFinite(Number(entity.data.volume))) {
                patch.volume = Math.max(0, Number(entity.data.volume));
            }
            if (Object.prototype.hasOwnProperty.call(entity.data || {}, 'showBezel')) {
                patch.showBezel = entity.data.showBezel !== false;
            }
            if (Object.prototype.hasOwnProperty.call(entity.data || {}, 'showModel')) {
                patch.showModel = entity.data.showModel !== false;
            }
        }

        if (propertyOverrides && typeof propertyOverrides === 'object') {
            for (const [key, value] of Object.entries(propertyOverrides)) {
                if (key === 'name') {
                    if (typeof value === 'string') patch.name = value.trim().slice(0, 1024);
                    continue;
                }
                if (key === 'displayLabel') {
                    if (typeof value === 'string') {
                        patch.displayLabel = value.trim().slice(0, 128);
                    }
                    continue;
                }
                if (key === 'prefabLink' || key === 'prefabInstance') {
                    const normalized = normalizePrefabMetadata(value, {
                        root: key === 'prefabInstance'
                    });
                    if (normalized !== undefined) patch[key] = normalized;
                    continue;
                }
                if (value !== undefined) patch[key] = value;
            }
        }

        return Object.keys(patch).length ? patch : null;
    }

    _applyEntityPropertyPatch(entity, properties) {
        if (!entity?.data || !properties) return false;

        let applied = false;
        for (const [key, root] of [['prefabLink', false], ['prefabInstance', true]]) {
            if (!Object.prototype.hasOwnProperty.call(properties, key)) continue;
            const normalized = normalizePrefabMetadata(properties[key], { root });
            if (normalized === null) {
                delete entity.data[key];
                applied = true;
            } else if (normalized) {
                entity.data[key] = normalized;
                applied = true;
            }
        }
        if (Object.prototype.hasOwnProperty.call(properties, 'name')
            && typeof properties.name === 'string') {
            const name = properties.name.trim().slice(0, 1024);
            entity.data.name = name;
            if (!entity.isUnavailableType) entity.nameTag?.setName?.(name);
            if (entity.type === 'core:file') {
                this.grid.modules.get('core.files')?.api?.renameFile?.(entity.id, name);
            }
            applied = true;
        }
        if (Object.prototype.hasOwnProperty.call(properties, 'displayLabel')
            && typeof properties.displayLabel === 'string') {
            const displayLabel = properties.displayLabel.trim().slice(0, 128);
            if (displayLabel) entity.data.displayLabel = displayLabel;
            else delete entity.data.displayLabel;
            applied = true;
        }
        if (Object.prototype.hasOwnProperty.call(properties, 'components')
            && Array.isArray(properties.components)) {
            entity.data.components = this._cloneComponentRecords(properties.components, []);
            const live = this.grid.modules.get('core.entities')?.api?.get?.(entity.id);
            if (live === entity && !entity._deferComponentRuntime) {
                this.grid.modules.get('core.components')?.api?.reconcileObject?.(entity.id);
            }
            applied = true;
        }
        if (Object.prototype.hasOwnProperty.call(properties, 'animate')
            && typeof properties.animate === 'boolean') {
            entity.data.animate = properties.animate;
            applied = true;
        }
        for (const flag of ['rotate', 'rotateX', 'rotateZ']) {
            if (Object.prototype.hasOwnProperty.call(properties, flag)
                && typeof properties[flag] === 'boolean') {
                entity.data[flag] = properties[flag];
                applied = true;
            }
        }
        if (Object.prototype.hasOwnProperty.call(properties, 'rotationSpeed')
            && Number.isFinite(Number(properties.rotationSpeed))) {
            entity.data.rotationSpeed = normalizeObjectRotationSpeed(properties.rotationSpeed);
            applied = true;
        }
        if (Object.prototype.hasOwnProperty.call(properties, PRESENTATION_EPOCH_FIELD)) {
            const epoch = normalizePresentationEpoch(properties[PRESENTATION_EPOCH_FIELD]);
            if (epoch !== null) {
                entity.data[PRESENTATION_EPOCH_FIELD] = epoch;
                applied = true;
            }
        }
        if (Object.hasOwn(properties, 'flatlandPresentation')
            && ['ground', 'default'].includes(properties.flatlandPresentation)) {
            if (properties.flatlandPresentation === 'default') delete entity.data.flatlandPresentation;
            else entity.data.flatlandPresentation = 'ground';
            applied = true;
        }
        if (Object.prototype.hasOwnProperty.call(properties, 'flatlandOrder')
            && [1, 0, -1].includes(properties.flatlandOrder)) {
            if (properties.flatlandOrder === 0) delete entity.data.flatlandOrder;
            else entity.data.flatlandOrder = properties.flatlandOrder;
            applied = true;
        }
        if (Object.prototype.hasOwnProperty.call(properties, 'movementLocked')
            && typeof properties.movementLocked === 'boolean') {
            entity.data.movementLocked = properties.movementLocked;
            applied = true;
        }
        if (Object.prototype.hasOwnProperty.call(properties, 'mutationAccess')) {
            entity.data.mutationAccess = normalizeObjectMutationAccess(properties.mutationAccess);
            applied = true;
        }
        if (Object.prototype.hasOwnProperty.call(properties, 'visible')
            && typeof properties.visible === 'boolean') {
            entity.data.visible = properties.visible;
            const live = this.grid.modules.get('core.entities')?.api?.get?.(entity.id);
            if (live === entity) this.refreshEntityVisibility(entity.id);
            applied = true;
        }
        if (Object.prototype.hasOwnProperty.call(properties, 'bob')
            && typeof properties.bob === 'boolean') {
            // Clearing the flag is enough: the entity update drops the hover
            // offset on its next frame, and Parent / Attachment re-places a
            // parented mesh from the chain. Snapping the mesh to the entity
            // position here would instead teleport a parented object to its
            // authored local coordinates for a frame.
            entity.data.bob = properties.bob;
            applied = true;
        }
        if (Object.prototype.hasOwnProperty.call(properties, 'showNameTag')
            && typeof properties.showNameTag === 'boolean') {
            entity.data.showNameTag = properties.showNameTag;
            entity.nameTag?.update?.(entity);
            applied = true;
        }
        if (Object.prototype.hasOwnProperty.call(properties, 'wireframe')
            && typeof properties.wireframe === 'boolean') {
            entity.data.wireframe = properties.wireframe;
            entity.applyWireframe?.();
            applied = true;
        }

        // A placed window's size, so a peer's placeholder plane follows the
        // owner's resize instead of keeping the size it was placed at. Comes
        // before the per-type sections below, which return early.
        if (entity.type === 'core:window') {
            let resized = false;
            for (const key of ['width', 'height']) {
                if (!Object.prototype.hasOwnProperty.call(properties, key)) continue;
                // Clamped, not trusted: this is peer-supplied and becomes a
                // THREE geometry plus a canvas allocation.
                const value = clampWindowPanelPixels(properties[key], null);
                if (value === null || entity.data[key] === value) continue;
                entity.data[key] = value;
                resized = true;
            }
            if (resized) {
                // Absent on a persisted-snapshot object, which is a plain
                // {id, type, data} — the same reason applyWireframe and friends
                // are optional-called above.
                entity.applyPanelSize?.();
                applied = true;
            }
        }

        if (entity.type === 'core:directory') {
            if (Object.prototype.hasOwnProperty.call(properties, 'directoryChildren')
                && Array.isArray(properties.directoryChildren)) {
                const children = JSON.parse(JSON.stringify(properties.directoryChildren));
                if (typeof entity.setChildren === 'function') {
                    entity.setChildren(children);
                } else {
                    entity.data.children = children;
                }
                applied = true;
            }
            return applied;
        }

        if (entity.type === 'core:stroke') {
            for (const field of ['color', 'strokeFill']) {
                const value = properties[field];
                if (!(field === 'strokeFill' && value === null)
                    && !(typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value))) continue;
                if (entity.setInkColor) entity.setInkColor(field, value);
                else entity.data[field] = value;
                applied = true;
            }
        }

        if (entity.type === 'core:stroke' && Object.prototype.hasOwnProperty.call(properties, 'strokePoints')) {
            // Peer cuts use the existing permission-checked property delta.
            // Validate geometry budgets before updating a live mesh or snapshot.
            const shape = {strokePoints:properties.strokePoints, strokeBreaks:properties.strokeBreaks ?? []};
            try {
                normalizeStrokeData({...entity.data, ...shape});
                const patch = JSON.parse(JSON.stringify(shape));
                if (entity.setStrokeData) entity.setStrokeData(patch);
                else Object.assign(entity.data, patch);
                applied = true;
            } catch { /* Invalid ink patches leave the current drawing intact. */ }
        }

        if (entity.type !== 'core:file') return applied;

        if (Object.prototype.hasOwnProperty.call(properties, 'modelUpAxis')) {
            const value = properties.modelUpAxis;
            if (value === null) {
                delete entity.data.modelUpAxis;
                applied = true;
            } else if (MODEL_UP_AXIS_VALUES.has(value)) {
                entity.data.modelUpAxis = value;
                applied = true;
            }
            if (applied) entity.applyModelOrientation?.();
        }

        if (Object.prototype.hasOwnProperty.call(properties, 'loopAnimation')
            && typeof properties.loopAnimation === 'boolean') {
            entity.data.loopAnimation = properties.loopAnimation;
            entity.applyAnimationLoop?.();
            applied = true;
        }
        if (Object.prototype.hasOwnProperty.call(properties, 'autoplay')
            && typeof properties.autoplay === 'boolean') {
            const changed = entity.data.autoplay !== properties.autoplay;
            entity.data.autoplay = properties.autoplay;
            if (changed) {
                const currentFiles = this.grid.modules.get('core.files');
                const updated = currentFiles?.api?.applyAutoplay?.(entity.id);
                if (!updated) entity.applyAutoplay?.();
            }
            applied = true;
        }
        if (Object.prototype.hasOwnProperty.call(properties, 'animationSpeed')
            && Number.isFinite(Number(properties.animationSpeed))) {
            entity.data.animationSpeed = normalizeAnimationSpeed(properties.animationSpeed);
            this.grid.modules.get('core.files')?.api?.applyAnimationSpeed?.(entity.id);
            applied = true;
        }
        if (Object.prototype.hasOwnProperty.call(properties, 'volume')
            && Number.isFinite(Number(properties.volume))) {
            entity.data.volume = Math.max(0, Number(properties.volume));
            entity.applyVolume?.();
            applied = true;
        }
        if (Object.prototype.hasOwnProperty.call(properties, 'showBezel')
            && typeof properties.showBezel === 'boolean') {
            entity.data.showBezel = properties.showBezel;
            const currentFiles = this.grid.modules.get('core.files');
            const updated = currentFiles?.api?.applyBezelVisibility?.(entity.id);
            if (!updated) entity.applyBezelVisibility?.();
            applied = true;
        }
        if (Object.prototype.hasOwnProperty.call(properties, 'showModel')
            && typeof properties.showModel === 'boolean') {
            entity.data.showModel = properties.showModel;
            entity.applyModelVisibility?.();
            applied = true;
        }
        return applied;
    }

    commitEntityTransform(entityId, options = {}) {
        const entitiesModule = this.grid.modules.get('core.entities');
        const entity = entitiesModule?.api?.get?.(entityId);
        if (!entity) return false;

        const layerId = this.getEntityLayerId(entityId);
        const tracked = this.layerEntities.get(layerId);
        if (!tracked?.has(entityId)) return false;
        const isActiveTarget = layerId === this.activeLayer;
        if (!isActiveTarget && (layerId < 0 || !this._isBackgroundLayerEnabled(layerId))) {
            return false;
        }

        // Presentation components can keep a stable authored transform for
        // persistence while animating the live object. Give the owner a chance
        // to adopt a manual/external transform before this commit is saved.
        reconcileEntityPersistenceTransform(entity);
        const persistenceTransform = getEntityPersistenceTransform(entity) || entity;

        this.grid.modules.emit('entity:changed', {
            id: entity.id,
            entity,
            reason: 'transform-or-properties'
        });

        if (layerId >= 0) {
            this._schedulePersist();
        }

        const payload = {
            entityId,
            // Broadcast the same authored transform used by snapshots. The
            // live entity may still contain animation presentation values on
            // channels untouched by this edit.
            position: {
                x: persistenceTransform.position.x,
                y: persistenceTransform.position.y,
                z: persistenceTransform.position.z
            },
            rotation: {
                x: persistenceTransform.rotation.x,
                y: persistenceTransform.rotation.y,
                z: persistenceTransform.rotation.z
            },
            scale: {
                x: persistenceTransform.scale.x,
                y: persistenceTransform.scale.y,
                z: persistenceTransform.scale.z
            },
            properties: this._entityPropertyPatch(entity, {
                includeComponents: options.components === true,
                propertyOverrides: options.propertyOverrides
            })
        };

        if (isActiveTarget && this.context.type === 'visiting') {
            this._sendEntityRequest('move', payload);
        } else if (!isActiveTarget) {
            const ownerPublicKey = this.layerInfo.get(layerId)?.owner
                || this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey;
            if (!ownerPublicKey) return false;
            this._broadcastEntityDelta('move', payload, {
                context: 'layer', ownerPublicKey, layerId
            });
        } else {
            this._broadcastEntityDelta('move', payload);
        }
        return true;
    }

    // --- Edit attribution -------------------------------------------------
    // What a delta changed, from history's point of view. Space-level
    // components belong to the layer rather than to any object, so they get a
    // reserved id that cannot collide with an entity UUID.
    _attributionTargetId(action, payload) {
        if (action === 'space-components') return SPACE_COMPONENTS_ATTRIBUTION_ID;
        const id = payload?.entity?.id || payload?.entityId;
        return typeof id === 'string' && id ? id : null;
    }

    _recordEntityAuthor(layerId, publicKey, entityId) {
        if (!Number.isSafeInteger(layerId) || layerId < 0) return false;
        if (!publicKey || !entityId) return false;
        if (!this._pendingAuthors.has(layerId)) this._pendingAuthors.set(layerId, new Map());
        const pending = this._pendingAuthors.get(layerId);
        // Normally bounded by the objects touched since the last commit. A
        // session that never commits and keeps spawning and deleting is not,
        // so stop growing rather than hold an unbounded map; what is already
        // recorded stays accurate.
        if (pending.size >= PENDING_AUTHOR_LIMIT && !pending.has(entityId)) {
            if (!this._pendingAuthorLimitWarned) {
                this._pendingAuthorLimitWarned = true;
                console.warn(
                    `[Spaces] Edit attribution paused at ${PENDING_AUTHOR_LIMIT} objects; `
                    + 'commit this layer to record and reset it'
                );
            }
            return false;
        }
        // Object identity distinguishes consecutive edits by the same author.
        pending.set(entityId, { publicKey });
        return true;
    }

    // One consistent attribution set for a commit, inverted into the
    // { publicKey: [entityId...] } shape commits record. The entries stay in
    // place until the commit's refs are durable — see _clearIncludedAuthors.
    _snapshotPendingAuthors(layerId) {
        const pending = this._pendingAuthors.get(layerId);
        if (!pending?.size) return { included: new Map(), authors: {} };

        const included = new Map(pending);
        const authors = {};
        for (const [entityId, edit] of included) {
            // A hot reload can inherit bare keys from the previous manager.
            const publicKey = typeof edit === 'string' ? edit : edit.publicKey;
            if (!authors[publicKey]) authors[publicKey] = [];
            authors[publicKey].push(entityId);
        }
        return { included, authors };
    }

    // Drop only what the durable commit actually recorded. An edit that landed
    // while the commit was being hashed and written stays pending for the next
    // one instead of being attributed to a commit that predates it.
    _clearIncludedAuthors(layerId, included) {
        const pending = this._pendingAuthors.get(layerId);
        if (!pending) return;
        for (const [entityId, edit] of included) {
            if (pending.get(entityId) === edit) pending.delete(entityId);
        }
        if (!pending.size) this._pendingAuthors.delete(layerId);
    }

    // --- Live entity sync ---
    // Broadcasts spawn/remove/move deltas for the layer the local user is editing
    // so peers viewing the same space (plaza) or visiting this layer stay in sync.
    // Edits made while visiting go through _sendEntityRequest instead, so the
    // owner can permission-check and rebroadcast them authoritatively.
    _broadcastEntityDelta(action, payload, scopeOverride = null) {
        const layerId = scopeOverride?.context === 'layer'
            ? Number(scopeOverride.layerId)
            : this.activeLayer;
        const personalLayer = scopeOverride?.context === 'layer'
            || this.context.type === 'personal';

        // Every locally authored change to one of our own layers passes
        // through here, which makes it the one place attribution has to be
        // recorded for the owner's own edits. Visitor edits are attributed
        // where the owner validates and applies them instead.
        if (personalLayer) {
            this._recordEntityAuthor(
                layerId,
                this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey || null,
                this._attributionTargetId(action, payload)
            );
        }
        if (personalLayer && this._restoringLayers.has(layerId)) {
            if (!this._deferredEntityDeltas.has(layerId)) {
                this._deferredEntityDeltas.set(layerId, []);
            }
            const publicKey = scopeOverride?.ownerPublicKey
                || this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey
                || null;
            this._deferredEntityDeltas.get(layerId).push({
                action,
                payload,
                scope: scopeOverride || (publicKey ? {
                    context: 'layer',
                    ownerPublicKey: publicKey,
                    layerId
                } : null)
            });
            return;
        }

        this._broadcastEntityDeltaNow(action, payload, scopeOverride);
    }

    _flushDeferredEntityDeltas(layerId) {
        const queued = this._deferredEntityDeltas.get(layerId) || [];
        this._deferredEntityDeltas.delete(layerId);
        for (const { action, payload, scope } of queued) {
            this._broadcastEntityDeltaNow(action, payload, scope);
        }
    }

    _broadcastEntityDeltaNow(action, payload, scopeOverride = null) {
        // Local plaza edits are recorded in the replicated plaza state even
        // when offline, so they persist and sync to peers later.
        if (scopeOverride?.context === 'plaza' || (!scopeOverride && this.context.type === 'plaza')) {
            this._recordPlazaDelta({ action, ...payload });
        }

        let scope = scopeOverride;
        if (!scope) {
            if (this.context.type === 'plaza') {
                scope = { context: 'plaza' };
            } else if (this.context.type === 'personal' && this.activeLayer >= 0) {
                const users = this.grid.modules.get('core.users');
                const publicKey = users?.api?.getCurrentUser?.()?.publicKey;
                if (!publicKey) return;
                scope = { context: 'layer', ownerPublicKey: publicKey, layerId: this.activeLayer };
            } else {
                return;
            }
        }

        const network = this.grid.modules.get('core.network');
        if (scope.context === 'plaza') {
            if (network?.api?.getConnectionStatus?.() === 'connected') {
                network.api.broadcast?.({ type: 'layer-entity', action, ...scope, ...payload });
            }
            return Promise.resolve();
        }

        return this._queueAuthoritativeBroadcast(async () => {
            const revision = action === 'preview' ? undefined : this._nextWorldRevision(scope.ownerPublicKey, scope.layerId);
            const liveNetwork = this.grid.modules.get('core.network');
            // A slow open socket can still deliver edits. Skipping a revision
            // here leaves visitors stale until the next delta triggers resync.
            if (!LIVE_NETWORK_STATUSES.has(liveNetwork?.api?.getConnectionStatus?.())
                || !liveNetwork?.api?.broadcastSigned) {
                return;
            }
            await liveNetwork.api.broadcastSigned('layer-entity', {
                action,
                ...scope,
                revision,
                ...payload
            });
        });
    }

    _onRemoteEntityBroadcast(msg) {
        if (!this._acceptingWorldSaveOperations) return;
        if (msg?.data?.type !== 'layer-entity') return;
        if (msg.data.context !== 'plaza') {
            console.warn('[Spaces] Ignoring unsigned personal-layer delta');
            return;
        }
        if (msg.data.action === 'space-components') {
            console.warn('[Spaces] Ignoring unsigned Plaza component delta');
            return;
        }
        this._queueRemoteLayerWork(() => this._applyRemoteEntityDelta(msg.data)).catch((e) => {
            console.error('[Spaces] Failed to apply remote entity delta:', e);
        });
    }

    _onSignedLayerEntity(message) {
        if (!this._acceptingWorldSaveOperations) return;
        if (this._bufferPendingLayerMessage('delta', message)) return Promise.resolve(true);
        return this._queueRemoteLayerWork(() => this._applySignedLayerEntityNow(message)).catch((e) => {
            console.error('[Spaces] Failed to apply signed remote entity delta:', e);
        });
    }

    async _applySignedLayerEntityNow(message) {
        const delta = message?.payload;
        const layerId = delta?.layerId ?? 0;
        const network = this.grid.modules.get('core.network');
        const senderPublicKey = network?.api?.getPeerById?.(message?.fromPeerId)?.publicKey || null;
        const signedAt = message?.timestamp;
        const revision = delta?.revision;
        const currentRevision = this._getWorldRevision(delta?.ownerPublicKey, layerId);
        const now = Date.now();
        const targetRuntime = delta?.context === 'layer'
            ? this._resolveRemoteDeltaLayer(delta)
            : null;

        if (delta?.action === 'preview') {
            if (message?.verified !== true || delta.context !== 'layer'
                || !message.signer || message.signer !== delta.ownerPublicKey || senderPublicKey !== message.signer
                || !Number.isFinite(signedAt) || Math.abs(now-signedAt) > 5000 || targetRuntime === null) return false;
            const preview = normalizeTransformPreview(delta.preview);
            if (!preview) return false;
            const ids = this._remoteIdMapForRuntime(targetRuntime);
            preview.transforms = preview.transforms.map(record => ({...record, entityId:ids.get(record.entityId)}));
            return this.transformPreview.receive(preview,targetRuntime);
        }

        if (message?.verified !== true
            || delta?.context !== 'layer'
            || !message.signer
            || message.signer !== delta?.ownerPublicKey
            || senderPublicKey !== message.signer
            || !Number.isSafeInteger(revision)
            || revision <= currentRevision
            || !Number.isFinite(signedAt)
            || signedAt < now - WORLD_REPLACEMENT_MAX_AGE_MS
            || signedAt > now + WORLD_REPLACEMENT_MAX_FUTURE_MS) {
            console.warn('[Spaces] Ignoring unauthenticated or stale personal-layer delta');
            return false;
        }
        if (targetRuntime === null) return false;

        // Ordinary deltas must be contiguous. A gap proves that a prior delta
        // or full replacement was missed, so applying atop the stale world
        // would corrupt it; request a fresh signed snapshot instead.
        if (revision !== currentRevision + 1) {
            console.warn('[Spaces] Personal-layer revision gap; requesting a fresh snapshot');
            if (targetRuntime === this.activeLayer) this._resyncVisitingLayer();
            else this._resyncRemoteLayer(delta.ownerPublicKey, layerId);
            return false;
        }

        const localDelta = this._remapRemoteDelta(delta, targetRuntime);
        if (!localDelta) {
            if (targetRuntime === this.activeLayer) this._resyncVisitingLayer();
            else this._resyncRemoteLayer(delta.ownerPublicKey, layerId);
            return false;
        }
        const applied = await this._applyRemoteEntityDelta(localDelta);
        if (!applied) {
            if (targetRuntime === this.activeLayer) this._resyncVisitingLayer();
            else this._resyncRemoteLayer(delta.ownerPublicKey, layerId);
            return false;
        }
        this._recordWorldRevision(delta.ownerPublicKey, layerId, revision);
        return true;
    }

    _onWorldSnapshotReplaced(message) {
        if (!this._acceptingWorldSaveOperations) return;
        if (this._bufferPendingLayerMessage('replacement', message)) return Promise.resolve(true);
        return this._queueRemoteLayerWork(
            () => this._queueWorldRestore(() => this._applyWorldSnapshotReplacedNow(message))
        ).catch((e) => {
            console.error('[Spaces] Failed to apply remote world replacement:', e);
        });
    }

    _bufferPendingLayerMessage(kind, message) {
        const entry = this._pendingLayerEntry;
        const payload = message?.payload;
        if (!entry
            || payload?.ownerPublicKey !== entry.ownerPublicKey
            || (payload?.layerId ?? 0) !== entry.layerId) {
            return false;
        }

        if (entry.buffer.length >= 256) {
            entry.needsResync = true;
            return true;
        }
        entry.buffer.push({ kind, message });
        return true;
    }

    async _applyWorldSnapshotReplacedNow(message) {
        const payload = message?.payload;
        const layerId = payload?.layerId ?? 0;
        const network = this.grid.modules.get('core.network');
        const senderPublicKey = network?.api?.getPeerById?.(message?.fromPeerId)?.publicKey || null;
        const signedAt = message?.timestamp;
        const revision = payload?.revision;
        const now = Date.now();
        const currentRevision = this._getWorldRevision(payload?.ownerPublicKey, layerId);
        const identityValid = message?.verified === true
            && !!message.signer
            && message.signer === payload?.ownerPublicKey
            && senderPublicKey === message.signer
            && typeof payload?.replacementId === 'string'
            && !!payload.replacementId
            && Number.isSafeInteger(revision);
        const fresh = Number.isFinite(signedAt)
            && signedAt >= now - WORLD_REPLACEMENT_MAX_AGE_MS
            && signedAt <= now + WORLD_REPLACEMENT_MAX_FUTURE_MS;

        if (!identityValid || revision <= currentRevision || !fresh) {
            console.warn('[Spaces] Ignoring unauthenticated or stale world replacement');
            if (identityValid && revision > currentRevision && !fresh) {
                const targetRuntime = this._findRemoteLayerRuntime(
                    payload.ownerPublicKey,
                    layerId
                );
                if (targetRuntime === this.activeLayer) this._resyncVisitingLayer();
                else if (targetRuntime !== null) {
                    this._resyncRemoteLayer(payload.ownerPublicKey, layerId);
                }
            }
            return false;
        }

        const targetRuntime = this._findRemoteLayerRuntime(
            payload.ownerPublicKey,
            layerId
        );
        if (targetRuntime === null) return false;

        const remapped = this._remapRemoteSnapshot(payload.snapshot, {
            lenient: true,
            runtimeLayerId: targetRuntime,
            idMap: this._remoteIdMapForRuntime(targetRuntime)
        });
        const snapshot = remapped
            ? this._normalizeWorldSnapshot(remapped.snapshot, targetRuntime, { lenient: true })
            : null;
        if (!snapshot) {
            console.warn('[Spaces] Ignoring malformed remote world replacement');
            return false;
        }

        const replaced = await this._replaceLayerTransaction(snapshot, targetRuntime, {
            persist: false,
            reason: 'remote-world-save'
        });
        if (replaced) {
            this.remoteEntityIdMaps.set(targetRuntime, remapped.idMap);
            if (targetRuntime === this.activeLayer) {
                this.remoteEntityIdMap = remapped.idMap;
            }
            const remote = this.remoteLayerRuntimes.get(targetRuntime);
            if (remote) this.remoteLayerRuntimes.set(targetRuntime, { ...remote });
            this._recordWorldRevision(payload.ownerPublicKey, layerId, revision);
            this.grid.modules.emit('world-save:restored', {
                id: null,
                name: null,
                layerId,
                remote: true
            });
        }
        return replaced;
    }

    _resolveRemoteDeltaLayer(delta) {
        if (delta.context === 'plaza') {
            return this.context.type === 'plaza' ? PLAZA_LAYER : null;
        }

        if (delta.context === 'layer') {
            return this._findRemoteLayerRuntime(
                delta.ownerPublicKey,
                delta.layerId ?? 0
            );
        }

        return null;
    }

    async _applyRemoteEntityDelta(delta) {
        if (delta.context === 'plaza') {
            if (delta.action === 'space-components') return false;
            // Every node records plaza changes — even while elsewhere — so the
            // plaza survives as long as any node holding it remains.
            this._recordPlazaDelta(delta);
            if (this.context.type === 'plaza') {
                await this._applyDeltaLive(delta, PLAZA_LAYER);
            }
            return true;
        }

        const targetLayer = this._resolveRemoteDeltaLayer(delta);
        if (targetLayer === null) return false;

        return await this._applyDeltaLive(delta, targetLayer);
    }

    // Apply a spawn/remove/move delta to a layer that is loaded in memory.
    async _applyDeltaLive(delta, layerId, { replaceExisting = false, historyRestore = false } = {}) {
        if (delta.action === 'preview') return this.transformPreview.receive(delta.preview,layerId);
        if (delta.action === 'space-components') {
            if (layerId === PLAZA_LAYER) return false;
            const components = this._cloneComponentRecords(delta.components, null);
            if (!components) return false;
            this.layerComponents.set(layerId, components);
            this.grid.modules.emit('space:components-changed', { layerId, components });
            if (layerId >= 0) this._schedulePersist();
            return true;
        }

        const entitiesModule = this.grid.modules.get('core.entities');
        if (!entitiesModule?.api) return false;

        let applied = false;
        this._syncSuspendDepth++;
        try {
            if (delta.action === 'spawn' && delta.entity?.id && delta.entity.type) {
                const existing = entitiesModule.api.get(delta.entity.id);
                if (existing && !replaceExisting) {
                    // The visitor who originated an optimistic spawn already
                    // has it; the owner's signed echo is still authoritative.
                    applied = this.layerEntities.get(layerId)?.has(delta.entity.id) === true;
                } else {
                    // Construction can yield to hooks and providers. The entity
                    // manager checks canCommit again immediately before swapping.
                    const outgoing = replaceExisting && JSON.stringify(this._serializedLayerEntity(layerId, delta.entity.id));
                    const canCommit = historyRestore ? () => this._acceptingWorldSaveOperations
                        && this.canRevertLayerToCommit(layerId)
                        && this.grid.modules.get('core.entities') === entitiesModule
                        && entitiesModule.api.get(delta.entity.id) === existing
                        && (!replaceExisting || JSON.stringify(this._serializedLayerEntity(layerId, delta.entity.id)) === outgoing)
                        : undefined;
                    const entity = await entitiesModule.api.spawn(delta.entity.type, {
                        ...(delta.entity.data || {}),
                        id: delta.entity.id
                    }, {
                        allowUnavailableType: true,
                        preserveSerializedData: true,
                        requiredId: delta.entity.id,
                        canCommit,
                        replaceExisting
                    });
                    if (entity?.id === delta.entity.id) {
                        if (!this.layerEntities.has(layerId)) {
                            this.layerEntities.set(layerId, new Set());
                        }
                        this.layerEntities.get(layerId).add(entity.id);
                        this._setEntityLayerVisibility(entity, this._isLayerVisible(layerId));
                        this._applyEntityLayerRenderOrder(entity, layerId);
                        this.grid.modules.emit('entity:changed', {
                            id: entity.id,
                            entity,
                            reason: 'layer-membership'
                        });
                        applied = true;
                    }
                }
            } else if (delta.action === 'remove' && delta.entityId) {
                if (this.layerEntities.get(layerId)?.has(delta.entityId)) {
                    entitiesModule.api.remove(delta.entityId);
                }
                // Removal is idempotent; an optimistic requester may already
                // have removed the local object.
                applied = !entitiesModule.api.get(delta.entityId);
            } else if (delta.action === 'move' && delta.entityId) {
                const entity = entitiesModule.api.get(delta.entityId);
                if (entity && this.layerEntities.get(layerId)?.has(delta.entityId)) {
                    this.transformPreview.clear(entity.id);
                    const visibilityBefore = entity.data?.visible !== false;
                    const accessChanged = Object.prototype.hasOwnProperty.call(
                        delta.properties || {}, 'mutationAccess');
                    if (delta.position) {
                        entity.position.set(delta.position.x || 0, delta.position.y || 0, delta.position.z || 0);
                    }
                    if (delta.rotation) {
                        entity.rotation.set(delta.rotation.x || 0, delta.rotation.y || 0, delta.rotation.z || 0);
                    }
                    if (delta.scale) {
                        entity.scale.set(delta.scale.x || 1, delta.scale.y || 1, delta.scale.z || 1);
                    }
                    this._applyEntityPropertyPatch(entity, delta.properties);
                    const visibilityChanged = Object.prototype.hasOwnProperty.call(
                        delta.properties || {}, 'visible')
                        && visibilityBefore !== (entity.data?.visible !== false);
                    this.grid.modules.emit('entity:changed', {
                        id: entity.id,
                        entity,
                        reason: accessChanged
                            ? 'remote-object-access'
                            : visibilityChanged ? 'remote-visibility' : 'remote-transform'
                    });
                    applied = true;
                }
            }
        } finally {
            this._syncSuspendDepth--;
        }

        if (applied && layerId >= 0) {
            this._schedulePersist();
        }
        return applied;
    }

    // Apply a delta to a layer that is only present in persisted state
    // (e.g. a visitor edits our layer 0 while we are in the plaza and the
    // layer is not currently loaded).
    _applyDeltaCold(delta, layerId) {
        if (delta.action === 'preview') return true;
        if (!this.persistedState) {
            this.persistedState = { version: 1, savedAt: Date.now(), activeLayer: 0, layers: {} };
        }
        if (!this.persistedState.layers) {
            this.persistedState.layers = {};
        }

        const snapshot = this.persistedState.layers[layerId] || {
            spaceId: null,
            layerInfo: this.layerInfo.get(layerId) || null,
            components: [],
            entities: []
        };
        this.persistedState.layers[layerId] = snapshot;
        if (!Array.isArray(snapshot.entities)) {
            snapshot.entities = [];
        }

        if (delta.action === 'space-components') {
            const components = this._cloneComponentRecords(delta.components, null);
            if (!components) return false;
            snapshot.components = components;
            if (this.layerComponents.has(layerId)) {
                this.layerComponents.set(layerId, this._cloneComponentRecords(components, []));
            }
        } else if (delta.action === 'spawn' && delta.entity?.id) {
            if (!snapshot.entities.some(e => e.id === delta.entity.id)) {
                snapshot.entities.push(delta.entity);
            }
        } else if (delta.action === 'remove' && delta.entityId) {
            snapshot.entities = snapshot.entities.filter(e => e.id !== delta.entityId);
        } else if (delta.action === 'move' && delta.entityId) {
            const target = snapshot.entities.find(e => e.id === delta.entityId);
            if (target?.data) {
                if (delta.position) target.data.position = delta.position;
                if (delta.rotation) target.data.rotation = delta.rotation;
                if (delta.scale) target.data.scale = delta.scale;
                this._applyEntityPropertyPatch(target, delta.properties);
            }
        }

        this._markPersistedStateMutation();
        this._schedulePersist();
        return true;
    }

    // --- Visitor edit requests (two-way sync) ---
    _sendEntityRequest(action, payload, contextOverride = null) {
        const network = this.grid.modules.get('core.network');
        const ui = this.grid.modules.get('core.ui');
        const context = contextOverride || this.context;

        if (!network?.api?.sendToPublicKey || !context.owner) {
            ui?.api?.showNotification?.('Layer owner is not reachable — change is local only', 3000);
            return false;
        }

        // Visiting layers may use collision-free local IDs for entities whose
        // owner IDs overlap objects in one of our hidden layers. Convert those
        // IDs (including exact nested references in spawned entity data) back
        // to the owner's wire IDs before asking the owner to apply the edit.
        const localToRemoteIds = new Map();
        const runtimeLayerId = this._findRemoteLayerRuntime(
            context.owner,
            context.targetLayer
        );
        const remoteIdMap = runtimeLayerId === null
            ? this.remoteEntityIdMap
            : this._remoteIdMapForRuntime(runtimeLayerId);
        for (const [remoteId, localId] of remoteIdMap) {
            localToRemoteIds.set(localId, remoteId);
        }
        const wirePayload = this._remapDeepIds(payload, localToRemoteIds);

        const sent = network.api.sendToPublicKey(context.owner, {
            type: 'layer-entity-request',
            ownerPublicKey: context.owner,
            layerId: context.targetLayer,
            action,
            ...wirePayload
        });

        if (!sent) {
            ui?.api?.showNotification?.('Layer owner is not reachable — change is local only', 3000);
        }
        return !!sent;
    }

    async _onLayerEntityRequest(data) {
        const { action, fromPeerId } = data || {};
        const layerId = data?.layerId ?? 0;
        if (!action || !fromPeerId) return;

        if (this._restoringLayers.has(layerId)) {
            this._denyLayerEntityRequest(data, 'world restore in progress');
            return;
        }

        return await this._queueWorldRestore(() => this._processLayerEntityRequest(data));
    }

    _denyLayerEntityRequest(data, reason) {
        const users = this.grid.modules.get('core.users');
        const myPublicKey = users?.api?.getCurrentUser?.()?.publicKey;
        this.grid.modules.get('core.network')?.api?.sendMessage?.(data?.fromPeerId, {
            type: 'layer-entity-response',
            denied: true,
            reason,
            action: data?.action,
            layerId: data?.layerId ?? 0,
            ownerPublicKey: myPublicKey
        });
    }

    async _processLayerEntityRequest(data) {
        const { action, fromPeerId } = data || {};
        const layerId = data?.layerId ?? 0;

        const users = this.grid.modules.get('core.users');
        const myPublicKey = users?.api?.getCurrentUser?.()?.publicKey;

        // Only handle requests that target our own layers.
        if (!myPublicKey || (data.ownerPublicKey && data.ownerPublicKey !== myPublicKey)) {
            return;
        }

        const network = this.grid.modules.get('core.network');
        const requesterPublicKey = network?.api?.getPeerById?.(fromPeerId)?.publicKey || null;

        const deny = (reason) => {
            this._denyLayerEntityRequest(data, reason);
        };

        if (!requesterPublicKey) {
            deny('unidentified peer');
            return;
        }

        const permissions = this.grid.modules.get('core.permissions');
        if (action === 'preview') {
            const preview = normalizeTransformPreview(data.preview);
            if (!preview) return;
            const loaded = this.layerEntities.get(layerId);
            const coldRecords = loaded ? null : new Map(
                (this._getPersistedLayerSnapshot(layerId)?.entities || []).map(record=>[record.id,record.data]));
            const entities = this.grid.modules.get('core.entities')?.api;
            preview.transforms = preview.transforms.filter(pose => {
                const target = loaded?.has(pose.entityId)
                    ? entities?.get?.(pose.entityId)?.data : coldRecords?.get(pose.entityId);
                return target && permissions?.api?.canUser?.(requesterPublicKey,'entity:modify',{
                    layerId,targetOwnerId:target.owner,targetAccess:target.mutationAccess
                }) === true;
            });
            if (!preview.transforms.length) {deny('not permitted');return;}
            if (this.layerEntities.has(layerId)) this.transformPreview.receive(preview,layerId);
            await this._broadcastEntityDeltaNow('preview',{preview},{context:'layer',ownerPublicKey:myPublicKey,layerId});
            return;
        }
        const permAction = {
            spawn: 'entity:spawn',
            remove: 'entity:delete',
            move: 'entity:modify',
            'space-components': 'space:modify'
        }[action];
        if (!permAction) {
            deny('unknown action');
            return;
        }

        // For remove/move, the current authoritative entity record supplies
        // both ownership and the narrow per-object mutation policy.
        let targetOwnerId = requesterPublicKey;
        let targetAccess = null;
        if (action !== 'spawn' && data.entityId) {
            const target = this._getEntityPermissionTarget(data.entityId, layerId);
            targetOwnerId = target?.owner || undefined;
            targetAccess = target?.mutationAccess || null;
        }

        const hasObjectAccessPatch = action === 'move'
            && Object.prototype.hasOwnProperty.call(data.properties || {}, 'mutationAccess');
        if (hasObjectAccessPatch) {
            data.properties.mutationAccess = normalizeObjectMutationAccess(
                data.properties.mutationAccess);
        }
        const changesObjectAccess = hasObjectAccessPatch
            && !sameObjectMutationAccess(data.properties.mutationAccess, targetAccess);
        if (changesObjectAccess) {
            const canManageAccess = permissions?.api?.canUser?.(
                requesterPublicKey,
                'entity:permissions',
                { layerId, targetOwnerId, targetAccess }
            ) === true;
            if (!canManageAccess) {
                deny('only the object or layer owner can change object access');
                return;
            }
        }

        const allowed = permissions?.api?.canUser
            ? permissions.api.canUser(requesterPublicKey, permAction, {
                layerId,
                targetOwnerId,
                targetAccess,
                ...(action === 'spawn' ? { entityType: data.entity?.type } : {})
            })
            : false;

        if (!allowed) {
            deny('not permitted');
            return;
        }

        let spawnEntity = data.entity;
        if (action === 'spawn') {
            spawnEntity = this._sanitizeVisitorSpawn(data.entity, requesterPublicKey);
            if (!spawnEntity) {
                deny('malformed spawn payload');
                return;
            }
        }

        const delta = {
            action,
            entity: spawnEntity,
            entityId: data.entityId,
            position: data.position,
            rotation: data.rotation,
            scale: data.scale,
            properties: data.properties,
            components: data.components,
            updatedAt: data.updatedAt
        };

        const applied = this.layerEntities.has(layerId)
            ? await this._applyDeltaLive(delta, layerId)
            : this._applyDeltaCold(delta, layerId);
        if (!applied) {
            deny('could not apply change');
            return;
        }

        // The owner node validated this edit and knows whose signed request it
        // was, so attribution is exactly as trustworthy as that check.
        this._recordEntityAuthor(
            layerId,
            requesterPublicKey,
            this._attributionTargetId(delta.action, delta)
        );

        // A layer does not need to be loaded for its owner to accept a visitor
        // edit. File bytes are different from the JSON delta, though: when the
        // cold path above persists a file manifest no FileEntity is created, so
        // core.files has no ordinary spawn hook from which to assume custody.
        // Publish the accepted owner-side spawn while the uploader is still
        // connected. Consumers must keep this event metadata-only; loading the
        // inactive layer just to inspect it would defeat the cold path.
        if (action === 'spawn' && spawnEntity?.type === 'core:file') {
            this.grid.modules.emit('space:visitor-spawn-accepted', {
                entity: spawnEntity,
                layerId,
                loaded: this.layerEntities.has(layerId),
                requesterPublicKey
            });
        }

        // Rebroadcast so all visitors of this layer (including the requester,
        // who deduplicates) converge on the authoritative state.
        await this._broadcastEntityDeltaNow(delta.action, {
            entity: delta.entity,
            entityId: delta.entityId,
            position: delta.position,
            rotation: delta.rotation,
            scale: delta.scale,
            properties: delta.properties,
            components: delta.components,
            updatedAt: delta.updatedAt
        }, {
            context: 'layer',
            ownerPublicKey: myPublicKey,
            layerId
        });
    }

    _sanitizeVisitorSpawn(rawEntity, requesterPublicKey) {
        if (!rawEntity || typeof rawEntity !== 'object' || Array.isArray(rawEntity)
            || typeof requesterPublicKey !== 'string' || !requesterPublicKey) {
            return null;
        }

        let entity;
        try {
            const serialized = JSON.stringify(rawEntity);
            if (typeof serialized !== 'string') return null;
            entity = JSON.parse(serialized);
        } catch {
            return null;
        }

        if (!entity || typeof entity.type !== 'string' || !entity.type
            || !entity.data || typeof entity.data !== 'object' || Array.isArray(entity.data)) {
            return null;
        }
        const id = entity.id || entity.data.id;
        if (typeof id !== 'string' || !id) return null;

        entity.id = id;
        entity.data.id = id;
        entity.data.owner = requesterPublicKey;
        if (Object.prototype.hasOwnProperty.call(entity.data, 'mutationAccess')) {
            entity.data.mutationAccess = normalizeObjectMutationAccess(entity.data.mutationAccess);
        }

        if (entity.type === 'core:directory') {
            if (entity.data.children === undefined) entity.data.children = [];
            if (!Array.isArray(entity.data.children)) return null;

            const pending = [...entity.data.children];
            while (pending.length) {
                const child = pending.pop();
                if (!child || typeof child !== 'object' || Array.isArray(child)) return null;
                child.owner = requesterPublicKey;
                if (Object.prototype.hasOwnProperty.call(child, 'mutationAccess')) {
                    child.mutationAccess = normalizeObjectMutationAccess(child.mutationAccess);
                }
                if (child.children !== undefined) {
                    if (!Array.isArray(child.children)) return null;
                    pending.push(...child.children);
                }
            }
        }

        return {
            id: entity.id,
            type: entity.type,
            data: entity.data
        };
    }

    _onLayerEntityResponse(data) {
        if (!data?.denied) return;

        const ui = this.grid.modules.get('core.ui');
        ui?.api?.showNotification?.(`Change rejected by layer owner (${data.reason || 'not permitted'})`, 3000);

        // The signed replacement that caused this temporary denial is already
        // on its way. An immediate layer request could snapshot the owner
        // halfway through the replacement and race that authoritative reset.
        if (data.reason === 'world restore in progress') return;

        // Resync the visiting layer so the optimistic local change is rolled back.
        if (this.context.type === 'visiting' && this.context.owner === data.ownerPublicKey) {
            this.enterUserLayer(this.context.owner, this.context.targetLayer).catch((e) => {
                console.error('[Spaces] Failed to resync visiting layer after denial:', e);
            });
        }
    }

    _getEntityOwner(entityId, layerId) {
        return this._getEntityPermissionTarget(entityId, layerId)?.owner || null;
    }

    _getEntityPermissionTarget(entityId, layerId) {
        const entitiesModule = this.grid.modules.get('core.entities');
        const live = entitiesModule?.api?.get?.(entityId);
        if (live) {
            return {
                owner: live.data?.owner || null,
                mutationAccess: live.data?.mutationAccess || null
            };
        }

        const snapshot = this._getPersistedLayerSnapshot(layerId);
        const persisted = snapshot?.entities?.find?.(e => e.id === entityId);
        if (!persisted) return null;
        return {
            owner: persisted.data?.owner || null,
            mutationAccess: persisted.data?.mutationAccess || null
        };
    }

    _shouldTrackEntity(entity) {
        // Presence avatars are transient and should not be persisted as layer content.
        if (entity.type === 'core:avatar') return false;
        // Expanded-folder children are a view of the folder's persisted
        // metadata (data.children on the directory entity) — tracking them
        // would duplicate the contents as free-floating layer entities.
        if (entity.data?.transient) return false;
        return true;
    }

    _serializeEntity(entity) {
        const data = JSON.parse(JSON.stringify(entity.data || {}));
        const persistenceTransform = getEntityPersistenceTransform(entity);
        data.id = entity.id;
        data.position = {
            x: persistenceTransform.position.x,
            y: persistenceTransform.position.y,
            z: persistenceTransform.position.z
        };
        data.rotation = {
            x: persistenceTransform.rotation.x,
            y: persistenceTransform.rotation.y,
            z: persistenceTransform.rotation.z
        };
        data.scale = {
            x: persistenceTransform.scale.x,
            y: persistenceTransform.scale.y,
            z: persistenceTransform.scale.z
        };

        return {
            id: entity.id,
            type: entity.type,
            data
        };
    }

    _snapshotLayer(layerId) {
        const entitiesModule = this.grid.modules.get('core.entities');
        const entityIds = this.layerEntities.get(layerId) || new Set();
        const entities = [];

        for (const entityId of entityIds) {
            const entity = entitiesModule?.api?.get?.(entityId);
            if (!entity || !this._shouldTrackEntity(entity)) continue;
            entities.push(this._serializeEntity(entity));
        }

        // If the layer is not currently loaded in-memory, fall back to persisted snapshot.
        if (entities.length === 0 && !this.layerEntities.has(layerId)) {
            const persisted = this._getPersistedLayerSnapshot(layerId);
            if (persisted) {
                return {
                    spaceId: persisted.spaceId || null,
                    // Metadata can change while a layer is unloaded (for
                    // example, Space Map allows renaming inactive layers).
                    // Keep the persisted world content, but prefer the live
                    // metadata map so the next write does not resurrect the
                    // stale persisted name.
                    layerInfo: this.layerInfo.get(layerId) || persisted.layerInfo || null,
                    components: this._cloneComponentRecords(persisted.components, []),
                    entities: Array.isArray(persisted.entities) ? persisted.entities : []
                };
            }
        }

        return {
            spaceId: this.layers.get(layerId) || null,
            layerInfo: this.layerInfo.get(layerId) || null,
            components: this.getSpaceComponents(layerId),
            entities
        };
    }

    _stagePersistedLayerSnapshot(layerId) {
        if (!Number.isSafeInteger(layerId) || layerId < 0 || !this.layerEntities.has(layerId)) {
            return false;
        }
        if (!this.persistedState || typeof this.persistedState !== 'object') {
            this.persistedState = {
                version: 1,
                savedAt: Date.now(),
                activeLayer: layerId,
                layers: {}
            };
        }
        if (!this.persistedState.layers || typeof this.persistedState.layers !== 'object') {
            this.persistedState.layers = {};
        }

        const snapshot = this._snapshotLayer(layerId);
        this.persistedState.layers[layerId] = {
            spaceId: snapshot.spaceId,
            layerInfo: snapshot.layerInfo,
            components: snapshot.components,
            entities: snapshot.entities
        };
        this.persistedState.savedAt = Date.now();
        this._markPersistedStateMutation();
        return true;
    }

    _stagePendingEntitySnapshot(layerId, serialized) {
        if (!Number.isSafeInteger(layerId) || layerId < 0 || !serialized?.id) return false;
        if (!this.persistedState || typeof this.persistedState !== 'object') {
            this.persistedState = {
                version: 1,
                savedAt: Date.now(),
                activeLayer: this.activeLayer >= 0 ? this.activeLayer : layerId,
                layers: {}
            };
        }
        if (!this.persistedState.layers || typeof this.persistedState.layers !== 'object') {
            this.persistedState.layers = {};
        }

        let snapshot = this._getPersistedLayerSnapshot(layerId);
        if (!snapshot) {
            const info = this.layerInfo.get(layerId) || null;
            snapshot = {
                spaceId: info?.spaceId || null,
                layerInfo: this._cloneJSON(info),
                components: this.getSpaceComponents(layerId),
                entities: []
            };
            this.persistedState.layers[layerId] = snapshot;
        }

        const entities = Array.isArray(snapshot.entities)
            ? snapshot.entities.map((entry) => this._cloneJSON(entry))
            : [];
        const index = entities.findIndex((entry) => entry?.id === serialized.id);
        const saved = this._cloneJSON(serialized);
        if (index >= 0) entities[index] = saved;
        else entities.push(saved);
        snapshot.entities = entities;
        const info = this.layerInfo.get(layerId);
        if (info) snapshot.layerInfo = this._cloneJSON(info);
        this.persistedState.savedAt = Date.now();
        this._markPersistedStateMutation();
        return true;
    }

    async _releaseLayerRuntime(layerId, { notifyLifecycle = true } = {}) {
        if (notifyLifecycle) {
            await this._notifySpaceLeave(layerId, this.context);
        }
        if (!this.layerEntities.has(layerId)) return false;
        const releaseState = {
            phase: 'live',
            dirty: false,
            queued: new Map()
        };
        this._releasingLayers.set(layerId, releaseState);
        try {
            if (layerId >= 0) {
                // Switching must flush a stable live generation before any
                // runtime object is destroyed. This covers pending ingests as
                // well as ordinary spawn/remove/transform/property mutations
                // that land while the storage write is awaiting I/O.
                while (true) {
                    releaseState.dirty = false;
                    this._stagePersistedLayerSnapshot(layerId);
                    const flushGeneration = this._persistedStateGeneration;
                    await this._persistState();
                    if (!releaseState.dirty
                        && this._persistedStateGeneration === flushGeneration) break;
                }
            }
            releaseState.phase = 'unloading';
            await this.unloadLayer(layerId);

            // Completions can arrive during either the initial write or a
            // follow-up write. Drain stable batches until no queued entity is
            // left, preserving the rest of the staged layer on every pass.
            while (releaseState.queued.size) {
                const batch = [...releaseState.queued.values()];
                releaseState.queued.clear();
                for (const serialized of batch) {
                    if (!this._stagePendingEntitySnapshot(layerId, serialized)) {
                        throw new Error(`Could not stage pending entity '${serialized?.id || ''}'`);
                    }
                }
                await this._persistState();
            }
            return true;
        } catch (error) {
            if (releaseState.phase === 'live') {
                // The runtime is still authoritative. Capture any completion
                // that landed after the failed write so retry cannot omit it.
                this._stagePersistedLayerSnapshot(layerId);
                if (notifyLifecycle) {
                    await this._notifySpaceEnter(layerId, this.context);
                }
            } else {
                // Once unloading starts, queued completions no longer have a
                // live entity. Preserve every unsaved batch in memory before
                // dropping the release record.
                for (const serialized of releaseState.queued.values()) {
                    this._stagePendingEntitySnapshot(layerId, serialized);
                }
                releaseState.queued.clear();
            }
            this._schedulePersist();
            throw error;
        } finally {
            this._releasingLayers.delete(layerId);
        }
    }

    _cloneJSON(value) {
        return JSON.parse(JSON.stringify(value));
    }

    _describeCurrentWorld(spaceId) {
        const context = this.getContext();
        let layerName = 'World';
        let layerId = this.activeLayer;
        let ownerPublicKey = null;

        if (context.type === 'plaza') {
            layerName = 'Public Plaza';
            layerId = PLAZA_LAYER;
        } else if (context.type === 'visiting') {
            layerName = `Visited Layer ${context.targetLayer ?? 0}`;
            layerId = context.targetLayer ?? 0;
            ownerPublicKey = context.owner || null;
        } else {
            const info = this.layerInfo.get(this.activeLayer);
            layerName = info?.name || `Layer ${this.activeLayer}`;
            ownerPublicKey = info?.owner || context.owner || null;
        }

        return {
            context: context.type,
            ownerPublicKey,
            layerId,
            layerName,
            spaceId
        };
    }

    _queueWorldSaveMutation(work) {
        const result = this._worldSaveMutations.catch(() => {}).then(work);
        this._worldSaveMutations = result.catch(() => {});
        return result;
    }

    _queueWorldRestore(work) {
        const result = this._worldRestoreQueue.catch(() => {}).then(work);
        this._worldRestoreQueue = result.catch(() => {});
        return result;
    }

    _queueRemoteLayerWork(work) {
        const result = this._remoteLayerWork.catch(() => {}).then(work);
        this._remoteLayerWork = result.catch(() => {});
        return result;
    }

    _queueAuthoritativeBroadcast(work) {
        const result = this._authoritativeBroadcastQueue.catch(() => {}).then(work);
        this._authoritativeBroadcastQueue = result.catch(() => {});
        return result;
    }

    _worldSavesFilename() {
        const key = this.grid.modules.get('core.users')
            ?.api?.getCurrentUser?.()?.publicKey || '';
        const safe = key.replace(/[^a-zA-Z0-9]/g, '').slice(0, 16) || 'default';
        return `world_saves_${safe}.json`;
    }

    _worldRevisionKey(ownerPublicKey, layerId) {
        return `${ownerPublicKey || ''}:${layerId}`;
    }

    _loadWorldRevisions() {
        const storage = this.grid.modules.get('core.storage');
        const stored = storage?.api?.get?.(WORLD_REVISIONS_KEY, {});
        if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return;

        this.worldRevisions = new Map(
            Object.entries(stored).filter(([, revision]) => Number.isSafeInteger(revision) && revision > 0)
        );
    }

    _persistWorldRevisions() {
        const storage = this.grid.modules.get('core.storage');
        storage?.api?.set?.(
            WORLD_REVISIONS_KEY,
            Object.fromEntries(this.worldRevisions)
        );
    }

    _getWorldRevision(ownerPublicKey, layerId) {
        return this.worldRevisions.get(this._worldRevisionKey(ownerPublicKey, layerId)) || 0;
    }

    _recordWorldRevision(ownerPublicKey, layerId, revision) {
        if (!ownerPublicKey || !Number.isSafeInteger(revision) || revision <= 0) return;
        const key = this._worldRevisionKey(ownerPublicKey, layerId);
        if (revision <= (this.worldRevisions.get(key) || 0)) return;
        this.worldRevisions.set(key, revision);
        this._persistWorldRevisions();
    }

    _setWorldRevision(ownerPublicKey, layerId, revision) {
        if (!ownerPublicKey || !Number.isSafeInteger(revision) || revision < 0) return false;
        const key = this._worldRevisionKey(ownerPublicKey, layerId);
        if (revision === 0) this.worldRevisions.delete(key);
        else this.worldRevisions.set(key, revision);
        this._persistWorldRevisions();
        return true;
    }

    _nextWorldRevision(ownerPublicKey, layerId) {
        const key = this._worldRevisionKey(ownerPublicKey, layerId);
        const revision = (this.worldRevisions.get(key) || 0) + 1;
        this._recordWorldRevision(ownerPublicKey, layerId, revision);
        return revision;
    }

    async _loadWorldSaves() {
        const storage = this.grid.modules.get('core.storage');
        const stored = await storage?.api?.readFile?.(this._worldSavesFilename());

        this.worldSaves = Array.isArray(stored?.saves)
            ? stored.saves
                .filter((save) => this._isStoredWorldSave(save))
                .map((save) => {
                    const normalized = { ...save };
                    const preview = normalizeWorldSavePreview(save.preview);
                    if (preview) normalized.preview = preview;
                    else delete normalized.preview;
                    return normalized;
                })
            : [];
        this.worldSavesLoaded = true;
        console.log(`[Spaces] Loaded ${this.worldSaves.length} explicit world save(s)`);
    }

    _isStoredWorldSave(save) {
        return !!save
            && typeof save.id === 'string'
            && typeof save.name === 'string'
            && Number.isFinite(save.createdAt)
            && save.snapshot?.version === WORLD_SNAPSHOT_VERSION
            && Array.isArray(save.snapshot.entities);
    }

    async _persistWorldSaves() {
        const storage = this.grid.modules.get('core.storage');
        if (!storage?.api?.saveFile) {
            throw new Error('World save storage is unavailable');
        }

        const payload = this._cloneJSON({
            version: WORLD_SAVE_VERSION,
            saves: this.worldSaves
        });
        const result = await storage.api.saveFile(this._worldSavesFilename(), payload);
        if (result?.error) {
            throw new Error(result.error);
        }
    }

    _worldSaveMatchesTarget(save, layerId) {
        const targetOwner = this.layerInfo.get(layerId)?.owner || null;
        return save?.source?.context === 'personal'
            && save.source.layerId === layerId
            && !!targetOwner
            && save.source.ownerPublicKey === targetOwner;
    }

    // Entity IDs are global across every loaded (including hidden) layer. A
    // save loaded somewhere other than its source layer therefore receives a
    // fresh ID set, with exact ID references in nested data remapped too.
    _remapWorldSnapshotIds(rawSnapshot) {
        if (!rawSnapshot || !Array.isArray(rawSnapshot.entities)) return rawSnapshot;

        const idMap = new Map();
        for (const entity of rawSnapshot.entities) {
            const oldId = entity?.id || entity?.data?.id;
            if (typeof oldId === 'string' && oldId && !idMap.has(oldId)) {
                idMap.set(oldId, crypto.randomUUID());
            }
        }

        const remapDeep = (value) => {
            if (typeof value === 'string') return idMap.get(value) || value;
            if (Array.isArray(value)) return value.map(remapDeep);
            if (!value || typeof value !== 'object') return value;

            const result = {};
            for (const [key, child] of Object.entries(value)) {
                result[idMap.get(key) || key] = remapDeep(child);
            }
            return result;
        };

        return {
            ...rawSnapshot,
            components: remapDeep(rawSnapshot.components || []),
            entities: rawSnapshot.entities.map((entity) => {
                const oldId = entity?.id || entity?.data?.id;
                const id = idMap.get(oldId) || oldId;
                const data = remapDeep(entity?.data || {});
                data.id = id;
                return { ...entity, id, data };
            })
        };
    }

    _remapDeepIds(value, idMap) {
        if (typeof value === 'string') return idMap.get(value) || value;
        if (Array.isArray(value)) return value.map((item) => this._remapDeepIds(item, idMap));
        if (!value || typeof value !== 'object') return value;

        const result = {};
        for (const [key, child] of Object.entries(value)) {
            result[idMap.get(key) || key] = this._remapDeepIds(child, idMap);
        }
        return result;
    }

    // Remote entity ids may collide with objects in hidden personal layers
    // (default-space ids are intentionally deterministic). Keep the owner's
    // ids on the wire, but assign collision-free local ids for the visiting
    // layer and remap exact nested references consistently.
    //
    // Remapping runs before normalization, so it has to be lenient too when
    // visiting: an entity with no usable id, or a duplicate of one already
    // seen, would otherwise reject the layer here and never reach the lenient
    // path below.
    _remapRemoteSnapshot(rawSnapshot, {
        lenient = false,
        runtimeLayerId = this.activeLayer,
        idMap = null
    } = {}) {
        if (!rawSnapshot || !Array.isArray(rawSnapshot.entities)) return null;

        const entitiesModule = this.grid.modules.get('core.entities');
        if (!entitiesModule?.api?.get) return null;
        const targetIds = this.layerEntities.get(runtimeLayerId) || new Set();
        const previousIdMap = idMap instanceof Map
            ? idMap
            : this._remoteIdMapForRuntime(runtimeLayerId);
        const nextIdMap = new Map();
        const usedLocalIds = new Set();
        const usable = [];
        let skipped = 0;

        for (const raw of rawSnapshot.entities) {
            const remoteId = raw?.id || raw?.data?.id;
            if (typeof remoteId !== 'string' || !remoteId || nextIdMap.has(remoteId)) {
                if (!lenient) return null;
                skipped++;
                continue;
            }

            let localId = previousIdMap.get(remoteId) || remoteId;
            const live = entitiesModule.api.get(localId);
            if ((live && !targetIds.has(localId)) || usedLocalIds.has(localId)) {
                do {
                    localId = crypto.randomUUID();
                } while (entitiesModule.api.get(localId) || usedLocalIds.has(localId));
            }
            nextIdMap.set(remoteId, localId);
            usedLocalIds.add(localId);
            usable.push(raw);
        }

        this._lastRemapSkipped = skipped;
        return {
            idMap: nextIdMap,
            snapshot: {
                ...rawSnapshot,
                components: this._remapDeepIds(rawSnapshot.components || [], nextIdMap),
                entities: usable.map((raw) => {
                    const remoteId = raw.id || raw.data.id;
                    const localId = nextIdMap.get(remoteId);
                    const data = this._remapDeepIds(raw.data || {}, nextIdMap);
                    data.id = localId;
                    return { ...raw, id: localId, data };
                })
            }
        };
    }

    _remapRemoteDelta(delta, runtimeLayerId = this.activeLayer) {
        const remapped = { ...delta };
        const entitiesModule = this.grid.modules.get('core.entities');
        if (!entitiesModule?.api?.get) return null;
        const idMap = this._remoteIdMapForRuntime(runtimeLayerId);

        if (delta.action === 'spawn') {
            const remoteId = delta.entity?.id || delta.entity?.data?.id;
            if (typeof remoteId !== 'string' || !remoteId) return null;
            let localId = idMap.get(remoteId);
            if (!localId) {
                localId = remoteId;
                const targetIds = this.layerEntities.get(runtimeLayerId) || new Set();
                if (entitiesModule.api.get(localId) && !targetIds.has(localId)) {
                    do {
                        localId = crypto.randomUUID();
                    } while (entitiesModule.api.get(localId));
                }
                idMap.set(remoteId, localId);
            }
            const data = this._remapDeepIds(delta.entity?.data || {}, idMap);
            data.id = localId;
            remapped.entity = { ...delta.entity, id: localId, data };
        } else if (delta.action === 'remove' || delta.action === 'move') {
            const localId = idMap.get(delta.entityId);
            if (!localId) return null;
            remapped.entityId = localId;
            if (delta.action === 'move' && delta.properties) {
                remapped.properties = this._remapDeepIds(
                    delta.properties,
                    idMap
                );
            }
        } else if (delta.action === 'space-components') {
            if (!Array.isArray(delta.components)) return null;
            remapped.components = this._remapDeepIds(delta.components, idMap);
        }

        return remapped;
    }

    // Validate before removing anything. Unavailable custom types are retained
    // and instantiated as inert placeholders; only malformed/transient records
    // and ID collisions are skipped in lenient remote snapshots.
    //
    // Rejecting the whole snapshot for any one of those made a peer's world
    // unreachable because of a single object: one entity from a module they
    // have and you do not is enough, and it lands hardest on the layer someone
    // has actually built in.
    //
    // `lenient` remains a remote-only allowance for records that cannot safely
    // be retained at all. Personal saves stay strict for those structural
    // failures, while missing providers no longer force a destructive choice.
    _normalizeWorldSnapshot(rawSnapshot, targetLayerId, { lenient = false } = {}) {
        if (!rawSnapshot || rawSnapshot.version !== WORLD_SNAPSHOT_VERSION
            || !Array.isArray(rawSnapshot.entities)) {
            return null;
        }

        const entitiesModule = this.grid.modules.get('core.entities');
        if (!entitiesModule?.api?.getTypes || !entitiesModule.api.get) return null;

        const registeredTypes = new Set(entitiesModule.api.getTypes());
        const isTypeAvailable = typeof entitiesModule.api.isTypeAvailable === 'function'
            ? (type) => entitiesModule.api.isTypeAvailable(type)
            : (type) => registeredTypes.has(type);
        const targetIds = this.layerEntities.get(targetLayerId) || new Set();
        const seen = new Set();
        const entities = [];
        const skipped = { malformed: 0, transient: 0, duplicateId: 0, idInUse: 0 };
        const unavailableTypes = new Set();
        let unavailable = 0;

        for (const raw of rawSnapshot.entities) {
            try {
                if (!raw || typeof raw.type !== 'string' || !raw.type
                    || !raw.data || typeof raw.data !== 'object' || Array.isArray(raw.data)) {
                    if (!lenient) return null;
                    skipped.malformed++;
                    continue;
                }
                if (raw.type === 'core:avatar' || raw.data.transient) {
                    if (!lenient) return null;
                    skipped.transient++;
                    continue;
                }
                const id = raw.id || raw.data.id;
                if (typeof id !== 'string' || !id || seen.has(id)) {
                    if (!lenient) return null;
                    skipped.duplicateId++;
                    continue;
                }

                const live = entitiesModule.api.get(id);
                if (live && !targetIds.has(id)) {
                    if (!lenient) return null;
                    skipped.idInUse++;
                    continue;
                }

                const data = this._cloneJSON(raw.data);
                data.id = id;
                seen.add(id);
                entities.push({ id, type: raw.type, data });
                if (!isTypeAvailable(raw.type)) {
                    unavailable++;
                    unavailableTypes.add(raw.type);
                }
            } catch (e) {
                if (!lenient) return null;
                skipped.malformed++;
            }
        }

        const skippedTotal = Object.values(skipped).reduce((sum, count) => sum + count, 0);
        if (skippedTotal) {
            console.warn(
                `[Spaces] Skipped ${skippedTotal} of ${rawSnapshot.entities.length} entities in a world snapshot`,
                skipped
            );
        }
        if (unavailable) {
            console.info(
                `[Spaces] Retained ${unavailable} unavailable entities as placeholders`,
                { types: [...unavailableTypes] }
            );
        }

        // Off the returned object: this snapshot gets persisted, and a
        // diagnostic counter has no business in a saved world.
        this._lastSnapshotSkipped = skippedTotal;
        this._lastSnapshotUnavailable = unavailable;
        this._lastSnapshotUnavailableTypes = [...unavailableTypes];
        const components = this._cloneComponentRecords(rawSnapshot.components, []);
        return { version: WORLD_SNAPSHOT_VERSION, components, entities };
    }

    async _replaceLayerTransaction(snapshot, layerId, {
        persist = false,
        reason = 'world-save',
        manageLock = true,
        emitReplaced = true,
        pendingContext = null,
        history = null,
        invalidatePending = true
    } = {}) {
        // Let UI state machines cancel gestures before the rollback snapshot is
        // captured, so an in-progress drag cannot leak into either world.
        this.grid.modules.emit('world:before-replace', { layerId, reason });
        const previous = {
            version: WORLD_SNAPSHOT_VERSION,
            components: this.getSpaceComponents(layerId),
            entities: this._cloneJSON(this._snapshotLayer(layerId).entities || [])
        };

        if (invalidatePending) {
            this._invalidatePendingLayer(layerId, pendingContext || this.context);
        }

        if (manageLock) this._restoringLayers.add(layerId);
        this._persistSuspendDepth++;
        const hadScheduledPersist = !!this.persistTimer;
        if (this.persistTimer) {
            clearTimeout(this.persistTimer);
            this.persistTimer = null;
        }

        let replaced = false;
        try {
            await this._replaceLayerEntities(snapshot, layerId, reason);
            if (persist) await this._persistState();
            // A ref failure must undo the world before any replacement is
            // announced. No further fallible writes follow a successful move.
            if (history?.advance) await history.advance();
            replaced = true;
        } catch (e) {
            console.error('[Spaces] World restore failed; rolling back:', e);
            try {
                history?.restoreMetadata();
                await this._replaceLayerEntities(previous, layerId, `${reason}-rollback`);
                if (persist) await this._persistState();
            } catch (rollbackError) {
                console.error('[Spaces] World restore rollback failed:', rollbackError);
            }
        } finally {
            const persistAgain = this._persistSuspendDepth === 1
                && ((!persist && hadScheduledPersist)
                    || (this._persistPending && (persist || layerId >= 0)));
            this._persistSuspendDepth--;
            if (this._persistSuspendDepth === 0) this._persistPending = false;
            if (manageLock) this._restoringLayers.delete(layerId);
            if (persistAgain) this._schedulePersist();
        }

        if (replaced && emitReplaced) {
            this.grid.modules.emit('world:replaced', { layerId, reason });
        }
        return replaced;
    }

    async _replaceLayerEntities(snapshot, layerId, reason) {
        const entitiesModule = this.grid.modules.get('core.entities');
        if (!entitiesModule?.api?.remove || !entitiesModule.api.spawn) {
            throw new Error('Entities module is unavailable');
        }

        const oldIds = [...(this.layerEntities.get(layerId) || [])];
        this._syncSuspendDepth++;
        try {
            for (const id of oldIds) {
                entitiesModule.api.remove(id, { reason });
            }

            const tracked = new Set();
            this.layerEntities.set(layerId, tracked);
            this.layerComponents.set(
                layerId,
                this._cloneComponentRecords(snapshot.components, [])
            );
            for (const entityDef of snapshot.entities) {
                const entity = await entitiesModule.api.spawn(entityDef.type, {
                    ...entityDef.data,
                    id: entityDef.id
                }, {
                    allowUnavailableType: true,
                    preserveSerializedData: true,
                    requiredId: entityDef.id
                });
                if (!entity || entity.id !== entityDef.id) {
                    if (entity?.id) {
                        entitiesModule.api.remove(entity.id, { reason: `${reason}-invalid-id` });
                    }
                    throw new Error(`Could not restore entity '${entityDef.id}' (${entityDef.type})`);
                }
                tracked.add(entity.id);
                this._setEntityLayerVisibility(entity, this._isLayerVisible(layerId));
                this._applyEntityLayerRenderOrder(entity, layerId);
            }
        } finally {
            this._syncSuspendDepth--;
        }
        this.grid.modules.emit('space:components-changed', {
            layerId,
            components: this.getSpaceComponents(layerId)
        });
    }

    _schedulePersist() {
        this._markPersistedStateMutation();
        if (this._persistSuspendDepth > 0) {
            this._persistPending = true;
            return;
        }
        if (this.persistTimer) {
            clearTimeout(this.persistTimer);
        }

        this.persistTimer = setTimeout(() => {
            this.persistTimer = null;
            this._persistState().catch((e) => {
                console.error('[Spaces] Failed to persist space state:', e);
            });
        }, 200);
    }

    _markPersistedStateMutation() {
        this._persistedStateGeneration++;
    }

    _persistState() {
        const run = () => this._persistStateNow();
        const pending = this._persistQueue.then(run, run);
        this._persistQueue = pending.catch(() => {});
        return pending;
    }

    async _persistStateNow() {
        const storage = this.grid.modules.get('core.storage');
        if (!storage?.api?.saveFile) return;
        const snapshotGeneration = this._persistedStateGeneration;

        const layerIds = new Set();
        for (const id of this.layerInfo.keys()) {
            if (id >= 0) layerIds.add(id);
        }
        for (const id of this.layerEntities.keys()) {
            if (id >= 0) layerIds.add(id);
        }

        const layers = {};
        for (const layerId of layerIds) {
            const snapshot = this._snapshotLayer(layerId);
            const info = snapshot.layerInfo || {
                id: layerId,
                name: `Layer ${layerId}`,
                owner: null,
                spaceId: snapshot.spaceId,
                created: Date.now()
            };

            layers[layerId] = {
                spaceId: snapshot.spaceId,
                layerInfo: info,
                components: snapshot.components,
                entities: snapshot.entities
            };
        }

        const payload = {
            version: 1,
            savedAt: Date.now(),
            activeLayer: this.activeLayer >= 0 ? this.activeLayer : this.getSavedActiveLayer(),
            backgroundLoadedLayers: [...this.backgroundLoadedLayers]
                .filter((id) => Number.isSafeInteger(id) && id >= 0)
                .sort((a, b) => a - b),
            overlayLayers: [...this.overlayLayers]
                .filter((id) => Number.isSafeInteger(id)
                    && id >= 0
                    && this.backgroundLoadedLayers.has(id))
                .sort((a, b) => a - b),
            layerOrder: [...this._reconcileLayerOrder()],
            layers
        };

        const result = await storage.api.saveFile(SPACE_STATE_FILE, payload);
        if (result?.error) throw new Error(result.error);
        if (this._persistedStateGeneration === snapshotGeneration) {
            this.persistedState = payload;
        } else {
            // A cold-layer edit or late ingest changed the authoritative
            // staged state while this write was in flight. Keep that newer
            // in-memory state and guarantee a serialized follow-up write.
            this._schedulePersist();
        }
    }

    async _loadPersistedState() {
        const storage = this.grid.modules.get('core.storage');
        if (!storage?.api?.readFile) return;

        try {
            const data = await storage.api.readFile(SPACE_STATE_FILE);
            if (!data || typeof data !== 'object' || !data.layers) return;

            const users = this.grid.modules.get('core.users');
            const currentPublicKey = users?.api?.getCurrentUser?.()?.publicKey || null;

            const normalizedLayers = {};
            for (const [rawId, layer] of Object.entries(data.layers)) {
                const layerId = Number(rawId);
                if (Number.isNaN(layerId)) continue;
                const normalizedLayer = {
                    ...layer,
                    components: this._cloneComponentRecords(layer?.components, [])
                };
                normalizedLayers[layerId] = normalizedLayer;

                if (layer?.layerInfo) {
                    const info = {
                        ...layer.layerInfo,
                        id: layerId
                    };

                    // Personal layers (id >= 0) always belong to the local user.
                    // Persisted state can carry an owner key from a previous
                    // identity, which would deny the user access to their own
                    // layer — reconcile it to the current identity.
                    if (layerId >= 0 && currentPublicKey && info.owner !== currentPublicKey) {
                        if (info.owner) {
                            console.warn(`[Spaces] Layer ${layerId} owner is stale, reassigning to current identity`);
                        }
                        info.owner = currentPublicKey;
                        normalizedLayer.layerInfo = { ...layer.layerInfo, owner: currentPublicKey };
                    }

                    this.layerInfo.set(layerId, info);
                }
            }

            this.persistedState = {
                ...data,
                layers: normalizedLayers
            };
            this.backgroundLoadedLayers = new Set(
                (Array.isArray(data.backgroundLoadedLayers)
                    ? data.backgroundLoadedLayers
                    : [])
                    .map(Number)
                    .filter((id) => Number.isSafeInteger(id)
                        && id >= 0
                        && Object.hasOwn(normalizedLayers, id))
            );
            this.overlayLayers = new Set(
                (Array.isArray(data.overlayLayers) ? data.overlayLayers : [])
                    .map(Number)
                    .filter((id) => Number.isSafeInteger(id)
                        && id >= 0
                        && this.backgroundLoadedLayers.has(id)
                        && Object.hasOwn(normalizedLayers, id))
            );
            this.layerOrder = Array.isArray(data.layerOrder)
                ? data.layerOrder.map(Number)
                : [];
            this._reconcileLayerOrder();
            this._reconcileOverlayLayers();

            console.log(`[Spaces] Loaded persisted state with ${Object.keys(normalizedLayers).length} layers`);
        } catch (e) {
            console.log('[Spaces] No persisted space state found');
        }
    }

    _getPersistedLayerSnapshot(layerId) {
        if (!this.persistedState?.layers) return null;
        return this.persistedState.layers[layerId] || this.persistedState.layers[String(layerId)] || null;
    }

    async _loadSnapshotIntoLayer(snapshot, layerId, { isRemote = false, ownerPublicKey = null, remoteLayerId = null } = {}) {
        await this.unloadLayer(layerId);

        const spaceId = snapshot?.spaceId || null;
        this.layers.set(layerId, spaceId);
        this.layerEntities.set(layerId, new Set());
        this.layerComponents.set(
            layerId,
            this._cloneComponentRecords(snapshot?.components, [])
        );

        if (!isRemote && snapshot?.layerInfo) {
            this.layerInfo.set(layerId, {
                ...snapshot.layerInfo,
                id: layerId
            });
        }

        if (isRemote) {
            this.layerInfo.set(layerId, {
                id: layerId,
                name: `Remote Layer ${remoteLayerId ?? 0}`,
                owner: ownerPublicKey,
                spaceId,
                created: Date.now()
            });
        }

        const entitiesModule = this.grid.modules.get('core.entities');

        this._syncSuspendDepth++;
        try {
            for (const entityDef of snapshot?.entities || []) {
                const data = {
                    ...(entityDef.data || {}),
                    ...(entityDef.id ? { id: entityDef.id } : {})
                };
                const entity = await entitiesModule?.api?.spawn?.(entityDef.type, data, {
                    allowUnavailableType: true,
                    preserveSerializedData: true,
                    ...(entityDef.id ? { requiredId: entityDef.id } : {})
                });
                if (!entity) continue;

                this.layerEntities.get(layerId).add(entity.id);
                this._setEntityLayerVisibility(entity, this._isLayerVisible(layerId));
                this._applyEntityLayerRenderOrder(entity, layerId);
            }
        } finally {
            this._syncSuspendDepth--;
        }
        this.grid.modules.emit('space:components-changed', {
            layerId,
            components: this.getSpaceComponents(layerId)
        });
    }

    // --- Replicated plaza state ---

    _recordPlazaDelta(delta) {
        const state = this.plazaState;

        if (delta.action === 'space-components') {
            return;
        } else if (delta.action === 'spawn' && delta.entity?.id) {
            if (state.removed[delta.entity.id]) return;
            if (!state.entities.some(e => e.id === delta.entity.id)) {
                state.entities.push(delta.entity);
            }
        } else if (delta.action === 'remove' && delta.entityId) {
            state.entities = state.entities.filter(e => e.id !== delta.entityId);
            delete state.overrides[delta.entityId];
            // Tombstone so stale peers can't resurrect it during sync merges.
            state.removed[delta.entityId] = Date.now();
        } else if (delta.action === 'move' && delta.entityId) {
            const target = state.entities.find(e => e.id === delta.entityId);
            if (target?.data) {
                if (delta.position) target.data.position = delta.position;
                if (delta.rotation) target.data.rotation = delta.rotation;
                if (delta.scale) target.data.scale = delta.scale;
                this._applyEntityPropertyPatch(target, delta.properties);
            } else {
                // Baseline entity from the space definition — keep a transform override.
                const previous = state.overrides[delta.entityId] || {};
                const properties = delta.properties === undefined
                    ? previous.properties
                    : {
                        ...(previous.properties || {}),
                        ...delta.properties
                    };
                state.overrides[delta.entityId] = {
                    position: delta.position || previous.position,
                    rotation: delta.rotation || previous.rotation,
                    scale: delta.scale || previous.scale,
                    properties
                };
            }
        } else {
            return;
        }

        this._schedulePlazaPersist();
    }

    // Overlay the replicated plaza state onto the loaded plaza layer:
    // remove tombstoned baseline entities, spawn community entities,
    // apply transform overrides.
    async _applyPlazaStateLive() {
        const entitiesModule = this.grid.modules.get('core.entities');
        if (!entitiesModule?.api || !this.layerEntities.has(PLAZA_LAYER)) return;

        const tracked = this.layerEntities.get(PLAZA_LAYER);

        this._syncSuspendDepth++;
        try {
            for (const id of Object.keys(this.plazaState.removed)) {
                if (tracked.has(id)) {
                    entitiesModule.api.remove(id);
                }
            }

            for (const def of this.plazaState.entities) {
                if (!def?.id || !def.type || entitiesModule.api.get(def.id)) continue;

                const entity = await entitiesModule.api.spawn(def.type, {
                    ...(def.data || {}),
                    id: def.id
                }, {
                    allowUnavailableType: true,
                    preserveSerializedData: true,
                    requiredId: def.id
                });
                if (!entity) continue;

                tracked.add(entity.id);
                this._setEntityLayerVisibility(entity, this.activeLayer === PLAZA_LAYER);
            }

            for (const [id, t] of Object.entries(this.plazaState.overrides)) {
                const entity = entitiesModule.api.get(id);
                if (!entity || !tracked.has(id)) continue;
                if (t?.position) {
                    entity.position.set(t.position.x || 0, t.position.y || 0, t.position.z || 0);
                }
                if (t?.rotation) {
                    entity.rotation.set(t.rotation.x || 0, t.rotation.y || 0, t.rotation.z || 0);
                }
                if (t?.scale) {
                    entity.scale.set(t.scale.x || 1, t.scale.y || 1, t.scale.z || 1);
                }
                this._applyEntityPropertyPatch(entity, t?.properties);
            }
        } finally {
            this._syncSuspendDepth--;
        }
    }

    // Union-merge a peer's plaza state into ours. Tombstones win over
    // entities; entities/overrides are adopted when we don't have them.
    _mergePlazaState(remote) {
        if (!remote || typeof remote !== 'object') return;

        const state = this.plazaState;
        let changed = false;

        for (const [id, ts] of Object.entries(remote.removed || {})) {
            if (!state.removed[id]) {
                state.removed[id] = ts || Date.now();
                changed = true;
            }
            const before = state.entities.length;
            state.entities = state.entities.filter(e => e.id !== id);
            if (state.entities.length !== before) changed = true;
            delete state.overrides[id];
        }

        for (const def of remote.entities || []) {
            if (!def?.id || !def.type || state.removed[def.id]) continue;
            if (!state.entities.some(e => e.id === def.id)) {
                state.entities.push(def);
                changed = true;
            }
        }

        for (const [id, t] of Object.entries(remote.overrides || {})) {
            if (!state.removed[id] && !state.overrides[id]) {
                state.overrides[id] = t;
                changed = true;
            }
        }

        if (changed) {
            this._schedulePlazaPersist();
            if (this.context.type === 'plaza') {
                this._applyPlazaStateLive().catch((e) => {
                    console.error('[Spaces] Failed to apply merged plaza state:', e);
                });
            }
        }
    }

    _requestPlazaSync() {
        const network = this.grid.modules.get('core.network');
        if (!network?.api?.broadcast) return;
        if (network.api.getConnectionStatus?.() !== 'connected') return;

        // Our state rides along so responders catch up too (two-way sync).
        network.api.broadcast({
            type: 'plaza-sync-request',
            state: this.plazaState
        });
    }

    _onPlazaSyncRequest(msg) {
        if (msg?.data?.type !== 'plaza-sync-request') return;

        this._mergePlazaState(msg.data.state);

        const network = this.grid.modules.get('core.network');
        if (msg.from) {
            network?.api?.sendMessage?.(msg.from, {
                type: 'plaza-sync-response',
                state: this.plazaState
            });
        }
    }

    _onPlazaSyncResponse(data) {
        this._mergePlazaState(data?.state);
    }

    listNetworkLayers() {
        const network = this.grid.modules.get('core.network');
        if (!LIVE_NETWORK_STATUSES.has(network?.api?.getConnectionStatus?.())) return [];

        const peersByKey = new Map(
            (network.api.getPeers?.() || [])
                .filter((peer) => typeof peer?.publicKey === 'string' && peer.publicKey)
                .map((peer) => [peer.publicKey, peer])
        );
        const result = [];

        for (const [ownerPublicKey, catalog] of this.networkLayerCatalogs) {
            const peer = peersByKey.get(ownerPublicKey);
            if (!peer || !Array.isArray(catalog?.layers)) continue;
            for (const layer of catalog.layers) {
                const runtimeLayerId = this._findRemoteLayerRuntime(
                    ownerPublicKey,
                    layer.id
                );
                result.push({
                    ownerPublicKey,
                    ownerName: peer.name || catalog.ownerName || 'Unknown User',
                    peerId: peer.id || catalog.peerId || null,
                    id: layer.id,
                    name: layer.name,
                    accessLevel: layer.accessLevel,
                    runtimeLayerId,
                    active: runtimeLayerId !== null
                        && runtimeLayerId === this.activeLayer,
                    overlay: runtimeLayerId !== null
                        && this.overlayLayers.has(runtimeLayerId)
                });
            }
        }

        return result.sort((left, right) => {
            const ownerOrder = left.ownerName.localeCompare(right.ownerName);
            return ownerOrder || left.id - right.id || left.name.localeCompare(right.name);
        });
    }

    refreshNetworkLayers({ force = false } = {}) {
        const network = this.grid.modules.get('core.network');
        if (!LIVE_NETWORK_STATUSES.has(network?.api?.getConnectionStatus?.())) return 0;

        const peers = (network.api.getPeers?.() || []).filter(
            (peer) => typeof peer?.publicKey === 'string' && peer.publicKey && peer.id
        );
        const connectedKeys = new Set(peers.map((peer) => peer.publicKey));
        let changed = false;
        for (const ownerPublicKey of this.networkLayerCatalogs.keys()) {
            if (connectedKeys.has(ownerPublicKey)) continue;
            this.networkLayerCatalogs.delete(ownerPublicKey);
            this._networkLayerCatalogRequestedAt.delete(ownerPublicKey);
            changed = true;
        }
        if (changed) this.grid.modules.emit('network-layers:changed');

        let requested = 0;
        const now = Date.now();
        for (const peer of peers) {
            const lastRequested = this._networkLayerCatalogRequestedAt.get(peer.publicKey) || 0;
            if (!force && now - lastRequested < NETWORK_LAYER_CATALOG_REQUEST_INTERVAL_MS) {
                continue;
            }
            network.api.sendMessage?.(peer.id, {
                type: 'space-layer-catalog-request',
                ownerPublicKey: peer.publicKey
            });
            this._networkLayerCatalogRequestedAt.set(peer.publicKey, now);
            requested++;
        }
        return requested;
    }

    _networkLayerCatalogFor(requesterPublicKey) {
        if (!requesterPublicKey) return [];
        const permissions = this.grid.modules.get('core.permissions');
        const users = this.grid.modules.get('core.users');
        const currentUserKey = users?.api?.getCurrentUser?.()?.publicKey || null;

        return this.listLayers()
            .filter((layer) => (!layer.owner || layer.owner === currentUserKey)
                && (permissions?.api?.canUserVisitLayer
                    ? permissions.api.canUserVisitLayer(requesterPublicKey, layer.id)
                    : (permissions?.api?.getLevel?.(requesterPublicKey, layer.id) ?? 0) > 0))
            .slice(0, NETWORK_LAYER_CATALOG_MAX_LAYERS)
            .map((layer) => ({
                id: layer.id,
                name: String(layer.name || `Layer ${layer.id}`)
                    .trim()
                    .slice(0, NETWORK_LAYER_CATALOG_MAX_NAME_LENGTH),
                ...(this._avatarRolesForLayer(layer.id) !== null
                    ? { avatarRoles: this._avatarRolesForLayer(layer.id) } : {}),
                accessLevel: Math.max(1, Math.min(
                    4,
                    permissions?.api?.getLevel?.(requesterPublicKey, layer.id) ?? 1
                ))
            }));
    }

    async _sendNetworkLayerCatalog(peer) {
        const network = this.grid.modules.get('core.network');
        const users = this.grid.modules.get('core.users');
        const ownerPublicKey = users?.api?.getCurrentUser?.()?.publicKey || null;
        if (!peer?.id || !peer.publicKey || !ownerPublicKey
            || !network?.api?.sendSignedToPeer) return false;

        await network.api.sendSignedToPeer(peer.id, 'space-layer-catalog-response', {
            ownerPublicKey,
            layers: this._networkLayerCatalogFor(peer.publicKey)
        });
        return true;
    }

    _publishNetworkLayerCatalogs() {
        const network = this.grid.modules.get('core.network');
        if (network?.api?.getConnectionStatus?.() !== 'connected') return;
        for (const peer of network.api.getPeers?.() || []) {
            this._sendNetworkLayerCatalog(peer).catch((error) => {
                console.warn('[Spaces] Could not publish a network layer catalog:', error);
            });
        }
    }

    _onNetworkLayerCatalogRequest(data) {
        const fromPeerId = data?.fromPeerId;
        const network = this.grid.modules.get('core.network');
        const peer = network?.api?.getPeerById?.(fromPeerId);
        const currentUserKey = this.grid.modules.get('core.users')?.api
            ?.getCurrentUser?.()?.publicKey || null;
        if (!peer?.publicKey || !currentUserKey
            || (data.ownerPublicKey && data.ownerPublicKey !== currentUserKey)) return;

        this._sendNetworkLayerCatalog(peer).catch((error) => {
            console.warn('[Spaces] Could not answer a network layer catalog request:', error);
        });
    }

    _onNetworkLayerCatalogResponse(message) {
        const payload = message?.payload;
        const network = this.grid.modules.get('core.network');
        const peer = network?.api?.getPeerById?.(message?.fromPeerId);
        if (message?.verified !== true
            || !message.signer
            || !peer?.publicKey
            || peer.publicKey !== message.signer
            || payload?.ownerPublicKey !== message.signer
            || !Array.isArray(payload.layers)) {
            console.warn('[Spaces] Ignoring unauthenticated network layer catalog');
            return;
        }

        const layers = [];
        const seen = new Set();
        for (const raw of payload.layers.slice(0, NETWORK_LAYER_CATALOG_MAX_LAYERS)) {
            const id = Number(raw?.id);
            const name = typeof raw?.name === 'string'
                ? raw.name.trim().slice(0, NETWORK_LAYER_CATALOG_MAX_NAME_LENGTH)
                : '';
            const accessLevel = Number(raw?.accessLevel);
            if (!Number.isSafeInteger(id) || id < 0 || seen.has(id) || !name
                || !Number.isInteger(accessLevel) || accessLevel < 1 || accessLevel > 4) {
                continue;
            }
            seen.add(id);
            const previous = this.networkLayerCatalogs.get(message.signer)?.layers?.find((layer) => layer.id === id);
            const signedAt = Number(message.timestamp);
            const roleDataIsFresh = Number.isFinite(signedAt)
                && Math.abs(Date.now() - signedAt) <= 5 * 60 * 1000
                && signedAt >= (previous?.avatarRoleUpdatedAt || 0);
            const avatarRoles = roleDataIsFresh ? normalizeAvatarRoleLevels(raw.avatarRoles) : null;
            layers.push({ id, name, accessLevel,
                ...(avatarRoles !== null ? { avatarRoles, avatarRoleUpdatedAt: signedAt }
                    : previous?.avatarRoles ? { avatarRoles: previous.avatarRoles, avatarRoleUpdatedAt: previous.avatarRoleUpdatedAt } : {})
            });
        }

        this.networkLayerCatalogs.set(message.signer, {
            ownerName: peer.name || 'Unknown User',
            peerId: peer.id,
            layers,
            receivedAt: Date.now()
        });
        this.grid.modules.emit('network-layers:changed', {
            ownerPublicKey: message.signer,
            layerCount: layers.length
        });
    }

    _onPeerJoined(peer) {
        this.refreshNetworkLayers({ force: true });
        // A fresh peer may hold newer plaza state (e.g. we were offline).
        if (this.context.type === 'plaza') {
            this._requestPlazaSync();
        }
        if (peer?.publicKey) {
            if (this.context.type === 'visiting'
                && peer.publicKey === this.context.owner) {
                this._retryPendingVisitingEntities();
            }
            this._refreshRemoteLayerRuntimes(peer.publicKey).catch((error) => {
                console.error('[Spaces] Failed to refresh reconnected network layers:', error);
            });
        }
    }

    _onPeerLeft(peer) {
        const ownerPublicKey = peer?.publicKey || null;
        if (!ownerPublicKey) return;
        this._networkLayerCatalogRequestedAt.delete(ownerPublicKey);
        if (!this.networkLayerCatalogs.delete(ownerPublicKey)) return;
        this.grid.modules.emit('network-layers:changed', { ownerPublicKey, disconnected: true });
    }

    // Only a real change in connectivity is acted on. A socket flapping between
    // 'connected' and 'unstable' as latency crosses a threshold is still the
    // same live session, and re-requesting every peer's catalog on each flip
    // would put a request storm on exactly the link that is already struggling.
    _onNetworkStatusChanged({ status } = {}) {
        const live = LIVE_NETWORK_STATUSES.has(status);
        const wasLive = this._networkWasLive;
        this._networkWasLive = live;

        if (!live) {
            // A real drop: the peers behind these catalogs are gone.
            if (!wasLive) return;
            this.networkLayerCatalogs.clear();
            this._networkLayerCatalogRequestedAt.clear();
            this.grid.modules.emit('network-layers:changed', { disconnected: true });
            return;
        }

        // Degrading is not an event to act on — the socket is open and the
        // catalogs still describe reachable peers, so they stay put.
        if (status === 'unstable') return;

        // Healthy again (or newly connected): re-request. The request throttle
        // is deliberately left intact, so a link flapping across the health
        // threshold cannot turn into a request storm on the very link that is
        // already struggling.
        const requested = this.refreshNetworkLayers();
        this.grid.modules.emit('network-layers:changed', {
            connected: true,
            requested
        });
    }

    _schedulePlazaPersist() {
        if (this.plazaPersistTimer) {
            clearTimeout(this.plazaPersistTimer);
        }

        this.plazaPersistTimer = setTimeout(() => {
            this.plazaPersistTimer = null;
            this._persistPlazaState().catch((e) => {
                console.error('[Spaces] Failed to persist plaza state:', e);
            });
        }, 200);
    }

    async _persistPlazaState() {
        const storage = this.grid.modules.get('core.storage');
        if (!storage?.api?.saveFile) return;

        await storage.api.saveFile(PLAZA_STATE_FILE, {
            version: 1,
            savedAt: Date.now(),
            ...this.plazaState
        });
    }

    async _loadPlazaState() {
        const storage = this.grid.modules.get('core.storage');
        if (!storage?.api?.readFile) return;

        try {
            const data = await storage.api.readFile(PLAZA_STATE_FILE);
            if (!data || typeof data !== 'object') return;

            this.plazaState = {
                entities: Array.isArray(data.entities) ? data.entities : [],
                removed: data.removed && typeof data.removed === 'object' ? data.removed : {},
                overrides: data.overrides && typeof data.overrides === 'object' ? data.overrides : {}
            };

            const cutoff = Date.now() - PLAZA_TOMBSTONE_TTL_MS;
            for (const [id, ts] of Object.entries(this.plazaState.removed)) {
                if (!ts || ts < cutoff) {
                    delete this.plazaState.removed[id];
                }
            }

            console.log(`[Spaces] Loaded plaza state: ${this.plazaState.entities.length} entities, ${Object.keys(this.plazaState.removed).length} tombstones`);
        } catch (e) {
            console.log('[Spaces] No persisted plaza state found');
        }
    }

    _setupNetworkListeners() {
        const network = this.grid.modules.get('core.network');
        if (!network?.api?.on) return;

        network.api.on('space-layer-request', this._onLayerRequest);
        network.api.on('space-layer-response', this._onLayerResponse);
        network.api.on('space-layer-catalog-request', this._onNetworkLayerCatalogRequest);
        network.api.on('space-layer-catalog-response', this._onNetworkLayerCatalogResponse);
        network.api.on('broadcast', this._onRemoteEntityBroadcast);
        network.api.on('layer-entity', this._onSignedLayerEntity);
        network.api.on('layer-entity-request', this._onLayerEntityRequest);
        network.api.on('layer-entity-response', this._onLayerEntityResponse);
        network.api.on('layer-kick', this._onLayerKick);
        network.api.on(WORLD_SNAPSHOT_REPLACED, this._onWorldSnapshotReplaced);
        network.api.on('broadcast', this._onPlazaSyncRequest);
        network.api.on('plaza-sync-response', this._onPlazaSyncResponse);
        network.api.on('peer-joined', this._onPeerJoined);
        network.api.on('peer-left', this._onPeerLeft);
        network.api.on('peer-disconnected', this._onPeerLeft);
        network.api.on('status-changed', this._onNetworkStatusChanged);
        network.api.on('connected', this._onNetworkConnected);
    }

    _onNetworkConnected() {
        this.refreshNetworkLayers({ force: true });
        const retriedPending = this._retryPendingVisitingEntities();
        this._refreshRemoteLayerRuntimes(null, {
            excludeRuntimeLayerId: retriedPending ? this.activeLayer : null
        }).catch((error) => {
            console.error('[Spaces] Failed to refresh the remote overlay composition:', error);
        });
        if (!retriedPending && !this.remoteLayerRuntimes.size) {
            this._resyncVisitingLayer();
        }
    }

    _resyncVisitingLayer() {
        if (this.context.type !== 'visiting') return;
        return this._resyncRemoteLayer(
            this.context.owner,
            this.context.targetLayer ?? 0
        );
    }

    _resyncRemoteLayer(owner, layerId) {
        if (!this._acceptingWorldSaveOperations || !owner) return;
        const runtimeLayerId = this._findRemoteLayerRuntime(owner, layerId);
        if (runtimeLayerId === null && this.context.type !== 'visiting') return;
        if (this._pendingLayerEntry) {
            this._pendingLayerEntry.needsResync = true;
            return;
        }
        if (this._resyncPromise) {
            this._resyncRequested = { owner, layerId: Number(layerId) };
            return this._resyncPromise;
        }

        const asOverlay = runtimeLayerId !== null
            && runtimeLayerId !== this.activeLayer;
        this._resyncPromise = this._enterRemoteLayer(owner, layerId, {
            asOverlay,
            runtimeLayerId
        })
            .catch((e) => {
                console.error('[Spaces] Failed to resync remote layer:', e);
                return false;
            })
            .finally(() => {
                this._resyncPromise = null;
                if (this._resyncRequested) {
                    const requested = this._resyncRequested;
                    this._resyncRequested = false;
                    queueMicrotask(() => this._resyncRemoteLayer(
                        requested.owner,
                        requested.layerId
                    ));
                }
            });
        return this._resyncPromise;
    }

    async _refreshRemoteLayerRuntimes(ownerPublicKey = null, {
        excludeRuntimeLayerId = null
    } = {}) {
        const targets = [...this.remoteLayerRuntimes.entries()]
            .filter(([, remote]) => !ownerPublicKey
                || remote.ownerPublicKey === ownerPublicKey)
            .filter(([runtimeLayerId]) =>
                runtimeLayerId !== excludeRuntimeLayerId)
            .map(([runtimeLayerId, remote]) => ({
                runtimeLayerId,
                owner: remote.ownerPublicKey,
                layerId: remote.layerId,
                asOverlay: runtimeLayerId !== this.activeLayer
            }));
        for (const target of targets) {
            await this._enterRemoteLayer(target.owner, target.layerId, {
                asOverlay: target.asOverlay,
                runtimeLayerId: target.runtimeLayerId
            });
        }
        return targets.length;
    }

    // Eject a visitor from one of our layers without changing their permissions.
    kickVisitor(publicKey, layerId = 0) {
        const permissions = this.grid.modules.get('core.permissions');
        if (permissions && !permissions.api.can('space:kick', { layerId })) {
            console.warn(`[Spaces] Not authorized to kick from layer ${layerId}`);
            return false;
        }

        const users = this.grid.modules.get('core.users');
        const myPublicKey = users?.api?.getCurrentUser?.()?.publicKey;
        const network = this.grid.modules.get('core.network');
        if (!myPublicKey || !network?.api?.sendToPublicKey) return false;

        const sent = network.api.sendToPublicKey(publicKey, {
            type: 'layer-kick',
            ownerPublicKey: myPublicKey,
            layerId
        });

        if (sent) {
            this.grid.modules.emit('layer:kicked', { publicKey, layerId });
        }
        return !!sent;
    }

    // Re-check visitors after an access policy or friendship change. A targeted
    // public key is safe to message even when it is in another layer because
    // the receiver authenticates the owner and ignores non-matching contexts.
    revalidateVisitors(layerId = 0, publicKey = null) {
        const permissions = this.grid.modules.get('core.permissions');
        if (!permissions?.api?.canUserVisitLayer) return [];

        const users = this.grid.modules.get('core.users');
        const ownerPublicKey = users?.api?.getCurrentUser?.()?.publicKey || null;
        const candidates = new Set();

        if (publicKey) {
            candidates.add(publicKey);
        } else {
            const presences = this.grid.modules.get('core.presence')?.api
                ?.getRemotePresences?.() || [];
            for (const presence of presences) {
                const activity = presence?.activity;
                if (!presence?.publicKey
                    || activity?.context !== 'visiting'
                    || activity.owner !== ownerPublicKey
                    || (activity.layerId ?? 0) !== layerId) {
                    continue;
                }
                candidates.add(presence.publicKey);
            }
        }

        const kicked = [];
        for (const candidate of candidates) {
            if (candidate === ownerPublicKey
                || permissions.api.canUserVisitLayer(candidate, layerId)) {
                continue;
            }
            if (this.kickVisitor(candidate, layerId)) kicked.push(candidate);
        }
        return kicked;
    }

    _onLayerKick(data) {
        const layerId = data?.layerId ?? 0;

        // Only honor kicks from the authenticated owner of a layer currently
        // present in our active composition.
        const network = this.grid.modules.get('core.network');
        const senderKey = network?.api?.getPeerById?.(data?.fromPeerId)?.publicKey;
        if (!senderKey || senderKey !== data?.ownerPublicKey) return;
        const runtimeLayerId = this._findRemoteLayerRuntime(senderKey, layerId);
        if (runtimeLayerId === null) return;

        this.grid.modules.get('core.permissions')?.api
            ?.clearRemoteAccess?.(senderKey, layerId);

        const ui = this.grid.modules.get('core.ui');
        ui?.api?.showNotification?.('You were removed from this layer by its owner', 3000);
        if (runtimeLayerId === this.activeLayer) {
            this.returnToPlaza().catch((e) => {
                console.error('[Spaces] Failed to return to plaza after kick:', e);
            });
        } else {
            this.setNetworkLayerOverlay(senderKey, layerId, false).catch((e) => {
                console.error('[Spaces] Failed to remove kicked overlay:', e);
            });
        }
    }

    _waitForLayerResponse(requestId, expectedOwner) {
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pendingLayerRequests.delete(requestId);
                reject(new Error('Layer request timeout'));
            }, REMOTE_REQUEST_TIMEOUT_MS);

            this.pendingLayerRequests.set(requestId, { resolve, reject, timer, expectedOwner });
        });
    }

    _cancelLayerResponse(requestId) {
        const pending = this.pendingLayerRequests.get(requestId);
        if (!pending) return false;
        clearTimeout(pending.timer);
        this.pendingLayerRequests.delete(requestId);
        pending.resolve(null);
        return true;
    }

    _onLayerResponse(message) {
        const data = message?.payload;
        const requestId = data?.requestId;
        if (!requestId) return;

        const pending = this.pendingLayerRequests.get(requestId);
        if (!pending) return;

        const network = this.grid.modules.get('core.network');
        const senderPublicKey = network?.api?.getPeerById?.(message?.fromPeerId)?.publicKey || null;
        const now = Date.now();
        const signedAt = message?.timestamp;
        if (message?.verified !== true
            || !message.signer
            || message.signer !== pending.expectedOwner
            || data.ownerPublicKey !== pending.expectedOwner
            || (senderPublicKey && senderPublicKey !== message.signer)
            || !Number.isFinite(signedAt)
            || signedAt < now - WORLD_REPLACEMENT_MAX_AGE_MS
            || signedAt > now + WORLD_REPLACEMENT_MAX_FUTURE_MS) {
            console.warn('[Spaces] Ignoring unauthenticated layer response');
            return;
        }

        clearTimeout(pending.timer);
        this.pendingLayerRequests.delete(requestId);
        pending.resolve({
            ...data,
            fromPeerId: message.fromPeerId,
            signer: message.signer,
            verified: true,
            timestamp: signedAt
        });
    }

    async _onLayerRequest(data) {
        const payload = data?.payload && data?.type === 'space-layer-request'
            ? data.payload
            : data;
        const requestId = payload?.requestId;
        const layerId = payload?.layerId ?? 0;
        const fromPeerId = data?.fromPeerId;
        if (!requestId || !fromPeerId) return;

        if (this._restoringLayers.has(layerId)) {
            this._worldRestoreQueue.then(() => {
                if (this._acceptingWorldSaveOperations) this._onLayerRequest(data);
            }).catch((e) => {
                console.error('[Spaces] Could not answer queued layer request:', e);
            });
            return;
        }

        const users = this.grid.modules.get('core.users');
        const currentUser = users?.api?.getCurrentUser?.();

        // Ignore requests that target a different owner key.
        if (payload.ownerPublicKey
            && currentUser?.publicKey
            && payload.ownerPublicKey !== currentUser.publicKey) {
            return;
        }

        const network = this.grid.modules.get('core.network');
        const requesterPeer = network?.api?.getPeerById?.(fromPeerId);
        const requesterPublicKey = data?.verified === true && data?.signer
            ? data.signer
            : requesterPeer?.publicKey || null;

        const sendResponse = async (responsePayload) => {
            if (requesterPublicKey && network?.api?.sendSignedToPublicKey) {
                return await network.api.sendSignedToPublicKey(
                    requesterPublicKey,
                    'space-layer-response',
                    responsePayload
                );
            }
            return await network?.api?.sendSignedToPeer?.(
                fromPeerId,
                'space-layer-response',
                responsePayload
            );
        };

        const permissions = this.grid.modules.get('core.permissions');
        let allowed = !!requesterPublicKey;
        if (allowed && permissions?.api?.canUserVisitLayer) {
            // Visit semantics: explicit grants, whitelist, or public visibility.
            allowed = permissions.api.canUserVisitLayer(requesterPublicKey, layerId);
        } else if (allowed && permissions?.api?.getLevel) {
            allowed = permissions.api.getLevel(requesterPublicKey, layerId) > 0;
        }

        if (!allowed) {
            await sendResponse({
                requestId,
                ownerPublicKey: currentUser?.publicKey || null,
                layerId,
                denied: true
            });
            return;
        }

        const snapshot = this._snapshotLayer(layerId);
        const accessLevel = permissions?.api?.getLevel?.(requesterPublicKey, layerId) ?? 1;
        await sendResponse({
            requestId,
            ownerPublicKey: currentUser?.publicKey || null,
            layerId,
            denied: false,
            accessLevel,
            ...(this._avatarRolesForLayer(layerId) !== null
                ? { avatarRoles: this._avatarRolesForLayer(layerId) } : {}),
            worldRevision: this._getWorldRevision(currentUser?.publicKey, layerId),
            snapshot
        });
    }
}
