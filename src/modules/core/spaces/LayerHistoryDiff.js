import { canonicalize } from './LayerHistory.js';

/**
 * Semantic diffs between two committed states of a layer.
 *
 * A tree comparison already says *which* objects changed. This says what
 * changed about them in words a person can act on — "Moved", "Light ·
 * intensity", "Collider removed" — because a raw JSON diff of a world is
 * unreadable and cannot drive a review checkbox.
 *
 * Everything here is pure and unit tested. Loading the entity blobs behind a
 * changed hash belongs to LayerHistoryStore; rendering belongs to the window.
 */

// Authored transform fields are diffed as one change each rather than as nine
// scalar property changes.
const TRANSFORM_FIELDS = Object.freeze([
    { key: 'position', label: 'Moved' },
    { key: 'rotation', label: 'Rotated' },
    { key: 'scale', label: 'Resized' }
]);

// Handled by their own comparisons, so the generic property walk skips them.
const STRUCTURAL_DATA_KEYS = new Set([
    'id', 'position', 'rotation', 'scale', 'components'
]);

// A diff is read, not replayed, so it is bounded: a component with hundreds of
// changed leaves reports the first few and a count instead of a wall of rows.
const MAX_PROPERTY_CHANGES = 12;
const MAX_PROPERTY_DEPTH = 6;
const MAX_TEXT_LENGTH = 60;

function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function equalValues(a, b) {
    return canonicalize(a ?? null) === canonicalize(b ?? null);
}

function roundNumber(value) {
    if (!Number.isFinite(value)) return String(value);
    const rounded = Math.round(value * 1000) / 1000;
    return String(Object.is(rounded, -0) ? 0 : rounded);
}

function isVector(value) {
    return isPlainObject(value)
        && ['x', 'y', 'z'].every((axis) => typeof value[axis] === 'number');
}

export function formatDiffValue(value) {
    if (value === undefined || value === null) return 'none';
    if (typeof value === 'boolean') return value ? 'on' : 'off';
    if (typeof value === 'number') return roundNumber(value);
    if (typeof value === 'string') {
        return value.length > MAX_TEXT_LENGTH ? `${value.slice(0, MAX_TEXT_LENGTH)}…` : value;
    }
    if (Array.isArray(value)) return `${value.length} item${value.length === 1 ? '' : 's'}`;
    if (isVector(value)) {
        return `${roundNumber(value.x)}, ${roundNumber(value.y)}, ${roundNumber(value.z)}`;
    }
    if (isPlainObject(value)) {
        const keys = Object.keys(value);
        return keys.length ? `{${keys.slice(0, 3).join(', ')}${keys.length > 3 ? ', …' : ''}}` : '{}';
    }
    return String(value);
}

// A stored entity has no runtime, so its label comes from the authored data
// the same way the world's own name tags do.
export function describeSerializedEntity(entity) {
    const data = entity?.data || {};
    const name = [data.name, data.fileName, data.title, data.label]
        .find((candidate) => typeof candidate === 'string' && candidate.trim());
    return {
        id: entity?.id || null,
        type: entity?.type || 'unknown',
        name: (name || '').trim() || shortTypeName(entity?.type)
    };
}

function shortTypeName(type) {
    const text = String(type || 'object');
    const local = text.includes(':') ? text.slice(text.indexOf(':') + 1) : text;
    return local.charAt(0).toUpperCase() + local.slice(1);
}

// Leaf-level comparison of two property trees, producing dotted paths. Arrays
// compare whole: authored order is meaningful, so "element 3 differs" would be
// a less honest summary than "the list changed".
export function diffPropertyTrees(before, after, { prefix = '', depth = 0 } = {}) {
    const changes = [];
    if (depth >= MAX_PROPERTY_DEPTH || (!isPlainObject(before) && !isPlainObject(after))) {
        if (!equalValues(before, after)) {
            changes.push({ path: prefix, before, after });
        }
        return changes;
    }

    const keys = [...new Set([
        ...Object.keys(isPlainObject(before) ? before : {}),
        ...Object.keys(isPlainObject(after) ? after : {})
    ])].sort();

    for (const key of keys) {
        const path = prefix ? `${prefix}.${key}` : key;
        const nextBefore = isPlainObject(before) ? before[key] : undefined;
        const nextAfter = isPlainObject(after) ? after[key] : undefined;
        if (equalValues(nextBefore, nextAfter)) continue;
        if (isPlainObject(nextBefore) && isPlainObject(nextAfter)) {
            changes.push(...diffPropertyTrees(nextBefore, nextAfter, { prefix: path, depth: depth + 1 }));
        } else {
            changes.push({ path, before: nextBefore, after: nextAfter });
        }
    }
    return changes;
}

function boundChanges(changes) {
    if (changes.length <= MAX_PROPERTY_CHANGES) return { changes, omitted: 0 };
    return {
        changes: changes.slice(0, MAX_PROPERTY_CHANGES),
        omitted: changes.length - MAX_PROPERTY_CHANGES
    };
}

function componentLabel(record) {
    return shortTypeName(record?.type);
}

