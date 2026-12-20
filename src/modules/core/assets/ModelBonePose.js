// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { isActiveAvatar, isOwnAvatar } from '../presence/AvatarEditing.js';
import * as THREE from 'three';
import {
    BONE_POSE_BASE, BONE_IK_FRAME, BONE_POSE_DEFERRED, getModelAttachmentTarget,
    modelAttachmentSourceToken, modelAttachmentTargetMatrix
} from './ModelAttachmentTargets.js';
import { updateModelAssetRuntime } from './ModelAssetLoader.js';

export const MAX_BONE_POSE_CONTROLS = 2048;
export const BONE_POSE_IDENTITY = Object.freeze({
    localX: 0, localY: 0, localZ: 0,
    localRotationX: 0, localRotationY: 0, localRotationZ: 0,
    localScaleX: 1, localScaleY: 1, localScaleZ: 1, localMatrix: null
});
export const drivesModelBone = properties => ['pose', 'ik'].includes(properties?.boneMode)
    && !!String(properties?.parentBone || '').trim();
export const boneModelObjectId = properties => String(
    properties?.boneModelObjectId || properties?.parentObjectId || '').trim();
export const boneControlFrameOptions = properties => ({
    base: drivesModelBone(properties), ikTarget: properties?.boneMode === 'ik',
    modelSpace: properties?.boneMode === 'ik' && properties?.ikTargetSpace === 'model'
});
const finite = (value, fallback = 0) => Number.isFinite(Number(value)) ? Number(value) : fallback;
const vector = value => new THREE.Vector3(finite(value?.x), finite(value?.y), finite(value?.z));
const clamp = (value, low, high) => Math.min(high, Math.max(low, value));

export function bonePoseOffset(properties) {
    return new THREE.Matrix4().compose(
        new THREE.Vector3(...['X', 'Y', 'Z'].map(axis => clamp(finite(properties[`local${axis}`]), -1e6, 1e6))),
        new THREE.Quaternion().setFromEuler(new THREE.Euler(...['X', 'Y', 'Z'].map(axis =>
            THREE.MathUtils.degToRad(clamp(finite(properties[`localRotation${axis}`]), -36000, 36000))))),
        new THREE.Vector3(...['X', 'Y', 'Z'].map(axis => clamp(finite(properties[`localScale${axis}`], 1), 0.001, 10000)))
    );
}

export function assertBonePoseEditAllowed({ grid, component }) {
    if (component?.enabled === false || !drivesModelBone(component?.properties)) return;
    const properties = component.properties;
    const source = grid.modules.get('core.entities')?.api?.get?.(boneModelObjectId(properties));
    const spaces = grid.modules.get('core.spaces')?.api;
    const permission = grid.modules.get('core.permissions')?.api;
    if (source?.type === 'core:avatar' && !isOwnAvatar(grid, source)) throw new Error('Only the avatar owner can edit its pose');
    if (!source || (!spaces?.getActiveEntityIds?.()?.has(source.id) && !isActiveAvatar(source))
        || (permission?.can && !permission.can('entity:modify', {
            layerId: spaces.getActiveLayer?.(), targetOwnerId: source.data?.owner,
            targetAccess: source.data?.mutationAccess
        }))) throw new Error('You need permission to edit the rig model to change its pose');
}

function snapshot(node) {
    node.updateMatrix();
    return { position: node.position.clone(), quaternion: node.quaternion.clone(),
        scale: node.scale.clone(), matrix: node.matrix.clone() };
}
function restore(node, base) {
    node.position.copy(base.position); node.quaternion.copy(base.quaternion); node.scale.copy(base.scale);
    node.updateMatrix(); node.matrixWorldNeedsUpdate = true;
}
function propertiesForPreview(object, source, key, properties) {
    if (object._suspendParentAttachment !== true) return properties;
    const frame = modelAttachmentTargetMatrix(source, key, new THREE.Matrix4(), boneControlFrameOptions(properties));
    if (frame.error) return properties;
    const world = new THREE.Matrix4().compose(vector(object.position),
        new THREE.Quaternion().setFromEuler(new THREE.Euler(
            finite(object.rotation?.x), finite(object.rotation?.y), finite(object.rotation?.z))),
        new THREE.Vector3(finite(object.scale?.x, 1), finite(object.scale?.y, 1), finite(object.scale?.z, 1)));
    source.mesh.updateWorldMatrix(true, false);
    const delta = source.mesh.matrixWorld.clone().multiply(frame.matrix).invert().multiply(world);
    const p = new THREE.Vector3(), q = new THREE.Quaternion(), s = new THREE.Vector3(); delta.decompose(p, q, s);
    const e = new THREE.Euler().setFromQuaternion(q);
    return { ...properties, localX: p.x, localY: p.y, localZ: p.z,
        localRotationX: THREE.MathUtils.radToDeg(e.x), localRotationY: THREE.MathUtils.radToDeg(e.y),
        localRotationZ: THREE.MathUtils.radToDeg(e.z), localScaleX: s.x, localScaleY: s.y, localScaleZ: s.z };
}

