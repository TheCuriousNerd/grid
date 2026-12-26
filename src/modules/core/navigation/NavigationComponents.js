// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import {
    BehaviorTreeRuntime,
    validateBehaviorAsset
} from './BehaviorTreeRuntime.js';

const MAX_DIMENSION = 100000;

function finite(value, fallback = 0, minimum = -Infinity, maximum = Infinity) {
    const numeric = Number(value);
    return Number.isFinite(numeric)
        ? Math.min(maximum, Math.max(minimum, numeric))
        : fallback;
}

function integer(value, fallback = 0, minimum = -Infinity, maximum = Infinity) {
    return Math.trunc(finite(value, fallback, minimum, maximum));
}

function clonePlain(value, fallback = null) {
    try {
        if (typeof structuredClone === 'function') return structuredClone(value);
        return JSON.parse(JSON.stringify(value));
    } catch {
        return fallback;
    }
}

function navigationApi(context) {
    return context.grid.modules.get('core.navigation')?.api || null;
}

function apiToken(api) {
    return api?.getRegistryToken?.() || api || null;
}

function componentId(context) {
    return String(context.getComponent()?.id || context.component?.id || 'unknown');
}

function meshIdForComponent(id) {
    return `navmesh:${String(id)}`;
}

function referencedComponentId(reference) {
    return typeof reference === 'string'
        ? reference
        : String(reference?.componentId || '').trim() || null;
}

function referencedObjectId(reference) {
    return typeof reference === 'string'
        ? reference
        : String(reference?.objectId || '').trim() || null;
}

function referencedMeshId(reference) {
    const id = referencedComponentId(reference);
    return id ? meshIdForComponent(id) : null;
}

function objectPosition(object) {
    return {
        x: finite(object?.position?.x),
        y: finite(object?.position?.y),
        z: finite(object?.position?.z)
    };
}

function objectScale(object) {
    return {
        x: Math.abs(finite(object?.scale?.x, 1)) || 1,
        y: Math.abs(finite(object?.scale?.y, 1)) || 1,
        z: Math.abs(finite(object?.scale?.z, 1)) || 1
    };
}

function objectForward(object) {
    const forward = new THREE.Vector3(0, 0, -1);
    if (object?.mesh?.getWorldDirection) {
        object.mesh.updateMatrixWorld?.(true);
        object.mesh.getWorldDirection(forward);
    } else if (object?.rotation) {
        forward.applyEuler(object.rotation);
    }
    return { x: forward.x, y: forward.y, z: forward.z };
}

function authorityRecord(properties, id) {
    return {
        mode: ['local', 'owner', 'server'].includes(properties?.authorityMode)
            ? properties.authorityMode : 'local',
        simulationId: String(properties?.simulationId || id).slice(0, 512),
        revision: integer(properties?.authorityRevision, 0, 0, Number.MAX_SAFE_INTEGER)
    };
}

function navigationIsEnabled(api) {
    return api?.isEnabled?.() !== false;
}

function componentError(path, message) {
    return { path, message };
}

export class NavigationMeshComponentRuntime {
    constructor(context) {
        this.context = context;
        this.ownerToken = Symbol(`navigation-mesh:${componentId(context)}`);
        this.meshId = meshIdForComponent(componentId(context));
        this.generation = 0;
        this.registeredApi = null;
        this.registeredToken = null;
        this.pending = null;
        this.destroyed = false;
        this.scheduleTasks = [{
            id: 'navigation-mesh-lifecycle',
            phase: 'update',
            method: 'updateFrame',
            continuous: true,
            dirty: true,
            allowOverlap: false,
            updateRateHz: 1,
            budgets: { cpuMs: 2 }
        }];
    }

    start() {
        return this._rebuild();
    }

    update() {
        return this._rebuild();
    }

    updateFrame() {
        const api = navigationApi(this.context);
        if (!navigationIsEnabled(api)) return false;
        if (api && (api !== this.registeredApi || apiToken(api) !== this.registeredToken)
            && !this.pending) {
            this._rebuild().catch(() => {});
        }
    }

