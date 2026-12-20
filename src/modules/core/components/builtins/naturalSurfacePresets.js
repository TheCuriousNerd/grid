// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Built-in, asset-free surface recipes. All noise is bounded and unrolled;
// derivatives attenuate fine detail at distance and supply lighting normals.
export const NATURAL_SURFACE_GLSL = `
float gridNaturalHash(vec3 p) {
    p = fract(p * vec3(0.1031, 0.11369, 0.13787));
    p += dot(p, p.yzx + 19.19);
    return fract((p.x + p.y) * p.z);
}
float gridNaturalNoise(vec3 p) {
    vec3 cell = floor(p);
    vec3 t = fract(p);
    t = t * t * (3.0 - 2.0 * t);
    return mix(mix(mix(gridNaturalHash(cell), gridNaturalHash(cell + vec3(1,0,0)), t.x),
                   mix(gridNaturalHash(cell + vec3(0,1,0)), gridNaturalHash(cell + vec3(1,1,0)), t.x), t.y),
               mix(mix(gridNaturalHash(cell + vec3(0,0,1)), gridNaturalHash(cell + vec3(1,0,1)), t.x),
                   mix(gridNaturalHash(cell + vec3(0,1,1)), gridNaturalHash(cell + vec3(1,1,1)), t.x), t.y), t.z);
}
float gridNaturalDetail(vec3 p) {
    float footprint = max(length(fwidth(p)), 0.001);
    float coarse = 1.0 - smoothstep(0.4, 1.2, footprint);
    float medium = 1.0 - smoothstep(0.25, 1.0, footprint * 2.03);
    float fine = 1.0 - smoothstep(0.25, 1.0, footprint * 4.11);
    return mix(0.5, gridNaturalNoise(p), coarse) * 0.57
        + mix(0.5, gridNaturalNoise(p * 2.03 + vec3(7.1,3.2,5.3)), medium) * 0.29
        + mix(0.5, gridNaturalNoise(p * 4.11 + vec3(2.7,9.3,1.6)), fine) * 0.14;
}
float gridNaturalWave(float phase) {
    return sin(phase) * (1.0 - smoothstep(1.0, 3.0, fwidth(phase)));
}
// Integrate a periodic gap over the pixel footprint instead of thresholding
// fract(). Even subpixel planks retain their average coverage when minified.
float gridGapIntegral(float x, float width) {
    return floor(x) * width + min(fract(x), width);
}
float gridFilteredGap(float x, float width, float footprint) {
    float radius = max(footprint, 0.0001) * 0.5;
    return clamp((gridGapIntegral(x + width * 0.5 + radius, width)
        - gridGapIntegral(x + width * 0.5 - radius, width)) / (2.0 * radius), 0.0, 1.0);
}
mat3 gridMineralBasis() {
    // Rotate the noise lattice so it does not line up with primitive faces.
    return mat3(0.00, 0.80, 0.60, -0.80, 0.36, -0.48, -0.60, -0.48, 0.64);
}
// Value + exact spatial gradient. Quintic interpolation makes both first and
// second derivatives continuous at cell boundaries (cubic interpolation does
// not). Keep the older noise recipe unchanged for grass and wood.
float gridMineralHash(vec3 cell) {
    // Integer hashing gives a shared lattice corner exactly the same value
    // from either cell. Floating-point fract hashes can disagree after GPU
    // expression folding, leaving thin discontinuities along cell boundaries.
    uvec3 p = uvec3(ivec3(cell));
    uint h = (p.x * 1597334677u) ^ (p.y * 3812015801u) ^ (p.z * 2798796415u);
    h = (h ^ (h >> 16u)) * 2146121005u;
    h = (h ^ (h >> 15u)) * 2221713035u;
    h ^= h >> 16u;
    return float(h >> 8u) * (1.0 / 16777216.0);
}
vec4 gridMineralNoise(vec3 p) {
    vec3 cell = floor(p), t = fract(p);
    vec3 u = t * t * t * (t * (t * 6.0 - 15.0) + 10.0);
    vec3 du = 30.0 * t * t * (t - 1.0) * (t - 1.0);
    float a = gridMineralHash(cell);
    float b = gridMineralHash(cell + vec3(1,0,0));
    float c = gridMineralHash(cell + vec3(0,1,0));
    float d = gridMineralHash(cell + vec3(1,1,0));
    float e = gridMineralHash(cell + vec3(0,0,1));
    float f = gridMineralHash(cell + vec3(1,0,1));
    float g = gridMineralHash(cell + vec3(0,1,1));
    float h = gridMineralHash(cell + vec3(1,1,1));
    float k1 = b - a, k2 = c - a, k3 = e - a;
    float k4 = a - b - c + d, k5 = a - c - e + g, k6 = a - b - e + f;
    float k7 = -a + b + c - d + e - f - g + h;
    float value = a + k1*u.x + k2*u.y + k3*u.z
        + k4*u.x*u.y + k5*u.y*u.z + k6*u.x*u.z + k7*u.x*u.y*u.z;
    vec3 gradient = du * vec3(k1 + k4*u.y + k6*u.z + k7*u.y*u.z,
        k2 + k4*u.x + k5*u.z + k7*u.x*u.z,
        k3 + k5*u.y + k6*u.x + k7*u.x*u.y);
    return vec4(value, gradient);
}
vec4 gridMineralDetail(vec3 p) {
    float footprint = max(length(fwidth(p)), 0.001);
    vec3 weight = vec3(1.0) - smoothstep(vec3(0.4, 0.25, 0.25), vec3(1.2, 1.0, 1.0),
        footprint * vec3(1.0, 2.03, 4.11));
    weight *= vec3(0.57, 0.29, 0.14);
    vec4 a = gridMineralNoise(p);
    vec4 b = gridMineralNoise(p * 2.03 + vec3(7.1,3.2,5.3));
    vec4 c = gridMineralNoise(p * 4.11 + vec3(2.7,9.3,1.6));
    // Filter weights are pixel footprints, not part of the authored height
    // function. Do not differentiate them: dFdx(fwidth(...)) is undefined.
    return vec4(0.5 + dot(vec3(a.x, b.x, c.x) - 0.5, weight),
        a.yzw * weight.x + b.yzw * (2.03 * weight.y) + c.yzw * (4.11 * weight.z));
}
float gridMineralSmoothSlope(float low, float high, float value) {
    float t = clamp((value - low) / (high - low), 0.0, 1.0);
    return 6.0 * t * (1.0 - t) / (high - low);
}
vec3 gridNaturalNormalGradient(vec3 position, vec3 surfaceNormal, vec2 heightGradient, float strength) {
    vec3 dx = dFdx(position), dy = dFdy(position);
    vec3 acrossX = cross(dy, surfaceNormal), acrossY = cross(surfaceNormal, dx);
    float determinant = dot(dx, acrossX);
    vec3 gradient = sign(determinant) * (heightGradient.x * acrossX + heightGradient.y * acrossY);
    return normalize(abs(determinant) * surfaceNormal - strength * gradient + surfaceNormal * 1e-8);
}
vec3 gridNaturalNormal(vec3 position, vec3 surfaceNormal, float height, float strength) {
    return gridNaturalNormalGradient(position, surfaceNormal, vec2(dFdx(height), dFdy(height)), strength);
}
`;

