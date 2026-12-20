// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { Color, SRGBColorSpace } from 'three';
import {
    isSerializedColor,
    serializeColor,
    splitSerializedColor
} from '../../../core/color.js';

export const GRADIENT_MAX_STOPS = 32;
export const CURVE_MAX_KEYS = 64;

function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function finiteNumber(value, fallback = 0) {
    const numeric = value === null || (typeof value === 'string' && value.trim() === '')
        ? NaN
        : Number(value);
    return Number.isFinite(numeric) ? numeric : fallback;
}

function clamp01(value) {
    return Math.min(1, Math.max(0, value));
}

/**
 * Shared canonical value helpers for structured component property types.
 * The registry validates against these shapes, the editor edits them, and
 * component runtimes evaluate them, so all three must agree on one form:
 *
 * - vector2/vector3: `{ x, y }` / `{ x, y, z }` of finite numbers.
 * - curve: `[{ t, v, inTangent?, outTangent? }]` with `t` in 0..1 ascending.
 *   Tangents are slopes (dv/dt); segments without tangents are linear.
 * - gradient: `[{ t, color }]` with `t` in 0..1 ascending and `color` a
 *   serialized `#RRGGBB` / `#RRGGBBAA` string.
 */
export function normalizeVector2(value, fallback = null) {
    const base = isPlainObject(fallback) ? fallback : {};
    const source = isPlainObject(value) ? value : {};
    return {
        x: finiteNumber(source.x, finiteNumber(base.x, 0)),
        y: finiteNumber(source.y, finiteNumber(base.y, 0))
    };
}

export function normalizeVector3(value, fallback = null) {
    const base = isPlainObject(fallback) ? fallback : {};
    const source = isPlainObject(value) ? value : {};
    return {
        x: finiteNumber(source.x, finiteNumber(base.x, 0)),
        y: finiteNumber(source.y, finiteNumber(base.y, 0)),
        z: finiteNumber(source.z, finiteNumber(base.z, 0))
    };
}

function normalizeCurveKey(key) {
    if (!isPlainObject(key)) return null;
    const t = Number(key.t);
    const v = Number(key.v);
    if (!Number.isFinite(t) || !Number.isFinite(v)) return null;
    const normalized = { t: clamp01(t), v };
    if (Number.isFinite(Number(key.inTangent))) normalized.inTangent = Number(key.inTangent);
    if (Number.isFinite(Number(key.outTangent))) normalized.outTangent = Number(key.outTangent);
    return normalized;
}

export function sanitizeCurve(keys, fallback = []) {
    const source = Array.isArray(keys)
        ? keys
        : Array.isArray(fallback) ? fallback : [];
    return source
        .map(normalizeCurveKey)
        .filter(Boolean)
        .sort((a, b) => a.t - b.t)
        .slice(0, CURVE_MAX_KEYS);
}

export function isValidCurve(keys, { minValue = -Infinity, maxValue = Infinity } = {}) {
    if (!Array.isArray(keys) || keys.length > CURVE_MAX_KEYS) return false;
    const lowerBound = Number.isFinite(minValue) ? minValue : -Infinity;
    const upperBound = Number.isFinite(maxValue) ? maxValue : Infinity;
    let previous = 0;
    for (const key of keys) {
        if (!isPlainObject(key)) return false;
        if (!Number.isFinite(key.t) || key.t < 0 || key.t > 1) return false;
        if (!Number.isFinite(key.v) || key.v < lowerBound || key.v > upperBound) return false;
        if (key.inTangent !== undefined && !Number.isFinite(key.inTangent)) return false;
        if (key.outTangent !== undefined && !Number.isFinite(key.outTangent)) return false;
        if (key.t < previous) return false;
        previous = key.t;
    }
    return true;
}

export function evaluateCurve(keys, t) {
    if (!Array.isArray(keys) || !keys.length) return 0;
    return evaluateSanitizedCurve(sanitizeCurve(keys), t);
}