    async _rebuild() {
        if (this.destroyed) return false;
        const generation = ++this.generation;
        const api = navigationApi(this.context);
        if (!navigationIsEnabled(api)) {
            this.context.setStatus('sleeping', 'Navigation is disabled');
            return false;
        }
        if (!api?.resolveBuildSources || !api?.buildMesh) {
            this.context.setStatus('loading', 'Waiting for core.navigation');
            return false;
        }
        this.context.setStatus('loading', 'Building navigation data');
        const component = this.context.getComponent();
        const properties = component?.properties || {};
        const work = (async () => {
            const sources = await api.resolveBuildSources(
                clonePlain(properties.sourceObjects, []),
                {
                    target: clonePlain(this.context.target, null),
                    componentId: component?.id,
                    signal: this.context.signal
                }
            );
            if (this.destroyed || generation !== this.generation) return false;
            const result = await api.buildMesh(this.ownerToken, this.meshId, {
                sources: clonePlain(sources, []),
                links: clonePlain(properties.links, []),
                profile: clonePlain(properties.profile, {}),
                bounds: clonePlain(properties.bounds, null)
            }, {
                signal: this.context.signal,
                metadata: {
                    target: clonePlain(this.context.target, null),
                    componentId: component?.id
                }
            });
            if (this.destroyed || generation !== this.generation) return false;
            this.registeredApi = api;
            this.registeredToken = apiToken(api);
            api.setMeshDebug?.(this.ownerToken, this.meshId, {
                visible: properties.showDebug === true || this.context.isEditorFocused?.() === true,
                color: properties.debugColor || '#38bdf8'
            });
            this.context.setStatus('ready',
                `${integer(result?.diagnostics?.cellCount ?? result?.cells?.length, 0)} walkable cells`);
            return true;
        })();
        this.pending = work;
        try {
            return await work;
        } catch (error) {
            if (this.destroyed || generation !== this.generation
                || error?.code === 'NAVIGATION_BUILD_CANCELLED' || error?.name === 'AbortError') {
                return false;
            }
            this.context.setStatus('error', error?.message || String(error));
            return false;
        } finally {
            if (this.pending === work) this.pending = null;
        }
    }

    setEditorFocused() {
        const properties = this.context.getComponent()?.properties || {};
        navigationApi(this.context)?.setMeshDebug?.(this.ownerToken, this.meshId, {
            visible: properties.showDebug === true || this.context.isEditorFocused?.() === true,
            color: properties.debugColor || '#38bdf8'
        });
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        this.generation++;
        this.registeredApi?.removeMesh?.(this.ownerToken, this.meshId);
        const live = navigationApi(this.context);
        if (live !== this.registeredApi) live?.removeMesh?.(this.ownerToken, this.meshId);
        this.registeredApi = null;
        this.registeredToken = null;
    }
}

export class NavigationObstacleComponentRuntime {
    constructor(context) {
        this.context = context;
        this.ownerToken = Symbol(`navigation-obstacle:${componentId(context)}`);
        this.obstacleId = `navobstacle:${componentId(context)}`;
        this.registeredApi = null;
        this.registeredToken = null;
        this.lastSnapshot = null;
        this.destroyed = false;
        this.scheduleTasks = [{
            id: 'navigation-obstacle-sync', phase: 'update', method: 'updateFrame',
            continuous: true, dirty: true, allowOverlap: false, updateRateHz: 10,
            budgets: { cpuMs: 1 }
        }];
    }

    start() {
        if (!this.context.object) throw new Error('Navigation Obstacle requires an object host');
        return this._sync(true);
    }

    update() {
        this.lastSnapshot = null;
        return this._sync(true);
    }

    updateFrame() {
        return this._sync(false);
    }

    _descriptor() {
        const properties = this.context.getComponent()?.properties || {};
        const scale = objectScale(this.context.object);
        const position = objectPosition(this.context.object);
        position.x += finite(properties.offsetX) * scale.x;
        position.y += finite(properties.offsetY) * scale.y;
        position.z += finite(properties.offsetZ) * scale.z;
        return {
            id: this.obstacleId,
            meshId: referencedMeshId(properties.navigationMesh),
            enabled: properties.enabled !== false,
            shape: properties.shape === 'sphere' ? {
                type: 'sphere',
                radius: finite(properties.radius, 0.5, 0.01, MAX_DIMENSION)
                    * Math.max(scale.x, scale.y, scale.z)
            } : {
                type: 'box',
                halfExtents: {
                    x: finite(properties.sizeX, 1, 0.01, MAX_DIMENSION) * scale.x / 2,
                    y: finite(properties.sizeY, 1, 0.01, MAX_DIMENSION) * scale.y / 2,
                    z: finite(properties.sizeZ, 1, 0.01, MAX_DIMENSION) * scale.z / 2
                }
            },
            position,
            padding: finite(properties.padding, 0, 0, MAX_DIMENSION),
            metadata: { objectId: this.context.object?.id, componentId: componentId(this.context) }
        };
    }

