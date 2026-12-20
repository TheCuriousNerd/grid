#!/usr/bin/env node
// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
// Deterministic workloads, warmed CPU timings. This measures PhysicsWorld.step,
// not rendering, component traversal, or an adaptive reduction in solver quality.
import { performance } from 'node:perf_hooks';
import { cpus } from 'node:os';
import { PhysicsWorld, PHYSICS_LIMITS } from '../src/modules/core/physics/PhysicsWorld.js';
import {
    PHYSICS_SCENARIOS, PHYSICS_SCENARIO_VERSION,
    scenarioBodyConfiguration, scenarioJointConfiguration
} from '../src/modules/core/physics/PhysicsScenarios.js';

const FIXED_DELTA = 1 / 60;
const SOLVER_OPTIONS = Object.freeze({
    fixedDelta: FIXED_DELTA, substeps: 8, constraintIterations: 3,
    velocityIterations: 2, adaptiveQuality: false, creationHoldSteps: 0
});
const DEFAULTS = Object.freeze({ steps: 120, warmup: 60, runs: 3 });
const WORKLOADS = new Map([
    ['lab-all', { description: 'All Physics Lab scenarios together in one world', build: buildLab }],
    ['sleeping-static', { description: '255 sleeping boxes on 256 static supports', build: buildSleeping }],
    ['independent-contacts', { description: '64 awake bodies with independent floor contacts', build: (world, owner) => buildActive(world, owner, 64) }],
    ['body-limit', { description: '511 awake bodies with independent floor contacts', build: (world, owner) => buildActive(world, owner, PHYSICS_LIMITS.maxBodies - 1) }]
]);

function usage() {
    console.log(`Usage: node scripts/physics-benchmark.mjs [workload ...] [--json] [--steps N] [--warmup N] [--runs N]
Workloads: ${[...WORKLOADS.keys()].join(', ')}
Defaults: ${DEFAULTS.runs} fresh worlds each, ${DEFAULTS.warmup} discarded warmup steps, ${DEFAULTS.steps} measured steps.
Fixed quality: 60 Hz, 8 substeps, 3 position and 2 velocity iterations; adaptation off.
Reports solver CPU milliseconds per fixed step, not renderer FPS. No timing pass/fail threshold.`);
}

function parseArguments(args) {
    const options = { ...DEFAULTS, json: false, selected: [] };
    for (let index = 0; index < args.length; index++) {
        const value = args[index];
        if (value === '--help' || value === '-h') { usage(); process.exit(0); }
        if (value === '--json') { options.json = true; continue; }
        const name = value.replace(/^--/, '');
        if (Object.hasOwn(DEFAULTS, name) && value.startsWith('--')) {
            const number = Number(args[++index]);
            const maximum = name === 'runs' ? 20 : 10000;
            if (!Number.isInteger(number) || number < 1 || number > maximum) {
                throw new Error(`${value} requires an integer from 1 to ${maximum}`);
            }
            options[name] = number;
        } else if (WORKLOADS.has(value)) {
            if (!options.selected.includes(value)) options.selected.push(value);
        } else {
            throw new Error(`Unknown argument '${value}'. Use --help for workloads and options.`);
        }
    }
    if (!options.selected.length) options.selected = [...WORKLOADS.keys()];
    return options;
}

function createGround(world, owner) {
    world.createBody(owner, {
        id: 'ground', type: 'static', position: { x: 0, y: -0.05, z: 0 },
        material: { friction: 0.6, restitution: 0 },
        colliders: [{ id: 'floor', shape: { type: 'box', halfExtents: { x: 500, y: 0.05, z: 500 } } }]
    });
}

function buildLab(world, owner) {
    const motions = [];
    const events = [];
    PHYSICS_SCENARIOS.forEach((scenario, index) => {
        const origin = { x: (index % 5) * 24 - 48, y: 0, z: Math.floor(index / 5) * 24 - 48 };
        const prefix = `${scenario.id}:`;
        for (const spec of scenario.bodies) {
            const config = scenarioBodyConfiguration(spec, origin);
            config.id = prefix + spec.id;
            world.createBody(owner, config);
            if (spec.motion) motions.push({ spec, config });
        }
        for (const spec of scenario.joints) {
            const config = scenarioJointConfiguration(spec);
            world.createJoint(owner, { ...config, id: prefix + config.id,
                bodyA: prefix + config.bodyA, bodyB: prefix + config.bodyB });
        }
        for (const event of scenario.events || []) events.push({ ...event, body: prefix + event.body });
    });
    events.sort((a, b) => a.at - b.at);
    let nextEvent = 0;
    return (frame) => {
        const time = frame * FIXED_DELTA;
        while (nextEvent < events.length && events[nextEvent].at <= time + 1e-9) {
            const event = events[nextEvent++];
            if (event.type !== 'impulse') throw new Error(`Unsupported lab event '${event.type}'`);
            world.applyImpulse(event.body, event.value);
        }
        for (const { spec, config } of motions) {
            if (spec.motion.type !== 'oscillate') throw new Error(`Unsupported lab motion '${spec.motion.type}'`);
            const { axis, amplitude, period } = spec.motion;
            const offset = (1 - Math.cos(((time + FIXED_DELTA) / period) * Math.PI * 2))
                * amplitude / Math.hypot(axis.x, axis.y, axis.z);
            world.setKinematicTarget(config.id, {
                position: { x: config.position.x + axis.x * offset,
                    y: config.position.y + axis.y * offset, z: config.position.z + axis.z * offset },
                rotation: config.rotation
            });
        }
    };
}

