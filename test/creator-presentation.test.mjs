// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { AnimationBindingManager } from '../src/modules/core/components/AnimationBindingManager.js';
import { ComponentRuntimeManager } from '../src/modules/core/components/ComponentRuntimeManager.js';
import { ComponentRegistry } from '../src/modules/core/components/ComponentRegistry.js';
import { ComponentTransactionCoordinator } from '../src/modules/core/components/ComponentTransaction.js';
import CoreComponents from '../src/modules/core/components/index.js';
import { Entity, getEntityPersistenceTransform, reconcileEntityPersistenceTransform } from '../src/modules/core/entities/Entity.js';
import { BehaviorComponentRuntime } from '../src/modules/core/components/builtins/BehaviorComponent.js';

function setup() {
    const manager = Object.create(ComponentRuntimeManager.prototype);
    manager.grid = { modules: { get: () => null } };
    const object = new Entity('self', 'core:group', {
        position: { x: 2, y: 3, z: 4 }, rotation: { x: 0, y: 0, z: 0 }, scale: { x: 1, y: 1, z: 1 }
    }, manager.grid);
    object.mesh = new THREE.Object3D();
    manager.animationBindings = new AnimationBindingManager({
        resolveObject: ({ objectId }) => objectId === object.id ? object : null
    });
    const component = { id: 'script', type: 'behavior', properties: { grants: ['commands.presentation'] } };
    const host = { object, target: { kind: 'object', id: object.id }, records: new Map() };
    const record = { host, component, generation: 1, destroyed: false };
    host.records.set(component.id, record);
    const api = manager.createBehaviorAPI(record);
    record.runtime = { api };
    manager.module = { _resolveMutableTarget() { throw new Error('Authored authority must not be consulted'); } };
    return { manager, object, record, api };
}
const present = (patch) => ({ type: 'present-transform', patch });

function withAuthoredTransaction(h, { reconcile = () => {}, commit = () => true } = {}) {
    const { manager, record } = h;
    const registry = new ComponentRegistry();
    registry.register({
        type: 'behavior', version: 2, targets: ['object'], allowMultiple: true,
        defaultProperties: { grants: [], creatorState: {}, properties: {} },
        propertySchema: { grants: { type: 'list', items: { type: 'string' } },
            creatorState: { type: 'object' }, properties: { type: 'object' } }
    });
    record.definition = registry.get('behavior');
    Object.assign(record.component, { version: 2, enabled: true });
    Object.assign(record.component.properties, { creatorState: { count: 0 }, properties: { value: 1 } });
    record.host.components = [record.component];
    manager.componentIndex = new Map([[record.component.id, record]]);
    manager.module._resolveMutableTarget = () => ({ target: record.host.target, components: record.host.components });
    let commits = 0;
    manager.module.transactions = new ComponentTransactionCoordinator({
        registry,
        resolve: () => ({ target: record.host.target, components: record.host.components }),
        apply(_resolved, next) {
            record.host.components = structuredClone(next);
            record.component = record.host.components[0];
        },
        reconcile,
        commit() { commits++; return commit(); }
    });
    return { get commits() { return commits; } };
}

function animatePosition(h) {
    return h.manager.animationBindings.applyAnimationContributions(Symbol('vector-writer'), [{
        binding: { target: { kind: 'object', objectId: h.object.id, scope: 'space', state: 'resolved' },
            path: ['transform', 'position'], valueType: 'vector3' },
        valueType: 'vector3', value: { x: 10, y: 20, z: 30 }, weight: 1, blend: 'override'
    }], { sourceTarget: h.record.host.target });
}

test('presentation conflicts roll back earlier patches, component edits, and storage before commit', async () => {
    const h = setup();
    const transaction = withAuthoredTransaction(h);
    assert.equal(animatePosition(h).applied, 1);
    await assert.rejects(h.manager.executeCreatorCommands(h.record, [
        { type: 'set-component-property', componentId: 'script', property: 'properties', value: { value: 9 } },
        { type: 'storage-replace', state: { count: 1 } },
        present({ rotation: { z: -1 } }), present({ position: { x: 4 } })
    ]), /presentation transform was rejected/);
    assert.equal(transaction.commits, 0);
    assert.deepEqual(h.record.component.properties.creatorState, { count: 0 });
    assert.deepEqual(h.record.component.properties.properties, { value: 1 });
    assert.equal(h.object.rotation.z, 0);
    assert.equal(h.object.position.x, 10, 'the other animation writer remains active');
    assert.equal(getEntityPersistenceTransform(h.object).position.x, 2);
});