    _sync(force) {
        if (this.destroyed) return false;
        const api = navigationApi(this.context);
        if (!navigationIsEnabled(api)) {
            this.context.setStatus('sleeping', 'Navigation is disabled');
            return false;
        }
        const descriptor = this._descriptor();
        if (!api?.upsertObstacle || !descriptor.meshId) {
            this.context.setStatus('loading', descriptor.meshId
                ? 'Waiting for core.navigation' : 'Choose a Navigation Mesh');
            return false;
        }
        // Mesh construction is asynchronous at startup. Keep this runtime
        // alive so its scheduled sync can register once the mesh is installed;
        // throwing here would prevent that retry task from being registered.
        if (typeof api.getMeshStatus === 'function' && !api.getMeshStatus(descriptor.meshId)) {
            this.lastSnapshot = null;
            this.context.setStatus('loading', 'Waiting for Navigation Mesh');
            return false;
        }
        const token = apiToken(api);
        const snapshot = JSON.stringify(descriptor);
        if (!force && snapshot === this.lastSnapshot
            && api === this.registeredApi && token === this.registeredToken) return true;
        api.upsertObstacle(this.ownerToken, descriptor);
        this.registeredApi = api;
        this.registeredToken = token;
        this.lastSnapshot = snapshot;
        this.context.setStatus('ready', 'Navigation paths avoid this object');
        return true;
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        this.registeredApi?.removeObstacle?.(this.ownerToken, this.obstacleId);
        const live = navigationApi(this.context);
        if (live !== this.registeredApi) live?.removeObstacle?.(this.ownerToken, this.obstacleId);
        this.registeredApi = null;
    }
}

export class NavigationAgentComponentRuntime {
    constructor(context) {
        this.context = context;
        this.ownerToken = Symbol(`navigation-agent:${componentId(context)}`);
        this.agentId = `navagent:${componentId(context)}`;
        this.registeredApi = null;
        this.registeredToken = null;
        this.lastSnapshot = null;
        this.destroyed = false;
        this._configureSchedule();
    }

    _configureSchedule() {
        const properties = this.context.getComponent()?.properties || {};
        this.scheduleTasks = [{
            id: 'navigation-agent-sync', phase: 'update', method: 'updateFrame',
            continuous: true, dirty: true, allowOverlap: false,
            updateRateHz: finite(properties.updateRateHz, 10, 1, 60),
            budgets: { cpuMs: 1 }
        }];
    }

    start() {
        if (!this.context.object) throw new Error('Navigation Agent requires an object host');
        return this._sync(true);
    }

    update() {
        this._configureSchedule();
        this.lastSnapshot = null;
        return this._sync(true);
    }

    _destination(properties) {
        if (properties.destinationMode === 'none') return null;
        if (properties.destinationMode === 'player') {
            return clonePlain(this.context.grid.modules.get('core.scene')?.api?.getPlayerPose?.()?.position, null);
        }
        if (properties.destinationMode === 'object') {
            const id = referencedObjectId(properties.targetObject);
            const object = id ? this.context.grid.modules.get('core.entities')?.api?.get?.(id) : null;
            return object ? objectPosition(object) : null;
        }
        return {
            x: finite(properties.destinationX),
            y: finite(properties.destinationY),
            z: finite(properties.destinationZ)
        };
    }

    _descriptor() {
        const properties = this.context.getComponent()?.properties || {};
        return {
            id: this.agentId,
            meshId: referencedMeshId(properties.navigationMesh),
            enabled: properties.enabled !== false,
            position: objectPosition(this.context.object),
            destination: this._destination(properties),
            speed: finite(properties.speed, 2, 0, MAX_DIMENSION),
            acceleration: finite(properties.acceleration, 12, 0, MAX_DIMENSION),
            radius: finite(properties.radius, 0.35, 0, MAX_DIMENSION),
            stoppingDistance: finite(properties.stoppingDistance, 0.2, 0, MAX_DIMENSION),
            waypointDistance: finite(properties.waypointDistance, 0.2, 0.001, MAX_DIMENSION),
            repathDistance: finite(properties.repathDistance, 0.5, 0.001, MAX_DIMENSION),
            repathInterval: finite(properties.repathInterval, 1, 0.05, 3600),
            avoidanceRange: properties.avoidanceQuality === 'off' ? 0
                : properties.avoidanceQuality === 'high' ? 4 : 2,
            avoidanceWeight: properties.avoidanceQuality === 'off' ? 0
                : properties.avoidanceQuality === 'high' ? 1 : 0.65,
            stuckSeconds: finite(properties.stuckSeconds, 1.5, 0.05, 60),
            stuckDistancePerSecond: finite(properties.stuckDistancePerSecond, 0.025, 0, 1000),
            updateRateHz: finite(properties.updateRateHz, 10, 0.1, 60),
            sleepWhenIdle: properties.sleepWhenIdle !== false,
            areaCosts: clonePlain(properties.areaCosts, {}),
            authority: authorityRecord(properties, this.agentId),
            metadata: {
                objectId: this.context.object?.id,
                componentId: componentId(this.context),
                targetKind: this.context.target?.kind,
                targetId: this.context.target?.id
            }
        };
    }

