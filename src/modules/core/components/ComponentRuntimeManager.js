// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { cloneJSON, createStableId } from './ComponentRegistry.js';
import {
    ComponentScheduler,
    REQUIRED_COMPONENT_CPU
} from './ComponentScheduler.js';
import { AnimationBindingManager } from './AnimationBindingManager.js';
import { RuntimeAuthorityPolicy } from './ComponentReplicationContract.js';
import { getEntityPersistenceTransform } from '../entities/Entity.js';

// Keep editor-action authority outside the manager's inspectable public
// fields. Only a private ticket claimer can brand a source, and the brand is
// live solely for the synchronous action call that consumes it.
const EDITOR_TICKET_CLAIMERS = new WeakMap();
const TRUSTED_EDITOR_INVOCATIONS = new WeakMap();
const BEHAVIOR_PRESENTATION_CHECKPOINTS = new WeakMap();

function targetKey(target) {
    return `${target.kind}:${target.id}`;
}

function isObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Resolve the single interaction affordance shown for an object. An explicit
 * Interaction component remains useful for behaviors and shared settings, but
 * an authored interact Trigger is self-sufficient. This keeps eligibility and
 * the displayed label consistent between the runtime and the inspector UI.
 */
export function resolveObjectInteraction(components, registry, {
    ownerId = null,
    currentUserId = null
} = {}) {
    let interaction = null;
    let firstTrigger = null;
    let labelledTrigger = null;
    let portal = null;

    for (const raw of Array.isArray(components) ? components : []) {
        if (!raw || raw.enabled === false
            || !['interaction', 'trigger', 'portal-spawn'].includes(raw.type)) continue;
        const prepared = registry.prepare(raw, 'object');
        if (!prepared.known || prepared.unsupportedVersion || prepared.errors.length) continue;
        const component = prepared.component;
        if (component.type === 'trigger' && component.properties?.audience === 'owner'
            && (!ownerId || !currentUserId || ownerId !== currentUserId)) continue;
        if (component.type === 'portal-spawn') {
            if (component.properties?.activateOnInteract !== false) portal ||= component;
            continue;
        }
        if (component.type === 'interaction') {
            interaction ||= component;
            continue;
        }
        if ((component.properties?.event || 'interact') !== 'interact') continue;
        firstTrigger ||= component;
        if (!labelledTrigger && String(component.properties?.prompt || '').trim()) {
            labelledTrigger = component;
        }
    }

    if (!interaction && !firstTrigger && !portal) return null;
    const source = labelledTrigger || interaction || portal || firstTrigger;
    const label = String(
        labelledTrigger?.properties?.prompt
        || interaction?.properties?.prompt
        || portal?.properties?.prompt
        || 'Interact'
    ).trim() || 'Interact';
    return {
        componentId: source.id,
        activation: (interaction || source).properties?.activation === 'single-click' ? 'single-click' : 'double-click',
        label,
        // Retain the legacy response field for modules written against the
        // initial Interaction API while public UI consistently says “label”.
        prompt: label
    };
}

function componentAssetEntries(component, definition, registry = null) {
    if (registry?.collectAssets) {
        return registry.collectAssets(component, { includeUnknown: true }).map((entry) => ({
            property: Array.isArray(entry.pathSegments) && entry.pathSegments.length > 1
                ? entry.pathSegments.slice(1).map((segment) => String(segment)
                    .replaceAll('~', '~0').replaceAll('/', '~1')).join('/')
                : String(entry.path || 'properties').replace(/^properties\.?/, '') || 'asset',
            asset: entry.asset
        }));
    }
    const entries = [];
    for (const [property, field] of Object.entries(definition?.propertySchema || {})) {
        if (field.type !== 'asset') continue;
        const asset = component?.properties?.[property];
        if (isObject(asset) && /^[a-f0-9]{64}$/i.test(asset.hash || '')) {
            entries.push({ property, asset });
        }
    }
    return entries;
}

function collectHashObjects(node, path = 'properties', seen = new Set(), results = []) {
    if (!node || typeof node !== 'object' || seen.has(node)) return results;
    seen.add(node);
    if (!Array.isArray(node) && /^[a-f0-9]{64}$/i.test(node.hash || '')) {
        results.push({ property: path, asset: node });
    }
    if (Array.isArray(node)) {
        node.forEach((child, index) => collectHashObjects(child, `${path}.${index}`, seen, results));
    } else {
        for (const [key, child] of Object.entries(node)) {
            collectHashObjects(child, `${path}.${key}`, seen, results);
        }
    }
    return results;
}

export class ComponentRuntimeManager {
    constructor(grid, registry, behaviorRegistry, module, options = {}) {
        this.grid = grid;
        this.registry = registry;
        this.behaviorRegistry = behaviorRegistry;
        this.editorFocus = null;
        this.module = module;
        EDITOR_TICKET_CLAIMERS.set(
            this,
            typeof options.claimTrustedEditorInvocation === 'function'
                ? options.claimTrustedEditorInvocation
                : () => null
        );
        this.hosts = new Map();
        this.pendingAssetReads = new Map();
        this.componentIndex = new Map();
        this.updating = new Set();
        this.activeMessages = new Set();
        // Scheduler options are injectable so a harness can supply a controlled
        // clock or budgets. The manager's own resolvers are applied last and are
        // never overridable. Production passes nothing and gets the defaults.
        this.scheduler = new ComponentScheduler({
            ...(options.scheduler && typeof options.scheduler === 'object'
                ? options.scheduler
                : {}),
            visibilityResolver: (task) => this._isScheduledRecordVisible(task.instanceId),
            distanceResolver: (task) => this._scheduledRecordDistance(task.instanceId)
        });
        this.scheduler.restoreOwnedTasks(options.scheduledTasks);
        this.replication = options.replication || null;
        this.animationBindings = options.animationBindings || new AnimationBindingManager({
            grid,
            resolveObject: ({ objectId }) => {
                const loadedIds = this._loadedEntityIds();
                if (loadedIds instanceof Set && !loadedIds.has(String(objectId))) return null;
                return this.grid.modules.get('core.entities')?.api?.get?.(String(objectId)) || null;
            },
            resolveComponent: ({ componentId, objectId }) => {
                const record = this.componentIndex.get(String(componentId));
                if (!record || record.destroyed || record.host?.target?.kind !== 'object') return null;
                if (String(record.host.target.id) !== String(objectId)) return null;
                return record;
            }
        });
        this._destroyed = false;
        this._candidateGeneration = 0;
    }

    _isScheduledRecordVisible(componentId) {
        const record = this.componentIndex.get(componentId);
        if (!record || record.destroyed || record.component?.enabled === false) return false;
        if (record.host?.target?.kind !== 'object') return true;
        if (record.definition?.runtimeScope === 'background'
            && !this._hostIsActive(record.host)) return true;
        const object = record.host.object;
        return object?.visible !== false && object?.mesh?.visible !== false;
    }

    _loadedEntityIds() {
        const spaces = this.grid.modules.get('core.spaces')?.api;
        return spaces?.getLoadedEntityIds?.() || spaces?.getActiveEntityIds?.();
    }

    _hostIsActive(host) {
        const activeLayer = this.grid.modules.get('core.spaces')?.api?.getActiveLayer?.();
        if (activeLayer === undefined || activeLayer === null
            || host?.layerId === undefined || host?.layerId === null) return true;
        return Number(host?.layerId) === Number(activeLayer);
    }

    _hostIsVisible(host) {
        if (this._hostIsActive(host)) return true;
        if (host?.layerId === undefined || host?.layerId === null) return true;
        const visibleLayers = this.grid.modules.get('core.spaces')?.api?.getVisibleLayerIds?.();
        if (!visibleLayers || typeof visibleLayers[Symbol.iterator] !== 'function') return false;
        return Array.from(visibleLayers).some((layerId) =>
            Number(layerId) === Number(host.layerId));
    }

    _definitionShouldRun(host, definition) {
        const scope = definition?.runtimeScope || 'active';
        if (scope === 'background') return true;
        if (scope === 'visible') return this._hostIsVisible(host);
        return this._hostIsActive(host);
    }

    _recordShouldRun(record) {
        return this._definitionShouldRun(record?.host, record?.definition);
    }

    _pausedRuntimeMessage(record) {
        return record?.definition?.runtimeScope === 'visible'
            ? 'Runs only while this layer is active or visible as an overlay'
            : 'Runs only while this layer is active';
    }

    _scheduledRecordDistance(componentId) {
        const record = this.componentIndex.get(componentId);
        const object = record?.host?.object;
        const pose = this.grid.modules.get('core.scene')?.api?.getPlayerPose?.();
        const position = pose?.position;
        if (!object?.position || !position) return 0;
        return Math.hypot(
            (Number(object.position.x) || 0) - (Number(position.x) || 0),
            (Number(object.position.y) || 0) - (Number(position.y) || 0),
            (Number(object.position.z) || 0) - (Number(position.z) || 0)
        );
    }

    _scheduledRecordSpaceId(record) {
        const host = record?.host;
        if (host?.layerId !== null && host?.layerId !== undefined) {
            return String(host.layerId);
        }
        if (host?.target?.kind === 'space') {
            return String(host.target.id ?? 'active');
        }

        // Object runtimes are attached only while their entity belongs to the
        // active layer. Use that authoritative space context for accounting so
        // many objects cannot each receive an independent space budget just
        // because their stable entity IDs differ.
        const spaces = this.grid.modules.get('core.spaces')?.api;
        const activeLayer = spaces?.getActiveLayer?.();
        if (activeLayer !== null && activeLayer !== undefined) {
            const loadedIds = spaces?.getLoadedEntityIds?.() || spaces?.getActiveEntityIds?.();
            if (!(loadedIds instanceof Set) || loadedIds.has(host?.target?.id)) {
                return String(activeLayer);
            }
        }
        // Preserve the standalone/test fallback where no space service exists;
        // this is accounting identity only and never changes the component or
        // entity's stable identity.
        return String(host?.target?.id ?? 'active');
    }

    /**
     * `loadedIds` lets a caller that already resolved the loaded entity set
     * reuse it. SpaceManager rebuilds that Set on every call, so resolving it
     * per object made a space load quadratic in its entity count.
     */
    attachObject(object, { loadedIds = this._loadedEntityIds() } = {}) {
        if (!object?.id || this._destroyed) return null;
        if (object._deferComponentRuntime === true) {
            this.detachObject(object.id);
            return null;
        }
        const spaces = this.grid.modules.get('core.spaces')?.api;
        if (loadedIds instanceof Set && !loadedIds.has(object.id)) {
            this.detachObject(object.id);
            return null;
        }
        const target = { kind: 'object', id: object.id };
        return this._reconcileHost({
            key: targetKey(target),
            target,
            object,
            layerId: spaces?.getEntityLayerId?.(object.id)
                ?? spaces?.getActiveLayer?.()
                ?? null,
            components: Array.isArray(object.data.components) ? object.data.components : []
        });
    }

    detachObject(objectId) {
        return this._detachHost(`object:${objectId}`);
    }

    reconcileSpace(layerId) {
        if (this._destroyed || layerId === undefined || layerId === null) return null;
        const spaces = this.grid.modules.get('core.spaces');
        const loaded = spaces?.api?.getLoadedLayerIds?.()
            || [spaces?.api?.getActiveLayer?.()]
                .filter((id) => id !== undefined && id !== null);
        if (!loaded.some((id) => Number(id) === Number(layerId))) {
            this._detachHost(`space:${String(layerId)}`);
            return null;
        }
        const key = `space:${String(layerId)}`;
        const components = spaces?.api?.getSpaceComponents?.(layerId, { mutable: true }) || [];
        const target = { kind: 'space', id: String(layerId) };
        return this._reconcileHost({
            key,
            target,
            object: null,
            layerId: Number(layerId),
            components: Array.isArray(components) ? components : []
        });
    }

    syncLoadedSpaces() {
        if (this._destroyed) return [];
        const spaces = this.grid.modules.get('core.spaces');
        const loaded = spaces?.api?.getLoadedLayerIds?.()
            || [spaces?.api?.getActiveLayer?.()].filter((id) => id !== undefined && id !== null);
        const keys = new Set(loaded.map((id) => `space:${String(id)}`));
        for (const key of [...this.hosts.keys()]) {
            if (key.startsWith('space:') && !keys.has(key)) this._detachHost(key);
        }
        return loaded.map((layerId) => this.reconcileSpace(layerId)).filter(Boolean);
    }

    syncActiveSpace() {
        const spaces = this.grid.modules.get('core.spaces')?.api;
        const layerId = spaces?.getActiveLayer?.();
        this.syncLoadedSpaces();
        return this.hosts.get(`space:${String(layerId)}`) || null;
    }

    reconcileObject(objectOrId) {
        const object = typeof objectOrId === 'string'
            ? this.grid.modules.get('core.entities')?.api?.get?.(objectOrId)
            : objectOrId;
        return object ? this.attachObject(object) : null;
    }

    reconcileTarget(target) {
        if (target?.kind === 'object') return this.reconcileObject(target.id);
        if (target?.kind === 'space') return this.reconcileSpace(Number(target.id));
        return null;
    }

    _resolveAuthoredComponents(target, host) {
        if (target?.kind === 'object') {
            const object = this.grid.modules.get('core.entities')?.api?.get?.(target.id)
                || host?.object;
            if (object && host) host.object = object;
            if (Array.isArray(object?.data?.components)) return object.data.components;
        } else if (target?.kind === 'space') {
            const layerId = host?.layerId ?? Number(target.id);
            const components = this.grid.modules.get('core.spaces')?.api
                ?.getSpaceComponents?.(layerId, { mutable: true });
            if (Array.isArray(components)) return components;
        }
        return Array.isArray(host?.components) ? host.components : null;
    }

