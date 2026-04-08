import { Entity } from './Entity.js';

export default {
    async onLoad(grid) {
        this.grid = grid;
        console.log('core.entities loading...');

        this.types = new Map();
        this.entities = new Map();

        // Bind API methods
        if (this.api) {
            for (const key in this.api) {
                if (typeof this.api[key] === 'function') {
                    this.api[key] = this.api[key].bind(this);
                }
            }
        }
    },

    onUpdate(deltaTime) {
        for (const entity of this.entities.values()) {
            if (entity.onUpdate) {
                entity.onUpdate(deltaTime);
            }
        }
    },

    // API
    api: {
        registerType(typeId, classRef) {
            // In a real implementation we'd check if it extends Entity
            this.types.set(typeId, classRef);
            console.log(`Registered entity type: ${typeId}`);
        },

        async spawn(type, data = {}) {
            if (!this.types.has(type)) {
                console.error(`Unknown entity type: ${type}`);
                return null;
            }

            const EntityClass = this.types.get(type);
            const id = data.id || crypto.randomUUID();

            // Create instance
            // We pass 'this.grid' which is the ModuleManager (or wrapper)
            const entity = new EntityClass(id, type, data, this.grid);

            await entity.onCreate();

            // Add to scene if mesh exists
            if (entity.mesh) {
                const sceneModule = this.grid.modules.get('core.scene');
                if (sceneModule && sceneModule.scene) {
                    sceneModule.scene.add(entity.mesh);
                } else {
                    console.warn('core.scene not found, entity mesh not added to scene');
                }
            }

            this.entities.set(id, entity);
            this.grid.modules.emit('entity:spawned', { id, type, entity });
            return entity;
        },

        get(id) {
            return this.entities.get(id);
        },

        getAll() {
            return Array.from(this.entities.values());
        },

        remove(id) {
            const entity = this.entities.get(id);
            if (entity) {
                entity.onDestroy();
                this.entities.delete(id);
                this.grid.modules.emit('entity:removed', { id, type: entity.type, entity });
            }
        },

        clear() {
            for (const id of this.entities.keys()) {
                this.remove(id);
            }
            console.log('All entities cleared');
        }
    }
};