    _sync(force) {
        if (this.destroyed) return false;
        const api = navigationApi(this.context);
        if (!navigationIsEnabled(api)) {
            this.context.setStatus('sleeping', 'Navigation is disabled');
            return false;
        }
        const descriptor = this._descriptor();
        if (!api?.upsertAgent || !descriptor.meshId) {
            this.context.setStatus('loading', descriptor.meshId
                ? 'Waiting for core.navigation' : 'Choose a Navigation Mesh');
            return false;
        }
        const token = apiToken(api);
        const snapshot = JSON.stringify(descriptor);
        if (!force && snapshot === this.lastSnapshot
            && api === this.registeredApi && token === this.registeredToken) return true;
        const state = api.upsertAgent(this.ownerToken, descriptor);
        this.registeredApi = api;
        this.registeredToken = token;
        this.lastSnapshot = snapshot;
        this.context.setStatus('ready', state?.status || 'Navigation agent registered');
        return true;
    }

    updateFrame() {
        return this._sync(false);
    }

    setDestination(args = {}) {
        const destination = args.position || args;
        return navigationApi(this.context)?.setAgentDestination?.(
            this.ownerToken, this.agentId, destination) || false;
    }

    clearDestination() {
        return navigationApi(this.context)?.setAgentDestination?.(
            this.ownerToken, this.agentId, null) || false;
    }

    getState() {
        return navigationApi(this.context)?.getAgentState?.(this.agentId) || null;
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        this.registeredApi?.removeAgent?.(this.ownerToken, this.agentId);
        const live = navigationApi(this.context);
        if (live !== this.registeredApi) live?.removeAgent?.(this.ownerToken, this.agentId);
        this.registeredApi = null;
    }
}

export class PerceptionComponentRuntime {
    constructor(context) {
        this.context = context;
        this.ownerToken = Symbol(`perception:${componentId(context)}`);
        this.sensorId = `perception:${componentId(context)}`;
        this.registeredApi = null;
        this.registeredToken = null;
        this.latest = null;
        this.destroyed = false;
        this._configureSchedule();
    }

    _configureSchedule() {
        const properties = this.context.getComponent()?.properties || {};
        this.scheduleTasks = [{
            id: 'perception-sense', phase: 'update', method: 'updateFrame',
            continuous: true, dirty: true, allowOverlap: false,
            updateRateHz: finite(properties.updateRateHz, 5, 1, 30),
            budgets: { cpuMs: 2 }
        }];
    }

    start() {
        if (!this.context.object) throw new Error('AI Perception requires an object host');
        return this._register(true);
    }

    update() {
        this._configureSchedule();
        return this._register(true);
    }

    _descriptor() {
        const properties = this.context.getComponent()?.properties || {};
        return {
            id: this.sensorId,
            enabled: properties.enabled !== false,
            range: finite(properties.range, 15, 0, MAX_DIMENSION),
            minDistance: finite(properties.minDistance, 0, 0, MAX_DIMENSION),
            fieldOfViewDegrees: finite(properties.fieldOfViewDegrees, 120, 0, 360),
            requireLineOfSight: properties.requireLineOfSight !== false,
            maxCandidates: integer(properties.maxCandidates, 256, 1, 1024),
            maxResults: integer(properties.maxResults, 32, 0, 128),
            maxRaycasts: integer(properties.maxRaycasts, 16, 0, 64),
            tags: Array.isArray(properties.tags) ? properties.tags.slice(0, 32) : [],
            authority: authorityRecord(properties, this.sensorId),
            metadata: { objectId: this.context.object?.id, componentId: componentId(this.context) }
        };
    }

    _register(force) {
        if (this.destroyed) return false;
        const api = navigationApi(this.context);
        if (!navigationIsEnabled(api)) {
            this.context.setStatus('sleeping', 'Navigation is disabled');
            return false;
        }
        if (!api?.upsertSensor) {
            this.context.setStatus('loading', 'Waiting for core.navigation');
            return false;
        }
        const token = apiToken(api);
        if (!force && api === this.registeredApi && token === this.registeredToken) return true;
        api.upsertSensor(this.ownerToken, this._descriptor());
        this.registeredApi = api;
        this.registeredToken = token;
        return true;
    }

    updateFrame() {
        if (!this._register(false)) return false;
        this.latest = navigationApi(this.context)?.sense?.(this.sensorId, {
            origin: objectPosition(this.context.object),
            forward: objectForward(this.context.object),
            context: { objectId: this.context.object?.id, componentId: componentId(this.context) }
        }) || null;
        const count = this.latest?.results?.length || 0;
        this.context.setStatus('ready', `${count} perceived target${count === 1 ? '' : 's'}`);
        return true;
    }

    handleEvent(eventName, event) {
        const api = navigationApi(this.context);
        if (!navigationIsEnabled(api)) return false;
        return api?.pushPerceptionInput?.(
            this.sensorId,
            { name: eventName, event: clonePlain(event, {}) }
        ) || false;
    }

    senseNow() {
        this.updateFrame();
        return clonePlain(this.latest, null);
    }

