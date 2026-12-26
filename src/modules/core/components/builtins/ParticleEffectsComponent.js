// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { isSerializedColor, splitSerializedColor } from '../../../../core/color.js';
import {
    evaluateSanitizedCurve,
    sanitizeCurve,
    sanitizeGradient
} from '../PropertyValues.js';
import {
    createDirectionGizmo,
    createWireBoxGizmo,
    createWireSphereGizmo,
    disposeComponentGizmo
} from '../ComponentGizmos.js';
import {
    createSharedPlaybackReplication,
    createSharedPlaybackState,
    reanchorSharedPlaybackDelta,
    requestSharedPlaybackCommand,
    resolveSharedPlaybackState,
    sharedPlaybackDelta,
    sharedPlaybackResolveNow,
    sharedPlaybackSampleClock,
    usesSharedPlayback
} from '../SharedPlaybackReplication.js';

export const MAX_PARTICLE_COUNT = 5000;
export const COLOR_LUT_SIZE = 64;
export const MAX_PARTICLE_SEED = 0x7fffffff;
export const FIXED_SIMULATION_STEP = 1 / 60;

const MAX_PREWARM_STEPS = 240;
const MAX_SCHEDULED_BURSTS_PER_FRAME = 16;
const MAX_FIXED_STEPS_PER_FRAME = 30;
const MAX_DISTANCE_PARTICLES_PER_FRAME = 512;
const MAX_FIXED_MOTION_SEGMENTS = 256;
const MAX_SHARED_PARTICLE_CATCHUP_SECONDS = MAX_PREWARM_STEPS * FIXED_SIMULATION_STEP;
const DEFAULT_PARTICLE_SEED = 12345;
const DEFAULT_START_COLOR = '#fff59d';
const DEFAULT_END_COLOR = '#ff5722';
const DEFAULT_START_SIZE = 0.08;
const DEFAULT_END_SIZE = 0.015;
const EMITTER_SHAPES = ['point', 'sphere', 'hemisphere', 'box', 'circle', 'cone'];
export const PARTICLE_BLENDING_OPTIONS = Object.freeze([
    Object.freeze({ value: 'normal', label: 'Normal (alpha)' }),
    Object.freeze({ value: 'additive', label: 'Additive (glow)' }),
    Object.freeze({ value: 'subtractive', label: 'Subtractive (darken)' }),
    Object.freeze({ value: 'multiply', label: 'Multiply (tint)' })
]);
const PARTICLE_BLENDING_SETTINGS = new Map([
    ['normal', { three: THREE.NormalBlending, shaderColorMode: 0 }],
    ['additive', { three: THREE.AdditiveBlending, shaderColorMode: 0 }],
    // Three's subtractive and multiply factors do not use source alpha for
    // their RGB result. The shader color modes below fold particle/texture
    // alpha into RGB so soft edges, gradients, and fade-out remain effective.
    ['subtractive', { three: THREE.SubtractiveBlending, shaderColorMode: 1 }],
    ['multiply', { three: THREE.MultiplyBlending, shaderColorMode: 2 }]
]);
// Shapes whose particles travel along the authored direction cone; radial
// shapes (sphere/hemisphere/circle) instead emit outward from their surface.
const DIRECTIONAL_SHAPES = ['point', 'cone', 'box'];
const RADIUS_SHAPES = ['sphere', 'hemisphere', 'circle', 'cone'];

function finiteNumber(value, fallback, min = -Infinity, max = Infinity) {
    const numeric = value === null || (typeof value === 'string' && value.trim() === '')
        ? NaN
        : Number(value);
    return Number.isFinite(numeric) ? THREE.MathUtils.clamp(numeric, min, max) : fallback;
}

function integer(value, fallback, min, max) {
    return Math.round(finiteNumber(value, fallback, min, max));
}

function particleBlending(value) {
    return PARTICLE_BLENDING_SETTINGS.has(value) ? value : 'normal';
}

function seedFromComponentId(value) {
    const text = String(value || 'particle-effects');
    let hash = 0x811c9dc5;
    for (let index = 0; index < text.length; index++) {
        hash ^= text.charCodeAt(index);
        hash = Math.imul(hash, 0x01000193);
    }
    return hash >>> 1;
}

function legacyColorStops(properties) {
    return [
        {
            t: 0,
            color: isSerializedColor(properties?.startColor)
                ? properties.startColor
                : DEFAULT_START_COLOR
        },
        {
            t: 1,
            color: isSerializedColor(properties?.endColor)
                ? properties.endColor
                : DEFAULT_END_COLOR
        }
    ];
}

function legacySizeKeys(properties) {
    return [
        { t: 0, v: finiteNumber(properties?.startSize, DEFAULT_START_SIZE, 0.001, 100) },
        { t: 1, v: finiteNumber(properties?.endSize, DEFAULT_END_SIZE, 0.001, 100) }
    ];
}

/**
 * Sample a gradient into a flat RGBA lookup table. Stops are decoded with
 * THREE.Color (so hex values land in the working color space) and segments
 * are interpolated linearly in that space, exactly matching the legacy
 * startColor→endColor `Color.lerp`. Because lookups also interpolate between
 * adjacent samples, a two-stop gradient reproduces the v1 ramp bit-for-bit.
 */
export function buildParticleColorLUT(stops, size = COLOR_LUT_SIZE) {
    const source = Array.isArray(stops) && stops.length
        ? stops
        : [{ t: 0, color: '#ffffff' }];
    const parsed = source.map((stop) => {
        const split = splitSerializedColor(stop.color, '#ffffff');
        return {
            t: THREE.MathUtils.clamp(finiteNumber(stop.t, 0, 0, 1), 0, 1),
            color: new THREE.Color(split.rgb),
            alpha: split.alpha
        };
    });
    const samples = Math.max(2, integer(size, COLOR_LUT_SIZE, 2, 512));
    const lut = new Float32Array(samples * 4);
    const scratch = new THREE.Color();
    for (let index = 0; index < samples; index++) {
        const t = index / (samples - 1);
        let from = parsed[0];
        let to = parsed[parsed.length - 1];
        if (t > from.t && t < to.t) {
            for (let stop = 0; stop < parsed.length - 1; stop++) {
                if (t >= parsed[stop].t && t <= parsed[stop + 1].t) {
                    from = parsed[stop];
                    to = parsed[stop + 1];
                    break;
                }
            }
        } else if (t <= from.t) {
            to = from;
        } else {
            from = to;
        }
        const span = to.t - from.t;
        const u = span > 1e-9 ? (t - from.t) / span : 0;
        scratch.copy(from.color).lerp(to.color, u);
        const offset = index * 4;
        lut[offset] = scratch.r;
        lut[offset + 1] = scratch.g;
        lut[offset + 2] = scratch.b;
        lut[offset + 3] = from.alpha + (to.alpha - from.alpha) * u;
    }
    return lut;
}

export function sampleParticleColorLUT(lut, t, out) {
    const count = lut.length / 4;
    const scaled = THREE.MathUtils.clamp(Number.isFinite(t) ? t : 0, 0, 1) * (count - 1);
    const index = Math.floor(scaled);
    const next = Math.min(count - 1, index + 1);
    const u = scaled - index;
    const a = index * 4;
    const b = next * 4;
    out.r = lut[a] + (lut[b] - lut[a]) * u;
    out.g = lut[a + 1] + (lut[b + 1] - lut[a + 1]) * u;
    out.b = lut[a + 2] + (lut[b + 2] - lut[a + 2]) * u;
    out.a = lut[a + 3] + (lut[b + 3] - lut[a + 3]) * u;
    return out;
}

/**
 * Resolve authored properties into an immutable per-config simulation plan.
 * Legacy (un-migrated v1) property shapes remain accepted as fallbacks so a
 * runtime handed raw v1 data still renders exactly like version 1 did.
 */
export function resolveParticleEmitterConfig(properties = {}) {
    const gravitySource = properties.gravity;
    const gravity = gravitySource && typeof gravitySource === 'object'
        ? {
            x: finiteNumber(gravitySource.x, 0, -1000, 1000),
            y: finiteNumber(gravitySource.y, 0, -1000, 1000),
            z: finiteNumber(gravitySource.z, 0, -1000, 1000)
        }
        : { x: 0, y: finiteNumber(gravitySource, -1.5, -1000, 1000), z: 0 };

    let directionX = finiteNumber(properties.directionX, 0, -1, 1);
    let directionY = finiteNumber(properties.directionY, 1, -1, 1);
    let directionZ = finiteNumber(properties.directionZ, 0, -1, 1);
    const directionLength = Math.hypot(directionX, directionY, directionZ);
    if (directionLength < 1e-4) {
        directionX = 0;
        directionY = 1;
        directionZ = 0;
    } else {
        directionX /= directionLength;
        directionY /= directionLength;
        directionZ /= directionLength;
    }

    const boxSource = properties.boxSize && typeof properties.boxSize === 'object'
        ? properties.boxSize
        : {};
    const gradientStops = sanitizeGradient(properties.colorOverLife);
    const sizeKeys = sanitizeCurve(properties.sizeOverLife);
    return {
        autoplay: properties.autoplay === true,
        seed: integer(properties.seed, DEFAULT_PARTICLE_SEED, 0, MAX_PARTICLE_SEED),
        simulationMode: properties.simulationMode === 'fixed' ? 'fixed' : 'frame',
        playbackSpeed: finiteNumber(properties.playbackSpeed, 1, 0, 4),
        rate: finiteNumber(properties.rate, 20, 0, 1000),
        rateOverDistance: finiteNumber(properties.rateOverDistance, 0, 0, 1000),
        maxParticles: integer(properties.maxParticles, 256, 1, MAX_PARTICLE_COUNT),
        burstCount: integer(properties.burstCount, 24, 1, MAX_PARTICLE_COUNT),
        lifetime: finiteNumber(properties.lifetime, 2, 0.05, 120),
        lifetimeVariance: finiteNumber(properties.lifetimeVariance, 0.2, 0, 1),
        speed: finiteNumber(properties.speed, 1.5, 0, 1000),
        speedVariance: finiteNumber(properties.speedVariance, 0.25, 0, 1),
        spread: THREE.MathUtils.degToRad(finiteNumber(properties.spread, 35, 0, 180)),
        gravity,
        damping: finiteNumber(properties.damping, 0, 0, 10),
        noiseStrength: finiteNumber(properties.noiseStrength, 0, 0, 100),
        noiseFrequency: finiteNumber(properties.noiseFrequency, 1, 0.1, 10),
        direction: { x: directionX, y: directionY, z: directionZ },
        shape: EMITTER_SHAPES.includes(properties.shape) ? properties.shape : 'point',
        shapeRadius: finiteNumber(properties.shapeRadius, 0.5, 0, 1000),
        radiusThickness: finiteNumber(properties.radiusThickness, 1, 0, 1),
        arc: THREE.MathUtils.degToRad(finiteNumber(properties.arc, 360, 0, 360)),
        boxSize: {
            x: finiteNumber(boxSource.x, 1, 0, 1000),
            y: finiteNumber(boxSource.y, 1, 0, 1000),
            z: finiteNumber(boxSource.z, 1, 0, 1000)
        },
        colorLUT: buildParticleColorLUT(
            gradientStops.length ? gradientStops : sanitizeGradient(legacyColorStops(properties))
        ),
        // Absent means raw v1 data that always faded; migrated/new components
        // carry an explicit boolean.
        fadeOut: properties.fadeOut === undefined ? true : properties.fadeOut === true,
        sizeCurve: sizeKeys.length ? sizeKeys : sanitizeCurve(legacySizeKeys(properties)),
        startRotation: THREE.MathUtils.degToRad(
            finiteNumber(properties.startRotation, 0, 0, 360)
        ),
        rotationSpeed: THREE.MathUtils.degToRad(
            finiteNumber(properties.rotationSpeed, 0, -3600, 3600)
        ),
        rotationSpeedVariance: finiteNumber(properties.rotationSpeedVariance, 0, 0, 1),
        blending: particleBlending(properties.blending),
        texture: properties.texture && typeof properties.texture === 'object'
            ? properties.texture
            : null,
        tilesX: integer(properties.tilesX, 1, 1, 16),
        tilesY: integer(properties.tilesY, 1, 1, 16),
        frameOverLife: properties.frameOverLife !== false,
        simulationSpace: properties.simulationSpace === 'world' ? 'world' : 'local',
        duration: finiteNumber(properties.duration, 0, 0, 3600),
        looping: properties.looping !== false,
        startDelay: finiteNumber(properties.startDelay, 0, 0, 60),
        burstInterval: finiteNumber(properties.burstInterval, 0, 0, 3600),
        prewarm: properties.prewarm === true,
        offset: {
            x: finiteNumber(properties.offsetX, 0, -10000, 10000),
            y: finiteNumber(properties.offsetY, 0, -10000, 10000),
            z: finiteNumber(properties.offsetZ, 0, -10000, 10000)
        },
        showGizmo: properties.showGizmo === true,
        showVolume: properties.showVolume === true
    };
}

