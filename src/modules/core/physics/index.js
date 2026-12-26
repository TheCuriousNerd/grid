// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { createGridFloorShape, gridFloorKey, normalizeGridFloor } from '../scene/GridFloor.js';
import {
    SPATIAL_QUERY_LIMITS,
    SpatialQueryService,
    normalizeSpatialShape
} from './SpatialQueryService.js';
import { PHYSICS_LIMITS, PhysicsWorld } from './PhysicsWorld.js';
import { registerPhysicsLabConsoleCommand } from './PhysicsLab.js';
import {
    CHARACTER_CONTROLLER_LIMITS,
    CapsuleCharacterController
} from './CharacterController.js';
import {
    clearEntityPersistenceTransform,
    setEntityPersistenceTransform
} from '../entities/Entity.js';
import { usesSharedPlayback } from '../components/SharedPlaybackReplication.js';
import { REQUIRED_COMPONENT_CPU } from '../components/ComponentScheduler.js';

const CONTROLLER_LIMIT = 128;
const MAX_DIMENSION = 10000;
const MAX_LAYER_MASK = 0xffff;
const PHYSICS_TASK_ID = 'core.physics:fixed-step';
const PHYSICS_INSTANCE_ID = 'core.physics';
const SYSTEM_GROUND_ID = 'core.physics:ground';
const INTERNAL_QUERY_CAPABILITIES = new WeakMap();
const RIGID_BODY_REPLICATION_STATE_VERSION = 1;
const MAX_REPLICATED_PHYSICS_VALUE = 1e9;

export const CORE_PHYSICS_LIMITS = Object.freeze({
    ...SPATIAL_QUERY_LIMITS,
    ...PHYSICS_LIMITS,
    ...CHARACTER_CONTROLLER_LIMITS,
    maxControllers: CONTROLLER_LIMIT
});

function finite(value, fallback = 0, minimum = -Infinity, maximum = Infinity) {
    const number = Number(value);
    return Number.isFinite(number)
        ? THREE.MathUtils.clamp(number, minimum, maximum)
        : fallback;
}

function integer(value, fallback = 0, minimum = -Infinity, maximum = Infinity) {
    return Math.trunc(finite(value, fallback, minimum, maximum));
}

function clonePlain(value, fallback = null) {
    try {
        if (typeof globalThis.structuredClone === 'function') {
            return globalThis.structuredClone(value);
        }
        return JSON.parse(JSON.stringify(value));
    } catch {
        try {
            return JSON.parse(JSON.stringify(value));
        } catch {
            return fallback;
        }
    }
}

function stableId(value, label) {
    const id = String(value || '').trim();
    if (!id || id.length > 512) throw new Error(`${label} requires a stable string id`);
    return id;
}

function codeUnitCompare(a, b) {
    const left = String(a);
    const right = String(b);
    if (left === right) return 0;
    return left < right ? -1 : 1;
}

function requireOwner(ownerToken, label) {
    if (ownerToken === null || ownerToken === undefined) {
        throw new Error(`${label} requires an owner token`);
    }
    return ownerToken;
}

function vector(value, fallback = { x: 0, y: 0, z: 0 }) {
    if (value?.isVector3) return value.clone();
    return new THREE.Vector3(
        finite(value?.x, fallback.x),
        finite(value?.y, fallback.y),
        finite(value?.z, fallback.z)
    );
}

function quaternion(value) {
    if (value?.isQuaternion) return value.clone().normalize();
    if (value?.isEuler) return new THREE.Quaternion().setFromEuler(value);
    if (Number.isFinite(Number(value?.w))) {
        const result = new THREE.Quaternion(
            finite(value.x), finite(value.y), finite(value.z), finite(value.w, 1));
        return result.lengthSq() > 1e-12 ? result.normalize() : new THREE.Quaternion();
    }
    return new THREE.Quaternion().setFromEuler(new THREE.Euler(
        finite(value?.x), finite(value?.y), finite(value?.z), value?.order || 'XYZ'));
}

function degreesQuaternion(value) {
    return new THREE.Quaternion().setFromEuler(new THREE.Euler(
        THREE.MathUtils.degToRad(finite(value?.x)),
        THREE.MathUtils.degToRad(finite(value?.y)),
        THREE.MathUtils.degToRad(finite(value?.z))
    ));
}

function vectorRecord(value) {
    return { x: value.x, y: value.y, z: value.z };
}

function quaternionRecord(value) {
    return { x: value.x, y: value.y, z: value.z, w: value.w };
}

function finiteVectorRecord(value, maximum = MAX_REPLICATED_PHYSICS_VALUE) {
    return !!value
        && ['x', 'y', 'z'].every((axis) =>
            Number.isFinite(value[axis]) && Math.abs(value[axis]) <= maximum);
}

function finiteQuaternionRecord(value) {
    if (!value || !['x', 'y', 'z', 'w'].every((axis) => Number.isFinite(value[axis]))) {
        return false;
    }
    const lengthSquared = value.x ** 2 + value.y ** 2 + value.z ** 2 + value.w ** 2;
    return lengthSquared > 1e-12 && lengthSquared < 1e6;
}

function validateRigidBodyReplicationState(state) {
    return !!state
        && typeof state === 'object'
        && !Array.isArray(state)
        && state.stateVersion === RIGID_BODY_REPLICATION_STATE_VERSION
        && typeof state.enabled === 'boolean'
        && state.bodyType === 'dynamic'
        && finiteVectorRecord(state.position)
        && finiteQuaternionRecord(state.rotation)
        && finiteVectorRecord(state.velocity)
        && finiteVectorRecord(state.angularVelocity)
        && typeof state.sleeping === 'boolean';
}

function interpolateRigidBodyReplicationState(from, to, alpha) {
    const amount = THREE.MathUtils.clamp(Number(alpha) || 0, 0, 1);
    const interpolateVector = (left, right) => ({
        x: THREE.MathUtils.lerp(left.x, right.x, amount),
        y: THREE.MathUtils.lerp(left.y, right.y, amount),
        z: THREE.MathUtils.lerp(left.z, right.z, amount)
    });
    const rotation = quaternion(from.rotation).slerp(quaternion(to.rotation), amount);
    return {
        ...to,
        position: interpolateVector(from.position, to.position),
        rotation: quaternionRecord(rotation),
        velocity: interpolateVector(from.velocity, to.velocity),
        angularVelocity: interpolateVector(from.angularVelocity, to.angularVelocity),
        sleeping: amount < 1 ? from.sleeping : to.sleeping
    };
}

function captureObjectTransform(object) {
    const position = vector(object?.position);
    const rotation = quaternion(object?.quaternion || object?.rotation);
    const scale = vector(object?.scale, { x: 1, y: 1, z: 1 });
    return { position, rotation, scale };
}

function cloneTransform(transform) {
    return {
        position: transform.position.clone(),
        rotation: transform.rotation.clone(),
        scale: transform.scale.clone()
    };
}

function transformRecord(transform) {
    return {
        position: vectorRecord(transform.position),
        rotation: quaternionRecord(transform.rotation),
        scale: vectorRecord(transform.scale)
    };
}

function persistenceTransformRecord(transform) {
    const rotation = new THREE.Euler().setFromQuaternion(transform.rotation, 'XYZ');
    return {
        position: vectorRecord(transform.position),
        rotation: vectorRecord(rotation),
        scale: vectorRecord(transform.scale)
    };
}

function mergeProxyConfiguration(current = {}, patch = {}) {
    const next = clonePlain(patch, {});
    const currentTransform = current?.transform && typeof current.transform === 'object'
        ? current.transform : {};
    const patchTransform = next?.transform && typeof next.transform === 'object'
        ? next.transform : {};
    const merged = {
        ...current,
        ...next,
        metadata: next.metadata
            ? { ...(current.metadata || {}), ...next.metadata }
            : current.metadata
    };
    const hasTransform = current.transform || next.transform
        || current.position || current.center || current.rotation || current.quaternion || current.scale
        || next.position || next.center || next.rotation || next.quaternion || next.scale;
    if (hasTransform) {
        merged.transform = {
            position: patchTransform.position ?? patchTransform.center
                ?? next.position ?? next.center
                ?? currentTransform.position ?? currentTransform.center
                ?? current.position ?? current.center,
            rotation: patchTransform.rotation ?? patchTransform.quaternion
                ?? next.rotation ?? next.quaternion
                ?? currentTransform.rotation ?? currentTransform.quaternion
                ?? current.rotation ?? current.quaternion,
            scale: patchTransform.scale ?? next.scale
                ?? currentTransform.scale ?? current.scale
        };
        for (const key of Object.keys(merged.transform)) {
            if (merged.transform[key] === undefined) delete merged.transform[key];
        }
    }
    return merged;
}

function publicQueryOptions(options = {}) {
    const sanitized = { ...(options && typeof options === 'object' ? options : {}) };
    sanitized.activeLayerOnly = true;
    delete sanitized.permission;
    delete sanitized.internalCapability;
    return sanitized;
}

function transformsMatch(a, b, epsilon = 1e-8) {
    if (!a || !b) return false;
    return a.position.distanceToSquared(b.position) <= epsilon * epsilon
        && a.scale.distanceToSquared(b.scale) <= epsilon * epsilon
        && 1 - Math.abs(a.rotation.dot(b.rotation)) <= epsilon;
}

function applyObjectTransform(object, transform) {
    if (!object || !transform) return false;
    object.position?.copy?.(transform.position);
    if (object.rotation?.isEuler) object.rotation.setFromQuaternion(transform.rotation, object.rotation.order);
    else if (object.quaternion?.copy) object.quaternion.copy(transform.rotation);
    object.scale?.copy?.(transform.scale);
    if (object.mesh) {
        object.mesh.position?.copy?.(transform.position);
        if (object.mesh.quaternion?.copy) object.mesh.quaternion.copy(transform.rotation);
        else object.mesh.rotation?.setFromQuaternion?.(transform.rotation);
        object.mesh.scale?.copy?.(transform.scale);
        object.mesh.updateMatrixWorld?.(true);
    }
    return true;
}

function layerIdFor(context) {
    return context?.host?.layerId
        ?? context?.grid?.modules?.get?.('core.spaces')?.api?.getActiveLayer?.()
        ?? null;
}

function componentAuthority(context, object) {
    return {
        layerId: layerIdFor(context),
        ownerId: object?.data?.owner || null,
        targetAccess: clonePlain(object?.data?.mutationAccess, null)
    };
}

function componentProperties(context) {
    return context?.getComponent?.()?.properties || context?.component?.properties || {};
}

function normalizedBodyType(value) {
    return ['static', 'kinematic', 'dynamic'].includes(value) ? value : 'static';
}

function colliderShape(properties = {}) {
    const type = String(properties.shape || 'box');
    if (type === 'sphere') {
        return { type, radius: finite(properties.radius, 0.5, 0.001, MAX_DIMENSION) };
    }
    if (type === 'capsule') {
        return {
            type,
            radius: finite(properties.radius, 0.35, 0.001, MAX_DIMENSION),
            halfHeight: finite(properties.halfHeight, 0.5, 0, MAX_DIMENSION)
        };
    }
    if (type === 'convex' || type === 'static-mesh') {
        return {
            type,
            static: type === 'static-mesh',
            vertices: clonePlain(properties.vertices, []),
            indices: clonePlain(properties.indices, [])
        };
    }
    return {
        type: 'box',
        halfExtents: vectorRecord(vector(properties.halfExtents, { x: 0.5, y: 0.5, z: 0.5 }))
    };
}

