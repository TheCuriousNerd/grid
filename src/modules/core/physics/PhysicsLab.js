// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import {
    PHYSICS_SCENARIOS,
    PHYSICS_SCENARIO_VERSION,
    cylinderHullVertices,
    getPhysicsScenario,
    runPhysicsScenario
} from './PhysicsScenarios.js';

// In-world Physics Lab: turns a scenario from PhysicsScenarios.js into an
// ordinary object graph (primitives + Rigid Body / Physics Collider / Physics
// Joint components, a label, and Reset / Go buttons) that is placed through
// core.ui's permission-aware, single-undo graph spawn path.

const DEG = Math.PI / 180;
const CAPSULE_PRIMITIVE = Object.freeze({ radius: 0.35, halfHeight: 0.3 });
const LABEL_COLOR = '#e2e8f0';
const BUTTON_COLORS = Object.freeze({ reset: '#38bdf8', go: '#f97316' });
const LAB_GUTTER = 2;
const LAB_ROW_WIDTH = 34;

function v(x = 0, y = 0, z = 0) {
    return { x, y, z };
}

function add(a, b) {
    return v(a.x + b.x, a.y + b.y, a.z + b.z);
}

function eulerRadians(rotation = {}) {
    return v((rotation.x || 0) * DEG, (rotation.y || 0) * DEG, (rotation.z || 0) * DEG);
}

function componentRecord(id, type, properties, defaultsFor) {
    return {
        id,
        type,
        version: 1,
        enabled: true,
        properties: { ...(defaultsFor?.(type) || {}), ...properties }
    };
}

function componentRef(objectId, componentId) {
    return { kind: 'component', objectId, componentId };
}

/** Object type, object scale and object-local collider properties for one shape. */
function primitiveFor(shape, visual = null) {
    if (visual?.primitive === 'torus') {
        const scale = visual.scale || v(1, 1, 1);
        const collider = shape.type === 'capsule'
            ? {
                shape: 'capsule',
                radius: shape.radius / Math.max(scale.x, scale.z),
                halfHeight: shape.halfHeight / scale.y
            }
            : { shape: 'sphere', radius: (shape.radius || 0.5) / Math.max(scale.x, scale.y, scale.z) };
        return {
            type: 'core:torus',
            scale,
            data: { torusRadius: visual.torusRadius ?? 0.45, torusTube: visual.torusTube ?? 0.18 },
            collider
        };
    }
    if (shape.type === 'sphere') {
        const size = shape.radius * 2;
        return { type: 'core:sphere', scale: v(size, size, size), collider: { shape: 'sphere', radius: 0.5 } };
    }
    if (shape.type === 'capsule') {
        const radial = shape.radius / CAPSULE_PRIMITIVE.radius;
        return {
            type: 'core:capsule',
            scale: v(radial, shape.halfHeight / CAPSULE_PRIMITIVE.halfHeight, radial),
            collider: { shape: 'capsule', radius: CAPSULE_PRIMITIVE.radius, halfHeight: CAPSULE_PRIMITIVE.halfHeight }
        };
    }
    if (shape.type === 'cylinder') {
        return {
            type: 'core:cylinder',
            scale: v(shape.radius * 2, shape.halfHeight * 2, shape.radius * 2),
            collider: { shape: 'convex', vertices: cylinderHullVertices(0.5, 0.5, shape.sides || 16) }
        };
    }
    const half = shape.halfExtents;
    return {
        type: 'core:cube',
        scale: v(half.x * 2, half.y * 2, half.z * 2),
        collider: { shape: 'box', halfExtents: v(0.5, 0.5, 0.5) }
    };
}

/** World-unit collider properties for a compound body hosted on a unit-scale group. */
function worldColliderProperties(shape) {
    if (shape.type === 'sphere') return { shape: 'sphere', radius: shape.radius };
    if (shape.type === 'capsule') return { shape: 'capsule', radius: shape.radius, halfHeight: shape.halfHeight };
    if (shape.type === 'cylinder') {
        return { shape: 'convex', vertices: cylinderHullVertices(shape.radius, shape.halfHeight, shape.sides || 16) };
    }
    return { shape: 'box', halfExtents: { ...shape.halfExtents } };
}

