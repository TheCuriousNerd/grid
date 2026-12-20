// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { isActiveAvatar } from '../presence/AvatarEditing.js';
import { assertBonePoseEditAllowed, boneModelObjectId } from '../assets/ModelBonePose.js';
import {
    attachmentPropertiesForWorldMatrix,
    getParentAttachmentComponent,
    resolveAttachmentWorldMatrix
} from '../components/builtins/ParentAttachmentComponent.js';

import { editRigStartingPose, inspectRigStartingPose } from './RigPoseControls.js';

const LIMBS = [
    ['leftHand', 'Left hand', 'L Hand'], ['rightHand', 'Right hand', 'R Hand'],
    ['leftFoot', 'Left foot', 'L Foot'], ['rightFoot', 'Right foot', 'R Foot']
];

export function getRigPinStates(grid, modelId) {
    const entities = grid.modules.get('core.entities')?.api;
    const active = grid.modules.get('core.spaces')?.api?.getActiveEntityIds?.();
    const states = LIMBS.map(([key, label, shortLabel]) => ({ key, label, shortLabel, id: null, pinned: false }));
    if (!modelId || (!active?.has(modelId) && !isActiveAvatar(entities?.get?.(modelId)))) return states;
    const byBone = new Map(states.map(state => [`humanoid:${state.key}`, state]));
    for (const id of active) {
        const object = entities?.get?.(id), component = getParentAttachmentComponent(object);
        const properties = component?.properties;
        if (properties?.boneMode !== 'ik' || boneModelObjectId(properties) !== modelId) continue;
        const state = byBone.get(properties.parentBone);
        if (state && (!state.id || id < state.id)) {
            state.id = id; state.pinned = properties.ikTargetSpace === 'model';
        }
    }
    return states;
}

// Rebase the entire target pose in one transaction: changing only its frame
// would reinterpret the existing offsets and make the hand/foot jump.
export async function setRigIKPin(world, entityId, pinned, { signal } = {}) {
    if (typeof pinned !== 'boolean') throw new Error('Choose pin or unpin');
    return world.history.runMutation(async () => {
        signal?.throwIfAborted();
        const grid = world.grid, api = () => grid.modules.get('core.components')?.api;
        const entities = grid.modules.get('core.entities')?.api;
        const spaces = () => grid.modules.get('core.spaces')?.api;
        const identity = () => JSON.stringify([
            spaces()?.getContext?.(), spaces()?.getActiveLayer?.(),
            grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey
        ]);
        const origin = identity(), object = entities?.get?.(entityId);
        const component = getParentAttachmentComponent(object);
        if (!object || !spaces()?.getActiveEntityIds?.()?.has(entityId)
            || component?.properties?.boneMode !== 'ik' || object._suspendParentAttachment
            || world._destroyed || world._gizmoUndoBefore
            || !world._canLocally('entity:modify', object.data?.owner, object.data?.mutationAccess)) {
            throw new Error('Finish the current edit and select an editable IK target');
        }
        assertBonePoseEditAllowed({ grid, component });
        if ((component.properties.ikTargetSpace === 'model') === pinned) return false;
        const target = { kind: 'object', id: entityId };
        const before = api()?.getComponentsWithRevision?.(target);
        if (!before?.revision) throw new Error('The component editor is unavailable');
        const activeIds = spaces().getActiveEntityIds();
        const visible = resolveAttachmentWorldMatrix(object, entities, { activeIds, presentation: true });
        if (visible.error) throw new Error(visible.error);
        const nextProperties = { ...component.properties, ikTargetSpace: pinned ? 'model' : 'bone' };
        const nextObject = { ...object, data: { ...object.data, components: object.data.components.map(record =>
            record.id === component.id ? { ...record, properties: nextProperties } : record) } };
        const converted = attachmentPropertiesForWorldMatrix(nextObject, visible.matrix, entities, { activeIds });
        if (converted.error) throw new Error(converted.error);
        const after = await api().applyComponentTransaction(target, [{
            op: 'set-properties', componentId: component.id, updates: converted.properties
        }], { expectedRevision: before.revision, signal });
        const restore = async (snapshot, expectedRevision) => {
            if (identity() !== origin) throw new Error('Return to the original space to undo this pin');
            const restored = await api()?.restoreComponentsSnapshot(target, snapshot, { expectedRevision });
            if (!restored) throw new Error('The pin history edit was rejected');
            return api().getComponentRevision(target);
        };
        let undoRevision = after.revision, redoRevision = null;
        const limb = LIMBS.find(([key]) => component.properties.parentBone === `humanoid:${key}`);
        world._pushWorldUndo({
            label: `${pinned ? 'pin' : 'unpin'} ${limb?.[1]?.toLowerCase() || 'IK target'}`,
            undo: async () => { redoRevision = await restore(before.components, undoRevision); },
            redo: async () => { undoRevision = await restore(after.components, redoRevision); }
        }, { entityIds: [entityId] });
        return true;
    });
}

