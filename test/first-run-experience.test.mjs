import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { ComponentRuntimeManager } from '../src/modules/core/components/ComponentRuntimeManager.js';
import { FirstRunExperience, FIRST_RUN_STATE_KEY, normalizeFirstRunState } from '../src/modules/core/ui/FirstRunExperience.js';
import { createStarterWorldRecords, STARTER_STATIONS } from '../src/modules/core/ui/StarterWorld.js';
import { ComponentRegistry } from '../src/modules/core/components/ComponentRegistry.js';
import { normalizeWorldUIDocument } from '../src/modules/core/components/WorldUIDocument.js';
import { createTriggerComponentDefinition, TriggerComponentRuntime } from '../src/modules/core/components/builtins/TriggerComponent.js';
import { createWorldUIComponentDefinition, WorldUIComponentRuntime } from '../src/modules/core/components/builtins/WorldUIComponent.js';
import { createTransformAnimatorComponentDefinition } from '../src/modules/core/components/builtins/TransformAnimatorComponent.js';
import { createPortalSpawnComponentDefinition } from '../src/modules/core/components/builtins/PortalSpawnComponent.js';
import { createTextSignComponentDefinition } from '../src/modules/core/components/builtins/TextSignComponent.js';

function harness({ marker = 1, state = null } = {}) {
    const stored = new Map(state ? [[FIRST_RUN_STATE_KEY, structuredClone(state)]] : []);
    const created = [], placements = [], switches = [], interactions = [];
    const entities = new Map([['existing-home-object', { id: 'existing-home-object', data: { name: 'My work' } }]]);
    const layers = [{ id: 0, name: 'Home' }, { id: 2, name: 'My project' }];
    let activeLayer = 2;
    const spaces = { api: {
        listLayers: () => structuredClone(layers), getActiveLayer: () => activeLayer,
        getContext: () => ({ type: 'personal' }),
        createLayer: async options => { const id = 3 + created.length; layers.push({ id, ...options }); created.push(id); return id; },
        switchLayer: async id => { activeLayer = id; switches.push(id); return true; },
        returnHome: async id => { activeLayer = id; switches.push(id); return true; }
    } };
    const ui = { api: {
        spawnEntityGraphFromData: async (records, _label, options) => {
            assert.equal(options.isCurrent(), true);
            placements.push(structuredClone(records));
            for (const record of records) entities.set(record.data.id, structuredClone(record));
            return records;
        },
        interactEntity: id => { interactions.push(id); return true; },
        frameEntities: () => true
    } };
    const modules = new Map([
        ['core.spaces', spaces], ['core.ui', ui],
        ['core.users', { api: { getCurrentUser: () => ({ publicKey: 'owner-key' }) } }],
        ['core.entities', { api: { get: id => entities.get(id) } }],
        ['core.storage', { api: { getUserSettings: async () => marker === null ? {} : { firstRunExperienceVersion: marker } } }]
    ]);
    const grid = {
        moduleId: 'core.ui', profileManager: { session: { firstRunExperienceVersion: marker } }, modules: { get: id => modules.get(id) },
        storage: { get: key => structuredClone(stored.get(key)), set: (key, value) => stored.set(key, structuredClone(value)) }
    };
    const controller = new AbortController();
    const wm = { windows: new Set(), registerKind: () => () => {} };
    const experience = new FirstRunExperience(grid, wm, { signal: controller.signal });
    return { grid, experience, modules, stored, entities, created, placements, switches, interactions, layers, controller, wm,
        active: () => activeLayer, setActive: id => { activeLayer = id; } };
}

test('missing preferences never classify returning, imported, or legacy identities as new', async () => {
    for (const marker of [null, 0, 2, true, '1']) {
        const h = harness({ marker });
        h.experience.open = () => assert.fail('must not open automatically');
        assert.equal(await h.experience.start(), false);
        assert.equal(h.created.length, 0);
    }
    const h = harness(); let opens = 0;
    h.experience.open = () => { opens++; h.experience._save({ opened: true }); return {}; };
    assert.equal(await h.experience.start(), true);
    assert.equal(await h.experience.start(), false);
    assert.equal(opens, 1);
    assert.equal(h.created.length, 0, 'showing onboarding cannot modify any world');
});

