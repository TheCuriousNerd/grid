import * as THREE from 'three';
import {
    SpatialMath,
    SpatialQueryService,
    normalizeSpatialShape
} from './SpatialQueryService.js';

const EPSILON = 1e-7;
const QUERY_CAPABILITIES = new WeakMap();
const EVENT_PARTICIPANTS = new WeakMap();

export const PHYSICS_LIMITS = Object.freeze({
    maxBodies: 512,
    maxCollidersPerBody: 16,
    maxJoints: 512,
    maxEvents: 1024,
    maxCatchUpSteps: 8,
    maxConstraintIterations: 8
});

function finite(value, fallback = 0) {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
}

function boundedInteger(value, fallback, min, max) {
    return Math.trunc(THREE.MathUtils.clamp(finite(value, fallback), min, max));
}

function plain(value, fallback = {}) {
    try {
        return value == null ? fallback : JSON.parse(JSON.stringify(value));
    } catch {
        return fallback;
    }
}

function vec(value, fallback = null) {
    return SpatialMath.vector(value, fallback);
}

function quat(value) {
    return SpatialMath.quaternion(value);
}

function vectorRecord(value) {
    return { x: value.x, y: value.y, z: value.z };
}

function quaternionRecord(value) {
    return { x: value.x, y: value.y, z: value.z, w: value.w };
}

function normalizeLocks(value = {}) {
    const source = value && typeof value === 'object' ? value : {};
    const translation = source.translation || source.lockTranslation || {};
    const rotation = source.rotation || source.lockRotation || {};
    return {
        translation: {
            x: translation === true || translation.x === true,
            y: translation === true || translation.y === true,
            z: translation === true || translation.z === true
        },
        rotation: {
            x: rotation === true || rotation.x === true,
            y: rotation === true || rotation.y === true,
            z: rotation === true || rotation.z === true
        }
    };
}

function normalizeMaterial(value = {}) {
    return {
        friction: THREE.MathUtils.clamp(finite(value.friction, 0.5), 0, 4),
        restitution: THREE.MathUtils.clamp(finite(value.restitution, 0), 0, 1)
    };
}

function normalizeBodyType(value) {
    return ['static', 'kinematic', 'dynamic'].includes(value) ? value : 'static';
}

function normalizeColliderList(config) {
    const source = Array.isArray(config.colliders) && config.colliders.length
        ? config.colliders
        : [{
            id: 'main',
            shape: config.shape || { type: 'box', halfExtents: { x: 0.5, y: 0.5, z: 0.5 } },
            position: config.colliderPosition,
            rotation: config.colliderRotation,
            trigger: config.trigger,
            layers: config.layers,
            mask: config.mask,
            metadata: config.metadata
        }];
    if (source.length > PHYSICS_LIMITS.maxCollidersPerBody) {
        throw new Error(`A body may have at most ${PHYSICS_LIMITS.maxCollidersPerBody} colliders`);
    }
    const ids = new Set();
    return source.map((entry, index) => {
        const id = String(entry?.id || `collider-${index}`);
        if (ids.has(id)) throw new Error(`Duplicate collider id '${id}'`);
        ids.add(id);
        return {
            id,
            shape: normalizeSpatialShape(entry?.shape || entry || {}),
            localPosition: vec(entry?.position || entry?.offset),
            localRotation: quat(entry?.rotation || entry?.quaternion),
            scale: vec(entry?.scale, { x: 1, y: 1, z: 1 }),
            enabled: entry?.enabled !== false,
            trigger: entry?.trigger === true || entry?.sensor === true,
            layers: Math.trunc(finite(entry?.layers ?? entry?.layer ?? config.layers, 1)) & 0xffff,
            mask: Math.trunc(finite(entry?.mask ?? config.mask, 0xffff)) & 0xffff,
            metadata: {
                ...plain(config.metadata || {}),
                ...plain(entry?.metadata || {})
            }
        };
    });
}

function colliderTransform(body, collider) {
    const rotation = body.rotation.clone().multiply(collider.localRotation);
    const position = collider.localPosition.clone().applyQuaternion(body.rotation).add(body.position);
    return { position, rotation, scale: collider.scale };
}

function stablePair(a, b) {
    return JSON.stringify(a < b ? [a, b] : [b, a]);
}

function pairIncludes(key, proxyId) {
    try {
        const pair = JSON.parse(key);
        return Array.isArray(pair) && pair.includes(proxyId);
    } catch {
        return false;
    }
}

function eventHistoryKey(kind, pairKey) {
    return JSON.stringify([kind, pairKey]);
}

function eventHistoryIncludesProxy(historyKey, proxyId) {
    try {
        const [, pairKey] = JSON.parse(historyKey);
        return pairIncludes(pairKey, proxyId);
    } catch {
        return false;
    }
}

function eventParticipants(detail) {
    return EVENT_PARTICIPANTS.get(detail) || [];
}

function eventOwners(detail) {
    return eventParticipants(detail).map((participant) => participant.ownerToken);
}

function sameEventParticipants(left, right) {
    const a = eventParticipants(left);
    const b = eventParticipants(right);
    if (a.length !== b.length) return false;
    return a.every((participant) => b.some((candidate) =>
        candidate.proxyId === participant.proxyId
        && candidate.ownerToken === participant.ownerToken));
}

