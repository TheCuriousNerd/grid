// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import entitiesModuleDefinition from '../src/modules/core/entities/index.js';
import {
    Entity,
    setEntityPersistenceTransform
} from '../src/modules/core/entities/Entity.js';
import {
    UNAVAILABLE_ENTITY_LIMITS,
    UnavailableEntity,
    normalizeFallbackPresentation
} from '../src/modules/core/entities/default/UnavailableEntity.js';

function createHarness() {
    const events = [];
    const attached = [];
    const detached = [];
    const visibilityRefreshes = [];
    const states = new Map();
    const scene = new THREE.Scene();
    const runtime = {
        ...entitiesModuleDefinition,
        api: { ...entitiesModuleDefinition.api },
        types: new Map(),
        entities: new Map(),
        _acceptingTypeReconciliation: true,
        _typeReconciliationQueue: Promise.resolve()
    };
    const modulesById = new Map([
        ['core.entities', runtime],
        ['core.scene', { scene }],
        ['core.components', {
            api: {
                attachObject(entity) { attached.push(entity.id); },
                detachObject(id) { detached.push(id); }
            }
        }],
        ['core.spaces', {
            api: {
                refreshEntityVisibility(id) { visibilityRefreshes.push(id); }
            }
        }],
        ['core.users', {
            api: { getCurrentUser: () => ({ publicKey: 'local-user' }) }
        }]
    ]);
    const grid = {
        hooks: {
            async filter(_name, value) { return value; }
        },
        modules: {
            get(id) { return modulesById.get(id) || null; },
            getState(id) { return states.get(id); },
            emit(event, payload) { events.push({ event, payload }); }
        }
    };
    runtime.grid = grid;
    for (const [name, value] of Object.entries(runtime.api)) {
        if (typeof value === 'function') runtime.api[name] = value.bind(runtime);
    }
    return {
        grid,
        runtime,
        states,
        scene,
        events,
        attached,
        detached,
        visibilityRefreshes
    };
}

class ProviderEntityA extends Entity {
    async onCreate() {
        this.providerVersion = 'A';
        this.mesh = new THREE.Group();
    }
}

class ProviderEntityB extends Entity {
    async onCreate() {
        this.providerVersion = 'B';
        this.mesh = new THREE.Group();
    }
}

class FailingProviderEntity extends Entity {
    async onCreate() {
        throw new Error('provider could not construct this record');
    }
}

test('placement rules stop user spawns but preserve restoration, replication, and runtime creation', async () => {
    const { runtime, grid, events } = createHarness();
    runtime.api.registerType('ext.provider:artifact', ProviderEntityA, { ownerId: 'ext.provider' });
    const properties = { blockObjectSpawning: true, exemptInteractionAdmins: false };
    const spaces = grid.modules.get('core.spaces').api;
    spaces.getActiveLayer = () => 2;
    spaces.getSpaceComponents = () => [{ type: 'space-users', properties }];
    assert.equal(await runtime.api.spawn('ext.provider:artifact', { id: 'blocked' }, { placement: true }), null);
    assert.equal(await runtime.api.spawn('ext.provider:artifact', { id: 'redo' }, { userInitiated: true, preserveSerializedData: true }), null);
    assert.ok(await runtime.api.spawn('ext.provider:artifact', { id: 'runtime' }));
    assert.ok(await runtime.api.spawn('ext.provider:artifact', { id: 'saved' }, { preserveSerializedData: true }));
    assert.deepEqual(events.filter(e => e.event === 'entity:spawned').map(e => e.payload.id), ['runtime', 'saved']);
});

test('a policy enabled during awaited construction disposes the rejected object without publishing it', async () => {
    const { runtime, grid, scene, events } = createHarness();
    const properties = { blockObjectSpawning: false, exemptInteractionAdmins: false };
    const spaces = grid.modules.get('core.spaces').api;
    spaces.getActiveLayer = () => 2;
    spaces.getSpaceComponents = () => [{ type: 'space-users', properties }];
    let destroyed = 0;
    class SlowPlacement extends ProviderEntityA {
        async onCreate() { await super.onCreate(); properties.blockObjectSpawning = true; }
        onDestroy() { destroyed++; super.onDestroy(); }
    }
    runtime.api.registerType('ext.provider:slow', SlowPlacement, { ownerId: 'ext.provider' });
    assert.equal(await runtime.api.spawn('ext.provider:slow', { id: 'cancelled' }, { userInitiated: true }), null);
    assert.equal(runtime.entities.size, 0);
    assert.equal(scene.children.length, 0);
    assert.equal(destroyed, 1);
    assert.equal(events.some(e => e.event === 'entity:spawned'), false);
});

