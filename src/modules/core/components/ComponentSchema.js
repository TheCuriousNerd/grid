// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { isSerializedColor } from '../../../core/color.js';
import {
    GRADIENT_MAX_STOPS,
    isValidCurve,
    isValidGradient
} from './PropertyValues.js';

const NORMALIZED_SCHEMA = Symbol('normalized-component-schema');
const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const ASSET_HASH = /^[a-f0-9]{64}$/i;
const REFERENCE_ID_MAX_LENGTH = 128;

export const SCHEMA_KEEP = Symbol('component-schema-keep');
export const REFERENCE_TARGET_KINDS = Object.freeze(['object', 'component', 'space']);
export const REFERENCE_SCOPES = Object.freeze(['self', 'space', 'external']);
export const REFERENCE_STATES = Object.freeze(['resolved', 'missing', 'external']);

const REFERENCE_KIND_SET = new Set(REFERENCE_TARGET_KINDS);
const REFERENCE_SCOPE_SET = new Set(REFERENCE_SCOPES);
const REFERENCE_STATE_SET = new Set(REFERENCE_STATES);
const STRUCTURAL_METADATA_KEYS = new Set([
    'type', 'label', 'description', 'default', 'required', 'editor', 'control',
    'visibleWhen', 'readOnly', 'deprecated', 'validate', 'group'
]);

