// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { allowSpaceUserAction } from '../spaces/SpaceUserPolicy.js';
import { Entity, getEntityPersistenceTransform } from './Entity.js';
import { StrokeEntity } from './default/StrokeEntity.js';
import { CubeEntity } from './default/CubeEntity.js';
import { GroupEntity } from './default/GroupEntity.js';
import { PrimitiveEntity } from './default/PrimitiveEntity.js';
import { WindowEntity } from './default/WindowEntity.js';
import { UnavailableEntity } from './default/UnavailableEntity.js';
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
        this._acceptingTypeReconciliation = true;
        this._typeReconciliationQueue = Promise.resolve();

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
        this.api.registerType('core:stroke', StrokeEntity, {
            owner: grid.moduleId, replace: true, flatlandPresentation: 'canonical'
        });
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
        grid.modules.on('module:disabled', ({ id }) => {
            this._queueOwnerTypeAvailability(id, false, 'provider-disabled');
        });
        grid.modules.on('module:enabled', ({ id }) => {
            this._queueOwnerTypeAvailability(id, true, 'provider-enabled');
        });

        grid.modules.on('module:loaded', ({ id }) => {
            // A type is registered during its provider's onLoad, but activating
            // preserved objects must wait until that whole hook succeeds and
            // ModuleManager marks the provider active.
            this._queueOwnerTypeAvailability(id, true, 'provider-loaded');

            // When the scene module hot-reloads it builds a fresh THREE.Scene;
            // re-parent every live entity mesh so the world isn't lost.
            if (id !== 'core.scene') return;
            const sceneModule = this.grid.modules.get('core.scene');
            if (!sceneModule?.scene) return;
            for (const entity of this.entities.values()) {
                if (entity.mesh) sceneModule.scene.add(entity.mesh);
            }
        });

        this._registerConsoleCommands(grid, ctx);
    },

    async onUnload(grid, { reloading } = {}) {
        this._acceptingTypeReconciliation = false;
        await this._typeReconciliationQueue?.catch?.(() => {});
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
            const registration = this.types?.get(entity.type);
            if (!entity.isUnavailableType && this.types
                && (!registration
                    || !this._isRegistrationAvailable(registration)
                    || (entity._entityTypeRegistrationToken
                        && entity._entityTypeRegistrationToken !== (
                            registration.implementationToken || registration.token
                        )))) {
                continue;
            }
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

    _isRegistrationAvailable(registration, { includeLoading = false } = {}) {
        if (!registration) return false;
        const owner = registration.owner;
        if (!owner) return true;
        if (typeof this.grid?.modules?.getState !== 'function') return true;
        const state = this.grid.modules.getState(owner);
        return state === 'active' || (includeLoading && state === 'loading');
    },

    _cloneEntityData(data) {
        return JSON.parse(JSON.stringify(data || {}));
    },

    _captureEntityState(entity) {
        const data = this._cloneEntityData(entity.data || {});
        const persistenceTransform = getEntityPersistenceTransform(entity) || entity;
        data.id = entity.id;
        data.position = {
            x: persistenceTransform.position?.x ?? 0,
            y: persistenceTransform.position?.y ?? 0,
            z: persistenceTransform.position?.z ?? 0
        };
        data.rotation = {
            x: persistenceTransform.rotation?.x ?? 0,
            y: persistenceTransform.rotation?.y ?? 0,
            z: persistenceTransform.rotation?.z ?? 0
        };
        data.scale = {
            x: persistenceTransform.scale?.x ?? 1,
            y: persistenceTransform.scale?.y ?? 1,
            z: persistenceTransform.scale?.z ?? 1
        };
        return {
            id: entity.id,
            type: entity.type,
            data,
            visible: entity.mesh?.visible !== false
        };
    },

    async _constructEntity(type, data, {
        registration = null,
        unavailableReason = null,
        deferComponentRuntime = false,
        entityId = null
    } = {}) {
        const EntityClass = registration?.classRef || UnavailableEntity;
        const id = entityId || data.id || crypto.randomUUID();
        const entity = registration
            ? new EntityClass(id, type, data, this.grid)
            : new EntityClass(id, type, data, this.grid, {
                reason: unavailableReason || 'unregistered'
            });
        if (deferComponentRuntime || !registration) {
            entity._deferComponentRuntime = true;
        }
        if (registration?.token) {
            entity._entityTypeRegistrationToken = registration.implementationToken
                || registration.token;
        }

        try {
            await entity.onCreate();
            if (entity.id !== id) {
                throw new Error(
                    `Entity implementation changed its stable id from '${id}' to '${entity.id}'`
                );
            }
            entity.applyStoredAppearance?.();
            entity.applyVisibility?.(true);
        } catch (error) {
            try {
                entity.onDestroy?.();
            } catch (cleanupError) {
                console.error(
                    `[Entities] Failed to clean up incomplete '${type}' entity '${id}':`,
                    cleanupError
                );
            }
            throw error;
        }

        if (entity.mesh) {
            entity.mesh.traverse((object) => {
                if (object.isMesh && !object.userData.entityId) {
                    object.userData.entityId = id;
                }
            });
        }
        return entity;
    },

    _addEntityToScene(entity) {
        if (!entity?.mesh) return;
        const sceneModule = this.grid.modules.get('core.scene');
        if (sceneModule?.scene) sceneModule.scene.add(entity.mesh);
        else console.warn('core.scene not found, entity mesh not added to scene');
    },

    _installConstructedEntity(entity) {
        this._addEntityToScene(entity);
        this.entities.set(entity.id, entity);
        if (!entity._deferComponentRuntime) {
            this.grid.modules.get('core.components')?.api?.attachObject?.(entity);
        }
        this.grid.modules.emit('entity:spawned', {
            id: entity.id,
            type: entity.type,
            entity,
            componentRuntimeDeferred: entity._deferComponentRuntime === true
        });
        return entity;
    },

    async _replaceEntityImplementation(entity, {
        registration = null,
        unavailableReason = null
    } = {}) {
        if (!entity || this.entities.get(entity.id) !== entity) return false;
        let captured;
        try {
            captured = this._captureEntityState(entity);
        } catch (error) {
            console.error(
                `[Entities] Could not preserve '${entity.id}' while changing its implementation:`,
                error
            );
            return false;
        }

        let replacement;
        try {
            replacement = await this._constructEntity(captured.type, captured.data, {
                registration,
                unavailableReason
            });
        } catch (error) {
            if (entity.isUnavailableType) entity.unavailableReason = 'provider-error';
            console.error(
                `[Entities] Could not activate '${captured.type}' for '${captured.id}':`,
                error
            );
            if (registration && !entity.isUnavailableType) {
                return await this._replaceEntityImplementation(entity, {
                    unavailableReason: 'provider-error'
                });
            }
            return false;
        }

        if (this.entities.get(entity.id) !== entity) {
            try { replacement.onDestroy?.(); } catch (_) { /* stale replacement */ }
            return false;
        }
        if (registration) {
            const live = this.types.get(captured.type);
            if (live?.token !== registration.token || !this._isRegistrationAvailable(live)) {
                try { replacement.onDestroy?.(); } catch (_) { /* stale registration */ }
                return false;
            }
        }

        // Construction may await provider work, but the visible/map swap below
        // has no await: the stable id never points at two live implementations.
        this.grid.modules.get('core.components')?.api?.detachObject?.(entity.id);
        try {
            entity.onDestroy?.();
        } catch (error) {
            console.error(`Entity '${entity.id}' cleanup failed during implementation swap:`, error);
            entity.mesh?.removeFromParent?.();
        }
        replacement.mesh && (replacement.mesh.visible = captured.visible);
        this._addEntityToScene(replacement);
        this.entities.set(replacement.id, replacement);

        if (!replacement._deferComponentRuntime) {
            this.grid.modules.get('core.components')?.api?.attachObject?.(replacement);
        }
        this.grid.modules.get('core.spaces')?.api?.refreshEntityVisibility?.(replacement.id);
        this.grid.modules.emit('entity:implementation-replaced', {
            id: replacement.id,
            type: replacement.type,
            entity: replacement,
            previousEntity: entity,
            unavailable: replacement.isUnavailableType === true,
            reason: replacement.unavailableReason || null
        });
        this.grid.modules.emit('entity:changed', {
            id: replacement.id,
            entity: replacement,
            previousEntity: entity,
            reason: 'implementation-replaced'
        });
        return true;
    },

    _queueTypeAvailability(typeId, {
        available,
        registration = null,
        registrationToken = registration?.token || null,
        implementationToken = registration?.implementationToken
            || registration?.token
            || null,
        reason = available ? 'registered' : 'unregistered'
    } = {}) {
        if (!this._acceptingTypeReconciliation) return Promise.resolve(false);
        const run = async () => {
            if (available) {
                const liveRegistration = this.types.get(typeId);
                if (!liveRegistration
                    || liveRegistration.token !== registrationToken
                    || !this._isRegistrationAvailable(liveRegistration)) return false;
                let changed = false;
                for (const entity of [...this.entities.values()]) {
                    // Each replacement awaits onCreate. The provider may have
                    // reloaded meanwhile; do not construct the next entity
                    // through a retired registration or its unloaded services.
                    if (this.types.get(typeId)?.token !== registrationToken
                        || !this._isRegistrationAvailable(liveRegistration)) return changed;
                    if (entity.type !== typeId) continue;
                    if (!entity.isUnavailableType
                        && entity._entityTypeRegistrationToken === (
                            liveRegistration.implementationToken || liveRegistration.token
                        )) {
                        continue;
                    }
                    changed = await this._replaceEntityImplementation(entity, {
                        registration: liveRegistration
                    }) || changed;
                }
                return changed;
            }

            const replacementRegistration = this.types.get(typeId);
            if (replacementRegistration
                && this._isRegistrationAvailable(replacementRegistration, {
                    includeLoading: true
                })) {
                // A fast disable/enable or unload/reload can install the next
                // provider before this queued task runs. Its available task
                // will swap directly, avoiding a one-frame placeholder flash.
                return false;
            }
            let changed = false;
            for (const entity of [...this.entities.values()]) {
                if (entity.type !== typeId || entity.isUnavailableType) continue;
                if (implementationToken
                    && entity._entityTypeRegistrationToken
                    && entity._entityTypeRegistrationToken !== implementationToken) continue;
                changed = await this._replaceEntityImplementation(entity, {
                    unavailableReason: reason
                }) || changed;
            }
            return changed;
        };
        const pending = this._typeReconciliationQueue.then(run, run);
        this._typeReconciliationQueue = pending.catch((error) => {
            console.error(`[Entities] Type reconciliation failed for '${typeId}':`, error);
        });
        return pending;
    },

    _queueOwnerTypeAvailability(owner, available, reason) {
        if (!owner) return;
        for (const [typeId, registration] of this.types) {
            if (registration.owner !== owner) continue;
            this._queueTypeAvailability(typeId, {
                available,
                registration,
                registrationToken: registration.token,
                implementationToken: registration.implementationToken || registration.token,
                reason
            });
        }
    },

    _unregisterTypeRegistration(typeId, { owner = undefined, token = undefined } = {}) {
        const registration = this.types.get(typeId);
        if (!registration) return false;
        if (owner !== undefined && registration.owner !== owner) return false;
        if (token !== undefined && registration.token !== token) return false;
        this.types.delete(typeId);
        this._queueTypeAvailability(typeId, {
            available: false,
            registrationToken: registration.token,
            implementationToken: registration.implementationToken || registration.token,
            reason: 'type-unregistered'
        });
        this.grid.modules.emit?.('entity:types-changed', {
            action: 'unregistered',
            types: [typeId],
            owner: registration.owner ?? null
        });
        return true;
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
            // Every registration gets a fresh token. A disposer retained by a
            // prior module instance must never unregister its replacement.
            const token = Symbol(typeId);
            const implementationToken = existing?.owner === owner
                && existing?.classRef === classRef
                ? existing.implementationToken || existing.token || Symbol(typeId)
                : Symbol(typeId);
            const registration = {
                classRef,
                owner,
                flatlandPresentation: presentationPolicy,
                token,
                implementationToken
            };
            this.types.set(typeId, registration);
            const ownerState = owner && typeof this.grid.modules.getState === 'function'
                ? this.grid.modules.getState(owner)
                : null;
            if (ownerState !== 'loading') {
                this._queueTypeAvailability(typeId, {
                    available: true,
                    registration,
                    registrationToken: token,
                    implementationToken,
                    reason: 'type-registered'
                });
            }
            this.grid.modules.emit?.('entity:types-changed', {
                action: existing ? 'replaced' : 'registered',
                types: [typeId],
                owner
            });
            console.log(`Registered entity type: ${typeId}${owner ? ` (${owner})` : ''}`);
            const modules = this.grid.modules;
            return () => modules.get('core.entities')?._unregisterTypeRegistration?.(
                typeId,
                { owner, token }
            ) || false;
        },

        unregisterType(typeId) {
            return this._unregisterTypeRegistration(typeId);
        },

        // Drop every type a module contributed (invoked on module unload).
        purgeTypesByOwner(owner) {
            if (!owner) return [];
            const removed = [];
            for (const [typeId, entry] of [...this.types]) {
                if (entry.owner === owner
                    && this._unregisterTypeRegistration(typeId, {
                        owner,
                        token: entry.token
                    })) {
                    removed.push(typeId);
                    console.log(`[Entities] Unregistered type '${typeId}' (owner '${owner}' unloaded)`);
                }
            }
            return removed;
        },

        getTypes() {
            return [...this.types.keys()];
        },

        isTypeAvailable(typeId) {
            return this._isRegistrationAvailable(this.types.get(typeId));
        },

        isUnavailable(entityOrId) {
            const entity = typeof entityOrId === 'string'
                ? this.entities.get(entityOrId)
                : entityOrId;
            return entity?.isUnavailableType === true;
        },

        whenTypeReconciliationSettled() {
            return this._typeReconciliationQueue;
        },

        getFlatlandPresentationPolicy(entityOrType) {
            if (entityOrType?.data?.flatlandPresentation === 'ground') return 'ground';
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
            const userPlacement = options.placement === true || options.userInitiated === true;
            // Callers with a delayed user action may retire its world/window
            // while hooks or construction await. Recheck before publication.
            const placementAllowed = () =>
                (typeof options.canCommit !== 'function' || options.canCommit() === true)
                && (!userPlacement || allowSpaceUserAction(
                    this.grid, 'entity:spawn', { entityType: type }));
            if (!placementAllowed()) return null;
            const allowUnavailableType = options.allowUnavailableType === true;
            const preserveSerializedData = options.preserveSerializedData === true;
            const availabilityOptions = { includeLoading: !preserveSerializedData };
            const originalData = preserveSerializedData
                ? this._cloneEntityData(data)
                : data;
            let typeEntry = this.types.get(type);
            let registration = this._isRegistrationAvailable(typeEntry, availabilityOptions)
                ? typeEntry
                : null;
            if (!registration && !allowUnavailableType) {
                console.error(`Unknown or unavailable entity type: ${type}`);
                return null;
            }

            if (preserveSerializedData) {
                data = this._cloneEntityData(originalData);
                // Preserve the existing hook contract for known providers.
                // Unknown/disabled records never reached this hook before and
                // remain opaque while represented by a placeholder.
                if (registration) {
                    data = await this.grid.hooks.filter('entity:spawn', data, type);
                    if (data === null) {
                        console.log(`[Entities] Spawn of '${type}' vetoed by an entity:spawn hook`);
                        return null;
                    }
                    typeEntry = this.types.get(type);
                    registration = this._isRegistrationAvailable(typeEntry, availabilityOptions)
                        ? typeEntry
                        : null;
                    if (!registration && !allowUnavailableType) {
                        console.error(`Entity type '${type}' became unavailable during spawn`);
                        return null;
                    }
                    if (!registration) {
                        // The provider disappeared while its hook awaited.
                        // A placeholder must retain the signed/saved record,
                        // not a provider-authored intermediate rewrite.
                        data = this._cloneEntityData(originalData);
                    }
                }
            } else {
                // Interception point for ordinary newly-authored objects.
                data = await this.grid.hooks.filter('entity:spawn', data, type);
                if (data === null) {
                    console.log(`[Entities] Spawn of '${type}' vetoed by an entity:spawn hook`);
                    return null;
                }
                typeEntry = this.types.get(type);
                registration = this._isRegistrationAvailable(typeEntry, availabilityOptions)
                    ? typeEntry
                    : null;
                if (!registration && !allowUnavailableType) {
                    console.error(`Entity type '${type}' became unavailable during spawn`);
                    return null;
                }
            }
            if (!data || typeof data !== 'object' || Array.isArray(data)) {
                console.error(`Entity data for '${type}' must be an object`);
                return null;
            }
            if (options.requiredId && data.id !== options.requiredId) {
                console.warn(
                    `[Entities] Atomic spawn of '${type}' required id '${options.requiredId}', ` +
                    `but received '${data.id || 'none'}'`
                );
                return null;
            }
            if (options.placement === true) {
                data = this.grid.modules.get('core.scene')?.api
                    ?.preparePlacementData?.(data) || data;
            }
            if (!placementAllowed()) return null;
            const id = data.id || crypto.randomUUID();

            // Entity IDs are global across every loaded layer. Hooks may
            // rewrite data.id, so collision protection belongs here, after
            // the hook chain and immediately before construction/insertion.
            // `replaceExisting` swaps out the object with `requiredId`, once
            // the new one is ready: refused or failed, the old one just stays.
            const replaces = options.replaceExisting === true && options.requiredId === id;
            if (this.entities.has(id) && !replaces) {
                console.error(`Entity id '${id}' is already in use`);
                return null;
            }

            // Stamp ownership only for newly-authored records. A restored
            // placeholder must retain the sender's exact permission metadata.
            if (!preserveSerializedData && !data.owner) {
                const users = this.grid.modules.get('core.users');
                data.owner = users?.api?.getCurrentUser?.()?.publicKey || null;
            }

            // A new object with no authored rotation should start upright and
            // face the person who spawned it. Saved/shared objects always
            // serialize a rotation, so restoring them remains deterministic
            // and does not depend on the receiving user's camera.
            if (!preserveSerializedData && data.rotation === undefined) {
                const camera = placementFacingCamera(this.grid.modules.get('core.scene'));
                data.rotation = getSpawnFacingRotation(camera, data.position);
            }

            let entity;
            try {
                entity = await this._constructEntity(type, data, {
                    registration,
                    unavailableReason: typeEntry ? 'provider-disabled' : 'unregistered',
                    deferComponentRuntime: options.deferComponentRuntime === true,
                    entityId: id
                });
            } catch (error) {
                if (!allowUnavailableType || !registration) throw error;
                console.error(
                    `[Entities] Provider for '${type}' failed while restoring '${id}'; ` +
                    'using a data-preserving placeholder:',
                    error
                );
                entity = await this._constructEntity(
                    type,
                    this._cloneEntityData(originalData),
                    { unavailableReason: 'provider-error', entityId: id }
                );
                registration = null;
            }

            // A provider can disappear while its asynchronous onCreate runs.
            // Never install that stale implementation into the live registry.
            if (registration) {
                const live = this.types.get(type);
                if (live?.token !== registration.token
                    || !this._isRegistrationAvailable(live, availabilityOptions)) {
                    try { entity.onDestroy?.(); } catch (_) { /* stale provider instance */ }
                    if (!allowUnavailableType) return null;
                    entity = await this._constructEntity(
                        type,
                        this._cloneEntityData(originalData),
                        { unavailableReason: 'provider-unloaded', entityId: id }
                    );
                }
            }

            // Construction can await. Repeat the collision check immediately
            // before insertion so a concurrent spawn cannot be overwritten.
            if (!placementAllowed()) {
                try { entity.onDestroy?.(); } catch (_) { /* cancelled placement */ }
                return null;
            }
            if (this.entities.has(id)) {
                if (replaces) this.api.remove(id, { reason: 'replaced' });
                else {
                    try { entity.onDestroy?.(); } catch (_) { /* detached entity */ }
                    console.error(`Entity id '${id}' is already in use`);
                    return null;
                }
            }
            return this._installConstructedEntity(entity);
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
