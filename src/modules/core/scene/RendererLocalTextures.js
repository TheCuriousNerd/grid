// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';

// CPU-backed textures can upload to every WebGL context. Render-target textures
// cannot: their image describes a size, not the pixels rendered into that size.
// Their producer supplies a recipe, with a revision tied to successful capture.
const textureSources = new WeakMap();

export function registerRendererTextureSource(texture, { kind = 'environment', getRevision, create } = {}) {
    if (!texture?.isRenderTargetTexture || typeof getRevision !== 'function' || typeof create !== 'function') {
        throw new TypeError('Renderer texture sources require a render-target texture and capture recipe');
    }
    textureSources.get(texture)?.dispose();
    const consumers = new Set();
    let disposed = false;
    const record = {
        kind, getRevision, create, consumers,
        dispose() {
            if (disposed) return;
            disposed = true;
            if (textureSources.get(texture) === record) textureSources.delete(texture);
            texture.removeEventListener?.('dispose', record.dispose);
            for (const dispose of [...consumers]) dispose();
            consumers.clear();
        }
    };
    textureSources.set(texture, record);
    texture.addEventListener?.('dispose', record.dispose);
    return record.dispose;
}

export class UnsupportedRendererTextureError extends Error {
    constructor() {
        super('A renderer-owned texture has no broadcast capture source. Its producer must register one.');
        this.name = 'UnsupportedRendererTextureError';
    }
}

/** Restore GPU state even when CubeCamera/PMREM rendering throws mid-capture. */
export function withRendererTargetState(renderer, render) {
    const state = {
        target: renderer.getRenderTarget?.() ?? null,
        face: renderer.getActiveCubeFace?.() || 0,
        mip: renderer.getActiveMipmapLevel?.() || 0,
        xr: renderer.xr?.enabled,
        autoClear: renderer.autoClear,
        viewport: renderer.getViewport?.(new THREE.Vector4())?.clone?.(),
        scissor: renderer.getScissor?.(new THREE.Vector4())?.clone?.(),
        scissorTest: renderer.getScissorTest?.(),
        clearColor: renderer.getClearColor?.(new THREE.Color())?.clone?.(),
        clearAlpha: renderer.getClearAlpha?.()
    };
    try { return render(); }
    finally {
        try { renderer.setRenderTarget?.(state.target, state.face, state.mip); }
        finally {
            if (renderer.xr) renderer.xr.enabled = state.xr;
            renderer.autoClear = state.autoClear;
            if (state.viewport) renderer.setViewport?.(state.viewport);
            if (state.scissor) renderer.setScissor?.(state.scissor);
            if (state.scissorTest !== undefined) renderer.setScissorTest?.(state.scissorTest);
            if (state.clearColor) renderer.setClearColor?.(state.clearColor,
                Number.isFinite(state.clearAlpha) ? state.clearAlpha : 1);
        }
    }
}

function sceneTextureBindings(scene) {
    const bindings = [];
    const visited = new WeakMap();
    const add = (object, key) => {
        if (!object?.[key]?.isTexture) return;
        let keys = visited.get(object);
        if (!keys) { keys = new Set(); visited.set(object, keys); }
        if (keys.has(key)) return;
        keys.add(key);
        bindings.push({ object, key, texture: object[key] });
    };
    add(scene, 'background');
    add(scene, 'environment');
    const materials = new Set();
    scene.traverseVisible?.((node) => {
        for (const material of Array.isArray(node.material) ? node.material : [node.material]) {
            if (material) materials.add(material);
        }
    });
    if (scene.overrideMaterial) materials.add(scene.overrideMaterial);
    for (const material of materials) {
        for (const key of Object.keys(material)) add(material, key);
        const uniformValues = new Set();
        const inspectUniform = (object, key) => {
            const value = object?.[key];
            if (value?.isTexture) { add(object, key); return; }
            if (!value || typeof value !== 'object' || ArrayBuffer.isView(value) || uniformValues.has(value)) return;
            uniformValues.add(value);
            for (const childKey of Object.keys(value)) inspectUniform(value, childKey);
        };
        for (const uniform of Object.values(material.uniforms || {})) inspectUniform(uniform, 'value');
    }
    return bindings;
}

/** One renderer owns every generated target and its own automatic PMREM cache. */
export class RendererLocalTextureCache {
    constructor(renderer) {
        this.renderer = renderer;
        this.entries = new Map();
        this.destroyed = false;
    }

    _entry(texture) {
        if (!texture?.isRenderTargetTexture) return null;
        const source = textureSources.get(texture);
        if (!source) throw new UnsupportedRendererTextureError();
        let entry = this.entries.get(texture);
        if (entry?.source === source) return entry;
        entry?.dispose();
        const resource = withRendererTargetState(this.renderer, () => source.create(this.renderer));
        if (!resource?.texture?.isTexture || resource.texture === texture
            || typeof resource.update !== 'function' || typeof resource.dispose !== 'function') {
            resource?.dispose?.();
            throw new TypeError('A renderer texture recipe must create independent, disposable pixels');
        }
        let disposed = false;
        entry = {
            source, resource, revision: Symbol('uncaptured'),
            dispose: () => {
                if (disposed) return;
                disposed = true;
                source.consumers.delete(entry.dispose);
                if (this.entries.get(texture) === entry) this.entries.delete(texture);
                resource.texture.dispose?.();
                resource.dispose();
            }
        };
        source.consumers.add(entry.dispose);
        this.entries.set(texture, entry);
        return entry;
    }

    render(scene, render, context = {}) {
        if (this.destroyed) throw new Error('Renderer texture cache is destroyed');
        const replacements = [];
        const used = new Set();
        try {
            // Allocate every local target before any probe captures the world,
            // so no capture can sample an original foreign-context texture.
            for (const binding of sceneTextureBindings(scene)) {
                const entry = this._entry(binding.texture);
                if (!entry) continue;
                used.add(entry);
                replacements.push(binding);
                binding.object[binding.key] = entry.resource.texture;
            }
            // Environment pixels must exist before reflection probes sample
            // them. Probe-to-probe reflections use the previous local capture,
            // just as the main renderer's sequential probe scheduler does.
            const ordered = [...used].sort((a, b) =>
                Number(a.source.kind === 'probe') - Number(b.source.kind === 'probe'));
            for (const entry of ordered) {
                const revision = entry.source.getRevision();
                if (entry.revision === revision) continue;
                withRendererTargetState(this.renderer, () => entry.resource.update({ scene, ...context }));
                entry.resource.texture.needsPMREMUpdate = true;
                entry.revision = revision;
            }
            return render();
        } finally {
            for (const { object, key, texture } of replacements.reverse()) object[key] = texture;
            for (const entry of [...this.entries.values()]) if (!used.has(entry)) entry.dispose();
        }
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        for (const entry of [...this.entries.values()]) entry.dispose();
    }
}
