import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';

import {
    buildCameraEffectFragmentShader,
    MAX_POST_PROCESS_MSAA_SAMPLES,
    MultisampledSceneRenderPass,
    normalizeCameraEffectConfig,
    PostProcessManager,
    PremultipliedAlphaOutputPass,
    ResolutionScaledShaderPass
} from '../src/modules/core/scene/PostProcessManager.js';

class FakeComposer {
    static instances = [];

    constructor(renderer, renderTarget) {
        this.renderer = renderer;
        this.renderTarget = renderTarget;
        this.passes = [];
        this.renderCalls = [];
        this.disposed = false;
        this.readBuffer = { texture: { name: 'read' } };
        this.writeBuffer = { texture: { name: 'write' } };
        FakeComposer.instances.push(this);
    }

    addPass(pass) { this.passes.push(pass); }
    setPixelRatio(value) { this.pixelRatio = value; }
    setSize(width, height) {
        this.size = { width, height };
        const targetWidth = Math.max(1, Math.round(width * (this.pixelRatio || 1)));
        const targetHeight = Math.max(1, Math.round(height * (this.pixelRatio || 1)));
        this.renderTarget.setSize?.(targetWidth, targetHeight);
        for (const pass of this.passes) pass.setSize?.(targetWidth, targetHeight);
    }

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
    const rendererMaxSamples = Number.isFinite(Number(options.rendererMaxSamples))
        ? Math.max(0, Math.floor(Number(options.rendererMaxSamples)))
        : 8;
    const managerOptions = { ...options };
    delete managerOptions.rendererMaxSamples;
    const useDefaultRenderPass = managerOptions.useDefaultRenderPass === true;
    delete managerOptions.useDefaultRenderPass;
    const classes = {
        EffectComposer: FakeComposer,
        ShaderPass: FakeShaderPass,
        OutputPass: FakeOutputPass
    };
    if (!useDefaultRenderPass) classes.RenderPass = FakeRenderPass;
    const renderer = {
        directRenders: 0,
        resetTargets: 0,
        debug: { onShaderError: null },
        capabilities: { maxSamples: rendererMaxSamples },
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
        ...managerOptions,
        classes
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
        fragmentBody: 'color.rgb = 1.0 - color.rgb;'
    });
    assert.match(shader, /uniform sampler2D tDiffuse/);
    assert.match(shader, /uniform vec2 uResolution/);
    assert.match(shader, /color\.rgb = 1\.0 - color\.rgb/);
    assert.match(shader, /vec4 gridReadColor\(vec2 uv\)/);
    assert.match(shader, /value\.rgb \/= value\.a/,
        'camera effects consume renderer-premultiplied scene color as straight RGB');
    assert.match(shader, /vec4 gridReadColorOrFallback\(vec2 uv, vec4 fallbackColor\)/);
    assert.match(shader, /return value\.a > 0\.00001 \? value : fallbackColor/,
        'transparent portal taps reuse covered scene color instead of injecting black');
    assert.match(shader, /gl_FragColor = vec4\(effectColor\.rgb \* coverage, coverage\)/,
        'camera effects preserve and safely premultiply the DOM portal boundary');

    const outputPass = new PremultipliedAlphaOutputPass();
    assert.match(outputPass.material.fragmentShader, /gl_FragColor\.rgb \/= gridOutputCoverage/);
    assert.match(outputPass.material.fragmentShader, /gl_FragColor\.rgb \*= gridOutputCoverage/,
        'tone mapping and output conversion run on straight RGB before canvas premultiplication');
    outputPass.dispose();

    assert.doesNotThrow(() => normalizeCameraEffectConfig({
        preset: 'custom',
        fragmentBody: '// for and while are harmless in comments\ncolor.rgb *= 0.5;'
    }));
});

