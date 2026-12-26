// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { splitSerializedColor } from '../../../core/color.js';
import {
    sharedPresentationElapsedSeconds
} from '../components/SharedPresentationClock.js';

export const DEFAULT_OBJECT_ROTATION_SPEED = 60;
export const MAX_OBJECT_ROTATION_SPEED = 1440;
const PERSISTENCE_TRANSFORM_OVERRIDE = Symbol.for('grid.entity.persistenceTransformOverride');

// Bobbing: a subtle vertical hover. Phase advances in radians per second and
// the amplitude is in world units.
const BOB_SPEED = 1.5;
const BOB_AMPLITUDE = 0.02;

// Per-axis continuous rotation. `rotate` predates the X and Z toggles and keeps
// its original meaning (the Y axis) so existing spaces, prefabs and property
// patches load unchanged.
export const OBJECT_ROTATION_AXIS_FLAGS = Object.freeze({
    x: 'rotateX',
    y: 'rotate',
    z: 'rotateZ'
});

const SPIN_AXES = Object.freeze(['x', 'y', 'z']);
export const PRESENTATION_EPOCH_FIELD = 'presentationEpoch';

export function normalizeObjectRotationSpeed(value) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return DEFAULT_OBJECT_ROTATION_SPEED;
    return Math.min(MAX_OBJECT_ROTATION_SPEED, Math.max(0, numeric));
}

export function normalizePresentationEpoch(value, fallback = null) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric < 0) return fallback;
    return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(numeric));
}

function finiteTransformNumber(value, fallback) {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : fallback;
}

function persistenceVector(value, fallback) {
    return {
        x: finiteTransformNumber(value?.x, fallback?.x ?? 0),
        y: finiteTransformNumber(value?.y, fallback?.y ?? 0),
        z: finiteTransformNumber(value?.z, fallback?.z ?? 0)
    };
}

export function setEntityPersistenceTransform(entity, owner, transform) {
    if (!entity || !owner || !transform) return false;
    const current = entity[PERSISTENCE_TRANSFORM_OVERRIDE];
    if (current) {
        if (!(current.owners instanceof Set)) {
            current.owners = new Set(current.owner ? [current.owner] : []);
            delete current.owner;
        }
        const alreadyOwned = current.owners.has(owner);
        current.owners.add(owner);
        // A second presentation writer often starts after an earlier writer
        // has already changed the live transform. Preserve the first authored
        // base in that case. An existing owner may still replace the base when
        // it deliberately adopts a later editor/world transform.
        if (!alreadyOwned) return true;
    }
    const fallback = {
        position: entity.position,
        rotation: entity.rotation,
        scale: entity.scale
    };
    const value = {
        owners: current?.owners || new Set([owner]),
        transform: {
            position: persistenceVector(transform.position, fallback.position),
            rotation: persistenceVector(transform.rotation, fallback.rotation),
            scale: persistenceVector(transform.scale, fallback.scale)
        }
    };
    Object.defineProperty(entity, PERSISTENCE_TRANSFORM_OVERRIDE, {
        configurable: true,
        writable: true,
        value
    });
    return true;
}

export function clearEntityPersistenceTransform(entity, owner) {
    const current = entity?.[PERSISTENCE_TRANSFORM_OVERRIDE];
    if (!current) return false;
    if (!(current.owners instanceof Set)) {
        if (current.owner !== owner) return false;
        delete entity[PERSISTENCE_TRANSFORM_OVERRIDE];
        return true;
    }
    if (!current.owners.delete(owner)) return false;
    if (current.owners.size === 0) delete entity[PERSISTENCE_TRANSFORM_OVERRIDE];
    return true;
}

export function getEntityPersistenceTransform(entity) {
    return entity?.[PERSISTENCE_TRANSFORM_OVERRIDE]?.transform || entity || null;
}

export function reconcileEntityPersistenceTransform(entity) {
    const current = entity?.[PERSISTENCE_TRANSFORM_OVERRIDE];
    if (!current) return false;
    const owners = current.owners instanceof Set
        ? [...current.owners]
        : current.owner ? [current.owner] : [];
    let reconciled = false;
    for (const owner of owners) {
        if (typeof owner?.reconcilePersistenceTransform !== 'function') continue;
        reconciled = owner.reconcilePersistenceTransform() === true || reconciled;
    }
    return reconciled;
}

/**
 * The live ambient spin produced by the Spinner and per-axis Rotate toggles,
 * in radians, or null when the object is not spinning. It is presentation
 * state: it never reaches the serialized rotation, so saves, gizmo edits and
 * Parent / Attachment all keep working against the authored pose. Whichever
 * runtime owns the mesh this frame is responsible for applying it.
 */
