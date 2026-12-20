// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { VRMRagdollWorld } from './VRMRagdollConstraints.js';
import { normalizeRagdollStart, RAGDOLL_HIP_OFFSET_LIMIT } from '../../../../shared/avatar-emotes.js';

const REMOTE_STEPS_PER_SAMPLE = 8;

const REFERENCE_RIG = {
    hips: [null, [0, 0.9, 0]], spine: ['hips', [0, 0.24, 0]],
    chest: ['spine', [0, 0.18, 0]], neck: ['chest', [0, 0.14, 0]], head: ['neck', [0, 0.12, 0]],
    ...Object.fromEntries(['left', 'right'].flatMap((side, i) => {
        const sign = i === 0 ? 1 : -1;
        return [[`${side}UpperArm`, ['chest', [sign * 0.21, 0.06, 0]]],
            [`${side}LowerArm`, [`${side}UpperArm`, [sign * 0.29, 0, 0]]],
            [`${side}Hand`, [`${side}LowerArm`, [sign * 0.25, 0, 0]]],
            [`${side}UpperLeg`, ['hips', [sign * 0.13, -0.04, 0]]],
            [`${side}LowerLeg`, [`${side}UpperLeg`, [0, -0.41, 0]]],
            [`${side}Foot`, [`${side}LowerLeg`, [0, -0.41, 0]]]];
    }))
};

function avatarRig(vrm) {
    if (!vrm) return REFERENCE_RIG;
    const humanoid = vrm.humanoid, names = new Map(Object.keys(humanoid.normalizedRestPose)
        .map(name => [humanoid.getNormalizedBoneNode(name), name]));
    return Object.fromEntries([...names].map(([node, name]) => {
        let parent = node.parent;
        while (parent && !names.has(parent)) parent = parent.parent;
        const position = [...humanoid.normalizedRestPose[name].position];
        // Canonical skeleton axes; VRM0 conversion belongs to the pose layer.
        if (vrm.meta?.metaVersion === '0') { position[0] *= -1; position[2] *= -1; }
        return [name, [names.get(parent) || null, position]];
    }));
}

/** Private humanoid physics. In a player lease, it reads actual visible scene
 * colliders and runs in world metres. It never writes scene bodies or the player.
 * The reference-floor timeline remains available for model-only clip sampling.
 */
