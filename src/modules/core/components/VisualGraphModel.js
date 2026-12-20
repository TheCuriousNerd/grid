// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import {
    CREATOR_RUNTIME_ABI_VERSION,
    normalizeCreatorQuotas,
    validateCreatorGraph
} from './CreatorRuntimeABI.js';

/**
 * Editor-side model for Creator Runtime visual graphs.
 *
 * Everything here describes the EXISTING v1 graph format and worker ABI; the
 * editor is a frontend for `validateCreatorGraph` + `CreatorRuntimeWorker`,
 * never a second executor. Layout lives in `node.ui = { x, y }` and optional
 * `graph.comments`; the validator and worker ignore both, so a graph authored
 * as raw JSON round-trips through the editor unchanged apart from layout.
 */

export const VISUAL_GRAPH_NODE_WIDTH = 210;

const EVENT_COMMON_FIELDS = 'type, targetKind, targetId, objectId';

export const VISUAL_GRAPH_EVENTS = Object.freeze([
    {
        event: 'create',
        label: 'On create',
        description: 'Runs once when the behavior runtime is created.',
        payloadHint: `${EVENT_COMMON_FIELDS}, componentId`
    },
    {
        event: 'start',
        label: 'On start',
        description: 'Runs after create, once the runtime is live.',
        payloadHint: `${EVENT_COMMON_FIELDS}, componentId`
    },
    {
        event: 'interact',
        label: 'On interact',
        description: 'A user interacted with this object.',
        payloadHint: EVENT_COMMON_FIELDS
    },
    {
        event: 'enter',
        label: 'On enter',
        description: 'Something entered a trigger volume on this object.',
        payloadHint: EVENT_COMMON_FIELDS
    },
    {
        event: 'exit',
        label: 'On exit',
        description: 'Something left a trigger volume on this object.',
        payloadHint: EVENT_COMMON_FIELDS
    },
    {
        event: 'message',
        label: 'On message',
        description: 'A message was emitted to this host.',
        payloadHint: `${EVENT_COMMON_FIELDS}, name, payload`
    },
    {
        event: 'timer',
        label: 'On timer',
        description: 'A timer set by this graph fired.',
        payloadHint: 'id, name, payload'
    },
    {
        event: 'update',
        label: 'On update',
        description: 'Runs continuously at the quota update rate.',
        payloadHint: 'deltaTime'
    },
    {
        event: 'destroy',
        label: 'On destroy',
        description: 'Runs as the behavior runtime shuts down.',
        payloadHint: EVENT_COMMON_FIELDS
    }
]);

const PHYSICS_QUERY_ARGS = Object.freeze([{
    key: 'options',
    label: 'Options',
    kind: 'json',
    default: {},
    description: 'Spatial query options object passed to core.physics.'
}]);

function physicsQuery(name, label, description, defaultOptions) {
    return {
        name,
        kind: 'query',
        label,
        group: 'Queries',
        grant: 'queries.physics',
        description,
        argStyle: 'single',
        args: [{ ...PHYSICS_QUERY_ARGS[0], default: defaultOptions }],
        defaultAssign: 'hit'
    };
}

/**
 * One descriptor per operation the v1 graph format may execute. `grant` mirrors
 * the exact grant the Worker enforces in its `pushCommand`/`query` wrappers;
 * `argStyle: 'list'` serializes `node.args` as the positional array the graph
 * runner spreads, `'single'` stores the lone argument object directly.
 */
