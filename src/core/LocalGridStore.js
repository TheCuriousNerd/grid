// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { createSHA256 } from 'hash-wasm';

// In-browser replacement for the Grid server's /api/storage surface, used when
// the page runs standalone (static host, saved single-file build) and no Node
// server exists. Documents, blobs, and partial transfers live in IndexedDB —
// deliberately not OPFS, which is unavailable from file:// where IndexedDB
// (including Blob values) is not. Method return shapes mirror the server
// routes byte-for-byte where StorageManager forwards them, so callers cannot
// tell which backend answered.

const DB_NAME = 'grid-local-data';
const DB_VERSION = 1;
const STORES = ['documents', 'blobs', 'blobMeta', 'partials', 'partialChunks', 'settings'];

// Same guardrails as server.js: these catalogs are backend-owned and must not
// be reachable through the renderer-facing filename API.
const RESERVED_DOCUMENTS = new Set([
    'blob_metadata.json',
    'blob_references.json',
    'app_settings.json'
]);

// Mirrors the server's one-hour orphan-GC grace so a blob uploaded moments
// before its referencing document saves cannot be collected in between.
const GC_GRACE_MS = 60 * 60 * 1000;
const HASH_CHUNK_BYTES = 8 * 1024 * 1024;
const MAX_PARTIAL_CHUNKS = 1 << 20;

const isValidHash = (hash) => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash);
const isValidPartialSession = (session) => (
    typeof session === 'string' && /^[A-Za-z0-9._~-]{16,128}$/.test(session)
);
const normalizeOrigin = (origin) => (
    origin === 'owned' || origin === 'remote' ? origin : 'unknown'
);
const normalizeSpaceKey = (spaceKey) => (
    typeof spaceKey === 'string' && spaceKey.length > 0 ? spaceKey.slice(0, 512) : null
);

function normalizeBlobContentType(value) {
    if (typeof value !== 'string') return null;
    const normalized = value.split(';', 1)[0].trim().toLowerCase();
    if (normalized.length === 0 || normalized.length > 127) return null;
    return /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(normalized)
        ? normalized
        : null;
}

function publicDocumentName(value) {
    if (typeof value !== 'string' || value.length === 0 || value.length > 255) return null;
    if (value.includes('/') || value.includes('\\') || value.startsWith('.')) return null;
    const normalized = value.toLowerCase();
    for (const reserved of RESERVED_DOCUMENTS) {
        if (normalized === reserved || normalized.startsWith(`${reserved}.`)) return null;
    }
    return value;
}

function parseSafeInteger(value, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) return null;
    return parsed;
}

function bitmapFromBase64(encoded, totalChunks) {
    const bytes = Math.ceil(totalChunks / 8);
    const bitmap = new Uint8Array(bytes);
    try {
        const binary = atob(encoded || '');
        for (let i = 0; i < Math.min(binary.length, bytes); i++) bitmap[i] = binary.charCodeAt(i);
    } catch { /* treated as empty */ }
    return bitmap;
}

function bitmapToBase64(bitmap) {
    let binary = '';
    for (const byte of bitmap) binary += String.fromCharCode(byte);
    return btoa(binary);
}

function bitmapToRanges(encoded, totalChunks) {
    const bitmap = bitmapFromBase64(encoded, totalChunks);
    const ranges = [];
    let start = null;
    for (let seq = 0; seq < totalChunks; seq++) {
        const set = (bitmap[Math.floor(seq / 8)] & (1 << (seq % 8))) !== 0;
        if (set && start === null) start = seq;
        if (!set && start !== null) {
            ranges.push([start, seq - 1]);
            start = null;
        }
    }
    if (start !== null) ranges.push([start, totalChunks - 1]);
    return { ranges, truncated: false };
}

function partialChunkKey(hash, seq) {
    return `${hash}:${String(seq).padStart(8, '0')}`;
}

async function sha256OfBlob(blob, onProgress = null, signal = null) {
    const hasher = await createSHA256();
    hasher.init();
    let offset = 0;
    while (offset < blob.size) {
        if (signal?.aborted) throw new DOMException('Upload aborted', 'AbortError');
        const slice = blob.slice(offset, Math.min(offset + HASH_CHUNK_BYTES, blob.size));
        hasher.update(new Uint8Array(await slice.arrayBuffer()));
        offset += slice.size;
        onProgress?.({
            loaded: offset,
            total: blob.size,
            progress: blob.size > 0 ? offset / blob.size : 1
        });
    }
    return hasher.digest('hex');
}

