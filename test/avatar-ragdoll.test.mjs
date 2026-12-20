// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { createCorePhysicsModule } from '../src/modules/core/physics/index.js';
import { createRagdollEmote } from '../src/modules/core/assets/VRMRagdollEmote.js';
import { VRMRagdollWorld, clampRagdollJointRotation } from '../src/modules/core/assets/VRMRagdollConstraints.js';
import { postureEmoteClip } from '../src/modules/core/assets/VRMPostureEmotes.js';
import { createAvatarRagdollEnvironment } from '../src/modules/core/presence/AvatarRagdollEnvironment.js';
import { RAGDOLL_HIP_OFFSET_LIMIT, normalizeEmoteFrame, normalizeRagdollStart } from '../shared/avatar-emotes.js';
import { acquireAvatarModel } from '../src/modules/core/presence/AvatarModel.js';
import { AssetManager } from '../src/modules/core/assets/AssetManager.js';
import { getModelAssetHumanoidBones } from '../src/modules/core/assets/ModelAssetLoader.js';
import { makeMinimalVRMBlob } from './helpers/vrm-fixture.mjs';
globalThis.ProgressEvent ||= class {};

async function scene({ floor = true, position = [0, 0, 0], scale = 1, yaw = 0, velocity = [0, 0, 0] } = {}) {
    let layer = 1;
    const modules = new Map(), disposers = [];
    const movement = { velocity: new THREE.Vector3(...velocity), walkMode: false,
        api: { getGridFloorBounds: () => ({ floorEnabled: floor, size: 100 }) } };
    modules.set('core.scene', movement);
    modules.set('core.spaces', { api: { getActiveLayer: () => layer } });
    modules.set('core.permissions', { api: { can: (_name, { targetOwnerId }) => targetOwnerId !== 'hidden' } });
    modules.set('core.components', { runtime: { scheduler: {} }, api: {
        registerDefinition: () => () => {}, registerScheduledTask: () => () => {}
    } });
    const grid = { moduleId: 'core.physics', modules: { get: id => modules.get(id), on() {} } };
    const physics = createCorePhysicsModule(); modules.set('core.physics', physics);
    await physics.onLoad(grid, { use: disposer => { disposers.push(disposer); } });
    const group = new THREE.Group(), model = new THREE.Group(); group.add(model);
    group.position.fromArray(position); group.scale.setScalar(scale); group.rotation.y = yaw;
    const environment = createAvatarRagdollEnvironment(grid, model, group);
    const clip = createRagdollEmote(5.6); clip.setEnvironment(environment);
    const owner = Symbol('scene-fixture');
    let elapsed = 0, frame;
    const step = (frames = 1, update = () => {}) => {
        for (let i = 0; i < frames; i++) {
            update(); elapsed += 1 / 60;
            frame = clip.sample(Math.min(elapsed, clip.duration), 'full', { delta: 1 / 60 });
        }
        return frame;
    };
    const hip = () => {
        const local = new THREE.Vector3(...frame.hips).multiplyScalar(0.9).add(new THREE.Vector3(0, 0.9, 0));
        return local.applyMatrix4(environment.matrix());
    };
    const collider = (id, shape, position = [0, 0, 0], extra = {}) => physics.api.registerProxy(owner,
        { id, shape, position: new THREE.Vector3(...position), metadata: { layerId: 1 }, ...extra });
    return { physics, grid, movement, model, group, environment, clip, step, hip, collider, owner,
        setLayer: value => { layer = value; },
        dispose() { clip.dispose(); for (const dispose of disposers.reverse()) dispose(); } };
}

