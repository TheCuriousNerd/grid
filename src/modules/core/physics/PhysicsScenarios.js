// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';

// Physics Lab scenarios are plain data plus measurable expectations. The same
// catalog drives the headless scorecard (`runPhysicsScenario`) and the
// in-world lab spawner, so a demo that looks wrong in Grid has a numeric
// check that fails in Node as well. Positions are scenario-local meters with
// the ground plane at y = 0; rotations are XYZ Euler degrees.

export const PHYSICS_SCENARIO_VERSION = 1;

const DEG = Math.PI / 180;
const GRAVITY = 9.81;

function v(x = 0, y = 0, z = 0) {
    return { x, y, z };
}

function body(id, shape, options = {}) {
    return {
        id,
        type: options.type || 'dynamic',
        shape,
        position: options.position || v(),
        rotation: options.rotation || v(),
        mass: options.mass ?? 1,
        friction: options.friction ?? 0.5,
        restitution: options.restitution ?? 0,
        linearDamping: options.linearDamping ?? 0.05,
        angularDamping: options.angularDamping ?? 0.05,
        gravityScale: options.gravityScale ?? 1,
        canSleep: options.canSleep ?? true,
        velocity: options.velocity || null,
        angularVelocity: options.angularVelocity || null,
        motion: options.motion || null,
        colliders: options.colliders || null,
        color: options.color || '#9aa7b8',
        visual: options.visual || null,
        label: options.label || null
    };
}

const boxShape = (x, y, z) => ({ type: 'box', halfExtents: v(x, y, z) });
const sphereShape = (radius) => ({ type: 'sphere', radius });
const capsuleShape = (radius, halfHeight) => ({ type: 'capsule', radius, halfHeight });
const cylinderShape = (radius, halfHeight, sides = 16) => ({ type: 'cylinder', radius, halfHeight, sides });

function joint(id, type, bodyA, bodyB, options = {}) {
    return {
        id,
        type,
        bodyA,
        bodyB,
        anchorA: options.anchorA || v(),
        anchorB: options.anchorB || v(),
        axis: options.axis || v(1, 0, 0),
        restLength: options.restLength ?? null,
        stiffness: options.stiffness ?? 1,
        damping: options.damping ?? 0,
        limits: options.limits || null,
        motor: options.motor || null,
        collideConnected: options.collideConnected === true
    };
}

function impulse(at, bodyId, value, label = null) {
    return { at, type: 'impulse', body: bodyId, value, label };
}

function check(id, label, measure, expect, unit = '') {
    return { id, label, measure, expect, unit };
}

/** Convex hull vertices for an upright cylinder (axis = local Y). */
export function cylinderHullVertices(radius, halfHeight, sides = 16) {
    const count = Math.max(6, Math.min(32, Math.trunc(sides)));
    const vertices = [];
    for (const y of [-halfHeight, halfHeight]) {
        for (let index = 0; index < count; index++) {
            const angle = (index / count) * Math.PI * 2;
            vertices.push({ x: Math.cos(angle) * radius, y, z: Math.sin(angle) * radius });
        }
    }
    return vertices;
}

/** Physics-world shape for a scenario shape (cylinders become convex hulls). */
export function scenarioShapeToPhysics(shape) {
    if (shape.type === 'cylinder') {
        return {
            type: 'convex',
            vertices: cylinderHullVertices(shape.radius, shape.halfHeight, shape.sides)
        };
    }
    return JSON.parse(JSON.stringify(shape));
}

function eulerQuaternion(rotation = {}) {
    return new THREE.Quaternion().setFromEuler(new THREE.Euler(
        (rotation.x || 0) * DEG, (rotation.y || 0) * DEG, (rotation.z || 0) * DEG, 'XYZ'));
}

// ---------------------------------------------------------------------------
// Scenario builders
// ---------------------------------------------------------------------------

function chainScenario() {
    const linkCount = 12;
    const pitch = 0.3;
    const top = 5.2;
    const bodies = [
        body('anchor', sphereShape(0.08), { type: 'static', position: v(0, top, 0), color: '#c9ced6' }),
        body('gantry', boxShape(0.08, 0.08, 0.6), {
            type: 'static', position: v(0, top + 0.16, 0), color: '#4a5568'
        })
    ];
    const joints = [];
    for (let index = 0; index < linkCount; index++) {
        bodies.push(body(`link-${index}`, capsuleShape(0.055, 0.12), {
            position: v(pitch / 2 + pitch * index, top, 0),
            rotation: v(index % 2 ? 90 : 0, 0, -90),
            mass: 0.4,
            color: '#e5b54f',
            visual: { primitive: 'torus', torusRadius: 0.17, torusTube: 0.035, scale: v(0.75, 1, 0.75), rotation: v(0, 0, 90) }
        }));
        joints.push(joint(`link-joint-${index}`, 'ball',
            index === 0 ? 'anchor' : `link-${index - 1}`, `link-${index}`, {
                anchorA: index === 0 ? v() : v(0, pitch / 2, 0),
                anchorB: v(0, -pitch / 2, 0)
            }));
    }
    const tipX = pitch * linkCount + 0.22;
    bodies.push(body('weight', sphereShape(0.22), {
        position: v(tipX, top, 0), rotation: v(0, 0, 90), mass: 3, color: '#b7791f'
    }));
    joints.push(joint('weight-joint', 'ball', `link-${linkCount - 1}`, 'weight', {
        anchorA: v(0, pitch / 2, 0), anchorB: v(0, 0.22, 0)
    }));
    return {
        id: 'chain',
        title: 'Hanging chain',
        category: 'joints',
        summary: '12 ball-jointed links and a 3 kg weight swing down from horizontal.',
        edgeCases: ['long joint chains', 'mass ratio 7.5:1 at the tip', 'energy gain from joint correction'],
        footprint: { x: 9, z: 4 },
        origin: v(-3.8, 0, 0),
        duration: 8,
        bodies,
        joints,
        events: [],
        checks: [
            check('joint-error', 'Max link separation', (trace) => trace.maxJointError(), { max: 0.03 }, 'm'),
            check('energy', 'Energy never exceeds the release energy', (trace) => trace.maxEnergyGain(), { max: 0.03 }, '×E0'),
            check('stable', 'Peak body speed stays physical', (trace) => trace.maxSpeed(), { max: 14 }, 'm/s'),
            check('extends', 'Chain reaches full length at the bottom of the swing', (trace) =>
                top - Math.min(...trace.samples.map((sample) => sample.bodies.get('weight').position.y)),
            { min: 3.6 }, 'm')
        ]
    };
}

function pendulumScenario() {
    const length = 2;
    const pivotY = 4;
    // Exact large-amplitude period for a 90° release: T = 4·√(L/g)·K(sin 45°).
    const period = 4 * Math.sqrt(length / GRAVITY) * 1.8540746773;
    return {
        id: 'pendulum',
        title: 'Rigid pendulum period',
        category: 'joints',
        summary: 'Undamped 2 m rod released at 90°. Period and energy are compared with theory.',
        edgeCases: ['energy drift', 'joint compliance', 'integrator accuracy'],
        footprint: { x: 5, z: 2 },
        origin: v(0, 0, 0),
        duration: 10,
        bodies: [
            body('pivot', sphereShape(0.08), { type: 'static', position: v(0, pivotY, 0), color: '#c9ced6' }),
            body('bob', sphereShape(0.25), {
                position: v(length, pivotY, 0), mass: 2, linearDamping: 0, angularDamping: 0,
                canSleep: false, color: '#4fd1c5'
            })
        ],
        joints: [joint('rod', 'distance', 'pivot', 'bob', { restLength: length })],
        events: [],
        expected: { period },
        checks: [
            check('period', `Period ≈ ${period.toFixed(3)} s`, (trace) => trace.period('bob', 'x', 0), {
                approx: period, tolerance: 0.04
            }, 's'),
            // Position-based integration dissipates at O(h): ~1.8 %/s of mgL at
            // 8 substeps for a 90° swing, halving with each doubling.
            check('energy-drift', 'Numerical energy loss over 10 s', (trace) => trace.maxEnergyDrift(), { max: 0.2 }, '×mgL'),
            check('energy-gain', 'Never gains energy', (trace) => trace.maxEnergyGain(), { max: 0.005 }, '×mgL'),
            check('length', 'Rod length error', (trace) => trace.maxJointError(), { max: 0.01 }, 'm')
        ]
    };
}