// Skips the per-call sanitize for callers that hold an already-sanitized key
// list (per-frame runtimes, editor redraw loops): sanitize once, sample many.
export function evaluateSanitizedCurve(sorted, t) {
    if (!Array.isArray(sorted) || !sorted.length) return 0;
    const time = clamp01(finiteNumber(t, 0));
    const first = sorted[0];
    const last = sorted[sorted.length - 1];
    if (sorted.length === 1 || time <= first.t) return first.v;
    if (time >= last.t) return last.v;

    let from = first;
    let to = last;
    for (let index = 0; index < sorted.length - 1; index++) {
        if (time >= sorted[index].t && time <= sorted[index + 1].t) {
            from = sorted[index];
            to = sorted[index + 1];
            break;
        }
    }
    const span = to.t - from.t;
    if (span <= 1e-9) return to.v;
    const u = (time - from.t) / span;
    const hasTangents = from.outTangent !== undefined || to.inTangent !== undefined;
    if (!hasTangents) return from.v + (to.v - from.v) * u;

    // Cubic Hermite with slopes expressed as dv/dt; a missing tangent on
    // either side of the segment falls back to the linear slope so mixed
    // authored/linear keys stay continuous.
    const linearSlope = (to.v - from.v) / span;
    const m0 = (from.outTangent !== undefined ? from.outTangent : linearSlope) * span;
    const m1 = (to.inTangent !== undefined ? to.inTangent : linearSlope) * span;
    const u2 = u * u;
    const u3 = u2 * u;
    return (2 * u3 - 3 * u2 + 1) * from.v
        + (u3 - 2 * u2 + u) * m0
        + (-2 * u3 + 3 * u2) * to.v
        + (u3 - u2) * m1;
}

function normalizeGradientStop(stop) {
    if (!isPlainObject(stop)) return null;
    const t = Number(stop.t);
    if (!Number.isFinite(t) || !isSerializedColor(stop.color)) return null;
    return { t: clamp01(t), color: splitSerializedColor(stop.color).serialized };
}

export function sanitizeGradient(stops, fallback = []) {
    const source = Array.isArray(stops)
        ? stops
        : Array.isArray(fallback) ? fallback : [];
    return source
        .map(normalizeGradientStop)
        .filter(Boolean)
        .sort((a, b) => a.t - b.t);
}

export function isValidGradient(stops) {
    if (!Array.isArray(stops) || !stops.length) return false;
    let previous = 0;
    for (const stop of stops) {
        if (!isPlainObject(stop)) return false;
        if (!Number.isFinite(stop.t) || stop.t < 0 || stop.t > 1) return false;
        if (!isSerializedColor(stop.color)) return false;
        if (stop.t < previous) return false;
        previous = stop.t;
    }
    return true;
}

function colorChannels(serialized) {
    const { rgb, alpha } = splitSerializedColor(serialized);
    return {
        r: Number.parseInt(rgb.slice(1, 3), 16),
        g: Number.parseInt(rgb.slice(3, 5), 16),
        b: Number.parseInt(rgb.slice(5, 7), 16),
        alpha
    };
}

export function evaluateGradient(stops, t, colorSpace = 'srgb') {
    const sorted = sanitizeGradient(stops);
    if (!sorted.length) return '#000000';
    const time = clamp01(finiteNumber(t, 0));
    const first = sorted[0];
    const last = sorted[sorted.length - 1];
    if (sorted.length === 1 || time <= first.t) return first.color;
    if (time >= last.t) return last.color;

    let from = first;
    let to = last;
    for (let index = 0; index < sorted.length - 1; index++) {
        if (time >= sorted[index].t && time <= sorted[index + 1].t) {
            from = sorted[index];
            to = sorted[index + 1];
            break;
        }
    }
    const span = to.t - from.t;
    if (span <= 1e-9) return to.color;
    const u = (time - from.t) / span;
    const a = colorChannels(from.color);
    const b = colorChannels(to.color);
    const mix = (channelA, channelB) => Math.round(channelA + (channelB - channelA) * u);
    let rgb = `#${[mix(a.r, b.r), mix(a.g, b.g), mix(a.b, b.b)]
        .map((channel) => channel.toString(16).padStart(2, '0'))
        .join('')}`;
    if (colorSpace === 'srgb-linear') {
        // Serialized stops are sRGB; interpolate their decoded linear radiance.
        const fromColor = new Color().setRGB(a.r / 255, a.g / 255, a.b / 255, SRGBColorSpace);
        const toColor = new Color().setRGB(b.r / 255, b.g / 255, b.b / 255, SRGBColorSpace);
        rgb = `#${fromColor.lerp(toColor, u).getHexString(SRGBColorSpace)}`;
    }
    return serializeColor(rgb, a.alpha + (b.alpha - a.alpha) * u);
}
