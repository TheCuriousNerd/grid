// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { languageFor } from './workspace.js';
import { baseName, canOpenFolders, parentPath } from './FolderFiles.js';
import { mountMonaco } from './monaco.js';
import { mountPreview } from './previews.js';
import { bindEditorDrops } from './drops.js';
import { WorkspaceTabs } from './WorkspaceTabs.js';
import { rankFiles } from './findFile.js';
import { captureTabStripOffset, enableTabStripWheelScroll, restoreTabStripOffset } from '../TabStripScroll.js';
import css from './styles.js';

const MAX_TREE_ENTRIES = 1000;
const MAX_FOUND = 60;

function element(parent, tag, className = '', text = '') {
    const node = document.createElement(tag);
    node.className = className;
    node.textContent = text;
    parent.appendChild(node);
    return node;
}

/**
 * One editor window: a strip of workspaces over a single code frame. It holds
 * no documents of its own. `editor` (GridEditor) decides which workspaces are
 * here; the session of the selected one holds the files.
 */
export class EditorWindow {
    constructor(editor, { x, y, activeId = null } = {}) {
        this.editor = editor;
        this.grid = editor.grid;
        this.activeId = activeId;
        this.session = null;
        this.lifetime = new AbortController();
        this.code = null;
        this.plain = false;
        this.comparing = null;
        this._shown = null;
        this._build(x, y);
    }

    get ui() { return this.grid.modules.get('core.ui')?.api; }
    get inventory() { return this.grid.modules.get('core.inventory')?.api; }
    get file() { return this.session?.active ?? null; }
    get signal() { return this.lifetime.signal; }
    get isFolder() { return this.session?.record.kind === 'folder'; }

    // --- Being the view of a session ---

    changed() { this.render(); }

    reloaded(file) {
        if (this.code) this.code.update(file);
        if (file === this._shown) this._shown = null;
        this.render();
    }

    removed(file) {
        this.code?.remove(file);
        if (file === this._shown) this._shown = null;
    }

    // A workspace that leaves this window takes its documents with it.
    release(session) {
        for (const file of [...session.files.values(), ...session.tabs]) this.removed(file);
    }

    message(text, error = false) {
        if (this.signal.aborted) return;
        this.status.dataset.error = String(error);
        this.status.textContent = text;
    }

    fail(error) {
        if (error?.name === 'AbortError') return;
        this.message(error?.message || 'Operation failed', true);
    }

    // --- Workspaces ---

    show(id) {
        this.activeId = id;
        const session = id ? this.editor.session(id) : null;
        if (session !== this.session) {
            this.session?.detach(this);
            this.session = session;
            this._endCompare();
            this._closeAsk();
            this._closeFind();
            this.browsing = false;
            this.inventoryPath = [];
            session?.attach(this);
        }
        this.render();
        if (session?.keep && !this.isFolder) session.keep();
    }

    render() {
        if (this.signal.aborted) return;
        this.workspaces.render(this.editor.recordsFor(this), this.activeId);
        this._renderTools();
        this._renderSide();
        this._renderTabs();
        this._renderFile();
    }

    button(parent, label, action, className = '') {
        const node = element(parent, 'button', className, label);
        node.type = 'button';
        node.onclick = async (event) => {
            try { await action(event); } catch (error) { this.fail(error); }
        };
        return node;
    }

    _renderTools() {
        const { session, file, isFolder } = this;
        const connected = isFolder && session.connected;
        for (const node of this.tools.children) {
            const only = node.dataset.only;
            node.hidden = !session || (only === 'grid' && isFolder) || (only === 'folder' && !isFolder);
        }
        for (const node of [this.newFileButton, this.newFolderButton, this.findButton]) node.disabled = !connected;
        this.saveButton.disabled = !session?.isDirty(file);
        this.saveAllButton.disabled = !session?.unsaved;
        const bytes = !!file && !file.pending;
        this.downloadButton.disabled = !bytes || !!file.streamOnly && !file.downloadUrl;
        this.copyButton.disabled = !bytes || !!file.streamOnly || !!file.kind && !file.blob;
        this.copyButton.title = file?.streamOnly ? 'Large files cannot be copied in the editor' : '';
    }