function cradleScenario() {
    const count = 5;
    const radius = 0.25;
    const pivotY = 3.5;
    const drop = 2;
    const spread = 0.8;
    const gap = 0.006;
    const bodies = [];
    const joints = [];
    for (let index = 0; index < count; index++) {
        const x = (index - (count - 1) / 2) * (radius * 2 + gap);
        bodies.push(body(`frame-${index}-a`, sphereShape(0.04), {
            type: 'static', position: v(x, pivotY, -spread), color: '#c9ced6'
        }));
        bodies.push(body(`frame-${index}-b`, sphereShape(0.04), {
            type: 'static', position: v(x, pivotY, spread), color: '#c9ced6'
        }));
        let position = v(x, pivotY - drop, 0);
        if (index === 0) {
            const angle = 40 * DEG;
            position = v(x - drop * Math.sin(angle), pivotY - drop * Math.cos(angle), 0);
        }
        bodies.push(body(`ball-${index}`, sphereShape(radius), {
            position, mass: 1, friction: 0, restitution: 1, linearDamping: 0, angularDamping: 0,
            canSleep: false, color: '#cbd5e0'
        }));
        for (const side of ['a', 'b']) {
            joints.push(joint(`string-${index}-${side}`, 'distance', `frame-${index}-${side}`, `ball-${index}`, {
                restLength: Math.hypot(drop, spread)
            }));
        }
    }
    const releaseHeight = drop - drop * Math.cos(40 * DEG);
    return {
        id: 'cradle',
        title: "Newton's cradle",
        category: 'contacts',
        summary: 'Five touching elastic balls. Momentum should pass through the row to the last ball.',
        // Contacts that engage in the same substep share momentum, so the
        // clearance must exceed one substep of travel (≈ 3 m/s × 1/480 s).
        edgeCases: ['near-simultaneous contact chains (6 mm clearance)', 'restitution 1', 'contact ordering bias'],
        footprint: { x: 5, z: 3 },
        origin: v(0, 0, 0),
        duration: 4,
        bodies,
        joints,
        events: [],
        checks: [
            check('transfer', 'Last ball rises after the first impact', (trace) =>
                trace.maxRise('ball-4', 0, 1.6) / releaseHeight, { min: 0.6 }, '×h0'),
            check('middle-still', 'Middle balls stay nearly still', (trace) =>
                Math.max(...[1, 2, 3].map((index) => trace.maxDisplacement(`ball-${index}`, 0, 1.2))),
            { max: 0.2 }, 'm'),
            check('strings', 'String length error', (trace) => trace.maxJointError(), { max: 0.02 }, 'm')
        ]
    };
}

function doorScenario() {
    return {
        id: 'hinge-door',
        title: 'Hinged door with limits',
        category: 'joints',
        summary: 'A kicked door swings on a vertical hinge and stops at its 100° limit.',
        edgeCases: ['hinge axis drift', 'angular limits', 'heavy thin body'],
        footprint: { x: 3, z: 3 },
        origin: v(0, 0, 0),
        duration: 4,
        bodies: [
            body('post', boxShape(0.06, 1.15, 0.06), {
                type: 'static', position: v(0, 1.15, 0), color: '#4a5568'
            }),
            body('door', boxShape(0.6, 1, 0.04), {
                position: v(0.68, 1.15, 0), mass: 8, color: '#9f7aea'
            })
        ],
        joints: [joint('hinge', 'hinge', 'post', 'door', {
            axis: v(0, 1, 0), anchorA: v(0.08, 0, 0), anchorB: v(-0.6, 0, 0),
            limits: { lower: -10, upper: 100 }
        })],
        events: [impulse(0.5, 'door', v(0, 0, -30), 'Kick')],
        checks: [
            check('limit', 'Opening angle never passes 100° (+3°)', (trace) => trace.maxHingeAngle('hinge'), { max: 103 }, '°'),
            check('opens', 'Door opens to the limit', (trace) => trace.maxHingeAngle('hinge'), { min: 90 }, '°'),
            check('attached', 'Hinge separation', (trace) => trace.maxJointError(), { max: 0.02 }, 'm'),
            check('axis', 'Hinge axis misalignment', (trace) => trace.maxAxisError('hinge'), { max: 2 }, '°')
        ]
    };
}

function windmillScenario() {
    const blade = (id, rotationZ) => ({
        id,
        shape: boxShape(1.1, 0.12, 0.03),
        position: v(0, 0, 0.1),
        rotation: v(0, 0, rotationZ)
    });
    return {
        id: 'windmill',
        title: 'Motorized windmill',
        category: 'joints',
        summary: 'A four-blade rotor (one body, compound colliders) driven by a hinge motor at 90°/s.',
        edgeCases: ['hinge motor', 'compound inertia', 'off-axis gravity torque'],
        footprint: { x: 3, z: 2 },
        origin: v(0, 0, 0),
        duration: 5,
        bodies: [
            body('tower', boxShape(0.15, 1.5, 0.15), {
                type: 'static', position: v(0, 1.5, 0), color: '#4a5568'
            }),
            body('rotor', boxShape(0.15, 0.15, 0.08), {
                position: v(0, 3, 0.25), mass: 6, canSleep: false, color: '#f6ad55',
                colliders: [
                    { id: 'hub', shape: boxShape(0.15, 0.15, 0.08) },
                    blade('blade-a', 0),
                    blade('blade-b', 90)
                ]
            })
        ],
        joints: [joint('axle', 'hinge', 'tower', 'rotor', {
            axis: v(0, 0, 1), anchorA: v(0, 1.5, 0.25), anchorB: v(),
            motor: { speed: 90, maxForce: 80 }
        })],
        events: [],
        checks: [
            check('speed', 'Rotor speed after 3 s ≈ 90°/s', (trace) => trace.hingeSpeed('axle', 3, 5), {
                approx: 90, tolerance: 0.1
            }, '°/s'),
            check('attached', 'Axle separation', (trace) => trace.maxJointError(), { max: 0.02 }, 'm')
        ]
    };
}

function sliderScenario() {
    return {
        id: 'slider',
        title: 'Prismatic slider',
        category: 'joints',
        summary: 'A carriage is motor-driven along a rail and must stop at its +1.5 m limit.',
        edgeCases: ['prismatic axis lock', 'linear limits', 'linear motor'],
        footprint: { x: 5, z: 2 },
        origin: v(0, 0, 0),
        duration: 4,
        bodies: [
            body('rail', boxShape(2, 0.05, 0.05), { type: 'static', position: v(0, 1, 0), color: '#4a5568' }),
            body('carriage', boxShape(0.25, 0.2, 0.25), {
                position: v(0, 1, 0), mass: 3, canSleep: false, color: '#63b3ed'
            })
        ],
        joints: [joint('rail-joint', 'prismatic', 'rail', 'carriage', {
            axis: v(1, 0, 0), limits: { lower: -1.5, upper: 1.5 },
            motor: { speed: 1.2, maxForce: 60 }
        })],
        events: [],
        checks: [
            check('reaches', 'Carriage reaches the upper limit', (trace) =>
                trace.final('carriage').position.x, { approx: 1.5, tolerance: 0.03 }, 'm'),
            check('limit', 'Never passes the limit', (trace) => trace.maxValue('carriage', (s) => s.position.x), { max: 1.53 }, 'm'),
            check('on-rail', 'Off-axis drift', (trace) => trace.maxValue('carriage',
                (s) => Math.hypot(s.position.y - 1, s.position.z)), { max: 0.02 }, 'm'),
            check('upright', 'Carriage rotation drift', (trace) => trace.maxTilt('carriage'), { max: 1 }, '°')
        ]
    };
}

