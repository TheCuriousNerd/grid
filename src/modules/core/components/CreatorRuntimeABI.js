// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
export const CREATOR_RUNTIME_ABI_VERSION = 1;

export const CREATOR_RUNTIME_GRANTS = Object.freeze([
    'commands.transform',
    'commands.presentation',
    'commands.component',
    'commands.action',
    'commands.emit',
    'queries.object',
    'queries.components',
    'queries.player',
    'queries.time',
    'queries.physics',
    'timers',
    'random',
    'storage',
    'logs'
]);

export const CREATOR_RUNTIME_DEFAULT_QUOTAS = Object.freeze({
    eventTimeoutMs: 25,
    initTimeoutMs: 250,
    maxSourceBytes: 256 * 1024,
    maxMessageBytes: 128 * 1024,
    maxStorageBytes: 64 * 1024,
    maxCommandsPerEvent: 64,
    maxQueriesPerEvent: 32,
    maxEventsPerSecond: 30,
    maxTimers: 32,
    maxEventDepth: 16,
    maxGraphNodes: 128,
    maxGraphSteps: 256,
    updateRateHz: 10
});

const GRANT_SET = new Set(CREATOR_RUNTIME_GRANTS);
const GRAPH_EVENTS = new Set([
    'create', 'start', 'interact', 'enter', 'exit', 'message', 'timer', 'update', 'destroy'
]);
const GRAPH_COMMANDS = new Set([
    'commands.transform',
    'commands.presentTransform',
    'commands.releaseTransform',
    'commands.setComponentProperty',
    'commands.invoke',
    'commands.emit',
    'timers.set',
    'timers.clear',
    'storage.set',
    'storage.delete',
    'logs.debug',
    'logs.info',
    'logs.warn',
    'logs.error'
]);
const GRAPH_QUERIES = new Set([
    'queries.object',
    'queries.objectByLabel',
    'queries.components',
    'queries.player',
    'queries.localTime',
    'queries.raycast',
    'queries.segmentCast',
    'queries.sphereCast',
    'queries.capsuleCast',
    'queries.boxCast',
    'queries.overlapSphere',
    'queries.overlapCapsule',
    'queries.overlapBox'
]);

function isPlainObject(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

function integer(value, fallback, minimum, maximum) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return fallback;
    return Math.max(minimum, Math.min(maximum, Math.round(numeric)));
}

export function cloneCreatorValue(value, fallback = null) {
    try {
        if (typeof structuredClone === 'function') return structuredClone(value);
        return JSON.parse(JSON.stringify(value));
    } catch {
        return fallback;
    }
}

export function creatorValueBytes(value) {
    let serialized;
    try {
        serialized = JSON.stringify(value);
    } catch {
        return Infinity;
    }
    if (serialized === undefined) return Infinity;
    if (typeof TextEncoder === 'function') return new TextEncoder().encode(serialized).byteLength;
    return serialized.length * 2;
}

export function normalizeCreatorGrants(value) {
    if (!Array.isArray(value)) return [];
    return [...new Set(value
        .filter((grant) => typeof grant === 'string' && GRANT_SET.has(grant)))]
        .sort();
}

export function normalizeCreatorQuotas(value = {}) {
    const raw = isPlainObject(value) ? value : {};
    const defaults = CREATOR_RUNTIME_DEFAULT_QUOTAS;
    return Object.freeze({
        eventTimeoutMs: integer(raw.eventTimeoutMs, defaults.eventTimeoutMs, 5, 1000),
        initTimeoutMs: integer(raw.initTimeoutMs, defaults.initTimeoutMs, 25, 5000),
        maxSourceBytes: integer(raw.maxSourceBytes, defaults.maxSourceBytes, 1024, 1024 * 1024),
        maxMessageBytes: integer(raw.maxMessageBytes, defaults.maxMessageBytes, 1024, 1024 * 1024),
        maxStorageBytes: integer(raw.maxStorageBytes, defaults.maxStorageBytes, 1024, 1024 * 1024),
        maxCommandsPerEvent: integer(
            raw.maxCommandsPerEvent, defaults.maxCommandsPerEvent, 1, 512),
        maxQueriesPerEvent: integer(raw.maxQueriesPerEvent, defaults.maxQueriesPerEvent, 0, 256),
        maxEventsPerSecond: integer(raw.maxEventsPerSecond, defaults.maxEventsPerSecond, 1, 240),
        maxTimers: integer(raw.maxTimers, defaults.maxTimers, 0, 256),
        maxEventDepth: integer(raw.maxEventDepth, defaults.maxEventDepth, 1, 32),
        maxGraphNodes: integer(raw.maxGraphNodes, defaults.maxGraphNodes, 1, 512),
        maxGraphSteps: integer(raw.maxGraphSteps, defaults.maxGraphSteps, 1, 2048),
        updateRateHz: integer(raw.updateRateHz, defaults.updateRateHz, 1, 30)
    });
}

/**
 * Dynamic import is syntax rather than a replaceable global, so the creator
 * compiler rejects it before source enters a Worker. The small scanner skips
 * comments and literals while still checking expressions inside templates.
 */