    /**
     * Start changed candidate runtimes against an isolated component graph.
     * The live host, component index, and serialized object/space data remain
     * untouched until the transaction coordinator accepts the candidate.
     * Callers must dispose the returned lease in a finally block.
     */
    async stageCandidate(target, components, {
        beforeComponents = [],
        objectState = null,
        signal = null,
        timeoutMs = 10_000
    } = {}) {
        if (this._destroyed || signal?.aborted) {
            throw new Error('Component runtime staging was cancelled');
        }
        if (!target?.kind || !Array.isArray(components)) {
            throw new TypeError('A component target and candidate graph are required');
        }
        const candidateTimeoutMs = Number.isFinite(Number(timeoutMs))
            ? Math.max(0, Number(timeoutMs))
            : 10_000;
        const setupTimeoutMessage =
            `Component candidate runtime setup did not finish within ${candidateTimeoutMs} milliseconds`;
        const stagingDeadline = Date.now() + candidateTimeoutMs;
        const waitForCandidateWork = async (work, {
            deadline = stagingDeadline,
            timeoutMessage = setupTimeoutMessage
        } = {}) => {
            if (signal?.aborted) throw new Error('Component runtime staging was cancelled');
            let timer = null;
            let abortHandler = null;
            const cancelled = new Promise((_, reject) => {
                timer = setTimeout(
                    () => reject(new Error(timeoutMessage)),
                    Math.max(0, deadline - Date.now())
                );
                timer?.unref?.();
                abortHandler = () => reject(new Error('Component runtime staging was cancelled'));
                signal?.addEventListener?.('abort', abortHandler, { once: true });
            });
            try {
                return await Promise.race([Promise.resolve(work), cancelled]);
            } finally {
                clearTimeout(timer);
                signal?.removeEventListener?.('abort', abortHandler);
            }
        };
        const liveObject = target.kind === 'object'
            ? this.grid.modules.get('core.entities')?.api?.get?.(target.id)
            : null;
        if (target.kind === 'object' && !liveObject) {
            throw new Error('The component object disappeared during runtime staging');
        }
        const before = new Map((beforeComponents || [])
            .map((component) => [component?.id, component]));
        const changed = components.filter((component) => {
            if (!component?.id) return false;
            const previous = before.get(component.id);
            if (JSON.stringify(previous) === JSON.stringify(component)) return false;
            const definition = this.registry.get(component.type);
            if (typeof definition?.requiresRuntimeRestage === 'function') {
                return definition.requiresRuntimeRestage(previous, component) !== false;
            }
            return true;
        });
        const candidateComponents = cloneJSON(components, null);
        if (!Array.isArray(candidateComponents)) {
            throw new Error('The candidate component graph is not serializable');
        }
        // Keep the real entity so resource-owning runtimes can bind their
        // normal mesh/media handles. Its serialized data remains the accepted
        // old graph throughout staging; candidate configuration is available
        // only through context.component/context.host.components. Related
        // object patches are validated but intentionally become visible only
        // at the coordinator's single live swap.
        const object = liveObject;
        const host = {
            key: `candidate:${targetKey(target)}:${++this._candidateGeneration}`,
            target: cloneJSON(target, target),
            object,
            layerId: target.kind === 'space' ? Number(target.id) : null,
            components: candidateComponents,
            records: new Map(),
            candidate: true
        };
        let disposed = false;
        let promoted = false;
        let disposePromise = null;
        const suspended = [];
        const liveHost = this.getHost(target) || this.reconcileTarget(target);
        if (!liveHost) throw new Error('The live component host is unavailable for runtime staging');
        host.layerId = liveHost.layerId;
        const resumeSuspended = async () => {
            if (this._destroyed) return;
            const pending = [];
            for (const { record, hadRuntime } of suspended) {
                if (!hadRuntime || record.destroyed || record.runtime
                    || record.host?.records?.get?.(record.component?.id) !== record
                    || record.component?.enabled === false) continue;
                record.status = { state: 'loading', message: '' };
                this._createRuntime(record);
                if (record.taskChain) pending.push(record.taskChain);
            }
            await Promise.allSettled(pending);
        };
        const disposeCandidate = (deadline) => {
            if (disposePromise) return disposePromise;
            if (disposed) return Promise.resolve();
            disposed = true;
            if (promoted) return Promise.resolve();
            disposePromise = (async () => {
                const cleanup = [];
                for (const record of host.records.values()) {
                    record.destroyed = true;
                    record.generation++;
                    record.lifecycleController?.abort?.('candidate-runtime-disposed');
                    record.lifecycleController = null;
                    record.scheduleHandle?.dispose?.();
                    record.scheduleHandle = null;
                    this._unregisterAssetReferences(record);
                    const runtime = record.runtime;
                    record.runtime = null;
                    if (!runtime) continue;
                    try {
                        cleanup.push(Promise.resolve(runtime.destroy?.()).catch((error) => {
                            console.warn(`[Components] Candidate cleanup failed for '${record.component?.id}':`, error);
                        }));
                    } catch (error) {
                        console.warn(`[Components] Candidate cleanup failed for '${record.component?.id}':`, error);
                    }
                }
                host.records.clear();
                try {
                    await waitForCandidateWork(Promise.allSettled(cleanup), {
                        deadline,
                        timeoutMessage:
                            `Component candidate runtime cleanup did not finish within ${candidateTimeoutMs} milliseconds`
                    });
                } catch (error) {
                    if (!signal?.aborted && !this._destroyed) {
                        console.warn('[Components] Candidate runtime cleanup was abandoned:', error);
                    }
                }
                const resumed = resumeSuspended();
                try {
                    await waitForCandidateWork(resumed, {
                        deadline,
                        timeoutMessage:
                            `Live component runtime recovery did not finish within ${candidateTimeoutMs} milliseconds`
                    });
                } catch (error) {
                    if (!signal?.aborted && !this._destroyed) {
                        console.warn('[Components] Live runtime recovery continued in the background:', error);
                    }
                }
            })();
            return disposePromise;
        };
        const dispose = () => disposeCandidate(Date.now() + candidateTimeoutMs);

        const promote = () => {
            if (disposed || promoted) return promoted;
            const destination = this.getHost(target);
            if (!destination) throw new Error('The live component host disappeared before promotion');
            // A host may have been attached before its authored component
            // collection existed. _resolveMutableTarget then materializes a
            // new data.components array for the transaction, leaving the host
            // with its old fallback []. Rebind here after the live swap and
            // before looking up candidate records. Reconciling first would
            // start the accepted runtime independently and double-own its
            // resources instead of promoting the already-staged instance.
            const authoredComponents = this._resolveAuthoredComponents(target, destination);
            if (!authoredComponents) {
                throw new Error('The live component collection disappeared before promotion');
            }
            destination.components = authoredComponents;
            // Context objects created during staging retain this host object.
            // Repoint its live-facing fields before promotion so subsequent
            // runtime.update/rollback reads the accepted destination graph.
            host.key = destination.key;
            host.target = destination.target;
            host.object = destination.object;
            host.layerId = destination.layerId;
            host.components = authoredComponents;
            for (const record of host.records.values()) {
                const component = authoredComponents.find((entry) =>
                    entry?.id === record.component?.id);
                if (!component) throw new Error(
                    `Candidate component '${record.component?.id}' disappeared before promotion`
                );
                const previous = destination.records.get(component.id);
                if (previous && previous !== record) this._destroyRecord(previous);
                record.host = destination;
                record.component = component;
                record.snapshot = JSON.stringify(component);
                record.staging = false;
                destination.records.set(component.id, record);
                this.componentIndex.set(component.id, record);
                record.runtime?.promote?.();
                this._registerReplicationRuntime(record, record.runtime);
                this._syncScheduledRuntime(record);
            }
            host.records = destination.records;
            promoted = true;
            return true;
        };

        try {
            for (const raw of changed) {
                const prepared = this.registry.prepare(raw, target.kind);
                if (!prepared.known) continue;
                if (prepared.unsupportedVersion || prepared.errors.length) {
                    throw new Error(prepared.errors.map((entry) => entry.message).join('; ')
                        || `Component '${raw?.type || 'unknown'}' cannot be staged`);
                }
                const component = candidateComponents.find((entry) => entry?.id === raw.id);
                if (!component || component.enabled === false) continue;
                // Configuration edits on a retained hidden layer must not
                // momentarily start active- or visible-scoped runtimes. The
                // post-commit reconcile keeps those records paused until their
                // layer is entered or shown as an overlay, as appropriate.
                if (!this._definitionShouldRun(host, prepared.definition)) continue;
                const liveRecord = liveHost?.records?.get?.(component.id) || null;
                if (liveRecord) {
                    const hadRuntime = !!liveRecord.runtime;
                    suspended.push({ record: liveRecord, hadRuntime });
                    if (hadRuntime) {
                        await waitForCandidateWork(this._destroyRuntime(liveRecord), {
                            deadline: stagingDeadline
                        });
                    }
                    if (signal?.aborted) throw new Error('Component runtime staging was cancelled');
                }
                const record = {
                    host,
                    component,
                    definition: prepared.definition,
                    runtime: null,
                    snapshot: JSON.stringify(component),
                    generation: 0,
                    destroyed: false,
                    staging: true,
                    status: { state: 'loading', message: '' }
                };
                host.records.set(component.id, record);
                this._createRuntime(record);
            }

            const pending = [...host.records.values()]
                .map((record) => record.taskChain)
                .filter((task) => task && typeof task.then === 'function');
            const settled = pending.length ? Promise.allSettled(pending) : Promise.resolve();
            await waitForCandidateWork(settled, { deadline: stagingDeadline });
            if (this._destroyed || signal?.aborted) {
                throw new Error('Component runtime staging was cancelled');
            }
            for (const record of host.records.values()) {
                if (record.status?.state === 'error' || record.status?.state === 'unsupported') {
                    throw new Error(record.status.message
                        || `Component '${record.component.id}' failed candidate runtime setup`);
                }
            }
            return { host, objectState, promote, dispose };
        } catch (error) {
            // Failed staging cleanup shares the original deadline. A hung
            // destroy hook must not turn a reported setup timeout or abort into
            // an unbounded transaction/unload wait.
            await disposeCandidate(stagingDeadline);
            throw error;
        }
    }

    getHost(target) {
        if (!target?.kind || target.id === undefined || target.id === null) return null;
        return this.hosts.get(targetKey({ kind: target.kind, id: String(target.id) })) || null;
    }

    getRecord(componentId) {
        return this.componentIndex.get(componentId) || null;
    }

    getReplicationIdentity(componentId) {
        const record = this.getRecord(componentId);
        if (!record || record.destroyed) return null;
        return cloneJSON(
            record.replicationIdentity || this._replicationIdentity(record),
            null
        );
    }

    refreshReplicationRegistrations() {
        if (this._destroyed) return 0;
        let refreshed = 0;
        for (const record of this.componentIndex.values()) {
            if (!record || record.destroyed || record.staging
                || record.component?.enabled === false
                || !record.definition?.replication
                || ['disabled', 'error', 'unknown', 'unsupported'].includes(record.status?.state)
                || (!record.runtime && typeof record.definition.createRuntime === 'function')) continue;
            const nextIdentity = this._replicationIdentity(record);
            const currentIdentity = record.replicationIdentity;
            if (JSON.stringify(nextIdentity) === JSON.stringify(currentIdentity)) continue;
            this._registerReplicationRuntime(record, record.runtime);
            refreshed++;
        }
        return refreshed;
    }

    getStatus(target, componentId) {
        const host = this.getHost(target);
        const record = host?.records.get(componentId);
        if (record?.status) return { ...record.status };

        const component = host?.components.find((item) => item?.id === componentId);
        if (!component) return { state: 'missing', message: 'Component is no longer attached' };
        const prepared = this.registry.prepare(component, target.kind);
        if (!prepared.known) {
            return { state: 'unknown', message: `Component type '${component.type || 'unknown'}' is not installed` };
        }
        if (prepared.errors.length) {
            return {
                state: prepared.unsupportedVersion ? 'unsupported' : 'error',
                message: prepared.errors.map((error) => error.message).join('; ')
            };
        }
        return { state: component.enabled === false ? 'disabled' : 'ready', message: '' };
    }

    getEditorState(target, componentId) {
        const host = this.getHost(target);
        const record = host?.records.get(componentId);
        if (!record || record.destroyed || record.component?.enabled === false
            || typeof record.runtime?.getEditorState !== 'function') return null;
        try {
            return cloneJSON(record.runtime.getEditorState(), null);
        } catch {
            // Inspector-only state must never interrupt the component runtime.
            return null;
        }
    }

