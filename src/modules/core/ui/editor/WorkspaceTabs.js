// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { canOpenFolders } from './FolderFiles.js';
import { DRAFTS_ID } from './WorkspaceStore.js';
import { captureTabStripOffset, enableTabStripWheelScroll, restoreTabStripOffset } from '../TabStripScroll.js';

const DRAG_THRESHOLD = 6;
const HOSTS = new WeakMap(); // .grid-editor element -> its EditorWindow

/** The row of workspaces along the top of an editor window. */
export class WorkspaceTabs {
    constructor(host, root) {
        this.host = host;
        this.editor = host.editor;
        this.renaming = null;
        this._drag = null;
        HOSTS.set(root, host);
        const bar = document.createElement('div');
        bar.className = 'ge-workspaces';
        const strip = this.strip = document.createElement('div');
        strip.className = 'ge-workspace-strip';
        strip.setAttribute('role', 'tablist');
        strip.setAttribute('aria-label', 'Workspaces');
        enableTabStripWheelScroll(strip);
        const add = host.button(bar, '+', () => this._addMenu(add));
        add.className = 'ge-add';
        add.title = 'New workspace or folder';
        add.setAttribute('aria-label', 'New workspace or folder');
        add.setAttribute('aria-haspopup', 'menu');
        bar.prepend(strip);
        root.appendChild(bar);
    }

    destroy() { this._drag?.end(); }

    render(records, activeId) {
        // Typing a name must survive a redraw caused by something else.
        if (this.renaming && records.some((record) => record.id === this.renaming)) return;
        this.renaming = null;
        const { strip, host } = this;
        const offset = captureTabStripOffset(strip);
        const hadFocus = strip.contains(document.activeElement);
        strip.replaceChildren();
        for (const record of records) {
            const active = record.id === activeId;
            const unsaved = this.editor.unsaved(record);
            const row = document.createElement('div');
            row.className = 'ge-workspace';
            row.dataset.id = record.id;
            row.dataset.active = String(active);
            row.dataset.unsaved = String(unsaved > 0);
            strip.appendChild(row);
            const tab = host.button(row, `${record.kind === 'folder' ? '▸ ' : ''}${record.name}`,
                () => this.editor.activate(record.id, host, { fromClick: true }));
            tab.setAttribute('role', 'tab');
            tab.setAttribute('aria-selected', String(active));
            tab.setAttribute('aria-label', record.name + (unsaved ? `, ${unsaved} unsaved` : ''));
            tab.title = `${record.name} • ${record.kind === 'folder' ? 'Folder on this computer' : 'Kept in Grid'}`
                + `${unsaved ? ` • ${unsaved} unsaved` : ''}\nDouble-click to rename, drag to move`;
            tab.tabIndex = active ? 0 : -1;
            tab.ondblclick = () => this.rename(record.id);
            tab.onkeydown = (event) => this._key(event, records, record);
            const close = host.button(row, '×', () => this.editor.close(record.id));
            close.title = `Close ${record.name} • Files and unsaved text are kept`;
            close.setAttribute('aria-label', `Close workspace ${record.name}`);
            row.onauxclick = (event) => { if (event.button === 1) this.editor.close(record.id); };
            row.oncontextmenu = (event) => {
                event.preventDefault();
                event.stopPropagation();
                this._tabMenu(event.clientX, event.clientY, record);
            };
            row.onpointerdown = (event) => this._press(event, record);
        }
        restoreTabStripOffset(strip, activeId === this._revealed ? offset : null);
        this._revealed = activeId;
        if (hadFocus) this._focus();
    }

    _focus() { this.strip.querySelector('[aria-selected=true]')?.focus(); }

    _key(event, records, record) {
        const at = records.indexOf(record);
        const next = { ArrowLeft: at - 1, ArrowRight: at + 1, Home: 0, End: records.length - 1 }[event.key];
        if (event.key === 'F2') this.rename(record.id);
        else if (event.key === 'Delete') this.editor.close(record.id);
        else if (typeof next === 'number') {
            this.editor.activate(records[(next + records.length) % records.length].id, this.host);
            this._focus();
        } else return;
        event.preventDefault();
        event.stopPropagation();
    }

    // The name is saved as it is typed, so nothing depends on how the field
    // loses focus.
    rename(id) {
        const row = [...this.strip.children].find((node) => node.dataset.id === id);
        const record = this.editor.store.get(id);
        if (!row || !record) return;
        const before = record.name;
        this.renaming = id;
        const input = document.createElement('input');
        input.value = before;
        input.maxLength = 60;
        input.setAttribute('aria-label', 'Workspace name');
        row.replaceChildren(input);
        const done = () => {
            if (this.renaming !== id) return;
            this.renaming = null;
            this.editor.renderAll();
        };
        input.oninput = () => this.editor.rename(id, input.value.trim() || before);
        input.onkeydown = (event) => {
            event.stopPropagation();
            if (event.key === 'Escape') this.editor.rename(id, before);
            if (event.key === 'Enter' || event.key === 'Escape') {
                done();
                this._focus();
            }
        };
        input.onblur = () => setTimeout(done);
        input.focus();
        input.select();
    }