    getLatest() {
        return clonePlain(this.latest, null);
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        this.registeredApi?.removeSensor?.(this.ownerToken, this.sensorId);
        const live = navigationApi(this.context);
        if (live !== this.registeredApi) live?.removeSensor?.(this.ownerToken, this.sensorId);
        this.registeredApi = null;
    }
}

export class BehaviorTreeComponentRuntime {
    constructor(context) {
        this.context = context;
        this.ownerToken = Symbol(`behavior-tree:${componentId(context)}`);
        this.runtime = null;
        this.destroyed = false;
        this._configureSchedule();
    }

    _configureSchedule() {
        const properties = this.context.getComponent()?.properties || {};
        this.scheduleTasks = [{
            id: 'behavior-tree-tick', phase: 'update', method: 'updateFrame',
            continuous: true, dirty: true, allowOverlap: false,
            updateRateHz: finite(properties.updateRateHz, 5, 1, 30),
            budgets: { cpuMs: finite(properties.cpuBudgetMs, 2, 0.25, 20) }
        }];
    }

    start() {
        return this._createRuntime();
    }

    update() {
        this._configureSchedule();
        this.runtime?.destroy();
        this.runtime = null;
        return this._createRuntime();
    }

    _createRuntime() {
        const properties = this.context.getComponent()?.properties || {};
        const validation = validateBehaviorAsset(properties.asset);
        if (!validation.valid) throw new Error(validation.errors.join('; '));
        this.runtime = new BehaviorTreeRuntime(validation.asset, {
            ownerToken: this.ownerToken,
            instanceId: `behavior-tree:${componentId(this.context)}`,
            blackboard: properties.blackboard && Object.keys(properties.blackboard).length
                ? properties.blackboard : undefined,
            signal: this.context.signal,
            authority: (operation, details) => {
                const api = navigationApi(this.context);
                return api?.canRunBehavior?.(
                    authorityRecord(properties, `behavior-tree:${componentId(this.context)}`),
                    operation,
                    clonePlain(details, {})
                ) !== false;
            },
            capabilities: {
                query: async (name, options) => {
                    const api = navigationApi(this.context);
                    const response = await api?.executeBehaviorQuery?.({
                        componentId: componentId(this.context),
                        objectId: this.context.object?.id || null,
                        sensorId: referencedComponentId(properties.perceptionSensor)
                            ? `perception:${referencedComponentId(properties.perceptionSensor)}` : null,
                        name,
                        options: clonePlain(options, {})
                    });
                    if (response?.handled === true) return clonePlain(response.value, null);
                    return this.context.executeCreatorQuery(name, options);
                },
                applyCommands: (commands, metadata) =>
                    this.context.executeCreatorCommands(commands, metadata)
            },
            onDiagnostic: (diagnostic) => {
                this.context.reportUsage?.({ behaviorDiagnostic: diagnostic.type });
            }
        });
        this.context.setStatus('ready', `AI asset ${validation.hash.slice(0, 12)}`);
        return true;
    }

    async updateFrame(deltaTime) {
        if (!this.runtime || this.destroyed
            || !navigationIsEnabled(navigationApi(this.context))) return false;
        const result = await this.runtime.tick(deltaTime, {
            target: clonePlain(this.context.target, null)
        });
        this.context.reportUsage?.({
            aiSteps: result.usage?.steps || 0,
            aiQueries: result.usage?.queries || 0,
            aiCommands: result.usage?.commands || 0
        });
        if (result.status === 'error' || result.status === 'budget-exhausted') {
            this.context.setStatus('error', result.error || result.status);
            return false;
        }
        this.context.setStatus('ready', result.state
            ? `${result.status}: ${result.state}` : result.status);
        return true;
    }

    handleEvent(eventName, event) {
        if (!navigationIsEnabled(navigationApi(this.context))) return false;
        return this.runtime?.pushEvent(eventName, clonePlain(event, {})) || false;
    }

    pushEvent(args = {}) {
        return this.runtime?.pushEvent(args.name, args.payload) || false;
    }

    setBlackboard(args = {}) {
        if (!this.runtime || !args.key) return false;
        this.runtime.blackboard.set(args.key, args.value);
        return true;
    }

    inspect() {
        return this.runtime?.getInspectorSnapshot() || null;
    }

    reset() {
        this.runtime?.destroy();
        this.runtime = null;
        return this._createRuntime();
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        this.runtime?.destroy();
        this.runtime = null;
    }
}

