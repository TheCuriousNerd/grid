import { isActiveAvatar, isOwnAvatar } from '../presence/AvatarEditing.js';
import * as THREE from 'three';
import { createStableId } from '../components/ComponentRegistry.js';
import { getParentAttachmentComponent, resolveAttachmentWorldMatrix } from '../components/builtins/ParentAttachmentComponent.js';
import { listModelAttachmentTargets, modelAttachmentTargetMatrix, modelAttachmentSourceToken } from './ModelAttachmentTargets.js';

const CREATING = Symbol.for('grid.entity.creatingBoneAnchors');

// Bones remain in their imported rig. These are ordinary saved objects whose
// attachment offsets can be edited without writing into the animation pose.
export async function createModelBoneAnchors(grid, objectId, options = {}) {
    const entities = grid.modules.get('core.entities')?.api;
    const object = entities?.get?.(objectId);
    if (!object?.mesh) throw new Error('Choose a loaded model object');
    if (object[CREATING]) throw new Error('Bone anchors are already being created');
    const source = modelAttachmentSourceToken(object);
    const spaces = grid.modules.get('core.spaces')?.api;
    const layer = spaces?.getActiveLayer?.();
    const activeIds = spaces?.getActiveEntityIds?.();
    const canEdit = () => {
        const currentSpaces = grid.modules.get('core.spaces')?.api;
        const permissions = grid.modules.get('core.permissions')?.api;
        const context = { layerId: layer, targetOwnerId: object.data?.owner, targetAccess: object.data?.mutationAccess };
        return !options.signal?.aborted && options.isCurrent?.() !== false
            && modelAttachmentSourceToken(object) === source
            && grid.modules.get('core.entities')?.api?.get?.(objectId) === object
            && currentSpaces?.getActiveLayer?.() === layer
            && (currentSpaces?.getActiveEntityIds?.()?.has(objectId) === true || isActiveAvatar(object))
            && (!isActiveAvatar(object) || !options.pose || isOwnAvatar(grid, object))
            && (!permissions?.can || (permissions.can('entity:modify', context)
                && permissions.can('entity:spawn', { layerId: layer })));
    };
    if (!(activeIds instanceof Set) || !canEdit()) {
        throw new Error('You need permission to edit this model and add objects in its active layer');
    }
    const pose = options.pose === true;
    const targets = listModelAttachmentTargets(object).sort((a, b) => a.depth - b.depth);
    if (!targets.length) throw new Error('This model has no loaded bones');
    const existing = new Set(), controlIds = new Map();
    for (const entity of entities.getAll?.() || []) {
        if (!activeIds.has(entity.id) || entity.type !== 'core:group') continue;
        const attachment = getParentAttachmentComponent(entity);
        const properties = attachment?.properties || {};
        if ((properties.boneModelObjectId || properties.parentObjectId) !== objectId) continue;
        if (pose !== ['pose', 'ik'].includes(properties.boneMode)) continue;
        existing.add(properties.parentBone); controlIds.set(properties.parentBone, entity.id);
    }
    const parent = resolveAttachmentWorldMatrix(object, entities, { activeIds, presentation: true });
    if (parent.error) throw new Error(parent.error);
    for (const target of targets) {
        if (!controlIds.has(target.value)) controlIds.set(target.value, createStableId('bone-anchor'));
    }
    const records = targets.filter(target => !existing.has(target.value)).map(target => {
        const frame = modelAttachmentTargetMatrix(object, target.value);
        if (frame.error) throw new Error(frame.error);
        const matrix = parent.matrix.clone().multiply(frame.matrix);
        const position = new THREE.Vector3(), quaternion = new THREE.Quaternion(), scale = new THREE.Vector3();
        matrix.decompose(position, quaternion, scale);
        const rotation = new THREE.Euler().setFromQuaternion(quaternion);
        return { type: 'core:group', data: {
            boneAnchorOrigin: { modelObjectId: objectId, kind: pose ? 'control' : 'anchor' },
            id: controlIds.get(target.value), name: pose ? `${target.label} · Control` : target.label, pickSize: 0.08,
            position: { x: position.x, y: position.y, z: position.z },
            rotation: { x: rotation.x, y: rotation.y, z: rotation.z },
            scale: { x: scale.x, y: scale.y, z: scale.z },
            components: [
                { id: createStableId(), type: 'parent-attachment', version: 1, enabled: true,
                    properties: { parentObjectId: pose && target.parentValue ? controlIds.get(target.parentValue) : objectId,
                        parentBone: target.value, ...(pose ? { boneModelObjectId: objectId, boneMode: 'pose', poseWeight: 1 } : {}),
                        localX: 0, localY: 0, localZ: 0,
                        localRotationX: 0, localRotationY: 0, localRotationZ: 0,
                        localScaleX: 1, localScaleY: 1, localScaleZ: 1, showGizmo: pose } },
                { id: createStableId(), type: 'empty-helper', version: 1, enabled: true,
                    properties: { style: 'axes', size: 0.08, color: '#67d8ef', showGizmo: true } }
            ]
        } };
    });
    if (!records.length) return { objectCount: 0, existingCount: targets.length };
    const ui = grid.modules.get('core.ui')?.api;
    if (!ui?.spawnEntityGraphFromData) throw new Error('Object creation is unavailable');
    const token = {};
    object[CREATING] = token;
    try {
        const spawned = await ui.spawnEntityGraphFromData(records, pose ? 'create pose rig' : 'create bone anchors', {
            exactScale: true, signal: options.signal, isCurrent: canEdit
        });
        return { objectCount: spawned.length, existingCount: targets.length - records.length };
    } finally {
        if (object[CREATING] === token) delete object[CREATING];
    }
}


