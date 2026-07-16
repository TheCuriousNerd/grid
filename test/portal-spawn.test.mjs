import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';

import { ComponentRegistry } from '../src/modules/core/components/ComponentRegistry.js';
import { resolveObjectInteraction } from '../src/modules/core/components/ComponentRuntimeManager.js';
import {
    PortalSpawnComponentRuntime,
    createPortalSpawnComponentDefinition,
    isOwnedPortalLayer,
    teleportSceneCamera
} from '../src/modules/core/components/builtins/PortalSpawnComponent.js';

function createHarness(properties = {}) {
    const camera = new THREE.PerspectiveCamera();
    const resets = [];
    const switches = [];
    const settings = {};
    const currentUser = { publicKey: 'me' };
    let activeLayer = 0;
    const target = {
        id: 'target',
        position: new THREE.Vector3(10, 2, -4),
        mesh: new THREE.Object3D()
    };
    target.mesh.position.copy(target.position);
    target.mesh.updateMatrixWorld(true);
    const entities = new Map([['target', target]]);
    const scene = {
        camera,
        freeLookDelta: { x: 3, y: 4 },
        api: { resetMovement() { resets.push(true); } }
    };
    const spaces = {
        api: {
            getActiveLayer: () => activeLayer,
            getActiveEntityIds: () => new Set(entities.keys()),
            getLayerInfo: (id) => id === 0 || id === 2
                ? { id, owner: 'me' }
                : { id, owner: 'someone-else' },
            async switchLayer(id) { activeLayer = id; switches.push(id); return true; }
        }
    };
    const modules = new Map([
        ['core.scene', scene],
        ['core.spaces', spaces],
        ['core.entities', { api: { get: (id) => entities.get(id) || null } }],
        ['core.users', { api: { getCurrentUser: () => currentUser } }],
        ['core.storage', {
            api: {
                async setUserSetting(key, value) { settings[key] = structuredClone(value); return true; },
                async getUserSettings() { return structuredClone(settings); }
            }
        }]
    ]);
    const component = {
        id: 'portal-1',
        type: 'portal-spawn',
        version: 1,
        enabled: true,
        properties: {
            ...createPortalSpawnComponentDefinition().defaultProperties,
            ...properties
        }
    };
    const context = {
        object: { id: 'portal-host' },
        component,
        getComponent: () => component,
        grid: { modules: { get: (id) => modules.get(id) || null } }
    };
    return {
        runtime: new PortalSpawnComponentRuntime(context),
        component, camera, resets, switches, settings, context,
        spaces,
        getActiveLayer: () => activeLayer
    };
}

test('portal camera teleport applies finite position and yaw while clearing movement', () => {
    const camera = new THREE.PerspectiveCamera();
    camera.rotation.x = 0.25;
    const resets = [];
    const scene = {
        camera,
        freeLookDelta: { x: 5, y: -2 },
        api: { resetMovement: () => resets.push(true) }
    };
    assert.equal(teleportSceneCamera(scene, {
        position: { x: 3, y: 4, z: 5 }, yaw: 90
    }), true);
    assert.deepEqual(camera.position.toArray(), [3, 4, 5]);
    const orientation = new THREE.Euler().setFromQuaternion(camera.quaternion, 'YXZ');
    assert.ok(Math.abs(orientation.y - Math.PI / 2) < 1e-9);
    assert.ok(Math.abs(orientation.x - 0.25) < 1e-9);
    assert.deepEqual(scene.freeLookDelta, { x: 0, y: 0 });
    assert.equal(resets.length, 1);
    assert.equal(teleportSceneCamera(scene, {
        position: { x: Infinity, y: 0, z: 0 }, yaw: 0
    }), false);
});

test('portal activates local, object, and owned-layer destinations with offsets', async () => {
    const local = createHarness({ x: 1, y: 2, z: 3, offsetX: 4, yaw: 45 });
    local.runtime.start();
    assert.equal(await local.runtime.activate(), true);
    assert.deepEqual(local.camera.position.toArray(), [5, 2, 3]);

    const object = createHarness({
        targetMode: 'object', targetObjectId: 'target',
        offsetX: 1, offsetY: 2, offsetZ: 3
    });
    assert.equal(await object.runtime.activate(), true);
    assert.deepEqual(object.camera.position.toArray(), [11, 4, -1]);

    const layer = createHarness({ targetMode: 'layer', targetLayer: 2, x: 8, y: 3, z: -6 });
    const switchLayer = layer.spaces.api.switchLayer;
    layer.spaces.api.switchLayer = async (id) => {
        const switched = await switchLayer(id);
        layer.runtime.destroy();
        return switched;
    };
    assert.equal(await layer.runtime.activate(), true);
    assert.deepEqual(layer.switches, [2]);
    assert.equal(layer.getActiveLayer(), 2);
    assert.deepEqual(layer.camera.position.toArray(), [8, 3, -6]);

    const denied = createHarness({ targetMode: 'layer', targetLayer: 3 });
    assert.equal(await denied.runtime.activate(), false);
    assert.deepEqual(denied.switches, []);
    assert.equal(isOwnedPortalLayer(denied.context.grid, 3), false);
});

test('portal spawn actions persist only owned-layer destinations and return safely', async () => {
    const harness = createHarness({ targetMode: 'layer', targetLayer: 2, x: 7, y: 8, z: 9, yaw: 180 });
    assert.equal(await harness.runtime.setSpawn(), true);
    assert.deepEqual(harness.settings.portalSpawnPoint, {
        layerId: 2,
        position: { x: 7, y: 8, z: 9 },
        yaw: 180
    });
    assert.equal(await harness.runtime.returnToSpawn(), true);
    assert.deepEqual(harness.switches, [2]);
    assert.deepEqual(harness.camera.position.toArray(), [7, 8, 9]);

    const denied = createHarness({ targetMode: 'layer', targetLayer: 3 });
    assert.equal(await denied.runtime.setSpawn(), false);
    assert.deepEqual(denied.settings, {});
});

test('interactive portal supplies its own affordance and component actions', () => {
    const definition = createPortalSpawnComponentDefinition();
    const registry = new ComponentRegistry();
    registry.register(definition, { owner: 'test' });
    const component = registry.create('portal-spawn', { prompt: 'Beam me up' }, { targetKind: 'object' });
    assert.deepEqual(resolveObjectInteraction([component], registry), {
        componentId: component.id,
        label: 'Beam me up',
        prompt: 'Beam me up'
    });
    assert.deepEqual(Object.keys(definition.actions), ['activate', 'set-spawn', 'return-to-spawn']);
});
