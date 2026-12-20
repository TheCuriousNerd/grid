// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { isStandaloneRuntime, resolveServerApiBase } from '../../../core/serverEndpoint.js';
import { reloadCoreRenderer } from '../../../core/CoreReload.js';

// How long after boot the first automatic check waits. Boot competes for the
// network with space restore and presence; an update check is never urgent.
const AUTO_CHECK_DELAY_MS = 20_000;
// Automatic checks repeat this often while the session stays open.
const AUTO_CHECK_INTERVAL_MS = 6 * 60 * 60_000;
// How often an in-flight update job is polled for progress.
const APPLY_POLL_MS = 2_000;

const CHANNEL_PREFS = ['auto', 'commits', 'releases'];
const CHANNEL_TO_WIRE = { auto: 'auto', commits: 'source', releases: 'release' };

/**
 * Renderer side of Grid's self-update, on two channels.
 *
 * The COMMITS (source) channel: the server owns every privileged step (git
 * fetch/fast-forward, npm install, renderer rebuild) behind its loopback-only
 * /api/update routes; this manager only asks for status, starts a job, and
 * polls it.
 *
 * The RELEASES channel: the server performs the version check against GitHub
 * Releases, but replacing a packaged app is the Electron main process's
 * authority — reached through the gridDesktop.releaseUpdates bridge
 * (check/download/install with progress). Where the bridge is unavailable or
 * the build cannot self-replace (plain browser, Windows portable, unsigned
 * macOS), apply falls back to opening the release page.
 *
 * Channel preference is auto by default: a git checkout follows commits, a
 * packaged install follows releases.
 */
