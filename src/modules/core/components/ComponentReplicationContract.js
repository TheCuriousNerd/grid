// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
/**
 * Versioned component-runtime replication contract.
 *
 * This module is deliberately independent from the component registry and the
 * network module. Trusted component definitions opt into the contract, while
 * ComponentReplicationManager supplies transport, authority, ordering, and
 * budgets through dependency injection.
 */

export const COMPONENT_REPLICATION_PROTOCOL_VERSION = 1;

export const ReplicationMode = Object.freeze({
    AUTHORED_CONFIGURATION: 'authored-configuration',
    OWNER_AUTHORED_COMMAND: 'owner-authored-command',
    AUTHORITATIVE_STATE: 'authoritative-state',
    TRANSIENT_EVENT: 'transient-event',
    PREDICTED_PRESENTATION: 'predicted-presentation',
    LOCAL_ONLY: 'local-only'
});

export const COMPONENT_REPLICATION_MODES = Object.freeze(
    Object.values(ReplicationMode)
);

export const RuntimeAuthorityPolicy = Object.freeze({
    LAYER_OWNER: 'layer-owner',
    OBJECT_OWNER: 'object-owner',
    DESIGNATED: 'designated'
});

export const RUNTIME_AUTHORITY_POLICIES = Object.freeze(
    Object.values(RuntimeAuthorityPolicy)
);

export const RuntimeCommandAccess = Object.freeze({
    OWNER: 'owner',
    AUTHORITY: 'authority',
    PERMITTED: 'permitted'
});

const RUNTIME_MODES = new Set([
    ReplicationMode.LOCAL_ONLY,
    ReplicationMode.AUTHORITATIVE_STATE,
    ReplicationMode.PREDICTED_PRESENTATION
]);
const COMMAND_MODES = new Set([
    ReplicationMode.LOCAL_ONLY,
    ReplicationMode.OWNER_AUTHORED_COMMAND
]);
const EVENT_MODES = new Set([
    ReplicationMode.LOCAL_ONLY,
    ReplicationMode.TRANSIENT_EVENT
]);
const MODE_SET = new Set(COMPONENT_REPLICATION_MODES);
const AUTHORITY_SET = new Set(RUNTIME_AUTHORITY_POLICIES);
const COMMAND_ACCESS_SET = new Set(Object.values(RuntimeCommandAccess));

export const DEFAULT_REPLICATION_BUDGETS = Object.freeze({
    maxStateBytes: 32 * 1024,
    maxDeltaBytes: 16 * 1024,
    maxEventBytes: 8 * 1024,
    maxCommandBytes: 8 * 1024,
    maxPacketBytes: 64 * 1024,
    maxMessagesPerSecond: 20,
    maxBytesPerSecond: 128 * 1024,
    messageBurst: 40,
    byteBurst: 256 * 1024,
    maxQueuedPackets: 128,
    maxPendingPredictions: 64
});

export const DEFAULT_COMPONENT_REPLICATION = Object.freeze({
    version: COMPONENT_REPLICATION_PROTOCOL_VERSION,
    fields: Object.freeze({ '*': ReplicationMode.AUTHORED_CONFIGURATION }),
    runtime: Object.freeze({
        mode: ReplicationMode.LOCAL_ONLY,
        authority: RuntimeAuthorityPolicy.LAYER_OWNER,
        stateVersion: 1,
        snapshotHz: 0,
        interpolationDelayMs: 100,
        prediction: false,
        budgets: DEFAULT_REPLICATION_BUDGETS
    }),
    commands: Object.freeze({}),
    events: Object.freeze({})
});

const RUNTIME_HOOK_NAMES = Object.freeze([
    'isActive',
    'captureState',
    'validateState',
    'applyState',
    'reduceDelta',
    'interpolateState',
    'validateCommand',
    'executeCommand',
    'predictCommand',
    'reconcilePrediction',
    'applyEvent',
    'measureDivergence'
]);

