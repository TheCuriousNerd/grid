// Presence and persisted profiles carry metadata only, never URLs or bytes.
export const MAX_AVATAR_BYTES = 1024 * 1024 * 1024;
function normalizeSingleAvatarModel(value) {
    const n = Number(value?.height);
    const height = Number.isFinite(n) ? Math.min(2.4, Math.max(0.8, n)) : 1.7;
    if (value?.kind !== 'vrm' || !/^[a-f0-9]{64}$/.test(value.hash || '')
        || !Number.isSafeInteger(value.size) || value.size <= 0 || value.size > MAX_AVATAR_BYTES) {
        return { kind: 'disc', height, animate: value?.animate !== false };
    }
    return { kind: 'vrm', hash: value.hash, size: value.size,
        name: String(value.name || 'Avatar.vrm').slice(0, 128),
        height, animate: value.animate !== false };
}
export function normalizeAvatarModel(value) {
    const primary = normalizeSingleAvatarModel(value);
    const fallback = normalizeSingleAvatarModel(value?.fallback);
    // One bounded alternate, never a recursive chain or the same model twice.
    if (fallback.kind === 'vrm' && fallback.hash !== primary.hash) primary.fallback = fallback;
    return primary;
}
export function normalizeAvatarMotion(value) {
    return ['idle', 'walk', 'run', 'jump', 'fly'].includes(value) ? value : 'idle';
}
export function playerAvatarMotion(scene) {
    if (!scene) return 'idle';
    const speed = Math.hypot(scene?.velocity?.x || 0, scene?.velocity?.z || 0);
    if (scene?.viewMode !== 'flatland' && !scene?.walkMode) return 'fly';
    if (scene?.viewMode !== 'flatland' && scene?.walkGrounded === false) return 'jump';
    return speed < 0.08 ? 'idle' : speed > (scene?.moveSpeed || 2) * 1.2 ? 'run' : 'walk';
}
