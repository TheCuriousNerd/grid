// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { mergeSpawnDefaults } from './SpawnDefaults.js';

export const PREFAB_LINK_VERSION = 1;
export const PREFAB_MAX_NESTING_DEPTH = 8;
export const PREFAB_MAX_OBJECTS = 4096;
export const PREFAB_REVISION_HISTORY_LIMIT = 20;

const FORBIDDEN_PATH_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

export function clonePrefabValue(value, fallback = null) {
    try {
        return JSON.parse(JSON.stringify(value));
    } catch {
        return fallback;
    }
}

export function isPrefabRecord(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function normalizePrefabRevision(value, fallback = 1) {
    const revision = Number(value);
    return Number.isSafeInteger(revision) && revision > 0 ? revision : fallback;
}

export function normalizePrefabPatch(raw) {
    if (!isPrefabRecord(raw) || typeof raw.nodeId !== 'string' || !raw.nodeId
        || !Array.isArray(raw.path) || !raw.path.length || raw.path.length > 64) return null;
    const path = [];
    for (const segment of raw.path) {
        if ((typeof segment !== 'string' && !Number.isSafeInteger(segment))
            || FORBIDDEN_PATH_KEYS.has(segment)) return null;
        path.push(segment);
    }
    if (raw.remove === true) return { nodeId: raw.nodeId, path, remove: true };
    if (!Object.prototype.hasOwnProperty.call(raw, 'value') || raw.value === undefined) return null;
    const value = clonePrefabValue(raw.value, undefined);
    if (value === undefined) return null;
    return { nodeId: raw.nodeId, path, value };
}

export function normalizePrefabPatches(raw, { limit = 4096 } = {}) {
    if (!Array.isArray(raw) || raw.length > limit) return [];
    return raw.map(normalizePrefabPatch).filter(Boolean);
}

export function normalizeNestedPrefab(raw, nodeIds) {
    if (!isPrefabRecord(raw) || typeof raw.id !== 'string' || !raw.id
        || typeof raw.definitionId !== 'string' || !raw.definitionId
        || typeof raw.mountNodeId !== 'string' || !nodeIds.has(raw.mountNodeId)) return null;
    return {
        id: raw.id,
        definitionId: raw.definitionId,
        definitionRevision: normalizePrefabRevision(raw.definitionRevision, 1),
        mountNodeId: raw.mountNodeId,
        transform: normalizeLinkTransform(raw.transform),
        overrides: normalizePrefabPatches(raw.overrides)
    };
}

export function normalizePrefabVariant(raw) {
    if (!isPrefabRecord(raw) || typeof raw.baseDefinitionId !== 'string'
        || !raw.baseDefinitionId) return null;
    return {
        baseDefinitionId: raw.baseDefinitionId,
        baseRevision: normalizePrefabRevision(raw.baseRevision, 1),
        overrides: normalizePrefabPatches(raw.overrides),
        nestedOverrides: Array.isArray(raw.nestedOverrides)
            ? raw.nestedOverrides.filter((entry) => isPrefabRecord(entry)
                && typeof entry.mountId === 'string' && entry.mountId)
                .map((entry) => ({
                    mountId: entry.mountId,
                    overrides: normalizePrefabPatches(entry.overrides)
                }))
            : []
    };
}

export function normalizeLinkTransform(raw) {
    const number = (value, fallback) => Number.isFinite(Number(value)) ? Number(value) : fallback;
    return {
        position: {
            x: number(raw?.position?.x, 0),
            y: number(raw?.position?.y, 0),
            z: number(raw?.position?.z, 0)
        },
        rotation: {
            x: number(raw?.rotation?.x, 0),
            y: number(raw?.rotation?.y, 0),
            z: number(raw?.rotation?.z, 0)
        },
        scale: {
            x: number(raw?.scale?.x, 1),
            y: number(raw?.scale?.y, 1),
            z: number(raw?.scale?.z, 1)
        }
    };
}

export function getPrefabValueAtPath(root, path) {
    let cursor = root;
    for (const segment of path || []) {
        if (!cursor || typeof cursor !== 'object' || !(segment in cursor)) return undefined;
        cursor = cursor[segment];
    }
    return cursor;
}

export function setPrefabValueAtPath(root, path, value, { remove = false } = {}) {
    if (!root || typeof root !== 'object' || !Array.isArray(path) || !path.length) return false;
    let cursor = root;
    for (let index = 0; index < path.length - 1; index++) {
        const segment = path[index];
        if (FORBIDDEN_PATH_KEYS.has(segment)) return false;
        if (!cursor[segment] || typeof cursor[segment] !== 'object') {
            cursor[segment] = Number.isSafeInteger(path[index + 1]) ? [] : {};
        }
        cursor = cursor[segment];
    }
    const last = path.at(-1);
    if (FORBIDDEN_PATH_KEYS.has(last)) return false;
    if (remove) {
        if (Array.isArray(cursor) && Number.isSafeInteger(last)) cursor.splice(last, 1);
        else delete cursor[last];
    } else {
        cursor[last] = clonePrefabValue(value);
    }
    return true;
}

export function applyPrefabNodePatches(nodes, patches) {
    const byId = new Map((nodes || []).map((node) => [node.id, node]));
    for (const patch of normalizePrefabPatches(patches)) {
        const node = byId.get(patch.nodeId);
        if (!node) throw new Error(`Prefab override targets missing node '${patch.nodeId}'`);
        setPrefabValueAtPath(node, patch.path, patch.value, { remove: patch.remove === true });
    }
    return nodes;
}

// Lay a variant's own changes over what its base holds.
export function applyPrefabVariant(effective, { id, variant }) {
    applyPrefabNodePatches(effective.nodes, variant.overrides);
    for (const layer of variant.nestedOverrides || []) {
        const mount = effective.nestedPrefabs?.find?.((candidate) => candidate.id === layer.mountId);
        if (!mount) throw new Error(`Prefab variant '${id}' targets missing mount '${layer.mountId}'`);
        mount.overrides = [...(mount.overrides || []), ...clonePrefabValue(layer.overrides, [])];
    }
    return effective;
}

export function snapshotPrefabRevision(definition) {
    const snapshot = clonePrefabValue(definition, {});
    delete snapshot.revisionHistory;
    // The preview thumbnail is presentation, not definition state: keeping a
    // copy per revision would multiply an encoded image across the twenty
    // snapshots this history holds. A restored revision recaptures instead.
    delete snapshot.thumbnail;
    return snapshot;
}

export function recordPrefabRevision(definition) {
    const history = Array.isArray(definition.revisionHistory)
        ? definition.revisionHistory.map((entry) => clonePrefabValue(entry)).filter(Boolean)
        : [];
    history.push({
        revision: normalizePrefabRevision(definition.revision, 1),
        snapshot: snapshotPrefabRevision(definition)
    });
    definition.revisionHistory = history.slice(-PREFAB_REVISION_HISTORY_LIMIT);
    definition.revision = normalizePrefabRevision(definition.revision, 1) + 1;
    definition.updatedAt = Date.now();
    return definition.revision;
}

function definitionAtRevision(definition, revision) {
    if (!definition) return null;
    const wanted = normalizePrefabRevision(revision, definition.revision || 1);
    if (normalizePrefabRevision(definition.revision, 1) === wanted) return definition;
    return definition.revisionHistory?.find?.((entry) => entry?.revision === wanted)?.snapshot || null;
}

function qualifiedNodeId(prefix, nodeId) {
    return prefix ? `${prefix}/${nodeId}` : nodeId;
}

function sourceKey(definitionId, mountPath, nodeId) {
    return `${mountPath.length ? mountPath.join('/') : 'root'}::${definitionId}::${nodeId}`;
}

function qualifyReferencePath(path, nodeId) {
    const next = clonePrefabValue(path, []);
    if (next[0] === 'nodes' && next.length > 1) next[1] = nodeId;
    return next;
}

function attachmentForTransform(parentNodeId, transform, mountId) {
    return {
        id: `nested-attachment-${mountId}`,
        type: 'parent-attachment',
        version: 1,
        enabled: true,
        properties: {
            parentObjectId: parentNodeId,
            localX: transform.position.x,
            localY: transform.position.y,
            localZ: transform.position.z,
            localRotationX: transform.rotation.x,
            localRotationY: transform.rotation.y,
            localRotationZ: transform.rotation.z,
            localScaleX: transform.scale.x,
            localScaleY: transform.scale.y,
            localScaleZ: transform.scale.z
        }
    };
}

/**
 * Resolve variants and nested Prefabs into one parent-first placement graph.
 * The returned provenance remains layered, so expansion is never written back
 * as a flattened definition or variant.
 */
export function expandPrefabGraph(rootDefinition, getDefinition, {
    sourceRevisions = null,
    maxDepth = PREFAB_MAX_NESTING_DEPTH,
    maxObjects = PREFAB_MAX_OBJECTS
} = {}) {
    if (!rootDefinition || typeof getDefinition !== 'function') {
        throw new Error('A Prefab definition resolver is required');
    }
    const result = {
        ...clonePrefabValue(rootDefinition, {}),
        nodes: [],
        internalReferences: [],
        externalReferences: [],
        externalTargets: [],
        provenance: new Map(),
        sourceRevisions: {},
        dependencyPath: []
    };
    const externalTargets = new Set();

    const resolveEffective = (definition, stack) => {
        const requestedRevision = sourceRevisions?.[definition.id] || definition.revision;
        const selected = definitionAtRevision(definition, requestedRevision);
        if (!selected) {
            throw new Error(
                `Prefab '${definition.id}' revision ${requestedRevision} is no longer available`
            );
        }
        result.sourceRevisions[selected.id] = normalizePrefabRevision(selected.revision, 1);
        if (!selected.variant) return clonePrefabValue(selected);
        const baseId = selected.variant.baseDefinitionId;
        if (stack.includes(baseId)) {
            throw new Error(`Prefab dependency cycle: ${[...stack, baseId].join(' -> ')}`);
        }
        const baseCurrent = getDefinition(baseId);
        const base = definitionAtRevision(
            baseCurrent,
            sourceRevisions
                ? sourceRevisions[baseId] || selected.variant.baseRevision
                : baseCurrent?.revision
        );
        if (!base) throw new Error(`Prefab variant base '${baseId}' is unavailable`);
        result.sourceRevisions[base.id] = normalizePrefabRevision(base.revision, 1);
        const effective = resolveEffective(base, [...stack, baseId]);
        applyPrefabVariant(effective, selected);
        effective.id = selected.id;
        effective.name = selected.name;
        effective.type = selected.type || effective.type;
        effective.revision = normalizePrefabRevision(selected.revision, 1);
        effective.variant = clonePrefabValue(selected.variant);
        effective.variantBaseDefinitionId = baseId;
        effective.variantBaseRevision = normalizePrefabRevision(base.revision, 1);
        effective.revisionHistory = clonePrefabValue(selected.revisionHistory, []);
        effective.spawnDefaults = mergeSpawnDefaults(
            effective.spawnDefaults,
            selected.spawnDefaults
        ) || undefined;
        return effective;
    };

    const append = (definition, {
        prefix = '',
        mountPath = [],
        parentNodeId = null,
        mountTransform = null,
        mountOverrides = [],
        stack = []
    } = {}) => {
        if (mountPath.length > maxDepth) {
            throw new Error(`Prefab nesting exceeds ${maxDepth} levels at ${mountPath.join(' -> ')}`);
        }
        if (stack.includes(definition.id)) {
            throw new Error(`Prefab dependency cycle: ${[...stack, definition.id].join(' -> ')}`);
        }
        const nextStack = [...stack, definition.id];
        const effective = resolveEffective(definition, nextStack);
        if (!mountPath.length) {
            if (effective.spawnDefaults) {
                result.spawnDefaults = clonePrefabValue(effective.spawnDefaults);
            } else {
                delete result.spawnDefaults;
            }
        }
        applyPrefabNodePatches(effective.nodes, mountOverrides);
        result.sourceRevisions[definition.id] = normalizePrefabRevision(effective.revision, 1);
        if (!result.dependencyPath.includes(definition.id)) result.dependencyPath.push(definition.id);

        const localToQualified = new Map(effective.nodes.map((node) => [
            node.id, qualifiedNodeId(prefix, node.id)
        ]));
        for (const sourceNode of effective.nodes) {
            if (result.nodes.length >= maxObjects) {
                throw new Error(`Prefab dependency graph exceeds ${maxObjects} objects at ${nextStack.join(' -> ')}`);
            }
            const node = clonePrefabValue(sourceNode);
            const localId = sourceNode.id;
            node.id = localToQualified.get(localId);
            node.parentNodeId = sourceNode.parentNodeId
                ? localToQualified.get(sourceNode.parentNodeId)
                : parentNodeId;
            if (!sourceNode.parentNodeId && parentNodeId) {
                node.transform = normalizeLinkTransform(mountTransform);
                const components = Array.isArray(node.data.components) ? node.data.components : [];
                node.data.components = [
                    attachmentForTransform(parentNodeId, node.transform, mountPath.at(-1)),
                    ...components.filter((component) => component?.type !== 'parent-attachment')
                ];
            }
            const key = sourceKey(definition.id, mountPath, localId);
            node.sourceKey = key;
            node.provenance = {
                definitionId: definition.id,
                definitionRevision: normalizePrefabRevision(effective.revision, 1),
                baseDefinitionId: effective.variantBaseDefinitionId || null,
                nodeId: localId,
                mountPath: [...mountPath]
            };
            result.provenance.set(key, node.provenance);
            result.nodes.push(node);
        }

        for (const reference of effective.internalReferences || []) {
            const nodeId = localToQualified.get(reference.nodeId);
            const targetNodeId = localToQualified.get(reference.targetNodeId);
            if (!nodeId || !targetNodeId) continue;
            const path = qualifyReferencePath(reference.path, nodeId);
            result.internalReferences.push({ nodeId, targetNodeId, path });
            const node = result.nodes.find((candidate) => candidate.id === nodeId);
            const dataIndex = path.indexOf('data');
            if (node && dataIndex >= 0) {
                setPrefabValueAtPath(node.data, path.slice(dataIndex + 1), targetNodeId);
            }
        }
        for (const reference of effective.externalReferences || []) {
            const nodeId = localToQualified.get(reference.nodeId);
            if (!nodeId) continue;
            result.externalReferences.push({
                ...clonePrefabValue(reference),
                nodeId,
                path: qualifyReferencePath(reference.path, nodeId)
            });
            externalTargets.add(reference.objectId);
        }
        for (const target of effective.externalTargets || []) externalTargets.add(target);

        const nestedIds = new Set();
        for (const nested of effective.nestedPrefabs || []) {
            if (nestedIds.has(nested.id)) {
                throw new Error(`Prefab '${definition.id}' has duplicate mount '${nested.id}'`);
            }
            nestedIds.add(nested.id);
            const child = getDefinition(nested.definitionId);
            if (!child) throw new Error(`Nested Prefab '${nested.definitionId}' is unavailable`);
            const mountNode = localToQualified.get(nested.mountNodeId);
            if (!mountNode) {
                throw new Error(
                    `Nested Prefab '${nested.definitionId}' has missing mount '${nested.mountNodeId}'`
                );
            }
            append(child, {
                prefix: qualifiedNodeId(prefix, nested.id),
                mountPath: [...mountPath, nested.id],
                parentNodeId: mountNode,
                mountTransform: nested.transform,
                mountOverrides: nested.overrides,
                stack: nextStack
            });
        }
    };

    append(rootDefinition);
    result.rootNodeId = result.nodes[0]?.id || rootDefinition.rootNodeId;
    result.externalTargets = [...externalTargets];
    result.preview = {
        rootType: result.nodes[0]?.type || rootDefinition.type,
        objectCount: result.nodes.length,
        dependencyCount: Math.max(0, result.dependencyPath.length - 1),
        nestingDepth: result.nodes.reduce((max, node) =>
            Math.max(max, node.provenance?.mountPath?.length || 0), 0)
    };
    return result;
}

function sameJSON(left, right) {
    return JSON.stringify(left) === JSON.stringify(right);
}

export function diffPrefabValues(expected, actual, path = [], into = []) {
    if (sameJSON(expected, actual)) return into;
    if (Array.isArray(expected) || Array.isArray(actual)) {
        if (!Array.isArray(expected) || !Array.isArray(actual) || expected.length !== actual.length) {
            into.push({ path: [...path], value: clonePrefabValue(actual) });
            return into;
        }
        for (let index = 0; index < expected.length; index++) {
            diffPrefabValues(expected[index], actual[index], [...path, index], into);
        }
        return into;
    }
    if (isPrefabRecord(expected) && isPrefabRecord(actual)) {
        const keys = new Set([...Object.keys(expected), ...Object.keys(actual)]);
        for (const key of keys) {
            if (!(key in actual)) into.push({ path: [...path, key], remove: true });
            else if (!(key in expected)) {
                into.push({ path: [...path, key], value: clonePrefabValue(actual[key]) });
            } else diffPrefabValues(expected[key], actual[key], [...path, key], into);
        }
        return into;
    }
    into.push({ path: [...path], value: clonePrefabValue(actual) });
    return into;
}
