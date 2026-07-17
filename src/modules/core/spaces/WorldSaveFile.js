export const WORLD_SAVE_DRAG_MIME = 'application/x-grid-world-save';
export const WORLD_SAVE_FILE_MIME = 'application/vnd.grid.world-save+json';
export const WORLD_SAVE_FILE_EXTENSION = '.grid-save';
export const WORLD_SAVE_FILE_FORMAT = 'grid-world-save';
export const WORLD_SAVE_FILE_VERSION = 1;
export const WORLD_SAVE_FILE_MAX_BYTES = 32 * 1024 * 1024;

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
