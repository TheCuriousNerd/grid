import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { Pass, FullScreenQuad } from 'three/addons/postprocessing/Pass.js';
import { CopyShader } from 'three/addons/shaders/CopyShader.js';

export const MAX_CUSTOM_FRAGMENT_BODY_BYTES = 16 * 1024;

export const CAMERA_EFFECT_PRESETS = Object.freeze([
    Object.freeze({ value: 'none', label: 'None' }),
    Object.freeze({ value: 'vignette', label: 'Vignette' }),
    Object.freeze({ value: 'grayscale', label: 'Grayscale' }),
    Object.freeze({ value: 'sepia', label: 'Sepia' }),
    Object.freeze({ value: 'pixelate', label: 'Pixelate' }),
    Object.freeze({ value: 'scanlines', label: 'Scanlines' }),
    Object.freeze({ value: 'chromatic-aberration', label: 'Chromatic Aberration' }),
    Object.freeze({ value: 'outline', label: 'Depth / Normal Outline' }),
    Object.freeze({ value: 'depth-fog', label: 'Depth Fog' }),
    Object.freeze({ value: 'depth-of-field', label: 'Depth of Field' }),
    Object.freeze({ value: 'motion-blur', label: 'Motion Blur' }),
    Object.freeze({ value: 'ssao', label: 'Ambient Occlusion' }),
    Object.freeze({ value: 'bloom', label: 'HDR Bloom' }),
    Object.freeze({ value: 'custom', label: 'Custom GLSL' })
]);

const CAMERA_EFFECT_PRESET_IDS = new Set(CAMERA_EFFECT_PRESETS.map(({ value }) => value));
const MAX_SHADER_ERROR_MESSAGE = 2000;
export const MAX_POST_PROCESS_MSAA_SAMPLES = 4;
export const CUSTOM_CAMERA_SHADER_DISABLED_MESSAGE =
    'This custom camera shader is blocked by your local settings. Enable Custom shaders in Settings > Visual Effects to run this authored GLSL.';

const FULLSCREEN_VERTEX_SHADER = /* glsl */`
    varying vec2 vUv;

    void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
`;

const PRESET_FRAGMENT_BODIES = Object.freeze({
    none: '',
    vignette: /* glsl */`
        float gridVignetteDistance = length(uv - vec2(0.5));
        float gridVignette = 1.0 - smoothstep(0.2, 0.72, gridVignetteDistance);
        color.rgb *= mix(0.25, 1.0, gridVignette);
    `,
    grayscale: /* glsl */`
        float gridLuma = dot(color.rgb, vec3(0.2126, 0.7152, 0.0722));
        color.rgb = vec3(gridLuma);
    `,
    sepia: /* glsl */`
        color.rgb = min(vec3(1.0), mat3(
            0.393, 0.349, 0.272,
            0.769, 0.686, 0.534,
            0.189, 0.168, 0.131
        ) * color.rgb);
    `,
    pixelate: /* glsl */`
        vec2 gridPixelSize = vec2(18.0);
        vec2 gridSafeResolution = max(uResolution, vec2(1.0));
        vec2 gridPixelUv = (floor(uv * gridSafeResolution / gridPixelSize) + 0.5)
            * gridPixelSize / gridSafeResolution;
        color = gridReadColorOrFallback(gridPixelUv, originalColor);
    `,
    scanlines: /* glsl */`
        float gridScanline = 0.82 + 0.18 * sin((uv.y * uResolution.y + uTime * 24.0) * 3.14159265);
        color.rgb *= gridScanline;
    `,
    'chromatic-aberration': /* glsl */`
        vec2 gridOffset = vec2(0.006, 0.0);
        color.r = gridReadColorOrFallback(uv + gridOffset, originalColor).r;
        color.b = gridReadColorOrFallback(uv - gridOffset, originalColor).b;
    `,
    outline: /* glsl */`
        vec2 gridTexel = 1.0 / max(uResolution, vec2(1.0));
        float gridCenterDepth = gridReadDepth(uv);
        float gridDepthEdge = 0.0;
        gridDepthEdge += abs(gridCenterDepth - gridReadDepth(uv + vec2(gridTexel.x, 0.0)));
        gridDepthEdge += abs(gridCenterDepth - gridReadDepth(uv + vec2(0.0, gridTexel.y)));
        vec3 gridCenterNormal = gridReadNormal(uv);
        float gridNormalEdge = 1.0 - dot(gridCenterNormal, gridReadNormal(uv + gridTexel));
        float gridEdge = smoothstep(uEffectParams.x, max(uEffectParams.x + 0.0001, uEffectParams.y),
            gridDepthEdge + max(0.0, gridNormalEdge) * 0.2);
        color.rgb = mix(color.rgb, uEffectColor, gridEdge);
    `,
    'depth-fog': /* glsl */`
        float gridDepth = gridLinearDepth(gridReadDepth(uv));
        float gridFog = smoothstep(uEffectParams.x, max(uEffectParams.x + 0.0001, uEffectParams.y), gridDepth);
        color.rgb = mix(color.rgb, uEffectColor, gridFog);
    `,
    'depth-of-field': /* glsl */`
        vec2 gridTexel = 1.0 / max(uResolution, vec2(1.0));
        float gridDepth = gridLinearDepth(gridReadDepth(uv));
        float gridBlur = clamp(abs(gridDepth - uEffectParams.x) * uEffectParams.y, 0.0, 1.0);
        vec2 gridRadius = gridTexel * mix(0.0, max(1.0, uEffectParams.z), gridBlur);
        color = (color
            + gridReadColorOrFallback(uv + vec2(gridRadius.x, 0.0), originalColor)
            + gridReadColorOrFallback(uv - vec2(gridRadius.x, 0.0), originalColor)
            + gridReadColorOrFallback(uv + vec2(0.0, gridRadius.y), originalColor)
            + gridReadColorOrFallback(uv - vec2(0.0, gridRadius.y), originalColor)) / 5.0;
    `,
    'motion-blur': /* glsl */`
        vec2 gridVelocity = gridReadMotion(uv) * max(0.0, uEffectParams.x);
        color = (gridReadColorOrFallback(uv - gridVelocity, originalColor)
            + color * 2.0
            + gridReadColorOrFallback(uv + gridVelocity, originalColor)) / 4.0;
    `,
    ssao: /* glsl */`
        vec2 gridTexel = 1.0 / max(uResolution, vec2(1.0));
        float gridDepth = gridReadDepth(uv);
        float gridOcclusion = 0.0;
        gridOcclusion += step(gridDepth + uEffectParams.x, gridReadDepth(uv + vec2(gridTexel.x, 0.0)));
        gridOcclusion += step(gridDepth + uEffectParams.x, gridReadDepth(uv - vec2(gridTexel.x, 0.0)));
        gridOcclusion += step(gridDepth + uEffectParams.x, gridReadDepth(uv + vec2(0.0, gridTexel.y)));
        gridOcclusion += step(gridDepth + uEffectParams.x, gridReadDepth(uv - vec2(0.0, gridTexel.y)));
        color.rgb *= 1.0 - (gridOcclusion / 4.0) * clamp(uEffectParams.y, 0.0, 1.0);
    `,
    bloom: /* glsl */`
        vec2 gridTexel = 1.0 / max(uResolution, vec2(1.0));
        vec4 gridBloom = vec4(0.0);
        gridBloom += gridReadColorOrFallback(uv + vec2(gridTexel.x, 0.0), originalColor);
        gridBloom += gridReadColorOrFallback(uv - vec2(gridTexel.x, 0.0), originalColor);
        gridBloom += gridReadColorOrFallback(uv + vec2(0.0, gridTexel.y), originalColor);
        gridBloom += gridReadColorOrFallback(uv - vec2(0.0, gridTexel.y), originalColor);
        gridBloom *= 0.25;
        float gridLuma = max(max(gridBloom.r, gridBloom.g), gridBloom.b);
        color.rgb += gridBloom.rgb * smoothstep(uEffectParams.x, uEffectParams.x + 0.25, gridLuma)
            * max(0.0, uEffectParams.y);
    `
});

