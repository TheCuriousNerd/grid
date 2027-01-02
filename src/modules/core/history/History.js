// Canonical form for layer history objects.
//
// Layer history is a content-addressed commit DAG stored in the existing blob
// store, so two worlds that are authored identically must hash identically and
// a commit/checkout round trip must not silently alter authored data. Both
// properties come from this file: it decides exactly which bytes are hashed.
//
// The rules are deliberately narrow, because both looser and stricter versions
// are wrong:
//
//   - The complete persisted authored payload is canonicalized. The wire-level
//     replication allow-list (`_entityPropertyPatch`) is not the persistence
//     schema; filtering through it would drop authored fields from history and
//     resurrect them as "changes" on the next commit.
//   - Only VOLATILE_FIELDS are removed. That list is explicit and tested rather
//     than inferred, so a new authored field is preserved by default.
//   - Object keys are sorted; array order is preserved. Component, action, and
//     waypoint order can change behavior, so an array is authored data. The
//     entity map is an object keyed by entity id precisely so it can be sorted.

export const LAYER_HISTORY_VERSION = 1;

// What a reader must understand to read an object, by name. A build that adds
// a layout older builds would misread lists its name in that object's `needs`;
// one that adds an optional field lists nothing. Older builds then know the
// difference between "open it and keep the extra field" and "show that this
// version exists, but do not pretend to read it". Never remove a name.
export const GIT_ORIGINS_FEATURE = 'git-origins-v1';
export const GIT_REFS_FEATURE = 'git-refs-v1';
export const GIT_IMPORT_FEATURE = 'git-imports-v2';
export const GIT_OBJECTS_FEATURE = 'git-object-formats-v1';
export const SUPPORTED_HISTORY_FEATURES = Object.freeze([
    GIT_ORIGINS_FEATURE, GIT_REFS_FEATURE, GIT_IMPORT_FEATURE, GIT_OBJECTS_FEATURE
]);

// Version kinds. A kind this build does not know still lists in a timeline.
export const HISTORY_KIND_WORLD = 'world';
export const HISTORY_KIND_PREFAB = 'prefab';

const SIGNATURE_PURPOSE = 'grid-history-version';

// Up to this many objects a tree lists them itself. Above it, the list is cut
// into groups, so one edit rewrites one group instead of the whole list.
const INLINE_ENTITY_LIMIT = 32;

// Fields stripped anywhere they appear in an authored payload because they are
// machine-local and re-derivable, so keeping them would make an untouched world
// hash differently on every capture:
//
//   shareCapability — a signed, space-bound, expiring grant to fetch blob bytes
//     from this node. Prefab capture strips it for the same reason.
export const VOLATILE_FIELDS = Object.freeze(['shareCapability']);

const VOLATILE_FIELD_SET = new Set(VOLATILE_FIELDS);

// Space-level components belong to the layer rather than to any object, so
// attribution for them needs a key that cannot collide with an entity UUID.
export const SPACE_COMPONENTS_ATTRIBUTION_ID = 'space:components';

const HASH_PATTERN = /^[0-9a-f]{64}$/;

export function isHistoryHash(value) {
    return typeof value === 'string' && HASH_PATTERN.test(value);
}

function canonicalValue(value, seen) {
    if (value === null) return 'null';

    const type = typeof value;
    if (type === 'boolean') return value ? 'true' : 'false';
    if (type === 'string') return JSON.stringify(value);
    if (type === 'number') {
        // JSON has no NaN/Infinity; JSON.stringify writes null for both, and
        // history must agree with what a save/load round trip would produce.
        return Number.isFinite(value) ? JSON.stringify(value) : 'null';
    }
    if (type === 'bigint') throw new TypeError('Cannot canonicalize a BigInt value');
    if (type !== 'object') return undefined;

    if (seen.has(value)) throw new TypeError('Cannot canonicalize a cyclic structure');
    seen.add(value);
    try {
        if (typeof value.toJSON === 'function') {
            return canonicalValue(value.toJSON(), seen);
        }
        if (Array.isArray(value)) {
            // Authored order is content. Only the element encoding is
            // normalized; a hole or an unencodable entry becomes null exactly
            // as JSON.stringify would write it.
            const parts = value.map((entry) => canonicalValue(entry, seen) ?? 'null');
            return `[${parts.join(',')}]`;
        }

        const parts = [];
        for (const key of Object.keys(value).sort()) {
            if (VOLATILE_FIELD_SET.has(key)) continue;
            const encoded = canonicalValue(value[key], seen);
            if (encoded === undefined) continue;
            parts.push(`${JSON.stringify(key)}:${encoded}`);
        }
        return `{${parts.join(',')}}`;
    } finally {
        seen.delete(value);
    }
}