export function createNavigationMeshComponentDefinition() {
    return {
        type: 'navigation-mesh',
        version: 1,
        displayName: 'Navigation Mesh',
        description: 'Works out where objects can walk in this space.',
        keywords: ['walk', 'path', 'floor', 'npc'],
        category: 'Navigation',
        targets: ['space'],
        allowMultiple: true,
        defaultProperties: {
            sourceObjects: [],
            links: [],
            profile: {
                cellSize: 0.5, cellHeight: 0.2, agentRadius: 0.35,
                agentHeight: 1.7, maxSlope: 45, stepHeight: 0.4,
                allowDiagonal: true, maxCells: 65536
            },
            bounds: null,
            showDebug: false,
            debugColor: '#38bdf8'
        },
        propertySchema: {
            sourceObjects: {
                type: 'list', label: 'Collider / walkable inputs', maxItems: 2048,
                items: { type: 'objectRef', required: true }
            },
            links: { type: 'array', editor: 'navigation-links', label: 'Off-mesh links' },
            profile: {
                type: 'struct', label: 'Agent build profile', fields: {
                    cellSize: { type: 'number', label: 'Cell size', min: 0.05, max: 100 },
                    cellHeight: { type: 'number', label: 'Cell height', min: 0.01, max: 100 },
                    agentRadius: { type: 'number', label: 'Agent radius', min: 0, max: 1000 },
                    agentHeight: { type: 'number', label: 'Agent height', min: 0.05, max: 1000 },
                    maxSlope: { type: 'number', label: 'Maximum slope', min: 0, max: 89.9 },
                    stepHeight: { type: 'number', label: 'Step height', min: 0, max: 1000 },
                    allowDiagonal: { type: 'boolean', label: 'Diagonal paths' },
                    maxCells: { type: 'integer', label: 'Cell budget', min: 1, max: 65536 }
                }
            },
            bounds: { type: 'object', editor: 'hidden', label: 'Optional build bounds' },
            showDebug: { type: 'boolean', label: 'Show navigation overlay' },
            debugColor: { type: 'color', label: 'Overlay color' }
        },
        validate(component) {
            const errors = [];
            if (!Array.isArray(component.properties?.sourceObjects)
                || component.properties.sourceObjects.length > 2048) {
                errors.push(componentError('properties.sourceObjects',
                    'Navigation mesh requires at most 2048 explicit source objects'));
            }
            if (!Array.isArray(component.properties?.links)
                || component.properties.links.length > 1024) {
                errors.push(componentError('properties.links',
                    'Navigation mesh supports at most 1024 links'));
            }
            return errors;
        },
        createRuntime: (context) => new NavigationMeshComponentRuntime(context)
    };
}

export function createNavigationObstacleComponentDefinition() {
    return {
        type: 'navigation-obstacle', version: 1,
        displayName: 'Navigation Obstacle',
        description: 'Makes moving objects find a way around this one.',
        keywords: ['avoid', 'block', 'path'],
        essentials: ['navigationMesh', 'shape', 'sizeX', 'sizeY', 'sizeZ', 'radius'],
        category: 'Navigation', targets: ['object'], allowMultiple: true,
        defaultProperties: {
            navigationMesh: null, enabled: true, shape: 'box',
            sizeX: 1, sizeY: 1, sizeZ: 1, radius: 0.5,
            offsetX: 0, offsetY: 0, offsetZ: 0, padding: 0
        },
        propertySchema: {
            navigationMesh: { type: 'componentRef', componentTypes: ['navigation-mesh'], label: 'Navigation Mesh', required: false },
            enabled: { type: 'boolean', label: 'Enabled' },
            shape: { type: 'enum', label: 'Shape', options: [
                { value: 'box', label: 'Box' }, { value: 'sphere', label: 'Sphere' }
            ] },
            sizeX: { type: 'number', label: 'Width', min: 0.01, max: MAX_DIMENSION },
            sizeY: { type: 'number', label: 'Height', min: 0.01, max: MAX_DIMENSION },
            sizeZ: { type: 'number', label: 'Depth', min: 0.01, max: MAX_DIMENSION },
            radius: { type: 'number', label: 'Radius', min: 0.01, max: MAX_DIMENSION },
            offsetX: { type: 'number', label: 'Offset X', min: -MAX_DIMENSION, max: MAX_DIMENSION },
            offsetY: { type: 'number', label: 'Offset Y', min: -MAX_DIMENSION, max: MAX_DIMENSION },
            offsetZ: { type: 'number', label: 'Offset Z', min: -MAX_DIMENSION, max: MAX_DIMENSION },
            padding: { type: 'number', label: 'Extra clearance', min: 0, max: MAX_DIMENSION }
        },
        createRuntime: (context) => new NavigationObstacleComponentRuntime(context)
    };
}

