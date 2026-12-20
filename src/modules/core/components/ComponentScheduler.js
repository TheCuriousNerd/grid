// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
/**
 * Shared lifecycle scheduler for component runtimes.
 *
 * The scheduler deliberately has no dependency on ComponentRuntimeManager. A
 * manager can register one or more named tasks for each runtime, then drive one
 * scheduler frame from the engine's frame boundary. This keeps the clock,
 * ordering, sleep, budget, and profiling contracts independently testable.
 */

export const COMPONENT_PHASES = Object.freeze([
    'fixed',
    'update',
    'late-transform',
    'rig-pose',
    'pre-render',
    'render-adjacent',
    'events'
]);

// Core structural transforms must reach the renderer even when ordinary
// component work has consumed the shared CPU budget. Keep this as a private
// scheduler capability instead of a string option that installed component
// definitions could request for themselves.
export const REQUIRED_COMPONENT_CPU = Symbol('required-component-cpu');

const PHASE_INDEX = new Map(COMPONENT_PHASES.map((phase, index) => [phase, index]));
const UNLIMITED = Number.POSITIVE_INFINITY;

export const DEFAULT_COMPONENT_BUDGETS = Object.freeze({
    instance: Object.freeze({ cpuMs: 4, gpu: 10_000, events: 64, queue: 128 }),
    type: Object.freeze({ cpuMs: 8, gpu: 50_000, events: 256, queue: 512 }),
    space: Object.freeze({ cpuMs: 12, gpu: 100_000, events: 512, queue: 1_024 }),
    global: Object.freeze({ cpuMs: 16, gpu: 200_000, events: 1_024, queue: 2_048 }),
    disableAfter: 3,
    throttleFrames: 1,
    // A strike means "this task overran its own budget again", so it has to
    // expire. Without a decay the counter only ever climbs and a component
    // that misbehaved twice an hour ago dies on its next bad frame.
    strikeDecayFrames: 600,
    // A task disabled for its own overspend is on probation, not executed:
    // re-admit it later so a scene that gets lighter brings it back by itself.
    probationFrames: 300,
    maxProbations: 4,
    maxProbationsPerFrame: 4,
    // Share of the shared pools the fixed catch-up steps may claim. A load
    // hitch runs several fixed steps in one frame; without this they can spend
    // the whole frame's allowance before `update` is ever offered any.
    fixedPhaseShare: 0.5
});

function finite(value, fallback, minimum = -UNLIMITED) {
    const number = Number(value);
    return Number.isFinite(number) && number >= minimum ? number : fallback;
}

function nonNegative(value, fallback = 0) {
    return finite(value, fallback, 0);
}

function positiveInteger(value, fallback) {
    const number = Number(value);
    return Number.isSafeInteger(number) && number > 0 ? number : fallback;
}

function clone(value, fallback = null) {
    if (value === undefined) return fallback;
    try {
        if (typeof globalThis.structuredClone === 'function') {
            return globalThis.structuredClone(value);
        }
        return JSON.parse(JSON.stringify(value));
    } catch {
        try {
            return JSON.parse(JSON.stringify(value));
        } catch {
            return fallback;
        }
    }
}

function stringList(value) {
    const values = Array.isArray(value) ? value : value == null ? [] : [value];
    return [...new Set(values
        .filter((entry) => typeof entry === 'string' && entry.trim())
        .map((entry) => entry.trim()))];
}

function codeUnitCompare(a, b) {
    if (a === b) return 0;
    return a < b ? -1 : 1;
}

function stableCompare(a, b) {
    return codeUnitCompare(a.stableKey, b.stableKey) || codeUnitCompare(a.id, b.id);
}

function emptyUsage() {
    return { cpuMs: 0, gpu: 0, events: 0 };
}

function normalizeLimit(source = {}, fallback = {}) {
    const result = {};
    for (const key of ['cpuMs', 'gpu', 'events', 'queue']) {
        const raw = source?.[key];
        const inherited = fallback?.[key];
        result[key] = raw === UNLIMITED
            ? UNLIMITED
            : nonNegative(raw, inherited === undefined ? UNLIMITED : inherited);
    }
    return result;
}

function share(value, fallback) {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 && number <= 1 ? number : fallback;
}

function normalizeBudgets(options = {}) {
    const source = options.budgets || options;
    return {
        instance: normalizeLimit(source.instance, DEFAULT_COMPONENT_BUDGETS.instance),
        type: normalizeLimit(source.type, DEFAULT_COMPONENT_BUDGETS.type),
        space: normalizeLimit(source.space, DEFAULT_COMPONENT_BUDGETS.space),
        global: normalizeLimit(source.global, DEFAULT_COMPONENT_BUDGETS.global),
        disableAfter: positiveInteger(source.disableAfter, DEFAULT_COMPONENT_BUDGETS.disableAfter),
        throttleFrames: positiveInteger(
            source.throttleFrames,
            DEFAULT_COMPONENT_BUDGETS.throttleFrames
        ),
        strikeDecayFrames: positiveInteger(
            source.strikeDecayFrames,
            DEFAULT_COMPONENT_BUDGETS.strikeDecayFrames
        ),
        probationFrames: positiveInteger(
            source.probationFrames,
            DEFAULT_COMPONENT_BUDGETS.probationFrames
        ),
        maxProbations: positiveInteger(
            source.maxProbations,
            DEFAULT_COMPONENT_BUDGETS.maxProbations
        ),
        maxProbationsPerFrame: positiveInteger(
            source.maxProbationsPerFrame,
            DEFAULT_COMPONENT_BUDGETS.maxProbationsPerFrame
        ),
        fixedPhaseShare: share(
            source.fixedPhaseShare,
            DEFAULT_COMPONENT_BUDGETS.fixedPhaseShare
        )
    };
}

/** Stable per-task jitter so a whole layer does not leave probation together. */
function taskJitter(id, span) {
    let hash = 0;
    for (let index = 0; index < id.length; index++) {
        hash = (hash * 31 + id.charCodeAt(index)) | 0;
    }
    return Math.abs(hash) % Math.max(1, span);
}

function defaultNow() {
    return globalThis.performance?.now?.() ?? Date.now();
}

export class ComponentScheduleCycleError extends Error {
    constructor(phase, cycle) {
        const path = cycle.join(' -> ');
        super(`Component schedule cycle in '${phase}': ${path}`);
        this.name = 'ComponentScheduleCycleError';
        this.code = 'COMPONENT_SCHEDULE_CYCLE';
        this.phase = phase;
        this.cycle = [...cycle];
    }
}

export class ComponentScheduleDependencyError extends Error {
    constructor(message, details = {}) {
        super(message);
        this.name = 'ComponentScheduleDependencyError';
        this.code = 'COMPONENT_SCHEDULE_DEPENDENCY';
        Object.assign(this, details);
    }
}

/**
 * @typedef {object} ComponentScheduledTask
 * @property {string} id globally stable task id
 * @property {string} instanceId stable component id
 * @property {string} type component type
 * @property {string} spaceId active space/layer identity
 * @property {string} phase one of COMPONENT_PHASES
 * @property {Function} run synchronous frame/event entrypoint
 * @property {boolean} [allowOverlap] permit another invocation while an async result is pending
 */

export class ComponentScheduler {
    constructor(options = {}) {
        this.fixedStep = finite(options.fixedStep, 1 / 60, Number.EPSILON);
        this.maxCatchUpSteps = positiveInteger(options.maxCatchUpSteps, 5);
        this.maxFrameDelta = finite(options.maxFrameDelta, 0.25, Number.EPSILON);
        this.timeScale = nonNegative(options.timeScale, 1);
        this.paused = options.paused === true;
        this.now = typeof options.now === 'function' ? options.now : defaultNow;
        this.visibilityResolver = typeof options.visibilityResolver === 'function'
            ? options.visibilityResolver
            : null;
        this.distanceResolver = typeof options.distanceResolver === 'function'
            ? options.distanceResolver
            : null;
        this.budgets = normalizeBudgets(options);

        this.tasks = new Map();
        this.instanceTasks = new Map();
        this.instanceMetrics = new Map();
        this.compiled = new Map();
        // Phases whose compiled order carries dependency edges may not rotate.
        this.compiledEdges = new Map();
        // Where each unconstrained phase starts serving next frame, so a
        // saturated phase takes turns instead of always feeding the same prefix.
        this.phaseCursors = new Map();
        this._sharedLimitScale = 1;
        this._probationsThisFrame = 0;
        this._deferredThisFrame = 0;
        // Reverse index from a dependency reference to the tasks that declare
        // it. Registration uses it to decide whether a new task can change any
        // edge at all; a task nothing refers to only changes its own phase's
        // ordering, which is recompiled lazily at the next frame.
        this.refSources = new Map();
        this.frameId = 0;
        this.fixedTick = 0;
        this.accumulator = 0;
        this.realTime = 0;
        this.scaledTime = 0;
        this.totalDroppedTime = 0;
        this.pendingFrame = null;
        this.destroyed = false;
        this._resetFrameUsage();
        this.phaseProfiles = new Map(COMPONENT_PHASES.map((phase) => [phase, {
            phase,
            cpuMs: 0,
            lastCpuMs: 0,
            updateCount: 0,
            lastUpdateCount: 0,
            skippedCount: 0,
            lastSkippedCount: 0,
            errorCount: 0
        }]));
        this.lastFrame = this._makeFrameSnapshot({
            realDelta: 0,
            scaledDelta: 0,
            fixedSteps: 0,
            droppedTime: 0
        });
    }