export const VISUAL_GRAPH_OPERATIONS = Object.freeze([
    {
        name: 'commands.transform',
        kind: 'command',
        label: 'Set transform',
        group: 'Actions',
        grant: 'commands.transform',
        description: 'Patch this object\'s position, rotation, or scale (absolute values).',
        argStyle: 'single',
        args: [{
            key: 'patch',
            label: 'Patch',
            kind: 'transform-patch',
            default: { position: { x: 0, y: 0, z: 0 } },
            description: 'Only the fields you include change. Rotation is in radians; scale must stay positive.'
        }]
    },
    {
        name: 'commands.presentTransform',
        kind: 'command',
        label: 'Present local transform',
        group: 'Actions',
        grant: 'commands.presentation',
        description: 'Apply a viewer-local visual transform without saving or replicating it.',
        argStyle: 'single',
        args: [{
            key: 'patch',
            label: 'Patch',
            kind: 'transform-patch',
            default: { rotation: { x: 0, y: 0, z: 0 } },
            description: 'Absolute local presentation values; rotation is in radians and scale stays positive.'
        }]
    },
    {
        name: 'commands.releaseTransform',
        kind: 'command',
        label: 'Release local transform',
        group: 'Actions',
        grant: 'commands.presentation',
        description: 'Release this behavior’s visual transform contribution.',
        argStyle: 'list',
        args: []
    },
    {
        name: 'commands.setComponentProperty',
        kind: 'command',
        label: 'Set component property',
        group: 'Actions',
        grant: 'commands.component',
        description: 'Write one property on a component of this object or space.',
        argStyle: 'list',
        args: [
            {
                key: 'componentId',
                label: 'Component',
                kind: 'component-id',
                required: true,
                default: ''
            },
            {
                key: 'property',
                label: 'Property',
                kind: 'property-name',
                required: true,
                default: '',
                placeholder: 'enabled'
            },
            { key: 'value', label: 'Value', kind: 'any', default: true }
        ]
    },
    {
        name: 'commands.invoke',
        kind: 'command',
        label: 'Invoke component action',
        group: 'Actions',
        grant: 'commands.action',
        description: 'Run an action a sibling component exposes (play, pause, open…).',
        argStyle: 'list',
        args: [
            {
                key: 'componentId',
                label: 'Component',
                kind: 'component-id',
                required: true,
                default: ''
            },
            {
                key: 'action',
                label: 'Action',
                kind: 'action-name',
                required: true,
                default: '',
                placeholder: 'play'
            },
            { key: 'args', label: 'Arguments', kind: 'json', default: {} }
        ]
    },
    {
        name: 'commands.emit',
        kind: 'command',
        label: 'Emit message',
        group: 'Actions',
        grant: 'commands.emit',
        description: 'Send a named message to this host (its components hear it as a message event).',
        argStyle: 'list',
        args: [
            {
                key: 'name',
                label: 'Message',
                kind: 'string',
                required: true,
                default: 'signal'
            },
            { key: 'payload', label: 'Payload', kind: 'any', default: null }
        ]
    },
    {
        name: 'timers.set',
        kind: 'command',
        label: 'Start timer',
        group: 'Timers & storage',
        grant: 'timers',
        description: 'Fire a timer event after a delay, once or repeating.',
        argStyle: 'list',
        args: [
            { key: 'name', label: 'Timer name', kind: 'string', required: true, default: 'tick' },
            { key: 'delayMs', label: 'Delay (ms)', kind: 'number', required: true, default: 1000 },
            { key: 'payload', label: 'Payload', kind: 'any', default: null },
            {
                key: 'options',
                label: 'Options',
                kind: 'timer-options',
                default: { repeat: false },
                description: 'repeat: fire until cleared. id: stable handle for Stop timer.'
            }
        ]
    },
    {
        name: 'timers.clear',
        kind: 'command',
        label: 'Stop timer',
        group: 'Timers & storage',
        grant: 'timers',
        description: 'Clear a timer by the id used when it was set.',
        argStyle: 'list',
        args: [{ key: 'id', label: 'Timer id', kind: 'string', required: true, default: '' }]
    },
    {
        name: 'storage.set',
        kind: 'command',
        label: 'Store value',
        group: 'Timers & storage',
        grant: 'storage',
        description: 'Persist a value under a key; survives reloads with the graph.',
        argStyle: 'list',
        args: [
            { key: 'key', label: 'Key', kind: 'string', required: true, default: 'state' },
            { key: 'value', label: 'Value', kind: 'any', default: true }
        ]
    },
    {
        name: 'storage.delete',
        kind: 'command',
        label: 'Delete stored value',
        group: 'Timers & storage',
        grant: 'storage',
        description: 'Remove a persisted key.',
        argStyle: 'list',
        args: [{ key: 'key', label: 'Key', kind: 'string', required: true, default: 'state' }]
    },
    {
        name: 'logs.debug',
        kind: 'command',
        label: 'Log (debug)',
        group: 'Logs',
        grant: 'logs',
        description: 'Write a debug entry to the runtime diagnostics.',
        argStyle: 'list',
        args: [{ key: 'message', label: 'Message', kind: 'any', default: 'debug' }]
    },
    {
        name: 'logs.info',
        kind: 'command',
        label: 'Log (info)',
        group: 'Logs',
        grant: 'logs',
        description: 'Write an info entry to the runtime diagnostics.',
        argStyle: 'list',
        args: [{ key: 'message', label: 'Message', kind: 'any', default: 'info' }]
    },
    {
        name: 'logs.warn',
        kind: 'command',
        label: 'Log (warning)',
        group: 'Logs',
        grant: 'logs',
        description: 'Write a warning entry to the runtime diagnostics.',
        argStyle: 'list',
        args: [{ key: 'message', label: 'Message', kind: 'any', default: 'warning' }]
    },
    {
        name: 'logs.error',
        kind: 'command',
        label: 'Log (error)',
        group: 'Logs',
        grant: 'logs',
        description: 'Write an error entry to the runtime diagnostics.',
        argStyle: 'list',
        args: [{ key: 'message', label: 'Message', kind: 'any', default: 'error' }]
    },
    {
        name: 'queries.object',
        kind: 'query',
        label: 'Query object',
        group: 'Queries',
        grant: 'queries.object',
        description: 'Read an object\'s label and transform (empty id reads this object).',
        argStyle: 'list',
        args: [{ key: 'id', label: 'Object', kind: 'object-id', default: null, optional: true }],
        defaultAssign: 'object'
    },
    {
        name: 'queries.objectByLabel',
        kind: 'query',
        label: 'Query object by label',
        group: 'Queries',
        grant: 'queries.object',
        description: 'Find one visible object by its display label.',
        argStyle: 'list',
        args: [{ key: 'label', label: 'Object label', kind: 'object-label', required: true, default: '' }],
        defaultAssign: 'object'
    },
    {
        name: 'queries.components',
        kind: 'query',
        label: 'Query components',
        group: 'Queries',
        grant: 'queries.components',
        description: 'List the components on this host (id, type, enabled).',
        argStyle: 'list',
        args: [],
        defaultAssign: 'components'
    },
    {
        name: 'queries.player',
        kind: 'query',
        label: 'Query player',
        group: 'Queries',
        grant: 'queries.player',
        description: 'Read the local player\'s pose (position, rotation).',
        argStyle: 'list',
        args: [],
        defaultAssign: 'player'
    },
    {
        name: 'queries.localTime',
        kind: 'query',
        label: 'Query local time',
        group: 'Queries',
        grant: 'queries.time',
        description: 'Read this viewer’s device-local date, time, timezone, and UTC offset.',
        argStyle: 'list',
        args: [],
        defaultAssign: 'localTime'
    },
    physicsQuery('queries.raycast', 'Raycast',
        'Cast a ray and read the first hit.',
        { origin: { x: 0, y: 0, z: 0 }, direction: { x: 0, y: 0, z: -1 }, maxDistance: 10 }),
    physicsQuery('queries.segmentCast', 'Segment cast',
        'Cast between two points and read the first hit.',
        { start: { x: 0, y: 0, z: 0 }, end: { x: 0, y: 0, z: -10 } }),
    physicsQuery('queries.sphereCast', 'Sphere cast',
        'Sweep a sphere and read the first hit.',
        { origin: { x: 0, y: 0, z: 0 }, direction: { x: 0, y: 0, z: -1 }, radius: 0.5, maxDistance: 10 }),
    physicsQuery('queries.capsuleCast', 'Capsule cast',
        'Sweep a capsule and read the first hit.',
        { origin: { x: 0, y: 0, z: 0 }, direction: { x: 0, y: 0, z: -1 }, radius: 0.5, height: 1.8, maxDistance: 10 }),
    physicsQuery('queries.boxCast', 'Box cast',
        'Sweep a box and read the first hit.',
        { origin: { x: 0, y: 0, z: 0 }, direction: { x: 0, y: 0, z: -1 }, halfExtents: { x: 0.5, y: 0.5, z: 0.5 }, maxDistance: 10 }),
    physicsQuery('queries.overlapSphere', 'Overlap sphere',
        'List bodies overlapping a sphere.',
        { center: { x: 0, y: 0, z: 0 }, radius: 1 }),
    physicsQuery('queries.overlapCapsule', 'Overlap capsule',
        'List bodies overlapping a capsule.',
        { center: { x: 0, y: 0, z: 0 }, radius: 0.5, height: 1.8 }),
    physicsQuery('queries.overlapBox', 'Overlap box',
        'List bodies overlapping a box.',
        { center: { x: 0, y: 0, z: 0 }, halfExtents: { x: 0.5, y: 0.5, z: 0.5 } })
]);

