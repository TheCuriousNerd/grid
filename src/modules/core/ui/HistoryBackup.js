import { LAYER_HISTORY_PACKAGE_EXTENSION } from '../spaces/LayerHistoryPackage.js';

/** Saving and choosing history backups, shared by worlds and Prefabs. */

const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

function formatBytes(bytes) {
    return bytes < 1024 * 1024
        ? `${Math.max(1, Math.round(bytes / 1024))} KB`
        : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** What a person should know before this file goes anywhere, as dialog blocks. */
export function describeBackup(summary, size) {
    const files = summary.assets
        ? `, and ${plural(summary.assets, 'attached file')} (${formatBytes(summary.assetBytes)})` : '';
    const blocks = [{
        type: 'paragraph',
        text: `A zipped Git repository, ${formatBytes(size)}: ${plural(summary.versions, 'version')} on `
            + `${plural(summary.branches.length, 'branch', 'branches')}, `
            + `${plural(summary.objects, 'object')} in the latest${files}.`
    }];

    const visible = ['every recorded version, including names, text and links inside objects'];
    if (summary.deletedObjects) visible.push(plural(summary.deletedObjects, 'object') + ' you have since deleted');
    if (summary.messages) visible.push(plural(summary.messages, 'version message'));
    visible.push(`the public ${summary.authors === 1 ? 'key' : 'keys'} of ${plural(summary.authors, 'author')}`);
    blocks.push({
        type: 'paragraph',
        label: 'Anyone who gets this can see',
        text: `${visible.map((line) => `• ${line}`).join('\n')}\n\nOn GitHub, choose a private repository unless you mean to share all of it.`
    });

    const absent = [];
    if (summary.missingAssets.length) {
        absent.push(`${plural(summary.missingAssets.length, 'file')} whose contents are not on this computer`);
    }
    if (summary.largeAssets.length) {
        absent.push(`${plural(summary.largeAssets.length, 'file')} too large for GitHub (`
            + `${summary.largeAssets.map(({ size: bytes }) => formatBytes(bytes)).slice(0, 5).join(', ')})`);
    }
    if (summary.checkpoints) absent.push(`${plural(summary.checkpoints, 'checkpoint')} (only recorded versions are backed up)`);
    if (summary.incomplete) absent.push('older versions this computer never received');
    if (absent.length) {
        blocks.push({
            type: 'paragraph', label: 'Not included', text: absent.map((line) => `• ${line}`).join('\n')
        });
    }
    return blocks;
}

/** Show what is in a finished export, then save it. False when declined. */
export async function saveHistoryBackup(grid, { bytes, filename, summary }, signal) {
    const accepted = await grid.modules.get('core.ui')?.api?.confirm?.({
        title: 'Save this backup?',
        blocks: describeBackup(summary, bytes.length),
        confirmLabel: 'Save backup',
        signal
    });
    if (accepted !== true || signal?.aborted) return false;
    downloadFile(new Blob([bytes], { type: 'application/zip' }), filename);
    return true;
}

export function downloadFile(blob, filename) {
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
        input.accept = `.zip,${LAYER_HISTORY_PACKAGE_EXTENSION}`;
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
