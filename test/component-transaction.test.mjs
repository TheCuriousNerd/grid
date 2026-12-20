// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';

import { ComponentRegistry } from '../src/modules/core/components/ComponentRegistry.js';
import {
    ComponentConflictError,
    ComponentTransactionCoordinator,
    applyComponentOperations,
    componentRevision
} from '../src/modules/core/components/ComponentTransaction.js';
import CoreComponents from '../src/modules/core/components/index.js';
import { ComponentRuntimeManager } from '../src/modules/core/components/ComponentRuntimeManager.js';
import { UndoHistory } from '../src/modules/core/ui/UndoHistory.js';
import { ComponentEditor } from '../src/modules/core/ui/ComponentEditor.js';
import { SpaceManager } from '../src/modules/core/spaces/SpaceManager.js';
import { setEntityPersistenceTransform } from '../src/modules/core/entities/Entity.js';

function createRegistry() {
    const registry = new ComponentRegistry();
    registry.register({
        type: 'meter',
        version: 1,
        displayName: 'Meter',
        targets: ['object'],
        allowMultiple: true,
        defaultProperties: { value: 0, label: '' },
        propertySchema: {
            value: { type: 'number', min: 0, max: 10 },
            label: { type: 'string' }
        }
    });
    registry.register({
        type: 'singleton',
        version: 1,
        displayName: 'Singleton',
        targets: ['object'],
        allowMultiple: false,
        defaultProperties: { active: true },
        propertySchema: { active: { type: 'boolean' } }
    });
    return registry;
}

function meter(registry, id, value = 0) {
    return registry.create('meter', { value }, { id, targetKind: 'object' });
}

test('component revisions are canonical, content-derived, and inspect object state', () => {
    const left = [{ id: 'a', type: 'opaque', version: 1, enabled: true, properties: { z: 2, a: 1 } }];
    const right = [{ enabled: true, properties: { a: 1, z: 2 }, version: 1, type: 'opaque', id: 'a' }];
    assert.equal(componentRevision(left), componentRevision(right));
    assert.notEqual(componentRevision(left), componentRevision([...left, { id: 'b' }]));
    assert.notEqual(
        componentRevision(left, { name: 'before' }),
        componentRevision(left, { name: 'after' })
    );
    assert.match(componentRevision(left), /^cmp-v1-[a-f0-9]{16}-[a-z0-9]+$/);
});

test('one isolated command graph handles add, batch properties, enable, order, and remove', () => {
    const registry = createRegistry();
    const current = [meter(registry, 'first', 1), meter(registry, 'second', 2)];
    const next = applyComponentOperations(current, [
        { op: 'add', type: 'singleton', id: 'single', properties: { active: false }, index: 1 },
        { op: 'set-properties', componentId: 'first', updates: { value: 7, label: 'seven' } },
        { op: 'enable', componentId: 'second', enabled: false },
        { op: 'move', componentId: 'second', beforeId: 'first' },
        { op: 'remove', componentId: 'single' }
    ], { registry, targetKind: 'object' });

    assert.deepEqual(next.map((component) => component.id), ['second', 'first']);
    assert.equal(next[0].enabled, false);
    assert.deepEqual(next[1].properties, { value: 7, label: 'seven' });
    assert.equal(current[0].properties.value, 1, 'the source graph is never mutated');
    assert.equal(current[1].enabled, true);
});

test('candidate validation rejects the whole graph without leaking an earlier operation', () => {
    const registry = createRegistry();
    const current = [meter(registry, 'meter', 1)];
    assert.throws(() => applyComponentOperations(current, [
        { op: 'set-properties', componentId: 'meter', updates: { value: 5 } },
        { op: 'set-properties', componentId: 'meter', updates: { value: 99 } }
    ], { registry, targetKind: 'object' }), /at most 10/);
    assert.equal(current[0].properties.value, 1);

    assert.throws(() => applyComponentOperations(current, [
        { op: 'add', type: 'singleton', id: 'one' },
        { op: 'add', type: 'singleton', id: 'two' }
    ], { registry, targetKind: 'object' }), /only be attached once/);
});

function createHarness({ commitResult = true, preflight = null, prepareOperations = null } = {}) {
    const registry = createRegistry();
    const state = {
        target: { kind: 'object', id: 'object-1' },
        components: [meter(registry, 'meter', 1)],
        object: { name: 'Before' }
    };
    const calls = [];
    const coordinator = new ComponentTransactionCoordinator({
        registry,
        resolve(target) {
            if (target?.id !== state.target.id) return null;
            return { target: state.target, components: state.components, object: state.object };
        },
        prepareOperations,
        preflight,
        captureObjectState(resolved) {
            return resolved.object;
        },
        applyObjectPatch(resolved, patch, { preview } = {}) {
            const next = { ...resolved.object, ...patch };
            if (!preview) resolved.object = next;
            return next;
        },
        apply(resolved, components, objectPatch, { rollback = false } = {}) {
            calls.push(rollback ? 'rollback' : 'apply');
            resolved.components.splice(0, resolved.components.length, ...structuredClone(components));
            if (objectPatch) {
                state.object = rollback
                    ? structuredClone(objectPatch)
                    : { ...state.object, ...structuredClone(objectPatch) };
            }
        },
        async reconcile(_target, options = {}) {
            calls.push(options.rollback ? 'reconcile-rollback' : 'reconcile');
        },
        async commit(...args) {
            calls.push('commit');
            return typeof commitResult === 'function'
                ? await commitResult(...args)
                : commitResult;
        }
    });
    return { registry, state, calls, coordinator };
}

test('coordinator prepares then swaps, reconciles, and commits one accepted graph once', async () => {
    const prepared = [];
    const { coordinator, state, calls } = createHarness({
        async prepareOperations({ operations }) {
            prepared.push('assets');
            return operations;
        },
        async preflight() {
            prepared.push('runtime');
        }
    });
    const expectedRevision = componentRevision(state.components, state.object);
    const result = await coordinator.execute(state.target, [
        { op: 'set-properties', componentId: 'meter', updates: { value: 8 } },
        { op: 'add', type: 'meter', id: 'other', properties: { value: 4 } }
    ], { expectedRevision, objectPatch: { name: 'After' } });

    assert.deepEqual(prepared, ['assets', 'runtime']);
    assert.deepEqual(calls, ['apply', 'reconcile', 'commit']);
    assert.equal(state.components[0].properties.value, 8);
    assert.equal(state.components[1].id, 'other');
    assert.equal(state.object.name, 'After');
    assert.equal(result.revisionBefore, expectedRevision);
    assert.notEqual(result.revision, expectedRevision);
});