    _addMenu(anchor) {
        const { host, editor } = this;
        const box = anchor.getBoundingClientRect();
        const folders = canOpenFolders();
        const recent = editor.store.recent();
        host.ui?.showContextMenu?.(box.left, box.bottom + 4, [
            { label: 'New Workspace', icon: 'grid:plus', action: () => editor.newWorkspace(host) },
            { label: folders ? 'Open Folder…' : 'Open Folder… (needs Chrome, Edge or the desktop app)',
                icon: 'grid:folder', disabled: !folders,
                action: () => void editor.openFolder(host).catch((error) => host.fail(error)) },
            ...(editor.portNotice() ? [{ separator: true }, { header: editor.portNotice() }] : []),
            ...(recent.length ? [{ separator: true }, { header: 'Recent' }] : []),
            ...recent.slice(0, 12).map((record) => {
                const unsaved = editor.unsaved(record);
                return {
                    label: record.name + (unsaved ? ` • ${unsaved} unsaved` : ''),
                    icon: record.kind === 'folder' ? 'grid:folder' : 'grid:file',
                    submenu: [
                        { label: 'Open', icon: 'grid:folder',
                            action: () => editor.reopen(record.id, host, { fromClick: true }) },
                        ...(record.id === DRAFTS_ID ? [] : [this._removeItem(record)])
                    ]
                };
            })
        ]);
    }

    _removeItem(record) {
        return record.kind === 'folder'
            ? { label: 'Forget Folder…', icon: 'grid:close',
                action: () => void this.editor.forgetFolder(record.id, this.host).catch((error) => this.host.fail(error)) }
            : { label: 'Move to Trash', icon: 'grid:delete',
                action: () => void this.editor.discardWorkspace(record.id).catch((error) => this.host.fail(error)) };
    }

    _tabMenu(x, y, record) {
        const { host, editor } = this;
        const run = (action) => () => void Promise.resolve(action()).catch((error) => host.fail(error));
        host.ui?.showContextMenu?.(x, y, [
            { header: record.name },
            { label: 'Rename', icon: 'grid:rename', action: () => this.rename(record.id) },
            host === editor.main
                ? { label: 'Move to New Window', icon: 'grid:window', action: () => editor.detach(record.id) }
                : { label: 'Move to Main Window', icon: 'grid:window', action: () => editor.moveToMain(record.id) },
            ...(record.kind === 'grid' && canOpenFolders()
                ? [{ label: 'Save to Folder…', icon: 'grid:save', action: run(() => editor.saveToFolder(record.id, host)) }] : []),
            { separator: true },
            { label: 'Close', icon: 'grid:close', action: () => editor.close(record.id) },
            ...(record.id === DRAFTS_ID || record.kind === 'folder' ? [] : [this._removeItem(record)])
        ]);
    }

    // --- Dragging ---

    // Tabs are rebuilt while a drag is in progress, so it is followed from the
    // window. Touch keeps scrolling the strip; its menu has the same moves.
    _press(event, record) {
        if (event.button !== 0 || event.pointerType === 'touch' || this.renaming || event.target.tagName === 'INPUT') return;
        const start = { x: event.clientX, y: event.clientY };
        const lifetime = new AbortController();
        const options = { signal: lifetime.signal, capture: true };
        let ghost = null;
        const end = () => {
            lifetime.abort();
            ghost?.remove();
            document.documentElement.classList.remove('ge-moving-workspace');
            this._drag = null;
        };
        this._drag?.end();
        this._drag = { end };
        window.addEventListener('pointermove', (move) => {
            if (!ghost) {
                if (Math.hypot(move.clientX - start.x, move.clientY - start.y) < DRAG_THRESHOLD) return;
                ghost = document.createElement('div');
                ghost.textContent = record.name;
                ghost.style.cssText = 'position:fixed;z-index:100001;pointer-events:none;padding:6px 12px;border-radius:6px;'
                    + 'background:#454c93;color:#fff;font:13px system-ui,sans-serif;box-shadow:0 6px 20px #0008;';
                document.body.appendChild(ghost);
                document.documentElement.classList.add('ge-moving-workspace');
            }
            move.preventDefault();
            ghost.style.left = `${move.clientX + 10}px`;
            ghost.style.top = `${move.clientY + 8}px`;
        }, options);
        window.addEventListener('pointerup', (up) => {
            const dragged = !!ghost;
            end();
            if (!dragged) return;
            // The click that follows a drag would select the tab under it.
            const swallow = (click) => { click.preventDefault(); click.stopPropagation(); };
            window.addEventListener('click', swallow, { capture: true, once: true });
            setTimeout(() => window.removeEventListener('click', swallow, { capture: true }));
            this._drop(record, up.clientX, up.clientY);
        }, options);
        window.addEventListener('pointercancel', end, options);
        // Capturing also sees fields inside the page lose focus; only Grid
        // itself losing it ends the drag.
        window.addEventListener('blur', (event) => { if (event.target === window) end(); }, options);
        window.addEventListener('keydown', (key) => { if (key.key === 'Escape') end(); }, options);
    }

    _drop(record, x, y) {
        const under = document.elementFromPoint(x, y);
        const target = HOSTS.get(under?.closest?.('.grid-editor'));
        if (!target) {
            // Letting go over this window's own title bar is not a request
            // for another window.
            if (!this.host.win.el.contains(under)) this.editor.detach(record.id, { x: x - 60, y: y - 20 });
            return;
        }
        const strip = under.closest('.ge-workspaces') ? target.workspaces.strip : null;
        if (target === this.host && !strip) return;
        const next = strip && [...strip.children].find((row) => {
            const box = row.getBoundingClientRect();
            return row.dataset.id !== record.id && x < box.left + box.width / 2;
        });
        this.editor.move(record.id, target, next?.dataset.id ?? null);
    }
}