    getProfilerSnapshot() {
        const snapshot = this.scheduler?.getProfilerSnapshot?.();
        if (!snapshot) return null;
        const instances = Array.isArray(snapshot.instances)
            ? snapshot.instances.map((entry) => ({ ...entry }))
            : [];
        const byId = new Map(instances.map((entry) => [String(entry.id), entry]));
        const replication = this.replication?.getProfilerSnapshot?.();
        for (const diagnostics of replication?.runtimes || []) {
            if (!diagnostics?.registered) continue;
            const componentId = String(diagnostics.identity?.componentId || '');
            const record = componentId ? this.componentIndex.get(componentId) : null;
            if (!record || record.destroyed) continue;
            const existing = byId.get(componentId);
            if (existing) {
                existing.replication = cloneJSON(diagnostics, null);
                continue;
            }
            const entry = {
                id: componentId,
                type: record.component?.type || 'component-runtime',
                phases: [],
                status: record.status?.state || diagnostics.status || 'ready',
                timing: { lastMs: 0, averageMs: 0 },
                assetLeases: record.assetReferenceIds?.size || 0,
                particles: 0,
                drawCalls: 0,
                events: { queued: 0, dropped: 0 },
                network: {
                    messages: Number(diagnostics.bandwidth?.sentMessages || 0)
                        + Number(diagnostics.bandwidth?.receivedMessages || 0),
                    bytes: Number(diagnostics.bandwidth?.sentBytes || 0)
                        + Number(diagnostics.bandwidth?.receivedBytes || 0)
                },
                replication: cloneJSON(diagnostics, null)
            };
            instances.push(entry);
            byId.set(componentId, entry);
        }
        return { ...snapshot, instances };
    }

    getProfile(componentId) {
        return this.getProfilerSnapshot()?.instances?.find((entry) => entry.id === componentId) || null;
    }

    registerScheduledTask(options = {}) {
        if (typeof options.owner !== 'string' || !options.owner.trim()) {
            throw new Error('A standalone scheduled task requires its module owner');
        }
        const owner = options.owner;
        const taskId = String(options.id || '').trim();
        const registrationId = Symbol(taskId || owner);
        this.scheduler.registerTask({ ...options, registrationId });
        let disposed = false;
        return () => {
            if (disposed) return false;
            const liveManager = this.grid.modules.get('core.components')?.runtime;
            const scheduler = liveManager?.scheduler
                || (!this._destroyed ? this.scheduler : null);
            const changed = scheduler?.unregisterRegistration?.(
                taskId,
                owner,
                registrationId
            ) || false;
            if (changed) disposed = true;
            return changed;
        };
    }

    exportScheduledTasks() {
        return this.scheduler?.exportOwnedTasks?.() || [];
    }

    unregisterScheduledOwner(owner) {
        return this.scheduler?.unregisterOwner?.(owner) || false;
    }

    setSchedulerPaused(paused, reason = 'manual') {
        return this.scheduler.setPaused(paused, reason);
    }

    setSchedulerTimeScale(value) {
        return this.scheduler.setTimeScale(value);
    }

    _legacySchedulePhase(runtime) {
        if (typeof runtime?.schedulePhase === 'string') return runtime.schedulePhase;
        const priority = Number(runtime?.updatePriority);
        if (!Number.isFinite(priority) || priority <= 0) return 'update';
        if (priority < 100) return 'late-transform';
        return 'pre-render';
    }

    _scheduleDeclarations(record) {
        const runtime = record.runtime;
        const configured = runtime?.scheduleTasks
            ?? runtime?.schedule?.tasks
            ?? record.definition?.scheduleTasks
            ?? record.definition?.schedule?.tasks
            ?? (Array.isArray(runtime?.schedule) ? runtime.schedule : null)
            ?? (Array.isArray(record.definition?.schedule) ? record.definition.schedule : null);
        if (Array.isArray(configured) && configured.length) return configured;
        if (configured && typeof configured === 'object') return [configured];
        if (typeof runtime?.updateFrame !== 'function' || runtime.needsUpdate !== true) return [];
        return [{
            id: 'update',
            phase: this._legacySchedulePhase(runtime),
            method: 'updateFrame',
            continuous: true,
            dirty: true,
            legacyDelta: true
        }];
    }

    _scheduleSignature(record, declarations, spaceId = this._scheduledRecordSpaceId(record)) {
        const order = Math.max(0, record.host?.components?.findIndex?.(
            (candidate) => candidate?.id === record.component?.id) ?? 0);
        const priority = Number(record.runtime?.updatePriority);
        return JSON.stringify({
            generation: record.generation,
            host: record.host?.key || '',
            order,
            priority: Number.isFinite(priority) ? priority : 0,
            spaceId,
            needsUpdate: record.runtime?.needsUpdate === true,
            declarations: declarations.map((entry, index) => ({
                id: entry?.id || entry?.phase || index,
                taskId: entry?.taskId || null,
                phase: entry?.phase || 'update',
                method: entry?.method || null,
                before: entry?.before || [],
                after: entry?.after || [],
                continuous: entry?.continuous === true,
                dirty: entry?.dirty !== false,
                sleepWhenHidden: entry?.sleepWhenHidden === true,
                maxDistance: entry?.maxDistance ?? null,
                updateRateHz: entry?.updateRateHz ?? null,
                wakeOnEvent: entry?.wakeOnEvent !== false,
                allowOverlap: entry?.allowOverlap === true,
                legacyDelta: entry?.legacyDelta === true,
                cost: entry?.cost || null,
                budgets: entry?.budgets || null
            }))
        });
    }

    _syncScheduledRuntime(record) {
        if (record?.staging) return false;
        if (!record || record.destroyed || !record.runtime || record.component?.enabled === false) {
            record?.scheduleHandle?.dispose?.();
            if (record) {
                record.scheduleHandle = null;
                record.scheduleSignature = null;
                record.scheduledEvents = false;
            }
            return false;
        }
        const declarations = this._scheduleDeclarations(record);
        const spaceId = this._scheduledRecordSpaceId(record);
        const signature = this._scheduleSignature(record, declarations, spaceId);
        if (record.scheduleSignature === signature) return !!record.scheduleHandle;
        record.scheduleHandle?.dispose?.();
        record.scheduleHandle = null;
        record.scheduleSignature = signature;
        record.scheduledEvents = false;
        if (!declarations.length) {
            this.updating.delete(record);
            return false;
        }

        const componentId = record.component.id;
        const localIds = new Map(declarations.map((entry, index) => [
            String(entry?.id || entry?.phase || index),
            `${componentId}:${String(entry?.id || entry?.phase || index)}`
        ]));
        const authoredIndex = Math.max(0, record.host?.components?.findIndex?.(
            (candidate) => candidate?.id === componentId) ?? 0);
        const numericPriority = Number(record.runtime?.updatePriority);
        const priority = Number.isFinite(numericPriority) ? numericPriority : 0;
        const priorityKey = String(Math.max(0, Math.min(1_999_999_999,
            Math.round(priority * 1000) + 1_000_000_000))).padStart(10, '0');
        const tasks = declarations.map((raw, index) => {
            const entry = raw && typeof raw === 'object' ? raw : {};
            const localId = String(entry.id || entry.phase || index);
            const mapDependency = (value) => {
                const values = Array.isArray(value) ? value : value == null ? [] : [value];
                return values.map((candidate) => localIds.get(String(candidate)) || String(candidate));
            };
            const phase = entry.phase || (entry.method === 'handleEvent'
                ? 'events' : this._legacySchedulePhase(record.runtime));
            if (phase === 'events') record.scheduledEvents = true;
            return {
                ...entry,
                id: localId,
                taskId: entry.taskId || localIds.get(localId),
                phase,
                [REQUIRED_COMPONENT_CPU]:
                    record.component?.type === 'parent-attachment',
                before: mapDependency(entry.before),
                after: mapDependency(entry.after),
                continuous: entry.continuous === true,
                dirty: entry.dirty !== false,
                stableKey: entry.stableKey || [
                    priorityKey,
                    record.host?.key || '',
                    String(authoredIndex).padStart(8, '0'),
                    componentId,
                    localId
                ].join('\u0000')
            };
        });
        try {
            record.scheduleHandle = this.scheduler.registerRuntime(record, {
                tasks,
                spaceId,
                replace: true
            });
            record.scheduledFailure = null;
            this.updating.add(record);
            record.scheduleHandle.reportMetrics({
                runtimeStatus: record.status?.state || 'ready',
                runtimeMessage: record.status?.message || '',
                assetLeases: record.assetReferenceIds?.size || 0
            });
            return true;
        } catch (error) {
            record.status = { state: 'error', message: error?.message || String(error) };
            record.scheduleSignature = null;
            record.scheduledEvents = false;
            this.updating.delete(record);
            return false;
        }
    }

    _reconcileHost(nextHost) {
        const previous = this.hosts.get(nextHost.key);
        const host = previous || { ...nextHost, records: new Map() };
        host.target = nextHost.target;
        host.object = nextHost.object;
        host.layerId = nextHost.layerId;
        host.components = nextHost.components;
        this.hosts.set(host.key, host);

        const nextIds = new Set();
        const seenTypes = new Set();
        const visiting = this.grid.modules.get('core.spaces')?.api
            ?.getContext?.()?.type === 'visiting';
        for (let index = 0; index < host.components.length; index++) {
            const raw = host.components[index];
            const prepared = this.registry.prepare(raw, host.target.kind);
            const component = prepared.component;
            if (prepared.known && isObject(component)) {
                // Persist successful, local migrations in the normal component
                // configuration. Unknown/newer records remain untouched.
                host.components[index] = component;
                const normalized = JSON.stringify(raw) !== JSON.stringify(component);
                if (prepared.migrated || normalized) {
                    this.module?._queueMigrationCommit?.(host.target);
                }
            }
            if (!isObject(component) || typeof component.id !== 'string' || !component.id) continue;

            // Stable IDs are expected to be globally unique. Repair accidental
            // copy/paste collisions for known components without touching an
            // unavailable plugin's opaque record.
            const originalId = component.id;
            const indexed = this.componentIndex.get(originalId);
            const duplicateInHost = nextIds.has(originalId);
            const collidesWithOtherHost = !!indexed && indexed.host !== host;
            if (prepared.known && (duplicateInHost || collidesWithOtherHost)) {
                if (visiting && collidesWithOtherHost && !duplicateInHost) {
                    nextIds.add(originalId);
                    this._setPassiveStatus(
                        host,
                        component,
                        'error',
                        `Component ID '${originalId}' conflicts with another object; the owner must repair it`
                    );
                    continue;
                }
                if (visiting && duplicateInHost) {
                    let suffix = index;
                    do {
                        component.id = `${originalId}~duplicate-${suffix++}`;
                    } while (nextIds.has(component.id) || this.componentIndex.has(component.id));
                } else {
                    do {
                        component.id = createStableId();
                    } while (nextIds.has(component.id) || this.componentIndex.has(component.id));
                }
                host.components[index] = component;
                // A cross-host collision means this host's authored identity
                // was repaired. Keep self-targeting trigger actions connected
                // to the repaired instance. A same-host duplicate is
                // ambiguous, so references continue to target the first one.
                if (collidesWithOtherHost && !duplicateInHost) {
                    this._remapSelfComponentTargets(
                        host.components, originalId, component.id, host.target.id);
                }
                this.module?._queueMigrationCommit?.(host.target);
            }
            nextIds.add(component.id);

            if (!prepared.known) {
                this._setPassiveStatus(host, component, 'unknown',
                    `Component type '${component.type || 'unknown'}' is not installed; its configuration is preserved`);
                continue;
            }
            if (prepared.errors.length) {
                this._setPassiveStatus(host, component,
                    prepared.unsupportedVersion ? 'unsupported' : 'error',
                    prepared.errors.map((error) => error.message).join('; '));
                continue;
            }
            if (!prepared.definition.allowMultiple && seenTypes.has(component.type)) {
                this._setPassiveStatus(host, component, 'error',
                    `${prepared.definition.displayName} can only be attached once`);
                continue;
            }
            seenTypes.add(component.type);
            this._reconcileRecord(host, component, prepared.definition);
        }

        for (const [componentId, record] of [...host.records]) {
            if (!nextIds.has(componentId)) this._destroyRecord(record);
        }
        // Authored order is part of the stable scheduling key. Re-register only
        // records whose serialized order or schedule declaration changed.
        for (const record of host.records.values()) {
            if (record.runtime) this._syncScheduledRuntime(record);
        }
        return host;
    }

    _setPassiveStatus(host, component, state, message) {
        const existing = host.records.get(component.id);
        // Never resurrect a destroyed record: late async work retains its old
        // context and must continue to observe destroyed=true.
        if (existing) this._destroyRecord(existing);
        const record = {
            host,
            component,
            definition: null,
            runtime: null,
            generation: 0,
            destroyed: false
        };
        record.host = host;
        record.component = component;
        record.definition = this.registry.get(component.type);
        record.destroyed = false;
        record.status = { state, message };
        host.records.set(component.id, record);
        const indexed = this.componentIndex.get(component.id);
        if (!indexed || indexed.host === host) this.componentIndex.set(component.id, record);
    }

    _remapSelfComponentTargets(components, oldId, newId, hostId = null) {
        for (const candidate of components || []) {
            const actions = candidate?.properties?.actions;
            if (!Array.isArray(actions)) continue;
            for (const action of actions) {
                const target = action?.target;
                if (!target || target.componentId !== oldId) continue;
                if (!target.objectId || target.objectId === 'self' || target.objectId === hostId) {
                    target.componentId = newId;
                }
            }
        }
    }

