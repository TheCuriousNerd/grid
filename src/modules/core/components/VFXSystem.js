// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
export const VFX_LIMITS = Object.freeze({
    maxEmitters: 16,
    maxModulesPerEmitter: 32,
    maxParticlesPerEffect: 4096,
    maxSpawnPerStep: 512,
    maxEventsPerStep: 256,
    maxSubEmitterDepth: 4,
    maxRibbonSegments: 4096,
    maxLights: 8,
    maxDecals: 32,
    maxFixedSteps: 8,
    maxCollisionQueriesPerStep: 128
});

const MODULE_TYPES = new Set([
    'velocity', 'gravity', 'drag', 'noise', 'attractor', 'vortex', 'vector-field',
    'color-over-life', 'size-over-life', 'collision', 'events', 'sub-emitter'
]);
const RENDERER_TYPES = new Set(['sprite', 'mesh', 'ribbon', 'light', 'decal']);

function finite(value, fallback = 0, min = -Infinity, max = Infinity) {
    const number = Number(value);
    return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
}

function integer(value, fallback, min, max) {
    return Math.round(finite(value, fallback, min, max));
}

function clone(value, fallback = null) {
    try {
        return typeof structuredClone === 'function'
            ? structuredClone(value)
            : JSON.parse(JSON.stringify(value));
    } catch {
        return fallback;
    }
}

function vector(value = {}, fallback = {}) {
    return {
        x: finite(value.x, fallback.x || 0),
        y: finite(value.y, fallback.y || 0),
        z: finite(value.z, fallback.z || 0)
    };
}

function stable(value, fallback = '') {
    return String(value ?? fallback).trim().slice(0, 128);
}

function normalizeModule(raw = {}) {
    const type = MODULE_TYPES.has(raw.type) ? raw.type : 'velocity';
    return {
        id: stable(raw.id || type),
        type,
        enabled: raw.enabled !== false,
        parameters: clone(raw.parameters || raw, {})
    };
}

function normalizeEmitter(raw = {}, index, limits) {
    const modules = (Array.isArray(raw.modules) ? raw.modules : [])
        .slice(0, limits.maxModulesPerEmitter)
        .map(normalizeModule);
    const renderer = raw.renderer && typeof raw.renderer === 'object' ? raw.renderer : {};
    return {
        id: stable(raw.id || `emitter-${index}`),
        enabled: raw.enabled !== false,
        rate: finite(raw.rate, 10, 0, 10000),
        bursts: (Array.isArray(raw.bursts) ? raw.bursts : []).slice(0, 64).map((burst) => ({
            time: finite(burst?.time, 0, 0, 86400),
            count: integer(burst?.count, 1, 0, limits.maxSpawnPerStep),
            repeat: finite(burst?.repeat, 0, 0, 86400)
        })),
        lifetime: finite(raw.lifetime, 2, 0.01, 3600),
        lifetimeVariance: finite(raw.lifetimeVariance, 0, 0, 1),
        speed: finite(raw.speed, 1, -10000, 10000),
        speedVariance: finite(raw.speedVariance, 0, 0, 1),
        direction: vector(raw.direction, { y: 1 }),
        maxParticles: integer(raw.maxParticles, 256, 1, limits.maxParticlesPerEffect),
        seed: integer(raw.seed, index + 1, 0, 0xffffffff),
        duration: finite(raw.duration, 0, 0, 86400),
        looping: raw.looping !== false,
        startDelay: finite(raw.startDelay, 0, 0, 86400),
        modules,
        renderer: {
            type: RENDERER_TYPES.has(renderer.type) ? renderer.type : 'sprite',
            material: clone(renderer.material, null),
            mesh: clone(renderer.mesh, null),
            facing: ['camera', 'velocity', 'axis', 'free'].includes(renderer.facing)
                ? renderer.facing : 'camera',
            sort: renderer.sort !== false,
            width: finite(renderer.width, 0.1, 0, 1000),
            segments: integer(renderer.segments, 32, 1, 1024)
        }
    };
}