export const VISUAL_GRAPH_BRANCH = Object.freeze({
    label: 'Branch',
    group: 'Flow',
    description: 'Compare two values with exact equality and follow then/else.'
});

const OPERATIONS_BY_NAME = new Map(
    VISUAL_GRAPH_OPERATIONS.map((descriptor) => [descriptor.name, descriptor])
);
const EVENTS_BY_NAME = new Map(
    VISUAL_GRAPH_EVENTS.map((descriptor) => [descriptor.event, descriptor])
);

export function visualGraphOperation(name) {
    return OPERATIONS_BY_NAME.get(String(name || '')) || null;
}

export function visualGraphEvent(name) {
    return EVENTS_BY_NAME.get(String(name || '')) || null;
}

/** The grant a serialized node needs, mirroring the Worker's enforcement. */
export function visualGraphNodeGrant(node) {
    if (node?.type === 'command') return visualGraphOperation(node.command)?.grant || null;
    if (node?.type === 'query') return visualGraphOperation(node.query)?.grant || null;
    return null;
}

export function isBindingValue(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value)
        && ['event', 'variables', 'storage'].includes(value.from)
        && value.path !== undefined;
}

export function emptyVisualGraph() {
    return { version: CREATOR_RUNTIME_ABI_VERSION, nodes: [] };
}