test('ragdoll bend and twist stops preserve free motion and reject hyperextension in a neutral anatomical frame', () => {
    const rotation = (axis, degrees) => new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(...axis), THREE.MathUtils.degToRad(degrees));
    for (const [name, axis, input, expected] of [
        ['spine', [1, 0, 0], -100, -25], ['spine', [0, 1, 0], 150, 35],
        ['head', [1, 0, 0], 130, 50], ['leftUpperLeg', [1, 0, 0], 150, 25],
        ['rightUpperLeg', [1, 0, 0], -160, -120], ['leftFoot', [1, 0, 0], -150, -45],
        ['rightFoot', [0, 1, 0], 170, 20], ['leftHand', [1, 0, 0], 150, 45]
    ]) assert.ok(clampRagdollJointRotation(name, rotation(axis, input)).angleTo(rotation(axis, expected)) < 1e-6, `${name} stops ${input}°`);
    for (const [name, q] of [['spine', rotation([1, 0, 0], 15)], ['leftUpperLeg', rotation([1, 0, 0], -90)],
        ['leftUpperArm', rotation([0, 0, 1], -90)], ['rightUpperArm', rotation([0, 0, 1], 90)]]) {
        assert.deepEqual(clampRagdollJointRotation(name, q).toArray(), q.toArray(), 'a valid joint has no centering spring');
    }
    const diagonal = new THREE.Quaternion().setFromEuler(new THREE.Euler(0.7, 0.6, 0.7));
    const limited = clampRagdollJointRotation('spine', diagonal);
    assert.ok(limited.angleTo(diagonal) > 0.2, 'combined bends are constrained too');
    assert.ok(limited.angleTo(clampRagdollJointRotation('spine', limited)) < 1e-6, 'projection is stable');
});

test('a passive ragdoll stays inside limb ranges while falling, without gaining a launch from its joint stops', () => {
    const clip = createRagdollEmote(5.6);
    try {
        let moved = false;
        const initial = new Map(clip.sample(0).bones);
        for (let i = 1; i <= 336; i++) {
            const frame = clip.sample(i / 60);
            assert.ok(frame.hips[1] < 0.04, `passive stops cannot launch the pelvis: ${frame.hips[1]}`);
            for (const [name, value] of frame.bones) {
                const q = new THREE.Quaternion().fromArray(value);
                assert.ok(q.angleTo(clampRagdollJointRotation(name, q)) < THREE.MathUtils.degToRad(5), `${name} stays within its range at ${i}/60`);
                if (name.endsWith('LowerLeg')) {
                    const bend = new THREE.Euler().setFromQuaternion(q);
                    assert.ok(bend.x > -0.053 && bend.x < 2.584 && Math.abs(bend.y) < 0.053 && Math.abs(bend.z) < 0.053,
                        `${name} bends forwards on its hinge without sideways folding`);
                }
                if (name === 'leftUpperArm' && q.angleTo(new THREE.Quaternion().fromArray(initial.get(name))) > 0.25) moved = true;
            }
        }
        assert.ok(moved, 'limbs still swing freely through the fall');
    } finally { clip.dispose(); }
});

test('anatomical stops survive furniture impacts with inherited running and turning momentum', async () => {
    const h = await scene({ position: [0, 2.8, 0], velocity: [5, -1, 1], yaw: 0.7 });
    try {
        h.collider('bench', { type: 'box', halfExtents: { x: 3, y: 0.1, z: 2 } }, [0, 0.9, 0]);
        h.environment.observe(1 / 60); h.group.rotation.y += 0.06; h.environment.observe(1 / 60);
        for (let i = 0; i < 240; i++) for (const [name, value] of h.step().bones) {
            const q = new THREE.Quaternion().fromArray(value);
            const error = THREE.MathUtils.radToDeg(q.angleTo(clampRagdollJointRotation(name, q)));
            assert.ok(error < 10, `${name} stays constrained during furniture impact: ${error.toFixed(1)}°`);
        }
    } finally { h.dispose(); }
});