    setPaused(paused, reason = 'manual') {
        this.paused = paused === true;
        this.pauseReason = this.paused ? String(reason || 'manual') : null;
        return this.paused;
    }

    setTimeScale(value) {
        const next = Number(value);
        if (!Number.isFinite(next) || next < 0) return false;
        this.timeScale = next;
        return true;
    }

    /**
     * Register one task. Missing dependency references are tolerated so a task
     * can be registered before an optional dependency; every graph mutation is
     * recompiled, and a newly completed cycle rejects the mutation atomically.
     */
    registerTask(options = {}) {
        return this._registerTaskBatch([options])[0];
    }

    /**
     * Convenience adapter for ComponentRuntimeManager records. A descriptor can
     * declare multiple phase tasks; without one, updateFrame is registered in
     * the update phase.
     */
    registerRuntime(record, descriptor = {}) {
        const runtime = descriptor.runtime || record?.runtime;
        const component = descriptor.component || record?.component || {};
        const host = descriptor.host || record?.host || {};
        const instanceId = String(descriptor.instanceId || component.id || '').trim();
        if (!instanceId) throw new Error('A scheduled runtime requires a stable component id');
        const type = String(descriptor.type || component.type || 'unknown');
        const spaceId = String(
            descriptor.spaceId
            ?? host.layerId
            ?? host.target?.id
            ?? 'active'
        );
        const declared = Array.isArray(descriptor.tasks) && descriptor.tasks.length
            ? descriptor.tasks
            : typeof runtime?.updateFrame === 'function'
                ? [{
                    id: 'update',
                    phase: descriptor.phase || 'update',
                    method: 'updateFrame',
                    continuous: descriptor.continuous ?? runtime.needsUpdate === true,
                    dirty: descriptor.dirty !== false
                }]
                : [];
        const taskOptions = [];
        for (let index = 0; index < declared.length; index++) {
            const entry = declared[index] || {};
            const method = entry.method || (entry.phase === 'events' ? 'handleEvent' : 'updateFrame');
            const run = typeof entry.run === 'function'
                ? entry.run
                : typeof runtime?.[method] === 'function'
                    ? (context) => entry.phase === 'events'
                        ? runtime[method](context.event?.type || context.eventName, context.event)
                        : runtime[method](
                            entry.legacyDelta === true
                                ? (context.paused ? 0 : context.realDelta * context.timeScale)
                                : context.delta,
                            context
                        )
                    : null;
            const localId = String(entry.id || entry.phase || index);
            if (!run) {
                throw new Error(
                    `Component schedule task '${instanceId}:${localId}' requires runtime method ` +
                    `'${method}' or a run function`
                );
            }
            taskOptions.push({
                ...entry,
                id: entry.taskId || `${instanceId}:${localId}`,
                instanceId,
                type,
                spaceId,
                run,
                replace: descriptor.replace === true || entry.replace === true
            });
        }
        const disposers = this._registerTaskBatch(taskOptions);
        let disposed = false;
        return Object.freeze({
            instanceId,
            dispose: () => {
                if (disposed) return false;
                disposed = true;
                let changed = false;
                for (const dispose of disposers.reverse()) changed = dispose() || changed;
                return changed;
            },
            markDirty: (reason) => this.markDirty(instanceId, reason),
            wake: (reason) => this.wake(instanceId, reason),
            sleep: (reason) => this.sleep(instanceId, reason),
            queueEvent: (event, options) => this.queueEvent(instanceId, event, options),
            reportMetrics: (metrics) => this.reportMetrics(instanceId, metrics)
        });
    }

    _registerTaskBatch(entries) {
        if (this.destroyed) throw new Error('Component scheduler is destroyed');
        const registrations = entries.map((options = {}) => ({
            options,
            task: this._normalizeTask(options)
        }));
        const ids = new Set();
        for (const { options, task } of registrations) {
            if (ids.has(task.id)) {
                throw new Error(`Component schedule task '${task.id}' is duplicated in one registration`);
            }
            ids.add(task.id);
            const existing = this.tasks.get(task.id);
            if (existing && options.replace !== true) {
                throw new Error(`Component schedule task '${task.id}' is already registered`);
            }
            if (existing && existing.owner !== task.owner) {
                throw new Error(
                    `Component schedule task '${task.id}' cannot replace a task owned by another owner`
                );
            }
            if (existing && existing.instanceId !== task.instanceId) {
                throw new Error(
                    `Component schedule task '${task.id}' cannot replace a task from another instance`
                );
            }
        }

        const { phases, mayChangeEdges } = this._registrationImpact(registrations);
        // A space load registers thousands of independent runtimes. Copying the
        // whole task graph per registration is what made that quadratic, so the
        // mutation is journalled and undone entry by entry instead.
        const journal = [];
        const createdMetrics = new Set();
        const previousCompiled = new Map();
        const replaced = new Map();
        for (const phase of phases) {
            if (this.compiled.has(phase)) {
                previousCompiled.set(phase, [this.compiled.get(phase), this.compiledEdges.get(phase)]);
            }
            this.compiled.delete(phase);
            this.compiledEdges.delete(phase);
        }

        try {
            for (const { task } of registrations) {
                const previous = this.tasks.get(task.id) || null;
                if (previous) {
                    replaced.set(task.id, previous);
                    this._removeInstanceTask(previous);
                    this._unindexTaskRefs(previous);
                }
                const hadMetrics = this.instanceMetrics.has(task.instanceId);
                this.tasks.set(task.id, task);
                this._addInstanceTask(task);
                this._indexTaskRefs(task);
                if (!hadMetrics) createdMetrics.add(task.instanceId);
                journal.push({ task, previous });
            }
            // Compile the affected phases only when this batch can actually
            // create an edge: an exact dependency can cross phase boundaries,
            // and contradictory edges need to fail atomically. A batch that
            // neither declares nor attracts a dependency cannot introduce a
            // cycle, so its phases recompile lazily at the next frame.
            if (mayChangeEdges) for (const phase of phases) this._compilePhase(phase);
        } catch (error) {
            for (const { task, previous } of journal.reverse()) {
                this._removeInstanceTask(task);
                this._unindexTaskRefs(task);
                this.tasks.delete(task.id);
                if (!previous) continue;
                this.tasks.set(previous.id, previous);
                this._addInstanceTask(previous);
                this._indexTaskRefs(previous);
            }
            for (const instanceId of createdMetrics) this.instanceMetrics.delete(instanceId);
            for (const phase of phases) {
                const restored = previousCompiled.get(phase);
                if (restored) {
                    this.compiled.set(phase, restored[0]);
                    this.compiledEdges.set(phase, restored[1]);
                } else {
                    this.compiled.delete(phase);
                    this.compiledEdges.delete(phase);
                }
            }
            for (const { task } of registrations) task.controller.abort('registration-rejected');
            throw error;
        }

        for (const previous of replaced.values()) {
            previous.controller.abort('replaced');
            previous.events.length = 0;
        }
        // Only an instance touched by this batch can have lost its last task,
        // and a replacement is required to keep its instance, so this is a
        // guard rather than a sweep over every registered instance.
        for (const { task } of registrations) {
            if (!this.instanceTasks.has(task.instanceId)) {
                this.instanceMetrics.delete(task.instanceId);
            }
        }
        return registrations.map(({ task }) => {
            const token = task.token;
            return () => this.unregisterTask(task.id, token);
        });
    }

    unregisterTask(taskId, token = undefined) {
        const task = this.tasks.get(taskId);
        if (!task || token !== undefined && token !== task.token) return false;
        this.tasks.delete(taskId);
        this._removeInstanceTask(task);
        this._unindexTaskRefs(task);
        task.controller.abort('unregistered');
        task.events.length = 0;
        // Edges never cross phases, so removing a task can only reorder its own
        // phase. Removal also cannot complete a cycle or invalidate a
        // cross-phase reference, so no phase needs recompiling here.
        this.compiled.delete(task.phase);
        this.compiledEdges.delete(task.phase);
        if (!this.instanceTasks.has(task.instanceId)) this.instanceMetrics.delete(task.instanceId);
        return true;
    }

    unregisterRegistration(taskId, owner, registrationId) {
        const task = this.tasks.get(String(taskId));
        if (!task || task.owner !== owner || task.registrationId !== registrationId) return false;
        return this.unregisterTask(task.id, task.token);
    }

    unregisterInstance(instanceId) {
        const ids = [...(this.instanceTasks.get(String(instanceId)) || [])];
        let changed = false;
        for (const id of ids) changed = this.unregisterTask(id) || changed;
        return changed;
    }

    unregisterOwner(owner) {
        if (owner === null || owner === undefined) return false;
        const ids = [...this.tasks.values()]
            .filter((task) => task.owner === owner)
            .map((task) => task.id);
        let changed = false;
        for (const id of ids) changed = this.unregisterTask(id) || changed;
        return changed;
    }

