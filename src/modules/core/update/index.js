import { UpdateManager } from './UpdateManager.js';

// core.update — keep a source checkout current with its upstream.
//
// The server does the privileged work (fetch, fast-forward, install, rebuild)
// behind loopback-only routes; this module is the user surface: an `update`
// console command, a Cyberdeck → System section, and a periodic background
// check that notifies when upstream has new commits.
export default {
    async onLoad(grid, ctx) {
        this.grid = grid;
        console.log('core.update loading...');

        this.manager = new UpdateManager(grid, ctx);

        // Callers invoke api methods detached; bind them to this module
        // object (re-binding an already-bound method is a no-op on reload).
        for (const key of Object.keys(this.api)) {
            this.api[key] = this.api[key].bind(this);
        }

        // Resolved live: core.console may hot-swap under a long-lived command
        // callback (the console carries foreign commands across its reloads).
        const consoleLog = (message, color) =>
            grid.modules.get('core.console')?.api?.log?.(message, color);

        ctx.use(grid.modules.get('core.console')?.api?.registerCommand?.('update', async (args) => {
            const manager = this.manager;
            if (!manager) return;
            const sub = (args[0] || 'status').toLowerCase();
            try {
                if (sub === 'status') {
                    consoleLog(manager.describeStatus(await manager.getStatus()));
                } else if (sub === 'check') {
                    consoleLog('Checking for updates...');
                    const result = await manager.check();
                    if (result.channel === 'release') {
                        if (!result.supported || result.reason) {
                            consoleLog(`Release check: ${result.reason || 'unavailable'}` +
                                (result.detail ? ` — ${result.detail}` : ''), '#ffbd66');
                        } else if (result.newer) {
                            consoleLog(`Release ${result.latest.tag} is available (you have ${result.appVersion}).`);
                            if (result.latest.name && result.latest.name !== result.latest.tag) {
                                consoleLog(`  ${result.latest.name}`);
                            }
                            consoleLog('Run `update apply` to update.');
                        } else {
                            consoleLog(result.latest?.tag
                                ? `Up to date; newest release is ${result.latest.tag}.`
                                : 'Up to date.');
                        }
                    } else if (!result.supported) {
                        consoleLog(manager.describeStatus(result), '#ffbd66');
                    } else if (Number.isInteger(result.behind) && result.behind > 0) {
                        consoleLog(`${result.behind} new commit${result.behind === 1 ? '' : 's'} on ${result.upstream}:`);
                        for (const entry of result.commits || []) {
                            consoleLog(`  ${entry.commit} ${entry.subject}`);
                        }
                        consoleLog('Run `update apply` to update.');
                    } else if (result.reason) {
                        consoleLog(`Could not compare with upstream: ${result.reason}`, '#ffbd66');
                    } else {
                        consoleLog(`Up to date with ${result.upstream}.`);
                    }
                } else if (sub === 'apply') {
                    const status = await manager.getStatus();
                    const pref = manager.getChannel();
                    const resolved = pref === 'auto'
                        ? (status.defaultChannel || 'source')
                        : (pref === 'commits' ? 'source' : 'release');
                    if (resolved === 'release') {
                        consoleLog('Updating from releases; progress follows...');
                        const outcome = await manager.applyRelease({
                            onProgress: (line) => consoleLog(`  ${line}`)
                        });
                        consoleLog(manager.describeReleaseOutcome(outcome),
                            outcome.started ? undefined : '#ffbd66');
                    } else {
                        consoleLog('Updating from commits; progress follows...');
                        const outcome = await manager.apply({ onProgress: (line) => consoleLog(`  ${line}`) });
                        if (!outcome.started) {
                            consoleLog(outcome.busy
                                ? `An update is already ${outcome.busy}.`
                                : manager.describeStatus(outcome), '#ffbd66');
                        } else {
                            consoleLog(manager.describeResult(outcome.job));
                        }
                    }
                } else if (sub === 'restart') {
                    consoleLog('Restarting Grid...');
                    await manager.restart();
                } else if (sub === 'core') {
                    const action = (args[1] || 'status').toLowerCase();
                    if (action === 'status' || action === 'list') {
                        const coreStatus = await manager.getCoreImageStatus();
                        consoleLog(manager.describeCoreImageStatus(coreStatus));
                        if (action === 'list') {
                            for (const image of coreStatus.installed || []) {
                                const state = image.pending ? 'pending' : image.active ? 'active' : 'installed';
                                consoleLog(`  ${image.imageId}  ${image.version}  ${image.channel}  ${state}`);
                            }
                        }
                    } else if (action === 'reload') {
                        await manager.reloadCore();
                    } else if (action === 'activate' && args[2]) {
                        const result = await manager.activateCoreImage(args[2]);
                        consoleLog(result.reloadRequired
                            ? 'Core image selected. Run `update core reload` to try it.'
                            : 'That core image is already active.');
                    } else if (action === 'bundled') {
                        const result = await manager.useBundledCore();
                        consoleLog(result.reloadRequired
                            ? 'Bundled recovery core selected. Run `update core reload` to use it.'
                            : 'Bundled recovery core is already selected.');
                    } else if (action === 'install' && args[2]) {
                        const result = await manager.installCoreImageUrl(args[2]);
                        consoleLog(`Installed ${result.image.imageId}. Activate it explicitly after review.`);
                    } else if (action === 'latest') {
                        const result = await manager.installLatestCoreImage();
                        consoleLog(`Installed ${result.image.imageId} from ${result.release.tag}. Activate it explicitly after review.`);
                    } else if (action === 'dev' && ['on', 'off'].includes((args[2] || '').toLowerCase())) {
                        const enabled = args[2].toLowerCase() === 'on';
                        const result = await manager.setCoreImageDeveloperMode(enabled);
                        consoleLog(`Core image Developer Mode is ${result.developerMode ? 'on' : 'off'}.` +
                            (result.reloadRequired ? ' Restart Grid to finish returning to bundled core.' : ''));
                    } else {
                        consoleLog('Usage: update core [status|list|latest|reload|activate <image-id>|bundled|install <github-url>|dev on|off]', '#ffbd66');
                    }
                } else if (sub === 'auto') {
                    const value = (args[1] || '').toLowerCase();
                    if (value === 'on' || value === 'off') {
                        manager.setAutoCheckEnabled(value === 'on');
                    }
                    consoleLog(`Automatic update checks are ${manager.isAutoCheckEnabled() ? 'on' : 'off'}.`);
                } else if (sub === 'channel') {
                    const value = (args[1] || '').toLowerCase();
                    if (['auto', 'commits', 'releases'].includes(value)) {
                        manager.setChannel(value);
                    } else if (value) {
                        consoleLog('Channels: auto, commits, releases', '#ffbd66');
                    }
                    consoleLog(`Update channel: ${manager.getChannel()} ` +
                        '(auto follows commits on a checkout, releases on a packaged build).');
                } else {
                    consoleLog('Usage: update [status|check|apply|restart|core ...|auto on|off|channel auto|commits|releases]', '#ffbd66');
                }
            } catch (error) {
                if (!ctx.signal.aborted) {
                    consoleLog(`Update command failed: ${error?.message || error}`, '#ff6666');
                }
            }
        }, 'Check for and apply Grid updates from git commits or GitHub releases', {
            owner: grid.moduleId,
            usage: 'update [status|check|apply|restart|core ...|auto on|off|channel auto|commits|releases]',
            examples: ['update', 'update check', 'update apply', 'update core status', 'update channel releases'],
            category: 'System'
        }));

        const ui = grid.modules.get('core.ui');
        ctx.use(ui?.api?.registerHelpPage?.({
            id: `${grid.moduleId}:manual`,
            icon: 'grid:upload',
            title: 'Updates',
            blurb: 'Keep Grid current: git commits on a source checkout, GitHub releases on a packaged build.',
            section: 'System',
            order: 900,
            keywords: ['update', 'upgrade', 'git', 'version', 'restart', 'rebuild'],
            html: `
                <p>Grid updates on two channels. <strong>Commits</strong>: a git
                checkout fast-forwards to its upstream branch, reinstalls
                dependencies when they changed, and rebuilds the renderer
                bundle when its sources changed. <strong>Releases</strong>: a
                packaged build compares its version against the newest GitHub
                release and — where the build supports it — downloads and
                installs the new version in place. The default channel is
                automatic: checkouts follow commits, packaged builds follow
                releases; <code>update channel</code> overrides it.</p>
                <p>Use the <code>update</code> console command
                (<code>update check</code>, <code>update apply</code>,
                <code>update restart</code>) or Cyberdeck → System. An
                automatic check runs in the background and notifies once per
                new commit set or release; turn it off with
                <code>update auto off</code>.</p>
                <p>While the repository is private, release checks and
                downloads need a GitHub token with read-only repository
                access. Store one in Cyberdeck → System (it stays on this
                machine and is never sent anywhere but api.github.com), or
                set <code>GH_TOKEN</code> in the environment.</p>
                <p>Updates never touch local work: a checkout with uncommitted
                changes or local commits is left alone and reported instead.
                A packaged build that cannot replace itself — the portable
                Windows build, or an unsigned macOS build — opens the release
                page for a manual download instead.</p>
                <p><strong>Core images</strong> update Grid's JavaScript module
                set without replacing Electron. A complete image is verified
                and selected before core startup; it becomes last-known-good
                only after startup completes. A failed candidate returns to
                the prior image or the bundled recovery core. Signed images
                are accepted normally. Local branch images require the
                explicit Developer Mode switch in Cyberdeck → System.</p>
            `
        }, { owner: grid.moduleId }));
        ctx.use(ui?.api?.registerSettingsSection?.({
            id: 'core.update:updates',
            label: 'Updates',
            description: 'Keep Grid current from git commits or GitHub releases',
            icon: 'grid:upload',
            order: 400,
            system: true, // renders in Cyberdeck → System, not Module Settings
            render: (container) => this._renderSettings(container)
        }, { owner: grid.moduleId }));
    },

    onReady() {
        this.manager?.scheduleAutoCheck();
    },

    onUnload() {
        this.manager?.dispose();
        this.manager = null;
    },

    // Cyberdeck → System → Updates. Rebuilt on every deck refresh; returns a
    // disposer for its status poller.
    _renderSettings(container) {
        const manager = this.manager;
        if (!manager) {
            container.textContent = 'Update manager is not available.';
            return null;
        }

        container.innerHTML = '';
        const statusCard = document.createElement('div');
        statusCard.className = 'cyb-system-card cyb-update-status-card';
        const statusHeading = document.createElement('div');
        statusHeading.className = 'cyb-system-card-heading';
        statusHeading.textContent = 'Update status';
        const status = document.createElement('div');
        status.className = 'cyb-system-status cyb-update-status';
        status.textContent = 'Loading update status...';

        const channelRow = document.createElement('label');
        channelRow.className = 'cyb-system-field';
        const channelLabel = document.createElement('span');
        channelLabel.className = 'cyb-system-field-label';
        channelLabel.textContent = 'Update channel';
        const channelSelect = document.createElement('select');
        channelSelect.className = 'cyb-settings-select cyb-system-select';
        for (const [value, label] of [
            ['auto', 'Auto (commits on a checkout, releases when packaged)'],
            ['commits', 'Commits (git upstream)'],
            ['releases', 'Releases (GitHub)']
        ]) {
            const option = document.createElement('option');
            option.value = value;
            option.textContent = label;
            channelSelect.appendChild(option);
        }
        channelSelect.value = manager.getChannel();
        channelRow.append(channelLabel, channelSelect);

        const controls = document.createElement('div');
        controls.className = 'cyb-system-actions';

        const makeButton = (label, className = '') => {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = `cyb-btn ${className}`.trim();
            button.textContent = label;
            controls.appendChild(button);
            return button;
        };
        const checkButton = makeButton('Check now');
        const applyButton = makeButton('Update now', 'cyb-btn-primary');
        const restartButton = makeButton('Restart Grid');
        restartButton.style.display = 'none';

        const autoRow = document.createElement('label');
        autoRow.className = 'cyb-system-switch';
        const autoToggle = document.createElement('input');
        autoToggle.type = 'checkbox';
        autoToggle.checked = manager.isAutoCheckEnabled();
        autoRow.append(autoToggle, document.createTextNode('Check for updates automatically'));
        statusCard.append(statusHeading, status, channelRow, controls, autoRow);

        // The stored GitHub token: read-only repository access for release
        // checks and downloads while the repository is private. Writes go to
        // the host-machine-guarded app-settings route; the value itself is
        // write-only from here — status reports only whether one is stored.
        const tokenBlock = document.createElement('details');
        tokenBlock.className = 'cyb-system-card cyb-update-token-card';
        const tokenHeading = document.createElement('summary');
        tokenHeading.className = 'cyb-system-card-heading';
        tokenHeading.textContent = 'Private release access';
        const tokenStatus = document.createElement('div');
        tokenStatus.className = 'cyb-system-status cyb-update-token-status';
        tokenStatus.textContent = 'GitHub token: checking...';
        const tokenControls = document.createElement('div');
        tokenControls.className = 'cyb-system-token-controls';
        const tokenInput = document.createElement('input');
        tokenInput.type = 'password';
        tokenInput.placeholder = 'GitHub token (read-only repo access)';
        tokenInput.autocomplete = 'off';
        tokenInput.className = 'cyb-input cyb-system-token-input';
        const tokenSave = document.createElement('button');
        tokenSave.type = 'button';
        tokenSave.className = 'cyb-btn cyb-btn-primary';
        tokenSave.textContent = 'Store token';
        const tokenClear = document.createElement('button');
        tokenClear.type = 'button';
        tokenClear.className = 'cyb-btn';
        tokenClear.textContent = 'Clear';
        tokenControls.append(tokenInput, tokenSave, tokenClear);
        const tokenHint = document.createElement('div');
        tokenHint.className = 'cyb-settings-description';
        tokenHint.textContent = 'Stored on this machine only and sent only to api.github.com. ' +
            'Needed for release checks and downloads while the repository is private; ' +
            'use a fine-grained token limited to read-only repository access.';
        tokenBlock.append(tokenHeading, tokenStatus, tokenControls, tokenHint);

        const coreCard = document.createElement('div');
        coreCard.className = 'cyb-system-card cyb-core-image-card';
        const coreHeading = document.createElement('div');
        coreHeading.className = 'cyb-system-card-heading';
        coreHeading.textContent = 'Core runtime';
        const coreStatus = document.createElement('div');
        coreStatus.className = 'cyb-system-status cyb-core-image-status';
        coreStatus.textContent = 'Loading core runtime status...';

        const developerRow = document.createElement('label');
        developerRow.className = 'cyb-system-switch';
        const developerToggle = document.createElement('input');
        developerToggle.type = 'checkbox';
        developerRow.append(
            developerToggle,
            document.createTextNode('Developer Mode (allow unsigned local/branch core images)')
        );

        const imageRow = document.createElement('label');
        imageRow.className = 'cyb-system-field';
        const imageLabel = document.createElement('span');
        imageLabel.className = 'cyb-system-field-label';
        imageLabel.textContent = 'Image to use on next reload';
        const imageSelect = document.createElement('select');
        imageSelect.className = 'cyb-settings-select cyb-system-select';
        imageRow.append(imageLabel, imageSelect);

        const coreControls = document.createElement('div');
        coreControls.className = 'cyb-system-actions';
        const coreButton = (label, primary = false) => {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = `cyb-btn${primary ? ' cyb-btn-primary' : ''}`;
            button.textContent = label;
            coreControls.appendChild(button);
            return button;
        };
        const activateCoreButton = coreButton('Use on next reload', true);
        const bundledCoreButton = coreButton('Use bundled core');
        const latestCoreButton = coreButton('Install latest GitHub core');
        const reloadCoreButton = coreButton('Reload into selection');
        reloadCoreButton.style.display = 'none';

        const installedHeading = document.createElement('div');
        installedHeading.className = 'cyb-system-card-heading';
        installedHeading.textContent = 'Installed images';
        const deleteAllImagesButton = document.createElement('button');
        deleteAllImagesButton.type = 'button';
        deleteAllImagesButton.className = 'cyb-btn cyb-core-images-delete-all';
        deleteAllImagesButton.textContent = 'Delete all unused images…';
        deleteAllImagesButton.disabled = true;
        const imageList = document.createElement('div');
        imageList.className = 'cyb-core-image-list';
        imageList.setAttribute('aria-label', 'Installed core images');
        const deleteHint = document.createElement('div');
        deleteHint.className = 'cyb-settings-description';
        deleteHint.hidden = true;

        const artifactControls = document.createElement('div');
        artifactControls.className = 'cyb-system-token-controls';
        const artifactInput = document.createElement('input');
        artifactInput.type = 'file';
        artifactInput.accept = '.gridcore,application/json';
        artifactInput.setAttribute('aria-label', 'Choose core runtime image');
        artifactInput.className = 'cyb-input cyb-core-image-file';
        const artifactInstall = document.createElement('button');
        artifactInstall.type = 'button';
        artifactInstall.className = 'cyb-btn';
        artifactInstall.textContent = 'Install file';
        artifactControls.append(artifactInput, artifactInstall);

        const coreUrlControls = document.createElement('div');
        coreUrlControls.className = 'cyb-system-token-controls';
        const coreUrlInput = document.createElement('input');
        coreUrlInput.type = 'url';
        coreUrlInput.placeholder = 'GitHub .gridcore URL';
        coreUrlInput.className = 'cyb-input cyb-core-image-url';
        const coreUrlInstall = document.createElement('button');
        coreUrlInstall.type = 'button';
        coreUrlInstall.className = 'cyb-btn';
        coreUrlInstall.textContent = 'Install URL';
        coreUrlControls.append(coreUrlInput, coreUrlInstall);

        const coreHint = document.createElement('div');
        coreHint.className = 'cyb-settings-description';
        coreHint.textContent = 'Core images replace the complete core module set, not Electron or its security boundary. ' +
            'A new selection is tried on reload and promoted only after Grid finishes starting.';
        coreCard.append(
            coreHeading,
            coreStatus,
            developerRow,
            imageRow,
            coreControls,
            installedHeading,
            deleteAllImagesButton,
            imageList,
            deleteHint,
            artifactControls,
            coreUrlControls,
            coreHint
        );

        const activityCard = document.createElement('div');
        activityCard.className = 'cyb-system-card cyb-system-activity';
        activityCard.hidden = true;
        const activityHeading = document.createElement('div');
        activityHeading.className = 'cyb-system-card-heading';
        activityHeading.textContent = 'Update activity';
        const log = document.createElement('pre');
        log.className = 'cyb-system-log';
        activityCard.append(activityHeading, log);

        container.append(statusCard, coreCard, activityCard, tokenBlock);

        let disposed = false;
        const resolvedChannel = (snapshot) => {
            const pref = manager.getChannel();
            if (pref === 'commits') return 'source';
            if (pref === 'releases') return 'release';
            return snapshot?.defaultChannel || 'source';
        };
        const refresh = async () => {
            try {
                const snapshot = await manager.getStatus();
                if (disposed) return;
                status.textContent = manager.describeStatus(snapshot);
                const channel = resolvedChannel(snapshot);
                const sourceOk = snapshot.channels?.source?.supported === true;
                const releaseOk = snapshot.channels?.release?.configured === true;
                if (channel === 'release') {
                    checkButton.disabled = !releaseOk;
                    applyButton.disabled = !releaseOk;
                } else {
                    checkButton.disabled = !sourceOk || snapshot.phase !== 'idle';
                    applyButton.disabled = !sourceOk || snapshot.phase !== 'idle' || snapshot.dirty === true;
                }
                const result = snapshot.job?.result;
                const finishedUpdate = result?.ok && result.reason === 'updated';
                restartButton.style.display = finishedUpdate ? '' : 'none';
                if (snapshot.job?.log?.length && (snapshot.phase === 'updating' || finishedUpdate || result?.ok === false)) {
                    activityCard.hidden = false;
                    log.textContent = snapshot.job.log.join('\n');
                }
            } catch (error) {
                if (disposed) return;
                status.textContent = `Update status unavailable: ${error?.message || error}`;
                checkButton.disabled = true;
                applyButton.disabled = true;
            }
        };

        const confirmationLifetime = new AbortController();
        const confirm = (options) => this.grid.modules.get('core.ui')?.api?.confirm?.({
            ...options, signal: confirmationLifetime.signal
        }) ?? Promise.resolve(false);
        const imageName = (image) => image.invalid
            ? `Unreadable image · ${image.imageId.slice(0, 19)}…`
            : `${image.version} · ${image.channel} · ${image.createdAt || 'Unknown build date'} · ${image.imageId.slice(0, 19)}…`;
        let coreReloadNeeded = false;
        let installedImages = [];
        let nextBootImageId = null;
        let deletionError = null;
        let deletionUnavailableReason = null;
        let deletingImage = false;
        let imageListKey = null;
        const imageDeleteButtons = new Map();
        const updateImageControls = () => {
            deleteAllImagesButton.disabled = deletingImage || !!deletionUnavailableReason ||
                !installedImages.some((image) => !image.deletionReason);
            const selected = installedImages.find((image) => image.imageId === imageSelect.value);
            activateCoreButton.disabled = !selected || selected.invalid === true;
            for (const image of installedImages) {
                const button = imageDeleteButtons.get(image.imageId);
                if (button) button.disabled = deletingImage || !!deletionUnavailableReason || !!image.deletionReason;
            }
            deleteHint.textContent = deletionError || deletionUnavailableReason || '';
            deleteHint.hidden = !deleteHint.textContent;
        };
        imageSelect.addEventListener('change', updateImageControls);
        deleteAllImagesButton.addEventListener('click', async () => {
            const targets = installedImages.filter((image) => !image.deletionReason);
            if (disposed || deletingImage || deletionUnavailableReason || !targets.length) return;
            deletionError = null;
            deletingImage = true;
            updateImageControls();
            let deleted = 0;
            let skipped = 0;
            const failures = [];
            try {
                const approved = await confirm({
                    title: 'Delete all unused core images?',
                    message: `Delete ${targets.length} installed image(s) from this machine?\n\n` +
                        targets.map((image) => `${imageName(image)}\nImage ID: ${image.imageId}`).join('\n\n') +
                        '\n\nImages needed for running, next boot, or recovery are kept. You can reinstall deleted images from their original files or downloads.',
                    confirmLabel: 'Delete unused images'
                });
                if (!approved || disposed || this.manager !== manager) return;
                const snapshot = await manager.getCoreImageStatus();
                if (disposed || this.manager !== manager) return;
                const unavailable = manager.coreImageDeletionUnavailableReason(snapshot);
                if (unavailable) throw new Error(unavailable);
                for (const target of targets) {
                    if (disposed || this.manager !== manager) return;
                    const current = snapshot.installed?.find((image) => image.imageId === target.imageId);
                    if (!current || current.deletionReason) { skipped++; continue; }
                    try {
                        // Each request also rechecks host-side running/recovery guards.
                        await manager.deleteCoreImage(target.imageId);
                        deleted++;
                    } catch (error) {
                        failures.push(`${target.imageId}: ${error?.message || error}`);
                    }
                }
                if (disposed || this.manager !== manager) return;
                notify(`${deleted} core image(s) deleted.${skipped ? ` ${skipped} image(s) kept because their status changed.` : ''}`);
                if (failures.length) deletionError = `Could not delete ${failures.length} image(s): ${failures.join('; ')}`;
                await refreshCore();
            } catch (error) {
                if (!disposed) deletionError = `Could not delete core images: ${error?.message || error}`;
            } finally {
                deletingImage = false;
                if (!disposed) updateImageControls();
            }
        });
        const deleteImage = async (imageId) => {
            const selected = installedImages.find((image) => image.imageId === imageId);
            if (disposed || deletingImage || !selected || deletionUnavailableReason || selected.deletionReason) return;
            deletionError = null;
            deletingImage = true;
            updateImageControls();
            if (!await confirm({ title: 'Delete installed core image?',
                message: `${imageName(selected)}\n\nImage ID: ${imageId}\n\nThis removes this installed image from this machine. You can install it again from its original file or download.`,
                confirmLabel: 'Delete image' })) {
                deletingImage = false;
                if (!disposed) updateImageControls();
                return;
            }
            if (disposed || this.manager !== manager) return;
            try {
                // The host rechecks active/pending/served/rollback protection
                // against the exact image ID after confirmation.
                await manager.deleteCoreImage(imageId);
                if (disposed) return;
                notify('Core image deleted.');
                await refreshCore();
            } catch (error) {
                if (!disposed) deletionError = `Could not delete core image: ${error?.message || error}`;
            } finally {
                deletingImage = false;
                if (!disposed) updateImageControls();
            }
        };
        const renderImageList = () => {
            const runningImageId = globalThis.gridCoreRuntime?.image?.imageId;
            const key = JSON.stringify([installedImages, nextBootImageId, runningImageId, deletionUnavailableReason]);
            // Preserve keyboard focus and expanded details during status polls.
            if (key === imageListKey) return;
            imageListKey = key;
            imageList.replaceChildren();
            imageDeleteButtons.clear();
            installedHeading.textContent = `Installed images (${installedImages.length})`;
            if (!installedImages.length) {
                imageList.textContent = 'No installed core images.';
                return;
            }
            for (const image of installedImages) {
                const row = document.createElement('div');
                row.className = 'cyb-core-image-row';
                const header = document.createElement('div');
                header.className = 'cyb-core-image-row-header';
                const name = document.createElement('div');
                name.className = 'cyb-core-image-name';
                name.textContent = imageName(image);
                const button = document.createElement('button');
                button.type = 'button';
                button.className = 'cyb-btn cyb-core-image-delete';
                button.textContent = 'Delete';
                button.setAttribute('aria-label', `Delete ${imageName(image)}`);
                button.addEventListener('click', () => deleteImage(image.imageId));
                imageDeleteButtons.set(image.imageId, button);
                header.append(name, button);
                const state = document.createElement('div');
                state.className = 'cyb-settings-description';
                state.textContent = [
                    image.imageId === runningImageId ? 'Running now' : null,
                    image.imageId === nextBootImageId ? image.pending ? 'Pending next boot' : 'Configured' : null,
                    image.invalid ? 'Unreadable' : image.signed ? `Signed by ${image.signer}` : 'Unsigned'
                ].filter(Boolean).join(' · ');
                const details = document.createElement('details');
                details.className = 'cyb-settings-description';
                const summary = document.createElement('summary');
                summary.textContent = 'Image details';
                const identity = document.createElement('div');
                identity.textContent = `Image ID: ${image.imageId}\nCommit: ${image.commit || 'Unknown'}`;
                details.append(summary, identity);
                row.append(header, state, details);
                const reason = deletionUnavailableReason || image.deletionReason;
                button.title = reason || 'Delete this installed core image from this machine';
                if (reason) {
                    const protection = document.createElement('div');
                    protection.className = 'cyb-settings-description cyb-core-image-protection';
                    protection.textContent = reason;
                    row.appendChild(protection);
                }
                imageList.appendChild(row);
            }
        };
        const refreshCore = async (preferredImageId = null) => {
            try {
                const snapshot = await manager.getCoreImageStatus();
                if (disposed) return;
                coreStatus.textContent = manager.describeCoreImageStatus(snapshot);
                developerToggle.checked = snapshot.developerMode === true;
                developerToggle.disabled = snapshot.unsupported === true;
                const prior = preferredImageId || imageSelect.value;
                imageSelect.innerHTML = '';
                for (const image of snapshot.installed || []) {
                    const option = document.createElement('option');
                    option.value = image.imageId;
                    option.title = image.imageId;
                    if (image.invalid) {
                        option.textContent = `Unreadable image · ${image.imageId.slice(0, 15)}… · removable`;
                    } else {
                        const trust = image.signed ? `signed: ${image.signer}` : 'unsigned';
                        const state = image.pending ? 'pending' : image.active ? 'active' : 'installed';
                        option.textContent = `${imageName(image)} · ${trust} · ${state === "active" ? "configured" : state}`;
                    }
                    imageSelect.appendChild(option);
                }
                if (prior && [...imageSelect.options].some((option) => option.value === prior)) {
                    imageSelect.value = prior;
                } else if (snapshot.pendingImageId || snapshot.activeImageId) {
                    imageSelect.value = snapshot.pendingImageId || snapshot.activeImageId;
                }
                installedImages = snapshot.installed || [];
                deletionUnavailableReason = manager.coreImageDeletionUnavailableReason(snapshot);
                nextBootImageId = snapshot.pendingImageId || snapshot.activeImageId || null;
                imageSelect.disabled = imageSelect.options.length === 0;
                renderImageList();
                updateImageControls();
                bundledCoreButton.disabled = snapshot.unsupported === true ||
                    (!snapshot.pendingImageId && !snapshot.activeImageId &&
                        globalThis.gridCoreRuntime?.source !== 'overlay');
                reloadCoreButton.style.display = coreReloadNeeded || snapshot.pendingImageId
                    ? ''
                    : 'none';
                artifactInput.disabled = snapshot.unsupported === true;
                artifactInstall.disabled = snapshot.unsupported === true;
                coreUrlInput.disabled = snapshot.unsupported === true;
                coreUrlInstall.disabled = snapshot.unsupported === true;
                latestCoreButton.disabled = snapshot.unsupported === true;
            } catch (error) {
                if (!disposed) coreStatus.textContent = `Core runtime status unavailable: ${error?.message || error}`;
            }
        };

        channelSelect.addEventListener('change', () => {
            try {
                manager.setChannel(channelSelect.value);
            } catch { /* the select only offers valid values */ }
            refresh();
        });
        autoToggle.addEventListener('change', () => {
            manager.setAutoCheckEnabled(autoToggle.checked);
        });
        checkButton.addEventListener('click', async () => {
            checkButton.disabled = true;
            try {
                await manager.check();
            } catch { /* refresh() will show the state either way */ }
            await refresh();
        });
        applyButton.addEventListener('click', async () => {
            applyButton.disabled = true;
            checkButton.disabled = true;
            activityCard.hidden = false;
            log.textContent = 'Starting update...';
            const appendLog = (line) => { log.textContent += `\n${line}`; };
            try {
                const snapshot = await manager.getStatus();
                if (resolvedChannel(snapshot) === 'release') {
                    const outcome = await manager.applyRelease({ onProgress: appendLog });
                    if (!disposed) {
                        appendLog(manager.describeReleaseOutcome(outcome));
                        this.grid.modules.get('core.ui')?.api?.showNotification?.(
                            manager.describeReleaseOutcome(outcome), 10000);
                    }
                } else {
                    const outcome = await manager.apply({ onProgress: appendLog });
                    if (!disposed && outcome.job) {
                        this.grid.modules.get('core.ui')?.api?.showNotification?.(
                            manager.describeResult(outcome.job), 10000);
                    }
                }
            } catch (error) {
                if (!disposed) log.textContent += `\nUpdate failed: ${error?.message || error}`;
            }
            await refresh();
        });
        restartButton.addEventListener('click', () => { manager.restart(); });
        // Reports the STORED machine token — what Store/Clear manage. Checks
        // can still authenticate without one (GH_TOKEN, or the committed
        // pre-public default), which the fallback wording covers.
        const refreshTokenStatus = async () => {
            try {
                const stored = await manager.isGithubTokenStored();
                if (disposed) return;
                tokenStatus.textContent = stored
                    ? 'GitHub token: stored for this machine (overrides every fallback).'
                    : 'GitHub token: none stored — updates use GH_TOKEN or the built-in read-only default when available.';
            } catch (error) {
                if (!disposed) tokenStatus.textContent = `GitHub token: status unavailable (${error?.message || error})`;
            }
        };
        const submitToken = async (value, doneMessage) => {
            tokenSave.disabled = true;
            tokenClear.disabled = true;
            let stored = false;
            try {
                await manager.setGithubToken(value);
                stored = true;
                tokenInput.value = '';
                this.grid.modules.get('core.ui')?.api?.showNotification?.(doneMessage, 6000);
            } catch (error) {
                // Leave the failure visible (a remote renderer's 403 lands
                // here); refreshing the status line would overwrite it.
                tokenStatus.textContent = `GitHub token: ${error?.message || error}`;
            }
            tokenSave.disabled = false;
            tokenClear.disabled = false;
            if (stored) await refreshTokenStatus();
            await refresh();
        };
        tokenSave.addEventListener('click', () => {
            const value = tokenInput.value.trim();
            if (!value) {
                tokenStatus.textContent = 'GitHub token: enter a token to store.';
                return;
            }
            submitToken(value, 'GitHub token stored for updates on this machine.');
        });
        tokenClear.addEventListener('click', () => {
            submitToken(null, 'GitHub token cleared.');
        });

        const notify = (message, duration = 7000) =>
            this.grid.modules.get('core.ui')?.api?.showNotification?.(message, duration);
        developerToggle.addEventListener('change', async () => {
            const enabled = developerToggle.checked;
            if (enabled && !await confirm({ title: 'Enable Developer Mode?',
                message: 'Developer Mode allows unsigned core code to run with first-party module privileges. Enable it only for images you built or reviewed.',
                confirmLabel: 'Enable Developer Mode'
            })) {
                developerToggle.checked = false;
                return;
            }
            if (disposed) return;
            developerToggle.disabled = true;
            try {
                const result = await manager.setCoreImageDeveloperMode(enabled);
                coreReloadNeeded ||= result.reloadRequired === true;
                notify(`Core image Developer Mode ${result.developerMode ? 'enabled' : 'disabled'}.`);
            } catch (error) {
                coreStatus.textContent = `Could not change Developer Mode: ${error?.message || error}`;
            }
            developerToggle.disabled = false;
            await refreshCore();
        });
        artifactInstall.addEventListener('click', async () => {
            const file = artifactInput.files?.[0];
            if (!file) {
                coreStatus.textContent = 'Choose a .gridcore file first.';
                return;
            }
            if (file.size > 70 * 1024 * 1024) {
                coreStatus.textContent = 'That core image file exceeds the 70 MiB upload limit.';
                return;
            }
            artifactInstall.disabled = true;
            try {
                const artifact = JSON.parse(await file.text());
                const result = await manager.installCoreImageArtifact(artifact);
                artifactInput.value = '';
                notify(`Installed core image ${result.image.version}. It is not active until you select it.`);
                await refreshCore(result.image.imageId);
            } catch (error) {
                coreStatus.textContent = `Could not install core image: ${error?.message || error}`;
            }
            artifactInstall.disabled = false;
        });
        coreUrlInstall.addEventListener('click', async () => {
            const url = coreUrlInput.value.trim();
            if (!url) {
                coreStatus.textContent = 'Enter a GitHub .gridcore URL first.';
                return;
            }
            coreUrlInstall.disabled = true;
            try {
                const result = await manager.installCoreImageUrl(url);
                coreUrlInput.value = '';
                notify(`Installed core image ${result.image.version}. It is not active until you select it.`);
                await refreshCore(result.image.imageId);
            } catch (error) {
                coreStatus.textContent = `Could not install core image: ${error?.message || error}`;
            }
            coreUrlInstall.disabled = false;
        });
        latestCoreButton.addEventListener('click', async () => {
            latestCoreButton.disabled = true;
            try {
                const result = await manager.installLatestCoreImage();
                notify(`Installed ${result.image.version} from ${result.release.tag}. It is not active until you select it.`);
                await refreshCore(result.image.imageId);
            } catch (error) {
                coreStatus.textContent = `Could not install the latest GitHub core: ${error?.message || error}`;
            }
            latestCoreButton.disabled = false;
        });
        activateCoreButton.addEventListener('click', async () => {
            if (!imageSelect.value) return;
            activateCoreButton.disabled = true;
            try {
                const result = await manager.activateCoreImage(imageSelect.value);
                coreReloadNeeded ||= result.reloadRequired === true;
                notify(result.reloadRequired
                    ? 'Core image selected. Reload Grid to try it.'
                    : 'That core image is already active.');
            } catch (error) {
                coreStatus.textContent = `Could not activate core image: ${error?.message || error}`;
            }
            await refreshCore(imageSelect.value);
        });
        bundledCoreButton.addEventListener('click', async () => {
            bundledCoreButton.disabled = true;
            try {
                const result = await manager.useBundledCore();
                coreReloadNeeded ||= result.reloadRequired === true;
                notify(result.reloadRequired
                    ? 'Bundled recovery core selected. Reload Grid to use it.'
                    : 'Bundled recovery core is already selected.');
            } catch (error) {
                coreStatus.textContent = `Could not select bundled core: ${error?.message || error}`;
            }
            await refreshCore();
        });
        reloadCoreButton.addEventListener('click', async () => {
            try { await manager.reloadCore(); }
            catch (error) { coreStatus.textContent = error?.message || 'Could not reload Grid'; }
        });

        refresh();
        refreshTokenStatus();
        refreshCore();
        // Poll only while a job is visible; a 3s cadence keeps the pane live
        // during an update without hammering the API when idle.
        const timer = setInterval(() => {
            refresh();
            refreshCore();
        }, 3000);
        return () => {
            disposed = true;
            confirmationLifetime.abort();
            clearInterval(timer);
        };
    },

    api: {
        async getStatus() {
            return await this.manager.getStatus();
        },
        async check() {
            return await this.manager.check();
        },
        async apply(options) {
            return await this.manager.apply(options);
        },
        async getCoreImageStatus() {
            return await this.manager.getCoreImageStatus();
        },
        async activateCoreImage(imageId) {
            return await this.manager.activateCoreImage(imageId);
        },
        async useBundledCore() {
            return await this.manager.useBundledCore();
        },
        isAutoCheckEnabled() {
            return this.manager.isAutoCheckEnabled();
        },
        setAutoCheckEnabled(enabled) {
            return this.manager.setAutoCheckEnabled(enabled);
        }
    }
};