test('replacing an object swaps it only once the new one is ready', async () => {
    const { runtime, grid, scene, events, attached, detached } = createHarness();
    runtime.api.registerType('ext.provider:swap', ProviderEntityA, { ownerId: 'ext.provider' });
    const old = await runtime.api.spawn('ext.provider:swap', { id: 'lamp', name: 'Old' });
    const replace = (options = {}) => runtime.api.spawn('ext.provider:swap', { id: 'lamp', name: 'New' }, {
        preserveSerializedData: true, requiredId: 'lamp', replaceExisting: true, ...options
    });
    const { filter } = grid.hooks;
    events.length = 0;

    grid.hooks.filter = async () => null;
    assert.equal(await replace(), null);
    grid.hooks.filter = async () => { throw new Error('broken module'); };
    await assert.rejects(replace(), /broken module/);
    grid.hooks.filter = async (_name, data) => ({ ...data, id: 'another' });
    assert.equal(await replace(), null);
    grid.hooks.filter = filter;
    assert.equal(await replace({ replaceExisting: false }), null);
    assert.equal(await replace({ requiredId: undefined }), null, 'only the object it names');
    assert.equal(runtime.entities.get('lamp'), old);
    assert.deepEqual([scene.children.length, detached.length, events.length], [1, 0, 0]);

    const swapped = await replace();
    assert.equal(runtime.entities.get('lamp'), swapped);
    assert.equal(swapped.data.name, 'New');
    assert.deepEqual(scene.children, [swapped.mesh]);
    assert.deepEqual([attached, detached], [['lamp', 'lamp'], ['lamp']]);
    assert.deepEqual(events.map(({ event }) => event), ['entity:removed', 'entity:spawned']);
});

test('an invalidated caller cannot publish after an asynchronous spawn hook', async () => {
    const { runtime, grid, scene, events } = createHarness();
    runtime.api.registerType('ext.provider:guarded', ProviderEntityA, { ownerId: 'ext.provider' });
    let started, finish;
    const entered = new Promise(resolve => { started = resolve; });
    const deferred = new Promise(resolve => { finish = resolve; });
    let current = true;
    grid.hooks.filter = async (_name, data) => {
        started();
        await deferred;
        return data;
    };
    const spawning = runtime.api.spawn('ext.provider:guarded', { id: 'retired-hook' }, {
        placement: true, canCommit: () => current
    });
    await entered;
    current = false;
    finish();
    assert.equal(await spawning, null);
    assert.equal(runtime.entities.size, 0);
    assert.equal(scene.children.length, 0);
    assert.equal(events.some(({ event }) => event === 'entity:spawned'), false);
});

test('an invalidated caller disposes asynchronous construction before publishing the entity', async () => {
    const { runtime, scene, events, attached } = createHarness();
    let started, finish;
    const entered = new Promise(resolve => { started = resolve; });
    const deferred = new Promise(resolve => { finish = resolve; });
    let current = true;
    let destroyed = 0;
    class DeferredPlacement extends ProviderEntityA {
        async onCreate() {
            await super.onCreate();
            started();
            await deferred;
        }
        onDestroy() { destroyed++; super.onDestroy(); }
    }
    runtime.api.registerType('ext.provider:guarded-construction', DeferredPlacement, { ownerId: 'ext.provider' });
    const spawning = runtime.api.spawn('ext.provider:guarded-construction', { id: 'retired-construction' }, {
        placement: true, canCommit: () => current
    });
    await entered;
    current = false;
    finish();
    assert.equal(await spawning, null);
    assert.equal(destroyed, 1);
    assert.equal(runtime.entities.size, 0);
    assert.equal(scene.children.length, 0);
    assert.deepEqual(attached, []);
    assert.equal(events.some(({ event }) => event === 'entity:spawned'), false);
});

