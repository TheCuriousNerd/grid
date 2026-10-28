import * as THREE from 'three';
import { SpatialMath } from './SpatialQueryService.js';

const EPSILON = 1e-7;
const QUERY_CAPABILITIES = new WeakMap();

export const CHARACTER_CONTROLLER_LIMITS = Object.freeze({
    maxSlideIterations: 8,
    maxHits: 16,
    maxStepHeight: 4,
    maxGroundSnap: 2
});

function finite(value, fallback = 0) {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
}

function positive(value, fallback, maximum = 10000) {
    return THREE.MathUtils.clamp(Math.abs(finite(value, fallback)), EPSILON, maximum);
}

function vectorRecord(value) {
    return { x: value.x, y: value.y, z: value.z };
}

/**
 * Deterministic kinematic capsule movement over a SpatialQueryService scene.
 * The controller owns only a trigger proxy; authored platforms and obstacles
 * stay in the shared query service and therefore use the same filters as all
 * other spatial tools.
 */
export class CapsuleCharacterController {
    constructor(queryService, options = {}) {
        if (!queryService?.capsuleCast || !queryService?.overlapCapsule) {
            throw new Error('CapsuleCharacterController requires a SpatialQueryService');
        }
        this.queryService = queryService;
        QUERY_CAPABILITIES.set(this, options.queryCapability ?? null);
        this.ownerToken = options.ownerToken ?? Symbol('character-controller');
        this.id = String(options.id || 'character').trim();
        if (!this.id) throw new Error('Character controller requires a stable string id');
        this.proxyId = String(options.proxyId || `character:${this.id}`);
        this.position = SpatialMath.vector(options.position);
        this.velocity = SpatialMath.vector(options.velocity);
        this.radius = positive(options.radius, 0.35, 100);
        this.halfHeight = Math.max(0, finite(options.halfHeight, 0.55));
        this.skinWidth = THREE.MathUtils.clamp(
            positive(options.skinWidth, 0.002, 1), EPSILON, this.radius * 0.5);
        this.stepHeight = THREE.MathUtils.clamp(
            finite(options.stepHeight, 0.3), 0, CHARACTER_CONTROLLER_LIMITS.maxStepHeight);
        this.groundSnap = THREE.MathUtils.clamp(
            finite(options.groundSnap, 0.15), 0, CHARACTER_CONTROLLER_LIMITS.maxGroundSnap);
        this.maxSlopeAngle = THREE.MathUtils.clamp(
            finite(options.maxSlopeAngle, Math.PI / 4), 0, Math.PI / 2);
        this.minimumGroundNormal = Math.cos(this.maxSlopeAngle);
        this.maxSlideIterations = Math.trunc(THREE.MathUtils.clamp(
            finite(options.maxSlideIterations, 4), 1,
            CHARACTER_CONTROLLER_LIMITS.maxSlideIterations));
        this.layers = Math.trunc(finite(options.layers ?? options.layer, 1)) & 0xffff;
        this.mask = Math.trunc(finite(options.mask, 0xffff)) & 0xffff;
        this.metadata = {
            ...(options.metadata || {}),
            controllerId: this.id,
            spatialKind: 'character'
        };
        this.grounded = false;
        this.groundProxyId = null;
        this.groundNormal = new THREE.Vector3(0, 1, 0);
        this._platformPosition = null;
        this._destroyed = false;
        this._active = false;
        this._hits = [];
        if (options.deferProxy !== true) this.activate();
    }

    _capsuleAt(position) {
        return {
            a: position.clone().add(new THREE.Vector3(0, -this.halfHeight, 0)),
            b: position.clone().add(new THREE.Vector3(0, this.halfHeight, 0)),
            radius: this.radius
        };
    }

    _queryOptions(extra = {}) {
        return {
            layers: this.layers,
            mask: this.mask,
            triggers: 'exclude',
            excludeProxyIds: new Set([this.proxyId]),
            activeLayerOnly: extra.activeLayerOnly,
            internalCapability: QUERY_CAPABILITIES.get(this),
            maxResults: Math.min(
                CHARACTER_CONTROLLER_LIMITS.maxHits,
                finite(extra.maxResults, CHARACTER_CONTROLLER_LIMITS.maxHits)),
            ...extra
        };
    }

    _syncProxy(create = false) {
        const descriptor = {
            id: this.proxyId,
            shape: { type: 'capsule', radius: this.radius, halfHeight: this.halfHeight },
            position: this.position,
            trigger: true,
            layers: this.layers,
            mask: this.mask,
            metadata: this.metadata
        };
        if (create || !this.queryService.updateProxy(this.ownerToken, this.proxyId, descriptor)) {
            this.queryService.registerProxy(this.ownerToken, descriptor);
        }
        this._active = true;
    }