function bridgeScenario() {
    const planks = 12;
    const segment = 0.5;
    const halfSpan = 2.6;
    const deckY = 2.2;
    // Inscribe the plank polygon in a circle so the bridge starts in a valid,
    // sagging configuration instead of being stretched straight.
    let lo = halfSpan;
    let hi = 100;
    for (let index = 0; index < 80; index++) {
        const radius = (lo + hi) / 2;
        const step = 2 * Math.asin(Math.min(1, segment / (2 * radius)));
        const chord = 2 * radius * Math.sin((step * planks) / 2);
        // A larger radius straightens the arc and lengthens the chord.
        if (chord > halfSpan * 2) hi = radius;
        else lo = radius;
    }
    const radius = (lo + hi) / 2;
    const step = 2 * Math.asin(segment / (2 * radius));
    const total = step * planks;
    const centerY = deckY + radius * Math.cos(total / 2);
    const bodies = [
        body('post-left', boxShape(0.12, deckY / 2, 0.6), {
            type: 'static', position: v(-halfSpan - 0.12, deckY / 2, 0), color: '#4a5568'
        }),
        body('post-right', boxShape(0.12, deckY / 2, 0.6), {
            type: 'static', position: v(halfSpan + 0.12, deckY / 2, 0), color: '#4a5568'
        })
    ];
    const joints = [];
    const point = (angle) => v(radius * Math.sin(angle), centerY - radius * Math.cos(angle), 0);
    for (let index = 0; index < planks; index++) {
        const a = point(-total / 2 + step * index);
        const b = point(-total / 2 + step * (index + 1));
        const tilt = Math.atan2(b.y - a.y, b.x - a.x) / DEG;
        // A hanging deck banks as it swings sideways, so a boulder dropped
        // 1 cm off center rolls off a bare one. Side boards keep it on, as on
        // a real plank bridge, and rope friction lets the loaded deck settle.
        const deck = boxShape(segment / 2 - 0.02, 0.04, 0.5);
        const board = boxShape(segment / 2 - 0.02, 0.06, 0.03);
        bodies.push(body(`plank-${index}`, deck, {
            position: v((a.x + b.x) / 2, (a.y + b.y) / 2, 0), rotation: v(0, 0, tilt),
            mass: 1.5, linearDamping: 0.3, angularDamping: 0.3, color: index % 2 ? '#a0785a' : '#b08968',
            colliders: [
                { id: 'deck', shape: deck },
                { id: 'board-a', shape: board, position: v(0, 0.08, -0.47) },
                { id: 'board-b', shape: board, position: v(0, 0.08, 0.47) }
            ]
        }));
    }
    for (let index = 0; index <= planks; index++) {
        for (const z of [-0.42, 0.42]) {
            const id = `rope-${index}-${z < 0 ? 'a' : 'b'}`;
            if (index === 0) {
                joints.push(joint(id, 'ball', 'post-left', 'plank-0', {
                    anchorA: v(0.12, deckY / 2, z), anchorB: v(-segment / 2, 0, z)
                }));
            } else if (index === planks) {
                joints.push(joint(id, 'ball', `plank-${planks - 1}`, 'post-right', {
                    anchorA: v(segment / 2, 0, z), anchorB: v(-0.12, deckY / 2, z)
                }));
            } else {
                joints.push(joint(id, 'ball', `plank-${index - 1}`, `plank-${index}`, {
                    anchorA: v(segment / 2, 0, z), anchorB: v(-segment / 2, 0, z)
                }));
            }
        }
    }
    bodies.push(body('boulder', sphereShape(0.32), {
        position: v(0.2, 5, 0), mass: 25, color: '#718096'
    }));
    return {
        id: 'rope-bridge',
        title: 'Rope bridge under load',
        category: 'joints',
        summary: 'Twelve planks on 26 ball joints catch a 25 kg boulder dropped from 5 m.',
        edgeCases: ['closed loop of joints', 'impact load', 'mass ratio 17:1', 'hanging support under load'],
        footprint: { x: 7, z: 3 },
        origin: v(0, 0, 0),
        duration: 45,
        bodies,
        joints,
        events: [],
        checks: [
            check('joints-hold', 'Rope separation under load', (trace) => trace.maxJointError(), { max: 0.05 }, 'm'),
            check('catches', 'Boulder stays on the deck', (trace) => trace.final('boulder').position.y, { min: 0.8 }, 'm'),
            check('boarded', 'Boulder rests between the side boards', (trace) =>
                Math.abs(trace.final('boulder').position.z - trace.at(0, 'boulder').position.z), { max: 0.25 }, 'm'),
            check('stable', 'Peak plank speed stays physical', (trace) => trace.maxSpeed(['boulder']), { max: 12 }, 'm/s'),
            // Shock propagation that froze hanging planks pushed the boulder up
            // with no reaction and kept the bridge swinging; it must come to rest.
            check('settles', 'Loaded bridge comes to rest and sleeps', (trace) => trace.sleepingFraction(), { min: 1 }, '')
        ]
    };
}

function springScenario() {
    const bodies = [
        body('ceiling', boxShape(0.9, 0.05, 0.9), { type: 'static', position: v(0, 4, 0), color: '#4a5568' }),
        body('crate', boxShape(0.35, 0.35, 0.35), {
            position: v(0, 2.6, 0), mass: 4, canSleep: true, color: '#68d391'
        })
    ];
    const joints = [];
    for (const [x, z] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
        joints.push(joint(`spring-${x}-${z}`, 'distance', 'ceiling', 'crate', {
            anchorA: v(0.7 * x, -0.05, 0.7 * z), anchorB: v(0.3 * x, 0.35, 0.3 * z),
            stiffness: 0.25, damping: 4
        }));
    }
    return {
        id: 'spring',
        title: 'Damped spring suspension',
        category: 'joints',
        summary: 'A crate hangs from four soft, damped distance joints and must settle.',
        edgeCases: ['soft constraints', 'constraint damping', 'stiffness mapping'],
        footprint: { x: 2.5, z: 2.5 },
        origin: v(0, 0, 0),
        duration: 8,
        bodies,
        joints,
        events: [impulse(0.2, 'crate', v(0, -20, 0), 'Yank')],
        checks: [
            check('settles', 'Crate speed at the end', (trace) => trace.finalSpeed('crate'), { max: 0.05 }, 'm/s'),
            check('sags', 'Crate sags under its weight', (trace) => 2.6 - trace.final('crate').position.y, { min: 0.02, max: 1 }, 'm'),
            check('level', 'Crate stays level', (trace) => trace.finalTilt('crate'), { max: 3 }, '°')
        ]
    };
}

function massRatioScenario() {
    const bodies = [body('hook', sphereShape(0.06), { type: 'static', position: v(0, 4.4, 0), color: '#c9ced6' })];
    const joints = [];
    for (let index = 0; index < 6; index++) {
        bodies.push(body(`link-${index}`, capsuleShape(0.04, 0.12), {
            position: v(0, 4.4 - 0.15 - 0.3 * index, 0), mass: 0.2, color: '#a0aec0'
        }));
        joints.push(joint(`joint-${index}`, 'ball', index ? `link-${index - 1}` : 'hook', `link-${index}`, {
            anchorA: index ? v(0, -0.15, 0) : v(), anchorB: v(0, 0.15, 0)
        }));
    }
    bodies.push(body('anvil', sphereShape(0.35), {
        position: v(0, 4.4 - 1.8 - 0.35, 0), mass: 50, color: '#2d3748'
    }));
    joints.push(joint('joint-anvil', 'ball', 'link-5', 'anvil', {
        anchorA: v(0, -0.15, 0), anchorB: v(0, 0.35, 0)
    }));
    return {
        id: 'mass-ratio',
        title: 'Anvil on a light chain',
        category: 'joints',
        summary: 'A 50 kg anvil hangs from six 0.2 kg links (250:1 mass ratio) and is kicked sideways.',
        edgeCases: ['extreme mass ratio', 'chain stretch'],
        footprint: { x: 3, z: 2 },
        origin: v(0, 0, 0),
        duration: 5,
        bodies,
        joints,
        events: [impulse(1, 'anvil', v(120, 0, 0), 'Kick')],
        checks: [
            check('stretch', 'Max link separation', (trace) => trace.maxJointError(), { max: 0.04 }, 'm'),
            check('stable', 'Peak link speed stays physical', (trace) => trace.maxSpeed(), { max: 12 }, 'm/s')
        ]
    };
}

function stackScenario() {
    const count = 8;
    const half = 0.25;
    const bodies = [];
    for (let index = 0; index < count; index++) {
        bodies.push(body(`box-${index}`, boxShape(half, half, half), {
            position: v(0, half + index * (half * 2 + 0.002), 0), mass: 1,
            color: index % 2 ? '#f56565' : '#ed8936'
        }));
    }
    return {
        id: 'box-stack',
        title: 'Tall box stack',
        category: 'stacking',
        summary: 'Eight boxes stacked exactly. They must stay upright, stop jittering and sleep.',
        edgeCases: ['resting contact', 'stack drift', 'sleep islands'],
        footprint: { x: 2, z: 2 },
        origin: v(0, 0, 0),
        duration: 6,
        bodies,
        joints: [],
        events: [],
        checks: [
            check('drift', 'Top box horizontal drift', (trace) => trace.horizontalDrift(`box-${count - 1}`), { max: 0.03 }, 'm'),
            check('tilt', 'Largest final tilt', (trace) => Math.max(...trace.bodyIds().map((id) => trace.finalTilt(id))), { max: 2 }, '°'),
            check('height', 'Top box height', (trace) => trace.final(`box-${count - 1}`).position.y,
                { approx: half + (count - 1) * half * 2, tolerance: 0.01 }, 'm'),
            check('sleep', 'Stack asleep at the end', (trace) => trace.sleepingFraction(), { min: 1 }, '')
        ]
    };
}

