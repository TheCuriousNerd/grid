import * as THREE from 'three';
import { Entity } from './Entity.js';
import { CubeEntity } from './default/CubeEntity.js';
import { GroupEntity } from './default/GroupEntity.js';
import { PrimitiveEntity } from './default/PrimitiveEntity.js';
import { WindowEntity } from './default/WindowEntity.js';
import {
    getEntityDisplayName,
    isEntityNavigable,
    resolveEntityTarget
} from '../console/CommandUtils.js';
import {
    DEFAULT_FLATLAND_PRESENTATION_POLICY,
    normalizeFlatlandPresentationPolicy
} from '../../../core/FlatlandPresentation.js';

// An entity whose update throws this many frames in a row is parked, matching
// the threshold ModuleManager applies to a module's onUpdate.
const MAX_CONSECUTIVE_ENTITY_UPDATE_ERRORS = 5;

function placementFacingCamera(scene) {
    const placement = scene?.api?.getPlacementPose?.({ distance: 0, minY: -10000 });
    if (!placement?.origin || !placement?.direction) return scene?.camera || null;
    return {
        position: placement.origin,
        getWorldDirection(target = new THREE.Vector3()) {
            return target.set(
                placement.direction.x,
                placement.direction.y,
                placement.direction.z
            );
        }
    };
}

/**
 * Default upright rotation for a newly-authored object, with its local +Z
 * front aimed toward the user. Persisted, replicated, and deliberately
 * authored rotations are passed to spawn explicitly and bypass this default.
 */