test('stale transactions fail with an inspectable conflict before preparation or mutation', async () => {
    let prepared = false;
    const { coordinator, state, calls } = createHarness({
        async prepareOperations({ operations }) {
            prepared = true;
            return operations;
        }
    });
    await assert.rejects(
        coordinator.execute(state.target, [
            { op: 'set-properties', componentId: 'meter', updates: { value: 3 } }
        ], { expectedRevision: 'cmp-v1-stale' }),
        (error) => {
            assert.ok(error instanceof ComponentConflictError);
            assert.equal(error.code, 'COMPONENT_REVISION_CONFLICT');
            assert.equal(error.expectedRevision, 'cmp-v1-stale');
            assert.match(error.actualRevision, /^cmp-v1-/);
            assert.equal(error.current.components[0].properties.value, 1);
            return true;
        }
    );
    assert.equal(prepared, false);
    assert.deepEqual(calls, []);
});

test('synchronous commit preparation can reject and roll back the candidate before persistence', async () => {
    const { coordinator, state, calls } = createHarness();
    await assert.rejects(coordinator.execute(state.target, [
        { op: 'set-properties', componentId: 'meter', updates: { value: 8 } }
    ], { objectPatch: { name: 'After' }, beforeCommit() {
        assert.equal(state.components[0].properties.value, 8);
        throw new Error('presentation conflict');
    } }), /presentation conflict/);
    assert.equal(state.components[0].properties.value, 1);
    assert.equal(state.object.name, 'Before');
    assert.deepEqual(calls, ['apply', 'reconcile', 'rollback', 'reconcile-rollback']);
});

test('commit preparation cannot cross an async gap or bypass the final authority check', async () => {
    for (const asynchronous of [false, true]) {
        const { coordinator, state, calls } = createHarness();
        await assert.rejects(coordinator.execute(state.target, [
            { op: 'set-properties', componentId: 'meter', updates: { value: 8 } }
        ], { beforeCommit() {
            if (asynchronous) return Promise.resolve();
            coordinator.resolve = () => null;
        } }), asynchronous ? /must be synchronous/ : /Permission changed/);
        assert.equal(state.components[0].properties.value, 1);
        assert.ok(!calls.includes('commit'));
    }
});

test('permission or concurrent changes after async preparation reject without a live swap', async () => {
    let release;
    let markStarted;
    const gate = new Promise((resolve) => { release = resolve; });
    const started = new Promise((resolve) => { markStarted = resolve; });
    const { coordinator, state, calls } = createHarness({
        async prepareOperations({ operations }) {
            markStarted();
            await gate;
            return operations;
        }
    });
    const pending = coordinator.execute(state.target, [
        { op: 'set-properties', componentId: 'meter', updates: { value: 3 } }
    ]);
    await started;
    state.components[0].properties.value = 2;
    release();
    await assert.rejects(pending, (error) => error.code === 'COMPONENT_REVISION_CONFLICT');
    assert.equal(state.components[0].properties.value, 2);
    assert.deepEqual(calls, []);
});

test('runtime preflight and destination failures restore configuration and object state', async () => {
    const preflightHarness = createHarness({
        async preflight() { throw new Error('runtime refused setup'); }
    });
    await assert.rejects(
        preflightHarness.coordinator.execute(preflightHarness.state.target, [
            { op: 'set-properties', componentId: 'meter', updates: { value: 6 } }
        ]),
        /runtime refused setup/
    );
    assert.equal(preflightHarness.state.components[0].properties.value, 1);
    assert.deepEqual(preflightHarness.calls, []);

    const writeHarness = createHarness({ commitResult: false });
    await assert.rejects(
        writeHarness.coordinator.execute(writeHarness.state.target, [
            { op: 'set-properties', componentId: 'meter', updates: { value: 6 } }
        ], { objectPatch: { name: 'After' } }),
        (error) => error.code === 'COMPONENT_DESTINATION_WRITE_FAILED'
    );
    assert.equal(writeHarness.state.components[0].properties.value, 1);
    assert.equal(writeHarness.state.object.name, 'Before');
    assert.deepEqual(writeHarness.calls, [
        'apply', 'reconcile', 'commit', 'rollback', 'reconcile-rollback'
    ]);
});

test('a partially throwing live apply is rolled back before it can leak a candidate graph', async () => {
    const registry = createRegistry();
    const state = { components: [meter(registry, 'meter', 1)] };
    const target = { kind: 'object', id: 'partial-apply' };
    const calls = [];
    const coordinator = new ComponentTransactionCoordinator({
        registry,
        resolve: () => ({ target, components: state.components }),
        apply(_resolved, components, _patch, { rollback = false } = {}) {
            state.components.splice(0, state.components.length, ...structuredClone(components));
            calls.push(rollback ? 'rollback' : 'apply');
            if (!rollback) throw new Error('property application failed');
        },
        async reconcile(_target, options = {}) {
            calls.push(options.rollback ? 'reconcile-rollback' : 'reconcile');
        },
        async commit() { return true; }
    });
    await assert.rejects(coordinator.execute(target, [{
        op: 'set-properties', componentId: 'meter', updates: { value: 7 }
    }]), /property application failed/);
    assert.equal(state.components[0].properties.value, 1);
    assert.deepEqual(calls, ['apply', 'rollback', 'reconcile-rollback']);
});

test('per-target queues serialize edits and make an explicitly stale second writer fail', async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let prepares = 0;
    const { coordinator, state, calls } = createHarness({
        async prepareOperations({ operations }) {
            prepares++;
            if (prepares === 1) await gate;
            return operations;
        }
    });
    const revision = componentRevision(state.components);
    const first = coordinator.execute(state.target, [
        { op: 'set-properties', componentId: 'meter', updates: { value: 2 } }
    ], { expectedRevision: revision });
    const second = coordinator.execute(state.target, [
        { op: 'set-properties', componentId: 'meter', updates: { value: 3 } }
    ], { expectedRevision: revision });
    release();
    await first;
    await assert.rejects(second, (error) => error.code === 'COMPONENT_REVISION_CONFLICT');
    assert.equal(state.components[0].properties.value, 2);
    assert.deepEqual(calls, ['apply', 'reconcile', 'commit']);
});