function pyramidScenario() {
    const base = 5;
    const half = 0.22;
    const gap = 0.006;
    const bodies = [];
    let index = 0;
    for (let row = 0; row < base; row++) {
        const count = base - row;
        for (let column = 0; column < count; column++) {
            bodies.push(body(`block-${index++}`, boxShape(half, half, half), {
                position: v((column - (count - 1) / 2) * (half * 2 + gap), half + row * (half * 2 + 0.002), 0),
                color: ['#4299e1', '#48bb78', '#ecc94b', '#ed64a6', '#9f7aea'][row]
            }));
        }
    }
    return {
        id: 'pyramid',
        title: 'Block pyramid',
        category: 'stacking',
        summary: 'Fifteen blocks in a 5-4-3-2-1 pyramid with small gaps between neighbours.',
        edgeCases: ['multi-support contacts', 'friction between siblings', 'settling'],
        footprint: { x: 3, z: 2 },
        origin: v(0, 0, 0),
        duration: 6,
        bodies,
        joints: [],
        events: [],
        checks: [
            check('apex', 'Apex block drift', (trace) => trace.horizontalDrift(`block-${index - 1}`), { max: 0.05 }, 'm'),
            check('apex-height', 'Apex height', (trace) => trace.final(`block-${index - 1}`).position.y,
                { approx: half + (base - 1) * (half * 2), tolerance: 0.02 }, 'm'),
            check('sleep', 'Pyramid asleep at the end', (trace) => trace.sleepingFraction(), { min: 1 }, '')
        ]
    };
}

function rampScenario() {
    const angle = 30;
    const halfLength = 2.5;
    const rampCenter = v(0, 1.4, 0);
    const slope = new THREE.Vector3(Math.cos(angle * DEG), Math.sin(angle * DEG), 0);
    const normal = new THREE.Vector3(-Math.sin(angle * DEG), Math.cos(angle * DEG), 0);
    const onRamp = (along, z, height) => {
        const point = new THREE.Vector3(rampCenter.x, rampCenter.y, z)
            .addScaledVector(slope, along).addScaledVector(normal, 0.1 + height + 0.001);
        return v(point.x, point.y, point.z);
    };
    const frictions = [0.05, 0.25, 1];
    const bodies = [body('ramp', boxShape(halfLength, 0.1, 1.4), {
        type: 'static', position: rampCenter, rotation: v(0, 0, angle), friction: 1, color: '#4a5568'
    })];
    frictions.forEach((friction, index) => {
        bodies.push(body(`block-${index}`, boxShape(0.2, 0.2, 0.2), {
            position: onRamp(1.6, -0.9 + index * 0.9, 0.2), rotation: v(0, 0, angle), friction,
            color: ['#63b3ed', '#f6e05e', '#fc8181'][index], label: `μ ${friction}`
        }));
    });
    // a = g (sin θ − μ cos θ), with μ the geometric mean against the ramp.
    const expected = frictions.map((friction) => {
        const mu = Math.sqrt(friction * 1);
        const acceleration = Math.max(0, GRAVITY * (Math.sin(angle * DEG) - mu * Math.cos(angle * DEG)));
        return 0.5 * acceleration * (1.0 * 1.0 - 0.2 * 0.2);
    });
    const slide = (id) => (trace) => {
        const start = trace.at(0.2, id).position;
        const end = trace.at(1.0, id).position;
        return Math.hypot(end.x - start.x, end.y - start.y);
    };
    return {
        id: 'ramp-friction',
        title: 'Friction ramp',
        category: 'contacts',
        summary: 'Three blocks on a 30° ramp with friction 0.05, 0.25 and 1.0. Only the last one should hold.',
        edgeCases: ['rotated static colliders', 'Coulomb friction cone', 'static vs kinetic friction'],
        footprint: { x: 6, z: 3 },
        origin: v(0, 0, 0),
        duration: 3,
        bodies,
        joints: [],
        events: [],
        expected: { slides: expected },
        checks: [
            check('slippery', `μ 0.05 slides ≈ ${expected[0].toFixed(2)} m from 0.2 s to 1 s`, slide('block-0'),
                { approx: expected[0], tolerance: 0.25 }, 'm'),
            check('medium', `μ 0.25 slides ≈ ${expected[1].toFixed(2)} m from 0.2 s to 1 s`, slide('block-1'),
                { approx: expected[1], tolerance: 0.35 }, 'm'),
            check('sticky', 'μ 1.0 holds', slide('block-2'), { max: 0.02 }, 'm'),
            check('no-tumble', 'Sliding blocks stay flat on the ramp', (trace) =>
                Math.max(...[0, 1, 2].map((index) => trace.maxTiltFrom(`block-${index}`, 0, 1))), { max: 5 }, '°')
        ]
    };
}

function rollingScenario() {
    const angle = 15;
    const rampCenter = v(0, 1, 0);
    const slope = new THREE.Vector3(Math.cos(angle * DEG), Math.sin(angle * DEG), 0);
    const normal = new THREE.Vector3(-Math.sin(angle * DEG), Math.cos(angle * DEG), 0);
    const onRamp = (along, z, clearance) => {
        const point = new THREE.Vector3(rampCenter.x, rampCenter.y, z)
            .addScaledVector(slope, along).addScaledVector(normal, 0.1 + clearance + 0.002);
        return v(point.x, point.y, point.z);
    };
    const sphereAcceleration = (5 / 7) * GRAVITY * Math.sin(angle * DEG);
    const cylinderAcceleration = (2 / 3) * GRAVITY * Math.sin(angle * DEG);
    const distance = (id) => (trace) => {
        const start = trace.at(0, id).position;
        const end = trace.at(1, id).position;
        return Math.hypot(end.x - start.x, end.y - start.y);
    };
    return {
        id: 'rolling',
        title: 'Rolling ball and wheel',
        category: 'contacts',
        summary: 'A ball and a convex cylinder roll down a 15° ramp; both must spin, not slide.',
        edgeCases: ['angular response to friction', 'convex hull contacts', 'rolling without slipping'],
        footprint: { x: 6, z: 3 },
        origin: v(0, 0, 0),
        duration: 3,
        bodies: [
            body('ramp', boxShape(3, 0.1, 1.2), {
                type: 'static', position: rampCenter, rotation: v(0, 0, angle), friction: 1, color: '#4a5568'
            }),
            body('ball', sphereShape(0.3), {
                position: onRamp(2.2, -0.5, 0.3), friction: 1, angularDamping: 0, linearDamping: 0,
                color: '#f687b3'
            }),
            body('wheel', cylinderShape(0.3, 0.15), {
                position: onRamp(2.2, 0.5, 0.3), rotation: v(90, 0, 0), friction: 1,
                angularDamping: 0, linearDamping: 0, color: '#68d391'
            })
        ],
        joints: [],
        events: [],
        checks: [
            check('ball-distance', `Ball rolls ≈ ${(0.5 * sphereAcceleration).toFixed(2)} m in 1 s`,
                distance('ball'), { approx: 0.5 * sphereAcceleration, tolerance: 0.2 }, 'm'),
            check('wheel-distance', `Wheel rolls ≈ ${(0.5 * cylinderAcceleration).toFixed(2)} m in 1 s`,
                distance('wheel'), { approx: 0.5 * cylinderAcceleration, tolerance: 0.25 }, 'm'),
            check('ball-spin', 'Ball spin matches speed (ω·r / v)', (trace) => {
                const state = trace.at(1, 'ball');
                const speed = Math.hypot(state.velocity.x, state.velocity.y, state.velocity.z);
                const spin = Math.hypot(state.angularVelocity.x, state.angularVelocity.y, state.angularVelocity.z);
                return speed > 1e-3 ? (spin * 0.3) / speed : 0;
            }, { approx: 1, tolerance: 0.15 }, '')
        ]
    };
}

