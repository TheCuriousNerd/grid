import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import {
    COLOR_LUT_SIZE,
    MAX_PARTICLE_COUNT,
    ParticleEffectsComponentRuntime,
    buildParticleColorLUT,
    createParticleEffectsComponentDefinition,
    resolveParticleEmitterConfig,
    sampleParticleColorLUT
} from '../src/modules/core/components/builtins/ParticleEffectsComponent.js';
import { ComponentRegistry } from '../src/modules/core/components/ComponentRegistry.js';
import {
    evaluateSanitizedCurve,
    sanitizeGradient
} from '../src/modules/core/components/PropertyValues.js';

function makeComponent(properties, id = 'particles-1') {
    return {
        id,
        type: 'particle-effects',
        version: 2,
        enabled: true,
        properties: {
            ...createParticleEffectsComponentDefinition().defaultProperties,
            ...properties
        }
    };
}

function makeContext(component, object, { sceneRoot = null } = {}) {
    let current = component;
    const statuses = [];
    const context = {
        grid: {
            modules: {
                get(id) {
                    if (id === 'core.scene' && sceneRoot) return { scene: sceneRoot };
                    return null;
                }
            }
        },
        object,
        component: current,
        getComponent: () => current,
        setStatus(state, message = '') {
            statuses.push({ state, message });
        },
        releaseAsset() {}
    };
    return {
        context,
        statuses,
        setComponent(next) {
            current = next;
            context.component = next;
        }
    };
}

function makeRuntime(properties, options = {}) {
    const root = new THREE.Group();
    const object = { id: 'particle-host', mesh: root };
    const component = makeComponent({ autoplay: false, ...properties });
    const harness = makeContext(component, object, options);
    const runtime = new ParticleEffectsComponentRuntime(harness.context);
    runtime.start();
    return { runtime, root, object, component, harness };
}

function registryWithParticles() {
    const registry = new ComponentRegistry();
    registry.register(createParticleEffectsComponentDefinition(), { owner: 'test' });
    return registry;
}

test('v1 components migrate to v2 preserving mapped values and identity', () => {
    const registry = registryWithParticles();
    const legacy = {
        id: 'legacy-particles',
        type: 'particle-effects',
        version: 1,
        enabled: true,
        properties: {
            autoplay: true,
            rate: 12,
            maxParticles: 96,
            burstCount: 7,
            lifetime: 1.5,
            speed: 2.5,
            spread: 20,
            gravity: -3,
            directionX: 0,
            directionY: 1,
            directionZ: 0,
            startColor: '#11223344',
            endColor: '#aabbcc',
            startSize: 0.2,
            endSize: 0.05,
            offsetX: 1,
            offsetY: 2,
            offsetZ: 3,
            showGizmo: false,
            showVolume: false
        }
    };
    const prepared = registry.prepare(legacy, 'object');
    assert.equal(prepared.migrated, true);
    assert.deepEqual(prepared.errors, []);
    const component = prepared.component;
    assert.equal(component.id, 'legacy-particles');
    assert.equal(component.type, 'particle-effects');
    assert.equal(component.version, 2);
    assert.deepEqual(component.properties.colorOverLife, [
        { t: 0, color: '#11223344' },
        { t: 1, color: '#aabbcc' }
    ]);
    assert.deepEqual(component.properties.sizeOverLife, [
        { t: 0, v: 0.2 },
        { t: 1, v: 0.05 }
    ]);
    assert.deepEqual(component.properties.gravity, { x: 0, y: -3, z: 0 });
    assert.equal(component.properties.fadeOut, true, 'legacy forced alpha fade is preserved');
    for (const legacyKey of ['startColor', 'endColor', 'startSize', 'endSize']) {
        assert.equal(legacyKey in component.properties, false,
            `migration removed the superseded '${legacyKey}' property`);
    }
    // Untouched authored values and new defaults survive side by side.
    assert.equal(component.properties.rate, 12);
    assert.equal(component.properties.shape, 'point');
    assert.equal(component.properties.simulationSpace, 'local');
    assert.equal(component.properties.speedVariance, 0.25);
    assert.equal(component.properties.lifetimeVariance, 0.2);
    assert.equal(component.properties.blending, 'normal');
});