test('starter placement creates an independent layer and preserves the user home and authored edits', async () => {
    const h = harness();
    const beforeHome = structuredClone(h.entities.get('existing-home-object'));
    const id = await h.experience.visitStarter();
    assert.equal(id, 3); assert.equal(h.active(), 3);
    assert.deepEqual(h.created, [3]); assert.equal(h.placements.length, 1);
    assert.deepEqual(h.entities.get('existing-home-object'), beforeHome);
    const state = h.stored.get(FIRST_RUN_STATE_KEY);
    assert.equal(state.homeLayerId, 2); assert.equal(state.contentInstalled, true);
    const portal = h.placements[0].flatMap(record => record.data.components || []).find(component => component.type === 'portal-spawn');
    assert.equal(portal.properties.targetLayer, 2);
    const changed = h.placements[0][0].data.id;
    h.entities.get(changed).data.name = 'Renamed by user';
    await h.experience.returnHome(); assert.equal(h.active(), 2);
    await h.experience.visitStarter();
    assert.equal(h.created.length, 1); assert.equal(h.placements.length, 1);
    assert.equal(h.entities.get(changed).data.name, 'Renamed by user');
});

test('simultaneous launch actions share one placement and the real interaction is used', async () => {
    const h = harness();
    const first = h.experience.visitStarter();
    const second = h.experience.visitStarter();
    assert.equal(first, second);
    await Promise.all([first, second]);
    assert.equal(h.created.length, 1); assert.equal(h.placements.length, 1);
    await h.experience.trySculpture();
    assert.deepEqual(h.interactions, [`${h.stored.get(FIRST_RUN_STATE_KEY).seed}-Sculpture`]);
});

test('interrupted state reuses its committed content and never resets user changes', async () => {
    const h = harness({ state: { layerId: 2, seed: 'recovered', contentInstalled: false } });
    h.entities.set('recovered-Sculpture', { data: { name: 'Edited sculpture' } });
    await h.experience.visitStarter();
    assert.equal(h.created.length, 0); assert.equal(h.placements.length, 0);
    assert.equal(h.stored.get(FIRST_RUN_STATE_KEY).contentInstalled, true);
    assert.equal(h.entities.get('recovered-Sculpture').data.name, 'Edited sculpture');
});

test('layer switch or UI unload cancels outstanding authored placement', async () => {
    const h = harness(); let resolve;
    h.modules.get('core.ui').api.spawnEntityGraphFromData = async (_records, _label, options) => {
        await new Promise(done => { resolve = done; });
        assert.equal(options.isCurrent(), false);
        throw new Error('placement cancelled');
    };
    const pending = h.experience.visitStarter();
    while (!resolve) await Promise.resolve();
    h.setActive(0); resolve();
    await assert.rejects(pending, /cancelled/);
    assert.equal(h.stored.get(FIRST_RUN_STATE_KEY).contentInstalled, false);
    h.experience.destroy();
    await assert.rejects(h.experience.visitStarter(), /closed or reloaded/);
});

test('skip is persistent, reversible, and does not erase or switch a personal layer', async () => {
    const h = harness();
    h.experience.skip();
    assert.equal(h.stored.get(FIRST_RUN_STATE_KEY).skipped, true);
    assert.equal(await h.experience.start(), false);
    assert.equal(h.active(), 2); assert.equal(h.created.length, 0);
    await h.experience.visitStarter();
    assert.equal(h.stored.get(FIRST_RUN_STATE_KEY).skipped, false);
    assert.equal(h.placements.length, 1);
});

test('starter world restores as ordinary validated components with resolvable action targets', () => {
    const records = createStarterWorldRecords('fixture', { homeLayerId: 7, owner: 'owner' });
    assert.deepEqual(JSON.parse(JSON.stringify(records)), records);
    assert.equal(new Set(records.map(record => record.data.id)).size, records.length);
    assert.equal(STARTER_STATIONS.length, 5);
    const registry = new ComponentRegistry();
    for (const create of [createTriggerComponentDefinition, createWorldUIComponentDefinition,
        createTransformAnimatorComponentDefinition, createPortalSpawnComponentDefinition, createTextSignComponentDefinition]) registry.register(create());
    const targets = new Map(records.map(record => [record.data.id, record]));
    for (const record of records) for (const component of record.data.components || []) {
        const prepared = registry.prepare(component, 'object');
        assert.equal(prepared.known, true);
        assert.deepEqual(prepared.errors, [], `${record.data.name}: ${JSON.stringify(prepared.errors)}`);
        if (component.type === 'world-ui') {
            const model = normalizeWorldUIDocument(component.properties.document);
            assert.equal(model.root.children[1].events.activate, 'lift');
        }
        for (const action of component.properties.actions || []) {
            assert.ok(targets.get(action.target.objectId)?.data.components.some(c => c.id === action.target.componentId));
        }
    }
});

