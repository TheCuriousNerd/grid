// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';

import {
    CREATOR_RUNTIME_GRANTS,
    validateCreatorGraph
} from '../src/modules/core/components/CreatorRuntimeABI.js';
import {
    analyzeVisualGraph,
    createVisualGraphNode,
    createVisualGraphNodeId,
    emptyVisualGraph,
    instantiateVisualGraphRecipe,
    isBindingValue,
    readVisualGraphNodeArgs,
    summarizeVisualGraphNode,
    VISUAL_GRAPH_EVENTS,
    VISUAL_GRAPH_OPERATIONS,
    VISUAL_GRAPH_RECIPES,
    visualGraphNodeGrant,
    visualGraphOperation,
    writeVisualGraphNodeArgs
} from '../src/modules/core/components/VisualGraphModel.js';
import {
    ensureVisualGraphLayout,
    VisualGraphEditorWindow,
    VisualGraphSession,
    visualGraphSessionKey
} from '../src/modules/core/components/VisualGraphEditorWindow.js';
import {
    createBehaviorComponentDefinition
} from '../src/modules/core/components/builtins/BehaviorComponent.js';

function graphWith(nodes) {
    return { version: 1, nodes };
}

test('every operation descriptor names an operation the ABI validator accepts', () => {
    for (const descriptor of VISUAL_GRAPH_OPERATIONS) {
        const node = createVisualGraphNode('operation', {
            name: descriptor.name,
            takenIds: ['on-start']
        });
        assert.ok(node, `descriptor '${descriptor.name}' must build a node`);
        assert.equal(node.type, descriptor.kind);
        const graph = graphWith([
            { id: 'on-start', type: 'event', event: 'start', next: node.id },
            node
        ]);
        const result = validateCreatorGraph(graph);
        assert.deepEqual(result.errors, [],
            `graph using '${descriptor.name}' must validate`);
    }
});

test('descriptor library covers the full v1 command and query surface', () => {
    const commands = VISUAL_GRAPH_OPERATIONS.filter((entry) => entry.kind === 'command');
    const queries = VISUAL_GRAPH_OPERATIONS.filter((entry) => entry.kind === 'query');
    // 14 commands and 13 queries mirror GRAPH_COMMANDS/GRAPH_QUERIES in
    // CreatorRuntimeABI.js; a new ABI operation must gain a descriptor here.
    assert.equal(commands.length, 14);
    assert.equal(queries.length, 13);
    const names = new Set(VISUAL_GRAPH_OPERATIONS.map((entry) => entry.name));
    assert.equal(names.size, VISUAL_GRAPH_OPERATIONS.length, 'names must be unique');
});

test('every event descriptor names an event the ABI validator accepts', () => {
    for (const descriptor of VISUAL_GRAPH_EVENTS) {
        const graph = graphWith([
            { id: 'entry', type: 'event', event: descriptor.event, next: null }
        ]);
        assert.deepEqual(validateCreatorGraph(graph).errors, [],
            `event '${descriptor.event}' must validate`);
    }
    assert.equal(VISUAL_GRAPH_EVENTS.length, 9);
});

test('node grants mirror the worker enforcement mapping', () => {
    const expected = {
        'commands.transform': 'commands.transform',
        'commands.presentTransform': 'commands.presentation',
        'commands.releaseTransform': 'commands.presentation',
        'commands.setComponentProperty': 'commands.component',
        'commands.invoke': 'commands.action',
        'commands.emit': 'commands.emit',
        'timers.set': 'timers',
        'timers.clear': 'timers',
        'storage.set': 'storage',
        'storage.delete': 'storage',
        'logs.debug': 'logs',
        'logs.info': 'logs',
        'logs.warn': 'logs',
        'logs.error': 'logs',
        'queries.object': 'queries.object',
        'queries.objectByLabel': 'queries.object',
        'queries.components': 'queries.components',
        'queries.player': 'queries.player',
        'queries.localTime': 'queries.time',
        'queries.raycast': 'queries.physics',
        'queries.segmentCast': 'queries.physics',
        'queries.sphereCast': 'queries.physics',
        'queries.capsuleCast': 'queries.physics',
        'queries.boxCast': 'queries.physics',
        'queries.overlapSphere': 'queries.physics',
        'queries.overlapCapsule': 'queries.physics',
        'queries.overlapBox': 'queries.physics'
    };
    for (const [name, grant] of Object.entries(expected)) {
        const descriptor = visualGraphOperation(name);
        assert.ok(descriptor, `descriptor for '${name}' must exist`);
        assert.equal(descriptor.grant, grant, `grant for '${name}'`);
        const node = createVisualGraphNode('operation', { name });
        assert.equal(visualGraphNodeGrant(node), grant);
        assert.ok(CREATOR_RUNTIME_GRANTS.includes(grant),
            `grant '${grant}' must be a real runtime grant`);
    }
    assert.equal(visualGraphNodeGrant({ type: 'event', event: 'start' }), null);
    assert.equal(visualGraphNodeGrant({ type: 'branch' }), null);
});

