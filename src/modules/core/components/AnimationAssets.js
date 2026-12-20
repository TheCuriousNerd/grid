// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import {
    serializeColor,
    splitSerializedColor
} from '../../../core/color.js';

export const ANIMATION_CLIP_VERSION = 1;
export const ANIMATION_SOURCE_LIBRARY_VERSION = 1;
export const TIMELINE_ASSET_VERSION = 1;

export const ANIMATION_CLOCKS = Object.freeze([
    'scaled',
    'fixed',
    'real',
    'replicated'
]);

export const ANIMATION_VALUE_TYPES = Object.freeze([
    'number',
    'boolean',
    'string',
    'color',
    'vector2',
    'vector3',
    'quaternion'
]);

export const ANIMATION_INTERPOLATIONS = Object.freeze(['step', 'linear', 'cubic']);
export const ANIMATION_BLEND_MODES = Object.freeze(['override', 'additive']);
export const TIMELINE_TRACK_KINDS = Object.freeze([
    'clip',
    'camera',
    'model-animation',
    'audio',
    'action',
    'marker',
    'timeline'
]);

/**
 * Tier 13 deliberately starts with conservative, inspectable bounds. They are
 * format limits as well as runtime limits: importing an oversized record must
 * fail before a scheduler task or preview lease is created.
 */
export const ANIMATION_LIMITS = Object.freeze({
    maxDuration: 86_400,
    maxClips: 64,
    maxTimelines: 32,
    maxTracksPerClip: 128,
    maxKeysPerTrack: 256,
    maxEventsPerClip: 128,
    maxLayersPerClip: 32,
    maxTimelineTracks: 256,
    maxNestedDepth: 4,
    maxEvaluationsPerFrame: 2_048,
    maxRuntimeOwners: 256,
    maxRuntimeTargets: 2_048,
    maxCuesPerFrame: 64,
    maxActionsPerCue: 32,
    maxCuePayloadBytes: 16_384,
    maxCueActionsBytes: 65_536,
    maxCueNestingDepth: 32,
    maxDiagnostics: 128,
    maxIdentifierLength: 128,
    maxPathSegments: 32,
    maxStringValueLength: 4_096,
    maxPriority: 10_000
});

const VALUE_TYPE_SET = new Set(ANIMATION_VALUE_TYPES);
const INTERPOLATION_SET = new Set(ANIMATION_INTERPOLATIONS);
const BLEND_MODE_SET = new Set(ANIMATION_BLEND_MODES);
const CLOCK_SET = new Set(ANIMATION_CLOCKS);
const TIMELINE_KIND_SET = new Set(TIMELINE_TRACK_KINDS);
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