test('an activation sweep stops constructing through a provider retired during an awaited replacement', async () => {
    const { runtime, states } = createHarness();
    const owner = 'ext.reload-provider', type = `${owner}:item`;
    await runtime.api.spawn(type, { id: 'first' }, { allowUnavailableType: true, requiredId: 'first' });
    await runtime.api.spawn(type, { id: 'second' }, { allowUnavailableType: true, requiredId: 'second' });
    let started, finish;
    const entered = new Promise(resolve => { started = resolve; });
    const pending = new Promise(resolve => { finish = resolve; });
    const constructed = [];
    class SlowProvider extends ProviderEntityA {
        async onCreate() {
            constructed.push(this.id);
            started();
            await pending;
            await super.onCreate();
        }
    }
    states.set(owner, 'active');
    runtime.api.registerType(type, SlowProvider, { owner });
    await entered;
    states.set(owner, 'unloading');
    runtime.api.purgeTypesByOwner(owner);
    finish();
    await runtime.api.whenTypeReconciliationSettled();
    assert.deepEqual(constructed, ['first'], 'the second object must not call retired provider services');
    states.set(owner, 'active');
    runtime.api.registerType(type, ProviderEntityB, { owner });
    await runtime.api.whenTypeReconciliationSettled();
    assert.equal(runtime.api.get('first').providerVersion, 'B');
    assert.equal(runtime.api.get('second').providerVersion, 'B');
    for (const id of [...runtime.entities.keys()]) runtime.api.remove(id);
});

