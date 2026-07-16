import { isSerializedColor } from '../../../core/color.js';
import {
    GRADIENT_MAX_STOPS,
    isValidCurve,
    isValidGradient
} from './PropertyValues.js';

const OBJECT_REF_MAX_LENGTH = 128;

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

/**
 * Owner-aware registry for serializable GRID component definitions.
 *
 * Definitions are trusted installed code. Component instances remain plain
 * JSON and can therefore be preserved even when their definition is absent.
 */
export class ComponentRegistry {
    constructor(previousDefinitions = null) {
        this.definitions = previousDefinitions instanceof Map
            ? previousDefinitions
            : new Map();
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
            defaultProperties: cloneJSON(definition.defaultProperties || {}, {}),
            propertySchema: definition.propertySchema || {},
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
            properties: {
                ...cloneJSON(definition.defaultProperties, {}),
                ...cloneJSON(properties, {})
            }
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
            properties: {
                ...cloneJSON(definition.defaultProperties, {}),
                ...(isPlainObject(component.properties) ? component.properties : {})
            }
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
        const errors = [];
        for (const [key, field] of Object.entries(schema || {})) {
            const value = properties[key];
            const path = `properties.${key}`;
            if ((value === undefined || value === null || value === '') && field.required) {
                errors.push({ path, message: `${field.label || key} is required` });
                continue;
            }
            if (value === undefined || value === null) continue;

            if (field.type === 'string' && typeof value !== 'string') {
                errors.push({ path, message: `${field.label || key} must be text` });
            } else if (field.type === 'color' && !isSerializedColor(value)) {
                errors.push({
                    path,
                    message: `${field.label || key} must be a six- or eight-digit hex color`
                });
            } else if (field.type === 'number' || field.type === 'integer') {
                if (typeof value !== 'number' || !Number.isFinite(value)) {
                    errors.push({
                        path,
                        message: field.type === 'integer'
                            ? `${field.label || key} must be an integer`
                            : `${field.label || key} must be a finite number`
                    });
                } else if (field.type === 'integer' && !Number.isSafeInteger(value)) {
                    errors.push({ path, message: `${field.label || key} must be an integer` });
                } else {
                    if (Number.isFinite(field.min) && value < field.min) {
                        errors.push({ path, message: `${field.label || key} must be at least ${field.min}` });
                    }
                    if (Number.isFinite(field.max) && value > field.max) {
                        errors.push({ path, message: `${field.label || key} must be at most ${field.max}` });
                    }
                }
            } else if (field.type === 'boolean' && typeof value !== 'boolean') {
                errors.push({ path, message: `${field.label || key} must be true or false` });
            } else if (field.type === 'enum') {
                const values = (field.options || []).map((option) =>
                    isPlainObject(option) ? option.value : option);
                if (!values.includes(value)) {
                    errors.push({ path, message: `${field.label || key} has an unsupported value` });
                }
            } else if (field.type === 'asset') {
                if (!isPlainObject(value) || !/^[a-f0-9]{64}$/i.test(value.hash || '')) {
                    errors.push({ path, message: `${field.label || key} must reference a content-addressed asset` });
                }
            } else if (field.type === 'actions' && !Array.isArray(value)) {
                errors.push({ path, message: `${field.label || key} must be an action list` });
            } else if (field.type === 'vector2' || field.type === 'vector3') {
                const axes = field.type === 'vector3' ? ['x', 'y', 'z'] : ['x', 'y'];
                if (!isPlainObject(value) || !axes.every((axis) => Number.isFinite(value[axis]))) {
                    errors.push({
                        path,
                        message: `${field.label || key} must be a vector with finite ${axes.join('/').toUpperCase()} axes`
                    });
                } else {
                    if (Number.isFinite(field.min) && axes.some((axis) => value[axis] < field.min)) {
                        errors.push({ path, message: `${field.label || key} axes must be at least ${field.min}` });
                    }
                    if (Number.isFinite(field.max) && axes.some((axis) => value[axis] > field.max)) {
                        errors.push({ path, message: `${field.label || key} axes must be at most ${field.max}` });
                    }
                }
            } else if (field.type === 'curve') {
                if (!isValidCurve(value, { minValue: field.minValue, maxValue: field.maxValue })) {
                    errors.push({
                        path,
                        message: `${field.label || key} must be an ascending list of curve keys with finite values`
                    });
                }
            } else if (field.type === 'gradient') {
                if (!isValidGradient(value) || value.length > GRADIENT_MAX_STOPS) {
                    errors.push({
                        path,
                        message: `${field.label || key} must be 1-${GRADIENT_MAX_STOPS} ascending stops with hex colors`
                    });
                }
            } else if (field.type === 'objectRef') {
                if (typeof value !== 'string' || !value || value.length > OBJECT_REF_MAX_LENGTH) {
                    errors.push({ path, message: `${field.label || key} must reference an object by stable ID` });
                }
            } else if (field.type === 'componentRef') {
                const validObjectId = value?.objectId === undefined ||
                    (typeof value.objectId === 'string' && value.objectId &&
                        value.objectId.length <= OBJECT_REF_MAX_LENGTH);
                const validComponentId = typeof value?.componentId === 'string' &&
                    value.componentId && value.componentId.length <= OBJECT_REF_MAX_LENGTH;
                if (!isPlainObject(value) || !validObjectId || !validComponentId) {
                    errors.push({
                        path,
                        message: `${field.label || key} must reference a component by stable ID`
                    });
                }
            } else if (field.type === 'behavior' && typeof value !== 'string') {
                errors.push({ path, message: `${field.label || key} must name a behavior type` });
            } else if (field.type === 'object' && !isPlainObject(value)) {
                errors.push({ path, message: `${field.label || key} must be an object` });
            } else if (field.type === 'array' && !Array.isArray(value)) {
                errors.push({ path, message: `${field.label || key} must be a list` });
            }
        }
        return errors;
    }
}

/**
 * Clone component configuration for a duplicated object. Component IDs are
 * per-instance identities, so copies receive fresh IDs while trigger targets
 * that point at another component on `self` are remapped consistently.
 */
export function cloneComponentInstances(components, idFactory = createStableId) {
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

    const remap = (value, parentKey = null) => {
        if (Array.isArray(value)) {
            for (let index = 0; index < value.length; index++) {
                value[index] = remap(value[index], null);
            }
            return value;
        }
        if (!isPlainObject(value)) return value;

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
    return remap(clones);
}
