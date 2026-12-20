// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
export const RENDER_FEATURE_LIMITS = Object.freeze({
    drawCalls: 2048,
    triangles: 5_000_000,
    textureBytes: 512 * 1024 * 1024,
    lights: 64,
    shadowLights: 8,
    decals: 128,
    probes: 16,
    postPasses: 16,
    shaderPrograms: 256,
    vfxEmitters: 128,
    particles: 20_000,
    ribbons: 64,
    eventQueue: 1024
});

const FEATURE_COST_KEYS = Object.freeze([
    'drawCalls', 'triangles', 'textureBytes', 'lights', 'shadowLights',
    'decals', 'probes', 'postPasses', 'shaderPrograms',
    'vfxEmitters', 'particles', 'ribbons'
]);

function finite(value, fallback, min = 0, max = Infinity) {
    const number = Number(value);
    return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
}

function clone(value, fallback = null) {
    try {
        return typeof structuredClone === 'function'
            ? structuredClone(value)
            : JSON.parse(JSON.stringify(value));
    } catch {
        return fallback;
    }
}

function stableId(value) {
    return String(value ?? '').trim().slice(0, 256);
}

function normalizedCost(value = {}) {
    return Object.fromEntries(FEATURE_COST_KEYS.map((key) => [
        key,
        finite(value[key], 0, 0, RENDER_FEATURE_LIMITS[key] * 4)
    ]));
}

function compareFeatures(a, b) {
    return b.priority - a.priority || a.stableKey.localeCompare(b.stableKey);
}

function addCost(target, value, multiplier = 1) {
    for (const key of FEATURE_COST_KEYS) target[key] += value[key] * multiplier;
}

function fits(usage, cost, limits) {
    return FEATURE_COST_KEYS.every((key) => usage[key] + cost[key] <= limits[key]);
}

function hasOwn(value, key) {
    return Object.prototype.hasOwnProperty.call(value || {}, key);
}

function orderedLayers(layers) {
    return [...layers.values()].sort((a, b) =>
        a.priority - b.priority || a.sequence - b.sequence);
}

const MATERIAL_SURFACE_ORIGINAL = Symbol.for('grid.materialSurface.original');

/** Resolve the authored material beneath Material / Surface's temporary wrapper. */
export function resolveRenderPresentationMaterial(material) {
    let current = material;
    const seen = new Set();
    while (current?.[MATERIAL_SURFACE_ORIGINAL] && !seen.has(current)) {
        seen.add(current);
        current = current[MATERIAL_SURFACE_ORIGINAL];
    }
    return current;
}

/**
 * Composes renderer-facing fields from independent component owners.
 *
 * Visibility has two deliberately different channels: `overrideVisible` is
 * used by LOD to select an authored representation, while `visible` is an AND
 * gate used by render-budget and distance-visibility policies. Other node
 * fields use deterministic priority/registration ordering. Material overlays
 * are applied to the authored material beneath Material / Surface's wrapper,
 * allowing that component to continue cloning and restoring its own material.
 */
export class RenderPresentationManager {
    constructor() {
        this.nodeStates = new Map();
        this.materialStates = new Map();
        this.ownerNodes = new Map();
        this.ownerMaterials = new Map();
        this.sequence = 0;
        this.destroyed = false;
    }

    setNode(ownerToken, node, patch = {}, options = {}) {
        if (this.destroyed || !node || ownerToken === null || ownerToken === undefined) return false;
        let state = this.nodeStates.get(node);
        if (!state) {
            state = {
                base: {
                    visible: node.visible !== false,
                    castShadow: node.castShadow === true,
                    receiveShadow: node.receiveShadow === true,
                    renderOrder: finite(node.renderOrder, 0, -10000, 10000),
                    frustumCulled: node.frustumCulled !== false,
                    layerMask: finite(node.layers?.mask, 1, 1, 0x7fffffff)
                },
                layers: new Map()
            };
            this.nodeStates.set(node, state);
        }
        state.layers.set(ownerToken, {
            patch: { ...(state.layers.get(ownerToken)?.patch || {}), ...(patch || {}) },
            priority: finite(options.priority, state.layers.get(ownerToken)?.priority || 0, -10000, 10000),
            sequence: state.layers.get(ownerToken)?.sequence || ++this.sequence
        });
        if (!this.ownerNodes.has(ownerToken)) this.ownerNodes.set(ownerToken, new Set());
        this.ownerNodes.get(ownerToken).add(node);
        this._applyNode(node, state);
        return true;
    }

