import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';

export const MAX_CUSTOM_FRAGMENT_BODY_BYTES = 16 * 1024;

export const CAMERA_EFFECT_PRESETS = Object.freeze([
    Object.freeze({ value: 'none', label: 'None' }),
    Object.freeze({ value: 'vignette', label: 'Vignette' }),
    Object.freeze({ value: 'grayscale', label: 'Grayscale' }),
    Object.freeze({ value: 'sepia', label: 'Sepia' }),
    Object.freeze({ value: 'pixelate', label: 'Pixelate' }),
    Object.freeze({ value: 'scanlines', label: 'Scanlines' }),
    Object.freeze({ value: 'chromatic-aberration', label: 'Chromatic Aberration' }),
    Object.freeze({ value: 'custom', label: 'Custom GLSL' })
]);

const CAMERA_EFFECT_PRESET_IDS = new Set(CAMERA_EFFECT_PRESETS.map(({ value }) => value));
const MAX_SHADER_ERROR_MESSAGE = 2000;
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
        color = texture2D(tDiffuse, clamp(gridPixelUv, vec2(0.0), vec2(1.0)));
    `,
    scanlines: /* glsl */`
        float gridScanline = 0.82 + 0.18 * sin((uv.y * uResolution.y + uTime * 24.0) * 3.14159265);
        color.rgb *= gridScanline;
    `,
    'chromatic-aberration': /* glsl */`
        vec2 gridOffset = vec2(0.006, 0.0);
        color.r = texture2D(tDiffuse, clamp(uv + gridOffset, vec2(0.0), vec2(1.0))).r;
        color.b = texture2D(tDiffuse, clamp(uv - gridOffset, vec2(0.0), vec2(1.0))).b;
    `
});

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
        uniform float uTime;
        uniform float uDeltaTime;
        uniform float uFrame;
        uniform vec2 uResolution;
        uniform float uCameraNear;
        uniform float uCameraFar;
        uniform float uIntensity;

        varying vec2 vUv;

        void main() {
            vec2 uv = clamp(vUv, vec2(0.0), vec2(1.0));
            vec4 originalColor = texture2D(tDiffuse, uv);
            vec4 color = originalColor;

            ${body}

            gl_FragColor = mix(
                texture2D(tDiffuse, clamp(vUv, vec2(0.0), vec2(1.0))),
                color,
                clamp(uIntensity, 0.0, 1.0)
            );
        }
    `;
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
        this.outputPass = null;
        this.lastError = '';
        this.elapsedTime = 0;
        this.frame = 0;
        this.width = Math.max(1, Math.round(Number(options.width) || 1));
        this.height = Math.max(1, Math.round(Number(options.height) || 1));
        this.pixelRatio = Math.max(0.1, Number(options.pixelRatio) || 1);
        this._validateNextRender = false;
        this._classes = {
            EffectComposer: options.classes?.EffectComposer || EffectComposer,
            RenderPass: options.classes?.RenderPass || RenderPass,
            ShaderPass: options.classes?.ShaderPass || ShaderPass,
            OutputPass: options.classes?.OutputPass || OutputPass
        };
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

    reset(ownerToken) {
        if (this.destroyed || ownerToken === null || ownerToken === undefined
            || this.ownerToken !== ownerToken) return false;
        this._disposePipeline();
        this.ownerToken = null;
        this.config = null;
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
        } else if (this.config?.active) {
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
        if (this.config?.preset !== 'custom' || !this.config.active) {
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
        this._updateUniforms(0);
    }

    render(deltaTime = 0) {
        if (this.destroyed || !this.renderer || !this.scene || !this.camera) return false;
        if (!this.enabled || !this.config?.active || !this.composer || !this.effectPass) {
            this.renderer.render(this.scene, this.camera);
            return false;
        }

        const delta = Number.isFinite(Number(deltaTime))
            ? Math.max(0, Number(deltaTime))
            : 0;
        this.elapsedTime += delta;
        this.frame++;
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
            error: this.lastError
        };
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        this._disposePipeline();
        this.ownerToken = null;
        this.config = null;
        this.statusHandler = null;
        this.renderer = null;
        this.scene = null;
        this.camera = null;
    }

    _createPipeline() {
        let composer = null;
        let renderPass = null;
        let effectPass = null;
        let outputPass = null;
        try {
            const fragmentShader = buildCameraEffectFragmentShader(this.config);
            const uniforms = {
                tDiffuse: { value: null },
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
                uIntensity: { value: this.config.intensity }
            };
            const Composer = this._classes.EffectComposer;
            const ScenePass = this._classes.RenderPass;
            const FullscreenPass = this._classes.ShaderPass;
            const FinalPass = this._classes.OutputPass;
            composer = new Composer(this.renderer);
            renderPass = new ScenePass(this.scene, this.camera);
            effectPass = new FullscreenPass({
                name: 'GridCameraEffect',
                uniforms,
                vertexShader: FULLSCREEN_VERTEX_SHADER,
                fragmentShader
            });
            outputPass = new FinalPass();
            composer.addPass(renderPass);
            composer.addPass(effectPass);
            composer.addPass(outputPass);
            composer.setPixelRatio?.(this.pixelRatio);
            composer.setSize?.(this.width, this.height);
        } catch (error) {
            effectPass?.dispose?.();
            outputPass?.dispose?.();
            renderPass?.dispose?.();
            composer?.dispose?.();
            this._setError(error);
            return false;
        }

        this.composer = composer;
        this.renderPass = renderPass;
        this.effectPass = effectPass;
        this.outputPass = outputPass;
        this._validateNextRender = true;
        this._updateUniforms(0);
        this._notifyStatus('ready', '');
        return true;
    }

    _renderComposer(deltaTime) {
        this._validateEffectPass();
        this.composer.render(deltaTime);
    }

    _validateEffectPass() {
        if (!this._validateNextRender) return;
        this._validateNextRender = false;
        if (!this.renderer?.debug || typeof this.effectPass?.render !== 'function') return;

        const debug = this.renderer.debug;
        const previousHandler = debug.onShaderError;
        const previousRenderTarget = this.renderer.getRenderTarget?.() ?? null;
        let capturedError = null;
        const capture = (gl, program, vertexShader, fragmentShader) => {
            capturedError ||= new Error(shaderErrorText(
                gl, program, vertexShader, fragmentShader));
            try { previousHandler?.(gl, program, vertexShader, fragmentShader); } catch { /* diagnostic only */ }
        };
        debug.onShaderError = capture;
        try {
            // Compile and draw only the fullscreen camera material into an
            // offscreen composer buffer. Shader errors raised later by the
            // scene's RenderPass therefore remain scene-material diagnostics
            // and cannot disable a valid camera effect.
            this.effectPass.render(
                this.renderer,
                this.composer.writeBuffer,
                this.composer.readBuffer,
                0,
                false
            );
        } finally {
            if (debug.onShaderError === capture) debug.onShaderError = previousHandler;
            // A captured compile error is handled by render()'s direct-path
            // fallback, which restores the screen target once. Successful
            // validation returns to the caller's prior target immediately.
            if (!capturedError) this.renderer.setRenderTarget?.(previousRenderTarget);
        }
        if (capturedError) throw capturedError;
    }

    _isCustomShaderBlocked() {
        return this.config?.preset === 'custom'
            && this.config.active
            && !this.allowCustomShaders;
    }

    _updateUniforms(deltaTime) {
        const uniforms = this.effectPass?.uniforms;
        if (!uniforms) return;
        if (uniforms.uTime) uniforms.uTime.value = this.elapsedTime;
        if (uniforms.uDeltaTime) uniforms.uDeltaTime.value = deltaTime;
        if (uniforms.uFrame) uniforms.uFrame.value = this.frame;
        if (uniforms.uResolution?.value?.set) {
            uniforms.uResolution.value.set(
                this.width * this.pixelRatio,
                this.height * this.pixelRatio
            );
        }
        if (uniforms.uCameraNear) uniforms.uCameraNear.value = Number(this.camera?.near) || 0.1;
        if (uniforms.uCameraFar) uniforms.uCameraFar.value = Number(this.camera?.far) || 1000;
        if (uniforms.uIntensity) uniforms.uIntensity.value = this.config?.intensity ?? 1;
    }

    _disposePipeline() {
        const composer = this.composer;
        const renderPass = this.renderPass;
        const effectPass = this.effectPass;
        const outputPass = this.outputPass;
        this.composer = null;
        this.renderPass = null;
        this.effectPass = null;
        this.outputPass = null;
        this._validateNextRender = false;
        effectPass?.dispose?.();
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
