// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import {
    CREATOR_RUNTIME_ABI_VERSION,
    cloneCreatorValue,
    creatorSourceUsesDynamicImport,
    creatorValueBytes,
    normalizeCreatorGrants,
    normalizeCreatorQuotas,
    normalizeCreatorState,
    validateCreatorGraph
} from './CreatorRuntimeABI.js';
import { CREATOR_RUNTIME_WORKER_SOURCE } from './CreatorRuntimeWorker.js';

const COMMAND_GRANTS = Object.freeze({
    transform: 'commands.transform',
    'present-transform': 'commands.presentation',
    'release-transform': 'commands.presentation',
    'set-component-property': 'commands.component',
    invoke: 'commands.action',
    emit: 'commands.emit',
    'timer-set': 'timers',
    'timer-clear': 'timers',
    'storage-replace': 'storage'
});
const QUERY_GRANTS = Object.freeze({
    object: 'queries.object',
    objectByLabel: 'queries.object',
    components: 'queries.components',
    player: 'queries.player',
    localTime: 'queries.time',
    raycast: 'queries.physics',
    segmentCast: 'queries.physics',
    sphereCast: 'queries.physics',
    capsuleCast: 'queries.physics',
    boxCast: 'queries.physics',
    overlapSphere: 'queries.physics',
    overlapCapsule: 'queries.physics',
    overlapBox: 'queries.physics'
});

function defaultWorkerFactory(source) {
    if (typeof Worker !== 'function' || typeof Blob !== 'function' || !globalThis.URL?.createObjectURL) {
        throw new Error('This browser does not provide the isolated Worker runtime');
    }
    const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
    try {
        return new Worker(url, { name: 'grid-creator-runtime' });
    } finally {
        URL.revokeObjectURL(url);
    }
}

function diagnosticFrom(error, fallback = {}) {
    if (error?.diagnostic) return { ...fallback, ...error.diagnostic };
    return {
        severity: 'error',
        phase: fallback.phase || 'host',
        message: error?.message || String(error),
        stack: typeof error?.stack === 'string' ? error.stack.slice(0, 16 * 1024) : '',
        ...fallback
    };
}

export class CreatorRuntimeError extends Error {
    constructor(message, { code = 'CREATOR_RUNTIME_ERROR', diagnostic = null } = {}) {
        super(String(message || 'Creator runtime failed'));
        this.name = 'CreatorRuntimeError';
        this.code = code;
        this.diagnostic = cloneCreatorValue(diagnostic, diagnostic);
    }
}

/** A cloneable device-local civil-time sample, never an ambient Worker clock. */
export function creatorLocalTimeSnapshot(epochMilliseconds = Date.now()) {
    const instant = new Date(Number(epochMilliseconds));
    if (!Number.isFinite(instant.getTime())) throw new Error('Device local time is unavailable');
    let timeZone = null;
    try {
        const name = globalThis.Intl?.DateTimeFormat?.().resolvedOptions?.().timeZone;
        if (typeof name === 'string') timeZone = name.slice(0, 128);
    } catch { /* civil time and its numeric UTC offset remain available */ }
    return {
        epochMilliseconds: instant.getTime(),
        year: instant.getFullYear(),
        month: instant.getMonth() + 1,
        day: instant.getDate(),
        weekday: instant.getDay(),
        hours: instant.getHours(),
        minutes: instant.getMinutes(),
        seconds: instant.getSeconds(),
        milliseconds: instant.getMilliseconds(),
        timezoneOffsetMinutes: instant.getTimezoneOffset(),
        timeZone
    };
}

/**
 * Renderer-side controller for one isolated creator worker. The worker can
 * propose cloneable commands and request narrow reads; this host validates
 * quotas and delegates every authoritative operation back to current modules.
 */
