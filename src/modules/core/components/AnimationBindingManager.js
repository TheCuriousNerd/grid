// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import {
    clearEntityPersistenceTransform,
    getEntityPersistenceTransform,
    setEntityPersistenceTransform
} from '../entities/Entity.js';
import {
    ANIMATION_LIMITS,
    animationBindingKey,
    blendAnimationValues,
    normalizeAnimationBinding,
    validateAnimationBinding
} from './AnimationAssets.js';
import { visitComponentSchema } from './ComponentSchema.js';

const TRANSFORM_CHANNELS = new Set(['position', 'rotation', 'scale', 'quaternion']);
const TRANSFORM_AXES = new Set(['x', 'y', 'z']);
const ANIMATION_TYPES = new Set([
    'number', 'boolean', 'string', 'color', 'vector2', 'vector3', 'quaternion'
]);
const EPSILON = 1e-9;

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

function finite(value, fallback = 0) {
    const numeric = typeof value === 'string' && value.trim() === ''
        ? NaN
        : Number(value);
    return Number.isFinite(numeric) ? numeric : fallback;
}

function vector(value, fallback = 0) {
    return {
        x: finite(value?.x, fallback),
        y: finite(value?.y, fallback),
        z: finite(value?.z, fallback)
    };
}

function captureTransform(object) {
    return {
        position: vector(object?.position, 0),
        rotation: vector(object?.rotation, 0),
        scale: vector(object?.scale, 1)
    };
}

function valueAtPath(root, path) {
    let value = root;
    for (const segment of path) {
        if (value === null || value === undefined) return undefined;
        value = value[segment];
    }
    return value;
}

function pathsEqual(left, right) {
    return left.length === right.length
        && left.every((segment, index) => Object.is(segment, right[index]));
}

function pathOverlaps(left, right) {
    const length = Math.min(left.length, right.length);
    for (let index = 0; index < length; index++) {
        if (!Object.is(left[index], right[index])) return false;
    }
    return true;
}

function valuesEqual(left, right, epsilon = EPSILON) {
    if (typeof left === 'number' || typeof right === 'number') {
        return Number.isFinite(Number(left)) && Number.isFinite(Number(right))
            && Math.abs(Number(left) - Number(right)) <= epsilon;
    }
    if (left === right) return true;
    if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
    const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
    return [...keys].every((key) => valuesEqual(left[key], right[key], epsilon));
}

function transformMatches(object, snapshot) {
    if (!object || !snapshot) return false;
    return ['position', 'rotation', 'scale'].every((channel) =>
        valuesEqual(vector(object[channel], channel === 'scale' ? 1 : 0), snapshot[channel]));
}

function mergeChangedTransform(base, current, previousPresentation) {
    const merged = captureTransform(base);
    for (const channel of ['position', 'rotation', 'scale']) {
        for (const axis of ['x', 'y', 'z']) {
            if (valuesEqual(current?.[channel]?.[axis], previousPresentation?.[channel]?.[axis])) {
                continue;
            }
            merged[channel][axis] = current[channel][axis];
        }
    }
    return merged;
}

function syncObjectMesh(object) {
    const mesh = object?.mesh;
    if (!mesh) return;
    mesh.position?.copy?.(object.position);
    mesh.rotation?.copy?.(object.rotation);
    mesh.scale?.copy?.(object.scale);
    mesh.updateMatrixWorld?.(true);
}

function quaternionFromRotation(rotation) {
    const euler = new THREE.Euler(
        finite(rotation?.x, 0),
        finite(rotation?.y, 0),
        finite(rotation?.z, 0),
        rotation?.order || 'XYZ'
    );
    const result = new THREE.Quaternion().setFromEuler(euler).normalize();
    return { x: result.x, y: result.y, z: result.z, w: result.w };
}

function normalizeTransformPath(path) {
    const segments = [...path];
    if (segments[0] === 'transform') segments.shift();
    if (!TRANSFORM_CHANNELS.has(segments[0])) return null;
    if (segments.length === 1) return segments;
    if (segments.length === 2 && TRANSFORM_AXES.has(segments[1])
        && segments[0] !== 'quaternion') return segments;
    return null;
}