test('starting in a deeply folded sit does not redefine the knee stop around that initial bend', () => {
    const seated = postureEmoteClip('sit', 1.6).sample(1.6, 'full', { sitPose: 'kneel' });
    const clip = createRagdollEmote(5.6), origin = new THREE.Vector3(0, 4, 0);
    clip.setEnvironment({ matrix: () => new THREE.Matrix4().makeTranslation(0, 4, 0), colliders: () => [],
        capture: () => ({ origin, pose: seated.bones, velocity: new THREE.Vector3(), angularVelocity: new THREE.Vector3(),
            hipsWorld: new THREE.Vector3(0, 4 + 0.9 * (1 + seated.hips[1]), 0) }) });
    try {
        const initial = new Map(clip.sample(0, 'full', { delta: 0 }).bones);
        assert.ok(new THREE.Euler().setFromQuaternion(new THREE.Quaternion().fromArray(initial.get('leftLowerLeg'))).x > 2.8,
            'the first frame preserves the visible kneeling pose');
        let frame;
        for (let i = 0; i < 30; i++) frame = clip.sample(i / 60, 'full', { delta: 1 / 60 });
        for (const side of ['left', 'right']) {
            const knee = new THREE.Euler().setFromQuaternion(new THREE.Quaternion().fromArray(new Map(frame.bones).get(`${side}LowerLeg`)));
            assert.ok(knee.x < 2.584 && knee.x > -0.053, 'physics unfolds an excessive starting bend into its neutral-frame range');
        }
    } finally { clip.dispose(); }
});

test('ragdoll lands on actual furniture colliders, including rotated/scaled geometry, without modifying them', async () => {
    const h = await scene({ position: [12, 1, -5], yaw: 0.7, scale: 1.2 });
    try {
        h.collider('bench', { type: 'box', halfExtents: { x: 2, y: 0.1, z: 2 } }, [12, 0.9, -5],
            { rotation: new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), 0.4), scale: { x: 1.4, y: 1, z: 0.8 } });
        const before = h.physics.query.getProxy('bench'), count = h.physics.query.proxies.size;
        h.step(240);
        assert.ok(h.hip().y > 1.04 && h.hip().y < 1.6, `pelvis rests above the bench: ${h.hip().y}`);
        assert.deepEqual(h.physics.query.getProxy('bench'), before);
        assert.equal(h.physics.query.proxies.size, count, 'private ragdoll bodies never enter scene queries');
        const frame = { ...h.clip.sample(4, 'full', { delta: 0 }), id: 'session', label: 'Ragdoll', weight: 1,
            emote: { type: 'builtin', id: 'ragdoll', time: 4, ragdoll: h.clip.getPhysicsStart() } };
        assert.ok(normalizeEmoteFrame(frame));
    } finally { h.dispose(); }
});

test('finite or disabled ground creates no fallback floor, and lower triangle-mesh ground catches the fall', async () => {
    const falling = await scene({ floor: false, position: [0, 3, 0] });
    const supported = await scene({ floor: false, position: [0, 3, 0] });
    try {
        supported.collider('terrain', { type: 'mesh', vertices: [
            [-10, -2, -10], [-10, -2, 10], [10, -2, 10], [10, -2, -10]
        ], triangles: [[0, 1, 2], [0, 2, 3]] });
        falling.step(180); supported.step(240);
        assert.ok(falling.hip().y < -10, 'disabled ground lets the body fall');
        assert.ok(supported.hip().y > -1.95 && supported.hip().y < -1.3, `real lower ground catches it: ${supported.hip().y}`);
        assert.ok(Math.abs(supported.clip.sample(4, 'full', { delta: 0 }).hips[1]) > 2, 'fall offsets are not clamped to an imaginary floor');
    } finally { falling.dispose(); supported.dispose(); }
});

test('running and vertical momentum are inherited in world metres across avatar sizes and facing', async () => {
    for (const scale of [0.3, 1.8]) {
        const moving = await scene({ floor: false, position: [4, 5, -2], scale, yaw: 1.2, velocity: [6, 3, -2] });
        const still = await scene({ floor: false, position: [4, 5, -2], scale, yaw: 1.2 });
        try {
            moving.step(24); still.step(24);
            const difference = moving.hip().sub(still.hip());
            assert.ok(difference.x > 1.8 && difference.x < 2.5, `world X momentum at scale ${scale}: ${difference.x}`);
            assert.ok(difference.y > 0.8 && difference.z < -0.5, 'jump/fall and lateral velocity survive');
            const before = moving.hip().clone();
            moving.group.position.x += 2; moving.group.rotation.y += 0.5;
            moving.step(0);
            const frame = moving.clip.sample(0.4, 'full', { delta: 0 });
            const hip = new THREE.Vector3(...frame.hips).multiplyScalar(0.9).add(new THREE.Vector3(0, 0.9, 0)).applyMatrix4(moving.environment.matrix());
            assert.ok(hip.distanceTo(before) < 1e-5, 'moving the player root does not drag the physical body through furniture');
        } finally { moving.dispose(); still.dispose(); }
    }
});