// One IndexedDB transaction per operation. The store above serializes partial
// mutations per hash, so per-operation transactions cannot interleave a chunk
// write with its metadata update in a way callers could observe.
export class IndexedDbDriver {
    constructor(factory = globalThis.indexedDB) {
        this.factory = factory;
        this._db = null;
    }

    async open() {
        if (this._db) return;
        if (!this.factory) throw new Error('IndexedDB is unavailable in this browser');
        this._db = await new Promise((resolve, reject) => {
            const request = this.factory.open(DB_NAME, DB_VERSION);
            request.onupgradeneeded = () => {
                for (const name of STORES) {
                    if (!request.result.objectStoreNames.contains(name)) {
                        request.result.createObjectStore(name);
                    }
                }
            };
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error || new Error('IndexedDB open failed'));
            request.onblocked = () => reject(new Error('IndexedDB open blocked by another tab'));
        });
    }

    _request(store, mode, run) {
        return new Promise((resolve, reject) => {
            const tx = this._db.transaction(store, mode);
            const request = run(tx.objectStore(store));
            let result;
            request.onsuccess = () => { result = request.result; };
            // Resolve on transaction completion, not request success: a
            // readwrite transaction can still abort after the request
            // succeeded (quota, constraint), and resolving early would report
            // a rolled-back write as durable.
            tx.oncomplete = () => resolve(result);
            tx.onerror = () => reject(tx.error || request.error);
            tx.onabort = () => reject(tx.error || request.error
                || new Error('IndexedDB transaction aborted'));
        });
    }

    get(store, key) { return this._request(store, 'readonly', (s) => s.get(key)); }
    put(store, key, value) { return this._request(store, 'readwrite', (s) => s.put(value, key)); }
    delete(store, key) { return this._request(store, 'readwrite', (s) => s.delete(key)); }
    keys(store) { return this._request(store, 'readonly', (s) => s.getAllKeys()); }

    entries(store) {
        return new Promise((resolve, reject) => {
            const tx = this._db.transaction(store, 'readonly');
            const objectStore = tx.objectStore(store);
            const keysRequest = objectStore.getAllKeys();
            const valuesRequest = objectStore.getAll();
            tx.oncomplete = () => resolve(
                keysRequest.result.map((key, i) => [key, valuesRequest.result[i]]));
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
        });
    }
}

// In-memory driver with the same contract, for Node tests and as a last-resort
// non-durable fallback.
export class MemoryGridStoreDriver {
    constructor() {
        this.stores = new Map(STORES.map((name) => [name, new Map()]));
    }

    async open() { /* nothing to prepare */ }
    async get(store, key) { return this.stores.get(store).get(key); }
    async put(store, key, value) { this.stores.get(store).set(key, value); }
    async delete(store, key) { this.stores.get(store).delete(key); }
    async keys(store) { return [...this.stores.get(store).keys()]; }
    async entries(store) { return [...this.stores.get(store).entries()]; }
}

export class LocalGridStore {
    constructor(driver = new IndexedDbDriver()) {
        this.driver = driver;
        // Blob handles read from IndexedDB are lazy references to the bytes,
        // so keeping every stored blob's handle resident is cheap and is what
        // lets getBlobUrl stay synchronous like its server-URL counterpart.
        this._blobHandles = new Map();
        this._partialQueues = new Map();
    }

    async open() {
        await this.driver.open?.();
        for (const [hash, blob] of await this.driver.entries('blobs')) {
            if (isValidHash(hash) && blob) this._blobHandles.set(hash, blob);
        }
    }

    // Serialize partial-transfer mutations per hash, the browser-side stand-in
    // for the server's runPartialSessionLocked.
    _lockedPartial(hash, run) {
        const previous = this._partialQueues.get(hash) || Promise.resolve();
        const next = previous.then(run, run);
        this._partialQueues.set(hash, next.catch(() => {}));
        return next;
    }

    // --- Documents ---

