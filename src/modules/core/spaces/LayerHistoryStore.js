import {
    HISTORY_KIND_PREFAB,
    HISTORY_KIND_WORLD,
    canonicalize,
    collectAssetHashes,
    commitObject,
    compareTrees,
    encodeHistoryObject,
    encodeTree,
    entityObject,
    expandTree,
    hashCanonicalText,
    isHistoryHash,
    missingHistoryFeatures,
    packageSignaturePayload,
    treeObject,
    versionSignaturePayload
} from './LayerHistory.js';
import { exportHistoryToGit, importHistoryFromGit } from './HistoryGit.js';
import {
    HISTORY_INDEX_FORMAT,
    HISTORY_INDEX_VERSION,
    LayerHistoryIndex,
    unknownFields
} from './LayerHistoryIndex.js';
import {
    PACKAGE_MAX_ASSET_BYTES,
    normalizePackage,
    packageManifest
} from './LayerHistoryPackage.js';
import {
    describeSerializedEntity,
    diffEntityObjects,
    diffLayerInfo,
    diffSpaceComponents
} from './LayerHistoryDiff.js';

// Per-identity refs document. Blob bytes are shared by every profile on this
// origin; refs are not.
const REFS_FILE_PREFIX = 'layer_versions_';
const DEFAULT_BRANCH = 'main';
const BRANCH_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$/;
const MESSAGE_MAX_LENGTH = 512;
const OBJECT_CACHE_LIMIT = 512;
const INCOMING_LIMIT = 32;
// Automatic checkpoints are thinned back to the first number once they pass
// the second. Thinning walks all of history, so it is done in batches.
const AUTOMATIC_CHECKPOINTS_KEPT = 20;
const AUTOMATIC_CHECKPOINTS_LIMIT = 30;
const NEWER_FORMAT_MESSAGE =
    'This history was written by a newer version of Grid, so it can be viewed but not changed here';

const INDEX_FIELDS = ['format', 'version', 'needs', 'layers', 'incoming', 'shallow', 'segments'];
const INCOMING_FIELDS = [
    'head', 'label', 'importedAt', 'sourceOwnerPublicKey', 'sourceLayerId'
];
const ENTRY_FIELDS = [
    'id', 'head', 'branch', 'detached', 'branches', 'checkpoints', 'upstream', 'remap'
];

function newHistoryId() {
    return globalThis.crypto.randomUUID();
}

// Objects that were hashed but not written: a live world's changed entities,
// and the entities an ID-space translation rewrote. Nothing can read them back
// out of the blob store, so whoever built them has to carry them.
function unstoredObjects(pendingWrites) {
    return new Map((pendingWrites || []).map((entry) => [entry.hash, entry.value]));
}

// Deep exact-id substitution, the same rule the world-snapshot remap uses:
// entity ids appear as values, and as keys in id-keyed maps.
function isStoredEntity(object, id) {
    return object?.id === id && typeof object.type === 'string';
}

function remapObjectIds(value, idMap) {
    if (typeof value === 'string') return idMap.get(value) || value;
    if (Array.isArray(value)) return value.map((entry) => remapObjectIds(entry, idMap));
    if (!value || typeof value !== 'object') return value;
    const result = {};
    for (const [key, child] of Object.entries(value)) {
        result[idMap.get(key) || key] = remapObjectIds(child, idMap);
    }
    return result;
}

// Base64 without pulling in a dependency, and without blowing the argument
// limit on a large asset the way String.fromCharCode(...bytes) would.
function base64FromBytes(bytes) {
    if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64');
    let binary = '';
    const CHUNK = 0x8000;
    for (let index = 0; index < bytes.length; index += CHUNK) {
        binary += String.fromCharCode(...bytes.subarray(index, index + CHUNK));
    }
    return btoa(binary);
}

function bytesFromBase64(text) {
    try {
        if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(text, 'base64'));
        const binary = atob(text);
        const bytes = new Uint8Array(binary.length);
        for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
        return bytes;
    } catch {
        return null;
    }
}

/**
 * Content-addressed commit DAG for personal layers, stored in the existing blob
 * store.
 *
 *   entity blob = canonical({ id, type, data })
 *   tree blob   = canonical({ layerInfo, components, entities: { id: hash } }),
 *                 or `groups` in place of `entities` for a long list
 *   commit blob = canonical({ kind, history, parents, tree, author,
 *                             committedAt, message, worldRevision, authors })
 *
 * Per-entity blobs are what make this cheap: an unchanged object keeps its hash
 * across every commit and branch, so a commit writes only what actually
 * changed, and finding what changed is a tree comparison rather than a JSON
 * diff.
 *
 * Two invariants shape the write path:
 *
 *   1. Objects are written before any ref moves, so a ref can never name bytes
 *      that are not stored yet.
 *   2. The index is the retention root. Blob GC harvests `hash` fields from
 *      persisted documents, and nothing else on this machine references a
 *      history object, so the index segments carry the full reachable closure
 *      (commits, trees, entity blobs, and the assets those entities reference).
 *      Dropping a layer's history recomputes that closure, which is what lets
 *      unreachable objects become collectible again.
 */
export class LayerHistoryStore {
    /**
     * `keyKind` decides what a history is kept *per*. Layers are numbered, so
     * their keys are non-negative integers; Prefab definitions are UUIDs, so
     * theirs are strings. Everything else — commits, branches, retention,
     * signatures, packaging, merge — is identical, which is the whole reason
     * Prefab history reuses this class instead of growing a parallel one.
     */
    constructor(grid, { filePrefix = REFS_FILE_PREFIX, keyKind = 'layer' } = {}) {
        this.grid = grid;
        this.filePrefix = filePrefix;
        this.keyKind = keyKind === 'id' ? 'id' : 'layer';
        this.refs = this._emptyRefs();
        this.loaded = false;
        // A read that failed is not the same as "no history": GC must veto
        // rather than treat every history object as an orphan.
        this.unreadable = false;
        // Unknown features the stored index needs. It was written by a newer
        // build: read what can be read, and never write over it.
        this.newerFormat = [];
        this.index = new LayerHistoryIndex(() => this._storage(), () => this.filename());
        this._retain = new Set();
        // commitHash -> the author's signature over that hash. Authorship has
        // to be provable offline, and a commit cannot contain its own
        // signature without changing the hash the signature covers.
        this._signatures = new Map();
        this._writeQueue = Promise.resolve();
        // A layer's first commit does not create its refs entry until every
        // object is stored, so "no entry" only means "no history" while the
        // queue is idle.
        this._writesInFlight = 0;
        this._objectCache = new Map();
        this._storedObjects = new Set();
    }

    _emptyRefs() {
        return { layers: {}, incoming: [], shallow: [], extra: {} };
    }

    _crypto() {
        return this.grid.modules.get('core.crypto')?.api || null;
    }

    _storage() {
        return this.grid.modules.get('core.storage')?.api || null;
    }

    filename() {
        const key = this.grid.modules.get('core.users')
            ?.api?.getCurrentUser?.()?.publicKey || '';
        const safe = key.replace(/[^a-zA-Z0-9]/g, '').slice(0, 16) || 'default';
        return `${this.filePrefix}${safe}.json`;
    }

    // The only thing that differs between a layer history and a Prefab one.
    normalizeKey(value) {
        if (this.keyKind === 'id') {
            return typeof value === 'string' && value ? value : null;
        }
        const layerId = Number(value);
        return Number.isSafeInteger(layerId) && layerId >= 0 ? layerId : null;
    }

    // Live state carried across a core.spaces hot reload: re-reading the
    // document would be correct but would also race a commit in flight.
    captureState() {
        return {
            refs: this.refs,
            loaded: this.loaded,
            unreadable: this.unreadable,
            newerFormat: this.newerFormat,
            index: this.index.captureState(),
            retain: this._retain,
            signatures: this._signatures,
            storedObjects: this._storedObjects
        };
    }

    adoptState(state) {
        if (!state || typeof state !== 'object') return false;
        this.refs = { ...this._normalizeRefs(state.refs), extra: state.refs?.extra || {} };
        this.newerFormat = Array.isArray(state.newerFormat) ? state.newerFormat : [];
        this.index.adoptState(state.index);
        this.loaded = state.loaded === true;
        this.unreadable = state.unreadable === true;
        this._retain = state.retain instanceof Set ? new Set(state.retain) : new Set();
        this._signatures = state.signatures instanceof Map
            ? new Map(state.signatures)
            : new Map();
        this._storedObjects = state.storedObjects instanceof Set
            ? new Set(state.storedObjects)
            : new Set();
        return true;
    }

    async load() {
        const storage = this._storage();
        if (!storage?.readFileResult) {
            this.loaded = false;
            this.unreadable = true;
            return false;
        }
        try {
            // Storage answers a failed read with ok:false rather than throwing,
            // and both that and an absent document arrive as null content. The
            // next commit rewrites this document whole, so reading a failure as
            // "no history yet" would put a new root over every other layer's
            // refs and orphan everything they name.
            const { ok, content: stored } = await storage.readFileResult(this.filename());
            if (!ok) throw new Error('Storage did not answer');
            if (stored && stored.format !== HISTORY_INDEX_FORMAT) {
                throw new Error('The history index is not in a format this build knows');
            }
            const { retain, signatures } = await this.index.load(stored);
            this.refs = this._normalizeRefs(stored);
            this.refs.extra = unknownFields(stored, INDEX_FIELDS);
            this.newerFormat = stored
                ? [
                    ...(stored.version === HISTORY_INDEX_VERSION ? [] : [`index ${stored.version}`]),
                    ...missingHistoryFeatures({ needs: stored.needs })
                ]
                : [];
            this._retain = retain;
            this._signatures = signatures;
            this.loaded = true;
            this.unreadable = false;
            return true;
        } catch (error) {
            console.warn('[Spaces] Could not read layer history refs:', error);
            this.loaded = false;
            this.unreadable = true;
            return false;
        }
    }

