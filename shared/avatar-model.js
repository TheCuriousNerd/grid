// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Presence and persisted profiles carry metadata only, never URLs or bytes.
export const MAX_AVATAR_BYTES = 1024 * 1024 * 1024;
export const MIN_AVATAR_SCALE = 0.25;
export const MAX_AVATAR_SCALE = 4;
export function normalizeAvatarScale(value) {
    const scale = typeof value === 'number' ? value : NaN;
    return Number.isFinite(scale) ? Math.min(MAX_AVATAR_SCALE, Math.max(MIN_AVATAR_SCALE, scale)) : 1;
}
function normalizeSingleAvatarModel(value) {
    const n = Number(value?.height);
    const height = Number.isFinite(n) ? Math.min(2.4, Math.max(0.8, n)) : 1.7;
    const scale = normalizeAvatarScale(value?.scale);
    if (value?.kind !== 'vrm' || !/^[a-f0-9]{64}$/.test(value.hash || '')
        || !Number.isSafeInteger(value.size) || value.size <= 0 || value.size > MAX_AVATAR_BYTES) {
        return { kind: 'disc', height, scale, animate: value?.animate !== false };
    }
    return { kind: 'vrm', hash: value.hash, size: value.size,
        name: String(value.name || 'Avatar.vrm').slice(0, 128),
        height, scale, animate: value.animate !== false };
}
export function normalizeAvatarModel(value) {
    const primary = normalizeSingleAvatarModel(value);
    const fallback = normalizeSingleAvatarModel(value?.fallback);
    // One bounded alternate, never a recursive chain or the same model twice.
    if (fallback.kind === 'vrm' && fallback.hash !== primary.hash) primary.fallback = fallback;
    return primary;
}
export function getAvatarModelHeight(value) {
    const model = normalizeAvatarModel(value);
    return model.height * model.scale;
}
export const AVATAR_DISC_CROUCH_DROP = 0.08;
export const AVATAR_DISC_CROUCH_SCALE = 0.82;
export const isAvatarCrouching = motion => motion === 'crouch' || motion === 'crouchWalk';

export function normalizeAvatarMotion(value) {
    return ['idle', 'walk', 'run', 'jump', 'fly', 'crouch', 'crouchWalk'].includes(value) ? value : 'idle';
}
export function playerAvatarVelocity(scene) {
    return scene?.walkMode && scene?.viewMode !== 'flatland'
        ? scene.walkInputVelocity ?? scene.velocity
        : scene?.velocity;
}
export function playerAvatarMotion(scene) {
    if (!scene) return 'idle';
    const velocity = playerAvatarVelocity(scene);
    const speed = Math.hypot(velocity?.x || 0, velocity?.z || 0);
    if (scene?.viewMode !== 'flatland' && !scene?.walkMode) return 'fly';
    if (scene?.viewMode !== 'flatland' && scene?.walkGrounded === false) return 'jump';
    if (scene.viewMode !== 'flatland' && scene.crouching) return speed < 0.08 ? 'crouch' : 'crouchWalk';
    return speed < 0.08 ? 'idle' : speed > (scene?.moveSpeed || 2) * 1.2 ? 'run' : 'walk';
}