export function getEntityPresentationSpin(entity) {
    if (!entity || entity._suspendAmbientMotion === true) return null;
    const spin = entity._ambientSpin;
    if (!spin || (!spin.x && !spin.y && !spin.z)) return null;
    return spin;
}

/**
 * The live vertical hover produced by the Bob toggle, in world units, or 0
 * when the object is not bobbing. Presentation state on the same terms as
 * getEntityPresentationSpin: it never reaches the serialized position, and
 * whichever runtime owns the mesh this frame is responsible for applying it.
 */
export function getEntityPresentationBob(entity) {
    if (!entity || entity._suspendAmbientMotion === true) return 0;
    const offset = Number(entity._ambientBob);
    return Number.isFinite(offset) ? offset : 0;
}

/**
 * How long an attachment runtime's last write keeps it the pose owner. Long
 * enough that an oversubscribed scheduler running it at a reduced rate still
 * holds the claim, short enough that a runtime which actually stopped hands
 * the mesh back within a blink.
 */
const PARENT_ATTACHMENT_CLAIM_MS = 500;

function nowMs() {
    return globalThis.performance?.now?.() ?? Date.now();
}

/**
 * Called by the Parent / Attachment runtime on every frame it writes the mesh.
 * Owning the pose is something a runtime demonstrates by doing the work, not
 * something the authored record asserts on its behalf.
 */
export function claimParentAttachmentPose(entity) {
    if (entity) entity._parentAttachmentClaimedAt = nowMs();
}

export function releaseParentAttachmentPose(entity) {
    if (entity) entity._parentAttachmentClaimedAt = null;
}

export function parentAttachmentOwnsMeshTransform(entity) {
    if (entity?._suspendParentAttachment === true) return false;
    const components = entity?.data?.components;
    if (!Array.isArray(components)) return false;
    const authored = components.some((component) =>
        component?.type === 'parent-attachment'
        && component.enabled !== false
        && component.properties
    );
    if (!authored) return false;
    // An authored component is not a running one. If its runtime never
    // started, was disabled, or the scheduler stopped calling it, nothing
    // else writes this mesh — so the base entity takes the pose back rather
    // than leaving the object frozen with its Spinner still ticking.
    // Strictly a number: a released claim is null, and `Number(null)` is 0,
    // which reads as a fresh claim while the clock is still under half a
    // second old.
    const claimedAt = entity._parentAttachmentClaimedAt;
    return typeof claimedAt === 'number' && Number.isFinite(claimedAt)
        && nowMs() - claimedAt < PARENT_ATTACHMENT_CLAIM_MS;
}

export class Entity {
    constructor(id, type, data = {}, moduleManager) {
        this.id = id;
        this.type = type;
        this.data = data;
        this.grid = moduleManager; // Access to other modules

        // Position/Rotation/Scale
        this.position = new THREE.Vector3(data.position?.x || 0, data.position?.y || 0, data.position?.z || 0);
        this.rotation = new THREE.Euler(data.rotation?.x || 0, data.rotation?.y || 0, data.rotation?.z || 0);
        this.scale = new THREE.Vector3(
            finiteTransformNumber(data.scale?.x, 1),
            finiteTransformNumber(data.scale?.y, 1),
            finiteTransformNumber(data.scale?.z, 1)
        );

        // Three.js object
        this.mesh = null;

        // Optional floating name label (NameTag); subclasses that create one
        // get per-frame placement, hover expansion, the Properties toggle
        // (data.showNameTag) and disposal for free.
        this.nameTag = null;
    }

    async onCreate() {
        // Override in subclasses
    }

