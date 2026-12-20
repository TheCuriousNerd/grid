// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { cloneJSON, createStableId } from './ComponentRegistry.js';

const MAX_TRANSACTION_OPERATIONS = 512;

function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function canonicalJSON(value) {
    if (Array.isArray(value)) return `[${value.map(canonicalJSON).join(',')}]`;
    if (isPlainObject(value)) {
        return `{${Object.keys(value).sort().map((key) =>
            `${JSON.stringify(key)}:${canonicalJSON(value[key])}`).join(',')}}`;
    }
    const encoded = JSON.stringify(value);
    return encoded === undefined ? 'null' : encoded;
}

function fnv1a64(value) {
    let hash = 0xcbf29ce484222325n;
    for (let index = 0; index < value.length; index++) {
        hash ^= BigInt(value.charCodeAt(index));
        hash = BigInt.asUintN(64, hash * 0x100000001b3n);
    }
    return hash.toString(16).padStart(16, '0');
}

/**
 * A deterministic configuration revision. It is deliberately derived from
 * serialized authoring data rather than an in-memory counter, so it survives
 * reload, persistence, and replication without adding opaque runtime state to
 * object snapshots.
 */
export function componentRevision(components, objectState = null) {
    const canonical = canonicalJSON({
        components: Array.isArray(components) ? components : [],
        object: objectState === undefined ? null : objectState
    });
    return `cmp-v1-${fnv1a64(canonical)}-${canonical.length.toString(36)}`;
}

export class ComponentConflictError extends Error {
    constructor({ target = null, expectedRevision, actualRevision, current = null } = {}) {
        super(
            `Component edit conflict: expected revision '${expectedRevision || 'unknown'}' ` +
            `but the current revision is '${actualRevision || 'unknown'}'`
        );
        this.name = 'ComponentConflictError';
        this.code = 'COMPONENT_REVISION_CONFLICT';
        this.target = cloneJSON(target, target);
        this.expectedRevision = expectedRevision || null;
        this.actualRevision = actualRevision || null;
        this.current = cloneJSON(current, null);
    }
}

export class ComponentTransactionError extends Error {
    constructor(message, { code = 'COMPONENT_TRANSACTION_REJECTED', cause = null, details = null } = {}) {
        super(String(message || 'Component transaction was rejected'), cause ? { cause } : undefined);
        this.name = 'ComponentTransactionError';
        this.code = code;
        this.details = cloneJSON(details, details);
    }
}

function assertComponentList(components, registry, targetKind) {
    if (!Array.isArray(components)) {
        throw new ComponentTransactionError('Component graph must be a list');
    }
    const ids = new Set();
    const singletons = new Set();
    for (let index = 0; index < components.length; index++) {
        const component = components[index];
        if (!isPlainObject(component) || typeof component.id !== 'string' || !component.id) {
            throw new ComponentTransactionError(`Component at index ${index} has no stable ID`);
        }
        if (ids.has(component.id)) {
            throw new ComponentTransactionError(`Component ID '${component.id}' is duplicated`);
        }
        ids.add(component.id);
        const prepared = registry.prepare(component, targetKind);
        // Unknown plugin records remain opaque and byte-preserved. Known bad
        // records may already exist in an old save, but a transaction must not
        // create or replace the graph with a newly invalid known record.
        if (prepared.known && (prepared.unsupportedVersion || prepared.errors.length)) {
            throw new ComponentTransactionError(
                prepared.errors.map((error) => error.message).join('; ') ||
                `Component '${component.type}' is not supported by this version`,
                { details: { componentId: component.id, errors: prepared.errors } }
            );
        }
        const definition = prepared.definition;
        if (definition && !definition.allowMultiple) {
            if (singletons.has(definition.type)) {
                throw new ComponentTransactionError(
                    `${definition.displayName || definition.type} can only be attached once`
                );
            }
            singletons.add(definition.type);
        }
    }
    return components;
}

function findComponent(components, componentId) {
    const index = components.findIndex((component) => component?.id === componentId);
    if (index < 0) {
        throw new ComponentTransactionError(`Component '${componentId || 'unknown'}' no longer exists`, {
            code: 'COMPONENT_TARGET_MISSING'
        });
    }
    return { component: components[index], index };
}