test('presentation conflicts introduced during async reconciliation still prevent the durable commit', async () => {
    const h = setup();
    const transaction = withAuthoredTransaction(h, { async reconcile(_target, options) {
        if (!options.rollback) {
            await Promise.resolve();
            assert.equal(animatePosition(h).applied, 1);
        }
    } });
    await assert.rejects(h.manager.executeCreatorCommands(h.record, [
        { type: 'storage-replace', state: { count: 1 } },
        present({ position: { x: 4 } })
    ]), /presentation transform was rejected/);
    assert.equal(transaction.commits, 0);
    assert.deepEqual(h.record.component.properties.creatorState, { count: 0 });
});

test('a rejected presentation-only batch restores an existing owner and its writer order', async () => {
    const h = setup();
    h.api.setObjectTransform({ rotation: { z: -1 } });
    const second = { ...h.record, component: { ...h.record.component, id: 'second' } };
    h.record.host.records.set(second.component.id, second);
    const secondAPI = h.manager.createBehaviorAPI(second);
    second.runtime = { api: secondAPI };
    secondAPI.setObjectTransform({ rotation: { z: -2 } });
    animatePosition(h);
    await assert.rejects(h.manager.executeCreatorCommands(h.record, [
        { type: 'release-transform' }, present({ rotation: { z: -3 } }), present({ position: { x: 4 } })
    ]), /presentation transform was rejected/);
    assert.equal(h.object.rotation.z, -2, 'rollback preserves the original winning writer');
    secondAPI.releaseObjectTransform();
    assert.equal(h.object.rotation.z, -1, 'rollback restores this owner’s earlier pose');
    h.api.releaseObjectTransform();
    assert.equal(h.object.rotation.z, 0);
});

test('a rejected durable commit also restores the earlier presentation batch', async () => {
    const h = setup();
    withAuthoredTransaction(h, { commit: () => false });
    h.api.setObjectTransform({ rotation: { z: -1 } });
    await assert.rejects(h.manager.executeCreatorCommands(h.record, [
        { type: 'storage-replace', state: { count: 1 } }, present({ rotation: { z: -2 } })
    ]), /destination rejected/);
    assert.equal(h.object.rotation.z, -1);
    assert.deepEqual(h.record.component.properties.creatorState, { count: 0 });
});

test('successful mixed batches apply presentation before publishing authored state', async () => {
    const h = setup();
    const transaction = withAuthoredTransaction(h, { commit() {
        assert.equal(h.object.rotation.z, -1);
        assert.equal(getEntityPersistenceTransform(h.object).rotation.z, 0);
        return true;
    } });
    await h.manager.executeCreatorCommands(h.record, [
        { type: 'storage-replace', state: { count: 1 } }, present({ rotation: { z: -1 } })
    ]);
    assert.equal(transaction.commits, 1);
    assert.deepEqual(h.record.component.properties.creatorState, { count: 1 });
});

test('authored transform transactions preserve an active presentation through commit and rollback', async () => {
    for (const [accepted, authoredAngle] of [[true, 0], [true, -0.5], [false, 0], [false, -0.5]]) {
        const h = setup();
        withAuthoredTransaction(h, { commit: () => accepted });
        const scope = Object.assign(Object.create(CoreComponents), { grid: h.manager.grid, runtime: h.manager });
        const coordinator = h.manager.module.transactions;
        const resolved = () => ({ target: h.record.host.target, components: h.record.host.components, host: h.object });
        coordinator.resolve = resolved;
        coordinator.captureObjectState = target => scope._captureTransactionObjectState(target);
        coordinator.applyObjectPatch = (target, patch) => scope._previewTransactionObjectPatch(target, patch);
        coordinator.apply = (target, next, patch, options) => {
            scope._applyTransactionState(target, next, patch, options);
            h.record.component = h.record.host.components[0];
        };
        h.api.setObjectTransform({ rotation: { z: -0.5 } });
        const callback = h.manager.executeCreatorCommands(h.record, [
            { type: 'transform', patch: { position: { x: 5 }, rotation: { z: authoredAngle } } },
            present({ rotation: { z: -1 } })
        ]);
        if (accepted) await callback;
        else await assert.rejects(callback, /destination rejected/);
        assert.equal(getEntityPersistenceTransform(h.object).position.x, accepted ? 5 : 2);
        assert.equal(getEntityPersistenceTransform(h.object).rotation.z, accepted ? authoredAngle : 0);
        assert.equal(h.object.rotation.z, accepted ? -1 : -0.5);
        h.api.releaseObjectTransform();
        assert.equal(h.object.rotation.z, accepted ? authoredAngle : 0);
    }
});

