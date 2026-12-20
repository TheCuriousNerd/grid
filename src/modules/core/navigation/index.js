// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import {
    clearEntityPersistenceTransform,
    getEntityPersistenceTransform,
    setEntityPersistenceTransform
} from '../entities/Entity.js';
import {
    navigationDebugSegments
} from './NavigationMesh.js';
import { NavigationService } from './NavigationService.js';
import { NavigationAgentSystem } from './NavigationAgentSystem.js';
import { PerceptionService } from './PerceptionService.js';
import {
    NAVIGATION_COMPONENT_DEFINITION_FACTORIES
} from './NavigationComponents.js';

const SHARED_AUTHORITY_OPERATIONS = new Set([
    'simulate-agent', 'sense', 'perceive-candidate', 'behavior-tick',
    'behavior-query', 'behavior-command'
]);

function clonePlain(value, fallback = null) {
    try {
        if (typeof structuredClone === 'function') return structuredClone(value);
        return JSON.parse(JSON.stringify(value));
    } catch {
        return fallback;
    }
}

function finite(value, fallback = 0) {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
}

function vectorRecord(value, fallback = { x: 0, y: 0, z: 0 }) {
    return {
        x: finite(value?.x, fallback.x),
        y: finite(value?.y, fallback.y),
        z: finite(value?.z, fallback.z)
    };
}

function entityTransform(entity) {
    return {
        position: vectorRecord(entity?.position),
        rotation: vectorRecord(entity?.rotation),
        scale: vectorRecord(entity?.scale, { x: 1, y: 1, z: 1 })
    };
}

function positionsMatch(left, right, epsilon = 1e-7) {
    if (!left || !right) return false;
    return Math.abs(finite(left.x) - finite(right.x)) <= epsilon
        && Math.abs(finite(left.y) - finite(right.y)) <= epsilon
        && Math.abs(finite(left.z) - finite(right.z)) <= epsilon;
}

function applyEntityPosition(entity, position) {
    if (!entity || !position) return false;
    entity.position?.set?.(position.x, position.y, position.z);
    entity.mesh?.position?.set?.(position.x, position.y, position.z);
    entity.mesh?.updateMatrixWorld?.(true);
    return true;
}

function objectReferenceId(value) {
    if (typeof value === 'string') return value;
    return typeof value?.objectId === 'string' ? value.objectId : null;
}

function compareIds(left, right) {
    const a = String(left);
    const b = String(right);
    return a === b ? 0 : a < b ? -1 : 1;
}

function authorityMode(value) {
    return ['local', 'owner', 'server'].includes(value?.mode) ? value.mode : 'local';
}