/**
 * Component lists are matched by component id, which is stable by contract.
 * Position in the array is authored data, so a pure reorder is reported as its
 * own change rather than as every component having "moved".
 */
export function diffComponentRecords(beforeList, afterList) {
    const before = new Map(
        (Array.isArray(beforeList) ? beforeList : [])
            .filter((record) => record?.id)
            .map((record) => [record.id, record])
    );
    const after = new Map(
        (Array.isArray(afterList) ? afterList : [])
            .filter((record) => record?.id)
            .map((record) => [record.id, record])
    );

    const changes = [];
    for (const [id, record] of after) {
        if (!before.has(id)) {
            changes.push({
                kind: 'component-added',
                componentId: id,
                componentType: record.type || 'unknown',
                label: `${componentLabel(record)} added`
            });
        }
    }
    for (const [id, record] of before) {
        if (!after.has(id)) {
            changes.push({
                kind: 'component-removed',
                componentId: id,
                componentType: record.type || 'unknown',
                label: `${componentLabel(record)} removed`
            });
        }
    }
    for (const [id, beforeRecord] of before) {
        const afterRecord = after.get(id);
        if (!afterRecord || equalValues(beforeRecord, afterRecord)) continue;

        const properties = boundChanges(
            diffPropertyTrees(beforeRecord.properties, afterRecord.properties)
        );
        const enabledChanged = (beforeRecord.enabled !== false) !== (afterRecord.enabled !== false);
        changes.push({
            kind: 'component-changed',
            componentId: id,
            componentType: afterRecord.type || beforeRecord.type || 'unknown',
            label: `${componentLabel(afterRecord)} changed`,
            enabledChanged,
            properties: properties.changes,
            omittedProperties: properties.omitted
        });
    }

    const beforeOrder = [...before.keys()].filter((id) => after.has(id));
    const afterOrder = [...after.keys()].filter((id) => before.has(id));
    if (beforeOrder.length > 1 && beforeOrder.join() !== afterOrder.join()) {
        changes.push({ kind: 'component-reordered', label: 'Component order changed' });
    }
    return changes;
}

/** Every authored difference between two stored `{ id, type, data }` records. */
export function diffEntityObjects(before, after) {
    const changes = [];
    if (before?.type !== after?.type) {
        changes.push({
            kind: 'type',
            label: 'Object type changed',
            before: before?.type ?? null,
            after: after?.type ?? null
        });
    }

    const beforeData = before?.data || {};
    const afterData = after?.data || {};

    for (const field of TRANSFORM_FIELDS) {
        if (equalValues(beforeData[field.key], afterData[field.key])) continue;
        changes.push({
            kind: 'transform',
            field: field.key,
            label: field.label,
            before: beforeData[field.key] ?? null,
            after: afterData[field.key] ?? null
        });
    }

    changes.push(...diffComponentRecords(beforeData.components, afterData.components));

    const keys = [...new Set([...Object.keys(beforeData), ...Object.keys(afterData)])]
        .filter((key) => !STRUCTURAL_DATA_KEYS.has(key))
        .sort();
    const propertyChanges = [];
    for (const key of keys) {
        if (equalValues(beforeData[key], afterData[key])) continue;
        propertyChanges.push({
            kind: 'property',
            key,
            label: shortTypeName(key),
            before: beforeData[key] ?? null,
            after: afterData[key] ?? null
        });
    }
    const bounded = boundChanges(propertyChanges);
    changes.push(...bounded.changes);
    if (bounded.omitted > 0) {
        changes.push({
            kind: 'property-omitted',
            label: `${bounded.omitted} more propert${bounded.omitted === 1 ? 'y' : 'ies'} changed`
        });
    }
    return changes;
}

/**
 * Space-level components belong to the layer, not to an object, so they are
 * reported as their own section rather than folded into an object row.
 */
export function diffSpaceComponents(before, after) {
    return diffComponentRecords(before, after);
}

export function diffLayerInfo(before, after) {
    return diffPropertyTrees(before || {}, after || {}).map((entry) => ({
        kind: 'layer-info',
        key: entry.path,
        label: shortTypeName(entry.path),
        before: entry.before ?? null,
        after: entry.after ?? null
    }));
}

/** One line describing what happened to an object, for a collapsed row. */
export function summarizeObjectDiff(object) {
    if (object?.status === 'added') return 'Added';
    if (object?.status === 'removed') return 'Removed';
    const changes = object?.changes || [];
    if (!changes.length) return 'Changed';

    const labels = [];
    const transforms = changes.filter((change) => change.kind === 'transform');
    if (transforms.length) labels.push(transforms.map((change) => change.label).join(' · '));
    const components = changes.filter((change) => String(change.kind).startsWith('component'));
    if (components.length) {
        labels.push(`${components.length} component change${components.length === 1 ? '' : 's'}`);
    }
    const properties = changes.filter((change) => change.kind === 'property');
    if (properties.length) {
        labels.push(properties.length <= 2
            ? properties.map((change) => change.label).join(', ')
            : `${properties.length} properties`);
    }
    return labels.join(' · ') || 'Changed';
}
