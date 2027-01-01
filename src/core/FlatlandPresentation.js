// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { flatlandOrder, FlatlandDepthManager } from './FlatlandDepth.js';

export const FLATLAND_PRESENTATION_POLICIES = Object.freeze([
    'upright',
    'ground',
    'camera-facing',
    'canonical'
]);

export const DEFAULT_FLATLAND_PRESENTATION_POLICY = 'upright';

export const DEFAULT_FLATLAND_MODEL_VIEW = 'isometric';
export const FLATLAND_MODEL_VIEWS = Object.freeze(['front', 'top', 'isometric']);
const MODEL_PRIMITIVES = new Set(['core:cube','core:sphere','core:pyramid','core:cylinder','core:capsule','core:torus']);
// View from equal distances along +X, +Y and +Z. The canvas camera still
// looks down -Y, so this is a temporary basis change around each model.
const ISOMETRIC_BASES = [0, 1, 2, 3].map(turn =>
    new THREE.Matrix4().makeRotationX(-Math.atan(Math.SQRT2))
        .multiply(new THREE.Matrix4().makeRotationY(-Math.PI / 4 + turn * Math.PI / 2)));

function isModel(entity) {
    if (entity.type === 'core:file') return entity.modelGroup?.visible === true && entity._modelLoaded === true;
    if (MODEL_PRIMITIVES.has(entity.type)) return true;
    return entity.type === 'core:group' && entity.data?.components?.some(component =>
        component.enabled !== false && (component.type === 'model' || component.type === 'mesh-renderer'));
}

const PRESENTED_POLICIES = new Set(['upright', 'camera-facing']);
const FLATLAND_CAMERA_DIRECTION = new THREE.Vector3(0, 1, 0);
const FLATLAND_CANVAS_UP = new THREE.Vector3(0, 0, -1);

export function normalizeFlatlandPresentationPolicy(
    value,
    fallback = DEFAULT_FLATLAND_PRESENTATION_POLICY
) {
    const normalizedFallback = FLATLAND_PRESENTATION_POLICIES.includes(fallback)
        ? fallback
        : DEFAULT_FLATLAND_PRESENTATION_POLICY;
    return FLATLAND_PRESENTATION_POLICIES.includes(value)
        ? value
        : normalizedFallback;
}

/**
 * Viewer-local presentation for the north-up Flatland camera.
 *
 * This is the neutral basis for an upright object: familiar local front (+Z)
 * faces the overhead camera (+Y), while local up (+Y) maps to canvas up (-Z).
 * The runtime resolver adapts that basis to the object's current orientation
 * so content already authored flat is not tilted a second time.
 */
export const FLATLAND_CAMERA_FACING_BASIS = Object.freeze(
    new THREE.Matrix4().makeRotationX(-Math.PI / 2)
);

function shouldPresent(policy) {
    return PRESENTED_POLICIES.has(policy);
}

/**
 * Owns temporary root-matrix overrides between the final update seam and the
 * next simulation tick. Entity position/rotation/scale are never changed.
 */
export class FlatlandPresentationManager {
    constructor({ getEntities, getPolicy, isActive, getCamera, getModelView = () => DEFAULT_FLATLAND_MODEL_VIEW,
        getIsometricTurn = () => 0 } = {}) {
        this.getIsometricTurn = getIsometricTurn;
        this.getModelView = getModelView;
        this.getEntities = typeof getEntities === 'function' ? getEntities : () => [];
        this.getPolicy = typeof getPolicy === 'function'
            ? getPolicy
            : () => DEFAULT_FLATLAND_PRESENTATION_POLICY;
        this.isActive = typeof isActive === 'function' ? isActive : () => false;
        this.getCamera = typeof getCamera === 'function' ? getCamera : () => null;
        this.records = new Map();
        this.suspended = new WeakSet();
        this.depth = new FlatlandDepthManager();
        this._position = new THREE.Vector3();
        this._quaternion = new THREE.Quaternion();
        this._scale = new THREE.Vector3();
        this._authoredUp = new THREE.Vector3();
        this._authoredFront = new THREE.Vector3();
        this._displayUp = new THREE.Vector3();
        this._displayRight = new THREE.Vector3();
        this._displayBasis = new THREE.Matrix4();
        this._displayQuaternion = new THREE.Quaternion();
        this._inverseQuaternion = new THREE.Quaternion();
        this._correctionQuaternion = new THREE.Quaternion();
        this._correctionMatrix = new THREE.Matrix4();
    }