function rigidBodyProperties(body) {
    return {
        bodyType: body.type,
        mass: body.mass,
        friction: body.friction,
        restitution: body.restitution,
        linearDamping: body.linearDamping,
        angularDamping: body.angularDamping,
        gravityScale: body.gravityScale,
        canSleep: body.canSleep,
        initialVelocity: body.velocity || v(),
        initialAngularVelocity: body.angularVelocity || v()
    };
}

function jointProperties(joint, ids) {
    return {
        jointType: joint.type,
        bodyA: componentRef(ids.object(joint.bodyA), ids.body(joint.bodyA)),
        bodyB: componentRef(ids.object(joint.bodyB), ids.body(joint.bodyB)),
        anchorA: { ...joint.anchorA },
        anchorB: { ...joint.anchorB },
        axis: { ...joint.axis },
        restLength: joint.restLength ?? 0,
        stiffness: joint.stiffness,
        damping: joint.damping,
        collideConnected: joint.collideConnected === true,
        limitEnabled: !!joint.limits,
        lowerLimit: joint.limits?.lower ?? 0,
        upperLimit: joint.limits?.upper ?? 0,
        motorEnabled: !!joint.motor,
        motorSpeed: joint.motor?.speed ?? 0,
        motorMaxForce: joint.motor?.maxForce ?? 0
    };
}

function labelText(scenario) {
    const lines = [scenario.title.toUpperCase(), scenario.summary];
    if (scenario.edgeCases?.length) lines.push(`Edge cases: ${scenario.edgeCases.join(' · ')}`);
    return lines.join('\n');
}

/**
 * Builds the object records for one scenario. `createId` must return fresh,
 * unused object IDs; `defaultsFor(type)` supplies registered component
 * defaults so stored records carry complete properties.
 */
