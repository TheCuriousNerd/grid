// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { attachmentTargetInScope, isActiveAvatar } from '../../presence/AvatarEditing.js';
import * as THREE from 'three';
import { getBoneControlDisplay } from '../../assets/ModelBoneDisplay.js';
import { assertBonePoseEditAllowed, boneModelObjectId, boneControlFrameOptions, drivesModelBone, BONE_POSE_IDENTITY } from '../../assets/ModelBonePose.js';
import { listModelAttachmentTargets, modelAttachmentTargetMatrix } from '../../assets/ModelAttachmentTargets.js';
import {
    claimParentAttachmentPose,
    getEntityPersistenceTransform,
    getEntityPresentationBob,
    getEntityPresentationSpin,
    releaseParentAttachmentPose
} from '../../entities/Entity.js';
import {
    createComponentGizmoController,
    createPathGizmo
} from '../ComponentGizmos.js';

const LINK_GIZMO_COLOR = 0xf472b6;
const MAX_OFFSET = 1000000;
const MAX_SCALE = 10000;
const runtimeFrameStates = new WeakMap();

function finiteNumber(value, fallback, min = -Infinity, max = Infinity) {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? THREE.MathUtils.clamp(numeric, min, max) : fallback;
}

export function getParentAttachmentComponent(object) {
    return (object?.data?.components || []).find((component) =>
        component?.type === 'parent-attachment'
        && (component.version === undefined || component.version === 1)
        && component.enabled !== false
        && component.properties
    ) || null;
}

function objectBaseMatrix(object, { presentation = false } = {}) {
    const position = new THREE.Vector3(
        finiteNumber(object?.position?.x, 0),
        finiteNumber(object?.position?.y, 0),
        finiteNumber(object?.position?.z, 0)
    );
    const rotation = new THREE.Euler(
        finiteNumber(object?.rotation?.x, 0),
        finiteNumber(object?.rotation?.y, 0),
        finiteNumber(object?.rotation?.z, 0),
        object?.rotation?.order || 'XYZ'
    );
    const scale = new THREE.Vector3(
        finiteNumber(object?.scale?.x, 1),
        finiteNumber(object?.scale?.y, 1),
        finiteNumber(object?.scale?.z, 1)
    );
    const quaternion = new THREE.Quaternion().setFromEuler(rotation);
    // Match Entity.onUpdate, which post-multiplies the ambient spin so the
    // object turns around its own axes. Descendants must see the same pose their
    // ancestor is actually rendering with.
    const ambientSpin = presentation ? getEntityPresentationSpin(object) : null;
    if (ambientSpin) {
        quaternion.multiply(new THREE.Quaternion().setFromEuler(ambientSpin));
    }
    const matrix = new THREE.Matrix4().compose(position, quaternion, scale);
    // Entity.onUpdate adds the bob to the already-composed world position, so
    // the chain adds it the same way. Without it a bobbing parent would hover
    // away from the children still pinned to its authored position.
    const ambientBob = presentation ? getEntityPresentationBob(object) : 0;
    if (ambientBob) {
        matrix.premultiply(new THREE.Matrix4().makeTranslation(0, ambientBob, 0));
    }
    return matrix;
}

/**
 * The transform an object is animating away from its own serializable base.
 * Behaviors, the Transform Animator and the scripting API all move an object by
 * writing its live entity transform on top of a persistence base. An attachment
 * replaces that base with its local transform, so only the delta belongs in the
 * chain — otherwise every self-animated object would freeze once parented.
 */
function presentationDeltaMatrix(object) {
    const base = getEntityPersistenceTransform(object);
    if (!base || base === object) return null;
    const baseMatrix = objectBaseMatrix(base);
    if (Math.abs(baseMatrix.determinant()) < 1e-12) return null;
    const delta = baseMatrix.invert().multiply(objectBaseMatrix(object));
    if (!delta.elements.every(Number.isFinite)) return null;
    const identity = new THREE.Matrix4();
    return delta.elements.every((value, index) =>
        Math.abs(value - identity.elements[index]) <= 1e-12) ? null : delta;
}

/**
 * The object's ambient spin as a local-frame matrix. Inserting it between the
 * attachment's rotation and its scale keeps a non-uniformly scaled object
 * turning rigidly instead of shearing as it spins.
 */
