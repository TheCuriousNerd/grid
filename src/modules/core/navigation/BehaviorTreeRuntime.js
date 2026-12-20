// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import {
    canonicalNavigationJSON,
    navigationSHA256
} from './NavigationMesh.js';

export const BEHAVIOR_RUNTIME_LIMITS = Object.freeze({
    maxNodes: 256,
    maxDepth: 32,
    maxChildrenPerNode: 64,
    maxStepsPerTick: 256,
    maxQueriesPerTick: 32,
    maxCommandsPerTick: 64,
    maxBlackboardKeys: 128,
    maxBlackboardBytes: 65536,
    maxValueBytes: 16384,
    maxEvents: 128,
    maxDiagnostics: 64
});

export const BEHAVIOR_ASSET_VERSION = 1;

const BEHAVIOR_NODE_TYPES = new Set([
    'sequence', 'selector', 'invert', 'succeeder', 'condition', 'query',
    'commands', 'set', 'clear', 'wait', 'event', 'succeed', 'fail'
]);
const CONDITION_OPERATORS = new Set([
    'exists', 'not-exists', 'truthy', 'falsy', 'equals', 'not-equals',
    'greater', 'greater-or-equal', 'less', 'less-or-equal', 'includes', 'event'
]);
const BLOCKED_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

class BehaviorBudgetError extends Error {
    constructor(message) {
        super(message);
        this.name = 'BehaviorBudgetError';
        this.code = 'BEHAVIOR_BUDGET_EXHAUSTED';
    }
}

function finite(value, fallback = 0, minimum = -Infinity, maximum = Infinity) {
    const numeric = Number(value);
    return Number.isFinite(numeric)
        ? Math.min(maximum, Math.max(minimum, numeric))
        : fallback;
}

function integer(value, fallback = 0, minimum = -Infinity, maximum = Infinity) {
    return Math.trunc(finite(value, fallback, minimum, maximum));
}

function clonePlain(value, fallback = null) {
    try {
        if (typeof structuredClone === 'function') return structuredClone(value);
        return JSON.parse(JSON.stringify(value));
    } catch {
        return fallback;
    }
}

function compareIds(left, right) {
    const a = String(left);
    const b = String(right);
    return a === b ? 0 : a < b ? -1 : 1;
}

function stableId(value, label) {
    const id = String(value || '').trim();
    if (!id || id.length > 256) throw new Error(`${label} requires a stable id`);
    return id;
}

function normalizeKey(value, label = 'Blackboard key') {
    const key = String(value || '').trim();
    if (!key || key.length > 128 || BLOCKED_KEYS.has(key)
        || key.split('.').some((part) => BLOCKED_KEYS.has(part))) {
        throw new Error(`${label} is invalid`);
    }
    return key;
}

function authorityAllows(authority, operation, details) {
    if (!authority) return true;
    if (typeof authority === 'function') return authority(operation, details) !== false;
    if (typeof authority.can === 'function') return authority.can(operation, details) !== false;
    return true;
}

function cloneCommands(value, errors, path, maximum) {
    if (!Array.isArray(value)) {
        errors.push(`${path} must be a command list`);
        return [];
    }
    if (value.length > maximum) errors.push(`${path} exceeds ${maximum} commands`);
    const cloned = clonePlain(value.slice(0, maximum), null);
    if (!cloned) {
        errors.push(`${path} must be cloneable`);
        return [];
    }
    return cloned;
}

function normalizeCondition(value, errors, path) {
    const input = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    const operator = String(input.operator || input.op || 'truthy');
    if (!CONDITION_OPERATORS.has(operator)) errors.push(`${path}.operator is unsupported`);
    let key = null;
    if (operator !== 'event') {
        try { key = normalizeKey(input.key, `${path}.key`); } catch (error) { errors.push(error.message); }
    }
    const name = operator === 'event' ? String(input.name || input.event || '').trim() : null;
    if (operator === 'event' && !name) errors.push(`${path}.name is required`);
    return {
        operator,
        key,
        name,
        consume: input.consume !== false,
        value: clonePlain(input.value, null)
    };
}