    async saveDocument(filename, content) {
        if (!filename || !content) return { error: 'Missing filename or content' };
        const safeName = publicDocumentName(filename);
        if (!safeName) return { error: 'Filename is reserved' };
        try {
            // The server stores serialized text and parses on read, so a JSON
            // string saved here must round-trip to its parsed form as well.
            let stored = content;
            if (typeof content === 'object') {
                stored = structuredClone(content);
            } else if (typeof content === 'string') {
                try { stored = JSON.parse(content); } catch { stored = content; }
            }
            await this.driver.put('documents', safeName, {
                content: stored,
                updatedAt: Date.now()
            });
            return { success: true, path: safeName };
        } catch (error) {
            console.error('Local document save error:', error);
            return { error: error?.message || 'Local storage save failed' };
        }
    }

    async readDocumentResult(filename) {
        const safeName = publicDocumentName(filename);
        if (!safeName) return { ok: true, content: null };
        try {
            const record = await this.driver.get('documents', safeName);
            if (record === undefined) return { ok: true, content: null };
            const content = record?.content;
            return {
                ok: true,
                content: typeof content === 'object' && content !== null
                    ? structuredClone(content)
                    : content ?? null
            };
        } catch (error) {
            console.error('Local document read error:', error);
            return { ok: false, content: null };
        }
    }

    async deleteDocument(filename) {
        const safeName = publicDocumentName(filename);
        if (!safeName) return { success: true, deleted: false };
        try {
            const existed = await this.driver.get('documents', safeName) !== undefined;
            if (!existed) return { success: true, deleted: false };
            await this.driver.delete('documents', safeName);
            return { success: true, deleted: true };
        } catch (error) {
            console.error('Local document delete error:', error);
            return { error: error?.message || 'Local storage delete failed' };
        }
    }

    async listDocuments() {
        try {
            return (await this.driver.keys('documents'))
                .filter((name) => publicDocumentName(name));
        } catch (error) {
            console.error('Local document list error:', error);
            return null;
        }
    }

    // --- Blobs (content-addressed by SHA-256) ---

    async _mergeBlobMeta(hash, size, incoming = {}) {
        const previous = await this.driver.get('blobMeta', hash) || {};
        const requestedOrigin = normalizeOrigin(incoming.origin);
        let origin = normalizeOrigin(previous.origin);
        // Owned bytes must never be downgraded into evictable remote cache by
        // a later remote download of the same content.
        if (origin !== 'owned') {
            origin = requestedOrigin === 'owned'
                ? 'owned'
                : (requestedOrigin === 'remote' || origin === 'remote' ? 'remote' : 'unknown');
        }
        const now = Date.now();
        const metadata = {
            size,
            origin,
            spaceKey: incoming.spaceKey !== undefined
                ? normalizeSpaceKey(incoming.spaceKey)
                : normalizeSpaceKey(previous.spaceKey),
            createdAt: Number.isFinite(previous.createdAt) ? previous.createdAt : now,
            lastAccessAt: now
        };
        await this.driver.put('blobMeta', hash, metadata);
        return metadata;
    }

    async _commitBlob(hash, blob, meta) {
        const created = !this._blobHandles.has(hash)
            && await this.driver.get('blobs', hash) === undefined;
        await this.driver.put('blobs', hash, blob);
        await this._mergeBlobMeta(hash, blob.size, meta);
        // Keep the stored copy, never the caller's Blob: a File from a folder
        // stops working once its original is deleted or changed.
        const stored = await this.driver.get('blobs', hash);
        if (!stored) throw new Error('The browser did not keep the file');
        this._blobHandles.set(hash, stored);
        return created;
    }

    async storeBlob(blob, meta = {}, onProgress = null, signal = null) {
        try {
            const hash = await sha256OfBlob(blob, onProgress, signal);
            const created = await this._commitBlob(hash, blob, meta);
            return { success: true, hash, size: blob.size, created };
        } catch (error) {
            console.error('Blob store error:', error);
            return null;
        }
    }

    async saveBlob(hash, blob, meta = {}, onProgress = null, signal = null) {
        try {
            if (!isValidHash(hash)) throw new Error('Invalid hash');
            const actual = await sha256OfBlob(blob, onProgress, signal);
            if (actual !== hash) throw new Error('Content does not match hash');
            await this._commitBlob(hash, blob, meta);
            return true;
        } catch (error) {
            console.error('Blob save error:', error);
            return false;
        }
    }

