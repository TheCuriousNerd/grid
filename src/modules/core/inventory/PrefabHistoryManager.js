import { isZipFile } from '../spaces/HistoryGit.js';
import { PACKAGE_MAX_BYTES } from '../spaces/LayerHistoryPackage.js';
import { LayerHistoryStore } from '../spaces/LayerHistoryStore.js';
import { normalizeAnyPrefab } from './ObjectTemplateManager.js';
import { recordPrefabRevision } from './PrefabLinks.js';
import {
    PREFAB_HISTORY_FILE_PREFIX,
    diffPrefabDefinitions,
    mergeVariantOverrides,
    prefabFromHistoryRecord,
    prefabHistoryRecord
} from './PrefabHistory.js';

/**
 * Commit history for Prefab definitions.
 *
 * Reuses the layer-history object store wholesale — same blobs, refs,
 * retention, per-commit author signatures, packaging, and three-way merge —
 * keyed by definition id instead of layer id. What is Prefab-specific lives in
 * PrefabHistory.js and in the operations below.
 *
 * The twenty-snapshot ring on each definition keeps being written by
 * ObjectTemplateManager. It is the rollback-compatible projection: a build that
 * predates this file still finds the history it knows how to read, exactly like
 * the dual `templates`/`prefabs` payload. This history is the durable one.
 */
export class PrefabHistoryManager {
    constructor(grid, templateManager) {
        this.grid = grid;
        this.templates = templateManager;
        this.store = new LayerHistoryStore(grid, {
            filePrefix: PREFAB_HISTORY_FILE_PREFIX,
            keyKind: 'id'
        });
    }

    async init(previousState = null) {
        if (!this.store.adoptState(previousState?.prefabHistory)) await this.store.load();
    }

    captureState() {
        return { prefabHistory: this.store.captureState() };
    }

    get loaded() {
        return this.store.loaded;
    }

    get unreadable() {
        return this.store.unreadable;
    }

    collectHashes(into = new Set()) {
        for (const hash of this.store.retainedHashes()) into.add(hash);
        return into;
    }

    _currentPublicKey() {
        return this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey || null;
    }

    /**
     * Record the definition's current state.
     *
     * Called after each revision the ring records, so the two stay in step. A
     * failure here is logged rather than thrown: history is additive, and
     * losing a commit must never fail the edit that produced it.
     */
    async record(definition, message = '') {
        if (!definition?.id) return null;
        try {
            const record = prefabHistoryRecord(definition);
            return await this.store.commit({
                layerId: definition.id,
                snapshot: { version: 1, components: [], entities: [record] },
                layerInfo: { name: definition.name || null, spaceId: null },
                authorPublicKey: definition.authorPublicKey || this._currentPublicKey(),
                message,
                worldRevision: definition.revision || 1
            });
        } catch (error) {
            console.warn(`[Prefabs] Could not record history for ${definition.id}:`, error);
            return null;
        }
    }

    getRefs(definitionId) {
        return this.store.getLayerRefs(definitionId);
    }

    listCommits(definitionId, options = {}) {
        return this.store.listCommits(definitionId, options);
    }

    readCommit(commitHash) {
        return this.store.readCommit(commitHash);
    }

    drop(definitionId) {
        return this.store.dropLayer(definitionId);
    }

    // What Trash keeps with a deleted Prefab, and puts back with it.
    capture(definitionId) {
        return this.store.captureHistory(definitionId);
    }

    matches(definitionId, saved) {
        return this.store.matchesHistory(definitionId, saved);
    }

    restore(definitionId, saved) {
        return this.store.restoreHistory(definitionId, saved);
    }

    listIncoming() {
        return this.store.listIncoming();
    }

    discardIncoming(head) {
        return this.store.discardIncoming(head);
    }

    /** The definition snapshot a commit recorded. */
    async definitionAt(commitHash) {
        const materialized = await this.store.materialize(commitHash);
        const record = materialized?.snapshot?.entities?.[0];
        return prefabFromHistoryRecord(record);
    }

