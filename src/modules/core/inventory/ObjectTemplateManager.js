// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import {
    attachmentPropertiesForLocalMatrix,
    getParentAttachmentComponent,
    resolveAttachmentWorldMatrix
} from '../components/builtins/ParentAttachmentComponent.js';
import { restoredName } from '../storage/restoredName.js';
import {
    PREFAB_LINK_VERSION,
    PREFAB_MAX_NESTING_DEPTH,
    PREFAB_MAX_OBJECTS,
    applyPrefabNodePatches,
    diffPrefabValues,
    expandPrefabGraph,
    normalizeLinkTransform,
    normalizeNestedPrefab,
    normalizePrefabPatches,
    normalizePrefabRevision,
    normalizePrefabVariant,
    recordPrefabRevision,
    setPrefabValueAtPath
} from './PrefabLinks.js';
import {
    capturePrefabThumbnail,
    collectPrefabThumbnailSources,
    normalizePrefabThumbnail
} from './PrefabThumbnail.js';
import {
    applySpawnData,
    applySpawnVector,
    hasSpawnVector,
    normalizeSpawnDefaults
} from './SpawnDefaults.js';

export {
    PREFAB_LINK_VERSION,
    PREFAB_MAX_NESTING_DEPTH,
    PREFAB_MAX_OBJECTS
} from './PrefabLinks.js';
export {
    PREFAB_THUMBNAIL_HEIGHT,
    PREFAB_THUMBNAIL_MAX_BYTES,
    PREFAB_THUMBNAIL_WIDTH,
    normalizePrefabThumbnail
} from './PrefabThumbnail.js';

// The durable version-1 store deliberately keeps its historical filename and
// `templates` payload key so existing profile libraries and blob-GC scans stay
// readable. Prefab is the product/API name; Object Template remains a storage
// compatibility name until a versioned migration exists.
export const PREFAB_STORE_VERSION = 1;
export const OBJECT_TEMPLATE_STORE_VERSION = PREFAB_STORE_VERSION;
export const PREFAB_DEFINITION_VERSION = 2;

const HASH_PATTERN = /^[a-f0-9]{64}$/;
const UNSUPPORTED_TEMPLATE_TYPES = new Set([
    'core:avatar',
    'core:window',
    'core:module'
]);
const WORLD_IDENTITY_FIELDS = [
    'id', 'owner', 'position', 'rotation', 'scale', 'transient', 'parentDir',
    'childId', 'generated', 'state', 'transferState', 'available', 'layerId',
    'spaceId', 'targetLayer', 'preparing'
];

function cloneJSON(value, fallback = null) {
    try {
        return JSON.parse(JSON.stringify(value));
    } catch {
        return fallback;
    }
}

