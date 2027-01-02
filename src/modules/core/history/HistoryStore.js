import {
    GIT_IMPORT_FEATURE,
    GIT_OBJECTS_FEATURE,
    GIT_ORIGINS_FEATURE,
    GIT_REFS_FEATURE,
    collectAssetHashes,
    commitObject,
    compareTrees,
    encodeHistoryObject,
    encodeTree,
    entityObject,
    expandTree,
    isHistoryHash,
    missingHistoryFeatures,
    treeObject,
    versionSignaturePayload
} from './History.js';
import { prepareSvnImport } from './HistorySvn.js';
import { captureContext, dependenciesOf } from './HistoryMetadata.js';
import { originalEntityId } from './HistoryMerge.js';
import { checkGitRefs, validGitBranch } from './GitFormat.js';
import { combineGitRefs, gitFormatFor, deepenGitOrigins, gitAncestry, readGitOrigins } from './GitOrigins.js';
import { HistoryBackups } from './HistoryBackups.js';
import { checkGitMerge, GIT_IMPORT_MAX_BRANCHES, exportHistoryToGit, importHistoryFromGit } from './HistoryGit.js';
import {
    HISTORY_INDEX_FORMAT,
    HISTORY_INDEX_VERSION,
    HistoryIndex,
    unknownFields
} from './HistoryIndex.js';
import {
    describeSerializedEntity,
    diffEntityObjects,
    diffLayerInfo,
    diffSpaceComponents
} from './HistoryDiff.js';

const DEFAULT_BRANCH = 'main';
const BRANCH_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$/;
const MESSAGE_MAX_LENGTH = 512;
const OBJECT_CACHE_LIMIT = 512;
// Keep whole imports until review. Never evict individual branches to fit.
const INCOMING_LIMIT = 8 * (GIT_IMPORT_MAX_BRANCHES + 1);
// Automatic checkpoints are thinned back to the first number once they pass
// the second. Thinning walks all of history, so it is done in batches.
const AUTOMATIC_CHECKPOINTS_KEPT = 20;
const AUTOMATIC_CHECKPOINTS_LIMIT = 30;
const NEWER_FORMAT_MESSAGE =
    'This history was written by a newer version of Grid, so it can be viewed but not changed here';