    async diffCommit(commitHash, baseHash = undefined) {
        const commit = await this.store.readCommit(commitHash);
        if (!commit) return null;
        const after = await this.definitionAt(commitHash);
        const parentHash = baseHash === undefined
            ? (Array.isArray(commit.parents) ? commit.parents[0] : null)
            : baseHash;
        const before = parentHash ? await this.definitionAt(parentHash) : null;
        return { commit: commitHash, base: parentHash || null, ...diffPrefabDefinitions(before, after) };
    }

    /**
     * What an out-of-date linked instance would receive.
     *
     * Reconciling already knows how to apply the change; showing it first is
     * what turns "this instance is stale" into a decision. Revisions are
     * resolved through history, so the answer survives past the ring's twenty.
     */
    async diffRevisions(definitionId, fromRevision, toRevision = null) {
        const commits = await this.listCommits(definitionId, { limit: 500 });
        const at = (revision) => commits.find((commit) => commit.worldRevision === revision);
        const from = at(fromRevision);
        if (!from) return null;
        const to = toRevision === null ? commits[0] : at(toRevision);
        if (!to) return null;
        const before = await this.definitionAt(from.hash);
        const after = await this.definitionAt(to.hash);
        return {
            from: { revision: fromRevision, commit: from.hash },
            to: { revision: to.worldRevision, commit: to.hash },
            ...diffPrefabDefinitions(before, after)
        };
    }

    /**
     * What reconciling a linked instance would bring it.
     *
     * Reconciling already knows how to apply the change; showing it first is
     * what turns "this instance is out of date" into a decision the person
     * placing it can make — a pull, rather than a surprise.
     */
    async pullDiff(instanceOrEntityId) {
        const status = this.templates?.inspectInstance?.(instanceOrEntityId);
        if (!status) return null;
        if (status.instanceRevision === status.definitionRevision) {
            return { ok: true, upToDate: true, ...status, nodes: [], meta: [] };
        }
        const diff = await this.diffRevisions(
            status.definitionId, status.instanceRevision, status.definitionRevision
        );
        if (!diff) return { ok: false, reason: 'revision-not-recorded', ...status };
        return { ok: true, upToDate: false, ...status, ...diff };
    }

    /**
     * Restore a definition to how a commit recorded it.
     *
     * Forward-moving, like a layer revert: the restored state becomes a new
     * revision on top of the current one, so nothing recorded is rewritten and
     * linked instances reconcile through their ordinary path.
     */
    async revert(definitionId, commitHash) {
        const definition = this.templates?.get?.(definitionId);
        if (!definition) throw new Error('That Prefab is no longer available');
        const restored = await this.definitionAt(commitHash);
        if (!restored) throw new Error('That revision is missing or unreadable');
        return await this._replaceDefinition(
            definition,
            restored,
            `Reverted to ${commitHash.slice(0, 8)}`
        );
    }

    /**
     * Update a variant from its base — a real three-way merge rather than
     * re-creating the variant by hand.
     *
     * The base is pinned at `variant.baseRevision`, which is precisely a merge
     * base, so the three sides are (base at that revision, base now, the
     * variant). Conflicts are reported per node and never resolved silently.
     */
    async mergeFromBase(definitionId, { resolutions = {} } = {}) {
        const variant = this.templates?.get?.(definitionId);
        if (!variant?.variant) return { ok: false, reason: 'not-a-variant' };
        const base = this.templates?.get?.(variant.variant.baseDefinitionId);
        if (!base) return { ok: false, reason: 'missing-base' };
        if (base.revision === variant.variant.baseRevision) {
            return { ok: false, reason: 'already-current' };
        }

        const baseAtFork = await this._definitionAtRevision(
            base.id, variant.variant.baseRevision
        );
        if (!baseAtFork) return { ok: false, reason: 'missing-base-revision' };

        // A variant's content is its overrides, not its own nodes, so the merge
        // is over those rather than over a node graph it does not have.
        const merged = mergeVariantOverrides(baseAtFork, base, variant, resolutions);
        if (!merged.ok) {
            return {
                ok: false,
                reason: 'conflicts',
                conflicts: merged.conflicts,
                names: merged.names
            };
        }

        const applied = await this._replaceDefinition(
            variant,
            merged.definition,
            `Merged base revision ${base.revision}`
        );
        return applied
            ? {
                ok: true,
                baseRevision: base.revision,
                droppedOverrides: (variant.variant.overrides || []).length
                    - merged.definition.variant.overrides.length
            }
            : { ok: false, reason: 'invalid-merge' };
    }