function createDebugLines(data, color) {
    const segments = navigationDebugSegments(data);
    const positions = new Float32Array(segments.length * 6);
    for (let index = 0; index < segments.length; index++) {
        const segment = segments[index];
        const offset = index * 6;
        positions[offset] = segment.from.x;
        positions[offset + 1] = segment.from.y + 0.025;
        positions[offset + 2] = segment.from.z;
        positions[offset + 3] = segment.to.x;
        positions[offset + 4] = segment.to.y + 0.025;
        positions[offset + 5] = segment.to.z;
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    const material = new THREE.LineBasicMaterial({
        color: new THREE.Color(color || '#38bdf8'),
        transparent: true,
        opacity: 0.9,
        depthWrite: false
    });
    const lines = new THREE.LineSegments(geometry, material);
    lines.name = 'Grid navigation debug overlay';
    lines.frustumCulled = false;
    lines.renderOrder = 1000;
    lines.userData.navigationDebug = true;
    return lines;
}

function disposeDebugRecord(record) {
    if (!record) return;
    record.lines?.removeFromParent?.();
    record.lines?.geometry?.dispose?.();
    record.lines?.material?.dispose?.();
}

export function createCoreNavigationModule() {
    return {
        async onLoad(grid, ctx) {
            this.grid = grid;
            this.ctx = ctx;
            this.destroyed = false;
            this.enabled = true;
            this.registryToken = Object.freeze({ generation: Symbol('core.navigation') });
            this.componentIntegrationDisposers = [];
            this.componentIntegrationToken = null;
            this.authorityProviders = new Map();
            this.agentBindings = new Map();
            this.presentationLeases = new Map();
            this.debugOverlays = new Map();
            this.lastStep = null;
            this.diagnostics = [];

            this.navigation = new NavigationService();
            this.agents = new NavigationAgentSystem(this.navigation, {
                getPose: (agentId) => this._getAgentPose(agentId),
                moveAgent: (agentId, movement) => this._moveAgent(agentId, movement),
                authority: (operation, details) => this._allowsAuthority(operation, details),
                getAuthorityEpoch: (agentId, authority) =>
                    this._authorityEpoch(agentId, authority),
                onDiagnostic: (diagnostic) => this._recordDiagnostic(diagnostic)
            });
            this.perception = new PerceptionService({
                spatialQueries: {
                    segmentCast: (options, out) =>
                        this.grid?.modules?.get?.('core.physics')?.api?.segmentCast?.(options, out) || []
                },
                candidateProvider: (sensor, context) =>
                    this._perceptionCandidates(sensor, context),
                authority: (operation, details) => this._allowsAuthority(operation, details)
            });

            for (const key of Object.keys(this.api)) {
                if (typeof this.api[key] === 'function') this.api[key] = this.api[key].bind(this);
            }

            this._installComponentIntegration(true);
            grid.modules.on('module:before-unload', ({ id } = {}) => {
                if (id === 'core.components') this._disposeComponentIntegration();
            });
            grid.modules.on('module:loaded', ({ id } = {}) => {
                if (id === 'core.components' && !this.destroyed) {
                    this._installComponentIntegration(true);
                }
            });
            ctx.use(() => this._destroyServices());
        },

        _installComponentIntegration(force = false) {
            const components = this.grid?.modules?.get?.('core.components');
            if (!components?.api?.registerDefinition) {
                throw new Error('core.navigation requires core.components');
            }
            const token = components.registry || components.runtime || components;
            if (!force && token === this.componentIntegrationToken) return false;
            this._disposeComponentIntegration();
            const disposers = [];
            for (const createDefinition of NAVIGATION_COMPONENT_DEFINITION_FACTORIES) {
                const definition = createDefinition();
                const dispose = components.api.registerDefinition(definition, {
                    owner: this.grid.moduleId,
                    replace: true
                });
                if (!dispose) {
                    for (const rollback of disposers.reverse()) rollback();
                    throw new Error(`core.navigation could not register '${definition.type}'`);
                }
                disposers.push(dispose);
                this.ctx?.use?.(dispose);
            }
            this.componentIntegrationDisposers = disposers;
            this.componentIntegrationToken = token;
            return true;
        },

        _disposeComponentIntegration() {
            let changed = false;
            for (const dispose of this.componentIntegrationDisposers?.splice?.(0)?.reverse?.() || []) {
                try { changed = dispose() !== false || changed; } catch { /* stale registry */ }
            }
            this.componentIntegrationToken = null;
            return changed;
        },

        _recordDiagnostic(diagnostic) {
            this.diagnostics.push({
                ...clonePlain(diagnostic, {}),
                time: Date.now()
            });
            while (this.diagnostics.length > 128) this.diagnostics.shift();
            this.grid?.modules?.emit?.('navigation:diagnostic', clonePlain(diagnostic, {}));
        },

        _activeAuthorityProvider() {
            return this._activeAuthorityProviderEntry()?.[1] || null;
        },

        _activeAuthorityProviderEntry() {
            return [...this.authorityProviders.entries()].at(-1) || null;
        },

        _allowsAuthority(operation, details = {}) {
            if (this.destroyed || !this.enabled) return false;
            if (!SHARED_AUTHORITY_OPERATIONS.has(operation)) return true;
            const authority = details.authority || details.sensorAuthority || null;
            if (authorityMode(authority) === 'local') return true;
            const provider = this._activeAuthorityProvider();
            if (!provider) return false;
            const method = provider.canSimulate || provider.can;
            if (typeof method !== 'function') return false;
            try {
                const safeDetails = { ...details };
                delete safeDetails.ownerToken;
                return method.call(
                    provider, 'navigation', operation, clonePlain(safeDetails, {})) === true;
            } catch (error) {
                this._recordDiagnostic({
                    type: 'authority-provider-error', operation,
                    error: error?.message || String(error)
                });
                return false;
            }
        },

        _authorityEpoch(agentId, authority) {
            if (authorityMode(authority) === 'local') return finite(authority?.revision, 0);
            const provider = this._activeAuthorityProvider();
            try {
                const epoch = provider?.getEpoch?.(
                    'navigation', String(authority?.simulationId || agentId), clonePlain(authority, null));
                return Number.isSafeInteger(epoch) && epoch >= 0 ? epoch : null;
            } catch {
                return null;
            }
        },

        _entity(objectId) {
            return objectId
                ? this.grid?.modules?.get?.('core.entities')?.api?.get?.(String(objectId)) || null
                : null;
        },

        _characterComponent(entity) {
            return (Array.isArray(entity?.data?.components) ? entity.data.components : [])
                .find((component) => component?.type === 'character-controller'
                    && component.enabled !== false) || null;
        },

        _hasPhysicsBody(entity) {
            return (Array.isArray(entity?.data?.components) ? entity.data.components : [])
                .some((component) => component?.type === 'rigid-body' && component.enabled !== false);
        },

        _getAgentPose(agentId) {
            const binding = this.agentBindings.get(String(agentId));
            const entity = this._entity(binding?.objectId);
            if (!entity) return null;
            const character = this._characterComponent(entity);
            const physics = this.grid?.modules?.get?.('core.physics')?.api;
            const state = character ? physics?.getCharacterState?.(character.id) : null;
            return state?.position
                ? { position: clonePlain(state.position, null), velocity: clonePlain(state.velocity, null) }
                : { position: vectorRecord(entity.position) };
        },

        _canMoveEntity(entity) {
            const spaces = this.grid?.modules?.get?.('core.spaces')?.api;
            const activeLayer = spaces?.getActiveLayer?.();
            const activeIds = spaces?.getActiveEntityIds?.();
            if (activeLayer == null || !(activeIds instanceof Set) || !activeIds.has(entity.id)) {
                return false;
            }
            const permissions = this.grid?.modules?.get?.('core.permissions')?.api;
            return permissions?.can?.('entity:modify', {
                layerId: Number(activeLayer),
                targetOwnerId: entity.data?.owner || null,
                targetAccess: entity.data?.mutationAccess ?? null
            }) === true;
        },

        _moveAgent(agentId, movement = {}) {
            const binding = this.agentBindings.get(String(agentId));
            const entity = this._entity(binding?.objectId);
            if (!entity) return false;
            const displacement = vectorRecord(movement.displacement);
            const character = this._characterComponent(entity);
            const physics = this.grid?.modules?.get?.('core.physics')?.api;
            if (character) {
                return physics?.moveCharacter?.(character.id, displacement, {
                    deltaTime: movement.deltaTime
                }) || false;
            }
            // A rigid body without a Character Controller must be driven through
            // physics explicitly. Falling back to a transform write would tunnel.
            if (this._hasPhysicsBody(entity) || !this._canMoveEntity(entity)) return false;

            let lease = this.presentationLeases.get(String(agentId));
            if (!lease) {
                lease = {
                    entity,
                    base: entityTransform(getEntityPersistenceTransform(entity)),
                    last: vectorRecord(entity.position),
                    reconcilePersistenceTransform() {
                        if (positionsMatch(entity.position, lease.last)) return false;
                        lease.base = entityTransform(entity);
                        lease.last = vectorRecord(entity.position);
                        setEntityPersistenceTransform(entity, lease, lease.base);
                        return true;
                    }
                };
                this.presentationLeases.set(String(agentId), lease);
                setEntityPersistenceTransform(entity, lease, lease.base);
            } else if (!positionsMatch(entity.position, lease.last)) {
                lease.reconcilePersistenceTransform();
            }
            const next = {
                x: finite(entity.position?.x) + displacement.x,
                y: finite(entity.position?.y) + displacement.y,
                z: finite(entity.position?.z) + displacement.z
            };
            applyEntityPosition(entity, next);
            lease.last = { ...next };
            return { position: next, velocity: clonePlain(movement.desiredVelocity, null) };
        },

        _releasePresentation(agentId) {
            const lease = this.presentationLeases.get(String(agentId));
            if (!lease) return false;
            if (positionsMatch(lease.entity?.position, lease.last)) {
                applyEntityPosition(lease.entity, lease.base.position);
            }
            clearEntityPersistenceTransform(lease.entity, lease);
            this.presentationLeases.delete(String(agentId));
            return true;
        },

        _perceptionCandidates(_sensor, context = {}) {
            const entities = this.grid?.modules?.get?.('core.entities')?.api;
            const spaces = this.grid?.modules?.get?.('core.spaces')?.api;
            const activeIds = spaces?.getActiveEntityIds?.();
            const activeLayer = spaces?.getActiveLayer?.();
            if (!entities?.getAll || !(activeIds instanceof Set) || activeLayer == null) return [];
            const permissions = this.grid?.modules?.get?.('core.permissions')?.api;
            const physics = this.grid?.modules?.get?.('core.physics')?.api;
            const result = [];
            for (const entity of entities.getAll()) {
                if (!entity?.id || entity.id === context.objectId || !activeIds.has(entity.id)) continue;
                if (permissions?.can?.('entity:view', {
                    layerId: Number(activeLayer),
                    targetOwnerId: entity.data?.owner || null,
                    targetAccess: entity.data?.mutationAccess ?? null
                }) !== true) continue;
                const tags = Array.isArray(entity.data?.tags)
                    ? entity.data.tags.map(String).slice(0, 32) : [];
                result.push({
                    id: entity.id,
                    proxyId: physics?.getObjectProxyIds?.(entity.id)?.[0] || null,
                    position: vectorRecord(entity.position),
                    radius: Math.max(
                        Math.abs(finite(entity.scale?.x, 1)),
                        Math.abs(finite(entity.scale?.y, 1)),
                        Math.abs(finite(entity.scale?.z, 1))
                    ) * 0.5,
                    tags,
                    metadata: {
                        type: entity.type || null,
                        name: entity.data?.name || null,
                        ownerId: entity.data?.owner || null
                    }
                });
            }
            return result.sort((left, right) => compareIds(left.id, right.id));
        },

        _replaceDebugOverlay(ownerToken, meshId, options = {}) {
            const id = String(meshId);
            const mesh = this.navigation?.meshes?.get?.(id);
            if (!mesh || mesh.ownerToken !== ownerToken) return false;
            const existing = this.debugOverlays.get(id);
            if (existing && existing.ownerToken !== ownerToken) return false;
            disposeDebugRecord(existing);
            this.debugOverlays.delete(id);
            const data = this.navigation?.getData?.(id);
            if (!data) return false;
            const lines = createDebugLines(data, options.color);
            lines.visible = options.visible === true;
            this.grid?.modules?.get?.('core.scene')?.scene?.add?.(lines);
            this.debugOverlays.set(id, {
                ownerToken, lines,
                options: { visible: lines.visible, color: options.color || '#38bdf8' }
            });
            return true;
        },

        _removeDebugOverlay(ownerToken, meshId) {
            const id = String(meshId);
            const record = this.debugOverlays.get(id);
            if (!record || record.ownerToken !== ownerToken) return false;
            disposeDebugRecord(record);
            this.debugOverlays.delete(id);
            return true;
        },

        _destroyServices() {
            if (this.destroyed) return false;
            this.destroyed = true;
            this._disposeComponentIntegration();
            for (const id of [...this.presentationLeases.keys()]) this._releasePresentation(id);
            for (const record of this.debugOverlays.values()) disposeDebugRecord(record);
            this.debugOverlays.clear();
            this.agents?.destroy?.();
            this.perception?.destroy?.();
            this.navigation?.destroy?.();
            this.agentBindings.clear();
            this.authorityProviders.clear();
            this.registryToken = null;
            return true;
        },

        onUpdate(deltaTime) {
            if (!this.destroyed && this.enabled) this.lastStep = this.agents.step(deltaTime);
        },

        onDisable() {
            this.enabled = false;
        },

        onEnable() {
            this.enabled = true;
        },

        onUnload() {
            this._destroyServices();
        },

        api: {
            isEnabled() {
                return !this.destroyed && this.enabled;
            },

            getRegistryToken() {
                return this.registryToken;
            },

            resolveBuildSources(sourceReferences, options = {}) {
                const physics = this.grid?.modules?.get?.('core.physics')?.api;
                if (!physics?.getNavigationBuildSources) {
                    throw new Error('core.physics navigation source bridge is unavailable');
                }
                return physics.getNavigationBuildSources(sourceReferences, options);
            },

            async buildMesh(ownerToken, meshId, input, options = {}) {
                const data = await this.navigation.build(ownerToken, meshId, input, options);
                const debug = this.debugOverlays.get(String(meshId));
                if (debug?.ownerToken === ownerToken) {
                    this._replaceDebugOverlay(ownerToken, meshId, debug.options);
                }
                return data;
            },

            removeMesh(ownerToken, meshId) {
                const removed = this.navigation.remove(ownerToken, meshId);
                if (removed) this._removeDebugOverlay(ownerToken, meshId);
                return removed;
            },

            setMeshDebug(ownerToken, meshId, options = {}) {
                return this._replaceDebugOverlay(ownerToken, meshId, options);
            },

            getMeshStatus(meshId) {
                return this.navigation.getMeshStatus(meshId);
            },

            findPath(meshId, start, end, options = {}) {
                return this.navigation.findPath(meshId, start, end, options);
            },

            nearestPoint(meshId, point, options = {}) {
                return this.navigation.nearestPoint(meshId, point, options);
            },

            isPathCurrent(meshId, path) {
                return this.navigation.isPathCurrent(meshId, path);
            },

            upsertObstacle(ownerToken, descriptor, options = {}) {
                return this.navigation.upsertObstacle(ownerToken, descriptor, options);
            },

            removeObstacle(ownerToken, obstacleId) {
                return this.navigation.removeObstacle(ownerToken, obstacleId);
            },

            upsertAgent(ownerToken, descriptor, options = {}) {
                const state = this.agents.upsert(ownerToken, descriptor, options);
                this.agentBindings.set(String(descriptor.id), {
                    ownerToken,
                    objectId: objectReferenceId(descriptor.metadata?.objectId),
                    componentId: descriptor.metadata?.componentId || null
                });
                return state;
            },

            removeAgent(ownerToken, agentId) {
                const removed = this.agents.remove(ownerToken, agentId);
                if (removed) {
                    this.agentBindings.delete(String(agentId));
                    this._releasePresentation(agentId);
                }
                return removed;
            },

            setAgentDestination(ownerToken, agentId, destination) {
                if (!this.enabled) return false;
                return this.agents.setDestination(ownerToken, agentId, destination);
            },

            getAgentState(agentId) {
                return this.agents.getState(agentId);
            },

            getAgentPresentationState(agentId, alpha = 1) {
                return this.agents.getPresentationState(agentId, alpha);
            },

            applyAuthoritativeAgentSnapshot(
                authorityProviderOwner, agentId, snapshot, receivedAt = undefined
            ) {
                if (!this.enabled) return false;
                const active = this._activeAuthorityProviderEntry();
                if (!active || active[0] !== authorityProviderOwner
                    || active[1] !== this.authorityProviders.get(authorityProviderOwner)) {
                    return false;
                }
                const agent = this.agents.getState(agentId);
                const expectedEpoch = agent
                    ? this._authorityEpoch(agentId, agent.authority) : null;
                const snapshotEpoch = Number(snapshot?.authorityEpoch ?? snapshot?.epoch);
                if (expectedEpoch === null || !Number.isSafeInteger(snapshotEpoch)
                    || snapshotEpoch !== expectedEpoch) return false;
                this.agents.syncAuthorityEpoch(agentId, expectedEpoch);
                return this.agents.applyAuthoritativeSnapshot(agentId, snapshot, receivedAt);
            },

            upsertSensor(ownerToken, descriptor, options = {}) {
                return this.perception.upsertSensor(ownerToken, descriptor, options);
            },

            removeSensor(ownerToken, sensorId) {
                return this.perception.removeSensor(ownerToken, sensorId);
            },

            sense(sensorId, request = {}) {
                if (!this.enabled) {
                    return { status: 'disabled', sensorId: String(sensorId), results: [] };
                }
                const objectId = request.context?.objectId || null;
                const physics = this.grid?.modules?.get?.('core.physics')?.api;
                const excludeProxyIds = objectId
                    ? physics?.getObjectProxyIds?.(objectId) || [] : [];
                return this.perception.sense(sensorId, {
                    ...request,
                    excludeProxyIds: [
                        ...(Array.isArray(request.excludeProxyIds) ? request.excludeProxyIds : []),
                        ...excludeProxyIds
                    ]
                });
            },

            pushPerceptionInput(sensorId, input, options = {}) {
                if (!this.enabled) return false;
                return this.perception.pushInput(sensorId, input, options);
            },

            canRunBehavior(authority, operation = 'behavior-tick', details = {}) {
                if (!this.enabled) return false;
                return this._allowsAuthority(operation, { ...details, authority });
            },

            executeBehaviorQuery(request = {}) {
                if (!this.enabled) return { handled: true, value: null };
                const name = String(request.name || '');
                const entity = this._entity(request.objectId);
                if (name === 'perception') {
                    if (!request.sensorId || !entity) return { handled: true, value: null };
                    return {
                        handled: true,
                        value: this.api.sense(request.sensorId, {
                            origin: vectorRecord(entity.position),
                            forward: request.options?.forward || { x: 0, y: 0, z: -1 },
                            context: { objectId: entity.id, componentId: request.componentId }
                        })
                    };
                }
                if (name === 'navigation-state' || name === 'navigation-agent') {
                    const explicitId = request.options?.agentId;
                    const component = (entity?.data?.components || []).find((entry) =>
                        entry?.type === 'navigation-agent' && entry.enabled !== false);
                    const agentId = explicitId || (component?.id ? `navagent:${component.id}` : null);
                    return { handled: true, value: agentId ? this.agents.getState(agentId) : null };
                }
                if (name === 'find-path') {
                    const options = request.options || {};
                    if (!options.meshId || !options.start || !options.end) {
                        return { handled: true, value: null };
                    }
                    return {
                        handled: true,
                        value: this.navigation.findPath(
                            options.meshId, options.start, options.end, options.query || {})
                    };
                }
                return { handled: false, value: null };
            },

            registerAuthorityProvider(ownerToken, provider) {
                if (ownerToken === null || ownerToken === undefined
                    || !provider || typeof provider !== 'object') {
                    throw new Error('Navigation authority providers require an owner and provider');
                }
                // Re-registering an owner is a fresh provider generation and
                // intentionally moves it to the active end of the ordered map.
                this.authorityProviders.delete(ownerToken);
                this.authorityProviders.set(ownerToken, provider);
                let active = true;
                return () => {
                    if (!active || this.authorityProviders.get(ownerToken) !== provider) return false;
                    active = false;
                    return this.authorityProviders.delete(ownerToken);
                };
            },

            getDiagnostics() {
                return clonePlain({
                    version: 1,
                    enabled: this.enabled,
                    lastStep: this.lastStep,
                    navigation: this.navigation.getStats(),
                    agents: this.agents.getStats(),
                    perception: this.perception.getStats(),
                    debugOverlays: this.debugOverlays.size,
                    authorityProvider: this.authorityProviders.size > 0,
                    recent: this.diagnostics
                }, {});
            }
        }
    };
}

export default createCoreNavigationModule();