    async loadBlob(hash) {
        if (!isValidHash(hash)) return null;
        try {
            let blob = this._blobHandles.get(hash) || null;
            if (!blob) {
                blob = await this.driver.get('blobs', hash) || null;
                if (blob) this._blobHandles.set(hash, blob);
            }
            if (blob) await this._touchBlobMeta(hash, blob.size);
            return blob;
        } catch (error) {
            console.error('Blob load error:', error);
            return null;
        }
    }

    async _touchBlobMeta(hash, size) {
        try {
            const previous = await this.driver.get('blobMeta', hash) || {};
            await this.driver.put('blobMeta', hash, {
                size,
                origin: normalizeOrigin(previous.origin),
                spaceKey: normalizeSpaceKey(previous.spaceKey),
                createdAt: Number.isFinite(previous.createdAt) ? previous.createdAt : Date.now(),
                lastAccessAt: Date.now()
            });
        } catch { /* access-time refresh is best effort */ }
    }

    async hasBlob(hash) {
        if (!isValidHash(hash)) return false;
        if (this._blobHandles.has(hash)) return true;
        try {
            return await this.driver.get('blobs', hash) !== undefined;
        } catch {
            return false;
        }
    }

    async getBlobStatus(hash) {
        try {
            const blob = await this.loadBlob(hash);
            if (!blob) {
                return {
                    hash,
                    size: null,
                    storageKind: 'missing',
                    referenced: false,
                    available: false,
                    broken: false,
                    reason: 'not-found'
                };
            }
            const metadata = await this.driver.get('blobMeta', hash) || {};
            return {
                hash,
                size: blob.size,
                storageKind: 'copy',
                referenced: false,
                available: true,
                broken: false,
                reason: null,
                origin: normalizeOrigin(metadata.origin),
                spaceKey: normalizeSpaceKey(metadata.spaceKey)
            };
        } catch {
            return null;
        }
    }

    async revalidateBlobReference(hash) {
        // There are no disk references in the browser: a blob either has a
        // managed copy or is missing, and nothing is repairable.
        const status = await this.getBlobStatus(hash);
        return status ? { ...status, repaired: false } : null;
    }

    async deleteBlob(hash, activeProfileId = null) {
        try {
            const activePrefix = activeProfileId ? `profile_${activeProfileId}_` : null;
            let protectedUsageCount = 0;
            for (const [filename, record] of await this.driver.entries('documents')) {
                if (activePrefix && filename.startsWith(activePrefix)) continue;
                let serialized;
                try {
                    serialized = JSON.stringify(record?.content);
                } catch { continue; }
                if (serialized && serialized.includes(hash)) protectedUsageCount++;
            }
            if (protectedUsageCount > 0) {
                return {
                    success: false,
                    deleted: false,
                    protectedByOtherProfiles: true,
                    protectedUsageCount,
                    error: 'This local file is still used by another profile on this device'
                };
            }
            const hadCopy = this._blobHandles.has(hash)
                || await this.driver.get('blobs', hash) !== undefined;
            let freedBytes = 0;
            if (hadCopy) {
                freedBytes = (await this.driver.get('blobMeta', hash))?.size
                    ?? this._blobHandles.get(hash)?.size ?? 0;
                await this.driver.delete('blobs', hash);
                await this.driver.delete('blobMeta', hash);
                this._blobHandles.delete(hash);
            }
            return {
                success: true,
                deleted: hadCopy,
                deletedCopy: hadCopy,
                deletedReference: false,
                freedBytes
            };
        } catch (error) {
            return {
                success: false,
                deleted: false,
                error: error?.message || 'Local file deletion failed'
            };
        }
    }

    getBlobUrl(hash, { mimeType = null } = {}) {
        const handle = this._blobHandles.get(hash);
        if (!handle) return null;
        const contentType = normalizeBlobContentType(mimeType) || handle.type || '';
        // Every call mints a fresh object URL and ownership passes to the
        // caller: existing UI treats any blob: URL as its own and revokes it
        // after use (image previews), so a shared cached URL would be
        // poisoned by the first such consumer. Re-wrapping composes a new
        // blob by reference; no bytes copy.
        const source = contentType && handle.type !== contentType
            ? new Blob([handle], { type: contentType })
            : handle;
        return URL.createObjectURL(source);
    }

