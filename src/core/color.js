// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
const HEX_COLOR_PATTERN = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i;

/**
 * Component colors are serialized as CSS-style #RRGGBB or #RRGGBBAA values.
 * Keeping alpha in the same scalar makes colors portable through component
 * snapshots, action values, templates, and third-party definitions.
 */
export function isSerializedColor(value) {
    return typeof value === 'string' && HEX_COLOR_PATTERN.test(value);
}

export function splitSerializedColor(value, fallback = '#000000') {
    const match = typeof value === 'string' ? value.match(HEX_COLOR_PATTERN) : null;
    const fallbackMatch = typeof fallback === 'string' ? fallback.match(HEX_COLOR_PATTERN) : null;
    const resolved = match || fallbackMatch || '#000000'.match(HEX_COLOR_PATTERN);
    const rgb = `#${resolved[1].toLowerCase()}`;
    const alphaByte = resolved[2] ? Number.parseInt(resolved[2], 16) : 255;
    return {
        rgb,
        alpha: alphaByte / 255,
        alphaByte,
        serialized: alphaByte === 255
            ? rgb
            : `${rgb}${alphaByte.toString(16).padStart(2, '0')}`
    };
}

export function serializeColor(rgb, alpha = 1) {
    const { rgb: normalizedRgb } = splitSerializedColor(rgb);
    const numeric = Number(alpha);
    const normalizedAlpha = Number.isFinite(numeric)
        ? Math.min(1, Math.max(0, numeric))
        : 1;
    const alphaByte = Math.round(normalizedAlpha * 255);
    return alphaByte === 255
        ? normalizedRgb
        : `${normalizedRgb}${alphaByte.toString(16).padStart(2, '0')}`;
}

export function serializedColorToCSS(value, fallback = '#000000') {
    const color = splitSerializedColor(value, fallback);
    return color.alphaByte === 255
        ? color.rgb
        : `${color.rgb}${color.alphaByte.toString(16).padStart(2, '0')}`;
}