test('async transaction reconciliation rejects a changed runtime that fails setup', async () => {
    const target = { kind: 'object', id: 'runtime-host' };
    const component = { id: 'broken', type: 'broken', version: 1, properties: {} };
    const host = {
        records: new Map([['broken', {
            taskChain: Promise.resolve(),
            status: { state: 'error', message: 'runtime setup failed' }
        }]])
    };
    const module = {
        runtime: {
            reconcileTarget() { return host; },
            getStatus() { return { state: 'error', message: 'runtime setup failed' }; }
        }
    };
    await assert.rejects(
        CoreComponents._reconcileTransactionRuntime.call(module, target, {
            awaitRuntime: true,
            beforeComponents: [],
            nextComponents: [component]
        }),
        /runtime setup failed/
    );
});

test('enable changes use the async transaction boundary and surface runtime setup failures', async () => {
    let finish;
    const pending = new Promise((resolve) => { finish = resolve; });
    const operations = [];
    const module = {
        transactions: {
            async execute(target, nextOperations) {
                operations.push({ target, operations: nextOperations });
                await pending;
            }
        }
    };
    const result = CoreComponents.api.setComponentEnabled.call(
        module,
        { kind: 'object', id: 'object-1' },
        'component-1',
        true
    );
    assert.equal(typeof result?.then, 'function');
    finish();
    assert.equal(await result, true);
    assert.deepEqual(operations[0].operations, [{
        op: 'enable', componentId: 'component-1', enabled: true
    }]);

    module.transactions.execute = async () => {
        throw new Error('runtime setup failed');
    };
    await assert.rejects(
        CoreComponents.api.setComponentEnabled.call(
            module,
            { kind: 'object', id: 'object-1' },
            'component-1',
            true
        ),
        /runtime setup failed/
    );
});

test('snapshot restore is async atomic and the enable compatibility path is explicit', async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const calls = [];
    const module = {
        transactions: {
            async execute(target, operations, options) {
                calls.push({ kind: 'async', target, operations, options });
                await gate;
            },
            executeSync(target, operations, options) {
                calls.push({ kind: 'sync', target, operations, options });
            }
        }
    };
    const target = { kind: 'object', id: 'object' };
    const restoring = CoreComponents.api.restoreComponentsSnapshot.call(
        module,
        target,
        [{ id: 'component', type: 'meter', version: 1, properties: { value: 1 } }],
        { expectedRevision: 'before' }
    );
    assert.equal(typeof restoring.then, 'function');
    assert.equal(calls[0].kind, 'async');
    release();
    assert.equal(await restoring, true);
    assert.equal(CoreComponents.api.setComponentEnabledSync.call(
        module, target, 'component', false
    ), true);
    assert.equal(calls[1].kind, 'sync');
});

test('component unload drains transactions before tearing down runtimes', async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const order = [];
    const module = {
        _unbindFileEvents() {},
        _pendingMigrationCommits: new Map(),
        transactions: { async destroy() {
            order.push('transactions-start');
            await gate;
            order.push('transactions-end');
        } },
        runtime: { destroy() { order.push('runtime'); } },
        profilerWindow: null,
        registry: {},
        behaviors: {}
    };
    const unloading = CoreComponents.onUnload.call(module, null, { reloading: false });
    await Promise.resolve();
    assert.deepEqual(order, ['transactions-start']);
    release();
    await unloading;
    assert.deepEqual(order, ['transactions-start', 'transactions-end', 'runtime']);
});

test('destroy aborts and drains active plus queued preparation without a live mutation', async () => {
    let started;
    const preparing = new Promise((resolve) => { started = resolve; });
    const { coordinator, state, calls } = createHarness({
        async prepareOperations({ operations, signal }) {
            started();
            await new Promise((resolve, reject) => {
                signal.addEventListener('abort', () => reject(new Error('aborted preparation')), {
                    once: true
                });
            });
            return operations;
        }
    });
    const first = coordinator.execute(state.target, [
        { op: 'set-properties', componentId: 'meter', updates: { value: 2 } }
    ]);
    const second = coordinator.execute(state.target, [
        { op: 'set-properties', componentId: 'meter', updates: { value: 3 } }
    ]);
    await preparing;
    await coordinator.destroy();
    await assert.rejects(first, /aborted preparation|cancelled/);
    await assert.rejects(second, (error) => error.code === 'COMPONENT_TRANSACTION_CANCELLED');
    assert.equal(state.components[0].properties.value, 1);
    assert.deepEqual(calls, []);
});

test('an accepted durable commit remains accepted when destroy waits on it', async () => {
    let enterCommit;
    let releaseCommit;
    const committing = new Promise((resolve) => { enterCommit = resolve; });
    const gate = new Promise((resolve) => { releaseCommit = resolve; });
    const { coordinator, state, calls } = createHarness({
        commitResult: async () => {
            enterCommit();
            await gate;
            return true;
        }
    });
    const pending = coordinator.execute(state.target, [
        { op: 'set-properties', componentId: 'meter', updates: { value: 9 } }
    ]);
    await committing;
    const draining = coordinator.destroy();
    releaseCommit();
    const result = await pending;
    await draining;
    assert.equal(result.ok, true);
    assert.equal(state.components[0].properties.value, 9);
    assert.deepEqual(calls, ['apply', 'reconcile', 'commit']);
});

test('preflight changes are re-resolved before the live swap', async () => {
    let entered;
    let release;
    const staged = new Promise((resolve) => { entered = resolve; });
    const gate = new Promise((resolve) => { release = resolve; });
    const { coordinator, state, calls } = createHarness({
        async preflight() {
            entered();
            await gate;
        }
    });
    const pending = coordinator.execute(state.target, [
        { op: 'set-properties', componentId: 'meter', updates: { value: 6 } }
    ], { objectPatch: { name: 'After' } });
    await staged;
    state.object.name = 'Concurrent';
    release();
    await assert.rejects(pending, (error) => error.code === 'COMPONENT_REVISION_CONFLICT');
    assert.equal(state.components[0].properties.value, 1);
    assert.deepEqual(calls, []);
});

