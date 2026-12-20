// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Presence marks only live colocated avatar instances. The token is never saved.
export const ACTIVE_AVATAR = Symbol.for('grid.presence.activeAvatar');
export const avatarEntityId = publicKey => `avatar-${publicKey}`;
export const isActiveAvatar = object => object?.type === 'core:avatar' && object[ACTIVE_AVATAR] === true;
export function isOwnAvatar(grid, object) {
    const key = grid.modules.get('core.users')?.api?.getCurrentUser?.()?.publicKey;
    return isActiveAvatar(object) && object.data?.localUser === true && !!key && object.data.publicKey === key;
}
export function attachmentTargetInScope(object, ids, options = {}) {
    if (object?.type === 'core:avatar') return options.allowAvatars !== false && isActiveAvatar(object);
    return !!object && (!(ids instanceof Set) || ids.has(object.id));
}
