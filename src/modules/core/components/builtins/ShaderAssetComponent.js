// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import {
    indexRenderMaterialSlots,
    selectRenderMaterialSlots
} from '../../scene/RenderFeatureManager.js';
import {
    compileShaderAssetPlan,
    normalizeShaderAsset
} from '../../scene/ShaderAssetManager.js';
import { updateSharedPresentationTime } from '../SharedPresentationTime.js';
import {
    CUSTOM_SHADER_BLOCKED_MESSAGE,
    GLSL_BODY_RULES,
    assetHasAuthoredSource,
    injectShaderPlan,
    readCustomShaderConsent,
    registerMaterialShaderLayer,
    shaderAssetFallback,
    shaderLayerPresentation,
    shaderUniformListSchema,
    shaderUniformValue
} from './materialShaderLayer.js';

const SHADER_REPLICATION = Object.freeze({
    runtime: 'local-only',
    fields: { '*': 'authored-configuration' }
});

export {
    CUSTOM_SHADER_BLOCKED_MESSAGE,
    assetHasAuthoredSource,
    shaderAssetFallback
};

const SHADER_ASSET_SCHEMA = Object.freeze({
    type: 'struct',
    label: 'Shader asset',
    fields: {
        name: { type: 'string', label: 'Asset name', maxLength: 256 },
        stage: {
            type: 'enum', label: 'Stage',
            description: 'Only Surface compiles in this release; the others are reserved.',
            options: [
                { value: 'surface', label: 'Surface material' },
                { value: 'post-process', label: 'Post-process (reserved)' },
                { value: 'particle', label: 'Particle (reserved)' }
            ]
        },
        fragmentBody: {
            type: 'string', label: 'Fragment body', multiline: true, rows: 10,
            group: 'GLSL',
            description: `Runs per fragment before Three.js writes its output. Reads gridShaderTime, gridShaderDeltaTime, gridLocalPosition, gridUv, and your declared uniforms; modifies outgoingLight and diffuseColor.a. ${GLSL_BODY_RULES}`
        },
        vertexBody: {
            type: 'string', label: 'Vertex body', multiline: true, rows: 8,
            group: 'GLSL',
            description: `Runs per vertex before the projection. Reads the same inputs and may displace the vertex through "transformed". ${GLSL_BODY_RULES}`
        },
        uniforms: shaderUniformListSchema(),
        blend: {
            type: 'enum', label: 'Blend mode', group: 'Rendering',
            options: [
                { value: 'opaque', label: 'Opaque' },
                { value: 'cutout', label: 'Cutout' },
                { value: 'fade', label: 'Fade' },
                { value: 'additive', label: 'Additive' },
                { value: 'multiply', label: 'Multiply' }
            ]
        },
        depth: { type: 'boolean', label: 'Write depth', group: 'Rendering' },
        fallback: {
            type: 'enum', label: 'If the shader cannot run', group: 'Rendering',
            description: 'Used when compilation fails, the budget suspends it, or a viewer has not enabled Custom shaders.',
            options: [
                { value: 'original', label: 'Keep the original material' },
                { value: 'standard', label: 'Use a standard material' },
                { value: 'hidden', label: 'Hide the surface' }
            ]
        },
        materialSlots: {
            type: 'list',
            label: 'Default material slots',
            group: 'Rendering',
            description: 'Baked into the asset hash. The component-level slot picker overrides this per instance.',
            itemLabel: 'Slot',
            addLabel: '+ Add default slot',
            maxItems: 64,
            items: { type: 'string', label: 'Slot selector' }
        },
        compatibility: {
            type: 'string', label: 'Renderer compatibility', readOnly: true, group: 'Rendering',
            description: 'Only three-0.160 compiles in this release.'
        },
        version: { type: 'integer', label: 'Asset version', readOnly: true, group: 'Rendering' }
    }
});