const EFFECT_INPUT_DEFAULTS = Object.freeze({
    outline: ['depth', 'normal'],
    'depth-fog': ['depth'],
    'depth-of-field': ['depth'],
    'motion-blur': ['motion'],
    ssao: ['depth', 'normal']
});

const EFFECT_PARAMETER_DEFAULTS = Object.freeze({
    outline: [0.002, 0.02, 0, 0],
    'depth-fog': [5, 100, 0, 0],
    'depth-of-field': [10, 0.08, 4, 0],
    'motion-blur': [1, 0, 0, 0],
    ssao: [0.001, 0.5, 0, 0],
    bloom: [1, 0.8, 0, 0]
});

/** ShaderPass-compatible pass that really renders at the authored scale. */
export class ResolutionScaledShaderPass extends Pass {
    constructor(shader) {
        super();
        this.uniforms = THREE.UniformsUtils.clone(shader.uniforms || {});
        this.material = new THREE.ShaderMaterial({
            name: shader.name || 'GridResolutionScaledShaderPass',
            defines: { ...(shader.defines || {}) },
            uniforms: this.uniforms,
            vertexShader: shader.vertexShader,
            fragmentShader: shader.fragmentShader,
            depthTest: false,
            depthWrite: false
        });
        this.fsQuad = new FullScreenQuad(this.material);
        this.copyUniforms = {
            tDiffuse: { value: null },
            tGridFullResolutionInput: { value: null }
        };
        this.copyMaterial = new THREE.ShaderMaterial({
            name: 'GridResolutionScaleCopy',
            uniforms: this.copyUniforms,
            vertexShader: CopyShader.vertexShader,
            fragmentShader: /* glsl */`
                uniform sampler2D tDiffuse;
                uniform sampler2D tGridFullResolutionInput;
                varying vec2 vUv;

                void main() {
                    vec4 scaledColor = texture2D(tDiffuse, vUv);
                    vec4 fullResolutionColor = texture2D(tGridFullResolutionInput, vUv);
                    float coverage = fullResolutionColor.a;
                    vec3 straightColor = vec3(0.0);
                    if (scaledColor.a > 0.00001) {
                        straightColor = scaledColor.rgb / scaledColor.a;
                    } else if (coverage > 0.00001) {
                        straightColor = fullResolutionColor.rgb / coverage;
                    }
                    gl_FragColor = vec4(straightColor * coverage, coverage);
                }
            `,
            depthTest: false,
            depthWrite: false
        });
        this.copyQuad = new FullScreenQuad(this.copyMaterial);
        this.scale = 1;
        this.width = 1;
        this.height = 1;
        this.target = null;
    }

    setResolutionScale(value) {
        this.scale = THREE.MathUtils.clamp(Number(value) || 1, 0.25, 1);
        this._resizeTarget();
    }

    setSize(width, height) {
        this.width = Math.max(1, Math.round(Number(width) || 1));
        this.height = Math.max(1, Math.round(Number(height) || 1));
        this._resizeTarget();
    }

    _resizeTarget() {
        if (this.scale >= 0.999) {
            this.target?.dispose?.();
            this.target = null;
            return;
        }
        const width = Math.max(1, Math.round(this.width * this.scale));
        const height = Math.max(1, Math.round(this.height * this.scale));
        if (!this.target) {
            this.target = new THREE.WebGLRenderTarget(width, height, {
                minFilter: THREE.LinearFilter,
                magFilter: THREE.LinearFilter,
                type: THREE.HalfFloatType,
                depthBuffer: false
            });
        } else this.target.setSize(width, height);
    }

    render(renderer, writeBuffer, readBuffer) {
        if (this.uniforms.tDiffuse) this.uniforms.tDiffuse.value = readBuffer.texture;
        const destination = this.renderToScreen ? null : writeBuffer;
        if (!this.target) {
            renderer.setRenderTarget(destination);
            if (this.clear) renderer.clear(renderer.autoClearColor, renderer.autoClearDepth, renderer.autoClearStencil);
            this.fsQuad.render(renderer);
            return;
        }
        renderer.setRenderTarget(this.target);
        renderer.clear?.();
        this.fsQuad.render(renderer);
        this.copyUniforms.tDiffuse.value = this.target.texture;
        // Low-resolution effects may freely blur or pixelate RGB, but the
        // portal coverage edge must stay at the input framebuffer's native
        // resolution. Carry that alpha independently through the upsample.
        this.copyUniforms.tGridFullResolutionInput.value = readBuffer.texture;
        renderer.setRenderTarget(destination);
        if (this.clear) renderer.clear(renderer.autoClearColor, renderer.autoClearDepth, renderer.autoClearStencil);
        this.copyQuad.render(renderer);
    }

    dispose() {
        this.target?.dispose?.();
        this.material.dispose();
        this.copyMaterial.dispose();
        this.fsQuad.dispose();
        this.copyQuad.dispose();
    }
}

function boundedPostProcessSampleCount(value, rendererMaxSamples = MAX_POST_PROCESS_MSAA_SAMPLES) {
    const requested = Math.max(0, Math.floor(Number(value) || 0));
    const supported = Math.max(0, Math.floor(Number(rendererMaxSamples) || 0));
    if (requested < 2 || supported < 2) return 0;
    return Math.min(requested, supported, MAX_POST_PROCESS_MSAA_SAMPLES);
}

/**
 * Render the scene into one multisampled HDR target, then resolve/copy it into
 * EffectComposer's single-sample read buffer. Keeping MSAA out of the
 * composer's two ping-pong targets avoids resolving every fullscreen pass.
 */
export class MultisampledSceneRenderPass extends RenderPass {
    constructor(scene, camera, options = {}) {
        super(scene, camera);
        const samples = boundedPostProcessSampleCount(options.samples);
        this.target = samples > 0
            ? new THREE.WebGLRenderTarget(1, 1, {
                type: THREE.HalfFloatType,
                format: THREE.RGBAFormat,
                colorSpace: THREE.LinearSRGBColorSpace,
                depthBuffer: true,
                stencilBuffer: false,
                samples
            })
            : null;
        if (this.target) this.target.texture.name = 'GridMultisampledSceneColor';
        this.copyUniforms = this.target
            ? THREE.UniformsUtils.clone(CopyShader.uniforms)
            : null;
        this.copyMaterial = this.target
            ? new THREE.ShaderMaterial({
                name: 'GridMultisampledSceneResolve',
                uniforms: this.copyUniforms,
                vertexShader: CopyShader.vertexShader,
                fragmentShader: CopyShader.fragmentShader,
                blending: THREE.NoBlending,
                depthTest: false,
                depthWrite: false,
                toneMapped: false
            })
            : null;
        this.copyQuad = this.copyMaterial ? new FullScreenQuad(this.copyMaterial) : null;
        this.destroyed = false;
    }