test('creator presentation survives Entity updates, renders locally, and never alters saved pose', async () => {
    const { manager, object, record } = setup();
    for (const angle of [-Math.PI / 2, -Math.PI, -Math.PI * 1.5]) {
        await manager.executeCreatorCommands(record, [present({ rotation: { z: angle } })]);
        object.onUpdate(1 / 60);
        object.mesh.updateMatrixWorld(true);
        const tip = new THREE.Vector3(0, 1, 0).transformDirection(object.mesh.matrixWorld);
        assert.ok(Math.abs(tip.x + Math.sin(angle)) < 1e-9);
        assert.ok(Math.abs(tip.y - Math.cos(angle)) < 1e-9);
        assert.equal(getEntityPersistenceTransform(object).rotation.z, 0);
        assert.equal(object.data.rotation.z, 0);
    }
    await manager.executeCreatorCommands(record, [{ type: 'release-transform' }]);
    assert.equal(object.rotation.z, 0);
    assert.equal(getEntityPersistenceTransform(object), object);
});

test('creator presentation validates whole batches and retains authored/action permission checks', async () => {
    const { manager, object, record } = setup();
    for (const patch of [{ scale: { x: 0 } }, { rotation: { z: Infinity } }, { otherObject: 'foreign' }]) {
        await assert.rejects(manager.executeCreatorCommands(record, [present({ rotation: { z: -1 } }), present(patch)]));
        assert.equal(object.rotation.z, 0);
        assert.equal(getEntityPersistenceTransform(object), object);
    }
    await assert.rejects(manager.executeCreatorCommands(record, [present({ rotation: { z: -1 } }), { type: 'invoke', componentId: 'missing', action: 'x' }]));
    assert.equal(object.rotation.z, 0);
    record.component.properties.grants = [];
    await assert.rejects(manager.executeCreatorCommands(record, [present({ rotation: { z: -1 } })]), /not granted/);
    record.component.properties.grants = ['commands.presentation'];
    record.host.target.kind = 'space';
    await assert.rejects(manager.executeCreatorCommands(record, [{ type: 'release-transform' }]), /object host/);
});

test('presentation cleanup and subsequent samples preserve newer authored edits and suspend for gizmos', async () => {
    const { manager, object, record, api } = setup();
    await manager.executeCreatorCommands(record, [present({ rotation: { z: -1 } })]);
    object.position.x = 9;
    assert.equal(reconcileEntityPersistenceTransform(object), true);
    await manager.executeCreatorCommands(record, [present({ rotation: { z: -2 } })]);
    assert.equal(getEntityPersistenceTransform(object).position.x, 9);
    object._suspendAmbientMotion = true;
    await manager.executeCreatorCommands(record, [present({ rotation: { z: -3 } })]);
    assert.equal(object.rotation.z, 0);
    assert.equal(object.position.x, 9);
    assert.equal(getEntityPersistenceTransform(object), object);
    object._suspendAmbientMotion = false;
    await manager.executeCreatorCommands(record, [present({ rotation: { z: -4 } })]);
    object.rotation.x = 0.7;
    api.releaseObjectTransform();
    assert.equal(object.rotation.z, 0);
    assert.equal(object.rotation.x, 0.7);
    assert.equal(object.position.x, 9);
});

