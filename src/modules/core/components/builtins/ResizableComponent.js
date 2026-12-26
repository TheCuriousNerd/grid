// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
const RESIZABLE_TYPE = 'resizable';
const RESIZABLE_VERSION = 1;
const MIN_ALLOWED_SCALE = 0.001;
const MAX_ALLOWED_SCALE = 10000;

function finiteScale(value, fallback) {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : fallback;
}

function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
}

function signedMagnitude(value, signSource, min, max) {
    const sign = signSource < 0 ? -1 : 1;
    return sign * clamp(Math.abs(finiteScale(value, sign * min)), min, max);
}

export function proportionalFactor(current, start, axis, axes = ['x', 'y']) {
    const candidates = [];
    for (const key of axes) {
        if (axis && !axis.includes(key.toUpperCase())) continue;
        const initial = finiteScale(start?.[key], 1);
        const next = finiteScale(current?.[key], initial);
        if (Math.abs(initial) < Number.EPSILON) continue;
        const factor = Math.abs(next / initial);
        if (!Number.isFinite(factor)) continue;
        candidates.push({
            factor,
            distance: Math.abs(Math.log(Math.max(Number.EPSILON, factor)))
        });
    }
    if (!candidates.length) return 1;
    candidates.sort((a, b) => b.distance - a.distance);
    return candidates[0].factor;
}

/**
 * Resolve the first enabled, current, valid Resizable record into the small
 * interaction policy consumed by core.ui. Unknown or future records remain
 * preserved by the component system but never grant a local capability.
 */
export function resolveObjectResizePolicy(components, registry, componentId = null) {
    if (!Array.isArray(components) || typeof registry?.prepare !== 'function') return null;
    for (const raw of components) {
        if (raw?.type !== RESIZABLE_TYPE) continue;
        if (componentId && raw.id !== componentId) continue;
        const prepared = registry.prepare(raw, 'object');
        if (!prepared.known || prepared.unsupportedVersion || prepared.errors.length) continue;
        const component = prepared.component;
        if (component.type !== RESIZABLE_TYPE || component.version !== RESIZABLE_VERSION
            || component.enabled === false) continue;
        const properties = component.properties || {};
        return {
            componentId: component.id,
            resizeMode: properties.resizeMode === 'free' ? 'free' : 'proportional',
            minScale: finiteScale(properties.minScale, 0.05),
            maxScale: finiteScale(properties.maxScale, 1000)
        };
    }
    return null;
}

/**
 * Constrain the scale produced by Three's TransformControls to the planar
 * resize policy. X/Y are the object's local width and height; Z is always
 * restored from the beginning of the handle drag so media keeps its depth.
 */
export function constrainPlanarResizeScale(current, start, policy = {}, axis = '') {
    const min = clamp(
        finiteScale(policy.minScale, 0.05),
        MIN_ALLOWED_SCALE,
        MAX_ALLOWED_SCALE
    );
    const max = clamp(
        finiteScale(policy.maxScale, 1000),
        min,
        MAX_ALLOWED_SCALE
    );
    const initial = {
        x: finiteScale(start?.x, 1),
        y: finiteScale(start?.y, 1),
        z: finiteScale(start?.z, 1)
    };

    if (policy.resizeMode === 'free') {
        return {
            x: signedMagnitude(current?.x, initial.x, min, max),
            y: signedMagnitude(current?.y, initial.y, min, max),
            z: initial.z
        };
    }

    let factor = proportionalFactor(current, initial, axis);
    const startX = Math.max(Number.EPSILON, Math.abs(initial.x));
    const startY = Math.max(Number.EPSILON, Math.abs(initial.y));
    const lower = Math.max(min / startX, min / startY);
    const upper = Math.min(max / startX, max / startY);
    // A malformed authored transform can have an X:Y ratio that no configured
    // bounds can satisfy. Keep its ratio stable without introducing a jump;
    // the next free-mode edit can bring it back inside the configured range.
    if (lower <= upper) factor = clamp(factor, lower, upper);
    else factor = Math.max(Number.EPSILON, factor);

    return {
        x: initial.x * factor,
        y: initial.y * factor,
        z: initial.z
    };
}

export function createResizableComponentDefinition() {
    return {
        type: RESIZABLE_TYPE,
        version: RESIZABLE_VERSION,
        displayName: 'Resizable',
        description: 'Adds a tool for resizing this object.',
        keywords: ['resize', 'size', 'stretch'],
        category: 'Interaction',
        targets: ['object'],
        allowMultiple: false,
        defaultProperties: {
            resizeMode: 'proportional',
            minScale: 0.05,
            maxScale: 1000
        },
        propertySchema: {
            resizeMode: {
                type: 'enum',
                label: 'Resize mode',
                options: [
                    { value: 'proportional', label: 'Preserve proportions' },
                    { value: 'free', label: 'Free width and height' }
                ]
            },
            minScale: {
                type: 'number',
                label: 'Minimum scale',
                min: MIN_ALLOWED_SCALE,
                max: MAX_ALLOWED_SCALE,
                step: 0.01
            },
            maxScale: {
                type: 'number',
                label: 'Maximum scale',
                min: MIN_ALLOWED_SCALE,
                max: MAX_ALLOWED_SCALE,
                step: 0.1
            }
        },
        validate(component) {
            const min = component?.properties?.minScale;
            const max = component?.properties?.maxScale;
            if (Number.isFinite(min) && Number.isFinite(max) && min > max) {
                return {
                    path: 'properties.maxScale',
                    message: 'Maximum scale must be greater than or equal to Minimum scale'
                };
            }
            return [];
        }
    };
}
