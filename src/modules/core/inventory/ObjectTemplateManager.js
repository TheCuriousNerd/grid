import * as THREE from 'three';
import {
    attachmentPropertiesForLocalMatrix,
    getParentAttachmentComponent,
    resolveAttachmentWorldMatrix
} from '../components/builtins/ParentAttachmentComponent.js';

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
    directKeys = new Set(['objectId', 'parentObjectId', 'targetObjectId'])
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

    const fallbackName = data.name || entity.type.split(':').at(-1) || 'Object';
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
        data
    };
}

export const normalizePrefab = normalizeObjectTemplate;

export function normalizePrefabDefinition(raw) {
    if (!raw || raw.version !== PREFAB_DEFINITION_VERSION
        || typeof raw.id !== 'string' || !raw.id
        || typeof raw.rootNodeId !== 'string' || !raw.rootNodeId
        || !Array.isArray(raw.nodes) || !raw.nodes.length || raw.nodes.length > 256) return null;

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
        let cursor = node;
        const chain = new Set();
        while (cursor?.parentNodeId) {
            if (chain.has(cursor.id)) return null;
            chain.add(cursor.id);
            cursor = nodes.find((candidate) => candidate.id === cursor.parentNodeId);
        }
        orderedIds.add(node.id);
    }
    if (rootCount !== 1 || nodes.find((node) => node.id === raw.rootNodeId)?.parentNodeId !== null) {
        return null;
    }

    const createdAt = Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : Date.now();
    const updatedAt = Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : createdAt;
    const root = nodes.find((node) => node.id === raw.rootNodeId);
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
    return {
        version: PREFAB_DEFINITION_VERSION,
        id: raw.id,
        name: String(raw.name || root.data.name || root.type.split(':').at(-1) || 'Object')
            .trim().slice(0, 160) || 'Untitled Object',
        type: root.type,
        createdAt,
        updatedAt,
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
        preview: {
            rootType: root.type,
            objectCount: nodes.length
        }
    };
}

function legacyProjection(definition) {
    if (definition?.version !== PREFAB_DEFINITION_VERSION) {
        return normalizeObjectTemplate(definition);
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
        data
    });
}

function normalizeAnyPrefab(raw) {
    return normalizePrefabDefinition(raw) || normalizeObjectTemplate(raw);
}

