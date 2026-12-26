// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.

// Every route that puts items in front of the user — computer files, pasted
// files, stored Inventory items, Local Files and Prefabs — shares this layout,
// so a group looks the same wherever it came from.
export const BATCH_PLACEMENT_SPACING = 1.2;
export const BATCH_PLACEMENT_COLUMNS = 4;

function placementAxes(grid) {
    const pose = grid?.modules?.get?.('core.scene')?.api
        ?.getPlacementPose?.({ distance: 3, minY: 0.5 });
    const yaw = Number(pose?.rotation?.y ?? NaN);
    // Flatland's screen axes are the world axes whichever way the player is
    // turned, so a row there keeps running along world X.
    if (!Number.isFinite(yaw) || pose?.source === 'flatland-player') {
        return { right: { x: 1, z: 0 }, next: { x: 0, z: 1 }, centered: false };
    }
    // `yaw` turns an object toward the viewer: its +X is the viewer's right,
    // and later rows recede instead of walking back over the viewer.
    return {
        right: { x: Math.cos(yaw), z: -Math.sin(yaw) },
        next: { x: -Math.sin(yaw), z: -Math.cos(yaw) },
        centered: true
    };
}

function placedPositions(grid) {
    const entities = grid?.modules?.get?.('core.entities')?.api?.getAll?.();
    if (!entities) return [];
    const activeIds = grid.modules.get('core.spaces')?.api?.getActiveEntityIds?.();
    const positions = [];
    for (const entity of entities) {
        if (!entity?.position || entity.type === 'core:avatar') continue;
        if (activeIds instanceof Set && !activeIds.has(entity.id)
            && !entity.data?.transient) continue;
        positions.push(entity.position);
    }
    return positions;
}

/**
 * World positions for `count` items placed together around `base`: rows of
 * four across the viewer's sight line. If something already stands on one of
 * those spots the whole group moves aside together, so placing twice without
 * moving never stacks two objects on one point.
 */
export function planBatchPlacement(grid, base, count = 1, { multiplier } = {}) {
    const total = Math.max(0, Math.floor(Number(count) || 0));
    if (!total) return [];
    const origin = { x: base?.x ?? 0, y: base?.y ?? 1, z: base?.z ?? 0 };
    const scale = Number(multiplier
        ?? grid?.modules?.get?.('core.scene')?.api?.getPlacementScaleMultiplier?.());
    const spacing = BATCH_PLACEMENT_SPACING * (Number.isFinite(scale) && scale > 0 ? scale : 1);
    const { right, next, centered } = placementAxes(grid);
    const columns = Math.min(total, BATCH_PLACEMENT_COLUMNS);
    const middle = centered ? (columns - 1) / 2 : 0;

    const layout = (shiftColumn, shiftRow) => Array.from({ length: total }, (_, index) => {
        const across = (index % BATCH_PLACEMENT_COLUMNS - middle + shiftColumn) * spacing;
        const along = (Math.floor(index / BATCH_PLACEMENT_COLUMNS) + shiftRow) * spacing;
        return {
            x: origin.x + right.x * across + next.x * along,
            y: origin.y,
            z: origin.z + right.z * across + next.z * along
        };
    });

    const occupied = placedPositions(grid).filter((position) =>
        Math.abs(position.y - origin.y) < spacing);
    const isFree = (spots) => spots.every((spot) => occupied.every((position) =>
        Math.hypot(position.x - spot.x, position.y - spot.y, position.z - spot.z)
            >= spacing * 0.75));
    // Nearest sideways gap first, then a row further along. Half steps let an
    // even-sized group sit flush beside an odd one.
    const maxShift = Math.max(2, columns);
    // One item can block at most two rows, so this many always reaches a free
    // one however crowded the spot is.
    const groupRows = Math.ceil(total / BATCH_PLACEMENT_COLUMNS);
    const lastRow = occupied.length * (groupRows + 1);
    for (let row = 0; row <= lastRow; row++) {
        for (let step = 0; step <= maxShift; step += 0.5) {
            for (const shift of step ? [step, -step] : [0]) {
                const spots = layout(shift, row);
                if (isFree(spots)) return spots;
            }
        }
    }
    return layout(0, 0);
}
