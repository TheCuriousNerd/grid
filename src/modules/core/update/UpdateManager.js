import { resolveServerApiBase } from '../../../core/serverEndpoint.js';

// How long after boot the first automatic check waits. Boot competes for the
// network with space restore and presence; an update check is never urgent.
const AUTO_CHECK_DELAY_MS = 20_000;
// Automatic checks repeat this often while the session stays open.
const AUTO_CHECK_INTERVAL_MS = 6 * 60 * 60_000;
// How often an in-flight update job is polled for progress.
const APPLY_POLL_MS = 2_000;

/**
 * Renderer side of Grid's self-update.
 *
 * The server owns every privileged step (git fetch/fast-forward, npm install,
 * renderer rebuild) behind its loopback-only /api/update routes; this manager
 * only asks for status, asks for a check, starts a job, and polls it. On a
 * packaged install the server reports { supported: false } and everything here
 * degrades to reporting that.
 */
export class UpdateManager {
    constructor(grid, ctx) {
        this.grid = grid;
        this.ctx = ctx;
        this.apiBase = resolveServerApiBase('/api/update');
        this.lastCheck = null;
        this.applying = false;
        this._autoTimer = 0;
    }

    dispose() {
        // ctx owns the timers; nothing else to release.
        this._autoTimer = 0;
    }

    _ui() {
        return this.grid.modules.get('core.ui')?.api || null;
    }

    _notify(message, duration = 6000) {
        this._ui()?.showNotification?.(message, duration);
    }

    async _fetch(path, init = {}) {
        const response = await fetch(`${this.apiBase}${path}`, {
            ...init,
            signal: this.ctx.signal
        });
        if (!response.ok) {
            let detail = '';
            try {
                detail = (await response.json())?.error || '';
            } catch { /* non-JSON error body */ }
            throw new Error(detail || `Update API failed (${response.status})`);
        }
        return await response.json();
    }

    async getStatus() {
        return await this._fetch('/status');
    }

    async check() {
        const result = await this._fetch('/check', { method: 'POST' });
        if (result?.supported) this.lastCheck = result;
        return result;
    }

    _sleep(ms) {
        return new Promise((resolve) => {
            const id = this.ctx.setTimeout(resolve, ms);
            // A disposed context returns 0 and would never fire; resolve so an
            // awaiting caller unwinds (its next signal check stops the loop).
            if (!id) resolve();
            this.ctx.signal.addEventListener('abort', () => {
                clearTimeout(id);
                resolve();
            }, { once: true });
        });
    }

    // Starts an update and resolves with the finished job (or the refusal).
    // The server applies commits/install/build on its own; this only polls.
    async apply({ onProgress = null } = {}) {
        if (this.applying) return { started: false, busy: 'updating' };
        this.applying = true;
        try {
            const start = await this._fetch('/apply', { method: 'POST' });
            if (!start?.started) return start;
            let status = await this.getStatus();
            let reported = 0;
            while (status.phase === 'updating' && !this.ctx.signal.aborted) {
                const log = status.job?.log || [];
                for (; reported < log.length; reported++) onProgress?.(log[reported]);
                await this._sleep(APPLY_POLL_MS);
                status = await this.getStatus();
            }
            const log = status.job?.log || [];
            for (; reported < log.length; reported++) onProgress?.(log[reported]);
            return { started: true, supported: true, job: status.job, status };
        } finally {
            this.applying = false;
        }
    }

    // --- Automatic checks -------------------------------------------------

    isAutoCheckEnabled() {
        return this.grid.storage.get('autoCheck', true) !== false;
    }

    setAutoCheckEnabled(enabled) {
        this.grid.storage.set('autoCheck', enabled !== false);
        if (enabled) this.scheduleAutoCheck(AUTO_CHECK_DELAY_MS);
    }

    scheduleAutoCheck(delay = AUTO_CHECK_DELAY_MS) {
        if (this._autoTimer) return;
        this._autoTimer = this.ctx.setTimeout(() => {
            this._autoTimer = 0;
            this._runAutoCheck();
        }, delay);
    }

