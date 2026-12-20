// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { LegacyManager } from './LegacyManager.js';
import { builtinMigrations, getLegacyModels } from './builtinMigrations.js';
import { setGridIcon } from '../ui/icons/GridIcon.js';

// How long after boot the automatic legacy scan waits. Migration state
// changes rarely; boot bandwidth belongs to space restore and presence.
const AUTO_SCAN_DELAY_MS = 30_000;

// core.legacy — the registry of deprecated formats Grid still supports, and
// the path off them.
//
// Every entry names one legacy surface, detects whether this install still
// carries it, and — when a safe unattended conversion exists — migrates it to
// the modern form. The goal is retiring compat code: an entry's endOfSupport
// note records which fallback can be deleted once the entry reports clean.
// Other modules can register their own entries through the api.
export default {
    async onLoad(grid, ctx) {
        this.grid = grid;
        this.ctx = ctx;
        console.log('core.legacy loading...');

        this.manager = new LegacyManager(grid, ctx);
        this.manager.init(ctx.previousState);

        // Callers invoke api methods detached; bind them to this module
        // object (re-binding an already-bound method is a no-op on reload).
        for (const key of Object.keys(this.api)) {
            this.api[key] = this.api[key].bind(this);
        }

        for (const entry of builtinMigrations()) {
            ctx.use(this.manager.register(entry, { owner: grid.moduleId }));
        }

        // Resolved live: core.console may hot-swap under a long-lived command
        // callback (the console carries foreign commands across its reloads).
        const consoleLog = (message, color) =>
            grid.modules.get('core.console')?.api?.log?.(message, color);

        const describeResult = (result) => {
            if (result.skipped === 'not-present') return 'clean';
            if (result.skipped === 'report-only') return `needs attention — ${result.detail || 'see legacy list'}`;
            if (result.skipped) return `skipped (${result.skipped})${result.detail ? ` — ${result.detail}` : ''}`;
            if (!result.ok) return `FAILED${result.detail ? ` — ${result.detail}` : ''}`;
            return `migrated${result.detail ? ` — ${result.detail}` : ''}${result.stillPresent ? ' (some legacy state remains)' : ''}`;
        };

        ctx.use(grid.modules.get('core.console')?.api?.registerCommand?.('legacy', async (args) => {
            const manager = this.manager;
            if (!manager) return;
            const sub = (args[0] || 'scan').toLowerCase();
            try {
                if (sub === 'scan') {
                    consoleLog('Scanning for legacy formats...');
                    const results = await manager.scan();
                    let present = 0;
                    for (const result of results) {
                        if (result.error) {
                            consoleLog(`  ${result.id}: scan failed — ${result.error}`, '#ff6666');
                        } else if (result.present) {
                            present++;
                            consoleLog(`  ${result.id}: ${result.actionable ? 'migratable' : 'needs attention'}` +
                                `${result.detail ? ` — ${result.detail}` : ''}`, '#ffbd66');
                        }
                    }
                    consoleLog(present
                        ? `${present} legacy surface${present === 1 ? '' : 's'} present. Run \`legacy migrate all\` for the migratable ones.`
                        : 'No legacy formats detected. Clean install.');
                } else if (sub === 'list') {
                    for (const entry of manager.list()) {
                        consoleLog(`${entry.id} — ${entry.title}${entry.actionable ? '' : ' (report-only)'}`);
                        if (entry.description) consoleLog(`  ${entry.description}`);
                        if (entry.endOfSupport) consoleLog(`  Ends support for: ${entry.endOfSupport}`);
                    }
                } else if (sub === 'migrate') {
                    const target = args[1];
                    if (!target) {
                        consoleLog('Usage: legacy migrate <id|all>', '#ffbd66');
                        return;
                    }
                    if (target.toLowerCase() === 'all') {
                        for (const result of await manager.migrateAll()) {
                            consoleLog(`  ${result.id}: ${describeResult(result)}`,
                                result.ok === false && !result.skipped ? '#ff6666' : undefined);
                        }
                    } else {
                        const result = await manager.migrate(target);
                        consoleLog(`${result.id}: ${describeResult(result)}`,
                            result.ok === false && !result.skipped ? '#ff6666' : undefined);
                    }
                } else {
                    consoleLog('Usage: legacy [scan|list|migrate <id|all>]', '#ffbd66');
                }
            } catch (error) {
                if (!ctx.signal.aborted) {
                    consoleLog(`Legacy command failed: ${error?.message || error}`, '#ff6666');
                }
            }
        }, 'Detect and migrate deprecated Grid data formats', {
            owner: grid.moduleId,
            usage: 'legacy [scan|list|migrate <id|all>]',
            examples: ['legacy scan', 'legacy migrate all', 'legacy migrate core.legacy:dm-cache'],
            category: 'System'
        }));

        const ui = grid.modules.get('core.ui');
        ctx.use(ui?.api?.registerHelpPage?.({
            id: `${grid.moduleId}:manual`,
            icon: 'grid:archive',
            title: 'Legacy Data',
            blurb: 'Detect deprecated data formats and migrate them to the modern ones.',
            section: 'System',
            order: 910,
            keywords: ['legacy', 'migration', 'deprecated', 'upgrade', 'compatibility', 'old format'],
            html: `
                <p>Grid still reads several older data formats — pre-profile
                localStorage preferences, the old direct-message cache, records
                written by retired modules. Each one keeps compatibility code
                alive. The legacy registry knows every such surface, can tell
                you whether this install still carries it, and migrates the
                ones that are safe to convert unattended.</p>
                <p>Run <code>legacy scan</code> in the console, or use
                Cyberdeck → Data → Legacy Data. Entries
                marked report-only need a decision only you can make (for
                example, securing a plaintext identity needs a password — use
                the profile picker for that).</p>
                <p>Some compatibility is deliberate and stays: Prefab libraries
                keep writing the version-1 Object Template projection so older
                builds can still read them, until a versioned migration
                replaces the store.</p>
            `
        }, { owner: grid.moduleId }));
        ctx.use(ui?.api?.registerSettingsSection?.({
            id: 'core.legacy:migrations',
            label: 'Legacy Data',
            description: 'Deprecated data formats this install still carries, and their migrations',
            icon: 'grid:archive',
            order: 410,
            data: true, // renders in Cyberdeck → Data, not Module Settings
            render: (container) => this._renderSettings(container)
        }, { owner: grid.moduleId }));
    },

    onReady() {
        // One quiet scan per session, well after boot; a notification only
        // when something actionable is present, once per distinct finding.
        this._autoScanTimer = this.ctx?.setTimeout?.(() => this._autoScan(), AUTO_SCAN_DELAY_MS);
    },

    onUnload(grid, { reloading } = {}) {
        const state = reloading && this.manager ? this.manager.captureState() : null;
        this.manager?.destroy();
        this.manager = null;
        if (state) return state;
    },

    async _autoScan() {
        const manager = this.manager;
        if (!manager) return;
        try {
            const results = await manager.scan();
            const present = results.filter((result) => result.present);
            if (!present.length) return;
            const fingerprint = present.map((result) => result.id).sort().join(',');
            if (this.grid.storage.get('lastNotifiedScan') === fingerprint) return;
            this.grid.storage.set('lastNotifiedScan', fingerprint);
            this.grid.modules.get('core.ui')?.api?.showNotification?.(
                `${present.length} legacy data format${present.length === 1 ? '' : 's'} detected. ` +
                'Run `legacy scan` in the console or open Cyberdeck → Data → Legacy Data.',
                10000
            );
        } catch (error) {
            console.warn('[Legacy] Automatic scan failed:', error?.message || error);
        }
    },

    // Cyberdeck → Data → Legacy Data. Rebuilt on every deck refresh; scan
    // results render in place.
    _renderSettings(container) {
        const manager = this.manager;
        if (!manager) {
            container.textContent = 'Legacy manager is not available.';
            return null;
        }

        container.innerHTML = '';
        const summary = document.createElement('div');
        summary.className = 'cyb-system-summary cyb-legacy-summary';
        summary.textContent = 'Scanning...';
        const list = document.createElement('div');
        list.className = 'cyb-legacy-list';
        const actions = document.createElement('div');
        actions.className = 'cyb-legacy-actions';
        const migrateAll = document.createElement('button');
        migrateAll.type = 'button';
        migrateAll.className = 'cyb-btn cyb-btn-small';
        migrateAll.textContent = 'Migrate All Available';
        migrateAll.disabled = true;
        const filter = document.createElement('button');
        filter.type = 'button';
        filter.className = 'cyb-btn cyb-btn-small';
        filter.textContent = 'Detected Only';
        filter.setAttribute('aria-pressed', 'true');
        const feedback = document.createElement('div');
        feedback.className = 'cyb-settings-description';
        feedback.setAttribute('role', 'status');
        actions.append(migrateAll, filter);
        container.append(summary, actions, feedback, list);

        let disposed = false;
        let busy = false;
        let detectedOnly = true;
        let reviewingModels = false;
        const render = () => {
            if (disposed) return;
            list.innerHTML = '';
            const entries = manager.list();
            const present = entries.filter((entry) => entry.lastResult?.present);
            const failed = entries.filter((entry) => entry.lastResult?.error).length;
            summary.textContent = present.length
                ? `${present.length} of ${entries.length} known legacy surfaces are present on this install.`
                : failed ? `${failed} legacy scan${failed === 1 ? '' : 's'} failed; see details below.`
                    : `All ${entries.length} known legacy surfaces are clean.`;
            const available = present.filter((entry) => entry.actionable && !entry.lastResult?.error);
            migrateAll.disabled = busy || available.length === 0;
            migrateAll.textContent = busy ? 'Working…' : `Migrate All Available (${available.length})`;
            for (const entry of entries) {
                if (detectedOnly && !entry.lastResult?.present && !entry.lastResult?.error
                    && !(reviewingModels && entry.id === 'core.legacy:model-up-axis')) continue;
                const row = document.createElement('div');
                row.className = 'cyb-system-card cyb-legacy-row';
                const statusIcon = entry.lastResult?.error ? 'warning'
                    : entry.lastResult?.present ? (entry.actionable ? 'refresh' : 'visibility')
                        : 'checkCircle';
                const statusLabel = entry.lastResult?.error ? 'Scan failed'
                    : entry.lastResult?.present ? (entry.actionable ? 'Ready to migrate' : 'Needs attention')
                        : 'Clean';
                const heading = document.createElement('div');
                heading.className = 'cyb-legacy-row-heading';
                const status = document.createElement('span');
                status.className = 'cyb-legacy-status';
                setGridIcon(status, statusIcon, {
                    size: 18,
                    tone: entry.lastResult?.error
                        ? 'danger'
                        : entry.lastResult?.present ? 'warning' : 'success'
                });
                status.title = statusLabel;
                status.setAttribute('aria-label', statusLabel);
                const title = document.createElement('span');
                title.className = 'cyb-legacy-title';
                title.textContent = `${entry.title}${entry.actionable ? '' : ' · report-only'}`;
                heading.append(status, title);
                row.appendChild(heading);
                const detailText = entry.lastResult?.error || entry.lastResult?.detail || entry.description;
                if (detailText) {
                    const detail = document.createElement('div');
                    detail.className = 'cyb-settings-description cyb-legacy-detail';
                    detail.textContent = detailText;
                    row.appendChild(detail);
                }
                if (!entry.actionable && entry.lastResult?.present) {
                    const guidance = document.createElement('div');
                    guidance.className = 'cyb-settings-description cyb-legacy-detail';
                    guidance.textContent = 'Automatic migration is not available for this item. Follow the details above; this data will be left in place.';
                    row.appendChild(guidance);
                }
                if (entry.id === 'core.legacy:model-up-axis' && (entry.lastResult?.present || reviewingModels)) {
                    const review = document.createElement('button');
                    review.type = 'button';
                    review.className = 'cyb-btn cyb-btn-small cyb-legacy-migrate';
                    review.textContent = reviewingModels ? 'Refresh Models' : 'Review Models';
                    review.disabled = busy;
                    review.addEventListener('click', async () => {
                        if (disposed || busy) return;
                        busy = true;
                        reviewingModels = true;
                        render();
                        try {
                            await manager.scan();
                        } catch (error) {
                            if (!disposed) feedback.textContent = `Scan failed: ${error?.message || error}`;
                        } finally {
                            busy = false;
                            render();
                        }
                    });
                    row.appendChild(review);
                    if (reviewingModels) {
                        const models = getLegacyModels(this.grid);
                        const modelList = document.createElement('div');
                        modelList.className = 'cyb-legacy-models';
                        if (!models.length) modelList.textContent = 'No models without an up-axis remain in the loaded world.';
                        for (const model of models) {
                            const modelRow = document.createElement('div');
                            modelRow.className = 'cyb-legacy-model';
                            const name = document.createElement('span');
                            name.textContent = `${model.name} · ${model.id}`;
                            const open = document.createElement('button');
                            open.type = 'button';
                            open.className = 'cyb-btn cyb-btn-small';
                            open.textContent = 'Open Properties';
                            open.setAttribute('aria-label', `Open Properties for ${model.name}`);
                            open.addEventListener('click', () => {
                                if (disposed) return;
                                if (!getLegacyModels(this.grid).some((current) => current.id === model.id)) {
                                    feedback.textContent = 'This model was removed or already has an up-axis. Refresh Models to update the list.';
                                    return;
                                }
                                const opened = this.grid.modules.get('core.ui')?.api?.showEntityProperties?.(model.id);
                                feedback.textContent = opened
                                    ? 'Choose Model up in Properties, then use Refresh Models to update this list.'
                                    : 'Properties is unavailable. Reopen Legacy Data after the UI finishes loading.';
                            });
                            modelRow.append(name, open);
                            modelList.appendChild(modelRow);
                        }
                        row.appendChild(modelList);
                    }
                }
                if (entry.actionable && entry.lastResult?.present) {
                    const button = document.createElement('button');
                    button.type = 'button';
                    button.className = 'cyb-btn cyb-btn-small cyb-legacy-migrate';
                    button.textContent = 'Migrate';
                    button.disabled = busy;
                    button.addEventListener('click', () => runMigration(entry.id));
                    row.appendChild(button);
                }
                list.appendChild(row);
            }
        };

        const runMigration = async (id) => {
            if (busy || disposed) return;
            busy = true;
            feedback.textContent = 'Migrating legacy data…';
            render();
            try {
                const results = id ? [await manager.migrate(id)] : await manager.migrateAll();
                if (disposed) return;
                const completed = results.filter((result) => result.ok && !result.skipped && !result.stillPresent).length;
                const attention = results.filter((result) => !result.ok || result.stillPresent);
                feedback.textContent = `${completed} migration${completed === 1 ? '' : 's'} completed.` +
                    (attention.length ? ` ${attention.length} item${attention.length === 1 ? '' : 's'} still need attention. ` +
                        attention.map((result) => {
                            const title = manager.list().find((entry) => entry.id === result.id)?.title || result.id;
                            return `${title}: ${result.detail || result.skipped || 'Legacy data remains'}`;
                        }).join('; ') : '');
                await manager.scan();
            } catch (error) {
                if (!disposed) feedback.textContent = `Migration failed: ${error?.message || error}`;
            } finally {
                busy = false;
                render();
            }
        };
        migrateAll.addEventListener('click', () => runMigration());
        filter.addEventListener('click', () => {
            detectedOnly = !detectedOnly;
            filter.setAttribute('aria-pressed', String(detectedOnly));
            render();
        });

        manager.scan().then(render).catch(() => {
            if (!disposed) summary.textContent = 'Scan failed; see the console for details.';
        });
        return () => { disposed = true; };
    },

    api: {
        registerMigration(entry, options) {
            return this.manager.register(entry, options);
        },
        unregisterMigration(id) {
            return this.manager.unregister(id);
        },
        listMigrations() {
            return this.manager.list();
        },
        async scan() {
            return await this.manager.scan();
        },
        async migrate(id) {
            return await this.manager.migrate(id);
        },
        async migrateAll() {
            return await this.manager.migrateAll();
        }
    }
};