export function normalizeVFXAsset(raw = {}, options = {}) {
    const limits = { ...VFX_LIMITS, ...(options.limits || {}) };
    const emitters = (Array.isArray(raw.emitters) ? raw.emitters : [])
        .slice(0, limits.maxEmitters)
        .map((emitter, index) => normalizeEmitter(emitter, index, limits));
    if (!emitters.length) emitters.push(normalizeEmitter({}, 0, limits));
    if (new Set(emitters.map((emitter) => emitter.id)).size !== emitters.length) {
        throw new TypeError('VFX emitter ids must be unique');
    }
    return {
        version: 1,
        id: stable(raw.id || 'vfx'),
        name: String(raw.name || 'VFX').slice(0, 256),
        backend: raw.backend === 'gpu' ? 'gpu' : 'cpu',
        fixedStep: finite(raw.fixedStep, 1 / 60, 1 / 240, 1),
        emitters,
        lod: {
            near: finite(raw.lod?.near, 25, 0, 1_000_000),
            far: finite(raw.lod?.far, 100, 0, 1_000_000),
            farRateScale: finite(raw.lod?.farRateScale, 0.25, 0, 1),
            offscreen: ['run', 'throttle', 'sleep'].includes(raw.lod?.offscreen)
                ? raw.lod.offscreen : 'throttle'
        },
        budgets: {
            particles: integer(raw.budgets?.particles, limits.maxParticlesPerEffect,
                1, limits.maxParticlesPerEffect),
            spawnPerStep: integer(raw.budgets?.spawnPerStep, limits.maxSpawnPerStep,
                1, limits.maxSpawnPerStep),
            eventsPerStep: integer(raw.budgets?.eventsPerStep, limits.maxEventsPerStep,
                1, limits.maxEventsPerStep),
            collisionQueriesPerStep: integer(
                raw.budgets?.collisionQueriesPerStep,
                limits.maxCollisionQueriesPerStep,
                0,
                limits.maxCollisionQueriesPerStep
            ),
            ribbonSegments: integer(raw.budgets?.ribbonSegments, limits.maxRibbonSegments,
                0, limits.maxRibbonSegments)
        }
    };
}

function makeRandom(seed) {
    let state = seed >>> 0 || 0x6d2b79f5;
    const random = () => {
        state += 0x6d2b79f5;
        let value = state;
        value = Math.imul(value ^ value >>> 15, value | 1);
        value ^= value + Math.imul(value ^ value >>> 7, value | 61);
        return ((value ^ value >>> 14) >>> 0) / 4294967296;
    };
    random.getState = () => state >>> 0;
    random.setState = (value) => {
        state = Number(value) >>> 0;
    };
    return random;
}

function evaluateKeys(keys, t, fallback) {
    const ordered = (Array.isArray(keys) ? keys : [])
        .filter((key) => Number.isFinite(Number(key?.t)))
        .sort((a, b) => a.t - b.t);
    if (!ordered.length) return fallback;
    if (t <= ordered[0].t) return clone(ordered[0].value ?? ordered[0].v ?? ordered[0].color, fallback);
    for (let index = 1; index < ordered.length; index++) {
        const right = ordered[index];
        if (t > right.t) continue;
        const left = ordered[index - 1];
        const alpha = (t - left.t) / Math.max(1e-9, right.t - left.t);
        const a = left.value ?? left.v;
        const b = right.value ?? right.v;
        if (typeof a === 'number' && typeof b === 'number') return a + (b - a) * alpha;
        return clone(alpha < 0.5 ? (left.color ?? a) : (right.color ?? b), fallback);
    }
    const last = ordered.at(-1);
    return clone(last.value ?? last.v ?? last.color, fallback);
}

function moduleOf(emitter, type) {
    return emitter.modules.find((module) => module.enabled && module.type === type) || null;
}

