// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
export const SHADER_ASSET_LIMITS = Object.freeze({
    maxAssets: 128,
    maxSourceBytes: 32 * 1024,
    maxUniforms: 32,
    maxTextureUniforms: 8,
    maxPasses: 16,
    maxDiagnostics: 128
});

const UNIFORM_TYPES = new Set([
    'float', 'integer', 'boolean', 'vector2', 'vector3', 'vector4', 'color', 'texture'
]);

const SHADER_STAGES = new Set(['surface', 'post-process', 'particle']);
const SHADER_BLEND_MODES = new Set(['opaque', 'cutout', 'fade', 'additive', 'multiply']);
const SHADER_FALLBACKS = new Set(['original', 'standard', 'hidden']);

function clone(value, fallback = null) {
    try {
        return typeof structuredClone === 'function'
            ? structuredClone(value)
            : JSON.parse(JSON.stringify(value));
    } catch {
        return fallback;
    }
}

function utf8Bytes(value) {
    return new TextEncoder().encode(String(value ?? '')).byteLength;
}

function canonical(value) {
    if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
    if (value && typeof value === 'object') {
        return `{${Object.keys(value).sort().map((key) =>
            `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
    }
    return JSON.stringify(value);
}

function boundedJSON(value, label, { maxBytes = 4096, maxDepth = 8 } = {}) {
    const visit = (candidate, depth) => {
        if (depth > maxDepth) throw new RangeError(`${label} exceeds ${maxDepth} nested levels`);
        if (candidate === null || typeof candidate === 'string'
            || typeof candidate === 'boolean') return candidate;
        if (typeof candidate === 'number') {
            if (!Number.isFinite(candidate)) throw new TypeError(`${label} contains a non-finite number`);
            return candidate;
        }
        if (Array.isArray(candidate)) {
            if (candidate.length > 64) throw new RangeError(`${label} contains too many values`);
            return candidate.map((item) => visit(item, depth + 1));
        }
        if (candidate && typeof candidate === 'object') {
            const entries = Object.entries(candidate);
            if (entries.length > 64) throw new RangeError(`${label} contains too many fields`);
            return Object.fromEntries(entries.map(([key, item]) => [
                String(key).slice(0, 128),
                visit(item, depth + 1)
            ]));
        }
        throw new TypeError(`${label} must be cloneable JSON data`);
    };
    const normalized = visit(value, 0);
    if (utf8Bytes(canonical(normalized)) > maxBytes) {
        throw new RangeError(`${label} exceeds ${maxBytes} UTF-8 bytes`);
    }
    return normalized;
}

async function sha256(value) {
    const bytes = new TextEncoder().encode(value);
    if (!globalThis.crypto?.subtle) throw new Error('SHA-256 is unavailable in this runtime');
    const result = await globalThis.crypto.subtle.digest('SHA-256', bytes);
    return [...new Uint8Array(result)].map((part) => part.toString(16).padStart(2, '0')).join('');
}

/**
 * An absent uniform bound stays absent. Number(null) is 0 and passes an
 * isFinite check, so normalizing an already-normalized asset would otherwise
 * turn "no minimum" into "minimum 0" — clamping an unranged uniform and, worse,
 * changing the asset hash on the second pass so expectedHash stops matching.
 */
function optionalBound(value) {
    if (value === null || value === undefined || value === '') return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
}

