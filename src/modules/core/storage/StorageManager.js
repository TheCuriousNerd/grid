import { getActiveLocalGridStore } from '../../../core/LocalGridStore.js';
import { resolveStorageApiBase } from '../../../core/serverEndpoint.js';

// Inventory, object templates and world saves are stored one document per user
// identity, with the owner's public key in the filename. InventoryManager,
// ObjectTemplateManager and SpaceManager all build that suffix the same way:
// the first 16 alphanumeric characters of the public key, or 'default' when no
// identity was loaded at save time.
const IDENTITY_SCOPED_DOCUMENT = /^(?:inventory|object_templates|world_saves)_([A-Za-z0-9]*)\.json$/;
const LEGACY_MIGRATION_EXCLUSIONS = new Set([
    'plaza_state.json',
    // The server does not expose these catalogs through the renderer storage
    // API, but excluding them here keeps alternate transports just as safe.
    'blob_metadata.json',
    'blob_references.json'
]);

// Chromium may cache a 404/410 blob response. Keep direct media URLs on a
// revisioned namespace so builds with the no-store availability policy do not
// inherit a stale negative response written by an older build.
const BLOB_URL_CACHE_REVISION = '3';

function normalizeBlobContentType(value) {
    if (typeof value !== 'string') return null;
    const normalized = value.split(';', 1)[0].trim().toLowerCase();
    if (normalized.length === 0 || normalized.length > 127) return null;
    return /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(normalized)
        ? normalized
        : null;
}

// The part of a profile id that reaches a filename. Two profiles whose ids
// reduce to the same value would share every scoped document, so ProfileManager
// validates ids against this rather than against the id it was handed.
export function profileFileId(profileId) {
    return String(profileId || '').replace(/[^a-zA-Z0-9]/g, '');
}

// Physical name of a profile-scoped document. The profile gate writes one of
// these before core.storage exists, so the convention lives here rather than
// inside the manager instance where only a live session could reach it.
export function profileScopedFile(profileId, filename) {
    const id = profileFileId(profileId);
    return id ? `profile_${id}_${filename}` : filename;
}

