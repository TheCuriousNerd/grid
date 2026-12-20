// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { indexRenderMaterialSlots, selectRenderMaterialSlots } from '../../scene/RenderFeatureManager.js';

/**
 * The shared "which materials does this component touch" control.
 *
 * Mesh Renderer, Reflection Probe, Shader Material and Material / Surface all
 * target materials by slot, so they share one field shape and one runtime
 * option key. The editor fills the dropdown from whatever the component's
 * `getEditorState()` publishes as `slots`, so each component offers the slots
 * that actually exist on its own object.
 */
export const MATERIAL_SLOTS_FIELD = Object.freeze({
    type: 'list',
    label: 'Material slots',
    description: 'Leave empty to affect every material on the object.',
    itemLabel: 'Slot',
    addLabel: '+ Add material slot',
    maxItems: 64,
    items: {
        type: 'string',
        editor: 'runtime-enum',
        runtimeOptions: 'slots',
        label: 'Slot'
    }
});

/**
 * The slots a component should publish for its own picker. Slots already owned
 * by another component's imported subtree are excluded, matching the boundary
 * `objectMeshes()` draws for the rendering family.
 */
export function publishMaterialSlots(root, { includeComponentOwned = false } = {}) {
    return indexRenderMaterialSlots(root)
        .filter((slot) => includeComponentOwned || !slot.node.userData?.componentId)
        .map((slot) => ({ id: slot.id, label: slot.label }));
}

/**
 * Resolve a saved selector list into the exact (mesh, materialIndex) pairs it
 * addresses. An empty list means every material, which is what every one of
 * these components did before slot targeting existed.
 */
export function resolveMaterialSlotTargets(root, selectors) {
    const rules = Array.isArray(selectors) ? selectors.filter(Boolean) : [];
    if (!rules.length) return null;
    const targets = new Map();
    for (const slot of selectRenderMaterialSlots(root, rules)) {
        if (!targets.has(slot.node)) targets.set(slot.node, new Set());
        targets.get(slot.node).add(slot.materialIndex);
    }
    return targets;
}
