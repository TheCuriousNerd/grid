// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { setGridIcon } from './icons/GridIcon.js';

const DAY = 24 * 60 * 60 * 1000;
const RETENTION_DAYS = 30;
const UNDO_MS = 9000;

const css = `
.grid-trash { display:flex; flex-direction:column; height:100%; min-height:0; box-sizing:border-box;
    background:#151722; color:#dce1f4; font:13px/1.4 system-ui,sans-serif; }
.grid-trash button { font:inherit; color:inherit; background:#292d40; border:1px solid #3b4058; border-radius:6px;
    padding:6px 10px; cursor:pointer; white-space:nowrap; }
.grid-trash button:hover:not(:disabled) { background:#343a54; }
.grid-trash button:disabled { opacity:.45; cursor:default; }
.grid-trash button:focus-visible { outline:2px solid #9faafc; outline-offset:-2px; }
.grid-trash .gt-head { display:flex; gap:10px; align-items:center; padding:10px 12px; border-bottom:1px solid #313448; background:#1e2030; }
.grid-trash .gt-head p { flex:1; margin:0; color:#b6bdd6; }
.grid-trash .gt-danger { color:#ffb1b8; }
.grid-trash .gt-list { flex:1; min-height:0; overflow:auto; margin:0; padding:6px; list-style:none; }
.grid-trash .gt-row { display:flex; flex-wrap:wrap; gap:8px; align-items:center; padding:8px; border-radius:8px; }
.grid-trash .gt-row:hover { background:#1e2131; }
.grid-trash .gt-icon { flex:none; width:22px; text-align:center; color:#a5acff; }
.grid-trash .gt-text { flex:1 1 180px; min-width:0; }
.grid-trash .gt-name { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-weight:600; }
.grid-trash .gt-meta { color:#a3abc7; font-size:12px; overflow-wrap:anywhere; }
.grid-trash .gt-preview { flex:1 1 100%; min-width:0; max-height:14em; overflow:auto; margin:0;
    padding:10px; border-radius:6px; background:#10121b; white-space:pre-wrap; overflow-wrap:anywhere;
    user-select:text; font:12px/1.5 monospace; }
.grid-trash .gt-empty { margin:auto; padding:24px; text-align:center; color:#a3abc7; }
.grid-trash .gt-status { padding:8px 12px; border-top:1px solid #313448; color:#ffb1b8; }
.grid-trash .gt-status:empty { display:none; }
`;

const size = (bytes) => bytes < 1024 ? `${bytes} bytes`
    : bytes < 1024 ** 2 ? `${(bytes / 1024).toFixed(0)} KB` : `${(bytes / 1024 ** 2).toFixed(1)} MB`;

export function timeLeft(deletedAt, now = Date.now()) {
    const days = Math.ceil((deletedAt + RETENTION_DAYS * DAY - now) / DAY);
    if (days <= 0) return 'Cleared soon';
    return days === 1 ? '1 day left' : `${days} days left`;
}

/** The window over core.storage's Trash, and the Undo that follows a delete. */
export class TrashWindow {
    constructor(grid, windowManager) {
        this.grid = grid;
        this.windowManager = windowManager;
        this.win = null;
        this._moved = [];
        this._timer = null;
        this._lifetime = new AbortController();
    }

    get trash() { return this.grid.modules.get('core.storage')?.api?.trash; }

    init() {
        this.grid.modules.on('trash:changed', () => this._render?.());
        this.grid.modules.on('trash:moved', ({ items }) => {
            // Deleting a group can arrive as many small deletes. One message
            // then undoes all of them.
            this._moved.push(...items);
            clearTimeout(this._timer);
            this._timer = setTimeout(() => this._offerUndo(), 250);
        });
    }

    destroy() {
        this._lifetime.abort();
        clearTimeout(this._timer);
        this.win?.close();
    }

    open() {
        if (this.win) {
            this.win.activate();
            return this.win;
        }
        const width = Math.min(560, window.innerWidth - 20);
        const height = Math.min(480, window.innerHeight - 20);
        this.win = this.windowManager.create({
            ...this.build(), width, height,
            x: (window.innerWidth - width) / 2, y: (window.innerHeight - height) / 2
        });
        return this.win;
    }

    _offerUndo() {
        const items = this._moved.splice(0);
        if (!items.length || this._lifetime.signal.aborted) return;
        const label = items.length === 1 ? `Moved “${items[0].name}” to Trash` : `Moved ${items.length} items to Trash`;
        this.grid.modules.get('core.ui')?.api?.showNotification?.(label, UNDO_MS, {
            label: 'Undo',
            onClick: () => void this.restore(items)
        });
    }

    async restore(items) {
        const notify = (text, duration) => this.grid.modules.get('core.ui')?.api?.showNotification?.(text, duration);
        let restored = 0;
        let message = null;
        let failure = null;
        for (const item of items) {
            try {
                message = (await this.trash.restore(item.id)).message;
                restored++;
            } catch (error) {
                failure = `Could not restore “${item.name}”. ${error?.message || ''}`.trim();
            }
        }
        if (failure) notify(failure, 7000);
        else if (restored) notify(restored === 1 && message ? message : `Restored ${restored} items`, 3500);
        return !failure;
    }

