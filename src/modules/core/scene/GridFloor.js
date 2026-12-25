// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';

export const DEFAULT_GRID_FLOOR = Object.freeze({ floorEnabled: true, infinite: false, size: 100, tileCount: 100, circular: false });
export const MIN_SCENE_GRID_SIZE = 1;
export const MAX_SCENE_GRID_SIZE = 10000;
export const MIN_SCENE_GRID_TILES = 1;
export const MAX_SCENE_GRID_TILES = 500;

function bounded(value, fallback, min, max) {
    const number = typeof value === 'string' && value.trim() === '' ? NaN : Number(value);
    return Number.isFinite(number) ? THREE.MathUtils.clamp(number, min, max) : fallback;
}

// Layer presentation toggles do not affect the footprint; floorEnabled disables it.
export function normalizeGridFloor(value = {}) {
    return {
        floorEnabled: value?.floorEnabled !== false,
        size: bounded(value?.size, DEFAULT_GRID_FLOOR.size, MIN_SCENE_GRID_SIZE, MAX_SCENE_GRID_SIZE),
        tileCount: Math.round(bounded(value?.tileCount, DEFAULT_GRID_FLOOR.tileCount,
            MIN_SCENE_GRID_TILES, MAX_SCENE_GRID_TILES)),
        infinite: value?.infinite === true,
        circular: value?.infinite !== true && value?.circular === true
    };
}

export function gridFloorSegments(floor) {
    return Math.max(48, Math.min(256, floor.tileCount * 2));
}

export function gridFloorKey(value) {
    const floor = normalizeGridFloor(value);
    if (floor.infinite) return 'infinite';
    return floor.circular ? `${floor.size}:true:${gridFloorSegments(floor)}` : `${floor.size}:false`;
}

export function createGridFloorGeometry(value) {
    const floor = normalizeGridFloor(value);
    if (floor.infinite) {
        // Subdivide near the camera to retain UV precision across the large patch.
        const span = 65536;
        const geometry = new THREE.PlaneGeometry(span, span, 32, 32);
        const { position, uv } = geometry.attributes;
        for (let i = 0; i < position.count; i++) {
            const x = position.getX(i) ** 3 / (span / 2) ** 2;
            const y = position.getY(i) ** 3 / (span / 2) ** 2;
            position.setXY(i, x, y);
            uv.setXY(i, x / floor.size + 0.5, y / floor.size + 0.5);
        }
        return geometry;
    }
    return floor.circular
        ? new THREE.CircleGeometry(floor.size / 2, gridFloorSegments(floor))
        : new THREE.PlaneGeometry(floor.size, floor.size);
}

export function gridFloorContains(value, x, z) {
    const floor = normalizeGridFloor(value);
    const radius = floor.size / 2;
    if (!floor.floorEnabled) return false;
    if (!Number.isFinite(x) || !Number.isFinite(z)) return false;
    if (floor.infinite) return true;
    if (!floor.circular) return Math.abs(x) <= radius && Math.abs(z) <= radius;
    // Match the rendered polygon, including the small gaps between a circle's
    // ideal arc and its actual edge segments.
    const angleStep = 2 * Math.PI / gridFloorSegments(floor);
    const angle = ((Math.atan2(-z, x) % angleStep) + angleStep) % angleStep;
    const extent = radius * Math.cos(angleStep / 2) / Math.cos(angle - angleStep / 2);
    return Math.hypot(x, z) <= extent + 1e-7;
}

export function createGridFloorShape(value) {
    const floor = normalizeGridFloor(value);
    if (floor.infinite) return { type: 'grid-slab', halfHeight: 0.05 };
    if (!floor.circular) {
        return { type: 'box', halfExtents: { x: floor.size / 2, y: 0.05, z: floor.size / 2 } };
    }
    // Close the thin slab below y=0. An open triangle fan would incorrectly
    // classify points beneath it as inside a volume in the spatial queries.
    const geometry = createGridFloorGeometry(floor);
    const positions = geometry.getAttribute('position');
    const segments = gridFloorSegments(floor);
    const vertices = [];
    const indices = [];
    for (const y of [0.05, -0.05]) {
        for (let index = 0; index <= segments; index++) {
            vertices.push(positions.getX(index), y, -positions.getY(index));
        }
    }
    const bottom = segments + 1;
    for (let index = 1; index <= segments; index++) {
        const next = index === segments ? 1 : index + 1;
        indices.push(0, index, next, bottom, bottom + next, bottom + index,
            index, bottom + index, bottom + next, index, bottom + next, next);
    }
    geometry.dispose();
    return { type: 'mesh', static: true, vertices, indices };
}