function slugify(value, fallback) {
    const slug = String(value || '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');
    return slug || fallback;
}

export function createVisualGraphNodeId(base, takenIds) {
    const taken = takenIds instanceof Set ? takenIds : new Set(takenIds || []);
    const root = slugify(base, 'node');
    if (!taken.has(root)) return root;
    let index = 2;
    while (taken.has(`${root}-${index}`)) index++;
    return `${root}-${index}`;
}

function idBaseFor(kind, name) {
    if (kind === 'event') return `on-${name}`;
    if (kind === 'branch') return 'branch';
    const descriptor = visualGraphOperation(name);
    return descriptor ? slugify(descriptor.label, 'node') : 'node';
}

/**
 * Create a serialized node of `kind` ('event' | 'branch' | operation name via
 * `name`) with library defaults, a readable unique id, and layout metadata.
 */
export function createVisualGraphNode(kind, { name = null, takenIds = [], position = null } = {}) {
    const id = createVisualGraphNodeId(idBaseFor(kind, name), takenIds);
    const ui = {
        x: Math.round(Number(position?.x) || 0),
        y: Math.round(Number(position?.y) || 0)
    };
    if (kind === 'event') {
        return { id, type: 'event', event: String(name || 'interact'), next: null, ui };
    }
    if (kind === 'branch') {
        return {
            id,
            type: 'branch',
            value: { from: 'storage', path: 'state' },
            equals: true,
            then: null,
            else: null,
            ui
        };
    }
    const descriptor = visualGraphOperation(name);
    if (!descriptor) return null;
    const defaults = descriptor.args.map((arg) => cloneValue(arg.default));
    const node = { id, type: descriptor.kind, ui };
    if (descriptor.kind === 'command') node.command = descriptor.name;
    else {
        node.query = descriptor.name;
        node.assign = descriptor.defaultAssign || 'result';
    }
    writeVisualGraphNodeArgs(node, descriptor, defaults);
    node.next = null;
    return node;
}