export class UpdateManager {
    constructor(grid, ctx) {
        this.grid = grid;
        this.ctx = ctx;
        this.apiBase = resolveServerApiBase('/api/update');
        this.appSettingsUrl = resolveServerApiBase('/api/app-settings');
        this.coreImagesUrl = resolveServerApiBase('/api/core-images');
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

    // A standalone page has no update service; the answer is shaped like the
    // server's own "unsupported" result so the console command and the
    // Cyberdeck System section degrade the same way they do on an
    // unsupported install, just with a reason they can name.
    _standaloneStatus() {
        return {
            supported: false,
            reason: 'standalone',
            detail: 'This Grid runs standalone from its web page; new versions come from the site that hosts it.'
        };
    }

    async getStatus() {
        if (isStandaloneRuntime()) return this._standaloneStatus();
        return await this._fetch('/status');
    }

    getChannel() {
        const stored = this.grid.storage.get('channel', 'auto');
        return CHANNEL_PREFS.includes(stored) ? stored : 'auto';
    }

    setChannel(channel) {
        if (!CHANNEL_PREFS.includes(channel)) {
            throw new Error(`Update channel must be one of ${CHANNEL_PREFS.join(', ')}`);
        }
        this.grid.storage.set('channel', channel);
        return channel;
    }

    _releaseBridge() {
        return globalThis.gridDesktop?.releaseUpdates || null;
    }

    // Whether a machine-wide token is STORED (the state Store/Clear manage).
    // Release checks may still authenticate without one, through GH_TOKEN in
    // the environment.
    async isGithubTokenStored() {
        if (isStandaloneRuntime()) return false;
        const response = await fetch(this.appSettingsUrl, { signal: this.ctx.signal });
        if (!response.ok) throw new Error(`App settings unavailable (${response.status})`);
        return (await response.json())?.githubTokenConfigured === true;
    }

    // Store (a string) or clear (null) the machine-wide GitHub token used by
    // release checks and downloads. The route is host-machine-guarded, so a
    // remote or mobile renderer gets a 403 surfaced as the thrown error; the
    // response never echoes the token, only whether one is now configured.
    async setGithubToken(token) {
        if (isStandaloneRuntime()) {
            throw new Error('A standalone page has no machine-wide settings to store a token in');
        }
        const response = await fetch(this.appSettingsUrl, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ githubToken: token ?? null }),
            signal: this.ctx.signal
        });
        let payload = null;
        try {
            payload = await response.json();
        } catch { /* non-JSON body; the status check below reports it */ }
        if (!response.ok) {
            throw new Error(payload?.error || `Could not store the token (${response.status})`);
        }
        return payload?.githubTokenConfigured === true;
    }

    get coreImageAbortSupported() { return true; }

    async _fetchCoreImages(path, init = {}) {
        if (isStandaloneRuntime()) {
            throw new Error('A standalone page uses the bundled core supplied by its host site');
        }
        const signal = init.signal
            ? AbortSignal.any([this.ctx.signal, init.signal]) : this.ctx.signal;
        signal.throwIfAborted();
        const response = await fetch(`${this.coreImagesUrl}${path}`, { ...init, signal });
        let payload = null;
        try { payload = await response.json(); } catch { /* status below */ }
        if (!response.ok) {
            if (init.method === 'DELETE' && response.status === 404 && !payload?.error) {
                throw new Error('This running Grid app/server does not support core image deletion. Update the full app/server and restart Grid; installing or reloading a core image does not update the server.');
            }
            throw new Error(payload?.error || `Core image API failed (${response.status})`);
        }
        return payload;
    }

    async getCoreImageStatus() {
        if (isStandaloneRuntime()) {
            return {
                unsupported: true,
                reason: 'standalone',
                shellVersion: null,
                developerMode: false,
                installed: []
            };
        }
        return await this._fetchCoreImages('/status');
    }

    async setCoreImageDeveloperMode(enabled) {
        return await this._fetchCoreImages('/developer-mode', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ enabled: enabled === true })
        });
    }

    async installCoreImageArtifact(artifact, { signal } = {}) {
        return await this._fetchCoreImages('/install', {
            method: 'POST',
            signal,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ artifact })
        });
    }

    async installCoreImageUrl(url) {
        return await this._fetchCoreImages('/install', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ url })
        });
    }

    async installLatestCoreImage() {
        const release = await this.check('releases');
        if (!release?.supported || release.reason) {
            throw new Error(release?.detail || release?.reason || 'GitHub release lookup is unavailable');
        }
        const asset = release.latest?.assets?.find((candidate) =>
            typeof candidate?.name === 'string' && candidate.name.toLowerCase().endsWith('.gridcore'));
        if (!asset) {
            throw new Error(`Release ${release.latest?.tag || 'latest'} has no .gridcore asset`);
        }
        const installed = await this.installCoreImageUrl(asset.apiUrl || asset.url);
        return { ...installed, release: release.latest, asset };
    }

    coreImageDeletionUnavailableReason(snapshot) {
        if (snapshot?.reason === 'standalone') {
            return 'This standalone page uses its bundled core and has no server-managed core images to delete.';
        }
        if (snapshot?.unsupported === true) {
            return 'Core image deletion is unavailable in this runtime.';
        }
        // Deletion-capable servers before the capability flag included this
        // field even for deletable images (null). Older shells omitted it.
        const supported = snapshot?.capabilities?.deleteInstalledImage ??
            snapshot?.installed?.some((image) => Object.hasOwn(image, 'deletionReason'));
        return supported ? null : 'Update the full Grid app/server and restart Grid to delete core images. Installing or reloading a core image does not update the server.';
    }

    async deleteCoreImage(imageId) {
        return await this._fetchCoreImages(`/${encodeURIComponent(imageId)}`, { method: 'DELETE' });
    }

    async activateCoreImage(imageId, { signal } = {}) {
        return await this._fetchCoreImages('/activate', {
            method: 'POST',
            signal,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ imageId })
        });
    }

    async useBundledCore({ signal } = {}) {
        return await this._fetchCoreImages('/activate', {
            method: 'POST',
            signal,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ source: 'bundled' })
        });
    }

    async check(channel = this.getChannel()) {
        if (isStandaloneRuntime()) {
            return { ...this._standaloneStatus(), channel: CHANNEL_TO_WIRE[channel] || 'auto' };
        }
        const result = await this._fetch('/check', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ channel: CHANNEL_TO_WIRE[channel] || 'auto' })
        });
        if (result?.supported) this.lastCheck = result;
        return result;
    }

    _sleep(ms) {
        return new Promise((resolve) => {
            const signal = this.ctx.signal;
            const onAbort = () => {
                clearTimeout(id);
                resolve();
            };
            // The abort listener must not outlive the sleep: polls repeat for
            // the whole session, and every leftover listener would sit on the
            // context signal until unload.
            const id = this.ctx.setTimeout(() => {
                signal.removeEventListener('abort', onAbort);
                resolve();
            }, ms);
            // A disposed context returns 0 and would never fire; resolve so an
            // awaiting caller unwinds (its next signal check stops the loop).
            if (!id) {
                resolve();
                return;
            }
            signal.addEventListener('abort', onAbort, { once: true });
        });
    }

    // Starts an update and resolves with the finished job (or the refusal).
    // The server applies commits/install/build on its own; this only polls.
    async apply({ onProgress = null } = {}) {
        if (isStandaloneRuntime()) return { started: false, ...this._standaloneStatus() };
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

    // --- Release channel --------------------------------------------------

    // Opening the release page is the universal fallback when a build cannot
    // replace itself. Electron routes through the managed pop-out browser
    // (an unclaimed window.open would spawn an unmanaged window); a plain
    // browser opens a tab.
    openReleasePage(url) {
        if (typeof url !== 'string' || !/^https:\/\//.test(url)) return false;
        if (globalThis.gridDesktop?.openBrowserWindow) {
            globalThis.gridDesktop.openBrowserWindow(url);
            return true;
        }
        globalThis.open?.(url, '_blank', 'noopener');
        return true;
    }

    _releaseFallback(check, reason = null) {
        const url = check?.latest?.url || null;
        const opened = url ? this.openReleasePage(url) : false;
        return {
            started: true,
            supported: true,
            channel: 'release',
            openedReleasePage: opened,
            url,
            reason,
            latest: check?.latest || null
        };
    }

    // Release-channel apply. With a capable packaged build the Electron
    // bridge drives check → download (progress streamed) → install, which
    // quits and swaps the installed app. Anywhere else — plain browser, the
    // portable Windows build, an unsigned macOS build erroring at install —
    // the honest action left is opening the release page.
    async applyRelease({ onProgress = null } = {}) {
        const check = await this.check('releases');
        if (!check?.supported) return { started: false, channel: 'release', ...check };
        if (check.reason) {
            return { started: false, supported: true, channel: 'release', reason: check.reason, detail: check.detail };
        }
        if (!check.newer) {
            return { started: true, supported: true, channel: 'release', upToDate: true, latest: check.latest };
        }
        const bridge = this._releaseBridge();
        if (!bridge) return this._releaseFallback(check, 'no-desktop-updater');
        const initial = await bridge.state();
        if (!initial.supported) return this._releaseFallback(check, initial.reason);

        const unsubscribe = bridge.onState((state) => {
            if (state?.phase === 'downloading' && state.progress?.percent !== null && state.progress) {
                onProgress?.(`Downloading ${state.available?.version || check.latest?.tag || ''}: ${state.progress.percent}%`);
            }
        });
        try {
            onProgress?.(`Update ${check.latest?.tag || ''} found; asking the updater...`);
            let state = await bridge.check();
            if (state.phase === 'error') {
                return { started: false, channel: 'release', reason: 'updater-error', detail: state.error, hint: state.hint };
            }
            if (state.upToDate && state.phase === 'idle') {
                return { started: true, supported: true, channel: 'release', upToDate: true, latest: check.latest };
            }
            if (state.signer) onProgress?.('Release manifest verified · ' + state.signer);
            state = await bridge.download();
            if (state.phase === 'error') {
                return { started: false, channel: 'release', reason: 'updater-error', detail: state.error, hint: state.hint };
            }
            if (state.phase !== 'downloaded') {
                return { started: false, supported: true, channel: 'release', reason: 'download-incomplete' };
            }
            if (state.verified) onProgress?.('Download integrity verified · ' + state.source);
            const result = await bridge.install();
            if (result?.phase === 'error') {
                return { started: false, channel: 'release', reason: 'updater-error', detail: result.error, hint: result.hint };
            }
            return { started: true, supported: true, channel: 'release', installing: true, latest: check.latest };
        } finally {
            unsubscribe?.();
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
            if (!result?.supported) return; // channel unavailable here: stay quiet
            if (result.channel === 'release') {
                const tag = result.newer ? result.latest?.tag : null;
                // One notification per new release, not one per check.
                if (tag && this.grid.storage.get('lastNotifiedRelease') !== tag) {
                    this.grid.storage.set('lastNotifiedRelease', tag);
                    this._notify(
                        `Grid ${tag} is available (you have ${result.appVersion}). ` +
                        'Run `update apply` or use Cyberdeck → System.',
                        10000
                    );
                }
            } else if (Number.isInteger(result.behind) && result.behind > 0) {
                const newest = result.commits?.[0]?.commit || null;
                // One notification per new upstream head, not one per check.
                if (newest && this.grid.storage.get('lastNotifiedCommit') !== newest) {
                    this.grid.storage.set('lastNotifiedCommit', newest);
                    this._notify(
                        `Grid update available: ${result.behind} new ` +
                        `commit${result.behind === 1 ? '' : 's'} on ${result.upstream}. ` +
                        'Run `update apply` or use Cyberdeck → System.',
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
        if (status?.reason === 'standalone') {
            return status.detail || 'This Grid runs standalone from its web page; there is no update service.';
        }
        const lines = [];
        const pref = this.getChannel();
        const resolved = pref === 'auto' ? (status?.defaultChannel || 'source') : CHANNEL_TO_WIRE[pref];
        if (status?.appVersion) {
            lines.push(`Grid ${status.appVersion}` +
                (status.repository ? ` from ${status.repository}` : '') +
                ` — following ${resolved === 'release' ? 'releases' : 'commits'}` +
                (pref === 'auto' ? ' (auto)' : '') + '.');
        }

        if (status?.supported) {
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
        } else if (resolved === 'source') {
            const reason = status?.reason === 'not-a-git-checkout'
                ? 'this install is not a git checkout'
                : status?.reason === 'git-unavailable'
                    ? 'git is not available on this machine'
                    : status?.reason || 'unknown';
            lines.push(`The commits channel is unavailable: ${reason}.` +
                (status?.channels?.release?.configured ? ' Releases remain available.' : ''));
        }

        const release = status?.lastReleaseCheck;
        if (release?.checkedAt) {
            if (release.newer && release.latest?.tag) {
                lines.push(`Release ${release.latest.tag} is available ` +
                    `(you have ${release.appVersion}; checked ${release.checkedAt}).`);
            } else if (release.reason) {
                lines.push(`Last release check: ${release.reason}` +
                    (release.detail ? ` — ${release.detail}` : '') + '.');
            } else if (release.latest?.tag) {
                lines.push(`Newest release is ${release.latest.tag}; this install is current ` +
                    `(checked ${release.checkedAt}).`);
            }
        } else if (resolved === 'release' && !status?.channels?.release?.configured) {
            lines.push('The releases channel is not configured: package.json names no GitHub repository.');
        }

        return lines.join('\n') || 'Update status is unavailable.';
    }

    describeReleaseOutcome(outcome) {
        if (outcome.installing) {
            return `Downloading ${outcome.latest?.tag || 'the update'} finished; Grid is restarting into the new build.`;
        }
        if (outcome.upToDate) {
            return outcome.latest?.tag
                ? `Already current (newest release is ${outcome.latest.tag}).`
                : 'Already current.';
        }
        if (outcome.openedReleasePage) {
            if (outcome.reason === 'updater-error') {
                return 'Automatic update failed' +
                    (outcome.detail ? ` — ${outcome.detail}` : '') +
                    (outcome.hint ? `. ${outcome.hint}` : '') +
                    '; opened the release page for a manual download.';
            }
            return 'This build cannot replace itself' +
                (outcome.hint ? ` (${outcome.hint})` : '') +
                '; opened the release page to download the new build.';
        }
        if (outcome.reason) {
            return `Release update did not run: ${outcome.reason}` +
                (outcome.detail ? ` — ${outcome.detail}` : '') +
                (outcome.hint ? `. ${outcome.hint}` : '') +
                (outcome.url ? ` Download manually: ${outcome.url}` : '');
        }
        return 'The release update did not report a result.';
    }

    describeCoreImageStatus(status, runtime = globalThis.gridCoreRuntime) {
        if (status?.unsupported) return 'Standalone Grid uses the core bundled by its host page.';
        const shell = runtime?.shellVersion || status?.shellVersion || 'unknown';
        const running = runtime?.source === 'overlay' && runtime.image
            ? `${runtime.image.version || 'unknown'} (${runtime.image.imageId.slice(0, 19)}…)`
            : `bundled with shell ${shell}`;
        const lines = [`Shell ${shell}; running core ${running}.`];
        if (status?.pendingImageId) {
            const pending = status.installed?.find((image) => image.imageId === status.pendingImageId);
            lines.push(`Next boot will try ${pending?.version || status.pendingImageId} and promote it only after startup succeeds.`);
        } else if (status?.activeImageId) {
            const active = status.installed?.find((image) => image.imageId === status.activeImageId);
            lines.push(`Configured core: ${active?.version || status.activeImageId}.`);
        } else {
            lines.push('Configured core: bundled recovery image.');
        }
        if (runtime?.fallbackReason) lines.push(`This boot fell back: ${runtime.fallbackReason}.`);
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

    async reloadCore({ canReload = () => true } = {}) {
        return reloadCoreRenderer(this.grid, {
            canReload: () => !this.ctx.signal.aborted && canReload()
        });
    }
}
