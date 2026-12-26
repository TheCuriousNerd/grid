// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { DEFAULT_FILE_DATA_POLICY } from '../files/FileManager.js';
import { enableTabStripWheelScroll } from './TabStripScroll.js';
import { createSystemSectionPane, ensureSettingsStyles } from './SettingsView.js';

const KIB = 1024;
const MIB = KIB * 1024;
const GIB = MIB * 1024;
// Preview budgets are entered in MiB even where the ceiling is measured in
// gigabytes — one unit across the whole tab beats two that look alike.
const MAX_PREVIEW_MIB = 5 * 1024;
const MAX_PREVIEW_VERTICES = 64_000_000;
const MIN_PREVIEW_DIMENSION = 64;
const MAX_PREVIEW_DIMENSION = 16384;
const PREVIEW_DEFAULTS = Object.freeze({
    modelPreviewMaxBytes: 50 * MIB,
    modelPreviewMaxVertices: 2_000_000,
    imagePreviewMaxBytes: 128 * MIB,
    imagePreviewMaxDimension: 2048,
    animatedImagePreviewMaxDimension: 1024
});
const CHUNK_MAP_BINS = 256;
const POLL_INTERVAL_MS = 750;
const SPACE_FILES_PAGE_SIZE = 75;

const TRANSFER_LABELS = {
    preparing: 'Preparing local file',
    available: 'Available locally',
    complete: 'Available locally',
    completed: 'Available locally',
    local: 'Available locally',
    remote: 'Remote placeholder',
    manifest: 'Remote placeholder',
    starting: 'Starting download',
    queued: 'Queued',
    requesting: 'Requesting provider',
    downloading: 'Downloading',
    transferring: 'Downloading',
    paused: 'Paused',
    ready: 'Ready to verify',
    verifying: 'Verifying',
    blocked: 'Blocked by storage rules',
    unavailable: 'No provider available',
    failed: 'Download failed',
    cancelled: 'Cancelled'
};

function filesApi(grid) {
    return grid?.modules?.get?.('core.files')?.api || null;
}

function firstNumber(...values) {
    for (const value of values) {
        if (value === null || value === undefined || value === '') continue;
        const number = Number(value);
        if (Number.isFinite(number)) return number;
    }
    return 0;
}

function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
}

function asCount(value) {
    if (Array.isArray(value) || ArrayBuffer.isView(value)) return value.length;
    return firstNumber(value);
}

function fraction(value) {
    const number = firstNumber(value);
    return clamp(number > 1 ? number / 100 : number, 0, 1);
}

