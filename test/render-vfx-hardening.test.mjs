import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';

import {
    RenderFeatureManager,
    RenderPresentationManager
} from '../src/modules/core/scene/RenderFeatureManager.js';
import { VFXRuntime } from '../src/modules/core/components/VFXSystem.js';
import {
    LODGroupComponentRuntime,
    MeshRendererComponentRuntime,
    RenderVisibilityComponentRuntime,
    VFXGraphComponentRuntime
} from '../src/modules/core/components/builtins/RenderingFamilyComponents.js';
import {
    MaterialSurfaceComponentRuntime,
    createMaterialSurfaceComponentDefinition
} from '../src/modules/core/components/builtins/MaterialSurfaceComponent.js';

function componentContext(root, manager, component, camera, modules = {}) {
    const scene = {
        camera,
        renderCamera: camera,
        api: {
            getInteractionCamera: () => camera,
            getRenderFeatureManager: () => manager
        }
    };
    return {
        object: { id: 'object-1', mesh: root },
        component,
        target: { kind: 'object', id: 'object-1' },
        grid: { modules: { get: (id) => id === 'core.scene' ? scene : modules[id] || null } },
        getComponent: () => component,
        setStatus() {},
        reportUsage() {}
    };
}

test('failed high-priority render features release budget and retry only after update', () => {
    const manager = new RenderFeatureManager({ limits: { drawCalls: 1 } });
    const calls = [];
    const low = manager.register(Symbol('low'), {
        id: 'low', priority: 1, cost: { drawCalls: 1 },
        apply: (config) => calls.push(`low:${config.revision}`),
        config: { revision: 1 }
    });
    const high = manager.register(Symbol('high'), {
        id: 'high', priority: 10, cost: { drawCalls: 1 },
        apply: () => { throw new Error('compile failed'); }
    });

    assert.equal(high.getStatus().active, false);
    assert.equal(high.getStatus().reason, 'error');
    assert.equal(low.getStatus().active, true);
    assert.equal(manager.getDiagnostics().usage.drawCalls, 1);

    high.update({
        config: { revision: 2 },
        apply: (config) => calls.push(`high:${config.revision}`)
    });
    assert.equal(high.getStatus().active, true);
    assert.equal(low.getStatus().reason, 'budget');
    assert.ok(calls.includes('high:2'));
    manager.destroy();
});

test('visibility occlusion uses bounded physics queries and excludes the host object', () => {
    const manager = new RenderFeatureManager();
    const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 1000);
    camera.position.set(0, 0, 5);
    const material = new THREE.MeshBasicMaterial();
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(), material);
    const root = new THREE.Group();
    root.add(mesh);
    let hits = [{ proxyId: 'wall', metadata: { entityId: 'wall-object' } }];
    let query = null;
    const component = {
        id: 'visibility-occlusion',
        properties: {
            visible: true,
            minDistance: 0,
            maxDistance: 100,
            layerMask: 1,
            frustumCulled: true,
            occlusion: true
        }
    };
    const physics = { api: {
        getObjectProxyIds: (objectId) => [`proxy:${objectId}`],
        segmentCast: (options) => {
            query = options;
            return hits;
        }
    } };
    const runtime = new RenderVisibilityComponentRuntime(
        componentContext(root, manager, component, camera, { 'core.physics': physics })
    );
    runtime.start();
    assert.equal(mesh.visible, false);
    assert.equal(runtime.getEditorState().occluded, true);
    assert.deepEqual(query.excludeProxyIds, ['proxy:object-1']);
    assert.equal(query.maxResults, 8);
    assert.equal(query.triggers, 'exclude');

    hits = [];
    runtime.updateFrame();
    assert.equal(mesh.visible, true);
    assert.equal(runtime.getEditorState().occluded, false);

    runtime.destroy();
    mesh.geometry.dispose();
    material.dispose();
    manager.destroy();
});

