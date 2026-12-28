// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// AI Dev: a private, in-world Codex development surface for Grid.
//
// Install from the Grid console (` key):
//   mod install /modules/ai-dev/index.js
// Open it with:
//   ai_dev
//
// The browser never receives OAuth tokens or raw Codex app-server RPC. It
// talks only to Grid's loopback-only /api/addons/ai-dev capability channel. The
// generic add-on host activates its server half on the first trusted connection.

// Keep the client entry self-contained: Grid evaluates reviewed source through
// a Blob URL, where relative imports have no hierarchical base. The server
// imports these pure exports too, so validation has one source of truth.
export const WORLD_ACTION_TOOLS = Object.freeze({
    spawn: 'grid_create_batch', move: 'grid_transform_entity', transform: 'grid_transform_entity',
    rename: 'grid_rename_entity', interact: 'grid_interact_entity', remove: 'grid_remove_entity'
});
export const WORLD_ACTION_LIMIT = 40;
export const WORLD_ACTION_GRANT_TTL = 8 * 60 * 60 * 1000;
export const WORLD_ACTION_MODES = Object.freeze({ short: 40, 'long-session': 10000 });
export function worldActionLimit(mode = 'short') {
    if (!Object.hasOwn(WORLD_ACTION_MODES, mode)) throw new Error('Invalid direct world action mode');
    return WORLD_ACTION_MODES[mode];
}
export function validateWorldAction(params) {
    const fields = (value, keys) => {
        if (!value || typeof value !== 'object' || Array.isArray(value) ||
            Object.keys(value).some(key => !keys.includes(key))) throw new Error('Invalid direct world action fields');
    };
    fields(params, ['action', 'arguments', 'contextToken', 'requestId']);
    if (!Object.hasOwn(WORLD_ACTION_TOOLS, params.action)) throw new Error('Unknown direct world action');
    for (const key of ['requestId', 'contextToken']) {
        if (typeof params[key] !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(params[key])) throw new Error(`Invalid ${key}`);
    }
    const args = params.arguments;
    const allowed = { spawn: ['primitive', 'position', 'rotation', 'scale', 'name', 'color', 'torusRadius', 'torusTube'],
        move: ['entityId', 'position'], transform: ['entityId', 'position', 'rotation', 'scale'],
        rename: ['entityId', 'name'], interact: ['entityId'], remove: ['entityId'] };
    fields(args, allowed[params.action]);
    if (params.action !== 'spawn' && (typeof args.entityId !== 'string' || !args.entityId.trim() ||
        args.entityId !== args.entityId.trim() || args.entityId.length > 160 || /[\u0000-\u001f\u007f]/.test(args.entityId))) throw new Error('Invalid entityId');
    for (const [key, min, max] of [['position', -10000, 10000], ['rotation', -1000, 1000], ['scale', 0.001, 50]]) {
        if (args[key] === undefined) continue;
        fields(args[key], ['x', 'y', 'z']);
        if (!['x', 'y', 'z'].every(axis => typeof args[key][axis] === 'number' && Number.isFinite(args[key][axis]) && args[key][axis] >= min && args[key][axis] <= max)) throw new Error(`Invalid ${key}`);
    }
    if (['spawn', 'move'].includes(params.action) && args.position === undefined) throw new Error('Explicit position required');
    if (params.action === 'transform' && !['position', 'rotation', 'scale'].some(key => args[key] !== undefined)) throw new Error('Transform required');
    if (params.action === 'rename' || args.name !== undefined) {
        if (typeof args.name !== 'string' || !args.name.trim() || args.name.length > 120 || /[\u0000-\u001f\u007f]/.test(args.name)) throw new Error('Invalid name');
    }
    if (params.action === 'spawn') {
        if (!['cube', 'sphere', 'pyramid', 'cylinder', 'plane', 'capsule', 'torus'].includes(args.primitive)) throw new Error('Invalid primitive');
        if (args.color !== undefined && (typeof args.color !== 'string' || !/^#[0-9a-f]{6}$/i.test(args.color))) throw new Error('Invalid color');
        for (const [key, min, max] of [['torusRadius', 0.05, 10], ['torusTube', 0.01, 5]]) {
            if (args[key] !== undefined && (args.primitive !== 'torus' || typeof args[key] !== 'number' || !Number.isFinite(args[key]) || args[key] < min || args[key] > max)) throw new Error('Invalid torus dimensions');
        }
    }
    return WORLD_ACTION_TOOLS[params.action];
}

export const manifest = {
    id: 'ext.ai-dev',
    name: 'AI Dev',
    icon: 'grid:sparkles',
    version: '0.19.20',
    description: 'Private Codex presence, workspace review, and development inside Grid',
    dataLifecycle: true,
    dependencies: [
        'core.console', 'core.ui', 'core.entities', 'core.scene',
        'core.spaces', 'core.files', 'core.storage', 'core.users', 'core.crypto',
        'core.components', 'core.inventory', 'core.assets', 'core.physics'
    ]
};

const WINDOW_KIND = 'ai-dev-agent';
const RELOAD_CONNECTION_KEY = 'grid-ai-dev-reload-v1';
const LAUNCHER_WIDGET = 'ext.ai-dev:launcher';
export const AI_DEV_LAUNCHER_COMPONENT_TYPE = 'ext.ai-dev:launcher';
const AI_DEV_LAUNCHER_ACTION = 'open-window';
const AI_DEV_LAUNCHER_PROMPT = 'Open DEV window';
const SESSION_DATA_KEY = 'capabilitySession';
const LIMITS_DATA_KEY = 'limits';
const AVATAR_DATA_KEY = 'avatar';
const AVATAR_IDLE_CLIP = 'Grid Avatar / Idle';
const AVATAR_THINKING_CLIP = 'Grid Avatar / Thinking';
const AVATAR_WAVE_CLIP = 'Grid Avatar / Wave';
const AVATAR_WALK_CLIP = 'Grid Avatar / Walk';
const AVATAR_WALK_SPEED = 2;
const AVATAR_WALK_SECONDS = 10;
function sceneCaptureResult(canvas, metadata = {}) {
    if (!canvas) throw new Error('Grid camera capture is unavailable');
    for (const quality of [0.82, 0.6, 0.4]) {
        const url = canvas.toDataURL('image/jpeg', quality);
        if (!url.startsWith('data:image/jpeg;base64,')) throw new Error('Grid camera capture failed');
        const data = url.slice('data:image/jpeg;base64,'.length);
        if (data.length <= 750_000) return { capturedAt: Date.now(), scope: '3d-scene-only',
            excludes: ['DOM panels', 'browser guests', 'private window contents', 'desktop UI'],
            width: canvas.width, height: canvas.height, mimeType: 'image/jpeg', data, ...metadata };
    }
    throw new Error('Grid camera image exceeded its size limit');
}
export const MAX_AVATAR_BYTES = 64 * 1024 * 1024;
const LEGACY_SESSION_STORAGE_KEY = 'aiDevCapabilitySession:v1';
const LEGACY_LIMITS_STORAGE_KEY = 'aiDevLimits:v1';
const TRANSCRIPT_PAGE_SIZE = 80;
export const MAX_WORKSPACE_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_REVIEW_SOURCE_BYTES = 1024 * 1024;
export const MAX_WORKSPACE_CACHE_BYTES = 32 * 1024 * 1024;
export const AI_DEV_WORKSPACE_FILE_MIME = 'application/x-grid-ai-dev-workspace-file';
export const AI_DEV_INVENTORY_FILE_MIME = 'application/x-grid-inventory';
export const AI_DEV_LOCAL_FILE_MIME = 'application/x-grid-local-file';
const ALLOWED_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const SPACE_PRIMITIVES = new Set([
    'cube', 'sphere', 'pyramid', 'cylinder', 'plane', 'capsule', 'torus', 'group'
]);
const SPACE_TOOLS = new Set([
    'grid_observe_space', 'grid_move_self', 'grid_spawn_primitive',
    'grid_transform_entity', 'grid_rename_entity', 'grid_interact_entity',
    'grid_inspect_modules', 'grid_remove_entity', 'grid_create_batch',
    'grid_set_presentation', 'grid_configure_component', 'grid_frame_entities',
    'grid_capture_scene', 'grid_save_space', 'grid_export_space',
    'grid_component_catalog', 'grid_inspect_components', 'grid_edit_components', 'grid_prefabs',
    'grid_component_action', 'grid_assets', 'grid_look_self', 'grid_capture_avatar_pov', 'grid_avatar_animations',
    'grid_set_movement_locked', 'grid_inspect_object_properties', 'grid_set_object_properties',
    'grid_set_visibility', 'grid_duplicate_entities', 'grid_history'
]);
const PRESENTATION_KEYS = ['color', 'opacity', 'wireframe', 'rotate', 'rotateX', 'rotateZ', 'rotationSpeed', 'bob'];
const COMPONENT_FIELDS = {
    'material-surface': {
        tint: 'color', emissive: 'color', emissiveIntensity: [0, 10], roughness: [0, 1], metalness: [0, 1], opacity: [0, 1], wireframe: 'boolean',
        mode: ['standard', 'surface-shader'],
        shaderPreset: ['hologram', 'pulse', 'scanlines', 'iridescent', 'posterize', 'marble', 'contours', 'energy-grid', 'plasma', 'stone', 'dirt', 'grass', 'water', 'wood', 'floorboards'],
        shaderIntensity: [0, 4], shaderScale: [0.1, 20], shaderSpeed: [0, 4], shaderColorA: 'color', shaderColorB: 'color', syncTime: 'boolean',
        shaderRotation: [0, 360], shaderRelief: [0, 1], shaderUsePresetPalette: 'boolean'
    },
    light: { lightType: ['point', 'spot'], color: 'color', intensity: [0, 20], distance: [0.1, 100], angle: [1, 90], penumbra: [0, 1] }
};
export const NATIVE_AUTHORING_VERSION = 3;
const GRID_TOOLSET_VERSION = 7;
export const MAX_PROMPT_CHARACTERS = 65536;
export const LARGE_PASTE_CHARACTERS = 8000;
export function inputLimitMessage(actual, limit, unit = 'characters', label = 'Message') {
    const n = value => Number(value).toLocaleString('en-US');
    return `${label}: ${n(actual)} ${unit}; limit ${n(limit)}; ${n(Math.max(0,actual-limit))} ${unit} over the limit.`;
}

const SPACE_COMPONENT_PREFIX = '\0space:';
const PHYSICS_TYPES = new Set(['physics-collider', 'rigid-body', 'physics-joint']);
const PHYSICS_VECTOR_LIMIT = 10000;
const PRIVATE_ASSET_KEYS = new Set([
    'blob', 'entry', 'file', 'controller', 'preparedStorage', 'spawnPromise',
    'sourcePath', 'path', 'nativePath', 'localPath', 'referencePath',
    'referenceGrantId', 'referenceCaptureKey', 'url', 'blobUrl', 'objectUrl',
    'storageKind', 'storageMode', 'referenceEligible', 'referenceId', 'shareCapability'
]);
const PHYSICS_ACTION_ARGUMENTS = Object.freeze({
    applyForce: { value: { type: 'vector3', min: -PHYSICS_VECTOR_LIMIT, max: PHYSICS_VECTOR_LIMIT } },
    applyImpulse: { value: { type: 'vector3', min: -PHYSICS_VECTOR_LIMIT, max: PHYSICS_VECTOR_LIMIT } },
    wake: {},
    reset: {}
});
function nativeJSON(value, label = 'Native configuration', maxBytes = 64 * 1024) {
    const walk = (item, depth = 0) => {
        if (depth > 32) throw new Error(`${label} is nested too deeply`);
        if (item === null || typeof item === 'boolean' || typeof item === 'string') return;
        if (typeof item === 'number' && Number.isFinite(item)) return;
        if (!item || typeof item !== 'object') throw new Error(`${label} must contain JSON values`);
        if (Array.isArray(item)) {
            if (item.length > 1024) throw new Error(`${label} lists are limited to 1024 entries`);
            for (const child of item) walk(child, depth + 1);
        } else {
            if (![Object.prototype, null].includes(Object.getPrototypeOf(item))) throw new Error(`${label} must be plain JSON`);
            for (const [key, child] of Object.entries(item)) {
                if (['__proto__', 'prototype', 'constructor'].includes(key)) throw new Error(`${label} contains an unsupported key`);
                walk(child, depth + 1);
            }
        }
    };
    walk(value);
    const text = JSON.stringify(value);
    if (new TextEncoder().encode(text).byteLength > maxBytes) throw new Error(`${label} exceeds ${maxBytes} bytes`);
    return JSON.parse(text);
}
function nativePhysicsSchema(field) {
    if (field.type === 'vector3') return { ...field,
        min: Math.max(field.min ?? -PHYSICS_VECTOR_LIMIT, -PHYSICS_VECTOR_LIMIT),
        max: Math.min(field.max ?? PHYSICS_VECTOR_LIMIT, PHYSICS_VECTOR_LIMIT) };
    if (field.type === 'list') return { ...field, maxItems: Math.min(field.maxItems ?? 128, 128),
        items: nativePhysicsSchema(field.items) };
    return field;
}
function validateNativePhysicsValue(field, value, path) {
    if (field.type === 'vector3' && (!finiteVector(value, { min: field.min, max: field.max }) ||
        Object.keys(value).some(axis => !['x', 'y', 'z'].includes(axis)))) throw new Error(`Invalid ${path}`);
    if (field.type === 'list') {
        if (!Array.isArray(value) || value.length > field.maxItems) throw new Error(`Invalid ${path}`);
        value.forEach((item, index) => validateNativePhysicsValue(field.items, item, `${path}.${index}`));
    }
}
function nativePropertySchema(definition) {
    if (!definition) return {};
    const schema = definition.propertySchema || {};
    return Object.fromEntries(Object.entries(schema).map(([key, field]) =>
        [key, PHYSICS_TYPES.has(definition.type) ? nativePhysicsSchema(field) : field]));
}
function nativePublicProperties(component, definition, property, api) {
    const fields = nativePropertySchema(definition);
    const properties = Object.fromEntries(Object.entries(component.properties || {})
        .filter(([key]) => key in fields && (!property || key === property)));
    const paths = (api?.getSchemaDiagnostics?.(component)?.assets || [])
        .filter(entry => entry.typed && entry.pathSegments?.[0] === 'properties')
        .map(entry => entry.pathSegments.slice(1));
    return nativePublicJSON(properties, paths);
}
function nativeComponentRecord(component, definition, property = null, api = null) {
    const record = { id: component.id, type: component.type, version: component.version, enabled: component.enabled !== false };
    if (!definition) return { ...record, authorable: false, removable: true, reason: 'Component definition is not currently registered' };
    const fields = nativePropertySchema(definition);
    try {
        return { ...record, authorable: true,
            properties: nativePublicProperties(component, definition, property, api) };
    } catch { return { ...record, authorable: true, propertyKeys: Object.keys(fields), propertiesUnavailable: 'Configuration exceeds the bounded inspection limit; inspect one property at a time' }; }
}
function validateNativeProperties(definition, updates) {
    const schema = nativePropertySchema(definition);
    strictFields(updates, Object.keys(schema));
    if (PHYSICS_TYPES.has(definition.type)) {
        for (const [key, value] of Object.entries(updates)) {
            validateNativePhysicsValue(schema[key], value, `${definition.type}.${key}`);
            if (definition.type === 'physics-joint' && key === 'axis' && value.x === 0 && value.y === 0 && value.z === 0) {
                throw new Error('Physics joint axis must be nonzero');
            }
        }
    }
}
function nativeHostKey(target) { return target.kind === 'space' ? `${SPACE_COMPONENT_PREFIX}${target.id}` : target.id; }
function nativeKeyTarget(key) { return key.startsWith(SPACE_COMPONENT_PREFIX) ? { kind: 'space', id: key.slice(SPACE_COMPONENT_PREFIX.length) } : { kind: 'object', id: key }; }
function nativeMetadata(value) {
    return nativePublicJSON(JSON.parse(JSON.stringify(value, (key, item) => typeof item === 'function' || typeof item === 'symbol' ? undefined : item)));
}
function nativeAssetMetadata(asset) {
    return { hash: /^[a-f0-9]{64}$/i.test(asset.hash || '') ? asset.hash : null, name: workspaceFileName(asset.name || 'Asset').slice(0, 256),
        mimeType: String(asset.mimeType || 'application/octet-stream').slice(0, 160),
        ...(Number.isSafeInteger(asset.size) && asset.size >= 0 ? { size: asset.size } : {}) };
}
function nativeAssetManifest(asset) {
    return { ...nativeAssetMetadata(asset), ...(typeof asset.owner === 'string' ? { owner: asset.owner } : {}),
        ...(asset.shareCapability ? { shareCapability: structuredClone(asset.shareCapability) } : {}),
        ...(Number.isFinite(asset.lastModified) ? { lastModified: asset.lastModified } : {}) };
}
function nativePublicJSON(value, assetPaths = []) {
    const pathKey = path => JSON.stringify(path.map(String));
    const typedAssets = new Set(assetPaths.map(pathKey));
    const clean = (item, path = []) => {
        if (Array.isArray(item)) return item.map((child, index) => clean(child, [...path, index]));
        if (!item || typeof item !== 'object') return item;
        if (typedAssets.has(pathKey(path)) || /^[a-f0-9]{64}$/i.test(item.hash || '') &&
            ('mimeType' in item || Object.keys(item).some(key => PRIVATE_ASSET_KEYS.has(key)))) return nativeAssetMetadata(item);
        return Object.fromEntries(Object.entries(item).filter(([key]) => key !== 'shareCapability').map(([key, child]) =>
            [key, item.type === 'asset' && key === 'default' && child && typeof child === 'object'
                ? nativeAssetMetadata(child) : clean(child, [...path, key])]));
    };
    return nativeJSON(clean(value));
}
function validateNativeActionArguments(component, action) {
    if (component.type !== 'rigid-body') return;
    const args = action.args || {};
    if (action.actionName === 'wake' || action.actionName === 'reset') return strictFields(args, []);
    if (!['applyForce', 'applyImpulse'].includes(action.actionName)) throw new Error('Unsupported rigid-body action');
    strictFields(args, ['value']);
    const value = args.value;
    if (!finiteVector(value, { min: -PHYSICS_VECTOR_LIMIT, max: PHYSICS_VECTOR_LIMIT }) ||
        Object.keys(value).some(axis => !['x', 'y', 'z'].includes(axis))) throw new Error('Physics actions require a bounded value vector');
}
function nativeId(value, label) {
    if (typeof value !== 'string' || !value.trim() || value.length > 160 || /[\u0000-\u001f\u007f]/.test(value)) throw new Error(`Invalid ${label}`);
    return value;
}
function strictFields(args, fields) {
    if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some(key => !fields.includes(key))) {
        throw new Error('Unsupported authoring arguments');
    }
}
function primitiveRecord(args, fallbackPosition) {
    strictFields(args, ['primitive', 'name', 'color', 'position', 'rotation', 'scale', 'torusRadius', 'torusTube']);
    if (!SPACE_PRIMITIVES.has(args.primitive)) throw new Error('Unsupported Grid primitive');
    const data = {
        position: args.position === undefined ? fallbackPosition : finiteVector(args.position),
        rotation: args.rotation === undefined ? { x: 0, y: 0, z: 0 } : finiteVector(args.rotation, { min: -1000, max: 1000 }),
        scale: args.scale === undefined ? { x: 1, y: 1, z: 1 } : finiteVector(args.scale, { min: 0.001, max: 50 }),
        color: args.color ?? '#18c7ff'
    };
    if (!data.position || !data.rotation || !data.scale || typeof data.color !== 'string' || !/^#[0-9a-f]{6}$/i.test(data.color)) throw new Error('Invalid primitive transform or color');
    if (args.name !== undefined) {
        if (typeof args.name !== 'string' || args.name.length > 120) throw new Error('Invalid object name');
        data.name = args.name.trim();
    }
    for (const [key, min, max] of [['torusRadius', 0.05, 10], ['torusTube', 0.01, 5]]) {
        if (args[key] === undefined) continue;
        if (args.primitive !== 'torus' || typeof args[key] !== 'number' || !Number.isFinite(args[key]) || args[key] < min || args[key] > max) throw new Error('Invalid torus dimensions');
        data[key] = args[key];
    }
    return { type: `core:${args.primitive}`, data };
}

const DEFAULT_LIMITS = Object.freeze({
    approvalTimeoutSeconds: 120,
    turnTimeoutMinutes: 0,
    maxSpaceActionsPerTurn: 40,
    maxAttachmentsPerTurn: 5,
    maxAttachmentSizeMb: 10
});
const DEFAULT_LIMIT_RANGES = Object.freeze({
    approvalTimeoutSeconds: { min: 30, max: 600 },
    turnTimeoutMinutes: { min: 0, max: 120 },
    maxSpaceActionsPerTurn: { min: 1, max: 10000 },
    maxAttachmentsPerTurn: { min: 1, max: 10 },
    maxAttachmentSizeMb: { min: 1, max: 25 }
});

function normalizeLimits(value = {}, fallback = DEFAULT_LIMITS) {
    const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    return Object.fromEntries(Object.entries(DEFAULT_LIMIT_RANGES).map(([key, range]) => {
        const numeric = Number(source[key]);
        const base = fallback[key] ?? DEFAULT_LIMITS[key];
        return [key, Number.isFinite(numeric)
            ? Math.max(range.min, Math.min(range.max, Math.round(numeric)))
            : base];
    }));
}

function bytesToBase64(buffer) {
    const bytes = new Uint8Array(buffer);
    let binary = '';
    const chunkSize = 32 * 1024;
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
    }
    return btoa(binary);
}

function dataTransferTypes(dataTransfer) {
    return Array.from(dataTransfer?.types || []);
}

function attachmentFileFromBlob(meta, blob) {
    if (!blob) throw new Error(`No local bytes are available for ${meta?.name || 'that file'}`);
    const name = typeof meta?.name === 'string' && meta.name.trim()
        ? meta.name.trim()
        : 'attachment';
    return new File([blob], name, {
        type: meta?.mimeType || blob.type || '',
        lastModified: Number.isFinite(Number(meta?.lastModified))
            ? Number(meta.lastModified)
            : Date.now()
    });
}

export function snapshotAiDevAttachmentDrop(dataTransfer) {
    const types = dataTransferTypes(dataTransfer);
    if (types.includes(AI_DEV_INVENTORY_FILE_MIME)) {
        let payload = null;
        try {
            payload = JSON.parse(dataTransfer.getData(AI_DEV_INVENTORY_FILE_MIME));
        } catch {
            throw new Error('The Inventory drag payload is invalid');
        }
        return {
            kind: 'inventory',
            records: Array.isArray(payload?.records)
                ? structuredClone(payload.records)
                : []
        };
    }
    if (types.includes(AI_DEV_LOCAL_FILE_MIME)) {
        let payload = null;
        try {
            payload = JSON.parse(dataTransfer.getData(AI_DEV_LOCAL_FILE_MIME));
        } catch {
            throw new Error('The local file drag payload is invalid');
        }
        return {
            kind: 'local',
            file: payload?.file && typeof payload.file === 'object'
                ? structuredClone(payload.file)
                : null
        };
    }
    if (types.includes('Files')) {
        return { kind: 'native', files: Array.from(dataTransfer?.files || []) };
    }
    return null;
}

function createComponentId() {
    return globalThis.crypto?.randomUUID?.()
        || `ai-dev-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

export function normalizeAiDevAvatar(value) {
    if (!value || typeof value !== 'object' || !/^[a-f0-9]{64}$/.test(value.hash)
        || typeof value.name !== 'string' || value.name.length > 240 || !/\.vrm$/i.test(value.name)
        || !Number.isSafeInteger(value.size) || value.size <= 0 || value.size > MAX_AVATAR_BYTES) return null;
    return { hash: value.hash, name: value.name, size: value.size, mimeType: 'model/gltf-binary' };
}

// Check before the loader can resolve glTF resources: avatars must be local,
// self-contained VRM files, not a renamed model or a manifest of remote URLs.
export async function validateAiDevAvatarFile(file) {
    if (!file || !/\.vrm$/i.test(file.name || '')) throw new Error('Choose a .vrm avatar file');
    if (file.size < 20 || file.size > MAX_AVATAR_BYTES) throw new Error('Choose a VRM file no larger than 64 MiB');
    const header = new DataView(await file.slice(0, 20).arrayBuffer());
    const jsonLength = header.getUint32(12, true);
    if (header.getUint32(0, true) !== 0x46546c67 || header.getUint32(4, true) !== 2
        || header.getUint32(8, true) !== file.size || header.getUint32(16, true) !== 0x4e4f534a
        || jsonLength > 8 * 1024 * 1024 || jsonLength + 20 > file.size) throw new Error('This is not a valid VRM binary');
    let document;
    try { document = JSON.parse(await file.slice(20, 20 + jsonLength).text()); }
    catch { throw new Error('This VRM has invalid model metadata'); }
    const vrm = document.extensions?.VRMC_vrm || document.extensions?.VRM;
    if (!vrm?.humanoid) throw new Error('This file does not contain a VRM humanoid');
    for (const resource of [...(document.buffers || []), ...(document.images || [])]) {
        if (resource.uri && !/^data:/i.test(resource.uri)) throw new Error('Choose a self-contained VRM with embedded textures');
    }
    return true;
}

export function createAiDevAvatarModelProperties(asset) {
    return {
        asset, showModel: true, modelUpAxis: 'y-up', vrmPose: 'relaxed', picking: 'bounds',
        scaleMode: 'fit', fitSize: 2.4, center: true, replaceBaseVisual: true,
        castShadow: true, receiveShadow: true, opacity: 1
    };
}

export function createAiDevLauncherComponentDefinition() {
    return {
        type: AI_DEV_LAUNCHER_COMPONENT_TYPE,
        version: 1,
        displayName: 'AI Dev Launcher',
        description: 'Opens the private local AI Dev window from its DEV embodiment.',
        category: 'Development',
        targets: ['object'],
        allowMultiple: false,
        defaultProperties: {},
        propertySchema: {},
        actions: {
            [AI_DEV_LAUNCHER_ACTION]: {
                displayName: AI_DEV_LAUNCHER_PROMPT,
                execute(_runtime, _args, context, source) {
                    // The built-in interaction path also owns double-click.
                    // This launcher is intentionally the explicit context-menu
                    // affordance requested by the add-on instead.
                    const interactionSource = source?.event?.source;
                    if (interactionSource && interactionSource !== 'context-menu') return false;
                    const owner = context?.grid?.modules?.get('core.users')?.api
                        ?.getCurrentUser?.()?.publicKey;
                    const object = context?.object;
                    if (!owner || object?.data?.aiDevAgent !== true
                        || object.data.owner !== owner) return false;
                    // Resolve the module at invocation time so a component
                    // runtime surviving dependency reloads never calls a stale
                    // AI Dev definition.
                    const liveModule = context.grid.modules.get(manifest.id);
                    if (typeof liveModule?.open !== 'function') return false;
                    liveModule.open();
                    return true;
                }
            }
        },
        // Named component actions require a live runtime. No persistent or
        // frame-driven state is needed for this launcher.
        createRuntime: () => ({})
    };
}

function createAiDevLauncherRecord(id) {
    return {
        id,
        type: AI_DEV_LAUNCHER_COMPONENT_TYPE,
        version: 1,
        enabled: true,
        properties: {}
    };
}

function createAiDevLauncherTrigger(id, launcherId) {
    return {
        id,
        type: 'trigger',
        version: 1,
        enabled: true,
        properties: {
            event: 'interact',
            prompt: AI_DEV_LAUNCHER_PROMPT,
            audience: 'owner',
            actions: [{
                type: 'invoke-component-action',
                target: {
                    kind: 'component',
                    objectId: 'self',
                    componentId: launcherId
                },
                actionName: AI_DEV_LAUNCHER_ACTION,
                args: {}
            }]
        }
    };
}

export function ensureAiDevEmbodimentComponents(entity, createId = createComponentId) {
    if (!entity?.data) return false;
    let changed = false;
    if (!Array.isArray(entity.data.components)) {
        entity.data.components = [];
        changed = true;
    }
    const components = entity.data.components;
    const textSign = components.find((component) => component?.type === 'text-sign');
    if (textSign?.properties) {
        if (textSign.properties.backgroundOpacity !== 0) {
            textSign.properties.backgroundOpacity = 0;
            changed = true;
        }
        const { offsetY, enabled } = aiDevNameLabelLayout(entity);
        if (textSign.enabled !== enabled) { textSign.enabled = enabled; changed = true; }
        if (textSign.properties.offsetY !== offsetY) {
            textSign.properties.offsetY = offsetY;
            changed = true;
        }
    }
    let launcher = components.find((component) =>
        component?.type === AI_DEV_LAUNCHER_COMPONENT_TYPE);
    if (!launcher) {
        launcher = createAiDevLauncherRecord(createId());
        components.push(launcher);
        changed = true;
    }
    const trigger = components.find((component) =>
        component?.type === 'trigger'
        && component.enabled !== false
        && (component.properties?.event || 'interact') === 'interact'
        && component.properties?.actions?.some?.((action) =>
            action?.type === 'invoke-component-action'
            && action.target?.componentId === launcher.id
            && action.actionName === AI_DEV_LAUNCHER_ACTION));
    if (!trigger) {
        components.push(createAiDevLauncherTrigger(createId(), launcher.id));
        changed = true;
    } else {
        if (trigger.properties.prompt !== AI_DEV_LAUNCHER_PROMPT) {
            trigger.properties.prompt = AI_DEV_LAUNCHER_PROMPT;
            changed = true;
        }
        if (trigger.properties.audience !== 'owner') {
            trigger.properties.audience = 'owner';
            changed = true;
        }
    }
    return changed;
}

export function normalizeAgentName(value) {
    return typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 48) : '';
}

// Kept self-contained because AI Dev can be installed from this single source file.
export function normalizeAiDevNameLabel(value) {
    const raw = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    return {
        placement: ['above', 'below', 'hidden'].includes(raw.placement) ? raw.placement : 'above',
        distance: typeof raw.distance === 'number' && Number.isFinite(raw.distance)
            ? Math.round(Math.min(2, Math.max(0, raw.distance)) * 100) / 100 : 0.15
    };
}

export function aiDevNameLabelLayout(entity, value = entity?.data?.aiDevNameLabel, hasVrm) {
    const label = normalizeAiDevNameLabel(value);
    const vrm = hasVrm ?? entity?.data?.components?.some(component => component.id === `ai-dev-avatar-${entity.id}`);
    const scaleY = Math.abs(Number(entity?.data?.scale?.y)) || 1;
    const offset = (vrm ? 1.2 : 0.65) + 0.19 + label.distance / scaleY;
    return { enabled: label.placement !== 'hidden', offsetY: (label.placement === 'below' ? -1 : 1) * offset };
}

export function createAiDevEmbodimentComponents(createId = createComponentId) {
    const entity = {
        data: {
            components: [{
                id: createId(),
                type: 'text-sign',
                version: 1,
                enabled: true,
                properties: {
                    text: 'AI Dev',
                    fontSize: 92,
                    color: '#dffbff',
                    backgroundColor: '#07131c',
                    backgroundOpacity: 0,
                    alignment: 'center',
                    billboard: true,
                    width: 1.25,
                    height: 0.38,
                    offsetX: 0,
                    offsetY: 0.85,
                    offsetZ: 0
                }
            }]
        }
    };
    ensureAiDevEmbodimentComponents(entity, createId);
    return entity.data.components;
}

function makeElement(tag, className = '', style = '') {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (style) element.style.cssText = style;
    return element;
}

export function scrollConversationTabs(element, event) {
    // Preserve browser zoom and use the dominant axis for both mouse wheels
    // and trackpads. Consume only motion this strip can actually scroll.
    if (event.ctrlKey) return;
    const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? element.clientWidth : 1;
    const next = Math.max(0, Math.min(element.scrollWidth - element.clientWidth, element.scrollLeft + delta * unit));
    if (next === element.scrollLeft) return;
    element.scrollLeft = next;
    event.preventDefault();
    event.stopPropagation();
}

function button(label, title = '') {
    const element = makeElement(
        'button',
        '',
        'border:1px solid #3b4054;background:#202436;color:#e8eaf2;border-radius:6px;' +
        'padding:6px 9px;font:12px system-ui;cursor:pointer;white-space:nowrap;'
    );
    element.type = 'button';
    element.textContent = label;
    if (title) element.title = title;
    return element;
}

function setButtonEnabled(element, enabled) {
    element.disabled = !enabled;
    element.style.opacity = enabled ? '1' : '0.45';
    element.style.cursor = enabled ? 'pointer' : 'not-allowed';
}

function actionIcon(pathData) {
    const element = tag => document.createElementNS ? document.createElementNS('http://www.w3.org/2000/svg',tag) : document.createElement(tag);
    const icon=element('svg');
    for(const [key,value] of Object.entries({width:14,height:14,viewBox:'0 0 24 24',fill:'none',stroke:'currentColor','stroke-width':1.7,'stroke-linecap':'round','stroke-linejoin':'round','aria-hidden':'true',focusable:'false'}))icon.setAttribute(key,value);
    const path=element('path');path.setAttribute('d',pathData);icon.append(path);return icon;
}

function iconActionButton(label,scope='ai-dev-message-copy') {
    const control=button('',label);control.setAttribute('aria-label',label);
    control.className=`ai-dev-copy-icon ${scope}`;
    control.style.cssText+=';box-sizing:border-box;display:inline-flex;flex-shrink:0;align-items:center;justify-content:center;width:24px;height:24px;padding:4px;border:0;';
    control.style.background='';control.style.color='';return control;
}

function formatBytes(value) {
    const bytes = Number(value) || 0;
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function workspaceFileType(file) {
    const path = String(file?.path || file?.name || '');
    const extension = path.includes('.') ? path.split('.').pop().toLowerCase() : '';
    const extensionLabels = {
        cjs: 'JavaScript',
        css: 'CSS',
        csv: 'CSV',
        htm: 'HTML',
        html: 'HTML',
        ini: 'Config',
        js: 'JavaScript',
        json: 'JSON',
        md: 'Markdown',
        mjs: 'JavaScript',
        svg: 'SVG',
        toml: 'TOML',
        txt: 'Text',
        xml: 'XML',
        yaml: 'YAML',
        yml: 'YAML'
    };
    if (extensionLabels[extension]) return extensionLabels[extension];
    const mimeType = String(file?.mimeType || '').toLowerCase();
    if (mimeType.startsWith('image/')) return 'Image';
    if (mimeType.startsWith('audio/')) return 'Audio';
    if (mimeType.startsWith('video/')) return 'Video';
    if (mimeType.startsWith('text/')) return 'Text';
    if (mimeType === 'application/pdf') return 'PDF';
    if (mimeType.startsWith('model/')) return '3D model';
    if (extension) return extension.toUpperCase();
    return 'File';
}

export function filterAndSortWorkspaceFiles(files, {
    query = '',
    sortBy = 'name',
    sortDir = 'asc'
} = {}) {
    const terms = String(query).trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
    const filtered = Array.from(files || []).filter((file) => {
        if (!terms.length) return true;
        const haystack = [
            file?.name,
            file?.path,
            file?.mimeType,
            file?.category,
            workspaceFileType(file)
        ].map((value) => String(value || '').toLocaleLowerCase()).join('\n');
        return terms.every((term) => haystack.includes(term));
    });
    const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
    const field = ['name', 'type', 'size', 'modified'].includes(sortBy) ? sortBy : 'name';
    const direction = sortDir === 'desc' ? -1 : 1;
    return filtered.sort((left, right) => {
        let comparison = 0;
        if (field === 'type') {
            comparison = collator.compare(workspaceFileType(left), workspaceFileType(right));
        } else if (field === 'size') {
            comparison = (Number(left?.size) || 0) - (Number(right?.size) || 0);
        } else if (field === 'modified') {
            comparison = (Number(left?.modifiedAt) || 0) - (Number(right?.modifiedAt) || 0);
        }
        if (!comparison) {
            comparison = collator.compare(
                String(left?.path || left?.name || ''),
                String(right?.path || right?.name || '')
            );
        }
        return comparison * direction;
    });
}

function formatWorkspaceModifiedAt(value) {
    const date = new Date(Number(value));
    if (!Number(value) || Number.isNaN(date.getTime())) {
        return { date: '—', time: '', full: 'Modification date unavailable' };
    }
    const includeYear = date.getFullYear() !== new Date().getFullYear();
    return {
        date: new Intl.DateTimeFormat(undefined, {
            month: 'short',
            day: 'numeric',
            ...(includeYear ? { year: 'numeric' } : {})
        }).format(date),
        time: new Intl.DateTimeFormat(undefined, {
            hour: 'numeric',
            minute: '2-digit'
        }).format(date),
        full: new Intl.DateTimeFormat(undefined, {
            dateStyle: 'medium',
            timeStyle: 'short'
        }).format(date)
    };
}

function workspaceFileBadge(file) {
    const type = workspaceFileType(file);
    if (type === 'JavaScript') return { label: 'JS', color: '#e8cf65' };
    if (type === 'JSON') return { label: '{}', color: '#d5b46a' };
    if (type === 'Markdown') return { label: 'M↓', color: '#78baf5' };
    if (type === 'CSS') return { label: '#', color: '#9d8cff' };
    if (type === 'HTML') return { label: '<>', color: '#ef8a61' };
    if (type === 'Image') return { label: 'IMG', color: '#70d6a4' };
    if (type === 'PDF') return { label: 'PDF', color: '#ef777f' };
    if (type === 'Text') return { label: 'TXT', color: '#aab4c7' };
    return { label: type.slice(0, 3).toUpperCase(), color: '#91a2bd' };
}

function shortIntegrity(value) {
    if (typeof value !== 'string') return '';
    return value.length > 28 ? `${value.slice(0, 20)}…${value.slice(-8)}` : value;
}

function safeWorkspacePath(value) {
    if (typeof value !== 'string') return null;
    const path = value.trim().replaceAll('\\', '/');
    if (!path || path.startsWith('/') || path.includes('\0')) return null;
    const parts = path.split('/');
    return parts.some((part) => !part || part === '.' || part === '..') ? null : path;
}

// The server rewrites the managed guidance block in these files on every
// workspace request, so deleting one alone cannot stick. Reset rebuilds them.
export function isManagedWorkspaceFile(path) {
    return ['AGENTS.md', 'README.md'].includes(safeWorkspacePath(path) || '');
}

function workspaceFileName(path, fallback = 'workspace-file') {
    const part = String(path || '').split('/').filter(Boolean).at(-1);
    return (part || fallback).replace(/[\r\n/\\]/g, '-').slice(0, 180) || fallback;
}

function isJavaScriptWorkspaceFile(file) {
    return /\.(?:m?js)$/i.test(file?.path || file?.name || '');
}

function isTextWorkspaceFile(file) {
    const mimeType = String(file?.mimeType || '').toLowerCase();
    if (mimeType.startsWith('text/') || [
        'application/json', 'application/javascript', 'application/xml',
        'application/x-javascript'
    ].includes(mimeType)) return true;
    return /\.(?:c?js|mjs|json|md|txt|css|html?|xml|svg|ya?ml|toml|ini|csv)$/i
        .test(file?.path || file?.name || '');
}

function normalizedWorkspaceFile(file) {
    const path = safeWorkspacePath(file?.path);
    if (!path) return null;
    const size = Number(file?.size);
    const category = ['workspace', 'import', 'reference'].includes(file?.category)
        ? file.category
        : 'workspace';
    return {
        path,
        name: workspaceFileName(file?.name || path),
        size: Number.isSafeInteger(size) && size >= 0 ? size : 0,
        mimeType: typeof file?.mimeType === 'string' && file.mimeType
            ? file.mimeType.slice(0, 160)
            : 'application/octet-stream',
        modifiedAt: Number.isFinite(Number(file?.modifiedAt))
            ? Number(file.modifiedAt)
            : 0,
        category
    };
}

export function parseReviewedManifestId(source) {
    if (typeof source !== 'string') return null;
    const manifestBlock = source.match(
        /export\s+const\s+manifest\s*=\s*\{([\s\S]{0,6000}?)\}\s*;?/m
    );
    const id = manifestBlock?.[1]?.match(
        /(?:^|[,\n])\s*id\s*:\s*['"]([^'"\r\n]{1,160})['"]/m
    )?.[1];
    return id && /^(?!core\.)[a-z0-9][a-z0-9._-]*$/i.test(id) ? id : null;
}

export function workspaceReadBytes(result, maxBytes = MAX_WORKSPACE_FILE_BYTES) {
    const boundedMax = Number.isSafeInteger(maxBytes) && maxBytes >= 0
        ? maxBytes
        : MAX_WORKSPACE_FILE_BYTES;
    const declaredSize = Number(result?.size);
    if (Number.isFinite(declaredSize) && declaredSize > boundedMax) {
        throw new Error(`Workspace file exceeds the ${formatBytes(boundedMax)} limit`);
    }

    const encoded = typeof result?.dataBase64 === 'string'
        ? result.dataBase64
        : typeof result?.data === 'string'
            ? result.data
            : null;
    if (encoded !== null) {
        const compact = encoded.replace(/\s/g, '');
        if (compact.length > Math.ceil(boundedMax / 3) * 4 + 4) {
            throw new Error(`Workspace file exceeds the ${formatBytes(boundedMax)} limit`);
        }
        if (compact && (!/^[a-z0-9+/]*={0,2}$/i.test(compact) || compact.length % 4 === 1)) {
            throw new Error('Workspace file data is not valid base64');
        }
        let binary;
        try {
            binary = atob(compact);
        } catch {
            throw new Error('Workspace file data is not valid base64');
        }
        if (binary.length > boundedMax) {
            throw new Error(`Workspace file exceeds the ${formatBytes(boundedMax)} limit`);
        }
        const bytes = new Uint8Array(binary.length);
        for (let index = 0; index < binary.length; index++) {
            bytes[index] = binary.charCodeAt(index);
        }
        return bytes;
    }

    if (typeof result?.source !== 'string') {
        throw new Error('Workspace file response did not include file data');
    }
    const bytes = new TextEncoder().encode(result.source);
    if (bytes.byteLength > boundedMax) {
        throw new Error(`Workspace file exceeds the ${formatBytes(boundedMax)} limit`);
    }
    return bytes;
}

export function materializeWorkspaceFile(file, result, maxBytes = MAX_WORKSPACE_FILE_BYTES) {
    const record = normalizedWorkspaceFile({ ...file, ...result });
    if (!record) throw new Error('Workspace returned an invalid file path');
    const bytes = workspaceReadBytes(result, maxBytes);
    return new File([bytes], workspaceFileName(result?.name || record.path), {
        type: result?.mimeType || record.mimeType || 'application/octet-stream',
        lastModified: Number(result?.modifiedAt || record.modifiedAt) || Date.now()
    });
}

export function downloadBrowserFile(file, documentLike = document, urlApi = URL) {
    if (!(file instanceof Blob) || !documentLike?.body || !urlApi?.createObjectURL) return false;
    const href = urlApi.createObjectURL(file);
    const anchor = documentLike.createElement('a');
    anchor.href = href;
    anchor.download = file.name || 'workspace-file';
    documentLike.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    queueMicrotask(() => urlApi.revokeObjectURL?.(href));
    return true;
}

function finiteVector(value, { min = -10_000, max = 10_000 } = {}) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const result = { x: value.x, y: value.y, z: value.z };
    return Object.values(result).every((part) =>
        typeof part === 'number' && Number.isFinite(part) && part >= min && part <= max
    ) ? result : null;
}

function vectorFromEntity(value) {
    return finiteVector(value) || { x: 0, y: 1, z: 0 };
}

export function resolveAgentWebSocketURL(locationLike = window.location) {
    const params = new URLSearchParams(locationLike.search || '');
    const configured = Number(params.get('serverPort'));
    let port = Number.isSafeInteger(configured) && configured > 0 ? configured : null;
    if (!port) {
        const current = Number(locationLike.port);
        // Vite and its preview server are renderer-only; the Grid backend
        // remains on its default port unless Electron supplied serverPort.
        port = Number.isSafeInteger(current) && current > 0 && ![4173, 5173].includes(current)
            ? current
            : 312;
    }
    const protocol = locationLike.protocol === 'https:' ? 'wss:' : 'ws:';
    // Deliberately ignore serverHost/network preferences. This authority is
    // local-only even when the normal Grid world connects to another host.
    return `${protocol}//localhost:${port}/api/addons/ai-dev`;
}

function eventText(event) {
    switch (event.kind) {
        case 'user-message': return event.text || '';
        case 'assistant-delta': return event.delta || '';
        case 'command-output': return event.delta || '';
        case 'item-started':
        case 'item-completed': {
            const command = event.item?.command;
            if (Array.isArray(command)) return command.join(' ');
            return command || event.item?.text || event.item?.output || event.item?.type || '';
        }
        case 'diff-updated': return event.diff || '';
        case 'patch-updated': return (event.changes || [])
            .map((change) => `${change.kind || 'change'} ${change.path}\n${change.diff || ''}`)
            .join('\n');
        case 'approval-requested': {
            const primary = event.approvalType === 'command'
                ? (Array.isArray(event.command) ? event.command.join(' ') : event.command || 'Command')
                : event.approvalType === 'file-change'
                    ? (event.reason || 'Codex wants to change files.')
                    : `Requested permissions:\n${JSON.stringify(event.permissions || {}, null, 2)}`;
            const securityContext = [
                event.reason && event.approvalType === 'command' ? `Reason: ${event.reason}` : '',
                event.cwd ? `Working directory: ${event.cwd}` : '',
                event.grantRoot ? `Requested write root: ${event.grantRoot}` : '',
                event.additionalPermissions
                    ? `Additional permissions:\n${JSON.stringify(event.additionalPermissions, null, 2)}`
                    : '',
                event.networkApprovalContext
                    ? `Network context:\n${JSON.stringify(event.networkApprovalContext, null, 2)}`
                    : '',
                event.proposedExecpolicyAmendment
                    ? `Execution policy change:\n${JSON.stringify(event.proposedExecpolicyAmendment, null, 2)}`
                    : '',
                event.proposedNetworkPolicyAmendments
                    ? `Network policy changes:\n${JSON.stringify(event.proposedNetworkPolicyAmendments, null, 2)}`
                    : ''
            ].filter(Boolean);
            return [primary, ...securityContext].join('\n\n');
        }
        case 'approval-resolved': return event.decision ? `Decision: ${event.decision}` : 'Resolved';
        case 'approval-expired': return event.reason || 'No decision was made before the approval expired.';
        case 'approval-denied-policy': return (event.reason || 'Grid policy blocked this request.') +
            '\nGrid blocked this request before showing an approval prompt. No user rejection was recorded.';
        case 'user-input-requested': return (event.questions || [])
            .map((question) => `${question.header || 'Question'}: ${question.question || ''}`)
            .join('\n');
        case 'user-input-resolved': return 'Your answer was sent privately to Codex.';
        case 'user-input-expired': return event.reason || 'The question expired without an answer.';
        case 'turn-limit-reached': return event.reason || 'The configured turn limit was reached.';
        case 'turn-completed': return event.error || event.status || 'completed';
        case 'turn-started': return event.status || 'in progress';
        default: return '';
    }
}

function activityEntry(activity, id, label, text, { append = false } = {}) {
    if (!text) return;
    let entry = activity.entries.find((candidate) => candidate.id === id);
    if (!entry) {
        entry = { id, label, text: '' };
        activity.entries.push(entry);
    }
    entry.label = label || entry.label;
    entry.text = append ? `${entry.text}${text}` : text;
}

// Keep the app-server event stream lossless in memory, but project it into a
// conversation before rendering. Lifecycle notifications drive state and
// activity notifications live behind one disclosure instead of masquerading as
// messages from Codex.
// Pure history reducer, also used by the server. This module has no DOM work
// at import time and remains a self-contained source module for Grid's loader.
export const CHAT_HISTORY_LIMITS = Object.freeze({ events: 5000, bytes: 8 * 1024 * 1024 });
export function appendChatHistory(history, event) {
    const size = (value) => new TextEncoder().encode(JSON.stringify(value)).length;
    const previous = history.events.at(-1);
    const combine = previous && ['assistant-delta', 'command-output', 'reasoning-summary'].includes(event.kind)
        && previous.kind === event.kind && previous.threadId === event.threadId
        && previous.turnId === event.turnId && previous.itemId === event.itemId && previous.summaryIndex === event.summaryIndex
        && (previous.delta || '').length + (event.delta || '').length <= 256 * 1024;
    const entry = combine ? { ...event, firstSequence: previous.firstSequence || previous.sequence,
        delta: (previous.delta || '') + (event.delta || '') } : { ...event };
    if (combine) history.bytes -= size(history.events.pop());
    history.events.push(entry);
    history.bytes += size(entry);
    while (history.events.length > CHAT_HISTORY_LIMITS.events || history.bytes > CHAT_HISTORY_LIMITS.bytes) {
        history.bytes -= size(history.events.shift());
        history.truncated = true;
    }
    return history;
}
export function createChatHistory(events = [], truncated = false) {
    const history = { events: [], bytes: 0, truncated };
    for (const event of Array.isArray(events) ? events : []) {
        if (event && typeof event === 'object' && !Array.isArray(event)) appendChatHistory(history, event);
    }
    return history;
}

export function messageDeliveries(events = []) {
    const messages = new Map();
    for (const event of events) {
        if (event?.kind === 'user-message' && event.messageId) messages.set(event.messageId, { ...event });
        if (event?.kind === 'message-delivery' && messages.has(event.messageId)) {
            Object.assign(messages.get(event.messageId), { delivery: event.delivery, reason: event.reason });
        }
    }
    return messages;
}

export function projectTranscriptEvents(events = []) {
    const deliveries = messageDeliveries(events);
    const resolvedApprovals = new Set();
    const resolvedQuestions = new Set();
    for (const event of events) {
        if (event?.kind === 'approval-resolved' || event?.kind === 'approval-expired') {
            resolvedApprovals.add(event.requestId);
        }
        if (event?.kind === 'user-input-resolved' || event?.kind === 'user-input-expired') {
            resolvedQuestions.add(event.requestId);
        }
    }

    const items = [];
    const assistantItems = new Map();
    const activityItems = new Map();
    const reasoningItems = new Map();
    const ensureActivity = (event) => {
        const key = `${event.threadId || ''}:${event.turnId || 'thread'}`;
        let activity = activityItems.get(key);
        if (!activity) {
            activity = { type: 'activity', key, turnId: event.turnId || null, entries: [], working:false };
            activityItems.set(key, activity);
            items.push(activity);
        }
        return activity;
    };

    for (const event of events) {
        if (!event?.kind) continue;
        if (event.kind === 'turn-started') { ensureActivity(event).working=true; continue; }
        if (event.kind === 'reasoning-summary' || event.kind === 'item-completed' && event.item?.type==='reasoning') {
            const key=`${event.threadId||''}:${event.turnId||''}:${event.itemId||event.item?.id||'reasoning'}`;
            let reasoning=reasoningItems.get(key);
            if (!reasoning) { reasoning={type:'reasoning',key,text:'',parts:[],event};reasoningItems.set(key,reasoning);items.push(reasoning); }
            if (event.kind==='reasoning-summary') {
                const index=event.summaryIndex||0;
                reasoning.parts[index]=(reasoning.parts[index]||'')+(event.delta||'');
            } else if(event.item.summary?.length) reasoning.parts=event.item.summary;
            reasoning.text=reasoning.parts.filter(Boolean).join('\n\n');
            continue;
        }
        if (event.kind === 'user-message') {
            items.push({
                type: 'message',
                role: 'user',
                text: event.text || '',
                attachments: Array.isArray(event.attachments) ? event.attachments : [],
                ...(event.messageId ? { delivery: deliveries.get(event.messageId)?.delivery,
                    deliveryReason: deliveries.get(event.messageId)?.reason } : {}),
                event
            });
            continue;
        }
        if (event.kind === 'item-completed' && event.item?.type === 'agentMessage' && event.item.id && event.item.text) {
            const key = `${event.threadId || ''}:${event.turnId || ''}:${event.item.id || 'message'}`;
            let item = assistantItems.get(key);
            if (!item) { item = { type: 'message', role: 'assistant', text: '', event }; assistantItems.set(key, item); items.push(item); }
            item.text = event.item.text;
            continue;
        }
        if (event.kind === 'assistant-delta') {
            const key = `${event.threadId || ''}:${event.turnId || ''}:${event.itemId || 'message'}`;
            let item = assistantItems.get(key);
            if (!item) {
                item = { type: 'message', role: 'assistant', text: '', event };
                assistantItems.set(key, item);
                items.push(item);
            }
            item.text += event.delta || '';
            continue;
        }
        if (event.kind === 'approval-requested') {
            if (!resolvedApprovals.has(event.requestId)) items.push({ type: 'approval', event });
            continue;
        }
        if (event.kind === 'user-input-requested') {
            if (!resolvedQuestions.has(event.requestId)) items.push({ type: 'question', event });
            continue;
        }
        if (event.kind === 'approval-denied-policy') {
            items.push({ type: 'error', title: 'Blocked by Grid policy', text: eventText(event), event });
            continue;
        }
        if (event.kind === 'turn-limit-reached') {
            items.push({ type: 'error', text: eventText(event), event });
            continue;
        }
        if (event.kind === 'turn-completed') {
            const activity=activityItems.get(`${event.threadId||''}:${event.turnId||'thread'}`);
            if(activity) {activity.working=false;activity.status=event.status||'completed';}
            if (event.error || ['error', 'failed'].includes(String(event.status || '').toLowerCase())) {
                items.push({
                    type: 'error',
                    text: event.error || `Codex stopped with status: ${event.status}`,
                    event
                });
            }
            continue;
        }
        if (event.kind === 'message-delivery') continue;
        if (event.kind === 'command-output') {
            const activity = ensureActivity(event);
            activityEntry(
                activity,
                `output:${event.itemId || 'command'}`,
                'Command output',
                event.delta || '',
                { append: true }
            );
            continue;
        }
        if (event.kind === 'item-started') {
            const type = event.item?.type;
            if (type === 'agentMessage' || type === 'reasoning') continue;
            const text = eventText(event);
            if (text) {
                activityEntry(
                    ensureActivity(event),
                    `item:${event.item?.id || event.itemId || items.length}`,
                    type === 'commandExecution' ? 'Command' : 'Working',
                    text
                );
            }
            continue;
        }
        if (event.kind === 'diff-updated') {
            activityEntry(ensureActivity(event), 'diff', 'Current diff', event.diff || '');
            continue;
        }
        if (event.kind === 'patch-updated') {
            activityEntry(
                ensureActivity(event),
                `patch:${event.itemId || 'files'}`,
                'File changes',
                eventText(event)
            );
            continue;
        }
        if (event.kind === 'space-action') {
            activityEntry(
                ensureActivity(event),
                `space:${event.sequence || event.tool || items.length}`,
                'Grid action',
                event.summary || event.tool || 'Updated the active Grid space'
            );
        }
        // thread/turn lifecycle, item completion, and resolved/expired request
        // events intentionally do not create transcript items.
    }

    return items.filter((item) =>
        (item.type !== 'reasoning' || item.text.length > 0) &&
        (item.type !== 'message' || item.role !== 'assistant' || item.text.length > 0)
    );
}

export function pendingApprovalEvents(eventMap = new Map()) {
    const pending = [];
    for (const events of eventMap.values()) {
        for (const item of projectTranscriptEvents(events)) {
            if (item.type === 'approval') pending.push(item.event);
        }
    }
    return pending.sort((a, b) => (a.sequence || 0) - (b.sequence || 0));
}

function exportTextBlock(text) {
    // Treat message Markdown/HTML as literal text. Even an unfinished fence or
    // HTML block must not consume the next speaker heading.
    let fence = '```';
    for (const match of String(text).matchAll(/`+/g)) {
        if (match[0].length >= fence.length) fence = match[0] + '`';
    }
    return `${fence}text\n${text}\n${fence}`;
}

function exportHeading(text) {
    return String(text).replace(/[\r\n]+/g, ' ').replace(/[\\`*_{}\[\]()#+.!<>|~&-]/g, '\\$&');
}

// Export the full retained projection, independently of transcript pagination.
// Deliberately omit raw events, provider payloads, and attachment contents.
export function conversationExport({ threadId, title, assistantName = 'AI Dev', events = [],
    historyTruncated = false, inProgress = false }, format = 'markdown') {
    const transcript = projectTranscriptEvents(events).map(item => {
        if (item.type === 'message') return {
            type: item.type, role: item.role, text: item.text,
            ...(item.delivery ? { delivery: item.delivery, deliveryReason: item.deliveryReason || '' } : {}),
            ...(item.attachments?.length ? { attachments: item.attachments.map(file => ({
                name: file.name, size: file.size, mimeType: file.mimeType
            })) } : {})
        };
        if (item.type === 'activity') return {
            type: item.type, entries: item.entries.map(entry => ({ label: entry.label, text: entry.text }))
        };
        return { type: item.type, ...(item.title ? { title: item.title } : {}), text: item.text || eventText(item.event) };
    });
    const data = { version: 1, threadId, title, assistantName, historyTruncated, inProgress, transcript };
    const stem = String(title || 'conversation').normalize('NFKC')
        .replace(/[\x00-\x1f\x7f<>:"/\\|?*]/g, '-').replace(/\s+/g, ' ')
        .replace(/^[. ]+|[. ]+$/g, '').slice(0, 80) || 'conversation';
    if (format === 'json') return {
        name: `${stem}.json`, mimeType: 'application/json', text: JSON.stringify(data, null, 2) + '\n'
    };
    const parts = [`# ${exportHeading(title || 'Conversation')}`];
    if (historyTruncated) parts.push('Earlier history exceeded the local storage limit. This is the retained conversation.');
    if (inProgress) parts.push('Snapshot taken while a response was in progress.');
    for (const item of transcript) {
        if (item.type === 'message') {
            parts.push(`## ${exportHeading(item.role === 'user' ? 'You' : assistantName)}`, exportTextBlock(item.text));
            if (item.delivery && item.delivery !== 'sent') parts.push(exportTextBlock(`Delivery: ${item.delivery}${item.deliveryReason ? ` · ${item.deliveryReason}` : ''}`));
            if (item.attachments?.length) parts.push(exportTextBlock('Attachments: ' + item.attachments.map(file => file.name).join(', ')));
        } else if (item.type === 'activity') {
            parts.push('## Activity');
            for (const entry of item.entries) {
                parts.push(`### ${exportHeading(entry.label)}`, exportTextBlock(entry.text));
            }
        } else {
            const label = item.title || { error: 'Error', reasoning:'Reasoning summary', approval: 'Approval needed', question: 'Question' }[item.type];
            parts.push(`## ${exportHeading(label || item.type)}`, exportTextBlock(item.text));
        }
    }
    if (!transcript.length) parts.push('No messages yet.');
    return { name: `${stem}.md`, mimeType: 'text/markdown;charset=utf-8', text: parts.join('\n\n') + '\n' };
}

export function parseMessageBlocks(value = '') {
    const lines = String(value).replace(/\r\n?/g, '\n').split('\n');
    const blocks = [];
    let paragraph = [];
    let list = null;
    let code = null;

    const flushParagraph = () => {
        if (!paragraph.length) return;
        blocks.push({ type: 'paragraph', text: paragraph.join('\n') });
        paragraph = [];
    };
    const flushList = () => {
        if (!list) return;
        blocks.push(list);
        list = null;
    };
    const flushCode = () => {
        if (!code) return;
        blocks.push({ ...code, text: code.lines.join('\n') });
        code = null;
    };

    for (const line of lines) {
        const fence = line.match(/^\s*```\s*([^`]*)$/);
        if (fence) {
            if (code) flushCode();
            else {
                flushParagraph();
                flushList();
                code = { type: 'code', language: fence[1].trim(), lines: [] };
            }
            continue;
        }
        if (code) {
            code.lines.push(line);
            continue;
        }

        const unordered = line.match(/^\s*[-*+]\s+(.+)$/);
        const ordered = line.match(/^\s*\d+[.)]\s+(.+)$/);
        if (unordered || ordered) {
            flushParagraph();
            const type = ordered ? 'ordered-list' : 'unordered-list';
            if (!list || list.type !== type) flushList();
            if (!list) list = { type, items: [] };
            list.items.push((ordered || unordered)[1]);
            continue;
        }
        if (!line.trim()) {
            flushParagraph();
            flushList();
            continue;
        }
        flushList();
        paragraph.push(line);
    }
    flushParagraph();
    flushList();
    flushCode();
    return blocks;
}

function appendInlineFormatting(container, value) {
    const text = String(value || '');
    const token = /(`[^`\n]+`|\*\*[^*\n]+\*\*)/g;
    let offset = 0;
    for (const match of text.matchAll(token)) {
        if (match.index > offset) container.append(document.createTextNode(text.slice(offset, match.index)));
        const raw = match[0];
        const element = document.createElement(raw.startsWith('`') ? 'code' : 'strong');
        element.textContent = raw.startsWith('`') ? raw.slice(1, -1) : raw.slice(2, -2);
        if (raw.startsWith('`')) {
            element.style.cssText = 'padding:1px 4px;border-radius:4px;background:#262b39;color:#dbe7ff;font:0.92em ui-monospace,monospace;';
        }
        container.append(element);
        offset = match.index + raw.length;
    }
    if (offset < text.length) container.append(document.createTextNode(text.slice(offset)));
}

function appendRichText(container, value, createCopyButton) {
    container.replaceChildren();
    for (const block of parseMessageBlocks(value)) {
        if (block.type === 'code') {
            const wrap = makeElement('div', 'ai-dev-code-block', 'margin:8px 0;border:1px solid #303647;border-radius:7px;background:#0b0e15;overflow:hidden;');
            if (createCopyButton) {
                const tools = makeElement('div', '', 'display:flex;align-items:center;justify-content:space-between;gap:12px;padding:5px 9px;border-bottom:1px solid #303647;');
                const language = makeElement('span', '', 'color:#9aa6bc;font:11px system-ui;');
                language.textContent = block.language || 'Code';
                tools.append(language, createCopyButton(block.text, 'Copy code', { iconOnly:true, codeBlock:true }));
                wrap.append(tools);
            }
            const pre = makeElement(
                'pre',
                '',
                'margin:0;padding:9px 10px;overflow:auto;white-space:pre;word-break:normal;' +
                'color:#d7deeb;font:11px/1.5 ui-monospace,monospace;'
            );
            const code = document.createElement('code');
            code.textContent = block.text;
            if (block.language) code.dataset.language = block.language;
            pre.append(code);
            wrap.append(pre);
            container.append(wrap);
            continue;
        }
        if (block.type === 'unordered-list' || block.type === 'ordered-list') {
            const list = document.createElement(block.type === 'ordered-list' ? 'ol' : 'ul');
            list.style.cssText = 'margin:6px 0;padding-left:22px;';
            for (const item of block.items) {
                const entry = document.createElement('li');
                appendInlineFormatting(entry, item);
                list.append(entry);
            }
            container.append(list);
            continue;
        }
        const paragraphElement = makeElement('div', '', 'margin:0 0 7px;white-space:pre-wrap;');
        const paragraphLines = block.text.split('\n');
        paragraphLines.forEach((line, index) => {
            if (index) paragraphElement.append(document.createElement('br'));
            appendInlineFormatting(paragraphElement, line);
        });
        container.append(paragraphElement);
    }
}

const aiDev = {
    async onLoad(grid, ctx) {
        this.grid = grid;
        this.ctx = ctx;
        this.socket = null;
        this.socketReady = false;
        this.connectPromise = null;
        this.connectResolve = null;
        this.connectReject = null;
        this.pending = new Map();
        this.nextRequestId = 1;
        this.reconnectAttempt = 0;
        this.bootstrapChallenge = null;
        this.bootstrapProofPending = false;
        this.pairingRequired = false;
        this.pairingMode = null;
        this.pairingConfirmationToken = '';
        this.pairingCode = '';
        this.connectCredentialsSent = false;
        this.sessionOwnerKey = null;
        this.spaceToolInFlight = new Set();
        this.views = new Set();
        this.viewDisposals = new Set();
        this.status = {
            connected: false,
            authenticated: false,
            adapter: 'codex',
            message: 'Connecting to the local Grid agent host…'
        };
        this.models = [];
        this.threadSettingsPending = new Set();
        this.draftThreadSettings = { model: null, effort: 'high', serviceTier: 'default' };
        this.repoAvailable = false;
        this._setDelegationState({ enabled: false });
        this.delegationUpdating = false;
        this.inspectionInFlight = new Set();
        this.directWorldContext = null;
        this.directWorldPending = null;
        this.directWorldCount = 0;
        this.directWorldEnableIdentity = null;
        this.directWorldMode = 'short';
        this.directWorldEnableIntent = null;
        this.directWorldGrant = null;
        this.diagnosticErrors = [];
        this.diagnosticSequence = 0;
        this.diagnosticStartedAt = Date.now();
        this.threads = new Map();
        this.supportsFollowups = false;
        this.supportsConversations = false;
        this.supportsMessageEditing = false;
        this.supportsMessageVersions = false;
        this.versionSwitches = new Set();
        this.chatAccess = false;
        this.currentThreadId = null;
        this.events = new Map();
        this.chatHistories = new Map();
        this.workspaceFiles = [];
        this.workspaceFilesTruncated = false;
        this.workspaceSelectedPath = null;
        this.workspacePreview = null;
        this.workspaceFileCache = new Map();
        this.workspaceFileCacheBytes = 0;
        this.workspaceLoadingPath = null;
        this.workspaceRefreshing = false;
        this.review = null;
        this.loginInfo = null;
        this.limits = { ...DEFAULT_LIMITS };
        this.limitRanges = { ...DEFAULT_LIMIT_RANGES };
        this.limitsRevision = 0;
        this.embodimentId = ctx.previousState?.embodimentId || null;
        this.avatar = normalizeAiDevAvatar(grid.storage?.get?.(AVATAR_DATA_KEY, null));
        this.agentName = normalizeAgentName(grid.storage?.get?.('agentName', ''));
        this.nameLabel = normalizeAiDevNameLabel(grid.storage?.get?.('nameLabel', null));
        // Appearance is a profile preference; placement belongs to a space.
        // The old global spawnAvatar setting must never create a new object
        // just because this profile enters a different layer.
        this.spawnAvatar = !!this.embodimentId;
        this.avatarWalkMode = grid.storage?.get?.('avatarWalkMode', true) !== false;
        this.avatarLookPitch = ctx.previousState?.avatarLookPitch || 0;
        this.avatarControllerOwner = Symbol('ext.ai-dev:avatar-controller');
        this.avatarController = null;
        this.avatarWalk = null;
        this.avatarMotionError = '';
        this.showLauncher = grid.storage?.get?.('showLauncher', false) === true;
        this.embodimentOwner = grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey;
        this.embodimentGeneration = 0;
        this.embodimentPending = null;
        this.embodimentSpaceChanging = ctx.previousState?.embodimentSpaceChanging === true;
        this.presentationControls = new Set();
        this.launcherButtons = new Set();
        this.avatarLoading = false;
        this.avatarError = '';
        this.avatarOperation = 0;
        this.avatarDisabled = false;
        this.avatarPreviewClip = ctx.previousState?.avatarPreviewClip || null;
        this.avatarOneShot = ctx.previousState?.avatarOneShot ? { ...ctx.previousState.avatarOneShot, returning: false } : null;
        this.avatarPlaybackPending = null;
        this.busy = false;
        this.disposed = false;
        grid.modules.on('avatar:emotes-changed', () => {
            if (this.avatarPreviewClip?.startsWith('custom-')
                && !this._importedAvatarAnimations().some(entry => entry.id === this.avatarPreviewClip)) {
                void this._previewAvatar(null).catch(error => this._notify(error.message));
            }
            this._renderAll();
        });
        ctx.use(() => this._stopAvatarMotion('AI Dev unloaded'));

        grid.hooks?.register?.('files:gc-keep', (keep) => {
            if (this.avatar?.hash) keep.add(this.avatar.hash);
        });

        const componentDisposer = grid.modules.get('core.components')?.api
            ?.registerDefinition?.(createAiDevLauncherComponentDefinition(), {
                owner: grid.moduleId
            });
        if (typeof componentDisposer !== 'function') {
            throw new Error('AI Dev could not register its launcher component');
        }
        ctx.use(componentDisposer);

        const ui = grid.modules.get('core.ui')?.api;
        const kindDisposer = ui?.registerWindowKind?.(WINDOW_KIND, (params, context) => {
            const owner = grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey;
            if (context?.entity && context.entity.data?.owner !== owner) return null;
            return this._buildWindowOptions(params);
        });
        ctx.use(kindDisposer);
        this._registerPresentation(ui, ctx);

        const commandDisposer = grid.modules.get('core.console')?.api?.registerCommand?.(
            'ai_dev',
            async (args = []) => {
                const subcommand = String(args[0] || 'open').toLowerCase();
                if (subcommand === 'status') {
                    const status = await this._request('status/read').catch((error) => ({
                        unavailable: true,
                        error: error.message
                    }));
                    const consoleApi = grid.modules.get('core.console')?.api;
                    consoleApi?.log?.(
                        status.unavailable
                            ? `AI Dev unavailable: ${status.error}`
                            : `AI Dev: ${status.authenticated ? 'authenticated' : 'sign-in needed'} · ${status.adapter || 'codex'}`,
                        status.unavailable ? '#ff7272' : '#67d8ef',
                        status.unavailable ? 'error' : 'info'
                    );
                    return;
                }
                this.open({ mode: subcommand === 'repo' ? 'repo' : 'module' });
            },
            'Open the private Codex development surface',
            {
                owner: grid.moduleId,
                usage: 'ai_dev [open|sandbox|repo|status]',
                examples: ['ai_dev', 'ai_dev sandbox', 'ai_dev repo', 'ai_dev status'],
                category: 'Development'
            }
        );
        ctx.use(commandDisposer);

        // The same entry points from the module's own Cyberdeck → Modules
        // row: the primary action is the row's launch button, and both appear
        // in the row's right-click menu.
        ctx.use(ui?.registerModuleAction?.({
            id: `${grid.moduleId}:open`,
            label: 'Open AI Dev',
            icon: 'grid:sparkles',
            description: 'Open the private Codex development surface',
            primary: true,
            run: () => this.open({ mode: 'module' })
        }, { owner: grid.moduleId }));
        ctx.use(ui?.registerModuleAction?.({
            id: `${grid.moduleId}:open-repo`,
            label: 'Open repo workspace',
            icon: '⌁',
            description: 'Open AI Dev against the repository workspace',
            run: () => this.open({ mode: 'repo' })
        }, { owner: grid.moduleId }));
        ctx.use(ui?.registerModuleAction?.({
            id: `${grid.moduleId}:summon`,
            label: 'Summon avatar here',
            icon: 'grid:sparkles',
            description: 'Place your AI Dev avatar in this space',
            run: () => this._setSpawnAvatar(true)
        }, { owner: grid.moduleId }));

        grid.modules.on('entity:removed', ({ id }) => {
            if (id === this.embodimentId) {
                this._stopAvatarMotion('Avatar removed');
                this.embodimentId = null;
            }
        });
        grid.modules.on('module:before-unload', ({ id }) => {
            if (['core.ui', 'core.spaces', 'core.users', 'core.entities', 'core.components', 'core.permissions', 'core.scene'].includes(id)) this._revokeDirectWorldActions();
            if (['core.physics', 'core.scene', 'core.entities', 'core.spaces', 'core.users', 'core.components'].includes(id)) {
                this._stopAvatarMotion('Avatar dependency reloading');
            }
        });
        grid.modules.on('module:error', ({ id, phase, error }) => {
            this.diagnosticErrors.push({
                sequence: ++this.diagnosticSequence, at: Date.now(),
                moduleId: String(id || 'unknown').slice(0, 160),
                phase: String(phase || 'unknown').slice(0, 40),
                message: String(error?.message || error || 'Module failed').slice(0, 512)
            });
            if (this.diagnosticErrors.length > 64) this.diagnosticErrors.shift();
        });
        grid.modules.on('module-artifact:review-requested', ({ entityId }) => {
            void this.reviewSharedModule(entityId);
        });
        this._migrateLegacyData();
        for (const event of ['context:changed', 'layer:changed', 'space:loaded']) {
            grid.modules.on(event, () => this._revokeDirectWorldActions());
        }

        if (typeof document !== 'undefined' && typeof ctx.addDOMListener === 'function') {
            ctx.addDOMListener(document, 'dragover', (event) => {
                if (!event.dataTransfer?.types?.includes?.(AI_DEV_WORKSPACE_FILE_MIME)) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = 'copy';
            });
            ctx.addDOMListener(document, 'drop', (event) => {
                if (!event.dataTransfer?.types?.includes?.(AI_DEV_WORKSPACE_FILE_MIME)) return;
                event.preventDefault();
                if (event.target?.closest?.('.ai-dev-root')) return;
                let payload = null;
                try {
                    payload = JSON.parse(
                        event.dataTransfer.getData(AI_DEV_WORKSPACE_FILE_MIME)
                    );
                } catch { /* Ignore malformed or foreign drag payloads. */ }
                if (!payload?.path) return;
                void this._placeWorkspaceFile(payload.path, null, { requireCached: true });
            });
        }

        ctx.hooks?.register('core:before-reload', () => this._prepareDelegationReload());
        ctx.use(() => this._closeSocket());
        void this._connect().catch(() => {});
        ui?.showNotification?.('AI Dev loaded — open it from Cyberdeck → Modules', 4200);
    },

    _registerPresentation(ui, ctx) {
        ctx.use(ui?.registerWidgetKind?.(LAUNCHER_WIDGET, () =>
            this.disposed || this.avatarDisabled ? null : this._buildLauncherDefinition(), {
                owner: this.grid.moduleId, label: 'AI Dev button',
                description: 'Circular launcher for your private AI Dev window.',
                defaultPlacement: 'bottom-right', defaultVisible: false, configurable: true
            }));
        ui?.createWidget?.({ id: LAUNCHER_WIDGET, kind: LAUNCHER_WIDGET });
        this.grid.modules.on('widget:visibility-changed', ({ id, visible }) => {
            if (id !== LAUNCHER_WIDGET || this.disposed || this.avatarDisabled) return;
            this.showLauncher = visible === true;
            this.grid.storage?.set?.('showLauncher', this.showLauncher);
            this._syncPresentationControls();
        });
        ctx.use(ui?.registerSettingsSection?.({
            id: 'ext.ai-dev:presentation', label: 'AI Dev', icon: 'grid:sparkles', order: 1000,
            description: 'Choose how to open AI Dev and whether your bot appears in the space.',
            render: container => {
                const controls = this._buildPresentationControls();
                container.append(controls.root);
                const open = document.createElement('button');
                open.type = 'button';
                open.textContent = 'Open AI Dev';
                open.onclick = () => this.open();
                container.append(open);
                return () => this.presentationControls.delete(controls);
            }
        }, { owner: this.grid.moduleId }));
    },

    _buildPresentationControls() {
        const root = makeElement('div', '', 'display:flex;flex-direction:column;gap:10px;font:12px/1.4 system-ui;color:inherit;');
        const toggle = (title, description, run) => {
            const row = makeElement('label', '', 'display:flex;align-items:flex-start;gap:8px;cursor:pointer;');
            const input = document.createElement('input');
            input.type = 'checkbox';
            input.setAttribute('aria-label', title);
            input.style.cssText = 'margin:3px 0;accent-color:#55c7e8;';
            const copy = document.createElement('span');
            copy.textContent = title;
            const help = makeElement('small', '', 'display:block;color:#9fa8bf;');
            help.textContent = description;
            copy.append(help);
            row.append(input, copy);
            input.onchange = () => run(input.checked);
            root.append(row);
            return input;
        };
        const launcher = toggle('Show launcher button', 'A movable circle that opens your AI Dev window.', value => this._setLauncherVisible(value));
        const placement = makeElement('div', '', 'display:flex;gap:8px;flex-wrap:wrap;');
        const summon = document.createElement('button');
        summon.type = 'button'; summon.textContent = 'Summon here';
        summon.onclick = () => void this._setSpawnAvatar(true);
        const dismiss = document.createElement('button');
        dismiss.type = 'button'; dismiss.textContent = 'Dismiss here';
        dismiss.onclick = () => void this._setSpawnAvatar(false);
        placement.append(summon, dismiss);
        root.append(placement);
        const walk = toggle('Stand on ground', 'Use gravity and Walk Mode collisions. The bot can walk and turn independently of your camera. Off allows flying movement.', value => this._setAvatarWalkMode(value));
        const status = makeElement('small', '', 'color:#9fa8bf;');
        status.setAttribute('role', 'status');
        root.append(status);
        const controls = { root, launcher, summon, dismiss, walk, status };
        this.presentationControls.add(controls);
        this._syncPresentationControls();
        return controls;
    },

    _syncPresentationControls() {
        const visible = this.grid?.modules?.get('core.ui')?.api?.getWidget?.(LAUNCHER_WIDGET)?.visible;
        const here = !!this._ownedEmbodiment();
        for (const controls of this.presentationControls || []) {
            controls.launcher.checked = visible ?? this.showLauncher;
            controls.summon.disabled = here || !!this.embodimentPending || this.avatarDisabled || this.embodimentSpaceChanging;
            controls.dismiss.disabled = !here && !this.embodimentPending;
            if (controls.walk) {
                controls.walk.checked = this.avatarWalkMode === true;
                controls.walk.disabled = !here;
            }
            controls.status.textContent = this.embodimentPending ? 'Summoning avatar…'
                : here ? this.avatarMotionError || 'Your avatar stays in this space. Dismiss here removes only this placement.'
                    : 'No avatar in this space. Summon here to place one; your selected appearance is kept.';
        }
    },

    _setLauncherVisible(value) {
        this.showLauncher = value === true;
        this.grid?.storage?.set?.('showLauncher', this.showLauncher);
        this.grid?.modules?.get('core.ui')?.api?.setWidgetVisible?.(LAUNCHER_WIDGET, this.showLauncher);
        this._syncPresentationControls();
    },

    async _setSpawnAvatar(value) {
        const world = this._avatarWorldKey();
        const ctx = this.ctx;
        const entity = this._ownedEmbodiment();
        this.spawnAvatar = value === true;
        if (!this.spawnAvatar) {
            this._stopAvatarMotion('Avatar dismissed');
            this.embodimentGeneration = (this.embodimentGeneration || 0) + 1;
            this.avatarWaveSequence = (this.avatarWaveSequence || 0) + 1;
            this.avatarPreviewClip = null;
            this.avatarOneShot = null;
            await this.embodimentPending;
            // Dismiss is an ordinary active-world edit, with permissions and
            // undo. It must not erase saved placements in other spaces.
            if (this.ctx === ctx && this._avatarWorldKey() === world && entity) {
                try { await this.grid.modules.get('core.ui')?.api?.removeEntity?.(entity.id, 'dismiss AI Dev avatar'); }
                catch (error) { this._notify(error.message); }
                this.embodimentId = this.grid.modules.get('core.entities')?.api?.get?.(entity.id) ? entity.id : null;
                if (this.embodimentId) this.spawnAvatar = true;
            }
        }
        // A rapid off/on can overlap a pending spawn. Removal waits for it
        // before the latest preference creates a replacement.
        if (this.ctx === ctx && this._avatarWorldKey() === world && this.spawnAvatar
            && !this.disposed && !this.avatarDisabled) {
            await this._ensureEmbodiment({ summon: true });
        }
        this._renderAll();
    },

    _buildLauncherDefinition() {
        const launcher = makeElement('button', 'ai-dev-launcher');
        launcher.type = 'button';
        launcher.textContent = '✦';
        launcher.style.cssText = 'width:48px;height:48px;border-radius:50%;border:1px solid #427f98;background:#102733;color:#8de8ff;box-shadow:0 3px 14px #0006;cursor:pointer;font:26px system-ui;';
        this.launcherButtons.add(launcher);
        launcher.title = `Open ${this._agentDisplayName()}`;
        launcher.setAttribute('aria-label', `Open ${this._agentDisplayName()}`);

        let drag = null;
        let dragListeners = null;
        let suppressClick = false;

        const detachDragListeners = () => {
            if (!dragListeners) return;
            globalThis.window?.removeEventListener?.('mousemove', dragListeners.move);
            globalThis.window?.removeEventListener?.('mouseup', dragListeners.up);
            globalThis.window?.removeEventListener?.('blur', dragListeners.blur);
            dragListeners = null;
        };

        const finishDrag = () => {
            const finished = drag;
            drag = null;
            detachDragListeners();
            if (!finished) return;
            finished.widget.el.classList.remove('grid-widget--dragging');
            if (!finished.moved) return;

            suppressClick = true;
            this.ctx.setTimeout(() => {
                suppressClick = false;
            }, 0);
            finished.widget.setPosition(finished.x, finished.y);
            finished.widget.snapToCorner({
                distance: 80,
                grouping: true
            });
        };

        const moveDrag = (event) => {
            if (!drag || drag.widget.movementLocked) return;
            if (!drag.moved) {
                const distance = Math.hypot(
                    event.clientX - drag.startX,
                    event.clientY - drag.startY
                );
                if (distance < 5) return;
                drag.moved = true;
                const bounds = drag.widget.el.getBoundingClientRect();
                drag.offsetX = drag.startX - bounds.left;
                drag.offsetY = drag.startY - bounds.top;
                drag.widget.el.classList.add('grid-widget--dragging');
            }
            const layer = drag.widget.el.closest?.('.grid-widget-layer');
            const layerBounds = layer?.getBoundingClientRect?.() || { left: 0, top: 0 };
            drag.x = event.clientX - layerBounds.left - drag.offsetX;
            drag.y = event.clientY - layerBounds.top - drag.offsetY;
            // Preview directly and commit once on mouseup. The public handle
            // then performs viewport clamping, persistence, and corner snap;
            // module code does not need WidgetManager internals.
            drag.widget.el.style.left = `${drag.x}px`;
            drag.widget.el.style.top = `${drag.y}px`;
        };

        const beginDrag = (event) => {
            const widget = this.grid.modules.get('core.ui')?.api?.getWidget?.(LAUNCHER_WIDGET);
            if (event.button !== 0 || !widget || widget.movementLocked) return;
            event.preventDefault();
            event.stopPropagation();
            detachDragListeners();
            drag = {
                widget,
                startX: event.clientX,
                startY: event.clientY,
                moved: false,
                offsetX: 0,
                offsetY: 0,
                x: widget.x,
                y: widget.y
            };
            const move = (moveEvent) => moveDrag(moveEvent);
            const up = () => finishDrag();
            const blur = () => finishDrag();
            globalThis.window?.addEventListener?.('mousemove', move);
            globalThis.window?.addEventListener?.('mouseup', up);
            globalThis.window?.addEventListener?.('blur', blur);
            dragListeners = { move, up, blur };
        };

        const onClick = (event) => {
            if (suppressClick) {
                suppressClick = false;
                event.preventDefault();
                event.stopPropagation();
                return;
            }
            void this.open();
        };
        launcher.addEventListener('mousedown', beginDrag);
        launcher.addEventListener('click', onClick);

        return {
            chrome: 'bare', content: launcher, width: 48,
            ariaLabel: 'AI Dev launcher', visible: this.showLauncher,
            cornerSnapping: { size: 48, gap: 10, edge: 20, snapDistance: 80 },
            cornerSlot: { corner: 'bottom-right', axis: 'vertical', index: 5 },
            contextMenuItems: widget => [{ label: 'Hide AI Dev button', icon: 'grid:close', action: () => widget.hide() }],
            onDestroy: () => {
                detachDragListeners();
                drag = null;
                launcher.removeEventListener('mousedown', beginDrag);
                launcher.removeEventListener('click', onClick);
                this.launcherButtons.delete(launcher);
            }
        };
    },

    async onReady() {
        // At boot, onReady runs just before the startup space is loaded; the
        // documented onSpaceEnter hook below is authoritative. This short
        // fallback is for installing AI Dev into an already-running world.
        this.ctx.setTimeout(() => {
            if (!this.embodimentSpaceChanging) void this.onSpaceEnter();
        }, 300);
    },

    async onSpaceLeave() {
        this._stopAvatarMotion('Left the active space');
        this.embodimentSpaceChanging = true;
        this.embodimentGeneration = (this.embodimentGeneration || 0) + 1;
        this.avatarWaveSequence = (this.avatarWaveSequence || 0) + 1;
        this.avatarPreviewClip = null;
        this.avatarOneShot = null;
        this.spawnAvatar = false;
        await this.embodimentPending;
        // Embodiments are persistent layer content. Let core.spaces snapshot
        // and unload them without broadcasting a deletion to other visitors.
        // Entering the layer again adopts this owner's saved capsule or VRM.
        this.embodimentId = null;
        this._syncPresentationControls();
    },

    async onSpaceEnter() {
        this.embodimentSpaceChanging = false;
        const entity = this._findEmbodimentInActiveSpace();
        this.embodimentId = entity?.id || null;
        this.spawnAvatar = !!entity;
        if (entity) await this._ensureEmbodiment();
        this._syncPresentationControls();
    },

    async onDisable() {
        this.avatarDisabled = true;
        this.grid?.modules?.get('core.ui')?.api?.getWidget?.(LAUNCHER_WIDGET)?.destroy();
        this.avatarOperation++;
        this.avatarLoading = false;
        this._setDelegationState({ enabled: false });
        if (this.socketReady) await this._request('delegation/set', { enabled: false }).catch(() => {});
        await this._removeEmbodiment();
    },

    async onEnable() {
        this.avatarDisabled = false;
        this.grid?.modules?.get('core.ui')?.api?.createWidget?.({ id: LAUNCHER_WIDGET, kind: LAUNCHER_WIDGET });
        await this.onSpaceEnter();
    },

    async onUnload(grid, { reloading } = {}) {
        this._stopAvatarMotion('AI Dev unloaded');
        this._setDelegationState({ enabled: false });
        this.disposed = true;
        this.embodimentGeneration++;
        await this.embodimentPending;
        const viewDisposals = [...this.views].map((view) => this._disposeView(view));
        await Promise.allSettled([...viewDisposals, ...this.viewDisposals]);
        this._closeSocket();
        this.views.clear();
        if (!reloading) {
            await this._removeEmbodiment(grid);
            return null;
        }
        return { embodimentId: this.embodimentId,
            ...(Number.isFinite(this.avatarLookPitch) ? { avatarLookPitch: this.avatarLookPitch } : {}),
            ...(this.embodimentSpaceChanging ? { embodimentSpaceChanging: true } : {}),
            ...(this.avatarOneShot ? { avatarOneShot: { entityId: this.avatarOneShot.entityId, clip: this.avatarOneShot.clip, returnTo: this.avatarOneShot.returnTo || null } } : {}),
            ...(this.avatarPreviewClip ? { avatarPreviewClip: this.avatarPreviewClip } : {}) };
    },

    async onClearData() {
        const result = await this._request('data/clear');
        this._clearClientData();
        this.agentName = '';
        this.nameLabel = normalizeAiDevNameLabel(null);
        this.spawnAvatar = false;
        this.avatarWalkMode = true;
        this.avatarLookPitch = 0;
        this._setLauncherVisible(false);
        await this._removeEmbodiment();
        for (const view of this.views) if (view.agentName) view.agentName.value = '';
        this.avatarOperation++;
        this.avatarLoading = false;
        this.avatar = null;
        this.avatarError = '';
        const avatarEntity = this.embodimentId && this.grid.modules.get('core.entities')?.api?.get?.(this.embodimentId);
        if (avatarEntity) await this._applyAvatarToEmbodiment(avatarEntity, null);

        this.threads.clear();
        this.events.clear();
        this.chatHistories?.clear();
        this.currentThreadId = null;
        this.workspaceFiles = [];
        this.workspaceFilesTruncated = false;
        this.workspaceSelectedPath = null;
        this.workspacePreview = null;
        this.workspaceFileCache.clear();
        this.workspaceFileCacheBytes = 0;
        this.review = null;
        this.limits = { ...DEFAULT_LIMITS };
        this.limitsRevision += 1;
        this.busy = false;
        this._setEmbodimentBusy(false);
        this._renderAll();

        // The capability session was part of the cleared data. Reconnect with
        // a fresh signed profile proof so a factory reset cannot silently keep
        // using the old bearer or authorization.
        try { this.socket?.close?.(1000, 'AI Dev data cleared'); } catch { /* reconnect handles it */ }
        return result;
    },

    _migrateLegacyData() {
        if (!this.grid.storage?.get || !this.grid.storage?.set) return;
        const legacy = this.grid.modules.get('core.storage')?.api;
        if (!legacy?.get || !legacy?.remove) return;
        for (const [legacyKey, nextKey] of [
            [LEGACY_SESSION_STORAGE_KEY, SESSION_DATA_KEY],
            [LEGACY_LIMITS_STORAGE_KEY, LIMITS_DATA_KEY]
        ]) {
            if (this.grid.storage.get(nextKey, null) !== null) continue;
            const value = legacy.get(legacyKey, null);
            if (value === null) continue;
            this.grid.storage.set(nextKey, value);
            legacy.remove(legacyKey);
        }
    },

    _dataGet(key, fallback = null) {
        if (this.grid.storage?.get) return this.grid.storage.get(key, fallback);
        const legacyKey = key === SESSION_DATA_KEY
            ? LEGACY_SESSION_STORAGE_KEY
            : LEGACY_LIMITS_STORAGE_KEY;
        return this.grid.modules.get('core.storage')?.api?.get?.(legacyKey, fallback) ?? fallback;
    },

    _dataSet(key, value) {
        if (this.grid.storage?.set) return this.grid.storage.set(key, value);
        const legacyKey = key === SESSION_DATA_KEY
            ? LEGACY_SESSION_STORAGE_KEY
            : LEGACY_LIMITS_STORAGE_KEY;
        return this.grid.modules.get('core.storage')?.api?.set?.(legacyKey, value);
    },

    _dataRemove(key) {
        if (this.grid.storage?.remove) return this.grid.storage.remove(key);
        const legacyKey = key === SESSION_DATA_KEY
            ? LEGACY_SESSION_STORAGE_KEY
            : LEGACY_LIMITS_STORAGE_KEY;
        return this.grid.modules.get('core.storage')?.api?.remove?.(legacyKey);
    },

    _clearClientData() {
        for(const view of this.views||[]){if(view.messageEdit){void this._disposeView(view.messageEdit);view.messageEdit=null;}}
        this.grid.storage?.clear?.();
        const legacyStorage = this.grid.modules.get('core.storage')?.api;
        legacyStorage?.remove?.(LEGACY_SESSION_STORAGE_KEY);
        legacyStorage?.remove?.(LEGACY_LIMITS_STORAGE_KEY);
    },

    open({ mode = null } = {}) {
        const uiModule = this.grid.modules.get('core.ui');
        const existing = [...(uiModule?.windowManager?.windows || [])]
            .find((win) => win.kind === WINDOW_KIND);
        if (existing) {
            existing.activate?.();
            const view = [...this.views].find((candidate) => candidate.root === existing.body?.firstChild);
            if (view && mode) view.mode.value = mode;
            return existing;
        }
        const ownerKey = this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey || null;
        const options = this._buildWindowOptions({ ownerKey, initialMode: mode || 'module' });
        return this.grid.modules.get('core.ui')?.api?.createWindow?.({
            kind: WINDOW_KIND,
            params: { ownerKey },
            ...options
        });
    },

    _buildWindowOptions(params = {}) {
        const view = this._buildView(params.initialMode || 'module');
        return {
            title: this._agentDisplayName(),
            content: view.root,
            width: 720,
            height: 620,
            minWidth: 480,
            minHeight: 420,
            resizable: true,
            privatePlacement: true,
            onDispose: () => void this._disposeView(view)
        };
    },

    _buildView(initialMode) {
        const root = makeElement(
            'div',
            'ai-dev-root',
            'position:relative;height:100%;box-sizing:border-box;min-height:0;display:flex;flex-direction:column;gap:8px;padding:2px;' +
            'color:#e8eaf2;font:13px/1.5 system-ui;background:#11131c;'
        );
        root.dataset.gridEntityDrop = 'core:file';
        const copyStyles = makeElement('style');
        copyStyles.textContent = `
            .ai-dev-root .ai-dev-copy-icon { opacity:0;pointer-events:none;transition:opacity 120ms;background:transparent;color:#9aa6bc; }
            .ai-dev-root .ai-dev-message:hover .ai-dev-message-copy,
            .ai-dev-root .ai-dev-message:focus-within .ai-dev-message-copy,
            .ai-dev-root .ai-dev-code-copy,
            .ai-dev-root .ai-dev-copy-icon[data-copy-feedback] { opacity:1;pointer-events:auto; }
            .ai-dev-root .ai-dev-copy-icon:hover { background:#262d3e;color:#e8eaf2; }
            .ai-dev-root .ai-dev-copy-icon:focus-visible { outline:2px solid #89d3ef;outline-offset:2px; }
            @media (hover:none), (pointer:coarse) {
                .ai-dev-root .ai-dev-copy-icon { opacity:1;pointer-events:auto; }
            }
            @media (prefers-reduced-motion:reduce) {
                .ai-dev-root .ai-dev-copy-icon { transition:none; }
            }
        `;
        root.append(copyStyles);
        const top = makeElement('div', '', 'display:flex;align-items:center;flex-wrap:wrap;gap:7px;min-height:32px;');
        const status = makeElement(
            'span',
            '',
            'border:1px solid #34394b;border-radius:999px;padding:4px 8px;color:#aeb6cc;white-space:nowrap;'
        );
        const threadTabs = makeElement('div', '', 'display:flex;align-items:center;gap:4px;min-width:0;flex:1;overflow-x:auto;scrollbar-width:thin;padding:4px;');
        threadTabs.setAttribute('role', 'tablist');
        threadTabs.setAttribute('aria-label', 'Conversations');
        const newThread = button('+', 'New conversation');
        newThread.setAttribute('aria-label', 'New conversation');
        newThread.style.cssText += ';flex:0 0 28px;width:28px;height:28px;padding:0;font-size:20px;line-height:1;';
        const login = button('Sign in', 'Authenticate Codex using ChatGPT OAuth');

        const settingsSummary = button('⚙', 'AI Dev settings');
        settingsSummary.setAttribute('aria-label', 'AI Dev settings');
        settingsSummary.setAttribute('aria-pressed', 'false');
        settingsSummary.style.cssText += ';width:30px;height:30px;padding:2px;font-size:20px;line-height:24px;';
        const settingsPanel = makeElement('div', '',
            'display:none;flex:1;min-height:0;overflow:auto;padding:16px;box-sizing:border-box;background:#10141e;border-radius:10px;');
        settingsPanel.setAttribute('role', 'region');
        settingsPanel.setAttribute('aria-label', 'AI Dev settings');
        const agentName = makeElement('input', '', 'width:100%;box-sizing:border-box;background:#202436;color:#eef;border:1px solid #3b4054;border-radius:6px;padding:6px;');
        agentName.placeholder = 'AI Dev';
        agentName.maxLength = 48;
        agentName.value = this.agentName || '';
        agentName.setAttribute('aria-label', 'Bot name');
        const saveAgentName = button('Save name', 'Use this name for the window and avatar; leave blank for AI Dev');
        const mode = makeElement('select', '', 'width:100%;background:#202436;color:#eef;border:1px solid #3b4054;border-radius:6px;padding:6px;');
        mode.append(new Option('Sandbox', 'module'), new Option('Grid repository', 'repo'));
        mode.value = initialMode === 'repo' ? 'repo' : 'module';
        const model = makeElement('select', '', 'width:100%;background:#202436;color:#eef;border:1px solid #3b4054;border-radius:6px;padding:6px;');
        model.append(new Option('Default model', ''));
        const effort = makeElement('select', '', 'width:100%;background:#202436;color:#eef;border:1px solid #3b4054;border-radius:6px;padding:6px;');
        for (const value of ALLOWED_EFFORTS) effort.append(new Option(value, value));
        effort.value = 'high';
        model.setAttribute('aria-label', 'Thread model');
        model.title = 'Model for this conversation';
        model.style.cssText = 'min-width:70px;max-width:200px;flex:1;height:30px;background:#171b27;color:#eef;border:1px solid #34394b;border-radius:6px;padding:4px;font:11px system-ui;';
        effort.setAttribute('aria-label', 'Thread reasoning');
        effort.title = 'Reasoning for this conversation';
        effort.style.cssText = 'width:76px;height:30px;background:#171b27;color:#eef;border:1px solid #34394b;border-radius:6px;padding:4px;font:11px system-ui;';
        const fast = button('Fast', 'Fast mode for this conversation');
        fast.setAttribute('aria-label', 'Fast mode');
        fast.setAttribute('aria-pressed', 'false');
        fast.style.cssText += ';height:30px;padding:4px 7px;font-size:11px;';
        const threadControls = makeElement('div', '', 'display:flex;align-items:center;gap:5px;flex:1;min-width:280px;max-width:400px;margin-left:auto;justify-content:flex-end;');
        const stop = button('Stop', 'Interrupt the active Codex turn');
        const optionRow = (labelText, control) => {
            const label = makeElement('label', '', 'display:flex;flex-direction:column;gap:3px;color:#9fa8bf;font-size:11px;');
            const caption = document.createElement('span');
            caption.textContent = labelText;
            label.append(caption, control);
            return label;
        };
        const limitInput = (key) => {
            const input = makeElement('input', '', 'width:100%;box-sizing:border-box;background:#202436;color:#eef;border:1px solid #3b4054;border-radius:6px;padding:6px;');
            input.type = 'number';
            input.step = '1';
            input.min = String(DEFAULT_LIMIT_RANGES[key].min);
            input.max = String(DEFAULT_LIMIT_RANGES[key].max);
            input.value = String(this.limits[key]);
            return input;
        };
        const approvalTimeout = limitInput('approvalTimeoutSeconds');
        const turnTimeout = limitInput('turnTimeoutMinutes');
        const maxSpaceActions = limitInput('maxSpaceActionsPerTurn');
        const maxAttachments = limitInput('maxAttachmentsPerTurn');
        const maxAttachmentSize = limitInput('maxAttachmentSizeMb');
        const limitsHelp = makeElement('div', '', 'color:#7f899f;font-size:10px;line-height:1.35;');
        limitsHelp.textContent = '0 minutes disables the turn timer. Server hard ceilings still apply.';
        const saveLimits = button('Save limits', 'Apply these limits to this private AI Dev session');
        const chatAccessToggle = makeElement('input');
        chatAccessToggle.type = 'checkbox';
        chatAccessToggle.setAttribute('aria-label','Allow agents to search and archive other chats');
        const chatAccessLabel = makeElement('label','','display:flex;align-items:center;gap:8px;font-size:12px;');
        const chatAccessCaption = makeElement('span');
        chatAccessCaption.textContent = 'Allow agents to search and archive other chats';
        chatAccessLabel.append(chatAccessToggle,chatAccessCaption);
        const delegationToggle = button('Enable MCP connection', 'Let external MCP clients inspect Grid and optionally delegate tasks to DEV');
        const coreImagesToggle = button('Enable core image testing', 'Allow Codex to install and select core images and reload this client');
        const worldActionsToggle = button('Enable direct world actions', 'Allow external MCP clients to edit the current active Grid layer without starting Codex');
        const worldActionsMode = makeElement('select', '', 'width:100%;background:#202436;color:#eef;border:1px solid #3b4054;border-radius:6px;padding:6px;');
        worldActionsMode.setAttribute('aria-label', 'Direct world action grant mode');
        for (const [value, caption] of [['short', 'Short — 40 attempts / 8 hours'], ['long-session', 'Long session — 10,000 attempts / 8 hours']]) {
            const option = makeElement('option'); option.value = value; option.textContent = caption;
            worldActionsMode.append(option);
        }
        worldActionsMode.value = this.directWorldMode || 'short';
        const worldActionsStatus = makeElement('div', '', 'color:#aeb6cc;font-size:11px;overflow-wrap:anywhere;');
        worldActionsStatus.setAttribute('role', 'status');
        const worldActionsHelp = makeElement('div', '', 'color:#9fa8bf;font-size:11px;line-height:1.4;');
        worldActionsHelp.textContent = 'Off by default. Choose Short (40 attempts) or Long session (10,000 attempts), then explicitly enable. Both expire after 8 hours with no automatic renewal. Changing mode revokes access and requires re-enabling. This window/profile/current layer only; reload or context change revokes access. Native permissions apply. Inspect before every action. Interactions can have native side effects and may not be undoable.';
        const coreImagesHelp = makeElement('div', '', 'color:#9fa8bf;font-size:11px;line-height:1.4;');
        coreImagesHelp.textContent = 'Session only; retained across deliberate core reloads in this profile. Allows installing local .gridcore files, selecting the machine-wide core, and reloading this client. Save work first. Unsigned images also require Developer Mode in Core runtime settings.';
        const delegationCopy = button('Copy MCP JSON', 'Copy the selected MCP connection setup format');
        const delegationFormat = makeElement('select');
        delegationFormat.setAttribute('aria-label', 'MCP setup format');
        for (const [label, value] of [['MCP client JSON', 'json'], ['Direct Node command', 'node'], ['Codex registration command', 'codex']]) {
            delegationFormat.append(new Option(label, value));
        }
        const delegationHelp = makeElement('div', '', 'color:#9fa8bf;font-size:11px;line-height:1.4;');
        const delegationSetup = makeElement('textarea', '', 'width:100%;box-sizing:border-box;min-height:64px;background:#0d1018;color:#dce5f5;border:1px solid #34394b;border-radius:5px;font:10px/1.4 monospace;');
        delegationSetup.readOnly = true;
        delegationSetup.setAttribute('aria-label', 'MCP connection setup');
        const presentation = this._buildPresentationControls();
        const avatarStatus = makeElement('div', '', 'font-size:11px;color:#aeb6cc;overflow-wrap:anywhere;');
        avatarStatus.setAttribute('role', 'status');
        const avatarChoose = button('Choose VRM…', 'Choose a local VRM 0.x or 1.0 avatar');
        const avatarReset = button('Use capsule', 'Restore the default DEV capsule');
        const avatarWave = button('Wave', 'Wave, then return to the current animation');
        const avatarAnimation = makeElement('select', '', 'width:100%;background:#171b27;color:#eef;border:1px solid #34394b;border-radius:7px;padding:6px;');
        avatarAnimation.setAttribute('aria-label', 'Avatar animation');
        const avatarPreview = button('Preview', 'Loop the selected animation from its beginning');
        const avatarAutomatic = button('Automatic', 'Return to idle or thinking as Codex works');
        const avatarLibrary = button('Manage animations…', 'Open your shared avatar animation library');
        avatarLibrary.onclick = () => this.grid.modules.get('core.ui')?.api?.openAvatarEmotes?.();
        const avatarPreviewStatus = makeElement('div', '', 'font-size:11px;color:#aeb6cc;');
        avatarPreviewStatus.setAttribute('role', 'status');
        const avatarInput = document.createElement('input');
        avatarInput.type = 'file';
        avatarInput.accept = '.vrm';
        avatarInput.hidden = true;
        avatarInput.setAttribute('aria-label', 'DEV avatar VRM file');
        const avatarHelp = makeElement('div', '', 'font-size:11px;color:#9fa8bf;');
        avatarHelp.textContent = 'Saved for your profile, with a copy in Inventory. Use Summon here to show it in this space. VRM 0.x or 1.0, up to 64 MiB.';
        const namePlacement = makeElement('select', '', mode.style.cssText);
        namePlacement.setAttribute('aria-label', 'Bot name placement');
        namePlacement.append(new Option('Above avatar', 'above'), new Option('Below avatar', 'below'), new Option('Hidden', 'hidden'));
        const nameDistance = makeElement('input', '', agentName.style.cssText);
        Object.assign(nameDistance, { type: 'number', min: '0', max: '2', step: '0.05' });
        nameDistance.setAttribute('aria-label', 'Bot name gap in meters');
        const heading = makeElement('h2', '', 'margin:0;font-size:19px;color:#edf4ff;');
        heading.textContent = 'Settings';
        const settingsHelp = makeElement('p', '', 'margin:5px 0 16px;color:#9fa8bf;font-size:12px;');
        settingsHelp.textContent = 'Personalize your bot and configure how it works. Model, reasoning, and Fast mode stay with each conversation.';
        const sections = makeElement('div', '', 'display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,260px),1fr));gap:14px;align-items:start;');
        const section = (title, help, ...controls) => {
            const card = makeElement('section', '', 'min-width:0;display:flex;flex-direction:column;gap:10px;padding:14px;border:1px solid #30394c;border-radius:10px;background:#171d2a;');
            const titleNode = makeElement('h3', '', 'margin:0;color:#e2edfc;font-size:14px;');
            titleNode.textContent = title;
            const description = makeElement('p', '', 'margin:0 0 3px;color:#98a7be;font-size:11px;line-height:1.5;');
            description.textContent = help;
            card.append(titleNode, description, ...controls);
            sections.append(card);
        };
        const actions = (...controls) => {
            const row = makeElement('div', '', 'display:flex;gap:6px;flex-wrap:wrap;');
            row.append(...controls);
            return row;
        };
        section('Identity & presence', 'Saved for your profile. Each user controls their own bot.',
            optionRow('Bot name', agentName), actions(saveAgentName), presentation.root,
            optionRow('Name placement', namePlacement), optionRow('Gap from avatar (m)', nameDistance));
        section('Appearance & animation', 'Choose a capsule or your own VRM model.',
            avatarStatus, actions(avatarChoose, avatarReset),
            optionRow('Animation', avatarAnimation), actions(avatarPreview, avatarAutomatic, avatarWave, avatarLibrary),
            avatarPreviewStatus, avatarInput, avatarHelp);
        section('Workspace & limits', 'Choose where the agent works and bound each turn.',
            optionRow('Workspace', mode), optionRow('Approval wait (seconds)', approvalTimeout),
            optionRow('Turn time (minutes)', turnTimeout), optionRow('World actions per turn', maxSpaceActions),
            optionRow('Files per turn', maxAttachments), optionRow('File size (MB)', maxAttachmentSize), limitsHelp, actions(saveLimits));
        section('Conversation access', 'Off by default. Lets agents in your personal AI Dev chats read/search this profile’s active and archived chats and archive or restore idle ones. Delegated Codex tasks cannot read personal chats. Does not allow deletion or changing this setting.', chatAccessLabel);
        section('External MCP connection', 'Optional access from local MCP clients to this Grid session. Direct actions require their own grant.',
            delegationToggle, delegationHelp, delegationFormat, delegationSetup, delegationCopy, worldActionsMode, worldActionsToggle, worldActionsStatus, worldActionsHelp, coreImagesToggle, coreImagesHelp);
        settingsPanel.append(heading, settingsHelp, sections);
        threadControls.append(model, effort, fast, settingsSummary);
        top.append(status, login, threadControls);

        const tabSuffix = createComponentId();
        const tabList = makeElement(
            'div',
            '',
            'display:flex;gap:4px;border-bottom:1px solid #292e3d;padding:0 2px;'
        );
        tabList.setAttribute('role', 'tablist');
        tabList.setAttribute('aria-label', 'AI Dev views');
        const chatTab = button('Chat');
        const workspaceTab = button('Workspace');
        const archiveTab = button('Archive');
        archiveTab.style.marginLeft = 'auto';
        archiveTab.setAttribute('role','tab');
        archiveTab.id = `${tabSuffix}-archive-tab`;
        archiveTab.setAttribute('aria-controls',`${tabSuffix}-archive-panel`);
        const subagentsTab = button('Sub-agents');
        subagentsTab.hidden = true;
        subagentsTab.setAttribute('role', 'tab');
        subagentsTab.id = `${tabSuffix}-subagents-tab`;
        subagentsTab.setAttribute('aria-controls', `${tabSuffix}-chat-panel`);
        chatTab.id = `${tabSuffix}-chat-tab`;
        workspaceTab.id = `${tabSuffix}-workspace-tab`;
        chatTab.setAttribute('role', 'tab');
        workspaceTab.setAttribute('role', 'tab');
        chatTab.setAttribute('aria-controls', `${tabSuffix}-chat-panel`);
        workspaceTab.setAttribute('aria-controls', `${tabSuffix}-workspace-panel`);
        for (const tab of [chatTab, workspaceTab, subagentsTab, archiveTab]) {
            tab.style.borderBottomLeftRadius = '0';
            tab.style.borderBottomRightRadius = '0';
        }
        tabList.append(chatTab, workspaceTab, subagentsTab, archiveTab);

        const pairingInfo = makeElement(
            'div',
            '',
            'display:none;align-items:center;gap:7px;flex-wrap:wrap;padding:7px;border:1px solid #705d2d;background:#2a2414;border-radius:6px;color:#f2d48c;'
        );
        const pairingLabel = makeElement('span');
        pairingLabel.textContent = 'Authorize AI Dev for this unlocked Grid profile.';
        const pairingInput = makeElement('input', '', 'min-width:180px;background:#111522;color:#eef;border:1px solid #756334;border-radius:5px;padding:5px;font:12px ui-monospace,monospace;');
        pairingInput.type = 'password';
        pairingInput.autocomplete = 'off';
        pairingInput.spellcheck = false;
        const pair = button('Authorize profile');
        pairingInfo.append(pairingLabel, pairingInput, pair);

        const conversation = makeElement('div', '', 'display:flex;flex-direction:column;min-width:0;min-height:0;flex:1;border:1px solid #292e3d;border-radius:10px;overflow:hidden;background:#0d0f16;');
        const threadBar = makeElement('div', '', 'display:flex;align-items:center;gap:6px;flex-shrink:0;min-width:0;padding:3px 8px;border-bottom:1px solid #292e3d;background:#131620;');
        threadBar.append(threadTabs, newThread);
        const subagentBar = makeElement('div', '', 'display:none;flex-direction:column;gap:6px;padding:8px;border-bottom:1px solid #292e3d;');
        const subagentTabs = makeElement('div', '', 'display:flex;gap:5px;overflow-x:auto;min-width:0;scrollbar-width:thin;');
        subagentTabs.setAttribute('role', 'tablist');
        subagentTabs.setAttribute('aria-label', 'Sub-agents');
        const subagentDetails = makeElement('div', '', 'font-size:11px;color:#aeb6cc;white-space:pre-wrap;overflow-wrap:anywhere;max-height:82px;overflow:auto;');
        const subagentStop = button('Stop agent', 'Interrupt this agent and its children');
        subagentStop.style.alignSelf = 'flex-start';
        subagentBar.append(subagentTabs, subagentDetails, subagentStop);
        const transcript = makeElement('div', '', 'min-height:0;flex:1;overflow:auto;padding:18px 20px;background:#0d0f16;');
        transcript.id = `${tabSuffix}-transcript`;
        transcript.setAttribute('aria-label', 'Conversation history');
        transcript.setAttribute('role', 'region');
        transcript.style.overflowAnchor = 'none';
        const jumpBottom = button('↓ Jump to bottom', 'Jump to latest messages');
        jumpBottom.style.cssText += ';position:absolute;bottom:10px;left:50%;transform:translateX(-50%);z-index:2;box-shadow:0 3px 12px #0008;white-space:nowrap;';
        jumpBottom.hidden = true;
        const transcriptArea = makeElement('div', '', 'position:relative;display:flex;flex-direction:column;min-height:0;flex:1;');
        transcriptArea.append(transcript, jumpBottom);
        const busyIndicator = makeElement('div', '', 'display:none;align-items:center;gap:7px;padding:5px 20px 9px;color:#8f9bb2;font-size:12px;');
        busyIndicator.textContent = '● Codex is working…';
        const composer = makeElement('div', '', 'flex-shrink:0;margin:8px;border:1px solid #3a4154;border-radius:12px;background:#171b27;');
        const pendingMessages = makeElement('div', '', 'display:none;padding:7px 9px;border-bottom:1px solid #3a4154;max-height:120px;overflow:auto;');
        pendingMessages.setAttribute('aria-label', 'Pending messages');
        const attachmentTray = makeElement('div', '', 'display:none;gap:6px;flex-wrap:wrap;padding:8px 9px 0;');
        const dropHint = makeElement('div', '', 'display:none;margin:8px 9px 0;padding:8px;border:1px dashed #4c7899;border-radius:7px;color:#9edcff;text-align:center;');
        dropHint.textContent = 'Drop files from the space, Inventory, or your computer';
        const promptRow = makeElement('div', '', 'display:flex;align-items:flex-end;gap:5px;padding:5px;');
        const prompt = makeElement('textarea', '', 'box-sizing:border-box;flex:1;min-width:0;height:32px;min-height:32px;max-height:132px;resize:none;overflow-y:auto;background:transparent;color:#f3f4f8;border:0;border-radius:7px;padding:6px;font:13px/20px system-ui;');
        prompt.rows = 1;
        prompt.placeholder = 'Message Codex…';
        prompt.setAttribute('aria-label', 'Message Codex');
        const attach = button(
            '+',
            'Attach files from your computer, or drop them from the space or Inventory'
        );
        const fileInput = makeElement('input');
        fileInput.type = 'file';
        fileInput.multiple = true;
        fileInput.style.display = 'none';
        const send = button('↑', 'Send message (Enter)');
        const deliveryMode = makeElement('select', '', 'max-width:112px;background:#202436;color:#e5eaf3;border:1px solid #3a4154;border-radius:6px;padding:5px;font-size:11px;');
        deliveryMode.setAttribute('aria-label', 'Send while working');
        for (const [value, label] of [['steer', 'Steer now'], ['queue', 'Queue next']]) {
            const option = makeElement('option'); option.value = value; option.textContent = label; deliveryMode.append(option);
        }
        attach.setAttribute('aria-label', 'Attach files');
        send.setAttribute('aria-label', 'Send message');
        stop.setAttribute('aria-label', 'Stop response');
        stop.textContent = '■';
        for (const control of [attach, send, stop]) {
            control.style.cssText += ';box-sizing:border-box;flex:0 0 32px;width:32px;height:32px;padding:0;border-radius:8px;font-size:20px;line-height:1;';
        }
        attach.style.background = 'transparent';
        attach.style.borderColor = 'transparent';
        send.style.background = '#95d9d1';
        send.style.color = '#102622';
        send.style.borderColor = 'transparent';
        stop.style.borderColor = '#6a3c45';
        stop.style.color = '#ffb7bf';
        promptRow.append(attach, prompt, deliveryMode, send, stop, fileInput);
        composer.append(pendingMessages, attachmentTray, dropHint, promptRow);
        conversation.append(threadBar, subagentBar, transcriptArea, busyIndicator, composer);
        conversation.id = `${tabSuffix}-chat-panel`;
        conversation.setAttribute('role', 'tabpanel');
        conversation.setAttribute('aria-labelledby', chatTab.id);

        const workspace = makeElement(
            'div',
            '',
            'display:none;min-width:0;min-height:0;flex:1;border:1px solid #292e3d;' +
            'border-radius:10px;overflow:hidden;background:#0d0f16;'
        );
        workspace.id = `${tabSuffix}-workspace-panel`;
        workspace.setAttribute('role', 'tabpanel');
        workspace.setAttribute('aria-labelledby', workspaceTab.id);
        const workspaceSidebar = makeElement(
            'section',
            '',
            'display:flex;flex-direction:column;min-width:290px;min-height:0;width:44%;max-width:430px;' +
            'border-right:1px solid #292e3d;background:#131722;'
        );
        const workspaceToolbar = makeElement(
            'div',
            '',
            'display:flex;align-items:center;gap:6px;padding:9px;border-bottom:1px solid #292e3d;'
        );
        const workspaceHeading = makeElement('strong', '', 'min-width:0;flex:1;color:#dce5f5;');
        workspaceHeading.textContent = 'Workspace files';
        const refreshWorkspace = button('↻', 'Reload the private workspace file list');
        refreshWorkspace.setAttribute('aria-label', 'Refresh workspace files');
        const resetWorkspace = button(
            'Reset',
            'Delete every workspace file and restore the default sandbox'
        );
        resetWorkspace.setAttribute('aria-label', 'Reset workspace to default');
        resetWorkspace.style.padding = '4px 8px';
        resetWorkspace.style.font = '11px system-ui';
        workspaceToolbar.append(workspaceHeading, resetWorkspace, refreshWorkspace);
        const workspaceControls = makeElement(
            'div',
            '',
            'display:grid;grid-template-columns:minmax(100px,1fr) 94px 30px;gap:5px;' +
            'padding:7px 8px;border-bottom:1px solid #292e3d;background:#11151f;'
        );
        const workspaceSearch = makeElement(
            'input',
            '',
            'min-width:0;width:100%;box-sizing:border-box;background:#0d1018;color:#edf2fa;' +
            'border:1px solid #343b4d;border-radius:5px;padding:5px 7px;font:11px system-ui;'
        );
        workspaceSearch.type = 'search';
        workspaceSearch.placeholder = 'Search files…';
        workspaceSearch.setAttribute('aria-label', 'Search workspace files');
        workspaceSearch.spellcheck = false;
        const workspaceSort = makeElement(
            'select',
            '',
            'min-width:0;background:#171b27;color:#dce5f5;border:1px solid #343b4d;' +
            'border-radius:5px;padding:5px 4px;font:10px system-ui;'
        );
        workspaceSort.title = 'Sort workspace files';
        for (const [value, label] of [
            ['name', 'Name'],
            ['modified', 'Modified'],
            ['size', 'Size'],
            ['type', 'Type']
        ]) {
            workspaceSort.append(new Option(label, value));
        }
        const workspaceSortDirection = button('↑', 'Sort ascending');
        workspaceSortDirection.setAttribute('aria-label', 'Sort ascending');
        workspaceSortDirection.style.padding = '4px 7px';
        workspaceControls.append(workspaceSearch, workspaceSort, workspaceSortDirection);
        const workspaceStatus = makeElement(
            'div',
            '',
            'padding:7px 9px;color:#7f899f;font-size:10px;border-bottom:1px solid #232838;'
        );
        const workspaceColumns = makeElement(
            'div',
            '',
            'display:grid;grid-template-columns:minmax(0,1fr) 74px 50px 24px;gap:6px;' +
            'align-items:center;padding:5px 8px;border-bottom:1px solid #292e3d;' +
            'color:#78849a;background:#10141d;font:9px system-ui;text-transform:uppercase;' +
            'letter-spacing:.04em;user-select:none;'
        );
        for (const label of ['Name', 'Modified', 'Size', '']) {
            const column = makeElement('span');
            column.textContent = label;
            workspaceColumns.append(column);
        }
        const workspaceList = makeElement(
            'div',
            '',
            'min-height:0;flex:1;overflow:auto;'
        );
        workspaceList.setAttribute('role', 'listbox');
        workspaceList.setAttribute('aria-label', 'Private workspace files');
        workspaceSidebar.append(
            workspaceToolbar,
            workspaceControls,
            workspaceStatus,
            workspaceColumns,
            workspaceList
        );

        const workspacePreviewPane = makeElement(
            'section',
            '',
            'display:flex;flex-direction:column;min-width:0;min-height:0;flex:1;'
        );
        const workspacePreviewHeader = makeElement(
            'div',
            '',
            'display:flex;align-items:flex-start;gap:8px;padding:10px 12px;' +
            'border-bottom:1px solid #292e3d;background:#11151f;'
        );
        const workspacePreviewIdentity = makeElement('div', '', 'min-width:0;flex:1;');
        const workspacePreviewName = makeElement(
            'strong',
            '',
            'display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#e7edf8;'
        );
        workspacePreviewName.textContent = 'Select a file';
        const workspacePreviewMeta = makeElement(
            'div',
            '',
            'color:#8792a8;font-size:10px;word-break:break-word;'
        );
        workspacePreviewMeta.textContent = 'Files are read only when selected.';
        workspacePreviewIdentity.append(workspacePreviewName, workspacePreviewMeta);
        workspacePreviewHeader.append(workspacePreviewIdentity);
        const workspacePreview = makeElement(
            'pre',
            '',
            'margin:0;min-height:0;flex:1;overflow:auto;padding:12px;white-space:pre-wrap;' +
            'word-break:break-word;background:#0b0e14;color:#cad4e5;font:11px/1.5 ui-monospace,monospace;'
        );
        workspacePreview.textContent = 'Select a workspace file to preview it.';
        const reviewMeta = makeElement(
            'div',
            '',
            'min-height:20px;padding:7px 10px;border-top:1px solid #292e3d;' +
            'background:#121620;color:#9fa8bf;font-size:10px;word-break:break-word;'
        );
        reviewMeta.textContent = 'No module source is under review.';
        const workspaceActions = makeElement(
            'div',
            '',
            'display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:9px 10px;' +
            'border-top:1px solid #292e3d;background:#151924;'
        );
        const reviewFile = button('Review', 'Freeze the selected JavaScript source for explicit review');
        const syntaxTest = button('Syntax test', 'Parse the exact reviewed source without loading it');
        const loadSession = button('Load for session', 'Run the reviewed source until Grid closes');
        const installReview = button('Load & install', 'Run and persist the exact hash-pinned source');
        const downloadWorkspace = button('Download', 'Download the selected bounded workspace file');
        const placeWorkspace = button('Place in space', 'Create an undoable Grid file entity');
        const deleteWorkspace = button(
            'Delete',
            'Permanently delete the selected file from the private workspace'
        );
        deleteWorkspace.style.borderColor = '#5d3038';
        deleteWorkspace.style.color = '#f0b8b8';
        workspaceActions.append(
            reviewFile, syntaxTest, loadSession, installReview,
            downloadWorkspace, placeWorkspace, deleteWorkspace
        );
        const workspaceWarning = makeElement(
            'small',
            '',
            'display:block;padding:0 10px 9px;background:#151924;color:#e9b86b;'
        );
        workspaceWarning.textContent =
            'Reviewing and syntax testing do not execute code. Loading runs the exact reviewed hash.';
        workspacePreviewPane.append(
            workspacePreviewHeader, workspacePreview, reviewMeta,
            workspaceActions, workspaceWarning
        );
        workspace.append(workspaceSidebar, workspacePreviewPane);

        const approvalPopup = makeElement(
            'div',
            '',
            'display:none;position:absolute;inset:0;z-index:40;align-items:center;justify-content:center;padding:22px;' +
            'background:rgba(4,7,12,.78);backdrop-filter:blur(2px);'
        );

        const archivePanel = makeElement('div','','display:none;flex:1;min-height:0;flex-direction:column;gap:10px;padding:14px;background:#10141e;border:1px solid #292e3d;border-radius:10px;');
        archivePanel.id = `${tabSuffix}-archive-panel`;
        archivePanel.setAttribute('role','tabpanel');
        archivePanel.setAttribute('aria-labelledby',archiveTab.id);
        const archiveSearch = makeElement('input','','background:#202436;color:#eef;border:1px solid #3b4054;border-radius:6px;padding:8px;');
        archiveSearch.type = 'search'; archiveSearch.placeholder = 'Search archived chats…';
        archiveSearch.setAttribute('aria-label','Search archived chats');
        const archiveList = makeElement('div','','overflow:auto;flex:1;min-height:0;display:flex;flex-direction:column;gap:8px;');
        archivePanel.append(archiveSearch,archiveList);
        const archiveReader = makeElement('div','','display:none;flex-direction:column;gap:8px;min-width:0;');
        const archiveTitle = makeElement('div','','font-size:13px;color:#edf4ff;overflow-wrap:anywhere;');
        const archiveActions = makeElement('div','','display:flex;gap:6px;align-items:center;flex-wrap:wrap;');
        const archiveBack = button('← Archive','Back to archived chats');
        const archiveCopy = button('Copy conversation');
        const archiveOptions = button('Copy / export…','Conversation copy and download options');
        const archiveRestore = button('Restore','Unarchive and open this conversation');
        const archiveDelete = button('Delete…','Permanently delete this archived conversation');
        const archiveAgents = makeElement('select','','max-width:100%;background:#202436;color:#eef;border:1px solid #3b4054;border-radius:6px;padding:6px;');
        archiveAgents.setAttribute('aria-label','Archived conversation or agent');
        archiveActions.append(archiveBack,archiveCopy,archiveOptions,archiveRestore,archiveDelete);
        archiveReader.append(archiveTitle,archiveActions,archiveAgents);
        archivePanel.append(archiveReader);
        const upgradeTools = button('Upgrade tools','Continue this chat with current tools and keep its original in Archive');
        upgradeTools.style.display = 'none';
        threadBar.append(upgradeTools);
        const loginInfo = makeElement('div', '', 'display:none;white-space:pre-wrap;overflow-wrap:anywhere;padding:7px;border:1px solid #384568;border-radius:6px;background:#172036;');
        root.append(top, tabList, pairingInfo, loginInfo, archivePanel, conversation, workspace, settingsPanel, approvalPopup);

        const view = {
            root, status, archiveTab, archivePanel, archiveSearch, archiveList, archiveReader, archiveTitle, archiveBack, archiveCopy, archiveOptions, archiveRestore, archiveDelete, archiveAgents, upgradeTools, chatAccessToggle, presentation, agentName, saveAgentName, settingsSummary, settingsPanel, namePlacement, nameDistance, mode, model, effort, fast, newThread, threadBar, threadTabs, threadTabNodes: new Map(), login, stop,
            transcript, jumpBottom, transcriptStates: new Map(), transcriptRows: new Map(),
            busyIndicator, prompt, send, deliveryMode, pendingMessages, loginInfo, attach, fileInput, attachmentTray,
            dropHint, approvalPopup, attachments: [], uploadingFiles: 0, dismissedApprovals: new Set(),
            disposed: false, disposePromise: null, fileTasks: new Set(),
            approvalTimeout, turnTimeout, maxSpaceActions, maxAttachments, maxAttachmentSize,
            saveLimits, limitsRevision: -1,
            avatarStatus, avatarChoose, avatarReset, avatarWave, avatarAnimation, avatarPreview, avatarAutomatic, avatarPreviewStatus, avatarInput,
            delegationToggle, delegationHelp, delegationFormat, delegationSetup, delegationCopy, worldActionsMode, worldActionsToggle, worldActionsStatus, worldActionsHelp, coreImagesToggle, coreImagesHelp,
            pairingInfo, pairingLabel, pairingInput, pair,
            chatTab, workspaceTab, subagentsTab, subagentBar, subagentTabs, subagentDetails, subagentStop,
            selectedSubagents: new Map(), subagentNodes: new Map(), composer, conversation, workspace, activeTab: 'chat',
            workspaceList, workspaceStatus, refreshWorkspace, resetWorkspace,
            workspaceSearch, workspaceSort, workspaceSortDirection,
            workspaceQuery: '', workspaceSortBy: 'name', workspaceSortDir: 'asc',
            workspacePreviewName, workspacePreviewMeta, workspacePreview, reviewMeta,
            reviewFile, syntaxTest, loadSession, installReview,
            downloadWorkspace, placeWorkspace, deleteWorkspace
        };
        this.views.add(view);

        this.ctx.addDOMListener(subagentTabs, 'wheel', (event) => scrollConversationTabs(subagentTabs, event), { passive: false });
        this.ctx.addDOMListener(threadTabs, 'wheel', (event) => scrollConversationTabs(threadTabs, event), { passive: false });

        settingsSummary.onclick = () => this._setViewTab(view, view.activeTab === 'settings' ? 'chat' : 'settings');
        const saveNameLabel = () => this._setNameLabel({ placement: namePlacement.value, distance: nameDistance.value === '' ? undefined : Number(nameDistance.value) });
        namePlacement.onchange = saveNameLabel;
        nameDistance.onchange = saveNameLabel;
        saveAgentName.onclick = () => {
            this.agentName = normalizeAgentName(agentName.value);
            this.grid.storage?.set?.('agentName', this.agentName);
            for (const other of this.views) {
                if (other.agentName) other.agentName.value = this.agentName;
                other.transcriptRows?.clear();
            }
            this._setEmbodimentBusy(this.busy);
        };
        agentName.onkeydown = event => { if (event.key === 'Enter') { event.preventDefault(); saveAgentName.click(); } };
        avatarChoose.onclick = () => avatarInput.click();
        avatarInput.onchange = () => {
            const file = avatarInput.files?.[0];
            avatarInput.value = '';
            if (file) void this._importAvatarFile(file);
        };
        avatarReset.onclick = () => void this._selectAvatar(null).catch((error) => this._notify(error.message));
        avatarWave.onclick = () => void this._waveAvatar().catch((error) => this._notify(error.message));

        avatarAnimation.onfocus = () => this._renderAvatarAnimations(view);
        avatarPreview.onclick = () => void this._previewAvatar(avatarAnimation.value).catch((error) => this._notify(error.message));
        avatarAutomatic.onclick = () => void this._previewAvatar(null).catch((error) => this._notify(error.message));

        this._setupTranscript(view);
        chatAccessToggle.onchange = async () => {
            const enabled = chatAccessToggle.checked, ctx=this.ctx;
            chatAccessToggle.disabled = true;
            try { const result = await this._request('conversations/access',{enabled}); if(this.ctx===ctx&&!view.disposed)this.chatAccess = result.enabled; }
            catch (error) { this._notify(error.message); }
            finally { if (!view.disposed) this._renderAll(); }
        };
        archiveSearch.oninput = () => this._renderArchive(view);
        archiveTab.onclick = () => { this._setViewTab(view,'archive'); this._renderArchive(view); this._renderTranscript(view); };
        archiveBack.onclick = () => {
            if(view.messageEdit)return;
            view.archiveReadingThreadId = null;
            view.archiveSelectedThreadId = null;
            this._setViewTab(view,'archive');
            this._renderArchive(view);
        };
        archiveCopy.onclick = () => void this._exportConversation(this._displayThreadId(view),'markdown',true);
        archiveOptions.onclick = () => {
            if(view.messageEdit)return;
            const rect = archiveOptions.getBoundingClientRect();
            this._showThreadMenu(view,this._displayThreadId(view),rect.left,rect.bottom);
        };
        archiveRestore.onclick = () => {if(!view.messageEdit)void this._archiveThread(view.archiveReadingThreadId,false);};
        archiveDelete.onclick = () => {
            if(!view.messageEdit&&this.threads.get(view.archiveReadingThreadId)?.archived)void this._closeCurrentThread(view.archiveReadingThreadId);
        };
        archiveAgents.onchange = () => {
            view.archiveSelectedThreadId = archiveAgents.value;
            this._renderArchive(view);
            this._renderTranscript(view);
        };
        upgradeTools.onclick = () => void this._upgradeThread(this.currentThreadId);
        prompt.onpaste = event => this._handleLargePaste(view,event);
        send.onclick = () => void this._sendPrompt(view);
        attach.onclick = () => fileInput.click();
        fileInput.onchange = () => {
            void this._queueFiles(view, fileInput.files);
            fileInput.value = '';
        };
        prompt.onkeydown = (event) => {
            if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
                event.preventDefault();
                void this._sendPrompt(view);
            }
        };
        prompt.oninput = () => {
            prompt.style.height = 'auto';
            prompt.style.height = `${Math.max(32, Math.min(prompt.scrollHeight, 132))}px`;
            setButtonEnabled(
                send,
                this.status.connected === true && this.status.authenticated === true &&
                    (!this.busy || this.supportsFollowups) && !view.sendingPrompt && !view.convertingPaste && !view.uploadingFiles && !this.threadSettingsPending?.has(this.currentThreadId) &&
                    (!!prompt.value.trim() || view.attachments.length > 0)
            );
        };
        newThread.onclick = () => void this._createThread(view);
        stop.onclick = () => void this._stopTurn();
        login.onclick = () => void this._startLogin();
        mode.onchange = () => this._renderView(view);
        model.onchange = () => {
            this._syncEffortOptions(view);
            void this._saveThreadSettings(view, { model: model.value || null, effort: effort.value });
        };
        effort.onchange = () => void this._saveThreadSettings(view, { effort: effort.value });
        fast.onclick = () => {
            const settings = this._threadSettings();
            void this._saveThreadSettings(view, { serviceTier: settings.serviceTier === 'priority' ? 'default' : 'priority' });
        };
        saveLimits.onclick = () => void this._saveLimits(view);
        delegationToggle.onclick = () => void this._setDelegationEnabled(!this.delegation.enabled);
        worldActionsMode.onchange = () => {
            this._setDirectWorldMode(worldActionsMode.value);
            this._renderAll();
        };
        worldActionsToggle.onclick = () => {
            if (this.delegation.worldActionsEnabled || this.directWorldEnableIntent) this._revokeDirectWorldActions();
            else void this._enableDirectWorldActions();
        };
        coreImagesToggle.onclick = async () => {
            const ctx = this.ctx;
            const current = () => this.ctx === ctx && !this.disposed && !ctx?.signal?.aborted;
            try {
                const enabled = !this.delegation.coreImagesEnabled;
                // Revoke locally before waiting for the server acknowledgement.
                if (!enabled) this._setDelegationState({ ...this.delegation, coreImagesEnabled: false });
                await this._request('delegation/core-images', { enabled });
            } catch (error) { if (current()) this._notify(error.message); }
            if (current()) this._renderAll();
        };
        delegationFormat.onchange = () => this._renderView(view);
        delegationCopy.onclick = async () => {
            try {
                await navigator.clipboard.writeText(delegationSetup.value);
                this._notify('MCP setup copied');
            } catch {
                delegationSetup.select();
                this._notify('Select and copy the MCP setup');
            }
        };
        chatTab.onclick = () => { this._setViewTab(view, 'chat'); this._renderTranscript(view); };
        workspaceTab.onclick = () => this._setViewTab(view, 'workspace');
        subagentsTab.onclick = () => { this._setViewTab(view, 'subagents'); this._renderTranscript(view); };
        subagentStop.onclick = async () => {
            try { await this._request('turn/interrupt', { threadId: this._displayThreadId(view) }); }
            catch (error) { this._notify(error.message); }
        };
        refreshWorkspace.onclick = () => void this._refreshWorkspaceFiles();
        resetWorkspace.onclick = () => void this._resetWorkspace();
        workspaceSearch.oninput = () => {
            view.workspaceQuery = workspaceSearch.value;
            this._renderWorkspace(view, this.status.connected === true);
        };
        workspaceSearch.onkeydown = (event) => {
            event.stopPropagation();
            if (event.key !== 'Escape' || !workspaceSearch.value) return;
            workspaceSearch.value = '';
            view.workspaceQuery = '';
            this._renderWorkspace(view, this.status.connected === true);
        };
        workspaceSort.onchange = () => {
            view.workspaceSortBy = workspaceSort.value;
            this._renderWorkspace(view, this.status.connected === true);
        };
        workspaceSortDirection.onclick = () => {
            view.workspaceSortDir = view.workspaceSortDir === 'asc' ? 'desc' : 'asc';
            this._renderWorkspace(view, this.status.connected === true);
        };
        reviewFile.onclick = () => void this._reviewSelectedWorkspaceFile();
        syntaxTest.onclick = () => void this._syntaxTestReview();
        loadSession.onclick = () => void this._applyReview(false);
        installReview.onclick = () => void this._applyReview(true);
        downloadWorkspace.onclick = () => void this._downloadWorkspaceFile(
            this.workspaceSelectedPath
        );
        placeWorkspace.onclick = () => void this._placeWorkspaceFile(
            this.workspaceSelectedPath
        );
        deleteWorkspace.onclick = () => void this._deleteWorkspaceFile(
            this.workspaceSelectedPath
        );
        const isAttachmentDrag = (event) => {
            const types = dataTransferTypes(event.dataTransfer);
            return types.includes('Files')
                || types.includes(AI_DEV_INVENTORY_FILE_MIME)
                || types.includes(AI_DEV_LOCAL_FILE_MIME);
        };
        root.ondragenter = (event) => {
            if (!isAttachmentDrag(event)) return;
            event.preventDefault();
            event.stopPropagation();
            dropHint.style.display = 'block';
        };
        root.ondragover = (event) => {
            if (!isAttachmentDrag(event)) return;
            event.preventDefault();
            event.stopPropagation();
            event.dataTransfer.dropEffect = 'copy';
        };
        root.ondragleave = (event) => {
            if (event.relatedTarget && root.contains(event.relatedTarget)) return;
            dropHint.style.display = 'none';
        };
        root.ondrop = (event) => {
            if (!isAttachmentDrag(event)) return;
            let snapshot;
            try {
                snapshot = snapshotAiDevAttachmentDrop(event.dataTransfer);
            } catch (error) {
                this._notify(error.message);
                return;
            }
            event.preventDefault();
            event.stopPropagation();
            dropHint.style.display = 'none';
            if (snapshot?.kind === 'native') {
                void this._queueFiles(view, snapshot.files);
            } else if (snapshot) {
                void this._queueGridFiles(view, snapshot);
            }
        };
        root.addEventListener('grid:entity-drop', (event) => {
            const entityIds = Array.from(event.detail?.entityIds || []);
            if (!entityIds.length) return;
            event.preventDefault();
            event.detail.preserveEntities?.(entityIds);
            event.detail.respondWith?.(
                this._queueGridFiles(view, { kind: 'world', entityIds })
            );
        });
        pair.onclick = () => {
            if (this.pairingMode === 'code') {
                this.pairingCode = pairingInput.value.trim();
            }
            void this._sendBootstrapProof().catch((error) => this._notify(error.message));
        };

        this._renderView(view);
        void this._connect().then(() => {
            void this._loadModels();
            void this._refreshWorkspaceFiles();
        }).catch(() => {});
        return view;
    },

    async _connect() {
        if (this.disposed) throw new Error('AI Dev is unloaded');
        if (this.socketReady && this.socket?.readyState === WebSocket.OPEN) return true;
        if (this.connectPromise) return await this.connectPromise;

        this.connectPromise = new Promise((resolve, reject) => {
            this.connectResolve = resolve;
            this.connectReject = reject;
        });
        const socket = new WebSocket(resolveAgentWebSocketURL());
        this.socket = socket;
        socket.onopen = () => {
            const credentials = this._dataGet(SESSION_DATA_KEY, null) || {};
            this.connectCredentialsSent = !!(credentials.sessionId && credentials.sessionSecret);
            if (this.connectCredentialsSent) {
                socket.send(JSON.stringify({ type: 'session/connect', payload: credentials }));
            }
        };
        socket.onmessage = (event) => void this._onSocketMessage(event.data);
        socket.onerror = () => {
            this.status = {
                ...this.status,
                connected: false,
                message: 'The local AI Dev host is unavailable.'
            };
            this._renderAll();
        };
        socket.onclose = (event) => {
            const wasReady = this.socketReady;
            this._setDelegationState({ enabled: false });
            this.socketReady = false;
            this.socket = null;
            this.bootstrapChallenge = null;
            this.bootstrapProofPending = false;
            this.pairingRequired = false;
            this.pairingMode = null;
            this.pairingConfirmationToken = '';
            this.pairingCode = '';
            this.connectCredentialsSent = false;
            this.sessionOwnerKey = null;
            const rejection = new Error(event.reason || 'AI Dev connection closed');
            this.connectReject?.(rejection);
            this.connectPromise = null;
            this.connectResolve = this.connectReject = null;
            for (const pending of this.pending.values()) {
                clearTimeout(pending.timer);
                pending.reject(rejection);
            }
            this.pending.clear();
            if (event.code === 1008) {
                this._dataRemove(SESSION_DATA_KEY);
            }
            this.status = { ...this.status, connected: false, message: rejection.message };
            this._renderAll();
            if (!this.disposed) {
                const delay = Math.min(10_000, 500 * (2 ** this.reconnectAttempt++));
                this.ctx.setTimeout(() => void this._connect().catch(() => {}), delay);
            }
            if (!wasReady) this.connectReject?.(rejection);
        };
        return await this.connectPromise;
    },

    _closeSocket() {
        this._setDelegationState({ enabled: false });
        this.disposed = true;
        const socket = this.socket;
        this.socket = null;
        this.socketReady = false;
        this.bootstrapChallenge = null;
        this.bootstrapProofPending = false;
        this.pairingRequired = false;
        this.pairingMode = null;
        this.pairingConfirmationToken = '';
        this.pairingCode = '';
        this.sessionOwnerKey = null;
        this.providerActions?.abort();
        this.spaceToolInFlight?.clear?.();
        if (socket) {
            socket.onclose = null;
            socket.onerror = null;
            socket.onmessage = null;
            try { socket.close(); } catch { /* already closed */ }
        }
        for (const pending of this.pending.values()) {
            clearTimeout(pending.timer);
            pending.reject(new Error('AI Dev unloaded'));
        }
        this.pending.clear();
    },

    async _sendBootstrapProof() {
        const challenge = this.bootstrapChallenge;
        if (!challenge || this.socket?.readyState !== WebSocket.OPEN) {
            throw new Error('The AI Dev pairing challenge is unavailable; reconnect and try again');
        }
        if (this.bootstrapProofPending) {
            throw new Error('AI Dev is already verifying this Grid profile');
        }
        const pairing = {};
        if (this.pairingMode === 'confirm') {
            if (!this.pairingConfirmationToken) {
                throw new Error('The AI Dev authorization request expired; reconnect and try again');
            }
            pairing.confirmationToken = this.pairingConfirmationToken;
        } else if (this.pairingMode === 'code') {
            if (!this.pairingCode) throw new Error('Enter the configured AI Dev pairing code');
            pairing.pairingCode = this.pairingCode;
        }
        this.bootstrapProofPending = true;
        try {
            const profileId = this.grid.profileManager?.getSession?.()?.profileId || null;
            const data = { ...challenge, profileId };
            const cryptoApi = this.grid.modules.get('core.crypto')?.api;
            const proof = await cryptoApi?.sign?.(data);
            if (!proof?.signature || !proof?.signer) {
                throw new Error('The active Grid profile could not sign the AI Dev pairing challenge');
            }
            this.bootstrapChallenge = null;
            this.pairingRequired = false;
            this.pairingMode = null;
            this.pairingConfirmationToken = '';
            this.pairingCode = '';
            this.socket.send(JSON.stringify({
                type: 'session/connect',
                payload: { profileId, proof, ...pairing }
            }));
            this._renderAll();
        } finally {
            this.bootstrapProofPending = false;
        }
    },

    async _onSocketMessage(raw) {
        let message;
        try { message = JSON.parse(raw); } catch { return; }
        if (message.type === 'session/challenge') {
            this.bootstrapChallenge = message.payload || null;
            if (!this.connectCredentialsSent && !this.pairingRequired) {
                await this._sendBootstrapProof().catch((error) => {
                    this.status = { ...this.status, connected: false, message: error.message };
                    this._renderAll();
                });
            }
            // Pairing-required is delivered immediately before its fresh
            // socket-bound challenge. The first render therefore sees no
            // challenge and disables Authorize; render again when the
            // challenge arrives so the explicit confirmation is clickable.
            this._renderAll();
            return;
        }
        if (message.type === 'session/pairing-required') {
            const mode = message.payload?.mode;
            const confirmationToken = typeof message.payload?.confirmationToken === 'string' &&
                /^[A-Za-z0-9_-]{24,128}$/.test(message.payload.confirmationToken)
                ? message.payload.confirmationToken
                : '';
            if (mode !== 'code' && (mode !== 'confirm' || !confirmationToken)) {
                this.pairingRequired = false;
                this.pairingMode = null;
                this.pairingConfirmationToken = '';
                this.pairingCode = '';
                this.status = {
                    ...this.status,
                    connected: false,
                    message: 'The local AI Dev host sent an invalid authorization request'
                };
                this._renderAll();
                return;
            }
            this.pairingRequired = true;
            this.pairingMode = mode;
            this.pairingConfirmationToken = mode === 'confirm' ? confirmationToken : '';
            this.pairingCode = '';
            this.status = {
                ...this.status,
                connected: false,
                message: message.payload?.message || 'Pair this Grid profile with the local server'
            };
            this._renderAll();
            return;
        }
        if (message.type === 'session/ready') {
            this.socketReady = true;
            this.reconnectAttempt = 0;
            this.sessionOwnerKey = typeof message.payload?.ownerPublicKey === 'string'
                ? message.payload.ownerPublicKey
                : null;
            this.pairingRequired = false;
            this.pairingMode = null;
            this.pairingConfirmationToken = '';
            this.pairingCode = '';
            this.bootstrapChallenge = null;
            this.repoAvailable = message.payload?.repoAvailable === true;
            this.supportsFollowups = message.payload?.followupMessages === true;
            this.supportsConversations = message.payload?.conversations === true;
            this.supportsMessageEditing = message.payload?.messageEditing === true;
            this.supportsMessageVersions = message.payload?.messageVersions === true;
            this.chatAccess = message.payload?.chatAccess === true;
            this._setDelegationState(message.payload?.delegation || { enabled: false });
            this.limitRanges = message.payload?.limitRanges || DEFAULT_LIMIT_RANGES;
            this.limits = normalizeLimits(message.payload?.limits, this.limits);
            this.limitsRevision += 1;
            if (message.payload?.sessionSecret) {
                this._dataSet(SESSION_DATA_KEY, {
                    sessionId: message.payload.sessionId,
                    sessionSecret: message.payload.sessionSecret
                });
            }
            this.threads.clear();
            for (const summary of message.payload?.threads || []) {
                this.threads.set(summary.threadId, summary);
                if (!this.currentThreadId && !summary.parentThreadId && !summary.archived) this.currentThreadId = summary.threadId;
            }
            this.status = { ...this.status, connected: true, message: 'Connected' };
            // Do not await inside session/ready: the response is delivered by
            // this same socket's request/result handler.
            void this._resumeDelegationReload();
            this.connectResolve?.(true);
            this.connectPromise = null;
            this.connectResolve = this.connectReject = null;
            this._syncThreadBusy();
            this._renderAll();
            const savedLimits = this._dataGet(LIMITS_DATA_KEY, null);
            if (savedLimits) void this._updateLimits(savedLimits, { quiet: true });
            return;
        }
        if (message.type === 'request/result') {
            const pending = this.pending.get(message.requestId);
            if (!pending) return;
            this.pending.delete(message.requestId);
            clearTimeout(pending.timer);
            if (message.ok) pending.resolve(message.value);
            else pending.reject(new Error(message.error?.message || 'AI Dev request failed'));
            return;
        }
        if (message.type === 'status/updated') {
            this.status = { ...message.payload, connected: true, message: message.payload?.unavailable ? message.payload.error : 'Connected' };
            this._renderAll();
            return;
        }
        if (message.type === 'subagent/updated') {
            const summary = message.payload;
            if (!summary?.threadId || !summary.parentThreadId) return;
            this.threads.set(summary.threadId, { ...this.threads.get(summary.threadId), ...summary });
            this._syncThreadBusy();
            this._renderAll();
            return;
        }
        if (message.type === 'conversations/access') {
            this.chatAccess = message.payload?.enabled === true;
            this._renderAll(); return;
        }
        if (message.type === 'thread/updated') {
            const summary = message.payload;
            if (!summary?.threadId) return;
            this.threads.set(summary.threadId, { ...this.threads.get(summary.threadId), ...summary });
            if (summary.archived && this.currentThreadId === summary.threadId) {
                this.currentThreadId = [...this.threads.values()].find(t => !t.archived && !t.parentThreadId)?.threadId || null;
            }
            this._renderAll(); return;
        }
        if (message.type === 'thread/settings') {
            const thread = this.threads.get(message.payload?.threadId);
            if (thread) Object.assign(thread, message.payload);
            this._renderAll();
            return;
        }
        if (message.type === 'thread/snapshot') {
            const threadId = message.payload?.threadId;
            if (threadId) {
                this.chatHistories ||= new Map();
                const history = createChatHistory(message.payload.events || [], message.payload.historyTruncated === true);
                this.chatHistories.set(threadId, history);
                this.events.set(threadId, history.events);
                const thread = this.threads.get(threadId);
                if (thread) delete thread.pendingInputs;
            }
            this._renderAll();
            return;
        }
        if (message.type === 'delegation/updated') {
            this._setDelegationState(message.payload || { enabled: false });
            this._renderAll();
            return;
        }
        if (message.type === 'delegation/task') {
            const summary = message.payload;
            if (!summary?.threadId) return;
            this.threads.set(summary.threadId, summary);
            if (!this.currentThreadId && !summary.parentThreadId && !summary.archived) this.currentThreadId = summary.threadId;
            this._notify('Codex delegated a task to DEV');
            this._renderAll();
            return;
        }
        if (message.type === 'thread/event') {
            const event = message.payload;
            if (!event?.threadId) return;
            this.chatHistories ||= new Map();
            const history = this.chatHistories.get(event.threadId)
                || createChatHistory(this.events.get(event.threadId) || []);
            appendChatHistory(history, event);
            this.chatHistories.set(event.threadId, history);
            this.events.set(event.threadId, history.events);
            const thread = this.threads.get(event.threadId);
            if (thread && (event.kind === 'user-message' || event.kind === 'message-delivery')) {
                const pending = this._threadPendingInputs(thread);
                if (event.kind === 'user-message' && event.messageId && event.delivery === 'queued') {
                    pending.set(event.messageId, { ...event });
                } else if (event.kind === 'message-delivery') {
                    if (!['queued', 'sending'].includes(event.delivery)) pending.delete(event.messageId);
                    else if (pending.has(event.messageId)) pending.get(event.messageId).delivery = event.delivery;
                }
            }
            if (thread && event.kind === 'turn-started') thread.activeTurnId = event.turnId || true;
            if (thread && event.kind === 'turn-completed' &&
                (!event.turnId || thread.activeTurnId === event.turnId)) thread.activeTurnId = null;
            if (event.kind === 'turn-completed' && this.views?.size && this.socketReady) void this._refreshWorkspaceFiles();
            this._syncThreadBusy();
            if (event.kind === 'approval-requested') {
                this.currentThreadId = thread?.rootThreadId || event.threadId;
                for (const view of this.views) {
                    view.dismissedApprovals.delete(event.requestId);
                    if (thread?.parentThreadId) {
                        view.selectedSubagents.set(this.currentThreadId, event.threadId);
                        this._setViewTab(view, 'subagents');
                    }
                }
                this.open();
                this._notify('Codex needs your approval');
            }
            this._renderAll();
            return;
        }
        if (message.type === 'inspection/request') {
            await this._handleInspectionRequest(message.payload || {});
            return;
        }
        if (message.type === 'inspection/cancel') {
            if (this.directWorldPending?.requestId === message.payload?.requestId) this.directWorldPending.controller.abort();
            return;
        }
        if (message.type === 'space/tool/request') {
            await this._handleSpaceToolRequest(message.payload || {});
            return;
        }
        if (message.type === 'agent/error') {
            this.status = { ...this.status, unavailable: true, message: message.payload?.message || 'Codex stopped' };
            if (message.payload?.disconnected) {
                this.providerActions?.abort();
                for (const thread of this.threads.values()) {
                    thread.activeTurnId = null;
                    thread.turnStarting = false;
                    thread.pendingInputs = new Map();
                }
            }
            this._syncThreadBusy();
            this._renderAll();
        }
    },

    async _handleInspectionRequest(payload) {
        const ctx = this.ctx;
        const socket = this.socket;
        const requests = this.inspectionInFlight;
        if (!payload.requestId || requests.has(payload.requestId) || requests.size >= 4) return;
        const current = () => this.ctx === ctx && (payload.method !== 'world_action' || this.socket === socket && this.socketReady) && !this.disposed && !ctx?.signal?.aborted &&
            this.delegation?.enabled && this.delegation.connectionId === payload.connectionId &&
            this.sessionOwnerKey === this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey;
        if (!current()) return;
        requests.add(payload.requestId);
        const reply = { requestId: payload.requestId, connectionId: payload.connectionId };
        try {
            const result = payload.method === 'world_action'
                ? await this._handleDirectWorldAction(payload, current)
                : payload.method === 'core_image'
                ? await this._handleCoreImage(payload.arguments || {}, current)
                : await this._inspectGrid(payload.method, payload.arguments || {});
            if (current()) await this._request('inspection/respond', { ...reply, success: true, result });
        } catch (error) {
            if (current()) await this._request('inspection/respond', {
                ...reply, success: false, error: error?.message || 'Grid inspection failed'
            }).catch(() => {});
        } finally { requests.delete(payload.requestId); }
    },

    async _prepareDelegationReload() {
        if (!this.socketReady || !this.delegation?.enabled || this.disposed) return;
        this._revokeDirectWorldActions();
        const grant = this.delegation;
        try {
            const handoff = await this._request('delegation/reload-prepare');
            if (this.delegation !== grant || !grant.enabled || this.disposed || this.ctx.signal?.aborted) return;
            globalThis.sessionStorage.setItem(RELOAD_CONNECTION_KEY, JSON.stringify({
                ...handoff, owner: this.sessionOwnerKey, href: globalThis.location.href
            }));
        } catch (error) {
            console.warn('[AI Dev] Could not retain the testing connection for reload:', error?.message);
        }
    },

    async _resumeDelegationReload() {
        try {
            const raw = globalThis.sessionStorage?.getItem(RELOAD_CONNECTION_KEY);
            globalThis.sessionStorage?.removeItem(RELOAD_CONNECTION_KEY);
            if (!raw || raw.length > 2000) return;
            const handoff = JSON.parse(raw);
            if (handoff.owner !== this.sessionOwnerKey || handoff.href !== globalThis.location.href
                || !Number.isFinite(handoff.expiresAt) || handoff.expiresAt <= Date.now()
                || handoff.expiresAt > Date.now() + 120_000 || !/^[a-f0-9]{64}$/.test(handoff.token)) return;
            const previous = this.delegation;
            const state = await this._request('delegation/reload-resume', { token: handoff.token });
            if (this.disposed || this.ctx.signal?.aborted || handoff.owner !== this.sessionOwnerKey
                || this.delegation !== previous) return;
            this._setDelegationState(state);
            this._renderAll();
        } catch (error) {
            console.warn('[AI Dev] Testing connection was not resumed:', error?.message);
        }
    },

    _setDelegationState(next) {
        if (!next.enabled || !next.worldActionsEnabled) this.directWorldEnableIdentity = null;
        // A single-use local UI intent adopts a new immutable grant contract.
        // Broadcasts cannot silently upgrade, replace, or extend that contract.
        const intent = this.directWorldEnableIntent;
        const grant = this.directWorldGrant;
        const contract = JSON.stringify([next.connectionId, next.worldActionGrantId, next.worldActionMode,
            next.worldActionLimit, next.worldActionExpiresAt, next.worldActionEnableIntent]);
        let valid = false;
        if (next.worldActionsEnabled) {
            try {
                valid = !!this.directWorldEnableIdentity && this.directWorldEnableIdentity === this._directWorldIdentity() &&
                    Number.isFinite(next.worldActionExpiresAt) && next.worldActionExpiresAt > Date.now() &&
                    next.worldActionLimit === worldActionLimit(next.worldActionMode) &&
                    (grant ? grant.contract === contract : !!intent && intent.id === next.worldActionEnableIntent &&
                        intent.mode === next.worldActionMode && intent.connectionId === next.connectionId &&
                        intent.identity === this.directWorldEnableIdentity &&
                        next.worldActionExpiresAt <= intent.requestedAt + WORLD_ACTION_GRANT_TTL + 10_000);
            } catch { /* invalid mode/context fails closed */ }
        }
        if (next.worldActionsEnabled && !valid) {
            next = { ...next, worldActionsEnabled: false, worldActionGrantId: null };
        }
        if (next.worldActionsEnabled && !grant) {
            this.directWorldGrant = { contract };
            this.directWorldEnableIntent = null;
            clearTimeout(this.directWorldTimer);
            this.directWorldTimer = setTimeout(() => this._revokeDirectWorldActions(), next.worldActionExpiresAt - Date.now());
            this.directWorldTimer.unref?.();
        }
        if (!next.enabled || !next.worldActionsEnabled) {
            this.directWorldRequestGeneration = {};
            clearTimeout(this.directWorldTimer);
            this.directWorldGrant = null;
            this.directWorldEnableIntent = null;
            this.directWorldEnableIdentity = null;
        }
        if (!next.enabled || !next.worldActionsEnabled || next.worldActionGrantId !== this.delegation?.worldActionGrantId) {
            this.directWorldContext = null;
            this.directWorldPending?.controller.abort();
            this.directWorldCount = 0;
        }
        if (!next.enabled || !next.coreImagesEnabled || next.connectionId !== this.delegation?.connectionId) {
            this.coreImageGrant?.abort(new Error('Core image testing revoked'));
            this.coreImageGrant = null;
        }
        this.delegation = next;
    },

    async _enableDirectWorldActions() {
        const ctx = this.ctx, socket = this.socket, connectionId = this.delegation.connectionId;
        const generation = this.directWorldRequestGeneration = {};
        const current = () => this.directWorldRequestGeneration === generation && this.ctx === ctx &&
            this.socket === socket && this.socketReady && this.delegation.connectionId === connectionId &&
            !this.disposed && !ctx.signal.aborted;
        try {
            this.directWorldEnableIdentity = this._directWorldIdentity();
            const intent = { id: crypto.randomUUID(), mode: this.directWorldMode || 'short',
                connectionId, identity: this.directWorldEnableIdentity, requestedAt: Date.now() };
            this.directWorldEnableIntent = intent;
            const result = await this._request('delegation/world-actions', { enabled: true, mode: intent.mode, enableIntent: intent.id });
            if (current()) this._setDelegationState(result);
        } catch (error) {
            // A failed older enable must not revoke a newer explicit grant.
            if (current()) { this._revokeDirectWorldActions(); this._notify(error.message); }
        }
        if (current()) this._renderAll();
    },

    _setDirectWorldMode(mode) {
        worldActionLimit(mode);
        if (mode === (this.directWorldMode || 'short')) return;
        this._revokeDirectWorldActions();
        this.directWorldMode = mode;
    },

    _revokeDirectWorldActions() {
        // The server can already have accepted an enable whose broadcast/reply
        // has not arrived. Revoke that pending consent as well as adopted grants.
        const needsServerRevoke = this.delegation?.worldActionsEnabled || !!this.directWorldEnableIntent;
        this.directWorldRequestGeneration = {};
        clearTimeout(this.directWorldTimer);
        this.directWorldEnableIntent = null;
        this.directWorldGrant = null;
        this.directWorldEnableIdentity = null;
        this.directWorldContext = null;
        this.directWorldPending?.controller.abort();
        if (!needsServerRevoke) return;
        this._setDelegationState({ ...this.delegation, worldActionsEnabled: false, worldActionGrantId: null });
        if (this.socketReady) void this._request('delegation/world-actions', { enabled: false }).catch(() => {});
        this._renderAll();
    },

    _directWorldIdentity() {
        const spaces = this.grid.modules.get('core.spaces')?.api;
        if (!spaces?.getActiveLayer || !spaces?.getContext) throw new Error('Active world context unavailable');
        const layer = spaces.getActiveLayer();
        if (layer === null || layer === undefined) throw new Error('No active world layer');
        return JSON.stringify([spaces.getContext(), layer]);
    },

    async _handleDirectWorldAction(payload, current) {
        const { grantId, ...params } = payload.arguments || {};
        const tool = validateWorldAction(params);
        const context = this.directWorldContext;
        const ui = this.grid.modules.get('core.ui')?.api;
        const permissions = this.grid.modules.get('core.permissions')?.api;
        const controller = new AbortController();
        const check = () => {
            if (!current() || controller.signal.aborted || !this.delegation.worldActionsEnabled ||
                !this.directWorldGrant || this.delegation.worldActionExpiresAt <= Date.now() ||
                !Number.isFinite(payload.expiresAt) || payload.expiresAt < Date.now() ||
                this.delegation.worldActionGrantId !== grantId || !context || context.grantId !== grantId ||
                context.token !== params.contextToken || context.expiresAt < Date.now() ||
                typeof permissions?.can !== 'function' || this.grid.modules.get('core.permissions')?.api !== permissions ||
                context.identity !== this._directWorldIdentity() || this.grid.modules.get('core.ui')?.api !== ui) {
                throw new Error('Direct world action context is stale, revoked or disconnected; inspect again');
            }
        };
        check();
        if (this.directWorldPending) throw new Error('A direct world action is already pending');
        if (this.directWorldCount >= worldActionLimit(this.delegation.worldActionMode)) throw new Error('Direct world action budget exhausted');
        this.directWorldContext = null; // One use, including denied/failed actions.
        this.directWorldCount++;
        this.directWorldPending = { requestId: payload.requestId, controller };
        try {
            if (!ui?.runWorldMutation) throw new Error('Update core.ui for guarded world actions');
            const action = await ui.runWorldMutation(async () => {
                check();
                if (params.action === 'spawn') {
                    // Existing graph executor carries cancellation through preparation/commit/rollback.
                    return this._executeSpaceToolNow(tool, { objects: [params.arguments] }, { isCurrent: () => { try { check(); return true; } catch { return false; } }, signal: controller.signal });
                }
                // Some native APIs have special user-avatar paths before their
                // ordinary active-entity gate. This tool only targets world objects.
                const target = ui.inspectActiveWorld?.({ entityId: params.arguments.entityId, limit: 1 })?.entities
                    ?.find(entity => entity.id === params.arguments.entityId);
                if (!target || target.type === 'core:avatar') throw new Error('Choose an active world object, not a user avatar');
                return this._executeSpaceToolNow(tool, params.arguments);
            });
            check();
            this._notify(`MCP: ${action.summary}`);
            return action;
        } catch (error) {
            this._notify(`MCP action failed: ${error.message}`);
            throw error;
        } finally { this.directWorldPending = null; this._renderAll(); }
    },

    async _handleCoreImage(args, current) {
        const check = () => {
            if (!current() || !this.delegation.coreImagesEnabled) throw new Error('Core image testing is disabled or disconnected');
        };
        check();
        const manager = this.grid.modules.get('core.update')?.manager;
        if (!manager?.getCoreImageStatus) throw new Error('This client does not support core images');
        const fields = { status: [], install: ['artifact'], activate: ['imageId'], bundled: [], reload: [] };
        if (!Object.hasOwn(fields, args.action) || Object.keys(args).some(key => key !== 'action' && !fields[args.action].includes(key))) {
            throw new Error('Invalid core image arguments');
        }
        if (args.action === 'status') {
            const status = await manager.getCoreImageStatus();
            check();
            return { ...status, running: globalThis.gridCoreRuntime || null };
        }
        if (args.action === 'reload') {
            if (this.grid.modules.get('core.scene')?.renderer?.xr?.isPresenting) throw new Error('Exit immersive XR before reloading');
            // Respond before tearing down this connection; the scoped timer is
            // cancelled on unload and rechecks opt-in/ownership before reload.
            const grant = this.delegation;
            this.ctx.setTimeout(() => {
                const canReload = () => current() && this.delegation === grant && grant.coreImagesEnabled;
                if (!canReload()) return;
                const liveManager = this.grid.modules.get('core.update')?.manager;
                if (liveManager?.reloadCore) {
                    void liveManager.reloadCore({ canReload }).catch(error => console.warn('[AI Dev] Core reload failed:', error));
                } else globalThis.location?.reload?.();
            }, 500);
            return { reloadScheduled: true, reconnectRequired: true };
        }
        // Older core images silently ignore extra method arguments. Fail closed
        // rather than issuing a mutation they cannot cancel when this grant ends.
        if (manager.coreImageAbortSupported !== true) {
            throw new Error('Update the core runtime before using cancellable MCP core image mutations');
        }
        this.coreImageGrant ||= new AbortController();
        const signal = AbortSignal.any([this.coreImageGrant.signal, this.ctx.signal]);
        signal.throwIfAborted();
        let result;
        if (args.action === 'install') result = await manager.installCoreImageArtifact(args.artifact, { signal });
        else if (args.action === 'activate') result = await manager.activateCoreImage(args.imageId, { signal });
        else result = await manager.useBundledCore({ signal });
        signal.throwIfAborted();
        check();
        return result;
    },

    async _inspectGrid(method, args) {
        const fields = {
            context: ['query', 'entityId', 'after', 'limit', 'moduleAfter'],
            screenshot: [], diagnostics: ['afterSequence', 'moduleAfter']
        }[method];
        if (!fields || !args || typeof args !== 'object' || Array.isArray(args) ||
            Object.keys(args).some((key) => !fields.includes(key))) throw new Error('Invalid Grid inspection arguments');
        // Reuse the same active-profile guard and sanitized module summaries
        // as DEV's own tools, resolving all dependencies live on every call.
        const modules = (await this._executeSpaceTool('grid_inspect_modules',
            args.moduleAfter === undefined ? {} : { after: args.moduleAfter })).result;
        const scene = this.grid.modules.get('core.scene');
        const sceneApi = scene?.api;
        const ui = this.grid.modules.get('core.ui')?.api;
        const number = (value) => typeof value === 'number' && Number.isFinite(value) ? value : null;
        const pickNumbers = (value, keys) => Object.fromEntries(keys.map((key) => [key, number(value?.[key])]));
        if (method === 'context') {
            const { moduleAfter, ...worldArgs } = args;
            const world = (await this._executeSpaceTool('grid_observe_space', worldArgs)).result;
            const camera = sceneApi?.getRenderCamera?.();
            const position = camera?.position?.clone && camera?.getWorldPosition
                ? camera.getWorldPosition(camera.position.clone()) : camera?.position;
            const orientation = camera?.quaternion?.clone && camera?.getWorldQuaternion
                ? camera.getWorldQuaternion(camera.quaternion.clone()) : camera?.quaternion;
            const candidates = ui?.getSelectedObjectIds?.() || [];
            const selected = candidates.slice(0, 25).filter((id) =>
                typeof id === 'string' && id.length <= 160 &&
                ui.inspectActiveWorld({ entityId: id, limit: 1 })?.entities?.some((entity) => entity.id === id));
            let worldActionContext = null;
            if (this.delegation?.worldActionsEnabled && this.delegation.worldActionExpiresAt <= Date.now()) this._revokeDirectWorldActions();
            if (this.delegation?.worldActionsEnabled && this.directWorldGrant && !this.directWorldPending &&
                this.directWorldCount < worldActionLimit(this.delegation.worldActionMode)) {
                this.directWorldContext = { token: crypto.randomUUID(), grantId: this.delegation.worldActionGrantId,
                    identity: this._directWorldIdentity(), expiresAt: Math.min(Date.now() + 30_000, this.delegation.worldActionExpiresAt) };
                worldActionContext = { contextToken: this.directWorldContext.token, expiresAt: this.directWorldContext.expiresAt,
                    mode: this.delegation.worldActionMode, limit: worldActionLimit(this.delegation.worldActionMode),
                    grantExpiresAt: this.delegation.worldActionExpiresAt,
                    remaining: worldActionLimit(this.delegation.worldActionMode) - this.directWorldCount };
            }
            return { capturedAt: Date.now(), world, modules, worldActionContext,
                selection: { entityIds: selected, truncated: candidates.length > 25 },
                camera: camera ? {
                    projection: camera.isOrthographicCamera ? 'orthographic' : camera.isPerspectiveCamera ? 'perspective' : 'unknown',
                    position: pickNumbers(position, ['x', 'y', 'z']),
                    quaternion: pickNumbers(orientation, ['x', 'y', 'z', 'w']),
                    ...pickNumbers(camera, ['fov', 'aspect', 'zoom', 'near', 'far'])
                } : null
            };
        }
        if (method === 'screenshot') {
            if (scene?.renderer?.xr?.isPresenting) throw new Error('Grid camera capture is unavailable during immersive XR');
            const source = scene?.renderer?.domElement;
            if (!source?.width || !source?.height) throw new Error('Grid camera capture is unavailable');
            const ratio = Math.min(1, 1280 / source.width, 720 / source.height);
            const canvas = sceneApi?.captureCameraFrame?.({
                width: Math.max(1, Math.round(source.width * ratio)),
                height: Math.max(1, Math.round(source.height * ratio))
            });
            return sceneCaptureResult(canvas);
        }
        const after = args.afterSequence ?? 0;
        if (!Number.isSafeInteger(after) || after < 0) throw new Error('Invalid diagnostic cursor');
        const performance = sceneApi?.getPerformanceStatus?.();
        const network = this.grid.modules.get('core.network')?.api?.getDiagnostics?.();
        const remaining = this.diagnosticErrors.filter((event) => event.sequence > after);
        const errors = remaining.slice(0, 25);
        const short = (value) => typeof value === 'string' ? value.slice(0, 64) : null;
        return { capturedAt: Date.now(), since: this.diagnosticStartedAt, modules, errors,
            nextSequence: errors.at(-1)?.sequence ?? after, hasMore: remaining.length > errors.length,
            historyTruncated: (this.diagnosticErrors[0]?.sequence || 0) > after + 1,
            performance: performance ? {
                renderQuality: short(performance.renderQuality), pending: performance.pending === true,
                xrPresenting: performance.xrPresenting === true,
                ...pickNumbers(performance, ['appliedPixelRatio', 'averageFrameMs', 'estimatedFps']),
                render: pickNumbers(performance.render, ['calls', 'triangles', 'points', 'lines', 'geometries', 'textures'])
            } : null,
            network: network ? {
                status: short(network.connection?.status), health: short(network.connection?.health),
                ...pickNumbers(network.connection, ['uptimeMs', 'reconnectAttempts', 'bufferedBytes']),
                latency: pickNumbers(network.latency, ['last', 'jitterMs', 'packetLoss'])
            } : null
        };
    },

    async _handleSpaceToolRequest(payload) {
        const requestId = typeof payload.requestId === 'string' ? payload.requestId : '';
        if (!requestId || this.spaceToolInFlight.has(requestId)) return;
        this.spaceToolInFlight.add(requestId);
        try {
            if (!this.providerActions || this.providerActions.signal.aborted) this.providerActions = new AbortController();
            const { signal } = this.providerActions;
            const action = await this._executeSpaceTool(payload.tool, payload.arguments || {},
                { signal, isCurrent: () => !signal.aborted });
            await this._request('space/tool/respond', {
                requestId,
                success: true,
                result: action.result,
                summary: action.summary
            });
        } catch (error) {
            await this._request('space/tool/respond', {
                requestId,
                success: false,
                error: error?.message || 'Grid could not complete that space action'
            }).catch(() => {});
        } finally {
            this.spaceToolInFlight.delete(requestId);
        }
    },

    _nativeTarget(entityId, { editable = false } = {}) {
        nativeId(entityId, 'object ID');
        const ui = this.grid.modules.get('core.ui')?.api;
        const entity = ui?.inspectActiveWorld?.({ entityId, limit: 1 })?.entities?.find(item => item.id === entityId);
        if (!entity || (editable && !entity.canModify)) throw new Error('Choose an editable active object');
        const api = this.grid.modules.get('core.components')?.api;
        const snapshot = api?.getComponentsWithRevision?.({ kind: 'object', id: entityId });
        if (!snapshot) throw new Error('Native component inspection is unavailable in this core');
        return { entity, api, snapshot, target: { kind: 'object', id: entityId }, key: entityId };
    },

    _nativeHost(rawTarget, { editable = false } = {}) {
        const target = typeof rawTarget === 'string' ? nativeKeyTarget(rawTarget) : rawTarget;
        strictFields(target, ['kind', 'id']);
        if (target.kind === 'object') return this._nativeTarget(target.id, { editable });
        if (target.kind !== 'space') throw new Error('Choose an object or space target');
        const spaces = this.grid.modules.get('core.spaces')?.api;
        const layer = spaces?.getActiveLayer?.();
        const id = target.id === undefined ? String(layer) : String(target.id);
        if (!Number.isSafeInteger(layer) || layer < 0 || id !== String(layer)) throw new Error('Choose the active editable space; Plaza and background layers cannot be edited');
        if (editable && this.grid.modules.get('core.permissions')?.api?.can?.('space:modify', { layerId: layer }) !== true) throw new Error('Space component editing requires space:modify permission');
        const api = this.grid.modules.get('core.components')?.api;
        const normalized = { kind: 'space', id };
        const snapshot = api?.getComponentsWithRevision?.(normalized);
        if (!snapshot) throw new Error('Space component inspection is unavailable in this core');
        return { target: normalized, key: nativeHostKey(normalized), api, snapshot };
    },

    _nativeToolTarget(args, options) {
        if (args.target !== undefined && args.entityId !== undefined) throw new Error('Choose target or entityId, not both');
        return this._nativeHost(args.target || { kind: 'object', id: args.entityId }, options);
    },

    _nativeDefinitions(targetKind = null) {
        const definitions = this.grid.modules.get('core.components')?.api?.listDefinitions?.(targetKind);
        if (!Array.isArray(definitions)) throw new Error('Native component discovery is unavailable in this core');
        return new Map(definitions.map(definition => [definition.type, definition]));
    },

    _nativeDefinitionsCurrent(definitions) {
        const live = this._nativeDefinitions();
        return [...definitions].every(([type, definition]) => live.get(type) === definition);
    },

    _nativeHostsEditable(prepared) {
        try { return prepared.every(edit => !!this._nativeHost(edit.entityId, { editable: true })); }
        catch { return false; }
    },

    _nativeOperationContext() {
        const ctx = this.ctx, owner = this.sessionOwnerKey;
        const api = this.grid.modules.get('core.components')?.api;
        const spaces = this.grid.modules.get('core.spaces')?.api;
        const world = JSON.stringify([spaces?.getContext?.(), spaces?.getActiveLayer?.()]);
        const isCurrent = () => this.ctx === ctx && !this.disposed && !ctx?.signal?.aborted &&
            this.sessionOwnerKey === owner &&
            this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey === owner &&
            this.grid.modules.get('core.components')?.api === api && this.grid.modules.get('core.spaces')?.api === spaces &&
            JSON.stringify([spaces?.getContext?.(), spaces?.getActiveLayer?.()]) === world;
        return { isCurrent, signal: ctx?.signal, assertCurrent: () => { if (!isCurrent()) throw new Error('The authoring context changed'); } };
    },

    _nativeAssetSources({ source = 'all', folder = [] } = {}) {
        const sources = new Map();
        const put = (asset, location) => {
            if (/^[a-f0-9]{64}$/i.test(asset?.hash || '')) sources.set(`${location.source}:${asset.hash}`, { asset, ...location });
        };
        const api = this.grid.modules.get('core.components')?.api;
        const entities = this.grid.modules.get('core.entities')?.api;
        const spaces = this.grid.modules.get('core.spaces')?.api;
        if (source === 'all' || source === 'registered') {
            for (const asset of this.grid.modules.get('core.files')?.api?.listAssetReferences?.() || []) put(asset, { source: 'registered' });
            for (const definition of this._nativeDefinitions().values()) {
                for (const entry of api?.getSchemaDiagnostics?.({ type: definition.type, version: definition.version,
                    properties: definition.defaultProperties || {} })?.assets || []) if (entry.typed) put(entry.asset, { source: 'registered' });
            }
        }
        if (source === 'all' || source === 'space') {
            const collect = (components, location) => {
                for (const component of components || []) for (const entry of api?.getSchemaDiagnostics?.(component)?.assets || []) {
                    if (entry.typed) put(entry.asset, { ...location, componentId: component.id });
                }
            };
            for (const id of spaces?.getActiveEntityIds?.() || []) {
                const data = entities?.get?.(id)?.data;
                if (entities?.get?.(id)?.type === 'core:file') put(data, { source: 'space', entityId: id });
                collect(data?.components, { source: 'space', entityId: id });
            }
            collect(spaces?.getSpaceComponents?.(spaces.getActiveLayer?.()), { source: 'space', spaceId: spaces.getActiveLayer?.() });
        }
        if (source === 'all' || source === 'inventory') {
            const inventory = this.grid.modules.get('core.inventory')?.api;
            const queue = [folder];
            let visited = 0;
            while (queue.length && visited < 10000) {
                const path = queue.shift();
                for (const item of inventory?.getItems?.(path) || []) {
                    if (++visited > 10000) break;
                    if (item.isDirectory) { if (path.length < 32) queue.push([...path, item.cid]); }
                    else put(item, { source: 'inventory', folder: path, cid: item.cid });
                }
            }
            sources.truncated = queue.length > 0 || visited > 10000;
            const selected = this.nativeAssetSelections;
            if (selected?.owner === this.sessionOwnerKey && selected.ctx === this.ctx) {
                for (const location of selected.locations.values()) {
                    if (!folder.every((cid, index) => location.folder[index] === cid)) continue;
                    const item = inventory?.getItems?.(location.folder)?.find(item => item.cid === location.cid && item.hash === location.hash);
                    if (item) put(item, { source: 'inventory', folder: location.folder, cid: item.cid });
                }
            }
        }
        return sources;
    },

    _nativeRememberAssets(entries) {
        if (this.nativeAssetSelections?.owner !== this.sessionOwnerKey || this.nativeAssetSelections?.ctx !== this.ctx) {
            this.nativeAssetSelections = { owner: this.sessionOwnerKey, ctx: this.ctx, locations: new Map() };
        }
        const locations = this.nativeAssetSelections.locations;
        for (const entry of entries) if (entry.source === 'inventory') {
            locations.set(entry.asset.hash, { folder: [...entry.folder], cid: entry.cid, hash: entry.asset.hash });
            while (locations.size > 512) locations.delete(locations.keys().next().value);
        }
    },

    _nativeAssetEntries(component) {
        return (this.grid.modules.get('core.components')?.api?.getSchemaDiagnostics?.(component)?.assets || []).filter(entry => entry.typed);
    },

    _nativeValidateComponentAssets(component, property) {
        const entries = this._nativeAssetEntries(component).filter(entry => !property || entry.pathSegments?.[1] === property);
        if (!entries.length) return;
        const available = new Map([...this._nativeAssetSources().values()].map(entry => [entry.asset.hash, entry.asset]));
        for (const entry of entries) {
            const known = available.get(entry.asset.hash);
            if (!known) throw new Error(`Asset at ${entry.path} is not available in the active space or Inventory; select or import it with grid_assets`);
            if (Object.keys(entry.asset).some(key => !['hash', 'name', 'mimeType', 'size'].includes(key))) throw new Error('Asset action values must use public grid_assets manifests');
        }
    },

    async _prepareNativeComponentAssets(component, fields = null) {
        const entries = this._nativeAssetEntries(component).filter(entry => !fields || fields.includes(entry.pathSegments?.[1]));
        if (!entries.length) return;
        const context = this._nativeOperationContext();
        const available = new Map([...this._nativeAssetSources().values()].map(entry => [entry.asset.hash, entry.asset]));
        const files = this.grid.modules.get('core.files')?.api;
        for (const entry of entries) {
            const known = available.get(entry.asset.hash);
            if (!known) throw new Error(`Asset at ${entry.path} is not available in the active space or Inventory; select or import it with grid_assets`);
            const safeManifest = nativeAssetManifest(known);
            const manifest = await files?.prepareManifestForCurrentSpace?.(safeManifest) || safeManifest;
            context.assertCurrent();
            if (this.grid.modules.get('core.files')?.api !== files) throw new Error('The file service changed');
            const path = entry.pathSegments || [];
            let parent = component;
            for (const key of path.slice(0, -1)) parent = parent?.[key];
            if (parent && path.length) parent[path.at(-1)] = structuredClone(manifest);
        }
    },

    async _nativeAssetsTool(args) {
        strictFields(args, ['action', 'source', 'folder', 'query', 'after', 'limit', 'assetId', 'path']);
        const context = this._nativeOperationContext();
        if (args.action === 'import') {
            const path = safeWorkspacePath(args.path);
            if (!path) throw new Error('Choose a relative AI Dev workspace file path');
            const inventory = this.grid.modules.get('core.inventory')?.api;
            if (inventory?.supportsGuardedAssetImport !== true) throw new Error('Workspace asset imports require a core with guarded Inventory import');
            const result = await this._request('workspace/read', { path });
            context.assertCurrent();
            const file = materializeWorkspaceFile({ path }, result);
            const asset = await inventory.importAssetFile(file, [], {
                signal: context.signal, isCurrent: () => context.isCurrent() && this.grid.modules.get('core.inventory')?.api === inventory
            });
            context.assertCurrent();
            if (!asset?.hash) throw new Error('The workspace asset could not be imported');
            this._nativeRememberAssets([{ asset, source: 'inventory', folder: [], cid: asset.cid }]);
            return { result: { assetId: `inventory:${asset.hash}`, manifest: nativeAssetMetadata(asset), cid: asset.cid }, summary: `Imported workspace asset ${file.name} into Inventory` };
        }
        if (!['list', 'get'].includes(args.action)) throw new Error('Choose list, get or import');
        const source = args.source || 'all';
        if (!['all', 'space', 'inventory', 'registered', 'workspace'].includes(source)) throw new Error('Choose space, inventory, registered, workspace or all');
        if (args.folder !== undefined && (!Array.isArray(args.folder) || args.folder.length > 32 || args.folder.some(id => typeof id !== 'string' || !id || id.length > 160))) throw new Error('Choose an Inventory folder path of stable IDs');
        if (args.query !== undefined && (typeof args.query !== 'string' || args.query.length > 160)) throw new Error('Asset query is too long');
        if (args.after !== undefined) {
            if (source === 'workspace') { if (!safeWorkspacePath(args.after)) throw new Error('Invalid workspace asset cursor'); }
            else nativeId(args.after, 'asset cursor');
        }
        const limit = args.limit ?? 25;
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new Error('Choose 1–50 assets per page');
        if (source === 'workspace') {
            if (args.action !== 'list') throw new Error('Import a workspace file before selecting its asset manifest');
            const result = await this._request('workspace/list');
            context.assertCurrent();
            const rows = (result.files || []).map(normalizedWorkspaceFile).filter(Boolean)
                .filter(file => !args.query || file.path.toLowerCase().includes(args.query.toLowerCase()))
                .filter(file => !args.after || file.path.localeCompare(args.after) > 0).sort((a, b) => a.path.localeCompare(b.path));
            return { result: { files: rows.slice(0, limit), nextCursor: rows.length > limit ? rows[limit - 1].path : null, truncated: result.truncated === true }, summary: 'Listed private workspace asset candidates' };
        }
        const sources = this._nativeAssetSources({ source, folder: args.folder || [] });
        if (args.action === 'get') {
            const selected = sources.get(args.assetId);
            if (!selected) throw new Error('Select a currently available assetId from grid_assets');
            this._nativeRememberAssets([selected]);
            return { result: { assetId: args.assetId, manifest: nativeAssetMetadata(selected.asset) }, summary: 'Resolved selected asset metadata' };
        }
        const rows = [...sources].filter(([id, entry]) => (!args.after || id.localeCompare(args.after) > 0) &&
            (!args.query || String(entry.asset.name || '').toLowerCase().includes(args.query.toLowerCase()))).sort(([a], [b]) => a.localeCompare(b));
        this._nativeRememberAssets(rows.slice(0, limit).map(([, entry]) => entry));
        return { result: { assets: rows.slice(0, limit).map(([assetId, entry]) => ({ assetId, source: entry.source,
            manifest: nativeAssetMetadata(entry.asset), ...(entry.folder ? { folder: entry.folder, cid: entry.cid } : {}) })),
            nextCursor: rows.length > limit ? rows[limit - 1][0] : null, truncated: sources.truncated === true }, summary: 'Listed available content-addressed assets' };
    },

    async _nativeComponentAction(args) {
        strictFields(args, ['target', 'entityId', 'componentId', 'action', 'args', 'expectedRevision']);
        nativeId(args.componentId, 'component ID'); nativeId(args.action, 'action name'); nativeId(args.expectedRevision, 'expected revision');
        const { target, api, snapshot } = this._nativeToolTarget(args, { editable: true });
        if (snapshot.revision !== args.expectedRevision) throw new Error('Revision conflict; inspect the component again');
        const component = snapshot.components.find(item => item.id === args.componentId);
        const definition = this._nativeDefinitions().get(component?.type);
        const action = definition?.actions?.[args.action];
        if (!component || component.enabled === false || !action || typeof api.invokeComponentAction !== 'function') throw new Error('That registered component action is unavailable or disabled');
        const actionArgs = nativeJSON(args.args || {}, 'Component action arguments');
        strictFields(actionArgs, Object.keys(actionArgs));
        validateNativeActionArguments(component, { actionName: args.action, args: actionArgs });
        const context = this._nativeOperationContext();
        if (typeof action.validateArgs === 'function') {
            const result = await action.validateArgs(actionArgs);
            if (result === false || Array.isArray(result) && result.length) throw new Error('Component action arguments were rejected');
        }
        context.assertCurrent();
        const live = this._nativeToolTarget(args, { editable: true });
        if (live.snapshot.revision !== args.expectedRevision || this._nativeDefinitions().get(component.type) !== definition) throw new Error('The component or its definition changed');
        this._assertNativeComponentIds(new Map([[nativeHostKey(target), snapshot.components]]));
        const accepted = await api.invokeComponentAction(component.id, args.action, actionArgs);
        context.assertCurrent();
        this._nativeToolTarget(args, { editable: true });
        if (accepted === false) throw new Error('The component declined the action; inspect its status and any native confirmation');
        const status = api.getComponentStatus?.(target, component.id) || {};
        return { result: { target, componentId: component.id, action: args.action, accepted: true,
            revision: api.getComponentRevision(target), status: { state: String(status.state || '').slice(0, 80), message: String(status.message || '').slice(0, 512) } },
            summary: `Invoked ${component.type}.${args.action}` };
    },

    _nativeSchemaDiagnostics(key, components, candidates) {
        const api = this.grid.modules.get('core.components')?.api;
        if (!api?.getSchemaDiagnostics) return [];
        const resolveReference = reference => {
            try {
                if (reference.scope === 'external') return 'external';
                let targetKey = key;
                if (reference.kind === 'space') targetKey = nativeHostKey({ kind: 'space', id: reference.spaceId || nativeKeyTarget(key).id });
                else if (reference.objectId && reference.objectId !== 'self') targetKey = reference.objectId;
                const host = this._nativeHost(targetKey);
                return reference.kind !== 'component' || (candidates.get(targetKey) || host.snapshot.components).some(component => component.id === reference.componentId);
            } catch { return false; }
        };
        return components.flatMap(component => (api.getSchemaDiagnostics(component, { resolveReference })?.errors || [])
            .map(error => ({ entityId: key, path: `${component.id}.${error.path}`, message: error.message })));
    },

    _nativeBatchDiagnostics(candidates, definitions, options = {}) {
        return [...candidates].flatMap(([key, components]) => [
            ...this._nativeLinkDiagnostics(key, components, candidates, definitions, options).map(item => ({ entityId: key, ...item })),
            ...this._nativeSchemaDiagnostics(key, components, candidates)
        ]).concat(this._nativePhysicsDiagnostics(candidates, options));
    },

    _assertNativeComponentIds(candidates) {
        const owners = new Map();
        const conflict = id => { throw new Error(`Component ID '${id}' belongs to more than one host; use a globally unique ID`); };
        for (const [entityId, components] of candidates) {
            for (const component of components) {
                if (owners.has(component.id)) conflict(component.id);
                const target = nativeKeyTarget(entityId);
                owners.set(component.id, `${target.kind}:${target.id}`);
            }
        }
        const check = (host, components) => {
            for (const component of components || []) {
                if (owners.has(component.id) && owners.get(component.id) !== host) conflict(component.id);
            }
        };
        const entities = this.grid.modules.get('core.entities')?.api;
        const spaces = this.grid.modules.get('core.spaces')?.api;
        const loaded = entities?.getAll?.() || [...(spaces?.getLoadedEntityIds?.() || spaces?.getActiveEntityIds?.() || [])]
            .map(id => entities?.get?.(id)).filter(Boolean);
        for (const entity of loaded) check(`object:${entity.id}`, entity.data?.components);
        const layers = spaces?.getLoadedLayerIds?.() || spaces?.getVisibleLayerIds?.() || [spaces?.getActiveLayer?.()];
        for (const layer of layers) check(`space:${layer}`, spaces?.getSpaceComponents?.(layer));
        return true;
    },

    _nativePhysicsDiagnostics(candidates, { editable = false } = {}) {
        candidates = new Map([...candidates].filter(([key]) => nativeKeyTarget(key).kind === 'object'));
        const diagnostics = [];
        const entities = this.grid.modules.get('core.entities')?.api;
        const hosts = new Map(candidates);
        const affectedBodies = new Set();
        for (const [id, components] of candidates) {
            for (const component of [...components, ...(entities?.get?.(id)?.data?.components || [])]) {
                if (component.type === 'rigid-body') affectedBodies.add(component.id);
            }
        }
        // A body removal must not strand a joint on an object outside the batch.
        if (affectedBodies.size) {
            for (const id of this.grid.modules.get('core.spaces')?.api?.getActiveEntityIds?.() || []) {
                if (hosts.has(id)) continue;
                const components = entities?.get?.(id)?.data?.components || [];
                if (components.some(component => component.type === 'physics-joint' && component.enabled !== false &&
                    [component.properties?.bodyA, component.properties?.bodyB].some(ref => affectedBodies.has(ref?.componentId)))) hosts.set(id, components);
            }
        }
        for (const [entityId, components] of hosts) {
            for (const joint of components.filter(component => component.type === 'physics-joint' && component.enabled !== false)) {
                const resolve = (reference, key) => {
                    try {
                        let targetId = entityId, componentId;
                        if (reference == null && key === 'bodyA') {
                            componentId = components.find(component => component.type === 'rigid-body')?.id;
                        } else {
                            if (reference == null) throw new Error('Enabled joint needs an explicit bodyB rigid-body reference');
                            strictFields(reference, ['kind', 'scope', 'state', 'required', 'objectId', 'componentId']);
                            if ((reference.kind && reference.kind !== 'component') || reference.scope === 'external' ||
                                ['missing', 'external'].includes(reference.state)) throw new Error('Use an active native rigid-body reference');
                            targetId = !reference.objectId || reference.objectId === 'self' ? entityId : reference.objectId;
                            componentId = nativeId(reference.componentId, 'rigid-body component ID');
                            if (reference.scope === 'self' && targetId !== entityId) throw new Error('Self reference must target this object');
                        }
                        const { snapshot } = this._nativeTarget(targetId, { editable: editable && candidates.has(entityId) });
                        const body = (candidates.get(targetId) || snapshot.components).find(component => component.id === componentId);
                        if (!body || body.type !== 'rigid-body' || body.enabled === false) throw new Error('Joint target must be an enabled rigid-body component');
                        return body.id;
                    } catch (error) {
                        diagnostics.push({ entityId, path: `${joint.id}.${key}`, message: error.message });
                        return null;
                    }
                };
                const a = resolve(joint.properties?.bodyA, 'bodyA');
                const b = resolve(joint.properties?.bodyB, 'bodyB');
                if (a && a === b) diagnostics.push({ entityId, path: joint.id, message: 'A joint must connect two distinct rigid bodies' });
            }
        }
        return diagnostics;
    },

    _nativeLinkDiagnostics(entityId, components, candidates, definitions, { editable = false } = {}) {
        const diagnostics = [];
        const records = id => candidates.get(id) || this._nativeHost(id).snapshot.components;
        const checkTarget = (id, path) => {
            this._nativeHost(id, { editable });
            return records(id);
        };
        const checkAction = (action, path, sourceId = entityId) => {
            if (!action || typeof action !== 'object' || action.type === 'wait') return;
            const target = action.target || {};
            const targetId = !target.objectId || target.objectId === 'self' ? sourceId : target.objectId;
            try {
                const list = checkTarget(targetId, path);
                if (action.type === 'emit-message') return;
                const component = list.find(item => item.id === target.componentId);
                if (!component || !definitions.has(component.type)) throw new Error('Target must be an existing registered component');
                const definition = definitions.get(component.type);
                if (action.type === 'invoke-component-action' && !definition?.actions?.[action.actionName]) throw new Error(`Unknown native action '${action.actionName}'`);
                if (action.type === 'invoke-component-action') validateNativeActionArguments(component, action);
                const enablesJoint = component.type === 'physics-joint' && ['enable-component', 'toggle-component'].includes(action.type);
                const disablesBody = component.type === 'rigid-body' && ['disable-component', 'toggle-component'].includes(action.type);
                if (enablesJoint || disablesBody) {
                    const projectedCandidates = new Map(candidates).set(targetId,
                        list.map(item => item.id === component.id ? { ...component, enabled: enablesJoint } : item));
                    const links = this._nativePhysicsDiagnostics(projectedCandidates, { editable });
                    if (links.length) throw new Error(links.map(link => link.message).join('; '));
                }
                if (action.type === 'set-property') {
                    validateNativeProperties(definition, { [action.property]: action.value });
                    const projected = { ...component, properties: { ...component.properties, [action.property]: action.value } };
                    this._nativeValidateComponentAssets(projected, action.property);
                    const errors = this.grid.modules.get('core.components')?.api?.validateComponent?.(projected, nativeKeyTarget(targetId).kind) || [];
                    if (errors.length) throw new Error(errors.map(error => error.message).join('; '));
                    // Action-valued properties are future native configuration,
                    // not arbitrary JSON. Check their targets and value bounds
                    // too, without revisiting unchanged action lists or variables.
                    visitComponentActions(projected, `${path}.value`, action.property, targetId);
                    if (component.type === 'parent-attachment') {
                        const projectedCandidates = new Map(candidates).set(targetId,
                            list.map(item => item.id === component.id ? projected : item));
                        const links = this._nativeLinkDiagnostics(targetId, [projected], projectedCandidates, definitions, { editable });
                        if (links.length) throw new Error(links.map(link => link.message).join('; '));
                    }
                    if (PHYSICS_TYPES.has(component.type)) {
                        const projectedCandidates = new Map(candidates).set(targetId,
                            list.map(item => item.id === component.id ? projected : item));
                        const links = this._nativePhysicsDiagnostics(projectedCandidates, { editable });
                        if (links.length) throw new Error(links.map(link => link.message).join('; '));
                    }
                }
            } catch (error) { diagnostics.push({ path, message: error.message }); }
        };
        const checkActions = (actions, path, sourceId) => {
            actions.forEach((action, index) => checkAction(action, `${path}.${index}`, sourceId));
        };
        const visit = (value, path, sourceId) => {
            if (Array.isArray(value)) return value.forEach((item, index) => visit(item, `${path}.${index}`, sourceId));
            if (!value || typeof value !== 'object') return;
            for (const [key, child] of Object.entries(value)) {
                if (['actions', 'onEnter', 'onExit', 'onComplete'].includes(key) && Array.isArray(child)) {
                    checkActions(child, `${path}.${key}`, sourceId);
                } else if (['states', 'transitions'].includes(key)) visit(child, `${path}.${key}`, sourceId);
            }
        };
        const visitComponentActions = (component, path, property = null, sourceId = entityId) => {
            const lists = this.grid.modules.get('core.components')?.api?.getSchemaDiagnostics?.(component)?.actionLists;
            if (!Array.isArray(lists)) {
                diagnostics.push({ path, message: 'Native action validation requires a core with schema action discovery' });
                return;
            }
            for (const entry of lists) {
                if (property && entry.pathSegments?.[1] !== property) continue;
                checkActions(entry.actions, `${path}${entry.path.slice('properties'.length)}`, sourceId);
            }
            // Older declarative state-machine records expose their structured
            // editor data as opaque arrays. Retain their established traversal.
            if (component.type === 'state-machine') {
                visit(property ? { [property]: component.properties?.[property] } : component.properties, path, sourceId);
            }
        };
        for (const component of components.filter(item => definitions.has(item.type))) {
            visitComponentActions(component, component.id);
            if (component.type !== 'parent-attachment' || component.enabled === false || !component.properties?.parentObjectId) continue;
            try {
                let parentId = component.properties.parentObjectId;
                const visited = new Set([entityId]);
                while (parentId) {
                    if (visited.has(parentId)) throw new Error('Attachment would create a parent cycle');
                    if (visited.size > 128) throw new Error('Attachment chain exceeds the authoring inspection limit');
                    visited.add(parentId);
                    parentId = checkTarget(parentId, component.id).find(item => item.type === 'parent-attachment' && item.enabled !== false)?.properties?.parentObjectId;
                }
            } catch (error) { diagnostics.push({ path: `${component.id}.parentObjectId`, message: error.message }); }
        }
        return diagnostics;
    },

    async _editNativeComponents(args) {
        strictFields(args, ['edits', 'dryRun']);
        if (args.dryRun !== undefined && typeof args.dryRun !== 'boolean') throw new Error('dryRun must be a boolean');
        if (!Array.isArray(args.edits) || !args.edits.length || args.edits.length > 16) throw new Error('Choose 1–16 object edits');
        nativeJSON(args.edits, 'Component edit batch');
        const definitions = this._nativeDefinitions();
        const owner = this.sessionOwnerKey;
        const ctx = this.ctx;
        const api = this.grid.modules.get('core.components')?.api;
        const spaces = this.grid.modules.get('core.spaces')?.api;
        const world = JSON.stringify([spaces?.getContext?.(), spaces?.getActiveLayer?.()]);
        const prepared = [], candidates = new Map();
        let operationCount = 0;
        for (const [index, edit] of args.edits.entries()) {
            strictFields(edit, ['entityId', 'target', 'expectedRevision', 'operations']);
            nativeId(edit.expectedRevision, 'expected revision');
            const host = this._nativeToolTarget(edit, { editable: true });
            if (candidates.has(host.key)) throw new Error('A target may appear only once in a batch');
            const { snapshot, target } = host;
            if (snapshot.revision !== edit.expectedRevision) throw new Error(`Revision conflict for ${edit.entityId}; inspect the object again`);
            if (!Array.isArray(edit.operations) || !edit.operations.length || edit.operations.length > 32) throw new Error(`edits.${index}: choose 1–32 component operations`);
            operationCount += edit.operations.length;
            if (operationCount > 128) throw new Error('A batch is limited to 128 component operations');
            const components = structuredClone(snapshot.components), operations = [];
            for (const operation of edit.operations) {
                strictFields(operation, ['op', 'componentId', 'type', 'enabled', 'properties']);
                const id = nativeId(operation.componentId, 'component ID');
                const found = components.findIndex(item => item.id === id);
                const current = components[found];
                const type = operation.type || current?.type;
                const definition = definitions.get(type);
                if (current && current.type !== type) throw new Error('A stable component ID cannot change type');
                if (operation.enabled !== undefined && typeof operation.enabled !== 'boolean') throw new Error('enabled must be a boolean');
                if (operation.op === 'remove' || operation.op === 'enable') {
                    if (!current) throw new Error(`Component '${id}' no longer exists`);
                    if (operation.properties !== undefined || operation.type !== undefined) throw new Error('Remove/enable operations accept only an ID and enabled state');
                    if (operation.op === 'remove') components.splice(found, 1);
                    else {
                        if (!definition?.targets.includes(target.kind)) throw new Error(`Component '${type}' is not registered for this target`);
                        if (operation.enabled === undefined) throw new Error('Choose an enabled state');
                        current.enabled = operation.enabled;
                    }
                    operations.push({ op: operation.op, componentId: id, ...(operation.op === 'enable' ? { enabled: operation.enabled } : {}) });
                    continue;
                }
                if (operation.op !== 'upsert') throw new Error('Unsupported native component operation');
                if (!definition?.targets.includes(target.kind)) throw new Error(`Component '${type || id}' is not registered for this target`);
                const updates = operation.properties || {};
                validateNativeProperties(definition, updates);
                const component = { id, type, version: definition.version,
                    enabled: operation.enabled ?? current?.enabled ?? true,
                    properties: { ...structuredClone(definition.defaultProperties || {}), ...current?.properties, ...updates } };
                await this._prepareNativeComponentAssets(component, current ? Object.keys(updates) : null);
                const errors = api.validateComponent(component, target.kind);
                if (errors.length) throw new Error(errors.map(error => `${error.path}: ${error.message}`).join('; '));
                if (!current && !definition.allowMultiple && components.some(item => item.type === type)) throw new Error(`${type} already exists; reuse its component ID`);
                if (current) {
                    components[found] = component;
                    if (Object.keys(updates).length) operations.push({ op: 'set-properties', componentId: id,
                        updates: Object.fromEntries(Object.keys(updates).map(key => [key, component.properties[key]])) });
                    if (operation.enabled !== undefined) operations.push({ op: 'enable', componentId: id, enabled: operation.enabled });
                } else {
                    components.push(component);
                    operations.push({ op: 'add', id, type, properties: component.properties, enabled: component.enabled });
                }
            }
            candidates.set(host.key, components);
            prepared.push({ entityId: host.key, target, before: snapshot, components, operations });
        }
        if (this.ctx !== ctx || ctx?.signal?.aborted || this.disposed || this.sessionOwnerKey !== owner ||
            this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey !== owner ||
            this.grid.modules.get('core.components')?.api !== api || this.grid.modules.get('core.spaces')?.api !== spaces ||
            JSON.stringify([spaces?.getContext?.(), spaces?.getActiveLayer?.()]) !== world ||
            !this._nativeDefinitionsCurrent(definitions) || !this._nativeHostsEditable(prepared) ||
            prepared.some(edit => api.getComponentRevision(edit.target) !== edit.before.revision)) throw new Error('The authoring context or a target revision changed during preparation');
        this._assertNativeComponentIds(candidates);
        const diagnostics = this._nativeBatchDiagnostics(candidates, definitions, { editable: true });
        if (diagnostics.length) throw new Error(diagnostics.slice(0, 8).map(item => `${item.path}: ${item.message}`).join('; '));
        if (args.dryRun) return { result: { valid: true, dryRun: true, objects: prepared.length, operations: operationCount, diagnostics }, summary: 'Validated native component edits without changing the world' };
        const ui = this.grid.modules.get('core.ui')?.api;
        const registerKey = ui?.registerWorldUndo ? 'registerWorldUndo' : 'registerUndo';
        const registerUndo = ui?.[registerKey];
        if (typeof registerUndo !== 'function') throw new Error('Native component undo is unavailable');
        const current = () => this.ctx === ctx && !this.disposed && !ctx?.signal?.aborted && this.sessionOwnerKey === owner &&
            this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey === owner &&
            this.grid.modules.get('core.components')?.api === api && this.grid.modules.get('core.spaces')?.api === spaces &&
            this.grid.modules.get('core.ui')?.api === ui && ui[registerKey] === registerUndo &&
            JSON.stringify([spaces?.getContext?.(), spaces?.getActiveLayer?.()]) === world &&
            this._assertNativeComponentIds(candidates) &&
            this._nativeDefinitionsCurrent(definitions) && this._nativeHostsEditable(prepared) &&
            this._nativeBatchDiagnostics(candidates, definitions, { editable: true }).length === 0;
        const committed = [];
        try {
            for (const edit of prepared) {
                if (!current()) throw new Error('The authoring context changed');
                // Recheck links immediately before each commit, including referenced objects outside this batch.
                if (this._nativeLinkDiagnostics(edit.entityId, edit.components, candidates, definitions, { editable: true }).length) throw new Error('A native action target changed; inspect it again');
                edit.after = edit.operations.length ? await api.applyComponentTransaction(edit.target, edit.operations, {
                    expectedRevision: edit.before.revision, signal: ctx?.signal, isCurrent: current
                }) : edit.before;
                committed.push(edit);
            }
            const revisions = new Map(prepared.map(edit => [edit.entityId, edit.after.revision]));
            const restore = async side => {
                const liveApi = this.grid.modules.get('core.components')?.api;
                const liveSpaces = this.grid.modules.get('core.spaces')?.api;
                const historyWorld = world;
                const snapshots = new Map(prepared.map(edit => [edit.entityId, edit[side].components]));
                const historyCurrent = () => this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey === owner &&
                    this.grid.modules.get('core.components')?.api === liveApi && this.grid.modules.get('core.spaces')?.api === liveSpaces &&
                    JSON.stringify([liveSpaces?.getContext?.(), liveSpaces?.getActiveLayer?.()]) === historyWorld &&
                    this._assertNativeComponentIds(snapshots) && this._nativeHostsEditable(prepared) &&
                    this._nativeBatchDiagnostics(snapshots, this._nativeDefinitions(), { editable: true }).length === 0;
                if (!historyCurrent()) throw new Error('Component history context changed');
                for (const edit of prepared) {
                    if (this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey !== owner) throw new Error('The active profile changed');
                    this._nativeHost(edit.entityId, { editable: true });
                    if (liveApi.getComponentRevision(edit.target) !== revisions.get(edit.entityId)) throw new Error('Component history conflicts with a newer edit');
                }
                const restored = [];
                try {
                    for (const edit of prepared) {
                        if (!await liveApi.restoreComponentsSnapshot(edit.target, edit[side].components, {
                            expectedRevision: revisions.get(edit.entityId), isCurrent: historyCurrent
                        })) throw new Error('Component history was rejected');
                        revisions.set(edit.entityId, liveApi.getComponentRevision(edit.target));
                        restored.push(edit);
                    }
                } catch (error) {
                    const failures = [];
                    for (const edit of restored.reverse()) {
                        try {
                            if (this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey !== owner ||
                                this.grid.modules.get('core.components')?.api !== liveApi || this.grid.modules.get('core.spaces')?.api !== liveSpaces ||
                                JSON.stringify([liveSpaces?.getContext?.(), liveSpaces?.getActiveLayer?.()]) !== historyWorld) throw new Error('Component history context changed');
                            this._assertNativeComponentIds(new Map([[edit.entityId, edit[side === 'before' ? 'after' : 'before'].components]]));
                            if (!await liveApi.restoreComponentsSnapshot(edit.target, edit[side === 'before' ? 'after' : 'before'].components, { expectedRevision: revisions.get(edit.entityId) })) throw new Error('History rollback was rejected');
                            revisions.set(edit.entityId, liveApi.getComponentRevision(edit.target));
                        } catch { failures.push(edit.entityId); }
                    }
                    throw new Error(`${error.message}${failures.length ? `; history rollback could not restore ${failures.join(', ')}` : ''}`);
                }
            };
            if (!current()) throw new Error('The authoring context changed before undo registration');
            if (registerUndo.call(ui, { label: 'DEV edit native components', undo: () => restore('before'), redo: () => restore('after') }, { entityIds: prepared.filter(e => e.target.kind === 'object').map(e => e.target.id), space: prepared.some(e => e.target.kind === 'space') }) !== true) {
                throw new Error('Native component undo registration was rejected');
            }
        } catch (error) {
            const failures = [];
            for (const edit of [...committed].reverse()) {
                try {
                    if (this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey !== owner ||
                        JSON.stringify([this.grid.modules.get('core.spaces')?.api?.getContext?.(), this.grid.modules.get('core.spaces')?.api?.getActiveLayer?.()]) !== world) throw new Error('The authoring context changed');
                    const rollbackUi = this.grid.modules.get('core.ui')?.api;
                    if (edit.target.kind === 'space' || rollbackUi?.inspectActiveWorld) this._nativeHost(edit.entityId, { editable: true });
                    else {
                        const entity = this.grid.modules.get('core.entities')?.api?.get?.(edit.entityId);
                        const liveSpaces = this.grid.modules.get('core.spaces')?.api;
                        if (!entity || !liveSpaces?.getActiveEntityIds?.()?.has(edit.entityId) ||
                            this.grid.modules.get('core.permissions')?.api?.can?.('entity:modify', {
                                layerId: liveSpaces.getActiveLayer(), targetOwnerId: entity.data?.owner,
                                targetAccess: entity.data?.mutationAccess
                            }) !== true) throw new Error('Rollback authority is unavailable');
                    }
                    this._assertNativeComponentIds(new Map([[edit.entityId, edit.before.components]]));
                    const rollbackApi = this.grid.modules.get('core.components')?.api;
                    if (!await rollbackApi?.restoreComponentsSnapshot(edit.target, edit.before.components, { expectedRevision: edit.after.revision })) throw new Error('Rollback was rejected');
                } catch { failures.push(edit.entityId); }
            }
            throw new Error(`${error.message}${failures.length ? `; rollback could not restore ${failures.join(', ')}; inspect these objects` : ''}`);
        }

        return { result: { objects: prepared.map(edit => ({ target: edit.target,
            ...(edit.target.kind === 'object' ? { entityId: edit.entityId } : {}), revision: edit.after.revision,
            componentIds: edit.after.components.map(component => component.id).slice(0, 128) })), diagnostics },
            summary: `Updated native components on ${prepared.length} object(s)` };
    },

    async _configureAuthoringComponent(entityId, args) {
        const owner = this.sessionOwnerKey;
        strictFields(args, ['entityId', 'type', 'componentId', 'properties', 'enabled', 'toggleLabel']);
        const fields = COMPONENT_FIELDS[args.type];
        if (!fields) throw new Error('Only material-surface and light components are supported');
        strictFields(args.properties, Object.keys(fields));
        for (const [key, value] of Object.entries(args.properties)) {
            const rule = fields[key];
            const valid = rule === 'color' ? typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value)
                : rule === 'boolean' ? typeof value === 'boolean'
                : typeof rule[0] === 'number' ? typeof value === 'number' && Number.isFinite(value) && value >= rule[0] && value <= rule[1]
                : rule.includes(value);
            if (!valid) throw new Error(`Invalid ${key}`);
        }
        if (args.enabled !== undefined && typeof args.enabled !== 'boolean') throw new Error('Invalid enabled flag');
        if (args.toggleLabel !== undefined && (typeof args.toggleLabel !== 'string' || !args.toggleLabel.trim() || args.toggleLabel.length > 120)) throw new Error('Invalid interaction label');
        const grid = this.grid;
        const ui = grid.modules.get('core.ui')?.api;
        const active = ui?.inspectActiveWorld?.({ entityId, limit: 1 })?.entities?.find(e => e.id === entityId);
        if (!active?.canModify) throw new Error('Choose an editable active object');
        const api = grid.modules.get('core.components')?.api;
        const target = { kind: 'object', id: entityId };
        const before = api?.getComponentsWithRevision?.(target);
        if (!before || !api.applyComponentTransaction || !ui.registerUndo) throw new Error('Component authoring is unavailable');
        const selected = args.componentId ? before.components.find(c => c.id === args.componentId)
            : args.type === 'material-surface' ? before.components.find(c => c.type === args.type) : null;
        if (args.componentId && (!selected || selected.type !== args.type)) throw new Error('That component does not match the requested type');
        const componentId = selected?.id || crypto.randomUUID();
        const properties = { ...args.properties };
        if (args.type === 'material-surface') {
            // Explicit colors should visibly take effect. Selecting a natural
            // preset without colors opts back into its bundled palette.
            if (!('shaderUsePresetPalette' in properties)) {
                if ('shaderColorA' in properties || 'shaderColorB' in properties) properties.shaderUsePresetPalette = false;
                else if (['stone', 'dirt', 'grass', 'water', 'wood', 'floorboards'].includes(properties.shaderPreset)) properties.shaderUsePresetPalette = true;
            }
            if ('tint' in properties) properties.overrideBaseColor = true;
            if ('emissive' in properties || 'emissiveIntensity' in properties) properties.overrideEmissive = true;
            if ('roughness' in properties) properties.overrideRoughness = true;
            if ('metalness' in properties) properties.overrideMetalness = true;
        }
        const operations = selected ? [
            ...(Object.keys(properties).length ? [{ op: 'set-properties', componentId, updates: properties }] : []),
            ...(args.enabled === undefined ? [] : [{ op: 'enable', componentId, enabled: args.enabled }])
        ] : [{ op: 'add', type: args.type, id: componentId, properties, enabled: args.enabled !== false }];
        let interactionId = null;
        if (args.toggleLabel !== undefined) {
            const existing = before.components.find(component => component.type === 'trigger' &&
                component.properties?.event === 'interact' && component.properties?.actions?.length === 1 &&
                component.properties.actions[0].type === 'toggle-component' &&
                component.properties.actions[0].target?.componentId === componentId &&
                (!component.properties.actions[0].target.objectId || component.properties.actions[0].target.objectId === entityId));
            interactionId = existing?.id || crypto.randomUUID();
            const triggerProperties = {
                event: 'interact', audience: 'owner', prompt: args.toggleLabel,
                actions: [{ type: 'toggle-component', target: { kind: 'component', componentId } }]
            };
            operations.push(existing
                ? { op: 'set-properties', componentId: interactionId, updates: { prompt: args.toggleLabel } }
                : { op: 'add', type: 'trigger', id: interactionId, properties: triggerProperties });
        }
        if (!operations.length) throw new Error('Choose properties or an enabled state to change');
        const after = await api.applyComponentTransaction(target, operations, {
            expectedRevision: before.revision, signal: this.ctx?.signal,
            isCurrent: () => !this.disposed && grid.modules.get('core.components')?.api === api &&
                grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey === owner &&
                grid.modules.get('core.ui')?.api?.inspectActiveWorld?.({ entityId, limit: 1 })?.entities?.some(e => e.id === entityId && e.canModify) === true
        });
        let expected = after.revision;
        const restore = async (components) => {
            const currentUi = grid.modules.get('core.ui')?.api;
            if (!currentUi?.inspectActiveWorld?.({ entityId, limit: 1 })?.entities?.some(e => e.id === entityId && e.canModify)) throw new Error('Object is no longer editable in the active world');
            const currentApi = grid.modules.get('core.components')?.api;
            if (!await currentApi?.restoreComponentsSnapshot?.(target, components, { expectedRevision: expected })) throw new Error('Component history was rejected');
            expected = currentApi.getComponentRevision(target);
        };
        (ui.registerWorldUndo || ui.registerUndo).call(ui, { label: 'DEV configure component',
            undo: () => restore(before.components), redo: () => restore(after.components) }, { entityIds: [entityId] });
        // Read back only the public allowlist, never asset references or scripts.
        const configured = after.components.find(c => c.id === componentId);
        return { result: { componentId, interactionId, type: args.type, enabled: configured.enabled !== false,
            properties: Object.fromEntries(Object.keys(fields).filter(k => configured.properties[k] !== undefined).map(k => [k, configured.properties[k]])) },
            summary: `Configured ${args.type}${interactionId ? ' with an owner-only toggle interaction' : ''}` };
    },

    _validateSpaceTool(tool, args) {
        if (this.disposed || this.ctx?.signal?.aborted) throw new Error('DEV is no longer active');
        if (!SPACE_TOOLS.has(tool)) throw new Error('Unsupported Grid space action');
        if (!args || typeof args !== 'object' || Array.isArray(args)) {
            throw new Error('Invalid Grid space-action arguments');
        }
        const currentOwner = this.grid.modules.get('core.users')?.api
            ?.getCurrentUser?.()?.publicKey || null;
        if (!currentOwner || !this.sessionOwnerKey || currentOwner !== this.sessionOwnerKey) {
            throw new Error('The active Grid profile no longer owns this DEV session');
        }
        return currentOwner;
    },

    async _executeSpaceTool(tool, args = {}, guard = null) {
        this._validateSpaceTool(tool, args);
        const readOnly = ['grid_observe_space', 'grid_inspect_modules', 'grid_component_catalog',
            'grid_inspect_components', 'grid_capture_scene', 'grid_capture_avatar_pov', 'grid_inspect_object_properties',
            'grid_frame_entities'].includes(tool) ||
            tool === 'grid_edit_components' && args?.dryRun === true ||
            tool === 'grid_assets' && ['list', 'get'].includes(args?.action) ||
            tool === 'grid_avatar_animations' && args?.action === 'list' ||
            tool === 'grid_prefabs' && args?.action === 'list' ||
            tool === 'grid_duplicate_entities' && args?.action === 'inspect';
        if (readOnly || tool === 'grid_history') return this._executeSpaceToolNow(tool, args);
        const ui = this.grid.modules.get('core.ui')?.api;
        // The lease spans awaits and rollback, and also excludes native undo.
        // History acquires its own busy guard; it must not nest this lease.
        if (typeof ui?.runWorldMutation !== 'function') {
            throw new Error('Update the running core.ui to enable guarded world actions');
        }
        return ui.runWorldMutation(() => {
            guard?.signal.throwIfAborted();
            return this._executeSpaceToolNow(tool, args, guard);
        });
    },

    async _executeSpaceToolNow(tool, args = {}, directGuard = null) {
        const currentOwner = this._validateSpaceTool(tool, args);
        if (tool === 'grid_avatar_animations') return await this._avatarAnimationsTool(args);
        if (tool === 'grid_assets') return await this._nativeAssetsTool(args);
        if (tool === 'grid_component_action') return await this._nativeComponentAction(args);
        if (tool === 'grid_component_catalog') {
            strictFields(args, ['type', 'targetKind', 'after', 'limit', 'property']);
            if (args.type !== undefined) nativeId(args.type, 'component type');
            if (args.after !== undefined) nativeId(args.after, 'component cursor');
            if (args.property !== undefined) nativeId(args.property, 'property name');
            if (args.targetKind !== undefined && !['object', 'space'].includes(args.targetKind)) throw new Error('Choose object or space targetKind');
            const definitions = this._nativeDefinitions(args.targetKind || null);
            if (args.type && !definitions.has(args.type)) throw new Error('That component type is not registered for this target');
            const limit = args.limit ?? 50;
            if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new Error('Choose 1–50 component types per page');
            const rows = [...definitions.values()].filter(definition => (!args.type || definition.type === args.type) &&
                (!args.after || definition.type.localeCompare(args.after) > 0)).sort((a, b) => a.type.localeCompare(b.type));
            return { result: {
                authoringVersion: NATIVE_AUTHORING_VERSION,
                policy: 'Edit any registered object or space component, including external module components, through its live schema. Use assets from grid_assets. Create external modules only when explicitly requested.',
                targetKinds: ['object', 'space'],
                primitiveLimits: { minimumScale: 0.001, maximumScale: 50, batchSize: 32, group: true },
                editLimits: { targets: 16, operationsPerTarget: 32, totalOperations: 128, maxBytes: 65536 },
                prefabs: typeof this.grid.modules.get('core.inventory')?.api?.createPrefab === 'function',
                guardedPrefabCapture: this.grid.modules.get('core.inventory')?.api?.supportsGuardedPrefabCapture === true,
                authorizedPrefabCapture: this.grid.modules.get('core.inventory')?.api?.supportsAuthorizedPrefabCapture === true,
                guardedPrefabPlacement: this.grid.modules.get('core.inventory')?.api?.supportsGuardedPrefabPlacement === true,
                totalTypes: args.type ? 1 : definitions.size,
                truncated: rows.length > limit, nextCursor: rows.length > limit ? rows[limit - 1].type : null,
                types: rows.slice(0, limit).map(definition => {
                    const metadata = { type: definition.type, name: definition.displayName, version: definition.version,
                        targets: definition.targets, authorable: true, allowMultiple: definition.allowMultiple === true };
                    if (args.type) {
                        const schema = nativePropertySchema(definition);
                        if (args.property && !(args.property in schema)) throw new Error('That property is not declared by this component');
                        try {
                            Object.assign(metadata, { properties: nativeMetadata(args.property ? { [args.property]: schema[args.property] } : schema),
                                defaults: nativePublicProperties({ type: definition.type, version: definition.version,
                                    properties: definition.defaultProperties || {} }, definition, args.property, this.grid.modules.get('core.components')?.api) });
                        } catch { metadata.propertyKeys = Object.keys(schema); metadata.schemaUnavailable = 'Schema exceeds the bounded reply; inspect one property at a time'; }
                        metadata.actions = Object.keys(definition.actions || {});
                        metadata.actionDetails = Object.fromEntries(Object.entries(definition.actions || {}).map(([name, action]) => [name,
                            nativeMetadata({ name: action.displayName || name, description: action.description || '',
                                argumentSchema: action.argumentSchema || action.inputSchema || null })]));
                        if (definition.type === 'rigid-body') metadata.actionArguments = PHYSICS_ACTION_ARGUMENTS;
                    }
                    return metadata;
                })
            }, summary: 'Inspected registered object and space component authoring capabilities' };
        }
        if (tool === 'grid_inspect_components') {
            strictFields(args, ['entityId', 'entityIds', 'target', 'componentId', 'property', 'after', 'limit']);
            if (args.entityIds !== undefined) {
                if (args.entityId !== undefined || args.target !== undefined || args.componentId !== undefined || args.property !== undefined || args.after !== undefined || args.limit !== undefined || !Array.isArray(args.entityIds) ||
                    !args.entityIds.length || args.entityIds.length > 16 || new Set(args.entityIds).size !== args.entityIds.length) throw new Error('Choose either one target or 1–16 distinct entityIds');
                return { result: { objects: args.entityIds.map(entityId => {
                    const { snapshot } = this._nativeTarget(entityId);
                    return { entityId, revision: snapshot.revision, totalComponents: snapshot.components.length,
                        components: snapshot.components.slice(0, 8).map(component => ({ id: String(component?.id || '').slice(0, 160), type: String(component?.type || '').slice(0, 80), enabled: component?.enabled !== false })),
                        truncated: snapshot.components.length > 8 };
                }) }, summary: `Inspected component revisions on ${args.entityIds.length} objects` };
            }
            const { api, snapshot, target, key } = this._nativeToolTarget(args);
            const definitions = this._nativeDefinitions();
            if (args.after !== undefined) nativeId(args.after, 'component cursor');
            if (args.componentId !== undefined) nativeId(args.componentId, 'component ID');
            if (args.property !== undefined) nativeId(args.property, 'property name');
            const limit = args.limit ?? 16;
            if (!Number.isSafeInteger(limit) || limit < 1 || limit > 16) throw new Error('Choose 1–16 components per page');
            const remaining = snapshot.components.filter(component => (!args.componentId || component.id === args.componentId) &&
                (!args.after || component.id.localeCompare(args.after) > 0)).sort((a, b) => a.id.localeCompare(b.id));
            const components = remaining.slice(0, limit).map(component => {
                const record = nativeComponentRecord(component, definitions.get(component.type), args.property, api);
                const status = api.getComponentStatus?.(target, component.id);
                if (status) record.status = { state: String(status.state || '').slice(0, 80), message: String(status.message || '').slice(0, 512) };
                return record;
            });
            while (components.length > 1 && new TextEncoder().encode(JSON.stringify(components)).byteLength > 80 * 1024) components.pop();
            return { result: { target, ...(target.kind === 'object' ? { entityId: target.id } : {}), revision: snapshot.revision, total: snapshot.components.length,
                components, nextCursor: remaining.length > components.length ? components.at(-1).id : null,
                diagnostics: this._nativeBatchDiagnostics(new Map([[key, snapshot.components]]), definitions).slice(0, 16) },
                summary: `Inspected components on ${target.kind} ${target.id}` };
        }
        if (tool === 'grid_edit_components') return await this._editNativeComponents(args);
        if (tool === 'grid_prefabs') {
            strictFields(args, ['action', 'entityId', 'prefabId', 'name', 'position']);
            const api = this.grid.modules.get('core.inventory')?.api;
            if (!api?.listPrefabs) throw new Error('Native Prefabs are unavailable in this core');
            const metadata = prefab => ({ id: prefab.id, name: prefab.name,
                objects: prefab.nodes?.length || 1, externalReferences: prefab.externalReferences?.length || 0 });
            if (args.action === 'list') return { result: { prefabs: api.listPrefabs().slice(0, 100).map(metadata) }, summary: 'Listed native Prefabs' };
            const ctx = this.ctx;
            const spaces = this.grid.modules.get('core.spaces')?.api;
            const world = JSON.stringify([spaces?.getContext?.(), spaces?.getActiveLayer?.()]);
            const isCurrent = () => this.ctx === ctx && !this.disposed && !ctx?.signal?.aborted &&
                this.grid.modules.get('core.inventory')?.api === api && this.grid.modules.get('core.spaces')?.api === spaces &&
                this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey === currentOwner &&
                JSON.stringify([spaces?.getContext?.(), spaces?.getActiveLayer?.()]) === world;
            if (args.action === 'capture') {
                if (api.supportsGuardedPrefabCapture !== true || api.supportsAuthorizedPrefabCapture !== true) throw new Error('Safe native Prefab capture requires a core update');
                this._nativeTarget(args.entityId, { editable: true });
                if (typeof args.name !== 'string' || !args.name.trim() || args.name.length > 80) throw new Error('Choose a Prefab name of 1–80 characters');
                const prefab = await api.createPrefab(args.entityId, args.name, { signal: ctx?.signal,
                    isCurrent: () => isCurrent() && this.grid.modules.get('core.ui')?.api?.inspectActiveWorld?.({ entityId: args.entityId, limit: 1 })?.entities?.some(item => item.id === args.entityId && item.canModify) === true });
                if (!prefab) throw new Error('Grid could not capture this assembly');
                return { result: metadata(prefab), summary: `Captured native Prefab: ${prefab.name}` };
            }
            if (args.action === 'place') {
                if (api.supportsGuardedPrefabPlacement !== true) throw new Error('Safe native Prefab placement requires a core update');
                nativeId(args.prefabId, 'Prefab ID');
                const position = finiteVector(args.position);
                if (!position) throw new Error('Choose an explicit placement position');
                const prefab = api.listPrefabs().find(item => item.id === args.prefabId);
                if (!prefab) throw new Error('That Prefab is unavailable');
                const root = await api.instantiatePrefab(args.prefabId, position, { signal: ctx?.signal, isCurrent });
                if (!root) throw new Error('Grid could not place this Prefab');
                return { result: { ...metadata(prefab), entityId: root.id }, summary: `Placed native Prefab: ${prefab.name}` };
            }
            throw new Error('Choose list, capture or place');
        }
        if (tool === 'grid_inspect_modules') {
            if (Object.keys(args).some((key) => !['moduleId', 'after'].includes(key)) ||
                Object.values(args).some((value) => typeof value !== 'string' ||
                    !value.trim() || value.length > 160)) {
                throw new Error('Invalid module inspection arguments');
            }
            const list = this.grid.modules.list?.();
            if (!Array.isArray(list)) throw new Error('Grid module inspection is unavailable');
            const matching = args.moduleId === undefined ? list
                : list.filter((entry) => entry.id === args.moduleId);
            const remaining = matching.filter((entry) => !args.after ||
                entry.id.localeCompare(args.after) > 0)
                .sort((left, right) => left.id.localeCompare(right.id));
            const page = remaining.slice(0, 25);
            const text = (value, max) => typeof value === 'string' ? value.slice(0, max) : null;
            return {
                result: {
                    total: matching.length,
                    truncated: remaining.length > 25,
                    nextCursor: remaining.length > 25 ? page.at(-1).id : null,
                    modules: page.map((entry) => ({
                        id: text(entry.id, 160),
                        name: text(entry.manifest?.name ?? entry.name, 120),
                        version: text(entry.manifest?.version ?? entry.version, 60),
                        state: text(entry.state, 40)
                    }))
                },
                summary: `Inspected ${page.length} of ${matching.length} Grid modules`
            };
        }

        const ui = this.grid.modules.get('core.ui')?.api;
        if (!ui) throw new Error('Grid world actions are unavailable');

        if (tool === 'grid_inspect_object_properties' || tool === 'grid_set_object_properties') {
            strictFields(args, tool === 'grid_inspect_object_properties' ? ['entityId'] : ['entityId', 'properties']);
            nativeId(args.entityId, 'object ID');
            const method = tool === 'grid_inspect_object_properties' ? 'inspectEntityProperties' : 'setEntityProperties';
            if (typeof ui[method] !== 'function') throw new Error('Update the running core to enable object Properties tools');
            const result = ui[method](args.entityId, args.properties);
            if (!result) throw new Error('That active object is unavailable or does not permit this edit');
            return { result, summary: tool === 'grid_inspect_object_properties' ? 'Inspected native object Properties' : 'Updated native object Properties' };
        }
        if (tool === 'grid_set_visibility') {
            strictFields(args, ['entityIds', 'visible']);
            if (!Array.isArray(args.entityIds) || !args.entityIds.length || args.entityIds.length > 32 || new Set(args.entityIds).size !== args.entityIds.length ||
                typeof args.visible !== 'boolean') throw new Error('Choose 1–32 objects and boolean visibility');
            args.entityIds.forEach(id => nativeId(id, 'object ID'));
            if (typeof ui.setEntitiesVisibility !== 'function') throw new Error('Update the running core to enable object visibility');
            const entities = ui.setEntitiesVisibility(args.entityIds, args.visible);
            if (!entities) throw new Error('Grid refused the visibility batch; no objects changed');
            return { result: { entities }, summary: `${args.visible ? 'Showed' : 'Hid'} ${entities.length} object(s)` };
        }
        if (tool === 'grid_duplicate_entities') {
            strictFields(args, ['action', 'entityIds', 'includeChildren', 'offset', 'expectedEntityIds']);
            if (!['inspect', 'apply'].includes(args.action) || !Array.isArray(args.entityIds) || !args.entityIds.length ||
                args.entityIds.length > 32 || new Set(args.entityIds).size !== args.entityIds.length) throw new Error('Choose a duplication action and distinct objects');
            args.entityIds.forEach(id => nativeId(id, 'object ID'));
            if (!ui.inspectDuplication || !ui.duplicateEntities) throw new Error('Update the running core to enable guarded duplication');
            const options = { ...(args.includeChildren === undefined ? {} : { includeChildren: args.includeChildren }) };
            if (args.action === 'inspect') return { result: ui.inspectDuplication(args.entityIds, options), summary: 'Inspected the full duplication plan' };
            if (!Array.isArray(args.expectedEntityIds) || !args.expectedEntityIds.length || args.expectedEntityIds.length > 32 ||
                new Set(args.expectedEntityIds).size !== args.expectedEntityIds.length) throw new Error('Repeat the inspected expectedEntityIds');
            args.expectedEntityIds.forEach(id => nativeId(id, 'expected object ID'));
            const offset = args.offset === undefined ? { x: 0.75, y: 0, z: 0.75 } : finiteVector(args.offset);
            if (!offset) throw new Error('Invalid duplication offset');
            const ctx = this.ctx;
            const entities = await ui.duplicateEntities(args.entityIds, { ...options, offset, expectedEntityIds: args.expectedEntityIds }, {
                signal: ctx?.signal, isCurrent: () => this.ctx === ctx && !this.disposed &&
                    this.grid.modules.get('core.ui')?.api === ui && this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey === currentOwner
            });
            return { result: { entities: entities.map(e => {
                const revision = this.grid.modules.get('core.components')?.api?.getComponentRevision?.({ kind: 'object', id: e.id });
                return { entityId: e.id, name: e.name, ...(typeof revision === 'string' ? { componentRevision: revision } : {}) };
            }) },
                summary: `Duplicated ${entities.length} object(s) as one undoable assembly` };
        }
        if (tool === 'grid_history') {
            strictFields(args, ['action', 'expectedEntryId', 'entityIds', 'space']);
            if (!['inspect', 'undo', 'redo'].includes(args.action)) throw new Error('Choose inspect, undo or redo');
            if (!ui.inspectWorldHistory || !ui.applyWorldHistory) throw new Error('Update the running core to enable guarded history');
            if (args.action === 'inspect') return { result: ui.inspectWorldHistory(), summary: 'Inspected native world history' };
            nativeId(args.expectedEntryId, 'history entry ID');
            if (!Array.isArray(args.entityIds) || args.entityIds.length > 64 || new Set(args.entityIds).size !== args.entityIds.length ||
                args.space !== undefined && typeof args.space !== 'boolean') throw new Error('Repeat the inspected history targets');
            args.entityIds.forEach(id => nativeId(id, 'history object ID'));
            const result = await ui.applyWorldHistory(args.action, args.expectedEntryId, args.entityIds, args.space === true);
            return { result, summary: `Applied native world ${args.action}` };
        }

        if (tool === 'grid_set_movement_locked') {
            strictFields(args, ['entityIds', 'locked']);
            if (!Array.isArray(args.entityIds) || !args.entityIds.length || args.entityIds.length > 32 ||
                args.entityIds.some(id => typeof id !== 'string' || !id.trim() || id.length > 160) ||
                new Set(args.entityIds).size !== args.entityIds.length || typeof args.locked !== 'boolean') {
                throw new Error('Choose 1–32 distinct active objects and a boolean movement lock');
            }
            if (typeof ui.setEntitiesMovementLocked !== 'function') {
                throw new Error('The running core.ui does not expose setEntitiesMovementLocked; update the core to enable movement locks');
            }
            const entities = ui.setEntitiesMovementLocked(args.entityIds, args.locked, 'DEV movement lock');
            if (!entities) throw new Error('Grid did not allow the movement-lock batch; no objects changed');
            return { result: { entities: entities.map(entity => ({ entityId: entity.id, movementLocked: entity.movementLocked })) },
                summary: `${args.locked ? 'Locked' : 'Unlocked'} movement on ${entities.length} object(s)` };
        }

        if (tool === 'grid_observe_space') {
            const options = { limit: 25 };
            if (Object.keys(args).some((key) => !['query', 'entityId', 'after', 'limit'].includes(key))) {
                throw new Error('Invalid world inspection arguments');
            }
            for (const [key, max] of [['query', 120], ['entityId', 160], ['after', 512]]) {
                if (args[key] === undefined) continue;
                if (typeof args[key] !== 'string' || args[key].length > max ||
                    (key !== 'query' && !args[key].trim())) {
                    throw new Error('Invalid world inspection filter');
                }
                options[key] = args[key];
            }
            if (args.limit !== undefined) {
                if (!Number.isSafeInteger(args.limit) || args.limit < 1 || args.limit > 25) {
                    throw new Error('World inspection limit must be between 1 and 25');
                }
                options.limit = args.limit;
            }
            const world = ui.inspectActiveWorld?.(options);
            if (!world) throw new Error('The active Grid space could not be inspected');
            // Leave headroom beneath the host's 64 KiB tool-result ceiling,
            // even when public labels contain multibyte text or long owners.
            const result = { ...world, entities: [...(world.entities || [])] };
            while (result.entities.length > 1 &&
                new TextEncoder().encode(JSON.stringify(result)).byteLength > 48 * 1024) {
                result.entities.pop();
                result.truncated = true;
                result.nextCursor = result.entities.at(-1).id;
            }
            const self = this.embodimentId && ui.inspectActiveWorld?.({
                entityId: this.embodimentId, limit: 1
            })?.entities?.find((entity) => entity.id === this.embodimentId);
            return {
                result: { ...result, selfEntityId: self?.id || null, self: self ? this._avatarPose() : null },
                summary: `Observed ${result.entities.length} of ${world.matchedTotal ?? world.total ?? 0} matching Grid objects (${world.total || 0} active total)`
            };
        }

        if (tool === 'grid_move_self') {
            strictFields(args, ['position', 'offset', 'relativeTo', 'speed']);
            const self = await this._ensureEmbodiment();
            if (!self) throw new Error('Your avatar is not present. Use Summon here in AI Dev settings, in a space where you can create objects.');
            if (this.sessionOwnerKey !== currentOwner || !this._avatarCanMove(self)) throw new Error('Your avatar is no longer editable by this session');
            const position = args.position === undefined ? null : finiteVector(args.position);
            const offset = args.offset === undefined
                ? null
                : finiteVector(args.offset, { min: -50, max: 50 });
            if ((!position && !offset) || (position && offset)) {
                throw new Error('Choose either an absolute DEV position or a relative offset');
            }
            const current = vectorFromEntity(self.position);
            if (args.relativeTo !== undefined && (!offset || !['world', 'avatar'].includes(args.relativeTo))) throw new Error('relativeTo applies to offsets and must be world or avatar');
            if (args.speed !== undefined && (typeof args.speed !== 'number' || !Number.isFinite(args.speed) || args.speed < 0.1 || args.speed > 4)) throw new Error('Walking speed must be between 0.1 and 4 meters per second');
            const yaw = self.rotation?.y || 0;
            const local = args.relativeTo === 'avatar';
            const target = position || {
                x: current.x + (local ? offset.x * Math.cos(yaw) + offset.z * Math.sin(yaw) : offset.x),
                y: current.y + offset.y,
                z: current.z + (local ? -offset.x * Math.sin(yaw) + offset.z * Math.cos(yaw) : offset.z)
            };
            if (!finiteVector(target)) throw new Error('DEV cannot move outside Grid world bounds');
            if (this.avatarWalkMode) {
                if (offset && offset.y !== 0) throw new Error('Walking follows the ground; use an offset with y:0');
                const result = await this._walkAvatarTo(self, target, args.speed || AVATAR_WALK_SPEED);
                return { result, summary: result.reached ? 'Avatar reached the walk target' : 'Avatar stopped before the walk target; inspect its pose and view' };
            }
            const result = ui.transformEntity?.(self.id, { position: target }, 'move DEV');
            if (!result) throw new Error('Grid did not allow DEV to move there');
            return {
                result: { entity: result, ...this._avatarPose(self), reached: true },
                summary: `Moved DEV to ${target.x.toFixed(2)}, ${target.y.toFixed(2)}, ${target.z.toFixed(2)}`
            };
        }

        if (tool === 'grid_look_self') {
            strictFields(args, ['yaw', 'pitch', 'lookAt']);
            const self = this._ownedEmbodiment();
            if (!self) throw new Error('Your avatar is not present. Use Summon here in AI Dev settings.');
            if (this.avatarWalk) throw new Error('Wait for the current walk before turning');
            if (args.lookAt !== undefined && (args.yaw !== undefined || args.pitch !== undefined)) throw new Error('Choose lookAt or yaw/pitch');
            let yaw = args.yaw ?? self.rotation.y, pitch = args.pitch ?? this.avatarLookPitch ?? 0;
            if (args.lookAt !== undefined) {
                const target = finiteVector(args.lookAt);
                if (!target) throw new Error('Choose a valid lookAt position');
                const eye = this._avatarViewPose(self).position;
                const dx = target.x - eye.x, dy = target.y - eye.y, dz = target.z - eye.z;
                if (Math.hypot(dx, dy, dz) < 0.001) throw new Error('The look target must differ from the eye position');
                // Turning the body moves an off-centre head too. Solve for the
                // new eye position instead of aiming from its pre-turn location.
                const currentYaw = self.rotation.y;
                const ex = eye.x - self.position.x, ez = eye.z - self.position.z;
                const side = ex * Math.cos(currentYaw) - ez * Math.sin(currentYaw);
                const forward = ex * Math.sin(currentYaw) + ez * Math.cos(currentYaw);
                const tx = target.x - self.position.x, tz = target.z - self.position.z;
                const range = Math.hypot(tx, tz);
                yaw = range > Math.abs(side) + 0.001
                    ? Math.atan2(tx, tz) - Math.asin(side / range) : Math.atan2(dx, dz);
                const nextEyeX = self.position.x + side * Math.cos(yaw) + forward * Math.sin(yaw);
                const nextEyeZ = self.position.z - side * Math.sin(yaw) + forward * Math.cos(yaw);
                pitch = Math.atan2(dy, Math.hypot(target.x - nextEyeX, target.z - nextEyeZ));
            } else if (args.yaw === undefined && args.pitch === undefined) throw new Error('Supply yaw, pitch or lookAt');
            if (!Number.isFinite(yaw) || Math.abs(yaw) > Math.PI * 2 || !Number.isFinite(pitch) || Math.abs(pitch) > Math.PI / 2) throw new Error('Look angles use radians: yaw ±2π, pitch ±π/2');
            const result = ui.transformEntity?.(self.id, { rotation: { x: 0, y: yaw, z: 0 } }, 'turn AI Dev avatar');
            if (!result) throw new Error('Grid did not allow the avatar to turn');
            this.avatarLookPitch = Math.max(-Math.PI / 2 + 0.01, Math.min(Math.PI / 2 - 0.01, pitch));
            this._setEmbodimentBusy(this.busy);
            return { result: this._avatarPose(self), summary: 'Turned the avatar and its POV' };
        }

        if (tool === 'grid_capture_avatar_pov') {
            strictFields(args, []);
            const self = this._ownedEmbodiment();
            if (!self) throw new Error('Your avatar is not present. Use Summon here in AI Dev settings.');
            const scene = this.grid.modules.get('core.scene');
            if (scene?.renderer?.xr?.isPresenting) throw new Error('Grid camera capture is unavailable during immersive XR');
            if (!scene?.api?.captureViewFrame) throw new Error('Avatar POV requires an updated Grid core');
            const view = this._avatarViewPose(self);
            // Humanoids face local +Z; Three.js cameras look down local -Z.
            const canvas = scene.api.captureViewFrame({ position: view.position,
                rotation: { x: view.pitch, y: view.yaw + Math.PI, z: 0 },
                width: 960, height: 540, fov: 75, excludeEntityId: self.id });
            return { result: sceneCaptureResult(canvas, { viewpoint: 'avatar', self: this._avatarPose(self), eye: view }),
                summary: 'Captured the avatar POV (3D scene only)' };
        }

        if (tool === 'grid_capture_scene') {
            strictFields(args, []);
            return { result: await this._inspectGrid('screenshot', {}), summary: 'Captured the 3D scene (no DOM panels)' };
        }
        if (tool === 'grid_frame_entities') {
            strictFields(args, ['entityIds']);
            if (!ui.frameEntities) throw new Error('Update Grid to enable camera framing');
            return { result: ui.frameEntities(args.entityIds), summary: 'Framed active objects with the local camera' };
        }
        if (tool === 'grid_save_space' || tool === 'grid_export_space') {
            strictFields(args, tool === 'grid_save_space' ? ['name'] : ['saveId']);
            const spaces = this.grid.modules.get('core.spaces')?.api;
            // Saves can contain private window/file records. Keep all bytes in
            // Grid; only save metadata crosses the agent boundary.
            if (tool === 'grid_save_space') {
                if (typeof args.name !== 'string' || !args.name.trim() || args.name.length > 80) throw new Error('Supply a name of 1–80 characters');
                const layer = spaces?.getActiveLayer?.();
                const context = JSON.stringify(spaces?.getContext?.());
                const saved = await spaces?.createWorldSave?.(args.name, null, {
                    signal: this.ctx?.signal,
                    isCurrent: () => !this.disposed && this.grid.modules.get('core.spaces')?.api === spaces &&
                        spaces.getActiveLayer?.() === layer && JSON.stringify(spaces.getContext?.()) === context &&
                        this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey === currentOwner
                });
                if (!saved) throw new Error('Grid could not save this space');
                return { result: { saveId: saved.id, name: saved.name }, summary: `Saved space: ${saved.name}` };
            }
            if (typeof args.saveId !== 'string' || !args.saveId || args.saveId.length > 160) throw new Error('Supply a saveId returned by grid_save_space');
            const exported = spaces?.exportWorldSave?.(args.saveId);
            if (!exported) throw new Error('That named save is unavailable');
            const file = new File([exported.text], exported.name, { type: exported.mimeType });
            if (!downloadBrowserFile(file)) throw new Error('Grid could not start the local export download');
            return { result: { name: exported.name, bytes: file.size, downloadStarted: true }, summary: 'Started local space export download' };
        }
        if (tool === 'grid_create_batch' || tool === 'grid_spawn_primitive') {
            const self = this.embodimentId && this.grid.modules.get('core.entities')?.api?.get?.(this.embodimentId);
            const base = self ? vectorFromEntity(self.position) : { x: 0, y: 1, z: 0 };
            const fallback = { x: base.x + 1.5, y: base.y, z: base.z };
            const revisionMetadata = entity => {
                const revision = this.grid.modules.get('core.components')?.api?.getComponentRevision?.({ kind: 'object', id: entity.id });
                return typeof revision === 'string' ? { componentRevision: revision } : {};
            };
            if (tool === 'grid_spawn_primitive') {
                const record = primitiveRecord(args, fallback);
                const entity = await ui.spawnEntityFromData?.(record.type, record.data, 'DEV create');
                if (!entity) throw new Error('Grid did not allow that object to be created');
                return { result: { entityId: entity.id, type: entity.type, name: record.data.name || args.primitive,
                    position: vectorFromEntity(entity.position), ...revisionMetadata(entity) }, summary: `Created ${record.data.name || args.primitive}` };
            }
            strictFields(args, ['objects']);
            if (!Array.isArray(args.objects) || !args.objects.length || args.objects.length > 32) throw new Error('Batch must contain 1–32 primitives');
            // Validate the entire batch before any mutation. Graph placement
            // supplies rollback and one undo entry, with stable IDs for redo.
            const records = args.objects.map(item => {
                if (!item?.position) throw new Error('Batch objects require explicit positions');
                const record = primitiveRecord(item, fallback);
                record.data.id = crypto.randomUUID();
                return record;
            });
            const world = JSON.stringify([this.grid.modules.get('core.spaces')?.api?.getContext?.(), this.grid.modules.get('core.spaces')?.api?.getActiveLayer?.()]);
            if (!ui.spawnEntityGraphFromData) throw new Error('Update Grid to enable batch placement');
            const entities = await ui.spawnEntityGraphFromData(records, 'DEV create batch', {
                signal: directGuard ? AbortSignal.any([this.ctx.signal, directGuard.signal]) : this.ctx?.signal,
                isCurrent: () => (!directGuard || directGuard.isCurrent()) && !this.disposed && this.grid.modules.get('core.ui')?.api === ui &&
                    this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey === currentOwner &&
                    JSON.stringify([this.grid.modules.get('core.spaces')?.api?.getContext?.(), this.grid.modules.get('core.spaces')?.api?.getActiveLayer?.()]) === world
            });
            return { result: { entities: entities.map(e => ({ entityId: e.id, name: e.data?.name, position: vectorFromEntity(e.position), ...revisionMetadata(e) })) },
                summary: `Created ${entities.length} primitives as one undoable batch` };
        }

        const entityId = typeof args.entityId === 'string'
            ? args.entityId.trim().slice(0, 160)
            : '';
        if (!entityId) throw new Error('Choose an active Grid object');

        if (tool === 'grid_set_presentation') {
            strictFields(args, ['entityId', 'properties']);
            strictFields(args.properties, PRESENTATION_KEYS);
            if (!ui.setEntityPresentation) throw new Error('Update Grid to enable presentation edits');
            const entity = ui.setEntityPresentation(entityId, args.properties);
            if (!entity) throw new Error('Grid did not allow that presentation edit');
            return { result: { entity }, summary: 'Updated appearance and motion' };
        }
        if (tool === 'grid_configure_component') {
            return await this._configureAuthoringComponent(entityId, args);
        }

        if (tool === 'grid_remove_entity') {
            if (Object.keys(args).some((key) => key !== 'entityId') || args.entityId.length > 160) {
                throw new Error('Invalid object removal arguments');
            }
            if (entityId === this.embodimentId) throw new Error('DEV cannot remove its own presence');
            if (ui.removeEntity?.(entityId, 'DEV remove') !== true) {
                throw new Error('Grid did not allow that object to be removed');
            }
            return { result: { entityId, removed: true }, summary: 'Removed the Grid object' };
        }

        if (tool === 'grid_transform_entity') {
            const patch = {};
            if (args.position !== undefined) patch.position = finiteVector(args.position);
            if (args.rotation !== undefined) {
                patch.rotation = finiteVector(args.rotation, { min: -1_000, max: 1_000 });
            }
            if (args.scale !== undefined) patch.scale = finiteVector(args.scale, { min: 0.001, max: 50 });
            if (!Object.keys(patch).length || Object.values(patch).some((value) => !value)) {
                throw new Error('Invalid object transform');
            }
            const result = ui.transformEntity?.(entityId, patch, 'DEV transform');
            if (!result) throw new Error('Grid did not allow that object to be transformed');
            return { result: { entity: result }, summary: `Transformed ${result.name || entityId}` };
        }

        if (tool === 'grid_rename_entity') {
            const name = typeof args.name === 'string' ? args.name.trim().slice(0, 120) : '';
            if (!name) throw new Error('Enter a name for the Grid object');
            const result = ui.renameEntity?.(entityId, name, 'DEV rename');
            if (!result) throw new Error('Grid did not allow that object to be renamed');
            return { result: { entity: result }, summary: `Renamed the object to ${name}` };
        }

        if (tool === 'grid_interact_entity') {
            const interacted = await ui.interactEntity?.(entityId, 'ai-dev', { waitForCompletion: true });
            if (!interacted) throw new Error('That active Grid object has no available interaction');
            return { result: { entityId, interacted: true }, summary: 'Interacted with the Grid object' };
        }

        throw new Error('Unsupported Grid space action');
    },

    async _request(type, payload = {}) {
        if (!this.socketReady || this.socket?.readyState !== WebSocket.OPEN) {
            await this._connect();
        }
        if (!this.socketReady || this.socket?.readyState !== WebSocket.OPEN) {
            throw new Error('AI Dev is not connected');
        }
        const requestId = `grid-ai-${this.nextRequestId++}`;
        return await new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(requestId);
                reject(new Error(`${type} timed out`));
            }, 45_000);
            this.pending.set(requestId, { resolve, reject, timer });
            this.socket.send(JSON.stringify({ type, requestId, payload }));
        });
    },

    async _setDelegationEnabled(enabled) {
        if (!enabled) this._setDelegationState({ enabled: false });
        if (this.delegationUpdating) return;
        const ctx = this.ctx;
        const current = () => this.ctx === ctx && !this.disposed && !ctx?.signal?.aborted;
        this.delegationUpdating = true;
        this._renderAll();
        try {
            const result = await this._request('delegation/set', { enabled });
            if (current()) this._setDelegationState(result);
        } catch (error) {
            if (current()) this._notify(error.message);
        } finally {
            if (current()) {
                this.delegationUpdating = false;
                this._renderAll();
            }
        }
    },

    async _loadModels() {
        try {
            const result = await this._request('models/list');
            this.models = Array.isArray(result?.models) ? result.models : [];
            this._renderAll();
        } catch { /* status surface already explains unavailable host */ }
    },

    async _updateLimits(value, { quiet = false } = {}) {
        const requested = normalizeLimits(value, this.limits);
        try {
            const result = await this._request('limits/update', { limits: requested });
            this.limits = normalizeLimits(result?.limits, requested);
            this.limitsRevision += 1;
            this._dataSet(LIMITS_DATA_KEY, this.limits);
            this._renderAll();
            if (!quiet) this._notify('AI Dev limits updated');
            return this.limits;
        } catch (error) {
            if (!quiet) this._notify(error.message);
            return null;
        }
    },

    async _saveLimits(view) {
        await this._updateLimits({
            approvalTimeoutSeconds: view.approvalTimeout.value,
            turnTimeoutMinutes: view.turnTimeout.value,
            maxSpaceActionsPerTurn: view.maxSpaceActions.value,
            maxAttachmentsPerTurn: view.maxAttachments.value,
            maxAttachmentSizeMb: view.maxAttachmentSize.value
        });
    },

    _queueFiles(view, fileList) {
        if (view.disposed) return Promise.resolve();
        const task = this._addFiles(view, fileList);
        view.fileTasks.add(task);
        void task.finally(() => view.fileTasks.delete(task));
        return task;
    },

    async _resolveGridAttachmentFiles(snapshot) {
        if (snapshot?.kind === 'inventory') {
            const sources = await this.grid.modules.get('core.inventory')?.api
                ?.readFiles?.(snapshot.records || []) || [];
            if (!sources.length) {
                throw new Error('No readable file was found in that Inventory drop');
            }
            return sources.map(({ meta, blob }) => attachmentFileFromBlob(meta, blob));
        }
        if (snapshot?.kind === 'local') {
            const meta = snapshot.file;
            if (!meta?.hash) throw new Error('The local file drag payload is incomplete');
            const blob = await this.grid.modules.get('core.files')?.api
                ?.ensureBlob?.(null, meta);
            return [attachmentFileFromBlob(meta, blob)];
        }
        if (snapshot?.kind === 'world') {
            const entities = this.grid.modules.get('core.entities');
            const files = this.grid.modules.get('core.files')?.api;
            const resolved = [];
            for (const id of snapshot.entityIds || []) {
                const entity = entities?.api?.get?.(id);
                if (entity?.type !== 'core:file') continue;
                const blob = await files?.ensureBlob?.(id, entity.data);
                resolved.push(attachmentFileFromBlob(entity.data, blob));
            }
            if (!resolved.length) {
                throw new Error('No readable file was found in that space drop');
            }
            return resolved;
        }
        throw new Error('That Grid file drop is not supported');
    },

    _queueGridFiles(view, snapshot) {
        if (view.disposed) return Promise.resolve();
        const task = (async () => {
            try {
                const files = await this._resolveGridAttachmentFiles(snapshot);
                await this._addFiles(view, files);
            } catch (error) {
                this._notify(error.message);
            }
        })();
        view.fileTasks.add(task);
        void task.finally(() => view.fileTasks.delete(task));
        return task;
    },

    _disposeView(view) {
        this.presentationControls?.delete(view?.presentation);
        if (!view || view.disposePromise) return view?.disposePromise || Promise.resolve();
        view.disposed = true;
        view.transcriptResize?.disconnect();
        this.views.delete(view);
        const attachments = view.attachments.splice(0);
        const task = Promise.allSettled([
            ...(view.messageEdit ? [this._disposeView(view.messageEdit)] : []),
            ...attachments.map((attachment) =>
                this._discardAttachment(attachment.attachmentId)),
            ...view.fileTasks
        ]).then(() => undefined);
        view.disposePromise = task;
        this.viewDisposals.add(task);
        void task.finally(() => this.viewDisposals.delete(task));
        return task;
    },

    async _discardAttachment(attachmentId) {
        if (!attachmentId) return;
        try {
            await this._request('attachment/remove', { attachmentId });
        } catch {
            // Closing the socket also bounds the private session. Cleanup is best-effort
            // when the local host disappears while a window or module is being disposed.
        }
    },

    async _addFiles(view, fileList) {
        if (view.disposed) return;
        if (this.busy && !this.supportsFollowups) {
            this._notify('Wait for the active Codex turn to finish before attaching files');
            return;
        }
        const uploadedFiles = [];
        const files = [...(fileList || [])];
        const availableSlots = Math.max(
            0,
            this.limits.maxAttachmentsPerTurn - view.attachments.length - view.uploadingFiles
        );
        if (files.length > availableSlots) {
            this._notify(inputLimitMessage(files.length+view.attachments.length+view.uploadingFiles,this.limits.maxAttachmentsPerTurn,'files','Attachments'));
        }
        for (const file of files.slice(0, availableSlots)) {
            if (file.size > this.limits.maxAttachmentSizeMb * 1024 * 1024) {
                this._notify(inputLimitMessage(file.size,this.limits.maxAttachmentSizeMb*1024*1024,'bytes',file.name));
                continue;
            }
            view.uploadingFiles += 1;
            this._renderView(view);
            try {
                const uploaded = await this._request('attachment/upload', {
                    name: file.name,
                    mimeType: file.type || '',
                    size: file.size,
                    data: bytesToBase64(await file.arrayBuffer())
                });
                if (view.disposed || this.disposed) {
                    await this._discardAttachment(uploaded.attachmentId);
                } else {
                    view.attachments.push(uploaded);
                    uploadedFiles.push(uploaded);
                }
            } catch (error) {
                this._notify(`${file.name}: ${error.message}`);
            } finally {
                view.uploadingFiles -= 1;
                if (!view.disposed) this._renderView(view);
            }
        }
        return uploadedFiles;
    },

    async _removeAttachedFile(view, attachmentId) {
        const index = view.attachments.findIndex((attachment) =>
            attachment.attachmentId === attachmentId);
        if (index < 0) return;
        const [attachment] = view.attachments.splice(index, 1);
        this._renderView(view);
        try {
            await this._request('attachment/remove', { attachmentId });
        } catch (error) {
            view.attachments.splice(index, 0, attachment);
            this._renderView(view);
            this._notify(error.message);
        }
    },

    async _confirmAction(title, message, confirmLabel = 'Confirm') {
        const ctx = this.ctx;
        const confirmed = await this.grid.modules.get('core.ui')?.api?.confirm?.({
            title, message, confirmLabel, signal: ctx?.signal
        });
        return confirmed === true && !this.disposed && this.ctx === ctx && !ctx?.signal?.aborted;
    },

    _handleLargePaste(view, event) {
        const text = event.clipboardData?.getData?.('text/plain');
        if (!text || view.disposed || view.convertingPaste) return;
        const start = view.prompt.selectionStart ?? view.prompt.value.length;
        const end = view.prompt.selectionEnd ?? start;
        const remaining = view.prompt.value.slice(0,start)+view.prompt.value.slice(end);
        if (text.length < LARGE_PASTE_CHARACTERS && remaining.length+text.length <= MAX_PROMPT_CHARACTERS) return;
        event.preventDefault();
        const combined=view.prompt.value.slice(0,start)+text+view.prompt.value.slice(end);
        view.prompt.value=combined;
        view.prompt.oninput?.();
        void this._attachPastedText(view,text,remaining);
    },

    async _attachPastedText(view,text,remaining) {
        if (view.disposed || view.convertingPaste) return false;
        const original=view.prompt.value, ctx=this.ctx;
        view.convertingPaste=true;
        try {
            this.nextPasteNumber=(this.nextPasteNumber||0)+1;
            const file=new File([text],`Pasted text ${this.nextPasteNumber}.txt`,{type:'text/plain;charset=utf-8'});
            const uploaded=await this._queueFiles(view,[file]);
            if (!uploaded?.length || view.disposed || this.disposed || this.ctx!==ctx) return false;
            if (view.prompt.value===original) view.prompt.value=remaining;
            view.prompt.oninput?.();
            this._notify(`Attached pasted text (${text.length.toLocaleString('en-US')} characters) as a file.`);
            return true;
        } catch(error) { if (!view.disposed) this._notify(error.message); return false; }
        finally {view.convertingPaste=false;if (!view.disposed) this._renderView(view);}
    },

    async _archiveThread(threadId,archived) {
        const ctx=this.ctx;
        try {
            const result=await this._request('thread/archive',{threadId,archived});
            if (this.disposed || this.ctx!==ctx) return false;
            this.threads.set(threadId,{...this.threads.get(threadId),...result});
            if (archived && this.currentThreadId===threadId) this.currentThreadId=[...this.threads.values()].find(t=>!t.archived&&!t.parentThreadId)?.threadId||null;
            if (!archived) {
                this.currentThreadId=threadId;
                for (const view of this.views) this._setViewTab(view,'chat');
            }
            this._renderAll(); return true;
        } catch(error) {if (this.ctx===ctx&&!this.disposed)this._notify(error.message);return false;}
    },

    async _upgradeThread(threadId) {
        const thread=this.threads.get(threadId),ctx=this.ctx;
        if (!thread || this.upgradingThread) return;
        if (!await this._confirmAction('Upgrade conversation tools?',
            'Create a continuation with current tools and the saved transcript? The original chat stays in Archive. The agent receives recent saved context and can read earlier messages from that original. No task starts until you send a message.', 'Upgrade tools')) return;
        if (this.ctx!==ctx || this.threads.get(threadId)!==thread) return;
        this.upgradingThread=threadId;this._renderAll();
        try {
            const result=await this._request('thread/upgrade',{threadId});
            if (this.disposed||this.ctx!==ctx) return;
            this.threads.set(result.source.threadId,result.source);
            this.threads.set(result.thread.threadId,result.thread);
            this.currentThreadId=result.thread.threadId;
            for (const view of this.views) this._setViewTab(view,'chat');
        } catch(error) {if(this.ctx===ctx&&!this.disposed)this._notify(error.message);}
        finally {if(this.ctx===ctx){this.upgradingThread=null;this._renderAll();}}
    },

    _renderArchive(view) {
        if (!view.archiveList) return;
        const archived=[...this.threads.values()].filter(t=>t.archived&&!t.parentThreadId);
        if (!archived.some(t=>t.threadId===view.archiveReadingThreadId)&&view.messageEdit?.threadId!==view.archiveReadingThreadId) {
            view.archiveReadingThreadId=null;
            view.archiveSelectedThreadId=null;
        }
        const reading=!!view.archiveReadingThreadId;
        if(view.archiveReader){
            view.archiveReader.style.display=reading?'flex':'none';
            view.archiveSearch.style.display=reading?'none':'';
            view.archiveList.style.display=reading?'none':'flex';
            view.archivePanel.style.flex=reading?'0 0 auto':'1';
            if(reading){
                const rootId=view.archiveReadingThreadId;
                const threads=[this.threads.get(rootId),...this._subagents(rootId)];
                if(!threads.some(t=>t.threadId===view.archiveSelectedThreadId))view.archiveSelectedThreadId=rootId;
                const selected=this._displayThreadId(view);
                view.archiveTitle.textContent=`Archived · read only · ${this._threadTitle(selected)}`;
                const optionsSignature=JSON.stringify(threads.map(t=>[t.threadId,t.agentName,t.parentThreadId]));
                if(view.archiveAgentsSignature!==optionsSignature){
                    view.archiveAgents.replaceChildren(...threads.map(t=>new Option(t.threadId===rootId?'Conversation':t.agentName||'Agent',t.threadId)));
                    view.archiveAgentsSignature=optionsSignature;
                }
                view.archiveAgents.value=selected;
                view.archiveAgents.hidden=threads.length<2;
                setButtonEnabled(view.archiveRestore,this.status.connected===true&&!view.messageEdit);
                if(view.archiveDelete)setButtonEnabled(view.archiveDelete,this.status.connected===true&&!view.messageEdit);
                setButtonEnabled(view.archiveCopy,this.events.has(selected));
            }
        }
        if(reading)return;
        const query=(view.archiveSearch.value||'').trim().toLowerCase();
        const signature=JSON.stringify([query,view.archiveReadingThreadId,this.status.connected,
            archived.map(t=>[t.threadId,t.archivedAt,t.continuedAs,this._threadTitle(t.threadId),this.events.get(t.threadId)?.length,this.events.get(t.threadId)?.at(-1)?.sequence])]);
        if (view.archiveSignature===signature) return;
        view.archiveSignature=signature;view.archiveList.replaceChildren();
        let shown=0;
        for (const thread of archived) {
            const messages=projectTranscriptEvents(this.events.get(thread.threadId)||[]).filter(i=>i.type==='message');
            const text=messages.map(i=>`${i.role==='user'?'You':this._agentDisplayName()}: ${i.text||''}`).join('\n\n');
            const title=this._threadTitle(thread.threadId);
            if(query&&!title.toLowerCase().includes(query)&&!text.toLowerCase().includes(query))continue;
            shown++;
            const row=makeElement('section','','padding:12px;background:#171d2a;border:1px solid #30394c;border-radius:8px;');
            const heading=makeElement('div','','font-size:13px;color:#edf4ff;overflow-wrap:anywhere;');heading.textContent=title;
            const details=makeElement('div','','color:#9fa8bf;font-size:11px;margin:6px 0;');
            details.textContent=`${messages.length} saved messages · ${thread.archivedAt ? new Date(thread.archivedAt).toLocaleDateString() : 'Archived'}${thread.continuedAs ? ' · Original before tool upgrade' : ''}`;
            const controls=makeElement('div','','display:flex;gap:6px;flex-wrap:wrap;');
            const read=button('Read messages');
            read.onclick=()=>{
                if(!this.threads.get(thread.threadId)?.archived||view.disposed)return;
                view.archiveReadingThreadId=thread.threadId;
                view.archiveSelectedThreadId=thread.threadId;
                this._setViewTab(view,'archive');
                this._renderArchive(view);
                this._renderTranscript(view);
            };
            const restore=button('Restore','Unarchive and open this conversation');
            restore.onclick=()=>void this._archiveThread(thread.threadId,false);
            setButtonEnabled(restore,this.status.connected===true);
            const remove=button('Delete…','Permanently delete this archived conversation');
            remove.onclick=()=>{if(!view.disposed&&this.threads.get(thread.threadId)?.archived)void this._closeCurrentThread(thread.threadId);};
            setButtonEnabled(remove,this.status.connected===true);
            controls.append(read,restore,remove);row.append(heading,details,controls);
            view.archiveList.append(row);
        }
        if(!shown){const empty=makeElement('div','','padding:30px;text-align:center;color:#9fa8bf;');empty.textContent=query?'No archived chats match.':'No archived chats. Use × on a conversation tab to archive it.';view.archiveList.append(empty);}
    },

    async _createThread(view) {
        if(view?.messageEdit){this._notify('Save or cancel the message edit before opening another conversation');return null;}
        const mode = view?.mode?.value === 'repo' ? 'repo' : 'module';
        if (mode === 'repo' && !this.repoAvailable) {
            this._notify('Repository mode is unavailable in this Grid build');
            return null;
        }
        if (mode === 'repo' && !await this._confirmAction('Authorize repository editing?',
            'Repository mode lets Codex edit this Grid checkout inside a restricted-read workspace-write sandbox. This confirmation is signed by your active Grid profile. Continue?'
        )) return null;
        try {
            let repoProof = null;
            if (mode === 'repo') {
                const challenge = await this._request('repo/authorization/challenge');
                repoProof = await this.grid.modules.get('core.crypto')?.api?.sign?.(challenge);
                if (!repoProof?.signature || !repoProof?.signer) {
                    throw new Error('The active Grid profile could not authorize repository mode');
                }
            }
            const result = await this._request('thread/start', {
                mode,
                model: view?.model?.value || null,
                effort: view?.effort?.value || null,
                serviceTier: this._threadSettings().serviceTier || 'default',
                ...(repoProof ? { repoProof } : {})
            });
            this.threads.set(result.threadId, result);
            this.currentThreadId = result.threadId;
            for (const openView of this.views) this._setViewTab(openView,'chat');
            if (!this.events.has(result.threadId)) this.events.set(result.threadId, []);
            this._renderAll();
            return result;
        } catch (error) {
            this._notify(error.message);
            return null;
        }
    },

    _threadTitle(threadId, number = [...this.threads.keys()].indexOf(threadId) + 1) {
        const thread = this.threads.get(threadId);
        const firstMessage = this.events.get(threadId)?.find(event => event.kind === 'user-message')?.text;
        return String(thread?.title || firstMessage || `${thread?.delegated ? 'Codex task' : 'Thread'} ${number}`)
            .replace(/\s+/g, ' ').trim().slice(0, 80);
    },

    _showThreadMenu(view, threadId, x, y) {
        if (!threadId || !this.threads.has(threadId)) return false;
        const ui = this.grid.modules.get('core.ui')?.api;
        if (typeof ui?.showContextMenu !== 'function') return false;
        const ctx = this.ctx;
        const available = () => !this.disposed && !view.disposed && this.ctx === ctx
            && !ctx?.signal?.aborted && this.threads.has(threadId);
        const run = (format, copy = false) => {
            if (available()) return this._exportConversation(threadId, format, copy);
        };
        const disabled = !this.events.has(threadId);
        ui.showContextMenu(x, y, [
            { header: this._threadTitle(threadId) },
            ...(this.supportsConversations && !this.threads.get(threadId)?.parentThreadId ? (this.threads.get(threadId)?.archived
                ? [{label:'Restore conversation',action:()=>{if(available())void this._archiveThread(threadId,false);}}]
                : [{label:'Archive conversation',action:()=>{if(available())void this._archiveThread(threadId,true);}},
                    {label:'Upgrade tools',disabled:!!this.threads.get(threadId)?.parentThreadId||(this.threads.get(threadId)?.toolsetVersion||1)>=GRID_TOOLSET_VERSION,action:()=>{if(available())void this._upgradeThread(threadId);}}]) : []),
            { label: 'Copy conversation', icon: '⧉', disabled, action: () => void run('markdown', true) },
            { label: 'Download Markdown', icon: '⇩', disabled, action: () => void run('markdown') },
            { label: 'Download JSON', icon: '⇩', disabled, action: () => void run('json') },
            ...(!this.threads.get(threadId)?.parentThreadId ? [{ label:'Delete conversation permanently…', disabled:!!(this.threads.get(threadId)?.activeTurnId||this.threads.get(threadId)?.turnStarting), action:()=>{if(available())void this._closeCurrentThread(threadId);} }] : [])
        ], { source: 'ai-dev-conversation', threadId });
        return true;
    },

    async _exportConversation(threadId, format, copy = false) {
        const thread = this.threads.get(threadId);
        if (!thread || !this.events.has(threadId)) return false;
        const ctx = this.ctx;
        try {
            const exported = conversationExport({
                threadId, title: this._threadTitle(threadId),
                assistantName: thread.agentName || this._agentDisplayName(),
                events: this.events.get(threadId),
                historyTruncated: this.chatHistories?.get(threadId)?.truncated === true,
                inProgress: !!(thread.activeTurnId || thread.turnStarting || this._threadHasPendingInput(thread))
            }, format);
            if (copy) {
                if (typeof globalThis.navigator?.clipboard?.writeText !== 'function') {
                    throw new Error('Clipboard access is unavailable. Use Download Markdown instead.');
                }
                await globalThis.navigator.clipboard.writeText(exported.text);
            } else if (!downloadBrowserFile(new File([exported.text], exported.name, { type: exported.mimeType }))) {
                throw new Error('Could not start the conversation download');
            }
            if (!this.disposed && this.ctx === ctx && !ctx?.signal?.aborted) {
                this._notify(copy ? 'Conversation copied' : `Download started: ${exported.name}`);
            }
            return true;
        } catch (error) {
            if (!this.disposed && this.ctx === ctx && !ctx?.signal?.aborted) this._notify(error.message);
            return false;
        }
    },

    _renderThreadTabs(view, connected) {
        if (!view.threadTabs) return;
        const ids = [...this.threads.keys()].filter(id => !this.threads.get(id)?.parentThreadId && !this.threads.get(id)?.archived);
        if (!ids.length) ids.push('');
        for (const [id, node] of view.threadTabNodes) {
            if (!ids.includes(id)) { node.root.remove(); view.threadTabNodes.delete(id); }
        }
        ids.forEach((id, index) => {
            let node = view.threadTabNodes.get(id);
            if (!node) {
                const root = makeElement('div', '', 'display:flex;align-items:center;flex-shrink:0;border:1px solid transparent;border-radius:7px;overflow:hidden;');
                root.setAttribute('role', 'presentation');
                const tab = button('');
                tab.setAttribute('role', 'tab');
                tab.setAttribute('aria-controls', view.transcript.id);
                tab.style.cssText += ';max-width:180px;overflow:hidden;text-overflow:ellipsis;border:0;background:transparent;padding:6px 8px;';
                const remove = button('×');
                remove.style.cssText += ';border:0;background:transparent;padding:3px 7px;font-size:16px;';
                tab.onclick = () => {
                    if(view.messageEdit){this._notify('Save or cancel the message edit before switching conversations');return;}
                    this.currentThreadId = id || null;
                    if (this.threads.get(id)?.mode) view.mode.value = this.threads.get(id).mode;
                    this._renderAll();
                };
                tab.onkeydown = (event) => {
                    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
                        event.preventDefault(); event.stopPropagation();
                        const rect = tab.getBoundingClientRect();
                        this._showThreadMenu(view, id, rect.left, rect.bottom + 2);
                        return;
                    }
                    const tabs = [...view.threadTabNodes.values()].map(item => item.tab);
                    const position = tabs.indexOf(tab);
                    let target;
                    if (event.key === 'ArrowRight') target = tabs[(position + 1) % tabs.length];
                    if (event.key === 'ArrowLeft') target = tabs[(position - 1 + tabs.length) % tabs.length];
                    if (event.key === 'Home') target = tabs[0];
                    if (event.key === 'End') target = tabs.at(-1);
                    if (!target) return;
                    event.preventDefault(); event.stopPropagation();
                    target.click(); target.focus(); target.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
                };
                root.oncontextmenu = (event) => {
                    if (!id) return;
                    event.preventDefault(); event.stopPropagation();
                    this._showThreadMenu(view, id, event.clientX, event.clientY);
                };
                remove.onclick = () => void (this.supportsConversations ? this._archiveThread(id,true) : this._closeCurrentThread(id));
                root.append(tab, remove);
                view.threadTabs.append(root);
                node = { root, tab, remove };
                view.threadTabNodes.set(id, node);
            }
            const thread = this.threads.get(id);
            const title = id ? this._threadTitle(id, index + 1) : 'New conversation';
            const selected = id === (this.currentThreadId || '');
            const working = !!(thread?.activeTurnId || thread?.turnStarting || thread && this._threadHasPendingInput(thread));
            node.tab.textContent = `${working ? '● ' : ''}${title}`;
            node.tab.title = title;
            if (id) node.tab.setAttribute('aria-haspopup', 'menu');
            node.tab.setAttribute('aria-selected', String(selected));
            node.tab.tabIndex = selected ? 0 : -1;
            node.root.style.background = selected ? '#263149' : 'transparent';
            node.root.style.borderColor = selected ? '#46536d' : 'transparent';
            node.remove.hidden = !id;
            node.remove.title = working ? 'Stop this conversation before archiving it' : `${this.supportsConversations ? 'Archive' : 'Delete'} ${title}`;
            node.remove.setAttribute('aria-label', `${this.supportsConversations ? 'Archive' : 'Delete'} conversation: ${title}`);
            setButtonEnabled(node.remove, connected && !working);
            if (selected && view.visibleThreadId !== id) node.root.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
        });
        view.visibleThreadId = this.currentThreadId || '';
    },

    async _closeCurrentThread(threadId = this.currentThreadId) {
        const thread = this.threads.get(threadId);
        if (!thread || thread.activeTurnId || thread.turnStarting) return;
        if (!await this._confirmAction('Delete conversation?',
            `Delete “${this._threadTitle(threadId)}” and its saved messages? This cannot be undone.`, 'Delete')) return;
        if (this.threads.get(threadId) !== thread || thread.activeTurnId || thread.turnStarting) return;
        try {
            await this._request('thread/close', { threadId });
            for (const [id, child] of this.threads) {
                if (child.rootThreadId !== threadId) continue;
                this.threads.delete(id); this.events.delete(id); this.chatHistories?.delete(id);
            }
            this.threads.delete(threadId);
            this.events.delete(threadId);
            this.chatHistories?.delete(threadId);
            if (this.currentThreadId === threadId) this.currentThreadId = [...this.threads.values()].find(t=>!t.parentThreadId&&!t.archived)?.threadId || null;
            for (const view of this.views) view.transcriptStates?.delete(threadId);
            this._syncThreadBusy();
            this._renderAll();
        } catch (error) {
            this._notify(error.message);
        }
    },

    async _sendPrompt(view) {
        if (view.convertingPaste || view.uploadingFiles) return;
        if (view.prompt.value.trim().length > MAX_PROMPT_CHARACTERS) {
            const value = view.prompt.value;
            if (!await this._attachPastedText(view,value,'')) {
                this._notify(inputLimitMessage(value.trim().length,MAX_PROMPT_CHARACTERS)+' Attach the text as a file or shorten it.');
                return;
            }
            if (view.prompt.value !== '') return; // Keep edits made during the upload for review.
        }
        const originalValue = view.prompt.value;
        const enteredPrompt = originalValue.trim();
        const prompt = enteredPrompt || (view.attachments.length ? 'Please review the attached files.' : '');
        const followups = this.supportsFollowups === true;
        if (!prompt || (this.busy && !followups) || view.sendingPrompt || view.uploadingFiles || this.threadSettingsPending?.has(this.currentThreadId)) return;
        const ctx = this.ctx;
        const current = () => this.ctx === ctx && !this.disposed && !view.disposed && !ctx?.signal?.aborted;
        const attachmentIds = view.attachments.map(attachment => attachment.attachmentId);
        const delivery = view.deliveryMode?.value || 'steer';
        let thread = this.currentThreadId && this.threads.get(this.currentThreadId);
        view.sendingPrompt = true;
        this._renderAll();
        try {
            if (!thread || thread.mode !== view.mode.value) thread = await this._createThread(view);
            if (!thread || !current()) return;
            view.jumpBottom?.onclick();
            const submission = { threadId: thread.threadId, prompt, attachmentIds, delivery };
            // Preserve the receipt ID after an uncertain acknowledgement.
            if (JSON.stringify(view.lastSubmission?.payload) !== JSON.stringify(submission)) {
                view.lastSubmission = { payload: submission, messageId: crypto.randomUUID() };
            }
            if (!followups) thread.turnStarting = true;
            this._syncThreadBusy();
            this._renderAll();
            const result = await this._request(followups ? 'message/send' : 'turn/start', {
                ...submission, messageId: view.lastSubmission.messageId,
                model: view.model.value || null, effort: view.effort.value || null
            });
            if (!current()) return;
            if (['failed', 'cancelled'].includes(result?.delivery)) {
                view.lastSubmission = null;
                throw new Error('That message was not delivered; send it again when ready');
            }
            if (view.prompt.value === originalValue) {
                view.prompt.value = ''; view.prompt.style.height = '32px';
            }
            view.attachments = view.attachments.filter(a => !attachmentIds.includes(a.attachmentId));
            view.lastSubmission = null;
        } catch (error) {
            if (current()) this._notify(error.message);
        } finally {
            if (!followups && thread) thread.turnStarting = false;
            view.sendingPrompt = false;
            if (current()) { this._syncThreadBusy(); this._renderAll(); }
        }
    },

    async _stopTurn() {
        const selected = this.currentThreadId && this.threads.get(this.currentThreadId);
        const thread = selected && (selected.activeTurnId || selected.turnStarting || this._threadHasPendingInput(selected) || this._subagents(selected.threadId).some(child => child.activeTurnId)) ? selected
            : [...this.threads.values()].find((item) => item.activeTurnId);
        if (!thread) return;
        try {
            await this._request('turn/interrupt', { threadId: thread.threadId });
        } catch (error) {
            this._notify(error.message);
        }
    },

    async _startLogin() {
        try {
            this.loginInfo = await this._request('auth/login/start', { deviceCode: false });
            this._renderAll();
        } catch (error) {
            this._notify(error.message);
        }
    },

    _subagents(threadId = this.currentThreadId) {
        return [...this.threads.values()].filter(thread => thread.parentThreadId && thread.rootThreadId === threadId);
    },

    _displayThreadId(view) {
        if(view.messageEdit&&['chat','archive'].includes(view.activeTab))return view.messageEdit.threadId;
        if(view.activeTab==='archive'&&this.threads.get(view.archiveReadingThreadId)?.archived){
            const selected=this.threads.get(view.archiveSelectedThreadId);
            return selected?.rootThreadId===view.archiveReadingThreadId ? selected.threadId : view.archiveReadingThreadId;
        }
        return view.activeTab === 'subagents' ? view.selectedSubagents?.get(this.currentThreadId) : this.currentThreadId;
    },

    _setViewTab(view, tab) {
        if (!view) return;
        if(view.messageEdit&&tab!==view.activeTab)return;
        const children = this._subagents();
        view.activeTab = tab === 'archive' ? 'archive' : tab === 'settings' ? 'settings' : tab === 'workspace' ? 'workspace' : tab === 'subagents' && children.length ? 'subagents' : 'chat';
        const archiveActive = view.activeTab === 'archive';
        const readingArchive=archiveActive&&(!!this.threads.get(view.archiveReadingThreadId)?.archived||view.messageEdit?.threadId===view.archiveReadingThreadId);
        for(const control of [view.model,view.effort,view.fast]){
            if(control)control.style.display=archiveActive||view.messageEdit?'none':'';
        }
        if (view.archivePanel) view.archivePanel.style.display = archiveActive ? 'flex' : 'none';
        const settingsActive = view.activeTab === 'settings';
        if (view.settingsPanel) view.settingsPanel.style.display = settingsActive ? 'block' : 'none';
        view.settingsSummary?.setAttribute('aria-pressed', String(settingsActive));
        const workspaceActive = view.activeTab === 'workspace';
        const agentsActive = view.activeTab === 'subagents';
        view.conversation.style.display = workspaceActive || settingsActive || (archiveActive&&!readingArchive) ? 'none' : 'flex';
        view.workspace.style.display = workspaceActive ? 'flex' : 'none';
        if (view.threadBar) view.threadBar.style.display = readingArchive || view.messageEdit ? 'none' : 'flex';
        if (view.composer) view.composer.style.display = agentsActive || readingArchive || view.messageEdit ? 'none' : '';
        if (view.subagentBar) view.subagentBar.style.display = agentsActive ? 'flex' : 'none';
        if (view.subagentsTab) {
            view.subagentsTab.hidden = !children.length;
            const running = children.filter(child => child.activeTurnId || ['pendingInit', 'running', 'waitingApproval'].includes(child.agentStatus)).length;
            view.subagentsTab.textContent = `Sub-agents${running ? ` · ${running} active` : children.length ? ` · ${children.length}` : ''}`;
        }
        for (const [kind, control] of [['chat', view.chatTab], ['workspace', view.workspaceTab], ['subagents', view.subagentsTab], ['archive',view.archiveTab]]) {
            if (!control) continue;
            control.disabled=!!view.messageEdit;
            const selected = view.activeTab === kind;
            control.setAttribute('aria-selected', String(selected));
            control.tabIndex = selected ? 0 : -1;
            control.style.background = selected ? '#263149' : '#171b27';
        }
        view.conversation.setAttribute?.('aria-labelledby', readingArchive ? view.archiveTab.id : agentsActive ? view.subagentsTab?.id : view.chatTab.id);
        if(view.settingsSummary)view.settingsSummary.disabled=!!view.messageEdit;
        for(const control of [view.archiveBack,view.archiveOptions,view.archiveAgents]){if(control)control.disabled=!!view.messageEdit;}
        if (agentsActive) this._renderSubagents(view, children);
    },

    _renderSubagents(view, children = this._subagents()) {
        let selected = view.selectedSubagents.get(this.currentThreadId);
        if (!children.some(child => child.threadId === selected)) {
            selected = children[0]?.threadId;
            view.selectedSubagents.set(this.currentThreadId, selected);
        }
        const ids = new Set(children.map(child => child.threadId));
        for (const [id, node] of view.subagentNodes) {
            if (!ids.has(id)) { node.remove(); view.subagentNodes.delete(id); }
        }
        for (const child of children) {
            let node = view.subagentNodes.get(child.threadId);
            if (!node) {
                node = button('');
                node.setAttribute('role', 'tab');
                node.setAttribute('aria-controls', view.transcript.id);
                node.style.cssText += ';flex-shrink:0;max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
                node.onclick = () => {
                    view.selectedSubagents.set(this.currentThreadId, child.threadId);
                    this._renderSubagents(view); this._renderTranscript(view);
                };
                node.onkeydown = event => {
                    const tabs = [...view.subagentNodes.values()];
                    const index = tabs.indexOf(node);
                    const next = event.key === 'ArrowRight' ? tabs[(index + 1) % tabs.length]
                        : event.key === 'ArrowLeft' ? tabs[(index - 1 + tabs.length) % tabs.length] : null;
                    if (next) { event.preventDefault(); event.stopPropagation(); next.click(); next.focus(); }
                };
                view.subagentNodes.set(child.threadId, node);
                view.subagentTabs.append(node);
            }
            const active = child.threadId === selected;
            node.textContent = `${child.activeTurnId ? '● ' : ''}${child.agentName || 'Agent'}`;
            node.title = `${child.agentName || 'Agent'} · ${child.agentStatus || 'pending'}`;
            node.setAttribute('aria-selected', String(active));
            node.tabIndex = active ? 0 : -1;
            node.style.background = active ? '#263149' : '#171b27';
        }
        const child = this.threads.get(selected);
        const parent = this.threads.get(child?.parentThreadId);
        const status = { pendingInit: 'Starting', running: 'Working', waitingApproval: 'Approval needed', completed: 'Completed', interrupted: 'Stopped', errored: 'Failed', shutdown: 'Closed', notFound: 'Unavailable', unavailable: 'Updates unavailable' }[child?.agentStatus] || 'Waiting';
        view.subagentDetails.textContent = [
            `${status}${child?.agentRole ? ` · ${child.agentRole}` : ''}${child?.model ? ` · ${child.model}` : ''}`,
            parent?.parentThreadId ? `Delegated by ${parent.agentName || 'Agent'}` : '', child?.agentTask || ''
        ].filter(Boolean).join('\n');
        setButtonEnabled(view.subagentStop, this.status.connected && !!child?.activeTurnId);
    },

    async _refreshWorkspaceFiles() {
        if (this.workspaceRefreshing) return this.workspaceFiles;
        this.workspaceRefreshing = true;
        this._renderAll();
        try {
            const result = await this._request('workspace/list');
            const files = [];
            for (const candidate of result?.files || []) {
                const normalized = normalizedWorkspaceFile(candidate);
                if (normalized) files.push(normalized);
            }
            files.sort((left, right) => left.path.localeCompare(right.path));
            const selectedPath = this.workspaceSelectedPath;
            this.workspaceFiles = files;
            this.workspaceFilesTruncated = result?.truncated === true;
            this.workspaceFileCache.clear();
            this.workspaceFileCacheBytes = 0;
            this.workspacePreview = null;
            this.workspaceSelectedPath = files.some((file) => file.path === selectedPath)
                ? selectedPath
                : files.find((file) => file.path === 'module.js')?.path
                    || files[0]?.path
                    || null;
            if (this.workspaceSelectedPath) {
                await this._selectWorkspaceFile(this.workspaceSelectedPath, { quiet: true });
            }
            return files;
        } catch (error) {
            this._notify(error.message);
            return [];
        } finally {
            this.workspaceRefreshing = false;
            this._renderAll();
        }
    },

    async _selectWorkspaceFile(path, { quiet = false, fresh = false } = {}) {
        const safePath = safeWorkspacePath(path);
        const record = this.workspaceFiles.find((file) => file.path === safePath);
        if (!record) {
            if (!quiet) this._notify('Choose a file from the current AI Dev workspace');
            return null;
        }
        this.workspaceSelectedPath = record.path;
        if (!fresh && this.workspaceFileCache.has(record.path)) {
            const cached = this.workspaceFileCache.get(record.path);
            // Refresh insertion order so the cache behaves as a small LRU.
            this.workspaceFileCache.delete(record.path);
            this.workspaceFileCache.set(record.path, cached);
            this.workspacePreview = cached;
            this._renderAll();
            return this.workspacePreview;
        }
        if (record.size > MAX_WORKSPACE_FILE_BYTES) {
            this.workspacePreview = {
                record,
                error: `This file exceeds the ${formatBytes(MAX_WORKSPACE_FILE_BYTES)} download limit.`
            };
            this._renderAll();
            return null;
        }

        this.workspaceLoadingPath = record.path;
        this.workspacePreview = { record, loading: true };
        this._renderAll();
        try {
            const result = await this._request('workspace/read', { path: record.path });
            if (safeWorkspacePath(result?.path || record.path) !== record.path) {
                throw new Error('Workspace returned a different file than the one selected');
            }
            const file = materializeWorkspaceFile(record, result);
            const preview = {
                record: normalizedWorkspaceFile({ ...record, ...result }) || record,
                file,
                integrity: typeof result?.integrity === 'string' ? result.integrity : null,
                source: typeof result?.source === 'string' ? result.source : null,
                text: null,
                previewTruncated: false
            };
            if (isTextWorkspaceFile(preview.record) || typeof result?.source === 'string') {
                const previewBytes = Math.min(file.size, 256 * 1024);
                preview.text = await file.slice(0, previewBytes).text();
                preview.previewTruncated = file.size > previewBytes;
            }
            this._cacheWorkspacePreview(record.path, preview);
            if (this.workspaceSelectedPath === record.path) this.workspacePreview = preview;
            this._renderAll();
            return preview;
        } catch (error) {
            if (this.workspaceSelectedPath === record.path) {
                this.workspacePreview = { record, error: error.message };
            }
            if (!quiet) this._notify(error.message);
            this._renderAll();
            return null;
        } finally {
            if (this.workspaceLoadingPath === record.path) this.workspaceLoadingPath = null;
        }
    },

    _cacheWorkspacePreview(path, preview) {
        const previous = this.workspaceFileCache.get(path);
        if (previous) {
            this.workspaceFileCacheBytes -= previous.file?.size || 0;
            this.workspaceFileCache.delete(path);
        }
        this.workspaceFileCache.set(path, preview);
        this.workspaceFileCacheBytes += preview.file?.size || 0;
        while (this.workspaceFileCacheBytes > MAX_WORKSPACE_CACHE_BYTES &&
            this.workspaceFileCache.size > 1) {
            const oldestPath = this.workspaceFileCache.keys().next().value;
            const oldest = this.workspaceFileCache.get(oldestPath);
            this.workspaceFileCache.delete(oldestPath);
            this.workspaceFileCacheBytes -= oldest?.file?.size || 0;
        }
    },

    _showWorkspaceFileMenu(file, x, y) {
        if (!file?.path) return false;
        this.workspaceSelectedPath = file.path;
        const cached = this.workspaceFileCache.get(file.path);
        if (cached) this.workspacePreview = cached;
        else void this._selectWorkspaceFile(file.path, { quiet: true });
        this._renderAll();
        const ui = this.grid.modules.get('core.ui')?.api;
        if (typeof ui?.showContextMenu !== 'function') return false;
        const reviewable = isJavaScriptWorkspaceFile(file)
            && file.size <= MAX_REVIEW_SOURCE_BYTES;
        const bounded = file.size <= MAX_WORKSPACE_FILE_BYTES;
        ui.showContextMenu(x, y, [
            { header: file.path },
            {
                label: 'Open Preview',
                icon: '↗',
                disabled: !bounded,
                action: () => void this._selectWorkspaceFile(file.path, { fresh: true })
            },
            {
                label: 'Review Module Source',
                icon: '⌕',
                disabled: !reviewable,
                action: () => {
                    this.workspaceSelectedPath = file.path;
                    void this._reviewSelectedWorkspaceFile();
                }
            },
            { separator: true },
            {
                label: 'Download',
                icon: '⇩',
                disabled: !bounded,
                action: () => void this._downloadWorkspaceFile(file.path)
            },
            {
                label: 'Place in Space',
                icon: '✥',
                disabled: !bounded,
                action: () => void this._placeWorkspaceFile(file.path)
            },
            {
                label: 'Copy Relative Path',
                icon: '⧉',
                action: () => void this._copyWorkspacePath(file.path)
            },
            { separator: true },
            {
                label: 'Delete File',
                icon: '␡',
                disabled: isManagedWorkspaceFile(file.path),
                action: () => void this._deleteWorkspaceFile(file.path)
            },
            {
                label: 'Reset Workspace to Default',
                icon: '⟲',
                disabled: this.busy || this._hasPendingFileTransfers(),
                action: () => void this._resetWorkspace()
            }
        ], { source: 'ai-dev-workspace', path: file.path });
        return true;
    },

    async _copyWorkspacePath(path) {
        const safePath = safeWorkspacePath(path);
        if (!safePath) return false;
        try {
            if (typeof globalThis.navigator?.clipboard?.writeText !== 'function') {
                throw new Error('Clipboard access is unavailable');
            }
            await globalThis.navigator.clipboard.writeText(safePath);
            this._notify(`Copied ${safePath}`);
            return true;
        } catch (error) {
            this._notify(`Could not copy the file path: ${error.message}`);
            return false;
        }
    },

    async _reviewSelectedWorkspaceFile() {
        const path = this.workspaceSelectedPath;
        const record = this.workspaceFiles.find((file) => file.path === path);
        if (!record || !isJavaScriptWorkspaceFile(record)) {
            this._notify('Select a JavaScript module file to review');
            return null;
        }
        if (record.size > MAX_REVIEW_SOURCE_BYTES) {
            this._notify('Module source exceeds the 1 MiB review limit');
            return null;
        }
        const preview = await this._selectWorkspaceFile(path, { fresh: true });
        if (!preview?.file) return null;
        const source = typeof preview.source === 'string'
            ? preview.source
            : await preview.file.text();
        if (new TextEncoder().encode(source).byteLength > MAX_REVIEW_SOURCE_BYTES) {
            this._notify('Module source exceeds the 1 MiB review limit');
            return null;
        }
        this.review = {
            origin: 'workspace',
            path,
            name: preview.file.name,
            source,
            integrity: preview.integrity,
            moduleId: parseReviewedManifestId(source),
            testOk: false,
            testOutput: 'Not syntax checked yet',
            checking: false,
            applying: false
        };
        this._renderAll();
        this._notify('Source frozen for review; it has not been executed');
        return this.review;
    },

    async _syntaxTestReview() {
        const review = this.review;
        if (!review?.source) {
            this._notify('Review a module source first');
            return null;
        }
        review.checking = true;
        review.testOk = false;
        this._renderAll();
        try {
            const result = (review.origin === 'workspace'
                ? await this._request('workspace/test', { path: review.path })
                : await this._request('module/check', {
                    source: review.source,
                    integrity: review.integrity
                })) || {};
            if (review.integrity && result?.integrity && review.integrity !== result.integrity) {
                throw new Error('The workspace file changed after Review; review it again');
            }
            if (!result?.integrity) {
                const exact = await this._request('module/check', {
                    source: review.source,
                    integrity: review.integrity
                });
                if (result?.ok !== false) result.ok = exact.ok;
                result.integrity = exact.integrity;
                result.output = result.output || exact.output;
            }
            review.integrity = result.integrity;
            review.testOk = result.ok === true;
            review.testOutput = result.output || (
                review.testOk ? 'Syntax is valid' : 'Syntax check failed'
            );
            this._notify(review.testOk ? 'Module syntax is valid' : 'Module syntax check failed');
            return result;
        } catch (error) {
            review.testOk = false;
            review.testOutput = error.message;
            this._notify(error.message);
            return null;
        } finally {
            review.checking = false;
            this._renderAll();
        }
    },

    async _storeReviewArtifact(review) {
        const files = this.grid.modules.get('core.files')?.api;
        if (typeof files?.storeFile !== 'function') {
            throw new Error('File storage is unavailable; the module cannot be made portable');
        }
        const name = workspaceFileName(
            review.name || `${review.moduleId || 'module'}.js`
        );
        const file = new File([review.source], name, {
            type: 'text/javascript',
            lastModified: Number(review.modifiedAt) || Date.now()
        });
        const stored = await files.storeFile(file);
        if (!stored?.hash) {
            throw new Error('Could not store the reviewed source as a portable artifact');
        }
        if (`sha256-${stored.hash}` !== review.integrity) {
            throw new Error('Stored module bytes do not match the reviewed hash');
        }
        return {
            ...stored,
            fileId: `module-artifact-${stored.hash}`,
            integrity: review.integrity,
            origin: review.origin,
            ...(review.path ? { path: review.path } : {})
        };
    },

    async _applyReview(persist) {
        const review = this.review;
        if (!review?.source) {
            this._notify('Review a module source first');
            return null;
        }
        if (!review.testOk || !review.integrity) {
            this._notify('Run the syntax test before loading reviewed code');
            return null;
        }
        if (!review.moduleId) {
            this._notify('The reviewed source needs an exported non-core manifest id');
            return null;
        }
        if (review.moduleId === this.grid.moduleId) {
            this._notify('AI Dev cannot replace itself from its active review window');
            return null;
        }
        const action = persist ? 'load and install' : 'load for this session';
        const reviewedSource = review.source;
        const reviewedModuleId = review.moduleId;
        const reviewedIntegrity = review.integrity;
        if (review.applying) return null;
        if (!await this._confirmAction('Load reviewed module?',
            `This will ${action} ${review.moduleId}. JavaScript can act with your Grid module permissions. Continue?`
        )) return null;

        if (this.review !== review || review.source !== reviewedSource ||
            review.integrity !== reviewedIntegrity || review.moduleId !== reviewedModuleId || !review.testOk || review.applying) {
            this._notify('The reviewed module changed. Review and confirm it again.');
            return null;
        }
        review.applying = true;
        this._renderAll();
        try {
            const artifact = await this._storeReviewArtifact(review);
            const options = {
                id: review.moduleId,
                integrity: review.integrity,
                artifact,
                ...(persist ? {} : { externalOnly: true })
            };
            const loaded = persist
                ? await this.grid.modules.installFromCode(review.source, options)
                : await this.grid.modules.loadOrReloadFromCode(review.source, options);
            if (loaded == null) {
                throw new Error(
                    `A module:load hook blocked ${review.moduleId}; it was not ` +
                    (persist ? 'loaded or installed' : 'loaded')
                );
            }
            this._notify(`${review.moduleId} ${persist ? 'loaded and installed' : 'loaded for this session'}`);
            return loaded;
        } catch (error) {
            this._notify(`${persist ? 'Install' : 'Load'} failed: ${error.message}`);
            return null;
        } finally {
            review.applying = false;
            this._renderAll();
        }
    },

    async _downloadWorkspaceFile(path) {
        if (!path) {
            this._notify('Select a workspace file to download');
            return false;
        }
        const preview = this.workspaceFileCache.get(path)
            || await this._selectWorkspaceFile(path);
        if (!preview?.file) return false;
        if (!downloadBrowserFile(preview.file)) {
            this._notify('The browser could not start this download');
            return false;
        }
        this._notify(`Downloading ${preview.file.name}`);
        return true;
    },

    _forgetWorkspaceFile(path) {
        const cached = this.workspaceFileCache.get(path);
        if (cached) {
            this.workspaceFileCache.delete(path);
            this.workspaceFileCacheBytes = Math.max(
                0,
                this.workspaceFileCacheBytes - (cached.file?.size || 0)
            );
        }
        if (this.workspaceSelectedPath === path) this.workspaceSelectedPath = null;
        if (this.workspacePreview?.record?.path === path) this.workspacePreview = null;
        // A frozen review of a removed file could still be loaded from memory,
        // but its syntax test and integrity pin no longer have a source of
        // truth on disk. Drop it instead of leaving stale Load buttons armed.
        if (this.review?.origin === 'workspace' && this.review.path === path) this.review = null;
    },

    // A dropped file is uploaded into the workspace and held as a pending
    // attachment until the next turn sends it. Deleting or resetting removes
    // the server's copy, so a composer chip left behind would only fail at the
    // next Send with an attachmentId the session no longer has.
    _dropAttachments(ids) {
        const dropped = new Set(
            (Array.isArray(ids) ? ids : []).filter((id) => typeof id === 'string' && id)
        );
        if (!dropped.size) return 0;
        let removed = 0;
        for (const view of [...this.views].flatMap(view=>[view,...(view.messageEdit?[view.messageEdit]:[])])) {
            const kept = view.attachments.filter(
                (attachment) => !dropped.has(attachment.attachmentId)
            );
            if (kept.length === view.attachments.length) continue;
            removed += view.attachments.length - kept.length;
            view.attachments = kept;
            this._renderView(view);
        }
        return removed;
    },

    // Bytes still on their way into the workspace. _addFiles counts an upload
    // from the moment it starts sending; fileTasks additionally covers reading
    // a Grid-side blob before that. An upload that lands after a reset would
    // write a fresh import into the rebuilt sandbox and re-arm its tray, so
    // reset waits for both to drain.
    _hasPendingFileTransfers() {
        for (const view of this.views) {
            if (view.uploadingFiles > 0 || (view.fileTasks?.size || 0) > 0) return true;
            if(view.messageEdit&&(view.messageEdit.uploadingFiles>0||view.messageEdit.fileTasks.size>0))return true;
        }
        return false;
    },

    async _deleteWorkspaceFile(path) {
        const safePath = safeWorkspacePath(path);
        if (!safePath) {
            this._notify('Select a workspace file to delete');
            return false;
        }
        if (isManagedWorkspaceFile(safePath)) {
            this._notify(
                `${safePath} is Grid's managed guidance; reset the workspace to rebuild it`
            );
            return false;
        }
        if (!await this._confirmAction('Delete workspace file?',
            `Permanently delete ${safePath} from the private AI Dev workspace? ` +
            'This cannot be undone.'
        )) return false;
        let result;
        try {
            result = await this._request('workspace/delete', { path: safePath });
        } catch (error) {
            this._notify(`Delete failed: ${error.message}`);
            return false;
        }
        this._forgetWorkspaceFile(safePath);
        const unattached = this._dropAttachments(result?.droppedAttachmentIds);
        await this._refreshWorkspaceFiles();
        this._notify(
            `Deleted ${safePath}` +
            (unattached ? ' · removed it from the unsent attachments' : '')
        );
        return true;
    },

    async _resetWorkspace() {
        // Recheck after the asynchronous dialog: transfers can begin while it is open.
        if (this._hasPendingFileTransfers()) {
            this._notify('Wait for the pending file uploads to finish before resetting');
            return false;
        }
        if (!await this._confirmAction('Reset workspace?',
            'Reset the private AI Dev workspace to its default sandbox? Every file Codex ' +
            'created, and every file you dropped into this window, is deleted. ' +
            'This cannot be undone.'
        )) return false;
        if (this._hasPendingFileTransfers()) {
            this._notify('Wait for the pending file uploads to finish before resetting');
            return false;
        }
        let result;
        try {
            result = await this._request('workspace/reset');
        } catch (error) {
            this._notify(`Reset failed: ${error.message}`);
            return false;
        }
        this.workspaceFileCache.clear();
        this.workspaceFileCacheBytes = 0;
        this.workspaceSelectedPath = null;
        this.workspacePreview = null;
        if (this.review?.origin === 'workspace') this.review = null;
        // The server dropped every pending attachment copy with the workspace,
        // so unsent trays would only fail at the next turn.
        for (const view of this.views) {view.attachments = [];if(view.messageEdit)view.messageEdit.attachments=[];}
        await this._refreshWorkspaceFiles();
        const removed = Number(result?.removed) || 0;
        this._notify(
            'Workspace reset to default' +
            (removed ? ` · removed ${removed} top-level entr${removed === 1 ? 'y' : 'ies'}` : '')
        );
        return true;
    },

    _workspacePlacementPosition() {
        const camera = this.grid.modules.get('core.scene')?.camera;
        if (!camera?.position?.clone || typeof camera.getWorldDirection !== 'function') {
            return { x: 0, y: 1, z: -3 };
        }
        const direction = camera.position.clone().set(0, 0, 0);
        camera.getWorldDirection(direction);
        const position = camera.position.clone().addScaledVector(direction, 3);
        return { x: position.x, y: Math.max(position.y, 0.5), z: position.z };
    },

    _registerWorkspacePlacementUndo(file, position, initialEntity) {
        const ui = this.grid.modules.get('core.ui')?.api;
        if (!initialEntity?.id || typeof ui?.registerUndo !== 'function') return false;
        let entityId = initialEntity.id;
        ui.registerUndo({
            label: `place ${file.name}`,
            undo: () => {
                if (!entityId) return;
                this.grid.modules.get('core.entities')?.api?.remove?.(entityId);
                entityId = null;
            },
            redo: async () => {
                const next = await this.grid.modules.get('core.files')?.api
                    ?.spawnFileEntity?.(file, position);
                entityId = next?.id || null;
            }
        });
        return true;
    },

    async _placeWorkspaceFile(path, position = null, { requireCached = false } = {}) {
        const safePath = safeWorkspacePath(path);
        const cached = safePath && this.workspaceFileCache.get(safePath);
        if (requireCached && !cached?.file) {
            this._notify('Select the file to finish loading it before dragging into space');
            return null;
        }
        const preview = cached || await this._selectWorkspaceFile(safePath);
        if (!preview?.file) return null;
        const files = this.grid.modules.get('core.files')?.api;
        if (typeof files?.spawnFileEntity !== 'function') {
            this._notify('Grid file placement is unavailable');
            return null;
        }
        const placement = position || this._workspacePlacementPosition();
        const entity = await files.spawnFileEntity(preview.file, placement);
        if (!entity) {
            this._notify(`Could not place ${preview.file.name}`);
            return null;
        }
        this._registerWorkspacePlacementUndo(preview.file, placement, entity);
        this._notify(`Placed ${preview.file.name} in the space`);
        return entity;
    },

    _contextDelay(ms) {
        return new Promise((resolve, reject) => {
            const signal = this.ctx.signal;
            if (signal.aborted) {
                reject(new Error('AI Dev unloaded while downloading the module source'));
                return;
            }
            let settled = false;
            let timer = 0;
            const finish = (error = null) => {
                if (settled) return;
                settled = true;
                this.ctx.clearTimer(timer);
                signal.removeEventListener('abort', onAbort);
                if (error) reject(error);
                else resolve();
            };
            const onAbort = () => finish(
                new Error('AI Dev unloaded while downloading the module source')
            );
            signal.addEventListener('abort', onAbort, { once: true });
            timer = this.ctx.setTimeout(() => finish(), ms);
        });
    },

    async _ensureSharedArtifactBlob(artifact, timeoutMs = 30_000) {
        if (!artifact || !/^[a-f0-9]{64}$/.test(artifact.hash || '')) {
            throw new Error('The shared module artifact has an invalid SHA-256 hash');
        }
        const currentFiles = () => this.grid.modules.get('core.files')?.api;
        let blob = await currentFiles()?.ensureBlob?.(null, artifact);
        if (blob) return blob;

        const transferFileId = artifact.fileId || `module-artifact-${artifact.hash}`;
        const transfer = await currentFiles()?.requestTransfer?.(
            transferFileId,
            artifact.owner || null,
            { manifest: artifact, userInitiated: true }
        );
        if (!transfer?.ok) {
            throw new Error(`The module source could not be requested (${transfer?.reason || 'unavailable'})`);
        }

        const startedAt = Date.now();
        while (!this.ctx.signal.aborted && Date.now() - startedAt < timeoutMs) {
            if (await currentFiles()?.hasBlobFor?.(artifact.hash)) {
                blob = await currentFiles()?.ensureBlob?.(null, artifact);
                if (blob) return blob;
            }
            await this._contextDelay(100);
        }
        if (this.ctx.signal.aborted) {
            throw new Error('AI Dev unloaded while downloading the module source');
        }
        throw new Error('Downloading the shared module source timed out');
    },

    async reviewSharedModule(entityId) {
        this.open();
        for (const view of this.views) this._setViewTab(view, 'workspace');
        try {
            const entity = this.grid.modules.get('core.entities')?.api?.get?.(entityId);
            const artifact = entity?.data?.artifact;
            const integrity = entity?.data?.integrity;
            if (entity?.type !== 'core:module' || !artifact?.hash || !integrity) {
                throw new Error('This chip does not contain a reviewable shared artifact');
            }
            const blob = await this._ensureSharedArtifactBlob(artifact);
            if (blob.size > MAX_REVIEW_SOURCE_BYTES) {
                throw new Error('Shared module exceeds the 1 MiB review limit');
            }
            const source = await blob.text();
            const name = workspaceFileName(
                artifact.name || `${entity.data.moduleId || 'shared-module'}.js`
            );
            this.workspaceSelectedPath = null;
            this.workspacePreview = {
                record: {
                    path: `shared/${name}`,
                    name,
                    size: blob.size,
                    mimeType: artifact.mimeType || 'text/javascript',
                    modifiedAt: artifact.lastModified || 0
                },
                file: new File([blob], name, {
                    type: artifact.mimeType || 'text/javascript',
                    lastModified: artifact.lastModified || Date.now()
                }),
                text: source,
                previewTruncated: false,
                integrity
            };
            this.review = {
                origin: 'shared-chip',
                entityId,
                name,
                source,
                integrity,
                moduleId: parseReviewedManifestId(source),
                testOk: false,
                testOutput: 'Hash and syntax have not been verified yet',
                checking: false,
                applying: false
            };
            this._renderAll();
            this._notify('Shared source downloaded for review; it has not been executed');
            return this.review;
        } catch (error) {
            this._notify(error.message);
            return null;
        }
    },

    async _importAvatarFile(file) {
        if (this.avatarLoading || this.disposed || this.avatarDisabled) return;
        const operation = ++this.avatarOperation;
        const ctx = this.ctx;
        const owner = this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey;
        const current = () => this.ctx === ctx && !this.disposed && !this.avatarDisabled
            && !ctx?.signal?.aborted && this.avatarOperation === operation && owner
            && this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey === owner;
        this.avatarLoading = true;
        this.avatarError = '';
        this._renderAll();
        let lease;
        try {
            await validateAiDevAvatarFile(file);
            if (!current()) return;
            const assets = this.grid.modules.get('core.assets')?.api;
            if (!assets?.acquireModelAsset) throw new Error('Model loading is unavailable');
            lease = await assets.acquireModelAsset(`ai-dev-avatar-preview:${operation}`, file, {
                name: file.name, mimeType: 'model/gltf-binary'
            });
            if (!current()) return;
            if (!lease?.model) throw new Error('The VRM could not be loaded');
            // Validate before committing a preference or replacing the live visual.
            lease.release();
            lease = null;
            const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', await file.arrayBuffer()))]
                .map((byte) => byte.toString(16).padStart(2, '0')).join('');
            if (!current()) return;
            const inventory = this.grid.modules.get('core.inventory')?.api;
            // A durable Inventory reference keeps the file available even while
            // AI Dev is unloaded, when its live blob-GC hook is absent.
            const stored = inventory?.getItems?.().find((item) => item.hash === hash)
                || await inventory?.addFile?.(new File([file], file.name, { type: 'model/gltf-binary' }));
            if (!current()) return;
            const avatar = normalizeAiDevAvatar({ hash: stored?.hash, name: file.name, size: file.size });
            if (!avatar) throw new Error('The VRM could not be saved locally');
            await this._selectAvatar(avatar, current);
        } catch (error) {
            if (current()) {
                this.avatarError = error.message || 'The VRM could not be loaded';
                this._notify(this.avatarError);
            }
        } finally {
            lease?.release?.();
            if (this.ctx === ctx && this.avatarOperation === operation && !this.disposed) {
                this.avatarLoading = false;
                this._renderAll();
            }
        }
    },

    async _selectAvatar(asset, allow = () => true) {
        const ctx = this.ctx;
        const owner = this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey;
        const isCurrent = () => allow() && this.ctx === ctx && !ctx?.signal?.aborted
            && !this.disposed && !this.avatarDisabled && owner
            && this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey === owner;
        const avatar = asset === null ? null : normalizeAiDevAvatar(asset);
        if (asset !== null && !avatar) throw new Error('Invalid VRM avatar');
        if (!this.grid.storage?.set) throw new Error('Profile storage is unavailable');
        if (!isCurrent()) return;
        const entity = this._ownedEmbodiment();
        if (entity) await this._applyAvatarToEmbodiment(entity, avatar, isCurrent);
        if (!isCurrent()) return;
        if (this.grid.storage.set(AVATAR_DATA_KEY, avatar) === false) {
            if (entity) await this._applyAvatarToEmbodiment(entity, this.avatar || null, isCurrent);
            throw new Error('The avatar preference could not be saved');
        }
        this.avatarPreviewClip = null;
        this.avatarOneShot = null;
        this.avatarWaveSequence = (this.avatarWaveSequence || 0) + 1;
        this.avatar = avatar;
        this.avatarError = '';
        this._setEmbodimentBusy(this.busy);
        this._renderAll();
    },

    async _applyAvatarToEmbodiment(entity, asset, isCurrent = () => true) {
        const componentId = `ai-dev-avatar-${entity.id}`;
        const motionId = `ai-dev-avatar-motion-${entity.id}`;
        const components = entity.data.components || [];
        const existing = components.find((component) => component.id === componentId);
        const motion = components.find((component) => component.id === motionId);
        const otherMotion = components.some((component) => component.type === 'model-animation' && component.id !== motionId);
        const sameAsset = asset && existing?.properties?.asset?.hash === asset.hash && existing.enabled !== false;
        const avatarLocomotion = !this.avatarPreviewClip && this.avatarWalkMode === true;
        const avatarFootPlanting = this.avatarWalkMode === true;
        if (!asset && !existing && !motion) return;
        if (sameAsset && existing.properties.picking === 'bounds'
            && (motion ? motion.properties.avatarLocomotion === avatarLocomotion
                && motion.properties.avatarFootPlanting === avatarFootPlanting : otherMotion)) return;
        if (asset && components.some((component) => component.type === 'model' && component.id !== componentId)) {
            throw new Error('Remove the other Model component from DEV before choosing an avatar');
        }
        const api = this.grid.modules.get('core.components')?.api;
        const target = { kind: 'object', id: entity.id };
        const before = api?.getComponentsWithRevision?.(target);
        if (!before || !api.applyComponentTransaction) throw new Error('Avatar components are unavailable');
        const operations = [];
        if (existing && !sameAsset) operations.push({ op: 'remove', componentId });
        if (sameAsset) operations.push({ op: 'set-properties', componentId, updates: { picking: 'bounds' } });
        else if (asset) operations.push({ op: 'add', type: 'model', id: componentId,
            properties: createAiDevAvatarModelProperties(asset) });
        if (!asset && motion) operations.push({ op: 'remove', componentId: motionId });
        if (asset && !motion && !otherMotion) operations.push({ op: 'add', type: 'model-animation', id: motionId,
            properties: { clip: this.avatarWalk ? AVATAR_WALK_CLIP : this.busy ? AVATAR_THINKING_CLIP : AVATAR_IDLE_CLIP,
                autoplay: true, loop: 'repeat', speed: 1, crossFade: 0.35, syncPlayback: true, avatarLocomotion, avatarFootPlanting } });
        if (asset && motion && (motion.properties.avatarLocomotion !== avatarLocomotion || motion.properties.avatarFootPlanting !== avatarFootPlanting)) {
            operations.push({ op: 'set-properties', componentId: motionId, updates: { avatarLocomotion, avatarFootPlanting } });
        }
        const sign = before.components.find((component) => component.type === 'text-sign');
        if (sign) operations.push({ op: 'set-properties', componentId: sign.id,
            updates: { offsetY: aiDevNameLabelLayout(entity, this.nameLabel, !!asset).offsetY } });
        const ctx = this.ctx;
        const owner = this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey;
        await api.applyComponentTransaction(target, operations, {
            expectedRevision: before.revision, signal: ctx?.signal,
            isCurrent: () => isCurrent() && this.ctx === ctx && !this.disposed && !this.avatarDisabled && this.spawnAvatar
                && this.grid.modules.get('core.components')?.api === api
                && this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey === owner
                && entity.data.owner === owner && entity.data.aiDevAgent === true
                && this.grid.modules.get('core.entities')?.api?.get?.(entity.id) === entity
        });
    },

    _avatarAnimationClips() {
        if (!this._ownedEmbodiment()) return [];
        const clips = this.grid.modules.get('core.components')?.api?.getComponentRuntimeState?.(
            { kind: 'object', id: this.embodimentId }, `ai-dev-avatar-motion-${this.embodimentId}`
        )?.clips || [];
        return [...clips.filter(clip => !clip.startsWith('Grid Imported / ')), ...this._importedAvatarAnimations().map(entry => entry.id)];
    },

    _importedAvatarAnimations() {
        return (this.grid.modules.get('core.presence')?.api?.listEmotes?.() || []).filter(entry => !entry.builtin);
    },

    _avatarAnimationLabel(clip) {
        return this._importedAvatarAnimations().find(entry => entry.id === clip)?.label || clip.replace(/^Grid Avatar \/ /, '');
    },

    _avatarPlaybackClip(clip) {
        const entry = this._importedAvatarAnimations().find(entry => entry.id === clip);
        return entry ? `Grid Imported / ${entry.hash}` : clip;
    },

    _avatarAnimationState() {
        const entity = this._ownedEmbodiment();
        const runtime = entity && this.grid.modules.get('core.components')?.api?.getComponentRuntimeState?.(
            { kind: 'object', id: entity.id }, `ai-dev-avatar-motion-${entity.id}`);
        return { entityId: entity?.id || null, available: !!entity && !!this.avatar && !this.avatarLoading,
            animationId: this.avatarPreviewClip || null,
            mode: this.avatarPreviewClip ? this.avatarOneShot ? 'once' : 'loop' : 'automatic',
            activeClip: runtime?.activeClip || null, playbackState: runtime?.playbackState || 'unavailable' };
    },

    async _avatarAnimationsTool(args) {
        if (args.action === 'list') {
            strictFields(args, ['action', 'query', 'after', 'limit']);
            if (args.query !== undefined && (typeof args.query !== 'string' || args.query.length > 160)) throw new Error('Choose a query of at most 160 characters');
            if (args.after !== undefined) nativeId(args.after, 'animation cursor');
            const limit = args.limit ?? 50;
            if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new Error('Choose 1–50 animations per page');
            const imported = new Map(this._importedAvatarAnimations().map(entry => [entry.id, entry]));
            const query = (args.query || '').toLowerCase();
            const rows = [...new Set([...this._avatarAnimationClips(), ...imported.keys()])]
                .filter(id => typeof id === 'string' && id.length <= 160 && !/[\u0000-\u001f\u007f]/.test(id))
                .map(id => {
                    const entry = imported.get(id);
                    return { animationId: id, label: String(entry?.label || this._avatarAnimationLabel(id)).slice(0, 160),
                        source: entry ? 'imported' : id.startsWith('Grid Avatar / ') ? 'builtin' : 'model',
                        ...(entry ? { format: entry.format, durationSeconds: entry.duration } : {}) };
                }).filter(row => `${row.animationId} ${row.label}`.toLowerCase().includes(query))
                .sort((a, b) => a.animationId.localeCompare(b.animationId));
            const page = rows.filter(row => !args.after || row.animationId.localeCompare(args.after) > 0);
            const state = this._avatarAnimationState();
            return { result: { ...state, animations: page.slice(0, limit), total: rows.length,
                nextCursor: page.length > limit ? page[limit - 1].animationId : null,
                ...(!state.available ? { prerequisite: state.entityId ? 'Choose a VRM avatar in AI Dev settings.' : 'Summon your avatar here in AI Dev settings.' } : {}) },
                summary: 'Listed avatar animations and playback status' };
        }
        if (!['play', 'stop'].includes(args.action)) throw new Error('Choose list, play or stop');
        strictFields(args, args.action === 'play' ? ['action', 'animationId', 'loop'] : ['action']);
        if (args.action === 'play') {
            nativeId(args.animationId, 'animation ID');
            if (args.loop !== undefined && typeof args.loop !== 'boolean') throw new Error('loop must be true or false');
        }
        const entity = this._ownedEmbodiment();
        if (!entity) throw new Error('Your avatar is not present. Use Summon here in AI Dev settings.');
        if (!this.avatar || this.avatarLoading) throw new Error('Choose a ready VRM avatar in AI Dev settings to play animations.');
        this._nativeTarget(entity.id, { editable: true });
        const context = this._nativeOperationContext();
        const ui = this.grid.modules.get('core.ui')?.api;
        const isCurrent = () => context.isCurrent() && this.grid.modules.get('core.ui')?.api === ui && this._avatarCanMove(entity);
        const started = await this._previewAvatar(args.action === 'stop' ? null : args.animationId,
            { once: args.action === 'play' && args.loop !== true, isCurrent });
        if (!started || !isCurrent()) throw new Error('Avatar playback was cancelled because the avatar, profile, space or permissions changed.');
        return { result: this._avatarAnimationState(), summary: args.action === 'stop' ? 'Returned avatar to Automatic'
            : `Playing ${this._avatarAnimationLabel(args.animationId)} ${args.loop === true ? 'on loop' : 'once, then Automatic'}` };
    },

    _renderAvatarAnimations(view) {
        if (!view.avatarAnimation) return;
        const clips = this._avatarAnimationClips();
        const signature = JSON.stringify(clips.map(clip => [clip, this._avatarAnimationLabel(clip)]));
        if (view.avatarAnimation.dataset.clips !== signature) {
            const selected = view.avatarAnimation.value || this.avatarPreviewClip;
            view.avatarAnimation.replaceChildren(...clips.map(clip => new Option(this._avatarAnimationLabel(clip), clip)));
            if (clips.includes(selected)) view.avatarAnimation.value = selected;
            view.avatarAnimation.dataset.clips = signature;
        }
        const enabled = !!this.avatar && !this.avatarLoading && !this.avatarDisabled && clips.length > 0;
        view.avatarAnimation.disabled = !enabled;
        setButtonEnabled(view.avatarPreview, enabled);
        setButtonEnabled(view.avatarAutomatic, enabled && !!this.avatarPreviewClip);
        view.avatarPreviewStatus.textContent = this.avatarPreviewClip
            ? `${this.avatarOneShot ? 'Playing' : 'Previewing'} ${this._avatarAnimationLabel(this.avatarPreviewClip)} · ${this.avatarOneShot ? 'once, then Automatic' : 'loops until Automatic'}`
            : 'Automatic · walk while moving, idle when ready, thinking while working. Your imported VRMA, FBX and BVH animations are available here.';
    },

    async _previewAvatar(clip, { once = false, isCurrent = () => true } = {}) {
        if (this.disposed || this.avatarDisabled || !this.avatar || !this._ownedEmbodiment() || !isCurrent()) return false;
        if (clip !== null && !this._avatarAnimationClips().includes(clip)) throw new Error('That avatar animation is not available yet');
        if (once && this._avatarAnimationState().playbackState === 'unavailable') throw new Error('One-shot emotes require an updated Grid Core.');
        const ctx = this.ctx;
        const entityId = this.embodimentId;
        const sequence = this.avatarWaveSequence = (this.avatarWaveSequence || 0) + 1;
        const current = () => isCurrent() && this.ctx === ctx && !ctx.signal.aborted && !this.disposed && !this.avatarDisabled
            && this._ownedEmbodiment()?.id === entityId && this.avatarWaveSequence === sequence
            && (!imported || this._importedAvatarAnimations().some(entry => entry.id === imported.id));
        const imported = this._importedAvatarAnimations().find(entry => entry.id === clip);
        const motionId = `ai-dev-avatar-motion-${entityId}`;
        this.avatarPlaybackPending = sequence;
        try {
            const asset = imported ? await this.grid.modules.get('core.presence')?.api?.getEmoteAsset?.(clip) : null;
            if (!current()) return false;
            if (imported && !asset) throw new Error('The shared animation library is unavailable. Update Grid Core and try again.');
            const api = this.grid.modules.get('core.components')?.api;
            const target = { kind: 'object', id: entityId };
            const before = api?.getComponentsWithRevision?.(target);
            const properties = before?.components.find(component => component.id === motionId)?.properties;
            const loop = once ? 'once' : 'repeat';
            const avatarLocomotion = clip === null && this.avatarWalkMode === true;
            const updates = { ...(asset || properties?.animationAsset ? { animationAsset: asset } : {}),
                ...((properties?.loop || 'repeat') !== loop ? { loop } : {}),
                ...(properties && properties.avatarLocomotion !== avatarLocomotion ? { avatarLocomotion } : {}) };
            if (Object.keys(updates).length) {
                if (!before || !api.applyComponentTransaction) throw new Error('Avatar animations are unavailable.');
                await api.applyComponentTransaction(target, [{ op: 'set-properties', componentId: motionId,
                    updates }], { expectedRevision: before.revision, signal: ctx.signal,
                    isCurrent: () => current() && this.grid.modules.get('core.components')?.api === api });
                if (!current()) return false;
            }
            const selected = this._avatarPlaybackClip(clip) || (this.avatarWalk ? AVATAR_WALK_CLIP : this.busy ? AVATAR_THINKING_CLIP : AVATAR_IDLE_CLIP);
            const accepted = await this.grid.modules.get('core.components')?.api?.invokeComponentAction?.(
                `ai-dev-avatar-motion-${entityId}`, 'restart', { clip: selected });
            if (!current()) return false;
            if (accepted !== true) throw new Error('Avatar animation could not start');
            this.avatarPreviewClip = clip;
            this.avatarOneShot = once && clip ? { entityId, clip } : null;
            this._setEmbodimentBusy(this.busy);
            return true;
        } finally {
            if (this.avatarPlaybackPending === sequence) this.avatarPlaybackPending = null;
        }
    },

    _updateAvatarEmote() {
        const shot = this.avatarOneShot;
        if (!shot || shot.returning || this.avatarPlaybackPending || Date.now() < (shot.retryAt || 0)) return;
        if (this.disposed || this.ctx?.signal?.aborted || this._ownedEmbodiment()?.id !== shot.entityId || this.avatarPreviewClip !== shot.clip) return;
        const state = this._avatarAnimationState();
        if (state.activeClip !== this._avatarPlaybackClip(shot.clip) || state.playbackState !== 'finished') return;
        const ui = this.grid.modules.get('core.ui')?.api;
        if (!ui?.runWorldMutation) return;
        const sequence = this.avatarWaveSequence;
        shot.returning = true;
        void Promise.resolve().then(() => {
            if (this.avatarWaveSequence !== sequence || this.avatarOneShot !== shot) return;
            const next = shot.returnTo && this._avatarAnimationClips().includes(shot.returnTo) ? shot.returnTo : null;
            return ui.runWorldMutation(() => this._previewAvatar(next,
                { isCurrent: () => this.avatarOneShot === shot && this.grid.modules.get('core.ui')?.api === ui }));
        })
            .catch(error => {
                if (this.avatarOneShot !== shot || this.disposed) return;
                if (!shot.retryAt) this._notify(error.message);
                shot.retryAt = Date.now() + 1000;
            }).finally(() => { shot.returning = false; });
    },

    async _waveAvatar() {
        const returnTo = this.avatarOneShot?.returnTo || (!this.avatarOneShot && this.avatarPreviewClip) || null;
        if (await this._previewAvatar(AVATAR_WAVE_CLIP, { once: true })) this.avatarOneShot.returnTo = returnTo;
    },

    async _restoreAvatar(entity) {
        try {
            await this._applyAvatarToEmbodiment(entity, this.avatar || null);
            const motion = entity.data.components?.find(component => component.id === `ai-dev-avatar-motion-${entity.id}`);
            // A persisted placement may outlive the playback that selected its
            // imported asset or one-shot loop. Fresh sessions resume Automatic.
            if (!this.avatarPreviewClip && (motion?.properties?.loop === 'once' || motion?.properties?.animationAsset)) await this._previewAvatar(null);
        }
        catch (error) {
            if (!this.disposed) {
                this.avatarError = error.message;
                this._renderAll();
            }
        }
    },

    _setAvatarWalkMode(value) {
        this._stopAvatarMotion('Avatar movement mode changed');
        this.avatarWalkMode = value === true;
        this.grid.storage?.set?.('avatarWalkMode', this.avatarWalkMode);
        this.avatarMotionError = '';
        this._setEmbodimentBusy(this.busy);
        this._syncPresentationControls();
    },

    _avatarCanMove(entity) {
        return this._ownedEmbodiment() === entity && !this.ctx?.signal?.aborted
            && this.grid.modules.get('core.ui')?.api?.inspectActiveWorld?.({ entityId: entity.id, limit: 1 })
                ?.entities?.some(item => item.id === entity.id && item.canModify) === true;
    },

    _avatarWorldKey() {
        const spaces = this.grid.modules.get('core.spaces')?.api;
        return JSON.stringify([this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey,
            spaces?.getContext?.(), spaces?.getActiveLayer?.()]);
    },

    _avatarDimensions(entity) {
        const model = entity.data.components?.find(component => component.id === `ai-dev-avatar-${entity.id}` && component.enabled !== false);
        const scale = Math.abs(entity.scale?.y ?? entity.data.scale?.y ?? 0.72);
        const height = Math.min(10, Math.max(0.3, (model ? model.properties.fitSize || 2.4 : 1.3) * scale));
        const state = model && this.grid.modules.get('core.components')?.api?.getComponentRuntimeState?.(
            { kind: 'object', id: entity.id }, model.id);
        const bounds = state?.bounds;
        const bottom = bounds && Number.isFinite(bounds.min?.y) ? bounds.min.y : entity.position.y - height / 2;
        const top = bounds && Number.isFinite(bounds.max?.y) ? bounds.max.y : entity.position.y + height / 2;
        const half = Math.min(5, Math.max(0.15, (top - bottom) / 2));
        const radius = Math.min(0.35, half, Math.max(0.1, 0.35 * Math.abs(entity.scale?.x ?? 0.72)));
        return { half, radius, offsetY: (bottom + top) / 2 - entity.position.y };
    },

    _ensureAvatarController(entity) {
        if (entity.data.components?.some(component => component.enabled !== false
            && ['rigid-body', 'character-controller', 'parent-attachment', 'transform-animator'].includes(component.type))) {
            throw new Error('Another component controls the avatar pose; turn off Stand on ground to use that component');
        }
        const api = this.grid.modules.get('core.physics')?.api;
        if (!api?.createController || !api.moveController || !api.getControllerState) throw new Error('Grounded avatar movement requires core.physics');
        const token = api.getRegistryToken?.() || api;
        const model = entity.data.components?.find(component => component.id === `ai-dev-avatar-${entity.id}`);
        const key = JSON.stringify([this._avatarWorldKey(), entity.id, vectorFromEntity(entity.scale), model,
            model && this.grid.modules.get('core.components')?.api?.getComponentStatus?.({ kind: 'object', id: entity.id }, model.id)?.state]);
        let record = this.avatarController;
        let previousFeet = null;
        if (record && (record.token !== token || record.key !== key || !api.getControllerState(this.avatarControllerOwner, record.id))) {
            if (record.world === this._avatarWorldKey() && record.entityId === entity.id
                && Math.abs(entity.position.y - record.lastPosition.y) < 0.01) {
                previousFeet = record.lastPosition.y + record.dimensions.offsetY - record.dimensions.half;
            }
            this._releaseAvatarController();
            record = null;
        }
        if (!record) {
            if (!this._avatarCanMove(entity)) throw new Error('Your avatar is no longer editable in the active space');
            const dimensions = this._avatarDimensions(entity);
            const position = vectorFromEntity(entity.position);
            position.y += dimensions.offsetY;
            if (previousFeet !== null) position.y = previousFeet + dimensions.half;
            // Repair a slightly embedded saved/spawned pose, as Walk Mode does
            // on entry. Elevated avatars fall naturally instead of snapping down.
            const ground = api.raycast?.({ origin: { ...position, y: position.y + dimensions.half },
                direction: { x: 0, y: -1, z: 0 }, distance: dimensions.half * 2 + 0.35,
                triggers: 'exclude', activeLayerOnly: true, maxResults: 1 })?.[0];
            if (ground?.normal?.y > 0.65 && ground.metadata?.walkable !== false) {
                const feet = position.y - dimensions.half;
                if (ground.point.y >= feet && ground.point.y <= position.y + 0.3) position.y = ground.point.y + dimensions.half + 0.01;
            }
            const id = `ext.ai-dev:walk:${entity.id}`;
            api.createController(this.avatarControllerOwner, { id, position,
                radius: dimensions.radius, halfHeight: dimensions.half - dimensions.radius,
                skinWidth: 0.01, stepHeight: 0.3, groundSnap: 0.2, maxSlopeAngle: 50,
                objectId: entity.id, layerId: this.grid.modules.get('core.spaces')?.api?.getActiveLayer?.(),
                metadata: { spatialKind: 'ai-dev-avatar' } });
            const ownerToken = this.avatarControllerOwner;
            record = this.avatarController = { id, token, key, dimensions, entityId: entity.id,
                world: this._avatarWorldKey(), verticalVelocity: 0,
                committedAt: 0, lastPosition: vectorFromEntity(entity.position),
                release: () => api.removeController?.(ownerToken, id) };
        }
        return record;
    },

    _releaseAvatarController() {
        const record = this.avatarController;
        this.avatarController = null;
        try { record?.release(); } catch { /* dependency already unloaded */ }
    },

    _stopAvatarMotion(reason) {
        const walk = this.avatarWalk;
        this.avatarWalk = null;
        if (walk) {
            this.ctx?.clearTimeout?.(walk.timer);
            walk.reject(new Error(reason || 'Avatar movement cancelled'));
            if (this._ownedEmbodiment()) this._setEmbodimentBusy(this.busy);
        }
        this._releaseAvatarController();
    },

    _avatarPose(entity = this._ownedEmbodiment()) {
        if (!entity) return null;
        const record = this.avatarController;
        const state = record && this.grid.modules.get('core.physics')?.api?.getControllerState?.(this.avatarControllerOwner, record.id);
        return { entityId: entity.id, movementMode: this.avatarWalkMode ? 'walk' : 'fly',
            position: vectorFromEntity(entity.position), yaw: entity.rotation?.y || 0,
            pitch: this.avatarLookPitch || 0, grounded: state ? state.grounded === true : null,
            moving: !!this.avatarWalk, ...(this.avatarMotionError ? { unavailable: this.avatarMotionError } : {}) };
    },

    _avatarViewPose(entity) {
        const modelId = `ai-dev-avatar-${entity.id}`;
        const state = this.grid.modules.get('core.components')?.api?.getComponentRuntimeState?.({ kind: 'object', id: entity.id }, modelId);
        const dimensions = this.avatarController?.dimensions || this._avatarDimensions(entity);
        const eye = finiteVector(state?.eyePosition);
        const position = eye || { x: entity.position.x,
            y: entity.position.y + dimensions.offsetY + dimensions.half * 0.75, z: entity.position.z };
        return { position, yaw: entity.rotation?.y || 0, pitch: this.avatarLookPitch || 0,
            source: eye ? ['humanoid-eyes', 'humanoid-head'].includes(state.eyeSource) ? state.eyeSource : 'humanoid-eye-or-head' : 'estimated-eye-height' };
    },

    onUpdate(deltaTime) {
        this._updateAvatarEmote();
        const entity = this._ownedEmbodiment();
        if (!this.avatarWalkMode || !entity || this.ctx?.signal?.aborted) {
            if (this.avatarController || this.avatarWalk) this._stopAvatarMotion('Avatar is no longer editable in the active space');
            return;
        }
        if (this.avatarMotionRetryAt > Date.now()) return;
        const dt = Math.min(0.05, Math.max(0, Number(deltaTime) || 0));
        if (!dt) return;
        try {
            const record = this._ensureAvatarController(entity);
            const api = this.grid.modules.get('core.physics').api;
            let state = api.getControllerState(this.avatarControllerOwner, record.id);
            const external = vectorFromEntity(entity.position);
            if (Math.hypot(external.x - record.lastPosition.x, external.y - record.lastPosition.y, external.z - record.lastPosition.z) > 0.01) {
                api.teleportController(this.avatarControllerOwner, record.id, { ...external, y: external.y + record.dimensions.offsetY });
                record.verticalVelocity = 0;
                state = api.getControllerState(this.avatarControllerOwner, record.id);
            }
            const walk = this.avatarWalk;
            if (walk && (walk.world !== this._avatarWorldKey() || walk.owner !== this.sessionOwnerKey)) {
                this._stopAvatarMotion('Avatar movement context changed');
                return;
            }
            if (walk && !this._avatarCanMove(entity)) {
                this._stopAvatarMotion('Avatar is no longer editable in the active space');
                return;
            }
            const dx = walk ? walk.target.x - entity.position.x : 0;
            const dz = walk ? walk.target.z - entity.position.z : 0;
            const distance = Math.hypot(dx, dz);
            const travel = walk ? Math.min(distance, walk.speed * dt) : 0;
            record.verticalVelocity = state.grounded ? 0 : Math.max(-30, record.verticalVelocity - 20 * dt);
            const desired = { x: distance ? dx / distance * travel : 0, y: record.verticalVelocity * dt, z: distance ? dz / distance * travel : 0 };
            api.setControllerVelocity?.(this.avatarControllerOwner, record.id, { x: desired.x / dt, y: record.verticalVelocity, z: desired.z / dt });
            const result = api.moveController(this.avatarControllerOwner, record.id, desired, { deltaTime: dt });
            if (!result?.position || !finiteVector(result.position)) throw new Error('Avatar reached the movement bounds');
            const position = { ...result.position, y: result.position.y - record.dimensions.offsetY };
            const changed = Math.hypot(position.x - entity.position.x, position.y - entity.position.y, position.z - entity.position.z) > 0.00001;
            // Idle avatars need no repeated world inspection. Revalidate before
            // gravity/platform movement writes a pose, and on every walking tick.
            if (changed && !walk && !this._avatarCanMove(entity)) {
                this._stopAvatarMotion('Avatar is no longer editable in the active space');
                return;
            }
            entity.position.set(position.x, position.y, position.z);
            entity.mesh?.position?.copy?.(entity.position);
            record.lastPosition = position;
            record.verticalVelocity = result.grounded ? 0 : result.velocity.y;
            if (walk && distance > 0.04) {
                entity.rotation.set(0, Math.atan2(dx, dz), 0);
                entity.mesh?.rotation?.copy?.(entity.rotation);
            }
            record.committedAt += dt;
            if (changed && (record.committedAt >= 0.1 || result.grounded && !state.grounded)) {
                this.grid.modules.get('core.spaces')?.api?.commitEntityTransform?.(entity.id);
                record.committedAt = 0;
            }
            if (walk) {
                walk.elapsed += dt;
                const progress = Math.hypot(result.movement.x, result.movement.z);
                walk.stalled = travel > 0.001 && progress < 0.001 ? walk.stalled + dt : 0;
                const reached = Math.hypot(walk.target.x - position.x, walk.target.z - position.z) <= 0.04;
                if (reached || walk.stalled >= 0.5 || walk.elapsed >= AVATAR_WALK_SECONDS) {
                    this.avatarWalk = null;
                    this.ctx?.clearTimeout?.(walk.timer);
                    this.grid.modules.get('core.spaces')?.api?.commitEntityTransform?.(entity.id);
                    walk.resolve({ ...this._avatarPose(entity), reached, blocked: !reached, requestedPosition: walk.target });
                    this._setEmbodimentBusy(this.busy);
                }
            }
            this.avatarMotionError = '';
        } catch (error) {
            this._stopAvatarMotion(error.message);
            this.avatarMotionError = error.message;
            this.avatarMotionRetryAt = Date.now() + 1000;
            this._syncPresentationControls();
        }
    },

    async _walkAvatarTo(entity, target, speed) {
        if (this.avatarWalk) throw new Error('An avatar walk is already in progress');
        if (!this._avatarCanMove(entity)) throw new Error('Your avatar cannot move in this space');
        this._ensureAvatarController(entity);
        if (Math.hypot(target.x - entity.position.x, target.z - entity.position.z) > speed * AVATAR_WALK_SECONDS) throw new Error('Walk target is too far; choose a shorter step (at most ten seconds)');
        return await new Promise((resolve, reject) => {
            const walk = { target, speed, resolve, reject, elapsed: 0, stalled: 0,
                world: this._avatarWorldKey(), owner: this.sessionOwnerKey };
            this.avatarWalk = walk;
            this._setEmbodimentBusy(this.busy);
            walk.timer = this.ctx?.setTimeout?.(() => {
                if (this.avatarWalk !== walk) return;
                if (walk.world !== this._avatarWorldKey() || walk.owner !== this.sessionOwnerKey || !this._avatarCanMove(entity)) {
                    this._stopAvatarMotion('Avatar movement context changed');
                    return;
                }
                this.avatarWalk = null;
                resolve({ ...this._avatarPose(), reached: false, blocked: true, reason: 'Movement timed out', requestedPosition: target });
                if (this._ownedEmbodiment()) this._setEmbodimentBusy(this.busy);
            }, 12_000);
        });
    },

    _ownedEmbodiment() {
        if (!this.spawnAvatar || this.avatarDisabled || this.disposed || this.embodimentSpaceChanging) return null;
        const owner = this.grid?.modules?.get('core.users')?.api?.getCurrentUser?.()?.publicKey;
        const entity = this.embodimentId && this.grid?.modules?.get('core.entities')?.api?.get?.(this.embodimentId);
        const activeIds = this.grid?.modules?.get('core.spaces')?.api?.getActiveEntityIds?.();
        return owner && (!this.embodimentOwner || owner === this.embodimentOwner)
            && entity?.data?.aiDevAgent === true && entity.data.owner === owner
            && (!activeIds || activeIds.has(entity.id)) ? entity : null;
    },

    _findEmbodimentInActiveSpace() {
        const owner = this.grid?.modules?.get('core.users')?.api?.getCurrentUser?.()?.publicKey;
        if (!owner || (this.embodimentOwner && this.embodimentOwner !== owner)) return null;
        const entities = this.grid.modules.get('core.entities')?.api;
        const activeIds = this.grid.modules.get('core.spaces')?.api?.getActiveEntityIds?.();
        return (entities?.getAll?.() || []).find(entity => entity.data?.aiDevAgent === true
            && entity.data.owner === owner && (!activeIds || activeIds.has(entity.id))) || null;
    },

    async _ensureEmbodiment({ summon = false } = {}) {
        if (this.disposed || this.avatarDisabled || !this.spawnAvatar || this.embodimentSpaceChanging) return null;
        if (this.embodimentPending) return this.embodimentPending;
        const ctx = this.ctx;
        const generation = this.embodimentGeneration;
        const entities = this.grid.modules.get('core.entities');
        const spaces = this.grid.modules.get('core.spaces')?.api;
        const owner = this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey;
        if (!entities?.api || !owner || (this.embodimentOwner && this.embodimentOwner !== owner)) return null;
        const current = () => this.ctx === ctx && !ctx?.signal?.aborted && !this.disposed
            && !this.avatarDisabled && this.spawnAvatar && !this.embodimentSpaceChanging
            && this.embodimentGeneration === generation
            && this.grid.modules.get('core.entities') === entities
            && this.grid.modules.get('core.spaces')?.api === spaces
            && this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey === owner;
        const pending = (async () => {
            let entity = this._ownedEmbodiment() || this._findEmbodimentInActiveSpace();
            if (!entity) {
                if (!summon) return null;
                const scene = this.grid.modules.get('core.scene');
                if (!scene?.camera) return null;
                const direction = scene.camera.getWorldDirection(new window.THREE.Vector3());
                const position = scene.camera.position.clone().addScaledVector(direction, 2.4);
                position.y = Math.max(0.75, position.y);
                const components = createAiDevEmbodimentComponents();
                components[0].properties.text = this._agentDisplayName();
                // The shared-world entry point checks the active layer's spawn
                // permission, including visitor access. Never borrow a peer's bot.
                entity = await this.grid.modules.get('core.ui')?.api?.spawnEntityFromData?.('core:capsule', {
                    position: { x: position.x, y: position.y, z: position.z },
                    scale: { x: 0.72, y: 0.72, z: 0.72 }, owner,
                    displayLabel: this._agentDisplayName(), color: '#18c7ff', opacity: 0.94,
                    bob: !this.avatarWalkMode, rotate: false, rotationSpeed: 90, movementLocked: true,
                    mutationAccess: { mode: 'owner', users: [] },
                    aiDevAgent: true, aiDevProvider: 'codex', components
                }, 'spawn AI Dev avatar', { signal: ctx?.signal, isCurrent: current });
                if (!current()) {
                    // Cancel only the exact object created by this operation.
                    // Lifecycle cleanup must not leave a late spawn behind.
                    if (entity?.data?.owner === owner && entity.data.aiDevAgent === true
                        && entities.api.get(entity.id) === entity) entities.api.remove(entity.id);
                    return null;
                }
            }
            if (!entity || !current()) return null;
            entity.data.aiDevNameLabel = normalizeAiDevNameLabel(this.nameLabel);
            if (ensureAiDevEmbodimentComponents(entity)) {
                this.grid.modules.get('core.components')?.api?.reconcileObject?.(entity);
                spaces?.commitEntityTransform?.(entity.id, { components: true });
            }
            this.embodimentId = entity.id;
            await this._restoreAvatar(entity);
            if (!current()) return null;
            this._setEmbodimentBusy(this.busy);
            return entity;
        })().catch(error => {
            if (current()) this._notify(error.message || 'Avatar could not be spawned');
            return null;
        });
        this.embodimentPending = pending;
        try { return await pending; }
        finally {
            if (this.ctx === ctx && this.embodimentPending === pending) {
                this.embodimentPending = null;
                this._syncPresentationControls();
            }
        }
    },

    async _removeEmbodiment(grid = this.grid) {
        this._stopAvatarMotion('Avatar removed');
        this.embodimentGeneration = (this.embodimentGeneration || 0) + 1;
        this.avatarWaveSequence = (this.avatarWaveSequence || 0) + 1;
        this.avatarPreviewClip = null;
        this.avatarOneShot = null;
        await this.embodimentPending;
        const entities = grid?.modules?.get('core.entities');
        const owner = this.embodimentOwner || grid?.modules?.get('core.users')?.api?.getCurrentUser?.()?.publicKey;
        const spaces = grid?.modules?.get('core.spaces')?.api;
        if (owner) spaces?.removeOwnedEntitiesByTag?.('aiDevAgent', owner);
        // These objects belong to the module. Teardown is deliberately
        // owner-scoped. The live pass also covers untracked pending objects
        // and older cores without persisted-layer cleanup support.
        if (owner) for (const entity of entities?.api?.getAll?.() || []) {
            if (entity.data?.aiDevAgent === true && entity.data.owner === owner) entities.api.remove(entity.id);
        }
        this.embodimentId = null;
        this._syncPresentationControls();
    },

    _syncThreadBusy() {
        this._setEmbodimentBusy([...this.threads.values()].some((thread) =>
            thread.activeTurnId || thread.turnStarting || this._threadHasPendingInput(thread)));
    },

    _threadHasPendingInput(thread) {
        return this._threadPendingInputs(thread).size > 0;
    },

    _threadPendingInputs(thread) {
        if (!(thread.pendingInputs instanceof Map)) thread.pendingInputs = new Map(
            [...messageDeliveries(this.events?.get(thread.threadId) || [])]
                .filter(([, event]) => ['queued', 'sending'].includes(event.delivery)));
        return thread.pendingInputs;
    },

    _setEmbodimentBusy(busy) {
        this.busy = busy === true;
        const entity = this._ownedEmbodiment();
        if (!entity) {
            if (this.busy) void this._ensureEmbodiment();
            this._renderAll();
            return;
        }
        const hasAvatar = entity.data.components?.some((component) => component.id === `ai-dev-avatar-${entity.id}`);
        const rotate = false;
        const bob = !hasAvatar && !this.avatarWalkMode;
        if (entity.data.rotate !== rotate || entity.data.bob !== bob || entity.data.displayLabel !== this._agentDisplayName()) {
            entity.data.displayLabel = this._agentDisplayName();
            entity.data.rotate = rotate;
            entity.data.bob = bob;
            this.grid.modules.get('core.spaces')?.api?.commitEntityTransform?.(entity.id);
        }
        entity.data.aiDevNameLabel = normalizeAiDevNameLabel(this.nameLabel);
        const labelChanged = ensureAiDevEmbodimentComponents(entity);
        const sign = entity.data.components?.find((component) => component.type === 'text-sign');
        const motion = entity.data.components?.find((component) => component.id === `ai-dev-avatar-motion-${entity.id}`);
        const clip = this.avatarWalk ? AVATAR_WALK_CLIP : this.busy ? AVATAR_THINKING_CLIP : AVATAR_IDLE_CLIP;
        let componentsChanged = labelChanged;
        if (!this.avatarPreviewClip && motion?.properties && motion.properties.clip !== clip) {
            motion.properties.clip = clip;
            componentsChanged = true;
        }
        const avatarLocomotion = !this.avatarPreviewClip && this.avatarWalkMode === true;
        const avatarFootPlanting = this.avatarWalkMode === true;
        if (motion?.properties && (motion.properties.avatarLocomotion !== avatarLocomotion || motion.properties.avatarFootPlanting !== avatarFootPlanting)) {
            motion.properties.avatarLocomotion = avatarLocomotion;
            motion.properties.avatarFootPlanting = avatarFootPlanting;
            componentsChanged = true;
        }
        const text = this.busy ? `${this._agentDisplayName()} · Working` : this._agentDisplayName();
        if (sign?.properties && sign.properties.text !== text) {
            sign.properties.text = text;
            componentsChanged = true;
        }
        if (componentsChanged) {
            this.grid.modules.get('core.components')?.api?.reconcileObject?.(entity);
            this.grid.modules.get('core.spaces')?.api?.commitEntityTransform?.(entity.id, { components: true });
        }
        this._renderAll();
    },

    _setNameLabel(value) {
        this.nameLabel = normalizeAiDevNameLabel(value);
        this.grid.storage?.set?.('nameLabel', this.nameLabel);
        this._setEmbodimentBusy(this.busy);
    },

    _agentDisplayName() { return this.agentName || 'AI Dev'; },

    _syncAgentName() {
        const name = this._agentDisplayName();
        this._syncPresentationControls();
        for (const button of this.launcherButtons || []) {
            button.title = `Open ${name}`;
            button.setAttribute('aria-label', button.title);
        }
        for (const win of this.grid.modules.get('core.ui')?.windowManager?.windows || []) {
            if (win.kind === WINDOW_KIND && win.title !== name) win.setTitle?.(name);
        }
        for (const view of this.views) {
            view.prompt.placeholder = `Message ${name}…`;
            view.prompt.setAttribute('aria-label', `Message ${name}`);
            view.busyIndicator.textContent = `● ${name} is working…`;
        }
    },

    _threadSettings() {
        return this.threads.get(this.currentThreadId) || this.draftThreadSettings
            || { model: null, effort: 'high', serviceTier: 'default' };
    },

    _fastTier(model) {
        const selected = this.models.find(item => model ? item.id === model : item.isDefault);
        return selected?.serviceTiers?.find(tier => tier.id === 'priority');
    },

    async _saveThreadSettings(view, updates) {
        const ctx = this.ctx;
        const threadId = this.currentThreadId;
        const thread = this.threads.get(threadId);
        if (this.threadSettingsPending.has(threadId)) return;
        const previous = this._threadSettings();
        const settings = {
            model: previous.model || null, effort: previous.effort || 'high',
            serviceTier: previous.serviceTier || 'default', ...updates
        };
        if (!this._fastTier(settings.model)) settings.serviceTier = 'default';
        if (!thread) {
            this.draftThreadSettings = settings;
            this._renderAll();
            return;
        }
        this.threadSettingsPending.add(threadId);
        this._renderAll();
        try {
            const result = await this._request('thread/settings', { threadId, ...settings });
            if (this.ctx !== ctx || this.disposed || this.threads.get(threadId) !== thread) return;
            Object.assign(thread, result);
        } catch (error) { if (this.ctx === ctx && !this.disposed) this._notify(error.message); }
        finally {
            if (this.ctx === ctx && !this.disposed) {
                this.threadSettingsPending.delete(threadId);
                this._renderAll();
            }
        }
    },

    _syncEffortOptions(view) {
        const selected = this.models.find((candidate) => view.model.value ? candidate.id === view.model.value : candidate.isDefault);
        const efforts = selected?.supportedReasoningEfforts?.length
            ? selected.supportedReasoningEfforts
            : ALLOWED_EFFORTS;
        const previous = view.effort.value;
        const signature = JSON.stringify(efforts);
        // Preserve open native menus during streaming and status updates.
        if (view.effortOptionsSignature !== signature) {
            view.effort.replaceChildren(...efforts.map(effort => new Option(effort, effort)));
            view.effortOptionsSignature = signature;
        }
        view.effort.value = efforts.includes(previous)
            ? previous
            : selected?.defaultReasoningEffort || efforts[0] || 'high';
    },

    _renderAll() {
        this._syncAgentName();
        for (const view of this.views) this._renderView(view);
    },

    _renderWorkspace(view, connected) {
        this._setViewTab(view, view.activeTab);
        setButtonEnabled(view.refreshWorkspace, connected && !this.workspaceRefreshing);
        const count = this.workspaceFiles.length;
        const visibleFiles = filterAndSortWorkspaceFiles(this.workspaceFiles, {
            query: view.workspaceQuery,
            sortBy: view.workspaceSortBy,
            sortDir: view.workspaceSortDir
        });
        const visibleBytes = visibleFiles.reduce((sum, file) => sum + file.size, 0);
        view.workspaceSearch.value = view.workspaceQuery;
        view.workspaceSort.value = view.workspaceSortBy;
        view.workspaceSort.disabled = count < 2;
        view.workspaceSort.style.opacity = count < 2 ? '0.5' : '1';
        view.workspaceSortDirection.textContent = view.workspaceSortDir === 'asc' ? '↑' : '↓';
        view.workspaceSortDirection.title = view.workspaceSortDir === 'asc'
            ? 'Sort descending'
            : 'Sort ascending';
        view.workspaceSortDirection.setAttribute(
            'aria-label',
            view.workspaceSortDirection.title
        );
        setButtonEnabled(view.workspaceSortDirection, count > 1);
        const summaryCount = view.workspaceQuery ? count : visibleFiles.length;
        view.workspaceStatus.textContent = this.workspaceRefreshing
            ? 'Refreshing…'
            : `${visibleFiles.length}${view.workspaceQuery ? ` of ${count}` : ''} ` +
                `file${summaryCount === 1 ? '' : 's'} · ${formatBytes(visibleBytes)}` +
                (this.workspaceFilesTruncated ? ' · bounded list truncated' : '') +
                (view.workspaceQuery && !visibleFiles.length ? ' · no matches' : '');

        view.workspaceList.replaceChildren();
        if (!visibleFiles.length && !this.workspaceRefreshing) {
            const empty = makeElement(
                'div',
                '',
                'padding:20px 10px;color:#7f899f;text-align:center;font-size:11px;'
            );
            empty.textContent = view.workspaceQuery
                ? `No files match “${view.workspaceQuery}”.`
                : connected
                    ? 'No workspace files are available.'
                    : 'Connect AI Dev to browse its private workspace.';
            view.workspaceList.append(empty);
        }
        for (const file of visibleFiles) {
            const selected = file.path === this.workspaceSelectedPath;
            const cached = this.workspaceFileCache.get(file.path);
            const badge = workspaceFileBadge(file);
            const modified = formatWorkspaceModifiedAt(file.modifiedAt);
            const row = makeElement(
                'div',
                '',
                'display:grid;grid-template-columns:minmax(0,1fr) 74px 50px 24px;gap:6px;' +
                `align-items:center;padding:6px 8px;border-bottom:1px solid #232838;` +
                `box-shadow:${selected ? 'inset 2px 0 #72a7e8' : 'none'};` +
                `background:${selected ? '#1a2940' : '#131722'};cursor:pointer;`
            );
            row.setAttribute('role', 'option');
            row.setAttribute('aria-selected', selected ? 'true' : 'false');
            row.setAttribute(
                'aria-label',
                `${file.path}, ${workspaceFileType(file)}, ${formatBytes(file.size)}, ${modified.full}`
            );
            row.tabIndex = 0;
            row.draggable = !!cached?.file;
            row.title = cached?.file
                ? `${file.path}\n${workspaceFileType(file)} · ${formatBytes(file.size)} · ${modified.full}\nDrag into the space to create a Grid file entity`
                : `${file.path}\n${workspaceFileType(file)} · ${formatBytes(file.size)} · ${modified.full}\nSelect this file to load it before dragging`;
            const identity = makeElement(
                'div',
                '',
                'display:grid;grid-template-columns:27px minmax(0,1fr);gap:6px;align-items:center;min-width:0;'
            );
            const icon = makeElement(
                'span',
                '',
                `display:flex;align-items:center;justify-content:center;width:25px;height:25px;` +
                `border:1px solid ${badge.color}55;border-radius:4px;background:${badge.color}12;` +
                `color:${badge.color};font:700 8px ui-monospace,monospace;`
            );
            icon.textContent = badge.label;
            const labels = makeElement('div', '', 'min-width:0;');
            const name = makeElement(
                'div',
                '',
                'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#dce5f5;font-size:11px;'
            );
            name.textContent = file.name;
            const metadata = makeElement(
                'div',
                '',
                'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#768198;font-size:9px;'
            );
            const parentPath = file.path.includes('/')
                ? file.path.slice(0, file.path.lastIndexOf('/'))
                : '';
            const categoryLabel = file.category === 'import'
                ? 'imported'
                : file.category === 'reference'
                    ? 'reference'
                    : '';
            metadata.textContent = [
                parentPath,
                workspaceFileType(file),
                categoryLabel,
                cached?.file ? 'cached' : ''
            ].filter(Boolean).join(' · ');
            labels.append(name, metadata);
            identity.append(icon, labels);
            const modifiedCell = makeElement(
                'div',
                '',
                'min-width:0;color:#9aa5b8;font-size:9px;line-height:1.35;'
            );
            const modifiedDate = makeElement(
                'div',
                '',
                'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;'
            );
            modifiedDate.textContent = modified.date;
            const modifiedTime = makeElement(
                'div',
                '',
                'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#657188;'
            );
            modifiedTime.textContent = modified.time;
            modifiedCell.title = modified.full;
            modifiedCell.append(modifiedDate, modifiedTime);
            const size = makeElement(
                'div',
                '',
                'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:right;' +
                'color:#8c98ad;font-size:9px;'
            );
            size.textContent = formatBytes(file.size);
            const fileMenu = button('⋯', `Actions for ${file.name}`);
            fileMenu.setAttribute('aria-label', `Actions for ${file.name}`);
            fileMenu.style.padding = '1px 5px';
            fileMenu.style.borderColor = 'transparent';
            fileMenu.style.background = 'transparent';
            row.append(identity, modifiedCell, size, fileMenu);
            const select = () => void this._selectWorkspaceFile(file.path);
            row.onclick = select;
            row.onkeydown = (event) => {
                if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
                    event.preventDefault();
                    const rect = row.getBoundingClientRect();
                    this._showWorkspaceFileMenu(file, rect.right - 8, rect.top + 8);
                    return;
                }
                if (event.key !== 'Enter' && event.key !== ' ') return;
                event.preventDefault();
                select();
            };
            row.oncontextmenu = (event) => {
                event.preventDefault();
                event.stopPropagation();
                this._showWorkspaceFileMenu(file, event.clientX, event.clientY);
            };
            fileMenu.onclick = (event) => {
                event.preventDefault();
                event.stopPropagation();
                const rect = fileMenu.getBoundingClientRect();
                this._showWorkspaceFileMenu(file, rect.right, rect.bottom + 2);
            };
            row.ondragstart = (event) => {
                const ready = this.workspaceFileCache.get(file.path);
                if (!ready?.file || !event.dataTransfer) {
                    event.preventDefault();
                    this._notify('Select the file and wait for its preview before dragging');
                    return;
                }
                event.dataTransfer.setData(
                    AI_DEV_WORKSPACE_FILE_MIME,
                    JSON.stringify({ path: file.path })
                );
                event.dataTransfer.effectAllowed = 'copy';
            };
            view.workspaceList.append(row);
        }

        const preview = this.workspacePreview;
        if (preview?.loading) {
            view.workspacePreviewName.textContent = preview.record.name;
            view.workspacePreviewMeta.textContent = 'Loading bounded preview…';
            view.workspacePreview.textContent = 'Loading…';
        } else if (preview?.error) {
            view.workspacePreviewName.textContent = preview.record?.name || 'Workspace file';
            view.workspacePreviewMeta.textContent = preview.record?.path || '';
            view.workspacePreview.textContent = preview.error;
        } else if (preview?.record) {
            view.workspacePreviewName.textContent = preview.record.name;
            const previewLocation = preview.record.category === 'import'
                ? 'Imported file'
                : preview.record.category === 'reference'
                    ? 'Reference'
                    : preview.record.path;
            const modified = formatWorkspaceModifiedAt(preview.record.modifiedAt);
            view.workspacePreviewMeta.textContent = [
                previewLocation,
                formatBytes(preview.file?.size ?? preview.record.size),
                workspaceFileType(preview.record),
                modified.full
            ].filter(Boolean).join(' · ');
            view.workspacePreview.textContent = preview.text !== null
                ? `${preview.text}${preview.previewTruncated ? '\n\n… preview truncated' : ''}`
                : 'Binary preview is not rendered. Download, drag, or place the exact file bytes.';
        } else {
            view.workspacePreviewName.textContent = 'Select a file';
            view.workspacePreviewMeta.textContent = 'Files are read only when selected.';
            view.workspacePreview.textContent = 'Select a workspace file to preview it.';
        }

        const review = this.review;
        view.reviewMeta.textContent = review
            ? [
                `Reviewed: ${review.name || review.path || 'shared source'}`,
                review.moduleId || 'missing exported manifest id',
                shortIntegrity(review.integrity) || 'integrity pending',
                review.checking
                    ? 'checking syntax…'
                    : review.testOk
                        ? 'syntax valid'
                        : review.testOutput || 'not tested'
            ].join(' · ')
            : 'Select a JavaScript module file, then Review and Syntax test to enable loading.';
        const loadReason = !review?.source ? 'Review a JavaScript module first'
            : !review.moduleId ? 'The source needs a literal exported external-module manifest ID'
                : review.checking ? 'Wait for the syntax check to finish'
                    : !review.testOk ? 'Syntax-test the exact reviewed source before loading'
                        : review.applying ? 'The reviewed module is being loaded' : '';
        if (view.loadSession) view.loadSession.title = loadReason || 'Run the exact reviewed source for this session';
        if (view.installReview) view.installReview.title = loadReason || 'Run and persist the exact reviewed source';

        const selectedRecord = this.workspaceFiles.find(
            (file) => file.path === this.workspaceSelectedPath
        );
        const selectedReady = !!(
            selectedRecord && this.workspaceFileCache.get(selectedRecord.path)?.file
        );
        const reviewable = selectedReady && isJavaScriptWorkspaceFile(selectedRecord)
            && selectedRecord.size <= MAX_REVIEW_SOURCE_BYTES;
        setButtonEnabled(view.reviewFile, reviewable && !review?.applying);
        setButtonEnabled(
            view.syntaxTest,
            connected && !!review?.source && !review.checking && !review.applying
        );
        setButtonEnabled(
            view.loadSession,
            !!review?.source && review.testOk && !!review.moduleId && !review.applying
        );
        setButtonEnabled(
            view.installReview,
            !!review?.source && review.testOk && !!review.moduleId && !review.applying
        );
        setButtonEnabled(view.downloadWorkspace, selectedReady);
        setButtonEnabled(view.placeWorkspace, selectedReady);
        // Removal needs only a listed path, never loaded bytes.
        setButtonEnabled(
            view.deleteWorkspace,
            connected && !this.workspaceRefreshing && !!selectedRecord &&
                !isManagedWorkspaceFile(selectedRecord.path)
        );
        // The server refuses to clear the sandbox under a running Codex turn,
        // and an in-flight upload would land in the rebuilt one.
        const uploading = this._hasPendingFileTransfers();
        setButtonEnabled(
            view.resetWorkspace,
            connected && !this.workspaceRefreshing && !this.busy && !uploading
        );
        view.resetWorkspace.title = this.busy
            ? 'Stop the active Codex turn before resetting the workspace'
            : uploading
                ? 'Wait for the pending file uploads to finish before resetting'
                : 'Delete every workspace file and restore the default sandbox';
    },

    _setupTranscript(view) {
        view.transcript.onscroll = () => {
            const state = view.transcriptStates.get(view.renderedThreadId);
            if (!state || view.renderingTranscript) return;
            state.follow = view.transcript.scrollHeight - view.transcript.scrollTop - view.transcript.clientHeight < 40;
            state.scrollTop = view.transcript.scrollTop;
            view.jumpBottom.hidden = state.follow;
        };
        view.jumpBottom.onclick = () => {
            const state = view.transcriptStates.get(view.renderedThreadId);
            if (state) state.follow = true;
            view.transcript.scrollTop = view.transcript.scrollHeight;
            view.jumpBottom.hidden = true;
        };
        if (typeof ResizeObserver === 'function') {
            view.transcriptResize = new ResizeObserver(() => {
                if (view.disposed || view.activeTab === 'workspace' || !view.transcript.clientHeight) return;
                const state = view.transcriptStates.get(view.renderedThreadId);
                if (state?.follow) view.transcript.scrollTop = view.transcript.scrollHeight;
                if (state) view.jumpBottom.hidden = state.follow
                    || view.transcript.scrollHeight <= view.transcript.clientHeight + 40;
            });
            view.transcriptResize.observe(view.transcript);
        }
    },

    _createCopyButton(view, text, label, { iconOnly = false, codeBlock = false } = {}) {
        const control = iconOnly ? iconActionButton(label,codeBlock?'ai-dev-code-copy':'ai-dev-message-copy') : button('Copy', label);
        control.setAttribute('aria-label', label);
        if(!iconOnly)control.style.cssText += ';flex-shrink:0;padding:3px 7px;font:11px system-ui;';
        const paint = status => {
            if (!iconOnly) { control.textContent = status; return; }
            control.title = status === 'Copy' ? label : status;
            control.setAttribute('aria-label', status === 'Copy' ? label : `${label}: ${status}`);
            if (status === 'Copy') delete control.dataset.copyFeedback;
            else control.dataset.copyFeedback = status;
            control.replaceChildren(actionIcon(status === 'Copied' ? 'M5 12l4 4L19 6' : status === 'Copy failed'
                ? 'M6 6l12 12M6 18L18 6' : 'M8 5V3a1 1 0 0 1 1-1h11a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1h-2M4 8h11a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1Z'));
        };
        if (iconOnly) {
            paint('Copy');
        }
        const ctx = this.ctx;
        const available = () => !this.disposed && !view.disposed && this.ctx === ctx && !ctx?.signal?.aborted;
        control.onclick = async () => {
            if (!available() || control.disabled) return;
            control.disabled = true;
            try {
                if (typeof globalThis.navigator?.clipboard?.writeText !== 'function') {
                    throw new Error('Clipboard access is unavailable');
                }
                await globalThis.navigator.clipboard.writeText(String(text || ''));
                if (available()) paint('Copied');
            } catch (error) {
                if (available()) {
                    paint('Copy failed');
                    this._notify(`Could not copy: ${error.message}`);
                }
            } finally {
                if (available()) ctx.setTimeout(() => {
                    if (!available()) return;
                    paint('Copy');
                    control.disabled = false;
                }, 1500);
            }
        };
        return control;
    },

    _canEditMessage(view,item,threadId=this._displayThreadId(view)) {
        const thread=this.threads.get(threadId);
        return this.supportsMessageEditing&&this.status.connected===true&&this.status.authenticated===true&&!view.disposed&&!view.messageEdit&&
            item.role==='user'&&Number.isSafeInteger(item.event?.sequence)&&!['queued','sending','cancelled','failed'].includes(item.delivery)&&
            thread&&!thread.parentThreadId&&!thread.delegated&&!thread.activeTurnId&&!thread.turnStarting&&!this._threadHasPendingInput(thread)&&
            !this._subagents(threadId).some(t=>t.activeTurnId||t.turnStarting);
    },

    _openMessageEditor(view,item,threadId) {
        if(!this._canEditMessage(view,item,threadId))return;
        const root=makeElement('div','','display:flex;flex-direction:column;gap:8px;min-width:0;');
        const prompt=makeElement('textarea','','box-sizing:border-box;width:100%;min-height:130px;max-height:300px;resize:vertical;background:#111522;color:#eef;border:1px solid #4a5268;border-radius:6px;padding:9px;font:13px/1.5 system-ui;');
        prompt.value=item.text;prompt.setAttribute('aria-label','Edit message');
        const note=makeElement('div','','color:#b0bbce;font-size:11px;');
        note.textContent='Save & resend adds a version in the same chat. Use the arrows below the message to switch versions and their replies. Previous world and file changes remain.'+
            (item.attachments?.length?' Reattach any files you want included with the revised message.':'');
        const controls=makeElement('div','','display:flex;align-items:center;gap:6px;flex-wrap:wrap;');
        const attach=button('Attach files'),cancel=button('Cancel'),send=button('Save & resend');
        const fileInput=makeElement('input');fileInput.type='file';fileInput.multiple=true;fileInput.style.display='none';
        const attachmentTray=makeElement('div','','display:flex;gap:5px;flex-wrap:wrap;');
        const error=makeElement('div','','color:#ffb9c0;font-size:11px;');error.setAttribute('role','status');
        const edit={isMessageEditor:true,parentView:view,threadId,sequence:item.event.sequence,originalText:item.text,activeVersionId:this.threads.get(threadId)?.messageVersions?.activeId||null,id:crypto.randomUUID(),
            root,prompt,note,attach,cancel,send,error,fileInput,attachmentTray,attachments:[],uploadingFiles:0,fileTasks:new Set(),disposed:false};
        controls.append(attach,cancel,send);root.append(prompt,note,attachmentTray,error,controls,fileInput);
        attach.onclick=()=>{if(!edit.sendingPrompt)fileInput.click();};
        fileInput.onchange=()=>{if(!edit.sendingPrompt)void this._queueFiles(edit,fileInput.files);fileInput.value='';};
        prompt.onpaste=event=>this._handleLargePaste(edit,event);
        prompt.oninput=()=>this._renderMessageEditor(edit);
        prompt.onkeydown=event=>{event.stopPropagation();if(event.key==='Escape'&&!edit.sendingPrompt){event.preventDefault();void this._cancelMessageEdit(view);}else if(event.key==='Enter'&&(event.metaKey||event.ctrlKey)){event.preventDefault();void this._resendMessageEdit(edit);}};
        cancel.onclick=()=>void this._cancelMessageEdit(view);send.onclick=()=>void this._resendMessageEdit(edit);
        view.messageEdit=edit;this._renderView(view);prompt.focus?.();
    },

    _renderMessageEditor(edit) {
        if(edit.disposed)return;
        const busy=!!edit.sendingPrompt;
        edit.prompt.disabled=busy;setButtonEnabled(edit.attach,!busy&&!edit.uploadingFiles);
        setButtonEnabled(edit.cancel,!busy);
        setButtonEnabled(edit.send,!busy&&!edit.uploadingFiles&&!!(edit.prompt.value.trim()||edit.attachments.length)&&this.status.connected===true);
        edit.send.textContent=busy?'Sending…':'Save & resend';
        edit.error.textContent=edit.errorText||'';
        edit.attachmentTray.replaceChildren();
        for(const attachment of edit.attachments){const chip=button(`${attachment.name} ×`,'Remove attachment');chip.disabled=busy;chip.onclick=()=>{if(!edit.sendingPrompt)void this._removeAttachedFile(edit,attachment.attachmentId);};edit.attachmentTray.append(chip);}
        if(edit.uploadingFiles){const pending=makeElement('span');pending.textContent=`Uploading ${edit.uploadingFiles}…`;edit.attachmentTray.append(pending);}
    },

    async _cancelMessageEdit(view) {
        const edit=view.messageEdit;if(!edit||edit.sendingPrompt)return;
        view.messageEdit=null;void this._disposeView(edit);
        if(view.activeTab==='archive'&&!this.threads.get(edit.threadId)?.archived){this.currentThreadId=edit.threadId;this._setViewTab(view,'chat');}
        if(!view.disposed)this._renderView(view);
    },

    async _resendMessageEdit(edit) {
        if(edit.disposed||edit.sendingPrompt||edit.uploadingFiles||edit.convertingPaste)return;
        const ctx=this.ctx,view=edit.parentView;
        const current=()=>this.ctx===ctx&&!this.disposed&&!edit.disposed&&!view.disposed&&view.messageEdit===edit&&!ctx?.signal?.aborted;
        const prompt=edit.prompt.value.trim()||(edit.attachments.length?'Please review the attached revised message.':'');
        if(!prompt)return;
        if(prompt.length>MAX_PROMPT_CHARACTERS){edit.errorText=inputLimitMessage(prompt.length,MAX_PROMPT_CHARACTERS);this._renderMessageEditor(edit);return;}
        edit.sendingPrompt=true;edit.errorText='';this._renderMessageEditor(edit);
        try{
            if(!edit.preparedThreadId){
                const result=await this._request('thread/edit',{threadId:edit.threadId,sequence:edit.sequence,expectedText:edit.originalText,editId:edit.id,activeVersionId:edit.activeVersionId});
                if(!current())return;
                this.threads.set(result.source.threadId,{...this.threads.get(result.source.threadId),...result.source});
                this.threads.set(result.thread.threadId,{...this.threads.get(result.thread.threadId),...result.thread});
                edit.preparedThreadId=result.thread.threadId;
            }
            const attachmentIds=edit.attachments.map(a=>a.attachmentId);
            const payload={threadId:edit.preparedThreadId,prompt,attachmentIds,delivery:'queue'};
            if(JSON.stringify(edit.lastSubmission?.payload)!==JSON.stringify(payload))edit.lastSubmission={payload,messageId:crypto.randomUUID()};
            const result=await this._request('message/send',{...payload,messageId:edit.lastSubmission.messageId});
            if(!current())return;
            if(['failed','cancelled'].includes(result?.delivery)){edit.lastSubmission=null;throw new Error('The revised message was not delivered. Try again when ready.');}
            edit.attachments=edit.attachments.filter(a=>!attachmentIds.includes(a.attachmentId));
            view.messageEdit=null;void this._disposeView(edit);
            this.currentThreadId=edit.preparedThreadId;
            for(const open of this.views)this._setViewTab(open,'chat');
            this._renderAll();
        }catch(error){if(current()){edit.errorText=error.message;this._renderMessageEditor(edit);}}
        finally{edit.sendingPrompt=false;if(current())this._renderMessageEditor(edit);}
    },

    _canSwitchMessageVersion(view,threadId) {
        const thread=this.threads.get(threadId);
        return this.supportsMessageVersions&&this.status.connected===true&&this.status.authenticated===true&&!view.disposed&&!view.messageEdit&&
            thread&&!thread.parentThreadId&&!thread.delegated&&!thread.activeTurnId&&!thread.turnStarting&&
            !this._threadHasPendingInput(thread)&&!this.versionSwitches?.has(threadId)&&
            !this._subagents(threadId).some(t=>t.activeTurnId||t.turnStarting);
    },

    async _switchMessageVersion(view,threadId,control,versionId) {
        if(!versionId||!this._canSwitchMessageVersion(view,threadId))return;
        const ctx=this.ctx;
        this.versionSwitches ||= new Set();const pending=this.versionSwitches;pending.add(threadId);this._renderAll();
        const current=()=>this.ctx===ctx&&!this.disposed&&!ctx?.signal?.aborted;
        try{
            const result=await this._request('thread/version',{threadId,groupId:control.groupId,versionId,
                activeVersionId:this.threads.get(threadId)?.messageVersions?.activeId});
            if(current()&&!view.disposed&&result?.thread)this.threads.set(threadId,{...this.threads.get(threadId),...result.thread});
        }catch(error){if(current())this._notify(`Could not switch message versions: ${error.message}`);}
        finally{pending.delete(threadId);if(current())this._renderAll();}
    },

    _renderTranscript(view) {
        const readOnly=view.activeTab==='archive';
        if (['workspace','settings'].includes(view.activeTab) || (readOnly&&!this.threads.get(view.archiveReadingThreadId)?.archived&&!view.messageEdit) || view.disposed) return;
        const displayedThreadId = this._displayThreadId(view);
        // Each view remembers each thread independently. Keep keyed rows in the
        // DOM while streaming so selections, expanded activity and form inputs
        // survive unrelated updates.
        const element = view.transcript;
        view.transcriptStates ||= new Map();
        view.transcriptRows ||= new Map();
        const transcriptStateKey=`${displayedThreadId}:${this.threads.get(displayedThreadId)?.messageVersions?.activeId||''}`;
        const switched = view.renderedVersionKey !== transcriptStateKey;
        const oldState = view.transcriptStates.get(view.renderedVersionKey);
        if (oldState) oldState.scrollTop = element.scrollTop;
        if (switched) view.transcriptRows.clear();
        view.renderedThreadId = displayedThreadId;
        view.renderedVersionKey=transcriptStateKey;
        let state = view.transcriptStates.get(transcriptStateKey);
        if (!state) {
            state = { follow: true, scrollTop: 0, count: TRANSCRIPT_PAGE_SIZE, expanded: new Set(), start: null };
            view.transcriptStates.set(transcriptStateKey, state);
        }
        const authenticated = this.status.authenticated === true;
        const allItems = projectTranscriptEvents(this.events.get(displayedThreadId) || []);
        const pendingControl=this.threads.get(displayedThreadId)?.messageVersions?.controls.find(c=>c.sequence===null);
        if(pendingControl&&!view.messageEdit)allItems.push({type:'message',role:'user',text:'This edited version has not been sent.',event:{sequence:null}});
        const pendingEdit=view.messageEdit;
        if(pendingEdit?.threadId===displayedThreadId&&!allItems.some(i=>i.event?.sequence===pendingEdit.sequence)) {
            allItems.push({type:'message',role:'user',text:pendingEdit.originalText,event:{sequence:pendingEdit.sequence}});
        }
        const liveThread=this.threads.get(displayedThreadId);
        const startingInput = liveThread && ((view.sendingPrompt && displayedThreadId===this.currentThreadId) || [...this._threadPendingInputs(liveThread).values()].some(input=>input.delivery==='sending'));
        if ((liveThread?.turnStarting||liveThread?.activeTurnId||startingInput) && !allItems.some(i=>i.type==='activity'&&i.working)) {
            allItems.push({type:'activity',key:`${displayedThreadId}:${liveThread.activeTurnId||'pending'}`,entries:[],working:true});
        }
        // Once the user reveals history, keep its starting row fixed as new
        // messages arrive instead of sliding an N-item window underneath them.
        const itemKey = item => ['activity','reasoning'].includes(item.type) ? `${item.type}:${item.key}`
            : `${item.type}:${item.event?.requestId || item.event?.firstSequence || item.event?.sequence || allItems.indexOf(item)}`;
        const previousStart = state.start === null ? -1 : allItems.findIndex(item => itemKey(item) === state.start);
        const start = previousStart >= 0 ? Math.min(previousStart, Math.max(0, allItems.length - state.count))
            : Math.max(0, allItems.length - state.count);
        const items = allItems.slice(start);
        state.start = items.length ? itemKey(items[0]) : null;
        const anchor = !switched && !state.follow ? [...element.children].find(node =>
            node.offsetTop + node.offsetHeight > element.scrollTop) : null;
        const anchorKey = anchor?.dataset.transcriptKey;
        const anchorOffset = anchor ? anchor.offsetTop - element.scrollTop : 0;
        const priorScroll = switched ? state.scrollTop : element.scrollTop;
        const nodes = [], rows = new Map();
        let rowKey = 'empty', rowSignature = '';
        const appendRow = node => {
            node.dataset.transcriptKey = rowKey;
            nodes.push(node);
            rows.set(rowKey, { node, signature: rowSignature || view.transcriptRows.get(rowKey)?.signature });
            rowSignature = '';
        };
        if (start > 0) {
            rowKey = 'older';
            const older = button(`Load earlier messages (${start})`, 'Load earlier messages');
            older.onclick = () => { state.count = items.length + TRANSCRIPT_PAGE_SIZE; this._renderTranscript(view); };
            appendRow(older);
        } else if (this.chatHistories?.get(displayedThreadId)?.truncated) {
            rowKey = 'truncated';
            const notice = makeElement('p', '', 'color:#9aa6bc;font-size:11px;');
            notice.textContent = 'Earlier history exceeded the local storage limit. This is the retained conversation.';
            appendRow(notice);
        }
        if (!items.length) {
            const empty = makeElement('div', '', 'padding:36px 20px;color:#7f899f;text-align:center;');
            empty.textContent = readOnly ? 'No saved messages in this conversation.' : authenticated
                ? 'What should we make in Grid?'
                : 'Connect and sign in to Codex. OAuth stays in the local app-server.';
            appendRow(empty);
        }
        for (const item of items) {
            rowKey = ['activity','reasoning'].includes(item.type) ? `${item.type}:${item.key}`
                : `${item.type}:${item.event?.requestId || item.event?.firstSequence || item.event?.sequence || items.indexOf(item)}`;
            const editing=view.messageEdit?.threadId===displayedThreadId&&view.messageEdit?.sequence===item.event?.sequence?view.messageEdit:null;
            const canEdit=item.type==='message'&&this._canEditMessage(view,item,displayedThreadId);
            const version=item.type==='message'&&item.role==='user'&&this.supportsMessageVersions ? liveThread?.messageVersions?.controls.find(c=>c.sequence===item.event?.sequence) : null;
            const canSwitch=version&&this._canSwitchMessageVersion(view,displayedThreadId);
            const signature = JSON.stringify([readOnly,item,editing?.id,!!canEdit,version,!!canSwitch]);
            const cached = view.transcriptRows.get(rowKey);
            if (cached?.signature === signature) {
                appendRow(cached.node);
                continue;
            }
            rowSignature = signature;
            if (item.type === 'message') {
                const mine = item.role === 'user';
                const row = makeElement('div', '', `display:flex;margin:0 0 14px;justify-content:${mine ? 'flex-end' : 'flex-start'};`);
                const message = makeElement('div', 'ai-dev-message', `max-width:${mine ? '82%' : '92%'};min-width:0;`);
                const bubble = makeElement(
                    'div',
                    '',
                    `padding:${mine ? '9px 11px' : '5px 2px'};border-radius:12px;` +
                    (mine
                        ? 'border:1px solid #31527b;background:#18314d;color:#f0f5ff;'
                        : 'color:#e5eaf3;')
                );
                const label = makeElement('div', '', `margin-bottom:4px;color:${mine ? '#a9c9ee' : '#89d3ef'};font-size:11px;font-weight:650;`);
                label.textContent = mine ? 'You' : (this.threads.get(view.renderedThreadId)?.agentName || this._agentDisplayName());
                const content = makeElement('div', '', 'word-break:break-word;font:13px/1.58 system-ui;');
                if(editing){content.append(editing.root);this._renderMessageEditor(editing);}
                else appendRichText(content, item.text, (text, title, options) => this._createCopyButton(view, text, title, options));
                bubble.append(label, content);
                if (mine && item.delivery && item.delivery !== 'sent') {
                    const delivery = makeElement('div', '', 'margin-top:5px;font-size:11px;color:#d3bc8b;');
                    delivery.textContent = `${({ queued: 'Queued', sending: 'Sending', cancelled: 'Cancelled', failed: 'Not delivered' })[item.delivery] || item.delivery}${item.deliveryReason ? ` · ${item.deliveryReason}` : ''}`;
                    bubble.append(delivery);
                }
                if (item.attachments?.length) {
                    const files = makeElement('div', '', 'display:flex;gap:5px;flex-wrap:wrap;margin-top:6px;');
                    for (const attachment of item.attachments) {
                        const file = makeElement('span', '', 'padding:3px 6px;border:1px solid #3d5d7e;border-radius:6px;color:#b9dafb;font-size:10px;');
                        file.textContent = `${attachment.name} · ${formatBytes(attachment.size)}`;
                        files.append(file);
                    }
                    bubble.append(files);
                }
                const actions = makeElement('div', 'ai-dev-message-actions', `display:flex;gap:4px;justify-content:${mine ? 'flex-end' : 'flex-start'};margin-top:4px;`);
                actions.append(this._createCopyButton(view, item.text, 'Copy message', { iconOnly: true }));
                if(canEdit){
                    const edit=iconActionButton('Edit message');edit.append(actionIcon('M15 5l4 4M4 20l4-1L20 7a2.8 2.8 0 0 0-4-4L4 15l-1 6Z'));
                    edit.onclick=()=>this._openMessageEditor(view,item,displayedThreadId);actions.append(edit);
                }
                const footer=makeElement('div','',`display:flex;gap:8px;align-items:center;justify-content:${mine?'flex-end':'flex-start'};`);
                footer.append(actions);
                if(version&&version.total>1){
                    const nav=makeElement('div','ai-dev-message-versions','display:flex;align-items:center;gap:2px;margin-top:4px;color:#aebbd0;font-size:11px;');
                    nav.setAttribute('role','group');nav.setAttribute('aria-label',`Message version ${version.index} of ${version.total}`);
                    const previous=iconActionButton('Previous message version'),next=iconActionButton('Next message version');
                    previous.append(actionIcon('M14 5l-7 7 7 7'));next.append(actionIcon('M10 5l7 7-7 7'));
                    setButtonEnabled(previous,!!canSwitch&&!!version.previousId);setButtonEnabled(next,!!canSwitch&&!!version.nextId);
                    previous.onclick=()=>void this._switchMessageVersion(view,displayedThreadId,version,version.previousId);
                    next.onclick=()=>void this._switchMessageVersion(view,displayedThreadId,version,version.nextId);
                    const counter=makeElement('span');counter.textContent=`${version.index} / ${version.total}`;
                    nav.append(previous,counter,next);footer.append(nav);
                }
                message.append(bubble, footer);
                row.append(message);
                appendRow(row);
                continue;
            }

            if (item.type==='reasoning') {
                const details=makeElement('details','','margin:0 0 13px;color:#aeb8ca;font-size:12px;');
                const summary=makeElement('summary','','cursor:pointer;color:#a5badb;');summary.textContent='Reasoning summary';
                const body=makeElement('div','','white-space:pre-wrap;overflow-wrap:anywhere;padding:10px;border-left:1px solid #30394c;line-height:1.5;');body.textContent=item.text;
                details.open=cached?.node.open||state.expanded.has(rowKey);
                const reasoningKey=rowKey;
                details.ontoggle=()=>{if(details.open)state.expanded.add(reasoningKey);else state.expanded.delete(reasoningKey);};
                details.append(summary,body);appendRow(details);continue;
            }

            if (item.type === 'activity') {
                const details = makeElement('details', '', 'margin:0 0 13px;color:#9aa6bc;font-size:11px;');
                const summary = makeElement('summary', '', 'cursor:pointer;user-select:none;color:#8f9bb2;');
                summary.textContent = `Activity · ${item.working ? 'working' : item.status || 'completed'} · ${item.entries.length} ${item.entries.length === 1 ? 'step' : 'steps'}`;
                const activityBody = makeElement('div', '', 'margin:6px 0 0 10px;padding-left:9px;border-left:1px solid #2f3544;');
                if(!item.entries.length){const waiting=makeElement('div');waiting.textContent=item.working?'Waiting for reasoning or tool activity…':'No tool activity was reported for this response.';activityBody.append(waiting);}
                for (const entry of item.entries) {
                    const entryWrap = makeElement('div', '', 'margin:0 0 7px;');
                    const entryLabel = makeElement('div', '', 'margin-bottom:2px;color:#aeb8ca;font-weight:650;');
                    entryLabel.textContent = entry.label;
                    const output = makeElement('pre', '', 'margin:0;max-height:220px;overflow:auto;white-space:pre-wrap;word-break:break-word;color:#9fa9bb;font:10px/1.45 ui-monospace,monospace;');
                    output.textContent = entry.text;
                    entryWrap.append(entryLabel, output);
                    activityBody.append(entryWrap);
                }
                details.open = cached?.node.open || state.expanded.has(rowKey);
                const activityKey = rowKey;
                details.ontoggle = () => {
                    if (details.open) state.expanded.add(activityKey);
                    else state.expanded.delete(activityKey);
                };
                details.append(summary, activityBody);
                appendRow(details);
                continue;
            }

            if (item.type === 'error') {
                const notice = makeElement('div', '', 'margin:0 0 13px;padding:9px 11px;border:1px solid #6b3943;border-radius:8px;background:#29171c;color:#ffb9c0;');
                const title = makeElement('strong', '', 'display:block;margin-bottom:3px;');
                title.textContent = item.title || 'Codex stopped';
                const content = document.createElement('div');
                appendRichText(content, item.text, (text, title, options) => this._createCopyButton(view, text, title, options));
                notice.append(title, content);
                appendRow(notice);
                continue;
            }

            const event = item.event;
            const card = makeElement(
                'div',
                '',
                `margin:0 0 13px;padding:10px 11px;border-radius:9px;border:1px solid ${item.type === 'approval' ? '#7b5b25' : '#3d4f70'};` +
                `background:${item.type === 'approval' ? '#2b2112' : '#172036'};`
            );
            const title = makeElement('strong', '', 'display:block;color:#dce5f5;margin-bottom:5px;');
            title.textContent = readOnly
                ? item.type === 'approval' ? 'Saved approval request' : 'Saved question'
                : item.type === 'approval' ? 'Approval needed' : 'Codex has a question';
            const content = makeElement('div', '', 'color:#dce2ed;word-break:break-word;');
            appendRichText(content, eventText(event), (text, title, options) => this._createCopyButton(view, text, title, options));
            card.append(title, content);
            if (item.type === 'approval' && !readOnly) {
                const actions = makeElement('div', '', 'display:flex;gap:5px;flex-wrap:wrap;margin-top:8px;');
                const once = button('Allow once');
                const session = button('Allow for session');
                const deny = button('Decline');
                const cancel = button('Decline & stop');
                once.onclick = () => void this._answerApproval(event.requestId, 'accept');
                session.onclick = () => void this._answerApproval(event.requestId, 'acceptForSession');
                deny.onclick = () => void this._answerApproval(event.requestId, 'decline');
                cancel.onclick = () => void this._answerApproval(event.requestId, 'cancel');
                const available = event.availableDecisions || [
                    'accept', 'acceptForSession', 'decline', 'cancel'
                ];
                if (available.includes('accept')) actions.append(once);
                if (available.includes('acceptForSession')) actions.append(session);
                if (available.includes('decline')) actions.append(deny);
                if (available.includes('cancel')) actions.append(cancel);
                card.append(actions);
            }
            if (item.type === 'question' && !readOnly) {
                const fields = [];
                const form = makeElement('div', '', 'display:flex;flex-direction:column;gap:7px;margin-top:8px;');
                for (const question of event.questions || []) {
                    const label = makeElement('label', '', 'display:flex;flex-direction:column;gap:3px;color:#cbd5e1;');
                    const caption = makeElement('span');
                    caption.textContent = question.question || question.header || 'Answer';
                    let input;
                    if (question.options?.length && !question.isOther) {
                        input = makeElement('select', '', 'background:#111522;color:#eef;border:1px solid #4a5268;border-radius:5px;padding:5px;');
                        for (const option of question.options) {
                            const choice = new Option(option.label, option.label);
                            choice.title = option.description || '';
                            input.append(choice);
                        }
                    } else {
                        input = makeElement('input', '', 'background:#111522;color:#eef;border:1px solid #4a5268;border-radius:5px;padding:5px;');
                        input.type = question.isSecret ? 'password' : 'text';
                        input.placeholder = question.options?.length
                            ? `Choose or enter: ${question.options.map((option) => option.label).join(', ')}`
                            : 'Type your answer';
                    }
                    label.append(caption, input);
                    form.append(label);
                    fields.push({ id: question.id, input });
                }
                const submit = button('Send answer');
                submit.onclick = () => {
                    const answers = {};
                    for (const field of fields) answers[field.id] = [field.input.value];
                    void this._answerUserInput(event.requestId, answers);
                };
                form.append(submit);
                card.append(form);
            }
            appendRow(card);
        }
        view.renderingTranscript = true;
        for (let index = 0; index < nodes.length; index++) {
            if (element.children[index] !== nodes[index]) element.insertBefore(nodes[index], element.children[index] || null);
        }
        while (element.children.length > nodes.length) element.lastElementChild.remove();
        view.transcriptRows = rows;
        const restoredAnchor = anchorKey && rows.get(anchorKey)?.node;
        element.scrollTop = state.follow ? element.scrollHeight
            : restoredAnchor ? restoredAnchor.offsetTop - anchorOffset : priorScroll;
        state.scrollTop = element.scrollTop;
        if (view.jumpBottom) view.jumpBottom.hidden = state.follow
            || element.scrollHeight <= element.clientHeight + 40;
        view.renderingTranscript = false;
    },

    _renderView(view) {
        if(view.isMessageEditor){this._renderMessageEditor(view);return;}
        if (view.namePlacement) {
            const label = normalizeAiDevNameLabel(this.nameLabel);
            if (globalThis.document?.activeElement !== view.namePlacement) view.namePlacement.value = label.placement;
            if (globalThis.document?.activeElement !== view.nameDistance) view.nameDistance.value = String(label.distance);
            view.nameDistance.disabled = label.placement === 'hidden';
        }
        if (view.avatarStatus) {
            view.avatarStatus.textContent = this.avatarLoading ? 'Loading VRM…'
                : this.avatarError || this.avatar?.name || 'Default capsule';
            view.avatarStatus.style.color = this.avatarError ? '#ff9696' : '#aeb6cc';
            setButtonEnabled(view.avatarChoose, !this.avatarLoading && !this.avatarDisabled);
            setButtonEnabled(view.avatarReset, !!this.avatar && !this.avatarLoading && !this.avatarDisabled);
            setButtonEnabled(view.avatarWave, !!this.avatar && !!this._ownedEmbodiment() && !this.avatarLoading && !this.avatarDisabled);
            this._renderAvatarAnimations(view);
        }
        const connected = this.status.connected === true;
        const authenticated = this.status.authenticated === true;
        if (view.worldActionsToggle) {
            if (view.worldActionsMode) view.worldActionsMode.value = this.directWorldMode || 'short';
            view.worldActionsToggle.textContent = this.delegation?.worldActionsEnabled ? 'Disable direct world actions' : 'Enable direct world actions';
            if (view.worldActionsStatus) view.worldActionsStatus.textContent = this.delegation?.worldActionsEnabled
                ? `${this.delegation.worldActionMode}: ${worldActionLimit(this.delegation.worldActionMode) - this.directWorldCount}/${this.delegation.worldActionLimit} attempts remaining; expires ${new Date(this.delegation.worldActionExpiresAt).toLocaleString()}. No automatic renewal.`
                : 'Direct world actions disabled. Select a mode, then explicitly enable.';
            setButtonEnabled(view.worldActionsToggle, connected && this.delegation?.enabled && !this.delegationUpdating);
        }
        if (view.coreImagesToggle) {
            view.coreImagesToggle.textContent = this.delegation?.coreImagesEnabled ? 'Disable core image testing' : 'Enable core image testing';
            setButtonEnabled(view.coreImagesToggle, connected && this.delegation?.enabled && !this.delegationUpdating);
        }
        if (view.delegationToggle) {
            const enabled = connected && this.delegation?.enabled;
            view.delegationToggle.textContent = enabled ? 'Disconnect MCP connection' : 'Enable MCP connection';
            setButtonEnabled(view.delegationToggle, connected && !this.delegationUpdating);
            view.delegationHelp.textContent = enabled
                ? `Add the JSON settings to your MCP client, or use the Node command as its stdio launch command (${this.delegation.setupShell || 'a POSIX shell'}). Node must be installed on the computer running Grid. The client launches the server; no Codex registration command is required. Inspection and direct edits do not require Codex CLI. Direct edits require the separate grant below; delegated conversations still require Codex CLI. Keep this Grid window connected.`
                : 'Connect a local MCP client to inspect the 3D scene, capture scene images, read diagnostics, and optionally delegate tasks.';
            const format = view.delegationFormat.value;
            let setup = '';
            let copyLabel = 'Copy MCP JSON';
            switch (format) {
                case 'node':
                    setup = this.delegation.mcpCommand || '';
                    copyLabel = 'Copy Node command';
                    break;
                case 'codex':
                    setup = this.delegation.setupCommand || '';
                    copyLabel = 'Copy Codex setup';
                    break;
                default:
                    if (this.delegation.mcpConfig) setup = JSON.stringify(this.delegation.mcpConfig, null, 2);
            }
            view.delegationSetup.value = enabled ? setup : '';
            view.delegationFormat.hidden = !enabled;
            view.delegationCopy.textContent = copyLabel;
            view.delegationSetup.hidden = !enabled;
            view.delegationCopy.hidden = !enabled;
            setButtonEnabled(view.delegationCopy, !!enabled);
        }
        if (view.limitsRevision !== this.limitsRevision) {
            const controls = {
                approvalTimeoutSeconds: view.approvalTimeout,
                turnTimeoutMinutes: view.turnTimeout,
                maxSpaceActionsPerTurn: view.maxSpaceActions,
                maxAttachmentsPerTurn: view.maxAttachments,
                maxAttachmentSizeMb: view.maxAttachmentSize
            };
            for (const [key, control] of Object.entries(controls)) {
                const range = this.limitRanges[key] || DEFAULT_LIMIT_RANGES[key];
                control.min = String(range.min);
                control.max = String(range.max);
                control.value = String(this.limits[key]);
            }
            view.limitsRevision = this.limitsRevision;
        }
        view.status.textContent = this.status.unavailable
            ? '● unavailable'
            : connected
                ? authenticated ? `● ${this._agentDisplayName()} ${this.busy ? 'working' : 'ready'}` : '● sign-in needed'
                : '○ disconnected';
        view.status.style.color = this.status.unavailable
            ? '#ff8585'
            : connected && authenticated ? '#66e4aa' : '#e9b86b';
        if (connected && authenticated && !this.busy && this.threads.has(this.currentThreadId) &&
            (this.threads.get(this.currentThreadId)?.toolsetVersion || 1) < GRID_TOOLSET_VERSION) {
            view.status.textContent = this.supportsConversations ? '● Upgrade tools to continue this chat' : '● Start a new conversation for updated Grid tools';
            view.status.style.color = '#e9b86b';
            view.status.title = this.supportsConversations ? 'Upgrade tools creates a current continuation and keeps this original in Archive.' : 'This saved conversation retains its original tools. New conversation receives the current tools.';
        } else view.status.title = this.status.message || '';
        view.login.hidden = authenticated;
        view.login.style.display = authenticated ? 'none' : '';
        view.pairingInfo.style.display = this.pairingRequired ? 'flex' : 'none';
        const codePairing = this.pairingMode === 'code';
        view.pairingLabel.textContent = codePairing
            ? 'Enter the AI Dev pairing code configured for this Grid server:'
            : 'Allow AI Dev to use this unlocked Grid profile on this Mac?';
        view.pairingInput.style.display = codePairing ? '' : 'none';
        view.pair.textContent = codePairing ? 'Pair profile' : 'Authorize profile';
        if (!this.pairingRequired || !codePairing) view.pairingInput.value = '';
        setButtonEnabled(
            view.pair,
            this.pairingRequired && !!this.bootstrapChallenge &&
                (codePairing || !!this.pairingConfirmationToken) &&
                !this.bootstrapProofPending
        );
        view.mode.options[1].disabled = !this.repoAvailable;
        if (!this.repoAvailable && view.mode.value === 'repo') view.mode.value = 'module';

        const settings = this._threadSettings();
        const modelValue = settings.model || '';
        view.effort.value = settings.effort || 'high';
        const defaultModel = this.models.find(model => model.isDefault);
        const options = [[defaultModel ? `Default · ${defaultModel.displayName || defaultModel.id}` : 'Default model', ''],
            ...this.models.map(model => [`${model.displayName || model.id}${model.isDefault ? ' · default' : ''}`, model.id])];
        if (modelValue && !this.models.some(model => model.id === modelValue)) options.push([modelValue, modelValue]);
        const modelSignature = JSON.stringify(options);
        if (view.modelOptionsSignature !== modelSignature) {
            view.model.replaceChildren(...options.map(([label, value]) => new Option(label, value)));
            view.modelOptionsSignature = modelSignature;
        }
        view.model.value = modelValue;
        this._syncEffortOptions(view);
        if (settings.effort && [...view.effort.options].some(option => option.value === settings.effort)) view.effort.value = settings.effort;
        const changingSettings = this.threadSettingsPending?.has(this.currentThreadId);
        setButtonEnabled(view.model, connected && authenticated && !changingSettings);
        setButtonEnabled(view.effort, connected && authenticated && !changingSettings);
        if (view.fast) {
            const tier = this._fastTier(view.model.value);
            setButtonEnabled(view.fast, connected && authenticated && !changingSettings && !!tier);
            view.fast.setAttribute('aria-pressed', String(settings.serviceTier === 'priority'));
            view.fast.style.background = settings.serviceTier === 'priority' ? '#28564e' : '#202436';
            view.fast.title = tier ? `Fast mode: ${tier.description || 'Priority processing'}. Changes apply to the next message.` : 'Fast mode is unavailable for this model';
        }

        setButtonEnabled(
            view.send,
            connected && authenticated && (!this.busy || this.supportsFollowups) && !view.sendingPrompt && !view.convertingPaste && !view.uploadingFiles && !changingSettings &&
                (!!view.prompt.value.trim() || view.attachments.length > 0)
        );
        setButtonEnabled(view.stop, connected && this.busy);
        view.send.style.display = this.busy && !this.supportsFollowups ? 'none' : '';
        view.stop.style.display = this.busy ? '' : 'none';
        view.busyIndicator.style.display = this.busy && !['subagents','archive'].includes(view.activeTab) ? 'flex' : 'none';
        setButtonEnabled(view.newThread, connected && authenticated);
        this._renderThreadTabs(view, connected);
        if (view.archiveTab) view.archiveTab.hidden = !this.supportsConversations;
        if (view.chatAccessToggle) { view.chatAccessToggle.checked = this.chatAccess; view.chatAccessToggle.disabled = !connected || !this.supportsConversations; }
        if (view.upgradeTools) {
            const selected = this.threads.get(this.currentThreadId);
            view.upgradeTools.style.display = this.supportsConversations && selected && !selected.archived && (selected.toolsetVersion||1)<GRID_TOOLSET_VERSION ? '' : 'none';
            setButtonEnabled(view.upgradeTools,connected && !this.busy && !this.upgradingThread);
        }
        if (view.activeTab==='archive') this._renderArchive(view);
        view.prompt.disabled = !connected || !authenticated || (this.busy && !this.supportsFollowups);
        if (view.deliveryMode) {
            view.deliveryMode.style.display = this.busy && this.supportsFollowups ? '' : 'none';
            view.deliveryMode.disabled = !!view.sendingPrompt;
        }
        if (view.pendingMessages) {
            view.pendingMessages.replaceChildren();
            const threadId = this.currentThreadId;
            const thread = this.threads.get(threadId);
            const pending = thread ? [...this._threadPendingInputs(thread).values()] : [];
            view.pendingMessages.style.display = pending.length ? '' : 'none';
            for (const message of pending) {
                const row = makeElement('div', '', 'display:flex;align-items:center;gap:7px;margin:3px 0;font-size:11px;');
                const label = makeElement('span', '', 'flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;');
                label.textContent = `${message.delivery === 'sending' ? 'Sending' : 'Queued'} · ${message.text}`;
                label.title = message.text;
                row.append(label);
                if (message.delivery === 'queued') {
                    const remove = button('×', 'Remove queued message');
                    remove.onclick = () => void this._request('message/cancel', { threadId, messageId: message.messageId }).catch(error => this._notify(error.message));
                    row.append(remove);
                }
                view.pendingMessages.append(row);
            }
        }
        setButtonEnabled(
            view.attach,
            connected && authenticated && (!this.busy || this.supportsFollowups) && !view.uploadingFiles &&
                view.attachments.length < this.limits.maxAttachmentsPerTurn
        );
        view.attachmentTray.replaceChildren();
        for (const attachment of view.attachments) {
            const chip = makeElement('span', '', 'display:inline-flex;align-items:center;gap:5px;max-width:220px;padding:4px 6px;border:1px solid #38516b;border-radius:7px;background:#17263a;color:#cae8ff;font-size:10px;');
            const label = makeElement('span', '', 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;');
            label.textContent = `${attachment.name} · ${formatBytes(attachment.size)}`;
            label.title = attachment.name;
            const remove = button('×', `Remove ${attachment.name}`);
            remove.style.padding = '0 4px';
            setButtonEnabled(remove, !view.sendingPrompt);
            remove.onclick = () => void this._removeAttachedFile(view, attachment.attachmentId);
            chip.append(label, remove);
            view.attachmentTray.append(chip);
        }
        if (view.uploadingFiles) {
            const uploading = makeElement('span', '', 'padding:4px 6px;color:#9edcff;font-size:10px;');
            uploading.textContent = `Uploading ${view.uploadingFiles}…`;
            view.attachmentTray.append(uploading);
        }
        view.attachmentTray.style.display = view.attachments.length || view.uploadingFiles
            ? 'flex'
            : 'none';
        this._renderWorkspace(view, connected);

        this._renderTranscript(view);

        const approval = pendingApprovalEvents(this.events)
            .find((event) => !view.dismissedApprovals.has(event.requestId));
        view.approvalPopup.replaceChildren();
        if (approval) {
            view.approvalPopup.style.display = 'flex';
            const dialog = makeElement('div', '', 'width:min(520px,100%);max-height:85%;overflow:auto;padding:16px;border:1px solid #8b682c;border-radius:12px;background:#20180d;box-shadow:0 18px 60px #000c;');
            dialog.setAttribute('role', 'alertdialog');
            dialog.setAttribute('aria-modal', 'true');
            const title = makeElement('strong', '', 'display:block;margin-bottom:7px;color:#ffe0a1;font-size:15px;');
            title.textContent = `${this.threads.get(approval.threadId)?.agentName || this._agentDisplayName()} needs approval`;
            const content = makeElement('div', '', 'max-height:270px;overflow:auto;color:#f0e4cf;word-break:break-word;');
            appendRichText(content, eventText(approval));
            const actions = makeElement('div', '', 'display:flex;gap:6px;flex-wrap:wrap;margin-top:12px;');
            const decisions = approval.availableDecisions || [
                'accept', 'acceptForSession', 'decline', 'cancel'
            ];
            const choices = [
                ['accept', 'Allow once'],
                ['acceptForSession', 'Allow for session'],
                ['decline', 'Decline'],
                ['cancel', 'Decline & stop']
            ];
            for (const [decision, labelText] of choices) {
                if (!decisions.includes(decision)) continue;
                const choice = button(labelText);
                choice.onclick = () => void this._answerApproval(approval.requestId, decision);
                actions.append(choice);
            }
            const later = button('Review later');
            later.onclick = () => {
                view.dismissedApprovals.add(approval.requestId);
                this._renderView(view);
            };
            actions.append(later);
            dialog.append(title, content, actions);
            view.approvalPopup.append(dialog);
        } else {
            view.approvalPopup.style.display = 'none';
        }

        if (this.loginInfo?.authUrl || this.loginInfo?.verificationUrl) {
            view.loginInfo.style.display = 'block';
            view.loginInfo.replaceChildren();
            const copy = makeElement('span');
            copy.textContent = this.loginInfo.userCode
                ? `Enter code ${this.loginInfo.userCode} at `
                : 'Continue ChatGPT sign-in: ';
            const link = makeElement('a');
            link.href = this.loginInfo.authUrl || this.loginInfo.verificationUrl;
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            link.style.color = '#8ec5ff';
            link.textContent = 'Open secure login';
            view.loginInfo.append(copy, link);
        } else if (this.status.unavailable && this.status.message) {
            view.loginInfo.style.display = 'block';
            view.loginInfo.textContent = this.status.message;
        } else {
            view.loginInfo.style.display = 'none';
        }
    },

    async _answerApproval(requestId, decision) {
        try {
            await this._request('approval/respond', { requestId, decision });
        } catch (error) {
            this._notify(error.message);
        }
    },

    async _answerUserInput(requestId, answers) {
        try {
            await this._request('user-input/respond', { requestId, answers });
        } catch (error) {
            this._notify(error.message);
        }
    },

    _notify(message) {
        this.grid.modules.get('core.ui')?.api?.showNotification?.(String(message), 4200);
    }
};

export default aiDev;
