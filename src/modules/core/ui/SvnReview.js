// All choices are explicit, including deletion. Cancelling any question
// abandons this review without installing a partial resolution.
export async function reviewSvnConflicts(grid, conflicts, signal) {
    const confirm = options => grid.modules.get('core.ui')?.api?.confirm?.({ ...options, signal });
    const resolutions = {};
    const show = value => value === undefined ? '(deleted)' : JSON.stringify(value).slice(0, 2000);
    for (const conflict of conflicts) {
        if (signal?.aborted) return null;
        const hint = ({
            'delete/edit': 'One side deleted this item. Choose the deleted side to remove it.',
            move: 'Both sides changed placement. Choose a complete transform value.',
            attachment: 'The file content differs. Choose the attachment you want to keep.',
            property: 'Both sides edited the same property.'
        })[conflict.kind];
        const choice = await confirm({
            title: 'Resolve SVN ' + conflict.kind + ' conflict',
            message: [conflict.path, hint, 'Base · ' + show(conflict.base), 'Local · ' + show(conflict.ours),
                'Incoming · ' + show(conflict.theirs)].join('\n\n'),
            choicesLabel: 'Resolution', pickOne: true, confirmLabel: 'Use selection',
            choices: [
                { id: 'ours', label: 'Keep local', checked: true },
                { id: 'theirs', label: 'Use incoming', checked: false },
                { id: 'manual', label: 'Enter a JSON value', checked: false }
            ]
        });
        if (!Array.isArray(choice) || !choice.length) return null;
        if (choice[0] === 'manual') {
            const raw = await confirm({ title: 'Manual resolution', textLabel: conflict.path,
                message: 'Enter valid JSON. Put quotes around a text value.', confirmLabel: 'Use value' });
            if (!raw) return null;
            try { resolutions[conflict.id] = { manual: JSON.parse(raw) }; }
            catch { throw new Error('Invalid JSON. The merge was cancelled.'); }
        } else resolutions[conflict.id] = choice[0];
    }
    return signal?.aborted ? null : resolutions;
}

export async function publishSvnVersion(grid, signal, publish) {
    const ui = () => grid.modules.get('core.ui')?.api;
    const url = await ui()?.confirm?.({ title: 'Publish one recorded version to SVN',
        message: 'Use the accepted project URL. Grid includes version IDs in .grid-svn.json. Grid will check the accepted base and prepare a private checkout for review.',
        textLabel: 'HTTPS project URL', confirmLabel: 'Continue', signal });
    if (!url || signal?.aborted) return;
    const message = await ui()?.confirm?.({ title: 'Describe this change', textLabel: 'SVN log message',
        message: 'Publishing creates a permanent server revision. Undo requires a new revision.',
        confirmLabel: 'Prepare preview', signal });
    if (!message || signal?.aborted) return;
    try {
        const result = await publish(url, message, signal, async queue => {
            const selected = await ui()?.confirm?.({
                title: 'Publish queued Grid versions', message: queue.slice(0, 10)
                    .map(item => item.id.slice(0, 10) + ' · ' + item.message).join('\n'),
                choicesLabel: 'Publication', pickOne: true, confirmLabel: 'Review revision', signal,
                choices: [
                    { id: 'next', label: 'Only the oldest pending version', checked: true },
                    { id: 'group', label: 'Group all ' + queue.length + ' versions in one SVN revision', checked: false }
                ]
            });
            return selected?.[0];
        });
        if (result) ui()?.showNotification?.('Verified SVN revision r' + result.revision
            + (result.remaining ? ' · ' + result.remaining + ' still pending' : ''), 5000);
    } catch (error) {
        if (!signal?.aborted) ui()?.showNotification?.(error.message || 'SVN publication failed', 8000);
    }
}

export async function manageSvn(grid, signal, getStatus) {
    const ui = () => grid.modules.get('core.ui')?.api;
    const confirm = options => ui()?.confirm?.({ ...options, signal });
    const desktop = globalThis.gridDesktop;
    let token;
    try {
        const state = await getStatus();
        if (signal.aborted) return;
        const selected = await confirm({
            title: 'Manage SVN', choicesLabel: 'Operation', pickOne: true, confirmLabel: 'Continue',
            message: [state.path + ' · accepted r' + state.revision,
                state.tag ? 'Read-only tag' : 'Editable project',
                state.unpublished ? 'Recorded changes await publication' : 'Recorded version matches the local base',
                state.pending + ' incoming reviews'].join('\n'),
            choices: [
                { id: 'status', label: 'Check server revision', checked: true },
                { id: 'recover', label: 'Review publication', checked: false },
                ...(state.tag ? [] : [
                    { id: 'branch', label: 'Create branch from accepted revision', checked: false },
                    { id: 'lock', label: 'Reserve a file', checked: false },
                    { id: 'unlock', label: 'Release a file lock', checked: false }
                ])
            ]
        });
        if (!Array.isArray(selected) || !selected[0] || signal.aborted) return;
        const action = selected[0];
        const url = await confirm({ title: 'Review SVN connection', textLabel: 'HTTPS project URL',
            message: 'Enter the URL for ' + state.path + '. Use a trusted server.', confirmLabel: 'Continue' });
        if (!url || signal.aborted) return;
        let target;
        if (['branch', 'lock', 'unlock'].includes(action)) {
            const branch = action === 'branch';
            target = await confirm({ title: branch ? 'New branch' : 'Select a versioned file',
                textLabel: branch ? 'Repository-relative destination' : 'Project-relative file',
                message: branch ? 'Example: branches/workshop. The parent directory must exist.'
                    : 'Example: objects/1a/lamp.json. This applies to the server file.',
                confirmLabel: 'Review' });
            if (!target || signal.aborted) return;
        }
        const check = async () => {
            const live = await getStatus();
            if (signal.aborted || JSON.stringify(live) !== JSON.stringify(state)) throw new Error('SVN history changed. Review again.');
        };
        await check();
        const { uuid, path, revision } = state;
        token = (await desktop.prepareSvnPublish({ action, url, target, uuid, path, revision }))?.token;
        if (!token) return;
        await check();
        const result = await desktop.finishSvnPublish(token);
        if (!signal.aborted) ui()?.showNotification?.(result.message, 8000);
    } catch (error) {
        if (!signal.aborted) ui()?.showNotification?.(error.message || 'Could not complete the SVN operation.', 8000);
    } finally {
        if (token) await desktop.cancelSvnPublish(token).catch(() => {});
    }
}