export const NATURAL_SURFACE_PRESETS = Object.freeze({
    stone: Object.freeze({
        label: 'Stone', palette: ['#98978c', '#666961'], body: '', analyticGradient: true,
        surfaceBody: `
vec3 mineral = gridMineralBasis() * gridLocalPosition;
vec4 strataSample = gridMineralDetail(mineral * vec3(3.0, 8.0, 3.0));
vec4 grainSample = gridMineralDetail(mineral * 26.0);
vec4 crystalSample = gridMineralDetail(mineral * 83.0);
float strata = strataSample.x, grain = grainSample.x, crystals = crystalSample.x;
float inclusions = smoothstep(0.52, 0.7, crystals);
gridSurfaceColor = mix(gridColorA, gridColorB, 0.2 + strata * 0.2 + grain * 0.5);
gridSurfaceColor *= 0.58 + grain * 0.8 + inclusions * 0.35;
gridSurfaceGradient = transpose(gridMineralBasis()) * (strataSample.yzw * vec3(3.0, 8.0, 3.0) * 0.003
    + grainSample.yzw * (26.0 * 0.008) + crystalSample.yzw * (83.0 * 0.001));`
    }),
    dirt: Object.freeze({
        label: 'Dirt / soil', palette: ['#806044', '#493a2b'], body: '', analyticGradient: true,
        surfaceBody: `
vec3 soil = gridMineralBasis() * gridLocalPosition;
vec4 earthSample = gridMineralDetail(soil * 5.0);
vec4 aggregateSample = gridMineralDetail(soil * 24.0);
vec4 gritSample = gridMineralDetail(soil * 95.0);
float earth = earthSample.x, aggregate = aggregateSample.x, grit = gritSample.x;
float pebbles = smoothstep(0.57, 0.72, aggregate);
gridSurfaceColor = mix(gridColorA, gridColorB, 0.25 + earth * 0.3 + grit * 0.25);
gridSurfaceColor *= 0.8 + aggregate * 0.24 + pebbles * 0.22 + grit * 0.12;
gridSurfaceGradient = transpose(gridMineralBasis()) * (aggregateSample.yzw * 24.0
    * (0.006 + gridMineralSmoothSlope(0.57, 0.72, aggregate) * 0.002)
    + gritSample.yzw * (95.0 * 0.0015));`
    }),
    grass: Object.freeze({
        label: 'Grass ground cover', palette: ['#648b35', '#244b25'], body: '',
        surfaceBody: `
float patches = gridNaturalDetail(gridLocalPosition * 6.0);
float blades = gridNaturalDetail(gridLocalPosition * vec3(65.0, 18.0, 22.0));
gridSurfaceColor = mix(gridColorA, gridColorB, patches * 0.65 + blades * 0.35);
gridSurfaceColor *= 0.75 + smoothstep(0.3, 0.7, blades) * 0.45;
gridSurfaceHeight = blades * 0.026;`
    }),
    water: Object.freeze({
        label: 'Water ripples', palette: ['#164b51', '#4e8e94'], body: '',
        // A procedural sky sheen, not a reflection of scene objects. Real
        // lights still supply specular highlights through the PBR material.
        lightingBody: `
vec3 waterView = normalize(vViewPosition);
vec3 reflected = inverseTransformDirection(reflect(-waterView, normal), viewMatrix);
float facing = clamp(dot(normal, waterView), 0.0, 1.0);
float fresnel = 0.02 + 0.98 * pow(1.0 - facing, 5.0);
vec3 sky = mix(vec3(1.24, 1.44, 1.54), vec3(0.24, 0.50, 0.76), smoothstep(0.0, 0.8, reflected.y));
sky = mix(gridColorA * 0.4, sky, smoothstep(-0.15, 0.12, reflected.y));
outgoingLight = mix(outgoingLight, sky, fresnel * clamp(gridIntensity, 0.0, 1.0));`,
        surfaceBody: `
vec2 flow = gridLocalPosition.xz;
float swell = gridNaturalWave(dot(flow, vec2(7.0, 2.5)) - gridTime * 1.1);
float crossWave = gridNaturalWave(dot(flow, vec2(-3.8, 12.0)) - gridTime * 1.5);
float ripple = gridNaturalWave(dot(flow, vec2(21.0, 15.0)) - gridTime * 2.3
    + 0.7 * sin(dot(flow, vec2(2.0, -3.0)) + gridTime * 0.3));
float fineRipple = gridNaturalWave(dot(flow, vec2(-32.0, 19.0)) - gridTime * 2.7);
gridSurfaceColor = mix(gridColorA, gridColorB, 0.16 + swell * 0.025 + crossWave * 0.015);
gridSurfaceHeight = swell * 0.045 + crossWave * 0.025 + ripple * 0.008 + fineRipple * 0.003;`
    }),
    wood: Object.freeze({
        label: 'Wood grain', palette: ['#bd874b', '#684023'], body: '',
        surfaceBody: `
vec3 grainPosition = gridLocalPosition * vec3(7.0, 7.0, 0.8);
float warp = gridNaturalDetail(grainPosition);
float phase = gridLocalPosition.x * 65.0 + warp * 12.0;
float grain = (0.5 + 0.5 * sin(phase)) * (1.0 - smoothstep(1.0, 5.0, fwidth(phase)));
float pores = gridNaturalDetail(gridLocalPosition * vec3(40.0, 40.0, 2.0));
gridSurfaceColor = mix(gridColorA, gridColorB, grain * 0.55 + pores * 0.25);
gridSurfaceHeight = grain * 0.006 + pores * 0.008;`
    }),
    floorboards: Object.freeze({
        label: 'Wood floorboards', palette: ['#bd874b', '#684023'], body: '',
        surfaceBody: `
vec2 boardLayout = gridUv * gridScale * vec2(1.5, 6.0);
vec2 continuousLayout = boardLayout;
vec2 footprint = max(fwidth(boardLayout), vec2(0.0001));
boardLayout.x += mod(floor(boardLayout.y), 2.0) * 0.5;
vec2 board = floor(boardLayout);
float seed = gridNaturalHash(vec3(board, 2.0));
float resolved = 1.0 - smoothstep(0.15, 0.7, max(footprint.x, footprint.y));
float longGap = gridFilteredGap(boardLayout.y, 0.025, footprint.y);
float endGap = gridFilteredGap(boardLayout.x, 0.006, footprint.x);
// A row footprint can span both stagger offsets. Blend to their average.
float otherEndGap = gridFilteredGap(boardLayout.x + 0.5, 0.006, footprint.x);
endGap = mix((endGap + otherEndGap) * 0.5, endGap, resolved);
float boardFace = (1.0 - longGap) * (1.0 - endGap);
// Continuous grain avoids derivative spikes from floor/fract or hashed IDs.
float warp = gridNaturalDetail(vec3(continuousLayout.x * 1.4, continuousLayout.y * 0.7, 3.0));
float phase = continuousLayout.y * 19.0 + warp * 9.0;
float grain = 0.5 + 0.5 * gridNaturalWave(phase);
float pores = gridNaturalDetail(vec3(continuousLayout * vec2(1.5, 32.0), 7.0));
gridSurfaceColor = mix(gridColorA, gridColorB, grain * 0.42 + pores * 0.2);
gridSurfaceColor *= (1.0 + (seed - 0.5) * 0.18 * resolved) * mix(0.35, 1.0, boardFace);
// Seams are coverage, not a height step: differentiating them produces
// unstable specular needles at grazing angles and subpixel distances.
gridSurfaceHeight = grain * 0.002 + pores * 0.001;`
    })
});