export class ObjectTemplateManager {
    constructor(grid) {
        this.grid = grid;
        this.templates = [];
        this.loaded = false;
        this._saving = Promise.resolve();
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

    async _save() {
        const snapshot = cloneJSON(this.templates, []);
        const hasRichDefinitions = snapshot.some((prefab) =>
            prefab?.version === PREFAB_DEFINITION_VERSION);
        const payload = {
            version: OBJECT_TEMPLATE_STORE_VERSION,
            templates: hasRichDefinitions
                ? snapshot.map(legacyProjection).filter(Boolean)
                : snapshot
        };
        if (hasRichDefinitions) {
            payload.prefabsVersion = PREFAB_DEFINITION_VERSION;
            payload.prefabs = snapshot;
        }
        this._saving = this._saving.then(() =>
            this.grid.modules.get('core.storage')?.api?.saveFile?.(this._storeFilename(), payload)
        ).catch((error) => console.warn('[Prefabs] Save failed:', error));
        await this._saving;
    }

    async _changed() {
        this.grid.modules.emit('prefabs:changed', {});
        // Compatibility event for installed modules built against the original
        // Object Template API. Emit exactly once for each mutation.
        this.grid.modules.emit('templates:changed', {});
        await this._save();
    }

    list() {
        return this.templates.map((template) => cloneJSON(template));
    }

    listLegacyProjections() {
        return this.templates.map(legacyProjection).filter(Boolean);
    }

    get(id) {
        return this.templates.find((template) => template.id === id) || null;
    }

    canCapture(entity) {
        return canCreateObjectTemplate(entity);
    }

    async createFromEntity(entity, name = null) {
        const template = this._captureDefinition(entity, name);
        const files = this.grid.modules.get('core.files')?.api;
        const missing = [];
        for (const hash of collectTemplateHashes(template)) {
            if (!await files?.hasBlobFor?.(hash)) missing.push(hash);
        }
        if (missing.length) {
            throw new Error(
                `Download this object's ${missing.length} referenced asset${missing.length === 1 ? '' : 's'} first`
            );
        }
        this.templates.unshift(template);
        await this._changed();
        return cloneJSON(template);
    }

    _captureDefinition(rootEntity, name = null) {
        if (!canCreateObjectTemplate(rootEntity)) {
            throw new Error('This object type cannot be saved as a Prefab');
        }
        const entitiesApi = this.grid.modules.get('core.entities')?.api;
        const spacesApi = this.grid.modules.get('core.spaces')?.api;
        const componentsApi = this.grid.modules.get('core.components')?.api;
        const activeIds = spacesApi?.getActiveEntityIds?.();
        const all = entitiesApi?.getAll?.() || [rootEntity];
        const childrenByParent = new Map();
        for (const candidate of all) {
            const attachment = getParentAttachmentComponent(candidate);
            const parentId = String(attachment?.properties?.parentObjectId || '').trim();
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
            const id = String(entity.id);
            if (excludedIds.has(id)) return;
            excludedIds.add(id);
            excludedObjects.push({ objectId: id, reason });
            for (const child of childrenByParent.get(id) || []) {
                excludeBranch(child, `Ancestor '${id}' was excluded from the Prefab`);
            }
        };
        const visiting = new Set();
        const visited = new Set();
        const walk = (entity) => {
            const id = String(entity.id);
            if (visiting.has(id)) throw new Error(`Cannot save a Prefab from attachment cycle '${id}'`);
            if (visited.has(id)) return;
            visiting.add(id);
            visited.add(id);
            included.push(entity);
            if (included.length > 256) {
                throw new Error('A Prefab can contain at most 256 objects');
            }
            for (const child of childrenByParent.get(id) || []) {
                const childId = String(child.id);
                if (visiting.has(childId)) {
                    throw new Error(`Cannot save a Prefab from attachment cycle '${childId}'`);
                }
                if (activeIds instanceof Set && !activeIds.has(childId)) {
                    excludeBranch(child, 'Attached object is outside the active layer');
                    continue;
                }
                if (!canCreateObjectTemplate(child)) {
                    excludeBranch(
                        child,
                        `Attached ${child.type || 'object'} cannot be stored in a Prefab`
                    );
                    continue;
                }
                parentByObjectId.set(childId, id);
                walk(child);
            }
            visiting.delete(id);
        };
        walk(rootEntity);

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
            const worldResult = resolveAttachmentWorldMatrix(entity, entitiesApi, {});
            if (worldResult.error && parentObjectId) {
                throw new Error(`Cannot capture '${entity.data?.name || objectId}': ${worldResult.error}`);
            }
            const worldMatrix = worldResult.matrix;
            worldMatrixByObjectId.set(objectId, worldMatrix);
            const localMatrix = parentObjectId
                ? worldMatrixByObjectId.get(parentObjectId).clone().invert().multiply(worldMatrix)
                : worldMatrix;
            const nodeId = nodeIdByObjectId.get(objectId);
            const data = sanitizeEntityData(entity, { includeTransform: false });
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
        const fallbackName = rootEntity.data?.name
            || rootEntity.type.split(':').at(-1) || 'Object';
        return normalizePrefabDefinition({
            version: PREFAB_DEFINITION_VERSION,
            id: freshId('prefab'),
            name: String(name || fallbackName).trim().slice(0, 160) || 'Untitled Object',
            type: rootEntity.type,
            createdAt: now,
            updatedAt: now,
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
        await this._changed();
        return true;
    }

    async remove(id) {
        const index = this.templates.findIndex((template) => template.id === id);
        if (index < 0) return false;
        this.templates.splice(index, 1);
        await this._changed();
        return true;
    }

    collectHashes(into = new Set()) {
        for (const template of this.templates) collectTemplateHashes(template, into);
        return into;
    }

    async instantiate(id, position = null, options = {}) {
        const template = this.get(id);
        if (!template) throw new Error('That Prefab is no longer available');
        if (template.version === PREFAB_DEFINITION_VERSION) {
            return await this._instantiateDefinition(template, position, options);
        }
        const entities = this.grid.modules.get('core.entities')?.api;
        if (!(entities?.getTypes?.() || []).includes(template.type)) {
            throw new Error(`The object type '${template.type}' is not installed`);
        }

        let data = cloneJSON(template.data, {});
        data = await this.grid.modules.get('core.files')?.api
            ?.prepareManifestForCurrentSpace?.(data) || data;
        delete data.id;
        delete data.owner;
        data.position = position || this._positionInFront();
        if (Array.isArray(data.components)) {
            data.components = this.grid.modules.get('core.components')?.api
                ?.cloneComponents?.(data.components) || cloneJSON(data.components, []);
        }

        const ui = this.grid.modules.get('core.ui')?.api;
        if (ui?.spawnEntityFromData) {
            const entity = await ui.spawnEntityFromData(template.type, data, 'place prefab');
            this._notifyExternalTargets(template, entity);
            return entity;
        }
        const entity = await entities.spawn(template.type, data);
        if (entity) this.grid.modules.get('core.spaces')?.api?.commitEntityTransform?.(entity.id);
        this._notifyExternalTargets(template, entity);
        return entity;
    }

    async _instantiateDefinition(definition, position = null, options = {}) {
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
        const worldIdByNodeId = new Map(definition.nodes.map((node) => [
            node.id, freshId('entity')
        ]));
        const componentIdByNodeId = new Map();
        for (const node of definition.nodes) {
            const byOld = new Map();
            const byIndex = [];
            for (const component of node.data?.components || []) {
                if (!isPlainObject(component)) {
                    byIndex.push(null);
                    continue;
                }
                const nextId = freshId('component');
                byIndex.push(nextId);
                if (typeof component?.id === 'string' && component.id) {
                    if (!byOld.has(component.id)) byOld.set(component.id, nextId);
                }
            }
            componentIdByNodeId.set(node.id, { byOld, byIndex });
        }
        const fieldsByType = referenceFieldNames(
            this.grid.modules.get('core.components')?.api
        );
        const worldMatrixByNodeId = new Map();
        const records = [];
        for (const node of definition.nodes) {
            const data = cloneJSON(node.data, {});
            stripStaleCapabilities(data);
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
            const localMatrix = transformMatrix(node.transform);
            const worldMatrix = parentWorld
                ? parentWorld.clone().multiply(localMatrix)
                : transformMatrix(node.transform, position || this._positionInFront());
            worldMatrixByNodeId.set(node.id, worldMatrix);
            const worldTransform = matrixTransform(worldMatrix);
            data.id = worldIdByNodeId.get(node.id);
            delete data.owner;
            data.position = worldTransform.position;
            data.rotation = worldTransform.rotation;
            data.scale = worldTransform.scale;
            if (node.parentNodeId) {
                const attachment = components.find((component) =>
                    component?.type === 'parent-attachment');
                if (!attachment) {
                    throw new Error(`Prefab node '${node.id}' is missing its Parent / Attachment component`);
                }
                const attachmentResult = attachmentPropertiesForLocalMatrix(
                    worldIdByNodeId.get(node.parentNodeId),
                    localMatrix,
                    attachment.properties
                );
                if (attachmentResult.error) throw new Error(attachmentResult.error);
                attachment.properties = attachmentResult.properties;
            }
            const prepared = await files?.prepareManifestForCurrentSpace?.(data) || data;
            records.push({ type: node.type, data: prepared, nodeId: node.id });
        }

        const ui = this.grid.modules.get('core.ui')?.api;
        if (!ui?.spawnEntityGraphFromData) {
            throw new Error('This Grid build cannot place multi-object Prefabs');
        }
        const spawned = await ui.spawnEntityGraphFromData(records, 'place prefab');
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
        if (!scene?.camera) return { x: 0, y: 1, z: -3 };
        const direction = scene.camera.getWorldDirection(new THREE.Vector3());
        const position = scene.camera.position.clone().addScaledVector(direction, 3);
        return { x: position.x, y: Math.max(position.y, 0.5), z: position.z };
    }
}

// Additive class alias for new callers. The historical export remains usable
// while both names intentionally address the same manager and durable store.
export const PrefabManager = ObjectTemplateManager;