test('layered presentation composes Mesh Renderer, LOD, and visibility without destructive restore', () => {
    const manager = new RenderFeatureManager();
    const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 1000);
    camera.position.set(0, 0, 5);
    const root = new THREE.Group();
    const authored = new THREE.MeshStandardMaterial({ color: '#ffffff' });
    const materialSurfaceWrapper = authored.clone();
    materialSurfaceWrapper[Symbol.for('grid.materialSurface.original')] = authored;
    const near = new THREE.Mesh(new THREE.BoxGeometry(), materialSurfaceWrapper);
    near.name = 'near';
    const far = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial());
    far.name = 'far';
    root.add(near, far);

    const meshComponent = {
        id: 'mesh',
        properties: {
            visible: true, tint: '#ff0000', overrideOpacity: true, opacity: 0.5,
            wireframe: true, castShadow: true, receiveShadow: true, layerMask: 2
        }
    };
    const mesh = new MeshRendererComponentRuntime(
        componentContext(root, manager, meshComponent, camera));
    mesh.start();
    assert.equal(near.material, materialSurfaceWrapper, 'Material / Surface keeps ownership of its wrapper');
    assert.equal(authored.color.getHexString(), 'ff0000');
    assert.equal(authored.opacity, 0.5);

    const lodComponent = {
        id: 'lod',
        properties: { levels: [
            { id: 'near', distance: 0, children: ['near'] },
            { id: 'far', distance: 10, children: ['far'] }
        ] }
    };
    const lod = new LODGroupComponentRuntime(componentContext(root, manager, lodComponent, camera));
    lod.start();
    assert.equal(near.visible, true);
    assert.equal(far.visible, false);

    const visibilityComponent = {
        id: 'visibility',
        properties: { visible: true, minDistance: 0, maxDistance: 1, layerMask: 4, frustumCulled: false }
    };
    const visibility = new RenderVisibilityComponentRuntime(
        componentContext(root, manager, visibilityComponent, camera));
    visibility.start();
    assert.equal(near.visible, false);
    assert.equal(far.visible, false);
    assert.equal(near.layers.mask, 4);

    visibility.destroy();
    assert.equal(near.visible, true);
    assert.equal(far.visible, false, 'removing a visibility gate preserves LOD ownership');
    lod.destroy();
    assert.equal(near.visible, true);
    assert.equal(far.visible, true);
    mesh.destroy();
    assert.equal(near.material, materialSurfaceWrapper);
    assert.equal(authored.color.getHexString(), 'ffffff');
    assert.equal(authored.opacity, 1);
    manager.destroy();
    near.geometry.dispose();
    far.geometry.dispose();
    authored.dispose();
    materialSurfaceWrapper.dispose();
    far.material.dispose();
});

test('presentation owner teardown restores surviving layers and exact base state', () => {
    const presentation = new RenderPresentationManager();
    const node = new THREE.Object3D();
    node.visible = true;
    node.layers.mask = 7;
    const lodOwner = Symbol('lod');
    const gateOwner = Symbol('gate');
    presentation.setNode(lodOwner, node, { overrideVisible: false });
    presentation.setNode(gateOwner, node, { visible: true, layerMask: 3 }, { priority: 10 });
    assert.equal(node.visible, false);
    assert.equal(node.layers.mask, 3);
    presentation.clearOwner(lodOwner);
    assert.equal(node.visible, true);
    presentation.clearOwner(gateOwner);
    assert.equal(node.layers.mask, 7);
    presentation.destroy();
});

test('Mesh Renderer teardown preserves a live Material Surface wrapper and authored base', async () => {
    const manager = new RenderFeatureManager();
    const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 1000);
    camera.position.z = 5;
    const root = new THREE.Group();
    const authored = new THREE.MeshStandardMaterial({ color: '#ffffff', opacity: 1 });
    const node = new THREE.Mesh(new THREE.BoxGeometry(), authored);
    root.add(node);
    const object = { id: 'object-1', mesh: root, _syncShadowCasting() {} };
    const surfaceDefinition = createMaterialSurfaceComponentDefinition();
    const surfaceComponent = {
        id: 'surface',
        properties: { ...surfaceDefinition.defaultProperties, opacity: 0.8 }
    };
    const surfaceContext = {
        object,
        component: surfaceComponent,
        getComponent: () => surfaceComponent,
        setStatus() {},
        grid: {
            modules: {
                get: (id) => id === 'core.storage'
                    ? { api: { getUserSettings: async () => ({ allowCustomShaders: false }) } }
                    : null,
                on() {},
                off() {}
            }
        },
        resolveAsset: async () => { throw new Error('unexpected asset request'); },
        releaseAsset() {}
    };
    const surface = new MaterialSurfaceComponentRuntime(surfaceContext);
    await surface.start();
    const wrapper = node.material;
    assert.notEqual(wrapper, authored);

    const meshComponent = {
        id: 'mesh',
        properties: {
            visible: true, tint: '#ff0000', overrideOpacity: true, opacity: 0.5,
            wireframe: false, castShadow: true, receiveShadow: true, layerMask: 1
        }
    };
    const meshContext = componentContext(root, manager, meshComponent, camera);
    meshContext.object = object;
    const mesh = new MeshRendererComponentRuntime(meshContext);
    mesh.start();
    surface.updateFrame(1 / 60);
    assert.equal(node.material, wrapper);
    assert.equal(wrapper.color.getHexString(), 'ff0000');
    assert.equal(wrapper.opacity, 0.4);

    mesh.destroy();
    surface.updateFrame(1 / 60);
    assert.equal(node.material, wrapper);
    assert.equal(wrapper.color.getHexString(), 'ffffff');
    assert.equal(wrapper.opacity, 0.8);
    surface.destroy();
    assert.equal(node.material, authored);
    assert.equal(authored.color.getHexString(), 'ffffff');
    assert.equal(authored.opacity, 1);

    manager.destroy();
    node.geometry.dispose();
    authored.dispose();
});