    _visibleProxy(id) {
        return this.queryService.getProxy(
            id,
            this._queryOptions({ triggers: 'include' })
        );
    }

    activate() {
        if (this._destroyed) throw new Error('Character controller has been destroyed');
        if (this._active) return false;
        this._syncProxy(true);
        return true;
    }

    deactivate() {
        if (this._destroyed || !this._active) return false;
        const removed = this.queryService.unregisterProxy(this.ownerToken, this.proxyId);
        this._active = false;
        return removed;
    }

    _cast(position, delta, maximumResults = 1) {
        const distance = delta.length();
        if (distance <= EPSILON) return [];
        const capsule = this._capsuleAt(position);
        const bottom = position.y - this.halfHeight - this.radius;
        const hits = this.queryService.capsuleCast(this._queryOptions({
            ...capsule,
            direction: delta,
            distance,
            maxResults: CHARACTER_CONTROLLER_LIMITS.maxHits,
            predicate: (metadata, proxyId) => {
                if (metadata?.oneWayWalkable !== true) return true;
                if (delta.y >= -EPSILON) return false;
                const proxy = this._visibleProxy(proxyId);
                return !proxy?.aabb || bottom >= proxy.aabb.max.y - this.skinWidth * 2;
            }
        }), this._hits);
        // A teleport or moving platform can leave a shallow initial overlap.
        // Zero-distance hits must allow outward or tangential escape, while
        // retaining inward contacts that would deepen the overlap.
        // Keep other hits (especially ceilings) in the same bounded sweep.
        return hits.filter(hit => hit.distance > EPSILON
            || delta.x * hit.normal.x + delta.y * hit.normal.y + delta.z * hit.normal.z < -EPSILON)
            .slice(0, maximumResults);
    }

    _overlaps(position) {
        const capsule = this._capsuleAt(position);
        return this.queryService.overlapCapsule(this._queryOptions({
            ...capsule,
            maxResults: 1,
            predicate: (metadata) => metadata?.oneWayWalkable !== true
        }), this._hits).length > 0;
    }

    _applyPlatformMotion() {
        if (!this.grounded || !this.groundProxyId || !this._platformPosition) return;
        const proxy = this._visibleProxy(this.groundProxyId);
        if (!proxy) {
            this.grounded = false;
            this.groundProxyId = null;
            this._platformPosition = null;
            return;
        }
        const current = SpatialMath.vector(proxy.position);
        this.position.add(current.clone().sub(this._platformPosition));
        this._platformPosition.copy(current);
    }

    _setGround(hit) {
        if (hit?.metadata?.walkable === false) return false;
        this.grounded = true;
        this.groundProxyId = hit.proxyId;
        this.groundNormal.set(hit.normal.x, hit.normal.y, hit.normal.z).normalize();
        const proxy = this._visibleProxy(hit.proxyId);
        this._platformPosition = proxy ? SpatialMath.vector(proxy.position) : null;
        if (this.velocity.y < 0) this.velocity.y = 0;
        return true;
    }

    _clearGround() {
        this.grounded = false;
        this.groundProxyId = null;
        this._platformPosition = null;
        this.groundNormal.set(0, 1, 0);
    }

    _tryStep(position, remaining, blockingHit) {
        if (this.stepHeight <= EPSILON
            || Math.hypot(blockingHit.normal.x, blockingHit.normal.z) <= 0.05) {
            return null;
        }
        const horizontal = new THREE.Vector3(remaining.x, 0, remaining.z);
        if (horizontal.lengthSq() <= EPSILON) return null;
        const raised = position.clone().add(new THREE.Vector3(0, this.stepHeight + this.skinWidth, 0));
        if (this._overlaps(raised)) return null;
        const forwardHits = this._cast(raised, horizontal);
        let forwardDistance = horizontal.length();
        if (forwardHits.length) {
            forwardDistance = Math.max(0, forwardHits[0].distance - this.skinWidth);
        }
        if (forwardDistance <= this.skinWidth) return null;
        const candidate = raised.clone().addScaledVector(horizontal.normalize(), forwardDistance);
        const down = new THREE.Vector3(
            0, -(this.stepHeight + this.groundSnap + this.skinWidth), 0);
        const groundHits = this._cast(candidate, down);
        if (!groundHits.length
            || groundHits[0].normal.y < this.minimumGroundNormal
            || groundHits[0].metadata?.walkable === false) return null;
        const groundHit = {
            ...groundHits[0],
            point: { ...groundHits[0].point },
            normal: { ...groundHits[0].normal }
        };
        candidate.y -= Math.max(0, groundHit.distance - this.skinWidth);
        if (this._overlaps(candidate)) candidate.y += this.skinWidth * 2;
        return { position: candidate, hit: groundHit, forwardDistance };
    }