function restitutionScenario() {
    const values = [0, 0.3, 0.6, 0.8, 0.95];
    const dropHeight = 2;
    const radius = 0.2;
    const bodies = values.map((restitution, index) => body(`ball-${index}`, sphereShape(radius), {
        position: v((index - 2) * 0.7, dropHeight + radius, 0), restitution, friction: 0.3,
        linearDamping: 0, angularDamping: 0, color: ['#a0aec0', '#90cdf4', '#63b3ed', '#3182ce', '#2c5282'][index],
        label: `e ${restitution}`
    }));
    const bounce = (index) => (trace) => trace.firstBounceApex(`ball-${index}`) - radius;
    return {
        id: 'restitution',
        title: 'Restitution ladder',
        category: 'contacts',
        summary: 'Balls with restitution 0 → 0.95 dropped from 2 m. Bounce height should be e²·h.',
        edgeCases: ['restitution model', 'resting jitter at e = 0', 'energy on impact'],
        footprint: { x: 4, z: 1.5 },
        origin: v(0, 0, 0),
        duration: 4,
        bodies,
        joints: [],
        events: [],
        checks: values.slice(1).map((restitution, offset) => {
            const expected = restitution * restitution * dropHeight;
            return check(`bounce-${offset + 1}`, `e ${restitution} bounces ≈ ${expected.toFixed(2)} m`,
                bounce(offset + 1), { approx: expected, tolerance: 0.15, absolute: 0.05 }, 'm');
        }).concat([
            check('dead', 'e 0 does not bounce', bounce(0), { max: 0.02 }, 'm')
        ])
    };
}

function tunnelingScenario() {
    return {
        id: 'tunneling',
        title: 'Bullet and thin wall',
        category: 'contacts',
        summary: 'A 60 m/s pellet hits a 10 cm wall and a thin plate falls from 30 m onto the ground.',
        edgeCases: ['fast bodies', 'thin colliders', 'speculative margins'],
        footprint: { x: 6, z: 3 },
        origin: v(0, 0, 0),
        duration: 3,
        bodies: [
            body('wall', boxShape(0.05, 1, 1), { type: 'static', position: v(2, 1, 0), color: '#4a5568' }),
            body('pellet', sphereShape(0.08), {
                position: v(-2, 1, 0), velocity: v(60, 0, 0), gravityScale: 0, mass: 0.05,
                restitution: 0.2, color: '#f56565'
            }),
            body('plate', boxShape(0.4, 0.01, 0.4), {
                position: v(0, 30, 1.5), velocity: v(0, -10, 0), mass: 1, color: '#ecc94b'
            })
        ],
        joints: [],
        events: [],
        checks: [
            check('pellet', 'Pellet never passes the wall', (trace) => trace.maxValue('pellet', (s) => s.position.x), { max: 2 }, 'm'),
            check('plate', 'Plate stays above ground', (trace) => trace.final('plate').position.y, { min: 0 }, 'm')
        ]
    };
}

function dominoScenario() {
    const count = 15;
    const bodies = [];
    for (let index = 0; index < count; index++) {
        bodies.push(body(`domino-${index}`, boxShape(0.05, 0.4, 0.2), {
            position: v(index * 0.42, 0.4, 0), friction: 0.6, mass: 0.6,
            color: index % 2 ? '#f7fafc' : '#2d3748'
        }));
    }
    return {
        id: 'dominoes',
        title: 'Domino run',
        category: 'contacts',
        summary: 'Fifteen dominoes; tipping the first must topple the whole line.',
        edgeCases: ['edge-face contacts', 'rotational impacts', 'wake propagation'],
        footprint: { x: 7, z: 2 },
        origin: v(-2.9, 0, 0),
        duration: 7,
        bodies,
        joints: [],
        events: [impulse(0.5, 'domino-0', v(0.6, 0, 0), 'Tip')],
        checks: [
            check('chain', 'Last domino toppled', (trace) => trace.finalTilt(`domino-${count - 1}`), { min: 45 }, '°'),
            check('all', 'Fraction of dominoes toppled', (trace) =>
                trace.bodyIds().filter((id) => trace.finalTilt(id) > 30).length / count, { min: 1 }, '')
        ]
    };
}

function tumbleScenario() {
    return {
        id: 'tumble',
        title: 'Corner drop',
        category: 'contacts',
        summary: 'A box dropped on its corner must tumble and settle flat on a face.',
        edgeCases: ['vertex-face contact', 'angular response', 'settling'],
        footprint: { x: 2.5, z: 2.5 },
        origin: v(0, 0, 0),
        duration: 6,
        bodies: [body('die', boxShape(0.3, 0.3, 0.3), {
            position: v(0, 2.2, 0), rotation: v(35, 20, 45), mass: 1, restitution: 0.2, color: '#e53e3e'
        })],
        joints: [],
        events: [],
        checks: [
            check('flat', 'Final face alignment error', (trace) => trace.faceAlignmentError('die'), { max: 2 }, '°'),
            check('rests', 'Rest height', (trace) => trace.final('die').position.y, { approx: 0.3, tolerance: 0.03 }, 'm'),
            check('turned', 'Box actually rotated on impact', (trace) => trace.maxAngularSpeed('die'), { min: 1 }, 'rad/s'),
            check('sleep', 'Box asleep at the end', (trace) => trace.sleepingFraction(), { min: 1 }, '')
        ]
    };
}

function pileScenario() {
    const bodies = [
        body('floor', boxShape(1.2, 0.05, 1.2), { type: 'static', position: v(0, 0.05, 0), color: '#2d3748' }),
        body('wall-n', boxShape(1.2, 0.5, 0.05), { type: 'static', position: v(0, 0.6, -1.25), color: '#4a5568' }),
        body('wall-s', boxShape(1.2, 0.5, 0.05), { type: 'static', position: v(0, 0.6, 1.25), color: '#4a5568' }),
        body('wall-e', boxShape(0.05, 0.5, 1.3), { type: 'static', position: v(1.25, 0.6, 0), color: '#4a5568' }),
        body('wall-w', boxShape(0.05, 0.5, 1.3), { type: 'static', position: v(-1.25, 0.6, 0), color: '#4a5568' })
    ];
    const palette = ['#f56565', '#ed8936', '#ecc94b', '#48bb78', '#4299e1', '#9f7aea'];
    for (let index = 0; index < 24; index++) {
        const x = ((index % 4) - 1.5) * 0.45;
        const z = ((Math.floor(index / 4) % 3) - 1) * 0.5;
        const y = 1.4 + Math.floor(index / 12) * 0.7 + (index % 3) * 0.12;
        const kind = index % 3;
        const shape = kind === 0 ? sphereShape(0.17) : kind === 1 ? boxShape(0.15, 0.15, 0.15) : capsuleShape(0.11, 0.14);
        bodies.push(body(`piece-${index}`, shape, {
            position: v(x, y, z), rotation: v(index * 23, index * 41, index * 17), restitution: 0.1,
            color: palette[index % palette.length]
        }));
    }
    const pieces = bodies.filter((entry) => entry.id.startsWith('piece-')).map((entry) => entry.id);
    return {
        id: 'pile',
        title: 'Mixed-shape pile',
        category: 'stacking',
        summary: '24 spheres, boxes and capsules fall into a bin and must settle without escaping.',
        edgeCases: ['sphere/box/capsule pairs', 'many simultaneous contacts', 'sleep islands'],
        footprint: { x: 3, z: 3 },
        origin: v(0, 0, 0),
        duration: 8,
        bodies,
        joints: [],
        events: [],
        checks: [
            check('contained', 'Pieces inside the bin', (trace) => pieces.filter((id) => {
                const position = trace.final(id).position;
                return Math.abs(position.x) < 1.25 && Math.abs(position.z) < 1.25 && position.y > 0.05;
            }).length / pieces.length, { min: 1 }, ''),
            check('settled', 'Fastest piece at the end', (trace) => Math.max(...pieces.map((id) => trace.finalSpeed(id))), { max: 0.05 }, 'm/s'),
            check('sleep', 'Pieces asleep at the end', (trace) => trace.sleepingFraction(pieces), { min: 0.9 }, '')
        ]
    };
}

function kinematicScenario() {
    return {
        id: 'conveyor',
        title: 'Moving platform carry',
        category: 'contacts',
        summary: 'A kinematic platform shuttles 3 m back and forth; friction must carry the crate on top.',
        edgeCases: ['kinematic velocity', 'friction transfer', 'kinematic vs sleeping bodies'],
        footprint: { x: 5, z: 2.5 },
        origin: v(0, 0, 0),
        duration: 8,
        bodies: [
            body('platform', boxShape(1, 0.1, 0.8), {
                type: 'kinematic', position: v(-1.5, 0.6, 0), color: '#38b2ac',
                motion: { type: 'oscillate', axis: v(1, 0, 0), amplitude: 1.5, period: 4 }
            }),
            body('crate', boxShape(0.25, 0.25, 0.25), {
                position: v(-1.5, 0.952, 0), friction: 0.9, color: '#dd6b20'
            })
        ],
        joints: [],
        events: [],
        checks: [
            check('carried', 'Crate slip relative to the platform', (trace) => trace.maxRelative('crate', 'platform', 'x'), { max: 0.05 }, 'm'),
            check('on-top', 'Crate stays on the platform', (trace) => trace.final('crate').position.y, { min: 0.9 }, 'm')
        ]
    };
}