export function creatorSourceUsesDynamicImport(source) {
    const text = String(source || '');
    // Reserve import-call spelling even inside comments and literals. This
    // intentionally conservative pass prevents JavaScript lexical edge cases
    // (HTML comments, regex/division ambiguity, and escaped regex delimiters)
    // from disguising an actual ImportCall from the friendlier scanner below.
    for (let offset = 0; offset <= text.length - 6; offset++) {
        if (text.slice(offset, offset + 6) !== 'import') continue;
        const before = text[offset - 1];
        const after = text[offset + 6];
        if ((before && /[A-Za-z0-9_$.]/u.test(before))
            || (after && /[A-Za-z0-9_$]/u.test(after))) continue;
        let cursor = offset + 6;
        while (cursor < text.length) {
            if (/\s/u.test(text[cursor])) {
                cursor++;
                continue;
            }
            if (text.startsWith('//', cursor) || text.startsWith('<!--', cursor)) {
                cursor += text.startsWith('<!--', cursor) ? 4 : 2;
                while (cursor < text.length && text[cursor] !== '\n') cursor++;
                continue;
            }
            if (text.startsWith('/*', cursor)) {
                cursor += 2;
                while (cursor < text.length
                    && !(text[cursor] === '*' && text[cursor + 1] === '/')) cursor++;
                cursor = Math.min(text.length, cursor + 2);
                continue;
            }
            break;
        }
        if (text[cursor] === '(') return true;
    }
    const regexPrefixKeywords = new Set([
        'await', 'case', 'delete', 'do', 'else', 'in', 'instanceof', 'new',
        'of', 'return', 'throw', 'typeof', 'void', 'yield'
    ]);
    let index = 0;

    const skipQuoted = (quote) => {
        index++;
        while (index < text.length) {
            const character = text[index++];
            if (character === '\\') index++;
            else if (character === quote) return;
        }
    };
    const skipComment = () => {
        if (text[index] !== '/') return false;
        if (text[index + 1] === '/') {
            index += 2;
            while (index < text.length && text[index] !== '\n') index++;
            return true;
        }
        if (text[index + 1] === '*') {
            index += 2;
            while (index < text.length && !(text[index] === '*' && text[index + 1] === '/')) {
                index++;
            }
            index = Math.min(text.length, index + 2);
            return true;
        }
        return false;
    };
    const skipRegex = () => {
        let inCharacterClass = false;
        index++;
        while (index < text.length) {
            const character = text[index++];
            if (character === '\\') {
                index++;
                continue;
            }
            if (character === '[') inCharacterClass = true;
            else if (character === ']') inCharacterClass = false;
            else if (character === '/' && !inCharacterClass) {
                while (index < text.length && /[A-Za-z]/u.test(text[index])) index++;
                return;
            } else if (character === '\n' || character === '\r') {
                return;
            }
        }
    };
    const nextCodeCharacter = (start) => {
        let cursor = start;
        while (cursor < text.length) {
            if (/\s/u.test(text[cursor])) {
                cursor++;
                continue;
            }
            if (text[cursor] === '/' && text[cursor + 1] === '/') {
                cursor += 2;
                while (cursor < text.length && text[cursor] !== '\n') cursor++;
                continue;
            }
            if (text[cursor] === '/' && text[cursor + 1] === '*') {
                cursor += 2;
                while (cursor < text.length
                    && !(text[cursor] === '*' && text[cursor + 1] === '/')) cursor++;
                cursor = Math.min(text.length, cursor + 2);
                continue;
            }
            break;
        }
        return text[cursor];
    };
    const scanCode = (stopAtTemplateBrace = false) => {
        let braceDepth = 0;
        let canStartRegex = true;
        while (index < text.length) {
            const character = text[index];
            if (character === "'" || character === '"') {
                skipQuoted(character);
                canStartRegex = false;
                continue;
            }
            if (character === '`') {
                index++;
                while (index < text.length) {
                    if (text[index] === '\\') {
                        index += 2;
                        continue;
                    }
                    if (text[index] === '`') {
                        index++;
                        break;
                    }
                    if (text[index] === '$' && text[index + 1] === '{') {
                        index += 2;
                        if (scanCode(true)) return true;
                        continue;
                    }
                    index++;
                }
                canStartRegex = false;
                continue;
            }
            if (character === '/') {
                if (skipComment()) continue;
                if (canStartRegex) {
                    skipRegex();
                    canStartRegex = false;
                } else {
                    index++;
                    canStartRegex = true;
                }
                continue;
            }
            if (stopAtTemplateBrace && character === '}') {
                if (braceDepth === 0) {
                    index++;
                    return false;
                }
                braceDepth--;
                index++;
                canStartRegex = false;
                continue;
            }
            if (stopAtTemplateBrace && character === '{') {
                braceDepth++;
                index++;
                canStartRegex = true;
                continue;
            }
            if (/[A-Za-z_$]/u.test(character)) {
                const start = index++;
                while (index < text.length && /[A-Za-z0-9_$]/u.test(text[index])) index++;
                const word = text.slice(start, index);
                if (word === 'import'
                    && nextCodeCharacter(index) === '(') return true;
                canStartRegex = regexPrefixKeywords.has(word);
                continue;
            }
            if (/[0-9]/u.test(character)) {
                index++;
                while (index < text.length && /[A-Za-z0-9_.]/u.test(text[index])) index++;
                canStartRegex = false;
                continue;
            }
            index++;
            if (character === ')' || character === ']' || character === '}') {
                canStartRegex = false;
            } else if (character === '.') {
                canStartRegex = false;
            } else if (!/\s/u.test(character)) {
                canStartRegex = true;
            }
        }
        return false;
    };

    return scanCode(false);
}