    _snapToGround(wasGrounded, requestedDelta) {
        if (requestedDelta.y > EPSILON || (!wasGrounded && this.velocity.y > EPSILON)) return null;
        const distance = this.groundSnap + this.skinWidth;
        if (distance <= EPSILON) return null;
        const hits = this._cast(this.position, new THREE.Vector3(0, -distance, 0));
        if (!hits.length
            || hits[0].normal.y < this.minimumGroundNormal
            || hits[0].metadata?.walkable === false) return null;
        this.position.y -= Math.max(0, hits[0].distance - this.skinWidth);
        this._setGround(hits[0]);
        return hits[0];
    }

    move(desiredDelta, options = {}) {
        if (this._destroyed) throw new Error('Character controller has been destroyed');
        const deltaTime = positive(options.deltaTime, 1 / 60, 10);
        const requested = SpatialMath.vector(desiredDelta);
        const start = this.position.clone();
        const wasGrounded = this.grounded;
        this._applyPlatformMotion();
        this._clearGround();
        let remaining = requested.clone();
        const contacts = [];

        for (let iteration = 0;
            iteration < this.maxSlideIterations && remaining.lengthSq() > EPSILON;
            iteration++) {
            const hits = this._cast(this.position, remaining);
            if (!hits.length) {
                this.position.add(remaining);
                remaining.set(0, 0, 0);
                break;
            }
            const hit = { ...hits[0], point: { ...hits[0].point }, normal: { ...hits[0].normal } };
            contacts.push(hit);
            const normal = new THREE.Vector3(hit.normal.x, hit.normal.y, hit.normal.z).normalize();
            const requestedLength = remaining.length();
            const travel = Math.max(0, hit.distance - this.skinWidth);
            if (travel > EPSILON) {
                this.position.addScaledVector(remaining, travel / requestedLength);
            }
            const consumed = requestedLength > EPSILON ? travel / requestedLength : 1;
            const unconsumed = remaining.clone().multiplyScalar(Math.max(0, 1 - consumed));

            const step = this._tryStep(this.position, unconsumed, hit);
            if (step) {
                this.position.copy(step.position);
                this._setGround(step.hit);
                const horizontalLength = Math.hypot(unconsumed.x, unconsumed.z);
                const fraction = horizontalLength > EPSILON
                    ? Math.min(1, step.forwardDistance / horizontalLength) : 1;
                remaining.copy(unconsumed).multiplyScalar(1 - fraction);
                remaining.y = Math.max(0, remaining.y);
                continue;
            }

            remaining.copy(unconsumed);
            const intoSurface = remaining.dot(normal);
            if (intoSurface < 0) remaining.addScaledVector(normal, -intoSurface);
            if (normal.y >= this.minimumGroundNormal && requested.y <= EPSILON) this._setGround(hit);
            if (travel <= EPSILON && Math.abs(intoSurface) <= EPSILON) break;
        }

        const groundHit = this.grounded ? null : this._snapToGround(wasGrounded, requested);
        const actual = this.position.clone().sub(start);
        this.velocity.copy(actual).multiplyScalar(1 / deltaTime);
        if (this.grounded && this.velocity.y < 0) this.velocity.y = 0;
        this._syncProxy();
        return {
            position: vectorRecord(this.position),
            movement: vectorRecord(actual),
            velocity: vectorRecord(this.velocity),
            grounded: this.grounded,
            groundProxyId: this.groundProxyId,
            groundNormal: vectorRecord(this.groundNormal),
            contacts,
            snapped: Boolean(groundHit)
        };
    }

    setVelocity(value) {
        this.velocity.copy(SpatialMath.vector(value));
        return this;
    }

    teleport(position, options = {}) {
        if (this._destroyed) return false;
        this.position.copy(SpatialMath.vector(position));
        if (options.resetVelocity !== false) this.velocity.set(0, 0, 0);
        this._clearGround();
        this._syncProxy();
        return true;
    }

    getState() {
        return {
            id: this.id,
            proxyId: this.proxyId,
            position: vectorRecord(this.position),
            velocity: vectorRecord(this.velocity),
            grounded: this.grounded,
            groundProxyId: this.groundProxyId,
            groundNormal: vectorRecord(this.groundNormal)
        };
    }

    destroy() {
        if (this._destroyed) return false;
        this.deactivate();
        this._destroyed = true;
        QUERY_CAPABILITIES.delete(this);
        this._clearGround();
        return true;
    }
}