test('moving surfaces impart momentum, held ragdolls keep simulating, and removed support releases them', async () => {
    const h = await scene({ position: [0, 1, 0] });
    try {
        h.physics.api.createBody(h.owner, { id: 'platform', type: 'kinematic', position: { y: 0.9 },
            shape: { type: 'box', halfExtents: { x: 3, y: 0.1, z: 3 } }, friction: 1 });
        let x = 0;
        const move = () => {
            x += 0.5 / 60;
            h.physics.api.setKinematicTarget(h.owner, 'platform', { position: { x, y: 0.9, z: 0 } });
            h.physics.world.step(1 / 60);
        };
        h.step(420, move);
        assert.ok(h.hip().x > 0.35, `surface momentum moves the resting body: ${h.hip().x}`);
        assert.ok(h.hip().y > 1, 'platform supports the held body');
        const before = h.hip().y;
        h.physics.api.removeBody(h.owner, 'platform'); h.step(90);
        assert.ok(h.hip().y < before - 0.5, 'removing support after the emote duration still causes a fall');
    } finally { h.dispose(); }
});

test('fast inherited momentum meets thin scene walls instead of tunnelling through them', async () => {
    const h = await scene({ position: [0, 2, 0], velocity: [20, 0, 0] });
    try {
        h.collider('wall', { type: 'box', halfExtents: { x: 0.025, y: 5, z: 4 } }, [1.6, 2, 0]);
        h.step(30);
        assert.ok(h.hip().x < 1.65, `the wall stops the physical pelvis: ${h.hip().x}`);
    } finally { h.dispose(); }
});

test('passive impact stabilization still allows a moving scene surface to lift the held ragdoll', async () => {
    const h = await scene({ position: [0, 1.02, 0] });
    try {
        h.physics.api.createBody(h.owner, { id: 'lift', type: 'kinematic', position: { y: 0.9 },
            shape: { type: 'box', halfExtents: { x: 3, y: 0.1, z: 3 } }, friction: 1 });
        h.step(240);
        const before = h.hip().y;
        let y = 0.9;
        h.step(120, () => {
            y += 0.4 / 60;
            h.physics.api.setKinematicTarget(h.owner, 'lift', { position: { x: 0, y, z: 0 } });
            h.physics.world.step(1 / 60);
        });
        assert.ok(h.hip().y > before + 0.65, 'actual moving support can supply energy and raise the body');
    } finally { h.dispose(); }
});

test('turning momentum is captured as angular velocity rather than a fixed fall direction', async () => {
    const h = await scene({ floor: false, position: [0, 5, 0] });
    try {
        h.environment.observe(1 / 60); h.group.rotation.y = 0.1; h.environment.observe(1 / 60);
        h.step();
        assert.ok(Math.abs(h.clip.getPhysicsStart().angularVelocity[1] - 6) < 1e-5);
        const initial = new THREE.Quaternion().fromArray(h.clip.sample(0, 'full', { delta: 0 }).bones.find(([name]) => name === 'hips')[1]);
        const frame = h.step(12), turned = new THREE.Quaternion().fromArray(frame.bones.find(([name]) => name === 'hips')[1]);
        assert.ok(initial.angleTo(turned) > 0.3, 'captured spin continues through the fall');
    } finally { h.dispose(); }
});

test('ragdoll scene queries exclude hidden layers, denied colliders, triggers and disabled proxies', async () => {
    const h = await scene({ floor: false, position: [0, 2, 0] });
    try {
        const shape = { type: 'box', halfExtents: { x: 5, y: 0.1, z: 5 } };
        h.collider('overlay', shape, [0, 1, 0], { metadata: { layerId: 2 } });
        h.collider('private', shape, [0, 1, 0], { metadata: { layerId: 1, ownerId: 'hidden' } });
        h.collider('trigger', shape, [0, 1, 0], { trigger: true });
        h.collider('disabled', shape, [0, 1, 0], { enabled: false });
        h.step(120);
        assert.ok(h.hip().y < -5, 'none of the forbidden surfaces can support the avatar');
        h.setLayer(2);
        assert.deepEqual(h.step(), { bones: [], expressions: [], hips: null }, 'context changes release physics');
    } finally { h.dispose(); }
});

