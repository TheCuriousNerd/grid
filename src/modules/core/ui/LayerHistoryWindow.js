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
        this._generation = 0;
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

        const name = this.spaces?.api?.getLayerInfo?.(layerId)?.name || `Layer ${layerId}`;
        return {
            title: `History · ${name}`,
            content,
            width: 520,
            height: 520,
            resizable: true
        };
    }

    _refreshAll() {
        if (this._destroyed) return;
        for (const body of document.querySelectorAll(`.${BODY_CLASS}`)) this._render(body);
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

        if (!api?.listLayerCommits) {
            const error = document.createElement('div');
            error.className = 'glh-empty';
            error.textContent = 'Layer history is unavailable.';
            root.appendChild(error);
            return;
        }

        const refs = api.getLayerHistory?.(layerId) || {};
        root.appendChild(this._buildHeader(root, layerId, refs));

        const list = document.createElement('div');
        list.className = 'glh-list';
        const loading = document.createElement('div');
        loading.className = 'glh-empty';
        loading.textContent = 'Reading history…';
        list.appendChild(loading);
        root.appendChild(list);

        const generation = ++this._generation;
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
        if (this._destroyed || generation !== this._generation || !root.isConnected) return;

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
        void this._fillChangeSummary(changes, commit.hash, this._generation);

        if (refs.canRevert && commit.hash !== refs.head) {
            row.appendChild(this._buildRevertButton(layerId, commit));
        }
        return row;
    }

    async _fillChangeSummary(target, commitHash, generation) {
        let summary = null;
        try {
            summary = await this.spaces?.api?.summarizeLayerCommit?.(commitHash);
        } catch {
            return;
        }
        if (this._destroyed || generation !== this._generation || !target.isConnected) return;
        target.textContent = summarizeChanges(summary) || 'no object changes';
    }

    _buildRevertButton(layerId, commit) {
        const actions = document.createElement('div');
        actions.className = 'glh-commit-actions';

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
                const ok = await this.spaces?.api?.revertLayerToCommit?.(layerId, commit.hash);
                if (!ok) {
                    this.grid.modules.get('core.ui')?.api?.showNotification?.(
                        'Could not revert this layer'
                    );
                }
            } catch (error) {
                console.warn('[UI] Layer revert failed:', error);
                this.grid.modules.get('core.ui')?.api?.showNotification?.(
                    'Could not revert this layer'
                );
            } finally {
                this._refreshAll();
            }
        };

        actions.appendChild(revert);
        return actions;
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
        `;
        document.head.appendChild(style);
    }
}
