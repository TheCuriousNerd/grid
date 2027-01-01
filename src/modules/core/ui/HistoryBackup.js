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
    const { currentOnly } = summary;
    const blocks = [{
        type: 'paragraph',
        text: currentOnly
            ? `A zipped Git repository, ${formatBytes(size)}: only the current version, with `
                + `${plural(summary.objects, 'object')}${files}.`
            : `A zipped Git repository, ${formatBytes(size)}: ${plural(summary.versions, 'version')} on `
            + `${plural(summary.branches.length, 'branch', 'branches')}, `
            + `${plural(summary.objects, 'object')} in the latest${files}.`
    }];

    const visible = [currentOnly
        ? 'everything in this version, including names, text and links inside objects'
        : 'every recorded version, including names, text and links inside objects'];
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
    if (!currentOnly) {
        blocks.push({
            type: 'paragraph',
            label: 'The first time you upload it',
            text: 'Use a new, empty repository, created without a README. Later backups can go to the same one.'
        });
    } else {
        blocks.push({
            type: 'paragraph',
            label: 'Upload it to a new, empty repository',
            text: 'Create it without a README. This copy stands alone, so Git will not add it to a repository that already holds another backup. '
                + 'To keep one backup up to date, save all versions instead.'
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
                    : summary.assets ? 'This ZIP includes all attached files for the versions shown.' : '',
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
            { id: 'current', checked: false, label: 'Current version only: a copy to share, without the past' }
        ],
        confirmLabel: 'Continue',
        signal
    });
    if (!Array.isArray(picked) || signal?.aborted) return null;
    onPreparing?.();
    const result = await exportBackup({ currentOnly: picked.includes('current') });
    if (!result || signal?.aborted) return null;
    const { bytes, filename, summary } = result;
    const accepted = await ui()?.confirm?.({
        title: 'Save this backup?',
        blocks: describeBackup(summary, bytes.length),
        confirmLabel: 'Save backup',
        signal
    });
    if (accepted !== true || signal?.aborted) return null;
    await result.remember?.();
    if (signal?.aborted) return null;
    downloadFile(new Blob([bytes], { type: 'application/zip' }), filename);
    return filename;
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
export function chooseHistoryFile(signal) {
    return new Promise((resolve) => {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = '.zip';
        input.hidden = true;
        const finish = (file) => {
            input.remove();
            resolve(signal?.aborted ? null : file);
        };
        input.addEventListener('cancel', () => finish(null), { once: true });
        input.addEventListener('change', () => finish(input.files?.[0] || null), { once: true });
        signal?.addEventListener('abort', () => finish(null), { once: true });
        document.body.appendChild(input);
        input.click();
    });
}

/** One line on what arrived, for a notice. */
export function describeImport(result) {
    const parts = [`Imported ${plural(result.commits.length, 'version')}`];
    if (result.unsigned) parts.push(`${result.unsigned} without a valid signature`);
    if (result.skipped?.length) parts.push(`${result.skipped.length} unreadable and left out`);
    if (result.missingAssets.length) {
        parts.push(`${plural(result.missingAssets.length, 'attached file')} did not come with it`);
    }
    if (result.historyIncluded === false) parts.push('this zip has no earlier versions');
    return parts.join('; ');
}