const VERTEX_SHADER = `
attribute float aSize;
attribute float aAlpha;
attribute float aAngle;
attribute float aProgress;
varying vec3 vColor;
varying float vAlpha;
varying float vAngle;
varying float vProgress;
void main() {
    vColor = color;
    vAlpha = aAlpha;
    vAngle = aAngle;
    vProgress = aProgress;
    vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
    gl_PointSize = max(1.0, aSize * (300.0 / max(0.1, -mvPosition.z)));
    gl_Position = projectionMatrix * mvPosition;
}`;

const FRAGMENT_SHADER = `
uniform sampler2D uTexture;
uniform float uUseTexture;
uniform vec2 uTiles;
uniform float uFrameOverLife;
uniform float uBlendColorMode;
varying vec3 vColor;
varying float vAlpha;
varying float vAngle;
varying float vProgress;
void main() {
    vec2 centered = gl_PointCoord - vec2(0.5);
    float rotationCos = cos(vAngle);
    float rotationSin = sin(vAngle);
    vec2 rotated = vec2(
        centered.x * rotationCos - centered.y * rotationSin,
        centered.x * rotationSin + centered.y * rotationCos
    ) + vec2(0.5);
    vec4 base;
    if (uUseTexture > 0.5) {
        if (rotated.x < 0.0 || rotated.x > 1.0 || rotated.y < 0.0 || rotated.y > 1.0) discard;
        float frameCount = uTiles.x * uTiles.y;
        float frame = uFrameOverLife > 0.5
            ? min(floor(vProgress * frameCount), frameCount - 1.0)
            : 0.0;
        float column = mod(frame, uTiles.x);
        float row = floor(frame / uTiles.x);
        vec2 tileUv = vec2(rotated.x, 1.0 - rotated.y);
        base = texture2D(uTexture, (vec2(column, uTiles.y - 1.0 - row) + tileUv) / uTiles);
    } else {
        float distanceToCenter = length(centered);
        if (distanceToCenter > 0.5) discard;
        float softEdge = 1.0 - smoothstep(0.36, 0.5, distanceToCenter);
        base = vec4(1.0, 1.0, 1.0, softEdge);
    }
    vec4 particleColor = vec4(vColor * base.rgb, vAlpha * base.a);
    if (particleColor.a < 0.001) discard;
    if (uBlendColorMode > 1.5) {
        // Multiply uses source RGB as the destination factor. Blend toward
        // white as alpha falls so a transparent particle has no visual effect.
        particleColor.rgb = mix(vec3(1.0), particleColor.rgb, particleColor.a);
        // Three applies the multiply factor to RGBA. An opaque source alpha
        // preserves the destination alpha while encoded RGB still carries the
        // particle's authored opacity.
        particleColor.a = 1.0;
    } else if (uBlendColorMode > 0.5) {
        // Subtractive uses one-minus-source-color as the destination factor.
        // Scaling source RGB by alpha keeps soft edges and fade-out gradual.
        particleColor.rgb *= particleColor.a;
    }
    gl_FragColor = particleColor;
}`;

export class ParticleEffectsComponentRuntime {
    constructor(context) {
        this.context = context;
        this.object = context.object;
        this.points = null;
        this.geometry = null;
        this.material = null;
        this.directionGizmo = null;
        this.volumeGizmo = null;
        this.particles = [];
        this.pool = [];
        this.emitting = false;
        this.paused = false;
        this.emissionAccumulator = 0;
        this.distanceEmissionAccumulator = 0;
        this.destroyed = false;
        this.needsUpdate = true;
        this.texture = null;
        this.textureGeneration = 0;
        this.textureReferenceId = null;
        this.pendingReferenceIds = new Set();
        this.pendingObjectUrls = new Set();
        this._config = null;
        this._capacity = 0;
        this._lastFlushCount = 0;
        this._worldSpaceActive = false;
        this._emissionElapsed = 0;
        this._delayRemaining = 0;
        this._burstTimer = 0;
        this._fixedAccumulator = 0;
        this._randomState = DEFAULT_PARTICLE_SEED;
        this._hasEmitterWorldPosition = false;
        this._fixedMotionSegments = [];
        this._fixedMotionSegmentPool = [];
        this._hasFixedEmitterPosition = false;
        this._distanceParticlesRemainingThisFrame = MAX_DISTANCE_PARTICLES_PER_FRAME;
        this._distanceActiveStart = 0;
        this._distanceActiveEnd = 0;
        this._positions = null;
        this._colors = null;
        this._sizes = null;
        this._alphas = null;
        this._angles = null;
        this._progressValues = null;
        this._direction = new THREE.Vector3();
        this._rotation = new THREE.Quaternion();
        this._up = new THREE.Vector3(0, 1, 0);
        this._spawnPosition = new THREE.Vector3();
        this._spawnVelocity = new THREE.Vector3();
        this._worldPosition = new THREE.Vector3();
        this._worldQuaternion = new THREE.Quaternion();
        this._worldScale = new THREE.Vector3(1, 1, 1);
        this._lastEmitterWorldPosition = new THREE.Vector3();
        this._currentEmitterWorldPosition = new THREE.Vector3();
        this._matrixEmitterWorldPosition = new THREE.Vector3();
        this._interpolatedEmitterWorldPosition = new THREE.Vector3();
        this._motionStartWorldPosition = new THREE.Vector3();
        this._motionEndWorldPosition = new THREE.Vector3();
        this._motionChunkStart = new THREE.Vector3();
        this._motionChunkEnd = new THREE.Vector3();
        this._activeMotionStart = new THREE.Vector3();
        this._activeMotionEnd = new THREE.Vector3();
        this._fixedEmitterWorldPosition = new THREE.Vector3();
        this._lutSample = { r: 1, g: 1, b: 1, a: 1 };
        this.sharedElapsed = 0;
        this.sharedSimulatedElapsed = 0;
        this.sharedCycle = 0;
        this.transportRevision = 0;
        this.lastSharedAction = { name: 'reset', args: {} };
        this.lastSharedActionAt = 0;
        this.replicationInitialized = false;
        this.hasReplicatedState = false;
        this.sharedClockTracker = {};
    }

    start() {
        if (!this.object?.mesh?.add) throw new Error('This object has no visual root for particles');
        const component = this.context.getComponent();
        const config = this._rebuildConfig(component);
        this._resetRandom(config.seed);
        this._allocateGeometry(config.maxParticles);
        this.material = new THREE.ShaderMaterial({
            vertexShader: VERTEX_SHADER,
            fragmentShader: FRAGMENT_SHADER,
            uniforms: {
                uTexture: { value: null },
                uUseTexture: { value: 0 },
                uTiles: { value: new THREE.Vector2(1, 1) },
                uFrameOverLife: { value: 1 },
                uBlendColorMode: { value: 0 }
            },
            vertexColors: true,
            transparent: true,
            depthTest: true,
            depthWrite: false,
            blending: THREE.NormalBlending,
            toneMapped: false
        });
        this.points = new THREE.Points(this.geometry, this.material);
        this.points.name = `grid-particle-effect:${component.id}`;
        this.points.userData.entityId = this.object.id;
        this.points.userData.componentId = component.id;
        this.points.userData.materialSurfaceIgnore = true;
        this.points.frustumCulled = false;
        this._applyPlacement(config, component);
        this._resetEmitterMotion(config);
        this._applyMaterialSettings(config);
        if (config.texture) void this._applyConfiguredTexture();
        if (config.autoplay && !this.usesSharedPlayback()) this._beginEmission(config);
        this._setStatus();
    }

    update(component, previousSnapshot) {
        let previous = null;
        try { previous = JSON.parse(previousSnapshot || 'null'); } catch { /* use current state */ }
        const config = this._rebuildConfig(component);
        if (config.maxParticles !== this._capacity) this._allocateGeometry(config.maxParticles);
        while (this.particles.length > config.maxParticles) this.pool.push(this.particles.pop());

        const previousProperties = previous?.properties || null;
        const properties = component?.properties || {};
        if (previousProperties?.autoplay !== properties.autoplay) {
            if (this.usesSharedPlayback()) {
                if (this.context.replication?.isAuthority?.() === true) {
                    void this.requestCommand(properties.autoplay === true ? 'start' : 'stop');
                }
            } else if (properties.autoplay === true) {
                this._beginEmission(config);
            } else {
                this.emitting = false;
            }
        }
        const previousSpace = previousProperties?.simulationSpace === 'world' ? 'world' : 'local';
        if (previousProperties && previousSpace !== config.simulationSpace) {
            // Live particle positions are expressed in the previous frame of
            // reference; re-interpreting them in the new one would teleport
            // the effect. Restart the visual cleanly instead.
            while (this.particles.length) this.pool.push(this.particles.pop());
            this.distanceEmissionAccumulator = 0;
            this._hasEmitterWorldPosition = false;
            this._fixedAccumulator = 0;
            this._clearFixedMotion();
        }
        const previousSimulationMode = previousProperties?.simulationMode === 'fixed'
            ? 'fixed'
            : 'frame';
        if (previousProperties && previousSimulationMode !== config.simulationMode) {
            this._fixedAccumulator = 0;
            this._clearFixedMotion();
        }
        if (previousProperties
            && finiteNumber(previousProperties.rateOverDistance, 0, 0, 1000)
                !== config.rateOverDistance) {
            this.distanceEmissionAccumulator = 0;
            this._hasEmitterWorldPosition = false;
            this._fixedAccumulator = 0;
            this._clearFixedMotion();
        }
        this._applyPlacement(config, component);
        if (!this._hasEmitterWorldPosition) this._resetEmitterMotion(config);
        this._applyMaterialSettings(config);
        const previousHash = previousProperties?.texture?.hash || null;
        const nextHash = config.texture?.hash || null;
        if ((!previous || previousHash !== nextHash) && (nextHash || this.texture)) {
            void this._applyConfiguredTexture();
        }
        this._flushBuffers();
        this._setStatus();
    }

    _rebuildConfig(component = this.context.getComponent()) {
        this._config = resolveParticleEmitterConfig(component?.properties || {});
        return this._config;
    }