function expectedTransformType(path) {
    if (path.length === 2) return 'number';
    return path[0] === 'quaternion' ? 'quaternion' : 'vector3';
}

function readObjectTransformValue(object, path) {
    if (path[0] === 'quaternion') return quaternionFromRotation(object?.rotation);
    const value = object?.[path[0]];
    if (path.length === 2) return finite(value?.[path[1]], 0);
    return vector(value, path[0] === 'scale' ? 1 : 0);
}

function readSnapshotTransformValue(snapshot, path) {
    if (path[0] === 'quaternion') return quaternionFromRotation(snapshot?.rotation);
    const value = snapshot?.[path[0]];
    if (path.length === 2) return finite(value?.[path[1]], 0);
    return vector(value, path[0] === 'scale' ? 1 : 0);
}

function applyObjectTransformValue(object, path, value) {
    if (!object?.position || !object?.rotation || !object?.scale) return false;
    if (path[0] === 'quaternion') {
        const quaternion = new THREE.Quaternion(
            finite(value?.x, 0), finite(value?.y, 0),
            finite(value?.z, 0), finite(value?.w, 1)
        );
        if (quaternion.lengthSq() <= 1e-12) return false;
        quaternion.normalize();
        object.rotation.setFromQuaternion(quaternion, object.rotation.order || 'XYZ');
    } else if (path.length === 2) {
        const numeric = Number(value);
        if (!Number.isFinite(numeric)) return false;
        object[path[0]][path[1]] = numeric;
    } else {
        if (!value || !['x', 'y', 'z'].every((axis) => Number.isFinite(Number(value[axis])))) {
            return false;
        }
        object[path[0]].set(Number(value.x), Number(value.y), Number(value.z));
    }
    syncObjectMesh(object);
    return true;
}

function valueMatchesType(type, value) {
    if (type === 'number') return Number.isFinite(value);
    if (type === 'boolean') return typeof value === 'boolean';
    if (type === 'string') return typeof value === 'string'
        && value.length <= ANIMATION_LIMITS.maxStringValueLength;
    if (type === 'color') return typeof value === 'string'
        && /^#[a-f0-9]{6}(?:[a-f0-9]{2})?$/i.test(value);
    if (type === 'vector2') return value && typeof value === 'object'
        && ['x', 'y'].every((axis) => Number.isFinite(value[axis]));
    if (type === 'vector3') return value && typeof value === 'object'
        && ['x', 'y', 'z'].every((axis) => Number.isFinite(value[axis]));
    if (type === 'quaternion') return value && typeof value === 'object'
        && ['x', 'y', 'z', 'w'].every((axis) => Number.isFinite(value[axis]))
        && Math.hypot(value.x, value.y, value.z, value.w) > 1e-12;
    return false;
}

function schemaAnimationType(event) {
    const schema = event?.schema || event?.ownerSchema;
    const type = schema?.type;
    if (event?.unknown && ['vector2', 'vector3'].includes(type)
        && ['x', 'y', 'z'].includes(String(event.key))) return 'number';
    if (type === 'number' || type === 'integer') return 'number';
    if (type === 'boolean') return 'boolean';
    if (type === 'color') return 'color';
    if (type === 'vector2' || type === 'vector3' || type === 'quaternion') return type;
    if (type === 'string' || type === 'enum' || type === 'behavior') return 'string';
    return null;
}

function findSchemaEvent(definition, component, path) {
    if (!definition?.propertyTreeSchema || !component?.properties) return null;
    const requested = ['properties', ...path];
    let found = null;
    visitComponentSchema(
        definition.propertyTreeSchema,
        component.properties,
        (event) => {
            if (!found && pathsEqual(event.pathSegments, requested)) found = event;
        },
        { path: 'properties', includeUnknown: true, visitOpaque: true }
    );
    return found;
}

function diagnostic(level, code, message, bindingKey = null, path = '') {
    return { level, code, message, bindingKey, path };
}