function aabbContact(a, b) {
    const overlapX = Math.min(a.max.x, b.max.x) - Math.max(a.min.x, b.min.x);
    const overlapY = Math.min(a.max.y, b.max.y) - Math.max(a.min.y, b.min.y);
    const overlapZ = Math.min(a.max.z, b.max.z) - Math.max(a.min.z, b.min.z);
    if (overlapX <= 0 || overlapY <= 0 || overlapZ <= 0) return null;
    const centerA = a.getCenter(new THREE.Vector3());
    const centerB = b.getCenter(new THREE.Vector3());
    const overlaps = [overlapX, overlapY, overlapZ];
    const axis = overlaps.indexOf(Math.min(...overlaps));
    const normal = new THREE.Vector3();
    if (axis === 0) normal.x = centerA.x < centerB.x ? -1 : 1;
    if (axis === 1) normal.y = centerA.y < centerB.y ? -1 : 1;
    if (axis === 2) normal.z = centerA.z < centerB.z ? -1 : 1;
    return {
        normal,
        penetration: overlaps[axis],
        point: centerA.add(centerB).multiplyScalar(0.5)
    };
}

function inverseMass(body) {
    return body?.type === 'dynamic' && !body.sleeping ? 1 / body.mass : 0;
}

function compareIds(a, b) {
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function addUnlockedTranslation(body, delta, scale) {
    if (!body) return;
    for (const axis of ['x', 'y', 'z']) {
        if (!body.locks.translation[axis]) body.position[axis] += delta[axis] * scale;
    }
}

function cloneBodyRecord(body) {
    return {
        ...body,
        position: body.position.clone(),
        rotation: body.rotation.clone(),
        velocity: body.velocity.clone(),
        angularVelocity: body.angularVelocity.clone(),
        force: body.force.clone(),
        torque: body.torque.clone(),
        material: { ...body.material },
        gravity: body.gravity?.clone?.() || null,
        locks: {
            translation: { ...body.locks.translation },
            rotation: { ...body.locks.rotation }
        },
        colliders: body.colliders,
        kinematicTarget: body.kinematicTarget ? {
            position: body.kinematicTarget.position.clone(),
            rotation: body.kinematicTarget.rotation.clone()
        } : null,
        authoredConfiguration: plain(body.authoredConfiguration)
    };
}

export class PhysicsWorld {
    constructor(options = {}) {
        this.queryService = options.queryService || new SpatialQueryService(options.queryOptions);
        QUERY_CAPABILITIES.set(this, options.queryCapability ?? null);
        this.fixedDelta = THREE.MathUtils.clamp(finite(options.fixedDelta, 1 / 60), 1 / 1000, 1);
        this.maxCatchUpSteps = boundedInteger(
            options.maxCatchUpSteps, PHYSICS_LIMITS.maxCatchUpSteps, 1, PHYSICS_LIMITS.maxCatchUpSteps);
        this.maxBodies = boundedInteger(options.maxBodies, PHYSICS_LIMITS.maxBodies, 1, PHYSICS_LIMITS.maxBodies);
        this.maxJoints = boundedInteger(options.maxJoints, PHYSICS_LIMITS.maxJoints, 0, PHYSICS_LIMITS.maxJoints);
        this.maxEvents = boundedInteger(options.maxEvents, PHYSICS_LIMITS.maxEvents, 1, PHYSICS_LIMITS.maxEvents);
        this.ownerScopedEvents = options.ownerScopedEvents === true;
        this.eventOwnerFilter = typeof options.eventOwnerFilter === 'function'
            ? options.eventOwnerFilter : null;
        this.constraintIterations = boundedInteger(
            options.constraintIterations, 4, 1, PHYSICS_LIMITS.maxConstraintIterations);
        this.gravity = vec(options.gravity, { x: 0, y: -9.81, z: 0 });
        this.accumulator = 0;
        this.tick = 0;
        this.droppedTime = 0;
        this.bodies = new Map();
        this.joints = new Map();
        this.owners = new Map();
        this.proxyOwner = Symbol('physics-world-proxies');
        this.proxyToBody = new Map();
        this.collisionEvents = [];
        this.triggerEvents = [];
        this.collisionEventsByOwner = new Map();
        this.triggerEventsByOwner = new Map();
        this.eventPairsByOwner = new Map();
        this.eventOverflow = { collision: 0, trigger: 0 };
        this.activeCollisions = new Map();
        this.activeTriggers = new Map();
        this._queryHits = [];
    }

    _trackOwner(ownerToken, kind, id) {
        if (!this.owners.has(ownerToken)) this.owners.set(ownerToken, { bodies: new Set(), joints: new Set() });
        this.owners.get(ownerToken)[kind].add(id);
    }

    createBody(ownerToken, configuration = {}) {
        if (ownerToken === null || ownerToken === undefined) throw new Error('Physics body requires an owner token');
        const id = String(configuration.id || '').trim();
        if (!id) throw new Error('Physics body requires a stable string id');
        const existing = this.bodies.get(id);
        if (existing && existing.ownerToken !== ownerToken) {
            throw new Error(`Physics body '${id}' belongs to another owner`);
        }
        if (existing) {
            this.updateBody(ownerToken, id, configuration);
            return id;
        }
        if (this.bodies.size >= this.maxBodies) {
            throw new Error(`Physics body budget exhausted (${this.maxBodies})`);
        }
        const type = normalizeBodyType(configuration.type || configuration.bodyType);
        const colliders = normalizeColliderList(configuration);
        if (type !== 'static' && colliders.some((entry) => entry.shape.type === 'mesh')) {
            throw new Error('Triangle-mesh colliders are deliberately limited to static bodies');
        }
        const body = {
            id,
            ownerToken,
            type,
            enabled: configuration.enabled !== false,
            position: vec(configuration.position),
            rotation: quat(configuration.rotation || configuration.quaternion),
            velocity: vec(configuration.velocity),
            angularVelocity: vec(configuration.angularVelocity),
            force: new THREE.Vector3(),
            torque: new THREE.Vector3(),
            mass: Math.max(EPSILON, finite(configuration.mass, 1)),
            material: normalizeMaterial(configuration.material || configuration),
            gravityScale: finite(configuration.gravityScale, 1),
            gravity: configuration.gravity ? vec(configuration.gravity) : null,
            locks: normalizeLocks(configuration.locks || configuration),
            linearDamping: THREE.MathUtils.clamp(finite(configuration.linearDamping, 0), 0, 100),
            angularDamping: THREE.MathUtils.clamp(finite(configuration.angularDamping, 0), 0, 100),
            canSleep: configuration.canSleep !== false,
            sleepThreshold: Math.max(0, finite(configuration.sleepThreshold, 0.02)),
            sleepDelay: Math.max(0, finite(configuration.sleepDelay, 0.5)),
            sleepTimer: 0,
            sleeping: configuration.startSleeping === true,
            colliders,
            kinematicTarget: null,
            authoredConfiguration: plain(configuration)
        };
        this._replaceBodyProxies(null, body);
        this.bodies.set(id, body);
        this._trackOwner(ownerToken, 'bodies', id);
        return id;
    }

    updateBody(ownerToken, id, patch = {}) {
        const body = this.bodies.get(String(id));
        if (!body || body.ownerToken !== ownerToken) return false;
        const merged = { ...body.authoredConfiguration, ...plain(patch), id: body.id };
        const nextType = normalizeBodyType(merged.type || merged.bodyType);
        const nextColliders = normalizeColliderList(merged);
        if (nextType !== 'static' && nextColliders.some((entry) => entry.shape.type === 'mesh')) {
            throw new Error('Triangle-mesh colliders are deliberately limited to static bodies');
        }
        const next = cloneBodyRecord(body);
        next.type = nextType;
        next.enabled = merged.enabled !== false;
        if (patch.position) next.position.copy(vec(patch.position));
        if (patch.rotation || patch.quaternion) next.rotation.copy(quat(patch.rotation || patch.quaternion));
        if (patch.velocity) next.velocity.copy(vec(patch.velocity));
        if (patch.angularVelocity) next.angularVelocity.copy(vec(patch.angularVelocity));
        next.mass = Math.max(EPSILON, finite(merged.mass, body.mass));
        next.material = normalizeMaterial(merged.material || merged);
        next.gravityScale = finite(merged.gravityScale, body.gravityScale);
        next.gravity = merged.gravity ? vec(merged.gravity) : null;
        next.locks = normalizeLocks(merged.locks || merged);
        next.linearDamping = THREE.MathUtils.clamp(finite(merged.linearDamping, body.linearDamping), 0, 100);
        next.angularDamping = THREE.MathUtils.clamp(finite(merged.angularDamping, body.angularDamping), 0, 100);
        next.canSleep = merged.canSleep !== false;
        next.sleepThreshold = Math.max(0, finite(merged.sleepThreshold, body.sleepThreshold));
        next.sleepDelay = Math.max(0, finite(merged.sleepDelay, body.sleepDelay));
        next.colliders = nextColliders;
        next.authoredConfiguration = merged;
        next.sleeping = false;
        next.sleepTimer = 0;
        this._replaceBodyProxies(body, next);
        this.bodies.set(body.id, next);
        return true;
    }

    removeBody(ownerToken, id) {
        const body = this.bodies.get(String(id));
        if (!body || body.ownerToken !== ownerToken) return false;
        for (const joint of [...this.joints.values()]) {
            if (joint.bodyA === body.id || joint.bodyB === body.id) {
                this.removeJoint(joint.ownerToken, joint.id);
            }
        }
        this._removeBodyProxies(body);
        this.bodies.delete(body.id);
        const owned = this.owners.get(ownerToken);
        owned?.bodies.delete(body.id);
        if (owned && !owned.bodies.size && !owned.joints.size) this.owners.delete(ownerToken);
        return true;
    }

    unregisterOwner(ownerToken, { clearEvents = true } = {}) {
        const owned = this.owners.get(ownerToken);
        let removed = 0;
        for (const id of [...(owned?.joints || [])]) removed += Number(this.removeJoint(ownerToken, id));
        for (const id of [...(owned?.bodies || [])]) removed += Number(this.removeBody(ownerToken, id));
        if (clearEvents) this.clearOwnerEvents(ownerToken);
        return removed;
    }

    clearOwnerEvents(ownerToken) {
        const collision = this.collisionEventsByOwner.get(ownerToken)?.length || 0;
        const trigger = this.triggerEventsByOwner.get(ownerToken)?.length || 0;
        this.collisionEventsByOwner.delete(ownerToken);
        this.triggerEventsByOwner.delete(ownerToken);
        this.eventPairsByOwner.delete(ownerToken);
        return collision + trigger;
    }

    _discardOwnerProxyEvents(ownerToken, proxyId, preservedHistory = new Set()) {
        const id = String(proxyId);
        let discarded = 0;
        for (const [kind, queues] of [
            ['collision', this.collisionEventsByOwner],
            ['trigger', this.triggerEventsByOwner]
        ]) {
            const queue = queues.get(ownerToken);
            if (!queue) continue;
            const retained = queue.filter((event) =>
                preservedHistory.has(eventHistoryKey(kind, event.key))
                || (event.proxyA !== id && event.proxyB !== id));
            discarded += queue.length - retained.length;
            if (retained.length) queues.set(ownerToken, retained);
            else queues.delete(ownerToken);
        }
        const knownPairs = this.eventPairsByOwner.get(ownerToken);
        if (knownPairs) {
            for (const historyKey of [...knownPairs]) {
                if (!preservedHistory.has(historyKey)
                    && eventHistoryIncludesProxy(historyKey, id)) knownPairs.delete(historyKey);
            }
            if (!knownPairs.size) this.eventPairsByOwner.delete(ownerToken);
        }
        return discarded;
    }

    endProxyPairs(proxyId, departingOwnerToken = undefined) {
        const id = String(proxyId);
        let ended = 0;
        const matchingPairs = [
            ...[...this.activeCollisions].map(([key, detail]) => ({
                kind: 'collision', key, detail
            })),
            ...[...this.activeTriggers].map(([key, detail]) => ({
                kind: 'trigger', key, detail
            }))
        ].filter(({ detail }) => eventParticipants(detail)
            .some((participant) => participant.proxyId === id));
        if (departingOwnerToken !== undefined) {
            const knownPairs = this.eventPairsByOwner.get(departingOwnerToken);
            const preservedHistory = new Set(matchingPairs
                .filter(({ detail }) => eventParticipants(detail).some((participant) =>
                    participant.proxyId !== id
                    && participant.ownerToken === departingOwnerToken))
                .map(({ kind, key }) => eventHistoryKey(kind, key))
                .filter((historyKey) => knownPairs?.has(historyKey)));
            this._discardOwnerProxyEvents(departingOwnerToken, id, preservedHistory);
        }
        for (const [kind, pairs] of [
            ['collision', this.activeCollisions],
            ['trigger', this.activeTriggers]
        ]) {
            for (const [key, detail] of [...pairs]) {
                const participants = eventParticipants(detail);
                if (!participants.some((participant) => participant.proxyId === id)) continue;
                pairs.delete(key);
                const survivingParticipants = participants
                    .filter((participant) => participant.proxyId !== id);
                const survivingOwners = new Set(
                    survivingParticipants.map((participant) => participant.ownerToken));
                this._queueEvent(
                    kind,
                    { type: 'end', ...detail, tick: this.tick },
                    survivingOwners,
                    participants
                );
                ended++;
            }
        }
        return ended;
    }

    _proxyId(body, collider) {
        return `physics:${body.id}:${collider.id}`;
    }

    _bodyProxyDescriptors(body) {
        if (!body) return [];
        return body.colliders.map((collider) => ({
            id: this._proxyId(body, collider),
            shape: collider.shape,
            transform: colliderTransform(body, collider),
            enabled: body.enabled && collider.enabled,
            trigger: collider.trigger,
            layers: collider.layers,
            mask: collider.mask,
            metadata: {
                ...collider.metadata,
                bodyId: body.id,
                colliderId: collider.id,
                bodyType: body.type
            }
        }));
    }

    _validateBodyProxyTransaction(previousBody, nextBody, nextDescriptors) {
        const previousIds = new Set(this._bodyProxyDescriptors(previousBody).map((entry) => entry.id));
        let removable = 0;
        for (const id of previousIds) {
            if (this.queryService.proxies.get(id)?.ownerToken === this.proxyOwner) removable++;
        }
        for (const descriptor of nextDescriptors) {
            const existing = this.queryService.proxies.get(descriptor.id);
            if (existing && existing.ownerToken !== this.proxyOwner) {
                throw new Error(`Spatial proxy '${descriptor.id}' belongs to another owner`);
            }
            const mappedBodyId = this.proxyToBody.get(descriptor.id);
            if (existing && !previousIds.has(descriptor.id)
                && mappedBodyId !== nextBody.id) {
                throw new Error(`Spatial proxy '${descriptor.id}' is already used by body '${mappedBodyId || 'unknown'}'`);
            }
        }
        const projected = this.queryService.proxies.size - removable + nextDescriptors.length;
        if (projected > this.queryService.maxProxies) {
            throw new Error(`Spatial proxy budget exhausted (${this.queryService.maxProxies})`);
        }
    }

    _replaceBodyProxies(previousBody, nextBody) {
        const previousDescriptors = this._bodyProxyDescriptors(previousBody);
        const nextDescriptors = this._bodyProxyDescriptors(nextBody);
        this._validateBodyProxyTransaction(previousBody, nextBody, nextDescriptors);
        const registered = [];
        try {
            for (const descriptor of previousDescriptors) {
                this.queryService.unregisterProxy(this.proxyOwner, descriptor.id);
                this.proxyToBody.delete(descriptor.id);
            }
            for (const descriptor of nextDescriptors) {
                this.queryService.registerProxy(this.proxyOwner, descriptor);
                this.proxyToBody.set(descriptor.id, nextBody.id);
                registered.push(descriptor.id);
            }
        } catch (error) {
            for (const id of registered.reverse()) {
                this.queryService.unregisterProxy(this.proxyOwner, id);
                this.proxyToBody.delete(id);
            }
            try {
                for (const descriptor of previousDescriptors) {
                    this.queryService.registerProxy(this.proxyOwner, descriptor);
                    this.proxyToBody.set(descriptor.id, previousBody.id);
                }
            } catch (rollbackError) {
                throw new AggregateError(
                    [error, rollbackError],
                    `Could not restore physics proxies for body '${nextBody.id}'`
                );
            }
            throw error;
        }
        const nextIds = new Set(nextDescriptors.map((descriptor) => descriptor.id));
        for (const descriptor of previousDescriptors) {
            if (!nextIds.has(descriptor.id)) {
                this.endProxyPairs(descriptor.id, previousBody?.ownerToken);
            }
        }
    }

    _syncBodyProxies(body, create = false) {
        for (const descriptor of this._bodyProxyDescriptors(body)) {
            const proxyId = descriptor.id;
            if (create || !this.queryService.updateProxy(this.proxyOwner, proxyId, descriptor)) {
                this.queryService.registerProxy(this.proxyOwner, descriptor);
            }
            this.proxyToBody.set(proxyId, body.id);
        }
    }

    _removeBodyProxies(body) {
        for (const collider of body.colliders) {
            const proxyId = this._proxyId(body, collider);
            this.endProxyPairs(proxyId, body.ownerToken);
            this.queryService.unregisterProxy(this.proxyOwner, proxyId);
            this.proxyToBody.delete(proxyId);
        }
    }

    getBodyState(id) {
        const body = this.bodies.get(String(id));
        if (!body) return null;
        return {
            id: body.id,
            type: body.type,
            enabled: body.enabled,
            position: vectorRecord(body.position),
            rotation: quaternionRecord(body.rotation),
            velocity: vectorRecord(body.velocity),
            angularVelocity: vectorRecord(body.angularVelocity),
            sleeping: body.sleeping
        };
    }

    setBodyTransform(id, { position, rotation, quaternion, resetVelocity = false } = {}) {
        const body = this.bodies.get(String(id));
        if (!body) return false;
        if (position) body.position.copy(vec(position));
        if (rotation || quaternion) body.rotation.copy(quat(rotation || quaternion));
        if (resetVelocity) {
            body.velocity.set(0, 0, 0);
            body.angularVelocity.set(0, 0, 0);
        }
        this.wakeBody(id);
        this._syncBodyProxies(body);
        return true;
    }

    setKinematicTarget(id, target = {}) {
        const body = this.bodies.get(String(id));
        if (!body || body.type !== 'kinematic') return false;
        body.kinematicTarget = {
            position: target.position ? vec(target.position) : body.position.clone(),
            rotation: target.rotation || target.quaternion
                ? quat(target.rotation || target.quaternion) : body.rotation.clone()
        };
        return true;
    }

    applyForce(id, value) {
        const body = this.bodies.get(String(id));
        if (!body || body.type !== 'dynamic') return false;
        body.force.add(vec(value));
        this.wakeBody(id);
        return true;
    }

    applyImpulse(id, value) {
        const body = this.bodies.get(String(id));
        if (!body || body.type !== 'dynamic') return false;
        body.velocity.addScaledVector(vec(value), 1 / body.mass);
        this.wakeBody(id);
        return true;
    }

    wakeBody(id) {
        const body = this.bodies.get(String(id));
        if (!body) return false;
        body.sleeping = false;
        body.sleepTimer = 0;
        return true;
    }

    createJoint(ownerToken, configuration = {}) {
        if (ownerToken === null || ownerToken === undefined) throw new Error('Physics joint requires an owner token');
        const id = String(configuration.id || '').trim();
        if (!id) throw new Error('Physics joint requires a stable string id');
        const existing = this.joints.get(id);
        if (existing && existing.ownerToken !== ownerToken) {
            throw new Error(`Physics joint '${id}' belongs to another owner`);
        }
        if (!existing && this.joints.size >= this.maxJoints) {
            throw new Error(`Physics joint budget exhausted (${this.maxJoints})`);
        }
        const bodyA = this.bodies.get(String(configuration.bodyA));
        const bodyB = this.bodies.get(String(configuration.bodyB));
        if (!bodyA || !bodyB || bodyA === bodyB) throw new Error('Physics joint requires two existing bodies');
        const type = ['fixed', 'distance', 'ball', 'hinge', 'prismatic'].includes(configuration.type)
            ? configuration.type : 'fixed';
        const anchorA = vec(configuration.anchorA);
        const anchorB = vec(configuration.anchorB);
        const worldA = anchorA.clone().applyQuaternion(bodyA.rotation).add(bodyA.position);
        const worldB = anchorB.clone().applyQuaternion(bodyB.rotation).add(bodyB.position);
        const joint = {
            id,
            ownerToken,
            type,
            bodyA: bodyA.id,
            bodyB: bodyB.id,
            anchorA,
            anchorB,
            axis: vec(configuration.axis, { x: 1, y: 0, z: 0 }).normalize(),
            restLength: Math.max(0, finite(configuration.restLength, worldA.distanceTo(worldB))),
            stiffness: THREE.MathUtils.clamp(finite(configuration.stiffness, 1), 0, 1),
            relativeOffset: bodyB.position.clone().sub(bodyA.position)
                .applyQuaternion(bodyA.rotation.clone().invert()),
            relativeRotation: bodyA.rotation.clone().invert().multiply(bodyB.rotation),
            authoredConfiguration: plain(configuration)
        };
        this.joints.set(id, joint);
        this._trackOwner(ownerToken, 'joints', id);
        this.wakeBody(bodyA.id);
        this.wakeBody(bodyB.id);
        return id;
    }

    removeJoint(ownerToken, id) {
        const joint = this.joints.get(String(id));
        if (!joint || joint.ownerToken !== ownerToken) return false;
        this.joints.delete(joint.id);
        const owned = this.owners.get(ownerToken);
        owned?.joints.delete(joint.id);
        if (owned && !owned.bodies.size && !owned.joints.size) this.owners.delete(ownerToken);
        return true;
    }

    _applyPositionCorrection(a, b, correction) {
        const invA = inverseMass(a);
        const invB = inverseMass(b);
        const total = invA + invB;
        if (total <= EPSILON) return;
        if (invA) addUnlockedTranslation(a, correction, invA / total);
        if (invB) addUnlockedTranslation(b, correction, -invB / total);
        if (invA) this.wakeBody(a.id);
        if (invB) this.wakeBody(b.id);
    }

    _solveJoint(joint) {
        const a = this.bodies.get(joint.bodyA);
        const b = this.bodies.get(joint.bodyB);
        if (!a?.enabled || !b?.enabled) return;
        if (joint.type === 'fixed') {
            const desired = joint.relativeOffset.clone().applyQuaternion(a.rotation).add(a.position);
            this._applyPositionCorrection(a, b,
                b.position.clone().sub(desired).multiplyScalar(joint.stiffness));
            if (b.type === 'dynamic') {
                const desiredRotation = a.rotation.clone().multiply(joint.relativeRotation);
                b.rotation.slerp(desiredRotation, joint.stiffness);
            }
            return;
        }
        const worldA = joint.anchorA.clone().applyQuaternion(a.rotation).add(a.position);
        const worldB = joint.anchorB.clone().applyQuaternion(b.rotation).add(b.position);
        const delta = worldB.clone().sub(worldA);
        let correction = delta;
        if (joint.type === 'distance') {
            const length = delta.length();
            if (length <= EPSILON) return;
            correction = delta.multiplyScalar((length - joint.restLength) / length);
        } else if (joint.type === 'prismatic') {
            const axis = joint.axis.clone().applyQuaternion(a.rotation).normalize();
            correction = delta.sub(axis.multiplyScalar(delta.dot(axis)));
        }
        this._applyPositionCorrection(a, b, correction.multiplyScalar(joint.stiffness));
    }

    _integrateBody(body, dt) {
        if (!body.enabled || body.type === 'static') return;
        if (body.type === 'kinematic') {
            if (!body.kinematicTarget) {
                body.velocity.set(0, 0, 0);
                body.angularVelocity.set(0, 0, 0);
                return;
            }
            body.velocity.copy(body.kinematicTarget.position).sub(body.position).multiplyScalar(1 / dt);
            body.position.copy(body.kinematicTarget.position);
            body.rotation.copy(body.kinematicTarget.rotation);
            body.kinematicTarget = null;
            return;
        }
        if (body.sleeping) return;
        const gravity = body.gravity || this.gravity;
        body.velocity.addScaledVector(gravity, body.gravityScale * dt);
        body.velocity.addScaledVector(body.force, dt / body.mass);
        body.angularVelocity.addScaledVector(body.torque, dt / body.mass);
        body.force.set(0, 0, 0);
        body.torque.set(0, 0, 0);
        body.velocity.multiplyScalar(Math.exp(-body.linearDamping * dt));
        body.angularVelocity.multiplyScalar(Math.exp(-body.angularDamping * dt));
        for (const axis of ['x', 'y', 'z']) {
            if (body.locks.translation[axis]) body.velocity[axis] = 0;
            if (body.locks.rotation[axis]) body.angularVelocity[axis] = 0;
        }
        body.position.addScaledVector(body.velocity, dt);
        const angularSpeed = body.angularVelocity.length();
        if (angularSpeed > EPSILON) {
            const deltaRotation = new THREE.Quaternion().setFromAxisAngle(
                body.angularVelocity.clone().multiplyScalar(1 / angularSpeed), angularSpeed * dt);
            body.rotation.multiply(deltaRotation).normalize();
        }
    }

    _queryCollider(body, collider) {
        const transform = colliderTransform(body, collider);
        const shape = SpatialMath.worldShape(collider.shape, transform);
        const options = {
            triggers: 'include',
            layers: collider.layers,
            mask: collider.mask,
            maxResults: this.queryService.maxResults,
            excludeProxyIds: new Set(body.colliders.map((entry) => this._proxyId(body, entry))),
            activeLayerOnly: false,
            internalCapability: QUERY_CAPABILITIES.get(this)
        };
        if (shape.type === 'sphere') {
            return this.queryService.overlapSphere({ ...options, center: shape.center, radius: shape.radius }, this._queryHits);
        }
        if (shape.type === 'capsule') {
            return this.queryService.overlapCapsule({ ...options, a: shape.a, b: shape.b, radius: shape.radius }, this._queryHits);
        }
        if (shape.type === 'box') {
            return this.queryService.overlapBox({
                ...options, position: shape.center, rotation: shape.rotation,
                halfExtents: shape.halfExtents
            }, this._queryHits);
        }
        return this.queryService._overlapShape(shape, options, this._queryHits);
    }

    _queueEvent(kind, event, owners = null, participants = null) {
        if (this.ownerScopedEvents) {
            const queues = kind === 'trigger'
                ? this.triggerEventsByOwner : this.collisionEventsByOwner;
            let queued = false;
            let overflowed = false;
            for (const ownerToken of new Set(owners || [])) {
                if (ownerToken === null || ownerToken === undefined) continue;
                const knownPairs = this.eventPairsByOwner.get(ownerToken);
                const historyKey = eventHistoryKey(kind, event?.key);
                const knownEnd = event?.type === 'end' && knownPairs?.has(historyKey);
                const publiclyVisible = !this.eventOwnerFilter
                    || this.eventOwnerFilter(ownerToken, event, participants) === true;
                if (!publiclyVisible && !knownEnd) continue;
                if (!queues.has(ownerToken)) queues.set(ownerToken, []);
                const queue = queues.get(ownerToken);
                if (queue.length >= this.maxEvents) {
                    overflowed = true;
                    if (event?.type === 'end') {
                        knownPairs?.delete(historyKey);
                        if (!knownPairs?.size) this.eventPairsByOwner.delete(ownerToken);
                    }
                    continue;
                }
                const queuedEvent = publiclyVisible ? event : {
                    type: 'end',
                    key: event.key,
                    proxyA: event.proxyA,
                    proxyB: event.proxyB,
                    bodyA: event.bodyA,
                    bodyB: event.bodyB,
                    tick: event.tick
                };
                queue.push(plain(queuedEvent));
                if (event?.type === 'start') {
                    if (!this.eventPairsByOwner.has(ownerToken)) {
                        this.eventPairsByOwner.set(ownerToken, new Set());
                    }
                    this.eventPairsByOwner.get(ownerToken).add(historyKey);
                } else if (event?.type === 'end') {
                    knownPairs?.delete(historyKey);
                    if (!knownPairs?.size) this.eventPairsByOwner.delete(ownerToken);
                }
                queued = true;
            }
            if (overflowed) this.eventOverflow[kind]++;
            return queued;
        }
        const queue = kind === 'trigger' ? this.triggerEvents : this.collisionEvents;
        if (queue.length >= this.maxEvents) {
            this.eventOverflow[kind]++;
            return false;
        }
        queue.push(event);
        return true;
    }

    _resolveCollision(bodyA, colliderA, proxyB, bodyB) {
        if (bodyA.type !== 'dynamic' && bodyB?.type !== 'dynamic') return null;
        const proxyA = this.queryService.proxies.get(this._proxyId(bodyA, colliderA));
        if (!proxyA || !proxyB) return null;
        const contact = aabbContact(proxyA.aabb, proxyB.aabb);
        if (!contact) return null;
        const initialRelativeVelocity = bodyA.velocity.clone()
            .sub(bodyB?.velocity || new THREE.Vector3());
        if (bodyA.sleeping && bodyB?.type === 'dynamic' && !bodyB.sleeping
            && initialRelativeVelocity.lengthSq() > bodyA.sleepThreshold ** 2) {
            this.wakeBody(bodyA.id);
        }
        if (bodyB?.sleeping && bodyA.type === 'dynamic' && !bodyA.sleeping
            && initialRelativeVelocity.lengthSq() > bodyB.sleepThreshold ** 2) {
            this.wakeBody(bodyB.id);
        }
        const invA = inverseMass(bodyA);
        const invB = inverseMass(bodyB);
        const total = invA + invB;
        if (total <= EPSILON) return contact;
        if (invA) addUnlockedTranslation(bodyA, contact.normal, contact.penetration * invA / total);
        if (invB) addUnlockedTranslation(bodyB, contact.normal, -contact.penetration * invB / total);

        const relativeVelocity = bodyA.velocity.clone().sub(bodyB?.velocity || new THREE.Vector3());
        const separatingVelocity = relativeVelocity.dot(contact.normal);
        if (separatingVelocity < 0) {
            const restitution = Math.max(
                bodyA.material.restitution, bodyB?.material?.restitution || 0);
            const impulse = -(1 + restitution) * separatingVelocity / total;
            if (invA) bodyA.velocity.addScaledVector(contact.normal, impulse * invA);
            if (invB) bodyB.velocity.addScaledVector(contact.normal, -impulse * invB);
            const tangent = relativeVelocity.sub(
                contact.normal.clone().multiplyScalar(separatingVelocity));
            if (tangent.lengthSq() > EPSILON) {
                tangent.normalize();
                const friction = Math.sqrt(
                    bodyA.material.friction * (bodyB?.material?.friction ?? 0.5));
                const frictionImpulse = Math.min(Math.abs(impulse) * friction,
                    Math.abs(relativeVelocity.dot(tangent)) / total);
                if (invA) bodyA.velocity.addScaledVector(tangent, -frictionImpulse * invA);
                if (invB) bodyB.velocity.addScaledVector(tangent, frictionImpulse * invB);
            }
        }
        return contact;
    }

    _detectAndResolve() {
        const currentCollisions = new Map();
        const currentTriggers = new Map();
        const orderedBodies = [...this.bodies.values()].sort(compareIds);
        for (const body of orderedBodies) {
            if (!body.enabled) continue;
            for (const collider of body.colliders) {
                if (!collider.enabled) continue;
                const ownProxyId = this._proxyId(body, collider);
                const hits = [...this._queryCollider(body, collider)];
                for (const hit of hits) {
                    const otherBodyId = this.proxyToBody.get(hit.proxyId);
                    const otherBody = otherBodyId ? this.bodies.get(otherBodyId) : null;
                    if (otherBody && body.id > otherBody.id) continue;
                    const proxyB = this.queryService.proxies.get(hit.proxyId);
                    const isTrigger = collider.trigger || proxyB?.trigger;
                    const key = stablePair(ownProxyId, hit.proxyId);
                    const detail = {
                        key,
                        proxyA: ownProxyId,
                        proxyB: hit.proxyId,
                        bodyA: body.id,
                        bodyB: otherBody?.id || null,
                        tick: this.tick
                    };
                    const participants = [
                        { proxyId: ownProxyId, ownerToken: body.ownerToken },
                        {
                            proxyId: hit.proxyId,
                            ownerToken: otherBody?.ownerToken ?? proxyB?.ownerToken
                        }
                    ];
                    if (isTrigger) {
                        EVENT_PARTICIPANTS.set(detail, participants);
                        currentTriggers.set(key, detail);
                    } else {
                        const contact = this._resolveCollision(body, collider, proxyB, otherBody);
                        const collision = {
                            ...detail,
                            ...(contact ? {
                                point: vectorRecord(contact.point),
                                normal: vectorRecord(contact.normal),
                                penetration: contact.penetration
                            } : {})
                        };
                        EVENT_PARTICIPANTS.set(collision, participants);
                        currentCollisions.set(key, collision);
                    }
                }
            }
        }
        this._reconcilePairs('collision', this.activeCollisions, currentCollisions);
        this._reconcilePairs('trigger', this.activeTriggers, currentTriggers);
        this.activeCollisions = currentCollisions;
        this.activeTriggers = currentTriggers;
    }

    _reconcilePairs(kind, previous, current) {
        for (const [key, detail] of current) {
            const previousDetail = previous.get(key);
            if (!previousDetail) {
                this._queueEvent(
                    kind,
                    { type: 'start', ...detail },
                    eventOwners(detail),
                    eventParticipants(detail)
                );
            } else if (!sameEventParticipants(previousDetail, detail)) {
                this._queueEvent(
                    kind,
                    { type: 'end', ...previousDetail, tick: this.tick },
                    eventOwners(previousDetail),
                    eventParticipants(previousDetail)
                );
                this._queueEvent(
                    kind,
                    { type: 'start', ...detail },
                    eventOwners(detail),
                    eventParticipants(detail)
                );
            }
        }
        for (const [key, detail] of previous) {
            if (!current.has(key)) {
                this._queueEvent(
                    kind,
                    { type: 'end', ...detail, tick: this.tick },
                    eventOwners(detail),
                    eventParticipants(detail)
                );
            }
        }
    }

    _updateSleeping(body, dt) {
        if (body.type !== 'dynamic' || !body.canSleep) return;
        const thresholdSq = body.sleepThreshold * body.sleepThreshold;
        if (body.velocity.lengthSq() <= thresholdSq && body.angularVelocity.lengthSq() <= thresholdSq) {
            body.sleepTimer += dt;
            if (body.sleepTimer >= body.sleepDelay) {
                body.sleeping = true;
                body.velocity.set(0, 0, 0);
                body.angularVelocity.set(0, 0, 0);
            }
        } else {
            body.sleepTimer = 0;
        }
    }

    fixedStep() {
        const orderedBodies = [...this.bodies.values()].sort(compareIds);
        for (const body of orderedBodies) this._integrateBody(body, this.fixedDelta);
        for (let iteration = 0; iteration < this.constraintIterations; iteration++) {
            for (const joint of [...this.joints.values()].sort(compareIds)) {
                this._solveJoint(joint);
            }
        }
        for (const body of orderedBodies) this._syncBodyProxies(body);
        this._detectAndResolve();
        for (const body of orderedBodies) {
            this._syncBodyProxies(body);
            this._updateSleeping(body, this.fixedDelta);
        }
        this.tick++;
    }

    step(deltaTime) {
        const delta = Math.max(0, finite(deltaTime, 0));
        this.accumulator += delta;
        let steps = 0;
        while (this.accumulator + EPSILON >= this.fixedDelta && steps < this.maxCatchUpSteps) {
            this.fixedStep();
            this.accumulator -= this.fixedDelta;
            steps++;
        }
        if (this.accumulator >= this.fixedDelta) {
            const retained = this.accumulator % this.fixedDelta;
            this.droppedTime += this.accumulator - retained;
            this.accumulator = retained;
        }
        return {
            steps,
            tick: this.tick,
            interpolationAlpha: this.accumulator / this.fixedDelta,
            droppedTime: this.droppedTime,
            bodyCount: this.bodies.size,
            jointCount: this.joints.size,
            collisionQueue: this.ownerScopedEvents
                ? [...this.collisionEventsByOwner.values()]
                    .reduce((total, queue) => total + queue.length, 0)
                : this.collisionEvents.length,
            triggerQueue: this.ownerScopedEvents
                ? [...this.triggerEventsByOwner.values()]
                    .reduce((total, queue) => total + queue.length, 0)
                : this.triggerEvents.length,
            eventOverflow: { ...this.eventOverflow }
        };
    }

    _drain(queue, out, maximum) {
        const count = Math.min(queue.length, Math.max(0, Math.trunc(finite(maximum, queue.length))));
        out.length = count;
        for (let index = 0; index < count; index++) out[index] = queue.shift();
        return out;
    }

    _drainOwner(kind, ownerToken, out, maximum) {
        const queues = kind === 'trigger'
            ? this.triggerEventsByOwner : this.collisionEventsByOwner;
        const queue = queues.get(ownerToken);
        if (!queue) {
            out.length = 0;
            return out;
        }
        const result = this._drain(queue, out, maximum);
        if (!queue.length) queues.delete(ownerToken);
        return result;
    }

    drainCollisionEvents(out = [], maximum = this.maxEvents, ownerToken = undefined) {
        return this.ownerScopedEvents
            ? this._drainOwner('collision', ownerToken, out, maximum)
            : this._drain(this.collisionEvents, out, maximum);
    }

    drainTriggerEvents(out = [], maximum = this.maxEvents, ownerToken = undefined) {
        return this.ownerScopedEvents
            ? this._drainOwner('trigger', ownerToken, out, maximum)
            : this._drain(this.triggerEvents, out, maximum);
    }

    serializeConfiguration(ownerToken = undefined) {
        const owns = (entry) => ownerToken === undefined || entry.ownerToken === ownerToken;
        return {
            version: 1,
            fixedDelta: this.fixedDelta,
            gravity: vectorRecord(this.gravity),
            bodies: [...this.bodies.values()].sort(compareIds)
                .filter(owns)
                .map((body) => plain({ ...body.authoredConfiguration, id: body.id })),
            joints: [...this.joints.values()].sort(compareIds)
                .filter(owns)
                .map((joint) => plain({ ...joint.authoredConfiguration, id: joint.id }))
        };
    }

    destroy() {
        const bodies = this.bodies.size;
        this.queryService.unregisterOwner(this.proxyOwner);
        this.proxyToBody.clear();
        this.bodies.clear();
        this.joints.clear();
        this.owners.clear();
        this.collisionEvents.length = 0;
        this.triggerEvents.length = 0;
        this.collisionEventsByOwner.clear();
        this.triggerEventsByOwner.clear();
        this.eventPairsByOwner.clear();
        this.activeCollisions.clear();
        this.activeTriggers.clear();
        QUERY_CAPABILITIES.delete(this);
        return bodies;
    }
}
