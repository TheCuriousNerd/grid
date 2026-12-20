// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { isOwnAvatar } from '../presence/AvatarEditing.js';

function note(pane, text) {
    const row = document.createElement('p'); row.textContent = text;
    row.style.cssText = 'color:#cbd5e1;font-size:12px;line-height:1.5;'; pane.appendChild(row);
}
function button(pane, text, action) {
    const control = document.createElement('button'); control.type = 'button'; control.textContent = text;
    control.style.cssText = 'background:#272a3c;color:#eee;border:1px solid #555;border-radius:5px;padding:6px 9px;margin:4px;cursor:pointer;';
    control.addEventListener('click', action); pane.appendChild(control); return control;
}
export function buildAvatarProperties(interactions, entity, tab) {
    const grid = interactions.grid, pane = document.createElement('div');
    pane.className = 'avatar-properties-pane';
    const live = () => grid.modules.get('core.entities')?.api?.get?.(entity.id);
    const own = isOwnAvatar(grid, entity);
    if (tab === 'Profile') {
        note(pane, `${entity.data.name || 'User'}${own ? ' (you)' : ''}`);
        note(pane, 'Profile, avatar appearance, and social actions belong to this user.');
        button(pane, 'Open profile', () => grid.modules.get('core.ui')?.api?.showUserProfile?.(live()?.data.publicKey));
        if (own) button(pane, 'Customize avatar', () => grid.modules.get('core.ui')?.api?.showUserProfile?.(live()?.data.publicKey, 'avatar'));
        return pane;
    }
    if (tab === 'Avatar') {
        note(pane, 'Objects can attach to this user with Parent / Attachment. Identity disc layers and cutouts remain one object.');
        const isVRM = entity.data.avatarModel?.kind === 'vrm';
        if (!isVRM) { note(pane, 'This identity disc has no skeletal joints.'); return pane; }
        const select = document.createElement('select'); select.setAttribute('aria-label', 'Avatar bones');
        select.style.cssText = 'background:#222;color:#eee;border:1px solid #555;border-radius:5px;padding:6px;width:100%;';
        for (const [value, text] of [['authored', 'As authored'], ['show', 'Show all'], ['hide', 'Hide all']]) {
            const option = document.createElement('option'); option.value = value; option.textContent = text; select.appendChild(option);
        }
        select.value = entity.data.avatarBoneDisplay || 'hide';
        select.addEventListener('change', () => grid.modules.get('core.presence')?.api?.setAvatarBoneDisplay?.(entity.id, select.value));
        note(pane, 'Bones'); pane.appendChild(select);
        note(pane, 'Bone display affects your view; modules can still access hidden joints. Creating anchors or controls moves props to matching helpers. Controls also let you select and pose joints.');
        const status = document.createElement('p'); status.setAttribute('role', 'status'); pane.appendChild(status);
        let disposed = false;
        const lifetime = new AbortController();
        pane._disposePropertyEdits = () => { disposed = true; lifetime.abort(); };
        const create = async (pose, remove = false) => {
            const controls = [...pane.querySelectorAll('button')]; controls.forEach(b => b.disabled = true);
            try {
                const api = grid.modules.get('core.assets')?.api;
                const options = { pose, signal: lifetime.signal, isCurrent: () => !disposed && live() === entity };
                const result = await (remove ? api?.removeModelBoneAnchors?.(entity.id, options) : api?.createModelBoneAnchors?.(entity.id, options));
                if (disposed) return;
                if (!result) throw new Error('Avatar bones are not ready');
                const display = remove ? (result.remainingCount === 0 ? 'hide' : select.value) : 'show';
                grid.modules.get('core.presence')?.api?.setAvatarBoneDisplay?.(entity.id, display); select.value = display;
                status.textContent = remove ? `Removed ${result.objectCount} ${pose ? 'joint controls' : 'bone anchors'}. Undo restores them.`
                    : `Created ${result.objectCount} ${pose ? 'joint controls' : 'bone anchors'} (${result.existingCount} already present).`
                        + (result.reattachedCount ? ` Reattached ${result.reattachedCount} prop${result.reattachedCount === 1 ? '' : 's'}.` : '');
            } catch (error) { status.textContent = error.message; }
            finally { controls.forEach(b => b.disabled = false); }
        };
        button(pane, 'Create bone anchors', () => create(false));
        if (own) button(pane, 'Create joint controls', () => create(true));
        else note(pane, 'Only this avatar’s owner can pose its skeleton. You can attach your objects to its bones.');
        button(pane, 'Remove bone anchors', () => create(false, true));
        if (own) button(pane, 'Remove joint controls', () => create(true, true));
        return pane;
    }
    const fields = new Map(), dirty = new Set();
    const editable = own && interactions._canLocally('entity:modify', entity.data.owner, entity.data.mutationAccess);
    note(pane, own ? 'Position moves your player and avatar together. Movement and teleport rules still apply.' : 'This user controls their own position. You can attach your objects to them.');
    for (const axis of ['x', 'y', 'z']) {
        const label = document.createElement('label'); label.style.cssText = 'display:flex;gap:12px;align-items:center;margin:8px 0;';
        const title = document.createElement('span'); title.textContent = `Position ${axis.toUpperCase()}`;
        const input = document.createElement('input'); input.type = 'number'; input.step = '0.01'; input.disabled = !editable;
        input.setAttribute('aria-label', `Avatar position ${axis.toUpperCase()}`);
        input.style.cssText = 'width:140px;background:#222;color:#eee;border:1px solid #555;border-radius:4px;padding:5px;';
        input.addEventListener('input', () => dirty.add(axis));
        input.value = String(entity.position?.[axis] || 0); fields.set(axis, input); label.append(title, input); pane.appendChild(label);
    }
    const sync = ({ entityId } = {}) => {
        if (entityId !== entity.id) return;
        const object = live();
        for (const [axis, input] of fields) if (!dirty.has(axis) && document.activeElement !== input && object) input.value = String(+Number(object.position[axis]).toFixed(4));
    };
    grid.modules.on('avatar:pose-updated', sync);
    pane._disposePropertyEdits = () => grid.modules.off('avatar:pose-updated', sync);
    if (editable) button(pane, 'Apply position', () => {
        const position = Object.fromEntries([...fields].map(([axis, input]) => [axis, Number(input.value)]));
        if (!interactions.transformEntity(entity.id, { position }, 'move user')) note(pane, 'Grid could not move your player here.');
        else dirty.clear();
        sync({ entityId: entity.id });
    });
    note(pane, 'Drag a child object onto this user in Objects, or choose this user in its Parent / Attachment component.');
    return pane;
}
