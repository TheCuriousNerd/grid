// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';

import { ComponentRegistry } from '../src/modules/core/components/ComponentRegistry.js';
import { ComponentRuntimeManager } from '../src/modules/core/components/ComponentRuntimeManager.js';
import CoreComponents from '../src/modules/core/components/index.js';
import {
    captureSceneCameraSpawnPoint,
    createSpaceSpawnPointComponentDefinition,
    SpaceSpawnPointComponentRuntime
} from '../src/modules/core/components/builtins/SpaceSpawnPointComponent.js';

function waitForAsyncWork(turns = 4) {
    let promise = Promise.resolve();
    for (let index = 0; index < turns; index++) {
        promise = promise.then(() => new Promise((resolve) => setImmediate(resolve)));
    }
    return promise;
}

test('space spawn point captures the current camera pose in serializable degrees', () => {
    const camera = new THREE.PerspectiveCamera();
    camera.position.set(12.5, 3.25, -8);
    camera.rotation.set(0.2, THREE.MathUtils.degToRad(135), 0, 'YXZ');
    const captured = captureSceneCameraSpawnPoint({
        camera,
        api: {
            getCameraMode: () => 'first',
            getPlayerPose: () => ({
                position: { x: 12.5, y: 0, z: -8 },
                rotation: { y: 0 }
            })
        }
    });
    assert.deepEqual(
        { x: captured.x, y: captured.y, z: captured.z },
        { x: 12.5, y: 3.25, z: -8 }
    );
    assert.ok(Math.abs(captured.yaw - 135) < 1e-9);
    const thirdPersonCaptured = captureSceneCameraSpawnPoint({
        camera,
        api: {
            getCameraMode: () => 'third',
            getPlayerPose: () => ({
                position: { x: 2, y: 1, z: 4 },
                rotation: { y: THREE.MathUtils.degToRad(-45) }
            })
        }
    });
    assert.deepEqual(thirdPersonCaptured, { x: 2, y: 1, z: 4, yaw: -45 });
    const flatlandCaptured = captureSceneCameraSpawnPoint({
        camera,
        api: {
            getViewMode: () => 'flatland',
            getCameraMode: () => 'first',
            getPlayerPose: () => ({
                position: { x: -3, y: 2, z: 9 },
                rotation: { y: THREE.MathUtils.degToRad(20) }
            })
        }
    });
    assert.deepEqual(flatlandCaptured, { x: -3, y: 2, z: 9, yaw: 20 });
    assert.equal(captureSceneCameraSpawnPoint({}), null);
});

test('space spawn point moves only the local camera on space entry', () => {
    const definition = createSpaceSpawnPointComponentDefinition();
    const component = {
        id: 'spawn-1',
        type: definition.type,
        version: definition.version,
        enabled: true,
        properties: { x: 4, y: 6, z: -3, yaw: -90 }
    };
    const camera = new THREE.PerspectiveCamera();
    const resets = [];
    const scene = {
        camera,
        freeLookDelta: { x: 4, y: -2 },
        api: { resetMovement: () => resets.push(true) }
    };
    const context = {
        target: { kind: 'space', id: '3' },
        getComponent: () => component,
        grid: { modules: { get: (id) => id === 'core.scene' ? scene : null } }
    };
    const runtime = new SpaceSpawnPointComponentRuntime(context);
    runtime.start();
    assert.equal(runtime.handleEvent('message'), false);
    assert.deepEqual(camera.position.toArray(), [0, 0, 0]);
    assert.equal(runtime.handleEvent('space-enter'), true);
    assert.deepEqual(camera.position.toArray(), [4, 6, -3]);
    const orientation = new THREE.Euler().setFromQuaternion(camera.quaternion, 'YXZ');
    assert.ok(Math.abs(orientation.y + Math.PI / 2) < 1e-9);
    assert.deepEqual(scene.freeLookDelta, { x: 0, y: 0 });
    assert.equal(resets.length, 1);

    camera.position.set(30, 20, 10);
    assert.equal(definition.actions['go-to-spawn'].execute(runtime), true);
    assert.deepEqual(camera.position.toArray(), [4, 6, -3]);
    assert.equal(resets.length, 2);
});

test('set-current-location writes position and yaw as one component mutation', async () => {
    const definition = createSpaceSpawnPointComponentDefinition();
    const component = {
        id: 'spawn-capture',
        type: definition.type,
        version: definition.version,
        enabled: true,
        properties: { ...definition.defaultProperties }
    };
    const camera = new THREE.PerspectiveCamera();
    camera.position.set(-2, 7.5, 11);
    camera.rotation.set(-0.1, THREE.MathUtils.degToRad(30), 0, 'YXZ');
    const calls = [];
    const modules = new Map([
        ['core.scene', { camera }],
        ['core.components', { api: {
            async setComponentProperties(target, componentId, updates) {
                calls.push({ target: { ...target }, componentId, updates: { ...updates } });
                return true;
            }
        } }]
    ]);
    const runtime = new SpaceSpawnPointComponentRuntime({
        target: { kind: 'space', id: '5' },
        getComponent: () => component,
        grid: { modules: { get: (id) => modules.get(id) || null } }
    });
    assert.equal(await runtime.setCurrentLocation(), true);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].target, { kind: 'space', id: '5' });
    assert.equal(calls[0].componentId, 'spawn-capture');
    assert.deepEqual(
        { x: calls[0].updates.x, y: calls[0].updates.y, z: calls[0].updates.z },
        { x: -2, y: 7.5, z: 11 }
    );
    assert.ok(Math.abs(calls[0].updates.yaw - 30) < 1e-9);
});

