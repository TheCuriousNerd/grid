// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Resolve the active layer and role on every action. Overlay policy must not
// restrict navigation, and a visiting layer's role belongs to its remote owner.
export function getSpaceTeleportRestriction(grid, kind = 'general') {
    const state = grid.modules.getState?.('core.components');
    if (['disabled', 'unloading', 'error'].includes(state)) return null;
    const spaces = grid.modules.get('core.spaces')?.api;
    const layerId = spaces?.getActiveLayer?.();
    if (layerId === undefined || layerId === null) return null;
    const requirements = (spaces.getSpaceComponents?.(layerId) || []).filter(
        (component) => component?.type === 'space-users' && component.enabled !== false
    );
    const general = requirements.some((component) => component.properties?.disableTeleportation === true);
    const spawn = kind === 'spawn' && requirements.some(
        (component) => component.properties?.disableTeleportToSpawn === true
    );
    if (!general && !spawn) return null;

    const key = grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey;
    const context = spaces.getContext?.() || {};
    if (key && context.owner === key) return null;
    const permissions = grid.modules.get('core.permissions');
    const canResolveRole = key && (context.type !== 'visiting' || context.owner);
    const level = canResolveRole ? permissions?.api?.getLevel?.(
        key,
        context.type === 'visiting' ? context.targetLayer ?? 0 : layerId,
        context.type === 'visiting' ? { ownerPublicKey: context.owner } : {}
    ) : 0;
    if ((level ?? 0) >= (permissions?.PermissionLevel?.ADMIN ?? 3)) return null;
    return general
        ? 'Teleportation is disabled in this space except for admins.'
        : 'Teleporting to spawn is disabled in this space except for admins.';
}

export function allowSpaceTeleport(grid, kind = 'general') {
    const restriction = getSpaceTeleportRestriction(grid, kind);
    if (!restriction) return true;
    grid.modules.get('core.ui')?.api?.showNotification?.(restriction, 2500);
    return false;
}