    _reconcileRecord(host, component, definition) {
        let record = host.records.get(component.id);
        const snapshot = JSON.stringify(component);
        if (record && record.definition !== definition) {
            this._destroyRecord(record);
            record = null;
        }

        if (!record) {
            record = {
                host,
                component,
                definition,
                runtime: null,
                snapshot: null,
                generation: 0,
                destroyed: false,
                status: { state: component.enabled === false ? 'disabled' : 'loading', message: '' }
            };
            host.records.set(component.id, record);
            this.componentIndex.set(component.id, record);
        }
        record.host = host;
        record.component = component;
        record.definition = definition;
        record.destroyed = false;

        if (component.enabled === false) {
            const replicationIdentity = record.replicationIdentity
                || this._replicationIdentity(record);
            if (record.runtime || record.replicationDisposer) this._destroyRuntime(record);
            // Disabled is authored configuration, not a transient runtime
            // replacement. Discard its live transport checkpoint so enabling
            // the component again starts from authored defaults (including
            // autoplay) instead of restoring a stale stopped/paused baseline.
            if (replicationIdentity) {
                try { this.replication?.forgetIdentity?.(replicationIdentity); } catch {
                    // A missing or concurrently replaced identity is already
                    // equivalent to the desired disabled state.
                }
            }
            record.snapshot = snapshot;
            record.status = { state: 'disabled', message: '' };
            return;
        }

        if (!this._recordShouldRun(record)) {
            if (record.runtime) this._destroyRuntime(record);
            record.snapshot = snapshot;
            record.status = {
                state: 'paused',
                message: this._pausedRuntimeMessage(record)
            };
            return;
        }

        if (record.runtime && typeof record.runtime.setHostActive === 'function') {
            try {
                record.runtime.setHostActive(this._hostIsActive(host));
            } catch (error) {
                record.status = {
                    state: 'error',
                    message: `Host activity update failed: ${error?.message || String(error)}`
                };
            }
        }

        if (record.runtime && record.snapshot !== snapshot) {
            const previous = record.snapshot;
            record.snapshot = snapshot;
            if (typeof record.runtime.update === 'function') {
                const runtime = record.runtime;
                const generation = record.generation;
                this._runRecordTask(record, 'updating', async () => {
                    await runtime.update(component, previous);
                    if (record.destroyed || record.generation !== generation ||
                        record.runtime !== runtime) return;
                    this.animationBindings?.reconcileComponent?.(component.id);
                    this._syncScheduledRuntime(record);
                });
                return;
            }
            this._destroyRuntime(record);
        } else if (record.runtime) {
            record.snapshot = snapshot;
            return;
        }

        record.snapshot = snapshot;
        this._createRuntime(record);
    }

    _createRuntime(record) {
        if (this._destroyed || record.destroyed) return;
        if (record.component.enabled === false) {
            record.status = { state: 'disabled', message: '' };
            return;
        }
        // Dependency, asset and behavior refreshes also enter here directly.
        // Recheck scope at creation so retained layers cannot claim global
        // lighting/sky state while bypassing normal target reconciliation.
        if (!this._recordShouldRun(record)) {
            record.status = { state: 'paused', message: this._pausedRuntimeMessage(record) };
            return;
        }
        const factory = record.definition?.createRuntime;
        if (typeof factory !== 'function') {
            record.status = { state: 'ready', message: '' };
            this._registerReplicationRuntime(record, null);
            return;
        }
        const generation = ++record.generation;
        record.lifecycleController?.abort?.('runtime-replaced');
        record.lifecycleController = new AbortController();
        record.status = { state: 'loading', message: '' };
        let runtime;
        try {
            runtime = factory(this._createContext(record));
        } catch (error) {
            record.lifecycleController?.abort?.('runtime-factory-failed');
            record.lifecycleController = null;
            record.status = { state: 'error', message: error?.message || String(error) };
            return;
        }
        if (!runtime || typeof runtime !== 'object') {
            record.lifecycleController?.abort?.('runtime-not-created');
            record.lifecycleController = null;
            record.status = { state: 'ready', message: '' };
            this._registerReplicationRuntime(record, null);
            return;
        }
        record.runtime = runtime;
        this._runRecordTask(record, 'loading', async () => {
            try {
                const startTask = runtime.start?.();
                // Media runtimes may wait on bytes that arrive only after the
                // space has joined. Register their logical state first so a
                // follower can receive transport/phase while local hydration
                // remains pending, then let the eventual element consume that
                // pending baseline.
                if (runtime.registerReplicationBeforeStart === true
                    && !record.destroyed
                    && record.generation === generation) {
                    this._registerReplicationRuntime(record, runtime);
                    this._syncScheduledRuntime(record);
                }
                await startTask;
            } catch (error) {
                if (!record.destroyed && record.generation === generation) {
                    await this._destroyRuntime(record);
                    record.status = { state: 'error', message: error?.message || String(error) };
                }
                return;
            }
            if (record.destroyed || record.generation !== generation) return;
            if (runtime.registerReplicationBeforeStart !== true) {
                this._registerReplicationRuntime(record, runtime);
                this._syncScheduledRuntime(record);
            }
        });
    }

    _replicationIdentity(record) {
        if (!record?.host?.target || !record.component?.id) return null;
        const spaces = this.grid.modules.get('core.spaces');
        const spacesApi = spaces?.api;
        const context = spacesApi?.getContext?.() || { type: 'personal' };
        const activeLayer = Number(spacesApi?.getActiveLayer?.());
        let layerId = record.host.layerId === null || record.host.layerId === undefined
            ? activeLayer
            : Number(record.host.layerId);
        if (!Number.isSafeInteger(layerId)) layerId = activeLayer;
        const layerContext = spacesApi?.getLayerContext?.(layerId) || context;
        let layerOwner = spacesApi?.getLayerInfo?.(layerId)?.owner || null;
        let targetId = String(record.host.target.id);

        if (layerContext.type === 'visiting' && layerId < 0) {
            const runtimeLayerId = layerId;
            layerId = Number(layerContext.targetLayer);
            layerOwner = layerContext.owner || null;
            if (record.host.target.kind === 'space') {
                targetId = String(layerId);
            } else {
                // Visiting entities can be collision-remapped locally. Runtime
                // identity must use the owner's stable wire ID, never that
                // local alias. Refuse registration if the mapping is absent.
                const wireId = spacesApi?.getRemoteWireEntityId?.(
                    runtimeLayerId,
                    record.host.target.id
                ) ?? (() => {
                    // Compatibility for a partially reloaded core.spaces
                    // instance that predates per-runtime remote id maps.
                    const idMap = spaces?.manager?.remoteEntityIdMap;
                    if (!(idMap instanceof Map)) return null;
                    return [...idMap].find(([, localId]) =>
                        String(localId) === String(record.host.target.id))?.[0] || null;
                })();
                if (wireId) targetId = String(wireId);
                else return null;
            }
        } else if (layerContext.type === 'plaza' && layerId < 0) {
            layerId = -1;
            // Plaza has no person-authority contract. The sentinel gives
            // local-only runtimes a stable diagnostic identity, while shared
            // runtimes remain unable to acquire a signer authority.
            layerOwner = 'grid:plaza';
        }

        if (!Number.isSafeInteger(layerId) || layerId < -1
            || typeof layerOwner !== 'string' || !layerOwner
            || !targetId) return null;
        return {
            version: 1,
            layerOwner,
            layerId,
            targetKind: record.host.target.kind === 'space' ? 'space' : 'object',
            targetId,
            componentId: String(record.component.id)
        };
    }

    _registerReplicationRuntime(record, runtime) {
        record.replicationDisposer?.();
        record.replicationDisposer = null;
        record.replicationIdentity = null;
        if (record?.staging || record?.destroyed || !this.replication?.registerRuntime
            || !record.definition?.replication) return false;
        const identity = this._replicationIdentity(record);
        if (!identity) return false;
        try {
            const objectOwnerPublicKey = identity.targetKind === 'object'
                && typeof record.host.object?.data?.owner === 'string'
                && record.host.object.data.owner
                ? record.host.object.data.owner
                : null;
            if (record.definition.replication.runtime.authority
                === RuntimeAuthorityPolicy.OBJECT_OWNER && !objectOwnerPublicKey) {
                throw new Error('Object-owner replication requires an authored object owner');
            }
            const runtimeMode = record.definition.replication.runtime.mode;
            const authorityPolicy = record.definition.replication.runtime.authority;
            const fixedAuthorityPublicKey = authorityPolicy === RuntimeAuthorityPolicy.OBJECT_OWNER
                ? objectOwnerPublicKey
                : authorityPolicy === RuntimeAuthorityPolicy.LAYER_OWNER
                    ? identity.layerOwner
                    : null;
            const localPublicKey = this.grid.modules.get('core.users')?.api
                ?.getCurrentUser?.()?.publicKey
                || this.grid.modules.get('core.users')?.api?.getPublicKey?.()
                || null;
            // Layer/object ownership is already durable authored state. Once a
            // trusted definition opts into a fixed-owner shared runtime, the
            // matching local signer can activate it without an ambient or
            // peer-inferred authority grant. Designated authority remains an
            // explicit provider-managed handoff.
            const acquireFixedAuthority = runtimeMode !== 'local-only'
                && !!fixedAuthorityPublicKey
                && fixedAuthorityPublicKey === localPublicKey;
            const disposer = this.replication.registerRuntime({
                identity,
                definition: record.definition,
                runtime,
                ownerPublicKey: identity.targetKind === 'object'
                    ? objectOwnerPublicKey
                    : identity.layerOwner,
                objectOwnerPublicKey,
                acquire: acquireFixedAuthority,
                reportUsage: (metrics) =>
                    record.scheduleHandle?.reportMetrics?.(metrics) || false
            });
            if (typeof disposer === 'function') {
                record.replicationDisposer = disposer;
                record.replicationIdentity = identity;
                if (runtime && typeof runtime.onReplicationRegistered === 'function') {
                    this._runRecordTask(record, 'replication-initializing', async () => {
                        const restored = await this.replication
                            ?.restoreRegisteredRuntime?.(identity) === true;
                        await runtime.onReplicationRegistered({ restored });
                    });
                }
            }
            return true;
        } catch (error) {
            record.status = {
                state: 'error',
                message: `Replication registration failed: ${error?.message || String(error)}`
            };
            return false;
        }
    }

    _createContext(record) {
        const manager = this;
        const generation = record.generation;
        const originalComponent = record.component;
        const isCurrent = () => !record.destroyed && record.generation === generation;
        const identity = () => isCurrent()
            ? record.replicationIdentity || manager._replicationIdentity(record)
            : null;
        const requireIdentity = () => {
            if (!isCurrent()) throw new Error('Component runtime was replaced');
            const value = identity();
            if (!value || !manager.replication) {
                throw new Error('Component runtime replication is unavailable');
            }
            return value;
        };
        return {
            grid: this.grid,
            manager: this,
            registry: this.registry,
            behaviorRegistry: this.behaviorRegistry,
            host: record.host,
            target: record.host.target,
            object: record.host.object,
            component: record.component,
            definition: record.definition,
            isStaging: record.staging === true,
            signal: record.lifecycleController?.signal || AbortSignal.abort('runtime-unavailable'),
            replication: Object.freeze({
                isEnabled() {
                    return !!manager.replication;
                },
                getIdentity() {
                    return cloneJSON(identity(), null);
                },
                isShared() {
                    return record.definition?.replication?.runtime?.mode !== 'local-only';
                },
                isAuthority() {
                    const value = identity();
                    return !!value && isCurrent()
                        && manager.replication?.isAuthority?.(value) === true;
                },
                getAuthoritySignal() {
                    const value = identity();
                    return value && isCurrent()
                        ? manager.replication?.getRecord?.(value)?.authorityController?.signal
                            || AbortSignal.abort('runtime-authority-unavailable')
                        : AbortSignal.abort('component-runtime-replaced');
                },
                getDiagnostics() {
                    const value = identity();
                    return value && isCurrent()
                        ? cloneJSON(manager.replication?.getDiagnostics?.(value), null)
                        : null;
                },
                advanceTick(count = 1) {
                    const value = requireIdentity();
                    return manager.replication.advanceAuthorityTick(value, count);
                },
                publishBaseline(state = undefined, options = {}) {
                    const value = requireIdentity();
                    return manager.replication.publishBaseline(value, state, options);
                },
                publishDelta(delta, options = {}) {
                    const value = requireIdentity();
                    return manager.replication.publishDelta(value, delta, options);
                },
                publishEvent(name, data = null, options = {}) {
                    const value = requireIdentity();
                    return manager.replication.publishEvent(value, name, data, options);
                },
                sendCommand(name, args = null, options = {}) {
                    const value = requireIdentity();
                    return manager.replication.sendCommand(value, name, args, options);
                }
            }),
            isEditorFocused() {
                return manager.editorFocus?.key === record.host.key
                    && manager.editorFocus?.componentId === record.component.id;
            },
            isTrustedEditorInvocation(source, actionName = '') {
                if (!isCurrent()) return false;
                const trusted = TRUSTED_EDITOR_INVOCATIONS.get(source);
                return trusted?.componentId === String(record.component.id)
                    && trusted?.targetKey === record.host.key
                    && trusted?.actionName === String(actionName || '');
            },
            isHostActive() {
                return isCurrent() && manager._hostIsActive(record.host);
            },
            getComponent() {
                return isCurrent() ? record.component : originalComponent;
            },
            setStatus(state, message = '') {
                if (isCurrent()) {
                    record.status = { state, message: String(message || '') };
                    record.scheduleHandle?.reportMetrics?.({
                        runtimeStatus: state,
                        runtimeMessage: String(message || '')
                    });
                }
            },
            markDirty(reason = 'runtime') {
                return isCurrent() ? record.scheduleHandle?.markDirty?.(reason) || 0 : 0;
            },
            wake(reason = 'runtime') {
                return isCurrent() ? record.scheduleHandle?.wake?.(reason) || 0 : 0;
            },
            sleep(reason = 'runtime') {
                return isCurrent() ? record.scheduleHandle?.sleep?.(reason) || 0 : 0;
            },
            queueScheduledEvent(event, options = {}) {
                return isCurrent()
                    ? record.scheduleHandle?.queueEvent?.(cloneJSON(event, event), options) || false
                    : false;
            },
            reportUsage(metrics = {}) {
                return isCurrent() ? record.scheduleHandle?.reportMetrics?.(metrics) || false : false;
            },
            async resolveAsset(asset, property = 'asset', options = {}) {
                if (!isCurrent()) throw new Error('Component runtime was replaced');
                const resolved = await manager.resolveAsset(record, asset, property, options);
                if (!isCurrent()) {
                    manager._releaseAssetReference(record, resolved.referenceId);
                    throw new Error('Component runtime was replaced');
                }
                return resolved;
            },
            releaseAsset(referenceId) {
                return manager._releaseAssetReference(record, referenceId);
            },
            createBehaviorAPI() {
                return manager.createBehaviorAPI(record);
            },
            executeCreatorCommands(commands, metadata = {}) {
                if (!isCurrent()) throw new Error('Component runtime was replaced');
                return manager.executeCreatorCommands(record, commands, metadata);
            },
            executeCreatorQuery(name, options = {}) {
                if (!isCurrent()) throw new Error('Component runtime was replaced');
                return manager.executeCreatorQuery(record, name, options);
            }
        };
    }