test('node ids stay unique and readable', () => {
    const taken = new Set(['on-interact']);
    assert.equal(createVisualGraphNodeId('on-interact', taken), 'on-interact-2');
    taken.add('on-interact-2');
    assert.equal(createVisualGraphNodeId('on-interact', taken), 'on-interact-3');
    assert.equal(createVisualGraphNodeId('Set transform!', new Set()), 'set-transform');
    assert.equal(createVisualGraphNodeId('', new Set()), 'node');
});

test('arg slots round-trip through node serialization', () => {
    const invoke = visualGraphOperation('commands.invoke');
    const node = createVisualGraphNode('operation', { name: 'commands.invoke' });
    writeVisualGraphNodeArgs(node, invoke, ['component-1', 'play', { speed: 2 }]);
    assert.deepEqual(node.args, ['component-1', 'play', { speed: 2 }]);
    assert.deepEqual(readVisualGraphNodeArgs(node, invoke),
        ['component-1', 'play', { speed: 2 }]);

    const transform = visualGraphOperation('commands.transform');
    const transformNode = createVisualGraphNode('operation', { name: 'commands.transform' });
    const binding = { position: { from: 'variables', path: 'player.position' } };
    writeVisualGraphNodeArgs(transformNode, transform, [binding]);
    assert.deepEqual(transformNode.args, binding, 'single-style args serialize unwrapped');
    assert.deepEqual(readVisualGraphNodeArgs(transformNode, transform), [binding]);

    // Hand-authored graphs may store a bare value where a list is expected.
    const legacy = { type: 'command', command: 'logs.info', args: 'hello' };
    assert.deepEqual(readVisualGraphNodeArgs(legacy, null), ['hello']);
});

test('binding detection accepts the three runner sources only', () => {
    assert.ok(isBindingValue({ from: 'event', path: 'name' }));
    assert.ok(isBindingValue({ from: 'variables', path: 'player.position' }));
    assert.ok(isBindingValue({ from: 'storage', path: 'open' }));
    assert.ok(!isBindingValue({ from: 'elsewhere', path: 'x' }));
    assert.ok(!isBindingValue({ from: 'event' }));
    assert.ok(!isBindingValue('event.name'));
    assert.ok(!isBindingValue(null));
});

test('analyzeVisualGraph maps validator errors to their nodes', () => {
    const analysis = analyzeVisualGraph(graphWith([
        { id: 'on-start', type: 'event', event: 'start', next: 'missing-step' }
    ]), { grants: [] });
    assert.equal(analysis.valid, false);
    const issues = analysis.nodeIssues.get('on-start') || [];
    assert.ok(issues.some((issue) => issue.severity === 'error'
        && issue.message.includes('missing-step')),
        'the dangling edge error must attach to on-start');
});

