import { boneModelObjectId, drivesModelBone } from './ModelBonePose.js';
import { modelAttachmentTargetMatrix } from './ModelAttachmentTargets.js';
import { attachmentPropertiesForWorldMatrix, resolveAttachmentWorldMatrix } from '../components/builtins/ParentAttachmentComponent.js';

const clone = value => JSON.parse(JSON.stringify(value));
const attachments = object => (object.data?.components || []).filter(record => record?.type === 'parent-attachment');

// Prepare the whole edit before deleting anything. Only immediate surviving
// children need rebinding: their descendants continue following the same prop.
export function planBoneHelperRemoval(entities, activeIds, helperIds) {
    const selected = new Set(helperIds), changes = [];
    for (const object of entities.getAll()) {
        if (!activeIds.has(object.id) || selected.has(object.id)) continue;
        for (const record of attachments(object)) {
            const properties = record.properties || {};
            if (selected.has(properties.boneModelObjectId) || selected.has(properties.ikPoleObjectId)) {
                throw new Error('Choose another rig model or IK pole before removing a helper used by that control');
            }
            if (!selected.has(properties.parentObjectId)) continue;
            const helper = entities.get(properties.parentObjectId);
            const binding = attachments(helper).find(component => component.properties?.parentBone)?.properties;
            const modelId = boneModelObjectId(binding), model = entities.get(modelId);
            if (!binding || selected.has(modelId)) throw new Error('The helper has no surviving rig model');
            const target = modelAttachmentTargetMatrix(model, binding.parentBone);
            if (target.error) throw new Error(target.error);
            let next;
            if (properties.parentBone) {
                // A nested bone control already resolves against its own rig
                // and bone. Its hierarchy parent is only an outliner link.
                if (!properties.boneModelObjectId) throw new Error('Choose a valid rig model for the attached bone first');
                next = { ...properties, parentObjectId: modelId };
            } else {
                // Include disabled bindings as if enabled so later enabling
                // the prop restores its intended bone attachment, not a jump.
                const virtual = { ...object, data: { components: [{ ...record, enabled: true }] } };
                const world = resolveAttachmentWorldMatrix(virtual, entities, { activeIds });
                if (world.error) throw new Error(world.error);
                const frame = resolveAttachmentWorldMatrix(model, entities, { activeIds });
                if (frame.error) throw new Error(frame.error);
                if (Math.abs(frame.matrix.clone().multiply(target.matrix).determinant()) < 1e-12) {
                    throw new Error('The bone transform has zero scale');
                }
                virtual.data.components[0] = { ...record, enabled: true, properties: {
                    ...properties, parentObjectId: modelId, boneModelObjectId: modelId,
                    parentBone: binding.parentBone, boneMode: 'follow'
                } };
                const derived = attachmentPropertiesForWorldMatrix(virtual, world.matrix, entities, { activeIds });
                if (derived.error) throw new Error(derived.error);
                next = derived.properties;
            }
            changes.push({ entityId: object.id, componentId: record.id,
                before: clone(record), after: { ...clone(record), properties: clone(next) } });
            if (changes.length > 2048) throw new Error('Too many attached objects to rebind together');
        }
    }
    return changes;
}


// Direct bone followers belong under a recreated helper. Keep authored prop
// subtrees, pose controls, and the helper objects themselves in their places.
export function directBoneProps(entities, activeIds, modelId) {
    const result = [];
    for (const object of entities.getAll()) {
        if (!activeIds.has(object.id)) continue;
        const records = object.data?.components || [], origin = object.data?.boneAnchorOrigin;
        if (['anchor', 'control'].includes(origin?.kind)
            || (object.type === 'core:group' && records.some(c => c.type === 'empty-helper')
                && records.every(c => ['parent-attachment', 'empty-helper'].includes(c.type)))) continue;
        for (const record of attachments(object)) {
            const properties = record.properties || {};
            if (properties.parentObjectId === modelId && properties.parentBone
                && boneModelObjectId(properties) === modelId && !drivesModelBone(properties)) {
                result.push({ object, record });
                if (result.length > 2048) throw new Error('Too many attached objects to reparent together');
            }
        }
    }
    return result;
}

export function planBoneHelperAdoption(entities, activeIds, modelId, helperIds, { pose = false } = {}) {
    if (!Array.isArray(helperIds) || helperIds.length > 2048 || new Set(helperIds).size !== helperIds.length) {
        throw new Error('Choose distinct bone helpers');
    }
    const helpers = new Map();
    for (const id of helperIds) {
        const helper = entities.get(id), binding = attachments(helper || {}).find(c => c.properties?.parentBone);
        if (!activeIds.has(id) || helper?.type !== 'core:group' || !binding
            || boneModelObjectId(binding.properties) !== modelId || drivesModelBone(binding.properties) !== pose
            || !helper.data.components.some(c => c.type === 'empty-helper')) {
            throw new Error('A matching bone helper is unavailable');
        }
        // Disabled follow anchors cannot represent a live frame. Controls only
        // own the hierarchy link; their props still follow the actual bone.
        if (pose || binding.enabled !== false) helpers.set(binding.properties.parentBone, helper);
    }
    const changes = [];
    for (const { object, record } of directBoneProps(entities, activeIds, modelId)) {
        const helper = helpers.get(record.properties.parentBone);
        if (!helper) continue;
        const seen = new Set();
        for (let parent = helper; parent; parent = entities.get(attachments(parent)
            .find(c => c.enabled !== false)?.properties?.parentObjectId)) {
            if (parent.id === object.id || seen.has(parent.id)) throw new Error('The matching helper would create a parenting cycle');
            seen.add(parent.id);
        }
        const virtual = { ...object, data: { components: [{ ...record, enabled: true }] } };
        const world = resolveAttachmentWorldMatrix(virtual, entities, { activeIds });
        if (world.error) throw new Error(world.error);
        if (pose) {
            // A control can display an animation-base frame, blended FK offset,
            // or unreachable IK target. Props must follow the final posed bone,
            // not that editor frame. Only change the outliner parent and make
            // the existing rig source explicit; retain every bone-local value.
            changes.push({ entityId: object.id, componentId: record.id,
                before: clone(record), after: { ...clone(record), properties: {
                    ...clone(record.properties), parentObjectId: helper.id, boneModelObjectId: modelId
                } } });
            continue;
        }
        const parent = resolveAttachmentWorldMatrix(helper, entities, { activeIds });
        if (parent.error) throw new Error(parent.error);
        if (Math.abs(parent.matrix.determinant()) < 1e-12) throw new Error('The anchor transform has zero scale');
        virtual.data.components[0] = { ...record, enabled: true, properties: {
            ...record.properties, parentObjectId: helper.id, parentBone: '', boneModelObjectId: '', boneMode: 'follow'
        } };
        const derived = attachmentPropertiesForWorldMatrix(virtual, world.matrix, entities, { activeIds });
        if (derived.error) throw new Error(derived.error);
        changes.push({ entityId: object.id, componentId: record.id,
            before: clone(record), after: { ...clone(record), properties: clone(derived.properties) } });
    }
    return changes;
}