    _runRecordTask(record, state, task) {
        const generation = record.generation;
        record.status = { state, message: '' };
        const previousTask = record.taskChain || Promise.resolve();
        const currentTask = previousTask
            .catch(() => {})
            .then(() => {
                if (record.destroyed || record.generation !== generation) return;
                record.status = { state, message: '' };
                return task();
            })
            .then(() => {
                if (!record.destroyed && record.generation === generation
                    && record.component.enabled !== false
                    && record.status.state === state) {
                    record.status = { state: 'ready', message: '' };
                }
            })
            .catch((error) => {
                if (record.destroyed || record.generation !== generation) return;
                record.status = { state: 'error', message: error?.message || String(error) };
                this.updating.delete(record);
                console.warn(
                    `[Components] ${record.definition?.displayName || record.component.type} ` +
                    `on ${record.host.key} failed:`, error);
            });
        record.taskChain = currentTask;
        currentTask.then(() => {
            if (record.taskChain === currentTask) record.taskChain = null;
        });
    }

    _destroyRuntime(record) {
        const runtime = record.runtime;
        record.runtime = null;
        try { record.replicationDisposer?.(); } catch { /* teardown continues */ }
        record.replicationDisposer = null;
        record.replicationIdentity = null;
        // Start runtime-owned teardown while its context and lifecycle signal
        // are still valid. Creator runtimes use this synchronous entry to
        // queue their destroy event before the signal is aborted below.
        let destroyResult = null;
        if (runtime) {
            try {
                destroyResult = runtime.destroy?.();
            } catch (error) {
                console.warn(`[Components] Cleanup failed for '${record.component.id}':`, error);
            }
        }
        record.generation++;
        record.lifecycleController?.abort?.('runtime-destroyed');
        record.lifecycleController = null;
        record.scheduleHandle?.dispose?.();
        record.scheduleHandle = null;
        record.scheduleSignature = null;
        record.scheduledEvents = false;
        record.scheduledFailure = null;
        // A superseded async start/update may never settle. New generations
        // must not wait behind that stale task; generation checks keep its
        // eventual completion from touching the replacement.
        record.taskChain = null;
        this.updating.delete(record);
        this._unregisterAssetReferences(record);
        if (!runtime) return Promise.resolve();
        return Promise.resolve(destroyResult).catch((error) => console.warn(
            `[Components] Cleanup failed for '${record.component.id}':`, error));
    }

    _destroyRecord(record) {
        record.destroyed = true;
        this._destroyRuntime(record);
        record.host?.records?.delete(record.component?.id);
        if (this.componentIndex.get(record.component?.id) === record) {
            this.componentIndex.delete(record.component.id);
        }
    }

    _detachHost(key) {
        const host = this.hosts.get(key);
        if (!host) return false;
        for (const record of [...host.records.values()]) this._destroyRecord(record);
        this.hosts.delete(key);
        return true;
    }

    update(deltaTime) {
        if (this.scheduler && !this.scheduler.destroyed) {
            return this._beginScheduledFrame(deltaTime);
        }
        // A runtime may opt into a later numeric phase when it must consume the
        // final transform produced by another component (attachments,
        // billboards, colliders, volumes). Within a phase, preserve host order
        // and each host's serialized component order. Runtime Set insertion can
        // change after disable/enable or dependency refresh and must not change
        // which of two authored transform writers runs last.
        const hostRanks = new Map();
        let nextHostRank = 0;
        for (const host of this.hosts?.values?.() || []) {
            if (!hostRanks.has(host)) hostRanks.set(host, nextHostRank++);
        }
        const componentOrders = new Map();
        const authoredIndex = (record) => {
            const host = record.host;
            if (!hostRanks.has(host)) hostRanks.set(host, nextHostRank++);
            if (!componentOrders.has(host)) {
                const byId = new Map();
                for (let index = 0; index < (host?.components?.length || 0); index++) {
                    const id = host.components[index]?.id;
                    if (typeof id === 'string' && !byId.has(id)) byId.set(id, index);
                }
                componentOrders.set(host, byId);
            }
            return componentOrders.get(host).get(record.component?.id) ?? Number.MAX_SAFE_INTEGER;
        };
        const scheduled = [...this.updating]
            .map((record, index) => {
                const numeric = Number(record.runtime?.updatePriority);
                const componentIndex = authoredIndex(record);
                return {
                    record,
                    index,
                    priority: Number.isFinite(numeric) ? numeric : 0,
                    hostRank: hostRanks.get(record.host),
                    authoredIndex: componentIndex
                };
            })
            .sort((a, b) => a.priority - b.priority
                || a.hostRank - b.hostRank
                || a.authoredIndex - b.authoredIndex
                || a.index - b.index);
        for (const { record } of scheduled) {
            if (record.destroyed || !record.runtime || record.component.enabled === false) {
                this.updating.delete(record);
                continue;
            }
            const generation = record.generation;
            const runtime = record.runtime;
            try {
                runtime.updateFrame?.(deltaTime);
            } catch (error) {
                if (!record.destroyed && record.generation === generation && record.runtime === runtime) {
                    record.status = { state: 'error', message: error?.message || String(error) };
                    this.updating.delete(record);
                }
            }
        }
    }

    runScheduledFrame(deltaTime, onRender = null) {
        if (!this.scheduler || this.scheduler.destroyed || this._destroyed) return false;
        this._runScheduledFrame(deltaTime, onRender);
        return true;
    }

    runScheduledRenderFrame(onRender = null) {
        if (!this.scheduler || this.scheduler.destroyed || this._destroyed
            || !this.scheduler.pendingFrame) return false;
        const snapshot = this.scheduler.finishFrame({
            onRender: typeof onRender === 'function' ? onRender : undefined
        });
        this._syncSchedulerProfiles();
        return !!snapshot;
    }

    _beginScheduledFrame(deltaTime) {
        return this.scheduler.beginFrame(deltaTime);
    }

    _runScheduledFrame(deltaTime, onRender = null) {
        const snapshot = this.scheduler.runFrame(deltaTime, {
            onRender: typeof onRender === 'function' ? onRender : undefined
        });
        this._syncSchedulerProfiles();
        return snapshot;
    }

    _syncSchedulerProfiles() {
        // Runs on every rendered frame, so it reads the cheap status map
        // rather than the full profiler snapshot, which deep-clones an entry
        // per component and made this cost grow with the object count.
        this._schedulerStatuses = this.scheduler.getInstanceStatuses
            ? this.scheduler.getInstanceStatuses(this._schedulerStatuses || new Map())
            : new Map((this.scheduler.getProfilerSnapshot()?.instances || [])
                .map((entry) => [entry.id, entry]));
        const profiles = this._schedulerStatuses;
        for (const record of this.componentIndex.values()) {
            if (!record.scheduleHandle) continue;
            const profile = profiles.get(record.component?.id);
            if (profile && record.status?.state !== 'loading' && record.status?.state !== 'updating'
                && (profile.status === 'error' || profile.status === 'disabled')) {
                const status = {
                    state: profile.status,
                    message: profile.runtimeMessage || (profile.status === 'disabled'
                        ? 'Runtime budget exhausted' : 'Scheduled runtime failed')
                };
                record.scheduledFailure = { ...status, generation: record.generation };
                record.status = status;
            } else if (profile && profile.status !== 'error' && profile.status !== 'disabled'
                && record.scheduledFailure) {
                const scheduledFailure = record.scheduledFailure;
                record.scheduledFailure = null;
                if (scheduledFailure.generation === record.generation
                    && record.status?.state === scheduledFailure.state
                    && record.status?.message === scheduledFailure.message) {
                    record.status = { state: 'ready', message: '' };
                }
            }
            record.scheduleHandle.reportMetrics({
                runtimeStatus: record.status?.state || 'ready',
                runtimeMessage: record.status?.message || '',
                assetLeases: record.assetReferenceIds?.size || 0
            });
        }
    }

    setEditorFocus(target = null, componentId = null) {
        const previous = this.editorFocus;
        const next = target?.kind && target?.id !== undefined && componentId
            ? { key: targetKey({ kind: target.kind, id: String(target.id) }), componentId: String(componentId) }
            : null;
        this.editorFocus = next;
        const notify = (focus, focused) => {
            if (!focus) return;
            const record = this.componentIndex.get(focus.componentId);
            if (record?.host?.key !== focus.key) return;
            try { record.runtime?.setEditorFocused?.(focused); } catch { /* visual helper only */ }
        };
        if (previous?.key !== next?.key || previous?.componentId !== next?.componentId) {
            notify(previous, false);
            notify(next, true);
        }
    }

    invokeEditorComponentAction(componentId, actionName, args = {}, ticket = null) {
        const id = String(componentId || '');
        const name = String(actionName || '');
        const record = this.componentIndex.get(id);
        const claim = EDITOR_TICKET_CLAIMERS.get(this)?.(ticket, {
            componentId: id,
            actionName: name
        });
        if (!record || !claim
            || claim.targetKey !== record.host?.key
            || this.editorFocus?.key !== record.host?.key
            || this.editorFocus?.componentId !== id) return false;
        const source = Object.freeze({ kind: 'component-editor' });
        TRUSTED_EDITOR_INVOCATIONS.set(source, {
            componentId: id,
            actionName: name,
            targetKey: record.host.key
        });
        try {
            return this.invokeComponentAction(id, name, args, source);
        } finally {
            TRUSTED_EDITOR_INVOCATIONS.delete(source);
        }
    }

    invokeComponentAction(componentId, actionName, args = {}, source = null) {
        const record = this.componentIndex.get(componentId);
        if (!record || record.destroyed || record.component.enabled === false || !record.runtime) {
            return false;
        }
        const action = record.definition.actions?.[actionName];
        const execute = typeof action === 'function' ? action : action?.execute;
        if (typeof execute !== 'function') return false;
        const generation = record.generation;
        const runtime = record.runtime;
        const isCurrent = () => !record.destroyed && record.generation === generation &&
            record.runtime === runtime;
        // Component actions may themselves run authored action lists. Carry a
        // bounded invocation trace through those calls so a Timer that fires
        // itself (or a longer State Machine/Timer cycle) cannot recurse
        // forever. Independent user invocations intentionally begin with a
        // fresh trace and remain concurrent.
        const inheritedTrace = Array.isArray(source?._componentActionTrace)
            ? source._componentActionTrace
            : Array.isArray(source?.event?._componentActionTrace)
                ? source.event._componentActionTrace
                : [];
        const trace = inheritedTrace
            .filter((entry) => typeof entry === 'string')
            .slice(-32);
        const invocationKey = `${componentId}\n${actionName}`;
        // State Machine transition actions carry the currently draining
        // transition token. A same-machine trigger with that token is not
        // recursive execution: the runtime's reentrant queue defers it until
        // the active transition finishes. Let that one narrow case reach the
        // queue while retaining the global depth bound and cycle protection
        // for every other component action.
        const reentrantStateMachineTrigger = actionName === 'trigger'
            && record.component.type === 'state-machine'
            && typeof runtime.activeTransitionToken === 'string'
            && trace.includes(runtime.activeTransitionToken);
        if (trace.length >= 32 || (trace.includes(invocationKey) && !reentrantStateMachineTrigger)) {
            this.grid.modules.emit('component:action-blocked', {
                componentId,
                actionName,
                reason: trace.length >= 32 ? 'depth' : 'cycle'
            });
            return false;
        }
        const tracedSource = {
            ...(isObject(source) ? source : {}),
            _componentActionTrace: [...trace, invocationKey]
        };
        const trustedEditorInvocation = TRUSTED_EDITOR_INVOCATIONS.get(source);
        if (trustedEditorInvocation) {
            TRUSTED_EDITOR_INVOCATIONS.set(tracedSource, trustedEditorInvocation);
        }
        try {
            const result = execute(runtime, args, this._createContext(record), tracedSource);
            Promise.resolve(result).catch((error) => {
                if (isCurrent()) {
                    record.status = { state: 'error', message: error?.message || String(error) };
                }
            });
            if (result && typeof result.then === 'function') return result;
            return result === false ? false : true;
        } catch (error) {
            if (isCurrent()) {
                record.status = { state: 'error', message: error?.message || String(error) };
            }
            return false;
        } finally {
            if (trustedEditorInvocation) TRUSTED_EDITOR_INVOCATIONS.delete(tracedSource);
        }
    }

