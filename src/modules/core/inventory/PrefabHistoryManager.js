import { mergeSvnPrefab } from '../history/SvnMerge.js';
import { isZipFile } from '../history/HistoryGit.js';
import { historyService } from '../history/HistoryService.js';
import { normalizeAnyPrefab, trackOperations } from './ObjectTemplateManager.js';
import { applyPrefabNodePatches, applyPrefabVariant, recordPrefabRevision } from './PrefabLinks.js';
import {
    diffPrefabDefinitions,
    mergeVariantOverrides,
    prefabFromHistoryRecord,
    prefabHistoryRecord
} from './PrefabHistory.js';

/**
 * Commit history for Prefab definitions.
 *
 * Reuses the layer-history object store wholesale — same blobs, refs,
 * retention, per-commit author signatures, backups, and three-way merge —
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
        this.store = historyService.open(grid, 'prefab');
        trackOperations(templateManager, this, [
            'revert', 'mergeFromBase', 'mergeSvn', 'publishSvn', 'importFile', 'adoptImported', 'discardIncoming'
        ]);
    }

    // Everything that changes a Prefab or its history has finished after this,
    // and nothing can start: a replacement can take over the live state.
    async close() {
        await this.templates?.close();
        await this.store.close();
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
    async record(definition, message = '', incomingHead = null, importId) {
        if (!definition?.id) return null;
        try {
            return await this._commitDefinition(definition, message, { incomingHead, importId });
        } catch (error) {
            console.warn(`[Prefabs] Could not record history for ${definition.id}:`, error);
            return null;
        }
    }

    _commitDefinition(definition, message, { incomingHead, importId, initialUpstream }) {
        const record = prefabHistoryRecord(definition);
        return this.store.commit({
            layerId: definition.id,
            snapshot: { version: 1, components: [], entities: [record] },
            layerInfo: { name: definition.name || null, spaceId: null },
            authorPublicKey: definition.authorPublicKey || this._currentPublicKey(),
            message,
            incomingHead, importId, initialUpstream,
            worldRevision: definition.revision || 1
        });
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

    discardIncoming(head, importId) {
        return this.store.discardIncoming(head, importId);
    }

    /** The definition snapshot a commit recorded. */
    async definitionAt(commitHash) {
        const materialized = await this.store.materialize(commitHash);
        if (materialized?.snapshot?.entities?.length !== 1) return null;
        const [record] = materialized.snapshot.entities;
        if (record.id !== record.data?.id) return null;
        return prefabFromHistoryRecord(record);
    }

    async svnStatus(id) {
        const definition = this.templates.get(id);
        const owner = this._currentPublicKey();
        if (!owner || !definition || (definition.authorPublicKey && definition.authorPublicKey !== owner)) {
            throw new Error('Only the Prefab owner can manage SVN.');
        }
        return this.store.svnStatus(id);
    }

    async publishSvn(id, url, message, signal, choose) {
        const original = this.templates.get(id);
        const state = JSON.stringify(original);
        const owner = this._currentPublicKey();
        if (!original || !owner || (original.authorPublicKey && original.authorPublicKey !== owner)) {
            throw new Error('Only the Prefab owner can publish.');
        }
        return this.store.publishSvn(id, url, message, { signal, choose, current: () =>
            this._currentPublicKey() === owner && this.templates.get(id) === original && JSON.stringify(original) === state });
    }

    async mergeSvn(id, incoming, importId, { assertCurrent, review, approve }) {
        const head = this.getRefs(id)?.head;
        const owner = this._currentPublicKey();
        const definition = this.templates.get(id);
        const local = JSON.stringify(definition);
        const guard = () => {
            assertCurrent();
            if (!owner || owner !== this._currentPublicKey() || this.getRefs(id)?.head !== head
                || this.templates.get(id) !== definition || JSON.stringify(definition) !== local
                || !this.listIncoming().some(entry => entry.head === incoming && entry.importId === importId)) {
                throw new Error('The SVN review is stale. Pull again.');
            }
        };
        const base = await this.store.svnMergeBase(id, head, incoming);
        if (!base || !definition) throw new Error('There is no common SVN version for this Prefab.');
        const before = normalizeAnyPrefab(await this.definitionAt(base));
        const after = normalizeAnyPrefab(await this.definitionAt(incoming));
        if (!before || !after || (await this.store.inspectAccess(incoming)).level !== 'full') {
            throw new Error('Cannot read the complete SVN Prefab.');
        }
        guard();
        let plan = mergeSvnPrefab(before, definition, after);
        if (plan.conflicts.length) {
            const answers = await review(plan.conflicts);
            if (!answers) return false;
            guard();
            plan = mergeSvnPrefab(before, definition, after, answers);
            if (plan.conflicts.length) return false;
        }
        if (await approve(await this.previewSvnChanges(definition, plan.value)) !== true) return false;
        guard();
        return this.templates._withAdoption(async () => {
            guard();
            if (definition.version === 2) this.templates._assertDefinitionAuthority(definition);
            await this.store.commit({ layerId: id, checkpoint: true, allowEmpty: true, message: 'Before SVN merge',
                snapshot: { components: [], entities: [prefabHistoryRecord(definition)] },
                layerInfo: { name: definition.name, spaceId: null }, authorPublicKey: owner });
            guard();
            return this._replaceDefinition(definition, plan.value, 'Merged SVN Prefab', incoming, importId, guard, true);
        });
    }

    async previewSvnChanges(existing, incoming) {
        const diff = await this._diff(existing, incoming);
        const lines = diff.nodes.slice(0, 8).map(node => node.status + ' · ' + node.name);
        if (diff.nodes.length > lines.length) lines.push('… and ' + (diff.nodes.length - lines.length) + ' more');
        if (diff.meta.length) lines.push('Definition changes · ' + diff.meta.map(item => item.label).join(', '));
        if (diff.nestedChanged) lines.push('Nested Prefabs changed');
        return lines.length ? lines.join('\n') + '\n\n' : '';
    }

    async diffCommit(commitHash, baseHash = undefined) {
        const commit = await this.store.readCommit(commitHash);
        if (!commit) return null;
        const after = await this.definitionAt(commitHash);
        const parentHash = baseHash === undefined
            ? (Array.isArray(commit.parents) ? commit.parents[0] : null)
            : baseHash;
        if ((baseHash === undefined && commit.shallowGit) || this.store.isMissingParent(parentHash)) {
            return { shallow: true, commit: commitHash, base: parentHash, nodes: [], meta: [] };
        }
        const before = parentHash ? await this.definitionAt(parentHash) : null;
        if (!after || (parentHash && !before)) return null;
        return { commit: commitHash, base: parentHash || null, ...await this._diff(before, after) };
    }

    /**
     * What an out-of-date linked instance would receive.
     *
     * Reconciling already knows how to apply the change; showing it first is
     * what turns "this instance is stale" into a decision. Revisions are
     * resolved through history, so the answer survives past the ring's twenty.
     */
    async diffRevisions(definitionId, fromRevision, toRevision = null) {
        const from = await this.store.findRevision(definitionId, fromRevision);
        if (!from) return null;
        const to = toRevision === null
            ? await this.readCommit(this.getRefs(definitionId).head)
            : await this.store.findRevision(definitionId, toRevision);
        if (!to) return null;
        const before = await this.definitionAt(from.hash);
        const after = await this.definitionAt(to.hash);
        if (!before || !after) return null;
        return {
            from: { revision: fromRevision, commit: from.hash },
            to: { revision: to.worldRevision, commit: to.hash },
            ...await this._diff(before, after)
        };
    }

    // A variant has no nodes of its own, so it is compared by what it amounts
    // to. Without its base, only its own changes can be listed.
    async _diff(before, after) {
        // Compare legacy single-object records in the same node/transform
        // coordinates as their first linked revision. Never rewrite a commit.
        if (before?.version === 1) before = this.templates._promoteLegacyDefinition(before);
        if (after?.version === 1) after = this.templates._promoteLegacyDefinition(after);
        const [old, now] = [before && await this._effective(before), await this._effective(after)];
        return now && (old || !before)
            ? diffPrefabDefinitions(old, now)
            : diffPrefabDefinitions(before, after);
    }

    // What a definition holds, with every base it builds on at the revision
    // that was recorded for it. Null when one of those is not here any more.
    async _effective(definition, seen = new Set()) {
        if (!definition?.variant) return definition || null;
        if (seen.has(definition.id)) return null;
        seen.add(definition.id);
        const { baseDefinitionId, baseRevision } = definition.variant;
        const base = await this._effective(
            await this._definitionAtRevision(baseDefinitionId, baseRevision), seen
        );
        if (!base) return null;
        try {
            const { nodes, nestedPrefabs, ...rest } = applyPrefabVariant(structuredClone(base), definition);
            const { nodes: ignored, nestedPrefabs: none, ...own } = definition;
            return { ...rest, ...own, rootNodeId: rest.rootNodeId, nodes, nestedPrefabs };
        } catch (error) {
            console.warn(`[Prefabs] Could not work out variant ${definition.id}:`, error);
            return null;
        }
    }

    // The nested Prefabs a variant changes, as its base has them.
    async _withMounted(base, variant) {
        const mounted = {};
        for (const { mountId } of variant.variant.nestedOverrides || []) {
            const mount = base.nestedPrefabs?.find((candidate) => candidate.id === mountId);
            if (!mount) continue;
            const child = await this._effective(this.templates?.get?.(mount.definitionId));
            const nodes = structuredClone(child?.nodes || []);
            const present = new Set(nodes.map((node) => node.id));
            applyPrefabNodePatches(nodes, (mount.overrides || []).filter(({ nodeId }) => present.has(nodeId)));
            mounted[mountId] = { definitionId: mount.definitionId, name: child?.name, nodes, missing: !child };
        }
        return { ...base, mounted };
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
    async revert(definitionId, commitHash, { incoming = false, importId, assertCurrent } = {}) {
        const definition = this.templates?.get?.(definitionId);
        if (!definition) throw new Error('That Prefab is no longer available');
        if (!this.store.writable || (await this.store.inspectAccess(commitHash)).level !== 'full') {
            throw new Error('This version cannot replace a Prefab here');
        }
        const restored = await this.definitionAt(commitHash);
        if (!restored) throw new Error('That revision is missing or unreadable');
        return await this._replaceDefinition(
            definition,
            restored,
            incoming ? `Imported ${commitHash.slice(0, 8)}` : `Reverted to ${commitHash.slice(0, 8)}`,
            incoming ? commitHash : null, importId, assertCurrent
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
        this.templates._assertDefinitionAuthority(variant);
        const base = this.templates?.get?.(variant.variant.baseDefinitionId);
        if (!base) return { ok: false, reason: 'missing-base' };
        if (base.revision === variant.variant.baseRevision) {
            return { ok: false, reason: 'already-current' };
        }

        // As it is now: it may be edited while the rest is being read.
        const now = structuredClone(base);
        const [baseAtFork, baseNow] = [
            await this._effective(await this._definitionAtRevision(base.id, variant.variant.baseRevision)),
            await this._effective(now)
        ];
        if (!baseAtFork || !baseNow) return { ok: false, reason: 'missing-base-revision' };
        const [before, after] = [
            await this._withMounted(baseAtFork, variant), await this._withMounted(baseNow, variant)
        ];
        // It may only be in Trash, so its overrides are not dropped for that.
        if (Object.values(after.mounted).some(({ missing }) => missing)) {
            return { ok: false, reason: 'missing-nested' };
        }

        // A variant's content is its overrides, not its own nodes, so the merge
        // is over those rather than over a node graph it does not have.
        const merged = mergeVariantOverrides(before, after, variant, resolutions);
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
            `Merged base revision ${now.revision}`
        );
        return applied
            ? {
                ok: true,
                baseRevision: now.revision,
                droppedOverrides: merged.dropped
            }
            : { ok: false, reason: 'invalid-merge' };
    }

    // A definition at a revision, preferring durable history and falling back
    // to the ring for revisions recorded before this history existed.
    async _definitionAtRevision(definitionId, revision) {
        const match = await this.store.findRevision(definitionId, revision);
        if (match) {
            const stored = await this.definitionAt(match.hash);
            if (stored) return stored;
        }
        const definition = this.templates?.get?.(definitionId);
        if (definition?.revision === revision) return definition;
        return definition?.revisionHistory
            ?.find?.((entry) => entry?.revision === revision)?.snapshot || null;
    }

    // --- share ---------------------------------------------------------------

    /** The Prefab's history as a zipped Git repository, with a summary. */
    async exportRepository(definitionId, { currentOnly = false, lfs = false, ...options } = {}) {
        const definition = this.templates?.get?.(definitionId);
        return await this.store.exportRepository(definitionId, {
            ...options, currentOnly, lfs,
            label: definition?.name || definitionId
        });
    }

    /** Read Git or SVN content for review. */
    async importFile(file, options) {
        if (!options?.svn && !await isZipFile(file)) throw new Error('This is not a Prefab backup. Choose a .zip or .bundle file');
        const result = options?.svn ? await this.store.importSvn(options.svn, options)
            : await this.store.importRepository(new Uint8Array(await file.arrayBuffer()), options);
        if (!result) return null;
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
    adoptImported(commitHash, options) {
        return this.templates._withAdoption(() => this._adoptImported(commitHash, options));
    }

    async _adoptImported(commitHash, { editable = false, name = '', importId } = {}) {
        const stored = await this.definitionAt(commitHash);
        if (!stored) throw new Error('That published Prefab is missing or unreadable');
        const commit = await this.readCommit(commitHash);
        // Someone else's Prefab stays theirs only when a signature proves it
        // and the definition can say so; the version-1 shape has no author
        // field. Otherwise it becomes a copy of ours.
        // Preserve the authored ID so linked instances resolve. Remote SVN
        // usernames are display metadata and never confer Grid authority.
        const svn = importId && this.listIncoming().some(entry => entry.svn
            && entry.head === commitHash && entry.importId === importId);
        const author = svn ? this._currentPublicKey() : commit?.authorPublicKey || stored.authorPublicKey;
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

        if (!this.store.writable) return { ok: false, reason: 'read-only' };
        if (normalized.version === 2) {
            try {
                this.templates._expandDefinition(normalized);
            } catch (error) {
                return { ok: false, reason: 'invalid-dependencies', message: error.message };
            }
        }
        const library = this.templates.templates;
        library.push(normalized);
        const rollback = () => {
            const index = library.indexOf(normalized);
            if (index >= 0) library.splice(index, 1);
        };
        // A warning-only save can leave a durable history pointing to a
        // Prefab that disappears on reload. Publish only after the write.
        const copied = editable ? structuredClone(normalized) : null;
        await this.templates._save({ replacement: true, throwOnFailure: true, onFailure: rollback });
        const upstream = {
            ownerPublicKey: commit?.authorPublicKey || null,
            commit: commitHash
        };
        try {
            if (editable) {
                // A fork has its own root. Persist its upstream in the same index
                // write so a failed import cannot leave an orphaned local head.
                const recorded = await this._commitDefinition(copied, `Copied from ${commitHash.slice(0, 8)}`,
                    { initialUpstream: upstream });
                if (!recorded?.committed) throw new Error('Could not record the copied Prefab');
            } else {
                await this.store.adoptHistory(normalized.id, {
                    commit: commitHash, upstream, restored: true, importId
                });
            }
        } catch (error) {
            rollback();
            try {
                await this.templates._save({ replacement: true, throwOnFailure: true });
            } catch (saveError) {
                throw new AggregateError([error, saveError],
                    'Could not save Prefab history or undo the library write. The backup is still pending.');
            }
            throw error;
        }

        this.templates._notifyChanged();
        return { ok: true, definitionId: normalized.id, editable };
    }

    // Replace a live definition's content, keeping its identity and moving its
    // revision forward, then let instances reconcile through the normal path.
    // Normalization is the gate: a merged graph that is no longer a legal
    // Prefab is rejected here rather than stored. Both the version-1 legacy
    // shape and the version-2 graph are accepted, because a library holds both.
    async _replaceDefinition(definition, next, message, incomingHead = null, importId, assertCurrent, svn = false) {
        if (!this.store.writable) throw new Error('This Prefab history is read-only');
        if (incomingHead) await this.store.preflightGitMerge(definition.id, incomingHead, importId);
        assertCurrent?.();
        const index = this.templates.templates.indexOf(definition);
        if (index < 0) return false;
        // The version-1 shape names no author, so it is always this profile's.
        if (definition.version === 2) this.templates._assertDefinitionAuthority(definition);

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

        const recordedDefinition = structuredClone(replacement);
        await this.templates._save({
            replacement: true,
            throwOnFailure: true,
            onFailure: () => {
                const at = this.templates.templates.indexOf(replacement);
                if (at >= 0) this.templates.templates[at] = definition;
            }
        });
        const recorded = await this.record(recordedDefinition, message, incomingHead, importId);
        if (svn && !recorded?.committed) {
            this.templates.templates[index] = definition;
            await this.templates._save({ throwOnFailure: true });
            throw new Error('The SVN merge was rolled back. The incoming history is still pending.');
        }
        this.templates._notifyChanged();
        await this.templates.reconcileDefinitionInstances(replacement.id);
        if (incomingHead && !recorded?.committed) {
            throw new Error('The Prefab changed but its imported history could not be recorded. Keep the original backup.');
        }
        return true;
    }
}