function colliderConfiguration(properties = {}, metadata = {}) {
    const localOffset = vector(properties.localOffset);
    const localRotation = degreesQuaternion(properties.localRotation);
    const shapeScale = vector(properties.shapeScale, { x: 1, y: 1, z: 1 });
    shapeScale.set(
        Math.max(0.001, Math.abs(shapeScale.x)),
        Math.max(0.001, Math.abs(shapeScale.y)),
        Math.max(0.001, Math.abs(shapeScale.z))
    );
    return {
        shape: colliderShape(properties),
        localOffset,
        localRotation,
        shapeScale,
        enabled: properties.enabled !== false,
        trigger: properties.trigger === true,
        layers: integer(properties.layers, 1, 0, MAX_LAYER_MASK) & MAX_LAYER_MASK,
        mask: integer(properties.mask, MAX_LAYER_MASK, 0, MAX_LAYER_MASK) & MAX_LAYER_MASK,
        metadata: {
            ...clonePlain(properties.metadata, {}),
            ...metadata,
            walkable: properties.walkable !== false
        }
    };
}

function localColliderForBody(configuration, objectTransform, id) {
    const offset = configuration.localOffset.clone().multiply(objectTransform.scale);
    const scale = configuration.shapeScale.clone().multiply(objectTransform.scale);
    scale.set(Math.abs(scale.x) || 1, Math.abs(scale.y) || 1, Math.abs(scale.z) || 1);
    return {
        id,
        shape: configuration.shape,
        position: vectorRecord(offset),
        rotation: quaternionRecord(configuration.localRotation),
        scale: vectorRecord(scale),
        enabled: configuration.enabled,
        trigger: configuration.trigger,
        layers: configuration.layers,
        mask: configuration.mask,
        metadata: configuration.metadata
    };
}

function standaloneColliderDescriptor(record) {
    const objectTransform = captureObjectTransform(record.object);
    const offset = record.configuration.localOffset.clone()
        .multiply(objectTransform.scale)
        .applyQuaternion(objectTransform.rotation);
    const rotation = objectTransform.rotation.clone().multiply(record.configuration.localRotation);
    const scale = objectTransform.scale.clone().multiply(record.configuration.shapeScale);
    return {
        id: record.proxyId,
        shape: record.configuration.shape,
        transform: {
            position: vectorRecord(objectTransform.position.clone().add(offset)),
            rotation: quaternionRecord(rotation),
            scale: vectorRecord(scale)
        },
        enabled: record.configuration.enabled,
        trigger: record.configuration.trigger,
        layers: record.configuration.layers,
        mask: record.configuration.mask,
        metadata: record.configuration.metadata
    };
}

function navigationReference(value) {
    if (typeof value === 'string') return { objectId: value, componentId: null };
    if (!value || typeof value !== 'object') return { objectId: null, componentId: null };
    return {
        objectId: typeof value.objectId === 'string' && value.objectId
            ? value.objectId : null,
        componentId: typeof value.componentId === 'string' && value.componentId
            ? value.componentId : null
    };
}

function navigationSourceForCollider(record) {
    const descriptor = standaloneColliderDescriptor(record);
    const metadata = clonePlain(descriptor.metadata, {}) || {};
    return {
        id: `physics-collider:${record.id}`,
        enabled: descriptor.enabled !== false,
        walkable: metadata.walkable !== false && descriptor.trigger !== true,
        solid: descriptor.trigger !== true,
        area: String(metadata.navigationArea || metadata.area || 'default').slice(0, 128),
        cost: finite(metadata.navigationCost ?? metadata.cost, 1, 0.001, 100000),
        shape: clonePlain(descriptor.shape, null),
        transform: clonePlain(descriptor.transform, null),
        metadata: {
            ...metadata,
            objectId: record.objectId,
            componentId: record.id,
            source: 'core.physics'
        }
    };
}

function bodyConfiguration(record, colliders, includeInitialState) {
    const properties = record.properties;
    const transform = captureObjectTransform(record.object);
    const type = normalizedBodyType(properties.bodyType);
    const configuration = {
        id: record.id,
        type,
        enabled: properties.enabled !== false,
        position: vectorRecord(transform.position),
        rotation: quaternionRecord(transform.rotation),
        mass: finite(properties.mass, 1, 0.0001, 1000000),
        gravityScale: finite(properties.gravityScale, 1, -100, 100),
        linearDamping: finite(properties.linearDamping, 0.05, 0, 100),
        angularDamping: finite(properties.angularDamping, 0.05, 0, 100),
        friction: finite(properties.friction, 0.5, 0, 4),
        restitution: finite(properties.restitution, 0, 0, 1),
        rollingFriction: finite(properties.rollingFriction, 0.002, 0, 1),
        canSleep: properties.canSleep !== false,
        sleepThreshold: finite(properties.sleepThreshold, 0.02, 0, 100),
        sleepDelay: finite(properties.sleepDelay, 0.5, 0, 100),
        locks: {
            translation: {
                x: properties.lockPositionX === true,
                y: properties.lockPositionY === true,
                z: properties.lockPositionZ === true
            },
            rotation: {
                x: properties.lockRotationX === true,
                y: properties.lockRotationY === true,
                z: properties.lockRotationZ === true
            }
        },
        colliders
    };
    if (includeInitialState) {
        configuration.velocity = clonePlain(properties.initialVelocity, { x: 0, y: 0, z: 0 });
        configuration.angularVelocity = clonePlain(
            properties.initialAngularVelocity, { x: 0, y: 0, z: 0 });
        configuration.startSleeping = properties.startSleeping === true;
    }
    return configuration;
}

function componentReferenceId(value) {
    if (typeof value === 'string') return value || null;
    return typeof value?.componentId === 'string' && value.componentId
        ? value.componentId
        : null;
}

function jointConfiguration(id, properties = {}, fallbackBodyA = null) {
    const type = ['fixed', 'distance', 'ball', 'hinge', 'prismatic'].includes(properties.jointType)
        ? properties.jointType : 'fixed';
    const restLength = finite(properties.restLength, 0, 0, MAX_DIMENSION);
    const configuration = {
        id,
        type,
        bodyA: componentReferenceId(properties.bodyA) || fallbackBodyA,
        bodyB: componentReferenceId(properties.bodyB),
        anchorA: clonePlain(properties.anchorA, { x: 0, y: 0, z: 0 }),
        anchorB: clonePlain(properties.anchorB, { x: 0, y: 0, z: 0 }),
        axis: clonePlain(properties.axis, { x: 1, y: 0, z: 0 }),
        stiffness: finite(properties.stiffness, 1, 0, 1),
        damping: finite(properties.damping, 0, 0, 1000),
        collideConnected: properties.collideConnected === true
    };
    // A zero rest length keeps the anchors' distance at the moment the joint
    // is created, which is what an author placing two bodies expects.
    if (restLength > 0) configuration.restLength = restLength;
    if (properties.limitEnabled === true) {
        configuration.limits = {
            lower: finite(properties.lowerLimit, 0, -MAX_DIMENSION, MAX_DIMENSION),
            upper: finite(properties.upperLimit, 0, -MAX_DIMENSION, MAX_DIMENSION)
        };
    }
    if (properties.motorEnabled === true) {
        configuration.motor = {
            speed: finite(properties.motorSpeed, 0, -100000, 100000),
            maxForce: finite(properties.motorMaxForce, 0, 0, 1000000)
        };
    }
    return configuration;
}

class PhysicsComponentRuntimeBase {
    constructor(context) {
        this.context = context;
        this.object = context.object;
        this.ownerToken = Symbol(`${context.component?.type || 'physics'}:${context.component?.id || 'unknown'}`);
        this.registeredApi = null;
        this.registeredToken = null;
        this.destroyed = false;
        this.needsUpdate = true;
        this.schedulePhase = 'late-transform';
    }

    _api() {
        return this.context.grid.modules.get('core.physics')?.api || null;
    }

    _token(api = this._api()) {
        return api?.getRegistryToken?.() || api || null;
    }

    _liveRegistration(register) {
        const api = this._api();
        if (!api) {
            this.context.setStatus('loading', 'Waiting for core.physics');
            return null;
        }
        const token = this._token(api);
        if (token !== this.registeredToken) {
            register(api);
            this.registeredApi = api;
            this.registeredToken = token;
        }
        return api;
    }
}

export class PhysicsColliderComponentRuntime extends PhysicsComponentRuntimeBase {
    constructor(context) {
        super(context);
        this.lastSnapshot = null;
    }

    start() {
        if (!this.object?.id) throw new Error('Physics Collider requires an object host');
        this._sync(true);
    }

    update() {
        this.lastSnapshot = null;
        this._sync(true);
    }

    updateFrame() {
        this._sync(false);
    }

    _sync(force) {
        if (this.destroyed) return false;
        const properties = componentProperties(this.context);
        const api = this._api();
        if (!api) {
            this.context.setStatus('loading', 'Waiting for core.physics');
            return false;
        }
        const authority = componentAuthority(this.context, this.object);
        const configuration = colliderConfiguration(properties, {
            objectId: this.object.id,
            componentId: this.context.component.id,
            ...authority,
            spatialKind: 'component-collider'
        });
        // Validate creator-authored hulls before changing the live registry.
        normalizeSpatialShape(configuration.shape);
        const transform = captureObjectTransform(this.object);
        const consumedByBody = api.isComponentColliderConsumed?.(
            this.ownerToken, this.context.component.id) === true;
        const snapshot = JSON.stringify({
            properties,
            transform: consumedByBody
                ? { scale: vectorRecord(transform.scale) }
                : transformRecord(transform),
            consumedByBody,
            authority
        });
        const token = this._token(api);
        if (!force && token === this.registeredToken && snapshot === this.lastSnapshot) return true;
        api.upsertComponentCollider(
            this.ownerToken,
            this.context.component.id,
            this.object,
            configuration
        );
        this.registeredApi = api;
        this.registeredToken = token;
        this.lastSnapshot = snapshot;
        this.context.setStatus('ready', 'Collider registered');
        return true;
    }

    destroy() {
        if (this.destroyed) return false;
        this.destroyed = true;
        this.registeredApi?.removeComponentCollider?.(
            this.ownerToken, this.context.component.id);
        const live = this._api();
        if (live !== this.registeredApi) {
            live?.removeComponentCollider?.(this.ownerToken, this.context.component.id);
        }
        this.registeredApi = null;
        this.registeredToken = null;
        return true;
    }
}

export class RigidBodyComponentRuntime extends PhysicsComponentRuntimeBase {
    constructor(context) {
        super(context);
        this.authoredTransform = null;
        this.lastAppliedTransform = null;
        this.bodyType = 'static';
        this.lastConfiguration = null;
        this.replicationInitialized = false;
        this.hasReplicatedState = false;
    }

    start() {
        if (!this.object?.id) throw new Error('Rigid Body requires an object host');
        this.authoredTransform = captureObjectTransform(this.object);
        this.lastAppliedTransform = cloneTransform(this.authoredTransform);
        this._syncConfiguration(true);
    }

    update() {
        this._syncConfiguration(true);
    }

    usesSharedSimulation() {
        const properties = componentProperties(this.context);
        return properties.enabled !== false
            && normalizedBodyType(properties.bodyType) === 'dynamic'
            && usesSharedPlayback(this.context, properties.syncSimulation !== false);
    }