function placementIndex(components, sourceIndex, operation) {
    if (Number.isSafeInteger(operation.index)) {
        return Math.max(0, Math.min(components.length - 1, operation.index));
    }
    const beforeId = typeof operation.beforeId === 'string' ? operation.beforeId : null;
    const afterId = typeof operation.afterId === 'string' ? operation.afterId : null;
    if ((!beforeId && !afterId) || (beforeId && afterId)) {
        throw new ComponentTransactionError('Move requires exactly one beforeId, afterId, or index');
    }
    const anchorId = beforeId || afterId;
    const anchorIndex = components.findIndex((component) => component?.id === anchorId);
    if (anchorIndex < 0) {
        throw new ComponentTransactionError(`Move anchor '${anchorId}' no longer exists`, {
            code: 'COMPONENT_TARGET_MISSING'
        });
    }
    let destination = anchorIndex + (afterId ? 1 : 0);
    if (sourceIndex < destination) destination--;
    return destination;
}

function normalizedObjectPatch(rawPatch, nextObject) {
    if (!isPlainObject(rawPatch) || !isPlainObject(nextObject)) return rawPatch || null;
    const patch = {};
    for (const key of Object.keys(rawPatch)) {
        if (['position', 'rotation', 'scale', 'properties'].includes(key)) continue;
        patch[key] = cloneJSON(nextObject[key], nextObject[key]);
    }
    for (const key of ['position', 'rotation', 'scale']) {
        if (Object.prototype.hasOwnProperty.call(rawPatch, key)) {
            patch[key] = cloneJSON(nextObject[key], nextObject[key]);
        }
    }
    if (isPlainObject(rawPatch.properties)) {
        patch.properties = Object.fromEntries(Object.keys(rawPatch.properties)
            .map((key) => [key, cloneJSON(nextObject.properties?.[key], nextObject.properties?.[key])]));
    }
    return patch;
}

/**
 * Apply an already-prepared command list to an isolated component graph.
 * Nothing here mutates the caller's live records.
 */
export function applyComponentOperations(currentComponents, operations, {
    registry,
    targetKind,
    idFactory = createStableId
} = {}) {
    if (!registry?.prepare || !registry?.create) {
        throw new TypeError('A ComponentRegistry is required');
    }
    if (!Array.isArray(operations) || !operations.length) {
        throw new ComponentTransactionError('A component transaction requires at least one operation');
    }
    if (operations.length > MAX_TRANSACTION_OPERATIONS) {
        throw new ComponentTransactionError(
            `A component transaction is limited to ${MAX_TRANSACTION_OPERATIONS} operations`,
            { code: 'COMPONENT_TRANSACTION_LIMIT' }
        );
    }

    let components = cloneJSON(currentComponents, null);
    if (!Array.isArray(components)) {
        throw new ComponentTransactionError('The current component graph cannot be cloned');
    }

    for (const rawOperation of operations) {
        const operation = cloneJSON(rawOperation, null);
        if (!isPlainObject(operation) || typeof operation.op !== 'string') {
            throw new ComponentTransactionError('Every component operation requires an op');
        }
        if (operation.op === 'replace') {
            const replacement = cloneJSON(operation.components, null);
            if (!Array.isArray(replacement)) {
                throw new ComponentTransactionError('A replace operation requires a component list');
            }
            components = replacement;
            continue;
        }
        if (operation.op === 'add') {
            const definition = registry.get(operation.type);
            if (!definition || !definition.targets.includes(targetKind)) {
                throw new ComponentTransactionError(
                    `Component type '${operation.type || 'unknown'}' is unavailable for this target`
                );
            }
            if (!definition.allowMultiple && components.some((item) => item?.type === definition.type)) {
                throw new ComponentTransactionError(
                    `${definition.displayName || definition.type} can only be attached once`
                );
            }
            const created = registry.create(definition.type, operation.properties || {}, {
                id: operation.id || idFactory(),
                enabled: operation.enabled !== false,
                targetKind
            });
            const index = Number.isSafeInteger(operation.index)
                ? Math.max(0, Math.min(components.length, operation.index))
                : components.length;
            components.splice(index, 0, created);
            continue;
        }
        if (operation.op === 'insert') {
            const inserted = cloneJSON(operation.component, null);
            if (!isPlainObject(inserted)) {
                throw new ComponentTransactionError('An insert operation requires a component record');
            }
            const index = Number.isSafeInteger(operation.index)
                ? Math.max(0, Math.min(components.length, operation.index))
                : components.length;
            components.splice(index, 0, inserted);
            continue;
        }

        const { component, index } = findComponent(components, operation.componentId);
        if (operation.op === 'remove') {
            components.splice(index, 1);
        } else if (operation.op === 'move') {
            const destination = placementIndex(components, index, operation);
            const [moved] = components.splice(index, 1);
            components.splice(destination, 0, moved);
        } else if (operation.op === 'enable') {
            const definition = registry.get(component.type);
            if (!definition || component.version !== definition.version) {
                throw new ComponentTransactionError(`Component '${component.id}' is not editable`);
            }
            component.enabled = operation.enabled !== false;
        } else if (operation.op === 'set-properties') {
            if (!isPlainObject(operation.updates) || !Object.keys(operation.updates).length) {
                throw new ComponentTransactionError('Property updates must be a non-empty object');
            }
            const definition = registry.get(component.type);
            if (!definition || component.version !== definition.version) {
                throw new ComponentTransactionError(`Component '${component.id}' is not editable`);
            }
            for (const property of Object.keys(operation.updates)) {
                if (!definition.propertySchema?.[property]) {
                    throw new ComponentTransactionError(`Unsupported component property '${property}'`);
                }
            }
            component.properties = {
                ...(isPlainObject(component.properties) ? component.properties : {}),
                ...cloneJSON(operation.updates, {})
            };
        } else {
            throw new ComponentTransactionError(`Unsupported component operation '${operation.op}'`);
        }
    }

    return assertComponentList(components, registry, targetKind);
}

