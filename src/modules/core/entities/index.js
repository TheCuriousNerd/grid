import * as THREE from 'three';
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

        // Route scene hover events to entity hooks (name tags expand to
        // show the full name while hovered).
        grid.modules.on('entity:hoverstart', ({ entityId }) => {
            this.entities.get(entityId)?.onHoverStart?.();
        });
        grid.modules.on('entity:hoverend', ({ entityId }) => {
            this.entities.get(entityId)?.onHoverEnd?.();
        });

        this._registerConsoleCommands();
    },

    _registerConsoleCommands() {
        const consoleApi = this.grid.modules.get('core.console')?.api;
        if (!consoleApi?.registerCommand) return;

        consoleApi.registerCommand('spawn', async (args) => {
            const shorthand = (args[0] || 'cube').toLowerCase();
            const type = shorthand.includes(':') ? shorthand : `core:${shorthand}`;

            if (!this.types.has(type)) {
                consoleApi.log(`Unknown entity type: ${type}. Registered: ${[...this.types.keys()].join(', ')}`, '#f55');
                return;
            }

            // Default position: 5 units in front of the camera
            let position = { x: 0, y: 1, z: 0 };
            if (args.length >= 4) {
                position = { x: Number(args[1]) || 0, y: Number(args[2]) || 0, z: Number(args[3]) || 0 };
            } else {
                const scene = this.grid.modules.get('core.scene');
                if (scene?.camera) {
                    const dir = scene.camera.getWorldDirection(new THREE.Vector3());
                    position = {
                        x: scene.camera.position.x + dir.x * 5,
                        y: Math.max(0.5, scene.camera.position.y + dir.y * 5),
                        z: scene.camera.position.z + dir.z * 5
                    };
                }
            }

            const entity = await this.api.spawn(type, { position });
            if (entity) {
                consoleApi.log(`Spawned ${type} (${entity.id}) at ${position.x.toFixed(1)}, ${position.y.toFixed(1)}, ${position.z.toFixed(1)}`, '#0f8');
            }
        }, 'Spawn an entity: spawn <type> [x y z] (e.g. spawn cube, spawn sphere 0 1 -3)');

        consoleApi.registerCommand('entities', () => {
            const counts = {};
            for (const entity of this.entities.values()) {
                counts[entity.type] = (counts[entity.type] || 0) + 1;
            }
            consoleApi.log(`${this.entities.size} entities`, '#0ff');
            for (const [type, count] of Object.entries(counts)) {
                consoleApi.log(`  ${type}: ${count}`, '#ccc');
            }
        }, 'List entity counts by type');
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

            // Stamp ownership so permission checks ('own' capabilities) work.
            if (!data.owner) {
                const users = this.grid.modules.get('core.users');
                data.owner = users?.api?.getCurrentUser?.()?.publicKey || null;
            }

            // Create instance
            // We pass 'this.grid' which is the ModuleManager (or wrapper)
            const entity = new EntityClass(id, type, data, this.grid);

            await entity.onCreate();

            // Tag meshes so the scene raycaster can resolve clicks back to the entity
            if (entity.mesh) {
                entity.mesh.traverse((object) => {
                    if (object.isMesh && !object.userData.entityId) {
                        object.userData.entityId = id;
                    }
                });
            }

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
