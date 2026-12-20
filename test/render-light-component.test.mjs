// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import {
    RenderLightComponentRuntime,
    createRenderLightComponentDefinition
} from '../src/modules/core/components/builtins/RenderLightComponent.js';

test('render-light owns richer light resources and shared-budget registration', () => {
    const root = new THREE.Group();
    const scene = new THREE.Scene();
    const shadowCasters = [0, 1].map(() => {
        const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
        mesh.castShadow = true;
        scene.add(mesh);
        return mesh;
    });
    const registrations = [];
    let destroyed = 0;
    const manager = {
        register(_owner, value) {
            registrations.push(value);
            value.apply();
            return {
                getStatus: () => ({ active: true, reason: 'active', cost: value.cost }),
                destroy() { destroyed++; return true; }
            };
        }
    };
    const component = {
        id: 'light-1',
        properties: {
            type: 'spot', enabled: true, color: '#ff8800', intensity: 4,
            range: 20, decay: 2, angle: 35, penumbra: 0.4,
            offset: { x: 1, y: 2, z: 3 }, rotation: { x: 0, y: 45, z: 0 },
            target: { x: 0, y: 0, z: -2 }, layerMask: 2,
            castShadow: true, shadowMapSize: 512, shadowNear: 0.1, shadowFar: 50,
            priority: 4
        }
    };
    const statuses = [];
    const context = {
        component,
        object: { id: 'object-1', mesh: root },
        getComponent: () => component,
        setStatus: (...args) => statuses.push(args),
        grid: { modules: { get: (id) => id === 'core.scene'
            ? { scene, api: { getRenderFeatureManager: () => manager } }
            : null } }
    };
    const runtime = new RenderLightComponentRuntime(context);
    runtime.start();
    assert.ok(runtime.light.isSpotLight);
    assert.equal(runtime.light.castShadow, true);
    assert.equal(runtime.light.layers.mask, 2);
    assert.deepEqual(runtime.group.position.toArray(), [1, 2, 3]);
    assert.equal(registrations[0].cost.lights, 1);
    assert.equal(registrations[0].cost.shadowLights, 1);
    assert.equal(registrations[0].cost.drawCalls, 12);
    assert.equal(registrations[0].cost.triangles, 24);
    assert.equal(registrations[0].cost.textureBytes, 512 * 512 * 4);
    assert.equal(statuses.at(-1)[0], 'ready');

    component.properties.type = 'hemisphere';
    runtime.update();
    assert.ok(runtime.light.isHemisphereLight);
    assert.equal(runtime.light.castShadow, false);
    assert.equal(destroyed, 1);

    runtime.destroy();
    runtime.destroy();
    assert.equal(root.children.length, 0);
    assert.equal(destroyed, 2);
    for (const mesh of shadowCasters) {
        mesh.geometry.dispose();
        mesh.material.dispose();
    }
});

test('point-light budget includes all six shadow-map faces', () => {
    const root = new THREE.Group();
    let cost = null;
    const manager = {
        register(_owner, value) {
            cost = value.cost;
            return {
                getStatus: () => ({ active: true, reason: 'active' }),
                destroy: () => true
            };
        }
    };
    const component = {
        id: 'point-light',
        properties: {
            type: 'point', enabled: true, color: '#ffffff', intensity: 1,
            range: 10, decay: 2, offset: {}, rotation: {}, target: {},
            layerMask: 1, castShadow: true, shadowMapSize: 256, priority: 0
        }
    };
    const runtime = new RenderLightComponentRuntime({
        component,
        object: { id: 'object-1', mesh: root },
        getComponent: () => component,
        setStatus() {},
        grid: { modules: { get: (id) => id === 'core.scene'
            ? { scene: new THREE.Scene(), api: { getRenderFeatureManager: () => manager } }
            : null } }
    });
    runtime.start();
    assert.equal(cost.drawCalls, 6);
    assert.equal(cost.textureBytes, 256 * 256 * 4 * 6);
    runtime.destroy();
});

test('render-light definition exposes five bounded light families with local runtime', () => {
    const definition = createRenderLightComponentDefinition();
    assert.deepEqual(
        definition.propertySchema.type.options.map((option) => option.value),
        ['point', 'spot', 'directional', 'hemisphere', 'rect-area']
    );
    assert.equal(definition.replication.runtime, 'local-only');
});
