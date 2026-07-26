import * as THREE from 'three';
import { selectRenderMaterialSlots } from '../../scene/RenderFeatureManager.js';
import {
    compileShaderAssetPlan,
    normalizeShaderAsset
} from '../../scene/ShaderAssetManager.js';
import { updateSharedPresentationTime } from '../SharedPresentationTime.js';

const SHADER_REPLICATION = Object.freeze({
    runtime: 'local-only',
    fields: { '*': 'authored-configuration' }
});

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

function clone(value, fallback = null) {
    try { return structuredClone(value); } catch {
        try { return JSON.parse(JSON.stringify(value)); } catch { return fallback; }
    }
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

function injectShaderPlan(shader, plan) {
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

function uniformValue(definition, raw, textures) {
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
        case 'texture': return textures.get(definition.name)?.texture || null;
        default: return null;
    }
}

function textureKey(value) {
    if (!value || typeof value !== 'object') return 'none';
    return JSON.stringify([
        String(value.hash || '').toLowerCase(),
        String(value.mimeType || '').toLowerCase(),
        String(value.name || '')
    ]);
}

const MATERIAL_SHADER_COMPOSITORS = new WeakMap();
const MATERIAL_VISIBILITY_OWNERS = new WeakMap();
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

function registerMaterialShaderLayer(material, layer) {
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

function hideMaterialForOwner(material, ownerToken) {
    let state = MATERIAL_VISIBILITY_OWNERS.get(material);
    if (!state) {
        state = { material, original: material.visible, owners: new Set() };
        MATERIAL_VISIBILITY_OWNERS.set(material, state);
    }
    state.owners.add(ownerToken);
    material.visible = false;
    let active = true;
    return () => {
        if (!active) return false;
        active = false;
        state.owners.delete(ownerToken);
        if (state.owners.size === 0) {
            if (material.visible === false) material.visible = state.original;
            MATERIAL_VISIBILITY_OWNERS.delete(material);
        }
        return true;
    };
}

export class ShaderAssetComponentRuntime {
    constructor(context) {
        this.context = context;
        this.assetHandle = null;
        this.feature = null;
        this.ownerToken = Symbol('shader-material');
        this.plan = null;
        this.records = new Map();
        this.fallbackMaterials = new Map();
        this.textures = new Map();
        this.uniformSets = new Set();
        this.generation = 0;
        this.destroyed = false;
        this.elapsed = 0;
        this.delta = 0;
        this.presentationTime = { time: 0, delta: 0, synchronized: false, clockId: '' };
        this.hash = '';
        this.lastError = '';
        this.schedule = [{
            id: 'shader-asset-uniforms',
            phase: 'render-adjacent',
            method: 'updateFrame',
            continuous: true,
            updateRateHz: 60,
            sleepWhenHidden: true,
            cost: { cpuMs: 0.05, gpu: 0.1 }
        }];
    }

    async start() {
        if (!this.context.object?.mesh?.traverse) {
            throw new Error('Shader Material requires renderable object materials');
        }
        return await this._apply();
    }

    async update() {
        return await this._apply();
    }

    async _apply() {
        const generation = ++this.generation;
        this.feature?.update?.({ enabled: false });
        this._restoreHooks();
        this.assetHandle?.release?.();
        this.assetHandle = null;
        this.plan = null;
        this.hash = '';
        this.lastError = '';
        await this._disposeTextures();
        if (this.destroyed || generation !== this.generation) return false;

        const properties = this.context.getComponent()?.properties || {};
        if (properties.enabled === false) {
            this.context.setStatus('ready', 'Shader asset is disabled');
            return true;
        }
        const scene = this.context.grid.modules.get('core.scene');
        if (!scene?.api?.registerShaderAsset) {
            throw new Error('The scene shader-asset service is unavailable');
        }
        try {
            const normalized = normalizeShaderAsset(properties.asset || {});
            this.assetHandle = await scene.api.registerShaderAsset(normalized, {
                expectedHash: properties.expectedHash || undefined
            });
            if (this.destroyed || generation !== this.generation) {
                this.assetHandle?.release?.();
                this.assetHandle = null;
                return false;
            }
            this.hash = this.assetHandle?.hash || '';
            this.plan = await this.assetHandle?.compile?.({
                owner: this.context.component.id,
                target: 'surface-material'
            });
            if (!this.plan) {
                const diagnostic = scene.api.getShaderDiagnostics?.();
                const record = diagnostic?.assets?.find?.((entry) => entry.hash === this.hash);
                this.lastError = record?.error || 'The shader asset used its declared fallback';
                this._applyFallback(normalized.fallback);
                this.context.setStatus('warning', this.lastError);
                return false;
            }
            await this._loadTextureUniforms(this.plan, properties.uniforms || {}, generation);
            if (this.destroyed || generation !== this.generation) return false;
            const selectors = Array.isArray(properties.materialSlots) && properties.materialSlots.length
                ? properties.materialSlots
                : this.plan.materialSlots;
            const slotCount = selectRenderMaterialSlots(this.context.object.mesh, selectors).length;
            const textureBytes = [...this.textures.values()].reduce((sum, entry) => {
                const image = entry.texture?.image;
                return sum + Math.max(0, Number(image?.width) || 0)
                    * Math.max(0, Number(image?.height) || 0) * 4;
            }, 0);
            const manager = scene.api.getRenderFeatureManager?.();
            const feature = {
                id: `shader-material:${this.context.component.id}`,
                type: 'shader-material',
                priority: properties.priority,
                enabled: true,
                cost: {
                    shaderPrograms: Math.max(1, slotCount),
                    textureBytes
                },
                config: { hash: this.hash, slots: slotCount },
                apply: () => {
                    this._restoreHooks();
                    this._installHooks(this.context.getComponent()?.properties || properties);
                },
                suspend: () => this._restoreHooks()
            };
            if (!this.feature && manager) this.feature = manager.register(this.ownerToken, feature);
            else if (this.feature) this.feature.update(feature);
            else this._installHooks(properties);
            const status = this.feature?.getStatus?.();
            this.context.setStatus(status?.active === false ? 'sleeping' : 'ready',
                `${slotCount} material slot${slotCount === 1 ? '' : 's'}; ${this.hash.slice(0, 12)}` +
                `${status?.reason === 'budget' ? '; budget-suspended' : ''}`);
            return true;
        } catch (error) {
            this.lastError = String(error?.message || error).slice(0, 2000);
            this.context.setStatus('error', this.lastError);
            return false;
        }
    }

    async _loadTextureUniforms(plan, overrides, generation) {
        const textureDefinitions = plan.uniforms.filter((uniform) => uniform.type === 'texture');
        await Promise.all(textureDefinitions.map(async (definition) => {
            const authored = overrides[definition.name] ?? definition.default;
            if (!authored || typeof authored !== 'object') return;
            const resolved = await this.context.resolveAsset(authored, `uniforms.${definition.name}`);
            if (this.destroyed || generation !== this.generation) {
                this.context.releaseAsset(resolved.referenceId);
                return;
            }
            const url = URL.createObjectURL(resolved.blob);
            let texture = null;
            try {
                texture = await new Promise((resolve, reject) => {
                    new THREE.TextureLoader().load(url, resolve, undefined, reject);
                });
            } finally {
                URL.revokeObjectURL(url);
            }
            if (this.destroyed || generation !== this.generation) {
                texture?.dispose?.();
                this.context.releaseAsset(resolved.referenceId);
                return;
            }
            texture.colorSpace = THREE.SRGBColorSpace;
            texture.needsUpdate = true;
            this.textures.set(definition.name, {
                key: textureKey(authored),
                texture,
                referenceId: resolved.referenceId
            });
        }));
    }

    _installHooks(properties) {
        const selectors = Array.isArray(properties.materialSlots) && properties.materialSlots.length
            ? properties.materialSlots
            : this.plan.materialSlots;
        const slots = selectRenderMaterialSlots(this.context.object.mesh, selectors);
        for (const slot of slots) {
            const material = slot.material;
            if (!material || this.records.has(material)) continue;
            const runtime = this;
            const compile = function gridShaderAssetLayerCompile(shader) {
                if (!injectShaderPlan(shader, runtime.plan)) {
                    runtime.lastError = 'The selected material does not expose standard surface shader hooks';
                    runtime.context.setStatus('warning', runtime.lastError);
                    return;
                }
                shader.uniforms.gridShaderTime = { value: runtime.elapsed };
                shader.uniforms.gridShaderDeltaTime = { value: runtime.delta };
                for (const definition of runtime.plan.uniforms) {
                    shader.uniforms[definition.name] = {
                        value: uniformValue(definition, properties.uniforms?.[definition.name], runtime.textures)
                    };
                }
                runtime.uniformSets.add(shader.uniforms);
            };
            const originalPresentation = {
                transparent: material.transparent,
                depthTest: material.depthTest,
                depthWrite: material.depthWrite,
                alphaTest: material.alphaTest,
                blending: material.blending
            };
            const appliedPresentation = { ...originalPresentation };
            appliedPresentation.depthTest = this.plan.depth !== false;
            if (this.plan.blend === 'opaque') {
                appliedPresentation.transparent = false;
                appliedPresentation.depthWrite = this.plan.depth !== false;
                appliedPresentation.alphaTest = 0;
                appliedPresentation.blending = THREE.NormalBlending;
            } else if (this.plan.blend === 'cutout') {
                appliedPresentation.transparent = false;
                appliedPresentation.depthWrite = this.plan.depth !== false;
                appliedPresentation.alphaTest = Math.max(0.001, material.alphaTest || 0.5);
                appliedPresentation.blending = THREE.NormalBlending;
            } else {
                appliedPresentation.transparent = true;
                appliedPresentation.depthWrite = false;
                appliedPresentation.alphaTest = 0;
                appliedPresentation.blending = this.plan.blend === 'additive'
                    ? THREE.AdditiveBlending
                    : this.plan.blend === 'multiply'
                        ? THREE.MultiplyBlending
                        : THREE.NormalBlending;
            }
            const dispose = registerMaterialShaderLayer(material, {
                ownerToken: this.ownerToken,
                cacheKey: this.hash,
                compile,
                presentation: appliedPresentation
            });
            this.records.set(material, { material, dispose });
        }
    }

    _applyFallback(fallback) {
        if (fallback !== 'hidden') return;
        for (const slot of selectRenderMaterialSlots(this.context.object?.mesh)) {
            if (!slot.material || this.fallbackMaterials.has(slot.material)) continue;
            this.fallbackMaterials.set(
                slot.material,
                hideMaterialForOwner(slot.material, this.ownerToken)
            );
        }
    }

    _restoreHooks() {
        for (const dispose of this.fallbackMaterials.values()) dispose?.();
        this.fallbackMaterials.clear();
        for (const record of this.records.values()) {
            record.dispose?.();
        }
        this.records.clear();
        this.uniformSets.clear();
    }

    async _disposeTextures() {
        for (const entry of this.textures.values()) {
            entry.texture?.dispose?.();
            if (entry.referenceId) this.context.releaseAsset(entry.referenceId);
        }
        this.textures.clear();
    }

    updateFrame(deltaTime = 0) {
        const properties = this.context.getComponent()?.properties || {};
        updateSharedPresentationTime(
            this.context,
            this.presentationTime,
            deltaTime,
            properties.syncTime !== false
        );
        this.delta = this.presentationTime.delta;
        this.elapsed = this.presentationTime.time;
        for (const uniforms of this.uniformSets) {
            if (uniforms.gridShaderTime) uniforms.gridShaderTime.value = this.elapsed;
            if (uniforms.gridShaderDeltaTime) uniforms.gridShaderDeltaTime.value = this.delta;
            for (const definition of this.plan?.uniforms || []) {
                if (uniforms[definition.name]) {
                    uniforms[definition.name].value = uniformValue(
                        definition,
                        properties.uniforms?.[definition.name],
                        this.textures
                    );
                }
            }
        }
    }

    getEditorState() {
        return {
            hash: this.hash,
            stage: this.plan?.stage || null,
            materialSlots: this.records.size,
            uniforms: this.plan?.uniforms?.map((uniform) => ({
                name: uniform.name,
                type: uniform.type,
                hasTexture: uniform.type !== 'texture' || this.textures.has(uniform.name)
            })) || [],
            fallback: this.plan?.fallback || null,
            error: this.lastError,
            feature: this.feature?.getStatus?.() || null
        };
    }

    async destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        this.generation++;
        this.feature?.destroy?.();
        this.feature = null;
        this._restoreHooks();
        this.assetHandle?.release?.();
        this.assetHandle = null;
        this.plan = null;
        await this._disposeTextures();
    }
}

export function createShaderAssetComponentDefinition() {
    return {
        type: 'shader-material',
        version: 1,
        displayName: 'Shader Material',
        category: 'Rendering',
        description: 'Applies a content-addressed, bounded surface shader asset to stable material slots with declared instance uniforms and exact hook restoration.',
        targets: ['object'],
        runtimeScope: 'visible',
        allowMultiple: true,
        replication: SHADER_REPLICATION,
        defaultProperties: {
            enabled: true,
            syncTime: true,
            priority: 0,
            expectedHash: '',
            materialSlots: [],
            uniforms: {},
            asset: {
                version: 1,
                name: 'Surface shader',
                stage: 'surface',
                vertexBody: '',
                fragmentBody: '',
                uniforms: [],
                materialSlots: [],
                blend: 'opaque',
                depth: true,
                compatibility: 'three-0.160',
                fallback: 'original'
            }
        },
        propertySchema: {
            enabled: { type: 'boolean' },
            syncTime: {
                type: 'boolean',
                label: 'Synchronize shader time',
                description: 'Resolve procedural time from the shared network clock.'
            },
            priority: { type: 'number', min: -1000, max: 1000 },
            expectedHash: { type: 'text', label: 'Expected SHA-256 (optional)' },
            materialSlots: { type: 'any', label: 'Material-slot selectors (JSON)' },
            uniforms: { type: 'any', label: 'Uniform instance overrides (JSON)' },
            asset: { type: 'any', label: 'Shader asset (JSON)' }
        },
        validate(component) {
            try {
                compileShaderAssetPlan(component?.properties?.asset || {});
                return [];
            } catch (error) {
                return [{ path: 'properties.asset', message: error?.message || String(error) }];
            }
        },
        createRuntime: (context) => new ShaderAssetComponentRuntime(context)
    };
}