    async loadBlobRange(hash, start, end) {
        try {
            const blob = await this.loadBlob(hash);
            if (!blob || start > blob.size) return null;
            return blob.slice(start, Math.min(end, blob.size));
        } catch (error) {
            console.error('Blob range load error:', error);
            return null;
        }
    }

    async getBlobSize(hash) {
        if (!isValidHash(hash)) return null;
        const blob = this._blobHandles.get(hash)
            || await this.driver.get('blobs', hash).catch(() => null);
        return blob ? blob.size : null;
    }

    async _persistedBlobReferences() {
        const referenced = new Set();
        for (const [, record] of await this.driver.entries('documents')) {
            let serialized;
            try {
                serialized = JSON.stringify(record?.content);
            } catch { continue; }
            if (!serialized) continue;
            for (const match of serialized.matchAll(/[a-f0-9]{64}/g)) {
                referenced.add(match[0]);
            }
        }
        return referenced;
    }

    async gcBlobs(keepHashes, { rollback = [] } = {}) {
        void rollback; // Local uploads carry no rollback capabilities.
        if (!Array.isArray(keepHashes)) return null;
        try {
            const keep = new Set(keepHashes.filter(isValidHash));
            for (const hash of await this._persistedBlobReferences()) keep.add(hash);
            let deleted = 0, deletedBlobs = 0, kept = 0, skippedRecent = 0, skippedRemote = 0;
            for (const [hash, metadata] of await this.driver.entries('blobMeta')) {
                if (!isValidHash(hash)) continue;
                if (keep.has(hash)) {
                    kept++;
                    continue;
                }
                // Remote cache expiry is policy-driven through cleanupBlobs,
                // matching the server's split between the two collectors.
                if (normalizeOrigin(metadata?.origin) === 'remote') {
                    skippedRemote++;
                    continue;
                }
                const newestUse = Math.max(metadata?.lastAccessAt || 0, metadata?.createdAt || 0);
                if (Date.now() - newestUse < GC_GRACE_MS) {
                    skippedRecent++;
                    continue;
                }
                await this.driver.delete('blobs', hash);
                await this.driver.delete('blobMeta', hash);
                this._blobHandles.delete(hash);
                deleted++;
                deletedBlobs++;
            }
            return {
                deleted,
                deletedBlobs,
                deletedReferences: 0,
                kept,
                skippedRecent,
                skippedRemote
            };
        } catch (error) {
            console.error('Blob GC error:', error);
            return null;
        }
    }

    async _listPartialStatuses(includeDetails) {
        const partials = [];
        for (const [hash, metadata] of await this.driver.entries('partials')) {
            if (!isValidHash(hash) || !metadata) continue;
            partials.push(this._partialStatus(metadata, includeDetails));
        }
        return partials;
    }

    async getBlobStats({ details = false } = {}) {
        try {
            const byOrigin = {
                owned: { count: 0, bytes: 0 },
                remote: { count: 0, bytes: 0 },
                unknown: { count: 0, bytes: 0 }
            };
            const bySpace = Object.create(null);
            const blobs = [];
            for (const [hash, metadata] of await this.driver.entries('blobMeta')) {
                if (!isValidHash(hash) || !metadata) continue;
                const origin = normalizeOrigin(metadata.origin);
                const size = Number.isSafeInteger(metadata.size) ? metadata.size : 0;
                byOrigin[origin].count++;
                byOrigin[origin].bytes += size;
                if (metadata.spaceKey) {
                    bySpace[metadata.spaceKey] ||= { count: 0, bytes: 0 };
                    bySpace[metadata.spaceKey].count++;
                    bySpace[metadata.spaceKey].bytes += size;
                }
                blobs.push({
                    hash,
                    ...metadata,
                    origin,
                    storageKind: 'copy',
                    referenced: false,
                    available: true,
                    broken: false,
                    reason: null
                });
            }
            const partials = await this._listPartialStatuses(details);
            let partialBytes = 0;
            let partialRemoteBytes = 0;
            for (const partial of partials) {
                partialBytes += partial.downloadedBytes;
                if (normalizeOrigin(partial.origin) !== 'owned') {
                    partialRemoteBytes += partial.downloadedBytes;
                }
            }
            const totalBytes = blobs.reduce((sum, item) => sum + item.size, 0);
            return {
                count: blobs.length,
                totalCount: blobs.length,
                totalBytes,
                ownedBytes: byOrigin.owned.bytes,
                referencedBytes: 0,
                referenceCount: 0,
                brokenReferenceCount: 0,
                remoteBytes: byOrigin.remote.bytes,
                remoteCacheBytes: byOrigin.remote.bytes + partialRemoteBytes,
                byOrigin,
                bySpace,
                partialCount: partials.length,
                partialBytes,
                partialAllocatedBytes: partialBytes,
                entries: details ? blobs : undefined,
                blobs: details ? blobs : undefined,
                references: details ? [] : undefined,
                partials: details ? partials : undefined
            };
        } catch (error) {
            console.error('Blob stats error:', error);
            return null;
        }
    }