    _allocateGeometry(capacity) {
        const bounded = integer(capacity, 256, 1, MAX_PARTICLE_COUNT);
        this._capacity = bounded;
        this._positions = new Float32Array(bounded * 3);
        this._colors = new Float32Array(bounded * 3);
        this._sizes = new Float32Array(bounded);
        this._alphas = new Float32Array(bounded);
        this._angles = new Float32Array(bounded);
        this._progressValues = new Float32Array(bounded);
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute('position', new THREE.BufferAttribute(this._positions, 3)
            .setUsage(THREE.DynamicDrawUsage));
        geometry.setAttribute('color', new THREE.BufferAttribute(this._colors, 3)
            .setUsage(THREE.DynamicDrawUsage));
        geometry.setAttribute('aSize', new THREE.BufferAttribute(this._sizes, 1)
            .setUsage(THREE.DynamicDrawUsage));
        geometry.setAttribute('aAlpha', new THREE.BufferAttribute(this._alphas, 1)
            .setUsage(THREE.DynamicDrawUsage));
        geometry.setAttribute('aAngle', new THREE.BufferAttribute(this._angles, 1)
            .setUsage(THREE.DynamicDrawUsage));
        geometry.setAttribute('aProgress', new THREE.BufferAttribute(this._progressValues, 1)
            .setUsage(THREE.DynamicDrawUsage));
        geometry.setDrawRange(0, 0);
        const previousGeometry = this.geometry;
        this.geometry = geometry;
        if (this.points) this.points.geometry = geometry;
        previousGeometry?.dispose?.();
        this._lastFlushCount = 0;
        while (this.particles.length > bounded) this.pool.push(this.particles.pop());
    }

    _sceneRoot() {
        const scene = this.context.grid?.modules?.get?.('core.scene')?.scene;
        return scene?.add ? scene : null;
    }

    _syncParent(config = this._config) {
        if (!this.points) return;
        let parent = this.object?.mesh?.add ? this.object.mesh : null;
        let world = false;
        if (config?.simulationSpace === 'world') {
            const sceneRoot = this._sceneRoot();
            if (sceneRoot) {
                parent = sceneRoot;
                world = true;
            }
        }
        const modeChanged = world !== this._worldSpaceActive;
        this._worldSpaceActive = world;
        if (parent && this.points.parent !== parent) parent.add(this.points);
        if (modeChanged) this._applyPointsPosition(config);
    }

    _applyPointsPosition(config = this._config) {
        if (!this.points || !config) return;
        if (this._worldSpaceActive) this.points.position.set(0, 0, 0);
        else this.points.position.set(config.offset.x, config.offset.y, config.offset.z);
    }

    _applyPlacement(config, component = this.context.getComponent()) {
        this._syncParent(config);
        this._applyPointsPosition(config);
        this._updateGizmos(config, component);
    }

    _applyMaterialSettings(config) {
        if (!this.material) return;
        const blending = PARTICLE_BLENDING_SETTINGS.get(config.blending)
            || PARTICLE_BLENDING_SETTINGS.get('normal');
        if (this.material.blending !== blending.three) {
            this.material.blending = blending.three;
            this.material.needsUpdate = true;
        }
        this.material.uniforms.uBlendColorMode.value = blending.shaderColorMode;
        this.material.uniforms.uTiles.value.set(config.tilesX, config.tilesY);
        this.material.uniforms.uFrameOverLife.value = config.frameOverLife ? 1 : 0;
    }

    _updateGizmos(config = this._config, component = this.context.getComponent()) {
        disposeComponentGizmo(this.directionGizmo);
        disposeComponentGizmo(this.volumeGizmo);
        this.directionGizmo = null;
        this.volumeGizmo = null;
        if (!this.object?.mesh?.add || this.destroyed || !config) return;
        const editorFocused = this.context.isEditorFocused?.() === true;
        const offset = new THREE.Vector3(config.offset.x, config.offset.y, config.offset.z);
        if (config.showGizmo || editorFocused) {
            // Every shape is oriented by the authored direction; the spread
            // cone is only meaningful for shapes that travel along it.
            this.directionGizmo = createDirectionGizmo({
                direction: new THREE.Vector3(
                    config.direction.x,
                    config.direction.y,
                    config.direction.z
                ),
                length: Math.max(0.5, config.speed * Math.min(config.lifetime, 5)),
                angle: DIRECTIONAL_SHAPES.includes(config.shape) ? config.spread : 0,
                color: 0xfb7185,
                componentId: component?.id
            });
            this.directionGizmo.position.copy(offset);
            this.object.mesh.add(this.directionGizmo);
        }
        if (config.showVolume || editorFocused) {
            if (config.shape === 'box') {
                this.volumeGizmo = createWireBoxGizmo({
                    width: config.boxSize.x,
                    height: config.boxSize.y,
                    depth: config.boxSize.z,
                    color: 0x38bdf8,
                    opacity: 0.46,
                    componentId: component?.id
                });
            } else if (config.shape !== 'point') {
                this.volumeGizmo = createWireSphereGizmo({
                    radius: Math.max(0.001, config.shapeRadius),
                    color: 0x38bdf8,
                    opacity: 0.46,
                    componentId: component?.id
                });
            } else {
                const gravityMagnitude = Math.hypot(
                    config.gravity.x,
                    config.gravity.y,
                    config.gravity.z
                );
                let sizeFloor = 0.001;
                for (const key of config.sizeCurve) sizeFloor = Math.max(sizeFloor, key.v);
                const radius = Math.min(10000, Math.max(
                    sizeFloor,
                    config.speed * config.lifetime
                        + 0.5 * gravityMagnitude * config.lifetime * config.lifetime
                ));
                this.volumeGizmo = createWireSphereGizmo({
                    radius,
                    color: 0x38bdf8,
                    opacity: 0.46,
                    componentId: component?.id
                });
            }
            this.volumeGizmo.position.copy(offset);
            this.object.mesh.add(this.volumeGizmo);
        }
    }

    setEditorFocused() {
        this._updateGizmos();
    }

    _resetRandom(seed = DEFAULT_PARTICLE_SEED) {
        this._randomState = integer(seed, DEFAULT_PARTICLE_SEED, 0, MAX_PARTICLE_SEED) >>> 0;
    }

    _random() {
        // Mulberry32 keeps the full emitter simulation reproducible without
        // sharing or mutating global random state. Zero is a valid authored
        // seed and does not collapse this generator to a constant sequence.
        this._randomState = (this._randomState + 0x6d2b79f5) >>> 0;
        let value = this._randomState;
        value = Math.imul(value ^ (value >>> 15), value | 1);
        value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
        return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
    }

    _getEmitterWorldPosition(config, out) {
        if (!this._worldSpaceActive || !this.object?.mesh?.matrixWorld) return false;
        this.object.mesh.updateWorldMatrix?.(true, false);
        out.set(config.offset.x, config.offset.y, config.offset.z)
            .applyMatrix4(this.object.mesh.matrixWorld);
        return true;
    }

    _clearFixedMotion() {
        while (this._fixedMotionSegments.length) {
            this._fixedMotionSegmentPool.push(this._fixedMotionSegments.pop());
        }
        this._hasFixedEmitterPosition = false;
    }

    _captureEmitterMotion(config) {
        if (!this._getEmitterWorldPosition(config, this._currentEmitterWorldPosition)) {
            this._hasEmitterWorldPosition = false;
            return false;
        }
        if (!this._hasEmitterWorldPosition) {
            this._lastEmitterWorldPosition.copy(this._currentEmitterWorldPosition);
            this._hasEmitterWorldPosition = true;
        }
        this._motionStartWorldPosition.copy(this._lastEmitterWorldPosition);
        this._motionEndWorldPosition.copy(this._currentEmitterWorldPosition);
        this._lastEmitterWorldPosition.copy(this._currentEmitterWorldPosition);
        return true;
    }

    _resetEmitterMotion(config = this._config) {
        this.distanceEmissionAccumulator = 0;
        this._clearFixedMotion();
        this._hasEmitterWorldPosition = this._getEmitterWorldPosition(
            config,
            this._lastEmitterWorldPosition
        );
    }

    _rebaseEmitterMotion(config = this._config) {
        this._hasEmitterWorldPosition = this._getEmitterWorldPosition(
            config,
            this._lastEmitterWorldPosition
        );
    }

    _enqueueFixedMotion(start, end, duration) {
        if (!(duration > 1e-12)) return;
        const segment = this._fixedMotionSegmentPool.pop() || {
            start: new THREE.Vector3(),
            end: new THREE.Vector3(),
            duration: 0,
            consumed: 0
        };
        segment.start.copy(start);
        segment.end.copy(end);
        segment.duration = duration;
        segment.consumed = 0;
        this._fixedMotionSegments.push(segment);

        // Very low playback speeds can collect many render-frame samples
        // before one simulation tick. Keep that queue bounded by collapsing
        // its oldest remaining polyline section into a chord.
        while (this._fixedMotionSegments.length > MAX_FIXED_MOTION_SEGMENTS) {
            const first = this._fixedMotionSegments[0];
            const second = this._fixedMotionSegments[1];
            const firstRemaining = Math.max(0, first.duration - first.consumed);
            const secondRemaining = Math.max(0, second.duration - second.consumed);
            if (first.duration > 1e-12 && first.consumed > 0) {
                first.start.lerp(first.end, first.consumed / first.duration);
            } else if (firstRemaining <= 1e-12) {
                first.start.copy(first.end);
            }
            first.end.copy(second.end);
            first.duration = firstRemaining + secondRemaining;
            first.consumed = 0;
            this._fixedMotionSegments.splice(1, 1);
            this._fixedMotionSegmentPool.push(second);
        }
    }

    _resolveDistanceActiveRange(delta, config) {
        this._distanceActiveStart = 0;
        this._distanceActiveEnd = 0;
        if (!this._worldSpaceActive || !this.emitting
            || config.rateOverDistance <= 0 || !(delta > 0)) return false;
        let start = 0;
        if (this._delayRemaining > 0) {
            if (this._delayRemaining + 1e-12 >= delta) return false;
            start = this._delayRemaining;
        }
        let active = delta - start;
        if (config.duration > 0) {
            const remaining = config.duration - this._emissionElapsed;
            if (remaining <= 1e-12) return false;
            active = Math.min(active, remaining);
        }
        if (active <= 1e-12) return false;
        this._distanceActiveStart = start;
        this._distanceActiveEnd = start + active;
        return true;
    }

    _distanceCurrentlyActive(config) {
        return this._worldSpaceActive && this.emitting && config.rateOverDistance > 0
            && this._delayRemaining <= 1e-12
            && (config.duration <= 0
                || this._emissionElapsed + 1e-12 < config.duration);
    }

    _emitDistancePath(start, end, config) {
        const distance = start.distanceTo(end);
        if (!Number.isFinite(distance) || distance <= 1e-9 || config.rateOverDistance <= 0) {
            return;
        }
        const previousAccumulator = this.distanceEmissionAccumulator;
        const accumulated = previousAccumulator + distance * config.rateOverDistance;
        if (!Number.isFinite(accumulated)) {
            this.distanceEmissionAccumulator = 0;
            return;
        }
        const scheduledCount = Math.floor(accumulated + 1e-12);
        // Whole scheduled particles are consumed even if a teleport or a full
        // pool hits the per-frame cap. Keeping only the fractional remainder
        // prevents an unbounded catch-up queue.
        this.distanceEmissionAccumulator = Math.max(0, accumulated - scheduledCount);
        if (scheduledCount > 0) {
            const emitCount = Math.min(
                scheduledCount,
                Math.max(0, this._distanceParticlesRemainingThisFrame)
            );
            this._distanceParticlesRemainingThisFrame -= emitCount;
            if (emitCount <= 0) return;
            this._emit(
                emitCount,
                config,
                {
                    worldPath: {
                        start,
                        end,
                        distance,
                        rate: config.rateOverDistance,
                        previousAccumulator,
                        scheduledCount
                    }
                }
            );
        }
    }