export function createRagdollEmote(duration, vrm = null) {
    const rig = avatarRig(vrm), nodes = new Map(), root = new THREE.Group();
    for (const [name, [, position]] of Object.entries(rig)) {
        const node = new THREE.Bone(); node.position.fromArray(position); nodes.set(name, node);
    }
    for (const [name, [parent]] of Object.entries(rig)) (nodes.get(parent) || root).add(nodes.get(name));
    for (const [side, sign] of [['left', 1], ['right', -1]]) {
        nodes.get(`${side}UpperArm`)?.quaternion.setFromEuler(new THREE.Euler(0, 0, -1.28 * sign));
        nodes.get(`${side}LowerArm`)?.quaternion.setFromEuler(new THREE.Euler(-0.12, 0, -0.06 * sign));
        nodes.get(`${side}UpperLeg`)?.quaternion.setFromEuler(new THREE.Euler(-0.04, 0, 0.035 * sign));
    }
    root.updateMatrixWorld(true);
    const height = Math.max(0.1, nodes.get('hips').position.y);
    const point = name => nodes.get(name)?.getWorldPosition(new THREE.Vector3());
    const hipOrigin = point('hips').clone();
    const defaults = new Map([...nodes].map(([name, node]) => [name, { position: node.position.clone(), rotation: node.quaternion.clone() }]));
    const rest = new Map();
    const specs = [
        { name: 'hips', end: 'spine', mass: 10, radius: 0.13 },
        { name: 'spine', end: nodes.has('neck') ? 'neck' : 'head', parent: 'hips', mass: 18, radius: 0.15 },
        { name: 'head', parent: 'spine', mass: 4, radius: 0.12 },
        ...['left', 'right'].flatMap(side => [
            { name: `${side}UpperArm`, end: `${side}LowerArm`, parent: 'spine', mass: 2, radius: 0.055 },
            { name: `${side}LowerArm`, end: `${side}Hand`, parent: `${side}UpperArm`, mass: 1.3, radius: 0.045, hinge: true, limit: 145 },
            { name: `${side}Hand`, parent: `${side}LowerArm`, mass: 0.45, radius: 0.045 },
            { name: `${side}UpperLeg`, end: `${side}LowerLeg`, parent: 'hips', mass: 7, radius: 0.085 },
            { name: `${side}LowerLeg`, end: `${side}Foot`, parent: `${side}UpperLeg`, mass: 4, radius: 0.065, hinge: true, limit: 145 },
            { name: `${side}Foot`, parent: `${side}LowerLeg`, mass: 1, radius: 0.06 }
        ])
    ];
    const byName = new Map(specs.map(spec => [spec.name, spec]));
    const fitRig = () => {
        root.updateMatrixWorld(true);
        for (const [name, node] of nodes) rest.set(name, node.getWorldQuaternion(new THREE.Quaternion()));
        for (const spec of specs) {
            spec.pivot = point(spec.name);
            const end = point(spec.end);
            spec.center = end ? spec.pivot.clone().add(end).multiplyScalar(0.5) : spec.pivot.clone();
            if (spec.name === 'head') spec.center.y += spec.radius * height * 0.65;
            const direction = end?.clone().sub(spec.pivot);
            spec.colliderRotation = direction?.lengthSq() > 1e-8
                ? new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), direction.normalize()) : new THREE.Quaternion();
            spec.halfHeight = end ? Math.max(0, spec.center.distanceTo(spec.pivot) - spec.radius * height) : 0;
            spec.anchor = spec.pivot.clone().sub(spec.center);
        }
        for (const spec of specs.filter(item => item.hinge)) {
            const parent = byName.get(spec.parent);
            const upper = spec.pivot.clone().sub(parent.pivot).normalize(), lower = point(spec.end).sub(spec.pivot).normalize();
            spec.flex = THREE.MathUtils.radToDeg(Math.acos(THREE.MathUtils.clamp(upper.dot(lower), -1, 1)));
            spec.axis = upper.clone().cross(lower);
            if (spec.axis.lengthSq() < 0.03) {
                spec.axis = spec.name.endsWith('LowerArm') ? new THREE.Vector3(0, spec.name.startsWith('left') ? -1 : 1, 0) : new THREE.Vector3(1, 0, 0);
                spec.axis.applyQuaternion(rest.get(parent.name));
            }
            spec.axis.normalize();
        }
    };
    fitRig();
    const floor = Math.min(point('leftFoot').y, point('rightFoot').y) - 0.06 * height;
    const owner = Symbol('avatar-ragdoll');
    const names = [...nodes.keys()], snapshots = [];
    let world, environment = null, initialMatrix = new THREE.Matrix4(), initialRotation = new THREE.Quaternion(), worldScale = 1;
    let physicsStart = null, startKey = null, sessionKey = null, lastNow = null, lastTime = 0, identity = null, liveAccumulator = 0;
    let remoteTargetTime = 0, remoteSteps = 0;
    const obstacles = new Map(), obstacleOwner = Symbol('ragdoll-obstacles');
    const canonicalMatrix = () => {
        const matrix = environment?.matrix?.()?.clone?.() || new THREE.Matrix4();
        if (environment && vrm?.meta?.metaVersion === '0') matrix.multiply(new THREE.Matrix4().makeRotationY(Math.PI));
        return matrix;
    };
    const capture = () => {
        const packed = new Float32Array(specs.length * 4 + 3);
        specs.forEach((spec, i) => world.bodies.get(spec.name).rotation.toArray(packed, i * 4));
        const hips = world.bodies.get('hips'), pivot = specs[0].anchor.clone().applyQuaternion(hips.rotation).add(hips.position);
        // In a scene, local anchors were scaled into world metres at creation.
        if (environment) pivot.copy(specs[0].anchor).multiplyScalar(worldScale).applyQuaternion(hips.rotation).add(hips.position);
        pivot.toArray(packed, specs.length * 4);
        return packed;
    };
    const removeObstacle = record => {
        if (record.body) world.removeBody(obstacleOwner, record.id);
        else world.queryService.proxies.delete(record.id);
    };
    const syncScene = dt => {
        if (!environment) return;
        const bounds = new THREE.Box3();
        for (const spec of specs) {
            const body = world.bodies.get(spec.name), radius = (spec.halfHeight + spec.radius * height) * worldScale + 0.2;
            bounds.union(new THREE.Box3().setFromCenterAndSize(body.position, new THREE.Vector3(1, 1, 1).multiplyScalar(radius * 2)));
            bounds.expandByPoint(body.position.clone().addScaledVector(body.velocity, 0.1));
        }
        const keep = new Set();
        for (const input of (environment.colliders?.(bounds) || []).slice(0, 128)) {
            const { proxy } = input, id = `scene:${proxy.id}`;
            keep.add(id);
            let record = obstacles.get(id);
            const moving = proxy.shape.type !== 'mesh' && !!proxy.metadata?.bodyType;
            const scaleKey = proxy.transform.scale.toArray().join(',');
            if (record && (record.shape !== proxy.shape || record.scaleKey !== scaleKey || record.body !== !!moving)) {
                removeObstacle(record); obstacles.delete(id); record = null;
            }
            if (!record) {
                record = { id, shape: proxy.shape, scaleKey, body: !!moving }; obstacles.set(id, record);
                if (moving) world.createBody(obstacleOwner, { id, type: 'kinematic', position: proxy.transform.position,
                    rotation: proxy.transform.rotation, material: input.material,
                    colliders: [{ shape: proxy.shape, scale: proxy.transform.scale, layers: proxy.layers, mask: proxy.mask }] });
            }
            if (moving) {
                const velocity = input.velocity.clone().clampLength(0, 100), spin = input.angularVelocity.clone().clampLength(0, 50);
                world.setBodyTransform(id, { position: proxy.transform.position, rotation: proxy.transform.rotation });
                const target = proxy.transform.rotation.clone(), angle = spin.length() * dt;
                if (angle > 1e-8) target.premultiply(new THREE.Quaternion().setFromAxisAngle(spin.normalize(), angle));
                world.setKinematicTarget(id, { position: proxy.transform.position.clone().addScaledVector(velocity, dt), rotation: target });
            } else {
                // Borrow immutable geometry, never register on or mutate the source.
                world.queryService.proxies.set(id, { ...proxy, id });
            }
        }
        for (const [id, record] of obstacles) if (!keep.has(id)) { removeObstacle(record); obstacles.delete(id); }
    };
    const start = options => {
        world?.destroy();
        obstacles.clear(); snapshots.length = 0; lastTime = 0; liveAccumulator = 0;
        remoteTargetTime = 0; remoteSteps = 0;
        initialMatrix = canonicalMatrix();
        const input = environment?.capture?.();
        for (const [name, node] of nodes) { node.position.copy(defaults.get(name).position); node.quaternion.copy(defaults.get(name).rotation); }
        for (const [name, q] of input?.pose || []) nodes.get(name)?.quaternion.fromArray(q);
        if (input?.hipsWorld) nodes.get('hips').position.copy(input.hipsWorld).applyMatrix4(initialMatrix.clone().invert());
        fitRig();
        const incoming = normalizeRagdollStart(options?.ragdoll);
        if (input) {
            const origin = input.origin, ownYaw = new THREE.Euler().setFromRotationMatrix(new THREE.Matrix4().extractRotation(initialMatrix), 'YXZ').y;
            physicsStart = incoming || { origin: origin.toArray(), yaw: ownYaw,
                velocity: input.velocity.toArray(), angularVelocity: input.angularVelocity.toArray() };
            if (incoming) initialMatrix.premultiply(new THREE.Matrix4().makeTranslation(-origin.x, -origin.y, -origin.z))
                .premultiply(new THREE.Matrix4().makeRotationY(incoming.yaw - ownYaw))
                .premultiply(new THREE.Matrix4().makeTranslation(...incoming.origin));
        } else physicsStart = null;
        startKey = incoming ? JSON.stringify(incoming) : null;
        sessionKey = options?.session ?? null;
        const position = new THREE.Vector3(), scale = new THREE.Vector3();
        initialMatrix.decompose(position, initialRotation, scale); worldScale = Math.abs(scale.y);
        identity = environment?.identity?.();
        lastNow = performance.now();
        world = new VRMRagdollWorld({ fixedDelta: 1 / 60, substeps: 8, constraintIterations: 6,
            maxBodies: 144, maxJoints: 14, gravity: input?.gravity || { x: 0, y: -9.81, z: 0 } });
        if (!environment) world.createBody(owner, { id: 'floor', type: 'static', position: { x: 0, y: floor - 0.1, z: 0 },
            shape: { type: 'box', halfExtents: { x: 8, y: 0.1, z: 8 } }, friction: 0.8 });
        const velocity = physicsStart ? new THREE.Vector3().fromArray(physicsStart.velocity).clampLength(0, 40) : new THREE.Vector3(0.22, 0, -0.25);
        const spin = physicsStart ? new THREE.Vector3().fromArray(physicsStart.angularVelocity).clampLength(0, 20) : new THREE.Vector3(0.15, 0.12, 0.25);
        const origin = physicsStart ? new THREE.Vector3().fromArray(physicsStart.origin) : new THREE.Vector3();
        for (const spec of specs) {
            const center = spec.center.clone().applyMatrix4(initialMatrix);
            const bodyVelocity = velocity.clone().add(new THREE.Vector3().crossVectors(spin, center.clone().sub(origin)));
            const limbVelocity = input?.relativeVelocities?.get(spec.name);
            if (limbVelocity) bodyVelocity.add(limbVelocity.clone().add(input.relativeVelocities.get(spec.end) || limbVelocity).multiplyScalar(0.5));
            const bodySpin = spin.clone();
            if (spec.name === 'spine') bodySpin.add(new THREE.Vector3(-0.8, 0, 0.1).applyQuaternion(initialRotation));
            world.createBody(owner, {
                id: spec.name, type: 'dynamic', position: center, rotation: initialRotation,
                shape: { type: 'capsule', radius: spec.radius * height * worldScale, halfHeight: spec.halfHeight * worldScale },
                colliderRotation: spec.colliderRotation, mass: spec.mass, friction: 0.7, restitution: 0.08,
                linearDamping: 0.35, angularDamping: 0.35, velocity: bodyVelocity, angularVelocity: bodySpin
            });
        }
        for (const spec of specs.filter(item => item.parent)) {
            const parent = byName.get(spec.parent);
            world.createJoint(owner, { id: spec.name, type: spec.hinge ? 'hinge' : 'ball',
                bodyA: parent.name, bodyB: spec.name,
                anchorA: spec.pivot.clone().sub(parent.center).multiplyScalar(worldScale), anchorB: spec.anchor.clone().multiplyScalar(worldScale),
                axis: spec.axis || new THREE.Vector3(1, 0, 0).applyQuaternion(rest.get(spec.name)),
                limits: spec.hinge ? { lower: -spec.flex, upper: spec.limit - spec.flex } : undefined,
                stiffness: 1, damping: 0.6, collideConnected: false });
            if (!spec.hinge) world.joints.get(spec.name).humanoidFrame = {
                parent: rest.get(parent.name).clone(), child: rest.get(spec.name).clone(), inverseChild: rest.get(spec.name).clone().invert()
            };
        }
        snapshots.push(capture());
    };
    const dispose = () => { world?.destroy(); world = null; snapshots.length = 0; obstacles.clear(); physicsStart = null; lastNow = null; };
    return { duration, dispose,
        begin() { start({}); },
        setEnvironment(value) { environment = value; },
        getPhysicsStart() { return physicsStart ? normalizeRagdollStart(physicsStart) : null; },
        sample(time, body = 'full', options = {}) {
        const simulationTime = THREE.MathUtils.clamp(time, 0, duration);
        const incoming = normalizeRagdollStart(options.ragdoll), key = incoming ? JSON.stringify(incoming) : null;
        const restarting = !world || key !== startKey || (options.session != null && options.session !== sessionKey)
            || (environment && options.loop && simulationTime < lastTime);
        if (restarting) start(options);
        lastTime = simulationTime;
        const now = performance.now();
        const index = Math.floor(simulationTime * 60 + 1e-8);
        // Cache the bounded timeline so seeking/looping and hostile remote time
        // jumps cannot repeatedly run hundreds of physics steps in a frame.
        let packed;
        if (environment) {
            const current = environment.identity?.();
            if (identity && (current?.query !== identity.query || current?.layer !== identity.layer)) {
                dispose(); return { bones: [], expressions: [], hips: null };
            }
            const delta = THREE.MathUtils.clamp(Number.isFinite(options.delta) ? options.delta : (now - lastNow) / 1000 * (options.speed || 1), 0, 0.1);
            if (incoming || options.session != null) {
                // A late packet/new VRM lease must reconstruct at the sender's
                // playback time, rather than exposing a new fall from rest.
                // Amortize catch-up so repeated remote restarts/time jumps
                // cannot run a whole clip's physics in one renderer frame.
                remoteTargetTime = Math.max(simulationTime, remoteTargetTime + (restarting ? 0 : delta));
                const targetSteps = Math.floor(remoteTargetTime * 60 + 1e-8);
                for (let i = 0; i < REMOTE_STEPS_PER_SAMPLE && remoteSteps < targetSteps; i++, remoteSteps++) {
                    syncScene(1 / 60); world.step(1 / 60);
                }
                if (remoteSteps < targetSteps) {
                    lastNow = now;
                    return { bones: [], expressions: [], hips: null };
                }
            } else {
                // Held poses remain live when support moves or disappears.
                liveAccumulator += delta;
                while (liveAccumulator + 1e-8 >= 1 / 60) { syncScene(1 / 60); world.step(1 / 60); liveAccumulator -= 1 / 60; }
            }
            packed = capture();
        } else {
            while (snapshots.length <= index) { world.step(1 / 60); snapshots.push(capture()); }
            packed = snapshots[index];
        }
        lastNow = now;
        const matrix = canonicalMatrix(), inverseRotation = new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().extractRotation(matrix)).invert();
        const global = new Map();
        for (const [name, initial] of rest) {
            let ancestor = name;
            while (ancestor && !byName.has(ancestor)) ancestor = rig[ancestor]?.[0];
            const i = ancestor ? specs.findIndex(spec => spec.name === ancestor) : -1;
            const delta = i >= 0 ? new THREE.Quaternion().fromArray(packed, i * 4) : initialRotation;
            global.set(name, inverseRotation.clone().multiply(delta).multiply(initial));
        }
        const bones = names.map(name => [name, (global.get(rig[name][0])?.clone().invert() || new THREE.Quaternion()).multiply(global.get(name)).normalize().toArray()]);
        const pivot = new THREE.Vector3().fromArray(packed, specs.length * 4).applyMatrix4(matrix.invert());
        const offset = pivot.sub(hipOrigin).multiplyScalar(1 / height);
        return { bones, expressions: [], hips: body === 'full' ? offset.toArray().map(n => THREE.MathUtils.clamp(n, -RAGDOLL_HIP_OFFSET_LIMIT, RAGDOLL_HIP_OFFSET_LIMIT)) : null };
    } };
}