test('fallback presentation accepts only its bounded inert schema', () => {
    const presentation = normalizeFallbackPresentation({
        version: 1,
        shape: 'script',
        color: 'url(https://example.invalid/texture.png)',
        label: `  A   label ${'x'.repeat(200)}  `,
        bounds: { x: Number.POSITIVE_INFINITY, y: -20, z: 500 }
    }, 'ext.example:unsafe');

    assert.equal(presentation.version, 1);
    assert.equal(presentation.shape, 'box');
    assert.match(presentation.color, /^#[0-9a-f]{6}$/);
    assert.equal(presentation.label.length, UNAVAILABLE_ENTITY_LIMITS.maxLabelLength);
    assert.equal(presentation.label.includes('  '), false);
    assert.deepEqual(presentation.bounds, {
        x: 1,
        y: UNAVAILABLE_ENTITY_LIMITS.minBound,
        z: UNAVAILABLE_ENTITY_LIMITS.maxBound
    });
    assert.equal(Object.isFrozen(presentation), true);
    assert.equal(Object.isFrozen(presentation.bounds), true);
});

test('serialized unknown types become inert placeholders only when explicitly allowed', async () => {
    const harness = createHarness();
    const type = 'ext.missing:artifact';
    const source = {
        id: 'missing-1',
        owner: 'remote-owner',
        mutationAccess: { mode: 'allow', users: ['visitor'] },
        components: [{ id: 'opaque-component', type: 'provider:behavior' }],
        providerState: { nested: [1, 2, 3] },
        position: { x: 4, y: 5, z: 6 }
    };

    assert.equal(await harness.runtime.api.spawn(type, source), null);
    const placeholder = await harness.runtime.api.spawn(type, source, {
        allowUnavailableType: true,
        preserveSerializedData: true,
        requiredId: source.id
    });

    assert.ok(placeholder instanceof UnavailableEntity);
    assert.equal(placeholder.id, source.id);
    assert.equal(placeholder.type, type);
    assert.equal(placeholder.isUnavailableType, true);
    assert.equal(placeholder._deferComponentRuntime, true);
    assert.deepEqual(placeholder.data, source);
    assert.notEqual(placeholder.data, source);
    assert.deepEqual(harness.attached, [], 'opaque components must not start');
    assert.equal(harness.scene.children.includes(placeholder.mesh), true);

    const generated = await harness.runtime.api.spawn('ext.missing:without-id', {
        providerState: { retained: true }
    }, {
        allowUnavailableType: true,
        preserveSerializedData: true
    });
    assert.equal(typeof generated.id, 'string');
    assert.equal(harness.runtime.api.get(generated.id), generated);
    assert.deepEqual(generated.data, { providerState: { retained: true } });
});

test('registration, disable, enable, and unregister reconcile one stable entity id', async () => {
    const harness = createHarness();
    const owner = 'ext.provider';
    const type = 'ext.provider:artifact';
    harness.states.set(owner, 'active');
    const source = {
        id: 'artifact-1',
        owner: 'remote-owner',
        providerState: { preserved: true },
        position: { x: 7, y: 8, z: 9 },
        rotation: { x: 0.1, y: 0.2, z: 0.3 },
        scale: { x: 2, y: 3, z: 4 }
    };
    const first = await harness.runtime.api.spawn(type, source, {
        allowUnavailableType: true,
        preserveSerializedData: true,
        requiredId: source.id
    });
    harness.events.length = 0;

    const staleDisposer = harness.runtime.api.registerType(type, ProviderEntityA, { owner });
    const liveDisposer = harness.runtime.api.registerType(type, ProviderEntityB, { owner });
    assert.equal(staleDisposer(), false, 'an old disposer cannot remove a newer registration');
    await harness.runtime.api.whenTypeReconciliationSettled();

    let entity = harness.runtime.api.get(source.id);
    assert.ok(entity instanceof ProviderEntityB);
    assert.equal(entity.providerVersion, 'B');
    assert.equal(entity.id, first.id);
    assert.equal(entity.type, type);
    assert.deepEqual(entity.data.providerState, source.providerState);
    assert.deepEqual(entity.position.toArray(), [7, 8, 9]);
    assert.ok(harness.events.some(({ event }) =>
        event === 'entity:implementation-replaced'));
    assert.equal(harness.events.some(({ event }) => event === 'entity:removed'), false);
    assert.equal(harness.events.some(({ event }) => event === 'entity:spawned'), false,
        'same-ID implementation swaps are not world removal/spawn edits');

    const presentationOwner = Symbol('presentation-runtime');
    setEntityPersistenceTransform(entity, presentationOwner, {
        position: { x: 7, y: 8, z: 9 },
        rotation: { x: 0.1, y: 0.2, z: 0.3 },
        scale: { x: 2, y: 3, z: 4 }
    });
    entity.position.set(70, 80, 90);
    entity.rotation.set(1, 2, 3);
    entity.scale.set(5, 6, 7);

    harness.states.set(owner, 'disabled');
    harness.runtime._queueOwnerTypeAvailability(owner, false, 'provider-disabled');
    await harness.runtime.api.whenTypeReconciliationSettled();
    entity = harness.runtime.api.get(source.id);
    assert.ok(entity instanceof UnavailableEntity);
    assert.equal(entity.unavailableReason, 'provider-disabled');
    assert.deepEqual(entity.data.providerState, source.providerState);
    assert.deepEqual(entity.position.toArray(), [7, 8, 9],
        'provider swaps preserve the authored pose instead of a transient runtime pose');
    assert.deepEqual(entity.rotation.toArray().slice(0, 3), [0.1, 0.2, 0.3]);
    assert.deepEqual(entity.scale.toArray(), [2, 3, 4]);

    harness.states.set(owner, 'active');
    harness.runtime._queueOwnerTypeAvailability(owner, true, 'provider-enabled');
    await harness.runtime.api.whenTypeReconciliationSettled();
    entity = harness.runtime.api.get(source.id);
    assert.ok(entity instanceof ProviderEntityB);
    assert.equal(entity.id, source.id);

    assert.equal(liveDisposer(), true);
    await harness.runtime.api.whenTypeReconciliationSettled();
    entity = harness.runtime.api.get(source.id);
    assert.ok(entity instanceof UnavailableEntity);
    assert.equal(entity.type, type);
    assert.deepEqual(entity.data.providerState, source.providerState);
    assert.ok(harness.visibilityRefreshes.length >= 3);
});

test('a registration does not activate preserved objects until provider load succeeds', async () => {
    const harness = createHarness();
    const owner = 'ext.loading-provider';
    const type = 'ext.loading-provider:artifact';
    const placeholder = await harness.runtime.api.spawn(type, {
        id: 'waiting-1',
        providerState: { ready: false }
    }, {
        allowUnavailableType: true,
        preserveSerializedData: true,
        requiredId: 'waiting-1'
    });
    harness.states.set(owner, 'loading');

    harness.runtime.api.registerType(type, ProviderEntityA, { owner });
    const joinedWhileLoading = await harness.runtime.api.spawn(type, {
        id: 'waiting-2',
        providerState: { ready: false }
    }, {
        allowUnavailableType: true,
        preserveSerializedData: true,
        requiredId: 'waiting-2'
    });
    await harness.runtime.api.whenTypeReconciliationSettled();
    assert.equal(harness.runtime.api.get(placeholder.id), placeholder);
    assert.ok(joinedWhileLoading instanceof UnavailableEntity,
        'serialized content stays inert until the provider finishes loading');

    harness.states.set(owner, 'active');
    harness.runtime._queueOwnerTypeAvailability(owner, true, 'provider-loaded');
    await harness.runtime.api.whenTypeReconciliationSettled();
    assert.ok(harness.runtime.api.get(placeholder.id) instanceof ProviderEntityA);
    assert.ok(harness.runtime.api.get(joinedWhileLoading.id) instanceof ProviderEntityA);
});

test('a provider construction failure degrades a restored record to a placeholder', async () => {
    const harness = createHarness();
    const owner = 'ext.failing';
    const type = 'ext.failing:artifact';
    harness.states.set(owner, 'active');
    harness.runtime.api.registerType(type, FailingProviderEntity, { owner });
    await harness.runtime.api.whenTypeReconciliationSettled();

    const originalError = console.error;
    console.error = () => {};
    let entity;
    try {
        entity = await harness.runtime.api.spawn(type, {
            id: 'failing-1',
            owner: 'remote-owner',
            providerState: { mustSurvive: true }
        }, {
            allowUnavailableType: true,
            preserveSerializedData: true,
            requiredId: 'failing-1'
        });
    } finally {
        console.error = originalError;
    }

    assert.ok(entity instanceof UnavailableEntity);
    assert.equal(entity.unavailableReason, 'provider-error');
    assert.equal(entity.type, type);
    assert.deepEqual(entity.data.providerState, { mustSurvive: true });
    assert.equal(harness.runtime.api.get(entity.id), entity);
});

test('a failing replacement provider retires the stale implementation safely', async () => {
    const harness = createHarness();
    const owner = 'ext.replacing';
    const type = 'ext.replacing:artifact';
    harness.states.set(owner, 'active');
    harness.runtime.api.registerType(type, ProviderEntityA, { owner });
    const original = await harness.runtime.api.spawn(type, {
        id: 'replacement-failure-1',
        providerState: { mustSurvive: true }
    }, {
        allowUnavailableType: true,
        preserveSerializedData: true,
        requiredId: 'replacement-failure-1'
    });
    assert.ok(original instanceof ProviderEntityA);

    const originalError = console.error;
    console.error = () => {};
    try {
        harness.runtime.api.registerType(type, FailingProviderEntity, { owner });
        await harness.runtime.api.whenTypeReconciliationSettled();
    } finally {
        console.error = originalError;
    }

    const replacement = harness.runtime.api.get(original.id);
    assert.ok(replacement instanceof UnavailableEntity);
    assert.equal(replacement.unavailableReason, 'provider-error');
    assert.deepEqual(replacement.data.providerState, { mustSurvive: true });
    assert.ok(harness.detached.includes(original.id));
});

test('a provider disappearing inside a spawn hook cannot rewrite preserved data', async () => {
    const harness = createHarness();
    const owner = 'ext.racing';
    const type = 'ext.racing:artifact';
    harness.states.set(owner, 'active');
    const unregister = harness.runtime.api.registerType(type, ProviderEntityA, { owner });
    const source = {
        id: 'hook-race-1',
        owner: 'remote-owner',
        providerState: { signedValue: 'original' }
    };
    harness.grid.hooks.filter = async (_name, data) => {
        const rewritten = structuredClone(data);
        rewritten.providerState.signedValue = 'provider rewrite';
        unregister();
        return rewritten;
    };

    const entity = await harness.runtime.api.spawn(type, source, {
        allowUnavailableType: true,
        preserveSerializedData: true,
        requiredId: source.id
    });

    assert.ok(entity instanceof UnavailableEntity);
    assert.deepEqual(entity.data, source);
    await harness.runtime.api.whenTypeReconciliationSettled();
});
