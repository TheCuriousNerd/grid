import { boneModelObjectId } from './ModelBonePose.js';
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