function isPlainObject(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

function cloneValue(value, fallback = null) {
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

function deepFreeze(value, seen = new WeakSet()) {
    if (!value || typeof value !== 'object' || seen.has(value)) return value;
    seen.add(value);
    for (const child of Object.values(value)) deepFreeze(child, seen);
    return Object.freeze(value);
}

function finiteNumber(value, fallback, minimum, maximum, path) {
    const numeric = value === undefined ? fallback : Number(value);
    if (!Number.isFinite(numeric) || numeric < minimum || numeric > maximum) {
        throw new ComponentReplicationContractError(
            `${path} must be between ${minimum} and ${maximum}`,
            path
        );
    }
    return numeric;
}

function positiveInteger(value, fallback, maximum, path) {
    const numeric = value === undefined ? fallback : Number(value);
    if (!Number.isSafeInteger(numeric) || numeric < 1 || numeric > maximum) {
        throw new ComponentReplicationContractError(
            `${path} must be a positive integer no greater than ${maximum}`,
            path
        );
    }
    return numeric;
}

function boundedInteger(value, fallback, minimum, maximum, path) {
    const numeric = value === undefined ? fallback : Number(value);
    if (!Number.isSafeInteger(numeric) || numeric < minimum || numeric > maximum) {
        throw new ComponentReplicationContractError(
            `${path} must be an integer between ${minimum} and ${maximum}`,
            path
        );
    }
    return numeric;
}

function requireMode(value, allowed, path) {
    if (!MODE_SET.has(value) || !allowed.has(value)) {
        throw new ComponentReplicationContractError(
            `${path} has unsupported replication mode '${String(value)}'`,
            path
        );
    }
    return value;
}

function normalizeBudgets(raw = {}) {
    if (!isPlainObject(raw)) {
        throw new ComponentReplicationContractError(
            'replication.runtime.budgets must be an object',
            'replication.runtime.budgets'
        );
    }
    const defaults = DEFAULT_REPLICATION_BUDGETS;
    const result = {
        maxStateBytes: positiveInteger(
            raw.maxStateBytes, defaults.maxStateBytes, 1024 * 1024,
            'replication.runtime.budgets.maxStateBytes'),
        maxDeltaBytes: positiveInteger(
            raw.maxDeltaBytes, defaults.maxDeltaBytes, 1024 * 1024,
            'replication.runtime.budgets.maxDeltaBytes'),
        maxEventBytes: positiveInteger(
            raw.maxEventBytes, defaults.maxEventBytes, 256 * 1024,
            'replication.runtime.budgets.maxEventBytes'),
        maxCommandBytes: positiveInteger(
            raw.maxCommandBytes, defaults.maxCommandBytes, 256 * 1024,
            'replication.runtime.budgets.maxCommandBytes'),
        maxPacketBytes: positiveInteger(
            raw.maxPacketBytes, defaults.maxPacketBytes, defaults.maxPacketBytes,
            'replication.runtime.budgets.maxPacketBytes'),
        maxMessagesPerSecond: positiveInteger(
            raw.maxMessagesPerSecond, defaults.maxMessagesPerSecond, 1000,
            'replication.runtime.budgets.maxMessagesPerSecond'),
        maxBytesPerSecond: positiveInteger(
            raw.maxBytesPerSecond, defaults.maxBytesPerSecond, 8 * 1024 * 1024,
            'replication.runtime.budgets.maxBytesPerSecond'),
        messageBurst: positiveInteger(
            raw.messageBurst, defaults.messageBurst, 2000,
            'replication.runtime.budgets.messageBurst'),
        byteBurst: positiveInteger(
            raw.byteBurst, defaults.byteBurst, 16 * 1024 * 1024,
            'replication.runtime.budgets.byteBurst'),
        maxQueuedPackets: positiveInteger(
            raw.maxQueuedPackets, defaults.maxQueuedPackets, 4096,
            'replication.runtime.budgets.maxQueuedPackets'),
        maxPendingPredictions: positiveInteger(
            raw.maxPendingPredictions, defaults.maxPendingPredictions, 1024,
            'replication.runtime.budgets.maxPendingPredictions')
    };
    for (const key of ['maxStateBytes', 'maxDeltaBytes', 'maxEventBytes', 'maxCommandBytes']) {
        if (result[key] > result.maxPacketBytes) {
            throw new ComponentReplicationContractError(
                `replication.runtime.budgets.${key} cannot exceed maxPacketBytes`,
                `replication.runtime.budgets.${key}`
            );
        }
    }
    return result;
}

function normalizeRuntime(rawRuntime = {}) {
    const source = typeof rawRuntime === 'string'
        ? { mode: rawRuntime }
        : rawRuntime === undefined ? {} : rawRuntime;
    if (!isPlainObject(source)) {
        throw new ComponentReplicationContractError(
            'replication.runtime must be a mode or object',
            'replication.runtime'
        );
    }
    const mode = requireMode(
        source.mode ?? ReplicationMode.LOCAL_ONLY,
        RUNTIME_MODES,
        'replication.runtime.mode'
    );
    const authority = source.authority ?? RuntimeAuthorityPolicy.LAYER_OWNER;
    if (!AUTHORITY_SET.has(authority)) {
        throw new ComponentReplicationContractError(
            `replication.runtime.authority has unsupported policy '${String(authority)}'`,
            'replication.runtime.authority'
        );
    }

    const runtime = {
        mode,
        authority,
        stateVersion: positiveInteger(
            source.stateVersion, 1, Number.MAX_SAFE_INTEGER,
            'replication.runtime.stateVersion'),
        snapshotHz: finiteNumber(
            source.snapshotHz,
            mode === ReplicationMode.LOCAL_ONLY ? 0 : 10,
            0,
            60,
            'replication.runtime.snapshotHz'
        ),
        interpolationDelayMs: boundedInteger(
            source.interpolationDelayMs, 100, 0, 5000,
            'replication.runtime.interpolationDelayMs'),
        prediction: source.prediction === undefined
            ? mode === ReplicationMode.PREDICTED_PRESENTATION
            : source.prediction === true,
        budgets: normalizeBudgets(source.budgets || {})
    };

    for (const name of RUNTIME_HOOK_NAMES) {
        const hook = source[name];
        if (hook !== undefined && typeof hook !== 'function') {
            throw new ComponentReplicationContractError(
                `replication.runtime.${name} must be a function`,
                `replication.runtime.${name}`
            );
        }
        if (hook) runtime[name] = hook;
    }

    if (mode !== ReplicationMode.LOCAL_ONLY) {
        for (const hookName of ['captureState', 'applyState']) {
            if (typeof runtime[hookName] !== 'function') {
                throw new ComponentReplicationContractError(
                    `replication.runtime.${hookName} is required for ${mode}`,
                    `replication.runtime.${hookName}`
                );
            }
        }
        if (runtime.snapshotHz <= 0) {
            throw new ComponentReplicationContractError(
                'A shared runtime requires snapshotHz greater than zero',
                'replication.runtime.snapshotHz'
            );
        }
    }
    if (runtime.prediction && typeof runtime.reconcilePrediction !== 'function') {
        throw new ComponentReplicationContractError(
            'Predicted presentation requires reconcilePrediction',
            'replication.runtime.reconcilePrediction'
        );
    }
    if (runtime.prediction && mode !== ReplicationMode.PREDICTED_PRESENTATION) {
        throw new ComponentReplicationContractError(
            'Only predicted-presentation runtime mode can enable network prediction',
            'replication.runtime.prediction'
        );
    }
    if (mode === ReplicationMode.PREDICTED_PRESENTATION && !runtime.prediction) {
        throw new ComponentReplicationContractError(
            'Predicted-presentation runtime mode requires prediction to be enabled',
            'replication.runtime.prediction'
        );
    }
    return runtime;
}

function normalizeFields(rawFields, propertySchema) {
    const source = rawFields === undefined ? {} : rawFields;
    if (!isPlainObject(source)) {
        throw new ComponentReplicationContractError(
            'replication.fields must be an object',
            'replication.fields'
        );
    }
    const properties = isPlainObject(propertySchema) ? propertySchema : {};
    const fields = {
        '*': requireMode(
            source['*'] ?? ReplicationMode.AUTHORED_CONFIGURATION,
            MODE_SET,
            'replication.fields.*'
        )
    };

    for (const [name, schema] of Object.entries(properties)) {
        const schemaMode = isPlainObject(schema)
            ? schema.replicationMode ?? (typeof schema.replication === 'string' ? schema.replication : undefined)
            : undefined;
        const mode = source[name] ?? schemaMode;
        if (mode !== undefined) {
            fields[name] = requireMode(mode, MODE_SET, `replication.fields.${name}`);
        }
    }
    for (const [path, mode] of Object.entries(source)) {
        if (path === '*') continue;
        const root = path.split(/[.[{<]/, 1)[0];
        if (!Object.prototype.hasOwnProperty.call(properties, root)) {
            throw new ComponentReplicationContractError(
                `replication.fields.${path} does not match a declared property`,
                `replication.fields.${path}`
            );
        }
        fields[path] = requireMode(mode, MODE_SET, `replication.fields.${path}`);
    }
    return fields;
}

function normalizeCommands(rawCommands, runtime) {
    const source = rawCommands === undefined ? {} : rawCommands;
    if (!isPlainObject(source)) {
        throw new ComponentReplicationContractError(
            'replication.commands must be an object',
            'replication.commands'
        );
    }
    const commands = {};
    for (const [name, raw] of Object.entries(source)) {
        if (!name.trim()) {
            throw new ComponentReplicationContractError(
                'Replication command names cannot be empty',
                'replication.commands'
            );
        }
        const descriptor = typeof raw === 'string' ? { mode: raw } : raw;
        if (!isPlainObject(descriptor)) {
            throw new ComponentReplicationContractError(
                `replication.commands.${name} must be a mode or object`,
                `replication.commands.${name}`
            );
        }
        const mode = requireMode(
            descriptor.mode ?? ReplicationMode.OWNER_AUTHORED_COMMAND,
            COMMAND_MODES,
            `replication.commands.${name}.mode`
        );
        if (mode === ReplicationMode.OWNER_AUTHORED_COMMAND
            && typeof runtime.executeCommand !== 'function') {
            throw new ComponentReplicationContractError(
                `replication.commands.${name} requires runtime.executeCommand`,
                `replication.commands.${name}`
            );
        }
        const allow = descriptor.allow ?? RuntimeCommandAccess.OWNER;
        if (!COMMAND_ACCESS_SET.has(allow)) {
            throw new ComponentReplicationContractError(
                `replication.commands.${name}.allow is unsupported`,
                `replication.commands.${name}.allow`
            );
        }
        const predict = descriptor.predict === true;
        if (predict && !runtime.prediction) {
            throw new ComponentReplicationContractError(
                `replication.commands.${name} requests prediction on a non-predicted runtime`,
                `replication.commands.${name}.predict`
            );
        }
        if (predict && typeof runtime.predictCommand !== 'function') {
            throw new ComponentReplicationContractError(
                `replication.commands.${name} requires runtime.predictCommand`,
                `replication.commands.${name}.predict`
            );
        }
        commands[name] = {
            mode,
            allow,
            predict,
            maxBytes: positiveInteger(
                descriptor.maxBytes,
                runtime.budgets.maxCommandBytes,
                runtime.budgets.maxPacketBytes,
                `replication.commands.${name}.maxBytes`
            )
        };
    }
    return commands;
}

function normalizeEvents(rawEvents, runtime) {
    const source = rawEvents === undefined ? {} : rawEvents;
    if (!isPlainObject(source)) {
        throw new ComponentReplicationContractError(
            'replication.events must be an object',
            'replication.events'
        );
    }
    const events = {};
    for (const [name, raw] of Object.entries(source)) {
        if (!name.trim()) {
            throw new ComponentReplicationContractError(
                'Replication event names cannot be empty',
                'replication.events'
            );
        }
        const descriptor = typeof raw === 'string' ? { mode: raw } : raw;
        if (!isPlainObject(descriptor)) {
            throw new ComponentReplicationContractError(
                `replication.events.${name} must be a mode or object`,
                `replication.events.${name}`
            );
        }
        const mode = requireMode(
            descriptor.mode ?? ReplicationMode.TRANSIENT_EVENT,
            EVENT_MODES,
            `replication.events.${name}.mode`
        );
        events[name] = {
            mode,
            reliable: descriptor.reliable !== false,
            maxBytes: positiveInteger(
                descriptor.maxBytes,
                runtime.budgets.maxEventBytes,
                runtime.budgets.maxPacketBytes,
                `replication.events.${name}.maxBytes`
            )
        };
    }
    return events;
}

export class ComponentReplicationContractError extends Error {
    constructor(message, path = 'replication') {
        super(message);
        this.name = 'ComponentReplicationContractError';
        this.code = 'COMPONENT_REPLICATION_CONTRACT_INVALID';
        this.path = path;
    }
}

/**
 * Validate and normalize a full component definition or a replication
 * descriptor. The normalized descriptor is immutable and safe to cache.
 */
export function normalizeComponentReplicationDefinition(definition, options = {}) {
    const isFullDefinition = isPlainObject(definition)
        && (Object.prototype.hasOwnProperty.call(definition, 'propertySchema')
            || Object.prototype.hasOwnProperty.call(definition, 'replication'));
    const source = isFullDefinition ? definition.replication || {} : definition || {};
    if (!isPlainObject(source)) {
        throw new ComponentReplicationContractError(
            'Component replication must be an object',
            'replication'
        );
    }
    const version = positiveInteger(
        source.version,
        COMPONENT_REPLICATION_PROTOCOL_VERSION,
        COMPONENT_REPLICATION_PROTOCOL_VERSION,
        'replication.version'
    );
    const runtime = normalizeRuntime(source.runtime || {});
    const propertySchema = options.propertySchema
        || (isFullDefinition ? definition.propertySchema : null)
        || {};
    const normalized = {
        version,
        fields: normalizeFields(source.fields, propertySchema),
        runtime,
        commands: normalizeCommands(source.commands, runtime),
        events: normalizeEvents(source.events, runtime)
    };
    if (runtime.mode === ReplicationMode.LOCAL_ONLY) {
        const sharedCommand = Object.values(normalized.commands).some(
            (command) => command.mode !== ReplicationMode.LOCAL_ONLY);
        const sharedEvent = Object.values(normalized.events).some(
            (event) => event.mode !== ReplicationMode.LOCAL_ONLY);
        if (sharedCommand || sharedEvent) {
            throw new ComponentReplicationContractError(
                'A local-only runtime cannot declare shared commands or events',
                sharedCommand ? 'replication.commands' : 'replication.events'
            );
        }
    }
    return deepFreeze(normalized);
}

export function validateComponentReplicationDefinition(definition, options = {}) {
    try {
        return {
            valid: true,
            replication: normalizeComponentReplicationDefinition(definition, options),
            errors: []
        };
    } catch (error) {
        if (!(error instanceof ComponentReplicationContractError)) throw error;
        return {
            valid: false,
            replication: null,
            errors: [{ path: error.path, message: error.message, code: error.code }]
        };
    }
}

export function isComponentReplicationMode(value) {
    return MODE_SET.has(value);
}

/** Resolve an exact/nested field path, then its ancestors, then the wildcard. */
export function replicationModeForField(replication, rawPath) {
    const fields = replication?.fields || DEFAULT_COMPONENT_REPLICATION.fields;
    const path = Array.isArray(rawPath) ? rawPath.join('.') : String(rawPath || '');
    let cursor = path;
    while (cursor) {
        if (fields[cursor]) return fields[cursor];
        const next = cursor.replace(/(?:\.[^.]+|\[[^\]]*\]|\{[^}]*\}|<[^>]*>)$/, '');
        if (next === cursor) break;
        cursor = next;
    }
    const root = path.split(/[.[{<]/, 1)[0];
    return fields[root] || fields['*'] || ReplicationMode.AUTHORED_CONFIGURATION;
}

function requiredIdentityString(value, path, maximum = 512) {
    const text = typeof value === 'string' ? value.trim() : '';
    if (!text || text.length > maximum) {
        throw new ComponentReplicationContractError(
            `${path} must be a non-empty string no longer than ${maximum} characters`,
            path
        );
    }
    return text;
}

/**
 * Stable wire identity. targetId is always the owner's wire ID, never a local
 * visiting-layer collision-remapped ID.
 */
export function createSimulationIdentity(raw = {}) {
    if (!isPlainObject(raw)) {
        throw new ComponentReplicationContractError(
            'Simulation identity must be an object',
            'identity'
        );
    }
    const version = raw.version ?? raw.protocolVersion ?? COMPONENT_REPLICATION_PROTOCOL_VERSION;
    if (version !== COMPONENT_REPLICATION_PROTOCOL_VERSION) {
        throw new ComponentReplicationContractError(
            `Unsupported simulation identity version '${String(version)}'`,
            'identity.version'
        );
    }
    const targetKind = raw.targetKind === 'space' ? 'space'
        : raw.targetKind === 'object' ? 'object' : null;
    if (!targetKind) {
        throw new ComponentReplicationContractError(
            'identity.targetKind must be object or space',
            'identity.targetKind'
        );
    }
    const layerId = Number(raw.layerId);
    if (!Number.isSafeInteger(layerId) || layerId < -1) {
        throw new ComponentReplicationContractError(
            'identity.layerId must be an integer greater than or equal to -1',
            'identity.layerId'
        );
    }
    const identity = {
        version: COMPONENT_REPLICATION_PROTOCOL_VERSION,
        layerOwner: requiredIdentityString(
            raw.layerOwner ?? raw.layerOwnerPublicKey ?? raw.ownerPublicKey,
            'identity.layerOwner',
            8192
        ),
        layerId,
        targetKind,
        targetId: requiredIdentityString(
            raw.targetId ?? raw.wireTargetId,
            'identity.targetId'
        ),
        componentId: requiredIdentityString(raw.componentId, 'identity.componentId')
    };
    if (targetKind === 'space' && identity.targetId !== String(layerId)) {
        throw new ComponentReplicationContractError(
            'A space simulation targetId must equal its layerId',
            'identity.targetId'
        );
    }
    return Object.freeze(identity);
}

export function simulationIdentityKey(rawIdentity) {
    const identity = createSimulationIdentity(rawIdentity);
    return JSON.stringify([
        identity.version,
        identity.layerOwner,
        identity.layerId,
        identity.targetKind,
        identity.targetId,
        identity.componentId
    ]);
}

export function sameSimulationIdentity(left, right) {
    try {
        return simulationIdentityKey(left) === simulationIdentityKey(right);
    } catch {
        return false;
    }
}

/** JSON Merge Patch-like state reduction used when an adapter has no reducer. */
export function mergeReplicationState(base, patch) {
    if (!isPlainObject(patch)) return cloneValue(patch, patch);
    const result = isPlainObject(base) ? cloneValue(base, {}) : {};
    for (const [key, value] of Object.entries(patch)) {
        if (value === null) {
            delete result[key];
        } else if (isPlainObject(value)) {
            result[key] = mergeReplicationState(result[key], value);
        } else {
            result[key] = cloneValue(value, value);
        }
    }
    return result;
}

/** Numeric leaves interpolate; discrete/object-shape changes switch at alpha 1. */
export function interpolateReplicationState(from, to, rawAlpha) {
    const alpha = Math.max(0, Math.min(1, Number(rawAlpha) || 0));
    if (typeof from === 'number' && Number.isFinite(from)
        && typeof to === 'number' && Number.isFinite(to)) {
        return from + (to - from) * alpha;
    }
    if (Array.isArray(from) && Array.isArray(to) && from.length === to.length) {
        return from.map((value, index) =>
            interpolateReplicationState(value, to[index], alpha));
    }
    if (isPlainObject(from) && isPlainObject(to)) {
        const keys = new Set([...Object.keys(from), ...Object.keys(to)]);
        return Object.fromEntries([...keys].map((key) => [
            key,
            Object.prototype.hasOwnProperty.call(from, key)
                && Object.prototype.hasOwnProperty.call(to, key)
                ? interpolateReplicationState(from[key], to[key], alpha)
                : alpha >= 1 ? cloneValue(to[key], to[key]) : cloneValue(from[key], from[key])
        ]).filter(([, value]) => value !== undefined));
    }
    return cloneValue(alpha >= 1 ? to : from, alpha >= 1 ? to : from);
}

/**
 * The bounded Tier 12 policy enables a subsystem only after a concrete runtime
 * adapter and its authority/permission/reconnect tests land.
 */
export const SUBSYSTEM_REPLICATION_POLICIES = deepFreeze({
    'state-machine': {
        mode: ReplicationMode.AUTHORITATIVE_STATE,
        authority: RuntimeAuthorityPolicy.LAYER_OWNER,
        enabled: true,
        reconnect: 'authoritative baseline restores current state and variables',
        events: 'only the authority executes transition action lists'
    },
    'transform-animator': {
        mode: ReplicationMode.PREDICTED_PRESENTATION,
        authority: RuntimeAuthorityPolicy.LAYER_OWNER,
        enabled: true,
        reconnect: 'baseline restores sparse play state and progress',
        events: 'control boundaries replicate; per-frame transforms do not'
    },
    physics: {
        mode: ReplicationMode.AUTHORITATIVE_STATE,
        authority: RuntimeAuthorityPolicy.LAYER_OWNER,
        enabled: true,
        reconnect: 'dynamic rigid bodies restore an owner snapshot and interpolate at 10 Hz',
        events: 'force, impulse, and wake are permissioned commands; collision events remain local'
    },
    ai: {
        mode: ReplicationMode.LOCAL_ONLY,
        authority: RuntimeAuthorityPolicy.LAYER_OWNER,
        enabled: false,
        reconnect: 'restart from authored configuration',
        events: 'AI runtime state remains local until a navigation/AI adapter opts in'
    },
    timelines: {
        mode: ReplicationMode.AUTHORITATIVE_STATE,
        authority: RuntimeAuthorityPolicy.LAYER_OWNER,
        enabled: true,
        reconnect: 'replicated-clock timelines extrapolate a sparse authority baseline',
        events: 'only the authority dispatches cues; local clocks remain explicitly opted out'
    },
    'model-animation': {
        mode: ReplicationMode.AUTHORITATIVE_STATE,
        authority: RuntimeAuthorityPolicy.LAYER_OWNER,
        enabled: true,
        reconnect: 'Model Animation resolves its sparse authority clock after model assets load',
        events: 'only the authority executes animation-finished action lists'
    },
    'audio-source': {
        mode: ReplicationMode.AUTHORITATIVE_STATE,
        authority: RuntimeAuthorityPolicy.LAYER_OWNER,
        enabled: true,
        reconnect: 'Audio Source resolves its sparse authority clock after audio metadata loads',
        events: 'transport is shared while user-gesture consent and audio accessibility stay local'
    },
    'media-audio': {
        mode: ReplicationMode.AUTHORITATIVE_STATE,
        authority: RuntimeAuthorityPolicy.LAYER_OWNER,
        enabled: true,
        reconnect: 'FileEntity and Media Screen restore sparse transport state; video skyboxes remain local',
        events: 'play, pause, seek, and rate are permissioned while device volume and consent stay local'
    },
    particles: {
        mode: ReplicationMode.AUTHORITATIVE_STATE,
        authority: RuntimeAuthorityPolicy.LAYER_OWNER,
        enabled: true,
        reconnect: 'restore seed, sparse transport phase, and bounded deterministic catch-up',
        events: 'transport and bursts are permissioned; live particles are never serialized'
    },
    'creator-runtime': {
        mode: ReplicationMode.LOCAL_ONLY,
        authority: RuntimeAuthorityPolicy.LAYER_OWNER,
        enabled: false,
        reconnect: 'restart isolated worker from authored persistent state',
        events: 'creator commands have no ambient network authority'
    },
    'linked-prefab': {
        mode: ReplicationMode.AUTHORED_CONFIGURATION,
        authority: RuntimeAuthorityPolicy.LAYER_OWNER,
        enabled: true,
        reconnect: 'signed world snapshot carries reconciled entity graph and source revisions',
        events: 'definition libraries remain personal and are not runtime streams'
    }
});

export function getSubsystemReplicationPolicy(name) {
    return SUBSYSTEM_REPLICATION_POLICIES[String(name || '')] || null;
}
