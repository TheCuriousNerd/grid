import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { createSpaceUsersComponentDefinition, SpaceUsersComponentRuntime } from '../src/modules/core/components/builtins/SpaceUsersComponent.js';
import { createSpaceSpawnPointComponentDefinition } from '../src/modules/core/components/builtins/SpaceSpawnPointComponent.js';
import { createSpaceGridComponentDefinition } from '../src/modules/core/components/builtins/SpaceGridComponent.js';
import { createSpaceLightingComponentDefinition } from '../src/modules/core/components/builtins/SpaceLightingComponent.js';
import { SpaceMap } from '../src/modules/core/ui/SpaceMap.js';
import { ComponentRuntimeManager } from '../src/modules/core/components/ComponentRuntimeManager.js';
import { FirstRunExperience, FIRST_RUN_STATE_KEY, normalizeFirstRunState } from '../src/modules/core/ui/FirstRunExperience.js';
import { createStarterWorldRecords, STARTER_GUIDE_KIND, STARTER_WORLD_VERSION, STARTER_BROWSER_URL, createStarterSpaceOperations, starterArrivalPose } from '../src/modules/core/ui/StarterWorld.js';
import { ComponentRegistry } from '../src/modules/core/components/ComponentRegistry.js';
import { normalizeWorldUIDocument } from '../src/modules/core/components/WorldUIDocument.js';
import { createTriggerComponentDefinition, TriggerComponentRuntime } from '../src/modules/core/components/builtins/TriggerComponent.js';
import { createWorldUIComponentDefinition, WorldUIComponentRuntime } from '../src/modules/core/components/builtins/WorldUIComponent.js';
import { createTransformAnimatorComponentDefinition } from '../src/modules/core/components/builtins/TransformAnimatorComponent.js';
import { createPortalSpawnComponentDefinition } from '../src/modules/core/components/builtins/PortalSpawnComponent.js';
import { createTextSignComponentDefinition } from '../src/modules/core/components/builtins/TextSignComponent.js';
import { createMaterialSurfaceComponentDefinition } from '../src/modules/core/components/builtins/MaterialSurfaceComponent.js';
import { createLightComponentDefinition } from '../src/modules/core/components/builtins/LightComponent.js';
import { createParticleEffectsComponentDefinition } from '../src/modules/core/components/builtins/ParticleEffectsComponent.js';
import { createParentAttachmentComponentDefinition } from '../src/modules/core/components/builtins/ParentAttachmentComponent.js';
import { createPhysicsColliderComponentDefinition, createRigidBodyComponentDefinition } from '../src/modules/core/physics/index.js';