test('compound asset preparation follows the final sequential candidate only', async () => {
    const registry = new ComponentRegistry();
    registry.register({
        type: 'asset-meter',
        version: 1,
        displayName: 'Asset Meter',
        targets: ['object'],
        allowMultiple: true,
        defaultProperties: { source: null },
        propertySchema: { source: { type: 'asset' } }
    });
    const prepared = [];
    const module = {
        registry,
        grid: { modules: { get(id) {
            if (id !== 'core.files') return null;
            return { api: { async prepareManifestForCurrentSpace(asset) {
                prepared.push(asset.hash);
                return { ...asset, prepared: true };
            } } };
        } } },
        _prepareSchemaAssets: CoreComponents._prepareSchemaAssets
    };
    const firstHash = 'a'.repeat(64);
    const finalHash = 'b'.repeat(64);
    const result = await CoreComponents._prepareTransactionOperations.call(module, {
        targetKind: 'object',
        resolved: { target: { kind: 'object', id: 'x' }, components: [] },
        operations: [
            { op: 'add', type: 'asset-meter', id: 'asset', properties: {
                source: { hash: firstHash }
            } },
            { op: 'set-properties', componentId: 'asset', updates: {
                source: { hash: finalHash }
            } }
        ]
    });
    assert.deepEqual(prepared, [finalHash]);
    assert.equal(result[0].op, 'replace');
    assert.deepEqual(result[0].components[0].properties.source, {
        hash: finalHash,
        prepared: true
    });
});

function withTestWatchdog(promise, timeoutMs = 500) {
    let timer = null;
    const watchdog = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(
            `Test operation did not settle within ${timeoutMs} milliseconds`
        )), timeoutMs);
    });
    return Promise.race([promise, watchdog]).finally(() => clearTimeout(timer));
}

async function createCandidateDestroyHarness(onDestroy) {
    const registry = new ComponentRegistry();
    const starts = [];
    const destroys = [];
    registry.register({
        type: 'bounded-destroy',
        version: 1,
        displayName: 'Bounded Destroy',
        targets: ['object'],
        allowMultiple: false,
        defaultProperties: { value: 1 },
        propertySchema: { value: { type: 'number' } },
        createRuntime(context) {
            const value = context.component.properties.value;
            return {
                start() {
                    starts.push(value);
                },
                destroy() {
                    destroys.push(value);
                    return onDestroy?.(value);
                }
            };
        }
    });
    const object = {
        id: 'bounded-destroy-object',
        data: { components: [registry.create('bounded-destroy', { value: 1 }, {
            id: 'bounded-destroy-runtime', targetKind: 'object'
        })] },
        position: { x: 0, y: 0, z: 0 },
        visible: true
    };
    const modules = new Map([
        ['core.entities', { api: { get: (id) => id === object.id ? object : null } }],
        ['core.spaces', { api: {} }]
    ]);
    const manager = new ComponentRuntimeManager(
        { modules: { get: (id) => modules.get(id) || null } },
        registry,
        { get() {} },
        null
    );
    const target = { kind: 'object', id: object.id };
    const liveHost = manager._reconcileHost({
        key: `object:${object.id}`,
        target,
        object,
        layerId: null,
        components: object.data.components
    });
    await liveHost.records.get('bounded-destroy-runtime').taskChain;
    return { manager, object, target, starts, destroys };
}

test('candidate setup timeout includes teardown of the live runtime', async () => {
    const neverSettles = new Promise(() => {});
    const harness = await createCandidateDestroyHarness((value) =>
        value === 1 ? neverSettles : undefined);
    const candidate = structuredClone(harness.object.data.components);
    candidate[0].properties.value = 2;

    await assert.rejects(withTestWatchdog(harness.manager.stageCandidate(
        harness.target,
        candidate,
        {
            beforeComponents: harness.object.data.components,
            timeoutMs: 25
        }
    )), /setup did not finish within 25 milliseconds/);

    assert.deepEqual(harness.destroys, [1]);
    assert.ok(harness.manager.getRecord('bounded-destroy-runtime')?.runtime,
        'the accepted live runtime is restarted after candidate staging times out');
    harness.manager.destroy();
});

test('candidate disposal bounds never-settling destroy hooks by timeout and abort signal', async () => {
    const neverSettles = new Promise(() => {});
    const harness = await createCandidateDestroyHarness((value) =>
        value > 1 ? neverSettles : undefined);
    const firstCandidate = structuredClone(harness.object.data.components);
    firstCandidate[0].properties.value = 2;
    const timeoutLease = await harness.manager.stageCandidate(harness.target, firstCandidate, {
        beforeComponents: harness.object.data.components,
        timeoutMs: 25
    });

    await withTestWatchdog(timeoutLease.dispose());
    assert.deepEqual(harness.destroys, [1, 2]);
    assert.ok(harness.manager.getRecord('bounded-destroy-runtime')?.runtime,
        'timed-out candidate cleanup does not prevent live runtime recovery');

    const secondCandidate = structuredClone(harness.object.data.components);
    secondCandidate[0].properties.value = 3;
    const controller = new AbortController();
    const abortLease = await harness.manager.stageCandidate(harness.target, secondCandidate, {
        beforeComponents: harness.object.data.components,
        signal: controller.signal,
        timeoutMs: 10_000
    });
    const disposing = abortLease.dispose();
    controller.abort('module-unload');
    await withTestWatchdog(disposing);

    assert.deepEqual(harness.destroys, [1, 2, 1, 3]);
    assert.ok(harness.manager.getRecord('bounded-destroy-runtime')?.runtime,
        'aborted candidate cleanup does not prevent live runtime recovery');
    harness.manager.destroy();
});

