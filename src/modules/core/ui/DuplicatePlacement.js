// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { Box3 } from 'three';

function worldBounds(entity) {
    const mesh = entity.mesh;
    if (!mesh?.isObject3D || !mesh.visible) return null;
    mesh.updateWorldMatrix(true, false);
    const box = new Box3().setFromObject(mesh);
    const { min, max } = box;
    if (box.isEmpty() || ![min.x, min.y, min.z, max.x, max.y, max.z].every(Number.isFinite)) return null;
    return box;
}

// Menu and keyboard commands move along +X or equally along +X and +Z.
// Keep the usual step when clear. Sweep one box for the whole group so the
// copies keep their relative poses and a large selection needs only one scan.
export function duplicatePlacement(targets, entities, activeIds, preferred) {
    const group = new Box3();
    const sourceIds = new Set();
    for (const target of targets) {
        sourceIds.add(target.id);
        const box = worldBounds(target);
        if (box) group.union(box);
    }
    if (group.isEmpty()) return preferred;

    const diagonal = preferred.z > 0;
    const gap = 0.1;
    const { min, max } = group;
    // Each obstacle rules out one interval of travel. On a diagonal the
    // X and Z intervals must overlap at the same distance to block a copy.
    const blocked = [];
    function block(box) {
        let start = box.min.x - max.x - gap;
        let end = box.max.x - min.x + gap;
        if (diagonal) {
            start = Math.max(start, box.min.z - max.z - gap);
            end = Math.min(end, box.max.z - min.z + gap);
        } else if (box.max.z < min.z || box.min.z > max.z) return;
        if (start < end && end > preferred.x) blocked.push([start, end]);
    }
    block(group);
    for (const entity of entities) {
        if (sourceIds.has(entity.id) || entity.type === 'core:avatar'
            || (activeIds instanceof Set && !activeIds.has(entity.id))) continue;
        const box = worldBounds(entity);
        if (!box) continue;
        // Resting on a floor or tabletop is allowed. Coplanar flat objects
        // still occupy their footprint.
        const coplanar = min.y === max.y && box.min.y === box.max.y && min.y === box.min.y;
        if (!coplanar && (box.max.y <= min.y + 1e-6 || box.min.y >= max.y - 1e-6)) continue;
        block(box);
    }
    let distance = preferred.x;
    for (const [start, end] of blocked.sort((a, b) => a[0] - b[0])) {
        if (start >= distance) break;
        distance = Math.max(distance, end);
    }
    return { x: distance, y: 0, z: diagonal ? distance : 0 };
}