function validateBody(source, label, limits) {
    const text = String(source || '');
    if (utf8Bytes(text) > limits.maxSourceBytes) {
        throw new RangeError(`${label} exceeds ${limits.maxSourceBytes} UTF-8 bytes`);
    }
    const stripped = text
        .replace(/\\\r?\n/g, '')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/[^\n\r]*/g, '');
    if (/^\s*#/m.test(stripped)) throw new TypeError(`${label} cannot contain preprocessor directives`);
    if (/\b(?:for|while|do)\b/i.test(stripped)) throw new TypeError(`${label} cannot contain loops`);
    if (/\bmain\s*\(/i.test(stripped)) throw new TypeError(`${label} cannot define or call main()`);
    if (/\b(?:return|discard)\b/i.test(stripped)) throw new TypeError(`${label} cannot exit its bounded hook`);
    if (/\bgl_(?:FragData|FragDepth|SampleMask)\b/i.test(stripped)) {
        throw new TypeError(`${label} cannot write protected framebuffer outputs`);
    }
    if (/\b(?:gl_Position|gl_FragColor|pc_fragColor)\b/i.test(stripped)
        || /\bimageStore\s*\(/i.test(stripped)) {
        throw new TypeError(`${label} must modify only the values exposed by its shader hook`);
    }
    let depth = 0;
    let maxDepth = 0;
    for (const character of stripped) {
        if (character === '{') maxDepth = Math.max(maxDepth, ++depth);
        if (character === '}' && --depth < 0) throw new TypeError(`${label} has unbalanced braces`);
    }
    if (depth !== 0) throw new TypeError(`${label} has unbalanced braces`);
    if (maxDepth > 8) throw new RangeError(`${label} exceeds 8 nested blocks`);
    return text;
}

function normalizeMaterialSelector(selector) {
    if (typeof selector === 'string') {
        const value = selector.trim().slice(0, 512);
        return value || null;
    }
    if (!selector || typeof selector !== 'object' || Array.isArray(selector)) return null;
    const normalized = {};
    for (const key of ['id', 'path', 'name']) {
        if (typeof selector[key] === 'string' && selector[key].trim()) {
            normalized[key] = selector[key].trim().slice(0, 512);
        }
    }
    if (Number.isInteger(selector.materialIndex)
        && selector.materialIndex >= 0 && selector.materialIndex <= 1024) {
        normalized.materialIndex = selector.materialIndex;
    }
    return Object.keys(normalized).length ? normalized : null;
}

function normalizeUniformDefault(uniform, index) {
    const label = `Shader uniform ${uniform.name || index + 1}`;
    const value = boundedJSON(uniform.default ?? null, `${label} default`);
    const numbers = (length, fallback = 0) => {
        const source = Array.isArray(value)
            ? value
            : value && typeof value === 'object'
                ? ['x', 'y', 'z', 'w'].map((key) => value[key])
                : [];
        return Array.from({ length }, (_, item) => {
            const number = Number(source[item]);
            return Number.isFinite(number) ? number : fallback;
        });
    };
    switch (uniform.type) {
        case 'float':
            return Number.isFinite(Number(value)) ? Number(value) : 0;
        case 'integer':
            return Number.isFinite(Number(value)) ? Math.round(Number(value)) : 0;
        case 'boolean':
            return value === true;
        case 'vector2':
            return numbers(2);
        case 'vector3':
            return numbers(3);
        case 'vector4':
            return numbers(4);
        case 'color':
            return typeof value === 'string' ? value.slice(0, 64) : '#ffffff';
        case 'texture':
            return value && typeof value === 'object' && !Array.isArray(value)
                ? boundedJSON(value, `${label} texture reference`, { maxBytes: 2048, maxDepth: 4 })
                : null;
        default:
            return null;
    }
}

export function normalizeShaderAsset(raw = {}, options = {}) {
    const limits = { ...SHADER_ASSET_LIMITS, ...(options.limits || {}) };
    const uniforms = (Array.isArray(raw.uniforms) ? raw.uniforms : [])
        .slice(0, limits.maxUniforms)
        .map((uniform, index) => {
            const normalized = {
                name: String(uniform?.name || '').trim().slice(0, 64),
                type: UNIFORM_TYPES.has(uniform?.type) ? uniform.type : 'float',
                default: null,
                min: optionalBound(uniform?.min),
                max: optionalBound(uniform?.max),
                assetKind: String(uniform?.assetKind || 'image/').slice(0, 128)
            };
            normalized.default = normalizeUniformDefault({
                ...normalized,
                default: uniform?.default
            }, index);
            return normalized;
        })
        .filter((uniform) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(uniform.name));
    if (new Set(uniforms.map((uniform) => uniform.name)).size !== uniforms.length) {
        throw new TypeError('Shader uniform names must be unique');
    }
    if (uniforms.filter((uniform) => uniform.type === 'texture').length > limits.maxTextureUniforms) {
        throw new RangeError(`Shader assets support at most ${limits.maxTextureUniforms} textures`);
    }
    const selectors = (Array.isArray(raw.materialSlots) ? raw.materialSlots : [])
        .slice(0, 64)
        .map(normalizeMaterialSelector)
        .filter(Boolean);
    return {
        version: 1,
        name: String(raw.name || 'Shader asset').slice(0, 256),
        stage: SHADER_STAGES.has(raw.stage) ? raw.stage : 'surface',
        vertexBody: validateBody(raw.vertexBody, 'Vertex body', limits),
        fragmentBody: validateBody(raw.fragmentBody, 'Fragment body', limits),
        uniforms,
        materialSlots: selectors,
        blend: SHADER_BLEND_MODES.has(raw.blend) ? raw.blend : 'opaque',
        depth: raw.depth !== false,
        compatibility: String(raw.compatibility || 'three-0.160').slice(0, 128),
        fallback: SHADER_FALLBACKS.has(raw.fallback) ? raw.fallback : 'original'
    };
}

/**
 * Produces an immutable renderer-neutral compile plan. The material runtime
 * owns renderer hooks and GPU validation; this stage guarantees that source,
 * uniforms, compatibility, and fallback policy were all bounded first.
 */
export function compileShaderAssetPlan(raw, options = {}) {
    const asset = normalizeShaderAsset(raw, options);
    if (asset.compatibility !== 'three-0.160') {
        throw new Error(`Unsupported shader compatibility '${asset.compatibility}'`);
    }
    if (asset.stage !== 'surface') {
        throw new Error(`Shader stage '${asset.stage}' cannot be applied to a surface material`);
    }
    const plan = {
        version: 1,
        stage: asset.stage,
        vertexBody: asset.vertexBody,
        fragmentBody: asset.fragmentBody,
        uniforms: asset.uniforms.map((uniform) => ({ ...uniform })),
        materialSlots: clone(asset.materialSlots, []),
        blend: asset.blend,
        depth: asset.depth,
        fallback: asset.fallback,
        compatibility: asset.compatibility
    };
    return Object.freeze(plan);
}

export async function hashShaderAsset(raw, options = {}) {
    return await sha256(canonical(normalizeShaderAsset(raw, options)));
}

export function normalizePostProcessAsset(raw = {}, options = {}) {
    const limits = { ...SHADER_ASSET_LIMITS, ...(options.limits || {}) };
    const passes = (Array.isArray(raw.passes) ? raw.passes : [])
        .slice(0, limits.maxPasses)
        .map((pass, index) => {
            const effect = String(pass?.effect || pass?.preset || 'none').trim().slice(0, 128);
            return {
                id: String(pass?.id || `pass-${index}`).trim().slice(0, 128),
                order: Number.isFinite(Number(pass?.order)) ? Number(pass.order) : index,
                enabled: pass?.enabled !== false,
                effect,
                intensity: Number.isFinite(Number(pass?.intensity))
                    ? Math.min(1, Math.max(0, Number(pass.intensity)))
                    : 1,
                fragmentBody: effect === 'custom'
                    ? validateBody(pass?.fragmentBody, `Post-process pass ${index + 1}`, limits)
                    : '',
                parameters: boundedJSON(pass?.parameters || {},
                    `Post-process pass ${index + 1} parameters`, { maxBytes: 4096, maxDepth: 6 }),
                inputs: [...new Set((Array.isArray(pass?.inputs) ? pass.inputs : [])
                    .filter((input) => ['color', 'depth', 'normal', 'motion'].includes(input)))],
                resolutionScale: Math.min(1, Math.max(0.25,
                    Number(pass?.resolutionScale) || 1)),
                fusionGroup: String(pass?.fusionGroup || '').trim().slice(0, 64),
                placement: pass?.placement === 'post-tone-map'
                    ? 'post-tone-map' : 'pre-tone-map'
            };
        });
    if (passes.some((pass, index) => passes.findIndex((item) => item.id === pass.id) !== index)) {
        throw new TypeError('Post-process pass ids must be unique');
    }
    return {
        version: 1,
        name: String(raw.name || 'Post-process asset').slice(0, 256),
        compatibility: String(raw.compatibility || 'three-0.160').slice(0, 128),
        passes
    };
}

export async function hashPostProcessAsset(raw, options = {}) {
    return await sha256(canonical(normalizePostProcessAsset(raw, options)));
}

/** Reusable content-addressed post-process assets; instances remain owner scoped. */
export class PostProcessAssetManager {
    constructor(options = {}) {
        this.limits = { ...SHADER_ASSET_LIMITS, ...(options.limits || {}) };
        this.assets = new Map();
    }

    async register(raw, options = {}) {
        const asset = normalizePostProcessAsset(raw, { limits: this.limits });
        if (asset.compatibility !== 'three-0.160') {
            throw new Error(`Unsupported post-process compatibility '${asset.compatibility}'`);
        }
        const hash = await hashPostProcessAsset(asset, { limits: this.limits });
        if (options.expectedHash && String(options.expectedHash).toLowerCase() !== hash) {
            throw new Error('Post-process asset content hash does not match its authored identity');
        }
        if (!this.assets.has(hash) && this.assets.size >= this.limits.maxAssets) {
            throw new RangeError(`Post-process manager supports at most ${this.limits.maxAssets} assets`);
        }
        const record = this.assets.get(hash) || { hash, asset, refCount: 0 };
        record.refCount++;
        this.assets.set(hash, record);
        let active = true;
        return {
            hash,
            asset: clone(asset),
            createInstance(overrides = {}) {
                const intensityScale = Math.min(4, Math.max(0,
                    Number(overrides.intensityScale) || 1));
                const disabled = new Set(Array.isArray(overrides.disabledPasses)
                    ? overrides.disabledPasses.map(String) : []);
                return asset.passes.map((pass) => ({
                    ...clone(pass),
                    enabled: pass.enabled && !disabled.has(pass.id),
                    intensity: Math.min(1, pass.intensity * intensityScale)
                }));
            },
            release: () => {
                if (!active) return false;
                active = false;
                return this.release(hash);
            }
        };
    }

    release(hash) {
        const record = this.assets.get(String(hash).toLowerCase());
        if (!record) return false;
        record.refCount--;
        if (record.refCount <= 0) this.assets.delete(record.hash);
        return true;
    }

    getDiagnostics() {
        return [...this.assets.values()].map((record) => ({
            hash: record.hash,
            name: record.asset.name,
            passes: record.asset.passes.length,
            refs: record.refCount
        }));
    }

    destroy() {
        this.assets.clear();
    }
}

/** Content-addressed shader records plus isolated compile diagnostics. */
export class ShaderAssetManager {
    constructor(options = {}) {
        this.limits = { ...SHADER_ASSET_LIMITS, ...(options.limits || {}) };
        this.assets = new Map();
        this.diagnostics = [];
        this.compiler = typeof options.compiler === 'function' ? options.compiler : null;
    }

    async register(raw, options = {}) {
        const asset = normalizeShaderAsset(raw, { limits: this.limits });
        const hash = await hashShaderAsset(asset, { limits: this.limits });
        if (options.expectedHash && String(options.expectedHash).toLowerCase() !== hash) {
            throw new Error('Shader asset content hash does not match its authored identity');
        }
        if (!this.assets.has(hash) && this.assets.size >= this.limits.maxAssets) {
            throw new RangeError(`Shader manager supports at most ${this.limits.maxAssets} assets`);
        }
        const previous = this.assets.get(hash);
        const record = previous || {
            hash,
            asset,
            refCount: 0,
            status: 'ready',
            error: '',
            compiled: null
        };
        record.refCount++;
        this.assets.set(hash, record);
        let active = true;
        return {
            hash,
            asset: clone(asset),
            compile: (context) => this.compile(hash, context),
            release: () => {
                if (!active) return false;
                active = false;
                return this.release(hash);
            }
        };
    }

    async compile(hash, context = {}) {
        const record = this.assets.get(String(hash).toLowerCase());
        if (!record) throw new Error('Shader asset is not registered');
        if (!this.compiler) {
            record.status = 'fallback';
            record.error = 'No renderer compiler is available; using the declared fallback';
            this._diagnose(record, context);
            return null;
        }
        try {
            record.compiled = await this.compiler(clone(record.asset), context);
            record.status = 'ready';
            record.error = '';
            return record.compiled;
        } catch (error) {
            record.compiled = null;
            record.status = 'error';
            record.error = String(error?.message || error).slice(0, 2000);
            this._diagnose(record, context);
            return null;
        }
    }

    _diagnose(record, context) {
        this.diagnostics.push({
            hash: record.hash,
            status: record.status,
            message: record.error,
            owner: String(context.owner || ''),
            at: Date.now()
        });
        if (this.diagnostics.length > this.limits.maxDiagnostics) {
            this.diagnostics.splice(0, this.diagnostics.length - this.limits.maxDiagnostics);
        }
    }

    release(hash) {
        const record = this.assets.get(String(hash).toLowerCase());
        if (!record) return false;
        record.refCount--;
        if (record.refCount <= 0) {
            try { record.compiled?.dispose?.(); } catch { /* optional renderer resource */ }
            this.assets.delete(record.hash);
        }
        return true;
    }

    get(hash) {
        const record = this.assets.get(String(hash).toLowerCase());
        return record ? {
            hash: record.hash,
            asset: clone(record.asset),
            status: record.status,
            error: record.error,
            refCount: record.refCount
        } : null;
    }

    getDiagnostics() {
        return {
            assets: [...this.assets.values()].map((record) => ({
                hash: record.hash,
                name: record.asset.name,
                stage: record.asset.stage,
                status: record.status,
                error: record.error,
                refs: record.refCount
            })),
            diagnostics: clone(this.diagnostics, [])
        };
    }

    destroy() {
        for (const record of this.assets.values()) {
            try { record.compiled?.dispose?.(); } catch { /* dispose all */ }
        }
        this.assets.clear();
        this.diagnostics.length = 0;
    }
}

/**
 * Ordered owner-scoped pass descriptions. A renderer adapter may compile the
 * active records; one failing pass is disabled without replacing the stack.
 */
export class PostProcessStack {
    constructor(options = {}) {
        this.limits = { ...SHADER_ASSET_LIMITS, ...(options.limits || {}) };
        this.passes = new Map();
        this.sequence = 0;
    }

    register(owner, raw = {}) {
        if (owner === null || owner === undefined) throw new TypeError('Post passes require an owner');
        if (this.passes.size >= this.limits.maxPasses) {
            throw new RangeError(`Post stack supports at most ${this.limits.maxPasses} passes`);
        }
        const id = String(raw.id || `pass-${++this.sequence}`).slice(0, 128);
        const record = {
            id,
            owner,
            order: Number.isFinite(Number(raw.order)) ? Number(raw.order) : this.sequence,
            enabled: raw.enabled !== false,
            effect: String(raw.effect || 'none').slice(0, 128),
            fusionGroup: String(raw.fusionGroup || '').trim().slice(0, 64),
            placement: raw.placement === 'post-tone-map' ? 'post-tone-map' : 'pre-tone-map',
            parameters: clone(raw.parameters, {}),
            inputs: [...new Set((Array.isArray(raw.inputs) ? raw.inputs : [])
                .filter((input) => ['color', 'depth', 'normal', 'motion'].includes(input)))],
            resolutionScale: Math.min(1, Math.max(0.25, Number(raw.resolutionScale) || 1)),
            status: 'ready',
            error: ''
        };
        this.passes.set(id, record);
        return {
            id,
            update: (patch) => this.update(owner, id, patch),
            fail: (error) => this.fail(owner, id, error),
            destroy: () => this.remove(owner, id)
        };
    }

    update(owner, id, patch = {}) {
        const record = this.passes.get(String(id));
        if (!record || record.owner !== owner) return false;
        Object.assign(record, {
            order: Number.isFinite(Number(patch.order)) ? Number(patch.order) : record.order,
            enabled: patch.enabled === undefined ? record.enabled : patch.enabled !== false,
            parameters: patch.parameters === undefined ? record.parameters : clone(patch.parameters, {}),
            fusionGroup: patch.fusionGroup === undefined
                ? record.fusionGroup
                : String(patch.fusionGroup || '').trim().slice(0, 64),
            placement: patch.placement === undefined
                ? record.placement
                : patch.placement === 'post-tone-map' ? 'post-tone-map' : 'pre-tone-map',
            resolutionScale: patch.resolutionScale === undefined
                ? record.resolutionScale
                : Math.min(1, Math.max(0.25, Number(patch.resolutionScale) || 1))
        });
        return true;
    }

    fail(owner, id, error) {
        const record = this.passes.get(String(id));
        if (!record || record.owner !== owner) return false;
        record.status = 'error';
        record.error = String(error?.message || error).slice(0, 2000);
        record.enabled = false;
        return true;
    }

    remove(owner, id) {
        const record = this.passes.get(String(id));
        if (!record || record.owner !== owner) return false;
        return this.passes.delete(record.id);
    }

    list() {
        return [...this.passes.values()]
            .filter((pass) => pass.enabled && pass.status !== 'error')
            .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
            .map(({ owner: _owner, ...pass }) => clone(pass));
    }

    requirements() {
        return [...new Set(this.list().flatMap((pass) => pass.inputs))];
    }

    diagnostics() {
        return [...this.passes.values()]
            .map(({ owner: _owner, ...pass }) => clone(pass));
    }

    destroy() {
        this.passes.clear();
    }
}
