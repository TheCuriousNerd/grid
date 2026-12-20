// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import {
    NAVIGATION_BUILD_LIMITS,
    NavigationBuildCancelledError,
    buildNavigationMesh,
    canonicalNavigationJSON,
    navigationSHA256,
    validateNavigationData
} from './NavigationMesh.js';

export const NAVIGATION_QUERY_LIMITS = Object.freeze({
    maxMeshes: 32,
    maxObstacles: 2048,
    maxObstaclesPerMesh: 512,
    maxCacheEntriesPerMesh: 128,
    maxPathNodes: 16384,
    defaultPathNodes: 4096,
    maxNearestCells: 65536
});

const EPSILON = 1e-7;

function finite(value, fallback = 0, minimum = -Infinity, maximum = Infinity) {
    const numeric = Number(value);
    return Number.isFinite(numeric)
        ? Math.min(maximum, Math.max(minimum, numeric))
        : fallback;
}

function integer(value, fallback = 0, minimum = -Infinity, maximum = Infinity) {
    return Math.trunc(finite(value, fallback, minimum, maximum));
}

function vector(value, fallback = { x: 0, y: 0, z: 0 }) {
    return {
        x: finite(value?.x ?? value?.[0], fallback.x),
        y: finite(value?.y ?? value?.[1], fallback.y),
        z: finite(value?.z ?? value?.[2], fallback.z)
    };
}

function clonePlain(value, fallback = null) {
    try {
        if (typeof structuredClone === 'function') return structuredClone(value);
        return JSON.parse(JSON.stringify(value));
    } catch {
        return fallback;
    }
}

function stableId(value, label) {
    const id = String(value || '').trim();
    if (!id || id.length > 512) throw new Error(`${label} requires a stable id`);
    return id;
}

function requireOwner(ownerToken, label) {
    if (ownerToken === null || ownerToken === undefined) {
        throw new Error(`${label} requires an owner token`);
    }
    return ownerToken;
}

function codeUnitCompare(left, right) {
    const a = String(left);
    const b = String(right);
    return a === b ? 0 : a < b ? -1 : 1;
}

function distanceSquared(left, right) {
    return (left.x - right.x) ** 2 + (left.y - right.y) ** 2 + (left.z - right.z) ** 2;
}

function distance(left, right) {
    return Math.sqrt(distanceSquared(left, right));
}

function normalizeObstacle(value = {}) {
    const input = value && typeof value === 'object' ? value : {};
    const shape = input.shape === 'sphere' || input.shape?.type === 'sphere'
        ? 'sphere' : 'box';
    const shapeInput = input.shape && typeof input.shape === 'object' ? input.shape : input;
    const half = vector(shapeInput.halfExtents || shapeInput.halfSize || {
        x: finite(shapeInput.width, 1) / 2,
        y: finite(shapeInput.height, 1) / 2,
        z: finite(shapeInput.depth, 1) / 2
    }, { x: 0.5, y: 0.5, z: 0.5 });
    return {
        id: stableId(input.id, 'Navigation obstacle'),
        meshId: stableId(input.meshId, 'Navigation obstacle mesh'),
        enabled: input.enabled !== false,
        shape,
        position: vector(input.position || input.center),
        radius: finite(shapeInput.radius, 0.5, 0.001, 100000),
        halfExtents: {
            x: Math.max(0.001, Math.abs(half.x)),
            y: Math.max(0.001, Math.abs(half.y)),
            z: Math.max(0.001, Math.abs(half.z))
        },
        padding: finite(input.padding, 0, 0, 10000),
        metadata: clonePlain(input.metadata, {}) || {}
    };
}

function obstacleBlocksCell(obstacle, cell, agentRadius = 0) {
    if (!obstacle.enabled) return false;
    const padding = obstacle.padding + Math.max(0, finite(agentRadius));
    const vertical = Math.abs(cell.position.y - obstacle.position.y);
    if (obstacle.shape === 'sphere') {
        const radius = obstacle.radius + padding;
        return vertical <= radius
            && (cell.position.x - obstacle.position.x) ** 2
                + (cell.position.z - obstacle.position.z) ** 2 <= radius * radius;
    }
    return Math.abs(cell.position.x - obstacle.position.x) <= obstacle.halfExtents.x + padding
        && vertical <= obstacle.halfExtents.y + padding
        && Math.abs(cell.position.z - obstacle.position.z) <= obstacle.halfExtents.z + padding;
}