export class CreatorRuntimeHost {
    constructor({
        contentHash,
        source = null,
        graph = null,
        properties = {},
        grants = [],
        quotas = {},
        storage = {},
        seed = 1,
        workerFactory = defaultWorkerFactory,
        query = null,
        localTimeNow = () => Date.now(),
        applyCommands = null,
        onDiagnostic = null,
        signal = null
    } = {}) {
        this.contentHash = String(contentHash || '').trim();
        this.source = typeof source === 'string' ? source : null;
        this.graph = graph ? cloneCreatorValue(graph, null) : null;
        this.properties = cloneCreatorValue(properties, {});
        this.grants = normalizeCreatorGrants(grants);
        this.quotas = normalizeCreatorQuotas(quotas);
        this.storage = normalizeCreatorState(storage, this.contentHash);
        this.seed = Number(seed) | 0;
        this.workerFactory = workerFactory;
        this.query = typeof query === 'function' ? query : async () => null;
        this.localTimeNow = typeof localTimeNow === 'function' ? localTimeNow : () => Date.now();
        this.applyCommands = typeof applyCommands === 'function'
            ? applyCommands : async () => true;
        this.onDiagnostic = typeof onDiagnostic === 'function' ? onDiagnostic : null;
        this.signal = signal;
        this.worker = null;
        this.requestSequence = 0;
        this.timerSequence = 0;
        this.pending = new Map();
        this.timers = new Map();
        this.diagnostics = [];
        this.logs = [];
        this.events = [];
        this.pendingCommands = [];
        this.dispatchQueue = Promise.resolve();
        this.eventTimes = [];
        this.started = false;
        this.destroyed = false;
        this.destroying = false;
        this.destroyPromise = null;
        this.killed = false;
        this.paused = false;
        this.state = 'idle';
        this.usage = {
            events: 0,
            commands: 0,
            queries: 0,
            timers: 0,
            droppedEvents: 0,
            lastEventMs: 0
        };
        this._onMessage = (event) => this._handleMessage(event?.data);
        this._onError = (event) => this._kill(new CreatorRuntimeError(
            event?.message || 'Creator worker crashed',
            { code: 'CREATOR_WORKER_CRASH' }
        ));
        this._abort = () => {
            // Runtime-manager teardown calls destroy before aborting its
            // lifecycle signal. Once that ordered teardown has started, let
            // its queued destroy callback own termination instead of racing it.
            if (this.destroying) return;
            this._kill(new CreatorRuntimeError(
                'Creator runtime was cancelled',
                { code: 'CREATOR_RUNTIME_CANCELLED' }
            ));
        };
    }

    async start() {
        if (this.destroyed) throw new CreatorRuntimeError('Creator runtime was destroyed');
        if (this.started) return this.getSnapshot();
        if (!this.contentHash) throw new CreatorRuntimeError('Creator code requires content-hash identity');
        if ((this.source === null) === (this.graph === null)) {
            throw new CreatorRuntimeError('Choose exactly one creator script or visual graph');
        }
        if (this.source !== null) {
            const sourceBytes = typeof TextEncoder === 'function'
                ? new TextEncoder().encode(this.source).byteLength
                : this.source.length * 2;
            if (sourceBytes > this.quotas.maxSourceBytes) {
                throw new CreatorRuntimeError(
                    `Creator source exceeds the ${this.quotas.maxSourceBytes}-byte quota`,
                    { code: 'CREATOR_SOURCE_QUOTA' }
                );
            }
            if (creatorSourceUsesDynamicImport(this.source)) {
                throw new CreatorRuntimeError(
                    'Creator source cannot use dynamic import',
                    { code: 'CREATOR_DYNAMIC_IMPORT_DENIED' }
                );
            }
        } else {
            const validation = validateCreatorGraph(this.graph, this.quotas);
            if (!validation.valid) {
                throw new CreatorRuntimeError(validation.errors.join('; '), {
                    code: 'CREATOR_GRAPH_INVALID',
                    diagnostic: { severity: 'error', phase: 'graph', message: validation.errors.join('; ') }
                });
            }
            this.graph = validation.graph;
        }
        if (creatorValueBytes(this.storage) > this.quotas.maxStorageBytes) {
            throw new CreatorRuntimeError('Creator state exceeds its storage quota', {
                code: 'CREATOR_STORAGE_QUOTA'
            });
        }

        this.state = 'starting';
        this.worker = this.workerFactory(CREATOR_RUNTIME_WORKER_SOURCE);
        if (!this.worker?.postMessage || !this.worker?.terminate) {
            throw new CreatorRuntimeError('Creator worker factory returned an invalid worker');
        }
        this.worker.addEventListener?.('message', this._onMessage);
        this.worker.addEventListener?.('error', this._onError);
        this.signal?.addEventListener?.('abort', this._abort, { once: true });
        try {
            const initialized = await this._request('init', {
                config: {
                    abiVersion: CREATOR_RUNTIME_ABI_VERSION,
                    contentHash: this.contentHash,
                    grants: this.grants,
                    quotas: this.quotas,
                    seed: this.seed,
                    properties: this.properties
                },
                source: this.source,
                graph: this.graph,
                storage: this.storage
            }, this.quotas.initTimeoutMs);
            this.events = Array.isArray(initialized?.events) ? initialized.events : [];
            if (initialized?.storage) {
                this.storage = normalizeCreatorState(initialized.storage, this.contentHash);
                this.pendingCommands.push({ type: 'storage-replace', state: this.storage });
            }
            this.started = true;
            this.state = 'ready';
            return this.getSnapshot();
        } catch (error) {
            this._recordDiagnostic(diagnosticFrom(error, { phase: 'compile' }));
            this._kill(error);
            throw error;
        }
    }