test('analyzeVisualGraph surfaces grants, reachability, and empty args', () => {
    const analysis = analyzeVisualGraph(graphWith([
        { id: 'on-interact', type: 'event', event: 'interact', next: 'invoke' },
        {
            id: 'invoke', type: 'command', command: 'commands.invoke',
            args: ['', 'play', {}], next: null
        },
        { id: 'orphan', type: 'command', command: 'logs.info', args: ['hi'], next: null },
        { id: 'on-update', type: 'event', event: 'update', next: null }
    ]), { grants: ['logs'] });
    assert.equal(analysis.valid, true);
    assert.deepEqual(analysis.requiredGrants, ['commands.action', 'logs']);
    assert.deepEqual(analysis.missingGrants, ['commands.action']);
    const invokeIssues = analysis.nodeIssues.get('invoke') || [];
    assert.ok(invokeIssues.some((issue) => issue.message.includes('commands.action')));
    assert.ok(invokeIssues.some((issue) => issue.message.includes('Component is empty')));
    const orphanIssues = analysis.nodeIssues.get('orphan') || [];
    assert.ok(orphanIssues.some((issue) => issue.message.includes('No event reaches')));
    const updateIssues = analysis.nodeIssues.get('on-update') || [];
    assert.ok(updateIssues.some((issue) => issue.message.includes('no next step')));
    assert.equal(analysis.nodeCount, 4);
    assert.ok(analysis.nodeLimit >= 4);
});

test('event nodes warn when the host lacks the delivering component', () => {
    const graph = graphWith([
        { id: 'on-interact', type: 'event', event: 'interact', next: null },
        { id: 'on-enter', type: 'event', event: 'enter', next: null },
        { id: 'on-timer', type: 'event', event: 'timer', next: null }
    ]);
    const bare = analyzeVisualGraph(graph, { grants: [], hostComponents: [] });
    assert.ok((bare.nodeIssues.get('on-interact') || []).some((issue) =>
        issue.message.includes('Interaction, Trigger, or Portal')));
    assert.ok((bare.nodeIssues.get('on-enter') || []).some((issue) =>
        issue.message.includes('Trigger Volume')));
    assert.ok((bare.nodeIssues.get('on-timer') || []).some((issue) =>
        issue.message.includes('starts a timer')));

    const equipped = analyzeVisualGraph(graph, {
        grants: [],
        hostComponents: [
            { type: 'interaction', enabled: true },
            { type: 'trigger-volume' }
        ]
    });
    assert.ok(!(equipped.nodeIssues.get('on-interact') || []).some((issue) =>
        issue.message.includes('Interaction, Trigger, or Portal')));
    assert.ok(!(equipped.nodeIssues.get('on-enter') || []).some((issue) =>
        issue.message.includes('Trigger Volume')));

    const disabled = analyzeVisualGraph(graph, {
        grants: [],
        hostComponents: [{ type: 'interaction', enabled: false }]
    });
    assert.ok((disabled.nodeIssues.get('on-interact') || []).some((issue) =>
        issue.message.includes('Interaction, Trigger, or Portal')),
        'a disabled affordance must not count');

    // The matcher mirrors resolveObjectInteraction's settings, not just the
    // component types: a non-interact Trigger and a Portal that does not
    // activate on interact deliver nothing.
    const wrongSettings = analyzeVisualGraph(graph, {
        grants: [],
        hostComponents: [
            { type: 'trigger', properties: { event: 'enter' } },
            { type: 'portal-spawn', properties: { activateOnInteract: false } }
        ]
    });
    assert.ok((wrongSettings.nodeIssues.get('on-interact') || []).some((issue) =>
        issue.message.includes('Interaction, Trigger, or Portal')),
        'misconfigured affordances must still warn');
    for (const hostComponents of [
        [{ type: 'trigger' }],
        [{ type: 'trigger', properties: { event: 'interact' } }],
        [{ type: 'portal-spawn' }],
        [{ type: 'portal-spawn', properties: {} }]
    ]) {
        const delivering = analyzeVisualGraph(graph, { grants: [], hostComponents });
        assert.ok(!(delivering.nodeIssues.get('on-interact') || []).some((issue) =>
            issue.message.includes('Interaction, Trigger, or Portal')),
            `${JSON.stringify(hostComponents)} delivers interact`);
    }

    // Without host knowledge (spaces, tests) no affordance warnings appear.
    const unknownHost = analyzeVisualGraph(graph, { grants: [] });
    assert.ok(!(unknownHost.nodeIssues.get('on-interact') || []).some((issue) =>
        issue.message.includes('Interaction, Trigger, or Portal')));
});