class StableMinHeap {
    constructor() {
        this.entries = [];
    }

    get size() {
        return this.entries.length;
    }

    _compare(left, right) {
        return left.f - right.f || left.h - right.h || left.id - right.id;
    }

    push(entry) {
        const entries = this.entries;
        entries.push(entry);
        let index = entries.length - 1;
        while (index > 0) {
            const parent = Math.floor((index - 1) / 2);
            if (this._compare(entries[parent], entry) <= 0) break;
            entries[index] = entries[parent];
            index = parent;
        }
        entries[index] = entry;
    }

    pop() {
        if (!this.entries.length) return null;
        const root = this.entries[0];
        const tail = this.entries.pop();
        if (!this.entries.length) return root;
        let index = 0;
        while (true) {
            const left = index * 2 + 1;
            const right = left + 1;
            if (left >= this.entries.length) break;
            const next = right < this.entries.length
                && this._compare(this.entries[right], this.entries[left]) < 0 ? right : left;
            if (this._compare(tail, this.entries[next]) <= 0) break;
            this.entries[index] = this.entries[next];
            index = next;
        }
        this.entries[index] = tail;
        return root;
    }
}

function authorityAllows(authority, operation, details) {
    if (!authority) return true;
    if (typeof authority === 'function') return authority(operation, details) !== false;
    if (typeof authority.can === 'function') return authority.can(operation, details) !== false;
    return true;
}

function normalizeAreaCosts(value) {
    const result = {};
    if (!value || typeof value !== 'object' || Array.isArray(value)) return result;
    for (const key of Object.keys(value).sort(codeUnitCompare).slice(0, 64)) {
        result[String(key).slice(0, 128)] = finite(value[key], 1, 0.001, 100000);
    }
    return result;
}

function reconstructPath(cameFrom, cellById, terminal) {
    const ids = [terminal];
    let current = terminal;
    while (cameFrom.has(current)) {
        current = cameFrom.get(current);
        ids.push(current);
    }
    ids.reverse();
    return {
        cellIds: ids,
        points: ids.map((id) => ({ ...cellById.get(id).position }))
    };
}

/** Owner-scoped storage, builds, A* queries, dynamic obstacles, and path lifetime. */
export class NavigationService {
    constructor(options = {}) {
        this.builder = typeof options.builder === 'function' ? options.builder : buildNavigationMesh;
        this.authority = options.authority || null;
        this.meshes = new Map();
        this.obstacles = new Map();
        this.obstacleOwners = new Map();
        this.buildJobs = new Map();
        this.sequence = 0;
        this.stats = {
            builds: 0,
            cancelledBuilds: 0,
            queries: 0,
            cacheHits: 0,
            expandedNodes: 0,
            partialPaths: 0,
            rejectedOperations: 0
        };
        this.limits = {
            ...NAVIGATION_QUERY_LIMITS,
            ...(options.limits || {})
        };
    }

    _assertAuthority(operation, details) {
        if (authorityAllows(this.authority, operation, details)) return true;
        this.stats.rejectedOperations++;
        const error = new Error(`Navigation ${operation} was rejected by authority policy`);
        error.code = 'NAVIGATION_AUTHORITY_REJECTED';
        throw error;
    }