    dispatch(event, payload = null, { depth = 0 } = {}) {
        const task = this.dispatchQueue.catch(() => {}).then(() =>
            this._dispatchNow(event, payload, { depth }));
        this.dispatchQueue = task;
        return task;
    }

    async _dispatchNow(event, payload, { depth = 0 } = {}) {
        if (!this.started || this.destroyed || this.killed) return false;
        if (this.paused) {
            this.usage.droppedEvents++;
            return false;
        }
        if (depth > this.quotas.maxEventDepth) {
            throw this._quotaFailure('Creator event recursion quota exceeded', 'CREATOR_EVENT_DEPTH');
        }
        const now = Date.now();
        this.eventTimes = this.eventTimes.filter((time) => time > now - 1000);
        if (this.eventTimes.length >= this.quotas.maxEventsPerSecond) {
            throw this._quotaFailure('Creator event-rate quota exceeded', 'CREATOR_EVENT_RATE');
        }
        if (creatorValueBytes(payload) > this.quotas.maxMessageBytes) {
            throw this._quotaFailure('Creator event exceeds the message quota', 'CREATOR_MESSAGE_QUOTA');
        }
        this.eventTimes.push(now);
        const startedAt = globalThis.performance?.now?.() ?? Date.now();
        let result;
        try {
            result = await this._request('dispatch', {
                event: String(event || ''),
                payload: cloneCreatorValue(payload, null)
            }, this.quotas.eventTimeoutMs);
            const commands = [
                ...this.pendingCommands.splice(0),
                ...(Array.isArray(result?.commands) ? result.commands : [])
            ];
            if (commands.length > this.quotas.maxCommandsPerEvent) {
                throw this._quotaFailure('Creator command quota exceeded', 'CREATOR_COMMAND_QUOTA');
            }
            if (creatorValueBytes(commands) > this.quotas.maxMessageBytes) {
                throw this._quotaFailure('Creator command batch exceeds the message quota', 'CREATOR_MESSAGE_QUOTA');
            }
            const logs = Array.isArray(result?.logs) ? result.logs : [];
            for (const log of logs) this._recordDiagnostic(log, { log: true });
            await this._applyCommandBatch(commands, { event: String(event || ''), payload, depth });
            this.usage.events++;
            this.usage.commands += commands.length;
            this.usage.queries += Number(result?.queryCount) || 0;
            this.usage.lastEventMs = Math.max(
                0,
                (globalThis.performance?.now?.() ?? Date.now()) - startedAt
            );
            return result?.handled === true || commands.length > 0;
        } catch (error) {
            this._recordDiagnostic(diagnosticFrom(error, { phase: String(event || 'event') }));
            this._kill(error);
            throw error;
        }
    }

    async _applyCommandBatch(commands, metadata) {
        const timerCommands = [];
        const authoritative = [];
        for (const command of commands) {
            if (!command || typeof command !== 'object') {
                throw new CreatorRuntimeError('Creator command batch contains invalid data', {
                    code: 'CREATOR_COMMAND_INVALID'
                });
            }
            const requiredGrant = COMMAND_GRANTS[command.type];
            if (!requiredGrant || !this.grants.includes(requiredGrant)) {
                throw new CreatorRuntimeError(
                    `Creator command '${command.type || 'unknown'}' is not granted`,
                    { code: 'CREATOR_GRANT_DENIED' }
                );
            }
            if (command.type === 'timer-set' || command.type === 'timer-clear') timerCommands.push(command);
            else authoritative.push(command);
            if (command.type === 'storage-replace') {
                const state = normalizeCreatorState(command.state, this.contentHash);
                if (state.contentHash !== this.contentHash
                    || creatorValueBytes(state) > this.quotas.maxStorageBytes) {
                    throw new CreatorRuntimeError('Creator storage command is invalid or over quota', {
                        code: 'CREATOR_STORAGE_QUOTA'
                    });
                }
                this.storage = state;
            }
        }
        if (authoritative.length) await this.applyCommands(authoritative, metadata);
        // Timers only become live after the authoritative transaction succeeds.
        for (const command of timerCommands) this._applyTimerCommand(command, metadata);
    }