    _emitTimedMotionSlice(start, end, segmentStart, segmentEnd, activeStart, activeEnd, config) {
        const overlapStart = Math.max(segmentStart, activeStart);
        const overlapEnd = Math.min(segmentEnd, activeEnd);
        const span = segmentEnd - segmentStart;
        if (overlapEnd <= overlapStart + 1e-12 || span <= 1e-12) return;
        this._activeMotionStart.lerpVectors(
            start,
            end,
            THREE.MathUtils.clamp((overlapStart - segmentStart) / span, 0, 1)
        );
        this._activeMotionEnd.lerpVectors(
            start,
            end,
            THREE.MathUtils.clamp((overlapEnd - segmentStart) / span, 0, 1)
        );
        this._emitDistancePath(this._activeMotionStart, this._activeMotionEnd, config);
    }

    _processFixedMotion(delta, config) {
        this._hasFixedEmitterPosition = false;
        const hasActiveRange = this._resolveDistanceActiveRange(delta, config);
        let remaining = delta;
        let cursor = 0;
        while (remaining > 1e-12 && this._fixedMotionSegments.length) {
            const segment = this._fixedMotionSegments[0];
            const segmentRemaining = Math.max(0, segment.duration - segment.consumed);
            if (segmentRemaining <= 1e-12) {
                this._fixedMotionSegments.shift();
                this._fixedMotionSegmentPool.push(segment);
                continue;
            }
            const consumed = Math.min(remaining, segmentRemaining);
            const from = segment.duration > 1e-12 ? segment.consumed / segment.duration : 1;
            const to = segment.duration > 1e-12
                ? (segment.consumed + consumed) / segment.duration
                : 1;
            this._motionChunkStart.lerpVectors(segment.start, segment.end, from);
            this._motionChunkEnd.lerpVectors(segment.start, segment.end, to);
            this._fixedEmitterWorldPosition.copy(this._motionChunkEnd);
            this._hasFixedEmitterPosition = true;
            if (hasActiveRange) {
                this._emitTimedMotionSlice(
                    this._motionChunkStart,
                    this._motionChunkEnd,
                    cursor,
                    cursor + consumed,
                    this._distanceActiveStart,
                    this._distanceActiveEnd,
                    config
                );
            }
            segment.consumed += consumed;
            cursor += consumed;
            remaining -= consumed;
            if (segment.duration - segment.consumed <= 1e-12) {
                this._fixedMotionSegments.shift();
                this._fixedMotionSegmentPool.push(segment);
            }
        }
    }

    usesSharedPlayback() {
        return usesSharedPlayback(
            this.context,
            this.context.getComponent()?.properties?.syncPlayback !== false
        );
    }

    async onReplicationRegistered({ restored = false } = {}) {
        if (this.destroyed || this.replicationInitialized) return false;
        this.replicationInitialized = true;
        if (!this.usesSharedPlayback()) return true;
        if (!this.context.replication.isAuthority()) {
            if (!restored && !this.hasReplicatedState) {
                this.context.setStatus('loading', 'Awaiting effects authority');
            }
            return true;
        }
        if (!restored && this._config?.autoplay) {
            this._executeSharedActionLocal('start', {});
            this.transportRevision++;
            this.lastSharedAction = { name: 'start', args: {} };
        }
        await this.context.replication.publishBaseline(
            this.captureReplicatedState(),
            restored ? { preserveRevision: true } : {}
        );
        return true;
    }

    captureReplicatedState() {
        const config = this._config || this._rebuildConfig();
        const clock = sharedPlaybackSampleClock(this.context, this.sharedClockTracker);
        return createSharedPlaybackState({
            enabled: this.context.getComponent()?.properties?.syncPlayback !== false,
            time: this.sharedElapsed,
            playing: !this.paused,
            rate: config.playbackSpeed,
            cycle: this.sharedCycle,
            transportRevision: this.transportRevision,
            sampledAt: clock.now,
            clockSynchronized: clock.synchronized,
            clockId: clock.id,
            phaseAge: clock.phaseAge,
            emitting: this.emitting,
            paused: this.paused,
            seed: config.seed,
            action: this.lastSharedAction.name,
            actionArgs: { ...this.lastSharedAction.args },
            actionAt: this.lastSharedActionAt,
            checkpoint: {
                version: 1,
                at: this.sharedElapsed,
                simulationAt: this.sharedSimulatedElapsed,
                randomState: this._randomState >>> 0,
                emissionAccumulator: this.emissionAccumulator,
                distanceEmissionAccumulator: this.distanceEmissionAccumulator,
                emissionElapsed: this._emissionElapsed,
                delayRemaining: this._delayRemaining,
                burstTimer: this._burstTimer,
                fixedAccumulator: this._fixedAccumulator
            }
        });
    }

    _clearSharedParticles() {
        while (this.particles.length) this.pool.push(this.particles.pop());
        this.emissionAccumulator = 0;
        this.distanceEmissionAccumulator = 0;
        this._burstTimer = 0;
        this._fixedAccumulator = 0;
        this._clearFixedMotion();
    }

    _simulateSharedCatchup(seconds, config = this._config || this._rebuildConfig()) {
        let remaining = Math.min(
            MAX_SHARED_PARTICLE_CATCHUP_SECONDS,
            Math.max(0, finiteNumber(seconds, 0))
        );
        let steps = 0;
        if (config.simulationMode === 'fixed') {
            this._fixedAccumulator = Math.min(
                MAX_SHARED_PARTICLE_CATCHUP_SECONDS,
                this._fixedAccumulator + remaining
            );
            while (this._fixedAccumulator + 1e-12 >= FIXED_SIMULATION_STEP
                && steps < MAX_PREWARM_STEPS) {
                this._step(FIXED_SIMULATION_STEP, config);
                this.sharedSimulatedElapsed += FIXED_SIMULATION_STEP;
                this._fixedAccumulator = Math.max(
                    0,
                    this._fixedAccumulator - FIXED_SIMULATION_STEP
                );
                steps++;
            }
            this._flushBuffers();
            return steps;
        }
        while (remaining > 1e-12 && steps < MAX_PREWARM_STEPS) {
            const delta = Math.min(FIXED_SIMULATION_STEP, remaining);
            this._step(delta, config);
            this.sharedSimulatedElapsed += delta;
            remaining -= delta;
            steps++;
        }
        this._flushBuffers();
        return steps;
    }

    _restoreSharedCheckpoint(checkpoint) {
        if (!checkpoint || checkpoint.version !== 1) return false;
        this._randomState = Number(checkpoint.randomState) >>> 0;
        this.emissionAccumulator = Math.max(0,
            finiteNumber(checkpoint.emissionAccumulator, 0));
        this.distanceEmissionAccumulator = Math.max(0,
            finiteNumber(checkpoint.distanceEmissionAccumulator, 0));
        this._emissionElapsed = Math.max(0,
            finiteNumber(checkpoint.emissionElapsed, 0));
        this._delayRemaining = Math.max(0,
            finiteNumber(checkpoint.delayRemaining, 0));
        this._burstTimer = Math.max(0, finiteNumber(checkpoint.burstTimer, 0));
        this._fixedAccumulator = Math.max(0,
            finiteNumber(checkpoint.fixedAccumulator, 0));
        this.sharedSimulatedElapsed = Math.max(0,
            finiteNumber(checkpoint.simulationAt, 0));
        return true;
    }

    _replaySharedBurst(
        state,
        resolved,
        config = this._config || this._rebuildConfig(),
        { randomStateAfter = null } = {}
    ) {
        const actionAt = finiteNumber(state.actionAt, resolved.time, 0);
        const age = Math.max(0, resolved.time - actionAt);
        const maxLifetime = Math.max(
            0.01,
            config.lifetime * (1 + Math.max(0, config.lifetimeVariance))
        );
        if (age >= maxLifetime) return false;

        // Render an isolated approximation of the still-live burst, then
        // restore the caller-selected future generator. An action edge adopts
        // the sampled post-burst checkpoint; an old late join preserves the
        // post-checkpoint catch-up state.
        const existing = this.particles;
        const savedRandom = this._randomState;
        const savedEmitting = this.emitting;
        this.particles = [];
        this._emit(
            integer(state.actionArgs?.count, config.burstCount, 1, MAX_PARTICLE_COUNT),
            config
        );
        const requestedRandom = Number(randomStateAfter);
        const checkpointRandom = Number(state.checkpoint?.randomState);
        const hasRequestedRandom = randomStateAfter !== null
            && randomStateAfter !== undefined
            && Number.isSafeInteger(requestedRandom)
            && requestedRandom >= 0
            && requestedRandom <= 0xffffffff;
        const hasCheckpointRandom = Number.isSafeInteger(checkpointRandom)
            && checkpointRandom >= 0
            && checkpointRandom <= 0xffffffff;
        this._randomState = hasRequestedRandom
            ? requestedRandom >>> 0
            : hasCheckpointRandom ? checkpointRandom >>> 0 : savedRandom;
        if (age > 1e-12) {
            this.emitting = false;
            this._step(Math.min(age, maxLifetime), config);
        }
        const burst = this.particles;
        this.particles = existing.concat(burst)
            .slice(-Math.max(1, config.maxParticles));
        this.emitting = savedEmitting;
        return burst.length > 0;
    }

    _restoreSharedSnapshot(state, resolved) {
        const config = this._config || this._rebuildConfig();
        this._clearSharedParticles();
        const checkpoint = state.checkpoint;
        const replaySeconds = checkpoint
            ? Math.max(0, finiteNumber(checkpoint.simulationAt, resolved.time))
            : resolved.time;
        // A short simulated history still fits the deterministic replay budget and
        // reconstructs all live particles exactly. Older effects restore the
        // compact generator checkpoint so future emissions align without an
        // unbounded startup simulation.
        const restoredCheckpoint = replaySeconds > MAX_SHARED_PARTICLE_CATCHUP_SECONDS
            && this._restoreSharedCheckpoint(checkpoint);
        if (!restoredCheckpoint) this._resetRandom(state.seed);
        this.emitting = false;
        this.paused = false;
        this.sharedElapsed = restoredCheckpoint
            ? Math.max(0, finiteNumber(checkpoint.at, 0))
            : 0;
        if (!restoredCheckpoint) this.sharedSimulatedElapsed = 0;
        if (state.emitting) {
            if (!restoredCheckpoint) this._beginEmission({ ...config, prewarm: false });
            this.emitting = true;
            this._simulateSharedCatchup(
                restoredCheckpoint
                    ? Math.max(0, resolved.time - this.sharedElapsed)
                    : replaySeconds,
                config
            );
        }
        this.emitting = state.emitting;
        this.paused = state.paused;
        if (state.action === 'burst') {
            // An old compact checkpoint already represents the authority just
            // after the remembered burst. Catch-up from that checkpoint may
            // consume more random values for continuous emission. The isolated
            // visual burst must preserve that post-catch-up generator, not
            // rewind it to the sampled checkpoint and emit the same values
            // again on the next frame.
            this._replaySharedBurst(state, resolved, config, {
                randomStateAfter: restoredCheckpoint ? this._randomState : null
            });
        }
        this.sharedElapsed = resolved.time;
        this._flushBuffers();
    }

