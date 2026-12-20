// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { NATURAL_SURFACE_PRESETS } from './naturalSurfacePresets.js';

// Bundled, texture-free material programs. No authored source, asset lookup,
// framebuffer sampling, or extra render pass is needed. Object-space patterns
// stay attached to moving objects; the energy grid follows the mesh's UVs.
export const PROCEDURAL_SURFACE_PRESETS = Object.freeze({
    ...NATURAL_SURFACE_PRESETS,
    marble: Object.freeze({
        label: 'Procedural marble',
        body: `
vec3 gridP = gridLocalPosition * 3.0;
float gridWarp = sin(gridP.y * 1.7 + sin(gridP.z * 1.3))
    + 0.5 * sin(gridP.z * 3.1 + gridP.x * 0.7);
float gridPhase = gridP.x * 3.0 + gridWarp * 2.5 + gridTime * 0.15;
float gridVeinDistance = abs(sin(gridPhase));
float gridAA = max(fwidth(gridPhase), 0.002);
float gridVein = 1.0 - smoothstep(0.06, 0.16 + gridAA, gridVeinDistance);
vec3 gridStone = mix(gridColorA, gridColorB, gridVein);
outgoingLight = mix(outgoingLight, outgoingLight * gridStone, clamp(gridIntensity, 0.0, 1.0));`
    }),
    contours: Object.freeze({
        label: 'Topographic contours',
        body: `
vec3 gridP = gridLocalPosition * 3.0;
float gridHeight = gridP.y + sin(gridP.x * 1.5 + gridTime * 0.2) * 0.65
    + cos(gridP.z * 1.8 + sin(gridP.x)) * 0.45;
float gridPhase = gridHeight * 6.0;
float gridDistance = abs(sin(gridPhase));
float gridAA = max(fwidth(gridPhase), 0.002);
float gridLine = 1.0 - smoothstep(0.04, 0.12 + gridAA, gridDistance);
vec3 gridContour = outgoingLight * gridColorA + gridColorB * gridLine * 0.8;
outgoingLight = mix(outgoingLight, gridContour, clamp(gridIntensity, 0.0, 1.0));`
    }),
    'energy-grid': Object.freeze({
        label: 'Energy grid',
        body: `
vec2 gridCell = gridUv * gridScale * 12.0;
vec2 gridAA = max(fwidth(gridCell), vec2(0.001));
vec2 gridEdge = abs(fract(gridCell - 0.5) - 0.5);
vec2 gridStroke = 1.0 - smoothstep(vec2(0.025), vec2(0.025) + gridAA, gridEdge);
float gridLine = max(gridStroke.x, gridStroke.y);
float gridTravel = 0.5 + 0.5 * sin((gridUv.x + gridUv.y) * 10.0 - gridTime * 2.0);
vec3 gridLattice = outgoingLight * gridColorA
    + gridColorB * gridLine * (0.35 + gridTravel * 1.4);
outgoingLight = mix(outgoingLight, gridLattice, clamp(gridIntensity, 0.0, 1.0));`
    }),
    plasma: Object.freeze({
        label: 'Flowing plasma',
        body: `
vec3 gridP = gridLocalPosition * 4.0;
float gridField = sin(gridP.x + sin(gridP.y * 1.3 + gridTime * 0.6))
    + sin(gridP.y + sin(gridP.z * 1.4 - gridTime * 0.5))
    + sin(gridP.z + sin(gridP.x * 1.2 + gridTime * 0.4));
float gridBlend = smoothstep(-2.5, 2.5, gridField);
vec3 gridFlow = mix(gridColorA, gridColorB, gridBlend);
float gridRibbon = pow(max(0.0, 1.0 - abs(gridField) * 0.65), 4.0);
vec3 gridPlasma = outgoingLight * gridFlow + gridFlow * (0.2 + gridRibbon * 1.2);
outgoingLight = mix(outgoingLight, gridPlasma, clamp(gridIntensity, 0.0, 1.0));`
    })
});