test('a named message trigger excludes focus/blur, with blank preserving existing behavior', async () => {
    const calls = [];
    const component = { id: 'trigger', properties: { event: 'message', message: 'lift', actions: [{ type: 'test' }] } };
    const runtime = new TriggerComponentRuntime({ getComponent: () => component,
        host: {}, manager: { executeTriggerAction: async (_host, action, event) => { calls.push(event.name); } } });
    assert.equal(await runtime.handleEvent('message', { name: 'focus' }), false);
    assert.equal(await runtime.handleEvent('message', { name: 'blur' }), false);
    assert.equal(await runtime.handleEvent('message', { name: 'lift' }), true);
    assert.deepEqual(calls, ['lift']);
    component.properties.message = '';
    assert.equal(await runtime.handleEvent('message', { name: 'other' }), true);
    runtime.destroy();
    assert.equal(await runtime.handleEvent('message', { name: 'lift' }), false);
});

test('invalid saved pointers cannot target negative/foreign layer IDs or arbitrary object prefixes', () => {
    const state = normalizeFirstRunState({ layerId: -1, homeLayerId: Infinity, seed: '../../private', opened: 'yes' });
    assert.equal(state.layerId, null); assert.equal(state.homeLayerId, 0);
    assert.equal(state.seed, null); assert.equal(state.opened, false);
    assert.throws(() => createStarterWorldRecords('../../private'), /stable seed/);
});


test('skip cancels a pending playground launch before it can change the active world', async () => {
    const h = harness(); let resolve;
    h.modules.get('core.spaces').api.createLayer = () => new Promise(done => { resolve = done; });
    const pending = h.experience.visitStarter();
    h.experience.skip(); resolve(3);
    await assert.rejects(pending, /cancelled/);
    assert.equal(h.active(), 2); assert.equal(h.placements.length, 0);
    assert.equal(h.stored.get(FIRST_RUN_STATE_KEY).skipped, true);
});


test('the starter World UI emission runs its real Trigger and Transform Animator in the runtime manager', async () => {
    const records = createStarterWorldRecords('runtime');
    const objects = new Map();
    for (const source of records.filter(record => ['runtime-Sculpture', 'runtime-Lift / lower sculpture'].includes(record.data.id))) {
        const mesh = new THREE.Object3D();
        mesh.position.copy(source.data.position);
        objects.set(source.data.id, { id: source.data.id, data: structuredClone(source.data), mesh,
            position: mesh.position, rotation: mesh.rotation, scale: mesh.scale });
    }
    const registry = new ComponentRegistry();
    registry.register(createTriggerComponentDefinition());
    registry.register(createTransformAnimatorComponentDefinition());
    const grid = { modules: { get: id => id === 'core.entities' ? { api: { get: key => objects.get(key) } } : null,
        emit() {} } };
    const runtime = new ComponentRuntimeManager(grid, registry, { get: () => null }, { api: {} });
    for (const object of objects.values()) runtime.attachObject(object);
    for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve));
    const animator = runtime.getRecord('runtime-sculpture-motion').runtime;
    const control = objects.get('runtime-Lift / lower sculpture');
    const uiComponent = control.data.components.find(component => component.type === 'world-ui');
    const worldUI = new WorldUIComponentRuntime({ grid, object: control, component: uiComponent,
        target: { kind: 'object', id: control.id }, getComponent: () => uiComponent, manager: runtime });
    worldUI.surface = { interactive: true, destroy() {} };
    assert.equal(animator.playing, false);
    worldUI._emit({ event: 'focus', kind: 'focus', nodeId: 'lift' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(animator.playing, false, 'focusing a button does not trigger the action');
    worldUI._emit({ event: 'lift', kind: 'activate', nodeId: 'lift' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(animator.playing, true);
    runtime.update(0.65);
    assert.ok(objects.get('runtime-Sculpture').position.y > 1.35, 'the authored sculpture actually moves');
    assert.equal(objects.get('runtime-Sculpture').data.position.y, 1.35, 'runtime motion does not bake into authored data');
    worldUI.destroy(); runtime.destroy();
});