    exportOwnedTasks() {
        return [...this.tasks.values()]
            .filter((task) => task.owner !== null && task.owner !== undefined)
            .map((task) => ({
                options: {
                    id: task.id,
                    instanceId: task.instanceId,
                    type: task.type,
                    spaceId: task.spaceId,
                    phase: task.phase,
                    run: task.run,
                    before: [...task.before],
                    after: [...task.after],
                    stableKey: task.stableKey,
                    owner: task.owner,
                    registrationId: task.registrationId,
                    continuous: task.continuous,
                    allowOverlap: task.allowOverlap,
                    dirty: task.dirty,
                    sleeping: task.explicitSleep,
                    sleepReason: task.sleepReason,
                    wakeReason: task.lastWakeReason,
                    // A reload is a fresh start for a scene that was merely
                    // oversubscribed; only a deliberate disable survives it.
                    disabled: task.disabled && task.disabledReason === 'manual',
                    sleepWhenHidden: task.policy.sleepWhenHidden,
                    maxDistance: task.policy.maxDistance,
                    updateRateHz: task.policy.updateRateHz,
                    wakeOnEvent: task.policy.wakeOnEvent,
                    isVisible: task.policy.isVisible,
                    getDistance: task.policy.getDistance,
                    cost: { ...task.cost },
                    budgets: { ...task.budgetLimits },
                    disableAfter: task.disableAfter,
                    throttleFrames: task.throttleFrames
                },
                events: task.events.map((event) => clone(event, event))
            }));
    }

    restoreOwnedTasks(entries = []) {
        const valid = Array.isArray(entries)
            ? entries.filter((entry) => entry?.options?.owner !== null
                && entry?.options?.owner !== undefined)
            : [];
        if (!valid.length) return 0;
        this._registerTaskBatch(valid.map((entry) => entry.options));
        for (const entry of valid) {
            const task = this.tasks.get(entry.options.id);
            if (!task || !Array.isArray(entry.events)) continue;
            task.events.push(...entry.events.map((event) => clone(event, event)));
            if (task.events.length) task.dirty = true;
        }
        return valid.length;
    }

    markDirty(target, reason = 'dirty') {
        let changed = 0;
        for (const task of this._matchingTasks(target)) {
            if (task.disabled) continue;
            task.dirty = true;
            task.lastWakeReason = String(reason || 'dirty');
            task.sleeping = false;
            task.sleepReason = null;
            changed++;
        }
        return changed;
    }

    sleep(target, reason = 'manual') {
        let changed = 0;
        for (const task of this._matchingTasks(target)) {
            if (task.disabled) continue;
            task.explicitSleep = true;
            task.sleeping = true;
            task.sleepReason = String(reason || 'manual');
            task.status = 'sleeping';
            changed++;
        }
        return changed;
    }

    wake(target, reason = 'manual') {
        let changed = 0;
        for (const task of this._matchingTasks(target)) {
            if (task.disabled) continue;
            task.explicitSleep = false;
            task.sleeping = false;
            task.sleepReason = null;
            task.lastWakeReason = String(reason || 'manual');
            task.dirty = true;
            task.status = 'ready';
            changed++;
        }
        return changed;
    }

    setContinuous(target, continuous) {
        let changed = 0;
        for (const task of this._matchingTasks(target)) {
            task.continuous = continuous === true;
            if (task.continuous) task.dirty = true;
            changed++;
        }
        return changed;
    }

    setEnabled(target, enabled, reason = 'manual') {
        let changed = 0;
        for (const task of this._matchingTasks(target)) {
            const next = enabled === true;
            if (next === !task.disabled) continue;
            if (!next) {
                this._disableTask(task, reason || 'disabled', 'manual');
            } else {
                task.controller = new AbortController();
                task.executionToken = Symbol(task.id);
                task.disabled = false;
                task.disabledReason = null;
                task.probationCount = 0;
                task.probationFrame = 0;
                task.status = 'ready';
                task.budgetStrikes = 0;
                task.lastStrikeFrame = -UNLIMITED;
                task.faultStrikes = 0;
                task.pendingDelta = 0;
                task.nextEligibleFrame = 0;
                task.ignoreEstimateOnce = true;
                task.pending = 0;
                task.dirty = true;
                task.lastWakeReason = `enabled:${reason || 'manual'}`;
                const metrics = this._metricsFor(task);
                metrics.status = 'ready';
                metrics.runtimeMessage = '';
            }
            changed++;
        }
        return changed;
    }

    /** Queue a clone of an event for every events-phase task on an instance. */
    queueEvent(instanceId, event, { taskId = null, wakeReason = null } = {}) {
        const instance = String(instanceId);
        const routes = [...(this.instanceTasks.get(instance) || [])]
            .map((id) => this.tasks.get(id))
            .filter((task) => task && task.phase === 'events' && !task.disabled
                && (!taskId || task.id === taskId));
        if (!routes.length) return false;
        if (!this._queuesHaveCapacity(routes)) {
            for (const task of routes) {
                const metrics = this._metricsFor(task);
                metrics.events.dropped++;
                metrics.status = 'throttled';
            }
            return false;
        }
        for (const task of routes) {
            const payload = clone(event, event);
            task.events.push(payload);
            if (task.policy.wakeOnEvent) {
                task.explicitSleep = false;
                task.sleeping = false;
                task.sleepReason = null;
                task.lastWakeReason = wakeReason || `event:${payload?.type || 'event'}`;
            }
            task.dirty = true;
            this._metricsFor(task).events.queued++;
        }
        return true;
    }

    reportMetrics(target, values = {}) {
        const instanceId = this.tasks.get(String(target))?.instanceId || String(target);
        const metrics = this.instanceMetrics.get(instanceId);
        if (!metrics || !values || typeof values !== 'object') return false;
        if (values.assetLeases !== undefined) {
            metrics.assetLeases = nonNegative(values.assetLeases, metrics.assetLeases);
        }
        if (values.particles !== undefined) {
            metrics.particles = nonNegative(values.particles, metrics.particles);
        }
        if (values.drawCalls !== undefined) {
            metrics.drawCalls = nonNegative(values.drawCalls, metrics.drawCalls);
        }
        if (values.gpu !== undefined) {
            const gpu = nonNegative(values.gpu, metrics.gpu);
            metrics.gpu = gpu;
            const execution = this.activeExecution;
            if (execution?.task?.instanceId === instanceId) {
                const previousCharge = Math.max(execution.declaredGpu, execution.reportedGpu);
                execution.reportedGpu = Math.max(execution.reportedGpu, gpu);
                const nextCharge = Math.max(execution.declaredGpu, execution.reportedGpu);
                if (nextCharge > previousCharge) {
                    this._spend(execution.task, { gpu: nextCharge - previousCharge });
                }
            }
        }
        if (values.networkBytes !== undefined) {
            metrics.networkBytes += nonNegative(values.networkBytes, 0);
        }
        if (values.networkMessages !== undefined) {
            metrics.networkMessages += nonNegative(values.networkMessages, 0);
        }
        if (values.replication !== undefined) {
            metrics.replication = clone(values.replication, metrics.replication);
        }
        if (values.runtimeStatus !== undefined) {
            metrics.runtimeStatus = String(values.runtimeStatus || 'ready');
        }
        if (values.runtimeMessage !== undefined) {
            metrics.runtimeMessage = String(values.runtimeMessage || '');
        }
        return true;
    }

    /**
     * Advance the shared clock and execute a complete frame. `onRender` is the
     * integration seam that makes pre-render and render-adjacent real phases.
     */
    runFrame(realDelta, options = {}) {
        this.beginFrame(realDelta, options);
        return this.finishFrame(options);
    }