    async cleanupBlobs({ keep = [], olderThanMs = 0, targetRemoteBytes } = {}) {
        if (!Array.isArray(keep)) return null;
        const age = parseSafeInteger(olderThanMs);
        const target = targetRemoteBytes === undefined ? 0 : parseSafeInteger(targetRemoteBytes);
        if (age === null || target === null) return null;
        try {
            const keepSet = new Set(keep.filter(isValidHash));
            const cutoff = Date.now() - age;
            let kept = 0, skippedOwned = 0, skippedRecent = 0;
            let remoteBytes = 0;
            const eligible = [];

            for (const [hash, metadata] of await this.driver.entries('blobMeta')) {
                if (!isValidHash(hash) || !metadata) continue;
                if (metadata.origin !== 'remote') {
                    skippedOwned++;
                    continue;
                }
                const size = Number.isSafeInteger(metadata.size) ? metadata.size : 0;
                remoteBytes += size;
                if (keepSet.has(hash)) {
                    kept++;
                } else if ((metadata.lastAccessAt || 0) > cutoff) {
                    skippedRecent++;
                } else {
                    eligible.push({ kind: 'blob', hash, size, lastAccessAt: metadata.lastAccessAt || 0, createdAt: metadata.createdAt || 0 });
                }
            }

            for (const [hash, metadata] of await this.driver.entries('partials')) {
                if (!isValidHash(hash) || !metadata) continue;
                const size = Number.isSafeInteger(metadata.downloadedBytes)
                    ? metadata.downloadedBytes
                    : 0;
                if (normalizeOrigin(metadata.origin) === 'owned') {
                    skippedOwned++;
                    continue;
                }
                remoteBytes += size;
                if (keepSet.has(hash)) {
                    kept++;
                } else if ((metadata.updatedAt || metadata.createdAt || 0) > cutoff) {
                    skippedRecent++;
                } else {
                    eligible.push({
                        kind: 'partial',
                        hash,
                        size,
                        lastAccessAt: metadata.updatedAt || metadata.createdAt || 0,
                        createdAt: metadata.createdAt || 0
                    });
                }
            }

            eligible.sort((a, b) => a.lastAccessAt - b.lastAccessAt
                || a.createdAt - b.createdAt
                || a.hash.localeCompare(b.hash));
            let deleted = 0, deletedBlobs = 0, deletedPartials = 0, deletedBytes = 0;
            for (const candidate of eligible) {
                if (remoteBytes <= target) break;
                if (candidate.kind === 'partial') {
                    await this._removePartial(candidate.hash);
                    deletedPartials++;
                } else {
                    await this.driver.delete('blobs', candidate.hash);
                    await this.driver.delete('blobMeta', candidate.hash);
                    this._blobHandles.delete(candidate.hash);
                    deletedBlobs++;
                }
                remoteBytes -= candidate.size;
                deletedBytes += candidate.size;
                deleted++;
            }
            return {
                deleted,
                deletedBlobs,
                deletedPartials,
                deletedBytes,
                count: deleted,
                removed: deleted,
                freedBytes: deletedBytes,
                bytesFreed: deletedBytes,
                bytes: deletedBytes,
                remainingRemoteBytes: remoteBytes,
                targetRemoteBytes: target,
                kept,
                skippedOwned,
                skippedRecent
            };
        } catch (error) {
            console.error('Blob cleanup error:', error);
            return null;
        }
    }

