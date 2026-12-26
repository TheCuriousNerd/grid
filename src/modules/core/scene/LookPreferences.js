// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
/**
 * How far the view turns for mouse and touch look. Controllers keep their own
 * per-axis invert in Hardware settings, so neither preference reaches them.
 */
export const LOOK_SENSITIVITY_SETTING = 'lookSensitivity';
export const INVERT_LOOK_Y_SETTING = 'invertLookY';
export const DEFAULT_LOOK_SENSITIVITY = 1;
export const MIN_LOOK_SENSITIVITY = 0.1;
export const MAX_LOOK_SENSITIVITY = 3;

export function normalizeLookSensitivity(value) {
    // Number(null) and Number('') are 0, which is a missing value, not a speed.
    const number = value === null || value === '' ? NaN : Number(value);
    if (!Number.isFinite(number)) return DEFAULT_LOOK_SENSITIVITY;
    return Math.min(MAX_LOOK_SENSITIVITY, Math.max(MIN_LOOK_SENSITIVITY, number));
}

/** Pointer pixels adjusted by the preferences; `device` is passed through as is. */
export function applyLookPreferences(delta, { sensitivity = DEFAULT_LOOK_SENSITIVITY, invertY = false, device = null } = {}) {
    const deviceX = device?.x || 0;
    const deviceY = device?.y || 0;
    return {
        x: (delta.x - deviceX) * sensitivity + deviceX,
        y: (delta.y - deviceY) * sensitivity * (invertY ? -1 : 1) + deviceY
    };
}