    async onReplicationRegistered({ restored = false } = {}) {
        if (this.destroyed || this.replicationInitialized) return false;
        this.replicationInitialized = true;
        this._syncConfiguration(true);
        if (!this.usesSharedSimulation()) return true;
        if (!this.context.replication.isAuthority()) {
            if (!restored && !this.hasReplicatedState) {
                this.context.setStatus('loading', 'Awaiting physics authority');
            }
            return true;
        }
        await this.context.replication.publishBaseline(
            this.captureReplicatedState(),
            restored ? { preserveRevision: true } : {}
        );
        return true;
    }

    _setDynamicPersistence(enabled) {
        if (enabled) {
            setEntityPersistenceTransform(
                this.object, this, persistenceTransformRecord(this.authoredTransform));
        } else {
            clearEntityPersistenceTransform(this.object, this);
        }
    }

    _syncConfiguration(force) {
        if (this.destroyed) return false;
        const properties = componentProperties(this.context);
        const nextType = normalizedBodyType(properties.bodyType);
        const visible = captureObjectTransform(this.object);
        if (this.bodyType === 'dynamic' && nextType !== 'dynamic') {
            this.authoredTransform = cloneTransform(visible);
            this._setDynamicPersistence(false);
        } else if (this.bodyType !== 'dynamic' && nextType === 'dynamic') {
            this.authoredTransform = cloneTransform(visible);
            this._setDynamicPersistence(true);
        }
        this.bodyType = nextType;
        const sharedFollower = this.usesSharedSimulation()
            && this.context.replication?.isAuthority?.() !== true;
        const authority = componentAuthority(this.context, this.object);
        const snapshot = JSON.stringify({
            properties,
            scale: vectorRecord(visible.scale),
            authority,
            sharedFollower
        });
        const api = this._api();
        if (!api) {
            this.context.setStatus('loading', 'Waiting for core.physics');
            return false;
        }
        const token = this._token(api);
        if (force || token !== this.registeredToken || snapshot !== this.lastConfiguration) {
            const bodyProperties = sharedFollower
                ? { ...clonePlain(properties, {}), bodyType: 'kinematic' }
                : clonePlain(properties, {});
            api.upsertComponentBody(
                this.ownerToken,
                this.context.component.id,
                this.object,
                bodyProperties,
                {
                    writeTransform: (state) => this._writePhysicsState(state),
                    prepareTransform: () => this.preparePhysicsStep(),
                    layerId: authority.layerId
                }
            );
            this.registeredApi = api;
            this.registeredToken = token;
            this.lastConfiguration = snapshot;
        }
        if (this.bodyType === 'dynamic') this._setDynamicPersistence(true);
        this.context.setStatus('ready', '');
        return true;
    }

    preparePhysicsStep() {
        // The scheduler runs fixed work before late-transform. Consume user
        // input before that work can publish the previous simulated pose.
        this._syncObjectTransform(false);
    }

    updateFrame() {
        this._syncObjectTransform(true);
    }

    _syncObjectTransform(writeState) {
        if (this.destroyed || !this._syncConfiguration(false)) return;
        const api = this.registeredApi;
        if (this.usesSharedSimulation()
            && this.context.replication?.isAuthority?.() !== true) return;
        const visible = captureObjectTransform(this.object);
        const externallyMoved = this.lastAppliedTransform
            && !transformsMatch(visible, this.lastAppliedTransform);
        // Resubmitting a stationary static/kinematic pose invalidates sleeping
        // contact caches (and creates an unnecessary kinematic substep path).
        if (this.bodyType !== 'dynamic' && !externallyMoved) return;
        if (this.bodyType === 'dynamic') {
            api.setBodyEditing(this.ownerToken, this.context.component.id, this.object._userTransformEdit === true);
            if (externallyMoved) {
                this.authoredTransform = cloneTransform(visible);
                this.lastAppliedTransform = cloneTransform(visible);
                this._setDynamicPersistence(true);
                api.setBodyTransform(
                    this.ownerToken,
                    this.context.component.id,
                    transformRecord(visible),
                    { resetVelocity: true }
                );
                return;
            }
            if (!writeState) return;
            const state = api.getBodyState(this.ownerToken, this.context.component.id);
            if (!state) return;
            this._writePhysicsState(state);
        } else if (this.bodyType === 'kinematic') {
            api.setKinematicTarget(
                this.ownerToken,
                this.context.component.id,
                transformRecord(visible)
            );
            this.lastAppliedTransform = cloneTransform(visible);
        } else {
            api.setBodyTransform(
                this.ownerToken,
                this.context.component.id,
                transformRecord(visible)
            );
            this.lastAppliedTransform = cloneTransform(visible);
        }
    }

    _writePhysicsState(state) {
        if (this.destroyed || !state || (state.type !== 'dynamic' && state.type !== 'kinematic')) {
            return false;
        }
        if (this.object._userTransformEdit === true) return false;
        const visible = captureObjectTransform(this.object);
        const transform = {
            position: vector(state.position),
            rotation: quaternion(state.rotation),
            scale: visible.scale.clone()
        };
        applyObjectTransform(this.object, transform);
        this.lastAppliedTransform = cloneTransform(transform);
        return true;
    }

    captureReplicatedState() {
        const visible = captureObjectTransform(this.object);
        const state = this.registeredApi?.getBodyState?.(
            this.ownerToken, this.context.component.id);
        return {
            stateVersion: RIGID_BODY_REPLICATION_STATE_VERSION,
            enabled: this.usesSharedSimulation(),
            bodyType: 'dynamic',
            position: state?.position || vectorRecord(visible.position),
            rotation: state?.rotation || quaternionRecord(visible.rotation),
            velocity: state?.velocity || { x: 0, y: 0, z: 0 },
            angularVelocity: state?.angularVelocity || { x: 0, y: 0, z: 0 },
            sleeping: state?.sleeping === true
        };
    }

    applyReplicatedState(state) {
        if (this.destroyed
            || !validateRigidBodyReplicationState(state)
            || state.enabled !== true
            || !this.usesSharedSimulation()
            || this.context.replication?.isAuthority?.() === true) return false;
        const visible = captureObjectTransform(this.object);
        const transform = {
            position: vector(state.position),
            rotation: quaternion(state.rotation),
            scale: visible.scale
        };
        applyObjectTransform(this.object, transform);
        this.lastAppliedTransform = cloneTransform(transform);
        this.hasReplicatedState = true;
        this.registeredApi?.setKinematicTarget?.(
            this.ownerToken,
            this.context.component.id,
            transformRecord(transform)
        );
        this.context.setStatus(
            'ready',
            state.sleeping ? 'Shared dynamic body (sleeping)' : 'Shared dynamic body'
        );
        return true;
    }

    validateReplicatedCommand(name, args) {
        if (name === 'wake' || name === 'reset') return true;
        if (!['applyForce', 'applyImpulse'].includes(name)) return false;
        return finiteVectorRecord(args?.value || args);
    }

    executeReplicatedCommand(name, args = {}) {
        if (!this.validateReplicatedCommand(name, args)) return false;
        if (name === 'wake') return this._wakeLocal();
        if (name === 'reset') return this._resetPoseLocal();
        const value = args?.value || args;
        return name === 'applyForce'
            ? this._applyForceLocal(value)
            : this._applyImpulseLocal(value);
    }

    _requestReplicatedCommand(name, args = {}) {
        return this.context.replication.sendCommand(name, args)
            .then((result) => result?.sent === true && result?.accepted !== false)
            .catch((error) => {
                if (error?.code === 'COMPONENT_AUTHORITY_UNREACHABLE') return false;
                throw error;
            });
    }

    _applyForceLocal(value) {
        return this.registeredApi?.applyForce?.(
            this.ownerToken, this.context.component.id, value) === true;
    }

    _applyImpulseLocal(value) {
        return this.registeredApi?.applyImpulse?.(
            this.ownerToken, this.context.component.id, value) === true;
    }

    _wakeLocal() {
        return this.registeredApi?.wakeBody?.(
            this.ownerToken, this.context.component.id) === true;
    }

    // Returns a dynamic body to its authored (persisted) pose at rest.
    _resetPoseLocal() {
        if (this.destroyed || this.bodyType !== 'dynamic' || !this.authoredTransform) return false;
        const transform = cloneTransform(this.authoredTransform);
        applyObjectTransform(this.object, transform);
        this.lastAppliedTransform = cloneTransform(transform);
        return this.registeredApi?.setBodyTransform?.(
            this.ownerToken,
            this.context.component.id,
            transformRecord(transform),
            { resetVelocity: true }
        ) === true;
    }

    applyForce(value) {
        return this.usesSharedSimulation()
            ? this._requestReplicatedCommand('applyForce', { value })
            : this._applyForceLocal(value);
    }

    applyImpulse(value) {
        return this.usesSharedSimulation()
            ? this._requestReplicatedCommand('applyImpulse', { value })
            : this._applyImpulseLocal(value);
    }

    wake() {
        return this.usesSharedSimulation()
            ? this._requestReplicatedCommand('wake')
            : this._wakeLocal();
    }

    resetPose() {
        return this.usesSharedSimulation()
            ? this._requestReplicatedCommand('reset')
            : this._resetPoseLocal();
    }

    reconcilePersistenceTransform() {
        if (this.destroyed || this.bodyType !== 'dynamic') return false;
        const visible = captureObjectTransform(this.object);
        if (transformsMatch(visible, this.lastAppliedTransform)) return false;
        this.authoredTransform = cloneTransform(visible);
        this.lastAppliedTransform = cloneTransform(visible);
        this._setDynamicPersistence(true);
        this.registeredApi?.setBodyTransform?.(
            this.ownerToken,
            this.context.component.id,
            transformRecord(visible),
            { resetVelocity: true }
        );
        return true;
    }

    destroy() {
        if (this.destroyed) return false;
        if (this.bodyType === 'dynamic'
            && this.authoredTransform
            && transformsMatch(captureObjectTransform(this.object), this.lastAppliedTransform)) {
            // Restore before removing the body so any surviving standalone
            // colliders are rebuilt at the authored pose in the same teardown.
            applyObjectTransform(this.object, this.authoredTransform);
        }
        this.destroyed = true;
        this.registeredApi?.removeComponentBody?.(
            this.ownerToken, this.context.component.id);
        const live = this._api();
        if (live !== this.registeredApi) {
            live?.removeComponentBody?.(this.ownerToken, this.context.component.id);
        }
        clearEntityPersistenceTransform(this.object, this);
        this.registeredApi = null;
        this.registeredToken = null;
        return true;
    }
}

export class CharacterControllerComponentRuntime extends PhysicsComponentRuntimeBase {
    constructor(context) {
        super(context);
        this.authoredTransform = null;
        this.lastAppliedTransform = null;
        this.lastConfiguration = null;
    }

    start() {
        if (!this.object?.id) throw new Error('Character Controller requires an object host');
        this.authoredTransform = captureObjectTransform(this.object);
        this.lastAppliedTransform = cloneTransform(this.authoredTransform);
        setEntityPersistenceTransform(
            this.object, this, persistenceTransformRecord(this.authoredTransform));
        this._syncConfiguration(true);
    }

    update() {
        this._syncConfiguration(true);
    }

    _syncConfiguration(force) {
        if (this.destroyed) return false;
        const properties = componentProperties(this.context);
        const authority = componentAuthority(this.context, this.object);
        const snapshot = JSON.stringify({ properties, authority });
        const api = this._api();
        if (!api) {
            this.context.setStatus('loading', 'Waiting for core.physics');
            return false;
        }
        const token = this._token(api);
        if (force || token !== this.registeredToken || snapshot !== this.lastConfiguration) {
            api.upsertComponentController(
                this.ownerToken,
                this.context.component.id,
                this.object,
                {
                    ...clonePlain(properties, {}),
                    ...authority,
                    objectId: this.object.id,
                    componentId: this.context.component.id
                }
            );
            this.registeredApi = api;
            this.registeredToken = token;
            this.lastConfiguration = snapshot;
        }
        this.context.setStatus('ready', 'Capsule controller');
        return true;
    }

