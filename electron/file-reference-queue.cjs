'use strict';

const { randomUUID } = require('node:crypto');

// Large-file ingests are intentionally concurrency-limited and a queued TiB
// file may wait for hours behind earlier work. Keep the user-granted path long
// enough for that queue, while still bounding stale grants (the preload going
// away also drops the queue immediately).
const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_ENTRIES = 4096;

function normalizeCaptureKey(value) {
    if (value === null || value === undefined || value === '') return '';
    if (typeof value !== 'string' || value.length > 64) return null;
    const match = /^(\d+(?:\.\d+)?):(\d+)$/.exec(value);
    if (!match) return null;
    const timestamp = Number(match[1]);
    const itemIndex = Number(match[2]);
    if (!Number.isFinite(timestamp) || timestamp < 0 || timestamp > Number.MAX_SAFE_INTEGER ||
        !Number.isSafeInteger(itemIndex) || itemIndex < 0 || itemIndex > 100000) return null;
    return `${String(timestamp)}:${String(itemIndex)}`;
}

function metadataKey(value, referencePath = null, captureKey = null) {
    if (!value || typeof value !== 'object') return null;
    const normalizedCaptureKey = normalizeCaptureKey(captureKey);
    if (normalizedCaptureKey === null) return null;
    const name = typeof value.name === 'string' ? value.name : null;
    const size = Number(value.size);
    const lastModified = Number(value.lastModified);
    const type = typeof value.type === 'string' ? value.type : '';
    const relativePath = typeof referencePath === 'string' && referencePath.length > 0
        ? referencePath
        : (typeof value.webkitRelativePath === 'string' ? value.webkitRelativePath : '');
    if (name === null || !Number.isSafeInteger(size) || size < 0 ||
        !Number.isFinite(lastModified) || lastModified < 0) return null;
    return JSON.stringify([
        name, size, Math.trunc(lastModified), type, relativePath, normalizedCaptureKey
    ]);
}

function createDroppedFileReferenceQueue({
    now = () => Date.now(),
    ttlMs = DEFAULT_TTL_MS,
    maxEntries = DEFAULT_MAX_ENTRIES
} = {}) {
    const entryLimit = Number.isSafeInteger(maxEntries) && maxEntries > 0
        ? maxEntries
        : DEFAULT_MAX_ENTRIES;
    const grants = [];
    const captures = new Map();
    const prune = () => {
        const cutoff = now() - ttlMs;
        for (let index = grants.length - 1; index >= 0; index--) {
            if (grants[index].createdAt <= cutoff) grants.splice(index, 1);
        }
        for (const [id, capture] of captures) {
            if (capture.createdAt <= cutoff) captures.delete(id);
        }
    };

    const beginCapture = (file, referencePath = null, captureKey = null) => {
        const key = metadataKey(file, referencePath, captureKey);
        if (!key) return null;
        prune();
        if (captures.size >= entryLimit) return null;
        const id = randomUUID();
        captures.set(id, {
            id,
            key,
            createdAt: now(),
            claimed: false,
            cancelled: false
        });
        return id;
    };

    const removeCapture = (id) => {
        const capture = captures.get(id);
        if (!capture) return false;
        captures.delete(id);
        const grantIndex = grants.findIndex((entry) => entry.id === id);
        if (grantIndex >= 0) grants.splice(grantIndex, 1);
        return true;
    };

    return Object.freeze({
        // Start a capture synchronously while the trusted drop event is still
        // on the stack. Pending capture ids preserve DataTransferItem order
        // even when the bounded grant queue must wait for capacity.
        beginCapture,

        // `grant` is intentionally private to the preload's trusted-event
        // listener. Callers of the exposed bridge never provide sourcePath.
        grant(file, sourcePath, referencePath = null, captureId = null, captureKey = null) {
            const key = metadataKey(file, referencePath, captureKey);
            if (!key || typeof sourcePath !== 'string' || sourcePath.length === 0) return false;
            prune();
            let capture = captureId ? captures.get(captureId) : null;
            if (captureId && (!capture || capture.key !== key || capture.cancelled)) return false;
            if (grants.length >= entryLimit) return false;
            if (!capture) {
                captureId = beginCapture(file, referencePath, captureKey);
                capture = captureId ? captures.get(captureId) : null;
            }
            if (!capture) return false;
            grants.push({
                id: capture.id,
                key,
                sourcePath,
                expectedSize: Number(file.size),
                expectedLastModified: Number(file.lastModified),
                createdAt: now()
            });
            return true;
        },

        has(candidate, referencePath = null, captureKey = null) {
            const key = metadataKey(candidate, referencePath, captureKey);
            if (!key) return false;
            prune();
            return grants.some((entry) => entry.key === key);
        },

        claim(candidate, referencePath = null, grantId = null, captureKey = null) {
            const key = metadataKey(candidate, referencePath, captureKey);
            if (!key) return null;
            prune();
            const capture = typeof grantId === 'string' && grantId.length > 0
                ? captures.get(grantId)
                : Array.from(captures.values()).find((entry) =>
                    entry.key === key && !entry.claimed && !entry.cancelled);
            if (!capture || capture.key !== key || capture.cancelled) return null;
            capture.claimed = true;
            return capture.id;
        },

        isCapturePending(captureId) {
            prune();
            const capture = captures.get(captureId);
            return !!capture && !capture.cancelled;
        },

        // Atomically lease one matching grant. A retry presents its opaque id
        // and resolves the same grant; another identical-looking dropped file
        // receives the next unleased entry instead of accidentally sharing a
        // path from another volume.
        acquire(candidate, referencePath = null, grantId = null, captureKey = null) {
            const key = metadataKey(candidate, referencePath, captureKey);
            if (!key) return null;
            prune();
            const index = typeof grantId === 'string' && grantId.length > 0
                ? grants.findIndex((entry) => entry.id === grantId && entry.key === key)
                : grants.findIndex((entry) => entry.key === key && entry.leased !== true);
            if (index < 0) return null;
            const entry = grants[index];
            entry.leased = true;
            return {
                grantId: entry.id,
                sourcePath: entry.sourcePath,
                expectedSize: entry.expectedSize,
                expectedLastModified: entry.expectedLastModified
            };
        },

        release(candidate, referencePath = null, grantId = null, captureKey = null) {
            const key = metadataKey(candidate, referencePath, captureKey);
            if (!key) return false;
            prune();
            const index = typeof grantId === 'string' && grantId.length > 0
                ? grants.findIndex((entry) => entry.id === grantId && entry.key === key)
                : grants.findIndex((entry) => entry.key === key && entry.leased !== true);
            if (index < 0) return false;
            return removeCapture(grants[index].id);
        },

        // Cancellation differs from release: it also marks an as-yet ungranted
        // capture so backpressure cannot later resurrect a failed import.
        cancel(candidate, referencePath = null, grantId = null, captureKey = null) {
            const key = metadataKey(candidate, referencePath, captureKey);
            if (!key) return false;
            prune();
            const capture = typeof grantId === 'string' && grantId.length > 0
                ? captures.get(grantId)
                : Array.from(captures.values()).find((entry) =>
                    entry.key === key && !entry.cancelled);
            if (!capture || capture.key !== key) return false;
            return removeCapture(capture.id);
        },

        clear() {
            grants.length = 0;
            captures.clear();
        }
    });
}

module.exports = {
    createDroppedFileReferenceQueue,
    metadataKey,
    normalizeCaptureKey
};
