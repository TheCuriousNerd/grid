// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
const MATERIAL_SURFACE_ORIGINAL = Symbol.for('grid.materialSurface.original');
const BASE_VISUAL_REPLACEMENT = Symbol.for('grid.baseVisual.replacement');

export function unwrapMaterialSurfaceOriginal(material) {
    let current = material;
    while (current?.[MATERIAL_SURFACE_ORIGINAL]) {
        current = current[MATERIAL_SURFACE_ORIGINAL];
    }
    return current;
}

function belongsToComponentVisual(object, boundary) {
    let current = object;
    while (current && current !== boundary) {
        if (current.userData?.materialSurfaceIgnore || current.userData?.componentId) return true;
        current = current.parent;
    }
    return false;
}

/**
 * Capture the materials that make up an object's authored base visual.
 *
 * Component-owned subtrees are deliberately excluded so one appearance
 * component cannot hide another. Material / Surface wrappers are unwrapped
 * to the stable source material so replacement continues to work while that
 * component reconciles its temporary clones.
 */
export function captureBaseVisualMaterials(object) {
    const materials = [];
    object?.traverse?.((child) => {
        if (!child.isMesh || !child.material || belongsToComponentVisual(child, object)) return;
        const candidates = Array.isArray(child.material) ? child.material : [child.material];
        for (const candidate of candidates) {
            const material = unwrapMaterialSurfaceOriginal(candidate);
            if (material) materials.push(material);
        }
    });
    return [...new Set(materials)].map((material) => ({ material, claimed: false }));
}

/**
 * Add or remove this runtime's replacement claim.
 *
 * Claims live on the material through a global symbol so independent Model
 * and Media Screen runtimes, including overlapping hot-reload generations,
 * cannot restore a shared base visual while another owner still needs it
 * hidden. The final release restores the exact visibility from before the
 * first claim.
 */
export function setBaseVisualReplacement(entries, enabled) {
    for (const entry of entries || []) {
        const material = entry?.material;
        if (!material) continue;

        if (enabled && !entry.claimed) {
            let state = material[BASE_VISUAL_REPLACEMENT];
            if (!state?.claims || !(state.claims instanceof Set)) {
                state = { visible: material.visible, claims: new Set() };
                material[BASE_VISUAL_REPLACEMENT] = state;
            }
            state.claims.add(entry);
            entry.claimed = true;
            material.visible = false;
            continue;
        }

        if (!enabled && entry.claimed) {
            const state = material[BASE_VISUAL_REPLACEMENT];
            state?.claims?.delete?.(entry);
            entry.claimed = false;
            if (state?.claims?.size === 0) {
                material.visible = state.visible;
                delete material[BASE_VISUAL_REPLACEMENT];
            }
        }
    }
}
