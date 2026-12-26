// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { isStandaloneRuntime, standaloneModeUrl } from '../../../core/serverEndpoint.js';
import { StorageManager } from './StorageManager.js';
import { TrashManager } from './TrashManager.js';

export function formatStorageBytes(bytes) {
    const numeric = Number(bytes);
    if (!Number.isFinite(numeric) || numeric < 0) return '--';
    const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
    let value = numeric;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit++;
    }
    const digits = unit === 0 || value >= 100 ? 0 : value >= 10 ? 1 : 2;
    return `${value.toFixed(digits)} ${units[unit]}`;
}

export function registerStorageConsoleCommand(module, ctx = null) {
    const grid = module?.grid;
    const consoleApi = grid?.modules?.get?.('core.console')?.api;
    if (!consoleApi?.registerCommand) return false;
    const owner = grid.moduleId || 'core.storage';
    const log = (message, color = '#cbd5e1', level = 'log') =>
        grid.modules.get('core.console')?.api?.log?.(message, color, level);
    const dispose = consoleApi.registerCommand('storage', async (args = []) => {
        const sub = String(args[0] || 'status').toLowerCase();
        if (args.length > 1 || !['status', 'blobs', 'missing'].includes(sub)) {
            log('Usage: storage [status|blobs|missing]', '#ff7272', 'error');
            return;
        }
        const api = grid.modules.get('core.storage')?.api || module.api;
        if (!api?.getBlobStats) {
            log('Storage diagnostics are unavailable.', '#ff7272', 'error');
            return;
        }
        let stats = null;
        try {
            stats = await api.getBlobStats({
                details: sub === 'missing'
            });
        } catch {
            stats = null;
        }
        if (!stats) {
            log('Could not read storage statistics.', '#ff7272', 'error');
            return;
        }

        if (sub === 'status') {
            const managedBytes = Number(stats.totalBytes || 0) + Number(stats.partialBytes || 0);
            log(
                `Storage: ${isStandaloneRuntime() ? 'standalone browser' : 'Grid server'} · `
                + `${stats.count ?? 0} available blobs · ${formatStorageBytes(managedBytes)} managed`,
                '#67d8ef',
                'info'
            );
            log(
                `  ${stats.referenceCount ?? 0} local references · `
                + `${stats.brokenReferenceCount ?? 0} missing · `
                + `${stats.partialCount ?? 0} partial downloads`,
                '#cbd5e1'
            );
            return;
        }

        if (sub === 'blobs') {
            log(
                `Blobs: ${stats.count ?? 0} available · ${formatStorageBytes(stats.totalBytes)} stored`
                + ` · ${formatStorageBytes(stats.referencedBytes)} referenced`,
                '#67d8ef',
                'info'
            );
            for (const origin of ['owned', 'remote', 'unknown']) {
                const value = stats.byOrigin?.[origin] || {};
                log(`  ${origin}: ${value.count ?? 0} · ${formatStorageBytes(value.bytes)}`);
            }
            log(
                `  remote cache: ${formatStorageBytes(stats.remoteCacheBytes)} · `
                + `partials: ${stats.partialCount ?? 0} (${formatStorageBytes(stats.partialBytes)})`
            );
            return;
        }

        const broken = (stats.references || []).filter((entry) => entry?.broken);
        if (!broken.length) {
            log('No known missing local-file references found.', '#5ee6a8', 'info');
            return;
        }
        log(`Known missing local-file references (${broken.length}):`, '#ffbd66', 'warn');
        for (const entry of broken.slice(0, 20)) {
            log(`  ${String(entry.hash || '').slice(0, 12)} · ${entry.reason || 'unavailable'}`,
                '#ffbd66', 'warn');
        }
        if (broken.length > 20) log(`  ...and ${broken.length - 20} more`, '#91a0b5', 'info');
    }, 'Inspect blob storage and list known missing local-file references', {
        owner,
        usage: 'storage [status|blobs|missing]',
        examples: ['storage', 'storage blobs', 'storage missing'],
        category: 'Storage'
    });
    if (dispose) ctx?.use?.(dispose);
    return !!dispose;
}