export function createNavigationAgentComponentDefinition() {
    return {
        type: 'navigation-agent', version: 1,
        displayName: 'Navigation Agent',
        description: 'Walks the object along a path, around obstacles.',
        keywords: ['walk', 'path', 'npc', 'move', 'follow'],
        essentials: ['navigationMesh', 'destinationMode', 'targetObject', 'destinationX', 'destinationY',
            'destinationZ', 'speed', 'stoppingDistance'],
        category: 'Navigation', targets: ['object'], allowMultiple: false,
        defaultProperties: {
            navigationMesh: null, enabled: true, destinationMode: 'none', targetObject: null,
            destinationX: 0, destinationY: 0, destinationZ: 0,
            speed: 2, acceleration: 12, radius: 0.35, stoppingDistance: 0.2,
            waypointDistance: 0.2, repathDistance: 0.5, repathInterval: 1,
            avoidanceQuality: 'medium', stuckSeconds: 1.5,
            stuckDistancePerSecond: 0.025, updateRateHz: 10, sleepWhenIdle: true, areaCosts: {},
            authorityMode: 'local', simulationId: '', authorityRevision: 0
        },
        propertySchema: {
            navigationMesh: { type: 'componentRef', componentTypes: ['navigation-mesh'], label: 'Navigation Mesh', required: false },
            enabled: { type: 'boolean', label: 'Enabled' },
            destinationMode: { type: 'enum', label: 'Destination', options: [
                { value: 'none', label: 'None' }, { value: 'fixed', label: 'World point' },
                { value: 'object', label: 'Object' }, { value: 'player', label: 'Local player' }
            ] },
            targetObject: { type: 'objectRef', label: 'Target object', required: false },
            destinationX: { type: 'number', label: 'Destination X', min: -MAX_DIMENSION, max: MAX_DIMENSION },
            destinationY: { type: 'number', label: 'Destination Y', min: -MAX_DIMENSION, max: MAX_DIMENSION },
            destinationZ: { type: 'number', label: 'Destination Z', min: -MAX_DIMENSION, max: MAX_DIMENSION },
            speed: { type: 'number', label: 'Speed', min: 0, max: MAX_DIMENSION },
            acceleration: { type: 'number', label: 'Acceleration', min: 0, max: MAX_DIMENSION },
            radius: { type: 'number', label: 'Radius', min: 0, max: MAX_DIMENSION },
            stoppingDistance: { type: 'number', label: 'Stopping distance', min: 0, max: MAX_DIMENSION },
            waypointDistance: { type: 'number', label: 'Waypoint tolerance', min: 0.001, max: MAX_DIMENSION },
            repathDistance: { type: 'number', label: 'Repath distance', min: 0.001, max: MAX_DIMENSION },
            repathInterval: { type: 'number', label: 'Repath interval', min: 0.05, max: 3600 },
            avoidanceQuality: { type: 'enum', label: 'Avoidance', options: [
                { value: 'off', label: 'Off' }, { value: 'medium', label: 'Medium' },
                { value: 'high', label: 'High' }
            ] },
            stuckSeconds: { type: 'number', label: 'Stuck timeout', min: 0.05, max: 60 },
            stuckDistancePerSecond: { type: 'number', label: 'Stuck movement threshold', min: 0, max: 1000 },
            updateRateHz: { type: 'number', label: 'Target update rate', min: 1, max: 60 },
            sleepWhenIdle: { type: 'boolean', label: 'Sleep without a destination' },
            areaCosts: {
                type: 'map',
                label: 'Area costs',
                description: 'Path cost multiplier per named navigation area; higher values make the agent avoid that area.',
                defaultKey: 'area',
                maxProperties: 64,
                values: { type: 'number', label: 'Cost multiplier', min: 0.001, max: 100000, step: 0.1, default: 1 }
            },
            authorityMode: { type: 'enum', label: 'Simulation authority', options: [
                { value: 'local', label: 'Local only' }, { value: 'owner', label: 'Object owner' },
                { value: 'server', label: 'Server' }
            ] },
            simulationId: { type: 'string', label: 'Stable simulation ID' },
            authorityRevision: { type: 'integer', label: 'Authority revision', min: 0 }
        },
        actions: {
            'set-destination': (runtime, args) => runtime?.setDestination(args),
            'clear-destination': (runtime) => runtime?.clearDestination(),
            'get-state': (runtime) => runtime?.getState()
        },
        createRuntime: (context) => new NavigationAgentComponentRuntime(context)
    };
}