test('retiring presentation owners cannot clear a replacement runtime lease', async () => {
    const { manager, object, record, api: oldAPI } = setup();
    await manager.executeCreatorCommands(record, [present({ rotation: { z: -1 } })]);
    record.generation++;
    const newAPI = manager.createBehaviorAPI(record);
    record.runtime = { api: newAPI };
    newAPI.setObjectTransform({ rotation: { z: -2 } });
    oldAPI.releaseObjectTransform();
    assert.equal(object.rotation.z, -2);
    assert.equal(getEntityPersistenceTransform(object).rotation.z, 0);
    newAPI.releaseObjectTransform();
    assert.equal(object.rotation.z, 0);
    assert.equal(getEntityPersistenceTransform(object), object);
    record.destroyed = true;
    await assert.rejects(manager.executeCreatorCommands(record, [present({ rotation: { z: -3 } })]), /replaced/);
});

test('creator restart and destroy release captured presentation even when host teardown fails', async () => {
    for (const method of ['restartCreator', 'destroy']) {
        let releases = 0;
        const runtime = new BehaviorComponentRuntime({ createBehaviorAPI: () => ({ releaseObjectTransform() { releases++; } }) });
        runtime.creatorHost = { destroy: async () => { throw new Error('teardown failed'); } };
        await assert.rejects(runtime[method](), /teardown failed/);
        assert.equal(releases, 1);
    }
});


test('async runtime destruction releases immediately and cannot disturb a replacement presentation', async () => {
    const { manager, object, record, api } = setup();
    manager.updating = new Set();
    let finishDestroy;
    const gate = new Promise((resolve) => { finishDestroy = resolve; });
    const runtime = new BehaviorComponentRuntime({ createBehaviorAPI: () => api });
    runtime.behavior = { onDestroy: () => gate };
    record.runtime = runtime;
    api.setObjectTransform({ rotation: { z: -1 } });

    const cleanup = manager._destroyRuntime(record);
    assert.equal(object.rotation.z, 0);
    assert.equal(getEntityPersistenceTransform(object), object);
    const replacementAPI = manager.createBehaviorAPI(record);
    record.runtime = { api: replacementAPI };
    replacementAPI.setObjectTransform({ rotation: { z: -2 } });
    finishDestroy();
    await cleanup;

    assert.equal(object.rotation.z, -2);
    assert.equal(getEntityPersistenceTransform(object).rotation.z, 0);
    replacementAPI.releaseObjectTransform();
    assert.equal(object.rotation.z, 0);
    assert.equal(getEntityPersistenceTransform(object), object);
});

test('throwing trusted teardown still terminates the creator host and releases its asset and pose', async () => {
    for (const method of ['update', 'destroy']) {
        const calls = [];
        const runtime = new BehaviorComponentRuntime({
            createBehaviorAPI: () => ({ releaseObjectTransform() { calls.push('pose'); } }),
            getComponent: () => ({ properties: {} }),
            releaseAsset(id) { calls.push(id); }
        });
        runtime.behavior = { onDestroy() { throw new Error('trusted teardown failed'); } };
        runtime.creatorHost = { destroy: async () => { calls.push('host'); } };
        runtime.creatorAssetReferenceId = 'original-asset';
        await assert.rejects(runtime[method](), /trusted teardown failed/);
        assert.equal(runtime.creatorHost, null);
        assert.equal(runtime.creatorAssetReferenceId, null);
        assert.deepEqual([...calls].sort(), ['host', 'original-asset', 'pose']);
    }
});

test('destroy joins pending creator host cleanup before propagating a trusted teardown failure', async () => {
    let finishHost;
    const hostCleanup = new Promise(resolve => { finishHost = resolve; });
    const released = [];
    const runtime = new BehaviorComponentRuntime({
        createBehaviorAPI: () => ({ releaseObjectTransform() { released.push('pose'); } }),
        releaseAsset(id) { released.push(id); }
    });
    runtime.behavior = { onDestroy() { throw new Error('trusted teardown failed'); } };
    runtime.creatorHost = { destroy: () => hostCleanup };
    runtime.creatorAssetReferenceId = 'original-asset';
    let settled = false;
    const destroying = runtime.destroy().catch(error => { settled = true; throw error; });
    // Let the rejected trusted hook settle while host teardown stays pending.
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    assert.equal(settled, false);
    assert.deepEqual(released, ['pose']);
    finishHost();
    await assert.rejects(destroying, /trusted teardown failed/);
    assert.deepEqual(released, ['pose', 'original-asset']);
});


