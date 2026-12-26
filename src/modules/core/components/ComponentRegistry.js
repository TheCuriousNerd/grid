// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import {
    applyComponentSchemaDefaults,
    cloneComponentSchemaValue,
    collectComponentSchemaAssets,
    collectComponentSchemaDiagnostics,
    createComponentPropertySchema,
    mapComponentSchemaReferences,
    normalizeComponentSchema,
    validateComponentSchema
} from './ComponentSchema.js';
import {
    normalizeComponentReplicationDefinition
} from './ComponentReplicationContract.js';

const COMPONENT_ID_FALLBACK_PREFIX = 'component';

export function cloneJSON(value, fallback = null) {
    if (value === undefined) return fallback;
    try {
        return JSON.parse(JSON.stringify(value));
    } catch {
        return fallback;
    }
}

export function createStableId(prefix = COMPONENT_ID_FALLBACK_PREFIX) {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
    return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function normalizeTargets(targets) {
    const values = Array.isArray(targets) ? targets : [targets];
    return [...new Set(values.filter((value) => value === 'object' || value === 'space'))];
}

function validateDefinition(definition) {
    if (!isPlainObject(definition)) throw new Error('Component definition must be an object');
    if (typeof definition.type !== 'string' || !definition.type.trim()) {
        throw new Error('Component definition requires a type identifier');
    }
    if (!Number.isSafeInteger(definition.version) || definition.version < 1) {
        throw new Error(`Component '${definition.type}' requires a positive integer version`);
    }
    const targets = normalizeTargets(definition.targets);
    if (!targets.length) {
        throw new Error(`Component '${definition.type}' must target objects, spaces, or both`);
    }
    if (definition.defaultProperties !== undefined && !isPlainObject(definition.defaultProperties)) {
        throw new Error(`Component '${definition.type}' defaultProperties must be an object`);
    }
    if (definition.propertySchema !== undefined && !isPlainObject(definition.propertySchema)) {
        throw new Error(`Component '${definition.type}' propertySchema must be an object`);
    }
    return targets;
}

/** Everyday search words, most relevant first. They never affect saved data. */
function normalizeKeywords(keywords) {
    if (!Array.isArray(keywords)) return [];
    const cleaned = keywords
        .filter((keyword) => typeof keyword === 'string')
        .map((keyword) => keyword.trim().toLocaleLowerCase())
        .filter(Boolean);
    return [...new Set(cleaned)].slice(0, 40);
}

/** Settings shown first, in this order. The rest wait under More settings. */
function normalizeEssentials(essentials, propertySchema) {
    if (!Array.isArray(essentials)) return [];
    return [...new Set(essentials)].filter((key) =>
        typeof key === 'string' && Object.prototype.hasOwnProperty.call(propertySchema || {}, key));
}

/**
 * Values a newly added component begins with, where they should differ from
 * `defaultProperties`. Those fill gaps in saved records, so changing one would
 * change objects people already made.
 */
function normalizeStartProperties(startProperties, propertySchema) {
    if (!isPlainObject(startProperties)) return {};
    return cloneJSON(Object.fromEntries(Object.entries(startProperties).filter(([key]) =>
        Object.prototype.hasOwnProperty.call(propertySchema || {}, key))), {});
}

/**
 * Owner-aware registry for serializable GRID component definitions.
 *
 * Definitions are trusted installed code. Component instances remain plain
 * JSON and can therefore be preserved even when their definition is absent.
 */
export class ComponentRegistry {
    constructor(previousDefinitions = null) {
        this.definitions = new Map();
        if (previousDefinitions instanceof Map) {
            for (const [type, entry] of previousDefinitions) {
                if (!entry?.definition) continue;
                this.definitions.set(type, {
                    ...entry,
                    definition: {
                        ...entry.definition,
                        replication: normalizeComponentReplicationDefinition(entry.definition)
                    }
                });
            }
        }
    }

    register(definition, { owner = null, replace = false } = {}) {
        const targets = validateDefinition(definition);
        const type = definition.type.trim();
        const existing = this.definitions.get(type);
        if (existing && !replace && existing.owner !== owner) {
            console.warn(
                `[Components] Type '${type}' is already registered by ` +
                `'${existing.owner || 'unknown'}'; registration by ` +
                `'${owner || 'unknown'}' refused`
            );
            return null;
        }

        const propertySchema = Object.fromEntries(Object.entries(definition.propertySchema || {})
            .map(([key, schema]) => [key, normalizeComponentSchema(schema)]));
        const propertyTreeSchema = createComponentPropertySchema(
            propertySchema,
            definition.defaultProperties || {}
        );
        const defaultProperties = applyComponentSchemaDefaults(
            propertyTreeSchema,
            cloneJSON(definition.defaultProperties || {}, {})
        );
        // Definitions are trusted executable code, so reject an invalid
        // replication contract when the definition is registered rather than
        // discovering it after a remote packet reaches a live instance. Every
        // definition receives the immutable local-only default contract when
        // it does not opt into shared runtime state explicitly.
        const replication = normalizeComponentReplicationDefinition({
            ...definition,
            propertySchema
        });
        const normalized = {
            category: 'General',
            displayName: type,
            description: '',
            allowMultiple: true,
            defaultProperties: {},
            propertySchema: {},
            actions: {},
            ...definition,
            type,
            targets,
            keywords: normalizeKeywords(definition.keywords),
            essentials: normalizeEssentials(definition.essentials, propertySchema),
            startProperties: normalizeStartProperties(definition.startProperties, propertySchema),
            runtimeScope: ['active', 'visible', 'background'].includes(definition.runtimeScope)
                ? definition.runtimeScope
                : 'active',
            defaultProperties,
            propertySchema,
            propertyTreeSchema,
            replication,
            actions: definition.actions || {}
        };
        const entry = { definition: normalized, owner };
        this.definitions.set(type, entry);
        return () => {
            if (this.definitions.get(type) !== entry) return false;
            this.definitions.delete(type);
            return true;
        };
    }

    unregister(type, owner = undefined) {
        const existing = this.definitions.get(type);
        if (!existing) return false;
        if (owner !== undefined && existing.owner !== owner) return false;
        this.definitions.delete(type);
        return true;
    }

    purgeByOwner(owner) {
        const removed = [];
        if (!owner) return removed;
        for (const [type, entry] of [...this.definitions]) {
            if (entry.owner !== owner) continue;
            this.definitions.delete(type);
            removed.push(type);
        }
        return removed;
    }

    get(type) {
        return this.definitions.get(type)?.definition || null;
    }

    getEntry(type) {
        return this.definitions.get(type) || null;
    }

    list(targetKind = null) {
        return [...this.definitions.values()]
            .map((entry) => entry.definition)
            .filter((definition) => !targetKind || definition.targets.includes(targetKind))
            .sort((a, b) => {
                const category = String(a.category).localeCompare(String(b.category));
                return category || String(a.displayName).localeCompare(String(b.displayName));
            });
    }

    create(type, properties = {}, options = {}) {
        const definition = this.get(type);
        if (!definition) throw new Error(`Unknown component type '${type}'`);
        const component = {
            id: options.id || createStableId(),
            type,
            version: definition.version,
            enabled: options.enabled !== false,
            properties: applyComponentSchemaDefaults(
                definition.propertyTreeSchema,
                cloneJSON(properties, {})
            )
        };
        const result = this.prepare(component, options.targetKind || null);
        if (result.errors.length) {
            throw new Error(result.errors.map((error) => error.message).join('; '));
        }
        return result.component;
    }

    /**
     * Normalize and migrate a known component. Unknown records are cloned but
     * otherwise untouched so an unavailable plugin never destroys user data.
     */
    prepare(rawComponent, targetKind = null) {
        const raw = cloneJSON(rawComponent, null);
        if (!isPlainObject(raw)) {
            return {
                component: rawComponent,
                definition: null,
                known: false,
                migrated: false,
                unsupportedVersion: false,
                errors: [{ path: '', message: 'Component must be a JSON object' }]
            };
        }

        const definition = this.get(raw.type);
        if (!definition) {
            return {
                component: raw,
                definition: null,
                known: false,
                migrated: false,
                unsupportedVersion: false,
                errors: this._validateBase(raw)
            };
        }

        // Preserve malformed known records instead of normalizing bad scalar
        // types into apparently valid configuration. Missing fields are still
        // treated as legacy defaults (version 1, enabled, empty properties),
        // but an explicitly invalid value remains visible and repairable.
        const rawBaseErrors = this._validateRawKnownBase(raw);
        if (rawBaseErrors.length) {
            return {
                component: raw,
                definition,
                known: true,
                migrated: false,
                unsupportedVersion: false,
                errors: rawBaseErrors
            };
        }

        if (targetKind && !definition.targets.includes(targetKind)) {
            return {
                component: raw,
                definition,
                known: true,
                migrated: false,
                unsupportedVersion: false,
                errors: [{
                    path: 'type',
                    message: `${definition.displayName} cannot be attached to a ${targetKind}`
                }]
            };
        }

        let component = raw;
        let version = Number.isSafeInteger(component.version) ? component.version : 1;
        let migrated = false;
        if (version > definition.version) {
            return {
                component,
                definition,
                known: true,
                migrated: false,
                unsupportedVersion: true,
                errors: [{
                    path: 'version',
                    message: `${definition.displayName} version ${version} is newer than the installed version ${definition.version}`
                }]
            };
        }

        while (version < definition.version) {
            const migrate = definition.migrations?.[version] || definition.migrate;
            if (typeof migrate !== 'function') {
                return {
                    component: raw,
                    definition,
                    known: true,
                    migrated: false,
                    unsupportedVersion: true,
                    errors: [{
                        path: 'version',
                        message: `No migration is available from ${definition.displayName} version ${version}`
                    }]
                };
            }
            try {
                const next = migrate(cloneJSON(component, {}), version);
                if (!isPlainObject(next)) {
                    throw new Error('returned invalid data');
                }
                const nextVersion = next.version;
                if (nextVersion !== version + 1) {
                    throw new Error('did not advance exactly one version');
                }
                if (next.id !== component.id || typeof next.id !== 'string' || !next.id) {
                    throw new Error('changed or removed the stable component ID');
                }
                if (next.type !== component.type || next.type !== definition.type) {
                    throw new Error('changed or removed the component type');
                }
                if (typeof next.enabled !== 'boolean' || !isPlainObject(next.properties)) {
                    throw new Error('returned incomplete component configuration');
                }
                component = next;
                version = nextVersion;
                migrated = true;
            } catch (error) {
                // A faulty plugin migration must not prevent the surrounding
                // object or space from loading. Keep the original JSON intact
                // and surface the problem as a component-local editor error.
                return {
                    component: raw,
                    definition,
                    known: true,
                    migrated: false,
                    unsupportedVersion: false,
                    errors: [{
                        path: 'version',
                        message: `${definition.displayName} migration from version ${version} failed: ${error?.message || String(error)}`
                    }]
                };
            }
        }

        component = {
            ...component,
            id: typeof component.id === 'string' && component.id
                ? component.id
                : createStableId(),
            type: definition.type,
            version: definition.version,
            enabled: component.enabled !== false,
            properties: applyComponentSchemaDefaults(
                definition.propertyTreeSchema,
                isPlainObject(component.properties) ? component.properties : {}
            )
        };

        const errors = [
            ...this._validateBase(component),
            ...this._validateProperties(component.properties, definition.propertySchema)
        ];
        if (typeof definition.validate === 'function') {
            try {
                const validationResult = definition.validate(component);
                const custom = validationResult === undefined || validationResult === null
                    ? []
                    : Array.isArray(validationResult) ? validationResult : [validationResult];
                for (const error of custom) {
                    if (typeof error === 'string') {
                        errors.push({ path: '', message: error });
                    } else if (isPlainObject(error) && typeof error.message === 'string') {
                        errors.push({ path: typeof error.path === 'string' ? error.path : '', message: error.message });
                    } else {
                        errors.push({ path: '', message: `${definition.displayName} returned an invalid validation error` });
                    }
                }
            } catch (error) {
                errors.push({
                    path: '',
                    message: `${definition.displayName} validation failed: ${error?.message || String(error)}`
                });
            }
        }

        return {
            component,
            definition,
            known: true,
            migrated,
            unsupportedVersion: false,
            errors
        };
    }

    validate(component, targetKind = null) {
        return this.prepare(component, targetKind).errors;
    }

    validateProperty(type, property, value) {
        const field = this.get(type)?.propertySchema?.[property];
        if (!field) return [{ path: `properties.${property}`, message: 'Unsupported component property' }];
        return this._validateProperties({ [property]: value }, { [property]: field });
    }

    _validateBase(component) {
        const errors = [];
        if (typeof component.id !== 'string' || !component.id) {
            errors.push({ path: 'id', message: 'Component ID must be a non-empty string' });
        }
        if (typeof component.type !== 'string' || !component.type) {
            errors.push({ path: 'type', message: 'Component type must be a non-empty string' });
        }
        if (!Number.isSafeInteger(component.version) || component.version < 1) {
            errors.push({ path: 'version', message: 'Component version must be a positive integer' });
        }
        if (component.enabled !== undefined && typeof component.enabled !== 'boolean') {
            errors.push({ path: 'enabled', message: 'Component enabled state must be boolean' });
        }
        if (!isPlainObject(component.properties)) {
            errors.push({ path: 'properties', message: 'Component properties must be an object' });
        }
        return errors;
    }

    _validateRawKnownBase(component) {
        const errors = [];
        if (Object.prototype.hasOwnProperty.call(component, 'id') &&
            (typeof component.id !== 'string' || !component.id)) {
            errors.push({ path: 'id', message: 'Component ID must be a non-empty string' });
        }
        if (Object.prototype.hasOwnProperty.call(component, 'version') &&
            (!Number.isSafeInteger(component.version) || component.version < 1)) {
            errors.push({ path: 'version', message: 'Component version must be a positive integer' });
        }
        if (Object.prototype.hasOwnProperty.call(component, 'enabled') &&
            typeof component.enabled !== 'boolean') {
            errors.push({ path: 'enabled', message: 'Component enabled state must be boolean' });
        }
        if (Object.prototype.hasOwnProperty.call(component, 'properties') &&
            !isPlainObject(component.properties)) {
            errors.push({ path: 'properties', message: 'Component properties must be an object' });
        }
        return errors;
    }

    _validateProperties(properties, schema) {
        if (!isPlainObject(properties)) return [];
        return validateComponentSchema(
            createComponentPropertySchema(schema || {}, {}),
            properties,
            { path: 'properties' }
        );
    }

    collectAssets(component, { includeUnknown = true } = {}) {
        const definition = this.get(component?.type);
        if (!definition) return [];
        return collectComponentSchemaAssets(
            definition.propertyTreeSchema,
            component?.properties || {},
            { path: 'properties', includeUnknown }
        );
    }

    mapReferences(component, mapper, options = {}) {
        const definition = this.get(component?.type);
        if (!definition || typeof mapper !== 'function') return cloneJSON(component, component);
        const next = cloneJSON(component, component);
        next.properties = mapComponentSchemaReferences(
            definition.propertyTreeSchema,
            next.properties || {},
            mapper,
            { ...options, path: 'properties' }
        );
        return next;
    }

    cloneProperties(component) {
        const definition = this.get(component?.type);
        if (!definition) return cloneJSON(component?.properties, {});
        return cloneComponentSchemaValue(
            definition.propertyTreeSchema,
            component?.properties || {},
            { path: 'properties' }
        );
    }

    diagnostics(component, options = {}) {
        const definition = this.get(component?.type);
        if (!definition) {
            return { errors: [], references: [], actionLists: [], assets: [], unknownPaths: ['properties'] };
        }
        return collectComponentSchemaDiagnostics(
            definition.propertyTreeSchema,
            component?.properties || {},
            { ...options, path: 'properties' }
        );
    }
}

/**
 * Clone component configuration for a duplicated object. Component IDs are
 * per-instance identities, so copies receive fresh IDs while trigger targets
 * that point at another component on `self` are remapped consistently.
 */
export function cloneComponentInstances(components, idFactory = createStableId, registry = null) {
    if (!Array.isArray(components)) return [];
    const clones = cloneJSON(components, []);
    const idMap = new Map();
    for (const component of clones) {
        if (!isPlainObject(component)) continue;
        const oldId = typeof component.id === 'string' ? component.id : null;
        const nextId = idFactory();
        if (oldId) idMap.set(oldId, nextId);
        component.id = nextId;
    }

    // No-code action lists also live inside State Machine states/transitions,
    // not only at properties.actions. Regenerate every structurally identified
    // action ID so duplicated/template-instantiated objects never share editor
    // identities with their source.
    const regenerateActionIds = (value, parentKey = null) => {
        if (Array.isArray(value)) {
            for (const child of value) {
                if (['actions', 'onEnter', 'onExit'].includes(parentKey)
                    && isPlainObject(child)
                    && typeof child.type === 'string'
                    && isPlainObject(child.target)) {
                    child.id = idFactory('action');
                }
                regenerateActionIds(child, null);
            }
            return;
        }
        if (!isPlainObject(value)) return;
        for (const [key, child] of Object.entries(value)) regenerateActionIds(child, key);
    };
    for (const component of clones) regenerateActionIds(component?.properties);

    // Schema-typed references carry an explicit scope contract. Map them before
    // applying the legacy structural heuristic, and remember the mapped value
    // objects so that heuristic cannot reinterpret an external/space reference
    // merely because its componentId matches one of the copied components.
    const typedReferenceValues = new WeakSet();
    if (registry?.mapReferences) {
        for (let index = 0; index < clones.length; index++) {
            clones[index] = registry.mapReferences(clones[index], (reference, event) => {
                let mapped;
                if (reference.kind === 'component' && reference.scope === 'self'
                    && idMap.has(reference.componentId)) {
                    const nextId = idMap.get(reference.componentId);
                    mapped = typeof event.value === 'string'
                        ? nextId
                        : {
                            ...event.value,
                            componentId: nextId,
                            ...(event.value?.state === 'missing' ? { state: 'resolved' } : {})
                        };
                }
                const retained = mapped === undefined ? event.value : mapped;
                if (isPlainObject(retained)) typedReferenceValues.add(retained);
                return mapped;
            });
        }
    }

    const remap = (value, parentKey = null) => {
        if (Array.isArray(value)) {
            for (let index = 0; index < value.length; index++) {
                value[index] = remap(value[index], null);
            }
            return value;
        }
        if (!isPlainObject(value)) return value;
        if (typedReferenceValues.has(value)) return value;

        // Trigger/action targets explicitly name their object. Remap a target
        // only when it addresses the copied object; an external object's
        // component ID must remain untouched even if it happens to match.
        if (idMap.has(value.componentId)
            && (parentKey !== 'target' || !value.objectId || value.objectId === 'self')) {
            value.componentId = idMap.get(value.componentId);
        }
        for (const [childKey, child] of Object.entries(value)) {
            if (childKey !== 'componentId') value[childKey] = remap(child, childKey);
        }
        return value;
    };
    remap(clones);
    return clones;
}
