import * as THREE from 'three';
import { splitSerializedColor } from '../../../../core/color.js';
import {
    createDirectionGizmo,
    createWireSphereGizmo,
    disposeComponentGizmo
} from '../ComponentGizmos.js';

export const MAX_PARTICLE_COUNT = 2000;

function finiteNumber(value, fallback, min = -Infinity, max = Infinity) {
    const numeric = value === null || (typeof value === 'string' && value.trim() === '')
        ? NaN
        : Number(value);
    return Number.isFinite(numeric) ? THREE.MathUtils.clamp(numeric, min, max) : fallback;
}

function integer(value, fallback, min, max) {
    return Math.round(finiteNumber(value, fallback, min, max));
}

function safeColor(value, fallback) {
    const color = splitSerializedColor(value, fallback);
    return { color: new THREE.Color(color.rgb), alpha: color.alpha };
}

const VERTEX_SHADER = `
attribute float aSize;
attribute float aAlpha;
varying vec3 vColor;
varying float vAlpha;
void main() {
    vColor = color;
    vAlpha = aAlpha;
    vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
    gl_PointSize = max(1.0, aSize * (300.0 / max(0.1, -mvPosition.z)));
    gl_Position = projectionMatrix * mvPosition;
}`;

const FRAGMENT_SHADER = `
varying vec3 vColor;
varying float vAlpha;
void main() {
    vec2 centered = gl_PointCoord - vec2(0.5);
    float distanceToCenter = length(centered);
    if (distanceToCenter > 0.5) discard;
    float softEdge = 1.0 - smoothstep(0.36, 0.5, distanceToCenter);
    gl_FragColor = vec4(vColor, vAlpha * softEdge);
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
        this.emitting = false;
        this.emissionAccumulator = 0;
        this.destroyed = false;
        this.needsUpdate = true;
        this._positions = null;
        this._colors = null;
        this._sizes = null;
        this._alphas = null;
        this._direction = new THREE.Vector3();
        this._rotation = new THREE.Quaternion();
        this._up = new THREE.Vector3(0, 1, 0);
    }

    start() {
        if (!this.object?.mesh?.add) throw new Error('This object has no visual root for particles');
        this._positions = new Float32Array(MAX_PARTICLE_COUNT * 3);
        this._colors = new Float32Array(MAX_PARTICLE_COUNT * 3);
        this._sizes = new Float32Array(MAX_PARTICLE_COUNT);
        this._alphas = new Float32Array(MAX_PARTICLE_COUNT);
        this.geometry = new THREE.BufferGeometry();
        this.geometry.setAttribute('position', new THREE.BufferAttribute(this._positions, 3)
            .setUsage(THREE.DynamicDrawUsage));
        this.geometry.setAttribute('color', new THREE.BufferAttribute(this._colors, 3)
            .setUsage(THREE.DynamicDrawUsage));
        this.geometry.setAttribute('aSize', new THREE.BufferAttribute(this._sizes, 1)
            .setUsage(THREE.DynamicDrawUsage));
        this.geometry.setAttribute('aAlpha', new THREE.BufferAttribute(this._alphas, 1)
            .setUsage(THREE.DynamicDrawUsage));
        this.geometry.setDrawRange(0, 0);
        this.material = new THREE.ShaderMaterial({
            vertexShader: VERTEX_SHADER,
            fragmentShader: FRAGMENT_SHADER,
            vertexColors: true,
            transparent: true,
            depthWrite: false,
            blending: THREE.NormalBlending,
            toneMapped: false
        });
        this.points = new THREE.Points(this.geometry, this.material);
        const component = this.context.getComponent();
        this.points.name = `grid-particle-effect:${component.id}`;
        this.points.userData.entityId = this.object.id;
        this.points.userData.componentId = component.id;
        this.points.userData.materialSurfaceIgnore = true;
        this.points.frustumCulled = false;
        this.object.mesh.add(this.points);
        this._applyEmitterOffset(component);
        this.emitting = component.properties?.autoplay === true;
        this._setStatus();
    }

    update(component, previousSnapshot) {
        let previous = null;
        try { previous = JSON.parse(previousSnapshot || 'null'); } catch { /* use current state */ }
        this._applyEmitterOffset(component);
        const properties = component?.properties || {};
        const limit = integer(properties.maxParticles, 256, 1, MAX_PARTICLE_COUNT);
        if (this.particles.length > limit) this.particles.length = limit;
        if (previous?.properties?.autoplay !== properties.autoplay) {
            this.emitting = properties.autoplay === true;
        }
        this._flushBuffers();
        this._setStatus();
    }

    _applyEmitterOffset(component = this.context.getComponent()) {
        if (!this.points) return;
        const properties = component?.properties || {};
        this.points.position.set(
            finiteNumber(properties.offsetX, 0, -10000, 10000),
            finiteNumber(properties.offsetY, 0, -10000, 10000),
            finiteNumber(properties.offsetZ, 0, -10000, 10000)
        );
        this._updateGizmos(component);
    }

    _updateGizmos(component = this.context.getComponent()) {
        disposeComponentGizmo(this.directionGizmo);
        disposeComponentGizmo(this.volumeGizmo);
        this.directionGizmo = null;
        this.volumeGizmo = null;
        if (!this.object?.mesh?.add || this.destroyed) return;
        const properties = component?.properties || {};
        const offset = new THREE.Vector3(
            finiteNumber(properties.offsetX, 0, -10000, 10000),
            finiteNumber(properties.offsetY, 0, -10000, 10000),
            finiteNumber(properties.offsetZ, 0, -10000, 10000)
        );
        const lifetime = finiteNumber(properties.lifetime, 2, 0.05, 120);
        const speed = finiteNumber(properties.speed, 1.5, 0, 1000);
        const direction = new THREE.Vector3(
            finiteNumber(properties.directionX, 0, -1, 1),
            finiteNumber(properties.directionY, 1, -1, 1),
            finiteNumber(properties.directionZ, 0, -1, 1)
        );
        if (direction.lengthSq() < 1e-8) direction.set(0, 1, 0);
        if (properties.showGizmo === true) {
            this.directionGizmo = createDirectionGizmo({
                direction,
                length: Math.max(0.5, speed * Math.min(lifetime, 5)),
                angle: THREE.MathUtils.degToRad(
                    finiteNumber(properties.spread, 35, 0, 180)
                ),
                color: 0xfb7185,
                componentId: component?.id
            });
            this.directionGizmo.position.copy(offset);
            this.object.mesh.add(this.directionGizmo);
        }
        if (properties.showVolume === true) {
            const gravity = Math.abs(finiteNumber(properties.gravity, -1.5, -1000, 1000));
            const radius = Math.min(10000, Math.max(
                finiteNumber(properties.startSize, 0.08, 0.001, 100),
                speed * lifetime + 0.5 * gravity * lifetime * lifetime
            ));
            this.volumeGizmo = createWireSphereGizmo({
                radius,
                color: 0x38bdf8,
                opacity: 0.46,
                componentId: component?.id
            });
            this.volumeGizmo.position.copy(offset);
            this.object.mesh.add(this.volumeGizmo);
        }
    }

    startEmission() {
        if (this.destroyed) return false;
        this.emitting = true;
        this._setStatus();
        return true;
    }

    stopEmission() {
        if (this.destroyed) return false;
        this.emitting = false;
        this.emissionAccumulator = 0;
        this._setStatus();
        return true;
    }

    burst(args = {}) {
        if (this.destroyed) return false;
        const properties = this.context.getComponent()?.properties || {};
        const count = integer(args.count, integer(properties.burstCount, 24, 1, MAX_PARTICLE_COUNT),
            1, MAX_PARTICLE_COUNT);
        this._emit(count, properties);
        this._flushBuffers();
        return true;
    }

    reset() {
        if (this.destroyed) return false;
        this.particles.length = 0;
        this.emissionAccumulator = 0;
        this._flushBuffers();
        this._setStatus();
        return true;
    }

    updateFrame(deltaTime) {
        if (this.destroyed || !this.points) return;
        if (this.points.parent !== this.object?.mesh && this.object?.mesh?.add) {
            this.object.mesh.add(this.points);
        }
        if (!this.emitting && this.particles.length === 0) return;
        const delta = finiteNumber(deltaTime, 0, 0, 0.25);
        const properties = this.context.getComponent()?.properties || {};
        const limit = integer(properties.maxParticles, 256, 1, MAX_PARTICLE_COUNT);
        if (this.emitting && delta > 0) {
            this.emissionAccumulator += finiteNumber(properties.rate, 20, 0, 1000) * delta;
            const count = Math.min(limit - this.particles.length, Math.floor(this.emissionAccumulator));
            if (count > 0) {
                this.emissionAccumulator -= count;
                this._emit(count, properties);
            } else if (this.particles.length >= limit) {
                this.emissionAccumulator = Math.min(this.emissionAccumulator, 1);
            }
        }

        const gravity = finiteNumber(properties.gravity, -1.5, -1000, 1000);
        let write = 0;
        for (let read = 0; read < this.particles.length; read++) {
            const particle = this.particles[read];
            particle.age += delta;
            if (particle.age >= particle.lifetime) continue;
            particle.velocity.y += gravity * delta;
            particle.position.addScaledVector(particle.velocity, delta);
            this.particles[write++] = particle;
        }
        this.particles.length = Math.min(write, limit);
        this._flushBuffers();
    }

    _emit(count, properties) {
        const limit = integer(properties.maxParticles, 256, 1, MAX_PARTICLE_COUNT);
        const available = Math.max(0, limit - this.particles.length);
        const amount = Math.min(available, count);
        const lifetime = finiteNumber(properties.lifetime, 2, 0.05, 120);
        const speed = finiteNumber(properties.speed, 1.5, 0, 1000);
        const spread = THREE.MathUtils.degToRad(finiteNumber(properties.spread, 35, 0, 180));
        const startSize = finiteNumber(properties.startSize, 0.08, 0.001, 100);
        const endSize = finiteNumber(properties.endSize, 0.015, 0.001, 100);
        const startColor = safeColor(properties.startColor, '#fff59d');
        const endColor = safeColor(properties.endColor, '#ff5722');
        this._direction.set(
            finiteNumber(properties.directionX, 0, -1, 1),
            finiteNumber(properties.directionY, 1, -1, 1),
            finiteNumber(properties.directionZ, 0, -1, 1)
        );
        if (this._direction.lengthSq() < 1e-8) this._direction.set(0, 1, 0);
        this._direction.normalize();
        this._rotation.setFromUnitVectors(this._up, this._direction);

        for (let index = 0; index < amount; index++) {
            const cosAngle = THREE.MathUtils.lerp(Math.cos(spread), 1, Math.random());
            const sinAngle = Math.sqrt(Math.max(0, 1 - cosAngle * cosAngle));
            const azimuth = Math.random() * Math.PI * 2;
            const velocity = new THREE.Vector3(
                Math.cos(azimuth) * sinAngle,
                cosAngle,
                Math.sin(azimuth) * sinAngle
            ).applyQuaternion(this._rotation).multiplyScalar(speed * (0.75 + Math.random() * 0.5));
            this.particles.push({
                position: new THREE.Vector3(),
                velocity,
                age: 0,
                lifetime: lifetime * (0.8 + Math.random() * 0.4),
                startSize,
                endSize,
                startColor: startColor.color.clone(),
                endColor: endColor.color.clone(),
                startAlpha: startColor.alpha,
                endAlpha: endColor.alpha
            });
        }
    }

    _flushBuffers() {
        if (!this.geometry) return;
        const color = new THREE.Color();
        this.particles.forEach((particle, index) => {
            const offset = index * 3;
            const progress = THREE.MathUtils.clamp(particle.age / particle.lifetime, 0, 1);
            this._positions[offset] = particle.position.x;
            this._positions[offset + 1] = particle.position.y;
            this._positions[offset + 2] = particle.position.z;
            color.copy(particle.startColor).lerp(particle.endColor, progress);
            this._colors[offset] = color.r;
            this._colors[offset + 1] = color.g;
            this._colors[offset + 2] = color.b;
            this._sizes[index] = THREE.MathUtils.lerp(particle.startSize, particle.endSize, progress);
            this._alphas[index] = THREE.MathUtils.lerp(
                particle.startAlpha ?? 1,
                particle.endAlpha ?? 1,
                progress
            ) * (1 - progress);
        });
        this.geometry.setDrawRange(0, this.particles.length);
        for (const name of ['position', 'color', 'aSize', 'aAlpha']) {
            this.geometry.getAttribute(name).needsUpdate = true;
        }
    }

    _setStatus() {
        this.context.setStatus('ready', this.emitting ? '' : 'Emitter stopped');
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        this.needsUpdate = false;
        this.emitting = false;
        this.particles.length = 0;
        this.points?.removeFromParent?.();
        disposeComponentGizmo(this.directionGizmo);
        disposeComponentGizmo(this.volumeGizmo);
        this.geometry?.dispose?.();
        this.material?.dispose?.();
        this.points = null;
        this.geometry = null;
        this.material = null;
        this.directionGizmo = null;
        this.volumeGizmo = null;
        this._positions = null;
        this._colors = null;
        this._sizes = null;
        this._alphas = null;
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
    return {
        type: 'particle-effects',
        version: 1,
        displayName: 'Particle / Effects',
        description: 'Emits a bounded lightweight particle effect from this object.',
        category: 'Effects',
        targets: ['object'],
        allowMultiple: true,
        defaultProperties: {
            autoplay: true,
            rate: 20,
            maxParticles: 256,
            burstCount: 24,
            lifetime: 2,
            speed: 1.5,
            spread: 35,
            gravity: -1.5,
            directionX: 0,
            directionY: 1,
            directionZ: 0,
            startColor: '#fff59d',
            endColor: '#ff5722',
            startSize: 0.08,
            endSize: 0.015,
            offsetX: 0,
            offsetY: 0,
            offsetZ: 0,
            showGizmo: false,
            showVolume: false
        },
        propertySchema: {
            autoplay: { type: 'boolean', label: 'Autoplay' },
            rate: { type: 'number', label: 'Particles per second', min: 0, max: 1000, step: 1 },
            maxParticles: { type: 'integer', label: 'Maximum live particles', min: 1, max: MAX_PARTICLE_COUNT },
            burstCount: { type: 'integer', label: 'Burst count', min: 1, max: MAX_PARTICLE_COUNT },
            lifetime: { type: 'number', label: 'Lifetime seconds', min: 0.05, max: 120, step: 0.05 },
            speed: { type: 'number', label: 'Initial speed', min: 0, max: 1000, step: 0.1 },
            spread: { type: 'number', label: 'Spread degrees', min: 0, max: 180, step: 1 },
            showGizmo: {
                type: 'boolean', label: 'Show direction gizmo',
                description: 'Shows the emitter direction and authored emission solid angle.'
            },
            showVolume: {
                type: 'boolean', label: 'Show estimated volume',
                description: 'Shows an approximate maximum travel volume from speed, lifetime, and gravity.'
            },
            gravity: { type: 'number', label: 'Vertical gravity', min: -1000, max: 1000, step: 0.1 },
            directionX: {
                type: 'number', label: 'Direction', min: -1, max: 1, step: 0.1,
                editor: 'direction3d',
                keys: ['directionX', 'directionY', 'directionZ'],
                defaultDirection: { x: 0, y: 1, z: 0 }
            },
            directionY: {
                type: 'number', label: 'Direction Y', min: -1, max: 1, step: 0.1,
                editor: 'hidden'
            },
            directionZ: {
                type: 'number', label: 'Direction Z', min: -1, max: 1, step: 0.1,
                editor: 'hidden'
            },
            startColor: { type: 'color', label: 'Start color' },
            endColor: { type: 'color', label: 'End color' },
            startSize: { type: 'number', label: 'Start size', min: 0.001, max: 100, step: 0.005 },
            endSize: { type: 'number', label: 'End size', min: 0.001, max: 100, step: 0.005 },
            offsetX: { type: 'number', label: 'Local offset X', min: -10000, max: 10000, step: 0.1 },
            offsetY: { type: 'number', label: 'Local offset Y', min: -10000, max: 10000, step: 0.1 },
            offsetZ: { type: 'number', label: 'Local offset Z', min: -10000, max: 10000, step: 0.1 }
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