    policyFor(entity) {
        return normalizeFlatlandPresentationPolicy(this.getPolicy(entity));
    }

    presents(entity) {
        if (!entity || this.suspended.has(entity) || this.isActive() !== true) return false;
        const policy = this.policyFor(entity);
        return shouldPresent(policy) || (this.getModelView() === 'isometric' &&
            policy === 'canonical' && isModel(entity));
    }

    compose(entity, baseMatrix, target = new THREE.Matrix4()) {
        if (!baseMatrix?.isMatrix4 || !this.presents(entity)) return null;
        const view = this.getModelView();
        if (view !== 'front' && isModel(entity)) {
            if (view === 'top') return target.copy(baseMatrix);
            if (view === 'isometric') {
                this._position.setFromMatrixPosition(baseMatrix);
                return target.copy(baseMatrix).premultiply(ISOMETRIC_BASES[this.getIsometricTurn()] ?? ISOMETRIC_BASES[0]).setPosition(this._position);
            }
        }
        baseMatrix.decompose(this._position, this._quaternion, this._scale);

        // Use projected up for flat-authored content and projected opposite
        // front for upright content. Both rotate with intentional world yaw;
        // choosing the stronger projection avoids a near-singular roll.
        this._authoredUp.set(0, 1, 0).applyQuaternion(this._quaternion);
        this._displayUp.copy(this._authoredUp);
        this._displayUp.y = 0;
        this._authoredFront.set(0, 0, -1).applyQuaternion(this._quaternion);
        this._authoredFront.y = 0;
        // Choose the well-conditioned axis. A few degrees of upright pitch
        // must not turn a tiny projected up vector into an arbitrary roll.
        // Flat-authored content instead has a strong projected up vector.
        if (this._authoredFront.lengthSq() > this._displayUp.lengthSq()) {
            this._displayUp.copy(this._authoredFront);
        }
        if (this._displayUp.lengthSq() <= 1e-12) {
            this._displayUp.copy(FLATLAND_CANVAS_UP);
        } else {
            this._displayUp.normalize();
        }
        this._displayRight.crossVectors(
            this._displayUp,
            FLATLAND_CAMERA_DIRECTION
        ).normalize();
        this._displayBasis.makeBasis(
            this._displayRight,
            this._displayUp,
            FLATLAND_CAMERA_DIRECTION
        );
        this._displayQuaternion.setFromRotationMatrix(this._displayBasis);
        this._inverseQuaternion.copy(this._quaternion).invert();
        this._correctionQuaternion.copy(this._displayQuaternion)
            .multiply(this._inverseQuaternion);
        this._correctionMatrix.makeRotationFromQuaternion(this._correctionQuaternion);

        // Premultiply the live linear transform so component-authored scale
        // and shear survive. Reset the translation afterward: presentation
        // rotates around the entity anchor rather than the world origin.
        target.copy(baseMatrix).premultiply(this._correctionMatrix);
        target.setPosition(this._position);
        return target;
    }

    applyEntity(entity) {
        const mesh = entity?.mesh;
        if (!mesh?.matrix || !this.presents(entity) || this.records.has(entity)) return false;
        if (mesh.matrixAutoUpdate !== false) mesh.updateMatrix?.();
        const record = {
            mesh,
            matrix: mesh.matrix.clone(),
            matrixAutoUpdate: mesh.matrixAutoUpdate !== false
        };
        this.records.set(entity, record);
        this.compose(entity, record.matrix, mesh.matrix);
        mesh.matrixAutoUpdate = false;
        mesh.matrixWorldNeedsUpdate = true;
        mesh.updateWorldMatrix?.(true, true);
        return true;
    }