    updateFrame() {
        if (this.destroyed || !this._syncConfiguration(false)) return;
        const visible = captureObjectTransform(this.object);
        if (this.lastAppliedTransform && !transformsMatch(visible, this.lastAppliedTransform)) {
            this.authoredTransform = cloneTransform(visible);
            this.lastAppliedTransform = cloneTransform(visible);
            setEntityPersistenceTransform(
                this.object, this, persistenceTransformRecord(this.authoredTransform));
            this.registeredApi.teleportController(
                this.ownerToken,
                this.context.component.id,
                vectorRecord(visible.position),
                { resetVelocity: true }
            );
            return;
        }
        const state = this.registeredApi.getControllerState(
            this.ownerToken, this.context.component.id);
        if (!state) return;
        const next = {
            position: vector(state.position),
            rotation: visible.rotation.clone(),
            scale: visible.scale.clone()
        };
        applyObjectTransform(this.object, next);
        this.lastAppliedTransform = cloneTransform(next);
    }

    reconcilePersistenceTransform() {
        if (this.destroyed) return false;
        const visible = captureObjectTransform(this.object);
        if (transformsMatch(visible, this.lastAppliedTransform)) return false;
        this.authoredTransform = cloneTransform(visible);
        this.lastAppliedTransform = cloneTransform(visible);
        setEntityPersistenceTransform(
            this.object, this, persistenceTransformRecord(this.authoredTransform));
        this.registeredApi?.teleportController?.(
            this.ownerToken, this.context.component.id, vectorRecord(visible.position),
            { resetVelocity: true });
        return true;
    }

    destroy() {
        if (this.destroyed) return false;
        this.destroyed = true;
        this.registeredApi?.removeComponentController?.(
            this.ownerToken, this.context.component.id);
        const live = this._api();
        if (live !== this.registeredApi) {
            live?.removeComponentController?.(this.ownerToken, this.context.component.id);
        }
        if (this.authoredTransform
            && transformsMatch(captureObjectTransform(this.object), this.lastAppliedTransform)) {
            applyObjectTransform(this.object, this.authoredTransform);
        }
        clearEntityPersistenceTransform(this.object, this);
        this.registeredApi = null;
        this.registeredToken = null;
        return true;
    }
}

export class PhysicsJointComponentRuntime extends PhysicsComponentRuntimeBase {
    constructor(context) {
        super(context);
        this.lastSnapshot = null;
        this.registered = false;
    }

    start() {
        this._sync(true);
    }

    update() {
        this.lastSnapshot = null;
        this._sync(true);
    }

    updateFrame() {
        const api = this._api();
        const token = this._token(api);
        const live = api?.isComponentJointRegistered?.(
            this.ownerToken, this.context.component.id) === true;
        if (token !== this.registeredToken || live !== this.registered) {
            this.registered = live;
            this.context.setStatus(
                live ? 'ready' : 'loading',
                live ? 'Joint active' : 'Waiting for both rigid bodies'
            );
        }
        if (!live) this._sync(false);
    }

    _sync(force) {
        if (this.destroyed) return false;
        const properties = componentProperties(this.context);
        const snapshot = JSON.stringify(properties);
        const api = this._api();
        if (!api) {
            this.context.setStatus('loading', 'Waiting for core.physics');
            return false;
        }
        const token = this._token(api);
        if (!force && token === this.registeredToken && snapshot === this.lastSnapshot
            && this.registered) return true;
        this.registered = api.upsertComponentJoint(
            this.ownerToken,
            this.context.component.id,
            this.object?.id || null,
            clonePlain(properties, {})
        ) === true;
        this.registeredApi = api;
        this.registeredToken = token;
        this.lastSnapshot = snapshot;
        this.context.setStatus(
            this.registered ? 'ready' : 'loading',
            this.registered ? 'Joint active' : 'Waiting for both rigid bodies'
        );
        return this.registered;
    }

    destroy() {
        if (this.destroyed) return false;
        this.destroyed = true;
        this.registeredApi?.removeComponentJoint?.(
            this.ownerToken, this.context.component.id);
        const live = this._api();
        if (live !== this.registeredApi) {
            live?.removeComponentJoint?.(this.ownerToken, this.context.component.id);
        }
        this.registeredApi = null;
        this.registeredToken = null;
        this.registered = false;
        return true;
    }
}

const VECTOR_ZERO = Object.freeze({ x: 0, y: 0, z: 0 });
const VECTOR_ONE = Object.freeze({ x: 1, y: 1, z: 1 });

function colliderValidation(component) {
    try {
        normalizeSpatialShape(colliderShape(component?.properties || {}));
        return [];
    } catch (error) {
        return [{ path: 'properties.shape', message: error?.message || String(error) }];
    }
}

export function createPhysicsColliderComponentDefinition() {
    return {
        type: 'physics-collider',
        version: 1,
        displayName: 'Physics Collider',
        description: 'Gives this object a solid shape that physics objects hit.',
        keywords: ['solid', 'collision', 'hit', 'shape', 'wall'],
        essentials: ['shape', 'halfExtents', 'radius', 'halfHeight', 'trigger', 'walkable'],
        category: 'Physics',
        targets: ['object'],
        allowMultiple: true,
        defaultProperties: {
            shape: 'box',
            halfExtents: { x: 0.5, y: 0.5, z: 0.5 },
            radius: 0.5,
            halfHeight: 0.3,
            vertices: [],
            indices: [],
            localOffset: { ...VECTOR_ZERO },
            localRotation: { ...VECTOR_ZERO },
            shapeScale: { ...VECTOR_ONE },
            enabled: true,
            trigger: false,
            walkable: true,
            layers: 1,
            mask: MAX_LAYER_MASK
        },
        propertySchema: {
            shape: {
                type: 'enum', label: 'Shape',
                options: ['box', 'sphere', 'capsule', 'convex', 'static-mesh']
            },
            halfExtents: { type: 'vector3', label: 'Box half extents', min: 0.001, max: MAX_DIMENSION },
            radius: { type: 'number', label: 'Radius', min: 0.001, max: MAX_DIMENSION },
            halfHeight: { type: 'number', label: 'Capsule half height', min: 0, max: MAX_DIMENSION },
            vertices: {
                type: 'list', label: 'Vertices', maxItems: SPATIAL_QUERY_LIMITS.maxMeshVertices,
                items: { type: 'vector3' }
            },
            indices: {
                type: 'list', label: 'Triangle indices',
                maxItems: SPATIAL_QUERY_LIMITS.maxMeshTriangles * 3,
                items: { type: 'integer', min: 0 }
            },
            localOffset: { type: 'vector3', label: 'Local offset', min: -MAX_DIMENSION, max: MAX_DIMENSION },
            localRotation: { type: 'vector3', label: 'Local rotation (degrees)', min: -36000, max: 36000 },
            shapeScale: { type: 'vector3', label: 'Shape scale', min: 0.001, max: MAX_DIMENSION },
            enabled: { type: 'boolean', label: 'Enabled' },
            trigger: { type: 'boolean', label: 'Trigger / sensor' },
            walkable: { type: 'boolean', label: 'Walkable' },
            layers: { type: 'integer', label: 'Collision layers', min: 0, max: MAX_LAYER_MASK },
            mask: { type: 'integer', label: 'Collision mask', min: 0, max: MAX_LAYER_MASK }
        },
        validate: colliderValidation,
        createRuntime: (context) => new PhysicsColliderComponentRuntime(context)
    };
}

export function createRigidBodyComponentDefinition() {
    const impulseAction = (displayName, method) => ({
        displayName,
        execute: (runtime, args = {}) => runtime[method](args.value || args)
    });
    return {
        type: 'rigid-body',
        version: 1,
        displayName: 'Rigid Body',
        description: 'Makes this object fall, bounce, and be pushed.',
        keywords: ['physics', 'gravity', 'fall', 'bounce', 'drop', 'push', 'heavy', 'weight', 'throw', 'roll'],
        essentials: ['bodyType', 'restitution', 'mass', 'friction'],
        startProperties: { bodyType: 'dynamic', restitution: 0.3 },
        category: 'Physics',
        targets: ['object'],
        allowMultiple: false,
        defaultProperties: {
            bodyType: 'static',
            enabled: true,
            syncSimulation: true,
            mass: 1,
            gravityScale: 1,
            friction: 0.5,
            restitution: 0,
            rollingFriction: 0.002,
            linearDamping: 0.05,
            angularDamping: 0.05,
            canSleep: true,
            sleepThreshold: 0.02,
            sleepDelay: 0.5,
            startSleeping: false,
            initialVelocity: { ...VECTOR_ZERO },
            initialAngularVelocity: { ...VECTOR_ZERO },
            lockPositionX: false,
            lockPositionY: false,
            lockPositionZ: false,
            lockRotationX: false,
            lockRotationY: false,
            lockRotationZ: false
        },
        propertySchema: {
            bodyType: {
                type: 'enum', label: 'Moves',
                options: [
                    { value: 'dynamic', label: 'Falls and can be pushed' },
                    { value: 'kinematic', label: 'Only when something moves it' },
                    { value: 'static', label: 'Never' }
                ]
            },
            enabled: { type: 'boolean', label: 'Enabled' },
            syncSimulation: {
                type: 'boolean',
                label: 'Synchronize dynamic motion',
                description: 'Lets the layer owner simulate this body while visitors interpolate the same motion.'
            },
            mass: { type: 'number', label: 'Weight (kg)', min: 0.0001, max: 1000000 },
            gravityScale: { type: 'number', label: 'Gravity strength', min: -100, max: 100 },
            friction: { type: 'number', label: 'Grip', min: 0, max: 4 },
            restitution: {
                type: 'number', label: 'Bounciness', min: 0, max: 1, step: 0.05,
                description: '0 lands flat. 1 bounces back almost as high as it fell.'
            },
            rollingFriction: {
                type: 'number', label: 'Rolling resistance', min: 0, max: 1,
                description: 'Lever arm in meters that resists rolling and spinning in contact.'
            },
            linearDamping: { type: 'number', label: 'Linear damping', min: 0, max: 100 },
            angularDamping: { type: 'number', label: 'Angular damping', min: 0, max: 100 },
            canSleep: { type: 'boolean', label: 'Can sleep' },
            sleepThreshold: { type: 'number', label: 'Sleep threshold', min: 0, max: 100 },
            sleepDelay: { type: 'number', label: 'Sleep delay', min: 0, max: 100 },
            startSleeping: { type: 'boolean', label: 'Start sleeping' },
            initialVelocity: { type: 'vector3', label: 'Initial velocity' },
            initialAngularVelocity: { type: 'vector3', label: 'Initial angular velocity' },
            lockPositionX: { type: 'boolean', label: 'Lock position X' },
            lockPositionY: { type: 'boolean', label: 'Lock position Y' },
            lockPositionZ: { type: 'boolean', label: 'Lock position Z' },
            lockRotationX: { type: 'boolean', label: 'Lock rotation X' },
            lockRotationY: { type: 'boolean', label: 'Lock rotation Y' },
            lockRotationZ: { type: 'boolean', label: 'Lock rotation Z' }
        },
        actions: {
            applyForce: impulseAction('Apply Force', 'applyForce'),
            applyImpulse: impulseAction('Apply Impulse', 'applyImpulse'),
            wake: { displayName: 'Wake', execute: (runtime) => runtime.wake() },
            reset: { displayName: 'Reset to Start Pose', execute: (runtime) => runtime.resetPose() }
        },
        runtimeControls: [{
            type: 'button', action: 'reset', label: 'Drop again',
            visibleWhen: { property: 'bodyType', equals: 'dynamic' }
        }],
        replication: {
            version: 1,
            fields: { '*': 'authored-configuration' },
            runtime: {
                mode: 'authoritative-state',
                authority: 'layer-owner',
                stateVersion: RIGID_BODY_REPLICATION_STATE_VERSION,
                snapshotHz: 10,
                interpolationDelayMs: 100,
                budgets: {
                    maxStateBytes: 4 * 1024,
                    maxDeltaBytes: 4 * 1024,
                    maxCommandBytes: 2 * 1024,
                    maxPacketBytes: 8 * 1024,
                    maxMessagesPerSecond: 20,
                    maxBytesPerSecond: 64 * 1024
                },
                isActive(runtime) {
                    return runtime.usesSharedSimulation();
                },
                captureState(runtime) {
                    return runtime.captureReplicatedState();
                },
                validateState(state) {
                    return validateRigidBodyReplicationState(state);
                },
                applyState(runtime, state, context) {
                    return runtime.applyReplicatedState(state, context);
                },
                reduceDelta(_current, delta) {
                    return delta;
                },
                interpolateState(from, to, alpha) {
                    return interpolateRigidBodyReplicationState(from, to, alpha);
                },
                validateCommand(runtime, name, args) {
                    return runtime.usesSharedSimulation()
                        && runtime.validateReplicatedCommand(name, args);
                },
                async executeCommand(runtime, name, args) {
                    const accepted = await runtime.executeReplicatedCommand(name, args);
                    return accepted
                        ? { accepted: true, state: runtime.captureReplicatedState() }
                        : {
                            accepted: false,
                            code: 'PHYSICS_COMMAND_REJECTED',
                            reason: 'The physics action was invalid for this body',
                            authoritativeState: runtime.captureReplicatedState()
                        };
                }
            },
            commands: {
                applyForce: { mode: 'owner-authored-command', allow: 'permitted' },
                applyImpulse: { mode: 'owner-authored-command', allow: 'permitted' },
                wake: { mode: 'owner-authored-command', allow: 'permitted' },
                reset: { mode: 'owner-authored-command', allow: 'permitted' }
            }
        },
        createRuntime: (context) => new RigidBodyComponentRuntime(context)
    };
}