test('built-in spatial color sampling ignores transparent portal taps', () => {
    for (const preset of [
        'pixelate',
        'chromatic-aberration',
        'depth-of-field',
        'motion-blur',
        'bloom'
    ]) {
        const shader = buildCameraEffectFragmentShader({ preset, intensity: 1 });
        const fallbackReads = shader.match(/gridReadColorOrFallback\([^;]+originalColor\)/g) || [];
        assert.ok(fallbackReads.length > 0,
            `${preset} must not treat transparent portal neighbors as black scene color`);
        assert.match(shader, /float coverage = originalColor\.a/,
            `${preset} keeps native center coverage after neighbor sampling`);
        assert.match(shader, /vec4\(effectColor\.rgb \* coverage, coverage\)/,
            `${preset} returns premultiplied output at the portal edge`);
    }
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
    let portalSuspensions = 0;
    const { manager, renderer } = createHarness({
        withScenePortalsSuspended(callback) {
            portalSuspensions++;
            return callback();
        }
    });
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
    assert.equal(composer.renderTarget.samples, 0,
        'custom RenderPass injection keeps both composer ping-pong targets single-sampled');
    assert.equal(composer.renderTarget.depthBuffer, true,
        'an injected scene pass retains composer depth compatibility');

    assert.equal(manager.render(0.25), true);
    assert.equal(portalSuspensions, 1,
        'auxiliary depth/normal/motion renders exclude DOM portal proxies');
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
    assert.match(pass.copyMaterial.fragmentShader, /tGridFullResolutionInput/);
    assert.match(pass.copyMaterial.fragmentShader, /straightColor \* coverage/,
        'scaled effect color is repremultiplied against native-resolution coverage');
    const fullResolutionTexture = { name: 'full-resolution-alpha' };
    pass.render({
        setRenderTarget() {},
        clear() {},
        render() {}
    }, {}, { texture: fullResolutionTexture });
    assert.equal(
        pass.copyUniforms.tGridFullResolutionInput.value,
        fullResolutionTexture,
        'scaled RGB is upsampled without scaling or filtering portal alpha'
    );
    pass.dispose();
});

test('multisampled scene pass resolves once into the composer buffer and owns its resources', () => {
    const scene = { overrideMaterial: null };
    const camera = { name: 'camera' };
    const pass = new MultisampledSceneRenderPass(scene, camera, { samples: 8 });
    assert.equal(pass.needsSwap, false);
    assert.equal(pass.target.samples, MAX_POST_PROCESS_MSAA_SAMPLES);
    assert.equal(pass.target.texture.type, THREE.HalfFloatType);
    assert.equal(pass.target.texture.format, THREE.RGBAFormat);
    assert.equal(pass.target.texture.colorSpace, THREE.LinearSRGBColorSpace);
    assert.equal(pass.copyMaterial.blending, THREE.NoBlending,
        'the resolve copy preserves premultiplied color and alpha exactly');

    pass.setSize(640, 360);
    assert.equal(pass.target.width, 640);
    assert.equal(pass.target.height, 360);

    const targets = [];
    const renders = [];
    const clears = [];
    const renderer = {
        autoClear: true,
        autoClearColor: true,
        autoClearDepth: true,
        autoClearStencil: false,
        setRenderTarget(target) { targets.push(target); },
        clear(...args) { clears.push(args); },
        render(object, activeCamera) {
            renders.push({ object, camera: activeCamera, autoClear: this.autoClear });
        }
    };
    const readBuffer = { texture: { name: 'composer-read' } };
    pass.render(renderer, {}, readBuffer);
    assert.deepEqual(targets, [pass.target, readBuffer]);
    assert.equal(renders.length, 2, 'one scene draw and one resolve copy are issued');
    assert.equal(renders[0].object, scene);
    assert.equal(renders[0].camera, camera);
    assert.equal(renders[1].object.isMesh, true);
    assert.equal(renders[1].autoClear, false,
        'the full-buffer resolve does not issue a redundant implicit clear');
    assert.equal(pass.copyUniforms.tDiffuse.value, pass.target.texture);
    assert.equal(clears.length, 1,
        'the resolve copy adds no clear and retains RenderPass clear behavior');
    assert.equal(renderer.autoClear, true, 'RenderPass renderer state is restored');

    targets.length = 0;
    renders.length = 0;
    clears.length = 0;
    pass.clear = false;
    pass.render(renderer, {}, readBuffer);
    assert.deepEqual(targets, [pass.target, readBuffer]);
    assert.equal(clears.length, 0, 'clear=false remains meaningful on the scene target');

    let targetDisposals = 0;
    let materialDisposals = 0;
    pass.target.addEventListener('dispose', () => { targetDisposals++; });
    pass.copyMaterial.addEventListener('dispose', () => { materialDisposals++; });
    pass.dispose();
    pass.dispose();
    assert.equal(targetDisposals, 1);
    assert.equal(materialDisposals, 1);

    const unsupported = new MultisampledSceneRenderPass(scene, camera, { samples: 1 });
    assert.equal(unsupported.target, null);
    assert.equal(unsupported.copyMaterial, null);
    targets.length = 0;
    renders.length = 0;
    unsupported.render(renderer, {}, readBuffer);
    assert.deepEqual(targets, [readBuffer]);
    assert.equal(renders.length, 1,
        'unsupported MSAA uses the ordinary RenderPass path with no resolve draw');
    unsupported.dispose();
});