function length(x, y, z) {
    return Math.sqrt(x * x + y * y + z * z);
}

/**
 * Bounded CPU VFX graph evaluator. GPU-authored assets intentionally fall back
 * to this evaluator until an adapter proves support; diagnostics expose that
 * fallback instead of silently changing behavior.
 */
export class VFXRuntime {
    constructor(raw, options = {}) {
        this.limits = { ...VFX_LIMITS, ...(options.limits || {}) };
        this.asset = normalizeVFXAsset(raw, { limits: this.limits });
        this.collision = typeof options.collision === 'function' ? options.collision : null;
        this.onEvent = typeof options.onEvent === 'function' ? options.onEvent : null;
        this.emitters = new Map(this.asset.emitters.map((emitter) => [emitter.id, {
            definition: emitter,
            random: makeRandom(emitter.seed),
            particles: [],
            accumulator: 0,
            elapsed: 0,
            cycle: 0,
            playing: emitter.enabled,
            burstCycles: new Map(),
            ribbons: [],
            stats: {
                spawned: 0, died: 0, collisions: 0, dropped: 0,
                collisionQueries: 0, droppedCollisionQueries: 0
            }
        }]));
        this.accumulator = 0;
        this.time = 0;
        this.sequence = 0;
        this.eventQueue = [];
        this.droppedEvents = 0;
        this.collisionQueries = 0;
        this.droppedCollisionQueries = 0;
        this.backend = this.asset.backend === 'gpu' ? 'cpu-fallback' : 'cpu';
        this.destroyed = false;
    }

    start(emitterId = null) {
        for (const emitter of this._matching(emitterId)) emitter.playing = true;
    }

    stop(emitterId = null, { clear = false } = {}) {
        for (const emitter of this._matching(emitterId)) {
            emitter.playing = false;
            if (clear) emitter.particles.length = 0;
        }
    }

    restart(emitterId = null) {
        // A full restart returns the deterministic runtime to its authored
        // origin, including particle ids. Emitter-scoped restarts deliberately
        // retain the global sequence so they cannot collide with particles
        // still owned by another emitter.
        if (emitterId === null) this.sequence = 0;
        for (const emitter of this._matching(emitterId)) {
            emitter.random = makeRandom(emitter.definition.seed);
            emitter.particles.length = 0;
            emitter.accumulator = 0;
            emitter.elapsed = 0;
            emitter.cycle = 0;
            emitter.playing = emitter.definition.enabled;
            emitter.burstCycles.clear();
            emitter.ribbons.length = 0;
        }
        this.accumulator = 0;
        this.time = 0;
        this.eventQueue.length = 0;
        this.droppedEvents = 0;
        this.collisionQueries = 0;
        this.droppedCollisionQueries = 0;
        for (const emitter of this.emitters.values()) {
            emitter.stats = {
                spawned: 0, died: 0, collisions: 0, dropped: 0,
                collisionQueries: 0, droppedCollisionQueries: 0
            };
        }
    }

    burst(emitterId, count = 1, position = {}) {
        const emitter = this.emitters.get(String(emitterId)) || this.emitters.values().next().value;
        if (!emitter) return 0;
        return this._spawn(emitter, integer(count, 1, 0, this.asset.budgets.spawnPerStep), position, 0);
    }

    /**
     * Compact generator checkpoint. Live particles are intentionally omitted:
     * an old late join starts with an empty pool, but future emission, burst
     * schedules, ids, and procedural noise resume from the authority state.
     */
    captureCheckpoint() {
        return {
            version: 1,
            time: this.time,
            // Repeated fixed-step subtraction can leave a harmless negative
            // epsilon. Checkpoints require a non-negative remainder, so
            // canonicalize it instead of making a valid old snapshot fail
            // restoration and fall back to capped replay.
            accumulator: Math.max(0, this.accumulator),
            sequence: this.sequence,
            emitters: [...this.emitters.values()].map((emitter) => ({
                id: emitter.definition.id,
                randomState: emitter.random.getState?.() ?? 0,
                accumulator: Math.max(0, emitter.accumulator),
                elapsed: emitter.elapsed,
                cycle: emitter.cycle,
                playing: emitter.playing,
                burstCycles: [...emitter.burstCycles.entries()]
                    .slice(0, 64)
                    .map(([key, value]) => [String(key).slice(0, 128), Number(value) || 0])
            }))
        };
    }