export function buildPhysicsLabRecords(scenario, { origin = v(), createId, defaultsFor = null } = {}) {
    if (typeof createId !== 'function') throw new Error('buildPhysicsLabRecords requires createId');
    const records = [];
    const objectIds = new Map(scenario.bodies.map((body) => [body.id, createId()]));
    // Component IDs double as physics body IDs, so every placement gets its
    // own prefix; spawning a scenario twice must not collide.
    const prefix = `lab-${scenario.id}-${String(createId()).replace(/[^a-z0-9]/gi, '').slice(0, 8)}`;
    const componentId = (suffix) => `${prefix}-${suffix}`;
    const ids = {
        object: (bodyId) => objectIds.get(bodyId),
        body: (bodyId) => componentId(`${bodyId}-body`)
    };
    const tag = { scenario: scenario.id, version: PHYSICS_SCENARIO_VERSION };
    const name = (suffix) => `Physics Lab · ${scenario.title} · ${suffix}`;
    const jointsByHost = new Map();
    for (const joint of scenario.joints) {
        if (!jointsByHost.has(joint.bodyA)) jointsByHost.set(joint.bodyA, []);
        jointsByHost.get(joint.bodyA).push(joint);
    }

    for (const body of scenario.bodies) {
        const objectId = objectIds.get(body.id);
        const position = add(origin, body.position);
        const components = [];
        const compound = Array.isArray(body.colliders) && body.colliders.length > 0;
        let type;
        let scale = v(1, 1, 1);
        let extra = {};
        if (compound) {
            type = 'core:group';
            body.colliders.forEach((collider, index) => {
                components.push(componentRecord(componentId(`${body.id}-collider-${index}`), 'physics-collider', {
                    ...worldColliderProperties(collider.shape),
                    localOffset: { ...(collider.position || v()) },
                    localRotation: { ...(collider.rotation || v()) }
                }, defaultsFor));
            });
        } else {
            const primitive = primitiveFor(body.shape, body.visual);
            type = primitive.type;
            scale = primitive.scale;
            extra = primitive.data || {};
            components.push(componentRecord(componentId(`${body.id}-collider`), 'physics-collider',
                primitive.collider, defaultsFor));
        }
        components.push(componentRecord(ids.body(body.id), 'rigid-body', rigidBodyProperties(body), defaultsFor));
        for (const joint of jointsByHost.get(body.id) || []) {
            components.push(componentRecord(componentId(joint.id), 'physics-joint',
                jointProperties(joint, ids), defaultsFor));
        }
        if (body.type === 'kinematic' && body.motion?.type === 'oscillate') {
            const axis = new THREE.Vector3(body.motion.axis.x, body.motion.axis.y, body.motion.axis.z).normalize();
            const travel = axis.multiplyScalar(body.motion.amplitude * 2);
            components.push(componentRecord(componentId(`${body.id}-motion`), 'transform-animator', {
                transformMode: 'relative',
                positionX: travel.x,
                positionY: travel.y,
                positionZ: travel.z,
                duration: body.motion.period / 2,
                easing: 'ease-in-out',
                loop: true,
                pingPong: true,
                autoplay: true
            }, defaultsFor));
        }
        records.push({
            type,
            data: {
                id: objectId,
                position,
                rotation: eulerRadians(body.rotation),
                scale,
                color: body.color,
                name: name(body.label || body.id),
                displayLabel: name(body.label || body.id),
                physicsLab: tag,
                ...extra,
                components
            }
        });
        if (compound) {
            // Visual stand-ins for each collider follow the physics host.
            body.colliders.forEach((collider, index) => {
                const primitive = primitiveFor(collider.shape);
                const offset = collider.position || v();
                records.push({
                    type: primitive.type,
                    data: {
                        id: createId(),
                        position: add(position, offset),
                        rotation: eulerRadians(collider.rotation),
                        scale: primitive.scale,
                        color: body.color,
                        name: name(`${body.label || body.id} ${collider.id || index}`),
                        displayLabel: name(`${body.label || body.id} ${collider.id || index}`),
                        physicsLab: tag,
                        components: [componentRecord(createId(), 'parent-attachment', {
                            parentObjectId: objectId,
                            localX: offset.x,
                            localY: offset.y,
                            localZ: offset.z,
                            localRotationX: collider.rotation?.x || 0,
                            localRotationY: collider.rotation?.y || 0,
                            localRotationZ: collider.rotation?.z || 0,
                            localScaleX: primitive.scale.x,
                            localScaleY: primitive.scale.y,
                            localScaleZ: primitive.scale.z
                        }, defaultsFor)]
                    }
                });
            });
        }
    }

    const front = scenario.footprint.z / 2 + 0.9;
    // The label stands behind the scenario as a backdrop so it never hides
    // the bodies; the Reset / Go pads sit at the front edge.
    records.push({
        type: 'core:group',
        data: {
            id: createId(),
            position: add(origin, v(0, 0, -(scenario.footprint.z / 2 + 0.6))),
            rotation: v(),
            scale: v(1, 1, 1),
            color: LABEL_COLOR,
            name: name('label'),
            displayLabel: name('label'),
            physicsLab: tag,
            components: [componentRecord(componentId('label'), 'text-sign', {
                text: labelText(scenario),
                fontSize: 36,
                width: Math.max(3.2, Math.min(6, scenario.footprint.x * 0.9)),
                height: 1.2,
                offsetX: 0,
                offsetY: 0.9,
                offsetZ: 0
            }, defaultsFor)]
        }
    });
    const dynamicIds = scenario.bodies.filter((body) => body.type === 'dynamic').map((body) => body.id);
    const button = (kind, x, prompt, actions) => ({
        type: 'core:cylinder',
        data: {
            id: createId(),
            position: add(origin, v(x, 0.12, front)),
            rotation: v(),
            scale: v(0.55, 0.24, 0.55),
            color: BUTTON_COLORS[kind],
            name: name(kind === 'reset' ? 'RESET' : 'GO'),
            displayLabel: name(kind === 'reset' ? 'RESET' : 'GO'),
            physicsLab: tag,
            components: [componentRecord(componentId(kind), 'trigger', {
                event: 'interact',
                audience: 'everyone',
                prompt,
                actions
            }, defaultsFor)]
        }
    });
    if (dynamicIds.length) {
        records.push(button('reset', -0.8, `Reset ${scenario.title}`, dynamicIds.map((bodyId) => ({
            type: 'invoke-component-action',
            target: componentRef(ids.object(bodyId), ids.body(bodyId)),
            actionName: 'reset'
        }))));
    }
    const impulses = (scenario.events || []).filter((event) => event.type === 'impulse');
    if (impulses.length) {
        records.push(button('go', 0.8, impulses[0].label || 'Go', impulses.map((event) => ({
            type: 'invoke-component-action',
            target: componentRef(ids.object(event.body), ids.body(event.body)),
            actionName: 'applyImpulse',
            args: { value: { ...event.value } }
        }))));
    }
    return records;
}