    dispatchObjectEvent(objectId, eventName, payload = {}, options = {}) {
        const dispatch = this._dispatchObjectEvent(objectId, eventName, payload, options);
        return options.waitForCompletion ? this._completeEventDispatch(dispatch) : dispatch.delivered;
    }

    async _completeEventDispatch(dispatch) {
        // Do not release a caller's transaction after the first rejection while
        // sibling handlers may still be committing or rolling back.
        const results = await Promise.allSettled(dispatch.pending);
        if (dispatch.errors?.length) throw dispatch.errors[0];
        const failure = results.find(result => result.status === 'rejected');
        if (failure) throw failure.reason || new Error('Component event failed');
        return dispatch.delivered;
    }

    dispatchSpaceEvent(layerId, eventName, payload = {}) {
        return this._dispatchTargetEvent(
            { kind: 'space', id: String(layerId) },
            eventName,
            payload
        ).delivered;
    }

    _dispatchObjectEvent(objectId, eventName, payload = {}, options = {}) {
        return this._dispatchTargetEvent({ kind: 'object', id: objectId }, eventName, payload, options);
    }

    _dispatchTargetEvent(rawTarget, eventName, payload = {}, { waitForCompletion = false } = {}) {
        const target = {
            kind: rawTarget?.kind === 'space' ? 'space' : 'object',
            id: String(rawTarget?.id ?? '')
        };
        if (!target.id) return { delivered: false, pending: [] };
        const host = this.hosts.get(targetKey(target)) || (target.kind === 'object'
            ? this.reconcileObject(target.id)
            : this.reconcileSpace(Number(target.id)));
        if (!host || host.target.kind !== target.kind || String(host.target.id) !== target.id) {
            return { delivered: false, pending: [] };
        }
        let interactionOwnerId = null;
        let currentUserId = null;
        if (eventName === 'interact' && target.kind === 'object') {
            interactionOwnerId = host.object?.data?.owner || null;
            currentUserId = this.grid.modules.get('core.users')?.api
                ?.getCurrentUser?.()?.publicKey || null;
            if (!resolveObjectInteraction(host.components, this.registry, {
                ownerId: interactionOwnerId,
                currentUserId
            })) {
                return { delivered: false, pending: [] };
            }
        }

        // Use the same authored-order audience filter for preflight and dispatch.
        // An ineligible private Trigger must not block a public sibling.
        const eligibleRecords = host.components.flatMap(component => {
            const record = host.records.get(component?.id);
            if (!record?.runtime || record.component.enabled === false) return [];
            if (eventName === 'interact' && component.type === 'trigger'
                && component.properties?.audience === 'owner'
                && (!interactionOwnerId || !currentUserId
                    || interactionOwnerId !== currentUserId)) return [];
            return [record];
        });
        // Scheduled event queues have no completion acknowledgement. Refuse
        // before dispatch rather than claim their work is inside the lease.
        if (waitForCompletion && eligibleRecords.some(record =>
            record.scheduledEvents && record.scheduleHandle)) {
            throw new Error('This interaction uses scheduled events without completion tracking');
        }
        const event = Object.freeze({
            ...cloneJSON(payload, {}),
            _awaitCompletion: waitForCompletion === true,
            type: eventName,
            targetKind: target.kind,
            targetId: target.id,
            ...(target.kind === 'object' ? { objectId: target.id } : {})
        });
        const pending = [], errors = [];
        // Follow the serialized/authored component order. Reordering cards is
        // immediately deterministic and remains identical after save/reload.
        for (const record of eligibleRecords) {
            if (!record.runtime || record.component.enabled === false) continue;
            if (record.scheduledEvents && record.scheduleHandle) {
                record.scheduleHandle.queueEvent(event, {
                    wakeReason: `event:${eventName}`
                });
                continue;
            }
            const generation = record.generation;
            const runtime = record.runtime;
            const isCurrent = () => !record.destroyed && record.generation === generation &&
                record.runtime === runtime;
            try {
                const result = runtime.handleEvent?.(eventName, event);
                if (result && typeof result.then === 'function') {
                    pending.push(Promise.resolve(result).catch((error) => {
                        if (isCurrent()) {
                            record.status = { state: 'error', message: error?.message || String(error) };
                        }
                        if (waitForCompletion) throw error;
                    }));
                }
            } catch (error) {
                if (waitForCompletion) errors.push(error);
                if (isCurrent()) {
                    record.status = { state: 'error', message: error?.message || String(error) };
                }
            }
        }
        return { delivered: true, pending, errors };
    }

    executeTriggerAction(sourceHost, action, event = {}) {
        if (!isObject(action) || typeof action.type !== 'string') return false;
        if (action.type === 'wait') {
            const seconds = Number(action.seconds);
            if (!Number.isFinite(seconds) || seconds < 0 || seconds > 86400) return false;
            const signal = event?._actionSignal;
            if (signal?.aborted) return false;
            return new Promise((resolve) => {
                let settled = false;
                const finish = (result) => {
                    if (settled) return;
                    settled = true;
                    clearTimeout(timer);
                    signal?.removeEventListener?.('abort', onAbort);
                    resolve(result);
                };
                const onAbort = () => finish(false);
                const timer = setTimeout(() => finish(true), seconds * 1000);
                timer?.unref?.();
                signal?.addEventListener?.('abort', onAbort, { once: true });
            });
        }
        const target = isObject(action.target) ? action.target : {};
        const selfTarget = target.objectId === 'self' || !target.objectId;
        const objectId = selfTarget
            ? sourceHost.target.id
            : target.objectId;

        if (['play-audio', 'pause-audio', 'stop-audio', 'toggle-audio'].includes(action.type)) {
            const actionName = action.type.replace('-audio', '');
            let componentId = target.componentId || null;
            if (!componentId) {
                const targetHost = this.hosts.get(`object:${objectId}`);
                componentId = targetHost?.components.find((component) =>
                    component?.type === 'audio-source' && component.enabled !== false)?.id || null;
            }
            const targetRecord = componentId ? this.componentIndex.get(componentId) : null;
            if (!targetRecord || targetRecord.host.target.kind !== 'object'
                || targetRecord.host.target.id !== objectId) return false;
            return componentId
                ? this.invokeComponentAction(componentId, actionName, {}, { sourceHost, event })
                : false;
        }

        const mutationTarget = selfTarget && sourceHost.target.kind === 'space'
            ? sourceHost.target
            : { kind: 'object', id: objectId };
        if (action.type === 'invoke-component-action') {
            const actionName = typeof action.actionName === 'string'
                ? action.actionName.trim()
                : '';
            if (!target.componentId || !actionName) return false;
            const targetRecord = this.componentIndex.get(target.componentId);
            if (!targetRecord || targetRecord.host.target.kind !== mutationTarget.kind
                || String(targetRecord.host.target.id) !== String(mutationTarget.id)) return false;
            return this.invokeComponentAction(
                target.componentId,
                actionName,
                cloneJSON(action.args, {}),
                {
                    sourceHost,
                    event,
                    _componentActionTrace: event?._componentActionTrace
                }
            );
        }
        if (['enable-component', 'disable-component', 'toggle-component'].includes(action.type)) {
            if (!target.componentId) return false;
            let enabled = action.type === 'enable-component';
            if (action.type === 'toggle-component') {
                const targetHost = this.getHost(mutationTarget) || this.reconcileTarget(mutationTarget);
                const targetComponent = targetHost?.components.find((component) =>
                    component?.id === target.componentId);
                if (!targetComponent) return false;
                enabled = targetComponent.enabled === false;
            }
            return this.module.api.setComponentEnabled(
                mutationTarget,
                target.componentId,
                enabled
            );
        }
        if (action.type === 'set-property') {
            if (!target.componentId || typeof action.property !== 'string' || !action.property) return false;
            const targetRecord = this.componentIndex.get(target.componentId);
            if (!targetRecord?.definition?.propertySchema?.[action.property]) return false;
            return this.module.api.setComponentProperty(
                mutationTarget,
                target.componentId,
                action.property,
                cloneJSON(action.value, action.value)
            );
        }
        if (action.type === 'emit-message') {
            const name = typeof action.message === 'string' ? action.message.trim() : '';
            if (!name) return false;
            const result = this.emitMessage(mutationTarget, name, cloneJSON(action.value, null), {
                objectId: sourceHost.target.id,
                componentId: event.componentId || null
            }, event._messageTrace, { waitForCompletion: event._awaitCompletion === true });
            return event._awaitCompletion ? result : true;
        }
        return false;
    }

    emitMessage(targetOrObjectId, name, payload = null, source = null, inheritedTrace = [], options = {}) {
        const normalizedName = typeof name === 'string' ? name.trim() : '';
        if (!normalizedName) return false;
        const target = isObject(targetOrObjectId) && targetOrObjectId.kind
            ? { kind: targetOrObjectId.kind === 'space' ? 'space' : 'object', id: String(targetOrObjectId.id) }
            : { kind: 'object', id: String(targetOrObjectId) };
        if (!target.id) return false;
        const trace = Array.isArray(inheritedTrace)
            ? inheritedTrace.filter((entry) => typeof entry === 'string').slice(-32)
            : [];
        const key = `${targetKey(target)}\n${normalizedName}`;
        if (trace.includes(key) || trace.length >= 32 || this.activeMessages.has(key)) {
            const event = {
                ...(target.kind === 'object' ? { objectId: target.id } : { target }),
                name: normalizedName,
                payload,
                source,
                delivered: false,
                blocked: trace.length >= 32 ? 'depth' : 'cycle'
            };
            this.grid.modules.emit('component:message', event);
            return false;
        }
        this.activeMessages.add(key);
        let dispatch;
        try {
            dispatch = this._dispatchTargetEvent(target, 'message', {
                name: normalizedName,
                payload,
                source,
                _messageTrace: [...trace, key]
            }, options);
        } catch (error) {
            this.activeMessages.delete(key);
            throw error;
        }
        const delivered = dispatch.delivered;
        if (dispatch.pending.length) {
            void Promise.allSettled(dispatch.pending).finally(() => this.activeMessages.delete(key));
        } else {
            this.activeMessages.delete(key);
        }
        const event = {
            ...(target.kind === 'object' ? { objectId: target.id } : { target }),
            name: normalizedName,
            payload,
            source,
            delivered
        };
        this.grid.modules.emit('component:message', event);
        return options.waitForCompletion ? this._completeEventDispatch(dispatch) : delivered;
    }