    setMaterial(ownerToken, material, patch = {}, options = {}) {
        material = resolveRenderPresentationMaterial(material);
        if (this.destroyed || !material || ownerToken === null || ownerToken === undefined) return false;
        let state = this.materialStates.get(material);
        if (!state) {
            state = {
                base: {
                    color: material.color?.clone?.() || null,
                    opacity: finite(material.opacity, 1, 0, 1),
                    transparent: material.transparent === true,
                    depthWrite: material.depthWrite !== false,
                    wireframe: material.wireframe === true,
                    envMap: material.envMap || null,
                    envMapIntensity: finite(material.envMapIntensity, 1, 0, 100)
                },
                layers: new Map()
            };
            this.materialStates.set(material, state);
        }
        state.layers.set(ownerToken, {
            patch: { ...(state.layers.get(ownerToken)?.patch || {}), ...(patch || {}) },
            priority: finite(options.priority, state.layers.get(ownerToken)?.priority || 0, -10000, 10000),
            sequence: state.layers.get(ownerToken)?.sequence || ++this.sequence
        });
        if (!this.ownerMaterials.has(ownerToken)) this.ownerMaterials.set(ownerToken, new Set());
        this.ownerMaterials.get(ownerToken).add(material);
        this._applyMaterial(material, state);
        return true;
    }

    _applyNode(node, state) {
        const layers = orderedLayers(state.layers);
        let overrideVisible = state.base.visible;
        let visible = true;
        const result = { ...state.base };
        for (const { patch } of layers) {
            if (hasOwn(patch, 'overrideVisible')) overrideVisible = patch.overrideVisible !== false;
            if (hasOwn(patch, 'visible')) visible = visible && patch.visible !== false;
            for (const key of ['castShadow', 'receiveShadow', 'renderOrder', 'frustumCulled', 'layerMask']) {
                if (hasOwn(patch, key)) result[key] = patch[key];
            }
        }
        node.visible = overrideVisible && visible;
        node.castShadow = result.castShadow === true;
        node.receiveShadow = result.receiveShadow === true;
        node.renderOrder = Math.round(finite(result.renderOrder, state.base.renderOrder, -10000, 10000));
        node.frustumCulled = result.frustumCulled !== false;
        if (node.layers) {
            node.layers.mask = Math.max(1, Math.round(finite(
                result.layerMask, state.base.layerMask, 1, 0x7fffffff
            )));
        }
    }

    _applyMaterial(material, state) {
        const layers = orderedLayers(state.layers);
        const previous = {
            transparent: material.transparent,
            depthWrite: material.depthWrite,
            wireframe: material.wireframe,
            envMap: material.envMap
        };
        if (state.base.color && material.color?.copy) material.color.copy(state.base.color);
        let opacity = state.base.opacity;
        let transparent = state.base.transparent;
        let depthWrite = state.base.depthWrite;
        let wireframe = state.base.wireframe;
        let envMap = state.base.envMap;
        let envMapIntensity = state.base.envMapIntensity;
        for (const { patch } of layers) {
            if (patch.tint && material.color?.multiply) {
                try { material.color.multiply(new material.color.constructor(patch.tint)); } catch { /* invalid tint is ignored */ }
            }
            if (patch.overrideOpacity === true) {
                opacity = finite(patch.opacity, opacity, 0, 1);
                transparent = opacity < 1;
                depthWrite = opacity >= 1;
            }
            if (hasOwn(patch, 'wireframe')) wireframe = patch.wireframe === true;
            if (hasOwn(patch, 'envMap')) envMap = patch.envMap || null;
            if (hasOwn(patch, 'envMapIntensity')) {
                envMapIntensity = finite(patch.envMapIntensity, envMapIntensity, 0, 100);
            }
        }
        if ('opacity' in material) material.opacity = opacity;
        if ('transparent' in material) material.transparent = transparent;
        if ('depthWrite' in material) material.depthWrite = depthWrite;
        if ('wireframe' in material) material.wireframe = wireframe;
        if ('envMap' in material) material.envMap = envMap;
        if ('envMapIntensity' in material) material.envMapIntensity = envMapIntensity;
        if (previous.transparent !== material.transparent
            || previous.depthWrite !== material.depthWrite
            || previous.wireframe !== material.wireframe
            || previous.envMap !== material.envMap) material.needsUpdate = true;
    }