    /** Advance clocks and run simulation/update phases at the component slot. */
    beginFrame(realDelta, options = {}) {
        if (this.destroyed) return this.lastFrame;
        // A host that omitted the render seam must not strand event work or
        // per-frame accounting forever. Complete that frame without rendering.
        if (this.pendingFrame) this.finishFrame();
        this.frameId++;
        const rawDelta = nonNegative(realDelta, 0);
        const acceptedRealDelta = Math.min(rawDelta, this.maxFrameDelta);
        const effectiveTimeScale = this.paused ? 0 : this.timeScale;
        const frameClampDrop = Math.max(0, rawDelta - acceptedRealDelta) * effectiveTimeScale;
        this.realTime += rawDelta;
        const scaledDelta = acceptedRealDelta * effectiveTimeScale;
        this.scaledTime += scaledDelta;
        const maximumAccumulator = this.fixedStep * this.maxCatchUpSteps;
        const candidateAccumulator = this.accumulator + scaledDelta;
        const acceptedAccumulator = Math.min(candidateAccumulator, maximumAccumulator);
        const catchUpDrop = candidateAccumulator - acceptedAccumulator;
        this.accumulator = acceptedAccumulator;
        const fixedSteps = this.paused ? 0 : Math.min(
            this.maxCatchUpSteps,
            Math.floor((this.accumulator + Number.EPSILON) / this.fixedStep)
        );
        const droppedTime = frameClampDrop + catchUpDrop;
        this.totalDroppedTime += droppedTime;
        this._beginFrameProfiles();
        this._resetFrameUsage();
        this._probationsThisFrame = 0;
        this._deferredThisFrame = 0;

        const base = {
            // One shared opaque identity follows every phase context for this
            // frame. Structural runtimes use it for caches that must never
            // leak across manager replacement or a scheduler frame-id reset.
            frameToken: Object.freeze({}),
            frameId: this.frameId,
            realDelta: rawDelta,
            acceptedRealDelta,
            scaledDelta,
            timeScale: this.timeScale,
            paused: this.paused,
            realTime: this.realTime,
            scaledTime: this.scaledTime,
            fixedSteps,
            droppedTime,
            totalDroppedTime: this.totalDroppedTime
        };
        // A load hitch runs several catch-up steps in one frame. They charge
        // into the same per-frame pools as everything else, so without a
        // ceiling the fixed phase can spend the entire allowance and leave
        // `update` nothing on exactly the frames that are already struggling.
        this._sharedLimitScale = fixedSteps > 1 ? this.budgets.fixedPhaseShare : 1;
        for (let index = 0; index < fixedSteps; index++) {
            this.fixedTick++;
            this._runPhase('fixed', {
                ...base,
                phase: 'fixed',
                delta: this.fixedStep,
                fixedDelta: this.fixedStep,
                fixedTick: this.fixedTick,
                catchUpIndex: index,
                catchUpCount: fixedSteps,
                interpolationAlpha: 0
            }, options);
            this.accumulator = Math.max(0, this.accumulator - this.fixedStep);
        }
        this._sharedLimitScale = 1;
        const interpolationAlpha = Math.min(1, Math.max(0, this.accumulator / this.fixedStep));
        if (!this.paused) {
            for (const phase of ['update', 'late-transform']) {
                this._runPhase(phase, {
                    ...base,
                    phase,
                    delta: scaledDelta,
                    fixedDelta: this.fixedStep,
                    fixedTick: this.fixedTick,
                    interpolationAlpha
                }, options);
            }
        }
        this.pendingFrame = { base, fixedSteps, droppedTime, interpolationAlpha };
        return this._makeFrameSnapshot({
            ...base,
            fixedSteps,
            droppedTime,
            interpolationAlpha
        });
    }

    /** Run render-side/event phases and close the frame begun by beginFrame(). */
    finishFrame(options = {}) {
        if (this.destroyed) return this.lastFrame;
        const pending = this.pendingFrame;
        if (!pending) return this.lastFrame;
        const { base, fixedSteps, droppedTime, interpolationAlpha } = pending;
        this.pendingFrame = null;
        for (const phase of ['rig-pose', 'pre-render', 'render-adjacent', 'events']) {
            // Pause freezes simulation, variable updates, and event delivery.
            // Render-side tasks may still refresh editor/debug presentation at
            // delta zero around the renderer seam.
            if (this.paused && phase === 'events') continue;
            const phaseContext = {
                ...base,
                phase,
                delta: base.scaledDelta,
                fixedDelta: this.fixedStep,
                fixedTick: this.fixedTick,
                interpolationAlpha
            };
            this._runPhase(phase, phaseContext, options);
            if (phase === 'pre-render' && typeof options.onRender === 'function') {
                options.onRender(Object.freeze({ ...phaseContext, phase: 'render' }));
            }
        }
        this.lastFrame = this._makeFrameSnapshot({
            ...base,
            fixedSteps,
            droppedTime,
            interpolationAlpha
        });
        return { ...this.lastFrame };
    }

    getTaskStatus(target) {
        const tasks = [...this._matchingTasks(target)];
        if (!tasks.length) return null;
        return tasks.map((task) => ({
            id: task.id,
            instanceId: task.instanceId,
            phase: task.phase,
            status: task.status,
            disabled: task.disabled,
            sleeping: task.sleeping,
            sleepReason: task.sleepReason,
            lastWakeReason: task.lastWakeReason,
            dirty: task.dirty,
            queuedEvents: task.events.length
        }));
    }

    /**
     * Per-instance status without the aggregation or the deep clone that
     * getProfilerSnapshot() pays for. The manager reads this every rendered
     * frame, so its cost has to be proportional to the answer rather than to
     * the whole profiler view.
     */
    getInstanceStatuses(into = new Map()) {
        into.clear();
        for (const [instanceId, taskIds] of this.instanceTasks) {
            const tasks = [...taskIds].map((id) => this.tasks.get(id)).filter(Boolean);
            if (!tasks.length) continue;
            const metrics = this.instanceMetrics.get(instanceId);
            into.set(instanceId, {
                status: this._instanceStatus(tasks, metrics),
                runtimeMessage: metrics?.runtimeMessage || ''
            });
        }
        return into;
    }

    getProfilerSnapshot() {
        const instances = [];
        for (const [instanceId, taskIds] of [...this.instanceTasks]
            .sort(([a], [b]) => codeUnitCompare(a, b))) {
            const tasks = [...taskIds]
                .map((id) => this.tasks.get(id))
                .filter(Boolean)
                .sort(stableCompare);
            if (!tasks.length) continue;
            const metrics = this.instanceMetrics.get(instanceId);
            const status = this._instanceStatus(tasks, metrics);
            instances.push({
                id: instanceId,
                type: tasks[0].type,
                spaceId: tasks[0].spaceId,
                status,
                runtimeStatus: metrics.runtimeStatus,
                runtimeMessage: metrics.runtimeMessage,
                phases: [...new Set(tasks.map((task) => task.phase))],
                sleeping: tasks.every((task) => task.sleeping),
                disabled: tasks.every((task) => task.disabled),
                dirty: tasks.some((task) => task.dirty),
                sleepReasons: [...new Set(tasks.map((task) => task.sleepReason).filter(Boolean))],
                wakeReasons: [...new Set(tasks.map((task) => task.lastWakeReason).filter(Boolean))],
                timing: this._sumTaskTiming(tasks),
                updateCount: tasks.reduce((sum, task) => sum + task.profile.updateCount, 0),
                skippedCount: tasks.reduce((sum, task) => sum + task.profile.skippedCount, 0),
                errorCount: tasks.reduce((sum, task) => sum + task.profile.errorCount, 0),
                budgetStrikes: Math.max(0, ...tasks.map((task) => task.budgetStrikes)),
                deferrals: tasks.reduce((sum, task) => sum + task.deferrals, 0),
                probationCount: Math.max(0, ...tasks.map((task) => task.probationCount)),
                budgets: {
                    limits: this._limitsSnapshot(tasks[0]),
                    usage: this._usageSnapshot(tasks[0])
                },
                assetLeases: metrics.assetLeases,
                particles: metrics.particles,
                drawCalls: metrics.drawCalls,
                gpu: metrics.gpu,
                events: {
                    queued: tasks.reduce((sum, task) => sum + task.events.length, 0),
                    enqueued: metrics.events.queued,
                    processed: metrics.events.processed,
                    dropped: metrics.events.dropped
                },
                network: {
                    bytes: metrics.networkBytes,
                    messages: metrics.networkMessages
                },
                replication: clone(metrics.replication, null),
                tasks: tasks.map((task) => ({
                    id: task.id,
                    phase: task.phase,
                    status: task.status,
                    timing: { ...task.profile },
                    queuedEvents: task.events.length
                }))
            });
        }
        const types = this._aggregateInstances(instances, 'type');
        const spaces = this._aggregateInstances(instances, 'spaceId');
        return clone({
            frame: this.lastFrame,
            clock: {
                fixedStep: this.fixedStep,
                maxCatchUpSteps: this.maxCatchUpSteps,
                accumulator: this.accumulator,
                interpolationAlpha: this.lastFrame.interpolationAlpha,
                paused: this.paused,
                pauseReason: this.pauseReason || null,
                timeScale: this.timeScale,
                fixedTick: this.fixedTick,
                realTime: this.realTime,
                scaledTime: this.scaledTime,
                droppedTime: this.totalDroppedTime
            },
            phases: Object.fromEntries([...this.phaseProfiles].map(([phase, profile]) => [phase, {
                ...profile
            }])),
            types,
            spaces,
            instances,
            budgets: {
                limits: clone(this.budgets, {}),
                usage: this._allUsageSnapshot(),
                // Work that was postponed rather than run. A layer that is
                // merely oversubscribed should read as "everything is running
                // slower", not as silence.
                deferredLastFrame: this._deferredThisFrame
            },
            eventQueues: {
                queued: [...this.tasks.values()].reduce((sum, task) => sum + task.events.length, 0),
                capacity: this.budgets.global.queue
            }
        }, {});
    }

    destroy() {
        if (this.destroyed) return false;
        this.destroyed = true;
        for (const task of this.tasks.values()) task.controller.abort('scheduler-destroyed');
        this.tasks.clear();
        this.instanceTasks.clear();
        this.instanceMetrics.clear();
        this.compiled.clear();
        this.compiledEdges.clear();
        this.phaseCursors.clear();
        this.refSources.clear();
        this.pendingFrame = null;
        this.activeExecution = null;
        return true;
    }