test('scene ragdoll startup and extended offsets are strictly bounded and specific to the builtin', () => {
    const start = { origin: [1, 2, 3], yaw: 0.2, velocity: [6, 3, 0], angularVelocity: [0, 2, 0] };
    assert.deepEqual(normalizeRagdollStart(start), start);
    for (const bad of [{ velocity: [NaN, 0, 0] }, { origin: [Infinity, 0, 0] }, { angularVelocity: [0, 21, 0] }, { yaw: '0' }]) {
        assert.equal(normalizeRagdollStart({ ...start, ...bad }), null);
    }
    const frame = { id: 'session', label: 'Ragdoll', weight: 1, bones: [], expressions: [], hips: [8, -12, 0],
        emote: { type: 'builtin', id: 'ragdoll', time: 1, ragdoll: start } };
    assert.ok(normalizeEmoteFrame(frame));
    assert.ok(RAGDOLL_HIP_OFFSET_LIMIT < 512, 'the wire budget cannot regress to thousands of rig heights');
    for (let axis = 0; axis < 3; axis++) for (const sign of [-1, 1]) {
        const hips = [0, 0, 0]; hips[axis] = sign * RAGDOLL_HIP_OFFSET_LIMIT;
        assert.deepEqual(normalizeEmoteFrame({ ...frame, hips }).hips, hips, 'the exact boundary is accepted');
        hips[axis] += sign * 0.01;
        assert.equal(normalizeEmoteFrame({ ...frame, hips }), null, 'offsets past either boundary are rejected');
        hips[axis] = sign * 4096;
        assert.equal(normalizeEmoteFrame({ ...frame, hips }), null, 'the former extreme allowance is rejected');
    }
    for (const emote of [{ type: 'custom' }, { type: 'builtin', id: 'wave', time: 1, ragdoll: start },
        { type: 'builtin', id: 'ragdoll', time: 1 }, { ...frame.emote, ragdoll: { ...start, velocity: [41, 0, 0] } }]) {
        assert.equal(normalizeEmoteFrame({ ...frame, emote }), null);
    }
});

test('the tighter wire budget covers a full-duration fall with maximum running momentum', async () => {
    const h = await scene({ floor: false, position: [0, 3, 0], scale: 0.3, velocity: [40, 0, 0] });
    try {
        const frame = { ...h.step(336), id: 'session', label: 'Ragdoll', weight: 1,
            emote: { type: 'builtin', id: 'ragdoll', time: h.clip.duration, ragdoll: h.clip.getPhysicsStart() } };
        assert.ok(frame.hips[0] > 100 && frame.hips[1] < -100, 'the test exercises a substantial moving fall');
        assert.ok(frame.hips.every(value => Math.abs(value) < RAGDOLL_HIP_OFFSET_LIMIT), 'the legitimate fall stays below the clamp');
        assert.ok(normalizeEmoteFrame(frame), 'the receiving validator accepts the physical fall');
        h.group.position.x += 10_000;
        const capped = { ...frame, ...h.clip.sample(h.clip.duration, 'full', { delta: 0 }) };
        assert.equal(capped.hips[0], -RAGDOLL_HIP_OFFSET_LIMIT, 'the sampler uses the same cap for extreme relative root motion');
        assert.ok(normalizeEmoteFrame(capped), 'the clamped sender frame is valid on the wire');
    } finally { h.dispose(); }
});

