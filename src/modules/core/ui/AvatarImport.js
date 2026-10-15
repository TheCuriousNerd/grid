import { normalizeAvatarModel } from '../../../../shared/avatar-model.js';
import { readAvatarLimits } from '../../../../shared/avatar-limits.js';
import { acquireAvatarModel } from '../presence/AvatarModel.js';

// The picker, drop target, and file menus all validate before storing or selecting.
export async function prepareVrmAvatar(grid, meta, blob, {
    model = null, store = false, isCurrent = () => true
} = {}) {
    if (!/\.vrm$/i.test(meta?.name || '')) throw new Error('Choose a VRM avatar file');
    if (!blob) throw new Error('Avatar bytes unavailable');
    if (!isCurrent()) return null;
    const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()))]
        .map(byte => byte.toString(16).padStart(2, '0')).join('');
    if (!isCurrent()) return null;
    const next = normalizeAvatarModel({ ...model, ...meta, kind: 'vrm', hash: meta.hash || hash, size: blob.size });
    const lease = await acquireAvatarModel(grid, next, blob, { own: true });
    try {
        if (!isCurrent()) return null;
        if (store) {
            const file = blob.name === meta.name ? blob : new File([blob], meta.name, {
                type: blob.type || meta.mimeType || 'model/vrm', lastModified: meta.lastModified || Date.now()
            });
            meta = await grid.modules.get('core.inventory')?.api?.addFile?.(file);
            if (!meta?.hash) throw new Error('Could not save avatar to inventory');
        }
        return isCurrent() ? { model: normalizeAvatarModel({ ...next, hash: meta.hash || hash, name: meta.name }), meta } : null;
    } finally { lease.release(); }
}

function inventoryHasAvatar(items, hash) {
    return (items || []).some(item => item.isDirectory
        ? inventoryHasAvatar(item.children, hash)
        : item.hash === hash && /\.vrm$/i.test(item.name || ''));
}

export async function importVrmAvatarFile(grid, source, { isCurrent = () => true } = {}) {
    let meta, blob;
    if (source?.kind === 'inventory') {
        const [file] = await grid.modules.get('core.inventory')?.api?.readFiles?.([source.record]) || [];
        if (!file) throw new Error('Inventory avatar bytes unavailable');
        ({ meta, blob } = file);
    } else {
        if (source?.kind === 'world') {
            const entity = grid.modules.get('core.entities')?.api?.get?.(source.entityId);
            if (entity?.type !== 'core:file') throw new Error('VRM file is no longer in this space');
            meta = structuredClone(entity.data);
        } else if (source?.kind === 'local') {
            if (source.file?.available === false) throw new Error('VRM file is unavailable');
            meta = structuredClone(source.file);
        }
        else throw new Error('Choose a Grid VRM file');
        if (!/\.vrm$/i.test(meta?.name || '')) throw new Error('Choose a VRM avatar file');
        const limits = await readAvatarLimits(grid, true);
        if (meta.size > limits.bytes) throw new Error(`VRM exceeds your ${limits.bytes / (1024 * 1024)} MiB avatar limit`);
        if (!isCurrent()) return null;
        blob = await grid.modules.get('core.files')?.api?.ensureBlob?.(source.kind === 'world' ? source.entityId : null, meta);
    }
    if (!isCurrent()) return null;
    // An inventory VRM is already listed. World/local imports reuse matching
    // records instead of adding another copy every time the menu is clicked.
    const store = source.kind !== 'inventory'
        && !inventoryHasAvatar(grid.modules.get('core.inventory')?.api?.getItems?.(), meta.hash);
    return prepareVrmAvatar(grid, meta, blob, { store, isCurrent });
}