    setSize(width, height) {
        this.target?.setSize?.(
            Math.max(1, Math.round(Number(width) || 1)),
            Math.max(1, Math.round(Number(height) || 1))
        );
    }

    render(renderer, writeBuffer, readBuffer) {
        if (!this.target) {
            super.render(renderer, writeBuffer, readBuffer);
            return;
        }
        // RenderPass normally writes directly to readBuffer. Point it at the
        // dedicated scene target so Three resolves the target once when the
        // following copy binds the composer's read buffer.
        const renderToScreen = this.renderToScreen;
        this.renderToScreen = false;
        try {
            super.render(renderer, writeBuffer, this.target);
        } finally {
            this.renderToScreen = renderToScreen;
        }

        this.copyUniforms.tDiffuse.value = this.target.texture;
        renderer.setRenderTarget(renderToScreen ? null : readBuffer);
        // The fullscreen NoBlending copy overwrites every color sample, so an
        // automatic clear here would be redundant and would make this pass's
        // clear flag affect two targets instead of only the scene target.
        const autoClear = renderer.autoClear;
        renderer.autoClear = false;
        try {
            this.copyQuad.render(renderer);
        } finally {
            renderer.autoClear = autoClear;
        }
    }

    dispose() {
        if (this.destroyed) return;
        this.destroyed = true;
        this.target?.dispose?.();
        this.copyMaterial?.dispose?.();
        this.copyQuad?.dispose?.();
    }
}

function premultipliedAlphaOutputFragmentShader(source) {
    const sampleStatement = 'gl_FragColor = texture2D( tDiffuse, vUv );';
    if (!source.includes(sampleStatement)) {
        throw new Error('Three.js OutputPass shader no longer exposes its expected color sample');
    }
    let fragmentShader = source.replace(sampleStatement, `${sampleStatement}

            float gridOutputCoverage = gl_FragColor.a;
            if (gridOutputCoverage > 0.00001) {
                gl_FragColor.rgb /= gridOutputCoverage;
            } else {
                gl_FragColor.rgb = vec3(0.0);
            }`);
    const closingBrace = fragmentShader.lastIndexOf('}');
    if (closingBrace < 0) {
        throw new Error('Three.js OutputPass shader is missing its main-function terminator');
    }
    fragmentShader = `${fragmentShader.slice(0, closingBrace)}
            gl_FragColor.rgb *= gridOutputCoverage;
            gl_FragColor.a = gridOutputCoverage;
        ${fragmentShader.slice(closingBrace)}`;
    return fragmentShader;
}

/** Tone-map/color-convert straight RGB, then restore premultiplied canvas output. */
export class PremultipliedAlphaOutputPass extends OutputPass {
    constructor() {
        super();
        this.material.fragmentShader = premultipliedAlphaOutputFragmentShader(
            this.material.fragmentShader
        );
        this.material.needsUpdate = true;
    }
}

function dataTexture(bytes, name) {
    const texture = new THREE.DataTexture(
        new Uint8Array(bytes),
        1,
        1,
        THREE.RGBAFormat,
        THREE.UnsignedByteType
    );
    texture.name = name;
    texture.needsUpdate = true;
    return texture;
}

/** Renderer-owned bounded depth/normal/camera-motion inputs for scene-aware passes. */
export class PostProcessInputManager {
    constructor(renderer, scene, camera, options = {}) {
        this.renderer = renderer;
        this.scene = scene;
        this.camera = camera;
        this.width = Math.max(1, Math.round(Number(options.width) || 1));
        this.height = Math.max(1, Math.round(Number(options.height) || 1));
        this.pixelRatio = Math.max(0.1, Number(options.pixelRatio) || 1);
        this.scale = 1;
        this.requirements = new Set();
        this.targets = new Map();
        this.failures = new Map();
        this.depthMaterial = new THREE.MeshDepthMaterial({
            depthPacking: THREE.RGBADepthPacking,
            blending: THREE.NoBlending
        });
        this.normalMaterial = new THREE.MeshNormalMaterial({ blending: THREE.NoBlending });
        this.motionMaterial = new THREE.ShaderMaterial({
            name: 'GridCameraMotionInput',
            uniforms: { uPreviousViewProjection: { value: new THREE.Matrix4() } },
            vertexShader: `
                uniform mat4 uPreviousViewProjection;
                varying vec4 vGridCurrentClip;
                varying vec4 vGridPreviousClip;
                void main() {
                    vec4 world = modelMatrix * vec4(position, 1.0);
                    vGridCurrentClip = projectionMatrix * viewMatrix * world;
                    vGridPreviousClip = uPreviousViewProjection * world;
                    gl_Position = vGridCurrentClip;
                }
            `,
            fragmentShader: `
                varying vec4 vGridCurrentClip;
                varying vec4 vGridPreviousClip;
                void main() {
                    vec2 currentNdc = vGridCurrentClip.xy / max(0.00001, vGridCurrentClip.w);
                    vec2 previousNdc = vGridPreviousClip.xy / max(0.00001, vGridPreviousClip.w);
                    vec2 velocity = clamp((currentNdc - previousNdc) * 0.5, vec2(-0.5), vec2(0.5));
                    gl_FragColor = vec4(velocity + 0.5, 0.0, 1.0);
                }
            `,
            depthTest: true,
            depthWrite: true,
            blending: THREE.NoBlending
        });
        this.previousViewProjection = new THREE.Matrix4();
        this.hasPreviousViewProjection = false;
        this.fallbacks = {
            depth: dataTexture([255, 255, 255, 255], 'GridFarDepthFallback'),
            normal: dataTexture([128, 128, 255, 255], 'GridNormalFallback'),
            motion: dataTexture([128, 128, 0, 255], 'GridMotionFallback')
        };
    }

    setCamera(camera) {
        if (camera?.isCamera || camera?.projectionMatrix) this.camera = camera;
    }

    setRequirements(requirements = [], scale = 1) {
        const next = new Set((Array.isArray(requirements) ? requirements : [])
            .filter((input) => ['depth', 'normal', 'motion'].includes(input)));
        this.scale = THREE.MathUtils.clamp(Number(scale) || 1, 0.25, 1);
        for (const [name, target] of [...this.targets]) {
            if (next.has(name)) continue;
            target.dispose();
            this.targets.delete(name);
        }
        this.requirements = next;
        for (const name of next) this._ensureTarget(name);
        this._resizeTargets();
    }