    createBehaviorAPI(record) {
        const manager = this;
        const runtimeState = {};
        const presentationOwner = Symbol(`behavior-presentation:${record.component.id}`);
        let presentationContributions = new Map();
        const generation = record.generation;
        const isCurrent = () => !record.destroyed && record.generation === generation;
        const transformSnapshot = (object) => object ? {
            position: {
                x: Number(object.position?.x) || 0,
                y: Number(object.position?.y) || 0,
                z: Number(object.position?.z) || 0
            },
            rotation: {
                x: Number(object.rotation?.x) || 0,
                y: Number(object.rotation?.y) || 0,
                z: Number(object.rotation?.z) || 0
            },
            scale: {
                x: Number.isFinite(Number(object.scale?.x)) ? Number(object.scale.x) : 1,
                y: Number.isFinite(Number(object.scale?.y)) ? Number(object.scale.y) : 1,
                z: Number.isFinite(Number(object.scale?.z)) ? Number(object.scale.z) : 1
            }
        } : null;
        const applyVector = (target, source, { positive = false } = {}) => {
            if (!target || !source || typeof source !== 'object') return;
            for (const axis of ['x', 'y', 'z']) {
                const numeric = Number(source[axis]);
                if (!Number.isFinite(numeric) || positive && numeric <= 0) continue;
                target[axis] = numeric;
            }
        };
        const readComponent = (componentId) => {
            if (!isCurrent()) return null;
            const target = manager.componentIndex.get(componentId);
            return target?.host === record.host ? cloneJSON(target.component, null) : null;
        };
        const api = Object.freeze({
            getObject(objectId = record.host.target.id) {
                if (!isCurrent()) return null;
                if (record.host.target.kind !== 'object') return null;
                const object = String(objectId) === String(record.host.target.id)
                    ? record.host.object
                    : manager.grid.modules.get('core.entities')?.api?.get?.(String(objectId));
                if (!object) return null;
                const transform = transformSnapshot(object);
                return cloneJSON({
                    id: object.id,
                    displayLabel: typeof object.data?.displayLabel === 'string'
                        ? object.data.displayLabel.trim().slice(0, 128)
                        : '',
                    name: object.data?.name || '',
                    metadata: object.data?.metadata || {},
                    ...transform
                }, null);
            },
            getPlayerPose() {
                if (!isCurrent()) return null;
                return cloneJSON(manager.grid.modules.get('core.scene')?.api?.getPlayerPose?.(), null);
            },
            getSharedTimeSeconds() {
                if (!isCurrent()) return null;
                const shared = manager.module?.api?.getSharedPresentationTime?.({
                    layerId: record.host.layerId,
                    entityId: record.host.object?.id,
                    target: record.host.target
                });
                return shared?.synchronized === true
                    && Number.isFinite(Number(shared.time))
                    ? Number(shared.time)
                    : null;
            },
            setObjectTransform(patch = {}) {
                if (!isCurrent() || record.host.target.kind !== 'object') return false;
                const object = record.host.object;
                if (!object?.position || !object?.rotation || !object?.scale) return false;
                const bindings = manager.animationBindings;
                if (!bindings) return false;
                const next = new Map(presentationContributions);
                for (const channel of ['position', 'rotation', 'scale']) {
                    for (const axis of ['x', 'y', 'z']) {
                        const value = Number(patch?.[channel]?.[axis]);
                        if (!Number.isFinite(value) || channel === 'scale' && value <= 0) continue;
                        next.set(`${channel}.${axis}`, {
                            binding: {
                                target: { kind: 'object', scope: 'self', state: 'resolved', objectId: 'self' },
                                path: ['transform', channel, axis], valueType: 'number'
                            },
                            valueType: 'number', value, weight: 1, blend: 'override', priority: 0
                        });
                    }
                }
                if (!next.size) return true;
                // All Behavior writers share the animation manager's authored
                // base and latest applied pose. One writer must never mistake
                // another writer's sample for an editor change during a save.
                bindings.reconcilePersistenceTransform();
                const options = { sourceTarget: record.host.target };
                const result = bindings.applyAnimationContributions(
                    presentationOwner, [...next.values()], options);
                if (result.applied !== next.size) {
                    // A conflicting binding or exhausted budget must not leave
                    // a partially applied presentation patch behind.
                    if (presentationContributions.size) {
                        bindings.applyAnimationContributions(
                            presentationOwner, [...presentationContributions.values()], options);
                    } else {
                        bindings.clearAnimationContributions(presentationOwner);
                    }
                    return false;
                }
                presentationContributions = next;
                return true;
            },
            releaseObjectTransform({ restore = true } = {}) {
                if (!presentationContributions.size) return false;
                const object = record.host.object;
                const bindings = manager.animationBindings;
                if (!bindings) return false;
                bindings.reconcilePersistenceTransform();
                const displayed = !restore ? transformSnapshot(object) : null;
                const released = bindings.clearAnimationContributions(presentationOwner);
                presentationContributions.clear();
                // Preserve the trusted API's explicit no-restore mode only
                // after the final owner releases; remaining owners keep their
                // own sampled pose rather than inheriting this writer's pose.
                if (displayed && getEntityPersistenceTransform(object) === object) {
                    applyVector(object.position, displayed.position);
                    applyVector(object.rotation, displayed.rotation);
                    applyVector(object.scale, displayed.scale, { positive: true });
                    if (object.mesh) {
                        object.mesh.position?.copy?.(object.position);
                        object.mesh.rotation?.copy?.(object.rotation);
                        object.mesh.scale?.copy?.(object.scale);
                    }
                }
                return released;
            },
            getComponents() {
                if (!isCurrent()) return [];
                return cloneJSON(record.host.components, []);
            },
            getComponent: readComponent,
            invoke(componentId, action, args = {}) {
                if (!isCurrent()) return false;
                const target = manager.componentIndex.get(componentId);
                if (target?.host !== record.host) return false;
                return manager.invokeComponentAction(componentId, action, cloneJSON(args, {}), {
                    behaviorComponentId: record.component.id
                });
            },
            setProperty(componentId, property, value) {
                if (!isCurrent()) return false;
                const targetRecord = manager.componentIndex.get(componentId);
                if (!targetRecord || targetRecord.host !== record.host) return false;
                return manager.module.api.setComponentProperty(
                    record.host.target, componentId, property, cloneJSON(value, value));
            },
            emit(name, payload = null, objectId = record.host.target.id) {
                if (!isCurrent()) return false;
                const target = isObject(objectId) && objectId.kind
                    ? objectId
                    : record.host.target.kind === 'space' && objectId === record.host.target.id
                        ? record.host.target
                        : { kind: 'object', id: objectId };
                return manager.emitMessage(target, name, cloneJSON(payload, null), {
                    objectId: record.host.target.id,
                    componentId: record.component.id
                });
            },
            get properties() {
                if (!isCurrent()) return {};
                return cloneJSON(record.component.properties?.properties, {});
            },
            runtimeState,
            get persistentState() {
                if (!isCurrent()) return {};
                return cloneJSON(record.component.properties?.persistentState, {});
            },
            setPersistentState(nextState) {
                if (!isCurrent()) return false;
                return manager.module.api.setComponentProperty(
                    record.host.target,
                    record.component.id,
                    'persistentState',
                    cloneJSON(nextState, {})
                );
            }
        });
        BEHAVIOR_PRESENTATION_CHECKPOINTS.set(api, () => {
            const previous = new Map(presentationContributions);
            const restore = manager.animationBindings?.checkpointAnimationContributions(presentationOwner);
            return () => {
                if (!isCurrent() || record.runtime?.api !== api) {
                    api.releaseObjectTransform();
                    return;
                }
                restore?.();
                presentationContributions = previous;
            };
        });
        return api;
    }

    async executeCreatorCommands(record, rawCommands, metadata = {}) {
        if (record?.destroyed || record?.component?.type !== 'behavior'
            || record.host?.records?.get?.(record.component.id) !== record) {
            throw new Error('Creator behavior runtime was replaced');
        }
        const commands = cloneJSON(rawCommands, null);
        if (!Array.isArray(commands)) throw new Error('Creator commands must be a cloneable list');
        const componentUpdates = new Map();
        const transient = [];
        const presentation = [];
        let objectPatch = null;
        const protectedBehaviorFields = new Set([
            'runtimeVersion', 'behaviorType', 'scriptAsset', 'visualGraph',
            'grants', 'quotas', 'creatorState'
        ]);
        const vectorPatch = (value, label, { positive = false, strict = false } = {}) => {
            if (!isObject(value) || Array.isArray(value)) throw new Error(`${label} must be an object`);
            const result = {};
            for (const axis of ['x', 'y', 'z']) {
                if (value[axis] === undefined) continue;
                const numeric = Number(value[axis]);
                if (strict && typeof value[axis] !== 'number' || !Number.isFinite(numeric) || positive && numeric <= 0) {
                    throw new Error(`${label}.${axis} must be ${positive ? 'positive and ' : ''}finite`);
                }
                result[axis] = numeric;
            }
            return result;
        };
        const addUpdate = (componentId, property, value, { internal = false } = {}) => {
            const targetRecord = this.componentIndex.get(String(componentId));
            if (!targetRecord || targetRecord.host !== record.host) {
                throw new Error(`Creator component '${componentId || 'unknown'}' is outside this host`);
            }
            if (!targetRecord.definition?.propertySchema?.[property]) {
                throw new Error(`Creator component property '${property || 'unknown'}' is unavailable`);
            }
            if (!internal && targetRecord.component?.type === 'behavior'
                && protectedBehaviorFields.has(property)) {
                throw new Error(
                    `Creator code cannot change Behavior authority field '${property}'`
                );
            }
            const updates = componentUpdates.get(targetRecord.component.id) || {};
            updates[property] = cloneJSON(value, value);
            componentUpdates.set(targetRecord.component.id, updates);
        };

        for (const command of commands) {
            if (!command || typeof command !== 'object' || Array.isArray(command)) {
                throw new Error('Creator command must be an object');
            }
            if (command.type === 'present-transform' || command.type === 'release-transform') {
                if (!record.component.properties?.grants?.includes('commands.presentation')) {
                    throw new Error('Creator presentation command is not granted');
                }
                if (record.host.target.kind !== 'object') {
                    throw new Error('Creator presentation commands require an object host');
                }
                if (command.type === 'release-transform') {
                    presentation.push({ type: command.type });
                    continue;
                }
                if (!isObject(command.patch) || Array.isArray(command.patch)) {
                    throw new Error('Creator presentation patch must be an object');
                }
                const unsupported = Object.keys(command.patch)
                    .filter((key) => !['position', 'rotation', 'scale'].includes(key));
                if (unsupported.length) throw new Error(
                    `Unsupported creator presentation field '${unsupported[0]}'`);
                const patch = {};
                for (const channel of ['position', 'rotation', 'scale']) {
                    if (command.patch[channel] !== undefined) {
                        patch[channel] = vectorPatch(command.patch[channel], channel,
                            { positive: channel === 'scale', strict: true });
                    }
                }
                presentation.push({ type: command.type, patch });
            } else if (command.type === 'transform') {
                if (record.host.target.kind !== 'object') {
                    throw new Error('Creator transform commands require an object host');
                }
                if (!isObject(command.patch) || Array.isArray(command.patch)) {
                    throw new Error('Creator transform patch must be an object');
                }
                const unsupported = Object.keys(command.patch)
                    .filter((key) => !['position', 'rotation', 'scale'].includes(key));
                if (unsupported.length) throw new Error(
                    `Unsupported creator transform field '${unsupported[0]}'`);
                objectPatch ||= {};
                if (command.patch.position !== undefined) {
                    objectPatch.position = {
                        ...(objectPatch.position || {}),
                        ...vectorPatch(command.patch.position, 'position')
                    };
                }
                if (command.patch.rotation !== undefined) {
                    objectPatch.rotation = {
                        ...(objectPatch.rotation || {}),
                        ...vectorPatch(command.patch.rotation, 'rotation')
                    };
                }
                if (command.patch.scale !== undefined) {
                    objectPatch.scale = {
                        ...(objectPatch.scale || {}),
                        ...vectorPatch(command.patch.scale, 'scale', { positive: true })
                    };
                }
            } else if (command.type === 'set-component-property') {
                if (typeof command.property !== 'string' || !command.property) {
                    throw new Error('Creator component command requires a property');
                }
                addUpdate(command.componentId, command.property, command.value);
            } else if (command.type === 'storage-replace') {
                addUpdate(record.component.id, 'creatorState', command.state, { internal: true });
            } else if (command.type === 'invoke') {
                const targetRecord = this.componentIndex.get(String(command.componentId));
                if (!targetRecord || targetRecord.host !== record.host) {
                    throw new Error('Creator actions are restricted to components on this host');
                }
                transient.push(command);
            } else if (command.type === 'emit') {
                const target = command.target;
                const self = record.host.target;
                if (target !== null && target !== undefined && target !== 'self'
                    && !(isObject(target) && String(target.id) === String(self.id)
                        && String(target.kind || self.kind) === self.kind)
                    && String(target) !== String(self.id)) {
                    throw new Error('Creator messages are restricted to their own host');
                }
                transient.push(command);
            } else {
                throw new Error(`Unsupported creator command '${command.type || 'unknown'}'`);
            }
        }

        // Viewer-local presentation has no authored transaction or authority
        // side effect. Authored writes and actions retain their existing gate.
        const hasAuthoredCommands = objectPatch || componentUpdates.size || transient.length;
        if (hasAuthoredCommands && !this.module?._resolveMutableTarget?.(record.host.target)) {
            throw new Error('Creator command permission was denied');
        }
        const presentationAPI = presentation.length ? record.runtime?.api : null;
        if (presentation.length && (typeof presentationAPI?.setObjectTransform !== 'function'
            || typeof presentationAPI?.releaseObjectTransform !== 'function')) {
            throw new Error('Creator presentation runtime is unavailable');
        }
        if (objectPatch && componentUpdates.size === 0) {
            // The Tier 8 coordinator requires an authored component operation.
            // Reasserting the unchanged creator state anchors an object-only
            // patch without rebuilding the runtime or inventing a second write path.
            addUpdate(
                record.component.id,
                'creatorState',
                cloneJSON(record.component.properties?.creatorState, {}),
                { internal: true }
            );
        }
        const operations = [...componentUpdates].map(([componentId, updates]) => ({
            op: 'set-properties', componentId, updates
        }));
        const assertPresentationCurrent = () => {
            if (record.destroyed || record.host?.records?.get?.(record.component.id) !== record
                || record.runtime?.api !== presentationAPI) {
                throw new Error('Creator behavior runtime was replaced');
            }
        };
        let rollbackPresentation = null;
        const applyPresentation = () => {
            if (!presentation.length) return;
            assertPresentationCurrent();
            const checkpoint = BEHAVIOR_PRESENTATION_CHECKPOINTS.get(presentationAPI);
            if (!checkpoint) throw new Error('Creator presentation runtime is unavailable');
            rollbackPresentation = checkpoint();
            try {
                for (const command of presentation) {
                    // Release our overlay while the editor controls the gizmo.
                    if (command.type === 'release-transform' || record.host.object?._suspendAmbientMotion) {
                        presentationAPI.releaseObjectTransform();
                    } else if (presentationAPI.setObjectTransform(command.patch) !== true) {
                        throw new Error('Creator presentation transform was rejected');
                    }
                }
            } catch (error) {
                rollbackPresentation();
                rollbackPresentation = null;
                throw error;
            }
        };
        try {
            if (operations.length) {
                await this.module.transactions.execute(record.host.target, operations, {
                    ...(objectPatch ? { objectPatch } : {}),
                    signal: record.lifecycleController?.signal || null,
                    // Reconciliation may introduce a new animation conflict.
                    // Apply the complete reversible batch before durable writes.
                    ...(presentation.length ? { beforeCommit: applyPresentation } : {})
                });
            } else {
                applyPresentation();
            }
            for (const command of transient) {
                if (command.type === 'invoke') {
                    const result = await this.invokeComponentAction(
                        String(command.componentId),
                        String(command.action || ''),
                        cloneJSON(command.args, {}),
                        {
                            behaviorComponentId: record.component.id,
                            creatorRuntime: true,
                            event: cloneJSON(metadata, {})
                        }
                    );
                    if (result === false) throw new Error(
                        `Creator action '${command.action || 'unknown'}' was rejected`);
                } else {
                    const name = typeof command.name === 'string' ? command.name.trim() : '';
                    if (!name) throw new Error('Creator message name cannot be empty');
                    this.emitMessage(record.host.target, name, cloneJSON(command.payload, null), {
                        objectId: record.host.target.id,
                        componentId: record.component.id,
                        creatorRuntime: true
                    }, metadata?.payload?._messageTrace);
                }
            }
            if (presentation.length) assertPresentationCurrent();
        } catch (error) {
            rollbackPresentation?.();
            throw error;
        }
        return true;
    }

