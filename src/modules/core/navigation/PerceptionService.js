// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
export const PERCEPTION_LIMITS = Object.freeze({
    maxSensors: 512,
    maxCandidatesPerSense: 1024,
    maxResultsPerSense: 128,
    maxRaycastsPerSense: 64,
    maxInboxEventsPerSensor: 128,
    maxInputBytes: 16384,
    maxTags: 32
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

function vector(value, fallback = { x: 0, y: 0, z: -1 }) {
    return {
        x: finite(value?.x ?? value?.[0], fallback.x),
        y: finite(value?.y ?? value?.[1], fallback.y),
        z: finite(value?.z ?? value?.[2], fallback.z)
    };
}

function normalizeDirection(value, fallback = { x: 0, y: 0, z: -1 }) {
    const result = vector(value, fallback);
    const length = Math.hypot(result.x, result.y, result.z);
    if (length <= EPSILON) return { ...fallback };
    return { x: result.x / length, y: result.y / length, z: result.z / length };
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

function compareIds(left, right) {
    const a = String(left);
    const b = String(right);
    return a === b ? 0 : a < b ? -1 : 1;
}

function authorityAllows(authority, operation, details) {
    if (!authority) return true;
    if (typeof authority === 'function') return authority(operation, details) !== false;
    if (typeof authority.can === 'function') return authority.can(operation, details) !== false;
    return true;
}

function normalizeTags(value) {
    return [...new Set((Array.isArray(value) ? value : [])
        .map((entry) => String(entry).trim().slice(0, 128))
        .filter(Boolean))]
        .sort(compareIds)
        .slice(0, PERCEPTION_LIMITS.maxTags);
}

function normalizeSensor(value = {}) {
    const descriptor = value && typeof value === 'object' ? value : {};
    return {
        id: stableId(descriptor.id, 'Perception sensor'),
        enabled: descriptor.enabled !== false,
        range: finite(descriptor.range, 15, 0, 100000),
        minDistance: finite(descriptor.minDistance, 0, 0, 100000),
        fieldOfViewDegrees: finite(descriptor.fieldOfViewDegrees ?? descriptor.fov, 120, 0, 360),
        requireLineOfSight: descriptor.requireLineOfSight !== false,
        maxCandidates: integer(descriptor.maxCandidates, 256, 1,
            PERCEPTION_LIMITS.maxCandidatesPerSense),
        maxResults: integer(descriptor.maxResults, 32, 0, PERCEPTION_LIMITS.maxResultsPerSense),
        maxRaycasts: integer(descriptor.maxRaycasts, 16, 0,
            PERCEPTION_LIMITS.maxRaycastsPerSense),
        layers: integer(descriptor.layers, 0xffff, 0, 0xffff),
        mask: integer(descriptor.mask, 0xffff, 0, 0xffff),
        tags: normalizeTags(descriptor.tags),
        authority: clonePlain(descriptor.authority, null),
        metadata: clonePlain(descriptor.metadata, {}) || {}
    };
}

function normalizeCandidate(value, index) {
    if (!value || typeof value !== 'object') return null;
    const id = String(value.id ?? value.entityId ?? '').trim();
    if (!id || id.length > 512) return null;
    return {
        id,
        proxyId: value.proxyId == null ? null : String(value.proxyId),
        position: vector(value.position, { x: 0, y: 0, z: 0 }),
        radius: finite(value.radius, 0, 0, 10000),
        tags: normalizeTags(value.tags),
        authority: clonePlain(value.authority, null),
        metadata: clonePlain(value.metadata, {}) || {},
        order: index
    };
}

/** Bounded cloneable senses and queued trigger/message inputs for AI runtimes. */
export class PerceptionService {
    constructor(options = {}) {
        this.spatialQueries = options.spatialQueries || null;
        this.candidateProvider = typeof options.candidateProvider === 'function'
            ? options.candidateProvider : null;
        this.authority = options.authority || null;
        this.sensors = new Map();
        this.inboxes = new Map();
        this.sequence = 0;
        this.limits = { ...PERCEPTION_LIMITS, ...(options.limits || {}) };
        this.stats = {
            senses: 0,
            candidates: 0,
            visible: 0,
            raycasts: 0,
            candidateBudgetDrops: 0,
            resultBudgetDrops: 0,
            raycastBudgetDrops: 0,
            inboxDrops: 0,
            rejectedOperations: 0
        };
    }

    _assertAuthority(operation, details) {
        if (authorityAllows(this.authority, operation, details)) return true;
        this.stats.rejectedOperations++;
        const error = new Error(`Perception ${operation} was rejected by authority policy`);
        error.code = 'PERCEPTION_AUTHORITY_REJECTED';
        throw error;
    }

    upsertSensor(ownerToken, descriptor, options = {}) {
        const owner = requireOwner(ownerToken, 'Perception sensor');
        const sensor = normalizeSensor(descriptor);
        this._assertAuthority('upsert-sensor', {
            ownerToken: owner, sensorId: sensor.id,
            authority: options.authority || sensor.authority
        });
        const existing = this.sensors.get(sensor.id);
        if (existing && existing.ownerToken !== owner) {
            throw new Error(`Perception sensor '${sensor.id}' belongs to another owner`);
        }
        if (!existing && this.sensors.size >= this.limits.maxSensors) {
            throw new Error(`Perception sensor budget exhausted (${this.limits.maxSensors})`);
        }
        this.sensors.set(sensor.id, {
            ...sensor,
            ownerToken: owner,
            revision: (existing?.revision || 0) + 1
        });
        if (!this.inboxes.has(sensor.id)) this.inboxes.set(sensor.id, []);
        return sensor.id;
    }

    removeSensor(ownerToken, sensorId) {
        const id = String(sensorId);
        const sensor = this.sensors.get(id);
        if (!sensor || sensor.ownerToken !== ownerToken) return false;
        this.sensors.delete(id);
        this.inboxes.delete(id);
        return true;
    }

    removeOwner(ownerToken) {
        let removed = 0;
        for (const [id, sensor] of [...this.sensors]) {
            if (sensor.ownerToken === ownerToken) removed += Number(this.removeSensor(ownerToken, id));
        }
        return removed;
    }

    _candidateAllowed(sensor, candidate, options) {
        return authorityAllows(this.authority, 'perceive-candidate', {
            sensorId: sensor.id,
            ownerToken: sensor.ownerToken,
            candidateId: candidate.id,
            sensorAuthority: sensor.authority,
            candidateAuthority: candidate.authority,
            authority: options.authority
        });
    }

    _occluded(sensor, candidate, origin, distance, options) {
        if (!sensor.requireLineOfSight || !this.spatialQueries?.segmentCast) return false;
        const hits = this.spatialQueries.segmentCast({
            start: origin,
            end: candidate.position,
            layers: sensor.layers,
            mask: sensor.mask,
            includeTriggers: false,
            maxResults: 1,
            permissionContext: options.permissionContext,
            excludeIds: options.excludeProxyIds
        }, []);
        const first = Array.isArray(hits) ? hits[0] : null;
        if (!first) return false;
        if (candidate.proxyId && first.proxyId === candidate.proxyId) return false;
        return finite(first.distance, 0) < Math.max(0, distance - candidate.radius - EPSILON);
    }

    sense(sensorId, request = {}) {
        const sensor = this.sensors.get(String(sensorId));
        if (!sensor) return { status: 'unavailable', sensorId: String(sensorId), results: [] };
        this._assertAuthority('sense', {
            ownerToken: sensor.ownerToken,
            sensorId: sensor.id,
            authority: request.authority || sensor.authority
        });
        this.stats.senses++;
        if (!sensor.enabled) return { status: 'disabled', sensorId: sensor.id, results: [] };
        const origin = vector(request.origin, { x: 0, y: 0, z: 0 });
        const forward = normalizeDirection(request.forward);
        const supplied = request.candidates ?? this.candidateProvider?.(
            clonePlain({ ...sensor, ownerToken: undefined }, {}),
            clonePlain(request.context, {})
        ) ?? [];
        const candidates = Array.isArray(supplied) ? supplied : [];
        const hardCandidateLimit = Math.min(candidates.length, this.limits.maxCandidatesPerSense);
        const normalizedCandidates = [];
        for (let index = 0; index < hardCandidateLimit; index++) {
            const candidate = normalizeCandidate(candidates[index], index);
            if (candidate) normalizedCandidates.push(candidate);
        }
        normalizedCandidates.sort((left, right) => compareIds(left.id, right.id)
            || left.order - right.order);
        const candidateLimit = Math.min(sensor.maxCandidates, normalizedCandidates.length);
        this.stats.candidateBudgetDrops += Math.max(0, candidates.length - hardCandidateLimit)
            + Math.max(0, normalizedCandidates.length - candidateLimit);
        const accepted = [];
        const halfAngle = sensor.fieldOfViewDegrees >= 360
            ? Math.PI : sensor.fieldOfViewDegrees * Math.PI / 360;
        const minimumCosine = Math.cos(halfAngle);
        for (const candidate of normalizedCandidates.slice(0, candidateLimit)) {
            if (!this._candidateAllowed(sensor, candidate, request)) continue;
            const delta = {
                x: candidate.position.x - origin.x,
                y: candidate.position.y - origin.y,
                z: candidate.position.z - origin.z
            };
            const candidateDistance = Math.hypot(delta.x, delta.y, delta.z);
            if (candidateDistance < sensor.minDistance - candidate.radius
                || candidateDistance > sensor.range + candidate.radius) continue;
            const direction = candidateDistance > EPSILON
                ? { x: delta.x / candidateDistance, y: delta.y / candidateDistance,
                    z: delta.z / candidateDistance }
                : { ...forward };
            const cosine = Math.max(-1, Math.min(1,
                direction.x * forward.x + direction.y * forward.y + direction.z * forward.z));
            if (cosine < minimumCosine - EPSILON) continue;
            if (sensor.tags.length && !sensor.tags.some((tag) => candidate.tags.includes(tag))) continue;
            accepted.push({
                ...candidate,
                distance: candidateDistance,
                direction,
                angleDegrees: Math.acos(cosine) * 180 / Math.PI
            });
        }
        this.stats.candidates += accepted.length;
        accepted.sort((left, right) => left.distance - right.distance
            || compareIds(left.id, right.id) || left.order - right.order);
        const resultLimit = Math.min(sensor.maxResults, this.limits.maxResultsPerSense);
        const raycastLimit = Math.min(sensor.maxRaycasts, this.limits.maxRaycastsPerSense);
        const results = [];
        let raycasts = 0;
        let skippedLineOfSight = 0;
        let truncatedResults = 0;
        for (let index = 0; index < accepted.length; index++) {
            const candidate = accepted[index];
            if (results.length >= resultLimit) {
                truncatedResults = accepted.length - index;
                break;
            }
            if (sensor.requireLineOfSight && this.spatialQueries?.segmentCast) {
                if (raycasts >= raycastLimit) {
                    skippedLineOfSight++;
                    continue;
                }
                raycasts++;
                if (this._occluded(sensor, candidate, origin, candidate.distance, request)) continue;
            }
            results.push({
                id: candidate.id,
                proxyId: candidate.proxyId,
                position: candidate.position,
                distance: candidate.distance,
                direction: candidate.direction,
                angleDegrees: candidate.angleDegrees,
                tags: candidate.tags,
                metadata: candidate.metadata
            });
        }
        this.stats.raycasts += raycasts;
        this.stats.raycastBudgetDrops += skippedLineOfSight;
        this.stats.resultBudgetDrops += truncatedResults;
        this.stats.visible += results.length;
        return clonePlain({
            status: 'ready',
            sensorId: sensor.id,
            sensorRevision: sensor.revision,
            results,
            diagnostics: {
                suppliedCandidates: candidates.length,
                consideredCandidates: candidateLimit,
                inRangeAndCone: accepted.length,
                raycasts,
                skippedLineOfSight,
                truncatedCandidates: Math.max(0, candidates.length - candidateLimit),
                truncatedResults
            }
        }, { status: 'error', sensorId: sensor.id, results: [] });
    }

    pushInput(sensorId, input, options = {}) {
        const sensor = this.sensors.get(String(sensorId));
        if (!sensor) return false;
        this._assertAuthority('push-input', {
            ownerToken: sensor.ownerToken,
            sensorId: sensor.id,
            authority: options.authority || sensor.authority
        });
        const payload = clonePlain(input, null);
        if (payload === null && input !== null) throw new Error('Perception input must be cloneable');
        const encoded = JSON.stringify(payload);
        if (encoded.length > this.limits.maxInputBytes) {
            throw new Error(`Perception input exceeds ${this.limits.maxInputBytes} bytes`);
        }
        const queue = this.inboxes.get(sensor.id) || [];
        queue.push({ sequence: ++this.sequence, payload });
        while (queue.length > this.limits.maxInboxEventsPerSensor) {
            queue.shift();
            this.stats.inboxDrops++;
        }
        this.inboxes.set(sensor.id, queue);
        return true;
    }

    drainInputs(ownerToken, sensorId, maximum = this.limits.maxInboxEventsPerSensor) {
        const sensor = this.sensors.get(String(sensorId));
        if (!sensor || sensor.ownerToken !== ownerToken) return [];
        const queue = this.inboxes.get(sensor.id) || [];
        const count = integer(maximum, queue.length, 0, this.limits.maxInboxEventsPerSensor);
        return queue.splice(0, count).map((entry) => clonePlain(entry, null));
    }

    getSensorStatus(sensorId) {
        const sensor = this.sensors.get(String(sensorId));
        if (!sensor) return null;
        return clonePlain({
            id: sensor.id,
            enabled: sensor.enabled,
            revision: sensor.revision,
            queuedInputs: this.inboxes.get(sensor.id)?.length || 0,
            range: sensor.range,
            fieldOfViewDegrees: sensor.fieldOfViewDegrees,
            requireLineOfSight: sensor.requireLineOfSight,
            metadata: sensor.metadata
        }, null);
    }

    serializeConfiguration(ownerToken) {
        return {
            version: 1,
            sensors: [...this.sensors.values()]
                .filter((sensor) => sensor.ownerToken === ownerToken)
                .sort((a, b) => compareIds(a.id, b.id))
                .map(({ ownerToken: _owner, revision: _revision, ...sensor }) => clonePlain(sensor, {}))
        };
    }

    getStats() {
        return clonePlain({
            version: 1,
            ...this.stats,
            sensorCount: this.sensors.size,
            queuedInputs: [...this.inboxes.values()].reduce((sum, queue) => sum + queue.length, 0),
            limits: { ...this.limits }
        }, {});
    }

    destroy() {
        this.sensors.clear();
        this.inboxes.clear();
    }
}