    _applyTimerCommand(command, metadata) {
        if (!this.grants.includes('timers')) {
            throw new CreatorRuntimeError("Creator runtime grant 'timers' is required", {
                code: 'CREATOR_GRANT_DENIED'
            });
        }
        if (command.type === 'timer-clear') {
            const timer = this.timers.get(String(command.id));
            if (!timer) return false;
            clearTimeout(timer.handle);
            this.timers.delete(String(command.id));
            this.usage.timers = this.timers.size;
            return true;
        }
        if (this.timers.size >= this.quotas.maxTimers) {
            throw this._quotaFailure('Creator timer quota exceeded', 'CREATOR_TIMER_QUOTA');
        }
        const id = typeof command.id === 'string' && command.id
            ? command.id : `timer-${++this.timerSequence}`;
        const delayMs = Math.max(1, Math.min(86_400_000, Math.round(Number(command.delayMs) || 0)));
        const timer = {
            id,
            name: String(command.name || id).slice(0, 128),
            payload: cloneCreatorValue(command.payload, null),
            repeat: command.repeat === true,
            delayMs,
            depth: Math.max(0, Number(metadata?.depth) || 0)
        };
        const fire = () => {
            if (!timer.repeat) this.timers.delete(id);
            if (this.destroyed || this.killed) return;
            void this.dispatch('timer', {
                id,
                name: timer.name,
                payload: timer.payload
            }, { depth: timer.depth + 1 }).catch(() => {});
            if (timer.repeat && !this.destroyed && !this.killed) {
                timer.handle = setTimeout(fire, timer.delayMs);
            }
            this.usage.timers = this.timers.size;
        };
        const previous = this.timers.get(id);
        if (previous) clearTimeout(previous.handle);
        timer.handle = setTimeout(fire, delayMs);
        this.timers.set(id, timer);
        this.usage.timers = this.timers.size;
        return id;
    }

    async pause() {
        if (!this.started || this.destroyed || this.killed) return false;
        await this._request('pause', {}, this.quotas.eventTimeoutMs);
        this.paused = true;
        this.state = 'paused';
        return true;
    }

    async resume() {
        if (!this.started || this.destroyed || this.killed) return false;
        await this._request('resume', {}, this.quotas.eventTimeoutMs);
        this.paused = false;
        this.state = 'ready';
        return true;
    }

    async inspect() {
        if (!this.started || this.destroyed || this.killed) return this.getSnapshot();
        const value = await this._request('inspect', {}, this.quotas.eventTimeoutMs);
        if (value?.storage) this.storage = normalizeCreatorState(value.storage, this.contentHash);
        this.paused = value?.paused === true;
        return this.getSnapshot();
    }

    getSnapshot() {
        return cloneCreatorValue({
            state: this.state,
            paused: this.paused,
            killed: this.killed,
            abiVersion: CREATOR_RUNTIME_ABI_VERSION,
            contentHash: this.contentHash,
            grants: this.grants,
            events: this.events,
            quotas: this.quotas,
            usage: this.usage,
            storage: this.grants.includes('storage') ? this.storage : null,
            diagnostics: this.diagnostics.slice(-32),
            logs: this.logs.slice(-64)
        }, {});
    }

    async destroy({ dispatchDestroy = false } = {}) {
        if (this.destroyed) return;
        if (this.destroyPromise) return this.destroyPromise;
        this.destroying = true;
        this.destroyPromise = (async () => {
            if (dispatchDestroy && this.started && !this.killed) {
                // Join the same queue as startup and ordinary events so destroy
                // cannot overtake a still-running create/start/update callback.
                try { await this.dispatch('destroy', null, { depth: 0 }); }
                catch { /* the kill path below is the final teardown boundary */ }
            }
            this.destroyed = true;
            this.state = 'destroyed';
            this._terminate(new CreatorRuntimeError('Creator runtime was destroyed', {
                code: 'CREATOR_RUNTIME_DESTROYED'
            }));
        })();
        return this.destroyPromise;
    }