test('candidate staging suspends a live resource owner and promotes without double startup', async () => {
    const registry = new ComponentRegistry();
    const resources = new Set();
    const starts = [];
    const destroys = [];
    registry.register({
        type: 'resource-owner',
        version: 1,
        displayName: 'Resource Owner',
        targets: ['object'],
        allowMultiple: false,
        defaultProperties: { value: 1 },
        propertySchema: { value: { type: 'number' } },
        createRuntime(context) {
            const value = context.component.properties.value;
            return {
                async start() {
                    if (resources.has(context.component.id)) throw new Error('duplicate owner');
                    if (value === 99) {
                        starts.push(value);
                        throw new Error('candidate refused setup');
                    }
                    resources.add(context.component.id);
                    starts.push(value);
                },
                async destroy() {
                    resources.delete(context.component.id);
                    destroys.push(value);
                }
            };
        }
    });
    const object = {
        id: 'object',
        data: { components: [registry.create('resource-owner', { value: 1 }, {
            id: 'resource', targetKind: 'object'
        })] },
        position: { x: 0, y: 0, z: 0 },
        visible: true
    };
    const modules = new Map([
        ['core.entities', { api: { get: (id) => id === object.id ? object : null } }],
        ['core.spaces', { api: {} }]
    ]);
    const grid = { modules: { get: (id) => modules.get(id) || null } };
    const manager = new ComponentRuntimeManager(grid, registry, { get() {} }, null);
    const target = { kind: 'object', id: object.id };
    const liveHost = manager._reconcileHost({
        key: 'object:object', target, object, layerId: null,
        components: object.data.components
    });
    await liveHost.records.get('resource').taskChain;
    assert.deepEqual(starts, [1]);

    const candidate = structuredClone(object.data.components);
    candidate[0].properties.value = 2;
    const lease = await manager.stageCandidate(target, candidate, {
        beforeComponents: object.data.components
    });
    assert.deepEqual(object.data.components[0].properties, { value: 1 },
        'candidate configuration is not exposed during async setup');
    assert.deepEqual(starts, [1, 2]);
    assert.deepEqual(destroys, [1]);
    assert.equal(resources.size, 1);

    object.data.components.splice(0, object.data.components.length, ...candidate);
    lease.promote();
    manager._reconcileHost({
        key: 'object:object', target, object, layerId: null,
        components: object.data.components
    });
    await lease.dispose();
    assert.deepEqual(starts, [1, 2], 'promotion reuses the staged runtime');
    assert.equal(manager.getRecord('resource').component.properties.value, 2);
    assert.equal(resources.size, 1);

    const rejected = structuredClone(object.data.components);
    rejected[0].properties.value = 99;
    await assert.rejects(manager.stageCandidate(target, rejected, {
        beforeComponents: object.data.components
    }), /candidate refused setup/);
    assert.deepEqual(object.data.components[0].properties, { value: 2 });
    assert.deepEqual(starts.slice(-2), [99, 2], 'the old runtime resumes after staging failure');
    assert.equal(resources.size, 1);
    const opaqueCandidate = [...structuredClone(object.data.components), {
        id: 'opaque', type: 'plugin:missing', version: 7, enabled: true,
        properties: { future: true }
    }];
    const opaqueLease = await manager.stageCandidate(target, opaqueCandidate, {
        beforeComponents: object.data.components
    });
    await opaqueLease.dispose();
    assert.equal(resources.size, 1, 'unknown preserved records require no candidate runtime');
    manager.destroy();
});

test('real transaction apply promotes a component added after its runtime host was attached', async () => {
    const registry = new ComponentRegistry();
    const resources = new Set();
    const starts = [];
    const destroys = [];
    registry.register({
        type: 'resource-owner',
        version: 1,
        displayName: 'Resource Owner',
        targets: ['object'],
        allowMultiple: false,
        defaultProperties: { value: 1 },
        propertySchema: { value: { type: 'number' } },
        createRuntime(context) {
            const value = context.component.properties.value;
            return {
                start() {
                    assert.equal(resources.has(context.component.id), false,
                        'candidate promotion must not start a second resource owner');
                    resources.add(context.component.id);
                    starts.push(value);
                },
                destroy() {
                    resources.delete(context.component.id);
                    destroys.push(value);
                }
            };
        }
    });

    const vector = (x, y, z) => ({
        x, y, z,
        set(nextX, nextY, nextZ) {
            Object.assign(this, { x: nextX, y: nextY, z: nextZ });
        }
    });
    const object = {
        id: 'late-authored-components',
        type: 'core:cube',
        data: { owner: 'local-user' },
        position: vector(0, 0, 0),
        rotation: vector(0, 0, 0),
        scale: vector(1, 1, 1),
        visible: true
    };
    const activeIds = new Set([object.id]);
    const modules = new Map([
        ['core.entities', { api: { get: (id) => id === object.id ? object : null } }],
        ['core.spaces', { api: {
            getActiveEntityIds: () => activeIds,
            getActiveLayer: () => 0,
            getContext: () => ({ type: 'personal' })
        } }],
        ['core.permissions', { api: { can: () => true } }]
    ]);
    const grid = {
        modules: {
            get: (id) => modules.get(id) || null,
            emit() {}
        }
    };
    const module = {
        grid,
        registry,
        _canModifyTarget: CoreComponents._canModifyTarget,
        _resolveMutableTarget: CoreComponents._resolveMutableTarget,
        _captureTransactionObjectState: CoreComponents._captureTransactionObjectState,
        _previewTransactionObjectPatch: CoreComponents._previewTransactionObjectPatch,
        _applyTransactionState: CoreComponents._applyTransactionState,
        _changedTransactionRecords: CoreComponents._changedTransactionRecords,
        _preflightComponentTransaction: CoreComponents._preflightComponentTransaction,
        _reconcileTransactionRuntime: CoreComponents._reconcileTransactionRuntime
    };
    const manager = new ComponentRuntimeManager(grid, registry, { get() {} }, module);
    module.runtime = manager;
    const target = { kind: 'object', id: object.id };

    // Runtime discovery happens before the inspector materializes the authored
    // array. This is the real ordering that previously left host.components
    // pointing at a detached fallback [].
    const attachedHost = manager.attachObject(object);
    const fallbackComponents = attachedHost.components;
    assert.equal(Object.hasOwn(object.data, 'components'), false);
    assert.deepEqual(fallbackComponents, []);

    let acceptCommit = true;
    const coordinator = new ComponentTransactionCoordinator({
        registry,
        resolve: (nextTarget) => module._resolveMutableTarget.call(module, nextTarget),
        captureObjectState: (resolved) =>
            module._captureTransactionObjectState.call(module, resolved),
        apply: (resolved, components, objectChange, options) =>
            module._applyTransactionState.call(
                module, resolved, components, objectChange, options),
        preflight: (transaction) =>
            module._preflightComponentTransaction.call(module, transaction),
        reconcile: (nextTarget, options) =>
            module._reconcileTransactionRuntime.call(module, nextTarget, options),
        commit: async () => acceptCommit
    });

    await coordinator.execute(target, [{
        op: 'add', type: 'resource-owner', id: 'resource', properties: { value: 1 }
    }]);
    assert.notEqual(object.data.components, fallbackComponents);
    assert.equal(manager.getHost(target).components, object.data.components,
        'promotion rebinds the destination host to the authored collection');
    assert.deepEqual(starts, [1], 'the staged add is promoted exactly once');
    assert.deepEqual(destroys, []);
    assert.equal(resources.size, 1);
    assert.equal(manager.getRecord('resource').component, object.data.components[0]);

    // A rejected change must tear down the candidate and restore one runtime
    // for the accepted graph, without losing the rebound collection.
    acceptCommit = false;
    await assert.rejects(coordinator.execute(target, [{
        op: 'set-properties', componentId: 'resource', updates: { value: 2 }
    }]), (error) => error.code === 'COMPONENT_DESTINATION_WRITE_FAILED');
    assert.equal(object.data.components[0].properties.value, 1);
    assert.equal(manager.getHost(target).components, object.data.components);
    assert.equal(manager.getRecord('resource').component, object.data.components[0]);
    assert.deepEqual(starts, [1, 2, 1]);
    assert.deepEqual(destroys, [1, 2]);
    assert.equal(resources.size, 1);

    // Removal has no candidate record to promote, but it must still reconcile
    // against the authored array rather than the original fallback.
    acceptCommit = true;
    await coordinator.execute(target, [{ op: 'remove', componentId: 'resource' }]);
    assert.deepEqual(object.data.components, []);
    assert.equal(manager.getRecord('resource'), null);
    assert.deepEqual(destroys, [1, 2, 1]);
    assert.equal(resources.size, 0);

    await coordinator.destroy();
    manager.destroy();
});

