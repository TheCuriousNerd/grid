// Special layer ID for the Plaza (public space)
const PLAZA_LAYER = -1;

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
    }

    register(id, definition) {
        this.spaces.set(id, definition);
    }

    // Get layer metadata
    getLayerInfo(layerId) {
        return this.layerInfo.get(layerId) || null;
    }

    // Create a new layer with permissions
    async createLayer(options = {}) {
        const { name, spaceId, owner } = options;

        // Get current user as owner if not specified
        const users = this.grid.modules.get('core.users');
        const currentUser = users?.api?.getCurrentUser?.();
        const layerOwner = owner || currentUser?.publicKey;

        // Find next available layer ID
        let layerId = 0;
        while (this.layers.has(layerId)) {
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

        return layerId;
    }

    // Delete a layer (owner only)
    async deleteLayer(layerId) {
        const permissions = this.grid.modules.get('core.permissions');
        if (permissions && !permissions.api.can('layer:delete', { layerId })) {
            console.warn(`[Spaces] Not authorized to delete layer ${layerId}`);
            return false;
        }

        await this.unloadLayer(layerId);
        this.layerInfo.delete(layerId);

        this.grid.modules.emit('layer:deleted', { layerId });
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
        }

        // 4. Update state (if active layer, notify)
        if (isLayerActive) {
            this.grid.modules.emit('space:loaded', {
                id: id,
                layer: layer,
                name: definition.name || id
            });
        }

        return true;
    }

    async unloadLayer(layer) {
        if (!this.layerEntities.has(layer)) return;

        console.log(`Unloading layer ${layer}`);
        const entitiesModule = this.grid.modules.get('core.entities');
        const entityIds = this.layerEntities.get(layer);

        if (entitiesModule) {
            for (const id of entityIds) {
                entitiesModule.api.remove(id);
            }
        }

        this.layerEntities.delete(layer);
        this.layers.delete(layer);
    }

    switchLayer(layerId) {
        if (this.activeLayer === layerId) return;

        console.log(`Switching to layer ${layerId}`);
        const previousLayer = this.activeLayer;
        this.activeLayer = layerId;

        // Toggle visibility
        this._setLayerVisibility(previousLayer, false);
        this._setLayerVisibility(this.activeLayer, true);

        this.grid.modules.emit('layer:changed', {
            from: previousLayer,
            to: this.activeLayer,
            spaceId: this.layers.get(this.activeLayer)
        });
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

        // Hide current layer entities first
        if (this.activeLayer !== PLAZA_LAYER) {
            this._setLayerVisibility(this.activeLayer, false);
        }

        // Set activeLayer BEFORE loading so entities are spawned visible
        this.activeLayer = PLAZA_LAYER;

        // Load plaza into the special plaza layer
        await this.load('plaza', PLAZA_LAYER);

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
        // If visiting someone, leave their layer
        if (this.context.type === 'visiting') {
            // Unload the visited layer content (from our view)
            // In a real implementation, we'd just disconnect from their sync
            console.log(`[Spaces] Leaving ${this.context.owner}'s layer`);
        }

        return await this.loadPlaza();
    }

    // Enter another user's layer
    async enterUserLayer(publicKey, layerId = 0) {
        console.log(`[Spaces] Attempting to enter ${publicKey.slice(0, 8)}...'s layer ${layerId}`);

        // Check permissions
        const permissions = this.grid.modules.get('core.permissions');
        if (permissions) {
            console.log(`[Spaces] Checking permission for layer ${layerId}...`);
            const canVisit = permissions.api.canVisitLayer(publicKey, layerId);
            console.log(`[Spaces] canVisitLayer result: ${canVisit}`);

            if (!canVisit) {
                console.warn('[Spaces] Permission denied to visit this layer');
                const ui = this.grid.modules.get('core.ui');
                if (ui) {
                    ui.api.showNotification('This layer is private', 3000);
                }
                return false;
            }
            console.log('[Spaces] Permission granted, proceeding to enter layer');
        } else {
            console.warn('[Spaces] Permissions module not available, allowing visit by default');
        }

        // Hide Plaza entities
        if (this.activeLayer === PLAZA_LAYER) {
            this._setLayerVisibility(PLAZA_LAYER, false);
        }

        // Update context to visiting mode
        this.context = {
            type: 'visiting',
            owner: publicKey,
            targetLayer: layerId
        };

        // In a full implementation, we would:
        // 1. Request layer data from the target user via network
        // 2. Sync their entities to our local view
        // For now, show a notification
        const ui = this.grid.modules.get('core.ui');
        if (ui) {
            ui.api.showNotification(`Entering layer ${layerId} of user ${publicKey.slice(0, 8)}...`, 3000);
        }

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

        // Hide current layer entities
        if (this.activeLayer !== layerId) {
            this._setLayerVisibility(this.activeLayer, false);
        }

        // Set activeLayer BEFORE loading so entities are spawned visible
        this.activeLayer = layerId;

        // Load home space into the layer
        await this.load('home', layerId);

        // Update context
        const users = this.grid.modules.get('core.users');
        const currentUser = users?.api?.getCurrentUser?.();

        this.context = {
            type: 'personal',
            owner: currentUser?.publicKey || null,
            targetLayer: layerId
        };

        this.grid.modules.emit('context:changed', this.context);
        return true;
    }
}