function freshId(prefix = 'template') {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
    return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function finiteNumber(value, fallback) {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
}

function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function vectorRecord(value, fallback) {
    return {
        x: finiteNumber(value?.x, fallback.x),
        y: finiteNumber(value?.y, fallback.y),
        z: finiteNumber(value?.z, fallback.z)
    };
}

function matrixTransform(matrix, { origin = false } = {}) {
    const position = new THREE.Vector3();
    const quaternion = new THREE.Quaternion();
    const scale = new THREE.Vector3();
    matrix.decompose(position, quaternion, scale);
    const rotation = new THREE.Euler().setFromQuaternion(quaternion, 'XYZ');
    return {
        position: origin ? { x: 0, y: 0, z: 0 } : vectorRecord(position, { x: 0, y: 0, z: 0 }),
        rotation: vectorRecord(rotation, { x: 0, y: 0, z: 0 }),
        scale: vectorRecord(scale, { x: 1, y: 1, z: 1 }),
        matrix: origin ? undefined : [...matrix.elements]
    };
}

function transformMatrix(transform, positionOverride = null) {
    if (!positionOverride && Array.isArray(transform?.matrix)
        && transform.matrix.length === 16 && transform.matrix.every(Number.isFinite)) {
        return new THREE.Matrix4().fromArray(transform.matrix);
    }
    const position = positionOverride || transform?.position;
    return new THREE.Matrix4().compose(
        new THREE.Vector3(
            finiteNumber(position?.x, 0),
            finiteNumber(position?.y, 0),
            finiteNumber(position?.z, 0)
        ),
        new THREE.Quaternion().setFromEuler(new THREE.Euler(
            finiteNumber(transform?.rotation?.x, 0),
            finiteNumber(transform?.rotation?.y, 0),
            finiteNumber(transform?.rotation?.z, 0)
        )),
        new THREE.Vector3(
            finiteNumber(transform?.scale?.x, 1),
            finiteNumber(transform?.scale?.y, 1),
            finiteNumber(transform?.scale?.z, 1)
        )
    );
}

function sanitizeEntityData(entity, { includeTransform = true } = {}) {
    const data = cloneJSON(entity?.data || {}, {});
    for (const key of WORLD_IDENTITY_FIELDS) delete data[key];
    stripStaleCapabilities(data);
    if (includeTransform) {
        data.rotation = vectorRecord(entity?.rotation, { x: 0, y: 0, z: 0 });
        data.scale = vectorRecord(entity?.scale, { x: 1, y: 1, z: 1 });
    }
    return data;
}

function normalizeTransform(raw, { root = false } = {}) {
    if (!isPlainObject(raw)) return null;
    const transform = {
        position: vectorRecord(raw.position, { x: 0, y: 0, z: 0 }),
        rotation: vectorRecord(raw.rotation, { x: 0, y: 0, z: 0 }),
        scale: vectorRecord(raw.scale, { x: 1, y: 1, z: 1 })
    };
    if (root) transform.position = { x: 0, y: 0, z: 0 };
    if (Array.isArray(raw.matrix) && raw.matrix.length === 16 && raw.matrix.every(Number.isFinite)) {
        transform.matrix = [...raw.matrix];
    }
    return transform;
}

function referenceFieldNames(componentsApi) {
    const names = new Map();
    for (const definition of componentsApi?.listDefinitions?.('object') || []) {
        const fields = new Set();
        for (const [key, schema] of Object.entries(definition?.propertySchema || {})) {
            if (schema?.type === 'objectRef') fields.add(key);
        }
        if (fields.size) names.set(definition.type, fields);
    }
    return names;
}

function rewriteObjectReferences(value, resolve, {
    path = [],
    directKeys = new Set(['objectId', 'parentObjectId', 'targetObjectId', 'boneModelObjectId', 'ikPoleObjectId'])
} = {}) {
    if (Array.isArray(value)) {
        for (let index = 0; index < value.length; index++) {
            rewriteObjectReferences(value[index], resolve, { path: [...path, index], directKeys });
        }
        return value;
    }
    if (!isPlainObject(value)) return value;
    for (const [key, child] of Object.entries(value)) {
        const childPath = [...path, key];
        if (directKeys.has(key) && typeof child === 'string' && child && child !== 'self') {
            value[key] = resolve(child, childPath);
            continue;
        }
        rewriteObjectReferences(child, resolve, { path: childPath, directKeys });
    }
    return value;
}

function rewriteSchemaObjectReferences(components, fieldsByType, resolve, pathPrefix = []) {
    if (!Array.isArray(components)) return;
    for (let index = 0; index < components.length; index++) {
        const component = components[index];
        const fields = fieldsByType.get(component?.type);
        if (!fields || !isPlainObject(component?.properties)) continue;
        for (const key of fields) {
            const value = component.properties[key];
            if (typeof value === 'string' && value && value !== 'self') {
                component.properties[key] = resolve(value, [
                    ...pathPrefix, index, 'properties', key
                ]);
            }
        }
    }
}

function regenerateActionIds(value) {
    const visit = (candidate, parentKey = null) => {
        if (Array.isArray(candidate)) {
            for (const child of candidate) {
                if (['actions', 'onEnter', 'onExit'].includes(parentKey)
                    && isPlainObject(child) && typeof child.type === 'string'
                    && isPlainObject(child.target)) {
                    child.id = freshId('action');
                }
                visit(child, null);
            }
            return;
        }
        if (!isPlainObject(candidate)) return;
        for (const [key, child] of Object.entries(candidate)) visit(child, key);
    };
    visit(value);
}

function stripGeneratedActionIds(value, parentKey = null) {
    if (Array.isArray(value)) {
        for (const child of value) stripGeneratedActionIds(child, parentKey);
        return value;
    }
    if (!isPlainObject(value)) return value;
    if (['actions', 'onEnter', 'onExit'].includes(parentKey)
        && typeof value.type === 'string' && isPlainObject(value.target)) {
        delete value.id;
    }
    for (const [key, child] of Object.entries(value)) {
        stripGeneratedActionIds(child, key);
    }
    return value;
}

function rewriteComponentIds(value, resolve) {
    if (Array.isArray(value)) {
        for (const child of value) rewriteComponentIds(child, resolve);
        return value;
    }
    if (!isPlainObject(value)) return value;
    if (typeof value.componentId === 'string' && value.componentId) {
        value.componentId = resolve(value.componentId);
    }
    for (const child of Object.values(value)) rewriteComponentIds(child, resolve);
    return value;
}

function setValueAtPath(root, path, value) {
    if (!Array.isArray(path) || !path.length) return false;
    let cursor = root;
    for (let index = 0; index < path.length - 1; index++) {
        const key = path[index];
        if (!cursor || typeof cursor !== 'object' || !(key in cursor)) return false;
        cursor = cursor[key];
    }
    const key = path.at(-1);
    if (!cursor || typeof cursor !== 'object' || !(key in cursor)) return false;
    cursor[key] = value;
    return true;
}

function stripStaleCapabilities(value, seen = new WeakSet()) {
    if (!value || typeof value !== 'object' || seen.has(value)) return value;
    seen.add(value);
    if (!Array.isArray(value)) delete value.shareCapability;
    for (const child of Array.isArray(value) ? value : Object.values(value)) {
        stripStaleCapabilities(child, seen);
    }
    return value;
}

export function collectTemplateHashes(value, into = new Set(), seen = new WeakSet()) {
    if (!value || typeof value !== 'object' || seen.has(value)) return into;
    seen.add(value);
    if (!Array.isArray(value)) {
        const hash = String(value.hash || '').toLowerCase();
        if (HASH_PATTERN.test(hash)) into.add(hash);
    }
    for (const child of Array.isArray(value) ? value : Object.values(value)) {
        collectTemplateHashes(child, into, seen);
    }
    return into;
}

export const collectPrefabHashes = collectTemplateHashes;

export function findExternalTemplateTargets(components) {
    const targets = new Set();
    const visit = (value, seen = new WeakSet()) => {
        if (!value || typeof value !== 'object' || seen.has(value)) return;
        seen.add(value);
        if (!Array.isArray(value) && value.target && typeof value.target === 'object') {
            const objectId = value.target.objectId;
            if (typeof objectId === 'string' && objectId && objectId !== 'self') {
                targets.add(objectId);
            }
        }
        for (const child of Array.isArray(value) ? value : Object.values(value)) visit(child, seen);
    };
    visit(components);
    return [...targets];
}

export const findExternalPrefabTargets = findExternalTemplateTargets;

export function canCreateObjectTemplate(entity) {
    if (!entity || typeof entity.type !== 'string') return false;
    if (UNSUPPORTED_TEMPLATE_TYPES.has(entity.type)) return false;
    if (entity.data?.transient || entity.data?.generated || entity.data?.parentDir) return false;
    return true;
}

export const canCreatePrefab = canCreateObjectTemplate;

// The label someone typed is the name they know the object by; the type is only
// a last resort.
function capturedEntityName(entity) {
    const label = typeof entity.data?.displayLabel === 'string' ? entity.data.displayLabel.trim() : '';
    return label || entity.data?.name || entity.type.split(':').at(-1) || 'Object';
}

export function captureObjectTemplate(entity, {
    id = freshId(),
    now = Date.now(),
    name = null
} = {}) {
    if (!canCreateObjectTemplate(entity)) {
        throw new Error('This object type cannot be saved as a Prefab');
    }
    const externalTargets = findExternalTemplateTargets(entity.data?.components);

    const data = sanitizeEntityData(entity);

    const fallbackName = capturedEntityName(entity);
    return {
        version: 1,
        id,
        name: String(name || fallbackName).trim().slice(0, 160) || 'Untitled Object',
        type: entity.type,
        createdAt: now,
        updatedAt: now,
        externalTargets,
        data
    };
}

export const capturePrefab = captureObjectTemplate;

export function normalizeObjectTemplate(raw) {
    if (!raw || raw.version !== 1 || typeof raw.id !== 'string' || !raw.id ||
        typeof raw.type !== 'string' || !raw.type || !raw.data ||
        typeof raw.data !== 'object' || Array.isArray(raw.data)) return null;
    const data = cloneJSON(raw.data, null);
    if (!data) return null;
    stripStaleCapabilities(data);
    const spawnDefaults = normalizeSpawnDefaults(raw.spawnDefaults);
    const thumbnail = normalizePrefabThumbnail(raw.thumbnail);
    return {
        version: 1,
        id: raw.id,
        name: String(raw.name || raw.data.name || raw.type.split(':').at(-1) || 'Object')
            .trim().slice(0, 160) || 'Untitled Object',
        type: raw.type,
        createdAt: Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : Date.now(),
        updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : Date.now(),
        externalTargets: Array.isArray(raw.externalTargets)
            ? [...new Set(raw.externalTargets.filter((value) =>
                typeof value === 'string' && value && value !== 'self'))]
            : findExternalTemplateTargets(data.components),
        data,
        ...(spawnDefaults ? { spawnDefaults } : {}),
        ...(thumbnail ? { thumbnail } : {})
    };
}

export const normalizePrefab = normalizeObjectTemplate;

function normalizeRevisionHistory(raw, definitionId) {
    if (!Array.isArray(raw)) return [];
    const byRevision = new Map();
    for (const entry of raw) {
        const revision = normalizePrefabRevision(entry?.revision, 0);
        const snapshot = cloneJSON(entry?.snapshot, null);
        if (!revision || !isPlainObject(snapshot) || snapshot.version !== PREFAB_DEFINITION_VERSION
            || snapshot.id !== definitionId) continue;
        delete snapshot.revisionHistory;
        byRevision.set(revision, { revision, snapshot });
    }
    return [...byRevision.values()]
        .sort((left, right) => left.revision - right.revision)
        .slice(-20);
}

export function normalizePrefabDefinition(raw) {
    if (!raw || raw.version !== PREFAB_DEFINITION_VERSION
        || typeof raw.id !== 'string' || !raw.id) return null;

    const thumbnail = normalizePrefabThumbnail(raw.thumbnail);
    const variant = normalizePrefabVariant(raw.variant);
    if (variant) {
        const createdAt = Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : Date.now();
        const spawnDefaults = normalizeSpawnDefaults(raw.spawnDefaults);
        return {
            version: PREFAB_DEFINITION_VERSION,
            id: raw.id,
            name: String(raw.name || 'Prefab Variant').trim().slice(0, 160) || 'Prefab Variant',
            type: typeof raw.type === 'string' && raw.type ? raw.type : 'core:cube',
            createdAt,
            updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : createdAt,
            revision: normalizePrefabRevision(raw.revision, 1),
            authorPublicKey: typeof raw.authorPublicKey === 'string'
                ? raw.authorPublicKey.slice(0, 4096)
                : '',
            rootNodeId: typeof raw.rootNodeId === 'string' ? raw.rootNodeId : '',
            nodes: [],
            internalReferences: [],
            externalReferences: [],
            externalTargets: [],
            excludedObjects: [],
            nestedPrefabs: [],
            variant,
            ...(spawnDefaults ? { spawnDefaults } : {}),
            ...(thumbnail ? { thumbnail } : {}),
            revisionHistory: normalizeRevisionHistory(raw.revisionHistory, raw.id),
            preview: {
                rootType: typeof raw.type === 'string' && raw.type ? raw.type : 'core:cube',
                objectCount: 0,
                variant: true
            }
        };
    }

    if (typeof raw.rootNodeId !== 'string' || !raw.rootNodeId
        || !Array.isArray(raw.nodes) || !raw.nodes.length
        || raw.nodes.length > PREFAB_MAX_OBJECTS) return null;

    const nodes = [];
    const ids = new Set();
    for (const candidate of raw.nodes) {
        if (!isPlainObject(candidate) || typeof candidate.id !== 'string' || !candidate.id
            || ids.has(candidate.id) || typeof candidate.type !== 'string' || !candidate.type
            || !isPlainObject(candidate.data)) return null;
        const parentNodeId = candidate.parentNodeId === null || candidate.parentNodeId === undefined
            ? null
            : String(candidate.parentNodeId);
        const transform = normalizeTransform(candidate.transform, {
            root: candidate.id === raw.rootNodeId
        });
        if (!transform) return null;
        const data = cloneJSON(candidate.data, null);
        if (!data) return null;
        for (const key of WORLD_IDENTITY_FIELDS) delete data[key];
        if (candidate.id === raw.rootNodeId && Array.isArray(data.components)) {
            data.components = data.components.filter((component) =>
                component?.type !== 'parent-attachment');
        }
        stripStaleCapabilities(data);
        nodes.push({
            id: candidate.id,
            type: candidate.type,
            parentNodeId,
            transform,
            data
        });
        ids.add(candidate.id);
    }
    if (!ids.has(raw.rootNodeId)) return null;
    let rootCount = 0;
    const orderedIds = new Set();
    for (const node of nodes) {
        if (node.parentNodeId === null) rootCount++;
        else if (!ids.has(node.parentNodeId) || node.parentNodeId === node.id
            || !orderedIds.has(node.parentNodeId)) return null;
        // Requiring every parent to precede its child also rules out cycles.
        orderedIds.add(node.id);
    }
    if (rootCount !== 1 || nodes.find((node) => node.id === raw.rootNodeId)?.parentNodeId !== null) {
        return null;
    }

    const createdAt = Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : Date.now();
    const updatedAt = Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : createdAt;
    const root = nodes.find((node) => node.id === raw.rootNodeId);
    const spawnDefaults = normalizeSpawnDefaults(raw.spawnDefaults);
    const normalizedInternalReferences = Array.isArray(raw.internalReferences)
        ? raw.internalReferences.filter((reference) =>
            isPlainObject(reference) && ids.has(reference.nodeId)
            && ids.has(reference.targetNodeId))
            .map((reference) => ({
                nodeId: reference.nodeId,
                targetNodeId: reference.targetNodeId,
                path: Array.isArray(reference.path) ? cloneJSON(reference.path, []) : []
            }))
        : [];
    const internalReferences = [...new Map(normalizedInternalReferences.map((reference) => [
        `${reference.nodeId}:${reference.targetNodeId}:${JSON.stringify(reference.path)}`,
        reference
    ])).values()];
    const normalizedReferences = Array.isArray(raw.externalReferences)
        ? raw.externalReferences.filter((reference) =>
            isPlainObject(reference) && typeof reference.objectId === 'string'
            && reference.objectId && reference.objectId !== 'self')
            .map((reference) => ({
                objectId: reference.objectId,
                nodeId: ids.has(reference.nodeId) ? reference.nodeId : raw.rootNodeId,
                path: Array.isArray(reference.path) ? cloneJSON(reference.path, []) : [],
                policy: ['preserve', 'clear', 'resolve'].includes(reference.policy)
                    ? reference.policy
                    : 'preserve'
            }))
        : [];
    const externalReferences = [...new Map(normalizedReferences.map((reference) => [
        `${reference.nodeId}:${reference.objectId}:${JSON.stringify(reference.path)}`,
        reference
    ])).values()];
    const externalTargets = [...new Set([
        ...(Array.isArray(raw.externalTargets) ? raw.externalTargets : []),
        ...externalReferences.map((reference) => reference.objectId)
    ].filter((value) => typeof value === 'string' && value && value !== 'self'))];
    const nestedPrefabs = [];
    const nestedIds = new Set();
    for (const candidate of Array.isArray(raw.nestedPrefabs) ? raw.nestedPrefabs : []) {
        const nested = normalizeNestedPrefab(candidate, ids);
        if (!nested || nestedIds.has(nested.id)) return null;
        nestedIds.add(nested.id);
        nestedPrefabs.push(nested);
    }
    return {
        version: PREFAB_DEFINITION_VERSION,
        id: raw.id,
        name: String(raw.name || root.data.name || root.type.split(':').at(-1) || 'Object')
            .trim().slice(0, 160) || 'Untitled Object',
        type: root.type,
        createdAt,
        updatedAt,
        revision: normalizePrefabRevision(raw.revision, 1),
        authorPublicKey: typeof raw.authorPublicKey === 'string'
            ? raw.authorPublicKey.slice(0, 4096)
            : '',
        rootNodeId: raw.rootNodeId,
        nodes,
        internalReferences,
        externalReferences,
        externalTargets,
        excludedObjects: Array.isArray(raw.excludedObjects)
            ? raw.excludedObjects.filter((item) => isPlainObject(item)
                && typeof item.objectId === 'string' && item.objectId)
                .map((item) => ({
                    objectId: item.objectId,
                    reason: String(item.reason || 'Excluded from capture')
                }))
            : [],
        nestedPrefabs,
        ...(spawnDefaults ? { spawnDefaults } : {}),
        ...(thumbnail ? { thumbnail } : {}),
        revisionHistory: normalizeRevisionHistory(raw.revisionHistory, raw.id),
        preview: {
            rootType: root.type,
            objectCount: nodes.length,
            dependencyCount: nestedPrefabs.length,
            nestingDepth: nestedPrefabs.length ? 1 : 0
        }
    };
}

function legacyProjection(definition, resolveDefinition = null) {
    if (definition?.version !== PREFAB_DEFINITION_VERSION) {
        return normalizeObjectTemplate(definition);
    }
    // A variant resolves to its base for placement, but the preview belongs to
    // the record the user is looking at, so it is read before the swap.
    const thumbnail = definition.thumbnail;
    if (definition.variant && typeof resolveDefinition === 'function') {
        const resolved = resolveDefinition(definition.id);
        if (resolved) definition = resolved;
    }
    const root = definition.nodes.find((node) => node.id === definition.rootNodeId);
    if (!root) return null;
    const data = cloneJSON(root.data, {});
    data.rotation = cloneJSON(root.transform.rotation, { x: 0, y: 0, z: 0 });
    data.scale = cloneJSON(root.transform.scale, { x: 1, y: 1, z: 1 });
    // Version-1 clients can only place one detached object. The compatibility
    // projection deliberately omits an attachment from the captured root so a
    // rollback build never links it back to the source world.
    if (Array.isArray(data.components)) {
        data.components = data.components.filter((component) => component?.type !== 'parent-attachment');
        for (const reference of definition.internalReferences || []) {
            if (reference.nodeId !== root.id) continue;
            const dataIndex = reference.path.indexOf('data');
            if (dataIndex < 0) continue;
            setValueAtPath(
                data,
                reference.path.slice(dataIndex + 1),
                reference.targetNodeId === root.id ? 'self' : ''
            );
        }
    }
    return normalizeObjectTemplate({
        version: 1,
        id: definition.id,
        name: definition.name,
        type: root.type,
        createdAt: definition.createdAt,
        updatedAt: definition.updatedAt,
        externalTargets: definition.externalTargets,
        data,
        spawnDefaults: definition.spawnDefaults,
        thumbnail
    });
}

export function normalizeAnyPrefab(raw) {
    return normalizePrefabDefinition(raw) || normalizeObjectTemplate(raw);
}

// Run these methods of `target` as operations `manager.close()` waits for. An
// operation saves the library, its history and linked copies in several steps,
// so waiting for the write queues alone could stop between two of them.
export function trackOperations(manager, target, names) {
    for (const name of names) {
        const method = target[name];
        target[name] = (...args) => manager._track(() => method.apply(target, args));
    }
}

export class ObjectTemplateManager {
    constructor(grid) {
        this.grid = grid;
        this.templates = [];
        this.loaded = false;
        this._saving = Promise.resolve();
        this._operations = new Set();
        this._closed = false;
        trackOperations(this, this, [
            'setSpawnDefaults', 'createFromEntity', 'createVariant', 'addNestedPrefab',
            'removeNestedPrefab', 'reviseDefinition', 'rename', 'rebaseDependency', 'remove',
            'restoreTrashItem', 'applyInstance'
        ]);
    }

    async _track(work) {
        if (this._closed) throw new Error('Prefabs were reloaded. Try again.');
        // Multiple edits may be waiting together. Recheck in case the first
        // one starts another import or replacement before the next one runs.
        const operation = (async () => {
            while (this._adoption || this._replacementWrite) {
                await (this._adoption || this._replacementWrite);
            }
            return work();
        })();
        this._operations.add(operation);
        try {
            return await operation;
        } finally {
            this._operations.delete(operation);
        }
    }

    // The inserted definition is provisional until both library and history
    // writes succeed. A failed import must finish its compensating save first.
    async _withAdoption(work) {
        let release;
        this._adoption = new Promise(resolve => { release = resolve; });
        try {
            return await work();
        } finally {
            this._adoption = null;
            release();
        }
    }

    // One already running may start others, so this only shuts the door once
    // everything is quiet.
    async close() {
        let saving;
        do {
            saving = this._saving;
            await Promise.allSettled([...this._operations, saving]);
        } while (this._operations.size || saving !== this._saving);
        this._closed = true;
    }

    // Preferred product vocabulary without duplicating or migrating the live
    // collection. Legacy integrations may continue reading `templates`.
    get prefabs() {
        return this.templates;
    }

    async init(previousState = null) {
        const carriedPrefabs = Array.isArray(previousState?.prefabs)
            ? previousState.prefabs
            : previousState?.templates;
        if (Array.isArray(carriedPrefabs)) {
            this.templates = carriedPrefabs
                .map(normalizeAnyPrefab)
                .filter(Boolean);
            this.loaded = true;
            return;
        }
        const stored = await this.grid.modules.get('core.storage')?.api
            ?.readFile?.(this._storeFilename());
        if (stored?.version === OBJECT_TEMPLATE_STORE_VERSION && Array.isArray(stored.templates)) {
            const legacy = stored.templates.map(normalizeObjectTemplate).filter(Boolean);
            const richById = new Map(
                (stored.prefabsVersion === PREFAB_DEFINITION_VERSION && Array.isArray(stored.prefabs)
                    ? stored.prefabs
                    : [])
                    .map(normalizeAnyPrefab)
                    .filter(Boolean)
                    .map((prefab) => [prefab.id, prefab])
            );
            // Iterate the compatibility list so deletes made by a rollback
            // build remain authoritative. A newer legacy edit similarly wins
            // over the rich payload instead of resurrecting stale graph data.
            this.templates = legacy.map((record) => {
                const rich = richById.get(record.id);
                return rich && rich.updatedAt >= record.updatedAt ? rich : record;
            });
        }
        this.loaded = true;
        console.log(`[Prefabs] Loaded ${this.templates.length} Prefab(s)`);
    }

    destroy() {
        this.loaded = false;
    }

    _storeFilename() {
        const key = this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey || '';
        const safe = key.replace(/[^a-zA-Z0-9]/g, '').slice(0, 16) || 'default';
        return `object_templates_${safe}.json`;
    }

    async _save(options = {}) {
        const owner = this._currentPublicKey();
        const storage = this.grid.modules.get('core.storage')?.api;
        const filename = this._storeFilename();
        const saving = this._saving.then(async () => {
            if (this._currentPublicKey() !== owner || this.grid.modules.get('core.storage')?.api !== storage ||
                options.isCurrent?.() === false) throw new Error('Prefab save was cancelled because its context changed');
            if (typeof storage?.saveFile !== 'function') throw new Error('Prefab storage is unavailable');
            options.beforeSnapshot?.();
            if (options.isCurrent?.() === false) throw new Error('Prefab save was cancelled because its context changed');
            // Snapshot when this write reaches the queue, after any cancelled
            // capture has removed its insertion. A later edit must not save a
            // previously queued copy of that cancelled definition.
            const snapshot = cloneJSON(this.templates, []);
            const hasRichDefinitions = snapshot.some((prefab) => prefab?.version === PREFAB_DEFINITION_VERSION);
            const payload = {
                version: OBJECT_TEMPLATE_STORE_VERSION,
                templates: hasRichDefinitions
                    ? snapshot.map((prefab) => legacyProjection(prefab,
                        (id) => this._expandDefinition(this.get(id)))).filter(Boolean)
                    : snapshot
            };
            if (hasRichDefinitions) {
                payload.prefabsVersion = PREFAB_DEFINITION_VERSION;
                payload.prefabs = snapshot;
            }
            const saved = await storage.saveFile(filename, payload);
            if (saved == null || saved === false || saved.error || saved.success === false) {
                throw new Error('The destination rejected the Prefab save');
            }
        });
        // Keep the queue usable after a rejected capture. Ordinary library
        // edits retain their existing warning-only behavior; capture awaits
        // the real write so it cannot claim success after cancellation.
        this._saving = saving.catch((error) => {
            options.onFailure?.();
            console.warn('[Prefabs] Save failed:', error);
        });
        const settled = this._saving;
        if (options.replacement) this._replacementWrite = settled;
        try {
            await (options.throwOnFailure ? saving : settled);
        } finally {
            if (this._replacementWrite === settled) this._replacementWrite = null;
        }
    }

    _notifyChanged() {
        this.grid.modules.emit('prefabs:changed', {});
        // Compatibility event for installed modules built against the original
        // Object Template API. Emit exactly once for each mutation.
        this.grid.modules.emit('templates:changed', {});
    }

    async _changed(changed = null, message = '', options = {}) {
        // Capture all touched definitions before listeners or a pending
        // library write can let another edit change the live objects.
        const definitions = Array.isArray(changed) ? changed : [changed];
        const recorded = definitions.filter(item => item?.id).map(item => cloneJSON(item));
        this._notifyChanged();
        await this._save(options);
        if (recorded.length && this.history) {
            await Promise.all(recorded.map(item => this.history.record(item, message)));
        }
    }

    list() {
        return this.templates.map((template) => {
            const copy = cloneJSON(template);
            if (template.version !== PREFAB_DEFINITION_VERSION) return copy;
            const report = this.inspectDependencies(template.id);
            copy.preview = {
                rootType: copy.type,
                objectCount: report?.objectCount || copy.preview?.objectCount || 0,
                dependencyCount: Math.max(0, (report?.dependencies?.length || 1) - 1),
                nestingDepth: report?.nestingDepth || 0,
                error: report?.error || null,
                variant: !!copy.variant
            };
            return copy;
        });
    }

    listLegacyProjections() {
        return this.templates.map((prefab) => legacyProjection(
            prefab,
            (id) => this._expandDefinition(this.get(id))
        )).filter(Boolean);
    }

    get(id) {
        return this.templates.find((template) => template.id === id) || null;
    }

    getSpawnDescriptor(id) {
        const template = this.get(id);
        if (!template) return null;
        if (template.version !== PREFAB_DEFINITION_VERSION) {
            return {
                id: template.id,
                name: template.name,
                type: template.type,
                data: cloneJSON(template.data, {}),
                transform: {
                    rotation: vectorRecord(template.data?.rotation, { x: 0, y: 0, z: 0 }),
                    scale: vectorRecord(template.data?.scale, { x: 1, y: 1, z: 1 })
                },
                metadata: {
                    createdAt: template.createdAt,
                    updatedAt: template.updatedAt,
                    revision: template.revision || 1,
                    authorPublicKey: template.authorPublicKey || null,
                    objectCount: 1,
                    dependencyCount: 0
                },
                spawnDefaults: normalizeSpawnDefaults(template.spawnDefaults)
            };
        }
        const expanded = this._expandDefinition(template);
        const root = expanded?.nodes?.find?.((node) => node.id === expanded.rootNodeId);
        if (!root) return null;
        return {
            id: template.id,
            name: template.name,
            type: root.type,
            data: cloneJSON(root.data, {}),
            transform: {
                rotation: vectorRecord(root.transform?.rotation, { x: 0, y: 0, z: 0 }),
                scale: vectorRecord(root.transform?.scale, { x: 1, y: 1, z: 1 })
            },
            metadata: {
                createdAt: template.createdAt,
                updatedAt: template.updatedAt,
                revision: template.revision || 1,
                authorPublicKey: template.authorPublicKey || null,
                objectCount: Number(expanded.preview?.objectCount) || expanded.nodes?.length || 1,
                dependencyCount: Number(expanded.preview?.dependencyCount)
                    || expanded.nestedPrefabs?.length || 0
            },
            spawnDefaults: normalizeSpawnDefaults(expanded.spawnDefaults)
        };
    }

    async setSpawnDefaults(id, rawDefaults) {
        const template = this.get(id);
        if (!template) return false;
        const next = normalizeSpawnDefaults(rawDefaults);
        if (next) template.spawnDefaults = next;
        else delete template.spawnDefaults;
        template.updatedAt = Date.now();
        await this._changed(template, 'Changed spawn defaults');
        return true;
    }

    _expandDefinition(definition, options = {}) {
        if (!definition) return null;
        return expandPrefabGraph(definition, (id) => this.get(id), options);
    }

    _promoteLegacyDefinition(template) {
        if (template?.version === PREFAB_DEFINITION_VERSION) return template;
        const data = cloneJSON(template?.data, {});
        const rotation = vectorRecord(data.rotation, { x: 0, y: 0, z: 0 });
        const scale = vectorRecord(data.scale, { x: 1, y: 1, z: 1 });
        delete data.rotation;
        delete data.scale;
        const externalReferences = [];
        rewriteObjectReferences(data.components, (objectId, path) => {
            externalReferences.push({
                objectId,
                nodeId: 'node-1',
                path: ['nodes', 'node-1', 'data', ...path],
                policy: 'preserve'
            });
            return objectId;
        }, { path: ['components'] });
        return normalizePrefabDefinition({
            version: PREFAB_DEFINITION_VERSION,
            id: template.id,
            name: template.name,
            type: template.type,
            createdAt: template.createdAt,
            updatedAt: template.updatedAt,
            revision: 1,
            authorPublicKey: this.grid.modules.get('core.users')?.api
                ?.getCurrentUser?.()?.publicKey || '',
            rootNodeId: 'node-1',
            nodes: [{
                id: 'node-1',
                type: template.type,
                parentNodeId: null,
                transform: {
                    position: { x: 0, y: 0, z: 0 },
                    rotation,
                    scale
                },
                data
            }],
            internalReferences: [],
            externalReferences,
            externalTargets: template.externalTargets || [],
            thumbnail: template.thumbnail
        });
    }

    _currentPublicKey() {
        return this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey || '';
    }

    _assertDefinitionAuthority(definition) {
        const current = this._currentPublicKey();
        if (definition?.authorPublicKey && definition.authorPublicKey !== current) {
            throw new Error('Only the Prefab definition owner can revise it');
        }
        if (!definition.authorPublicKey) definition.authorPublicKey = current;
    }

    canCapture(entity) {
        return canCreateObjectTemplate(entity);
    }

    _canCopyForCapture(entity) {
        const permissions = this.grid.modules.get('core.permissions')?.api;
        const layerId = this.grid.modules.get('core.spaces')?.api?.getActiveLayer?.() ?? 0;
        return !permissions?.can || permissions.can('entity:duplicate', {
            layerId, targetOwnerId: entity.data?.owner, targetAccess: entity.data?.mutationAccess
        });
    }

    async createFromEntity(entity, name = null, options = {}) {
        const owner = this._currentPublicKey();
        const included = [];
        const selection = Array.isArray(entity) ? entity : null;
        const selectionCurrent = () => {
            const entities = this.grid.modules.get('core.entities')?.api;
            const active = this.grid.modules.get('core.spaces')?.api?.getActiveEntityIds?.();
            return selection.every(member => entities?.get?.(member.id) === member
                && (!(active instanceof Set) || active.has(member.id)));
        };
        const current = () => this.loaded && this._currentPublicKey() === owner &&
            (!selection || selectionCurrent()) &&
            !options.signal?.aborted && options.isCurrent?.() !== false &&
            included.every(member => this._canCopyForCapture(member));
        const assertCurrent = () => { if (!current()) throw new Error('Prefab capture was cancelled because its context changed'); };
        assertCurrent();
        const template = this._captureDefinition(selection ? selection[0] : entity, name, {
            includedOut: included,
            selection,
            validateEntity: member => {
                if (!this._canCopyForCapture(member)) throw new Error('Cannot capture Prefab: copy permission is required for every included object');
            }
        });
        const files = this.grid.modules.get('core.files')?.api;
        const missing = [];
        for (const hash of collectTemplateHashes(template)) {
            if (!await files?.hasBlobFor?.(hash)) missing.push(hash);
            assertCurrent();
        }
        if (missing.length) {
            throw new Error(
                `Download this object's ${missing.length} referenced asset${missing.length === 1 ? '' : 's'} first`
            );
        }
        // The source objects are on screen and fully loaded right now, which
        // is the best preview this Prefab will ever get. Capture before the
        // insert so the library is written once, and never let a failed
        // render cost the user the Prefab itself.
        const thumbnail = await this._captureThumbnail(included);
        assertCurrent();
        if (thumbnail) template.thumbnail = thumbnail;
        // Listeners can revise the live definition as soon as it is inserted.
        const initialDefinition = cloneJSON(template);
        const removeCapture = () => {
            const index = this.templates.indexOf(template);
            if (index < 0) return;
            this.templates.splice(index, 1);
            if (this.loaded && this._currentPublicKey() === owner) {
                this.grid.modules.emit('prefabs:changed', {});
                this.grid.modules.emit('templates:changed', {});
            }
        };
        try {
            // Keep an uncommitted capture out of unrelated writes already in
            // the queue. Insert only after its own final authority check.
            await this._save({ isCurrent: current, throwOnFailure: true, onFailure: removeCapture,
                beforeSnapshot: () => {
                    this.templates.unshift(template);
                    this._notifyChanged();
                }
            });
        } catch (error) {
            removeCapture();
            throw error;
        }
        // Record only after the guarded library save succeeds. A cancelled
        // capture must leave neither a definition nor a history commit behind.
        if (current()) await this.history?.record?.(initialDefinition, 'Created');
        return cloneJSON(template);
    }

    async _captureThumbnail(entities) {
        try {
            return await capturePrefabThumbnail(collectPrefabThumbnailSources(entities));
        } catch (error) {
            console.warn('[Prefabs] Could not capture a preview:', error);
            return null;
        }
    }

    // Preview state only: `updatedAt` deliberately stays put so attaching a
    // thumbnail cannot reorder the library, bump a revision, or outrank a
    // legacy record during the version-1 store merge.
    //
    // Capture is asynchronous, so a `core.inventory` reload can land between a
    // render and this write. The replacement manager has already adopted its
    // own normalized copy of the library, and writing here would both save a
    // stale collection over it and leave the live UI without the preview. A
    // destroyed manager therefore declines, and the next placement recaptures.
    async setThumbnail(id, rawThumbnail, options = {}) {
        if (options.signal?.aborted || options.isCurrent?.() === false) return false;
        const template = this.loaded ? this.get(id) : null;
        if (!template) return false;
        const thumbnail = normalizePrefabThumbnail(rawThumbnail);
        if (!thumbnail && rawThumbnail) {
            throw new Error('That Prefab preview is invalid or too large');
        }
        if (!thumbnail && !template.thumbnail) return false;
        if (thumbnail) template.thumbnail = thumbnail;
        else delete template.thumbnail;
        await this._changed(null, '', options);
        return true;
    }

    async clearThumbnail(id) {
        return await this.setThumbnail(id, null);
    }

    /**
     * Re-render a Prefab's preview from the world. A linked instance is the
     * faithful source; otherwise an explicitly supplied object (the world
     * selection, when it is the same type) stands in.
     *
     * Returns false only when there is nothing live to render, which is the
     * one outcome the caller can talk the user out of. A source that exists
     * but cannot be rendered or compressed throws instead, so the two never
     * arrive as the same answer.
     */
    async captureThumbnail(id, { entity = null } = {}) {
        if (!this.get(id)) throw new Error('That Prefab is no longer available');
        const entities = this.grid.modules.get('core.entities')?.api?.getAll?.() || [];
        const source = entities.find((candidate) =>
            candidate?.data?.prefabInstance?.definitionId === id) || entity || null;
        if (!source?.mesh) return false;
        const thumbnail = await this._captureThumbnail(this._attachedSubtree(source));
        if (!thumbnail) throw new Error('That object could not be rendered into a preview');
        return await this.setThumbnail(id, thumbnail);
    }

    // A placement is the one moment an older Prefab's objects are guaranteed
    // to exist in the world, so it is where a library saved before previews
    // (or one whose capture failed, or a variant still showing its base's
    // borrowed picture) grows its own. Never fails a placement.
    async _backfillThumbnail(id, entity, options = {}) {
        const template = this.get(id);
        const owned = template?.thumbnail && template.thumbnail.inherited !== true;
        if (!template || owned || !entity?.mesh || options.signal?.aborted || options.isCurrent?.() === false) return;
        try {
            const thumbnail = await this._captureThumbnail(this._attachedSubtree(entity));
            if (thumbnail) await this.setThumbnail(id, thumbnail, options);
        } catch (error) {
            console.warn('[Prefabs] Could not backfill a preview:', error);
        }
    }

    // A placed Prefab is a root plus whatever it attached below it, so a
    // preview of a live instance has to follow the same attachment edges the
    // capture walk does — without its validation, which a preview never needs.
    _attachedSubtree(rootEntity) {
        const childrenByParent = new Map();
        for (const candidate of this.grid.modules.get('core.entities')?.api?.getAll?.() || []) {
            const parentId = String(
                getParentAttachmentComponent(candidate)?.properties?.parentObjectId || ''
            ).trim();
            if (!parentId) continue;
            if (!childrenByParent.has(parentId)) childrenByParent.set(parentId, []);
            childrenByParent.get(parentId).push(candidate);
        }
        const included = [];
        const seen = new Set();
        const pending = [rootEntity];
        while (pending.length && included.length < PREFAB_MAX_OBJECTS) {
            const entity = pending.pop();
            const id = String(entity?.id ?? '');
            if (!entity || seen.has(id)) continue;
            seen.add(id);
            included.push(entity);
            const children = childrenByParent.get(id) || [];
            for (let index = children.length - 1; index >= 0; index--) pending.push(children[index]);
        }
        return included;
    }

    async createVariant(baseDefinitionId, name, overrides = []) {
        let base = this.get(baseDefinitionId);
        if (!base) throw new Error('The base Prefab is no longer available');
        if (base.version !== PREFAB_DEFINITION_VERSION) {
            const promoted = this._promoteLegacyDefinition(base);
            this.templates[this.templates.indexOf(base)] = promoted;
            base = promoted;
        }
        const cleanName = String(name || `${base.name} Variant`).trim().slice(0, 160);
        const patches = normalizePrefabPatches(overrides);
        const effective = this._expandDefinition(base);
        applyPrefabNodePatches(cloneJSON(effective.nodes, []), patches);
        const now = Date.now();
        const variant = normalizePrefabDefinition({
            version: PREFAB_DEFINITION_VERSION,
            id: freshId('prefab-variant'),
            name: cleanName || 'Prefab Variant',
            type: effective.type,
            createdAt: now,
            updatedAt: now,
            revision: 1,
            authorPublicKey: this._currentPublicKey(),
            rootNodeId: effective.rootNodeId,
            variant: {
                baseDefinitionId: base.id,
                baseRevision: base.revision,
                overrides: patches
            },
            // A fresh variant borrows its base's picture so its card is not
            // blank, marked as borrowed: overrides can change what the object
            // looks like, so the variant's own first placement replaces it.
            thumbnail: base.thumbnail ? { ...base.thumbnail, inherited: true } : undefined
        });
        this.templates.unshift(variant);
        await this._changed(variant, 'Created as a variant');
        return cloneJSON(variant);
    }

    async addNestedPrefab(definitionId, childDefinitionId, mountNodeId, options = {}) {
        let definition = this.get(definitionId);
        let child = this.get(childDefinitionId);
        if (!definition || !child) throw new Error('The Prefab dependency is no longer available');
        if (definition.variant) {
            throw new Error('Add nested Prefabs to the base definition or create a new base Prefab');
        }
        if (definition.version !== PREFAB_DEFINITION_VERSION) {
            const promoted = this._promoteLegacyDefinition(definition);
            this.templates[this.templates.indexOf(definition)] = promoted;
            definition = promoted;
        }
        if (child.version !== PREFAB_DEFINITION_VERSION) {
            const promoted = this._promoteLegacyDefinition(child);
            this.templates[this.templates.indexOf(child)] = promoted;
            child = promoted;
        }
        this._assertDefinitionAuthority(definition);
        if (!definition.nodes.some((node) => node.id === mountNodeId)) {
            throw new Error(`Prefab mount node '${mountNodeId}' does not exist`);
        }
        const mount = normalizeNestedPrefab({
            id: options.id || freshId('mount'),
            definitionId: child.id,
            definitionRevision: child.revision,
            mountNodeId,
            transform: normalizeLinkTransform(options.transform),
            overrides: options.overrides
        }, new Set(definition.nodes.map((node) => node.id)));
        if (!mount) throw new Error('The nested Prefab mount is invalid');
        if (definition.nestedPrefabs.some((candidate) => candidate.id === mount.id)) {
            throw new Error(`Prefab mount '${mount.id}' already exists`);
        }
        const before = cloneJSON(definition);
        const definitionIndex = this.templates.indexOf(definition);
        recordPrefabRevision(definition);
        definition.nestedPrefabs.push(mount);
        try {
            this._expandDefinition(definition);
        } catch (error) {
            this.templates[definitionIndex] = normalizePrefabDefinition(before);
            throw error;
        }
        await this._changed(definition, 'Mounted a nested Prefab');
        await this.reconcileDefinitionInstances(definition.id);
        return cloneJSON(mount);
    }

    async removeNestedPrefab(definitionId, mountId) {
        const definition = this.get(definitionId);
        if (!definition || definition.variant) return false;
        this._assertDefinitionAuthority(definition);
        const index = definition.nestedPrefabs.findIndex((mount) => mount.id === mountId);
        if (index < 0) return false;
        recordPrefabRevision(definition);
        definition.nestedPrefabs.splice(index, 1);
        await this._changed(definition, 'Removed a nested Prefab');
        await this.reconcileDefinitionInstances(definition.id);
        return true;
    }

    inspectDependencies(definitionId) {
        const root = this.get(definitionId);
        if (!root) return null;
        const direct = [];
        const visited = new Set();
        const path = [];
        const visit = (definition, stack = []) => {
            if (stack.includes(definition.id)) {
                throw new Error(`Prefab dependency cycle: ${[...stack, definition.id].join(' -> ')}`);
            }
            if (visited.has(definition.id)) return;
            visited.add(definition.id);
            path.push({
                definitionId: definition.id,
                name: definition.name,
                revision: normalizePrefabRevision(definition.revision, 1),
                variant: !!definition.variant
            });
            const dependencies = [];
            if (definition.variant) dependencies.push({
                kind: 'variant-base',
                definitionId: definition.variant.baseDefinitionId,
                revision: definition.variant.baseRevision
            });
            for (const nested of definition.nestedPrefabs || []) dependencies.push({
                kind: 'nested',
                mountId: nested.id,
                mountNodeId: nested.mountNodeId,
                definitionId: nested.definitionId,
                revision: nested.definitionRevision
            });
            if (definition.id === root.id) direct.push(...dependencies);
            for (const dependency of dependencies) {
                const childDefinition = this.get(dependency.definitionId);
                if (!childDefinition) {
                    path.push({
                        definitionId: dependency.definitionId,
                        missing: true,
                        via: dependency.kind
                    });
                    continue;
                }
                visit(childDefinition, [...stack, definition.id]);
            }
        };
        let graph = null;
        let error = null;
        try {
            visit(root);
            graph = this._expandDefinition(root);
        } catch (caught) {
            error = caught?.message || String(caught);
        }
        return {
            definitionId: root.id,
            revision: normalizePrefabRevision(root.revision, 1),
            direct,
            dependencies: path,
            objectCount: graph?.nodes.length || 0,
            nestingDepth: graph?.preview?.nestingDepth || 0,
            error
        };
    }

    async reviseDefinition(definitionId, patches = []) {
        let definition = this.get(definitionId);
        if (!definition) throw new Error('That Prefab is no longer available');
        if (definition.version !== PREFAB_DEFINITION_VERSION) {
            const promoted = this._promoteLegacyDefinition(definition);
            this.templates[this.templates.indexOf(definition)] = promoted;
            definition = promoted;
        }
        this._assertDefinitionAuthority(definition);
        const normalized = normalizePrefabPatches(patches);
        if (!normalized.length) return false;
        const effective = this._expandDefinition(definition);
        applyPrefabNodePatches(cloneJSON(effective.nodes, []), normalized);
        recordPrefabRevision(definition);
        if (definition.variant) {
            definition.variant.overrides.push(...normalized);
        } else {
            applyPrefabNodePatches(definition.nodes, normalized);
        }
        await this._changed(definition, 'Revised');
        await this.reconcileDefinitionInstances(definition.id);
        return true;
    }

    // `includedOut` collects the live entities the definition was captured
    // from, in capture order, so the caller can render a preview of exactly
    // what it stored (attachment children included, exclusions left out).
    _captureDefinition(rootEntity, name = null, { includedOut = null, validateEntity = null, selection = null } = {}) {
        if (!canCreateObjectTemplate(rootEntity)) {
            throw new Error('This object type cannot be saved as a Prefab');
        }
        const entitiesApi = this.grid.modules.get('core.entities')?.api;
        const spacesApi = this.grid.modules.get('core.spaces')?.api;
        const componentsApi = this.grid.modules.get('core.components')?.api;
        const activeIds = spacesApi?.getActiveEntityIds?.();
        // A drag selection is exact. Keep selected hierarchies, and attach
        // independent roots to the clicked object's highest selected parent
        // in the saved graph only. Never reparent live objects.
        const all = selection || entitiesApi?.getAll?.() || [rootEntity];
        const joined = new Set();
        if (selection) {
            const byId = new Map(selection.map(entity => [entity.id, entity]));
            const parentOf = entity => byId.get(getParentAttachmentComponent(entity)?.properties?.parentObjectId);
            const chain = new Set();
            while (parentOf(rootEntity)) {
                if (chain.has(rootEntity)) throw new Error('Cannot save a Prefab from an attachment cycle');
                chain.add(rootEntity);
                rootEntity = parentOf(rootEntity);
            }
            for (const member of selection) {
                if (!canCreateObjectTemplate(member) || (activeIds instanceof Set && !activeIds.has(member.id))) {
                    throw new Error('Every selected object must be eligible and in the active layer');
                }
                if (member !== rootEntity && !parentOf(member)) joined.add(member.id);
            }
        }
        const childrenByParent = new Map();
        for (const candidate of all) {
            const attachment = getParentAttachmentComponent(candidate);
            const parentId = joined.has(candidate.id) ? rootEntity.id
                : String(attachment?.properties?.parentObjectId || '').trim();
            if (!parentId) continue;
            if (!childrenByParent.has(parentId)) childrenByParent.set(parentId, []);
            childrenByParent.get(parentId).push(candidate);
        }
        for (const children of childrenByParent.values()) {
            children.sort((left, right) => String(left.id).localeCompare(String(right.id)));
        }

        const included = [];
        const parentByObjectId = new Map([[rootEntity.id, null]]);
        const excludedObjects = [];
        const excludedIds = new Set();
        const excludeBranch = (entity, reason) => {
            const pending = [{ entity, reason }];
            while (pending.length) {
                const { entity: candidate, reason: why } = pending.pop();
                const id = String(candidate.id);
                if (excludedIds.has(id)) continue;
                excludedIds.add(id);
                excludedObjects.push({ objectId: id, reason: why });
                const children = childrenByParent.get(id) || [];
                for (let index = children.length - 1; index >= 0; index--) {
                    pending.push({
                        entity: children[index],
                        reason: `Ancestor '${id}' was excluded from the Prefab`
                    });
                }
            }
        };
        const visiting = new Set();
        const visited = new Set();
        const pending = [{ entity: rootEntity }];
        while (pending.length) {
            const { entity, parentId = null, leaving = false } = pending.pop();
            const id = String(entity.id);
            if (leaving) {
                visiting.delete(id);
                continue;
            }
            if (visiting.has(id)) throw new Error(`Cannot save a Prefab from attachment cycle '${id}'`);
            if (visited.has(id)) continue;
            if (parentId !== null) {
                if (activeIds instanceof Set && !activeIds.has(id)) {
                    excludeBranch(entity, 'Attached object is outside the active layer');
                    continue;
                }
                if (!canCreateObjectTemplate(entity)) {
                    excludeBranch(entity, `Attached ${entity.type || 'object'} cannot be stored in a Prefab`);
                    continue;
                }
                parentByObjectId.set(id, parentId);
            }
            validateEntity?.(entity);
            visiting.add(id);
            visited.add(id);
            included.push(entity);
            if (included.length > PREFAB_MAX_OBJECTS) {
                throw new Error(`A Prefab can contain at most ${PREFAB_MAX_OBJECTS} objects`);
            }
            pending.push({ entity, leaving: true });
            const children = childrenByParent.get(id) || [];
            for (let index = children.length - 1; index >= 0; index--) {
                pending.push({ entity: children[index], parentId: id });
            }
        }
        if (selection && included.length !== selection.length) {
            throw new Error('Cannot save every selected object. Check for attachment cycles.');
        }
        if (Array.isArray(includedOut)) includedOut.push(...included);

        const rootAttachment = getParentAttachmentComponent(rootEntity);
        const rootParentId = String(rootAttachment?.properties?.parentObjectId || '').trim();
        if (rootParentId) {
            if (!excludedIds.has(rootParentId)) {
                excludedIds.add(rootParentId);
                excludedObjects.push({
                    objectId: rootParentId,
                    reason: 'The selected root is detached from its source parent'
                });
            }
        }
        if (included.length === 1 && !excludedObjects.length) {
            return captureObjectTemplate(rootEntity, { name });
        }

        const nodeIdByObjectId = new Map(included.map((entity, index) => [
            String(entity.id), `node-${index + 1}`
        ]));
        const nodeIds = new Set(nodeIdByObjectId.values());
        const fieldsByType = referenceFieldNames(componentsApi);
        const worldMatrixByObjectId = new Map();
        const internalReferences = [];
        const externalReferences = [];
        const nodes = [];
        for (const entity of included) {
            const objectId = String(entity.id);
            const parentObjectId = parentByObjectId.get(objectId);
            const worldResult = resolveAttachmentWorldMatrix(entity, entitiesApi, {
                worldMatrixCache: worldMatrixByObjectId
            });
            if (worldResult.error && (selection || parentObjectId)) {
                throw new Error(`Cannot capture '${entity.data?.name || objectId}': ${worldResult.error}`);
            }
            const worldMatrix = worldResult.matrix;
            worldMatrixByObjectId.set(objectId, worldMatrix);
            const localMatrix = parentObjectId
                ? worldMatrixByObjectId.get(parentObjectId).clone().invert().multiply(worldMatrix)
                : worldMatrix;
            const nodeId = nodeIdByObjectId.get(objectId);
            const data = sanitizeEntityData(entity, { includeTransform: false });
            if (joined.has(objectId)) {
                const { properties, error } = attachmentPropertiesForLocalMatrix(parentObjectId, localMatrix);
                if (error) throw new Error(error);
                data.components = (data.components || []).filter(c => c?.type !== 'parent-attachment');
                data.components.push({
                    id: freshId('component'), type: 'parent-attachment', version: 1, enabled: true, properties
                });
            }
            if (nodeId === 'node-1' && Array.isArray(data.components)) {
                data.components = data.components.filter((component) =>
                    component?.type !== 'parent-attachment');
            }
            const resolveReference = (targetId, path) => {
                const targetNodeId = nodeIdByObjectId.get(targetId)
                    || (nodeIds.has(targetId) ? targetId : null);
                if (targetNodeId) {
                    internalReferences.push({
                        nodeId,
                        targetNodeId,
                        path: ['nodes', nodeId, 'data', ...path]
                    });
                    return targetNodeId;
                }
                externalReferences.push({
                    objectId: targetId,
                    nodeId,
                    path: ['nodes', nodeId, 'data', ...path],
                    policy: 'preserve'
                });
                return targetId;
            };
            rewriteObjectReferences(data.components, resolveReference, { path: ['components'] });
            rewriteSchemaObjectReferences(
                data.components,
                fieldsByType,
                resolveReference,
                ['components']
            );
            nodes.push({
                id: nodeId,
                type: entity.type,
                parentNodeId: parentObjectId ? nodeIdByObjectId.get(parentObjectId) : null,
                transform: matrixTransform(localMatrix, { origin: !parentObjectId }),
                data
            });
        }
        const now = Date.now();
        const fallbackName = selection ? `${capturedEntityName(rootEntity)} group` : capturedEntityName(rootEntity);
        return normalizePrefabDefinition({
            version: PREFAB_DEFINITION_VERSION,
            id: freshId('prefab'),
            name: String(name || fallbackName).trim().slice(0, 160) || 'Untitled Object',
            type: rootEntity.type,
            createdAt: now,
            updatedAt: now,
            revision: 1,
            authorPublicKey: this._currentPublicKey(),
            rootNodeId: 'node-1',
            nodes,
            internalReferences,
            externalReferences,
            excludedObjects
        });
    }

    async rename(id, name) {
        const template = this.get(id);
        const clean = String(name || '').trim().slice(0, 160);
        if (!template || !clean || template.name === clean) return false;
        template.name = clean;
        template.updatedAt = Date.now();
        await this._changed(template, 'Renamed');
        return true;
    }

    _definitionDependents(id) {
        return this.templates.filter((definition) =>
            definition?.id !== id && (
                definition?.variant?.baseDefinitionId === id
                || definition?.nestedPrefabs?.some?.((mount) => mount.definitionId === id)
            ));
    }

    async rebaseDependency(definitionId, fromDefinitionId, toDefinitionId) {
        const definition = this.get(definitionId);
        let replacement = this.get(toDefinitionId);
        if (!definition || !replacement) {
            throw new Error('The Prefab dependency or replacement is unavailable');
        }
        this._assertDefinitionAuthority(definition);
        if (replacement.version !== PREFAB_DEFINITION_VERSION) {
            const promoted = this._promoteLegacyDefinition(replacement);
            this.templates[this.templates.indexOf(replacement)] = promoted;
            replacement = promoted;
        }
        const before = cloneJSON(definition);
        const definitionIndex = this.templates.indexOf(definition);
        let changed = false;
        recordPrefabRevision(definition);
        if (definition.variant?.baseDefinitionId === fromDefinitionId) {
            definition.variant.baseDefinitionId = replacement.id;
            definition.variant.baseRevision = replacement.revision;
            changed = true;
        }
        for (const mount of definition.nestedPrefabs || []) {
            if (mount.definitionId !== fromDefinitionId) continue;
            mount.definitionId = replacement.id;
            mount.definitionRevision = replacement.revision;
            changed = true;
        }
        if (!changed) {
            this.templates[definitionIndex] = normalizePrefabDefinition(before);
            return false;
        }
        try {
            this._expandDefinition(definition);
        } catch (error) {
            this.templates[definitionIndex] = normalizePrefabDefinition(before);
            throw new Error(`Cannot rebase Prefab dependency: ${error?.message || error}`);
        }
        await this._changed(definition, 'Rebased a dependency');
        await this.reconcileDefinitionInstances(definition.id);
        return true;
    }

    async remove(id) {
        const prefab = this._removablePrefab(id);
        if (!prefab) return false;
        const trash = this.grid.modules.get('core.storage')?.api?.trash;
        const remove = async () => {
            if (this._removablePrefab(id) !== prefab) return false;
            const { templates } = this;
            const index = templates.indexOf(prefab);
            templates.splice(index, 1);
            try {
                await this._changed(null, '', { throwOnFailure: !!trash });
            } catch (error) {
                // Another profile's library may have been loaded meanwhile.
                if (this.templates === templates) {
                    templates.splice(index, 0, prefab);
                    await this._changed();
                }
                throw error;
            }
            await this._dropHistory(id);
            return true;
        };
        if (!trash) return await remove();
        const history = await this.history?.capture?.(id) || null;
        const payload = { prefab: cloneJSON(prefab), history };
        return await trash.discard({
            module: 'core.inventory',
            kind: 'prefab',
            name: prefab.name,
            from: 'Prefabs',
            icon: 'grid:cube',
            payload
        }, async () => {
            const recorded = await this.history?.matches?.(id, history) ?? true;
            if (!recorded || JSON.stringify(cloneJSON(prefab)) !== JSON.stringify(payload.prefab)) {
                throw new Error('The Prefab changed while it was moving to Trash. Try again.');
            }
            return await remove();
        });
    }

    // Its objects can be cleaned up once neither another definition nor Trash
    // names them. The Prefab is already gone by now, so a failure here only
    // wastes space.
    async _dropHistory(id) {
        try {
            await this.history?.drop?.(id);
        } catch (error) {
            console.warn(`[Prefabs] Could not drop ${id} history:`, error);
        }
    }

    async restoreTrashItem(item, payload) {
        const prefab = item.kind === 'prefab' ? normalizeAnyPrefab(payload?.prefab) : null;
        if (!prefab) return null;
        if (this.get(prefab.id)) throw new Error('This Prefab is already in the library');
        if (payload.history) {
            if (!this.history) throw new Error('Version history is not running, so this stays in Trash');
            await this.history.restore(prefab.id, payload.history);
            if (this.get(prefab.id)) throw new Error('This Prefab is already in the library');
        }
        const named = (name) => this.templates.some((entry) => entry.name === name);
        if (named(prefab.name)) prefab.name = restoredName(prefab.name, named);
        this.templates.push(prefab);
        try {
            await this._changed(null, '', { throwOnFailure: true });
        } catch (error) {
            this.templates = this.templates.filter((entry) => entry !== prefab);
            this._notifyChanged();
            await this._dropHistory(prefab.id);
            throw error;
        }
        return { message: `Restored the Prefab “${prefab.name}”` };
    }

    // Null when it is not in the library; throws while something still uses it.
    _removablePrefab(id) {
        const prefab = this.templates.find((template) => template.id === id);
        if (!prefab) return null;
        const dependents = this._definitionDependents(id);
        if (dependents.length) {
            throw new Error(
                `Rebase ${dependents.length} dependent Prefab${dependents.length === 1 ? '' : 's'} before deleting this definition`
            );
        }
        const liveInstances = (this.grid.modules.get('core.entities')?.api?.getAll?.() || [])
            .filter((entity) => entity.data?.prefabInstance?.definitionId === id);
        if (liveInstances.length) {
            throw new Error(
                `Unpack or delete ${liveInstances.length} linked instance${liveInstances.length === 1 ? '' : 's'} before deleting this definition`
            );
        }
        return prefab;
    }

    collectHashes(into = new Set()) {
        for (const template of this.templates) collectTemplateHashes(template, into);
        return into;
    }

    /**
     * Build placeable entity records from a definition that is not in the
     * library, without spawning anything.
     *
     * A model unpack produces a definition on the fly and needs it placed as a
     * replacement for an existing object rather than as a new placement, so it
     * needs the records rather than the spawn. Everything the ordinary
     * placement path does still happens here: installed-type and local-blob
     * preflight, fresh world/component/action IDs, reference remapping,
     * parent-first world-matrix composition, and asset manifests rebound to the
     * destination space.
     */
    async buildRecords(definition, position = null, options = {}) {
        options = this._placementOptions(options);
        this._assertPlacementCurrent(options);
        const normalized = normalizePrefabDefinition(definition);
        if (!normalized) throw new Error('That object graph is not a valid Prefab definition');
        return await this._instantiateDefinition(normalized, position, {
            ...options,
            returnRecords: true
        });
    }

    _placementOptions(options) {
        const owner = this._currentPublicKey();
        const spaces = this.grid.modules.get('core.spaces')?.api;
        const world = JSON.stringify([spaces?.getContext?.(), spaces?.getActiveLayer?.()]);
        return { ...options, isCurrent: () => this.loaded && !options.signal?.aborted && options.isCurrent?.() !== false &&
            this._currentPublicKey() === owner && this.grid.modules.get('core.spaces')?.api === spaces &&
            JSON.stringify([spaces?.getContext?.(), spaces?.getActiveLayer?.()]) === world };
    }

    _assertPlacementCurrent(options) {
        if (options.signal?.aborted || options.isCurrent?.() === false) throw new Error('Prefab placement was cancelled because its context changed');
    }

    async instantiate(id, position = null, options = {}) {
        options = this._placementOptions(options);
        this._assertPlacementCurrent(options);
        let template = this.get(id);
        if (!template) throw new Error('That Prefab is no longer available');
        if (options?.linked === true && template.version !== PREFAB_DEFINITION_VERSION) {
            const promoted = this._promoteLegacyDefinition(template);
            this.templates[this.templates.indexOf(template)] = promoted;
            template = promoted;
            await this._changed();
            this._assertPlacementCurrent(options);
        }
        if (template.version === PREFAB_DEFINITION_VERSION) {
            const placed = await this._instantiateDefinition(template, position, options);
            await this._backfillThumbnail(id, placed, options);
            return placed;
        }
        const entities = this.grid.modules.get('core.entities')?.api;
        if (!(entities?.getTypes?.() || []).includes(template.type)) {
            throw new Error(`The object type '${template.type}' is not installed`);
        }

        let data = applySpawnData(template.data, template.spawnDefaults);
        data = await this.grid.modules.get('core.files')?.api
            ?.prepareManifestForCurrentSpace?.(data) || data;
        this._assertPlacementCurrent(options);
        delete data.id;
        delete data.owner;
        const transformDefaults = template.spawnDefaults?.transform || {};
        data.position = applySpawnVector(
            position || this._positionInFront(),
            transformDefaults.position,
            { x: 0, y: 1, z: -3 }
        );
        if (hasSpawnVector(transformDefaults.rotation)) {
            data.rotation = applySpawnVector(
                template.data?.rotation,
                transformDefaults.rotation,
                { x: 0, y: 0, z: 0 }
            );
        }
        if (hasSpawnVector(transformDefaults.scale)) {
            data.scale = applySpawnVector(
                template.data?.scale,
                transformDefaults.scale,
                { x: 1, y: 1, z: 1 }
            );
        }
        if (Array.isArray(data.components)) {
            data.components = this.grid.modules.get('core.components')?.api
                ?.cloneComponents?.(data.components) || cloneJSON(data.components, []);
        }

        const ui = this.grid.modules.get('core.ui')?.api;
        if (ui?.spawnEntityFromData) {
            const entity = await ui.spawnEntityFromData(template.type, data, 'place prefab', options);
            this._notifyExternalTargets(template, entity);
            await this._backfillThumbnail(id, entity, options);
            return entity;
        }
        const entity = await entities.spawn(template.type, data, { placement: true });
        if (options.signal?.aborted || options.isCurrent?.() === false) {
            if (entity && entities.get?.(entity.id) === entity) entities.remove?.(entity.id, { reason: 'prefab-placement-cancelled' });
            this._assertPlacementCurrent(options);
        }
        if (entity) this.grid.modules.get('core.spaces')?.api?.commitEntityTransform?.(entity.id);
        this._notifyExternalTargets(template, entity);
        await this._backfillThumbnail(id, entity, options);
        return entity;
    }

    async instantiateLinked(id, position = null, options = {}) {
        return await this.instantiate(id, position, { ...options, linked: true });
    }

    async _instantiateDefinition(definition, position = null, options = {}) {
        this._assertPlacementCurrent(options);
        const sourceDefinition = definition;
        definition = options.expandedDefinition || this._expandDefinition(definition, {
            sourceRevisions: options.sourceRevisions || null
        });
        const placementDefaults = options.applySpawnDefaults === false
            ? null
            : definition.spawnDefaults;
        const entities = this.grid.modules.get('core.entities')?.api;
        const installedTypes = new Set(entities?.getTypes?.() || []);
        const missingTypes = [...new Set(definition.nodes
            .map((node) => node.type)
            .filter((type) => !installedTypes.has(type)))];
        if (missingTypes.length) {
            throw new Error(`The object type '${missingTypes[0]}' is not installed`);
        }
        const files = this.grid.modules.get('core.files')?.api;
        const missingHashes = [];
        for (const hash of collectTemplateHashes(definition)) {
            if (!await files?.hasBlobFor?.(hash)) missingHashes.push(hash);
            this._assertPlacementCurrent(options);
        }
        if (missingHashes.length) {
            throw new Error(
                `This Prefab is missing ${missingHashes.length} referenced asset` +
                `${missingHashes.length === 1 ? '' : 's'}`
            );
        }

        const externalPolicy = ['preserve', 'clear', 'resolve'].includes(options.externalPolicy)
            ? options.externalPolicy
            : 'preserve';
        const resolutions = isPlainObject(options.externalResolutions)
            ? options.externalResolutions
            : {};
        const requestedNodeMap = isPlainObject(options.nodeMap) ? options.nodeMap : {};
        const worldIdByNodeId = new Map(definition.nodes.map((node) => [
            node.id,
            typeof requestedNodeMap[node.sourceKey] === 'string' && requestedNodeMap[node.sourceKey]
                ? requestedNodeMap[node.sourceKey]
                : freshId('entity')
        ]));
        const instanceId = options.linked === true
            ? options.instanceId || freshId('prefab-instance')
            : null;
        const rootObjectId = worldIdByNodeId.get(definition.rootNodeId);
        const componentIdByNodeId = new Map();
        const componentMap = isPlainObject(options.componentMap)
            ? cloneJSON(options.componentMap, {})
            : {};
        for (const node of definition.nodes) {
            const byOld = new Map();
            const byIndex = [];
            const authoredData = node.id === definition.rootNodeId
                ? applySpawnData(node.data, placementDefaults)
                : node.data;
            for (const component of authoredData?.components || []) {
                if (!isPlainObject(component)) {
                    byIndex.push(null);
                    continue;
                }
                const sourceComponentId = typeof component?.id === 'string' && component.id
                    ? component.id
                    : null;
                const componentKey = sourceComponentId
                    ? `${node.sourceKey}:${sourceComponentId}`
                    : null;
                const nextId = componentKey && typeof componentMap[componentKey] === 'string'
                    ? componentMap[componentKey]
                    : freshId('component');
                byIndex.push(nextId);
                if (sourceComponentId) {
                    if (!byOld.has(sourceComponentId)) byOld.set(sourceComponentId, nextId);
                    if (instanceId) componentMap[componentKey] = nextId;
                }
            }
            componentIdByNodeId.set(node.id, { byOld, byIndex });
        }
        const fieldsByType = referenceFieldNames(
            this.grid.modules.get('core.components')?.api
        );
        const worldMatrixByNodeId = new Map();
        const records = [];
        const overridesByNode = new Map();
        for (const override of Array.isArray(options.instanceOverrides)
            ? options.instanceOverrides
            : []) {
            if (typeof override?.nodeId !== 'string' || !Array.isArray(override.path)) continue;
            if (!overridesByNode.has(override.nodeId)) overridesByNode.set(override.nodeId, []);
            overridesByNode.get(override.nodeId).push(override);
        }
        for (const node of definition.nodes) {
            const isRoot = node.id === definition.rootNodeId;
            const spawnDefaults = isRoot ? placementDefaults : null;
            const data = applySpawnData(node.data, spawnDefaults);
            stripStaleCapabilities(data);
            for (const override of overridesByNode.get(node.sourceKey) || []) {
                const path = override.path[0] === 'data'
                    ? override.path.slice(1)
                    : override.path;
                if (!path.length) continue;
                setPrefabValueAtPath(data, path, override.value, {
                    remove: override.remove === true
                });
            }
            const components = Array.isArray(data.components) ? data.components : [];
            const componentIds = componentIdByNodeId.get(node.id);
            for (let index = 0; index < components.length; index++) {
                const component = components[index];
                const nextId = componentIds.byIndex[index];
                if (nextId) component.id = nextId;
                regenerateActionIds(component?.properties);
            }

            const remapComponentReferences = (value) => {
                if (Array.isArray(value)) {
                    for (const child of value) remapComponentReferences(child);
                    return;
                }
                if (!isPlainObject(value)) return;
                if (typeof value.componentId === 'string' && value.componentId) {
                    const targetNodeId = typeof value.objectId === 'string'
                        && worldIdByNodeId.has(value.objectId)
                        ? value.objectId
                        : (!value.objectId || value.objectId === 'self') ? node.id : null;
                    const nextComponentId = targetNodeId
                        ? componentIdByNodeId.get(targetNodeId)?.byOld.get(value.componentId)
                        : null;
                    if (nextComponentId) value.componentId = nextComponentId;
                }
                for (const child of Object.values(value)) remapComponentReferences(child);
            };
            remapComponentReferences(components);
            const resolveReference = (targetId) => {
                if (worldIdByNodeId.has(targetId)) return worldIdByNodeId.get(targetId);
                if (Object.prototype.hasOwnProperty.call(resolutions, targetId)) {
                    return String(resolutions[targetId] || '');
                }
                return externalPolicy === 'clear' ? '' : targetId;
            };
            const componentApi = this.grid.modules.get('core.components')?.api;
            if (typeof componentApi?.mapComponentReferences === 'function') {
                for (let index = 0; index < components.length; index++) {
                    components[index] = componentApi.mapComponentReferences(
                        components[index],
                        (reference, event) => {
                            if (!['object', 'component'].includes(reference.kind)
                                || !reference.objectId) return undefined;
                            const mappedObjectId = resolveReference(reference.objectId);
                            if (mappedObjectId === reference.objectId) return undefined;
                            if (typeof event.value === 'string') return mappedObjectId || null;
                            const mapped = {
                                ...event.value,
                                state: mappedObjectId ? 'resolved' : 'missing'
                            };
                            if (mappedObjectId) mapped.objectId = mappedObjectId;
                            else delete mapped.objectId;
                            return mapped;
                        }
                    );
                }
            }
            rewriteObjectReferences(components, resolveReference, { path: ['components'] });
            rewriteSchemaObjectReferences(components, fieldsByType, resolveReference, ['components']);
            // Recorded paths keep references from temporarily unavailable
            // component definitions deterministic without rewriting ordinary
            // user-authored strings that happen to equal a local node ID.
            for (const reference of definition.internalReferences || []) {
                if (reference.nodeId !== node.id) continue;
                const dataIndex = reference.path.indexOf('data');
                const targetId = worldIdByNodeId.get(reference.targetNodeId);
                if (dataIndex < 0 || !targetId) continue;
                setValueAtPath(data, reference.path.slice(dataIndex + 1), targetId);
            }
            for (const reference of definition.externalReferences) {
                if (reference.nodeId !== node.id) continue;
                const dataIndex = reference.path.indexOf('data');
                if (dataIndex < 0) continue;
                const target = Object.prototype.hasOwnProperty.call(
                    resolutions, reference.objectId
                )
                    ? String(resolutions[reference.objectId] || '')
                    : externalPolicy === 'clear' ? '' : reference.objectId;
                setValueAtPath(data, reference.path.slice(dataIndex + 1), target);
            }
            data.components = components;

            const parentWorld = node.parentNodeId
                ? worldMatrixByNodeId.get(node.parentNodeId)
                : null;
            const effectiveTransform = isRoot ? {
                ...node.transform,
                rotation: applySpawnVector(
                    node.transform?.rotation,
                    spawnDefaults?.transform?.rotation,
                    { x: 0, y: 0, z: 0 }
                ),
                scale: applySpawnVector(
                    node.transform?.scale,
                    spawnDefaults?.transform?.scale,
                    { x: 1, y: 1, z: 1 }
                )
            } : node.transform;
            const localMatrix = transformMatrix(effectiveTransform);
            const ordinaryRootPosition = position || this._positionInFront();
            const rootPosition = isRoot
                ? applySpawnVector(
                    ordinaryRootPosition,
                    spawnDefaults?.transform?.position,
                    { x: 0, y: 1, z: -3 }
                )
                : ordinaryRootPosition;
            const worldMatrix = parentWorld
                ? parentWorld.clone().multiply(localMatrix)
                : transformMatrix(effectiveTransform, rootPosition);
            worldMatrixByNodeId.set(node.id, worldMatrix);
            const worldTransform = matrixTransform(worldMatrix);
            data.id = worldIdByNodeId.get(node.id);
            delete data.owner;
            data.position = worldTransform.position;
            data.rotation = worldTransform.rotation;
            data.scale = worldTransform.scale;
            if (instanceId) {
                const provenance = node.provenance || {
                    definitionId: sourceDefinition.id,
                    definitionRevision: sourceDefinition.revision,
                    nodeId: node.id,
                    mountPath: []
                };
                data.prefabLink = {
                    version: PREFAB_LINK_VERSION,
                    instanceId,
                    rootDefinitionId: sourceDefinition.id,
                    rootObjectId,
                    definitionId: provenance.definitionId,
                    definitionRevision: provenance.definitionRevision,
                    nodeId: provenance.nodeId,
                    nodeKey: node.sourceKey,
                    mountPath: cloneJSON(provenance.mountPath, [])
                };
                if (node.id === definition.rootNodeId) {
                    data.prefabInstance = {
                        version: PREFAB_LINK_VERSION,
                        instanceId,
                        definitionId: sourceDefinition.id,
                        definitionRevision: normalizePrefabRevision(sourceDefinition.revision, 1),
                        rootObjectId,
                        nodeMap: Object.fromEntries(definition.nodes.map((candidate) => [
                            candidate.sourceKey,
                            worldIdByNodeId.get(candidate.id)
                        ])),
                        componentMap,
                        sourceRevisions: cloneJSON(definition.sourceRevisions, {}),
                        overrides: cloneJSON(options.instanceOverrides, []),
                        structural: cloneJSON(options.structural, {
                            removedNodeKeys: [],
                            addedObjectIds: []
                        })
                    };
                }
            }
            if (node.parentNodeId) {
                const attachment = components.find((component) =>
                    component?.type === 'parent-attachment');
                if (!attachment) {
                    throw new Error(`Prefab node '${node.id}' is missing its Parent / Attachment component`);
                }
                const parentId = worldIdByNodeId.get(node.parentNodeId);
                if (attachment.properties?.parentBone) {
                    // The graph transform records the fallback relative to the
                    // parent object. Bone offsets are a different frame: keep
                    // their authored TRS, and only remap the owning model ID.
                    attachment.properties.parentObjectId = parentId;
                } else {
                    const attachmentResult = attachmentPropertiesForLocalMatrix(
                        parentId, localMatrix, attachment.properties);
                    if (attachmentResult.error) throw new Error(attachmentResult.error);
                    attachment.properties = attachmentResult.properties;
                }
            }
            const prepared = await files?.prepareManifestForCurrentSpace?.(data) || data;
            this._assertPlacementCurrent(options);
            records.push({ type: node.type, data: prepared, nodeId: node.id });
        }

        if (options.returnRecords === true) {
            return {
                records,
                expandedDefinition: definition,
                instanceId,
                rootObjectId,
                nodeMap: Object.fromEntries(definition.nodes.map((node) => [
                    node.sourceKey, worldIdByNodeId.get(node.id)
                ])),
                componentMap
            };
        }

        const ui = this.grid.modules.get('core.ui')?.api;
        if (!ui?.spawnEntityGraphFromData) {
            throw new Error('This Grid build cannot place multi-object Prefabs');
        }
        const spawned = await ui.spawnEntityGraphFromData(
            records,
            options.historyLabel || 'place prefab',
            options
        );
        const rootIndex = definition.nodes.findIndex((node) => node.id === definition.rootNodeId);
        const root = spawned?.[rootIndex] || null;
        if (externalPolicy !== 'clear') {
            const effectiveTargets = definition.externalTargets.map((targetId) =>
                Object.prototype.hasOwnProperty.call(resolutions, targetId)
                    ? String(resolutions[targetId] || '')
                    : targetId).filter(Boolean);
            this._notifyExternalTargets({
                ...definition,
                externalTargets: effectiveTargets
            }, root);
        }
        return root;
    }

    _findInstanceRoot(instanceOrEntityId) {
        const entities = this.grid.modules.get('core.entities')?.api;
        const direct = entities?.get?.(instanceOrEntityId);
        if (direct?.data?.prefabInstance?.version === PREFAB_LINK_VERSION) return direct;
        const instanceId = direct?.data?.prefabLink?.instanceId || instanceOrEntityId;
        const rootObjectId = direct?.data?.prefabLink?.rootObjectId;
        const byRootId = rootObjectId ? entities?.get?.(rootObjectId) : null;
        if (byRootId?.data?.prefabInstance?.instanceId === instanceId) return byRootId;
        return (entities?.getAll?.() || []).find((entity) =>
            entity.data?.prefabInstance?.version === PREFAB_LINK_VERSION
            && entity.data.prefabInstance.instanceId === instanceId) || null;
    }

    _instanceContext(instanceOrEntityId) {
        const root = this._findInstanceRoot(instanceOrEntityId);
        const instance = root?.data?.prefabInstance;
        if (!root || !instance) throw new Error('That object is not a linked Prefab instance');
        const definition = this.get(instance.definitionId);
        if (!definition) throw new Error(`Prefab definition '${instance.definitionId}' is unavailable`);
        const oldGraph = this._expandDefinition(definition, {
            sourceRevisions: instance.sourceRevisions || {
                [definition.id]: instance.definitionRevision
            }
        });
        return { root, instance, definition, oldGraph };
    }

    _canonicalInstanceData(entity, node, graph, instance) {
        const data = sanitizeEntityData(entity, { includeTransform: false });
        delete data.prefabLink;
        delete data.prefabInstance;
        const nodeMap = instance.nodeMap || {};
        const worldToNodeId = new Map();
        const graphByKey = new Map(graph.nodes.map((candidate) => [candidate.sourceKey, candidate]));
        for (const [key, worldId] of Object.entries(nodeMap)) {
            const mapped = graphByKey.get(key);
            if (mapped && typeof worldId === 'string') worldToNodeId.set(worldId, mapped.id);
        }
        const componentToSource = new Map();
        const componentMap = instance.componentMap || {};
        for (const candidate of graph.nodes) {
            for (const component of candidate.data?.components || []) {
                if (typeof component?.id !== 'string' || !component.id) continue;
                const liveId = componentMap[`${candidate.sourceKey}:${component.id}`];
                if (typeof liveId === 'string') {
                    componentToSource.set(liveId, component.id);
                }
            }
        }
        for (const component of data.components || []) {
            if (componentToSource.has(component?.id)) component.id = componentToSource.get(component.id);
        }
        rewriteComponentIds(data.components, (id) => componentToSource.get(id) || id);
        const resolveObject = (id) => worldToNodeId.get(id) || id;
        rewriteObjectReferences(data.components, resolveObject, { path: ['components'] });
        rewriteSchemaObjectReferences(
            data.components,
            referenceFieldNames(this.grid.modules.get('core.components')?.api),
            resolveObject,
            ['components']
        );
        stripGeneratedActionIds(data.components);
        return data;
    }

    inspectInstance(instanceOrEntityId) {
        const context = this._instanceContext(instanceOrEntityId);
        const entities = this.grid.modules.get('core.entities')?.api;
        const overrides = [];
        for (const node of context.oldGraph.nodes) {
            const worldId = context.instance.nodeMap?.[node.sourceKey];
            const entity = worldId ? entities?.get?.(worldId) : null;
            if (!entity) continue;
            const expected = cloneJSON(node.data, {});
            stripGeneratedActionIds(expected.components);
            const actual = this._canonicalInstanceData(
                entity,
                node,
                context.oldGraph,
                context.instance
            );
            for (const patch of diffPrefabValues(expected, actual, ['data'])) {
                overrides.push({ nodeId: node.sourceKey, ...patch });
            }
        }
        const expectedKeys = new Set(context.oldGraph.nodes.map((node) => node.sourceKey));
        const removedNodeKeys = Object.keys(context.instance.nodeMap || {}).filter((key) =>
            expectedKeys.has(key) && !entities?.get?.(context.instance.nodeMap[key]));
        const mappedIds = new Set(Object.values(context.instance.nodeMap || {}));
        const addedObjectIds = [];
        for (const entity of entities?.getAll?.() || []) {
            if (mappedIds.has(entity.id)) continue;
            const attachment = getParentAttachmentComponent(entity);
            const parentId = String(attachment?.properties?.parentObjectId || '');
            if (entity.data?.prefabLink?.instanceId === context.instance.instanceId
                || mappedIds.has(parentId)) addedObjectIds.push(entity.id);
        }
        return {
            instanceId: context.instance.instanceId,
            rootObjectId: context.root.id,
            definitionId: context.definition.id,
            definitionRevision: normalizePrefabRevision(context.definition.revision, 1),
            instanceRevision: normalizePrefabRevision(context.instance.definitionRevision, 1),
            overrides,
            structural: {
                removedNodeKeys: [...new Set(removedNodeKeys)],
                addedObjectIds: [...new Set(addedObjectIds)]
            },
            provenance: context.oldGraph.nodes.map((node) => ({
                nodeKey: node.sourceKey,
                worldObjectId: context.instance.nodeMap?.[node.sourceKey] || null,
                ...cloneJSON(node.provenance, {})
            }))
        };
    }

    captureInstanceOverrides(instanceOrEntityId) {
        const status = this.inspectInstance(instanceOrEntityId);
        const root = this._findInstanceRoot(instanceOrEntityId);
        root.data.prefabInstance.overrides = cloneJSON(status.overrides, []);
        root.data.prefabInstance.structural = cloneJSON(status.structural, {});
        this.grid.modules.get('core.spaces')?.api?.commitEntityTransform?.(root.id, {
            propertyOverrides: {
                prefabInstance: cloneJSON(root.data.prefabInstance)
            }
        });
        return status;
    }

    _assertInstanceAuthority(context, extraIds = [], {
        requireDelete = true,
        requireSpawn = true
    } = {}) {
        const permissions = this.grid.modules.get('core.permissions')?.api;
        if (!permissions?.can) return;
        const spaces = this.grid.modules.get('core.spaces')?.api;
        const layerId = spaces?.getActiveLayer?.() ?? 0;
        const entities = this.grid.modules.get('core.entities')?.api;
        const ids = new Set([
            ...Object.values(context.instance.nodeMap || {}),
            ...extraIds
        ]);
        for (const id of ids) {
            const entity = entities?.get?.(id);
            if (!entity) continue;
            const args = {
                layerId,
                targetOwnerId: entity.data?.owner,
                targetAccess: entity.data?.mutationAccess
            };
            if (!permissions.can('entity:modify', args)) {
                throw new Error('You do not have permission to modify this Prefab instance');
            }
            if (requireDelete && !permissions.can('entity:delete', args)) {
                throw new Error('You do not have permission to reconcile this Prefab instance');
            }
        }
        if (requireSpawn && !permissions.can('entity:spawn', { layerId })) {
            throw new Error('You do not have permission to reconcile this Prefab instance');
        }
    }

    _snapshotEntityRecord(entity) {
        const data = cloneJSON(entity.data, {});
        data.id = entity.id;
        data.position = vectorRecord(entity.position, { x: 0, y: 0, z: 0 });
        data.rotation = vectorRecord(entity.rotation, { x: 0, y: 0, z: 0 });
        data.scale = vectorRecord(entity.scale, { x: 1, y: 1, z: 1 });
        return { type: entity.type, data };
    }

    async _replaceRecordsAtomic(removeIds, records, rollbackRecords = null) {
        const entities = this.grid.modules.get('core.entities')?.api;
        const components = this.grid.modules.get('core.components')?.api;
        const spaces = this.grid.modules.get('core.spaces')?.api;
        const fallback = rollbackRecords || [...new Set(removeIds)]
            .map((id) => entities?.get?.(id))
            .filter(Boolean)
            .map((entity) => this._snapshotEntityRecord(entity));
        for (const id of [...new Set(removeIds)].reverse()) {
            entities?.remove?.(id, { reason: 'prefab-reconcile' });
        }
        const spawned = [];
        try {
            for (const record of records) {
                const entity = await entities?.spawn?.(record.type, cloneJSON(record.data, {}), {
                    requiredId: record.data.id,
                    deferComponentRuntime: true
                });
                if (!entity) throw new Error(`Could not create '${record.type}'`);
                spawned.push(entity);
            }
            for (const entity of spawned) {
                delete entity._deferComponentRuntime;
                components?.attachObject?.(entity);
                spaces?.commitEntityTransform?.(entity.id, { components: true });
            }
            return spawned;
        } catch (error) {
            for (const entity of [...spawned].reverse()) {
                delete entity._deferComponentRuntime;
                entities?.remove?.(entity.id, { reason: 'prefab-reconcile-rollback' });
            }
            const restored = [];
            for (const record of fallback) {
                const entity = await entities?.spawn?.(record.type, cloneJSON(record.data, {}), {
                    requiredId: record.data.id,
                    deferComponentRuntime: true
                });
                if (entity) restored.push(entity);
            }
            for (const entity of restored) {
                delete entity._deferComponentRuntime;
                components?.attachObject?.(entity);
            }
            throw new Error(`Could not reconcile Prefab atomically: ${error?.message || error}`);
        }
    }

    async reconcileInstance(instanceOrEntityId, options = {}) {
        const context = this._instanceContext(instanceOrEntityId);
        const status = options.status || this.inspectInstance(instanceOrEntityId);
        const overrides = Array.isArray(options.overrides) ? options.overrides : status.overrides;
        const structural = isPlainObject(options.structural) ? options.structural : status.structural;
        this._assertInstanceAuthority(context, structural.addedObjectIds || []);
        const currentGraph = this._expandDefinition(context.definition);
        const removedKeys = new Set(structural.removedNodeKeys || []);
        const removedNodeIds = new Set();
        for (const node of currentGraph.nodes) {
            if (removedKeys.has(node.sourceKey) || removedNodeIds.has(node.parentNodeId)) {
                removedNodeIds.add(node.id);
            }
        }
        if (removedNodeIds.has(currentGraph.rootNodeId)) {
            throw new Error('A linked Prefab root cannot be structurally removed; use Unpack or delete');
        }
        if (removedNodeIds.size) {
            currentGraph.nodes = currentGraph.nodes.filter((node) => !removedNodeIds.has(node.id));
            currentGraph.internalReferences = currentGraph.internalReferences.filter((reference) =>
                !removedNodeIds.has(reference.nodeId));
            currentGraph.externalReferences = currentGraph.externalReferences.filter((reference) =>
                !removedNodeIds.has(reference.nodeId));
        }
        const built = await this._instantiateDefinition(context.definition, {
            x: context.root.position.x,
            y: context.root.position.y,
            z: context.root.position.z
        }, {
            linked: true,
            expandedDefinition: currentGraph,
            instanceId: context.instance.instanceId,
            nodeMap: context.instance.nodeMap,
            componentMap: context.instance.componentMap,
            instanceOverrides: overrides,
            structural,
            applySpawnDefaults: false,
            returnRecords: true
        });
        const entities = this.grid.modules.get('core.entities')?.api;
        const oldIds = new Set(Object.values(context.instance.nodeMap || {}));
        if (options.removeAdded === true) {
            for (const id of structural.addedObjectIds || []) oldIds.add(id);
        }
        const beforeRecords = [...oldIds]
            .map((id) => entities?.get?.(id))
            .filter(Boolean)
            .map((entity) => this._snapshotEntityRecord(entity));
        for (const record of built.records) {
            const existing = entities?.get?.(record.data.id);
            if (existing?.data?.owner) record.data.owner = existing.data.owner;
        }
        const spawned = await this._replaceRecordsAtomic([...oldIds], built.records, beforeRecords);
        if (options.registerUndo === true) {
            const afterRecords = built.records.map((record) => cloneJSON(record));
            const afterIds = afterRecords.map((record) => record.data.id);
            this.grid.modules.get('core.ui')?.api?.registerUndo?.({
                label: options.historyLabel || 'reconcile prefab',
                undo: () => this._replaceRecordsAtomic(afterIds, beforeRecords, afterRecords),
                redo: () => this._replaceRecordsAtomic(
                    beforeRecords.map((record) => record.data.id),
                    afterRecords,
                    beforeRecords
                )
            });
        }
        return spawned.find((entity) => entity.id === built.rootObjectId) || spawned[0] || null;
    }

    async reconcileDefinitionInstances(definitionId, options = {}) {
        const startedAt = Date.now();
        const roots = (this.grid.modules.get('core.entities')?.api?.getAll?.() || [])
            .filter((entity) => entity.data?.prefabInstance?.version === PREFAB_LINK_VERSION)
            .filter((entity) => entity.data.prefabInstance.definitionId === definitionId
                || Object.prototype.hasOwnProperty.call(
                    entity.data.prefabInstance.sourceRevisions || {}, definitionId
                ));
        const results = [];
        let failedCount = 0;
        for (const root of roots) {
            try {
                results.push(await this.reconcileInstance(root.id, {
                    overrides: options.overridesByInstance?.get?.(
                        root.data.prefabInstance.instanceId
                    ),
                    historyLabel: 'reconcile prefab definition'
                }));
            } catch (error) {
                failedCount += 1;
                this.grid.modules.emit('prefab:reconcile-error', {
                    definitionId,
                    instanceId: root.data.prefabInstance.instanceId,
                    message: error?.message || String(error)
                });
            }
        }
        this.grid.modules.emit('prefab:reconciled', {
            definitionId,
            instanceCount: roots.length,
            reconciledCount: results.length,
            failedCount,
            objectCount: roots.reduce((total, root) => total + Math.min(
                PREFAB_MAX_OBJECTS,
                Object.keys(root.data.prefabInstance.nodeMap || {}).length
            ), 0),
            durationMs: Math.max(0, Date.now() - startedAt)
        });
        return results;
    }

    async reconcileOutdatedInstances() {
        const roots = (this.grid.modules.get('core.entities')?.api?.getAll?.() || [])
            .filter((entity) => entity.data?.prefabInstance?.version === PREFAB_LINK_VERSION);
        const results = [];
        for (const root of roots) {
            const instance = root.data.prefabInstance;
            const definition = this.get(instance.definitionId);
            if (!definition) continue;
            let current;
            try {
                current = this._expandDefinition(definition);
            } catch (error) {
                this.grid.modules.emit('prefab:reconcile-error', {
                    definitionId: definition.id,
                    instanceId: instance.instanceId,
                    message: error?.message || String(error)
                });
                continue;
            }
            const stale = Object.entries(current.sourceRevisions).some(([id, revision]) =>
                instance.sourceRevisions?.[id] !== revision);
            if (!stale) continue;
            try {
                results.push(await this.reconcileInstance(root.id));
            } catch (error) {
                this.grid.modules.emit('prefab:reconcile-error', {
                    definitionId: definition.id,
                    instanceId: instance.instanceId,
                    message: error?.message || String(error)
                });
            }
        }
        return results;
    }

    async applyInstance(instanceOrEntityId, options = {}) {
        const context = this._instanceContext(instanceOrEntityId);
        this._assertDefinitionAuthority(context.definition);
        const status = this.inspectInstance(instanceOrEntityId);
        const selected = Array.isArray(options.paths) && options.paths.length
            ? status.overrides.filter((override) => options.paths.some((path) =>
                JSON.stringify(path) === JSON.stringify(override.path)))
            : status.overrides;
        if (!selected.length) return false;
        const beforeById = new Map();
        const touch = (definition) => {
            if (beforeById.has(definition.id)) return;
            this._assertDefinitionAuthority(definition);
            beforeById.set(definition.id, cloneJSON(definition));
            recordPrefabRevision(definition);
        };
        try {
            for (const override of selected) {
                const node = context.oldGraph.nodes.find((candidate) =>
                    candidate.sourceKey === override.nodeId);
                if (!node) continue;
                const patch = {
                    nodeId: node.provenance.nodeId,
                    path: override.path,
                    value: override.value,
                    remove: override.remove
                };
                if (context.definition.variant && !node.provenance.mountPath.length) {
                    touch(context.definition);
                    context.definition.variant.overrides.push(patch);
                } else if (context.definition.variant
                    && node.provenance.mountPath.length === 1) {
                    touch(context.definition);
                    const mountId = node.provenance.mountPath[0];
                    let layer = context.definition.variant.nestedOverrides.find((candidate) =>
                        candidate.mountId === mountId);
                    if (!layer) {
                        layer = { mountId, overrides: [] };
                        context.definition.variant.nestedOverrides.push(layer);
                    }
                    layer.overrides.push(patch);
                } else if (!node.provenance.mountPath.length
                    && node.provenance.definitionId === context.definition.id) {
                    touch(context.definition);
                    applyPrefabNodePatches(context.definition.nodes, [patch]);
                } else if (node.provenance.mountPath.length === 1) {
                    touch(context.definition);
                    const mount = context.definition.nestedPrefabs.find((candidate) =>
                        candidate.id === node.provenance.mountPath[0]);
                    if (!mount) throw new Error('The nested Prefab mount is no longer available');
                    mount.overrides.push(patch);
                } else {
                    // Deeper nodes retain their own definition provenance. An
                    // Apply at that depth revises that source directly instead
                    // of flattening the nested layers into the top definition.
                    const source = this.get(node.provenance.definitionId);
                    if (!source) {
                        throw new Error(
                            `Nested Prefab '${node.provenance.definitionId}' is unavailable`
                        );
                    }
                    touch(source);
                    if (source.variant) source.variant.overrides.push(patch);
                    else applyPrefabNodePatches(source.nodes, [patch]);
                }
            }
        } catch (error) {
            for (const [id, snapshot] of beforeById) {
                const index = this.templates.findIndex((item) => item.id === id);
                if (index >= 0) this.templates[index] = normalizePrefabDefinition(snapshot);
            }
            throw error;
        }
        if (!beforeById.size) return false;
        const remaining = status.overrides.filter((override) => !selected.includes(override));
        const afterById = new Map([...beforeById.keys()].map((id) => [id, cloneJSON(this.get(id))]));
        await this._changed([...afterById.values()], 'Applied instance overrides');
        const overridesByInstance = new Map([[status.instanceId, remaining]]);
        for (const definitionId of beforeById.keys()) {
            await this.reconcileDefinitionInstances(definitionId, { overridesByInstance });
        }
        const restoreDefinitions = async (snapshots, message) => {
            const restored = [];
            for (const [id, snapshot] of snapshots) {
                const index = this.templates.findIndex((item) => item.id === id);
                if (index < 0) continue;
                this.templates[index] = normalizePrefabDefinition(snapshot);
                restored.push(this.templates[index]);
            }
            await this._changed(restored, message);
            for (const id of snapshots.keys()) await this.reconcileDefinitionInstances(id);
        };
        this.grid.modules.get('core.ui')?.api?.registerUndo?.({
            label: 'apply prefab override',
            undo: () => this._track(() => restoreDefinitions(beforeById, 'Undid instance overrides')),
            redo: () => this._track(() => restoreDefinitions(afterById, 'Reapplied instance overrides'))
        });
        return true;
    }

    async revertInstance(instanceOrEntityId, options = {}) {
        const status = this.inspectInstance(instanceOrEntityId);
        const remaining = Array.isArray(options.paths) && options.paths.length
            ? status.overrides.filter((override) => !options.paths.some((path) =>
                JSON.stringify(path) === JSON.stringify(override.path)))
            : [];
        return await this.reconcileInstance(instanceOrEntityId, {
            status,
            overrides: remaining,
            structural: options.keepStructural === true
                ? status.structural
                : { removedNodeKeys: [], addedObjectIds: status.structural.addedObjectIds },
            removeAdded: options.keepStructural !== true,
            registerUndo: true,
            historyLabel: 'revert prefab override'
        });
    }

    async unpackInstance(instanceOrEntityId) {
        const context = this._instanceContext(instanceOrEntityId);
        this._assertInstanceAuthority(context, [], {
            requireDelete: false,
            requireSpawn: false
        });
        const entities = this.grid.modules.get('core.entities')?.api;
        const records = Object.values(context.instance.nodeMap || {})
            .map((id) => entities?.get?.(id))
            .filter(Boolean);
        const before = records.map((entity) => this._snapshotEntityRecord(entity));
        for (const entity of records) {
            delete entity.data.prefabLink;
            delete entity.data.prefabInstance;
            this.grid.modules.get('core.spaces')?.api?.commitEntityTransform?.(entity.id, {
                components: true,
                propertyOverrides: { prefabLink: null, prefabInstance: null }
            });
        }
        const after = records.map((entity) => this._snapshotEntityRecord(entity));
        const apply = (snapshots) => {
            for (const snapshot of snapshots) {
                const entity = entities?.get?.(snapshot.data.id);
                if (!entity) continue;
                entity.data = cloneJSON(snapshot.data, {});
                this.grid.modules.get('core.components')?.api?.reconcileObject?.(entity.id);
                this.grid.modules.get('core.spaces')?.api?.commitEntityTransform?.(entity.id, {
                    components: true,
                    propertyOverrides: {
                        prefabLink: entity.data.prefabLink || null,
                        prefabInstance: entity.data.prefabInstance || null
                    }
                });
            }
        };
        this.grid.modules.get('core.ui')?.api?.registerUndo?.({
            label: 'unpack prefab',
            undo: () => apply(before),
            redo: () => apply(after)
        });
        return true;
    }

    _notifyExternalTargets(template, entity) {
        if (!entity || !template.externalTargets?.length) return;
        const activeIds = this.grid.modules.get('core.spaces')?.api?.getActiveEntityIds?.();
        const unresolved = template.externalTargets.filter((id) =>
            !(activeIds instanceof Set ? activeIds.has(id) :
                this.grid.modules.get('core.entities')?.api?.get?.(id)));
        if (!unresolved.length) return;
        this.grid.modules.get('core.ui')?.api?.showNotification?.(
            `Placed with ${unresolved.length} unresolved external action ` +
            `target${unresolved.length === 1 ? '' : 's'}`,
            4000
        );
    }

    _positionInFront() {
        const scene = this.grid.modules.get('core.scene');
        const placement = scene?.api?.getPlacementPose?.({ distance: 3, minY: 0.5 });
        if (placement?.position) return { ...placement.position };
        if (!scene?.camera) return { x: 0, y: 1, z: -3 };
        const direction = scene.camera.getWorldDirection(new THREE.Vector3());
        const position = scene.camera.position.clone().addScaledVector(direction, 3);
        return { x: position.x, y: Math.max(position.y, 0.5), z: position.z };
    }

    // The point a positionless instantiate() would pick. A caller placing
    // several Prefabs at once needs it up front: instantiate() re-derives the
    // same camera-forward point every call, so a loop would stack the whole
    // group on one spot.
    placementBasePosition() {
        return this._positionInFront();
    }
}

// Additive class alias for new callers. The historical export remains usable
// while both names intentionally address the same manager and durable store.
export const PrefabManager = ObjectTemplateManager;
