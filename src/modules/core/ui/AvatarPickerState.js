// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { normalizeAvatarModel } from '../../../../shared/avatar-model.js';

const HIDDEN_AVATARS_KEY = 'hiddenAvatarHashes';
const isHash = hash => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash);

// This is core.ui's profile-local picker state. Inventory remains the source
// of files; excluding a hash never changes its file records or blob custody.
export function hiddenAvatarHashes(grid) {
    const value = grid.storage?.get?.(HIDDEN_AVATARS_KEY, []);
    return new Set(Array.isArray(value) ? value.filter(isHash) : []);
}

export function setAvatarListed(grid, hash, listed) {
    if (!isHash(hash)) return false;
    const hidden = hiddenAvatarHashes(grid);
    if (hidden.has(hash) === !listed) return true;
    if (listed) hidden.delete(hash); else hidden.add(hash);
    if (!grid.storage?.set || grid.storage.set(HIDDEN_AVATARS_KEY, [...hidden]) === false) {
        throw new Error('Could not save the Cyberdeck avatar list.');
    }
    return true;
}

export function removeAvatarFromCyberdeck(grid, hash) {
    if (!isHash(hash) || grid.ctx?.signal?.aborted) return false;
    const users = grid.modules.get('core.users')?.api;
    const current = users?.getCurrentUser?.()?.avatarModel;
    const wasListed = !hiddenAvatarHashes(grid).has(hash);
    setAvatarListed(grid, hash, false);
    const next = { ...current };
    if (next.kind === 'vrm' && next.hash === hash) next.kind = 'disc';
    if (next.fallback?.hash === hash) next.fallback = null;
    try {
        if (next.kind !== current?.kind || next.fallback !== current?.fallback) {
            if (!users?.updateProfile) throw new Error('Avatar settings are unavailable.');
            if (users.updateProfile({ avatarModel: normalizeAvatarModel(next) }) === false) {
                throw new Error('Could not update the selected avatar.');
            }
        }
    } catch (error) {
        if (wasListed) setAvatarListed(grid, hash, true);
        throw error;
    }
    return true;
}