function normalizeBehaviorTree(asset, limits, errors) {
    const sourceNodes = Array.isArray(asset.nodes) ? asset.nodes : [];
    if (!sourceNodes.length) errors.push('Behavior tree requires nodes');
    if (sourceNodes.length > limits.maxNodes) {
        errors.push(`Behavior tree exceeds ${limits.maxNodes} nodes`);
    }
    const nodes = [];
    const ids = new Set();
    for (let index = 0; index < Math.min(sourceNodes.length, limits.maxNodes); index++) {
        const source = sourceNodes[index];
        if (!source || typeof source !== 'object' || Array.isArray(source)) {
            errors.push(`nodes.${index} must be an object`);
            continue;
        }
        let id;
        try { id = stableId(source.id, `nodes.${index}`); } catch (error) {
            errors.push(error.message);
            continue;
        }
        if (ids.has(id)) {
            errors.push(`Behavior node '${id}' is duplicated`);
            continue;
        }
        ids.add(id);
        const type = String(source.type || '').trim();
        if (!BEHAVIOR_NODE_TYPES.has(type)) errors.push(`Behavior node '${id}' has unsupported type '${type}'`);
        const node = { id, type };
        if (type === 'sequence' || type === 'selector') {
            node.children = Array.isArray(source.children)
                ? source.children.slice(0, limits.maxChildrenPerNode).map(String) : [];
            if (!Array.isArray(source.children)) errors.push(`Behavior node '${id}' requires children`);
            if ((source.children?.length || 0) > limits.maxChildrenPerNode) {
                errors.push(`Behavior node '${id}' exceeds ${limits.maxChildrenPerNode} children`);
            }
        } else if (type === 'invert' || type === 'succeeder') {
            node.child = String(source.child || '');
            if (!node.child) errors.push(`Behavior node '${id}' requires child`);
        } else if (type === 'condition') {
            Object.assign(node, normalizeCondition(source, errors, `nodes.${index}`));
        } else if (type === 'query') {
            node.name = String(source.name || source.query || '').trim().slice(0, 256);
            if (!node.name) errors.push(`Behavior node '${id}' requires a query name`);
            node.options = clonePlain(source.options, {}) || {};
            node.successWhen = ['always', 'truthy', 'non-null', 'non-empty'].includes(source.successWhen)
                ? source.successWhen : 'non-null';
            if (source.writeTo != null) {
                try { node.writeTo = normalizeKey(source.writeTo, `nodes.${index}.writeTo`); } catch (error) {
                    errors.push(error.message);
                }
            } else node.writeTo = null;
        } else if (type === 'commands') {
            node.commands = cloneCommands(source.commands, errors,
                `nodes.${index}.commands`, limits.maxCommandsPerTick);
        } else if (type === 'set') {
            try { node.key = normalizeKey(source.key, `nodes.${index}.key`); } catch (error) {
                errors.push(error.message);
            }
            node.value = clonePlain(source.value, null);
            node.from = source.from == null ? null : String(source.from);
        } else if (type === 'clear') {
            try { node.key = normalizeKey(source.key, `nodes.${index}.key`); } catch (error) {
                errors.push(error.message);
            }
        } else if (type === 'wait') {
            node.seconds = finite(source.seconds, 0, 0, 86400);
        } else if (type === 'event') {
            node.name = String(source.name || source.event || '').trim().slice(0, 256);
            node.consume = source.consume !== false;
            node.writeTo = source.writeTo == null ? null : String(source.writeTo);
            if (!node.name) errors.push(`Behavior node '${id}' requires an event name`);
            if (node.writeTo) {
                try { node.writeTo = normalizeKey(node.writeTo, `nodes.${index}.writeTo`); } catch (error) {
                    errors.push(error.message);
                }
            }
        }
        nodes.push(node);
    }
    const root = String(asset.root || '').trim();
    if (!root || !ids.has(root)) errors.push('Behavior tree root is missing');
    const byId = new Map(nodes.map((node) => [node.id, node]));
    for (const node of nodes) {
        const references = node.children || (node.child ? [node.child] : []);
        for (const child of references) {
            if (!byId.has(child)) errors.push(`Behavior node '${node.id}' references missing child '${child}'`);
        }
    }
    const visiting = new Set();
    const visited = new Set();
    const walk = (id, depth) => {
        if (!byId.has(id) || visited.has(id)) return;
        if (depth > limits.maxDepth) {
            errors.push(`Behavior tree exceeds depth ${limits.maxDepth}`);
            return;
        }
        if (visiting.has(id)) {
            errors.push(`Behavior tree contains a cycle at '${id}'`);
            return;
        }
        visiting.add(id);
        const node = byId.get(id);
        for (const child of node.children || (node.child ? [node.child] : [])) walk(child, depth + 1);
        visiting.delete(id);
        visited.add(id);
    };
    if (root) walk(root, 1);
    return {
        version: asset.version,
        id: asset.id,
        name: asset.name,
        blackboard: asset.blackboard,
        kind: 'behavior-tree',
        root,
        nodes
    };
}

