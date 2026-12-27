import { canonicalize } from './LayerHistory.js';

/**
 * Three-way merge over layer trees.
 *
 * A tree already reduces a world to `{ layerInfo, components, entities: { id:
 * hash } }`, so merging two of them against a common ancestor is hash
 * comparison per entity rather than JSON reconciliation. The rules are the
 * ordinary three-way ones, and the reason they are worth stating is that the
 * interesting cases are the ones people get wrong:
 *
 *   - Same on both sides → take it. This covers both sides deleting an object,
 *     which is agreement, not a conflict.
 *   - Changed on one side only → take that side. "Unchanged" means identical
 *     to the base, so a side that deleted while the other did nothing wins,
 *     and the object goes.
 *   - Changed differently on both sides → conflict. Delete-versus-modify is
 *     one of these, not a silent deletion: one side's work would vanish.
 *
 * Space-level components and layer metadata are mutable tree state too, and
 * merging only entity hashes would quietly drop a lighting change or a rename.
 * They get the same three-way treatment, as their own conflicts.
 *
 * Everything here is pure. Reading blobs, translating ID spaces, and writing
 * the merge commit belong to LayerHistoryStore.
 */

export const OURS = 'ours';
export const THEIRS = 'theirs';

// Reserved conflict ids for the parts of a tree that are not objects. Entity
// ids never start with `space:`, so these cannot collide with one.
export const COMPONENTS_CONFLICT_ID = 'space:components';
export const LAYER_INFO_CONFLICT_ID = 'space:layer-info';

// Ids are global, so a copy of an object that is still loaded somewhere needs
// one of its own. It carries the original as `<original>~<copy>`, which is what
// lets a merge match the two in any backup, on any computer.
const COPY_SUFFIX = /~[0-9a-f]{8}$/;

export const originalEntityId = (id) => String(id).replace(COPY_SUFFIX, '');

export function copiedEntityId(id, isTaken = () => false) {
    for (;;) {
        const copy = `${originalEntityId(id)}~${crypto.randomUUID().slice(0, 8)}`;
        if (!isTaken(copy)) return copy;
    }
}

/**
 * Which ids to rename so copies of the same object line up: ours keep their
 * names, then the base's. An object that one side holds twice is left alone,
 * because nothing says which of the two is meant.
 */
export function matchCopiedEntities(ourTree, baseTree, theirTree) {
    const sides = [ourTree, baseTree, theirTree].map((tree) => {
        const byOriginal = new Map();
        for (const id of Object.keys(entityMap(tree))) {
            const original = originalEntityId(id);
            byOriginal.set(original, byOriginal.has(original) ? null : id);
        }
        return byOriginal;
    });
    const renames = new Map();
    for (const original of new Set(sides.flatMap((side) => [...side.keys()]))) {
        const ids = sides.map((side) => side.get(original));
        if (ids.includes(null)) continue;
        const kept = ids.find(Boolean);
        for (const id of ids) if (id && id !== kept) renames.set(id, kept);
    }
    return renames;
}

export function sharesEntities(a, b) {
    const ids = new Set(Object.keys(entityMap(a)).map(originalEntityId));
    return Object.keys(entityMap(b)).some((id) => ids.has(originalEntityId(id)));
}

function entityMap(tree) {
    return tree?.entities && typeof tree.entities === 'object' ? tree.entities : {};
}

function sameValue(a, b) {
    return canonicalize(a ?? null) === canonicalize(b ?? null);
}

function mergeValue(base, ours, theirs) {
    if (sameValue(ours, theirs)) return { value: ours, conflict: false };
    if (sameValue(ours, base)) return { value: theirs, conflict: false };
    if (sameValue(theirs, base)) return { value: ours, conflict: false };
    return { value: ours, conflict: true };
}

/**
 * Merge `theirs` into `ours` against their common ancestor.
 *
 * Returns the merged tree content plus every conflict. A conflicted merge
 * still returns a tree — the `ours` side stands in at each conflict — so a
 * caller can show a full preview before anyone chooses.
 */
