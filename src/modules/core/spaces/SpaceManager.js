export class SpaceManager {
    constructor(grid) {
        this.grid = grid;
        this.spaces = new Map();
        this.currentSpaceId = null;
    }

    register(id, definition) {
        this.spaces.set(id, definition);
    }

    async load(id) {
        console.log(`Loading space: ${id}`);
        const definition = this.spaces.get(id);

        if (!definition) {
            console.error(`Space not found: ${id}`);
            return false;
        }

        // 1. Clear current entities
        const entitiesModule = this.grid.modules.get('core.entities');
        if (entitiesModule) {
            entitiesModule.api.clear();
        }

        // 2. Spawn new entities
        if (definition.entities) {
            for (const entityDef of definition.entities) {
                if (entitiesModule) {
                    await entitiesModule.api.spawn(entityDef.type, entityDef.data);
                }
            }
        }

        // 3. Update state
        this.currentSpaceId = id;

        // 4. Notify UI (optional)
        const uiModule = this.grid.modules.get('core.ui');
        if (uiModule) {
            uiModule.api.showNotification(`Entered Space: ${definition.name || id}`);
        }

        return true;
    }
}
