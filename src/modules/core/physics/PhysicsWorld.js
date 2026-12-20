// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import {
    SpatialMath,
    SpatialQueryService,
    normalizeSpatialShape
} from './SpatialQueryService.js';
import { generateContacts } from './PhysicsContacts.js';

const EPSILON = 1e-7;
const QUERY_CAPABILITIES = new WeakMap();
const EVENT_PARTICIPANTS = new WeakMap();
const DEG = Math.PI / 180;
const ORIGIN = Object.freeze(new THREE.Vector3());

export const PHYSICS_LIMITS = Object.freeze({
    maxBodies: 512,
    maxCollidersPerBody: 16,
    maxJoints: 512,
    maxEvents: 1024,
    maxCatchUpSteps: 8,
    maxConstraintIterations: 8,
    maxSubsteps: 16,
    maxContacts: 4096,
    maxLinearSpeed: 250,
    maxAngularSpeed: 120
});

// Speculative contact distance and the separation still reported as touching.
const CONTACT_MARGIN = 0.02;
const CONTACT_SLOP = 0.005;
// Joint stiffness maps onto a spring: k = 1000 · s / (1 − s) N/m (or N·m/rad).
const STIFFNESS_SCALE = 1000;
const JOINT_STABILIZATION_PASSES = 24;
const DEFAULT_ROLLING_FRICTION = 0.002;
const SHARED_PAIR_PASSES = 3;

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
        restitution: THREE.MathUtils.clamp(finite(value.restitution, 0), 0, 1),
        // Rolling resistance arm in meters: resisting torque = arm × normal force.
        rollingFriction: THREE.MathUtils.clamp(finite(value.rollingFriction, DEFAULT_ROLLING_FRICTION), 0, 1)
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