function presentationSpinMatrix(object, properties = {}) {
    const spin = getEntityPresentationSpin(object);
    if (!spin) return null;
    const [, , , , , , scaleX, scaleY, scaleZ] = attachmentTrsValues(properties);
    return new THREE.Matrix4()
        .makeScale(1 / scaleX, 1 / scaleY, 1 / scaleZ)
        .multiply(new THREE.Matrix4().makeRotationFromEuler(
            new THREE.Euler(spin.x, spin.y, spin.z)))
        .multiply(new THREE.Matrix4().makeScale(scaleX, scaleY, scaleZ));
}

function attachmentTrsValues(properties = {}) {
    return [
        finiteNumber(properties.localX, 0, -MAX_OFFSET, MAX_OFFSET),
        finiteNumber(properties.localY, 0, -MAX_OFFSET, MAX_OFFSET),
        finiteNumber(properties.localZ, 0, -MAX_OFFSET, MAX_OFFSET),
        finiteNumber(properties.localRotationX, 0, -36000, 36000),
        finiteNumber(properties.localRotationY, 0, -36000, 36000),
        finiteNumber(properties.localRotationZ, 0, -36000, 36000),
        finiteNumber(properties.localScaleX, 1, 0.001, MAX_SCALE),
        finiteNumber(properties.localScaleY, 1, 0.001, MAX_SCALE),
        finiteNumber(properties.localScaleZ, 1, 0.001, MAX_SCALE)
    ];
}

function composedAttachmentLocalMatrix(properties = {}) {
    const [x, y, z, rotationX, rotationY, rotationZ, scaleX, scaleY, scaleZ] =
        attachmentTrsValues(properties);
    return new THREE.Matrix4().compose(
        new THREE.Vector3(x, y, z),
        new THREE.Quaternion().setFromEuler(new THREE.Euler(
            THREE.MathUtils.degToRad(rotationX),
            THREE.MathUtils.degToRad(rotationY),
            THREE.MathUtils.degToRad(rotationZ)
        )),
        new THREE.Vector3(scaleX, scaleY, scaleZ)
    );
}

function exactAttachmentLocalMatrix(properties = {}) {
    const record = properties.localMatrix;
    if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
    const elements = record.elements;
    const trs = record.trs;
    if (!Array.isArray(elements) || elements.length !== 16
        || !elements.every(Number.isFinite)
        || !Array.isArray(trs) || trs.length !== 9
        || !trs.every(Number.isFinite)) return null;
    const authoredTrs = attachmentTrsValues(properties);
    if (authoredTrs.some((value, index) => Math.abs(value - trs[index]) > 1e-9)) return null;
    return new THREE.Matrix4().fromArray(elements);
}

function attachmentLocalMatrix(properties = {}, presentationObject = null) {
    // A rotated non-uniform ancestor can make a world-preserving local
    // transform contain shear. Keep that exact matrix as an internal
    // fallback, while the ordinary TRS fields remain the editable contract.
    // Changing any TRS field invalidates the saved signature and naturally
    // returns the component to the authored TRS path.
    const local = exactAttachmentLocalMatrix(properties)
        || composedAttachmentLocalMatrix(properties);
    if (!presentationObject) return local;
    // Presentation offsets apply inside the attachment frame, innermost last,
    // so an object's own animation and spin read as local motion under its
    // parent instead of being discarded.
    const delta = presentationDeltaMatrix(presentationObject);
    if (delta) local.multiply(delta);
    const spin = presentationSpinMatrix(presentationObject, properties);
    if (spin) local.multiply(spin);
    // Bobbing is a hover along the parent's up axis, so it sits outside the
    // attachment's own rotation and scale — the same place Entity.onUpdate adds
    // it to an unparented object's world position.
    const bob = getEntityPresentationBob(presentationObject);
    if (bob) local.premultiply(new THREE.Matrix4().makeTranslation(0, bob, 0));
    return local;
}

