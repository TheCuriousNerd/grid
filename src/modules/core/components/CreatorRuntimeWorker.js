// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
/*
 * This function is stringified into a dedicated Worker. Keep every dependency
 * inside the function: creator source never shares the renderer realm and the
 * only bridge out is the captured, protocol-checked postMessage function.
 */
function creatorWorkerMain() {
    'use strict';

    const ABI_VERSION = 1;
    const nativePostMessage = globalThis.postMessage.bind(globalThis);
    const nativeAddEventListener = globalThis.addEventListener.bind(globalThis);
    const nativeStructuredClone = globalThis.structuredClone.bind(globalThis);
    const NativeFunction = globalThis.Function;
    const NativeTextEncoder = globalThis.TextEncoder;
    const NativePromise = globalThis.Promise;
    const nativeJSONStringify = globalThis.JSON.stringify.bind(globalThis.JSON);
    const handlers = new Map();
    const migrations = new Map();
    const queryRequests = new Map();
    let querySequence = 0;
    let timerSequence = 0;
    let config = null;
    let graph = null;
    let storage = { abiVersion: ABI_VERSION, contentHash: null, stateVersion: 1, data: {} };
    let targetStateVersion = 1;
    let activeRun = null;
    let randomState = 0x6d2b79f5;
    let paused = false;

    const blockedGlobals = [
        'fetch', 'XMLHttpRequest', 'WebSocket', 'WebSocketStream', 'EventSource',
        'WebTransport', 'RTCPeerConnection', 'webkitRTCPeerConnection', 'importScripts',
        'Worker', 'SharedWorker', 'BroadcastChannel', 'indexedDB', 'caches',
        'postMessage', 'addEventListener', 'removeEventListener', 'dispatchEvent',
        'onmessage', 'onmessageerror', 'eval', 'Function',
        'setTimeout', 'setInterval', 'queueMicrotask',
        'requestAnimationFrame', 'cancelAnimationFrame', 'crypto', 'performance', 'Date'
    ];

    function clone(value, fallback = null) {
        try { return nativeStructuredClone(value); } catch { return fallback; }
    }

    function bytes(value) {
        try { return new NativeTextEncoder().encode(nativeJSONStringify(value)).byteLength; }
        catch { return Infinity; }
    }

    function errorPayload(error, phase = 'runtime') {
        const stack = typeof error?.stack === 'string' ? error.stack : '';
        const match = stack.match(/grid-creator-[^:\n]+:(\d+):(\d+)/);
        return {
            severity: 'error',
            phase,
            name: error?.name || 'Error',
            message: error?.message || String(error),
            stack: stack.slice(0, 16 * 1024),
            source: match ? { line: Number(match[1]), column: Number(match[2]) } : null
        };
    }

    function reply(requestId, ok, value = null, error = null) {
        nativePostMessage({ kind: 'worker-response', requestId, ok, value, error });
    }

    function hasGrant(grant) {
        return config?.grants?.includes(grant) === true;
    }

    function requireGrant(grant) {
        if (!hasGrant(grant)) throw new Error(`Creator runtime grant '${grant}' is required`);
    }

    function requireRun() {
        if (!activeRun) throw new Error('Creator commands can only run inside an event handler');
        return activeRun;
    }

    function pushCommand(grant, command) {
        requireGrant(grant);
        const run = requireRun();
        if (run.commands.length >= config.quotas.maxCommandsPerEvent) {
            throw new Error('Creator command quota exceeded');
        }
        const copied = clone(command, null);
        if (!copied || bytes(copied) > config.quotas.maxMessageBytes) {
            throw new Error('Creator command is not cloneable or exceeds the message quota');
        }
        run.commands.push(copied);
        return true;
    }

    function randomNext() {
        randomState = (randomState + 0x6d2b79f5) | 0;
        let value = randomState;
        value = Math.imul(value ^ value >>> 15, value | 1);
        value ^= value + Math.imul(value ^ value >>> 7, value | 61);
        return ((value ^ value >>> 14) >>> 0) / 4294967296;
    }

    function log(level, values) {
        requireGrant('logs');
        const run = activeRun;
        const entry = {
            severity: level,
            phase: run?.event || 'compile',
            message: values.map((value) => {
                if (typeof value === 'string') return value;
                try { return nativeJSONStringify(value); } catch { return String(value); }
            }).join(' ').slice(0, 4096)
        };
        if (run) run.logs.push(entry);
        else nativePostMessage({ kind: 'diagnostic', diagnostic: entry });
    }

    async function query(name, options, grant) {
        requireGrant(grant);
        const run = requireRun();
        if (run.queryCount >= config.quotas.maxQueriesPerEvent) {
            throw new Error('Creator query quota exceeded');
        }
        run.queryCount++;
        const requestId = `query-${++querySequence}`;
        const payload = clone(options, null);
        if (bytes(payload) > config.quotas.maxMessageBytes) {
            throw new Error('Creator query exceeds the message quota');
        }
        return await new NativePromise((resolve, reject) => {
            queryRequests.set(requestId, { resolve, reject });
            nativePostMessage({ kind: 'query', requestId, name, options: payload });
        });
    }

    const api = Object.freeze({
        version: ABI_VERSION,
        get properties() { return clone(config?.properties, {}); },
        on(event, callback) {
            if (typeof event !== 'string' || typeof callback !== 'function') {
                throw new TypeError('grid.on(event, callback) requires an event name and function');
            }
            const name = event.trim();
            if (!name) throw new Error('Creator event name cannot be empty');
            const list = handlers.get(name) || [];
            if (list.length >= 32) throw new Error(`Creator event '${name}' has too many handlers`);
            list.push(callback);
            handlers.set(name, list);
            return true;
        },
        commands: Object.freeze({
            transform: (patch) => pushCommand('commands.transform', { type: 'transform', patch }),
            presentTransform: (patch) => pushCommand('commands.presentation', {
                type: 'present-transform', patch
            }),
            releaseTransform: () => pushCommand('commands.presentation', { type: 'release-transform' }),
            setComponentProperty: (componentId, property, value) =>
                pushCommand('commands.component', {
                    type: 'set-component-property', componentId, property, value
                }),
            invoke: (componentId, action, args = {}) => pushCommand('commands.action', {
                type: 'invoke', componentId, action, args
            }),
            emit: (name, payload = null, target = null) => pushCommand('commands.emit', {
                type: 'emit', name, payload, target
            })
        }),
        queries: Object.freeze({
            object: (id = null) => query('object', { id }, 'queries.object'),
            objectByLabel: (label) => query(
                'objectByLabel', { label }, 'queries.object'),
            components: () => query('components', {}, 'queries.components'),
            player: () => query('player', {}, 'queries.player'),
            localTime: () => query('localTime', {}, 'queries.time'),
            raycast: (options = {}) => query('raycast', options, 'queries.physics'),
            segmentCast: (options = {}) => query('segmentCast', options, 'queries.physics'),
            sphereCast: (options = {}) => query('sphereCast', options, 'queries.physics'),
            capsuleCast: (options = {}) => query('capsuleCast', options, 'queries.physics'),
            boxCast: (options = {}) => query('boxCast', options, 'queries.physics'),
            overlapSphere: (options = {}) => query('overlapSphere', options, 'queries.physics'),
            overlapCapsule: (options = {}) => query('overlapCapsule', options, 'queries.physics'),
            overlapBox: (options = {}) => query('overlapBox', options, 'queries.physics')
        }),
        timers: Object.freeze({
            set(name, delayMs, payload = null, options = {}) {
                const id = typeof options?.id === 'string' && options.id
                    ? options.id : `timer-${++timerSequence}`;
                pushCommand('timers', {
                    type: 'timer-set', id, name, delayMs, payload, repeat: options?.repeat === true
                });
                return id;
            },
            clear: (id) => pushCommand('timers', { type: 'timer-clear', id })
        }),
        random: Object.freeze({
            next() { requireGrant('random'); return randomNext(); },
            integer(minimum, maximum) {
                requireGrant('random');
                const min = Math.ceil(Number(minimum));
                const max = Math.floor(Number(maximum));
                if (!Number.isFinite(min) || !Number.isFinite(max) || max < min) {
                    throw new Error('random.integer requires a finite ascending range');
                }
                return min + Math.floor(randomNext() * (max - min + 1));
            }
        }),
        storage: Object.freeze({
            defineVersion(version, migrationMap = {}) {
                requireGrant('storage');
                const nextVersion = Number(version);
                if (!Number.isSafeInteger(nextVersion) || nextVersion < 1 || nextVersion > 1_000_000) {
                    throw new Error('Storage version must be a positive safe integer');
                }
                targetStateVersion = nextVersion;
                for (const [from, migrate] of Object.entries(migrationMap || {})) {
                    if (typeof migrate === 'function') migrations.set(Number(from), migrate);
                }
            },
            get(key, fallback = null) {
                requireGrant('storage');
                const value = storage.data?.[String(key)];
                return value === undefined ? clone(fallback, fallback) : clone(value, fallback);
            },
            snapshot() { requireGrant('storage'); return clone(storage.data, {}); },
            set(key, value) {
                requireGrant('storage');
                requireRun();
                const next = clone(value, null);
                if (value !== null && next === null) throw new Error('Storage value is not cloneable');
                storage.data[String(key)] = next;
                if (bytes(storage) > config.quotas.maxStorageBytes) {
                    delete storage.data[String(key)];
                    throw new Error('Creator storage quota exceeded');
                }
                activeRun.storageChanged = true;
                return true;
            },
            delete(key) {
                requireGrant('storage');
                requireRun();
                const removed = delete storage.data[String(key)];
                if (removed) activeRun.storageChanged = true;
                return removed;
            }
        }),
        logs: Object.freeze({
            debug: (...values) => log('debug', values),
            info: (...values) => log('info', values),
            warn: (...values) => log('warning', values),
            error: (...values) => log('error', values)
        })
    });

    function hardenRealm() {
        const blockProperty = (key) => {
            let target = globalThis;
            while (target) {
                const descriptor = Object.getOwnPropertyDescriptor(target, key);
                if (descriptor) {
                    try {
                        if (descriptor.configurable) {
                            Object.defineProperty(target, key, {
                                value: undefined, writable: false, configurable: false
                            });
                        } else if ('writable' in descriptor && descriptor.writable) {
                            Object.defineProperty(target, key, {
                                ...descriptor, value: undefined, writable: false
                            });
                        }
                    } catch { /* continue shadowing the remaining chain */ }
                }
                target = Object.getPrototypeOf(target);
            }
            try {
                Object.defineProperty(globalThis, key, {
                    value: undefined, writable: false, configurable: false
                });
            } catch { /* an existing inert binding is sufficient */ }
        };
        for (const key of blockedGlobals) {
            blockProperty(key);
        }
        try {
            Object.defineProperty(Math, 'random', {
                value: randomNext, writable: false, configurable: false
            });
        } catch { /* grid.random remains the documented deterministic source */ }
        try {
            Object.defineProperty(globalThis, 'console', {
                value: Object.freeze({
                    debug: (...values) => log('debug', values),
                    log: (...values) => log('info', values),
                    info: (...values) => log('info', values),
                    warn: (...values) => log('warning', values),
                    error: (...values) => log('error', values)
                }),
                writable: false,
                configurable: false
            });
        } catch { /* console is diagnostic only */ }
        // Creator source shares no objects with the renderer, but it does share
        // this Worker's intrinsics with the trusted protocol wrapper. Freeze
        // the security-relevant bindings so prototype pollution cannot turn a
        // denied grant into an accepted command or corrupt message validation.
        const codeConstructors = [
            NativeFunction,
            Object.getPrototypeOf(async function () {}).constructor,
            Object.getPrototypeOf(function* () {}).constructor,
            Object.getPrototypeOf(async function* () {}).constructor
        ];
        for (const constructor of codeConstructors) {
            try {
                Object.defineProperty(constructor.prototype, 'constructor', {
                    value: undefined, writable: false, configurable: false
                });
                Object.freeze(constructor.prototype);
                Object.freeze(constructor);
            } catch { /* an already-frozen constructor remains unavailable globally */ }
        }
        const bindings = {
            Object, Array, Map, Set, WeakMap, WeakSet, Promise,
            Error, TypeError, RangeError, SyntaxError, RegExp,
            String, Number, Boolean, BigInt, Symbol,
            JSON, Reflect, Math, TextEncoder, structuredClone
        };
        for (const [name, value] of Object.entries(bindings)) {
            try {
                if (value?.prototype) Object.freeze(value.prototype);
                if (value && (typeof value === 'object' || typeof value === 'function')) {
                    Object.freeze(value);
                }
                Object.defineProperty(globalThis, name, {
                    value, writable: false, configurable: false
                });
            } catch { /* a host-frozen intrinsic is already safe */ }
        }
    }

    function resolveGraphValue(value, context) {
        if (Array.isArray(value)) return value.map((entry) => resolveGraphValue(entry, context));
        if (!value || typeof value !== 'object') return value;
        if (value.from === 'event' || value.from === 'variables' || value.from === 'storage') {
            const root = value.from === 'event' ? context.event
                : value.from === 'variables' ? context.variables : storage.data;
            const segments = Array.isArray(value.path)
                ? value.path : String(value.path || '').split('.').filter(Boolean);
            let cursor = root;
            for (const segment of segments) cursor = cursor?.[segment];
            return clone(cursor, null);
        }
        return Object.fromEntries(Object.entries(value)
            .map(([key, entry]) => [key, resolveGraphValue(entry, context)]));
    }

    async function runGraph(entryId, event) {
        const byId = new Map(graph.nodes.map((node) => [node.id, node]));
        const variables = {};
        let nextId = byId.get(entryId)?.next || null;
        let steps = 0;
        while (nextId) {
            if (++steps > config.quotas.maxGraphSteps) throw new Error('Visual graph step quota exceeded');
            const node = byId.get(nextId);
            if (!node) throw new Error(`Visual graph node '${nextId}' is missing`);
            const context = { event, variables };
            const args = resolveGraphValue(node.args ?? {}, context);
            if (node.type === 'command') {
                const [scope, method] = String(node.command).split('.');
                const fn = api[scope]?.[method];
                if (typeof fn !== 'function') throw new Error(`Visual graph command '${node.command}' is unavailable`);
                const values = Array.isArray(args) ? args : [args];
                fn(...values);
                nextId = node.next || null;
            } else if (node.type === 'query') {
                const [scope, method] = String(node.query).split('.');
                const fn = api[scope]?.[method];
                if (typeof fn !== 'function') throw new Error(`Visual graph query '${node.query}' is unavailable`);
                const values = Array.isArray(args) ? args : [args];
                const result = await fn(...values);
                if (typeof node.assign === 'string' && node.assign) variables[node.assign] = result;
                nextId = node.next || null;
            } else if (node.type === 'branch') {
                const actual = resolveGraphValue(node.value, context);
                const expected = resolveGraphValue(node.equals, context);
                nextId = Object.is(actual, expected) ? node.then || null : node.else || null;
            } else {
                throw new Error(`Visual graph node '${node.id}' cannot execute here`);
            }
        }
    }

    function registerGraphHandlers() {
        for (const node of graph.nodes) {
            if (node.type !== 'event') continue;
            api.on(node.event, (event) => runGraph(node.id, event));
        }
    }

    function migrateStorage() {
        if (!hasGrant('storage')) return false;
        const before = storage.stateVersion;
        while (storage.stateVersion < targetStateVersion) {
            const migrate = migrations.get(storage.stateVersion);
            if (typeof migrate !== 'function') {
                throw new Error(`Missing storage migration from version ${storage.stateVersion}`);
            }
            const next = migrate(clone(storage.data, {}));
            if (!next || typeof next !== 'object' || Array.isArray(next)) {
                throw new Error(`Storage migration from version ${storage.stateVersion} returned invalid data`);
            }
            storage.data = clone(next, {});
            storage.stateVersion++;
            if (bytes(storage) > config.quotas.maxStorageBytes) {
                throw new Error('Migrated creator storage exceeds its quota');
            }
        }
        if (storage.stateVersion > targetStateVersion) {
            throw new Error(
                `Creator storage version ${storage.stateVersion} is newer than requested version ${targetStateVersion}`
            );
        }
        return before !== storage.stateVersion;
    }

    async function initialize(payload) {
        config = clone(payload.config, null);
        if (!config || config.abiVersion !== ABI_VERSION) {
            throw new Error(`Creator runtime ABI ${payload?.config?.abiVersion || 'unknown'} is unsupported`);
        }
        randomState = Number(config.seed) | 0;
        storage = clone(payload.storage, storage);
        storage.abiVersion = ABI_VERSION;
        const identityChanged = storage.contentHash !== config.contentHash;
        storage.contentHash = config.contentHash;
        storage.data ||= {};
        hardenRealm();
        if (typeof payload.source === 'string') {
            const sourceName = `grid-creator-${String(config.contentHash).replace(/[^a-z0-9_-]/gi, '_')}.js`;
            const factory = new NativeFunction(
                'grid',
                `"use strict";\n${payload.source}\n//# sourceURL=${sourceName}`
            );
            const returned = factory(api);
            if (returned && typeof returned.then === 'function') await returned;
        } else if (payload.graph && typeof payload.graph === 'object') {
            graph = clone(payload.graph, null);
            registerGraphHandlers();
        } else {
            throw new Error('Creator runtime requires JavaScript source or a visual graph');
        }
        const migrated = migrateStorage();
        return {
            events: [...handlers.keys()].sort(),
            storage: migrated || identityChanged ? clone(storage, null) : null
        };
    }

    async function dispatch(payload) {
        if (paused) return { paused: true, commands: [], logs: [] };
        const event = String(payload.event || '').trim();
        const callbacks = handlers.get(event) || [];
        activeRun = { event, commands: [], logs: [], queryCount: 0, storageChanged: false };
        try {
            for (const callback of callbacks) await callback(clone(payload.payload, null));
            if (activeRun.storageChanged) {
                if (activeRun.commands.length >= config.quotas.maxCommandsPerEvent) {
                    throw new Error('Creator command quota exceeded while committing storage');
                }
                activeRun.commands.push({ type: 'storage-replace', state: clone(storage, null) });
            }
            return {
                handled: callbacks.length > 0,
                commands: activeRun.commands,
                logs: activeRun.logs,
                queryCount: activeRun.queryCount
            };
        } finally {
            activeRun = null;
        }
    }

    nativeAddEventListener('message', async (event) => {
        const message = event?.data;
        if (!message || typeof message !== 'object') return;
        if (message.kind === 'query-response') {
            const request = queryRequests.get(message.requestId);
            if (!request) return;
            queryRequests.delete(message.requestId);
            if (message.ok) request.resolve(clone(message.value, null));
            else request.reject(new Error(message.error?.message || 'Creator query failed'));
            return;
        }
        if (message.kind !== 'host-request' || typeof message.requestId !== 'string') return;
        try {
            let value;
            if (message.action === 'init') value = await initialize(message.payload || {});
            else if (message.action === 'dispatch') value = await dispatch(message.payload || {});
            else if (message.action === 'pause') {
                paused = true;
                value = { paused };
            } else if (message.action === 'resume') {
                paused = false;
                value = { paused };
            } else if (message.action === 'inspect') {
                value = {
                    paused,
                    events: [...handlers.keys()].sort(),
                    storage: hasGrant('storage') ? clone(storage, null) : null
                };
            } else {
                throw new Error(`Unknown creator worker action '${message.action}'`);
            }
            reply(message.requestId, true, value);
        } catch (error) {
            reply(message.requestId, false, null, errorPayload(
                error,
                message.action === 'init' ? 'compile' : message.payload?.event || message.action
            ));
        }
    });
}

export const CREATOR_RUNTIME_WORKER_SOURCE = `(${creatorWorkerMain.toString()})();`;
