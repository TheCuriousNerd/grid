import {
    LAYER_HISTORY_VERSION,
    collectAssetHashes,
    commitObject,
    compareTrees,
    encodeHistoryObject,
    entityObject,
    isHistoryHash,
    treeObject
} from './LayerHistory.js';
import {
    describeSerializedEntity,
    diffEntityObjects,
    diffLayerInfo,
    diffSpaceComponents
} from './LayerHistoryDiff.js';

// Per-identity refs document. Blob bytes are shared by every profile on this
// origin; refs are not.
const REFS_FILE_PREFIX = 'layer_history_';
const REFS_FILE_VERSION = 1;
const DEFAULT_BRANCH = 'main';
const BRANCH_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$/;
const MESSAGE_MAX_LENGTH = 512;
const OBJECT_CACHE_LIMIT = 512;

/**
 * Content-addressed commit DAG for personal layers, stored in the existing blob
 * store.
 *
 *   entity blob = canonical({ id, type, data })
 *   tree blob   = canonical({ layerInfo, components, entities: { id: hash } })
 *   commit blob = canonical({ parents, tree, author, committedAt, message,
 *                             worldRevision, authors })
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
 *   2. The refs document is the retention root. Blob GC harvests `hash` fields
 *      from persisted documents, and nothing else on this machine references a
 *      history object, so the document carries the full reachable closure
 *      (commits, trees, entity blobs, and the assets those entities reference).
 *      Dropping a layer's history recomputes that closure, which is what lets
 *      unreachable objects become collectible again.
 */
export class LayerHistoryStore {
    constructor(grid) {
        this.grid = grid;
        this.refs = this._emptyRefs();
        this.loaded = false;
        // A read that failed is not the same as "no history": GC must veto
        // rather than treat every history object as an orphan.
        this.unreadable = false;
        this._retain = new Set();
        this._writeQueue = Promise.resolve();
        this._objectCache = new Map();
        this._storedObjects = new Set();
    }

    _emptyRefs() {
        return { version: REFS_FILE_VERSION, layers: {} };
    }

    _storage() {
        return this.grid.modules.get('core.storage')?.api || null;
    }

    filename() {
        const key = this.grid.modules.get('core.users')
            ?.api?.getCurrentUser?.()?.publicKey || '';
        const safe = key.replace(/[^a-zA-Z0-9]/g, '').slice(0, 16) || 'default';
        return `${REFS_FILE_PREFIX}${safe}.json`;
    }

    // Live state carried across a core.spaces hot reload: re-reading the
    // document would be correct but would also race a commit in flight.
    captureState() {
        return {
            refs: this.refs,
            loaded: this.loaded,
            unreadable: this.unreadable,
            retain: this._retain,
            storedObjects: this._storedObjects
        };
    }

    adoptState(state) {
        if (!state || typeof state !== 'object') return false;
        this.refs = this._normalizeRefs(state.refs);
        this.loaded = state.loaded === true;
        this.unreadable = state.unreadable === true;
        this._retain = state.retain instanceof Set ? new Set(state.retain) : new Set();
        this._storedObjects = state.storedObjects instanceof Set
            ? new Set(state.storedObjects)
            : new Set();
        return true;
    }