/**
 * Serialize transactions per target, prepare every async dependency before the
 * single live swap, and roll that swap back if reconciliation or destination
 * commit rejects. The coordinator receives host-specific callbacks so it can
 * be tested without a renderer and reused for object and space targets.
 */
export class ComponentTransactionCoordinator {
    constructor({
        resolve,
        registry,
        prepareOperations = null,
        prepareOperationsSync = null,
        preflight = null,
        preflightSync = null,
        apply,
        reconcile,
        commit,
        captureObjectState = null,
        applyObjectPatch = null
    } = {}) {
        if (typeof resolve !== 'function' || !registry || typeof apply !== 'function'
            || typeof reconcile !== 'function' || typeof commit !== 'function') {
            throw new TypeError('ComponentTransactionCoordinator requires resolve, registry, apply, reconcile, and commit');
        }
        this.resolve = resolve;
        this.registry = registry;
        this.prepareOperations = prepareOperations;
        this.prepareOperationsSync = prepareOperationsSync;
        this.preflight = preflight;
        this.preflightSync = preflightSync;
        this.apply = apply;
        this.reconcile = reconcile;
        this.commit = commit;
        this.captureObjectState = captureObjectState;
        this.applyObjectPatch = applyObjectPatch;
        this.queues = new Map();
        this.controllers = new Set();
        this.generation = 0;
        this.destroyed = false;
    }

    execute(rawTarget, operations, options = {}) {
        if (this.destroyed) {
            return Promise.reject(new ComponentTransactionError('Component transactions are unavailable'));
        }
        const key = options.key || `${rawTarget?.kind || 'object'}:${rawTarget?.id ?? rawTarget}`;
        const generation = this.generation;
        const controller = new AbortController();
        const abortFromCaller = () => controller.abort(options.signal?.reason || 'caller-cancelled');
        if (options.signal?.aborted) abortFromCaller();
        else options.signal?.addEventListener?.('abort', abortFromCaller, { once: true });
        this.controllers.add(controller);
        const previous = this.queues.get(key) || Promise.resolve();
        const current = previous.catch(() => {}).then(() => {
            this._assertActive({ ...options, signal: controller.signal }, generation);
            return this._execute(rawTarget, operations, {
                ...options,
                signal: controller.signal,
                transactionGeneration: generation
            });
        });
        this.queues.set(key, current);
        current.finally(() => {
            if (this.queues.get(key) === current) this.queues.delete(key);
            this.controllers.delete(controller);
            options.signal?.removeEventListener?.('abort', abortFromCaller);
        }).catch(() => {});
        return current;
    }

    _assertActive(options, generation = options?.transactionGeneration) {
        if (this.destroyed || generation !== this.generation || options?.signal?.aborted || options?.isCurrent?.() === false) {
            throw new ComponentTransactionError('The component transaction was cancelled', {
                code: 'COMPONENT_TRANSACTION_CANCELLED'
            });
        }
    }