    clearNodeOwner(ownerToken) {
        const nodes = [...(this.ownerNodes.get(ownerToken) || [])];
        this.ownerNodes.delete(ownerToken);
        for (const node of nodes) {
            const state = this.nodeStates.get(node);
            if (!state) continue;
            state.layers.delete(ownerToken);
            if (state.layers.size) this._applyNode(node, state);
            else {
                this._applyNode(node, state);
                this.nodeStates.delete(node);
            }
        }
        return nodes.length;
    }

    clearMaterialOwner(ownerToken) {
        const materials = [...(this.ownerMaterials.get(ownerToken) || [])];
        this.ownerMaterials.delete(ownerToken);
        for (const material of materials) {
            const state = this.materialStates.get(material);
            if (!state) continue;
            state.layers.delete(ownerToken);
            if (state.layers.size) this._applyMaterial(material, state);
            else {
                this._applyMaterial(material, state);
                this.materialStates.delete(material);
            }
        }
        return materials.length;
    }

    clearOwner(ownerToken) {
        return this.clearNodeOwner(ownerToken) + this.clearMaterialOwner(ownerToken);
    }

    destroy() {
        if (this.destroyed) return false;
        for (const owner of new Set([...this.ownerNodes.keys(), ...this.ownerMaterials.keys()])) {
            this.clearOwner(owner);
        }
        this.destroyed = true;
        return true;
    }
}

/**
 * Scene-owned feature registry. Components lend serializable descriptions and
 * opaque owner tokens; one arbiter applies priorities and cost ceilings so no
 * component can replace shared renderer state or silently exceed GPU policy.
 */
export class RenderFeatureManager {
    constructor(options = {}) {
        this.limits = { ...RENDER_FEATURE_LIMITS, ...(options.limits || {}) };
        this.features = new Map();
        this.ownerIndex = new Map();
        this.listeners = new Set();
        this.sequence = 0;
        this.destroyed = false;
        this.usage = normalizedCost();
        this.dropped = 0;
        this.presentation = options.presentation || new RenderPresentationManager();
    }

    register(ownerToken, raw = {}) {
        if (this.destroyed) throw new Error('Render feature manager is destroyed');
        if (ownerToken === null || ownerToken === undefined) {
            throw new TypeError('Render features require an opaque owner token');
        }
        const featureId = stableId(raw.id || `feature-${++this.sequence}`);
        if (!featureId) throw new TypeError('Render features require an id');
        const existing = this.features.get(featureId);
        if (existing && existing.ownerToken !== ownerToken) {
            throw new Error(`Render feature '${featureId}' belongs to another owner`);
        }
        const record = existing || {
            id: featureId,
            ownerToken,
            registration: ++this.sequence,
            active: false,
            reason: 'pending',
            failed: false,
            dirty: true
        };
        Object.assign(record, this._normalizeFeature(raw, record));
        record.failed = false;
        record.error = '';
        record.dirty = true;
        this.features.set(featureId, record);
        if (!this.ownerIndex.has(ownerToken)) this.ownerIndex.set(ownerToken, new Set());
        this.ownerIndex.get(ownerToken).add(featureId);
        this._allocate();
        let alive = true;
        return {
            id: featureId,
            update: (patch) => {
                if (!alive) return false;
                return this.update(ownerToken, featureId, patch);
            },
            getStatus: () => this.getStatus(featureId),
            destroy: () => {
                if (!alive) return false;
                alive = false;
                return this.unregister(ownerToken, featureId);
            }
        };
    }

