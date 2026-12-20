// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Presentation-only role hints from the space owner's authenticated messages.
// These must never grant editing, administration, or visit access.
export function normalizeAvatarRoleLevels(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    return Object.fromEntries(Object.entries(value).slice(0, 1024).filter(([key, level]) =>
        key.length > 0 && key.length <= 256
        && !['__proto__', 'constructor', 'prototype'].includes(key)
        && (level === 2 || level === 3)));
}

export const MAX_AVATAR_EXEMPT_USERS = 256;
export function normalizeAvatarExemptUsers(value) {
    if (!Array.isArray(value)) return [];
    return [...new Set(value.slice(0, MAX_AVATAR_EXEMPT_USERS)
        .filter((key) => typeof key === 'string')
        .map((key) => key.trim().toLowerCase())
        .filter((key) => /^04[a-f0-9]{128}$/.test(key)))];
}