    // --- Side list ---

    _renderSide() {
        const { side, session } = this;
        const scroll = side.scrollTop;
        const focused = side.contains(document.activeElement) ? document.activeElement.dataset.path : null;
        side.replaceChildren();
        this.sideBox.hidden = !session;
        if (!session) return;
        if (this.browsing) this._renderInventory();
        else if (this.isFolder) this._renderTree();
        else {
            element(side, 'h3', '', session.record.name);
            for (const file of session.files) {
                const row = this.button(side, file.name, () => { this.select(file); this.code?.focus(); });
                row.title = file.name;
                row.setAttribute('aria-current', String(session.active === file));
            }
            if (!session.files.length) element(side, 'p', '', 'No files yet');
        }
        side.scrollTop = scroll;
        if (focused !== null) [...side.querySelectorAll('[data-path]')].find((row) => row.dataset.path === focused)?.focus();
    }

    _renderInventory() {
        const { side, inventoryPath: path } = this;
        element(side, 'h3', '', 'Inventory');
        this.button(side, '← Files', () => { this.browsing = false; this._renderSide(); });
        if (path.length) this.button(side, '↑ Parent folder', () => { path.pop(); this._renderSide(); });
        const items = (this.inventory?.getItems(path) || []).filter((item) => item.itemType !== 'module');
        if (!items.length) element(side, 'p', '', 'No files here');
        for (const item of items) {
            this.button(side, (item.isDirectory ? '▸ ' : '') + item.name, async () => {
                if (!item.isDirectory) return await this.editor.openTarget({ record: { path: [...path], cid: item.cid } }, this);
                path.push(item.cid);
                this._renderSide();
            });
        }
    }

    _renderTree() {
        const { side, session } = this;
        const title = element(side, 'h3', '', session.record.name);
        title.title = session.record.name;
        if (!session.connected) {
            element(side, 'p', '', 'Grid needs your OK to open this folder again after a restart.');
            this.button(side, 'Reconnect', () => this.connect(true), 'ge-primary');
            for (const file of session.files.values()) this._treeRow({ path: file.path, name: file.path }, 0);
            return;
        }
        const tree = element(side, 'div', 'ge-tree');
        tree.setAttribute('role', 'tree');
        tree.setAttribute('aria-label', `Files in ${session.record.name}`);
        const level = (path, depth) => {
            const entries = session.listings.get(path) || [];
            for (const entry of entries.slice(0, MAX_TREE_ENTRIES)) {
                this._treeRow(entry, depth, tree);
                if (entry.directory && session.expanded.has(entry.path)) level(entry.path, depth + 1);
            }
            if (entries.length > MAX_TREE_ENTRIES) {
                element(tree, 'p', '', `${(entries.length - MAX_TREE_ENTRIES).toLocaleString()} more. Use Find File.`);
            }
        };
        level('', 0);
        if (!tree.childElementCount) element(side, 'p', '', 'This folder is empty');
    }

