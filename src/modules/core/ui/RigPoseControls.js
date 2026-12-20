// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { isActiveAvatar, isOwnAvatar } from '../presence/AvatarEditing.js';
import { assertBonePoseEditAllowed, boneModelObjectId, BONE_POSE_IDENTITY, drivesModelBone } from '../assets/ModelBonePose.js';
import { getModelAttachmentTarget } from '../assets/ModelAttachmentTargets.js';
import { getParentAttachmentComponent } from '../components/builtins/ParentAttachmentComponent.js';

const MAX_ENTRIES = 1024;
const clone = value => JSON.parse(JSON.stringify(value));
const identity = grid => JSON.stringify([
    grid.modules.get('core.spaces')?.api?.getContext?.(),
    grid.modules.get('core.spaces')?.api?.getActiveLayer?.(),
    grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey
]);

function poseValues(properties, kind) {
    const pose = Object.fromEntries(Object.entries(BONE_POSE_IDENTITY).map(([key, value]) =>
        [key, properties[key] ?? value]));
    if (kind === 'control') Object.assign(pose, {
        boneMode: properties.boneMode,
        poseWeight: properties.poseWeight ?? 1,
        ikTargetSpace: properties.ikTargetSpace || 'bone',
        ikPoleX: properties.ikPoleX ?? 0, ikPoleY: properties.ikPoleY ?? 0, ikPoleZ: properties.ikPoleZ ?? 1
    });
    return clone(pose);
}

function rigMembers(grid, modelId) {
    const entities = grid.modules.get('core.entities')?.api;
    const active = grid.modules.get('core.spaces')?.api?.getActiveEntityIds?.();
    if (!active?.has(modelId) && !isActiveAvatar(entities?.get?.(modelId))) throw new Error('The rig must be in the active space');
    const model = entities?.get?.(modelId), controls = [], bones = new Set();
    for (const id of active) {
        const object = entities?.get?.(id), component = getParentAttachmentComponent(object);
        if (!drivesModelBone(component?.properties) || boneModelObjectId(component.properties) !== modelId) continue;
        const bone = component.properties.parentBone;
        if (bones.has(bone)) throw new Error('Resolve duplicate bone controls before resetting the rig');
        bones.add(bone);
        controls.push({ object, component, bone, kind: 'control', depth: getModelAttachmentTarget(model, bone)?.depth ?? 0 });
    }
    controls.sort((a, b) => a.depth - b.depth || a.bone.localeCompare(b.bone));
    if (!controls.length) throw new Error('This model has no enabled pose controls');
    const poles = [], seen = new Set(controls.map(member => member.object.id));
    for (const control of controls) {
        const id = control.component.properties.ikPoleObjectId;
        const object = active.has(id) ? entities?.get?.(id) : null;
        const component = getParentAttachmentComponent(object);
        // Only explicit empty bend controls belong to the pose. A referenced
        // scene prop or a bone-following attachment must keep its own state.
        if (control.component.properties.boneMode !== 'ik' || seen.has(id)
            || object?.type !== 'core:group' || !component || component.properties.parentBone) continue;
        seen.add(id); poles.push({ object, component, bone: control.bone, kind: 'pole' });
    }
    const members = [...controls, ...poles];
    if (members.length > MAX_ENTRIES) throw new Error('The rig has too many pose controls');
    const saved = controls.filter(member => member.component.properties.rigStartingPose);
    if (saved.length > 1) throw new Error('This rig has more than one starting pose');
    const host = saved[0] || controls.find(member => member.bone === 'humanoid:hips') || controls[0];
    return { controls, members, host };
}

