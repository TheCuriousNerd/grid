import { canonicalize } from '../spaces/LayerHistory.js';
import { diffPropertyTrees } from '../spaces/LayerHistoryDiff.js';
import { resolveMerge, threeWayMergeTrees } from '../spaces/LayerHistoryMerge.js';
import { snapshotPrefabRevision } from './PrefabLinks.js';

/**
 * Prefab definitions as commit history.
 *
 * A Prefab already had revisions, an author key, and a twenty-entry snapshot
 * ring. What it lacked was durability past twenty, deduplication, a diff, and
 * any way to hand a definition to another person with proof of who wrote it —
 * all of which layer history already has. So a Prefab commit *is* a layer
 * commit: the same object store, retention, signatures, backups, and
 * three-way merge, with a tree that happens to hold exactly one record.
 *
 *     record = { id: <definitionId>, type: 'prefab:definition', data: <snapshot> }
 *     tree   = { entities: { "<definitionId>": <recordHash> }, ... }
 *
 * The snapshot deliberately excludes `revisionHistory` (otherwise every commit
 * would contain every earlier one) and the thumbnail (presentation, and an
 * encoded image per revision multiplies fast). Both are exactly what
 * `snapshotPrefabRevision` already strips for the ring.
 *
 * The ring keeps being written. It is the rollback-compatible projection: an
 * older build, or a rolled-back one, still finds the history it knows how to
 * read, exactly like the dual `templates`/`prefabs` payload.
 */

export const PREFAB_HISTORY_RECORD_TYPE = 'prefab:definition';
export const PREFAB_HISTORY_FILE_PREFIX = 'prefab_history_';

// Top-level definition fields that are content rather than bookkeeping. The
// revision counter and timestamps move on every save and would make an
// untouched Prefab look changed.
const MERGEABLE_META_FIELDS = Object.freeze([
    'name', 'rootNodeId', 'externalTargets',
    'internalReferences', 'externalReferences', 'excludedObjects'
]);

export function prefabHistoryRecord(definition) {
    return {
        id: definition?.id,
        type: PREFAB_HISTORY_RECORD_TYPE,
        data: snapshotPrefabRevision(definition)
    };
}

export function prefabFromHistoryRecord(record) {
    return record?.type === PREFAB_HISTORY_RECORD_TYPE && record?.data ? record.data : null;
}

function nodeContentMap(definition) {
    const map = {};
    for (const node of definition?.nodes || []) {
        if (node?.id) map[node.id] = canonicalize(node);
    }
    return map;
}

function metaOf(definition) {
    const meta = {};
    for (const field of MERGEABLE_META_FIELDS) meta[field] = definition?.[field] ?? null;
    if (definition?.variant) {
        meta.variantBase = {
            baseDefinitionId: definition.variant.baseDefinitionId,
            baseRevision: definition.variant.baseRevision
        };
    }
    return meta;
}

// A definition's nodes are matched by id and compared by content, which is
// exactly the shape the layer three-way merge already takes: `entities` become
// nodes, `components` become the nested-Prefab mounts, and `layerInfo` becomes
// the definition's own mergeable fields.
function asMergeTree(definition) {
    return {
        layerInfo: metaOf(definition),
        components: definition?.nestedPrefabs ?? [],
        entities: nodeContentMap(definition)
    };
}

function nodeLookup(...definitions) {
    const byContent = new Map();
    for (const definition of definitions) {
        for (const node of definition?.nodes || []) {
            if (node?.id) byContent.set(canonicalize(node), node);
        }
    }
    return byContent;
}

/**
 * Three-way merge two Prefab definitions against their common ancestor —
 * "update this variant from its base", in the general case.
 *
 * Node order is authored: the graph is parent-first, so the result keeps our
 * order for nodes we already had and appends theirs in their own order. The
 * caller validates the result through `normalizePrefabDefinition`, which is
 * what actually decides whether the merged graph is still a legal Prefab.
 */