function wakeScenario() {
    const bodies = [];
    for (let index = 0; index < 4; index++) {
        bodies.push(body(`crate-${index}`, boxShape(0.3, 0.3, 0.3), {
            position: v(0, 0.3 + index * 0.602, 0), color: '#a0aec0'
        }));
    }
    bodies.push(body('striker', sphereShape(0.25), {
        position: v(-3, 2.1, 0), gravityScale: 0, mass: 6, canSleep: false, color: '#e53e3e'
    }));
    return {
        id: 'sleep-wake',
        title: 'Sleeping stack wake-up',
        category: 'stacking',
        summary: 'A stack falls asleep, then a heavy ball strikes the top crate and must wake the island.',
        edgeCases: ['sleep islands', 'waking by contact', 'sleeping bodies as obstacles'],
        footprint: { x: 5, z: 2 },
        origin: v(1, 0, 0),
        duration: 6,
        bodies,
        joints: [],
        events: [impulse(3.5, 'striker', v(60, 0, 0), 'Strike')],
        checks: [
            check('slept', 'Stack asleep before the strike', (trace) =>
                trace.sleepingFractionAt(3.4, ['crate-0', 'crate-1', 'crate-2', 'crate-3']), { min: 1 }, ''),
            check('woke', 'Top crate knocked off', (trace) => trace.horizontalDrift('crate-3'), { min: 0.4 }, 'm'),
            check('base', 'Bottom crate stays roughly in place', (trace) => trace.horizontalDrift('crate-0'), { max: 0.5 }, 'm')
        ]
    };
}

function heavyOnLightScenario() {
    return {
        id: 'heavy-on-light',
        title: 'Heavy on light',
        category: 'stacking',
        summary: 'A 60 kg block rests on a 0.5 kg block (120:1). Contacts must hold without sinking.',
        edgeCases: ['contact mass ratio', 'penetration under load'],
        footprint: { x: 2, z: 2 },
        origin: v(0, 0, 0),
        duration: 4,
        bodies: [
            body('small', boxShape(0.25, 0.25, 0.25), { position: v(0, 0.25, 0), mass: 0.5, color: '#90cdf4' }),
            body('large', boxShape(0.45, 0.45, 0.45), { position: v(0, 0.952, 0), mass: 60, color: '#2b6cb0' })
        ],
        joints: [],
        events: [],
        checks: [
            check('small-height', 'Small block not crushed into the ground', (trace) => trace.final('small').position.y,
                { approx: 0.25, tolerance: 0.02, absolute: 0.01 }, 'm'),
            check('large-height', 'Large block rests on top', (trace) => trace.final('large').position.y,
                { approx: 0.95, tolerance: 0.02, absolute: 0.015 }, 'm'),
            check('upright', 'Large block stays level', (trace) => trace.finalTilt('large'), { max: 2 }, '°')
        ]
    };
}

export const PHYSICS_SCENARIOS = Object.freeze([
    chainScenario(),
    pendulumScenario(),
    cradleScenario(),
    doorScenario(),
    windmillScenario(),
    sliderScenario(),
    bridgeScenario(),
    springScenario(),
    massRatioScenario(),
    stackScenario(),
    pyramidScenario(),
    rampScenario(),
    rollingScenario(),
    restitutionScenario(),
    tunnelingScenario(),
    dominoScenario(),
    tumbleScenario(),
    pileScenario(),
    kinematicScenario(),
    wakeScenario(),
    heavyOnLightScenario()
]);

export function getPhysicsScenario(id) {
    return PHYSICS_SCENARIOS.find((scenario) => scenario.id === id) || null;
}

// ---------------------------------------------------------------------------
// Headless runner and measurements
// ---------------------------------------------------------------------------


// Diagonal inertia of a single shape about its own centre, used only for the
// lab's independent energy bookkeeping.
function shapeInertia(shape, mass) {
    if (shape.type === 'sphere') {
        const value = 0.4 * mass * shape.radius ** 2;
        return new THREE.Vector3(value, value, value);
    }
    if (shape.type === 'capsule' || shape.type === 'cylinder') {
        const r = shape.radius;
        const h = shape.halfHeight + (shape.type === 'capsule' ? r * 0.5 : 0);
        const axial = 0.5 * mass * r * r;
        const transverse = mass * (r * r / 4 + (2 * h) ** 2 / 12);
        return new THREE.Vector3(transverse, axial, transverse);
    }
    const half = shape.halfExtents;
    return new THREE.Vector3(
        mass * (half.y ** 2 + half.z ** 2) / 3,
        mass * (half.x ** 2 + half.z ** 2) / 3,
        mass * (half.x ** 2 + half.y ** 2) / 3
    );
}

function scenarioColliders(spec) {
    const source = spec.colliders?.length ? spec.colliders : [{ id: 'main', shape: spec.shape }];
    return source.map((entry, index) => ({
        id: entry.id || `collider-${index}`,
        shape: scenarioShapeToPhysics(entry.shape),
        position: entry.position || v(),
        rotation: eulerQuaternion(entry.rotation || v())
    }));
}

/** The body configuration a scenario hands to PhysicsWorld.createBody. */
export function scenarioBodyConfiguration(spec, origin = v()) {
    const rotation = eulerQuaternion(spec.rotation);
    return {
        id: spec.id,
        type: spec.type,
        position: v(spec.position.x + origin.x, spec.position.y + origin.y, spec.position.z + origin.z),
        rotation: { x: rotation.x, y: rotation.y, z: rotation.z, w: rotation.w },
        mass: spec.mass,
        material: { friction: spec.friction, restitution: spec.restitution },
        gravityScale: spec.gravityScale,
        linearDamping: spec.linearDamping,
        angularDamping: spec.angularDamping,
        canSleep: spec.canSleep,
        velocity: spec.velocity || undefined,
        angularVelocity: spec.angularVelocity || undefined,
        colliders: scenarioColliders(spec).map((entry) => ({
            ...entry,
            rotation: { x: entry.rotation.x, y: entry.rotation.y, z: entry.rotation.z, w: entry.rotation.w }
        }))
    };
}

/** The joint configuration a scenario hands to PhysicsWorld.createJoint. */
export function scenarioJointConfiguration(spec) {
    return {
        id: spec.id,
        type: spec.type,
        bodyA: spec.bodyA,
        bodyB: spec.bodyB,
        anchorA: spec.anchorA,
        anchorB: spec.anchorB,
        axis: spec.axis,
        ...(spec.restLength == null ? {} : { restLength: spec.restLength }),
        stiffness: spec.stiffness,
        damping: spec.damping,
        collideConnected: spec.collideConnected,
        ...(spec.limits ? { limits: { ...spec.limits } } : {}),
        ...(spec.motor ? { motor: { ...spec.motor } } : {})
    };
}

function kinematicPose(spec, time) {
    const motion = spec.motion;
    const base = new THREE.Vector3(spec.position.x, spec.position.y, spec.position.z);
    if (motion?.type === 'oscillate') {
        // Starts at rest at the authored pose and swings out to 2·amplitude.
        const offset = (1 - Math.cos((time / motion.period) * Math.PI * 2)) * motion.amplitude;
        base.addScaledVector(new THREE.Vector3(motion.axis.x, motion.axis.y, motion.axis.z).normalize(), offset);
    }
    return { position: v(base.x, base.y, base.z), rotation: eulerQuaternion(spec.rotation) };
}

function readState(world, id) {
    const state = world.getBodyState(id);
    if (!state) return null;
    return {
        position: new THREE.Vector3(state.position.x, state.position.y, state.position.z),
        rotation: new THREE.Quaternion(state.rotation.x, state.rotation.y, state.rotation.z, state.rotation.w),
        velocity: new THREE.Vector3(state.velocity.x, state.velocity.y, state.velocity.z),
        angularVelocity: new THREE.Vector3(state.angularVelocity.x, state.angularVelocity.y, state.angularVelocity.z),
        sleeping: state.sleeping === true
    };
}

function worldPoint(state, local) {
    return new THREE.Vector3(local.x, local.y, local.z).applyQuaternion(state.rotation).add(state.position);
}