    async executeCreatorQuery(record, rawName, rawOptions = {}) {
        if (record?.destroyed || record?.component?.type !== 'behavior'
            || record.host?.records?.get?.(record.component.id) !== record) {
            throw new Error('Creator behavior runtime was replaced');
        }
        const name = String(rawName || '');
        const options = cloneJSON(rawOptions, {});
        const transform = (object) => object ? {
            position: {
                x: Number(object.position?.x) || 0,
                y: Number(object.position?.y) || 0,
                z: Number(object.position?.z) || 0
            },
            rotation: {
                x: Number(object.rotation?.x) || 0,
                y: Number(object.rotation?.y) || 0,
                z: Number(object.rotation?.z) || 0
            },
            scale: {
                x: Number.isFinite(Number(object.scale?.x)) ? Number(object.scale.x) : 1,
                y: Number.isFinite(Number(object.scale?.y)) ? Number(object.scale.y) : 1,
                z: Number.isFinite(Number(object.scale?.z)) ? Number(object.scale.z) : 1
            }
        } : null;
        if (name === 'object' || name === 'objectByLabel') {
            if (name === 'object' && record.host.target.kind !== 'object') return null;
            const spaces = this.grid.modules.get('core.spaces')?.api;
            const activeLayer = spaces?.getActiveLayer?.() ?? 0;
            const queryLayer = Number.isSafeInteger(Number(record.host?.layerId))
                ? Number(record.host.layerId)
                : Number(activeLayer);
            const visibleIds = queryLayer === Number(activeLayer)
                ? spaces?.getActiveEntityIds?.()
                : spaces?.getLoadedEntityIds?.();
            const entities = this.grid.modules.get('core.entities')?.api;
            const canView = (object) => {
                if (!object) return false;
                if (visibleIds instanceof Set && !visibleIds.has(String(object.id))) return false;
                if (spaces?.getEntityLayerId
                    && Number(spaces.getEntityLayerId(object.id)) !== queryLayer) return false;
                return this.grid.modules.get('core.permissions')?.api?.can?.('entity:view', {
                    layerId: queryLayer,
                    targetOwnerId: object.data?.owner || null
                }) === true;
            };
            let object = null;
            if (name === 'objectByLabel') {
                const label = typeof options?.label === 'string'
                    ? options.label.trim().slice(0, 128)
                    : '';
                if (!label) throw new Error('Creator object label cannot be empty');
                const folded = label.toLocaleLowerCase();
                const matches = Array.from(entities?.getAll?.() || []).filter((candidate) =>
                    canView(candidate)
                    && typeof candidate.data?.displayLabel === 'string'
                    && candidate.data.displayLabel.trim().slice(0, 128)
                        .toLocaleLowerCase() === folded
                );
                if (matches.length > 1) {
                    const scope = queryLayer === Number(activeLayer) ? 'active' : 'layer';
                    throw new Error(
                        `Creator object label '${label}' is ambiguous (${matches.length} ${scope} objects)`
                    );
                }
                [object] = matches;
            } else {
                const objectId = options?.id === null || options?.id === undefined
                    ? record.host.target.id : String(options.id);
                object = entities?.get?.(objectId);
            }
            if (!canView(object)) return null;
            return cloneJSON({
                id: object.id,
                displayLabel: typeof object.data?.displayLabel === 'string'
                    ? object.data.displayLabel.trim().slice(0, 128)
                    : '',
                name: String(object.data?.name || ''),
                ...transform(object)
            }, null);
        }
        if (name === 'components') {
            return record.host.components.map((component) => ({
                id: component.id,
                type: component.type,
                version: component.version,
                enabled: component.enabled !== false
            }));
        }
        if (name === 'player') {
            return cloneJSON(this.grid.modules.get('core.scene')?.api?.getPlayerPose?.(), null);
        }
        const physicsQueries = new Set([
            'raycast', 'segmentCast', 'sphereCast', 'capsuleCast', 'boxCast',
            'overlapSphere', 'overlapCapsule', 'overlapBox'
        ]);
        if (physicsQueries.has(name)) {
            const query = this.grid.modules.get('core.physics')?.api?.[name];
            if (typeof query !== 'function') throw new Error('Spatial query service is unavailable');
            return cloneJSON(query(options, []), []);
        }
        throw new Error(`Unsupported creator query '${name || 'unknown'}'`);
    }

    // A wall repeated hundreds of times should issue one concurrent storage
    // lookup. Never cache a miss or a file-backed Blob beyond the live read.
    _readComponentAsset(files, asset) {
        const { hash, mimeType } = asset;
        const current = this.pendingAssetReads.get(hash);
        if (current && current.files === files && current.mimeType === mimeType) return current.read;
        const read = Promise.resolve(files.api.ensureBlob(null, asset)).finally(() => {
            if (this.pendingAssetReads.get(hash)?.read === read) this.pendingAssetReads.delete(hash);
        });
        this.pendingAssetReads.set(hash, { files, mimeType, read });
        return read;
    }

    async resolveAsset(record, asset, property = 'asset', { request = true } = {}) {
        if (!isObject(asset) || !/^[a-f0-9]{64}$/i.test(asset.hash || '')) {
            throw new Error('Choose a valid asset');
        }
        const files = this.grid.modules.get('core.files');
        if (!files?.api?.ensureBlob) throw new Error('File storage is unavailable');
        const generation = record.generation;
        const assertCurrent = () => {
            const componentId = record.component?.id;
            if (this._destroyed || record.destroyed || record.generation !== generation
                || record.host?.records?.get(componentId) !== record) {
                const error = new Error('Component runtime was replaced');
                error.code = 'COMPONENT_RUNTIME_REPLACED';
                throw error;
            }
        };
        assertCurrent();
        // A per-record scope prevents a late resolution from colliding with a
        // same-ID object/component attachment recreated after undo, restore,
        // or hot reload. Generations still distinguish runtime rebuilds within
        // one attachment record.
        record.assetReferenceScope ||= createStableId('component-runtime');
        record.assetReferenceSequence = (record.assetReferenceSequence || 0) + 1;
        const propertySegment = encodeURIComponent(String(property));
        const referenceId =
            `component:${record.assetReferenceScope}:${record.host.key}:` +
            `${record.component.id}:${propertySegment}:` +
            `${record.generation}:${record.assetReferenceSequence}`;
        if (!(record.assetReferenceIds instanceof Set)) record.assetReferenceIds = new Set();
        record.assetReferenceIds.add(referenceId);
        try {
            files.api.registerAssetReference?.(referenceId, asset);
            let blob = await this._readComponentAsset(files, asset);
            assertCurrent();
            if (!blob && request && asset.owner && files.api.requestTransfer) {
                await files.api.requestTransfer(referenceId, asset.owner, { automatic: true });
                assertCurrent();
                blob = await this._readComponentAsset(files, asset);
                assertCurrent();
            }
            if (!blob) {
                const error = new Error(
                    `Asset '${asset.name || asset.hash.slice(0, 8)}' is not available locally`
                );
                error.code = 'ASSET_UNAVAILABLE';
                error.assetHash = asset.hash;
                throw error;
            }
            return { blob, referenceId };
        } catch (error) {
            this._releaseAssetReference(record, referenceId);
            throw error;
        }
    }

    _releaseAssetReference(record, referenceId) {
        if (!referenceId || !(record.assetReferenceIds instanceof Set)
            || !record.assetReferenceIds.has(referenceId)) return false;
        record.assetReferenceIds.delete(referenceId);
        try {
            this.grid.modules.get('core.files')?.api?.unregisterAssetReference?.(referenceId);
        } catch (error) {
            console.warn(`[Components] Failed to release asset reference '${referenceId}':`, error);
        }
        return true;
    }

    _unregisterAssetReferences(record) {
        if (!(record.assetReferenceIds instanceof Set) || !record.assetReferenceIds.size) return;
        for (const referenceId of [...record.assetReferenceIds]) {
            this._releaseAssetReference(record, referenceId);
        }
    }

    refreshAssets(hash = null) {
        if (hash) this.pendingAssetReads.delete(hash);
        else this.pendingAssetReads.clear();
        for (const host of this.hosts.values()) {
            for (const record of [...host.records.values()]) {
                if (!record.definition || record.component.enabled === false) continue;
                const matches = componentAssetEntries(record.component, record.definition, this.registry)
                    .some(({ asset }) => !hash || asset.hash === hash);
                if (!matches) continue;
                const prepared = this.registry.prepare(record.component, host.target.kind);
                if (!prepared.known || prepared.errors.length) continue;
                record.component = prepared.component;
                record.definition = prepared.definition;
                this._destroyRuntime(record);
                this._createRuntime(record);
            }
        }
    }

    refreshTypes(types, matches = null) {
        const requested = new Set(Array.isArray(types) ? types : [types]);
        for (const host of this.hosts.values()) {
            for (const record of [...host.records.values()]) {
                if (!requested.has(record.component.type) || (matches && !matches(record.component))) continue;
                this._destroyRuntime(record);
                if (record.component.enabled === false) {
                    record.status = { state: 'disabled', message: '' };
                } else {
                    const prepared = this.registry.prepare(record.component, host.target.kind);
                    if (!prepared.known || prepared.errors.length) continue;
                    record.component = prepared.component;
                    record.definition = prepared.definition;
                    this._createRuntime(record);
                }
            }
        }
    }

    suspendTypes(types, message = 'Dependency is reloading') {
        const requested = new Set(Array.isArray(types) ? types : [types]);
        for (const host of this.hosts.values()) {
            for (const record of [...host.records.values()]) {
                if (!requested.has(record.component.type)) continue;
                if (!record.runtime) continue;
                this._destroyRuntime(record);
                record.status = { state: 'loading', message };
            }
        }
    }

    refreshBehaviorTypes(behaviorTypes, { suspend = false, message = '' } = {}) {
        const requested = new Set(Array.isArray(behaviorTypes) ? behaviorTypes : [behaviorTypes]);
        for (const host of this.hosts.values()) {
            for (const record of [...host.records.values()]) {
                if (record.component.type !== 'behavior' ||
                    !requested.has(record.component.properties?.behaviorType)) continue;
                this._destroyRuntime(record);
                if (suspend) {
                    record.status = { state: 'loading', message: message || 'Behavior is reloading' };
                    continue;
                }
                if (record.component.enabled === false) {
                    record.status = { state: 'disabled', message: '' };
                    continue;
                }
                const prepared = this.registry.prepare(record.component, host.target.kind);
                if (!prepared.known || prepared.errors.length) continue;
                record.component = prepared.component;
                record.definition = prepared.definition;
                this._createRuntime(record);
            }
        }
    }

    detachSpaces() {
        for (const key of [...this.hosts.keys()]) {
            if (key.startsWith('space:')) this._detachHost(key);
        }
    }

    syncActiveObjects() {
        return this.syncLoadedObjects();
    }

    syncLoadedObjects() {
        if (this._destroyed) return;
        const loadedIds = this._loadedEntityIds();
        if (!(loadedIds instanceof Set)) return;
        for (const key of [...this.hosts.keys()]) {
            if (key.startsWith('object:') && !loadedIds.has(key.slice('object:'.length))) {
                this._detachHost(key);
            }
        }
        const entities = this.grid.modules.get('core.entities');
        for (const id of loadedIds) {
            const object = entities?.api?.get?.(id);
            if (object) this.attachObject(object, { loadedIds });
        }
    }

    collectAssetReferences({ activeOnly = false } = {}) {
        const references = [];
        const activeIds = activeOnly
            ? this.grid.modules.get('core.spaces')?.api?.getActiveEntityIds?.()
            : null;
        for (const host of this.hosts.values()) {
            if (host.target.kind === 'object' && activeIds instanceof Set && !activeIds.has(host.target.id)) {
                continue;
            }
            for (const component of host.components || []) {
                if (!isObject(component)) continue;
                const definition = this.registry.get(component.type);
                const assets = definition
                    ? componentAssetEntries(component, definition, this.registry)
                    : collectHashObjects(component.properties);
                for (const { property, asset } of assets) {
                    const propertySegment = encodeURIComponent(String(property));
                    const referenceId = `component:${host.key}:${component.id || component.type}:${propertySegment}`;
                    references.push({
                        ...cloneJSON(asset, {}),
                        id: referenceId,
                        referenceId
                    });
                }
            }
        }
        return references;
    }

    destroy() {
        this._destroyed = true;
        for (const key of [...this.hosts.keys()]) this._detachHost(key);
        this.componentIndex.clear();
        this.updating.clear();
        this.pendingAssetReads.clear();
        this.activeMessages.clear();
        this.scheduler?.destroy?.();
        this.scheduler = null;
        this.animationBindings?.destroy?.();
        this.animationBindings = null;
        this.replication = null;
    }
}