function isRecord(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function clone(value, fallback = null) {
    if (value === undefined) return fallback;
    try {
        return structuredClone(value);
    } catch {
        try {
            return JSON.parse(JSON.stringify(value));
        } catch {
            return fallback;
        }
    }
}

function jsonByteLength(text) {
    if (typeof TextEncoder === 'function') return new TextEncoder().encode(text).byteLength;
    return text.length * 2;
}

export function serializeAnimationCueValue(
    value,
    fallback = null,
    maxBytes = ANIMATION_LIMITS.maxCuePayloadBytes
) {
    try {
        const serialized = JSON.stringify(value);
        if (typeof serialized !== 'string' || jsonByteLength(serialized) > maxBytes) {
            return fallback;
        }
        return JSON.parse(serialized);
    } catch {
        return fallback;
    }
}

function validateCueJSON(value, path, errors, maxBytes) {
    const seen = new Set();
    const visit = (entry, entryPath, depth) => {
        if (errors.length >= ANIMATION_LIMITS.maxDiagnostics) return;
        if (entry === null || typeof entry === 'string' || typeof entry === 'boolean') return;
        if (typeof entry === 'number') {
            if (!Number.isFinite(entry)) {
                errors.push(error(entryPath, 'Cue JSON numbers must be finite', 'non-serializable-cue'));
            }
            return;
        }
        if (typeof entry !== 'object') {
            errors.push(error(entryPath, 'Cue values must be JSON serializable', 'non-serializable-cue'));
            return;
        }
        if (depth > ANIMATION_LIMITS.maxCueNestingDepth) {
            errors.push(error(entryPath, 'Cue JSON nesting is too deep', 'cue-nesting-budget'));
            return;
        }
        if (seen.has(entry)) {
            errors.push(error(entryPath, 'Cue JSON cannot contain cycles', 'non-serializable-cue'));
            return;
        }
        const prototype = Object.getPrototypeOf(entry);
        if (!Array.isArray(entry) && prototype !== Object.prototype && prototype !== null) {
            errors.push(error(entryPath, 'Cue values must use plain JSON objects', 'non-serializable-cue'));
            return;
        }
        seen.add(entry);
        if (Array.isArray(entry)) {
            for (let index = 0; index < entry.length; index++) {
                visit(entry[index], `${entryPath}.${index}`, depth + 1);
            }
        } else {
            for (const [key, child] of Object.entries(entry)) {
                visit(child, `${entryPath}.${key}`, depth + 1);
            }
        }
        seen.delete(entry);
    };
    visit(value, path, 0);
    if (errors.some((entry) => entry.path === path
        && entry.code === 'non-serializable-cue')) return;
    try {
        const serialized = JSON.stringify(value);
        if (typeof serialized !== 'string') {
            errors.push(error(path, 'Cue values must be JSON serializable', 'non-serializable-cue'));
        } else if (jsonByteLength(serialized) > maxBytes) {
            errors.push(error(path, `Cue JSON exceeds ${maxBytes} bytes`, 'cue-size-budget'));
        }
    } catch {
        errors.push(error(path, 'Cue values must be JSON serializable', 'non-serializable-cue'));
    }
}

function finite(value, fallback = 0) {
    const numeric = typeof value === 'string' && value.trim() === ''
        ? NaN
        : Number(value);
    return Number.isFinite(numeric) ? numeric : fallback;
}

function clamp(value, minimum, maximum) {
    return Math.min(maximum, Math.max(minimum, value));
}

function identifier(value, fallback = '') {
    const normalized = typeof value === 'string' ? value.trim() : '';
    return normalized && normalized.length <= ANIMATION_LIMITS.maxIdentifierLength
        && IDENTIFIER.test(normalized)
        ? normalized
        : fallback;
}

function error(path, message, code = 'invalid') {
    return { path, message, code };
}

function valueAt(object, path) {
    let value = object;
    for (const segment of path) {
        if (value === null || value === undefined) return undefined;
        value = value[segment];
    }
    return value;
}

function vector(value, dimensions, fallback = 0) {
    const result = {};
    const axes = dimensions === 2 ? ['x', 'y'] : ['x', 'y', 'z'];
    for (const axis of axes) result[axis] = finite(value?.[axis], fallback);
    return result;
}

function quaternion(value) {
    const result = {
        x: finite(value?.x, 0),
        y: finite(value?.y, 0),
        z: finite(value?.z, 0),
        w: finite(value?.w, 1)
    };
    const length = Math.hypot(result.x, result.y, result.z, result.w);
    if (length <= 1e-12) return { x: 0, y: 0, z: 0, w: 1 };
    result.x /= length;
    result.y /= length;
    result.z /= length;
    result.w /= length;
    return result;
}

function valueShapeValid(type, value) {
    if (type === 'number') return Number.isFinite(value);
    if (type === 'boolean') return typeof value === 'boolean';
    if (type === 'string') {
        return typeof value === 'string'
            && value.length <= ANIMATION_LIMITS.maxStringValueLength;
    }
    if (type === 'color') {
        return typeof value === 'string'
            && /^#[a-f0-9]{6}(?:[a-f0-9]{2})?$/i.test(value);
    }
    if (type === 'vector2' || type === 'vector3') {
        const axes = type === 'vector2' ? ['x', 'y'] : ['x', 'y', 'z'];
        return isRecord(value) && axes.every((axis) => Number.isFinite(value[axis]));
    }
    if (type === 'quaternion') {
        return isRecord(value)
            && ['x', 'y', 'z', 'w'].every((axis) => Number.isFinite(value[axis]))
            && Math.hypot(value.x, value.y, value.z, value.w) > 1e-12;
    }
    return false;
}

export function normalizeAnimationValue(type, value) {
    if (type === 'number') return finite(value, 0);
    if (type === 'boolean') return value === true;
    if (type === 'string') return String(value ?? '').slice(0, ANIMATION_LIMITS.maxStringValueLength);
    if (type === 'color') return splitSerializedColor(value, '#000000').serialized;
    if (type === 'vector2') return vector(value, 2);
    if (type === 'vector3') return vector(value, 3);
    if (type === 'quaternion') return quaternion(value);
    return clone(value, value);
}

function normalizeTangent(type, tangent) {
    if (tangent === undefined) return undefined;
    if (type === 'number') return finite(tangent, 0);
    if (type === 'vector2') return vector(tangent, 2);
    if (type === 'vector3') return vector(tangent, 3);
    return undefined;
}

function validateTangent(type, tangent, path, errors) {
    if (tangent === undefined) return;
    if (!['number', 'vector2', 'vector3'].includes(type)
        || !valueShapeValid(type, tangent)) {
        errors.push(error(path, `Tangents are not valid for ${type} tracks`, 'invalid-tangent'));
    }
}

/**
 * Bindings deliberately reuse Tier 8 reference records. `path` is a schema
 * address, never JavaScript source or a dotted expression to evaluate.
 */
export function normalizeAnimationBinding(raw = {}) {
    const target = isRecord(raw.target) ? clone(raw.target, {}) : {};
    const kind = target.kind === 'component' ? 'component' : 'object';
    const scope = ['self', 'space', 'external'].includes(target.scope)
        ? target.scope
        : target.objectId === 'self' || !target.objectId ? 'self' : 'space';
    const normalizedTarget = {
        kind,
        scope,
        state: ['resolved', 'missing', 'external'].includes(target.state)
            ? target.state
            : scope === 'external' ? 'external' : 'resolved'
    };
    if (kind === 'object') {
        normalizedTarget.objectId = String(target.objectId || 'self');
    } else {
        normalizedTarget.objectId = String(target.objectId || 'self');
        normalizedTarget.componentId = String(target.componentId || '');
    }
    const sourcePath = Array.isArray(raw.path)
        ? raw.path
        : typeof raw.path === 'string'
            ? raw.path.split('.').filter(Boolean)
            : [];
    return {
        target: normalizedTarget,
        path: sourcePath.slice(0, ANIMATION_LIMITS.maxPathSegments).map((segment) =>
            typeof segment === 'number' ? segment : String(segment)),
        valueType: VALUE_TYPE_SET.has(raw.valueType) ? raw.valueType : 'number'
    };
}

export function validateAnimationBinding(raw, path = 'binding') {
    const errors = [];
    if (!isRecord(raw)) return [error(path, 'Animation binding must be an object')];
    if (!isRecord(raw.target)) {
        errors.push(error(`${path}.target`, 'Animation binding requires a typed target'));
    } else {
        const target = raw.target;
        if (!['object', 'component'].includes(target.kind)) {
            errors.push(error(`${path}.target.kind`, 'Binding target must be object or component'));
        }
        if (!['self', 'space', 'external'].includes(target.scope)) {
            errors.push(error(`${path}.target.scope`, 'Binding target requires an explicit scope'));
        }
        if (target.kind === 'object' && typeof target.objectId !== 'string') {
            errors.push(error(`${path}.target.objectId`, 'Object binding requires an object ID'));
        }
        if (target.kind === 'component') {
            if (typeof target.componentId !== 'string' || !target.componentId) {
                errors.push(error(
                    `${path}.target.componentId`,
                    'Component binding requires a component ID'
                ));
            }
            if (typeof target.objectId !== 'string') {
                errors.push(error(`${path}.target.objectId`, 'Component binding requires an object ID'));
            }
        }
    }
    if (!Array.isArray(raw.path) || !raw.path.length
        || raw.path.length > ANIMATION_LIMITS.maxPathSegments
        || raw.path.some((segment) => !['string', 'number'].includes(typeof segment))) {
        errors.push(error(
            `${path}.path`,
            `Binding path must contain 1-${ANIMATION_LIMITS.maxPathSegments} string/number segments`
        ));
    }
    if (!VALUE_TYPE_SET.has(raw.valueType)) {
        errors.push(error(`${path}.valueType`, 'Binding has an unsupported value type'));
    }
    return errors;
}

export function animationBindingKey(raw) {
    const binding = normalizeAnimationBinding(raw);
    const target = binding.target.kind === 'component'
        ? `${binding.target.scope}:component:${binding.target.objectId}:${binding.target.componentId}`
        : `${binding.target.scope}:object:${binding.target.objectId}`;
    return `${target}/${binding.path.map((segment) => String(segment)
        .replaceAll('~', '~0').replaceAll('/', '~1')).join('/')}`;
}

function normalizeKey(raw, type, duration) {
    const key = isRecord(raw) ? raw : {};
    const normalized = {
        time: clamp(finite(key.time, 0), 0, duration),
        value: normalizeAnimationValue(type, key.value)
    };
    const inTangent = normalizeTangent(type, key.inTangent);
    const outTangent = normalizeTangent(type, key.outTangent);
    if (inTangent !== undefined) normalized.inTangent = inTangent;
    if (outTangent !== undefined) normalized.outTangent = outTangent;
    return normalized;
}

function normalizeTrack(raw, duration, index) {
    const track = isRecord(raw) ? raw : {};
    const type = VALUE_TYPE_SET.has(track.valueType)
        ? track.valueType
        : VALUE_TYPE_SET.has(track.binding?.valueType)
            ? track.binding.valueType
            : 'number';
    const interpolation = INTERPOLATION_SET.has(track.interpolation)
        ? track.interpolation
        : ['boolean', 'string'].includes(type) ? 'step' : 'linear';
    return {
        id: identifier(track.id, `track-${index + 1}`),
        binding: normalizeAnimationBinding({
            ...(track.binding || {}),
            valueType: type
        }),
        valueType: type,
        interpolation,
        layerId: identifier(track.layerId, 'base'),
        muted: track.muted === true,
        keys: (Array.isArray(track.keys) ? track.keys : [])
            .slice(0, ANIMATION_LIMITS.maxKeysPerTrack)
            .map((key) => normalizeKey(key, type, duration))
            .sort((a, b) => a.time - b.time)
    };
}

function normalizeLayer(raw, index) {
    const layer = isRecord(raw) ? raw : {};
    return {
        id: identifier(layer.id, index === 0 ? 'base' : `layer-${index + 1}`),
        priority: clamp(
            Math.round(finite(layer.priority, index)),
            -ANIMATION_LIMITS.maxPriority,
            ANIMATION_LIMITS.maxPriority
        ),
        weight: clamp(finite(layer.weight, 1), 0, 1),
        blend: BLEND_MODE_SET.has(layer.blend) ? layer.blend : 'override',
        muted: layer.muted === true,
        solo: layer.solo === true,
        mask: Array.isArray(layer.mask)
            ? layer.mask.map((entry) => String(entry)).slice(0, ANIMATION_LIMITS.maxTracksPerClip)
            : []
    };
}

export function normalizeAnimationClip(raw = {}) {
    const duration = clamp(finite(raw.duration, 1), 0.001, ANIMATION_LIMITS.maxDuration);
    const layers = (Array.isArray(raw.layers) && raw.layers.length ? raw.layers : [{ id: 'base' }])
        .slice(0, ANIMATION_LIMITS.maxLayersPerClip)
        .map(normalizeLayer);
    return {
        id: identifier(raw.id, 'clip'),
        version: ANIMATION_CLIP_VERSION,
        name: String(raw.name || raw.id || 'Animation clip').slice(0, 256),
        duration,
        clock: CLOCK_SET.has(raw.clock) ? raw.clock : 'scaled',
        tracks: (Array.isArray(raw.tracks) ? raw.tracks : [])
            .slice(0, ANIMATION_LIMITS.maxTracksPerClip)
            .map((track, index) => normalizeTrack(track, duration, index)),
        layers,
        events: (Array.isArray(raw.events) ? raw.events : [])
            .slice(0, ANIMATION_LIMITS.maxEventsPerClip)
            .map((entry, index) => ({
                id: identifier(entry?.id, `event-${index + 1}`),
                time: clamp(finite(entry?.time, 0), 0, duration),
                name: String(entry?.name || 'event').slice(0, 256),
                payload: serializeAnimationCueValue(
                    entry?.payload,
                    null,
                    ANIMATION_LIMITS.maxCuePayloadBytes
                ),
                actions: Array.isArray(entry?.actions)
                    ? serializeAnimationCueValue(
                        entry.actions.slice(0, ANIMATION_LIMITS.maxActionsPerCue),
                        [],
                        ANIMATION_LIMITS.maxCueActionsBytes
                    )
                    : []
            }))
            .sort((a, b) => a.time - b.time)
    };
}

export function validateAnimationClip(raw, path = 'clip') {
    const errors = [];
    if (!isRecord(raw)) return [error(path, 'Animation clip must be an object')];
    if (raw.version !== ANIMATION_CLIP_VERSION) {
        errors.push(error(
            `${path}.version`,
            `Animation clip version must be ${ANIMATION_CLIP_VERSION}`,
            'unsupported-version'
        ));
    }
    if (!identifier(raw.id)) errors.push(error(`${path}.id`, 'Animation clip requires a stable ID'));
    if (!Number.isFinite(raw.duration) || raw.duration <= 0
        || raw.duration > ANIMATION_LIMITS.maxDuration) {
        errors.push(error(`${path}.duration`, 'Animation clip duration is out of range'));
    }
    if (!CLOCK_SET.has(raw.clock)) {
        errors.push(error(`${path}.clock`, 'Animation clip clock is unsupported'));
    }
    if (!Array.isArray(raw.tracks) || raw.tracks.length > ANIMATION_LIMITS.maxTracksPerClip) {
        errors.push(error(
            `${path}.tracks`,
            `Animation clip supports at most ${ANIMATION_LIMITS.maxTracksPerClip} tracks`
        ));
    }
    if (!Array.isArray(raw.layers) || !raw.layers.length
        || raw.layers.length > ANIMATION_LIMITS.maxLayersPerClip) {
        errors.push(error(
            `${path}.layers`,
            `Animation clip requires 1-${ANIMATION_LIMITS.maxLayersPerClip} layers`
        ));
    }
    const layerIds = new Set();
    for (const [index, layer] of (raw.layers || []).entries()) {
        const layerPath = `${path}.layers.${index}`;
        if (!isRecord(layer) || !identifier(layer.id)) {
            errors.push(error(layerPath, 'Animation layer requires a stable ID'));
            continue;
        }
        if (layerIds.has(layer.id)) errors.push(error(`${layerPath}.id`, 'Animation layer ID is duplicated'));
        layerIds.add(layer.id);
        if (!BLEND_MODE_SET.has(layer.blend)) {
            errors.push(error(`${layerPath}.blend`, 'Animation layer blend mode is unsupported'));
        }
        if (!Number.isFinite(layer.weight) || layer.weight < 0 || layer.weight > 1) {
            errors.push(error(`${layerPath}.weight`, 'Animation layer weight must be between 0 and 1'));
        }
        if (!Number.isInteger(layer.priority)
            || Math.abs(layer.priority) > ANIMATION_LIMITS.maxPriority) {
            errors.push(error(`${layerPath}.priority`, 'Animation layer priority is out of range'));
        }
        if (!Array.isArray(layer.mask)) {
            errors.push(error(`${layerPath}.mask`, 'Animation layer mask must be a track-ID list'));
        }
    }
    const trackIds = new Set();
    for (const [index, track] of (raw.tracks || []).entries()) {
        const trackPath = `${path}.tracks.${index}`;
        if (!isRecord(track) || !identifier(track.id)) {
            errors.push(error(trackPath, 'Animation track requires a stable ID'));
            continue;
        }
        if (trackIds.has(track.id)) errors.push(error(`${trackPath}.id`, 'Animation track ID is duplicated'));
        trackIds.add(track.id);
        errors.push(...validateAnimationBinding(track.binding, `${trackPath}.binding`));
        if (!VALUE_TYPE_SET.has(track.valueType)) {
            errors.push(error(`${trackPath}.valueType`, 'Animation track value type is unsupported'));
        }
        if (track.binding?.valueType !== track.valueType) {
            errors.push(error(
                `${trackPath}.binding.valueType`,
                'Animation binding and track value types must match',
                'binding-type-mismatch'
            ));
        }
        if (!INTERPOLATION_SET.has(track.interpolation)) {
            errors.push(error(`${trackPath}.interpolation`, 'Animation interpolation is unsupported'));
        }
        if (['boolean', 'string'].includes(track.valueType) && track.interpolation !== 'step') {
            errors.push(error(
                `${trackPath}.interpolation`,
                `${track.valueType} tracks require step interpolation`
            ));
        }
        if (track.interpolation === 'cubic'
            && !['number', 'vector2', 'vector3'].includes(track.valueType)) {
            errors.push(error(
                `${trackPath}.interpolation`,
                `Cubic interpolation is unsupported for ${track.valueType}`
            ));
        }
        if (!layerIds.has(track.layerId)) {
            errors.push(error(`${trackPath}.layerId`, 'Animation track references a missing layer'));
        }
        if (!Array.isArray(track.keys) || !track.keys.length
            || track.keys.length > ANIMATION_LIMITS.maxKeysPerTrack) {
            errors.push(error(
                `${trackPath}.keys`,
                `Animation track requires 1-${ANIMATION_LIMITS.maxKeysPerTrack} keys`
            ));
            continue;
        }
        let previous = -Infinity;
        for (const [keyIndex, key] of track.keys.entries()) {
            const keyPath = `${trackPath}.keys.${keyIndex}`;
            if (!isRecord(key) || !Number.isFinite(key.time)
                || key.time < 0 || key.time > raw.duration) {
                errors.push(error(`${keyPath}.time`, 'Animation key time is outside the clip'));
            } else if (key.time < previous) {
                errors.push(error(`${keyPath}.time`, 'Animation keys must be ordered by time'));
            }
            previous = Number(key?.time);
            if (!valueShapeValid(track.valueType, key?.value)) {
                errors.push(error(`${keyPath}.value`, `Animation key is not a valid ${track.valueType}`));
            }
            validateTangent(track.valueType, key?.inTangent, `${keyPath}.inTangent`, errors);
            validateTangent(track.valueType, key?.outTangent, `${keyPath}.outTangent`, errors);
        }
    }
    for (const [index, layer] of (raw.layers || []).entries()) {
        for (const trackId of layer?.mask || []) {
            if (!trackIds.has(trackId)) {
                errors.push(error(
                    `${path}.layers.${index}.mask`,
                    `Animation layer mask references missing track '${trackId}'`
                ));
            }
        }
    }
    if (!Array.isArray(raw.events) || raw.events.length > ANIMATION_LIMITS.maxEventsPerClip) {
        errors.push(error(
            `${path}.events`,
            `Animation clip supports at most ${ANIMATION_LIMITS.maxEventsPerClip} events`
        ));
    }
    const eventIds = new Set();
    for (const [index, eventRecord] of (raw.events || []).entries()) {
        const eventPath = `${path}.events.${index}`;
        if (!isRecord(eventRecord) || !identifier(eventRecord.id)) {
            errors.push(error(eventPath, 'Animation event requires a stable ID'));
            continue;
        }
        if (eventIds.has(eventRecord.id)) errors.push(error(`${eventPath}.id`, 'Animation event ID is duplicated'));
        eventIds.add(eventRecord.id);
        if (!Number.isFinite(eventRecord.time) || eventRecord.time < 0
            || eventRecord.time > raw.duration) {
            errors.push(error(`${eventPath}.time`, 'Animation event is outside the clip'));
        }
        if (typeof eventRecord.name !== 'string' || !eventRecord.name.trim()) {
            errors.push(error(`${eventPath}.name`, 'Animation event requires a name'));
        }
        if (eventRecord.payload !== undefined) {
            validateCueJSON(
                eventRecord.payload,
                `${eventPath}.payload`,
                errors,
                ANIMATION_LIMITS.maxCuePayloadBytes
            );
        }
        const actions = eventRecord.actions ?? [];
        if (!Array.isArray(actions)
            || actions.length > ANIMATION_LIMITS.maxActionsPerCue) {
            errors.push(error(
                `${eventPath}.actions`,
                `Animation event supports at most ${ANIMATION_LIMITS.maxActionsPerCue} actions`,
                'cue-action-budget'
            ));
        } else {
            validateCueJSON(
                actions,
                `${eventPath}.actions`,
                errors,
                ANIMATION_LIMITS.maxCueActionsBytes
            );
        }
    }
    return errors.slice(0, ANIMATION_LIMITS.maxDiagnostics);
}

function linearNumber(a, b, t) {
    return a + (b - a) * t;
}

function cubicNumber(a, b, outTangent, inTangent, timeSpan, t) {
    const linearSlope = timeSpan > 1e-12 ? (b - a) / timeSpan : 0;
    const m0 = finite(outTangent, linearSlope) * timeSpan;
    const m1 = finite(inTangent, linearSlope) * timeSpan;
    const t2 = t * t;
    const t3 = t2 * t;
    return (2 * t3 - 3 * t2 + 1) * a
        + (t3 - 2 * t2 + t) * m0
        + (-2 * t3 + 3 * t2) * b
        + (t3 - t2) * m1;
}

function interpolateColor(a, b, t) {
    const left = splitSerializedColor(a, '#000000');
    const right = splitSerializedColor(b, '#000000');
    const channels = (serialized) => [
        Number.parseInt(serialized.rgb.slice(1, 3), 16),
        Number.parseInt(serialized.rgb.slice(3, 5), 16),
        Number.parseInt(serialized.rgb.slice(5, 7), 16)
    ];
    const l = channels(left);
    const r = channels(right);
    const rgb = `#${l.map((channel, index) =>
        Math.round(linearNumber(channel, r[index], t)).toString(16).padStart(2, '0'))
        .join('')}`;
    return serializeColor(rgb, linearNumber(left.alpha, right.alpha, t));
}

function interpolateVector(type, a, b, t, mode, outTangent, inTangent, span) {
    const axes = type === 'vector2' ? ['x', 'y'] : ['x', 'y', 'z'];
    return Object.fromEntries(axes.map((axis) => [
        axis,
        mode === 'cubic'
            ? cubicNumber(a[axis], b[axis], outTangent?.[axis], inTangent?.[axis], span, t)
            : linearNumber(a[axis], b[axis], t)
    ]));
}

export function interpolateAnimationValue(
    type,
    a,
    b,
    t,
    mode = 'linear',
    options = {}
) {
    const amount = clamp(finite(t, 0), 0, 1);
    if (amount >= 1) return clone(b, b);
    if (mode === 'step' || amount <= 0) return clone(a, a);
    if (type === 'number') {
        return mode === 'cubic'
            ? cubicNumber(
                a,
                b,
                options.outTangent,
                options.inTangent,
                Math.max(0, finite(options.timeSpan, 0)),
                amount
            )
            : linearNumber(a, b, amount);
    }
    if (type === 'vector2' || type === 'vector3') {
        return interpolateVector(
            type,
            a,
            b,
            amount,
            mode,
            options.outTangent,
            options.inTangent,
            Math.max(0, finite(options.timeSpan, 0))
        );
    }
    if (type === 'quaternion') {
        const left = new THREE.Quaternion(a.x, a.y, a.z, a.w).normalize();
        const right = new THREE.Quaternion(b.x, b.y, b.z, b.w).normalize();
        left.slerp(right, amount);
        return { x: left.x, y: left.y, z: left.z, w: left.w };
    }
    if (type === 'color') return interpolateColor(a, b, amount);
    return clone(a, a);
}

export function sampleAnimationTrack(track, time) {
    if (!track || !Array.isArray(track.keys) || !track.keys.length) return undefined;
    const keys = track.keys;
    const sampleTime = finite(time, 0);
    if (keys.length === 1 || sampleTime <= keys[0].time) return clone(keys[0].value, keys[0].value);
    const last = keys.at(-1);
    if (sampleTime >= last.time) return clone(last.value, last.value);
    let left = keys[0];
    let right = last;
    // Binary search keeps large but valid clip assets bounded and predictable.
    let low = 0;
    let high = keys.length - 1;
    while (low + 1 < high) {
        const middle = Math.floor((low + high) / 2);
        if (keys[middle].time <= sampleTime) low = middle;
        else high = middle;
    }
    left = keys[low];
    right = keys[high];
    const span = right.time - left.time;
    const amount = span > 1e-12 ? (sampleTime - left.time) / span : 1;
    return interpolateAnimationValue(
        track.valueType || track.binding?.valueType || 'number',
        left.value,
        right.value,
        amount,
        track.interpolation || 'linear',
        {
            outTangent: left.outTangent,
            inTangent: right.inTangent,
            timeSpan: span
        }
    );
}

function layerAllowsTrack(layer, trackId) {
    return !Array.isArray(layer.mask) || !layer.mask.length || layer.mask.includes(trackId);
}

export function sampleAnimationClip(rawClip, time, options = {}) {
    const clip = options.prepared === true ? rawClip : normalizeAnimationClip(rawClip);
    const solo = clip.layers.some((layer) => layer.solo && !layer.muted);
    const layers = new Map(clip.layers.map((layer) => [layer.id, layer]));
    const contributions = [];
    const diagnostics = [];
    const boundedTime = clamp(finite(time, 0), 0, clip.duration);
    const sortedTracks = [...clip.tracks].sort((a, b) => {
        const left = layers.get(a.layerId)?.priority ?? 0;
        const right = layers.get(b.layerId)?.priority ?? 0;
        return left - right || a.id.localeCompare(b.id);
    });
    for (const track of sortedTracks) {
        const layer = layers.get(track.layerId);
        if (!layer) {
            diagnostics.push(error(`tracks.${track.id}.layerId`, 'Track layer is unavailable', 'missing-layer'));
            continue;
        }
        if (track.muted || layer.muted || (solo && !layer.solo)
            || !layerAllowsTrack(layer, track.id)) continue;
        const value = sampleAnimationTrack(track, boundedTime);
        if (value === undefined) continue;
        contributions.push({
            binding: clone(track.binding, track.binding),
            bindingKey: animationBindingKey(track.binding),
            valueType: track.valueType,
            value,
            weight: layer.weight,
            blend: layer.blend,
            priority: layer.priority,
            clipId: clip.id,
            trackId: track.id,
            layerId: layer.id
        });
        if (contributions.length >= ANIMATION_LIMITS.maxEvaluationsPerFrame) {
            diagnostics.push(error(
                'tracks',
                'Animation evaluation budget was exhausted',
                'evaluation-budget'
            ));
            break;
        }
    }
    return { clip, time: boundedTime, contributions, diagnostics };
}

function additiveIdentity(type) {
    if (type === 'number') return 0;
    if (type === 'vector2') return { x: 0, y: 0 };
    if (type === 'vector3') return { x: 0, y: 0, z: 0 };
    if (type === 'quaternion') return { x: 0, y: 0, z: 0, w: 1 };
    if (type === 'color') return '#00000000';
    return null;
}

function addValues(type, base, value, weight) {
    if (type === 'number') return finite(base, 0) + finite(value, 0) * weight;
    if (type === 'vector2' || type === 'vector3') {
        const axes = type === 'vector2' ? ['x', 'y'] : ['x', 'y', 'z'];
        return Object.fromEntries(axes.map((axis) => [
            axis,
            finite(base?.[axis], 0) + finite(value?.[axis], 0) * weight
        ]));
    }
    if (type === 'quaternion') {
        const identity = new THREE.Quaternion();
        const delta = new THREE.Quaternion(value.x, value.y, value.z, value.w).normalize();
        identity.slerp(delta, weight);
        const current = new THREE.Quaternion(base.x, base.y, base.z, base.w).normalize();
        current.multiply(identity).normalize();
        return { x: current.x, y: current.y, z: current.z, w: current.w };
    }
    return clone(base, base);
}

/** Blend ordered contributions over a captured authored/presentation base. */
export function blendAnimationValues(base, contributions = []) {
    const ordered = [...contributions].sort((a, b) =>
        finite(a.priority, 0) - finite(b.priority, 0));
    let result = clone(base, base);
    for (const contribution of ordered) {
        const type = contribution.valueType || 'number';
        const weight = clamp(finite(contribution.weight, 1), 0, 1);
        if (contribution.blend === 'additive') {
            result = addValues(
                type,
                result ?? additiveIdentity(type),
                contribution.value,
                weight
            );
        } else if (result === undefined || result === null) {
            result = clone(contribution.value, contribution.value);
        } else {
            result = interpolateAnimationValue(
                type,
                result,
                contribution.value,
                weight,
                ['boolean', 'string'].includes(type) ? 'step' : 'linear'
            );
        }
    }
    return result;
}

export function groupAnimationContributions(contributions = []) {
    const groups = new Map();
    for (const contribution of contributions) {
        const key = contribution.bindingKey || animationBindingKey(contribution.binding);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(contribution);
    }
    return groups;
}

function normalizeTimelineTrack(raw, index) {
    const track = isRecord(raw) ? raw : {};
    const kind = TIMELINE_KIND_SET.has(track.kind) ? track.kind : 'marker';
    const normalized = {
        ...clone(track, {}),
        id: identifier(track.id, `timeline-track-${index + 1}`),
        kind,
        start: clamp(finite(track.start ?? track.time, 0), 0, ANIMATION_LIMITS.maxDuration),
        muted: track.muted === true,
        solo: track.solo === true,
        priority: clamp(
            Math.round(finite(track.priority, index)),
            -ANIMATION_LIMITS.maxPriority,
            ANIMATION_LIMITS.maxPriority
        )
    };
    if (['clip', 'camera', 'model-animation', 'audio', 'timeline'].includes(kind)) {
        normalized.duration = clamp(
            finite(track.duration, kind === 'camera' ? 0 : 1),
            0,
            ANIMATION_LIMITS.maxDuration
        );
    }
    if (kind === 'clip' || kind === 'timeline') {
        normalized.offset = clamp(finite(track.offset, 0), 0, ANIMATION_LIMITS.maxDuration);
        normalized.speed = clamp(finite(track.speed, 1), -64, 64);
        normalized.weight = clamp(finite(track.weight, 1), 0, 1);
        normalized.blend = BLEND_MODE_SET.has(track.blend) ? track.blend : 'override';
    }
    if (kind === 'action') {
        normalized.actions = Array.isArray(track.actions)
            ? serializeAnimationCueValue(
                track.actions.slice(0, ANIMATION_LIMITS.maxActionsPerCue),
                [],
                ANIMATION_LIMITS.maxCueActionsBytes
            )
            : [];
        normalized.payload = serializeAnimationCueValue(
            track.payload,
            null,
            ANIMATION_LIMITS.maxCuePayloadBytes
        );
    } else if (kind === 'marker') {
        normalized.payload = serializeAnimationCueValue(
            track.payload,
            null,
            ANIMATION_LIMITS.maxCuePayloadBytes
        );
    }
    return normalized;
}

export function normalizeTimelineAsset(raw = {}) {
    const duration = clamp(finite(raw.duration, 1), 0.001, ANIMATION_LIMITS.maxDuration);
    return {
        id: identifier(raw.id, 'timeline'),
        version: TIMELINE_ASSET_VERSION,
        name: String(raw.name || raw.id || 'Timeline').slice(0, 256),
        duration,
        tracks: (Array.isArray(raw.tracks) ? raw.tracks : [])
            .slice(0, ANIMATION_LIMITS.maxTimelineTracks)
            .map(normalizeTimelineTrack)
            .sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id))
    };
}