    _normalizeTask(options) {
        const id = String(options.id || '').trim();
        if (!id) throw new Error('A component schedule task requires an id');
        const instanceId = String(options.instanceId || id).trim();
        const type = String(options.type || 'unknown').trim() || 'unknown';
        const spaceId = String(options.spaceId ?? 'active');
        const phase = String(options.phase || 'update');
        if (!PHASE_INDEX.has(phase)) {
            throw new Error(`Unknown component schedule phase '${phase}'`);
        }
        if (typeof options.run !== 'function') {
            throw new Error(`Component schedule task '${id}' requires a run function`);
        }
        const stableKey = String(options.stableKey || [
            spaceId,
            type,
            instanceId,
            options.orderKey || id
        ].join('\u0000'));
        return {
            id,
            instanceId,
            type,
            spaceId,
            phase,
            run: options.run,
            before: stringList(options.before),
            after: stringList(options.after),
            stableKey,
            owner: options.owner ?? null,
            registrationId: options.registrationId ?? Symbol(id),
            token: Symbol(id),
            executionToken: Symbol(id),
            controller: new AbortController(),
            continuous: options.continuous === true,
            allowOverlap: options.allowOverlap === true,
            dirty: options.dirty !== false,
            explicitSleep: options.sleeping === true,
            sleeping: options.sleeping === true,
            sleepReason: options.sleeping === true ? String(options.sleepReason || 'initial') : null,
            lastWakeReason: options.dirty === false ? null : String(options.wakeReason || 'registered'),
            disabled: options.disabled === true,
            // Why a task is disabled decides whether it can come back:
            // 'manual' and 'fault' are verdicts, 'budget' is a cooldown.
            disabledReason: options.disabled === true ? 'manual' : null,
            probationCount: 0,
            probationFrame: 0,
            status: options.disabled === true ? 'disabled' : options.sleeping === true ? 'sleeping' : 'ready',
            policy: {
                sleepWhenHidden: options.sleepWhenHidden === true,
                maxDistance: finite(options.maxDistance, UNLIMITED, 0),
                updateRateHz: finite(options.updateRateHz, UNLIMITED, Number.EPSILON),
                wakeOnEvent: options.wakeOnEvent !== false,
                isVisible: typeof options.isVisible === 'function' ? options.isVisible : null,
                getDistance: typeof options.getDistance === 'function' ? options.getDistance : null
            },
            cost: {
                cpuMs: nonNegative(options.cost?.cpuMs, 0),
                gpu: nonNegative(options.cost?.gpu, 0)
            },
            budgetLimits: normalizeLimit(options.budgets || {}, this.budgets.instance),
            requiredCpu: options[REQUIRED_COMPONENT_CPU] === true,
            disableAfter: positiveInteger(options.disableAfter, this.budgets.disableAfter),
            throttleFrames: positiveInteger(options.throttleFrames, this.budgets.throttleFrames),
            nextEligibleFrame: 0,
            ignoreEstimateOnce: false,
            reseedProfile: false,
            lastRunScaledTime: -UNLIMITED,
            budgetStrikes: 0,
            lastStrikeFrame: -UNLIMITED,
            faultStrikes: 0,
            deferrals: 0,
            lastDeferredFrame: -1,
            // Time this task was skipped for reasons outside its control, paid
            // back on its next run so deferred motion runs at the right speed
            // rather than in slow motion.
            pendingDelta: 0,
            events: [],
            pending: 0,
            profile: {
                lastMs: 0,
                averageMs: 0,
                maxMs: 0,
                totalMs: 0,
                updateCount: 0,
                skippedCount: 0,
                errorCount: 0
            }
        };
    }

    _addInstanceTask(task) {
        if (!this.instanceTasks.has(task.instanceId)) this.instanceTasks.set(task.instanceId, new Set());
        this.instanceTasks.get(task.instanceId).add(task.id);
        if (!this.instanceMetrics.has(task.instanceId)) {
            this.instanceMetrics.set(task.instanceId, {
                runtimeStatus: 'ready',
                runtimeMessage: '',
                assetLeases: 0,
                particles: 0,
                drawCalls: 0,
                gpu: 0,
                networkBytes: 0,
                networkMessages: 0,
                replication: null,
                events: { queued: 0, processed: 0, dropped: 0 },
                status: 'ready'
            });
        }
    }

    _removeInstanceTask(task) {
        const ids = this.instanceTasks.get(task.instanceId);
        ids?.delete(task.id);
        if (ids && !ids.size) this.instanceTasks.delete(task.instanceId);
    }

    _indexTaskRefs(task) {
        for (const ref of task.after) this._addRefSource(ref, task.id);
        for (const ref of task.before) this._addRefSource(ref, task.id);
    }

    _addRefSource(ref, taskId) {
        let sources = this.refSources.get(ref);
        if (!sources) {
            sources = new Set();
            this.refSources.set(ref, sources);
        }
        sources.add(taskId);
    }

    _unindexTaskRefs(task) {
        for (const ref of [...task.after, ...task.before]) {
            const sources = this.refSources.get(ref);
            if (!sources) continue;
            sources.delete(task.id);
            if (!sources.size) this.refSources.delete(ref);
        }
    }

    /**
     * Which phases a registration batch can reorder, and whether it can change
     * any dependency edge. A task changes edges when it declares a reference of
     * its own or when an already-registered task refers to its id, type, or
     * instance; anything else is an isolated node.
     */
    _registrationImpact(registrations) {
        const phases = new Set();
        let mayChangeEdges = false;
        for (const { task } of registrations) {
            phases.add(task.phase);
            const previous = this.tasks.get(task.id);
            if (previous) phases.add(previous.phase);
            if (task.before.length || task.after.length) mayChangeEdges = true;
            for (const ref of [task.id, `type:${task.type}`, `instance:${task.instanceId}`]) {
                for (const sourceId of this.refSources.get(ref) || []) {
                    const source = this.tasks.get(sourceId);
                    if (!source) continue;
                    mayChangeEdges = true;
                    phases.add(source.phase);
                }
            }
        }
        return { phases, mayChangeEdges };
    }

    _compilePhase(phase) {
        if (this.compiled.has(phase)) return this.compiled.get(phase);
        const nodes = [...this.tasks.values()].filter((task) => task.phase === phase);
        const byId = new Map(nodes.map((task) => [task.id, task]));
        const outgoing = new Map(nodes.map((task) => [task.id, new Set()]));
        const indegree = new Map(nodes.map((task) => [task.id, 0]));
        let edges = 0;
        const addEdge = (from, to) => {
            if (!outgoing.has(from) || !outgoing.has(to)) return;
            if (outgoing.get(from).has(to)) return;
            outgoing.get(from).add(to);
            indegree.set(to, indegree.get(to) + 1);
            edges++;
        };
        for (const task of nodes) {
            for (const ref of task.after) {
                for (const dependency of this._resolveDependency(ref, task, nodes)) {
                    this._validateCrossPhaseDependency(dependency, task, 'after');
                    if (dependency.phase === phase) addEdge(dependency.id, task.id);
                }
            }
            for (const ref of task.before) {
                for (const dependency of this._resolveDependency(ref, task, nodes)) {
                    this._validateCrossPhaseDependency(dependency, task, 'before');
                    if (dependency.phase === phase) addEdge(task.id, dependency.id);
                }
            }
        }
        // `ready` is a stable-key priority queue consumed through a head index.
        // Shifting it and re-sorting after every freed node made compilation
        // super-linear in the number of tasks in the phase; a head pointer plus
        // one binary-search insertion produces the identical order.
        const ready = nodes.filter((task) => indegree.get(task.id) === 0).sort(stableCompare);
        let head = 0;
        const insertReady = (task) => {
            let low = head;
            let high = ready.length;
            while (low < high) {
                const middle = (low + high) >> 1;
                if (stableCompare(ready[middle], task) <= 0) low = middle + 1;
                else high = middle;
            }
            ready.splice(low, 0, task);
        };
        const ordered = [];
        while (head < ready.length) {
            const task = ready[head++];
            ordered.push(task);
            for (const nextId of outgoing.get(task.id) || []) {
                indegree.set(nextId, indegree.get(nextId) - 1);
                if (indegree.get(nextId) === 0) insertReady(byId.get(nextId));
            }
        }
        if (ordered.length !== nodes.length) {
            throw new ComponentScheduleCycleError(phase, this._findCycle(nodes, outgoing));
        }
        this.compiled.set(phase, ordered);
        this.compiledEdges.set(phase, edges > 0);
        return ordered;
    }

    _resolveDependency(ref, task, phaseNodes) {
        if (ref.startsWith('type:')) {
            const type = ref.slice(5);
            return phaseNodes.filter((candidate) => candidate.type === type && candidate !== task);
        }
        if (ref.startsWith('instance:')) {
            const instanceId = ref.slice(9);
            return phaseNodes.filter((candidate) => candidate.instanceId === instanceId && candidate !== task);
        }
        const exact = this.tasks.get(ref);
        return exact ? [exact] : [];
    }

