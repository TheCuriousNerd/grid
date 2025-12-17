export class SpaceManager {
    constructor(grid) {
        this.grid = grid;
        this.spaces = new Map();

        // Layers: Map<LayerID (int), SpaceID (string)> reference to what space is where
        this.layers = new Map();

        // Layer Entities: Map<LayerID, Set<EntityID>> trakcs entities belonging to a layer
        this.layerEntities = new Map();

        this.activeLayer = 0;
    }

    register(id, definition) {
        this.spaces.set(id, definition);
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
}