test('VFX collision queries are capped per fixed step and report deterministic drops', () => {
    let queries = 0;
    const runtime = new VFXRuntime({
        fixedStep: 1 / 60,
        budgets: { particles: 16, spawnPerStep: 16, collisionQueriesPerStep: 2 },
        emitters: [{
            id: 'main', enabled: false, rate: 0, maxParticles: 8, lifetime: 1,
            modules: [{ type: 'collision', parameters: { radius: 0.1 } }]
        }]
    }, {
        limits: { maxCollisionQueriesPerStep: 2 },
        collision: () => { queries++; return null; }
    });
    runtime.burst('main', 8);
    runtime.update(1 / 60);
    assert.equal(queries, 2);
    assert.equal(runtime.getDiagnostics().collisionQueries, 2);
    assert.equal(runtime.getDiagnostics().droppedCollisionQueries, 6);
    assert.equal(runtime.getDiagnostics().emitters[0].stats.droppedCollisionQueries, 6);
    runtime.destroy();
});

test('authored VFX renderer modes create and update distinct bounded Three.js outputs', () => {
    const manager = new RenderFeatureManager();
    const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 1000);
    camera.position.z = 5;
    const root = new THREE.Group();
    const component = {
        id: 'vfx',
        properties: {
            asset: {
                fixedStep: 1 / 60,
                budgets: { particles: 10, ribbonSegments: 8 },
                emitters: [
                    { id: 'sprite', enabled: false, rate: 0, maxParticles: 2, renderer: { type: 'sprite' } },
                    { id: 'mesh', enabled: false, rate: 0, maxParticles: 2, renderer: { type: 'mesh', mesh: { primitive: 'box' } } },
                    { id: 'ribbon', enabled: false, rate: 0, maxParticles: 2, renderer: { type: 'ribbon', segments: 8 } },
                    { id: 'light', enabled: false, rate: 0, maxParticles: 2, renderer: { type: 'light' } },
                    { id: 'decal', enabled: false, rate: 0, maxParticles: 2, renderer: { type: 'decal' } }
                ]
            },
            pointSize: 0.1,
            collision: false
        }
    };
    const runtime = new VFXGraphComponentRuntime(componentContext(root, manager, component, camera));
    runtime.start();

    assert.equal(runtime.rendererOutputs.get('sprite').root.isPoints, true);
    assert.equal(runtime.rendererOutputs.get('mesh').root.isInstancedMesh, true);
    assert.equal(runtime.rendererOutputs.get('ribbon').root.isLineSegments, true);
    assert.equal(runtime.rendererOutputs.get('light').root.children[0].isPointLight, true);
    assert.equal(runtime.rendererOutputs.get('decal').root.children[0].isMesh, true);

    for (const emitterId of runtime.rendererOutputs.keys()) runtime.burst({ emitterId, count: 1 });
    runtime.updateFrame(1 / 30);
    assert.equal(runtime.rendererOutputs.get('sprite').root.geometry.drawRange.count, 1);
    assert.equal(runtime.rendererOutputs.get('mesh').root.count, 1);
    assert.ok(runtime.rendererOutputs.get('ribbon').root.geometry.drawRange.count >= 2);
    assert.equal(runtime.rendererOutputs.get('light').root.children[0].visible, true);
    assert.equal(runtime.rendererOutputs.get('decal').root.children[0].visible, true);

    runtime.destroy();
    assert.equal(root.children.length, 0);
    manager.destroy();
});

