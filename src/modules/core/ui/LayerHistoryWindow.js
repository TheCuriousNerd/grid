import {
    formatDiffValue,
    summarizeObjectDiff
} from '../spaces/LayerHistoryDiff.js';
import { describeConflict } from '../spaces/LayerHistoryMerge.js';
import {
    LAYER_HISTORY_PACKAGE_EXTENSION,
    LAYER_HISTORY_PACKAGE_MIME,
    packageFilename
} from '../spaces/LayerHistoryPackage.js';

// Every reason mergeLayerCommit can decline, said in words a person can act on.
const MERGE_FAILURES = Object.freeze({
    'not-permitted': 'Only this layer\'s owner, standing in it, can merge',
    'uncommitted-changes': 'Commit this layer\'s current changes before merging',
    'already-merged': 'This history is already part of the layer',
    'unknown-commit': 'That commit is not readable here',
    'unreadable-tree': 'Part of that history is missing',
    'no-history': 'This layer has no history to merge into',
    'id-collision': 'Some of those objects are loaded in another layer',
    'malformed-merge': 'The merged world was not valid',
    'unreadable-base': 'The commit both sides share could not be read',
    'restore-failed': 'The merged world could not be applied'
});

/**
 * LayerHistoryWindow - the managed 'layer-history' window.
 *
 * Browses one personal layer's commit history: who recorded each state, when,
 * what it changed, and a revert back to any of them. Everything durable lives
 * in core.spaces (`commitLayer`, `listLayerCommits`, `revertLayerToCommit`);
 * this file is presentation and never writes history itself.
 *
 * The layer id lives in the window's serializable params, so a placed copy and
 * a reload both come back pointing at the same layer. Commits are read
 * asynchronously from the blob store, so every render is generation-stamped:
 * a slow read that lands after a newer render is discarded rather than
 * painting a stale list over a fresh one.
 *
 * Authority stays where it already is. The buttons are hidden — not merely
 * disabled — when core.spaces reports that this identity may not commit or
 * revert, and pressing one still goes through the same owner checks.
 */

export const LAYER_HISTORY_WINDOW_KIND = 'layer-history';
const STYLE_ID = 'layer-history-styles';
const BODY_CLASS = 'glh-body';
const COMMIT_PAGE_SIZE = 40;

function shortHash(hash) {
    return typeof hash === 'string' ? hash.slice(0, 8) : '';
}