test('object patches normalize commit payloads and rollback exact presence plus visual effects', async () => {
    const entity = {
        id: 'entity',
        type: 'core:cube',
        data: {},
        position: { x: 0, y: 0, z: 0, set(x, y, z) { Object.assign(this, { x, y, z }); } },
        rotation: { x: 0, y: 0, z: 0, set(x, y, z) { Object.assign(this, { x, y, z }); } },
        scale: { x: 1, y: 1, z: 1, set(x, y, z) { Object.assign(this, { x, y, z }); } },
        mesh: {
            visible: true,
            position: { copy() {} }, rotation: { copy() {} }, scale: { copy() {} },
            updateMatrixWorld() {}
        },
        nameTag: { value: null, setName(value) { this.value = value; }, update() {} }
    };
    const spaces = Object.create(SpaceManager.prototype);
    spaces.pendingLocalEntities = new Map();
    spaces.layerEntities = new Map([[0, new Set([entity.id])]]);
    spaces.layerInfo = new Map([[0, { id: 0, name: 'Test Layer' }]]);
    spaces.layerOrder = [0];
    spaces.activeLayer = 0;
    spaces.grid = { modules: { get(id) {
        if (id === 'core.entities') return { api: { get: () => entity } };
        return null;
    } } };
    const module = {
        _captureTransactionObjectState: CoreComponents._captureTransactionObjectState,
        _previewTransactionObjectPatch: CoreComponents._previewTransactionObjectPatch,
        grid: { modules: { get(id) {
            if (id === 'core.spaces') return { manager: spaces };
            return null;
        } } }
    };
    const resolved = {
        target: { kind: 'object', id: entity.id },
        host: entity,
        components: []
    };
    const before = CoreComponents._captureTransactionObjectState.call(module, resolved);
    const patch = { properties: {
        visible: false,
        name: '  Renamed  ',
        rotationSpeed: '5'
    } };
    const preview = CoreComponents._previewTransactionObjectPatch.call(module, resolved, patch);
    assert.equal(preview.properties.name, 'Renamed');
    assert.equal(preview.properties.rotationSpeed, 5);
    assert.throws(() => CoreComponents._previewTransactionObjectPatch.call(
        module, resolved, { properties: { volume: 2 } }
    ), /requires a file entity/);
    assert.throws(() => CoreComponents._previewTransactionObjectPatch.call(
        module, resolved, { properties: { visible: undefined } }
    ), /cannot be undefined/);

    CoreComponents._applyTransactionState.call(module, resolved, [], patch);
    assert.equal(entity.data.visible, false);
    assert.equal(entity.mesh.visible, false);
    assert.equal(entity.data.name, 'Renamed');
    assert.equal(entity.nameTag.value, 'Renamed');
    CoreComponents._applyTransactionState.call(module, resolved, [], before, {
        rollback: true,
        objectPatch: patch
    });
    assert.equal(Object.hasOwn(entity.data, 'visible'), false);
    assert.equal(Object.hasOwn(entity.data, 'name'), false);
    assert.equal(Object.hasOwn(entity.data, 'rotationSpeed'), false);
    assert.equal(entity.mesh.visible, true);
    assert.equal(entity.nameTag.value, '');

    const registry = createRegistry();
    resolved.components.push(meter(registry, 'meter', 1));
    let committedPatch = null;
    const coordinator = new ComponentTransactionCoordinator({
        registry,
        resolve: () => resolved,
        captureObjectState: (current) =>
            CoreComponents._captureTransactionObjectState.call(module, current),
        applyObjectPatch: (current, nextPatch) =>
            CoreComponents._previewTransactionObjectPatch.call(module, current, nextPatch),
        apply: (current, components, nextPatch, options) =>
            CoreComponents._applyTransactionState.call(
                module, current, components, nextPatch, options
            ),
        async reconcile() {},
        async commit(_target, options) {
            committedPatch = options.objectPatch;
            return true;
        }
    });
    await coordinator.execute(resolved.target, [{
        op: 'replace', components: resolved.components
    }], { objectPatch: patch });
    assert.deepEqual(committedPatch.properties, {
        visible: false,
        name: 'Renamed',
        rotationSpeed: 5
    });
});

