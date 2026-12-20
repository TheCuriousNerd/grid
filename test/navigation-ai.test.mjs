// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';

import { buildNavigationMesh } from '../src/modules/core/navigation/NavigationMesh.js';
import { NavigationService } from '../src/modules/core/navigation/NavigationService.js';
import { NavigationAgentSystem } from '../src/modules/core/navigation/NavigationAgentSystem.js';
import { PerceptionService } from '../src/modules/core/navigation/PerceptionService.js';
import {
    BehaviorTreeRuntime,
    InspectableBlackboard,
    validateBehaviorAsset
} from '../src/modules/core/navigation/BehaviorTreeRuntime.js';
import { NAVIGATION_COMPONENT_DEFINITIONS } from '../src/modules/core/navigation/NavigationComponents.js';
import {
    createComponentPropertySchema,
    validateComponentSchema
} from '../src/modules/core/components/ComponentSchema.js';

async function navigationService() {
    const data = await buildNavigationMesh({
        sources: [{
            id: 'floor', walkable: true, solid: true,
            shape: { type: 'box', size: { x: 8, y: 0.2, z: 8 } },
            position: { x: 0, y: 0, z: 0 }
        }],
        profile: {
            cellSize: 0.5, cellHeight: 0.2, agentRadius: 0.25,
            agentHeight: 1.7, maxSlope: 45, stepHeight: 0.4
        }
    });
    const service = new NavigationService();
    service.install('mesh-owner', 'main', data);
    return service;
}

test('agent budgets rotate deterministically without starving later agents', async () => {
    const navigation = await navigationService();
    const system = new NavigationAgentSystem(navigation, {
        limits: { agentsPerStep: 1, maxRepathsPerStep: 1 }
    });
    for (const id of ['b', 'a']) {
        system.upsert('owner', {
            id, meshId: 'main', position: { x: -1.75, y: 0.1, z: id === 'a' ? 0.25 : -0.25 },
            destination: { x: 1.75, y: 0.1, z: id === 'a' ? 0.25 : -0.25 },
            speed: 2, acceleration: 100, radius: 0.2
        });
    }
    const first = system.step(0.1);
    assert.deepEqual(first, {
        processed: 1, simulated: 1, observers: 0, repaths: 1, deferredRepaths: 0
    });
    assert.ok(system.getState('a').position.x > -1.75);
    assert.equal(system.getState('b').position.x, -1.75);
    system.step(0.1);
    assert.ok(system.getState('b').position.x > -1.75);
});

test('agent simulation honors authority and reports stuck movement', async () => {
    const navigation = await navigationService();
    const diagnostics = [];
    const system = new NavigationAgentSystem(navigation, {
        authority(operation, details) {
            return operation !== 'simulate-agent' || details.agentId !== 'observer';
        },
        moveAgent() {
            return false;
        },
        onDiagnostic(diagnostic) {
            diagnostics.push(diagnostic);
        }
    });
    system.upsert('owner', {
        id: 'observer', meshId: 'main', position: { x: -2, y: 0.1, z: 0.25 },
        destination: { x: 2, y: 0.1, z: 0.25 }
    });
    system.upsert('owner', {
        id: 'stuck', meshId: 'main', position: { x: -2, y: 0.1, z: -0.25 },
        destination: { x: 2, y: 0.1, z: -0.25 },
        speed: 2, acceleration: 100, stuckSeconds: 0.1,
        stuckDistancePerSecond: 0.001
    });
    system.step(0.1);
    assert.equal(system.getState('observer').status, 'observer');
    assert.equal(system.getState('stuck').status, 'stuck');
    assert.equal(diagnostics[0].type, 'agent-stuck');
});