function normalizeStateGraph(asset, limits, errors) {
    const sourceStates = Array.isArray(asset.states) ? asset.states : [];
    if (!sourceStates.length) errors.push('State graph requires states');
    if (sourceStates.length > limits.maxNodes) errors.push(`State graph exceeds ${limits.maxNodes} states`);
    const states = [];
    const ids = new Set();
    for (let index = 0; index < Math.min(sourceStates.length, limits.maxNodes); index++) {
        const source = sourceStates[index];
        if (!source || typeof source !== 'object' || Array.isArray(source)) {
            errors.push(`states.${index} must be an object`);
            continue;
        }
        let id;
        try { id = stableId(source.id, `states.${index}`); } catch (error) {
            errors.push(error.message);
            continue;
        }
        if (ids.has(id)) {
            errors.push(`State '${id}' is duplicated`);
            continue;
        }
        ids.add(id);
        const transitions = [];
        const sourceTransitions = Array.isArray(source.transitions) ? source.transitions : [];
        if (sourceTransitions.length > limits.maxChildrenPerNode) {
            errors.push(`State '${id}' exceeds ${limits.maxChildrenPerNode} transitions`);
        }
        for (let transitionIndex = 0;
            transitionIndex < Math.min(sourceTransitions.length, limits.maxChildrenPerNode);
            transitionIndex++) {
            const transition = sourceTransitions[transitionIndex] || {};
            transitions.push({
                to: String(transition.to || ''),
                when: normalizeCondition(transition.when || transition, errors,
                    `states.${index}.transitions.${transitionIndex}`),
                commands: cloneCommands(transition.commands || [], errors,
                    `states.${index}.transitions.${transitionIndex}.commands`,
                    limits.maxCommandsPerTick)
            });
        }
        states.push({
            id,
            onEnter: cloneCommands(source.onEnter || [], errors,
                `states.${index}.onEnter`, limits.maxCommandsPerTick),
            onTick: cloneCommands(source.onTick || [], errors,
                `states.${index}.onTick`, limits.maxCommandsPerTick),
            onExit: cloneCommands(source.onExit || [], errors,
                `states.${index}.onExit`, limits.maxCommandsPerTick),
            transitions
        });
    }
    const initialState = String(asset.initialState || '').trim();
    if (!initialState || !ids.has(initialState)) errors.push('State graph initialState is missing');
    for (const state of states) {
        for (const transition of state.transitions) {
            if (!ids.has(transition.to)) {
                errors.push(`State '${state.id}' references missing state '${transition.to}'`);
            }
        }
    }
    return {
        version: asset.version,
        id: asset.id,
        name: asset.name,
        blackboard: asset.blackboard,
        kind: 'state-graph',
        initialState,
        states
    };
}

