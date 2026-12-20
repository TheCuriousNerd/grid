// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { splitSerializedColor } from '../../../../core/color.js';
import { GRADIENT_MAX_STOPS, sanitizeGradient } from '../PropertyValues.js';

export const SKY_PALETTE_DEFAULTS = Object.freeze({
    skyColorMode: 'natural',
    skyGradient: Object.freeze([
        Object.freeze({ t: 0, color: '#b8d3ee' }),
        Object.freeze({ t: 0.35, color: '#6199d6' }),
        Object.freeze({ t: 1, color: '#3c79bf' })
    ]),
    skyGradientHeight: 90,
    skyFullSphere: false,
    skyLowerOverlay: false,
    skyLowerColor: '#15171d',
    skyLowerOpacity: 1,
    skyLowerFeather: 7.5,
    skyCloudColorMode: 'natural',
    skyCloudLitColor: '#ffffff',
    skyCloudShadowColor: '#425063'
});
const finite = (value, fallback, min, max) => value != null && Number.isFinite(Number(value))
    ? THREE.MathUtils.clamp(Number(value), min, max) : fallback;

export function skyPaletteConfiguration(properties = {}) {
    const stops = sanitizeGradient(properties.skyGradient ?? SKY_PALETTE_DEFAULTS.skyGradient)
        .slice(0, GRADIENT_MAX_STOPS);
    return {
        fullSphere: properties.skyFullSphere === true,
        gradientEnabled: properties.skyColorMode === 'gradient' && stops.length > 0,
        gradient: stops.map(stop => {
            const { rgb, alpha } = splitSerializedColor(stop.color);
            return { t: stop.t, color: [...new THREE.Color(rgb).toArray(), alpha] };
        }),
        gradientHeight: finite(properties.skyGradientHeight, 90, 1, 90) * Math.PI / 180,
        lowerOverlay: properties.skyLowerOverlay === true,
        lowerColor: new THREE.Color(splitSerializedColor(properties.skyLowerColor, '#15171d').rgb).toArray(),
        lowerOpacity: finite(properties.skyLowerOpacity, 1, 0, 1),
        lowerDepth: Math.sin(finite(properties.skyLowerFeather, 7.5, 0, 90) * Math.PI / 180),
        cloudColorsEnabled: properties.skyCloudColorMode === 'custom',
        cloudLitColor: new THREE.Color(splitSerializedColor(properties.skyCloudLitColor, '#ffffff').rgb).toArray(),
        cloudShadowColor: new THREE.Color(splitSerializedColor(properties.skyCloudShadowColor, '#425063').rgb).toArray()
    };
}

// Blend in linear light, identically on the CPU and GPU. Stop alpha lets the
// animated natural atmosphere show through; these colors do not retint lights.
export function sampleSkyGradient(y, palette) {
    const stops = palette.gradient;
    const t = THREE.MathUtils.clamp(Math.asin(THREE.MathUtils.clamp(y, 0, 1)) / palette.gradientHeight, 0, 1);
    let previous = stops[0];
    if (t <= previous.t) return previous.color;
    for (let i = 1; i < stops.length; i++) {
        const next = stops[i];
        if (t <= next.t) {
            const u = THREE.MathUtils.clamp((t - previous.t) / Math.max(next.t - previous.t, 0.000001), 0, 1);
            return previous.color.map((value, c) => THREE.MathUtils.lerp(value, next.color[c], u));
        }
        previous = next;
    }
    return previous.color;
}
export function applySkyGradient(color, y, palette) {
    if (!palette?.gradientEnabled) return color;
    const rgba = sampleSkyGradient(y, palette);
    return color.map((value, c) => THREE.MathUtils.lerp(value, rgba[c], rgba[3]));
}
export function applySkyLowerOverlay(color, y, palette) {
    if (!palette?.lowerOverlay) return color;
    const mask = palette.lowerDepth > 0
        ? THREE.MathUtils.smoothstep(-y, 0, palette.lowerDepth) : Number(y < 0);
    return color.map((value, c) => THREE.MathUtils.lerp(value, palette.lowerColor[c], mask * palette.lowerOpacity));
}

