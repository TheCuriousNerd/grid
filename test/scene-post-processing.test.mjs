// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';

import CoreScene, {
    ensureGaussianSplatRenderer
} from '../src/modules/core/scene/index.js';
import {
    buildCameraEffectFragmentShader,
    normalizeCameraEffectConfig,
    PostProcessInputManager,
    PostProcessManager,
    ResolutionScaledShaderPass
} from '../src/modules/core/scene/PostProcessManager.js';
import { PLACED_WINDOW_PUNCH_LAYER } from '../src/modules/core/ui/WindowManager.js';

class FakeComposer {
    static instances = [];

    constructor(renderer) {
        this.renderer = renderer;
        this.passes = [];
        this.renderCalls = [];
        this.disposed = false;
        this.readBuffer = { texture: { name: 'read' } };
        this.writeBuffer = { texture: { name: 'write' } };
        FakeComposer.instances.push(this);
    }

    addPass(pass) { this.passes.push(pass); }
    setPixelRatio(value) { this.pixelRatio = value; }
    setSize(width, height) { this.size = { width, height }; }

    render(deltaTime) {
        this.renderCalls.push(deltaTime);
        if (this.throwOnRender) throw new Error('composer render failed');
        if (this.reportSceneShaderError) {
            const gl = {
                getProgramInfoLog: () => 'scene material link failed',
                getShaderInfoLog: () => ''
            };
            this.renderer.debug?.onShaderError?.(gl, {}, {}, {});
        }
    }

    dispose() { this.disposed = true; }
}

class FakeRenderPass {
    constructor(scene, camera) {
        this.scene = scene;
        this.camera = camera;
    }

    dispose() { this.disposed = true; }
}

class FakeShaderPass {
    constructor(shader) {
        this.shader = shader;
        this.uniforms = Object.fromEntries(Object.entries(shader.uniforms).map(([key, uniform]) => [
            key,
            { value: uniform.value?.clone?.() || uniform.value }
        ]));
    }

    render(renderer) {
        this.renderCalls = (this.renderCalls || 0) + 1;
        if (this.reportShaderError) {
            const gl = {
                getProgramInfoLog: () => 'camera effect link failed',
                getShaderInfoLog: () => ''
            };
            renderer.debug?.onShaderError?.(gl, {}, {}, {});
        }
    }

    dispose() { this.disposed = true; }
}

class FakeOutputPass {
    dispose() { this.disposed = true; }
}

function createHarness(options = {}) {
    FakeComposer.instances.length = 0;
    const renderer = {
        directRenders: 0,
        resetTargets: 0,
        debug: { onShaderError: null },
        render(scene, camera) {
            this.directRenders++;
            this.lastScene = scene;
            this.lastCamera = camera;
        },
        setRenderTarget(target) {
            if (target === null) this.resetTargets++;
            this.renderTarget = target;
        },
        getRenderTarget() {
            return this.renderTarget || null;
        }
    };
    const scene = { name: 'scene' };
    const camera = { near: 0.25, far: 500 };
    const manager = new PostProcessManager(renderer, scene, camera, {
        width: 800,
        height: 450,
        pixelRatio: 2,
        ...options,
        classes: {
            EffectComposer: FakeComposer,
            RenderPass: FakeRenderPass,
            ShaderPass: FakeShaderPass,
            OutputPass: FakeOutputPass
        }
    });
    return { manager, renderer, scene, camera };
}