function cloneValue(value) {
    if (value === undefined) return undefined;
    try {
        return structuredClone(value);
    } catch {
        try {
            return JSON.parse(JSON.stringify(value));
        } catch {
            return value;
        }
    }
}

/** Read positional arg slots off a serialized node, tolerant of hand-authored shapes. */
export function readVisualGraphNodeArgs(node, descriptor) {
    const spec = descriptor || visualGraphOperation(node?.command || node?.query);
    if (!spec) return [];
    if (spec.argStyle === 'single') {
        const single = node?.args === undefined ? cloneValue(spec.args[0]?.default) : node.args;
        return [cloneValue(single)];
    }
    const list = Array.isArray(node?.args)
        ? node.args
        : node?.args === undefined ? [] : [node.args];
    return spec.args.map((arg, index) =>
        index < list.length ? cloneValue(list[index]) : cloneValue(arg.default));
}

/** Serialize positional arg slots back onto a node in the runner's expected shape. */
export function writeVisualGraphNodeArgs(node, descriptor, values) {
    const spec = descriptor || visualGraphOperation(node?.command || node?.query);
    if (!spec) return node;
    if (spec.argStyle === 'single') {
        node.args = cloneValue(values?.[0]);
        return node;
    }
    node.args = spec.args.map((arg, index) => {
        const value = values?.[index];
        const resolved = value === undefined ? cloneValue(arg.default) : cloneValue(value);
        return resolved === undefined ? null : resolved;
    });
    return node;
}

function nodeEdges(node) {
    return [node?.next, node?.then, node?.else]
        .filter((value) => typeof value === 'string' && value);
}

function summarizeBindingOrLiteral(value) {
    if (isBindingValue(value)) return `${value.from}.${value.path}`;
    if (typeof value === 'string') return value.length > 24 ? `${value.slice(0, 21)}…` : value;
    try {
        const serialized = JSON.stringify(value);
        return serialized && serialized.length > 24
            ? `${serialized.slice(0, 21)}…`
            : serialized ?? 'null';
    } catch {
        return String(value);
    }
}

/** One-line node summary for cards and lists. */
export function summarizeVisualGraphNode(node) {
    if (!node || typeof node !== 'object') return '';
    if (node.type === 'event') {
        return visualGraphEvent(node.event)?.description || String(node.event || '');
    }
    if (node.type === 'branch') {
        return `${summarizeBindingOrLiteral(node.value)} = ${summarizeBindingOrLiteral(node.equals)}?`;
    }
    const descriptor = visualGraphOperation(node.command || node.query);
    if (!descriptor) return String(node.command || node.query || '');
    const values = readVisualGraphNodeArgs(node, descriptor);
    const parts = descriptor.args
        .map((arg, index) => ({ arg, value: values[index] }))
        .filter(({ arg, value }) => arg.required || (value !== undefined && value !== null
            && !(typeof value === 'object' && !isBindingValue(value))))
        .slice(0, 2)
        .map(({ value }) => summarizeBindingOrLiteral(value));
    return parts.join(' · ');
}

function argIsEmpty(value) {
    return value === undefined || value === null
        || (typeof value === 'string' && !value.trim());
}

/**
 * Events that only fire when a sibling component provides the affordance.
 * `hostComponents` (when supplied) lets the editor warn about graphs that
 * would silently never run. The matcher mirrors
 * `ComponentRuntimeManager.resolveObjectInteraction`: a Trigger counts only
 * when its event is 'interact' and a Portal only when it activates on
 * interact. (Owner-only Trigger audiences depend on who is looking and are
 * deliberately not modeled here.) Enter/exit come only from a Trigger Volume.
 */