function savedEntries(record) {
    if (record?.version !== 1 || !Array.isArray(record.entries) || !record.entries.length || record.entries.length > MAX_ENTRIES) {
        throw new Error('Set the starting pose first');
    }
    const keys = new Set();
    return record.entries.map(entry => {
        const key = `${entry?.kind}:${entry?.bone}`;
        if (!['control', 'pole'].includes(entry?.kind) || typeof entry?.bone !== 'string'
            || entry.bone.length > 1024 || keys.has(key) || !entry.pose || typeof entry.pose !== 'object' || Array.isArray(entry.pose)) {
            throw new Error('The saved starting pose is invalid; use Set Start again');
        }
        keys.add(key);
        const pose = poseValues(entry.pose, entry.kind);
        if (Object.keys(entry.pose).length !== Object.keys(pose).length
            || Object.keys(entry.pose).some(field => !(field in pose))
            || Object.entries(pose).some(([field, value]) => field !== 'localMatrix'
                && !['boneMode', 'ikTargetSpace'].includes(field) && (typeof value !== 'number' || !Number.isFinite(value)))
            || entry.kind === 'control' && (!['pose', 'ik'].includes(pose.boneMode) || !['bone', 'model'].includes(pose.ikTargetSpace))) {
            throw new Error('The saved starting pose is invalid; use Set Start again');
        }
        return { bone: entry.bone, kind: entry.kind, pose };
    });
}

export function inspectRigStartingPose(world, modelId) {
    try {
        const rig = rigMembers(world.grid, modelId);
        let canReset = false, reason = 'Use Set Start to save the starting pose';
        try {
            const entries = savedEntries(rig.host.component.properties.rigStartingPose);
            const members = new Map(rig.members.map(member => [`${member.kind}:${member.bone}`, member]));
            canReset = entries.length === members.size && entries.every(entry => members.has(`${entry.kind}:${entry.bone}`));
            reason = canReset ? 'Restore the whole rig to its saved starting pose (undoable)' : 'Rig controls changed; use Set Start again';
        } catch (error) { reason = error.message; }
        const editable = rig.members.every(({ object, component }) => {
            if (object._suspendParentAttachment || !world._canLocally('entity:modify', object.data?.owner, object.data?.mutationAccess)) return false;
            try { assertBonePoseEditAllowed({ grid: world.grid, component }); return true; } catch { return false; }
        });
        return { hasRig: true, canSave: editable, canReset: editable && canReset, reason: editable ? reason : 'You need permission to edit every rig control' };
    } catch (error) { return { hasRig: false, canSave: false, canReset: false, reason: error.message }; }
}

// Individual component transactions provide revision, permission and durable
// commit checks. Keep the group as one history action and roll back accepted
// members if a later transaction fails, without overwriting concurrent edits.
async function applyGroup(world, modelId, plans, expected, { signal, origin } = {}) {
    const grid = world.grid, api = () => grid.modules.get('core.components')?.api;
    const guard = (validateMembers = true) => {
        if (identity(grid) !== origin) throw new Error('Return to the original space to edit this pose');
        const active = grid.modules.get('core.spaces')?.api?.getActiveEntityIds?.();
        const entities = grid.modules.get('core.entities')?.api;
        if (!active?.has(modelId) && !isActiveAvatar(entities?.get?.(modelId))) throw new Error('The rig is no longer in the active space');
        if (isActiveAvatar(entities?.get?.(modelId)) && !isOwnAvatar(grid, entities.get(modelId))) throw new Error('Only the avatar owner can edit its pose');
        const model = entities?.get?.(modelId), permission = grid.modules.get('core.permissions')?.api;
        if (!model || permission?.can && !permission.can('entity:modify', {
            layerId: grid.modules.get('core.spaces')?.api?.getActiveLayer?.(),
            targetOwnerId: model.data?.owner, targetAccess: model.data?.mutationAccess
        })) throw new Error('You need permission to edit the rig model');
        if (!validateMembers) return;
        for (const [id, revision] of expected) {
            const object = entities?.get?.(id), component = getParentAttachmentComponent(object);
            if (!active.has(id) || !component || object._suspendParentAttachment
                || !world._canLocally('entity:modify', object.data?.owner, object.data?.mutationAccess)) throw new Error('A rig control is unavailable or read-only');
            assertBonePoseEditAllowed({ grid, component });
            if (api()?.getComponentRevision({ kind: 'object', id }) !== revision) throw new Error('A rig control changed during the pose edit; retry');
        }
    };
    const applied = [];
    try {
        for (const plan of plans) {
            signal?.throwIfAborted(); guard(applied.length === 0);
            const result = await api().applyComponentTransaction(plan.target, plan.operations, {
                expectedRevision: expected.get(plan.target.id), signal
            });
            applied.push({ target: plan.target, before: plan.before, after: result }); expected.set(plan.target.id, result.revision);
        }
        signal?.throwIfAborted(); guard();
        return applied;
    } catch (error) {
        const failed = [];
        for (const plan of [...applied].reverse()) {
            try {
                if (identity(grid) !== origin) throw new Error('The active space changed');
                if (!await api()?.restoreComponentsSnapshot(plan.target, plan.before.components, { expectedRevision: plan.after.revision })) throw new Error('Rollback refused');
                expected.set(plan.target.id, plan.before.revision);
            } catch { failed.push(plan.target.id); }
        }
        if (failed.length) throw new Error(`The pose edit was interrupted; ${failed.length} changed control(s) could not be restored because their space, revision or permissions changed`);
        throw error;
    }
}

