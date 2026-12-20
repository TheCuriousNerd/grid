// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { isActiveAvatar } from '../presence/AvatarEditing.js';

export function getBoneObjectBinding(object) {
    const records = object?.data?.components;
    const component = (Array.isArray(records) ? records : []).find(record => record?.type === 'parent-attachment'
        && record.enabled !== false && typeof record.properties?.parentBone === 'string'
        && record.properties.parentBone.trim());
    const properties = component?.properties;
    const modelObjectId = properties?.boneModelObjectId || properties?.parentObjectId;
    if (typeof modelObjectId !== 'string' || !modelObjectId) return null;
    return { modelObjectId, key: properties.parentBone,
        mode: ['pose', 'ik'].includes(properties.boneMode) ? properties.boneMode : 'follow' };
}

export function getBoneControlDisplay(grid, object) {
    const binding = getBoneObjectBinding(object);
    // Follow sockets are attachments, not competing skeletal pose controls.
    if (!binding) return null;
    const model = grid?.modules.get('core.entities')?.api?.get?.(binding.modelObjectId);
    if (!isActiveAvatar(model) && binding.mode === 'follow') return null;
    const records = model?.data?.components;
    const display = isActiveAvatar(model) ? model.data.avatarBoneDisplay : (Array.isArray(records) ? records : []).find(record => record?.type === 'model'
        && record.enabled !== false)?.properties?.boneDisplay;
    return display === 'show' ? true : display === 'hide' ? false : null;
}