// Groups joints that connect the same two bodies, in first-appearance order,
// keeping the sorted (root-first) propagation order of chains.
function groupJointsByBodyPair(joints) {
    const groups = new Map();
    for (const joint of joints) {
        const key = joint.bodyA < joint.bodyB
            ? `${joint.bodyA}\u0000${joint.bodyB}` : `${joint.bodyB}\u0000${joint.bodyA}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(joint);
    }
    return [...groups.values()];
}

function roundRadius(shape) {
    return shape?.type === 'sphere' || shape?.type === 'capsule' ? shape.radius : 0;
}

function compareIds(a, b) {
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

// ---------------------------------------------------------------------------
// Mass properties
// ---------------------------------------------------------------------------

function maxComponent(vector) {
    return Math.max(Math.abs(vector.x), Math.abs(vector.y), Math.abs(vector.z));
}

// Volume and inertia per unit mass about the shape's own centre and axes.
function shapeMassProperties(shape, scale) {
    if (shape.type === 'sphere') {
        const radius = shape.radius * maxComponent(scale);
        return {
            volume: (4 / 3) * Math.PI * radius ** 3,
            inertia: new THREE.Vector3(1, 1, 1).multiplyScalar(0.4 * radius * radius),
            offset: new THREE.Vector3()
        };
    }
    if (shape.type === 'capsule') {
        const radius = shape.radius * Math.max(Math.abs(scale.x), Math.abs(scale.z));
        const half = shape.halfHeight * Math.abs(scale.y);
        const cylinder = Math.PI * radius * radius * 2 * half;
        const spheres = (4 / 3) * Math.PI * radius ** 3;
        const volume = cylinder + spheres;
        const mc = cylinder / volume;
        const ms = spheres / volume;
        const axial = mc * radius * radius / 2 + ms * 0.4 * radius * radius;
        const transverse = mc * (radius * radius / 4 + half * half / 3)
            + ms * (0.4 * radius * radius + half * half + 0.75 * half * radius);
        return { volume, inertia: new THREE.Vector3(transverse, axial, transverse), offset: new THREE.Vector3() };
    }
    if (shape.type === 'box') {
        const half = shape.halfExtents.clone().multiply(scale);
        half.set(Math.abs(half.x), Math.abs(half.y), Math.abs(half.z));
        return {
            volume: 8 * half.x * half.y * half.z,
            inertia: new THREE.Vector3(
                (half.y ** 2 + half.z ** 2) / 3,
                (half.x ** 2 + half.z ** 2) / 3,
                (half.x ** 2 + half.y ** 2) / 3),
            offset: new THREE.Vector3()
        };
    }
    if (shape.type === 'convex') {
        // Bounded approximation: the hull's scaled bounding box.
        const bounds = new THREE.Box3();
        for (const vertex of shape.vertices) bounds.expandByPoint(vertex.clone().multiply(scale));
        const half = bounds.getSize(new THREE.Vector3()).multiplyScalar(0.5);
        return {
            volume: Math.max(EPSILON, 8 * half.x * half.y * half.z * 0.7),
            inertia: new THREE.Vector3(
                (half.y ** 2 + half.z ** 2) / 3,
                (half.x ** 2 + half.z ** 2) / 3,
                (half.x ** 2 + half.y ** 2) / 3),
            offset: bounds.getCenter(new THREE.Vector3())
        };
    }
    return { volume: 0, inertia: new THREE.Vector3(), offset: new THREE.Vector3() };
}

function rotatedDiagonal(diagonal, rotation) {
    const matrix = new THREE.Matrix4().makeRotationFromQuaternion(rotation).elements;
    // Column-major: R[row][column] = elements[column * 4 + row].
    const result = new THREE.Vector3();
    for (let row = 0; row < 3; row++) {
        let value = 0;
        for (let column = 0; column < 3; column++) {
            value += matrix[column * 4 + row] ** 2 * diagonal.getComponent(column);
        }
        result.setComponent(row, value);
    }
    return result;
}

// Body origins are treated as the centre of mass. Compound colliders add their
// own inertia plus the parallel-axis term; off-diagonal products are omitted.
function computeMassProperties(body) {
    const solids = body.colliders.filter((collider) => collider.enabled && !collider.trigger);
    const entries = solids.map((collider) => ({
        collider,
        ...shapeMassProperties(collider.shape, collider.scale)
    })).filter((entry) => entry.volume > EPSILON);
    const inertia = new THREE.Vector3();
    if (!entries.length) {
        inertia.setScalar(0.1 * body.mass);
    } else {
        const totalVolume = entries.reduce((total, entry) => total + entry.volume, 0);
        for (const entry of entries) {
            const mass = body.mass * entry.volume / totalVolume;
            inertia.add(rotatedDiagonal(entry.inertia, entry.collider.localRotation).multiplyScalar(mass));
            const offset = entry.offset.clone().applyQuaternion(entry.collider.localRotation)
                .add(entry.collider.localPosition);
            const distanceSq = offset.lengthSq();
            inertia.x += mass * (distanceSq - offset.x * offset.x);
            inertia.y += mass * (distanceSq - offset.y * offset.y);
            inertia.z += mass * (distanceSq - offset.z * offset.z);
        }
    }
    const floor = Math.max(EPSILON, body.mass * 1e-6);
    inertia.set(Math.max(floor, inertia.x), Math.max(floor, inertia.y), Math.max(floor, inertia.z));
    body.inertiaLocal = inertia;
    body.inverseInertiaLocal = new THREE.Vector3(1 / inertia.x, 1 / inertia.y, 1 / inertia.z);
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
        previousPosition: body.previousPosition.clone(),
        previousRotation: body.previousRotation.clone(),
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

// ---------------------------------------------------------------------------
// Solver primitives (XPBD, Müller et al. 2020)
// ---------------------------------------------------------------------------

const scratch = {
    a: new THREE.Vector3(),
    b: new THREE.Vector3(),
    c: new THREE.Vector3(),
    d: new THREE.Vector3(),
    e: new THREE.Vector3(),
    impulse: new THREE.Vector3(),
    velocityA: new THREE.Vector3(),
    velocityB: new THREE.Vector3(),
    q: new THREE.Quaternion()
};

// Joint solving has its own scratch so it never aliases the contact or
// inertia scratch above (generalizedInverseMass and impulses use d/e).
const JOINT_POINT_AXES = [
    new THREE.Vector3(1, 0, 0),
    new THREE.Vector3(0, 1, 0),
    new THREE.Vector3(0, 0, 1)
];

const jointScratch = {
    pointA: new THREE.Vector3(),
    pointB: new THREE.Vector3(),
    normal: new THREE.Vector3(),
    armA: new THREE.Vector3(),
    armB: new THREE.Vector3(),
    impulse: new THREE.Vector3(),
    angular: new THREE.Vector3(),
    axisA: new THREE.Vector3(),
    axisB: new THREE.Vector3(),
    cross: new THREE.Vector3(),
    axis: new THREE.Vector3(),
    delta: new THREE.Vector3(),
    perpendicularA: new THREE.Vector3(),
    perpendicularB: new THREE.Vector3(),
    desired: new THREE.Quaternion(),
    inverse: new THREE.Quaternion()
};

function isSolverDynamic(body) {
    return !!body && body.solverDynamic === true;
}

function zeroLockedRotation(body, vector) {
    const locks = body.locks.rotation;
    if (locks.x) vector.x = 0;
    if (locks.y) vector.y = 0;
    if (locks.z) vector.z = 0;
    return vector;
}

// World inverse inertia R·diag(I⁻¹)·Rᵀ, cached once per substep with locked
// rotation axes zeroed in both rows and columns.
function updateWorldInverseInertia(body) {
    const matrix = body.worldInverseInertia || (body.worldInverseInertia = new Float64Array(9));
    if (!isSolverDynamic(body)) {
        matrix.fill(0);
        return matrix;
    }
    const { x, y, z, w } = body.rotation;
    const rotation = [
        1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w),
        2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w),
        2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)
    ];
    const inverse = [body.inverseInertiaLocal.x, body.inverseInertiaLocal.y, body.inverseInertiaLocal.z];
    const locked = [body.locks.rotation.x, body.locks.rotation.y, body.locks.rotation.z];
    for (let row = 0; row < 3; row++) {
        for (let column = 0; column < 3; column++) {
            let value = 0;
            if (!locked[row] && !locked[column]) {
                for (let k = 0; k < 3; k++) {
                    value += rotation[row * 3 + k] * inverse[k] * rotation[column * 3 + k];
                }
            }
            matrix[row * 3 + column] = value;
        }
    }
    return matrix;
}

function applyInverseInertia(body, vector, out) {
    if (!isSolverDynamic(body)) return out.set(0, 0, 0);
    const matrix = body.worldInverseInertia || updateWorldInverseInertia(body);
    const { x, y, z } = vector;
    return out.set(
        matrix[0] * x + matrix[1] * y + matrix[2] * z,
        matrix[3] * x + matrix[4] * y + matrix[5] * z,
        matrix[6] * x + matrix[7] * y + matrix[8] * z);
}

function applyInertia(body, vector, out) {
    out.copy(vector);
    scratch.q.copy(body.rotation).invert();
    return out.applyQuaternion(scratch.q).multiply(body.inertiaLocal).applyQuaternion(body.rotation);
}

function linearInverseMass(body, direction) {
    if (!isSolverDynamic(body)) return 0;
    const locks = body.locks.translation;
    let free = 1;
    if (locks.x) free -= direction.x * direction.x;
    if (locks.y) free -= direction.y * direction.y;
    if (locks.z) free -= direction.z * direction.z;
    return body.inverseMass * Math.max(0, free);
}

/** Generalized inverse mass of a body at arm `arm` along unit `direction`. */
function generalizedInverseMass(body, arm, direction) {
    if (!isSolverDynamic(body)) return 0;
    if (!arm) return linearInverseMass(body, direction);
    const torque = scratch.d.copy(arm).cross(direction);
    const angular = applyInverseInertia(body, torque, scratch.e).dot(torque);
    return linearInverseMass(body, direction) + angular;
}

function angularInverseMass(body, axis) {
    if (!isSolverDynamic(body)) return 0;
    return applyInverseInertia(body, axis, scratch.e).dot(axis);
}

// A strict axis rotation cannot cross a locked world axis. Reject incompatible
// hinge motion rather than redirecting its limit correction or motor drive.
function axisRotationInverseMass(body, axis) {
    const locks = body.locks.rotation;
    if ((locks.x && Math.abs(axis.x) > EPSILON)
        || (locks.y && Math.abs(axis.y) > EPSILON)
        || (locks.z && Math.abs(axis.z) > EPSILON)) return 0;
    return angularInverseMass(body, axis);
}

function rotateBy(rotation, delta, scale = 1) {
    const x = delta.x * scale;
    const y = delta.y * scale;
    const z = delta.z * scale;
    const qx = rotation.x;
    const qy = rotation.y;
    const qz = rotation.z;
    const qw = rotation.w;
    rotation.x += 0.5 * (x * qw + y * qz - z * qy);
    rotation.y += 0.5 * (y * qw + z * qx - x * qz);
    rotation.z += 0.5 * (z * qw + x * qy - y * qx);
    rotation.w += 0.5 * (-x * qx - y * qy - z * qz);
    rotation.normalize();
}

// Exact exponential map: rotate by |ω|·h about ω̂. Paired with the exact log
// map in velocity derivation so a freely spinning body keeps its spin.
function integrateRotation(rotation, angularVelocity, h) {
    const speed = angularVelocity.length();
    if (speed <= EPSILON) return;
    const half = 0.5 * speed * h;
    const scale = Math.sin(half) / speed;
    scratch.q.set(angularVelocity.x * scale, angularVelocity.y * scale, angularVelocity.z * scale, Math.cos(half));
    rotation.premultiply(scratch.q).normalize();
}

function addLinear(body, impulse, scale) {
    const locks = body.locks.translation;
    if (!locks.x) body.position.x += impulse.x * scale;
    if (!locks.y) body.position.y += impulse.y * scale;
    if (!locks.z) body.position.z += impulse.z * scale;
}

/** Positional correction: body receives `sign · impulse` at `arm`. */
function applyPositionalImpulse(body, arm, impulse, sign) {
    if (!isSolverDynamic(body)) return;
    addLinear(body, impulse, sign * body.inverseMass);
    if (arm) {
        const torque = scratch.d.copy(arm).cross(impulse);
        rotateBy(body.rotation, applyInverseInertia(body, torque, scratch.e), sign);
    }
}

function applyAngularPositionalImpulse(body, impulse, sign) {
    if (!isSolverDynamic(body)) return;
    rotateBy(body.rotation, applyInverseInertia(body, impulse, scratch.e), sign);
}

function applyVelocityImpulse(body, arm, impulse, sign) {
    if (!isSolverDynamic(body)) return;
    const locks = body.locks.translation;
    const scale = sign * body.inverseMass;
    if (!locks.x) body.velocity.x += impulse.x * scale;
    if (!locks.y) body.velocity.y += impulse.y * scale;
    if (!locks.z) body.velocity.z += impulse.z * scale;
    if (arm) {
        const torque = scratch.d.copy(arm).cross(impulse);
        body.angularVelocity.addScaledVector(applyInverseInertia(body, torque, scratch.e), sign);
    }
}

function applyAngularVelocityImpulse(body, impulse, sign) {
    if (!isSolverDynamic(body)) return;
    body.angularVelocity.addScaledVector(applyInverseInertia(body, impulse, scratch.e), sign);
}

function worldPoint(body, local, out) {
    if (!body) return out.copy(local);
    return out.copy(local).applyQuaternion(body.rotation).add(body.position);
}

// Where the body's material point now at world `point` sat at the start of
// the substep. Round shapes report their contact as core + normal·radius, so
// it must be carried back with the body's turn: holding the core still
// ignores rolling, and friction then torques a ball against its own measure.
function previousMaterialPoint(body, point, out) {
    if (!body) return out.copy(point);
    scratch.q.copy(body.rotation).invert();
    return out.subVectors(point, body.position).applyQuaternion(scratch.q)
        .applyQuaternion(body.previousRotation).add(body.previousPosition);
}

function pointVelocity(body, arm, out) {
    if (!body || body.type === 'static' || body.sleeping || !body.enabled) return out.set(0, 0, 0);
    if (!arm) return out.copy(body.velocity);
    return out.copy(body.angularVelocity).cross(arm).add(body.velocity);
}

function stiffnessCompliance(stiffness) {
    if (stiffness >= 1) return 0;
    if (stiffness <= 0) return Infinity;
    return (1 - stiffness) / (stiffness * STIFFNESS_SCALE);
}

function perpendicularTo(axis) {
    const reference = Math.abs(axis.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0);
    return reference.sub(axis.clone().multiplyScalar(reference.dot(axis))).normalize();
}

// An exact half turn has no cross-product axis. Choose a perpendicular
// with available angular response instead of selecting a locked body axis.
function antiparallelAxis(a, b, direction, out) {
    const first = perpendicularTo(direction);
    const second = new THREE.Vector3().crossVectors(direction, first).normalize();
    const response = axis => angularInverseMass(a, axis) + angularInverseMass(b, axis);
    return out.copy(response(second) > response(first) ? second : first);
}

function normalizeLimits(value, angular) {
    if (!value || typeof value !== 'object') return null;
    const scale = angular ? DEG : 1;
    const lower = Number(value.lower ?? value.min);
    const upper = Number(value.upper ?? value.max);
    if (!Number.isFinite(lower) && !Number.isFinite(upper)) return null;
    const result = {
        lower: Number.isFinite(lower) ? lower * scale : -Infinity,
        upper: Number.isFinite(upper) ? upper * scale : Infinity
    };
    if (result.lower > result.upper) [result.lower, result.upper] = [result.upper, result.lower];
    return result;
}

function normalizeMotor(value, angular) {
    if (!value || typeof value !== 'object') return null;
    const maxForce = Math.max(0, finite(value.maxForce ?? value.maxTorque, 0));
    if (maxForce <= 0) return null;
    return { speed: finite(value.speed, 0) * (angular ? DEG : 1), maxForce };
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
        // Substeps carry most joint stiffness; a few position and velocity
        // iterations per substep converge multi-point contact manifolds so
        // resting stacks neither creep nor jitter.
        this.substeps = boundedInteger(options.substeps, 8, 1, PHYSICS_LIMITS.maxSubsteps);
        this.baseSubsteps = this.substeps;
        // Opt-in wall-clock budget for live worlds: catch-up stops once a
        // frame's budget is spent, and substeps shed under load and return
        // after a calm stretch. Headless worlds stay deterministic.
        this.adaptiveQuality = options.adaptiveQuality === true;
        this.stepBudgetMs = THREE.MathUtils.clamp(finite(options.stepBudgetMs, 6), 0.5, 100);
        this.calmSteps = 0;
        this.lastFixedStepMs = 0;
        this.averageStepMs = 0;
        // Opt-in creation hold: dynamic bodies created during a burst (a
        // space restore spawns objects across many frames) wait until body
        // and joint creation has been quiet for a few steps, so a contraption
        // starts together with its joints instead of falling apart first.
        this.creationHoldSteps = boundedInteger(options.creationHoldSteps, 0, 0, 30);
        this.maxCreationHoldSteps = 60;
        this.lastStructureTick = -Infinity;
        this.constraintIterations = boundedInteger(
            options.constraintIterations, 3, 1, PHYSICS_LIMITS.maxConstraintIterations);
        this.velocityIterations = boundedInteger(
            options.velocityIterations, 2, 1, PHYSICS_LIMITS.maxConstraintIterations);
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
        this.noCollisionPairs = new Map();
        this.pairCache = new Map();
        this.contactOverflow = 0;
        this.lastContactCount = 0;
        this.recoveredBodies = 0;
        this.pendingStabilization = false;
        this.translationOnly = false;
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
        const position = vec(configuration.position);
        const rotation = quat(configuration.rotation || configuration.quaternion);
        const body = {
            id,
            ownerToken,
            type,
            enabled: configuration.enabled !== false,
            position,
            rotation,
            previousPosition: position.clone(),
            previousRotation: rotation.clone(),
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
            poseVersion: 0,
            heldSince: this.creationHoldSteps > 0 && type === 'dynamic' ? this.tick : null,
            authoredConfiguration: plain(configuration)
        };
        computeMassProperties(body);
        this.lastStructureTick = this.tick;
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
        next.previousPosition.copy(next.position);
        next.previousRotation.copy(next.rotation);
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
        next.poseVersion = body.poseVersion + 1;
        computeMassProperties(next);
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
        for (const key of [...this.pairCache.keys()]) {
            if (pairIncludes(key, id)) this.pairCache.delete(key);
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
        for (const collider of body.colliders) {
            const proxyId = this._proxyId(body, collider);
            if (!create && this.queryService._moveProxy(
                this.proxyOwner, proxyId, colliderTransform(body, collider))) continue;
            const descriptor = this._bodyProxyDescriptors({ ...body, colliders: [collider] })[0];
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
        body.previousPosition.copy(body.position);
        body.previousRotation.copy(body.rotation);
        body.poseVersion++;
        if (resetVelocity) {
            body.velocity.set(0, 0, 0);
            body.angularVelocity.set(0, 0, 0);
        }
        this.wakeBody(id);
        this._syncBodyProxies(body);
        return true;
    }

    // Direct manipulation pins only the live simulation pose. The authored
    // body type/configuration stays intact, and release resumes from rest.
    setBodyEditing(id, editing) {
        const body = this.bodies.get(String(id));
        if (!body || body.type !== 'dynamic') return false;
        const next = editing === true;
        if ((body.editing === true) === next) return true;
        body.editing = next;
        body.velocity.set(0, 0, 0);
        body.angularVelocity.set(0, 0, 0);
        this.wakeBody(id);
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
        // Explicit forces, impulses and transforms must wake connected sleepers
        // before preparation makes them immovable for the next solve.
        this._wakeIsland(body);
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
        if (existing) this.removeJoint(ownerToken, id);
        const anchorA = vec(configuration.anchorA);
        const anchorB = vec(configuration.anchorB);
        const worldA = anchorA.clone().applyQuaternion(bodyA.rotation).add(bodyA.position);
        const worldB = anchorB.clone().applyQuaternion(bodyB.rotation).add(bodyB.position);
        // Missing axis components are zero ({ y: 1 } is the Y axis); only a
        // missing or zero axis falls back to X.
        const axis = vec(configuration.axis);
        if (axis.lengthSq() <= EPSILON) axis.set(1, 0, 0);
        axis.normalize();
        const relativeRotation = bodyA.rotation.clone().invert().multiply(bodyB.rotation);
        const inverseB = bodyB.rotation.clone().invert();
        const perpendicular = perpendicularTo(axis);
        const angular = type === 'hinge' || type === 'ball';
        const stiffness = THREE.MathUtils.clamp(finite(configuration.stiffness, 1), 0, 1);
        const joint = {
            id,
            ownerToken,
            type,
            bodyA: bodyA.id,
            bodyB: bodyB.id,
            anchorA,
            anchorB,
            axis,
            axisB: axis.clone().applyQuaternion(bodyA.rotation).applyQuaternion(inverseB),
            perpendicularA: perpendicular,
            perpendicularB: perpendicular.clone().applyQuaternion(bodyA.rotation).applyQuaternion(inverseB),
            restLength: Math.max(0, finite(configuration.restLength, worldA.distanceTo(worldB))),
            stiffness,
            compliance: stiffnessCompliance(stiffness),
            damping: THREE.MathUtils.clamp(finite(configuration.damping, 0), 0, 1000),
            limits: normalizeLimits(configuration.limits, angular),
            motor: normalizeMotor(configuration.motor, type === 'hinge'),
            collideConnected: configuration.collideConnected === true,
            relativeOffset: bodyB.position.clone().sub(bodyA.position)
                .applyQuaternion(bodyA.rotation.clone().invert()),
            relativeRotation,
            pendingStabilization: true,
            lambdas: { rotation: { value: 0 }, point: { value: 0 } },
            authoredConfiguration: plain(configuration)
        };
        this.joints.set(id, joint);
        this._trackOwner(ownerToken, 'joints', id);
        if (!joint.collideConnected) {
            const key = stablePair(joint.bodyA, joint.bodyB);
            this.noCollisionPairs.set(key, (this.noCollisionPairs.get(key) || 0) + 1);
        }
        this.pendingStabilization = true;
        this.lastStructureTick = this.tick;
        this.wakeBody(bodyA.id);
        this.wakeBody(bodyB.id);
        return id;
    }

    removeJoint(ownerToken, id) {
        const joint = this.joints.get(String(id));
        if (!joint || joint.ownerToken !== ownerToken) return false;
        this.joints.delete(joint.id);
        if (!joint.collideConnected) {
            const key = stablePair(joint.bodyA, joint.bodyB);
            const count = (this.noCollisionPairs.get(key) || 0) - 1;
            if (count > 0) this.noCollisionPairs.set(key, count);
            else this.noCollisionPairs.delete(key);
        }
        const owned = this.owners.get(ownerToken);
        owned?.joints.delete(joint.id);
        if (owned && !owned.bodies.size && !owned.joints.size) this.owners.delete(ownerToken);
        this.wakeBody(joint.bodyA);
        this.wakeBody(joint.bodyB);
        return true;
    }

    // ------------------------------------------------------------------
    // Joint constraints
    // ------------------------------------------------------------------

    // XPBD: Δλ = (−C − α̃λ) / (w + α̃). `slot` carries λ across iterations of
    // one substep so compliant joints keep their stiffness as iterations grow.
    _solvePointConstraint(a, b, localA, localB, mode, target, compliance, h, slot = null) {
        const J = jointScratch;
        if (mode === 'point' && compliance === 0) {
            // A ball joint constrains three coordinates. Projecting only along
            // its tiny residual's direction lets numerical noise choose a new
            // rotation axis each pass, injecting spin into a hanging chain.
            // Fixed world axes remain well-defined even at coincident anchors.
            let correction = 0;
            for (let axis = 0; axis < 3; axis++) {
                const pointA = worldPoint(a, localA, J.pointA);
                const pointB = worldPoint(b, localB, J.pointB);
                const violation = pointB.getComponent(axis) - pointA.getComponent(axis);
                correction += this._solveLinearAlong(
                    a, b, localA, localB, JOINT_POINT_AXES[axis], violation, 0, h);
            }
            return correction;
        }
        const pointA = worldPoint(a, localA, J.pointA);
        const pointB = worldPoint(b, localB, J.pointB);
        const normal = J.normal.subVectors(pointB, pointA);
        const length = normal.length();
        let violation = length;
        if (mode === 'distance') violation = length - target;
        else if (mode === 'range') violation = length - THREE.MathUtils.clamp(length, target.lower, target.upper);
        if (Math.abs(violation) <= EPSILON || length <= EPSILON) return 0;
        normal.multiplyScalar(1 / length);
        const armA = a && !this.translationOnly ? J.armA.subVectors(pointA, a.position) : null;
        const armB = b && !this.translationOnly ? J.armB.subVectors(pointB, b.position) : null;
        const w = generalizedInverseMass(a, armA, normal) + generalizedInverseMass(b, armB, normal);
        const alpha = compliance / (h * h);
        if (w + alpha <= EPSILON || !Number.isFinite(alpha)) return 0;
        const accumulated = slot?.value || 0;
        const lambda = (-violation - alpha * accumulated) / (w + alpha);
        if (slot) slot.value = accumulated + lambda;
        const impulse = J.impulse.copy(normal).multiplyScalar(lambda);
        applyPositionalImpulse(a, armA, impulse, -1);
        applyPositionalImpulse(b, armB, impulse, 1);
        return lambda;
    }

    _solveLinearAlong(a, b, localA, localB, axis, violation, compliance, h, slot = null) {
        if (Math.abs(violation) <= EPSILON) return 0;
        const J = jointScratch;
        const pointA = worldPoint(a, localA, J.pointA);
        const pointB = worldPoint(b, localB, J.pointB);
        const armA = a && !this.translationOnly ? J.armA.subVectors(pointA, a.position) : null;
        const armB = b && !this.translationOnly ? J.armB.subVectors(pointB, b.position) : null;
        const w = generalizedInverseMass(a, armA, axis) + generalizedInverseMass(b, armB, axis);
        const alpha = compliance / (h * h);
        if (w + alpha <= EPSILON || !Number.isFinite(alpha)) return 0;
        const accumulated = slot?.value || 0;
        const lambda = (-violation - alpha * accumulated) / (w + alpha);
        if (slot) slot.value = accumulated + lambda;
        const impulse = J.impulse.copy(axis).multiplyScalar(lambda);
        applyPositionalImpulse(a, armA, impulse, -1);
        applyPositionalImpulse(b, armB, impulse, 1);
        return Math.abs(lambda);
    }

    /** Rotates B (and A in reverse) by `angle` about unit `axis`, mass weighted. */
    _solveAngular(a, b, axis, angle, compliance, h, slot = null) {
        if (Math.abs(angle) <= EPSILON) return 0;
        const w = angularInverseMass(a, axis) + angularInverseMass(b, axis);
        const alpha = compliance / (h * h);
        if (w + alpha <= EPSILON || !Number.isFinite(alpha)) return 0;
        const accumulated = slot?.value || 0;
        const lambda = (angle - alpha * accumulated) / (w + alpha);
        if (slot) slot.value = accumulated + lambda;
        const impulse = jointScratch.angular.copy(axis).multiplyScalar(lambda);
        applyAngularPositionalImpulse(a, impulse, -1);
        applyAngularPositionalImpulse(b, impulse, 1);
        return angle;
    }

    // Rotation strictly about `axis` (no off-axis leak through anisotropic
    // inertia). Used for limits and drives along an axis the joint leaves free.
    _solveAxisRotation(a, b, axis, angle) {
        if (Math.abs(angle) <= EPSILON) return 0;
        const wA = axisRotationInverseMass(a, axis);
        const wB = axisRotationInverseMass(b, axis);
        if (wA + wB <= EPSILON) return 0;
        const lambda = angle / (wA + wB);
        if (wA > 0) rotateBy(a.rotation, zeroLockedRotation(a, scratch.a.copy(axis)), -lambda * wA);
        if (wB > 0) rotateBy(b.rotation, zeroLockedRotation(b, scratch.a.copy(axis)), lambda * wB);
        return angle;
    }

    _alignAxes(a, b, axisA, axisB, compliance, h, slot = null) {
        const J = jointScratch;
        const worldA = J.axisA.copy(axisA).applyQuaternion(a.rotation);
        const worldB = J.axisB.copy(axisB).applyQuaternion(b.rotation);
        const cross = J.cross.copy(worldB).cross(worldA);
        const sine = cross.length();
        const cosine = worldA.dot(worldB);
        if (sine <= 1e-9) {
            if (cosine >= 0) return;
            // Opposite axes also have a zero cross product. Choose a stable
            // perpendicular so an exact half turn can recover its constraint.
            antiparallelAxis(a, b, worldA, cross);
        } else cross.multiplyScalar(1 / sine);
        const angle = Math.atan2(sine, cosine);
        this._solveAngular(a, b, cross, angle, compliance, h, slot);
    }

    _alignRotation(a, b, relativeRotation, compliance, h, slot = null) {
        const J = jointScratch;
        const delta = J.desired.copy(a.rotation).multiply(relativeRotation)
            .multiply(J.inverse.copy(b.rotation).invert());
        if (delta.w < 0) delta.set(-delta.x, -delta.y, -delta.z, -delta.w);
        const sine = Math.hypot(delta.x, delta.y, delta.z);
        if (sine <= 1e-9) return;
        const angle = 2 * Math.atan2(sine, delta.w);
        const axis = J.cross.set(delta.x, delta.y, delta.z).multiplyScalar(1 / sine);
        this._solveAngular(a, b, axis, angle, compliance, h, slot);
    }

    _hingeAngle(joint, a, b) {
        const J = jointScratch;
        const axis = J.axis.copy(joint.axis).applyQuaternion(a.rotation);
        const perpendicularA = J.perpendicularA.copy(joint.perpendicularA).applyQuaternion(a.rotation);
        const perpendicularB = J.perpendicularB.copy(joint.perpendicularB).applyQuaternion(b.rotation);
        const sine = J.delta.copy(perpendicularA).cross(perpendicularB).dot(axis);
        return { axis, angle: Math.atan2(sine, perpendicularA.dot(perpendicularB)) };
    }

    _solveJointPositions(joint, h, rigidOnly = false) {
        const a = this.bodies.get(joint.bodyA);
        const b = this.bodies.get(joint.bodyB);
        if (!a?.enabled || !b?.enabled) return;
        if (!isSolverDynamic(a) && !isSolverDynamic(b)) return;
        // Springs keep their authored stretch; only rigid joints are snapped.
        if (rigidOnly && joint.compliance > 0) return;
        const compliance = rigidOnly ? 0 : joint.compliance;
        const slots = rigidOnly ? {} : joint.lambdas;
        if (joint.type === 'fixed') {
            this._alignRotation(a, b, joint.relativeRotation, compliance, h, slots.rotation);
            this._solvePointConstraint(a, b, joint.relativeOffset, ORIGIN, 'point', 0, compliance, h, slots.point);
            return;
        }
        if (joint.type === 'prismatic') {
            this._alignRotation(a, b, joint.relativeRotation, compliance, h, slots.rotation);
            const J = jointScratch;
            const axis = J.axis.copy(joint.axis).applyQuaternion(a.rotation);
            const delta = J.delta.subVectors(
                worldPoint(b, joint.anchorB, J.perpendicularB), worldPoint(a, joint.anchorA, J.perpendicularA));
            const perpendicular = delta.addScaledVector(axis, -delta.dot(axis));
            const offAxis = perpendicular.length();
            if (offAxis > EPSILON) {
                this._solveLinearAlong(a, b, joint.anchorA, joint.anchorB,
                    perpendicular.multiplyScalar(1 / offAxis), offAxis, compliance, h, slots.point);
            }
            if (joint.limits) {
                const current = J.delta.subVectors(
                    worldPoint(b, joint.anchorB, J.perpendicularB), worldPoint(a, joint.anchorA, J.perpendicularA))
                    .dot(axis);
                const clamped = THREE.MathUtils.clamp(current, joint.limits.lower, joint.limits.upper);
                if (current !== clamped) {
                    this._solveLinearAlong(a, b, joint.anchorA, joint.anchorB, axis, current - clamped, 0, h);
                }
            }
            return;
        }
        if (joint.type === 'hinge') {
            this._alignAxes(a, b, joint.axis, joint.axisB, compliance, h, slots.rotation);
            if (joint.limits) {
                const { axis, angle } = this._hingeAngle(joint, a, b);
                const clamped = THREE.MathUtils.clamp(angle, joint.limits.lower, joint.limits.upper);
                if (clamped !== angle) {
                    this._solveAxisRotation(a, b, axis, clamped - angle);
                    this._alignAxes(a, b, joint.axis, joint.axisB, 0, h);
                }
            }
            this._solvePointConstraint(a, b, joint.anchorA, joint.anchorB, 'point', 0, compliance, h, slots.point);
            return;
        }
        if (joint.type === 'ball') {
            if (joint.limits && Number.isFinite(joint.limits.upper)) {
                const worldA = joint.axis.clone().applyQuaternion(a.rotation);
                const worldB = joint.axisB.clone().applyQuaternion(b.rotation);
                const cross = worldB.clone().cross(worldA);
                const sine = cross.length();
                const angle = Math.atan2(sine, worldA.dot(worldB));
                const upper = Math.max(0, joint.limits.upper);
                if (angle > upper) {
                    if (sine <= 1e-9) antiparallelAxis(a, b, worldA, cross);
                    else cross.multiplyScalar(1 / sine);
                    this._solveAngular(a, b, cross, angle - upper, 0, h);
                }
            }
            this._solvePointConstraint(a, b, joint.anchorA, joint.anchorB, 'point', 0, compliance, h, slots.point);
            return;
        }
        // Distance: a rod at restLength, or a rope/range when limits are set.
        if (joint.limits) {
            this._solvePointConstraint(a, b, joint.anchorA, joint.anchorB, 'range', {
                lower: Math.max(0, joint.limits.lower),
                upper: joint.limits.upper
            }, 0, h);
            return;
        }
        if (Number.isFinite(compliance)) {
            this._solvePointConstraint(a, b, joint.anchorA, joint.anchorB, 'distance',
                joint.restLength, compliance, h, slots.point);
        }
    }

    _solveJointVelocities(joint, h) {
        const a = this.bodies.get(joint.bodyA);
        const b = this.bodies.get(joint.bodyB);
        if (!a?.enabled || !b?.enabled) return;
        if (!isSolverDynamic(a) && !isSolverDynamic(b)) return;
        if (joint.damping > 0) {
            const pointA = worldPoint(a, joint.anchorA, new THREE.Vector3());
            const pointB = worldPoint(b, joint.anchorB, new THREE.Vector3());
            const armA = pointA.clone().sub(a.position);
            const armB = pointB.clone().sub(b.position);
            const relative = pointVelocity(b, armB, new THREE.Vector3())
                .sub(pointVelocity(a, armA, new THREE.Vector3()));
            const direction = pointB.sub(pointA);
            const length = direction.length();
            if (length > EPSILON) {
                direction.multiplyScalar(1 / length);
                const speed = relative.dot(direction);
                const w = generalizedInverseMass(a, armA, direction) + generalizedInverseMass(b, armB, direction);
                if (w > EPSILON) {
                    const impulse = direction.multiplyScalar(-speed * Math.min(1, joint.damping * h) / w);
                    applyVelocityImpulse(a, armA, impulse, -1);
                    applyVelocityImpulse(b, armB, impulse, 1);
                }
            }
        }
        if (!joint.motor) return;
        if (joint.type === 'hinge') {
            const axis = joint.axis.clone().applyQuaternion(a.rotation);
            const relative = b.angularVelocity.dot(axis)
                - (isSolverDynamic(a) || a.type === 'kinematic' ? a.angularVelocity.dot(axis) : 0);
            const wA = axisRotationInverseMass(a, axis);
            const wB = axisRotationInverseMass(b, axis);
            const w = wA + wB;
            if (w <= EPSILON) return;
            const limit = joint.motor.maxForce * h;
            const impulse = THREE.MathUtils.clamp((joint.motor.speed - relative) / w, -limit, limit);
            // Drive strictly about the hinge axis; the hinge absorbs off-axis torque.
            if (wA > 0) zeroLockedRotation(a, a.angularVelocity.addScaledVector(axis, -impulse * wA));
            if (wB > 0) zeroLockedRotation(b, b.angularVelocity.addScaledVector(axis, impulse * wB));
        } else if (joint.type === 'prismatic') {
            const axis = joint.axis.clone().applyQuaternion(a.rotation);
            const relative = b.velocity.dot(axis)
                - (isSolverDynamic(a) || a.type === 'kinematic' ? a.velocity.dot(axis) : 0);
            const w = linearInverseMass(a, axis) + linearInverseMass(b, axis);
            if (w <= EPSILON) return;
            const limit = joint.motor.maxForce * h;
            const impulse = THREE.MathUtils.clamp((joint.motor.speed - relative) / w, -limit, limit);
            const vector = axis.multiplyScalar(impulse);
            applyVelocityImpulse(a, null, vector, -1);
            applyVelocityImpulse(b, null, vector, 1);
        }
    }

    // Newly created joints snap their bodies into a valid pose without adding
    // velocity, so mismatched authoring does not launch a chain on frame one.
    _stabilizeJoints(orderedJoints) {
        // Point constraints move bodies without rotating them here: a long
        // lever on a light body would otherwise spin instead of closing the gap.
        this.translationOnly = true;
        try {
            for (let pass = 0; pass < JOINT_STABILIZATION_PASSES; pass++) {
                for (const joint of orderedJoints) this._solveJointPositions(joint, 1, true);
            }
        } finally {
            this.translationOnly = false;
        }
        for (const body of this.bodies.values()) {
            if (!isSolverDynamic(body)) continue;
            body.previousPosition.copy(body.position);
            body.previousRotation.copy(body.rotation);
            body.poseVersion++;
            this._syncBodyProxies(body);
        }
    }

    // ------------------------------------------------------------------
    // Integration
    // ------------------------------------------------------------------

    _prepareBodies(orderedBodies, dt) {
        const quiet = this.tick - this.lastStructureTick >= this.creationHoldSteps;
        for (const body of orderedBodies) {
            if (body.heldSince != null
                && (quiet || this.tick - body.heldSince >= this.maxCreationHoldSteps)) {
                body.heldSince = null;
            }
            body.solverDynamic = body.enabled && body.type === 'dynamic' && !body.sleeping && !body.editing
                && body.heldSince == null;
            body.inverseMass = body.solverDynamic ? 1 / body.mass : 0;
            updateWorldInverseInertia(body);
            body.previousPosition.copy(body.position);
            body.previousRotation.copy(body.rotation);
            if (body.type !== 'kinematic' || !body.enabled) {
                if (body.type === 'kinematic') {
                    body.velocity.set(0, 0, 0);
                    body.angularVelocity.set(0, 0, 0);
                }
                body.kinematicPath = null;
                continue;
            }
            if (!body.kinematicTarget) {
                body.velocity.set(0, 0, 0);
                body.angularVelocity.set(0, 0, 0);
                body.kinematicPath = null;
                continue;
            }
            const startPosition = body.position.clone();
            const startRotation = body.rotation.clone();
            const targetPosition = body.kinematicTarget.position.clone();
            const targetRotation = body.kinematicTarget.rotation.clone();
            body.velocity.copy(targetPosition).sub(startPosition).multiplyScalar(1 / dt);
            const delta = targetRotation.clone().multiply(startRotation.clone().invert());
            if (delta.w < 0) delta.set(-delta.x, -delta.y, -delta.z, -delta.w);
            const sine = Math.hypot(delta.x, delta.y, delta.z);
            const angle = 2 * Math.atan2(sine, delta.w);
            const angularScale = sine > 1e-12 ? angle / (sine * dt) : 2 / dt;
            body.angularVelocity.set(delta.x, delta.y, delta.z).multiplyScalar(angularScale);
            body.kinematicPath = { startPosition, startRotation, targetPosition, targetRotation };
            body.kinematicTarget = null;
        }
        // A joint can span well beyond collider bounds. Moving its kinematic
        // endpoint must wake the attached island before contact detection and
        // constraint solving, even when the endpoint colliders never meet.
        for (const joint of this.joints.values()) {
            const a = this.bodies.get(joint.bodyA);
            const b = this.bodies.get(joint.bodyB);
            if (!a?.enabled || !b?.enabled) continue;
            if (a.type === 'kinematic' && this._isWaking(a)) this._wakeIsland(b, true);
            if (b.type === 'kinematic' && this._isWaking(b)) this._wakeIsland(a, true);
        }
    }

    _integrate(body, h, fraction) {
        body.previousPosition.copy(body.position);
        body.previousRotation.copy(body.rotation);
        if (!body.enabled) return;
        if (body.type === 'kinematic') {
            const path = body.kinematicPath;
            if (!path) return;
            body.position.copy(path.startPosition).lerp(path.targetPosition, fraction);
            body.rotation.copy(path.startRotation).slerp(path.targetRotation, fraction);
            body.poseVersion++;
            return;
        }
        if (!body.solverDynamic) return;
        const gravity = body.gravity || this.gravity;
        body.velocity.addScaledVector(gravity, body.gravityScale * h);
        body.velocity.addScaledVector(body.force, h / body.mass);
        body.velocity.multiplyScalar(Math.exp(-body.linearDamping * h));
        const locks = body.locks.translation;
        if (locks.x) body.velocity.x = 0;
        if (locks.y) body.velocity.y = 0;
        if (locks.z) body.velocity.z = 0;
        body.position.addScaledVector(body.velocity, h);

        const momentum = applyInertia(body, body.angularVelocity, scratch.a);
        const torque = scratch.b.copy(body.angularVelocity).cross(momentum).negate().add(body.torque);
        body.angularVelocity.addScaledVector(applyInverseInertia(body, torque, scratch.c), h);
        body.angularVelocity.multiplyScalar(Math.exp(-body.angularDamping * h));
        zeroLockedRotation(body, body.angularVelocity);
        integrateRotation(body.rotation, body.angularVelocity, h);
        updateWorldInverseInertia(body);
        body.poseVersion++;
    }

    _deriveVelocities(body, h) {
        if (!body.solverDynamic) return;
        body.velocity.subVectors(body.position, body.previousPosition).multiplyScalar(1 / h);
        const delta = scratch.q.copy(body.previousRotation).invert().premultiply(body.rotation);
        if (delta.w < 0) delta.set(-delta.x, -delta.y, -delta.z, -delta.w);
        const sine = Math.hypot(delta.x, delta.y, delta.z);
        const angle = 2 * Math.atan2(sine, delta.w);
        const scale = sine > 1e-12 ? angle / (sine * h) : 2 / h;
        body.angularVelocity.set(delta.x * scale, delta.y * scale, delta.z * scale);
        zeroLockedRotation(body, body.angularVelocity);
        const speed = body.velocity.length();
        if (speed > PHYSICS_LIMITS.maxLinearSpeed) {
            body.velocity.multiplyScalar(PHYSICS_LIMITS.maxLinearSpeed / speed);
        }
        const spin = body.angularVelocity.length();
        if (spin > PHYSICS_LIMITS.maxAngularSpeed) {
            body.angularVelocity.multiplyScalar(PHYSICS_LIMITS.maxAngularSpeed / spin);
        }
    }

    // ------------------------------------------------------------------
    // Contacts
    // ------------------------------------------------------------------

    _sweepExpansion(body, dt) {
        if (!body || !isSolverDynamic(body) && body.type !== 'kinematic') return CONTACT_MARGIN * 0.5;
        return CONTACT_MARGIN * 0.5 + body.velocity.length() * dt;
    }

    _pairVersion(body, proxy) {
        return body ? `b${body.poseVersion}:${body.sleeping ? 1 : 0}` : proxy;
    }

    // Broad phase: sort-and-sweep over every enabled proxy's AABB, grown by
    // the speculative margin and each side's travel this step. Pairs need at
    // least one body collider; raw proxies from other owners are static
    // obstacles. Each pair is reported once, from the lower body ID.
    _collectPairs(orderedBodies, dt) {
        const pairs = [];
        const capability = QUERY_CAPABILITIES.get(this);
        const entries = [];
        for (const proxy of this.queryService.proxies.values()) {
            if (!proxy.enabled) continue;
            const bodyId = this.proxyToBody.get(proxy.id);
            const body = bodyId ? this.bodies.get(bodyId) : null;
            const collider = body?.enabled
                ? body.colliders.find((entry) => this._proxyId(body, entry) === proxy.id && entry.enabled)
                : null;
            if (body && !collider) continue;
            const expansion = this._sweepExpansion(body, dt);
            const { min, max } = proxy.aabb;
            entries.push({
                proxy,
                body,
                collider,
                minX: min.x - expansion, maxX: max.x + expansion,
                minY: min.y - expansion, maxY: max.y + expansion,
                minZ: min.z - expansion, maxZ: max.z + expansion
            });
        }
        entries.sort((a, b) => a.minX - b.minX || (a.proxy.id < b.proxy.id ? -1 : 1));
        const optionsFor = new Map();
        const options = (entry) => {
            if (!optionsFor.has(entry.proxy)) {
                optionsFor.set(entry.proxy, {
                    triggers: 'include',
                    layers: entry.collider.layers,
                    mask: entry.collider.mask,
                    activeLayerOnly: false,
                    internalCapability: capability
                });
            }
            return optionsFor.get(entry.proxy);
        };
        const active = [];
        for (const entry of entries) {
            let write = 0;
            for (let index = 0; index < active.length; index++) {
                const other = active[index];
                if (other.maxX < entry.minX) continue;
                active[write++] = other;
                if (other.maxY < entry.minY || entry.maxY < other.minY
                    || other.maxZ < entry.minZ || entry.maxZ < other.minZ) continue;
                if (!entry.body && !other.body) continue;
                if (entry.body && entry.body === other.body) continue;
                // The body side owns the pair; between two bodies, the lower ID.
                const [own, target] = !other.body || (entry.body && entry.body.id < other.body.id)
                    ? [entry, other] : [other, entry];
                if (!this.queryService._filter(target.proxy, options(own))) continue;
                pairs.push({
                    body: own.body,
                    collider: own.collider,
                    ownProxy: own.proxy,
                    proxy: target.proxy,
                    otherBody: target.body
                });
            }
            active.length = write;
            active.push(entry);
        }
        // Deterministic order: by owning body, then proxy pair.
        pairs.sort((a, b) => (a.body.id < b.body.id ? -1 : a.body.id > b.body.id ? 1 : 0)
            || (a.ownProxy.id < b.ownProxy.id ? -1 : a.ownProxy.id > b.ownProxy.id ? 1 : 0)
            || (a.proxy.id < b.proxy.id ? -1 : a.proxy.id > b.proxy.id ? 1 : 0));
        return pairs;
    }

    _isWaking(body) {
        if (!body?.enabled) return false;
        if (body.editing === true) return true;
        if (body.type === 'kinematic') return body.velocity.lengthSq() > EPSILON
            || body.angularVelocity.lengthSq() > EPSILON;
        return isSolverDynamic(body) && (body.velocity.length() > body.sleepThreshold
            || body.angularVelocity.length() > body.sleepThreshold);
    }

    _detect(orderedBodies, dt) {
        const contacts = [];
        const collisions = new Map();
        const triggers = new Map();
        const links = [];
        const seen = new Set();
        const solving = [];
        // A world shape is immutable for this detection pass. Share its
        // derived polyhedron across all candidate pairs, then discard it.
        const shapeCache = new WeakMap();
        let overflow = 0;
        const pairs = this._collectPairs(orderedBodies, dt);
        // Wake sleeping islands that something moving is about to reach, before
        // any contact is built, so a sleeping stack is never a static wall.
        let woke = true;
        for (let pass = 0; woke && pass < 4; pass++) {
            woke = false;
            for (const { body, collider, proxy, otherBody } of pairs) {
                if (!otherBody || collider.trigger || proxy.trigger) continue;
                if (body.sleeping && body.type === 'dynamic' && this._isWaking(otherBody)) {
                    woke = this._wakeIsland(body, true) || woke;
                } else if (otherBody.sleeping && otherBody.type === 'dynamic' && this._isWaking(body)) {
                    woke = this._wakeIsland(otherBody, true) || woke;
                }
            }
        }
        for (const pair of pairs) {
            const { body, collider, ownProxy, proxy, otherBody } = pair;
            const key = stablePair(ownProxy.id, proxy.id);
            seen.add(key);
            const detail = {
                key,
                proxyA: ownProxy.id,
                proxyB: proxy.id,
                bodyA: body.id,
                bodyB: otherBody?.id || null,
                tick: this.tick
            };
            const participants = [
                { proxyId: ownProxy.id, ownerToken: body.ownerToken },
                { proxyId: proxy.id, ownerToken: otherBody?.ownerToken ?? proxy.ownerToken }
            ];
            if (collider.trigger || proxy.trigger) {
                if (SpatialMath.overlaps(ownProxy.worldShape, proxy.worldShape)) {
                    EVENT_PARTICIPANTS.set(detail, participants);
                    triggers.set(key, detail);
                }
                continue;
            }
            if (otherBody && this.noCollisionPairs.has(stablePair(body.id, otherBody.id))) continue;
            const solves = isSolverDynamic(body) || isSolverDynamic(otherBody);
            const versionA = this._pairVersion(body, ownProxy);
            const versionB = this._pairVersion(otherBody, proxy);
            const cached = this.pairCache.get(key);
            let generated;
            if (!solves && cached && cached.versionA === versionA && cached.versionB === versionB) {
                generated = cached.contacts;
            } else {
                const speed = (entry) => entry && (isSolverDynamic(entry) || entry.type === 'kinematic')
                    ? entry.velocity.length() : 0;
                const margin = solves ? CONTACT_MARGIN + (speed(body) + speed(otherBody)) * dt : CONTACT_SLOP;
                generated = generateContacts(ownProxy.worldShape, proxy.worldShape, margin, shapeCache);
                if (!solves) this.pairCache.set(key, { versionA, versionB, contacts: generated });
                else this.pairCache.delete(key);
            }
            if (!generated.length) continue;
            let deepest = generated[0];
            for (const entry of generated) if (entry.separation < deepest.separation) deepest = entry;
            const record = {
                detail,
                participants,
                touching: deepest.separation <= CONTACT_SLOP,
                engaged: false,
                deepest
            };
            if (otherBody && body.type === 'dynamic' && otherBody.type === 'dynamic' && record.touching) {
                links.push([body, otherBody]);
            }
            if (solves) {
                const friction = Math.sqrt(body.material.friction * (otherBody?.material?.friction ?? 0.5));
                const restitution = Math.max(body.material.restitution, otherBody?.material?.restitution || 0);
                record.rollingFriction = Math.sqrt(body.material.rollingFriction
                    * (otherBody?.material?.rollingFriction ?? DEFAULT_ROLLING_FRICTION));
                record.a = body;
                record.b = otherBody;
                record.contacts = [];
                record.rollingImpulse = new THREE.Vector3();
                solving.push(record);
                const inverseA = body.rotation.clone().invert();
                const inverseB = otherBody ? otherBody.rotation.clone().invert() : null;
                // Round shapes keep their contact on the support point facing
                // the normal (core point + radius), so a rolling ball's contact
                // stays at its bottom instead of rotating away mid-step.
                const radiusA = roundRadius(ownProxy.worldShape);
                const radiusB = roundRadius(proxy.worldShape);
                for (const entry of generated) {
                    if (contacts.length >= PHYSICS_LIMITS.maxContacts) { overflow++; break; }
                    const coreA = entry.pointA.clone().addScaledVector(entry.normal, -radiusA);
                    const coreB = entry.pointB.clone().addScaledVector(entry.normal, radiusB);
                    const contact = {
                        record,
                        a: body,
                        b: otherBody,
                        radiusA,
                        radiusB,
                        // Fixed for this solve, after the waking pass. Shock
                        // propagation must not turn an awake endpoint fixed.
                        fixedA: !isSolverDynamic(body) && body.type !== 'kinematic',
                        fixedB: !otherBody || !isSolverDynamic(otherBody) && otherBody.type !== 'kinematic',
                        localA: coreA.sub(body.position).applyQuaternion(inverseA),
                        localB: otherBody
                            ? coreB.sub(otherBody.position).applyQuaternion(inverseB)
                            : coreB,
                        normal: entry.normal.clone(),
                        friction,
                        restitution,
                        pointA: new THREE.Vector3(),
                        pointB: new THREE.Vector3(),
                        armA: new THREE.Vector3(),
                        armB: new THREE.Vector3(),
                        tangentImpulse: new THREE.Vector3(),
                        lambdaNormal: 0,
                        lambdaTangent: 0,
                        normalSpeed: 0,
                        normalImpulse: 0,
                        restitutionTarget: 0,
                        frictionLimit: 0,
                        normalMass: 0
                    };
                    this._contactArms(contact, true);
                    contacts.push(contact);
                    record.contacts.push(contact);
                }
            }
            collisions.set(key, record);
        }
        for (const key of this.pairCache.keys()) {
            if (!seen.has(key)) this.pairCache.delete(key);
        }
        // Order contacts bottom-up along gravity and remember the lower body of
        // each dynamic pair for the shock-propagation pass.
        const up = this.gravity.lengthSq() > EPSILON ? this.gravity.clone().normalize().negate() : null;
        if (up) {
            const height = (body) => (body && isSolverDynamic(body) ? body.position.dot(up) : -Infinity);
            for (const contact of contacts) {
                const heightA = height(contact.a);
                const heightB = height(contact.b);
                contact.level = Math.min(heightA, heightB);
                // Only supporting contacts (mostly vertical normals) propagate
                // shock; side-by-side bodies keep full two-way coupling.
                contact.supporting = Math.abs(contact.normal.dot(up)) > 0.7;
                contact.lower = null;
            }
            contacts.sort((left, right) => left.level - right.level);
            // A lower body may only be treated as immovable when a chain of
            // supporting contacts grounds it. A plank hanging from joints is
            // not grounded: freezing it pushed a boulder up with no reaction
            // every substep and kept a loaded rope bridge swinging forever.
            // Below full substeps (adaptive quality under budget pressure) a
            // heavy body would sink through a light hanging support instead,
            // so starved steps trade that energy for holding the load.
            const starved = this.substeps < this.baseSubsteps;
            const grounded = new Set();
            for (let pass = 0, changed = true; changed && pass < 8; pass++) {
                changed = false;
                for (const contact of contacts) {
                    if (!contact.supporting) continue;
                    const dynamicA = isSolverDynamic(contact.a);
                    const dynamicB = isSolverDynamic(contact.b);
                    let upper = null;
                    if (dynamicA && !dynamicB) upper = contact.a;
                    else if (dynamicB && !dynamicA) upper = contact.b;
                    else if (dynamicA && dynamicB) {
                        const lower = height(contact.a) <= height(contact.b) ? contact.a : contact.b;
                        if (!grounded.has(lower.id)) {
                            if (starved) contact.lower = lower;
                            continue;
                        }
                        contact.lower = lower;
                        upper = lower === contact.a ? contact.b : contact.a;
                    }
                    if (upper && !grounded.has(upper.id)) {
                        grounded.add(upper.id);
                        changed = true;
                    }
                }
            }
        }
        this.contactOverflow += overflow;
        return { contacts, collisions, triggers, links, solving };
    }

    _contactArms(contact, initialize = false) {
        if (!contact.fixedA || initialize) {
            worldPoint(contact.a, contact.localA, contact.pointA).addScaledVector(contact.normal, contact.radiusA);
            contact.armA.subVectors(contact.pointA, contact.a.position);
        }
        if (!contact.fixedB || initialize) {
            worldPoint(contact.b, contact.localB, contact.pointB).addScaledVector(contact.normal, -contact.radiusB);
            if (contact.b) contact.armB.subVectors(contact.pointB, contact.b.position);
        }
        return contact.b ? contact.armB : null;
    }

    // With `shock`, the lower body of a dynamic pair is treated as immovable
    // so support propagates up a stack in one bottom-up sweep (Guendelman 2003).
    _solveContactNormal(contact, shock = false) {
        const { a, b, normal } = contact;
        const armB = this._contactArms(contact);
        const separation = scratch.c.subVectors(contact.pointB, contact.pointA).dot(normal);
        if (separation >= 0) return;
        const movesA = !(shock && contact.lower === a);
        const movesB = !(shock && contact.lower === b);
        const w = (movesA ? generalizedInverseMass(a, contact.armA, normal) : 0)
            + (movesB ? generalizedInverseMass(b, armB, normal) : 0);
        if (w <= EPSILON) return;
        const lambda = -separation / w;
        contact.lambdaNormal += lambda;
        contact.record.engaged = true;
        scratch.impulse.copy(normal).multiplyScalar(lambda);
        if (movesA) applyPositionalImpulse(a, contact.armA, scratch.impulse, -1);
        if (movesB) applyPositionalImpulse(b, armB, scratch.impulse, 1);
    }

    // Static friction: cancel tangential slip accumulated over the substep
    // while the contact stays inside its friction cone.
    _solveContactFriction(contact, shock = false) {
        if (contact.lambdaNormal <= 0 || contact.friction <= 0) return;
        const { a, b, normal } = contact;
        const movesA = !(shock && contact.lower === a);
        const movesB = !(shock && contact.lower === b);
        const armB = this._contactArms(contact);
        previousMaterialPoint(a, contact.pointA, scratch.a);
        previousMaterialPoint(b, contact.pointB, scratch.b);
        const slip = scratch.c.subVectors(contact.pointA, scratch.a).sub(contact.pointB).add(scratch.b);
        slip.addScaledVector(normal, -slip.dot(normal));
        const length = slip.length();
        if (length <= EPSILON) return;
        slip.multiplyScalar(1 / length);
        const w = (movesA ? generalizedInverseMass(a, contact.armA, slip) : 0)
            + (movesB ? generalizedInverseMass(b, armB, slip) : 0);
        if (w <= EPSILON) return;
        const lambda = length / w;
        if (contact.lambdaTangent + lambda > contact.friction * contact.lambdaNormal) return;
        contact.lambdaTangent += lambda;
        scratch.impulse.copy(slip).multiplyScalar(lambda);
        if (movesA) applyPositionalImpulse(a, contact.armA, scratch.impulse, -1);
        if (movesB) applyPositionalImpulse(b, armB, scratch.impulse, 1);
    }

    _relativeContactVelocity(contact, armB, out) {
        pointVelocity(contact.b, armB, scratch.velocityB);
        pointVelocity(contact.a, contact.armA, scratch.velocityA);
        return out.subVectors(scratch.velocityB, scratch.velocityA);
    }

    // Velocity pass setup: arms are fixed for the pass, restitution uses the
    // approach speed from before this substep's position solve, and Coulomb
    // friction is bounded by the normal impulse the position solve delivered.
    _prepareContactVelocity(contact, h, restitutionThreshold) {
        contact.velocityActive = contact.lambdaNormal > 0;
        if (!contact.velocityActive) return;
        const armB = this._contactArms(contact);
        contact.normalMass = generalizedInverseMass(contact.a, contact.armA, contact.normal)
            + generalizedInverseMass(contact.b, armB, contact.normal);
        const restitution = Math.abs(contact.normalSpeed) > restitutionThreshold ? contact.restitution : 0;
        contact.restitutionTarget = Math.max(-restitution * contact.normalSpeed, 0);
        contact.frictionLimit = contact.friction * contact.lambdaNormal / h;
        contact.normalImpulse = 0;
        contact.tangentImpulse.set(0, 0, 0);
    }

    _solveContactVelocity(contact) {
        if (!contact.velocityActive) return;
        const { a, b, normal } = contact;
        const armB = b ? contact.armB : null;
        const relative = this._relativeContactVelocity(contact, armB, scratch.c);
        const normalSpeed = relative.dot(normal);
        relative.addScaledVector(normal, -normalSpeed);
        const tangentSpeed = relative.length();
        if (tangentSpeed > EPSILON && contact.frictionLimit > 0) {
            relative.multiplyScalar(1 / tangentSpeed);
            const w = generalizedInverseMass(a, contact.armA, relative) + generalizedInverseMass(b, armB, relative);
            if (w > EPSILON) {
                // Accumulate and clamp to the friction cone across iterations.
                const previous = scratch.a.copy(contact.tangentImpulse);
                contact.tangentImpulse.addScaledVector(relative, -tangentSpeed / w);
                const magnitude = contact.tangentImpulse.length();
                if (magnitude > contact.frictionLimit) {
                    contact.tangentImpulse.multiplyScalar(contact.frictionLimit / magnitude);
                }
                scratch.impulse.subVectors(contact.tangentImpulse, previous);
                applyVelocityImpulse(a, contact.armA, scratch.impulse, -1);
                applyVelocityImpulse(b, armB, scratch.impulse, 1);
            }
        }
        if (contact.normalMass <= EPSILON) return;
        const currentNormal = this._relativeContactVelocity(contact, armB, scratch.c).dot(normal);
        const delta = (contact.restitutionTarget - currentNormal) / contact.normalMass;
        contact.normalImpulse += delta;
        scratch.impulse.copy(normal).multiplyScalar(delta);
        applyVelocityImpulse(a, contact.armA, scratch.impulse, -1);
        applyVelocityImpulse(b, armB, scratch.impulse, 1);
    }

    // Rolling and spinning resistance: oppose the pair's relative angular
    // velocity with an angular impulse bounded by arm × normal impulse.
    _prepareRollingResistance(record, h) {
        let normal = 0;
        for (const contact of record.contacts) normal += Math.max(0, contact.lambdaNormal);
        record.rollingLimit = record.rollingFriction * normal / h;
        record.rollingImpulse.set(0, 0, 0);
    }

    _solveRollingResistance(record) {
        if (!(record.rollingLimit > 0)) return;
        const { a, b } = record;
        const relative = scratch.c.copy(b && isSolverDynamic(b) ? b.angularVelocity : ORIGIN)
            .sub(isSolverDynamic(a) ? a.angularVelocity : ORIGIN);
        const speed = relative.length();
        if (speed <= EPSILON) return;
        relative.multiplyScalar(1 / speed);
        const w = angularInverseMass(a, relative) + angularInverseMass(b, relative);
        if (w <= EPSILON) return;
        const previous = scratch.a.copy(record.rollingImpulse);
        record.rollingImpulse.addScaledVector(relative, -speed / w);
        const magnitude = record.rollingImpulse.length();
        if (magnitude > record.rollingLimit) record.rollingImpulse.multiplyScalar(record.rollingLimit / magnitude);
        scratch.impulse.subVectors(record.rollingImpulse, previous);
        applyAngularVelocityImpulse(a, scratch.impulse, -1);
        applyAngularVelocityImpulse(b, scratch.impulse, 1);
    }

    _recordNormalSpeeds(contacts) {
        for (const contact of contacts) {
            contact.lambdaNormal = 0;
            contact.lambdaTangent = 0;
            const armB = this._contactArms(contact);
            contact.normalSpeed = this._relativeContactVelocity(contact, armB, scratch.c).dot(contact.normal);
        }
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

    _collisionEvents(records) {
        const current = new Map();
        for (const [key, record] of records) {
            if (!record.touching && !record.engaged) continue;
            const deepest = record.deepest;
            // Event normals keep the historical convention: they push A out of B.
            const collision = {
                ...record.detail,
                point: vectorRecord(deepest.pointA.clone().add(deepest.pointB).multiplyScalar(0.5)),
                normal: vectorRecord(deepest.normal.clone().negate()),
                penetration: Math.max(0, -deepest.separation)
            };
            EVENT_PARTICIPANTS.set(collision, record.participants);
            current.set(key, collision);
        }
        return current;
    }

    // ------------------------------------------------------------------
    // Sleeping islands
    // ------------------------------------------------------------------

    _wakeIsland(body, immediate = false) {
        if (!body || body.type !== 'dynamic' || !body.sleeping) return false;
        const island = body.island;
        const members = island == null ? [body]
            : [...this.bodies.values()].filter((entry) => entry.island === island && entry.sleeping);
        for (const member of members) {
            member.sleeping = false;
            member.sleepTimer = 0;
            if (!immediate) continue;
            member.solverDynamic = member.enabled && member.type === 'dynamic'
                && !member.editing && member.heldSince == null;
            member.inverseMass = member.solverDynamic ? 1 / member.mass : 0;
            member.previousPosition.copy(member.position);
            member.previousRotation.copy(member.rotation);
            updateWorldInverseInertia(member);
        }
        return members.length > 0;
    }

    _updateSleeping(orderedBodies, links, dt) {
        const dynamic = orderedBodies.filter((body) => body.type === 'dynamic' && body.enabled);
        const parent = new Map(dynamic.map((body) => [body.id, body.id]));
        const find = (id) => {
            let root = id;
            while (parent.get(root) !== root) root = parent.get(root);
            while (parent.get(id) !== root) {
                const next = parent.get(id);
                parent.set(id, root);
                id = next;
            }
            return root;
        };
        const union = (a, b) => {
            if (!parent.has(a) || !parent.has(b)) return;
            const rootA = find(a);
            const rootB = find(b);
            if (rootA !== rootB) parent.set(rootA < rootB ? rootB : rootA, rootA < rootB ? rootA : rootB);
        };
        for (const [a, b] of links) union(a.id, b.id);
        const driven = new Set();
        for (const joint of this.joints.values()) {
            union(joint.bodyA, joint.bodyB);
            if (joint.motor) {
                driven.add(joint.bodyA);
                driven.add(joint.bodyB);
            }
        }
        for (const body of dynamic) {
            if (driven.has(body.id)) {
                body.sleeping = false;
                body.sleepTimer = 0;
                continue;
            }
            if (body.sleeping) continue;
            const thresholdSq = body.sleepThreshold * body.sleepThreshold;
            if (body.canSleep && body.velocity.lengthSq() <= thresholdSq
                && body.angularVelocity.lengthSq() <= thresholdSq) {
                body.sleepTimer += dt;
            } else {
                body.sleepTimer = 0;
            }
        }
        const islands = new Map();
        for (const body of dynamic) {
            const root = find(body.id);
            body.island = root;
            if (!islands.has(root)) islands.set(root, []);
            islands.get(root).push(body);
        }
        for (const members of islands.values()) {
            const restful = members.every((body) => body.canSleep
                && (body.sleeping || body.sleepTimer >= body.sleepDelay));
            if (restful) {
                for (const body of members) {
                    body.sleeping = true;
                    body.velocity.set(0, 0, 0);
                    body.angularVelocity.set(0, 0, 0);
                }
            } else if (members.some((body) => body.sleeping)) {
                for (const body of members) {
                    if (body.sleeping) {
                        body.sleeping = false;
                        body.sleepTimer = 0;
                    }
                }
            }
        }
    }

    _recoverInvalidBodies(orderedBodies) {
        for (const body of orderedBodies) {
            const values = [body.position, body.velocity, body.angularVelocity];
            const valid = values.every((value) => Number.isFinite(value.x + value.y + value.z))
                && Number.isFinite(body.rotation.x + body.rotation.y + body.rotation.z + body.rotation.w);
            if (valid) continue;
            const authored = body.authoredConfiguration || {};
            body.position.copy(vec(authored.position));
            body.rotation.copy(quat(authored.rotation || authored.quaternion));
            body.velocity.set(0, 0, 0);
            body.angularVelocity.set(0, 0, 0);
            body.poseVersion++;
            this.recoveredBodies++;
        }
    }

    fixedStep() {
        const dt = this.fixedDelta;
        const orderedBodies = [...this.bodies.values()].sort(compareIds);
        const orderedJoints = [...this.joints.values()].sort(compareIds);
        this._prepareBodies(orderedBodies, dt);
        if (this.pendingStabilization) {
            // Held endpoints cannot be corrected yet. Keep their joints
            // pending until release, before integration can turn snapping into
            // velocity, while allowing unrelated ready joints to stabilize.
            const ready = orderedJoints.filter((joint) => joint.pendingStabilization
                && this.bodies.get(joint.bodyA)?.heldSince == null
                && this.bodies.get(joint.bodyB)?.heldSince == null);
            if (ready.length) this._stabilizeJoints(orderedJoints);
            for (const joint of ready) joint.pendingStabilization = false;
            this.pendingStabilization = orderedJoints.some((joint) => joint.pendingStabilization);
        }
        const { contacts, collisions, triggers, links, solving } = this._detect(orderedBodies, dt);
        this.lastContactCount = contacts.length;
        // Detection can wake sleeping islands. Build work lists afterward so
        // an impact is solved immediately while resting islands do no substep work.
        const movingBodies = orderedBodies.filter((body) => body.solverDynamic || body.kinematicPath);
        const activeJoints = orderedJoints.filter((joint) =>
            isSolverDynamic(this.bodies.get(joint.bodyA)) || isSolverDynamic(this.bodies.get(joint.bodyB)));
        const jointGroups = groupJointsByBodyPair(activeJoints);
        const substeps = this.substeps;
        const h = dt / substeps;
        const gravityMagnitude = this.gravity.length();
        const restitutionThreshold = Math.max(0.2, 2 * gravityMagnitude * h);
        for (let substep = 0; movingBodies.length && substep < substeps; substep++) {
            const fraction = (substep + 1) / substeps;
            for (const body of movingBodies) this._integrate(body, h, fraction);
            this._recordNormalSpeeds(contacts);
            for (const joint of activeJoints) {
                joint.lambdas.rotation.value = 0;
                joint.lambdas.point.value = 0;
            }
            for (let iteration = 0; iteration < this.constraintIterations; iteration++) {
                const shock = iteration === this.constraintIterations - 1 && this.constraintIterations > 1;
                for (const group of jointGroups) {
                    // Joints coupling the same two bodies (two hinges along a
                    // plank edge) converge locally; one sequential pass leaves
                    // the first under-solved and slowly tilts the structure.
                    const passes = group.length > 1 ? SHARED_PAIR_PASSES : 1;
                    for (let pass = 0; pass < passes; pass++) {
                        for (const joint of group) this._solveJointPositions(joint, h);
                    }
                }
                for (const contact of contacts) this._solveContactNormal(contact, shock);
                for (const contact of contacts) this._solveContactFriction(contact, shock);
            }
            for (const body of movingBodies) this._deriveVelocities(body, h);
            for (const contact of contacts) this._prepareContactVelocity(contact, h, restitutionThreshold);
            for (const record of solving) this._prepareRollingResistance(record, h);
            for (let iteration = 0; iteration < this.velocityIterations; iteration++) {
                for (const contact of contacts) this._solveContactVelocity(contact);
                for (const record of solving) this._solveRollingResistance(record);
            }
            for (const joint of activeJoints) this._solveJointVelocities(joint, h);
        }
        for (const body of orderedBodies) {
            body.force.set(0, 0, 0);
            body.torque.set(0, 0, 0);
            body.kinematicPath = null;
        }
        this._recoverInvalidBodies(orderedBodies);
        for (const body of orderedBodies) this._syncBodyProxies(body);
        const currentCollisions = this._collisionEvents(collisions);
        this._reconcilePairs('collision', this.activeCollisions, currentCollisions);
        this._reconcilePairs('trigger', this.activeTriggers, triggers);
        this.activeCollisions = currentCollisions;
        this.activeTriggers = triggers;
        this._updateSleeping(orderedBodies, links, dt);
        this.tick++;
    }

    // Reacts to sustained cost (a moving average), not to the spikes of a
    // freshly spawned pile settling, and never drops below four substeps:
    // fewer let long joint chains gain energy.
    _adaptQuality(cost) {
        this.lastFixedStepMs = cost;
        this.averageStepMs = this.averageStepMs
            ? this.averageStepMs + (cost - this.averageStepMs) * 0.05 : cost;
        const floor = Math.min(this.baseSubsteps, 4);
        if (this.averageStepMs > this.stepBudgetMs * 0.9 && this.substeps > floor) {
            this.substeps = Math.max(floor, this.substeps - 1);
            this.averageStepMs *= 0.8;
            this.calmSteps = 0;
        } else if (this.averageStepMs < this.stepBudgetMs * 0.6) {
            if (++this.calmSteps >= 90 && this.substeps < this.baseSubsteps) {
                this.substeps++;
                this.calmSteps = 0;
            }
        } else {
            this.calmSteps = 0;
        }
    }

    step(deltaTime) {
        const delta = Math.max(0, finite(deltaTime, 0));
        this.accumulator += delta;
        let steps = 0;
        const clock = globalThis.performance?.now ? () => globalThis.performance.now() : () => Date.now();
        const started = this.adaptiveQuality ? clock() : 0;
        while (this.accumulator + EPSILON >= this.fixedDelta && steps < this.maxCatchUpSteps) {
            const stepStarted = this.adaptiveQuality ? clock() : 0;
            this.fixedStep();
            this.accumulator -= this.fixedDelta;
            steps++;
            if (!this.adaptiveQuality) continue;
            const now = clock();
            this._adaptQuality(now - stepStarted);
            if (now - started >= this.stepBudgetMs) break;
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
            contactCount: this.lastContactCount,
            contactOverflow: this.contactOverflow,
            substeps: this.substeps,
            baseSubsteps: this.baseSubsteps,
            lastFixedStepMs: this.lastFixedStepMs,
            averageStepMs: this.averageStepMs,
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
        this.noCollisionPairs.clear();
        this.pairCache.clear();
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
