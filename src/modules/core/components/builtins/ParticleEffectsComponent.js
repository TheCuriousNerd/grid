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

export const MAX_PARTICLE_COUNT = 5000;
export const COLOR_LUT_SIZE = 64;
// Transparent objects are otherwise sorted from their object origins. A
// particle batch can spread far away from its emitter, so an image whose
// origin is closer to the camera may be painted over every particle in the
// batch, including particles that are physically in front of it. Render the
// batch after ordinary transparent surfaces and let the depth buffer decide
// the result per particle fragment.
export const PARTICLE_RENDER_ORDER = 10;

const MAX_PREWARM_STEPS = 240;
const MAX_SCHEDULED_BURSTS_PER_FRAME = 16;
const DEFAULT_START_COLOR = '#fff59d';
const DEFAULT_END_COLOR = '#ff5722';
const DEFAULT_START_SIZE = 0.08;
const DEFAULT_END_SIZE = 0.015;
const EMITTER_SHAPES = ['point', 'sphere', 'hemisphere', 'box', 'circle', 'cone'];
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
        rate: finiteNumber(properties.rate, 20, 0, 1000),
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
        blending: properties.blending === 'additive' ? 'additive' : 'normal',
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
    gl_FragColor = vec4(vColor * base.rgb, vAlpha * base.a);
    if (gl_FragColor.a < 0.001) discard;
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
        this.emissionAccumulator = 0;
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
        this._lutSample = { r: 1, g: 1, b: 1, a: 1 };
    }

    start() {
        if (!this.object?.mesh?.add) throw new Error('This object has no visual root for particles');
        const component = this.context.getComponent();
        const config = this._rebuildConfig(component);
        this._allocateGeometry(config.maxParticles);
        this.material = new THREE.ShaderMaterial({
            vertexShader: VERTEX_SHADER,
            fragmentShader: FRAGMENT_SHADER,
            uniforms: {
                uTexture: { value: null },
                uUseTexture: { value: 0 },
                uTiles: { value: new THREE.Vector2(1, 1) },
                uFrameOverLife: { value: 1 }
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
        this.points.renderOrder = PARTICLE_RENDER_ORDER;
        this.points.frustumCulled = false;
        this._applyPlacement(config, component);
        this._applyMaterialSettings(config);
        if (config.texture) void this._applyConfiguredTexture();
        if (config.autoplay) this._beginEmission(config);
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
            if (properties.autoplay === true) this._beginEmission(config);
            else this.emitting = false;
        }
        const previousSpace = previousProperties?.simulationSpace === 'world' ? 'world' : 'local';
        if (previousProperties && previousSpace !== config.simulationSpace) {
            // Live particle positions are expressed in the previous frame of
            // reference; re-interpreting them in the new one would teleport
            // the effect. Restart the visual cleanly instead.
            while (this.particles.length) this.pool.push(this.particles.pop());
        }
        this._applyPlacement(config, component);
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
        const blending = config.blending === 'additive'
            ? THREE.AdditiveBlending
            : THREE.NormalBlending;
        if (this.material.blending !== blending) {
            this.material.blending = blending;
            this.material.needsUpdate = true;
        }
        this.material.uniforms.uTiles.value.set(config.tilesX, config.tilesY);
        this.material.uniforms.uFrameOverLife.value = config.frameOverLife ? 1 : 0;
    }

    _updateGizmos(config = this._config, component = this.context.getComponent()) {
        disposeComponentGizmo(this.directionGizmo);
        disposeComponentGizmo(this.volumeGizmo);
        this.directionGizmo = null;
        this.volumeGizmo = null;
        if (!this.object?.mesh?.add || this.destroyed || !config) return;
        const offset = new THREE.Vector3(config.offset.x, config.offset.y, config.offset.z);
        if (config.showGizmo) {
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
        if (config.showVolume) {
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

    _beginEmission(config = this._config) {
        this.emitting = true;
        this.emissionAccumulator = 0;
        this._emissionElapsed = 0;
        this._burstTimer = 0;
        this._delayRemaining = config?.startDelay || 0;
        if (config?.prewarm) this._prewarm(config);
    }

    _prewarm(config) {
        // A prewarmed emitter looks like it has already run a full particle
        // lifetime, so the authored start delay is considered served.
        this._delayRemaining = 0;
        const span = Math.max(0.05, config.lifetime);
        const steps = Math.min(MAX_PREWARM_STEPS, Math.max(1, Math.ceil(span * 30)));
        const step = span / steps;
        for (let index = 0; index < steps; index++) this._step(step, config);
        this._flushBuffers();
    }

    startEmission() {
        if (this.destroyed) return false;
        this._beginEmission(this._config || this._rebuildConfig());
        this._setStatus();
        return true;
    }

    stopEmission() {
        if (this.destroyed) return false;
        this.emitting = false;
        this.emissionAccumulator = 0;
        this._delayRemaining = 0;
        this._setStatus();
        return true;
    }

    burst(args = {}) {
        if (this.destroyed) return false;
        const config = this._config || this._rebuildConfig();
        const count = integer(args.count, config.burstCount, 1, MAX_PARTICLE_COUNT);
        this._emit(count, config);
        this._flushBuffers();
        return true;
    }

    reset() {
        if (this.destroyed) return false;
        while (this.particles.length) this.pool.push(this.particles.pop());
        this.emissionAccumulator = 0;
        this._burstTimer = 0;
        this._flushBuffers();
        this._setStatus();
        return true;
    }

    updateFrame(deltaTime) {
        if (this.destroyed || !this.points) return;
        this._syncParent();
        if (!this.emitting && this.particles.length === 0) return;
        const delta = finiteNumber(deltaTime, 0, 0, 0.25);
        const config = this._config || this._rebuildConfig();
        this._step(delta, config);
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
            if (this._delayRemaining >= 0) return;
            active = -this._delayRemaining;
            this._delayRemaining = 0;
        }
        if (config.duration > 0) {
            const remaining = config.duration - this._emissionElapsed;
            if (remaining <= 0) {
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
            while (this._burstTimer >= config.burstInterval
                && fired < MAX_SCHEDULED_BURSTS_PER_FRAME) {
                this._burstTimer -= config.burstInterval;
                this._emit(config.burstCount, config);
                fired++;
            }
            if (fired >= MAX_SCHEDULED_BURSTS_PER_FRAME) {
                this._burstTimer %= config.burstInterval;
            }
        }
        if (config.duration > 0 && this._emissionElapsed >= config.duration) {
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
            return;
        }
        this.emitting = false;
        this._setStatus();
    }

    _emit(count, config) {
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
                * (1 + (Math.random() * 2 - 1) * config.speedVariance);
            this._spawnVelocity.multiplyScalar(speed);
            if (worldSpace) {
                this._spawnPosition.x += config.offset.x;
                this._spawnPosition.y += config.offset.y;
                this._spawnPosition.z += config.offset.z;
                this._spawnPosition.applyMatrix4(this.object.mesh.matrixWorld);
                this._spawnVelocity.applyQuaternion(this._worldQuaternion);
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
                config.lifetime * (1 + (Math.random() * 2 - 1) * config.lifetimeVariance)
            );
            particle.angle = config.startRotation > 0
                ? (Math.random() * 2 - 1) * config.startRotation
                : 0;
            particle.angularVelocity = config.rotationSpeed
                * (1 + (Math.random() * 2 - 1) * config.rotationSpeedVariance);
            particle.seed = Math.random();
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
                (Math.random() - 0.5) * config.boxSize.x,
                (Math.random() - 0.5) * config.boxSize.y,
                (Math.random() - 0.5) * config.boxSize.z
            );
            this._sampleConeDirection(config.spread, velocity);
            return;
        }
        case 'cone': {
            const radius = this._sampleAnnulusRadius(config, 2);
            const azimuth = Math.random() * config.arc;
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
            const azimuth = Math.random() * config.arc;
            const x = Math.cos(azimuth);
            const z = Math.sin(azimuth);
            position.set(x * radius, 0, z * radius).applyQuaternion(this._rotation);
            velocity.set(x, 0, z).applyQuaternion(this._rotation);
            return;
        }
        case 'sphere':
        case 'hemisphere': {
            const cosPolar = config.shape === 'hemisphere'
                ? Math.random()
                : 1 - 2 * Math.random();
            const sinPolar = Math.sqrt(Math.max(0, 1 - cosPolar * cosPolar));
            const azimuth = Math.random() * config.arc;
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
        const cosAngle = THREE.MathUtils.lerp(Math.cos(spread), 1, Math.random());
        const sinAngle = Math.sqrt(Math.max(0, 1 - cosAngle * cosAngle));
        const azimuth = Math.random() * Math.PI * 2;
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
        const u = inner + (1 - inner) * Math.random();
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
        this.context.setStatus('ready', this.emitting ? '' : 'Emitter stopped');
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        this.needsUpdate = false;
        this.emitting = false;
        this.textureGeneration++;
        this.particles.length = 0;
        this.pool.length = 0;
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
        execute(runtime, args) {
            return runtime[method](args);
        }
    };
}

export function createParticleEffectsComponentDefinition() {
    const shapeParamsVisible = { property: 'shape', oneOf: RADIUS_SHAPES };
    const directionVisible = { property: 'shape', oneOf: DIRECTIONAL_SHAPES };
    return {
        type: 'particle-effects',
        version: 2,
        displayName: 'Particle / Effects',
        description: 'Emits a bounded lightweight particle effect from this object.',
        category: 'Effects',
        targets: ['object'],
        allowMultiple: true,
        defaultProperties: {
            autoplay: true,
            rate: 20,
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
            autoplay: { type: 'boolean', label: 'Autoplay' },
            rate: { type: 'number', label: 'Particles per second', min: 0, max: 1000, step: 1 },
            maxParticles: {
                type: 'integer', label: 'Maximum live particles',
                min: 1, max: MAX_PARTICLE_COUNT
            },
            duration: {
                type: 'number', label: 'Emission duration seconds', min: 0, max: 3600, step: 0.1,
                description: 'How long the emitter runs after starting; 0 keeps it running forever.'
            },
            looping: {
                type: 'boolean', label: 'Looping',
                description: 'Restart emission when the duration elapses instead of stopping.'
            },
            startDelay: {
                type: 'number', label: 'Start delay seconds', min: 0, max: 60, step: 0.05,
                description: 'Waits this long after Start or Autoplay before emitting.'
            },
            prewarm: {
                type: 'boolean', label: 'Prewarm',
                description: 'Pre-simulates one particle lifetime on start so the effect begins fully populated.'
            },
            burstCount: {
                type: 'integer', label: 'Burst count', min: 1, max: MAX_PARTICLE_COUNT,
                description: 'Particles per burst, for both the Burst action and scheduled bursts.'
            },
            burstInterval: {
                type: 'number', label: 'Burst interval seconds', min: 0, max: 3600, step: 0.05,
                description: 'Emits a scheduled burst this often while emitting; 0 disables scheduled bursts.'
            },
            shape: {
                type: 'enum',
                label: 'Emitter shape',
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
                visibleWhen: shapeParamsVisible,
                description: 'Radius of the sphere, hemisphere, circle, or cone base.'
            },
            radiusThickness: {
                type: 'number', label: 'Radius thickness', min: 0, max: 1, step: 0.05,
                visibleWhen: shapeParamsVisible,
                description: 'Where inside the radius particles spawn: 0 fills the whole volume, 1 uses only the surface or edge.'
            },
            arc: {
                type: 'number', label: 'Arc degrees', min: 0, max: 360, step: 1,
                visibleWhen: shapeParamsVisible,
                description: 'Azimuth range around the authored direction that the shape emits through.'
            },
            boxSize: {
                type: 'vector3', label: 'Box size', min: 0, max: 1000,
                visibleWhen: { property: 'shape', equals: 'box' },
                description: 'Extents of the box volume, aligned with the object’s local axes.'
            },
            directionX: {
                type: 'number', label: 'Direction', min: -1, max: 1, step: 0.1,
                editor: 'direction3d',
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
                visibleWhen: directionVisible
            },
            speed: { type: 'number', label: 'Initial speed', min: 0, max: 1000, step: 0.1 },
            speedVariance: {
                type: 'number', label: 'Speed variance', min: 0, max: 1, step: 0.05,
                description: 'Randomizes each particle’s speed by up to this fraction.'
            },
            lifetime: { type: 'number', label: 'Lifetime seconds', min: 0.05, max: 120, step: 0.05 },
            lifetimeVariance: {
                type: 'number', label: 'Lifetime variance', min: 0, max: 1, step: 0.05,
                description: 'Randomizes each particle’s lifetime by up to this fraction.'
            },
            gravity: {
                type: 'vector3', label: 'Gravity', min: -1000, max: 1000,
                description: 'Constant acceleration applied to every particle, in units per second squared.'
            },
            damping: {
                type: 'number', label: 'Damping', min: 0, max: 10, step: 0.1,
                description: 'Slows particles over time, like air drag.'
            },
            noiseStrength: {
                type: 'number', label: 'Noise strength', min: 0, max: 100, step: 0.5,
                description: 'Turbulence force applied to particle velocities; 0 disables noise.'
            },
            noiseFrequency: {
                type: 'number', label: 'Noise frequency', min: 0.1, max: 10, step: 0.1,
                description: 'Spatial scale of the turbulence; higher values swirl more tightly.'
            },
            simulationSpace: {
                type: 'enum',
                label: 'Simulation space',
                options: [
                    { value: 'local', label: 'Local (follow object)' },
                    { value: 'world', label: 'World (trail behind)' }
                ],
                description: 'World-space particles stay where they were emitted when the object moves.'
            },
            colorOverLife: {
                type: 'gradient', label: 'Color over lifetime',
                description: 'Tint and transparency of each particle across its life; stops support alpha.'
            },
            fadeOut: {
                type: 'boolean', label: 'Fade out',
                description: 'Additionally fades every particle to fully transparent by the end of its life.'
            },
            sizeOverLife: {
                type: 'curve', label: 'Size over lifetime', minValue: 0, maxValue: 100,
                description: 'World-space particle size across each particle’s life.'
            },
            startRotation: {
                type: 'number', label: 'Start rotation degrees', min: 0, max: 360, step: 1,
                description: 'Each particle starts at a random sprite angle between minus and plus this value.'
            },
            rotationSpeed: {
                type: 'number', label: 'Rotation speed deg/s', min: -3600, max: 3600, step: 1
            },
            rotationSpeedVariance: {
                type: 'number', label: 'Rotation speed variance', min: 0, max: 1, step: 0.05,
                description: 'Randomizes each particle’s rotation speed by up to this fraction.'
            },
            blending: {
                type: 'enum',
                label: 'Blending',
                options: [
                    { value: 'normal', label: 'Normal' },
                    { value: 'additive', label: 'Additive (glow)' }
                ]
            },
            texture: {
                type: 'asset', assetKind: 'image/', label: 'Particle texture',
                description: 'Optional sprite image sampled instead of the built-in soft disc.'
            },
            tilesX: {
                type: 'integer', label: 'Flipbook columns', min: 1, max: 16,
                description: 'Horizontal tiles in the texture sheet; leave at 1 for a plain sprite.'
            },
            tilesY: {
                type: 'integer', label: 'Flipbook rows', min: 1, max: 16,
                description: 'Vertical tiles in the texture sheet; leave at 1 for a plain sprite.'
            },
            frameOverLife: {
                type: 'boolean', label: 'Animate frames over lifetime',
                description: 'Plays through the flipbook across each particle’s life; off always shows the first tile.'
            },
            offsetX: { type: 'number', label: 'Local offset X', min: -10000, max: 10000, step: 0.1 },
            offsetY: { type: 'number', label: 'Local offset Y', min: -10000, max: 10000, step: 0.1 },
            offsetZ: { type: 'number', label: 'Local offset Z', min: -10000, max: 10000, step: 0.1 },
            showGizmo: {
                type: 'boolean', label: 'Show direction gizmo',
                description: 'Shows the emitter direction and authored emission solid angle.'
            },
            showVolume: {
                type: 'boolean', label: 'Show emitter volume',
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
            }
        },
        actions: {
            start: runtimeAction('Start emitting', 'startEmission'),
            stop: runtimeAction('Stop emitting', 'stopEmission'),
            burst: runtimeAction('Burst particles', 'burst'),
            reset: runtimeAction('Clear particles', 'reset')
        },
        createRuntime: (context) => new ParticleEffectsComponentRuntime(context)
    };
}
