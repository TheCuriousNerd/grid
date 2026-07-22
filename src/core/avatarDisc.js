import { splitSerializedColor } from './color.js';

// Avatar positions are body roots shared by presence, physics, and movement.
// The disc itself rests above that root and adds a small visual-only hover bob.
// Camera rigs must use this stable center height rather than the animated child.
export const AVATAR_DISC_CENTER_HEIGHT = 0.3;

export const AVATAR_DISC_STYLES = Object.freeze([
    Object.freeze({
        id: 'classic',
        label: 'Classic',
        description: 'A quiet single identity ring.',
        detail: 20,
        motion: 0
    }),
    Object.freeze({
        id: 'data',
        label: 'Data',
        description: 'Clean concentric tracks inspired by data discs.',
        detail: 52,
        motion: 18
    }),
    Object.freeze({
        id: 'relay',
        label: 'Relay',
        description: 'Dense segmented telemetry with a bright core.',
        detail: 76,
        motion: 34
    }),
    Object.freeze({
        id: 'orbit',
        label: 'Orbit',
        description: 'Asymmetric arcs with more visible motion.',
        detail: 62,
        motion: 58
    })
]);

const STYLE_IDS = new Set(AVATAR_DISC_STYLES.map((style) => style.id));

export const DEFAULT_AVATAR_DISC = Object.freeze({
    style: 'relay',
    body: '#252936',
    accent: null,
    marker: null,
    detail: 76,
    motion: 34
});

function boundedPercent(value, fallback) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return fallback;
    return Math.round(Math.min(100, Math.max(0, numeric)));
}

function byte(value) {
    return Math.min(255, Math.max(0, Math.round(value)));
}

/**
 * Derive a bright secondary color from the identity color. The small channel
 * rotation keeps legacy profiles distinctive without assigning everyone the
 * same cyan accent.
 */
export function deriveAvatarDiscAccent(primaryColor = '#6366f1') {
    const rgb = splitSerializedColor(primaryColor, '#6366f1').rgb;
    const red = parseInt(rgb.slice(1, 3), 16);
    const green = parseInt(rgb.slice(3, 5), 16);
    const blue = parseInt(rgb.slice(5, 7), 16);
    const lift = (value) => byte(value * 0.58 + 107);
    return `#${[lift(green), lift(blue), lift(red)]
        .map((value) => value.toString(16).padStart(2, '0')).join('')}`;
}

/**
 * Public/network-safe avatar-disc schema. Keeping it tiny and normalized
 * makes it suitable for encrypted profiles and the 10 Hz presence payload.
 */
export function normalizeAvatarDisc(value, primaryColor = '#6366f1') {
    const raw = value && typeof value === 'object' && !Array.isArray(value)
        ? value
        : {};
    const style = STYLE_IDS.has(raw.style) ? raw.style : DEFAULT_AVATAR_DISC.style;
    const styleDefaults = AVATAR_DISC_STYLES.find((entry) => entry.id === style)
        || AVATAR_DISC_STYLES[2];
    const accent = typeof raw.accent === 'string' && /^#[0-9a-f]{6}$/i.test(raw.accent)
        ? raw.accent.toLowerCase()
        : deriveAvatarDiscAccent(primaryColor);
    const body = typeof raw.body === 'string' && /^#[0-9a-f]{6}$/i.test(raw.body)
        ? raw.body.toLowerCase()
        : DEFAULT_AVATAR_DISC.body;
    const marker = typeof raw.marker === 'string' && /^#[0-9a-f]{6}$/i.test(raw.marker)
        ? raw.marker.toLowerCase()
        : splitSerializedColor(primaryColor, '#6366f1').rgb;
    return {
        style,
        body,
        accent,
        marker,
        detail: boundedPercent(raw.detail, styleDefaults.detail),
        motion: boundedPercent(raw.motion, styleDefaults.motion)
    };
}