    applyReplicatedState(state) {
        if (this.destroyed || !this.usesSharedPlayback() || state?.enabled !== true) return false;
        if (!Number.isSafeInteger(state.transportRevision)
            || state.transportRevision < this.transportRevision) return false;
        const resolved = resolveSharedPlaybackState(state, {
            now: sharedPlaybackResolveNow(this.context, state)
        });
        const first = !this.hasReplicatedState;
        const changed = state.transportRevision > this.transportRevision;
        if (first) {
            this._restoreSharedSnapshot(state, resolved);
        } else if (changed) {
            if (state.action === 'burst') {
                this._replaySharedBurst(state, resolved);
            } else {
                this._executeSharedActionLocal(state.action, state.actionArgs || {});
            }
            this.sharedElapsed = resolved.time;
            this.emitting = state.emitting;
            this.paused = state.paused;
        } else {
            const drift = resolved.time - this.sharedElapsed;
            if (drift > 1e-3 && drift <= 0.5 && !this.paused) {
                this._simulateSharedCatchup(drift);
            } else if (Math.abs(drift) > 1) {
                this._restoreSharedSnapshot(state, resolved);
            }
            this.sharedElapsed = resolved.time;
            this.emitting = state.emitting;
            this.paused = state.paused;
        }
        this.transportRevision = state.transportRevision;
        this.sharedCycle = state.cycle;
        this.lastSharedAction = {
            name: state.action,
            args: { ...(state.actionArgs || {}) }
        };
        this.lastSharedActionAt = finiteNumber(state.actionAt, resolved.time, 0);
        this.hasReplicatedState = true;
        reanchorSharedPlaybackDelta(this.context, this.sharedClockTracker);
        this._setStatus();
        return true;
    }

    validateReplicatedCommand(name, args = {}) {
        if (!['start', 'stop', 'pause', 'resume', 'restart', 'burst', 'reset'].includes(name)) {
            return false;
        }
        return name !== 'burst'
            || args?.count === undefined
            || (Number.isSafeInteger(args.count)
                && args.count >= 1
                && args.count <= MAX_PARTICLE_COUNT);
    }

    executeReplicatedCommand(name, args = {}) {
        if (!this.validateReplicatedCommand(name, args)) return false;
        const accepted = this._executeSharedActionLocal(name, args);
        if (!accepted) return false;
        this.transportRevision++;
        if (name === 'restart' || name === 'reset') {
            this.sharedCycle++;
            this.sharedElapsed = 0;
            this.sharedSimulatedElapsed = 0;
        }
        this.lastSharedAction = {
            name,
            args: name === 'burst'
                ? { count: integer(args.count, this._config?.burstCount || 1, 1, MAX_PARTICLE_COUNT) }
                : {}
        };
        this.lastSharedActionAt = this.sharedElapsed;
        return true;
    }

    requestCommand(name, args = {}, source = null) {
        return requestSharedPlaybackCommand(this, name, args, source);
    }

    _beginEmission(config = this._config) {
        this.emitting = true;
        this.paused = false;
        this.emissionAccumulator = 0;
        this.distanceEmissionAccumulator = 0;
        this._emissionElapsed = 0;
        this._burstTimer = 0;
        this._fixedAccumulator = 0;
        this._delayRemaining = config?.startDelay || 0;
        this._resetEmitterMotion(config);
        if (config?.prewarm) this._prewarm(config);
    }

    _prewarm(config) {
        // A prewarmed emitter looks like it has already run a full particle
        // lifetime, so the authored start delay is considered served.
        this._delayRemaining = 0;
        const span = Math.max(0.05, config.lifetime);
        const fixedSteps = Math.max(1, Math.ceil(span / FIXED_SIMULATION_STEP));
        const usesExactFixedSteps = config.simulationMode === 'fixed'
            && fixedSteps <= MAX_PREWARM_STEPS;
        const steps = config.simulationMode === 'fixed'
            ? Math.min(MAX_PREWARM_STEPS, fixedSteps)
            : Math.min(MAX_PREWARM_STEPS, Math.max(1, Math.ceil(span * 30)));
        // Fixed prewarm uses the exact runtime quantum whenever it fits the
        // bounded budget. Long fixed effects and legacy frame-mode effects use
        // the prior bounded full-span approximation.
        const step = usesExactFixedSteps ? FIXED_SIMULATION_STEP : span / steps;
        for (let index = 0; index < steps; index++) this._step(step, config);
        this._flushBuffers();
    }

    _startEmissionLocal() {
        if (this.destroyed) return false;
        this._beginEmission(this._config || this._rebuildConfig());
        this._setStatus();
        return true;
    }

    _stopEmissionLocal() {
        if (this.destroyed) return false;
        this.emitting = false;
        this.emissionAccumulator = 0;
        this.distanceEmissionAccumulator = 0;
        this._delayRemaining = 0;
        this._clearFixedMotion();
        this._setStatus();
        return true;
    }

    _pauseLocal() {
        if (this.destroyed) return false;
        this.paused = true;
        this._setStatus();
        return true;
    }

    _resumeLocal() {
        if (this.destroyed) return false;
        this.paused = false;
        // Paused frames keep rebasing the transform so movement while frozen
        // never becomes a catch-up trail. Preserve both fractional distance
        // progress and any partial fixed tick from before the pause.
        this._rebaseEmitterMotion(this._config || this._rebuildConfig());
        this._setStatus();
        return true;
    }

    _restartEmissionLocal() {
        if (this.destroyed) return false;
        const config = this._config || this._rebuildConfig();
        while (this.particles.length) this.pool.push(this.particles.pop());
        this._resetRandom(config.seed);
        this._beginEmission(config);
        this._flushBuffers();
        this._setStatus();
        return true;
    }

    _burstLocal(args = {}) {
        if (this.destroyed) return false;
        const config = this._config || this._rebuildConfig();
        const count = integer(args.count, config.burstCount, 1, MAX_PARTICLE_COUNT);
        this._emit(count, config);
        this._flushBuffers();
        return true;
    }

    _resetLocal() {
        if (this.destroyed) return false;
        while (this.particles.length) this.pool.push(this.particles.pop());
        this.emissionAccumulator = 0;
        this.distanceEmissionAccumulator = 0;
        this._burstTimer = 0;
        this._fixedAccumulator = 0;
        this._resetEmitterMotion(this._config || this._rebuildConfig());
        this._flushBuffers();
        this._setStatus();
        return true;
    }

    _executeSharedActionLocal(name, args = {}) {
        if (name === 'start') return this._startEmissionLocal();
        if (name === 'stop') return this._stopEmissionLocal();
        if (name === 'pause') return this._pauseLocal();
        if (name === 'resume') return this._resumeLocal();
        if (name === 'restart') return this._restartEmissionLocal();
        if (name === 'burst') return this._burstLocal(args);
        if (name === 'reset') return this._resetLocal();
        return false;
    }

    startEmission(args = {}, source = null) {
        return this.requestCommand('start', args, source);
    }

    stopEmission(args = {}, source = null) {
        return this.requestCommand('stop', args, source);
    }

    pause(args = {}, source = null) {
        return this.requestCommand('pause', args, source);
    }

    resume(args = {}, source = null) {
        return this.requestCommand('resume', args, source);
    }

    restartEmission(args = {}, source = null) {
        return this.requestCommand('restart', args, source);
    }

    burst(args = {}, source = null) {
        return this.requestCommand('burst', args, source);
    }

    reset(args = {}, source = null) {
        return this.requestCommand('reset', args, source);
    }

    updateFrame(deltaTime) {
        if (this.destroyed || !this.points) return;
        this._syncParent();
        const config = this._config || this._rebuildConfig();
        const hasEmitterMotion = this._captureEmitterMotion(config);
        this._distanceParticlesRemainingThisFrame = MAX_DISTANCE_PARTICLES_PER_FRAME;
        const shared = this.usesSharedPlayback();
        const logicalFrameDelta = shared
            ? Math.max(0, finiteNumber(
                sharedPlaybackDelta(this.context, this.sharedClockTracker, deltaTime),
                0
            ))
            : Math.max(0, finiteNumber(deltaTime, 0));
        const frameDelta = Math.min(0.25, logicalFrameDelta);
        if (this.paused) return;
        if (shared) this.sharedElapsed += logicalFrameDelta * config.playbackSpeed;
        const scaledDelta = Math.min(
            FIXED_SIMULATION_STEP * MAX_FIXED_STEPS_PER_FRAME,
            frameDelta * config.playbackSpeed
        );
        if (!this.emitting && this.particles.length === 0) return;
        if (config.simulationMode === 'fixed') {
            const nextAccumulator = Math.min(
                FIXED_SIMULATION_STEP * MAX_FIXED_STEPS_PER_FRAME,
                this._fixedAccumulator + scaledDelta
            );
            const acceptedDelta = Math.max(0, nextAccumulator - this._fixedAccumulator);
            if (hasEmitterMotion && acceptedDelta > 1e-12) {
                // When catch-up is capped, compress the full sampled movement
                // into the accepted simulation span instead of leaving stale
                // path data queued after the dropped time.
                this._enqueueFixedMotion(
                    this._motionStartWorldPosition,
                    this._motionEndWorldPosition,
                    acceptedDelta
                );
            } else if (hasEmitterMotion && frameDelta <= 1e-12
                && config.playbackSpeed > 0 && this._distanceCurrentlyActive(config)) {
                // A transform can be committed without elapsed render time
                // (editor manipulation and tests do this). Keep distance-only
                // emission responsive without advancing particle time.
                this._emitDistancePath(
                    this._motionStartWorldPosition,
                    this._motionEndWorldPosition,
                    config
                );
            }
            this._fixedAccumulator = nextAccumulator;
            let steps = 0;
            while (this._fixedAccumulator + 1e-12 >= FIXED_SIMULATION_STEP
                && steps < MAX_FIXED_STEPS_PER_FRAME) {
                this._processFixedMotion(FIXED_SIMULATION_STEP, config);
                this._step(FIXED_SIMULATION_STEP, config);
                this._hasFixedEmitterPosition = false;
                this._fixedAccumulator = Math.max(
                    0,
                    this._fixedAccumulator - FIXED_SIMULATION_STEP
                );
                if (shared) this.sharedSimulatedElapsed += FIXED_SIMULATION_STEP;
                steps++;
            }
        } else if (scaledDelta > 0) {
            if (hasEmitterMotion && this._resolveDistanceActiveRange(scaledDelta, config)) {
                this._emitTimedMotionSlice(
                    this._motionStartWorldPosition,
                    this._motionEndWorldPosition,
                    0,
                    scaledDelta,
                    this._distanceActiveStart,
                    this._distanceActiveEnd,
                    config
                );
            }
            this._step(scaledDelta, config);
            if (shared) this.sharedSimulatedElapsed += scaledDelta;
        } else if (hasEmitterMotion && frameDelta <= 1e-12
            && config.playbackSpeed > 0 && this._distanceCurrentlyActive(config)) {
            this._emitDistancePath(
                this._motionStartWorldPosition,
                this._motionEndWorldPosition,
                config
            );
        }
        this._flushBuffers();
    }