test('migrated configuration reproduces the legacy color, size, and fade math', () => {
    const registry = registryWithParticles();
    const prepared = registry.prepare({
        id: 'legacy-look',
        type: 'particle-effects',
        version: 1,
        enabled: true,
        properties: {
            startColor: '#ffffff80',
            endColor: '#204060',
            startSize: 0.1,
            endSize: 0.02,
            gravity: -1
        }
    }, 'object');
    assert.deepEqual(prepared.errors, []);
    const config = resolveParticleEmitterConfig(prepared.component.properties);

    const start = new THREE.Color('#ffffff');
    const end = new THREE.Color('#204060');
    const sample = { r: 0, g: 0, b: 0, a: 1 };
    for (const progress of [0, 0.25, 0.5, 0.75, 1]) {
        const expected = start.clone().lerp(end, progress);
        sampleParticleColorLUT(config.colorLUT, progress, sample);
        assert.ok(Math.max(
            Math.abs(sample.r - expected.r),
            Math.abs(sample.g - expected.g),
            Math.abs(sample.b - expected.b)
        ) < 1e-6, `two-stop gradient matches the legacy linear lerp at ${progress}`);
        const expectedAlpha = THREE.MathUtils.lerp(128 / 255, 1, progress);
        assert.ok(Math.abs(sample.a - expectedAlpha) < 1e-6);
        const expectedSize = THREE.MathUtils.lerp(0.1, 0.02, progress);
        assert.ok(Math.abs(
            evaluateSanitizedCurve(config.sizeCurve, progress) - expectedSize
        ) < 1e-9, `two-key size curve matches the legacy lerp at ${progress}`);
    }
    assert.equal(config.fadeOut, true);
    assert.deepEqual(config.gravity, { x: 0, y: -1, z: 0 });
});

test('color LUT respects multi-stop gradients and interpolated alpha', () => {
    const lut = buildParticleColorLUT(sanitizeGradient([
        { t: 0, color: '#000000' },
        { t: 0.5, color: '#ffffffff' },
        { t: 1, color: '#00000000' }
    ]));
    assert.equal(lut.length, COLOR_LUT_SIZE * 4);
    const sample = { r: 0, g: 0, b: 0, a: 0 };
    sampleParticleColorLUT(lut, 0, sample);
    assert.deepEqual([sample.r, sample.g, sample.b, sample.a], [0, 0, 0, 1]);
    sampleParticleColorLUT(lut, 0.5, sample);
    assert.ok(sample.r > 0.95 && sample.a > 0.95,
        'an interior stop peaks at its authored value within LUT resolution');
    sampleParticleColorLUT(lut, 1, sample);
    assert.ok(sample.r < 1e-6 && sample.a < 1e-6);
    sampleParticleColorLUT(lut, 0.75, sample);
    assert.ok(Math.abs(sample.a - 0.5) < 0.02, 'alpha interpolates between stops');
});