test('perception bounds candidates, view cones, occlusion, permissions, and inboxes', () => {
    const service = new PerceptionService({
        limits: { maxInboxEventsPerSensor: 2 },
        authority(operation, details) {
            return operation !== 'perceive-candidate' || details.candidateId !== 'private';
        },
        spatialQueries: {
            segmentCast({ end }) {
                return end.x > 0.5 ? [{ proxyId: 'wall', distance: 0.5 }] : [];
            }
        }
    });
    service.upsertSensor('owner', {
        id: 'eyes', range: 10, fieldOfViewDegrees: 90, requireLineOfSight: true,
        maxCandidates: 8, maxResults: 3, maxRaycasts: 3
    });
    const result = service.sense('eyes', {
        origin: { x: 0, y: 0, z: 0 }, forward: { x: 0, y: 0, z: -1 },
        candidates: [
            { id: 'visible', proxyId: 'visible-proxy', position: { x: 0, y: 0, z: -2 } },
            { id: 'occluded', proxyId: 'target-proxy', position: { x: 1, y: 0, z: -2 } },
            { id: 'outside-cone', position: { x: -3, y: 0, z: 0 } },
            { id: 'private', position: { x: 0, y: 0, z: -1 } }
        ]
    });
    assert.equal(result.status, 'ready');
    assert.deepEqual(result.results.map(({ id }) => id), ['visible']);
    assert.equal(result.diagnostics.raycasts, 2);

    service.pushInput('eyes', { name: 'one' });
    service.pushInput('eyes', { name: 'two' });
    service.pushInput('eyes', { name: 'three' });
    assert.deepEqual(
        service.drainInputs('owner', 'eyes').map(({ payload }) => payload.name),
        ['two', 'three']
    );
    assert.equal(service.getStats().inboxDrops, 1);
});

test('behavior trees use only the safe query and command capability ABI', async () => {
    const calls = [];
    const asset = {
        version: 1,
        kind: 'behavior-tree',
        root: 'root',
        blackboard: { initial: { enabled: true } },
        nodes: [
            { id: 'root', type: 'sequence', children: ['enabled', 'sense', 'act'] },
            { id: 'enabled', type: 'condition', key: 'enabled', operator: 'truthy' },
            { id: 'sense', type: 'query', name: 'perception', options: { range: 5 },
                writeTo: 'target', successWhen: 'non-null' },
            { id: 'act', type: 'commands', commands: [
                { type: 'set-property', target: { kind: 'component', componentId: 'agent' },
                    property: 'target', value: { $blackboard: 'target' } }
            ] }
        ]
    };
    const validation = validateBehaviorAsset(asset);
    assert.equal(validation.valid, true);
    const runtime = new BehaviorTreeRuntime(asset, {
        capabilities: {
            async query(name, options) {
                calls.push(['query', name, options]);
                return { id: 'player' };
            },
            async applyCommands(commands, metadata) {
                calls.push(['commands', commands, metadata.source]);
                return true;
            }
        }
    });
    const result = await runtime.tick(0.1);
    assert.equal(result.status, 'success');
    assert.equal(runtime.blackboard.get('target').id, 'player');
    assert.deepEqual(calls[0], ['query', 'perception', { range: 5 }]);
    assert.equal(calls[1][0], 'commands');
    assert.equal(calls[1][1][0].value.id, 'player');
    assert.equal(calls[1][2], 'engine-native-ai');
});

test('behavior execution is non-overlapping and fails closed at budgets', async () => {
    let release;
    const waiting = new Promise((resolve) => { release = resolve; });
    const queryAsset = {
        version: 1, kind: 'behavior-tree', root: 'query',
        nodes: [{ id: 'query', type: 'query', name: 'slow', successWhen: 'always' }]
    };
    const runtime = new BehaviorTreeRuntime(queryAsset, {
        capabilities: { query: () => waiting }
    });
    const first = runtime.tick(0.1);
    assert.equal((await runtime.tick(0.1)).status, 'busy');
    release(true);
    assert.equal((await first).status, 'success');

    const bounded = new BehaviorTreeRuntime({
        version: 1, kind: 'behavior-tree', root: 'root',
        nodes: [
            { id: 'root', type: 'sequence', children: ['one', 'two', 'three'] },
            { id: 'one', type: 'succeed' },
            { id: 'two', type: 'succeed' },
            { id: 'three', type: 'succeed' }
        ]
    }, { limits: { maxStepsPerTick: 2 } });
    assert.equal((await bounded.tick(0.1)).status, 'budget-exhausted');
});

