// Special layer IDs.
const PLAZA_LAYER = -1;
const VISITING_LAYER = -2;

// Personal layers a fresh profile starts with.
const DEFAULT_LAYER_COUNT = 3;

const SPACE_STATE_FILE = 'space_state.json';
const PLAZA_STATE_FILE = 'plaza_state.json';
const REMOTE_REQUEST_TIMEOUT_MS = 10000;

// How long remove-tombstones for plaza entities are kept. They block stale
// peers from resurrecting deleted entities during sync merges.
const PLAZA_TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export class SpaceManager {
    constructor(grid) {
        this.grid = grid;
        this.spaces = new Map();

        // Layers: Map<LayerID (int), SpaceID (string)> reference to what space is where
        this.layers = new Map();

        // Layer Metadata: Map<LayerID, { name, owner, spaceId, created, ... }>
        this.layerInfo = new Map();

        // Layer Entities: Map<LayerID, Set<EntityID>> tracks entities belonging to a layer
        this.layerEntities = new Map();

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
        this.pendingLayerRequests = new Map();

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
        this._onRemoteEntityBroadcast = this._onRemoteEntityBroadcast.bind(this);
        this._onLayerEntityRequest = this._onLayerEntityRequest.bind(this);
        this._onLayerEntityResponse = this._onLayerEntityResponse.bind(this);
        this._onLayerKick = this._onLayerKick.bind(this);
        this._onPlazaSyncRequest = this._onPlazaSyncRequest.bind(this);
        this._onPlazaSyncResponse = this._onPlazaSyncResponse.bind(this);
        this._onPeerJoined = this._onPeerJoined.bind(this);
    }

    // previousState: live space state carried across a hot reload of this
    // module. Adopting it (instead of re-reading the persisted snapshot)
    // is what keeps a reload from seeing an empty layerEntities map and
    // then persisting an empty world over the real one.
    async init(previousState = null) {
        if (previousState) {
            this.layers = previousState.layers;
            this.layerInfo = previousState.layerInfo;
            this.layerEntities = previousState.layerEntities;
            this.activeLayer = previousState.activeLayer;
            this.context = previousState.context;
            this.persistedState = previousState.persistedState;
            this.plazaState = previousState.plazaState;
        } else {
            await this._loadPersistedState();
            await this._loadPlazaState();
            this._ensureDefaultLayers();
        }
        this._setupEntityTracking();
        this._setupNetworkListeners();
    }

    captureState() {
        return {
            layers: this.layers,
            layerInfo: this.layerInfo,
            layerEntities: this.layerEntities,
            activeLayer: this.activeLayer,
            context: this.context,
            persistedState: this.persistedState,
            plazaState: this.plazaState,
        };
    }

    destroy() {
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

        const network = this.grid.modules.get('core.network');
        if (network?.api?.off) {
            network.api.off('space-layer-request', this._onLayerRequest);
            network.api.off('space-layer-response', this._onLayerResponse);
            network.api.off('broadcast', this._onRemoteEntityBroadcast);
            network.api.off('layer-entity-request', this._onLayerEntityRequest);
            network.api.off('layer-entity-response', this._onLayerEntityResponse);
            network.api.off('layer-kick', this._onLayerKick);
            network.api.off('broadcast', this._onPlazaSyncRequest);
            network.api.off('plaza-sync-response', this._onPlazaSyncResponse);
            network.api.off('peer-joined', this._onPeerJoined);
        }
    }

    // Fresh profiles start with a few empty layers so the layer system is
    // discoverable; after that the set is user-managed via the Space Map.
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
        this._schedulePersist();
    }

    // Every personal layer that exists, loaded or not. `layers` only tracks
    // loaded layers, so enumeration has to come from layerInfo.
    listLayers() {
        return [...this.layerInfo.entries()]
            .filter(([id]) => id >= 0)
            .map(([id, info]) => ({
                ...info,
                id,
                spaceId: this.layers.get(id) ?? info.spaceId ?? null,
                loaded: this.layers.has(id),
                active: id === this.activeLayer
            }))
            .sort((a, b) => a.id - b.id);
    }

    register(id, definition) {
        this.spaces.set(id, definition);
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
        return new Set(this.layerEntities.get(this.activeLayer) || []);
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
        while (this.layers.has(layerId) || this.layerInfo.has(layerId)) {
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
        }

        this.grid.modules.emit('layer:created', {
            layerId,
            name: name || `Layer ${layerId}`,
            owner: layerOwner
        });

        this._schedulePersist();
        return layerId;
    }

    // Rename a personal layer
    renameLayer(layerId, name) {
        const info = this.layerInfo.get(layerId);
        const trimmed = String(name || '').trim();
        if (!info || layerId < 0 || !trimmed) return false;

        info.name = trimmed.slice(0, 40);
        this.grid.modules.emit('layer:renamed', { layerId, name: info.name });
        this._schedulePersist();
        return true;
    }

    // Delete a layer (owner only)
    async deleteLayer(layerId) {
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

        await this.unloadLayer(layerId, { clearPersisted: true });
        this.layerInfo.delete(layerId);

        this.grid.modules.emit('layer:deleted', { layerId });
        this._schedulePersist();
        return true;
    }

    /**
     * Load a space into a specific layer.
     * @param {string} id - The Space ID to load
     * @param {number} layer - The layer index (default 0)
     */
    async load(id, layer = 0) {
        console.log(`Loading space: ${id} into layer ${layer}`);
        const definition = this.spaces.get(id);

        if (!definition) {
            console.error(`Space not found: ${id}`);
            return false;
        }

        // 1. Unload existing content at this layer
        await this.unloadLayer(layer);

        // 2. Initialize layer tracking
        this.layers.set(layer, id);
        this.layerEntities.set(layer, new Set());

        // 2b. Set up layer metadata if not already present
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

        // 3. Spawn new entities
        const entitiesModule = this.grid.modules.get('core.entities');
        const isLayerActive = (layer === this.activeLayer);

        if (definition.entities && entitiesModule) {
            this._syncSuspendDepth++;
            try {
                for (const entityDef of definition.entities) {
                    // Spawn the entity
                    const entity = await entitiesModule.api.spawn(entityDef.type, entityDef.data);

                    if (entity) {
                        // Track it
                        this.layerEntities.get(layer).add(entity.id);

                        // Set visibility based on active layer
                        if (entity.mesh) {
                            entity.mesh.visible = isLayerActive;
                        }
                    }
                }
            } finally {
                this._syncSuspendDepth--;
            }
        }

        // 4. Update state (if active layer, notify)
        if (isLayerActive) {
            this.grid.modules.emit('space:loaded', {
                id,
                layer,
                name: definition.name || id
            });
        }

        if (layer >= 0) {
            this._schedulePersist();
        }

        return true;
    }

    async unloadLayer(layer, { clearPersisted = false } = {}) {
        // Clearing must drop the persisted snapshot even if the layer isn't
        // currently loaded, otherwise old content resurrects on next switch.
        if (clearPersisted && this.persistedState?.layers) {
            delete this.persistedState.layers[layer];
            delete this.persistedState.layers[String(layer)];
            if (layer >= 0) {
                this._schedulePersist();
            }
        }

        if (!this.layerEntities.has(layer)) return;

        console.log(`Unloading layer ${layer}`);
        const entitiesModule = this.grid.modules.get('core.entities');
        const entityIds = this.layerEntities.get(layer);

        if (entitiesModule) {
            this._syncSuspendDepth++;
            try {
                for (const id of entityIds) {
                    entitiesModule.api.remove(id);
                }
            } finally {
                this._syncSuspendDepth--;
            }
        }

        this.layerEntities.delete(layer);
        this.layers.delete(layer);
        if (layer < 0) {
            this.layerInfo.delete(layer);
        }

        if (layer >= 0) {
            this._schedulePersist();
        }
    }

    async switchLayer(layerId) {
        if (this.activeLayer === layerId) return;

        console.log(`Switching to layer ${layerId}`);
        const previousLayer = this.activeLayer;
        this.activeLayer = layerId;

        // Toggle visibility
        this._setLayerVisibility(previousLayer, false);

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
            this.grid.modules.emit('context:changed', this.context);
        }

        this.grid.modules.emit('layer:changed', {
            from: previousLayer,
            to: this.activeLayer,
            spaceId: this.layers.get(this.activeLayer)
        });

        if (layerId >= 0) {
            this._schedulePersist();
        }
    }

    _setLayerVisibility(layerId, visible) {
        if (!this.layerEntities.has(layerId)) return;

        const entitiesModule = this.grid.modules.get('core.entities');
        if (!entitiesModule) return;

        const entityIds = this.layerEntities.get(layerId);
        for (const id of entityIds) {
            const entity = entitiesModule.api.get(id);
            if (entity && entity.mesh) {
                entity.mesh.visible = visible;
            }
        }
    }

    // Get current context
    getContext() {
        return { ...this.context };
    }

    // Load the Plaza (public space)
    async loadPlaza() {
        console.log('[Spaces] Loading Plaza...');

        if (this.activeLayer === VISITING_LAYER) {
            await this.unloadLayer(VISITING_LAYER);
        }

        // Hide current layer entities first
        if (this.activeLayer !== PLAZA_LAYER) {
            this._setLayerVisibility(this.activeLayer, false);
        }

        // Set activeLayer BEFORE loading so entities are spawned visible
        this.activeLayer = PLAZA_LAYER;

        // Load plaza into the special plaza layer
        await this.load('plaza', PLAZA_LAYER);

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

        this.grid.modules.emit('context:changed', this.context);
        return true;
    }

    // Return to Plaza from anywhere
    async returnToPlaza() {
        if (this.context.type === 'visiting') {
            await this.unloadLayer(VISITING_LAYER);
        }

        return await this.loadPlaza();
    }

    // Enter another user's layer
    async enterUserLayer(publicKey, layerId = 0) {
        console.log(`[Spaces] Attempting to enter ${publicKey.slice(0, 8)}...'s layer ${layerId}`);

        // Local permission state may be stale after reconnect; server-side owner check is authoritative.
        const permissions = this.grid.modules.get('core.permissions');
        if (permissions && !permissions.api.canVisitLayer(publicKey, layerId)) {
            console.log('[Spaces] Local permission cache does not currently allow this layer, requesting authoritative check...');
        }

        const network = this.grid.modules.get('core.network');
        if (!network?.api?.sendToPublicKey) {
            console.warn('[Spaces] Network module not available for remote layer sync');
            const ui = this.grid.modules.get('core.ui');
            ui?.api?.showNotification?.('Layer sync is unavailable right now', 2500);
            return false;
        }

        const requestId = crypto.randomUUID();
        const sent = network.api.sendToPublicKey(publicKey, {
            type: 'space-layer-request',
            requestId,
            ownerPublicKey: publicKey,
            layerId
        });

        if (!sent) {
            const ui = this.grid.modules.get('core.ui');
            ui?.api?.showNotification?.('User is not reachable', 2500);
            return false;
        }

        let response;
        try {
            response = await this._waitForLayerResponse(requestId);
        } catch (e) {
            const ui = this.grid.modules.get('core.ui');
            ui?.api?.showNotification?.('Layer request timed out', 3000);
            return false;
        }

        if (!response || response.denied) {
            const ui = this.grid.modules.get('core.ui');
            ui?.api?.showNotification?.('Access denied to this layer', 3000);
            return false;
        }

        // Hide current layer entities and replace the visiting layer snapshot.
        this._setLayerVisibility(this.activeLayer, false);
        this.activeLayer = VISITING_LAYER;

        await this._loadSnapshotIntoLayer(response.snapshot || { entities: [] }, VISITING_LAYER, {
            isRemote: true,
            ownerPublicKey: publicKey,
            remoteLayerId: layerId
        });

        this.context = {
            type: 'visiting',
            owner: publicKey,
            targetLayer: layerId
        };

        this.grid.modules.emit('context:changed', this.context);
        this.grid.modules.emit('layer:visiting', {
            owner: publicKey,
            layerId
        });

        return true;
    }

    // Load personal layer (Layer 0 by default)
    async loadPersonalLayer(layerId = 0) {
        console.log(`[Spaces] Loading personal layer ${layerId}...`);

        if (this.activeLayer === VISITING_LAYER) {
            await this.unloadLayer(VISITING_LAYER);
        }

        // Hide current layer entities
        if (this.activeLayer !== layerId) {
            this._setLayerVisibility(this.activeLayer, false);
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
            await this.load('home', layerId);
        }

        // Update context
        const users = this.grid.modules.get('core.users');
        const currentUser = users?.api?.getCurrentUser?.();

        this.context = {
            type: 'personal',
            owner: currentUser?.publicKey || null,
            targetLayer: layerId
        };

        this.grid.modules.emit('context:changed', this.context);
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
    commitEntityTransform(entityId) {
        const entitiesModule = this.grid.modules.get('core.entities');
        const entity = entitiesModule?.api?.get?.(entityId);
        if (!entity) return;

        const tracked = this.layerEntities.get(this.activeLayer);
        if (!tracked?.has(entityId)) return;

        this.grid.modules.emit('entity:changed', {
            id: entity.id,
            entity,
            reason: 'transform-or-properties'
        });

        if (this.activeLayer >= 0) {
            this._schedulePersist();
        }

        const payload = {
            entityId,
            position: { x: entity.position.x, y: entity.position.y, z: entity.position.z },
            rotation: { x: entity.rotation.x, y: entity.rotation.y, z: entity.rotation.z },
            scale: { x: entity.scale.x, y: entity.scale.y, z: entity.scale.z }
        };

        if (this.context.type === 'visiting') {
            this._sendEntityRequest('move', payload);
        } else {
            this._broadcastEntityDelta('move', payload);
        }
    }

    // --- Live entity sync ---
    // Broadcasts spawn/remove/move deltas for the layer the local user is editing
    // so peers viewing the same space (plaza) or visiting this layer stay in sync.
    // Edits made while visiting go through _sendEntityRequest instead, so the
    // owner can permission-check and rebroadcast them authoritatively.
    _broadcastEntityDelta(action, payload) {
        // Local plaza edits are recorded in the replicated plaza state even
        // when offline, so they persist and sync to peers later.
        if (this.context.type === 'plaza') {
            this._recordPlazaDelta({ action, ...payload });
        }

        const network = this.grid.modules.get('core.network');
        if (!network?.api?.broadcast) return;
        if (network.api.getConnectionStatus?.() !== 'connected') return;

        let scope;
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

        network.api.broadcast({ type: 'layer-entity', action, ...scope, ...payload });
    }

    _onRemoteEntityBroadcast(msg) {
        if (msg?.data?.type !== 'layer-entity') return;
        this._applyRemoteEntityDelta(msg.data).catch((e) => {
            console.error('[Spaces] Failed to apply remote entity delta:', e);
        });
    }

    _resolveRemoteDeltaLayer(delta) {
        if (delta.context === 'plaza') {
            return this.context.type === 'plaza' ? PLAZA_LAYER : null;
        }

        if (delta.context === 'layer') {
            const sameOwner = this.context.owner === delta.ownerPublicKey;
            const sameLayer = this.context.targetLayer === (delta.layerId ?? 0);
            if (this.context.type === 'visiting' && sameOwner && sameLayer) {
                return VISITING_LAYER;
            }
            return null;
        }

        return null;
    }

    async _applyRemoteEntityDelta(delta) {
        if (delta.context === 'plaza') {
            // Every node records plaza changes — even while elsewhere — so the
            // plaza survives as long as any node holding it remains.
            this._recordPlazaDelta(delta);
            if (this.context.type === 'plaza') {
                await this._applyDeltaLive(delta, PLAZA_LAYER);
            }
            return;
        }

        const targetLayer = this._resolveRemoteDeltaLayer(delta);
        if (targetLayer === null) return;

        await this._applyDeltaLive(delta, targetLayer);
    }

    // Apply a spawn/remove/move delta to a layer that is loaded in memory.
    async _applyDeltaLive(delta, layerId) {
        const entitiesModule = this.grid.modules.get('core.entities');
        if (!entitiesModule?.api) return;

        this._syncSuspendDepth++;
        try {
            if (delta.action === 'spawn' && delta.entity?.id && delta.entity.type) {
                if (entitiesModule.api.get(delta.entity.id)) return;

                const entity = await entitiesModule.api.spawn(delta.entity.type, {
                    ...(delta.entity.data || {}),
                    id: delta.entity.id
                });
                if (!entity) return;

                if (!this.layerEntities.has(layerId)) {
                    this.layerEntities.set(layerId, new Set());
                }
                this.layerEntities.get(layerId).add(entity.id);
                if (entity.mesh) {
                    entity.mesh.visible = layerId === this.activeLayer;
                }
                this.grid.modules.emit('entity:changed', {
                    id: entity.id,
                    entity,
                    reason: 'layer-membership'
                });
            } else if (delta.action === 'remove' && delta.entityId) {
                if (this.layerEntities.get(layerId)?.has(delta.entityId)) {
                    entitiesModule.api.remove(delta.entityId);
                }
            } else if (delta.action === 'move' && delta.entityId) {
                if (!this.layerEntities.get(layerId)?.has(delta.entityId)) return;
                const entity = entitiesModule.api.get(delta.entityId);
                if (!entity) return;

                if (delta.position) {
                    entity.position.set(delta.position.x || 0, delta.position.y || 0, delta.position.z || 0);
                }
                if (delta.rotation) {
                    entity.rotation.set(delta.rotation.x || 0, delta.rotation.y || 0, delta.rotation.z || 0);
                }
                if (delta.scale) {
                    entity.scale.set(delta.scale.x || 1, delta.scale.y || 1, delta.scale.z || 1);
                }
                this.grid.modules.emit('entity:changed', {
                    id: entity.id,
                    entity,
                    reason: 'remote-transform'
                });
            }
        } finally {
            this._syncSuspendDepth--;
        }

        if (layerId >= 0) {
            this._schedulePersist();
        }
    }

    // Apply a delta to a layer that is only present in persisted state
    // (e.g. a visitor edits our layer 0 while we are in the plaza and the
    // layer is not currently loaded).
    _applyDeltaCold(delta, layerId) {
        if (!this.persistedState) {
            this.persistedState = { version: 1, savedAt: Date.now(), activeLayer: 0, layers: {} };
        }
        if (!this.persistedState.layers) {
            this.persistedState.layers = {};
        }

        const snapshot = this.persistedState.layers[layerId] || {
            spaceId: null,
            layerInfo: this.layerInfo.get(layerId) || null,
            entities: []
        };
        this.persistedState.layers[layerId] = snapshot;
        if (!Array.isArray(snapshot.entities)) {
            snapshot.entities = [];
        }

        if (delta.action === 'spawn' && delta.entity?.id) {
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
            }
        }

        this._schedulePersist();
    }

    // --- Visitor edit requests (two-way sync) ---
    _sendEntityRequest(action, payload) {
        const network = this.grid.modules.get('core.network');
        const ui = this.grid.modules.get('core.ui');

        if (!network?.api?.sendToPublicKey || !this.context.owner) {
            ui?.api?.showNotification?.('Layer owner is not reachable — change is local only', 3000);
            return;
        }

        const sent = network.api.sendToPublicKey(this.context.owner, {
            type: 'layer-entity-request',
            ownerPublicKey: this.context.owner,
            layerId: this.context.targetLayer,
            action,
            ...payload
        });

        if (!sent) {
            ui?.api?.showNotification?.('Layer owner is not reachable — change is local only', 3000);
        }
    }

    async _onLayerEntityRequest(data) {
        const { action, fromPeerId } = data || {};
        const layerId = data?.layerId ?? 0;
        if (!action || !fromPeerId) return;

        const users = this.grid.modules.get('core.users');
        const myPublicKey = users?.api?.getCurrentUser?.()?.publicKey;

        // Only handle requests that target our own layers.
        if (!myPublicKey || (data.ownerPublicKey && data.ownerPublicKey !== myPublicKey)) {
            return;
        }

        const network = this.grid.modules.get('core.network');
        const requesterPublicKey = network?.api?.getPeerById?.(fromPeerId)?.publicKey || null;

        const deny = (reason) => {
            network?.api?.sendMessage?.(fromPeerId, {
                type: 'layer-entity-response',
                denied: true,
                reason,
                action,
                layerId,
                ownerPublicKey: myPublicKey
            });
        };

        if (!requesterPublicKey) {
            deny('unidentified peer');
            return;
        }

        const permissions = this.grid.modules.get('core.permissions');
        const permAction = { spawn: 'entity:spawn', remove: 'entity:delete', move: 'entity:modify' }[action];
        if (!permAction) {
            deny('unknown action');
            return;
        }

        // For remove/move, ownership of the target entity enables the 'own' capability path.
        let targetOwnerId = requesterPublicKey;
        if (action !== 'spawn' && data.entityId) {
            targetOwnerId = this._getEntityOwner(data.entityId, layerId) || undefined;
        }

        const allowed = permissions?.api?.canUser
            ? permissions.api.canUser(requesterPublicKey, permAction, { layerId, targetOwnerId })
            : false;

        if (!allowed) {
            deny('not permitted');
            return;
        }

        const delta = {
            action,
            entity: data.entity,
            entityId: data.entityId,
            position: data.position,
            rotation: data.rotation,
            scale: data.scale
        };

        if (this.layerEntities.has(layerId)) {
            await this._applyDeltaLive(delta, layerId);
        } else {
            this._applyDeltaCold(delta, layerId);
        }

        // Rebroadcast so all visitors of this layer (including the requester,
        // who deduplicates) converge on the authoritative state.
        network?.api?.broadcast?.({
            type: 'layer-entity',
            context: 'layer',
            ownerPublicKey: myPublicKey,
            layerId,
            ...delta
        });
    }

    _onLayerEntityResponse(data) {
        if (!data?.denied) return;

        const ui = this.grid.modules.get('core.ui');
        ui?.api?.showNotification?.(`Change rejected by layer owner (${data.reason || 'not permitted'})`, 3000);

        // Resync the visiting layer so the optimistic local change is rolled back.
        if (this.context.type === 'visiting' && this.context.owner === data.ownerPublicKey) {
            this.enterUserLayer(this.context.owner, this.context.targetLayer).catch((e) => {
                console.error('[Spaces] Failed to resync visiting layer after denial:', e);
            });
        }
    }

    _getEntityOwner(entityId, layerId) {
        const entitiesModule = this.grid.modules.get('core.entities');
        const live = entitiesModule?.api?.get?.(entityId);
        if (live) return live.data?.owner || null;

        const snapshot = this._getPersistedLayerSnapshot(layerId);
        const persisted = snapshot?.entities?.find?.(e => e.id === entityId);
        return persisted?.data?.owner || null;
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
        data.id = entity.id;
        data.position = {
            x: entity.position.x,
            y: entity.position.y,
            z: entity.position.z
        };
        data.rotation = {
            x: entity.rotation.x,
            y: entity.rotation.y,
            z: entity.rotation.z
        };
        data.scale = {
            x: entity.scale.x,
            y: entity.scale.y,
            z: entity.scale.z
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
                    layerInfo: persisted.layerInfo || null,
                    entities: Array.isArray(persisted.entities) ? persisted.entities : []
                };
            }
        }

        return {
            spaceId: this.layers.get(layerId) || null,
            layerInfo: this.layerInfo.get(layerId) || null,
            entities
        };
    }

    _schedulePersist() {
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

    async _persistState() {
        const storage = this.grid.modules.get('core.storage');
        if (!storage?.api?.saveFile) return;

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
                entities: snapshot.entities
            };
        }

        const payload = {
            version: 1,
            savedAt: Date.now(),
            activeLayer: this.activeLayer >= 0 ? this.activeLayer : this.getSavedActiveLayer(),
            layers
        };

        await storage.api.saveFile(SPACE_STATE_FILE, payload);
        this.persistedState = payload;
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
                normalizedLayers[layerId] = layer;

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
                        layer.layerInfo = { ...layer.layerInfo, owner: currentPublicKey };
                    }

                    this.layerInfo.set(layerId, info);
                }
            }

            this.persistedState = {
                ...data,
                layers: normalizedLayers
            };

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
        const isLayerActive = layerId === this.activeLayer;

        this._syncSuspendDepth++;
        try {
            for (const entityDef of snapshot?.entities || []) {
                const entity = await entitiesModule?.api?.spawn?.(entityDef.type, entityDef.data || {});
                if (!entity) continue;

                this.layerEntities.get(layerId).add(entity.id);
                if (entity.mesh) {
                    entity.mesh.visible = isLayerActive;
                }
            }
        } finally {
            this._syncSuspendDepth--;
        }
    }

    // --- Replicated plaza state ---

    _recordPlazaDelta(delta) {
        const state = this.plazaState;

        if (delta.action === 'spawn' && delta.entity?.id) {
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
            } else {
                // Baseline entity from the space definition — keep a transform override.
                state.overrides[delta.entityId] = {
                    position: delta.position || state.overrides[delta.entityId]?.position,
                    rotation: delta.rotation || state.overrides[delta.entityId]?.rotation,
                    scale: delta.scale || state.overrides[delta.entityId]?.scale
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
                });
                if (!entity) continue;

                tracked.add(entity.id);
                if (entity.mesh) {
                    entity.mesh.visible = this.activeLayer === PLAZA_LAYER;
                }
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

    _onPeerJoined() {
        // A fresh peer may hold newer plaza state (e.g. we were offline).
        if (this.context.type === 'plaza') {
            this._requestPlazaSync();
        }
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
        network.api.on('broadcast', this._onRemoteEntityBroadcast);
        network.api.on('layer-entity-request', this._onLayerEntityRequest);
        network.api.on('layer-entity-response', this._onLayerEntityResponse);
        network.api.on('layer-kick', this._onLayerKick);
        network.api.on('broadcast', this._onPlazaSyncRequest);
        network.api.on('plaza-sync-response', this._onPlazaSyncResponse);
        network.api.on('peer-joined', this._onPeerJoined);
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

    _onLayerKick(data) {
        const layerId = data?.layerId ?? 0;

        // Only honor kicks from the owner of the layer we are actually visiting.
        const network = this.grid.modules.get('core.network');
        const senderKey = network?.api?.getPeerById?.(data?.fromPeerId)?.publicKey;
        if (!senderKey || senderKey !== data?.ownerPublicKey) return;

        if (this.context.type !== 'visiting'
            || this.context.owner !== senderKey
            || (this.context.targetLayer ?? 0) !== layerId) {
            return;
        }

        const ui = this.grid.modules.get('core.ui');
        ui?.api?.showNotification?.('You were removed from this layer by its owner', 3000);
        this.returnToPlaza().catch((e) => {
            console.error('[Spaces] Failed to return to plaza after kick:', e);
        });
    }

    _waitForLayerResponse(requestId) {
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pendingLayerRequests.delete(requestId);
                reject(new Error('Layer request timeout'));
            }, REMOTE_REQUEST_TIMEOUT_MS);

            this.pendingLayerRequests.set(requestId, { resolve, reject, timer });
        });
    }

    _onLayerResponse(data) {
        const requestId = data?.requestId;
        if (!requestId) return;

        const pending = this.pendingLayerRequests.get(requestId);
        if (!pending) return;

        clearTimeout(pending.timer);
        this.pendingLayerRequests.delete(requestId);
        pending.resolve(data);
    }

    _onLayerRequest(data) {
        const requestId = data?.requestId;
        const layerId = data?.layerId ?? 0;
        const fromPeerId = data?.fromPeerId;
        if (!requestId || !fromPeerId) return;

        const users = this.grid.modules.get('core.users');
        const currentUser = users?.api?.getCurrentUser?.();

        // Ignore requests that target a different owner key.
        if (data.ownerPublicKey && currentUser?.publicKey && data.ownerPublicKey !== currentUser.publicKey) {
            return;
        }

        const network = this.grid.modules.get('core.network');
        const requesterPeer = network?.api?.getPeerById?.(fromPeerId);
        const requesterPublicKey = requesterPeer?.publicKey || null;

        const permissions = this.grid.modules.get('core.permissions');
        let allowed = !!requesterPublicKey;
        if (allowed && permissions?.api?.canUserVisitLayer) {
            // Visit semantics: explicit grants, whitelist, or public visibility.
            allowed = permissions.api.canUserVisitLayer(requesterPublicKey, layerId);
        } else if (allowed && permissions?.api?.getLevel) {
            allowed = permissions.api.getLevel(requesterPublicKey, layerId) > 0;
        }

        if (!allowed) {
            network?.api?.sendMessage?.(fromPeerId, {
                type: 'space-layer-response',
                requestId,
                ownerPublicKey: currentUser?.publicKey || null,
                layerId,
                denied: true
            });
            return;
        }

        const snapshot = this._snapshotLayer(layerId);
        network?.api?.sendMessage?.(fromPeerId, {
            type: 'space-layer-response',
            requestId,
            ownerPublicKey: currentUser?.publicKey || null,
            layerId,
            denied: false,
            snapshot
        });
    }
}
