// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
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

function createHarness(properties = {}, options = {}) {
    const camera = new THREE.PerspectiveCamera();
    const resets = [];
    const switches = [];
    const homeEntries = [];
    const remoteEntries = [];
    const settings = {};
    const currentUser = { publicKey: options.currentUserKey || 'me' };
    let activeLayer = options.activeLayer ?? 0;
    let worldContext = structuredClone(options.worldContext || {
        type: 'personal',
        owner: currentUser.publicKey,
        targetLayer: activeLayer
    });
    const layerOwners = new Map([
        [0, currentUser.publicKey],
        [2, currentUser.publicKey],
        [3, 'someone-else'],
        ...Object.entries(options.layerOwners || {})
            .map(([id, owner]) => [Number(id), owner])
    ]);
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
            getContext: () => structuredClone(worldContext),
            getLayerInfo: (id) => layerOwners.has(id)
                ? { id, owner: layerOwners.get(id) }
                : null,
            async switchLayer(id) {
                activeLayer = id;
                worldContext = {
                    type: 'personal',
                    owner: currentUser.publicKey,
                    targetLayer: id
                };
                switches.push(id);
                return true;
            },
            async returnHome(id) {
                if (options.homeEntryAllowed === false) return false;
                activeLayer = id;
                worldContext = {
                    type: 'personal',
                    owner: currentUser.publicKey,
                    targetLayer: id
                };
                homeEntries.push(id);
                return true;
            },
            async enterUserLayer(ownerPublicKey, layerId) {
                remoteEntries.push({ ownerPublicKey, layerId });
                if (options.remoteEntryAllowed === false) return false;
                activeLayer = -2;
                worldContext = {
                    type: 'visiting',
                    owner: ownerPublicKey,
                    targetLayer: layerId
                };
                return true;
            }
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
        object: {
            id: 'portal-host',
            data: options.objectOwner === null
                ? {}
                : { owner: options.objectOwner || currentUser.publicKey }
        },
        host: { layerId: options.hostLayer ?? activeLayer },
        component,
        getComponent: () => component,
        grid: { modules: { get: (id) => modules.get(id) || null } }
    };
    return {
        runtime: new PortalSpawnComponentRuntime(context),
        component, camera, resets, switches, homeEntries, remoteEntries, settings, context,
        spaces,
        getActiveLayer: () => activeLayer,
        getWorldContext: () => structuredClone(worldContext)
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

test('portal activates local, object, and owner-defaulted layer destinations with offsets', async () => {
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

test('portal enters its object owner layer through normal remote access', async () => {
    const remote = createHarness({
        targetMode: 'layer',
        targetLayer: 2,
        x: 4,
        y: 5,
        z: 6
    }, {
        currentUserKey: 'visitor-key',
        objectOwner: 'portal-owner-key',
        activeLayer: -2,
        worldContext: {
            type: 'visiting',
            owner: 'portal-owner-key',
            targetLayer: 0
        }
    });

    assert.equal(await remote.runtime.activate(), true);
    assert.deepEqual(remote.remoteEntries, [{
        ownerPublicKey: 'portal-owner-key',
        layerId: 2
    }]);
    assert.deepEqual(remote.getWorldContext(), {
        type: 'visiting',
        owner: 'portal-owner-key',
        targetLayer: 2
    });
    assert.deepEqual(remote.camera.position.toArray(), [4, 5, 6]);

    const denied = createHarness({
        targetMode: 'layer',
        targetLayer: 2,
        x: 9
    }, {
        currentUserKey: 'visitor-key',
        objectOwner: 'portal-owner-key',
        activeLayer: -2,
        worldContext: {
            type: 'visiting',
            owner: 'portal-owner-key',
            targetLayer: 0
        },
        remoteEntryAllowed: false
    });
    assert.equal(await denied.runtime.activate(), false);
    assert.deepEqual(denied.remoteEntries, [{
        ownerPublicKey: 'portal-owner-key',
        layerId: 2
    }]);
    assert.deepEqual(denied.camera.position.toArray(), [0, 0, 0]);
});

test('portal supports explicit owners, current remote layers, and returning home', async () => {
    const explicit = createHarness({
        targetMode: 'layer',
        targetOwner: 'other-owner-key',
        targetLayer: 4,
        x: 1
    }, {
        currentUserKey: 'visitor-key',
        objectOwner: 'portal-owner-key',
        activeLayer: -2,
        worldContext: {
            type: 'visiting',
            owner: 'portal-owner-key',
            targetLayer: 0
        }
    });
    assert.equal(await explicit.runtime.activate(), true);
    assert.deepEqual(explicit.remoteEntries, [{
        ownerPublicKey: 'other-owner-key',
        layerId: 4
    }]);

    const alreadyThere = createHarness({
        targetMode: 'layer',
        targetLayer: 2,
        x: 7
    }, {
        currentUserKey: 'visitor-key',
        objectOwner: 'portal-owner-key',
        activeLayer: -2,
        worldContext: {
            type: 'visiting',
            owner: 'portal-owner-key',
            targetLayer: 2
        }
    });
    assert.equal(await alreadyThere.runtime.activate(), true);
    assert.deepEqual(alreadyThere.remoteEntries, []);
    assert.deepEqual(alreadyThere.camera.position.toArray(), [7, 0, 0]);

    const home = createHarness({
        targetMode: 'layer',
        targetOwner: 'me',
        targetLayer: 2,
        x: 3
    }, {
        activeLayer: -2,
        worldContext: {
            type: 'visiting',
            owner: 'portal-owner-key',
            targetLayer: 0
        }
    });
    assert.equal(await home.runtime.activate(), true);
    assert.deepEqual(home.homeEntries, [2]);
    assert.deepEqual(home.remoteEntries, []);
    assert.deepEqual(home.camera.position.toArray(), [3, 0, 0]);
});

test('portal falls back to the host layer owner and keeps coordinate travel local', async () => {
    const remote = createHarness({
        targetMode: 'layer',
        targetLayer: 1
    }, {
        currentUserKey: 'visitor-key',
        objectOwner: null,
        activeLayer: -2,
        hostLayer: -2,
        worldContext: {
            type: 'visiting',
            owner: 'layer-owner-key',
            targetLayer: 0
        }
    });
    assert.equal(await remote.runtime.activate(), true);
    assert.deepEqual(remote.remoteEntries, [{
        ownerPublicKey: 'layer-owner-key',
        layerId: 1
    }]);

    const coordinates = createHarness({ x: 2, y: 3, z: 4 }, {
        currentUserKey: 'visitor-key',
        objectOwner: 'portal-owner-key',
        activeLayer: -2,
        worldContext: {
            type: 'visiting',
            owner: 'portal-owner-key',
            targetLayer: 0
        }
    });
    assert.equal(await coordinates.runtime.activate(), true);
    assert.deepEqual(coordinates.remoteEntries, []);
    assert.deepEqual(coordinates.camera.position.toArray(), [2, 3, 4]);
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

    const remote = createHarness({
        targetMode: 'layer',
        targetLayer: 2
    }, {
        currentUserKey: 'visitor-key',
        objectOwner: 'portal-owner-key'
    });
    assert.equal(await remote.runtime.setSpawn(), false);
    assert.deepEqual(remote.settings, {});
});

test('interactive portal supplies its own affordance and component actions', () => {
    const definition = createPortalSpawnComponentDefinition();
    const registry = new ComponentRegistry();
    registry.register(definition, { owner: 'test' });
    const component = registry.create('portal-spawn', { prompt: 'Beam me up' }, { targetKind: 'object' });
    assert.deepEqual(resolveObjectInteraction([component], registry), {
        componentId: component.id,
        activation: 'double-click',
        label: 'Beam me up',
        prompt: 'Beam me up'
    });
    assert.equal(component.properties.targetOwner, '');
    assert.equal(definition.propertySchema.targetOwner.label, 'Layer owner public key');
    const legacy = registry.prepare({
        id: 'legacy-portal',
        type: 'portal-spawn',
        version: 1,
        enabled: true,
        properties: { targetMode: 'layer', targetLayer: 0 }
    }, 'object');
    assert.deepEqual(legacy.errors, []);
    assert.equal(legacy.component.properties.targetOwner, '');
    assert.deepEqual(Object.keys(definition.actions), ['activate', 'set-spawn', 'return-to-spawn']);
});

test('Users teleport restrictions block portal travel and saved spawn return for visitors', async () => {
    const h = createHarness({ x: 7, y: 8, z: 9 }, {
        worldContext: { type: 'visiting', owner: 'other-owner', targetLayer: 5 }
    });
    const policy = { type: 'space-users', properties: { disableTeleportation: true } };
    h.spaces.api.getSpaceComponents = () => [policy];
    h.camera.position.set(1, 2, 3);
    assert.equal(await h.runtime.activate(), false);
    assert.deepEqual(h.camera.position.toArray(), [1, 2, 3]);
    assert.deepEqual(h.switches, []);
    assert.deepEqual(h.remoteEntries, []);
    policy.properties = { disableTeleportToSpawn: true };
    assert.equal(await h.runtime.returnToSpawn(), false);
    assert.deepEqual(h.camera.position.toArray(), [1, 2, 3]);
    assert.equal(await h.runtime.activate(), true, 'spawn-only restriction allows portal travel');
});