test('every recipe validates, declares its exact grants, and lays out every node', () => {
    assert.ok(VISUAL_GRAPH_RECIPES.length >= 7);
    for (const recipe of VISUAL_GRAPH_RECIPES) {
        const result = validateCreatorGraph(recipe.graph);
        assert.deepEqual(result.errors, [], `recipe '${recipe.id}' must validate`);
        const analysis = analyzeVisualGraph(recipe.graph, { grants: recipe.grants });
        assert.deepEqual(analysis.missingGrants, [],
            `recipe '${recipe.id}' grants must cover its nodes`);
        assert.deepEqual(analysis.requiredGrants, [...recipe.grants].sort(),
            `recipe '${recipe.id}' must not declare unused grants`);
        assert.ok(recipe.graph.nodes.some((node) => node.type === 'event'),
            `recipe '${recipe.id}' needs an event entry`);
        for (const node of recipe.graph.nodes) {
            assert.ok(Number.isFinite(node.ui?.x) && Number.isFinite(node.ui?.y),
                `recipe '${recipe.id}' node '${node.id}' needs layout`);
        }
    }
});

test('instantiating a recipe remaps ids uniquely and preserves edges', () => {
    const recipe = VISUAL_GRAPH_RECIPES.find((entry) => entry.id === 'door-swing');
    // The editor passes every current node id, exactly like inserting the
    // same recipe a second time.
    const taken = recipe.graph.nodes.map((node) => node.id);
    const nodes = instantiateVisualGraphRecipe(recipe, {
        takenIds: taken,
        offset: { x: 10, y: 500 }
    });
    const ids = nodes.map((node) => node.id);
    assert.equal(new Set(ids).size, ids.length, 'ids must stay unique');
    for (const id of taken) assert.ok(!ids.includes(id), `id '${id}' must be remapped`);
    const branch = nodes.find((node) => node.type === 'branch');
    assert.ok(ids.includes(branch.then), 'then edge must follow the remap');
    assert.ok(ids.includes(branch.else), 'else edge must follow the remap');
    const combined = graphWith([
        ...recipe.graph.nodes,
        ...nodes
    ]);
    assert.deepEqual(validateCreatorGraph(combined).errors, [],
        'original plus inserted copy must coexist');
    assert.ok(nodes.every((node) => node.ui.y >= 500), 'offset must apply');
});

test('ensureVisualGraphLayout positions hand-authored graphs without touching authored layout', () => {
    const graph = ensureVisualGraphLayout(graphWith([
        { id: 'on-start', type: 'event', event: 'start', next: 'step-1' },
        { id: 'step-1', type: 'command', command: 'logs.info', args: ['a'], next: 'step-2' },
        { id: 'step-2', type: 'command', command: 'logs.info', args: ['b'], next: null },
        {
            id: 'placed', type: 'command', command: 'logs.info', args: ['c'],
            next: null, ui: { x: 1234, y: 567 }
        }
    ]));
    const byId = new Map(graph.nodes.map((node) => [node.id, node]));
    assert.deepEqual(byId.get('placed').ui, { x: 1234, y: 567 });
    assert.ok(byId.get('on-start').ui.x < byId.get('step-1').ui.x);
    assert.ok(byId.get('step-1').ui.x < byId.get('step-2').ui.x);
    for (const node of graph.nodes) {
        assert.ok(Number.isFinite(node.ui.x) && Number.isFinite(node.ui.y));
    }
});

test('layout metadata and comments survive the ABI validator and hashing path', () => {
    const graph = graphWith([
        {
            id: 'on-start', type: 'event', event: 'start', next: null,
            ui: { x: 40, y: 60 }
        }
    ]);
    graph.comments = [{ text: 'hello', x: 10, y: 10 }];
    const result = validateCreatorGraph(graph);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.graph.nodes[0].ui, { x: 40, y: 60 },
        'validator must clone layout through');
    assert.deepEqual(result.graph.comments, [{ text: 'hello', x: 10, y: 10 }]);
});

test('summaries stay short and readable', () => {
    const emit = createVisualGraphNode('operation', { name: 'commands.emit' });
    assert.ok(summarizeVisualGraphNode(emit).includes('signal'));
    const branch = {
        type: 'branch',
        value: { from: 'storage', path: 'open' },
        equals: true
    };
    assert.equal(summarizeVisualGraphNode(branch), 'storage.open = true?');
    assert.equal(summarizeVisualGraphNode({ type: 'event', event: 'update' }),
        'Runs continuously at the quota update rate.');
});

