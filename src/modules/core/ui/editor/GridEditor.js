// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { DRAFT_KEY, fileName, languageFor, newDraft, restoreDrafts, draftState, MAX_BYTES } from './workspace.js';
import { mountMonaco } from './monaco.js';
import { readDocument, mountPreview, largePreview } from './previews.js';
import { bindEditorDrops } from './drops.js';
import css from './styles.js';

export class GridEditor {
    constructor(grid, manager, viewers) {
        this.viewers = viewers;
        this.grid = grid;
        this.manager = manager;
    }

    captureState() {
        return { open: !!this.win, drafts: this.drafts, session: this.session?.() };
    }

    restore(state) {
        this.drafts = state?.drafts;
        if (state?.open) this.open(null, state.session);
    }

    destroy() { this.win?.close(); }

    open(target, session) {
        if (this.win) {
            this.win.activate();
            if (target) this.openTarget(target);
            return this.win;
        }
        const grid = this.grid;
        const state = this.drafts ??= restoreDrafts(grid.storage.get(DRAFT_KEY));
        const controller = new AbortController();
        const { signal } = controller;
        const inventory = () => grid.modules.get('core.inventory')?.api;
        const ui = () => grid.modules.get('core.ui')?.api;
        const viewers = this.viewers;
        const tabs = session?.tabs ?? state.tabs.map(name => state.files.find(file => file.name === name));
        let active, disposePreview, plain = false;
        let editor, timer;
        this.session = () => ({ tabs, active });
        let browsing = false;
        const folder = [];
        function element(parent, tag, className = '', text = '') {
            const node = document.createElement(tag);
            node.className = className;
            node.textContent = text;
            parent.appendChild(node);
            return node;
        }
        function message(text, error = false) {
            if (!signal.aborted) {
                status.dataset.error = String(error);
                status.textContent = text;
            }
        }
        function showError(error) { message(error.message || 'Operation failed', true); }
        function button(parent, label, action) {
            const node = element(parent, 'button', '', label);
            node.type = 'button';
            node.onclick = async () => {
                try { await action(); } catch (error) { showError(error); }
            };
            return node;
        }
        function save() {
            Object.assign(state, draftState(state.files, tabs, active));
            if (signal.aborted) return false;
            clearTimeout(timer);
            timer = null;
            try {
                if (new Blob([JSON.stringify(state)]).size > 2 * MAX_BYTES) {
                    throw new Error('Drafts exceed 1 MiB. Download a copy before leaving.');
                }
                grid.storage.set(DRAFT_KEY, state);
                message(active?.kind ? 'Read-only preview' : active ? 'Saved to this profile' : 'No open tabs');
            } catch (error) {
                message('Unsaved • ' + error.message, true);
                return false;
            }
            return true;
        }
        function changed(text) {
            if (!active || active.kind || signal.aborted) return;
            active.text = text;
            message('Saving…');
            clearTimeout(timer);
            timer = setTimeout(save, 400);
        }
        function renderTabs() {
            strip.replaceChildren();
            for (const file of tabs) {
                const row = element(strip, 'div', 'ge-tab');
                row.dataset.active = String(active === file);
                const tab = button(row, file.name, () => { select(file); strip.querySelector('[aria-selected=true]').focus(); });
                tab.title = file.name + (file.kind ? ' • Preview' : ' • Draft');
                tab.setAttribute('role', 'tab');
                tab.setAttribute('aria-selected', String(active === file));
                tab.tabIndex = active === file ? 0 : -1;
                tab.onkeydown = event => {
                    const i = tabs.indexOf(file);
                    const next = { ArrowLeft: i - 1, ArrowRight: i + 1, Home: 0, End: tabs.length - 1 }[event.key];
                    if (typeof next !== 'number') return;
                    event.preventDefault();
                    event.stopPropagation();
                    select(tabs[(next + tabs.length) % tabs.length]);
                    strip.querySelector('[aria-selected=true]').focus();
                };
                const close = button(row, '×', () => closeTab(file));
                close.title = 'Close ' + file.name + (file.kind ? ' preview' : ' tab • Keep draft');
                close.setAttribute('aria-label', 'Close ' + file.name);
                row.onauxclick = event => { if (event.button === 1) closeTab(file); };
                if (active === file) row.scrollIntoView({ inline: 'nearest', block: 'nearest' });
            }
        }
        function closeTab(file) {
            const index = tabs.indexOf(file);
            if (index < 0) return;
            tabs.splice(index, 1);
            if (!file.kind) editor?.remove(file);
            if (active === file) select(tabs[index] ?? tabs.at(-1));
            else { renderTabs(); save(); }
        }
        function select(file) {
            if (file && !tabs.includes(file)) tabs.push(file);
            if (file !== active) {
                disposePreview?.();
                disposePreview = null;
            }
            active = file;
            const draft = !!file && !file.kind;
            header.hidden = saveButton.hidden = !draft;
            frame.hidden = !draft || plain;
            fallback.hidden = !draft || !plain;
            download.disabled = !file || !!file.streamOnly && !file.downloadUrl;
            copy.disabled = !file || !!file.streamOnly;
            copy.title = file?.streamOnly ? 'Large files cannot be copied in the editor' : '';
            empty.hidden = !!file;
            position.textContent = language.textContent = '';
            if (draft) {
                name.value = file.name;
                const lang = languageFor(file.name);
                language.textContent = lang === 'plaintext' ? 'Plain text' : lang;
                if (editor) editor.select(file, lang);
                else fallback.value = file.text;
            } else if (file) {
                language.textContent = file.kind.toUpperCase() + ' · ' + (file.blob?.size ?? file.size).toLocaleString() + ' bytes';
                disposePreview ??= mountPreview(work, file, viewers);
            }
            renderTabs();
            renderSide();
            save();
        }
        function add(name, text) {
            const file = newDraft(state.files, name, text);
            state.files.push(file);
            browsing = false;
            select(file);
            editor?.focus();
        }
        async function copyIn(blob, meta) {
            const file = await readDocument(blob, meta);
            if (signal.aborted) return;
            if (file.kind) select(file);
            else add(file.name, file.text);
        }
        async function openTarget({ record, localFile, entityId }) {
            const meta = record
                ? inventory()?.getItems(record.path).find(item => item.cid === record.cid && !item.isDirectory && item.itemType !== 'module')
                : localFile || grid.modules.get('core.entities')?.api?.get(entityId)?.data;
            if (!meta?.name) throw new Error('File unavailable.');
            const files = () => grid.modules.get('core.files')?.api;
            const id = entityId ?? null;
            const size = await files()?.getAuthoritativeFileSize(id, meta) ?? meta.size;
            if (signal.aborted) return;
            if (size >= 256 * 1024 * 1024) {
                select(largePreview(meta, size, files()));
                return;
            }
            const blob = await files()?.ensureBlob(id, meta);
            if (!signal.aborted) await copyIn(blob, meta);
        }
        this.openTarget = target => openTarget(target).catch(showError);
        function renderSide() {
            side.replaceChildren();
            element(side, 'h3', '', browsing ? 'Inventory' : 'Drafts');
            if (!browsing) {
                for (const file of state.files) {
                    const row = button(side, file.name, () => { select(file); editor?.focus(); });
                    row.title = file.name;
                    row.setAttribute('aria-current', String(active === file));
                }
                return;
            }
            button(side, '← Drafts', () => { browsing = false; renderSide(); });
            if (folder.length) button(side, '↑ Parent folder', () => { folder.pop(); renderSide(); });
            const items = (inventory()?.getItems(folder) || []).filter(f => f.itemType !== 'module');
            if (!items.length) element(side, 'p', '', 'No files here');
            for (const item of items) {
                button(side, (item.isDirectory ? '▸ ' : '') + item.name, async () => {
                    if (item.isDirectory) { folder.push(item.cid); renderSide(); return; }
                    await openTarget({ record: { path: [...folder], cid: item.cid } });
                });
            }
        }

        const root = document.createElement('div');
        root.className = 'grid-editor';
        element(root, 'style', '', css);
        const tools = element(root, 'div', 'ge-tools');
        button(tools, '+ New', () => { add(); name.focus(); name.select(); });
        const input = element(tools, 'input');
        input.hidden = true;
        input.type = 'file';
        input.multiple = true;
        async function openFiles(targets) {
            let failure;
            for (const target of targets) {
                if (signal.aborted) return;
                try {
                    if (target.file) await copyIn(target.file, target.file);
                    else await openTarget(target);
                } catch (error) { failure = error; }
            }
            if (failure) showError(failure);
        }
        input.onchange = () => {
            const files = Array.from(input.files, file => ({ file }));
            input.value = '';
            void openFiles(files);
        };
        button(tools, 'Open file', () => input.click());
        button(tools, 'Inventory', () => { browsing = !browsing; folder.length = 0; renderSide(); });
        const download = button(tools, 'Download', () => {
            const link = document.createElement('a');
            link.download = active.name;
            const url = active.downloadUrl || URL.createObjectURL(active.blob || new Blob([active.text], { type: 'text/plain;charset=utf-8' }));
            link.href = url;
            link.click();
            if (!active.downloadUrl) setTimeout(() => URL.revokeObjectURL(url), 1000);
        });
        const copy = button(tools, 'Copy to Inventory', async () => {
            const file = new File([active.blob ?? active.text], active.name, { type: active.mimeType || 'text/plain' });
            const result = await inventory()?.addFile(file, []);
            if (signal.aborted) return;
            if (!result) throw new Error('Could not save the Inventory copy.');
            if (browsing) renderSide();
            ui()?.showNotification?.('Copied ' + file.name + ' to Inventory');
        });
        copy.className = 'ge-save';

        const main = element(root, 'div', 'ge-main');
        const side = element(main, 'div', 'ge-side');
        const work = element(main, 'div', 'ge-work');
        const strip = element(work, 'div', 'ge-tabs');
        strip.addEventListener('wheel', event => {
            if (event.deltaX || event.ctrlKey || strip.scrollWidth <= strip.clientWidth) return;
            event.preventDefault();
            event.stopPropagation();
            strip.scrollLeft += event.deltaY;
        }, { passive: false, signal });
        strip.setAttribute('role', 'tablist');
        strip.setAttribute('aria-label', 'Open files');
        const empty = element(work, 'div', 'ge-empty', 'Drop files here, choose a draft or create a new one.');
        const header = element(work, 'div', 'ge-head');
        const name = element(header, 'input');
        name.setAttribute('aria-label', 'Draft file name');
        name.maxLength = 100;
        name.onkeydown = event => {
            if (event.key === 'Enter') name.blur();
            if (event.key === 'Escape') { name.value = active.name; name.blur(); }
        };
        name.onchange = () => {
            try {
                const next = fileName(name.value, state.files, active);
                if (next !== active.name) {
                    editor?.remove(active);
                    active.name = next;
                    select(active);
                }
            } catch (error) { name.value = active.name; showError(error); }
        };
        button(header, 'Delete draft…', async () => {
            const target = active;
            const yes = await ui().confirm({
                title: 'Delete draft?', message: 'Delete the saved draft “' + target.name + '” from this profile? The original file and Inventory copies stay intact.',
                confirmLabel: 'Delete draft', signal
            });
            if (!yes || signal.aborted || !state.files.includes(target)) return;
            state.files.splice(state.files.indexOf(target), 1);
            closeTab(target);
            renderSide();
        });
        const frame = element(work, 'iframe');
        frame.title = 'Grid Editor code';
        const fallback = element(work, 'textarea');
        fallback.setAttribute('aria-label', 'Plain text editor');
        fallback.hidden = true;
        fallback.oninput = () => changed(fallback.value);
        fallback.onkeydown = event => {
            if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
                event.preventDefault();
                save();
            }
        };
        const footer = element(root, 'div', 'ge-footer');
        const status = element(footer, 'span', 'ge-status', 'Loading editor…');
        status.setAttribute('role', 'status');
        const language = element(footer, 'span');
        const position = element(footer, 'span');
        const saveButton = button(footer, 'Save draft', save);
        const width = Math.min(960, window.innerWidth - 20);
        const height = Math.min(650, window.innerHeight - 20);
        this.win = this.manager.create({
            title: 'Grid Editor', width, height, minWidth: 280, minHeight: 240,
            x: (window.innerWidth - width) / 2, y: (window.innerHeight - height) / 2,
            content: root, contentPadding: false, placeable: false,
            onVisibilityChange: visible => { if (!visible) work.querySelector('audio,video')?.pause(); },
            onDispose: () => {
                disposePreview?.();
                this.openTarget = this.session = null;
                if (!save()) ui()?.showNotification?.('Drafts remain in memory only. Reopen Grid Editor to download them.');
                controller.abort();
                this.win = null;
            }
        });
        const isFile = id => grid.modules.get('core.entities')?.api?.get(id)?.type === 'core:file';
        bindEditorDrops(this.win, root, frame, signal, isFile, openFiles, showError);
        window.addEventListener('pagehide', save, { signal });
        const move = pos => { if (pos && active && !active.kind) position.textContent = 'Ln ' + pos.lineNumber + ', Col ' + pos.column; };
        select(session?.active ?? tabs.find(file => file.name === state.active));
        if (target) this.openTarget(target);
        void mountMonaco(frame, signal, changed, move, save).then(instance => {
            if (!instance || signal.aborted) return;
            editor = instance;
            if (active && !active.kind) editor.select(active, languageFor(active.name));
        }).catch(error => {
            if (signal.aborted) return;
            console.error('[Grid Editor] Monaco unavailable', error);
            editor = null;
            frame.hidden = true;
            plain = true;
            if (!active || active.kind) return;
            fallback.hidden = false;
            fallback.value = active.text;
            message('Plain text mode • Monaco unavailable', true);
        });
        return this.win;
    }
}
