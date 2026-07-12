import * as THREE from 'three';
import { Entity } from './Entity.js';
import { CubeEntity } from './default/CubeEntity.js';
import { PrimitiveEntity } from './default/PrimitiveEntity.js';
import { WindowEntity } from './default/WindowEntity.js';

export default {
    async onLoad(grid, ctx) {
        this.grid = grid;
        console.log('core.entities loading...');

        // Hot reload hands back the previous instance's registries so
        // live entities and foreign type registrations survive the swap.
        const previous = ctx?.previousState;
        this.types = previous?.types || new Map(); // typeId -> { classRef, owner }
        this.entities = previous?.entities || new Map();

        // Bind API methods
        if (this.api) {
            for (const key in this.api) {
                if (typeof this.api[key] === 'function') {
                    this.api[key] = this.api[key].bind(this);
                }
            }
        }

        // This module's own defaults; replace refreshes classes on reload.
        this.api.registerType('core:cube', CubeEntity, { owner: grid.moduleId, replace: true });
        this.api.registerType('core:sphere', PrimitiveEntity, { owner: grid.moduleId, replace: true });
        this.api.registerType('core:pyramid', PrimitiveEntity, { owner: grid.moduleId, replace: true });
        this.api.registerType('core:window', WindowEntity, { owner: grid.moduleId, replace: true });

        // Route scene hover events to entity hooks (name tags expand to
        // show the full name while hovered).
        grid.modules.on('entity:hoverstart', ({ entityId }) => {
            this.entities.get(entityId)?.onHoverStart?.();
        });
        grid.modules.on('entity:hoverend', ({ entityId }) => {
            this.entities.get(entityId)?.onHoverEnd?.();
        });

        // A module that registered types and unloaded (without reloading)
        // must not leave classes behind that can still be spawned.
        grid.modules.on('module:unloaded', ({ id }) => {
            this.api.purgeTypesByOwner(id);
        });

        // When the scene module hot-reloads it builds a fresh THREE.Scene;
        // re-parent every live entity mesh so the world isn't lost.
        grid.modules.on('module:loaded', ({ id }) => {
            if (id !== 'core.scene') return;
            const sceneModule = this.grid.modules.get('core.scene');
            if (!sceneModule?.scene) return;
            for (const entity of this.entities.values()) {
                if (entity.mesh) sceneModule.scene.add(entity.mesh);
            }
        });

        this._registerConsoleCommands();
    },

    onUnload(grid, { reloading } = {}) {
        if (reloading) {
            // Keep the world: the next instance adopts these registries.
            return { types: this.types, entities: this.entities };
        }
        // Real unload: despawn everything so no orphaned meshes remain.
        this.api.clear();
    },

    _registerConsoleCommands() {
        const consoleApi = this.grid.modules.get('core.console')?.api;
        if (!consoleApi?.registerCommand) return;
        const owner = { owner: 'core.entities' };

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
        }, 'Spawn an entity: spawn <type> [x y z] (e.g. spawn cube, spawn sphere 0 1 -3)', owner);

        consoleApi.registerCommand('entities', () => {
            const counts = {};
            for (const entity of this.entities.values()) {
                counts[entity.type] = (counts[entity.type] || 0) + 1;
            }
            consoleApi.log(`${this.entities.size} entities`, '#0ff');
            for (const [type, count] of Object.entries(counts)) {
                consoleApi.log(`  ${type}: ${count}`, '#ccc');
            }
        }, 'List entity counts by type', owner);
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
        // Register an entity type. First registration wins: a different
        // owner re-registering an existing type is refused (with a
        // warning) unless it passes replace:true — accidental collisions
        // between modules must never silently hijack a type.
        // Returns an unregister function (null if refused), so callers
        // can hand it to ctx.use() for automatic cleanup.
        registerType(typeId, classRef, { owner = null, replace = false } = {}) {
            const existing = this.types.get(typeId);
            if (existing && !replace && existing.owner !== owner) {
                console.warn(
                    `[Entities] Type '${typeId}' is already registered by '${existing.owner || 'unknown'}'; ` +
                    `registration by '${owner || 'unknown'}' refused (pass replace:true to override)`
                );
                return null;
            }
            this.types.set(typeId, { classRef, owner });
            console.log(`Registered entity type: ${typeId}${owner ? ` (${owner})` : ''}`);
            return () => this.api.unregisterType(typeId);
        },

        unregisterType(typeId) {
            this.types.delete(typeId);
        },

        // Drop every type a module contributed (invoked on module unload).
        purgeTypesByOwner(owner) {
            if (!owner) return;
            for (const [typeId, entry] of [...this.types]) {
                if (entry.owner === owner) {
                    this.types.delete(typeId);
                    console.log(`[Entities] Unregistered type '${typeId}' (owner '${owner}' unloaded)`);
                }
            }
        },

        getTypes() {
            return [...this.types.keys()];
        },

        // Base class for externally loaded modules, which can't import it.
        getEntityBaseClass() {
            return Entity;
        },

        async spawn(type, data = {}) {
            if (!this.types.has(type)) {
                console.error(`Unknown entity type: ${type}`);
                return null;
            }

            // Interception point: hooks may adjust spawn data (position,
            // properties) or veto the spawn entirely by returning null.
            data = await this.grid.hooks.filter('entity:spawn', data, type);
            if (data === null) {
                console.log(`[Entities] Spawn of '${type}' vetoed by an entity:spawn hook`);
                return null;
            }

            // Re-check: the type's owner may have unloaded while the
            // (async) hook chain above was running.
            const typeEntry = this.types.get(type);
            if (!typeEntry) {
                console.error(`Entity type '${type}' was unregistered during spawn`);
                return null;
            }
            const EntityClass = typeEntry.classRef;
            const id = data.id || crypto.randomUUID();

            // Entity IDs are global across every loaded layer. Hooks may
            // rewrite data.id, so collision protection belongs here, after
            // the hook chain and immediately before construction/insertion.
            if (this.entities.has(id)) {
                console.error(`Entity id '${id}' is already in use`);
                return null;
            }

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

        remove(id, { reason = null } = {}) {
            const entity = this.entities.get(id);
            if (entity) {
                try {
                    entity.onDestroy();
                } catch (e) {
                    // A faulty extension destructor must not poison a bulk
                    // replacement or make the same entity impossible to
                    // remove during rollback. Detach its visible root as a
                    // final safety net, then finish registry cleanup.
                    console.error(`Entity '${id}' cleanup failed:`, e);
                    const scene = this.grid.modules.get('core.scene');
                    if (entity.mesh && scene?.scene) scene.scene.remove(entity.mesh);
                } finally {
                    this.entities.delete(id);
                    this.grid.modules.emit('entity:removed', { id, type: entity.type, entity, reason });
                }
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