function jointFrame(spec, stateA, stateB) {
    const axis = new THREE.Vector3(spec.axis.x, spec.axis.y, spec.axis.z).normalize();
    const reference = Math.abs(axis.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0);
    const perpendicular = reference.sub(axis.clone().multiplyScalar(reference.dot(axis))).normalize();
    const inverseB = stateB.rotation.clone().invert();
    return {
        axisA: axis,
        axisB: axis.clone().applyQuaternion(stateA.rotation).applyQuaternion(inverseB),
        perpendicularA: perpendicular,
        perpendicularB: perpendicular.clone().applyQuaternion(stateA.rotation).applyQuaternion(inverseB),
        relativeRotation: stateA.rotation.clone().invert().multiply(stateB.rotation),
        startOffset: worldPoint(stateB, spec.anchorB).sub(worldPoint(stateA, spec.anchorA))
            .applyQuaternion(stateA.rotation.clone().invert())
    };
}

function measureJoint(spec, frame, stateA, stateB) {
    const pointA = worldPoint(stateA, spec.anchorA);
    const pointB = worldPoint(stateB, spec.anchorB);
    const delta = pointB.clone().sub(pointA);
    const axisA = frame.axisA.clone().applyQuaternion(stateA.rotation);
    const axisB = frame.axisB.clone().applyQuaternion(stateB.rotation);
    const result = { error: 0, axisError: 0, angle: 0 };
    if (spec.type === 'distance') {
        const length = spec.restLength ?? frame.startOffset.length();
        const current = delta.length();
        const limits = spec.limits;
        if (limits && limits.lower != null && limits.upper != null) {
            result.error = Math.max(0, limits.lower - current, current - limits.upper);
        } else if (spec.stiffness >= 1) {
            result.error = Math.abs(current - length);
        }
    } else if (spec.type === 'prismatic') {
        const along = delta.dot(axisA);
        const perpendicular = delta.clone().sub(axisA.clone().multiplyScalar(along));
        result.error = perpendicular.length();
        result.translation = along;
    } else if (spec.type === 'fixed') {
        const desired = frame.startOffset.clone().applyQuaternion(stateA.rotation);
        result.error = delta.sub(desired).length();
    } else {
        result.error = delta.length();
    }
    if (spec.type === 'hinge') {
        result.axisError = axisA.angleTo(axisB) / DEG;
        const perpendicularA = frame.perpendicularA.clone().applyQuaternion(stateA.rotation);
        const perpendicularB = frame.perpendicularB.clone().applyQuaternion(stateB.rotation);
        const cross = perpendicularA.clone().cross(perpendicularB);
        result.angle = Math.atan2(cross.dot(axisA), perpendicularA.dot(perpendicularB)) / DEG;
    }
    return result;
}


function quaternionAngle(a, b) {
    const dot = Math.abs(THREE.MathUtils.clamp(a.dot(b), -1, 1));
    return (2 * Math.acos(dot)) / DEG;
}

class ScenarioTrace {
    constructor(scenario, dynamicIds) {
        this.scenario = scenario;
        this.dynamicIds = dynamicIds;
        this.samples = [];
        this.jointErrors = new Map();
        this.axisErrors = new Map();
        this.hingeAngles = new Map();
        this.energies = [];
        this.nan = false;
    }

    bodyIds() {
        return this.dynamicIds;
    }

    _sample(time) {
        let best = this.samples[0];
        for (const sample of this.samples) {
            if (Math.abs(sample.t - time) < Math.abs(best.t - time)) best = sample;
        }
        return best;
    }

    at(time, id) {
        return this._sample(time).bodies.get(id);
    }

    final(id) {
        return this.samples[this.samples.length - 1].bodies.get(id);
    }

    maxJointError() {
        let max = 0;
        for (const series of this.jointErrors.values()) max = Math.max(max, ...series);
        return max;
    }

    maxAxisError(id) {
        return Math.max(0, ...(this.axisErrors.get(id) || []));
    }

    maxHingeAngle(id) {
        return Math.max(...(this.hingeAngles.get(id) || [0]).map((entry) => entry.angle));
    }

    hingeSpeed(id, from, to) {
        const samples = (this.hingeAngles.get(id) || []).filter((entry) => entry.t >= from && entry.t <= to);
        if (samples.length < 2) return 0;
        let total = 0;
        for (let index = 1; index < samples.length; index++) {
            let delta = samples[index].angle - samples[index - 1].angle;
            if (delta > 180) delta -= 360;
            if (delta < -180) delta += 360;
            total += delta;
        }
        return Math.abs(total / (samples[samples.length - 1].t - samples[0].t));
    }

    maxEnergyGain() {
        const initial = this.energies[0]?.value ?? 0;
        const scale = Math.max(1e-6, Math.abs(this.energyScale || initial) || 1);
        return Math.max(0, ...this.energies.map((entry) => (entry.value - initial) / scale));
    }

    maxEnergyDrift() {
        const initial = this.energies[0]?.value ?? 0;
        const scale = Math.max(1e-6, Math.abs(this.energyScale || initial) || 1);
        return Math.max(...this.energies.map((entry) => Math.abs(entry.value - initial) / scale));
    }

    maxSpeed(exclude = []) {
        let max = 0;
        for (const sample of this.samples) {
            for (const [id, state] of sample.bodies) {
                if (exclude.includes(id) || !this.dynamicIds.includes(id)) continue;
                max = Math.max(max, state.velocity.length());
            }
        }
        return max;
    }

    maxAngularSpeed(id) {
        return Math.max(...this.samples.map((sample) => sample.bodies.get(id)?.angularVelocity.length() || 0));
    }

    maxValue(id, read) {
        return Math.max(...this.samples.map((sample) => read(sample.bodies.get(id))));
    }

    maxRise(id, from, to) {
        const start = this.at(from, id).position.y;
        return Math.max(0, ...this.samples.filter((sample) => sample.t >= from && sample.t <= to)
            .map((sample) => sample.bodies.get(id).position.y - start));
    }

    maxDisplacement(id, from, to) {
        const start = this.at(from, id).position;
        return Math.max(0, ...this.samples.filter((sample) => sample.t >= from && sample.t <= to)
            .map((sample) => sample.bodies.get(id).position.distanceTo(start)));
    }

    maxRelative(id, otherId, axis) {
        return Math.max(...this.samples.map((sample) =>
            Math.abs(sample.bodies.get(id).position[axis] - sample.bodies.get(otherId).position[axis])));
    }

    horizontalDrift(id) {
        const start = this.samples[0].bodies.get(id).position;
        const end = this.final(id).position;
        return Math.hypot(end.x - start.x, end.z - start.z);
    }

    finalTilt(id) {
        const start = this.samples[0].bodies.get(id).rotation;
        return quaternionAngle(start, this.final(id).rotation);
    }

    maxTilt(id) {
        const start = this.samples[0].bodies.get(id).rotation;
        return Math.max(...this.samples.map((sample) => quaternionAngle(start, sample.bodies.get(id).rotation)));
    }

    maxTiltFrom(id, from, to) {
        const start = this.at(from, id).rotation;
        return Math.max(0, ...this.samples.filter((sample) => sample.t >= from && sample.t <= to)
            .map((sample) => quaternionAngle(start, sample.bodies.get(id).rotation)));
    }

    faceAlignmentError(id) {
        const rotation = this.final(id).rotation;
        let best = 90;
        for (const axis of [new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 0, 1)]) {
            const world = axis.applyQuaternion(rotation);
            best = Math.min(best, Math.acos(THREE.MathUtils.clamp(Math.abs(world.y), 0, 1)) / DEG);
        }
        return best;
    }

    finalSpeed(id) {
        return this.final(id).velocity.length();
    }

    sleepingFraction(ids = this.dynamicIds) {
        const sample = this.samples[this.samples.length - 1];
        return ids.filter((id) => sample.bodies.get(id)?.sleeping).length / Math.max(1, ids.length);
    }

    sleepingFractionAt(time, ids = this.dynamicIds) {
        const sample = this._sample(time);
        return ids.filter((id) => sample.bodies.get(id)?.sleeping).length / Math.max(1, ids.length);
    }

    firstBounceApex(id) {
        let descending = false;
        let bounced = false;
        let apex = -Infinity;
        for (const sample of this.samples) {
            const state = sample.bodies.get(id);
            if (!bounced) {
                if (state.velocity.y < -0.5) descending = true;
                if (descending && state.velocity.y > 0.05) bounced = true;
                if (descending && sample.t > 0.2 && state.position.y < 0.6 && state.velocity.y >= -0.05) {
                    bounced = true;
                }
            }
            if (bounced) {
                apex = Math.max(apex, state.position.y);
                if (state.velocity.y < -0.05 && apex > -Infinity) break;
            }
        }
        return Number.isFinite(apex) ? apex : this.final(id).position.y;
    }

    period(id, axis, center) {
        const crossings = [];
        for (let index = 1; index < this.samples.length; index++) {
            const previous = this.samples[index - 1].bodies.get(id).position[axis] - center;
            const current = this.samples[index].bodies.get(id).position[axis] - center;
            if (previous > 0 && current <= 0) {
                const fraction = previous / (previous - current);
                crossings.push(this.samples[index - 1].t
                    + fraction * (this.samples[index].t - this.samples[index - 1].t));
            }
        }
        if (crossings.length < 2) return Infinity;
        return (crossings[crossings.length - 1] - crossings[0]) / (crossings.length - 1);
    }
}