/** Validate and normalize a versioned, content-addressable AI asset. */
export function validateBehaviorAsset(value, options = {}) {
    const limits = { ...BEHAVIOR_RUNTIME_LIMITS, ...(options.limits || options) };
    const errors = [];
    const asset = clonePlain(value, null);
    if (!asset || typeof asset !== 'object' || Array.isArray(asset)) {
        return { valid: false, errors: ['Behavior asset must be a cloneable object'], asset: null, hash: null };
    }
    const version = integer(asset.version, 0);
    if (version !== BEHAVIOR_ASSET_VERSION) {
        errors.push(`Behavior asset version must be ${BEHAVIOR_ASSET_VERSION}`);
    }
    const kind = String(asset.kind || asset.type || 'behavior-tree');
    if (!['behavior-tree', 'state-graph'].includes(kind)) {
        errors.push(`Unsupported behavior asset kind '${kind}'`);
    }
    const initialBlackboard = clonePlain(asset.blackboard?.initial ?? asset.blackboard ?? {}, null);
    if (!initialBlackboard || typeof initialBlackboard !== 'object' || Array.isArray(initialBlackboard)) {
        errors.push('Behavior blackboard must be an object');
    }
    const normalizedBase = {
        version: BEHAVIOR_ASSET_VERSION,
        id: String(asset.id || '').trim().slice(0, 256) || null,
        name: String(asset.name || '').slice(0, 512),
        blackboard: { initial: initialBlackboard || {} }
    };
    const normalized = kind === 'state-graph'
        ? normalizeStateGraph({ ...asset, ...normalizedBase }, limits, errors)
        : normalizeBehaviorTree({ ...asset, ...normalizedBase }, limits, errors);
    const blackboardKeys = Object.keys(normalized.blackboard.initial);
    if (blackboardKeys.length > limits.maxBlackboardKeys) {
        errors.push(`Behavior blackboard exceeds ${limits.maxBlackboardKeys} keys`);
    }
    for (const key of blackboardKeys) {
        try { normalizeKey(key); } catch (error) { errors.push(error.message); }
    }
    const encoded = canonicalNavigationJSON(normalized.blackboard.initial);
    if (encoded.length > limits.maxBlackboardBytes) {
        errors.push(`Behavior blackboard exceeds ${limits.maxBlackboardBytes} bytes`);
    }
    const hash = errors.length ? null : navigationSHA256(canonicalNavigationJSON(normalized));
    return { valid: errors.length === 0, errors, asset: normalized, hash };
}

/** Flat, clone-only blackboard with byte, key, and revision bounds. */
export class InspectableBlackboard {
    constructor(initial = {}, options = {}) {
        this.limits = { ...BEHAVIOR_RUNTIME_LIMITS, ...(options.limits || options) };
        this.values = Object.create(null);
        this.revision = 0;
        for (const key of Object.keys(initial).sort(compareIds)) this.set(key, initial[key]);
        this.revision = 0;
    }

    has(key) {
        return Object.prototype.hasOwnProperty.call(this.values, String(key));
    }

    get(key, fallback = null) {
        const normalized = String(key);
        return this.has(normalized) ? clonePlain(this.values[normalized], fallback) : fallback;
    }

    set(key, value) {
        const normalized = normalizeKey(key);
        const cloned = clonePlain(value, null);
        if (cloned === null && value !== null) throw new Error(`Blackboard value '${normalized}' must be cloneable`);
        const valueBytes = canonicalNavigationJSON(cloned).length;
        if (valueBytes > this.limits.maxValueBytes) {
            throw new Error(`Blackboard value '${normalized}' exceeds ${this.limits.maxValueBytes} bytes`);
        }
        if (!this.has(normalized) && Object.keys(this.values).length >= this.limits.maxBlackboardKeys) {
            throw new Error(`Blackboard key budget exhausted (${this.limits.maxBlackboardKeys})`);
        }
        const previous = this.values[normalized];
        this.values[normalized] = cloned;
        if (canonicalNavigationJSON(this.values).length > this.limits.maxBlackboardBytes) {
            if (previous === undefined) delete this.values[normalized];
            else this.values[normalized] = previous;
            throw new Error(`Blackboard exceeds ${this.limits.maxBlackboardBytes} bytes`);
        }
        this.revision++;
        return this.get(normalized);
    }