test('late scene reconstruction catches up to received playback time before exposing a pose, then stays live', async () => {
    for (const [time, startup] of [[1, true], [5.6, true], [5.6, false]]) {
        const sender = await scene({ position: [0, 2.5, 0], yaw: 0.3, velocity: [1, -1, 0] });
        const viewer = await scene({ position: [0, 2.5, 0], yaw: 0.3, velocity: startup ? [0, 0, 0] : [1, -1, 0] });
        try {
            for (const h of [sender, viewer]) h.collider('bench', { type: 'box', halfExtents: { x: 2, y: 0.1, z: 2 } }, [0, 0.9, 0]);
            sender.clip.begin();
            const options = { ...(startup ? { ragdoll: sender.clip.getPhysicsStart() } : {}), session: 'late-viewer', delta: 0 };
            const expected = sender.step(Math.round(time * 60));
            let actual = viewer.clip.sample(time, 'full', options), samples = 1;
            assert.deepEqual(actual, { bones: [], expressions: [], hips: null }, 'a late/newly loaded VRM cannot show a restarted fall');
            while (!actual.hips && samples++ < 100) actual = viewer.clip.sample(time, 'full', options);
            const compare = (a, b) => {
                assert.ok(a.hips && new THREE.Vector3(...a.hips).distanceTo(new THREE.Vector3(...b.hips)) < 1e-5,
                    'the reconstructed pelvis matches continuous simulation');
                const expectedBones = new Map(b.bones);
                for (const [name, value] of a.bones) assert.ok(new THREE.Quaternion().fromArray(value)
                    .angleTo(new THREE.Quaternion().fromArray(expectedBones.get(name))) < 1e-4, `${name} matches continuous simulation`);
            };
            compare(actual, expected);
            assert.ok(samples > 1 && samples < 100, 'catch-up is amortized and finishes');
            // Held/end-time packets continue advancing the live simulation.
            compare(viewer.clip.sample(time, 'full', { ...options, delta: 1 / 60 }), sender.step());
        } finally { sender.dispose(); viewer.dispose(); }
    }
});

test('remote restarts, clock jumps and loop resets have bounded catch-up work', async () => {
    const h = await scene({ floor: false, position: [0, 3, 0] });
    const original = VRMRagdollWorld.prototype.step;
    let steps = 0;
    VRMRagdollWorld.prototype.step = function(delta) { steps++; return original.call(this, delta); };
    try {
        h.clip.begin();
        const ragdoll = h.clip.getPhysicsStart();
        const sample = (time, options) => {
            steps = 0;
            const frame = h.clip.sample(time, 'full', { ...options, ragdoll, delta: 0 });
            assert.ok(steps <= 8, 'each sample stays within the fixed physics-work budget');
            return frame;
        };
        for (let i = 0; i < 5; i++) assert.equal(sample(Number.MAX_SAFE_INTEGER, { session: `restart-${i}` }).hips, null,
            'new sessions cannot expose an uninitialized pose or force whole-clip work');
        let complete;
        for (let i = 0; i < 100 && !complete?.hips; i++) complete = sample(5.6, { session: 'restart-4' });
        assert.ok(complete.hips, 'the latest session eventually reaches the capped playback time');
        assert.deepEqual(sample(5.6, { session: 'restart-4' }), complete, 'repeat packets reuse the reconstructed world');
        const loop = sample(0.1, { session: 'restart-4', loop: true });
        assert.ok(loop.hips && loop.hips[1] > complete.hips[1] + 1, 'a loop starts its own bounded reconstruction');
        assert.equal(sample(5.6, { session: 'restart-4', loop: true }).hips, null, 'a forward clock jump also catches up before rendering');
        let jumped;
        for (let i = 0; i < 100 && !jumped?.hips; i++) jumped = sample(5.6, { session: 'restart-4', loop: true });
        assert.deepEqual(jumped, complete, 'catch-up advances the existing world to the same endpoint');
    } finally { VRMRagdollWorld.prototype.step = original; h.dispose(); }
});