function isPlainObject(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

function hasOwn(value, key) {
    return Object.prototype.hasOwnProperty.call(value, key);
}

function isMissing(value) {
    return value === undefined || value === null;
}

function cloneValue(value) {
    if (value === undefined) return undefined;
    try {
        return structuredClone(value);
    } catch {
        try {
            return JSON.parse(JSON.stringify(value));
        } catch {
            return value;
        }
    }
}

function mergeDefaultObjects(defaults, current) {
    const merged = cloneValue(defaults);
    for (const [key, value] of Object.entries(current)) {
        merged[key] = isPlainObject(merged[key]) && isPlainObject(value)
            ? mergeDefaultObjects(merged[key], value)
            : value;
    }
    return merged;
}

function schemaType(raw) {
    if (typeof raw === 'string') return raw;
    if (!isPlainObject(raw)) return 'any';
    if (raw.type === 'objectRef' || raw.type === 'componentRef') return 'reference';
    if (raw.type === 'object' && (raw.fields || raw.properties)) return 'struct';
    if (raw.type === 'array' && (raw.items || raw.item || raw.of)) return 'list';
    if (typeof raw.type === 'string' && raw.type) return raw.type;
    if (raw.fields || raw.properties) return 'struct';
    if (raw.items || raw.item || raw.of) return 'list';
    if (raw.values || raw.valueSchema || raw.additionalProperties) return 'map';
    if (raw.variants || raw.oneOf) return 'union';
    if (raw.when && (raw.then || raw.else || raw.otherwise)) return 'conditional';
    if (raw.options || raw.enum) return 'enum';

    const entries = Object.entries(raw).filter(([key]) => !STRUCTURAL_METADATA_KEYS.has(key));
    if (entries.length && entries.every(([, value]) => isPlainObject(value) || typeof value === 'string')) {
        return 'struct';
    }
    return 'any';
}

function propertyMapFor(raw, inferredType) {
    if (isPlainObject(raw.fields)) return raw.fields;
    if (isPlainObject(raw.properties)) return raw.properties;
    if (inferredType !== 'struct' || raw.type) return {};
    return Object.fromEntries(Object.entries(raw)
        .filter(([key]) => !STRUCTURAL_METADATA_KEYS.has(key)));
}

function normalizeVariant(raw, index, stack) {
    if (isPlainObject(raw) && hasOwn(raw, 'schema')) {
        return {
            tag: raw.tag ?? raw.value ?? index,
            label: raw.label ?? null,
            schema: normalizeNode(raw.schema, stack)
        };
    }
    return { tag: index, label: null, schema: normalizeNode(raw, stack) };
}

function normalizeNode(rawSchema, stack = new WeakSet()) {
    if (rawSchema?.[NORMALIZED_SCHEMA]) return rawSchema;
    const raw = typeof rawSchema === 'string'
        ? { type: rawSchema }
        : isPlainObject(rawSchema) ? rawSchema : { type: 'any' };
    if (stack.has(raw)) throw new TypeError('Component schemas cannot contain cycles');
    stack.add(raw);

    const originalType = typeof raw.type === 'string' ? raw.type : null;
    const type = schemaType(raw);
    const normalized = { ...raw, type };

    if (type === 'struct') {
        const fields = propertyMapFor(raw, type);
        normalized.fields = Object.fromEntries(Object.entries(fields)
            .map(([key, field]) => [key, normalizeNode(field, stack)]));
    } else if (type === 'list') {
        normalized.items = normalizeNode(raw.items ?? raw.item ?? raw.of ?? { type: 'any' }, stack);
    } else if (type === 'map') {
        normalized.values = normalizeNode(
            raw.values ?? raw.valueSchema ??
            (isPlainObject(raw.additionalProperties) ? raw.additionalProperties : { type: 'any' }),
            stack
        );
    } else if (type === 'optional') {
        normalized.value = normalizeNode(
            raw.value ?? raw.inner ?? raw.of ?? raw.schema ?? { type: 'any' },
            stack
        );
        normalized.required = false;
    } else if (type === 'union') {
        const source = raw.variants ?? raw.oneOf ?? [];
        normalized.variants = Array.isArray(source)
            ? source.map((variant, index) => normalizeVariant(variant, index, stack))
            : Object.entries(source).map(([tag, variant]) => ({
                tag,
                label: null,
                schema: normalizeNode(variant, stack)
            }));
    } else if (type === 'conditional') {
        normalized.then = normalizeNode(raw.then ?? { type: 'any' }, stack);
        normalized.else = normalizeNode(raw.else ?? raw.otherwise ?? { type: 'any' }, stack);
    } else if (type === 'reference') {
        normalized.sourceType = originalType === 'objectRef' || originalType === 'componentRef'
            ? originalType
            : raw.sourceType || null;
        normalized.targetKind = raw.targetKind || raw.target ||
            (originalType === 'objectRef' ? 'object'
                : originalType === 'componentRef' ? 'component' : null);
        normalized.allowedScopes = [...new Set(
            (Array.isArray(raw.allowedScopes) ? raw.allowedScopes
                : raw.scope ? [raw.scope] : REFERENCE_SCOPES)
                .filter((scope) => REFERENCE_SCOPE_SET.has(scope))
        )];
    }

    Object.defineProperty(normalized, NORMALIZED_SCHEMA, { value: true });
    stack.delete(raw);
    return normalized;
}

/**
 * Normalize a legacy property map or a recursive node into the canonical schema
 * representation. Existing object/array leaves remain leaves unless they declare
 * child schemas.
 */
export function normalizeComponentSchema(schema) {
    return normalizeNode(schema);
}

/** Build a recursive property root while retaining the existing defaults object. */
export function createComponentPropertySchema(propertySchema = {}, defaultProperties = {}) {
    return normalizeNode({
        type: 'struct',
        fields: propertySchema,
        default: cloneValue(defaultProperties)
    });
}

export function formatSchemaPath(path = []) {
    const segments = Array.isArray(path) ? path : [path];
    if (!segments.length) return '';
    let result = '';
    for (const segment of segments) {
        if (typeof segment === 'number') {
            result += `[${segment}]`;
        } else if (!result) {
            result = String(segment);
        } else if (IDENTIFIER.test(String(segment))) {
            result += `.${segment}`;
        } else {
            result += `[${JSON.stringify(String(segment))}]`;
        }
    }
    return result;
}

function initialPath(path) {
    if (Array.isArray(path)) return [...path];
    if (path === '' || path === null) return [];
    return [path === undefined ? 'properties' : String(path)];
}

function valueAtPath(root, rawPath) {
    const path = Array.isArray(rawPath)
        ? rawPath
        : String(rawPath || '').split('.').filter(Boolean);
    let cursor = root;
    for (const segment of path) {
        if (cursor === null || cursor === undefined) return undefined;
        cursor = cursor[segment];
    }
    return cursor;
}

function conditionMatches(condition, context) {
    if (typeof condition === 'function') {
        return condition({
            value: context.value,
            parent: context.parentValue,
            root: context.rootValue,
            path: context.path
        }) === true;
    }
    if (!isPlainObject(condition)) return !!condition;
    let candidate;
    if (condition.property !== undefined) {
        candidate = context.parentValue?.[condition.property];
    } else if (condition.path !== undefined) {
        const base = condition.relative === 'parent' ? context.parentValue : context.rootValue;
        candidate = valueAtPath(base, condition.path);
    } else {
        candidate = context.value;
    }
    if (hasOwn(condition, 'equals')) return Object.is(candidate, condition.equals);
    if (hasOwn(condition, 'notEquals')) return !Object.is(candidate, condition.notEquals);
    if (Array.isArray(condition.oneOf)) return condition.oneOf.includes(candidate);
    if (hasOwn(condition, 'exists')) return (candidate !== undefined && candidate !== null) === !!condition.exists;
    if (hasOwn(condition, 'truthy')) return !!candidate === !!condition.truthy;
    return !!candidate;
}

function valueShapeMatches(schema, value) {
    const type = schema.type;
    if (type === 'optional') return isMissing(value) || valueShapeMatches(schema.value, value);
    if (type === 'struct' || type === 'map' || type === 'object' || type === 'asset') {
        return isPlainObject(value);
    }
    if (type === 'list' || type === 'array' || type === 'actions' || type === 'curve'
        || type === 'gradient') return Array.isArray(value);
    if (type === 'string' || type === 'behavior' || type === 'color') return typeof value === 'string';
    if (type === 'number' || type === 'integer') return typeof value === 'number';
    if (type === 'boolean') return typeof value === 'boolean';
    if (type === 'reference') return typeof value === 'string' || isPlainObject(value) || isMissing(value);
    return true;
}

function selectUnionVariant(schema, value) {
    const variants = schema.variants || [];
    if (!variants.length) return null;
    if (typeof schema.select === 'function') {
        const selected = schema.select(value);
        return variants.find((variant, index) =>
            variant === selected || variant.tag === selected || index === selected) || null;
    }
    if (schema.discriminator) {
        const tag = valueAtPath(value, schema.discriminator);
        return variants.find((variant) => Object.is(variant.tag, tag)) || null;
    }
    return variants.find((variant) => valueShapeMatches(variant.schema, value)) || variants[0];
}

function emitUnknown(value, state, parentValue, key, path, ownerSchema) {
    if (!state.includeUnknown) return;
    const event = {
        schema: null,
        type: 'unknown',
        value,
        parent: parentValue,
        key,
        path: formatSchemaPath(path),
        pathSegments: [...path],
        root: state.rootValue,
        unknown: true,
        ownerSchema,
        branch: null
    };
    state.visitor?.enter?.(event);
    if (Array.isArray(value)) {
        value.forEach((child, index) => emitUnknown(
            child, state, value, index, [...path, index], ownerSchema));
    } else if (isPlainObject(value)) {
        for (const [childKey, child] of Object.entries(value)) {
            emitUnknown(child, state, value, childKey, [...path, childKey], ownerSchema);
        }
    }
    state.visitor?.leave?.({ ...event, value });
}

function walkNode(schema, originalValue, state, parentValue, key, path) {
    let value = originalValue;
    let branch = schema.type === 'union'
        ? selectUnionVariant(schema, value)
        : schema.type === 'conditional'
            ? (conditionMatches(schema.when, {
                value,
                parentValue,
                rootValue: state.rootValue,
                path: formatSchemaPath(path)
            }) ? { tag: 'then', schema: schema.then } : { tag: 'else', schema: schema.else })
            : null;
    const baseEvent = () => ({
        schema,
        type: schema.type,
        value,
        parent: parentValue,
        key,
        path: formatSchemaPath(path),
        pathSegments: [...path],
        root: state.rootValue,
        unknown: false,
        ownerSchema: null,
        branch
    });

    if (state.mapper) {
        const mapped = state.mapper(baseEvent());
        if (mapped !== undefined && mapped !== SCHEMA_KEEP) value = mapped;
        if (path.length === state.basePathLength) state.rootValue = value;
        branch = schema.type === 'union'
            ? selectUnionVariant(schema, value)
            : schema.type === 'conditional'
                ? (conditionMatches(schema.when, {
                    value,
                    parentValue,
                    rootValue: state.rootValue,
                    path: formatSchemaPath(path)
                }) ? { tag: 'then', schema: schema.then } : { tag: 'else', schema: schema.else })
                : null;
    }

    state.visitor?.enter?.(baseEvent());

    if (schema.type === 'optional') {
        if (!isMissing(value)) value = walkNode(schema.value, value, state, parentValue, key, path);
    } else if (schema.type === 'struct' && isPlainObject(value)) {
        const known = new Set(Object.keys(schema.fields || {}));
        for (const [fieldKey, fieldSchema] of Object.entries(schema.fields || {})) {
            const next = walkNode(fieldSchema, value[fieldKey], state, value, fieldKey, [...path, fieldKey]);
            if (next === undefined) delete value[fieldKey];
            else value[fieldKey] = next;
        }
        for (const [unknownKey, unknownValue] of Object.entries(value)) {
            if (!known.has(unknownKey)) {
                emitUnknown(unknownValue, state, value, unknownKey, [...path, unknownKey], schema);
            }
        }
    } else if (schema.type === 'list' && Array.isArray(value)) {
        for (let index = 0; index < value.length; index++) {
            value[index] = walkNode(schema.items, value[index], state, value, index, [...path, index]);
        }
    } else if (schema.type === 'map' && isPlainObject(value)) {
        for (const entryKey of Object.keys(value)) {
            value[entryKey] = walkNode(
                schema.values, value[entryKey], state, value, entryKey, [...path, entryKey]);
        }
    } else if ((schema.type === 'union' || schema.type === 'conditional') && branch) {
        value = walkNode(branch.schema, value, state, parentValue, key, path);
    } else if (state.visitOpaque && !['asset', 'reference'].includes(schema.type)
        && (Array.isArray(value) || isPlainObject(value))) {
        if (Array.isArray(value)) {
            value.forEach((child, index) => emitUnknown(
                child, state, value, index, [...path, index], schema));
        } else {
            for (const [childKey, child] of Object.entries(value)) {
                emitUnknown(child, state, value, childKey, [...path, childKey], schema);
            }
        }
    }

    const leaveEvent = { ...baseEvent(), value };
    state.visitor?.leave?.(leaveEvent);
    return value;
}

function visitorObject(visitor) {
    if (typeof visitor === 'function') return { enter: visitor };
    return visitor && typeof visitor === 'object' ? visitor : {};
}

/**
 * Depth-first traversal shared by validation, editor/diagnostic inspection,
 * reference mapping, asset discovery, cloning, and migration helpers.
 */
export function visitComponentSchema(schema, value, visitor, options = {}) {
    const normalized = normalizeNode(schema);
    const path = initialPath(options.path);
    const state = {
        visitor: visitorObject(visitor),
        mapper: null,
        includeUnknown: options.includeUnknown !== false,
        visitOpaque: options.visitOpaque !== false,
        rootValue: value,
        basePathLength: path.length
    };
    walkNode(normalized, value, state, null, null, path);
    return value;
}

/** Map schema-described values without mutating the input. */
export function mapComponentSchema(schema, value, mapper, options = {}) {
    const normalized = normalizeNode(schema);
    const path = initialPath(options.path);
    const cloned = options.clone === false ? value : cloneValue(value);
    const state = {
        visitor: visitorObject(options.visitor),
        mapper: typeof mapper === 'function' ? mapper : null,
        includeUnknown: options.includeUnknown !== false,
        visitOpaque: options.visitOpaque !== false,
        rootValue: cloned,
        basePathLength: path.length
    };
    return walkNode(normalized, cloned, state, null, null, path);
}

/** Apply defaults recursively while retaining every unknown key and value. */
export function applyComponentSchemaDefaults(schema, value, options = {}) {
    const rootSchema = normalizeNode(schema);
    const initialize = (node, current) => {
        let next = current;
        if (next === undefined && hasOwn(node, 'default')) next = cloneValue(node.default);
        if (node.type === 'optional' && next === undefined && !hasOwn(node, 'default')) {
            return undefined;
        }
        if (node.type === 'struct') {
            if (next === undefined) next = {};
            if (isPlainObject(next) && isPlainObject(node.default)) {
                next = mergeDefaultObjects(node.default, next);
            }
        } else if (node.type === 'list' && next === undefined) {
            next = [];
        } else if (node.type === 'map') {
            if (next === undefined) next = {};
            if (isPlainObject(next) && isPlainObject(node.default)) {
                next = { ...cloneValue(node.default), ...next };
            }
        }
        return next;
    };

    const holder = { root: null };
    const apply = (node, current, parent, path, isRoot = false) => {
        let next = initialize(node, current);
        if (isRoot) holder.root = next;
        if (node.type === 'optional') {
            if (next !== undefined && next !== null) {
                next = apply(node.value, next, parent, path, isRoot);
            }
            return next;
        }
        if (node.type === 'struct' && isPlainObject(next)) {
            // Seed every direct sibling before any conditional selects its
            // branch. A discriminator default therefore behaves identically
            // whether it is declared before or after the conditional field.
            for (const [fieldKey, fieldSchema] of Object.entries(node.fields || {})) {
                if (next[fieldKey] !== undefined) continue;
                const seeded = initialize(fieldSchema, undefined);
                if (seeded !== undefined) next[fieldKey] = seeded;
            }
            if (isRoot) holder.root = next;
            for (const [fieldKey, fieldSchema] of Object.entries(node.fields || {})) {
                const child = apply(
                    fieldSchema,
                    next[fieldKey],
                    next,
                    [...path, fieldKey]
                );
                if (child === undefined) delete next[fieldKey];
                else next[fieldKey] = child;
            }
        } else if (node.type === 'list' && Array.isArray(next)) {
            next = next.map((item, index) => apply(node.items, item, next, [...path, index]));
        } else if (node.type === 'map' && isPlainObject(next)) {
            for (const entryKey of Object.keys(next)) {
                next[entryKey] = apply(node.values, next[entryKey], next, [...path, entryKey]);
            }
        } else if (node.type === 'union') {
            const branch = selectUnionVariant(node, next);
            if (branch) next = apply(branch.schema, next, parent, path, isRoot);
        } else if (node.type === 'conditional') {
            const branch = conditionMatches(node.when, {
                value: next,
                parentValue: parent,
                rootValue: holder.root,
                path: formatSchemaPath(path)
            }) ? node.then : node.else;
            next = apply(branch, next, parent, path, isRoot);
        }
        if (isRoot) holder.root = next;
        return next;
    };

    return apply(rootSchema, cloneValue(value), null, initialPath(options.path), true);
}

function referenceTargetKind(schema, value) {
    if (REFERENCE_KIND_SET.has(schema.targetKind)) return schema.targetKind;
    if (isPlainObject(value) && REFERENCE_KIND_SET.has(value.kind)) return value.kind;
    return 'object';
}

function referenceId(reference) {
    if (reference.kind === 'component') return reference.componentId || null;
    if (reference.kind === 'space') return reference.spaceId || reference.id || null;
    return reference.objectId || reference.id || null;
}

function resolvedState(reference, schema, options) {
    if (reference.scope === 'external') return 'external';
    if (typeof options.resolveReference === 'function') {
        const result = options.resolveReference(cloneValue(reference), schema);
        if (typeof result === 'boolean') return result ? 'resolved' : 'missing';
        if (REFERENCE_STATE_SET.has(result)) return result;
        if (REFERENCE_STATE_SET.has(result?.state)) return result.state;
    }
    if (REFERENCE_STATE_SET.has(reference.state)) return reference.state;
    if (reference.scope === 'self' && reference.kind !== 'component') return 'resolved';
    return referenceId(reference) ? 'resolved' : 'missing';
}

/** Convert legacy and canonical references into one inspectable value shape. */
export function normalizeComponentReference(value, rawSchema = {}, options = {}) {
    const schema = normalizeNode(rawSchema);
    const source = isPlainObject(value) ? value : {};
    const kind = referenceTargetKind(schema, source);
    const required = schema.required === true
        ? true
        : schema.required === false ? false : source.required === true;
    let scope = REFERENCE_SCOPE_SET.has(source.scope) ? source.scope : null;
    let objectId = typeof source.objectId === 'string' && source.objectId
        ? source.objectId : null;
    let componentId = typeof source.componentId === 'string' && source.componentId
        ? source.componentId : null;
    let spaceId = (typeof source.spaceId === 'string' || typeof source.spaceId === 'number')
        && String(source.spaceId) ? String(source.spaceId) : null;

    if (typeof value === 'string') {
        if (kind === 'component') componentId = value;
        else if (kind === 'space') spaceId = value;
        else objectId = value;
    } else if (kind === 'object' && !objectId && typeof source.id === 'string') {
        objectId = source.id;
    } else if (kind === 'space' && !spaceId && source.id !== undefined && source.id !== null) {
        spaceId = String(source.id);
    }

    const selfToken = objectId === 'self' || spaceId === 'self';
    if (!scope) {
        if (selfToken || (kind === 'component' && !objectId)) scope = 'self';
        else {
            const preferred = schema.defaultScope || 'space';
            scope = schema.allowedScopes?.includes(preferred)
                ? preferred
                : schema.allowedScopes?.[0] || preferred;
        }
    }
    if (scope === 'self') {
        if (objectId === 'self') objectId = null;
        if (spaceId === 'self') spaceId = null;
    }

    const normalized = {
        ...source,
        kind,
        scope,
        required
    };
    delete normalized.id;
    if (kind === 'object') {
        if (objectId) normalized.objectId = objectId;
        else delete normalized.objectId;
        delete normalized.componentId;
        delete normalized.spaceId;
    } else if (kind === 'component') {
        if (objectId) normalized.objectId = objectId;
        else delete normalized.objectId;
        if (componentId) normalized.componentId = componentId;
        else delete normalized.componentId;
        delete normalized.spaceId;
    } else {
        if (spaceId) normalized.spaceId = spaceId;
        else delete normalized.spaceId;
        delete normalized.objectId;
        delete normalized.componentId;
    }
    normalized.state = resolvedState(normalized, schema, options);
    return normalized;
}

function error(path, message, code, type, details = undefined) {
    return {
        path,
        message,
        code,
        type,
        ...(details === undefined ? {} : { details })
    };
}

function childPath(path, key) {
    const segments = initialPath(path);
    segments.push(key);
    return formatSchemaPath(segments);
}

export function validateComponentReference(value, rawSchema = {}, options = {}) {
    const schema = normalizeNode(rawSchema);
    const path = formatSchemaPath(initialPath(options.path));
    const errors = [];
    const reference = normalizeComponentReference(value, schema, options);
    const raw = isPlainObject(value) ? value : null;

    if (!isMissing(value) && typeof value !== 'string' && !raw) {
        errors.push(error(path, 'Reference must be an ID string, object, or null',
            'reference.type', 'reference'));
        return errors;
    }
    if (typeof value === 'string'
        && (!value || value.length > REFERENCE_ID_MAX_LENGTH)) {
        errors.push(error(path, 'Reference must be a non-empty stable ID',
            'reference.id', 'reference'));
        return errors;
    }
    if (schema.sourceType === 'componentRef' && typeof value === 'string') {
        errors.push(error(path, 'Component reference must include a componentId field',
            'reference.type', 'reference'));
        return errors;
    }
    if (raw?.kind !== undefined && !REFERENCE_KIND_SET.has(raw.kind)) {
        errors.push(error(childPath(path, 'kind'), 'Reference target kind is unsupported',
            'reference.kind', 'reference'));
    } else if (raw?.kind && schema.targetKind && raw.kind !== schema.targetKind) {
        errors.push(error(childPath(path, 'kind'), `Reference must target a ${schema.targetKind}`,
            'reference.kind-mismatch', 'reference'));
    }
    if (raw?.scope !== undefined && !REFERENCE_SCOPE_SET.has(raw.scope)) {
        errors.push(error(childPath(path, 'scope'), 'Reference scope is unsupported',
            'reference.scope', 'reference'));
    }
    if (!schema.allowedScopes?.includes(reference.scope)) {
        errors.push(error(childPath(path, 'scope'), `Reference scope '${reference.scope}' is not allowed`,
            'reference.scope-policy', 'reference'));
    }
    if (raw?.state !== undefined && !REFERENCE_STATE_SET.has(raw.state)) {
        errors.push(error(childPath(path, 'state'), 'Reference state is unsupported',
            'reference.state', 'reference'));
    }
    if (raw?.required !== undefined && typeof raw.required !== 'boolean') {
        errors.push(error(childPath(path, 'required'), 'Reference policy must be boolean',
            'reference.policy', 'reference'));
    } else if (raw?.required !== undefined && raw.required !== reference.required) {
        errors.push(error(childPath(path, 'required'), 'Reference policy conflicts with its schema',
            'reference.policy-mismatch', 'reference'));
    }
    if (reference.scope === 'external' && schema.allowExternal === false) {
        errors.push(error(childPath(path, 'scope'), 'External references are not allowed',
            'reference.external-policy', 'reference'));
    }
    if (reference.state === 'external' && reference.scope !== 'external') {
        errors.push(error(childPath(path, 'state'), 'Only external-scope references may be external',
            'reference.state-scope', 'reference'));
    }

    const validateId = (id, idPath, label) => {
        if (id === null) return;
        if (typeof id !== 'string' || !id || id.length > REFERENCE_ID_MAX_LENGTH) {
            errors.push(error(idPath, `${label} must be a non-empty stable ID`,
                'reference.id', 'reference'));
        }
    };
    const validateRawId = (key, idPath, label) => {
        if (!raw || !hasOwn(raw, key)) return;
        const id = raw[key];
        if (typeof id !== 'string' || !id || id.length > REFERENCE_ID_MAX_LENGTH) {
            errors.push(error(idPath, `${label} must be a non-empty stable ID`,
                'reference.id', 'reference'));
        }
    };
    if (reference.kind === 'object') {
        validateId(reference.objectId || null, childPath(path, 'objectId'), 'Object ID');
        validateRawId('objectId', childPath(path, 'objectId'), 'Object ID');
        if (reference.state !== 'missing' && reference.scope !== 'self' && !reference.objectId) {
            errors.push(error(childPath(path, 'objectId'), 'Object reference requires an object ID',
                'reference.missing-id', 'reference'));
        }
    } else if (reference.kind === 'component') {
        const rawComponentIdInvalid = !!raw && hasOwn(raw, 'componentId')
            && (typeof raw.componentId !== 'string' || !raw.componentId
                || raw.componentId.length > REFERENCE_ID_MAX_LENGTH);
        validateId(reference.componentId || null, childPath(path, 'componentId'), 'Component ID');
        validateId(reference.objectId || null, childPath(path, 'objectId'), 'Object ID');
        validateRawId('componentId', childPath(path, 'componentId'), 'Component ID');
        validateRawId('objectId', childPath(path, 'objectId'), 'Object ID');
        if (!rawComponentIdInvalid
            && ((schema.sourceType === 'componentRef' && !isMissing(value) && !reference.componentId)
                || (reference.state !== 'missing' && !reference.componentId))) {
            errors.push(error(childPath(path, 'componentId'), 'Component reference requires a component ID',
                'reference.missing-id', 'reference'));
        }
    } else if (reference.kind === 'space') {
        validateId(reference.spaceId || null, childPath(path, 'spaceId'), 'Space ID');
        validateRawId('spaceId', childPath(path, 'spaceId'), 'Space ID');
        if (reference.state !== 'missing' && reference.scope !== 'self' && !reference.spaceId) {
            errors.push(error(childPath(path, 'spaceId'), 'Space reference requires a space ID',
                'reference.missing-id', 'reference'));
        }
    }
    if (reference.required && reference.state === 'missing') {
        errors.push(error(path, 'Required reference is missing',
            'reference.required', 'reference', { reference }));
    }
    return errors;
}

function optionValues(schema) {
    return (schema.options || schema.enum || []).map((option) =>
        isPlainObject(option) ? option.value : option);
}

function validateEvent(event, errors, options) {
    const { schema, type, value, path, branch } = event;
    const label = schema?.label
        || (typeof event.key === 'string' && event.key ? event.key : 'Value');
    if (event.unknown) {
        if (event.ownerSchema?.additionalProperties === false) {
            errors.push(error(path, 'Unknown field is not allowed', 'schema.unknown', 'unknown'));
        }
        return;
    }
    const missing = isMissing(value) || (value === '' && schema.required === true);
    if (missing) {
        if (schema.required === true && type !== 'optional' && type !== 'reference') {
            errors.push(error(path, `${schema.label || 'Value'} is required`,
                'schema.required', type));
        }
        if (type === 'reference') {
            errors.push(...validateComponentReference(value, schema, {
                ...options,
                path
            }));
        }
        return;
    }

    if (type === 'struct' && !isPlainObject(value)) {
        errors.push(error(path, 'Value must be a structured object', 'schema.struct', type));
    } else if (type === 'list' && !Array.isArray(value)) {
        errors.push(error(path, 'Value must be a list', 'schema.list', type));
    } else if (type === 'list') {
        if (Number.isSafeInteger(schema.minItems) && value.length < schema.minItems) {
            errors.push(error(path, `List must contain at least ${schema.minItems} items`,
                'schema.min-items', type));
        }
        if (Number.isSafeInteger(schema.maxItems) && value.length > schema.maxItems) {
            errors.push(error(path, `List must contain at most ${schema.maxItems} items`,
                'schema.max-items', type));
        }
    } else if (type === 'map' && !isPlainObject(value)) {
        errors.push(error(path, 'Value must be a keyed map', 'schema.map', type));
    } else if (type === 'map') {
        for (const key of Object.keys(value)) {
            if (schema.keyPattern && !(new RegExp(schema.keyPattern).test(key))) {
                errors.push(error(childPath(path, key), 'Map key has an unsupported format',
                    'schema.map-key', type));
            }
        }
    } else if (type === 'union' && !branch) {
        const discriminatorPath = schema.discriminator
            ? childPath(path, schema.discriminator) : path;
        errors.push(error(discriminatorPath, 'Value does not select a supported union variant',
            'schema.union', type));
    } else if (type === 'string') {
        if (typeof value !== 'string') {
            errors.push(error(path, `${label} must be text`, 'schema.string', type));
        } else {
            if (Number.isSafeInteger(schema.minLength) && value.length < schema.minLength) {
                errors.push(error(path, `Text must contain at least ${schema.minLength} characters`,
                    'schema.min-length', type));
            }
            if (Number.isSafeInteger(schema.maxLength) && value.length > schema.maxLength) {
                errors.push(error(path, `Text must contain at most ${schema.maxLength} characters`,
                    'schema.max-length', type));
            }
            if (schema.pattern && !(new RegExp(schema.pattern).test(value))) {
                errors.push(error(path, 'Text has an unsupported format', 'schema.pattern', type));
            }
        }
    } else if (type === 'color' && !isSerializedColor(value)) {
        errors.push(error(path, `${label} must be a six- or eight-digit hex color`,
            'schema.color', type));
    } else if (type === 'number' || type === 'integer') {
        if (typeof value !== 'number' || !Number.isFinite(value)
            || (type === 'integer' && !Number.isSafeInteger(value))) {
            errors.push(error(path, type === 'integer'
                ? `${label} must be an integer`
                : `${label} must be a finite number`,
                `schema.${type}`, type));
        } else {
            if (Number.isFinite(schema.min) && value < schema.min) {
                errors.push(error(path, `${label} must be at least ${schema.min}`, 'schema.min', type));
            }
            if (Number.isFinite(schema.max) && value > schema.max) {
                errors.push(error(path, `${label} must be at most ${schema.max}`, 'schema.max', type));
            }
        }
    } else if (type === 'boolean' && typeof value !== 'boolean') {
        errors.push(error(path, `${label} must be true or false`, 'schema.boolean', type));
    } else if (type === 'enum' && !optionValues(schema).includes(value)) {
        errors.push(error(path, `${label} has an unsupported value`, 'schema.enum', type));
    } else if (type === 'asset' && (!isPlainObject(value) || !ASSET_HASH.test(value.hash || ''))) {
        errors.push(error(path, `${label} must reference a content-addressed asset`, 'schema.asset', type));
    } else if (type === 'actions' && !Array.isArray(value)) {
        errors.push(error(path, `${label} must be an action list`, 'schema.actions', type));
    } else if (type === 'vector2' || type === 'vector3') {
        const axes = type === 'vector3' ? ['x', 'y', 'z'] : ['x', 'y'];
        if (!isPlainObject(value) || !axes.every((axis) => Number.isFinite(value[axis]))) {
            errors.push(error(path, `${label} must be a vector with finite ${axes.join('/').toUpperCase()} axes`,
                `schema.${type}`, type));
        } else {
            if (Number.isFinite(schema.min) && axes.some((axis) => value[axis] < schema.min)) {
                errors.push(error(path, `${label} axes must be at least ${schema.min}`,
                    'schema.min', type));
            }
            if (Number.isFinite(schema.max) && axes.some((axis) => value[axis] > schema.max)) {
                errors.push(error(path, `${label} axes must be at most ${schema.max}`,
                    'schema.max', type));
            }
        }
    } else if (type === 'curve' && !isValidCurve(value, {
        minValue: schema.minValue,
        maxValue: schema.maxValue
    })) {
        errors.push(error(path, `${label} must be an ascending list of curve keys with finite values`,
            'schema.curve', type));
    } else if (type === 'gradient'
        && (!isValidGradient(value) || value.length > GRADIENT_MAX_STOPS)) {
        errors.push(error(path, `${label} must be 1-${GRADIENT_MAX_STOPS} ascending stops with hex colors`,
            'schema.gradient', type));
    } else if (type === 'reference') {
        errors.push(...validateComponentReference(value, schema, { ...options, path }));
    } else if (type === 'behavior' && typeof value !== 'string') {
        errors.push(error(path, `${label} must name a behavior type`, 'schema.behavior', type));
    } else if (type === 'object' && !isPlainObject(value)) {
        errors.push(error(path, `${label} must be an object`, 'schema.object', type));
    } else if (type === 'array' && !Array.isArray(value)) {
        errors.push(error(path, `${label} must be a list`, 'schema.array', type));
    }

    if (typeof schema.validate === 'function') {
        try {
            const result = schema.validate(value, event);
            const custom = result === undefined || result === null
                ? [] : Array.isArray(result) ? result : [result];
            for (const item of custom) {
                if (typeof item === 'string') {
                    errors.push(error(path, item, 'schema.custom', type));
                } else if (isPlainObject(item) && typeof item.message === 'string') {
                    errors.push(error(item.path || path, item.message,
                        item.code || 'schema.custom', type, item.details));
                }
            }
        } catch (caught) {
            errors.push(error(path, `Schema validation failed: ${caught?.message || String(caught)}`,
                'schema.custom-failed', type));
        }
    }
}

/** Validate every active recursive node and return precise, structured errors. */
export function validateComponentSchema(schema, value, options = {}) {
    const errors = [];
    visitComponentSchema(schema, value, {
        enter: (event) => validateEvent(event, errors, options)
    }, {
        ...options,
        includeUnknown: true,
        visitOpaque: false
    });
    return errors;
}

/** Normalize every typed reference in a cloned value tree. */
export function normalizeComponentSchemaReferences(schema, value, options = {}) {
    return mapComponentSchema(schema, value, (event) => event.type === 'reference'
        ? normalizeComponentReference(event.value, event.schema, {
            ...options,
            path: event.path
        })
        : SCHEMA_KEEP, options);
}

/**
 * Map typed references in a cloned value tree. Returning undefined/SCHEMA_KEEP
 * preserves the original representation; returning a value replaces it.
 */
export function mapComponentSchemaReferences(schema, value, mapper, options = {}) {
    return mapComponentSchema(schema, value, (event) => {
        if (event.type !== 'reference') return SCHEMA_KEEP;
        const reference = normalizeComponentReference(event.value, event.schema, {
            ...options,
            path: event.path
        });
        const mapped = mapper(reference, event);
        return mapped === undefined ? SCHEMA_KEEP : mapped;
    }, options);
}

/** Discover typed assets, plus opaque hash manifests when fail-closed GC needs them. */
export function collectComponentSchemaAssets(schema, value, options = {}) {
    const assets = [];
    const seenPaths = new Set();
    visitComponentSchema(schema, value, {
        enter(event) {
            const typed = event.type === 'asset';
            const opaque = event.unknown && options.includeUnknown !== false;
            if ((!typed && !opaque) || !isPlainObject(event.value)
                || !ASSET_HASH.test(event.value.hash || '') || seenPaths.has(event.path)) return;
            seenPaths.add(event.path);
            assets.push({
                path: event.path,
                pathSegments: [...event.pathSegments],
                asset: options.clone === false ? event.value : cloneValue(event.value),
                typed,
                unknown: !typed,
                schema: typed ? event.schema : null
            });
        }
    }, {
        ...options,
        includeUnknown: options.includeUnknown !== false,
        visitOpaque: true
    });
    return assets;
}

/** Clone configuration through the canonical traversal boundary. */
export function cloneComponentSchemaValue(schema, value, options = {}) {
    return mapComponentSchema(schema, value, null, options);
}

/** Apply a path-aware migration callback to every active known node. */
export function migrateComponentSchemaValue(schema, value, migrator, options = {}) {
    if (typeof migrator !== 'function') return cloneComponentSchemaValue(schema, value, options);
    return mapComponentSchema(schema, value, (event) => {
        const migrated = migrator(event.value, event, {
            fromVersion: options.fromVersion ?? null,
            toVersion: options.toVersion ?? null
        });
        return migrated === undefined ? SCHEMA_KEEP : migrated;
    }, options);
}

/** One pass-oriented diagnostic bundle for inspectors and import tooling. */
export function collectComponentSchemaDiagnostics(schema, value, options = {}) {
    const references = [];
    const actionLists = [];
    const unknownPaths = new Set();
    visitComponentSchema(schema, value, {
        enter(event) {
            if (event.unknown) {
                unknownPaths.add(event.path);
            } else if (event.type === 'reference') {
                references.push({
                    path: event.path,
                    reference: normalizeComponentReference(event.value, event.schema, options),
                    schema: event.schema
                });
            } else if (event.type === 'actions' && Array.isArray(event.value)) {
                actionLists.push({
                    path: event.path,
                    pathSegments: [...event.pathSegments],
                    actions: options.clone === false ? event.value : cloneValue(event.value)
                });
            }
        }
    }, { ...options, includeUnknown: true, visitOpaque: true });
    return {
        errors: validateComponentSchema(schema, value, options),
        references,
        actionLists,
        assets: collectComponentSchemaAssets(schema, value, options),
        unknownPaths: [...unknownPaths]
    };
}