    restoreCheckpoint(checkpoint) {
        if (!checkpoint || checkpoint.version !== 1
            || !Number.isFinite(checkpoint.time) || checkpoint.time < 0
            || !Number.isFinite(checkpoint.accumulator) || checkpoint.accumulator < 0
            || !Number.isSafeInteger(checkpoint.sequence) || checkpoint.sequence < 0
            || !Array.isArray(checkpoint.emitters)
            || checkpoint.emitters.length > this.emitters.size) return false;
        const states = new Map(checkpoint.emitters.map((state) => [String(state?.id), state]));
        for (const emitter of this.emitters.values()) {
            const state = states.get(emitter.definition.id);
            if (!state
                || !Number.isSafeInteger(state.randomState)
                || state.randomState < 0 || state.randomState > 0xffffffff
                || !Number.isFinite(state.accumulator) || state.accumulator < 0
                || !Number.isFinite(state.elapsed) || state.elapsed < 0
                || !Number.isSafeInteger(state.cycle) || state.cycle < 0
                || typeof state.playing !== 'boolean'
                || !Array.isArray(state.burstCycles)
                || state.burstCycles.length > 64) return false;
        }
        this.time = checkpoint.time;
        this.accumulator = checkpoint.accumulator % Math.max(1e-9, this.asset.fixedStep);
        this.sequence = checkpoint.sequence;
        this.eventQueue.length = 0;
        for (const emitter of this.emitters.values()) {
            const state = states.get(emitter.definition.id);
            emitter.random = makeRandom(emitter.definition.seed);
            emitter.random.setState(state.randomState);
            emitter.particles.length = 0;
            emitter.ribbons.length = 0;
            emitter.accumulator = state.accumulator;
            emitter.elapsed = state.elapsed;
            emitter.cycle = state.cycle;
            emitter.playing = state.playing;
            emitter.burstCycles = new Map(state.burstCycles
                .filter((entry) => Array.isArray(entry)
                    && entry.length === 2
                    && typeof entry[0] === 'string'
                    && entry[0].length <= 128
                    && Number.isSafeInteger(Number(entry[1]))
                    && Number(entry[1]) >= 0)
                .map(([key, value]) => [key, Number(value)]));
        }
        return true;
    }

    _matching(emitterId) {
        return emitterId === null ? this.emitters.values()
            : [this.emitters.get(String(emitterId))].filter(Boolean);
    }

    update(deltaTime, context = {}) {
        if (this.destroyed) return this.getSnapshot();
        const delta = finite(deltaTime, 0, 0, 0.5);
        if (context.visible === false && this.asset.lod.offscreen === 'sleep') return this.getSnapshot();
        const distance = finite(context.distance, 0, 0);
        let rateScale = 1;
        if (distance >= this.asset.lod.far) rateScale = this.asset.lod.farRateScale;
        else if (distance > this.asset.lod.near) {
            const alpha = (distance - this.asset.lod.near)
                / Math.max(1e-9, this.asset.lod.far - this.asset.lod.near);
            rateScale = 1 + (this.asset.lod.farRateScale - 1) * alpha;
        }
        if (context.visible === false && this.asset.lod.offscreen === 'throttle') rateScale *= 0.25;
        this.accumulator += delta;
        let steps = 0;
        while (this.accumulator + 1e-12 >= this.asset.fixedStep && steps < this.limits.maxFixedSteps) {
            this._step(this.asset.fixedStep, { ...context, rateScale });
            this.accumulator -= this.asset.fixedStep;
            steps++;
        }
        if (steps >= this.limits.maxFixedSteps) this.accumulator %= this.asset.fixedStep;
        this.accumulator = Math.max(0, this.accumulator);
        return this.getSnapshot();
    }