function gridPosition(index) {
    return { x: (index % 24) * 2 - 24, z: Math.floor(index / 24) * 2 - 24 };
}

function buildSleeping(world, owner) {
    for (let index = 0; index < 256; index++) {
        const position = gridPosition(index);
        world.createBody(owner, { id: `support-${index}`, type: 'static',
            position: { ...position, y: 0.25 },
            colliders: [{ shape: { type: 'box', halfExtents: { x: 0.6, y: 0.25, z: 0.6 } } }] });
        if (index === 255) continue;
        world.createBody(owner, { id: `sleeping-${index}`, type: 'dynamic', startSleeping: true,
            position: { ...position, y: 0.9 },
            colliders: [{ shape: { type: 'box', halfExtents: { x: 0.4, y: 0.4, z: 0.4 } } }] });
    }
}

function buildActive(world, owner, count) {
    for (let index = 0; index < count; index++) {
        world.createBody(owner, { id: `active-${index}`, type: 'dynamic', canSleep: false,
            position: { ...gridPosition(index), y: 0.4 },
            colliders: [{ shape: index % 2 ? { type: 'sphere', radius: 0.4 }
                : { type: 'box', halfExtents: { x: 0.4, y: 0.4, z: 0.4 } } }] });
    }
}

function validateWorld(world) {
    if (world.recoveredBodies) throw new Error(`${world.recoveredBodies} non-finite bodies required recovery`);
    for (const id of world.bodies.keys()) {
        const state = world.getBodyState(id);
        for (const key of ['position', 'rotation', 'velocity', 'angularVelocity']) {
            if (Object.values(state[key]).some((value) => !Number.isFinite(value))) {
                throw new Error(`Non-finite ${key} for '${id}'`);
            }
        }
    }
    if (world.substeps !== SOLVER_OPTIONS.substeps || world.droppedTime !== 0) {
        throw new Error('Solver quality changed or fixed simulation time was dropped');
    }
    if (world.contactOverflow) throw new Error(`Contact budget exceeded by ${world.contactOverflow}`);
}

function snapshot(world) {
    const bodies = [...world.bodies.values()];
    return {
        bodies: bodies.length, joints: world.joints.size,
        dynamic: bodies.filter((body) => body.type === 'dynamic').length,
        sleeping: bodies.filter((body) => body.type === 'dynamic' && body.sleeping).length,
        contacts: world.lastContactCount
    };
}

function summarize(samples) {
    const sorted = [...samples].sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    return {
        steps: samples.length,
        meanMs: samples.reduce((sum, value) => sum + value, 0) / samples.length,
        medianMs: sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2,
        p95Ms: sorted[Math.ceil(sorted.length * 0.95) - 1]
    };
}

function runWorkload(id, options) {
    const workload = WORKLOADS.get(id);
    const samples = [];
    const runs = [];
    for (let run = 0; run < options.runs; run++) {
        const world = new PhysicsWorld(SOLVER_OPTIONS);
        try {
            const owner = Symbol(id);
            createGround(world, owner);
            const beforeStep = workload.build(world, owner);
            for (let frame = 0; frame < options.warmup; frame++) {
                beforeStep?.(frame);
                world.step(FIXED_DELTA);
            }
            validateWorld(world);
            const start = snapshot(world);
            const runSamples = [];
            for (let frame = 0; frame < options.steps; frame++) {
                beforeStep?.(options.warmup + frame);
                const started = performance.now();
                const result = world.step(FIXED_DELTA);
                const elapsed = performance.now() - started;
                if (result.steps !== 1 || !Number.isFinite(elapsed)) throw new Error('Invalid timed solver step');
                runSamples.push(elapsed);
            }
            validateWorld(world);
            const end = snapshot(world);
            if (id === 'sleeping-static' && end.sleeping !== end.dynamic) {
                throw new Error('Sleeping workload woke unexpectedly');
            }
            runs.push({ ...summarize(runSamples), start, end });
            samples.push(...runSamples);
        } finally {
            world.destroy();
        }
    }
    return { id, description: workload.description, ...summarize(samples), runs };
}

try {
    const options = parseArguments(process.argv.slice(2));
    const started = performance.now();
    const results = options.selected.map((id) => runWorkload(id, options));
    const report = { schemaVersion: 1, scenarioVersion: PHYSICS_SCENARIO_VERSION,
        environment: { node: process.version, platform: process.platform, arch: process.arch, cpu: cpus()[0]?.model || 'unknown' },
        solver: SOLVER_OPTIONS, options, elapsedMs: performance.now() - started, results };
    if (options.json) {
        console.log(JSON.stringify(report, null, 2));
    } else {
        console.log(`Physics solver CPU time · ${options.runs} runs × ${options.steps} measured steps after ${options.warmup} warmup steps`);
        console.log('60 Hz · 8 substeps · 3 position / 2 velocity iterations · adaptive quality off');
        console.log('Workload                 bodies  asleep    mean ms  median ms    p95 ms');
        for (const result of results) {
            const state = result.runs[0].end;
            console.log(`${result.id.padEnd(25)}${String(state.bodies).padStart(6)}${String(state.sleeping).padStart(8)}`
                + `${result.meanMs.toFixed(3).padStart(11)}${result.medianMs.toFixed(3).padStart(11)}${result.p95Ms.toFixed(3).padStart(10)}`);
        }
        console.log('Timings exclude setup, workload controls and state checks. Compare on the same idle host; these are not renderer FPS.');
    }
} catch (error) {
    console.error(`Physics benchmark failed: ${error.message}`);
    process.exitCode = 1;
}
