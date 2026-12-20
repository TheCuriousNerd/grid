// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import {
    registerRendererTextureSource,
    RendererLocalTextureCache,
    UnsupportedRendererTextureError
} from '../src/modules/core/scene/RendererLocalTextures.js';
import { ProceduralSkyGenerator } from '../src/modules/core/components/builtins/proceduralSkyGpu.js';
import { skyConfiguration } from '../src/modules/core/components/builtins/proceduralSky.js';
import { ReflectionProbeComponentRuntime } from '../src/modules/core/components/builtins/RenderingFamilyComponents.js';
import { RenderFeatureManager } from '../src/modules/core/scene/RenderFeatureManager.js';

function renderer() {
    return {
        coordinateSystem: THREE.WebGLCoordinateSystem,
        xr: { enabled: true }, autoClear: false,
        target: { name: 'original-target' }, face: 2, mip: 1,
        viewport: new THREE.Vector4(4, 5, 80, 90),
        scissor: new THREE.Vector4(6, 7, 30, 40), scissorTest: true,
        clearColor: new THREE.Color('#345678'), clearAlpha: 0.25,
        targets: [], renders: [],
        initRenderTarget(target) { this.targets.push(target); },
        getRenderTarget() { return this.target; },
        getActiveCubeFace() { return this.face; },
        getActiveMipmapLevel() { return this.mip; },
        setRenderTarget(target, face = 0, mip = 0) { this.target = target; this.face = face; this.mip = mip; },
        getViewport(value) { return value.copy(this.viewport); },
        setViewport(value) { this.viewport.copy(value); },
        getScissor(value) { return value.copy(this.scissor); },
        setScissor(value) { this.scissor.copy(value); },
        getScissorTest() { return this.scissorTest; },
        setScissorTest(value) { this.scissorTest = value; },
        getClearColor(value) { return value.copy(this.clearColor); },
        getClearAlpha() { return this.clearAlpha; },
        setClearColor(value, alpha) { this.clearColor.set(value); this.clearAlpha = alpha; },
        render(scene, camera) {
            this.renders.push({
                scene, camera, target: this.target,
                environment: scene.environment,
                brightness: scene.children[0]?.material?.uniforms?.brightness?.value,
                gradient: scene.children[0]?.material?.uniforms?.skyGradientColors?.value.map(color => color.toArray()),
                positions: scene.children[0]?.material?.uniforms?.skyGradientPositions?.value.slice()
            });
            this.onRender?.(scene, camera);
        }
    };
}

function probeFixture(scene, primary) {
    const manager = new RenderFeatureManager();
    const material = new THREE.MeshStandardMaterial({ metalness: 1, roughness: 0.1 });
    const root = new THREE.Group();
    root.position.set(1, 2, 3);
    root.add(new THREE.Mesh(new THREE.SphereGeometry(1), material));
    scene.add(root);
    const component = { id: 'probe-test', properties: {
        mode: 'manual', resolution: 32, near: 0.1, far: 50,
        intensity: 2, materialSlots: [], priority: 1
    } };
    const sceneModule = { scene, renderer: primary, api: { getRenderFeatureManager: () => manager } };
    const runtime = new ReflectionProbeComponentRuntime({
        component, object: { id: 'object-test', mesh: root },
        getComponent: () => component, setStatus() {},
        grid: { modules: { get: (id) => id === 'core.scene' ? sceneModule : null } }
    });
    runtime.start();
    root.updateMatrixWorld(true);
    runtime.capture();
    return { manager, material, root, runtime };
}