/**
 * Owner-scoped, presentation-only animation application.
 *
 * The manager never edits entity data or component records. Object transforms
 * use Entity's persistence override so a save observes the authored base.
 * Component properties require an explicit runtime presentation adapter:
 * `captureAnimationValue(path)`, `applyAnimationPresentation(path, value, meta)`
 * and optionally `clearAnimationPresentation(path, meta)`.
 */
export class AnimationBindingManager {
    constructor(options = {}) {
        this.grid = options.grid || null;
        this.resolveObject = typeof options.resolveObject === 'function'
            ? options.resolveObject
            : ({ objectId }) => this.grid?.modules.get('core.entities')?.api?.get?.(objectId) || null;
        this.resolveComponent = typeof options.resolveComponent === 'function'
            ? options.resolveComponent
            : () => null;
        this.onDiagnostic = typeof options.onDiagnostic === 'function'
            ? options.onDiagnostic
            : null;
        this.ownerRecords = new Map();
        this.targetStates = new Map();
        this.objectLeases = new Map();
        this.diagnostics = [];
        this.ownerSequence = 0;
        this.destroyed = false;
    }

    applyAnimationContributions(ownerToken, contributions = [], options = {}) {
        if (this.destroyed || ownerToken === null || ownerToken === undefined) {
            return { applied: 0, skipped: contributions?.length || 0, diagnostics: [
                diagnostic('error', 'invalid-owner', 'Animation contributions require a live owner token')
            ] };
        }
        if (!this.ownerRecords.has(ownerToken)
            && this.ownerRecords.size >= ANIMATION_LIMITS.maxRuntimeOwners) {
            const diagnostics = [diagnostic(
                'error', 'animation-owner-budget',
                `Animation presentation supports at most ${ANIMATION_LIMITS.maxRuntimeOwners} owners`
            )];
            this._recordDiagnostics(diagnostics);
            return { applied: 0, skipped: contributions?.length || 0, diagnostics };
        }
        const records = Array.isArray(contributions)
            ? contributions.slice(0, ANIMATION_LIMITS.maxEvaluationsPerFrame)
            : [];
        const localDiagnostics = [];
        const previous = this.ownerRecords.get(ownerToken);
        const next = {
            sequence: previous?.sequence ?? this.ownerSequence++,
            options: clone(options, {}),
            groups: new Map()
        };
        for (const contribution of records) {
            const prepared = this._prepareContribution(contribution, options, localDiagnostics);
            if (!prepared) continue;
            if (!next.groups.has(prepared.key)) {
                next.groups.set(prepared.key, {
                    binding: prepared.binding,
                    contributions: []
                });
            }
            const group = next.groups.get(prepared.key);
            if (group.binding.valueType !== prepared.binding.valueType) {
                localDiagnostics.push(diagnostic(
                    'error', 'binding-type-conflict',
                    `Binding '${prepared.key}' received conflicting value types`, prepared.key
                ));
                continue;
            }
            group.contributions.push({
                ...prepared.contribution,
                binding: prepared.binding,
                bindingKey: prepared.key,
                _ownerSequence: next.sequence
            });
        }
        this.ownerRecords.set(ownerToken, next);
        const touched = new Set([
            ...(previous?.groups?.keys?.() || []),
            ...next.groups.keys()
        ]);
        let applied = 0;
        for (const key of touched) {
            applied += this._recomputeTarget(key, localDiagnostics) ? 1 : 0;
        }
        this._recordDiagnostics(localDiagnostics);
        return {
            applied,
            skipped: records.length - [...next.groups.values()]
                .reduce((total, group) => total + group.contributions.length, 0),
            diagnostics: localDiagnostics
        };
    }

    applyContributions(ownerToken, contributions = [], options = {}) {
        return this.applyAnimationContributions(ownerToken, contributions, options);
    }

    clearAnimationContributions(ownerToken) {
        if (this.destroyed) return false;
        const previous = this.ownerRecords.get(ownerToken);
        if (!previous) return false;
        this.ownerRecords.delete(ownerToken);
        const diagnostics = [];
        for (const key of previous.groups.keys()) this._recomputeTarget(key, diagnostics);
        this._recordDiagnostics(diagnostics);
        return true;
    }