export function mergePrefabDefinitions(base, ours, theirs, resolutions = {}) {
    const merge = threeWayMergeTrees(asMergeTree(base), asMergeTree(ours), asMergeTree(theirs));
    const resolved = resolveMerge(merge, resolutions);
    if (!resolved.resolved) {
        return { ok: false, conflicts: resolved.unresolved, names: prefabNodeNames(ours, theirs) };
    }

    const lookup = nodeLookup(base, ours, theirs);
    const nodes = [];
    const taken = new Set();
    for (const node of ours?.nodes || []) {
        const content = resolved.entities[node.id];
        if (!content) continue;
        nodes.push(lookup.get(content) || node);
        taken.add(node.id);
    }
    for (const node of theirs?.nodes || []) {
        if (taken.has(node.id)) continue;
        const content = resolved.entities[node.id];
        if (!content) continue;
        nodes.push(lookup.get(content) || node);
        taken.add(node.id);
    }

    const meta = resolved.layerInfo || {};
    const merged = {
        ...ours,
        nodes,
        nestedPrefabs: Array.isArray(resolved.components) ? resolved.components : [],
        ...Object.fromEntries(
            MERGEABLE_META_FIELDS
                .filter((field) => meta[field] !== undefined && meta[field] !== null)
                .map((field) => [field, meta[field]])
        )
    };
    return { ok: true, definition: merged, conflicts: [] };
}

function valueAtPath(root, path) {
    let cursor = root;
    for (const key of path || []) {
        if (!cursor || typeof cursor !== 'object') return undefined;
        cursor = cursor[key];
    }
    return cursor;
}

/**
 * Update a variant from its base.
 *
 * A variant does not hold its own nodes — its content is a list of overrides
 * against a base pinned at `baseRevision`. So the three sides are the base at
 * that revision, the base now, and the overrides, and the question per
 * override is whether it still means what it meant:
 *
 *   - Its node, or the nested Prefab it is in, is gone from the base →
 *     conflict; the override has no target, so it can only be dropped.
 *   - The base itself changed that exact path, or put another Prefab there →
 *     conflict; keeping the override silently discards the base's new value,
 *     which is the whole reason someone pressed "update from base".
 *   - Otherwise the override still applies and is kept.
 *
 * Resolving `theirs` drops the override and accepts the base's value;
 * resolving `ours` keeps the override.
 *
 * Both bases are what they really hold: a base can be a variant too. `mounted`
 * gives, per mount id, `{ definitionId, name, nodes }` with the base's own
 * overrides for that nested Prefab applied.
 */
export function mergeVariantOverrides(baseAtFork, baseNow, variant, resolutions = {}) {
    const byId = (nodes) => new Map((nodes || []).map((node) => [node.id, node]));
    const own = variant?.variant || {};
    const layers = [{ mountId: null, overrides: own.overrides, before: baseAtFork, after: baseNow }];
    for (const { mountId, overrides } of own.nestedOverrides || []) {
        layers.push({
            mountId, overrides, before: baseAtFork?.mounted?.[mountId], after: baseNow?.mounted?.[mountId]
        });
    }

    const conflicts = [];
    const names = {};
    for (const { mountId, overrides, before, after } of layers) {
        const [forkNodes, nowNodes] = [byId(before?.nodes), byId(after?.nodes)];
        const swapped = !!mountId && before?.definitionId !== after?.definitionId;
        for (const override of overrides || []) {
            const path = (override.path || []).join('.');
            const id = `${mountId ? `${mountId}/` : ''}${override.nodeId}:${path}`;
            const node = nodeName(nowNodes.get(override.nodeId) || forkNodes.get(override.nodeId));
            names[id] = `${mountId ? `${(after || before)?.name || mountId} · ` : ''}${node} · ${path}`;

            const was = valueAtPath(forkNodes.get(override.nodeId), override.path);
            const is = valueAtPath(nowNodes.get(override.nodeId), override.path);
            const kind = (mountId && !after && 'missing-mount')
                || (!swapped && !nowNodes.has(override.nodeId) && 'missing-node')
                || ((swapped || canonicalize(was ?? null) !== canonicalize(is ?? null)) && 'base-changed');
            if (kind) {
                conflicts.push({
                    id, kind, ...(mountId ? { mountId } : {}), override, ours: override, theirs: null,
                    canKeep: nowNodes.has(override.nodeId)
                });
            }
        }
    }

    const unresolved = conflicts.filter(({ id, canKeep }) => (
        resolutions[id] !== 'theirs' && !(canKeep && resolutions[id] === 'ours')
    ));
    if (unresolved.length) return { ok: false, conflicts: unresolved, names };

    const dropped = new Set(conflicts.filter(({ id }) => resolutions[id] === 'theirs')
        .map(({ override }) => override));
    // In their own order: where two overlap, the later one wins.
    const kept = (overrides) => (overrides || []).filter((override) => !dropped.has(override));
    return {
        ok: true,
        conflicts: [],
        dropped: dropped.size,
        definition: {
            ...variant,
            variant: {
                ...own,
                baseRevision: baseNow?.revision ?? own.baseRevision,
                overrides: kept(own.overrides),
                nestedOverrides: (own.nestedOverrides || [])
                    .map((layer) => ({ ...layer, overrides: kept(layer.overrides) }))
                    .filter(({ overrides }) => overrides.length)
            }
        }
    };
}