    applyAll() {
        if (this.isActive() !== true) {
            this.restoreAll();
            return 0;
        }
        // A direct extra render/capture can run without an intervening update.
        // Rebase from the exact live matrix instead of compounding the basis.
        if (this.records.size) this.restoreAll();
        let count = 0;
        const entities = [...(this.getEntities() || [])];
        for (const entity of entities) {
            if (this.applyEntity(entity)) count++;
        }
        // Ground normally uses real depth. If a canvas object must go below
        // it, reserve one shared depth band so the floor won't hide that object.
        const hasBelow = entities.some(entity => entity.data?.flatlandOrder === -1);
        const ground = new Set();
        const canvas = entities.filter(entity => {
            if (this.policyFor(entity) !== 'ground') return true;
            if (entity.data?.flatlandPresentation !== 'ground') return false;
            if (flatlandOrder(entity.data.flatlandOrder)) return true;
            if (hasBelow) ground.add(entity);
            return hasBelow;
        });
        this.depth.apply(canvas, this.getCamera(), ground);
        return count;
    }

    restoreEntity(entity) {
        const record = this.records.get(entity);
        if (!record) return false;
        this.records.delete(entity);
        const mesh = record.mesh;
        if (!mesh?.matrix) return true;
        mesh.matrix.copy(record.matrix);
        mesh.matrixAutoUpdate = record.matrixAutoUpdate;
        mesh.matrixWorldNeedsUpdate = true;
        mesh.updateWorldMatrix?.(true, true);
        return true;
    }

    restoreAll() {
        this.depth.restore();
        if (!this.records.size) return 0;
        const entities = [...this.records.keys()];
        let count = 0;
        for (const entity of entities) {
            if (this.restoreEntity(entity)) count++;
        }
        return count;
    }

    suspend(entity) {
        if (!entity || typeof entity !== 'object') return false;
        this.restoreEntity(entity);
        this.suspended.add(entity);
        return true;
    }

    resume(entity, { apply = true } = {}) {
        if (!entity || typeof entity !== 'object') return false;
        const wasSuspended = this.suspended.delete(entity);
        if (apply && this.presents(entity)) this.applyEntity(entity);
        return wasSuspended;
    }

    refreshEntity(entity) {
        if (!entity?.mesh) return false;
        const record = this.records.get(entity);
        if (record) {
            // The editor has already written a new canonical TRS to the mesh.
            // Drop the stale restore snapshot instead of copying it back over
            // that edit, then adopt the new matrix as this frame's base.
            this.records.delete(entity);
        }
        return this.applyEntity(entity);
    }

    destroy() {
        this.restoreAll();
        this.depth.destroy();
        this.records.clear();
        this.suspended = new WeakSet();
    }
}

/**
 * A TransformControls target that lives in Flatland's presented plane while
 * the entity continues to store its ordinary spatial transform.
 */
export class FlatlandTransformAdapter {
    constructor(entity, presentationMatrix) {
        if (!entity?.position || !entity?.rotation || !entity?.scale
            || !presentationMatrix?.isMatrix4) {
            throw new TypeError('Flatland transforms require an entity and presentation matrix');
        }
        this.entity = entity;
        this.proxy = new THREE.Object3D();
        presentationMatrix.decompose(
            this.proxy.position,
            this.proxy.quaternion,
            this.proxy.scale
        );
        this.startPresentationQuaternion = this.proxy.quaternion.clone();
        this.startPresentationScale = this.proxy.scale.clone();
        this.startCanonicalQuaternion = new THREE.Quaternion().setFromEuler(entity.rotation);
        this.startCanonicalScale = entity.scale.clone();
        this._inversePresentationQuaternion = this.startPresentationQuaternion.clone().invert();
        this._deltaQuaternion = new THREE.Quaternion();
        this._canonicalQuaternion = new THREE.Quaternion();
    }

    apply({ minY = 0 } = {}) {
        const entity = this.entity;
        entity.position.copy(this.proxy.position);
        if (Number.isFinite(Number(minY)) && entity.position.y < Number(minY)) {
            entity.position.y = Number(minY);
            this.proxy.position.y = entity.position.y;
        }

        for (const axis of ['x', 'y', 'z']) {
            const base = this.startPresentationScale[axis];
            const ratio = Math.abs(base) > 1e-12 ? this.proxy.scale[axis] / base : 1;
            entity.scale[axis] = this.startCanonicalScale[axis] * ratio;
        }

        this._deltaQuaternion.copy(this.proxy.quaternion)
            .multiply(this._inversePresentationQuaternion);
        this._canonicalQuaternion.copy(this._deltaQuaternion)
            .multiply(this.startCanonicalQuaternion);
        entity.rotation.setFromQuaternion(
            this._canonicalQuaternion,
            entity.rotation.order
        );
        return entity;
    }
}