    clearContributions(ownerToken) {
        return this.clearAnimationContributions(ownerToken);
    }

    checkpointAnimationContributions(ownerToken) {
        const previous = this.ownerRecords.get(ownerToken);
        let restored = false;
        return () => {
            if (restored || this.destroyed) return false;
            restored = true;
            this.reconcilePersistenceTransform();
            const current = this.ownerRecords.get(ownerToken);
            if (previous) this.ownerRecords.set(ownerToken, previous);
            else this.ownerRecords.delete(ownerToken);
            const diagnostics = [];
            // Restore only this owner, including its original blend order.
            // Other writers and newer authored edits remain live.
            for (const key of new Set([
                ...(current?.groups.keys() || []), ...(previous?.groups.keys() || [])
            ])) this._recomputeTarget(key, diagnostics);
            this._recordDiagnostics(diagnostics);
            return true;
        };
    }

    captureAnimationBindings(bindings = [], options = {}) {
        const result = new Map();
        const diagnostics = [];
        for (const rawBinding of (Array.isArray(bindings) ? bindings : [])
            .slice(0, ANIMATION_LIMITS.maxTracksPerClip)) {
            const sourceKey = animationBindingKey(rawBinding);
            const resolved = this._resolveBinding(rawBinding, options, diagnostics, { acquire: false });
            if (!resolved) continue;
            try {
                const state = this.targetStates.get(resolved.key);
                const value = state
                    ? state.read()
                    : resolved.read();
                if (value !== undefined) result.set(sourceKey, clone(value, value));
            } catch (error) {
                diagnostics.push(diagnostic(
                    'warning', 'animation-capture-failure', error?.message || String(error), resolved.key
                ));
            }
        }
        this._recordDiagnostics(diagnostics);
        return result;
    }

    captureBindings(bindings = [], options = {}) {
        return this.captureAnimationBindings(bindings, options);
    }

    reconcilePersistenceTransform({ object = null, authoredTransform = null } = {}) {
        if (this.destroyed) return false;
        let changed = false;
        for (const lease of this.objectLeases.values()) {
            const explicit = lease.object === object && authoredTransform;
            if (!explicit && transformMatches(lease.object, lease.lastAppliedTransform)) continue;
            // Presentation-owned channels still contain their sampled values.
            // Adopt only axes that changed since our last application so an
            // unrelated editor rotation cannot accidentally serialize an
            // animated position as the new authored position.
            const current = captureTransform(lease.object);
            const persisted = getEntityPersistenceTransform(lease.object);
            const authoredBase = persisted && persisted !== lease.object
                ? captureTransform(persisted)
                : lease.base;
            // Explicit transaction state is authoritative even when an edited
            // axis happens to equal the last displayed animation sample.
            lease.base = explicit ? captureTransform(authoredTransform) : mergeChangedTransform(
                authoredBase,
                current,
                lease.lastAppliedTransform
            );
            setEntityPersistenceTransform(lease.object, this, lease.base);
            for (const key of lease.bindingKeys) {
                const state = this.targetStates.get(key);
                if (state) state.base = readSnapshotTransformValue(lease.base, state.path);
            }
            lease.lastAppliedTransform = current;
            changed = true;
        }
        if (changed) {
            const diagnostics = [];
            for (const lease of this.objectLeases.values()) {
                for (const key of lease.bindingKeys) this._recomputeTarget(key, diagnostics);
            }
            this._recordDiagnostics(diagnostics);
        }
        return changed;
    }

    reconcileComponent(componentId) {
        if (this.destroyed) return false;
        const keys = [...this.targetStates.entries()]
            .filter(([, state]) => state.kind === 'component'
                && state.componentId === String(componentId))
            .map(([key]) => key);
        if (!keys.length) return false;
        const diagnostics = [];
        for (const key of keys) {
            const state = this.targetStates.get(key);
            const authored = valueAtPath(state.record.component?.properties, state.path);
            if (authored !== undefined) state.base = clone(authored, authored);
            this._recomputeTarget(key, diagnostics);
        }
        this._recordDiagnostics(diagnostics);
        return true;
    }