export function createCharacterControllerComponentDefinition() {
    return {
        type: 'character-controller',
        version: 1,
        displayName: 'Character Controller',
        description: 'Moves this object like a walking character.',
        keywords: ['walk', 'jump', 'player', 'character'],
        essentials: ['radius', 'halfHeight', 'stepHeight', 'maxSlopeAngle'],
        category: 'Physics',
        targets: ['object'],
        allowMultiple: false,
        defaultProperties: {
            radius: 0.35,
            halfHeight: 0.55,
            skinWidth: 0.02,
            stepHeight: 0.3,
            groundSnap: 0.15,
            maxSlopeAngle: 45,
            maxSlideIterations: 4,
            layers: 1,
            mask: MAX_LAYER_MASK
        },
        propertySchema: {
            radius: { type: 'number', label: 'Radius', min: 0.001, max: 100 },
            halfHeight: { type: 'number', label: 'Half height', min: 0, max: 100 },
            skinWidth: { type: 'number', label: 'Skin width', min: 0.0001, max: 1 },
            stepHeight: {
                type: 'number', label: 'Step height', min: 0,
                max: CHARACTER_CONTROLLER_LIMITS.maxStepHeight
            },
            groundSnap: {
                type: 'number', label: 'Ground snap', min: 0,
                max: CHARACTER_CONTROLLER_LIMITS.maxGroundSnap
            },
            maxSlopeAngle: { type: 'number', label: 'Maximum slope (degrees)', min: 0, max: 90 },
            maxSlideIterations: {
                type: 'integer', label: 'Slide iterations', min: 1,
                max: CHARACTER_CONTROLLER_LIMITS.maxSlideIterations
            },
            layers: { type: 'integer', label: 'Collision layers', min: 0, max: MAX_LAYER_MASK },
            mask: { type: 'integer', label: 'Collision mask', min: 0, max: MAX_LAYER_MASK }
        },
        createRuntime: (context) => new CharacterControllerComponentRuntime(context)
    };
}

export function createPhysicsJointComponentDefinition() {
    return {
        type: 'physics-joint',
        version: 1,
        displayName: 'Physics Joint',
        description: 'Joins two physics objects, such as with a hinge or spring.',
        keywords: ['hinge', 'rope', 'spring', 'chain', 'connect'],
        essentials: ['jointType', 'bodyA', 'bodyB', 'anchorA', 'anchorB', 'axis'],
        category: 'Physics',
        targets: ['object'],
        allowMultiple: true,
        defaultProperties: {
            jointType: 'fixed',
            bodyA: null,
            bodyB: null,
            anchorA: { ...VECTOR_ZERO },
            anchorB: { ...VECTOR_ZERO },
            axis: { x: 1, y: 0, z: 0 },
            restLength: 0,
            stiffness: 1,
            damping: 0,
            collideConnected: false,
            limitEnabled: false,
            lowerLimit: -45,
            upperLimit: 45,
            motorEnabled: false,
            motorSpeed: 90,
            motorMaxForce: 50
        },
        propertySchema: {
            jointType: {
                type: 'enum', label: 'Joint type',
                options: ['fixed', 'distance', 'ball', 'hinge', 'prismatic']
            },
            bodyA: {
                type: 'componentRef', componentTypes: ['rigid-body'], label: 'Body A', required: false,
                description: 'Leave empty to use the rigid body on this object.'
            },
            bodyB: { type: 'componentRef', componentTypes: ['rigid-body'], label: 'Body B', required: false },
            anchorA: { type: 'vector3', label: 'Anchor A' },
            anchorB: { type: 'vector3', label: 'Anchor B' },
            axis: { type: 'vector3', label: 'Axis' },
            restLength: {
                type: 'number', label: 'Rest length', min: 0, max: MAX_DIMENSION,
                description: 'Distance joints only. 0 keeps the distance at creation.'
            },
            stiffness: {
                type: 'number', label: 'Stiffness', min: 0, max: 1,
                description: '1 is rigid; lower values make a spring.'
            },
            damping: { type: 'number', label: 'Spring damping', min: 0, max: 1000 },
            collideConnected: { type: 'boolean', label: 'Bodies collide with each other' },
            limitEnabled: { type: 'boolean', label: 'Limit motion' },
            lowerLimit: {
                type: 'number', label: 'Lower limit', min: -MAX_DIMENSION, max: MAX_DIMENSION,
                description: 'Hinge: degrees. Prismatic and distance: meters.'
            },
            upperLimit: {
                type: 'number', label: 'Upper limit', min: -MAX_DIMENSION, max: MAX_DIMENSION,
                description: 'Hinge: degrees. Ball: swing cone in degrees. Prismatic and distance: meters.'
            },
            motorEnabled: { type: 'boolean', label: 'Motor' },
            motorSpeed: {
                type: 'number', label: 'Motor speed', min: -100000, max: 100000,
                description: 'Hinge: degrees per second. Prismatic: meters per second.'
            },
            motorMaxForce: { type: 'number', label: 'Motor max force', min: 0, max: 1000000 }
        },
        createRuntime: (context) => new PhysicsJointComponentRuntime(context)
    };
}

const COMPONENT_DEFINITIONS = Object.freeze([
    createPhysicsColliderComponentDefinition,
    createRigidBodyComponentDefinition,
    createCharacterControllerComponentDefinition,
    createPhysicsJointComponentDefinition
]);