    async load() {
        const storage = this._storage();
        if (!storage?.readFile) {
            this.loaded = false;
            this.unreadable = true;
            return false;
        }
        try {
            const stored = await storage.readFile(this.filename());
            this.refs = this._normalizeRefs(stored);
            this._retain = new Set(
                (Array.isArray(stored?.retain) ? stored.retain : [])
                    .map((entry) => String(entry?.hash || '').toLowerCase())
                    .filter((hash) => isHistoryHash(hash))
            );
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
        if (!stored || typeof stored !== 'object' || stored.version !== REFS_FILE_VERSION) {
            return refs;
        }
        for (const [rawId, entry] of Object.entries(stored.layers || {})) {
            const layerId = Number(rawId);
            if (!Number.isSafeInteger(layerId) || layerId < 0) continue;
            if (!entry || typeof entry !== 'object') continue;
            const normalized = this._normalizeLayerEntry(entry);
            if (normalized) refs.layers[layerId] = normalized;
        }
        return refs;
    }

    _normalizeLayerEntry(entry) {
        const head = isHistoryHash(entry.head) ? entry.head : null;
        if (!head) return null;

        const branches = {};
        for (const [name, hash] of Object.entries(entry.branches || {})) {
            if (BRANCH_NAME_RE.test(name) && isHistoryHash(hash)) branches[name] = hash;
        }
        // A detached head is represented explicitly rather than inferred, so a
        // reader never has to guess whether `branch` is stale or absent.
        const detached = entry.detached === true || typeof entry.branch !== 'string';
        const branch = detached ? null : entry.branch;
        if (!detached && !BRANCH_NAME_RE.test(branch)) {
            return { head, branch: null, detached: true, branches };
        }
        if (!detached && !branches[branch]) branches[branch] = head;
        return { head, branch, detached, branches };
    }

    getLayerRefs(layerId) {
        const entry = this.refs.layers?.[layerId];
        if (!entry) return null;
        return {
            head: entry.head,
            branch: entry.branch,
            detached: entry.detached === true,
            branches: { ...entry.branches }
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

    // Writes canonical bytes under their own hash. A hash already stored in
    // this session is not re-uploaded, which is what makes an ordinary commit
    // cost one entity blob rather than the whole world.
    async _storeEncoded({ hash, text, value }) {
        if (value !== undefined) this._cacheObject(hash, value);
        if (this._storedObjects.has(hash)) return { hash, written: false };

        const storage = this._storage();
        if (!storage?.saveBlob) throw new Error('Blob storage is unavailable');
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
            this._cacheObject(hash, object);
            if (!this._storedObjects.has(hash)) pendingWrites.push({ text, hash, value: object });
        }
        collectAssetHashes(snapshot?.components ?? [], assetHashes);

        const tree = treeObject({
            layerInfo,
            components: snapshot?.components ?? [],
            entities
        });
        return {
            tree,
            treeEncoded: await encodeHistoryObject(tree),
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
        const run = () => this._commitNow(options);
        const pending = this._writeQueue.then(run, run);
        this._writeQueue = pending.then(() => {}, () => {});
        return pending;
    }

    async _commitNow({
        layerId,
        snapshot,
        layerInfo = null,
        authorPublicKey = null,
        message = '',
        worldRevision = 0,
        authors = {},
        checkpoint = false,
        committedAt = Date.now(),
        allowEmpty = false
    } = {}) {
        if (!Number.isSafeInteger(layerId) || layerId < 0) {
            throw new Error('Layer history is only kept for personal layers');
        }
        if (!this.loaded && !this.unreadable) await this.load();
        if (this.unreadable) {
            throw new Error('Layer history could not be read; refusing to overwrite it');
        }

        const { tree, treeEncoded, entities, assetHashes, pendingWrites } =
            await this.buildTree(snapshot, layerInfo);

        const previous = this.getLayerRefs(layerId);
        const parentCommit = previous?.head ? await this.readObject(previous.head) : null;
        if (!allowEmpty && parentCommit?.tree === treeEncoded.hash) {
            return {
                committed: false,
                reason: 'no-changes',
                head: previous.head,
                tree: treeEncoded.hash
            };
        }

        const commit = commitObject({
            parents: previous?.head ? [previous.head] : [],
            tree: treeEncoded.hash,
            authorPublicKey,
            committedAt,
            message: String(message || '').slice(0, MESSAGE_MAX_LENGTH),
            worldRevision: Number.isSafeInteger(worldRevision) ? worldRevision : 0,
            checkpoint: checkpoint === true,
            authors: this._normalizeAuthors(authors)
        });
        const commitEncoded = await encodeHistoryObject(commit);

        // Every object first, then the ref. A crash between the two leaves
        // unreferenced blobs (collectible) rather than a ref into nothing.
        for (const entry of pendingWrites) await this._storeEncoded(entry);
        await this._storeEncoded({ ...treeEncoded, value: tree });
        await this._storeEncoded({ ...commitEncoded, value: commit });

        const branch = previous?.detached ? null : (previous?.branch || DEFAULT_BRANCH);
        const branches = { ...(previous?.branches || {}) };
        if (branch) branches[branch] = commitEncoded.hash;

        const previousEntry = this.refs.layers[layerId];
        const previousRetain = this._retain;
        this.refs.layers[layerId] = {
            head: commitEncoded.hash,
            branch,
            detached: previous?.detached === true,
            branches
        };
        this._retain = new Set(previousRetain);
        this._retain.add(commitEncoded.hash);
        this._retain.add(treeEncoded.hash);
        for (const hash of Object.values(entities)) this._retain.add(hash);
        for (const hash of assetHashes) this._retain.add(hash);

        try {
            await this._persistRefs();
        } catch (error) {
            if (previousEntry) this.refs.layers[layerId] = previousEntry;
            else delete this.refs.layers[layerId];
            this._retain = previousRetain;
            throw error;
        }

        const parentTree = parentCommit?.tree ? await this.readObject(parentCommit.tree) : null;
        return {
            committed: true,
            hash: commitEncoded.hash,
            commit,
            tree: treeEncoded.hash,
            changes: compareTrees(parentTree, tree)
        };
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
        const storage = this._storage();
        if (!storage?.saveFile) throw new Error('Layer history storage is unavailable');
        const payload = {
            version: REFS_FILE_VERSION,
            historyVersion: LAYER_HISTORY_VERSION,
            layers: this.refs.layers,
            // `{ hash }` records, because blob GC — on this client and on the
            // server, which unions every persisted document before deleting
            // anything — retains exactly the sha256-shaped `hash` fields it
            // finds in stored JSON.
            retain: [...this._retain].sort().map((hash) => ({ hash }))
        };
        const result = await storage.saveFile(this.filename(), payload);
        if (result?.error) throw new Error(result.error);
        this.loaded = true;
        this.unreadable = false;
        return true;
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
            commits.push({ hash, ...commit });
            hash = Array.isArray(commit.parents) ? commit.parents[0] : null;
        }
        return commits;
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
        const tree = await this.readObject(commit.tree);
        if (!tree) return null;
        const parentHash = Array.isArray(commit.parents) ? commit.parents[0] : null;
        const parentCommit = parentHash ? await this.readObject(parentHash) : null;
        const parentTree = parentCommit?.tree ? await this.readObject(parentCommit.tree) : null;
        return compareTrees(parentTree, tree);
    }

    // The stored form of one object at one commit, or null when that commit
    // did not contain it.
    async readEntityAt(commitHash, entityId) {
        const commit = await this.readCommit(commitHash);
        const tree = commit ? await this.readObject(commit.tree) : null;
        const hash = tree?.entities?.[entityId];
        return hash ? await this.readObject(hash) : null;
    }

    /**
     * Semantic diff between two trees: what changed about each object, not
     * which bytes differ. Only the entity blobs whose hashes differ are read,
     * so the cost is proportional to the change, not to the world.
     */
    async diffTrees(baseTree, nextTree) {
        const changes = compareTrees(baseTree, nextTree);
        const objects = [];

        for (const id of changes.added) {
            const after = await this.readObject(nextTree?.entities?.[id]);
            if (!after) continue;
            objects.push({ ...describeSerializedEntity(after), status: 'added', changes: [] });
        }
        for (const id of changes.removed) {
            const before = await this.readObject(baseTree?.entities?.[id]);
            if (!before) continue;
            objects.push({ ...describeSerializedEntity(before), status: 'removed', changes: [] });
        }
        for (const id of changes.changed) {
            const before = await this.readObject(baseTree?.entities?.[id]);
            const after = await this.readObject(nextTree?.entities?.[id]);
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
        const nextTree = await this.readObject(commit.tree);
        if (!nextTree) return null;

        const parentHash = baseHash === undefined
            ? (Array.isArray(commit.parents) ? commit.parents[0] : null)
            : baseHash;
        const parentCommit = parentHash ? await this.readCommit(parentHash) : null;
        const baseTree = parentCommit ? await this.readObject(parentCommit.tree) : null;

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
        const nextTree = await this.readObject(commit.tree);
        if (!nextTree) return null;
        const { tree: liveTree } = await this.buildTree(snapshot, layerInfo);

        return {
            base: null,
            commit: commitHash,
            ...(await this.diffTrees(liveTree, nextTree))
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
        const tree = await this.readObject(commit.tree);
        if (!tree || typeof tree !== 'object') return null;

        const entities = [];
        for (const id of Object.keys(tree.entities || {}).sort()) {
            const object = await this.readObject(tree.entities[id]);
            if (!object || object.id !== id || typeof object.type !== 'string') return null;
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

    // --- retention --------------------------------------------------------

    // Forget one layer's history (layer deletion). Everything only that layer
    // referenced becomes collectible; anything another layer shares stays.
    async dropLayer(layerId) {
        if (!this.refs.layers?.[layerId]) return false;
        const previousEntry = this.refs.layers[layerId];
        const previousRetain = this._retain;
        delete this.refs.layers[layerId];
        try {
            this._retain = await this._collectReachable();
            await this._persistRefs();
        } catch (error) {
            this.refs.layers[layerId] = previousEntry;
            this._retain = previousRetain;
            throw error;
        }
        return true;
    }

    // Full reachability walk: refs -> commits -> trees -> entity blobs ->
    // asset hashes. Fails closed, because a partial answer used as a keep-list
    // would delete live bytes.
    async _collectReachable() {
        const retain = new Set();
        const pending = [];
        for (const entry of Object.values(this.refs.layers || {})) {
            if (isHistoryHash(entry?.head)) pending.push(entry.head);
            for (const hash of Object.values(entry?.branches || {})) {
                if (isHistoryHash(hash)) pending.push(hash);
            }
        }

        const visited = new Set();
        while (pending.length > 0) {
            const commitHash = pending.pop();
            if (visited.has(commitHash)) continue;
            visited.add(commitHash);

            const commit = await this.readObject(commitHash);
            if (!commit || !isHistoryHash(commit.tree)) {
                throw new Error(`Layer history object ${commitHash} is missing or unreadable`);
            }
            retain.add(commitHash);
            retain.add(commit.tree);

            const tree = await this.readObject(commit.tree);
            if (!tree || typeof tree !== 'object') {
                throw new Error(`Layer history tree ${commit.tree} is missing or unreadable`);
            }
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