test('component transactions resolve owned targets in an explicitly loaded background layer', () => {
    const object = {
        id: 'background-automation-object',
        data: { owner: 'local-user', components: [] }
    };
    const activeIds = new Set();
    const loadedIds = new Set([object.id]);
    const loadedLayers = [0, 2];
    const permissionChecks = [];
    const spaceComponents = [];
    const modules = new Map([
        ['core.entities', { api: { get: (id) => id === object.id ? object : null } }],
        ['core.spaces', {
            manager: {},
            api: {
                getContext: () => ({ type: 'plaza' }),
                getActiveLayer: () => -1,
                getActiveEntityIds: () => new Set(activeIds),
                getLoadedEntityIds: () => new Set(loadedIds),
                getLoadedLayerIds: () => [...loadedLayers],
                getEntityLayerId: () => 2,
                getSpaceComponents: (layerId) => Number(layerId) === 2
                    ? spaceComponents
                    : null
            }
        }],
        ['core.permissions', { api: { can(action, options) {
            permissionChecks.push({ action, options });
            return Number(options.layerId) === 2;
        } } }],
        ['core.users', { api: { getCurrentUser: () => ({ publicKey: 'local-user' }) } }]
    ]);
    const module = {
        grid: { modules: { get: (id) => modules.get(id) || null } },
        _canModifyTarget: CoreComponents._canModifyTarget
    };

    const resolvedObject = CoreComponents._resolveMutableTarget.call(module, {
        kind: 'object', id: object.id
    });
    assert.equal(resolvedObject?.host, object);
    assert.equal(permissionChecks.at(-1)?.options?.layerId, 2,
        'background object authority is checked against its own layer');

    const resolvedSpace = CoreComponents._resolveMutableTarget.call(module, {
        kind: 'space', id: '2'
    });
    assert.equal(resolvedSpace?.components, spaceComponents);
    assert.equal(permissionChecks.at(-1)?.options?.layerId, 2);

    loadedIds.clear();
    assert.equal(CoreComponents._resolveMutableTarget.call(module, {
        kind: 'object', id: object.id
    }), null, 'an unloaded object is never a mutable automation target');
    loadedLayers.splice(loadedLayers.indexOf(2), 1);
    assert.equal(CoreComponents._resolveMutableTarget.call(module, {
        kind: 'space', id: '2'
    }), null, 'an unloaded space is never a mutable automation target');
});

test('component revisions use the authored persistence transform', () => {
    const object = {
        id: 'animated',
        type: 'core:cube',
        data: {},
        position: { x: 9, y: 9, z: 9 },
        rotation: { x: 0, y: 0, z: 0 },
        scale: { x: 1, y: 1, z: 1 }
    };
    const owner = {};
    setEntityPersistenceTransform(object, owner, {
        position: { x: 1, y: 2, z: 3 },
        rotation: object.rotation,
        scale: object.scale
    });
    const module = { grid: { modules: { get: () => null } } };
    const state = CoreComponents._captureTransactionObjectState.call(module, {
        target: { kind: 'object', id: object.id }, host: object, components: []
    });
    assert.deepEqual(state.position, { x: 1, y: 2, z: 3 });
});

test('public revision modes support Spinner-safe editor undo and composite object patches', async () => {
    const registry = createRegistry();
    const object = {
        id: 'legacy-spinner',
        type: 'core:cube',
        data: {
            owner: 'local-user',
            animate: true,
            rotation: { x: 0, y: 0, z: 0 },
            components: [meter(registry, 'meter', 1)]
        },
        position: { x: 0, y: 0, z: 0, set(x, y, z) { Object.assign(this, { x, y, z }); } },
        rotation: { x: 0, y: 0, z: 0, set(x, y, z) { Object.assign(this, { x, y, z }); } },
        scale: { x: 1, y: 1, z: 1, set(x, y, z) { Object.assign(this, { x, y, z }); } }
    };
    const target = { kind: 'object', id: object.id };
    const activeIds = new Set([object.id]);
    const modules = new Map();
    const grid = { modules: {
        get: (id) => modules.get(id) || null,
        emit() {}
    } };
    const module = {
        grid,
        registry,
        api: {},
        _canModifyTarget: CoreComponents._canModifyTarget,
        _resolveMutableTarget: CoreComponents._resolveMutableTarget,
        _captureTransactionObjectState: CoreComponents._captureTransactionObjectState,
        _previewTransactionObjectPatch: CoreComponents._previewTransactionObjectPatch,
        _applyTransactionState: CoreComponents._applyTransactionState
    };
    for (const name of [
        'getComponents',
        'getComponentRevision',
        'getComponentsWithRevision',
        'applyComponentTransaction',
        'restoreComponentsSnapshot',
        'setComponentProperty',
        'setComponentProperties',
        'addComponent',
        'removeComponent'
    ]) {
        module.api[name] = (...args) => CoreComponents.api[name].call(module, ...args);
    }
    module.transactions = new ComponentTransactionCoordinator({
        registry,
        resolve: (nextTarget) => module._resolveMutableTarget.call(module, nextTarget),
        captureObjectState: (resolved) =>
            module._captureTransactionObjectState.call(module, resolved),
        applyObjectPatch: (resolved, patch) =>
            module._previewTransactionObjectPatch.call(module, resolved, patch),
        apply: (resolved, components, objectChange, options) =>
            module._applyTransactionState.call(
                module, resolved, components, objectChange, options),
        reconcile() {},
        commit() { return true; }
    });
    modules.set('core.entities', {
        api: { get: (id) => id === object.id ? object : null }
    });
    modules.set('core.spaces', { api: {
        getActiveEntityIds: () => activeIds,
        getActiveLayer: () => 0,
        getContext: () => ({ type: 'personal' })
    } });
    modules.set('core.permissions', { api: { can: () => true } });
    modules.set('core.components', { api: module.api });

    const componentRevisionBeforeSpin = module.api.getComponentRevision(target);
    const compositeBeforeSpin = module.api.getComponentsWithRevision(
        target,
        { includeObjectState: true }
    );
    assert.equal(
        compositeBeforeSpin.revision,
        module.api.getComponentRevision(target, { includeObjectState: true })
    );
    object.rotation.x += 0.25;
    object.rotation.y += 0.25;
    assert.equal(module.api.getComponentRevision(target), componentRevisionBeforeSpin,
        'component-only revisions ignore legacy Spinner presentation drift');
    const compositeAfterSpin = module.api.getComponentRevision(
        target,
        { includeObjectState: true }
    );
    assert.notEqual(compositeAfterSpin, compositeBeforeSpin.revision,
        'composite revisions include the related object transform');
    const objectPatchResult = await module.api.applyComponentTransaction(target, [{
        op: 'replace', components: module.api.getComponents(target)
    }], {
        expectedRevision: compositeAfterSpin,
        objectPatch: { position: { x: 1, y: 2, z: 3 } }
    });
    assert.equal(objectPatchResult.revisionBefore, compositeAfterSpin);
    assert.deepEqual(
        { x: object.position.x, y: object.position.y, z: object.position.z },
        { x: 1, y: 2, z: 3 }
    );

    const history = new UndoHistory(grid);
    modules.set('core.ui', { api: {
        registerUndo(entry) {
            history.push(entry);
            return true;
        },
        showNotification() {}
    } });
    const editor = { target, grid };

    const mutateAndRecord = async (label, operation) => {
        const before = module.api.getComponents(target);
        const beforeRevision = module.api.getComponentRevision(target);
        assert.notEqual(await operation(beforeRevision), false);
        const after = module.api.getComponents(target);
        const afterRevision = module.api.getComponentRevision(target);
        assert.equal(ComponentEditor.prototype._registerComponentUndo.call(
            editor,
            before,
            after,
            label,
            { beforeRevision, afterRevision }
        ), true);
        return { before, after, beforeRevision, afterRevision };
    };

    const propertyEdit = await mutateAndRecord('edit meter', (expectedRevision) =>
        module.api.setComponentProperty(
            target, 'meter', 'value', 2, { expectedRevision }));
    object.rotation.x += 0.5;
    object.rotation.y += 0.5;
    assert.equal(module.api.getComponentRevision(target), propertyEdit.afterRevision);
    assert.equal(await history.undo(), true);
    assert.equal(object.data.components[0].properties.value, 1);
    object.rotation.x += 0.5;
    object.rotation.y += 0.5;
    assert.equal(await history.redo(), true);
    assert.equal(object.data.components[0].properties.value, 2);

    const added = await mutateAndRecord('add meter', (expectedRevision) =>
        module.api.addComponent(target, 'meter', { value: 4 }, {
            id: 'added',
            expectedRevision
        }));
    object.rotation.y += 0.5;
    assert.equal(module.api.getComponentRevision(target), added.afterRevision);
    assert.equal(await history.undo(), true);
    assert.deepEqual(object.data.components.map((component) => component.id), ['meter']);
    object.rotation.y += 0.5;
    assert.equal(await history.redo(), true);
    assert.deepEqual(object.data.components.map((component) => component.id), ['meter', 'added']);

    const removed = await mutateAndRecord('remove meter', (expectedRevision) =>
        module.api.removeComponent(target, 'added', { expectedRevision }));
    object.rotation.x += 0.5;
    assert.equal(module.api.getComponentRevision(target), removed.afterRevision);
    assert.equal(await history.undo(), true);
    assert.deepEqual(object.data.components.map((component) => component.id), ['meter', 'added']);
    object.rotation.x += 0.5;
    assert.equal(await history.redo(), true);
    assert.deepEqual(object.data.components.map((component) => component.id), ['meter']);

    await module.transactions.destroy();
});

