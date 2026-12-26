// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';

/**
 * Shared machinery for attaching a compiled shader-asset plan to an existing
 * Three.js material. Shader Material drives object material slots with it, and
 * Grid & Floor drives the scene-owned floor surface with the same code, so
 * authored GLSL behaves identically on both and only one implementation has to
 * restore a material exactly.
 */

export const CUSTOM_SHADER_BLOCKED_MESSAGE =
    'This shader asset is blocked by your local settings. Enable Custom shaders in '
    + 'Cyberdeck (C) > Settings > Graphics > Visual Effects to run this authored GLSL.';

/** A shader asset only needs consent once it actually carries authored GLSL. */
export function assetHasAuthoredSource(asset) {
    return String(asset?.vertexBody || '').trim().length > 0
        || String(asset?.fragmentBody || '').trim().length > 0;
}

export function shaderAssetFallback(asset) {
    const fallback = asset?.fallback;
    return ['original', 'standard', 'hidden'].includes(fallback) ? fallback : 'original';
}

/**
 * Authored GLSL compiles and runs on the local GPU, so every component that can
 * install it reads the same default-off local consent. Missing or unreadable
 * settings are deliberately fail-closed.
 */
export async function readCustomShaderConsent(context) {
    try {
        const storage = context?.grid?.modules?.get?.('core.storage')?.api;
        const settings = await storage?.getUserSettings?.();
        return settings?.allowCustomShaders === true;
    } catch {
        return false;
    }
}

export const GLSL_BODY_RULES = 'No preprocessor directives, loops, main(), return, discard, '
    + 'or direct framebuffer writes. Up to 32 KiB and 8 nested blocks.';

export const SHADER_UNIFORM_TYPE_OPTIONS = Object.freeze([
    { value: 'float', label: 'Float' },
    { value: 'integer', label: 'Integer' },
    { value: 'boolean', label: 'Boolean' },
    { value: 'vector2', label: 'Vector 2' },
    { value: 'vector3', label: 'Vector 3' },
    { value: 'vector4', label: 'Vector 4' },
    { value: 'color', label: 'Color' },
    { value: 'texture', label: 'Texture' }
]);

/**
 * A uniform's default is typed by the sibling `type` field, so the control has
 * to follow it. Nested conditionals read their containing struct, which keeps
 * one serialized `default` key instead of eight type-specific ones.
 */
export function shaderUniformDefaultSchema() {
    const when = (type, then, otherwise) => ({
        type: 'conditional', when: { property: 'type', equals: type }, then, else: otherwise
    });
    const axes = (length) => ({
        type: 'list', label: 'Default value', itemLabel: 'Component',
        minItems: length, maxItems: length,
        items: { type: 'number', label: 'Value', step: 0.01 }
    });
    return when('texture', { type: 'asset', label: 'Default texture', assetKind: 'image/' },
        when('color', { type: 'color', label: 'Default color' },
            when('boolean', { type: 'boolean', label: 'Default value' },
                when('integer', { type: 'integer', label: 'Default value', step: 1 },
                    when('vector2', { type: 'vector2', label: 'Default value', step: 0.01 },
                        when('vector3', { type: 'vector3', label: 'Default value', step: 0.01 },
                            when('vector4', axes(4),
                                { type: 'number', label: 'Default value', step: 0.01 })))))));
}

/** The authored uniform-declaration list every shader-asset editor shares. */
export function shaderUniformListSchema({ group = 'Uniforms', description } = {}) {
    return {
        type: 'list',
        label: 'Uniform declarations',
        group,
        description: description
            || 'Each entry becomes a GLSL uniform of the same name. Instances override the defaults below without re-hashing the asset.',
        itemLabel: 'Uniform',
        addLabel: '+ Declare a uniform',
        maxItems: 32,
        items: {
            type: 'struct',
            fields: {
                name: {
                    type: 'string', label: 'Name', maxLength: 64, default: '',
                    description: 'A GLSL identifier: letters, digits, and underscores, not starting with a digit.'
                },
                // A newly declared uniform has to start at a concrete type,
                // or the type-dependent fields below have nothing to match
                // and the row renders as if no type were chosen.
                type: {
                    type: 'enum', label: 'Type', default: 'float',
                    options: [...SHADER_UNIFORM_TYPE_OPTIONS]
                },
                default: shaderUniformDefaultSchema(),
                assetKind: {
                    type: 'string', label: 'Accepted file kind', maxLength: 128,
                    default: 'image/',
                    description: 'MIME prefix the texture picker filters by, e.g. image/.',
                    visibleWhen: { property: 'type', equals: 'texture' }
                },
                min: {
                    type: 'number', label: 'Minimum', step: 0.01, group: 'Range',
                    visibleWhen: { property: 'type', oneOf: ['float', 'integer'] }
                },
                max: {
                    type: 'number', label: 'Maximum', step: 0.01, group: 'Range',
                    visibleWhen: { property: 'type', oneOf: ['float', 'integer'] }
                }
            }
        }
    };
}