function evaluateExpectation(value, expect) {
    if (!Number.isFinite(value)) return false;
    if (expect.approx !== undefined) {
        const tolerance = Math.max(Math.abs(expect.approx) * (expect.tolerance ?? 0.1), expect.absolute ?? 0);
        return Math.abs(value - expect.approx) <= tolerance;
    }
    if (expect.min !== undefined && value < expect.min) return false;
    if (expect.max !== undefined && value > expect.max) return false;
    return true;
}

export function describeExpectation(expect, unit = '') {
    const suffix = unit ? ` ${unit}` : '';
    if (expect.approx !== undefined) {
        const tolerance = Math.max(Math.abs(expect.approx) * (expect.tolerance ?? 0.1), expect.absolute ?? 0);
        return `${expect.approx.toFixed(3)} ± ${tolerance.toFixed(3)}${suffix}`;
    }
    if (expect.min !== undefined && expect.max !== undefined) return `${expect.min}–${expect.max}${suffix}`;
    if (expect.min !== undefined) return `≥ ${expect.min}${suffix}`;
    return `≤ ${expect.max}${suffix}`;
}

/**
 * Runs one scenario headlessly against a PhysicsWorld implementation and
 * evaluates its checks. `World` is injectable so the lab can compare solvers.
 */
export function runPhysicsScenario(scenario, { World, worldOptions = {}, fixedDelta = 1 / 60, sampleEvery = 2 } = {}) {
    if (typeof World !== 'function') throw new Error('runPhysicsScenario requires a World constructor');
    const world = new World({ fixedDelta, ...worldOptions });
    const owner = Symbol(`physics-lab:${scenario.id}`);
    world.createBody(owner, {
        id: 'lab-ground', type: 'static', position: { x: 0, y: -0.05, z: 0 },
        colliders: [{ id: 'ground', shape: { type: 'box', halfExtents: { x: 500, y: 0.05, z: 500 } } }],
        material: { friction: 0.6, restitution: 0 }
    });
    const specs = new Map(scenario.bodies.map((entry) => [entry.id, entry]));
    for (const spec of scenario.bodies) world.createBody(owner, scenarioBodyConfiguration(spec));
    for (const spec of scenario.joints) world.createJoint(owner, scenarioJointConfiguration(spec));
    const dynamicIds = scenario.bodies.filter((entry) => entry.type === 'dynamic').map((entry) => entry.id);
    const trace = new ScenarioTrace(scenario, dynamicIds);
    const inertia = new Map(scenario.bodies.map((entry) => [entry.id, shapeInertia(entry.shape, entry.mass)]));
    const frames = new Map();
    const initialStates = new Map(scenario.bodies.map((entry) => {
        const configuration = scenarioBodyConfiguration(entry);
        return [entry.id, {
            position: new THREE.Vector3(configuration.position.x, configuration.position.y, configuration.position.z),
            rotation: new THREE.Quaternion(configuration.rotation.x, configuration.rotation.y,
                configuration.rotation.z, configuration.rotation.w)
        }];
    }));
    for (const spec of scenario.joints) {
        frames.set(spec.id, jointFrame(spec, initialStates.get(spec.bodyA), initialStates.get(spec.bodyB)));
        trace.jointErrors.set(spec.id, []);
        trace.axisErrors.set(spec.id, []);
        trace.hingeAngles.set(spec.id, []);
    }
    const steps = Math.round(scenario.duration / fixedDelta);
    const pending = [...(scenario.events || [])].sort((a, b) => a.at - b.at);
    const errors = [];
    let lowest = Infinity;
    const stepTimes = [];
    const record = (time) => {
        const bodies = new Map();
        for (const spec of scenario.bodies) {
            const state = readState(world, spec.id);
            if (!state) continue;
            for (const value of [state.position, state.velocity, state.angularVelocity]) {
                if (!Number.isFinite(value.x + value.y + value.z)) trace.nan = true;
            }
            bodies.set(spec.id, state);
        }
        for (const spec of scenario.joints) {
            const stateA = bodies.get(spec.bodyA);
            const stateB = bodies.get(spec.bodyB);
            if (!stateA || !stateB || time === 0) continue;
            const measured = measureJoint(spec, frames.get(spec.id), stateA, stateB);
            trace.jointErrors.get(spec.id).push(measured.error);
            trace.axisErrors.get(spec.id).push(measured.axisError);
            trace.hingeAngles.get(spec.id).push({ t: time, angle: measured.angle });
        }
        let energy = 0;
        for (const id of dynamicIds) {
            const state = bodies.get(id);
            const spec = specs.get(id);
            if (!state) continue;
            const localInertia = inertia.get(id);
            const localSpin = state.angularVelocity.clone().applyQuaternion(state.rotation.clone().invert());
            energy += 0.5 * spec.mass * state.velocity.lengthSq();
            energy += 0.5 * (localInertia.x * localSpin.x ** 2 + localInertia.y * localSpin.y ** 2
                + localInertia.z * localSpin.z ** 2);
            energy += spec.mass * GRAVITY * spec.gravityScale * state.position.y;
            lowest = Math.min(lowest, state.position.y);
        }
        trace.energies.push({ t: time, value: energy });
        return bodies;
    };
    trace.samples.push({ t: 0, bodies: record(0) });
    for (let step = 1; step <= steps; step++) {
        const time = step * fixedDelta;
        while (pending.length && pending[0].at <= time - fixedDelta + 1e-9) {
            const event = pending.shift();
            if (event.type === 'impulse') world.applyImpulse(event.body, event.value);
        }
        for (const spec of scenario.bodies) {
            if (spec.type === 'kinematic' && spec.motion) {
                const pose = kinematicPose(spec, time);
                world.setKinematicTarget(spec.id, {
                    position: pose.position,
                    rotation: { x: pose.rotation.x, y: pose.rotation.y, z: pose.rotation.z, w: pose.rotation.w }
                });
            }
        }
        const started = typeof performance !== 'undefined' ? performance.now() : Date.now();
        try {
            world.step(fixedDelta);
        } catch (error) {
            errors.push(error?.message || String(error));
            break;
        }
        stepTimes.push((typeof performance !== 'undefined' ? performance.now() : Date.now()) - started);
        const bodies = record(time);
        if (step % sampleEvery === 0 || step === steps) trace.samples.push({ t: time, bodies });
    }
    // Energies are compared against the scenario's own height scale so a
    // pendulum released at 4 m is judged on its swing, not its altitude.
    const initialEnergy = trace.energies[0]?.value ?? 0;
    let potentialRange = 0;
    for (const id of dynamicIds) {
        const spec = specs.get(id);
        const startY = initialStates.get(id).position.y;
        potentialRange += spec.mass * GRAVITY * Math.max(0.1, startY - Math.min(startY, lowest));
    }
    trace.energyScale = Math.max(potentialRange, Math.abs(initialEnergy) * 0.05, 1e-6);
    const checks = scenario.checks.map((entry) => {
        let value;
        try {
            value = trace.nan ? NaN : entry.measure(trace);
        } catch (error) {
            value = NaN;
            errors.push(`${entry.id}: ${error?.message || error}`);
        }
        return {
            id: entry.id,
            label: entry.label,
            value,
            unit: entry.unit,
            expected: describeExpectation(entry.expect, entry.unit),
            pass: evaluateExpectation(value, entry.expect)
        };
    });
    world.destroy?.();
    const sortedTimes = [...stepTimes].sort((a, b) => a - b);
    return {
        id: scenario.id,
        title: scenario.title,
        pass: !errors.length && checks.every((entry) => entry.pass),
        checks,
        errors,
        nan: trace.nan,
        timing: {
            steps: stepTimes.length,
            meanMs: stepTimes.reduce((total, entry) => total + entry, 0) / Math.max(1, stepTimes.length),
            p95Ms: sortedTimes[Math.floor(sortedTimes.length * 0.95)] || 0
        },
        trace
    };
}
