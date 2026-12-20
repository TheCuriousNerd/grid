// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';

import { PhysicsWorld } from '../src/modules/core/physics/PhysicsWorld.js';
import {
    PHYSICS_SCENARIOS,
    getPhysicsScenario,
    runPhysicsScenario
} from '../src/modules/core/physics/PhysicsScenarios.js';

// Every Physics Lab scenario is a regression test: the same data the in-world
// lab spawns must meet its measured expectations headlessly.
for (const scenario of PHYSICS_SCENARIOS) {
    test(`physics lab: ${scenario.id} — ${scenario.title}`, () => {
        const result = runPhysicsScenario(scenario, { World: PhysicsWorld });
        assert.deepEqual(result.errors, []);
        assert.equal(result.nan, false, 'no body state may become NaN');
        const failures = result.checks.filter((check) => !check.pass)
            .map((check) => `${check.label}: ${check.value} (expected ${check.expected})`);
        assert.deepEqual(failures, []);
    });
}

test('physics lab catalog is unique, bounded, and spawnable', () => {
    const ids = PHYSICS_SCENARIOS.map((scenario) => scenario.id);
    assert.equal(new Set(ids).size, ids.length);
    for (const scenario of PHYSICS_SCENARIOS) {
        assert.ok(scenario.footprint.x > 0 && scenario.footprint.z > 0, `${scenario.id} has a footprint`);
        assert.ok(scenario.bodies.length <= 64, `${scenario.id} stays small enough to spawn`);
        const bodyIds = new Set(scenario.bodies.map((body) => body.id));
        assert.equal(bodyIds.size, scenario.bodies.length, `${scenario.id} body ids are unique`);
        for (const joint of scenario.joints) {
            assert.ok(bodyIds.has(joint.bodyA) && bodyIds.has(joint.bodyB), `${scenario.id}/${joint.id} targets its bodies`);
        }
        for (const event of scenario.events) assert.ok(bodyIds.has(event.body), `${scenario.id} event targets a body`);
        assert.ok(scenario.checks.length > 0);
    }
    assert.equal(getPhysicsScenario('chain').id, 'chain');
    assert.equal(getPhysicsScenario('missing'), null);
});

test('physics lab records place every scenario as a self-consistent object graph', async () => {
    const { buildPhysicsLabRecords, layoutPhysicsLab } = await import('../src/modules/core/physics/PhysicsLab.js');
    let counter = 0;
    const createId = () => `object-${++counter}`;
    const types = new Set(['core:cube', 'core:sphere', 'core:capsule', 'core:cylinder', 'core:torus', 'core:group']);
    const placements = layoutPhysicsLab(PHYSICS_SCENARIOS, { x: 0, y: 0, z: -20 });
    assert.equal(placements.length, PHYSICS_SCENARIOS.length);
    const records = placements.flatMap(({ scenario, origin }) =>
        buildPhysicsLabRecords(scenario, { origin, createId }));
    const objectIds = new Set();
    const componentIds = new Set();
    const bodies = new Map();
    for (const record of records) {
        assert.ok(types.has(record.type), `${record.type} is a core primitive`);
        assert.ok(!objectIds.has(record.data.id), 'object ids are unique');
        objectIds.add(record.data.id);
        assert.ok(Number.isFinite(record.data.position.x + record.data.position.y + record.data.position.z));
        assert.equal(typeof record.data.physicsLab?.scenario, 'string');
        for (const component of record.data.components) {
            assert.ok(!componentIds.has(component.id), `component id ${component.id} is unique across the lab`);
            componentIds.add(component.id);
            if (component.type === 'rigid-body') bodies.set(component.id, record.data.id);
        }
    }
    const resolves = (ref) => bodies.get(ref.componentId) === ref.objectId;
    for (const record of records) {
        for (const component of record.data.components) {
            if (component.type === 'physics-joint') {
                assert.ok(resolves(component.properties.bodyA) && resolves(component.properties.bodyB),
                    `${component.id} targets placed rigid bodies`);
            }
            if (component.type === 'trigger') {
                for (const action of component.properties.actions) assert.ok(resolves(action.target));
            }
            if (component.type === 'parent-attachment') {
                assert.ok(objectIds.has(component.properties.parentObjectId));
            }
        }
    }
    const again = buildPhysicsLabRecords(PHYSICS_SCENARIOS[0], { origin: { x: 0, y: 0, z: 0 }, createId });
    assert.ok(again.every((record) => record.data.components.every((component) => !componentIds.has(component.id))),
        'placing a scenario twice never reuses a physics body id');
});

test('physics lab clear removes only placed lab objects on the active layer', async () => {
    const { registerPhysicsLabConsoleCommand } = await import('../src/modules/core/physics/PhysicsLab.js');
    const entities = new Map([
        ['chain-link', { data: { physicsLab: { scenario: 'chain', version: 1 } } }],
        ['bridge-plank', { data: { physicsLab: { scenario: 'rope-bridge', version: 1 } } }],
        ['user-cube', { data: {} }]
    ]);
    const removals = [];
    const logs = [];
    let handler = null;
    const modules = new Map([
        ['core.console', { api: {
            registerCommand: (name, run) => { handler = run; return () => {}; },
            log: (message) => logs.push(message)
        } }],
        ['core.entities', { api: { get: (id) => entities.get(id) || null } }],
        ['core.spaces', { api: { getActiveEntityIds: () => new Set(entities.keys()) } }],
        ['core.ui', { api: { removeEntities: (ids, label) => { removals.push({ ids, label }); return true; } } }]
    ]);
    registerPhysicsLabConsoleCommand({ grid: { moduleId: 'core.physics', modules: { get: (id) => modules.get(id) } } });

    await handler(['lab', 'clear', 'chain']);
    assert.deepEqual(removals.at(-1), { ids: ['chain-link'], label: 'Clear Physics Lab' });
    await handler(['lab', 'clear']);
    assert.deepEqual(removals.at(-1).ids, ['chain-link', 'bridge-plank'], 'the user cube stays');
    await handler(['lab', 'clear', 'nonexistent']);
    assert.equal(removals.length, 2);
    assert.match(logs.at(-1), /Unknown scenario/);
});
