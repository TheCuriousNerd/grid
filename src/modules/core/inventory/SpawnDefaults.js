// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
const AXES = ['x', 'y', 'z'];

function cloneJSON(value, fallback = null) {
    try {
        return JSON.parse(JSON.stringify(value));
    } catch {
        return fallback;
    }
}

function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function normalizePartialVector(raw, { positive = false } = {}) {
    if (!isPlainObject(raw)) return null;
    const vector = {};
    for (const axis of AXES) {
        if (raw[axis] === '' || raw[axis] === null || raw[axis] === undefined) continue;
        const value = Number(raw[axis]);
        if (!Number.isFinite(value) || (positive && value <= 0)) continue;
        vector[axis] = value;
    }
    return Object.keys(vector).length ? vector : null;
}

/**
 * Normalize the optional overrides applied when a stored Inventory item or
 * Prefab is placed. Missing transform axes deliberately remain missing: the
 * placement path fills those axes from its ordinary position/rotation/scale.
 */
export function normalizeSpawnDefaults(raw) {
    if (!isPlainObject(raw)) return null;
    const transform = {};
    const position = normalizePartialVector(raw.transform?.position);
    const rotation = normalizePartialVector(raw.transform?.rotation);
    const scale = normalizePartialVector(raw.transform?.scale, { positive: true });
    if (position) transform.position = position;
    if (rotation) transform.rotation = rotation;
    if (scale) transform.scale = scale;

    const data = isPlainObject(raw.data) ? cloneJSON(raw.data, null) : null;
    const normalized = {};
    if (Object.keys(transform).length) normalized.transform = transform;
    if (data && Object.keys(data).length) normalized.data = data;
    return Object.keys(normalized).length ? normalized : null;
}

export function mergeSpawnDefaults(base, overrides) {
    const left = normalizeSpawnDefaults(base) || {};
    const right = normalizeSpawnDefaults(overrides) || {};
    return normalizeSpawnDefaults({
        transform: {
            position: {
                ...(left.transform?.position || {}),
                ...(right.transform?.position || {})
            },
            rotation: {
                ...(left.transform?.rotation || {}),
                ...(right.transform?.rotation || {})
            },
            scale: {
                ...(left.transform?.scale || {}),
                ...(right.transform?.scale || {})
            }
        },
        data: {
            ...(left.data || {}),
            ...(right.data || {})
        }
    });
}

export function applySpawnData(baseData, defaults) {
    const normalized = normalizeSpawnDefaults(defaults);
    return {
        ...(cloneJSON(baseData, {}) || {}),
        ...(cloneJSON(normalized?.data, {}) || {})
    };
}

export function applySpawnVector(base, overrides, fallback) {
    const result = {};
    for (const axis of AXES) {
        const rawOverride = overrides?.[axis];
        const override = rawOverride === '' || rawOverride === null || rawOverride === undefined
            ? NaN
            : Number(rawOverride);
        const ordinary = Number(base?.[axis]);
        result[axis] = Number.isFinite(override)
            ? override
            : Number.isFinite(ordinary) ? ordinary : fallback[axis];
    }
    return result;
}

export function hasSpawnVector(raw) {
    return AXES.some((axis) => {
        const value = raw?.[axis];
        return value !== '' && value !== null && value !== undefined
            && Number.isFinite(Number(value));
    });
}
