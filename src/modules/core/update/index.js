import { UpdateManager } from './UpdateManager.js';

// core.update — keep a source checkout current with its upstream.
//
// The server does the privileged work (fetch, fast-forward, install, rebuild)
// behind loopback-only routes; this module is the user surface: an `update`
// console command, a Cyberdeck settings section, and a periodic background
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
                    consoleLog('Usage: update [status|check|apply|restart|auto on|off|channel auto|commits|releases]', '#ffbd66');
                }
            } catch (error) {
                if (!ctx.signal.aborted) {
                    consoleLog(`Update command failed: ${error?.message || error}`, '#ff6666');
                }
            }
        }, 'Check for and apply Grid updates from git commits or GitHub releases', {
            owner: grid.moduleId,
            usage: 'update [status|check|apply|restart|auto on|off|channel auto|commits|releases]',
            examples: ['update', 'update check', 'update apply', 'update channel releases'],
            category: 'System'
        }));

        const ui = grid.modules.get('core.ui');
        ctx.use(ui?.api?.registerHelpPage?.({
            id: `${grid.moduleId}:manual`,
            icon: '⬆️',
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
                <code>update restart</code>) or Cyberdeck → Settings →
                Module Settings → Updates. An automatic check runs in the
                background and notifies once per new commit set or release;
                turn it off with <code>update auto off</code>.</p>
                <p>Updates never touch local work: a checkout with uncommitted
                changes or local commits is left alone and reported instead.
                A packaged build that cannot replace itself — the portable
                Windows build, or an unsigned macOS build — opens the release
                page for a manual download instead.</p>
            `
        }, { owner: grid.moduleId }));
        ctx.use(ui?.api?.registerSettingsSection?.({
            id: 'core.update:updates',
            label: 'Updates',
            description: 'Keep Grid current from git commits or GitHub releases',
            icon: '⬆️',
            order: 400,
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

    // Cyberdeck → Settings → Module Settings → Updates. Rebuilt on every deck
    // refresh; returns a disposer for its status poller.
    _renderSettings(container) {
        const manager = this.manager;
        if (!manager) {
            container.textContent = 'Update manager is not available.';
            return null;
        }

        container.innerHTML = '';
        const status = document.createElement('div');
        status.style.whiteSpace = 'pre-wrap';
        status.textContent = 'Loading update status...';

        const channelRow = document.createElement('label');
        channelRow.style.cssText = 'display:flex;gap:6px;align-items:center;margin-top:10px;';
        const channelSelect = document.createElement('select');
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
        channelRow.append(document.createTextNode('Follow:'), channelSelect);

        const controls = document.createElement('div');
        controls.style.cssText = 'display:flex;gap:8px;margin-top:10px;flex-wrap:wrap;';

        const makeButton = (label) => {
            const button = document.createElement('button');
            button.textContent = label;
            controls.appendChild(button);
            return button;
        };
        const checkButton = makeButton('Check now');
        const applyButton = makeButton('Update now');
        const restartButton = makeButton('Restart Grid');
        restartButton.style.display = 'none';

        const autoRow = document.createElement('label');
        autoRow.style.cssText = 'display:flex;gap:6px;align-items:center;margin-top:10px;';
        const autoToggle = document.createElement('input');
        autoToggle.type = 'checkbox';
        autoToggle.checked = manager.isAutoCheckEnabled();
        autoRow.append(autoToggle, document.createTextNode('Check for updates automatically'));

        const log = document.createElement('pre');
        log.style.cssText = 'margin-top:10px;max-height:180px;overflow:auto;font-size:11px;' +
            'white-space:pre-wrap;display:none;';

        container.append(status, channelRow, controls, autoRow, log);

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
                    log.style.display = '';
                    log.textContent = snapshot.job.log.join('\n');
                }
            } catch (error) {
                if (disposed) return;
                status.textContent = `Update status unavailable: ${error?.message || error}`;
                checkButton.disabled = true;
                applyButton.disabled = true;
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
            log.style.display = '';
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

        refresh();
        // Poll only while a job is visible; a 3s cadence keeps the pane live
        // during an update without hammering the API when idle.
        const timer = setInterval(refresh, 3000);
        return () => {
            disposed = true;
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
        isAutoCheckEnabled() {
            return this.manager.isAutoCheckEnabled();
        },
        setAutoCheckEnabled(enabled) {
            return this.manager.setAutoCheckEnabled(enabled);
        }
    }
};
