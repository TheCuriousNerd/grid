// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
export const AVATAR_LIMITS_SETTING = 'avatarResourceLimits';
const MIB = 1024 * 1024;
export const AVATAR_LIMIT_MAX = Object.freeze({ bytes: 1024 * MIB, elements: 64_000_000,
    textureDimension: 16384, texturePixels: 1024 * MIB, rigScale: 16 });
// Medium accommodates a typical VRoid export, including its repeated morph
// targets. Presets are admission budgets, not mesh simplification settings.
export const AVATAR_QUALITY_PRESETS = Object.freeze({
    low: Object.freeze({ bytes: 16 * MIB, elements: 1_000_000, textureDimension: 2048,
        texturePixels: 32 * MIB, rigScale: 1 }),
    medium: Object.freeze({ bytes: 32 * MIB, elements: 2_000_000, textureDimension: 4096,
        texturePixels: 64 * MIB, rigScale: 2 }),
    high: Object.freeze({ bytes: 512 * MIB, elements: 32_000_000, textureDimension: 8192,
        texturePixels: 256 * MIB, rigScale: 4 })
});
export const AVATAR_LIMIT_DEFAULTS = Object.freeze({
    own: AVATAR_QUALITY_PRESETS.high,
    remote: AVATAR_QUALITY_PRESETS.medium
});
export function avatarQualityPreset(value, own = false) {
    const limits = normalizeAvatarLimits(value, own);
    return Object.keys(AVATAR_QUALITY_PRESETS).find(id =>
        Object.keys(limits).every(key => limits[key] === AVATAR_QUALITY_PRESETS[id][key])) || 'custom';
}
export function normalizeAvatarLimits(value, own = false) {
    const defaults = AVATAR_LIMIT_DEFAULTS[own ? 'own' : 'remote'];
    return Object.fromEntries(Object.keys(defaults).map(key => {
        const n = value?.[key];
        return [key, typeof n === 'number' && Number.isFinite(n) && n >= 0
            ? Math.min(AVATAR_LIMIT_MAX[key], Math.floor(n)) : defaults[key]];
    }));
}
export async function readAvatarLimits(grid, own = false) {
    const settings = await grid.modules.get('core.storage')?.api?.getUserSettings?.();
    return normalizeAvatarLimits(settings?.[AVATAR_LIMITS_SETTING]?.[own ? 'own' : 'remote'], own);
}
