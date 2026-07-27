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
                    if (!result.supported) {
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
                    consoleLog('Updating; progress follows...');
                    const outcome = await manager.apply({ onProgress: (line) => consoleLog(`  ${line}`) });
                    if (!outcome.started) {
                        consoleLog(outcome.busy
                            ? `An update is already ${outcome.busy}.`
                            : manager.describeStatus(outcome), '#ffbd66');
                    } else {
                        consoleLog(manager.describeResult(outcome.job));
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
                } else {
                    consoleLog('Usage: update [status|check|apply|restart|auto on|off]', '#ffbd66');
                }
            } catch (error) {
                if (!ctx.signal.aborted) {
                    consoleLog(`Update command failed: ${error?.message || error}`, '#ff6666');
                }
            }
        }, 'Check for and apply Grid updates from the git upstream', {
            owner: grid.moduleId,
            usage: 'update [status|check|apply|restart|auto on|off]',
            examples: ['update', 'update check', 'update apply'],
            category: 'System'
        }));

        const ui = grid.modules.get('core.ui');
        ctx.use(ui?.api?.registerHelpPage?.({
            id: `${grid.moduleId}:manual`,
            icon: '⬆️',
            title: 'Updates',
            blurb: 'Keep a Grid source checkout current with its git upstream.',
            section: 'System',
            order: 900,
            keywords: ['update', 'upgrade', 'git', 'version', 'restart', 'rebuild'],
            html: `
                <p>When Grid runs from a git checkout, it can update itself: the
                backend fetches the checkout's upstream branch, fast-forwards to
                it, reinstalls dependencies when they changed, and rebuilds the
                renderer bundle when its sources changed.</p>
                <p>Use the <code>update</code> console command
                (<code>update check</code>, <code>update apply</code>,
                <code>update restart</code>) or Cyberdeck → Settings →
                Module Settings → Updates. An automatic check runs in the
                background and notifies when new commits are available; turn it
                off with <code>update auto off</code>.</p>
                <p>Updates never touch local work: a checkout with uncommitted
                changes or local commits is left alone and reported instead.
                Packaged (installed) builds do not run from a checkout and
                update by replacing the app.</p>
            `
        }, { owner: grid.moduleId }));
        ctx.use(ui?.api?.registerSettingsSection?.({
            id: 'core.update:updates',
            label: 'Updates',
            description: 'Keep this Grid checkout current with its git upstream',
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

        container.append(status, controls, autoRow, log);

        let disposed = false;
        const refresh = async () => {
            try {
                const snapshot = await manager.getStatus();
                if (disposed) return;
                status.textContent = manager.describeStatus(snapshot);
                const unsupported = !snapshot.supported;
                checkButton.disabled = unsupported || snapshot.phase !== 'idle';
                applyButton.disabled = unsupported || snapshot.phase !== 'idle' || snapshot.dirty === true;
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
            try {
                const outcome = await manager.apply();
                if (!disposed && outcome.job) {
                    this.grid.modules.get('core.ui')?.api?.showNotification?.(
                        manager.describeResult(outcome.job), 10000);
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