// Deterministic JSON text for any authored payload. Feeding the parsed result
// back through this function must produce the identical string.
export function canonicalize(value) {
    const encoded = canonicalValue(value, new Set());
    return encoded === undefined ? 'null' : encoded;
}

export function parseCanonical(text) {
    return JSON.parse(text);
}

export async function hashCanonicalText(text) {
    const subtle = globalThis.crypto?.subtle;
    if (!subtle?.digest) throw new Error('SHA-256 hashing is unavailable in this runtime');
    const digest = await subtle.digest('SHA-256', new TextEncoder().encode(text));
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

// One history object: the canonical bytes plus the hash they are stored under.
export async function encodeHistoryObject(value) {
    const text = canonicalize(value);
    return { text, hash: await hashCanonicalText(text) };
}

// An entity blob is the serialized layer entity exactly as it is persisted.
export function entityObject(serializedEntity) {
    return {
        id: serializedEntity?.id,
        type: serializedEntity?.type,
        data: serializedEntity?.data ?? {}
    };
}

// The names in an object's `needs` that this build does not know, or a layout
// marker when its version number is newer. Empty means it can be read.
export function missingHistoryFeatures(object) {
    if (!object || typeof object !== 'object') return ['unreadable'];
    const missing = [];
    if (object.version !== undefined && object.version !== LAYER_HISTORY_VERSION) {
        missing.push(`version ${object.version}`);
    }
    if (object.needs !== undefined) {
        const needs = Array.isArray(object.needs) ? object.needs : ['unreadable'];
        for (const name of needs) {
            if (!SUPPORTED_HISTORY_FEATURES.includes(name)) missing.push(String(name).slice(0, 64));
        }
    }
    return missing;
}

// A signature over a bare hash could be replayed as a signature over anything
// else that is signed as a bare hash, so this names what it is for.
export function versionSignaturePayload(hash) {
    return { purpose: SIGNATURE_PURPOSE, version: hash };
}

// FNV-1a. Decides where the object list is cut; not a security boundary.
export function historyIdHash(id) {
    let hash = 0x811c9dc5;
    for (let index = 0; index < id.length; index++) {
        hash = Math.imul(hash ^ id.charCodeAt(index), 0x01000193);
    }
    return hash >>> 0;
}

/**
 * The stored form of a tree: its root, plus the groups a long list is cut into.
 *
 * The cut depends only on the ids present, never on the edit that got there,
 * so equal worlds still hash equally. Cutting after ids whose hash ends in
 * zeros (rather than every Nth id) means adding or removing one object moves
 * only the group it falls in.
 */
export async function encodeTree(tree) {
    const { entities = {}, ...rest } = tree;
    const ids = Object.keys(entities).sort();
    if (ids.length <= INLINE_ENTITY_LIMIT) {
        return { root: { ...(await encodeHistoryObject(tree)), value: tree }, groups: [] };
    }
    const mask = (1 << Math.floor(Math.log2(ids.length) / 2)) - 1;
    const groups = [];
    let current = {};
    const close = async () => {
        if (!Object.keys(current).length) return;
        const value = { version: LAYER_HISTORY_VERSION, entities: current };
        groups.push({ ...(await encodeHistoryObject(value)), value });
        current = {};
    };
    for (const id of ids) {
        current[id] = entities[id];
        if ((historyIdHash(id) & mask) === 0) await close();
    }
    await close();
    const value = { ...rest, groups: groups.map(({ hash }) => hash) };
    return { root: { ...(await encodeHistoryObject(value)), value }, groups };
}

/**
 * The full tree behind a stored root: `{ tree, groups, missing }`.
 *
 * `tree` is null when any part is absent, malformed, or needs a feature this
 * build lacks (then `missing` names it). It is never an empty world standing
 * in for one that could not be read.
 */
export async function expandTree(root, read) {
    const missing = missingHistoryFeatures(root);
    if (missing.length) return { tree: null, groups: [], missing };
    if (isEntityMap(root.entities)) return { tree: root, groups: [], missing: [] };
    if (!Array.isArray(root.groups) || !root.groups.every((hash) => isHistoryHash(hash))) {
        return { tree: null, groups: [], missing: ['unreadable'] };
    }
    const parts = await Promise.all(root.groups.map((hash) => read(hash)));
    const entities = {};
    for (const part of parts) {
        if (!part) return { tree: null, groups: root.groups, missing: [] };
        const absent = missingHistoryFeatures(part);
        if (absent.length || !isEntityMap(part.entities)) {
            return { tree: null, groups: root.groups, missing: absent.length ? absent : ['unreadable'] };
        }
        Object.assign(entities, part.entities);
    }
    const { groups, ...rest } = root;
    return { tree: { ...rest, entities }, groups, missing: [] };
}

function isEntityMap(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value)
        && Object.values(value).every((hash) => isHistoryHash(hash));
}