function eventAffordanceIssue(eventName, hostComponents) {
    if (!Array.isArray(hostComponents)) return null;
    const has = (matcher) => hostComponents.some((component) =>
        component && component.enabled !== false && matcher(component));
    if (eventName === 'interact'
        && !has((component) => component.type === 'interaction'
            || (component.type === 'trigger'
                && (component.properties?.event || 'interact') === 'interact')
            || (component.type === 'portal-spawn'
                && component.properties?.activateOnInteract !== false))) {
        return 'Interact only fires with an Interaction, Trigger, or Portal component on this object';
    }
    if ((eventName === 'enter' || eventName === 'exit')
        && !has((component) => component.type === 'trigger-volume')) {
        return `${eventName === 'enter' ? 'Enter' : 'Exit'} only fires with a Trigger Volume component on this object`;
    }
    return null;
}

/**
 * Validate through the canonical ABI validator and enrich with editor-level
 * diagnostics (grants, reachability, dangling events, empty required args,
 * missing host affordances), every issue mapped to its node id where one
 * applies.
 */
export function analyzeVisualGraph(rawGraph, {
    quotas = null,
    grants = [],
    hostComponents = null
} = {}) {
    const validation = validateCreatorGraph(rawGraph, quotas || undefined);
    const graph = validation.graph;
    const nodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
    const grantSet = new Set(Array.isArray(grants) ? grants : []);
    const nodeIssues = new Map();
    const graphIssues = [];
    const addIssue = (nodeId, severity, message) => {
        if (!nodeId) {
            graphIssues.push({ severity, message });
            return;
        }
        const list = nodeIssues.get(nodeId) || [];
        list.push({ severity, message });
        nodeIssues.set(nodeId, list);
    };

    const knownIds = nodes
        .map((node) => (typeof node?.id === 'string' ? node.id.trim() : ''))
        .filter(Boolean);
    for (const message of validation.errors) {
        const owner = knownIds.find((id) => message.includes(`'${id}'`));
        addIssue(owner || null, 'error', message);
    }

    const byId = new Map();
    for (const node of nodes) {
        const id = typeof node?.id === 'string' ? node.id.trim() : '';
        if (id && !byId.has(id)) byId.set(id, node);
    }
    const reachable = new Set();
    const walk = (id) => {
        if (!id || reachable.has(id) || !byId.has(id)) return;
        reachable.add(id);
        for (const edge of nodeEdges(byId.get(id))) walk(edge);
    };
    for (const node of byId.values()) {
        if (node.type === 'event') walk(node.id);
    }

    const requiredGrants = new Set();
    for (const [id, node] of byId) {
        const grant = visualGraphNodeGrant(node);
        if (grant) {
            requiredGrants.add(grant);
            if (!grantSet.has(grant)) {
                addIssue(id, 'warning', `Needs the '${grant}' grant`);
            }
        }
        if (node.type === 'event' && !node.next) {
            addIssue(id, 'warning', 'Event has no next step yet');
        }
        if (node.type === 'event') {
            const affordance = eventAffordanceIssue(node.event, hostComponents);
            if (affordance) addIssue(id, 'warning', affordance);
            if (node.event === 'timer' && !nodes.some((candidate) =>
                candidate?.type === 'command' && candidate.command === 'timers.set')) {
                addIssue(id, 'warning', 'Nothing in this graph starts a timer');
            }
        }
        if (node.type !== 'event' && !reachable.has(id)) {
            addIssue(id, 'warning', 'No event reaches this node');
        }
        const descriptor = node.type === 'command' || node.type === 'query'
            ? visualGraphOperation(node.command || node.query)
            : null;
        if (descriptor) {
            const values = readVisualGraphNodeArgs(node, descriptor);
            descriptor.args.forEach((arg, index) => {
                if (arg.required && argIsEmpty(values[index]) && !isBindingValue(values[index])) {
                    addIssue(id, 'warning', `${arg.label} is empty`);
                }
            });
        }
    }

    const missingGrants = [...requiredGrants].filter((grant) => !grantSet.has(grant)).sort();
    return {
        valid: validation.valid,
        errors: validation.errors,
        graph,
        nodeIssues,
        graphIssues,
        requiredGrants: [...requiredGrants].sort(),
        missingGrants,
        reachable,
        nodeCount: nodes.length,
        nodeLimit: normalizeCreatorQuotas(quotas || {}).maxGraphNodes
    };
}

