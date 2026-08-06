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

// A tree blob holds everything a layer needs to be rebuilt except the entity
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

export function commitObject({
    parents = [],
    tree,
    authorPublicKey = null,
    committedAt,
    message = '',
    worldRevision = 0,
    checkpoint = false,
    authors = {}
} = {}) {
    const commit = {
        version: LAYER_HISTORY_VERSION,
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