    // --- Partial (resumable) transfers ---

    _partialStatus(metadata, includeRanges = true) {
        const completed = includeRanges
            ? bitmapToRanges(metadata.bitmap, metadata.totalChunks)
            : { ranges: [], truncated: false };
        return {
            hash: metadata.hash,
            total: metadata.totalChunks,
            totalChunks: metadata.totalChunks,
            size: metadata.totalSize,
            totalSize: metadata.totalSize,
            totalBytes: metadata.totalSize,
            chunkSize: metadata.chunkSize,
            completedChunks: metadata.completedChunks,
            downloadedBytes: metadata.downloadedBytes,
            receivedBytes: metadata.downloadedBytes,
            bitmap: metadata.bitmap,
            chunkBitmap: metadata.bitmap,
            completedBitmap: metadata.bitmap,
            completedRanges: completed.ranges,
            rangesTruncated: completed.truncated,
            origin: normalizeOrigin(metadata.origin),
            spaceKey: metadata.spaceKey ?? null,
            session: metadata.session ?? null,
            createdAt: metadata.createdAt,
            updatedAt: metadata.updatedAt,
            complete: metadata.completedChunks === metadata.totalChunks
        };
    }

    async getPartial(hash) {
        if (!isValidHash(hash)) return null;
        try {
            const metadata = await this.driver.get('partials', hash);
            return metadata ? this._partialStatus(metadata) : null;
        } catch (error) {
            console.error('Partial status error:', error);
            return null;
        }
    }

    async _removePartial(hash) {
        const metadata = await this.driver.get('partials', hash);
        await this.driver.delete('partials', hash);
        for (const key of await this.driver.keys('partialChunks')) {
            if (key.startsWith(`${hash}:`)) await this.driver.delete('partialChunks', key);
        }
        return metadata !== undefined;
    }

    async savePartialChunk(hash, seq, chunk, meta = {}, onProgress = null, signal = null) {
        const failure = (error, status) => ({
            success: false,
            error,
            ...(status ? { status } : {})
        });
        if (!isValidHash(hash)) return failure('Invalid hash', 400);
        if (!isValidPartialSession(meta.session)) {
            return failure('A valid partial session token is required', 400);
        }
        const sequence = parseSafeInteger(seq);
        const total = parseSafeInteger(meta.total ?? meta.totalChunks, { min: 1, max: MAX_PARTIAL_CHUNKS });
        const totalSize = parseSafeInteger(meta.size ?? meta.totalSize);
        const chunkSize = parseSafeInteger(meta.chunkSize, { min: 1 });
        if (sequence === null || total === null || totalSize === null || chunkSize === null ||
            sequence >= total) {
            return failure('Invalid partial chunk metadata', 400);
        }
        if (Math.max(1, Math.ceil(totalSize / chunkSize)) !== total) {
            return failure('total does not match size and chunkSize', 400);
        }
        const expectedSize = sequence === total - 1
            ? totalSize - (sequence * chunkSize)
            : chunkSize;
        const chunkBytes = chunk?.size ?? chunk?.byteLength ?? null;
        if (chunkBytes !== null && chunkBytes !== expectedSize) {
            return failure(`Expected ${expectedSize} chunk bytes`, 400);
        }

        try {
            return await this._lockedPartial(hash, async () => {
                if (signal?.aborted) {
                    return { success: false, error: 'Chunk upload aborted', aborted: true };
                }
                let metadata = await this.driver.get('partials', hash);
                if (metadata && (
                    metadata.totalChunks !== total ||
                    metadata.totalSize !== totalSize ||
                    metadata.chunkSize !== chunkSize
                )) {
                    return failure('Partial metadata does not match existing download', 409);
                }
                if (metadata?.session && metadata.session !== meta.session) {
                    return failure('Partial belongs to a different session', 409);
                }
                if (!metadata) {
                    const now = Date.now();
                    metadata = {
                        hash,
                        totalChunks: total,
                        totalSize,
                        chunkSize,
                        completedChunks: 0,
                        downloadedBytes: 0,
                        bitmap: bitmapToBase64(new Uint8Array(Math.ceil(total / 8))),
                        session: meta.session,
                        origin: meta.origin === 'owned' ? 'owned' : 'remote',
                        spaceKey: normalizeSpaceKey(meta.spaceKey),
                        createdAt: now,
                        updatedAt: now
                    };
                }
                const bitmap = bitmapFromBase64(metadata.bitmap, metadata.totalChunks);
                const mask = 1 << (sequence % 8);
                const alreadyComplete = (bitmap[Math.floor(sequence / 8)] & mask) !== 0;
                if (!alreadyComplete) {
                    const stored = chunk instanceof Blob ? chunk : new Blob([chunk]);
                    await this.driver.put('partialChunks', partialChunkKey(hash, sequence), stored);
                    bitmap[Math.floor(sequence / 8)] |= mask;
                    metadata.bitmap = bitmapToBase64(bitmap);
                    metadata.completedChunks++;
                    metadata.downloadedBytes += expectedSize;
                    metadata.updatedAt = Date.now();
                }
                await this.driver.put('partials', hash, metadata);
                onProgress?.({ loaded: expectedSize, total: expectedSize, progress: 1 });
                return this._partialStatus(metadata, false);
            });
        } catch (error) {
            console.error('Partial chunk save error:', error);
            return failure(error?.message || 'Chunk upload failed');
        }
    }