    _resolveAtRevision(target, expectedRevision, message, {
        includeObjectState = false
    } = {}) {
        const resolved = this.resolve(target);
        if (!resolved) {
            throw new ComponentTransactionError(message || 'Component edit permission changed', {
                code: 'COMPONENT_PERMISSION_DENIED'
            });
        }
        const object = this.captureObjectState
            ? cloneJSON(this.captureObjectState(resolved), null)
            : null;
        const revision = componentRevision(
            resolved.components,
            includeObjectState ? object : null
        );
        if (revision !== expectedRevision) {
            throw new ComponentConflictError({
                target,
                expectedRevision,
                actualRevision: revision,
                current: { components: resolved.components, object }
            });
        }
        return { resolved, object, revision };
    }

    executeSync(rawTarget, operations, options = {}) {
        if (this.destroyed) {
            throw new ComponentTransactionError('Component transactions are unavailable');
        }
        const key = options.key || `${rawTarget?.kind || 'object'}:${rawTarget?.id ?? rawTarget}`;
        if (this.queues.has(key)) {
            throw new ComponentTransactionError(
                'Another component transaction is still preparing this target',
                { code: 'COMPONENT_TRANSACTION_BUSY' }
            );
        }
        let resolved = this.resolve(rawTarget);
        if (!resolved) {
            throw new ComponentTransactionError('The component target is unavailable or read-only', {
                code: 'COMPONENT_PERMISSION_DENIED'
            });
        }
        const target = cloneJSON(resolved.target, resolved.target);
        const beforeComponents = cloneJSON(resolved.components, null);
        const beforeObject = this.captureObjectState
            ? cloneJSON(this.captureObjectState(resolved), null)
            : null;
        const includeObjectState = options.objectPatch !== undefined
            && options.objectPatch !== null;
        const revisionBefore = componentRevision(
            beforeComponents,
            includeObjectState ? beforeObject : null
        );
        if (options.expectedRevision && options.expectedRevision !== revisionBefore) {
            throw new ComponentConflictError({
                target,
                expectedRevision: options.expectedRevision,
                actualRevision: revisionBefore,
                current: { components: beforeComponents, object: beforeObject }
            });
        }
        const preparedOperations = this.prepareOperationsSync
            ? this.prepareOperationsSync({
                target,
                targetKind: resolved.target.kind,
                operations: cloneJSON(operations, operations),
                resolved
            })
            : operations;
        const nextComponents = applyComponentOperations(beforeComponents, preparedOperations, {
            registry: this.registry,
            targetKind: resolved.target.kind,
            idFactory: options.idFactory
        });
        const nextObject = options.objectPatch && this.applyObjectPatch
            ? this.applyObjectPatch(resolved, options.objectPatch, { preview: true })
            : beforeObject;
        const candidateObjectPatch = normalizedObjectPatch(options.objectPatch, nextObject);

        resolved = this.resolve(target);
        if (!resolved) {
            throw new ComponentTransactionError('Permission changed while preparing the component edit', {
                code: 'COMPONENT_PERMISSION_DENIED'
            });
        }
        const liveObject = this.captureObjectState
            ? cloneJSON(this.captureObjectState(resolved), null)
            : null;
        const liveRevision = componentRevision(
            resolved.components,
            includeObjectState ? liveObject : null
        );
        if (liveRevision !== revisionBefore) {
            throw new ComponentConflictError({
                target,
                expectedRevision: revisionBefore,
                actualRevision: liveRevision,
                current: { components: resolved.components, object: liveObject }
            });
        }

        let releasePreflight = null;
        let applied = false;
        try {
            if (this.preflightSync) {
                releasePreflight = this.preflightSync({
                    target,
                    resolved,
                    beforeComponents,
                    nextComponents,
                    beforeObject,
                    nextObject
                });
                if (releasePreflight && typeof releasePreflight.then === 'function') {
                    throw new ComponentTransactionError(
                        'This component edit requires asynchronous preparation',
                        { code: 'COMPONENT_TRANSACTION_ASYNC_REQUIRED' }
                    );
                }
            }
            ({ resolved } = this._resolveAtRevision(
                target,
                revisionBefore,
                'Permission changed during component preflight',
                { includeObjectState }
            ));
            applied = true;
            this.apply(resolved, nextComponents, candidateObjectPatch);
            const reconciled = this.reconcile(target, { beforeComponents, nextComponents });
            if (reconciled && typeof reconciled.then === 'function') {
                throw new ComponentTransactionError('Synchronous reconciliation returned a promise', {
                    code: 'COMPONENT_TRANSACTION_ASYNC_REQUIRED'
                });
            }
            const expectedLiveRevision = componentRevision(
                nextComponents,
                includeObjectState ? nextObject : null
            );
            ({ resolved } = this._resolveAtRevision(
                target,
                expectedLiveRevision,
                'Permission changed before the component commit',
                { includeObjectState }
            ));
            const committed = this.commit(target, {
                beforeComponents,
                nextComponents,
                objectPatch: candidateObjectPatch
            });
            if (committed && typeof committed.then === 'function') {
                throw new ComponentTransactionError('Synchronous destination commit returned a promise', {
                    code: 'COMPONENT_TRANSACTION_ASYNC_REQUIRED'
                });
            }
            if (committed === false) {
                throw new ComponentTransactionError('The destination rejected the component commit', {
                    code: 'COMPONENT_DESTINATION_WRITE_FAILED'
                });
            }
        } catch (error) {
            if (applied) {
                this.apply(resolved, beforeComponents, includeObjectState ? beforeObject : null, {
                    rollback: true,
                    objectPatch: candidateObjectPatch
                });
                this.reconcile(target, { rollback: true, nextComponents: beforeComponents });
            }
            throw error;
        } finally {
            if (typeof releasePreflight === 'function') {
                try { releasePreflight(); } catch { /* staged resources are best-effort cleanup */ }
            }
        }
        return {
            ok: true,
            target,
            revisionBefore,
            revision: componentRevision(
                nextComponents,
                includeObjectState ? nextObject : null
            ),
            components: cloneJSON(nextComponents, []),
            object: cloneJSON(nextObject, nextObject)
        };
    }