// Select saved helper empties, including helpers created before provenance was
// recorded. Never classify a prop/model or an unrelated component host as a
// legacy generated helper merely because it follows a bone.
export function listModelBoneObjects(grid, objectId) {
    const entities = grid.modules.get('core.entities')?.api;
    const active = grid.modules.get('core.spaces')?.api?.getActiveEntityIds?.();
    const source = entities?.get?.(objectId);
    if (!active?.has(objectId) && !isActiveAvatar(source)) return { anchors: [], controls: [] };
    const result = { anchors: [], controls: [] };
    for (const object of entities?.getAll?.() || []) {
        if (object.type !== 'core:group' || !active?.has(object.id)) continue;
        const records = Array.isArray(object.data?.components) ? object.data.components : [];
        const attachment = records.find(c => c.type === 'parent-attachment' && c.properties?.parentBone);
        const properties = attachment?.properties;
        if ((properties?.boneModelObjectId || properties?.parentObjectId) !== objectId) continue;
        const origin = object.data.boneAnchorOrigin;
        const marked = origin?.modelObjectId === objectId && ['control', 'anchor'].includes(origin.kind);
        const legacy = !origin && records.some(c => c.type === 'empty-helper')
            && records.every(c => ['parent-attachment', 'empty-helper'].includes(c.type));
        if (!marked && !legacy) continue;
        const pose = marked ? origin.kind === 'control' : ['pose', 'ik'].includes(properties.boneMode);
        result[pose ? 'controls' : 'anchors'].push(object.id);
        if (result.anchors.length + result.controls.length > 2048) throw new Error('Too many bone helpers to remove together');
    }
    return result;
}

export function removeModelBoneAnchors(grid, objectId, options = {}) {
    const entities = grid.modules.get('core.entities')?.api, source = entities?.get?.(objectId);
    if (source?.[CREATING]) throw new Error('Wait for bone helper creation to finish');
    const spaces = grid.modules.get('core.spaces')?.api, active = spaces?.getActiveEntityIds?.();
    const permission = grid.modules.get('core.permissions')?.api;
    const layerId = spaces?.getActiveLayer?.();
    const can = (action, object) => !permission?.can || permission.can(action, {
        layerId, targetOwnerId: object?.data?.owner, targetAccess: object?.data?.mutationAccess
    });
    if (!source || options.signal?.aborted || options.isCurrent?.() === false
        || (!active?.has(objectId) && !isActiveAvatar(source)) || !can('entity:modify', source)
        || (options.pose && isActiveAvatar(source) && !isOwnAvatar(grid, source))) {
        throw new Error('You need permission to edit this rig to remove its bone helpers');
    }
    const { anchors, controls } = listModelBoneObjects(grid, objectId);
    const ids = options.pose === true ? controls : anchors, selected = new Set(ids);
    if (ids.some(id => !can('entity:delete', entities.get(id)))) throw new Error('You need permission to remove every bone helper');
    // A separate attachment must be detached deliberately. Deleting its
    // parent would otherwise leave a dangling binding or remove user content.
    const dependents = (entities.getAll?.() || []).filter(object => active?.has(object.id)
        && !selected.has(object.id) && (Array.isArray(object.data?.components) ? object.data.components : []).some(c =>
            c.type === 'parent-attachment' && ['parentObjectId', 'boneModelObjectId', 'ikPoleObjectId']
                .some(key => selected.has(c.properties?.[key]))));
    if (dependents.length) throw new Error(`Detach ${dependents.length} attached object${dependents.length === 1 ? '' : 's'} before removing these bone helpers`);
    if (ids.length && grid.modules.get('core.ui')?.api?.removeEntities?.(
        ids, options.pose ? 'remove joint controls' : 'remove bone anchors') !== true) {
        throw new Error('Grid could not remove these bone helpers');
    }
    return { objectCount: ids.length, remainingCount: anchors.length + controls.length - ids.length };
}