/** Row layout for several scenarios, left to right from `origin`. */
export function layoutPhysicsLab(scenarios, origin = v()) {
    const placements = [];
    let x = 0;
    let z = 0;
    let rowDepth = 0;
    for (const scenario of scenarios) {
        const width = scenario.footprint.x + LAB_GUTTER;
        const depth = scenario.footprint.z + LAB_GUTTER + 2.5;
        if (x > 0 && x + width > LAB_ROW_WIDTH) {
            x = 0;
            z += rowDepth;
            rowDepth = 0;
        }
        placements.push({
            scenario,
            origin: add(origin, v(x + width / 2 - (scenario.origin?.x || 0), 0, -(z + depth / 2)))
        });
        x += width;
        rowDepth = Math.max(rowDepth, depth);
    }
    return placements;
}

function formatValue(value) {
    if (!Number.isFinite(value)) return String(value);
    const magnitude = Math.abs(value);
    return magnitude >= 100 ? value.toFixed(1) : magnitude >= 1 ? value.toFixed(2) : value.toFixed(3);
}

/** `physics lab ...` console command. Returns the disposer or null. */
export function registerPhysicsLabConsoleCommand(module, ctx = null) {
    const grid = module?.grid;
    const consoleApi = grid?.modules?.get?.('core.console')?.api;
    if (!consoleApi?.registerCommand) return null;
    const say = (message, color = '#cbd5e1', level = 'log') =>
        grid.modules.get('core.console')?.api?.log?.(message, color, level);
    const usage = () => say(
        'Usage: physics lab [list] | physics lab run [id|all] | physics lab spawn <id|all> [x z] | physics lab clear [id|all]',
        '#67d8ef', 'info');

    const resolveScenarios = (token) => {
        if (!token || token === 'all') return PHYSICS_SCENARIOS;
        const scenario = getPhysicsScenario(token);
        return scenario ? [scenario] : null;
    };

    const defaultOrigin = () => {
        const camera = grid.modules.get('core.scene')?.camera;
        if (!camera?.position) return v();
        const forward = new THREE.Vector3();
        camera.getWorldDirection?.(forward);
        forward.y = 0;
        if (forward.lengthSq() < 1e-6) forward.set(0, 0, -1);
        forward.normalize().multiplyScalar(6);
        return v(camera.position.x + forward.x, 0, camera.position.z + forward.z);
    };

    const defaultsFor = (type) => {
        const definition = grid.modules.get('core.components')?.api?.listDefinitions?.()
            ?.find?.((entry) => entry.type === type);
        return definition?.defaultProperties ? JSON.parse(JSON.stringify(definition.defaultProperties)) : {};
    };

    const createId = () => (globalThis.crypto?.randomUUID?.()
        || `lab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`);

    const dispose = consoleApi.registerCommand('physics', async (args = []) => {
        const words = args.map((entry) => String(entry));
        if (words[0] !== 'lab') {
            usage();
            return;
        }
        const action = (words[1] || 'list').toLowerCase();
        if (action === 'list') {
            say(`Physics Lab — ${PHYSICS_SCENARIOS.length} scenarios`, '#67d8ef', 'info');
            for (const scenario of PHYSICS_SCENARIOS) {
                say(`  ${scenario.id.padEnd(15)} ${scenario.title} — ${scenario.edgeCases.join(', ')}`);
            }
            return;
        }
        if (action === 'run') {
            const scenarios = resolveScenarios(words[2]);
            if (!scenarios) {
                say(`Unknown scenario '${words[2]}'. Try: physics lab list`, '#ff7272', 'error');
                return;
            }
            const World = module.world?.constructor;
            if (typeof World !== 'function') {
                say('The physics world is unavailable.', '#ff7272', 'error');
                return;
            }
            let passed = 0;
            for (const scenario of scenarios) {
                const result = runPhysicsScenario(scenario, { World });
                passed += result.pass ? 1 : 0;
                say(`${result.pass ? 'PASS' : 'FAIL'} ${scenario.id} — ${scenario.title} (${result.timing.meanMs.toFixed(2)} ms/step)`,
                    result.pass ? '#4ade80' : '#ff7272', result.pass ? 'log' : 'warn');
                for (const check of result.checks.filter((entry) => !entry.pass || scenarios.length === 1)) {
                    const unit = check.unit ? ` ${check.unit}` : '';
                    say(`   ${check.pass ? '✓' : '✗'} ${check.label}: ${formatValue(check.value)}${unit} (expected ${check.expected})`);
                }
            }
            say(`${passed}/${scenarios.length} scenarios pass`, '#67d8ef', 'info');
            return;
        }
        if (action === 'spawn') {
            const scenarios = resolveScenarios(words[2]);
            if (!words[2] || !scenarios) {
                say('Usage: physics lab spawn <id|all> [x z]  (see physics lab list)', '#ff7272', 'error');
                return;
            }
            let origin = defaultOrigin();
            if (words.length >= 5) {
                const x = Number(words[3]);
                const z = Number(words[4]);
                if (!Number.isFinite(x) || !Number.isFinite(z)) {
                    say('Spawn coordinates must be finite numbers: physics lab spawn <id|all> <x> <z>', '#ff7272', 'error');
                    return;
                }
                origin = v(x, 0, z);
            }
            const ui = grid.modules.get('core.ui')?.api;
            if (!ui?.spawnEntityGraphFromData) {
                say('World placement is unavailable.', '#ff7272', 'error');
                return;
            }
            const placements = scenarios.length === 1
                ? [{ scenario: scenarios[0], origin }]
                : layoutPhysicsLab(scenarios, origin);
            const records = placements.flatMap(({ scenario, origin: at }) =>
                buildPhysicsLabRecords(scenario, { origin: at, createId, defaultsFor }));
            try {
                // Scenario physics is calibrated in meters (joint anchors, rest
                // lengths), so Flatland's placement enlargement must not apply.
                await ui.spawnEntityGraphFromData(records,
                    scenarios.length === 1 ? `Physics Lab: ${scenarios[0].title}` : 'Physics Lab',
                    { exactScale: true });
            } catch (error) {
                say(error?.message || String(error), '#ff7272', 'error');
                return;
            }
            say(`Placed ${scenarios.length} Physics Lab scenario${scenarios.length === 1 ? '' : 's'} (${records.length} objects) as one undo step.`,
                '#4ade80');
            say('Use each scenario\'s blue button to reset it and the orange button to trigger its event.');
            return;
        }
        if (action === 'clear') {
            const scenarios = resolveScenarios(words[2]);
            if (!scenarios) {
                say(`Unknown scenario '${words[2]}'. Try: physics lab list`, '#ff7272', 'error');
                return;
            }
            const wanted = new Set(scenarios.map((scenario) => scenario.id));
            const entities = grid.modules.get('core.entities')?.api;
            const ids = [...(grid.modules.get('core.spaces')?.api?.getActiveEntityIds?.() || [])]
                .filter((id) => wanted.has(entities?.get?.(id)?.data?.physicsLab?.scenario));
            if (!ids.length) {
                say('No Physics Lab objects on this layer.', '#cbd5e1');
                return;
            }
            const ui = grid.modules.get('core.ui')?.api;
            if (!ui?.removeEntities?.(ids, 'Clear Physics Lab')) {
                say('The Physics Lab objects could not be removed (check your permissions on this layer).', '#ff7272', 'error');
                return;
            }
            say(`Removed ${ids.length} Physics Lab objects as one undo step.`, '#4ade80');
            return;
        }
        usage();
    }, 'Physics Lab: list, measure, or place edge-case physics demos', {
        owner: grid.moduleId,
        usage: 'physics lab [list] | physics lab run [id|all] | physics lab spawn <id|all> [x z] | physics lab clear [id|all]',
        examples: ['physics lab', 'physics lab run chain', 'physics lab spawn rope-bridge', 'physics lab spawn all 0 -20',
            'physics lab clear'],
        category: 'Physics'
    });
    if (dispose) ctx?.use?.(dispose);
    return dispose || null;
}