export function createPerceptionComponentDefinition() {
    return {
        type: 'ai-perception', version: 1,
        displayName: 'AI Perception',
        description: 'Lets this object see and hear nearby people and things.',
        keywords: ['see', 'hear', 'sense', 'detect', 'notice', 'vision'],
        essentials: ['range', 'fieldOfViewDegrees', 'requireLineOfSight', 'tags'],
        category: 'AI', targets: ['object'], allowMultiple: true,
        defaultProperties: {
            enabled: true, range: 15, minDistance: 0, fieldOfViewDegrees: 120,
            requireLineOfSight: true, maxCandidates: 256, maxResults: 32,
            maxRaycasts: 16, updateRateHz: 5, tags: [],
            authorityMode: 'local', simulationId: '', authorityRevision: 0
        },
        propertySchema: {
            enabled: { type: 'boolean', label: 'Enabled' },
            range: { type: 'number', label: 'Range', min: 0, max: MAX_DIMENSION },
            minDistance: { type: 'number', label: 'Minimum distance', min: 0, max: MAX_DIMENSION },
            fieldOfViewDegrees: { type: 'number', label: 'Field of view', min: 0, max: 360 },
            requireLineOfSight: { type: 'boolean', label: 'Require line of sight' },
            maxCandidates: { type: 'integer', label: 'Candidate budget', min: 1, max: 1024 },
            maxResults: { type: 'integer', label: 'Result budget', min: 0, max: 128 },
            maxRaycasts: { type: 'integer', label: 'Occlusion ray budget', min: 0, max: 64 },
            updateRateHz: { type: 'number', label: 'Sense rate', min: 1, max: 30 },
            tags: { type: 'list', label: 'Required tags', maxItems: 32, items: { type: 'string' } },
            authorityMode: { type: 'enum', label: 'Authority', options: [
                { value: 'local', label: 'Local only' }, { value: 'owner', label: 'Object owner' },
                { value: 'server', label: 'Server' }
            ] },
            simulationId: { type: 'string', label: 'Stable simulation ID' },
            authorityRevision: { type: 'integer', label: 'Authority revision', min: 0 }
        },
        actions: {
            sense: (runtime) => runtime?.senseNow(),
            inspect: (runtime) => runtime?.getLatest()
        },
        createRuntime: (context) => new PerceptionComponentRuntime(context)
    };
}

export function createBehaviorTreeComponentDefinition() {
    return {
        type: 'behavior-tree', version: 1,
        displayName: 'Behavior Tree / State Graph',
        description: 'Lets an AI plan decide what to do next.',
        keywords: ['ai', 'npc', 'brain', 'enemy', 'decide'],
        essentials: ['asset', 'blackboard', 'perceptionSensor'],
        category: 'AI', targets: ['object', 'space'], allowMultiple: true,
        defaultProperties: {
            asset: {
                version: 1, kind: 'behavior-tree', root: 'root',
                nodes: [{ id: 'root', type: 'succeed' }],
                blackboard: { initial: {} }
            },
            blackboard: {}, perceptionSensor: null, updateRateHz: 5, cpuBudgetMs: 2,
            authorityMode: 'local', simulationId: '', authorityRevision: 0
        },
        propertySchema: {
            asset: { type: 'json', label: 'Behavior tree / state graph asset', rows: 10 },
            blackboard: {
                type: 'map',
                label: 'Initial blackboard',
                description: 'Seed values the tree can read and write at runtime.',
                defaultKey: 'key',
                maxProperties: 64,
                values: {
                    type: 'union',
                    variantLabel: 'Value type',
                    variants: [
                        { tag: 'text', label: 'Text', schema: { type: 'string', default: '' } },
                        { tag: 'number', label: 'Number', schema: { type: 'number', step: 0.1, default: 0 } },
                        { tag: 'toggle', label: 'On / off', schema: { type: 'boolean', default: false } },
                        { tag: 'json', label: 'Structured (JSON)', schema: { type: 'json' } }
                    ]
                }
            },
            perceptionSensor: { type: 'componentRef', componentTypes: ['ai-perception'], label: 'Perception sensor', required: false },
            updateRateHz: { type: 'number', label: 'Tick rate', min: 1, max: 30 },
            cpuBudgetMs: { type: 'number', label: 'Scheduler CPU budget', min: 0.25, max: 20 },
            authorityMode: { type: 'enum', label: 'Simulation authority', options: [
                { value: 'local', label: 'Local only' }, { value: 'owner', label: 'Object owner' },
                { value: 'server', label: 'Server' }
            ] },
            simulationId: { type: 'string', label: 'Stable simulation ID' },
            authorityRevision: { type: 'integer', label: 'Authority revision', min: 0 }
        },
        validate(component) {
            const validation = validateBehaviorAsset(component.properties?.asset);
            return validation.errors.map((message) => componentError('properties.asset', message));
        },
        actions: {
            'push-event': (runtime, args) => runtime?.pushEvent(args),
            'set-blackboard': (runtime, args) => runtime?.setBlackboard(args),
            inspect: (runtime) => runtime?.inspect(),
            reset: (runtime) => runtime?.reset()
        },
        createRuntime: (context) => new BehaviorTreeComponentRuntime(context)
    };
}

export const NAVIGATION_COMPONENT_DEFINITION_FACTORIES = Object.freeze([
    createNavigationMeshComponentDefinition,
    createNavigationObstacleComponentDefinition,
    createNavigationAgentComponentDefinition,
    createPerceptionComponentDefinition,
    createBehaviorTreeComponentDefinition
]);

export const NAVIGATION_COMPONENT_DEFINITIONS = Object.freeze(
    NAVIGATION_COMPONENT_DEFINITION_FACTORIES.map((factory) => factory())
);
