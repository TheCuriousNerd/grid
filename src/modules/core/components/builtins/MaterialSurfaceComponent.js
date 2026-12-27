// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { splitSerializedColor } from '../../../../core/color.js';
import { updateSharedPresentationTime } from '../SharedPresentationTime.js';
import { PROCEDURAL_SURFACE_PRESETS } from './proceduralSurfacePresets.js';
import { NATURAL_SURFACE_GLSL, NATURAL_SURFACE_PRESETS } from './naturalSurfacePresets.js';
import {
    MATERIAL_SLOTS_FIELD,
    publishMaterialSlots,
    resolveMaterialSlotTargets
} from './materialSlotField.js';

export const MATERIAL_SURFACE_ORIGINAL = Symbol.for('grid.materialSurface.original');

export const MATERIAL_SURFACE_TEXTURE_SLOTS = [
    { property: 'albedoMap', materialKey: 'map', label: 'Albedo map', colorSpace: THREE.SRGBColorSpace },
    { property: 'normalMap', materialKey: 'normalMap', label: 'Normal map', colorSpace: null },
    { property: 'roughnessMap', materialKey: 'roughnessMap', label: 'Roughness map', colorSpace: null },
    { property: 'metalnessMap', materialKey: 'metalnessMap', label: 'Metalness map', colorSpace: null },
    { property: 'emissiveMap', materialKey: 'emissiveMap', label: 'Emissive map', colorSpace: THREE.SRGBColorSpace },
    { property: 'aoMap', materialKey: 'aoMap', label: 'Occlusion map', colorSpace: null, channel: 0 }
];

const TRANSPARENCY_MODES = new Set(['inherit', 'opaque', 'cutout', 'fade']);
const MAX_TEXTURE_TILING = 100;
const MAX_TEXTURE_OFFSET = 1;

export const MAX_MATERIAL_SHADER_SOURCE_LENGTH = 4096;

export const MATERIAL_SURFACE_SHADER_PRESETS = Object.freeze({
    ...PROCEDURAL_SURFACE_PRESETS,
    custom: Object.freeze({
        label: 'Custom only',
        body: ''
    }),
    hologram: Object.freeze({
        label: 'Hologram',
        body: `
float gridHologramBand = 0.5 + 0.5 * sin(gridLocalPosition.y * 32.0 - gridTime * 7.0);
vec3 gridHologramTint = vec3(0.04, 0.72, 1.0);
vec3 gridHologramLight = outgoingLight * gridHologramTint + gridHologramTint * gridHologramBand * 0.35;
outgoingLight = mix(outgoingLight, gridHologramLight, clamp(gridIntensity, 0.0, 1.0));`
    }),
    pulse: Object.freeze({
        label: 'Energy pulse',
        body: `
float gridPulse = 0.5 + 0.5 * sin(gridTime * 4.0);
outgoingLight *= 1.0 + gridPulse * max(gridIntensity, 0.0) * 0.6;`
    }),
    scanlines: Object.freeze({
        label: 'Scanlines',
        body: `
float gridScanline = 0.5 + 0.5 * sin((gridLocalPosition.y + gridUv.y) * 120.0 - gridTime * 5.0);
float gridScanlineLevel = mix(0.55, 1.15, smoothstep(0.35, 0.65, gridScanline));
outgoingLight *= mix(1.0, gridScanlineLevel, clamp(gridIntensity, 0.0, 1.0));`
    }),
    iridescent: Object.freeze({
        label: 'Iridescent flow',
        body: `
vec3 gridIridescent = 0.5 + 0.5 * cos(
    gridTime * 1.6 + gridLocalPosition.xyx * vec3(2.2, 2.8, 3.4) + vec3(0.0, 2.1, 4.2)
);
outgoingLight = mix(outgoingLight, outgoingLight * gridIridescent * 1.6, clamp(gridIntensity, 0.0, 1.0));`
    }),
    posterize: Object.freeze({
        label: 'Posterized light',
        body: `
float gridPosterizeLevels = max(2.0, 8.0 - clamp(gridIntensity, 0.0, 4.0));
vec3 gridPosterized = floor(max(outgoingLight, vec3(0.0)) * gridPosterizeLevels + 0.5) / gridPosterizeLevels;
outgoingLight = mix(outgoingLight, gridPosterized, clamp(gridIntensity, 0.0, 1.0));`
    })
});

const MATERIAL_SHADER_MODES = new Set(['standard', 'surface-shader']);
const MATERIAL_SHADER_INPUT_DESCRIPTION =
    'Runs before Three.js opaque output, tone mapping, color conversion, and fog. ' +
    'Statements may read gridTime, gridDeltaTime, gridIntensity, gridScale, gridColorA, gridColorB, gridLocalPosition, and gridUv, ' +
    'and may modify outgoingLight or diffuseColor.a. Custom source only runs when ' +
    'Cyberdeck (C) > Settings > Graphics > Visual Effects > Custom shaders is enabled locally. ' +
    'main(), preprocessor directives, early exits, ' +
    'framebuffer writes, unbalanced blocks, and loops are not allowed.';
const GRID_VERTEX_DECLARATIONS = `
// GRID material surface inputs
varying vec3 vGridMaterialLocalPosition;
varying vec3 vGridMaterialSizedPosition;
varying vec3 vGridMaterialWorldPosition;
varying vec2 vGridMaterialUv;
`;
const GRID_FRAGMENT_DECLARATIONS = `
// GRID material surface inputs
uniform float gridTime;
uniform float gridDeltaTime;
uniform float gridIntensity;
uniform float gridScale;
uniform float gridMapping;
uniform float gridRotation;
uniform float gridRelief;
uniform vec3 gridColorA;
uniform vec3 gridColorB;
varying vec3 vGridMaterialLocalPosition;
varying vec3 vGridMaterialSizedPosition;
varying vec3 vGridMaterialWorldPosition;
varying vec2 vGridMaterialUv;
`;

function stripShaderComments(source) {
    return source
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/[^\n\r]*/g, '');
}

