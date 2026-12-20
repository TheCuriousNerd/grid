// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Shared sky/ground transition for atmosphere and celestial discs. Evaluate per
// viewing ray, not per body center, so large discs pass smoothly through it.
export const SKY_HORIZON_DEPTH = 0.13;
export function skyHorizonVisibility(y) {
    const t=Math.max(0,Math.min(1,-y/SKY_HORIZON_DEPTH));
    return 1-t*t*(3-2*t);
}
export const SKY_HORIZON_GLSL = `
float gridHorizonVisibility(float rayY) {
    return 1.-smoothstep(0.,${SKY_HORIZON_DEPTH},-rayY);
}
`;