    async build(ownerToken, meshId, input, options = {}) {
        const owner = requireOwner(ownerToken, 'Navigation build');
        const id = stableId(meshId, 'Navigation mesh');
        this._assertAuthority('build', { ownerToken: owner, meshId: id, authority: options.authority });
        const existing = this.meshes.get(id);
        if (existing && existing.ownerToken !== owner) {
            throw new Error(`Navigation mesh '${id}' belongs to another owner`);
        }
        if (!existing && this.meshes.size >= this.limits.maxMeshes) {
            throw new Error(`Navigation mesh budget exhausted (${this.limits.maxMeshes})`);
        }
        const activeJob = this.buildJobs.get(id);
        if (activeJob && activeJob.ownerToken !== owner) {
            throw new Error(`Navigation mesh build '${id}' belongs to another owner`);
        }
        this.cancelBuild(owner, id);
        const controller = new AbortController();
        const externalSignal = options.signal || null;
        const abortFromExternal = () => controller.abort();
        externalSignal?.addEventListener?.('abort', abortFromExternal, { once: true });
        if (externalSignal?.aborted) controller.abort();
        const job = { ownerToken: owner, meshId: id, controller, sequence: ++this.sequence };
        this.buildJobs.set(id, job);
        try {
            const data = await this.builder(input, { ...options, signal: controller.signal });
            if (controller.signal.aborted || this.buildJobs.get(id) !== job) {
                throw new NavigationBuildCancelledError();
            }
            this.install(owner, id, data, options);
            this.stats.builds++;
            return clonePlain(data, null);
        } catch (error) {
            if (error?.code === 'NAVIGATION_BUILD_CANCELLED'
                || error?.name === 'AbortError' || controller.signal.aborted) {
                this.stats.cancelledBuilds++;
                if (error?.code === 'NAVIGATION_BUILD_CANCELLED') throw error;
                throw new NavigationBuildCancelledError();
            }
            throw error;
        } finally {
            externalSignal?.removeEventListener?.('abort', abortFromExternal);
            if (this.buildJobs.get(id) === job) this.buildJobs.delete(id);
        }
    }

    cancelBuild(ownerToken, meshId) {
        const id = String(meshId);
        const job = this.buildJobs.get(id);
        if (!job || job.ownerToken !== ownerToken) return false;
        job.controller.abort();
        this.buildJobs.delete(id);
        return true;
    }

    install(ownerToken, meshId, data, options = {}) {
        const owner = requireOwner(ownerToken, 'Navigation mesh');
        const id = stableId(meshId, 'Navigation mesh');
        this._assertAuthority('install', { ownerToken: owner, meshId: id, authority: options.authority });
        const errors = validateNavigationData(data);
        if (errors.length) throw new Error(errors.join('; '));
        const existing = this.meshes.get(id);
        if (existing && existing.ownerToken !== owner) {
            throw new Error(`Navigation mesh '${id}' belongs to another owner`);
        }
        if (!existing && this.meshes.size >= this.limits.maxMeshes) {
            throw new Error(`Navigation mesh budget exhausted (${this.limits.maxMeshes})`);
        }
        const cloned = clonePlain(data, null);
        const cells = cloned.cells;
        const record = {
            id,
            ownerToken: owner,
            data: cloned,
            generation: (existing?.generation || 0) + 1,
            obstacleRevision: existing?.obstacleRevision || 0,
            cellById: new Map(cells.map((cell) => [cell.id, cell])),
            cache: new Map(),
            metadata: clonePlain(options.metadata, {}) || {},
            authority: clonePlain(options.authority, null)
        };
        this.meshes.set(id, record);
        return {
            id,
            hash: record.data.hash,
            generation: record.generation,
            obstacleRevision: record.obstacleRevision
        };
    }

    remove(ownerToken, meshId) {
        const id = String(meshId);
        const record = this.meshes.get(id);
        if (!record || record.ownerToken !== ownerToken) return false;
        this.cancelBuild(ownerToken, id);
        this.meshes.delete(id);
        for (const [obstacleId, obstacle] of [...this.obstacles]) {
            if (obstacle.meshId === id) this._removeObstacleEntry(obstacleId, obstacle);
        }
        return true;
    }

    removeOwner(ownerToken) {
        let removed = 0;
        for (const [id, record] of [...this.meshes]) {
            if (record.ownerToken === ownerToken) removed += Number(this.remove(ownerToken, id));
        }
        for (const [id, obstacle] of [...this.obstacles]) {
            if (obstacle.ownerToken === ownerToken) removed += Number(this.removeObstacle(ownerToken, id));
        }
        return removed;
    }