const GLSL_UNIFORM_TYPES = Object.freeze({
    float: 'float',
    integer: 'int',
    boolean: 'bool',
    vector2: 'vec2',
    vector3: 'vec3',
    vector4: 'vec4',
    color: 'vec3',
    texture: 'sampler2D'
});

const VERTEX_DECLARATIONS = `
// GRID content-addressed shader asset inputs
uniform float gridShaderTime;
uniform float gridShaderDeltaTime;
varying vec3 vGridShaderLocalPosition;
varying vec2 vGridShaderUv;
`;

const FRAGMENT_DECLARATIONS = `
// GRID content-addressed shader asset inputs
uniform float gridShaderTime;
uniform float gridShaderDeltaTime;
varying vec3 vGridShaderLocalPosition;
varying vec2 vGridShaderUv;
`;

function finite(value, fallback, min = -Infinity, max = Infinity) {
    const number = Number(value);
    return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
}

function injectBeforeMain(source, declarations) {
    const match = /void\s+main\s*\(\s*\)\s*\{/.exec(source || '');
    if (!match) return null;
    return `${source.slice(0, match.index)}${declarations}\n${source.slice(match.index)}`;
}

function missingUniformDeclarations(source, plan) {
    return plan.uniforms
        .filter((uniform) => !new RegExp(
            `uniform\\s+\\w+\\s+${uniform.name}\\s*;`
        ).test(source || ''))
        .map((uniform) => `uniform ${GLSL_UNIFORM_TYPES[uniform.type]} ${uniform.name};`)
        .join('\n');
}

export function injectShaderPlan(shader, plan) {
    const projectAnchor = '#include <project_vertex>';
    const opaqueAnchor = '#include <opaque_fragment>';
    if (!shader?.vertexShader?.includes(projectAnchor)
        || !shader?.fragmentShader?.includes(opaqueAnchor)) return false;
    const vertexDeclarations = missingUniformDeclarations(shader.vertexShader, plan);
    const fragmentDeclarations = missingUniformDeclarations(shader.fragmentShader, plan);
    const vertexPrelude = shader.vertexShader.includes('uniform float gridShaderTime;')
        ? vertexDeclarations
        : `${VERTEX_DECLARATIONS}\n${vertexDeclarations}`;
    const fragmentPrelude = shader.fragmentShader.includes('uniform float gridShaderTime;')
        ? fragmentDeclarations
        : `${FRAGMENT_DECLARATIONS}\n${fragmentDeclarations}`;
    const vertex = injectBeforeMain(
        shader.vertexShader,
        vertexPrelude
    );
    const fragment = injectBeforeMain(
        shader.fragmentShader,
        fragmentPrelude
    );
    if (!vertex || !fragment) return false;
    shader.vertexShader = vertex.replace(projectAnchor, `
{
    vec3 gridLocalPosition = transformed;
    vec2 gridUv = uv;
${plan.vertexBody || ''}
    vGridShaderLocalPosition = transformed;
    vGridShaderUv = uv;
}
${projectAnchor}`);
    shader.fragmentShader = fragment.replace(opaqueAnchor, `
{
    vec3 gridLocalPosition = vGridShaderLocalPosition;
    vec2 gridUv = vGridShaderUv;
${plan.fragmentBody || ''}
}
${opaqueAnchor}`);
    return true;
}

export function shaderUniformValue(definition, raw, textures) {
    const value = raw === undefined ? definition.default : raw;
    const bounded = (fallback = 0) => finite(value, fallback, definition.min ?? -Infinity,
        definition.max ?? Infinity);
    const vector = (length) => {
        const source = Array.isArray(value)
            ? value
            : value && typeof value === 'object'
                ? ['x', 'y', 'z', 'w'].map((key) => value[key])
                : [];
        const numbers = Array.from({ length }, (_, index) => finite(source[index], 0));
        if (length === 2) return new THREE.Vector2(...numbers);
        if (length === 3) return new THREE.Vector3(...numbers);
        return new THREE.Vector4(...numbers);
    };
    switch (definition.type) {
        case 'float': return bounded(0);
        case 'integer': return Math.round(bounded(0));
        case 'boolean': return value === true;
        case 'vector2': return vector(2);
        case 'vector3': return vector(3);
        case 'vector4': return vector(4);
        case 'color': {
            try { return new THREE.Color(typeof value === 'string' ? value : '#ffffff'); }
            catch { return new THREE.Color('#ffffff'); }
        }
        case 'texture': return textures?.get?.(definition.name)?.texture || null;
        default: return null;
    }
}

/** The blend/depth presentation a compiled plan asks its host material for. */
export function shaderLayerPresentation(plan, material) {
    const presentation = {
        transparent: material.transparent,
        depthTest: plan.depth !== false,
        depthWrite: material.depthWrite,
        alphaTest: material.alphaTest,
        blending: material.blending
    };
    if (plan.blend === 'opaque') {
        presentation.transparent = false;
        presentation.depthWrite = plan.depth !== false;
        presentation.alphaTest = 0;
        presentation.blending = THREE.NormalBlending;
    } else if (plan.blend === 'cutout') {
        presentation.transparent = false;
        presentation.depthWrite = plan.depth !== false;
        presentation.alphaTest = Math.max(0.001, material.alphaTest || 0.5);
        presentation.blending = THREE.NormalBlending;
    } else {
        presentation.transparent = true;
        presentation.depthWrite = false;
        presentation.alphaTest = 0;
        presentation.blending = plan.blend === 'additive'
            ? THREE.AdditiveBlending
            : plan.blend === 'multiply'
                ? THREE.MultiplyBlending
                : THREE.NormalBlending;
    }
    return presentation;
}

const MATERIAL_SHADER_COMPOSITORS = new WeakMap();
const MATERIAL_PRESENTATION_KEYS = Object.freeze([
    'transparent', 'depthTest', 'depthWrite', 'alphaTest', 'blending'
]);

function assignComposedPresentation(state, next) {
    const material = state.material;
    for (const key of MATERIAL_PRESENTATION_KEYS) {
        if (!state.appliedPresentation
            || Object.is(material[key], state.appliedPresentation[key])) {
            material[key] = next[key];
        }
    }
    state.appliedPresentation = { ...next };
}

export function registerMaterialShaderLayer(material, layer) {
    let state = MATERIAL_SHADER_COMPOSITORS.get(material);
    if (!state) {
        state = {
            material,
            baseHook: typeof material.onBeforeCompile === 'function'
                ? material.onBeforeCompile : null,
            baseCacheKey: typeof material.customProgramCacheKey === 'function'
                ? material.customProgramCacheKey : null,
            originalPresentation: Object.fromEntries(
                MATERIAL_PRESENTATION_KEYS.map((key) => [key, material[key]])
            ),
            appliedPresentation: null,
            layers: []
        };
        state.compileHook = function gridShaderAssetCompile(shader, renderer) {
            state.baseHook?.call(this, shader, renderer);
            // Snapshot the list so a diagnostic/status callback cannot mutate
            // iteration order during compilation.
            for (const current of [...state.layers]) {
                current.compile.call(this, shader, renderer);
            }
        };
        state.cacheHook = function gridShaderAssetCacheKey() {
            const inherited = state.baseCacheKey?.call?.(this) || '';
            return JSON.stringify([
                'grid-shader-assets-v2',
                inherited,
                ...state.layers.map((current) => current.cacheKey)
            ]);
        };
        MATERIAL_SHADER_COMPOSITORS.set(material, state);
    }
    state.layers.push(layer);
    material.onBeforeCompile = state.compileHook;
    material.customProgramCacheKey = state.cacheHook;
    assignComposedPresentation(state, layer.presentation);
    material.needsUpdate = true;

    let active = true;
    return () => {
        if (!active) return false;
        active = false;
        const index = state.layers.indexOf(layer);
        if (index < 0) return false;
        state.layers.splice(index, 1);
        const next = state.layers.at(-1);
        if (next) {
            // The shared dispatcher owns the callback regardless of which
            // component layer was removed first.
            material.onBeforeCompile = state.compileHook;
            material.customProgramCacheKey = state.cacheHook;
            assignComposedPresentation(state, next.presentation);
        } else {
            if (material.onBeforeCompile === state.compileHook) {
                if (state.baseHook) material.onBeforeCompile = state.baseHook;
                else delete material.onBeforeCompile;
            }
            if (material.customProgramCacheKey === state.cacheHook) {
                if (state.baseCacheKey) material.customProgramCacheKey = state.baseCacheKey;
                else delete material.customProgramCacheKey;
            }
            assignComposedPresentation(state, state.originalPresentation);
            MATERIAL_SHADER_COMPOSITORS.delete(material);
        }
        material.needsUpdate = true;
        return true;
    };
}