export function creatorGraphHash(graph) {
    const serialized = JSON.stringify(graph) || 'null';
    let hash = 0xcbf29ce484222325n;
    for (let index = 0; index < serialized.length; index++) {
        hash ^= BigInt(serialized.charCodeAt(index));
        hash = BigInt.asUintN(64, hash * 0x100000001b3n);
    }
    return `graph-v1-${hash.toString(16).padStart(16, '0')}-${serialized.length.toString(36)}`;
}

function graphEdges(node) {
    return [node?.next, node?.then, node?.else]
        .filter((value) => typeof value === 'string' && value);
}

/**
 * Validate the deliberately small v1 graph format before it reaches a worker.
 * A graph is a frontend for the same ABI: event nodes enter command/query/branch
 * nodes, and every operation is still grant checked by the worker and host.
 */
export function validateCreatorGraph(rawGraph, quotas = CREATOR_RUNTIME_DEFAULT_QUOTAS) {
    const errors = [];
    const graph = cloneCreatorValue(rawGraph, null);
    if (!isPlainObject(graph)) return { valid: false, graph, errors: ['Visual graph must be an object'] };
    if (graph.version !== CREATOR_RUNTIME_ABI_VERSION) {
        errors.push(`Visual graph version must be ${CREATOR_RUNTIME_ABI_VERSION}`);
    }
    if (!Array.isArray(graph.nodes)) errors.push('Visual graph nodes must be a list');
    const nodes = Array.isArray(graph.nodes) ? graph.nodes : [];
    const limit = normalizeCreatorQuotas(quotas).maxGraphNodes;
    if (nodes.length > limit) errors.push(`Visual graph is limited to ${limit} nodes`);

    const byId = new Map();
    for (let index = 0; index < nodes.length; index++) {
        const node = nodes[index];
        const id = typeof node?.id === 'string' ? node.id.trim() : '';
        if (!id) {
            errors.push(`Visual graph node ${index + 1} requires an ID`);
            continue;
        }
        if (byId.has(id)) errors.push(`Visual graph node ID '${id}' is duplicated`);
        else byId.set(id, node);
        if (!['event', 'command', 'query', 'branch'].includes(node?.type)) {
            errors.push(`Visual graph node '${id}' has unsupported type '${node?.type || 'unknown'}'`);
        } else if (node.type === 'event' && !GRAPH_EVENTS.has(node.event)) {
            errors.push(`Visual graph event '${node.event || 'unknown'}' is unsupported`);
        } else if (node.type === 'command' && !GRAPH_COMMANDS.has(node.command)) {
            errors.push(`Visual graph command '${node.command || 'unknown'}' is unsupported`);
        } else if (node.type === 'query' && !GRAPH_QUERIES.has(node.query)) {
            errors.push(`Visual graph query '${node.query || 'unknown'}' is unsupported`);
        }
    }
    for (const [id, node] of byId) {
        for (const edge of graphEdges(node)) {
            if (!byId.has(edge)) errors.push(`Visual graph node '${id}' targets missing node '${edge}'`);
        }
    }

    const visiting = new Set();
    const visited = new Set();
    const visit = (id, path = []) => {
        if (visiting.has(id)) {
            errors.push(`Visual graph cycle detected: ${[...path, id].join(' -> ')}`);
            return;
        }
        if (visited.has(id) || !byId.has(id)) return;
        visiting.add(id);
        for (const edge of graphEdges(byId.get(id))) visit(edge, [...path, id]);
        visiting.delete(id);
        visited.add(id);
    };
    for (const id of byId.keys()) visit(id);
    if (nodes.length && !nodes.some((node) => node?.type === 'event')) {
        errors.push('Visual graph requires at least one event node');
    }
    return { valid: errors.length === 0, graph, errors };
}

export function normalizeCreatorState(value, contentHash = null) {
    const raw = isPlainObject(value) ? value : {};
    return {
        abiVersion: CREATOR_RUNTIME_ABI_VERSION,
        contentHash: typeof raw.contentHash === 'string' ? raw.contentHash : contentHash,
        stateVersion: integer(raw.stateVersion, 1, 1, 1_000_000),
        data: isPlainObject(raw.data) ? cloneCreatorValue(raw.data, {}) : {}
    };
}