// A tree holds everything a layer needs to be rebuilt except the entity
// payloads themselves: the authored layer metadata, the space-level components,
// and the entity-id-to-blob-hash map that makes unchanged objects deduplicate
// across every commit, branch, and layer.
export function treeObject({ layerInfo = null, components = [], entities = {} } = {}) {
    return {
        version: LAYER_HISTORY_VERSION,
        layerInfo: layerInfo
            ? { name: layerInfo.name ?? null, spaceId: layerInfo.spaceId ?? null }
            : null,
        components: Array.isArray(components) ? components : [],
        entities
    };
}

// The fields a timeline shows (parents, author, time, message, kind) are fixed:
// a later format may add to a commit, but may not move or retype these, so any
// build can list versions it cannot otherwise open.
export function commitObject({
    kind = HISTORY_KIND_WORLD,
    history = null,
    parents = [],
    tree,
    authorPublicKey = null,
    committedAt,
    message = '',
    worldRevision = 0,
    checkpoint = false,
    authors = {},
    forkedFrom = null
} = {}) {
    const commit = {
        version: LAYER_HISTORY_VERSION,
        kind,
        // The history it was recorded in: an id of its own, because layer
        // numbers are reused.
        history,
        parents: [...parents],
        tree,
        authorPublicKey,
        committedAt,
        message,
        worldRevision,
        authors
    };
    // Absent rather than false, so an ordinary commit's bytes never depend on
    // whether the checkpoint flag existed when it was written.
    if (checkpoint) commit.checkpoint = true;
    if (forkedFrom) commit.forkedFrom = forkedFrom;
    return commit;
}

// Every sha256-looking `hash` field in an authored payload. Blob GC keeps what
// history references, so this must see the same fields the file layer does.
export function collectAssetHashes(value, into = new Set(), seen = new WeakSet()) {
    if (!value || typeof value !== 'object' || seen.has(value)) return into;
    seen.add(value);
    if (!Array.isArray(value) && isHistoryHash(String(value.hash || '').toLowerCase())) {
        into.add(String(value.hash).toLowerCase());
    }
    for (const child of Array.isArray(value) ? value : Object.values(value)) {
        if (child && typeof child === 'object') collectAssetHashes(child, into, seen);
    }
    return into;
}

// Added/removed/changed entities between two trees, found by comparing hashes
// rather than by diffing JSON. Space-level components and layer metadata are
// mutable tree state too, so a change in either is reported alongside.
export function compareTrees(baseTree, nextTree) {
    const base = baseTree?.entities && typeof baseTree.entities === 'object' ? baseTree.entities : {};
    const next = nextTree?.entities && typeof nextTree.entities === 'object' ? nextTree.entities : {};

    const added = [];
    const removed = [];
    const changed = [];
    for (const [id, hash] of Object.entries(next)) {
        if (!(id in base)) added.push(id);
        else if (base[id] !== hash) changed.push(id);
    }
    for (const id of Object.keys(base)) {
        if (!(id in next)) removed.push(id);
    }

    return {
        added: added.sort(),
        removed: removed.sort(),
        changed: changed.sort(),
        componentsChanged:
            canonicalize(baseTree?.components ?? []) !== canonicalize(nextTree?.components ?? []),
        layerInfoChanged:
            canonicalize(baseTree?.layerInfo ?? null) !== canonicalize(nextTree?.layerInfo ?? null)
    };
}
