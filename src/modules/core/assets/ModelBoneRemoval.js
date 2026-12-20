// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { boneModelObjectId, drivesModelBone } from './ModelBonePose.js';
import { modelAttachmentTargetMatrix } from './ModelAttachmentTargets.js';
import { attachmentPropertiesForWorldMatrix, resolveAttachmentWorldMatrix } from '../components/builtins/ParentAttachmentComponent.js';

const clone = value => JSON.parse(JSON.stringify(value));
const attachments = object => (object.data?.components || []).filter(record => record?.type === 'parent-attachment');

// Preserve ordinary empty prop identity even after helper removal makes it
// a direct bone follower, which otherwise resembles a legacy generated anchor.
// Component record metadata survives normal prepare/save/undo without adding
// authorable behavior or changing the Parent / Attachment version.
function propAttachmentRecord(object, record, properties) {
    const next = { ...clone(record), properties: clone(properties) };
    if (object.type === 'core:group' && object.data?.components?.some(c => c.type === 'empty-helper')
        && !modelBoneHelperKind(object)) next.boneHelperRole = 'prop';
    return next;
}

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
                before: clone(record), after: propAttachmentRecord(object, record, next) });
            if (changes.length > 2048) throw new Error('Too many attached objects to rebind together');
        }
    }
    return changes;
}


// Marked helpers and conservative legacy empties retain the same discovery
// rules. An explicit prop record keeps switched empty assemblies distinct.
export function modelBoneHelperKind(object) {
    if (object?.type !== 'core:group') return null;
    const origin = object.data?.boneAnchorOrigin;
    if (origin) return ['anchor', 'control'].includes(origin.kind) ? origin.kind : null;
    const records = object.data?.components || [], binding = attachments(object).find(c => c.properties?.parentBone);
    if (!binding || binding.boneHelperRole === 'prop' || !records.some(c => c.type === 'empty-helper')
        || !records.every(c => ['parent-attachment', 'empty-helper'].includes(c.type))) return null;
    return drivesModelBone(binding.properties) ? 'control' : 'anchor';
}

// Move only direct bone followers and immediate props on the opposite helper
// set. Authored prop subtrees and unrelated rig bindings keep their hierarchy.
export function boneHelperProps(entities, activeIds, modelId, { pose = false } = {}) {
    const result = [], sourceHelpers = new Map();
    const sourceBinding = id => {
        if (!sourceHelpers.has(id)) {
            const helper = entities.get(id);
            const kind = modelBoneHelperKind(helper);
            const binding = kind && activeIds.has(id) ? attachments(helper).find(c => c.properties?.parentBone) : null;
            sourceHelpers.set(id, binding && kind && boneModelObjectId(binding.properties) === modelId
                && kind !== (pose ? 'control' : 'anchor') ? binding : null);
        }
        return sourceHelpers.get(id);
    };
    for (const object of entities.getAll()) {
        if (!activeIds.has(object.id) || object.data?.boneAnchorOrigin || modelBoneHelperKind(object)) continue;
        for (const record of attachments(object)) {
            const properties = record.properties || {};
            if (drivesModelBone(properties)) continue;
            let bone;
            if (properties.parentObjectId === modelId) {
                if (properties.parentBone && boneModelObjectId(properties) === modelId) bone = properties.parentBone;
            } else {
                const binding = sourceBinding(properties.parentObjectId);
                if (!binding) continue;
                // A prop can retain an explicit bone binding while its parent
                // is only an outliner link. Match that bone, not the parent's.
                if (properties.parentBone) {
                    if (boneModelObjectId(properties) === modelId) bone = properties.parentBone;
                } else bone = binding.properties.parentBone;
            }
            if (bone) {
                result.push({ object, record, bone });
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
    for (const { object, record, bone } of boneHelperProps(entities, activeIds, modelId, { pose })) {
        const helper = helpers.get(bone);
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
        let next;
        if (pose && record.properties.parentBone) {
            // A control can display an animation-base frame, blended FK offset,
            // or unreachable IK target. Props keep following the final bone.
            next = { ...record.properties, parentObjectId: helper.id, boneModelObjectId: modelId };
        } else {
            let frame;
            if (pose) {
                const model = entities.get(modelId), target = modelAttachmentTargetMatrix(model, bone);
                if (target.error) throw new Error(target.error);
                const parent = resolveAttachmentWorldMatrix(model, entities, { activeIds });
                if (parent.error) throw new Error(parent.error);
                frame = parent.matrix.clone().multiply(target.matrix);
            } else {
                const parent = resolveAttachmentWorldMatrix(helper, entities, { activeIds });
                if (parent.error) throw new Error(parent.error);
                frame = parent.matrix;
            }
            if (Math.abs(frame.determinant()) < 1e-12) throw new Error('The matching helper transform has zero scale');
            virtual.data.components[0] = { ...record, enabled: true, properties: {
                ...record.properties, parentObjectId: helper.id, parentBone: pose ? bone : '',
                boneModelObjectId: pose ? modelId : '', boneMode: 'follow'
            } };
            const derived = attachmentPropertiesForWorldMatrix(virtual, world.matrix, entities, { activeIds });
            if (derived.error) throw new Error(derived.error);
            next = derived.properties;
        }
        changes.push({ entityId: object.id, componentId: record.id,
            before: clone(record), after: propAttachmentRecord(object, record, next) });
    }
    return changes;
}