export function normalizeAnimationSourceLibrary(raw = {}) {
    return {
        version: ANIMATION_SOURCE_LIBRARY_VERSION,
        clips: (Array.isArray(raw.clips) ? raw.clips : [])
            .slice(0, ANIMATION_LIMITS.maxClips)
            .map(normalizeAnimationClip),
        timelines: (Array.isArray(raw.timelines) ? raw.timelines : [])
            .slice(0, ANIMATION_LIMITS.maxTimelines)
            .map(normalizeTimelineAsset)
    };
}

function validateTargetReference(target, path, errors) {
    if (!isRecord(target) || !['object', 'component'].includes(target.kind)) {
        errors.push(error(path, 'Timeline cue requires an object/component target'));
        return;
    }
    if (typeof target.objectId !== 'string') {
        errors.push(error(`${path}.objectId`, 'Timeline target requires an object ID'));
    }
    if (target.kind === 'component'
        && (typeof target.componentId !== 'string' || !target.componentId)) {
        errors.push(error(`${path}.componentId`, 'Timeline target requires a component ID'));
    }
}

export function validateTimelineAsset(raw, options = {}, path = 'timeline') {
    const errors = [];
    if (!isRecord(raw)) return [error(path, 'Timeline asset must be an object')];
    if (raw.version !== TIMELINE_ASSET_VERSION) {
        errors.push(error(
            `${path}.version`,
            `Timeline asset version must be ${TIMELINE_ASSET_VERSION}`,
            'unsupported-version'
        ));
    }
    if (!identifier(raw.id)) errors.push(error(`${path}.id`, 'Timeline asset requires a stable ID'));
    if (!Number.isFinite(raw.duration) || raw.duration <= 0
        || raw.duration > ANIMATION_LIMITS.maxDuration) {
        errors.push(error(`${path}.duration`, 'Timeline duration is out of range'));
    }
    if (!Array.isArray(raw.tracks) || raw.tracks.length > ANIMATION_LIMITS.maxTimelineTracks) {
        errors.push(error(
            `${path}.tracks`,
            `Timeline supports at most ${ANIMATION_LIMITS.maxTimelineTracks} tracks`
        ));
        return errors;
    }
    const clips = options.clips instanceof Map
        ? options.clips
        : new Map((options.clips || []).map((clip) => [clip.id, clip]));
    const timelines = options.timelines instanceof Map
        ? options.timelines
        : new Map((options.timelines || []).map((timeline) => [timeline.id, timeline]));
    const ids = new Set();
    for (const [index, track] of raw.tracks.entries()) {
        const trackPath = `${path}.tracks.${index}`;
        if (!isRecord(track) || !identifier(track.id)) {
            errors.push(error(trackPath, 'Timeline track requires a stable ID'));
            continue;
        }
        if (ids.has(track.id)) errors.push(error(`${trackPath}.id`, 'Timeline track ID is duplicated'));
        ids.add(track.id);
        if (!TIMELINE_KIND_SET.has(track.kind)) {
            errors.push(error(`${trackPath}.kind`, 'Timeline track kind is unsupported'));
        }
        if (!Number.isInteger(track.priority)
            || Math.abs(track.priority) > ANIMATION_LIMITS.maxPriority) {
            errors.push(error(`${trackPath}.priority`, 'Timeline track priority is out of range'));
        }
        const time = Number(track.start ?? track.time);
        if (!Number.isFinite(time) || time < 0 || time > raw.duration) {
            errors.push(error(`${trackPath}.start`, 'Timeline track starts outside the timeline'));
        }
        if (['clip', 'camera', 'model-animation', 'audio', 'timeline'].includes(track.kind)) {
            if (!Number.isFinite(track.duration) || track.duration < 0
                || time + track.duration > raw.duration + 1e-9) {
                errors.push(error(`${trackPath}.duration`, 'Timeline track duration is out of range'));
            }
        }
        if (track.kind === 'clip') {
            if (!identifier(track.clipId) || !clips.has(track.clipId)) {
                errors.push(error(`${trackPath}.clipId`, `Timeline references missing clip '${track.clipId || ''}'`, 'missing-clip'));
            }
            if (!Number.isFinite(track.weight) || track.weight < 0 || track.weight > 1) {
                errors.push(error(`${trackPath}.weight`, 'Timeline clip weight must be between 0 and 1'));
            }
        } else if (track.kind === 'camera') {
            if (!identifier(track.cameraId)) {
                errors.push(error(`${trackPath}.cameraId`, 'Camera cut requires a camera component ID'));
            }
            if (!Number.isFinite(track.blendSeconds) || track.blendSeconds < 0
                || track.blendSeconds > 60) {
                errors.push(error(`${trackPath}.blendSeconds`, 'Camera blend must be between 0 and 60 seconds'));
            }
        } else if (track.kind === 'model-animation' || track.kind === 'audio') {
            validateTargetReference(track.target, `${trackPath}.target`, errors);
        } else if (track.kind === 'action') {
            if (!Array.isArray(track.actions)
                || track.actions.length > ANIMATION_LIMITS.maxActionsPerCue) {
                errors.push(error(
                    `${trackPath}.actions`,
                    `Action cue requires at most ${ANIMATION_LIMITS.maxActionsPerCue} actions`,
                    'cue-action-budget'
                ));
            } else {
                validateCueJSON(
                    track.actions,
                    `${trackPath}.actions`,
                    errors,
                    ANIMATION_LIMITS.maxCueActionsBytes
                );
            }
            if (track.payload !== undefined) validateCueJSON(
                track.payload,
                `${trackPath}.payload`,
                errors,
                ANIMATION_LIMITS.maxCuePayloadBytes
            );
        } else if (track.kind === 'marker') {
            if (typeof track.name !== 'string' || !track.name.trim()) {
                errors.push(error(`${trackPath}.name`, 'Marker requires a name'));
            }
            if (track.payload !== undefined) validateCueJSON(
                track.payload,
                `${trackPath}.payload`,
                errors,
                ANIMATION_LIMITS.maxCuePayloadBytes
            );
        } else if (track.kind === 'timeline') {
            if (!identifier(track.timelineId) || !timelines.has(track.timelineId)) {
                errors.push(error(
                    `${trackPath}.timelineId`,
                    `Timeline references missing nested timeline '${track.timelineId || ''}'`,
                    'missing-timeline'
                ));
            }
        }
    }
    return errors.slice(0, ANIMATION_LIMITS.maxDiagnostics);
}