test('emitter shapes spawn within their authored bounds', () => {
    const cases = [
        {
            properties: { shape: 'sphere', shapeRadius: 2, radiusThickness: 0, speedVariance: 0, speed: 1 },
            check(particle) {
                const radius = Math.hypot(
                    particle.position.x, particle.position.y, particle.position.z);
                assert.ok(radius <= 2 + 1e-9, 'sphere volume stays within its radius');
                const outward = particle.position.x * particle.velocity.x
                    + particle.position.y * particle.velocity.y
                    + particle.position.z * particle.velocity.z;
                assert.ok(outward >= -1e-9, 'sphere particles travel outward');
                assert.ok(Math.abs(Math.hypot(
                    particle.velocity.x, particle.velocity.y, particle.velocity.z) - 1) < 1e-6);
            }
        },
        {
            properties: { shape: 'sphere', shapeRadius: 2, radiusThickness: 1 },
            check(particle) {
                const radius = Math.hypot(
                    particle.position.x, particle.position.y, particle.position.z);
                assert.ok(Math.abs(radius - 2) < 1e-6, 'radius thickness 1 emits from the surface only');
            }
        },
        {
            properties: { shape: 'hemisphere', shapeRadius: 1.5, radiusThickness: 0 },
            check(particle) {
                assert.ok(particle.position.y >= -1e-9, 'hemisphere stays on the directed side');
                assert.ok(particle.velocity.y >= -1e-9);
                assert.ok(Math.hypot(
                    particle.position.x, particle.position.y, particle.position.z) <= 1.5 + 1e-9);
            }
        },
        {
            properties: { shape: 'box', boxSize: { x: 2, y: 4, z: 6 }, spread: 0, speedVariance: 0 },
            check(particle) {
                assert.ok(Math.abs(particle.position.x) <= 1 + 1e-9);
                assert.ok(Math.abs(particle.position.y) <= 2 + 1e-9);
                assert.ok(Math.abs(particle.position.z) <= 3 + 1e-9);
                assert.ok(particle.velocity.y > 0, 'box particles travel along the authored direction');
            }
        },
        {
            properties: { shape: 'circle', shapeRadius: 3, radiusThickness: 0, arc: 90, speedVariance: 0 },
            check(particle) {
                assert.ok(Math.abs(particle.position.y) < 1e-9, 'circle spawns in its disc plane');
                assert.ok(Math.hypot(particle.position.x, particle.position.z) <= 3 + 1e-9);
                assert.ok(particle.position.x >= -1e-9 && particle.position.z >= -1e-9,
                    'a 90-degree arc restricts the spawn azimuth');
                assert.ok(Math.abs(particle.velocity.y) < 1e-9, 'circle particles travel radially');
            }
        },
        {
            properties: { shape: 'cone', shapeRadius: 1.2, radiusThickness: 1, spread: 0, speedVariance: 0 },
            check(particle) {
                assert.ok(Math.abs(particle.position.y) < 1e-9, 'cone spawns on its base disc');
                assert.ok(Math.abs(
                    Math.hypot(particle.position.x, particle.position.z) - 1.2) < 1e-6);
                assert.ok(Math.abs(particle.velocity.y - 1.5) < 1e-9,
                    'zero spread sends cone particles straight along the direction');
            }
        }
    ];
    for (const { properties, check } of cases) {
        const { runtime } = makeRuntime({ maxParticles: 256, ...properties });
        runtime.burst({ count: 200 });
        assert.equal(runtime.particles.length, 200);
        for (const particle of runtime.particles) check(particle);
        runtime.destroy();
    }
});

test('particle pooling recycles objects without leaking live particles', () => {
    const { runtime } = makeRuntime({
        maxParticles: 8,
        lifetime: 0.1,
        lifetimeVariance: 0,
        rate: 0
    });
    runtime.burst({ count: 8 });
    assert.equal(runtime.particles.length, 8);
    assert.equal(runtime.pool.length, 0);
    const firstBatch = new Set(runtime.particles);

    runtime.updateFrame(0.2);
    assert.equal(runtime.particles.length, 0, 'expired particles are compacted out');
    assert.equal(runtime.pool.length, 8, 'expired particles return to the pool');

    runtime.burst({ count: 4 });
    assert.equal(runtime.pool.length, 4);
    for (const particle of runtime.particles) {
        assert.ok(firstBatch.has(particle), 'emission reuses pooled particle objects');
        assert.equal(runtime.pool.includes(particle), false,
            'a live particle is never simultaneously pooled');
        assert.equal(particle.age, 0, 'recycled particles restart their life');
    }

    runtime.reset();
    assert.equal(runtime.particles.length, 0);
    assert.equal(runtime.pool.length, 8);
    assert.equal(runtime.geometry.drawRange.count, 0);
    assert.equal(new Set(runtime.pool).size, 8, 'reset does not duplicate pooled objects');
    runtime.destroy();
});

