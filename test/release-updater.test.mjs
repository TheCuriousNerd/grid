// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';

import {
    createReleaseUpdater,
    githubReleaseFeedFromPackage,
    githubReleaseFeedFromUpdateConfig,
    releaseUpdaterSupport
} from '../electron/release-updater.js';
import { UpdateManager } from '../src/modules/core/update/UpdateManager.js';

const quietLogger = { log() {}, warn() {}, error() {} };

// electron-updater's surface as the wrapper sees it: an event emitter with
// the three verbs. Each verb records calls and lets the test drive events.
function makeAutoUpdater() {
    const updater = new EventEmitter();
    updater.autoDownload = true;
    updater.autoInstallOnAppQuit = false;
    updater.calls = [];
    updater.feedConfigs = [];
    updater.setFeedURL = (config) => {
        updater.feedConfigs.push({ ...config });
    };
    updater.checkForUpdates = async () => { updater.calls.push('check'); };
    updater.downloadUpdate = async () => { updater.calls.push('download'); };
    updater.quitAndInstall = (...args) => { updater.calls.push(['install', ...args]); };
    return updater;
}

function makeSupport({ isPackaged = true, hasConfig = true } = {}) {
    return releaseUpdaterSupport({
        isPackaged,
        resourcesPath: '/fake/resources',
        existsSync: () => hasConfig,
        joinPath: (...parts) => parts.join('/')
    });
}

test('support detection names why a build cannot self-replace', () => {
    assert.deepEqual(makeSupport({ isPackaged: false }),
        { supported: false, reason: 'not-packaged' });
    assert.deepEqual(makeSupport({ hasConfig: false }),
        { supported: false, reason: 'no-update-config' });
    assert.deepEqual(makeSupport(), { supported: true });
});

test('GitHub feed configuration is derived without carrying package credentials', () => {
    assert.deepEqual(githubReleaseFeedFromPackage({
        build: {
            publish: [{
                provider: 'github',
                owner: ' TheCuriousNerd ',
                repo: ' grid ',
                private: true,
                token: 'must-not-be-copied'
            }]
        }
    }), {
        provider: 'github',
        owner: 'TheCuriousNerd',
        repo: 'grid',
        private: true
    });
    assert.equal(githubReleaseFeedFromPackage({ build: { publish: [] } }), null);
    assert.equal(githubReleaseFeedFromPackage({
        build: { publish: [{ provider: 'github', owner: '', repo: 'grid' }] }
    }), null);
});

test('packaged app-update configuration selects the private GitHub feed', () => {
    assert.deepEqual(githubReleaseFeedFromUpdateConfig({
        owner: ' TheCuriousNerd ',
        repo: ' grid ',
        provider: 'github',
        private: true,
        updaterCacheDirName: 'grid-updater'
    }), {
        provider: 'github',
        owner: 'TheCuriousNerd',
        repo: 'grid',
        private: true
    });
    assert.equal(githubReleaseFeedFromUpdateConfig({
        provider: 'generic',
        url: 'https://updates.example.invalid'
    }), null);
});

test('an unsupported updater refuses every verb without touching electron-updater', async () => {
    const autoUpdater = makeAutoUpdater();
    const updater = createReleaseUpdater({
        autoUpdater,
        support: { supported: false, reason: 'not-packaged' },
        logger: quietLogger
    });

    assert.equal(updater.getState().supported, false);
    assert.equal(updater.getState().reason, 'not-packaged');
    await updater.check();
    await updater.download();
    updater.install();
    assert.deepEqual(autoUpdater.calls, [], 'no verb reaches electron-updater');
});