export function attachmentPropertiesForLocalMatrix(
    parentObjectId,
    localMatrix,
    existingProperties = {}
) {
    if (!localMatrix?.isMatrix4) {
        return { properties: null, error: 'Attachment transform is unavailable' };
    }
    const position = new THREE.Vector3();
    const quaternion = new THREE.Quaternion();
    const scale = new THREE.Vector3();
    localMatrix.decompose(position, quaternion, scale);
    if (![position.x, position.y, position.z, scale.x, scale.y, scale.z]
        .every(Number.isFinite)
        || Math.abs(position.x) > MAX_OFFSET
        || Math.abs(position.y) > MAX_OFFSET
        || Math.abs(position.z) > MAX_OFFSET
        || scale.x < 0.001 || scale.y < 0.001 || scale.z < 0.001
        || scale.x > MAX_SCALE || scale.y > MAX_SCALE || scale.z > MAX_SCALE) {
        return { properties: null, error: 'Attachment transform cannot use mirrored or zero scale' };
    }

    const rotation = new THREE.Euler().setFromQuaternion(quaternion, 'XYZ');
    const properties = {
        ...(existingProperties || {}),
        parentObjectId: String(parentObjectId),
        localX: position.x,
        localY: position.y,
        localZ: position.z,
        localRotationX: THREE.MathUtils.radToDeg(rotation.x),
        localRotationY: THREE.MathUtils.radToDeg(rotation.y),
        localRotationZ: THREE.MathUtils.radToDeg(rotation.z),
        localScaleX: scale.x,
        localScaleY: scale.y,
        localScaleZ: scale.z,
        localMatrix: null
    };
    const recomposed = composedAttachmentLocalMatrix(properties);
    const hasUnrepresentableShear = localMatrix.elements.some((value, index) =>
        Math.abs(value - recomposed.elements[index]) > 1e-5);
    if (hasUnrepresentableShear && drivesModelBone(existingProperties)) {
        return { properties: null, error: 'This pose needs shear; use local bone offsets or a uniform rig scale' };
    }
    if (hasUnrepresentableShear) {
        properties.localMatrix = {
            elements: [...localMatrix.elements],
            trs: attachmentTrsValues(properties)
        };
    }
    return { properties, error: null };
}

/**
 * Resolve an attachment tree entirely from serializable entity transforms.
 * No entity transform is written, so removing a component restores the exact
 * authored world fallback that existed before attachment.
 *
 * `options.presentation` adds the live, never-serialized offsets each node is
 * animating with (ambient spin, behavior and Transform Animator motion). The
 * runtime renders with it; authoring paths deliberately resolve the authored
 * pose so a transient frame can never be baked into a saved local transform.
 */
export function resolveAttachmentWorldMatrix(object, entitiesApi, options = {}, visited = new Set()) {
    const baseOptions = { presentation: options.presentation === true };
    if (!object?.id) {
        return { matrix: objectBaseMatrix(object, baseOptions), error: 'Attachment host is missing' };
    }
    const fallback = objectBaseMatrix(object, baseOptions);
    const seen = new Set([...visited].map(String));
    const worldMatrixCache = options.worldMatrixCache instanceof Map
        ? options.worldMatrixCache
        : null;
    const localMatrices = [];
    let cursor = object;
    let worldMatrix = null;

    // Walk upward iteratively so valid attachment trees are limited by the
    // user's data, not JavaScript's call stack. Multiply the collected local
    // matrices back down once a root or live transform override is found.
    while (cursor) {
        if (!cursor?.id) return { matrix: fallback, error: 'Attachment host is missing' };
        const cursorId = String(cursor.id);
        if (seen.has(cursorId)) {
            return { matrix: fallback, error: `Attachment cycle includes '${cursorId}'` };
        }
        seen.add(cursorId);

        const override = options.worldMatrixOverrides instanceof Map
            ? options.worldMatrixOverrides.get(cursorId)
            : null;
        if (override?.isMatrix4) {
            worldMatrix = override.clone();
            worldMatrixCache?.set(cursorId, worldMatrix.clone());
            break;
        }
        const cached = worldMatrixCache?.get(cursorId);
        if (cached?.isMatrix4) {
            worldMatrix = cached.clone();
            break;
        }
        if (cursor._suspendParentAttachment === true) {
            worldMatrix = objectBaseMatrix(cursor, baseOptions);
            worldMatrixCache?.set(cursorId, worldMatrix.clone());
            break;
        }

        const component = getParentAttachmentComponent(cursor);
        if (!component) {
            worldMatrix = objectBaseMatrix(cursor, baseOptions);
            worldMatrixCache?.set(cursorId, worldMatrix.clone());
            break;
        }
        const parentId = String(component.properties?.parentObjectId || '').trim();
        if (!parentId) return { matrix: fallback, error: 'Choose a parent object ID' };
        if (entitiesApi?.get?.(parentId) && !attachmentTargetInScope(entitiesApi.get(parentId), options.activeIds, options)) {
            return { matrix: fallback, error: `Parent '${parentId}' is not in the active layer` };
        }
        const parent = entitiesApi?.get?.(parentId);
        if (!parent) return { matrix: fallback, error: `Parent '${parentId}' is unavailable` };
        let local = attachmentLocalMatrix(
            component.properties, options.presentation === true ? cursor : null);
        const bone = String(component.properties?.parentBone || '').trim();
        if (bone) {
            const modelId = boneModelObjectId(component.properties);
            if (!attachmentTargetInScope(entitiesApi?.get?.(modelId), options.activeIds, options)) return { matrix: fallback, error: 'Rig model is outside this layer' };
            const model = entitiesApi?.get?.(modelId);
            const target = modelAttachmentTargetMatrix(model, bone, new THREE.Matrix4(), boneControlFrameOptions(component.properties));
            if (target.error) return { matrix: fallback, error: target.error, waiting: target.waiting };
            local = target.matrix.multiply(local);
        }
        localMatrices.push({ id: cursorId, matrix: local });
        cursor = bone ? entitiesApi.get(boneModelObjectId(component.properties)) : parent;
    }

    for (let index = localMatrices.length - 1; index >= 0; index--) {
        const local = localMatrices[index];
        worldMatrix.multiply(local.matrix);
        worldMatrixCache?.set(local.id, worldMatrix.clone());
    }
    return { matrix: worldMatrix, error: null };
}