    _normalizeRefs(stored) {
        const refs = this._emptyRefs();
        if (!stored || typeof stored !== 'object') return refs;
        for (const [rawId, entry] of Object.entries(stored.layers || {})) {
            const key = this.normalizeKey(rawId);
            if (key === null) continue;
            if (!entry || typeof entry !== 'object') continue;
            const normalized = this._normalizeLayerEntry(entry);
            if (normalized) refs.layers[key] = normalized;
        }
        for (const entry of Array.isArray(stored.incoming) ? stored.incoming : []) {
            if (!isHistoryHash(entry?.head)) continue;
            refs.incoming.push({
                head: entry.head,
                label: String(entry.label || '').slice(0, 80),
                importedAt: Number.isSafeInteger(entry.importedAt) ? entry.importedAt : 0,
                sourceOwnerPublicKey: typeof entry.sourceOwnerPublicKey === 'string'
                    ? entry.sourceOwnerPublicKey
                    : null,
                sourceLayerId: Number.isSafeInteger(entry.sourceLayerId)
                    ? entry.sourceLayerId
                    : null,
                ...unknownFields(entry, INCOMING_FIELDS)
            });
        }
        refs.incoming = refs.incoming.slice(0, INCOMING_LIMIT);
        refs.shallow = (Array.isArray(stored.shallow) ? stored.shallow : [])
            .filter((hash) => isHistoryHash(hash));
        return refs;
    }

    _normalizeLayerEntry(entry) {
        const head = isHistoryHash(entry.head) ? entry.head : null;
        const checkpoints = (Array.isArray(entry.checkpoints) ? entry.checkpoints : [])
            .filter((checkpoint) => isHistoryHash(checkpoint?.commit))
            .map((checkpoint) => ({
                ...checkpoint,
                createdAt: Number.isSafeInteger(checkpoint.createdAt) ? checkpoint.createdAt : 0,
                automatic: checkpoint.automatic !== false
            }));
        // A layer can have checkpoints before anyone records a version of it.
        if (!head && !checkpoints.length) return null;
        const id = typeof entry.id === 'string' && entry.id ? entry.id : newHistoryId();
        const extra = unknownFields(entry, ENTRY_FIELDS);
        if (!head) {
            return {
                ...extra, id, head: null, branch: DEFAULT_BRANCH, detached: false,
                branches: {}, checkpoints, upstream: null, remap: null
            };
        }

        const branches = {};
        for (const [name, hash] of Object.entries(entry.branches || {})) {
            if (BRANCH_NAME_RE.test(name) && isHistoryHash(hash)) branches[name] = hash;
        }
        // A detached head is represented explicitly rather than inferred, so a
        // reader never has to guess whether `branch` is stale or absent.
        const detached = entry.detached === true || typeof entry.branch !== 'string';
        const branch = detached ? null : entry.branch;
        const lineage = {
            ...extra,
            id,
            checkpoints,
            upstream: this._normalizeUpstream(entry.upstream),
            remap: this._normalizeRemap(entry.remap)
        };
        if (!detached && !BRANCH_NAME_RE.test(branch)) {
            return { head, branch: null, detached: true, branches, ...lineage };
        }
        if (!detached && !branches[branch]) branches[branch] = head;
        return { head, branch, detached, branches, ...lineage };
    }

    // Where a forked layer came from. Kept so a later merge can find the
    // common ancestor rather than guessing from names.
    _normalizeUpstream(value) {
        if (!value || typeof value !== 'object') return null;
        const ownerPublicKey = typeof value.ownerPublicKey === 'string' && value.ownerPublicKey
            ? value.ownerPublicKey
            : null;
        if (!ownerPublicKey) return null;
        return {
            ownerPublicKey,
            layerId: Number.isSafeInteger(value.layerId) ? value.layerId : null,
            commit: isHistoryHash(value.commit) ? value.commit : null
        };
    }

