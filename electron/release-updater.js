// Packaged-build self-update, wrapping electron-updater.
//
// The server's /api/update routes can only fast-forward a git checkout; a
// packaged .app/.exe has no checkout and can only be updated by replacing
// the installed build. That authority lives here, in the main process:
// electron-updater reads the app-update.yml electron-builder embeds when a
// publish target is configured, checks the GitHub release feed
// (latest.yml/latest-mac.yml uploaded by `electron-builder --publish`),
// downloads the new build, and swaps it in on quit.
//
// Platform truths this module surfaces instead of hiding:
//   * A build without app-update.yml (dev run, or the Windows portable
//     target) cannot self-replace. State reports supported: false with the
//     reason, and the renderer falls back to opening the release page.
//   * macOS in-place updates require a signed app — Squirrel.Mac refuses
//     unsigned builds at install time. That failure arrives through the
//     'error' event and is reported, not swallowed.
//   * Private repositories need credentials to download release assets;
//     public releases need none.

const INSTALL_ERROR_HINTS = [
    // Unsigned macOS builds fail with a code-signature error; say what to do.
    {
        match: /code signature|codesign|not signed/i,
        hint: 'macOS in-place updates require a signed app. Download the new build from the releases page instead.'
    },
    {
        match: /HttpError: 404|status 404/i,
        hint: 'The release feed was not found. Releases must be published with electron-builder (which uploads latest*.yml); a private repository additionally needs a GitHub token — store one in Cyberdeck → System or set GH_TOKEN on this machine.'
    },
    {
        match: /HttpError: 401|HttpError: 403|status 40[13]/i,
        hint: 'GitHub refused the release download. For a private repository, store a token with repo read access in Cyberdeck → System (or set GH_TOKEN on this machine).'
    }
];

export function releaseUpdaterSupport({ isPackaged, resourcesPath, existsSync, joinPath }) {
    if (!isPackaged) return { supported: false, reason: 'not-packaged' };
    // electron-builder writes app-update.yml into resources only when the
    // build has a publish configuration; the portable Windows target and ad
    // hoc builds have none and cannot self-replace.
    if (!resourcesPath || !existsSync(joinPath(resourcesPath, 'app-update.yml'))) {
        return { supported: false, reason: 'no-update-config' };
    }
    return { supported: true };
}

export function createReleaseUpdater({ autoUpdater, support, logger = console, getAuthToken = null }) {
    const state = {
        supported: support?.supported === true && !!autoUpdater,
        reason: support?.supported === true
            ? (autoUpdater ? null : 'updater-unavailable')
            : (support?.reason || 'unsupported'),
        phase: 'idle', // idle | checking | available | downloading | downloaded | error
        available: null, // { version, releaseDate, notes }
        progress: null, // { percent, transferred, total, bytesPerSecond }
        upToDate: null,
        error: null,
        hint: null,
        lastCheckedAt: null
    };
    const listeners = new Set();

    const snapshot = () => ({ ...state, available: state.available ? { ...state.available } : null,
        progress: state.progress ? { ...state.progress } : null });
    const emit = () => {
        const current = snapshot();
        for (const listener of listeners) {
            try { listener(current); } catch { /* a listener must not break the rest */ }
        }
    };
    // A private repository's release feed and assets need credentials.
    // getAuthToken is resolved before every network verb (not once at
    // construction) so a token stored or cleared from Cyberdeck → System
    // applies to the next check without an app restart. electron-updater
    // still falls back to GH_TOKEN in the environment when no header is set.
    const applyAuthToken = () => {
        if (typeof getAuthToken !== 'function' || !autoUpdater) return;
        let token = null;
        try {
            token = getAuthToken() || null;
        } catch (error) {
            logger?.warn?.('[ReleaseUpdater] Auth token unavailable:', error?.message || error);
        }
        const headers = { ...(autoUpdater.requestHeaders || {}) };
        if (token) headers.authorization = `Bearer ${token}`;
        else delete headers.authorization;
        autoUpdater.requestHeaders = Object.keys(headers).length ? headers : null;
    };

    const fail = (error) => {
        const message = String(error?.message || error || 'update failed').slice(0, 1000);
        state.phase = 'error';
        state.error = message;
        state.hint = INSTALL_ERROR_HINTS.find((entry) => entry.match.test(message))?.hint || null;
        logger?.warn?.('[ReleaseUpdater]', message);
        emit();
    };

    if (state.supported) {
        // Downloads are explicit: a background check must never start pulling
        // a multi-hundred-MB build without the user asking.
        autoUpdater.autoDownload = false;
        autoUpdater.autoInstallOnAppQuit = true;
        autoUpdater.on('checking-for-update', () => {
            state.phase = 'checking';
            state.error = null;
            state.hint = null;
            emit();
        });
        autoUpdater.on('update-available', (info) => {
            state.phase = 'available';
            state.upToDate = false;
            state.available = {
                version: String(info?.version || '').slice(0, 100),
                releaseDate: typeof info?.releaseDate === 'string' ? info.releaseDate : null,
                notes: typeof info?.releaseNotes === 'string' ? info.releaseNotes.slice(0, 4000) : null
            };
            state.lastCheckedAt = new Date().toISOString();
            emit();
        });
        autoUpdater.on('update-not-available', () => {
            state.phase = 'idle';
            state.upToDate = true;
            state.available = null;
            state.lastCheckedAt = new Date().toISOString();
            emit();
        });
        autoUpdater.on('download-progress', (progress) => {
            state.phase = 'downloading';
            state.progress = {
                percent: Number.isFinite(progress?.percent) ? Math.round(progress.percent * 10) / 10 : null,
                transferred: Number.isFinite(progress?.transferred) ? progress.transferred : null,
                total: Number.isFinite(progress?.total) ? progress.total : null,
                bytesPerSecond: Number.isFinite(progress?.bytesPerSecond) ? progress.bytesPerSecond : null
            };
            emit();
        });
        autoUpdater.on('update-downloaded', () => {
            state.phase = 'downloaded';
            state.progress = null;
            emit();
        });
        autoUpdater.on('error', fail);
    }

    return {
        getState: snapshot,

        onChange(listener) {
            if (typeof listener !== 'function') return () => {};
            listeners.add(listener);
            return () => listeners.delete(listener);
        },

        async check() {
            if (!state.supported) return snapshot();
            try {
                applyAuthToken();
                await autoUpdater.checkForUpdates();
            } catch (error) {
                fail(error);
            }
            return snapshot();
        },

        async download() {
            if (!state.supported) return snapshot();
            if (state.phase !== 'available' && state.phase !== 'error') return snapshot();
            try {
                state.phase = 'downloading';
                state.error = null;
                state.hint = null;
                emit();
                applyAuthToken();
                await autoUpdater.downloadUpdate();
            } catch (error) {
                fail(error);
            }
            return snapshot();
        },

        install() {
            if (!state.supported || state.phase !== 'downloaded') return snapshot();
            // Quits every window and swaps the installed build; the new
            // version starts afterwards.
            autoUpdater.quitAndInstall(false, true);
            return snapshot();
        }
    };
}