    async _runAutoCheck() {
        if (!this.isAutoCheckEnabled()) return;
        try {
            const result = await this.check();
            if (!result?.supported) return; // packaged install: stay quiet
            if (Number.isInteger(result.behind) && result.behind > 0) {
                const newest = result.commits?.[0]?.commit || null;
                // One notification per new upstream head, not one per check.
                if (newest && this.grid.storage.get('lastNotifiedCommit') !== newest) {
                    this.grid.storage.set('lastNotifiedCommit', newest);
                    this._notify(
                        `Grid update available: ${result.behind} new ` +
                        `commit${result.behind === 1 ? '' : 's'} on ${result.upstream}. ` +
                        'Run `update apply` or use Cyberdeck → Settings → Module Settings.',
                        10000
                    );
                }
            }
        } catch (error) {
            if (this.ctx.signal.aborted) return;
            console.warn('[Update] Automatic check failed:', error?.message || error);
        } finally {
            if (!this.ctx.signal.aborted && this.isAutoCheckEnabled()) {
                this._autoTimer = this.ctx.setTimeout(() => {
                    this._autoTimer = 0;
                    this._runAutoCheck();
                }, AUTO_CHECK_INTERVAL_MS);
            }
        }
    }

    // --- Presentation helpers --------------------------------------------

    describeStatus(status) {
        if (!status?.supported) {
            const reason = status?.reason === 'not-a-git-checkout'
                ? 'this install is not a git checkout (packaged builds update by replacing the app)'
                : status?.reason === 'git-unavailable'
                    ? 'git is not available on this machine'
                    : status?.reason || 'unknown';
            return `Self-update is unavailable: ${reason}.`;
        }
        const lines = [];
        const dirty = status.dirty ? ', local changes present' : '';
        lines.push(`On ${status.branch || 'unknown branch'} at ${status.commit || '?'}${dirty}` +
            (status.upstream ? `, tracking ${status.upstream}` : ', no upstream configured'));
        if (status.phase === 'updating') {
            lines.push('An update is running.');
        }
        const check = status.lastCheck;
        if (check?.checkedAt) {
            if (Number.isInteger(check.behind) && check.behind > 0) {
                lines.push(`${check.behind} commit${check.behind === 1 ? '' : 's'} behind ` +
                    `${check.upstream} (checked ${check.checkedAt}).`);
            } else if (check.reason) {
                lines.push(`Last check could not compare: ${check.reason}.`);
            } else {
                lines.push(`Up to date with ${check.upstream} (checked ${check.checkedAt}).`);
            }
        }
        return lines.join('\n');
    }

    describeResult(job) {
        const result = job?.result;
        if (!result) return 'The update did not report a result.';
        if (!result.ok) {
            const failed = job.steps?.find((step) => step.status === 'failed');
            const where = failed ? ` at "${failed.label}"` : '';
            const detail = failed?.detail ? `: ${failed.detail}` : '';
            return `Update failed${where} (${result.reason})${detail}`;
        }
        if (result.reason === 'up-to-date') return 'Already up to date.';
        const heads = `${result.oldHead?.slice(0, 7)} → ${result.newHead?.slice(0, 7)}`;
        const followUp = result.restartNeeded
            ? (globalThis.gridDesktop?.relaunchApp
                ? 'Restart Grid to finish (update restart).'
                : 'Restart the Grid server to finish.')
            : result.reloadNeeded
                ? 'Reload Grid to finish (update restart).'
                : 'No restart needed.';
        return `Updated ${heads} (${job.changedFiles} files). ${followUp}`;
    }

    // The right "finish the update" action for where Grid is running:
    // relaunch the desktop app when the bridge exists, else reload the page.
    async restart() {
        if (globalThis.gridDesktop?.relaunchApp) {
            await globalThis.gridDesktop.relaunchApp();
            return 'relaunching';
        }
        globalThis.location?.reload?.();
        return 'reloading';
    }
}