    getMeshStatus(meshId) {
        const record = this.meshes.get(String(meshId));
        if (!record) return null;
        return {
            id: record.id,
            hash: record.data.hash,
            generation: record.generation,
            obstacleRevision: record.obstacleRevision,
            cellCount: record.data.cells.length,
            building: this.buildJobs.has(record.id),
            metadata: clonePlain(record.metadata, {})
        };
    }

    getData(meshId) {
        return clonePlain(this.meshes.get(String(meshId))?.data, null);
    }

    _obstaclesFor(meshId) {
        return [...this.obstacles.values()]
            .filter((obstacle) => obstacle.meshId === meshId && obstacle.enabled)
            .sort((a, b) => codeUnitCompare(a.id, b.id));
    }

    upsertObstacle(ownerToken, descriptor, options = {}) {
        const owner = requireOwner(ownerToken, 'Navigation obstacle');
        const obstacle = normalizeObstacle(descriptor);
        this._assertAuthority('obstacle', {
            ownerToken: owner, meshId: obstacle.meshId, obstacleId: obstacle.id,
            authority: options.authority
        });
        const mesh = this.meshes.get(obstacle.meshId);
        if (!mesh) throw new Error(`Navigation mesh '${obstacle.meshId}' is unavailable`);
        const existing = this.obstacles.get(obstacle.id);
        if (existing && existing.ownerToken !== owner) {
            throw new Error(`Navigation obstacle '${obstacle.id}' belongs to another owner`);
        }
        if (!existing && this.obstacles.size >= this.limits.maxObstacles) {
            throw new Error(`Navigation obstacle budget exhausted (${this.limits.maxObstacles})`);
        }
        const meshCount = this._obstaclesFor(obstacle.meshId).length
            - Number(existing?.meshId === obstacle.meshId && existing.enabled);
        if (obstacle.enabled && meshCount >= this.limits.maxObstaclesPerMesh) {
            throw new Error(
                `Navigation obstacle mesh budget exhausted (${this.limits.maxObstaclesPerMesh})`);
        }
        if (existing && existing.meshId !== obstacle.meshId) this._invalidateMesh(existing.meshId);
        this.obstacles.set(obstacle.id, { ...obstacle, ownerToken: owner });
        if (!this.obstacleOwners.has(owner)) this.obstacleOwners.set(owner, new Set());
        this.obstacleOwners.get(owner).add(obstacle.id);
        this._invalidateMesh(obstacle.meshId);
        return obstacle.id;
    }

    removeObstacle(ownerToken, obstacleId) {
        const id = String(obstacleId);
        const obstacle = this.obstacles.get(id);
        if (!obstacle || obstacle.ownerToken !== ownerToken) return false;
        return this._removeObstacleEntry(id, obstacle);
    }

    _removeObstacleEntry(id, obstacle) {
        this.obstacles.delete(id);
        const owned = this.obstacleOwners.get(obstacle.ownerToken);
        owned?.delete(id);
        if (!owned?.size) this.obstacleOwners.delete(obstacle.ownerToken);
        this._invalidateMesh(obstacle.meshId);
        return true;
    }

    removeObstacleOwner(ownerToken) {
        let removed = 0;
        for (const id of [...(this.obstacleOwners.get(ownerToken) || [])]) {
            removed += Number(this.removeObstacle(ownerToken, id));
        }
        return removed;
    }

    _invalidateMesh(meshId) {
        const record = this.meshes.get(String(meshId));
        if (!record) return false;
        record.obstacleRevision++;
        // Cache size is bounded; complete invalidation is therefore bounded too.
        record.cache.clear();
        return true;
    }

    _isCellBlocked(record, cell, options, obstacles = null) {
        const resolved = obstacles || this._obstaclesFor(record.id);
        const radius = finite(options?.agentRadius, record.data.profile?.agentRadius || 0, 0, 10000);
        return resolved.some((obstacle) => obstacleBlocksCell(obstacle, cell, radius));
    }