export function threeWayMergeTrees(baseTree, ourTree, theirTree) {
    const base = entityMap(baseTree);
    const ours = entityMap(ourTree);
    const theirs = entityMap(theirTree);

    const entities = {};
    const conflicts = [];
    const ids = [...new Set([
        ...Object.keys(base), ...Object.keys(ours), ...Object.keys(theirs)
    ])].sort();

    for (const id of ids) {
        const baseHash = base[id];
        const ourHash = ours[id];
        const theirHash = theirs[id];

        if (ourHash === theirHash) {
            if (ourHash) entities[id] = ourHash;
            continue;
        }
        if (ourHash === baseHash) {
            // Only they touched it — including deleting it.
            if (theirHash) entities[id] = theirHash;
            continue;
        }
        if (theirHash === baseHash) {
            if (ourHash) entities[id] = ourHash;
            continue;
        }

        conflicts.push({
            id,
            kind: conflictKind(baseHash, ourHash, theirHash),
            base: baseHash || null,
            ours: ourHash || null,
            theirs: theirHash || null
        });
        // Until it is resolved, our side stands.
        if (ourHash) entities[id] = ourHash;
    }

    const components = mergeValue(
        baseTree?.components ?? [], ourTree?.components ?? [], theirTree?.components ?? []
    );
    if (components.conflict) {
        conflicts.push({
            id: COMPONENTS_CONFLICT_ID,
            kind: 'components',
            base: baseTree?.components ?? [],
            ours: ourTree?.components ?? [],
            theirs: theirTree?.components ?? []
        });
    }

    const layerInfo = mergeValue(
        baseTree?.layerInfo ?? null, ourTree?.layerInfo ?? null, theirTree?.layerInfo ?? null
    );
    if (layerInfo.conflict) {
        conflicts.push({
            id: LAYER_INFO_CONFLICT_ID,
            kind: 'layer-info',
            base: baseTree?.layerInfo ?? null,
            ours: ourTree?.layerInfo ?? null,
            theirs: theirTree?.layerInfo ?? null
        });
    }

    return {
        entities,
        components: components.value,
        layerInfo: layerInfo.value,
        conflicts,
        clean: conflicts.length === 0
    };
}

function conflictKind(baseHash, ourHash, theirHash) {
    if (!ourHash) return 'deleted-by-us';
    if (!theirHash) return 'deleted-by-them';
    return baseHash ? 'modified-both' : 'added-both';
}

/**
 * Apply per-conflict choices to a merge result.
 *
 * Unresolved conflicts are reported back rather than defaulted: a merge that
 * silently picked a side would be the one kind of mistake nobody can see in
 * the result.
 */
export function resolveMerge(merge, resolutions = {}) {
    const entities = { ...merge.entities };
    let components = merge.components;
    let layerInfo = merge.layerInfo;
    const unresolved = [];

    for (const conflict of merge.conflicts) {
        const choice = resolutions[conflict.id];
        if (choice !== OURS && choice !== THEIRS) {
            unresolved.push(conflict);
            continue;
        }
        const picked = choice === OURS ? conflict.ours : conflict.theirs;
        if (conflict.id === COMPONENTS_CONFLICT_ID) components = picked;
        else if (conflict.id === LAYER_INFO_CONFLICT_ID) layerInfo = picked;
        else if (picked) entities[conflict.id] = picked;
        else delete entities[conflict.id];
    }

    return { entities, components, layerInfo, unresolved, resolved: unresolved.length === 0 };
}

/** A human-readable line for one conflict. */
export function describeConflict(conflict, names = {}) {
    const name = names[conflict.id] || conflict.id;
    switch (conflict.kind) {
        case 'deleted-by-us':
            return `${name}: you deleted it, they changed it`;
        case 'deleted-by-them':
            return `${name}: they deleted it, you changed it`;
        case 'added-both':
            return `${name}: added on both sides, differently`;
        case 'components':
            return 'Space components changed on both sides';
        case 'layer-info':
            return 'Layer details changed on both sides';
        default:
            return `${name}: changed on both sides`;
    }
}