test('failed asynchronous undo and redo keep their history entries', async () => {
    const originalWarn = console.warn;
    console.warn = () => {};
    const notices = [];
    const history = new UndoHistory({ modules: { get() {
        return { api: { showNotification: (message) => notices.push(message) } };
    } } });
    history.push({
        label: 'stale component edit',
        async undo() { throw new Error('revision conflict'); },
        async redo() {}
    });
    try {
        assert.equal(await history.undo(), false);
        assert.equal(history.undoStack.length, 1);
        assert.equal(history.redoStack.length, 0);
        assert.match(notices.at(-1), /revision conflict/);

        const entry = history.undoStack.pop();
        history.redoStack.push({
            ...entry,
            async redo() { throw new Error('revision conflict'); }
        });
        assert.equal(await history.redo(), false);
        assert.equal(history.redoStack.length, 1);
        assert.equal(history.undoStack.length, 0);
    } finally {
        console.warn = originalWarn;
    }
});

test('component undo stores accepted revisions across cycles and rejects intervening edits', async () => {
    let currentRevision = 'after-accepted';
    let entry = null;
    const restores = [];
    const components = { api: {
        getComponentRevision() { return currentRevision; },
        async restoreComponentsSnapshot(_target, snapshot, { expectedRevision } = {}) {
            restores.push({ snapshot, expectedRevision });
            if (expectedRevision !== currentRevision) {
                const error = new Error('revision conflict');
                error.code = 'COMPONENT_REVISION_CONFLICT';
                throw error;
            }
            currentRevision = snapshot[0].id === 'before'
                ? 'before-restored'
                : 'after-restored';
            return true;
        }
    } };
    const editor = {
        target: { kind: 'object', id: 'object' },
        grid: { modules: { get(id) {
            if (id === 'core.components') return components;
            if (id === 'core.ui') return { api: { registerUndo(value) {
                entry = value;
                return true;
            } } };
            return null;
        } } }
    };
    assert.equal(ComponentEditor.prototype._registerComponentUndo.call(
        editor,
        [{ id: 'before' }],
        [{ id: 'after' }],
        'edit component',
        { beforeRevision: 'before-accepted', afterRevision: 'after-accepted' }
    ), true);
    await entry.undo();
    assert.equal(restores[0].expectedRevision, 'after-accepted');
    await entry.redo();
    assert.equal(restores[1].expectedRevision, 'before-restored');
    currentRevision = 'intervening-edit';
    await assert.rejects(entry.undo, (error) => error.code === 'COMPONENT_REVISION_CONFLICT');
    assert.equal(restores.length, 2, 'stale undo is rejected before applying a snapshot');
});

test('authoring scope changes during preparation prevent component mutation', async () => {
    let current = true;
    const { coordinator, state, calls } = createHarness({ async prepareOperations({ operations }) {
        current = false; return operations;
    } });
    await assert.rejects(coordinator.execute(state.target,
        [{ op: 'set-properties', componentId: 'meter', updates: { value: 8 } }],
        { isCurrent: () => current }), /cancelled|aborted|active|available/i);
    assert.equal(state.components[0].properties.value, 1);
    assert.ok(!calls.includes('apply'));
});