export function formatDataBytes(value, { empty = '0 B' } = {}) {
    const bytes = Number(value);
    if (!Number.isFinite(bytes) || bytes < 0) return empty;
    if (bytes < KIB) return `${Math.round(bytes)} B`;
    const units = ['KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
    let scaled = bytes / KIB;
    let unit = 0;
    while (scaled >= 1024 && unit < units.length - 1) {
        scaled /= 1024;
        unit++;
    }
    const digits = scaled >= 100 ? 0 : scaled >= 10 ? 1 : 2;
    return `${scaled.toFixed(digits)} ${units[unit]}`;
}

function formatRate(value) {
    return `${formatDataBytes(Math.max(0, firstNumber(value)))}/s`;
}

function formatDuration(seconds) {
    const value = Number(seconds);
    if (!Number.isFinite(value) || value < 0) return '—';
    if (value < 60) return `${Math.ceil(value)}s`;
    if (value < 3600) return `${Math.floor(value / 60)}m ${Math.ceil(value % 60)}s`;
    const hours = Math.floor(value / 3600);
    return `${hours}h ${Math.ceil((value % 3600) / 60)}m`;
}

function normalizeRanges(value) {
    if (!Array.isArray(value)) return [];
    const ranges = [];
    for (const range of value) {
        const start = firstNumber(Array.isArray(range) ? range[0] : range?.start);
        const endValue = Array.isArray(range) ? range[1] : (range?.end ?? range?.to);
        const end = Math.max(start, firstNumber(endValue, start));
        ranges.push([start, end]);
    }
    return ranges.sort((a, b) => a[0] - b[0]);
}

function normalizeTransfer(raw = {}, manifest = {}) {
    const chunks = raw.chunks || {};
    const state = String(raw.state || raw.status || manifest.state || 'remote').toLowerCase();
    const completeState = ['available', 'complete', 'completed', 'local'].includes(state);
    const totalBytes = firstNumber(
        raw.totalBytes, raw.total, raw.size, chunks.totalBytes, manifest.size);
    let bytesReceived = firstNumber(
        raw.bytesReceived, raw.downloadedBytes, raw.receivedBytes, raw.received,
        chunks.bytesReceived,
        (raw.progress !== undefined && totalBytes ? fraction(raw.progress) * totalBytes : 0));
    let totalChunks = Math.max(0, Math.floor(firstNumber(
        raw.totalChunks, raw.chunkCount, chunks.total, chunks.count,
        raw.chunkSize && totalBytes ? Math.ceil(totalBytes / raw.chunkSize) : 0)));
    if (completeState) {
        bytesReceived = totalBytes;
        if (!totalChunks && totalBytes > 0) totalChunks = 1;
    }
    const completedSource = raw.completedChunks ?? raw.receivedChunks
        ?? chunks.completed ?? chunks.received;
    const availableSource = raw.availableChunks ?? chunks.available;
    const completedChunks = completeState
        ? totalChunks
        : Math.max(0, Math.floor(asCount(completedSource)));
    const availableChunks = completeState
        ? totalChunks
        : Math.max(completedChunks, Math.floor(asCount(availableSource)));
    const computedProgress = totalBytes > 0
        ? bytesReceived / totalBytes
        : (totalChunks > 0 ? completedChunks / totalChunks : 0);

    const providers = Array.isArray(raw.providers)
        ? [...new Set(raw.providers.filter((provider) =>
            typeof provider === 'string' && provider))]
        : [];
    return {
        raw,
        state,
        totalBytes,
        bytesReceived: clamp(bytesReceived, 0, totalBytes || bytesReceived),
        progress: completeState
            ? 1
            : clamp(raw.progress !== undefined ? fraction(raw.progress) : computedProgress, 0, 1),
        totalChunks,
        completedChunks: clamp(completedChunks, 0, totalChunks || completedChunks),
        availableChunks: clamp(availableChunks, 0, totalChunks || availableChunks),
        completedRanges: normalizeRanges(
            raw.completedRanges || raw.receivedRanges || chunks.completedRanges || chunks.receivedRanges),
        availableRanges: normalizeRanges(raw.availableRanges || chunks.availableRanges),
        completedBitmap: raw.chunkBitmap || raw.completedBitmap || chunks.bitmap || chunks.completedBitmap || null,
        availableBitmap: raw.availableBitmap || chunks.availableBitmap || null,
        rate: firstNumber(raw.rate, raw.downloadRate, raw.bytesPerSecond, raw.speed),
        eta: firstNumber(raw.eta, raw.etaSeconds, raw.remainingSeconds, -1),
        provider: raw.provider || raw.providerName || raw.providerPublicKey
            || raw.fromPeerId || manifest.owner || null,
        providers,
        activeProviderCount: Math.max(0, Math.floor(asCount(
            raw.activeProviderCount ?? raw.activeProviders))),
        contributorCount: Math.max(providers.length, Math.floor(asCount(
            raw.contributorCount ?? raw.contributors))),
        error: raw.error?.message || raw.error || raw.reason || null,
        chunkSize: firstNumber(raw.chunkSize, chunks.size)
    };
}

function normalizeUsage(raw = {}) {
    const rates = raw.rates || raw.rate || raw.current || {};
    const session = raw.session || raw.sessionTotals || {};
    const lifetime = raw.lifetime || raw.lifetimeTotals || raw.totals || {};
    const storage = raw.storage || raw.disk || {};
    const space = raw.currentSpace || raw.space || {};
    return {
        uploadRate: firstNumber(raw.uploadRate, raw.uploadBytesPerSecond, rates.upload, rates.up),
        downloadRate: firstNumber(raw.downloadRate, raw.downloadBytesPerSecond, rates.download, rates.down),
        sessionUploaded: firstNumber(raw.sessionUploaded, session.uploaded, session.upload),
        sessionDownloaded: firstNumber(raw.sessionDownloaded, session.downloaded, session.download),
        sessionWireUploaded: firstNumber(raw.sessionWireUploaded, session.wireUploaded,
            session.uploaded, session.upload),
        sessionWireDownloaded: firstNumber(raw.sessionWireDownloaded, session.wireDownloaded,
            session.downloaded, session.download),
        lifetimeUploaded: firstNumber(raw.lifetimeUploaded, lifetime.uploaded, lifetime.upload),
        lifetimeDownloaded: firstNumber(raw.lifetimeDownloaded, lifetime.downloaded, lifetime.download),
        lifetimeWireUploaded: firstNumber(raw.lifetimeWireUploaded, lifetime.wireUploaded,
            lifetime.uploaded, lifetime.upload),
        lifetimeWireDownloaded: firstNumber(raw.lifetimeWireDownloaded, lifetime.wireDownloaded,
            lifetime.downloaded, lifetime.download),
        ownedBytes: firstNumber(raw.ownedBytes, storage.owned, storage.ownedBytes),
        remoteBytes: firstNumber(raw.remoteBytes, storage.remote, storage.remoteBytes,
            storage.cache, storage.cacheBytes),
        partialBytes: firstNumber(raw.partialBytes, storage.partial, storage.partialBytes),
        referencedBytes: firstNumber(raw.referencedBytes, raw.referencedLogicalBytes,
            storage.referenced, storage.referencedBytes, storage.referencedLogicalBytes,
            storage.references?.bytes),
        referencedCount: firstNumber(raw.referencedCount, raw.referenceCount,
            storage.referencedCount, storage.referenceCount, storage.references?.count),
        brokenReferenceCount: firstNumber(raw.brokenReferenceCount, raw.brokenReferences,
            storage.brokenReferenceCount, storage.brokenReferences,
            storage.references?.broken, storage.references?.brokenCount),
        totalStorage: firstNumber(raw.totalStorage, storage.total, storage.totalBytes,
            firstNumber(raw.ownedBytes, storage.owned, storage.ownedBytes)
            + firstNumber(raw.remoteBytes, storage.remote, storage.remoteBytes)
            + firstNumber(raw.partialBytes, storage.partial, storage.partialBytes)),
        storageCap: firstNumber(raw.storageCap, storage.cap, storage.capBytes,
            storage.remoteCap, storage.remoteCapBytes),
        spaceLogical: firstNumber(raw.spaceLogical, space.logical, space.logicalBytes),
        spaceUnique: firstNumber(raw.spaceUnique, space.unique, space.uniqueBytes),
        spaceFiles: firstNumber(raw.spaceFiles, space.files, space.fileCount)
    };
}

function normalizePolicy(raw = {}) {
    return {
        raw,
        autoDownload: raw.autoDownload || raw.mode || raw.autoDownloadMode
            || DEFAULT_FILE_DATA_POLICY.autoDownload,
        smallFileThreshold: firstNumber(raw.autoDownloadMaxBytes, raw.smallFileThreshold,
            raw.smallFileThresholdBytes, 25 * MIB),
        remoteCacheCap: firstNumber(raw.remoteCacheCapBytes, raw.remoteCacheCap,
            raw.storageCap, raw.maxRemoteCacheBytes, 5 * GIB),
        cleanupAfterDays: firstNumber(raw.cleanupAfterDays, raw.maxUnusedDays, 30),
        modelPreviewMaxBytes: firstNumber(
            raw.modelPreviewMaxBytes, PREVIEW_DEFAULTS.modelPreviewMaxBytes),
        modelPreviewMaxVertices: firstNumber(
            raw.modelPreviewMaxVertices, PREVIEW_DEFAULTS.modelPreviewMaxVertices),
        imagePreviewMaxBytes: firstNumber(
            raw.imagePreviewMaxBytes, PREVIEW_DEFAULTS.imagePreviewMaxBytes),
        imagePreviewMaxDimension: firstNumber(
            raw.imagePreviewMaxDimension, PREVIEW_DEFAULTS.imagePreviewMaxDimension),
        animatedImagePreviewMaxDimension: firstNumber(
            raw.animatedImagePreviewMaxDimension,
            PREVIEW_DEFAULTS.animatedImagePreviewMaxDimension),
        referenceLargeLocalFiles: raw.referenceLargeLocalFiles === true,
        localReferenceThresholdBytes: firstNumber(
            raw.localReferenceThresholdBytes,
            GIB)
    };
}

function numberInput({ min = 0, max, step = '1' } = {}) {
    const input = document.createElement('input');
    input.type = 'number';
    input.min = String(min);
    if (max !== undefined) input.max = String(max);
    input.step = String(step);
    input.className = 'file-data-input';
    input.addEventListener('keydown', (event) => event.stopPropagation());
    return input;
}

function mibValue(bytes) {
    return String(Math.round((bytes / MIB) * 100) / 100);
}

/**
 * Resolves once nothing is being pressed and that press's click has landed.
 *
 * A field reports its change on the press that leaves it, before the release.
 * A window opened at that moment can cover the tab being pressed, and the tab
 * then never gets its click.
 */
function afterPress() {
    const view = globalThis.window;
    if (!view?.addEventListener || !document.querySelector(':active')) return Promise.resolve();
    return new Promise((resolve) => {
        const events = ['pointerup', 'mouseup', 'pointercancel', 'keyup', 'blur'];
        const done = () => {
            for (const event of events) view.removeEventListener(event, done, true);
            setTimeout(resolve, 0);
        };
        for (const event of events) view.addEventListener(event, done, true);
    });
}

/**
 * Save each file-policy field as soon as the user leaves it, like the rest of
 * Settings. Leaving includes switching tabs and closing the deck: disposing
 * commits whatever is still in a field.
 *
 * A field is { input, key, label, read(), show(value), approve? }. `read`
 * returns the stored form, or null when the entry cannot be used, in which
 * case the saved value comes back and the user is told. `approve(next,
 * current)` may ask first; the cap is then enforced on approval. `scope` lists
 * the rules that question described: if one changes before the write, the old
 * answer no longer counts and the question is asked again.
 */
function createPolicyAutosave(grid, { fields, status, notify, savedMessage = 'Saved.' }) {
    const edited = new Set();
    let pending = 0;
    let disposed = false;
    let tail = Promise.resolve();

    const say = (message, { error = false, important = false } = {}) => {
        status.textContent = message;
        status.classList.toggle('error', error);
        // Nobody can read the pane's own message once it is gone.
        if (disposed && (error || important)) notify?.(message);
    };
    const policyApi = () => {
        const api = filesApi(grid);
        if (typeof api?.getDownloadCachePolicy !== 'function'
            || typeof api?.setDownloadCachePolicy !== 'function') {
            throw new Error('The file service is not ready, so this change was not saved.');
        }
        return api;
    };
    // One write at a time: each one merges into the policy the last one left.
    const enqueue = (task) => {
        pending++;
        tail = tail.then(task)
            .catch((error) => say(error?.message || 'Could not save this change.', { error: true }))
            .finally(() => { pending--; });
        return tail;
    };
    const show = (field, value) => {
        if (!edited.has(field) && value !== undefined) field.show(value);
    };

    const restoreSaved = async (field) => {
        const read = filesApi(grid)?.getDownloadCachePolicy;
        if (typeof read === 'function') show(field, (await read())?.[field.key]);
    };
    // `isApproved` runs inside the queue, after every earlier write has landed.
    const store = (field, next, { enforceCap = false, isApproved = null } = {}) => enqueue(async () => {
        try {
            const api = policyApi();
            const current = await api.getDownloadCachePolicy() || {};
            if (isApproved && !isApproved(api, current)) return;
            if (next !== current[field.key]) {
                await api.setDownloadCachePolicy({ ...current, [field.key]: next }, { enforceCap });
                say(savedMessage);
            }
            show(field, next);
        } catch (error) {
            // Never leave a value on screen that was not stored.
            await restoreSaved(field);
            throw error;
        }
    });
    // Asking happens outside the write queue, so an unanswered question never
    // holds up another field.
    const ask = async (field, next) => {
        pending++;
        try {
            await afterPress();
            // The question outlives the pane on purpose: leaving the tab is what
            // commits the field, so it often opens just as the pane goes away.
            for (;;) {
                const api = policyApi();
                const current = await api.getDownloadCachePolicy() || {};
                if (next === current[field.key]) {
                    show(field, next);
                    return;
                }
                const answer = await field.approve(next, current);
                // An answer belongs to the file service that was asked about.
                if (!answer || filesApi(grid) !== api) break;
                let stale = false;
                await store(field, next, {
                    enforceCap: answer === 'enforce',
                    isApproved: (live, latest) => {
                        stale = live !== api || [field.key, ...field.scope]
                            .some((key) => latest[key] !== current[key]);
                        return !stale;
                    }
                });
                if (!stale) return;
            }
            await restoreSaved(field);
            say(`${field.label} was not changed.`, { important: true });
        } catch (error) {
            say(error?.message || 'Could not save this change.', { error: true });
        } finally {
            pending--;
        }
    };
    const commit = (field) => {
        if (!edited.delete(field)) return;
        const next = field.read();
        if (next === null) {
            void enqueue(async () => {
                await restoreSaved(field);
                say(`${field.label} needs a number, so the saved value was kept.`, { important: true });
            });
        } else if (field.approve) void ask(field, next);
        else void store(field, next);
    };

    for (const field of fields) {
        field.input.addEventListener('input', () => edited.add(field));
        field.input.addEventListener('change', () => {
            edited.add(field);
            commit(field);
        });
    }

    return {
        /** True while a poll must leave the fields alone. */
        busy: () => edited.size > 0 || pending > 0,
        idle: () => tail,
        /** Store several values at once, replacing anything being typed. */
        write: (patch) => {
            const replaced = fields.filter((field) => field.key in patch);
            // Only what was typed before the request is replaced. An edit made
            // while this write is still running is newer and stays.
            for (const field of replaced) edited.delete(field);
            return enqueue(async () => {
                try {
                    const api = policyApi();
                    const current = await api.getDownloadCachePolicy() || {};
                    await api.setDownloadCachePolicy({ ...current, ...patch }, { enforceCap: false });
                    for (const field of replaced) show(field, patch[field.key]);
                    say(savedMessage);
                } catch (error) {
                    for (const field of replaced) await restoreSaved(field);
                    throw error;
                }
            });
        },
        dispose: () => {
            if (disposed) return;
            disposed = true;
            for (const field of [...edited]) commit(field);
        }
    };
}

/** A number field's stored form: scaled, clamped, or null when it is blank. */
function policyNumber(input, { unit = 1, min = 0, max = Infinity, round = false } = {}) {
    const text = String(input.value).trim();
    const number = Number(text);
    if (!text || !Number.isFinite(number)) return null;
    const value = clamp(number, min, max) * unit;
    return round || unit !== 1 ? Math.round(value) : value;
}

export function createGraphicsResourcePane(grid, notify) {
    ensureFileDataStyles();
    const pane = document.createElement('div');
    pane.className = 'file-data-manager-pane';
    pane._grid = grid;

    const models = document.createElement('section');
    models.className = 'file-data-section';
    models.innerHTML = '<h3>In-world 3D models and Gaussian splats</h3>';
    const modelLimit = numberInput({ max: MAX_PREVIEW_MIB });
    const modelVertices = numberInput({ max: MAX_PREVIEW_VERTICES, step: '100000' });
    models.append(
        field('Preview limit (MiB)', modelLimit,
            `3D assets with source files above this size stay as lightweight placeholders; 0 disables automatic previews. Raising the limit can use several times more renderer and GPU memory. Maximum ${MAX_PREVIEW_MIB.toLocaleString()} MiB (5 GiB).`),
        field('Geometry budget (vertices / splats)', modelVertices,
            `Parsed assets above this vertex or splat count are dropped even when the file itself fits the size limit; 0 disables automatic previews. Default ${PREVIEW_DEFAULTS.modelPreviewMaxVertices.toLocaleString()}, maximum ${MAX_PREVIEW_VERTICES.toLocaleString()}. Model components use the same budget.`));

    const images = document.createElement('section');
    images.className = 'file-data-section';
    images.innerHTML = '<h3>Images and textures</h3>';
    const imageLimit = numberInput({ max: MAX_PREVIEW_MIB });
    const imageDimension = numberInput({ min: MIN_PREVIEW_DIMENSION, max: MAX_PREVIEW_DIMENSION });
    const animatedDimension = numberInput({
        min: MIN_PREVIEW_DIMENSION,
        max: MAX_PREVIEW_DIMENSION
    });
    images.append(
        field('Preview limit (MiB)', imageLimit,
            `Image files above this size render as a plain frame instead of the picture; 0 disables automatic image previews. Maximum ${MAX_PREVIEW_MIB.toLocaleString()} MiB (5 GiB).`),
        field('Texture size (px)', imageDimension,
            `Longest edge a still image is resampled to before upload. Default ${PREVIEW_DEFAULTS.imagePreviewMaxDimension}; each doubling costs about four times the GPU memory. Your graphics driver's own maximum still applies.`),
        field('Animated texture size (px)', animatedDimension,
            `Same ceiling for GIF, APNG, and animated WebP, which re-upload their texture every frame. Default ${PREVIEW_DEFAULTS.animatedImagePreviewMaxDimension}.`));

    const actions = document.createElement('div');
    actions.className = 'file-data-actions';
    const status = document.createElement('div');
    status.className = 'file-data-message';
    status.setAttribute('role', 'status');
    const showMib = (input) => (value) => { input.value = mibValue(value); };
    const showCount = (input) => (value) => { input.value = String(Math.round(value)); };
    const dimension = { min: MIN_PREVIEW_DIMENSION, max: MAX_PREVIEW_DIMENSION, round: true };
    const autosave = createPolicyAutosave(grid, {
        status,
        notify,
        savedMessage: 'Saved. Existing file objects are being refreshed.',
        fields: [
            { input: modelLimit, key: 'modelPreviewMaxBytes', label: 'Model preview limit',
                read: () => policyNumber(modelLimit, { unit: MIB, max: MAX_PREVIEW_MIB }),
                show: showMib(modelLimit) },
            { input: modelVertices, key: 'modelPreviewMaxVertices', label: 'Geometry budget',
                read: () => policyNumber(modelVertices, { max: MAX_PREVIEW_VERTICES, round: true }),
                show: showCount(modelVertices) },
            { input: imageLimit, key: 'imagePreviewMaxBytes', label: 'Image preview limit',
                read: () => policyNumber(imageLimit, { unit: MIB, max: MAX_PREVIEW_MIB }),
                show: showMib(imageLimit) },
            { input: imageDimension, key: 'imagePreviewMaxDimension', label: 'Texture size',
                read: () => policyNumber(imageDimension, dimension),
                show: showCount(imageDimension) },
            { input: animatedDimension, key: 'animatedImagePreviewMaxDimension', label: 'Animated texture size',
                read: () => policyNumber(animatedDimension, dimension),
                show: showCount(animatedDimension) }
        ]
    });
    const restore = button('Restore defaults',
        'Go back to Grid’s built-in preview budgets', () => autosave.write({ ...PREVIEW_DEFAULTS }));
    actions.append(restore);
    pane.append(models, images, actions, status);
    pane._dispose = () => {
        autosave.dispose();
        pane._disposeFileDataView?.();
    };

    startPolling(pane, async () => {
        const api = filesApi(grid);
        const supported = typeof api?.getDownloadCachePolicy === 'function'
            && typeof api?.setDownloadCachePolicy === 'function';
        restore.disabled = !supported;
        if (autosave.busy()) return;
        if (!supported) {
            status.textContent = 'Preview settings will be available when the file service is ready.';
            return;
        }
        const policy = normalizePolicy(await api.getDownloadCachePolicy() || {});
        if (!pane.isConnected || autosave.busy()) return;
        modelLimit.value = mibValue(policy.modelPreviewMaxBytes);
        modelVertices.value = String(Math.round(policy.modelPreviewMaxVertices));
        imageLimit.value = mibValue(policy.imagePreviewMaxBytes);
        imageDimension.value = String(Math.round(policy.imagePreviewMaxDimension));
        animatedDimension.value = String(Math.round(policy.animatedImagePreviewMaxDimension));
    }, 1500);

    return pane;
}

function normalizeLocalStorageStatus(raw, locallyAvailable = false) {
    const value = typeof raw === 'string' ? { storageKind: raw } : (raw || {});
    const kind = String(
        value.storageKind || value.kind || value.mode || value.storageMode || ''
    ).toLowerCase();
    const status = String(value.status || value.state || '').toLowerCase();
    const referenced = value.referenced === true || value.isReference === true ||
        ['reference', 'referenced', 'external', 'original'].includes(kind);
    const broken = referenced && (
        value.broken === true || value.stale === true || value.available === false ||
        value.exists === false || value.valid === false ||
        ['broken', 'missing', 'stale', 'changed', 'unavailable'].includes(status)
    );

    let label = locallyAvailable ? 'Available locally' : 'Not stored locally';
    if (referenced) label = broken ? 'Referenced original (unavailable)' : 'Referenced original';
    else if (['blob', 'copy', 'stored', 'managed', 'owned'].includes(kind)) {
        label = 'Grid-managed copy';
    } else if (kind === 'partial') {
        label = 'Partial remote cache';
    }

    const available = !broken && (
        locallyAvailable || value.available === true || value.exists === true ||
        ['blob', 'copy', 'stored', 'managed', 'owned', 'memory'].includes(kind) ||
        (referenced && value.available !== false)
    );
    return { referenced, broken, available, label };
}

function transferLabel(snapshot) {
    return TRANSFER_LABELS[snapshot.state] || snapshot.state || 'Unknown';
}

function isAvailable(snapshot) {
    return ['available', 'complete', 'completed', 'local'].includes(snapshot.state);
}

function startPolling(root, update, interval = POLL_INTERVAL_MS) {
    let stopped = false;
    let wasConnected = false;
    let generation = 0;
    const grid = root._grid;
    const schedule = grid?.ctx?.setTimeout
        ? grid.ctx.setTimeout.bind(grid.ctx)
        : setTimeout;

    const tick = async () => {
        if (stopped || grid?.ctx?.disposed) return;
        if (root.isConnected) wasConnected = true;
        else if (wasConnected) return;
        const current = ++generation;
        try {
            await update(current);
        } catch (error) {
            if (current === generation && root.isConnected) {
                const message = root.querySelector?.('.file-data-message');
                if (message) {
                    message.textContent = error?.message || 'Data is temporarily unavailable.';
                    message.classList.add('error');
                }
                root.dispatchEvent(new CustomEvent('file-data-error', { detail: error }));
            }
        }
        if (!stopped && (!wasConnected || root.isConnected)) schedule(tick, interval);
    };

    queueMicrotask(tick);
    root._disposeFileDataView = () => {
        stopped = true;
        generation++;
    };
    return root._disposeFileDataView;
}

function button(label, title, action, { primary = false, danger = false } = {}) {
    const el = document.createElement('button');
    el.type = 'button';
    el.className = 'file-data-btn';
    if (primary) el.classList.add('primary');
    if (danger) el.classList.add('danger');
    el.textContent = label;
    el.title = title || label;
    el.addEventListener('click', action);
    return el;
}

function metric(label, value = '—', hint = '') {
    const card = document.createElement('div');
    card.className = 'file-data-metric';
    const labelEl = document.createElement('div');
    labelEl.className = 'file-data-metric-label';
    labelEl.textContent = label;
    const valueEl = document.createElement('div');
    valueEl.className = 'file-data-metric-value';
    valueEl.textContent = value;
    card.append(labelEl, valueEl);
    if (hint) {
        const hintEl = document.createElement('div');
        hintEl.className = 'file-data-metric-hint';
        hintEl.textContent = hint;
        card.appendChild(hintEl);
        card._hint = hintEl;
    }
    card._value = valueEl;
    return card;
}

function progressBar() {
    const track = document.createElement('div');
    track.className = 'file-data-progress';
    track.setAttribute('role', 'progressbar');
    track.setAttribute('aria-valuemin', '0');
    track.setAttribute('aria-valuemax', '100');
    track.setAttribute('aria-valuenow', '0');
    track.setAttribute('aria-label', 'File transfer progress');
    const fill = document.createElement('div');
    fill.className = 'file-data-progress-fill';
    track.appendChild(fill);
    track._fill = fill;
    return track;
}

function setProgress(track, value) {
    const percent = Math.round(clamp(value, 0, 1) * 1000) / 10;
    track._fill.style.width = `${percent}%`;
    track.setAttribute('aria-valuenow', String(percent));
}

function bitmapValue(bitmap, index) {
    if (!bitmap) return 0;
    if (typeof bitmap === 'string') {
        if (/^[01]+$/.test(bitmap)) return bitmap[index] === '1' ? 1 : 0;
        return 0;
    }
    if (Array.isArray(bitmap) || ArrayBuffer.isView(bitmap)) {
        const value = bitmap[index];
        return value === true || Number(value) > 0 ? 1 : 0;
    }
    return 0;
}

function rangeCoverage(ranges, start, end) {
    if (!ranges?.length || end <= start) return 0;
    // Jump to the first range that could overlap this bin. A highly
    // fragmented multi-million-chunk transfer must not rescan every prior
    // range for each of the fixed canvas bins.
    let low = 0;
    let high = ranges.length;
    while (low < high) {
        const middle = (low + high) >> 1;
        if (ranges[middle][1] + 1 <= start) low = middle + 1;
        else high = middle;
    }
    let covered = 0;
    for (let index = low; index < ranges.length; index++) {
        const [rangeStart, rangeEndRaw] = ranges[index];
        // Ranges are inclusive in persisted transfer metadata.
        const rangeEnd = rangeEndRaw + 1;
        if (rangeStart >= end) break;
        covered += Math.max(0, Math.min(end, rangeEnd) - Math.max(start, rangeStart));
    }
    return clamp(covered / (end - start), 0, 1);
}

function sampledBitmapCoverage(bitmap, start, end) {
    if (!bitmap || end <= start) return 0;
    const count = Math.min(32, Math.max(1, end - start));
    let set = 0;
    for (let sample = 0; sample < count; sample++) {
        const index = Math.min(end - 1, Math.floor(start + ((sample + 0.5) / count) * (end - start)));
        set += bitmapValue(bitmap, index);
    }
    return set / count;
}

function binCoverage(snapshot, kind, start, end) {
    const ranges = kind === 'complete' ? snapshot.completedRanges : snapshot.availableRanges;
    if (ranges.length) return rangeCoverage(ranges, start, end);
    const bitmap = kind === 'complete' ? snapshot.completedBitmap : snapshot.availableBitmap;
    if (bitmap) return sampledBitmapCoverage(bitmap, start, end);
    const count = kind === 'complete' ? snapshot.completedChunks : snapshot.availableChunks;
    // Count-only snapshots do not identify holes; show a continuous estimate.
    return clamp((count - start) / Math.max(1, end - start), 0, 1);
}

export function drawChunkMap(canvas, snapshot) {
    const width = canvas.width || 512;
    const height = canvas.height || 36;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = '#171923';
    ctx.fillRect(0, 0, width, height);

    const total = Math.max(0, snapshot.totalChunks || 0);
    if (!total) {
        ctx.fillStyle = 'rgba(255,255,255,0.35)';
        ctx.font = '11px system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(snapshot.totalBytes ? 'Waiting for chunk metadata' : 'No chunk data', width / 2, height / 2);
        return;
    }

    const bins = Math.min(CHUNK_MAP_BINS, total);
    const binWidth = width / bins;
    for (let bin = 0; bin < bins; bin++) {
        const start = Math.floor((bin / bins) * total);
        const end = Math.max(start + 1, Math.ceil(((bin + 1) / bins) * total));
        const available = binCoverage(snapshot, 'available', start, end);
        const complete = binCoverage(snapshot, 'complete', start, end);
        const x = Math.floor(bin * binWidth);
        const nextX = Math.ceil((bin + 1) * binWidth);
        if (available > 0) {
            ctx.fillStyle = `rgba(34,211,238,${0.18 + available * 0.58})`;
            ctx.fillRect(x, 0, Math.max(1, nextX - x), height);
        }
        if (complete > 0) {
            ctx.fillStyle = `rgba(129,140,248,${0.28 + complete * 0.72})`;
            ctx.fillRect(x, 0, Math.max(1, nextX - x), height);
        }
    }

    ctx.strokeStyle = 'rgba(255,255,255,0.12)';
    ctx.strokeRect(0.5, 0.5, width - 1, height - 1);
}

function buildChunkCanvas({ compact = false } = {}) {
    const canvas = document.createElement('canvas');
    canvas.className = 'file-data-chunks';
    canvas.width = compact ? 256 : 512;
    canvas.height = compact ? 16 : 36;
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', 'File chunk availability map');
    canvas.addEventListener('mousemove', (event) => {
        const snapshot = canvas._snapshot;
        if (!snapshot?.totalChunks) return;
        const rect = canvas.getBoundingClientRect();
        const ratio = clamp((event.clientX - rect.left) / Math.max(1, rect.width), 0, 0.999999);
        const bins = Math.min(CHUNK_MAP_BINS, snapshot.totalChunks);
        const bin = Math.floor(ratio * bins);
        const start = Math.floor((bin / bins) * snapshot.totalChunks);
        const end = Math.max(start, Math.ceil(((bin + 1) / bins) * snapshot.totalChunks) - 1);
        const complete = Math.round(binCoverage(snapshot, 'complete', start, end + 1) * 100);
        const available = Math.round(binCoverage(snapshot, 'available', start, end + 1) * 100);
        canvas.title = `Chunks ${start.toLocaleString()}–${end.toLocaleString()}: ${complete}% downloaded, ${available}% available`;
    });
    return canvas;
}

async function invokeTransfer(grid, method, entityId, manifest, options) {
    const api = filesApi(grid);
    const fn = api?.[method];
    if (typeof fn !== 'function') throw new Error(`${method} is not available yet`);
    let result;
    if (method === 'requestTransfer') {
        result = await fn(entityId, manifest?.owner || manifest?.provider || null, {
            ...(options || {}),
            manifest
        });
    } else {
        result = await fn(entityId);
    }
    if (result === false || result?.ok === false) {
        throw new Error(result?.message || result?.reason || `${method} could not be completed`);
    }
    return result;
}

function rebuildTransferActions(container, grid, entityId, manifest, snapshot, onStatus) {
    container.replaceChildren();
    const api = filesApi(grid);
    const active = ['preparing', 'queued', 'requesting', 'downloading', 'transferring', 'verifying'].includes(snapshot.state);
    const pausable = snapshot.state === 'downloading';
    const paused = snapshot.state === 'paused' || snapshot.state === 'ready';
    const run = (method, status, options) => async () => {
        onStatus(status, false);
        for (const child of container.children) child.disabled = true;
        try {
            await invokeTransfer(grid, method, entityId, manifest, options);
            onStatus('', false);
        } catch (error) {
            onStatus(error?.message || String(error), true);
            for (const child of container.children) child.disabled = false;
        }
    };

    if (!isAvailable(snapshot) && !active && !paused) {
        const download = button(snapshot.state === 'failed' ? 'Retry' : 'Download',
            'Start or resume this peer-to-peer download', run('requestTransfer', 'Starting download…'),
            { primary: true });
        download.disabled = typeof api?.requestTransfer !== 'function';
        container.appendChild(download);
    }
    if (pausable) {
        const pause = button('Pause', 'Keep the partial data and pause the transfer',
            run('pauseTransfer', 'Pausing…'));
        pause.disabled = typeof api?.pauseTransfer !== 'function';
        container.appendChild(pause);
    }
    if (paused) {
        const resume = button(snapshot.state === 'ready' ? 'Finish' : 'Resume',
            snapshot.state === 'ready' ? 'Verify the completed file and make it available' : 'Continue downloading missing chunks',
            run('resumeTransfer', 'Resuming…'), { primary: true });
        resume.disabled = typeof api?.resumeTransfer !== 'function';
        container.appendChild(resume);
    }
    if (active || paused || snapshot.state === 'failed') {
        const cancel = button('Cancel', 'Stop downloading and discard transfer state',
            run('cancelTransfer', 'Cancelling…'), { danger: true });
        cancel.disabled = typeof api?.cancelTransfer !== 'function';
        container.appendChild(cancel);
    }
}

function manifestForEntity(entity) {
    const data = entity?.data || {};
    return {
        id: entity?.id || data.id,
        name: data.name || 'File',
        size: firstNumber(data.size),
        hash: data.hash || null,
        mimeType: data.mimeType || data.type || null,
        owner: data.owner || null,
        state: data.state || 'remote'
    };
}

/**
 * Shared file-only Properties pane. Transfer state is intentionally read
 * through core.files on every refresh; nothing here is written to entity.data.
 *
 * `transferActions: false` reports state without offering to start, pause, or
 * cancel a transfer. Views over an identity that no peer can serve — a local
 * storage catalog row, which names bytes rather than an owned file — must opt
 * out: a download requested for one cannot resolve a provider, and it would
 * register a failed transfer against a hash that real file entities share.
 */
export function createFileDataView(grid, entityOrId, { transferActions = true } = {}) {
    ensureFileDataStyles();
    const entityId = typeof entityOrId === 'string' ? entityOrId : entityOrId?.id;
    const root = document.createElement('div');
    root.className = 'file-data-view';
    root._grid = grid;

    const heading = document.createElement('div');
    heading.className = 'file-data-heading';
    const title = document.createElement('strong');
    const state = document.createElement('span');
    state.className = 'file-data-state';
    heading.append(title, state);

    const progress = progressBar();
    const progressText = document.createElement('div');
    progressText.className = 'file-data-progress-text';

    const canvas = buildChunkCanvas();
    const chunkSummary = document.createElement('div');
    chunkSummary.className = 'file-data-chunk-summary';

    const details = document.createElement('div');
    details.className = 'file-data-details';
    const detailValues = new Map();
    for (const label of ['Size', 'Type', 'Storage', 'Provider', 'Rate', 'ETA', 'SHA-256']) {
        const row = document.createElement('div');
        row.className = 'file-data-detail-row';
        const labelEl = document.createElement('span');
        labelEl.textContent = label;
        const value = document.createElement('span');
        row.append(labelEl, value);
        details.appendChild(row);
        detailValues.set(label, value);
    }

    const actions = document.createElement('div');
    actions.className = 'file-data-actions';
    const message = document.createElement('div');
    message.className = 'file-data-message';
    const onStatus = (text, error, { automatic = false } = {}) => {
        message.textContent = text;
        message.classList.toggle('error', !!error);
        if (automatic) message.dataset.automatic = 'true';
        else delete message.dataset.automatic;
    };

    root.append(heading, progress, progressText, canvas, chunkSummary, details, actions, message);

    let lastActionState = '';
    startPolling(root, async (generation) => {
        const entity = grid.modules.get('core.entities')?.api?.get?.(entityId)
            || (typeof entityOrId === 'object' ? entityOrId : null);
        const manifest = manifestForEntity(entity);
        title.textContent = manifest.name;

        const api = filesApi(grid);
        let raw = null;
        if (typeof api?.getTransferSnapshot === 'function') {
            raw = await api.getTransferSnapshot(entityId, manifest);
        }
        let rawStorageStatus = null;
        if (manifest.hash && typeof api?.getLocalStorageStatus === 'function') {
            rawStorageStatus = await api.getLocalStorageStatus(manifest.hash);
        }
        if (!root.isConnected || generation === undefined) return;
        let snapshot = normalizeTransfer(raw || {}, manifest);
        const storageStatus = normalizeLocalStorageStatus(
            rawStorageStatus,
            isAvailable(snapshot));
        if (!raw && storageStatus.available && !isAvailable(snapshot)) {
            snapshot = normalizeTransfer({ state: 'local' }, manifest);
        }
        state.textContent = transferLabel(snapshot);
        state.dataset.state = snapshot.state;
        setProgress(progress, isAvailable(snapshot) ? 1 : snapshot.progress);
        const percent = isAvailable(snapshot) ? 100 : Math.round(snapshot.progress * 1000) / 10;
        progressText.textContent = snapshot.totalBytes
            ? `${formatDataBytes(snapshot.bytesReceived)} of ${formatDataBytes(snapshot.totalBytes)} · ${percent}%`
            : `${percent}%`;

        canvas._snapshot = snapshot;
        drawChunkMap(canvas, snapshot);
        chunkSummary.textContent = snapshot.totalChunks
            ? `${snapshot.completedChunks.toLocaleString()} / ${snapshot.totalChunks.toLocaleString()} chunks downloaded` +
                (snapshot.availableChunks > snapshot.completedChunks
                    ? ` · ${snapshot.availableChunks.toLocaleString()} available from peers`
                    : '')
            : 'Chunk layout will appear when a provider responds.';

        detailValues.get('Size').textContent = formatDataBytes(snapshot.totalBytes || manifest.size);
        detailValues.get('Type').textContent = manifest.mimeType || 'Unknown';
        detailValues.get('Storage').textContent = typeof api?.getLocalStorageStatus === 'function'
            ? storageStatus.label
            : (isAvailable(snapshot) ? 'Available locally' : 'Not stored locally');
        detailValues.get('Provider').textContent = snapshot.activeProviderCount > 1
            ? `${snapshot.activeProviderCount} active peers`
            : (snapshot.contributorCount > 1
                ? `${snapshot.contributorCount} contributing peers`
                : (snapshot.provider ? String(snapshot.provider).slice(0, 24) : '—'));
        detailValues.get('Rate').textContent = snapshot.rate ? formatRate(snapshot.rate) : '—';
        detailValues.get('ETA').textContent = snapshot.eta >= 0 ? formatDuration(snapshot.eta) : '—';
        detailValues.get('SHA-256').textContent = manifest.hash || '—';
        detailValues.get('SHA-256').title = manifest.hash || '';

        const actionState = `${snapshot.state}:${!!api?.requestTransfer}:${!!api?.pauseTransfer}:` +
            `${!!api?.resumeTransfer}:${!!api?.cancelTransfer}`;
        if (transferActions && actionState !== lastActionState) {
            lastActionState = actionState;
            rebuildTransferActions(actions, grid, entityId, manifest, snapshot, onStatus);
        }
        if (snapshot.error) {
            onStatus(snapshot.error, true, { automatic: true });
        } else if (storageStatus.broken) {
            onStatus(
                'The referenced original is missing or changed. Use Cyberdeck → Data → Find missing files to reconnect an exact copy before opening or sharing it.',
                true,
                { automatic: true });
        } else if (!api) {
            onStatus(
                'File services are still loading. This view will reconnect automatically.',
                false,
                { automatic: true });
        } else if (message.dataset.automatic === 'true') {
            onStatus('', false, { automatic: true });
        }
    });

    return root;
}

function createOverviewPane(grid) {
    const pane = document.createElement('div');
    pane.className = 'file-data-manager-pane';
    pane._grid = grid;

    const live = document.createElement('section');
    live.className = 'file-data-section';
    live.innerHTML = '<h3>Live traffic</h3>';
    const liveGrid = document.createElement('div');
    liveGrid.className = 'file-data-metric-grid';
    const upload = metric('Upload', '—', 'Current rate');
    const download = metric('Download', '—', 'Current rate');
    const session = metric('This session', '—', 'Network upload / download');
    const lifetime = metric('Lifetime', '—', 'Network upload / download');
    liveGrid.append(upload, download, session, lifetime);
    live.appendChild(liveGrid);

    const storage = document.createElement('section');
    storage.className = 'file-data-section';
    storage.innerHTML = '<h3>Local storage</h3>';
    const storageGrid = document.createElement('div');
    storageGrid.className = 'file-data-metric-grid';
    const owned = metric('Owned files');
    const referenced = metric('Referenced originals', '—', 'Logical size · reference count · broken count');
    const remote = metric('Remote cache');
    const partial = metric('Partial files');
    const total = metric('Total on disk');
    storageGrid.append(owned, referenced, remote, partial, total);
    const recoveryActions = document.createElement('div');
    recoveryActions.className = 'file-data-actions';
    const findMissing = button(
        'Find missing files…',
        'Search a folder on this computer for exact matches to files Grid cannot currently open',
        () => {
            const opened = filesApi(grid)?.openMissingFileFinder?.();
            if (!opened) {
                grid.modules.get('core.ui')?.api?.showNotification?.(
                    'The missing-file finder is still loading', 2500);
            }
        },
        { primary: true }
    );
    recoveryActions.appendChild(findMissing);
    const recoveryHint = document.createElement('div');
    recoveryHint.className = 'file-data-message file-data-recovery-hint';
    recoveryHint.textContent = 'Reconnect moved originals or restore other missing bytes from a folder you choose.';
    storage.append(storageGrid, recoveryActions, recoveryHint);

    const space = document.createElement('section');
    space.className = 'file-data-section';
    space.innerHTML = '<h3>Current space</h3>';
    const spaceGrid = document.createElement('div');
    spaceGrid.className = 'file-data-metric-grid';
    const logical = metric('Logical size', '—', 'Every file reference');
    const unique = metric('Unique size', '—', 'Content deduplicated');
    const files = metric('Files', '—', 'Manifest count');
    spaceGrid.append(logical, unique, files);
    space.appendChild(spaceGrid);

    const status = document.createElement('div');
    status.className = 'file-data-message';
    pane.append(live, storage, space, status);

    startPolling(pane, async () => {
        const api = filesApi(grid);
        if (typeof api?.getDataUsageSnapshot !== 'function') {
            findMissing.disabled = typeof api?.openMissingFileFinder !== 'function';
            status.textContent = 'Usage metrics will appear when the file service is ready.';
            return;
        }
        findMissing.disabled = typeof api?.openMissingFileFinder !== 'function';
        const usage = normalizeUsage(await api.getDataUsageSnapshot() || {});
        if (!pane.isConnected) return;
        upload._value.textContent = formatRate(usage.uploadRate);
        download._value.textContent = formatRate(usage.downloadRate);
        session._value.textContent = `${formatDataBytes(usage.sessionWireUploaded)} / ${formatDataBytes(usage.sessionWireDownloaded)}`;
        session._hint.textContent = `Payload ${formatDataBytes(usage.sessionUploaded)} / ${formatDataBytes(usage.sessionDownloaded)}`;
        lifetime._value.textContent = `${formatDataBytes(usage.lifetimeWireUploaded)} / ${formatDataBytes(usage.lifetimeWireDownloaded)}`;
        lifetime._hint.textContent = `Payload ${formatDataBytes(usage.lifetimeUploaded)} / ${formatDataBytes(usage.lifetimeDownloaded)}`;
        owned._value.textContent = formatDataBytes(usage.ownedBytes);
        const referenceCount = Math.max(0, Math.round(usage.referencedCount));
        const brokenReferenceCount = Math.max(0, Math.round(usage.brokenReferenceCount));
        referenced._value.textContent = formatDataBytes(usage.referencedBytes);
        referenced._hint.textContent = `${referenceCount.toLocaleString()} reference${referenceCount === 1 ? '' : 's'} · ` +
            `${brokenReferenceCount.toLocaleString()} broken`;
        referenced.classList.toggle('has-error', brokenReferenceCount > 0);
        const remoteCacheBytes = usage.remoteBytes + usage.partialBytes;
        remote._value.textContent = usage.storageCap
            ? `${formatDataBytes(remoteCacheBytes)} / ${formatDataBytes(usage.storageCap)}`
            : formatDataBytes(remoteCacheBytes);
        partial._value.textContent = formatDataBytes(usage.partialBytes);
        total._value.textContent = formatDataBytes(usage.totalStorage);
        logical._value.textContent = formatDataBytes(usage.spaceLogical);
        unique._value.textContent = formatDataBytes(usage.spaceUnique);
        files._value.textContent = Math.round(usage.spaceFiles).toLocaleString();
        status.textContent = '';
    }, 1000);

    return pane;
}

function fallbackSpaceFiles(grid) {
    return (grid.modules.get('core.entities')?.api?.getAll?.() || [])
        .filter((entity) => entity?.type === 'core:file')
        .map((entity) => ({ entityId: entity.id, ...entity.data }));
}

export function normalizeSpaceFile(row = {}) {
    const manifest = row.manifest || row.data || row;
    return {
        raw: row,
        id: row.entityId || row.fileId || row.id || manifest.entityId || manifest.fileId || manifest.id,
        detailsId: row.detailsId || manifest.detailsId || null,
        name: row.name || manifest.name || 'Untitled file',
        size: firstNumber(row.size, manifest.size),
        owner: row.owner || manifest.owner || null,
        mimeType: row.mimeType || manifest.mimeType || manifest.type || null,
        hash: row.hash || manifest.hash || null,
        aliases: Array.isArray(row.aliases) ? row.aliases : [],
        instanceCount: Math.max(1, Math.round(firstNumber(row.instanceCount, 1))),
        state: row.state || row.status || manifest.state || 'remote',
        transfer: row.transfer || row.transferSnapshot || null
    };
}

function compactFileRow(grid, file, transfer) {
    const row = document.createElement('div');
    row.className = 'file-data-file-row';

    const main = document.createElement('div');
    main.className = 'file-data-file-main';
    const name = document.createElement('div');
    name.className = 'file-data-file-name';
    name.textContent = file.name;
    name.title = file.name;
    const meta = document.createElement('div');
    meta.className = 'file-data-file-meta';
    const uses = file.instanceCount > 1 ? ` · ${file.instanceCount} uses` : '';
    meta.textContent = `${formatDataBytes(file.size)} · ${transferLabel(transfer)}${uses}`;
    main.append(name, meta);

    const progress = document.createElement('div');
    progress.className = 'file-data-file-progress';
    const bar = progressBar();
    setProgress(bar, isAvailable(transfer) ? 1 : transfer.progress);
    const summary = document.createElement('span');
    summary.textContent = `${Math.round((isAvailable(transfer) ? 1 : transfer.progress) * 100)}%`;
    progress.append(bar, summary);

    const canvas = buildChunkCanvas({ compact: true });
    canvas._snapshot = transfer;
    drawChunkMap(canvas, transfer);

    const actions = document.createElement('div');
    actions.className = 'file-data-row-actions';
    const details = button('Details', 'Open this file’s Properties Data tab', () => {
        grid.modules.emit('file:show-data', { entityId: file.detailsId || file.id });
    });
    details.disabled = !grid.modules.get('core.entities')?.api
        ?.get?.(file.detailsId || file.id);
    actions.appendChild(details);
    if (!isAvailable(transfer) && ![
        'preparing', 'downloading', 'transferring', 'queued', 'verifying'
    ].includes(transfer.state)) {
        const download = button('Download', 'Download this file from its provider', async () => {
            try {
                await invokeTransfer(grid, 'requestTransfer', file.id, file);
            } catch (error) {
                grid.modules.get('core.ui')?.api?.showNotification?.(
                    error?.message || 'Download could not be started', 3500);
            }
        }, { primary: true });
        download.disabled = typeof filesApi(grid)?.requestTransfer !== 'function' || !file.id;
        actions.appendChild(download);
    }

    row.append(main, progress, canvas, actions);
    return row;
}

function createSpaceFilesPane(grid) {
    const pane = document.createElement('div');
    pane.className = 'file-data-manager-pane';
    pane._grid = grid;

    const toolbar = document.createElement('div');
    toolbar.className = 'file-data-toolbar';
    const search = document.createElement('input');
    search.type = 'search';
    search.placeholder = 'Search space files';
    search.className = 'file-data-input';
    search.addEventListener('keydown', (event) => event.stopPropagation());
    const sort = document.createElement('select');
    sort.className = 'file-data-select';
    sort.append(new Option('Name', 'name'), new Option('Largest first', 'size'),
        new Option('Download status', 'status'));
    toolbar.append(search, sort);

    const summary = document.createElement('div');
    summary.className = 'file-data-list-summary';
    const pager = document.createElement('div');
    pager.className = 'file-data-pager';
    const previousPage = button('Previous', 'Show the previous files', () => {
        currentPage = Math.max(0, currentPage - 1);
        lastSignature = '';
        void refresh();
    });
    const pageLabel = document.createElement('span');
    pageLabel.setAttribute('aria-live', 'polite');
    const nextPage = button('Next', 'Show the next files', () => {
        currentPage++;
        lastSignature = '';
        void refresh();
    });
    pager.append(previousPage, pageLabel, nextPage);
    const list = document.createElement('div');
    list.className = 'file-data-file-list';
    const status = document.createElement('div');
    status.className = 'file-data-message';
    pane.append(toolbar, summary, pager, list, status);

    let lastSignature = '';
    let cachedRows = [];
    let lastListAt = 0;
    let listedOnce = false;
    let currentPage = 0;
    const refresh = async () => {
        const api = filesApi(grid);
        const now = Date.now();
        // Listing probes persistent availability for every manifest. Keep it
        // substantially slower than transfer polling so a large space does
        // not generate a HEAD request per file every second.
        if (!listedOnce || now - lastListAt >= 5000) {
            let rawRows;
            if (typeof api?.listCurrentSpaceFiles === 'function') {
                rawRows = await api.listCurrentSpaceFiles();
            } else {
                rawRows = fallbackSpaceFiles(grid);
            }
            cachedRows = (Array.isArray(rawRows) ? rawRows : rawRows?.files || [])
                .map(normalizeSpaceFile);
            lastListAt = now;
            listedOnce = true;
        }
        const rows = cachedRows;
        const query = search.value.trim().toLowerCase();
        const visible = rows.map((file) => ({
            file,
            transfer: normalizeTransfer(file.transfer || {}, file)
        }))
            .filter(({ file }) => !query || [file.name, ...file.aliases]
                .some((name) => String(name).toLowerCase().includes(query)));
        if (sort.value === 'size') {
            visible.sort((a, b) => b.file.size - a.file.size || a.file.name.localeCompare(b.file.name));
        } else if (sort.value === 'status') {
            visible.sort((a, b) => transferLabel(a.transfer).localeCompare(transferLabel(b.transfer))
                || a.file.name.localeCompare(b.file.name));
        } else {
            visible.sort((a, b) => a.file.name.localeCompare(b.file.name));
        }

        const pageCount = Math.max(1, Math.ceil(visible.length / SPACE_FILES_PAGE_SIZE));
        currentPage = clamp(currentPage, 0, pageCount - 1);
        const pageStart = currentPage * SPACE_FILES_PAGE_SIZE;
        const pageRows = visible.slice(pageStart, pageStart + SPACE_FILES_PAGE_SIZE);
        const pageSnapshots = await Promise.all(pageRows.map(async ({ file, transfer }) => {
            if (typeof api?.getTransferSnapshot !== 'function' || !file.id) return transfer;
            try {
                const live = await api.getTransferSnapshot(file.id, file);
                if (live) file.transfer = live;
                return normalizeTransfer(live || file.transfer || {}, file);
            } catch (error) {
                return normalizeTransfer({ state: 'failed', error }, file);
            }
        }));
        if (!pane.isConnected) return;
        const renderedRows = pageRows.map(({ file }, index) => ({
            file,
            transfer: pageSnapshots[index]
        }));

        const signature = `${currentPage}|` + renderedRows.map(({ file, transfer }) =>
            `${file.id}:${file.name}:${file.size}:${file.instanceCount}:${transfer.state}:` +
            `${transfer.completedChunks}:` +
            `${transfer.availableChunks}:${Math.round(transfer.progress * 1000)}`).join('|');
        if (signature !== lastSignature) {
            lastSignature = signature;
            list.replaceChildren(...renderedRows.map(({ file, transfer }) => compactFileRow(grid, file, transfer)));
        }
        const logical = rows.reduce((sum, file) => sum + (file.size * file.instanceCount), 0);
        const unique = new Map();
        for (const file of rows) unique.set(file.hash || `id:${file.id}`, file.size);
        const uniqueBytes = [...unique.values()].reduce((sum, size) => sum + size, 0);
        const uses = rows.reduce((sum, file) => sum + file.instanceCount, 0);
        summary.textContent = `${visible.length} of ${rows.length} unique files · ${uses} uses · ` +
            `${formatDataBytes(logical)} logical · ${formatDataBytes(uniqueBytes)} unique`;
        pager.hidden = visible.length <= SPACE_FILES_PAGE_SIZE;
        previousPage.disabled = currentPage === 0;
        nextPage.disabled = currentPage >= pageCount - 1;
        pageLabel.textContent = `Page ${currentPage + 1} of ${pageCount}`;
        status.textContent = rows.length
            ? ''
            : (api ? 'There are no files in this space.' : 'File services are loading.');
    };

    search.addEventListener('input', () => { currentPage = 0; lastSignature = ''; void refresh(); });
    sort.addEventListener('change', () => { currentPage = 0; lastSignature = ''; void refresh(); });
    startPolling(pane, refresh, 1000);
    return pane;
}

function field(label, control, hint = '') {
    const row = document.createElement('label');
    row.className = 'file-data-policy-field';
    const labelEl = document.createElement('span');
    labelEl.className = 'file-data-policy-label';
    labelEl.textContent = label;
    row.append(labelEl, control);
    if (hint) {
        const hintEl = document.createElement('small');
        hintEl.textContent = hint;
        row.appendChild(hintEl);
    }
    return row;
}

function createStorageRulesPane(grid, notify) {
    const pane = document.createElement('div');
    pane.className = 'file-data-manager-pane';
    pane._grid = grid;

    const localImports = document.createElement('section');
    localImports.className = 'file-data-section';
    localImports.innerHTML = '<h3>Local imports</h3>';
    const referenceLarge = document.createElement('input');
    referenceLarge.type = 'checkbox';
    referenceLarge.className = 'file-data-checkbox';
    const referenceThreshold = document.createElement('input');
    referenceThreshold.type = 'number';
    referenceThreshold.min = '0';
    referenceThreshold.step = '0.25';
    referenceThreshold.className = 'file-data-input';
    localImports.append(
        field('Reference large files', referenceLarge,
            'Desktop app only. Reference mode applies only to files dropped directly into Grid. During a folder import, files at or above the threshold are skipped and must be dropped individually; smaller files still use managed storage. Browser mode will not silently copy a large file when this rule applies. The original must stay at the same path and remain unchanged; Grid never deletes it.'),
        field('Reference threshold (GiB)', referenceThreshold,
            'Directly dropped files at or above this size use their original location when the toggle is on.'));

    const policySection = document.createElement('section');
    policySection.className = 'file-data-section';
    policySection.innerHTML = '<h3>Automatic downloads</h3>';
    const mode = document.createElement('select');
    mode.className = 'file-data-select';
    mode.append(new Option('Never', 'never'), new Option('Small files only', 'small'),
        new Option('Always (within cap)', 'always'));
    const threshold = document.createElement('input');
    threshold.type = 'number';
    threshold.min = '0';
    threshold.step = '1';
    threshold.className = 'file-data-input';
    const cap = document.createElement('input');
    cap.type = 'number';
    cap.min = '0';
    cap.step = '0.25';
    cap.className = 'file-data-input';
    policySection.append(
        field('Auto-download', mode, 'Remote placeholders always remain visible.'),
        field('Small-file limit (MiB)', threshold, 'Used only by “Small files only”.'),
        field('Remote cache cap (GiB)', cap, 'Owned files do not count; 0 means unlimited.'));

    let cleanupBusy = false;
    let autosave = null;

    const cleanup = document.createElement('section');
    cleanup.className = 'file-data-section';
    cleanup.innerHTML = '<h3>Old remote data</h3>';
    const age = document.createElement('input');
    age.type = 'number';
    age.min = '1';
    age.step = '1';
    age.value = '30';
    age.className = 'file-data-input';
    cleanup.appendChild(field('Unused for (days)', age,
        'Active transfers, owned files, and current-space data stay protected.'));
    const cleanupActions = document.createElement('div');
    cleanupActions.className = 'file-data-actions';
    let armedAt = 0;
    const clear = button('Clear old data', 'Clear eligible remote cache data', async () => {
        if (cleanupBusy) return;
        const now = Date.now();
        if (now - armedAt > 5000) {
            armedAt = now;
            clear.textContent = 'Click again to confirm';
            status.textContent = 'This removes eligible cached and partial remote files. Click again within 5 seconds.';
            return;
        }
        armedAt = 0;
        cleanupBusy = true;
        clear.textContent = 'Clearing…';
        clear.disabled = true;
        try {
            const api = filesApi(grid);
            if (typeof api?.clearOldRemoteData !== 'function') {
                throw new Error('Cleanup is not available yet');
            }
            // Pressing the button left the age field, which may still be saving.
            await autosave.idle();
            const cleanupAfterDays = Math.max(1, firstNumber(age.value, 30));
            // Manual cleanup intentionally targets all eligible old remote
            // data. Persist the age choice first, then use the API's no-arg
            // manual-cleanup mode; cap enforcement passes its own target.
            if (typeof api.setDownloadCachePolicy === 'function') {
                const current = typeof api.getDownloadCachePolicy === 'function'
                    ? await api.getDownloadCachePolicy() || {} : {};
                await api.setDownloadCachePolicy(
                    { ...current, cleanupAfterDays },
                    { enforceCap: false });
            }
            const result = await api.clearOldRemoteData();
            const count = asCount(result?.files ?? result?.count ?? result?.removed ?? result?.deleted);
            const bytes = firstNumber(result?.bytes, result?.bytesFreed, result?.freedBytes);
            const text = count || bytes
                ? `Cleared ${count.toLocaleString()} item${count === 1 ? '' : 's'} (${formatDataBytes(bytes)}).`
                : 'No eligible old data was found.';
            status.textContent = text;
            notify?.(text);
        } catch (error) {
            status.textContent = error?.message || 'Cleanup failed.';
            status.classList.add('error');
        } finally {
            cleanupBusy = false;
            clear.textContent = 'Clear old data';
            clear.disabled = typeof filesApi(grid)?.clearOldRemoteData !== 'function';
        }
    }, { danger: true });
    cleanupActions.appendChild(clear);
    cleanup.appendChild(cleanupActions);

    const status = document.createElement('div');
    status.className = 'file-data-message';
    pane.append(localImports, policySection, cleanup, status);

    const syncReferenceControls = () => {
        referenceThreshold.disabled = !referenceLarge.checked;
    };
    const showScaled = (input, unit) => (value) => {
        input.value = String(Math.round((value / unit) * 100) / 100);
    };
    const capText = (bytes) => bytes > 0 ? formatDataBytes(bytes) : 'unlimited';
    autosave = createPolicyAutosave(grid, {
        status,
        notify,
        savedMessage: 'Storage rules saved.',
        fields: [
            { input: referenceLarge, key: 'referenceLargeLocalFiles', label: 'Reference large files',
                read: () => referenceLarge.checked,
                show: (value) => { referenceLarge.checked = value === true; syncReferenceControls(); } },
            { input: referenceThreshold, key: 'localReferenceThresholdBytes', label: 'Reference threshold',
                read: () => policyNumber(referenceThreshold, { unit: GIB }),
                show: showScaled(referenceThreshold, GIB) },
            { input: mode, key: 'autoDownload', label: 'Auto-download',
                read: () => mode.value,
                show: (value) => { mode.value = value; } },
            { input: threshold, key: 'autoDownloadMaxBytes', label: 'Small-file limit',
                read: () => policyNumber(threshold, { unit: MIB }),
                show: showScaled(threshold, MIB) },
            { input: cap, key: 'remoteCacheCapBytes', label: 'Remote cache cap',
                read: () => policyNumber(cap, { unit: GIB }),
                show: showScaled(cap, GIB),
                scope: ['cleanupAfterDays'],
                // Lowering the cap deletes cached files straight away, so it is
                // the one field here that asks. Zero means no cap at all.
                approve: async (next, current) => {
                    const previous = firstNumber(current.remoteCacheCapBytes);
                    if (next === 0 || (previous > 0 && next > previous)) return 'raise';
                    const accepted = await grid.modules.get('core.ui')?.api?.confirm?.({
                        title: 'Lower the remote cache cap?',
                        message: `Change the cap from ${capText(previous)} to ${capText(next)}?\n\n`
                            + 'If the cache is larger than that, Grid deletes cached copies of other people’s files '
                            + `that you have not used for ${firstNumber(current.cleanupAfterDays, 30)} days. `
                            + 'Your own files and files in the space you are in are kept.',
                        confirmLabel: 'Lower the cap'
                    });
                    return accepted === true ? 'enforce' : null;
                } },
            { input: age, key: 'cleanupAfterDays', label: 'Unused for (days)',
                read: () => policyNumber(age, { min: 1, round: true }),
                show: (value) => { age.value = String(Math.max(1, Math.round(value))); } }
        ]
    });
    for (const input of [referenceLarge, referenceThreshold, mode, threshold, cap, age]) {
        input.addEventListener('keydown', (event) => event.stopPropagation());
    }
    referenceLarge.addEventListener('change', syncReferenceControls);
    pane._dispose = () => autosave.dispose();

    startPolling(pane, async () => {
        const api = filesApi(grid);
        const supported = typeof api?.getDownloadCachePolicy === 'function'
            && typeof api?.setDownloadCachePolicy === 'function';
        clear.disabled = cleanupBusy || typeof api?.clearOldRemoteData !== 'function';
        if (autosave.busy()) return;
        if (!supported) {
            status.textContent = 'Storage rules will be available when the file service is ready.';
            return;
        }
        const policy = normalizePolicy(await api.getDownloadCachePolicy() || {});
        if (!pane.isConnected || autosave.busy()) return;
        mode.value = ['never', 'small', 'always'].includes(policy.autoDownload)
            ? policy.autoDownload : DEFAULT_FILE_DATA_POLICY.autoDownload;
        threshold.value = String(Math.round((policy.smallFileThreshold / MIB) * 100) / 100);
        cap.value = String(Math.round((policy.remoteCacheCap / GIB) * 100) / 100);
        age.value = String(Math.max(1, Math.round(policy.cleanupAfterDays)));
        referenceLarge.checked = policy.referenceLargeLocalFiles;
        referenceThreshold.value = String(
            Math.round((policy.localReferenceThresholdBytes / GIB) * 100) / 100);
        syncReferenceControls();
    }, 1500);

    return pane;
}

/** Build the self-only Cyberdeck Data pane and its serializable sub-tab shell. */
export function createDataManagerView(grid, {
    initialTab = 'overview',
    onTabChange = null,
    notify = null
} = {}) {
    ensureFileDataStyles();
    ensureSettingsStyles();
    const root = document.createElement('div');
    root.className = 'file-data-manager';
    const registry = grid.modules.get('core.ui')?.settingsRegistry || null;
    const dataSections = (registry?.listSections?.() || []).filter((section) => section.data);
    const tabs = [
        { id: 'overview', label: 'Overview' },
        { id: 'storage-rules', label: 'Storage Rules' },
        ...dataSections.map((section) => ({ id: section.id, label: section.label, section }))
    ];
    let current = tabs.some((tab) => tab.id === initialTab) ? initialTab : 'overview';

    const strip = document.createElement('div');
    strip.className = 'file-data-subtabs cyb-sticky-top';
    strip.setAttribute('role', 'tablist');
    strip.setAttribute('aria-label', 'Data views');
    enableTabStripWheelScroll(strip);
    const body = document.createElement('div');
    body.className = 'file-data-subtab-body';
    const buttons = new Map();
    let activePane = null;

    const render = (id) => {
        current = tabs.some((tab) => tab.id === id) ? id : 'overview';
        for (const [tabId, tabButton] of buttons) {
            tabButton.classList.toggle('active', tabId === current);
            tabButton.setAttribute('aria-selected', String(tabId === current));
            tabButton.tabIndex = tabId === current ? 0 : -1;
        }
        activePane?._disposeFileDataView?.();
        activePane?._dispose?.();
        const selected = tabs.find((tab) => tab.id === current);
        if (selected?.section) {
            activePane = createSystemSectionPane(grid, selected.section, { notify });
        } else if (current === 'storage-rules') {
            activePane = createStorageRulesPane(grid, notify);
        } else {
            activePane = createOverviewPane(grid);
        }
        body.replaceChildren(activePane);
        onTabChange?.(current);
    };

    for (const { id, label } of tabs) {
        const tab = document.createElement('button');
        tab.type = 'button';
        tab.className = 'file-data-subtab';
        tab.setAttribute('role', 'tab');
        tab.textContent = label;
        tab.addEventListener('click', () => render(id));
        tab.addEventListener('keydown', (event) => {
            if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
            event.preventDefault();
            const index = tabs.findIndex((tabItem) => tabItem.id === id);
            const nextIndex = event.key === 'Home' ? 0
                : event.key === 'End' ? tabs.length - 1
                    : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
            const nextId = tabs[nextIndex].id;
            render(nextId);
            buttons.get(nextId)?.focus();
        });
        buttons.set(id, tab);
        strip.appendChild(tab);
    }
    root.append(strip, body);
    root._disposeFileDataView = () => {
        activePane?._disposeFileDataView?.();
        activePane?._dispose?.();
        activePane = null;
    };
    render(current);
    return root;
}

export function ensureFileDataStyles() {
    if (document.getElementById('file-data-view-styles')) return;
    const style = document.createElement('style');
    style.id = 'file-data-view-styles';
    style.textContent = `
        .file-data-view, .file-data-manager {
            color: #e5e7eb;
            font: 12px system-ui, sans-serif;
            min-width: 0;
        }
        .file-data-heading { display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px; }
        .file-data-heading strong { overflow:hidden;text-overflow:ellipsis;white-space:nowrap; }
        .file-data-state { color:#a5b4fc;font-size:11px;text-align:right; }
        .file-data-state[data-state="failed"], .file-data-state[data-state="unavailable"] { color:#fca5a5; }
        .file-data-state[data-state="blocked"], .file-data-state[data-state="paused"] { color:#fcd34d; }
        .file-data-progress { height:7px;background:#20232f;border-radius:999px;overflow:hidden;min-width:60px; }
        .file-data-progress-fill { height:100%;width:0;background:linear-gradient(90deg,#6366f1,#22d3ee);transition:width .2s ease; }
        .file-data-progress-text { margin:5px 0 10px;color:#cbd5e1;font-variant-numeric:tabular-nums; }
        .file-data-chunks { display:block;width:100%;height:36px;border-radius:4px;image-rendering:auto; }
        .file-data-file-row > .file-data-chunks { height:16px; }
        .file-data-chunk-summary { margin:5px 0 10px;color:#94a3b8;font-size:10px; }
        .file-data-details { border-top:1px solid rgba(255,255,255,.08);padding-top:8px; }
        .file-data-detail-row { display:grid;grid-template-columns:64px minmax(0,1fr);gap:8px;margin-bottom:5px; }
        .file-data-detail-row > span:first-child { color:#94a3b8; }
        .file-data-detail-row > span:last-child { overflow:hidden;text-overflow:ellipsis;white-space:nowrap; }
        .file-data-actions { display:flex;flex-wrap:wrap;gap:6px;margin-top:10px; }
        .file-data-btn { background:#292d3c;color:#e5e7eb;border:1px solid #454b61;border-radius:5px;padding:5px 8px;font:inherit;cursor:pointer; }
        .file-data-btn:hover:not(:disabled) { background:#34394c;border-color:#636b88; }
        .file-data-btn.primary { background:#4f46e5;border-color:#6366f1;color:#fff; }
        .file-data-btn.danger { color:#fecaca;border-color:#7f1d1d;background:#34191e; }
        .file-data-btn:disabled { opacity:.45;cursor:not-allowed; }
        .file-data-message { color:#94a3b8;font-size:11px;line-height:1.4;margin-top:8px;min-height:1em; }
        .file-data-message.error { color:#fca5a5; }
        .file-data-subtabs { display:flex;gap:4px;margin-bottom:10px;overflow-x:auto;scrollbar-width:thin; }
        .file-data-subtab { flex:1 0 auto;background:#202331;color:#94a3b8;border:1px solid #343849;border-radius:5px;padding:6px 8px;font:inherit;cursor:pointer; }
        .file-data-subtab.active { color:#fff;background:rgba(99,102,241,.28);border-color:#6366f1; }
        .file-data-subtab-body { min-height:0;container-type:inline-size; }
        .file-data-manager-pane { display:flex;flex-direction:column;gap:10px;min-width:0; }
        .file-data-section { border:1px solid rgba(255,255,255,.08);border-radius:7px;padding:9px;background:rgba(255,255,255,.025); }
        .file-data-section h3 { margin:0 0 8px;color:#c7d2fe;font-size:12px; }
        .file-data-metric-grid { display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:6px; }
        .file-data-metric { min-width:0;background:#191c27;border-radius:5px;padding:7px; }
        .file-data-metric-label { color:#94a3b8;font-size:10px; }
        .file-data-metric-value { color:#f8fafc;font-size:13px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-variant-numeric:tabular-nums; }
        .file-data-metric-hint { color:#64748b;font-size:9px;margin-top:2px; }
        .file-data-metric.has-error .file-data-metric-value,
        .file-data-metric.has-error .file-data-metric-hint { color:#fca5a5; }
        .file-data-toolbar { display:flex;gap:6px; }
        .file-data-input, .file-data-select { min-width:0;background:#1d202c;color:#e5e7eb;border:1px solid #454b61;border-radius:5px;padding:6px 7px;font:inherit;box-sizing:border-box; }
        .file-data-toolbar .file-data-input { flex:1; }
        .file-data-list-summary { color:#94a3b8;font-size:10px; }
        .file-data-pager { display:flex;align-items:center;justify-content:flex-end;gap:7px;color:#94a3b8;font-size:10px; }
        .file-data-pager[hidden] { display:none; }
        .file-data-pager .file-data-btn { padding:3px 6px;font-size:10px; }
        .file-data-file-list { display:flex;flex-direction:column;gap:5px; }
        .file-data-file-row { display:grid;grid-template-columns:minmax(110px,1.3fr) minmax(80px,.8fr) minmax(80px,1fr) auto;align-items:center;gap:8px;padding:7px;border:1px solid rgba(255,255,255,.07);border-radius:6px;background:rgba(255,255,255,.025); }
        .file-data-file-main { min-width:0; }
        .file-data-file-name { overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#f1f5f9; }
        .file-data-file-meta { color:#94a3b8;font-size:10px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap; }
        .file-data-file-progress { display:grid;grid-template-columns:minmax(50px,1fr) auto;align-items:center;gap:5px;color:#94a3b8;font-size:10px; }
        .file-data-row-actions { display:flex;gap:4px; }
        .file-data-row-actions .file-data-btn { padding:3px 6px;font-size:10px; }
        .file-data-policy-field { display:grid;grid-template-columns:minmax(110px,1fr) minmax(100px,1fr);align-items:center;gap:7px;margin-bottom:8px; }
        .file-data-policy-label { color:#cbd5e1; }
        .file-data-policy-field small { grid-column:1/-1;color:#64748b;font-size:10px; }
        .file-data-checkbox { justify-self:start;width:16px;height:16px;accent-color:#6366f1; }
        @container (max-width: 520px) {
            .file-data-file-row { grid-template-columns:minmax(0,1fr) 80px; }
            .file-data-file-row > .file-data-chunks { grid-column:1/-1; }
            .file-data-row-actions { grid-column:1/-1; }
        }
    `;
    document.head.appendChild(style);
}

export function removeFileDataStyles() {
    document.getElementById('file-data-view-styles')?.remove();
}
