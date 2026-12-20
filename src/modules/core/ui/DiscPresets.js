// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { normalizeAvatarDisc } from '../../../core/avatarDisc.js';

// Saved disc configurations.
//
// These live in core.ui's profile-scoped module storage, not in the profile
// itself: a saved disc is a personal library, so it costs nothing on the
// presence payload and nothing is published until one is applied. The
// Cyberdeck's Identity Disk tab and the Identity Disk Builder read and write
// the same list.

export const MAX_DISC_PRESETS = 24;
const STORAGE_KEY = 'discPresets';

export function readDiscPresets(storage) {
    const saved = storage?.get?.(STORAGE_KEY, []);
    if (!Array.isArray(saved)) return [];
    return saved
        .filter((entry) => entry && typeof entry.name === 'string' && entry.disc)
        .slice(0, MAX_DISC_PRESETS)
        .map((entry) => ({
            name: entry.name.slice(0, 32),
            // Re-normalize on read: storage is durable, so a preset saved
            // before a schema field existed has to come back complete.
            disc: normalizeAvatarDisc(entry.disc, entry.disc?.marker || '#6366f1')
        }));
}

export function saveDiscPreset(storage, name, disc) {
    const trimmed = String(name || '').trim().slice(0, 32);
    if (!trimmed) return false;
    const presets = readDiscPresets(storage)
        .filter((entry) => entry.name.toLowerCase() !== trimmed.toLowerCase());
    presets.unshift({ name: trimmed, disc: { ...disc } });
    // No storage is a failed save, not a successful one: callers decide
    // whether something may be replaced by whether this returned true.
    if (typeof storage?.set !== 'function') return false;
    try {
        storage.set(STORAGE_KEY, presets.slice(0, MAX_DISC_PRESETS));
        return true;
    } catch {
        return false;
    }
}

export function deleteDiscPreset(storage, name) {
    const presets = readDiscPresets(storage).filter((entry) => entry.name !== name);
    try {
        if (presets.length) storage?.set?.(STORAGE_KEY, presets);
        else storage?.remove?.(STORAGE_KEY);
        return true;
    } catch {
        return false;
    }
}
