import {
    formatDiffValue,
    summarizeObjectDiff
} from '../history/HistoryDiff.js';
import { manageSvn, publishSvnVersion, reviewSvnConflicts } from './SvnReview.js';
import { describeConflict } from '../history/HistoryMerge.js';
import {
    importHistoryBackup,
    describeImport,
    HISTORY_PREVIEW_NOTE,
    saveHistoryBackup
} from './HistoryBackup.js';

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
    'git-conflict': 'Resolve conflicting files or refs in Git before merging',
    'shallow-history': 'Import a deeper clone to find the common version before merging',
    'unreadable-base': 'The commit both sides share could not be read',
    'newer-version': 'Part of that history needs a newer Grid. Open it as a new layer instead',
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
const MAX_VISIBLE_COMMITS = 400;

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

function unreadableObjects({ unreadable, missing }) {
    return `${unreadable.length === 1 ? '1 object' : `${unreadable.length} objects`} in this version could not be read.`
        + (missing.length ? ` A newer Grid may be needed (${missing.join(', ')}).` : '');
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
        this._lifecycle = new AbortController();
        this._bodies = new Set();
    }

    get spaces() { return this.grid.modules.get('core.spaces'); }
    get users() { return this.grid.modules.get('core.users'); }

    init() {
        this._destroyed = false;
        this._lifecycle = new AbortController();
        this._injectStyles();
        this._unregisterKind = this.windowManager?.registerKind?.(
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
            'layer-history:checkpoints-changed',
            'layer-history:forked',
            'layer-history:imported',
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
        this._lifecycle.abort();
        this._unregisterKind?.();
        this._unregisterKind = null;
        for (const body of this._bodies) body._glhAbort?.abort();
        this._bodies.clear();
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
        content._glhAbort = new AbortController();
        this._bodies.add(content);
        this._render(content);

        return {
            title: this._windowTitle(layerId),
            content,
            width: 520,
            height: 500,
            contentPadding: false,
            resizable: true,
            onDispose: () => {
                content._glhAbort.abort();
                this._bodies.delete(content);
            }
        };
    }

    _windowTitle(layerId) {
        const name = this.spaces?.api?.getLayerInfo?.(layerId)?.name || `Layer ${layerId}`;
        return `Version history · ${name}`;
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
        root._glhCancelReview?.();
        const api = this.spaces?.api;
        const layerId = Number(root.dataset.layerId);
        const draft = root.querySelector('.glh-message-input');
        const editingMessage = draft && document.activeElement === draft;
        const selection = editingMessage ? [draft.selectionStart, draft.selectionEnd] : null;
        if (draft) root._glhDraft = draft.value;
        const previousList = root.querySelector('.glh-list');
        if (previousList) root._glhScroll = previousList.scrollTop;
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
        if (editingMessage) {
            const input = root.querySelector('.glh-message-input');
            input?.focus?.({ preventScroll: true });
            if (selection) input?.setSelectionRange?.(...selection);
        }

        const incoming = refs.canRevert ? (api.listIncomingHistory?.() || []) : [];
        if (incoming.length) root.appendChild(this._buildIncoming(root, layerId, incoming));

        const list = document.createElement('div');
        list.className = 'glh-list';
        list.setAttribute('aria-label', 'Version history');
        list.setAttribute('aria-busy', 'true');
        const loading = document.createElement('div');
        loading.className = 'glh-empty';
        loading.textContent = 'Reading history…';
        list.appendChild(loading);
        root.appendChild(list);

        void this._fillCommits(root, list, layerId, refs, generation);
    }

    async _fillCommits(root, list, layerId, refs, generation) {
        let commits = [];
        let checkpoints = [];
        let failed = false;
        try {
            commits = await this.spaces?.api?.listLayerCommits?.(
                layerId,
                { limit: (root._glhLimit || COMMIT_PAGE_SIZE) + 1 }
            ) || [];
            checkpoints = await this.spaces?.api?.listLayerCheckpoints?.(layerId) || [];
        } catch (error) {
            console.warn('[UI] Could not read layer history:', error);
            failed = true;
        }

        // A read that finished after a newer render started belongs to a world
        // that no longer exists on screen.
        if (this._destroyed || generation !== root._glhGeneration || !root.isConnected) return;

        list.innerHTML = '';
        list.setAttribute('aria-busy', 'false');
        if (failed) {
            const error = document.createElement('div');
            error.className = 'glh-empty glh-error';
            error.textContent = 'Could not read this layer\'s history.';
            list.appendChild(error);
            list.appendChild(this._smallButton('Try again', () => this._render(root)));
            return;
        }
        if (!commits.length && !checkpoints.length) {
            const empty = document.createElement('div');
            empty.className = 'glh-empty';
            empty.textContent = refs.canCommit
                ? 'Your history starts here. Describe your changes above and record the first version.'
                : layerId < 0
                    ? 'Version history stays with this layer\'s owner. Fork the layer to change your own copy.'
                    : 'This layer has no recorded history yet.';
            list.appendChild(empty);
            return;
        }

        const limit = root._glhLimit || COMMIT_PAGE_SIZE;
        const hasMore = commits.length > limit;
        commits = commits.slice(0, limit);
        const heading = document.createElement('div');
        heading.className = 'glh-list-heading';
        heading.textContent = commits.length
            ? `VERSION HISTORY · ${commits.length}${hasMore ? '+' : ''}`
            : `CHECKPOINTS · ${checkpoints.length}`;
        list.appendChild(heading);
        const now = Date.now();
        const oldest = hasMore ? commits.at(-1).committedAt : -Infinity;
        const rows = [...commits];
        // Beside the versions they were taken between; a version's place in
        // the list comes from its parent, so only checkpoints move by date.
        for (const checkpoint of checkpoints) {
            if (checkpoint.committedAt < oldest || rows.some(({ hash }) => hash === checkpoint.hash)) continue;
            const at = rows.findIndex((row) => row.committedAt <= checkpoint.committedAt);
            rows.splice(at < 0 ? rows.length : at, 0, checkpoint);
        }
        for (const commit of rows) {
            list.appendChild(this._buildCommitRow(root, layerId, refs, commit, now));
        }

        if (hasMore) {
            const more = this._smallButton('Load older versions', () => {
                root._glhLimit = Math.min(limit + COMMIT_PAGE_SIZE, MAX_VISIBLE_COMMITS);
                this._render(root);
            });
            more.className += ' glh-load-more';
            if (limit >= MAX_VISIBLE_COMMITS) {
                more.disabled = true;
                more.textContent = `Showing the latest ${MAX_VISIBLE_COMMITS} versions`;
            }
            list.appendChild(more);
        }
        list.scrollTop = root._glhScroll || 0;
        if (root._glhFocusHash) {
            const row = [...list.querySelectorAll('.glh-commit')]
                .find(node => node.dataset.commitHash === root._glhFocusHash);
            row?.querySelector('.glh-btn')?.focus?.({ preventScroll: true });
            delete root._glhFocusHash;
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
            : layerId < 0 ? 'kept by its owner' : refs.checkpoints?.length ? 'only checkpoints yet' : 'no history yet';
        const eyebrow = document.createElement('div');
        eyebrow.className = 'glh-eyebrow';
        eyebrow.textContent = 'LAYER SOURCE CONTROL ';
        const preview = document.createElement('span');
        preview.className = 'glh-badge glh-preview';
        preview.textContent = 'Preview';
        preview.title = HISTORY_PREVIEW_NOTE;
        eyebrow.appendChild(preview);
        meta.className += ' glh-branch-badge';
        const identity = document.createElement('div');
        identity.className = 'glh-identity';
        identity.append(title, meta);
        header.append(eyebrow, identity);

        const upstream = refs.upstream;
        if (upstream) {
            const lineage = document.createElement('div');
            lineage.className = 'glh-note';
            lineage.textContent = `Forked from ${this._displayName(upstream.ownerPublicKey)}`
                + `${upstream.commit ? ` · ${shortHash(upstream.commit)}` : ''}`;
            header.appendChild(lineage);
        }

        header.appendChild(this._buildBranchBar(root, layerId, refs));

        if (!refs.canCommit) {
            const readOnly = document.createElement('div');
            readOnly.className = 'glh-note';
            if (refs.newerFormat?.length) {
                readOnly.className += ' glh-warning';
                readOnly.textContent = 'This history was written by a newer version of Grid. You can view it; '
                    + 'update Grid to change it.';
            } else readOnly.textContent = 'Read-only: only this layer\'s owner can record or revert it.';
            header.appendChild(readOnly);
            return header;
        }

        const form = document.createElement('div');
        form.className = 'glh-commit-form';

        const input = document.createElement('input');
        input.className = 'glh-input glh-message-input';
        input.type = 'text';
        input.maxLength = 200;
        input.placeholder = 'What changed?';
        input.setAttribute('aria-label', 'Commit message');
        input.value = root._glhDraft || '';
        input.oninput = () => { root._glhDraft = input.value; };

        const button = document.createElement('button');
        button.className = 'glh-btn primary';
        button.type = 'button';
        button.textContent = 'Record version';
        input.disabled = button.disabled = root._glhCommitting === true;

        const status = document.createElement('div');
        status.className = 'glh-status';
        status.setAttribute('role', 'status');
        status.textContent = root._glhCommitStatus || '';

        const commit = async () => {
            if (root._glhCommitting || this._destroyed) return;
            root._glhCommitting = true;
            button.disabled = true;
            input.disabled = true;
            root._glhCommitStatus = status.textContent = 'Recording…';
            try {
                const result = await this.spaces?.api?.commitLayer?.(layerId, {
                    message: input.value.trim()
                });
                if (!result) {
                    root._glhCommitStatus = 'Could not record this layer\'s history.';
                } else if (!result.committed) {
                    root._glhCommitStatus = 'No changes since the last commit.';
                } else {
                    input.value = '';
                    root._glhDraft = '';
                    const currentInput = root.querySelector('.glh-message-input');
                    if (currentInput) currentInput.value = '';
                    root._glhCommitStatus = '';
                }
            } catch (error) {
                console.warn('[UI] Layer commit failed:', error);
                root._glhCommitStatus = 'Could not record this layer\'s history.';
            } finally {
                root._glhCommitting = false;
                button.disabled = false;
                input.disabled = false;
                this._refreshAll();
            }
        };
        button.onclick = commit;
        input.onkeydown = (event) => {
            if (event.key === 'Enter') {
                event.preventDefault();
                event.stopPropagation();
                if (!event.isComposing) void commit();
            }
        };

        form.append(input, button);
        header.append(form, status);
        return header;
    }

    /**
     * Branch picker plus the lineage actions.
     *
     * Switching branches replaces the layer's objects, so a switch that would
     * discard unrecorded work asks first rather than after. Fork and Back up
     * are read-only against the source, so a visitor keeps them; only the
     * owner sees the controls that write.
     */
    _buildBranchBar(root, layerId, refs) {
        const section = document.createElement('details');
        section.className = 'glh-tools';
        section.open = root._glhToolsOpen === true;
        section.ontoggle = () => { root._glhToolsOpen = section.open; };
        const summary = document.createElement('summary');
        summary.textContent = 'Branches & sharing';
        section.appendChild(summary);
        const bar = document.createElement('div');
        bar.className = 'glh-branch-bar';
        section.appendChild(bar);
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
            const input = document.createElement('input');
            input.className = 'glh-input glh-branch-name';
            input.placeholder = 'New branch name';
            input.maxLength = 80;
            input.setAttribute('aria-label', 'New branch name');
            const create = this._smallButton('Create branch', async () => {
                if (!input.value.trim()) { input.focus?.(); return; }
                await this.spaces?.api?.createLayerBranch?.(layerId, input.value.trim());
                this._refreshAll();
            });
            bar.append(input, create);
        }

        bar.appendChild(this._smallButton('Fork', async () => {
            try {
                const forkId = await this.spaces?.api?.forkLayer?.(layerId, {});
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
            bar.appendChild(this._smallButton('Back up…', () => this._backUp(root, layerId)));
        }
        if (refs.canRevert) {
            bar.appendChild(this._smallButton('Import…', () => this._importBackup()));
            if (refs.head && globalThis.gridDesktop?.prepareSvnPublish) {
                bar.appendChild(this._smallButton('Manage SVN…', () =>
                    manageSvn(this.grid, this._lifecycle.signal, () => this.spaces.api.layerSvnStatus(layerId))));
                bar.appendChild(this._smallButton('Publish to SVN…', () =>
                    publishSvnVersion(this.grid, this._lifecycle.signal, (...args) => api.publishLayerSvn(layerId, ...args))));
            }
            if (globalThis.gridDesktop?.readSvnHistory) {
                bar.appendChild(this._smallButton('Open SVN…', () => this._importBackup('svn')));
            }
            if (globalThis.gridDesktop?.importHistoryRepository) {
                bar.appendChild(this._smallButton('Open Git…', () => this._importBackup(true)));
            }
        }
        return section;
    }

    _smallButton(label, onClick) {
        const button = document.createElement('button');
        button.className = 'glh-btn tiny';
        button.type = 'button';
        button.textContent = label;
        button.onclick = async () => {
            if (button.disabled || this._destroyed) return;
            button.disabled = true;
            try { await onClick(); }
            catch (error) { this._notify(error?.message || 'The action could not be completed.'); }
            finally { button.disabled = false; }
        };
        return button;
    }

    async _changeState(layerId, commitHash) {
        const api = this.spaces?.api;
        const refs = api?.getLayerHistory?.(layerId);
        if (!refs?.canRevert) return null;
        const diff = await api.diffLayerAgainstCommit?.(layerId, commitHash);
        if (!diff?.liveTreeHash || this._destroyed || api !== this.spaces?.api) return null;
        return { api, key: JSON.stringify({ refs, diff,
            user: this.users?.api?.getCurrentUser?.()?.publicKey }) };
    }

    async _stateStillCurrent(before, layerId, commitHash, root) {
        if (!before || this._destroyed || root?._glhAbort?.signal.aborted) return false;
        const after = await this._changeState(layerId, commitHash);
        if (this._destroyed || root?._glhAbort?.signal.aborted) return false;
        if (!after || before.api !== after.api || before.key !== after.key) {
            this._notify('The layer changed while you were reviewing. Review it again before applying.');
            this._refreshAll();
            return false;
        }
        return true;
    }

    async _confirmChange(layerId, commitHash, message, confirmLabel, root) {
        const before = await this._changeState(layerId, commitHash);
        if (!before) return false;
        const accepted = await this.grid.modules.get('core.ui')?.api?.confirm?.({
            title: confirmLabel,
            message,
            confirmLabel,
            signal: root?._glhAbort?.signal || this._lifecycle.signal
        });
        return accepted === true && await this._stateStillCurrent(before, layerId, commitHash, root);
    }

    async _checkout(root, layerId, target) {
        try {
            const refs = this.spaces?.api?.getLayerHistory?.(layerId);
            const hash = refs?.branches?.[target] || target;
            if (!await this._confirmChange(layerId, hash,
                `Switch to “${target}”? This replaces the layer with that branch's recorded version. `
                + 'Changes you have not recorded leave the layer, and stay in a checkpoint.', 'Switch branch', root)) {
                this._refreshAll();
                return;
            }
            const result = await this.spaces?.api?.checkoutLayerHistory?.(layerId, target, { force: true });
            if (!result?.ok) this._notify(result?.reason === 'checkpoint-failed'
                ? 'Could not save a checkpoint. Your layer was left unchanged.'
                : 'Could not switch to that branch');
        } catch (error) {
            this._notify(error?.message || 'Could not switch to that branch');
        }
        this._refreshAll();
    }

    async _backUp(root, layerId) {
        const signal = root._glhAbort?.signal || this._lifecycle.signal;
        try {
            const saved = await saveHistoryBackup(
                this.grid,
                (options) => this.spaces?.api?.exportLayerHistoryRepository?.(layerId, options),
                signal,
                { onPreparing: () => this._notify('Preparing the backup…') }
            );
            if (saved && !this._destroyed) this._notify(`Saved ${saved}`);
        } catch (error) {
            if (!signal.aborted) this._notify(error?.message || 'Could not save this backup');
        }
    }

    async _importBackup(repository = false) {
        try {
            const result = await importHistoryBackup(this.grid, this._lifecycle.signal, repository,
                (file, options) => this.spaces?.api?.importLayerHistoryFile?.(file, options));
            if (result) this._notify(describeImport(result));
        } catch (error) {
            console.warn('[UI] Could not import layer history:', error);
            this._notify(error?.message || 'Could not import that file');
        }
        this._refreshAll();
    }

    // Leaves this layer alone, so it is the way to open a version that cannot
    // replace it, and to restore a backup.
    async _openAsNewLayer(sourceLayerId, commitHash, importId, importedBranch) {
        const options = { commit: commitHash, importId, importedBranch };
        const api = this.spaces?.api;
        let layerId;
        try {
            layerId = await api?.forkLayer?.(sourceLayerId, options);
        } catch (error) {
            if (error?.code !== 'RESTORE_ID_COLLISION' || this._destroyed) throw error;
            const accepted = await this.grid.modules.get('core.ui')?.api?.confirm?.({
                title: 'Copy this snapshot only?',
                message: error.message + ' A copy starts a new history without the other versions or branches. The backup stays in Imported history.',
                confirmLabel: 'Copy snapshot only',
                signal: this._lifecycle.signal
            });
            if (accepted !== true || this._destroyed || api !== this.spaces?.api) return;
            layerId = await api.forkLayer(sourceLayerId, { ...options, snapshotOnly: true });
        }
        const opened = Number.isSafeInteger(layerId) && layerId >= 0;
        this._notify(opened
            ? `Opened as “${this.spaces?.api?.getLayerInfo?.(layerId)?.name || `Layer ${layerId}`}”`
            : 'Could not open this version');
        this._refreshAll();
    }

    /**
     * Imported history waiting for review.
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
            from.textContent = [
                entry.svn ? 'SVN · examined r' + entry.svn.peg : 'Git backup', entry.detached ? 'Detached HEAD' : entry.branch, shortHash(entry.head)
            ].filter(Boolean).join(' · ');
            row.append(label, from);

            const actions = document.createElement('div');
            actions.className = 'glh-commit-actions';
            actions.append(
                this._smallButton('Review', () => {
                    root.dataset.expandedCommit = entry.head;
                    root._glhSelected = new Set();
                    this._render(root);
                }),
                this._smallButton('Open as new layer', () => this._openAsNewLayer(null, entry.head, entry.importId, entry.branch)),
                this._smallButton('Merge', () => this._merge(root, layerId, entry.head, entry.importId)),
                this._smallButton('Discard', async () => {
                    const api = this.spaces?.api;
                    const signal = root._glhAbort?.signal || this._lifecycle.signal;
                    const { head, importId, branch } = entry;
                    const accepted = await this.grid.modules.get('core.ui')?.api?.confirm?.({
                        title: 'Discard imported history?',
                        message: `Discard “${branch || entry.label || shortHash(head)}”? Versions kept only by this import may be permanently deleted during cleanup.`,
                        confirmLabel: 'Discard',
                        signal
                    });
                    if (accepted !== true || signal.aborted || this._destroyed || api !== this.spaces?.api) return;
                    if (!api?.listIncomingHistory?.().some(item => item.head === head
                        && item.importId === importId && item.branch === branch)) return;
                    await api.discardIncomingHistory?.(head, importId, branch);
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

    async _merge(root, layerId, theirCommit, importId) {
        const scope = importId ? { importId } : {};
        const status = root.querySelector('.glh-status');
        const setStatus = (text) => {
            const target = [...root.querySelectorAll('.glh-status')]
                .find((node) => node.dataset.mergeStatus === theirCommit) || status;
            if (!target) return;
            target.textContent = text;
            target.scrollIntoView?.({ block: 'nearest' });
        };

        if (!await this._confirmChange(layerId, theirCommit,
            'Merge this history into the current layer? Conflicting changes will be reviewed before they are applied.',
            'Merge history', root)) return;
        setStatus('Merging…');
        let result = null;
        try {
            let allowUnrelated = false;
            result = await this.spaces?.api?.mergeLayerCommit?.(layerId, theirCommit, scope);
            if (result?.reason === 'unrelated') {
                const count = result.adds === 1 ? 'its 1 object' : `its ${result.adds} objects`;
                if (!await this._confirmChange(layerId, theirCommit,
                    `This history has nothing in common with this layer, so merging adds ${count} beside yours. `
                    + 'To keep them apart, cancel and choose Open as new layer.',
                    'Add objects', root)) {
                    setStatus('Not merged');
                    return;
                }
                allowUnrelated = true;
                result = await this.spaces?.api?.mergeLayerCommit?.(layerId, theirCommit, { allowUnrelated, ...scope });
            }
            if (result?.reason === 'conflicts') {
                const before = await this._changeState(layerId, theirCommit);
                const signal = root._glhAbort?.signal || this._lifecycle.signal;
                const resolutions = result.svn ? await reviewSvnConflicts(this.grid, result.conflicts, signal)
                    : await this._askConflictResolutions(root, result);
                if (!resolutions) {
                    setStatus(`${result.conflicts.length} conflict(s) — not merged`);
                    return;
                }
                if (!await this._stateStillCurrent(before, layerId, theirCommit, root)) return;
                result = await this.spaces?.api?.mergeLayerCommit?.(layerId, theirCommit, { resolutions, allowUnrelated, reviewedHead: result.ourHead, signal, ...scope });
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
            setStatus(result?.detail || MERGE_FAILURES[result?.reason] || 'Could not merge this history');
            return;
        }
        this._notify(`Merged ${shortHash(theirCommit)}`);
        this._refreshAll();
    }

    // A visible, cancellable review keeps every choice together in the window.
    _askConflictResolutions(root, result) {
        root._glhCancelReview?.();
        return new Promise(resolve => {
            const panel = document.createElement('div');
            panel.className = 'glh-conflicts';
            const heading = document.createElement('div');
            heading.className = 'glh-title';
            heading.textContent = `Resolve ${result.conflicts.length} conflict(s)`;
            panel.appendChild(heading);
            const picks = [];
            for (const conflict of result.conflicts) {
                const row = document.createElement('label');
                row.className = 'glh-conflict-row';
                const text = document.createElement('span');
                text.textContent = describeConflict(conflict, result.names);
                const select = document.createElement('select');
                select.className = 'glh-select';
                select.setAttribute('aria-label', describeConflict(conflict, result.names));
                for (const [value, label] of [['', 'Choose a version…'], ['ours', 'Keep ours'], ['theirs', 'Use theirs']]) {
                    const option = document.createElement('option');
                    option.value = value;
                    option.textContent = label;
                    select.appendChild(option);
                }
                row.append(text, select);
                panel.appendChild(row);
                picks.push({ id: conflict.id, select });
            }
            const signal = root._glhAbort?.signal || this._lifecycle.signal;
            let settled = false;
            const finish = value => {
                if (settled) return;
                settled = true;
                signal.removeEventListener('abort', cancel);
                root._glhCancelReview = null;
                panel.remove();
                resolve(value);
            };
            const cancel = () => finish(null);
            root._glhCancelReview = cancel;
            const apply = this._smallButton('Merge selected versions', () => {
                if (picks.every(({select}) => select.value)) {
                    finish(Object.fromEntries(picks.map(({id, select}) => [id, select.value])));
                }
            });
            apply.disabled = true;
            for (const {select} of picks) select.onchange = () => {
                apply.disabled = !picks.every(({select}) => select.value);
            };
            const actions = document.createElement('div');
            actions.className = 'glh-commit-actions';
            actions.append(this._smallButton('Cancel merge', cancel), apply);
            panel.appendChild(actions);
            signal.addEventListener('abort', cancel, { once: true });
            if (signal.aborted || this._destroyed) { cancel(); return; }
            root.appendChild(panel);
            picks[0]?.select.focus?.();
        });
    }

    _buildCommitRow(root, layerId, refs, commit, now) {
        const row = document.createElement('div');
        const listed = commit.automatic !== undefined;
        row.className = `glh-commit${commit.hash === refs.head ? ' current' : ''}${listed ? ' checkpoint' : ''}`;
        row.dataset.commitHash = commit.hash;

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
        if (commit.hash === refs.head) {
            const current = document.createElement('span');
            current.className = 'glh-badge glh-current';
            current.textContent = 'Current';
            top.appendChild(current);
        }

        const sub = document.createElement('div');
        sub.className = 'glh-commit-sub';
        const author = commit.source?.type === 'svn'
            ? `SVN r${commit.source.revision} · ${commit.source.author || 'Unknown'} (unverified)`
            : commit.source?.type === 'git'
            ? `${commit.source.author || 'Someone'}, in Git`
            : this._displayName(commit.authorPublicKey);
        const assistance = commit.source?.type === 'agent' ? ' · Agent-assisted' : '';
        sub.textContent = `${author}${assistance} · ${formatCommitTime(commit.committedAt, now)}`;
        sub.title = Number.isFinite(commit.committedAt)
            ? new Date(commit.committedAt).toLocaleString() : 'Unknown time';
        if (commit.checkpoint) {
            const badge = document.createElement('span');
            badge.className = 'glh-badge';
            badge.textContent = commit.automatic === false ? 'kept checkpoint' : 'checkpoint';
            sub.appendChild(badge);
        }
        if (commit.signed === false) {
            const badge = document.createElement('span');
            badge.className = 'glh-badge glh-warning';
            badge.textContent = 'not signed';
            badge.title = 'Nothing proves who made this version';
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
        // Its place in the timeline is readable even when its contents are not.
        if (commit.access === 'timeline') {
            changes.className += ' glh-warning';
            changes.textContent = `Needs a newer Grid to open (${commit.missing.join(', ')})`;
            return row;
        }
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
            root._glhFocusHash = commit.hash;
            this._render(root);
        };
        actions.appendChild(details);

        if (refs.canRevert && commit.hash !== refs.head) {
            actions.appendChild(this._buildRevertButton(layerId, commit, root));
        }
        if (expanded && refs.canCommit) {
            actions.appendChild(this._smallButton('Open as new layer', () => (
                this._openAsNewLayer(layerId, commit.hash)
            )));
        }
        if (listed && refs.canCommit) {
            const api = this.spaces?.api;
            actions.append(
                this._smallButton(commit.automatic ? 'Keep' : 'Stop keeping', () => (
                    api?.keepLayerCheckpoint?.(layerId, commit.hash, commit.automatic)
                )),
                this._smallButton('Delete', async () => {
                    if (await this._confirmChange(layerId, commit.hash,
                        `Delete the checkpoint “${commit.message || shortHash(commit.hash)}”? `
                        + 'Your layer and its recorded versions are not affected.',
                        'Delete checkpoint', root)) await api?.deleteLayerCheckpoint?.(layerId, commit.hash);
                })
            );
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
        let access = null;
        try {
            access = await api?.inspectLayerCommitAccess?.(commit.hash);
            diff = live
                ? await api?.diffLayerAgainstCommit?.(layerId, commit.hash)
                : await api?.diffLayerCommit?.(commit.hash);
        } catch (error) {
            console.warn('[UI] Could not diff a layer commit:', error);
        }
        if (this._destroyed || generation !== root._glhGeneration || !target.isConnected) return;

        target.innerHTML = '';
        if (diff?.shallow) {
            target.textContent = 'Import a deeper clone to compare this version with its parent.';
            return;
        }
        if (access?.level === 'view') {
            const warning = document.createElement('div');
            warning.className = 'glh-diff-caption glh-warning';
            warning.textContent = access.unreadable
                ? `${unreadableObjects(access)} This version cannot replace the layer.`
                : `Made with newer versions of: ${access.missing.join(', ')}. `
                    + 'Those parts may not show or run here. You can open this as a new layer, where they are '
                    + 'kept as they are, but it cannot replace this one.';
            target.appendChild(warning);
        }

        if (!diff) {
            const error = document.createElement('div');
            error.className = 'glh-empty glh-error';
            error.textContent = access?.level === 'timeline'
                ? `Needs a newer Grid to open (${access.missing.join(', ')})`
                : 'Could not compare this commit.';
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
            empty.textContent = access?.unreadable
                ? 'Nothing else differs.'
                : (live ? 'The layer already matches this commit.' : 'No object changes.');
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
            row.appendChild(this._buildChangeRow(layerId, commit, object, change, live, root));
        }
        return row;
    }

    _buildChangeRow(layerId, commit, object, change, live, root) {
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
                if (revert.disabled) return;
                revert.disabled = true;
                revert.textContent = 'Reverting…';
                try {
                    if (!await this._confirmChange(layerId, commit.hash,
                        `Restore “${change.label || 'this component'}” on “${object.name}” from ${shortHash(commit.hash)}?`,
                        'Restore component', root)) return;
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
            if (!ids.length || apply.disabled) return;
            apply.disabled = true;
            apply.textContent = 'Applying…';
            try {
                if (!await this._confirmChange(layerId, commit.hash,
                    `Apply ${ids.length} selected object(s) from ${shortHash(commit.hash)}? `
                    + 'The selected objects will be restored, overwritten or deleted as shown in the comparison.',
                    'Apply selected objects', root)) return;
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
        if (this._destroyed) return;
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
        target.textContent = summary.shallow
            ? 'Parent unavailable · import more history to compare'
            : summarizeChanges(summary) || 'no object changes';
    }

    _buildRevertButton(layerId, commit, root) {
        const revert = document.createElement('button');
        revert.className = 'glh-btn glh-restore';
        revert.type = 'button';
        revert.textContent = 'Restore version';
        revert.title = 'Restore the whole layer; a new commit preserves the existing history';
        revert.onclick = async () => {
            if (revert.disabled || this._destroyed) return;
            revert.disabled = true;
            try {
                const access = await this.spaces?.api?.inspectLayerCommitAccess?.(commit.hash);
                if (access && access.level !== 'full') {
                    this._notify(access.unreadable ? unreadableObjects(access) : access.level === 'view'
                        ? `This version uses newer parts (${access.missing.join(', ')}). Open it as a new layer instead.`
                        : 'This version cannot be opened here.');
                    return;
                }
                if (!await this._confirmChange(layerId, commit.hash,
                    `Restore “${commit.message || shortHash(commit.hash)}”? This replaces the whole layer. `
                    + 'A checkpoint of how it is now is kept. The restore is recorded as a new commit, so previous versions stay in history.',
                    'Restore version', root)) return;
                revert.textContent = 'Restoring…';
                const ok = await this.spaces?.api?.revertLayerToCommit?.(layerId, commit.hash, { force: true });
                if (!ok) this._notify('Could not restore this layer');
            } catch (error) {
                console.warn('[UI] Layer restore failed:', error);
                this._notify('Could not restore this layer');
            } finally {
                revert.disabled = false;
                revert.textContent = 'Restore version';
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
            .glh-commit.checkpoint { opacity: 0.85; border-style: dashed; }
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
            /* Compact managed-window layout: only the timeline scrolls. */
            .glh-body {
                box-sizing: border-box;
                height: 100%; min-height: 0; overflow: hidden;
                padding: 0; gap: 0;
                background: #111923;
                font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
                line-height: 1.45;
                color-scheme: dark;
            }
            .glh-header { flex: 0 0 auto; padding: 18px 20px 14px; gap: 10px; background: #16212e; }
            .glh-eyebrow, .glh-list-heading { font-size: 10px; font-weight: 650; letter-spacing: .09em; color: #94a8bd; }
            .glh-identity { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
            .glh-title { font-size: 18px; font-weight: 600; line-height: 1.3; overflow-wrap: anywhere; min-width: 0; }
            .glh-branch-badge { padding: 3px 8px; border: 1px solid #345068; border-radius: 6px; color: #a5d9ed; overflow-wrap: anywhere; }
            .glh-note { color: #b0becd; }
            .glh-warning { color: #ffd08a; }
            .glh-commit-form { gap: 8px; }
            .glh-input { border-radius: 6px; padding: 8px 10px; background: #0f1822; border-color: #35485a; }
            .glh-input::placeholder { color: #8e9fb0; }
            .glh-btn { border-radius: 6px; padding: 6px 10px; min-height: 30px; background: #213142; border-color: #3a4c5e; line-height: 1.3; }
            .glh-btn.primary { background: #225a6b; border-color: #39788a; color: #e5f9ff; font-weight: 600; }
            .glh-btn.primary:hover:not(:disabled) { background: #2b6e80; }
            .glh-btn.tiny { padding: 5px 8px; }
            .glh-btn:focus-visible, .glh-input:focus-visible, .glh-select:focus-visible,
            .glh-tools summary:focus-visible, .glh-check:focus-visible { outline: 2px solid #8bdcf2; outline-offset: 3px; }
            .glh-status { min-height: 0; color: #f2c386; }
            .glh-status:empty { display: none; }
            .glh-tools { font-size: 11px; color: #a9bed2; }
            .glh-tools summary { width: fit-content; cursor: pointer; padding: 3px 0; border-radius: 3px; }
            .glh-tools[open] summary { margin-bottom: 8px; }
            .glh-branch-bar { gap: 8px; }
            .glh-branch-name { flex: 1 1 140px; width: 140px; padding: 6px 8px; }
            .glh-select { min-height: 30px; border-radius: 6px; border-color: #35485a; max-width: 100%; }
            .glh-list { padding: 16px 20px 20px; gap: 0; scrollbar-width: thin; scrollbar-color: #405269 transparent; }
            .glh-list-heading { padding-bottom: 14px; }
            .glh-commit {
                position: relative; flex: 0 0 auto; margin-left: 6px;
                padding: 0 0 22px 22px; gap: 5px; border: 0; border-radius: 0;
                background: transparent; border-left: 1px solid #334657;
            }
            .glh-commit:last-child { padding-bottom: 0; border-left-color: transparent; }
            .glh-commit::before {
                content: ''; position: absolute; width: 8px; height: 8px;
                left: -5px; top: 5px; border-radius: 50%;
                border: 1px solid #8b9fb3; background: #111923;
            }
            .glh-commit.current { border-color: #334657; }
            .glh-commit.current::before { background: #8ce1bc; border-color: #8ce1bc; box-shadow: 0 0 0 4px #1c3934; }
            .glh-commit-top { justify-content: flex-start; flex-wrap: wrap; gap: 6px 8px; }
            .glh-commit-message { flex: 1 1 180px; font-size: 13px; font-weight: 550; }
            .glh-commit-hash { color: #9eb1c5; }
            .glh-preview { margin-left: 4px; letter-spacing: normal; color: #ffd08a; background: #41351f; border-radius: 4px; }
            .glh-current { color: #a8efcc; background: #224439; border-radius: 4px; }
            .glh-commit-sub { color: #b1c0cf; }
            .glh-commit-changes { color: #9eafc1; }
            .glh-commit-actions { gap: 8px; flex-wrap: wrap; margin-top: 5px; }
            .glh-commit-actions > .glh-btn { background: transparent; border-color: #344758; font-size: 11px; }
            .glh-commit-actions > .glh-btn:hover:not(:disabled) { background: #213142; }
            .glh-restore { color: #c2cbd7; }
            .glh-empty { padding: 22px 6px; line-height: 1.65; color: #b0bfd0; }
            .glh-error { color: #ffaeae; }
            .glh-load-more { align-self: center; margin-top: 4px; }
            .glh-incoming { flex: 0 0 auto; max-height: 32%; overflow: auto; margin: 12px 20px 0; }
            .glh-diff { padding: 10px; margin-top: 6px; border: 1px solid #334657; border-radius: 7px; background: #16212b; }
            .glh-diff-caption { line-height: 1.5; padding-bottom: 6px; color: #b4c3d1; }
            .glh-change-value, .glh-change-detail { overflow-wrap: anywhere; }
            .glh-object-head { flex-wrap: wrap; }
            .glh-apply-bar { flex-wrap: wrap; }
            .glh-conflicts { flex: 0 1 auto; overflow: auto; padding: 16px 20px; border-top: 1px solid #67513a; background: #28241f; }
            .glh-conflict-row { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 12px; align-items: center; }
            .glh-conflict-row > span { flex: 1 1 200px; overflow-wrap: anywhere; }
            @media (pointer: coarse) {
                .glh-tools summary { padding: 10px 12px 10px 0; }
                .glh-btn, .glh-btn.tiny, .glh-select { min-height: 38px; }
                .glh-check { width: 22px; height: 22px; }
            }
        `;
        document.head.appendChild(style);
    }
}