    _step(delta, config) {
        if (this.emitting && delta > 0) this._advanceEmission(delta, config);
        if (delta <= 0 || !this.particles.length) return;
        const gravityX = config.gravity.x;
        const gravityY = config.gravity.y;
        const gravityZ = config.gravity.z;
        const dampingScale = config.damping > 0
            ? Math.max(0, 1 - config.damping * delta)
            : 1;
        const noise = config.noiseStrength;
        const frequency = config.noiseFrequency;
        let write = 0;
        for (let read = 0; read < this.particles.length; read++) {
            const particle = this.particles[read];
            particle.age += delta;
            if (particle.age >= particle.lifetime) {
                this.pool.push(particle);
                continue;
            }
            const position = particle.position;
            const velocity = particle.velocity;
            velocity.x += gravityX * delta;
            velocity.y += gravityY * delta;
            velocity.z += gravityZ * delta;
            if (dampingScale !== 1) {
                velocity.x *= dampingScale;
                velocity.y *= dampingScale;
                velocity.z *= dampingScale;
            }
            if (noise > 0) {
                // Cheap hashed pseudo-curl: per-particle phase plus position
                // sampling gives divergent swirls with no allocations.
                const phase = particle.seed * 43.75853;
                const strength = noise * delta;
                velocity.x += Math.sin(position.y * frequency * 1.7 + phase)
                    * Math.cos(position.z * frequency * 0.7 + phase * 1.3) * strength;
                velocity.y += Math.sin(position.z * frequency * 1.3 + phase * 2.1)
                    * Math.cos(position.x * frequency * 0.8 + phase) * strength;
                velocity.z += Math.sin(position.x * frequency * 1.9 + phase * 1.7)
                    * Math.cos(position.y * frequency * 0.9 + phase * 0.5) * strength;
            }
            position.x += velocity.x * delta;
            position.y += velocity.y * delta;
            position.z += velocity.z * delta;
            particle.angle += particle.angularVelocity * delta;
            this.particles[write++] = particle;
        }
        this.particles.length = write;
    }

    _advanceEmission(delta, config) {
        let active = delta;
        if (this._delayRemaining > 0) {
            this._delayRemaining -= delta;
            if (this._delayRemaining >= -1e-12) {
                this._delayRemaining = this._delayRemaining <= 1e-12
                    ? 0
                    : this._delayRemaining;
                return;
            }
            active = -this._delayRemaining;
            this._delayRemaining = 0;
        }
        if (config.duration > 0) {
            const remaining = config.duration - this._emissionElapsed;
            if (remaining <= 1e-12) {
                this._completeEmissionWindow(config);
                return;
            }
            active = Math.min(active, remaining);
        }
        this._emissionElapsed += active;
        if (config.rate > 0) {
            this.emissionAccumulator += config.rate * active;
            const count = Math.min(
                config.maxParticles - this.particles.length,
                Math.floor(this.emissionAccumulator)
            );
            if (count > 0) {
                this.emissionAccumulator -= count;
                this._emit(count, config);
            } else if (this.particles.length >= config.maxParticles) {
                this.emissionAccumulator = Math.min(this.emissionAccumulator, 1);
            }
        }
        if (config.burstInterval > 0 && config.burstCount > 0) {
            this._burstTimer += active;
            let fired = 0;
            while (this._burstTimer + 1e-12 >= config.burstInterval
                && fired < MAX_SCHEDULED_BURSTS_PER_FRAME) {
                this._burstTimer = Math.max(0, this._burstTimer - config.burstInterval);
                this._emit(config.burstCount, config);
                fired++;
            }
            if (fired >= MAX_SCHEDULED_BURSTS_PER_FRAME) {
                this._burstTimer %= config.burstInterval;
            }
        }
        if (config.duration > 0 && this._emissionElapsed + 1e-12 >= config.duration) {
            this._completeEmissionWindow(config);
        }
    }

    // The looping contract restarts the emission window when the duration
    // elapses: the rate accumulator, scheduled-burst timer, and start delay
    // all re-arm, so duration + startDelay authors pulsing emitters and
    // duration-aligned bursts fire every cycle. Prewarm is a start-only
    // affordance and never re-runs on a loop wrap.
    _completeEmissionWindow(config) {
        if (config.looping) {
            this.emissionAccumulator = 0;
            this._emissionElapsed = 0;
            this._burstTimer = 0;
            this._delayRemaining = config.startDelay || 0;
            if (this._delayRemaining > 0) this.distanceEmissionAccumulator = 0;
            return;
        }
        this.emitting = false;
        this.distanceEmissionAccumulator = 0;
        this._setStatus();
    }

    _emit(count, config, { worldPath = null } = {}) {
        const available = Math.max(
            0,
            Math.min(config.maxParticles, this._capacity || config.maxParticles)
                - this.particles.length
        );
        const amount = Math.min(available, count);
        if (amount <= 0) return;
        this._direction.set(config.direction.x, config.direction.y, config.direction.z);
        this._rotation.setFromUnitVectors(this._up, this._direction);
        const worldSpace = this._worldSpaceActive && !!this.object?.mesh;
        if (worldSpace) {
            this.object.mesh.updateWorldMatrix?.(true, false);
            this.object.mesh.matrixWorld.decompose(
                this._worldPosition,
                this._worldQuaternion,
                this._worldScale
            );
            this._matrixEmitterWorldPosition
                .set(config.offset.x, config.offset.y, config.offset.z)
                .applyMatrix4(this.object.mesh.matrixWorld);
        }
        for (let index = 0; index < amount; index++) {
            const particle = this.pool.pop() || {
                position: { x: 0, y: 0, z: 0 },
                velocity: { x: 0, y: 0, z: 0 },
                age: 0,
                lifetime: 1,
                angle: 0,
                angularVelocity: 0,
                seed: 0
            };
            this._sampleShape(config, this._spawnPosition, this._spawnVelocity);
            const speed = config.speed
                * (1 + (this._random() * 2 - 1) * config.speedVariance);
            this._spawnVelocity.multiplyScalar(speed);
            if (worldSpace) {
                this._spawnPosition.x += config.offset.x;
                this._spawnPosition.y += config.offset.y;
                this._spawnPosition.z += config.offset.z;
                this._spawnPosition.applyMatrix4(this.object.mesh.matrixWorld);
                this._spawnVelocity.applyQuaternion(this._worldQuaternion);
                if (worldPath?.distance > 1e-9 && worldPath.rate > 0) {
                    // Normally one particle is emitted at every exact distance
                    // threshold. If capacity or the catch-up cap trims this
                    // frame, spread the retained samples over the entire path
                    // instead of leaving a dense clump at its beginning.
                    const scheduledIndex = amount >= worldPath.scheduledCount
                        ? index
                        : amount <= 1
                            ? worldPath.scheduledCount - 1
                            : Math.round(
                                index * (worldPath.scheduledCount - 1) / (amount - 1)
                            );
                    const distanceAlongPath = (
                        1 - worldPath.previousAccumulator + scheduledIndex
                    ) / worldPath.rate;
                    const pathProgress = THREE.MathUtils.clamp(
                        distanceAlongPath / worldPath.distance,
                        0,
                        1
                    );
                    this._interpolatedEmitterWorldPosition
                        .lerpVectors(worldPath.start, worldPath.end, pathProgress);
                    this._spawnPosition
                        .sub(this._matrixEmitterWorldPosition)
                        .add(this._interpolatedEmitterWorldPosition);
                } else if (this._hasFixedEmitterPosition) {
                    // Time-rate particles share the same substep emitter
                    // translation as distance particles. This keeps their
                    // origins and PRNG interleaving stable when one render
                    // frame is split into several frames.
                    this._spawnPosition
                        .sub(this._matrixEmitterWorldPosition)
                        .add(this._fixedEmitterWorldPosition);
                }
            }
            particle.position.x = this._spawnPosition.x;
            particle.position.y = this._spawnPosition.y;
            particle.position.z = this._spawnPosition.z;
            particle.velocity.x = this._spawnVelocity.x;
            particle.velocity.y = this._spawnVelocity.y;
            particle.velocity.z = this._spawnVelocity.z;
            particle.age = 0;
            particle.lifetime = Math.max(
                0.001,
                config.lifetime * (1 + (this._random() * 2 - 1) * config.lifetimeVariance)
            );
            particle.angle = config.startRotation > 0
                ? (this._random() * 2 - 1) * config.startRotation
                : 0;
            particle.angularVelocity = config.rotationSpeed
                * (1 + (this._random() * 2 - 1) * config.rotationSpeedVariance);
            particle.seed = this._random();
            this.particles.push(particle);
        }
    }

    // Positions/directions are produced in the emitter's direction frame
    // (+Y = authored direction) and rotated into place, except the box whose
    // extents intentionally stay axis-aligned with the object.
    _sampleShape(config, position, velocity) {
        switch (config.shape) {
        case 'box': {
            position.set(
                (this._random() - 0.5) * config.boxSize.x,
                (this._random() - 0.5) * config.boxSize.y,
                (this._random() - 0.5) * config.boxSize.z
            );
            this._sampleConeDirection(config.spread, velocity);
            return;
        }
        case 'cone': {
            const radius = this._sampleAnnulusRadius(config, 2);
            const azimuth = this._random() * config.arc;
            position.set(
                Math.cos(azimuth) * radius,
                0,
                Math.sin(azimuth) * radius
            ).applyQuaternion(this._rotation);
            this._sampleConeDirection(config.spread, velocity);
            return;
        }
        case 'circle': {
            const radius = this._sampleAnnulusRadius(config, 2);
            const azimuth = this._random() * config.arc;
            const x = Math.cos(azimuth);
            const z = Math.sin(azimuth);
            position.set(x * radius, 0, z * radius).applyQuaternion(this._rotation);
            velocity.set(x, 0, z).applyQuaternion(this._rotation);
            return;
        }
        case 'sphere':
        case 'hemisphere': {
            const cosPolar = config.shape === 'hemisphere'
                ? this._random()
                : 1 - 2 * this._random();
            const sinPolar = Math.sqrt(Math.max(0, 1 - cosPolar * cosPolar));
            const azimuth = this._random() * config.arc;
            velocity.set(
                Math.cos(azimuth) * sinPolar,
                cosPolar,
                Math.sin(azimuth) * sinPolar
            ).applyQuaternion(this._rotation);
            const radius = this._sampleAnnulusRadius(config, 3);
            position.copy(velocity).multiplyScalar(radius);
            return;
        }
        default: {
            position.set(0, 0, 0);
            this._sampleConeDirection(config.spread, velocity);
        }
        }
    }

    _sampleConeDirection(spread, velocity) {
        const cosAngle = THREE.MathUtils.lerp(Math.cos(spread), 1, this._random());
        const sinAngle = Math.sqrt(Math.max(0, 1 - cosAngle * cosAngle));
        const azimuth = this._random() * Math.PI * 2;
        velocity.set(
            Math.cos(azimuth) * sinAngle,
            cosAngle,
            Math.sin(azimuth) * sinAngle
        ).applyQuaternion(this._rotation);
    }

    // Radius thickness: 0 emits throughout the volume, 1 only from the
    // surface/edge. Uniform density within the emitting shell comes from the
    // exponent (2 for discs, 3 for spheres).
    _sampleAnnulusRadius(config, exponent) {
        const inner = Math.pow(config.radiusThickness, exponent);
        const u = inner + (1 - inner) * this._random();
        return config.shapeRadius * Math.pow(u, 1 / exponent);
    }

    _flushBuffers() {
        if (!this.geometry) return;
        const config = this._config || this._rebuildConfig();
        const count = Math.min(this.particles.length, this._capacity);
        const sample = this._lutSample;
        for (let index = 0; index < count; index++) {
            const particle = this.particles[index];
            const offset = index * 3;
            const progress = THREE.MathUtils.clamp(particle.age / particle.lifetime, 0, 1);
            this._positions[offset] = particle.position.x;
            this._positions[offset + 1] = particle.position.y;
            this._positions[offset + 2] = particle.position.z;
            sampleParticleColorLUT(config.colorLUT, progress, sample);
            this._colors[offset] = sample.r;
            this._colors[offset + 1] = sample.g;
            this._colors[offset + 2] = sample.b;
            this._sizes[index] = THREE.MathUtils.clamp(
                evaluateSanitizedCurve(config.sizeCurve, progress),
                0,
                100
            );
            this._alphas[index] = sample.a * (config.fadeOut ? 1 - progress : 1);
            this._angles[index] = particle.angle;
            this._progressValues[index] = progress;
        }
        this.geometry.setDrawRange(0, count);
        this._lastFlushCount = count;
        if (count === 0) return;
        for (const [name, itemSize] of [
            ['position', 3],
            ['color', 3],
            ['aSize', 1],
            ['aAlpha', 1],
            ['aAngle', 1],
            ['aProgress', 1]
        ]) {
            const attribute = this.geometry.getAttribute(name);
            attribute.clearUpdateRanges?.();
            attribute.addUpdateRange?.(0, count * itemSize);
            attribute.needsUpdate = true;
        }
    }

