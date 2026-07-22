import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import { RenderFeatureManager } from '../src/modules/core/scene/RenderFeatureManager.js';
import {
    DecalComponentRuntime,
    ReflectionProbeComponentRuntime
} from '../src/modules/core/components/builtins/RenderingFamilyComponents.js';

function contextFor(component, root, manager, sceneOverrides = {}) {
    const sceneModule = {
        renderer: {},
        scene: new THREE.Scene(),
        api: { getRenderFeatureManager: () => manager },
        ...sceneOverrides
    };
    return {
        component,
        object: { id: 'object-1', mesh: root },
        getComponent: () => component,
        setStatus() {},
        grid: { modules: { get: (id) => id === 'core.scene' ? sceneModule : null } }
    };
}

test('decal component projects bounded geometry onto the host mesh', () => {
    const manager = new RenderFeatureManager();
    const material = new THREE.MeshStandardMaterial();
    const target = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), material);
    const root = new THREE.Group();
    root.add(target);
    const component = {
        id: 'decal-1',
        properties: {
            width: 0.75,
            height: 0.75,
            depth: 0.75,
            offset: { x: 0, y: 0, z: 0.5 },
            rotation: { x: 0, y: 0, z: 0 },
            color: '#ffffff',
            opacity: 1,
            priority: 1
        }
    };
    const runtime = new DecalComponentRuntime(contextFor(component, root, manager));
    runtime.start();
    assert.equal(runtime.getEditorState().projected, true);
    assert.ok(runtime.mesh.geometry.attributes.position.count > 0);
    assert.equal(runtime.mesh.userData.componentId, 'decal-1');
    assert.equal(
        manager.getStatus('decal:decal-1').cost.triangles,
        Math.ceil(runtime.mesh.geometry.attributes.position.count / 3)
    );
    runtime.destroy();
    assert.equal(root.children.includes(runtime.mesh), false);
    target.geometry.dispose();
    material.dispose();
    manager.destroy();
});

test('reflection probe applies its transient cubemap through layered material ownership', () => {
    const manager = new RenderFeatureManager();
    let portalSuspensions = 0;
    const scene = new THREE.Scene();
    const sceneMeshes = [0, 1].map(() => new THREE.Mesh(
        new THREE.BoxGeometry(),
        new THREE.MeshBasicMaterial()
    ));
    scene.add(...sceneMeshes);
    const originalEnvironment = new THREE.CubeTexture();
    const material = new THREE.MeshStandardMaterial({ envMap: originalEnvironment });
    material.envMapIntensity = 0.25;
    const target = new THREE.Mesh(new THREE.BoxGeometry(), material);
    const root = new THREE.Group();
    root.add(target);
    const component = {
        id: 'probe-1',
        properties: {
            resolution: 32,
            near: 0.1,
            far: 10,
            mode: 'manual',
            updateRate: 1,
            intensity: 2,
            materialSlots: [],
            priority: 2
        }
    };
    const runtime = new ReflectionProbeComponentRuntime(
        contextFor(component, root, manager, {
            scene,
            api: {
                getRenderFeatureManager: () => manager,
                withWorldDomPortalsSuspended(callback) {
                    portalSuspensions++;
                    return callback();
                }
            }
        })
    );
    runtime.start();
    assert.equal(material.envMap, runtime.target.texture);
    assert.equal(material.envMapIntensity, 2);
    const cost = manager.getStatus('probe:probe-1').cost;
    assert.equal(cost.drawCalls, 72);
    assert.equal(cost.triangles, 144);
    assert.equal(cost.textureBytes, Math.ceil(32 * 32 * 4 * 6 * (4 / 3)));
    let cubeCaptures = 0;
    runtime.camera.update = () => { cubeCaptures++; };
    assert.equal(runtime.capture(), true);
    assert.equal(cubeCaptures, 1);
    assert.equal(portalSuspensions, 1,
        'offscreen probes do not capture transparent DOM portal proxies');
    runtime.destroy();
    assert.equal(material.envMap, originalEnvironment);
    assert.equal(material.envMapIntensity, 0.25);
    target.geometry.dispose();
    material.dispose();
    originalEnvironment.dispose();
    for (const mesh of sceneMeshes) {
        mesh.geometry.dispose();
        mesh.material.dispose();
    }
    manager.destroy();
});
