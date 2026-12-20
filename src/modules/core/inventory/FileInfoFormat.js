// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import {
    is3DModelType,
    isGaussianSplatType,
    resolveMimeType
} from '../files/FileTypeSupport.js';

// Shared presentation helpers for the file-metadata panes: stored inventory
// items, Prefab roots, and Local Files catalog rows all describe the same
// underlying manifest fields and must read identically.

const IMAGE_PREVIEW_MAX_BYTES = 16 * 1024 * 1024;
const PREVIEW_SOURCE_CACHE = new WeakMap();

function previewSourceCache(grid) {
    let cache = PREVIEW_SOURCE_CACHE.get(grid);
    if (!cache) {
        cache = new Map();
        PREVIEW_SOURCE_CACHE.set(grid, cache);
    }
    return cache;
}

// Resolve local availability once per content hash without using the blob
// HEAD route (which intentionally records a real file access). Re-rendered
// rows share this promise and the browser can reuse the same preview URL.
function resolvePreviewSource(grid, { hash, mediaKind, mimeType, size }) {
    const key = `${mediaKind}:${mimeType}:${hash}`;
    const cache = previewSourceCache(grid);
    if (cache.has(key)) return cache.get(key);

    const files = () => grid.modules.get('core.files')?.api;
    const pending = Promise.resolve(files()?.getLocalStorageStatus?.(hash))
        .then((status) => {
            if (!status?.available) return null;
            const authoritativeSize = Number(status.size ?? size);
            if (mediaKind === 'image'
                && authoritativeSize > IMAGE_PREVIEW_MAX_BYTES) return null;
            const url = files()?.getBlobUrl?.(hash, { preview: true, mimeType });
            return url ? { key, url } : null;
        })
        .catch(() => null);
    cache.set(key, pending);
    pending.then((source) => {
        // Missing/recovered references must be allowed to try again on the
        // next render. Positive entries are stable content-addressed URLs.
        if (!source && cache.get(key) === pending) cache.delete(key);
    });
    return pending;
}

function forgetPreviewSource(grid, key) {
    if (key) previewSourceCache(grid).delete(key);
}

export function formatFileSize(bytes) {
    const value = Number(bytes);
    if (!Number.isFinite(value) || value < 0) return null;
    if (value < 1024) return `${value} bytes`;
    const units = ['KB', 'MB', 'GB', 'TB'];
    let scaled = value;
    let unit = -1;
    do {
        scaled /= 1024;
        unit++;
    } while (scaled >= 1024 && unit < units.length - 1);
    const rounded = scaled >= 100 ? Math.round(scaled) : +scaled.toFixed(1);
    return `${rounded} ${units[unit]} (${value.toLocaleString()} bytes)`;
}

export function formatTimestamp(value) {
    const date = new Date(Number(value));
    return Number.isNaN(date.getTime()) ? null : date.toLocaleString();
}

export function fileKindIcon(mimeType, name = '') {
    const resolved = resolveMimeType(mimeType, name);
    if (resolved.startsWith('image/')) return 'grid:image';
    if (resolved.startsWith('video/')) return 'grid:video';
    if (resolved.startsWith('audio/')) return 'grid:music';
    if (resolved === 'application/pdf') return 'grid:filePdf';
    if (resolved.includes('zip') || resolved.includes('tar') || resolved.includes('rar')) {
        return 'grid:fileZip';
    }
    if (is3DModelType(resolved, name)) return 'grid:model';
    if (resolved.startsWith('text/') || resolved === 'application/json') return 'grid:document';
    return 'grid:file';
}

export function describeFileKind(mimeType, name = '') {
    const resolved = resolveMimeType(mimeType, name);
    const extension = name.includes('.') ? name.split('.').pop().toUpperCase() : '';
    const extensionLabel = extension && extension.length <= 5 ? `${extension} ` : '';
    if (isGaussianSplatType(resolved, name)) {
        return `Gaussian splat${extension ? ` (${extension})` : ''}`;
    }
    if (is3DModelType(resolved, name)) {
        return `3D model${extension ? ` (${extension})` : ''}`;
    }
    if (resolved.startsWith('image/')) return `${extensionLabel}image`;
    if (resolved.startsWith('video/')) return `${extensionLabel}video`;
    if (resolved.startsWith('audio/')) return `${extensionLabel}audio`;
    if (resolved === 'application/pdf') return 'PDF document';
    if (resolved.includes('zip') || resolved.includes('tar') || resolved.includes('rar')) {
        return `${extensionLabel}archive`;
    }
    if (resolved.includes('word') || resolved.includes('document')) return 'Word document';
    if (resolved.includes('sheet') || resolved.includes('excel')) return 'Spreadsheet';
    if (resolved.includes('presentation') || resolved.includes('powerpoint')) {
        return 'Presentation';
    }
    if (resolved === 'application/json') return 'JSON document';
    if (resolved.startsWith('text/')) return `${extensionLabel}text document`;
    return extensionLabel ? `${extensionLabel}file` : (resolved || 'File');
}