    /**
     * Reapply the serializable appearance written by the generic Properties
     * editor after a subclass has built its meshes. This keeps alpha working
     * for built-ins and extension entities without requiring every entity
     * class to reimplement the same material traversal.
     */
    applyStoredAppearance({ opacityMultiplier = 1, forceOpacity = false } = {}) {
        if (!this.mesh?.traverse) return false;
        const rawColor = this.data?.color;
        let serializedColor = null;
        if (typeof rawColor === 'string') {
            serializedColor = splitSerializedColor(rawColor, '#ffffff');
        } else if (rawColor !== null && rawColor !== undefined
            && Number.isFinite(Number(rawColor))) {
            serializedColor = splitSerializedColor(
                `#${(Number(rawColor) >>> 0).toString(16).padStart(6, '0').slice(-6)}`,
                '#ffffff'
            );
        }
        const rawOpacity = this.data?.opacity;
        const storedOpacity = Number(rawOpacity);
        const authoredOpacity = rawOpacity !== null && rawOpacity !== undefined
            && Number.isFinite(storedOpacity)
            ? Math.min(1, Math.max(0, storedOpacity))
            : serializedColor && serializedColor.alphaByte !== 255
                ? serializedColor.alpha
                : null;
        const multiplier = Number.isFinite(Number(opacityMultiplier))
            ? Math.min(1, Math.max(0, Number(opacityMultiplier)))
            : 1;
        const applyOpacity = forceOpacity || authoredOpacity !== null;
        const resolvedOpacity = Math.min(1, Math.max(
            0,
            (authoredOpacity ?? 1) * multiplier
        ));
        const hex = serializedColor ? parseInt(serializedColor.rgb.slice(1), 16) : null;
        let changed = false;
        this.mesh.traverse((object) => {
            if (!object.isMesh || !object.material) return;
            const materials = Array.isArray(object.material)
                ? object.material
                : [object.material];
            for (const material of materials) {
                if (!material) continue;
                if (hex !== null && material.color?.set) {
                    material.color.set(hex);
                    changed = true;
                }
                if (!applyOpacity) continue;
                if (!material.userData || typeof material.userData !== 'object') {
                    material.userData = {};
                }
                if (material.userData._entityAppearanceTransparent === undefined) {
                    material.userData._entityAppearanceTransparent = material.transparent === true;
                }
                const transparent = resolvedOpacity < 1
                    || material.userData._entityAppearanceTransparent === true;
                if (material.transparent !== transparent) material.needsUpdate = true;
                material.transparent = transparent;
                material.opacity = resolvedOpacity;
                changed = true;
            }
        });
        return changed;
    }

    /**
     * Combine the space/layer visibility owned by SpaceManager with the
     * object's authored visibility. Keeping both inputs at the entity root
     * means late-added component visuals inherit the same hidden state.
     */
    applyVisibility(layerVisible = true) {
        if (!this.mesh) return false;
        this.mesh.visible = layerVisible === true && this.data?.visible !== false;
        return true;
    }

    // Scene hover (mouse over the entity or its name tag): reveal the full
    // name on truncated tags. Subclasses can override for extra behavior.
    onHoverStart() {
        this.nameTag?.setHovered(true);
    }

    onHoverEnd() {
        this.nameTag?.setHovered(false);
    }

    /**
     * Advance the ambient spin phase for the Spinner and per-axis Rotate
     * toggles. The phase is visual-only, exactly like bobbing: the serialized
     * rotation stays authored, so a spinning object no longer drifts its saved
     * transform and a parented one can spin inside its attachment frame.
     */
    _advanceAmbientSpin(deltaTime, sharedElapsed = null) {
        const tumble = this.data?.animate === true;
        // This runs for every object on every frame, so the far more common
        // idle case allocates nothing. The axis list used to be rebuilt by
        // filter() before the early return, which at a few thousand objects
        // is hundreds of thousands of throwaway arrays a second.
        let rotating = false;
        for (let index = 0; index < SPIN_AXES.length; index++) {
            if (this.data?.[OBJECT_ROTATION_AXIS_FLAGS[SPIN_AXES[index]]] === true) {
                rotating = true;
                break;
            }
        }
        if (!tumble && !rotating) {
            this._ambientSpin = null;
            return null;
        }
        const spin = this._ambientSpin instanceof THREE.Euler
            ? this._ambientSpin
            : (this._ambientSpin = new THREE.Euler(0, 0, 0));
        const shared = Number.isFinite(sharedElapsed) && sharedElapsed >= 0;
        const elapsed = Math.max(0, finiteTransformNumber(deltaTime, 0));
        const phaseTime = shared ? sharedElapsed : elapsed;
        if (shared) spin.set(0, 0, 0);
        // Preserve the original Spinner behavior: tumble around X and Y at a
        // fixed one radian per second. Existing saved `animate` flags keep
        // exactly the behavior they had before authored rotation speed existed.
        if (tumble) {
            spin.x += phaseTime;
            spin.y += phaseTime;
        }
        // The general Rotate controls are separate authored spins that share one
        // speed. Store it in degrees/second so the Properties value is readable.
        const step = THREE.MathUtils.degToRad(
            normalizeObjectRotationSpeed(this.data.rotationSpeed)
        ) * phaseTime;
        // A full turn is the identity, so wrapping keeps a long session from
        // losing angular precision to an ever-growing phase.
        const turn = Math.PI * 2;
        for (let index = 0; index < SPIN_AXES.length; index++) {
            const axis = SPIN_AXES[index];
            if (this.data?.[OBJECT_ROTATION_AXIS_FLAGS[axis]] === true) spin[axis] += step;
            spin[axis] %= turn;
        }
        return spin;
    }