test('camera effect normalization and shader wrapper expose the bounded fragment contract', () => {
    assert.deepEqual(normalizeCameraEffectConfig({
        preset: 'vignette',
        intensity: 3
    }), {
        preset: 'vignette',
        intensity: 1,
        fragmentBody: '',
        active: true
    });
    assert.equal(normalizeCameraEffectConfig({ preset: 'none' }).active, false);
    assert.throws(
        () => normalizeCameraEffectConfig({ preset: 'custom', fragmentBody: '' }),
        /requires fragment statements/
    );
    assert.throws(
        () => normalizeCameraEffectConfig({
            preset: 'custom',
            fragmentBody: 'for (int i = 0; i < 4; i++) { color.rgb *= 0.9; }'
        }),
        /cannot contain loops/
    );
    for (const [fragmentBody, message] of [
        ['return;', /cannot return/],
        ['discard;', /cannot discard/],
        ['gl_FragColor = color;', /framebuffer output/],
        ['gl_FragDepth = 0.5;', /framebuffer output/],
        ['gl_FragDepthEXT = 0.5;', /framebuffer output/],
        ['gl_FragData[0] = color;', /framebuffer output/],
        ['gl_SampleMask[0] = 0;', /framebuffer output/],
        ['imageStore(target, ivec2(0), color);', /framebuffer output/],
        ['} gl_FragColor = color; {', /framebuffer output/],
        ['} color.rgb *= 0.5;', /cannot close/],
        ['if (color.r > 0.5) { color.r *= 0.5;', /balanced braces/]
    ]) {
        assert.throws(
            () => normalizeCameraEffectConfig({ preset: 'custom', fragmentBody }),
            message
        );
    }
    const lineSplicedReturn = ['ret', String.fromCharCode(92), '\n', 'urn;'].join('');
    assert.throws(
        () => normalizeCameraEffectConfig({
            preset: 'custom',
            fragmentBody: lineSplicedReturn
        }),
        /cannot return/
    );

    const shader = buildCameraEffectFragmentShader({
        preset: 'custom',
        intensity: 0.5,
        fragmentBody: `
            color.rgb = 1.0 - color.rgb;
            originalColor.a = 1.0;
            uv = vec2(0.0);
        `
    });
    assert.match(shader, /uniform sampler2D tDiffuse/);
    assert.match(shader, /uniform vec2 uResolution/);
    assert.match(shader, /color\.rgb = 1\.0 - color\.rgb/);
    assert.match(shader, /gl_FragColor = mix\(/);
    assert.match(shader,
        /gl_FragColor\.a = texture2D\(\s*tDiffuse,\s*clamp\(vUv,[\s\S]*?\)\s*\)\.a/,
        'coverage is resampled from the original UV after authored GLSL runs');
    assert.ok(shader.lastIndexOf('gl_FragColor.a = texture2D(')
        > shader.indexOf('originalColor.a = 1.0;'),
        'an authored mutation cannot replace the final placed-DOM coverage');
    assert.match(shader, /texture2D\(tDiffuse, clamp\(vUv/);

    assert.doesNotThrow(() => normalizeCameraEffectConfig({
        preset: 'custom',
        fragmentBody: '// for and while are harmless in comments\ncolor.rgb *= 0.5;'
    }));
});

test('inactive camera effects retain the zero-overhead direct renderer path', () => {
    const { manager, renderer, scene, camera } = createHarness();

    assert.equal(FakeComposer.instances.length, 0);
    assert.equal(manager.render(1 / 60), false);
    assert.equal(renderer.directRenders, 1);
    assert.equal(renderer.lastScene, scene);
    assert.equal(renderer.lastCamera, camera);
    assert.equal(FakeComposer.instances.length, 0);

    const owner = Symbol('none');
    assert.equal(manager.apply(owner, { preset: 'none', intensity: 1 }), true);
    assert.equal(FakeComposer.instances.length, 0);
    assert.equal(manager.render(1 / 60), false);
    assert.equal(renderer.directRenders, 2);
});

test('active effects use RenderPass, ShaderPass, and OutputPass with live uniforms and resize', () => {
    const { manager, renderer } = createHarness();
    const owner = Symbol('space effect');
    const statuses = [];

    assert.equal(manager.apply(owner, {
        preset: 'sepia',
        intensity: 0.6
    }, {
        onStatus: (state, message) => statuses.push({ state, message })
    }), true);
    assert.equal(FakeComposer.instances.length, 1);
    const composer = FakeComposer.instances[0];
    assert.equal(composer.passes.length, 3);
    assert.ok(composer.passes[0] instanceof FakeRenderPass);
    assert.ok(composer.passes[1] instanceof FakeShaderPass);
    assert.ok(composer.passes[2] instanceof FakeOutputPass);

    assert.equal(manager.render(0.25), true);
    assert.equal(renderer.directRenders, 0);
    assert.deepEqual(composer.renderCalls, [0.25]);
    assert.equal(manager.effectPass.uniforms.uTime.value, 0.25);
    assert.equal(manager.effectPass.uniforms.uDeltaTime.value, 0.25);
    assert.equal(manager.effectPass.uniforms.uFrame.value, 1);
    assert.deepEqual(manager.effectPass.uniforms.uResolution.value.toArray(), [1600, 900]);
    assert.equal(manager.effectPass.uniforms.uCameraNear.value, 0.25);
    assert.equal(manager.effectPass.uniforms.uCameraFar.value, 500);
    assert.equal(manager.effectPass.uniforms.uIntensity.value, 0.6);

    manager.setSize(640, 360, 1.5);
    assert.deepEqual(composer.size, { width: 640, height: 360 });
    assert.equal(composer.pixelRatio, 1.5);
    assert.deepEqual(manager.effectPass.uniforms.uResolution.value.toArray(), [960, 540]);
    assert.deepEqual(statuses.at(-1), { state: 'ready', message: '' });
});

test('camera effects advance locally while the shared presentation clock is unavailable', () => {
    let sharedTime = null;
    const { manager } = createHarness({
        getSharedTimeSeconds: () => sharedTime
    });
    assert.equal(manager.apply(Symbol('shared clock fallback'), {
        preset: 'scanlines',
        intensity: 1
    }), true);

    assert.equal(manager.render(0.25), true);
    assert.equal(manager.effectPass.uniforms.uTime.value, 0.25);
    assert.equal(manager.effectPass.uniforms.uFrame.value, 1);

    sharedTime = undefined;
    assert.equal(manager.render(0.5), true);
    assert.equal(manager.effectPass.uniforms.uTime.value, 0.75);
    assert.equal(manager.effectPass.uniforms.uFrame.value, 2);

    sharedTime = 0;
    assert.equal(manager.render(0.1), true);
    assert.equal(manager.effectPass.uniforms.uTime.value, 0);
    assert.equal(manager.effectPass.uniforms.uFrame.value, 0);

    sharedTime = 12;
    assert.equal(manager.render(0.1), true);
    assert.equal(manager.effectPass.uniforms.uTime.value, 12);
    assert.equal(manager.effectPass.uniforms.uFrame.value, 720);

    sharedTime = null;
    assert.equal(manager.render(0.25), true);
    assert.equal(manager.effectPass.uniforms.uTime.value, 12.25);
    assert.equal(manager.effectPass.uniforms.uFrame.value, 721);
});

test('owner tokens protect replacements from stale reset and local opt-out is live', () => {
    const { manager, renderer } = createHarness();
    const oldOwner = Symbol('old');
    const newOwner = Symbol('new');

    assert.equal(manager.apply(oldOwner, { preset: 'vignette', intensity: 0.5 }), true);
    const oldComposer = manager.composer;
    assert.equal(manager.apply(newOwner, { preset: 'grayscale', intensity: 1 }), true);
    assert.equal(oldComposer.disposed, true);
    assert.equal(manager.reset(oldOwner), false);
    assert.equal(manager.getStatus().active, true);

    assert.equal(manager.setEnabled(false), false);
    assert.equal(manager.getStatus().active, false);
    assert.equal(manager.render(0.1), false);
    assert.equal(renderer.directRenders, 1);

    assert.equal(manager.setEnabled(true), true);
    assert.equal(FakeComposer.instances.length, 3);
    assert.equal(manager.getStatus().active, true);
    assert.equal(manager.reset(newOwner), true);
    assert.equal(manager.getStatus().active, false);
});

test('custom camera GLSL is preserved but locally blocked until explicit consent', () => {
    const { manager, renderer } = createHarness();
    const statuses = [];
    const owner = Symbol('custom');
    assert.equal(manager.apply(owner, {
        preset: 'custom',
        intensity: 0.8,
        fragmentBody: 'color.rgb = vec3(1.0) - color.rgb;'
    }, {
        onStatus: (state, message) => statuses.push({ state, message })
    }), true);

    assert.equal(FakeComposer.instances.length, 0, 'default-off consent allocates no pipeline');
    assert.equal(manager.getStatus().preset, 'custom', 'authored source remains selected');
    assert.equal(manager.getStatus().blocked, true);
    assert.equal(manager.getStatus().customShadersAllowed, false);
    assert.match(manager.getStatus().warning, /custom camera shader is blocked/i);
    assert.equal(statuses.at(-1).state, 'warning');
    assert.equal(manager.render(0.1), false);
    assert.equal(renderer.directRenders, 1);

    assert.equal(manager.setAllowCustomShaders(true), true);
    assert.equal(FakeComposer.instances.length, 1);
    assert.equal(manager.getStatus().active, true);
    assert.deepEqual(statuses.at(-1), { state: 'ready', message: '' });

    const composer = manager.composer;
    assert.equal(manager.setAllowCustomShaders(false), false);
    assert.equal(composer.disposed, true);
    assert.equal(manager.getStatus().blocked, true);
    assert.equal(manager.getStatus().preset, 'custom');
    assert.equal(statuses.at(-1).state, 'warning');
});

test('render and shader compilation failures dispose the pipeline and redraw directly', () => {
    const { manager, renderer } = createHarness({ allowCustomShaders: true });
    const statuses = [];
    assert.equal(manager.apply(Symbol('broken'), {
        preset: 'custom',
        intensity: 1,
        fragmentBody: 'color.rgb = vec3(1.0);'
    }, {
        onStatus: (state, message) => statuses.push({ state, message })
    }), true);

    const composer = manager.composer;
    manager.effectPass.reportShaderError = true;
    assert.equal(manager.render(1 / 60), false);
    assert.equal(composer.disposed, true);
    assert.equal(renderer.resetTargets, 1);
    assert.equal(renderer.directRenders, 1);
    assert.match(manager.getStatus().error, /camera effect link failed/);
    assert.equal(statuses.at(-1).state, 'error');

    // Once failed, later frames remain on the cheap direct path until the
    // component changes or the user explicitly retries by toggling the setting.
    assert.equal(manager.render(1 / 60), false);
    assert.equal(renderer.directRenders, 2);
});

test('scene material shader errors are not attributed to a valid camera effect', () => {
    const { manager, renderer } = createHarness();
    let sceneDiagnostics = 0;
    renderer.debug.onShaderError = () => { sceneDiagnostics++; };
    assert.equal(manager.apply(Symbol('valid effect'), {
        preset: 'sepia',
        intensity: 1
    }), true);
    const composer = manager.composer;
    composer.reportSceneShaderError = true;

    assert.equal(manager.render(1 / 60), true);
    assert.equal(sceneDiagnostics, 1, 'ordinary renderer diagnostics remain connected');
    assert.equal(manager.composer, composer);
    assert.equal(manager.getStatus().active, true);
    assert.equal(manager.getStatus().error, '');
    assert.equal(renderer.directRenders, 0);
});

test('destroy disposes renderer-bound resources idempotently', () => {
    const { manager } = createHarness();
    manager.apply(Symbol('owner'), { preset: 'scanlines', intensity: 0.4 });
    const composer = manager.composer;
    const effectPass = manager.effectPass;
    const outputPass = manager.outputPass;

    manager.destroy();
    manager.destroy();
    assert.equal(composer.disposed, true);
    assert.equal(effectPass.disposed, true);
    assert.equal(outputPass.disposed, true);
    assert.equal(manager.render(0.1), false);
});

test('ordered stacks isolate a broken pass and keep later healthy passes active', () => {
    const { manager, renderer } = createHarness({ allowCustomShaders: true });
    assert.equal(manager.applyStack(Symbol('stack'), [
        { id: 'broken', effect: 'sepia', order: 0 },
        { id: 'healthy', effect: 'grayscale', order: 1 }
    ]), true);
    const composer = manager.composer;
    manager.effectPasses[0].reportShaderError = true;

    assert.equal(manager.render(1 / 60), true);
    assert.equal(manager.composer, composer);
    assert.equal(manager.preservesPlacedDomAlpha(), true);
    assert.equal(manager.effectPasses[0].enabled, false);
    assert.notEqual(manager.effectPasses[1].enabled, false);
    assert.deepEqual(manager.getStatus().passFailures.map(({ id }) => id), ['broken']);
    assert.equal(renderer.directRenders, 0);
});

test('scene-aware presets request bounded auxiliary inputs and pass scaling owns a real target', () => {
    const { manager } = createHarness();
    assert.equal(manager.applyStack(Symbol('scene-aware'), [{
        id: 'outline',
        effect: 'outline',
        resolutionScale: 0.5,
        parameters: { threshold: 0.001, softness: 0.02 }
    }]), true);
    assert.deepEqual(manager.getStatus().inputs.requirements.sort(), ['depth', 'normal']);
    manager.destroy();

    const pass = new ResolutionScaledShaderPass({
        uniforms: { tDiffuse: { value: null } },
        vertexShader: 'void main() { gl_Position = vec4(position, 1.0); }',
        fragmentShader: 'uniform sampler2D tDiffuse; void main() { gl_FragColor = texture2D(tDiffuse, vec2(0.5)); }'
    });
    pass.setResolutionScale(0.5);
    pass.setSize(800, 450);
    assert.equal(pass.target.width, 400);
    assert.equal(pass.target.height, 225);
    assert.ok(pass.copyUniforms.tGridFullResolutionAlpha);
    assert.match(pass.copyMaterial.fragmentShader, /tGridFullResolutionAlpha/,
        'scaled color is copied with the original full-resolution coverage channel');
    pass.dispose();
});

test('auxiliary passes exclude the shared splat renderer and restore it after failures', () => {
    const scene = new THREE.Scene();
    const excluded = new THREE.Object3D();
    excluded.userData.gridPostProcessAuxiliaryExcluded = true;
    scene.add(excluded);
    const camera = new THREE.PerspectiveCamera();
    const renderer = {
        target: null,
        seenVisible: [],
        getRenderTarget() { return this.target; },
        setRenderTarget(target) { this.target = target; },
        clear() {},
        render() {
            this.seenVisible.push(excluded.visible);
            throw new Error('synthetic auxiliary render failure');
        }
    };
    const inputs = new PostProcessInputManager(renderer, scene, camera);
    try {
        inputs.setRequirements(['depth']);
        assert.equal(inputs.render(), false);
        assert.deepEqual(renderer.seenVisible, [false],
            'the renderer-backed splat draw is not fed an override mesh material');
        assert.equal(excluded.visible, true,
            'the main composited color pass sees splats after the auxiliary failure');
        assert.equal(scene.overrideMaterial, null);
        assert.equal(renderer.target, null);
    } finally {
        inputs.destroy();
    }
});

test('the shared Gaussian renderer initializes lazily and coalesces concurrent callers', async () => {
    const scene = new THREE.Scene();
    const renderer = { name: 'live-renderer' };
    const sceneModule = {
        scene,
        renderer,
        gaussianSplatRenderer: null,
        _gaussianSplatRendererPromise: null,
        _gaussianSplatRendererGeneration: 1
    };
    let factoryCalls = 0;
    let releaseFactory;
    const factory = async (receivedRenderer) => {
        factoryCalls++;
        assert.equal(receivedRenderer, renderer);
        await new Promise((resolve) => { releaseFactory = resolve; });
        return new THREE.Object3D();
    };

    assert.equal(factoryCalls, 0, 'ordinary scene setup does not initialize Spark');
    const first = ensureGaussianSplatRenderer(sceneModule, factory);
    const second = ensureGaussianSplatRenderer(sceneModule, factory);
    await Promise.resolve();
    assert.equal(factoryCalls, 1);
    releaseFactory();
    const [shared, concurrent] = await Promise.all([first, second]);

    assert.equal(shared, concurrent);
    assert.equal(sceneModule.gaussianSplatRenderer, shared);
    assert.equal(shared.parent, scene);
    assert.equal(shared.name, 'grid-gaussian-splat-renderer');
    assert.equal(shared.userData.gridPostProcessAuxiliaryExcluded, true);
    assert.equal(shared.userData.gridGaussianSplatRenderer, true);
    assert.equal(await ensureGaussianSplatRenderer(sceneModule, factory), shared);
    assert.equal(factoryCalls, 1);
});

test('a Gaussian renderer finishing after scene replacement is disposed instead of attached', async () => {
    const oldScene = new THREE.Scene();
    const sceneModule = {
        scene: oldScene,
        renderer: {},
        gaussianSplatRenderer: null,
        _gaussianSplatRendererPromise: null,
        _gaussianSplatRendererGeneration: 1
    };
    let disposed = 0;
    let releaseFactory;
    const pending = ensureGaussianSplatRenderer(sceneModule, async () => {
        await new Promise((resolve) => { releaseFactory = resolve; });
        const shared = new THREE.Object3D();
        shared.dispose = () => { disposed++; };
        return shared;
    });
    await Promise.resolve();
    sceneModule._gaussianSplatRendererGeneration++;
    sceneModule.scene = new THREE.Scene();
    sceneModule.renderer = {};
    releaseFactory();

    assert.equal(await pending, null);
    assert.equal(disposed, 1);
    assert.equal(oldScene.children.length, 0);
    assert.equal(sceneModule.gaussianSplatRenderer, null);
});

test('explicit color-pass fusion reduces draw calls without requiring custom-shader consent', () => {
    const { manager } = createHarness({ allowCustomShaders: false });
    assert.equal(manager.applyStack(Symbol('fused'), [
        { id: 'gray', effect: 'grayscale', fusionGroup: 'grade', intensity: 0.5 },
        { id: 'vignette', effect: 'vignette', fusionGroup: 'grade', intensity: 0.8 }
    ]), true);
    assert.equal(manager.effectPasses.length, 1);
    assert.deepEqual(manager.stackConfigs[0].fusedIds, ['gray', 'vignette']);
    assert.equal(manager.getStatus().blocked, false);
    manager.destroy();
});

test('camera capture restores the punched visible frame before returning', (t) => {
    const previousDocument = globalThis.document;
    const draws = [];
    globalThis.document = {
        createElement(tagName) {
            assert.equal(tagName, 'canvas');
            return {
                width: 0,
                height: 0,
                getContext(type, options) {
                    assert.equal(type, '2d');
                    assert.deepEqual(options, { alpha: false });
                    return {
                        fillStyle: '',
                        imageSmoothingEnabled: false,
                        imageSmoothingQuality: '',
                        fillRect() {},
                        drawImage(...args) { draws.push(args); }
                    };
                }
            };
        }
    };
    t.after(() => {
        if (previousDocument === undefined) delete globalThis.document;
        else globalThis.document = previousDocument;
    });

    const camera = new THREE.PerspectiveCamera();
    camera.layers.enable(PLACED_WINDOW_PUNCH_LAYER);
    const layerStates = [];
    const seamStates = [];
    const source = { width: 1280, height: 720 };
    const harness = {
        scene: new THREE.Scene(),
        camera,
        renderer: {
            domElement: source,
            render() {
                layerStates.push(camera.layers.isEnabled(PLACED_WINDOW_PUNCH_LAYER));
            }
        },
        grid: { modules: { emit(event) {
            if (event === 'scene:before-render') {
                seamStates.push(camera.layers.isEnabled(PLACED_WINDOW_PUNCH_LAYER));
            }
        } } }
    };

    const output = CoreScene.api.captureCameraFrame.call(harness, {
        width: 320,
        height: 180
    });
    assert.deepEqual([output.width, output.height], [320, 180]);
    assert.deepEqual(layerStates, [false, true],
        'capture skips punches, then redraws the ordinary composite synchronously');
    assert.deepEqual(seamStates, [true]);
    assert.equal(draws.length, 1);

    source.width = 0;
    assert.equal(CoreScene.api.captureCameraFrame.call(harness), null);
    assert.deepEqual(layerStates, [false, true, false, true],
        'an early return still restores the visible punched frame');
});

test('camera capture restores the punch layer after a render failure', () => {
    const camera = new THREE.PerspectiveCamera();
    camera.layers.enable(PLACED_WINDOW_PUNCH_LAYER);
    const layerStates = [];
    let renders = 0;
    const harness = {
        scene: new THREE.Scene(),
        camera,
        renderer: {
            domElement: { width: 1280, height: 720 },
            render() {
                renders++;
                layerStates.push(camera.layers.isEnabled(PLACED_WINDOW_PUNCH_LAYER));
                if (renders === 1) throw new Error('capture render failed');
            }
        },
        grid: { modules: { emit() {} } }
    };

    assert.throws(
        () => CoreScene.api.captureCameraFrame.call(harness),
        /capture render failed/
    );
    assert.deepEqual(layerStates, [false, true]);
    assert.equal(camera.layers.isEnabled(PLACED_WINDOW_PUNCH_LAYER), true);
});

test('independent POV uses a detached target, flips pixels, hides only self and restores renderer state', t => {
    const oldDocument = globalThis.document;
    let image;
    globalThis.document = { createElement: () => ({ width: 0, height: 0, getContext: () => ({
        createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
        putImageData: value => { image = value; }
    }) }) };
    t.after(() => { if (oldDocument === undefined) delete globalThis.document; else globalThis.document = oldDocument; });
    const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera();
    camera.position.set(9, 8, 7);
    const self = new THREE.Object3D(), peer = new THREE.Object3D(), alreadyHidden = new THREE.Object3D();
    self.userData.entityId = 'bot'; peer.userData.entityId = 'peer'; alreadyHidden.userData.entityId = 'bot';
    alreadyHidden.visible = false; scene.add(self, peer, alreadyHidden);
    const initialTarget = { name: 'previous target' };
    let activeTarget = initialTarget, disposed = 0, fail = false, captures = 0, outputs = 0;
    const viewport = new THREE.Vector4(1, 2, 3, 4), scissor = new THREE.Vector4(5, 6, 7, 8);
    const renderer = {
        outputColorSpace: THREE.SRGBColorSpace, toneMapping: THREE.ACESFilmicToneMapping, toneMappingExposure: 1,
        autoClear: false, scissorTest: true, viewport: viewport.clone(), scissor: scissor.clone(),
        getRenderTarget: () => activeTarget, getActiveCubeFace: () => 2, getActiveMipmapLevel: () => 3,
        getViewport: target => target.copy(renderer.viewport), getScissor: target => target.copy(renderer.scissor),
        getScissorTest: () => renderer.scissorTest,
        setRenderTarget(target, face, level) {
            activeTarget = target;
            if (target !== initialTarget) target.addEventListener('dispose', () => { disposed++; });
            else assert.deepEqual([face, level], [2, 3]);
        },
        setViewport: (...args) => renderer.viewport.copy(args.length === 1 ? args[0] : new THREE.Vector4(...args)),
        setScissor: value => renderer.scissor.copy(value), setScissorTest: value => { renderer.scissorTest = value; },
        render(world, view) {
            if (world !== scene) {
                outputs++;
                assert.ok(world.material.defines.SRGB_TRANSFER !== undefined);
                assert.ok(world.material.defines.ACES_FILMIC_TONE_MAPPING !== undefined);
                return;
            }
            captures++;
            assert.equal(world, scene); assert.notEqual(view, camera);
            assert.equal(view.layers.isEnabled(PLACED_WINDOW_PUNCH_LAYER), false);
            assert.equal(self.visible, false); assert.equal(peer.visible, true);
            assert.equal(alreadyHidden.visible, false);
            assert.notEqual(activeTarget, initialTarget);
            if (fail) throw new Error('POV render failed');
        },
        readRenderTargetPixels(target, x, y, w, h, output) {
            assert.deepEqual([w, h], [1, 2]);
            output.set([10, 11, 12, 255, 20, 21, 22, 255]);
        }
    };
    const harness = { scene, camera, renderer };
    const capture = () => CoreScene.api.captureViewFrame.call(harness, {
        position: { x: 1, y: 2, z: 3 }, width: 1, height: 2, excludeEntityId: 'bot'
    });
    assert.deepEqual([capture().width, image.data.length], [1, 8]);
    assert.deepEqual([...image.data], [20, 21, 22, 255, 10, 11, 12, 255]);
    assert.equal(self.visible, true); assert.equal(alreadyHidden.visible, false);
    assert.equal(activeTarget, initialTarget); assert.equal(renderer.autoClear, false);
    assert.deepEqual(renderer.viewport, viewport); assert.deepEqual(renderer.scissor, scissor);
    assert.equal(renderer.scissorTest, true); assert.equal(disposed, 2); assert.equal(outputs, 1);
    assert.deepEqual(camera.position.toArray(), [9, 8, 7]);
    fail = true;
    assert.throws(capture, /POV render failed/);
    assert.equal(self.visible, true); assert.equal(activeTarget, initialTarget);
    assert.equal(renderer.autoClear, false); assert.equal(disposed, 3,
        'the failed render disposes its bound linear target; the output target was never bound');
    renderer.xr = { isPresenting: true };
    assert.throws(capture, /XR/);
    assert.equal(captures, 2, 'immersive XR never takes the renderer');
});