test('a supported updater configures explicit downloads and walks the state machine', async () => {
    const autoUpdater = makeAutoUpdater();
    let checks = 0;
    const updater = createReleaseUpdater({
        autoUpdater, support: { supported: true }, logger: quietLogger,
        verifyRelease: async info => ({ ...info, keyId: 'test', verify: async () => { checks++; } })
    });
    const phases = [];
    updater.onChange(state => phases.push(state.phase));
    assert.equal(autoUpdater.autoDownload, false);
    assert.equal(autoUpdater.autoInstallOnAppQuit, false);
    autoUpdater.checkForUpdates = async () => {
        autoUpdater.emit('checking-for-update');
        return { isUpdateAvailable: true, updateInfo: {version: '0.2.0'} };
    };
    autoUpdater.downloadUpdate = async () => {
        autoUpdater.emit('download-progress', { percent: 41.239, transferred: 10, total: 24, bytesPerSecond: 5 });
        assert.equal(updater.getState().progress.percent, 41.2);
        autoUpdater.downloadedUpdateHelper = {file: '/test'};
        autoUpdater.emit('update-downloaded', { downloadedFile: '/test' });
        assert.equal(updater.getState().verified, false);
        return ['/test'];
    };
    const state = await updater.check();
    assert.equal(state.available.version, '0.2.0');
    assert.equal(state.upToDate, false);
    assert.equal((await updater.download()).verified, true);
    await updater.install();
    assert.equal(checks, 2);
    assert.deepEqual(autoUpdater.calls.at(-1), ['install', false, true]);
    assert.deepEqual(phases, ['checking', 'available', 'downloading', 'downloading', 'verifying', 'downloaded']);
});

test('up to date and error paths report instead of hanging', async () => {
    const autoUpdater = makeAutoUpdater();
    const updater = createReleaseUpdater({
        autoUpdater,
        support: { supported: true },
        logger: quietLogger
    });

    autoUpdater.emit('update-not-available');
    let state = updater.getState();
    assert.equal(state.phase, 'idle');
    assert.equal(state.upToDate, true);
    assert.ok(state.lastCheckedAt);

    autoUpdater.emit('error', new Error('Could not get code signature for running application'));
    state = updater.getState();
    assert.equal(state.phase, 'error');
    assert.match(state.error, /code signature/);
    assert.match(state.hint, /signed app/i, 'unsigned macOS failures explain the manual path');

    // install is refused while nothing is downloaded
    updater.install();
    assert.ok(!autoUpdater.calls.some((call) => Array.isArray(call) && call[0] === 'install'));
});

test('the auth token is resolved fresh per verb and never lingers after clearing', async () => {
    const autoUpdater = makeAutoUpdater();
    let token = null;
    const updater = createReleaseUpdater({
        autoUpdater,
        support: { supported: true },
        logger: quietLogger,
        getAuthToken: () => token,
        verifyRelease: async info => info
    });

    await updater.check();
    assert.equal(autoUpdater.requestHeaders, null, 'no token means no auth header');

    token = 'stored-token';
    autoUpdater.checkForUpdates = async () => ({ isUpdateAvailable: true, updateInfo: {version: '0.2.0'} });
    await updater.check();
    assert.equal(autoUpdater.requestHeaders.authorization, 'Bearer stored-token',
        'a token stored after construction reaches the next check');

    autoUpdater.emit('update-available', { version: '0.2.0' });
    await updater.download();
    assert.equal(autoUpdater.requestHeaders.authorization, 'Bearer stored-token');

    token = null;
    autoUpdater.emit('update-available', { version: '0.2.0' });
    await updater.check();
    assert.equal(autoUpdater.requestHeaders, null, 'a cleared token clears the header');
});