    _validateCrossPhaseDependency(dependency, task, direction) {
        if (dependency.phase === task.phase) return;
        const dependencyIndex = PHASE_INDEX.get(dependency.phase);
        const taskIndex = PHASE_INDEX.get(task.phase);
        const valid = direction === 'after'
            ? dependencyIndex < taskIndex
            : taskIndex < dependencyIndex;
        if (!valid) {
            throw new ComponentScheduleDependencyError(
                `Task '${task.id}' cannot run ${direction} '${dependency.id}': ` +
                `phase '${task.phase}' is ordered ${direction === 'after' ? 'before' : 'after'} ` +
                `'${dependency.phase}'`,
                { taskId: task.id, dependencyId: dependency.id, direction }
            );
        }
    }

    _findCycle(nodes, outgoing) {
        const state = new Map();
        const stack = [];
        const visit = (id) => {
            state.set(id, 1);
            stack.push(id);
            const nextIds = [...(outgoing.get(id) || [])].sort();
            for (const next of nextIds) {
                if (state.get(next) === 1) {
                    const start = stack.indexOf(next);
                    return [...stack.slice(start), next];
                }
                if (!state.has(next)) {
                    const found = visit(next);
                    if (found) return found;
                }
            }
            stack.pop();
            state.set(id, 2);
            return null;
        };
        for (const task of [...nodes].sort(stableCompare)) {
            if (state.has(task.id)) continue;
            const cycle = visit(task.id);
            if (cycle) return cycle;
        }
        return nodes.map((task) => task.id);
    }

    _runPhase(phase, frameContext, options) {
        options.beforePhase?.(phase, Object.freeze({ ...frameContext }));
        const tasks = this._serviceOrder(phase);
        if (phase === 'events') this._drainEventTasks(tasks, frameContext);
        else for (const task of tasks) this._runTask(task, frameContext);
        this._advancePhaseCursor(phase, tasks);
        options.afterPhase?.(phase, Object.freeze({ ...frameContext }));
    }

    /**
     * The compiled order is deterministic, which is what makes a saturated
     * phase feed the same prefix and starve the same tail on every single
     * frame. Rotate the start point so everyone is served in turn. Only a
     * phase with no dependency edges may rotate — where edges exist the
     * compiled order is a correctness constraint, not a preference.
     */
    _serviceOrder(phase) {
        const ordered = this._compilePhase(phase);
        if (ordered.length < 2 || this.compiledEdges.get(phase)) return ordered;
        const start = (this.phaseCursors.get(phase) || 0) % ordered.length;
        if (!start) return ordered;
        return [...ordered.slice(start), ...ordered.slice(0, start)];
    }

    _advancePhaseCursor(phase, tasks) {
        if (tasks.length < 2 || this.compiledEdges.get(phase)) return;
        // Resume next frame at the first task this frame could not afford.
        const served = tasks.findIndex((task) => task.lastDeferredFrame === this.frameId);
        if (served < 0) {
            this.phaseCursors.set(phase, 0);
            return;
        }
        const start = (this.phaseCursors.get(phase) || 0) % tasks.length;
        this.phaseCursors.set(phase, (start + served) % tasks.length);
    }

    _drainEventTasks(tasks, frameContext) {
        for (const task of tasks) {
            while (task.events.length) {
                const denials = this._deniedScopes(task, { events: 1 });
                if (denials.length) {
                    // The event stays queued either way; only an instance-scope
                    // denial says this task is the one flooding.
                    if (denials.includes('instance')) {
                        this._throttle(task, 'event budget exhausted');
                    } else {
                        this._defer(task, 'event budget deferred', frameContext);
                    }
                    break;
                }
                const event = task.events[0];
                // Reserve delivery budget before invoking so a handler cannot
                // consume the last unit and make the delivery itself exceed
                // its cap. A task that is sleeping, rate-limited, pending, or
                // throttled refunds the reservation and retains the event.
                this._spend(task, { events: 1 });
                const ran = this._runTask(task, { ...frameContext, event }, {
                    ignoreDirty: true,
                    event: true
                });
                if (!ran) {
                    this._refund(task, { events: 1 });
                    break;
                }
                if (task.events[0] === event) task.events.shift();
                this._metricsFor(task).events.processed++;
                if (task.disabled) break;
            }
            task.dirty = task.events.length > 0 || task.continuous;
        }
    }

    _runTask(task, frameContext, { ignoreDirty = false, event = false } = {}) {
        if (task.disabled) {
            if (!this._tryProbation(task)) return false;
        } else if (task.controller.signal.aborted) return false;
        if (task.pending > 0 && !task.allowOverlap) {
            this._skip(task, 'pending');
            return false;
        }
        if (task.nextEligibleFrame > this.frameId) {
            this._skip(task, 'throttled');
            return false;
        }
        let sleepReason;
        try {
            sleepReason = this._sleepReason(task, frameContext, event);
        } catch (error) {
            // Visibility and distance policies may be supplied by installed
            // modules. Contain their failures at the task boundary just like
            // the task's main entrypoint so one bad policy cannot fault the
            // entire core.components module.
            this._recordDeferredFault(task);
            this._fault(task, error);
            return true;
        }
        if (sleepReason) {
            task.sleeping = true;
            task.sleepReason = sleepReason;
            task.status = 'sleeping';
            // A nap is not lost time to repay: a hidden object should resume,
            // not teleport forward by however long it was out of view.
            task.pendingDelta = 0;
            this._skip(task, 'sleeping', false);
            return false;
        }
        if (task.sleeping) {
            task.lastWakeReason = task.sleepReason === 'hidden' ? 'visible' : 'within-distance';
            task.sleeping = false;
            task.sleepReason = null;
            task.status = 'ready';
        }
        if (!ignoreDirty && !task.continuous && !task.dirty) return false;
        if (!event && Number.isFinite(task.policy.updateRateHz)) {
            const interval = 1 / task.policy.updateRateHz;
            if (frameContext.scaledTime - task.lastRunScaledTime + Number.EPSILON < interval) {
                // A task asked to run at 10Hz still has to advance by a tenth
                // of a second when it runs, not by one frame.
                this._accrueDelta(task, frameContext);
                this._skip(task, 'rate-limited', false);
                return false;
            }
        }
        const estimate = task.ignoreEstimateOnce
            ? 0
            : Math.max(task.cost.cpuMs, task.profile.averageMs || 0);
        task.ignoreEstimateOnce = false;
        // Being refused a share of a pool the whole scene competes for is
        // contention, and the answer to contention is "later", not "never".
        // Only a task that cannot fit inside its own limit is misbehaving.
        const cpuDenials = this._cpuDenials(task, estimate);
        if (cpuDenials.length) {
            if (cpuDenials.includes('instance')) this._throttle(task, 'CPU budget exhausted');
            else this._defer(task, 'CPU budget deferred', frameContext);
            return false;
        }
        if (task.cost.gpu > 0) {
            const gpuDenials = this._deniedScopes(task, { gpu: task.cost.gpu });
            if (gpuDenials.length) {
                if (gpuDenials.includes('instance')) this._throttle(task, 'GPU budget exhausted');
                else this._defer(task, 'GPU budget deferred', frameContext);
                return false;
            }
            this._spend(task, { gpu: task.cost.gpu });
        }

        const startedAt = this.now();
        let result;
        let asyncResult = false;
        let failed = null;
        const execution = {
            task,
            declaredGpu: task.cost.gpu,
            reportedGpu: 0,
            extraGpu: 0,
            extraEvents: 0
        };
        const context = Object.freeze({
            ...frameContext,
            delta: this._taskDelta(task, frameContext),
            taskId: task.id,
            instanceId: task.instanceId,
            type: task.type,
            spaceId: task.spaceId,
            signal: task.controller.signal,
            event: frameContext.event,
            eventName: frameContext.event?.type || null,
            markDirty: (reason) => this.markDirty(task.instanceId, reason),
            wake: (reason) => this.wake(task.instanceId, reason),
            sleep: (reason) => this.sleep(task.instanceId, reason),
            consumeBudget: (cost) => {
                const normalized = {
                    gpu: nonNegative(cost?.gpu, 0),
                    events: nonNegative(cost?.events, 0)
                };
                if (!this._canSpend(task, normalized)) return false;
                this._spend(task, normalized);
                if (this.activeExecution === execution) {
                    execution.extraGpu += normalized.gpu;
                    execution.extraEvents += normalized.events;
                }
                return true;
            },
            reportUsage: (metrics) => this.reportMetrics(task.id, metrics)
        });
        // Consume the wake that admitted this invocation before entering user
        // code. A non-continuous task may deliberately mark itself dirty while
        // it runs to request another frame; clearing afterward would erase that
        // new wake.
        if (!task.continuous) task.dirty = false;
        try {
            this.activeExecution = execution;
            result = task.run(context);
            // Inspect a user-provided thenable inside the same containment
            // boundary. A hostile or malformed then getter is a task fault,
            // not a scheduler/module failure.
            asyncResult = !!result && typeof result.then === 'function';
        } catch (error) {
            failed = error;
        } finally {
            if (this.activeExecution === execution) this.activeExecution = null;
        }
        const elapsed = Math.max(0, this.now() - startedAt);
        this._spend(task, { cpuMs: elapsed });
        this._recordRun(task, elapsed, failed);
        task.lastRunScaledTime = frameContext.scaledTime;
        task.pendingDelta = 0;
        if (failed) {
            this._fault(task, failed);
            return true;
        }
        const overran = this._exceedsOwnLimits(task, {
            cpuMs: elapsed,
            gpu: Math.max(execution.declaredGpu, execution.reportedGpu) + execution.extraGpu,
            events: execution.extraEvents
        });
        const withinBudgets = !overran;
        if (overran) this._budgetViolation(task, 'Runtime budget exceeded');
        if (asyncResult) {
            const executionToken = task.executionToken;
            task.pending++;
            const isCurrent = () => this.tasks.get(task.id) === task
                && task.executionToken === executionToken
                && !task.controller.signal.aborted;
            Promise.resolve(result).then(() => {
                if (isCurrent()) this._recover(task, { preserveBudgetStatus: !withinBudgets });
            }, (error) => {
                if (isCurrent()) {
                    this._recordDeferredFault(task);
                    this._fault(task, error);
                }
            }).finally(() => {
                if (this.tasks.get(task.id) === task && task.executionToken === executionToken) {
                    task.pending = Math.max(0, task.pending - 1);
                }
            });
        } else {
            this._recover(task, { preserveBudgetStatus: !withinBudgets });
        }
        return true;
    }