    getDiagnostics() {
        return clone(this.diagnostics, []);
    }

    getState() {
        return {
            owners: this.ownerRecords.size,
            targets: this.targetStates.size,
            objectLeases: this.objectLeases.size,
            diagnostics: this.getDiagnostics(),
            limits: { ...ANIMATION_LIMITS }
        };
    }

    destroy() {
        if (this.destroyed) return false;
        for (const ownerToken of [...this.ownerRecords.keys()]) {
            this.clearAnimationContributions(ownerToken);
        }
        for (const state of [...this.targetStates.values()]) this._releaseTarget(state);
        for (const lease of this.objectLeases.values()) {
            clearEntityPersistenceTransform(lease.object, this);
        }
        this.targetStates.clear();
        this.objectLeases.clear();
        this.ownerRecords.clear();
        this.destroyed = true;
        return true;
    }

    _prepareContribution(contribution, options, diagnostics) {
        if (!contribution || typeof contribution !== 'object') {
            diagnostics.push(diagnostic('error', 'invalid-contribution', 'Animation contribution must be an object'));
            return null;
        }
        const bindingErrors = validateAnimationBinding(contribution.binding, 'binding');
        if (bindingErrors.length) {
            diagnostics.push(...bindingErrors.map((entry) => diagnostic(
                'error', entry.code || 'invalid-binding', entry.message, null, entry.path
            )));
            return null;
        }
        const binding = this._resolvedBinding(contribution.binding, options, diagnostics);
        if (!binding) return null;
        if (!ANIMATION_TYPES.has(binding.valueType)
            || !valueMatchesType(binding.valueType, contribution.value)) {
            diagnostics.push(diagnostic(
                'error', 'invalid-animation-value',
                `Contribution value does not match '${binding.valueType}'`,
                animationBindingKey(binding)
            ));
            return null;
        }
        return {
            key: animationBindingKey(binding),
            binding,
            contribution: clone(contribution, contribution)
        };
    }

    _resolvedBinding(rawBinding, options, diagnostics) {
        const binding = normalizeAnimationBinding(rawBinding);
        const target = binding.target;
        if (target.scope === 'external') {
            diagnostics.push(diagnostic(
                'warning', 'external-target-unavailable',
                'External animation targets require an explicitly loaded local adapter'
            ));
            return null;
        }
        if (!target.objectId || target.objectId === 'self') {
            if (options.sourceTarget?.kind !== 'object') {
                diagnostics.push(diagnostic(
                    'warning', 'self-target-unavailable',
                    'A self animation binding requires an object source target'
                ));
                return null;
            }
            target.objectId = String(options.sourceTarget.id);
            target.scope = 'space';
        }
        return binding;
    }

    _resolveBinding(rawBinding, options, diagnostics, { acquire }) {
        const binding = this._resolvedBinding(rawBinding, options, diagnostics);
        if (!binding) return null;
        const key = animationBindingKey(binding);
        if (binding.target.kind === 'object') {
            return this._resolveObjectBinding(key, binding, options, diagnostics, acquire);
        }
        return this._resolveComponentBinding(key, binding, options, diagnostics, acquire);
    }