/**
 * Convert a desired world transform into the serializable local TRS used by
 * an active Parent / Attachment component. `worldMatrixOverrides` lets a
 * multi-object edit resolve a parent (or ancestor) at its new pose before any
 * of the component records have been committed.
 */
export function attachmentPropertiesForWorldMatrix(
    object,
    worldMatrix,
    entitiesApi,
    options = {}
) {
    const component = getParentAttachmentComponent(object);
    if (!component) return { properties: null, error: 'Parent Attachment is not active' };
    if (!worldMatrix?.isMatrix4) return { properties: null, error: 'World transform is unavailable' };

    const parentId = String(component.properties?.parentObjectId || '').trim();
    if (!parentId) return { properties: null, error: 'Choose a parent object ID' };
    if (entitiesApi?.get?.(parentId) && !attachmentTargetInScope(entitiesApi.get(parentId), options.activeIds, options)) {
        return { properties: null, error: `Parent '${parentId}' is not in the active layer` };
    }
    const parent = entitiesApi?.get?.(parentId);
    if (!parent) return { properties: null, error: `Parent '${parentId}' is unavailable` };

    const bone = String(component.properties?.parentBone || '').trim();
    const modelId = boneModelObjectId(component.properties);
    if (bone && !attachmentTargetInScope(entitiesApi?.get?.(modelId), options.activeIds, options)) return { properties: null, error: 'Rig model is outside this layer' };
    const frameParent = bone ? entitiesApi?.get?.(modelId) : parent;
    const parentResult = resolveAttachmentWorldMatrix(frameParent, entitiesApi, options);
    if (parentResult.error) return { properties: null, error: parentResult.error };

    const parentMatrix = parentResult.matrix.clone();
    if (bone) {
        const target = modelAttachmentTargetMatrix(frameParent, bone, new THREE.Matrix4(), boneControlFrameOptions(component.properties));
        if (target.error) return { properties: null, error: target.error };
        parentMatrix.multiply(target.matrix);
    }
    const local = parentMatrix.invert().multiply(worldMatrix);
    return attachmentPropertiesForLocalMatrix(parentId, local, component.properties);
}

