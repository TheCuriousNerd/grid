// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { EMOTE_IMPORT_FORMATS, EMOTE_IMPORT_BATCH_LIMIT, EMOTE_LIBRARY_LIMIT, SIT_POSES, normalizeEmoteOptions } from '../../../../shared/avatar-emotes.js';
import { AVATAR_TRACKING_GROUPS } from '../../../../shared/avatar-tracking.js';

export const AVATAR_EMOTES_WINDOW_KIND = 'avatar-emotes';
const LIBRARY_PAGE_SIZE = 50;

export class AvatarEmotesWindow {
    constructor(grid, windowManager) { this.grid = grid; this.windowManager = windowManager; this.views = new Set(); }
    get api() { return this.grid.modules.get('core.presence')?.api; }
    init(ctx) {
        this.disposeKind = this.windowManager.registerKind(AVATAR_EMOTES_WINDOW_KIND, () => this.build());
        ctx?.use?.(this.disposeKind);
        const refresh = () => { for (const view of this.views) view.refresh(); };
        this.grid.modules.on('avatar:emotes-changed', refresh);
        for (const event of ['module:loaded', 'module:unloaded']) {
            this.grid.modules.on(event, ({ id }) => { if (id === 'core.presence') refresh(); });
        }
    }
    open() {
        const existing = [...this.windowManager.windows].find(win => win.kind === AVATAR_EMOTES_WINDOW_KIND && !win.entityId);
        if (existing) { existing.restore?.(); existing.activate?.(); return existing; }
        return this.windowManager.create({ ...this.build(), kind: AVATAR_EMOTES_WINDOW_KIND, privatePlacement: true });
    }
    build() {
        const root = document.createElement('div');
        root.className = 'avatar-emotes'; root.style.cssText = 'display:flex;flex-direction:column;gap:14px;padding:4px;color:var(--text-primary,#e2e8f0)';
        const hint = document.createElement('p'); hint.style.margin = '0';
        hint.textContent = 'Play an emote here or in space chat with /emote name. Use Edit to customize its slash command and playback. Built-in commands start as /wave, /nod, /shake, /bow, /cheer, /think, /ragdoll and /sit.';
        const status = document.createElement('p'); status.setAttribute('role', 'status'); status.style.margin = '0';
        const policy = document.createElement('p'); policy.setAttribute('role', 'status');
        policy.setAttribute('aria-label', 'Space emote restrictions'); policy.style.cssText = 'margin:0;color:#fcd34d';
        const error = document.createElement('p'); error.setAttribute('role', 'alert'); error.hidden = true;
        error.style.cssText = 'margin:0;padding:10px;border:1px solid #b45353;border-radius:6px;color:#fecaca;overflow-wrap:anywhere;white-space:pre-line';
        let disposed = false, importing = false, importSelection = null, importRevision = 0, importMessage = '', importAbort = null;
        const act = async run => {
            error.hidden = true; error.textContent = '';
            try { await run(); } catch (reason) {
                if (!disposed && root.isConnected) { error.textContent = reason?.message || 'The animation action failed. Please try again.'; error.hidden = false; }
            }
        };
        const btn = (label, run, { returnFocusToWorld = false } = {}) => {
            const button = document.createElement('button'); button.type = 'button'; button.textContent = label;
            button.style.cssText = 'padding:9px 12px;border:1px solid #555568;border-radius:6px;background:#292937;color:#eee;cursor:pointer';
            button.addEventListener('click', event => {
                // Pointer playback must not leave movement keys owned by a UI button.
                // Keyboard/assistive activation keeps its focus and visible focus ring.
                if (returnFocusToWorld && event.detail > 0) button.blur();
                void act(run);
            }); return button;
        };
        const field = (parent, label, input) => {
            const row = document.createElement('label'); row.style.cssText = 'display:flex;align-items:center;gap:8px;flex-wrap:wrap';
            const caption = document.createElement('span'); caption.textContent = label;
            row.append(caption, input); parent.append(row); input.setAttribute('aria-label', label); return input;
        };
        const styleInput = input => { input.style.cssText = 'min-width:0;color:#eee;background:#292937;border:1px solid #555568;border-radius:4px;padding:4px;font-size:16px'; };
        const catalog = document.createElement('div'); catalog.style.cssText = 'display:flex;flex-direction:column;gap:12px';
        const buttons = document.createElement('div'); buttons.style.cssText = 'display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px';
        const library = document.createElement('div'); library.style.cssText = 'display:flex;flex-direction:column;gap:8px;max-height:280px;overflow-y:auto';
        library.setAttribute('role', 'region'); library.setAttribute('aria-label', 'Imported animations');
        let libraryPage = 0;
        const libraryControls = document.createElement('div'); libraryControls.style.cssText = 'display:flex;flex-direction:column;gap:8px';
        const libraryCount = document.createElement('p'); libraryCount.style.margin = '0'; libraryCount.setAttribute('role', 'status');
        const search = field(libraryControls, 'Search imported animations', document.createElement('input'));
        search.type = 'search'; search.placeholder = 'Name or /command'; styleInput(search); search.style.flex = '1';
        search.addEventListener('input', () => { libraryPage = 0; view.refresh(); });
        const pagination = document.createElement('div'); pagination.style.cssText = 'display:flex;align-items:center;gap:8px';
        const pageLabel = document.createElement('span'); pageLabel.style.cssText = 'flex:1;text-align:center';
        const previousPage = btn('Previous', () => { libraryPage--; view.refresh(); }); previousPage.setAttribute('aria-label', 'Previous animations page');
        const nextPage = btn('Next', () => { libraryPage++; view.refresh(); }); nextPage.setAttribute('aria-label', 'Next animations page');
        pagination.append(previousPage, pageLabel, nextPage);
        const importInput = document.createElement('input'); importInput.type = 'file'; importInput.multiple = true; importInput.accept = EMOTE_IMPORT_FORMATS.map(format => '.' + format).join(','); importInput.hidden = true;
        importInput.setAttribute('aria-label', 'Import VRMA, FBX, BVH or GLB animation');
        const importButton = btn('Import animations…', () => importInput.click());
        const picker = document.createElement('div'); picker.style.cssText = 'display:none;flex-direction:column;gap:8px'; picker.hidden = true;
        const pickerHint = document.createElement('p'); pickerHint.style.margin = '0'; picker.append(pickerHint);
        const clipSelect = field(picker, 'Animation in library', document.createElement('select')); styleInput(clipSelect);
        const selectedFiles = document.createElement('div'); selectedFiles.style.cssText = 'max-height:120px;overflow-y:auto;overflow-wrap:anywhere';
        selectedFiles.setAttribute('aria-label', 'Selected animation files'); picker.append(selectedFiles);
        const saveImport = async (file, options) => {
            if (typeof this.api?.importEmote !== 'function') throw new Error('Animation importing is unavailable. Wait for Presence to finish loading, then try again.');
            importing = true; importMessage = `Importing ${file.name}…`; view.refresh();
            try {
                const entry = await this.api.importEmote(file, options);
                if (!entry) throw new Error('Animation import was interrupted. Please try again.');
                if (disposed) return;
                importSelection = null; picker.hidden = true; picker.style.display = 'none';
                importMessage = `Imported ${entry.label}. Use its Play button or Edit to choose upper or full body.`;
            } catch (reason) {
                importMessage = '';
                throw new Error(`Could not import “${file.name}”: ${reason?.message || 'Unknown import error.'}`);
            } finally { importing = false; if (!disposed) view.refresh(); }
        };
        const importClip = btn('Import selected animation', () => {
            if (!importSelection) throw new Error('Choose a library file first.');
            return saveImport(importSelection[0], { clipIndex: Number(clipSelect.value) });
        });
        const importAll = btn('Import all animations', async () => {
            if (!importSelection) throw new Error('Choose a library file first.');
            const files = importSelection, api = this.api;
            const run = files.length > 1 ? api?.importEmoteFiles : api?.importEmoteLibrary;
            if (typeof run !== 'function') throw new Error('Bulk importing requires the updated Presence module.');
            const controller = new AbortController(); importAbort = controller;
            importing = true; importMessage = `Reading ${files[0].name}…`; view.refresh();
            try {
                const result = await run(files.length > 1 ? files : files[0], { signal: controller.signal, onProgress: progress => {
                    if (disposed || controller.signal.aborted) return;
                    const prefix = progress.fileTotal > 1 ? `File ${progress.fileIndex + 1} of ${progress.fileTotal} · ${progress.file} · ` : '';
                    importMessage = prefix + (progress.stage === 'reading' ? `Reading ${progress.label}…`
                        : `Importing ${progress.completed + 1} of ${progress.total}: ${progress.label}`); view.refresh();
                } });
                if (disposed) return;
                if (!result) throw new Error('Animation import was interrupted. Please try again.');
                importMessage = `${result.cancelled ? 'Import stopped.' : 'Import complete.'} ${result.imported.length} imported, ${result.skipped.length} already in your emotes, ${result.errors.length} failed.`;
                if (result.errors.length) {
                    error.textContent = result.errors.map(item => `${item.file && item.file !== item.label ? item.file + ' / ' : ''}${item.label}: ${item.message}`).join('\n'); error.hidden = false;
                }
                if (!result.cancelled && !result.errors.length) {
                    importSelection = null; picker.hidden = true; picker.style.display = 'none';
                }
            } catch (reason) {
                importMessage = ''; throw new Error(`Could not import animations: ${reason?.message || 'Unknown import error.'}`);
            } finally { importing = false; importAbort = null; if (!disposed) view.refresh(); }
        });
        const cancelImport = btn('Cancel import', () => {
            if (importAbort) { importAbort.abort(); importMessage = 'Stopping import… Completed clips are kept.'; view.refresh(); return; }
            importRevision++; importSelection = null; importMessage = ''; picker.hidden = true; picker.style.display = 'none'; view.refresh();
        });
        picker.append(importClip, importAll, cancelImport);
        importInput.addEventListener('change', () => {
            const files = Array.from(importInput.files || []); importInput.value = '';
            if (!files.length || importing) return;
            const file = files[0];
            const revision = ++importRevision;
            importSelection = null; picker.hidden = true; picker.style.display = 'none';
            importing = true; importMessage = `Reading ${file.name}…`; view.refresh();
            void act(async () => {
                try {
                    if (files.length > EMOTE_IMPORT_BATCH_LIMIT) throw new Error(`Select up to ${EMOTE_IMPORT_BATCH_LIMIT} animation files at once.`);
                    selectedFiles.replaceChildren();
                    clipSelect.parentElement.hidden = importClip.hidden = files.length > 1;
                    clipSelect.parentElement.style.display = files.length > 1 ? 'none' : 'flex';
                    importClip.style.display = files.length > 1 ? 'none' : '';
                    if (files.length > 1) {
                        for (const selected of files) {
                            const row = document.createElement('div'); row.textContent = selected.name; selectedFiles.append(row);
                        }
                        importSelection = files;
                        pickerHint.textContent = `${files.length} files selected. Import every animation in each file. Existing clips are skipped; a failed file does not stop the rest.`;
                        picker.hidden = false; picker.style.display = 'flex'; importMessage = 'Ready to import selected files.';
                    } else if (/\.(glb|fbx)$/i.test(file.name)) {
                        if (typeof this.api?.inspectEmoteImport !== 'function') throw new Error('Animation library importing requires the updated Presence module.');
                        const choices = await this.api.inspectEmoteImport(file);
                        if (disposed || revision !== importRevision) return;
                        if (!choices?.length) throw new Error('No animations were found in this file.');
                        clipSelect.replaceChildren();
                        for (const { index, label } of choices) { const option = document.createElement('option'); option.value = String(index); option.textContent = label; clipSelect.append(option); }
                        clipSelect.value = String(choices[0].index);
                        importSelection = files; pickerHint.textContent = `${file.name} · ${choices.length} animations. Import one or all clips. Existing clips are skipped; each new clip is saved as VRMA. Meshes and materials are skipped.`;
                        picker.hidden = false; picker.style.display = 'flex'; importMessage = 'Choose an animation from the library.';
                    } else await saveImport(file);
                } catch (reason) { importMessage = ''; throw reason; }
                finally { importing = false; if (!disposed) view.refresh(); }
            });
        });
        const resetCommands = btn('Reset all slash commands', () => this.api?.resetEmoteCommands?.());
        resetCommands.title = 'Restore built-in shortcuts and clear imported shortcuts. Keep animation names and playback settings.';
        catalog.append(buttons, importButton, importInput, picker, libraryCount, libraryControls, library, pagination, resetCommands);

        let editing = null, editorId = null, listKey = null, editorFields = [], title = null, nameInput = null, commandInput = null, editorPlay = null, editorPreview = null;
        const editor = document.createElement('div'); editor.style.cssText = 'display:flex;flex-direction:column;gap:12px';
        const renderEditor = entry => {
            editor.replaceChildren(); editorFields = []; nameInput = null; commandInput = null; editorPlay = editorPreview = null;
            if (!entry) return;
            const id = entry.id;
            editor.append(btn('Back to emotes', () => { editing = null; view.refresh(); }));
            title = document.createElement('h3'); title.style.margin = '0'; editor.append(title);
            const explanation = document.createElement('p'); explanation.style.cssText = 'margin:0;color:#aaa;font-size:12px';
            explanation.textContent = 'Parameters save automatically for this emote and update its current playback.';
            editor.append(explanation);
            if (id === 'sit') {
                const pose = field(editor, 'Sit pose', document.createElement('select')); styleInput(pose);
                for (const [value, label] of SIT_POSES) {
                    const option = document.createElement('option'); option.value = value; option.textContent = label; pose.append(option);
                }
                editorFields.push({ key: 'sitPose', input: pose });
                pose.addEventListener('change', () => { void act(() => this.api?.setEmoteParameters?.(id, { sitPose: pose.value })); });
            }
            const speedGroup = document.createElement('fieldset'); speedGroup.style.cssText = 'border:0;margin:0;padding:0;min-width:0';
            const speedLegend = document.createElement('legend'); speedLegend.textContent = 'Playback speed'; speedLegend.style.marginBottom = '8px';
            const speedControls = document.createElement('div'); speedControls.style.cssText = 'display:flex;align-items:center;gap:8px;flex-wrap:wrap';
            const speedSlider = document.createElement('input'); speedSlider.type = 'range';
            speedSlider.min = '0.25'; speedSlider.max = '2'; speedSlider.step = '0.05'; speedSlider.style.cssText = 'flex:1;min-width:100px';
            speedSlider.setAttribute('aria-label', 'Playback speed slider');
            const speed = document.createElement('input'); speed.type = 'number'; speed.min = '0.25'; speed.max = '2'; speed.step = '0.05';
            speed.setAttribute('aria-label', 'Playback speed'); styleInput(speed); speed.style.width = '64px';
            const speedUnit = document.createElement('span'); speedUnit.textContent = '×';
            const resetSpeed = btn('Reset to 1×', () => this.api?.setEmoteParameters?.(id, { speed: 1 }));
            resetSpeed.setAttribute('aria-label', 'Reset playback speed');
            speedControls.append(speedSlider, speed, speedUnit, resetSpeed); speedGroup.append(speedLegend, speedControls);
            const speedHint = document.createElement('p'); speedHint.style.cssText = 'margin:6px 0 0;color:#aaa;font-size:12px';
            speedHint.textContent = '0.25× is quarter speed; 1× is normal; 2× is double speed.';
            speedGroup.append(speedHint); editor.append(speedGroup);
            editorFields.push({ key: 'speed', input: speedSlider });
            speedSlider.addEventListener('input', () => { void act(() => this.api?.setEmoteParameters?.(id, { speed: Number(speedSlider.value) })); });
            if (!entry.builtin) {
                nameInput = field(editor, 'Emote name', document.createElement('input')); nameInput.type = 'text'; nameInput.maxLength = 64; styleInput(nameInput);
                editor.append(btn('Save name', () => this.api?.renameEmote?.(id, nameInput.value)));
            }
            commandInput = field(editor, 'Slash command', document.createElement('input')); commandInput.type = 'text';
            commandInput.maxLength = 33; commandInput.placeholder = '/greet'; styleInput(commandInput);
            commandInput.autocomplete = 'off'; commandInput.spellcheck = false; commandInput.autocapitalize = 'none';
            const commandActions = document.createElement('div'); commandActions.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap';
            commandActions.append(btn('Save command', () => {
                if (!this.api?.setEmoteCommand) throw new Error('Slash command editing requires the updated Presence module.');
                const value = this.api.setEmoteCommand(id, commandInput.value);
                commandInput.value = value ? '/' + value : '';
            }), btn('Reset command', () => {
                if (!this.api?.resetEmoteCommand) throw new Error('Slash command editing requires the updated Presence module.');
                const value = this.api.resetEmoteCommand(id); commandInput.value = value ? '/' + value : '';
            }));
            const commandHint = document.createElement('p'); commandHint.style.cssText = 'margin:0;color:#aaa;font-size:12px';
            commandHint.textContent = 'Use up to 32 letters, numbers, hyphens or underscores, starting with a letter. Commands ignore case. Leave blank to remove this shortcut; /emote name still works. Reset restores the built-in command or clears an imported shortcut.';
            editor.append(commandActions, commandHint);
            const body = field(editor, 'Emote body', document.createElement('select')); styleInput(body);
            for (const [value, label] of [['upper', 'Upper body · keep locomotion'], ['full', 'Full body']]) {
                const option = document.createElement('option'); option.value = value; option.textContent = label; body.append(option);
            }
            const locomotion = field(editor, 'Override locomotion', document.createElement('input')); locomotion.type = 'checkbox';
            const locomotionHint = document.createElement('p'); locomotionHint.style.cssText = 'margin:0;color:#aaa;font-size:12px';
            locomotionHint.textContent = 'Keep a full-body emote playing while walking, running, jumping or crouching. Useful for rolls. Movement keys still move you; unchecked body parts keep their tracking or animation.';
            editor.append(locomotionHint);
            const loop = field(editor, 'Loop emote', document.createElement('input')); loop.type = 'checkbox';
            const hold = field(editor, 'Hold last frame', document.createElement('input')); hold.type = 'checkbox';
            const holdHint = document.createElement('p'); holdHint.style.cssText = 'margin:0;color:#aaa;font-size:12px';
            holdHint.textContent = 'With Loop off, keep the final pose until stopped or replaced. Movement ends full-body emotes unless Override locomotion is on.';
            editor.append(holdHint);
            for (const [key, input] of [['body', body], ['overrideLocomotion', locomotion], ['speed', speed], ['loop', loop], ['holdLastFrame', hold]]) {
                editorFields.push({ key, input });
                input.addEventListener('change', () => { void act(() => {
                    if (key === 'speed' && (!input.value || !Number.isFinite(Number(input.value)))) throw new Error('Enter a playback speed from 0.25 to 2.');
                    const value = input.type === 'checkbox' ? input.checked : key === 'speed' ? Number(input.value) : input.value;
                    this.api?.setEmoteParameters?.(id, { [key]: value });
                }); });
            }
            const parts = document.createElement('fieldset'); parts.style.cssText = 'display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;border:1px solid #555568;border-radius:6px;padding:10px';
            const legend = document.createElement('legend'); legend.textContent = 'Parts controlled by this emote'; parts.append(legend);
            for (const [key, label] of AVATAR_TRACKING_GROUPS) {
                const input = field(parts, label, document.createElement('input')); input.type = 'checkbox';
                input.setAttribute('aria-label', 'Emote controls ' + label);
                editorFields.push({ key, input, part: true });
                input.addEventListener('change', () => { void act(() => this.api?.setEmoteParameters?.(id, { parts: { [key]: input.checked } })); });
            }
            const partsHint = document.createElement('p'); partsHint.style.cssText = 'margin:0;color:#aaa;font-size:12px';
            partsHint.textContent = 'Unchecked parts keep their tracking or locomotion. Enabling hips or legs makes this a full-body emote. Face & eyes uses the global Facial influence setting.';
            editor.append(parts, partsHint);
            if (id === 'bow') {
                const bow = field(editor, 'Bow depth', document.createElement('input'));
                bow.type = 'range'; bow.min = '0'; bow.max = '90'; bow.step = '1'; bow.style.cssText = 'flex:1;min-width:100px';
                bow.title = '0° is upright; 90° folds forward at the waist.';
                const output = document.createElement('output'); bow.parentElement.append(output);
                editorFields.push({ key: 'bowDepth', input: bow, output });
                bow.addEventListener('input', () => { void act(() => this.api?.setEmoteParameters?.(id, { bowDepth: Number(bow.value) })); });
            }
            const actions = document.createElement('div'); actions.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap';
            editorPlay = btn('Play', () => this.api?.playEmote?.(id), { returnFocusToWorld: true }); editorPlay.setAttribute('aria-label', 'Play edited emote');
            editorPreview = btn('Preview', () => this.api?.playEmote?.(id, { preview: true }), { returnFocusToWorld: true }); editorPreview.setAttribute('aria-label', 'Preview edited emote locally');
            actions.append(editorPlay, editorPreview, btn('Reset parameters', () => this.api?.resetEmoteParameters?.(id))); editor.append(actions);
            if (!entry.builtin) {
                const remove = btn('Remove from emotes', () => this.api?.removeEmote?.(id));
                remove.title = 'Keep the original file in Inventory'; editor.append(remove);
            }
        };

        const globals = document.createElement('div'); globals.style.cssText = 'display:flex;flex-direction:column;gap:10px;border-top:1px solid #555568;padding-top:12px';
        const face = field(globals, 'Facial influence', document.createElement('input')); face.type = 'range'; face.min = '0'; face.max = '100'; face.step = '1';
        face.style.cssText = 'flex:1;min-width:100px';
        const faceValue = document.createElement('output'); face.parentElement.append(faceValue);
        const resetFace = btn('Reset', () => this.api?.setEmoteOptions?.({ faceBlend: normalizeEmoteOptions().faceBlend }));
        resetFace.setAttribute('aria-label', 'Reset facial influence'); resetFace.title = 'Reset facial influence to 100%'; face.parentElement.append(resetFace);
        face.addEventListener('input', () => { void act(() => this.api?.setEmoteOptions?.({ faceBlend: Number(face.value) / 100 })); });
        const faceHint = document.createElement('p'); faceHint.style.cssText = 'margin:0;color:#aaa;font-size:12px';
        faceHint.textContent = 'Applies to every emote. 0% keeps your tracked/base face; 100% applies the emote’s expressions, eyes and jaw fully. Head and body gestures keep playing.';
        const preview = field(globals, 'Preview locally', document.createElement('input')); preview.type = 'checkbox';
        preview.addEventListener('change', () => { void act(() => this.api?.setEmoteOptions?.({ preview: preview.checked })); });
        globals.append(faceHint);
        const stop = btn('Stop emote', () => this.api?.stopEmote?.(), { returnFocusToWorld: true });
        const note = document.createElement('p'); note.style.cssText = 'margin:0;color:#aaa;font-size:12px';
        note.textContent = `Select one or several VRMA, FBX, BVH or GLB files (up to ${EMOTE_IMPORT_BATCH_LIMIT} files at once). FBX libraries can be up to 64 MiB; other files up to 8 MiB. Each clip can last up to 60 seconds. Choose one take from an FBX/GLB library or import all animations, up to ${EMOTE_LIBRARY_LIMIT.toLocaleString()} saved emotes. FBX/GLB body clips become portable VRMA files usable by your avatar and spawned avatars. Files stay in Inventory. Preview is visible only to you; other playback is visible to people in your space.`;

        const view = { refresh: () => {
            const api = this.api, available = typeof api?.getEmoteParameters === 'function';
            const state = api?.getEmoteStatus?.() || {}, options = state.options || {}, entries = api?.listEmotes?.() || [];
            const restrictions = state.restrictions || {};
            policy.textContent = [restrictions.custom, restrictions.builtin].filter(Boolean).join(' ');
            policy.hidden = !policy.textContent;
            status.textContent = importing ? importMessage : !available ? 'Emotes are unavailable.' : state.loading ? 'Loading animation…' : state.playing ? (state.holding ? 'Holding: ' : 'Playing: ') + state.playing + (state.playbackOptions?.preview ? ' · local preview' : '') : importMessage || 'Ready';
            if (document.activeElement !== face) face.value = String(Math.round((options.faceBlend ?? 1) * 100));
            faceValue.textContent = face.value + '%'; face.setAttribute('aria-valuetext', face.value + '%');
            face.disabled = preview.disabled = resetFace.disabled = !available; preview.checked = options.preview === true;
            resetCommands.disabled = typeof api?.resetEmoteCommands !== 'function';
            stop.disabled = !state.playing && !state.loading; importButton.disabled = !available || importing;
            importClip.disabled = importAll.disabled = !available || importing; clipSelect.disabled = importing;
            cancelImport.textContent = importAbort ? 'Stop import' : 'Cancel import';
            cancelImport.disabled = importing && (!importAbort || importAbort.signal.aborted);
            const imports = entries.filter(entry => !entry.builtin), query = search.value.trim().toLowerCase();
            const matches = query ? imports.filter(entry => entry.label.toLowerCase().includes(query) || (entry.command && ('/' + entry.command).includes(query))) : imports;
            libraryPage = Math.max(0, Math.min(libraryPage, Math.ceil(matches.length / LIBRARY_PAGE_SIZE) - 1));
            const start = libraryPage * LIBRARY_PAGE_SIZE, page = matches.slice(start, start + LIBRARY_PAGE_SIZE);
            libraryCount.textContent = `${imports.length.toLocaleString()} / ${EMOTE_LIBRARY_LIMIT.toLocaleString()} saved animations${query ? ` · ${matches.length.toLocaleString()} ${matches.length === 1 ? 'match' : 'matches'}` : ''}`;
            libraryControls.style.display = imports.length || query ? 'flex' : 'none';
            pagination.style.display = matches.length > LIBRARY_PAGE_SIZE ? 'flex' : 'none';
            pageLabel.textContent = matches.length ? `${start + 1}–${start + page.length} of ${matches.length.toLocaleString()}` : '';
            previousPage.disabled = libraryPage === 0; nextPage.disabled = start + page.length >= matches.length;
            const visible = [...entries.filter(entry => entry.builtin), ...page];
            const key = JSON.stringify([query, restrictions.custom, restrictions.builtin, ...visible.map(entry => [entry.id, entry.label, entry.command])]);
            if (key !== listKey) {
                listKey = key; buttons.replaceChildren(); library.replaceChildren();
                library.scrollTop = 0;
                for (const entry of visible) {
                    const row = document.createElement('div'); row.style.cssText = 'display:flex;gap:4px;min-width:0;flex-shrink:0';
                    const play = btn(entry.label, () => this.api?.playEmote?.(entry.id), { returnFocusToWorld: true }); play.style.cssText += ';flex:1;min-width:0;padding:9px 6px;overflow-wrap:anywhere';
                    const reason = restrictions[entry.builtin ? 'builtin' : 'custom'];
                    play.disabled = !!reason;
                    play.title = reason || (entry.command ? '/' + entry.command : '/emote ' + entry.label);
                    const edit = btn('Edit', () => { editing = entry.id; view.refresh(); }); edit.style.cssText += ';padding:9px 7px;font-size:12px';
                    edit.setAttribute('aria-label', 'Edit ' + entry.label);
                    row.append(play, edit); (entry.builtin ? buttons : library).append(row);
                }
                if (!page.length) {
                    const empty = document.createElement('p'); empty.style.margin = '0';
                    empty.textContent = query ? 'No imported animations match your search.' : 'Import animations to add them here.';
                    library.append(empty);
                }
            }
            const entry = entries.find(item => item.id === editing);
            if (!entry) editing = null;
            catalog.hidden = !!entry; editor.hidden = !entry; note.hidden = !!entry; hint.hidden = !!entry;
            catalog.style.display = entry ? 'none' : 'flex'; editor.style.display = entry ? 'flex' : 'none';
            if (editorId !== editing) { editorId = editing; renderEditor(entry); }
            if (entry) {
                const reason = restrictions[entry.builtin ? 'builtin' : 'custom'];
                editorPlay.disabled = editorPreview.disabled = !!reason;
                editorPlay.title = editorPreview.title = reason || '';
                title.textContent = 'Edit ' + entry.label;
                if (nameInput && document.activeElement !== nameInput) nameInput.value = entry.label;
                if (commandInput && document.activeElement !== commandInput) commandInput.value = entry.command ? '/' + entry.command : '';
                const parameters = api.getEmoteParameters(entry.id);
                for (const { key, input, output, part } of editorFields) {
                    if (key === 'holdLastFrame') input.disabled = parameters.loop;
                    if (input.type === 'checkbox') input.checked = (part ? parameters.parts?.[key] : parameters[key]) === true;
                    else if (document.activeElement !== input) input.value = String(parameters[key]);
                    if (key === 'speed' && input.type === 'range') input.setAttribute('aria-valuetext', input.value + ' times normal speed');
                    if (output) { output.textContent = input.value + '°'; input.setAttribute('aria-valuetext', input.value + ' degrees'); }
                }
            }
        } };
        this.views.add(view); view.refresh();
        root.append(hint, status, policy, error, catalog, editor, globals, stop, note);
        return { title: 'Avatar Emotes', content: root, width: 420, height: 630, minWidth: 300, minHeight: 280,
            resizable: true, onDispose: () => { disposed = true; importAbort?.abort(); importRevision++; importSelection = null; this.views.delete(view); } };
    }
    destroy() { this.disposeKind?.(); this.views.clear(); }
}