test('procedural panorama, environment, material maps and sampler uniforms receive renderer-owned targets', () => {
    const primary = renderer(), output = renderer(), otherOutput = renderer();
    const sky = new ProceduralSkyGenerator();
    sky.render(primary, skyConfiguration({}, { x: 0, y: -1, z: 0 }), 0);
    const scene = new THREE.Scene();
    scene.environment = sky.environmentTarget.texture;
    scene.background = sky.target.texture;
    const map = new THREE.MeshBasicMaterial({ map: sky.target.texture });
    const shader = new THREE.ShaderMaterial({ uniforms: {
        tEquirect: { value: sky.target.texture }, nested: { value: { images: [sky.environmentTarget.texture] } }
    } });
    scene.add(new THREE.Mesh(new THREE.PlaneGeometry(1), [map, shader]));
    const cache = new RendererLocalTextureCache(output);
    const second = new RendererLocalTextureCache(otherOutput);
    let localEnvironment, localPanorama;
    cache.render(scene, () => {
        localEnvironment = scene.environment; localPanorama = scene.background;
        assert.notEqual(localEnvironment, sky.environmentTarget.texture);
        assert.notEqual(localPanorama, sky.target.texture);
        assert.equal(map.map, localPanorama);
        assert.equal(shader.uniforms.tEquirect.value, localPanorama);
        assert.equal(shader.uniforms.nested.value.images[0], localEnvironment);
        assert.equal(localEnvironment.type, THREE.HalfFloatType);
        assert.equal(localEnvironment.colorSpace, THREE.LinearSRGBColorSpace);
        assert.equal(localEnvironment.mapping, THREE.EquirectangularReflectionMapping);
        assert.ok(localEnvironment.pmremVersion > 0, 'the local PMREM cache must see generated pixels');
        assert.equal(output.renders.length, 2);
    });
    assert.equal(scene.environment, sky.environmentTarget.texture);
    assert.equal(scene.background, sky.target.texture);
    assert.equal(map.map, sky.target.texture);
    assert.equal(shader.uniforms.tEquirect.value, sky.target.texture);
    assert.equal(shader.uniforms.nested.value.images[0], sky.environmentTarget.texture);
    second.render(scene, () => {
        assert.notEqual(scene.environment, localEnvironment, 'each output has its own GL target');
        assert.notEqual(scene.background, localPanorama);
    });
    cache.render(scene, () => {});
    assert.equal(output.renders.length, 2, 'unchanged captures do not regenerate GPU maps');
    cache.destroy(); second.destroy(); sky.dispose();
    scene.children[0].geometry.dispose(); map.dispose(); shader.dispose();
});

test('sparse sky environment copies use captured uniform values rather than newer live values', () => {
    const primary = renderer(), output = renderer();
    const sky = new ProceduralSkyGenerator();
    const first = skyConfiguration({ skyColorMode: 'gradient', skyGradient: [{ t: 0.2, color: '#ff0000' }] }, { x: 0, y: -1, z: 0 });
    first.brightness = 1;
    sky.render(primary, first, 0);
    const second = skyConfiguration({ skyColorMode: 'gradient', skyGradient: [{ t: 0.8, color: '#00ff00' }] }, { x: 0, y: -1, z: 0 });
    second.brightness = 3;
    sky.render(primary, second, 0.1);
    assert.equal(sky.environmentRevision, 1);
    const originalBrightness = sky.material.uniforms.brightness.value;
    const originalColors = sky.material.uniforms.skyGradientColors.value;
    const originalPositions = sky.material.uniforms.skyGradientPositions.value;
    const originalSun = sky.material.uniforms.sun.value;
    const scene = new THREE.Scene(); scene.environment = sky.environmentTarget.texture;
    const cache = new RendererLocalTextureCache(output);
    cache.render(scene, () => {});
    assert.equal(output.renders[0].brightness, 1);
    assert.deepEqual(output.renders[0].gradient[0], [1, 0, 0, 1]);
    assert.ok(Math.abs(output.renders[0].positions[0] - 0.2) < 1e-6);
    assert.equal(sky.material.uniforms.brightness.value, originalBrightness);
    assert.equal(sky.material.uniforms.skyGradientColors.value, originalColors);
    assert.equal(sky.material.uniforms.skyGradientPositions.value, originalPositions);
    assert.equal(sky.material.uniforms.sun.value, originalSun);
    assert.deepEqual(originalColors[0].toArray(), [0, 1, 0, 1]);
    sky.render(primary, second, 1.1);
    cache.render(scene, () => {});
    assert.equal(output.renders.length, 2);
    assert.equal(output.renders[1].brightness, 3);
    assert.deepEqual(output.renders[1].gradient[0], [0, 1, 0, 1]);
    cache.destroy(); sky.dispose();
});

