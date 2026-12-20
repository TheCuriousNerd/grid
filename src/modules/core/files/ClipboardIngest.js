// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
const MIME_EXTENSION_OVERRIDES = Object.freeze({
    'application/epub+zip': 'epub',
    'application/gzip': 'gz',
    'application/json': 'json',
    'application/vrm': 'vrm',
    'application/x-vrm': 'vrm',
    'application/x-spz': 'spz',
    'application/vnd.spz': 'spz',
    'application/x-splat': 'splat',
    'application/x-ksplat': 'ksplat',
    'application/x-sog': 'sog',
    'application/x-rad': 'rad',
    'application/binary': 'bin',
    'application/msword': 'doc',
    'application/octet-stream': 'bin',
    'application/pdf': 'pdf',
    'application/rtf': 'rtf',
    'application/vnd.ms-excel': 'xls',
    'application/vnd.ms-powerpoint': 'ppt',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
    'application/vnd.rar': 'rar',
    'application/vnd.grid.world-save+json': 'grid-save',
    'application/x-7z-compressed': '7z',
    'application/x-tar': 'tar',
    'application/zip': 'zip',
    'audio/flac': 'flac',
    'audio/mpeg': 'mp3',
    'audio/ogg': 'ogg',
    'audio/wav': 'wav',
    'image/apng': 'apng',
    'image/avif': 'avif',
    'image/avif-sequence': 'avifs',
    'image/bmp': 'bmp',
    'image/gif': 'gif',
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/svg+xml': 'svg',
    'image/webp': 'webp',
    'image/x-icon': 'ico',
    'model/fbx': 'fbx',
    'model/gltf+json': 'gltf',
    'model/gltf-binary': 'glb',
    'model/obj': 'obj',
    'model/ply': 'ply',
    'model/stl': 'stl',
    'model/vrm': 'vrm',
    'model/vnd.spz': 'spz',
    'model/spz': 'spz',
    'model/vnd.gaussian-splat': 'splat',
    'model/splat': 'splat',
    'model/vnd.ksplat': 'ksplat',
    'model/vnd.sog': 'sog',
    'model/vnd.rad': 'rad',
    'video/mp4': 'mp4',
    'video/quicktime': 'mov',
    'video/webm': 'webm',
    'video/x-msvideo': 'avi'
});

function cleanMimeType(value = '') {
    return String(value || '').split(';', 1)[0].trim().toLowerCase();
}

function isBlobLike(value) {
    return !!value
        && typeof value === 'object'
        && typeof value.arrayBuffer === 'function'
        && Number.isFinite(Number(value.size));
}

function isTextClipboardType(type) {
    return cleanMimeType(type).startsWith('text/');
}

function clipboardTypePriority(type) {
    const normalized = cleanMimeType(type);
    if (normalized === 'image/gif' || normalized === 'image/apng' ||
        normalized === 'image/avif-sequence') return 0;
    if (normalized.startsWith('video/')) return 1;
    if (normalized.startsWith('audio/')) return 2;
    if (normalized.startsWith('image/')) return 3;
    if (normalized.startsWith('model/')) return 4;
    return 5;
}

export function clipboardExtensionForMimeType(mimeType) {
    const normalized = cleanMimeType(mimeType);
    const known = MIME_EXTENSION_OVERRIDES[normalized];
    if (known) return known;

    const slash = normalized.indexOf('/');
    if (slash < 0) return 'bin';
    const subtype = normalized.slice(slash + 1)
        .replace(/^x-/, '')
        .split('+', 1)[0]
        .replace(/[^a-z0-9.-]/g, '');
    return subtype || 'bin';
}

export function fileFromClipboardBlob(blob, {
    mimeType = blob?.type || '',
    index = 0,
    now = Date.now()
} = {}) {
    if (!isBlobLike(blob)) return null;

    // Keep genuine browser-vended Files intact. In Electron their object
    // identity is the narrow authority webUtils.getPathForFile() needs in
    // order to reference a copied local file without exposing its path.
    if (typeof blob.name === 'string' && blob.name.trim()) return blob;

    const type = cleanMimeType(mimeType) || cleanMimeType(blob.type);
    const suffix = index > 0 ? `-${index + 1}` : '';
    const name = `pasted-${Math.max(0, Math.floor(Number(now) || 0))}${suffix}.` +
        clipboardExtensionForMimeType(type);
    return new File([blob], name, {
        type: type || 'application/octet-stream',
        lastModified: Math.max(0, Math.floor(Number(now) || Date.now()))
    });
}