function clone(value, fallback = null) {
    try { return structuredClone(value); } catch {
        try { return JSON.parse(JSON.stringify(value)); } catch { return fallback; }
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

const MATERIAL_VISIBILITY_OWNERS = new WeakMap();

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
        this.allowCustomShaders = false;
        this.customBlocked = false;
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

    /**
     * Authored GLSL from this asset compiles and runs on the local GPU, which is
     * the same exposure Material Surface gates behind the default-off Custom
     * shaders setting. core.components already refreshes this component type
     * when that setting changes; without this read the refresh had nothing to
     * act on and the consent control did not actually govern shader assets.
     */
    async _refreshCustomShaderPermission() {
        const allowed = await readCustomShaderConsent(this.context);
        if (!this.destroyed) this.allowCustomShaders = allowed;
        return allowed;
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
        this.customBlocked = false;
        await this._disposeTextures();
        if (this.destroyed || generation !== this.generation) return false;

        const properties = this.context.getComponent()?.properties || {};
        if (properties.enabled === false) {
            this.context.setStatus('ready', 'Shader asset is disabled');
            return true;
        }

        await this._refreshCustomShaderPermission();
        if (this.destroyed || generation !== this.generation) return false;
        if (!this.allowCustomShaders && assetHasAuthoredSource(properties.asset)) {
            // The authored source stays serialized and synchronized; only this
            // client declines to compile it, so consent needs no world edit.
            this.customBlocked = true;
            this._applyFallback(
                shaderAssetFallback(properties.asset),
                this._effectiveSlotSelectors(properties));
            this.context.setStatus('warning', CUSTOM_SHADER_BLOCKED_MESSAGE);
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
                this._applyFallback(
                    normalized.fallback,
                    this._effectiveSlotSelectors(properties, normalized));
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
            } catch (error) {
                // The entry only reaches this.textures once decoding succeeds,
                // so _disposeTextures cannot see this lease. Release it here or
                // every failed decode strands one for the runtime's life.
                this.context.releaseAsset(resolved.referenceId);
                throw error;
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
                        value: shaderUniformValue(
                            definition,
                            properties.uniforms?.[definition.name],
                            runtime.textures
                        )
                    };
                }
                runtime.uniformSets.add(shader.uniforms);
            };
            const dispose = registerMaterialShaderLayer(material, {
                ownerToken: this.ownerToken,
                cacheKey: this.hash,
                compile,
                presentation: shaderLayerPresentation(this.plan, material)
            });
            this.records.set(material, { material, dispose });
        }
    }

    /**
     * The slots this component actually drives: the instance's own selectors
     * when it has any, otherwise the ones the asset declares. An empty result
     * genuinely means every material.
     */
    _effectiveSlotSelectors(properties = {}, plan = null) {
        if (Array.isArray(properties.materialSlots) && properties.materialSlots.length) {
            return properties.materialSlots;
        }
        if (Array.isArray(plan?.materialSlots) && plan.materialSlots.length) {
            return plan.materialSlots;
        }
        const declared = properties.asset?.materialSlots;
        return Array.isArray(declared) ? declared : [];
    }

    /**
     * A fallback must cover exactly the slots the shader would have driven. A
     * hidden fallback that ignored the selectors would make an entire object
     * disappear for anyone who has not enabled custom shaders, even though the
     * shader itself only targeted one submesh.
     */
    _applyFallback(fallback, selectors = []) {
        if (fallback !== 'hidden') return;
        for (const slot of selectRenderMaterialSlots(this.context.object?.mesh, selectors)) {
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
                    uniforms[definition.name].value = shaderUniformValue(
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
            // Feeds the material-slot picker the same stable ids the runtime
            // selects with, so the field needs no hand-written selectors.
            slots: indexRenderMaterialSlots(this.context.object?.mesh)
                .filter((slot) => !slot.node.userData?.componentId)
                .map((slot) => ({ id: slot.id, label: slot.label })),
            // Drives the typed override editor: without a compiled plan it
            // falls back to the authored declarations so a shader can be set up
            // before it first compiles.
            uniforms: (this.plan?.uniforms
                || this.context.getComponent()?.properties?.asset?.uniforms
                || []).map((uniform) => ({
                name: uniform.name,
                type: uniform.type,
                min: uniform.min ?? null,
                max: uniform.max ?? null,
                assetKind: uniform.assetKind || 'image/',
                default: uniform.default ?? null,
                hasTexture: uniform.type !== 'texture' || this.textures.has(uniform.name)
            })),
            fallback: this.plan?.fallback || null,
            customBlocked: this.customBlocked,
            allowCustomShaders: this.allowCustomShaders,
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
            enabled: { type: 'boolean', label: 'Enabled' },
            syncTime: {
                type: 'boolean',
                label: 'Synchronize shader time',
                description: 'Resolve procedural time from the shared network clock.'
            },
            priority: {
                type: 'number', label: 'Budget priority', min: -1000, max: 1000, step: 1
            },
            expectedHash: {
                type: 'string', label: 'Expected SHA-256', maxLength: 64,
                description: 'Optional. Refuses the asset above unless it hashes to this value.'
            },
            materialSlots: {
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
            },
            uniforms: {
                type: 'object',
                editor: 'shader-uniforms',
                runtimeOptions: 'uniforms',
                label: 'Uniform values',
                description: 'Per-instance values for the uniforms this asset declares. Untouched uniforms use their declared default.'
            },
            asset: SHADER_ASSET_SCHEMA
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