    delete(key) {
        const normalized = String(key);
        if (!this.has(normalized)) return false;
        delete this.values[normalized];
        this.revision++;
        return true;
    }

    snapshot() {
        const values = {};
        for (const key of Object.keys(this.values).sort(compareIds)) values[key] = clonePlain(this.values[key]);
        return { version: 1, revision: this.revision, values };
    }
}

function resolveTemplate(value, blackboard, depth = 0) {
    if (depth > 16) throw new BehaviorBudgetError('Template depth exceeded');
    if (Array.isArray(value)) return value.map((entry) => resolveTemplate(entry, blackboard, depth + 1));
    if (!value || typeof value !== 'object') return value;
    if (Object.keys(value).length === 1 && typeof value.$blackboard === 'string') {
        return blackboard.get(value.$blackboard, null);
    }
    const result = {};
    for (const key of Object.keys(value).sort(compareIds)) {
        if (BLOCKED_KEYS.has(key)) continue;
        result[key] = resolveTemplate(value[key], blackboard, depth + 1);
    }
    return result;
}

/**
 * Bounded behavior tree/state graph executor. Its only ambient effects are the
 * injected safe query/applyCommands capability ABI.
 */
export class BehaviorTreeRuntime {
    constructor(asset, options = {}) {
        this.limits = { ...BEHAVIOR_RUNTIME_LIMITS, ...(options.limits || {}) };
        const validation = validateBehaviorAsset(asset, { limits: this.limits });
        if (!validation.valid) throw new Error(validation.errors.join('; '));
        this.asset = validation.asset;
        this.assetHash = validation.hash;
        this.instanceId = String(options.instanceId || this.asset.id || this.assetHash).slice(0, 512);
        this.ownerToken = options.ownerToken;
        this.capabilities = {
            query: typeof options.capabilities?.query === 'function'
                ? options.capabilities.query : async () => null,
            applyCommands: typeof options.capabilities?.applyCommands === 'function'
                ? options.capabilities.applyCommands : async () => true
        };
        this.authority = options.authority || null;
        this.signal = options.signal || null;
        this.onDiagnostic = typeof options.onDiagnostic === 'function'
            ? options.onDiagnostic : null;
        this.blackboard = new InspectableBlackboard(
            options.blackboard || this.asset.blackboard.initial,
            { limits: this.limits }
        );
        this.nodes = new Map((this.asset.nodes || []).map((node) => [node.id, node]));
        this.states = new Map((this.asset.states || []).map((state) => [state.id, state]));
        this.nodeState = new Map();
        this.events = [];
        this.eventSequence = 0;
        this.tickSequence = 0;
        this.clock = 0;
        this.currentState = this.asset.initialState || null;
        this.stateEntered = false;
        this.pendingTick = null;
        this.destroyed = false;
        this.diagnostics = [];
        this.stats = {
            ticks: 0,
            busyTicks: 0,
            budgetExhaustions: 0,
            errors: 0,
            queries: 0,
            commands: 0,
            transitions: 0,
            rejectedOperations: 0
        };
    }

    _assertActive() {
        if (this.destroyed || this.signal?.aborted) {
            const error = new Error('Behavior runtime is cancelled');
            error.name = 'AbortError';
            throw error;
        }
    }

    _assertAuthority(operation, details = {}) {
        if (authorityAllows(this.authority, operation, {
            ownerToken: this.ownerToken,
            instanceId: this.instanceId,
            assetHash: this.assetHash,
            ...details
        })) return true;
        this.stats.rejectedOperations++;
        const error = new Error(`Behavior ${operation} was rejected by authority policy`);
        error.code = 'BEHAVIOR_AUTHORITY_REJECTED';
        throw error;
    }