export default {
    async onLoad(grid, ctx) {
        this.grid = grid;
        this.ctx = ctx;
        console.log('core.storage loading...');

        this.manager = new StorageManager(
            'grid',
            grid.profileManager?.getSession?.(),
            grid.profileManager
        );

        if (this.manager.legacyFiles) {
            const migrated = await this.manager.completeLegacyFileMigration();
            if (!migrated) {
                console.warn('core.storage: Legacy profile documents remain available for retry');
            }
        }

        // Bind API
        this.api.set = this.api.set.bind(this);
        this.api.get = this.api.get.bind(this);
        this.api.remove = this.api.remove.bind(this);
        this.api.clear = this.api.clear.bind(this);
        // A pending transaction may need to compensate a completed write
        // after reload. Its captured writer must retain this profile's
        // manager, while new calls use the replacement manager.
        this.api.saveFile = this.manager.saveFile.bind(this.manager);
        this.api.readFile = this.api.readFile.bind(this);
        this.api.readFileResult = this.api.readFileResult.bind(this);
        // Backward-compatible aliases used by some modules.
        this.api.save = this.api.save.bind(this);
        this.api.load = this.api.load.bind(this);
        this.api.listFiles = this.api.listFiles.bind(this);
        this.api.storeBlob = this.api.storeBlob.bind(this);
        this.api.saveBlob = this.api.saveBlob.bind(this);
        this.api.canReferenceLocalFile = this.api.canReferenceLocalFile.bind(this);
        this.api.referenceBlob = this.api.referenceBlob.bind(this);
        this.api.releaseLocalFileReference = this.api.releaseLocalFileReference.bind(this);
        this.api.cancelLocalFileReference = this.api.cancelLocalFileReference.bind(this);
        this.api.canSearchMissingFiles = this.api.canSearchMissingFiles.bind(this);
        this.api.canSearchKnownFileLocations = this.api.canSearchKnownFileLocations.bind(this);
        this.api.startMissingFileSearch = this.api.startMissingFileSearch.bind(this);
        this.api.startKnownLocationMissingFileSearch =
            this.api.startKnownLocationMissingFileSearch.bind(this);
        this.api.getMissingFileSearch = this.api.getMissingFileSearch.bind(this);
        this.api.cancelMissingFileSearch = this.api.cancelMissingFileSearch.bind(this);
        this.api.loadBlob = this.api.loadBlob.bind(this);
        this.api.loadBlobRange = this.api.loadBlobRange.bind(this);
        this.api.hasBlob = this.api.hasBlob.bind(this);
        this.api.getBlobStatus = this.api.getBlobStatus.bind(this);
        this.api.revalidateBlobReference = this.api.revalidateBlobReference.bind(this);
        this.api.deleteBlob = this.api.deleteBlob.bind(this);
        this.api.getBlobUrl = this.api.getBlobUrl.bind(this);
        this.api.gcBlobs = this.api.gcBlobs.bind(this);
        this.api.getBlobStats = this.api.getBlobStats.bind(this);
        this.api.getBlobSize = this.api.getBlobSize.bind(this);
        this.api.cleanupBlobs = this.api.cleanupBlobs.bind(this);
        this.api.getPartial = this.api.getPartial.bind(this);
        this.api.savePartialChunk = this.api.savePartialChunk.bind(this);
        this.api.finalizePartial = this.api.finalizePartial.bind(this);
        this.api.deletePartial = this.api.deletePartial.bind(this);
        this.api.getUserSettings = this.api.getUserSettings.bind(this);
        this.api.readUserSettings = this.api.readUserSettings.bind(this);
        this.api.setUserSetting = this.api.setUserSetting.bind(this);

        this.trash = new TrashManager(grid, this.manager);
        const trash = this.trash;
        ctx?.use?.(() => trash.destroy());
        this.api.trash = {
            list: () => trash.list(),
            isAvailable: () => trash.readable,
            storeFile: (blob) => trash.storeFile(blob),
            discard: (entries, remove) => trash.discard(entries, remove),
            restore: (id) => trash.restore(id),
            remove: (id) => trash.remove(id),
            empty: (ids) => trash.empty(ids)
        };
        await trash.load();
        grid.hooks?.register?.('files:gc-keep', (keep) => trash.collectHashes(keep));

        // Initialize user settings file (creates with defaults if missing)
        await this.manager.getUserSettings();
        console.log('core.storage: User settings initialized');
    },

    // core.ui loads after core.storage, so the Cyberdeck contribution waits
    // for onReady, when every module is present.
    onReady(grid) {
        registerStorageConsoleCommand(this, this.ctx);
        this.trash?.start();
        const ui = (grid || this.grid).modules.get('core.ui');
        this.ctx?.use?.(ui?.api?.registerSettingsSection?.({
            id: 'core.storage:mode',
            label: 'Storage mode',
            description: 'Where this Grid keeps its data: a Grid server or this browser',
            icon: 'grid:database',
            order: 350,
            system: true, // renders in Cyberdeck → System, not Module Settings
            render: (container) => this._renderModeSettings(container)
        }, { owner: (grid || this.grid).moduleId }));
    },

    // Cyberdeck → System → Storage mode. The mode is chosen at boot (the
    // transports are constructed before the engine exists), so switching is a
    // reload with the ?standalone flag set or cleared — the same pattern
    // profile switching uses. Each mode keeps its own profiles and data.
    _renderModeSettings(container) {
        container.innerHTML = '';
        const standalone = isStandaloneRuntime();
        const pageProtocol = globalThis.location?.protocol || '';
        const canReachServer = pageProtocol === 'http:' || pageProtocol === 'https:';

        const card = document.createElement('div');
        card.className = 'cyb-system-card';
        const heading = document.createElement('div');
        heading.className = 'cyb-system-card-heading';
        heading.textContent = 'Storage mode';
        const status = document.createElement('div');
        status.className = 'cyb-system-status';
        status.textContent = standalone
            ? 'Standalone: profiles, spaces, and files live in this browser. Multiplayer, chat, and voice are off.'
            : 'Grid server: profiles, spaces, and files live in the server\'s data directory.';

        const hint = document.createElement('div');
        hint.className = 'cyb-hint';
        hint.textContent = standalone && !canReachServer
            ? 'A saved page always runs standalone: it has no address a Grid server could answer on.'
            : 'Each mode keeps its own profiles and data. Switching reloads Grid and opens the other mode\'s profile picker; use space export/import to move worlds across.';

        const actions = document.createElement('div');
        actions.className = 'cyb-system-actions';
        const confirmationLifetime = new AbortController();
        const switchTo = async (enable, message) => {
            if (!await this.grid.modules.get('core.ui')?.api?.confirm?.({
                title: 'Switch storage mode?', message, confirmLabel: 'Switch and reload',
                signal: confirmationLifetime.signal
            }) || confirmationLifetime.signal.aborted) return;
            globalThis.location?.assign?.(standaloneModeUrl(enable));
        };
        if (standalone && canReachServer) {
            const reconnect = document.createElement('button');
            reconnect.className = 'cyb-btn cyb-btn-primary';
            reconnect.textContent = 'Look for a Grid server';
            reconnect.title = 'Reload and connect to a Grid server if one answers';
            reconnect.onclick = () => switchTo(false,
                'Look for a Grid server? Grid reloads and connects if a server answers; ' +
                'server profiles and data are separate from your standalone ones.');
            actions.appendChild(reconnect);
        } else if (!standalone) {
            const detach = document.createElement('button');
            detach.className = 'cyb-btn';
            detach.textContent = 'Go standalone';
            detach.title = 'Reload without the server: run this Grid entirely in your browser';
            detach.onclick = () => switchTo(true,
                'Go standalone? Grid reloads and runs entirely in this browser with its own ' +
                'profiles and data; multiplayer, chat, and voice turn off until you switch back.');
            actions.appendChild(detach);
        }

        card.append(heading, status, hint);
        if (actions.childElementCount > 0) card.appendChild(actions);
        container.appendChild(card);
        return () => confirmationLifetime.abort();
    },

    api: {
        set(key, value) {
            return this.manager.set(key, value);
        },

        get(key, defaultValue) {
            return this.manager.get(key, defaultValue);
        },

        remove(key) {
            this.manager.remove(key);
        },

        clear() {
            this.manager.clear();
        },

        async saveFile(filename, content) {
            return await this.manager.saveFile(filename, content);
        },

        async readFile(filename) {
            return await this.manager.readFile(filename);
        },

        async readFileResult(filename) {
            return await this.manager.readFileResult(filename);
        },

        // Backward-compatible aliases
        async save(filename, content) {
            return await this.manager.saveFile(filename, content);
        },

        async load(filename) {
            return await this.manager.readFile(filename);
        },

        async listFiles() {
            return await this.manager.listFiles();
        },

        // Content-addressed blob storage (shared file bytes)
        async storeBlob(blob, meta = {}, onProgress = null, signal = null) {
            return await this.manager.storeBlob(blob, meta, onProgress, signal);
        },

        async saveBlob(hash, blob, meta = {}, onProgress = null, signal = null) {
            return await this.manager.saveBlob(hash, blob, meta, onProgress, signal);
        },

        canReferenceLocalFile(file, meta = {}) {
            return this.manager.canReferenceLocalFile(file, meta);
        },

        async referenceBlob(file, meta = {}, onProgress = null, signal = null) {
            return await this.manager.referenceBlob(file, meta, onProgress, signal);
        },

        releaseLocalFileReference(file, meta = {}) {
            return this.manager.releaseLocalFileReference(file, meta);
        },

        cancelLocalFileReference(file, meta = {}) {
            return this.manager.cancelLocalFileReference(file, meta);
        },

        canSearchMissingFiles() {
            return this.manager.canSearchMissingFiles();
        },

        canSearchKnownFileLocations() {
            return this.manager.canSearchKnownFileLocations();
        },

        async startMissingFileSearch(targets) {
            return await this.manager.startMissingFileSearch(targets);
        },

        async startKnownLocationMissingFileSearch(targets) {
            return await this.manager.startKnownLocationMissingFileSearch(targets);
        },

        async getMissingFileSearch(jobId) {
            return await this.manager.getMissingFileSearch(jobId);
        },

        async cancelMissingFileSearch(jobId) {
            return await this.manager.cancelMissingFileSearch(jobId);
        },

        async loadBlob(hash) {
            return await this.manager.loadBlob(hash);
        },

        async loadBlobRange(hash, start, end) {
            return await this.manager.loadBlobRange(hash, start, end);
        },

        async hasBlob(hash) {
            return await this.manager.hasBlob(hash);
        },

        async getBlobStatus(hash, options = {}) {
            return await this.manager.getBlobStatus(hash, options);
        },

        async revalidateBlobReference(hash) {
            return await this.manager.revalidateBlobReference(hash);
        },

        async deleteBlob(hash) {
            return await this.manager.deleteBlob(hash);
        },

        getBlobUrl(hash, options = {}) {
            return this.manager.getBlobUrl(hash, options);
        },

        async gcBlobs(keepHashes, { rollback = [] } = {}) {
            return await this.manager.gcBlobs(keepHashes, { rollback });
        },

        async getBlobStats(options = {}) {
            return await this.manager.getBlobStats(options);
        },

        async getBlobSize(hash) {
            return await this.manager.getBlobSize(hash);
        },

        async cleanupBlobs(options = {}) {
            return await this.manager.cleanupBlobs(options);
        },

        async getPartial(hash) {
            return await this.manager.getPartial(hash);
        },

        async savePartialChunk(hash, seq, chunk, meta = {}, onProgress = null, signal = null) {
            return await this.manager.savePartialChunk(hash, seq, chunk, meta, onProgress, signal);
        },

        async finalizePartial(hash, meta = {}, signal = null) {
            return await this.manager.finalizePartial(hash, meta, signal);
        },

        async deletePartial(hash, session = undefined) {
            return await this.manager.deletePartial(hash, session);
        },

        // User settings with defaults
        async getUserSettings() {
            return await this.manager.getUserSettings();
        },

        // { settings, failed } — `failed` marks defaults standing in for a
        // read that did not land. Use this instead of getUserSettings when
        // the answer decides whether to write the file back.
        async readUserSettings() {
            return await this.manager.readUserSettings();
        },

        async setUserSetting(key, value) {
            return await this.manager.setUserSetting(key, value);
        }
    }
};