// What a variant itself changes, per place it changes. Where it changes one
// place more than once, the last counts.
function variantOverrides(definition) {
    const { overrides = [], nestedOverrides = [] } = definition?.variant || {};
    const found = new Map();
    for (const layer of [{ mountId: null, overrides }, ...nestedOverrides]) {
        for (const { nodeId, path, value } of layer.overrides || []) {
            found.set(JSON.stringify([layer.mountId, nodeId, path]), {
                mountId: layer.mountId, nodeId, path, value: value ?? null
            });
        }
    }
    return found;
}

function diffVariantOverrides(before, after) {
    const [old, now] = [variantOverrides(before), variantOverrides(after)];
    return [...new Set([...old.keys(), ...now.keys()])].flatMap((key) => {
        const [was, is] = [old.get(key), now.get(key)];
        if (was && is && canonicalize(was) === canonicalize(is)) return [];
        const { mountId, nodeId, path } = is || was;
        return [{
            mountId, nodeId, path,
            status: !was ? 'added' : !is ? 'removed' : 'changed',
            before: was?.value ?? null,
            after: is?.value ?? null
        }];
    });
}

export function prefabNodeNames(...definitions) {
    const names = {};
    for (const definition of definitions) {
        for (const node of definition?.nodes || []) {
            if (node?.id && !names[node.id]) names[node.id] = nodeName(node);
        }
    }
    return names;
}

/**
 * What changed between two definition snapshots, per node.
 *
 * The same reasoning as the layer diff: a reviewer needs "Lamp · moved,
 * intensity" rather than a JSON dump, and matching by node id is what makes a
 * reordered graph read as a reorder instead of as everything changing.
 *
 * `overrides` lists what a variant itself changed, nested Prefabs included.
 */
export function diffPrefabDefinitions(before, after) {
    const beforeNodes = new Map((before?.nodes || []).map((node) => [node.id, node]));
    const afterNodes = new Map((after?.nodes || []).map((node) => [node.id, node]));

    const nodes = [];
    for (const [id, node] of afterNodes) {
        if (!beforeNodes.has(id)) {
            nodes.push({ id, status: 'added', name: nodeName(node), changes: [] });
        }
    }
    for (const [id, node] of beforeNodes) {
        if (!afterNodes.has(id)) {
            nodes.push({ id, status: 'removed', name: nodeName(node), changes: [] });
        }
    }
    for (const [id, node] of beforeNodes) {
        const next = afterNodes.get(id);
        if (!next || canonicalize(node) === canonicalize(next)) continue;
        nodes.push({
            id,
            status: 'changed',
            name: nodeName(next),
            changes: diffPropertyTrees(node, next).map((change) => ({
                kind: 'property',
                path: change.path,
                label: change.path,
                before: change.before ?? null,
                after: change.after ?? null
            }))
        });
    }

    const meta = diffPropertyTrees(metaOf(before), metaOf(after)).map((change) => ({
        kind: 'definition',
        key: change.path,
        label: change.path,
        before: change.before ?? null,
        after: change.after ?? null
    }));

    const nestedChanged =
        canonicalize(before?.nestedPrefabs ?? []) !== canonicalize(after?.nestedPrefabs ?? []);

    nodes.sort((a, b) => (a.name || '').localeCompare(b.name || '') || a.id.localeCompare(b.id));
    return { nodes, meta, nestedChanged, overrides: diffVariantOverrides(before, after) };
}

// A normalized Prefab node keeps only id/type/parentNodeId/transform/data, so
// its readable name is the authored one inside `data`.
function nodeName(node) {
    return node?.data?.name || node?.type || node?.id || 'node';
}