    _sleepReason(task, frameContext, event) {
        if (event && task.policy.wakeOnEvent) return null;
        if (task.explicitSleep) return task.sleepReason || 'manual';
        if (task.policy.sleepWhenHidden) {
            const resolver = task.policy.isVisible || this.visibilityResolver;
            const visible = resolver ? resolver(task, frameContext) : true;
            if (visible === false) return 'hidden';
        }
        if (Number.isFinite(task.policy.maxDistance)) {
            const resolver = task.policy.getDistance || this.distanceResolver;
            const distance = resolver ? Number(resolver(task, frameContext)) : 0;
            if (Number.isFinite(distance) && distance > task.policy.maxDistance) return 'distance';
        }
        return null;
    }

    _recordRun(task, elapsed, failed) {
        const profile = task.profile;
        profile.lastMs = elapsed;
        profile.maxMs = Math.max(profile.maxMs, elapsed);
        profile.totalMs += elapsed;
        profile.updateCount++;
        if (task.reseedProfile) {
            // A probation run is the whole evidence base for whether this
            // component still misbehaves. Blending it into the average that
            // got the task disabled leaves the estimate above the limit, and
            // `ignoreEstimateOnce` only buys one run — so the next frame
            // rejects it on the stale figure without ever executing it, and
            // it burns its remaining probations without being re-measured.
            task.reseedProfile = false;
            profile.averageMs = elapsed;
        } else {
            profile.averageMs += (elapsed - profile.averageMs)
                / Math.min(profile.updateCount, 60);
        }
        if (failed) profile.errorCount++;
        const phase = this.phaseProfiles.get(task.phase);
        phase.cpuMs += elapsed;
        phase.lastCpuMs += elapsed;
        phase.updateCount++;
        phase.lastUpdateCount++;
        if (failed) phase.errorCount++;
    }

    _recordDeferredFault(task) {
        task.profile.errorCount++;
        this.phaseProfiles.get(task.phase).errorCount++;
    }

    _recover(task, { preserveBudgetStatus = false } = {}) {
        const recoveredError = task.lastError;
        task.faultStrikes = 0;
        task.lastError = null;
        if (preserveBudgetStatus || task.disabled) return;
        task.budgetStrikes = Math.max(0, task.budgetStrikes - 1);
        task.status = 'ready';
        const metrics = this._metricsFor(task);
        metrics.status = 'ready';
        if (metrics.runtimeStatus === 'error') metrics.runtimeStatus = 'ready';
        if (recoveredError && metrics.runtimeMessage === recoveredError) {
            metrics.runtimeMessage = '';
        }
    }

    _skip(task, status, count = true) {
        task.status = status;
        if (count) {
            task.profile.skippedCount++;
            const phase = this.phaseProfiles.get(task.phase);
            phase.skippedCount++;
            phase.lastSkippedCount++;
        }
    }

    /** Time this task was skipped through no fault of its own. */
    _accrueDelta(task, frameContext) {
        if (!frameContext || frameContext.phase === 'fixed') return;
        task.pendingDelta += nonNegative(frameContext.delta, 0);
    }

    _taskDelta(task, frameContext) {
        const frameDelta = nonNegative(frameContext.delta, 0);
        if (frameContext.phase === 'fixed' || task.pendingDelta <= 0) return frameDelta;
        const cap = this.maxFrameDelta * this.timeScale;
        const total = frameDelta + task.pendingDelta;
        return cap > 0 ? Math.min(total, cap) : total;
    }

    /**
     * Refused a shared pool. The task did nothing wrong, so it keeps its
     * strike count, its queued events and the time it is owed; it simply
     * goes to the back of the queue for this frame.
     */
    _defer(task, reason, frameContext = null) {
        task.status = 'throttled';
        task.lastBudgetReason = reason;
        task.nextEligibleFrame = this.frameId + task.throttleFrames;
        task.deferrals++;
        task.lastDeferredFrame = this.frameId;
        this._deferredThisFrame++;
        this._accrueDelta(task, frameContext);
        this._metricsFor(task).status = 'throttled';
        this._skip(task, 'throttled');
    }

    /** Strikes mean "again", so a long clean stretch clears the record. */
    _ageStrikes(task) {
        if (this.frameId - task.lastStrikeFrame > this.budgets.strikeDecayFrames) {
            task.budgetStrikes = 0;
        }
        task.lastStrikeFrame = this.frameId;
    }

    _throttle(task, reason) {
        this._ageStrikes(task);
        task.budgetStrikes++;
        task.status = 'throttled';
        task.lastBudgetReason = reason;
        task.nextEligibleFrame = this.frameId + task.throttleFrames;
        this._metricsFor(task).status = 'throttled';
        this._skip(task, 'throttled');
        if (task.budgetStrikes >= task.disableAfter) this._disableTask(task, reason, 'budget');
    }

    _budgetViolation(task, reason) {
        this._ageStrikes(task);
        task.budgetStrikes++;
        task.status = 'throttled';
        task.lastBudgetReason = reason;
        task.nextEligibleFrame = this.frameId + task.throttleFrames;
        this._metricsFor(task).status = 'throttled';
        if (task.budgetStrikes >= task.disableAfter) this._disableTask(task, reason, 'budget');
    }

    _fault(task, error) {
        task.faultStrikes++;
        task.status = 'error';
        task.lastError = error?.message || String(error);
        const metrics = this._metricsFor(task);
        metrics.status = 'error';
        metrics.runtimeMessage = task.lastError;
        if (task.faultStrikes >= task.disableAfter) {
            this._disableTask(task, task.lastError, 'fault');
        }
    }

    _disableTask(task, reason, kind = 'fault') {
        task.disabled = true;
        task.status = 'disabled';
        task.disabledReason = kind;
        task.pendingDelta = 0;
        const metrics = this._metricsFor(task);
        metrics.status = 'disabled';
        metrics.runtimeMessage = String(reason || 'Budget exhausted');
        if (kind === 'budget') {
            // Overspending is a condition, not a crime: keep the task's
            // subscriptions and queued work and re-admit it later, so a scene
            // that gets lighter brings the component back on its own.
            task.probationFrame = this.frameId
                + this.budgets.probationFrames * (2 ** Math.min(task.probationCount, 8))
                + taskJitter(task.id, this.budgets.probationFrames);
            task.dirty = true;
            return;
        }
        task.dirty = false;
        task.events.length = 0;
        task.controller.abort(reason || 'disabled');
    }

    /** Give a budget-disabled task a metered second chance. */
    _tryProbation(task) {
        if (task.disabledReason !== 'budget') return false;
        if (this.frameId < task.probationFrame) return false;
        if (task.probationCount >= this.budgets.maxProbations) return false;
        if (this._probationsThisFrame >= this.budgets.maxProbationsPerFrame) return false;
        this._probationsThisFrame++;
        task.probationCount++;
        task.disabled = false;
        task.disabledReason = null;
        task.budgetStrikes = 0;
        task.lastStrikeFrame = -UNLIMITED;
        task.faultStrikes = 0;
        task.nextEligibleFrame = 0;
        // Its recorded average is what locked it out; let it re-measure, and
        // let that measurement REPLACE the average rather than be diluted by
        // it — otherwise one run is not enough to get back under the limit.
        task.ignoreEstimateOnce = true;
        task.reseedProfile = true;
        task.status = 'ready';
        task.dirty = true;
        task.lastWakeReason = 'probation';
        const metrics = this._metricsFor(task);
        metrics.status = 'ready';
        metrics.runtimeMessage = '';
        return true;
    }

    _scopeDescriptors(task) {
        return [
            { kind: 'instance', key: task.instanceId, limits: task.budgetLimits },
            { kind: 'type', key: task.type, limits: this.budgets.type },
            { kind: 'space', key: task.spaceId, limits: this.budgets.space },
            { kind: 'global', key: 'global', limits: this.budgets.global }
        ];
    }