    _diagnose(type, message, details = {}) {
        const diagnostic = clonePlain({
            type,
            message: String(message || ''),
            tick: this.tickSequence,
            state: this.currentState,
            details
        }, { type, message: String(message || '') });
        this.diagnostics.push(diagnostic);
        if (this.diagnostics.length > this.limits.maxDiagnostics) {
            this.diagnostics.splice(0, this.diagnostics.length - this.limits.maxDiagnostics);
        }
        this.onDiagnostic?.(clonePlain(diagnostic, {}));
    }

    pushEvent(name, payload = null) {
        this._assertActive();
        const eventName = String(name || '').trim().slice(0, 256);
        if (!eventName) throw new Error('Behavior event requires a name');
        const cloned = clonePlain(payload, null);
        if (cloned === null && payload !== null) throw new Error('Behavior event payload must be cloneable');
        if (canonicalNavigationJSON(cloned).length > this.limits.maxValueBytes) {
            throw new Error(`Behavior event exceeds ${this.limits.maxValueBytes} bytes`);
        }
        this.events.push({ sequence: ++this.eventSequence, name: eventName, payload: cloned });
        while (this.events.length > this.limits.maxEvents) this.events.shift();
        return true;
    }

    _consumeEvent(name, consume = true) {
        const index = this.events.findIndex((event) => event.name === name);
        if (index < 0) return null;
        const event = this.events[index];
        if (consume) this.events.splice(index, 1);
        return clonePlain(event, null);
    }

    _stepBudget(context) {
        this._assertActive();
        context.steps++;
        if (context.steps > this.limits.maxStepsPerTick) {
            throw new BehaviorBudgetError(`Behavior exceeded ${this.limits.maxStepsPerTick} steps`);
        }
    }

    _condition(condition, consumeEvent = true) {
        const operator = condition.operator || 'truthy';
        if (operator === 'event') return Boolean(this._consumeEvent(condition.name, consumeEvent && condition.consume));
        const exists = this.blackboard.has(condition.key);
        const current = this.blackboard.get(condition.key, null);
        if (operator === 'exists') return exists;
        if (operator === 'not-exists') return !exists;
        if (operator === 'truthy') return Boolean(current);
        if (operator === 'falsy') return !current;
        if (operator === 'equals') return canonicalNavigationJSON(current) === canonicalNavigationJSON(condition.value);
        if (operator === 'not-equals') return canonicalNavigationJSON(current) !== canonicalNavigationJSON(condition.value);
        if (operator === 'greater') return Number(current) > Number(condition.value);
        if (operator === 'greater-or-equal') return Number(current) >= Number(condition.value);
        if (operator === 'less') return Number(current) < Number(condition.value);
        if (operator === 'less-or-equal') return Number(current) <= Number(condition.value);
        if (operator === 'includes') {
            return typeof current === 'string' || Array.isArray(current)
                ? current.includes(condition.value) : false;
        }
        return false;
    }

    async _query(node, context) {
        if (++context.queries > this.limits.maxQueriesPerTick) {
            throw new BehaviorBudgetError(`Behavior exceeded ${this.limits.maxQueriesPerTick} queries`);
        }
        this._assertAuthority('query', { query: node.name });
        const result = clonePlain(await this.capabilities.query(
            node.name,
            resolveTemplate(node.options || {}, this.blackboard)
        ), null);
        this._assertActive();
        context.queryCount++;
        this.stats.queries++;
        if (node.writeTo) this.blackboard.set(node.writeTo, result);
        if (node.successWhen === 'always') return 'success';
        if (node.successWhen === 'truthy') return result ? 'success' : 'failure';
        if (node.successWhen === 'non-empty') {
            const nonEmpty = Array.isArray(result) || typeof result === 'string'
                ? result.length > 0 : result && typeof result === 'object'
                    ? Object.keys(result).length > 0 : Boolean(result);
            return nonEmpty ? 'success' : 'failure';
        }
        return result !== null && result !== undefined ? 'success' : 'failure';
    }

