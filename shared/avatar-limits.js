export const AVATAR_LIMITS_SETTING = 'avatarResourceLimits';
const MIB = 1024 * 1024;
export const AVATAR_LIMIT_MAX = Object.freeze({ bytes: 1024 * MIB, elements: 64_000_000,
    textureDimension: 16384, texturePixels: 1024 * MIB, rigScale: 16 });
export const AVATAR_LIMIT_DEFAULTS = Object.freeze({
    own: Object.freeze({ bytes: 512 * MIB, elements: 32_000_000, textureDimension: 8192,
        texturePixels: 256 * MIB, rigScale: 4 }),
    remote: Object.freeze({ bytes: 32 * MIB, elements: 2_000_000, textureDimension: 4096,
        texturePixels: 64 * MIB, rigScale: 1 })
});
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