    /**
     * Advance the bob phase for the Bob toggle. Like the ambient spin this is
     * visual-only, so a parented object can hover inside its attachment frame
     * without drifting its saved position.
     */
    _advanceAmbientBob(deltaTime, sharedElapsed = null) {
        if (this.data?.bob !== true) {
            this._ambientBob = 0;
            return 0;
        }
        const elapsed = Math.max(0, finiteTransformNumber(deltaTime, 0));
        // A full cycle is the identity, so wrapping keeps a long session from
        // losing precision to an ever-growing phase.
        this._bobPhase = Number.isFinite(sharedElapsed) && sharedElapsed >= 0
            ? (sharedElapsed * BOB_SPEED) % (Math.PI * 2)
            : ((this._bobPhase || 0) + elapsed * BOB_SPEED) % (Math.PI * 2);
        this._ambientBob = Math.sin(this._bobPhase) * BOB_AMPLITUDE;
        return this._ambientBob;
    }

    /**
     * Resolve periodic ambient presentation against this entity's layer-owner
     * replicated phase.
     * A freshly authored epoch restarts motion together on every peer. Legacy
     * entities without an epoch use the shared daily phase once an authority
     * anchor arrives. Offline and isolated runtimes retain their historical
     * accumulated-delta behavior.
     */
    _sharedAmbientElapsed() {
        const components = this.grid?.modules?.get?.('core.components')?.api;
        const shared = components?.getSharedPresentationTime?.({
            entityId: this.id
        });
        if (shared?.synchronized !== true
            || !Number.isFinite(Number(shared.time))) return null;
        const epoch = normalizePresentationEpoch(this.data?.[PRESENTATION_EPOCH_FIELD]);
        return sharedPresentationElapsedSeconds(shared.time, epoch);
    }

    onUpdate(deltaTime) {
        // Ambient motion is suspended while a transform gizmo is attached so the
        // gizmo's mesh write-back can't absorb a spin or bob offset into the
        // real transform.
        const suspended = this._suspendAmbientMotion === true;
        const sharedElapsed = suspended ? null : this._sharedAmbientElapsed();
        const spin = suspended ? null : this._advanceAmbientSpin(deltaTime, sharedElapsed);
        const bob = suspended ? 0 : this._advanceAmbientBob(deltaTime, sharedElapsed);

        // Sync the serialized fallback transform unless Parent / Attachment
        // owns the visual pose. Module reloads can change update order, so the
        // base entity must not overwrite an attachment runtime that happened
        // to run earlier in the same frame. During an editor gesture the
        // attachment is suspended and the materialized world pose belongs here.
        if (this.mesh) {
            const attachmentOwnsTransform = parentAttachmentOwnsMeshTransform(this);
            if (!attachmentOwnsTransform) {
                // The attachment runtime may have taken the mesh off automatic
                // matrix composition to render shear. Reclaiming the pose means
                // reclaiming that too.
                this.mesh.matrixAutoUpdate = true;
                this.mesh.position.copy(this.position);
                this.mesh.rotation.copy(this.rotation);
                this.mesh.scale.copy(this.scale);
                // Post-multiplying turns the object around its own axes, so a
                // non-uniformly scaled object spins rigidly instead of shearing.
                if (spin) {
                    this._spinQuaternion ??= new THREE.Quaternion();
                    this.mesh.quaternion.multiply(
                        this._spinQuaternion.setFromEuler(spin));
                }
                // Bobbing is toggleable per object in the Properties panel
                // (data.bob). Visual-only — the entity's real position is
                // untouched. Parent / Attachment applies it in the chain
                // instead whenever it owns the pose.
                if (bob) this.mesh.position.y += bob;
            }

            // Keep the name tag pinned below the object regardless of the
            // rotation/scale applied above.
            this.nameTag?.update(this);
        }
    }

    onDestroy() {
        this.nameTag?.dispose();
        this.nameTag = null;

        if (this.mesh) {
            // Remove from scene if we added it
            const sceneModule = this.grid.modules.get('core.scene');
            if (sceneModule && sceneModule.scene) {
                sceneModule.scene.remove(this.mesh);
            }

            // Cleanup geometry/materials
            if (this.mesh.geometry) this.mesh.geometry.dispose();
            if (this.mesh.material) {
                if (Array.isArray(this.mesh.material)) {
                    this.mesh.material.forEach(m => m.dispose());
                } else {
                    this.mesh.material.dispose();
                }
            }
        }
    }
}