function applyWorldMatrixToMesh(mesh, worldMatrix) {
    let localMatrix = worldMatrix;
    if (mesh?.parent?.matrixWorld?.isMatrix4) {
        // Refresh the render-parent ancestry without walking its other children.
        // Most object roots share the Scene: updating every sibling here makes
        // each attachment traverse the entire scene, including model bones.
        if (typeof mesh.parent.updateWorldMatrix === 'function') {
            mesh.parent.updateWorldMatrix(true, false);
        } else {
            mesh.parent.updateMatrixWorld?.(true);
        }
        localMatrix = mesh.parent.matrixWorld.clone().invert().multiply(worldMatrix);
    }
    localMatrix.decompose(mesh.position, mesh.quaternion, mesh.scale);
    mesh.updateMatrix?.();
    // A rotated ancestor with non-uniform scale produces a world matrix
    // containing shear, which position/quaternion/scale cannot express.
    // Rendering only the decomposed approximation makes a nested child visibly
    // wobble and breathe as that ancestor turns, so keep the exact matrix and
    // stop Three.js from recomposing it from the lossy TRS.
    const sheared = typeof mesh?.updateMatrix === 'function'
        && Array.isArray(mesh.matrix?.elements)
        && mesh.matrix.elements.some((value, index) =>
            Math.abs(value - localMatrix.elements[index]) > 1e-6);
    if (sheared) mesh.matrix.copy(localMatrix);
    if (typeof mesh?.matrixAutoUpdate === 'boolean') mesh.matrixAutoUpdate = !sheared;
    mesh.updateMatrixWorld?.(true);
}

function restoreObjectMeshTransform(object) {
    if (!object?.mesh) return;
    if (typeof object.mesh.matrixAutoUpdate === 'boolean') object.mesh.matrixAutoUpdate = true;
    object.mesh.position?.copy?.(object.position);
    if (object.mesh.rotation?.copy && object.rotation) object.mesh.rotation.copy(object.rotation);
    object.mesh.scale?.copy?.(object.scale);
    // The authored fallback is still a rendered pose, so ambient motion belongs
    // on it too — the base entity update leaves the mesh alone while an
    // attachment component is enabled, error or not.
    const spin = getEntityPresentationSpin(object);
    if (spin && object.mesh.quaternion?.multiply) {
        object.mesh.quaternion.multiply(new THREE.Quaternion().setFromEuler(spin));
    }
    const bob = getEntityPresentationBob(object);
    if (bob && Number.isFinite(object.mesh.position?.y)) object.mesh.position.y += bob;
    object.mesh.updateMatrix?.();
    object.mesh.updateMatrixWorld?.(true);
}

function getRuntimeFrameState(frame) {
    const frameToken = frame?.frameToken;
    if (!frameToken || typeof frameToken !== 'object') {
        return {
            activeIdsByLayer: new Map(),
            worldMatricesByLayer: new Map(), boneDependencies: new Map()
        };
    }
    let phases = runtimeFrameStates.get(frameToken);
    if (!phases) { phases = new Map(); runtimeFrameStates.set(frameToken, phases); }
    const phase = frame?.phase || 'update';
    if (!phases.has(phase)) phases.set(phase, {
        activeIdsByLayer: new Map(), worldMatricesByLayer: new Map(), boneDependencies: new Map()
    });
    return phases.get(phase);
}

function runtimeLayerKey(context) {
    const layerId = Number(context?.host?.layerId);
    return Number.isSafeInteger(layerId) ? `layer:${layerId}` : 'active';
}

function getRuntimeLayerEntityIds(context, frameState) {
    const layerKey = runtimeLayerKey(context);
    if (frameState.activeIdsByLayer.has(layerKey)) {
        return frameState.activeIdsByLayer.get(layerKey);
    }
    const spaces = context.grid.modules.get('core.spaces')?.api;
    const visibleIds = spaces?.getVisibleEntityIds?.()
        || spaces?.getLoadedEntityIds?.()
        || spaces?.getActiveEntityIds?.();
    const layerId = Number(context.host?.layerId);
    if (!(visibleIds instanceof Set)
        || !Number.isSafeInteger(layerId)
        || typeof spaces?.getEntityLayerId !== 'function') {
        frameState.activeIdsByLayer.set(layerKey, visibleIds);
        return visibleIds;
    }
    const layerIds = new Set([...visibleIds].filter((entityId) =>
        Number(spaces.getEntityLayerId(entityId)) === layerId));
    frameState.activeIdsByLayer.set(layerKey, layerIds);
    return layerIds;
}

function getRuntimeWorldMatrixCache(context, frameState) {
    const layerKey = runtimeLayerKey(context);
    if (!frameState.worldMatricesByLayer.has(layerKey)) {
        frameState.worldMatricesByLayer.set(layerKey, new Map());
    }
    return frameState.worldMatricesByLayer.get(layerKey);
}