    _setMaterialTexture(texture) {
        if (!this.material) return;
        this.material.uniforms.uTexture.value = texture || null;
        this.material.uniforms.uUseTexture.value = texture ? 1 : 0;
    }

    _textureStillCurrent(generation, snapshot) {
        if (this.destroyed || generation !== this.textureGeneration) return false;
        const properties = this.context.getComponent()?.properties || {};
        return JSON.stringify(properties.texture || null) === snapshot;
    }

    _releaseTextureReference(referenceId) {
        if (!referenceId) return;
        const owned = this.pendingReferenceIds.has(referenceId)
            || this.textureReferenceId === referenceId;
        if (!owned) return;
        this.pendingReferenceIds.delete(referenceId);
        if (this.textureReferenceId === referenceId) this.textureReferenceId = null;
        this.context.releaseAsset?.(referenceId);
    }

    _revokeObjectUrl(url) {
        if (!url || !this.pendingObjectUrls.has(url)) return;
        this.pendingObjectUrls.delete(url);
        URL.revokeObjectURL(url);
    }

    _disposeCurrentTexture() {
        const texture = this.texture;
        const referenceId = this.textureReferenceId;
        this.texture = null;
        texture?.dispose?.();
        if (referenceId) this._releaseTextureReference(referenceId);
    }

    async _applyConfiguredTexture() {
        const generation = ++this.textureGeneration;
        const properties = this.context.getComponent()?.properties || {};
        const asset = properties.texture || null;
        const snapshot = JSON.stringify(asset);
        // Fall back to the procedural disc while a replacement loads or after
        // the slot is cleared; never sample a disposed texture.
        this._setMaterialTexture(null);
        this._disposeCurrentTexture();
        if (!asset) {
            this._textureError = null;
            return true;
        }
        if (typeof this.context.resolveAsset !== 'function') return false;

        let referenceId = null;
        let objectUrl = null;
        let texture = null;
        try {
            const resolved = await this.context.resolveAsset(asset, 'texture');
            referenceId = resolved.referenceId;
            this.pendingReferenceIds.add(referenceId);
            if (!this._textureStillCurrent(generation, snapshot)) {
                this._releaseTextureReference(referenceId);
                return false;
            }
            objectUrl = URL.createObjectURL(resolved.blob);
            this.pendingObjectUrls.add(objectUrl);
            texture = await new Promise((resolve, reject) => {
                new THREE.TextureLoader().load(objectUrl, resolve, undefined, reject);
            });
            this._revokeObjectUrl(objectUrl);
            objectUrl = null;
            if (!this._textureStillCurrent(generation, snapshot)) {
                texture?.dispose?.();
                this._releaseTextureReference(referenceId);
                return false;
            }
            texture.colorSpace = THREE.SRGBColorSpace;
            texture.needsUpdate = true;
            this.pendingReferenceIds.delete(referenceId);
            this.texture = texture;
            this.textureReferenceId = referenceId;
            this._setMaterialTexture(texture);
            this._textureError = null;
            this._setStatus();
            return true;
        } catch (error) {
            if (objectUrl) this._revokeObjectUrl(objectUrl);
            texture?.dispose?.();
            if (referenceId) this._releaseTextureReference(referenceId);
            if (!this._textureStillCurrent(generation, snapshot)) return false;
            this._textureError = 'Particle texture failed to load; the procedural disc is shown instead. '
                + (error?.message || String(error));
            this._setStatus();
            return false;
        }
    }

    _setStatus() {
        // A latched texture failure outlives config-change status refreshes:
        // update() ends with _setStatus() and must not mask the error while
        // the texture is still missing.
        if (this._textureError) {
            this.context.setStatus('error', this._textureError);
            return;
        }
        this.context.setStatus(
            'ready',
            this.paused ? 'Simulation paused' : this.emitting ? '' : 'Emitter stopped'
        );
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        this.needsUpdate = false;
        this.emitting = false;
        this.paused = false;
        this.textureGeneration++;
        this.particles.length = 0;
        this.pool.length = 0;
        this._clearFixedMotion();
        this._fixedMotionSegmentPool.length = 0;
        this.points?.removeFromParent?.();
        disposeComponentGizmo(this.directionGizmo);
        disposeComponentGizmo(this.volumeGizmo);
        this._disposeCurrentTexture();
        for (const url of [...this.pendingObjectUrls]) this._revokeObjectUrl(url);
        for (const referenceId of [...this.pendingReferenceIds]) {
            this._releaseTextureReference(referenceId);
        }
        this.geometry?.dispose?.();
        this.material?.dispose?.();
        this.points = null;
        this.geometry = null;
        this.material = null;
        this.directionGizmo = null;
        this.volumeGizmo = null;
        this._config = null;
        this._positions = null;
        this._colors = null;
        this._sizes = null;
        this._alphas = null;
        this._angles = null;
        this._progressValues = null;
    }
}

function runtimeAction(displayName, method) {
    return {
        displayName,
        execute(runtime, args, _context, source) {
            return runtime[method](args, source);
        }
    };
}