    build() {
        const root = document.createElement('div');
        root.className = 'grid-trash';
        const add = (parent, tag, className = '', text = '') => {
            const node = document.createElement(tag);
            node.className = className;
            node.textContent = text;
            parent.appendChild(node);
            return node;
        };
        add(root, 'style', '', css);
        const lifetime = new AbortController();
        const confirm = (options) => this.grid.modules.get('core.ui')?.api?.confirm?.({
            ...options, signal: lifetime.signal
        });
        const run = async (action) => {
            status.textContent = '';
            try {
                await action();
            } catch (error) {
                if (!lifetime.signal.aborted) status.textContent = error?.message || 'Trash is unavailable';
            }
        };
        const button = (parent, label, action, className = '') => {
            const node = add(parent, 'button', className, label);
            node.type = 'button';
            node.onclick = () => void run(async () => {
                node.disabled = true;
                try { await action(); } finally { node.disabled = false; }
            });
            return node;
        };

        const head = add(root, 'div', 'gt-head');
        add(head, 'p', '', `Deleted items stay here for ${RETENTION_DAYS} days. This is Grid’s own Trash, separate from your computer’s.`);
        const emptyButton = button(head, 'Empty Trash…', async () => {
            const items = this.trash.list();
            const yes = await confirm({
                title: 'Empty Trash?',
                message: `Permanently delete ${items.length === 1 ? `“${items[0].name}”` : `${items.length} items`}? This cannot be undone.`,
                confirmLabel: 'Delete permanently'
            });
            if (yes && !lifetime.signal.aborted) await this.trash.empty(items.map((item) => item.id));
        }, 'gt-danger');
        const list = add(root, 'ul', 'gt-list');
        list.setAttribute('aria-label', 'Items in Trash');
        const status = add(root, 'div', 'gt-status');
        status.setAttribute('role', 'alert');

        const addPreview = (row, item, label) => {
            const toggle = button(row, 'Preview', async () => {
                if (!preview.hidden) {
                    preview.hidden = true;
                    preview.textContent = '';
                    toggle.textContent = 'Preview';
                    toggle.setAttribute('aria-expanded', 'false');
                    return;
                }
                const blob = await this.grid.modules.get('core.storage')?.api?.loadBlob(item.payload.hash);
                if (!blob) throw new Error('The saved copy is missing');
                const { text } = JSON.parse(await blob.text());
                if (typeof text !== 'string') throw new Error('This draft cannot be previewed');
                if (lifetime.signal.aborted || row.parentNode !== list) return;
                preview.textContent = text || '(Empty draft)';
                preview.hidden = false;
                toggle.textContent = 'Hide';
                toggle.setAttribute('aria-expanded', 'true');
            });
            toggle.setAttribute('aria-expanded', 'false');
            const preview = document.createElement('pre');
            preview.className = 'gt-preview';
            preview.hidden = true;
            preview.tabIndex = 0;
            preview.setAttribute('aria-label', label);
            return preview;
        };

        const render = () => {
            const trash = this.trash;
            const items = trash?.list() || [];
            emptyButton.disabled = !items.length;
            list.replaceChildren();
            if (!items.length) {
                add(list, 'li', 'gt-empty', trash?.isAvailable()
                    ? 'Trash is empty.'
                    : 'Trash could not be read, so nothing can be deleted into it right now. Reload Grid to try again.');
            }
            for (const item of items) {
                const row = add(list, 'li', 'gt-row');
                setGridIcon(add(row, 'span', 'gt-icon'), item.icon?.replace(/^grid:/, '') || 'file', { size: 18 });
                const text = add(row, 'div', 'gt-text');
                add(text, 'div', 'gt-name', item.name).title = item.name;
                const deleted = new Date(item.deletedAt).toLocaleString();
                const label = `${item.name}, deleted ${deleted}`;
                add(text, 'div', 'gt-meta', [item.from, size(item.size), `Deleted ${deleted}`, timeLeft(item.deletedAt)]
                    .filter(Boolean).join(' · '));
                const preview = item.module === 'core.ui' && item.kind === 'draft'
                    ? addPreview(row, item, label) : null;
                button(row, 'Restore', () => this.restore([item])).setAttribute('aria-label', `Restore ${label}`);
                button(row, 'Delete…', async () => {
                    const yes = await confirm({
                        title: 'Delete permanently?',
                        message: `Permanently delete “${item.name}” (deleted ${deleted})? This cannot be undone.`,
                        confirmLabel: 'Delete permanently'
                    });
                    if (yes && !lifetime.signal.aborted) await this.trash.remove(item.id);
                }, 'gt-danger').setAttribute('aria-label', `Delete ${label} permanently`);
                if (preview) row.appendChild(preview);
            }
        };
        this._render = render;
        render();
        return {
            title: 'Trash',
            content: root,
            contentPadding: false,
            minWidth: 280,
            minHeight: 200,
            // Deleted things are nobody else's business, so this window never
            // becomes an object in a shared world.
            placeable: false,
            onDispose: () => {
                lifetime.abort();
                this._render = this.win = null;
            }
        };
    }
}