function followsModelBone(object, entities, cache) {
    const path = [], seen = new Set();
    let cursor = object, result = false;
    while (cursor?.id && !seen.has(cursor.id)) {
        if (cache?.has(cursor.id)) { result = cache.get(cursor.id); break; }
        seen.add(cursor.id); path.push(cursor.id);
        const component = getParentAttachmentComponent(cursor);
        if (!component) break;
        if (String(component.properties.parentBone || '').trim()) { result = true; break; }
        cursor = entities?.get?.(String(component.properties.parentObjectId || ''));
    }
    for (const id of path) cache?.set(id, result);
    return result;
}

export class ParentAttachmentComponentRuntime {
    constructor(context) {
        this.context = context;
        this.object = context.object;
        this.updatePriority = 50;
        this.needsUpdate = true;
        this._poseLive = context.isStaging !== true;
        this._poseGeneration = null;
        this._poseDispose = null;
        this.scheduleTasks = [
            { id: 'update', phase: 'late-transform', method: 'updateFrame', continuous: true, legacyDelta: true },
            { id: 'bone-pose', phase: 'pre-render', method: 'updateBoneFrame', continuous: true, legacyDelta: true }
        ];
        this.destroyed = false;
        this._linkFrom = new THREE.Vector3();
        this._linkTo = new THREE.Vector3();
        this.gizmos = createComponentGizmoController(context, {
            // Both ends are world positions from different branches of the
            // hierarchy, so the link hangs off the shared scene root.
            host: () => context.grid.modules.get('core.scene')?.scene || null,
            build: ({ componentId }) => this._resolveLinkEnds()
                ? createPathGizmo({
                    points: [this._linkFrom.clone(), this._linkTo.clone()],
                    markerSize: 0,
                    color: LINK_GIZMO_COLOR,
                    componentId
                })
                : null
        });
    }

    /** Returns false when either end is missing, so no link is drawn. */
    _resolveLinkEnds() {
        const parentId = String(
            this.context.getComponent()?.properties?.parentObjectId || ''
        ).trim();
        const parent = parentId
            ? this.context.grid.modules.get('core.entities')?.api?.get?.(parentId) : null;
        const parentMesh = parent?.mesh;
        if (!parentMesh || !this.object?.mesh) return false;
        this.object.mesh.getWorldPosition(this._linkFrom);
        const properties = this.context.getComponent()?.properties || {};
        const bone = properties.parentBone;
        if (bone && !properties.boneModelObjectId) {
            const target = modelAttachmentTargetMatrix(parent, bone);
            if (target.error) return false;
            this._linkTo.setFromMatrixPosition(parentMesh.matrixWorld.clone().multiply(target.matrix));
        } else parentMesh.getWorldPosition(this._linkTo);
        return true;
    }

    _syncLink() {
        const gizmo = this.gizmos.current;
        if (gizmo) gizmo.visible = getBoneControlDisplay(this.context.grid, this.object) !== false
            || this.context.isEditorFocused?.() === true;
        const positions = gizmo?.geometry?.attributes?.position;
        if (!positions || !this._resolveLinkEnds()) return;
        // Rewriting the two endpoints in place keeps a per-frame helper from
        // allocating a geometry and a material on every single frame.
        positions.setXYZ(0, this._linkFrom.x, this._linkFrom.y, this._linkFrom.z);
        positions.setXYZ(1, this._linkTo.x, this._linkTo.y, this._linkTo.z);
        positions.needsUpdate = true;
    }

    setEditorFocused() {
        this.gizmos.refresh();
    }

    start() {
        if (!this.object?.mesh) throw new Error('Parent Attachment requires an object visual root');
        this.updateFrame();
        this.gizmos.refresh();
    }

    update() {
        this.updateFrame();
        this.gizmos.refresh();
    }

    promote() { this._poseLive = true; this._syncPoseControl(); }

    _syncPoseControl() {
        const api = this.context.grid.modules.get('core.assets')?.api;
        const generation = this._poseLive && drivesModelBone(this.context.getComponent?.()?.properties || getParentAttachmentComponent(this.object)?.properties)
            ? api?.getBonePoseGeneration?.() : null;
        if (generation === this._poseGeneration) return;
        this._poseDispose?.(); this._poseDispose = null; this._poseGeneration = generation;
        if (generation) this._poseDispose = api.registerBonePoseControl(this, this.context);
    }