const INDEX_FIELDS = ['format', 'version', 'needs', 'layers', 'incoming', 'shallow', 'segments'];
const INCOMING_FIELDS = ['head', 'label', 'importedAt', 'importId', 'branch'];
const ENTRY_FIELDS = [
    'id', 'head', 'branch', 'detached', 'branches', 'checkpoints', 'upstream'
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

// False too for one a newer Grid wrote in a way this build would misread.
function isStoredEntity(object, id) {
    return object?.id === id && typeof object.type === 'string'
        && !missingHistoryFeatures(object).length;
}

// Deep exact-id substitution, the same rule the world-snapshot remap uses:
// entity ids appear as values, and as keys in id-keyed maps.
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

/**
 * Content-addressed commit DAG for one history provider and profile.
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
export class HistoryStore {
    constructor(grid, provider) {
        this.grid = grid;
        this.provider = provider;
        this.kind = provider.kind;
        this.filePrefix = provider.filePrefix;
        this.refs = this._emptyRefs();
        this.loaded = false;
        // A read that failed is not the same as "no history": GC must veto
        // rather than treat every history object as an orphan.
        this.unreadable = false;
        // Unknown features the stored index or a segment needs. A newer build
        // wrote it: read what can be read, and never write over it.
        this.newerFormat = [];
        this.index = new HistoryIndex(() => this._storage(), () => this.filename());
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
        this._closed = false;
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

    normalizeKey(value) {
        return this.provider.normalizeKey(value);
    }

    // Before a reload: let writes under way finish, then refuse any more. The
    // replacement copies the refs, so what is written here afterwards would be
    // missing there, and lost at its next write.
    async close() {
        while (this._writesInFlight) await this._writeQueue;
        this._closed = true;
    }

    // Live state carried across a hot reload, so nothing has to be read again.
    captureState() {
        return {
            kind: this.kind,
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
        if (state.kind && state.kind !== this.kind) return false;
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
            const { retain, signatures, newer } = await this.index.load(stored);
            this.refs = this._normalizeRefs(stored);
            this.refs.extra = unknownFields(stored, INDEX_FIELDS);
            this.newerFormat = stored
                ? [
                    ...(stored.version === HISTORY_INDEX_VERSION ? [] : [`index ${stored.version}`]),
                    ...missingHistoryFeatures({ needs: stored.needs }),
                    ...newer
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
                // Which import brought it, and which branch of that it is.
                importId: typeof entry.importId === 'string' ? entry.importId : null,
                branch: typeof entry.branch === 'string' ? entry.branch : null,
                ...unknownFields(entry, INCOMING_FIELDS)
            });
        }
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
                branches: {}, checkpoints, upstream: null
            };
        }

        const branches = {};
        for (const [name, hash] of Object.entries(entry.branches || {})) {
            if ((BRANCH_NAME_RE.test(name) || validGitBranch(name)) && isHistoryHash(hash)) branches[name] = hash;
        }
        // A detached head is represented explicitly rather than inferred, so a
        // reader never has to guess whether `branch` is stale or absent.
        const detached = entry.detached === true || typeof entry.branch !== 'string';
        const branch = detached ? null : entry.branch;
        const lineage = {
            ...extra,
            id,
            checkpoints,
            upstream: this._normalizeUpstream(entry.upstream)
        };
        if (!detached && !BRANCH_NAME_RE.test(branch) && !validGitBranch(branch)) {
            return { head, branch: null, detached: true, branches, ...lineage };
        }
        if (!detached && !branches[branch]) branches[branch] = head;
        return { head, branch, detached, branches, ...lineage };
    }

    // Where a forked layer came from. Kept so a later merge can find the
    // common ancestor rather than guessing from names.
    _normalizeUpstream(value) {
        const ownerPublicKey = typeof value?.ownerPublicKey === 'string' && value.ownerPublicKey
            ? value.ownerPublicKey
            : null;
        const commit = isHistoryHash(value?.commit) ? value.commit : null;
        return ownerPublicKey || commit ? { ownerPublicKey, commit } : null;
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
            upstream: entry.upstream ? { ...entry.upstream } : null
        };
    }

    hasHistory(layerId) {
        return !!this.refs.layers?.[layerId]?.head;
    }

    collectForGC(keep) {
        // Veto during a write: the new blobs are not yet in the index.
        if (!this.loaded || !this.writable || this._writesInFlight) return null;
        for (const hash of this._retain) keep.add(hash);
        return keep;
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

    _missingCommitFeatures(commit) {
        const missing = missingHistoryFeatures(commit);
        if (commit?.kind !== this.kind) missing.push('kind ' + String(commit?.kind).slice(0, 64));
        return missing;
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
        const needs = this._missingCommitFeatures(commit);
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
                for (const name of object ? missingHistoryFeatures(object) : []) names.add(name);
                continue;
            }
            const found = this.provider.components(object).flatMap(newer);
            if (found.length) objects.push(id);
            for (const record of found) names.add(record.type);
        }
        // `objects` are the ones that must not go into a live world as they are;
        // `unreadable` are those of them whose stored bytes are lost or damaged, or
        // need a newer Grid; `missing` then names what for.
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
    // the bytes survived, so the store — not the list — answers. And nothing no
    // longer retained counts as stored: cleanup may have deleted it since.
    async _storeEncoded({ hash, text, value }) {
        if (value !== undefined) this._cacheText(hash, text);
        const retained = this._retain.has(hash);
        if (retained && this._storedObjects.has(hash)) return { hash, written: false };

        const storage = this._storage();
        if (!storage?.saveBlob) throw new Error('Blob storage is unavailable');
        if (retained && await storage.hasBlob?.(hash)) {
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
        this.provider.validateSnapshot?.(snapshot);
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
            // Which of them are stored already is decided when they are written.
            pendingWrites.push({ text, hash, value: object });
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
    async commit(options) {
        const context = captureContext(options);
        return await this._enqueueWrite(() => this._commitNow({ ...options, context }));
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
        initialUpstream = null,
        checkpoint = false,
        committedAt = Date.now(),
        context,
        incomingHead = null,
        importId,
        allowEmpty = false
    } = {}) {
        if (this.normalizeKey(layerId) === null) {
            throw new Error('Invalid identifier for this history provider');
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
        const incoming = incomingHead && this.refs.incoming.find(entry => entry.head === incomingHead
            && (!importId || entry.importId === importId));
        if (incomingHead && (!incoming || checkpoint || !await this.readCommit(incomingHead))) {
            throw new Error('This imported history is no longer available');
        }
        const gitRefs = incoming && await this.preflightGitMerge(layerId, incomingHead, importId);
        if (!incoming && !allowEmpty && !context.changeSet && (parentCommit?.tree === treeEncoded.hash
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
            parents: [...new Set([previous?.head, incomingHead].filter(Boolean))],
            tree: treeEncoded.hash,
            authorPublicKey,
            committedAt,
            message: String(message || '').slice(0, MESSAGE_MAX_LENGTH),
            worldRevision: Number.isSafeInteger(worldRevision) ? worldRevision : 0,
            checkpoint: checkpoint === true,
            authors: this._normalizeAuthors(authors),
            forkedFrom
        });
        Object.assign(commit, context);
        await this._recordDependencies(commit, snapshot?.entities || []);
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
            ...(gitRefs?.length ? { gitRefs } : {}),
            ...(incoming?.gitRoot ? {
                gitOrigins: [...new Set([...(previousEntry?.gitOrigins || []), incoming.gitRoot])]
            } : {}),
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
            upstream: previousEntry ? previousEntry.upstream || null : this._normalizeUpstream(initialUpstream)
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
    // an import of it says that nothing proves who wrote it.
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
        const needs = [];
        if (this._originRoots().length) needs.push(GIT_ORIGINS_FEATURE);
        // Earlier readers truncate long queues and don't retain LFS payloads.
        if (this.refs.incoming.length > GIT_IMPORT_MAX_BRANCHES + 1 || needs.includes(GIT_ORIGINS_FEATURE)) {
            needs.push(GIT_IMPORT_FEATURE);
        }
        const entries = Object.values(this.refs.layers);
        if (needs.includes(GIT_ORIGINS_FEATURE) || entries.some(entry => entry.gitFormat === 'sha256')) {
            needs.push(GIT_OBJECTS_FEATURE);
        }
        if ([...entries, ...this.refs.incoming].some((entry) => entry.gitRefs?.length || entry.detached && entry.gitRoot)
            || entries.some(({ branches }) => Object.keys(branches).some((name) => !BRANCH_NAME_RE.test(name)))) {
            needs.push(GIT_REFS_FEATURE);
        }
        await this.index.save({
            ...this.refs.extra,
            format: HISTORY_INDEX_FORMAT,
            version: HISTORY_INDEX_VERSION,
            // Earlier readers must not rebuild retention without Git objects.
            ...(needs.length ? { needs } : {}),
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
    _assertOpen() {
        if (this._closed) throw new Error('This history was reloaded, so it is no longer changed from here');
    }

    get writable() {
        return !this._closed && !this.unreadable && !this.newerFormat.length;
    }

    _assertWritable() {
        this._assertOpen();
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
            const commit = await this._timelineCommit(hash);
            if (!commit) break;
            commits.push(await this._describeCommit({ hash, ...commit }));
            hash = Array.isArray(commit.parents) ? commit.parents[0] : null;
        }
        return commits;
    }

    // Every version whose hash starts with this, on any branch or checkpoint and
    // however far back.
    async findCommits(layerId, prefix) {
        const entry = this.getLayerRefs(layerId);
        const pending = entry ? [
            entry.head,
            ...Object.values(entry.branches || {}),
            ...(entry.checkpoints || []).map(({ commit }) => commit)
        ] : [];
        const found = [];
        const seen = new Set();
        while (pending.length) {
            const hash = pending.pop();
            if (!isHistoryHash(hash) || seen.has(hash)) continue;
            seen.add(hash);
            const commit = await this.readCommit(hash);
            if (!commit) continue;
            if (hash.startsWith(prefix)) found.push(commit);
            if (Array.isArray(commit.parents)) pending.push(...commit.parents);
        }
        return found;
    }

    // The newest version in the same line that recorded this revision, however
    // far back. A list is cut to what is shown; a lookup must not be.
    async findRevision(layerId, revision) {
        const seen = new Set();
        for (let hash = this.getLayerRefs(layerId)?.head; hash && !seen.has(hash);) {
            seen.add(hash);
            const commit = await this.readCommit(hash);
            if (!commit || commit.worldRevision === revision) return commit;
            [hash] = commit.parents || [];
        }
        return null;
    }

    // `needs` names what this build is missing, from the parts already at hand.
    // inspectAccess() is the complete answer and reads every object.
    async _describeCommit(commit) {
        const missing = this._missingCommitFeatures(commit);
        const root = missing.length ? null : await this.readObject(commit.tree);
        if (root) missing.push(...missingHistoryFeatures(root));
        return {
            ...commit,
            signed: this._signatures.has(commit.hash),
            ...(missing.length ? { access: 'timeline', missing } : {})
        };
    }

    _originRoots(entries = Object.values(this.refs.layers), incoming = this.refs.incoming) {
        return [...new Set([
            ...entries.flatMap((entry) => entry.gitOrigins || []),
            ...incoming.map((entry) => entry.gitRoot).filter(Boolean),
            ...[...entries, ...incoming].flatMap((entry) => entry.gitRefs || [])
        ])];
    }

    async _originLinks() {
        const roots = this._originRoots();
        const key = roots.join(',');
        if (this._gitLinks?.key !== key) {
            const graph = await readGitOrigins(roots, (id) => this.readObject(id));
            this._gitLinks = { key, links: gitAncestry(graph) };
        }
        return this._gitLinks.links;
    }

    // Native Git parents are content-addressed in Git. Their Grid version
    // hashes become knowable as deeper history arrives. Never change the
    // stored commit or reconstruct a signature from this timeline view.
    async _timelineCommit(hash, links) {
        // A failed deepening may have written blobs before the ref update
        // was rejected. Only a committed import can remove a boundary.
        if (this.isMissingParent(hash)) return null;
        const commit = await this.readObject(hash);
        if (!commit?.source?.gitParents || commit.source.type !== 'git') return commit;
        links ??= await this._originLinks();
        const link = links.get(hash);
        if (!link || link.id !== commit.source.gitCommit) return commit;
        return { ...commit, parents: link.parents, ...(link.shallow ? { shallowGit: true } : {}) };
    }

    async readCommit(hash) {
        const commit = await this._timelineCommit(hash);
        return commit && typeof commit === 'object' && isHistoryHash(commit.tree)
            ? { ...structuredClone(commit), hash }
            : null;
    }

    // Added/removed/changed objects introduced by one commit, relative to its
    // first parent (the whole tree for a root commit).
    async summarizeCommit(hash) {
        const commit = await this.readCommit(hash);
        if (!commit || this._missingCommitFeatures(commit).length) return null;
        const tree = await this.readTree(commit.tree);
        if (!tree) return null;
        const parentHash = Array.isArray(commit.parents) ? commit.parents[0] : null;
        if (commit.shallowGit || this.isMissingParent(parentHash)) return { shallow: true };
        const parentTree = await this._comparisonTree(parentHash);
        if (parentHash && !parentTree) return null;
        return compareTrees(parentTree, tree);
    }

    // The stored form of one object at one commit, or null when that commit did
    // not contain it. Callers delete on null, so anything that merely could not
    // be read has to throw instead.
    async readEntityAt(commitHash, entityId) {
        const commit = await this.readCommit(commitHash);
        const tree = commit && !this._missingCommitFeatures(commit).length ? await this.readTree(commit.tree) : null;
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
            if (!isStoredEntity(after, id)) return null;
            objects.push({ ...describeSerializedEntity(after), status: 'added', changes: [] });
        }
        for (const id of changes.removed) {
            const before = await read(baseTree?.entities?.[id]);
            if (!isStoredEntity(before, id)) return null;
            objects.push({ ...describeSerializedEntity(before), status: 'removed', changes: [] });
        }
        for (const id of changes.changed) {
            const before = await read(baseTree?.entities?.[id]);
            const after = await read(nextTree?.entities?.[id]);
            if (!isStoredEntity(before, id) || !isStoredEntity(after, id)) return null;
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

    // Only a true root compares against an empty tree.
    async _comparisonTree(hash) {
        if (!hash) return null;
        const parent = await this.readCommit(hash);
        if (!parent || this._missingCommitFeatures(parent).length) return null;
        return this.readTree(parent.tree);
    }

    // What one commit introduced, relative to its first parent.
    async diffCommit(commitHash, baseHash = undefined) {
        const commit = await this.readCommit(commitHash);
        if (!commit || this._missingCommitFeatures(commit).length) return null;
        const nextTree = await this.readTree(commit.tree);
        if (!nextTree) return null;

        const parentHash = baseHash === undefined
            ? (Array.isArray(commit.parents) ? commit.parents[0] : null)
            : baseHash;
        if ((baseHash === undefined && commit.shallowGit) || this.isMissingParent(parentHash)) {
            return { shallow: true, commit: commitHash, base: parentHash, objects: [], spaceComponents: [], layerInfo: [] };
        }
        const baseTree = await this._comparisonTree(parentHash);
        if (parentHash && !baseTree) return null;

        const diff = await this.diffTrees(baseTree, nextTree);
        return diff && { base: parentHash || null, commit: commitHash, ...diff };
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
        if (!commit || this._missingCommitFeatures(commit).length) return null;
        const nextTree = await this.readTree(commit.tree);
        if (!nextTree) return null;
        const { tree: liveTree, treeEncoded, pendingWrites } = await this.buildTree(snapshot, layerInfo);

        const diff = await this.diffTrees(liveTree, nextTree, unstoredObjects(pendingWrites));
        return diff && {
            base: null,
            // Exact authored state, including changes omitted from the readable diff.
            liveTreeHash: treeEncoded.hash,
            commit: commitHash,
            ...diff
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
        if (!commit || this._missingCommitFeatures(commit).length) return null;
        const tree = await this.readTree(commit.tree);
        if (!tree || typeof tree !== 'object') return null;

        const entities = [];
        for (const id of Object.keys(tree.entities || {}).sort()) {
            const object = await this.readObject(tree.entities[id]);
            if (!isStoredEntity(object, id)) return null;
            entities.push({ id: object.id, type: object.type, data: object.data ?? {} });
        }

        this.provider.validateSnapshot?.({ entities, components: tree.components });
        // Restore and schema migration may mutate the working copy. Never let
        // them change the cached originals used for comparisons and Git export.
        return {
            commit,
            layerInfo: structuredClone(tree.layerInfo || null),
            snapshot: structuredClone({
                version: 1,
                components: Array.isArray(tree.components) ? tree.components : [],
                entities
            })
        };
    }

    async _recordDependencies(commit, records) {
        const dependencies = dependenciesOf(this.provider, records);
        if (!dependencies.length) return;
        for (const entry of dependencies) {
            const hash = await this.provider.resolveDependency?.(this.grid, entry);
            if (isHistoryHash(hash)) entry.commit = hash;
        }
        commit.dependencies = dependencies;
    }

    // Passive status never opens an external file. Only exporting can prove
    // the referenced bytes were available and included in a particular zip.
    async inspectPreservation(hash) {
        const version = await this.materialize(hash);
        if (!version) return null;
        const { commit, snapshot } = version;
        const assets = [];
        for (const asset of collectAssetHashes(snapshot)) {
            const status = await this._storage()?.getBlobStatus?.(asset, { verifyReference: false });
            const state = !status ? 'unknown' : !status.available ? 'missing'
                : status.storageKind === 'copy' ? 'preserved' : 'referenced';
            assets.push({ hash: asset, state });
        }
        return {
            assets,
            dependencies: Array.isArray(commit.dependencies) ? structuredClone(commit.dependencies)
                : dependenciesOf(this.provider, snapshot.entities)
        };
    }

    // --- branches ---------------------------------------------------------

    static isValidBranchName(name) {
        return validGitBranch(name);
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

    // Attach Git data only when a proposal is used. Merely previewing an
    // amended copy of a signed Grid version cannot change a local backup.
    async _gitRootsFor(entry, heads, tips = [], importId) {
        const roots = new Set(entry.gitOrigins);
        for (const head of heads) {
            const proposal = this.refs.incoming.find((item) => item.head === head && (!importId || item.importId === importId));
            if (proposal?.gitRoot) roots.add(proposal.gitRoot);
            else {
                for (const [key, owner] of Object.entries(this.refs.layers)) {
                    if (owner.gitOrigins && await this.holdsVersion(key, head)) {
                        for (const root of owner.gitOrigins) roots.add(root);
                        break;
                    }
                }
            }
        }
        if (!roots.size) return [];
        // Narrow to the first imported commit along each reachable path.
        // Deleting a branch or forking an ancestor must release unrelated files.
        const { byVersion } = await readGitOrigins(roots, (hash) => this.readObject(hash));
        const selected = new Set();
        const seen = new Set();
        const pending = [...tips, entry.head, ...Object.values(entry.branches), ...entry.checkpoints.map((c) => c.commit)];
        while (pending.length) {
            const hash = pending.pop();
            if (!hash || seen.has(hash)) continue;
            seen.add(hash);
            if (byVersion.has(hash)) selected.add(byVersion.get(hash));
            else pending.push(...(await this.readObject(hash))?.parents || []);
        }
        return [...selected];
    }

    async _mutateRefs(layerId, mutate, importedHeads = [], importId) {
        const previousEntry = this.refs.layers[layerId];
        const previousRetain = this._retain;
        const previousSignatures = this._signatures;
        const next = mutate(previousEntry ? { ...previousEntry } : null);
        if (!next) return false;

        // Validate additions as a set. Leave deletion available to repair
        // case or file/directory conflicts saved by an earlier build.
        const names = Object.keys(next.branches);
        if (names.some(name => !Object.hasOwn(previousEntry?.branches || {}, name))) {
            checkGitRefs(names.map(name => 'refs/heads/' + name));
        }
        const roots = await this._gitRootsFor(next, importedHeads, [], importId);
        if (roots.length) next.gitOrigins = roots;
        else delete next.gitOrigins;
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
            if (!HistoryStore.isValidBranchName(name)) {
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
            }), fromCommit ? [target] : []);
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
            if (branch !== null && !HistoryStore.isValidBranchName(branch)) {
                throw new Error(`'${branch}' is not a valid branch name`);
            }
            return await this._mutateRefs(layerId, (current) => {
                if (!current) return null;
                const branches = { ...current.branches };
                if (branch) branches[branch] = commit;
                return { ...current, head: commit, branch, detached: branch === null, branches };
            }, [commit]);
        });
    }

    // Record where a layer came from, for a fork that wrote its own first version.
    setLineage(layerId, { upstream = null }) {
        return this._queueRefMutation(async () => await this._mutateRefs(layerId, (current) => (
            current ? { ...current, upstream: this._normalizeUpstream(upstream) } : null
        )));
    }

    // Start a layer's history at an existing commit: a fork, which is a new
    // history, or a backup being opened (`restored`), which is the same one. That
    // keeps its id, so versions recorded on either computer still belong
    // together, unless another layer here is using it: then this is a second copy.
    adoptHistory(layerId, {
        commit, branch = DEFAULT_BRANCH, branches = {}, upstream = null, restored = false, importId, importedBranch
    }) {
        return this._queueRefMutation(async () => {
            if (!await this.readCommit(commit)) {
                throw new Error(`Commit ${commit} is missing or unreadable`);
            }
            const selected = restored && this.refs.incoming.find((entry) => entry.head === commit
                && (importedBranch === undefined || entry.branch === importedBranch)
                && (!importId || entry.importId === importId));
            if (importId && !selected) throw new Error('This import is no longer pending');
            if (selected?.importId) {
                if (!Object.keys(branches).length) {
                    branch = selected.branch || DEFAULT_BRANCH;
                    branches = Object.fromEntries(this.refs.incoming
                        .filter((entry) => entry.importId === selected.importId
                            && HistoryStore.isValidBranchName(entry.branch))
                        .map((entry) => [entry.branch, entry.head]));
                }
                if (selected.detached) branch = null;
            }
            if ((branch !== null && !validGitBranch(branch)) || Object.keys(branches).some((name) => !validGitBranch(name))) {
                throw new Error('Cannot restore an unsupported branch name');
            }
            const recordedId = restored ? await this.historyIdOf(commit) : null;
            const taken = Object.entries(this.refs.layers).some(([key, { id }]) => (
                key !== String(layerId) && id === recordedId
            ));
            return await this._mutateRefs(layerId, (current) => ({
                id: recordedId && !taken ? recordedId : newHistoryId(),
                head: commit,
                branch,
                detached: branch === null,
                branches: branch ? { ...branches, [branch]: commit } : { ...branches },
                ...(selected?.gitRefs ? { gitRefs: selected.gitRefs } : {}),
                checkpoints: current?.checkpoints || [],
                upstream: this._normalizeUpstream(upstream)
            }), [commit, ...Object.values(branches)], selected?.importId);
        });
    }

    // --- merging ----------------------------------------------------------

    // Ancestors of a commit with their distance from it, so a merge base can
    // be chosen deterministically rather than by whichever parent came first.
    // There is no limit: stopping early would call two related histories unrelated.
    async _ancestorDistances(commitHash, visitEdge = null) {
        const distances = new Map();
        const queue = [[commitHash, 0]];
        while (queue.length > 0) {
            const [hash, distance] = queue.shift();
            if (!isHistoryHash(hash)) continue;
            const known = distances.get(hash);
            if (known !== undefined && known <= distance) continue;
            distances.set(hash, distance);
            const commit = await this._timelineCommit(hash);
            for (const parent of Array.isArray(commit?.parents) ? commit.parents : []) {
                visitEdge?.(hash, parent);
                queue.push([parent, distance + 1]);
            }
        }
        return distances;
    }

    /**
     * The commit both sides descend from.
     *
     * Among maximal common ancestors use combined distance, then hash, so a
     * criss-cross history that genuinely has several candidates still picks
     * the same one every time. Returns null when the two histories are
     * disjoint — a fork that had to write its own root commit is exactly that
     * case, and the caller falls back to the upstream lineage it recorded.
     */
    async findMergeBase(ourHead, theirHead) {
        const ours = await this._ancestorDistances(ourHead);
        // Every parent of a common commit is itself common and superseded.
        // Mark direct edges during the second walk to cover the whole chain,
        // even when a merge gives an older ancestor a much shorter path.
        const superseded = new Set();
        const theirs = await this._ancestorDistances(theirHead, (child, parent) => {
            if (ours.has(child)) superseded.add(parent);
        });

        let best = null;
        for (const [hash, distance] of ours) {
            const otherDistance = theirs.get(hash);
            if (otherDistance === undefined || superseded.has(hash)) continue;
            const score = distance + otherDistance;
            if (!best || score < best.score || (score === best.score && hash < best.hash)) {
                best = { hash, score };
            }
        }
        return best?.hash || null;
    }

    isMissingParent(hash) {
        return this.refs.shallow.includes(hash);
    }

    // A standalone Grid snapshot is still mergeable as a fork. Only an
    // actual Git traversal boundary calls for deepening the clone.
    async hasShallowAncestor(head) {
        const links = await this._originLinks();
        const visited = new Set();
        const pending = [head];
        const absent = new Set(this.refs.shallow);
        while (pending.length) {
            const hash = pending.pop();
            if (visited.has(hash)) continue;
            visited.add(hash);
            if (absent.has(hash)) continue;
            const commit = await this._timelineCommit(hash, links);
            if (commit?.shallowGit || (links.get(hash)?.shallow
                && commit?.parents?.some((parent) => absent.has(parent)))) return true;
            pending.push(...commit?.parents || []);
        }
        return false;
    }

    async isAncestor(candidate, descendant) {
        if (!isHistoryHash(candidate) || !isHistoryHash(descendant)) return false;
        return (await this._ancestorDistances(descendant)).has(candidate);
    }

    /**
     * Rewrite a tree's object ids, so copies of one object line up.
     *
     * That changes the objects themselves (their own `id` and any reference to
     * a renamed one), so new ones are produced. They are cached rather than
     * written: a merge preview must not leave anything behind, and the commit
     * path writes what it keeps.
     */
    async translateTree(tree, idMap) {
        if (!idMap?.size) return { tree, pendingWrites: [] };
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
            pendingWrites.push({ ...encoded, value: translated });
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

    // Which of these objects, by original id, some version up to `head` held.
    async everHeld(head, ids) {
        const wanted = new Set([...ids].map(originalEntityId));
        const held = new Set();
        if (!wanted.size) return held;
        for (const hash of (await this._ancestorDistances(head)).keys()) {
            const tree = await this.readTree((await this.readObject(hash))?.tree);
            for (const id of Object.keys(tree?.entities || {}).map(originalEntityId)) {
                if (wanted.delete(id)) held.add(id);
            }
            if (!wanted.size) break;
        }
        return held;
    }

    // The history a version belongs to. One made in Git names none, so it
    // belongs to the one it continues.
    async historyIdOf(commitHash) {
        const seen = new Set();
        for (let hash = commitHash; isHistoryHash(hash) && !seen.has(hash);) {
            seen.add(hash);
            const commit = await this._timelineCommit(hash);
            if (typeof commit?.history === 'string' && commit.history) return commit.history;
            hash = commit?.parents?.[0];
        }
        return null;
    }

    // Whether one of this layer's own branches or checkpoints holds a version.
    async holdsVersion(layerId, commitHash) {
        return (await this.findCommits(layerId, commitHash)).length > 0;
    }

    // The version a history started from, following its own side of any merge.
    // Null when it reaches further back than this computer has.
    async firstVersion(head) {
        const seen = new Set();
        for (let hash = head; isHistoryHash(hash) && !seen.has(hash);) {
            seen.add(hash);
            const commit = await this._timelineCommit(hash);
            if (!commit) return null;
            if (commit.shallowGit) return null;
            if (!commit.parents?.length) return { hash, commit };
            [hash] = commit.parents;
        }
        return null;
    }

    async preflightGitMerge(layerId, theirHead, importId) {
        const entry = this.refs.layers[layerId];
        const proposal = this.refs.incoming.find((item) => item.head === theirHead
            && (!importId || item.importId === importId));
        if (importId && !proposal) throw new Error('This import is no longer pending');
        const read = (hash) => this.readObject(hash);
        await gitFormatFor([...(entry?.gitOrigins || []), ...(proposal?.gitRoot ? [proposal.gitRoot] : [])], read, entry?.gitFormat);
        const gitRefs = await combineGitRefs(entry?.gitRefs, proposal?.gitRefs, read);
        if (entry?.head && entry.head !== theirHead) {
            const parents = [entry.head, theirHead];
            const roots = await this._gitRootsFor(entry, [theirHead], [theirHead], importId);
            await checkGitMerge(roots, parents, {
                kind: this.kind, read, mergeBase: (a, b) => this.findMergeBase(a, b)
            });
        }
        return gitRefs;
    }

    // The merged tree may reference entities written here for an ID translation.
    commitMerge(options) {
        return this._queueRefMutation(() => this._commitMergeNow(options));
    }

    async _commitMergeNow({
        layerId,
        ourHead,
        theirHead,
        importId,
        merged,
        pendingWrites = [],
        authorPublicKey = null,
        message = '',
        worldRevision = 0,
        authors = {},
        committedAt = Date.now()
    }) {
        if (this.refs.layers[layerId]?.head !== ourHead) throw new Error('The current version changed before merging');
        const gitRefs = await this.preflightGitMerge(layerId, theirHead, importId);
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
        const translated = unstoredObjects(pendingWrites);
        const records = await Promise.all(Object.values(merged.entities).map((hash) =>
            translated.get(hash) ?? this.readObject(hash)));
        this.provider.validateSnapshot?.({ entities: records, components: merged.components });
        await this._recordDependencies(commit, records);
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
            return { ...current, head: commitEncoded.hash, branches, ...(gitRefs.length ? { gitRefs } : {}) };
        }, [theirHead], importId);
        if (!applied) {
            this._signatures.delete(commitEncoded.hash);
            throw new Error('Could not advance this layer to the merge commit');
        }

        return { hash: commitEncoded.hash, commit, tree: treeEncoded.hash };
    }

    // --- incoming proposals -----------------------------------------------

    // An imported branch, recorded as a ref. Two reasons, and both matter: it
    // keeps the imported objects reachable so blob GC cannot collect a proposal
    // before it is reviewed, and it is the list the review UI reads.
    async _recordIncomingNow(entries) {
        const incoming = [...this.refs.incoming];
        incoming.unshift(...entries.map((entry) => ({
            head: entry.head,
            ...(entry.svn ? { svn: entry.svn } : {}),
            label: String(entry.label || '').slice(0, 80),
            importedAt: Number.isSafeInteger(entry.importedAt) ? entry.importedAt : 0,
            importId: entry.importId,
            branch: entry.branch ?? null,
            ...(entry.detached ? { detached: true } : {}),
            ...(entry.gitRefs?.length ? { gitRefs: entry.gitRefs } : {}),
            ...(entry.gitRoot ? { gitRoot: entry.gitRoot } : {})
        })));
        const previous = this.refs.incoming;
        const previousLayers = this.refs.layers;
        const replacements = await deepenGitOrigins(
            [...this._originRoots(), ...this._originRoots([], entries)],
            (hash) => this.readObject(hash),
            (encoded) => this._storeEncoded(encoded)
        );
        if (replacements.size) {
            const replace = (hash) => replacements.get(hash) || hash;
            const deepen = (entry) => ({
                ...entry,
                ...(entry.gitRoot ? { gitRoot: replace(entry.gitRoot) } : {}),
                ...(entry.gitOrigins ? { gitOrigins: entry.gitOrigins.map(replace) } : {}),
                ...(entry.gitRefs ? { gitRefs: entry.gitRefs.map(replace) } : {})
            });
            this.refs.layers = Object.fromEntries(Object.entries(previousLayers).map(([key, layer]) => [key, deepen(layer)]));
            for (const [i, entry] of incoming.entries()) incoming[i] = deepen(entry);
        }
        const previousRetain = this._retain;
        const previousShallow = this.refs.shallow;
        this.refs.incoming = incoming;
        // A shortened backup stops at an ancestor it deliberately left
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
            this.refs.layers = previousLayers;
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

    discardIncoming(head, importId, branch) {
        return this._queueRefMutation(async () => {
            const selected = this.refs.incoming.find((entry) => entry.head === head
                && (branch === undefined || entry.branch === branch)
                && (!importId || entry.importId === importId));
            if (!selected) return false;
            const incoming = this.refs.incoming.filter((entry) => branch === undefined
                ? entry.head !== head || entry.importId !== selected.importId
                : entry !== selected);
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

    // --- Git repositories ---------------------------------------------------

    /**
     * All branches as a zipped Git repository: `{ bytes, filename, summary,
     * remember }`. Call `remember()` when it is actually saved, so the next one
     * continues it.
     *
     * `currentOnly` leaves out everything but the latest recorded version. It
     * is still that version, with its id and signature, so Grid recognizes it
     * and can merge changes made to it elsewhere. As a Git commit it has no
     * parents, so it cannot continue any other backup.
     */
    async exportRepository(layerId, { label = '', currentOnly = false, lfs = false, ...options } = {}) {
        const refs = this.getLayerRefs(layerId);
        if (!refs?.head) throw new Error('There is no recorded history to back up');
        const storage = this._storage();
        const current = currentOnly ? await this.readCommit(refs.head) : null;
        const savedFormat = !currentOnly && this.refs.layers[layerId].gitFormat;
        if (savedFormat && options.objectFormat && options.objectFormat !== savedFormat) {
            throw new Error('Cannot combine SHA-1 and SHA-256 Git histories');
        }
        if (savedFormat) options.objectFormat = savedFormat;
        const prepared = currentOnly ? null : await this._readBackups();
        const { log, ...result } = await exportHistoryToGit({
            // A copy that stands alone has nothing to continue.
            backups: prepared,
            mergeBase: (ours, theirs) => this.findMergeBase(ours, theirs),
            gitOrigins: currentOnly ? [] : this.refs.layers[layerId].gitOrigins,
            branches: currentOnly ? { [refs.branch || DEFAULT_BRANCH]: refs.head } : refs.branches,
            gitRefs: currentOnly ? [] : this.refs.layers[layerId].gitRefs,
            detached: !currentOnly && refs.detached,
            head: refs.branch || (currentOnly ? DEFAULT_BRANCH : refs.head),
            shallow: new Set([...(this.refs.shallow || []), ...(current?.parents || [])]),
            readCommit: (hash) => currentOnly ? this.readObject(hash) : this._timelineCommit(hash),
            readObject: (hash) => this.readObject(hash),
            readTreeParts: (hash) => this._readTreeParts(hash),
            dependencies: (record) => dependenciesOf(this.provider, [record]),
            getSignature: (hash) => this.getCommitSignature(hash),
            loadAsset: async (hash) => {
                try {
                    const blob = await storage?.loadBlob?.(hash);
                    return blob ? new Uint8Array(await blob.arrayBuffer()) : null;
                } catch {
                    return null;
                }
            }
        }, { ...options, label, kind: this.kind, currentOnly, lfs });
        return {
            ...result,
            remember: (startDownload) => (currentOnly ? Promise.resolve(startDownload?.()) : this._queueRefMutation(async () => {
                const layer = this.refs.layers[layerId];
                if (!layer || layer.id !== refs.id) throw new Error('This history changed. Prepare the backup again');
                const format = result.summary.objectFormat;
                if (layer.gitFormat && layer.gitFormat !== format) throw new Error('The Git object format changed');
                if (!layer.gitFormat && !layer.gitOrigins?.length) {
                    await this._mutateRefs(layerId, entry => ({ ...entry, gitFormat: format }));
                }
                return this._rememberBackup(log, { prepared, startDownload });
            })),
            summary: {
                ...result.summary,
                checkpoints: refs.checkpoints.length,
                ...(currentOnly ? { currentOnly: true, message: current?.message || '' } : {})
            }
        };
    }

    _backupsFilename() {
        return this.filename().replace(/\.json$/, '_backups.json');
    }

    async _readBackups() {
        const { ok, content } = await this._storage().readFileResult(this._backupsFilename());
        if (!ok) throw new Error('Could not read what earlier backups held. Try again');
        return new HistoryBackups(content, (hash) => this.readCommit(hash));
    }

    async _rememberBackup(log, options) {
        if (!log.assets.size) return options?.startDownload?.();
        this._assertOpen();
        const backups = await this._readBackups();
        if (options?.prepared) {
            // Other windows may have saved a backup during the preview.
            // Never replace their decisions with stale Git object identities.
            const earlier = options.prepared.document().assets;
            const latest = backups.document().assets;
            for (const asset of log.assets.keys()) {
                if (JSON.stringify(earlier[asset]) !== JSON.stringify(latest[asset])) {
                    throw new Error('A backup changed the attachment history. Prepare the backup again');
                }
            }
        }
        const previous = options?.startDownload && backups.document();
        await backups.merge(log, options);
        const storage = this._storage();
        const filename = this._backupsFilename();
        const persist = async document => {
            const result = await storage.saveFile(filename, document);
            if (!result || result.error || result.success === false) {
                throw new Error(result?.error || 'Could not save backup decisions');
            }
        };
        await persist(backups.document());
        if (!options?.startDownload) return;
        // Hold the write queue until the browser starts the download or the
        // old decisions are restored. A later export must not race rollback.
        let started = false;
        try {
            started = options.startDownload();
            return started;
        } finally {
            if (!started) await persist(previous);
        }
    }

    // A publication receipt links two immutable IDs without rewriting either
    // graph. Follow the selected branch, never an unrelated fetched tip.
    async svnBase(layerId, head = this.getLayerRefs(layerId)?.head) {
        const layer = this.refs.layers[layerId];
        const receipts = [layer?.svnPublished, ...(layer?.svnReceipts || [])];
        const seen = new Set();
        while (head && !seen.has(head)) {
            seen.add(head);
            const receipt = receipts.find(item => item?.local === head);
            if (receipt) return { ...receipt, base: head };
            const commit = await this.readCommit(head);
            if (!commit) throw new Error('The local history is incomplete.');
            if (commit.source?.type === 'svn') return { ...commit.source, base: head };
            if (commit.parents?.[1]) {
                const incoming = await this.readCommit(commit.parents[1]);
                if (incoming?.source?.type === 'svn') return { ...incoming.source, base: incoming.hash };
            }
            head = commit.parents?.[0];
        }
        return null;
    }

    async svnMergeBase(layerId, ours, incoming) {
        const accepted = await this.svnBase(layerId, ours);
        if (!accepted) return null;
        const seen = new Set();
        while (incoming && !seen.has(incoming)) {
            seen.add(incoming);
            if (incoming === (accepted.remote || accepted.base)) return incoming;
            const commit = await this.readCommit(incoming);
            const source = commit?.source;
            if (source?.type !== 'svn' || source.uuid !== accepted.uuid) return null;
            if (accepted.snapshot && source.revision === accepted.revision && source.path === accepted.path
                && commit.tree === (await this.readCommit(accepted.base))?.tree) return incoming;
            incoming = commit.parents?.[0];
        }
        return null;
    }

    async svnStatus(layerId) {
        const head = this.getLayerRefs(layerId)?.head;
        const accepted = await this.svnBase(layerId, head);
        if (!accepted) throw new Error('Open an SVN project first.');
        const { uuid, path, revision, base } = accepted;
        const tag = this.refs.extra?.svnPaths?.some(item =>
            item.uuid === uuid && item.path === path && item.role === 'tag');
        const pending = this.listIncoming().filter(item => item.svn?.uuid === uuid && item.svn.path === path);
        return { head, uuid, path, revision, tag, unpublished: base !== head, pending: pending.length };
    }

    async publishSvn(layerId, url, message, { current, desktop = globalThis.gridDesktop, signal, choose } = {}) {
        const tip = this.getLayerRefs(layerId)?.head;
        let accepted;
        const assertCurrent = () => {
            if (accepted && this.refs.extra?.svnPaths?.some(item =>
                item.uuid === accepted.uuid && item.path === accepted.path && item.role === 'tag')) {
                throw new Error('This SVN path is configured as a read-only tag.');
            }
            if (!tip || !this.writable || signal?.aborted || !current?.() || this.getLayerRefs(layerId)?.head !== tip) {
                throw new Error('The version or publish permission changed. Review the change again.');
            }
        };
        assertCurrent();
        accepted = await this.svnBase(layerId, tip);
        assertCurrent();
        if (!accepted) throw new Error('Open an SVN project before publishing.');
        if (accepted.base === tip) throw new Error('Record a new Grid version before publishing.');
        // Walk the selected line only. A reviewed merge may accept its second
        // parent as the SVN base. Never enumerate the other branch's commits.
        const queue = [];
        for (let id = tip; id !== accepted.base;) {
            const commit = id && await this.readCommit(id);
            if (!commit || queue.length >= 512) throw new Error('Incomplete or oversized SVN publication queue.');
            queue.push({ id, message: commit.message });
            id = commit.parents.includes(accepted.base) ? accepted.base : commit.parents[0];
        }
        queue.reverse();
        const mode = queue.length > 1 && choose ? await choose(queue) : 'next';
        if (!mode) return null;
        assertCurrent();
        const commits = queue.slice(0, mode === 'group' ? queue.length : 1).map(item => item.id);
        const head = commits.at(-1);
        const local = await this.materialize(head);
        const before = await this.materialize(accepted.base);
        if (!before || !local) throw new Error('Incomplete SVN publication history.');
        const assets = [];
        for (const hash of collectAssetHashes(local.snapshot)) {
            const blob = await this._storage()?.loadBlob?.(hash);
            if (!blob) throw new Error('A referenced attachment is unavailable. Download it before publishing.');
            assets.push({ hash, bytes: new Uint8Array(await blob.arrayBuffer()) });
        }
        const project = value => ({ ...value.snapshot, layerInfo: value.layerInfo });
        const { uuid, path, revision } = accepted;
        assertCurrent();
        const prepared = await desktop.prepareSvnPublish({ url, message, head, commits, uuid, path, revision,
            kind: this.kind, before: project(before), after: project(local), assets });
        if (!prepared) return null;
        try {
            assertCurrent();
            const result = await desktop.finishSvnPublish(prepared.token);
            if (!result) return null;
            const read = await prepareSvnImport(result.history, this.kind);
            const source = read.source;
            if (source.uuid !== uuid || source.path !== path || source.revision !== result.revision) {
                throw new Error('SVN publication needs reconciliation.');
            }
            const receipt = { uuid, path, revision: result.revision, operation: result.operation,
                local: head, commits, remaining: queue.length - commits.length, remote: read.head };
            await this._queueRefMutation(async () => {
                assertCurrent();
                await this._mutateRefs(layerId, entry => ({ ...entry, svnPublished: receipt,
                    svnReceipts: [entry.svnPublished, ...(entry.svnReceipts || [])].filter(Boolean).slice(0, 127)
                }));
            });
            return receipt;
        } finally {
            await desktop.cancelSvnPublish(prepared.token).catch(() => {});
        }
    }


    // Source cursors describe the last approved read. Only ordinary incoming
    // refs and installed histories keep content alive, never a stale cursor.
    async importSvn(input, options = {}) {
        const { signal, review } = options;
        const read = await prepareSvnImport(input, this.kind, options);
        signal?.throwIfAborted();
        const { source, commits, head, label, missingAssets } = read;
        if (review && !await review({ source, versions: commits.length, objects: read.objectNames,
            missingAssets: missingAssets.length, externals: read.externals })) return null;
        return this._queueRefMutation(async () => {
            signal?.throwIfAborted();
            const old = this.refs.extra;
            const sources = old.svnSources ?? [];
            if (!Array.isArray(sources)) throw new Error('Cannot read the SVN source index');
            const same = item => item.uuid === source.uuid && item.path === source.path && item.snapshot === source.snapshot;
            const last = sources.find(same);
            if (last && last.peg > source.peg) throw new Error('An SVN read has already advanced past this revision.');
            // Losing visibility into old revisions must not silently
            // manufacture a divergent history on the next pull. A path
            // created again after deletion starts a separate lineage.
            if (last && !source.snapshot && !commits.includes(last.head)
                && input.versions[0].revision <= last.revision) {
                throw new Error('SVN history changed at a previously read revision. Check access before retrying.');
            }
            const pending = this.refs.incoming.find(entry => entry.svn && entry.head === head);
            const published = Object.values(this.refs.layers).some(entry =>
                [entry.svnPublished, ...(entry.svnReceipts || [])].some(item =>
                    item?.remote === head && this._retain.has(item.local)));
            const unchanged = !pending && (published || (this._retain.has(head) && last?.head === head));
            if (!pending && !unchanged && this.refs.incoming.length >= INCOMING_LIMIT) {
                throw new Error('Review or discard pending history before importing more.');
            }
            const importId = pending?.importId || newHistoryId();
            for (const [hash, text] of read.objects) {
                signal?.throwIfAborted();
                await this._storeEncoded({ hash, text, value: JSON.parse(text) });
            }
            for (const [hash, data] of read.assets) {
                signal?.throwIfAborted();
                if (!await this._storeAssetBytes({ hash, data })) missingAssets.push(hash);
            }
            signal?.throwIfAborted();
            const paths = old.svnPaths || [];
            const svnPaths = ['branch', 'tag'].includes(input.role)
                ? [{ uuid: source.uuid, path: source.path, role: input.role },
                    ...paths.filter(item => item.uuid !== source.uuid || item.path !== source.path)]
                : paths;
            this.refs.extra = { ...old, svnPaths, svnSources: [{ ...source, head }, ...sources.filter(item => !same(item))].slice(0, 128) };
            try {
                if (pending || unchanged) await this._persistRefs();
                else await this._recordIncomingNow([{ head, importId, branch: DEFAULT_BRANCH, label,
                    svn: source, importedAt: Date.now(), commits }]);
            } catch (error) {
                this.refs.extra = old;
                throw error;
            }
            return { source, commits, head, label, importId, missingAssets, unsigned: commits.length, unchanged,
                branches: [{ branch: DEFAULT_BRANCH, hash: head }] };
        });
    }


    /**
     * Read a zipped Git repository and list its branches for review.
     *
     * Nothing is applied. Versions whose bytes match what Grid recorded keep
     * their hash, and their author only when the signature checks out; others
     * are new versions without one.
     */
    async importRepository(bytes, { base, signal, onProgress, review } = {}) {
        const read = await importHistoryFromGit(bytes, {
            base, signal, onProgress,
            kind: this.kind,
            validateSnapshot: this.provider.validateSnapshot,
            verifySignature: (hash, signature, author) => (
                this.verifyCommitSignature(hash, signature, author)
            )
        });
        signal?.throwIfAborted();
        if (review && !await review({
            objectFormat: read.objectFormat, bundle: read.bundle, branches: read.heads.length,
            versions: read.commits.size, missingAssets: read.missingAssets.length, skipped: read.skipped.length,
            missingLfs: read.missingLfs.length, lfsPointers: read.lfsPointers,
            shallow: read.shallowGit, detached: read.detached, partial: read.partial
        })) return null;
        const importId = newHistoryId();
        return await this._queueRefMutation(async () => {
            signal?.throwIfAborted();
            if (this.refs.incoming.length + read.heads.length > INCOMING_LIMIT) {
                throw new Error('The review queue is full. Review or discard pending imports before opening another backup');
            }
            for (const [hash, text] of read.objects) {
                await this._storeEncoded({ hash, text, value: JSON.parse(text) });
            }
            for (const [hash, data] of read.gitData) {
                if (!await this._storeAssetBytes({ hash, data })) {
                    throw new Error('Could not store the complete Git history');
                }
            }
            for (const [hash, asset] of read.assets) {
                if (!read.gitData.has(hash) && !await this._storeAssetBytes({ hash, data: asset })) read.missingAssets.push(hash);
            }
            signal?.throwIfAborted();
            const added = [];
            for (const [hash, signature] of read.signatures) {
                if (this._signatures.has(hash)) continue;
                this._signatures.set(hash, signature);
                added.push(hash);
            }
            // What a newer version uses cannot be worked out here, so all of its
            // files are kept.
            if (read.newer) this._retain = new Set([...this._retain, ...read.assets.keys()]);
            try {
                await this._recordIncomingNow(read.heads.map(({ hash, branch }) => ({
                    head: hash,
                    gitRoot: read.gitRoots.get(branch),
                    gitRefs: read.gitRefs,
                    detached: read.detached && branch === null,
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
            // A shortened copy is not what a full backup here continues.
            if (!read.boundaries.some((hash) => this._retain.has(hash))) {
                try {
                    await this._rememberBackup(read.log, { opened: true });
                } catch (error) {
                    console.warn('[Spaces] A later backup may not continue the one opened:', error);
                }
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
                preservesGit: !!read.gitRoots.size,
                detached: read.detached,
                tags: read.tags || 0,
                notes: read.notes || 0,
                remotes: read.remotes || 0,
                partial: read.partial,
                objectFormat: read.objectFormat,
                bundle: read.bundle,
                changedAssets: read.changedAssets,
                lfsPointers: read.lfsPointers,
                missingLfs: read.missingLfs,
                shallowGit: read.shallowGit,
                symlinks: read.symlinks || 0,
                submodules: read.submodules || [],
                historyIncluded: read.historyIncluded
            };
        });
    }

    // Bytes go through the ordinary blob upload, which verifies them against
    // the hash they claim. A backup cannot introduce bytes that lie about what
    // they are.
    async _storeAssetBytes(asset) {
        const storage = this._storage();
        if (!storage?.saveBlob) return false;
        try {
            if (await storage.hasBlob?.(asset.hash)) return true;
            const saved = await storage.saveBlob(
                asset.hash,
                new Blob([asset.data], { type: 'application/octet-stream' }),
                { name: asset.hash }
            );
            return saved !== false;
        } catch (error) {
            console.warn(`[Spaces] Could not store imported asset ${asset.hash}:`, error);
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

    restoreHistory(layerId, saved) {
        const entry = saved?.entry && this._normalizeLayerEntry(saved.entry);
        if (!entry) return Promise.resolve(false);
        return this._enqueueWrite(async () => {
            if (this.normalizeKey(layerId) === null) throw new Error('Malformed history key');
            if (!this.loaded && !this.unreadable) await this.load();
            // Still here when the delete could not remove it.
            if (this._isSameEntry(layerId, entry)) return true;
            this._assertWritable();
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
        const roots = this._originRoots(entries, incoming);
        const links = gitAncestry(await readGitOrigins(roots, (hash) => this.readObject(hash), retain));
        const pending = [];
        for (const entry of entries) {
            if (isHistoryHash(entry?.head)) pending.push(entry.head);
            for (const hash of Object.values(entry?.branches || {})) {
                if (isHistoryHash(hash)) pending.push(hash);
            }
            for (const checkpoint of entry?.checkpoints || []) pending.push(checkpoint.commit);
        }

        // An imported proposal is a ref too: without this, blob GC would
        // collect an import the moment it landed and before it was reviewed.
        for (const entry of incoming) {
            if (isHistoryHash(entry?.head)) pending.push(entry.head);
        }

        // Ancestors an imported shortened backup stopped at. They were never
        // received, so reading them is expected to fail — that is not the
        // corruption the walk otherwise refuses to work around.
        const shallow = new Set(this.refs.shallow || []);

        const visited = new Set();
        while (pending.length > 0) {
            const commitHash = pending.pop();
            if (visited.has(commitHash) || shallow.has(commitHash)) continue;
            visited.add(commitHash);

            const commit = await this._timelineCommit(commitHash, links);
            if (!commit || !isHistoryHash(commit.tree)) {
                throw new Error(`Layer history object ${commitHash} is missing or unreadable`);
            }
            retain.add(commitHash);
            retain.add(commit.tree);

            const { tree, groups, missing } = await this._readTreeParts(commit.tree);
            // A newer build wrote this one, so what it reaches is unknown here.
            // Everything already kept stays kept.
            const keepAll = () => {
                for (const hash of this._retain) retain.add(hash);
            };
            if (missing.length || this._missingCommitFeatures(commit).length) keepAll();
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
                if (missingHistoryFeatures(object).length) keepAll();
                collectAssetHashes(object, retain);
            }

            for (const parent of Array.isArray(commit.parents) ? commit.parents : []) {
                if (isHistoryHash(parent)) pending.push(parent);
            }
        }
        return retain;
    }
}

export { DEFAULT_BRANCH as LAYER_HISTORY_DEFAULT_BRANCH };