    _resolveObjectBinding(key, binding, options, diagnostics, acquire) {
        const path = normalizeTransformPath(binding.path);
        if (!path) {
            diagnostics.push(diagnostic(
                'error', 'invalid-transform-path',
                'Object animation paths must address transform position, rotation, scale, or quaternion',
                key
            ));
            return null;
        }
        const expectedType = expectedTransformType(path);
        if (binding.valueType !== expectedType) {
            diagnostics.push(diagnostic(
                'error', 'transform-type-mismatch',
                `Transform path requires '${expectedType}', not '${binding.valueType}'`, key
            ));
            return null;
        }
        let object = null;
        try {
            object = this.resolveObject({
                objectId: binding.target.objectId,
                binding,
                sourceTarget: options.sourceTarget || null
            });
        } catch (error) {
            diagnostics.push(diagnostic('error', 'object-resolver-failure', error?.message || String(error), key));
            return null;
        }
        if (!object) {
            diagnostics.push(diagnostic(
                'warning', 'missing-object-target',
                `Animation object '${binding.target.objectId}' is unavailable`, key
            ));
            return null;
        }
        const read = () => readObjectTransformValue(object, path);
        if (!acquire) return { key, binding, kind: 'object', object, path, read };
        for (const state of this.targetStates.values()) {
            if (state.kind !== 'object' || state.object !== object || state.key === key) continue;
            if (pathOverlaps(state.path, path)) {
                diagnostics.push(diagnostic(
                    'error', 'overlapping-transform-binding',
                    `Transform binding '${key}' overlaps '${state.key}'`, key
                ));
                return null;
            }
        }
        let lease = this.objectLeases.get(object);
        if (!lease) {
            const persistenceBase = getEntityPersistenceTransform(object) || object;
            lease = {
                object,
                base: captureTransform(persistenceBase),
                lastAppliedTransform: captureTransform(object),
                bindingKeys: new Set()
            };
            this.objectLeases.set(object, lease);
            setEntityPersistenceTransform(object, this, lease.base);
        }
        lease.bindingKeys.add(key);
        const state = {
            key,
            kind: 'object',
            binding,
            object,
            path,
            lease,
            base: readSnapshotTransformValue(lease.base, path),
            lastApplied: undefined,
            read,
            apply: (value) => {
                const applied = applyObjectTransformValue(object, path, value);
                if (applied) lease.lastAppliedTransform = captureTransform(object);
                return applied;
            }
        };
        return state;
    }

    _resolveComponentBinding(key, binding, options, diagnostics, acquire) {
        const path = binding.path[0] === 'properties' ? binding.path.slice(1) : [...binding.path];
        if (!path.length) {
            diagnostics.push(diagnostic('error', 'invalid-component-path', 'Component binding path is empty', key));
            return null;
        }
        let record = null;
        try {
            record = this.resolveComponent({
                componentId: binding.target.componentId,
                objectId: binding.target.objectId,
                binding,
                sourceTarget: options.sourceTarget || null
            });
        } catch (error) {
            diagnostics.push(diagnostic('error', 'component-resolver-failure', error?.message || String(error), key));
            return null;
        }
        if (!record?.component || !record?.definition || !record?.runtime) {
            diagnostics.push(diagnostic(
                'warning', 'missing-component-target',
                `Animation component '${binding.target.componentId}' is unavailable`, key
            ));
            return null;
        }
        if (record.component.enabled === false) {
            diagnostics.push(diagnostic(
                'warning', 'disabled-component-target',
                `Animation component '${binding.target.componentId}' is disabled`, key
            ));
            return null;
        }
        const recordObjectId = record.host?.target?.kind === 'object'
            ? String(record.host.target.id)
            : record.object?.id ? String(record.object.id) : null;
        if (recordObjectId && recordObjectId !== String(binding.target.objectId)) {
            diagnostics.push(diagnostic(
                'error', 'component-object-mismatch',
                `Component '${binding.target.componentId}' does not belong to object '${binding.target.objectId}'`, key
            ));
            return null;
        }
        const schemaEvent = findSchemaEvent(record.definition, record.component, path);
        const expectedType = schemaAnimationType(schemaEvent);
        if (!schemaEvent || !expectedType) {
            diagnostics.push(diagnostic(
                'error', 'non-animatable-schema-path',
                `Component path '${path.join('.')}' is not a typed animatable schema leaf`, key
            ));
            return null;
        }
        const ownerSchema = schemaEvent.schema || schemaEvent.ownerSchema;
        if (ownerSchema?.readOnly === true || ownerSchema?.animatable === false) {
            diagnostics.push(diagnostic(
                'error', 'non-animatable-schema-path',
                `Component path '${path.join('.')}' is not animatable`, key
            ));
            return null;
        }
        if (binding.valueType !== expectedType) {
            diagnostics.push(diagnostic(
                'error', 'component-type-mismatch',
                `Component path requires '${expectedType}', not '${binding.valueType}'`, key
            ));
            return null;
        }
        const adapter = record.animationPresentation || record.runtime;
        const capture = adapter?.captureAnimationValue;
        const apply = adapter?.applyAnimationPresentation;
        const clear = adapter?.clearAnimationPresentation;
        if (typeof apply !== 'function' || typeof capture !== 'function') {
            diagnostics.push(diagnostic(
                'warning', 'component-presentation-unsupported',
                `Component '${binding.target.componentId}' has no safe capture/apply presentation adapter`, key
            ));
            return null;
        }
        const authored = valueAtPath(record.component.properties, path);
        const read = () => {
            return capture.call(adapter, path, { binding, manager: this });
        };
        if (!acquire) return { key, binding, kind: 'component', record, path, read };
        for (const state of this.targetStates.values()) {
            if (state.kind !== 'component' || state.record !== record || state.key === key) continue;
            if (pathOverlaps(state.path, path)) {
                diagnostics.push(diagnostic(
                    'error', 'overlapping-component-binding',
                    `Component binding '${key}' overlaps '${state.key}'`, key
                ));
                return null;
            }
        }
        let base;
        try {
            base = read();
        } catch (error) {
            diagnostics.push(diagnostic('error', 'component-capture-failure', error?.message || String(error), key));
            return null;
        }
        if (!valueMatchesType(binding.valueType, base)) {
            diagnostics.push(diagnostic(
                'error', 'component-capture-type-mismatch',
                `Component '${binding.target.componentId}' captured an invalid '${binding.valueType}' value`, key
            ));
            return null;
        }
        return {
            key,
            kind: 'component',
            binding,
            componentId: String(binding.target.componentId),
            record,
            adapter,
            path,
            base: clone(base, authored),
            lastApplied: undefined,
            read,
            apply: (value) => apply.call(adapter, path, clone(value, value), {
                binding,
                ownerToken: this,
                preview: options.preview === true,
                sourceTarget: options.sourceTarget || null
            }) !== false,
            clear: typeof clear === 'function'
                ? (meta) => clear.call(adapter, path, meta) !== false
                : null
        };
    }

