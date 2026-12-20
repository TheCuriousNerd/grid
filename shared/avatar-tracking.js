// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
export const AVATAR_TRACKING_GROUPS = Object.freeze([
    ['head', 'Head & neck'], ['torso', 'Chest & spine'], ['hips', 'Hips / pelvis'],
    ['legs', 'Legs & feet'], ['arms', 'Arms & shoulders'], ['hands', 'Wrists'],
    ['fingers', 'Fingers'], ['face', 'Face & eyes']
]);
export const AVATAR_TRACKING_PRESETS = Object.freeze({
    upperBody: { label: 'Upper body + locomotion', hips: false, legs: false },
    fullBody: { label: 'Full body', hips: true, legs: true },
    faceOnly: { label: 'Face only', head: false, torso: false, hips: false, legs: false, arms: false, hands: false, fingers: false }
});

// These are viewer-local input preferences, never avatar appearance or wire data.
export function normalizeAvatarTracking(value = {}) {
    const result = { enabled: value?.enabled !== false };
    result.share = value?.share !== false;
    // VMC recommends original avatar bones; normalized ControlRig output is
    // an explicit sender option and cannot be inferred from a moving pose.
    result.boneSpace = value?.boneSpace === 'normalized' ? 'normalized' : 'raw';
    result.footPlanting = value?.footPlanting !== false;
    for (const [key] of AVATAR_TRACKING_GROUPS) result[key] = typeof value?.[key] === 'boolean' ? value[key] : !['hips', 'legs'].includes(key);
    const number = (key, fallback, max) => typeof value?.[key] === 'number' && Number.isFinite(value[key])
        ? Math.round(Math.min(max, Math.max(0, value[key])) * 1000) / 1000 : fallback;
    result.strength = number('strength', 1, 1);
    result.smoothing = number('smoothing', 0.05, 0.3);
    // Older profiles used one filter for bones and expressions. Preserve that
    // response until the user chooses an independent face amount.
    result.faceSmoothing = number('faceSmoothing', result.smoothing, 0.3);
    result.locomotionSmoothing = number('locomotionSmoothing', 0.5, 1);
    return result;
}

export function avatarTrackingPreset(name) {
    const preset = Object.hasOwn(AVATAR_TRACKING_PRESETS, name) ? AVATAR_TRACKING_PRESETS[name] : AVATAR_TRACKING_PRESETS.upperBody;
    return normalizeAvatarTracking({ ...Object.fromEntries(AVATAR_TRACKING_GROUPS.map(([key]) => [key, true])), ...preset });
}

export function avatarTrackingBoneGroup(name) {
    if (name === 'hips') return 'hips';
    if (/^(left|right)(UpperLeg|LowerLeg|Foot|Toes)$/.test(name)) return 'legs';
    if (/^(left|right)(Shoulder|UpperArm|LowerArm)$/.test(name)) return 'arms';
    if (/^(left|right)Hand$/.test(name)) return 'hands';
    if (/^(left|right)(Thumb|Index|Middle|Ring|Little)/.test(name)) return 'fingers';
    if (['head', 'neck'].includes(name)) return 'head';
    if (['spine', 'chest', 'upperChest'].includes(name)) return 'torso';
    if (['leftEye', 'rightEye', 'jaw'].includes(name)) return 'face';
    return null;
}