test('environment generation precedes probe recapture, which uses local texture bindings and excludes its host', () => {
    const primary = renderer(), output = renderer();
    const sky = new ProceduralSkyGenerator();
    sky.render(primary, skyConfiguration({}, { x: 0, y: -1, z: 0 }), 0);
    const scene = new THREE.Scene(); scene.environment = sky.environmentTarget.texture;
    const { runtime, root, material, manager } = probeFixture(scene, primary);
    const originalProbe = runtime.target.texture;
    const originalEnvironment = scene.environment;
    const revision = originalProbe.pmremVersion;
    const cache = new RendererLocalTextureCache(output);
    output.onRender = (capturedScene, camera) => {
        if (!camera.parent?.type || camera.parent.type !== 'CubeCamera') return;
        assert.equal(capturedScene, scene);
        assert.equal(root.visible, false);
        assert.notEqual(capturedScene.environment, originalEnvironment);
        assert.notEqual(material.envMap, originalProbe);
        assert.equal(camera.layers.isEnabled(30), false);
        assert.deepEqual(camera.parent.position.toArray(), [1, 2, 3]);
    };
    cache.render(scene, () => {
        assert.notEqual(material.envMap, originalProbe);
        assert.equal(output.renders.length, 7, 'one environment view, then all six cube faces');
        assert.equal(output.renders[0].camera, sky.camera);
        assert.equal(material.envMapIntensity, 2);
    }, { excludedLayers: [30] });
    assert.equal(material.envMap, originalProbe);
    assert.equal(scene.environment, originalEnvironment);
    assert.equal(root.visible, true);
    assert.equal(originalProbe.pmremVersion, revision, 'output capture never changes the main PMREM version');
    cache.render(scene, () => {});
    assert.equal(output.renders.length, 7);
    runtime.capture();
    cache.render(scene, () => {});
    assert.equal(output.renders.length, 13, 'only the newly captured probe regenerates');
    cache.destroy(); runtime.destroy(); sky.dispose(); manager.destroy();
    root.children[0].geometry.dispose(); material.dispose();
});

test('capture failure restores GPU target, XR, clear alpha, host visibility, uniform references and main bindings', () => {
    const primary = renderer(), output = renderer();
    const sky = new ProceduralSkyGenerator();
    sky.render(primary, skyConfiguration({}, { x: 0, y: -1, z: 0 }), 0);
    const scene = new THREE.Scene(); scene.environment = sky.environmentTarget.texture;
    const { runtime, root, material, manager } = probeFixture(scene, primary);
    const environment = scene.environment, probe = material.envMap;
    const state = {
        target: output.target, face: output.face, mip: output.mip,
        viewport: output.viewport.clone(), scissor: output.scissor.clone(),
        color: output.clearColor.clone(), alpha: output.clearAlpha
    };
    const cache = new RendererLocalTextureCache(output);
    output.onRender = (_scene, camera) => {
        if (camera.parent?.type !== 'CubeCamera') return;
        output.setClearColor('#000000', 1);
        output.viewport.set(0, 0, 32, 32);
        output.scissor.set(0, 0, 32, 32); output.scissorTest = false;
        throw new Error('capture failed');
    };
    assert.throws(() => cache.render(scene, () => assert.fail('final frame must not render')), /capture failed/);
    assert.equal(scene.environment, environment);
    assert.equal(material.envMap, probe);
    assert.equal(root.visible, true);
    assert.equal(output.target, state.target);
    assert.equal(output.face, state.face); assert.equal(output.mip, state.mip);
    assert.deepEqual(output.viewport.toArray(), state.viewport.toArray());
    assert.deepEqual(output.scissor.toArray(), state.scissor.toArray());
    assert.equal(output.scissorTest, true);
    assert.equal(output.xr.enabled, true); assert.equal(output.autoClear, false);
    assert.equal(output.clearColor.getHex(), state.color.getHex());
    assert.equal(output.clearAlpha, state.alpha);
    const outputProbe = output.targets.find(target => target.isWebGLCubeRenderTarget);
    assert.equal(outputProbe.texture.generateMipmaps, true);
    output.onRender = null;
    cache.render(scene, () => {});
    cache.destroy(); runtime.destroy(); sky.dispose(); manager.destroy();
    root.children[0].geometry.dispose(); material.dispose();
});