function identityScope(publicKey) {
    return String(publicKey || '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 16) || null;
}

function identityScopeOfDocument(filename) {
    const match = typeof filename === 'string'
        ? IDENTITY_SCOPED_DOCUMENT.exec(filename)
        : null;
    return match ? match[1] : null;
}

export function isLegacyProfileDocument(filename) {
    return typeof filename === 'string'
        && !filename.startsWith('profile_')
        && filename !== 'profiles_index.json'
        && !LEGACY_MIGRATION_EXCLUSIONS.has(filename);
}

// A legacy profile owns all of the old unprefixed documents except a
// per-identity stash whose public-key suffix belongs to somebody else. Keep
// this rule shared by migration and deletion: a failed migration leaves these
// exact source files behind for a later retry or explicit profile deletion.
export function isOwnedLegacyProfileDocument(filename, publicKey) {
    if (!isLegacyProfileDocument(filename)) return false;
    const scope = identityScopeOfDocument(filename);
    const ownerScope = identityScope(publicKey);
    return scope === null || (ownerScope !== null && scope === ownerScope);
}

export class StorageManager {
    constructor(namespace = 'grid', profileSession = null, profileManager = null) {
        const params = new URLSearchParams(window.location.search);

        // Optional profile isolates localStorage (identity, prefs) so multiple
        // instances with distinct identities can run against one browser origin,
        // e.g. ?profile=b&serverPort=313 for local multi-user testing.
        const profile = params.get('profile');
        this.legacyNamespace = profile ? `${namespace}-${profile}` : namespace;
        this.profileSession = profileSession || window.gridProfileSession || null;
        this.profileManager = profileManager;
        this.profileSessionId = String(this.profileSession?.profileId || '');
        this.profileId = this.profileSessionId.replace(/[^a-zA-Z0-9]/g, '');
        this.legacyFiles = this.profileSession?.legacyFiles === true;
        this.namespace = this.profileId
            ? `${namespace}-profile-${this.profileId}`
            : this.legacyNamespace;
        this.filePrefix = this.profileId ? `profile_${this.profileId}_` : '';

        // Loopback deployments name the server port; a reverse proxy fronts
        // both the bundle and /api on one origin and gets relative URLs.
        this.apiBase = resolveStorageApiBase(window.location);

        // Standalone (no Grid server): main.js activated the in-browser store
        // before the engine was constructed, so adopting it here is
        // synchronous. Null means every physical operation goes over HTTP.
        this._local = getActiveLocalGridStore();

        // User settings are stored as one JSON document. Serialize every
        // read/merge/write transaction so independent callers cannot read the
        // same stale snapshot and overwrite one another's changes.
        this._userSettingsQueue = Promise.resolve();
    }

    _getKey(key) {
        return `${this.namespace}:${key}`;
    }

    _getLegacyKey(key) {
        return `${this.legacyNamespace}:${key}`;
    }

    _isMachineFile(filename) {
        return filename === 'plaza_state.json';
    }

    _physicalFilename(filename) {
        if (!this.filePrefix || this._isMachineFile(filename)) return filename;
        return profileScopedFile(this.profileSessionId, filename);
    }

    // --- Preference Storage (localStorage) ---

    set(key, value) {
        try {
            const serialized = JSON.stringify(value);
            localStorage.setItem(this._getKey(key), serialized);
            return true;
        } catch (e) {
            console.error('Storage set error:', e);
            return false;
        }
    }

    get(key, defaultValue = null) {
        try {
            let raw = localStorage.getItem(this._getKey(key));
            if (raw === null && this.legacyFiles && this.namespace !== this.legacyNamespace) {
                raw = localStorage.getItem(this._getLegacyKey(key));
                if (raw !== null && key !== 'identity' && key !== 'userProfile') {
                    localStorage.setItem(this._getKey(key), raw);
                }
            }
            if (raw === null) return defaultValue;
            return JSON.parse(raw);
        } catch (e) {
            console.error('Storage get error:', e);
            return defaultValue;
        }
    }

    remove(key) {
        localStorage.removeItem(this._getKey(key));
    }

    clear() {
        // Only clear keys with our namespace
        const keysToRemove = [];
        for (let i = 0; i < localStorage.length; i++) {
            const key = localStorage.key(i);
            if (key.startsWith(this.namespace + ':')) {
                keysToRemove.push(key);
            }
        }

        keysToRemove.forEach(key => localStorage.removeItem(key));
    }

    // --- File Storage (Server API) ---

    async _savePhysicalFile(filename, content) {
        if (this._local) return await this._local.saveDocument(filename, content);
        try {
            const response = await fetch(`${this.apiBase}/save`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ filename, content })
            });
            return await response.json();
        } catch (e) {
            console.error('File save error:', e);
            return { error: e.message };
        }
    }

    async saveFile(filename, content) {
        return await this._savePhysicalFile(this._physicalFilename(filename), content);
    }

    // Separates "the file is not there" (ok, absent) from "storage did not
    // answer" (not ok). Both look like null content, but a caller that merges
    // what it read and writes the whole file back must not confuse them — the
    // second one means writing its defaults over data it simply could not see.
    async _readPhysicalFileResult(filename) {
        if (this._local) return await this._local.readDocumentResult(filename);
        try {
            const response = await fetch(`${this.apiBase}/load/${encodeURIComponent(filename)}`);
            if (response.status === 404) return { ok: true, content: null };
            if (!response.ok) throw new Error(`Storage returned ${response.status}`);
            return { ok: true, content: await response.json() };
        } catch (e) {
            console.error('File read error:', e);
            return { ok: false, content: null };
        }
    }

    async _readPhysicalFile(filename) {
        return (await this._readPhysicalFileResult(filename)).content;
    }

    async _deletePhysicalFile(filename) {
        if (this._local) return await this._local.deleteDocument(filename);
        try {
            const response = await fetch(`${this.apiBase}/file/${encodeURIComponent(filename)}`, {
                method: 'DELETE'
            });
            if (response.status === 404) return { success: true, deleted: false };
            const result = await response.json().catch(() => ({}));
            if (!response.ok || result.error) {
                return { error: result.error || `Storage returned ${response.status}` };
            }
            return result;
        } catch (e) {
            console.error('File delete error:', e);
            return { error: e.message };
        }
    }

    async _listPhysicalFiles() {
        if (this._local) return await this._local.listDocuments();
        try {
            const response = await fetch(`${this.apiBase}/list`);
            if (!response.ok) throw new Error(`Storage returned ${response.status}`);
            const files = await response.json();
            return Array.isArray(files) ? files : [];
        } catch (e) {
            console.error('File list error:', e);
            return null;
        }
    }

    async completeLegacyFileMigration() {
        if (!this.filePrefix || !this.legacyFiles) return true;
        const files = await this._listPhysicalFiles();
        if (!files) return false;

        const physicalFiles = new Set(files);
        const legacyDocuments = files.filter(isLegacyProfileDocument);
        const foreign = [];
        for (const filename of legacyDocuments) {
            // A stash belonging to another identity must not be swept up here.
            // Claiming it would file that data under this profile's prefix,
            // where its rightful owner can never read it and this profile never
            // looks for it, so leave it at the data root for the owner's own
            // migration to pick up.
            if (!isOwnedLegacyProfileDocument(
                filename,
                this.profileSession?.profile?.publicKey
            )) {
                foreign.push(filename);
                continue;
            }

            const scoped = this._physicalFilename(filename);
            if (!physicalFiles.has(scoped)) {
                const legacy = await this._readPhysicalFile(filename);
                if (legacy === null) return false;
                const saved = await this._savePhysicalFile(scoped, legacy);
                if (saved?.error) return false;
                const verified = await this._readPhysicalFile(scoped);
                if (verified === null || JSON.stringify(verified) !== JSON.stringify(legacy)) {
                    return false;
                }
                physicalFiles.add(scoped);
            }

            const removed = await this._deletePhysicalFile(filename);
            if (removed?.error) return false;
        }

        if (foreign.length) {
            console.warn(
                `[Storage] Left ${foreign.length} legacy document(s) belonging to other identities in place:`,
                foreign);
        }

        if (this.profileManager?.completeLegacyFileMigration) {
            try {
                const completed = await this.profileManager.completeLegacyFileMigration(
                    this.profileSessionId);
                if (completed !== true) return false;
            } catch (error) {
                console.warn('[Storage] Could not finalize legacy profile migration:', error);
                return false;
            }
        }
        this.legacyFiles = false;
        if (this.profileSession) this.profileSession.legacyFiles = false;
        return true;
    }

    async _readFileResult(filename) {
        const physical = this._physicalFilename(filename);
        const current = await this._readPhysicalFileResult(physical);
        // A failed read is not evidence that the profile-scoped file is
        // absent, so it must not trigger the legacy fallback either.
        if (!current.ok || current.content !== null
            || physical === filename || !this.legacyFiles) {
            return current;
        }

        const legacy = await this._readPhysicalFileResult(filename);
        if (legacy.content !== null) {
            // Copy-on-read makes the first secured profile migration
            // transactional while leaving the old file available as rollback.
            await this._savePhysicalFile(physical, legacy.content);
        }
        return legacy;
    }

    async readFile(filename) {
        return (await this._readFileResult(filename)).content;
    }

    async listFiles() {
        const files = await this._listPhysicalFiles();
        if (!files) return [];
        try {
            if (!this.filePrefix) return files;

            const logical = new Set();
            for (const filename of files) {
                if (this._isMachineFile(filename)) {
                    logical.add(filename);
                } else if (filename.startsWith(this.filePrefix)) {
                    logical.add(filename.slice(this.filePrefix.length));
                } else if (this.legacyFiles && !filename.startsWith('profile_') &&
                    filename !== 'profiles_index.json') {
                    logical.add(filename);
                }
            }
            return [...logical];
        } catch (e) {
            console.error('File list error:', e);
            return [];
        }
    }

    // --- Blob Storage (content-addressed by SHA-256, Server API) ---

    _blobHeaders(meta = {}) {
        const headers = { 'Content-Type': 'application/octet-stream' };
        if (meta.origin === 'owned' || meta.origin === 'remote' || meta.origin === 'unknown') {
            headers['X-Grid-Blob-Origin'] = meta.origin;
        }
        if (meta.spaceKey !== undefined && meta.spaceKey !== null) {
            // Header values cannot contain control characters. Space keys are
            // normally ASCII ids, but sanitize defensively before fetch/XHR.
            headers['X-Grid-Space-Key'] = String(meta.spaceKey)
                .replace(/[^\x20-\x7e]/g, '?')
                .slice(0, 512);
        }
        return headers;
    }

    async _storageFailure(response, fallback) {
        let payload = null;
        try {
            payload = await response.json();
        } catch {
            // A proxy or abruptly-closing backend may return a non-JSON body.
        }
        return {
            success: false,
            error: payload?.error || `${fallback} (${response.status})`,
            status: response.status
        };
    }

    async _uploadRaw(url, body, headers, onProgress = null, signal = null) {
        if (typeof onProgress === 'function' && typeof XMLHttpRequest !== 'undefined') {
            return await new Promise((resolve, reject) => {
                const xhr = new XMLHttpRequest();
                const abort = () => xhr.abort();
                xhr.open('POST', url);
                for (const [name, value] of Object.entries(headers)) {
                    xhr.setRequestHeader(name, value);
                }
                xhr.responseType = 'json';
                xhr.upload.onprogress = (event) => {
                    const total = event.lengthComputable ? event.total : (body?.size ?? null);
                    onProgress({
                        loaded: event.loaded,
                        total,
                        progress: total ? event.loaded / total : null
                    });
                };
                xhr.onload = () => {
                    signal?.removeEventListener?.('abort', abort);
                    const payload = xhr.response || {};
                    if (xhr.status >= 200 && xhr.status < 300) {
                        resolve(payload);
                    } else {
                        reject(new Error(payload.error || `Upload failed (${xhr.status})`));
                    }
                };
                xhr.onerror = () => {
                    signal?.removeEventListener?.('abort', abort);
                    reject(new Error('Upload failed'));
                };
                xhr.onabort = () => {
                    signal?.removeEventListener?.('abort', abort);
                    reject(new DOMException('Upload aborted', 'AbortError'));
                };
                if (signal?.aborted) {
                    reject(new DOMException('Upload aborted', 'AbortError'));
                    return;
                }
                signal?.addEventListener?.('abort', abort, { once: true });
                xhr.send(body);
            });
        }

        const response = await fetch(url, {
            method: 'POST',
            headers,
            body,
            signal
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(payload.error || `Upload failed (${response.status})`);
        return payload;
    }

    // Stream a Blob/File without first computing its hash in the renderer.
    // Returns { success, hash, size } from the server, or null on failure.
    async storeBlob(blob, meta = {}, onProgress = null, signal = null) {
        if (typeof meta === 'function') {
            onProgress = meta;
            meta = {};
        }
        if (this._local) return await this._local.storeBlob(blob, meta, onProgress, signal);
        try {
            return await this._uploadRaw(
                `${this.apiBase}/blob`,
                blob,
                this._blobHeaders(meta),
                onProgress,
                signal
            );
        } catch (e) {
            console.error('Blob store error:', e);
            return null;
        }
    }

    // Backward-compatible known-hash form. Metadata is optional and the
    // boolean return value is preserved for existing callers.
    async saveBlob(hash, blob, meta = {}, onProgress = null, signal = null) {
        if (typeof meta === 'function') {
            onProgress = meta;
            meta = {};
        }
        if (this._local) return await this._local.saveBlob(hash, blob, meta, onProgress, signal);
        try {
            await this._uploadRaw(
                `${this.apiBase}/blob/${hash}`,
                blob,
                this._blobHeaders(meta),
                onProgress,
                signal
            );
            return true;
        } catch (e) {
            console.error('Blob save error:', e);
            return false;
        }
    }

    _electronFileBridge(file = null, referencePath = null, grantId = null, captureKey = null) {
        try {
            const exposed = globalThis.window?.gridDesktop;
            if (exposed?.prepareFileReference) {
                return {
                    prepare: () => exposed.prepareFileReference(
                        file, referencePath, grantId, captureKey),
                    release: (resolvedGrantId = grantId) =>
                        exposed.releaseFileReference?.(
                            file, referencePath, resolvedGrantId, captureKey),
                    cancel: (resolvedGrantId = grantId) =>
                        exposed.cancelFileReference?.(
                            file, referencePath, resolvedGrantId, captureKey)
                };
            }
            return null;
        } catch {
            return null;
        }
    }

    canReferenceLocalFile(file, meta = {}) {
        return !!this._electronFileBridge(
            file,
            meta.referencePath || null,
            meta.referenceGrantId || null,
            meta.referenceCaptureKey || null);
    }

    releaseLocalFileReference(file, meta = {}) {
        try {
            return this._electronFileBridge(
                file,
                meta.referencePath || null,
                meta.referenceGrantId || meta.referenceState?.referenceGrantId || null,
                meta.referenceCaptureKey || meta.referenceState?.referenceCaptureKey || null
            )?.release?.() === true;
        } catch {
            return false;
        }
    }

    cancelLocalFileReference(file, meta = {}) {
        try {
            return this._electronFileBridge(
                file,
                meta.referencePath || null,
                meta.referenceGrantId || meta.referenceState?.referenceGrantId || null,
                meta.referenceCaptureKey || meta.referenceState?.referenceCaptureKey || null
            )?.cancel?.() === true;
        } catch {
            return false;
        }
    }

    async _waitForReferencePoll(delayMs, signal) {
        if (signal?.aborted) throw new DOMException('Reference registration aborted', 'AbortError');
        await new Promise((resolve, reject) => {
            let timer;
            const cleanup = () => signal?.removeEventListener?.('abort', abort);
            const abort = () => {
                clearTimeout(timer);
                cleanup();
                reject(new DOMException('Reference registration aborted', 'AbortError'));
            };
            timer = setTimeout(() => {
                cleanup();
                resolve();
            }, delayMs);
            signal?.addEventListener?.('abort', abort, { once: true });
            if (signal?.aborted) abort();
        });
    }

    // Register a disk-backed Electron File without copying it into grid_data.
    // The absolute path travels only over privileged IPC. HTTP receives a
    // short-lived one-time capability and all public responses are path-free.
    async referenceBlob(file, meta = {}, onProgress = null, signal = null) {
        const bridge = this._electronFileBridge(
            file,
            meta.referencePath || null,
            meta.referenceGrantId || meta.referenceState?.referenceGrantId || null,
            meta.referenceCaptureKey || meta.referenceState?.referenceCaptureKey || null);
        if (!bridge) {
            throw new Error('Local file references require the Grid desktop app and a disk-backed file');
        }
        if (signal?.aborted) throw new DOMException('Reference registration aborted', 'AbortError');

        const prepared = await bridge.prepare();
        if (!prepared?.token) {
            throw new Error(prepared?.error || 'Could not authorize the selected local file');
        }
        if (prepared.referenceGrantId) {
            meta.referenceGrantId = prepared.referenceGrantId;
            if (meta.referenceState && typeof meta.referenceState === 'object') {
                meta.referenceState.referenceGrantId = prepared.referenceGrantId;
            }
        }

        const response = await fetch(`${this.apiBase}/references/jobs`, {
            method: 'POST',
            headers: {
                ...this._blobHeaders(meta),
                'Content-Type': 'application/json',
                'X-Grid-Reference-Token': prepared.token
            },
            body: '{}',
            signal
        });
        const started = await response.json().catch(() => ({}));
        if (!response.ok || !started?.jobId) {
            throw new Error(started?.error || `Reference registration failed (${response.status})`);
        }

        const jobUrl = `${this.apiBase}/references/jobs/${encodeURIComponent(started.jobId)}`;
        let complete = false;
        try {
            while (!complete) {
                if (signal?.aborted) throw new DOMException('Reference registration aborted', 'AbortError');
                const statusResponse = await fetch(jobUrl, { signal });
                const status = await statusResponse.json().catch(() => ({}));
                if (!statusResponse.ok) {
                    throw new Error(status?.error || `Reference status failed (${statusResponse.status})`);
                }
                onProgress?.({
                    loaded: Number(status.receivedBytes) || 0,
                    total: Number(status.totalBytes) || file.size,
                    progress: status.totalBytes
                        ? (Number(status.receivedBytes) || 0) / status.totalBytes
                        : null
                });
                if (status.state === 'complete') {
                    complete = true;
                    const result = {
                        success: true,
                        hash: status.hash,
                        size: status.size ?? status.totalBytes ?? file.size,
                        storageKind: status.storageKind || 'reference',
                        created: status.created === true,
                        rollbackToken: status.rollbackToken || null
                    };
                    // The durable backend catalog is now the retry authority;
                    // release the preload path grant so a huge directory can
                    // advance without unbounded path metadata in memory.
                    try { bridge.release?.(prepared.referenceGrantId || null); } catch { /* best effort */ }
                    return result;
                }
                if (status.state === 'failed' || status.state === 'cancelled') {
                    throw new Error(status.error || 'Reference registration failed');
                }
                // Hashing a TiB source can take hours. One update per second
                // keeps the progress UI responsive without generating tens of
                // thousands of localhost status requests per hour.
                await this._waitForReferencePoll(1000, signal);
            }
        } finally {
            if (!complete) {
                try { await fetch(jobUrl, { method: 'DELETE' }); } catch { /* best effort */ }
            }
        }
        return null;
    }

    canSearchMissingFiles() {
        try {
            return typeof globalThis.window?.gridDesktop?.startMissingFileSearch === 'function';
        } catch {
            return false;
        }
    }

    canSearchKnownFileLocations() {
        try {
            return typeof globalThis.window?.gridDesktop
                ?.startKnownLocationMissingFileSearch === 'function';
        } catch {
            return false;
        }
    }

    // The desktop bridge opens the native directory picker and starts the scan
    // inside the embedded backend. The selected path never reaches this method.
    async startMissingFileSearch(targets) {
        const start = globalThis.window?.gridDesktop?.startMissingFileSearch;
        if (typeof start !== 'function') {
            throw new Error('Missing-file search requires the Grid desktop app');
        }
        return await start(targets);
    }

    async startKnownLocationMissingFileSearch(targets) {
        const start = globalThis.window?.gridDesktop?.startKnownLocationMissingFileSearch;
        if (typeof start !== 'function') {
            throw new Error('Known-location file search requires the Grid desktop app');
        }
        return await start(targets);
    }

    async getMissingFileSearch(jobId) {
        if (typeof jobId !== 'string' || jobId.length < 1 || jobId.length > 128) return null;
        // Recovery jobs run inside the desktop app's embedded backend.
        if (this._local) return null;
        try {
            const response = await fetch(
                `${this.apiBase}/recovery/jobs/${encodeURIComponent(jobId)}`);
            if (!response.ok) return null;
            return await response.json();
        } catch (error) {
            console.error('Missing-file search status error:', error);
            return null;
        }
    }

    async cancelMissingFileSearch(jobId) {
        if (typeof jobId !== 'string' || jobId.length < 1 || jobId.length > 128) return false;
        if (this._local) return false;
        try {
            const response = await fetch(
                `${this.apiBase}/recovery/jobs/${encodeURIComponent(jobId)}`,
                { method: 'DELETE' });
            if (!response.ok) return false;
            const result = await response.json();
            return result?.status || true;
        } catch (error) {
            console.error('Missing-file search cancellation error:', error);
            return false;
        }
    }

    async loadBlob(hash) {
        if (this._local) return await this._local.loadBlob(hash);
        try {
            // Blob availability can change after recovery, a peer transfer, or
            // a retained-source revalidation. A cached 404/410 must never hide
            // bytes that are now present.
            const response = await fetch(`${this.apiBase}/blob/${hash}`, {
                cache: 'no-store'
            });
            if (!response.ok) return null;
            return await response.blob();
        } catch (e) {
            console.error('Blob load error:', e);
            return null;
        }
    }

    async hasBlob(hash) {
        if (this._local) return await this._local.hasBlob(hash);
        try {
            const response = await fetch(`${this.apiBase}/blob/${hash}`, {
                method: 'HEAD',
                cache: 'no-store'
            });
            return response.ok;
        } catch (e) {
            return false;
        }
    }

    async getBlobStatus(hash, { verifyReference = false } = {}) {
        if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) {
            return { storageKind: 'missing', available: false, referenced: false, broken: false };
        }
        if (this._local) return await this._local.getBlobStatus(hash);
        try {
            const query = verifyReference ? '' : '?passive=1';
            const response = await fetch(`${this.apiBase}/blob/${hash}/status${query}`, {
                cache: 'no-store'
            });
            if (!response.ok) return null;
            return await response.json();
        } catch {
            return null;
        }
    }

    async revalidateBlobReference(hash) {
        if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) return null;
        if (this._local) return await this._local.revalidateBlobReference(hash);
        try {
            const response = await fetch(`${this.apiBase}/blob/${hash}/revalidate`, {
                method: 'POST'
            });
            if (!response.ok) return null;
            return await response.json();
        } catch {
            return null;
        }
    }

    async deleteBlob(hash) {
        if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) {
            return { success: false, deleted: false, error: 'Invalid hash' };
        }
        if (this._local) return await this._local.deleteBlob(hash, this.profileId || null);
        try {
            const headers = this.profileId
                ? { 'X-Grid-Profile-Id': this.profileId }
                : undefined;
            const response = await fetch(`${this.apiBase}/blob/${hash}`, {
                method: 'DELETE',
                ...(headers ? { headers } : {}),
                cache: 'no-store'
            });
            const result = await response.json().catch(() => ({}));
            if (!response.ok) {
                return {
                    success: false,
                    deleted: false,
                    protectedByOtherProfiles: result.protectedByOtherProfiles === true,
                    protectedUsageCount: Number.isSafeInteger(result.protectedUsageCount)
                        ? result.protectedUsageCount
                        : 0,
                    error: result.error || `Local file deletion failed (${response.status})`
                };
            }
            return result;
        } catch (error) {
            return {
                success: false,
                deleted: false,
                error: error?.message || 'Local file deletion failed'
            };
        }
    }

    getBlobUrl(hash, { downloadName = null, preview = false, mimeType = null } = {}) {
        if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) return null;
        // Standalone media sources are object URLs minted from the warmed
        // blob-handle cache, so this stays synchronous in both backends.
        if (this._local) return this._local.getBlobUrl(hash, { mimeType });
        const params = new URLSearchParams();
        params.set('gridBlob', BLOB_URL_CACHE_REVISION);
        if (typeof downloadName === 'string' && downloadName.length > 0) {
            params.set('download', downloadName.slice(0, 255));
        }
        const contentType = normalizeBlobContentType(mimeType);
        if (contentType) params.set('contentType', contentType);
        if (preview === true) params.set('preview', '1');
        return `${this.apiBase}/blob/${hash}?${params}`;
    }

    // start is inclusive and end is exclusive, matching Blob.slice(). Returns
    // a Blob so callers can use the same path for memory and persisted bytes.
    async loadBlobRange(hash, start, end) {
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) {
            return null;
        }
        if (end === start) {
            return await this.hasBlob(hash) ? new Blob([]) : null;
        }
        if (this._local) return await this._local.loadBlobRange(hash, start, end);
        try {
            const response = await fetch(`${this.apiBase}/blob/${hash}`, {
                cache: 'no-store',
                headers: { Range: `bytes=${start}-${end - 1}` }
            });
            if (!response.ok || (response.status !== 206 &&
                !(response.status === 200 && start === 0))) return null;
            const maximum = end - start;
            const length = Number(response.headers.get('content-length'));
            if (Number.isSafeInteger(length) && length > maximum) {
                await response.body?.cancel?.();
                return null;
            }
            const reader = response.body?.getReader?.();
            if (!reader) return null;
            const chunks = [];
            let received = 0;
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                received += value.byteLength;
                if (received > maximum) {
                    await reader.cancel();
                    return null;
                }
                chunks.push(value);
            }
            return new Blob(chunks);
        } catch (e) {
            console.error('Blob range load error:', e);
            return null;
        }
    }

    async gcBlobs(keepHashes, { rollback = [] } = {}) {
        if (this._local) return await this._local.gcBlobs(keepHashes, { rollback });
        try {
            const response = await fetch(`${this.apiBase}/blobs/gc`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ keep: keepHashes, rollback })
            });
            if (!response.ok) return null;
            return await response.json();
        } catch (e) {
            console.error('Blob GC error:', e);
            return null;
        }
    }

    async getBlobStats({ details = false, verifyReferences = false } = {}) {
        if (this._local) return await this._local.getBlobStats({ details });
        try {
            const query = new URLSearchParams();
            if (details) query.set('details', '1');
            if (!verifyReferences) query.set('passive', '1');
            const suffix = query.size ? `?${query}` : '';
            const response = await fetch(`${this.apiBase}/blobs/stats${suffix}`);
            if (!response.ok) return null;
            return await response.json();
        } catch (e) {
            console.error('Blob stats error:', e);
            return null;
        }
    }

    async getBlobSize(hash) {
        if (this._local) return await this._local.getBlobSize(hash);
        try {
            const response = await fetch(`${this.apiBase}/blob/${hash}`, { method: 'HEAD' });
            if (!response.ok) return null;
            const size = Number(response.headers.get('content-length'));
            return Number.isSafeInteger(size) && size >= 0 ? size : null;
        } catch {
            return null;
        }
    }

    async cleanupBlobs(options = {}) {
        if (this._local) return await this._local.cleanupBlobs(options);
        try {
            const response = await fetch(`${this.apiBase}/blobs/cleanup`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(options)
            });
            if (!response.ok) return null;
            return await response.json();
        } catch (e) {
            console.error('Blob cleanup error:', e);
            return null;
        }
    }

    async getPartial(hash) {
        if (this._local) return await this._local.getPartial(hash);
        try {
            const response = await fetch(`${this.apiBase}/partial/${hash}`);
            if (!response.ok) return null;
            return await response.json();
        } catch (e) {
            console.error('Partial status error:', e);
            return null;
        }
    }

    async savePartialChunk(hash, seq, chunk, meta = {}, onProgress = null, signal = null) {
        if (typeof meta === 'function') {
            onProgress = meta;
            meta = {};
        }
        if (this._local) {
            return await this._local.savePartialChunk(hash, seq, chunk, meta, onProgress, signal);
        }
        const total = meta.total ?? meta.totalChunks;
        const size = meta.size ?? meta.totalSize;
        const chunkSize = meta.chunkSize;
        const query = new URLSearchParams({
            total: String(total),
            size: String(size),
            chunkSize: String(chunkSize)
        });
        try {
            // _uploadRaw uses POST for normal blobs; partial chunks are PUT.
            // Keep the progress-capable XHR path local because the method differs.
            if (typeof onProgress === 'function' && typeof XMLHttpRequest !== 'undefined') {
                return await new Promise((resolve, reject) => {
                    const xhr = new XMLHttpRequest();
                    xhr.open('PUT', `${this.apiBase}/partial/${hash}/${seq}?${query}`);
                    for (const [name, value] of Object.entries(this._blobHeaders(meta))) {
                        xhr.setRequestHeader(name, value);
                    }
                    xhr.setRequestHeader('X-Grid-Partial-Session', meta.session);
                    xhr.responseType = 'json';
                    xhr.upload.onprogress = (event) => {
                        const progressTotal = event.lengthComputable ? event.total : (chunk?.size ?? chunk?.byteLength ?? null);
                        onProgress({
                            loaded: event.loaded,
                            total: progressTotal,
                            progress: progressTotal ? event.loaded / progressTotal : null
                        });
                    };
                    xhr.onload = () => {
                        const payload = xhr.response || {};
                        if (xhr.status >= 200 && xhr.status < 300) resolve(payload);
                        else {
                            const error = new Error(
                                payload.error || `Chunk upload failed (${xhr.status})`);
                            error.status = xhr.status;
                            reject(error);
                        }
                    };
                    xhr.onerror = () => reject(new Error('Chunk upload failed'));
                    xhr.onabort = () => reject(new Error('Chunk upload aborted'));
                    const abort = () => xhr.abort();
                    signal?.addEventListener?.('abort', abort, { once: true });
                    xhr.onloadend = () => signal?.removeEventListener?.('abort', abort);
                    xhr.send(chunk);
                });
            }

            const response = await fetch(`${this.apiBase}/partial/${hash}/${seq}?${query}`, {
                method: 'PUT',
                headers: {
                    ...this._blobHeaders(meta),
                    'X-Grid-Partial-Session': meta.session
                },
                body: chunk,
                signal
            });
            if (!response.ok) {
                return await this._storageFailure(response, 'Chunk upload failed');
            }
            return await response.json();
        } catch (e) {
            console.error('Partial chunk save error:', e);
            return {
                success: false,
                error: e?.message || 'Chunk upload failed',
                ...(Number.isSafeInteger(e?.status) ? { status: e.status } : {}),
                ...(e?.name === 'AbortError' ? { aborted: true } : {})
            };
        }
    }

    async finalizePartial(hash, meta = {}, signal = null) {
        if (this._local) return await this._local.finalizePartial(hash, meta, signal);
        try {
            const response = await fetch(`${this.apiBase}/partial/${hash}/finalize`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-Grid-Partial-Session': meta.session
                },
                body: JSON.stringify(meta),
                signal
            });
            if (!response.ok) {
                return await this._storageFailure(response, 'Partial finalize failed');
            }
            return await response.json();
        } catch (e) {
            console.error('Partial finalize error:', e);
            return {
                success: false,
                error: e?.message || 'Partial finalize failed',
                ...(Number.isSafeInteger(e?.status) ? { status: e.status } : {}),
                ...(e?.name === 'AbortError' ? { aborted: true } : {})
            };
        }
    }

    async deletePartial(hash, session = crypto.randomUUID()) {
        if (this._local) return await this._local.deletePartial(hash, session);
        try {
            const response = await fetch(`${this.apiBase}/partial/${hash}`, {
                method: 'DELETE',
                headers: { 'X-Grid-Partial-Session': session }
            });
            return response.ok;
        } catch (e) {
            console.error('Partial delete error:', e);
            return false;
        }
    }

    // --- User Settings with Defaults ---

    // Default user settings - used when file is missing or incomplete
    static get USER_SETTINGS_DEFAULTS() {
        return {
            discoverable: true,
            startupLocation: 'layer0',
            doubleClickMouseLook: true,
            showTargetingReticle: true,
            showThirdPersonTargetingReticle: true,
            cameraFov: 75,
            cameraMode: 'first',
            viewMode: 'spatial',
            flatlandViewHeight: 20,
            thirdPersonPositionOffset: { x: 0, y: 0, z: 4 },
            thirdPersonRotationOffset: { x: 0, y: 0, z: 0 },
            walkMode: false,
            renderQuality: 'auto',
            shadowQuality: 'auto',
            allowSpaceCameraEffects: true,
            allowAuthoredCameras: false,
            allowCustomShaders: false,
            inventoryCopyOnDragOut: true,
            spawnImagesAndPdfsFlat: false,
            maximizeWindowsEdgeToEdge: false,
            autoHideButtons: false,
            desktopFolderButtonGroups: false,
            confirmSingleObjectDelete: false,
            confirmGroupObjectDelete: true,
            selectionDragColor: '#44aaff',
            selectionHighlightColor: '#44aaff',
            friends: [],
            friendRequests: {
                incoming: {},
                outgoing: {}
            },
            blockedUsers: [],
            // Last-known display identity per public key, so people who are
            // offline are still named rather than shown as a raw key.
            knownPeers: []
        };
    }

    _queueUserSettingsTask(task) {
        const result = this._userSettingsQueue.then(task);

        // A failed transaction must not poison the queue for later callers.
        // Keep the caller-facing promise intact while the internal tail always
        // settles successfully.
        this._userSettingsQueue = result.then(
            () => undefined,
            () => undefined
        );
        return result;
    }

    async _readMergedUserSettings() {
        const { ok, content } = await this._readFileResult('user_settings.json');
        const settings = content && typeof content === 'object' && !Array.isArray(content)
            ? content
            : {};
        const defaults = StorageManager.USER_SETTINGS_DEFAULTS;

        return {
            settings: { ...defaults, ...settings },
            failed: !ok,
            // Defaults are only "missing" from a file we actually read. Filling
            // them in after a failed read would save defaults over real values.
            needsSave: ok && Object.keys(defaults).some(
                (key) => !Object.prototype.hasOwnProperty.call(settings, key)
            )
        };
    }

    // Get user settings, merging with defaults for any missing keys, and say
    // whether those values are real or a stand-in for storage that did not
    // answer. Any caller that will write the file back needs the difference.
    async readUserSettings() {
        return await this._queueUserSettingsTask(async () => {
            try {
                const { settings, needsSave, failed } = await this._readMergedUserSettings();

                // If any keys were missing, save the complete settings while
                // still holding the queue position used for the read.
                if (needsSave) {
                    await this.saveFile('user_settings.json', settings);
                    console.log('[Storage] User settings initialized with defaults:', settings);
                }

                return { settings, failed };
            } catch (e) {
                console.error('getUserSettings error:', e);
                return { settings: StorageManager.USER_SETTINGS_DEFAULTS, failed: true };
            }
        });
    }

    async getUserSettings() {
        return (await this.readUserSettings()).settings;
    }

    // Set a single user setting, preserving others
    async setModuleData(moduleId, key, value) {
        if (typeof moduleId !== 'string' || !/^[a-zA-Z0-9_.-]{1,128}$/.test(moduleId)
            || typeof key !== 'string' || !key) throw new TypeError('A module id and data key are required');
        // Merge each key inside the same queue as all other profile settings
        // writes, so independent keys/modules cannot overwrite each other.
        const snapshot = JSON.parse(JSON.stringify(value));
        return this._queueUserSettingsTask(async () => {
            const { settings, failed } = await this._readMergedUserSettings();
            if (failed) return false;
            const namespace = `moduleData:v1:${moduleId}`;
            const current = settings[namespace];
            const data = current && typeof current === 'object' && !Array.isArray(current) ? current : {};
            settings[namespace] = { ...data, [key]: snapshot };
            const result = await this.saveFile('user_settings.json', settings);
            return !result?.error;
        });
    }

    async setUserSetting(key, value) {
        return await this._queueUserSettingsTask(async () => {
            try {
                const { settings, failed } = await this._readMergedUserSettings();
                if (failed) {
                    // The whole file is rewritten here. Going ahead on values
                    // we could not read would persist defaults over every
                    // other setting; the caller retries instead.
                    console.warn(`[Storage] Skipped user setting "${key}": settings unavailable`);
                    return false;
                }
                settings[key] = value;
                const result = await this.saveFile('user_settings.json', settings);
                if (result?.error) {
                    console.error(`[Storage] User setting "${key}" not saved:`, result.error);
                    return false;
                }
                console.log(`[Storage] User setting saved: ${key} = ${value}`);
                return true;
            } catch (e) {
                console.error('setUserSetting error:', e);
                return false;
            }
        });
    }
}
