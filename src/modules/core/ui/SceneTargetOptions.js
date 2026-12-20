// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { isActiveAvatar } from '../presence/AvatarEditing.js';
import { getEntityDisplayName } from '../console/CommandUtils.js';

export function listSceneObjects(grid) {
    const all = grid.modules.get('core.entities')?.api?.getAll?.();
    const activeIds = grid.modules.get('core.spaces')?.api?.getActiveEntityIds?.();
    return (Array.isArray(all) ? all : [])
        .filter((entity) => typeof entity?.id === 'string' && entity.id
            && (!(activeIds instanceof Set) || activeIds.has(entity.id) || isActiveAvatar(entity)))
        .sort((a, b) => getEntityDisplayName(a).localeCompare(
            getEntityDisplayName(b), undefined, { sensitivity: 'base', numeric: true }));
}

export function sceneObjectLabel(entity) {
    return `${getEntityDisplayName(entity)} · ${entity.type || 'unknown'} · ${String(entity.id).slice(0, 8)}`;
}

/** Values are picker-local keys; persisted references retain their existing shape. */
export function listComponentHosts(grid, host, { allowSpace = true } = {}) {
    const same = (target) => target.kind === host?.kind && String(target.id) === String(host.id);
    const result = allowSpace || host?.kind !== 'space'
        ? [{ value: '', label: host?.kind === 'space' ? 'This space' : 'This object', target: host }] : [];
    const layerId = grid.modules.get('core.spaces')?.api?.getActiveLayer?.();
    if (allowSpace && layerId !== null && layerId !== undefined) {
        const target = { kind: 'space', id: String(layerId) };
        if (!same(target)) result.push({ value: `space:${layerId}`, label: 'This space', title: String(target.id), target });
    }
    for (const entity of listSceneObjects(grid)) {
        const target = { kind: 'object', id: entity.id };
        if (!same(target)) result.push({ value: `object:${entity.id}`, label: sceneObjectLabel(entity), title: entity.id, target });
    }
    return result;
}

export function referenceHostValue(reference, hosts, componentsFor) {
    const objectId = reference?.objectId;
    if (objectId && objectId !== 'self') {
        const host = hosts.find(({ target }) => target?.kind === 'object' && target.id === objectId);
        return host?.value ?? `object:${objectId}`;
    }
    if (reference?.spaceId) {
        return hosts.find(({ target }) => target?.kind === 'space'
            && String(target.id) === String(reference.spaceId))?.value ?? '';
    }
    if (reference?.componentId) {
        return hosts.find(({ target }) => componentsFor(target)
            .some((component) => component.id === reference.componentId))?.value ?? '';
    }
    return '';
}