    _ensureTarget(name) {
        if (this.targets.has(name)) return this.targets.get(name);
        const target = new THREE.WebGLRenderTarget(1, 1, {
            format: THREE.RGBAFormat,
            type: name === 'depth' ? THREE.UnsignedByteType : THREE.HalfFloatType,
            minFilter: THREE.NearestFilter,
            magFilter: THREE.NearestFilter,
            depthBuffer: true,
            stencilBuffer: false
        });
        target.texture.name = `GridPostProcess${name[0].toUpperCase()}${name.slice(1)}`;
        this.targets.set(name, target);
        return target;
    }

    setSize(width, height, pixelRatio = this.pixelRatio) {
        this.width = Math.max(1, Math.round(Number(width) || 1));
        this.height = Math.max(1, Math.round(Number(height) || 1));
        this.pixelRatio = Math.max(0.1, Number(pixelRatio) || 1);
        this._resizeTargets();
    }

    _resizeTargets() {
        const width = Math.max(1, Math.round(this.width * this.pixelRatio * this.scale));
        const height = Math.max(1, Math.round(this.height * this.pixelRatio * this.scale));
        for (const target of this.targets.values()) target.setSize(width, height);
    }

    render() {
        if (!this.requirements.size || !this.renderer || !this.scene || !this.camera) return true;
        const previousTarget = this.renderer.getRenderTarget?.() ?? null;
        const previousOverride = this.scene.overrideMaterial;
        const previousBackground = this.scene.background;
        const currentViewProjection = new THREE.Matrix4();
        this.camera.updateMatrixWorld?.();
        currentViewProjection.multiplyMatrices(
            this.camera.projectionMatrix,
            this.camera.matrixWorldInverse
        );
        if (!this.hasPreviousViewProjection) {
            this.previousViewProjection.copy(currentViewProjection);
            this.hasPreviousViewProjection = true;
        }
        this.motionMaterial.uniforms.uPreviousViewProjection.value.copy(
            this.previousViewProjection
        );
        this.scene.background = null;
        const materials = {
            depth: this.depthMaterial,
            normal: this.normalMaterial,
            motion: this.motionMaterial
        };
        try {
            for (const name of this.requirements) {
                try {
                    this.scene.overrideMaterial = materials[name];
                    this.renderer.setRenderTarget(this.targets.get(name));
                    this.renderer.clear?.();
                    this.renderer.render(this.scene, this.camera);
                    this.failures.delete(name);
                } catch (error) {
                    this.failures.set(name, String(error?.message || error).slice(0, 2000));
                }
            }
        } finally {
            this.scene.overrideMaterial = previousOverride;
            this.scene.background = previousBackground;
            this.renderer.setRenderTarget?.(previousTarget);
            this.previousViewProjection.copy(currentViewProjection);
        }
        return this.failures.size === 0;
    }

    getTexture(name) {
        return this.targets.get(name)?.texture || this.fallbacks[name] || null;
    }

    getDiagnostics() {
        return {
            requirements: [...this.requirements],
            scale: this.scale,
            failures: Object.fromEntries(this.failures)
        };
    }

    destroy() {
        for (const target of this.targets.values()) target.dispose();
        this.targets.clear();
        this.depthMaterial.dispose();
        this.normalMaterial.dispose();
        this.motionMaterial.dispose();
        for (const texture of Object.values(this.fallbacks)) texture.dispose();
        this.requirements.clear();
        this.failures.clear();
    }
}

export function utf8ByteLength(value) {
    const text = String(value ?? '');
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text).byteLength;
    // encodeURIComponent is available in every renderer supported by Grid. The
    // fallback keeps this helper usable in deliberately minimal test harnesses.
    return unescape(encodeURIComponent(text)).length;
}

function stripShaderComments(source) {
    return source
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/[^\n\r]*/g, '');
}

