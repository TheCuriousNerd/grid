/** Saving and choosing history backups, shared by worlds and Prefabs. */

export const HISTORY_PREVIEW_NOTE = 'Version history is a preview, so it may still change. '
    + 'Keep another copy of anything important.';

const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

function formatBytes(bytes) {
    return bytes < 1024 * 1024
        ? `${Math.max(1, Math.round(bytes / 1024))} KB`
        : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function shorten(text) {
    const line = text.replace(/\s+/g, ' ').trim();
    return line.length > 120 ? `${line.slice(0, 119)}…` : line;
}

/** What a person should know before this file goes anywhere, as dialog blocks. */
export function describeBackup(summary, size) {
    const files = summary.assets
        ? `, and ${plural(summary.assets, 'attached file')} (${formatBytes(summary.assetBytes)})` : '';
    const { currentOnly, bundle } = summary;
    const kind = bundle === 'raw' ? 'A Git bundle' : bundle ? 'A portable Git bundle ZIP' : 'A zipped Git repository';
    const blocks = [{
        type: 'paragraph',
        text: currentOnly
            ? `${kind}, ${formatBytes(size)}: only the current version, with `
                + `${plural(summary.objects, 'object')}${files}.`
            : `${kind}, ${formatBytes(size)}: ${plural(summary.versions, 'version')} on `
            + `${plural(summary.branches.length, 'branch', 'branches')}, `
            + `${plural(summary.objects, 'object')} in the latest${files}.`
    }];

    if (summary.objectFormat) blocks.push({ type: 'paragraph', label: 'Git format',
        text: (summary.objectFormat === 'sha256' ? 'SHA-256' : 'SHA-1') + (bundle ? ' bundle' : ' with file refs') });
    if (bundle) blocks.push({ type: 'paragraph',
        label: summary.incremental ? 'Keep the base backup' : 'Using the bundle',
        text: [
            summary.incremental ? 'This transfer requires the selected base. Restore the base first in Git or select it when Grid asks.' : '',
            bundle === 'raw' ? 'A standard bundle carries Git objects. Symbolic refs and the selected branch may be ambiguous. Keep LFS files separately.'
                : 'Open this ZIP directly in Grid to restore the checkout and available LFS files. Git can read the history.bundle file inside it.'
        ].filter(Boolean).join(' ') });

    const visible = [currentOnly
        ? 'everything in this version, including names, text and links inside objects'
        : 'every recorded version, including names, text and links inside objects'];
    if (summary.preservesGit) {
        visible.push('original Git commits, including author and committer emails, signatures, and all tracked files, even deleted files and steps Grid could not display');
    }
    if (summary.tags || summary.notes || summary.remotes) {
        visible.push(`${summary.tags} Git tags, ${summary.notes} notes refs and ${summary.remotes} remote-tracking refs, including their separate history`);
    }
    if (summary.svn) visible.push('SVN repository IDs, paths, copy history, properties and unverified author names');
    if (summary.assisted) visible.push('which versions were marked as agent-assisted');
    if (summary.externalDependencies || summary.coordinated) visible.push('identifiers of linked versions');
    if (summary.deletedObjects) visible.push(plural(summary.deletedObjects, 'object') + ' you have since deleted');
    if (currentOnly && summary.message) visible.push(`its message: “${shorten(summary.message)}”`);
    else if (summary.messages) visible.push(plural(summary.messages, 'version message'));
    visible.push(`the public ${summary.authors === 1 ? 'key' : 'keys'} of ${plural(summary.authors, 'author')}`);
    if (currentOnly && summary.incomplete) visible.push('that there were earlier versions, but not what was in them');
    blocks.push({
        type: 'paragraph',
        label: 'Anyone who gets this can see',
        text: `${visible.map((line) => `• ${line}`).join('\n')}\n\nOn GitHub, Gitea or any other Git service, `
            + `choose a private repository unless you mean to share ${currentOnly ? 'this' : 'all of it'}.`
    });
    if (!currentOnly && !bundle) {
        blocks.push({
            type: 'paragraph',
            label: summary.preservesGit ? 'Continue the repository' : 'The first time you upload it',
            text: summary.preservesGit
                ? 'Use a normal Git push. If the remote has changed, fetch and merge first. Never force-push this backup.'
                : 'Use a new, empty repository, created without a README. Later backups can go to the same one.'
        });
    } else if (currentOnly) {
        blocks.push({
            type: 'paragraph',
            label: 'Upload it to a new, empty repository',
            text: 'Create it without a README. This copy stands alone, so Git will not add it to a repository that already holds another backup. '
                + 'To keep one backup up to date, save all versions instead.'
        });
    }

    if (summary.detached) {
        blocks.push({ type: 'paragraph', label: 'Detached HEAD',
            text: 'This version is checked out without moving a branch. Create a branch here in Git before pushing.' });
    }
    if (summary.lfsPointers) {
        blocks.push({ type: 'paragraph', label: 'Git LFS',
            text: bundle === 'raw' ? 'Only pointers are included. Choose a portable bundle ZIP to include available LFS files.' : [
                `${summary.lfsPointers - summary.missingLfs.length} of ${summary.lfsPointers} Git LFS files included`
                    + (summary.lfsBytes ? ` (${formatBytes(summary.lfsBytes)}).` : '.'),
                summary.missingLfs.length ? 'Recover missing files from the original LFS server before publishing.' : '',
                bundle ? 'Use the ZIP in Grid to restore the LFS cache.' : 'After extracting, run git lfs install --local and git lfs checkout. Upload LFS contents with git lfs push --all origin before pushing Git branches.'
            ].filter(Boolean).join(' ') });
    }
    if (summary.shallowGit) {
        blocks.push({
            type: 'paragraph', label: 'Shallow Git history',
            text: 'The original repository already holds the missing history. Import a deeper clone to fill gaps before publishing to a different repository.'
        });
    }
    if (summary.symlinks) {
        blocks.push({
            type: 'paragraph', label: 'Symbolic links',
            text: `${plural(summary.symlinks, 'link')} in the checkout. Git keeps the links. The ZIP shows their targets as plain text.`
        });
    }
    if (summary.submodules?.length) {
        const pins = summary.submodules.slice(0, 5)
            .map(({ path, commit }) => `• ${shorten(path)} @ ${commit.slice(0, 12)}`);
        blocks.push({
            type: 'paragraph', label: 'Submodules',
            text: [`${plural(summary.submodules.length, 'pinned repository', 'pinned repositories')}. Only the references and tracked settings are included.`,
                ...pins, 'Review .gitmodules before initializing submodules in Git.'].join('\n')
        });
    }

    if (summary.lostAssets?.length) {
        blocks.push({
            type: 'paragraph',
            label: 'This cannot be added to your earlier backup',
            text: `${plural(summary.lostAssets.length, 'file')} in it ${summary.lostAssets.length === 1 ? 'is' : 'are'} `
                + 'no longer on this computer. To continue it, cancel, import the earlier backup to get '
                + `${summary.lostAssets.length === 1 ? 'the file' : 'the files'} back, and try again. `
                + 'Otherwise upload this one to a new, empty repository.'
        });
    }

    if (summary.allAssetBytesIncluded === false || summary.assets || summary.externalDependencies || summary.coordinated) {
        const external = summary.externalDependencies || summary.coordinated;
        const complete = summary.allAssetBytesIncluded !== false && !external;
        blocks.push({
            type: 'paragraph',
            label: complete ? 'Attached files included' : 'Other files or versions needed',
            text: [
                summary.allAssetBytesIncluded === false
                    ? 'Some file contents are missing. Keep the originals separately.'
                    : summary.assets ? 'All required attachment bytes are available for the versions shown.' : '',
                external ? 'Linked histories are separate. Back up related versions and any base or nested Prefabs too.' : '',
                'Installed modules are not bundled.'
            ].filter(Boolean).join(' ')
        });
    }

    const absent = [];
    if (summary.laterAssets?.length) {
        absent.push(`${plural(summary.laterAssets.length, 'file')} that arrived after your last backup `
            + `(${summary.laterAssets.length === 1 ? 'it' : 'they'} will be in the next version you record)`);
    }
    if (summary.missingAssets.length) {
        absent.push(`${plural(summary.missingAssets.length, 'file')} whose contents are not on this computer`);
    }
    if (summary.largeAssets.length) {
        absent.push(`${plural(summary.largeAssets.length, 'file')} too large for many Git services (`
            + `${summary.largeAssets.map(({ size: bytes }) => formatBytes(bytes)).slice(0, 5).join(', ')})`);
    }
    if (summary.checkpoints) absent.push(`${plural(summary.checkpoints, 'checkpoint')} (only recorded versions are backed up)`);
    if (currentOnly) absent.push('earlier versions and other branches');
    else if (summary.incomplete) absent.push('older versions this computer never received');
    if (absent.length) {
        blocks.push({
            type: 'paragraph', label: 'Not included', text: absent.map((line) => `• ${line}`).join('\n')
        });
    }
    return blocks;
}

/**
 * Ask what to back up, make it with `exportBackup({ currentOnly })`, show what
 * is in it, then save it. Returns the filename, or null when declined.
 */
export async function saveHistoryBackup(grid, exportBackup, signal, { onPreparing } = {}) {
    const ui = () => grid.modules.get('core.ui')?.api;
    const picked = await ui()?.confirm?.({
        title: 'What should this backup hold?',
        message: HISTORY_PREVIEW_NOTE,
        choicesLabel: 'Include',
        pickOne: true,
        choices: [
            { id: 'all', checked: true, label: 'All recorded versions and branches' },
            { id: 'current', checked: false, label: 'Current version only: a copy to share, without the past' },
            { id: 'current-lfs', checked: false, label: 'Current version in a new Git LFS repository' },
            { id: 'current-sha256', checked: false, label: 'Current version in a new SHA-256 repository' },
            { id: 'bundle', checked: false, label: 'Standard Git bundle (.bundle)' },
            { id: 'portable', checked: false, label: 'Portable Git bundle with available LFS files (.zip)' },
            { id: 'incremental', checked: false, label: 'Incremental Git bundle from a full backup (.bundle)' },
            { id: 'incremental-portable', checked: false, label: 'Incremental bundle with available LFS files (.zip)' }
        ],
        confirmLabel: 'Continue',
        signal
    });
    if (!Array.isArray(picked) || signal?.aborted) return null;
    const [choice] = picked;
    if (!choice) return null;
    const options = { currentOnly: choice.startsWith('current') };
    if (choice === 'current-lfs') options.lfs = true;
    if (choice === 'current-sha256') options.objectFormat = 'sha256';
    if (choice === 'bundle' || choice === 'incremental') options.bundle = 'raw';
    if (choice.endsWith('portable')) options.bundle = 'portable';
    if (choice.startsWith('incremental')) {
        options.base = await chooseBase(grid, signal);
        if (!options.base) return null;
    }
    onPreparing?.();
    const result = await withProgress(signal, 'Preparing Git backup', task => exportBackup({ ...options, ...task }));
    if (!result || signal?.aborted) return null;
    const { bytes, filename, summary } = result;
    const accepted = await ui()?.confirm?.({
        title: 'Save this backup?',
        blocks: describeBackup(summary, bytes.length),
        confirmLabel: 'Save backup',
        signal
    });
    if (accepted !== true || signal?.aborted) return null;
    const startDownload = () => {
        if (signal?.aborted) return false;
        const type = summary.bundle === 'raw' ? 'application/octet-stream' : 'application/zip';
        downloadFile(new Blob([bytes], { type }), filename);
        return true;
    };
    const started = result.remember ? await result.remember(startDownload) : startDownload();
    return started ? filename : null;
}

function downloadFile(blob, filename) {
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    // Revoking at once can cancel a large save before the browser reads it.
    setTimeout(() => URL.revokeObjectURL(url), 60000);
}

/** The file the person chose, or null. */
async function pickFile(signal) {
    return new Promise((resolve) => {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = '.zip,.bundle';
        input.hidden = true;
        const finish = (file) => {
            signal?.removeEventListener('abort', cancel);
            input.remove();
            resolve(signal?.aborted ? null : file);
        };
        const cancel = () => finish(null);
        input.addEventListener('cancel', cancel, { once: true });
        input.addEventListener('change', () => finish(input.files?.[0] || null), { once: true });
        signal?.addEventListener('abort', cancel, { once: true });
        document.body.appendChild(input);
        input.click();
    });
}

async function chooseBase(grid, signal) {
    const pick = await grid.modules.get('core.ui')?.api?.confirm?.({
        title: 'Choose the base backup',
        message: 'Select the full Git ZIP or bundle that contains the shared history. Keep it together with the incremental file.',
        confirmLabel: 'Choose file', signal
    });
    if (pick !== true || signal?.aborted) return null;
    const file = await pickFile(signal);
    if (!file) return null;
    if (file.size > 512 * 1024 * 1024) throw new Error('The base backup is too large');
    return new Uint8Array(await file.arrayBuffer());
}

// Show a cancellable status only for work long enough to interrupt.
async function withProgress(signal, label, work) {
    if (typeof document === 'undefined') return work(signal ? { signal } : {});
    const controller = new AbortController();
    const task = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const bar = document.createElement('div');
    bar.style.cssText = 'position:fixed;bottom:18px;left:50%;transform:translateX(-50%);z-index:99999;display:flex;gap:12px;align-items:center;padding:12px 16px;background:#15232f;color:white;border-radius:8px';
    const status = document.createElement('span');
    status.setAttribute('role', 'status');
    status.textContent = label + '…';
    const cancel = document.createElement('button');
    cancel.textContent = 'Cancel';
    cancel.onclick = () => controller.abort();
    bar.append(status, cancel);
    const timer = setTimeout(() => document.body.appendChild(bar), 600);
    const hide = () => { clearTimeout(timer); bar.remove(); };
    try {
        return await work({ signal: task, onProgress: count => {
            status.textContent = label + ' · ' + plural(count, 'version');
        } }, hide);
    } catch (error) {
        if (task.aborted) return null;
        throw error;
    } finally {
        hide();
    }
}

async function importSvn(grid, signal, importFile) {
    const confirm = options => grid.modules.get('core.ui')?.api?.confirm?.({ signal, ...options });
    const selected = await confirm({
        title: 'Open Subversion project',
        message: 'Choose the folder containing grid.json. Reading a working copy stays offline. To pull updates, read the same repository URL again.',
        choicesLabel: 'Source', pickOne: true, confirmLabel: 'Continue',
        choices: [
            { id: 'local', label: 'Clean working copy · one snapshot', checked: true },
            { id: 'remote', label: 'HTTPS project or branch · read visible history', checked: false },
            { id: 'tag', label: 'HTTPS tag · keep this path read-only', checked: false }
        ]
    });
    if (!Array.isArray(selected) || signal?.aborted) return null;
    const remote = ['remote', 'tag'].includes(selected[0]);
    const url = remote ? await confirm({
        title: 'Read SVN history', textLabel: 'HTTPS project URL', confirmLabel: 'Review connection',
        message: 'Leave credentials out of the URL. Sign in first with your system SVN client if needed.'
    }) : null;
    if ((remote && !url) || signal?.aborted) return null;
    return withProgress(signal, 'Reading Subversion project', async (task, hide) => {
        const id = crypto.randomUUID();
        const desktop = globalThis.gridDesktop;
        const cancel = () => desktop.cancelSvnHistory(id).catch(() => {});
        task.signal?.addEventListener('abort', cancel, { once: true });
        try {
            const svn = await desktop.readSvnHistory(id, url);
            if (!svn || task.signal?.aborted) return null;
            if (remote) svn.role = selected[0] === 'tag' ? 'tag' : 'branch';
            return await importFile(null, {
                ...task, svn,
                review: async ({ source, versions, objects, missingAssets, externals }) => {
                    hide?.();
                    return await confirm({
                        title: 'Import SVN versions for review?',
                        message: [
                            source.path + ' · last changed r' + source.revision + ' · examined through r' + source.peg,
                            plural(versions, 'version') + ' · ' + plural(objects.length, 'object') + ' in the latest version',
                            objects.slice(0, 5).join(', ') + (objects.length > 5 ? '…' : ''),
                            missingAssets ? plural(missingAssets, 'attachment') + ' missing or unverified' : '',
                            externals ? 'External checkouts are excluded.' : '',
                            'SVN author names are unverified. Only visible content is included. Review missing objects before applying changes.'
                        ].filter(Boolean).join('\n'),
                        confirmLabel: 'Import for review', signal: task.signal
                    }) === true;
                }
            });
        } finally {
            task.signal?.removeEventListener('abort', cancel);
        }
    });
}


export async function importHistoryBackup(grid, signal, desktop, importFile) {
    if (signal?.aborted) return null;
    if (desktop === 'svn') return importSvn(grid, signal, importFile);
    const native = desktop ? await globalThis.gridDesktop?.importHistoryRepository?.() : null;
    if (signal?.aborted || (desktop && !native)) return null;
    const file = native ? new Blob([native.bytes], { type: 'application/zip' }) : await pickFile(signal);
    if (!file || signal?.aborted) return null;
    let base;
    const run = () => withProgress(signal, 'Checking Git history', (task, hide) => importFile(file, {
        ...task, base,
        review: async info => {
            hide?.();
            const format = info.objectFormat === 'sha256' ? 'SHA-256' : 'SHA-1';
            const details = [
                info.objectFormat ? format + (info.bundle ? ' bundle v' + info.bundle.version :
                    native?.reftable ? ' with reftable' : ' with file refs') : 'Unsigned snapshot without Git history',
                plural(info.versions, 'version') + ', ' + plural(info.branches, 'tip'),
                info.shallow ? 'Shallow history' : '',
                info.partial ? 'Partial clone with required Git objects present' : '',
                info.detached ? 'Detached HEAD' : '',
                info.bundle?.ambiguous ? 'The bundle does not identify a unique active branch. Check the branch before editing.' : '',
                info.skipped ? info.skipped + ' unreadable versions omitted from the timeline' : '',
                info.lfsPointers ? (info.lfsPointers - info.missingLfs) + ' of ' + info.lfsPointers + ' Git LFS files verified' : '',
                info.missingAssets ? plural(info.missingAssets, 'attached file') + ' missing' : '',
                native?.occupied.length ? 'Checked out elsewhere: ' + native.occupied.slice(0, 5).map(shorten).join(', ') : '',
                native?.fetched.length ? 'Retrieved missing content with ' + native.fetched.join(' and ') : '',
                'Grid reads only committed versions of a repository. Staged changes, unstaged edits and untracked files stay behind. Your checkout stays unchanged.'
            ];
            return await grid.modules.get('core.ui')?.api?.confirm?.({
                title: native?.linked ? 'Import this linked worktree?' : native ? 'Import this Git checkout?' : 'Import this backup?',
                message: details.filter(Boolean).join('\n'), confirmLabel: 'Import', signal: task.signal
            }) === true;
        }
    }));
    try {
        return await run();
    } catch (error) {
        if (desktop || !error.message.includes('needs its base backup')) throw error;
        base = await chooseBase(grid, signal);
        return base ? run() : null;
    }
}

/** One line on what arrived, for a notice. */
export function describeImport(result) {
    if (result.unchanged) return 'SVN is up to date through r' + result.source.peg;
    const parts = [`Imported ${plural(result.commits.length, 'version')}`];
    if (result.source) parts.push('SVN r' + result.source.revision);
    if (result.objectFormat) parts.push(result.objectFormat === 'sha256' ? 'SHA-256' : 'SHA-1');
    if (result.bundle?.ambiguous) parts.push('bundle did not uniquely identify the active branch');
    if (result.unsigned) parts.push(`${result.unsigned} without a valid signature`);
    if (result.skipped?.length) parts.push(`${result.skipped.length} unreadable and left out`);
    if (result.missingAssets.length) {
        parts.push(`${plural(result.missingAssets.length, 'attached file')} did not come with it`);
    }
    if (result.detached) parts.push('detached HEAD, branches stay in place');
    if (result.historyIncluded) parts.push('committed files only');
    if (result.partial) parts.push('all required objects found in this partial clone');
    if (result.tags || result.notes || result.remotes) parts.push('full backups include tags, notes and remote-tracking refs when present');
    if (result.lfsPointers) parts.push(`${result.lfsPointers - result.missingLfs.length} of ${result.lfsPointers} Git LFS files verified`);
    if (result.changedAssets) parts.push(result.historyIncluded
        ? 'changed asset contents use their actual hashes in Grid'
        : 'some asset contents did not match their filenames');
    if (result.preservesGit) parts.push('full backups retain Git emails and all tracked files');
    if (result.shallowGit) parts.push('shallow Git history, import a deeper clone to fill gaps');
    if (result.symlinks) parts.push(`${plural(result.symlinks, 'symbolic link')} kept as text`);
    if (result.submodules?.length) {
        const state = { missing: 'no checkout', matched: 'matches pin', different: 'different revision', unknown: 'unverified' };
        parts.push('submodule contents stay in Git');
        for (const { path, commit, checkout } of result.submodules.slice(0, 5)) {
            parts.push(`${shorten(path)} @ ${commit.slice(0, 10)} (${state[checkout]})`);
        }
        if (result.submodules.length > 5) parts.push(`and ${result.submodules.length - 5} more`);
    }
    if (result.historyIncluded === false) parts.push('this zip has no earlier versions');
    return parts.join('; ');
}