// Solve in the chain root's parent frame. This cancels model fit/orientation
// and nonuniform scene scaling before measuring the two limb segments.
export function solveTwoBoneIK(root, middle, end, targetWorld, poleWorld, weight = 1) {
    if (!root?.parent || !middle || !end) throw new Error('IK needs two parent joints');
    root.parent.updateWorldMatrix(true, false);
    const frame = root.parent.matrixWorld.clone();
    if (Math.abs(frame.determinant()) < 1e-12) throw new Error('IK cannot solve a zero-scale rig');
    const inverse = frame.clone().invert();
    const position = node => { node.updateWorldMatrix(true, false); return node.getWorldPosition(new THREE.Vector3()).applyMatrix4(inverse); };
    const a = position(root), b = position(middle), c = position(end), target = targetWorld.clone().applyMatrix4(inverse);
    const firstLength = a.distanceTo(b), secondLength = b.distanceTo(c);
    if (firstLength < 1e-7 || secondLength < 1e-7) throw new Error('IK needs two nonzero limb segments');
    const direction = target.clone().sub(a), distance = direction.length();
    if (distance < 1e-8) direction.copy(c).sub(a);
    if (direction.lengthSq() < 1e-12) direction.set(1, 0, 0);
    direction.normalize();
    const reach = clamp(distance, Math.abs(firstLength - secondLength) + 1e-6, firstLength + secondLength - 1e-6);
    const bend = poleWorld.clone().applyMatrix4(inverse).sub(a);
    bend.addScaledVector(direction, -bend.dot(direction));
    if (bend.lengthSq() < 1e-10) {
        bend.copy(b).sub(a).addScaledVector(direction, -b.clone().sub(a).dot(direction));
        if (bend.lengthSq() < 1e-10) {
            bend.copy(Math.abs(direction.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(0, 0, 1));
            bend.addScaledVector(direction, -bend.dot(direction));
        }
    }
    bend.normalize();
    const along = (firstLength ** 2 - secondLength ** 2 + reach ** 2) / (2 * reach);
    const height = Math.sqrt(Math.max(0, firstLength ** 2 - along ** 2));
    const desiredB = a.clone().addScaledVector(direction, along).addScaledVector(bend, height);
    const desiredC = a.clone().addScaledVector(direction, reach);
    const beforeRoot = root.quaternion.clone(), beforeMiddle = middle.quaternion.clone();
    const rootDelta = new THREE.Quaternion().setFromUnitVectors(b.clone().sub(a).normalize(), desiredB.clone().sub(a).normalize());
    root.quaternion.premultiply(rootDelta); root.updateMatrix();
    const updatedB = position(middle), updatedC = position(end);
    middle.parent.updateWorldMatrix(true, false);
    const parentRotation = new THREE.Quaternion().setFromRotationMatrix(
        new THREE.Matrix4().extractRotation(inverse.clone().multiply(middle.parent.matrixWorld)));
    const middleDelta = new THREE.Quaternion().setFromUnitVectors(updatedC.sub(updatedB).normalize(), desiredC.sub(updatedB).normalize());
    middle.quaternion.copy(parentRotation.clone().invert().multiply(middleDelta).multiply(parentRotation).multiply(beforeMiddle));
    const fullRoot = root.quaternion.clone(), fullMiddle = middle.quaternion.clone();
    root.quaternion.copy(beforeRoot).slerp(fullRoot, weight);
    middle.quaternion.copy(beforeMiddle).slerp(fullMiddle, weight);
    root.updateMatrix(); middle.updateMatrix();
    end.updateWorldMatrix(true, false);
    return { reachable: distance <= firstLength + secondLength && distance >= Math.abs(firstLength - secondLength),
        error: end.getWorldPosition(new THREE.Vector3()).distanceTo(targetWorld) };
}

export class ModelBonePoseManager {
    constructor(grid) {
        this.grid = grid; this.generation = Symbol('bone-pose-generation');
        this.controls = new Map(); this.applied = new Map(); this.ikFrames = new Set(); this.destroyed = false; this.enabled = true; this.managed = new Map();
    }
    register(owner, context) {
        if (this.destroyed) return () => false;
        if (this.controls.has(owner)) return this.controls.get(owner).dispose;
        if (this.controls.size >= MAX_BONE_POSE_CONTROLS) throw new Error('Bone control limit reached');
        const record = { context, owner, dispose: () => {
            if (this.controls.get(owner) !== record) return false;
            this.controls.delete(owner); this.beginFrame(); owner._bonePoseStatus = null; return true;
        } };
        this.controls.set(owner, record); return record.dispose;
    }
    beginFrame() {
        for (const [node, base] of this.applied) { restore(node, base); delete node[BONE_POSE_BASE]; }
        for (const node of this.ikFrames) delete node[BONE_IK_FRAME];
        this.applied.clear(); this.ikFrames.clear();
        for (const [model] of this.managed) if (model[BONE_POSE_DEFERRED] === this.generation) delete model[BONE_POSE_DEFERRED];
        this.managed.clear();
        if (this.destroyed || !this.enabled || !this.controls.size
            || this.grid.modules.getState?.('core.components') === 'disabled') return;
        const spaces = this.grid.modules.get('core.spaces')?.api;
        const visible = spaces?.getVisibleEntityIds?.() || spaces?.getLoadedEntityIds?.() || spaces?.getActiveEntityIds?.();
        for (const { context } of this.controls.values()) {
            const component = context.getComponent();
            if (context.signal?.aborted || component?.enabled === false || !drivesModelBone(component?.properties)) continue;
            const source = this.grid.modules.get('core.entities')?.api?.get?.(boneModelObjectId(component.properties));
            if (!visible?.has(context.object.id) || (!visible.has(source?.id) && !isActiveAvatar(source))) continue;
            const model = modelAttachmentSourceToken(source)?.model;
            if (model) { model[BONE_POSE_DEFERRED] = this.generation; this.managed.set(model, source); }
        }
    }
    remember(node) {
        if (!this.applied.has(node)) {
            const base = snapshot(node); this.applied.set(node, base); node[BONE_POSE_BASE] = base;
        }
        return this.applied.get(node);
    }
    applyFrame(frame = null) {
        if (this.destroyed || !this.enabled || !this.controls.size) return;
        const entities = this.grid.modules.get('core.entities')?.api;
        const spaces = this.grid.modules.get('core.spaces')?.api;
        const visible = spaces?.getVisibleEntityIds?.() || spaces?.getLoadedEntityIds?.() || spaces?.getActiveEntityIds?.();
        const records = [], seen = new Set(), touched = new Set();
        for (const record of this.controls.values()) {
            const { object } = record.context;
            record.owner._bonePoseStatus = null;
            const component = record.context.getComponent();
            if (record.context.signal?.aborted || component?.enabled === false || !drivesModelBone(component?.properties)) continue;
            const properties = component.properties, source = entities?.get?.(boneModelObjectId(properties));
            const target = getModelAttachmentTarget(source, properties.parentBone);
            try {
                if (!visible?.has(object.id) || (!visible.has(source?.id) && !isActiveAvatar(source))
                    || (spaces?.getEntityLayerId && spaces.getEntityLayerId(object.id) !== (isActiveAvatar(source) ? spaces.getActiveLayer?.() : spaces.getEntityLayerId(source.id)))) continue;
                if (!target) throw new Error('Waiting for the rig bone');
                const author = object.data?.owner, sourceOwner = source.data?.owner;
                if (isActiveAvatar(source) && author !== source.data.publicKey) throw new Error('Only the avatar owner can drive its bones');
                if (author && sourceOwner && author !== sourceOwner) {
                    const allowed = this.grid.modules.get('core.permissions')?.api?.canUser?.(author, 'entity:modify', {
                        layerId: spaces.getEntityLayerId?.(source.id) ?? record.context.host?.layerId,
                        targetOwnerId: sourceOwner, targetAccess: source.data?.mutationAccess
                    });
                    if (allowed !== true) throw new Error('The control owner cannot edit this rig');
                }
                records.push({ ...record, source, target, properties });
            } catch (error) { record.owner._bonePoseStatus = error.message; }
        }
        records.sort((a, b) => a.target.depth - b.target.depth || (String(a.context.object.id) < String(b.context.object.id) ? -1 : String(a.context.object.id) > String(b.context.object.id) ? 1 : 0));
        const unique = records.filter(record => {
            if (seen.has(record.target.node)) { record.owner._bonePoseStatus = 'Another control already drives this bone'; return false; }
            seen.add(record.target.node); return true;
        });
        for (const record of unique.filter(record => record.properties.boneMode === 'pose')) {
            try {
                const { target, source, context } = record, node = target.node, base = this.remember(node);
                const properties = propertiesForPreview(context.object, source, target.value, record.properties);
                const weight = clamp(finite(properties.poseWeight, 1), 0, 1);
                const offset = bonePoseOffset(properties), p = new THREE.Vector3(), q = new THREE.Quaternion(), s = new THREE.Vector3(); offset.decompose(p, q, s);
                node.position.copy(base.position).add(p.multiply(base.scale).applyQuaternion(base.quaternion).multiplyScalar(weight));
                node.quaternion.copy(base.quaternion).slerp(base.quaternion.clone().multiply(q), weight);
                node.scale.copy(base.scale).multiply(new THREE.Vector3(1, 1, 1).lerp(s, weight));
                node.updateMatrix(); touched.add(source);
            } catch (error) { record.owner._bonePoseStatus = error.message; }
        }
        const usedIK = new Set();
        for (const record of unique.filter(record => record.properties.boneMode === 'ik')) {
            try {
                const { source, target, context } = record, end = target.node;
                const sourceRecord = modelAttachmentSourceToken(source);
                const middleTarget = sourceRecord?.targets.get(target.parentValue);
                const rootTarget = sourceRecord?.targets.get(middleTarget?.parentValue);
                if (!middleTarget || !rootTarget) throw new Error('IK needs two parent joints; use FK on this bone');
                const root = rootTarget.node, middle = middleTarget.node;
                if (usedIK.has(root) || usedIK.has(middle)) throw new Error('This IK chain overlaps another target');
                for (const node of [root, middle, end]) this.remember(node);
                const resolvedFrame = modelAttachmentTargetMatrix(source, target.value);
                if (resolvedFrame.error) throw new Error(resolvedFrame.error);
                const baseFrame = resolvedFrame.matrix;
                end[BONE_IK_FRAME] = baseFrame.clone(); this.ikFrames.add(end);
                const properties = propertiesForPreview(context.object, source, target.value, record.properties);
                const weight = clamp(finite(properties.poseWeight, 1), 0, 1);
                if (weight === 0) continue;
                // A planted target is authored from the model origin, so upstream
                // FK (especially moving the hips) changes the limb, not its goal.
                const targetFrame = source.mesh.matrixWorld.clone();
                if (properties.ikTargetSpace !== 'model') targetFrame.multiply(baseFrame);
                targetFrame.multiply(bonePoseOffset(properties));
                const targetPosition = new THREE.Vector3().setFromMatrixPosition(targetFrame);
                const rootWorld = root.getWorldPosition(new THREE.Vector3());
                const poleObject = entities?.get?.(properties.ikPoleObjectId);
                let pole;
                if (poleObject && visible.has(poleObject.id)
                    && (!spaces.getEntityLayerId || spaces.getEntityLayerId(poleObject.id) === (isActiveAvatar(source) ? spaces.getActiveLayer?.() : spaces.getEntityLayerId(source.id)))) {
                    poleObject.mesh.updateWorldMatrix(true, false); pole = poleObject.mesh.getWorldPosition(new THREE.Vector3());
                } else {
                    const direction = new THREE.Vector3(finite(properties.ikPoleX), finite(properties.ikPoleY), finite(properties.ikPoleZ, 1));
                    direction.transformDirection(source.mesh.matrixWorld); pole = rootWorld.clone().add(direction);
                }
                const result = solveTwoBoneIK(root, middle, end, targetPosition, pole, weight);
                const desired = new THREE.Quaternion(), p = new THREE.Vector3(), s = new THREE.Vector3();
                end.parent.updateWorldMatrix(true, false);
                end.parent.matrixWorld.clone().invert().multiply(targetFrame).decompose(p, desired, s);
                end.quaternion.slerp(desired, weight); end.updateMatrix();
                if (!result.reachable) record.owner._bonePoseStatus = 'IK target is outside limb reach; the limb is clamped';
                usedIK.add(root); usedIK.add(middle); touched.add(source);
            } catch (error) { record.owner._bonePoseStatus = error.message; }
        }
        // A controlled VRM defers its ordinary update until the final pose is
        // applied. Advance constraints and springs once, using scheduler time.
        const delta = frame?.paused ? 0 : Math.max(0, finite(frame?.realDelta) * finite(frame?.timeScale, 1));
        for (const [model, source] of this.managed) {
            if (modelAttachmentSourceToken(source)?.model === model) updateModelAssetRuntime(model, delta);
        }
        for (const source of touched) {
            const model = modelAttachmentSourceToken(source)?.model;
            if (!this.managed.has(model)) updateModelAssetRuntime(model, 0);
        }
    }
    destroy() { this.enabled = false; this.beginFrame(); this.controls.clear(); this.destroyed = true; }
}