// Storage wording shared by stored inventory items and Local Files rows: both
// carry the same storageKind/available/broken triple.
export function describeFileStorageState(data = {}) {
    if (data.broken === true || data.available === false) return 'Unavailable';
    if (data.storageKind === 'reference') return 'Referenced original';
    if (['copy', 'memory', 'owned'].includes(data.storageKind)) {
        return 'Available locally';
    }
    return {
        local: 'Available locally',
        remote: 'Stored remotely',
        transferring: 'Transferring…',
        unavailable: 'Unavailable'
    }[data.state] || null;
}

export function makeCopyable(grid, element, read) {
    element.title = 'Click to copy';
    element.style.cursor = 'pointer';
    element.addEventListener('click', () => {
        globalThis.navigator?.clipboard?.writeText?.(String(read())).then?.(
            () => grid.modules.get('core.ui')?.api?.showNotification?.(
                'Copied to clipboard', 1500),
            () => {}
        );
    });
}

// Swap an icon placeholder for a real thumbnail when the bytes are held
// locally. Images retain a decode-size ceiling; video previews stream a frame
// from the range-capable blob route instead of materializing the whole movie.
// Best effort: any failure or a detached pane leaves the icon in place.
export function attachFilePreview(grid, preview, {
    id = null,
    hash = null,
    name = '',
    mimeType = null,
    size = 0,
    thumbnail = false
} = {}) {
    const resolvedType = resolveMimeType(mimeType, name).toLowerCase();
    const mediaKind = resolvedType.startsWith('image/')
        ? 'image'
        : resolvedType.startsWith('video/')
            ? 'video'
            : null;
    if (!hash || !mediaKind) return;
    preview._disposeFilePreview?.();
    let cancelled = false;
    let observer = null;
    let media = null;

    const dispose = () => {
        cancelled = true;
        observer?.disconnect?.();
        observer = null;
        if (media?.tagName === 'VIDEO') {
            media.removeAttribute?.('src');
            media.load?.();
        }
        if (preview._disposeFilePreview === dispose) delete preview._disposeFilePreview;
    };
    preview._disposeFilePreview = dispose;

    const load = () => {
        observer?.disconnect?.();
        observer = null;
        if (cancelled || !preview.isConnected) return;
        resolvePreviewSource(grid, {
            id,
            hash,
            mediaKind,
            mimeType: resolvedType,
            size
        }).then((source) => {
            if (!source || cancelled || !preview.isConnected) return;

            media = document.createElement(mediaKind === 'image' ? 'img' : 'video');
            if (mediaKind === 'image') media.alt = '';
            media.setAttribute('aria-hidden', 'true');
            media.draggable = false;
            media.style.cssText = thumbnail
                ? 'position:absolute;inset:0;width:100%;height:100%;opacity:0;' +
                    'border-radius:4px;object-fit:cover;pointer-events:none;'
                : 'position:absolute;inset:0;margin:auto;max-width:100%;max-height:120px;' +
                    'opacity:0;border-radius:4px;object-fit:contain;pointer-events:none;';

            let revealed = false;
            const reveal = () => {
                if (revealed || !preview.isConnected) return;
                revealed = true;
                preview.replaceChildren(media);
                media.style.position = '';
                media.style.inset = '';
                media.style.margin = '';
                media.style.opacity = '1';
            };
            const discard = () => {
                forgetPreviewSource(grid, source.key);
                media.remove();
            };

            if (mediaKind === 'image') {
                media.addEventListener('load', reveal, { once: true });
            } else {
                media.muted = true;
                media.playsInline = true;
                media.preload = 'metadata';
                media.disablePictureInPicture = true;
                // loadeddata provides a usable first frame. Asking for a
                // nearby frame after metadata also avoids an all-black title
                // frame without playing the file or producing audio.
                media.addEventListener('loadedmetadata', () => {
                    const duration = Number(media.duration);
                    if (!Number.isFinite(duration) || duration <= 0) return;
                    try {
                        media.currentTime = Math.min(1, Math.max(0.05, duration * 0.01));
                    } catch {}
                }, { once: true });
                media.addEventListener('loadeddata', reveal, { once: true });
                media.addEventListener('seeked', reveal, { once: true });
            }
            media.addEventListener('error', discard, { once: true });

            // Keep the icon visible while the decoder works. If it rejects
            // the file, discard() removes only this transparent candidate.
            preview.style.position ||= 'relative';
            preview.style.overflow ||= 'hidden';
            preview.appendChild(media);
            media.src = source.url;
        });
    };

    if (typeof globalThis.IntersectionObserver === 'function') {
        observer = new IntersectionObserver((entries) => {
            if (entries.some((entry) => entry.target === preview && entry.isIntersecting)) load();
        }, { rootMargin: '160px' });
        observer.observe(preview);
    } else {
        queueMicrotask(load);
    }
    return dispose;
}