    _usage(scope, key) {
        if (scope === 'global') return this.frameUsage.global;
        const map = this.frameUsage[scope];
        if (!map.has(key)) map.set(key, emptyUsage());
        return map.get(key);
    }

    /**
     * The instance scope is the only one that measures a task's own appetite.
     * Type, space and global are pools shared with every other component in
     * the scene, so they shrink under the fixed phase's share and a denial
     * from them says nothing about the task that was refused.
     */
    _effectiveLimit(scope, metric) {
        const limit = scope.limits[metric];
        if (scope.kind === 'instance' || !Number.isFinite(limit)) return limit;
        return limit * this._sharedLimitScale;
    }

    /** Which scopes refuse this cost, so callers can tell contention from overrun. */
    _deniedScopes(task, cost = {}) {
        const denied = [];
        for (const scope of this._scopeDescriptors(task)) {
            const usage = this._usage(scope.kind, scope.key);
            for (const metric of ['cpuMs', 'gpu', 'events']) {
                const amount = nonNegative(cost[metric], 0);
                if (usage[metric] + amount > this._effectiveLimit(scope, metric) + Number.EPSILON) {
                    denied.push(scope.kind);
                    break;
                }
            }
        }
        return denied;
    }

    _canSpend(task, cost = {}) {
        return this._deniedScopes(task, cost).length === 0;
    }

    _cpuDenials(task, estimate = 0) {
        // Core structural transforms must reach the renderer every frame:
        // deferring one leaves everything attached to it rendering a stale
        // pose, which is worse than the contention it would relieve.
        if (task.requiredCpu) return [];
        const amount = nonNegative(estimate, 0);
        if (amount > 0) return this._deniedScopes(task, { cpuMs: amount });
        const denied = [];
        for (const scope of this._scopeDescriptors(task)) {
            const limit = this._effectiveLimit(scope, 'cpuMs');
            if (limit === UNLIMITED) continue;
            if (this._usage(scope.kind, scope.key).cpuMs + Number.EPSILON >= limit) {
                denied.push(scope.kind);
            }
        }
        return denied;
    }

    _hasCpuCapacity(task, estimate = 0) {
        return this._cpuDenials(task, estimate).length === 0;
    }

    _spend(task, cost = {}) {
        for (const scope of this._scopeDescriptors(task)) {
            const usage = this._usage(scope.kind, scope.key);
            for (const metric of ['cpuMs', 'gpu', 'events']) {
                // Required transforms cannot be deferred to respect these
                // pools. Charging their CPU here would instead starve later
                // optional work (such as the sky clock) every frame. Keep the
                // instance charge and measured profiler timing, while shared
                // CPU pools account only for work they can actually defer.
                if (metric === 'cpuMs' && task.requiredCpu && scope.kind !== 'instance') continue;
                usage[metric] += nonNegative(cost[metric], 0);
            }
        }
    }

    _refund(task, cost = {}) {
        for (const scope of this._scopeDescriptors(task)) {
            const usage = this._usage(scope.kind, scope.key);
            for (const metric of ['cpuMs', 'gpu', 'events']) {
                if (metric === 'cpuMs' && task.requiredCpu && scope.kind !== 'instance') continue;
                usage[metric] = Math.max(0, usage[metric] - nonNegative(cost[metric], 0));
            }
        }
    }

    /**
     * Did this single run exceed a limit BY ITSELF? Charging the task that
     * happened to cross a shared line would punish whoever ran last rather
     * than whoever was expensive, and under many objects that is a lottery
     * every frame. Unscaled limits: the fixed phase's share manages
     * contention and must not redefine what counts as a runaway.
     */
    _exceedsOwnLimits(task, cost = {}) {
        for (const scope of this._scopeDescriptors(task)) {
            for (const metric of ['cpuMs', 'gpu', 'events']) {
                // A task exempt from CPU budgeting cannot be struck for CPU
                // either, or it would be disabled for doing what it must.
                if (metric === 'cpuMs' && task.requiredCpu) continue;
                if (nonNegative(cost[metric], 0) > scope.limits[metric] + Number.EPSILON) {
                    return true;
                }
            }
        }
        return false;
    }

    _queuesHaveCapacity(tasks) {
        const increments = {
            instance: new Map(),
            type: new Map(),
            space: new Map(),
            global: new Map([['global', tasks.length]])
        };
        const add = (kind, key) => increments[kind].set(key, (increments[kind].get(key) || 0) + 1);
        for (const task of tasks) {
            add('instance', task.instanceId);
            add('type', task.type);
            add('space', task.spaceId);
        }
        for (const task of tasks) {
            for (const scope of this._scopeDescriptors(task)) {
                const amount = increments[scope.kind].get(scope.key) || 0;
                if (this._queuedForScope(scope.kind, scope.key) + amount > scope.limits.queue) {
                    return false;
                }
            }
        }
        return true;
    }

    _queuedForScope(kind, key) {
        let count = 0;
        for (const task of this.tasks.values()) {
            if (kind === 'instance' && task.instanceId !== key) continue;
            if (kind === 'type' && task.type !== key) continue;
            if (kind === 'space' && task.spaceId !== key) continue;
            count += task.events.length;
        }
        return count;
    }

    _resetFrameUsage() {
        this.frameUsage = {
            instance: new Map(),
            type: new Map(),
            space: new Map(),
            global: emptyUsage()
        };
    }

    _beginFrameProfiles() {
        for (const profile of this.phaseProfiles.values()) {
            profile.lastCpuMs = 0;
            profile.lastUpdateCount = 0;
            profile.lastSkippedCount = 0;
        }
    }

    _matchingTasks(target) {
        const id = String(target);
        const exact = this.tasks.get(id);
        if (exact) return [exact];
        return [...(this.instanceTasks.get(id) || [])]
            .map((taskId) => this.tasks.get(taskId))
            .filter(Boolean);
    }

    _metricsFor(task) {
        return this.instanceMetrics.get(task.instanceId);
    }

    _makeFrameSnapshot(values) {
        return {
            id: this.frameId,
            frameId: this.frameId,
            realDelta: values.realDelta,
            scaledDelta: values.scaledDelta,
            fixedSteps: values.fixedSteps,
            fixedTick: this.fixedTick,
            interpolationAlpha: values.interpolationAlpha ?? this.accumulator / this.fixedStep,
            droppedTime: values.droppedTime,
            totalDroppedTime: this.totalDroppedTime,
            paused: this.paused,
            timeScale: this.timeScale
        };
    }

    _instanceStatus(tasks, metrics) {
        if (tasks.every((task) => task.disabled)) return 'disabled';
        if (tasks.some((task) => task.status === 'error')) return 'error';
        if (tasks.some((task) => task.status === 'throttled')) return 'throttled';
        if (tasks.every((task) => task.sleeping)) return 'sleeping';
        return metrics.status || 'ready';
    }

    _sumTaskTiming(tasks) {
        const updateCount = tasks.reduce((sum, task) => sum + task.profile.updateCount, 0);
        const totalMs = tasks.reduce((sum, task) => sum + task.profile.totalMs, 0);
        return {
            lastMs: tasks.reduce((sum, task) => sum + task.profile.lastMs, 0),
            averageMs: updateCount ? totalMs / updateCount : 0,
            maxMs: Math.max(0, ...tasks.map((task) => task.profile.maxMs)),
            totalMs
        };
    }

    _limitsSnapshot(task) {
        return Object.fromEntries(this._scopeDescriptors(task).map((scope) => [scope.kind, {
            ...scope.limits
        }]));
    }

    _usageSnapshot(task) {
        return Object.fromEntries(this._scopeDescriptors(task).map((scope) => [scope.kind, {
            ...this._usage(scope.kind, scope.key)
        }]));
    }

    _allUsageSnapshot() {
        const mapToObject = (map) => Object.fromEntries([...map].map(([key, value]) => [key, {
            ...value
        }]));
        return {
            instance: mapToObject(this.frameUsage.instance),
            type: mapToObject(this.frameUsage.type),
            space: mapToObject(this.frameUsage.space),
            global: { ...this.frameUsage.global }
        };
    }

    _aggregateInstances(instances, field) {
        const groups = new Map();
        for (const instance of instances) {
            const key = instance[field];
            if (!groups.has(key)) groups.set(key, {
                id: key,
                instances: 0,
                updateCount: 0,
                cpuMs: 0,
                events: 0,
                networkBytes: 0,
                assetLeases: 0,
                particles: 0,
                drawCalls: 0
            });
            const group = groups.get(key);
            group.instances++;
            group.updateCount += instance.updateCount;
            group.cpuMs += instance.timing.totalMs;
            group.events += instance.events.processed;
            group.networkBytes += instance.network.bytes;
            group.assetLeases += instance.assetLeases;
            group.particles += instance.particles;
            group.drawCalls += instance.drawCalls;
        }
        return [...groups.values()].sort((a, b) =>
            codeUnitCompare(String(a.id), String(b.id)));
    }
}