    async finalizePartial(hash, meta = {}, signal = null) {
        const failure = (error, status) => ({
            success: false,
            error,
            ...(status ? { status } : {})
        });
        if (!isValidHash(hash)) return failure('Invalid hash', 400);
        if (!isValidPartialSession(meta.session)) {
            return failure('A valid partial session token is required', 400);
        }
        try {
            return await this._lockedPartial(hash, async () => {
                const metadata = await this.driver.get('partials', hash);
                if (!metadata) return failure('Partial download not found', 404);
                if (metadata.session && metadata.session !== meta.session) {
                    return failure('Partial belongs to a different session', 409);
                }
                if (metadata.completedChunks !== metadata.totalChunks) {
                    return failure('Partial download is incomplete', 409);
                }
                const parts = [];
                for (let seq = 0; seq < metadata.totalChunks; seq++) {
                    const part = await this.driver.get('partialChunks', partialChunkKey(hash, seq));
                    if (!part) return failure('Partial chunk bitmap is incomplete', 409);
                    parts.push(part);
                }
                const assembled = new Blob(parts);
                if (assembled.size !== metadata.totalSize) {
                    return failure('Partial file size does not match manifest', 409);
                }
                const actualHash = await sha256OfBlob(assembled, null, signal);
                if (actualHash !== hash) {
                    // A complete-but-corrupt partial can never succeed on
                    // retry. Discard it so the next request starts clean.
                    await this._removePartial(hash);
                    return failure('Partial content does not match hash', 400);
                }
                await this._commitBlob(hash, assembled, {
                    origin: ['owned', 'remote', 'unknown'].includes(meta.origin)
                        ? meta.origin
                        : (metadata.origin || 'remote'),
                    spaceKey: meta.spaceKey !== undefined ? meta.spaceKey : metadata.spaceKey
                });
                await this._removePartial(hash);
                return { success: true, hash, size: metadata.totalSize };
            });
        } catch (error) {
            console.error('Partial finalize error:', error);
            return failure(error?.message || 'Partial finalize failed');
        }
    }

    async deletePartial(hash, session) {
        if (!isValidHash(hash) || !isValidPartialSession(session)) return false;
        try {
            return await this._lockedPartial(hash, async () => {
                const metadata = await this.driver.get('partials', hash);
                if (metadata?.session && metadata.session !== session) return false;
                await this._removePartial(hash);
                return true;
            });
        } catch (error) {
            console.error('Partial delete error:', error);
            return false;
        }
    }
}

let activeStore = null;

// The active store is a boot-time singleton: main.js activates it (and awaits
// the blob-handle warm-up that keeps getBlobUrl synchronous) before the engine
// constructs a StorageManager, which reads it via getActiveLocalGridStore.
export function getActiveLocalGridStore() {
    return activeStore;
}

export async function activateLocalGridStore(driver = null) {
    if (activeStore) return activeStore;
    const store = new LocalGridStore(driver || new IndexedDbDriver());
    await store.open();
    activeStore = store;
    return store;
}
