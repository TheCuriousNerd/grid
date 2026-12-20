// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import {
    WORLD_SAVE_PREVIEW_HEIGHT,
    WORLD_SAVE_PREVIEW_MAX_BYTES,
    WORLD_SAVE_PREVIEW_WIDTH,
    normalizeWorldSavePreview
} from '../spaces/WorldSaveFile.js';

export const WORLD_SAVE_PREVIEW_INPUT_MAX_BYTES = 12 * 1024 * 1024;

const OUTPUT_MIME_TYPES = ['image/webp', 'image/jpeg'];
const OUTPUT_QUALITIES = [0.78, 0.66, 0.54, 0.42, 0.3];
const OUTPUT_SCALES = [1, 0.8, 0.64, 0.5];

function sourceDimensions(source) {
    const width = Number(source?.videoWidth || source?.naturalWidth || source?.width);
    const height = Number(source?.videoHeight || source?.naturalHeight || source?.height);
    return Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0
        ? { width, height }
        : null;
}

function drawCover(source, canvas, width, height) {
    const dimensions = sourceDimensions(source);
    const context = canvas.getContext?.('2d', { alpha: false });
    if (!dimensions || !context) throw new Error('Preview image could not be decoded');

    canvas.width = width;
    canvas.height = height;
    const sourceAspect = dimensions.width / dimensions.height;
    const targetAspect = width / height;
    let sx = 0;
    let sy = 0;
    let sw = dimensions.width;
    let sh = dimensions.height;
    if (sourceAspect > targetAspect) {
        sw = dimensions.height * targetAspect;
        sx = (dimensions.width - sw) / 2;
    } else if (sourceAspect < targetAspect) {
        sh = dimensions.width / targetAspect;
        sy = (dimensions.height - sh) / 2;
    }

    context.fillStyle = '#111111';
    context.fillRect(0, 0, width, height);
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = 'high';
    context.drawImage(source, sx, sy, sw, sh, 0, 0, width, height);
}

function encodeCanvas(canvas, mimeType, quality) {
    if (typeof canvas?.toBlob !== 'function') return Promise.resolve(null);
    return new Promise((resolve) => {
        canvas.toBlob((blob) => resolve(blob || null), mimeType, quality);
    });
}

async function blobToDataUrl(blob) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = '';
    const chunkSize = 0x8000;
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
    }
    return `data:${blob.type};base64,${btoa(binary)}`;
}

/**
 * Center-crop and encode any browser image source into a bounded 16:9 save
 * thumbnail. Quality and dimensions step down until the hard byte limit is
 * met; an image is never returned above the storage budget.
 */
export async function createWorldSavePreview(source, { documentRef = document } = {}) {
    if (!sourceDimensions(source)) throw new Error('Preview image could not be decoded');
    const canvas = documentRef.createElement('canvas');

    for (const scale of OUTPUT_SCALES) {
        const width = Math.max(1, Math.round(WORLD_SAVE_PREVIEW_WIDTH * scale));
        const height = Math.max(1, Math.round(WORLD_SAVE_PREVIEW_HEIGHT * scale));
        drawCover(source, canvas, width, height);

        for (const mimeType of OUTPUT_MIME_TYPES) {
            for (const quality of OUTPUT_QUALITIES) {
                const blob = await encodeCanvas(canvas, mimeType, quality);
                if (!blob || blob.type !== mimeType || blob.size > WORLD_SAVE_PREVIEW_MAX_BYTES) {
                    continue;
                }
                const preview = normalizeWorldSavePreview({
                    dataUrl: await blobToDataUrl(blob),
                    width,
                    height
                });
                if (preview) return preview;
            }
        }
    }

    throw new Error(`Preview could not be compressed below ${WORLD_SAVE_PREVIEW_MAX_BYTES} bytes`);
}

function loadImageElement(file, documentRef) {
    return new Promise((resolve, reject) => {
        const url = URL.createObjectURL(file);
        const image = documentRef.createElement('img');
        const cleanup = () => URL.revokeObjectURL(url);
        image.onload = () => resolve({ image, cleanup });
        image.onerror = () => {
            cleanup();
            reject(new Error('Preview image could not be decoded'));
        };
        image.src = url;
    });
}

export async function createWorldSavePreviewFromFile(file, { documentRef = document } = {}) {
    if (!file || !String(file.type || '').startsWith('image/')
        || String(file.type || '').toLowerCase() === 'image/svg+xml') {
        throw new Error('Choose a supported raster image');
    }
    if (!Number.isFinite(file.size) || file.size < 1
        || file.size > WORLD_SAVE_PREVIEW_INPUT_MAX_BYTES) {
        throw new Error('Preview source image must be 12 MB or smaller');
    }

    if (typeof createImageBitmap === 'function') {
        const bitmap = await createImageBitmap(file);
        try {
            return await createWorldSavePreview(bitmap, { documentRef });
        } finally {
            bitmap.close?.();
        }
    }

    const loaded = await loadImageElement(file, documentRef);
    try {
        return await createWorldSavePreview(loaded.image, { documentRef });
    } finally {
        loaded.cleanup();
    }
}