    nearestPoint(meshId, point, options = {}) {
        const record = this.meshes.get(String(meshId));
        if (!record) return { status: 'unavailable', meshId: String(meshId), point: null };
        this._assertAuthority('query', { meshId: record.id, authority: options.authority });
        const target = vector(point);
        const maximum = finite(options.maxDistance, Infinity, 0, Infinity);
        const maximumSq = maximum * maximum;
        const limit = integer(
            options.maxVisited,
            this.limits.maxNearestCells,
            1,
            this.limits.maxNearestCells
        );
        const obstacles = options.ignoreObstacles ? [] : this._obstaclesFor(record.id);
        let visited = 0;
        let best = null;
        let bestDistance = maximumSq;
        for (const cell of record.data.cells) {
            if (visited >= limit) break;
            visited++;
            if (this._isCellBlocked(record, cell, options, obstacles)) continue;
            const candidateDistance = distanceSquared(cell.position, target);
            if (candidateDistance < bestDistance - EPSILON
                || Math.abs(candidateDistance - bestDistance) <= EPSILON
                    && cell.id < (best?.id ?? Infinity)) {
                best = cell;
                bestDistance = candidateDistance;
            }
        }
        return best ? {
            status: 'ready',
            meshId: record.id,
            navHash: record.data.hash,
            generation: record.generation,
            obstacleRevision: record.obstacleRevision,
            cellId: best.id,
            point: { ...best.position },
            area: best.area,
            distance: Math.sqrt(bestDistance),
            visited
        } : {
            status: record.data.cells.length > visited ? 'budget-exhausted' : 'unreachable',
            meshId: record.id,
            point: null,
            visited
        };
    }