export function validateAnimationSourceLibrary(raw, path = 'sourceAssets') {
    const errors = [];
    if (!isRecord(raw)) return [error(path, 'Animation source library must be an object')];
    if (raw.version !== ANIMATION_SOURCE_LIBRARY_VERSION) {
        errors.push(error(
            `${path}.version`,
            `Animation source library version must be ${ANIMATION_SOURCE_LIBRARY_VERSION}`,
            'unsupported-version'
        ));
    }
    if (!Array.isArray(raw.clips) || raw.clips.length > ANIMATION_LIMITS.maxClips) {
        errors.push(error(`${path}.clips`, `Animation source library supports at most ${ANIMATION_LIMITS.maxClips} clips`));
    }
    if (!Array.isArray(raw.timelines) || raw.timelines.length > ANIMATION_LIMITS.maxTimelines) {
        errors.push(error(`${path}.timelines`, `Animation source library supports at most ${ANIMATION_LIMITS.maxTimelines} nested timelines`));
    }
    const clipIds = new Set();
    for (const [index, clip] of (raw.clips || []).entries()) {
        if (clipIds.has(clip?.id)) errors.push(error(`${path}.clips.${index}.id`, 'Clip ID is duplicated'));
        clipIds.add(clip?.id);
        errors.push(...validateAnimationClip(clip, `${path}.clips.${index}`));
    }
    const timelineIds = new Set();
    for (const timeline of raw.timelines || []) timelineIds.add(timeline?.id);
    const clips = new Map((raw.clips || []).map((clip) => [clip?.id, clip]));
    const timelines = new Map((raw.timelines || []).map((timeline) => [timeline?.id, timeline]));
    for (const [index, timeline] of (raw.timelines || []).entries()) {
        if ([...(raw.timelines || []).slice(0, index)].some((entry) => entry?.id === timeline?.id)) {
            errors.push(error(`${path}.timelines.${index}.id`, 'Nested timeline ID is duplicated'));
        }
        errors.push(...validateTimelineAsset(
            timeline,
            { clips, timelines },
            `${path}.timelines.${index}`
        ));
    }
    // A bounded DFS catches both direct and indirect nesting cycles before a
    // runtime's depth cap ever needs to contain them.
    const visiting = new Set();
    const visited = new Set();
    const visit = (id, stack = []) => {
        if (visiting.has(id)) {
            errors.push(error(
                `${path}.timelines`,
                `Nested timeline cycle: ${[...stack, id].join(' -> ')}`,
                'timeline-cycle'
            ));
            return;
        }
        if (visited.has(id)) return;
        const timeline = timelines.get(id);
        if (!timeline) return;
        visiting.add(id);
        for (const track of timeline.tracks || []) {
            if (track.kind === 'timeline') visit(track.timelineId, [...stack, id]);
        }
        visiting.delete(id);
        visited.add(id);
    };
    for (const id of timelineIds) visit(id);
    return errors.slice(0, ANIMATION_LIMITS.maxDiagnostics);
}