    _combinedContributions(key) {
        const groups = [];
        for (const owner of [...this.ownerRecords.values()]
            .sort((a, b) => a.sequence - b.sequence)) {
            const group = owner.groups.get(key);
            if (group) groups.push(...group.contributions);
        }
        return groups;
    }

    _recomputeTarget(key, diagnostics) {
        const contributions = this._combinedContributions(key);
        let state = this.targetStates.get(key);
        if (!contributions.length) {
            if (state) this._releaseTarget(state, diagnostics);
            return false;
        }
        const first = contributions[0];
        const owner = [...this.ownerRecords.values()]
            .find((candidate) => candidate.groups.has(key));
        if (state) {
            // Entity deletion/restore, component disable/enable, and hot reload
            // can replace a target while an animation owner remains active.
            // Re-resolve identity before applying so a stale runtime or detached
            // object cannot keep receiving presentation writes. Contributions
            // stay owner-scoped, allowing the next frame to recover naturally.
            const live = this._targetIdentity(state, first.binding, owner?.options || {}, diagnostics);
            if (!live.current) {
                this._releaseTarget(state, diagnostics);
                state = null;
                if (!live.available) return false;
                diagnostics.push(diagnostic(
                    'info',
                    'animation-target-rebound',
                    `Animation target '${key}' was replaced and rebound`,
                    key
                ));
            }
        }
        if (!state) {
            if (this.targetStates.size >= ANIMATION_LIMITS.maxRuntimeTargets) {
                diagnostics.push(diagnostic(
                    'error', 'animation-target-budget',
                    `Animation presentation supports at most ${ANIMATION_LIMITS.maxRuntimeTargets} targets`, key
                ));
                return false;
            }
            state = this._resolveBinding(first.binding, owner?.options || {}, diagnostics, { acquire: true });
            if (!state) return false;
            this.targetStates.set(key, state);
        }
        const value = blendAnimationValues(state.base, contributions);
        try {
            if (!state.apply(value)) {
                diagnostics.push(diagnostic(
                    'warning', 'presentation-apply-rejected',
                    `Animation target '${key}' rejected its presentation value`, key
                ));
                return false;
            }
            state.lastApplied = clone(value, value);
            return true;
        } catch (error) {
            diagnostics.push(diagnostic(
                'error', 'presentation-apply-failure', error?.message || String(error), key
            ));
            return false;
        }
    }

