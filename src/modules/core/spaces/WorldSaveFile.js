export const WORLD_SAVE_DRAG_MIME = 'application/x-grid-world-save';
export const WORLD_SAVE_FILE_MIME = 'application/vnd.grid.world-save+json';
export const WORLD_SAVE_FILE_EXTENSION = '.grid-save';
export const WORLD_SAVE_FILE_FORMAT = 'grid-world-save';
export const WORLD_SAVE_FILE_VERSION = 1;
export const WORLD_SAVE_FILE_MAX_BYTES = 32 * 1024 * 1024;
export const WORLD_SAVE_PREVIEW_WIDTH = 640;
export const WORLD_SAVE_PREVIEW_HEIGHT = 360;
export const WORLD_SAVE_PREVIEW_MAX_BYTES = 64 * 1024;

const WORLD_SAVE_PREVIEW_MIME_TYPES = new Set(['image/webp', 'image/jpeg']);

function base64ByteLength(value) {
    if (!value || value.length % 4 !== 0) return -1;
    const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
    return (value.length / 4) * 3 - padding;
}

// World-save previews are deliberately narrow data URLs rather than arbitrary
// image URLs. This keeps portable exports self-contained, prevents remote
// fetches/SVG execution, and establishes a hard per-save storage budget.
export function normalizeWorldSavePreview(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;

    const dataUrl = typeof value.dataUrl === 'string' ? value.dataUrl : '';
    if (dataUrl.length > Math.ceil(WORLD_SAVE_PREVIEW_MAX_BYTES * 4 / 3) + 64) return null;
    const match = /^data:(image\/(?:webp|jpeg));base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUrl);
    if (!match || !WORLD_SAVE_PREVIEW_MIME_TYPES.has(match[1])) return null;

    const byteLength = base64ByteLength(match[2]);
    const width = Number(value.width);
    const height = Number(value.height);
    if (byteLength < 1 || byteLength > WORLD_SAVE_PREVIEW_MAX_BYTES
        || !Number.isInteger(width) || width < 1 || width > WORLD_SAVE_PREVIEW_WIDTH
        || !Number.isInteger(height) || height < 1 || height > WORLD_SAVE_PREVIEW_HEIGHT) {
        return null;
    }

    return {
        dataUrl,
        mimeType: match[1],
        width,
        height,
        byteLength
    };
}

export function isWorldSaveFileMeta(meta = {}) {
    const mimeType = String(meta?.mimeType || meta?.type || '').toLowerCase();
    const name = String(meta?.name || '').toLowerCase();
    return mimeType === WORLD_SAVE_FILE_MIME || name.endsWith(WORLD_SAVE_FILE_EXTENSION);
}

export function worldSaveFilename(name = 'World Save') {
    const base = String(name || 'World Save')
        .normalize?.('NFKC') || String(name || 'World Save');
    const safe = base
        .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-')
        .replace(/\s+/g, ' ')
        .replace(/[. ]+$/g, '')
        .trim()
        .slice(0, 120) || 'World Save';
    return safe.toLowerCase().endsWith(WORLD_SAVE_FILE_EXTENSION)
        ? safe
        : `${safe}${WORLD_SAVE_FILE_EXTENSION}`;
}

// SpaceManager exports a serializable descriptor so its core logic stays
// independent of browser File globals. UI drag paths turn that descriptor
// into the same File/Blob object accepted by the normal files pipeline.
export function worldSaveDescriptorToFile(descriptor) {
    if (!descriptor || typeof descriptor.text !== 'string') return null;
    const name = worldSaveFilename(descriptor.name);
    const options = {
        type: WORLD_SAVE_FILE_MIME,
        lastModified: Number.isFinite(descriptor.lastModified)
            ? descriptor.lastModified
            : Date.now()
    };
    if (typeof File === 'function') {
        return new File([descriptor.text], name, options);
    }

    const blob = new Blob([descriptor.text], { type: options.type });
    Object.defineProperties(blob, {
        name: { value: name },
        lastModified: { value: options.lastModified }
    });
    return blob;
}