export function createRigPinControls(world, modelId, controls) {
    if (!getRigPinStates(world.grid, modelId).some(state => state.id) && !inspectRigStartingPose(world, modelId).hasRig) return null;
    const el = document.createElement('div'), controller = new AbortController();
    el.setAttribute('role', 'group'); el.setAttribute('aria-label', 'Rig pins');
    el.style.cssText = 'display:flex;flex-wrap:wrap;align-items:center;justify-content:center;gap:6px;padding:4px 2px 0;';
    const label = document.createElement('span'); label.textContent = 'Pins';
    label.style.cssText = 'color:#aaa;padding:0 6px;'; el.appendChild(label);
    let destroyed = false, pending = false;
    const editable = state => {
        const object = world.grid.modules.get('core.entities')?.api?.get?.(state.id);
        if (!object || !world._canLocally('entity:modify', object.data?.owner, object.data?.mutationAccess)) return false;
        try { assertBonePoseEditAllowed({ grid: world.grid, component: getParentAttachmentComponent(object) }); return true; }
        catch { return false; }
    };
    const buttons = LIMBS.map(([, label]) => {
        const button = document.createElement('button');
        button.type = 'button'; button.style.cssText = 'border:1px solid #ffffff24;border-radius:14px;padding:5px 10px;font:inherit;';
        button.addEventListener('click', async event => {
            event.stopPropagation();
            const state = getRigPinStates(world.grid, modelId).find(state => state.label === label);
            if (destroyed || pending || controls.dragging || world.history.busy || world.history.mutating
                || !state?.id || !editable(state)) return;
            pending = true; const wasEnabled = controls.enabled; controls.enabled = false; sync();
            try { await setRigIKPin(world, state.id, !state.pinned, { signal: controller.signal }); }
            catch (error) {
                if (!destroyed && !controller.signal.aborted) world.grid.modules.get('core.ui')?.api?.showNotification?.(error.message, 3000);
            } finally {
                pending = false;
                if (!destroyed) { controls.enabled = wasEnabled; sync(); }
            }
        });
        el.appendChild(button); return button;
    });
    const poseButtons = [
        ['Reset Pose', 'Reset pose', false], ['Set Start', 'Set starting pose', true]
    ].map(([label, accessibleLabel, save]) => {
        const button = document.createElement('button');
        button.type = 'button'; button.textContent = label; button.setAttribute('aria-label', accessibleLabel);
        button.style.cssText = 'border:1px solid #ffffff35;border-radius:14px;padding:5px 10px;font:inherit;color:#eee;background:#ffffff12;';
        button.addEventListener('click', async event => {
            event.stopPropagation();
            const state = inspectRigStartingPose(world, modelId);
            if (destroyed || pending || controls.dragging || world.history.busy || world.history.mutating
                || !(save ? state.canSave : state.canReset)) return;
            pending = true; const wasEnabled = controls.enabled; controls.enabled = false; sync();
            try {
                const changed = await editRigStartingPose(world, modelId, { save, signal: controller.signal });
                if (!destroyed) world.grid.modules.get('core.ui')?.api?.showNotification?.(
                    save ? 'Starting pose saved' : changed ? 'Pose reset' : 'Already at the starting pose', 1800);
            } catch (error) {
                if (!destroyed && !controller.signal.aborted) world.grid.modules.get('core.ui')?.api?.showNotification?.(error.message, 3500);
            } finally {
                pending = false;
                if (!destroyed) { controls.enabled = wasEnabled; sync(); }
            }
        });
        el.appendChild(button); return button;
    });
    const sync = () => {
        if (destroyed) return;
        const states = getRigPinStates(world.grid, modelId);
        const pose = inspectRigStartingPose(world, modelId);
        el.hidden = !states.some(state => state.id) && !pose.hasRig;
        poseButtons.forEach((button, index) => {
            button.disabled = pending || controls.dragging || !(index ? pose.canSave : pose.canReset);
            button.title = index ? 'Save the current whole rig as the starting pose (undoable)' : pose.reason;
            button.style.opacity = button.disabled ? '0.5' : '1';
            button.style.cursor = button.disabled ? 'default' : 'pointer';
        });
        states.forEach((state, index) => {
            const button = buttons[index];
            button.textContent = `${state.shortLabel} · ${state.pinned ? 'Pinned' : 'Free'}`;
            button.setAttribute('aria-label', `${state.pinned ? 'Unpin' : 'Pin'} ${state.label.toLowerCase()}`);
            button.setAttribute('aria-pressed', String(state.pinned));
            button.disabled = pending || controls.dragging || !editable(state);
            button.title = !state.id ? `No IK target for ${state.label.toLowerCase()}`
                : state.pinned ? 'Unpin to follow the body; keeps the current pose' : 'Pin here while moving the hips; keeps the current pose';
            button.style.color = state.pinned ? '#99f6e4' : '#ddd';
            button.style.background = state.pinned ? 'rgba(20,184,166,0.22)' : 'rgba(255,255,255,0.05)';
            button.style.opacity = button.disabled ? '0.5' : '1';
            button.style.cursor = button.disabled ? 'default' : 'pointer';
        });
    };
    const events = ['component:changed', 'entity:spawned', 'entity:removed', 'entity:changed', 'entity:implementation-replaced'];
    for (const event of events) world.grid.modules.on(event, sync);
    controls.addEventListener('dragging-changed', sync);
    sync();
    return { el, sync, destroy() {
        if (destroyed) return;
        destroyed = true; controller.abort();
        for (const event of events) world.grid.modules.off(event, sync);
        controls.removeEventListener('dragging-changed', sync);
        el.remove();
    } };
}