/**
 * Advance a transient playhead and return monotonic segments. Event collection
 * consumes these segments, so loop/reverse crossings cannot duplicate a cue.
 */
export function advancePlaybackClock(rawState, deltaTime, duration, options = {}) {
    const maximum = Math.max(0.001, finite(duration, 1));
    const state = {
        time: clamp(finite(rawState?.time, 0), 0, maximum),
        direction: rawState?.direction === -1 ? -1 : 1,
        cycle: Math.max(0, Math.floor(finite(rawState?.cycle, 0))),
        playing: rawState?.playing !== false,
        started: rawState?.started === true
    };
    const mode = ['once', 'loop', 'ping-pong'].includes(options.mode)
        ? options.mode
        : 'once';
    let remaining = Math.max(0, finite(deltaTime, 0))
        * Math.max(0, Math.abs(finite(options.speed, 1)));
    if (!state.playing || remaining <= 0) return { ...state, segments: [], ended: false };
    const segments = [];
    let ended = false;
    let guard = 0;
    let truncatedSegments = 0;
    let includeStart = !state.started;
    while (remaining > 1e-12 && guard++ < ANIMATION_LIMITS.maxCuesPerFrame) {
        const boundary = state.direction > 0 ? maximum : 0;
        const available = Math.abs(boundary - state.time);
        const step = Math.min(remaining, available);
        const next = state.time + state.direction * step;
        if (step > 0 || (!state.started && state.time === boundary)) {
            segments.push({
                from: state.time,
                to: next,
                direction: state.direction,
                cycle: state.cycle,
                includeStart
            });
            state.started = true;
            includeStart = false;
        }
        state.time = next;
        remaining -= step;
        if (available - step > 1e-12) break;
        if (mode === 'once') {
            state.playing = false;
            ended = true;
            remaining = 0;
            break;
        }
        state.cycle++;
        if (mode === 'loop') {
            state.time = state.direction > 0 ? 0 : maximum;
            includeStart = true;
        } else {
            state.direction *= -1;
        }
        // At an exact endpoint with no remaining time, retain the boundary and
        // direction transition for the next call without adding a zero segment.
        if (remaining <= 1e-12) break;
    }
    // Cue/event collection is deliberately bounded, but the clock itself must
    // not slow down when a suspended tab resumes with a very large delta. Once
    // the segment budget is exhausted, advance whole cycles analytically and
    // expose how many crossings were omitted so the runtime can diagnose it.
    if (remaining > 1e-12 && state.playing && mode !== 'once') {
        const fullSpans = Math.floor((remaining + 1e-12) / maximum);
        const spanned = Math.min(remaining, fullSpans * maximum);
        remaining = Math.max(0, remaining - spanned);
        if (fullSpans > 0) {
            state.cycle += fullSpans;
            truncatedSegments += fullSpans;
            if (mode === 'ping-pong' && fullSpans % 2 === 1) {
                state.direction *= -1;
            }
            state.time = state.direction > 0 ? 0 : maximum;
            state.started = true;
        }
        if (remaining > 1e-12) {
            state.time = clamp(
                state.time + state.direction * remaining,
                0,
                maximum
            );
            truncatedSegments++;
        }
    }
    return { ...state, segments, ended, truncatedSegments };
}