function vfxComponent(id, emitters, budgets = null) {
    return {
        id,
        properties: {
            asset: { emitters, ...(budgets ? { budgets } : {}) },
            pointSize: 0.1,
            collision: false
        }
    };
}

test('VFX reserves the particle capacity it allocates, not the authored ceiling', () => {
    const manager = new RenderFeatureManager();
    const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 1000);
    const emitters = [
        { id: 'sprite', enabled: false, rate: 0, maxParticles: 64, renderer: { type: 'sprite' } },
        { id: 'mesh', enabled: false, rate: 0, maxParticles: 32, renderer: { type: 'mesh' } }
    ];

    const allocated = new VFXGraphComponentRuntime(componentContext(
        new THREE.Group(), manager, vfxComponent('vfx-allocated', emitters), camera));
    allocated.start();
    // The authored ceiling defaults to 4096; the outputs only hold 64 + 32.
    assert.equal(allocated.feature.getStatus().cost.particles, 96);
    assert.equal(allocated.feature.getStatus().active, true);

    const capped = new VFXGraphComponentRuntime(componentContext(
        new THREE.Group(), manager, vfxComponent('vfx-capped', emitters, { particles: 40 }), camera));
    capped.start();
    // A tighter authored budget still clamps: the runtime caps live particles
    // across the whole effect, so the reservation cannot exceed it either.
    assert.equal(capped.feature.getStatus().cost.particles, 40);

    allocated.destroy();
    capped.destroy();
    manager.destroy();
});

test('budget-refused VFX effects resume once another effect releases capacity', () => {
    const manager = new RenderFeatureManager({ limits: { particles: 512 } });
    const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 1000);
    const emitters = [{
        id: 'sprite', enabled: false, rate: 0, maxParticles: 256, renderer: { type: 'sprite' }
    }];
    const runtimes = ['vfx-a', 'vfx-b', 'vfx-c'].map((id) => {
        const runtime = new VFXGraphComponentRuntime(componentContext(
            new THREE.Group(), manager, vfxComponent(id, emitters), camera));
        runtime.start();
        return runtime;
    });
    const [first, , refused] = runtimes;

    assert.deepEqual(runtimes.map((runtime) => runtime.feature.getStatus().reason),
        ['active', 'active', 'budget']);
    assert.equal(refused.rendererOutputs.get('sprite').root.visible, false);
    assert.equal(refused.rendererOutputs.get('sprite').visibleByBudget, false);
    assert.equal(manager.getDiagnostics().usage.particles, 512);

    first.destroy();

    assert.equal(refused.feature.getStatus().active, true);
    assert.equal(refused.feature.getStatus().reason, 'active');
    assert.equal(refused.rendererOutputs.get('sprite').root.visible, true);
    assert.equal(refused.rendererOutputs.get('sprite').visibleByBudget, true);

    for (const runtime of runtimes.slice(1)) runtime.destroy();
    manager.destroy();
});

test('overlaid VFX stays live without emitting inactive-layer component messages', () => {
    const manager = new RenderFeatureManager();
    const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 1000);
    const root = new THREE.Group();
    const component = {
        id: 'overlay-vfx',
        properties: {
            asset: {
                emitters: [{
                    id: 'sprite',
                    enabled: false,
                    rate: 0,
                    maxParticles: 1,
                    renderer: { type: 'sprite' }
                }]
            },
            pointSize: 0.1,
            collision: false
        }
    };
    let hostActive = false;
    const messages = [];
    const context = componentContext(root, manager, component, camera);
    context.isHostActive = () => hostActive;
    context.manager = {
        emitMessage(target, name, payload, source) {
            messages.push({ target, name, payload, source });
            return true;
        }
    };
    const runtime = new VFXGraphComponentRuntime(context);
    runtime.start();

    runtime.runtime.onEvent({ type: 'death', emitterId: 'sprite' });
    assert.deepEqual(messages, []);
    assert.ok(runtime.rendererOutputs.get('sprite'),
        'the overlaid presentation runtime remains mounted');

    hostActive = true;
    runtime.runtime.onEvent({ type: 'death', emitterId: 'sprite' });
    assert.deepEqual(messages.map(({ name }) => name), ['vfx-death']);

    runtime.destroy();
    manager.destroy();
});