test('buffers allocate at the authored capacity and follow capacity changes', () => {
    const { runtime, harness, component } = makeRuntime({ maxParticles: 16 });
    assert.equal(runtime.geometry.getAttribute('position').count, 16);
    assert.equal(runtime.geometry.getAttribute('aAngle').count, 16);
    assert.equal(runtime.geometry.getAttribute('aProgress').count, 16);
    runtime.burst({ count: 16 });
    assert.equal(runtime.particles.length, 16);
    const positionAttribute = runtime.geometry.getAttribute('position');
    assert.equal(positionAttribute.updateRanges?.length, 1);
    assert.deepEqual(positionAttribute.updateRanges[0], { start: 0, count: 48 },
        'uploads cover exactly the live range');

    const previous = JSON.stringify(component);
    const next = makeComponent({ ...component.properties, maxParticles: 4 }, component.id);
    harness.setComponent(next);
    runtime.update(next, previous);
    assert.equal(runtime.geometry.getAttribute('position').count, 4);
    assert.equal(runtime.particles.length, 4, 'live particles are trimmed to the new capacity');
    assert.equal(runtime.pool.length, 12, 'trimmed particles return to the pool');
    runtime.destroy();
});

test('world simulation space detaches trails from the moving emitter', () => {
    const sceneRoot = new THREE.Group();
    const { runtime, root } = makeRuntime({
        simulationSpace: 'world',
        shape: 'point',
        speed: 0,
        offsetY: 1,
        gravity: { x: 0, y: 0, z: 0 }
    }, { sceneRoot });
    sceneRoot.add(root);
    root.position.set(5, 0, 0);
    root.updateMatrixWorld(true);

    assert.equal(runtime.points.parent, sceneRoot, 'world particles render under the scene root');
    assert.deepEqual(runtime.points.position.toArray(), [0, 0, 0]);
    runtime.burst({ count: 3 });
    for (const particle of runtime.particles) {
        assert.ok(Math.abs(particle.position.x - 5) < 1e-9);
        assert.ok(Math.abs(particle.position.y - 1) < 1e-9,
            'the emitter offset applies in the object frame before world transform');
    }

    root.position.set(9, 0, 0);
    root.updateMatrixWorld(true);
    runtime.updateFrame(0.05);
    for (const particle of runtime.particles) {
        assert.ok(Math.abs(particle.position.x - 5) < 1e-9,
            'existing world-space particles stay put when the object moves');
    }
    runtime.burst({ count: 1 });
    assert.ok(Math.abs(runtime.particles.at(-1).position.x - 9) < 1e-9,
        'new particles spawn at the emitter’s current world position');

    runtime.destroy();
    assert.equal(sceneRoot.children.includes(runtime.points), false);
    assert.equal(sceneRoot.children.length, 1, 'only the host object remains after destroy');
});

test('local simulation space keeps the legacy parenting and offset', () => {
    const { runtime, root } = makeRuntime({ offsetX: 1, offsetY: 2, offsetZ: 3 });
    assert.equal(runtime.points.parent, root);
    assert.deepEqual(runtime.points.position.toArray(), [1, 2, 3]);
    runtime.destroy();
});