function segmentCrosses(segment, time) {
    const epsilon = 1e-10;
    if (segment.direction >= 0) {
        return (segment.includeStart && Math.abs(time - segment.from) <= epsilon)
            || (time > segment.from + epsilon && time <= segment.to + epsilon);
    }
    return (segment.includeStart && Math.abs(time - segment.from) <= epsilon)
        || (time < segment.from - epsilon && time >= segment.to - epsilon);
}

function activeAt(track, time) {
    const start = finite(track.start, 0);
    const duration = Math.max(0, finite(track.duration, 0));
    if (track.kind === 'marker' || track.kind === 'action') {
        return Math.abs(time - start) <= 1e-10;
    }
    return time >= start - 1e-10 && (duration === 0 || time <= start + duration + 1e-10);
}

function trackLocalTime(track, parentTime, assetDuration) {
    const sourceDuration = Math.max(0.001, finite(assetDuration, 1));
    const elapsed = (parentTime - finite(track.start, 0)) * finite(track.speed, 1)
        + finite(track.offset, 0);
    if (track.loop === true) return ((elapsed % sourceDuration) + sourceDuration) % sourceDuration;
    return clamp(elapsed, 0, sourceDuration);
}

function segmentCueCycle(segment) {
    return String(segment?.cueCycle ?? segment?.cycle ?? 0);
}