    // Original entity id -> the id this layer had to give it. Only actual live
    // collisions are ever remapped, and the table is what lets a merge
    // translate back into the ID space both sides share.
    _normalizeRemap(value) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
        const remap = {};
        for (const [from, to] of Object.entries(value)) {
            if (typeof from === 'string' && from && typeof to === 'string' && to) remap[from] = to;
        }
        return Object.keys(remap).length ? remap : null;
    }

    getLayerRefs(layerId) {
        const entry = this.refs.layers?.[layerId];
        if (!entry) return null;
        return {
            id: entry.id,
            head: entry.head,
            branch: entry.branch,
            detached: entry.detached === true,
            branches: { ...entry.branches },
            checkpoints: (entry.checkpoints || []).map((checkpoint) => ({ ...checkpoint })),
            upstream: entry.upstream ? { ...entry.upstream } : null,
            remap: entry.remap ? { ...entry.remap } : null
        };
    }

    hasHistory(layerId) {
        return !!this.refs.layers?.[layerId]?.head;
    }

    retainedHashes() {
        return new Set(this._retain);
    }

    // --- object store -----------------------------------------------------

    _cacheObject(hash, value) {
        if (this._objectCache.size >= OBJECT_CACHE_LIMIT) {
            const oldest = this._objectCache.keys().next().value;
            this._objectCache.delete(oldest);
        }
        this._objectCache.set(hash, value);
    }

    // The parsed text, not the value it came from: what is read back later must
    // be what was stored, without the fields canonical form drops.
    _cacheText(hash, text) {
        if (!this._objectCache.has(hash)) this._cacheObject(hash, JSON.parse(text));
    }

    async readObject(hash) {
        if (!isHistoryHash(hash)) return null;
        if (this._objectCache.has(hash)) return this._objectCache.get(hash);

        const storage = this._storage();
        if (!storage?.loadBlob) return null;
        const blob = await storage.loadBlob(hash);
        if (!blob) return null;
        const text = typeof blob === 'string' ? blob : await blob.text();
        let parsed;
        try {
            parsed = JSON.parse(text);
        } catch {
            return null;
        }
        this._cacheObject(hash, parsed);
        return parsed;
    }

    // A stored tree with its object list put back together, or null when any
    // of it is missing or needs a newer Grid. Everything that compares, merges,
    // or restores works on this form and never sees the groups.
    async readTree(hash) {
        const { tree } = await this._readTreeParts(hash);
        return tree;
    }

    async _readTreeParts(hash) {
        const root = await this.readObject(hash);
        if (!root) return { tree: null, groups: [], missing: [] };
        return await expandTree(root, (group) => this.readObject(group));
    }

    /**
     * How much of a version this build can use.
     *
     *   full      everything
     *   view      readable, but some components are newer than this build's.
     *             It may be compared and copied to a new layer, where they are
     *             kept untouched; it may not replace a world in place.
     *   timeline  the layout itself is newer: only the commit's own fields
     *   missing   bytes are absent or damaged
     */
    async inspectAccess(commitHash) {
        const commit = await this.readCommit(commitHash);
        if (!commit) return { level: 'missing', missing: [], objects: [] };
        const needs = missingHistoryFeatures(commit);
        const { tree, missing } = needs.length
            ? { tree: null, missing: needs }
            : await this._readTreeParts(commit.tree);
        if (!tree) return { level: missing.length ? 'timeline' : 'missing', missing, objects: [] };

        const installed = new Map(
            (this.grid.modules.get('core.components')?.api?.listDefinitions?.() || [])
                .map((definition) => [definition.type, definition.version])
        );
        const newer = (records) => (Array.isArray(records) ? records : []).filter((record) => {
            const version = installed.get(record?.type);
            return Number.isSafeInteger(version) && Number.isSafeInteger(record?.version)
                && record.version > version;
        });
        const names = new Set(newer(tree.components).map((record) => record.type));
        const objects = [];
        const stored = await Promise.all(
            Object.entries(tree.entities).map(async ([id, hash]) => [id, await this.readObject(hash)])
        );
        const unreadable = [];
        for (const [id, object] of stored) {
            if (!isStoredEntity(object, id)) {
                unreadable.push(id);
                continue;
            }
            // Prefab records nest their nodes; world objects carry components
            // directly.
            const found = [object.data, ...(object.data?.nodes || [])]
                .flatMap((node) => newer(node?.data?.components ?? node?.components));
            if (found.length) objects.push(id);
            for (const record of found) names.add(record.type);
        }
        // `objects` are the ones that must not go into a live world as they are;
        // `unreadable` are those of them whose stored bytes are lost or damaged.
        return names.size || unreadable.length
            ? {
                level: 'view',
                missing: [...names].sort(),
                objects: [...objects, ...unreadable],
                ...(unreadable.length ? { unreadable } : {})
            }
            : { level: 'full', missing: [], objects: [] };
    }

    // Writes canonical bytes under their own hash. A hash already stored is
    // not re-uploaded, which is what makes an ordinary commit cost one entity
    // blob rather than the whole world. The in-session set only knows what
    // this session wrote, so a hash the refs document already retains is
    // checked against the store instead: without that, the first commit after
    // every restart re-uploads the entire layer. Retention alone is not proof
    // the bytes survived, so the store — not the list — answers.
    async _storeEncoded({ hash, text, value }) {
        if (value !== undefined) this._cacheText(hash, text);
        if (this._storedObjects.has(hash)) return { hash, written: false };

        const storage = this._storage();
        if (!storage?.saveBlob) throw new Error('Blob storage is unavailable');
        if (this._retain.has(hash) && await storage.hasBlob?.(hash)) {
            this._storedObjects.add(hash);
            return { hash, written: false };
        }
        const saved = await storage.saveBlob(
            hash,
            new Blob([text], { type: 'application/json' }),
            { name: `${hash}.json`, mimeType: 'application/json' }
        );
        if (saved === false) throw new Error(`Could not store history object ${hash}`);
        this._storedObjects.add(hash);
        return { hash, written: true };
    }

    // --- commits ----------------------------------------------------------

    /**
     * Hash a world snapshot into a tree without writing anything.
     *
     * A commit needs this to know what to store; a diff of the live world
     * against a commit needs the same tree and must not have the side effect
     * of recording one.
     */
    async buildTree(snapshot, layerInfo = null) {
        const entities = {};
        const assetHashes = new Set();
        const pendingWrites = [];
        for (const serialized of snapshot?.entities || []) {
            if (!serialized?.id) continue;
            const object = entityObject(serialized);
            const { text, hash } = await encodeHistoryObject(object);
            entities[serialized.id] = hash;
            collectAssetHashes(object, assetHashes);
            // Cached, not stored. A diff of the live world against a commit
            // reads objects out of the tree it just built, and those bytes are
            // only in the blob store if some commit already contained them.
            this._cacheText(hash, text);
            if (!this._storedObjects.has(hash)) pendingWrites.push({ text, hash, value: object });
        }
        collectAssetHashes(snapshot?.components ?? [], assetHashes);

        const tree = treeObject({
            layerInfo,
            components: snapshot?.components ?? [],
            entities
        });
        const { root, groups } = await encodeTree(tree);
        return {
            tree,
            treeEncoded: root,
            groups,
            entities,
            assetHashes,
            pendingWrites
        };
    }

    /**
     * Record one commit for a layer.
     *
     * `snapshot`, `worldRevision`, and `authors` must already be a single
     * consistent capture taken synchronously by the caller — everything here
     * is asynchronous, and a world that keeps being edited during the write
     * must not contribute half of one state and half of another.
     */
    commit(options) {
        return this._enqueueWrite(() => this._commitNow(options));
    }

    // Depth, not a flag: `dropLayer` has to see that some write is still on
    // its way to creating a refs entry, whichever writer queued it.
    _enqueueWrite(run) {
        this._writesInFlight++;
        const pending = this._writeQueue.then(run, run);
        this._writeQueue = pending.then(() => {}, () => {});
        return pending.then(
            (value) => {
                this._writesInFlight--;
                return value;
            },
            (error) => {
                this._writesInFlight--;
                throw error;
            }
        );
    }

    async _commitNow({
        layerId,
        snapshot,
        layerInfo = null,
        authorPublicKey = null,
        message = '',
        worldRevision = 0,
        authors = {},
        forkedFrom = null,
        checkpoint = false,
        committedAt = Date.now(),
        allowEmpty = false
    } = {}) {
        if (this.normalizeKey(layerId) === null) {
            throw new Error('History is only kept for personal layers and Prefabs');
        }
        if (!this.loaded && !this.unreadable) await this.load();
        this._assertWritable();

        const { tree, treeEncoded, groups, entities, assetHashes, pendingWrites } =
            await this.buildTree(snapshot, layerInfo);

        const previous = this.getLayerRefs(layerId);
        const parentCommit = previous?.head ? await this.readObject(previous.head) : null;
        const lastCheckpoint = checkpoint && previous?.checkpoints[0]
            ? await this.readObject(previous.checkpoints[0].commit)
            : null;
        if (!allowEmpty && (parentCommit?.tree === treeEncoded.hash
            || lastCheckpoint?.tree === treeEncoded.hash)) {
            return {
                committed: false,
                reason: 'no-changes',
                head: previous.head,
                tree: treeEncoded.hash
            };
        }

        const historyId = previous?.id || newHistoryId();
        const commit = commitObject({
            kind: this.kind,
            history: historyId,
            parents: previous?.head ? [previous.head] : [],
            tree: treeEncoded.hash,
            authorPublicKey,
            committedAt,
            message: String(message || '').slice(0, MESSAGE_MAX_LENGTH),
            worldRevision: Number.isSafeInteger(worldRevision) ? worldRevision : 0,
            checkpoint: checkpoint === true,
            authors: this._normalizeAuthors(authors),
            forkedFrom
        });
        const commitEncoded = await encodeHistoryObject(commit);

        // Every object first, then the ref. A crash between the two leaves
        // unreferenced blobs (collectible) rather than a ref into nothing.
        for (const entry of [...pendingWrites, ...groups]) await this._storeEncoded(entry);
        await this._storeEncoded(treeEncoded);
        await this._storeEncoded({ ...commitEncoded, value: commit });

        const branch = previous?.detached ? null : (previous?.branch || DEFAULT_BRANCH);
        const branches = { ...(previous?.branches || {}) };
        // A checkpoint hangs off the head it was taken from and moves nothing,
        // so it can be thinned out later without rewriting signed history.
        // One that was gone back to and built on stays reachable as a parent.
        if (branch && !checkpoint) branches[branch] = commitEncoded.hash;

        const previousEntry = this.refs.layers[layerId];
        const previousRetain = this._retain;
        this.refs.layers[layerId] = {
            ...previousEntry,
            id: historyId,
            head: checkpoint ? previous?.head || null : commitEncoded.hash,
            branch,
            detached: previous?.detached === true,
            branches,
            checkpoints: checkpoint
                ? [
                    { commit: commitEncoded.hash, createdAt: committedAt, automatic: true },
                    ...(previous?.checkpoints || [])
                ]
                : previous?.checkpoints || [],
            upstream: previousEntry?.upstream || null,
            remap: previousEntry?.remap || null
        };
        this._retain = new Set(previousRetain);
        this._retain.add(commitEncoded.hash);
        this._retain.add(treeEncoded.hash);
        for (const { hash } of groups) this._retain.add(hash);
        for (const hash of Object.values(entities)) this._retain.add(hash);
        for (const hash of assetHashes) this._retain.add(hash);
        const signature = await this._signCommit(commitEncoded.hash, authorPublicKey);
        if (signature) this._signatures.set(commitEncoded.hash, signature);

        try {
            await this._persistRefs();
        } catch (error) {
            if (previousEntry) this.refs.layers[layerId] = previousEntry;
            else delete this.refs.layers[layerId];
            this._retain = previousRetain;
            this._signatures.delete(commitEncoded.hash);
            throw error;
        }

        if (checkpoint) await this._thinCheckpoints(layerId);
        const parentTree = parentCommit?.tree ? await this.readTree(parentCommit.tree) : null;
        return {
            committed: true,
            hash: commitEncoded.hash,
            commit,
            tree: treeEncoded.hash,
            changes: compareTrees(parentTree, tree)
        };
    }

    // The author's signature over the commit's own hash. Not stored inside the
    // commit: a signature over bytes cannot live in those bytes. Signing is
    // best effort locally — an identity-less runtime still gets history — but
    // an unsigned commit cannot be packaged, because nothing would prove who
    // wrote it.
    async _signCommit(commitHash, authorPublicKey) {
        const crypto = this._crypto();
        if (!crypto?.sign || !authorPublicKey) return null;
        try {
            const signed = await crypto.sign(versionSignaturePayload(commitHash));
            if (signed?.signer !== authorPublicKey || typeof signed.signature !== 'string') {
                return null;
            }
            return signed.signature.toLowerCase();
        } catch (error) {
            console.warn('[Spaces] Could not sign a layer history commit:', error);
            return null;
        }
    }

    async verifyCommitSignature(commitHash, signature, authorPublicKey) {
        const crypto = this._crypto();
        if (!crypto?.verify || !signature || !authorPublicKey) return false;
        try {
            return await crypto.verify({
                data: versionSignaturePayload(commitHash),
                signature,
                signer: authorPublicKey
            }) === true;
        } catch {
            return false;
        }
    }

    getCommitSignature(commitHash) {
        return this._signatures.get(commitHash) || null;
    }

    _normalizeAuthors(authors) {
        const normalized = {};
        for (const [publicKey, ids] of Object.entries(authors || {})) {
            if (typeof publicKey !== 'string' || !publicKey) continue;
            const list = [...new Set((ids instanceof Set ? [...ids] : ids) || [])]
                .filter((id) => typeof id === 'string' && id)
                .sort();
            if (list.length) normalized[publicKey] = list;
        }
        return normalized;
    }

    async _persistRefs() {
        this._assertWritable();
        await this.index.save({
            ...this.refs.extra,
            format: HISTORY_INDEX_FORMAT,
            version: HISTORY_INDEX_VERSION,
            layers: this.refs.layers,
            incoming: this.refs.incoming || [],
            // Plain strings, not `{ hash }` records: these name objects this
            // profile deliberately does not have, so blob GC must not read
            // them as something to keep alive.
            shallow: this.refs.shallow || []
        }, this._retain, this._signatures);
        this.loaded = true;
        this.unreadable = false;
        return true;
    }

    // Writing would replace what could not be read, or could not be fully
    // understood, with less than was there.
    _assertWritable() {
        if (this.unreadable) {
            throw new Error('Layer history could not be read; refusing to overwrite it');
        }
        if (this.newerFormat.length) throw new Error(NEWER_FORMAT_MESSAGE);
    }

    // --- checkpoints ------------------------------------------------------

    async listCheckpoints(layerId) {
        const checkpoints = this.getLayerRefs(layerId)?.checkpoints || [];
        const listed = await Promise.all(checkpoints.map(async ({ commit, automatic }) => {
            const stored = await this.readCommit(commit);
            return stored ? await this._describeCommit({ ...stored, automatic }) : null;
        }));
        return listed.filter(Boolean);
    }

    // Keeping one exempts it from thinning.
    keepCheckpoint(layerId, commit, keep = true) {
        return this._queueRefMutation(() => this._mutateRefs(layerId, (current) => {
            if (!current?.checkpoints?.some((entry) => entry.commit === commit)) return null;
            return {
                ...current,
                checkpoints: current.checkpoints.map((entry) => (
                    entry.commit === commit ? { ...entry, automatic: !keep } : entry
                ))
            };
        }));
    }

    deleteCheckpoint(layerId, commit) {
        return this._queueRefMutation(() => this._mutateRefs(layerId, (current) => {
            const checkpoints = (current?.checkpoints || []).filter((entry) => entry.commit !== commit);
            if (checkpoints.length === (current?.checkpoints || []).length) return null;
            return { ...current, checkpoints };
        }));
    }

    async _thinCheckpoints(layerId) {
        const automatic = (this.refs.layers[layerId]?.checkpoints || [])
            .filter((entry) => entry.automatic);
        if (automatic.length <= AUTOMATIC_CHECKPOINTS_LIMIT) return;
        const drop = new Set(automatic.slice(AUTOMATIC_CHECKPOINTS_KEPT));
        try {
            await this._mutateRefs(layerId, (current) => ({
                ...current,
                checkpoints: current.checkpoints.filter((entry) => !drop.has(entry))
            }));
        } catch (error) {
            // The checkpoint itself is recorded; the next one tries again.
            console.warn('[Spaces] Could not thin old checkpoints:', error);
        }
    }

    // --- reading history --------------------------------------------------

    async listCommits(layerId, { limit = 50 } = {}) {
        const entry = this.getLayerRefs(layerId);
        if (!entry?.head) return [];

        const commits = [];
        const seen = new Set();
        let hash = entry.head;
        while (hash && commits.length < limit && !seen.has(hash)) {
            seen.add(hash);
            const commit = await this.readObject(hash);
            if (!commit) break;
            commits.push(await this._describeCommit({ hash, ...commit }));
            hash = Array.isArray(commit.parents) ? commit.parents[0] : null;
        }
        return commits;
    }

    // `needs` names what this build is missing, from the parts already at hand.
    // inspectAccess() is the complete answer and reads every object.
    async _describeCommit(commit) {
        const missing = missingHistoryFeatures(commit);
        const root = missing.length ? null : await this.readObject(commit.tree);
        if (root) missing.push(...missingHistoryFeatures(root));
        return {
            ...commit,
            signed: this._signatures.has(commit.hash),
            ...(missing.length ? { access: 'timeline', missing } : {})
        };
    }

    async readCommit(hash) {
        const commit = await this.readObject(hash);
        return commit && typeof commit === 'object' && isHistoryHash(commit.tree)
            ? { hash, ...commit }
            : null;
    }

    // Added/removed/changed objects introduced by one commit, relative to its
    // first parent (the whole tree for a root commit).
    async summarizeCommit(hash) {
        const commit = await this.readCommit(hash);
        if (!commit) return null;
        const tree = await this.readTree(commit.tree);
        if (!tree) return null;
        const parentHash = Array.isArray(commit.parents) ? commit.parents[0] : null;
        const parentCommit = parentHash ? await this.readObject(parentHash) : null;
        const parentTree = parentCommit?.tree ? await this.readTree(parentCommit.tree) : null;
        return compareTrees(parentTree, tree);
    }

    // The stored form of one object at one commit, or null when that commit did
    // not contain it. Callers delete on null, so anything that merely could not
    // be read has to throw instead.
    async readEntityAt(commitHash, entityId) {
        const commit = await this.readCommit(commitHash);
        const tree = commit ? await this.readTree(commit.tree) : null;
        if (!tree) throw new Error(`Version ${commitHash} could not be read`);
        const hash = tree.entities?.[entityId];
        if (!hash) return null;
        const object = await this.readObject(hash);
        if (!isStoredEntity(object, entityId)) {
            throw new Error(`Object '${entityId}' in version ${commitHash} could not be read`);
        }
        return object;
    }

    /**
     * Semantic diff between two trees: what changed about each object, not
     * which bytes differ. Only the entity blobs whose hashes differ are read,
     * so the cost is proportional to the change, not to the world.
     */
    async diffTrees(baseTree, nextTree, unstored = null) {
        const changes = compareTrees(baseTree, nextTree);
        const objects = [];
        // A live tree names objects no commit contains, so the blob store
        // cannot answer for them. They arrive here explicitly rather than
        // through the object cache, which is a bounded FIFO: relying on it
        // dropped rows from any layer larger than the cache.
        const read = (hash) => (unstored?.has(hash) ? unstored.get(hash) : this.readObject(hash));

        for (const id of changes.added) {
            const after = await read(nextTree?.entities?.[id]);
            if (!after) continue;
            objects.push({ ...describeSerializedEntity(after), status: 'added', changes: [] });
        }
        for (const id of changes.removed) {
            const before = await read(baseTree?.entities?.[id]);
            if (!before) continue;
            objects.push({ ...describeSerializedEntity(before), status: 'removed', changes: [] });
        }
        for (const id of changes.changed) {
            const before = await read(baseTree?.entities?.[id]);
            const after = await read(nextTree?.entities?.[id]);
            if (!before || !after) continue;
            objects.push({
                ...describeSerializedEntity(after),
                status: 'changed',
                changes: diffEntityObjects(before, after)
            });
        }

        objects.sort((a, b) => (a.name || '').localeCompare(b.name || '') || a.id.localeCompare(b.id));
        return {
            objects,
            spaceComponents: changes.componentsChanged
                ? diffSpaceComponents(baseTree?.components, nextTree?.components)
                : [],
            layerInfo: changes.layerInfoChanged
                ? diffLayerInfo(baseTree?.layerInfo, nextTree?.layerInfo)
                : []
        };
    }

    // What one commit introduced, relative to its first parent.
    async diffCommit(commitHash, baseHash = undefined) {
        const commit = await this.readCommit(commitHash);
        if (!commit) return null;
        const nextTree = await this.readTree(commit.tree);
        if (!nextTree) return null;

        const parentHash = baseHash === undefined
            ? (Array.isArray(commit.parents) ? commit.parents[0] : null)
            : baseHash;
        const parentCommit = parentHash ? await this.readCommit(parentHash) : null;
        const baseTree = parentCommit ? await this.readTree(parentCommit.tree) : null;

        return {
            base: parentCommit?.hash || null,
            commit: commitHash,
            ...(await this.diffTrees(baseTree, nextTree))
        };
    }

    /**
     * What applying a commit to the world described by `snapshot` would do.
     *
     * Read in that direction on purpose: `added` are objects the commit would
     * bring back, `removed` are ones it would delete, `changed` are ones it
     * would overwrite. That is the wording a review checkbox needs.
     */
    async diffSnapshotToCommit(snapshot, layerInfo, commitHash) {
        const commit = await this.readCommit(commitHash);
        if (!commit) return null;
        const nextTree = await this.readTree(commit.tree);
        if (!nextTree) return null;
        const { tree: liveTree, treeEncoded, pendingWrites } = await this.buildTree(snapshot, layerInfo);

        return {
            base: null,
            // Exact authored state, including changes omitted from the readable diff.
            liveTreeHash: treeEncoded.hash,
            commit: commitHash,
            ...(await this.diffTrees(liveTree, nextTree, unstoredObjects(pendingWrites)))
        };
    }

    /**
     * Rebuild the world a commit recorded.
     *
     * Entity order is normalized to id order. It is not authored data: the live
     * snapshot's order comes from Set iteration, so stabilizing it here is what
     * lets an untouched world produce an identical tree hash.
     */
    async materialize(commitHash) {
        const commit = await this.readCommit(commitHash);
        if (!commit) return null;
        const tree = await this.readTree(commit.tree);
        if (!tree || typeof tree !== 'object') return null;

        const entities = [];
        for (const id of Object.keys(tree.entities || {}).sort()) {
            const object = await this.readObject(tree.entities[id]);
            if (!isStoredEntity(object, id)) return null;
            entities.push({ id: object.id, type: object.type, data: object.data ?? {} });
        }

        return {
            commit,
            layerInfo: tree.layerInfo || null,
            snapshot: {
                version: 1,
                components: Array.isArray(tree.components) ? tree.components : [],
                entities
            }
        };
    }

    // --- branches ---------------------------------------------------------

    static isValidBranchName(name) {
        return typeof name === 'string' && BRANCH_NAME_RE.test(name);
    }

    // Every ref mutation goes through the same write queue as commits, so a
    // branch move can never interleave with a commit's ref advance.
    _queueRefMutation(work) {
        const run = async () => {
            if (!this.loaded && !this.unreadable) await this.load();
            this._assertWritable();
            return await work();
        };
        return this._enqueueWrite(run);
    }

    async _mutateRefs(layerId, mutate) {
        const previousEntry = this.refs.layers[layerId];
        const previousRetain = this._retain;
        const previousSignatures = this._signatures;
        const next = mutate(previousEntry ? { ...previousEntry } : null);
        if (!next) return false;

        this.refs.layers[layerId] = next;
        try {
            // A ref that no longer points at a commit is what makes objects
            // collectible, so retention is recomputed rather than only added to.
            this._retain = await this._collectReachable();
            this._signatures = new Map(
                [...previousSignatures].filter(([hash]) => this._retain.has(hash))
            );
            await this._persistRefs();
        } catch (error) {
            if (previousEntry) this.refs.layers[layerId] = previousEntry;
            else delete this.refs.layers[layerId];
            this._retain = previousRetain;
            this._signatures = previousSignatures;
            throw error;
        }
        return true;
    }

    createBranch(layerId, name, fromCommit = null) {
        return this._queueRefMutation(async () => {
            if (!LayerHistoryStore.isValidBranchName(name)) {
                throw new Error(`'${name}' is not a valid branch name`);
            }
            const entry = this.getLayerRefs(layerId);
            if (!entry?.head) throw new Error('This layer has no history to branch from');
            if (entry.branches[name]) throw new Error(`Branch '${name}' already exists`);

            const target = fromCommit || entry.head;
            if (!await this.readCommit(target)) {
                throw new Error(`Commit ${target} is missing or unreadable`);
            }
            return await this._mutateRefs(layerId, (current) => ({
                ...current,
                branches: { ...current.branches, [name]: target }
            }));
        });
    }

    deleteBranch(layerId, name) {
        return this._queueRefMutation(async () => {
            const entry = this.getLayerRefs(layerId);
            if (!entry?.branches?.[name]) return false;
            if (entry.branch === name) {
                throw new Error(`Branch '${name}' is checked out`);
            }
            return await this._mutateRefs(layerId, (current) => {
                const branches = { ...current.branches };
                delete branches[name];
                return { ...current, branches };
            });
        });
    }

    // Move head. The world itself is replaced by the caller through the
    // authoritative restore path; this only records where the layer now is.
    setHead(layerId, { commit, branch = null }) {
        return this._queueRefMutation(async () => {
            if (!isHistoryHash(commit)) throw new Error('A commit hash is required');
            if (branch !== null && !LayerHistoryStore.isValidBranchName(branch)) {
                throw new Error(`'${branch}' is not a valid branch name`);
            }
            return await this._mutateRefs(layerId, (current) => {
                if (!current) return null;
                const branches = { ...current.branches };
                if (branch) branches[branch] = commit;
                return { ...current, head: commit, branch, detached: branch === null, branches };
            });
        });
    }

    // Record where a layer came from, for a fork that had to write its own
    // root commit because some IDs collided and had to be remapped.
    setLineage(layerId, { upstream = null, remap = null }) {
        return this._queueRefMutation(async () => await this._mutateRefs(layerId, (current) => (
            current
                ? {
                    ...current,
                    upstream: this._normalizeUpstream(upstream),
                    remap: this._normalizeRemap(remap)
                }
                : null
        )));
    }

    // Start a layer's history at an existing commit — the fork case. The
    // upstream record and the remap table are the lineage a later merge needs.
    adoptHistory(layerId, {
        commit, branch = DEFAULT_BRANCH, branches = {}, upstream = null, remap = null
    }) {
        return this._queueRefMutation(async () => {
            if (!await this.readCommit(commit)) {
                throw new Error(`Commit ${commit} is missing or unreadable`);
            }
            return await this._mutateRefs(layerId, (current) => ({
                id: newHistoryId(),
                head: commit,
                branch,
                detached: false,
                branches: { ...branches, [branch]: commit },
                checkpoints: current?.checkpoints || [],
                upstream: this._normalizeUpstream(upstream),
                remap: this._normalizeRemap(remap)
            }));
        });
    }

    // --- merging ----------------------------------------------------------

    // Ancestors of a commit with their distance from it, so a merge base can
    // be chosen deterministically rather than by whichever parent came first.
    async _ancestorDistances(commitHash, { limit = 2000 } = {}) {
        const distances = new Map();
        const queue = [[commitHash, 0]];
        while (queue.length > 0 && distances.size < limit) {
            const [hash, distance] = queue.shift();
            if (!isHistoryHash(hash)) continue;
            const known = distances.get(hash);
            if (known !== undefined && known <= distance) continue;
            distances.set(hash, distance);
            const commit = await this.readObject(hash);
            for (const parent of Array.isArray(commit?.parents) ? commit.parents : []) {
                queue.push([parent, distance + 1]);
            }
        }
        return distances;
    }

    /**
     * The commit both sides descend from.
     *
     * Chosen by smallest combined distance, with the hash as a tie-break, so a
     * criss-cross history that genuinely has several candidates still picks
     * the same one every time. Returns null when the two histories are
     * disjoint — a fork that had to write its own root commit is exactly that
     * case, and the caller falls back to the upstream lineage it recorded.
     */
    async findMergeBase(ourHead, theirHead) {
        const ours = await this._ancestorDistances(ourHead);
        const theirs = await this._ancestorDistances(theirHead);

        let best = null;
        for (const [hash, distance] of ours) {
            const otherDistance = theirs.get(hash);
            if (otherDistance === undefined) continue;
            const score = distance + otherDistance;
            if (!best || score < best.score || (score === best.score && hash < best.hash)) {
                best = { hash, score };
            }
        }
        return best?.hash || null;
    }

    async isAncestor(candidate, descendant) {
        if (!isHistoryHash(candidate) || !isHistoryHash(descendant)) return false;
        return (await this._ancestorDistances(descendant)).has(candidate);
    }

    /**
     * Rewrite a tree into this layer's ID space.
     *
     * A fork that had to remap colliding IDs holds the same objects under
     * different names. Merging across that boundary means rewriting the
     * incoming entity objects — their own `id` field and any internal
     * references — which changes their hashes, so new objects are produced.
     * They are cached rather than written: a merge preview must not leave
     * anything behind, and the commit path writes what it keeps.
     */
    async translateTree(tree, ...renames) {
        const steps = renames.map((step) => (step instanceof Map ? step : new Map(Object.entries(step || {}))));
        const remap = {};
        for (const id of new Set(steps.flatMap((step) => [...step.keys()]))) {
            const target = steps.reduce((current, step) => step.get(current) || current, id);
            if (target !== id) remap[id] = target;
        }
        return this._translateTree(tree, remap);
    }

    // The version a history started from, following its own side of any merge.
    // Null when it reaches further back than this computer has.
    async firstVersion(head) {
        const seen = new Set();
        for (let hash = head; isHistoryHash(hash) && !seen.has(hash);) {
            seen.add(hash);
            const commit = await this.readObject(hash);
            if (!commit) return null;
            if (!commit.parents?.length) return { hash, commit };
            [hash] = commit.parents;
        }
        return null;
    }

    async _translateTree(tree, remap) {
        if (!remap || !Object.keys(remap).length) return { tree, pendingWrites: [] };
        const idMap = new Map(Object.entries(remap));
        const entities = {};
        const pendingWrites = [];

        for (const [id, hash] of Object.entries(tree?.entities || {})) {
            const localId = idMap.get(id) || id;
            const object = await this.readObject(hash);
            if (!object) throw new Error(`Object ${hash} is missing or unreadable`);
            const translated = remapObjectIds(object, idMap);
            translated.id = localId;
            // An object that keeps its own name can still refer to a renamed one.
            const encoded = await encodeHistoryObject(translated);
            if (encoded.hash === hash) {
                entities[id] = hash;
                continue;
            }
            this._cacheText(encoded.hash, encoded.text);
            entities[localId] = encoded.hash;
            if (!this._storedObjects.has(encoded.hash)) {
                pendingWrites.push({ ...encoded, value: translated });
            }
        }

        return {
            tree: treeObject({
                layerInfo: tree?.layerInfo || null,
                components: remapObjectIds(tree?.components ?? [], idMap),
                entities
            }),
            pendingWrites
        };
    }

    /**
     * Record a merge: a commit with two parents whose tree is the merged one.
     *
     * The merged tree names entity blobs both sides already stored, so nothing
     * about the objects themselves is new — only the tree that selects them,
     * and any entities an ID-space translation had to rewrite.
     */
    commitMerge(options) {
        return this._queueRefMutation(() => this._commitMergeNow(options));
    }

    async _commitMergeNow({
        layerId,
        ourHead,
        theirHead,
        merged,
        pendingWrites = [],
        authorPublicKey = null,
        message = '',
        worldRevision = 0,
        authors = {},
        committedAt = Date.now()
    }) {
        const tree = treeObject({
            layerInfo: merged.layerInfo,
            components: merged.components,
            entities: merged.entities
        });
        const { root: treeEncoded, groups } = await encodeTree(tree);
        const commit = commitObject({
            kind: this.kind,
            history: this.refs.layers[layerId]?.id || null,
            parents: [ourHead, theirHead],
            tree: treeEncoded.hash,
            authorPublicKey,
            committedAt,
            message: String(message || '').slice(0, MESSAGE_MAX_LENGTH),
            worldRevision: Number.isSafeInteger(worldRevision) ? worldRevision : 0,
            authors: this._normalizeAuthors(authors)
        });
        const commitEncoded = await encodeHistoryObject(commit);

        for (const entry of [...pendingWrites, ...groups]) await this._storeEncoded(entry);
        await this._storeEncoded(treeEncoded);
        await this._storeEncoded({ ...commitEncoded, value: commit });

        const signature = await this._signCommit(commitEncoded.hash, authorPublicKey);
        if (signature) this._signatures.set(commitEncoded.hash, signature);

        const applied = await this._mutateRefs(layerId, (current) => {
            if (!current) return null;
            const branches = { ...current.branches };
            if (!current.detached && current.branch) branches[current.branch] = commitEncoded.hash;
            return { ...current, head: commitEncoded.hash, branches };
        });
        if (!applied) {
            this._signatures.delete(commitEncoded.hash);
            throw new Error('Could not advance this layer to the merge commit');
        }

        return { hash: commitEncoded.hash, commit, tree: treeEncoded.hash };
    }

    // --- incoming proposals -----------------------------------------------

    // An imported package's head, recorded as a ref. Two reasons, and both
    // matter: it keeps the imported objects reachable so blob GC cannot
    // collect a proposal before it is reviewed, and it is the list the review
    // UI reads.
    recordIncoming(entry) {
        return this._queueRefMutation(() => this._recordIncomingNow([entry]));
    }

    async _recordIncomingNow(entries) {
        const heads = new Set(entries.map(({ head }) => head));
        const incoming = (this.refs.incoming || []).filter(({ head }) => !heads.has(head));
        incoming.unshift(...entries.map((entry) => ({
            head: entry.head,
            label: String(entry.label || '').slice(0, 80),
            importedAt: Number.isSafeInteger(entry.importedAt) ? entry.importedAt : 0,
            sourceOwnerPublicKey: entry.sourceOwnerPublicKey || null,
            sourceLayerId: Number.isSafeInteger(entry.sourceLayerId) ? entry.sourceLayerId : null,
            // Set for a Git import: which import, and which branch of it.
            ...(entry.importId ? { importId: entry.importId, branch: entry.branch ?? null } : {})
        })));
        const previous = this.refs.incoming;
        const previousRetain = this._retain;
        const previousShallow = this.refs.shallow;
        this.refs.incoming = incoming.slice(0, INCOMING_LIMIT);
        // An incremental package stops at an ancestor it deliberately left
        // out. Recording those boundaries is what lets the retention walk
        // tell "absent by design" from "missing", which it otherwise has
        // to treat as corruption and refuse. Only what this computer does not
        // have counts: a version already kept here, or one that came with this
        // import, must go on protecting everything before it.
        const boundaries = entries.flatMap((entry) => (Array.isArray(entry.boundaries) ? entry.boundaries : []))
            .filter((hash) => isHistoryHash(hash) && !previousRetain.has(hash));
        this.refs.shallow = [...new Set([...(previousShallow || []), ...boundaries])];
        this._dropShallow(entries.flatMap(({ commits }) => (Array.isArray(commits) ? commits : [])));
        try {
            this._retain = await this._collectReachable();
            await this._persistRefs();
        } catch (error) {
            this.refs.incoming = previous;
            this.refs.shallow = previousShallow;
            this._retain = previousRetain;
            throw error;
        }
        return true;
    }

    // These versions are here now, so nothing may stop at them any more.
    _dropShallow(hashes) {
        const present = new Set(hashes);
        this.refs.shallow = (this.refs.shallow || []).filter((hash) => !present.has(hash));
    }

    listIncoming() {
        return (this.refs.incoming || []).map((entry) => ({ ...entry }));
    }

    discardIncoming(head) {
        return this._queueRefMutation(async () => {
            const incoming = (this.refs.incoming || []).filter((entry) => entry.head !== head);
            if (incoming.length === (this.refs.incoming || []).length) return false;
            const previous = this.refs.incoming;
            const previousRetain = this._retain;
            const previousSignatures = this._signatures;
            this.refs.incoming = incoming;
            try {
                this._retain = await this._collectReachable();
                this._signatures = new Map(
                    [...previousSignatures].filter(([hash]) => this._retain.has(hash))
                );
                await this._persistRefs();
            } catch (error) {
                this.refs.incoming = previous;
                this._retain = previousRetain;
                this._signatures = previousSignatures;
                throw error;
            }
            return true;
        });
    }

    // --- packaging --------------------------------------------------------

    // Every object a set of commits reaches, as canonical text keyed by hash,
    // plus the asset hashes those objects reference.
    async _collectPackageObjects(commitHashes) {
        const objects = {};
        const assets = new Set();
        for (const commitHash of commitHashes) {
            const commitText = await this._readObjectText(commitHash);
            const commit = await this.readObject(commitHash);
            if (!commitText || !commit) throw new Error(`Commit ${commitHash} is unreadable`);
            objects[commitHash] = commitText;

            const { tree, groups } = await this._readTreeParts(commit.tree);
            if (!tree || missingHistoryFeatures(commit).length) {
                throw new Error(`Version ${commitHash.slice(0, 8)} cannot be fully read here`);
            }
            for (const hash of [commit.tree, ...groups]) {
                objects[hash] ??= await this._readObjectText(hash);
            }
            collectAssetHashes(tree.components ?? [], assets);

            for (const entityHash of Object.values(tree.entities || {})) {
                if (objects[entityHash]) continue;
                const entityText = await this._readObjectText(entityHash);
                const entity = await this.readObject(entityHash);
                if (!entityText || !entity) throw new Error(`Object ${entityHash} is unreadable`);
                objects[entityHash] = entityText;
                collectAssetHashes(entity, assets);
            }
        }
        return { objects, assets };
    }

    // Canonical bytes for a stored object. Re-encoding the parsed value is
    // exact by construction: canonical form is a fixed point.
    async _readObjectText(hash) {
        const value = await this.readObject(hash);
        return value === null ? null : canonicalize(value);
    }

    /**
     * The commits between an exclusive base and an inclusive tip.
     *
     * Every parent, not just the first: a merge commit's second side is real
     * history, and a package that shipped only the first-parent spine would
     * name trees whose entity blobs it never carried. Returns the commits and
     * the parents the range stops at — a receiver has to be told which
     * ancestors are absent by design rather than missing.
     *
     * An unreadable commit is an error, not the end of the chain. Ending
     * quietly would let a transient read failure ship a truncated package that
     * looks complete and is signed as such.
     */
    async commitRange(head, baseCommit = null, { limit = 500 } = {}) {
        const range = [];
        const included = new Set();
        const boundaries = new Set();
        const pending = [head];

        while (pending.length > 0 && range.length < limit) {
            const hash = pending.shift();
            if (!isHistoryHash(hash) || included.has(hash)) continue;
            if ((baseCommit && hash === baseCommit) || this.refs.shallow?.includes(hash)) {
                boundaries.add(hash);
                continue;
            }
            const commit = await this.readObject(hash);
            if (!commit) throw new Error(`Commit ${hash.slice(0, 8)} is missing or unreadable`);
            included.add(hash);
            range.push(hash);
            for (const parent of Array.isArray(commit.parents) ? commit.parents : []) {
                if (isHistoryHash(parent)) pending.push(parent);
            }
        }

        for (const hash of pending) {
            if (isHistoryHash(hash) && !included.has(hash)) boundaries.add(hash);
        }
        return { commits: range, boundaries: [...boundaries].filter((hash) => !included.has(hash)) };
    }

    /**
     * Build a portable package for a commit range.
     *
     * Refuses to export a commit whose author signature is missing: without it
     * the receiver has a content hash and a name, which together prove nothing
     * about who wrote the commit.
     */
    async exportPackage({
        layerId = null,
        head,
        baseCommit = null,
        label = '',
        exportedAt = Date.now(),
        embedAssets = true,
        maxAssetBytes = PACKAGE_MAX_ASSET_BYTES,
        ownerPublicKey = null
    }) {
        const { commits, boundaries } = await this.commitRange(head, baseCommit);
        if (!commits.length) throw new Error('There is nothing to package');

        const { objects, assets } = await this._collectPackageObjects(commits);

        const signatures = {};
        for (const commitHash of commits) {
            const signature = this._signatures.get(commitHash);
            if (!signature) {
                throw new Error(
                    `Commit ${commitHash.slice(0, 8)} is unsigned and cannot be packaged`
                );
            }
            signatures[commitHash] = signature;
        }

        const packagedAssets = [];
        let embeddedBytes = 0;
        const storage = this._storage();
        for (const hash of [...assets].sort()) {
            let bytes = null;
            let size = null;
            if (embedAssets && storage?.loadBlob) {
                try {
                    const blob = await storage.loadBlob(hash);
                    if (blob) {
                        const buffer = new Uint8Array(await blob.arrayBuffer());
                        size = buffer.byteLength;
                        // Base64 grows by a third; budget against the encoded
                        // size, which is what actually lands in the file.
                        if (embeddedBytes + Math.ceil(size * 4 / 3) <= maxAssetBytes) {
                            bytes = base64FromBytes(buffer);
                            embeddedBytes += bytes.length;
                        }
                    }
                } catch (error) {
                    console.warn(`[Spaces] Could not embed asset ${hash}:`, error);
                }
            }
            packagedAssets.push({ hash, bytes, size });
        }

        const manifest = packageManifest({
            head,
            commits,
            baseCommit,
            boundaries,
            sourceOwnerPublicKey: ownerPublicKey,
            sourceLayerId: layerId,
            exportedAt,
            label
        });

        let envelopeSignature = null;
        const crypto = this._crypto();
        if (crypto?.sign) {
            try {
                const signed = await crypto.sign(packageSignaturePayload(manifest));
                if (signed?.signature && signed.signer) {
                    envelopeSignature = { signature: signed.signature, signer: signed.signer };
                }
            } catch (error) {
                console.warn('[Spaces] Could not sign the history package envelope:', error);
            }
        }

        return {
            manifest,
            objects,
            signatures,
            assets: packagedAssets,
            envelopeSignature
        };
    }

    /**
     * Verify and store a package's objects.
     *
     * Three checks, in order, all fail-closed:
     *   1. Every object's bytes hash to the key it is filed under, so nothing
     *      can be smuggled in under an innocent hash.
     *   2. Every commit carries a signature by the key the commit itself names
     *      as its author. This is the authorship proof; the envelope signature
     *      only says who sent the file.
     *   3. The manifest's commit list matches what the objects actually
     *      contain, so the file cannot understate what it carries.
     *
     * Nothing is written until all of them pass.
     */
    importPackage(rawPackage) {
        // Queued with every other write: it stores blobs and mutates the
        // shared signature map, and a concurrent ref mutation rebuilds that
        // map filtered by retention — which cannot include an import that
        // has not been recorded as incoming yet.
        return this._enqueueWrite(() => this._importPackageNow(rawPackage));
    }

    async _importPackageNow(rawPackage) {
        const parsed = normalizePackage(rawPackage);
        if (!parsed) throw new Error('This is not a valid layer history package');

        for (const [hash, text] of Object.entries(parsed.objects)) {
            if (await hashCanonicalText(text) !== hash) {
                throw new Error(`Package object ${hash.slice(0, 8)} does not match its hash`);
            }
        }

        const commits = new Map();
        for (const commitHash of parsed.manifest.commits) {
            const text = parsed.objects[commitHash];
            if (!text) throw new Error(`Package is missing commit ${commitHash.slice(0, 8)}`);
            let commit;
            try {
                commit = JSON.parse(text);
            } catch {
                throw new Error(`Package commit ${commitHash.slice(0, 8)} is malformed`);
            }
            if (!isHistoryHash(commit?.tree) || !parsed.objects[commit.tree]) {
                throw new Error(`Package commit ${commitHash.slice(0, 8)} is missing its tree`);
            }
            const signature = parsed.signatures[commitHash];
            const verified = await this.verifyCommitSignature(
                commitHash, signature, commit.authorPublicKey
            );
            if (!verified) {
                throw new Error(
                    `Commit ${commitHash.slice(0, 8)} is not signed by the author it names`
                );
            }
            commits.set(commitHash, commit);
        }

        const trees = await this._verifyPackageTrees(parsed, commits);
        const tree = trees.get(parsed.manifest.head)?.tree;
        // Only the manifest's commits were signature-checked, so nothing else
        // may ride along. An object outside that closure would be stored
        // unverified, and a commit smuggled in this way is reachable through
        // `parents` — which is enough to put a chosen tree in front of
        // findMergeBase and make our own edits look unchanged.
        const expected = this._packageObjectClosure(commits, trees);
        for (const hash of Object.keys(parsed.objects)) {
            if (!expected.has(hash)) {
                throw new Error(
                    `Package carries object ${hash.slice(0, 8)}, which no signed commit reaches`
                );
            }
        }

        // Everything checked out; now write.
        for (const [hash, text] of Object.entries(parsed.objects)) {
            await this._storeEncoded({ hash, text, value: JSON.parse(text) });
        }
        // Signatures only for the commits just verified, and never over one we
        // already hold: a package is an untrusted file, and replacing our own
        // commit's signature with a forged one would make our next export
        // unimportable by anyone, permanently and with no way to re-sign.
        for (const commitHash of commits.keys()) {
            if (this._signatures.has(commitHash)) continue;
            this._signatures.set(commitHash, parsed.signatures[commitHash]);
        }

        const missingAssets = [];
        for (const asset of parsed.assets) {
            if (!asset.bytes) {
                missingAssets.push(asset.hash);
                continue;
            }
            const stored = await this._storeAssetBytes(asset);
            if (!stored) missingAssets.push(asset.hash);
        }

        return {
            manifest: parsed.manifest,
            head: parsed.manifest.head,
            boundaries: parsed.manifest.boundaries || [],
            commits: [...commits.keys()],
            objectCount: Object.keys(parsed.objects).length,
            entityCount: Object.keys(tree?.entities || {}).length,
            missingAssets,
            envelopeSignature: parsed.envelopeSignature
        };
    }

    // --- Git repositories ---------------------------------------------------

    get kind() {
        return this.keyKind === 'id' ? HISTORY_KIND_PREFAB : HISTORY_KIND_WORLD;
    }

    /**
     * All branches as a zipped Git repository: `{ bytes, filename, summary }`.
     *
     * `currentOnly` leaves out everything but the latest recorded version. It
     * is still that version, with its id and signature, so Grid recognizes it
     * and can merge changes made to it elsewhere. As a Git commit it has no
     * parents, so it cannot continue any other backup.
     */
    async exportRepository(layerId, { label = '', currentOnly = false } = {}) {
        const refs = this.getLayerRefs(layerId);
        if (!refs?.head) throw new Error('There is no recorded history to back up');
        const storage = this._storage();
        const current = currentOnly ? await this.readCommit(refs.head) : null;
        const result = await exportHistoryToGit({
            branches: currentOnly ? { [refs.branch || DEFAULT_BRANCH]: refs.head } : refs.branches,
            head: refs.branch || refs.head,
            shallow: new Set([...(this.refs.shallow || []), ...(current?.parents || [])]),
            readCommit: (hash) => this.readObject(hash),
            readObject: (hash) => this.readObject(hash),
            readTreeParts: (hash) => this._readTreeParts(hash),
            getSignature: (hash) => this.getCommitSignature(hash),
            loadAsset: async (hash) => {
                try {
                    const blob = await storage?.loadBlob?.(hash);
                    return blob ? new Uint8Array(await blob.arrayBuffer()) : null;
                } catch {
                    return null;
                }
            }
        }, { label, kind: this.kind, currentOnly });
        return {
            ...result,
            summary: {
                ...result.summary,
                checkpoints: refs.checkpoints.length,
                ...(currentOnly ? { currentOnly: true, message: current?.message || '' } : {})
            }
        };
    }

    /**
     * Read a zipped Git repository and list its branches for review.
     *
     * Nothing is applied. Versions whose bytes match what Grid recorded keep
     * their hash, and their author only when the signature checks out; others
     * are new versions without one.
     */
    async importRepository(bytes) {
        const read = await importHistoryFromGit(bytes, {
            kind: this.kind,
            verifySignature: (hash, signature, author) => (
                this.verifyCommitSignature(hash, signature, author)
            )
        });
        const importId = newHistoryId();
        return await this._queueRefMutation(async () => {
            for (const [hash, text] of read.objects) {
                await this._storeEncoded({ hash, text, value: JSON.parse(text) });
            }
            for (const [hash, asset] of read.assets) {
                if (!await this._storeAssetBytes({ hash, data: asset })) read.missingAssets.push(hash);
            }
            const added = [];
            for (const [hash, signature] of read.signatures) {
                if (this._signatures.has(hash)) continue;
                this._signatures.set(hash, signature);
                added.push(hash);
            }
            try {
                await this._recordIncomingNow(read.heads.map(({ hash, branch }) => ({
                    head: hash,
                    branch,
                    importId,
                    label: read.label,
                    importedAt: Date.now(),
                    boundaries: read.boundaries,
                    commits: [...read.commits.keys()]
                })));
            } catch (error) {
                for (const hash of added) this._signatures.delete(hash);
                throw error;
            }
            const versions = [...read.commits.values()];
            return {
                importId,
                head: read.heads[0].hash,
                label: read.label,
                branches: read.heads,
                commits: [...read.commits.keys()],
                unsigned: versions.filter(({ signed }) => !signed).length,
                edited: versions.filter(({ original }) => !original).length,
                skipped: read.skipped,
                missingAssets: read.missingAssets,
                historyIncluded: read.historyIncluded
            };
        });
    }

    // Every object the manifest's commits reach: the commits, their trees, and
    // the entity blobs those trees name. A parent outside the package is a
    // boundary, not a member — an incremental package deliberately stops
    // somewhere.
    _packageObjectClosure(commits, trees) {
        const expected = new Set(commits.keys());
        for (const [commitHash, commit] of commits) {
            const { tree, groups } = trees.get(commitHash);
            expected.add(commit.tree);
            for (const hash of [...groups, ...Object.values(tree.entities)]) expected.add(hash);
        }
        return expected;
    }

    async _verifyPackageTrees(parsed, commits) {
        const read = (hash) => {
            try {
                return parsed.objects[hash] ? JSON.parse(parsed.objects[hash]) : null;
            } catch {
                return null;
            }
        };
        const trees = new Map();
        for (const [commitHash, commit] of commits) {
            const short = commitHash.slice(0, 8);
            const root = read(commit.tree);
            const missing = [...missingHistoryFeatures(commit), ...missingHistoryFeatures(root)];
            if (root && missing.length) {
                throw new Error(`Version ${short} needs a newer Grid (${missing.join(', ')})`);
            }
            const { tree, groups } = root ? await expandTree(root, read) : { tree: null };
            if (!tree) throw new Error(`Package tree for ${short} is malformed`);
            // One world has one stored form. A second way to write it would let
            // a package name objects a rebuilt tree does not.
            if ((await encodeTree(tree)).root.hash !== commit.tree) {
                throw new Error(`Package tree for ${short} is malformed`);
            }
            for (const entityHash of Object.values(tree.entities)) {
                if (!parsed.objects[entityHash]) {
                    throw new Error(`Package is missing object ${String(entityHash).slice(0, 8)}`);
                }
            }
            trees.set(commitHash, { tree, groups });
        }
        return trees;
    }

    // Bytes go through the ordinary blob upload, which verifies them against
    // the hash they claim. A package cannot introduce bytes that lie about
    // what they are, so no package-specific transfer capability is needed.
    async _storeAssetBytes(asset) {
        const storage = this._storage();
        if (!storage?.saveBlob) return false;
        try {
            if (await storage.hasBlob?.(asset.hash)) return true;
            const bytes = asset.data || bytesFromBase64(asset.bytes);
            if (!bytes) return false;
            const saved = await storage.saveBlob(
                asset.hash,
                new Blob([bytes], { type: 'application/octet-stream' }),
                { name: asset.hash }
            );
            return saved !== false;
        } catch (error) {
            console.warn(`[Spaces] Could not store packaged asset ${asset.hash}:`, error);
            return false;
        }
    }

    // --- retention --------------------------------------------------------

    // Forget one layer's history (layer deletion). Everything only that layer
    // referenced becomes collectible; anything another layer shares stays.
    dropLayer(layerId) {
        // Skipping the queue is only safe when nothing is being written: a
        // first commit that is still storing objects would otherwise persist
        // its ref after the deletion, and a reused layer id would inherit it.
        if (!this.refs.layers?.[layerId] && this._writesInFlight === 0) {
            return Promise.resolve(false);
        }
        return this._queueRefMutation(async () => {
            const previousEntry = this.refs.layers[layerId];
            if (!previousEntry) return false;
            const previousRetain = this._retain;
            const previousSignatures = this._signatures;
            delete this.refs.layers[layerId];
            try {
                this._retain = await this._collectReachable();
                this._signatures = new Map(
                    [...previousSignatures].filter(([hash]) => this._retain.has(hash))
                );
                await this._persistRefs();
            } catch (error) {
                this.refs.layers[layerId] = previousEntry;
                this._retain = previousRetain;
                this._signatures = previousSignatures;
                throw error;
            }
            return true;
        });
    }

    // --- Trash ------------------------------------------------------------

    // Everything needed to put one history back later. `retain` is what keeps
    // its objects from being cleaned up while only Trash names them. Null when
    // there is none, or when it cannot be read: then it stays where it is.
    captureHistory(layerId) {
        return this._enqueueWrite(async () => {
            if (!this.loaded && !this.unreadable) await this.load();
            const entry = this.refs.layers[layerId];
            if (!entry) return null;
            let retain;
            try {
                retain = await this._collectReachable([entry], []);
            } catch (error) {
                // Damaged history must not make its layer impossible to
                // delete, so keep everything that might belong to it.
                console.warn(`[Spaces] Part of the history of ${layerId} could not be read:`, error);
                retain = this._retain;
            }
            return {
                entry: structuredClone(entry),
                retain: [...retain].map((hash) => ({ hash })),
                signatures: Object.fromEntries(
                    [...this._signatures].filter(([hash]) => retain.has(hash))
                )
            };
        });
    }

    // Whether a captured history is still exactly the current one, once
    // everything already being written has landed.
    async matchesHistory(layerId, saved) {
        await this._writeQueue;
        return this._isSameEntry(layerId, saved?.entry);
    }

    _isSameEntry(layerId, entry) {
        const comparable = (value) => (value ? JSON.stringify(this._normalizeLayerEntry(value)) : null);
        return comparable(this.refs.layers[layerId]) === comparable(entry);
    }

    // `idMap` lists objects that had to change id on the way back.
    restoreHistory(layerId, saved, { idMap = null } = {}) {
        const entry = saved?.entry && this._normalizeLayerEntry(saved.entry);
        if (!entry) return Promise.resolve(false);
        return this._enqueueWrite(async () => {
            if (this.normalizeKey(layerId) === null) throw new Error('Malformed history key');
            if (!this.loaded && !this.unreadable) await this.load();
            // Still here when the delete could not remove it.
            if (!idMap?.size && this._isSameEntry(layerId, entry)) return true;
            this._assertWritable();
            if (idMap?.size) {
                const earlier = Object.entries(entry.remap || {})
                    .map(([from, to]) => [from, idMap.get(to) || to]);
                entry.remap = { ...Object.fromEntries(idMap), ...Object.fromEntries(earlier) };
            }
            const previousEntry = this.refs.layers[layerId];
            const previousRetain = this._retain;
            const previousSignatures = this._signatures;
            const previousShallow = this.refs.shallow;
            this.refs.layers[layerId] = entry;
            // Added to rather than recomputed: history that was already
            // damaged comes back as it was instead of being refused.
            this._retain = new Set(previousRetain);
            for (const { hash } of Array.isArray(saved.retain) ? saved.retain : []) {
                if (isHistoryHash(hash)) this._retain.add(hash);
            }
            // A shortened copy may have been imported while this was in Trash.
            this._dropShallow(this._retain);
            this._signatures = new Map([
                ...Object.entries(saved.signatures || {}).filter(([hash, signature]) =>
                    this._retain.has(hash) && typeof signature === 'string'),
                ...previousSignatures
            ]);
            try {
                await this._persistRefs();
            } catch (error) {
                if (previousEntry) this.refs.layers[layerId] = previousEntry;
                else delete this.refs.layers[layerId];
                this._retain = previousRetain;
                this._signatures = previousSignatures;
                this.refs.shallow = previousShallow;
                throw error;
            }
            return true;
        });
    }

    // Full reachability walk: refs -> commits -> trees -> entity blobs ->
    // asset hashes. Fails closed, because a partial answer used as a keep-list
    // would delete live bytes.
    async _collectReachable(
        entries = Object.values(this.refs.layers || {}),
        incoming = this.refs.incoming || []
    ) {
        const retain = new Set();
        const pending = [];
        for (const entry of entries) {
            if (isHistoryHash(entry?.head)) pending.push(entry.head);
            for (const hash of Object.values(entry?.branches || {})) {
                if (isHistoryHash(hash)) pending.push(hash);
            }
            for (const checkpoint of entry?.checkpoints || []) pending.push(checkpoint.commit);
        }

        // An imported proposal is a ref too: without this, blob GC would
        // collect a package the moment it landed and before it was reviewed.
        for (const entry of incoming) {
            if (isHistoryHash(entry?.head)) pending.push(entry.head);
        }

        // Ancestors an imported incremental package stopped at. They were never
        // received, so reading them is expected to fail — that is not the
        // corruption the walk otherwise refuses to work around.
        const shallow = new Set(this.refs.shallow || []);

        const visited = new Set();
        while (pending.length > 0) {
            const commitHash = pending.pop();
            if (visited.has(commitHash) || shallow.has(commitHash)) continue;
            visited.add(commitHash);

            const commit = await this.readObject(commitHash);
            if (!commit || !isHistoryHash(commit.tree)) {
                throw new Error(`Layer history object ${commitHash} is missing or unreadable`);
            }
            retain.add(commitHash);
            retain.add(commit.tree);

            const { tree, groups, missing } = await this._readTreeParts(commit.tree);
            if (missing.length || missingHistoryFeatures(commit).length) {
                // A newer build wrote this one, so what it reaches is unknown
                // here. Everything already kept stays kept.
                for (const hash of this._retain) retain.add(hash);
            }
            if (!tree) {
                if (missing.length) {
                    for (const parent of commit.parents || []) pending.push(parent);
                    continue;
                }
                throw new Error(`Layer history tree ${commit.tree} is missing or unreadable`);
            }
            for (const hash of groups) retain.add(hash);
            collectAssetHashes(tree.components ?? [], retain);
            for (const entityHash of Object.values(tree.entities || {})) {
                if (!isHistoryHash(entityHash)) continue;
                retain.add(entityHash);
                const object = await this.readObject(entityHash);
                if (!object) {
                    throw new Error(`Layer history object ${entityHash} is missing or unreadable`);
                }
                collectAssetHashes(object, retain);
            }

            for (const parent of Array.isArray(commit.parents) ? commit.parents : []) {
                if (isHistoryHash(parent)) pending.push(parent);
            }
        }
        return retain;
    }
}

export { DEFAULT_BRANCH as LAYER_HISTORY_DEFAULT_BRANCH, REFS_FILE_PREFIX };