test('the current token selects the private GitHub provider before each check', async () => {
    const autoUpdater = makeAutoUpdater();
    let token = 'first-token';
    const updater = createReleaseUpdater({
        autoUpdater,
        support: { supported: true },
        logger: quietLogger,
        getAuthToken: () => token,
        getFeedConfig: () => ({
            provider: 'github',
            owner: 'TheCuriousNerd',
            repo: 'grid',
            private: true
        })
    });

    await updater.check();
    assert.deepEqual(autoUpdater.feedConfigs.at(-1), {
        provider: 'github',
        owner: 'TheCuriousNerd',
        repo: 'grid',
        private: true,
        token: 'first-token'
    });

    token = 'replacement-token';
    await updater.check();
    assert.equal(autoUpdater.feedConfigs.at(-1).token, 'replacement-token',
        'a replacement token rebuilds electron-updater\'s cached provider');

    token = null;
    await updater.check();
    assert.deepEqual(autoUpdater.feedConfigs.at(-1), {
        provider: 'github',
        owner: 'TheCuriousNerd',
        repo: 'grid',
        private: true
    }, 'clearing the token rebuilds the feed without a credential');
    assert.equal(autoUpdater.requestHeaders, null);
});

test('a throwing token getter degrades to unauthenticated instead of failing the verb', async () => {
    const autoUpdater = makeAutoUpdater();
    const updater = createReleaseUpdater({
        autoUpdater,
        support: { supported: true },
        logger: quietLogger,
        getAuthToken: () => { throw new Error('settings unreadable'); }
    });
    await updater.check();
    assert.deepEqual(autoUpdater.calls, ['check'], 'the check still runs');
    assert.equal(autoUpdater.requestHeaders, null);
});

test('a rejecting check or download surfaces as the error state', async () => {
    const autoUpdater = makeAutoUpdater();
    autoUpdater.checkForUpdates = async () => { throw new Error('HttpError: 404'); };
    const updater = createReleaseUpdater({
        autoUpdater,
        support: { supported: true },
        logger: quietLogger
    });

    const state = await updater.check();
    assert.equal(state.phase, 'error');
    assert.match(state.error, /404/);
    assert.match(state.hint, /latest\*\.yml|release feed/i);
});

test('release updater errors are not mislabeled as an incapable build', () => {
    const manager = new UpdateManager({
        modules: { get: () => null },
        storage: { get() {}, set() {} }
    }, {
        signal: new AbortController().signal,
        setTimeout() {}
    });
    const description = manager.describeReleaseOutcome({
        openedReleasePage: true,
        reason: 'updater-error',
        detail: '404 GET https://github.com/example/private/releases.atom',
        hint: 'Check the GitHub token.'
    });
    assert.match(description, /Automatic update failed/);
    assert.match(description, /404 GET/);
    assert.doesNotMatch(description, /cannot replace itself/);
});

test('latest core image installation selects the GitHub API asset without activating it', async () => {
    const manager = Object.create(UpdateManager.prototype);
    manager.check = async (channel) => {
        assert.equal(channel, 'releases');
        return {
            supported: true,
            latest: {
                tag: 'v0.2.0',
                assets: [
                    { name: 'Grid-0.2.0.dmg', apiUrl: 'https://api.github.com/dmg' },
                    {
                        name: 'Grid-Core-0.2.0.gridcore',
                        apiUrl: 'https://api.github.com/repos/TheCuriousNerd/grid/releases/assets/2',
                        url: 'https://github.com/TheCuriousNerd/grid/releases/download/v0.2.0/Grid-Core-0.2.0.gridcore'
                    }
                ]
            }
        };
    };
    let installedUrl = null;
    manager.installCoreImageUrl = async (url) => {
        installedUrl = url;
        return { installed: true, image: { imageId: 'sha256-test' } };
    };
    manager.activateCoreImage = async () => {
        assert.fail('installing the latest image must not activate it');
    };

    const result = await manager.installLatestCoreImage();

    assert.equal(
        installedUrl,
        'https://api.github.com/repos/TheCuriousNerd/grid/releases/assets/2'
    );
    assert.equal(result.installed, true);
    assert.equal(result.release.tag, 'v0.2.0');
    assert.equal(result.asset.name, 'Grid-Core-0.2.0.gridcore');
});

test('latest core image installation reports a release with no core image asset', async () => {
    const manager = Object.create(UpdateManager.prototype);
    manager.check = async () => ({
        supported: true,
        latest: { tag: 'v0.2.0', assets: [{ name: 'Grid-0.2.0.dmg' }] }
    });

    await assert.rejects(
        manager.installLatestCoreImage(),
        /v0\.2\.0 has no \.gridcore asset/i
    );
});