    async resetBonePose(_args, source) {
        if (!this.context.isTrustedEditorInvocation?.(source, 'reset-bone-pose')) throw new Error('Reset a bone pose from its component editor');
        return this.context.grid.modules.get('core.components')?.api?.setComponentProperties?.(
            this.context.target, this.context.getComponent().id, { ...BONE_POSE_IDENTITY });
    }

    getEditorState() {
        const id = boneModelObjectId(this.context.getComponent()?.properties);
        const spaces = this.context.grid.modules.get('core.spaces')?.api;
        const parent = this.context.grid.modules.get('core.entities')?.api?.get?.(id);
        if (!spaces?.getActiveEntityIds?.()?.has(id) && !isActiveAvatar(parent)) return { bones: [] };
        return { bones: listModelAttachmentTargets(parent) };
    }

    updateBoneFrame(deltaTime, frame = null) {
        const entities = this.context.grid.modules.get('core.entities')?.api;
        const state = getRuntimeFrameState(frame);
        if (followsModelBone(this.object, entities, state.boneDependencies)) this.updateFrame(deltaTime, frame);
    }

    updateFrame(_deltaTime, frame = null) {
        if (this.destroyed || !this.object?.mesh) return;
        this._syncPoseControl();
        // WorldInteractions materializes an attached object's visible world
        // pose into its entity transform while a user gesture is active. The
        // normal Entity update then provides the preview; do not overwrite it
        // with the last committed local transform before the gesture ends.
        if (this.object._suspendParentAttachment === true) return;
        // Both branches below write the mesh, so from here this frame's pose
        // is ours and the base entity update must not also write it.
        claimParentAttachmentPose(this.object);
        const entitiesApi = this.context.grid.modules.get('core.entities')?.api;
        const frameState = getRuntimeFrameState(frame);
        const activeIds = getRuntimeLayerEntityIds(this.context, frameState);
        const worldMatrixCache = getRuntimeWorldMatrixCache(this.context, frameState);
        const result = resolveAttachmentWorldMatrix(
            this.object,
            entitiesApi,
            { activeIds, presentation: true, worldMatrixCache, allowAvatars: !Number.isSafeInteger(Number(this.context.host?.layerId)) || Number(this.context.host.layerId) === this.context.grid.modules.get('core.spaces')?.api?.getActiveLayer?.() }
        );
        if (result.error) {
            restoreObjectMeshTransform(this.object);
            this.context.setStatus(result.waiting ? 'loading' : 'error', result.error);
            return;
        }
        applyWorldMatrixToMesh(this.object.mesh, result.matrix);
        this.object.nameTag?.update?.(this.object);
        this._syncLink();
        this.context.setStatus(this._bonePoseStatus ? 'error' : 'ready', this._bonePoseStatus || '');
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        this._poseDispose?.(); this._poseDispose = null;
        this.gizmos.destroy();
        // Hand the pose back immediately rather than making the entity wait
        // out the claim window.
        releaseParentAttachmentPose(this.object);
        restoreObjectMeshTransform(this.object);
    }
}