    async _applyCommands(commands, context, phase = 'tree') {
        if (!commands.length) return true;
        context.commands += commands.length;
        if (context.commands > this.limits.maxCommandsPerTick) {
            throw new BehaviorBudgetError(`Behavior exceeded ${this.limits.maxCommandsPerTick} commands`);
        }
        this._assertAuthority('commands', { phase, commandCount: commands.length });
        const resolved = resolveTemplate(commands, this.blackboard);
        const result = await this.capabilities.applyCommands(resolved, {
            source: 'engine-native-ai',
            assetHash: this.assetHash,
            instanceId: this.instanceId,
            tick: this.tickSequence,
            phase
        });
        this._assertActive();
        context.commandCount += commands.length;
        this.stats.commands += commands.length;
        return result !== false;
    }

    _resetNode(id) {
        this.nodeState.delete(id);
    }

    async _runNode(id, context) {
        this._stepBudget(context);
        const node = this.nodes.get(id);
        if (!node) return 'failure';
        if (node.type === 'succeed') return 'success';
        if (node.type === 'fail') return 'failure';
        if (node.type === 'condition') return this._condition(node) ? 'success' : 'failure';
        if (node.type === 'query') return this._query(node, context);
        if (node.type === 'commands') {
            return await this._applyCommands(node.commands, context, `node:${node.id}`)
                ? 'success' : 'failure';
        }
        if (node.type === 'set') {
            this.blackboard.set(node.key,
                node.from ? this.blackboard.get(node.from, null) : resolveTemplate(node.value, this.blackboard));
            return 'success';
        }
        if (node.type === 'clear') {
            this.blackboard.delete(node.key);
            return 'success';
        }
        if (node.type === 'event') {
            const event = this._consumeEvent(node.name, node.consume);
            if (!event) return 'failure';
            if (node.writeTo) this.blackboard.set(node.writeTo, event.payload);
            return 'success';
        }
        if (node.type === 'wait') {
            const state = this.nodeState.get(node.id) || {
                remaining: node.seconds,
                lastTick: -1
            };
            if (state.lastTick !== this.tickSequence) {
                state.remaining -= context.deltaTime;
                state.lastTick = this.tickSequence;
            }
            if (state.remaining > 0) {
                this.nodeState.set(node.id, state);
                return 'running';
            }
            this.nodeState.delete(node.id);
            return 'success';
        }
        if (node.type === 'invert' || node.type === 'succeeder') {
            const childResult = await this._runNode(node.child, context);
            if (childResult === 'running') return childResult;
            if (node.type === 'succeeder') return 'success';
            return childResult === 'success' ? 'failure' : 'success';
        }
        if (node.type === 'sequence' || node.type === 'selector') {
            const state = this.nodeState.get(node.id) || { index: 0 };
            while (state.index < node.children.length) {
                const childResult = await this._runNode(node.children[state.index], context);
                if (childResult === 'running') {
                    this.nodeState.set(node.id, state);
                    return 'running';
                }
                const continueResult = node.type === 'sequence' ? 'success' : 'failure';
                if (childResult !== continueResult) {
                    this._resetNode(node.id);
                    return childResult;
                }
                state.index++;
            }
            this._resetNode(node.id);
            return node.type === 'sequence' ? 'success' : 'failure';
        }
        return 'failure';
    }