    _targetIdentity(state, binding, options, diagnostics) {
        if (state.kind === 'object') {
            let object = null;
            try {
                object = this.resolveObject({
                    objectId: binding.target.objectId,
                    binding,
                    sourceTarget: options.sourceTarget || null
                });
            } catch (error) {
                diagnostics.push(diagnostic(
                    'error',
                    'object-resolver-failure',
                    error?.message || String(error),
                    state.key
                ));
                return { available: false, current: false };
            }
            if (!object) {
                diagnostics.push(diagnostic(
                    'warning',
                    'missing-object-target',
                    `Animation object '${binding.target.objectId}' is unavailable`,
                    state.key
                ));
                return { available: false, current: false };
            }
            return { available: true, current: object === state.object };
        }
        let record = null;
        try {
            record = this.resolveComponent({
                componentId: binding.target.componentId,
                objectId: binding.target.objectId,
                binding,
                sourceTarget: options.sourceTarget || null
            });
        } catch (error) {
            diagnostics.push(diagnostic(
                'error',
                'component-resolver-failure',
                error?.message || String(error),
                state.key
            ));
            return { available: false, current: false };
        }
        if (!record?.component || !record?.definition || !record?.runtime
            || record.component.enabled === false) {
            diagnostics.push(diagnostic(
                'warning',
                record?.component?.enabled === false
                    ? 'disabled-component-target'
                    : 'missing-component-target',
                `Animation component '${binding.target.componentId}' is unavailable`,
                state.key
            ));
            return { available: false, current: false };
        }
        const adapter = record.animationPresentation || record.runtime;
        return {
            available: true,
            current: record === state.record && adapter === state.adapter
        };
    }

    _releaseTarget(state, diagnostics = []) {
        this.targetStates.delete(state.key);
        if (state.kind === 'object') {
            const current = state.read();
            if (state.lastApplied === undefined || valuesEqual(current, state.lastApplied)) {
                state.apply(state.base);
            }
            state.lease.bindingKeys.delete(state.key);
            state.lease.lastAppliedTransform = captureTransform(state.object);
            if (!state.lease.bindingKeys.size) {
                clearEntityPersistenceTransform(state.object, this);
                this.objectLeases.delete(state.object);
            }
            return true;
        }
        try {
            if (state.clear) {
                return state.clear({
                    binding: state.binding,
                    ownerToken: this,
                    base: clone(state.base, state.base),
                    lastApplied: clone(state.lastApplied, state.lastApplied)
                });
            }
            const current = state.read();
            if (state.lastApplied === undefined || valuesEqual(current, state.lastApplied)) {
                return state.apply(state.base);
            }
            return true;
        } catch (error) {
            diagnostics.push(diagnostic(
                'warning', 'presentation-restore-failure', error?.message || String(error), state.key
            ));
            return false;
        }
    }

    _recordDiagnostics(entries) {
        for (const entry of entries) {
            const key = `${entry.code}\n${entry.bindingKey || ''}\n${entry.message}`;
            const existing = this.diagnostics.find((candidate) => candidate.key === key);
            if (existing) {
                existing.count++;
                continue;
            }
            const stored = { ...entry, key, count: 1 };
            this.diagnostics.push(stored);
            if (this.diagnostics.length > ANIMATION_LIMITS.maxDiagnostics) this.diagnostics.shift();
            try { this.onDiagnostic?.({ ...stored }); } catch { /* observer only */ }
        }
    }
}

export default AnimationBindingManager;