export function createParentAttachmentComponentDefinition() {
    return {
        type: 'parent-attachment',
        version: 1,
        displayName: 'Parent / Attachment',
        description: 'Attaches this object to another object or to a model’s bone.',
        keywords: ['follow', 'attach', 'stick', 'child', 'parent'],
        essentials: ['parentObjectId', 'parentBone', 'localX', 'localY', 'localZ', 'localRotationX',
            'localRotationY', 'localRotationZ'],
        category: 'Structure',
        targets: ['object'],
        runtimeScope: 'visible',
        allowMultiple: false,
        defaultProperties: {
            parentObjectId: '',
            parentBone: '',
            boneModelObjectId: '', boneMode: 'follow', poseWeight: 1,
            ikTargetSpace: 'bone',
            rigStartingPose: null,
            ikPoleObjectId: '', ikPoleX: 0, ikPoleY: 0, ikPoleZ: 1,
            localX: 0,
            localY: 0,
            localZ: 0,
            localRotationX: 0,
            localRotationY: 0,
            localRotationZ: 0,
            localScaleX: 1,
            localScaleY: 1,
            localScaleZ: 1,
            showGizmo: false
        },
        propertySchema: {
            parentObjectId: {
                // Stays a string so the serialized shape and component version
                // are unchanged; the hint only swaps the control for a picker.
                type: 'string',
                editor: 'objectRef',
                label: 'Parent object',
                description: 'Choose an object in this layer or a user currently in this space.'
            },
            boneModelObjectId: { type: 'string', editor: 'objectRef', label: 'Rig model',
                description: 'Optional model source for a nested control hierarchy. Blank uses Parent object.' },
            boneMode: { type: 'enum', label: 'Bone behavior', options: [
                { value: 'follow', label: 'Follow bone (attachment)' },
                { value: 'pose', label: 'Pose joint (FK)' },
                { value: 'ik', label: 'IK target (two joints)' }
            ], description: 'Pose controls edit the skeleton with the same move/rotate/scale tools. IK moves a hand or foot by rotating its two parent joints.' },
            poseWeight: { type: 'number', editor: 'range-number', label: 'Pose blend', min: 0, max: 1, step: 0.01,
                description: 'Blends the control over the current animation pose.' },
            ikTargetSpace: { type: 'enum', label: 'IK target space', options: [
                { value: 'bone', label: 'Bone offset (follows pose)' },
                { value: 'model', label: 'Model space (planted)' }
            ], description: 'Model space measures Local position/rotation from the placed model, keeping feet or hands fixed while joints move. Moving the model still carries the targets. Bone offset uses the current joint frame.' },
            ikPoleObjectId: { type: 'string', editor: 'objectRef', label: 'IK pole object',
                description: 'Optional empty that chooses elbow/knee bend direction. Otherwise uses the rig-space direction below.' },
            ikPoleX: { type: 'number', label: 'IK bend direction X', min: -1000, max: 1000, step: 0.1 },
            ikPoleY: { type: 'number', label: 'IK bend direction Y', min: -1000, max: 1000, step: 0.1 },
            ikPoleZ: { type: 'number', label: 'IK bend direction Z', min: -1000, max: 1000, step: 0.1 },
            parentBone: {
                type: 'string', editor: 'runtime-enum', runtimeOptions: 'bones', label: 'Parent bone', default: '',
                description: 'Optional VRM humanoid or model bone. Empty follows the parent object origin.'
            },
            showGizmo: {
                type: 'boolean', label: 'Show link to parent',
                description: 'Draws a line to the object this one follows. Shown automatically while this card is open.'
            },
            localX: { type: 'number', label: 'Local position X', min: -MAX_OFFSET, max: MAX_OFFSET, step: 0.1 },
            localY: { type: 'number', label: 'Local position Y', min: -MAX_OFFSET, max: MAX_OFFSET, step: 0.1 },
            localZ: { type: 'number', label: 'Local position Z', min: -MAX_OFFSET, max: MAX_OFFSET, step: 0.1 },
            localRotationX: { type: 'number', label: 'Local rotation X degrees', min: -36000, max: 36000, step: 1 },
            localRotationY: { type: 'number', label: 'Local rotation Y degrees', min: -36000, max: 36000, step: 1 },
            localRotationZ: { type: 'number', label: 'Local rotation Z degrees', min: -36000, max: 36000, step: 1 },
            localScaleX: { type: 'number', label: 'Local scale X', min: 0.001, max: MAX_SCALE, step: 0.1 },
            localScaleY: { type: 'number', label: 'Local scale Y', min: 0.001, max: MAX_SCALE, step: 0.1 },
            localScaleZ: { type: 'number', label: 'Local scale Z', min: 0.001, max: MAX_SCALE, step: 0.1 },
            rigStartingPose: { type: 'object', editor: 'hidden',
                description: 'Saved starting pose for this model rig, addressed by bone keys rather than object IDs.' },
            localMatrix: {
                type: 'object',
                editor: 'hidden',
                description: 'Exact local transform used when nested rotation and non-uniform scale require shear.'
            }
        },
        prepareTransaction: assertBonePoseEditAllowed,
        prepareTransactionSync: assertBonePoseEditAllowed,
        runtimeControls: [{ type: 'button', action: 'reset-bone-pose', label: 'Reset bone offset', requiresWrite: true }],
        actions: { 'reset-bone-pose': { displayName: 'Reset bone offset', execute: (runtime, args, _context, source) => runtime.resetBonePose(args, source) } },
        createRuntime: (context) => new ParentAttachmentComponentRuntime(context)
    };
}