    async _execute(rawTarget, operations, options) {
        const generation = options.transactionGeneration;
        this._assertActive(options, generation);
        let resolved = this.resolve(rawTarget);
        if (!resolved) {
            throw new ComponentTransactionError('The component target is unavailable or read-only', {
                code: 'COMPONENT_PERMISSION_DENIED'
            });
        }
        const target = cloneJSON(resolved.target, resolved.target);
        const beforeComponents = cloneJSON(resolved.components, null);
        if (!Array.isArray(beforeComponents)) {
            throw new ComponentTransactionError('The current component graph cannot be read');
        }
        const beforeObject = this.captureObjectState
            ? cloneJSON(this.captureObjectState(resolved), null)
            : null;
        const includeObjectState = options.objectPatch !== undefined
            && options.objectPatch !== null;
        const revisionBefore = componentRevision(
            beforeComponents,
            includeObjectState ? beforeObject : null
        );
        if (options.expectedRevision && options.expectedRevision !== revisionBefore) {
            throw new ComponentConflictError({
                target,
                expectedRevision: options.expectedRevision,
                actualRevision: revisionBefore,
                current: { components: beforeComponents, object: beforeObject }
            });
        }

        let preparedOperations;
        try {
            preparedOperations = this.prepareOperations
                ? await this.prepareOperations({
                    target,
                    targetKind: resolved.target.kind,
                    operations: cloneJSON(operations, operations),
                    resolved,
                    signal: options.signal || null,
                    idFactory: options.idFactory
                })
                : operations;
        } catch (error) {
            this._assertActive(options, generation);
            throw error;
        }
        this._assertActive(options, generation);

        const nextComponents = applyComponentOperations(beforeComponents, preparedOperations, {
            registry: this.registry,
            targetKind: resolved.target.kind,
            idFactory: options.idFactory
        });
        const nextObject = options.objectPatch && this.applyObjectPatch
            ? this.applyObjectPatch(resolved, options.objectPatch, { preview: true })
            : beforeObject;
        const candidateObjectPatch = normalizedObjectPatch(options.objectPatch, nextObject);

        // Permission, active-layer membership, and the destination collection
        // may change while assets are prepared. Re-resolve immediately before
        // preflight and compare the component graph, plus object state only
        // when this transaction explicitly carries a related object patch.
        ({ resolved } = this._resolveAtRevision(
            target,
            revisionBefore,
            'Permission changed while preparing the component edit',
            { includeObjectState }
        ));

        let releasePreflight = null;
        let preflightLease = null;
        let applied = false;
        let revisionAfter = null;
        try {
            if (this.preflight) {
                const prepared = await this.preflight({
                    target,
                    resolved,
                    beforeComponents,
                    nextComponents,
                    beforeObject,
                    nextObject,
                    signal: options.signal || null
                });
                if (typeof prepared === 'function') releasePreflight = prepared;
                else if (prepared && typeof prepared === 'object') preflightLease = prepared;
            }
            this._assertActive(options, generation);

            // Preflight may load assets or start an isolated candidate runtime.
            // Authority and authored state must still match before the first
            // live mutation.
            ({ resolved } = this._resolveAtRevision(
                target,
                revisionBefore,
                'Permission changed while staging the component edit',
                { includeObjectState }
            ));
            this._assertActive(options, generation);
            applied = true;
            this.apply(resolved, nextComponents, candidateObjectPatch);
            const promoted = preflightLease?.promote?.();
            if (promoted && typeof promoted.then === 'function') {
                throw new ComponentTransactionError(
                    'Candidate runtime promotion must be synchronous',
                    { code: 'COMPONENT_TRANSACTION_ASYNC_PROMOTION' }
                );
            }
            await this.reconcile(target, {
                beforeComponents,
                nextComponents,
                awaitRuntime: true,
                signal: options.signal || null
            });
            this._assertActive(options, generation);

            const expectedLiveRevision = componentRevision(
                nextComponents,
                includeObjectState ? nextObject : null
            );
            ({ resolved } = this._resolveAtRevision(
                target,
                expectedLiveRevision,
                'Permission changed while reconciling the component runtime',
                { includeObjectState }
            ));
            this._assertActive(options, generation);

            const beforeCommit = options.beforeCommit?.();
            if (beforeCommit && typeof beforeCommit.then === 'function') {
                throw new ComponentTransactionError('Commit preparation must be synchronous', {
                    code: 'COMPONENT_TRANSACTION_ASYNC_COMMIT_PREPARATION'
                });
            }
            this._assertActive(options, generation);

            // Keep the final authority/revision check adjacent to the durable
            // destination write. No await is allowed between this check and
            // entering commit.
            ({ resolved } = this._resolveAtRevision(
                target,
                expectedLiveRevision,
                'Permission changed before the component commit',
                { includeObjectState }
            ));
            revisionAfter = expectedLiveRevision;
            const committed = await this.commit(target, {
                beforeComponents,
                nextComponents,
                objectPatch: candidateObjectPatch
            });
            if (committed === false) {
                throw new ComponentTransactionError('The destination rejected the component commit', {
                    code: 'COMPONENT_DESTINATION_WRITE_FAILED'
                });
            }
        } catch (error) {
            if (applied) {
                try {
                    this.apply(
                        resolved,
                        beforeComponents,
                        includeObjectState ? beforeObject : null,
                        {
                            rollback: true,
                            objectPatch: candidateObjectPatch
                        }
                    );
                    await this.reconcile(target, {
                        rollback: true,
                        nextComponents: beforeComponents,
                        awaitRuntime: true,
                        // A cancelled transaction must still be allowed to
                        // restore its live configuration and runtime.
                        signal: null
                    });
                } catch (rollbackError) {
                    throw new ComponentTransactionError(
                        `Component transaction failed and rollback also failed: ${rollbackError?.message || rollbackError}`,
                        { code: 'COMPONENT_ROLLBACK_FAILED', cause: error }
                    );
                }
            }
            this._assertActive(options, generation);
            throw error;
        } finally {
            if (typeof releasePreflight === 'function') {
                try { await releasePreflight(); } catch { /* staged resources are best-effort cleanup */ }
            }
            if (preflightLease?.dispose) {
                try { await preflightLease.dispose(); } catch { /* staged resources are best-effort cleanup */ }
            }
        }

        return {
            ok: true,
            target,
            revisionBefore,
            revision: revisionAfter || componentRevision(
                nextComponents,
                includeObjectState ? nextObject : null
            ),
            components: cloneJSON(nextComponents, []),
            object: cloneJSON(nextObject, nextObject)
        };
    }

    async destroy() {
        if (this.destroyed) {
            await Promise.allSettled([...this.queues.values()]);
            return;
        }
        this.destroyed = true;
        this.generation++;
        for (const controller of this.controllers) {
            controller.abort('component-transactions-destroyed');
        }
        const pending = [...this.queues.values()];
        await Promise.allSettled(pending);
        this.queues.clear();
        this.controllers.clear();
    }
}