export function createCorePhysicsModule() {
    return {
        async onLoad(grid, ctx) {
            this.grid = grid;
            this._destroyed = false;
            this._enabled = true;
            const queryCapability = Object.freeze({ generation: Symbol('core.physics:query') });
            INTERNAL_QUERY_CAPABILITIES.set(this, queryCapability);
            this.query = new SpatialQueryService({
                activeLayer: () => this.grid?.modules?.get?.('core.spaces')?.api?.getActiveLayer?.(),
                permissionFilter: (metadata, options) => this._canQuery(metadata, options)
            });
            this.publicEventResources = new Map();
            this.world = new PhysicsWorld({
                queryService: this.query,
                queryCapability,
                adaptiveQuality: true,
                creationHoldSteps: 3,
                ownerScopedEvents: true,
                eventOwnerFilter: (ownerToken, event, participants) =>
                    this._canReceivePublicEvent(ownerToken, event, participants)
            });
            this.controllers = new Map();
            this.rawProxyConfigurations = new Map();
            this.componentColliders = new Map();
            this.componentBodies = new Map();
            this.componentJoints = new Map();
            this.objectColliderIds = new Map();
            this.objectBodyIds = new Map();
            this.registryToken = Object.freeze({ generation: Symbol('core.physics') });
            this.systemOwnerToken = Symbol('core.physics:system');
            this.componentIntegrationDisposers = [];
            this.componentIntegrationToken = null;
            this._ctx = ctx;
            // Register cleanup before anything that can throw so a rejected
            // module load cannot strand a query proxy or a physics body.
            ctx.use(() => this._destroyServices());
            this._systemGroundKey = null;
            this._syncSystemGround();
            this.lastStep = this.world.step(0);

            for (const key of Object.keys(this.api)) {
                if (typeof this.api[key] === 'function') this.api[key] = this.api[key].bind(this);
            }

            this._installComponentIntegration(true);
            registerPhysicsLabConsoleCommand(this, ctx);
            grid.modules.on('scene:grid-changed', () => this._syncSystemGround());
            grid.modules.on('module:before-unload', ({ id } = {}) => {
                if (id === 'core.components') this._disposeComponentIntegration();
            });
            grid.modules.on('module:loaded', ({ id } = {}) => {
                if (id === 'core.scene' && !this._destroyed) this._syncSystemGround();
                if (id === 'core.components' && !this._destroyed) {
                    this._installComponentIntegration(true);
                }
            });
        },

        _syncSystemGround() {
            if (this._destroyed || !this.world) return false;
            const floor = normalizeGridFloor(
                this.grid?.modules?.get?.('core.scene')?.api?.getGridFloorBounds?.());
            const key = `${floor.floorEnabled}:${gridFloorKey(floor)}`;
            if (key === this._systemGroundKey) return false;
            if (!floor.floorEnabled) {
                this.world.removeBody(this.systemOwnerToken, SYSTEM_GROUND_ID);
            } else {
                this.world.createBody(this.systemOwnerToken, {
                    id: SYSTEM_GROUND_ID,
                    type: 'static',
                    position: { x: 0, y: -0.05, z: 0 },
                    colliders: [{
                        id: 'ground',
                        shape: createGridFloorShape(floor),
                        layers: MAX_LAYER_MASK,
                        mask: MAX_LAYER_MASK,
                        metadata: { system: true, walkable: true, spatialKind: 'implicit-ground' }
                    }]
                });
            }
            this._systemGroundKey = key;
            // A resized floor may no longer support a sleeping object.
            for (const body of this.world.bodies.values()) {
                if (body.type === 'dynamic') this.world.wakeBody(body.id);
            }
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

        _installComponentIntegration(force = false) {
            const components = this.grid?.modules?.get?.('core.components');
            if (!components?.api?.registerScheduledTask || !components?.api?.registerDefinition) {
                throw new Error('core.physics requires the live core.components scheduling API');
            }
            const token = components.runtime?.scheduler || components.registry || components;
            if (!force && token === this.componentIntegrationToken) return false;
            this._disposeComponentIntegration();
            const disposers = [];
            const scheduleDisposer = components.api.registerScheduledTask({
                id: PHYSICS_TASK_ID,
                instanceId: PHYSICS_INSTANCE_ID,
                type: 'core.physics',
                owner: this.grid.moduleId,
                phase: 'fixed',
                stableKey: '0000\u0000core.physics\u0000fixed-step',
                continuous: true,
                dirty: true,
                budgets: { cpuMs: 6, events: PHYSICS_LIMITS.maxEvents },
                // The world simulation is core work like structural transforms:
                // disabling it would freeze every body. The world bounds its
                // own cost instead (adaptive substeps and catch-up).
                [REQUIRED_COMPONENT_CPU]: true,
                run: (frame) => {
                    if (!this._destroyed && this._enabled && this.world) {
                        this._prepareComponentBodyTransforms();
                        this.lastStep = this.world.step(frame?.delta ?? this.world.fixedDelta);
                        this._writeComponentBodyTransforms();
                    }
                }
            });
            if (!scheduleDisposer) throw new Error('core.physics could not register its fixed task');
            disposers.push(scheduleDisposer);
            this._ctx?.use?.(scheduleDisposer);

            for (const createDefinition of COMPONENT_DEFINITIONS) {
                const dispose = components.api.registerDefinition(createDefinition(), {
                    owner: this.grid.moduleId,
                    replace: true
                });
                if (!dispose) {
                    throw new Error(`core.physics could not register '${createDefinition().type}'`);
                }
                disposers.push(dispose);
                this._ctx?.use?.(dispose);
            }
            this.componentIntegrationDisposers = disposers;
            this.componentIntegrationToken = token;
            return true;
        },

        onUnload() {
            this._disposeComponentIntegration();
            this._destroyServices();
        },

        onDisable() {
            this._enabled = false;
        },

        onEnable() {
            this._enabled = true;
        },

        _canQuery(metadata = {}, options = {}) {
            if (metadata?.queryable === false) return false;
            if (options?.internalCapability === INTERNAL_QUERY_CAPABILITIES.get(this)) return true;
            const layerId = metadata?.layerId;
            if (layerId === undefined || layerId === null) return true;
            const permissions = this.grid?.modules?.get?.('core.permissions');
            if (!permissions?.api?.can) return false;
            return permissions.api.can('entity:view', {
                layerId: Number(layerId),
                targetOwnerId: metadata?.ownerId || metadata?.owner || null
            }) === true;
        },

        _prepareComponentBodyTransforms() {
            for (const record of this.componentBodies?.values?.() || []) {
                record.prepareTransform?.();
            }
        },

        _writeComponentBodyTransforms() {
            for (const record of this.componentBodies?.values?.() || []) {
                const state = this.world?.getBodyState?.(record.id);
                if (!state || (state.type !== 'dynamic' && state.type !== 'kinematic')) continue;
                if (typeof record.writeTransform === 'function') {
                    record.writeTransform(state);
                    continue;
                }
                const visible = captureObjectTransform(record.object);
                applyObjectTransform(record.object, {
                    position: vector(state.position),
                    rotation: quaternion(state.rotation),
                    scale: visible.scale
                });
            }
        },

        _ownsBody(ownerToken, id) {
            return this.world?.bodies?.get?.(String(id))?.ownerToken === ownerToken;
        },

        _ownsJoint(ownerToken, id) {
            return this.world?.joints?.get?.(String(id))?.ownerToken === ownerToken;
        },

        _ownsController(ownerToken, id) {
            return this.controllers?.get?.(String(id))?.ownerToken === ownerToken;
        },

        _canReceivePublicEvent(ownerToken, event, participants = null) {
            if (this.publicEventResources?.has(ownerToken) !== true) return false;
            const proxyIds = new Set((Array.isArray(participants) ? participants : [])
                .map((participant) => participant?.proxyId)
                .filter(Boolean));
            if (!proxyIds.size) {
                if (event?.proxyA) proxyIds.add(event.proxyA);
                if (event?.proxyB) proxyIds.add(event.proxyB);
            }
            for (const proxyId of proxyIds) {
                if (!this.query?.getProxy?.(
                    proxyId,
                    publicQueryOptions({ triggers: 'include' })
                )) return false;
            }
            return proxyIds.size > 0;
        },

        _trackPublicEventResource(ownerToken, kind, id) {
            let resources = this.publicEventResources.get(ownerToken);
            if (!resources) {
                resources = { proxies: new Set(), bodies: new Set(), controllers: new Set() };
                this.publicEventResources.set(ownerToken, resources);
            }
            resources[kind].add(String(id));
        },

        _untrackPublicEventResource(ownerToken, kind, id) {
            const resources = this.publicEventResources?.get(ownerToken);
            if (!resources) return false;
            resources[kind].delete(String(id));
            if (!resources.proxies.size && !resources.bodies.size && !resources.controllers.size) {
                this.publicEventResources.delete(ownerToken);
                this.world?.clearOwnerEvents?.(ownerToken);
            }
            return true;
        },

        _untrackPublicEventKind(ownerToken, kind) {
            const resources = this.publicEventResources?.get(ownerToken);
            if (!resources) return false;
            for (const id of [...resources[kind]]) {
                this._untrackPublicEventResource(ownerToken, kind, id);
            }
            return true;
        },

        _endOwnedQueryProxyPairs(ownerToken, id) {
            const proxy = this.query?.proxies?.get?.(String(id));
            if (!proxy || proxy.ownerToken !== ownerToken) return false;
            this.world?.endProxyPairs?.(proxy.id, ownerToken);
            return true;
        },

        _canMutateController(entry) {
            const metadata = entry?.controller?.metadata || {};
            const spaces = this.grid?.modules?.get?.('core.spaces')?.api;
            const activeLayer = spaces?.getActiveLayer?.();
            const activeIds = spaces?.getActiveEntityIds?.();
            const entity = this.grid?.modules?.get?.('core.entities')
                ?.api?.get?.(metadata.objectId);
            if (activeLayer == null || !(activeIds instanceof Set)
                || !metadata.objectId || !activeIds.has(metadata.objectId) || !entity) return false;
            const permissions = this.grid?.modules?.get?.('core.permissions');
            if (!permissions?.api?.can) return false;
            return permissions.api.can('entity:modify', {
                layerId: Number(activeLayer),
                targetOwnerId: entity.data?.owner || null,
                targetAccess: entity.data?.mutationAccess ?? null
            }) === true;
        },

        _trackObjectCollider(objectId, componentId) {
            if (!this.objectColliderIds.has(objectId)) this.objectColliderIds.set(objectId, new Set());
            this.objectColliderIds.get(objectId).add(componentId);
        },

        _untrackObjectCollider(objectId, componentId) {
            const ids = this.objectColliderIds.get(objectId);
            ids?.delete(componentId);
            if (!ids?.size) this.objectColliderIds.delete(objectId);
        },

        _collidersForObject(objectId, transform) {
            const records = [...(this.objectColliderIds.get(objectId) || [])]
                .map((id) => this.componentColliders.get(id))
                .filter(Boolean)
                .sort((a, b) => codeUnitCompare(a.id, b.id));
            return records.map((record) => localColliderForBody(
                record.configuration, transform, record.id));
        },

        _defaultBodyCollider(record, transform) {
            const scale = transform.scale.clone();
            scale.set(Math.abs(scale.x) || 1, Math.abs(scale.y) || 1, Math.abs(scale.z) || 1);
            return [{
                id: 'default',
                shape: { type: 'box', halfExtents: { x: 0.5, y: 0.5, z: 0.5 } },
                scale: vectorRecord(scale),
                layers: 1,
                mask: MAX_LAYER_MASK,
                metadata: {
                    objectId: record.objectId,
                    componentId: record.id,
                    layerId: record.layerId,
                    ownerId: record.ownerId,
                    targetAccess: clonePlain(record.targetAccess, null),
                    spatialKind: 'rigid-body'
                }
            }];
        },

        _refreshObjectCollision(objectId) {
            const bodyId = this.objectBodyIds.get(objectId);
            const bodyRecord = bodyId ? this.componentBodies.get(bodyId) : null;
            const colliderRecords = [...(this.objectColliderIds.get(objectId) || [])]
                .map((id) => this.componentColliders.get(id))
                .filter(Boolean);
            if (!bodyRecord) {
                for (const record of colliderRecords) {
                    const descriptor = standaloneColliderDescriptor(record);
                    if (!this.query.updateProxy(record.ownerToken, record.proxyId, descriptor)) {
                        this.query.registerProxy(record.ownerToken, descriptor);
                    }
                    record.standalone = true;
                }
                return true;
            }

            for (const record of colliderRecords) {
                if (record.standalone) {
                    this._endOwnedQueryProxyPairs(record.ownerToken, record.proxyId);
                    this.query.unregisterProxy(record.ownerToken, record.proxyId);
                    record.standalone = false;
                }
            }
            const transform = captureObjectTransform(bodyRecord.object);
            const colliders = this._collidersForObject(objectId, transform);
            const resolvedColliders = colliders.length
                ? colliders
                : this._defaultBodyCollider(bodyRecord, transform);
            const exists = this.world.bodies.has(bodyRecord.id);
            const configuration = bodyConfiguration(bodyRecord, resolvedColliders, !exists);
            if (exists) this.world.updateBody(bodyRecord.ownerToken, bodyRecord.id, configuration);
            else this.world.createBody(bodyRecord.ownerToken, configuration);
            this._retryComponentJoints();
            return true;
        },

        _removeComponentBody(ownerToken, id) {
            const record = this.componentBodies.get(id);
            if (!record || record.ownerToken !== ownerToken) return false;
            this.world.removeBody(ownerToken, id);
            this.componentBodies.delete(id);
            if (this.objectBodyIds.get(record.objectId) === id) this.objectBodyIds.delete(record.objectId);
            this._refreshObjectCollision(record.objectId);
            this._retryComponentJoints();
            return true;
        },

        _tryComponentJoint(record) {
            const fallbackBodyA = record.objectId
                ? this.objectBodyIds.get(record.objectId) || null
                : null;
            const configuration = jointConfiguration(record.id, record.properties, fallbackBodyA);
            if (!configuration.bodyA || !configuration.bodyB
                || !this.world.bodies.has(configuration.bodyA)
                || !this.world.bodies.has(configuration.bodyB)
                || configuration.bodyA === configuration.bodyB) {
                if (this.world.joints.has(record.id)) {
                    this.world.removeJoint(record.ownerToken, record.id);
                }
                record.registered = false;
                return false;
            }
            const signature = JSON.stringify(configuration);
            if (record.registered && record.signature === signature && this.world.joints.has(record.id)) {
                return true;
            }
            if (this.world.joints.has(record.id)) this.world.removeJoint(record.ownerToken, record.id);
            this.world.createJoint(record.ownerToken, configuration);
            record.registered = true;
            record.signature = signature;
            return true;
        },

        _retryComponentJoints() {
            for (const record of this.componentJoints.values()) this._tryComponentJoint(record);
        },

        _destroyServices() {
            if (this._destroyed) return false;
            this._destroyed = true;
            for (const entry of this.controllers?.values?.() || []) entry.controller.destroy();
            this.controllers?.clear?.();
            this.world?.destroy?.();
            this.query?.clear?.();
            this.rawProxyConfigurations?.clear?.();
            this.componentColliders?.clear?.();
            this.componentBodies?.clear?.();
            this.componentJoints?.clear?.();
            this.objectColliderIds?.clear?.();
            this.objectBodyIds?.clear?.();
            this.publicEventResources?.clear?.();
            this.world = null;
            this.query = null;
            this.registryToken = null;
            this._ctx = null;
            INTERNAL_QUERY_CAPABILITIES.delete(this);
            return true;
        },

        api: {
            getRegistryToken() {
                return this.registryToken;
            },

            registerProxy(ownerToken, descriptor) {
                requireOwner(ownerToken, 'Spatial proxy');
                const id = this.query.registerProxy(ownerToken, descriptor);
                this.rawProxyConfigurations.set(id, {
                    ownerToken,
                    descriptor: clonePlain(descriptor, {}),
                    configurationManaged: descriptor?.configurationManaged === true
                });
                this._trackPublicEventResource(ownerToken, 'proxies', id);
                return id;
            },

            updateProxy(ownerToken, id, patch = {}) {
                const updated = this.query.updateProxy(ownerToken, id, patch);
                if (updated) {
                    const current = this.rawProxyConfigurations.get(String(id));
                    if (current?.ownerToken === ownerToken) {
                        current.descriptor = mergeProxyConfiguration(current.descriptor, patch);
                        if (patch?.configurationManaged !== undefined) {
                            current.configurationManaged = patch.configurationManaged === true;
                        }
                    }
                }
                return updated;
            },

            unregisterProxy(ownerToken, id) {
                this._endOwnedQueryProxyPairs(ownerToken, id);
                const removed = this.query.unregisterProxy(ownerToken, id);
                if (removed) {
                    this.rawProxyConfigurations.delete(String(id));
                    this._untrackPublicEventResource(ownerToken, 'proxies', id);
                }
                return removed;
            },

            unregisterProxyOwner(ownerToken) {
                for (const id of [...(this.query?.owners?.get?.(ownerToken) || [])]) {
                    this._endOwnedQueryProxyPairs(ownerToken, id);
                }
                const removed = this.query.unregisterOwner(ownerToken);
                for (const [id, entry] of [...this.rawProxyConfigurations]) {
                    if (entry.ownerToken === ownerToken) this.rawProxyConfigurations.delete(id);
                }
                this._untrackPublicEventKind(ownerToken, 'proxies');
                return removed;
            },

            getProxy(id) {
                return this.query.getProxy(id, publicQueryOptions({ triggers: 'include' }));
            },

            /**
             * Resolve explicit object/component references into immutable navigation
             * inputs. This is the supported bridge between navigation builds and the
             * live physics registry; callers never receive bodies, query proxies, or
             * Three.js objects.
             */
            getNavigationBuildSources(sourceReferences = [], options = {}) {
                if (!Array.isArray(sourceReferences)) {
                    throw new Error('Navigation source references must be a list');
                }
                if (sourceReferences.length > 2048) {
                    throw new Error('Navigation source reference budget exceeded (2048)');
                }
                const result = [];
                const seen = new Set();
                for (const rawReference of sourceReferences) {
                    if (options.signal?.aborted) {
                        const error = new Error('Navigation source resolution was cancelled');
                        error.name = 'AbortError';
                        throw error;
                    }
                    const reference = navigationReference(rawReference);
                    if (!reference.objectId && !reference.componentId) {
                        throw new Error('Navigation sources require an objectId or componentId');
                    }
                    const records = reference.componentId
                        ? [this.componentColliders.get(reference.componentId)].filter(Boolean)
                        : [...(this.objectColliderIds.get(reference.objectId) || [])]
                            .map((id) => this.componentColliders.get(id))
                            .filter(Boolean)
                            .sort((left, right) => codeUnitCompare(left.id, right.id));
                    const matching = reference.objectId
                        ? records.filter((record) => record.objectId === reference.objectId)
                        : records;
                    if (!matching.length) {
                        const id = reference.componentId || reference.objectId;
                        throw new Error(`Navigation source '${id}' has no live Physics Collider`);
                    }
                    for (const record of matching) {
                        if (seen.has(record.id)) continue;
                        if (!this._canQuery(record.configuration?.metadata || {}, options)) {
                            throw new Error(`Navigation source '${record.id}' is not visible to this caller`);
                        }
                        const source = navigationSourceForCollider(record);
                        if (!source.shape || !source.transform) {
                            throw new Error(`Navigation source '${record.id}' could not be cloned`);
                        }
                        result.push(source);
                        seen.add(record.id);
                    }
                }
                return clonePlain(result, []);
            },

            getObjectProxyIds(objectId) {
                const id = String(objectId || '');
                if (!id) return [];
                const result = [];
                for (const componentId of this.objectColliderIds.get(id) || []) {
                    const record = this.componentColliders.get(componentId);
                    if (!record || !this._canQuery(record.configuration?.metadata || {}, {})) continue;
                    if (record.standalone) result.push(record.proxyId);
                }
                const bodyId = this.objectBodyIds.get(id);
                const body = bodyId ? this.world?.bodies?.get?.(bodyId) : null;
                if (body) {
                    for (const collider of body.colliders || []) {
                        const proxyId = `physics:${body.id}:${collider.id}`;
                        const proxy = this.query?.proxies?.get?.(proxyId);
                        if (proxy && this._canQuery(proxy.metadata || {}, {})) result.push(proxyId);
                    }
                }
                return [...new Set(result)].sort(codeUnitCompare);
            },

            raycast(options = {}, out = []) {
                return this.query.raycast(publicQueryOptions(options), out);
            },

            segmentCast(options = {}, out = []) {
                return this.query.segmentCast(publicQueryOptions(options), out);
            },

            sphereCast(options = {}, out = []) {
                return this.query.sphereCast(publicQueryOptions(options), out);
            },

            capsuleCast(options = {}, out = []) {
                return this.query.capsuleCast(publicQueryOptions(options), out);
            },

            boxCast(options = {}, out = []) {
                return this.query.boxCast(publicQueryOptions(options), out);
            },

            overlapSphere(options = {}, out = []) {
                return this.query.overlapSphere(publicQueryOptions(options), out);
            },

            overlapCapsule(options = {}, out = []) {
                return this.query.overlapCapsule(publicQueryOptions(options), out);
            },

            overlapBox(options = {}, out = []) {
                return this.query.overlapBox(publicQueryOptions(options), out);
            },

            createBody(ownerToken, configuration = {}) {
                const owner = requireOwner(ownerToken, 'Physics body');
                const id = this.world.createBody(owner, configuration);
                this._trackPublicEventResource(owner, 'bodies', id);
                return id;
            },

            updateBody(ownerToken, id, patch = {}) {
                return this.world.updateBody(ownerToken, id, patch);
            },

            removeBody(ownerToken, id) {
                const removed = this.world.removeBody(ownerToken, id);
                if (removed) this._untrackPublicEventResource(ownerToken, 'bodies', id);
                return removed;
            },

            unregisterBodyOwner(ownerToken) {
                const removed = this.world.unregisterOwner(ownerToken, { clearEvents: false });
                this._untrackPublicEventKind(ownerToken, 'bodies');
                return removed;
            },

            unregisterPhysicsOwner(ownerToken) {
                return this.api.unregisterProxyOwner(ownerToken)
                    + this.api.unregisterBodyOwner(ownerToken)
                    + this.api.unregisterControllerOwner(ownerToken);
            },

            getBodyState(ownerToken, id) {
                if (!this._ownsBody(ownerToken, id)) return null;
                return this.world.getBodyState(id);
            },

            setBodyTransform(ownerToken, id, transform = {}, options = {}) {
                if (!this._ownsBody(ownerToken, id)) return false;
                return this.world.setBodyTransform(id, { ...transform, ...options });
            },

            setBodyEditing(ownerToken, id, editing) {
                if (!this._ownsBody(ownerToken, id)) return false;
                return this.world.setBodyEditing(id, editing);
            },

            setKinematicTarget(ownerToken, id, target = {}) {
                if (!this._ownsBody(ownerToken, id)) return false;
                return this.world.setKinematicTarget(id, target);
            },

            applyForce(ownerToken, id, value) {
                if (!this._ownsBody(ownerToken, id)) return false;
                return this.world.applyForce(id, value);
            },

            applyImpulse(ownerToken, id, value) {
                if (!this._ownsBody(ownerToken, id)) return false;
                return this.world.applyImpulse(id, value);
            },

            wakeBody(ownerToken, id) {
                if (!this._ownsBody(ownerToken, id)) return false;
                return this.world.wakeBody(id);
            },

            createJoint(ownerToken, configuration = {}) {
                const owner = requireOwner(ownerToken, 'Physics joint');
                if (!this._ownsBody(owner, configuration.bodyA)
                    || !this._ownsBody(owner, configuration.bodyB)) {
                    throw new Error('A public physics joint may only connect bodies owned by its caller');
                }
                return this.world.createJoint(owner, configuration);
            },

            removeJoint(ownerToken, id) {
                return this.world.removeJoint(ownerToken, id);
            },

            drainCollisionEvents(ownerToken, out = [], maximum = PHYSICS_LIMITS.maxEvents) {
                const owner = requireOwner(ownerToken, 'Collision event queue');
                return this.world.drainCollisionEvents(out, Math.min(
                    PHYSICS_LIMITS.maxEvents,
                    Math.max(0, integer(maximum, PHYSICS_LIMITS.maxEvents))), owner);
            },

            drainTriggerEvents(ownerToken, out = [], maximum = PHYSICS_LIMITS.maxEvents) {
                const owner = requireOwner(ownerToken, 'Trigger event queue');
                return this.world.drainTriggerEvents(out, Math.min(
                    PHYSICS_LIMITS.maxEvents,
                    Math.max(0, integer(maximum, PHYSICS_LIMITS.maxEvents))), owner);
            },

            createController(ownerToken, configuration = {}) {
                requireOwner(ownerToken, 'Character controller');
                const id = stableId(configuration.id, 'Character controller');
                const existing = this.controllers.get(id);
                if (existing && existing.ownerToken !== ownerToken) {
                    throw new Error(`Character controller '${id}' belongs to another owner`);
                }
                if (!existing && this.controllers.size >= CONTROLLER_LIMIT) {
                    throw new Error(`Character controller budget exhausted (${CONTROLLER_LIMIT})`);
                }
                const state = existing?.controller?.getState?.();
                const normalized = {
                    ...clonePlain(configuration, {}),
                    id,
                    ownerToken,
                    position: Object.hasOwn(configuration, 'position')
                        ? configuration.position : state?.position,
                    velocity: Object.hasOwn(configuration, 'velocity')
                        ? configuration.velocity : state?.velocity,
                    maxSlopeAngle: THREE.MathUtils.degToRad(finite(
                        configuration.maxSlopeAngle, 45, 0, 90)),
                    deferProxy: true,
                    metadata: {
                        ...clonePlain(configuration.metadata, {}),
                        objectId: configuration.objectId || configuration.metadata?.objectId || null,
                        componentId: configuration.componentId || configuration.metadata?.componentId || null,
                        layerId: configuration.layerId ?? configuration.metadata?.layerId ?? null
                    }
                };
                const controller = new CapsuleCharacterController(this.query, normalized);
                const wasActive = existing?.controller?.deactivate?.() === true;
                try {
                    controller.activate();
                } catch (error) {
                    controller.destroy();
                    if (wasActive) existing.controller.activate();
                    throw error;
                }
                existing?.controller?.destroy?.();
                this.controllers.set(id, {
                    id,
                    ownerToken,
                    controller,
                    configuration: clonePlain(configuration, {}),
                    componentManaged: configuration.componentManaged === true
                });
                if (configuration.componentManaged === true) {
                    this._untrackPublicEventResource(ownerToken, 'controllers', id);
                } else {
                    this._trackPublicEventResource(ownerToken, 'controllers', id);
                }
                return id;
            },

            updateController(ownerToken, id, patch = {}) {
                const entry = this.controllers.get(String(id));
                if (!entry || entry.ownerToken !== ownerToken) return false;
                const state = entry.controller.getState();
                const nextPatch = clonePlain(patch, {});
                const next = {
                    ...entry.configuration,
                    ...nextPatch,
                    id: entry.id
                };
                if (!Object.hasOwn(nextPatch, 'position')) next.position = state.position;
                if (!Object.hasOwn(nextPatch, 'velocity')) next.velocity = state.velocity;
                this.api.createController(ownerToken, {
                    ...next
                });
                return true;
            },

            removeController(ownerToken, id) {
                const entry = this.controllers.get(String(id));
                if (!entry || entry.ownerToken !== ownerToken) return false;
                this.world?.endProxyPairs?.(entry.controller.proxyId, ownerToken);
                entry.controller.destroy();
                this.controllers.delete(entry.id);
                this._untrackPublicEventResource(ownerToken, 'controllers', entry.id);
                return true;
            },

            unregisterControllerOwner(ownerToken) {
                let removed = 0;
                for (const [id, entry] of [...this.controllers]) {
                    if (entry.ownerToken === ownerToken) {
                        removed += Number(this.api.removeController(ownerToken, id));
                    }
                }
                return removed;
            },

            moveController(ownerToken, id, desiredDelta, options = {}) {
                const entry = this.controllers.get(String(id));
                if (!entry || entry.ownerToken !== ownerToken) return null;
                return entry.controller.move(desiredDelta, options);
            },

            teleportController(ownerToken, id, position, options = {}) {
                const entry = this.controllers.get(String(id));
                if (!entry || entry.ownerToken !== ownerToken) return false;
                return entry.controller.teleport(position, options);
            },

            setControllerVelocity(ownerToken, id, value) {
                const entry = this.controllers.get(String(id));
                if (!entry || entry.ownerToken !== ownerToken) return false;
                entry.controller.setVelocity(value);
                return true;
            },

            getControllerState(ownerToken, id) {
                if (!this._ownsController(ownerToken, id)) return null;
                return this.controllers.get(String(id))?.controller?.getState?.() || null;
            },

            moveCharacter(componentId, desiredDelta, options = {}) {
                const entry = this.controllers.get(String(componentId));
                if (!entry?.componentManaged || !this._canMutateController(entry)) return null;
                return entry.controller.move(desiredDelta, options);
            },

            getCharacterState(componentId) {
                const entry = this.controllers.get(String(componentId));
                if (!entry?.componentManaged) return null;
                const metadata = entry.controller?.metadata || {};
                if (!this._canQuery(metadata, {})) return null;
                return clonePlain(entry.controller.getState?.(), null);
            },

            teleportCharacter(componentId, position, options = {}) {
                const entry = this.controllers.get(String(componentId));
                if (!entry?.componentManaged || !this._canMutateController(entry)) return false;
                return entry.controller.teleport(position, options);
            },

            upsertComponentCollider(ownerToken, componentId, object, configuration) {
                requireOwner(ownerToken, 'Component collider');
                const id = stableId(componentId, 'Component collider');
                if (!object?.id) throw new Error('Component collider requires an object');
                const existing = this.componentColliders.get(id);
                if (existing && existing.ownerToken !== ownerToken) {
                    throw new Error(`Component collider '${id}' belongs to another owner`);
                }
                if (existing && existing.objectId !== object.id) {
                    this._untrackObjectCollider(existing.objectId, id);
                    this._endOwnedQueryProxyPairs(ownerToken, existing.proxyId);
                    this.query.unregisterProxy(ownerToken, existing.proxyId);
                }
                const record = {
                    id,
                    ownerToken,
                    objectId: object.id,
                    object,
                    configuration,
                    proxyId: `component-collider:${id}`,
                    standalone: existing?.standalone === true
                };
                this.componentColliders.set(id, record);
                this._trackObjectCollider(object.id, id);
                this._refreshObjectCollision(object.id);
                return id;
            },

            removeComponentCollider(ownerToken, componentId) {
                const id = String(componentId);
                const record = this.componentColliders.get(id);
                if (!record || record.ownerToken !== ownerToken) return false;
                this._endOwnedQueryProxyPairs(ownerToken, record.proxyId);
                this.query.unregisterProxy(ownerToken, record.proxyId);
                this.componentColliders.delete(id);
                this._untrackObjectCollider(record.objectId, id);
                this._refreshObjectCollision(record.objectId);
                return true;
            },

            isComponentColliderConsumed(ownerToken, componentId) {
                const record = this.componentColliders.get(String(componentId));
                return Boolean(record?.ownerToken === ownerToken
                    && this.objectBodyIds.has(record.objectId));
            },

            upsertComponentBody(ownerToken, componentId, object, properties = {}, presentation = {}) {
                requireOwner(ownerToken, 'Component body');
                const id = stableId(componentId, 'Component body');
                if (!object?.id) throw new Error('Component body requires an object');
                const existing = this.componentBodies.get(id);
                if (existing && existing.ownerToken !== ownerToken) {
                    throw new Error(`Component body '${id}' belongs to another owner`);
                }
                const occupying = this.objectBodyIds.get(object.id);
                if (occupying && occupying !== id) {
                    throw new Error(`Object '${object.id}' already has rigid body '${occupying}'`);
                }
                if (existing && existing.objectId !== object.id) {
                    this.objectBodyIds.delete(existing.objectId);
                    this.world.removeBody(ownerToken, id);
                    this._refreshObjectCollision(existing.objectId);
                }
                this.componentBodies.set(id, {
                    id,
                    ownerToken,
                    objectId: object.id,
                    object,
                    properties: clonePlain(properties, {}),
                    layerId: presentation?.layerId ?? object?.data?.layerId ?? null,
                    ownerId: object?.data?.owner || null,
                    targetAccess: clonePlain(object?.data?.mutationAccess, null),
                    prepareTransform: typeof presentation?.prepareTransform === 'function'
                        ? presentation.prepareTransform
                        : existing?.prepareTransform || null,
                    writeTransform: typeof presentation?.writeTransform === 'function'
                        ? presentation.writeTransform
                        : existing?.writeTransform || null
                });
                this.objectBodyIds.set(object.id, id);
                this._refreshObjectCollision(object.id);
                return id;
            },

            removeComponentBody(ownerToken, componentId) {
                return this._removeComponentBody(ownerToken, String(componentId));
            },

            upsertComponentController(ownerToken, componentId, object, properties = {}) {
                if (!object?.id) throw new Error('Component controller requires an object');
                const pose = captureObjectTransform(object);
                return this.api.createController(ownerToken, {
                    ...clonePlain(properties, {}),
                    id: stableId(componentId, 'Component controller'),
                    position: vectorRecord(pose.position),
                    componentManaged: true,
                    metadata: {
                        objectId: object.id,
                        componentId,
                        layerId: properties.layerId ?? null,
                        ownerId: properties.ownerId ?? object?.data?.owner ?? null,
                        targetAccess: clonePlain(
                            properties.targetAccess ?? object?.data?.mutationAccess, null)
                    }
                });
            },

            removeComponentController(ownerToken, componentId) {
                return this.api.removeController(ownerToken, componentId);
            },

            upsertComponentJoint(ownerToken, componentId, objectId, properties = {}) {
                requireOwner(ownerToken, 'Component joint');
                const id = stableId(componentId, 'Component joint');
                const existing = this.componentJoints.get(id);
                if (existing && existing.ownerToken !== ownerToken) {
                    throw new Error(`Component joint '${id}' belongs to another owner`);
                }
                const record = {
                    id,
                    ownerToken,
                    objectId,
                    properties: clonePlain(properties, {}),
                    registered: existing?.registered === true,
                    signature: existing?.signature || null
                };
                this.componentJoints.set(id, record);
                return this._tryComponentJoint(record);
            },

            removeComponentJoint(ownerToken, componentId) {
                const id = String(componentId);
                const record = this.componentJoints.get(id);
                if (!record || record.ownerToken !== ownerToken) return false;
                this.world.removeJoint(ownerToken, id);
                this.componentJoints.delete(id);
                return true;
            },

            isComponentJointRegistered(ownerToken, componentId) {
                const record = this.componentJoints.get(String(componentId));
                return Boolean(record?.ownerToken === ownerToken
                    && record.registered && this.world.joints.has(record.id));
            },

            getStats() {
                return clonePlain({
                    version: 1,
                    queries: {
                        proxyCount: this.query?.proxies?.size || 0,
                        generation: this.query?.generation || 0,
                        maximum: this.query?.maxProxies || SPATIAL_QUERY_LIMITS.maxProxies
                    },
                    world: {
                        ...(this.lastStep || {}),
                        bodyCount: this.world?.bodies?.size || 0,
                        jointCount: this.world?.joints?.size || 0
                    },
                    controllers: {
                        count: this.controllers?.size || 0,
                        maximum: CONTROLLER_LIMIT
                    },
                    components: {
                        colliders: this.componentColliders?.size || 0,
                        bodies: this.componentBodies?.size || 0,
                        joints: this.componentJoints?.size || 0
                    }
                }, {});
            },

            getProfilerSnapshot() {
                return {
                    ...this.api.getStats(),
                    scheduler: this.grid?.modules?.get?.('core.components')?.api
                        ?.getComponentProfile?.(PHYSICS_INSTANCE_ID) || null
                };
            },

            serializeConfiguration(ownerToken) {
                const owner = requireOwner(ownerToken, 'Physics configuration');
                const world = this.world.serializeConfiguration(owner);
                const componentBodyIds = new Set(this.componentBodies.keys());
                const componentJointIds = new Set(this.componentJoints.keys());
                return clonePlain({
                    version: 1,
                    fixedDelta: world.fixedDelta,
                    gravity: world.gravity,
                    proxies: [...this.rawProxyConfigurations]
                        .filter(([, entry]) => entry.ownerToken === owner
                            && !entry.configurationManaged)
                        .sort(([a], [b]) => codeUnitCompare(a, b))
                        .map(([id, entry]) => ({ id, ...entry.descriptor })),
                    bodies: world.bodies.filter((body) => body.id !== SYSTEM_GROUND_ID
                        && !componentBodyIds.has(body.id)),
                    joints: world.joints.filter((joint) => joint.id !== SYSTEM_GROUND_ID
                        && !componentJointIds.has(joint.id)),
                    controllers: [...this.controllers.values()]
                        .filter((entry) => entry.ownerToken === owner && !entry.componentManaged)
                        .sort((a, b) => codeUnitCompare(a.id, b.id))
                        .map((entry) => ({ id: entry.id, ...entry.configuration }))
                }, {});
            },

            getLimits() {
                return { ...CORE_PHYSICS_LIMITS };
            }
        }
    };
}

export default createCorePhysicsModule();