test('multi-property component edits validate first and commit atomically', async () => {
    const registry = new ComponentRegistry();
    const definition = createSpaceSpawnPointComponentDefinition();
    registry.register(definition);
    const component = registry.create(definition.type, {}, {
        id: 'atomic-spawn',
        targetKind: 'space'
    });
    const target = { kind: 'space', id: '6' };
    let reconciles = 0;
    let commits = 0;
    const module = {
        registry,
        runtime: { reconcileTarget: () => { reconciles++; } },
        _resolveMutableTarget: () => ({ target, components: [component] }),
        _commitTarget: () => { commits++; },
        grid: { modules: { get: () => null } }
    };

    assert.equal(await CoreComponents.api.setComponentProperties.call(
        module,
        target,
        component.id,
        { x: 3, y: 4, z: 5, yaw: 90 }
    ), true);
    assert.deepEqual(component.properties,
        { x: 3, y: 4, z: 5, yaw: 90, showGizmo: false });
    assert.equal(reconciles, 1);
    assert.equal(commits, 1);

    await assert.rejects(
        CoreComponents.api.setComponentProperties.call(
            module,
            target,
            component.id,
            { x: 7, y: Infinity }
        ),
        /must be a finite number/
    );
    assert.deepEqual(component.properties,
        { x: 3, y: 4, z: 5, yaw: 90, showGizmo: false },
        'a rejected batch leaves every property untouched');
    assert.equal(reconciles, 1);
    assert.equal(commits, 1);
});

test('space runtime dispatch applies the active space spawn component', async () => {
    const registry = new ComponentRegistry();
    const definition = createSpaceSpawnPointComponentDefinition();
    registry.register(definition);
    const component = registry.create(definition.type, {
        x: 9, y: 4, z: 2, yaw: 45
    }, { id: 'runtime-spawn', targetKind: 'space' });
    const camera = new THREE.PerspectiveCamera();
    const spaces = { api: {
        getActiveLayer: () => 8,
        getSpaceComponents: () => [component]
    } };
    const modules = new Map([
        ['core.spaces', spaces],
        ['core.scene', { camera, api: { resetMovement() {} } }]
    ]);
    const manager = new ComponentRuntimeManager({
        modules: {
            get: (id) => modules.get(id) || null,
            emit() {}
        }
    }, registry, { get: () => null }, { api: {} });
    manager.syncActiveSpace();
    await waitForAsyncWork();
    assert.equal(manager.dispatchSpaceEvent(8, 'space-enter'), true);
    assert.deepEqual(camera.position.toArray(), [9, 4, 2]);
    assert.equal(manager.dispatchSpaceEvent(7, 'space-enter'), false,
        'dispatching a stale layer does not retarget the active space host');
    assert.deepEqual(camera.position.toArray(), [9, 4, 2]);
    manager.destroy();
});

test('spawn restrictions block manual component actions while preserving entry placement', () => {
    const camera = new THREE.PerspectiveCamera();
    camera.position.set(10, 20, 30);
    const users = { type: 'space-users', properties: { disableTeleportToSpawn: true } };
    let level = 1;
    const modules = new Map([
        ['core.scene', { camera }],
        ['core.spaces', { api: {
            getActiveLayer: () => 2,
            getContext: () => ({ type: 'personal', owner: 'owner' }),
            getSpaceComponents: () => [users]
        } }],
        ['core.users', { api: { getCurrentUser: () => ({ publicKey: 'viewer' }) } }],
        ['core.permissions', { api: { getLevel: () => level } }]
    ]);
    const runtime = new SpaceSpawnPointComponentRuntime({
        target: { kind: 'space', id: '2' },
        getComponent: () => ({ properties: { x: 4, y: 5, z: 6 } }),
        grid: { modules: { get: (id) => modules.get(id) } }
    });
    assert.equal(runtime.goToSpawn(), false);
    assert.deepEqual(camera.position.toArray(), [10, 20, 30]);
    assert.equal(runtime.handleEvent('space-enter'), true);
    assert.deepEqual(camera.position.toArray(), [4, 5, 6]);
    users.properties = { disableTeleportation: true };
    assert.equal(runtime.goToSpawn(), false);
    level = 3;
    assert.equal(runtime.goToSpawn(), true);
});