export function validateCustomCameraFragmentBody(value, { required = true } = {}) {
    if (typeof value !== 'string') return 'Custom fragment body must be text';
    if (utf8ByteLength(value) > MAX_CUSTOM_FRAGMENT_BODY_BYTES) {
        return `Custom fragment body must be at most ${MAX_CUSTOM_FRAGMENT_BODY_BYTES} UTF-8 bytes`;
    }
    // GLSL preprocessing removes escaped newlines before tokenization. Apply
    // that splice before stripping comments so blocked tokens cannot be split
    // across physical lines (and // comments still extend correctly).
    const source = stripShaderComments(value.replace(/\\\r?\n/g, ''));
    if (required && !source.trim()) return 'Custom GLSL requires fragment statements';
    if (/^\s*#/m.test(source)) {
        return 'Preprocessor directives are not supported inside the custom fragment body';
    }
    if (/\bmain\s*\(/i.test(source)) {
        return 'Provide statements for the existing fragment main function, not a second main function';
    }
    if (/\b(?:for|while|do)\b/i.test(source)) {
        return 'Custom fragment body cannot contain loops';
    }
    if (/\breturn\b/i.test(source)) {
        return 'Custom fragment body cannot return before Grid applies the final intensity blend';
    }
    if (/\bdiscard\b/i.test(source)) {
        return 'Custom fragment body cannot discard fragments before Grid applies the final intensity blend';
    }
    if (/\bgl_(?:FragColor|FragData|FragDepth(?:EXT)?|SampleMask)\b/i.test(source)
        || /\bimageStore\s*\(/i.test(source)) {
        return 'Write the provided color value instead of writing directly to a framebuffer output';
    }
    let braceDepth = 0;
    for (const character of source) {
        if (character === '{') braceDepth++;
        if (character === '}') {
            braceDepth--;
            if (braceDepth < 0) {
                return 'Custom fragment body cannot close Grid\'s fragment wrapper';
            }
        }
    }
    if (braceDepth !== 0) {
        return 'Custom fragment body must contain balanced braces';
    }
    return null;
}

export function normalizeCameraEffectConfig(value = {}) {
    const input = value && typeof value === 'object' ? value : {};
    const preset = String(input.preset || 'none');
    if (!CAMERA_EFFECT_PRESET_IDS.has(preset)) {
        throw new Error(`Unsupported camera effect preset '${preset}'`);
    }

    const numericIntensity = Number(input.intensity);
    const intensity = Number.isFinite(numericIntensity)
        ? THREE.MathUtils.clamp(numericIntensity, 0, 1)
        : 1;
    const fragmentBody = String(input.fragmentBody || '');
    const customError = validateCustomCameraFragmentBody(fragmentBody, {
        required: preset === 'custom'
    });
    if (customError && (preset === 'custom'
        || utf8ByteLength(fragmentBody) > MAX_CUSTOM_FRAGMENT_BODY_BYTES)) {
        throw new Error(customError);
    }

    return {
        preset,
        intensity,
        fragmentBody,
        active: preset !== 'none' && intensity > 0
    };
}

export function buildCameraEffectFragmentShader(config = {}) {
    const normalized = normalizeCameraEffectConfig(config);
    const body = normalized.preset === 'custom'
        ? normalized.fragmentBody
        : PRESET_FRAGMENT_BODIES[normalized.preset] || '';
    return /* glsl */`
        uniform sampler2D tDiffuse;
        uniform sampler2D tGridDepth;
        uniform sampler2D tGridNormal;
        uniform sampler2D tGridMotion;
        uniform float uTime;
        uniform float uDeltaTime;
        uniform float uFrame;
        uniform vec2 uResolution;
        uniform float uCameraNear;
        uniform float uCameraFar;
        uniform float uIntensity;
        uniform vec4 uEffectParams;
        uniform vec3 uEffectColor;

        varying vec2 vUv;

        float gridUnpackDepth(vec4 value) {
            const vec4 bitShift = vec4(
                1.0 / (256.0 * 256.0 * 256.0),
                1.0 / (256.0 * 256.0),
                1.0 / 256.0,
                1.0
            );
            return dot(value, bitShift);
        }

        float gridReadDepth(vec2 uv) {
            return gridUnpackDepth(texture2D(tGridDepth, clamp(uv, vec2(0.0), vec2(1.0))));
        }

        float gridLinearDepth(float depth) {
            float viewZ = (uCameraNear * uCameraFar)
                / ((uCameraFar - uCameraNear) * depth - uCameraFar);
            return max(0.0, -viewZ);
        }

        vec3 gridReadNormal(vec2 uv) {
            return normalize(texture2D(tGridNormal, clamp(uv, vec2(0.0), vec2(1.0))).xyz * 2.0 - 1.0);
        }

        vec2 gridReadMotion(vec2 uv) {
            return texture2D(tGridMotion, clamp(uv, vec2(0.0), vec2(1.0))).xy * 2.0 - 1.0;
        }

        vec4 gridReadColor(vec2 uv) {
            vec4 value = texture2D(tDiffuse, clamp(uv, vec2(0.0), vec2(1.0)));
            if (value.a > 0.00001) {
                value.rgb /= value.a;
            } else {
                value.rgb = vec3(0.0);
            }
            return value;
        }

        vec4 gridReadColorOrFallback(vec2 uv, vec4 fallbackColor) {
            vec4 value = gridReadColor(uv);
            // A transparent tap belongs to a DOM portal, not black scene
            // color. Reuse the covered center so spatial effects cannot pull
            // an opaque dark fringe across that boundary.
            return value.a > 0.00001 ? value : fallbackColor;
        }

        void main() {
            vec2 uv = clamp(vUv, vec2(0.0), vec2(1.0));
            vec4 originalColor = gridReadColor(uv);
            vec4 color = originalColor;

            ${body}

            vec4 effectColor = mix(
                originalColor,
                color,
                clamp(uIntensity, 0.0, 1.0)
            );
            // DOM portal coverage is authored by scene depth at native
            // resolution. Work in straight RGB, then premultiply exactly once
            // so zero-coverage pixels cannot leak effect color into the DOM.
            float coverage = originalColor.a;
            gl_FragColor = vec4(effectColor.rgb * coverage, coverage);
        }
    `;
}

function effectInputs(effect, authored = []) {
    return [...new Set([
        ...(EFFECT_INPUT_DEFAULTS[effect] || []),
        ...(Array.isArray(authored) ? authored : [])
    ].filter((input) => ['color', 'depth', 'normal', 'motion'].includes(input)))];
}

function effectParameterVector(effect, parameters = {}) {
    if (Array.isArray(parameters)) {
        return new THREE.Vector4(...Array.from({ length: 4 }, (_, index) => {
            const number = Number(parameters[index]);
            return Number.isFinite(number) ? number : EFFECT_PARAMETER_DEFAULTS[effect]?.[index] || 0;
        }));
    }
    const defaults = EFFECT_PARAMETER_DEFAULTS[effect] || [0, 0, 0, 0];
    const names = {
        outline: ['threshold', 'softness', 'unused2', 'unused3'],
        'depth-fog': ['near', 'far', 'unused2', 'unused3'],
        'depth-of-field': ['focusDistance', 'blurScale', 'radius', 'unused3'],
        'motion-blur': ['strength', 'unused1', 'unused2', 'unused3'],
        ssao: ['bias', 'strength', 'radius', 'unused3'],
        bloom: ['threshold', 'strength', 'radius', 'unused3']
    }[effect] || ['x', 'y', 'z', 'w'];
    return new THREE.Vector4(...names.map((name, index) => {
        const number = Number(parameters?.[name] ?? parameters?.[index]);
        return Number.isFinite(number) ? number : defaults[index] || 0;
    }));
}

function effectColor(value, fallback = '#000000') {
    try { return new THREE.Color(typeof value === 'string' ? value : fallback); }
    catch { return new THREE.Color(fallback); }
}

function fusePostProcessConfigs(configs = []) {
    const output = [];
    for (let index = 0; index < configs.length;) {
        const first = configs[index];
        const group = first.fusionGroup;
        if (!group || first.inputs?.some((input) => input !== 'color')
            || first.preset === 'custom') {
            output.push(first);
            index++;
            continue;
        }
        const members = [];
        while (index < configs.length) {
            const candidate = configs[index];
            if (candidate.fusionGroup !== group
                || candidate.resolutionScale !== first.resolutionScale
                || candidate.placement !== first.placement
                || candidate.inputs?.some((input) => input !== 'color')
                || candidate.preset === 'custom') break;
            members.push(candidate);
            index++;
        }
        if (members.length < 2) {
            output.push(first);
            continue;
        }
        const fragmentBody = members.map((member, memberIndex) => {
            const body = PRESET_FRAGMENT_BODIES[member.preset] || '';
            return `
                vec4 gridFusedOriginal${memberIndex} = color;
                {
                    ${body}
                }
                color = mix(gridFusedOriginal${memberIndex}, color, ${member.intensity.toFixed(8)});
            `;
        }).join('\n');
        output.push({
            ...first,
            id: `fused:${group}`.slice(0, 128),
            preset: 'custom',
            fragmentBody,
            intensity: 1,
            trustedFused: true,
            fusedIds: members.map((member) => member.id),
            inputs: [],
            parameters: new THREE.Vector4(),
            color: new THREE.Color('#000000')
        });
    }
    return output;
}

function shaderErrorText(gl, program, vertexShader, fragmentShader) {
    const messages = [];
    try {
        const programLog = gl?.getProgramInfoLog?.(program);
        if (programLog) messages.push(programLog);
    } catch { /* diagnostic only */ }
    for (const [label, shader] of [['Vertex', vertexShader], ['Fragment', fragmentShader]]) {
        try {
            const log = gl?.getShaderInfoLog?.(shader);
            if (log) messages.push(`${label}: ${log}`);
        } catch { /* diagnostic only */ }
    }
    return (messages.join('\n').trim() || 'Camera effect shader compilation failed')
        .slice(0, MAX_SHADER_ERROR_MESSAGE);
}

/**
 * Scene-owned post-processing resources for the one active local camera.
 *
 * Space components lend serializable configuration through an opaque token;
 * this manager owns every renderer-bound pass and render target. When inactive
 * or locally disabled, render() takes the original direct renderer path and an
 * EffectComposer is never created.
 */
export class PostProcessManager {
    constructor(renderer, scene, camera, options = {}) {
        this.renderer = renderer;
        this.scene = scene;
        this.camera = camera;
        this.enabled = options.enabled !== false;
        this.allowCustomShaders = options.allowCustomShaders === true;
        this.destroyed = false;
        this.ownerToken = null;
        this.config = null;
        this.statusHandler = null;
        this.composer = null;
        this.renderPass = null;
        this.effectPass = null;
        this.effectPasses = [];
        this._pipelineConfigs = [];
        this.stackConfigs = null;
        this.stackFailures = [];
        this.outputPass = null;
        this.lastError = '';
        this.elapsedTime = 0;
        this.frame = 0;
        this.width = Math.max(1, Math.round(Number(options.width) || 1));
        this.height = Math.max(1, Math.round(Number(options.height) || 1));
        this.pixelRatio = Math.max(0.1, Number(options.pixelRatio) || 1);
        this._validateNextRender = false;
        this.withScenePortalsSuspended = typeof options.withScenePortalsSuspended === 'function'
            ? options.withScenePortalsSuspended
            : null;
        this.inputManager = new PostProcessInputManager(renderer, scene, camera, {
            width: this.width,
            height: this.height,
            pixelRatio: this.pixelRatio
        });
        this._classes = {
            EffectComposer: options.classes?.EffectComposer || EffectComposer,
            RenderPass: options.classes?.RenderPass || MultisampledSceneRenderPass,
            ShaderPass: options.classes?.ShaderPass || ResolutionScaledShaderPass || ShaderPass,
            OutputPass: options.classes?.OutputPass || PremultipliedAlphaOutputPass
        };
        this._usesDefaultRenderPass = !options.classes?.RenderPass;
    }

    setCamera(camera) {
        if (this.destroyed || !camera?.isCamera) return false;
        this.camera = camera;
        if (this.renderPass) this.renderPass.camera = camera;
        this.inputManager?.setCamera?.(camera);
        return true;
    }

    apply(ownerToken, value = {}, options = {}) {
        if (this.destroyed || ownerToken === null || ownerToken === undefined) return false;

        let config;
        try {
            config = normalizeCameraEffectConfig(value);
        } catch (error) {
            // A bad replacement owner must never leave the previous space's
            // camera effect visible. Same-owner edits retain the last working
            // pipeline until the author repairs the new value.
            if (this.ownerToken !== ownerToken) {
                this._disposePipeline();
                this.ownerToken = ownerToken;
                this.config = null;
                this.statusHandler = typeof options.onStatus === 'function'
                    ? options.onStatus
                    : null;
            }
            this._setError(error);
            return false;
        }

        this._disposePipeline();
        this.ownerToken = ownerToken;
        this.config = config;
        this.stackConfigs = null;
        this.statusHandler = typeof options.onStatus === 'function' ? options.onStatus : null;
        this.lastError = '';
        this.elapsedTime = 0;
        this.frame = 0;

        if (!this.enabled) {
            this._notifyStatus('ready', 'Space camera effects are disabled in your settings');
            return true;
        }
        if (!config.active) {
            this._notifyStatus('ready', '');
            return true;
        }
        if (this._isCustomShaderBlocked()) {
            this._notifyStatus('warning', CUSTOM_CAMERA_SHADER_DISABLED_MESSAGE);
            return true;
        }
        return this._createPipeline();
    }

    applyStack(ownerToken, rawPasses = [], options = {}) {
        if (this.destroyed || ownerToken === null || ownerToken === undefined) return false;
        const failures = [];
        const configs = [];
        const authoredPasses = Array.isArray(rawPasses) ? rawPasses : [];
        if (authoredPasses.length > 16) {
            failures.push({
                id: '@stack',
                error: `Post-process stacks support at most 16 passes; ${authoredPasses.length - 16} were ignored`
            });
        }
        for (const [index, raw] of authoredPasses.slice(0, 16).entries()) {
            if (raw?.enabled === false) continue;
            try {
                const config = normalizeCameraEffectConfig({
                    preset: raw?.preset || raw?.effect || 'none',
                    intensity: raw?.intensity ?? raw?.parameters?.intensity ?? 1,
                    fragmentBody: raw?.fragmentBody || raw?.parameters?.fragmentBody || ''
                });
                if (config.active) configs.push({
                    ...config,
                    id: String(raw?.id || `pass-${index}`).slice(0, 128),
                    order: Number.isFinite(Number(raw?.order)) ? Number(raw.order) : index,
                    resolutionScale: Math.min(1, Math.max(0.25,
                        Number(raw?.resolutionScale) || 1)),
                    inputs: effectInputs(config.preset, raw?.inputs),
                    parameters: effectParameterVector(config.preset, raw?.parameters),
                    color: effectColor(raw?.parameters?.color || raw?.color,
                        config.preset === 'depth-fog' ? '#7f8fa6' : '#000000'),
                    fusionGroup: String(raw?.fusionGroup || '').trim().slice(0, 64),
                    placement: raw?.placement === 'post-tone-map'
                        ? 'post-tone-map' : 'pre-tone-map'
                });
            } catch (error) {
                failures.push({
                    id: String(raw?.id || `pass-${index}`),
                    error: String(error?.message || error).slice(0, MAX_SHADER_ERROR_MESSAGE)
                });
            }
        }
        configs.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
        const compiledConfigs = fusePostProcessConfigs(configs);
        this._disposePipeline();
        this.ownerToken = ownerToken;
        this.config = compiledConfigs[0] || null;
        this.stackConfigs = compiledConfigs;
        this.stackFailures = failures;
        this.statusHandler = typeof options.onStatus === 'function' ? options.onStatus : null;
        this.lastError = failures.map((failure) => `${failure.id}: ${failure.error}`).join('; ');
        this.elapsedTime = 0;
        this.frame = 0;
        if (!this.enabled || !compiledConfigs.length) {
            this._notifyStatus(failures.length ? 'warning' : 'ready', this.lastError);
            return true;
        }
        if (compiledConfigs.some((config) => config.preset === 'custom'
            && config.trustedFused !== true) && !this.allowCustomShaders) {
            this._notifyStatus('warning', CUSTOM_CAMERA_SHADER_DISABLED_MESSAGE);
            return true;
        }
        return this._createPipeline();
    }

    reset(ownerToken) {
        if (this.destroyed || ownerToken === null || ownerToken === undefined
            || this.ownerToken !== ownerToken) return false;
        this._disposePipeline();
        this.ownerToken = null;
        this.config = null;
        this.stackConfigs = null;
        this.stackFailures = [];
        this.statusHandler = null;
        this.lastError = '';
        this.elapsedTime = 0;
        this.frame = 0;
        return true;
    }

    setEnabled(enabled) {
        const next = enabled !== false;
        if (this.destroyed || next === this.enabled) return this.enabled;
        this.enabled = next;
        this._disposePipeline();
        this.lastError = '';
        if (!next) {
            this._notifyStatus('ready', 'Space camera effects are disabled in your settings');
        } else if (this._isCustomShaderBlocked()) {
            this._notifyStatus('warning', CUSTOM_CAMERA_SHADER_DISABLED_MESSAGE);
        } else if (this.config?.active || this.stackConfigs?.length) {
            this._createPipeline();
        } else {
            this._notifyStatus('ready', '');
        }
        return this.enabled;
    }

    setAllowCustomShaders(allowed) {
        const next = allowed === true;
        if (this.destroyed || next === this.allowCustomShaders) {
            return this.allowCustomShaders;
        }
        this.allowCustomShaders = next;

        // Built-in presets are trusted, fixed source and remain independent of
        // this advanced local consent. Only a currently authored custom pass
        // needs to be torn down or retried.
        const usesCustom = this.stackConfigs?.some((config) =>
            config.preset === 'custom' && config.trustedFused !== true)
            || this.config?.preset === 'custom'
                && this.config.active
                && this.config.trustedFused !== true;
        if (!usesCustom) {
            return this.allowCustomShaders;
        }

        this._disposePipeline();
        this.lastError = '';
        if (!this.enabled) {
            this._notifyStatus('ready', 'Space camera effects are disabled in your settings');
        } else if (!this.allowCustomShaders) {
            this._notifyStatus('warning', CUSTOM_CAMERA_SHADER_DISABLED_MESSAGE);
        } else {
            this._createPipeline();
        }
        return this.allowCustomShaders;
    }

    setSize(width, height, pixelRatio = this.pixelRatio) {
        this.width = Math.max(1, Math.round(Number(width) || 1));
        this.height = Math.max(1, Math.round(Number(height) || 1));
        this.pixelRatio = Math.max(0.1, Number(pixelRatio) || 1);
        this.composer?.setPixelRatio?.(this.pixelRatio);
        this.composer?.setSize?.(this.width, this.height);
        this.inputManager?.setSize?.(this.width, this.height, this.pixelRatio);
        this._updateUniforms(0);
    }

    render(deltaTime = 0) {
        if (this.destroyed || !this.renderer || !this.scene || !this.camera) return false;
        if (this.renderer.xr?.isPresenting) {
            this.renderer.render(this.scene, this.camera);
            return false;
        }
        if (!this.enabled || !(this.config?.active || this.stackConfigs?.length)
            || !this.composer || !this.effectPasses.length) {
            this.renderer.render(this.scene, this.camera);
            return false;
        }

        const delta = Number.isFinite(Number(deltaTime))
            ? Math.max(0, Number(deltaTime))
            : 0;
        this.elapsedTime += delta;
        this.frame++;
        const renderInputs = () => this.inputManager?.render?.();
        if (this.withScenePortalsSuspended) {
            this.withScenePortalsSuspended(renderInputs);
        } else renderInputs();
        this._updateUniforms(delta);

        try {
            this._renderComposer(delta);
            return true;
        } catch (error) {
            this._disposePipeline();
            this._setError(error);
            // A pass can fail with a non-default render target still bound.
            // Restore the screen target before drawing the ordinary scene.
            this.renderer.setRenderTarget?.(null);
            this.renderer.render(this.scene, this.camera);
            return false;
        }
    }

    getStatus() {
        return {
            enabled: this.enabled,
            customShadersAllowed: this.allowCustomShaders,
            active: !!(this.enabled && this.config?.active && this.composer),
            preset: this.config?.preset || 'none',
            blocked: !!(this.enabled && this._isCustomShaderBlocked()),
            warning: this.enabled && this._isCustomShaderBlocked()
                ? CUSTOM_CAMERA_SHADER_DISABLED_MESSAGE
                : '',
            error: this.lastError,
            passes: this.effectPasses.length,
            configuredPasses: this.stackConfigs?.map((config) => config.id) || null,
            passFailures: [...(this.stackFailures || [])],
            inputs: this.inputManager?.getDiagnostics?.() || null
        };
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        this._disposePipeline();
        this.inputManager?.destroy?.();
        this.inputManager = null;
        this.ownerToken = null;
        this.config = null;
        this.stackConfigs = null;
        this.stackFailures = [];
        this.statusHandler = null;
        this.renderer = null;
        this.scene = null;
        this.camera = null;
        this.withScenePortalsSuspended = null;
    }

    _createPipeline() {
        let composer = null;
        let renderPass = null;
        let effectPass = null;
        const effectPasses = [];
        let outputPass = null;
        let hdrTarget = null;
        let pipelineConfigs = [];
        try {
            const Composer = this._classes.EffectComposer;
            const ScenePass = this._classes.RenderPass;
            const FullscreenPass = this._classes.ShaderPass;
            const FinalPass = this._classes.OutputPass;
            const samples = boundedPostProcessSampleCount(
                MAX_POST_PROCESS_MSAA_SAMPLES,
                this.renderer?.capabilities?.maxSamples
            );
            const usesMultisampledScenePass = this._usesDefaultRenderPass && samples > 0;
            hdrTarget = new THREE.WebGLRenderTarget(
                Math.max(1, Math.round(this.width * this.pixelRatio)),
                Math.max(1, Math.round(this.height * this.pixelRatio)),
                {
                    type: THREE.HalfFloatType,
                    format: THREE.RGBAFormat,
                    colorSpace: THREE.LinearSRGBColorSpace,
                    // The dedicated scene pass owns depth. Composer buffers
                    // only carry fullscreen color, unless an injected/plain
                    // RenderPass must draw the scene into them directly.
                    depthBuffer: !usesMultisampledScenePass,
                    stencilBuffer: false,
                    samples: 0
                }
            );
            composer = new Composer(this.renderer, hdrTarget);
            renderPass = this._usesDefaultRenderPass
                ? usesMultisampledScenePass
                    ? new ScenePass(this.scene, this.camera, { samples })
                    : new RenderPass(this.scene, this.camera)
                : new ScenePass(this.scene, this.camera);
            outputPass = new FinalPass();
            composer.addPass(renderPass);
            const configured = this.stackConfigs?.length ? this.stackConfigs : [this.config];
            const preTone = configured.filter((config) => config?.placement !== 'post-tone-map');
            const postTone = configured.filter((config) => config?.placement === 'post-tone-map');
            pipelineConfigs = [...preTone, ...postTone];
            const createEffectPass = (config, index) => {
                const fragmentShader = buildCameraEffectFragmentShader(config);
                const uniforms = {
                    tDiffuse: { value: null },
                    tGridDepth: { value: this.inputManager?.getTexture?.('depth') || null },
                    tGridNormal: { value: this.inputManager?.getTexture?.('normal') || null },
                    tGridMotion: { value: this.inputManager?.getTexture?.('motion') || null },
                    uTime: { value: this.elapsedTime },
                    uDeltaTime: { value: 0 },
                    uFrame: { value: this.frame },
                    uResolution: {
                        value: new THREE.Vector2(
                            this.width * this.pixelRatio,
                            this.height * this.pixelRatio
                        )
                    },
                    uCameraNear: { value: Number(this.camera?.near) || 0.1 },
                    uCameraFar: { value: Number(this.camera?.far) || 1000 },
                    uIntensity: { value: config.intensity },
                    uEffectParams: { value: config.parameters?.clone?.() || new THREE.Vector4() },
                    uEffectColor: { value: config.color?.clone?.() || new THREE.Color('#000000') }
                };
                const pass = new FullscreenPass({
                    name: `GridCameraEffect:${config.id || index}`,
                    uniforms,
                    vertexShader: FULLSCREEN_VERTEX_SHADER,
                    fragmentShader
                });
                pass.setResolutionScale?.(config.resolutionScale);
                pass.setSize?.(
                    this.width * this.pixelRatio,
                    this.height * this.pixelRatio
                );
                effectPasses.push(pass);
                return pass;
            };
            for (const [index, config] of preTone.entries()) {
                composer.addPass(createEffectPass(config, index));
            }
            effectPass = effectPasses[0] || null;
            composer.addPass(outputPass);
            for (const [index, config] of postTone.entries()) {
                composer.addPass(createEffectPass(config, preTone.length + index));
            }
            effectPass ||= effectPasses[0] || null;
            composer.setPixelRatio?.(this.pixelRatio);
            composer.setSize?.(this.width, this.height);
            const requirements = [...new Set(pipelineConfigs.flatMap((config) => config.inputs || []))];
            const inputScale = Math.max(0.25, ...pipelineConfigs
                .filter((config) => config.inputs?.some((input) => input !== 'color'))
                .map((config) => config.resolutionScale || 1));
            this.inputManager?.setRequirements?.(requirements, inputScale);
        } catch (error) {
            for (const pass of effectPasses) pass?.dispose?.();
            outputPass?.dispose?.();
            renderPass?.dispose?.();
            composer?.dispose?.();
            if (!composer) hdrTarget?.dispose?.();
            this._setError(error);
            return false;
        }

        this.composer = composer;
        this.renderPass = renderPass;
        this.effectPass = effectPass;
        this.effectPasses = effectPasses;
        this._pipelineConfigs = pipelineConfigs;
        this.outputPass = outputPass;
        this._validateNextRender = true;
        this._updateUniforms(0);
        this._notifyStatus('ready', '');
        return true;
    }

    _renderComposer(deltaTime) {
        this._validateEffectPasses();
        this.composer.render(deltaTime);
    }

    _validateEffectPasses() {
        if (!this._validateNextRender) return;
        this._validateNextRender = false;
        if (!this.renderer?.debug) return;

        const debug = this.renderer.debug;
        const previousHandler = debug.onShaderError;
        const previousRenderTarget = this.renderer.getRenderTarget?.() ?? null;
        const errors = [];
        for (const [index, pass] of this.effectPasses.entries()) {
            if (typeof pass?.render !== 'function' || pass.enabled === false) continue;
            let capturedError = null;
            const capture = (gl, program, vertexShader, fragmentShader) => {
                capturedError ||= new Error(shaderErrorText(
                    gl, program, vertexShader, fragmentShader));
                try { previousHandler?.(gl, program, vertexShader, fragmentShader); } catch { /* diagnostic only */ }
            };
            debug.onShaderError = capture;
            try {
                pass.render(
                    this.renderer,
                    this.composer.writeBuffer,
                    this.composer.readBuffer,
                    0,
                    false
                );
            } catch (error) {
                capturedError ||= error;
            } finally {
                if (debug.onShaderError === capture) debug.onShaderError = previousHandler;
            }
            if (!capturedError) {
                this.renderer.setRenderTarget?.(previousRenderTarget);
                continue;
            }
            if (index < this.effectPasses.length - 1) {
                this.renderer.setRenderTarget?.(previousRenderTarget);
            }
            pass.enabled = false;
            const config = this._pipelineConfigs?.[index]
                || (this.stackConfigs?.length ? this.stackConfigs : [this.config])[index];
            const failure = {
                id: config?.id || `pass-${index}`,
                error: String(capturedError?.message || capturedError).slice(0, MAX_SHADER_ERROR_MESSAGE)
            };
            this.stackFailures = [
                ...(this.stackFailures || []).filter((item) => item.id !== failure.id),
                failure
            ];
            errors.push(capturedError);
        }
        debug.onShaderError = previousHandler;
        if (errors.length) {
            this.lastError = this.stackFailures
                .map((failure) => `${failure.id}: ${failure.error}`).join('; ');
            if (this.effectPasses.every((pass) => pass.enabled === false)) throw errors[0];
            this.renderer.setRenderTarget?.(previousRenderTarget);
            this._notifyStatus('warning', this.lastError);
        }
    }

    _isCustomShaderBlocked() {
        const usesCustom = this.stackConfigs?.some((config) =>
            config.preset === 'custom' && config.active && config.trustedFused !== true)
            || this.config?.preset === 'custom'
                && this.config.active
                && this.config.trustedFused !== true;
        return !!usesCustom && !this.allowCustomShaders;
    }

    _updateUniforms(deltaTime) {
        const configs = this._pipelineConfigs?.length
            ? this._pipelineConfigs
            : this.stackConfigs?.length ? this.stackConfigs : [this.config];
        for (const [index, pass] of this.effectPasses.entries()) {
            const uniforms = pass?.uniforms;
            if (!uniforms) continue;
            if (uniforms.uTime) uniforms.uTime.value = this.elapsedTime;
            if (uniforms.uDeltaTime) uniforms.uDeltaTime.value = deltaTime;
            if (uniforms.uFrame) uniforms.uFrame.value = this.frame;
            if (uniforms.uResolution?.value?.set) {
                const scale = configs[index]?.resolutionScale || 1;
                uniforms.uResolution.value.set(
                    this.width * this.pixelRatio * scale,
                    this.height * this.pixelRatio * scale
                );
            }
            if (uniforms.uCameraNear) uniforms.uCameraNear.value = Number(this.camera?.near) || 0.1;
            if (uniforms.uCameraFar) uniforms.uCameraFar.value = Number(this.camera?.far) || 1000;
            if (uniforms.uIntensity) uniforms.uIntensity.value = configs[index]?.intensity ?? 1;
            if (uniforms.uEffectParams && configs[index]?.parameters) {
                uniforms.uEffectParams.value.copy?.(configs[index].parameters);
            }
            if (uniforms.uEffectColor && configs[index]?.color) {
                uniforms.uEffectColor.value.copy?.(configs[index].color);
            }
            if (uniforms.tGridDepth) {
                uniforms.tGridDepth.value = this.inputManager?.getTexture?.('depth') || null;
            }
            if (uniforms.tGridNormal) {
                uniforms.tGridNormal.value = this.inputManager?.getTexture?.('normal') || null;
            }
            if (uniforms.tGridMotion) {
                uniforms.tGridMotion.value = this.inputManager?.getTexture?.('motion') || null;
            }
        }
    }

    _disposePipeline() {
        const composer = this.composer;
        const renderPass = this.renderPass;
        const effectPasses = [...this.effectPasses];
        const outputPass = this.outputPass;
        this.composer = null;
        this.renderPass = null;
        this.effectPass = null;
        this.effectPasses = [];
        this._pipelineConfigs = [];
        this.outputPass = null;
        this._validateNextRender = false;
        this.inputManager?.setRequirements?.([], 1);
        for (const pass of effectPasses) pass?.dispose?.();
        outputPass?.dispose?.();
        renderPass?.dispose?.();
        composer?.dispose?.();
    }

    _setError(error) {
        this.lastError = String(error?.message || error || 'Camera effect failed')
            .slice(0, MAX_SHADER_ERROR_MESSAGE);
        this._notifyStatus('error', this.lastError);
    }

    _notifyStatus(state, message) {
        try { this.statusHandler?.(state, String(message || '')); } catch { /* component was replaced */ }
    }
}
