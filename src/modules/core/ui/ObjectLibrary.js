/**
 * Built-in objects exposed by Grid's creation surfaces.
 *
 * Keeping this catalog separate from either UI lets the Objects library and
 * the world context menu stay aligned while leaving room for future sections.
 */
export const BASIC_OBJECT_LIBRARY_ITEMS = Object.freeze([
    Object.freeze({
        label: 'Cube',
        icon: '⬛',
        type: 'core:cube',
        description: 'Six-sided box'
    }),
    Object.freeze({
        label: 'Sphere',
        icon: '⚪',
        type: 'core:sphere',
        description: 'Round solid'
    }),
    Object.freeze({
        label: 'Pyramid',
        icon: '🔺',
        type: 'core:pyramid',
        description: 'Four-sided point'
    }),
    Object.freeze({
        label: 'Cylinder',
        icon: '🛢️',
        type: 'core:cylinder',
        description: 'Round column'
    }),
    Object.freeze({
        label: 'Plane',
        icon: '⬜',
        type: 'core:plane',
        description: 'Flat surface'
    }),
    Object.freeze({
        label: 'Capsule',
        icon: '💊',
        type: 'core:capsule',
        description: 'Rounded cylinder'
    }),
    Object.freeze({
        label: 'Torus',
        icon: '🍩',
        type: 'core:torus',
        description: 'Ring shape'
    })
]);