test('scene-only multisampling is capability-capped while composer buffers stay single-sampled', () => {
    const capped = createHarness({ rendererMaxSamples: 8, useDefaultRenderPass: true });
    assert.equal(capped.manager.apply(Symbol('capped-msaa'), {
        preset: 'sepia', intensity: 1
    }), true);
    assert.equal(FakeComposer.instances[0].renderTarget.samples, 0);
    assert.equal(FakeComposer.instances[0].renderTarget.depthBuffer, false,
        'composer fullscreen buffers do not duplicate the dedicated scene depth buffer');
    assert.ok(capped.manager.renderPass instanceof MultisampledSceneRenderPass);
    assert.equal(capped.manager.renderPass.target.samples, MAX_POST_PROCESS_MSAA_SAMPLES);
    assert.equal(capped.manager.renderPass.target.width, 1600);
    assert.equal(capped.manager.renderPass.target.height, 900);
    capped.manager.setSize(640, 360, 1.5);
    assert.equal(capped.manager.renderPass.target.width, 960);
    assert.equal(capped.manager.renderPass.target.height, 540);
    capped.manager.destroy();

    const limited = createHarness({ rendererMaxSamples: 2, useDefaultRenderPass: true });
    assert.equal(limited.manager.apply(Symbol('limited-msaa'), {
        preset: 'sepia', intensity: 1
    }), true);
    assert.equal(FakeComposer.instances[0].renderTarget.samples, 0);
    assert.equal(limited.manager.renderPass.target.samples, 2);
    limited.manager.destroy();

    const unsupported = createHarness({ rendererMaxSamples: 1, useDefaultRenderPass: true });
    assert.equal(unsupported.manager.apply(Symbol('no-msaa'), {
        preset: 'sepia', intensity: 1
    }), true);
    assert.equal(FakeComposer.instances[0].renderTarget.samples, 0,
        'composer buffers are single-sampled on every capability tier');
    assert.equal(FakeComposer.instances[0].renderTarget.depthBuffer, true,
        'the ordinary unsupported-device RenderPass retains its scene depth buffer');
    assert.equal(unsupported.manager.renderPass instanceof MultisampledSceneRenderPass, false);
    assert.equal(unsupported.manager.renderPass.target, undefined,
        'single-sample-only renderers allocate no extra scene target or resolve copy');
    unsupported.manager.destroy();

    const direct = createHarness({ rendererMaxSamples: 8 });
    assert.equal(direct.manager.render(1 / 60), false);
    assert.equal(direct.renderer.directRenders, 1);
    assert.equal(FakeComposer.instances.length, 0,
        'scene MSAA allocation remains lazy and effect-only');
    direct.manager.destroy();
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