test('retired presentation cannot restore over an identical replacement angle or a failed action', async () => {
    const { manager, object, record, api: oldAPI } = setup();
    await manager.executeCreatorCommands(record, [present({ rotation: { z: -1 } })]);
    record.generation++;
    const api = manager.createBehaviorAPI(record);
    record.runtime = { api };
    api.setObjectTransform({ rotation: { z: -1 } });
    oldAPI.releaseObjectTransform();
    assert.equal(object.rotation.z, -1);
    assert.equal(getEntityPersistenceTransform(object).rotation.z, 0);
    api.releaseObjectTransform();
    manager.componentIndex = new Map([[record.component.id, record]]);
    manager.module._resolveMutableTarget = () => ({ target: record.host.target });
    manager.invokeComponentAction = async () => false;
    await assert.rejects(manager.executeCreatorCommands(record, [
        present({ rotation: { z: -2 } }),
        { type: 'invoke', componentId: record.component.id, action: 'reject' }
    ]), /rejected/);
    assert.equal(object.rotation.z, 0);
    manager.invokeComponentAction = async () => { record.runtime = { api: {} }; return true; };
    await assert.rejects(manager.executeCreatorCommands(record, [
        present({ rotation: { z: -2 } }),
        { type: 'invoke', componentId: record.component.id, action: 'replace' }
    ]), /replaced/);
    assert.equal(object.rotation.z, 0);
});


test('simultaneous Behavior writers share one authored base and release only their own contributions', async () => {
    const { manager, object, record: first, api: firstAPI } = setup();
    const second = { ...first, component: { ...first.component, id: 'second' }, generation: 1 };
    first.host.records.set(second.component.id, second);
    const secondAPI = manager.createBehaviorAPI(second);
    second.runtime = { api: secondAPI };
    await manager.executeCreatorCommands(first, [present({ rotation: { z: -1 } })]);
    await manager.executeCreatorCommands(second, [present({ rotation: { z: -2 } })]);
    assert.equal(object.rotation.z, -2);
    assert.equal(reconcileEntityPersistenceTransform(object), false);
    assert.equal(getEntityPersistenceTransform(object).rotation.z, 0);
    await manager.executeCreatorCommands(first, [present({ rotation: { z: -3 } })]);
    assert.equal(object.rotation.z, -2, 'the existing animation owner order stays stable');
    assert.equal(getEntityPersistenceTransform(object).rotation.z, 0);
    object.position.x = 9;
    assert.equal(reconcileEntityPersistenceTransform(object), true);
    assert.equal(getEntityPersistenceTransform(object).position.x, 9);
    assert.equal(getEntityPersistenceTransform(object).rotation.z, 0);
    secondAPI.releaseObjectTransform();
    assert.equal(object.rotation.z, -3, 'releasing the winning owner reveals the remaining writer');
    assert.equal(getEntityPersistenceTransform(object).rotation.z, 0);
    firstAPI.releaseObjectTransform();
    assert.equal(object.rotation.z, 0);
    assert.equal(object.position.x, 9);
    assert.equal(getEntityPersistenceTransform(object), object);
});

test('releasing a nonwinning Behavior writer preserves an identical active pose and partial channels', () => {
    const { manager, object, record, api } = setup();
    const second = { ...record, component: { ...record.component, id: 'second' } };
    record.host.records.set(second.component.id, second);
    const secondAPI = manager.createBehaviorAPI(second);
    second.runtime = { api: secondAPI };
    api.setObjectTransform({ rotation: { z: -1 } });
    secondAPI.setObjectTransform({ rotation: { z: -1 }, position: { y: 8 } });
    api.releaseObjectTransform();
    assert.equal(object.rotation.z, -1);
    assert.equal(object.position.y, 8);
    assert.equal(getEntityPersistenceTransform(object).position.y, 3);
    secondAPI.setObjectTransform({ rotation: { z: -2 } });
    assert.equal(object.position.y, 8, 'partial calls retain that writer’s earlier channels');
    secondAPI.releaseObjectTransform();
    assert.equal(object.rotation.z, 0);
    assert.equal(object.position.y, 3);
    assert.equal(getEntityPersistenceTransform(object), object);
});

test('trusted explicit no-restore release preserves the final displayed pose without retaining a lease', () => {
    const { object, api } = setup();
    api.setObjectTransform({ rotation: { z: -1 } });
    api.releaseObjectTransform({ restore: false });
    assert.equal(object.rotation.z, -1);
    assert.equal(getEntityPersistenceTransform(object), object);
});