test('empty and fresh graphs behave', () => {
    const graph = emptyVisualGraph();
    assert.equal(graph.version, 1);
    assert.deepEqual(graph.nodes, []);
    const analysis = analyzeVisualGraph(graph, { grants: [] });
    assert.equal(analysis.valid, true);
    assert.equal(analysis.nodeCount, 0);
});

test('editor sessions carry across a reload as consumable state, never via close()', () => {
    const grid = { modules: { get: () => null, on: () => {}, off: () => {} } };
    const first = new VisualGraphEditorWindow(grid);
    const dirtyGraph = graphWith([
        { id: 'on-start', type: 'event', event: 'start', next: null, ui: { x: 40, y: 60 } }
    ]);
    const session = {
        destroyed: false,
        root: { isConnected: true },
        owner: first,
        target: { kind: 'object', id: 'entity-1' },
        componentId: 'component-1',
        working: dirtyGraph,
        dirty: true,
        pan: { x: -30, y: -12 },
        selectedId: 'on-start',
        exportCarriedState: VisualGraphSession.prototype.exportCarriedState,
        destroy() {
            this.destroyed = true;
            this.owner.sessions.delete(this);
        }
    };
    first.sessions.add(session);
    const closed = [];
    const desktopWindow = {
        kind: 'visual-graph-editor',
        params: { targetKind: 'object', targetId: 'entity-1', componentId: 'component-1' },
        entityId: null,
        close: () => closed.push('closed')
    };
    first.windowManager = { windows: new Set([desktopWindow]) };

    const exported = first.exportSessions();
    assert.equal(exported.length, 1);
    assert.equal(exported[0].dirty, true);
    assert.equal(exported[0].placed, false);
    assert.deepEqual(exported[0].params,
        { targetKind: 'object', targetId: 'entity-1', componentId: 'component-1' });
    assert.deepEqual(exported[0].working, dirtyGraph);

    first.destroy({ reloading: true });
    assert.deepEqual(closed, [],
        'lifecycle teardown must never close windows (a placed close retracts its entity)');
    assert.equal(session.destroyed, true, 'the old session itself is torn down');

    // The replacement instance consumes the carried state when the session
    // for the same component is rebuilt.
    const second = new VisualGraphEditorWindow(grid);
    second.restoreSessions(exported);
    const key = visualGraphSessionKey(exported[0].params);
    assert.ok(second._carriedState.has(key));
    const rebuilt = {
        owner: second,
        target: { kind: 'object', id: 'entity-1' },
        componentId: 'component-1',
        working: emptyVisualGraph(),
        dirty: false,
        pan: { x: 0, y: 0 },
        selectedId: null,
        _carryKey: VisualGraphSession.prototype._carryKey,
        _consumeCarriedState: VisualGraphSession.prototype._consumeCarriedState
    };
    assert.equal(rebuilt._consumeCarriedState(), true);
    assert.equal(rebuilt.dirty, true, 'unsaved edits survive the reload');
    assert.equal(rebuilt.working.nodes.length, 1);
    assert.deepEqual(rebuilt.pan, { x: -30, y: -12 });
    assert.equal(rebuilt.selectedId, 'on-start');
    assert.equal(second._carriedState.has(key), false, 'carry is consumed exactly once');

    // A clean session restores view state but keeps the fresh component load.
    second.restoreSessions([{ ...exported[0], dirty: false }]);
    const clean = {
        ...rebuilt,
        working: emptyVisualGraph(),
        dirty: false,
        pan: { x: 0, y: 0 },
        selectedId: null
    };
    assert.equal(clean._consumeCarriedState(), true);
    assert.equal(clean.dirty, false);
    assert.equal(clean.working.nodes.length, 0, 'clean sessions reload from the component');

    // Dead or disconnected sessions are not exported.
    const third = new VisualGraphEditorWindow(grid);
    third.windowManager = { windows: new Set() };
    third.sessions.add({ destroyed: true, root: { isConnected: true } });
    third.sessions.add({ destroyed: false, root: { isConnected: false } });
    assert.deepEqual(third.exportSessions(), []);
});

test('the Behavior component exposes the visual graph editor control', () => {
    const definition = createBehaviorComponentDefinition();
    assert.equal(definition.propertySchema.visualGraph.editor, 'visual-graph');
    assert.equal(definition.propertySchema.visualGraph.type, 'json');
});