    // A definition at a revision, preferring durable history and falling back
    // to the ring for revisions recorded before this history existed.
    async _definitionAtRevision(definitionId, revision) {
        const commits = await this.listCommits(definitionId, { limit: 500 });
        const match = commits.find((commit) => commit.worldRevision === revision);
        if (match) {
            const stored = await this.definitionAt(match.hash);
            if (stored) return stored;
        }
        const definition = this.templates?.get?.(definitionId);
        if (definition?.revision === revision) return definition;
        return definition?.revisionHistory
            ?.find?.((entry) => entry?.revision === revision)?.snapshot || null;
    }

    // --- publish and pull ---------------------------------------------------

    async exportPackage(definitionId, { baseCommit = null } = {}) {
        const refs = this.getRefs(definitionId);
        if (!refs?.head) throw new Error('This Prefab has no recorded history to publish');
        const definition = this.templates?.get?.(definitionId);
        // The version-1 shape has no author field, so a receiver could not tell
        // an imported Prefab from one of their own and the authority check
        // would treat it as theirs. Revising a Prefab promotes it.
        if (definition && definition.version !== 2) {
            throw new Error('Revise this Prefab before publishing it, so it carries an author');
        }
        return await this.store.exportPackage({
            layerId: definitionId,
            head: refs.head,
            baseCommit,
            label: definition?.name || definitionId,
            ownerPublicKey: definition?.authorPublicKey || this._currentPublicKey()
        });
    }

    /** The Prefab's history as a zipped Git repository, with a summary. */
    async exportRepository(definitionId, { currentOnly = false } = {}) {
        const definition = this.templates?.get?.(definitionId);
        return await this.store.exportRepository(definitionId, {
            currentOnly,
            label: definition?.name || definitionId
        });
    }

    /** Read a `.grid-history` file or a zipped Git repository for review. */
    async importFile(file) {
        if (!await isZipFile(file)) {
            if (!(file?.size <= PACKAGE_MAX_BYTES)) throw new Error('This file is too large to read');
            let parsed;
            try {
                parsed = JSON.parse(await file.text());
            } catch {
                throw new Error('This file is not a Prefab backup');
            }
            return await this.importPackage(parsed);
        }
        const result = await this.store.importRepository(new Uint8Array(await file.arrayBuffer()));
        this.grid.modules.emit('prefabs:history-imported', {
            head: result.head,
            commits: result.commits.length,
            missingAssets: result.missingAssets.length
        });
        return result;
    }

    async importPackage(rawPackage) {
        const result = await this.store.importPackage(rawPackage);
        await this.store.recordIncoming({
            head: result.head,
            label: result.manifest.label,
            importedAt: Date.now(),
            sourceOwnerPublicKey: result.manifest.sourceOwnerPublicKey,
            sourceLayerId: null,
            boundaries: result.boundaries,
            commits: result.commits
        });
        this.grid.modules.emit('prefabs:history-imported', {
            head: result.head,
            commits: result.commits.length,
            missingAssets: result.missingAssets.length
        });
        return result;
    }

