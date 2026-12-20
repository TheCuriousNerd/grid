// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { createStableId } from '../components/ComponentRegistry.js';

export function emptyObjectHelperData() {
    return { components: [{ id: createStableId(), type: 'empty-helper', version: 1, enabled: true,
        properties: { style: 'axes', size: 0.2, color: '#67d8ef', showGizmo: true } }] };
}

/**
 * Built-in objects exposed by Grid's creation surfaces.
 *
 * Keeping this catalog separate from either UI lets the Objects library and
 * the world context menu stay aligned while leaving room for future sections.
 */
export const EMPTY_OBJECT_LIBRARY_ITEM = Object.freeze({
    label: 'Empty Object',
    icon: 'grid:move',
    type: 'core:group',
    description: 'Transform-only object for parenting and components'
});

export const SHAPE_OBJECT_LIBRARY_ITEMS = Object.freeze([
    Object.freeze({
        label: 'Cube',
        icon: 'grid:cube',
        type: 'core:cube',
        description: 'Six-sided box'
    }),
    Object.freeze({
        label: 'Sphere',
        icon: 'grid:sphere',
        type: 'core:sphere',
        description: 'Round solid'
    }),
    Object.freeze({
        label: 'Pyramid',
        icon: 'grid:cone',
        type: 'core:pyramid',
        description: 'Four-sided point'
    }),
    Object.freeze({
        label: 'Cylinder',
        icon: 'grid:cylinder',
        type: 'core:cylinder',
        description: 'Round column'
    }),
    Object.freeze({
        label: 'Plane',
        icon: 'grid:plane',
        type: 'core:plane',
        description: 'Flat surface'
    }),
    Object.freeze({
        label: 'Capsule',
        icon: 'grid:capsule',
        type: 'core:capsule',
        description: 'Rounded cylinder'
    }),
    Object.freeze({
        label: 'Torus',
        icon: 'grid:torus',
        type: 'core:torus',
        description: 'Ring shape'
    })
]);

export const BASIC_OBJECT_LIBRARY_ITEMS = Object.freeze([
    ...SHAPE_OBJECT_LIBRARY_ITEMS,
    EMPTY_OBJECT_LIBRARY_ITEM
]);
