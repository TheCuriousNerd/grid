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


// Direct bone followers belong under a recreated anchor. Keep authored prop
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

export function planBoneAnchorAdoption(entities, activeIds, modelId, anchorIds) {
    if (!Array.isArray(anchorIds) || anchorIds.length > 2048 || new Set(anchorIds).size !== anchorIds.length) {
        throw new Error('Choose distinct bone anchors');
    }
    const anchors = new Map();
    for (const id of anchorIds) {
        const anchor = entities.get(id), binding = attachments(anchor || {}).find(c => c.properties?.parentBone);
        if (!activeIds.has(id) || anchor?.type !== 'core:group' || !binding
            || boneModelObjectId(binding.properties) !== modelId || drivesModelBone(binding.properties)
            || !anchor.data.components.some(c => c.type === 'empty-helper')) {
            throw new Error('A matching bone anchor is unavailable');
        }
        // Disabled anchors keep their authored fallback; they cannot yet
        // represent a live bone frame for a prop to follow.
        if (binding.enabled !== false) anchors.set(binding.properties.parentBone, anchor);
    }
    const changes = [];
    for (const { object, record } of directBoneProps(entities, activeIds, modelId)) {
        const anchor = anchors.get(record.properties.parentBone);
        if (!anchor) continue;
        const seen = new Set();
        for (let parent = anchor; parent; parent = entities.get(attachments(parent)
            .find(c => c.enabled !== false)?.properties?.parentObjectId)) {
            if (parent.id === object.id || seen.has(parent.id)) throw new Error('The matching anchor would create a parenting cycle');
            seen.add(parent.id);
        }
        const virtual = { ...object, data: { components: [{ ...record, enabled: true }] } };
        const world = resolveAttachmentWorldMatrix(virtual, entities, { activeIds });
        if (world.error) throw new Error(world.error);
        const parent = resolveAttachmentWorldMatrix(anchor, entities, { activeIds });
        if (parent.error) throw new Error(parent.error);
        if (Math.abs(parent.matrix.determinant()) < 1e-12) throw new Error('The anchor transform has zero scale');
        virtual.data.components[0] = { ...record, enabled: true, properties: {
            ...record.properties, parentObjectId: anchor.id, parentBone: '', boneModelObjectId: '', boneMode: 'follow'
        } };
        const derived = attachmentPropertiesForWorldMatrix(virtual, world.matrix, entities, { activeIds });
        if (derived.error) throw new Error(derived.error);
        changes.push({ entityId: object.id, componentId: record.id,
            before: clone(record), after: { ...clone(record), properties: clone(derived.properties) } });
    }
    return changes;
}
