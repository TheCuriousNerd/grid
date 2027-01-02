// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.

/**
 * Drawings and canvas text share one plane, and equal depths flicker as a 3D
 * camera moves. Each kind is pulled a fixed step toward the camera so the
 * winner is always the same: fills cover the floor, ink covers fills, and
 * words cover both.
 */
const step = steps => Object.freeze({
    polygonOffset: true, polygonOffsetFactor: -steps, polygonOffsetUnits: -steps
});

export const FILL_DEPTH = step(1);
export const INK_DEPTH = step(2);
export const TEXT_DEPTH = step(3);