export function validateMaterialShaderFragmentBody(value) {
    if (typeof value !== 'string') return 'Custom fragment statements must be text';
    if (value.length > MAX_MATERIAL_SHADER_SOURCE_LENGTH) {
        return `Custom fragment statements must be at most ${MAX_MATERIAL_SHADER_SOURCE_LENGTH} characters`;
    }
    // GLSL preprocessing splices escaped newlines before tokenization. Do the
    // same before validation so blocked tokens cannot be split across lines.
    const source = stripShaderComments(value.replace(/\\\r?\n/g, ''));
    if (/^\s*#/m.test(source)) return 'Custom fragment statements cannot contain preprocessor directives';
    if (/\bmain\s*\(/i.test(source)) return 'Custom fragment statements cannot define or call main()';
    if (/\b(?:for|while|do)\b/i.test(source)) return 'Custom fragment statements cannot contain loops';
    if (/\b(?:return|discard)\b/i.test(source)) {
        return 'Custom fragment statements cannot exit the material shader early';
    }
    if (/\b(?:gl_(?:FragColor|FragData|FragDepth(?:EXT)?)|pc_fragColor)\b/.test(source)) {
        return 'Custom fragment statements cannot write directly to framebuffer or depth outputs';
    }
    let braceDepth = 0;
    for (const character of source) {
        if (character === '{') braceDepth++;
        if (character === '}' && --braceDepth < 0) {
            return 'Custom fragment statement blocks must be balanced and cannot escape their surface hook';
        }
    }
    if (braceDepth !== 0) {
        return 'Custom fragment statement blocks must be balanced and cannot escape their surface hook';
    }
    return null;
}

function shaderConfiguration(properties = {}, allowCustomShaders = false) {
    const mode = MATERIAL_SHADER_MODES.has(properties.mode) ? properties.mode : 'standard';
    const preset = Object.hasOwn(MATERIAL_SURFACE_SHADER_PRESETS, properties.shaderPreset)
        ? properties.shaderPreset
        : 'hologram';
    const authoredCustomBody = typeof properties.shaderFragmentBody === 'string'
        ? properties.shaderFragmentBody
        : '';
    const palette = properties.shaderUsePresetPalette !== false
        ? MATERIAL_SURFACE_SHADER_PRESETS[preset]?.palette : null;
    return {
        mode,
        preset,
        authoredCustomBody,
        customBody: allowCustomShaders ? authoredCustomBody : '',
        customBlocked: !allowCustomShaders && authoredCustomBody.trim().length > 0,
        intensity: finiteNumber(properties.shaderIntensity, 1, 0, 4),
        scale: finiteNumber(properties.shaderScale, 1, 0.1, 20),
        mapping: properties.shaderMapping === 'world' ? 2
            : properties.shaderMapping === 'object' ? 0
                : properties.shaderMapping === 'sized' || Object.hasOwn(NATURAL_SURFACE_PRESETS, preset) ? 1 : 0,
        speed: finiteNumber(properties.shaderSpeed, 1, 0, 4),
        rotation: THREE.MathUtils.degToRad(finiteNumber(properties.shaderRotation, 0, 0, 360)),
        relief: finiteNumber(properties.shaderRelief, 0.4, 0, 1),
        colorA: palette?.[0] || splitSerializedColor(properties.shaderColorA, '#18c7ff').rgb,
        colorB: palette?.[1] || splitSerializedColor(properties.shaderColorB, '#8b5cf6').rgb
    };
}

function shaderKeyMaterial(inherited, preset, body) {
    // The authored source is bounded to 4 KiB. Keeping the complete tuple in
    // an unambiguous JSON encoding avoids hash collisions both when deciding
    // whether to replace hooks and in Three's program cache.
    return JSON.stringify(['grid-material-surface-v7', inherited, preset, body]);
}

function injectBeforeMain(source, declarations) {
    const match = /void\s+main\s*\(\s*\)\s*\{/.exec(source);
    if (!match) return null;
    return `${source.slice(0, match.index)}${declarations}\n${source.slice(match.index)}`;
}

function injectSurfaceShader(shader, body, preset) {
    const projectAnchor = '#include <project_vertex>';
    const opaqueAnchor = '#include <opaque_fragment>';
    if (!shader?.vertexShader?.includes(projectAnchor)
        || !shader?.fragmentShader?.includes(opaqueAnchor)) return false;

    const surfaceBody = preset?.surfaceBody || '';
    const normalAnchor = '#include <normal_fragment_maps>';
    const litSurface = surfaceBody && shader.fragmentShader.includes(normalAnchor);
    const vertexShader = injectBeforeMain(shader.vertexShader, GRID_VERTEX_DECLARATIONS);
    const fragmentShader = injectBeforeMain(shader.fragmentShader,
        GRID_FRAGMENT_DECLARATIONS + (surfaceBody ? NATURAL_SURFACE_GLSL : ''));
    if (!vertexShader || !fragmentShader) return false;

    shader.vertexShader = vertexShader.replace(projectAnchor, `
vGridMaterialLocalPosition = transformed;
vec4 gridMappedPosition = vec4(transformed, 1.0);
#ifdef USE_BATCHING
    gridMappedPosition = batchingMatrix * gridMappedPosition;
#endif
#ifdef USE_INSTANCING
    gridMappedPosition = instanceMatrix * gridMappedPosition;
#endif
vGridMaterialWorldPosition = (modelMatrix * gridMappedPosition).xyz;
vGridMaterialSizedPosition = gridMappedPosition.xyz * vec3(
    length(modelMatrix[0].xyz), length(modelMatrix[1].xyz), length(modelMatrix[2].xyz));
vGridMaterialUv = uv;
${projectAnchor}`);
    const coordinates = `
    mat2 gridTurn = mat2(cos(gridRotation), -sin(gridRotation), sin(gridRotation), cos(gridRotation));
    vec3 gridPosition = gridMapping > 1.5 ? vGridMaterialWorldPosition
        : gridMapping > 0.5 ? vGridMaterialSizedPosition : vGridMaterialLocalPosition;
    vec3 gridLocalPosition = gridPosition * gridScale;
    gridLocalPosition.xz = gridTurn * gridLocalPosition.xz;
    vec2 gridUv = gridTurn * (vGridMaterialUv - 0.5) + 0.5;
    if (gridMapping > 0.5) {
        // Planar boards follow each flat face, with dimensions measured in scene units.
        vec3 gridFace = abs(cross(dFdx(gridPosition), dFdy(gridPosition)));
        vec2 gridPlane = gridFace.y >= max(gridFace.x, gridFace.z) ? gridPosition.xz
            : gridFace.x > gridFace.z ? gridPosition.zy : gridPosition.xy;
        gridUv = gridTurn * gridPlane;
    }`;
    shader.fragmentShader = fragmentShader.replace(opaqueAnchor, `
{
${coordinates}
${surfaceBody && !litSurface ? `
    vec3 gridSurfaceColor = vec3(1.0);
    float gridSurfaceHeight = 0.0;
    vec3 gridSurfaceGradient = vec3(0.0);
${surfaceBody}
    outgoingLight *= mix(vec3(1.0), gridSurfaceColor, clamp(gridIntensity, 0.0, 1.0));` : ''}
${litSurface ? preset?.lightingBody || '' : ''}
${body || ''}
}
${opaqueAnchor}`);
    if (litSurface) shader.fragmentShader = shader.fragmentShader.replace(normalAnchor, `${normalAnchor}
{
${coordinates}
    vec3 gridSurfaceColor = vec3(1.0);
    float gridSurfaceHeight = 0.0;
    vec3 gridSurfaceGradient = vec3(0.0);
${surfaceBody}
    float gridBlend = clamp(gridIntensity, 0.0, 1.0);
    diffuseColor.rgb *= mix(vec3(1.0), gridSurfaceColor, gridBlend);
${preset.analyticGradient ? `
    vec2 gridScreenGradient = vec2(dot(gridSurfaceGradient, dFdx(gridLocalPosition)),
        dot(gridSurfaceGradient, dFdy(gridLocalPosition)));
    normal = gridNaturalNormalGradient(-vViewPosition, normal, gridScreenGradient, gridRelief * gridBlend);` : `
    normal = gridNaturalNormal(-vViewPosition, normal, gridSurfaceHeight, gridRelief * gridBlend);`}
}`);
    return true;
}

function textureAssetKey(asset) {
    if (!asset || typeof asset !== 'object') return 'none';
    return JSON.stringify([
        String(asset.hash || '').toLowerCase(),
        String(asset.mimeType || '').trim().toLowerCase(),
        String(asset.name || '')
    ]);
}

function errorMessage(error) {
    if (typeof error?.message === 'string' && error.message) return error.message;
    return typeof error === 'string' && error
        ? error
        : 'The selected image could not be loaded';
}

function finiteNumber(value, fallback, min = -Infinity, max = Infinity) {
    const numeric = value === null || (typeof value === 'string' && value.trim() === '')
        ? NaN
        : Number(value);
    return Number.isFinite(numeric) ? THREE.MathUtils.clamp(numeric, min, max) : fallback;
}

function safeColor(value, fallback) {
    const color = splitSerializedColor(value, fallback);
    return { color: new THREE.Color(color.rgb), alpha: color.alpha };
}

function isIgnoredVisual(object, boundary) {
    let current = object;
    while (current && current !== boundary) {
        if (current.userData?.materialSurfaceIgnore) return true;
        current = current.parent;
    }
    return false;
}

function materialArray(value) {
    return Array.isArray(value) ? value : value ? [value] : [];
}

function sameAssignment(mesh, record) {
    if (record.wasArray !== Array.isArray(mesh.material)) return false;
    const current = materialArray(mesh.material);
    return current.length === record.overrides.length
        && current.every((material, index) => material === record.overrides[index]);
}

const GLOW_LIGHT_CANDELA = 4;
const GLOW_LIGHT_REACH = 8;

/**
 * Filmic tone mapping bleaches bright saturated colours, greens soonest and
 * reds and blues last. A glow that keeps its colour therefore approaches a
 * ceiling set by how bright its hue looks, and hides the lit surface under it.
 * Returns the strength to draw with and how much of that surface still shows.
 */
export function hueKeepingGlow(color, strength) {
    const brightest = Math.max(color.r, color.g, color.b);
    const peak = brightest * strength;
    if (!(peak > 0)) return { strength: 0, surface: 1 };
    const luminance = (0.2126 * color.r + 0.7152 * color.g + 0.0722 * color.b) / brightest;
    const saturation = 1 - Math.min(color.r, color.g, color.b) / brightest;
    const ceiling = THREE.MathUtils.lerp(1.35, THREE.MathUtils.clamp(0.4 / luminance, 0.5, 1.1), saturation);
    return {
        strength: ceiling * (1 - Math.exp(-peak / ceiling)) / brightest,
        surface: 1 / (1 + peak)
    };
}

export class MaterialSurfaceComponentRuntime {
    constructor(context) {
        this.context = context;
        this.object = context.object;
        this.records = new Map();
        this.destroyed = false;
        this.needsUpdate = true;
        this.loadGeneration = 0;
        this.textures = new Map();
        this.pendingReferenceIds = new Set();
        this.pendingObjectUrls = new Set();
        this._tint = new THREE.Color();
        this._emissive = new THREE.Color();
        this._emissiveContribution = new THREE.Color();
        this.shaderTime = 0;
        this.shaderDeltaTime = 0;
        this.presentationTime = { time: 0, delta: 0, synchronized: false, clockId: '' };
        this.allowCustomShaders = false;
        this.textureFailureMessage = '';
        this._onSettingsChanged = null;
        this.glowLight = null;
    }

    async start() {
        if (!this.object?.mesh?.traverse) throw new Error('This object has no visual materials');
        this._bindSettingsListener();
        await this._refreshCustomShaderPermission();
        if (this.destroyed) return false;
        this._reconcileMaterials();
        this._syncGlowLight();
        this._setRuntimeStatus();
        return await this._syncConfiguredTextures();
    }

    async update() {
        await this._refreshCustomShaderPermission();
        if (this.destroyed) return false;
        // Reconciliation detects shader/structural changes itself. Uniform-only
        // edits must retain the program and compiled uniform handles.
        this._reconcileMaterials(false);
        this._syncGlowLight();
        this._setRuntimeStatus();
        return await this._syncConfiguredTextures();
    }

    /** A real light, because an emissive surface lights nothing around it. */
    _syncGlowLight() {
        const properties = this.context.getComponent()?.properties || {};
        const emissive = safeColor(properties.emissive, '#000000');
        const strength = finiteNumber(properties.emissiveIntensity, 1, 0, 100) * emissive.alpha;
        const lit = properties.glowLight === true && strength > 0
            && Math.max(emissive.color.r, emissive.color.g, emissive.color.b) > 0;
        if (!lit) {
            this.glowLight?.removeFromParent();
            this.glowLight?.dispose?.();
            this.glowLight = null;
            return;
        }
        if (!this.glowLight) {
            this.glowLight = new THREE.PointLight();
            this.glowLight.name = `grid-glow-light:${this.context.getComponent()?.id || 'unknown'}`;
            this.glowLight.userData.componentId = this.context.getComponent()?.id || null;
            this.object.mesh.add(this.glowLight);
        }
        this.glowLight.color.copy(emissive.color);
        this.glowLight.intensity = Math.min(100, strength * GLOW_LIGHT_CANDELA);
        this.glowLight.distance = GLOW_LIGHT_REACH;
    }

    updateFrame(deltaTime = 0) {
        const properties = this.context.getComponent()?.properties || {};
        updateSharedPresentationTime(
            this.context,
            this.presentationTime,
            deltaTime,
            properties.syncTime !== false
        );
        this.shaderDeltaTime = this.presentationTime.delta;
        this.shaderTime = this.presentationTime.time;
        this._reconcileMaterials(false);
    }

    _bindSettingsListener() {
        if (this._onSettingsChanged) return;
        this._onSettingsChanged = ({ key, value } = {}) => {
            if (key !== 'allowCustomShaders' || this.destroyed) return;
            this.allowCustomShaders = value === true;
            this._reconcileMaterials(true);
            this._setRuntimeStatus();
        };
        this.context.grid?.modules?.on?.('settings:changed', this._onSettingsChanged);
    }

    async _refreshCustomShaderPermission() {
        let allowed = false;
        try {
            const storage = this.context.grid?.modules?.get?.('core.storage')?.api;
            const settings = await storage?.getUserSettings?.();
            allowed = settings?.allowCustomShaders === true;
        } catch {
            // Missing or unreadable local consent is deliberately fail-closed.
        }
        if (!this.destroyed) this.allowCustomShaders = allowed;
        return allowed;
    }

    _setRuntimeStatus() {
        if (this.textureFailureMessage) {
            this.context.setStatus('error', this.textureFailureMessage);
            return;
        }
        const config = shaderConfiguration(
            this.context.getComponent()?.properties || {},
            this.allowCustomShaders
        );
        if (config.mode === 'surface-shader' && config.customBlocked) {
            this.context.setStatus(
                'warning',
                'Custom fragment source is locally blocked. Enable Custom shaders in ' +
                'Cyberdeck (C) > Settings > Graphics > Visual Effects ' +
                'to run it; the authored source is preserved and built-in presets remain active.'
            );
            return;
        }
        this.context.setStatus('ready', '');
    }

    _reconcileMaterials(force = false) {
        if (this.destroyed || !this.object?.mesh) return;
        const slotTargets = resolveMaterialSlotTargets(
            this.object.mesh,
            this.context.getComponent()?.properties?.materialSlots
        );
        const seen = new Set();
        this.object.mesh.traverse((mesh) => {
            if (!mesh?.isMesh || !mesh.material || isIgnoredVisual(mesh, this.object.mesh)) return;
            const existing = this.records.get(mesh);
            if (existing && sameAssignment(mesh, existing)) {
                seen.add(mesh);
                this._applyRecord(existing, force, slotTargets);
                return;
            }
            if (existing) this._releaseRecord(mesh, existing, false);
            // Invisible hit proxies deliberately use `material.visible=false`.
            // They remain raycastable and should never become visible through
            // an appearance component.
            const originals = materialArray(mesh.material);
            if (!originals.some(Boolean)
                || originals.every((material) => !material || material.visible === false)) return;
            const overrides = originals.map((original) => {
                if (!original?.clone) return original;
                const clone = original.clone();
                clone[MATERIAL_SURFACE_ORIGINAL] = original;
                return clone;
            });
            const record = {
                mesh,
                original: mesh.material,
                originals,
                overrides,
                wasArray: Array.isArray(mesh.material),
                versions: originals.map((material) => material.version),
                // Which slots this component is currently overriding, so one
                // that stops being targeted can be handed back to its authored
                // material exactly once.
                targeted: originals.map(() => false),
                shaderStates: originals.map(() => ({
                    appliedKey: null,
                    baseHook: null,
                    baseCacheKey: null,
                    installedHook: null,
                    installedCacheKey: null,
                    uniformSets: new Set()
                }))
            };
            mesh.material = record.wasArray ? overrides : overrides[0];
            this.records.set(mesh, record);
            seen.add(mesh);
            this._applyRecord(record, true, slotTargets);
        });

        for (const [mesh, record] of [...this.records]) {
            if (!seen.has(mesh)) this._releaseRecord(mesh, record, true);
        }

        // Component-driven opacity changes the rendered alpha without going
        // through applyStoredAppearance, so entities that gate shadow casting
        // on their live material alpha (primitives) re-check here.
        this.object._syncShadowCasting?.();
        this._updateShaderUniforms();
    }

    _syncShaderHook(override, original, state, config) {
        if (!override || !original || !state) return false;
        const baseHook = typeof original.onBeforeCompile === 'function'
            ? original.onBeforeCompile
            : null;
        const baseCacheKey = typeof original.customProgramCacheKey === 'function'
            ? original.customProgramCacheKey
            : null;

        if (config.mode !== 'surface-shader') {
            const changed = state.appliedKey !== null
                || override.onBeforeCompile !== baseHook
                || override.customProgramCacheKey !== baseCacheKey;
            state.appliedKey = null;
            state.baseHook = baseHook;
            state.baseCacheKey = baseCacheKey;
            state.installedHook = null;
            state.installedCacheKey = null;
            state.uniformSets.clear();
            if (baseHook) override.onBeforeCompile = baseHook;
            else delete override.onBeforeCompile;
            if (baseCacheKey) override.customProgramCacheKey = baseCacheKey;
            else delete override.customProgramCacheKey;
            return changed;
        }

        const presetBody = MATERIAL_SURFACE_SHADER_PRESETS[config.preset]?.body || '';
        const body = `${presetBody}\n${config.customBody}`;
        const preset = MATERIAL_SURFACE_SHADER_PRESETS[config.preset];
        const cacheBody = `${preset?.surfaceBody || ''}\n${preset?.lightingBody || ''}\n${body}`;
        const shaderKey = shaderKeyMaterial('', config.preset, cacheBody);
        if (state.appliedKey === shaderKey
            && state.baseHook === baseHook
            && state.baseCacheKey === baseCacheKey
            && override.onBeforeCompile === state.installedHook
            && override.customProgramCacheKey === state.installedCacheKey) return false;

        state.appliedKey = shaderKey;
        state.baseHook = baseHook;
        state.baseCacheKey = baseCacheKey;
        state.uniformSets.clear();
        const runtime = this;
        override.onBeforeCompile = function onBeforeGridMaterialSurfaceCompile(shader, renderer) {
            baseHook?.call(this, shader, renderer);
            if (!injectSurfaceShader(shader, body, preset)) {
                console.warn(
                    '[Material / Surface] The authored material does not expose the standard opaque shader hooks'
                );
                return;
            }
            const current = shaderConfiguration(
                runtime.context.getComponent()?.properties || {},
                runtime.allowCustomShaders
            );
            shader.uniforms.gridTime = { value: runtime.shaderTime * current.speed };
            shader.uniforms.gridDeltaTime = { value: runtime.shaderDeltaTime * current.speed };
            shader.uniforms.gridIntensity = { value: current.intensity };
            shader.uniforms.gridScale = { value: current.scale };
            shader.uniforms.gridMapping = { value: current.mapping };
            shader.uniforms.gridRotation = { value: current.rotation };
            shader.uniforms.gridRelief = { value: current.relief };
            shader.uniforms.gridColorA = { value: new THREE.Color(current.colorA) };
            shader.uniforms.gridColorB = { value: new THREE.Color(current.colorB) };
            state.uniformSets.add(shader.uniforms);
        };
        override.customProgramCacheKey = function gridMaterialSurfaceProgramCacheKey() {
            let inherited = '';
            try {
                const inheritedValue = baseCacheKey?.call(original);
                inherited = inheritedValue === undefined || inheritedValue === null
                    ? ''
                    : String(inheritedValue);
            } catch {
                // A third-party cache-key hook should not prevent GRID from
                // assigning a deterministic key to this shader variant.
            }
            return shaderKeyMaterial(inherited, config.preset, cacheBody);
        };
        state.installedHook = override.onBeforeCompile;
        state.installedCacheKey = override.customProgramCacheKey;
        return true;
    }

    _updateShaderUniforms() {
        const config = shaderConfiguration(
            this.context.getComponent()?.properties || {},
            this.allowCustomShaders
        );
        for (const record of this.records.values()) {
            for (const state of record.shaderStates || []) {
                for (const uniforms of state.uniformSets || []) {
                    if (uniforms.gridTime) uniforms.gridTime.value = this.shaderTime * config.speed;
                    if (uniforms.gridDeltaTime) uniforms.gridDeltaTime.value = this.shaderDeltaTime * config.speed;
                    if (uniforms.gridIntensity) uniforms.gridIntensity.value = config.intensity;
                    if (uniforms.gridScale) uniforms.gridScale.value = config.scale;
                    if (uniforms.gridMapping) uniforms.gridMapping.value = config.mapping;
                    if (uniforms.gridRotation) uniforms.gridRotation.value = config.rotation;
                    if (uniforms.gridRelief) uniforms.gridRelief.value = config.relief;
                    if (uniforms.gridColorA) uniforms.gridColorA.value.set(config.colorA);
                    if (uniforms.gridColorB) uniforms.gridColorB.value.set(config.colorB);
                }
            }
        }
    }

    _loadTexture(url) {
        return new Promise((resolve, reject) => {
            new THREE.TextureLoader().load(url, resolve, undefined, reject);
        });
    }

    _releaseReference(referenceId) {
        if (!referenceId) return;
        this.pendingReferenceIds.delete(referenceId);
        this.context.releaseAsset(referenceId);
    }

    _revokeObjectUrl(url) {
        if (!url || !this.pendingObjectUrls.has(url)) return;
        this.pendingObjectUrls.delete(url);
        URL.revokeObjectURL(url);
    }

    _disposeSlot(property) {
        const entry = this.textures.get(property);
        if (!entry) return;
        this.textures.delete(property);
        entry.texture?.dispose?.();
        entry.noFlip?.dispose?.();
        this._releaseReference(entry.referenceId);
    }

    // TextureLoader decodes with flipY=true (three's geometry convention),
    // but glTF materials keep top-left-origin UVs and expect flipY=false —
    // GLTFLoader sets it on its own textures, and the model loader stamps
    // userData.gridTextureFlipY=false on every parsed glTF material so even
    // textureless imports carry the convention. Match whatever the authored
    // material declares so maps are never upside down; a lazily created
    // clone (shared image, separate flip) serves the no-flip case.
    _textureForSlot(slot, original) {
        const entry = this.textures.get(slot.property);
        if (!entry) return null;
        const reference = original[slot.materialKey] || original.map || null;
        const flipY = reference
            ? reference.flipY === true
            : original.userData?.gridTextureFlipY !== false;
        if (flipY) return entry.texture;
        if (!entry.noFlip) {
            entry.noFlip = entry.texture.clone();
            entry.noFlip.flipY = false;
            entry.noFlip.needsUpdate = true;
        }
        return entry.noFlip;
    }

    // Textures load once per slot on start/update and are cached here; the
    // per-frame reconcile only assigns already decoded textures.
    async _syncConfiguredTextures() {
        const generation = ++this.loadGeneration;
        const properties = this.context.getComponent()?.properties || {};
        const failures = [];
        await Promise.all(MATERIAL_SURFACE_TEXTURE_SLOTS.map(
            (slot) => this._syncSlotTexture(slot, properties[slot.property], generation, failures)
        ));
        if (this.destroyed || generation !== this.loadGeneration) return false;
        this._applyLoadedTextureSettings(this.context.getComponent()?.properties || properties);
        this._reconcileMaterials(false);
        if (failures.length) {
            this.textureFailureMessage =
                `Texture maps failed to load; other surface settings remain active. ${failures.join(' ')}`;
            this._setRuntimeStatus();
            return false;
        }
        this.textureFailureMessage = '';
        this._setRuntimeStatus();
        return true;
    }

    async _syncSlotTexture(slot, asset, generation, failures) {
        const authored = asset && typeof asset === 'object' ? asset : null;
        const key = textureAssetKey(authored);
        if (this.textures.get(slot.property)?.key === key) return;
        this._disposeSlot(slot.property);
        if (!authored) return;
        let referenceId = null;
        let objectUrl = null;
        let texture = null;
        try {
            const resolved = await this.context.resolveAsset(authored, slot.property);
            referenceId = resolved.referenceId;
            this.pendingReferenceIds.add(referenceId);
            if (this.destroyed || generation !== this.loadGeneration) {
                this._releaseReference(referenceId);
                return;
            }
            objectUrl = URL.createObjectURL(resolved.blob);
            this.pendingObjectUrls.add(objectUrl);
            texture = await this._loadTexture(objectUrl);
            this._revokeObjectUrl(objectUrl);
            objectUrl = null;
            if (this.destroyed || generation !== this.loadGeneration) {
                texture?.dispose?.();
                this._releaseReference(referenceId);
                return;
            }
            if (slot.colorSpace) texture.colorSpace = slot.colorSpace;
            // Occlusion samples the primary UV channel so meshes without a
            // second UV set still darken correctly.
            if (slot.channel !== undefined) texture.channel = slot.channel;
            texture.needsUpdate = true;
            this.pendingReferenceIds.delete(referenceId);
            this.textures.set(slot.property, { key, texture, referenceId });
        } catch (error) {
            if (objectUrl) this._revokeObjectUrl(objectUrl);
            texture?.dispose?.();
            if (referenceId) this._releaseReference(referenceId);
            if (this.destroyed || generation !== this.loadGeneration) return;
            failures.push(`${slot.label}: ${errorMessage(error)}.`);
        }
    }

    _applyLoadedTextureSettings(properties) {
        const tilingX = finiteNumber(properties.tilingX, 1, -MAX_TEXTURE_TILING, MAX_TEXTURE_TILING);
        const tilingY = finiteNumber(properties.tilingY, 1, -MAX_TEXTURE_TILING, MAX_TEXTURE_TILING);
        const offsetX = finiteNumber(properties.offsetX, 0, -MAX_TEXTURE_OFFSET, MAX_TEXTURE_OFFSET);
        const offsetY = finiteNumber(properties.offsetY, 0, -MAX_TEXTURE_OFFSET, MAX_TEXTURE_OFFSET);
        const wrap = tilingX !== 1 || tilingY !== 1 || offsetX !== 0 || offsetY !== 0
            ? THREE.RepeatWrapping
            : THREE.ClampToEdgeWrapping;
        for (const entry of this.textures.values()) {
            for (const texture of [entry.texture, entry.noFlip]) {
                if (!texture) continue;
                let samplerChanged = false;
                if (texture.wrapS !== wrap) {
                    texture.wrapS = wrap;
                    samplerChanged = true;
                }
                if (texture.wrapT !== wrap) {
                    texture.wrapT = wrap;
                    samplerChanged = true;
                }
                // Repeat and offset live in the texture transform uniform and
                // do not require re-uploading an otherwise retained image.
                texture.repeat.set(tilingX, tilingY);
                texture.offset.set(offsetX, offsetY);
                if (samplerChanged) texture.needsUpdate = true;
            }
        }
    }

    _applyRecord(record, force, slotTargets = null) {
        const properties = this.context.getComponent()?.properties || {};
        const shaderConfig = shaderConfiguration(properties, this.allowCustomShaders);
        const tint = safeColor(properties.tint, '#ffffff');
        const emissive = safeColor(properties.emissive, '#000000');
        // A null target map means "every material", which is what this
        // component did before slot targeting existed.
        const selectedIndices = slotTargets?.get(record.mesh) ?? null;
        const targetsThisMesh = !slotTargets || !!selectedIndices;
        this._tint.copy(tint.color);
        this._emissive.copy(emissive.color);
        const opacity = finiteNumber(properties.opacity, 1, 0, 1) * tint.alpha;
        const authoredGlow = finiteNumber(
            properties.emissiveIntensity, 1, 0, 100
        ) * emissive.alpha;
        const glow = properties.glowKeepsColor === true
            ? hueKeepingGlow(emissive.color, authoredGlow)
            : { strength: authoredGlow, surface: 1 };
        const emissiveIntensity = glow.strength;
        const roughness = finiteNumber(properties.roughness, 0.5, 0, 1);
        const metalness = finiteNumber(properties.metalness, 0, 0, 1);
        const normalScale = finiteNumber(properties.normalScale, 1, 0, 5);
        const aoIntensity = finiteNumber(properties.aoIntensity, 1, 0, 5);
        const transparencyMode = TRANSPARENCY_MODES.has(properties.transparencyMode)
            ? properties.transparencyMode
            : 'inherit';
        const alphaCutoff = finiteNumber(properties.alphaCutoff, 0.5, 0, 1);

        record.overrides.forEach((override, index) => {
            const original = record.originals[index];
            if (!original) return;
            const resynced = force || record.versions[index] !== original.version;
            if (resynced) {
                override.copy(original);
                override[MATERIAL_SURFACE_ORIGINAL] = original;
                record.versions[index] = original.version;
            }

            // A slot this component does not target keeps the authored
            // material exactly, including any shader hook the source installed.
            const targeted = targetsThisMesh && (!selectedIndices || selectedIndices.has(index));
            if (!targeted) {
                const wasTargeted = record.targeted[index];
                // A slot that was being overridden until this pass has to be
                // resynced, or it keeps whatever was last written to it. The
                // copy() above only runs on a forced rebuild or an authored
                // material edit, and neither happens when the selector list is
                // what changed.
                if (record.targeted[index]) {
                    override.copy(original);
                    override[MATERIAL_SURFACE_ORIGINAL] = original;
                    record.versions[index] = original.version;
                    record.targeted[index] = false;
                }
                const shaderChanged = this._syncShaderHook(
                    override, original, record.shaderStates?.[index], shaderConfiguration({}, false));
                if (resynced || wasTargeted || shaderChanged) override.needsUpdate = true;
                return;
            }
            record.targeted[index] = true;
            const shaderChanged = this._syncShaderHook(
                override,
                original,
                record.shaderStates?.[index],
                shaderConfig
            );

            // Maps are assigned after the copy() resync above so edits to the
            // authored material never wipe the component's texture slots.
            // Materials lacking a slot (e.g. no roughnessMap on basic
            // materials) skip that slot entirely.
            let mapsChanged = false;
            for (const slot of MATERIAL_SURFACE_TEXTURE_SLOTS) {
                if (!(slot.materialKey in override)) continue;
                const loaded = this._textureForSlot(slot, original);
                const nextMap = loaded || original[slot.materialKey] || null;
                if (override[slot.materialKey] !== nextMap) {
                    override[slot.materialKey] = nextMap;
                    mapsChanged = true;
                }
            }
            if (override.normalScale?.isVector2 && original.normalScale?.isVector2) {
                if ('normalMap' in override && this.textures.has('normalMap')) {
                    override.normalScale.set(normalScale, normalScale);
                } else {
                    override.normalScale.copy(original.normalScale);
                }
            }
            if ('aoMapIntensity' in override && 'aoMapIntensity' in original) {
                override.aoMapIntensity = 'aoMap' in override && this.textures.has('aoMap')
                    ? aoIntensity
                    : original.aoMapIntensity;
            }

            if (override.color && original.color) {
                // Multiply is the artistic default: the authored colour still
                // shows through. Replace is what a glTF baseColorFactor needs,
                // because a multiplier cannot express an absolute colour over
                // an arbitrary source.
                if (properties.overrideBaseColor === true) override.color.copy(this._tint);
                else override.color.copy(original.color).multiply(this._tint);
                // Unlit materials have no emission to replace what this hides.
                if (glow.surface < 1 && original.emissive) override.color.multiplyScalar(glow.surface);
            }
            if (override.emissive && original.emissive && properties.overrideEmissive === true) {
                // An absolute emissive keeps colour and strength separate, so
                // KHR_materials_emissive_strength survives a round trip instead
                // of being folded into the colour.
                override.emissive.copy(this._emissive);
                if ('emissiveIntensity' in override) override.emissiveIntensity = emissiveIntensity;
                if ('emissiveMap' in override && this.textures.has('emissiveMap')
                    && override.emissive.r === 0 && override.emissive.g === 0
                    && override.emissive.b === 0) {
                    override.emissive.setRGB(1, 1, 1);
                }
            } else if (override.emissive && original.emissive) {
                const sourceIntensity = 'emissiveIntensity' in original
                    ? finiteNumber(original.emissiveIntensity, 1)
                    : 1;
                // Three.js renders emissive as color * intensity. Combine the
                // source and authored additions in that rendered space, then
                // normalize the override to intensity 1 so neither term
                // accidentally scales the other.
                override.emissive.copy(original.emissive).multiplyScalar(sourceIntensity);
                if (emissiveIntensity > 0) {
                    override.emissive.add(
                        this._emissiveContribution.copy(this._emissive).multiplyScalar(emissiveIntensity)
                    );
                }
                // Three multiplies emissiveMap texels by material.emissive, so
                // a component-assigned map would be invisible while both the
                // authored and added emissive colors are black. Lift the base
                // to white so the map shows as authored.
                if ('emissiveMap' in override && this.textures.has('emissiveMap')
                    && override.emissive.r === 0 && override.emissive.g === 0
                    && override.emissive.b === 0) {
                    override.emissive.setRGB(1, 1, 1);
                }
            }
            // The additive path folds strength into the colour and normalizes
            // intensity to 1; the absolute path deliberately keeps them apart.
            if (properties.overrideEmissive !== true
                && 'emissiveIntensity' in override && 'emissiveIntensity' in original) {
                override.emissiveIntensity = 1;
            }
            if ('roughness' in override && 'roughness' in original) {
                override.roughness = properties.overrideRoughness === true
                    ? roughness
                    : original.roughness;
            }
            if ('metalness' in override && 'metalness' in original) {
                override.metalness = properties.overrideMetalness === true
                    ? metalness
                    : original.metalness;
            }
            const nextOpacity = finiteNumber(original.opacity, 1, 0, 1) * opacity;
            let nextTransparent;
            let nextDepthWrite;
            let nextAlphaTest;
            if (transparencyMode === 'opaque') {
                nextTransparent = false;
                nextDepthWrite = true;
                nextAlphaTest = 0;
            } else if (transparencyMode === 'cutout') {
                nextTransparent = false;
                nextDepthWrite = true;
                nextAlphaTest = alphaCutoff;
            } else if (transparencyMode === 'fade') {
                nextTransparent = true;
                nextDepthWrite = opacity < 1 ? false : original.depthWrite;
                nextAlphaTest = 0;
            } else {
                nextTransparent = original.transparent === true || nextOpacity < 1;
                nextDepthWrite = opacity < 1 ? false : original.depthWrite;
                nextAlphaTest = finiteNumber(original.alphaTest, 0, 0, 1);
            }
            const nextSide = properties.doubleSided === true ? THREE.DoubleSide : original.side;
            const nextWireframe = 'wireframe' in override
                ? properties.wireframe === true || original.wireframe === true
                : undefined;
            const structuralChange = override.transparent !== nextTransparent
                || override.depthWrite !== nextDepthWrite
                || override.side !== nextSide
                // Crossing zero toggles the alpha-test shader define; the
                // cutoff value itself is only a uniform.
                || (override.alphaTest > 0) !== (nextAlphaTest > 0)
                || (nextWireframe !== undefined && override.wireframe !== nextWireframe);
            override.opacity = nextOpacity;
            override.transparent = nextTransparent;
            override.depthWrite = nextDepthWrite;
            override.alphaTest = nextAlphaTest;
            override.side = nextSide;
            override.visible = original.visible;
            if (nextWireframe !== undefined) override.wireframe = nextWireframe;
            if (resynced || structuralChange || mapsChanged || shaderChanged) override.needsUpdate = true;
        });
    }

    _releaseRecord(mesh, record, restore) {
        this.records.delete(mesh);
        if (restore && sameAssignment(mesh, record)) mesh.material = record.original;
        for (const state of record.shaderStates || []) state.uniformSets?.clear?.();
        for (const material of new Set(record.overrides)) {
            // Model disposal may have already unwrapped and disposed this
            // temporary material before the next component frame observes the
            // detached mesh. The symbol is also our exactly-once ownership tag.
            if (material?.[MATERIAL_SURFACE_ORIGINAL]) {
                delete material[MATERIAL_SURFACE_ORIGINAL];
                material.dispose?.();
            }
        }
    }

    // Feeds the Material slots picker with the slots this object actually has.
    // Slots inside another component's imported subtree are excluded, matching
    // the boundary the rendering family draws.
    getEditorState() {
        return { slots: publishMaterialSlots(this.object?.mesh) };
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        this.needsUpdate = false;
        this.loadGeneration++;
        if (this._onSettingsChanged) {
            this.context.grid?.modules?.off?.('settings:changed', this._onSettingsChanged);
            this._onSettingsChanged = null;
        }
        this.glowLight?.removeFromParent();
        this.glowLight?.dispose?.();
        this.glowLight = null;
        for (const [mesh, record] of [...this.records]) this._releaseRecord(mesh, record, true);
        this.records.clear();
        for (const property of [...this.textures.keys()]) this._disposeSlot(property);
        for (const url of [...this.pendingObjectUrls]) this._revokeObjectUrl(url);
        for (const referenceId of [...this.pendingReferenceIds]) {
            this._releaseReference(referenceId);
        }
        // Restored originals may carry a different alpha than the overrides
        // did; let opacity-gated shadow casting settle back to the base look.
        this.object._syncShadowCasting?.();
    }
}

export function createMaterialSurfaceComponentDefinition() {
    return {
        type: 'material-surface',
        version: 3,
        displayName: 'Material / Surface',
        description: 'Changes the color, glow, shine, and textures of the object.',
        keywords: ['glow', 'emissive', 'bright', 'color', 'colour', 'texture', 'metal', 'shiny', 'paint', 'wood', 'picture', 'image'],
        essentials: ['tint', 'overrideBaseColor', 'emissive', 'emissiveIntensity', 'glowLight', 'albedoMap',
            'opacity', 'mode', 'shaderPreset'],
        startProperties: { glowKeepsColor: true },
        category: 'Appearance',
        targets: ['object'],
        runtimeScope: 'visible',
        allowMultiple: false,
        defaultProperties: {
            materialSlots: [],
            overrideBaseColor: false,
            overrideEmissive: false,
            tint: '#ffffff',
            emissive: '#000000',
            emissiveIntensity: 1,
            glowKeepsColor: false,
            glowLight: false,
            overrideRoughness: false,
            roughness: 0.5,
            overrideMetalness: false,
            metalness: 0,
            opacity: 1,
            wireframe: false,
            doubleSided: false,
            albedoMap: null,
            normalMap: null,
            normalScale: 1,
            roughnessMap: null,
            metalnessMap: null,
            emissiveMap: null,
            aoMap: null,
            aoIntensity: 1,
            tilingX: 1,
            tilingY: 1,
            offsetX: 0,
            offsetY: 0,
            transparencyMode: 'inherit',
            alphaCutoff: 0.5,
            mode: 'standard',
            syncTime: true,
            shaderPreset: 'hologram',
            shaderIntensity: 1,
            shaderScale: 1,
            shaderMapping: 'auto',
            shaderSpeed: 1,
            shaderRotation: 0,
            shaderRelief: 0.4,
            shaderUsePresetPalette: true,
            shaderColorA: '#18c7ff',
            shaderColorB: '#8b5cf6',
            shaderFragmentBody: ''
        },
        propertySchema: {
            materialSlots: MATERIAL_SLOTS_FIELD,
            mode: {
                type: 'enum', label: 'Material mode',
                options: [
                    { value: 'standard', label: 'Standard surface' },
                    { value: 'surface-shader', label: 'Surface shader' }
                ],
                description: 'Surface shaders modify the lit result while preserving authored PBR maps, tone mapping, and fog.'
            },
            syncTime: {
                group: 'Pattern', type: 'boolean',
                label: 'Synchronize shader time',
                description: 'Resolve procedural material time from the shared network clock.',
                visibleWhen: { property: 'mode', equals: 'surface-shader' }
            },
            shaderPreset: {
                type: 'enum', label: 'Shader preset',
                options: Object.entries(MATERIAL_SURFACE_SHADER_PRESETS).map(([value, preset]) => ({
                    value,
                    label: preset.label
                })),
                visibleWhen: { property: 'mode', equals: 'surface-shader' }
            },
            shaderIntensity: {
                group: 'Pattern', type: 'number', label: 'Shader intensity', min: 0, max: 4, step: 0.05,
                visibleWhen: { property: 'mode', equals: 'surface-shader' }
            },
            shaderMapping: {
                group: 'Pattern', type: 'enum', label: 'Pattern coordinates',
                options: [
                    { value: 'auto', label: 'Automatic (natural materials keep size)' },
                    { value: 'sized', label: 'Object aligned, constant size' },
                    { value: 'world', label: 'World aligned, seamless across objects' },
                    { value: 'object', label: 'Stretch with object (legacy)' }
                ],
                description: 'Constant size follows the object while keeping pattern density when resized. World aligned shares coordinates across adjacent objects; moving objects move through the pattern. Floorboards project onto flat faces.',
                visibleWhen: { property: 'mode', equals: 'surface-shader' }
            },
            shaderScale: {
                group: 'Pattern', type: 'number', label: 'Pattern scale', min: 0.1, max: 20, step: 0.1,
                description: 'Higher values repeat the pattern more densely. Constant-size and world coordinates measure density in scene units.',
                visibleWhen: { property: 'mode', equals: 'surface-shader' }
            },
            shaderSpeed: {
                group: 'Pattern', type: 'number', label: 'Animation speed', min: 0, max: 4, step: 0.05,
                description: 'Time multiplier. Zero shows a stationary pattern at its initial phase. Marble uses slow drift; set zero for stone.',
                visibleWhen: { property: 'mode', equals: 'surface-shader' }
            },
            shaderRotation: {
                group: 'Pattern', type: 'number', label: 'Pattern direction °', min: 0, max: 360, step: 1,
                description: 'Turns the pattern across the local X/Z plane or UVs. Use to align wood grain and floorboards.',
                visibleWhen: { property: 'mode', equals: 'surface-shader' }
            },
            shaderRelief: {
                group: 'Pattern', type: 'number', label: 'Surface relief', min: 0, max: 1, step: 0.05,
                description: 'Bump shading for natural surfaces. Zero keeps color variation without relief; geometry and collision stay unchanged.',
                visibleWhen: { allOf: [
                    { property: 'mode', equals: 'surface-shader' },
                    { property: 'shaderPreset', oneOf: Object.keys(NATURAL_SURFACE_PRESETS) }
                ] }
            },
            shaderUsePresetPalette: {
                group: 'Pattern', type: 'boolean', label: 'Use natural colors',
                description: 'Uses the selected natural material’s palette. Turn off to choose your own two colors. Use low roughness for water, high roughness for soil and grass.',
                visibleWhen: { allOf: [
                    { property: 'mode', equals: 'surface-shader' },
                    { property: 'shaderPreset', oneOf: Object.keys(NATURAL_SURFACE_PRESETS) }
                ] }
            },
            shaderColorA: {
                group: 'Pattern', type: 'color', alpha: false, label: 'Pattern base color',
                description: 'A white base material keeps the pattern palette clear.',
                visibleWhen: { allOf: [
                    { property: 'mode', equals: 'surface-shader' },
                    { property: 'shaderPreset', oneOf: Object.keys(PROCEDURAL_SURFACE_PRESETS) },
                    { anyOf: [
                        { property: 'shaderPreset', oneOf: Object.keys(PROCEDURAL_SURFACE_PRESETS).filter(key => !NATURAL_SURFACE_PRESETS[key]) },
                        { property: 'shaderUsePresetPalette', equals: false }
                    ] }
                ] }
            },
            shaderColorB: {
                group: 'Pattern', type: 'color', alpha: false, label: 'Pattern accent color',
                visibleWhen: { allOf: [
                    { property: 'mode', equals: 'surface-shader' },
                    { property: 'shaderPreset', oneOf: Object.keys(PROCEDURAL_SURFACE_PRESETS) },
                    { anyOf: [
                        { property: 'shaderPreset', oneOf: Object.keys(PROCEDURAL_SURFACE_PRESETS).filter(key => !NATURAL_SURFACE_PRESETS[key]) },
                        { property: 'shaderUsePresetPalette', equals: false }
                    ] }
                ] }
            },
            overrideBaseColor: {
                type: 'boolean', label: 'Use exactly this color',
                description: 'Set an absolute color instead of multiplying the authored one. Needed to express a glTF base color.'
            },
            tint: {
                type: 'color', label: 'Color',
                description: 'Multiplies each material’s authored color; white preserves it. With “Use exactly this color” on, it is used as-is.'
            },
            overrideEmissive: {
                type: 'boolean', label: 'Replace the model’s own glow', group: 'Glow',
                description: 'Set an absolute emissive color and strength instead of adding to the authored values.'
            },
            emissive: {
                type: 'color', label: 'Glow color',
                description: 'Black means no glow.'
            },
            emissiveIntensity: {
                type: 'number', label: 'Glow strength', min: 0, max: 100, step: 0.1
            },
            glowLight: {
                type: 'boolean', label: 'Light things nearby',
                description: 'Adds a real light in the glow color. Many lights at once can slow a space down.'
            },
            glowKeepsColor: {
                type: 'boolean', label: 'Keep the glow color when strong', group: 'Glow',
                description: 'Off lets a strong glow wash out toward white.'
            },
            overrideRoughness: { group: 'Finish', type: 'boolean', label: 'Override roughness' },
            roughness: {
                group: 'Finish', type: 'number', label: 'Roughness', min: 0, max: 1, step: 0.05,
                visibleWhen: { property: 'overrideRoughness', equals: true }
            },
            overrideMetalness: { group: 'Finish', type: 'boolean', label: 'Override metalness' },
            metalness: {
                group: 'Finish', type: 'number', label: 'Metalness', min: 0, max: 1, step: 0.05,
                visibleWhen: { property: 'overrideMetalness', equals: true }
            },
            opacity: {
                type: 'number', label: 'Opacity', min: 0, max: 1, step: 0.05,
                description: 'Multiplies each material’s authored opacity.'
            },
            wireframe: { group: 'Finish', type: 'boolean', label: 'Wireframe' },
            doubleSided: { group: 'Finish', type: 'boolean', label: 'Double-sided' },
            albedoMap: {
                type: 'asset', assetKind: 'image/', label: 'Albedo map',
                description: 'Replaces each material’s base color texture; the tint still multiplies it.'
            },
            normalMap: { group: 'Textures', type: 'asset', assetKind: 'image/', label: 'Normal map' },
            normalScale: {
                group: 'Textures', type: 'number', label: 'Normal strength', min: 0, max: 5, step: 0.05,
                description: 'Scales the selected normal map; 1 uses it as authored.'
            },
            roughnessMap: { group: 'Textures', type: 'asset', assetKind: 'image/', label: 'Roughness map' },
            metalnessMap: { group: 'Textures', type: 'asset', assetKind: 'image/', label: 'Metalness map' },
            emissiveMap: { group: 'Textures', type: 'asset', assetKind: 'image/', label: 'Glow map' },
            aoMap: {
                group: 'Textures', type: 'asset', assetKind: 'image/', label: 'Occlusion map',
                description: 'Sampled from the primary UV channel, so meshes without a second UV set still darken correctly.'
            },
            aoIntensity: {
                group: 'Textures', type: 'number', label: 'Occlusion strength', min: 0, max: 5, step: 0.05
            },
            tilingX: {
                group: 'Textures', type: 'number', label: 'Texture tiling X',
                min: -MAX_TEXTURE_TILING, max: MAX_TEXTURE_TILING, step: 0.1,
                description: 'Repeats every selected map across U; values other than 1 wrap the maps.'
            },
            tilingY: {
                group: 'Textures', type: 'number', label: 'Texture tiling Y',
                min: -MAX_TEXTURE_TILING, max: MAX_TEXTURE_TILING, step: 0.1
            },
            offsetX: {
                group: 'Textures', type: 'number', label: 'Texture offset X',
                min: -MAX_TEXTURE_OFFSET, max: MAX_TEXTURE_OFFSET, step: 0.01
            },
            offsetY: {
                group: 'Textures', type: 'number', label: 'Texture offset Y',
                min: -MAX_TEXTURE_OFFSET, max: MAX_TEXTURE_OFFSET, step: 0.01
            },
            transparencyMode: {
                group: 'Finish', type: 'enum', label: 'Transparency',
                options: [
                    { value: 'inherit', label: 'Inherit' },
                    { value: 'opaque', label: 'Opaque' },
                    { value: 'cutout', label: 'Cutout' },
                    { value: 'fade', label: 'Fade' }
                ],
                description: 'Inherit follows each authored material. Opaque forces solid rendering, cutout discards pixels below the alpha cutoff, and fade blends by opacity.'
            },
            alphaCutoff: {
                group: 'Finish', type: 'number', label: 'Alpha cutoff', min: 0, max: 1, step: 0.01,
                visibleWhen: { property: 'transparencyMode', equals: 'cutout' }
            },
            shaderFragmentBody: {
                type: 'string', label: 'Custom fragment statements',
                multiline: true,
                rows: 8,
                maxLength: MAX_MATERIAL_SHADER_SOURCE_LENGTH,
                placeholder: 'outgoingLight += vec3(0.1) * gridIntensity;',
                description: MATERIAL_SHADER_INPUT_DESCRIPTION,
                visibleWhen: { property: 'mode', equals: 'surface-shader' }
            }
        },
        validate(component) {
            const error = validateMaterialShaderFragmentBody(
                component?.properties?.shaderFragmentBody ?? ''
            );
            return error ? [{ path: 'properties.shaderFragmentBody', message: error }] : [];
        },
        migrations: {
            1(component) {
                return {
                    ...component,
                    version: 2,
                    enabled: component.enabled !== false,
                    properties: {
                        ...(component.properties || {}),
                        mode: 'standard',
                        shaderPreset: 'custom',
                        shaderIntensity: 1,
                        shaderFragmentBody: ''
                    }
                };
            },
            2(component) {
                return {
                    ...component,
                    version: 3,
                    enabled: component.enabled !== false,
                    properties: {
                        ...(component.properties || {}),
                        // Every saved record keeps its exact appearance: no slot
                        // selectors means all materials, and both overrides off
                        // means the multiply/add behaviour version 2 had.
                        materialSlots: [],
                        overrideBaseColor: false,
                        overrideEmissive: false
                    }
                };
            }
        },
        createRuntime: (context) => new MaterialSurfaceComponentRuntime(context)
    };
}