export async function editRigStartingPose(world, modelId, { save = false, signal } = {}) {
    return world.history.runMutation(async () => {
        signal?.throwIfAborted();
        if (world._destroyed || world._gizmoUndoBefore) throw new Error('Finish the current transform before editing the starting pose');
        const grid = world.grid, api = () => grid.modules.get('core.components')?.api;
        const origin = identity(grid), rig = rigMembers(grid, modelId);
        const records = new Map(rig.members.map(member => {
            const target = { kind: 'object', id: member.object.id }, before = api()?.getComponentsWithRevision?.(target);
            if (!before?.revision) throw new Error('The component editor is unavailable');
            return [member.object.id, { ...member, target, before }];
        }));
        const expected = new Map([...records].map(([id, record]) => [id, record.before.revision]));
        const plans = [];
        if (save) {
            const record = records.get(rig.host.object.id);
            const snapshot = { version: 1, entries: rig.members.map(member => ({ bone: member.bone, kind: member.kind, pose: poseValues(member.component.properties, member.kind) })) };
            if (JSON.stringify(snapshot) !== JSON.stringify(rig.host.component.properties.rigStartingPose)) plans.push({ ...record,
                operations: [{ op: 'set-properties', componentId: record.component.id, updates: { rigStartingPose: snapshot } }] });
        } else {
            const entries = savedEntries(rig.host.component.properties.rigStartingPose);
            if (entries.length !== rig.members.length) throw new Error('Rig controls changed; use Set Start again');
            for (const entry of entries) {
                const member = [...records.values()].find(record => record.kind === entry.kind && record.bone === entry.bone);
                if (!member) throw new Error('Rig controls changed; use Set Start again');
                if (JSON.stringify(poseValues(member.component.properties, member.kind)) !== JSON.stringify(entry.pose)) plans.push({ ...member,
                    operations: [{ op: 'set-properties', componentId: member.component.id, updates: entry.pose }] });
            }
        }
        if (!plans.length) return false;
        const applied = await applyGroup(world, modelId, plans, expected, { signal, origin });
        const restore = async (direction, revisions) => {
            const restorePlans = applied.map(record => {
                const before = api()?.getComponentsWithRevision(record.target);
                const components = direction === 'undo' ? record.before.components : record.after.components;
                return { target: record.target, before, operations: [{ op: 'replace', components }] };
            });
            const restored = await applyGroup(world, modelId, restorePlans, new Map(revisions), { origin });
            return new Map(restored.map(record => [record.target.id, record.after.revision]));
        };
        let undoRevisions = new Map(applied.map(record => [record.target.id, record.after.revision])), redoRevisions;
        world._pushWorldUndo({
            label: save ? 'set rig starting pose' : 'reset rig pose',
            undo: async () => { redoRevisions = await restore('undo', undoRevisions); },
            redo: async () => { undoRevisions = await restore('redo', redoRevisions); }
        }, { entityIds: applied.map(record => record.target.id) });
        return true;
    });
}