    findPath(meshId, start, end, options = {}) {
        const record = this.meshes.get(String(meshId));
        if (!record) return { status: 'unavailable', meshId: String(meshId), points: [] };
        this._assertAuthority('query', { meshId: record.id, authority: options.authority });
        this.stats.queries++;
        const areaCosts = normalizeAreaCosts(options.areaCosts);
        const startPoint = this.nearestPoint(record.id, start, options);
        const endPoint = this.nearestPoint(record.id, end, options);
        if (startPoint.status !== 'ready' || endPoint.status !== 'ready') {
            return {
                status: 'unreachable',
                reason: startPoint.status !== 'ready' ? 'start' : 'end',
                meshId: record.id,
                navHash: record.data.hash,
                generation: record.generation,
                obstacleRevision: record.obstacleRevision,
                points: [], cellIds: [], visited: 0
            };
        }
        const maximumNodes = integer(
            options.maxNodes,
            this.limits.defaultPathNodes,
            1,
            Math.min(this.limits.maxPathNodes, NAVIGATION_BUILD_LIMITS.maxCells)
        );
        const allowPartial = options.allowPartial !== false;
        const ignoreObstacles = Boolean(options.ignoreObstacles);
        const cacheKey = canonicalNavigationJSON({
            navHash: record.data.hash,
            generation: record.generation,
            obstacleRevision: record.obstacleRevision,
            ignoreObstacles,
            start: startPoint.cellId,
            end: endPoint.cellId,
            areaCosts,
            maximumNodes,
            allowPartial,
            agentRadius: finite(options.agentRadius, record.data.profile?.agentRadius || 0)
        });
        const cached = record.cache.get(cacheKey);
        if (cached) {
            record.cache.delete(cacheKey);
            record.cache.set(cacheKey, cached);
            this.stats.cacheHits++;
            return { ...clonePlain(cached, {}), cacheHit: true };
        }

        const obstacles = ignoreObstacles ? [] : this._obstaclesFor(record.id);
        const goal = record.cellById.get(endPoint.cellId);
        const open = new StableMinHeap();
        const scores = new Map([[startPoint.cellId, 0]]);
        const cameFrom = new Map();
        const closed = new Set();
        const startCell = record.cellById.get(startPoint.cellId);
        const startHeuristic = distance(startCell.position, goal.position);
        open.push({ id: startCell.id, g: 0, h: startHeuristic, f: startHeuristic });
        let bestPartial = startCell.id;
        let bestPartialHeuristic = startHeuristic;
        let terminal = null;
        let visited = 0;
        let exhausted = false;

        while (open.size) {
            if (visited >= maximumNodes) {
                exhausted = true;
                break;
            }
            const currentEntry = open.pop();
            if (closed.has(currentEntry.id)) continue;
            closed.add(currentEntry.id);
            visited++;
            if (currentEntry.id === goal.id) {
                terminal = goal.id;
                break;
            }
            const current = record.cellById.get(currentEntry.id);
            for (const edge of current.neighbors) {
                const neighbor = record.cellById.get(edge.to);
                if (!neighbor || closed.has(neighbor.id)
                    || this._isCellBlocked(record, neighbor, options, obstacles)) continue;
                const area = edge.area || neighbor.area || 'default';
                const areaMultiplier = areaCosts[area] ?? 1;
                const tentative = currentEntry.g + Math.max(EPSILON, finite(edge.cost, 1)) * areaMultiplier;
                if (tentative >= (scores.get(neighbor.id) ?? Infinity) - EPSILON) continue;
                scores.set(neighbor.id, tentative);
                cameFrom.set(neighbor.id, current.id);
                const heuristic = distance(neighbor.position, goal.position);
                if (heuristic < bestPartialHeuristic - EPSILON
                    || Math.abs(heuristic - bestPartialHeuristic) <= EPSILON
                        && neighbor.id < bestPartial) {
                    bestPartial = neighbor.id;
                    bestPartialHeuristic = heuristic;
                }
                open.push({
                    id: neighbor.id,
                    g: tentative,
                    h: heuristic,
                    f: tentative + heuristic
                });
            }
        }
        this.stats.expandedNodes += visited;
        let status = 'complete';
        let reason = '';
        if (terminal === null) {
            if (allowPartial && bestPartial !== startCell.id) {
                terminal = bestPartial;
                status = 'partial';
                reason = exhausted ? 'node-budget' : 'disconnected';
                this.stats.partialPaths++;
            } else {
                status = exhausted ? 'budget-exhausted' : 'unreachable';
                reason = exhausted ? 'node-budget' : 'disconnected';
            }
        }
        const reconstructed = terminal === null
            ? { cellIds: [], points: [] }
            : reconstructPath(cameFrom, record.cellById, terminal);
        const result = {
            status,
            reason,
            meshId: record.id,
            navHash: record.data.hash,
            generation: record.generation,
            obstacleRevision: record.obstacleRevision,
            pathId: navigationSHA256(canonicalNavigationJSON({
                meshId: record.id,
                hash: record.data.hash,
                generation: record.generation,
                obstacleRevision: record.obstacleRevision,
                cells: reconstructed.cellIds
            })),
            points: reconstructed.points,
            cellIds: reconstructed.cellIds,
            visited,
            cost: terminal === null ? null : scores.get(terminal) ?? 0,
            partialDistanceRemaining: terminal === null ? null : bestPartialHeuristic,
            cacheHit: false
        };
        record.cache.set(cacheKey, clonePlain(result, {}));
        while (record.cache.size > this.limits.maxCacheEntriesPerMesh) {
            record.cache.delete(record.cache.keys().next().value);
        }
        return clonePlain(result, result);
    }

    isPathCurrent(meshId, path) {
        const record = this.meshes.get(String(meshId));
        return Boolean(record && path
            && path.meshId === record.id
            && path.navHash === record.data.hash
            && path.generation === record.generation
            && path.obstacleRevision === record.obstacleRevision);
    }

    serializeConfiguration(ownerToken) {
        return {
            version: 1,
            obstacles: [...this.obstacles.values()]
                .filter((entry) => entry.ownerToken === ownerToken)
                .sort((a, b) => codeUnitCompare(a.id, b.id))
                .map(({ ownerToken: _owner, ...entry }) => clonePlain(entry, {}))
        };
    }

    getStats() {
        return clonePlain({
            version: 1,
            ...this.stats,
            meshCount: this.meshes.size,
            obstacleCount: this.obstacles.size,
            activeBuilds: this.buildJobs.size,
            cacheEntries: [...this.meshes.values()].reduce((sum, record) => sum + record.cache.size, 0),
            limits: { ...this.limits }
        }, {});
    }

    destroy() {
        for (const job of this.buildJobs.values()) job.controller.abort();
        this.buildJobs.clear();
        this.meshes.clear();
        this.obstacles.clear();
        this.obstacleOwners.clear();
    }
}