    async _runStateGraph(context) {
        let state = this.states.get(this.currentState);
        if (!state) return 'failure';
        this._stepBudget(context);
        if (!this.stateEntered) {
            if (!await this._applyCommands(state.onEnter, context, `state-enter:${state.id}`)) return 'failure';
            this.stateEntered = true;
        }
        if (!await this._applyCommands(state.onTick, context, `state-tick:${state.id}`)) return 'failure';
        for (const transition of state.transitions) {
            this._stepBudget(context);
            if (!this._condition(transition.when, true)) continue;
            if (!await this._applyCommands(state.onExit, context, `state-exit:${state.id}`)) return 'failure';
            if (!await this._applyCommands(transition.commands, context,
                `state-transition:${state.id}:${transition.to}`)) return 'failure';
            this.currentState = transition.to;
            this.stateEntered = false;
            this.stats.transitions++;
            state = this.states.get(this.currentState);
            if (!state) return 'failure';
            if (!await this._applyCommands(state.onEnter, context, `state-enter:${state.id}`)) return 'failure';
            this.stateEntered = true;
            return 'transitioned';
        }
        return 'running';
    }

    async _performTick(deltaTime, metadata) {
        this._assertActive();
        this._assertAuthority('tick', { metadata: clonePlain(metadata, {}) });
        const context = {
            deltaTime: finite(deltaTime, 0, 0, 1),
            steps: 0,
            queries: 0,
            commands: 0,
            queryCount: 0,
            commandCount: 0
        };
        this.tickSequence++;
        this.clock += context.deltaTime;
        this.stats.ticks++;
        try {
            const status = this.asset.kind === 'state-graph'
                ? await this._runStateGraph(context)
                : await this._runNode(this.asset.root, context);
            return {
                status,
                tick: this.tickSequence,
                state: this.currentState,
                assetHash: this.assetHash,
                blackboardRevision: this.blackboard.revision,
                usage: {
                    steps: context.steps,
                    queries: context.queryCount,
                    commands: context.commandCount
                }
            };
        } catch (error) {
            if (error?.code === 'BEHAVIOR_BUDGET_EXHAUSTED') {
                this.stats.budgetExhaustions++;
                this._diagnose('budget', error.message, { steps: context.steps });
                return {
                    status: 'budget-exhausted',
                    tick: this.tickSequence,
                    error: error.message,
                    usage: { steps: context.steps, queries: context.queryCount,
                        commands: context.commandCount }
                };
            }
            if (error?.name === 'AbortError') {
                return { status: 'cancelled', tick: this.tickSequence };
            }
            this.stats.errors++;
            this._diagnose('error', error?.message || error, { code: error?.code || null });
            return { status: 'error', tick: this.tickSequence, error: String(error?.message || error) };
        }
    }

    async tick(deltaTime, metadata = {}) {
        if (this.pendingTick) {
            this.stats.busyTicks++;
            return { status: 'busy', tick: this.tickSequence };
        }
        const pending = this._performTick(deltaTime, clonePlain(metadata, {}) || {});
        this.pendingTick = pending;
        try {
            return await pending;
        } finally {
            if (this.pendingTick === pending) this.pendingTick = null;
        }
    }

    getInspectorSnapshot() {
        return clonePlain({
            version: 1,
            instanceId: this.instanceId,
            assetHash: this.assetHash,
            assetKind: this.asset.kind,
            tick: this.tickSequence,
            clock: this.clock,
            currentState: this.currentState,
            pending: Boolean(this.pendingTick),
            queuedEvents: this.events,
            blackboard: this.blackboard.snapshot(),
            runningNodes: [...this.nodeState.entries()]
                .sort(([left], [right]) => compareIds(left, right))
                .map(([id, state]) => ({ id, state: clonePlain(state, {}) })),
            diagnostics: this.diagnostics,
            stats: this.stats,
            limits: this.limits
        }, null);
    }

    serializeState() {
        return clonePlain({
            version: 1,
            assetHash: this.assetHash,
            tick: this.tickSequence,
            currentState: this.currentState,
            stateEntered: this.stateEntered,
            blackboard: this.blackboard.snapshot().values
        }, null);
    }

    destroy() {
        this.destroyed = true;
        this.events.length = 0;
        this.nodeState.clear();
    }
}