function loopCycleAt(value, duration, direction) {
    const scaled = value / duration;
    const rounded = Math.round(scaled);
    if (Math.abs(scaled - rounded) <= 1e-10) {
        return direction >= 0 ? rounded : rounded - 1;
    }
    return Math.floor(scaled);
}

function mapSegmentsToTrack(track, segments, assetDuration) {
    const mapped = [];
    const start = finite(track.start, 0);
    const end = start + Math.max(0, finite(track.duration, 0));
    const speed = finite(track.speed, 1);
    const sourceDuration = Math.max(0.001, finite(assetDuration, 1));
    if (Math.abs(speed) <= 1e-12) return mapped;
    for (const segment of segments || []) {
        if (mapped.length >= ANIMATION_LIMITS.maxCuesPerFrame) break;
        const low = Math.max(Math.min(segment.from, segment.to), start);
        const high = Math.min(Math.max(segment.from, segment.to), end);
        if (high < low - 1e-10) continue;
        const parentFrom = segment.direction >= 0 ? low : high;
        const parentTo = segment.direction >= 0 ? high : low;
        const unwrappedFrom = (parentFrom - start) * speed + finite(track.offset, 0);
        const unwrappedTo = (parentTo - start) * speed + finite(track.offset, 0);
        const localDirection = Math.sign(unwrappedTo - unwrappedFrom)
            || segment.direction * Math.sign(speed);
        const includeStart = (segment.includeStart === true
                && Math.abs(parentFrom - segment.from) <= 1e-10)
            || Math.abs(parentFrom - segment.from) > 1e-10;
        const parentCycle = segmentCueCycle(segment);
        const pushMapped = (from, to, cycle, startsSegment) => {
            if (mapped.length >= ANIMATION_LIMITS.maxCuesPerFrame) return false;
            mapped.push({
                from,
                to,
                direction: localDirection,
                cycle: segment.cycle,
                cueCycle: `${parentCycle}/${track.id}:${cycle}`,
                includeStart: startsSegment
            });
            return true;
        };

        if (track.loop !== true) {
            pushMapped(
                clamp(unwrappedFrom, 0, sourceDuration),
                clamp(unwrappedTo, 0, sourceDuration),
                0,
                includeStart
            );
            continue;
        }

        if (Math.abs(unwrappedTo - unwrappedFrom) <= 1e-12) {
            const local = trackLocalTime(track, parentFrom, sourceDuration);
            pushMapped(
                local,
                local,
                loopCycleAt(unwrappedFrom, sourceDuration, localDirection),
                includeStart
            );
            continue;
        }

        let cursor = unwrappedFrom;
        let first = true;
        if (localDirection < 0 && includeStart
            && Math.abs(cursor / sourceDuration - Math.round(cursor / sourceDuration)) <= 1e-10) {
            if (!pushMapped(0, 0, Math.round(cursor / sourceDuration), true)) break;
            first = false;
        }
        while ((localDirection > 0
            ? cursor < unwrappedTo - 1e-12
            : cursor > unwrappedTo + 1e-12)
            && mapped.length < ANIMATION_LIMITS.maxCuesPerFrame) {
            const cycle = loopCycleAt(cursor, sourceDuration, localDirection);
            const lower = cycle * sourceDuration;
            const upper = lower + sourceDuration;
            const stop = localDirection > 0
                ? Math.min(unwrappedTo, upper)
                : Math.max(unwrappedTo, lower);
            const localFrom = localDirection > 0
                ? clamp(cursor - lower, 0, sourceDuration)
                : Math.abs(cursor - upper) <= 1e-10
                    ? sourceDuration
                    : clamp(cursor - lower, 0, sourceDuration);
            const localTo = localDirection > 0
                ? Math.abs(stop - upper) <= 1e-10
                    ? sourceDuration
                    : clamp(stop - lower, 0, sourceDuration)
                : Math.abs(stop - lower) <= 1e-10
                    ? 0
                    : clamp(stop - lower, 0, sourceDuration);
            if (!pushMapped(localFrom, localTo, cycle, first ? includeStart : true)) break;
            first = false;
            cursor = stop;
        }

        // Reaching a loop boundary enters the next local cycle even when the
        // parent segment ends exactly there. Represent that arrival explicitly
        // so zero/duration cues fire once and the next frame does not need
        // hidden local-clock state to recover it.
        const targetCycle = unwrappedTo / sourceDuration;
        if (mapped.length < ANIMATION_LIMITS.maxCuesPerFrame
            && Math.abs(targetCycle - Math.round(targetCycle)) <= 1e-10) {
            const boundary = Math.round(targetCycle);
            if (localDirection > 0) pushMapped(0, 0, boundary, true);
            else pushMapped(sourceDuration, sourceDuration, boundary - 1, true);
        }
    }
    return mapped;
}

function pushCue(result, cue) {
    if (result.cues.length >= ANIMATION_LIMITS.maxCuesPerFrame) {
        if (!result.diagnostics.some((entry) => entry.code === 'cue-budget')) {
            result.diagnostics.push(error(
                'timeline.tracks',
                'Timeline cue budget was exhausted',
                'cue-budget'
            ));
        }
        return false;
    }
    result.cues.push(cue);
    return true;
}

