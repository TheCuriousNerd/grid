// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
export const NAVIGATION_AGENT_LIMITS = Object.freeze({
    maxAgents: 1024,
    agentsPerStep: 128,
    maxRepathsPerStep: 16,
    maxAvoidanceNeighbors: 8,
    maxPathPoints: 4096,
    maxDeltaTime: 0.1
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

function nonNegativeSafeInteger(value) {
    const numeric = Number(value);
    return Number.isSafeInteger(numeric) && numeric >= 0 ? numeric : null;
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

function compareIds(left, right) {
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

function authorityAllows(authority, operation, details) {
    if (!authority) return true;
    if (typeof authority === 'function') return authority(operation, details) !== false;
    if (typeof authority.can === 'function') return authority.can(operation, details) !== false;
    return true;
}

function normalizeDescriptor(value = {}) {
    const descriptor = value && typeof value === 'object' ? value : {};
    return {
        id: stableId(descriptor.id, 'Navigation agent'),
        meshId: stableId(descriptor.meshId, 'Navigation agent mesh'),
        enabled: descriptor.enabled !== false,
        position: vector(descriptor.position),
        velocity: vector(descriptor.velocity),
        destination: descriptor.destination == null ? null : vector(descriptor.destination),
        speed: finite(descriptor.speed, 2, 0, 100000),
        acceleration: finite(descriptor.acceleration, 12, 0, 100000),
        radius: finite(descriptor.radius, 0.35, 0, 10000),
        stoppingDistance: finite(descriptor.stoppingDistance, 0.2, 0, 10000),
        waypointDistance: finite(descriptor.waypointDistance, 0.2, 0.001, 10000),
        repathDistance: finite(descriptor.repathDistance, 0.5, 0.001, 10000),
        repathInterval: finite(descriptor.repathInterval, 1, 0.05, 3600),
        avoidanceRange: finite(descriptor.avoidanceRange, 2, 0, 10000),
        avoidanceWeight: finite(descriptor.avoidanceWeight, 0.75, 0, 10),
        stuckSeconds: finite(descriptor.stuckSeconds, 1.5, 0.05, 60),
        stuckDistancePerSecond: finite(descriptor.stuckDistancePerSecond, 0.025, 0, 1000),
        updateRateHz: finite(descriptor.updateRateHz, 10, 0.1, 60),
        sleepWhenIdle: descriptor.sleepWhenIdle !== false,
        areaCosts: clonePlain(descriptor.areaCosts, {}) || {},
        authority: clonePlain(descriptor.authority, null),
        metadata: clonePlain(descriptor.metadata, {}) || {}
    };
}

/**
 * Central deterministic agent scheduler. Movement and pose adapters are kept
 * outside the system so the same planner can drive physics or replicated poses.
 */
export class NavigationAgentSystem {
    constructor(navigationService, options = {}) {
        if (!navigationService?.findPath || !navigationService?.isPathCurrent) {
            throw new Error('NavigationAgentSystem requires a NavigationService');
        }
        this.navigation = navigationService;
        this.getPose = typeof options.getPose === 'function' ? options.getPose : null;
        this.moveAgent = typeof options.moveAgent === 'function' ? options.moveAgent : null;
        this.authority = options.authority || null;
        this.getAuthorityEpoch = typeof options.getAuthorityEpoch === 'function'
            ? options.getAuthorityEpoch : null;
        this.onDiagnostic = typeof options.onDiagnostic === 'function'
            ? options.onDiagnostic : null;
        this.agents = new Map();
        this.cursor = 0;
        this.clock = 0;
        this.limits = { ...NAVIGATION_AGENT_LIMITS, ...(options.limits || {}) };
        this.stats = {
            steps: 0,
            simulatedAgents: 0,
            observerAgents: 0,
            repaths: 0,
            deferredRepaths: 0,
            stuckEvents: 0,
            rejectedOperations: 0
        };
    }

    _assertAuthority(operation, details) {
        if (authorityAllows(this.authority, operation, details)) return true;
        this.stats.rejectedOperations++;
        const error = new Error(`Navigation agent ${operation} was rejected by authority policy`);
        error.code = 'NAVIGATION_AUTHORITY_REJECTED';
        throw error;
    }

    _canSimulate(agent) {
        const details = {
            ownerToken: agent.ownerToken,
            agentId: agent.id,
            meshId: agent.meshId,
            authority: clonePlain(agent.authority, null)
        };
        return authorityAllows(this.authority, 'simulate-agent', details);
    }

    upsert(ownerToken, descriptor, options = {}) {
        const owner = requireOwner(ownerToken, 'Navigation agent');
        const normalized = normalizeDescriptor(descriptor);
        this._assertAuthority('upsert', {
            ownerToken: owner,
            agentId: normalized.id,
            meshId: normalized.meshId,
            authority: options.authority || normalized.authority
        });
        const existing = this.agents.get(normalized.id);
        if (existing && existing.ownerToken !== owner) {
            throw new Error(`Navigation agent '${normalized.id}' belongs to another owner`);
        }
        if (!existing && this.agents.size >= this.limits.maxAgents) {
            throw new Error(`Navigation agent budget exhausted (${this.limits.maxAgents})`);
        }
        const destinationChanged = Boolean(existing)
            && ((existing.destination === null) !== (normalized.destination === null)
                || existing.destination && normalized.destination
                    && distanceSquared(existing.destination, normalized.destination)
                        > normalized.repathDistance ** 2);
        const meshChanged = existing && existing.meshId !== normalized.meshId;
        const epoch = this.getAuthorityEpoch?.(normalized.id, normalized.authority) ?? null;
        const authorityChanged = Boolean(existing) && epoch !== existing.authorityEpoch;
        const record = {
            ...normalized,
            ownerToken: owner,
            position: existing ? { ...existing.position } : normalized.position,
            velocity: existing ? { ...existing.velocity } : normalized.velocity,
            path: existing?.path || null,
            pathIndex: existing?.pathIndex || 0,
            plannedDestination: existing?.plannedDestination || null,
            nextRepathAt: existing?.nextRepathAt || 0,
            needsRepath: existing?.needsRepath ?? normalized.destination !== null,
            stuckTime: existing?.stuckTime || 0,
            nextUpdateAt: existing?.nextUpdateAt || 0,
            status: existing?.status || 'idle',
            authorityEpoch: epoch,
            presentation: authorityChanged ? null : existing?.presentation || null,
            presentationEpoch: authorityChanged ? null : existing?.presentationEpoch ?? null,
            presentationSequence: authorityChanged ? null : existing?.presentationSequence ?? null,
            revision: (existing?.revision || 0) + 1
        };
        if (meshChanged || destinationChanged) this._invalidatePath(record, 'configuration');
        this.agents.set(record.id, record);
        return this.getState(record.id);
    }

    remove(ownerToken, agentId) {
        const id = String(agentId);
        const agent = this.agents.get(id);
        if (!agent || agent.ownerToken !== ownerToken) return false;
        this.agents.delete(id);
        return true;
    }

    removeOwner(ownerToken) {
        let removed = 0;
        for (const [id, agent] of [...this.agents]) {
            if (agent.ownerToken === ownerToken) removed += Number(this.remove(ownerToken, id));
        }
        return removed;
    }

    setDestination(ownerToken, agentId, destination) {
        const agent = this.agents.get(String(agentId));
        if (!agent || agent.ownerToken !== ownerToken) return false;
        agent.destination = destination == null ? null : vector(destination);
        this._invalidatePath(agent, destination == null ? 'cleared' : 'destination');
        if (destination == null) agent.status = 'idle';
        return true;
    }

    _invalidatePath(agent, reason = 'invalidated') {
        agent.path = null;
        agent.pathIndex = 0;
        agent.plannedDestination = null;
        agent.needsRepath = agent.destination !== null;
        agent.pathInvalidationReason = reason;
    }

    _refreshPose(agent) {
        const pose = this.getPose?.(agent.id, clonePlain(agent.metadata, {}));
        if (pose?.position) agent.position = vector(pose.position, agent.position);
        if (pose?.velocity) agent.velocity = vector(pose.velocity, agent.velocity);
    }

    _plan(agent) {
        const path = this.navigation.findPath(
            agent.meshId,
            agent.position,
            agent.destination,
            {
                agentRadius: agent.radius,
                areaCosts: agent.areaCosts,
                maxNodes: Math.min(
                    this.navigation.limits?.defaultPathNodes || this.limits.maxPathPoints,
                    this.limits.maxPathPoints
                ),
                allowPartial: true,
                authority: agent.authority
            }
        );
        agent.nextRepathAt = this.clock + agent.repathInterval;
        agent.plannedDestination = agent.destination ? { ...agent.destination } : null;
        if (!['complete', 'partial'].includes(path.status) || !path.points.length) {
            agent.path = null;
            agent.pathIndex = 0;
            agent.needsRepath = true;
            agent.status = path.status === 'budget-exhausted' ? 'path-budget' : 'unreachable';
            return path;
        }
        agent.path = path;
        agent.pathIndex = 0;
        while (agent.pathIndex < path.points.length - 1
            && distance(agent.position, path.points[agent.pathIndex]) <= agent.waypointDistance) {
            agent.pathIndex++;
        }
        agent.needsRepath = false;
        agent.status = path.status === 'partial' ? 'following-partial' : 'following';
        this.stats.repaths++;
        return path;
    }

    _needsPlan(agent) {
        if (!agent.destination) return false;
        if (agent.needsRepath || !agent.path
            || !this.navigation.isPathCurrent(agent.meshId, agent.path)) return true;
        return !agent.plannedDestination
            || distanceSquared(agent.plannedDestination, agent.destination) > agent.repathDistance ** 2;
    }

    _avoidance(agent, desired, snapshots) {
        if (agent.avoidanceRange <= EPSILON || agent.avoidanceWeight <= EPSILON) return desired;
        const rangeSq = agent.avoidanceRange ** 2;
        const neighbors = [];
        for (const candidate of snapshots) {
            if (candidate.id === agent.id || candidate.meshId !== agent.meshId) continue;
            const squared = distanceSquared(agent.position, candidate.position);
            if (squared > rangeSq) continue;
            neighbors.push({ ...candidate, squared });
        }
        neighbors.sort((left, right) => left.squared - right.squared || compareIds(left.id, right.id));
        const limit = integer(
            this.limits.maxAvoidanceNeighbors,
            NAVIGATION_AGENT_LIMITS.maxAvoidanceNeighbors,
            0,
            NAVIGATION_AGENT_LIMITS.maxAvoidanceNeighbors
        );
        let x = desired.x;
        let z = desired.z;
        for (const neighbor of neighbors.slice(0, limit)) {
            const dx = agent.position.x - neighbor.position.x;
            const dz = agent.position.z - neighbor.position.z;
            const horizontal = Math.hypot(dx, dz);
            const combined = Math.max(EPSILON, agent.radius + neighbor.radius);
            const proximity = Math.max(0, 1 - horizontal / Math.max(combined, agent.avoidanceRange));
            if (horizontal > EPSILON) {
                x += dx / horizontal * agent.speed * proximity * agent.avoidanceWeight;
                z += dz / horizontal * agent.speed * proximity * agent.avoidanceWeight;
            } else {
                // Stable ID ordering provides a deterministic tie break for exact overlap.
                x += compareIds(agent.id, neighbor.id) < 0 ? -agent.speed : agent.speed;
            }
        }
        const magnitude = Math.hypot(x, desired.y, z);
        if (magnitude <= agent.speed + EPSILON || magnitude <= EPSILON) return { x, y: desired.y, z };
        const scale = agent.speed / magnitude;
        return { x: x * scale, y: desired.y * scale, z: z * scale };
    }

    _move(agent, deltaTime, snapshots) {
        const path = agent.path;
        if (!path?.points?.length) return false;
        while (agent.pathIndex < path.points.length - 1
            && distance(agent.position, path.points[agent.pathIndex]) <= agent.waypointDistance) {
            agent.pathIndex++;
        }
        const waypoint = path.points[agent.pathIndex];
        const final = agent.pathIndex === path.points.length - 1;
        const toWaypoint = {
            x: waypoint.x - agent.position.x,
            y: waypoint.y - agent.position.y,
            z: waypoint.z - agent.position.z
        };
        const remaining = Math.hypot(toWaypoint.x, toWaypoint.y, toWaypoint.z);
        if (final && remaining <= agent.stoppingDistance) {
            agent.velocity = { x: 0, y: 0, z: 0 };
            agent.status = path.status === 'partial' ? 'partial-arrival' : 'arrived';
            return false;
        }
        if (remaining <= EPSILON) return false;
        const desiredSpeed = final
            ? Math.min(agent.speed, Math.max(0, remaining - agent.stoppingDistance) / deltaTime)
            : agent.speed;
        let desired = {
            x: toWaypoint.x / remaining * desiredSpeed,
            y: toWaypoint.y / remaining * desiredSpeed,
            z: toWaypoint.z / remaining * desiredSpeed
        };
        desired = this._avoidance(agent, desired, snapshots);
        const change = {
            x: desired.x - agent.velocity.x,
            y: desired.y - agent.velocity.y,
            z: desired.z - agent.velocity.z
        };
        const changeLength = Math.hypot(change.x, change.y, change.z);
        const maximumChange = agent.acceleration * deltaTime;
        if (changeLength > maximumChange && changeLength > EPSILON) {
            const scale = maximumChange / changeLength;
            change.x *= scale;
            change.y *= scale;
            change.z *= scale;
        }
        agent.velocity = {
            x: agent.velocity.x + change.x,
            y: agent.velocity.y + change.y,
            z: agent.velocity.z + change.z
        };
        const before = { ...agent.position };
        const displacement = {
            x: agent.velocity.x * deltaTime,
            y: agent.velocity.y * deltaTime,
            z: agent.velocity.z * deltaTime
        };
        const result = this.moveAgent?.(agent.id, {
            position: { ...agent.position },
            velocity: { ...agent.velocity },
            desiredVelocity: desired,
            displacement,
            deltaTime,
            meshId: agent.meshId,
            pathId: path.pathId,
            authority: clonePlain(agent.authority, null)
        });
        if (result?.position) agent.position = vector(result.position, agent.position);
        else if (result !== false) {
            agent.position = {
                x: agent.position.x + displacement.x,
                y: agent.position.y + displacement.y,
                z: agent.position.z + displacement.z
            };
        }
        if (result?.velocity) agent.velocity = vector(result.velocity, agent.velocity);
        const moved = distance(before, agent.position);
        const expected = Math.hypot(displacement.x, displacement.y, displacement.z);
        if (expected > agent.stuckDistancePerSecond * deltaTime
            && moved < agent.stuckDistancePerSecond * deltaTime) {
            agent.stuckTime += deltaTime;
        } else {
            agent.stuckTime = 0;
        }
        if (agent.stuckTime >= agent.stuckSeconds) {
            agent.stuckTime = 0;
            this._invalidatePath(agent, 'stuck');
            agent.status = 'stuck';
            this.stats.stuckEvents++;
            this.onDiagnostic?.({
                type: 'agent-stuck',
                agentId: agent.id,
                meshId: agent.meshId,
                position: { ...agent.position }
            });
        }
        return moved > EPSILON;
    }

    step(deltaTime) {
        const dt = finite(deltaTime, 0, 0, this.limits.maxDeltaTime);
        this.clock += dt;
        this.stats.steps++;
        const ordered = [...this.agents.values()].sort((a, b) => compareIds(a.id, b.id));
        if (!ordered.length || dt <= 0) {
            return { processed: 0, simulated: 0, observers: 0, repaths: 0, deferredRepaths: 0 };
        }
        for (const agent of ordered) this._refreshPose(agent);
        const snapshots = ordered.map((agent) => ({
            id: agent.id,
            meshId: agent.meshId,
            position: { ...agent.position },
            radius: agent.radius
        }));
        const count = Math.min(
            ordered.length,
            integer(this.limits.agentsPerStep, NAVIGATION_AGENT_LIMITS.agentsPerStep,
                1, NAVIGATION_AGENT_LIMITS.maxAgents)
        );
        const start = this.cursor % ordered.length;
        let simulated = 0;
        let observers = 0;
        let repaths = 0;
        let deferredRepaths = 0;
        for (let offset = 0; offset < count; offset++) {
            const agent = ordered[(start + offset) % ordered.length];
            if (this.clock + EPSILON < agent.nextUpdateAt) continue;
            agent.nextUpdateAt = this.clock + 1 / agent.updateRateHz;
            const epoch = this.getAuthorityEpoch?.(agent.id, agent.authority) ?? null;
            if (epoch !== agent.authorityEpoch) {
                agent.authorityEpoch = epoch;
                agent.presentation = null;
                agent.presentationEpoch = null;
                agent.presentationSequence = null;
                this._invalidatePath(agent, 'authority-changed');
            }
            if (!agent.enabled) {
                agent.status = 'disabled';
                continue;
            }
            if (!this._canSimulate(agent)) {
                agent.status = 'observer';
                observers++;
                this.stats.observerAgents++;
                continue;
            }
            simulated++;
            this.stats.simulatedAgents++;
            if (!agent.destination) {
                agent.status = agent.sleepWhenIdle ? 'sleeping' : 'idle';
                agent.velocity = { x: 0, y: 0, z: 0 };
                continue;
            }
            if (this._needsPlan(agent)) {
                if (repaths >= this.limits.maxRepathsPerStep || this.clock < agent.nextRepathAt) {
                    agent.status = 'waiting-for-path';
                    deferredRepaths++;
                    this.stats.deferredRepaths++;
                    continue;
                }
                this._plan(agent);
                repaths++;
            }
            this._move(agent, dt, snapshots);
        }
        this.cursor = (start + count) % ordered.length;
        return { processed: count, simulated, observers, repaths, deferredRepaths };
    }

    applyAuthoritativeSnapshot(agentId, snapshot, receivedAt = this.clock) {
        const agent = this.agents.get(String(agentId));
        if (!agent || !snapshot?.position) return false;
        const epoch = nonNegativeSafeInteger(snapshot.authorityEpoch ?? snapshot.epoch);
        const sequence = nonNegativeSafeInteger(
            snapshot.sequence ?? snapshot.revision ?? snapshot.tick
        );
        if (epoch === null || sequence === null) return false;
        if (agent.authorityEpoch !== null && agent.authorityEpoch !== epoch) return false;
        if (agent.presentationEpoch !== null) {
            if (epoch < agent.presentationEpoch) return false;
            if (epoch === agent.presentationEpoch
                && sequence <= agent.presentationSequence) return false;
        }
        const previousTime = finite(agent.presentation?.next?.time, -Infinity);
        const next = {
            position: vector(snapshot.position),
            velocity: vector(snapshot.velocity),
            status: String(snapshot.status || 'observer'),
            time: Math.max(previousTime, finite(receivedAt, this.clock))
        };
        agent.presentation = {
            previous: agent.presentation?.next || {
                position: { ...agent.position }, velocity: { ...agent.velocity },
                status: agent.status, time: next.time
            },
            next
        };
        agent.presentationEpoch = epoch;
        agent.presentationSequence = sequence;
        return true;
    }

    syncAuthorityEpoch(agentId, rawEpoch) {
        const agent = this.agents.get(String(agentId));
        const epoch = nonNegativeSafeInteger(rawEpoch);
        if (!agent || epoch === null) return false;
        if (agent.authorityEpoch === epoch) return true;
        agent.authorityEpoch = epoch;
        agent.presentation = null;
        agent.presentationEpoch = null;
        agent.presentationSequence = null;
        this._invalidatePath(agent, 'authority-changed');
        return true;
    }

    getPresentationState(agentId, alpha = 1) {
        const agent = this.agents.get(String(agentId));
        if (!agent) return null;
        if (!agent.presentation) return this.getState(agent.id);
        const amount = finite(alpha, 1, 0, 1);
        const { previous, next } = agent.presentation;
        return {
            id: agent.id,
            position: {
                x: previous.position.x + (next.position.x - previous.position.x) * amount,
                y: previous.position.y + (next.position.y - previous.position.y) * amount,
                z: previous.position.z + (next.position.z - previous.position.z) * amount
            },
            velocity: { ...next.velocity },
            status: next.status,
            authoritative: false
        };
    }

    getState(agentId) {
        const agent = this.agents.get(String(agentId));
        if (!agent) return null;
        return clonePlain({
            id: agent.id,
            meshId: agent.meshId,
            enabled: agent.enabled,
            position: agent.position,
            velocity: agent.velocity,
            destination: agent.destination,
            status: agent.status,
            pathId: agent.path?.pathId || null,
            pathStatus: agent.path?.status || null,
            pathIndex: agent.pathIndex,
            pathLifetime: agent.path ? {
                navHash: agent.path.navHash,
                generation: agent.path.generation,
                obstacleRevision: agent.path.obstacleRevision
            } : null,
            authority: agent.authority,
            metadata: agent.metadata,
            revision: agent.revision
        }, null);
    }

    serializeConfiguration(ownerToken) {
        return {
            version: 1,
            agents: [...this.agents.values()]
                .filter((agent) => agent.ownerToken === ownerToken)
                .sort((a, b) => compareIds(a.id, b.id))
                .map((agent) => ({
                    id: agent.id,
                    meshId: agent.meshId,
                    enabled: agent.enabled,
                    destination: clonePlain(agent.destination, null),
                    speed: agent.speed,
                    acceleration: agent.acceleration,
                    radius: agent.radius,
                    stoppingDistance: agent.stoppingDistance,
                    waypointDistance: agent.waypointDistance,
                    repathDistance: agent.repathDistance,
                    repathInterval: agent.repathInterval,
                    avoidanceRange: agent.avoidanceRange,
                    avoidanceWeight: agent.avoidanceWeight,
                    stuckSeconds: agent.stuckSeconds,
                    stuckDistancePerSecond: agent.stuckDistancePerSecond,
                    updateRateHz: agent.updateRateHz,
                    sleepWhenIdle: agent.sleepWhenIdle,
                    areaCosts: clonePlain(agent.areaCosts, {}),
                    authority: clonePlain(agent.authority, null),
                    metadata: clonePlain(agent.metadata, {})
                }))
        };
    }

    getStats() {
        return clonePlain({
            version: 1,
            ...this.stats,
            agentCount: this.agents.size,
            cursor: this.cursor,
            limits: { ...this.limits }
        }, {});
    }

    destroy() {
        this.agents.clear();
        this.cursor = 0;
    }
}