function snapshotFileList(list) {
    try {
        return Array.from(list || []).filter(isBlobLike);
    } catch {
        return [];
    }
}

// File bytes can be withheld even when the provider advertises a copied file.
// Inspect these representations independently: a protected item list must not
// hide the standard Files type (or vice versa).
export function clipboardAdvertisesFiles(clipboardData) {
    try {
        if (Array.from(clipboardData?.items || []).some(item => item?.kind === 'file')) return true;
    } catch {}
    try {
        if (Array.from(clipboardData?.types || [])
            .some(type => String(type).toLowerCase() === 'files')) return true;
    } catch {}
    try {
        if (clipboardData?.types?.contains?.('Files') === true) return true;
    } catch {}
    return false;
}

/**
 * Snapshot a paste event synchronously. Clipboard/DataTransfer stores can
 * become protected as soon as event dispatch returns, just like OS drag data.
 */
export function snapshotClipboardData(clipboardData) {
    if (!clipboardData) return { files: [], text: '' };

    const directFiles = snapshotFileList(clipboardData.files);
    const itemFiles = [];
    try {
        for (const item of Array.from(clipboardData.items || [])) {
            if (item?.kind !== 'file') continue;
            try {
                const file = item.getAsFile?.();
                if (isBlobLike(file)) itemFiles.push(file);
            } catch {
                // A protected or platform-specific item may be unreadable.
            }
        }
    } catch {
        // Some clipboard implementations expose a non-iterable item list.
    }

    // FileList is the canonical complete list when it is populated. Item
    // access covers screenshots and browsers that leave FileList empty.
    const files = directFiles.length >= itemFiles.length ? directFiles : itemFiles;
    if (files.length) return { files, text: '' };
    if (clipboardAdvertisesFiles(clipboardData)) return { files: [], text: '' };

    let text = '';
    try {
        text = String(clipboardData.getData?.('text/plain') || '');
    } catch {
        // No readable plain-text representation.
    }
    return { files: [], text };
}

function binaryClipboardTypes(types = []) {
    return Array.from(types)
        .map(cleanMimeType)
        .filter((type) => type.includes('/') && !isTextClipboardType(type))
        .sort((a, b) => clipboardTypePriority(a) - clipboardTypePriority(b));
}

/**
 * Read the system clipboard for an explicit UI action. One ClipboardItem can
 * advertise several representations of the same content, so this chooses one
 * richest binary representation per item rather than spawning duplicates.
 */
export async function readClipboardPayload(clipboard, { now = Date.now() } = {}) {
    if (!clipboard) throw new Error('Clipboard access is unavailable');

    if (typeof clipboard.read === 'function') {
        // Do not fall back to readText when this permission-gated rich read
        // fails. A copied OS file is often also represented by its filename;
        // degrading to that text is precisely the wrong object to place.
        const items = await clipboard.read.call(clipboard);
        const files = [];
        const textParts = [];
        let sawUnreadableBinary = false;

        for (const item of Array.from(items || [])) {
            const binaryTypes = binaryClipboardTypes(item?.types);
            let binary = null;
            for (const type of binaryTypes) {
                try {
                    const blob = await item.getType(type);
                    if (!isBlobLike(blob)) continue;
                    binary = fileFromClipboardBlob(blob, {
                        mimeType: type,
                        index: files.length,
                        now
                    });
                    if (binary) break;
                } catch {
                    sawUnreadableBinary = true;
                }
            }
            if (binary) {
                files.push(binary);
                continue;
            }

            if (binaryTypes.length) {
                sawUnreadableBinary = true;
                continue;
            }
            if (!Array.from(item?.types || []).map(cleanMimeType).includes('text/plain')) {
                continue;
            }
            try {
                const text = await item.getType('text/plain');
                const value = await text.text();
                if (value) textParts.push(value);
            } catch {
                // Try other items before deciding the clipboard is empty.
            }
        }

        if (files.length) return { files, text: '' };
        if (sawUnreadableBinary) {
            throw new Error('Clipboard file data could not be read');
        }
        return { files: [], text: textParts.join('\n') };
    }

    if (typeof clipboard.readText === 'function') {
        return {
            files: [],
            text: String(await clipboard.readText.call(clipboard) || '')
        };
    }
    throw new Error('Clipboard access is unavailable');
}
