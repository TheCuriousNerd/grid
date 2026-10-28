// These are placement/selection rules, not runtime entity creation rules.
// Restoring a world, replicating its authoritative state, and component-driven
// spawning must continue to work while user editing is restricted.
export function getSpaceUserRestriction(grid, action, options = {}) {
    if (!['entity:spawn', 'entity:duplicate', 'entity:select'].includes(action)) return null;
    if (['disabled', 'unloading', 'error'].includes(grid.modules.getState?.('core.components'))) return null;
    const spaces = grid.modules.get('core.spaces')?.api;
    const layerId = options.policyLayerId ?? options.layerId ?? spaces?.getActiveLayer?.();
    if (layerId == null) return null;
    const rules = (spaces?.getSpaceComponents?.(layerId) || []).filter(
        component => component?.type === 'space-users' && component.enabled !== false);
    const file = options.entityType === 'core:file' || options.entityType === 'core:directory';
    const property = action === 'entity:select' ? 'blockObjectSelection' : 'blockObjectSpawning';
    const applicable = rules.filter(component => component.properties?.[property] === true
        || (file && action !== 'entity:select' && component.properties?.blockFilePlacement === true));
    if (!applicable.length) return null;

    let level = options.level;
    if (!Number.isInteger(level)) {
        const key = grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey;
        const context = spaces.getLayerContext?.(layerId) || spaces.getContext?.() || {};
        const canResolveRole = key && (context.type !== 'visiting' || context.owner);
        level = key && context.owner === key ? 4 : canResolveRole
            ? grid.modules.get('core.permissions')?.api?.getLevel?.(key,
                context.type === 'visiting' ? context.targetLayer ?? 0 : layerId,
                context.type === 'visiting' ? { ownerPublicKey: context.owner } : {}) ?? 0
            : 0;
    }
    const restricted = applicable.filter(component =>
        component.properties?.exemptInteractionAdmins === false || level < 3);
    if (!restricted.length) return null;
    if (action === 'entity:select') return 'Object selection is blocked by this space’s Users settings.';
    if (restricted.some(component => component.properties?.blockObjectSpawning === true)) {
        return 'Spawning objects is blocked by this space’s Users settings.';
    }
    return 'Placing files is blocked by this space’s Users settings.';
}

export function allowSpaceUserAction(grid, action, options = {}) {
    const reason = getSpaceUserRestriction(grid, action, options);
    if (!reason) return true;
    grid.modules.get('core.ui')?.api?.showNotification?.(reason, 2500);
    return false;
}

// Avatar emote rules are independent of editing-role exemptions. They apply to
// the active space only, without changing saved personal animation preferences.
export function getSpaceEmoteRestrictions(grid) {
    const restrictions = { custom: null, builtin: null };
    if (['disabled', 'unloading', 'error'].includes(grid.modules.getState?.('core.components'))) return restrictions;
    const spaces = grid.modules.get('core.spaces')?.api;
    const layer = spaces?.getActiveLayer?.();
    if (layer == null) return restrictions;
    for (const component of spaces.getSpaceComponents?.(layer) || []) {
        if (component?.type !== 'space-users' || component.enabled === false) continue;
        if (component.properties?.blockCustomAnimations === true) {
            restrictions.custom = 'Custom animations are blocked by this space’s Users settings.';
        }
        if (component.properties?.blockBuiltinEmotes === true) {
            restrictions.builtin = 'Built-in emotes are blocked by this space’s Users settings.';
        }
    }
    return restrictions;
}
