// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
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

function githubReleaseFeed(github) {
    const owner = typeof github?.owner === 'string' ? github.owner.trim() : '';
    const repo = typeof github?.repo === 'string' ? github.repo.trim() : '';
    if (!owner || !repo) return null;
    return {
        provider: 'github',
        owner,
        repo,
        private: github.private === true
    };
}

export function githubReleaseFeedFromPackage(packageData) {
    const configured = packageData?.build?.publish;
    const entries = Array.isArray(configured)
        ? configured
        : (configured && typeof configured === 'object' ? [configured] : []);
    return githubReleaseFeed(entries.find((entry) => entry?.provider === 'github'));
}

// electron-builder deliberately removes its `build` field from the
// package.json embedded in app.asar. The packaged source of truth is therefore
// resources/app-update.yml, not package.json. Keep parsing outside this module
// so the updater wrapper stays independent of a particular YAML library.
export function githubReleaseFeedFromUpdateConfig(updateConfig) {
    if (updateConfig?.provider !== 'github') return null;
    return githubReleaseFeed(updateConfig);
}

export function createReleaseUpdater({
    autoUpdater,
    support,
    logger = console,
    getAuthToken = null,
    verifyRelease,
    getFeedConfig = null
}) {
    const state = {
        supported: support?.supported === true && !!autoUpdater,
        reason: support?.supported === true
            ? (autoUpdater ? null : 'updater-unavailable')
            : (support?.reason || 'unsupported'),
        phase: 'idle', // idle | checking | available | downloading | downloaded | error
        signer: null, source: null, verified: false,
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
    // electron-updater chooses its GitHub provider before its first request:
    // requestHeaders alone do not select PrivateGitHubProvider. Rebuild the
    // feed from the public package configuration before every check and pass
    // the current machine token as the provider token. This also resets the
    // cached provider when the token is stored, replaced, or cleared without
    // an app restart. Headers remain useful for the corresponding asset
    // download, which follows the successful check's provider.
    const applyAuthToken = ({ configureFeed = false } = {}) => {
        if (!autoUpdater) return;
        let token = null;
        try {
            token = getAuthToken?.() || null;
        } catch (error) {
            logger?.warn?.('[ReleaseUpdater] Auth token unavailable:', error?.message || error);
        }
        const headers = { ...(autoUpdater.requestHeaders || {}) };
        if (token) headers.authorization = `Bearer ${token}`;
        else delete headers.authorization;
        autoUpdater.requestHeaders = Object.keys(headers).length ? headers : null;

        if (configureFeed && typeof getFeedConfig === 'function' &&
            typeof autoUpdater.setFeedURL === 'function') {
            const configured = getFeedConfig();
            if (configured && typeof configured === 'object') {
                const feed = { ...configured };
                if (token) feed.token = token;
                else delete feed.token;
                autoUpdater.setFeedURL(feed);
            }
        }
        return token;
    };

    let busy = false;
    let approval = null;
    let downloaded = null;
    const invalidate = () => {
        approval = downloaded = null;
        Object.assign(state, { signer: null, source: null, verified: false, progress: null, available: null, upToDate: null });
    };

    const fail = (error) => {
        invalidate();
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
        // Only install() can authorize handoff. On macOS this also keeps
        // Squirrel from staging the ZIP before we have verified its bytes.
        autoUpdater.autoInstallOnAppQuit = false;
        autoUpdater.allowDowngrade = false;
        autoUpdater.disableWebInstaller = true;
        autoUpdater.on('checking-for-update', () => {
            state.phase = 'checking';
            state.error = null;
            state.hint = null;
            emit();
        });
        autoUpdater.on('update-not-available', () => {
            invalidate();
            state.phase = 'idle';
            state.upToDate = true;
            state.available = null;
            state.lastCheckedAt = new Date().toISOString();
            emit();
        });
        autoUpdater.on('download-progress', (progress) => {
            if (state.phase !== 'downloading') return;
            state.phase = 'downloading';
            state.progress = {
                percent: Number.isFinite(progress?.percent) ? Math.round(progress.percent * 10) / 10 : null,
                transferred: Number.isFinite(progress?.transferred) ? progress.transferred : null,
                total: Number.isFinite(progress?.total) ? progress.total : null,
                bytesPerSecond: Number.isFinite(progress?.bytesPerSecond) ? progress.bytesPerSecond : null
            };
            emit();
        });
        autoUpdater.on('update-downloaded', event => {
            // This event alone is never evidence of authenticity.
            if (state.phase === 'downloading' && approval) downloaded = event?.downloadedFile;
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
            if (!state.supported || busy || state.phase === 'installing') return snapshot();
            busy = true;
            invalidate();
            try {
                const token = applyAuthToken({ configureFeed: true });
                const result = await autoUpdater.checkForUpdates();
                if (result?.isUpdateAvailable && state.phase !== 'error') {
                    const info = result.updateInfo;
                    if (!verifyRelease) throw new Error('Release verification unavailable');
                    const candidate = await verifyRelease(info, getFeedConfig?.(), token);
                    if (state.phase === 'error') return snapshot();
                    approval = candidate;
                    state.phase = 'available';
                    state.upToDate = false;
                    state.available = { version: candidate.version, releaseDate: info.releaseDate || null, notes: null };
                    state.signer = candidate.keyId;
                    state.source = candidate.commit;
                    state.lastCheckedAt = new Date().toISOString();
                    emit();
                }
            } catch (error) { fail(error); }
            finally { busy = false; }
            return snapshot();
        },

        async download() {
            if (!state.supported || busy || !approval || state.phase !== 'available') return snapshot();
            busy = true;
            try {
                state.phase = 'downloading';
                emit();
                applyAuthToken();
                const files = await autoUpdater.downloadUpdate();
                if (state.phase === 'error') return snapshot();
                if (!downloaded || files?.length !== 1 || files[0] !== downloaded ||
                    autoUpdater.downloadedUpdateHelper?.file !== downloaded) {
                    throw new Error('Updater did not return one matching installer');
                }
                state.phase = 'verifying';
                state.progress = null;
                emit();
                await approval.verify(downloaded);
                if (state.phase !== 'error') {
                    state.verified = true;
                    state.phase = 'downloaded';
                    emit();
                }
            } catch (error) { fail(error); }
            finally { busy = false; }
            return snapshot();
        },

        async install() {
            if (!state.supported || busy || !approval || !state.verified || state.phase !== 'downloaded') return snapshot();
            busy = true;
            try {
                // A cached package may have changed since download.
                await approval.verify(downloaded);
                if (!approval || !downloaded || autoUpdater.downloadedUpdateHelper?.file !== downloaded) {
                    throw new Error('Installer changed after download');
                }
                state.phase = 'installing';
                autoUpdater.quitAndInstall(false, true);
            } catch (error) { fail(error); }
            finally { busy = false; }
            return snapshot();
        }
    };
}