export function formatCommitTime(value, now = Date.now()) {
    if (!Number.isFinite(value)) return 'unknown time';
    const elapsed = Math.max(0, now - value);
    const minutes = Math.floor(elapsed / 60000);
    if (minutes < 1) return 'just now';
    if (minutes < 60) return `${minutes}m ago`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours}h ago`;
    return new Date(value).toLocaleDateString();
}

// "3 added, 1 changed" — the counts a tree comparison already produced, with
// the zeroes left out so an ordinary commit reads at a glance.
export function summarizeChanges(changes) {
    if (!changes) return '';
    const parts = [];
    if (changes.added?.length) parts.push(`${changes.added.length} added`);
    if (changes.removed?.length) parts.push(`${changes.removed.length} removed`);
    if (changes.changed?.length) parts.push(`${changes.changed.length} changed`);
    if (changes.componentsChanged) parts.push('space components');
    if (changes.layerInfoChanged) parts.push('layer info');
    return parts.join(', ');
}

export class LayerHistoryWindow {
    constructor(grid, windowManager) {
        this.grid = grid;
        this.windowManager = windowManager;
        this._destroyed = false;
        this._refresh = null;
    }

    get spaces() { return this.grid.modules.get('core.spaces'); }
    get users() { return this.grid.modules.get('core.users'); }

    init() {
        this._destroyed = false;
        this._injectStyles();
        this.windowManager?.registerKind?.(
            LAYER_HISTORY_WINDOW_KIND,
            (params) => this._buildOptions(params)
        );

        this._refresh = () => this._refreshAll();
        for (const event of [
            'layer-history:committed',
            'layer-history:restored',
            'layer-history:objects-applied',
            'layer-history:component-restored',
            'layer-history:checked-out',
            'layer-history:branches-changed',
            'layer-history:forked',
            'layer-history:package-imported',
            'layer-history:incoming-changed',
            'layer-history:merged',
            'world:replaced',
            'world-save:created',
            'layer:renamed',
            'layer:changed',
            'context:changed',
            'permissions:changed'
        ]) {
            this.grid.modules.on(event, this._refresh);
        }
    }

    destroy() {
        this._destroyed = true;
        this._refresh = null;
        document.getElementById(STYLE_ID)?.remove();
    }

    open(layerId) {
        if (!this.windowManager) return null;
        const targetId = Number.isSafeInteger(layerId)
            ? layerId
            : this.spaces?.api?.getActiveLayer?.() ?? 0;

        const existing = [...this.windowManager.windows].find(
            (win) => win.kind === LAYER_HISTORY_WINDOW_KIND
                && !win.entityId
                && win.params?.layerId === targetId
        );
        if (existing) {
            existing.activate?.();
            return existing;
        }

        return this.windowManager.create({
            ...this._buildOptions({ layerId: targetId }),
            kind: LAYER_HISTORY_WINDOW_KIND,
            params: { layerId: targetId },
            x: Math.max(20, Math.round((globalThis.innerWidth || 1200) / 2 - 260)),
            y: 90
        });
    }

    _buildOptions(params = {}) {
        const layerId = Number.isSafeInteger(params?.layerId) ? params.layerId : 0;
        const content = document.createElement('div');
        content.className = BODY_CLASS;
        content.dataset.layerId = String(layerId);
        this._render(content);

        return {
            title: this._windowTitle(layerId),
            content,
            width: 520,
            height: 520,
            resizable: true
        };
    }

    _windowTitle(layerId) {
        const name = this.spaces?.api?.getLayerInfo?.(layerId)?.name || `Layer ${layerId}`;
        return `History · ${name}`;
    }

    _refreshAll() {
        if (this._destroyed) return;
        for (const body of document.querySelectorAll(`.${BODY_CLASS}`)) this._render(body);
        // Re-rendering a body cannot reach the title bar: it is stamped from
        // the builder's options once, so a rename only lands through setTitle.
        for (const win of [...(this.windowManager?.windows || [])]) {
            if (win.kind !== LAYER_HISTORY_WINDOW_KIND) continue;
            const layerId = Number.isSafeInteger(win.params?.layerId) ? win.params.layerId : 0;
            win.setTitle?.(this._windowTitle(layerId));
        }
    }

    _displayName(publicKey) {
        if (!publicKey) return 'Unknown';
        const current = this.users?.api?.getCurrentUser?.();
        if (current?.publicKey === publicKey) return current.name || 'You';
        return this.users?.api?.getKnownPeer?.(publicKey)?.name || publicKey.slice(0, 8);
    }

    _render(root) {
        const api = this.spaces?.api;
        const layerId = Number(root.dataset.layerId);
        root.innerHTML = '';

        // Counted per body rather than per manager: _refreshAll() re-renders
        // every open window in one synchronous pass, and a shared counter would
        // leave all but the last one waiting on a read it had just invalidated.
        const generation = (root._glhGeneration = (root._glhGeneration || 0) + 1);

        if (!api?.listLayerCommits) {
            const error = document.createElement('div');
            error.className = 'glh-empty';
            error.textContent = 'Layer history is unavailable.';
            root.appendChild(error);
            return;
        }

        const refs = api.getLayerHistory?.(layerId) || {};
        root.appendChild(this._buildHeader(root, layerId, refs));

        const incoming = refs.canRevert ? (api.listIncomingHistory?.() || []) : [];
        if (incoming.length) root.appendChild(this._buildIncoming(root, layerId, incoming));

        const list = document.createElement('div');
        list.className = 'glh-list';
        const loading = document.createElement('div');
        loading.className = 'glh-empty';
        loading.textContent = 'Reading history…';
        list.appendChild(loading);
        root.appendChild(list);

        void this._fillCommits(root, list, layerId, refs, generation);
    }

    async _fillCommits(root, list, layerId, refs, generation) {
        let commits = [];
        let failed = false;
        try {
            commits = await this.spaces?.api?.listLayerCommits?.(
                layerId,
                { limit: COMMIT_PAGE_SIZE }
            ) || [];
        } catch (error) {
            console.warn('[UI] Could not read layer history:', error);
            failed = true;
        }

        // A read that finished after a newer render started belongs to a world
        // that no longer exists on screen.
        if (this._destroyed || generation !== root._glhGeneration || !root.isConnected) return;

        list.innerHTML = '';
        if (failed) {
            const error = document.createElement('div');
            error.className = 'glh-empty glh-error';
            error.textContent = 'Could not read this layer\'s history.';
            list.appendChild(error);
            return;
        }
        if (!commits.length) {
            const empty = document.createElement('div');
            empty.className = 'glh-empty';
            empty.textContent = refs.canCommit
                ? 'No commits yet. Record one to start this layer\'s history.'
                : 'This layer has no recorded history.';
            list.appendChild(empty);
            return;
        }

        const now = Date.now();
        for (const commit of commits) {
            list.appendChild(this._buildCommitRow(root, layerId, refs, commit, now));
        }

        if (commits.length >= COMMIT_PAGE_SIZE) {
            const more = document.createElement('div');
            more.className = 'glh-empty';
            more.textContent = `Showing the ${COMMIT_PAGE_SIZE} most recent commits.`;
            list.appendChild(more);
        }
    }

    _buildHeader(root, layerId, refs) {
        const header = document.createElement('div');
        header.className = 'glh-header';

        const title = document.createElement('div');
        title.className = 'glh-title';
        title.textContent = this.spaces?.api?.getLayerInfo?.(layerId)?.name || `Layer ${layerId}`;

        const meta = document.createElement('div');
        meta.className = 'glh-meta';
        meta.textContent = refs.head
            ? `${refs.detached ? 'detached head' : refs.branch || 'main'} · ${shortHash(refs.head)}`
            : 'no history yet';
        header.append(title, meta);

        const upstream = refs.upstream;
        if (upstream) {
            const lineage = document.createElement('div');
            lineage.className = 'glh-note';
            lineage.textContent = `Forked from ${this._displayName(upstream.ownerPublicKey)}`
                + `${Number.isSafeInteger(upstream.layerId) ? ` · layer ${upstream.layerId}` : ''}`
                + `${upstream.commit ? ` · ${shortHash(upstream.commit)}` : ''}`;
            header.appendChild(lineage);
        }

        header.appendChild(this._buildBranchBar(root, layerId, refs));

        if (!refs.canCommit) {
            const readOnly = document.createElement('div');
            readOnly.className = 'glh-note';
            readOnly.textContent = 'Read-only: only this layer\'s owner can record or revert it.';
            header.appendChild(readOnly);
            return header;
        }

        const form = document.createElement('div');
        form.className = 'glh-commit-form';

        const input = document.createElement('input');
        input.className = 'glh-input';
        input.type = 'text';
        input.maxLength = 200;
        input.placeholder = 'What changed?';
        input.setAttribute('aria-label', 'Commit message');

        const button = document.createElement('button');
        button.className = 'glh-btn primary';
        button.type = 'button';
        button.textContent = 'Commit';

        const status = document.createElement('div');
        status.className = 'glh-status';

        const commit = async () => {
            button.disabled = true;
            input.disabled = true;
            status.textContent = 'Recording…';
            try {
                const result = await this.spaces?.api?.commitLayer?.(layerId, {
                    message: input.value.trim()
                });
                if (!result) {
                    status.textContent = 'Could not record this layer\'s history.';
                } else if (!result.committed) {
                    status.textContent = 'No changes since the last commit.';
                } else {
                    input.value = '';
                    status.textContent = '';
                    this._refreshAll();
                    return;
                }
            } catch (error) {
                console.warn('[UI] Layer commit failed:', error);
                status.textContent = 'Could not record this layer\'s history.';
            } finally {
                button.disabled = false;
                input.disabled = false;
            }
        };
        button.onclick = commit;
        input.onkeydown = (event) => {
            if (event.key === 'Enter') commit();
        };

        form.append(input, button);
        header.append(form, status);
        return header;
    }

    /**
     * Branch picker plus the lineage actions.
     *
     * Switching branches replaces the layer's objects, so a switch that would
     * discard unrecorded work asks first rather than after. Fork and package
     * are read-only against the source, so a visitor keeps them; only the
     * owner sees the controls that write.
     */
    _buildBranchBar(root, layerId, refs) {
        const bar = document.createElement('div');
        bar.className = 'glh-branch-bar';
        const api = this.spaces?.api;
        const branches = api?.listLayerBranches?.(layerId) || [];

        if (refs.head && branches.length) {
            const picker = document.createElement('select');
            picker.className = 'glh-select';
            picker.setAttribute('aria-label', 'Branch');
            picker.disabled = !refs.canRevert;
            if (refs.detached) {
                const detached = document.createElement('option');
                detached.value = '';
                detached.textContent = `detached · ${shortHash(refs.head)}`;
                picker.appendChild(detached);
            }
            for (const branch of branches) {
                const option = document.createElement('option');
                option.value = branch.name;
                option.textContent = branch.name;
                if (branch.current) option.selected = true;
                picker.appendChild(option);
            }
            picker.onchange = () => this._checkout(root, layerId, picker.value);
            bar.appendChild(picker);
        }

        if (refs.canCommit && refs.head) {
            bar.appendChild(this._smallButton('New branch', async () => {
                const name = globalThis.prompt?.('Name the new branch', 'experiment');
                if (!name) return;
                try {
                    await api?.createLayerBranch?.(layerId, name.trim());
                } catch (error) {
                    this._notify(error?.message || 'Could not create that branch');
                }
                this._refreshAll();
            }));
        }

        bar.appendChild(this._smallButton('Fork', async () => {
            try {
                const forkId = await api?.forkLayer?.(layerId, {});
                this._notify(Number.isSafeInteger(forkId) && forkId >= 0
                    ? `Forked into layer ${forkId}`
                    : 'Could not fork this layer');
            } catch (error) {
                console.warn('[UI] Fork failed:', error);
                this._notify('Could not fork this layer');
            }
            this._refreshAll();
        }));

        if (refs.head) {
            bar.appendChild(this._smallButton('Package…', () => this._exportPackage(layerId)));
        }
        if (refs.canRevert) {
            bar.appendChild(this._smallButton('Import…', () => this._importPackage()));
        }
        return bar;
    }

    _smallButton(label, onClick) {
        const button = document.createElement('button');
        button.className = 'glh-btn tiny';
        button.type = 'button';
        button.textContent = label;
        button.onclick = onClick;
        return button;
    }

    async _checkout(root, layerId, target) {
        const api = this.spaces?.api;
        let result = await api?.checkoutLayerHistory?.(layerId, target);
        if (result?.reason === 'uncommitted-changes') {
            const proceed = globalThis.confirm?.(
                'This layer has changes that are not committed. Switching discards them. Continue?'
            );
            if (!proceed) {
                this._refreshAll();
                return;
            }
            result = await api?.checkoutLayerHistory?.(layerId, target, { force: true });
        }
        if (!result?.ok) this._notify('Could not switch to that branch');
        this._refreshAll();
    }

    async _exportPackage(layerId) {
        try {
            const envelope = await this.spaces?.api?.exportLayerHistoryPackage?.(layerId);
            if (!envelope) throw new Error('nothing to package');
            const name = this.spaces?.api?.getLayerInfo?.(layerId)?.name || `layer-${layerId}`;
            const blob = new Blob([JSON.stringify(envelope)], { type: LAYER_HISTORY_PACKAGE_MIME });
            const url = URL.createObjectURL(blob);
            const anchor = document.createElement('a');
            anchor.href = url;
            anchor.download = packageFilename(name);
            document.body.appendChild(anchor);
            anchor.click();
            anchor.remove();
            URL.revokeObjectURL(url);

            const embedded = envelope.assets.filter((asset) => asset.bytes).length;
            this._notify(
                `Packaged ${envelope.manifest.commits.length} commit(s)`
                + (envelope.assets.length
                    ? `, ${embedded}/${envelope.assets.length} assets embedded`
                    : '')
            );
        } catch (error) {
            console.warn('[UI] Could not package layer history:', error);
            this._notify(error?.message || 'Could not package this history');
        }
    }

    _importPackage() {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = LAYER_HISTORY_PACKAGE_EXTENSION;
        input.hidden = true;
        const cleanup = () => input.remove();
        input.addEventListener('cancel', cleanup, { once: true });
        input.addEventListener('change', async () => {
            const file = input.files?.[0] || null;
            try {
                if (!file) return;
                const result = await this.spaces?.api?.importLayerHistoryPackageFile?.(file);
                this._notify(
                    `Imported ${result.commits.length} commit(s)`
                    + (result.missingAssets.length
                        ? `; ${result.missingAssets.length} asset(s) did not come with it`
                        : '')
                );
            } catch (error) {
                console.warn('[UI] Could not import a history package:', error);
                this._notify(error?.message || 'Could not import that package');
            } finally {
                cleanup();
                this._refreshAll();
            }
        }, { once: true });
        document.body.appendChild(input);
        input.click();
    }

    /**
     * Imported packages waiting for review.
     *
     * Merge is offered here rather than on the commit list because that is
     * what an incoming proposal is for: someone else's work, arriving from
     * outside this layer's own chain. Authority does not move — the merge
     * still goes through the owner-authoritative path — so this is a review
     * queue, not a write channel.
     */
    _buildIncoming(root, layerId, incoming) {
        const section = document.createElement('div');
        section.className = 'glh-incoming';

        const heading = document.createElement('div');
        heading.className = 'glh-meta';
        heading.textContent = `Imported history · ${incoming.length}`;
        section.appendChild(heading);

        for (const entry of incoming) {
            const row = document.createElement('div');
            row.className = 'glh-incoming-row';

            const label = document.createElement('div');
            label.className = 'glh-object-name';
            label.textContent = entry.label || shortHash(entry.head);
            const from = document.createElement('div');
            from.className = 'glh-commit-sub';
            from.textContent = `${this._displayName(entry.sourceOwnerPublicKey)} · ${shortHash(entry.head)}`;
            row.append(label, from);

            const actions = document.createElement('div');
            actions.className = 'glh-commit-actions';
            actions.append(
                this._smallButton('Review', () => {
                    root.dataset.expandedCommit = entry.head;
                    root._glhSelected = new Set();
                    this._render(root);
                }),
                this._smallButton('Merge', () => this._merge(root, layerId, entry.head)),
                this._smallButton('Discard', async () => {
                    await this.spaces?.api?.discardIncomingHistory?.(entry.head);
                    this._refreshAll();
                })
            );
            row.appendChild(actions);

            const status = document.createElement('div');
            status.className = 'glh-status';
            status.dataset.mergeStatus = entry.head;
            row.appendChild(status);

            // Reviewing a proposal is the same live-direction diff a commit
            // gets, with the same checkboxes: taking part of someone's work is
            // as valid an answer as merging all of it.
            if (root.dataset.expandedCommit === entry.head) {
                const detail = document.createElement('div');
                detail.className = 'glh-diff';
                const loading = document.createElement('div');
                loading.className = 'glh-empty';
                loading.textContent = 'Comparing…';
                detail.appendChild(loading);
                row.appendChild(detail);
                void this._fillDiff(
                    root, detail, layerId,
                    { canRevert: true },
                    { hash: entry.head },
                    root._glhGeneration
                );
            }
            section.appendChild(row);
        }
        return section;
    }

    async _merge(root, layerId, theirCommit) {
        const api = this.spaces?.api;
        const status = root.querySelector('.glh-status');
        const setStatus = (text) => {
            const target = [...root.querySelectorAll('.glh-status')]
                .find((node) => node.dataset.mergeStatus === theirCommit) || status;
            if (target) target.textContent = text;
        };

        setStatus('Merging…');
        let result = null;
        try {
            result = await api?.mergeLayerCommit?.(layerId, theirCommit, {});
            if (result?.reason === 'conflicts') {
                const resolutions = this._askConflictResolutions(result);
                if (!resolutions) {
                    setStatus(`${result.conflicts.length} conflict(s) — not merged`);
                    return;
                }
                result = await api?.mergeLayerCommit?.(layerId, theirCommit, { resolutions });
            }
        } catch (error) {
            // A merge can reject rather than resolve — a failed refs write, for
            // one. Without this the row sits on "Merging…" until the window is
            // reopened, which reads as a merge still in progress.
            console.warn('[UI] Layer merge failed:', error);
            setStatus('Could not merge this history');
            return;
        }

        if (!result?.ok) {
            setStatus(MERGE_FAILURES[result?.reason] || 'Could not merge this history');
            return;
        }
        this._notify(`Merged ${shortHash(theirCommit)}`);
        this._refreshAll();
    }

    // One prompt per conflict, because picking a side per object is the whole
    // decision — a single "take theirs" would throw away work silently.
    _askConflictResolutions(result) {
        const resolutions = {};
        for (const conflict of result.conflicts) {
            const answer = globalThis.confirm?.(
                `${describeConflict(conflict, result.names)}\n\n`
                + 'OK keeps their version; Cancel keeps yours.'
            );
            if (answer === undefined) return null;
            resolutions[conflict.id] = answer ? 'theirs' : 'ours';
        }
        return resolutions;
    }

    _buildCommitRow(root, layerId, refs, commit, now) {
        const row = document.createElement('div');
        row.className = `glh-commit${commit.hash === refs.head ? ' current' : ''}`;

        const top = document.createElement('div');
        top.className = 'glh-commit-top';

        const message = document.createElement('span');
        message.className = 'glh-commit-message';
        message.textContent = commit.message || '(no message)';

        const hash = document.createElement('span');
        hash.className = 'glh-commit-hash';
        hash.textContent = shortHash(commit.hash);
        hash.title = commit.hash;
        top.append(message, hash);

        const sub = document.createElement('div');
        sub.className = 'glh-commit-sub';
        sub.textContent = `${this._displayName(commit.authorPublicKey)} · ${formatCommitTime(commit.committedAt, now)}`;
        if (commit.checkpoint) {
            const badge = document.createElement('span');
            badge.className = 'glh-badge';
            badge.textContent = 'checkpoint';
            sub.appendChild(badge);
        }

        // Attribution the owner node observed while applying visitors' signed
        // edit requests; the committer authored everything else.
        const contributors = Object.keys(commit.authors || {})
            .filter((key) => key !== commit.authorPublicKey);
        if (contributors.length) {
            const badge = document.createElement('span');
            badge.className = 'glh-badge';
            badge.textContent = `with ${contributors.map((key) => this._displayName(key)).join(', ')}`;
            sub.appendChild(badge);
        }

        row.append(top, sub);

        const changes = document.createElement('div');
        changes.className = 'glh-commit-changes';
        changes.textContent = '';
        row.appendChild(changes);
        void this._fillChangeSummary(root, changes, commit.hash, root._glhGeneration);

        const expanded = root.dataset.expandedCommit === commit.hash;
        const actions = document.createElement('div');
        actions.className = 'glh-commit-actions';

        const details = document.createElement('button');
        details.className = 'glh-btn';
        details.type = 'button';
        details.textContent = expanded ? 'Hide changes' : 'Show changes';
        details.setAttribute('aria-expanded', expanded ? 'true' : 'false');
        details.onclick = () => {
            root.dataset.expandedCommit = expanded ? '' : commit.hash;
            root._glhSelected = new Set();
            this._render(root);
        };
        actions.appendChild(details);

        if (refs.canRevert && commit.hash !== refs.head) {
            actions.appendChild(this._buildRevertButton(layerId, commit));
        }
        row.appendChild(actions);

        if (expanded) {
            const detail = document.createElement('div');
            detail.className = 'glh-diff';
            const loading = document.createElement('div');
            loading.className = 'glh-empty';
            loading.textContent = 'Comparing…';
            detail.appendChild(loading);
            row.appendChild(detail);
            void this._fillDiff(root, detail, layerId, refs, commit, root._glhGeneration);
        }
        return row;
    }

    /**
     * The diff for one commit, in the direction the reader is acting in.
     *
     * A layer owner who can apply sees it against the live world — "these
     * objects would come back, this one would be deleted" — because that is
     * what the checkboxes will do. Anyone else sees what the commit itself
     * introduced relative to its parent.
     */
    async _fillDiff(root, target, layerId, refs, commit, generation) {
        const api = this.spaces?.api;
        const live = refs.canRevert === true;
        let diff = null;
        try {
            diff = live
                ? await api?.diffLayerAgainstCommit?.(layerId, commit.hash)
                : await api?.diffLayerCommit?.(commit.hash);
        } catch (error) {
            console.warn('[UI] Could not diff a layer commit:', error);
        }
        if (this._destroyed || generation !== root._glhGeneration || !target.isConnected) return;

        target.innerHTML = '';
        if (!diff) {
            const error = document.createElement('div');
            error.className = 'glh-empty glh-error';
            error.textContent = 'Could not compare this commit.';
            target.appendChild(error);
            return;
        }

        const caption = document.createElement('div');
        caption.className = 'glh-diff-caption';
        caption.textContent = live
            ? 'Compared with the layer as it is now — applying makes it match.'
            : 'Compared with the previous commit.';
        target.appendChild(caption);

        if (!diff.objects.length && !diff.spaceComponents.length && !diff.layerInfo.length) {
            const empty = document.createElement('div');
            empty.className = 'glh-empty';
            empty.textContent = live ? 'The layer already matches this commit.' : 'No object changes.';
            target.appendChild(empty);
            return;
        }

        for (const object of diff.objects) {
            target.appendChild(this._buildObjectRow(root, layerId, commit, object, live));
        }
        for (const change of diff.spaceComponents) {
            const row = document.createElement('div');
            row.className = 'glh-diff-row';
            row.textContent = `Space · ${change.label}`;
            target.appendChild(row);
        }
        for (const change of diff.layerInfo) {
            const row = document.createElement('div');
            row.className = 'glh-diff-row';
            row.textContent = `Layer ${change.key}: ${formatDiffValue(change.before)} → ${formatDiffValue(change.after)}`;
            target.appendChild(row);
        }

        if (live) target.appendChild(this._buildApplyBar(root, layerId, commit, diff));
    }

    _buildObjectRow(root, layerId, commit, object, live) {
        const row = document.createElement('div');
        row.className = `glh-object ${object.status}`;

        const head = document.createElement('div');
        head.className = 'glh-object-head';

        if (live) {
            const check = document.createElement('input');
            check.type = 'checkbox';
            check.className = 'glh-check';
            check.setAttribute('aria-label', `Apply ${object.name}`);
            check.checked = root._glhSelected?.has(object.id) === true;
            check.onchange = () => {
                if (!root._glhSelected) root._glhSelected = new Set();
                if (check.checked) root._glhSelected.add(object.id);
                else root._glhSelected.delete(object.id);
                const apply = root.querySelector('.glh-apply');
                if (apply) apply.disabled = root._glhSelected.size === 0;
            };
            head.appendChild(check);
        }

        const name = document.createElement('span');
        name.className = 'glh-object-name';
        name.textContent = object.name;
        const status = document.createElement('span');
        status.className = `glh-badge ${object.status}`;
        status.textContent = live
            ? { added: 'restores', removed: 'deletes', changed: 'overwrites' }[object.status]
            : object.status;
        head.append(name, status);
        row.appendChild(head);

        const summary = document.createElement('div');
        summary.className = 'glh-object-summary';
        summary.textContent = summarizeObjectDiff(object);
        row.appendChild(summary);

        for (const change of object.changes) {
            row.appendChild(this._buildChangeRow(layerId, commit, object, change, live));
        }
        return row;
    }

    _buildChangeRow(layerId, commit, object, change, live) {
        const row = document.createElement('div');
        row.className = 'glh-change';

        const label = document.createElement('span');
        label.className = 'glh-change-label';
        label.textContent = change.label || change.kind;
        row.appendChild(label);

        if (change.kind === 'transform' || change.kind === 'property' || change.kind === 'type') {
            const value = document.createElement('span');
            value.className = 'glh-change-value';
            value.textContent = `${formatDiffValue(change.before)} → ${formatDiffValue(change.after)}`;
            row.appendChild(value);
        }

        for (const property of change.properties || []) {
            const detail = document.createElement('div');
            detail.className = 'glh-change-detail';
            detail.textContent =
                `${property.path}: ${formatDiffValue(property.before)} → ${formatDiffValue(property.after)}`;
            row.appendChild(detail);
        }
        if (change.omittedProperties > 0) {
            const more = document.createElement('div');
            more.className = 'glh-change-detail';
            more.textContent = `+${change.omittedProperties} more`;
            row.appendChild(more);
        }

        // Only a component has an identity precise enough to revert on its
        // own; a bare property change is reverted with its whole object.
        if (live && change.componentId && object.status === 'changed') {
            const revert = document.createElement('button');
            revert.className = 'glh-btn tiny';
            revert.type = 'button';
            revert.textContent = 'Revert component';
            revert.onclick = async () => {
                revert.disabled = true;
                revert.textContent = 'Reverting…';
                try {
                    const ok = await this.spaces?.api?.restoreLayerObjectComponent?.(
                        layerId, commit.hash, object.id, change.componentId
                    );
                    if (!ok) this._notify('Could not revert that component');
                } catch (error) {
                    console.warn('[UI] Component revert failed:', error);
                    this._notify('Could not revert that component');
                } finally {
                    this._refreshAll();
                }
            };
            row.appendChild(revert);
        }
        return row;
    }

    _buildApplyBar(root, layerId, commit, diff) {
        const bar = document.createElement('div');
        bar.className = 'glh-apply-bar';

        const all = document.createElement('button');
        all.className = 'glh-btn tiny';
        all.type = 'button';
        all.textContent = 'Select all';
        all.onclick = () => {
            root._glhSelected = new Set(diff.objects.map((object) => object.id));
            this._render(root);
        };

        const apply = document.createElement('button');
        apply.className = 'glh-btn primary glh-apply';
        apply.type = 'button';
        apply.textContent = 'Apply selected';
        apply.disabled = !root._glhSelected?.size;
        apply.onclick = async () => {
            const ids = [...(root._glhSelected || [])];
            if (!ids.length) return;
            apply.disabled = true;
            apply.textContent = 'Applying…';
            try {
                const result = await this.spaces?.api?.applyLayerCommitObjects?.(
                    layerId, commit.hash, ids
                );
                if (!result) this._notify('Could not apply the selected objects');
                else if (result.failed.length) {
                    this._notify(`${result.failed.length} object(s) could not be applied`);
                }
            } catch (error) {
                console.warn('[UI] Selective apply failed:', error);
                this._notify('Could not apply the selected objects');
            } finally {
                root._glhSelected = new Set();
                this._refreshAll();
            }
        };

        bar.append(all, apply);
        return bar;
    }

    _notify(message) {
        this.grid.modules.get('core.ui')?.api?.showNotification?.(message);
    }

    // A summary that could not be read is not a commit that changed nothing.
    // Listing commits never reads a tree, so a commit whose tree object is
    // missing still gets a row; the store reports that as null rather than
    // throwing, and calling it "no object changes" would state the opposite of
    // what happened.
    async _fillChangeSummary(root, target, commitHash, generation) {
        let summary = null;
        try {
            summary = await this.spaces?.api?.summarizeLayerCommit?.(commitHash);
        } catch (error) {
            console.warn('[UI] Could not summarize a layer commit:', error);
        }
        if (this._destroyed || generation !== root._glhGeneration || !target.isConnected) return;
        if (!summary) {
            target.className = 'glh-commit-changes glh-error';
            target.textContent = 'Changes unavailable';
            return;
        }
        target.textContent = summarizeChanges(summary) || 'no object changes';
    }

    _buildRevertButton(layerId, commit) {
        const revert = document.createElement('button');
        revert.className = 'glh-btn';
        revert.type = 'button';
        revert.textContent = 'Revert';
        revert.title = 'Replace this layer with this commit; history moves forward';

        // Two-click confirm, matching the Space Map's destructive actions.
        revert.onclick = async () => {
            if (!revert.dataset.armed) {
                revert.dataset.armed = '1';
                revert.textContent = 'Confirm?';
                setTimeout(() => {
                    if (!revert.isConnected) return;
                    delete revert.dataset.armed;
                    revert.textContent = 'Revert';
                }, 2500);
                return;
            }
            revert.disabled = true;
            revert.textContent = 'Reverting…';
            try {
                const api = this.spaces?.api;
                let force = false;
                if (await api?.hasUncommittedLayerChanges?.(layerId)) {
                    force = globalThis.confirm?.(
                        'This layer has changes that are not committed. '
                        + 'Reverting discards them. Continue?'
                    ) === true;
                    if (!force) {
                        revert.textContent = 'Revert';
                        return;
                    }
                }
                const ok = await api?.revertLayerToCommit?.(layerId, commit.hash, { force });
                if (!ok) this._notify('Could not revert this layer');
            } catch (error) {
                console.warn('[UI] Layer revert failed:', error);
                this._notify('Could not revert this layer');
            } finally {
                this._refreshAll();
            }
        };

        return revert;
    }

    _injectStyles() {
        if (document.getElementById(STYLE_ID)) return;
        const style = document.createElement('style');
        style.id = STYLE_ID;
        style.textContent = `
            .${BODY_CLASS} {
                display: flex;
                flex-direction: column;
                gap: 10px;
                padding: 12px;
                color: #d7dee6;
                font-size: 13px;
            }
            .glh-header {
                display: flex;
                flex-direction: column;
                gap: 6px;
                padding-bottom: 10px;
                border-bottom: 1px solid rgba(120, 160, 200, 0.2);
            }
            .glh-title { font-size: 14px; font-weight: 600; color: #eaf2ff; }
            .glh-meta { font-size: 11px; color: #8fa0b4; font-family: monospace; }
            .glh-note { font-size: 11px; color: #8fa0b4; }
            .glh-commit-form { display: flex; gap: 6px; }
            .glh-input {
                flex: 1 1 auto;
                min-width: 0;
                padding: 5px 8px;
                border-radius: 4px;
                border: 1px solid rgba(120, 160, 200, 0.3);
                background: rgba(10, 18, 28, 0.7);
                color: #e8eef5;
                font-size: 12px;
            }
            .glh-status { font-size: 11px; color: #f0b46b; min-height: 14px; }
            .glh-btn {
                display: inline-flex;
                align-items: center;
                gap: 4px;
                padding: 5px 10px;
                border-radius: 4px;
                border: 1px solid rgba(120, 160, 200, 0.3);
                background: rgba(30, 44, 60, 0.8);
                color: #d7dee6;
                font-size: 12px;
                cursor: pointer;
            }
            .glh-btn:hover:not(:disabled) { background: rgba(48, 70, 94, 0.9); }
            .glh-btn:disabled { opacity: 0.55; cursor: default; }
            .glh-btn.primary { border-color: rgba(103, 216, 239, 0.5); color: #9fe6f7; }
            .glh-list {
                display: flex;
                flex-direction: column;
                gap: 6px;
                flex: 1 1 auto;
                min-height: 0;
                overflow-y: auto;
            }
            .glh-commit {
                display: flex;
                flex-direction: column;
                gap: 3px;
                padding: 8px 10px;
                border-radius: 5px;
                background: rgba(18, 28, 40, 0.65);
                border: 1px solid transparent;
            }
            .glh-commit.current { border-color: rgba(94, 230, 168, 0.45); }
            .glh-commit-top {
                display: flex;
                align-items: baseline;
                gap: 8px;
                justify-content: space-between;
            }
            .glh-commit-message { color: #eaf2ff; overflow-wrap: anywhere; }
            .glh-commit-hash {
                font-family: monospace;
                font-size: 11px;
                color: #7f93a8;
                flex: 0 0 auto;
            }
            .glh-commit-sub {
                display: flex;
                align-items: center;
                gap: 6px;
                flex-wrap: wrap;
                font-size: 11px;
                color: #93a4b8;
            }
            .glh-commit-changes { font-size: 11px; color: #7f93a8; }
            .glh-commit-actions { display: flex; gap: 6px; margin-top: 4px; }
            .glh-badge {
                padding: 1px 6px;
                border-radius: 8px;
                background: rgba(103, 216, 239, 0.14);
                color: #9fe6f7;
                font-size: 10px;
            }
            .glh-empty { padding: 10px 4px; color: #8fa0b4; font-size: 12px; }
            .glh-error { color: #ff9b9b; }
            .glh-btn.tiny { padding: 2px 7px; font-size: 11px; }
            .glh-incoming {
                display: flex;
                flex-direction: column;
                gap: 6px;
                padding: 8px 10px;
                border-radius: 5px;
                border: 1px solid rgba(103, 216, 239, 0.28);
                background: rgba(16, 34, 48, 0.55);
            }
            .glh-incoming-row { display: flex; flex-direction: column; gap: 2px; }
            .glh-branch-bar {
                display: flex;
                flex-wrap: wrap;
                align-items: center;
                gap: 5px;
            }
            .glh-select {
                padding: 3px 6px;
                border-radius: 4px;
                border: 1px solid rgba(120, 160, 200, 0.3);
                background: rgba(10, 18, 28, 0.7);
                color: #e8eef5;
                font-size: 11px;
                max-width: 160px;
            }
            .glh-diff {
                margin-top: 6px;
                padding-top: 6px;
                border-top: 1px solid rgba(120, 160, 200, 0.18);
                display: flex;
                flex-direction: column;
                gap: 4px;
            }
            .glh-diff-caption { font-size: 11px; color: #8fa0b4; }
            .glh-diff-row { font-size: 11px; color: #93a4b8; padding-left: 4px; }
            .glh-object {
                padding: 5px 6px;
                border-radius: 4px;
                border-left: 2px solid rgba(120, 160, 200, 0.35);
                background: rgba(10, 18, 28, 0.5);
            }
            .glh-object.added { border-left-color: rgba(94, 230, 168, 0.7); }
            .glh-object.removed { border-left-color: rgba(255, 140, 140, 0.7); }
            .glh-object-head { display: flex; align-items: center; gap: 6px; }
            .glh-object-name { color: #eaf2ff; font-size: 12px; overflow-wrap: anywhere; }
            .glh-object-summary { font-size: 11px; color: #93a4b8; margin-top: 2px; }
            .glh-badge.added { background: rgba(94, 230, 168, 0.16); color: #8ff0c2; }
            .glh-badge.removed { background: rgba(255, 140, 140, 0.16); color: #ffb3b3; }
            .glh-check { accent-color: #67d8ef; flex: 0 0 auto; }
            .glh-change {
                margin: 3px 0 0 12px;
                font-size: 11px;
                color: #a9b8c9;
                display: flex;
                flex-wrap: wrap;
                align-items: center;
                gap: 6px;
            }
            .glh-change-label { color: #d7dee6; }
            .glh-change-value { font-family: monospace; color: #8fa0b4; }
            .glh-change-detail {
                flex: 1 1 100%;
                margin-left: 10px;
                font-family: monospace;
                color: #7f93a8;
            }
            .glh-apply-bar {
                display: flex;
                gap: 6px;
                justify-content: flex-end;
                padding-top: 6px;
                border-top: 1px solid rgba(120, 160, 200, 0.18);
            }
        `;
        document.head.appendChild(style);
    }
}