export function createParticleEffectsComponentDefinition() {
    const shapeParamsVisible = { property: 'shape', oneOf: RADIUS_SHAPES };
    const directionVisible = { property: 'shape', oneOf: DIRECTIONAL_SHAPES };
    return {
        type: 'particle-effects',
        version: 4,
        displayName: 'Particle / Effects',
        description: 'Adds smoke, fire, sparks, dust, and similar effects.',
        keywords: ['smoke', 'fire', 'sparkle', 'sparks', 'dust', 'rain', 'snow', 'magic'],
        essentials: ['autoplay', 'looping', 'rate', 'shape', 'speed', 'lifetime', 'gravity',
            'colorOverLife', 'sizeOverLife', 'texture'],
        category: 'Effects',
        targets: ['object'],
        runtimeScope: 'visible',
        allowMultiple: true,
        defaultProperties: {
            autoplay: true,
            syncPlayback: true,
            seed: DEFAULT_PARTICLE_SEED,
            simulationMode: 'fixed',
            playbackSpeed: 1,
            rate: 20,
            rateOverDistance: 0,
            maxParticles: 256,
            duration: 0,
            looping: true,
            startDelay: 0,
            prewarm: false,
            burstCount: 24,
            burstInterval: 0,
            shape: 'point',
            shapeRadius: 0.5,
            radiusThickness: 1,
            arc: 360,
            boxSize: { x: 1, y: 1, z: 1 },
            directionX: 0,
            directionY: 1,
            directionZ: 0,
            spread: 35,
            speed: 1.5,
            speedVariance: 0.25,
            lifetime: 2,
            lifetimeVariance: 0.2,
            gravity: { x: 0, y: -1.5, z: 0 },
            damping: 0,
            noiseStrength: 0,
            noiseFrequency: 1,
            simulationSpace: 'local',
            colorOverLife: [
                { t: 0, color: DEFAULT_START_COLOR },
                { t: 1, color: `${DEFAULT_END_COLOR}00` }
            ],
            fadeOut: false,
            sizeOverLife: [
                { t: 0, v: DEFAULT_START_SIZE },
                { t: 1, v: DEFAULT_END_SIZE }
            ],
            startRotation: 0,
            rotationSpeed: 0,
            rotationSpeedVariance: 0,
            blending: 'normal',
            texture: null,
            tilesX: 1,
            tilesY: 1,
            frameOverLife: true,
            offsetX: 0,
            offsetY: 0,
            offsetZ: 0,
            showGizmo: false,
            showVolume: false
        },
        propertySchema: {
            autoplay: { type: 'boolean', label: 'Autoplay', group: 'Playback' },
            syncPlayback: {
                type: 'boolean',
                label: 'Synchronize effect timing',
                group: 'Playback',
                description: 'Shares start, stop, pause, restart, reset, and burst timing while each peer renders particles locally.'
            },
            seed: {
                type: 'integer', label: 'Random seed', min: 0, max: MAX_PARTICLE_SEED,
                group: 'Playback',
                description: 'Makes particle variation reproducible. Restart the effect to replay this seed.'
            },
            simulationMode: {
                type: 'enum',
                label: 'Simulation timing',
                group: 'Playback',
                options: [
                    { value: 'fixed', label: 'Fixed 60 Hz (consistent)' },
                    { value: 'frame', label: 'Per frame (legacy)' }
                ],
                description: 'Fixed timing produces the same simulation across different render frame rates.'
            },
            playbackSpeed: {
                type: 'number', label: 'Playback speed', min: 0, max: 4, step: 0.05,
                editor: 'range-number', group: 'Playback',
                description: 'Scales emission and particle aging. 0 freezes time without changing the authored state.'
            },
            rate: {
                type: 'number', label: 'Particles per second', min: 0, max: 1000, step: 1,
                editor: 'range-number', sliderMax: 200, group: 'Emission'
            },
            rateOverDistance: {
                type: 'number', label: 'Particles per world unit', min: 0, max: 1000, step: 0.1,
                group: 'Emission',
                visibleWhen: { property: 'simulationSpace', equals: 'world' },
                description: 'Emits along movement in world space so fast-moving objects leave continuous trails.'
            },
            maxParticles: {
                type: 'integer', label: 'Maximum live particles',
                min: 1, max: MAX_PARTICLE_COUNT, group: 'Emission'
            },
            duration: {
                type: 'number', label: 'Emission duration seconds', min: 0, max: 3600, step: 0.1,
                group: 'Emission',
                description: 'How long the emitter runs after starting; 0 keeps it running forever.'
            },
            looping: {
                type: 'boolean', label: 'Looping', group: 'Emission',
                description: 'Restart emission when the duration elapses instead of stopping.'
            },
            startDelay: {
                type: 'number', label: 'Start delay seconds', min: 0, max: 60, step: 0.05,
                group: 'Emission',
                description: 'Waits this long after Start or Autoplay before emitting.'
            },
            prewarm: {
                type: 'boolean', label: 'Prewarm', group: 'Emission',
                description: 'Pre-simulates one particle lifetime on start so the effect begins fully populated.'
            },
            burstCount: {
                type: 'integer', label: 'Burst count', min: 1, max: MAX_PARTICLE_COUNT,
                group: 'Emission',
                description: 'Particles per burst, for both the Burst action and scheduled bursts.'
            },
            burstInterval: {
                type: 'number', label: 'Burst interval seconds', min: 0, max: 3600, step: 0.05,
                group: 'Emission',
                description: 'Emits a scheduled burst this often while emitting; 0 disables scheduled bursts.'
            },
            shape: {
                type: 'enum',
                label: 'Emitter shape',
                group: 'Shape',
                options: [
                    { value: 'point', label: 'Point' },
                    { value: 'sphere', label: 'Sphere' },
                    { value: 'hemisphere', label: 'Hemisphere' },
                    { value: 'box', label: 'Box' },
                    { value: 'circle', label: 'Circle' },
                    { value: 'cone', label: 'Cone' }
                ],
                description: 'Point, cone, and box emit along the authored direction with spread; '
                    + 'sphere and hemisphere emit outward from their surface; circle emits outward '
                    + 'within its disc. Cone and circle discs face the authored direction.'
            },
            shapeRadius: {
                type: 'number', label: 'Shape radius', min: 0, max: 1000, step: 0.05,
                editor: 'range-number', sliderMax: 10, group: 'Shape',
                visibleWhen: shapeParamsVisible,
                description: 'Radius of the sphere, hemisphere, circle, or cone base.'
            },
            radiusThickness: {
                type: 'number', label: 'Radius thickness', min: 0, max: 1, step: 0.05,
                editor: 'range-number', group: 'Shape',
                visibleWhen: shapeParamsVisible,
                description: 'Where inside the radius particles spawn: 0 fills the whole volume, 1 uses only the surface or edge.'
            },
            arc: {
                type: 'number', label: 'Arc degrees', min: 0, max: 360, step: 1,
                editor: 'range-number', group: 'Shape',
                visibleWhen: shapeParamsVisible,
                description: 'Azimuth range around the authored direction that the shape emits through.'
            },
            boxSize: {
                type: 'vector3', label: 'Box size', min: 0, max: 1000,
                group: 'Shape',
                visibleWhen: { property: 'shape', equals: 'box' },
                description: 'Extents of the box volume, aligned with the object’s local axes.'
            },
            directionX: {
                type: 'number', label: 'Direction', min: -1, max: 1, step: 0.1,
                editor: 'direction3d',
                group: 'Shape',
                keys: ['directionX', 'directionY', 'directionZ'],
                defaultDirection: { x: 0, y: 1, z: 0 },
                description: 'Travel direction for point/cone/box; orients the disc, dome, or arc for circle, hemisphere, and sphere.'
            },
            directionY: {
                type: 'number', label: 'Direction Y', min: -1, max: 1, step: 0.1,
                editor: 'hidden'
            },
            directionZ: {
                type: 'number', label: 'Direction Z', min: -1, max: 1, step: 0.1,
                editor: 'hidden'
            },
            spread: {
                type: 'number', label: 'Spread degrees', min: 0, max: 180, step: 1,
                editor: 'range-number', group: 'Shape',
                visibleWhen: directionVisible
            },
            speed: {
                type: 'number', label: 'Initial speed', min: 0, max: 1000, step: 0.1,
                editor: 'range-number', sliderMax: 20, group: 'Motion'
            },
            speedVariance: {
                type: 'number', label: 'Speed variance', min: 0, max: 1, step: 0.05,
                editor: 'range-number', group: 'Motion',
                description: 'Randomizes each particle’s speed by up to this fraction.'
            },
            lifetime: {
                type: 'number', label: 'Lifetime seconds', min: 0.05, max: 120, step: 0.05,
                editor: 'range-number', sliderMax: 12, group: 'Motion'
            },
            lifetimeVariance: {
                type: 'number', label: 'Lifetime variance', min: 0, max: 1, step: 0.05,
                editor: 'range-number', group: 'Motion',
                description: 'Randomizes each particle’s lifetime by up to this fraction.'
            },
            gravity: {
                type: 'vector3', label: 'Gravity', min: -1000, max: 1000,
                group: 'Motion',
                description: 'Constant acceleration applied to every particle, in units per second squared.'
            },
            damping: {
                type: 'number', label: 'Damping', min: 0, max: 10, step: 0.1,
                editor: 'range-number', group: 'Motion',
                description: 'Slows particles over time, like air drag.'
            },
            noiseStrength: {
                type: 'number', label: 'Noise strength', min: 0, max: 100, step: 0.5,
                editor: 'range-number', sliderMax: 20, group: 'Motion',
                description: 'Turbulence force applied to particle velocities; 0 disables noise.'
            },
            noiseFrequency: {
                type: 'number', label: 'Noise frequency', min: 0.1, max: 10, step: 0.1,
                editor: 'range-number', group: 'Motion',
                description: 'Spatial scale of the turbulence; higher values swirl more tightly.'
            },
            simulationSpace: {
                type: 'enum',
                label: 'Simulation space',
                group: 'Motion',
                options: [
                    { value: 'local', label: 'Local (follow object)' },
                    { value: 'world', label: 'World (trail behind)' }
                ],
                description: 'World-space particles stay where they were emitted when the object moves.'
            },
            colorOverLife: {
                type: 'gradient', label: 'Color over lifetime',
                group: 'Color & Size',
                description: 'Tint and transparency of each particle across its life; stops support alpha.'
            },
            fadeOut: {
                type: 'boolean', label: 'Fade out', group: 'Color & Size',
                description: 'Additionally fades every particle to fully transparent by the end of its life.'
            },
            sizeOverLife: {
                type: 'curve', label: 'Size over lifetime', minValue: 0, maxValue: 100,
                group: 'Color & Size',
                description: 'World-space particle size across each particle’s life.'
            },
            startRotation: {
                type: 'number', label: 'Start rotation degrees', min: 0, max: 360, step: 1,
                editor: 'range-number', group: 'Rotation',
                description: 'Each particle starts at a random sprite angle between minus and plus this value.'
            },
            rotationSpeed: {
                type: 'number', label: 'Rotation speed deg/s', min: -3600, max: 3600, step: 1,
                editor: 'range-number', sliderMin: -720, sliderMax: 720, group: 'Rotation'
            },
            rotationSpeedVariance: {
                type: 'number', label: 'Rotation speed variance', min: 0, max: 1, step: 0.05,
                editor: 'range-number', group: 'Rotation',
                description: 'Randomizes each particle’s rotation speed by up to this fraction.'
            },
            blending: {
                type: 'enum',
                label: 'Blending',
                group: 'Texture',
                options: PARTICLE_BLENDING_OPTIONS.map((option) => ({ ...option })),
                description: 'Controls how particles combine with the scene. '
                    + 'Subtractive and Multiply preserve texture alpha, soft edges, and lifetime fades.'
            },
            texture: {
                type: 'asset', assetKind: 'image/', label: 'Particle texture',
                group: 'Texture',
                description: 'Optional sprite image sampled instead of the built-in soft disc.'
            },
            tilesX: {
                type: 'integer', label: 'Flipbook columns', min: 1, max: 16,
                group: 'Texture',
                description: 'Horizontal tiles in the texture sheet; leave at 1 for a plain sprite.'
            },
            tilesY: {
                type: 'integer', label: 'Flipbook rows', min: 1, max: 16,
                group: 'Texture',
                description: 'Vertical tiles in the texture sheet; leave at 1 for a plain sprite.'
            },
            frameOverLife: {
                type: 'boolean', label: 'Animate frames over lifetime',
                group: 'Texture',
                description: 'Plays through the flipbook across each particle’s life; off always shows the first tile.'
            },
            offsetX: {
                type: 'number', label: 'Local offset X', min: -10000, max: 10000, step: 0.1,
                group: 'Placement'
            },
            offsetY: {
                type: 'number', label: 'Local offset Y', min: -10000, max: 10000, step: 0.1,
                group: 'Placement'
            },
            offsetZ: {
                type: 'number', label: 'Local offset Z', min: -10000, max: 10000, step: 0.1,
                group: 'Placement'
            },
            showGizmo: {
                type: 'boolean', label: 'Show direction gizmo', group: 'Gizmos',
                description: 'Shows the emitter direction and authored emission solid angle.'
            },
            showVolume: {
                type: 'boolean', label: 'Show emitter volume', group: 'Gizmos',
                description: 'Shows the emitter shape, or the estimated travel volume for point emitters.'
            }
        },
        migrations: {
            1(component) {
                const properties = { ...(component.properties || {}) };
                const stops = legacyColorStops(properties);
                const sizeKeys = legacySizeKeys(properties);
                const gravity = finiteNumber(properties.gravity, -1.5, -1000, 1000);
                delete properties.startColor;
                delete properties.endColor;
                delete properties.startSize;
                delete properties.endSize;
                return {
                    ...component,
                    version: 2,
                    enabled: component.enabled !== false,
                    properties: {
                        ...properties,
                        colorOverLife: stops,
                        sizeOverLife: sizeKeys,
                        gravity: { x: 0, y: gravity, z: 0 },
                        // v1 always multiplied particle alpha by the remaining
                        // lifetime fraction; keep that exact look.
                        fadeOut: true
                    }
                };
            },
            2(component) {
                const properties = { ...(component.properties || {}) };
                return {
                    ...component,
                    version: 3,
                    enabled: component.enabled !== false,
                    properties: {
                        ...properties,
                        // Version 2 advanced once per rendered frame. Keep that
                        // integration contract for saved effects while new v3
                        // emitters opt into fixed 60 Hz stepping by default.
                        simulationMode: 'frame',
                        playbackSpeed: 1,
                        rateOverDistance: 0,
                        seed: integer(
                            properties.seed,
                            seedFromComponentId(component.id),
                            0,
                            MAX_PARTICLE_SEED
                        )
                    }
                };
            },
            3(component) {
                return {
                    ...component,
                    version: 4,
                    enabled: component.enabled !== false,
                    // Version 4 expands the persisted blending enum. Existing
                    // normal/additive effects need no visual migration.
                    properties: { ...(component.properties || {}) }
                };
            }
        },
        actions: {
            start: runtimeAction('Start emitting', 'startEmission'),
            stop: runtimeAction('Stop emitting', 'stopEmission'),
            pause: runtimeAction('Pause simulation', 'pause'),
            resume: runtimeAction('Resume simulation', 'resume'),
            restart: runtimeAction('Restart from seed', 'restartEmission'),
            burst: runtimeAction('Burst particles', 'burst'),
            reset: runtimeAction('Clear particles', 'reset')
        },
        runtimeControls: [
            {
                type: 'button', action: 'restart', label: 'Restart effect',
                description: 'Clears live particles and replays the authored random seed.'
            },
            { type: 'button', action: 'pause', label: 'Pause simulation' },
            { type: 'button', action: 'resume', label: 'Resume simulation' },
            { type: 'button', action: 'burst', label: 'Burst now' }
        ],
        replication: createSharedPlaybackReplication({
            commands: ['start', 'stop', 'pause', 'resume', 'restart', 'burst', 'reset'],
            snapshotHz: 2,
            validateState: (state) => {
                const checkpoint = state.checkpoint;
                const checkpointNumbers = checkpoint && [
                    checkpoint.at,
                    checkpoint.simulationAt,
                    checkpoint.emissionAccumulator,
                    checkpoint.distanceEmissionAccumulator,
                    checkpoint.emissionElapsed,
                    checkpoint.delayRemaining,
                    checkpoint.burstTimer,
                    checkpoint.fixedAccumulator
                ];
                if (typeof state.emitting !== 'boolean'
                    || typeof state.paused !== 'boolean'
                    || !Number.isSafeInteger(state.seed)
                    || state.seed < 0
                    || state.seed > MAX_PARTICLE_SEED
                    || !['start', 'stop', 'pause', 'resume', 'restart', 'burst', 'reset']
                        .includes(state.action)
                    || !state.actionArgs
                    || typeof state.actionArgs !== 'object'
                    || Array.isArray(state.actionArgs)
                    || !Number.isFinite(state.actionAt)
                    || state.actionAt < 0
                    || state.actionAt > 365 * 24 * 60 * 60
                    || !checkpoint
                    || checkpoint.version !== 1
                    || !Number.isSafeInteger(checkpoint.randomState)
                    || checkpoint.randomState < 0
                    || checkpoint.randomState > 0xffffffff
                    || !checkpointNumbers.every((value) =>
                        Number.isFinite(value) && value >= 0
                        && value <= 365 * 24 * 60 * 60)) return false;
                return state.action !== 'burst'
                    || (Number.isSafeInteger(state.actionArgs.count)
                        && state.actionArgs.count >= 1
                        && state.actionArgs.count <= MAX_PARTICLE_COUNT);
            }
        }),
        createRuntime: (context) => new ParticleEffectsComponentRuntime(context)
    };
}