test('unknown GPU targets fail explicitly and roll back all prior substitutions; CPU textures remain shareable', () => {
    const sourceTarget = new THREE.WebGLRenderTarget(16, 8);
    const localTarget = new THREE.WebGLRenderTarget(16, 8);
    const unknown = new THREE.WebGLCubeRenderTarget(16);
    let updates = 0;
    const unregister = registerRendererTextureSource(sourceTarget.texture, {
        getRevision: () => 1,
        create: () => ({ texture: localTarget.texture, update: () => { updates++; }, dispose: () => localTarget.dispose() })
    });
    const scene = new THREE.Scene(); scene.environment = sourceTarget.texture;
    const material = new THREE.MeshStandardMaterial({ envMap: unknown.texture });
    const mesh = new THREE.Mesh(new THREE.SphereGeometry(1), material); scene.add(mesh);
    const cache = new RendererLocalTextureCache(renderer());
    assert.throws(() => cache.render(scene, () => assert.fail()), UnsupportedRendererTextureError);
    assert.equal(scene.environment, sourceTarget.texture);
    assert.equal(material.envMap, unknown.texture);
    assert.equal(updates, 0, 'all bindings validate before any capture');
    const cpu = new THREE.DataTexture(new Uint8Array([255, 128, 0, 255]), 1, 1);
    material.envMap = cpu;
    cache.render(scene, () => assert.equal(material.envMap, cpu));
    assert.equal(updates, 1);
    cache.destroy(); unregister(); sourceTarget.dispose(); unknown.dispose(); cpu.dispose();
    mesh.geometry.dispose(); material.dispose();
});

test('producer teardown, replacement, no-longer-used maps and output shutdown release only local resources once', () => {
    const primary = renderer(), output = renderer();
    const sky = new ProceduralSkyGenerator();
    sky.render(primary, skyConfiguration({}, { x: 0, y: -1, z: 0 }), 0);
    const scene = new THREE.Scene(); scene.environment = sky.environmentTarget.texture;
    const cache = new RendererLocalTextureCache(output);
    cache.render(scene, () => {});
    const first = output.targets[0];
    let localTargetDisposals = 0, localTextureDisposals = 0, primaryDisposals = 0;
    first.addEventListener('dispose', () => localTargetDisposals++);
    first.texture.addEventListener('dispose', () => localTextureDisposals++);
    sky.environmentTarget.addEventListener('dispose', () => primaryDisposals++);
    scene.environment = null;
    cache.render(scene, () => {});
    assert.equal(localTargetDisposals, 1); assert.equal(localTextureDisposals, 1);
    assert.equal(primaryDisposals, 0);
    scene.environment = sky.environmentTarget.texture;
    cache.render(scene, () => {});
    assert.notEqual(output.targets[1], first);
    let replacementDisposals = 0;
    output.targets[1].addEventListener('dispose', () => replacementDisposals++);
    sky.dispose();
    assert.equal(replacementDisposals, 1);
    assert.equal(cache.entries.size, 0);
    assert.equal(primaryDisposals, 1);
    cache.destroy(); sky.dispose();
    assert.equal(localTargetDisposals, 1); assert.equal(localTextureDisposals, 1);
    assert.equal(replacementDisposals, 1); assert.equal(primaryDisposals, 1);
});

test('a replaced texture recipe invalidates an existing output allocation without resurrecting the old recipe', () => {
    const texture = new THREE.WebGLRenderTarget(4, 4).texture;
    const scene = new THREE.Scene(); scene.environment = texture;
    const cache = new RendererLocalTextureCache(renderer());
    const made = [];
    function recipe() {
        const target = new THREE.WebGLRenderTarget(4, 4);
        const record = { texture: target.texture, updates: 0, disposals: 0,
            update() { this.updates++; }, dispose() { this.disposals++; target.dispose(); } };
        made.push(record); return record;
    }
    const first = registerRendererTextureSource(texture, { getRevision: () => 1, create: recipe });
    cache.render(scene, () => {});
    const replacement = registerRendererTextureSource(texture, { getRevision: () => 1, create: recipe });
    assert.equal(made[0].disposals, 1);
    first();
    cache.render(scene, () => {});
    assert.equal(made.length, 2);
    assert.equal(made[1].updates, 1);
    cache.destroy(); replacement();
    assert.equal(made[1].disposals, 1);
    texture.dispose();
});