test('emission timing honors start delay, duration, and scheduled bursts', () => {
    const delayed = makeRuntime({ rate: 100, startDelay: 0.2, lifetime: 5 });
    delayed.runtime.startEmission();
    delayed.runtime.updateFrame(0.1);
    assert.equal(delayed.runtime.particles.length, 0, 'nothing emits during the start delay');
    delayed.runtime.updateFrame(0.2);
    assert.ok(delayed.runtime.particles.length >= 9 && delayed.runtime.particles.length <= 11,
        'only the time past the delay produces particles');
    delayed.runtime.destroy();

    const finite = makeRuntime({ rate: 100, duration: 0.2, looping: false, lifetime: 5 });
    finite.runtime.startEmission();
    finite.runtime.updateFrame(0.1);
    finite.runtime.updateFrame(0.2);
    const emitted = finite.runtime.particles.length;
    assert.ok(emitted >= 19 && emitted <= 21, 'a finite duration caps total emission');
    assert.equal(finite.runtime.emitting, false, 'a non-looping emitter stops after its duration');
    finite.runtime.updateFrame(0.25);
    assert.equal(finite.runtime.particles.length, emitted, 'no further particles after the duration');
    finite.runtime.destroy();

    const scheduled = makeRuntime({
        rate: 0, burstInterval: 0.1, burstCount: 5, lifetime: 5
    });
    scheduled.runtime.startEmission();
    scheduled.runtime.updateFrame(0.1);
    assert.equal(scheduled.runtime.particles.length, 5);
    scheduled.runtime.updateFrame(0.1);
    assert.equal(scheduled.runtime.particles.length, 10, 'bursts repeat on the authored interval');
    scheduled.runtime.destroy();

    const prewarmed = makeRuntime({
        autoplay: true, prewarm: true, rate: 40, lifetime: 0.5, lifetimeVariance: 0
    });
    assert.ok(prewarmed.runtime.particles.length > 0,
        'a prewarmed emitter starts already populated');
    assert.ok(prewarmed.runtime.geometry.drawRange.count > 0);
    prewarmed.runtime.destroy();
});

test('looping emitters restart their emission window when the duration elapses', () => {
    // duration + startDelay + looping authors a pulsing emitter: emit for
    // `duration`, stay silent for `startDelay`, repeat.
    const pulsed = makeRuntime({
        rate: 100, duration: 0.2, startDelay: 0.1, looping: true, lifetime: 5
    });
    pulsed.runtime.startEmission();
    pulsed.runtime.updateFrame(0.1);
    assert.equal(pulsed.runtime.particles.length, 0, 'initial delay is silent');
    pulsed.runtime.updateFrame(0.2);
    const firstWindow = pulsed.runtime.particles.length;
    assert.ok(firstWindow >= 19 && firstWindow <= 21, 'the first window emits its full budget');
    assert.equal(pulsed.runtime.emitting, true, 'looping keeps the emitter alive past the duration');
    pulsed.runtime.updateFrame(0.1);
    assert.equal(pulsed.runtime.particles.length, firstWindow,
        'the re-armed start delay silences the gap between cycles');
    pulsed.runtime.updateFrame(0.1);
    assert.ok(pulsed.runtime.particles.length > firstWindow,
        'emission resumes when the next cycle begins');
    pulsed.runtime.destroy();

    // Scheduled bursts are cycle-relative: the timer re-arms on every wrap,
    // so an interval longer than the cycle can never fire.
    const outOfWindow = makeRuntime({
        rate: 0, duration: 0.1, looping: true, burstInterval: 0.15, burstCount: 5, lifetime: 5
    });
    outOfWindow.runtime.startEmission();
    for (let i = 0; i < 6; i++) outOfWindow.runtime.updateFrame(0.05);
    assert.equal(outOfWindow.runtime.particles.length, 0,
        'a burst scheduled past the cycle length never fires');
    outOfWindow.runtime.destroy();
});