for (const legacy of [false, true]) test(`VRM ${legacy ? 0 : 1} world ragdoll retargets offsets after same-frame root motion and releases its lease`, async () => {
    const h = await scene({ floor: false }), assets = new AssetManager();
    const blob = makeMinimalVRMBlob({ hierarchy: true, fullBodyBounds: true, legacy });
    const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())), n => n.toString(16).padStart(2, '0')).join('');
    let frame = null;
    const get = h.grid.modules.get;
    h.grid.modules.get = id => id === 'core.assets' ? { api: { acquireModelAsset: (...args) => assets.acquireModelAsset(...args) } }
        : id === 'core.presence' ? { api: { getEmoteFrame: () => frame } } : get(id);
    const lease = await acquireAvatarModel(h.grid, { kind: 'vrm', hash, size: blob.size, height: 1.7 }, blob, { own: true });
    try {
        lease.group.position.set(8, 3, -5); lease.group.rotation.y = 0.7;
        h.movement.velocity.set(4, 0, -2);
        const clip = lease.getBuiltinEmoteClip('ragdoll');
        const bones = new Map(getModelAssetHumanoidBones(lease.model).map(({ name, node }) => [name, node]));
        const runtime = lease.model[Symbol.for('grid.modelAsset.runtime')], originalUpdate = runtime.update;
        let advances = 0, runtimeHip;
        runtime.update = function(delta) { advances++; runtimeHip = bones.get('hips').getWorldPosition(new THREE.Vector3()); return originalUpdate.call(this, delta); };
        for (let i = 0; i < 60; i++) lease.update(1 / 60, 'crouch');
        const bent = new Map(['hips', 'head', 'leftFoot', 'rightFoot', 'leftHand', 'rightHand']
            .map(name => [name, bones.get(name).getWorldPosition(new THREE.Vector3())]));
        clip.begin();
        frame = { ...clip.sample(0, 'full', { delta: 0 }), weight: 1, body: 'full', emote: { type: 'builtin', id: 'ragdoll' } };
        lease.applyRagdollFrame(frame, 1 / 60);
        for (const [name, point] of bent) assert.ok(point.distanceTo(bones.get(name).getWorldPosition(new THREE.Vector3())) < 0.001,
            `${name} starts from the visible crouch instead of snapping upright`);
        clip.dispose(); frame = null;
        for (let i = 0; i < 90; i++) { lease.update(1 / 60, 'idle'); lease.applyRagdollFrame(null, 1 / 60); }
        for (let i = 0; i < 20; i++) {
            const count = advances;
            lease.update(1 / 60, 'idle');
            // Match the real core.entities -> core.presence root update order.
            lease.group.position.x += 0.02;
            const pose = clip.sample(i / 60, 'full', { delta: 1 / 60 });
            frame = { ...pose, weight: 1, body: 'full', emote: { type: 'builtin', id: 'ragdoll' } };
            lease.applyRagdollFrame(frame, 1 / 60);
            assert.equal(advances, count + 1, 'VRM constraints and spring bones advance exactly once');
            if (i > 0) assert.ok(runtimeHip.distanceTo(bones.get('hips').getWorldPosition(new THREE.Vector3())) < 1e-5,
                'VRM runtime sees the final physical pose after the root move');
        }
        // Saturate only the pose blend; physics stays paused during this check.
        for (let i = 0; i < 60; i++) { lease.update(1 / 60, 'idle'); lease.applyRagdollFrame(frame, 1 / 60); }
        const before = bones.get('hips').getWorldPosition(new THREE.Vector3());
        lease.update(1 / 60, 'idle'); lease.group.position.x += 2; lease.group.rotation.y += 0.4;
        frame = { ...clip.sample(0.4, 'full', { delta: 0 }), weight: 1, body: 'full', emote: { type: 'builtin', id: 'ragdoll' } };
        lease.applyRagdollFrame(frame, 1 / 60);
        const after = bones.get('hips').getWorldPosition(new THREE.Vector3());
        assert.ok(before.distanceTo(after) < 0.02, `same-frame root motion cannot drag the rendered pelvis: ${before.distanceTo(after)}`);
        frame = null;
        for (let i = 0; i < 90; i++) { lease.update(1 / 60, 'idle'); lease.applyRagdollFrame(null, 1 / 60); }
        assert.ok(bones.get('hips').position.y > 0.5, 'stopping restores the underlying avatar pose');
    } finally { lease.release(); assets.destroy(); h.dispose(); }
});