    _normalizeFeature(raw, previous = {}) {
        const type = stableId(raw.type || previous.type || 'generic');
        return {
            type,
            stableKey: stableId(raw.stableKey || previous.stableKey || raw.id || previous.id),
            priority: finite(raw.priority, previous.priority || 0, -10000, 10000),
            enabled: raw.enabled !== false,
            cost: normalizedCost(raw.cost || previous.cost),
            config: clone(raw.config ?? previous.config ?? {}, {}),
            apply: typeof raw.apply === 'function' ? raw.apply : previous.apply || null,
            suspend: typeof raw.suspend === 'function' ? raw.suspend : previous.suspend || null,
            dispose: typeof raw.dispose === 'function' ? raw.dispose : previous.dispose || null,
            diagnostics: clone(raw.diagnostics ?? previous.diagnostics ?? {}, {})
        };
    }

    update(ownerToken, featureId, patch = {}) {
        const record = this.features.get(stableId(featureId));
        if (!record || record.ownerToken !== ownerToken) return false;
        Object.assign(record, this._normalizeFeature({ ...record, ...patch }, record));
        record.failed = false;
        record.error = '';
        record.dirty = true;
        this._allocate();
        return true;
    }

    _allocate() {
        let usage = normalizedCost();
        let selected = new Set();
        let retry = true;
        while (retry) {
            retry = false;
            usage = normalizedCost();
            selected = new Set();
            const records = [...this.features.values()]
                .filter((record) => record.enabled && !record.failed)
                .sort(compareFeatures);
            for (const record of records) {
                if (!fits(usage, record.cost, this.limits)) continue;
                selected.add(record.id);
                addCost(usage, record.cost);
            }

            for (const record of this.features.values()) {
                const next = selected.has(record.id);
                if (!next) {
                    const reason = record.failed ? 'error' : record.enabled ? 'budget' : 'disabled';
                    if (record.active || record.reason === 'pending') {
                        try { record.suspend?.(reason); } catch (error) {
                            record.cleanupError = String(error?.message || error).slice(0, 2000);
                        }
                    }
                    record.active = false;
                    record.reason = reason;
                    continue;
                }
                if (record.active && !record.dirty) {
                    record.reason = 'active';
                    continue;
                }
                try {
                    record.apply?.(clone(record.config, {}));
                    record.active = true;
                    record.reason = 'active';
                    record.error = '';
                    record.dirty = false;
                } catch (error) {
                    record.active = false;
                    record.failed = true;
                    record.reason = 'error';
                    record.error = String(error?.message || error).slice(0, 2000);
                    record.dirty = false;
                    try { record.suspend?.('error'); } catch { /* retain the apply error */ }
                    retry = true;
                }
            }
        }
        this.dropped = [...this.features.values()].filter((record) => !record.active).length;
        this.usage = usage;
        this._emit();
    }

    unregister(ownerToken, featureId) {
        const record = this.features.get(stableId(featureId));
        if (!record || record.ownerToken !== ownerToken) return false;
        this.features.delete(record.id);
        const owned = this.ownerIndex.get(ownerToken);
        owned?.delete(record.id);
        if (owned && !owned.size) this.ownerIndex.delete(ownerToken);
        try {
            if (record.active) record.suspend?.('removed');
            record.dispose?.();
        } catch { /* cleanup remains best effort and idempotent */ }
        this._allocate();
        return true;
    }

    purgeOwner(ownerToken) {
        const ids = [...(this.ownerIndex.get(ownerToken) || [])];
        let count = 0;
        for (const id of ids) if (this.unregister(ownerToken, id)) count++;
        return count;
    }

    getStatus(featureId) {
        const record = this.features.get(stableId(featureId));
        return record ? {
            id: record.id,
            type: record.type,
            active: record.active,
            reason: record.reason,
            error: record.error || '',
            cost: { ...record.cost },
            diagnostics: clone(record.diagnostics, {})
        } : null;
    }