function harness({ marker = 1, state = null } = {}) {
    const stored = new Map(state ? [[FIRST_RUN_STATE_KEY, structuredClone(state)]] : []);
    const created = [], placements = [], switches = [], interactions = [], frames = [];
    const entities = new Map([['existing-home-object', { id: 'existing-home-object', data: { name: 'My work' } }]]);
    const layers = [{ id: 0, name: 'Home', owner: 'owner-key', created: 1000 },
        { id: 2, name: 'My project', owner: 'owner-key', created: 2000 }];
    let activeLayer = 2;
    const spaces = { api: {
        listLayers: () => structuredClone(layers), getActiveLayer: () => activeLayer,
        getLayerInfo: id => structuredClone(layers.find(layer => layer.id === id)),
        getContext: () => ({ type: 'personal' }),
        createLayer: async options => { let id = 3; while (layers.some(layer => layer.id === id)) id++;
            layers.push({ id, owner: 'owner-key', created: 10000 + id, ...options }); created.push(id); return id; },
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
        frameEntities: ids => { frames.push([...ids]); return true; },
        goToEntity: id => { frames.push([id]); return true; }
    } };
    const spaceComponents = new Map();
    const componentAPI = {
        getComponentsWithRevision: target => ({ components: structuredClone(spaceComponents.get(target.id) || []), revision: 'initial' }),
        applyComponentTransaction: async (target, operations, options) => {
            assert.equal(options.isCurrent(), true); assert.equal(options.signal.aborted, false);
            const records = spaceComponents.get(target.id) || [];
            for (const op of operations) records.push({ id: op.id, type: op.type, properties: structuredClone(op.properties), enabled: true });
            spaceComponents.set(target.id, records);
            return { components: records };
        }
    };
    const modules = new Map([
        ['core.spaces', spaces], ['core.ui', ui], ['core.components', { api: componentAPI }],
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
    return { grid, experience, modules, stored, entities, created, placements, switches, interactions, frames, layers, controller, wm, spaceComponents,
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

test('profile progress restores before guide registration when the renderer origin has changed', async () => {
    const h = harness({ state: { opened: true } }), documents = new Map();
    h.grid.storage.getDurable = async key => structuredClone(documents.get(key) ?? null);
    h.grid.storage.setDurable = async (key, value) => { documents.set(key, structuredClone(value)); };
    await h.experience.init();
    await h.experience.visitStarter();
    const saved = h.experience._state();
    assert.equal(documents.get(FIRST_RUN_STATE_KEY).contentInstalled, true);
    h.experience.destroy();
    h.stored.clear(); // a different localhost port has no localStorage cache
    const restored = new FirstRunExperience(h.grid, h.wm, { signal: h.controller.signal });
    const kinds = new Map();
    h.wm.registerKind = (kind, build) => { kinds.set(kind, build); return () => {}; };
    restored._options = options => options;
    await restored.init();
    assert.deepEqual(restored._state(), saved);
    assert.equal(await restored.start(), false, 'the saved profile is not enrolled again');
    const guideId = `${saved.seed}-Playground guide`;
    assert.deepEqual(kinds.get(STARTER_GUIDE_KIND)({}, { entity: { id: guideId, data: { owner: 'owner-key' } } }),
        { guide: true, anchorId: guideId });
    await restored.visitStarter();
    assert.equal(h.created.length, 1);
    assert.equal(h.placements.length, 1);
    assert.equal(restored._state().homeLayerId, 2);
});

test('unavailable profile documents cannot create another playground, and failed pointer writes are retryable', async () => {
    const h = harness();
    let readFails = true, writeFails = true;
    h.grid.storage.getDurable = async () => { if (readFails) throw new Error('offline'); return null; };
    h.grid.storage.setDurable = async () => { if (writeFails) throw new Error('save failed'); };
    await h.experience.init();
    assert.equal(await h.experience.start(), false);
    await assert.rejects(h.experience.visitStarter(), /offline/);
    assert.equal(h.created.length, 0);
    readFails = false;
    await assert.rejects(h.experience.visitStarter(), /save failed/);
    assert.equal(h.created.length, 1);
    assert.equal(h.placements.length, 0, 'the layer pointer must be durable before world content is placed');
    writeFails = false;
    await h.experience.visitStarter();
    assert.equal(h.created.length, 1, 'retry reuses the reserved layer');
    assert.equal(h.placements.length, 1);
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
    const h = harness({ state: { layerId: 2, layerIdentity: { owner: 'owner-key', created: 2000 }, seed: 'recovered', contentInstalled: false } });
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
    const registry = new ComponentRegistry();
    for (const create of [createTriggerComponentDefinition, createWorldUIComponentDefinition,
        createTransformAnimatorComponentDefinition, createPortalSpawnComponentDefinition, createTextSignComponentDefinition,
        createMaterialSurfaceComponentDefinition, createLightComponentDefinition, createParticleEffectsComponentDefinition,
        createParentAttachmentComponentDefinition, createPhysicsColliderComponentDefinition, createRigidBodyComponentDefinition]) registry.register(create());
    const targets = new Map(records.map(record => [record.data.id, record]));
    for (const record of records) for (const component of record.data.components || []) {
        const prepared = registry.prepare(component, 'object');
        assert.equal(prepared.known, true);
        assert.deepEqual(prepared.errors, [], `${record.data.name}: ${JSON.stringify(prepared.errors)}`);
        if (component.type === 'world-ui') {
            const model = normalizeWorldUIDocument(component.properties.document);
            const event = model.root.children.find(child => child.type === 'button').events.activate;
            assert.ok(record.data.components.some(c => c.type === 'trigger'
                && c.properties.event === 'message' && c.properties.message === event));
        }
        if (component.type === 'parent-attachment') assert.ok(targets.has(component.properties.parentObjectId));
        for (const action of component.properties.actions || []) {
            assert.ok(targets.get(action.target.objectId)?.data.components.some(c => c.id === action.target.componentId));
        }
    }
});

test('the portal animates its attached markers without baking motion into saved objects', async () => {
    const sources = createStarterWorldRecords('portal').filter(record => record.data.name === 'Return home'
        || record.data.name.startsWith('Home orbit marker'));
    const objects = new Map(sources.map(source => {
        const mesh = new THREE.Object3D();
        mesh.position.copy(source.data.position);
        if (source.data.scale) mesh.scale.copy(source.data.scale);
        return [source.data.id, { id: source.data.id, data: structuredClone(source.data), mesh,
            position: mesh.position, rotation: mesh.rotation, scale: mesh.scale }];
    }));
    const registry = new ComponentRegistry();
    registry.register(createTransformAnimatorComponentDefinition());
    registry.register(createParentAttachmentComponentDefinition());
    const grid = { modules: { get: id => id === 'core.entities' ? { api: { get: key => objects.get(key) } } : null,
        emit() {} } };
    const runtime = new ComponentRuntimeManager(grid, registry, { get: () => null }, { api: {} });
    for (const object of objects.values()) runtime.attachObject(object);
    for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve));
    const ring = objects.get('portal-Return home');
    const marker = objects.get('portal-Home orbit marker 1');
    const start = marker.position.clone();
    for (let i = 0; i < 60; i++) runtime.update(1 / 60);
    assert.ok(ring.rotation.z > 0.1, 'the portal is visibly rotating');
    assert.ok(marker.position.distanceTo(start) > 0.1, 'attached asymmetric markers orbit with it');
    assert.equal(ring.data.rotation.z, 0, 'animation never replaces the authored pose');
    assert.deepEqual(marker.data.position, sources.find(record => record.data.id === marker.id).data.position);
    runtime.destroy();
    assert.equal(ring.rotation.z, 0, 'unload restores the authored ring pose');
});

test('the guide drops through the sphere interaction and preserves removed objects', async () => {
    const h = harness();
    await h.experience.tryGravity();
    const seed = h.experience._state().seed;
    assert.equal(h.interactions.at(-1), `${seed}-Try moving this sphere`);
    assert.deepEqual(h.frames.at(-1), ['Try moving this sphere', 'Gravity landing pad'].map(name => `${seed}-${name}`));
    h.modules.get('core.ui').api.interactEntity = id => h.entities.has(id);
    h.entities.delete(`${seed}-Try moving this sphere`);
    await assert.rejects(h.experience.tryGravity(), /edits have been kept/);
    assert.equal(h.placements.length, 1);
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


for (const contentInstalled of [true, false]) {
    test(`a reused numeric layer slot cannot adopt or seed an unrelated project (installed=${contentInstalled})`, async () => {
        const h = harness({ state: { layerId: 3, layerIdentity: { owner: 'owner-key', created: 3000 },
            seed: 'deleted-starter', contentInstalled } });
        h.layers.push({ id: 3, owner: 'owner-key', created: 9000, name: 'Unrelated project' });
        h.entities.set('unrelated-project-content', { data: { name: 'Keep this work' } });
        const before = structuredClone(h.entities.get('unrelated-project-content'));
        const id = await h.experience.visitStarter();
        assert.equal(id, 4); assert.deepEqual(h.switches, [4]);
        assert.equal(h.placements.length, 1);
        assert.deepEqual(h.entities.get('unrelated-project-content'), before);
        assert.equal(h.layers.find(layer => layer.id === 3).name, 'Unrelated project');
        assert.notEqual(h.stored.get(FIRST_RUN_STATE_KEY).seed, 'deleted-starter');
        assert.deepEqual(h.stored.get(FIRST_RUN_STATE_KEY).layerIdentity, { owner: 'owner-key', created: 10004 });
    });
}

test('unbound old pointers are treated as stale rather than guessing from a layer number', async () => {
    const h = harness({ state: { layerId: 2, seed: 'old', contentInstalled: false } });
    assert.equal(await h.experience.visitStarter(), 3);
    assert.deepEqual(h.switches, [3]);
    assert.equal(h.layers.find(layer => layer.id === 2).name, 'My project');
});

test('the layer identity is rechecked after an awaited switch before any placement', async () => {
    const h = harness();
    h.modules.get('core.spaces').api.switchLayer = async id => {
        h.setActive(id);
        h.layers.find(layer => layer.id === id).created++;
        return true;
    };
    await assert.rejects(h.experience.visitStarter(), /active layer changed/);
    assert.equal(h.placements.length, 0);
});

test('Skip during an awaited switch returns to the original personal layer without placing content', async () => {
    const h = harness(); let finish;
    h.modules.get('core.spaces').api.switchLayer = id => new Promise(resolve => {
        finish = () => { h.setActive(id); resolve(true); };
    });
    const pending = h.experience.visitStarter();
    while (!finish) await Promise.resolve();
    h.experience.skip(); finish();
    await assert.rejects(pending, /active layer changed/);
    assert.equal(h.active(), 2);
    assert.equal(h.placements.length, 0);
    assert.equal(h.stored.get(FIRST_RUN_STATE_KEY).skipped, true);
});

test('canceled switch recovery does not replace a newer independent navigation', async () => {
    const h = harness(); let finish;
    h.modules.get('core.spaces').api.switchLayer = () => new Promise(resolve => { finish = resolve; });
    const pending = h.experience.visitStarter();
    while (!finish) await Promise.resolve();
    h.experience.skip(); h.setActive(0); finish(true);
    await assert.rejects(pending, /active layer changed/);
    assert.equal(h.active(), 0);
    assert.equal(h.placements.length, 0);
});

test('successful Enter frames the spatial workspace; Try focuses the real sculpture without hiding the hub', async () => {
    const h = harness(); let minimizes = 0;
    const win = { kind: 'getting-started', minimized: false, minimize() { this.minimized = true; minimizes++; } };
    h.wm.windows.add(win);
    await h.experience.enterStarter();
    assert.equal(minimizes, 1);
    const seed = h.stored.get(FIRST_RUN_STATE_KEY).seed;
    assert.deepEqual(h.frames.at(-1), [
        `${seed}-Playground guide`, `${seed}-Spatial browser`
    ]);
    win.minimized = false;
    await h.experience.trySculpture();
    assert.equal(minimizes, 1, 'Try does not hide the hub');
});

test('optional framing refusal cannot report a failed placement after the playground is saved', async () => {
    const h = harness();
    h.modules.get('core.ui').api.frameEntities = () => { throw new Error('Framing requires normal perspective navigation'); };
    assert.equal(await h.experience.enterStarter(), 3);
    assert.equal(h.stored.get(FIRST_RUN_STATE_KEY).contentInstalled, true);
});

test('Layer access opens the actual Space Map Access surface without changing permissions', () => {
    const h = harness(); let opened;
    h.modules.get('core.ui').spaceMap = { show: options => { opened = options; } };
    h.experience._tool('access');
    assert.deepEqual(opened, { tab: 'access', layerId: 2 });
    const root = { dataset: {} }; let activated = 0, renders = 0;
    const win = { kind: 'space-map', body: { querySelector: () => root }, activate: () => activated++ };
    const map = new SpaceMap({}, { windows: new Set([win]) });
    map._renderBody = actual => { assert.equal(actual, root); renders++; };
    assert.equal(map.show({ tab: 'access', layerId: 2 }), win);
    assert.deepEqual(root.dataset, { tab: 'access', accessLayer: '2' });
    assert.equal(activated, 1); assert.equal(renders, 1);
});


test('the spatial browser and guide persist as ordinary owned windows with only public starter params', () => {
    const records = createStarterWorldRecords('panels', { owner: 'owner-key' });
    const windows = records.filter(record => record.type === 'core:window');
    assert.equal(windows.length, 2);
    const browser = windows.find(record => record.data.kind === 'core.browser:browser');
    assert.deepEqual(browser.data.params, { url: STARTER_BROWSER_URL });
    assert.equal(new URL(browser.data.params.url).protocol, 'https:');
    assert.equal(browser.data.owner, 'owner-key');
    assert.equal(browser.data.private, false, 'only the fixed public homepage is authored; tab state stays owner-local');
    assert.equal(windows.find(record => record.data.kind === STARTER_GUIDE_KIND).data.owner, 'owner-key');
});

for (const contentVersion of [1, 2]) test(`an explicit new layout preserves revision ${contentVersion}, its edits and original home`, async () => {
    const h = harness({ state: { layerId: 2, layerIdentity: { owner: 'owner-key', created: 2000 },
        homeLayerId: 0, seed: 'old', contentInstalled: true, contentVersion } });
    h.entities.set('old-Sculpture', { data: { name: 'My edited artwork' } });
    await h.experience.visitStarter();
    assert.equal(h.placements.length, 0, 'revisiting old content never upgrades it');
    const first = h.experience.createUpdatedStarter();
    const second = h.experience.createUpdatedStarter();
    await Promise.all([first, second]);
    assert.equal(h.created.length, 1);
    assert.equal(h.entities.get('old-Sculpture').data.name, 'My edited artwork');
    assert.equal(h.layers.find(layer => layer.id === 2).name, 'My project');
    assert.equal(h.experience._state().homeLayerId, 0);
    assert.equal(h.experience._state().contentVersion, STARTER_WORLD_VERSION);
    await h.experience.createUpdatedStarter();
    assert.equal(h.created.length, 1, 'updated content is not recreated');
});

test('station focus follows edited objects but never recreates a deleted panel or targets a different layer', async () => {
    const h = harness();
    await h.experience.visitStarter();
    const seed = h.experience._state().seed;
    assert.equal(h.experience.focusStation('browser'), true);
    assert.deepEqual(h.frames.at(-1), [`${seed}-Spatial browser`]);
    h.entities.delete(`${seed}-Spatial browser`);
    assert.throws(() => h.experience.focusStation('browser'), /removed/);
    await h.experience.visitStarter();
    assert.equal(h.placements.length, 1);
    h.setActive(0);
    assert.throws(() => h.experience.focusStation('shapes'), /Return to your playground/);
    await h.experience.visitStation('shapes');
    assert.equal(h.active(), 3);
    h.experience.destroy();
    assert.throws(() => h.experience.focusStation('shapes'), /closed or reloaded/);
});

test('a refused placement remains retryable rather than being marked installed', async () => {
    const h = harness();
    const place = h.modules.get('core.ui').api.spawnEntityGraphFromData;
    h.modules.get('core.ui').api.spawnEntityGraphFromData = async () => null;
    await assert.rejects(h.experience.visitStarter(), /could not be placed/);
    assert.equal(h.experience._state().contentInstalled, false);
    h.modules.get('core.ui').api.spawnEntityGraphFromData = place;
    await h.experience.visitStarter();
    assert.equal(h.created.length, 1);
    assert.equal(h.experience._state().contentInstalled, true);
});

test('the placed guide only binds its owned anchor and disposes both managed kinds on teardown', async () => {
    const h = harness();
    await h.experience.visitStarter();
    const kinds = new Map(), disposed = new Set();
    h.wm.registerKind = (kind, builder) => { kinds.set(kind, builder); return () => disposed.add(kind); };
    h.experience._options = options => options;
    await h.experience.init();
    const build = kinds.get(STARTER_GUIDE_KIND);
    const id = `${h.experience._state().seed}-Playground guide`;
    assert.equal(build({}, { entity: { id, data: { owner: 'foreign' } } }), null);
    assert.equal(build({}, { entity: { id: 'arbitrary', data: { owner: 'owner-key' } } }), null);
    assert.deepEqual(build({}, { entity: { id, data: { owner: 'owner-key' } } }), { guide: true, anchorId: id });
    h.experience.destroy();
    assert.deepEqual([...disposed], ['getting-started', STARTER_GUIDE_KIND]);
});


test('new playgrounds install validated environment, spawn and fall recovery through a guarded component transaction', async () => {
    const h = harness();
    await h.experience.visitStarter();
    const registry = new ComponentRegistry();
    for (const create of [createSpaceGridComponentDefinition, createSpaceLightingComponentDefinition, createSpaceUsersComponentDefinition, createSpaceSpawnPointComponentDefinition]) registry.register(create());
    for (const operation of createStarterSpaceOperations('check')) {
        const component = registry.create(operation.type, operation.properties, { targetKind: 'space', id: operation.id });
        assert.deepEqual(registry.prepare(component, 'space').errors, []);
    }
    const components = h.spaceComponents.get('3');
    assert.equal(components.find(c => c.type === 'space-users').properties.fallResetEnabled, true);
    assert.equal(components.find(c => c.type === 'space-users').properties.enforceMode, 'none');
    const floor = components.find(c => c.type === 'space-grid').properties;
    const spawn = components.find(c => c.type === 'space-spawn-point').properties;
    assert.ok(Math.abs(spawn.x) < floor.size / 2 && Math.abs(spawn.z) < floor.size / 2);
    components.find(c => c.type === 'space-users').properties.fallResetDistance = 50;
    await h.experience.visitStarter();
    assert.equal(h.spaceComponents.get('3').length, 4);
    assert.equal(h.spaceComponents.get('3').find(c => c.type === 'space-users').properties.fallResetDistance, 50);
});

test('the authored recovery policy returns a falling walker to the safe playground spawn', () => {
    const operations = createStarterSpaceOperations('fall');
    const component = operations.find(c => c.type === 'space-users');
    const spawn = operations.find(c => c.type === 'space-spawn-point');
    const camera = new THREE.PerspectiveCamera(); camera.position.set(40, -13, 40);
    const scene = { camera, walkGrounded: false, walkVerticalVelocity: -12,
        api: { getWalkMode: () => true, getViewMode: () => 'spatial',
            getPlayerPose: () => ({ position: camera.position }),
            resetMovement: () => { scene.walkVerticalVelocity = 0; } } };
    const grid = { modules: { get: id => id === 'core.scene' ? scene : id === 'core.spaces'
        ? { api: { getActiveLayer: () => 3, getSpaceComponents: () => [spawn] } } : null } };
    const runtime = new SpaceUsersComponentRuntime({ grid, target: { kind: 'space', id: '3' }, getComponent: () => component });
    runtime.start(); runtime.updateFrame();
    assert.deepEqual(camera.position.toArray(), [spawn.properties.x, spawn.properties.y, spawn.properties.z]);
    assert.equal(scene.walkVerticalVelocity, 0);
    runtime.destroy();
});

test('component-install cancellation cannot place content after navigation or replacement', async () => {
    const h = harness(); let finish;
    h.modules.get('core.components').api.applyComponentTransaction = async (_target, _operations, options) => {
        await new Promise(resolve => { finish = resolve; });
        assert.equal(options.isCurrent(), false);
        throw new Error('cancelled');
    };
    const pending = h.experience.visitStarter();
    while (!finish) await Promise.resolve();
    h.setActive(0); finish();
    await assert.rejects(pending, /cancelled/);
    assert.equal(h.placements.length, 0);
    assert.equal(h.experience._state().contentInstalled, false);
});

test('new-room arrival fits the panels at eye level and increases distance for narrow viewports', () => {
    const wide = starterArrivalPose({ fov: 75, aspect: 1.6 });
    const narrow = starterArrivalPose({ fov: 75, aspect: 0.7 });
    assert.equal(wide.position.y, wide.target.y);
    assert.ok(wide.position.z < 7, 'desktop arrival keeps the panels within reach');
    assert.ok(narrow.position.z > wide.position.z);
    assert.ok(wide.position.z > wide.target.z);
});


test('Return to playground uses its current saved spawn and keeps immersive framing ownership', async () => {
    const h = harness(); await h.experience.visitStarter();
    const calls = [];
    h.modules.get('core.spaces').api.getSpaceComponents = () => [{ id: 'edited-spawn', type: 'space-spawn-point' }];
    h.modules.get('core.components').api.invokeComponentAction = (...args) => { calls.push(args); return true; };
    const scene = { camera: new THREE.PerspectiveCamera(), renderer: { xr: { isPresenting: false } } };
    h.modules.set('core.scene', scene);
    await h.experience.enterStarter();
    assert.deepEqual(calls, [['edited-spawn', 'go-to-spawn']]);
    scene.renderer.xr.isPresenting = true;
    await h.experience.enterStarter();
    assert.equal(calls.length, 1, 'the guide cannot move an immersive camera');
    assert.throws(() => h.experience.focusStation('browser'), /normal perspective/);
});

test('browser focus uses Go To for a live CSS3D anchor with a hidden placeholder', async () => {
    const h = harness(); await h.experience.visitStarter();
    const id = `${h.experience._state().seed}-Spatial browser`;
    h.entities.get(id).mesh = { visible: false };
    h.modules.get('core.ui').api.frameEntities = () => assert.fail('CSS3D windows hide their placeholder');
    h.experience.focusStation('browser');
    assert.deepEqual(h.frames.at(-1), [id]);
});