function evaluateTimelineRecursive(timeline, library, time, options, result, stack) {
    if (stack.length > ANIMATION_LIMITS.maxNestedDepth) {
        result.diagnostics.push(error(
            'timeline.tracks',
            'Timeline nesting depth was exhausted',
            'nesting-budget'
        ));
        return;
    }
    if (stack.includes(timeline.id)) {
        result.diagnostics.push(error(
            'timeline.tracks',
            `Timeline cycle reached '${timeline.id}'`,
            'timeline-cycle'
        ));
        return;
    }
    const nextStack = [...stack, timeline.id];
    const solo = timeline.tracks.some((track) => track.solo && !track.muted);
    for (const track of timeline.tracks) {
        if (track.muted || (solo && !track.solo)) continue;
        if (result.stats.evaluations >= ANIMATION_LIMITS.maxEvaluationsPerFrame) {
            result.diagnostics.push(error(
                'timeline.tracks',
                'Timeline evaluation budget was exhausted',
                'evaluation-budget'
            ));
            return;
        }
        const isActive = activeAt(track, time);
        const shouldSample = options.sample !== false && isActive;
        if (track.kind === 'clip') {
            const clip = library.clips.get(track.clipId);
            if (!clip) {
                if (isActive) {
                    result.diagnostics.push(error(
                        `timeline.tracks.${track.id}.clipId`,
                        `Clip '${track.clipId}' is unavailable`,
                        'missing-clip'
                    ));
                }
                continue;
            }
            if (shouldSample) {
                const local = trackLocalTime(track, time, clip.duration);
                const sampled = sampleAnimationClip(clip, local, { prepared: true });
                for (const contribution of sampled.contributions) {
                    result.contributions.push({
                        ...contribution,
                        weight: contribution.weight * clamp(finite(track.weight, 1), 0, 1),
                        blend: track.blend || contribution.blend,
                        priority: finite(track.priority, 0) * 10_000 + finite(contribution.priority, 0),
                        timelineId: timeline.id,
                        timelineTrackId: track.id
                    });
                }
                result.diagnostics.push(...sampled.diagnostics);
                result.stats.evaluations += sampled.contributions.length;
            }
            // Cue collection follows every crossed segment, even when this
            // frame ends after the clip track. Sampling remains endpoint-only,
            // but a suspended/slow frame must not erase events it crossed.
            const localSegments = mapSegmentsToTrack(track, options.segments, clip.duration);
            for (const segment of localSegments) {
                for (const eventRecord of clip.events) {
                    if (!segmentCrosses(segment, eventRecord.time)) continue;
                    if (!pushCue(result, {
                        kind: 'clip-event',
                        id: `${nextStack.join('/')}:${track.id}:${eventRecord.id}:${segmentCueCycle(segment)}:${segment.direction}`,
                        eventId: eventRecord.id,
                        name: eventRecord.name,
                        payload: clone(eventRecord.payload, null),
                        actions: clone(eventRecord.actions, []),
                        timelineId: timeline.id,
                        timelineTrackId: track.id,
                        direction: segment.direction,
                        cycle: segment.cycle
                    })) return;
                }
            }
        } else if (track.kind === 'camera' && shouldSample) {
            if (!result.camera || track.priority >= result.camera.priority) {
                result.camera = {
                    cameraId: track.cameraId,
                    blendSeconds: clamp(finite(track.blendSeconds, 0), 0, 60),
                    priority: track.priority,
                    timelineId: timeline.id,
                    timelineTrackId: track.id
                };
            }
            result.stats.evaluations++;
        } else if (track.kind === 'timeline') {
            const nested = library.timelines.get(track.timelineId);
            if (!nested) {
                if (isActive) {
                    result.diagnostics.push(error(
                        `timeline.tracks.${track.id}.timelineId`,
                        `Nested timeline '${track.timelineId}' is unavailable`,
                        'missing-timeline'
                    ));
                }
                continue;
            }
            const nestedSegments = mapSegmentsToTrack(
                track,
                options.segments,
                nested.duration
            );
            if (!isActive && nestedSegments.length === 0) continue;
            const nestedTime = trackLocalTime(track, time, nested.duration);
            evaluateTimelineRecursive(nested, library, nestedTime, {
                ...options,
                // An inactive endpoint traverses the nested graph for cues
                // only. Contributions and cameras must not remain sampled
                // after their containing track has ended.
                sample: options.sample !== false && isActive,
                segments: nestedSegments
            }, result, nextStack);
        } else if (['model-animation', 'audio', 'action', 'marker'].includes(track.kind)) {
            for (const segment of options.segments || []) {
                if (!segmentCrosses(segment, track.start)) continue;
                if (!pushCue(result, {
                    ...clone(track, {}),
                    id: `${nextStack.join('/')}:${track.id}:${segmentCueCycle(segment)}:${segment.direction}`,
                    trackId: track.id,
                    timelineId: timeline.id,
                    direction: segment.direction,
                    cycle: segment.cycle
                })) return;
            }
        }
    }
}

/**
 * Evaluate authored source/timeline records without touching world state.
 * Callers apply returned contributions through an owner-scoped presentation
 * lease and dispatch returned cues through bounded component actions.
 */
export function evaluateTimeline(rawTimeline, rawLibrary, time, options = {}) {
    const timeline = options.prepared === true
        ? rawTimeline
        : normalizeTimelineAsset(rawTimeline);
    const normalizedLibrary = options.prepared === true
        ? rawLibrary
        : normalizeAnimationSourceLibrary(rawLibrary);
    const library = {
        clips: normalizedLibrary.clips instanceof Map
            ? normalizedLibrary.clips
            : new Map(normalizedLibrary.clips.map((clip) => [clip.id, clip])),
        timelines: normalizedLibrary.timelines instanceof Map
            ? normalizedLibrary.timelines
            : new Map(normalizedLibrary.timelines.map((entry) => [entry.id, entry]))
    };
    const result = {
        timeline,
        time: clamp(finite(time, 0), 0, timeline.duration),
        contributions: [],
        camera: null,
        cues: [],
        diagnostics: [],
        stats: { evaluations: 0, contributions: 0, cues: 0 }
    };
    evaluateTimelineRecursive(
        timeline,
        library,
        result.time,
        { ...options, segments: Array.isArray(options.segments) ? options.segments : [] },
        result,
        []
    );
    if (result.contributions.length > ANIMATION_LIMITS.maxEvaluationsPerFrame) {
        result.contributions.length = ANIMATION_LIMITS.maxEvaluationsPerFrame;
    }
    if (result.diagnostics.length > ANIMATION_LIMITS.maxDiagnostics) {
        result.diagnostics.length = ANIMATION_LIMITS.maxDiagnostics;
    }
    result.stats.contributions = result.contributions.length;
    result.stats.cues = result.cues.length;
    return result;
}

// Schema fragments used by the component definition. The binding target is a
// true Tier 8 typed reference, so clipboard and Prefab remapping can discover
// it even though key values and cue payloads remain type-discriminated JSON.
export const ANIMATION_BINDING_SCHEMA = Object.freeze({
    type: 'struct',
    fields: {
        target: {
            type: 'union',
            discriminator: 'kind',
            variants: [
                {
                    tag: 'object',
                    schema: {
                        type: 'reference',
                        targetKind: 'object',
                        allowedScopes: ['self', 'space', 'external']
                    }
                },
                {
                    tag: 'component',
                    schema: {
                        type: 'reference',
                        targetKind: 'component',
                        allowedScopes: ['self', 'space', 'external']
                    }
                }
            ]
        },
        path: { type: 'list', items: { type: 'any' } },
        valueType: { type: 'enum', options: [...ANIMATION_VALUE_TYPES] }
    }
});

// Declare executable cue lists while retaining the kind-specific payloads as
// opaque JSON. The shared schema walker can then discover every native action
// without treating unrelated track/event metadata as executable configuration.
const ACTION_CUE_SCHEMA = { type: 'struct', fields: { actions: { type: 'actions' } } };
const TIMELINE_TRACKS_SCHEMA = {
    type: 'list',
    items: {
        type: 'union', discriminator: 'kind',
        variants: TIMELINE_TRACK_KINDS.map(kind => ({
            tag: kind, schema: kind === 'action' ? ACTION_CUE_SCHEMA : { type: 'object' }
        }))
    }
};

export const ANIMATION_SOURCE_LIBRARY_SCHEMA = Object.freeze({
    type: 'struct',
    fields: {
        version: { type: 'integer', readOnly: true },
        clips: {
            type: 'list',
            items: {
                type: 'struct',
                fields: {
                    id: { type: 'string' },
                    version: { type: 'integer', readOnly: true },
                    name: { type: 'string' },
                    duration: { type: 'number' },
                    clock: { type: 'enum', options: [...ANIMATION_CLOCKS] },
                    tracks: {
                        type: 'list',
                        items: {
                            type: 'struct',
                            fields: {
                                id: { type: 'string' },
                                binding: ANIMATION_BINDING_SCHEMA,
                                valueType: { type: 'enum', options: [...ANIMATION_VALUE_TYPES] },
                                interpolation: { type: 'enum', options: [...ANIMATION_INTERPOLATIONS] },
                                layerId: { type: 'string' },
                                muted: { type: 'boolean' },
                                keys: { type: 'list', items: { type: 'object' } }
                            }
                        }
                    },
                    layers: { type: 'list', items: { type: 'object' } },
                    events: { type: 'list', items: ACTION_CUE_SCHEMA }
                }
            }
        },
        timelines: { type: 'list', items: { type: 'struct', fields: { tracks: TIMELINE_TRACKS_SCHEMA } } }
    }
});

export const TIMELINE_ASSET_SCHEMA = Object.freeze({
    type: 'struct',
    fields: {
        id: { type: 'string' },
        version: { type: 'integer', readOnly: true },
        name: { type: 'string' },
        duration: { type: 'number' },
        tracks: TIMELINE_TRACKS_SCHEMA
    }
});

export function animationValueAtPath(value, path) {
    return clone(valueAt(value, Array.isArray(path) ? path : []), undefined);
}