test('rotation, blending, damping, and noise properties drive the simulation', () => {
    const { runtime, harness, component } = makeRuntime({
        startRotation: 90,
        rotationSpeed: 180,
        rotationSpeedVariance: 0,
        speed: 1,
        speedVariance: 0,
        gravity: { x: 0, y: 0, z: 0 },
        lifetime: 10
    });
    assert.equal(runtime.material.blending, THREE.NormalBlending);
    runtime.burst({ count: 32 });
    assert.ok(runtime.particles.every((particle) =>
        Math.abs(particle.angle) <= Math.PI / 2 + 1e-9));
    assert.ok(runtime.particles.some((particle) => particle.angle !== 0),
        'start rotation randomizes sprite angles');
    const before = runtime.particles[0].angle;
    runtime.updateFrame(0.1);
    assert.ok(Math.abs(runtime.particles[0].angle - before - Math.PI * 0.1) < 1e-9,
        'rotation speed integrates in radians per second');
    assert.ok(Math.abs(
        runtime.geometry.getAttribute('aAngle').getX(0) - runtime.particles[0].angle
    ) < 1e-6, 'sprite angles reach the shader attribute');

    const previous = JSON.stringify(component);
    const next = makeComponent({
        ...component.properties, blending: 'additive', damping: 10
    }, component.id);
    harness.setComponent(next);
    runtime.update(next, previous);
    assert.equal(runtime.material.blending, THREE.AdditiveBlending);
    runtime.updateFrame(0.1);
    const speed = Math.hypot(
        runtime.particles[0].velocity.x,
        runtime.particles[0].velocity.y,
        runtime.particles[0].velocity.z
    );
    assert.equal(speed, 0, 'full damping over one step halts particles');
    runtime.destroy();

    const noisy = makeRuntime({
        speed: 0, gravity: { x: 0, y: 0, z: 0 }, noiseStrength: 10, noiseFrequency: 2,
        lifetime: 10
    });
    noisy.runtime.burst({ count: 8 });
    noisy.runtime.updateFrame(0.1);
    assert.ok(noisy.runtime.particles.some((particle) =>
        Math.hypot(particle.velocity.x, particle.velocity.y, particle.velocity.z) > 1e-6),
    'noise perturbs otherwise motionless particles');
    noisy.runtime.destroy();
});

test('fade-out toggle controls the legacy alpha multiply', () => {
    const fading = makeRuntime({
        colorOverLife: [{ t: 0, color: '#ffffff' }, { t: 1, color: '#ffffff' }],
        fadeOut: true,
        lifetime: 1,
        lifetimeVariance: 0
    });
    fading.runtime.burst({ count: 1 });
    fading.runtime.particles[0].age = 0.5;
    fading.runtime._flushBuffers();
    assert.ok(Math.abs(fading.runtime.geometry.getAttribute('aAlpha').getX(0) - 0.5) < 1e-6);
    fading.runtime.destroy();

    const steady = makeRuntime({
        colorOverLife: [{ t: 0, color: '#ffffff' }, { t: 1, color: '#ffffff' }],
        fadeOut: false,
        lifetime: 1,
        lifetimeVariance: 0
    });
    steady.runtime.burst({ count: 1 });
    steady.runtime.particles[0].age = 0.5;
    steady.runtime._flushBuffers();
    assert.ok(Math.abs(steady.runtime.geometry.getAttribute('aAlpha').getX(0) - 1) < 1e-6,
        'without fade-out the gradient alpha stands alone');
    steady.runtime.destroy();
});

test('schema accepts its own defaults and every emitter shape', () => {
    const registry = registryWithParticles();
    const definition = createParticleEffectsComponentDefinition();
    const component = registry.create('particle-effects');
    assert.deepEqual(registry.validate(component, 'object'), []);
    assert.equal(component.version, 2);
    for (const option of definition.propertySchema.shape.options) {
        const shaped = registry.create('particle-effects', { shape: option.value });
        assert.deepEqual(registry.validate(shaped, 'object'), [],
            `defaults remain valid for the '${option.value}' shape`);
    }
    assert.equal(definition.propertySchema.maxParticles.max, MAX_PARTICLE_COUNT);
    assert.equal(MAX_PARTICLE_COUNT, 5000);
    assert.equal(definition.defaultProperties.maxParticles, 256);
    assert.equal(definition.propertySchema.sizeOverLife.minValue, 0);
    assert.equal(definition.propertySchema.texture.assetKind, 'image/');
    assert.deepEqual(Object.keys(definition.actions), ['start', 'stop', 'burst', 'reset']);
    assert.deepEqual(
        definition.propertySchema.boxSize.visibleWhen,
        { property: 'shape', equals: 'box' }
    );
    assert.deepEqual(
        definition.propertySchema.shapeRadius.visibleWhen.oneOf,
        ['sphere', 'hemisphere', 'circle', 'cone']
    );
    assert.deepEqual(
        definition.propertySchema.spread.visibleWhen.oneOf,
        ['point', 'cone', 'box']
    );
});