    /**
     * Adopt an imported Prefab into this profile's library.
     *
     * The copy keeps upstream lineage and stays read-only against it — the
     * ordinary authority check already refuses to edit a definition authored by
     * someone else, and "make an editable copy" is a fork that keeps the
     * lineage so later upstream revisions can still be merged in.
     */
    async adoptImported(commitHash, { editable = false, name = '' } = {}) {
        const stored = await this.definitionAt(commitHash);
        if (!stored) throw new Error('That published Prefab is missing or unreadable');
        const commit = await this.readCommit(commitHash);
        // Someone else's Prefab stays theirs only when a signature proves it
        // and the definition can say so; the version-1 shape has no author
        // field. Otherwise it becomes a copy of ours.
        const author = commit?.authorPublicKey || stored.authorPublicKey;
        if (author !== this._currentPublicKey()
            && (stored.version !== 2 || !this.store.getCommitSignature(commitHash))) {
            editable = true;
        }

        const existing = this.templates?.get?.(stored.id);
        if (existing && !editable) return { ok: false, reason: 'already-present', definitionId: stored.id };

        const definition = {
            ...stored,
            name: String(name || '').trim() || stored.name,
            revision: editable ? 1 : stored.revision || 1,
            revisionHistory: [],
            createdAt: Date.now(),
            updatedAt: Date.now()
        };
        if (editable) {
            // An editable copy is a fork: a new id, and this profile's key, so
            // the authority check treats it as ours.
            definition.id = globalThis.crypto?.randomUUID?.() || `prefab-${Date.now()}`;
            definition.authorPublicKey = this._currentPublicKey();
        } else {
            definition.authorPublicKey = author;
        }

        const normalized = normalizeAnyPrefab(definition);
        if (!normalized) return { ok: false, reason: 'invalid-definition' };

        this.templates.templates.push(normalized);
        await this.templates._changed();
        const upstream = {
            ownerPublicKey: commit?.authorPublicKey || null,
            layerId: null,
            commit: commitHash
        };
        if (editable) {
            // A fork carries a different id and a different author, so the
            // published commit does not describe it. Adopting that commit as
            // this Prefab's head would present someone else's history as the
            // fork's own — and reverting to it would restore their definition
            // over ours. It gets its own root, with the lineage recorded beside
            // it so upstream revisions can still be merged in.
            await this.record(normalized, `Copied from ${commitHash.slice(0, 8)}`);
            await this.store.setLineage(normalized.id, { upstream });
        } else {
            await this.store.adoptHistory(normalized.id, { commit: commitHash, upstream });
        }

        this.grid.modules.emit('prefabs:changed', {});
        return { ok: true, definitionId: normalized.id, editable };
    }

    // Replace a live definition's content, keeping its identity and moving its
    // revision forward, then let instances reconcile through the normal path.
    // Normalization is the gate: a merged graph that is no longer a legal
    // Prefab is rejected here rather than stored. Both the version-1 legacy
    // shape and the version-2 graph are accepted, because a library holds both.
    async _replaceDefinition(definition, next, message) {
        const index = this.templates.templates.indexOf(definition);
        if (index < 0) return false;

        // Linked copies, variants and mounts still name the outgoing revision,
        // and resolve it from the ring.
        const outgoing = { ...definition };
        recordPrefabRevision(outgoing);
        // A lone object's first version predates the graph its linked copies need.
        const content = definition.version === 2
            ? this.templates._promoteLegacyDefinition(next)
            : next;
        const replacement = normalizeAnyPrefab({
            ...content,
            id: definition.id,
            authorPublicKey: definition.authorPublicKey,
            revision: outgoing.revision,
            revisionHistory: outgoing.revisionHistory,
            createdAt: definition.createdAt,
            updatedAt: outgoing.updatedAt,
            ...(definition.thumbnail ? { thumbnail: definition.thumbnail } : {})
        });
        if (!replacement) return false;

        this.templates.templates[index] = replacement;
        try {
            // Only a version-2 graph has anything to expand; the legacy shape
            // is a single object and has no nested mounts or variant overrides.
            if (replacement.version === 2) this.templates._expandDefinition(replacement);
        } catch (error) {
            this.templates.templates[index] = definition;
            throw error;
        }

        await this.templates._changed();
        await this.record(replacement, message);
        await this.templates.reconcileDefinitionInstances(replacement.id);
        return true;
    }
}