    _step(delta, context) {
        this.time += delta;
        this.eventQueue.length = 0;
        context.remainingCollisionQueries = this.asset.budgets.collisionQueriesPerStep;
        let remainingSpawn = this.asset.budgets.spawnPerStep;
        for (const emitter of this.emitters.values()) {
            const definition = emitter.definition;
            emitter.elapsed += delta;
            if (definition.duration > 0 && emitter.elapsed > definition.duration + definition.startDelay) {
                if (definition.looping) {
                    emitter.elapsed = definition.startDelay + ((emitter.elapsed - definition.startDelay) % definition.duration);
                    emitter.cycle++;
                } else emitter.playing = false;
            }
            if (emitter.playing && emitter.elapsed >= definition.startDelay) {
                emitter.accumulator += definition.rate * context.rateScale * delta;
                let count = Math.min(remainingSpawn, Math.floor(emitter.accumulator));
                emitter.accumulator = Math.max(0, emitter.accumulator - count);
                for (const burst of definition.bursts) {
                    const local = Math.max(0, emitter.elapsed - definition.startDelay);
                    const cycle = burst.repeat > 0 ? Math.floor((local - burst.time) / burst.repeat) : 0;
                    const key = `${burst.time}:${burst.repeat}`;
                    if (local >= burst.time && emitter.burstCycles.get(key) !== cycle) {
                        emitter.burstCycles.set(key, cycle);
                        count += burst.count;
                    }
                }
                count = Math.min(count, remainingSpawn);
                remainingSpawn -= this._spawn(emitter, count, context.position, 0);
            }
            this._updateParticles(emitter, delta, context);
        }
        if (context.cameraPosition) {
            const camera = vector(context.cameraPosition);
            for (const state of this.emitters.values()) {
                if (state.definition.renderer.sort === false) continue;
                state.particles.sort((a, b) => {
                    const ad = (a.x - camera.x) ** 2 + (a.y - camera.y) ** 2 + (a.z - camera.z) ** 2;
                    const bd = (b.x - camera.x) ** 2 + (b.y - camera.y) ** 2 + (b.z - camera.z) ** 2;
                    return bd - ad || a.id.localeCompare(b.id);
                });
            }
        }
        for (const event of this.eventQueue) this.onEvent?.(clone(event));
    }

    _spawn(emitter, count, position = {}, depth = 0) {
        const definition = emitter.definition;
        const effectCount = [...this.emitters.values()].reduce((sum, item) => sum + item.particles.length, 0);
        const capacity = Math.min(
            definition.maxParticles - emitter.particles.length,
            this.asset.budgets.particles - effectCount
        );
        const accepted = Math.max(0, Math.min(count, capacity));
        for (let index = 0; index < accepted; index++) {
            const random = emitter.random;
            const lifetime = Math.max(0.01, definition.lifetime
                * (1 + (random() * 2 - 1) * definition.lifetimeVariance));
            const speed = definition.speed * (1 + (random() * 2 - 1) * definition.speedVariance);
            const direction = definition.direction;
            const magnitude = Math.max(1e-9, length(direction.x, direction.y, direction.z));
            const particle = {
                id: `${emitter.definition.id}:${++this.sequence}`,
                emitterId: emitter.definition.id,
                age: 0,
                lifetime,
                x: finite(position?.x, 0),
                y: finite(position?.y, 0),
                z: finite(position?.z, 0),
                vx: direction.x / magnitude * speed,
                vy: direction.y / magnitude * speed,
                vz: direction.z / magnitude * speed,
                size: 1,
                color: '#ffffffff',
                rotation: 0,
                depth,
                renderer: definition.renderer.type,
                alive: true
            };
            emitter.particles.push(particle);
            emitter.stats.spawned++;
            this._queueEvent('spawn', emitter, particle);
        }
        emitter.stats.dropped += Math.max(0, count - accepted);
        return accepted;
    }