    _request(action, payload, timeoutMs) {
        if (!this.worker || this.destroyed || this.killed) {
            return Promise.reject(new CreatorRuntimeError('Creator worker is unavailable', {
                code: 'CREATOR_WORKER_UNAVAILABLE'
            }));
        }
        const requestId = `host-${++this.requestSequence}`;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(requestId);
                const error = new CreatorRuntimeError(
                    `Creator worker exceeded its ${timeoutMs}-millisecond time quota`,
                    { code: 'CREATOR_TIME_QUOTA' }
                );
                reject(error);
                this._kill(error);
            }, timeoutMs);
            this.pending.set(requestId, { resolve, reject, timer });
            try {
                this.worker.postMessage({ kind: 'host-request', requestId, action, payload });
            } catch (error) {
                clearTimeout(timer);
                this.pending.delete(requestId);
                reject(error);
            }
        });
    }

    _handleMessage(message) {
        if (!message || typeof message !== 'object' || this.destroyed) return;
        if (creatorValueBytes(message) > this.quotas.maxMessageBytes) {
            this._kill(this._quotaFailure(
                'Creator worker response exceeds the message quota',
                'CREATOR_MESSAGE_QUOTA'
            ));
            return;
        }
        if (message.kind === 'worker-response') {
            const pending = this.pending.get(message.requestId);
            if (!pending) return;
            clearTimeout(pending.timer);
            this.pending.delete(message.requestId);
            if (message.ok) pending.resolve(cloneCreatorValue(message.value, null));
            else {
                const error = new CreatorRuntimeError(
                    message.error?.message || 'Creator worker request failed',
                    { code: 'CREATOR_WORKER_REJECTED', diagnostic: message.error }
                );
                pending.reject(error);
            }
            return;
        }
        if (message.kind === 'diagnostic') {
            this._recordDiagnostic(message.diagnostic);
            return;
        }
        if (message.kind === 'query') void this._handleQuery(message);
    }

    async _handleQuery(message) {
        try {
            const requiredGrant = QUERY_GRANTS[message.name];
            if (!requiredGrant || !this.grants.includes(requiredGrant)) {
                throw new CreatorRuntimeError(
                    `Creator query '${message.name || 'unknown'}' is not granted`,
                    { code: 'CREATOR_GRANT_DENIED' }
                );
            }
            if (creatorValueBytes(message.options) > this.quotas.maxMessageBytes) {
                throw new CreatorRuntimeError('Creator query exceeds the message quota', {
                    code: 'CREATOR_MESSAGE_QUOTA'
                });
            }
            const value = message.name === 'localTime'
                ? creatorLocalTimeSnapshot(this.localTimeNow())
                : await this.query(message.name, cloneCreatorValue(message.options, null));
            if (creatorValueBytes(value) > this.quotas.maxMessageBytes) {
                throw new CreatorRuntimeError('Creator query result exceeds the message quota', {
                    code: 'CREATOR_MESSAGE_QUOTA'
                });
            }
            this.worker?.postMessage?.({
                kind: 'query-response', requestId: message.requestId, ok: true,
                value: cloneCreatorValue(value, null)
            });
        } catch (error) {
            this.worker?.postMessage?.({
                kind: 'query-response', requestId: message.requestId, ok: false,
                error: { message: error?.message || String(error) }
            });
        }
    }

    _quotaFailure(message, code) {
        return new CreatorRuntimeError(message, { code });
    }

    _recordDiagnostic(raw, { log = false } = {}) {
        if (!raw || typeof raw !== 'object') return;
        const entry = {
            time: Date.now(),
            severity: String(raw.severity || (log ? 'info' : 'error')),
            phase: String(raw.phase || 'runtime'),
            message: String(raw.message || '').slice(0, 4096),
            source: raw.source && typeof raw.source === 'object'
                ? { line: Number(raw.source.line) || 0, column: Number(raw.source.column) || 0 }
                : null,
            stack: typeof raw.stack === 'string' ? raw.stack.slice(0, 16 * 1024) : ''
        };
        (log || ['debug', 'info', 'warning'].includes(entry.severity)
            ? this.logs : this.diagnostics).push(entry);
        if (this.logs.length > 128) this.logs.splice(0, this.logs.length - 128);
        if (this.diagnostics.length > 64) this.diagnostics.splice(0, this.diagnostics.length - 64);
        this.onDiagnostic?.(cloneCreatorValue(entry, entry));
    }

    _kill(error) {
        if (this.killed || this.destroyed) return;
        this.killed = true;
        this.state = 'killed';
        this._terminate(error instanceof Error ? error : new CreatorRuntimeError(String(error)));
    }

    _terminate(error) {
        for (const timer of this.timers.values()) clearTimeout(timer.handle);
        this.timers.clear();
        this.usage.timers = 0;
        for (const pending of this.pending.values()) {
            clearTimeout(pending.timer);
            pending.reject(error);
        }
        this.pending.clear();
        this.signal?.removeEventListener?.('abort', this._abort);
        try { this.worker?.removeEventListener?.('message', this._onMessage); } catch { /* worker may be dead */ }
        try { this.worker?.removeEventListener?.('error', this._onError); } catch { /* worker may be dead */ }
        try { this.worker?.terminate?.(); } catch { /* worker may be dead */ }
        this.worker = null;
    }
}
