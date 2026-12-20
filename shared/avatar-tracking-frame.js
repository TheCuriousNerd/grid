// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { normalizeVMCFrame } from './vmc.js';

export const TRACKING_FRAME_TTL = 750;
export const TRACKING_SEND_INTERVAL = 50;

// A sampled, already-mixed VRM1 normalized pose, never raw OSC, translations,
// settings, or executable animation data. Only the current avatar may own it.
export function normalizeAvatarTrackingFrame(value) {
    if (value?.version !== 1 || !/^[a-f0-9]{64}$/.test(value.avatarHash || '')) return null;
    const pose = normalizeVMCFrame(value);
    if (!pose || new Set(pose.bones.map(([name]) => name)).size !== pose.bones.length
        || new Set(pose.expressions.map(([name]) => name)).size !== pose.expressions.length) return null;
    return { version: 1, avatarHash: value.avatarHash, ...pose };
}