    _updateParticles(emitter, delta, context) {
        const gravity = moduleOf(emitter.definition, 'gravity')?.parameters || null;
        const drag = finite(moduleOf(emitter.definition, 'drag')?.parameters?.amount, 0, 0, 100);
        const attractor = moduleOf(emitter.definition, 'attractor')?.parameters || null;
        const vortex = moduleOf(emitter.definition, 'vortex')?.parameters || null;
        const noise = moduleOf(emitter.definition, 'noise')?.parameters || null;
        const color = moduleOf(emitter.definition, 'color-over-life')?.parameters?.keys || null;
        const size = moduleOf(emitter.definition, 'size-over-life')?.parameters?.keys || null;
        const collision = moduleOf(emitter.definition, 'collision')?.parameters || null;
        const survivors = [];
        for (const particle of emitter.particles) {
            particle.age += delta;
            if (particle.age >= particle.lifetime || !particle.alive) {
                emitter.stats.died++;
                this._queueEvent('death', emitter, particle);
                this._spawnSubEmitter(emitter, particle, 'death');
                continue;
            }
            const normalizedAge = particle.age / particle.lifetime;
            if (gravity) {
                particle.vx += finite(gravity.x, 0) * delta;
                particle.vy += finite(gravity.y, -9.81) * delta;
                particle.vz += finite(gravity.z, 0) * delta;
            }
            if (drag > 0) {
                const factor = Math.exp(-drag * delta);
                particle.vx *= factor;
                particle.vy *= factor;
                particle.vz *= factor;
            }
            if (noise) {
                const frequency = finite(noise.frequency, 1, 0.001, 1000);
                const strength = finite(noise.strength, 0, 0, 10000);
                particle.vx += Math.sin((particle.y + this.time) * frequency) * strength * delta;
                particle.vy += Math.cos((particle.z + this.time) * frequency) * strength * delta;
                particle.vz += Math.sin((particle.x - this.time) * frequency) * strength * delta;
            }
            if (attractor) {
                const target = vector(attractor.position);
                const dx = target.x - particle.x;
                const dy = target.y - particle.y;
                const dz = target.z - particle.z;
                const distance = Math.max(0.01, length(dx, dy, dz));
                const force = finite(attractor.strength, 0, -10000, 10000) / distance;
                particle.vx += dx / distance * force * delta;
                particle.vy += dy / distance * force * delta;
                particle.vz += dz / distance * force * delta;
            }
            if (vortex) {
                const center = vector(vortex.position);
                const dx = particle.x - center.x;
                const dz = particle.z - center.z;
                const radius = Math.max(0.01, Math.hypot(dx, dz));
                const force = finite(vortex.strength, 0, -10000, 10000);
                particle.vx += -dz / radius * force * delta;
                particle.vz += dx / radius * force * delta;
            }
            const previous = { x: particle.x, y: particle.y, z: particle.z };
            particle.x += particle.vx * delta;
            particle.y += particle.vy * delta;
            particle.z += particle.vz * delta;
            if (collision && this.collision && context.remainingCollisionQueries > 0) {
                context.remainingCollisionQueries--;
                this.collisionQueries++;
                emitter.stats.collisionQueries++;
                const result = this.collision({
                    from: previous,
                    to: { x: particle.x, y: particle.y, z: particle.z },
                    radius: finite(collision.radius, 0, 0, 1000),
                    layers: collision.layers,
                    particleId: particle.id
                });
                if (result?.hit) {
                    emitter.stats.collisions++;
                    const normal = vector(result.normal, { y: 1 });
                    const dot = particle.vx * normal.x + particle.vy * normal.y + particle.vz * normal.z;
                    const bounce = finite(collision.bounce, 0.5, 0, 1);
                    particle.vx -= (1 + bounce) * dot * normal.x;
                    particle.vy -= (1 + bounce) * dot * normal.y;
                    particle.vz -= (1 + bounce) * dot * normal.z;
                    if (collision.kill === true) particle.alive = false;
                    this._queueEvent('collision', emitter, particle, { hit: clone(result, null) });
                    this._spawnSubEmitter(emitter, particle, 'collision');
                }
            } else if (collision && this.collision) {
                this.droppedCollisionQueries++;
                emitter.stats.droppedCollisionQueries++;
            }
            particle.color = evaluateKeys(color, normalizedAge, particle.color);
            particle.size = finite(evaluateKeys(size, normalizedAge, particle.size), particle.size, 0, 10000);
            if (particle.renderer === 'ribbon') {
                emitter.ribbons.push({
                    emitterId: emitter.definition.id,
                    particleId: particle.id,
                    x: particle.x,
                    y: particle.y,
                    z: particle.z,
                    age: this.time
                });
                if (emitter.ribbons.length > this.asset.budgets.ribbonSegments) {
                    emitter.ribbons.splice(0, emitter.ribbons.length - this.asset.budgets.ribbonSegments);
                }
            }
            survivors.push(particle);
        }
        emitter.particles = survivors;
    }

