// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
const WINDOW_KIND = 'missing-file-finder';
const STYLE_ID = 'grid-missing-file-finder-styles';
const MAX_VISIBLE_ROWS = 250;

function formatBytes(value) {
    if (value === null || value === undefined || value === '') return 'Unknown size';
    const bytes = Number(value);
    if (!Number.isFinite(bytes) || bytes < 0) return 'Unknown size';
    if (bytes < 1024) return `${Math.round(bytes)} B`;
    const units = ['KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
    let scaled = bytes / 1024;
    let unit = 0;
    while (scaled >= 1024 && unit < units.length - 1) {
        scaled /= 1024;
        unit++;
    }
    const digits = scaled >= 100 ? 0 : scaled >= 10 ? 1 : 2;
    return `${scaled.toFixed(digits)} ${units[unit]}`;
}

function asCount(value) {
    if (Array.isArray(value)) return value.length;
    const count = Number(value);
    return Number.isFinite(count) && count >= 0 ? Math.floor(count) : 0;
}

export function describeMissingRemoval(result = {}) {
    const deleted = asCount(result.deleted);
    const removedInventoryItems = asCount(result.removedInventoryItems);
    const removedGridReferences = asCount(result.removedGridReferences);
    const failure = (Array.isArray(result.results) ? result.results : [])
        .find((entry) => entry?.success === false && typeof entry.error === 'string');
    const impactUsages = (Array.isArray(result.impact) ? result.impact : [])
        .flatMap((file) => Array.isArray(file?.usages) ? file.usages : [])
        .filter((usage) => usage?.kind !== 'inventory');
    const remainingUsages = Array.isArray(result.remainingUsages)
        ? result.remainingUsages.length
        : impactUsages.length;
    if (!removedInventoryItems && !removedGridReferences && !deleted) {
        return {
            error: true,
            text: failure?.error || (remainingUsages
                ? `No local data or Inventory item was available to remove. ${remainingUsages} space, Prefab, or world-save usage still needs recovery.`
                : 'No stale local data or Inventory item remained to remove.')
        };
    }
    const removals = [];
    if (removedInventoryItems) {
        removals.push(`${removedInventoryItems} Inventory item${removedInventoryItems === 1 ? '' : 's'}`);
    }
    if (removedGridReferences) {
        removals.push(`${removedGridReferences} saved reference${removedGridReferences === 1 ? '' : 's'}`);
    }
    if (deleted) removals.push("Grid's stale local data");
    const removal = removals.length === 1
        ? `Removed ${removals[0]}`
        : `Removed ${removals.slice(0, -1).join(', ')} and ${removals.at(-1)}`;
    return {
        error: false,
        text: `${removal}.${remainingUsages
            ? ` ${remainingUsages} other usage${remainingUsages === 1 ? ' still needs' : 's still need'} recovery.`
            : ' The file no longer appears in Missing Files.'}`
    };
}

function reasonLabel(file = {}) {
    if (file.reason === 'source-device-changed') return 'Storage volume changed';
    if (file.reason === 'source-changed') return 'Original changed';
    if (file.reason === 'source-missing') return 'Original moved or missing';
    if (file.reason === 'source-unreadable' || file.reason === 'source-unavailable') {
        return 'Original unavailable';
    }
    if (file.referenced || file.broken) return 'Reference unavailable';
    return 'Bytes missing';
}

function recoveryCount(result = {}) {
    return asCount(result.restoredCount ?? result.restored ?? result.recovered ??
        result.matchedCount ?? result.matches ?? result.matched);
}

function matchCount(result = {}) {
    return asCount(result.matchedCount ?? result.matches ?? result.matched);
}

export function describeRecoveryCompletion(result = {}) {
    const restored = recoveryCount(result);
    const matched = Math.max(restored, matchCount(result));
    const failed = asCount(result.failed);
    if (restored > 0 && (failed > 0 || matched > restored)) {
        const notStored = Math.max(failed, matched - restored);
        return {
            error: true,
            text: `Restored ${restored.toLocaleString()} missing file${restored === 1 ? '' : 's'}; ` +
                `${notStored.toLocaleString()} exact match${notStored === 1 ? '' : 'es'} could not be stored.`
        };
    }
    if (restored > 0) {
        return {
            error: false,
            text: `Restored ${restored.toLocaleString()} missing file${restored === 1 ? '' : 's'}.`
        };
    }
    if (failed > 0 || matched > 0) {
        const unavailable = Math.max(failed, matched);
        return {
            error: true,
            text: `Found ${unavailable.toLocaleString()} exact match${unavailable === 1 ? '' : 'es'}, ` +
                `but Grid could not store ${unavailable === 1 ? 'it' : 'them'}. Check local storage and try again.`
        };
    }
    return { error: false, text: 'No exact matches were found in that folder.' };
}

/**
 * Private managed window for locating content-addressed files on local disk.
 *
 * The window serializes only its owner. Folder paths, File objects, progress,
 * and results remain receiver-local and are discarded when the view closes.
 */
export class MissingFilesWindow {
    constructor(grid) {
        this.grid = grid;
        this._roots = new Set();
        this._destroyed = false;
        this._disposeKind = null;
    }

    init() {
        this._destroyed = false;
        const uiApi = this.grid.modules.get('core.ui')?.api;
        if (typeof uiApi?.registerWindowKind !== 'function') return false;
        this._injectStyles();
        this._disposeKind = uiApi.registerWindowKind(
            WINDOW_KIND,
            (params, context) => this._buildOptions(params, context)
        );
        return true;
    }

    destroy() {
        this._destroyed = true;
        for (const root of [...this._roots]) root._disposeMissingFileFinder?.();
        this._roots.clear();
        this._disposeKind?.();
        this._disposeKind = null;
        globalThis.document?.getElementById?.(STYLE_ID)?.remove();
    }

    open({ verifyReferences = true } = {}) {
        const ui = this.grid.modules.get('core.ui');
        const windowManager = ui?.windowManager;
        const existing = [...(windowManager?.windows || [])].find(
            (win) => win.kind === WINDOW_KIND && !win.entityId
        );
        if (existing) {
            existing.activate();
            if (verifyReferences) {
                for (const root of this._roots) {
                    void root._refreshMissingFileFinder?.({ verifyReferences: true });
                }
            }
            return existing;
        }

        const owner = this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey || null;
        if (!owner) {
            ui?.api?.showNotification?.('Unlock a local profile before searching for files', 3000);
            return null;
        }
        const options = this._buildOptions({ owner }, {}, { verifyReferences });
        if (!options) return null;
        return ui?.api?.createWindow?.({
            ...options,
            x: Math.max(24, Math.round(window.innerWidth / 2 - 250)),
            y: 82,
            kind: WINDOW_KIND,
            params: { owner }
        }) || null;
    }

    async openIfMissing(listMissingFiles) {
        if (this._destroyed || typeof listMissingFiles !== 'function') return null;
        const result = await listMissingFiles();
        if (this._destroyed) return null;
        const missing = Array.isArray(result)
            ? result
            : (Array.isArray(result?.files) ? result.files : []);
        return missing.length > 0 ? this.open({ verifyReferences: false }) : null;
    }

    // This utility exposes private local data. A peer viewing its placed anchor
    // keeps the ordinary core:window placeholder instead of adopting the DOM.
    _buildOptions(params = {}, context = {}, { verifyReferences = false } = {}) {
        const owner = this.grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey || null;
        if (!owner || params.owner !== owner ||
            (context.adopting && context.entity?.data?.owner !== owner)) return null;
        const content = this._buildContent({ verifyReferences });
        return {
            title: 'Find Missing Files',
            content,
            width: 500,
            height: 560,
            minWidth: 360,
            minHeight: 320,
            onDispose: () => content._disposeMissingFileFinder?.()
        };
    }

    _buildContent({ verifyReferences: verifyReferencesOnOpen = false } = {}) {
        const root = document.createElement('div');
        root.className = 'gmff-root';
        root.innerHTML = `
            <section class="gmff-intro">
                <div class="gmff-intro-icon" aria-hidden="true">⌕</div>
                <div>
                    <strong>Reconnect files already known to Grid</strong>
                    <p>Review the missing files below, then check their original locations or choose a folder for a recursive SHA-256 search.</p>
                </div>
            </section>
            <div class="gmff-actions">
                <button type="button" class="gmff-btn gmff-known" hidden>Check Known Locations</button>
                <button type="button" class="gmff-btn primary gmff-search">Deep Search a Folder…</button>
                <button type="button" class="gmff-btn gmff-refresh">Refresh</button>
                <button type="button" class="gmff-btn danger gmff-cancel" hidden>Cancel</button>
            </div>
            <input class="gmff-folder-input" type="file" multiple hidden aria-hidden="true">
            <div class="gmff-progress" hidden>
                <div class="gmff-progress-track"><div class="gmff-progress-fill"></div></div>
                <div class="gmff-progress-label" role="status" aria-live="polite"></div>
            </div>
            <div class="gmff-message" role="status" aria-live="polite">Checking known files…</div>
            <div class="gmff-summary"></div>
            <div class="gmff-list" aria-label="Missing files"></div>
            <p class="gmff-privacy">Folder locations stay private to this device and are never written into world objects or shared window data.</p>
        `;

        const search = root.querySelector('.gmff-search');
        const knownSearch = root.querySelector('.gmff-known');
        const refreshButton = root.querySelector('.gmff-refresh');
        const cancel = root.querySelector('.gmff-cancel');
        const input = root.querySelector('.gmff-folder-input');
        const progress = root.querySelector('.gmff-progress');
        const progressFill = root.querySelector('.gmff-progress-fill');
        const progressLabel = root.querySelector('.gmff-progress-label');
        const message = root.querySelector('.gmff-message');
        const summary = root.querySelector('.gmff-summary');
        const list = root.querySelector('.gmff-list');

        // Chromium supports the directory attribute as a property but it is not
        // part of the generic HTMLElement type in every runtime/test harness.
        input.setAttribute('webkitdirectory', '');
        input.webkitdirectory = true;

        let disposed = false;
        let busy = false;
        let refreshing = false;
        let missing = [];
        let operation = null;
        let refreshGeneration = 0;

        const filesApi = () => this.grid.modules.get('core.files')?.api || null;
        const desktopSearchAvailable = () =>
            this.grid.modules.get('core.storage')?.api?.canSearchMissingFiles?.() === true &&
            typeof filesApi()?.searchMissingFilesOnDesktop === 'function';
        const knownLocationSearchAvailable = () =>
            this.grid.modules.get('core.storage')?.api?.canSearchKnownFileLocations?.() === true &&
            typeof filesApi()?.searchMissingFilesAtKnownLocations === 'function';

        const showMessage = (text, error = false) => {
            message.textContent = text || '';
            message.classList.toggle('error', error);
        };

        const setBusy = (value) => {
            busy = value;
            search.disabled = value || missing.length === 0;
            knownSearch.disabled = value || missing.length === 0;
            refreshButton.disabled = value;
            cancel.hidden = !value;
            progress.hidden = !value;
            if (!value) {
                progress.classList.remove('indeterminate');
                progressFill.style.width = '0%';
            }
        };

        const renderRows = () => {
            const ordered = [...missing].sort((left, right) =>
                Number(right.inCurrentSpace === true) - Number(left.inCurrentSpace === true) ||
                String(left.name || '').localeCompare(String(right.name || '')));
            const currentCount = ordered.filter((file) => file.inCurrentSpace).length;
            const brokenCount = ordered.filter((file) => file.broken || file.referenced).length;
            let totalBytes = 0;
            let unknownSizeCount = 0;
            for (const file of ordered) {
                const size = file.size === null || file.size === undefined || file.size === ''
                    ? null
                    : Number(file.size);
                if (size === null || !Number.isFinite(size) || size < 0) unknownSizeCount++;
                else totalBytes += size;
            }

            if (!ordered.length) {
                summary.textContent = '0 missing files';
                list.replaceChildren();
                showMessage('All known files are available locally.');
                search.disabled = true;
                knownSearch.disabled = true;
                return;
            }

            const sizeSummary = unknownSizeCount > 0
                ? `${formatBytes(totalBytes)} known · ${unknownSizeCount.toLocaleString()} unknown size${unknownSizeCount === 1 ? '' : 's'}`
                : formatBytes(totalBytes);
            summary.textContent = `${ordered.length.toLocaleString()} missing · ` +
                `${sizeSummary} · ${currentCount.toLocaleString()} in this space` +
                (brokenCount ? ` · ${brokenCount.toLocaleString()} broken reference${brokenCount === 1 ? '' : 's'}` : '');
            const rows = ordered.slice(0, MAX_VISIBLE_ROWS).map((file) => {
                const row = document.createElement('div');
                row.className = 'gmff-row';
                const main = document.createElement('div');
                main.className = 'gmff-row-main';
                const name = document.createElement('strong');
                name.textContent = file.name || `File ${String(file.hash || '').slice(0, 8)}`;
                name.title = [file.name, ...(Array.isArray(file.aliases) ? file.aliases : [])]
                    .filter(Boolean).join('\n');
                const details = document.createElement('span');
                details.textContent = `${formatBytes(file.size)} · ${String(file.hash || '').slice(0, 12)}…`;
                main.append(name, details);
                const badges = document.createElement('div');
                badges.className = 'gmff-row-badges';
                const reason = document.createElement('span');
                reason.className = 'gmff-badge warning';
                reason.textContent = reasonLabel(file);
                badges.appendChild(reason);
                if (file.inCurrentSpace) {
                    const current = document.createElement('span');
                    current.className = 'gmff-badge';
                    current.textContent = 'Current space';
                    badges.appendChild(current);
                }
                const remove = document.createElement('button');
                remove.type = 'button';
                remove.className = 'gmff-row-remove';
                remove.textContent = 'Remove…';
                remove.title = 'Remove from Grid and Inventory (never deletes the original file)';
                remove.addEventListener('click', async () => {
                    if (busy) return;
                    const api = filesApi();
                    if (typeof api?.deleteLocalFiles !== 'function') {
                        showMessage('Local file deletion is unavailable.', true);
                        return;
                    }
                    remove.disabled = true;
                    try {
                        const result = await api.deleteLocalFiles([file], { scope: 'missing' });
                        if (result?.cancelled) return;
                        const completion = describeMissingRemoval(result);
                        await refresh();
                        showMessage(completion.text, completion.error);
                    } catch (error) {
                        showMessage(error?.message || 'Could not remove the local record.', true);
                    } finally {
                        if (!disposed) remove.disabled = false;
                    }
                });
                const side = document.createElement('div');
                side.className = 'gmff-row-side';
                side.append(badges, remove);
                row.append(main, side);
                return row;
            });
            if (ordered.length > MAX_VISIBLE_ROWS) {
                const more = document.createElement('div');
                more.className = 'gmff-more';
                more.textContent = `${(ordered.length - MAX_VISIBLE_ROWS).toLocaleString()} more files are included in the search.`;
                rows.push(more);
            }
            list.replaceChildren(...rows);
            search.disabled = busy;
            knownSearch.disabled = busy;
            if (!busy) showMessage('Choose a folder that may contain these files. Renamed files can still be found.');
        };

        const refresh = async ({ verifyReferences = false } = {}) => {
            if (disposed || busy || refreshing) return;
            const generation = ++refreshGeneration;
            refreshing = true;
            refreshButton.disabled = true;
            try {
                const api = filesApi();
                if (typeof api?.listMissingFiles !== 'function') {
                    missing = [];
                    search.disabled = true;
                    showMessage('The file service is still loading.');
                    return;
                }
                const result = await api.listMissingFiles({ verifyReferences });
                if (disposed || generation !== refreshGeneration) return;
                missing = Array.isArray(result) ? result : (Array.isArray(result?.files) ? result.files : []);
                knownSearch.hidden = !knownLocationSearchAvailable();
                renderRows();
            } catch (error) {
                if (!disposed && generation === refreshGeneration) {
                    search.disabled = true;
                    showMessage(error?.message || 'Could not inspect known files.', true);
                }
            } finally {
                if (!disposed && generation === refreshGeneration) {
                    refreshing = false;
                    refreshButton.disabled = busy;
                }
            }
        };

        const updateProgress = (state = {}) => {
            if (disposed) return;
            const phase = state.phase || state.state || 'scanning';
            const matched = matchCount(state);
            const scanned = asCount(state.scannedFiles ?? state.scanned);
            const hashed = asCount(state.hashedFiles ?? state.hashed ?? state.candidateFiles);
            const loaded = Number(state.loaded ?? state.currentFileBytes ?? state.savedBytes ??
                state.bytesHashed ?? state.receivedBytes);
            const total = Number(state.total ?? state.currentFileSize ?? state.saveSize ??
                state.totalBytes ?? state.fileSize);
            const ratio = Number(state.progress);
            const fraction = Number.isFinite(ratio)
                ? Math.max(0, Math.min(1, ratio > 1 ? ratio / 100 : ratio))
                : (Number.isFinite(loaded) && Number.isFinite(total) && total > 0
                    ? Math.max(0, Math.min(1, loaded / total)) : null);
            progress.classList.toggle('indeterminate', fraction === null);
            if (fraction !== null) progressFill.style.width = `${Math.round(fraction * 100)}%`;

            const fileName = state.fileName || state.currentFile || '';
            if (phase === 'restoring' || phase === 'uploading' || phase === 'saving') {
                progressLabel.textContent = `Restoring ${fileName || 'matched file'}${fraction === null ? '' : ` · ${Math.round(fraction * 100)}%`}`;
            } else if (phase === 'hashing') {
                progressLabel.textContent = `Checking ${fileName || 'candidate'}${fraction === null ? '' : ` · ${Math.round(fraction * 100)}%`}`;
            } else {
                progressLabel.textContent = `Searching… ${scanned.toLocaleString()} files scanned · ` +
                    `${hashed.toLocaleString()} checked · ${matched.toLocaleString()} found`;
            }
        };

        const finishOperation = async (result = {}, { noMatchText = null } = {}) => {
            if (disposed) return;
            setBusy(false);
            operation = null;
            await refresh();
            if (disposed) return;
            if (result.cancelled) {
                showMessage('Search cancelled. Exact matches already restored remain available.');
            } else {
                const completion = describeRecoveryCompletion(result);
                const noMatches = recoveryCount(result) === 0 && matchCount(result) === 0 &&
                    asCount(result.failed) === 0;
                showMessage(noMatches && noMatchText ? noMatchText : completion.text, completion.error);
            }
        };

        const runKnownLocationSearch = async () => {
            if (disposed || busy || !missing.length) return;
            const api = filesApi();
            if (typeof api?.searchMissingFilesAtKnownLocations !== 'function') return;
            operation = new AbortController();
            setBusy(true);
            progress.classList.add('indeterminate');
            progressLabel.textContent = 'Checking original file locations…';
            showMessage('Verifying files at their last known locations.');
            try {
                const result = await api.searchMissingFilesAtKnownLocations(missing, {
                    signal: operation.signal,
                    onProgress: updateProgress
                });
                await finishOperation(result || {}, {
                    noMatchText: 'No missing files were found at their last known locations. Try a deep folder search for files that moved.'
                });
            } catch (error) {
                if (disposed) return;
                const aborted = operation?.signal?.aborted || error?.name === 'AbortError';
                setBusy(false);
                operation = null;
                await refresh();
                if (!disposed) {
                    showMessage(aborted
                        ? 'Known-location check cancelled.'
                        : (error?.message || 'Known-location check failed.'), !aborted);
                }
            }
        };

        const runDesktopSearch = async () => {
            if (busy || !missing.length) return;
            const api = filesApi();
            if (typeof api?.searchMissingFilesOnDesktop !== 'function') return;
            operation = new AbortController();
            setBusy(true);
            progress.classList.add('indeterminate');
            progressLabel.textContent = 'Waiting for a folder…';
            showMessage('Select a folder in the system dialog.');
            try {
                const result = await api.searchMissingFilesOnDesktop(missing, {
                    signal: operation.signal,
                    onProgress: updateProgress
                });
                await finishOperation(result || {});
            } catch (error) {
                if (disposed) return;
                const aborted = operation?.signal?.aborted || error?.name === 'AbortError';
                setBusy(false);
                operation = null;
                await refresh();
                if (!disposed) {
                    showMessage(aborted ? 'Search cancelled.' : (error?.message || 'Folder search failed.'), !aborted);
                }
            }
        };

        const runBrowserSearch = async (selectedFiles) => {
            if (busy || !selectedFiles.length) return;
            const api = filesApi();
            if (typeof api?.restoreMissingFiles !== 'function') {
                showMessage('Folder recovery is not available in this build.', true);
                return;
            }
            operation = new AbortController();
            setBusy(true);
            progress.classList.add('indeterminate');
            progressLabel.textContent = `Preparing ${selectedFiles.length.toLocaleString()} selected files…`;
            showMessage('Only files whose size and SHA-256 match known missing content will be restored.');
            try {
                const result = await api.restoreMissingFiles(selectedFiles, {
                    signal: operation.signal,
                    onProgress: updateProgress
                });
                await finishOperation(result || {});
            } catch (error) {
                if (disposed) return;
                const aborted = operation?.signal?.aborted || error?.name === 'AbortError';
                setBusy(false);
                operation = null;
                await refresh();
                if (!disposed) {
                    showMessage(aborted ? 'Search cancelled.' : (error?.message || 'Folder search failed.'), !aborted);
                }
            }
        };

        search.addEventListener('click', () => {
            if (desktopSearchAvailable()) void runDesktopSearch();
            else input.click();
        });
        knownSearch.addEventListener('click', () => void runKnownLocationSearch());
        refreshButton.addEventListener('click', () => void refresh({ verifyReferences: true }));
        cancel.addEventListener('click', () => operation?.abort());
        input.addEventListener('change', () => {
            const selected = Array.from(input.files || []);
            input.value = '';
            void runBrowserSearch(selected);
        });
        root.addEventListener('keydown', (event) => event.stopPropagation());

        const poll = setInterval(() => {
            if (!busy) void refresh();
        }, 4000);
        root._disposeMissingFileFinder = () => {
            if (disposed) return;
            disposed = true;
            refreshGeneration++;
            operation?.abort();
            operation = null;
            clearInterval(poll);
            this._roots.delete(root);
        };
        root._refreshMissingFileFinder = refresh;
        this._roots.add(root);
        queueMicrotask(() => void refresh({ verifyReferences: verifyReferencesOnOpen }));
        return root;
    }

    _injectStyles() {
        if (document.getElementById(STYLE_ID)) return;
        const style = document.createElement('style');
        style.id = STYLE_ID;
        style.textContent = `
            .gmff-root { color:#e5e7eb;font:12px system-ui,sans-serif;display:flex;flex-direction:column;gap:10px;min-width:0; }
            .gmff-intro { display:flex;gap:10px;padding:10px;border:1px solid rgba(99,102,241,.38);border-radius:8px;background:rgba(79,70,229,.10); }
            .gmff-intro-icon { display:grid;place-items:center;flex:0 0 34px;height:34px;border-radius:8px;background:rgba(99,102,241,.24);color:#c7d2fe;font-size:24px;line-height:1; }
            .gmff-intro strong { color:#f8fafc;font-size:13px; }
            .gmff-intro p { color:#a5b4c8;line-height:1.45;margin:4px 0 0; }
            .gmff-actions { display:flex;flex-wrap:wrap;gap:6px; }
            .gmff-btn { background:#292d3c;color:#e5e7eb;border:1px solid #454b61;border-radius:5px;padding:6px 9px;font:inherit;cursor:pointer; }
            .gmff-btn:hover:not(:disabled) { background:#34394c;border-color:#636b88; }
            .gmff-btn.primary { background:#4f46e5;border-color:#6366f1;color:#fff; }
            .gmff-btn.danger { color:#fecaca;border-color:#7f1d1d;background:#34191e; }
            .gmff-btn:disabled { opacity:.45;cursor:not-allowed; }
            .gmff-progress { display:flex;flex-direction:column;gap:5px; }
            .gmff-progress-track { position:relative;height:7px;overflow:hidden;border-radius:999px;background:#202331; }
            .gmff-progress-fill { height:100%;width:0;border-radius:inherit;background:linear-gradient(90deg,#6366f1,#22d3ee);transition:width .15s ease; }
            .gmff-progress.indeterminate .gmff-progress-fill { width:40%;animation:gmff-progress 1.1s ease-in-out infinite; }
            .gmff-progress-label,.gmff-message,.gmff-summary,.gmff-privacy { color:#94a3b8;line-height:1.4; }
            .gmff-message { min-height:1.4em; }
            .gmff-message.error { color:#fca5a5; }
            .gmff-summary { font-size:11px;padding-bottom:2px;border-bottom:1px solid rgba(255,255,255,.08); }
            .gmff-list { display:flex;flex-direction:column;gap:5px;min-height:0; }
            .gmff-row { display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px;border:1px solid rgba(255,255,255,.08);border-radius:6px;background:rgba(255,255,255,.025); }
            .gmff-row-main { display:flex;flex-direction:column;gap:2px;min-width:0; }
            .gmff-row-main strong,.gmff-row-main span { overflow:hidden;text-overflow:ellipsis;white-space:nowrap; }
            .gmff-row-main strong { color:#f1f5f9; }
            .gmff-row-main span { color:#64748b;font-size:10px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace; }
            .gmff-row-side { display:flex;align-items:center;justify-content:flex-end;gap:6px;flex:0 0 auto; }
            .gmff-row-badges { display:flex;flex-wrap:wrap;justify-content:flex-end;gap:4px;flex:0 0 auto; }
            .gmff-badge { color:#bfdbfe;border:1px solid rgba(96,165,250,.38);border-radius:999px;padding:2px 6px;font-size:9px;white-space:nowrap; }
            .gmff-badge.warning { color:#fcd34d;border-color:rgba(245,158,11,.42); }
            .gmff-row-remove { color:#fecaca;background:transparent;border:1px solid rgba(248,113,113,.42);border-radius:5px;padding:3px 6px;font:inherit;font-size:10px;cursor:pointer;white-space:nowrap; }
            .gmff-row-remove:hover:not(:disabled) { background:rgba(127,29,29,.35);border-color:#f87171; }
            .gmff-row-remove:disabled { opacity:.45;cursor:not-allowed; }
            .gmff-more { color:#94a3b8;text-align:center;padding:8px; }
            .gmff-privacy { margin:2px 0 0;padding-top:8px;border-top:1px solid rgba(255,255,255,.08);font-size:10px; }
            @keyframes gmff-progress { 0% { transform:translateX(-110%); } 100% { transform:translateX(260%); } }
            @media (prefers-reduced-motion:reduce) { .gmff-progress.indeterminate .gmff-progress-fill { animation:none;width:100%;opacity:.65; } }
            @container (max-width:390px) { .gmff-row { align-items:flex-start;flex-direction:column; }.gmff-row-side { width:100%;justify-content:space-between; }.gmff-row-badges { justify-content:flex-start; } }
        `;
        document.head.appendChild(style);
    }
}
