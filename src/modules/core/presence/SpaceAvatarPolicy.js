// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { normalizeAvatarExemptUsers } from '../../../../shared/avatar-role-levels.js';
// Resolve authored policy live: active layers and modules can change without
// rebuilding avatar entities. Overlay Users components never control the viewer.
export function getSpaceIdentityDiscPolicy(grid) {
    const state = grid?.modules?.getState?.('core.components');
    if (['disabled', 'unloading', 'error'].includes(state)) return null;
    const spaces = grid?.modules?.get?.('core.spaces')?.api;
    const layer = spaces?.getActiveLayer?.();
    if (layer === undefined || layer === null) return null;
    const components = spaces.getSpaceComponents?.(layer);
    if (!Array.isArray(components)) return null;
    return { layer, spaces, requirements: components.filter((component) =>
        component?.type === 'space-users' && component.enabled !== false
        && component.properties?.forceIdentityDiscs === true) };
}

export function spaceRequiresIdentityDiscs(grid, publicKey = undefined, policy = getSpaceIdentityDiscPolicy(grid)) {
    if (!policy) return false;
    const { spaces, layer, requirements } = policy;
    const key = publicKey === undefined
        ? grid?.modules?.get?.('core.users')?.api?.getCurrentUser?.()?.publicKey : publicKey;
    return requirements.some((component) => {
        const properties = component.properties;
        if (key && normalizeAvatarExemptUsers(properties.identityDiscExemptUsers).includes(key)) return false;
        if (!properties.exemptIdentityDiscAdmins && !properties.exemptIdentityDiscEditors) return true;
        const level = key ? spaces.getAvatarPermissionLevel?.(key, layer) : null;
        if ((level === 3 || level === 4) && properties.exemptIdentityDiscAdmins === true) return false;
        if (level === 2 && properties.exemptIdentityDiscEditors === true) return false;
        return true;
    });
}
