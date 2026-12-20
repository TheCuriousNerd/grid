// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Small public profile payload, shared by persistence and presence boundaries.
export function normalizeAvatarNameLabel(value) {
    const raw = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    return {
        placement: ['above', 'below', 'hidden'].includes(raw.placement) ? raw.placement : 'above',
        distance: typeof raw.distance === 'number' && Number.isFinite(raw.distance)
            ? Math.round(Math.min(2, Math.max(0, raw.distance)) * 100) / 100 : 0.15
    };
}