    getDiagnostics() {
        return {
            limits: { ...this.limits },
            usage: { ...this.usage },
            registered: this.features.size,
            active: [...this.features.values()].filter((record) => record.active).length,
            dropped: this.dropped,
            features: [...this.features.values()].sort(compareFeatures).map((record) =>
                this.getStatus(record.id))
        };
    }

    onChange(listener) {
        if (typeof listener !== 'function') return () => false;
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    _emit() {
        const snapshot = this.getDiagnostics();
        for (const listener of this.listeners) {
            try { listener(snapshot); } catch { /* diagnostics cannot break rendering */ }
        }
    }

    destroy() {
        if (this.destroyed) return false;
        this.destroyed = true;
        for (const record of this.features.values()) {
            try {
                if (record.active) record.suspend?.('manager-destroyed');
                record.dispose?.();
            } catch { /* cleanup all remaining owners */ }
        }
        this.features.clear();
        this.ownerIndex.clear();
        this.listeners.clear();
        this.presentation?.destroy?.();
        this.usage = normalizedCost();
        return true;
    }
}

/**
 * A mesh's path relative to the root it was indexed from.
 *
 * The walk stops at `root` rather than at the scene. Grid's scene is flat —
 * every object's mesh is a direct child of it — so a path that kept climbing
 * would begin with the host object's index among its scene siblings, and a
 * saved slot selector would silently stop matching the moment any unrelated
 * object was added or removed. Relative to the object's own mesh, the path
 * describes the model and nothing else.
 */
function childPath(node, root) {
    const names = [];
    for (let current = node; current && current !== root && current.parent; current = current.parent) {
        const index = current.parent.children?.indexOf?.(current) ?? 0;
        names.push(`${String(current.name || current.type || 'node').replaceAll('/', '_')}[${index}]`);
    }
    return names.reverse().join('/');
}

/** Stable material slots use model-node path plus local material index. */
export function indexRenderMaterialSlots(root) {
    const slots = [];
    root?.traverse?.((node) => {
        if (!node?.isMesh || !node.material) return;
        const materials = Array.isArray(node.material) ? node.material : [node.material];
        materials.forEach((material, materialIndex) => {
            const path = childPath(node, root) || 'root';
            slots.push({
                id: `${path}#${materialIndex}`,
                path,
                materialIndex,
                node,
                material,
                label: material?.name || `${node.name || 'Mesh'} ${materialIndex + 1}`
            });
        });
    });
    return slots.sort((a, b) => a.id.localeCompare(b.id));
}

export function selectRenderMaterialSlots(root, selectors = []) {
    const slots = indexRenderMaterialSlots(root);
    const rules = Array.isArray(selectors) ? selectors.filter(Boolean) : [];
    if (!rules.length) return slots;
    return slots.filter((slot) => rules.some((rule) => {
        if (typeof rule === 'string') return rule === slot.id || rule === slot.path;
        if (rule.id && rule.id !== slot.id) return false;
        if (rule.path && rule.path !== slot.path) return false;
        if (Number.isInteger(rule.materialIndex) && rule.materialIndex !== slot.materialIndex) return false;
        if (rule.name && rule.name !== slot.material?.name) return false;
        return true;
    }));
}

export function selectLODLevel(levels = [], distance = 0, screenFraction = null) {
    const ordered = (Array.isArray(levels) ? levels : [])
        .map((level, index) => ({
            ...level,
            index,
            distance: finite(level?.distance, 0, 0),
            screenFraction: finite(level?.screenFraction, 0, 0, 1)
        }))
        .sort((a, b) => a.distance - b.distance || b.screenFraction - a.screenFraction || a.index - b.index);
    if (!ordered.length) return null;
    let selected = ordered[0];
    for (const level of ordered) {
        if (screenFraction !== null && level.screenFraction > 0) {
            if (screenFraction <= level.screenFraction) selected = level;
        } else if (distance >= level.distance) {
            selected = level;
        }
    }
    return selected;
}