export function getSpawnFacingRotation(camera, position, { flat = false } = {}) {
    const objectX = Number(position?.x ?? 0);
    const objectZ = Number(position?.z ?? 0);
    const cameraX = Number(camera?.position?.x);
    const cameraZ = Number(camera?.position?.z);
    let y = 0;

    if ([objectX, objectZ, cameraX, cameraZ].every(Number.isFinite)) {
        let towardUserX = cameraX - objectX;
        let towardUserZ = cameraZ - objectZ;
        if (Math.hypot(towardUserX, towardUserZ) < 1e-8) {
            const forward = camera.getWorldDirection?.(new THREE.Vector3());
            if (forward && Number.isFinite(forward.x) && Number.isFinite(forward.z)) {
                towardUserX = -forward.x;
                towardUserZ = -forward.z;
            }
        }
        if (Math.hypot(towardUserX, towardUserZ) >= 1e-8) {
            y = Math.atan2(towardUserX, towardUserZ);
        }
    }

    if (flat) {
        // Face the user first, then tip the object's local +Z front upward.
        // Convert back to the default XYZ Euler representation because entity
        // snapshots persist the three angles rather than an Euler order.
        const orientation = new THREE.Quaternion()
            .setFromAxisAngle(new THREE.Vector3(0, 1, 0), y)
            .multiply(new THREE.Quaternion().setFromAxisAngle(
                new THREE.Vector3(1, 0, 0), -Math.PI / 2));
        const euler = new THREE.Euler().setFromQuaternion(orientation, 'XYZ');
        return { x: euler.x, y: euler.y, z: euler.z };
    }

    return { x: 0, y, z: 0 };
}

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
        const upright = { owner: grid.moduleId, replace: true, flatlandPresentation: 'upright' };
        this.api.registerType('core:cube', CubeEntity, upright);
        this.api.registerType('core:sphere', PrimitiveEntity, upright);
        this.api.registerType('core:pyramid', PrimitiveEntity, upright);
        this.api.registerType('core:cylinder', PrimitiveEntity, upright);
        this.api.registerType('core:plane', PrimitiveEntity, {
            owner: grid.moduleId,
            replace: true,
            flatlandPresentation: 'ground'
        });
        this.api.registerType('core:capsule', PrimitiveEntity, upright);
        this.api.registerType('core:torus', PrimitiveEntity, upright);
        this.api.registerType('core:window', WindowEntity, {
            owner: grid.moduleId,
            replace: true,
            flatlandPresentation: 'camera-facing'
        });
        // Transform-only object: what a glTF empty, armature root, or Blender
        // collection becomes when a model is unpacked into objects. Its
        // presentation is canonical rather than upright: a structural node's
        // authored transform is what holds the model's hierarchy together, so
        // reorienting it for Flatland would take the model apart.
        this.api.registerType('core:group', GroupEntity, {
            owner: grid.moduleId,
            replace: true,
            flatlandPresentation: 'canonical'
        });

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

        this._registerConsoleCommands(grid, ctx);
    },

    onUnload(grid, { reloading } = {}) {
        if (reloading) {
            // Keep the world: the next instance adopts these registries.
            return { types: this.types, entities: this.entities };
        }
        // Real unload: despawn everything so no orphaned meshes remain.
        this.api.clear();
    },

    _registerConsoleCommands(grid, ctx) {
        const consoleApi = grid.modules.get('core.console')?.api;
        if (!consoleApi?.registerCommand) return;
        const register = (name, callback, help, metadata) => {
            const dispose = consoleApi.registerCommand(name, callback, help, {
                owner: grid.moduleId,
                ...metadata
            });
            if (dispose) ctx?.use?.(dispose);
        };
        const say = (message, color = '#cbd5e1', level = 'log') =>
            grid.modules.get('core.console')?.api?.log?.(message, color, level);

        register('spawn', async (args) => {
            if (![0, 1, 4].includes(args.length)) {
                say('Usage: spawn [type] | spawn <type> <x> <y> <z>', '#67d8ef', 'info');
                return;
            }
            const shorthand = (args[0] || 'cube').toLowerCase();
            const type = shorthand.includes(':') ? shorthand : `core:${shorthand}`;
            const entities = grid.modules.get('core.entities')?.api;
            const types = entities?.getTypes?.() || [];

            if (!types.includes(type)) {
                say(`Unknown entity type: ${type}. Registered: ${types.join(', ')}`, '#ff7272', 'error');
                return;
            }

            // Default position: 5 units in front of the camera
            let position = { x: 0, y: 1, z: 0 };
            if (args.length === 4) {
                const coordinates = args.slice(1, 4).map(Number);
                if (!coordinates.every(Number.isFinite)) {
                    say('Usage: spawn <type> <x> <y> <z> (all coordinates must be finite numbers)', '#67d8ef', 'info');
                    return;
                }
                position = { x: coordinates[0], y: coordinates[1], z: coordinates[2] };
            } else {
                const scene = grid.modules.get('core.scene');
                const placement = scene?.api?.getPlacementPose?.({
                    distance: 5,
                    minY: 0.5
                });
                if (placement?.position) {
                    position = { ...placement.position };
                } else if (scene?.camera) {
                    const dir = scene.camera.getWorldDirection(new THREE.Vector3());
                    position = {
                        x: scene.camera.position.x + dir.x * 5,
                        y: Math.max(0.5, scene.camera.position.y + dir.y * 5),
                        z: scene.camera.position.z + dir.z * 5
                    };
                }
            }

            const entity = await grid.modules.get('core.ui')?.api?.spawnEntity?.(type, position);
            if (entity) {
                say(`Spawned ${type} (${entity.id}) at ${position.x.toFixed(1)}, ${position.y.toFixed(1)}, ${position.z.toFixed(1)}`, '#5ee6a8');
            } else {
                say(`Could not spawn ${type}; the action was unavailable or denied.`, '#ffbd66', 'warn');
            }
        }, 'Spawn a registered entity type', {
            usage: 'spawn [type] | spawn <type> <x> <y> <z>',
            examples: ['spawn cube', 'spawn sphere 0 1 -3'],
            category: 'Entities'
        });

        register('entity', (args) => {
            const entities = grid.modules.get('core.entities')?.api;
            const all = entities?.getAll?.() || [];
            const subcommand = String(args[0] || 'counts').toLocaleLowerCase();

            if (subcommand === 'types') {
                const types = (entities?.getTypes?.() || []).sort((a, b) => a.localeCompare(b));
                say(`${types.length} registered entity types`, '#67d8ef', 'info');
                for (const type of types) say(`  ${type}`);
                return;
            }

            if (subcommand === 'list') {
                const query = args.slice(1).join(' ').trim();
                const matches = all
                    .filter((entity) => matchesEntitySearch(entity, query))
                    .sort((a, b) => getEntityDisplayName(a).localeCompare(
                        getEntityDisplayName(b), undefined, { sensitivity: 'base', numeric: true }
                    ));
                say(`${matches.length}${query ? ` matching '${query}'` : ''} entities`, '#67d8ef', 'info');
                for (const entity of matches) {
                    const position = formatEntityVector(entity.position);
                    const location = isEntityNavigable(grid, entity) ? 'current' : 'inactive/hidden';
                    say(`  ${getEntityDisplayName(entity)} [${entity.type}] ${entity.id} @ ${position} (${location})`);
                }
                return;
            }

            if (subcommand === 'info') {
                try {
                    const entity = resolveEntityTarget(grid, args.slice(1).join(' '));
                    const activeIds = grid.modules.get('core.spaces')?.api?.getActiveEntityIds?.();
                    const active = entity.type === 'core:avatar' || entity.data?.transient
                        ? entity.mesh?.visible !== false
                        : activeIds instanceof Set ? activeIds.has(entity.id) : null;
                    say(`${getEntityDisplayName(entity)} (${entity.id})`, '#67d8ef', 'info');
                    say(`  Type: ${entity.type || 'unknown'}`);
                    say(`  Position: ${formatEntityVector(entity.position)}`);
                    say(`  Rotation: ${formatEntityVector(entity.rotation)}`);
                    say(`  Scale: ${formatEntityVector(entity.scale)}`);
                    say(`  Current layer: ${active === null ? 'unknown' : active ? 'yes' : 'no'}`);
                    say(`  Visible: ${entity.mesh ? entity.mesh.visible !== false ? 'yes' : 'no' : 'no mesh'}`);
                    if (entity.data?.owner) say(`  Owner: ${entity.data.owner}`);
                    const tags = collectEntityTags(entity);
                    if (tags.length) say(`  Tags: ${tags.join(', ')}`);
                } catch (error) {
                    say(error.message, '#ff7272', 'error');
                }
                return;
            }

            if (subcommand === 'counts') {
                const counts = new Map();
                for (const entity of all) {
                    counts.set(entity.type, (counts.get(entity.type) || 0) + 1);
                }
                say(`${all.length} entities`, '#67d8ef', 'info');
                for (const [type, count] of [...counts].sort(([a], [b]) => a.localeCompare(b))) {
                    say(`  ${type}: ${count}`);
                }
                return;
            }

            say('Usage: entity types | list [query] | info <id|name> | counts', '#67d8ef', 'info');
        }, 'Inspect registered types and live entities without modifying them', {
            usage: 'entity types | entity list [query] | entity info <id|name> | entity counts',
            examples: ['entity types', 'entity list project', 'entity info cube-123', 'entities'],
            category: 'Entities',
            aliases: ['entities']
        });
    },

    onUpdate(deltaTime) {
        for (const entity of this.entities.values()) {
            if (!entity.onUpdate || entity._updateFaulted) continue;
            // Contain each object at its own boundary. Entity subclasses come
            // from installed modules as well as core, and an unguarded loop
            // lets one bad object cost every object after it in this Map its
            // frame — and after five such frames ModuleManager disables
            // core.entities outright, stopping every spinner in the world
            // while the module's API keeps answering as if nothing is wrong.
            try {
                entity.onUpdate(deltaTime);
                // A throw while a dependency is briefly missing mid-reload is
                // transient. Only a entity that cannot get through a frame
                // repeatedly is parked, on the same consecutive-failure terms
                // ModuleManager applies to modules — and unlike a module, an
                // entity survives its module's reload, so parking one on a
                // single bad frame would strand it until it is respawned.
                if (entity._updateFailures) entity._updateFailures = 0;
            } catch (error) {
                const count = (entity._updateFailures || 0) + 1;
                entity._updateFailures = count;
                if (count >= MAX_CONSECUTIVE_ENTITY_UPDATE_ERRORS) entity._updateFaulted = true;
                console.error(
                    `[Entities] Error in '${entity.id}' (${entity.type}) update ` +
                    `(${count}/${MAX_CONSECUTIVE_ENTITY_UPDATE_ERRORS})` +
                    `${entity._updateFaulted ? ' — paused' : ''}:`,
                    error
                );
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
        registerType(typeId, classRef, {
            owner = null,
            replace = false,
            flatlandPresentation = undefined
        } = {}) {
            const existing = this.types.get(typeId);
            if (existing && !replace && existing.owner !== owner) {
                console.warn(
                    `[Entities] Type '${typeId}' is already registered by '${existing.owner || 'unknown'}'; ` +
                    `registration by '${owner || 'unknown'}' refused (pass replace:true to override)`
                );
                return null;
            }
            const presentationPolicy = normalizeFlatlandPresentationPolicy(
                flatlandPresentation,
                existing?.flatlandPresentation || DEFAULT_FLATLAND_PRESENTATION_POLICY
            );
            this.types.set(typeId, {
                classRef,
                owner,
                flatlandPresentation: presentationPolicy
            });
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

        getFlatlandPresentationPolicy(entityOrType) {
            const typeId = typeof entityOrType === 'string'
                ? entityOrType
                : entityOrType?.type;
            return normalizeFlatlandPresentationPolicy(
                this.types.get(typeId)?.flatlandPresentation
            );
        },

        // Base class for externally loaded modules, which can't import it.
        getEntityBaseClass() {
            return Entity;
        },

        // Shared by type-owning modules that need to adapt the default pose
        // (for example, the local preference that lays image/PDF panels flat).
        getSpawnFacingRotation(position, options = {}) {
            const camera = placementFacingCamera(this.grid.modules.get('core.scene'));
            return getSpawnFacingRotation(camera, position, options);
        },

        async spawn(type, data = {}, options = {}) {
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
            if (options.requiredId && data?.id !== options.requiredId) {
                console.warn(
                    `[Entities] Atomic spawn of '${type}' required id '${options.requiredId}', ` +
                    `but a hook supplied '${data?.id || 'none'}'`
                );
                return null;
            }

            // Re-check: the type's owner may have unloaded while the
            // (async) hook chain above was running.
            const typeEntry = this.types.get(type);
            if (!typeEntry) {
                console.error(`Entity type '${type}' was unregistered during spawn`);
                return null;
            }
            if (options.placement === true) {
                data = this.grid.modules.get('core.scene')?.api
                    ?.preparePlacementData?.(data) || data;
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

            // A new object with no authored rotation should start upright and
            // face the person who spawned it. Saved/shared objects always
            // serialize a rotation, so restoring them remains deterministic
            // and does not depend on the receiving user's camera.
            if (data.rotation === undefined) {
                const camera = placementFacingCamera(this.grid.modules.get('core.scene'));
                data.rotation = getSpawnFacingRotation(camera, data.position);
            }

            // Create instance
            // We pass 'this.grid' which is the ModuleManager (or wrapper)
            const entity = new EntityClass(id, type, data, this.grid);
            if (options.deferComponentRuntime === true) {
                entity._deferComponentRuntime = true;
            }

            await entity.onCreate();
            entity.applyStoredAppearance?.();
            entity.applyVisibility?.(true);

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
            // Component runtimes are owned by core.components and attach only
            // after the object is fully created, raycast-tagged, and present in
            // the scene. The event below remains a reload-safe fallback.
            if (options.deferComponentRuntime !== true) {
                this.grid.modules.get('core.components')?.api?.attachObject?.(entity);
            }
            this.grid.modules.emit('entity:spawned', {
                id,
                type,
                entity,
                componentRuntimeDeferred: options.deferComponentRuntime === true
            });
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
                    // Stop audio, release model leases, and detach any other
                    // capabilities before the object's own visual is destroyed.
                    this.grid.modules.get('core.components')?.api?.detachObject?.(id);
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

function formatEntityVector(vector) {
    if (!vector) return 'unknown';
    const values = [vector.x, vector.y, vector.z].map((value) => Number(value));
    if (!values.every(Number.isFinite)) return 'unknown';
    return values.map((value) => value.toFixed(2)).join(', ');
}

function collectEntityTags(entity) {
    const values = [];
    for (const raw of [entity?.data?.tags, entity?.data?.tag]) {
        if (Array.isArray(raw)) values.push(...raw);
        else if (typeof raw === 'string') values.push(...raw.split(','));
    }
    return [...new Set(values.map((tag) => String(tag).trim()).filter(Boolean))];
}

function matchesEntitySearch(entity, query) {
    const folded = String(query || '').trim().toLocaleLowerCase();
    if (!folded) return true;
    return [
        getEntityDisplayName(entity),
        entity?.id,
        entity?.type,
        entity?.data?.owner,
        ...collectEntityTags(entity)
    ].some((value) => String(value || '').toLocaleLowerCase().includes(folded));
}