    _treeRow(entry, depth, parent = this.side) {
        const { session } = this;
        const open = entry.directory && session.expanded.has(entry.path);
        const file = session.files.get(entry.path);
        const row = this.button(parent, `${entry.directory ? open ? '▾ ' : '▸ ' : ''}${entry.name}`, async () => {
            if (entry.directory) {
                await session.toggle(entry.path);
                this.render();
            } else await this.openPath(entry.path);
        }, 'ge-row');
        row.style.paddingLeft = `${9 + depth * 14}px`;
        row.dataset.path = entry.path;
        row.title = entry.path;
        row.setAttribute('role', 'treeitem');
        row.setAttribute('aria-level', String(depth + 1));
        if (entry.directory) row.setAttribute('aria-expanded', String(open));
        row.setAttribute('aria-current', String(session.active?.path === entry.path));
        if (session.isDirty(file)) {
            row.classList.add('ge-unsaved');
            row.setAttribute('aria-label', `${entry.name}, unsaved`);
        }
        row.oncontextmenu = (event) => {
            event.preventDefault();
            event.stopPropagation();
            if (session.connected) this._entryMenu(event.clientX, event.clientY, entry);
        };
        row.onkeydown = (event) => {
            const rows = [...parent.querySelectorAll('.ge-row')];
            const at = rows.indexOf(row);
            const next = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: rows.length - 1 }[event.key];
            const flip = entry.directory && (event.key === 'ArrowRight' && !open || event.key === 'ArrowLeft' && open);
            if (next === undefined && !flip && event.key !== 'Delete' && event.key !== 'F2') return;
            event.preventDefault();
            event.stopPropagation();
            if (flip) row.click();
            else if (event.key === 'Delete') void this._trash(entry).catch((error) => this.fail(error));
            else if (event.key === 'F2') { if (!entry.directory) this._renamePath(entry.path); } else rows[next]?.focus();
        };
    }

    _entryMenu(x, y, entry) {
        const parent = entry.directory ? entry.path : parentPath(entry.path);
        this.ui?.showContextMenu?.(x, y, [
            { header: entry.name },
            { label: 'New File Here…', icon: 'grid:plus', action: () => this._askNew(parent, false) },
            { label: 'New Folder Here…', icon: 'grid:folderAdd', action: () => this._askNew(parent, true) },
            ...(entry.directory ? [] : [{ label: 'Rename…', icon: 'grid:rename', action: () => this._renamePath(entry.path) }]),
            { separator: true },
            { label: 'Move to Trash', icon: 'grid:delete',
                action: () => void this._trash(entry).catch((error) => this.fail(error)) }
        ]);
    }

    async _trash({ path, directory = false }) {
        this.message(`Moving “${baseName(path)}” to Trash…`);
        await this.session.discard(path, directory);
        this._shown = null;
        this.render();
    }

    // A small form above the list. It lives outside the list, so redrawing
    // the files cannot take the text or the focus away.
    _ask(label, value, action) {
        this._closeAsk();
        const { ask } = this;
        ask.hidden = false;
        const form = element(ask, 'form');
        const input = element(element(form, 'label', '', label), 'input');
        input.value = value;
        const submit = element(form, 'button', 'ge-primary', 'OK');
        submit.type = 'submit';
        this.button(form, 'Cancel', () => this._closeAsk());
        form.onsubmit = async (event) => {
            event.preventDefault();
            try {
                await action(input.value);
                this._closeAsk();
            } catch (error) {
                this.fail(error);
                input.focus();
            }
        };
        input.onkeydown = (event) => {
            event.stopPropagation();
            if (event.key === 'Escape') this._closeAsk();
        };
        input.focus();
        const dot = value.lastIndexOf('.');
        input.setSelectionRange(0, dot > 0 ? dot : value.length);
    }

    _closeAsk() {
        this.ask.replaceChildren();
        this.ask.hidden = true;
    }

    _askNew(parent, directory) {
        const where = parent ? ` in ${baseName(parent)}` : '';
        this._ask(`New ${directory ? 'folder' : 'file'}${where}`, '', async (name) => {
            await this.session.create(parent, name, { directory });
            if (!directory) this.code?.focus();
        });
    }

    _renamePath(path) {
        this._ask(`Rename ${baseName(path)}`, baseName(path), (name) => this.session.rename(path, name));
    }

    // --- File tabs ---

    _renderTabs() {
        const { strip, session } = this;
        const offset = captureTabStripOffset(strip);
        const hadFocus = strip.contains(document.activeElement);
        strip.replaceChildren();
        strip.hidden = !session;
        for (const file of session?.tabs || []) {
            const active = session.active === file;
            const dirty = session.isDirty(file);
            const row = element(strip, 'div', 'ge-tab');
            row.dataset.active = String(active);
            row.dataset.unsaved = String(dirty);
            const tab = this.button(row, file.name, () => { this.select(file); this._focusTab(); });
            tab.title = file.path ?? file.name + (file.kind ? ' • Preview' : ' • Draft');
            tab.setAttribute('role', 'tab');
            tab.setAttribute('aria-selected', String(active));
            tab.setAttribute('aria-label', file.name + (dirty ? ', unsaved' : ''));
            tab.tabIndex = active ? 0 : -1;
            tab.onkeydown = (event) => {
                const at = session.tabs.indexOf(file);
                const next = { ArrowLeft: at - 1, ArrowRight: at + 1, Home: 0, End: session.tabs.length - 1 }[event.key];
                if (typeof next !== 'number') return;
                event.preventDefault();
                event.stopPropagation();
                this.select(session.tabs[(next + session.tabs.length) % session.tabs.length]);
                this._focusTab();
            };
            const close = this.button(row, '×', () => this.closeTab(file));
            close.title = `Close ${file.name}${dirty ? ' • Keeps your unsaved text' : ''}`;
            close.setAttribute('aria-label', `Close ${file.name}`);
            row.onauxclick = (event) => { if (event.button === 1) this.closeTab(file); };
        }
        restoreTabStripOffset(strip, offset);
        strip.querySelector('[data-active=true]')?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
        if (hadFocus) this._focusTab();
    }

    _focusTab() { this.strip.querySelector('[aria-selected=true]')?.focus(); }

    closeTab(file) {
        this.session.closeTab(file);
        this.render();
    }

    select(file) {
        this._endCompare();
        this.session.select(file);
        this.render();
        if (file?.pending && this.session.connected) void this.openPath(file.path).catch((error) => this.fail(error));
        else if (file && this.isFolder && this.session.connected) void this.session.sync();
    }

    async openPath(path) {
        const { session } = this;
        await session.openPath(path);
        if (this.session !== session) return;
        this._endCompare();
        this._shown = null;
        this.render();
    }

    async connect(ask) {
        const { session } = this;
        const connected = await session.connect(ask);
        if (this.session !== session || this.signal.aborted) return connected;
        this.render();
        // Browsers remember a "no" until the page is loaded again, and then
        // answer it for the person without asking.
        if (ask && !connected) throw new Error('This folder was not allowed. If Reconnect does not ask again, reload Grid first.');
        if (connected && session.active?.pending) await this.openPath(session.active.path);
        return connected;
    }

    // --- The open file ---

    _renderFile() {
        const { session, file, isFolder } = this;
        const text = !!file && !file.kind && !file.pending;
        this.header.hidden = !file || !text && !isFolder;
        this.name.readOnly = isFolder;
        if (document.activeElement !== this.name || isFolder) this.name.value = file?.path ?? file?.name ?? '';
        this.renameButton.hidden = !isFolder;
        this.revertButton.hidden = !isFolder || !session.isDirty(file) || file.deleted;
        this.deleteButton.textContent = isFolder ? 'Move to Trash' : 'Delete draft';
        for (const node of [this.renameButton, this.revertButton, this.deleteButton]) {
            node.disabled = isFolder && !session.connected;
        }
        this.frame.hidden = !text || this.plain;
        this.fallback.hidden = !text || !this.plain;
        this.empty.hidden = !!file && !file.pending;
        if (!session) this._renderStart();
        else if (file?.pending) {
            this.empty.textContent = session.connected ? 'Opening…' : 'Reconnect the folder to see this file.';
        } else {
            this.empty.textContent = isFolder ? 'Choose a file on the left, or press Find File.'
                : 'Drop files here, choose a file on the left or create a new one.';
        }
        this._renderNotice();
        const type = text ? languageFor(file.name) : '';
        this.language.textContent = text ? type === 'plaintext' ? 'Plain text' : type
            : file?.kind ? `${file.kind.toUpperCase()} · ${(file.blob?.size ?? file.size ?? 0).toLocaleString()} bytes` : '';
        if (isFolder) this._renderFolderStatus();

        if (file === this._shown) return;
        this._shown = file;
        this.position.textContent = '';
        this._disposePreview?.();
        this._disposePreview = null;
        if (text && this.code) {
            this.code.select(file, type, { path: `${this.activeId}/${file.path ?? file.name}`, project: isFolder });
        } else if (text) this.fallback.value = file.text;
        else if (file?.kind) this._disposePreview = mountPreview(this.work, file, this.editor.viewers);
    }

    // Nothing is open here: offer the ways in rather than a blank window.
    _renderStart() {
        this.empty.replaceChildren();
        const box = element(this.empty, 'div', 'ge-start');
        const record = this.editor.store.get(this.activeId);
        if (record) {
            element(box, 'p', '', this.editor.folderError || 'Opening the folder…');
            return;
        }
        element(box, 'p', '', 'No workspace is open in this window.');
        this.button(box, 'New Workspace', () => this.editor.newWorkspace(this), 'ge-primary');
        const open = this.button(box, 'Open Folder…', () => this.editor.openFolder(this));
        open.disabled = !canOpenFolders();
        for (const recent of this.editor.store.recent().slice(0, 5)) {
            this.button(box, `Reopen ${recent.name}`, () => this.editor.reopen(recent.id, this));
        }
    }

    _renderFolderStatus() {
        const { session, file } = this;
        if (!session.connected) return this.message('Reconnect the folder to open and save its files');
        if (session.failed) return;
        const others = session.unsaved - (session.isDirty(file) ? 1 : 0);
        const own = !file ? 'No open file' : file.kind ? 'Read-only preview' : file.pending ? 'Opening…'
            : session.isDirty(file) ? 'Not saved' : 'Saved';
        this.message(others ? `${own} • ${others} other unsaved` : own);
    }

    // What the person has to decide about the open file, if anything.
    _renderNotice() {
        const { notice, session, file } = this;
        notice.replaceChildren();
        const show = (message, ...actions) => {
            notice.hidden = false;
            element(notice, 'span', '', message);
            for (const [label, action] of actions) this.button(notice, label, action);
        };
        notice.hidden = true;
        if (!this.isFolder || !file || file.kind || !session.connected) return;
        if (this.comparing === file) {
            show('Left: the file on disk now. Right: your text.', ['Load theirs…', () => this._revert(file, 'Load theirs')],
                ['Keep mine', () => this.save({ overwrite: true })], ['Close', () => { this._endCompare(); this.render(); }]);
        } else if (file.deleted) {
            show('This file was deleted outside Grid. Your text is still here.',
                ['Save it again', () => this.save({ overwrite: true })],
                ['Close without saving…', () => this._abandon(file)]);
        } else if (file.conflict) {
            show('This file changed outside Grid, and you have unsaved text. Nothing has been overwritten.',
                ['Compare', () => this._compare(file)], ['Load theirs…', () => this._revert(file, 'Load theirs')],
                ['Keep mine', () => this.save({ overwrite: true })]);
        } else if (file.askEol) {
            show('This file mixes line endings. Saving has to use one kind for the whole file.',
                ['Use LF (Mac, Linux)', () => this.save({ eol: '\n' })],
                ['Use CRLF (Windows)', () => this.save({ eol: '\r\n' })],
                ['Not now', () => { file.askEol = false; this.render(); }]);
        }
    }

    async save(options) {
        const { session, file } = this;
        if (!session) return;
        if (!this.isFolder) return void session.keep();
        this._endCompare();
        if (!file) return;
        try {
            this.message('Saving…');
            const saved = await session.save(file, options);
            if (saved && this.session === session) this.message('Saved');
        } catch (error) {
            this.message(`Not saved • ${error?.message || 'The file could not be written'}`, true);
        }
        if (this.session === session) this.render();
    }

    async saveAll() {
        const { session } = this;
        if (!session) return;
        if (!this.isFolder) return void session.keep();
        try {
            const left = await session.saveAll();
            if (this.session !== session) return;
            this.render();
            if (left) this.message(`${left} file${left === 1 ? ' needs' : 's need'} your choice before saving. Look for the dot.`, true);
        } catch (error) {
            this.message(`Not everything was saved • ${error?.message || ''}`, true);
        }
    }

    async _confirm(options) {
        return await this.ui?.confirm?.({ ...options, signal: this.signal }) === true && !this.signal.aborted;
    }

    async _revert(file, label = 'Discard changes') {
        const { session } = this;
        if (!await this._confirm({
            title: `${label}?`, confirmLabel: label,
            message: `Your unsaved text in “${file.name}” will be lost and the file on disk shown instead.`
        }) || !session.files.has(file.path)) return;
        this._endCompare();
        await session.revert(file);
        this._shown = null;
        this.render();
    }

    async _abandon(file) {
        const { session } = this;
        if (!await this._confirm({
            title: 'Close without saving?', confirmLabel: 'Close without saving',
            message: `“${file.name}” no longer exists on disk. Your text here is the only copy and will be lost.`
        })) return;
        Object.assign(file, { deleted: false, savedText: file.text });
        session.closeTab(file);
        this.render();
    }

    async _compare(file) {
        const disk = await this.session.diskText(file);
        if (this.file !== file || !this.code) return;
        this.comparing = file;
        this.code.compare(disk, file.text, languageFor(file.name));
        this._renderNotice();
    }

    _endCompare() {
        if (!this.comparing) return;
        this.comparing = null;
        this.code?.endCompare();
    }

    // --- Find File ---

    async openFind() {
        const { session } = this;
        if (!this.isFolder || !session.connected || !this.find.hidden) return;
        const { find } = this;
        find.hidden = false;
        find.replaceChildren();
        const abort = this._findAbort = new AbortController();
        const input = element(find, 'input');
        input.placeholder = `Find a file in ${session.record.name}`;
        input.setAttribute('aria-label', 'Find file');
        const list = element(find, 'div', 'ge-found');
        list.setAttribute('role', 'listbox');
        let files = [...session.listings.values()].flat().filter((entry) => !entry.directory).map((entry) => entry.path);
        let note = 'Reading the folder…';
        let at = 0;
        const draw = () => {
            const found = rankFiles(files, input.value).slice(0, MAX_FOUND);
            at = Math.max(0, Math.min(at, found.length - 1));
            list.replaceChildren();
            found.forEach((path, index) => {
                const row = this.button(list, '', async () => {
                    this._closeFind();
                    await this.openPath(path);
                    this.code?.focus();
                });
                element(row, 'b', '', baseName(path));
                element(row, 'span', '', parentPath(path));
                row.tabIndex = -1;
                row.setAttribute('role', 'option');
                row.setAttribute('aria-selected', String(index === at));
            });
            if (!found.length || note) element(list, 'p', '', note || 'No matching files');
            list.children[at]?.scrollIntoView?.({ block: 'nearest' });
        };
        input.oninput = () => { at = 0; draw(); };
        input.onkeydown = (event) => {
            event.stopPropagation();
            const move = { ArrowDown: 1, ArrowUp: -1 }[event.key];
            if (move) { event.preventDefault(); at += move; draw(); }
            if (event.key === 'Enter') { event.preventDefault(); list.querySelector('[aria-selected=true]')?.click(); }
            if (event.key === 'Escape') { event.preventDefault(); this._closeFind(); this.code?.focus(); }
        };
        find.onfocusout = (event) => { if (!find.contains(event.relatedTarget) && event.relatedTarget) this._closeFind(); };
        draw();
        input.focus();
        try {
            const result = await session.folder.find(abort.signal);
            files = result.files;
            note = result.complete ? '' : `Showing the first ${files.length.toLocaleString()} files.`;
        } catch (error) {
            if (abort.signal.aborted) return;
            note = 'The folder could not be read completely.';
        }
        if (!abort.signal.aborted) draw();
    }

    _closeFind() {
        this._findAbort?.abort();
        this.find.hidden = true;
        this.find.replaceChildren();
    }

    // --- Bringing files in ---

    async openTargets(targets) {
        let failure;
        for (const target of targets) {
            if (this.signal.aborted) return;
            try {
                if (target.folder) await this.editor.addFolder(await target.folder, this);
                else await this.editor.openTarget(target, this);
            } catch (error) { failure = error; }
        }
        if (failure) this.fail(failure);
    }

    // --- Construction ---

    _build(x, y) {
        const { grid, signal } = this;
        const root = this.root = document.createElement('div');
        root.className = 'grid-editor';
        element(root, 'style', '', css);
        this.workspaces = new WorkspaceTabs(this, root);

        const tools = this.tools = element(root, 'div', 'ge-tools');
        const tool = (label, action, only) => {
            const node = this.button(tools, label, action);
            if (only) node.dataset.only = only;
            return node;
        };
        tool('+ New', () => {
            this.session.add();
            this.render();
            this.name.focus();
            this.name.select();
        }, 'grid');
        const input = element(tools, 'input');
        input.type = 'file';
        input.multiple = true;
        input.style.display = 'none';
        input.onchange = () => {
            const files = Array.from(input.files, (file) => ({ file }));
            input.value = '';
            void this.openTargets(files);
        };
        tool('Open file', () => input.click(), 'grid');
        tool('Inventory', () => {
            this.browsing = !this.browsing;
            this.inventoryPath = [];
            this._renderSide();
        }, 'grid');
        this.newFileButton = tool('New File', () => this._askNew(this._here(), false), 'folder');
        this.newFolderButton = tool('New Folder', () => this._askNew(this._here(), true), 'folder');
        this.findButton = tool('Find File', () => this.openFind(), 'folder');
        this.findButton.title = 'Ctrl/Cmd+P';
        this.saveButton = tool('Save', () => this.save(), 'folder');
        this.saveButton.title = 'Ctrl/Cmd+S';
        this.saveAllButton = tool('Save All', () => this.saveAll(), 'folder');
        this.saveAllButton.title = 'Ctrl/Cmd+Alt+S';
        this.downloadButton = tool('Download', () => this._download());
        this.copyButton = tool('Copy to Inventory', () => this._copyToInventory());
        this.copyButton.className = 'ge-save';

        const main = element(root, 'div', 'ge-main');
        this.sideBox = element(main, 'div', 'ge-side');
        this.ask = element(this.sideBox, 'div', 'ge-ask');
        this.ask.hidden = true;
        this.side = element(this.sideBox, 'div', 'ge-list');
        this.button(this.sideBox, 'Trash', () => this.ui?.openTrash?.(), 'ge-trash');
        const work = this.work = element(main, 'div', 'ge-work');
        this.strip = enableTabStripWheelScroll(element(work, 'div', 'ge-tabs'));
        this.strip.setAttribute('role', 'tablist');
        this.strip.setAttribute('aria-label', 'Open files');
        this.empty = element(work, 'div', 'ge-empty');
        this._buildHeader(work);
        this.notice = element(work, 'div', 'ge-notice');
        this.notice.setAttribute('role', 'alert');
        this.notice.hidden = true;
        this.frame = element(work, 'iframe');
        this.frame.title = 'Grid Editor code';
        const fallback = this.fallback = element(work, 'textarea');
        fallback.setAttribute('aria-label', 'Plain text editor');
        fallback.hidden = true;
        fallback.oninput = () => this._edited(fallback.value);
        this.find = element(work, 'div', 'ge-find');
        this.find.hidden = true;
        const footer = element(root, 'div', 'ge-footer');
        this.status = element(footer, 'span', 'ge-status', 'Loading editor…');
        this.status.setAttribute('role', 'status');
        this.language = element(footer, 'span');
        this.position = element(footer, 'span');
        root.addEventListener('keydown', (event) => this._shortcut(event));

        const width = Math.min(960, window.innerWidth - 20);
        const height = Math.min(650, window.innerHeight - 20);
        this.win = this.editor.manager.create({
            title: 'Grid Editor', width, height, minWidth: 280, minHeight: 240,
            x: x ?? (window.innerWidth - width) / 2, y: y ?? (window.innerHeight - height) / 2,
            content: root, contentPadding: false, placeable: false,
            onVisibilityChange: (visible) => { if (!visible) work.querySelector('audio,video')?.pause(); },
            onDispose: () => this._dispose()
        });
        const isFile = (id) => grid.modules.get('core.entities')?.api?.get(id)?.type === 'core:file';
        bindEditorDrops(this.win, root, this.frame, signal, isFile,
            (targets) => this.openTargets(targets), (error) => this.fail(error));
        void mountMonaco(this.frame, signal, {
            edit: (text, file) => this._edited(text, file),
            move: (at) => { this.position.textContent = at && this.file ? `Ln ${at.lineNumber}, Col ${at.column}` : ''; },
            save: () => void this.save(),
            saveAll: () => void this.saveAll(),
            find: () => void this.openFind(),
            reopen: () => this.editor.reopenLast(this)
        }).then((code) => {
            if (!code || signal.aborted) return;
            this.code = code;
            this._shown = null;
            this.render();
        }).catch((error) => {
            if (signal.aborted) return;
            console.error('[Grid Editor] Monaco unavailable', error);
            this.plain = true;
            this._shown = null;
            this.render();
            this.message('Plain text mode • Monaco unavailable', true);
        });
    }

    _buildHeader(work) {
        const header = this.header = element(work, 'div', 'ge-head');
        const name = this.name = element(header, 'input');
        name.setAttribute('aria-label', 'File name');
        name.onkeydown = (event) => {
            if (event.key === 'Enter') name.blur();
            if (event.key === 'Escape') { name.value = this.file.name; name.blur(); }
        };
        name.onchange = () => {
            if (this.isFolder) return;
            try {
                if (this.session.rename(this.file, name.value)) this.render();
            } catch (error) {
                name.value = this.file.name;
                this.fail(error);
            }
        };
        this.renameButton = this.button(header, 'Rename', () => this._renamePath(this.file.path));
        this.revertButton = this.button(header, 'Discard changes…', () => this._revert(this.file));
        this.deleteButton = this.button(header, 'Delete draft', async () => {
            if (this.isFolder) await this._trash(this.file);
            else await this.session.discard(this.file);
        }, 'ge-danger');
    }

    _here() {
        const path = this.session.active?.path;
        return path ? parentPath(path) : '';
    }

    _edited(text, file = this.file) {
        if (!file || file !== this.file || file.kind || file.pending || this.signal.aborted) return;
        this.session.edit(file, text);
    }

    _shortcut(event) {
        if (!(event.metaKey || event.ctrlKey)) return;
        const key = event.key.toLowerCase();
        const action = key === 's' && (event.altKey ? () => this.saveAll() : () => this.save())
            || key === 'p' && !event.shiftKey && (() => this.openFind())
            || key === 't' && event.shiftKey && (() => this.editor.reopenLast(this));
        if (!action) return;
        event.preventDefault();
        event.stopPropagation();
        void action();
    }

    _download() {
        const { file } = this;
        const link = document.createElement('a');
        link.download = file.name;
        const url = file.downloadUrl
            || URL.createObjectURL(file.blob || new Blob([file.text], { type: 'text/plain;charset=utf-8' }));
        link.href = url;
        link.click();
        if (!file.downloadUrl) setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    async _copyToInventory() {
        const source = this.file;
        const file = new File([source.blob ?? source.text], source.name, { type: source.mimeType || 'text/plain' });
        const result = await this.inventory?.addFile(file, []);
        if (this.signal.aborted) return;
        if (!result) throw new Error('Could not save the Inventory copy.');
        if (this.browsing) this._renderSide();
        this.ui?.showNotification?.(`Copied ${file.name} to Inventory`);
    }

    _dispose() {
        this._closeFind();
        this._disposePreview?.();
        this.workspaces.destroy();
        this.session?.detach(this);
        this.lifetime.abort();
        this.editor.windowClosed(this);
    }
}