test('state graphs consume events and blackboards enforce clone/size limits', async () => {
    const phases = [];
    const runtime = new BehaviorTreeRuntime({
        version: 1, kind: 'state-graph', initialState: 'idle',
        states: [
            { id: 'idle', onEnter: [{ type: 'log', value: 'idle' }], transitions: [
                { to: 'active', when: { operator: 'event', name: 'wake' },
                    commands: [{ type: 'log', value: 'wake' }] }
            ] },
            { id: 'active', onEnter: [{ type: 'log', value: 'active' }] }
        ]
    }, {
        capabilities: {
            applyCommands(_commands, metadata) {
                phases.push(metadata.phase);
                return true;
            }
        }
    });
    runtime.pushEvent('wake', { source: 'test' });
    const result = await runtime.tick(0.1);
    assert.equal(result.status, 'transitioned');
    assert.equal(result.state, 'active');
    assert.deepEqual(phases, ['state-enter:idle', 'state-transition:idle:active', 'state-enter:active']);

    const blackboard = new InspectableBlackboard({}, {
        limits: { maxBlackboardKeys: 1, maxValueBytes: 8, maxBlackboardBytes: 16 }
    });
    blackboard.set('a', 1);
    assert.throws(() => blackboard.set('b', 2), /key budget/);
    assert.throws(() => blackboard.set('a', 'a very long value'), /exceeds/);
});

test('navigation component definitions expose the complete Tier 14 authoring surface', () => {
    assert.deepEqual(
        NAVIGATION_COMPONENT_DEFINITIONS.map(({ type }) => type),
        ['navigation-mesh', 'navigation-obstacle', 'navigation-agent', 'ai-perception', 'behavior-tree']
    );
    assert.equal(new Set(NAVIGATION_COMPONENT_DEFINITIONS.map(({ type }) => type)).size, 5);
    for (const definition of NAVIGATION_COMPONENT_DEFINITIONS) {
        assert.equal(definition.version, 1);
        assert.equal(typeof definition.createRuntime, 'function');
    }
});

test('area costs and blackboards are structured, validated editor fields rather than raw JSON', () => {
    const agent = NAVIGATION_COMPONENT_DEFINITIONS.find(({ type }) => type === 'navigation-agent');
    const tree = NAVIGATION_COMPONENT_DEFINITIONS.find(({ type }) => type === 'behavior-tree');

    const areaCosts = agent.propertySchema.areaCosts;
    assert.equal(areaCosts.type, 'map');
    assert.equal(areaCosts.values.type, 'number');
    const agentSchema = createComponentPropertySchema(
        agent.propertySchema, agent.defaultProperties);
    const goodAgent = validateComponentSchema(agentSchema, {
        ...agent.defaultProperties,
        areaCosts: { water: 4, road: 0.5 }
    });
    assert.deepEqual(goodAgent.filter((error) => error.path.startsWith('properties.areaCosts')), []);
    const badAgent = validateComponentSchema(agentSchema, {
        ...agent.defaultProperties,
        areaCosts: { water: 'expensive' }
    });
    assert.ok(badAgent.some((error) => error.path === 'properties.areaCosts.water'),
        'non-numeric area costs are reported at their exact path');

    const blackboard = tree.propertySchema.blackboard;
    assert.equal(blackboard.type, 'map');
    assert.equal(blackboard.values.type, 'union');
    const treeSchema = createComponentPropertySchema(
        tree.propertySchema, tree.defaultProperties);
    const goodTree = validateComponentSchema(treeSchema, {
        ...tree.defaultProperties,
        blackboard: {
            name: 'guard',
            alerted: false,
            patrols: 3,
            waypoints: { list: [1, 2, 3] }
        }
    });
    assert.deepEqual(goodTree.filter((error) => error.path.startsWith('properties.blackboard')), []);
});