export function createSkyPaletteUniforms() {
    return {
        skyFullSphere: { value: 0 }, skyGradientEnabled: { value: 0 },
        skyGradientCount: { value: 0 }, skyGradientHeight: { value: Math.PI / 2 },
        skyGradientPositions: { value: new Float32Array(GRADIENT_MAX_STOPS) },
        skyGradientColors: { value: Array.from({ length: GRADIENT_MAX_STOPS }, () => new THREE.Vector4()) },
        skyLowerOverlay: { value: 0 }, skyLowerColor: { value: new THREE.Color() },
        skyLowerOpacity: { value: 1 }, skyLowerDepth: { value: 0.13 },
        skyCloudColorsEnabled: { value: 0 },
        skyCloudLitColor: { value: new THREE.Color() }, skyCloudShadowColor: { value: new THREE.Color() }
    };
}
export function updateSkyPaletteUniforms(uniforms, palette = skyPaletteConfiguration()) {
    uniforms.skyFullSphere.value = Number(palette.fullSphere);
    uniforms.skyGradientEnabled.value = Number(palette.gradientEnabled);
    uniforms.skyGradientCount.value = palette.gradient.length;
    uniforms.skyGradientHeight.value = palette.gradientHeight;
    palette.gradient.forEach((stop, index) => {
        uniforms.skyGradientPositions.value[index] = stop.t;
        uniforms.skyGradientColors.value[index].fromArray(stop.color);
    });
    uniforms.skyLowerOverlay.value = Number(palette.lowerOverlay);
    uniforms.skyLowerColor.value.fromArray(palette.lowerColor);
    uniforms.skyLowerOpacity.value = palette.lowerOpacity;
    uniforms.skyLowerDepth.value = palette.lowerDepth;
    uniforms.skyCloudColorsEnabled.value = Number(palette.cloudColorsEnabled);
    uniforms.skyCloudLitColor.value.fromArray(palette.cloudLitColor);
    uniforms.skyCloudShadowColor.value.fromArray(palette.cloudShadowColor);
}
export const SKY_PALETTE_GLSL = `
    uniform float skyFullSphere, skyGradientEnabled, skyGradientHeight;
    uniform int skyGradientCount;
    uniform float skyGradientPositions[${GRADIENT_MAX_STOPS}];
    uniform vec4 skyGradientColors[${GRADIENT_MAX_STOPS}];
    uniform float skyLowerOverlay, skyLowerOpacity, skyLowerDepth;
    uniform vec3 skyLowerColor;
    uniform float skyCloudColorsEnabled;
    uniform vec3 skyCloudLitColor, skyCloudShadowColor;
    vec3 gridSkyGradient(vec3 natural, float y) {
        if (skyGradientEnabled < .5 || skyGradientCount == 0) return natural;
        float t = clamp(asin(clamp(y, 0., 1.)) / skyGradientHeight, 0., 1.);
        vec4 color = skyGradientColors[0];
        float previous = skyGradientPositions[0];
        if (t > previous) {
            for (int i = 1; i < ${GRADIENT_MAX_STOPS}; i++) {
                if (i >= skyGradientCount) break;
                float next = skyGradientPositions[i];
                vec4 nextColor = skyGradientColors[i];
                if (t <= next) {
                    color = mix(color, nextColor, clamp((t - previous) / max(next - previous, .000001), 0., 1.));
                    break;
                }
                color = nextColor;
                previous = next;
            }
        }
        return mix(natural, color.rgb, color.a);
    }
    vec3 gridSkyLowerOverlay(vec3 color, float y) {
        if (skyLowerOverlay < .5) return color;
        float mask = skyLowerDepth > 0. ? smoothstep(0., skyLowerDepth, -y) : (y < 0. ? 1. : 0.);
        return mix(color, skyLowerColor, mask * skyLowerOpacity);
    }
`;