function recipeNode(id, x, y, rest) {
    return { id, ui: { x, y }, ...rest };
}

/**
 * Starter graphs. Each validates as-is; `fill` names the arguments a creator
 * still has to point at their own scene (surfaced as editor warnings).
 */
export const VISUAL_GRAPH_RECIPES = Object.freeze([
    {
        id: 'log-on-start',
        name: 'Log when it starts',
        description: 'The smallest working graph: write one diagnostic line on start.',
        grants: ['logs'],
        fill: [],
        graph: {
            version: 1,
            nodes: [
                recipeNode('on-start', 40, 60, { type: 'event', event: 'start', next: 'log-ready' }),
                recipeNode('log-ready', 300, 60, {
                    type: 'command', command: 'logs.info',
                    args: ['Visual graph is running'], next: null
                })
            ]
        }
    },
    {
        id: 'door-swing',
        name: 'Door swings on interact',
        description: 'Interact toggles the object between two yaw angles using stored state.',
        grants: ['storage', 'commands.transform'],
        fill: [],
        requires: ['An Interaction or Trigger component makes this object clickable'],
        graph: {
            version: 1,
            nodes: [
                recipeNode('on-interact', 40, 120, { type: 'event', event: 'interact', next: 'is-open' }),
                recipeNode('is-open', 300, 120, {
                    type: 'branch',
                    value: { from: 'storage', path: 'open' },
                    equals: true,
                    then: 'swing-shut',
                    else: 'swing-open'
                }),
                recipeNode('swing-shut', 560, 40, {
                    type: 'command', command: 'commands.transform',
                    args: { rotation: { y: 0 } }, next: 'remember-shut'
                }),
                recipeNode('remember-shut', 820, 40, {
                    type: 'command', command: 'storage.set',
                    args: ['open', false], next: null
                }),
                recipeNode('swing-open', 560, 200, {
                    type: 'command', command: 'commands.transform',
                    args: { rotation: { y: 1.5708 } }, next: 'remember-open'
                }),
                recipeNode('remember-open', 820, 200, {
                    type: 'command', command: 'storage.set',
                    args: ['open', true], next: null
                })
            ]
        }
    },
    {
        id: 'toggle-signal',
        name: 'Interact toggles a signal',
        description: 'Flip a stored flag and emit it as a message other components can react to.',
        grants: ['storage', 'commands.emit'],
        fill: [],
        requires: ['An Interaction or Trigger component makes this object clickable'],
        graph: {
            version: 1,
            nodes: [
                recipeNode('on-interact', 40, 120, { type: 'event', event: 'interact', next: 'is-on' }),
                recipeNode('is-on', 300, 120, {
                    type: 'branch',
                    value: { from: 'storage', path: 'on' },
                    equals: true,
                    then: 'store-off',
                    else: 'store-on'
                }),
                recipeNode('store-off', 560, 40, {
                    type: 'command', command: 'storage.set',
                    args: ['on', false], next: 'emit-off'
                }),
                recipeNode('emit-off', 820, 40, {
                    type: 'command', command: 'commands.emit',
                    args: ['signal', false], next: null
                }),
                recipeNode('store-on', 560, 200, {
                    type: 'command', command: 'storage.set',
                    args: ['on', true], next: 'emit-on'
                }),
                recipeNode('emit-on', 820, 200, {
                    type: 'command', command: 'commands.emit',
                    args: ['signal', true], next: null
                })
            ]
        }
    },
    {
        id: 'play-on-interact',
        name: 'Interact plays a component',
        description: 'Invoke play on a sibling component — audio, timeline, or animator.',
        grants: ['commands.action'],
        fill: ['Component id on the Invoke node'],
        requires: ['An Interaction or Trigger component makes this object clickable'],
        graph: {
            version: 1,
            nodes: [
                recipeNode('on-interact', 40, 60, { type: 'event', event: 'interact', next: 'play' }),
                recipeNode('play', 300, 60, {
                    type: 'command', command: 'commands.invoke',
                    args: ['', 'play', {}], next: null
                })
            ]
        }
    },
    {
        id: 'presence-audio',
        name: 'Audio while someone is inside',
        description: 'Pair with a Trigger Volume: play on enter, pause on exit.',
        grants: ['commands.action'],
        fill: ['Component id on both Invoke nodes'],
        requires: ['A Trigger Volume component emits enter/exit'],
        graph: {
            version: 1,
            nodes: [
                recipeNode('on-enter', 40, 40, { type: 'event', event: 'enter', next: 'play' }),
                recipeNode('play', 300, 40, {
                    type: 'command', command: 'commands.invoke',
                    args: ['', 'play', {}], next: null
                }),
                recipeNode('on-exit', 40, 180, { type: 'event', event: 'exit', next: 'pause' }),
                recipeNode('pause', 300, 180, {
                    type: 'command', command: 'commands.invoke',
                    args: ['', 'pause', {}], next: null
                })
            ]
        }
    },
    {
        id: 'repeating-timer',
        name: 'Heartbeat timer',
        description: 'Start a repeating timer, then react each time it fires.',
        grants: ['timers', 'logs'],
        fill: [],
        graph: {
            version: 1,
            nodes: [
                recipeNode('on-start', 40, 40, { type: 'event', event: 'start', next: 'start-pulse' }),
                recipeNode('start-pulse', 300, 40, {
                    type: 'command', command: 'timers.set',
                    args: ['pulse', 1000, null, { repeat: true, id: 'pulse' }], next: null
                }),
                recipeNode('on-timer', 40, 180, { type: 'event', event: 'timer', next: 'is-pulse' }),
                recipeNode('is-pulse', 300, 180, {
                    type: 'branch',
                    value: { from: 'event', path: 'name' },
                    equals: 'pulse',
                    then: 'log-pulse',
                    else: null
                }),
                recipeNode('log-pulse', 560, 180, {
                    type: 'command', command: 'logs.info',
                    args: ['pulse'], next: null
                })
            ]
        }
    },
    {
        id: 'follow-player',
        name: 'Snap to the player',
        description: 'Each update, read the player pose and move this object onto it.',
        grants: ['queries.player', 'commands.transform'],
        fill: [],
        graph: {
            version: 1,
            nodes: [
                recipeNode('on-update', 40, 60, { type: 'event', event: 'update', next: 'read-player' }),
                recipeNode('read-player', 300, 60, {
                    type: 'query', query: 'queries.player',
                    args: [], assign: 'player', next: 'has-player'
                }),
                recipeNode('has-player', 560, 60, {
                    type: 'branch',
                    value: { from: 'variables', path: 'player' },
                    equals: null,
                    then: null,
                    else: 'move-to-player'
                }),
                recipeNode('move-to-player', 820, 60, {
                    type: 'command', command: 'commands.transform',
                    args: { position: { from: 'variables', path: 'player.position' } },
                    next: null
                })
            ]
        }
    }
]);

/**
 * Clone a recipe's nodes with ids remapped to stay unique in `takenIds` and
 * layout shifted by `offset`, preserving internal edges.
 */
export function instantiateVisualGraphRecipe(recipe, { takenIds = [], offset = null } = {}) {
    const taken = new Set(takenIds);
    const remap = new Map();
    const nodes = (recipe?.graph?.nodes || []).map((node) => cloneValue(node));
    for (const node of nodes) {
        const nextId = createVisualGraphNodeId(node.id, taken);
        taken.add(nextId);
        remap.set(node.id, nextId);
        node.id = nextId;
    }
    const shiftX = Math.round(Number(offset?.x) || 0);
    const shiftY = Math.round(Number(offset?.y) || 0);
    for (const node of nodes) {
        for (const edge of ['next', 'then', 'else']) {
            if (typeof node[edge] === 'string' && node[edge]) {
                node[edge] = remap.get(node[edge]) || node[edge];
            }
        }
        node.ui = {
            x: Math.round(Number(node.ui?.x) || 0) + shiftX,
            y: Math.round(Number(node.ui?.y) || 0) + shiftY
        };
    }
    return nodes;
}