test('core image deletion detects old shells without relying on shell version', () => {
    const manager = Object.create(UpdateManager.prototype);
    const old = { shellVersion: '0.0.7', installed: [{ imageId: 'image' }] };
    assert.match(manager.coreImageDeletionUnavailableReason(old), /full Grid app\/server and restart/);
    assert.equal(manager.coreImageDeletionUnavailableReason({
        ...old, capabilities: { deleteInstalledImage: true }
    }), null);
    assert.equal(manager.coreImageDeletionUnavailableReason({
        ...old, installed: [{ imageId: 'image', deletionReason: null }]
    }), null);
    assert.equal(manager.coreImageDeletionUnavailableReason({
        ...old, installed: [{ imageId: 'image', deletionReason: 'Active image' }]
    }), null);
    assert.match(manager.coreImageDeletionUnavailableReason({
        capabilities: { deleteInstalledImage: false }, installed: [{ deletionReason: null }]
    }), /Update/);
});

test('unsupported core image runtimes do not suggest updating a nonexistent server', () => {
    const manager = Object.create(UpdateManager.prototype);
    const standalone = manager.coreImageDeletionUnavailableReason({
        unsupported: true, reason: 'standalone', installed: []
    });
    assert.match(standalone, /standalone page uses its bundled core/);
    assert.doesNotMatch(standalone, /update|restart/i);
    const unsupported = manager.coreImageDeletionUnavailableReason({
        unsupported: true, installed: [], capabilities: { deleteInstalledImage: true }
    });
    assert.match(unsupported, /unavailable in this runtime/);
    assert.doesNotMatch(unsupported, /update|restart/i);
});

test('deletion distinguishes a missing route from an image missing on a supported server', async (t) => {
    const originalFetch = globalThis.fetch;
    t.after(() => { globalThis.fetch = originalFetch; });
    const manager = Object.assign(Object.create(UpdateManager.prototype), {
        coreImagesUrl: 'http://localhost:312/api/core-images',
        ctx: { signal: new AbortController().signal }
    });
    globalThis.fetch = async (_url, init) => {
        assert.equal(init.method, 'DELETE');
        return new Response('Cannot DELETE /api/core-images/image', { status: 404 });
    };
    await assert.rejects(manager.deleteCoreImage('image'), /Update the full app\/server and restart/);
    globalThis.fetch = async () => new Response(JSON.stringify({ error: 'Core image is not installed' }), { status: 404 });
    await assert.rejects(manager.deleteCoreImage('image'), /^Error: Core image is not installed$/);
    globalThis.fetch = async () => new Response(JSON.stringify({ error: 'Restart Grid before deleting an image served during this session.' }), { status: 409 });
    await assert.rejects(manager.deleteCoreImage('image'), /Restart Grid before deleting/);
    globalThis.fetch = async () => new Response(JSON.stringify({ deleted: true, imageId: 'image' }));
    assert.deepEqual(await manager.deleteCoreImage('image'), { deleted: true, imageId: 'image' });
});

test('public Grid feed keeps npm private and needs no release token', async () => {
    const { default: pkg } = await import('../package.json', { with: { type: 'json' } });
    assert.equal(pkg.private, true);
    const feed = githubReleaseFeedFromPackage(pkg);
    assert.equal(feed.private, false);
    assert.equal(pkg.build.publish[0].token, undefined);
    const autoUpdater = makeAutoUpdater();
    const updater = createReleaseUpdater({
        autoUpdater, support: makeSupport(), logger: quietLogger,
        getAuthToken: () => null, getFeedConfig: () => feed
    });
    await updater.check();
    assert.deepEqual(autoUpdater.feedConfigs.at(-1), feed);
    assert.equal(autoUpdater.requestHeaders, null);
});