    _queueEvent(type, emitter, particle, extra = {}) {
        if (this.eventQueue.length >= this.asset.budgets.eventsPerStep) {
            this.droppedEvents++;
            return false;
        }
        this.eventQueue.push({
            id: `${emitter.definition.id}:${particle.id}:${type}:${this.time.toFixed(6)}`,
            type,
            emitterId: emitter.definition.id,
            particleId: particle.id,
            position: { x: particle.x, y: particle.y, z: particle.z },
            ...extra
        });
        return true;
    }

    _spawnSubEmitter(source, particle, trigger) {
        if (particle.depth >= this.limits.maxSubEmitterDepth) return;
        const modules = source.definition.modules.filter((module) =>
            module.enabled && module.type === 'sub-emitter'
            && (module.parameters.trigger || 'death') === trigger);
        for (const module of modules) {
            const target = this.emitters.get(String(module.parameters.emitterId));
            if (!target) continue;
            this._spawn(target, integer(module.parameters.count, 1, 0, 64), particle, particle.depth + 1);
        }
    }

    getSnapshot() {
        return {
            time: this.time,
            backend: this.backend,
            particles: [...this.emitters.values()].flatMap((emitter) =>
                emitter.particles.map((particle) => ({ ...particle }))),
            ribbons: [...this.emitters.values()].flatMap((emitter) => clone(emitter.ribbons, [])),
            events: clone(this.eventQueue, []),
            diagnostics: this.getDiagnostics()
        };
    }

    getDiagnostics() {
        return {
            backend: this.backend,
            requestedBackend: this.asset.backend,
            particleCount: [...this.emitters.values()].reduce((sum, emitter) => sum + emitter.particles.length, 0),
            droppedEvents: this.droppedEvents,
            collisionQueries: this.collisionQueries,
            droppedCollisionQueries: this.droppedCollisionQueries,
            collisionQueryLimitPerStep: this.asset.budgets.collisionQueriesPerStep,
            emitters: [...this.emitters.values()].map((emitter) => ({
                id: emitter.definition.id,
                renderer: emitter.definition.renderer.type,
                playing: emitter.playing,
                particles: emitter.particles.length,
                ribbonSegments: emitter.ribbons.length,
                stats: { ...emitter.stats }
            }))
        };
    }

    destroy() {
        if (this.destroyed) return false;
        this.destroyed = true;
        for (const emitter of this.emitters.values()) {
            emitter.particles.length = 0;
            emitter.ribbons.length = 0;
        }
        this.emitters.clear();
        this.eventQueue.length = 0;
        return true;
    }
}
