// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { AvatarAnimationController } from '../src/modules/core/presence/AvatarAnimationController.js';
import { AvatarTracking } from '../src/modules/core/presence/AvatarTracking.js';
import { createVRMAvatarAnimations, VRM_AVATAR_CLIPS } from '../src/modules/core/assets/VRMAvatarAnimations.js';
import { parseModelAsset, getModelAssetHumanoidBones, getModelAssetExpressionManager, getModelAssetVMCMapper, setModelAssetPose, disposeModelAsset } from '../src/modules/core/assets/ModelAssetLoader.js';
import { makeMinimalVRMBlob } from './helpers/vrm-fixture.mjs';
import { acquireAvatarModel } from '../src/modules/core/presence/AvatarModel.js';
import { AssetManager } from '../src/modules/core/assets/AssetManager.js';
import { playerAvatarMotion, playerAvatarVelocity } from '../shared/avatar-model.js';
import { VMCReceiver } from '../electron/vmc.js';
import { avatarTrackingPreset, avatarTrackingBoneGroup, normalizeAvatarTracking } from '../shared/avatar-tracking.js';
import { createVRMTrackingPoseMapper } from '../src/modules/core/assets/VRMTrackingPose.js';
import { vmcMessage } from '../shared/vmc.js';
globalThis.ProgressEvent ||= class {};

test('stationary free flight floats while a missing/reloading scene remains idle', () => {
    assert.equal(playerAvatarMotion({ walkMode: false, velocity: new THREE.Vector3() }), 'fly');
    assert.equal(playerAvatarMotion(null), 'idle');
});

function controller(height = 1.7) {
    const root = new THREE.Group(), mixer = new THREE.AnimationMixer(root);
    const actions = new Map(Object.entries(VRM_AVATAR_CLIPS).map(([key, name]) =>
        [key, mixer.clipAction(new THREE.AnimationClip(name, key === 'run' ? 0.65 : key === 'land' ? 0.22 : 1, []))]));
    return { controller: new AvatarAnimationController(mixer, actions, height), mixer, actions };
}
test('blocked Walk input keeps VRM strides playing and preserves jump and flight states', () => {
    const scene = { walkMode: true, walkGrounded: true, moveSpeed: 6,
        velocity: new THREE.Vector3(), walkInputVelocity: new THREE.Vector3(0, 0, -6) };
    const { controller: c, actions } = controller();
    for (let frame = 0; frame < 30; frame++) {
        assert.equal(c.update(1 / 60, playerAvatarMotion(scene), playerAvatarVelocity(scene)), 'walk');
    }
    assert.ok(actions.get('walk').time > 0.4, 'a stationary body still walks into the wall');
    assert.equal(actions.get('walk').getEffectiveTimeScale(), 1);
    scene.walkInputVelocity.z = -15;
    assert.equal(playerAvatarMotion(scene), 'run');
    scene.crouching = true;
    assert.equal(playerAvatarMotion(scene), 'crouchWalk');
    scene.walkGrounded = false;
    assert.equal(playerAvatarMotion(scene), 'jump');
    scene.walkMode = false;
    assert.equal(playerAvatarMotion(scene), 'fly');
    assert.equal(playerAvatarVelocity(scene), scene.velocity, 'flight ignores Walk input');
    scene.walkMode = true;
    scene.viewMode = 'flatland';
    assert.equal(playerAvatarMotion(scene), 'idle', 'Flatland ignores stale Walk input');
});
test('cadence follows measured speed, scales for height and clamps invalid or extreme samples', () => {
    const f = controller();
    for (let i = 0; i < 90; i++) f.controller.update(1 / 60, 'walk', { x: 3, z: 0 });
    assert.ok(Math.abs(f.actions.get('walk').getEffectiveTimeScale() - 0.5) < 1e-5);
    for (let i = 0; i < 90; i++) f.controller.update(1 / 60, 'walk', { x: 12, z: 0 });
    assert.ok(Math.abs(f.actions.get('walk').getEffectiveTimeScale() - 2) < 1e-5);
    for (let i = 0; i < 90; i++) f.controller.update(1 / 60, 'run', { x: 1e8, z: 0 });
    assert.ok(f.actions.get('run').getEffectiveTimeScale() <= 2.5);
    const tall = controller(2.04);
    for (let i = 0; i < 90; i++) tall.controller.update(1 / 60, 'walk', { x: 7.2, z: 0 });
    assert.ok(Math.abs(tall.actions.get('walk').getEffectiveTimeScale() - 1) < 1e-5);
    f.controller.update(NaN, 'walk', { x: NaN, z: Infinity });
    assert.ok(Number.isFinite(f.mixer.time));
});
test('walking/running preserve stride phase and rapid fades recover full action weight', () => {
    const f = controller(); f.controller.update(0.1, 'walk'); f.controller.update(0.1, 'walk');
    const phase = f.actions.get('walk').time;
    f.controller.update(0, 'run');
    assert.ok(Math.abs(f.actions.get('run').time / 0.65 - phase) < 1e-6);
    for (const mode of ['idle', 'walk', 'idle', 'run', 'walk']) f.controller.update(0.03, mode);
    for (let i = 0; i < 20; i++) f.controller.update(0.03, 'walk');
    assert.equal(f.actions.get('walk').getEffectiveWeight(), 1);
    assert.equal(f.actions.get('run').getEffectiveWeight(), 0);
});
test('takeoff, ascent, fall and one landing settle in order; ledges skip takeoff and flight skips landing', () => {
    const { controller: c, actions } = controller();
    assert.equal(c.update(0.016, 'idle'), 'idle');
    assert.equal(c.update(0.1, 'jump', { y: 4 }), 'takeoff');
    c.update(0.1, 'jump', { y: 3 });
    assert.equal(c.update(0.1, 'jump', { y: 2 }), 'jump');
    assert.equal(c.update(0.1, 'jump', { y: -1 }), 'fall');
    assert.equal(c.update(0.1, 'run'), 'land');
    assert.equal(actions.get('land').loop, THREE.LoopOnce);
    c.update(0.1, 'run'); c.update(0.1, 'run');
    assert.equal(c.update(0.1, 'run'), 'run');
    assert.equal(c.update(0.1, 'jump', { y: -0.1 }), 'fall');
    assert.equal(c.update(0.1, 'fly'), 'fly');
    assert.equal(c.update(0.1, 'idle'), 'idle');
    c.update(0.1, 'jump', { y: -2 }); c.update(0.1, 'idle');
    assert.equal(c.update(0.1, 'jump', { y: 4 }), 'takeoff', 'a second jump interrupts landing');
});

for (const legacy of [false, true]) test(`real VRM${legacy ? 0 : 1} gestures, rest restoration and relaxed arm axes`, async () => {
    const model = await parseModelAsset(makeMinimalVRMBlob({ hierarchy: true, legacy, fingers: true }), { name: 'test.vrm' });
    try {
        const bones = new Map(getModelAssetHumanoidBones(model).map(({ name, node }) => [name, node]));
        const point = name => bones.get(name).getWorldPosition(new THREE.Vector3());
        const mixer = new THREE.AnimationMixer(model);
        const pose = (mode, time) => {
            mixer.stopAllAction(); mixer.clipAction(model.animations.find(c => c.name === VRM_AVATAR_CLIPS[mode])).play(); mixer.update(time);
        };
        pose('thinking', 1);
        const head = point('head'), hand = point('rightHand');
        assert.ok(hand.y < head.y, 'thinking hand stays below the chin');
        const tip = point('rightIndexDistal');
        tip.addScaledVector(tip.clone().sub(point('rightIndexIntermediate')), 0.75).sub(head);
        assert.ok(tip.z > 0.12 && tip.z < 0.18 && tip.y < -0.015 && tip.y > -0.065,
            `baked Thinking keeps the finger below and in front of the mouth: ${tip.toArray()}`);
        assert.ok(point('rightLowerArm').z > 0.12, 'elbow pole keeps the arm in front of torso');
        pose('wave', 1.125); const first = point('rightHand');
        pose('wave', 1.375); const second = point('rightHand');
        assert.ok(Math.abs(first.y - point('head').y) < 0.2 && Math.abs(second.y - point('head').y) < 0.2, 'wave sits beside the face');
        assert.ok(point('rightLowerArm').y < point('rightUpperArm').y, 'wave keeps the elbow down');
        const palm = new THREE.Vector3(0, -1, 0).applyQuaternion(bones.get('rightHand').getWorldQuaternion(new THREE.Quaternion()));
        assert.ok(palm.z > 0.85, 'baked wave faces the palm forwards');
        pose('bow', 1.2);
        const torso = point('head').sub(point('spine')).normalize();
        for (const side of ['left', 'right']) {
            assert.ok(point(`${side}Hand`).sub(point(`${side}UpperArm`)).normalize().dot(torso) < -0.94,
                'baked Bow holds hands alongside the torso');
        }
        for (const mode of ['nod', 'shake', 'cheer']) assert.ok(model.animations.some(clip => clip.name === VRM_AVATAR_CLIPS[mode]));
        for (const clip of model.animations) {
            assert.ok(clip.validate());
            for (const track of clip.tracks) assert.ok([...track.values].every(Number.isFinite));
        }
        mixer.stopAllAction();
        setModelAssetPose(model, 'relaxed');
        for (const side of ['left', 'right']) assert.ok(point(side + 'Hand').y < point(side + 'UpperArm').y - 0.4);
        setModelAssetPose(model, 'authored'); mixer.uncacheRoot(model);
    } finally { disposeModelAsset(model); }
});

test('gesture baking is independent of model placement and restores normalized/raw pose plus auto-update', async () => {
    const { VRMHumanoid } = await import('@pixiv/three-vrm');
    const scene = new THREE.Group(), spine = new THREE.Object3D(), head = new THREE.Object3D();
    const upper = new THREE.Object3D(), lower = new THREE.Object3D(), hand = new THREE.Object3D();
    scene.add(spine); spine.add(head, upper); upper.add(lower); lower.add(hand);
    head.position.set(0, 1.6, 0); upper.position.set(-0.2, 1.4, 0); lower.position.x = -0.3; hand.position.x = -0.25;
    const humanoid = new VRMHumanoid({ spine: { node: spine }, head: { node: head }, rightUpperArm: { node: upper },
        rightLowerArm: { node: lower }, rightHand: { node: hand } }, { autoUpdateHumanBones: false });
    scene.add(humanoid.normalizedHumanBonesRoot);
    const vrm = { scene, humanoid, meta: { metaVersion: '1' } };
    const normalized = humanoid.getNormalizedPose(), raw = humanoid.getRawPose();
    const first = createVRMAvatarAnimations(vrm).find(c => c.name === VRM_AVATAR_CLIPS.thinking);
    scene.position.set(7, 3, -4); scene.rotation.y = 1.2; scene.scale.setScalar(2);
    const second = createVRMAvatarAnimations(vrm).find(c => c.name === VRM_AVATAR_CLIPS.thinking);
    first.tracks.forEach((track, i) => track.values.forEach((value, n) => assert.ok(Math.abs(value - second.tracks[i].values[n]) < 1e-6)));
    assert.deepEqual(humanoid.getRawPose(), raw); assert.deepEqual(humanoid.getNormalizedPose(), normalized);
    assert.equal(humanoid.autoUpdateHumanBones, false);
});

for (const legacy of [false, true]) test(`VMC uses VRM${legacy ? 0 : 1} raw axes and retargets normalized joints without changing the rest rig`, async () => {
    const { VRMHumanoid } = await import('@pixiv/three-vrm');
    const scene = new THREE.Group(), helper = new THREE.Object3D(); scene.add(helper);
    helper.rotation.set(0.2, -0.3, 0.1);
    const names = ['hips', 'spine', 'chest', 'upperChest', 'neck', 'head', 'leftEye', 'jaw',
        'leftShoulder', 'leftUpperArm', 'leftLowerArm', 'leftHand', 'leftIndexProximal',
        'leftUpperLeg', 'leftLowerLeg', 'leftFoot'];
    const bones = new Map(); let parent = helper;
    for (const [i, name] of names.entries()) {
        const node = new THREE.Object3D(); node.name = name; node.position.set(0.03, 0.1, -0.02);
        node.rotation.set(i * 0.013 - 0.1, -0.04, i * 0.02); parent.add(node); bones.set(name, node); parent = node;
    }
    const humanoid = new VRMHumanoid(Object.fromEntries([...bones].map(([name, node]) => [name, { node }])), { autoUpdateHumanBones: false });
    scene.add(humanoid.normalizedHumanBonesRoot);
    const vrm = { scene, humanoid, meta: { metaVersion: legacy ? '0' : '1' } };
    const mapper = createVRMTrackingPoseMapper(vrm), raw = humanoid.getRawPose(), normalized = humanoid.getNormalizedPose();
    const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(0.23, -0.19, 0.42));
    const wire = target => {
        const [x, y, z, w] = target;
        const unity = legacy ? [-x, -y, z, w] : [x, -y, -z, w];
        return vmcMessage({ address: '/VMC/Ext/Bone/Pos', types: 'sfffffff', args: ['Spine', 0, 0, 0, ...unity] }).rotation;
    };
    for (const name of names) {
        assert.ok(new THREE.Quaternion().fromArray(mapper(name, wire(q.toArray()), 'raw')).angleTo(q) < 1e-7);
    }
    humanoid.setNormalizedPose(Object.fromEntries(names.map(name => [name, { rotation: q.toArray() }])));
    humanoid.autoUpdateHumanBones = true; humanoid.update();
    const expected = new Map([...bones].map(([name, node]) => [name, node.quaternion.clone()]));
    humanoid.setRawPose(raw); humanoid.setNormalizedPose(normalized); humanoid.autoUpdateHumanBones = false;
    // Placement and a running base pose must not be mistaken for bind axes.
    scene.position.set(4, 2, -7); scene.rotation.y = 1.3; scene.scale.setScalar(1.7);
    bones.get('spine').rotation.set(0.8, 0.4, -0.3);
    const before = humanoid.getRawPose();
    for (const name of names) {
        const mapped = mapper(name, wire(q.toArray()), 'normalized');
        assert.ok(new THREE.Quaternion().fromArray(mapped).angleTo(expected.get(name)) < 1e-7, name);
        const canonical = mapper.toCanonical(name, mapped);
        const expectedCanonical = q.clone();
        if (legacy) { expectedCanonical.x *= -1; expectedCanonical.z *= -1; }
        assert.ok(new THREE.Quaternion().fromArray(canonical).angleTo(expectedCanonical) < 1e-7, `${name} canonical export`);
        assert.ok(new THREE.Quaternion().fromArray(mapper.fromCanonical(name, canonical)).angleTo(expected.get(name)) < 1e-7, `${name} canonical round trip`);
        assert.ok(new THREE.Quaternion().fromArray(mapper(name, [0, 0, 0, 1], 'normalized'))
            .angleTo(new THREE.Quaternion().fromArray(humanoid.rawRestPose[name].rotation)) < 1e-7, `${name} neutral preserves rest`);
    }
    assert.deepEqual(humanoid.getRawPose(), before); assert.deepEqual(humanoid.getNormalizedPose(), normalized);
    assert.equal(humanoid.autoUpdateHumanBones, false);
});

for (const legacy of [false, true]) test(`VMC raw and normalized inputs lower loaded VRM${legacy ? 0 : 1} arms while model-local input stays unchanged`, async () => {
    const assets = new AssetManager({ modules: { get: () => null } });
    const blob = makeMinimalVRMBlob({ hierarchy: true, legacy });
    const hash = Buffer.from(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())).toString('hex');
    const grid = { modules: { get: () => ({ api: { acquireModelAsset: (...args) => assets.acquireModelAsset(...args) } }) } };
    const lease = await acquireAvatarModel(grid, { kind: 'vrm', hash, size: blob.size }, blob, { own: true });
    const bones = new Map(getModelAssetHumanoidBones(lease.model).map(({ name, node }) => [name, node]));
    try {
        const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 0, 1.2));
        const frame = { bones: [['leftUpperArm', q.toArray()]], expressions: [] };
        for (const boneSpace of ['raw', 'normalized']) {
            for (let i = 0; i < 30; i++) { lease.setTrackingFrame(frame, { boneSpace, smoothing: 0 }, 'vmc'); lease.update(1 / 60, 'idle'); }
            assert.ok(bones.get('leftHand').getWorldPosition(new THREE.Vector3()).y
                < bones.get('leftUpperArm').getWorldPosition(new THREE.Vector3()).y - 0.4);
        }
        for (let i = 0; i < 30; i++) { lease.setTrackingFrame(frame, { smoothing: 0 }); lease.update(1 / 60, 'idle'); }
        assert.ok(bones.get('leftUpperArm').quaternion.angleTo(q) < 1e-3, 'model-local input is not converted twice');
    } finally { lease.release(); assets.destroy(); }
});

for (const legacy of [false, true]) test(`shared tracking retargets VRM${legacy ? 0 : 1} to a different-generation fallback and excludes preview emotes`, async () => {
    const assets = new AssetManager({ modules: { get: () => null } });
    let frame = null, preview = null;
    const localGrid = { modules: { get: id => id === 'core.presence' ? { api: { getEmoteFrame: () => preview } }
        : { api: { acquireModelAsset: (...args) => assets.acquireModelAsset(...args) } } } };
    const remoteGrid = { modules: { get: id => id === 'core.presence' ? { api: {
        getRemoteTrackingFrame: () => frame, getTrackingSettings: () => ({ enabled: false, strength: 0 })
    } } : { api: { acquireModelAsset: (...args) => assets.acquireModelAsset(...args) } } } };
    const leases = [];
    try {
        for (const [i, isLegacy] of [legacy, !legacy].entries()) {
            const blob = makeMinimalVRMBlob({ hierarchy: true, legacy: isLegacy, facePresets: true });
            const hash = Buffer.from(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())).toString('hex');
            leases.push(await acquireAvatarModel(i ? remoteGrid : localGrid, { kind: 'vrm', hash, size: blob.size }, blob,
                { own: !i, publicKey: i ? 'peer' : null }));
        }
        const [local, remote] = leases;
        const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(0.3, -0.2, 0.7));
        const input = { bones: [['leftUpperArm', q.toArray()]], expressions: [['JawOpen', 0.8]] };
        for (let i = 0; i < 40; i++) { local.setTrackingFrame(input, { strength: 0.6, smoothing: 0 }, 'vmc'); local.update(1 / 60, 'idle'); }
        frame = local.getSharedTrackingFrame();
        for (let i = 0; i < 40; i++) remote.update(1 / 60, 'idle');
        const arm = getModelAssetHumanoidBones(remote.model).find(item => item.name === 'leftUpperArm').node;
        const actual = getModelAssetVMCMapper(remote.model).toCanonical('leftUpperArm', arm.quaternion.toArray());
        assert.ok(new THREE.Quaternion().fromArray(actual).angleTo(new THREE.Quaternion().fromArray(frame.bones[0][1])) < 0.001);
        assert.ok(Math.abs(getModelAssetExpressionManager(remote.model).getValue('aa') - 0.48) < 0.001);
        const before = frame;
        preview = { bones: [['leftUpperArm', [0, 0, 0, 1]]], expressions: [['aa', 0]], weight: 1, faceWeight: 1, body: 'upper' };
        for (let i = 0; i < 40; i++) { local.setTrackingFrame(input, { strength: 0.6, smoothing: 0 }, 'vmc'); local.update(1 / 60, 'idle'); }
        assert.ok(Math.abs(local.getSharedTrackingFrame().expressions[0][1] - before.expressions[0][1]) < 0.001);
        assert.ok(getModelAssetExpressionManager(local.model).getValue('aa') < 0.001, 'preview changes the local face only');
        frame = null;
        for (let i = 0; i < 40; i++) remote.update(1 / 60, 'idle');
        assert.ok(getModelAssetExpressionManager(remote.model).getValue('aa') < 0.001);
    } finally { for (const lease of leases) lease.release(); assets.destroy(); }
});

test('tracking restores the mixer base each frame, leaves untracked joints alone and fades when stale', () => {
    let now = 0;
    const arm = new THREE.Object3D(), other = new THREE.Object3D();
    const tracking = new AvatarTracking(new Map([['rightUpperArm', arm], ['leftUpperArm', other]]), null, () => now);
    const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 0, 1));
    assert.equal(tracking.receive({ bones: [['rightUpperArm', q.toArray()]], expressions: [] }), true);
    assert.equal(tracking.receive({ bones: [['__proto__', [0, 0, 0, 1]]], expressions: [] }), false);
    for (let i = 0; i < 20; i++) {
        tracking.restore(); arm.quaternion.identity(); tracking.apply(0.016);
    }
    assert.ok(arm.quaternion.angleTo(q) < 0.002);
    assert.equal(other.quaternion.angleTo(new THREE.Quaternion()), 0);
    now = 1000;
    for (let i = 0; i < 30; i++) { tracking.restore(); tracking.apply(0.016); }
    assert.ok(arm.quaternion.angleTo(new THREE.Quaternion()) < 0.001);
    tracking.restore(); assert.equal(arm.quaternion.angleTo(new THREE.Quaternion()), 0);
});

test('tracking presets classify every region independently and normalize only bounded local settings', () => {
    assert.equal(normalizeAvatarTracking().boneSpace, 'raw');
    assert.equal(normalizeAvatarTracking({ boneSpace: 'normalized' }).boneSpace, 'normalized');
    assert.equal(normalizeAvatarTracking({ boneSpace: 'unknown' }).boneSpace, 'raw');
    assert.equal(avatarTrackingPreset('upperBody').legs, false);
    assert.equal(avatarTrackingPreset('fullBody').legs, true);
    assert.equal(avatarTrackingPreset('faceOnly').arms, false);
    assert.equal(avatarTrackingPreset('faceOnly').face, true);
    assert.equal(avatarTrackingBoneGroup('hips'), 'hips');
    for (const [name, group] of [['leftFoot', 'legs'], ['rightToes', 'legs'], ['leftUpperArm', 'arms'], ['rightHand', 'hands'], ['leftThumbMetacarpal', 'fingers'], ['neck', 'head'], ['chest', 'torso'], ['leftEye', 'face']]) {
        assert.equal(avatarTrackingBoneGroup(name), group);
    }
    const normalized = normalizeAvatarTracking({ legs: true, strength: 99, smoothing: -1, remote: true });
    assert.equal(normalized.strength, 1); assert.equal(normalized.smoothing, 0); assert.equal(normalized.remote, undefined);
    assert.equal(normalizeAvatarTracking({ strength: NaN }).strength, 1);
    assert.equal(normalizeAvatarTracking({ smoothing: 0.12 }).faceSmoothing, 0.12, 'old profiles keep their face filter');
    assert.equal(normalizeAvatarTracking({ smoothing: 0.12, faceSmoothing: 0 }).faceSmoothing, 0);
    assert.equal(normalizeAvatarTracking({ locomotionSmoothing: 9 }).locomotionSmoothing, 1);
    assert.equal(normalizeAvatarTracking({ locomotionSmoothing: NaN }).locomotionSmoothing, 0.5);
});

test('face and body smoothing are independent and zero bypasses the changing-sample filter', () => {
    const arm = new THREE.Object3D(), eye = new THREE.Object3D();
    const values = new Map([['happy', 0]]);
    const expressions = { getExpression: name => name === 'happy' ? { expressionName: name } : null,
        getValue: name => values.get(name), setValue: (name, value) => values.set(name, value) };
    const tracking = new AvatarTracking(new Map([['leftUpperArm', arm], ['leftEye', eye]]), expressions, () => 0);
    const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), 1);
    const receive = value => tracking.receive({ bones: [['leftUpperArm', value ? q.toArray() : [0, 0, 0, 1]], ['leftEye', value ? q.toArray() : [0, 0, 0, 1]]], expressions: [['happy', value]] });
    const step = dt => { tracking.restore(); tracking.apply(dt); };
    tracking.setOptions({ smoothing: 0.3, faceSmoothing: 0 }); receive(0);
    for (let i = 0; i < 60; i++) step(1 / 60);
    receive(1); step(1 / 60);
    assert.ok(eye.quaternion.angleTo(q) < 0.001 && values.get('happy') > 0.999, 'face is immediate');
    assert.ok(arm.quaternion.angleTo(q) > 0.8, 'body still filters');
    tracking.setOptions({ smoothing: 0, faceSmoothing: 0.3 }); receive(0); step(1 / 60);
    assert.ok(arm.quaternion.angleTo(new THREE.Quaternion()) < 0.001, 'body bypass takes effect during tracking');
    assert.ok(values.get('happy') > 0.9 && eye.quaternion.angleTo(q) < 0.1, 'face now filters independently');
    tracking.restore();
});

test('locomotion smoothing off cancels an in-progress fade and immediately follows cadence', () => {
    const { controller: c, actions } = controller();
    c.update(0.1, 'idle'); c.update(0.1, 'idle');
    c.update(0.01, 'walk', { x: 12, z: 0 });
    assert.ok(actions.get('idle').getEffectiveWeight() > 0);
    assert.ok(actions.get('walk').getEffectiveTimeScale() < 2);
    c.update(1 / 60, 'walk', { x: 12, z: 0 }, null, 0);
    assert.equal(actions.get('idle').isRunning(), false);
    assert.equal(actions.get('walk').getEffectiveWeight(), 1);
    assert.equal(actions.get('walk').getEffectiveTimeScale(), 2);
    c.update(1 / 60, 'run', { x: 15, z: 0 }, null, 0);
    assert.equal(actions.get('walk').isRunning(), false);
    assert.equal(actions.get('run').getEffectiveWeight(), 1);
    c.update(1 / 60, 'idle', null, null, 1);
    assert.ok(actions.get('run').getEffectiveWeight() > 0, 'smoothing can be enabled again');
});

test('region switches restore the animated base without a new packet; strength and smoothing remain independent', () => {
    const leg = new THREE.Object3D(), arm = new THREE.Object3D(), wrist = new THREE.Object3D(), finger = new THREE.Object3D();
    const tracking = new AvatarTracking(new Map([['leftUpperLeg', leg], ['leftUpperArm', arm], ['leftHand', wrist], ['leftIndexProximal', finger]]), null, () => 0);
    const target = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), 1);
    const frame = { bones: [...tracking.bones.keys()].map(name => [name, target.toArray()]), expressions: [] };
    const step = () => { tracking.restore(); for (const node of tracking.bones.values()) node.quaternion.identity(); tracking.apply(0.016); };
    tracking.receive(frame); for (let i = 0; i < 40; i++) step();
    assert.ok(leg.quaternion.angleTo(new THREE.Quaternion()) < 0.001);
    assert.ok(arm.quaternion.angleTo(target) < 0.001);
    tracking.setOptions({ ...avatarTrackingPreset('fullBody'), hands: false, fingers: false, strength: 0.5, smoothing: 0 });
    for (let i = 0; i < 40; i++) step();
    assert.ok(Math.abs(leg.quaternion.angleTo(new THREE.Quaternion()) - 0.5) < 0.001);
    assert.ok(wrist.quaternion.angleTo(new THREE.Quaternion()) < 0.001);
    assert.ok(finger.quaternion.angleTo(new THREE.Quaternion()) < 0.001);
    tracking.setOptions({ ...avatarTrackingPreset('fullBody'), smoothing: 0.3 });
    tracking.receive({ bones: [['leftUpperArm', [0, 0, 0, 1]]], expressions: [] }); step();
    assert.ok(arm.quaternion.angleTo(new THREE.Quaternion()) > 0.4, 'smoothing filters a changed input, not just ownership fades');
    tracking.setOptions({ enabled: false }); for (let i = 0; i < 40; i++) step();
    assert.ok(arm.quaternion.angleTo(new THREE.Quaternion()) < 0.001);
});

for (const legacy of [false, true]) test(`VRM${legacy ? 0 : 1} mixed tracking keeps locomotion legs and the revised gait bends knees during swing`, async () => {
    const assets = new AssetManager({ modules: { get: () => null } });
    const blob = makeMinimalVRMBlob({ hierarchy: true, legacy });
    const hash = Buffer.from(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())).toString('hex');
    const grid = { modules: { get: () => ({ api: { acquireModelAsset: (...args) => assets.acquireModelAsset(...args) } }) } };
    const plain = await acquireAvatarModel(grid, { kind: 'vrm', hash, size: blob.size }, blob, { own: true });
    const tracked = await acquireAvatarModel(grid, { kind: 'vrm', hash, size: blob.size }, blob, { own: true });
    const bones = lease => new Map(getModelAssetHumanoidBones(lease.model).map(({ name, node }) => [name, node]));
    const baseline = bones(plain), mixed = bones(tracked);
    let kneeMotion = 0, footMotion = 0, hipLow = Infinity, hipHigh = -Infinity;
    try {
        tracked.setTrackingFrame({ bones: [['leftUpperLeg', [0, 0, 0, 1]], ['leftUpperArm', [0, 0, 0, 1]]], expressions: [] });
        for (let i = 0; i < 60; i++) {
            plain.update(1 / 60, 'walk', { x: 6, y: 0, z: 0 }); tracked.update(1 / 60, 'walk', { x: 6, y: 0, z: 0 });
            assert.ok(baseline.get('leftUpperLeg').quaternion.clone().normalize().angleTo(mixed.get('leftUpperLeg').quaternion.clone().normalize()) < 1e-6);
            kneeMotion = Math.max(kneeMotion, baseline.get('leftLowerLeg').quaternion.angleTo(new THREE.Quaternion()));
            footMotion = Math.max(footMotion, baseline.get('leftFoot').quaternion.angleTo(new THREE.Quaternion()));
            hipLow = Math.min(hipLow, baseline.get('hips').position.y); hipHigh = Math.max(hipHigh, baseline.get('hips').position.y);
        }
        assert.ok(kneeMotion > 0.8, 'swing clears the knee instead of marching with a stiff leg');
        assert.ok(footMotion > 0.2, 'feet roll through the cycle');
        assert.ok(hipHigh - hipLow > 0.01, 'hips have bounded gait motion');
        assert.ok(mixed.get('leftUpperArm').quaternion.angleTo(new THREE.Quaternion()) < 0.001);
        tracked.setTrackingOptions(avatarTrackingPreset('fullBody'));
        for (let i = 0; i < 30; i++) tracked.update(1 / 60, 'walk', { x: 6, y: 0, z: 0 });
        assert.ok(mixed.get('leftUpperLeg').quaternion.angleTo(new THREE.Quaternion()) < 0.001);
    } finally { plain.release(); tracked.release(); assets.destroy(); }
});

for (const partial of [false, true]) test(`receiver ${partial ? 'partial' : 'empty'} expiry snapshots fade body and face independently before discarding targets`, () => {
    let now = 0;
    const lost = new THREE.Object3D(), continuing = new THREE.Object3D();
    const values = new Map(), expressionBase = new Map([['happy', 0.1], ['blink', 0]]);
    const expressions = { getExpression: name => expressionBase.has(name) ? { expressionName: name } : null, getValue: name => values.get(name),
        setValue: (name, value) => values.set(name, value) };
    const tracking = new AvatarTracking(new Map([['rightUpperArm', lost], ['leftUpperArm', continuing]]), expressions, () => now);
    const receiver = new VMCReceiver({ now: () => now, onFrame: frame => tracking.receive(frame) });
    const rotation = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 0, 1)).toArray();
    receiver.bones.set('rightUpperArm', { value: rotation, at: now });
    receiver.expressions.set('happy', { value: 0.9, at: now });
    const animate = () => {
        tracking.restore(); lost.quaternion.identity(); continuing.quaternion.identity();
        for (const [name, value] of expressionBase) values.set(name, value);
    };
    const keepOthers = () => {
        if (!partial) return;
        receiver.bones.set('leftUpperArm', { value: rotation, at: now });
        receiver.expressions.set('blink', { value: 0.8, at: now });
        receiver.dirty = true;
    };
    receiver.dirty = true; keepOthers(); receiver.flush();
    for (let i = 0; i < 20; i++) { now += 16; animate(); tracking.apply(0.016); }
    assert.ok(lost.rotation.z > 0.99 && values.get('happy') > 0.89);
    now = 501; keepOthers(); receiver.flush(); animate(); tracking.apply(0.016);
    assert.ok(lost.rotation.z > 0.5 && lost.rotation.z < 0.99, 'omitted joint fades rather than snapping to animation');
    assert.ok(values.get('happy') > 0.5 && values.get('happy') < 0.89, 'omitted face preset also fades');
    let previous = lost.rotation.z;
    for (let i = 0; i < 40; i++) {
        now += 16; keepOthers(); receiver.flush(); animate(); tracking.apply(0.016);
        assert.ok(lost.rotation.z <= previous + 1e-8, 'unrelated packets cannot revive the lost joint');
        previous = lost.rotation.z;
    }
    assert.ok(Math.abs(lost.rotation.z) < 0.001 && Math.abs(values.get('happy') - 0.1) < 0.001);
    assert.equal(tracking.rotationTargets.has('rightUpperArm'), false);
    assert.equal(tracking.expressionTargets.has('happy'), false);
    if (partial) {
        assert.ok(continuing.rotation.z > 0.99 && values.get('blink') > 0.79, 'fresh targets keep their own full weight');
        assert.equal(tracking.rotationTargets.size, 1); assert.equal(tracking.expressionTargets.size, 1);
    } else {
        assert.equal(tracking.rotationTargets.size, 0); assert.equal(tracking.expressionTargets.size, 0);
    }
    tracking.restore();
});

for (const legacy of [false, true]) test(`VRM${legacy ? 0 : 1} custom VMC expressions deform the loaded face, match sender casing and fade on stop`, async () => {
    const assets = new AssetManager({ modules: { get: () => null } });
    const blob = makeMinimalVRMBlob({ hierarchy: true, legacy, customExpressions: true });
    const hash = Buffer.from(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())).toString('hex');
    const grid = { modules: { get: () => ({ api: { acquireModelAsset: (...args) => assets.acquireModelAsset(...args) } }) } };
    const local = await acquireAvatarModel(grid, { kind: 'vrm', hash, size: blob.size }, blob, { own: true });
    try {
        const expressions = getModelAssetExpressionManager(local.model);
        for (const name of ['JawOpen', 'jawOpen']) {
            // Real phone streams exceed the old 32-expression IPC limit.
            const values = [...Array.from({ length: 52 }, (_, i) => [`Unused${i}`, 0]), [name, 0.9], ['toString', 1]];
            assert.equal(local.setTrackingFrame({ bones: [], expressions: values }), true);
            for (let i = 0; i < 4; i++) local.update(0.05, 'idle');
            assert.ok(expressions.getValue('JawOpen') > 0.88);
            let deformed = false;
            local.model.traverse(node => { if (node.morphTargetInfluences?.some(value => value > 0.88)) deformed = true; });
            assert.equal(deformed, true, 'expression must reach actual mesh morph weights, not just the manager');
            assert.equal(Object.prototype.toString.weight, undefined, 'unregistered inherited names cannot be driven');
            local.setTrackingFrame({ bones: [], expressions: [] });
            for (let i = 0; i < 20; i++) local.update(0.05, 'idle');
            assert.ok(expressions.getValue('JawOpen') < 0.001);
        }
    } finally { local.release(); assets.destroy(); }
});

for (const legacy of [false, true]) test(`phone channels drive VRM${legacy ? 0 : 1} preset morphs beside zeroed sender presets and release cleanly`, async () => {
    const assets = new AssetManager({ modules: { get: () => null } });
    const blob = makeMinimalVRMBlob({ hierarchy: true, legacy, facePresets: true });
    const hash = Buffer.from(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())).toString('hex');
    const grid = { modules: { get: () => ({ api: { acquireModelAsset: (...args) => assets.acquireModelAsset(...args) } }) } };
    const lease = await acquireAvatarModel(grid, { kind: 'vrm', hash, size: blob.size }, blob, { own: true });
    try {
        const manager = getModelAssetExpressionManager(lease.model);
        for (const reverse of [false, true]) {
            for (const [channel, preset] of [['JawOpen', 'aa'], ['eyeBlinkLeft', 'blinkLeft'], ['EyeBlinkRight', 'blinkRight'],
                ['MouthPucker', 'ou'], ['MouthSmileLeft', 'happy'], ['MouthFrownRight', 'sad']]) {
                const expressions = [[channel, 0.8], [preset, 0]]; if (reverse) expressions.reverse();
                for (let i = 0; i < 30; i++) { lease.setTrackingFrame({ bones: [], expressions }); lease.update(1 / 60, 'idle'); }
                assert.ok(manager.getValue(preset) > 0.79, `${channel} maps to ${preset}`);
                let deformed = false;
                lease.model.traverse(node => { if (node.morphTargetInfluences?.some(value => value > 0.79)) deformed = true; });
                assert.ok(deformed, 'the actual face mesh deforms');
                lease.setTrackingFrame({ bones: [], expressions: [] });
                for (let i = 0; i < 40; i++) lease.update(1 / 60, 'idle');
                if (preset !== 'happy') assert.ok(manager.getValue(preset) < 0.001);
            }
        }
    } finally { lease.release(); assets.destroy(); }
});

test('exact or unambiguous custom phone controls take precedence over approximate presets', () => {
    const values = new Map(), names = ['JawOpen', 'aa', 'EyeBlinkLeft', 'blinkLeft'];
    const expressions = { expressions: names.map(expressionName => ({ expressionName })),
        getExpression: name => expressions.expressions.find(e => e.expressionName === name),
        getValue: name => values.get(name), setValue: (name, value) => values.set(name, value) };
    const tracking = new AvatarTracking(new Map(), expressions, () => 0);
    tracking.receive({ bones: [], expressions: [['jawOpen', 0.8], ['EyeBlinkLeft', 0.6], ['aa', 0], ['blinkLeft', 0]] });
    for (let i = 0; i < 30; i++) { tracking.restore(); tracking.apply(1 / 60); }
    assert.ok(values.get('JawOpen') > 0.79 && values.get('EyeBlinkLeft') > 0.59);
    assert.equal(values.get('aa'), 0); assert.equal(values.get('blinkLeft'), 0);
});

for (const legacy of [false, true]) test(`VRM${legacy ? 0 : 1} tracking remains local through hidden-body updates and model lease release`, async () => {
    const assets = new AssetManager({ modules: { get: () => null } });
    const blob = makeMinimalVRMBlob({ hierarchy: true, legacy });
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()));
    const selection = { kind: 'vrm', hash: [...digest].map(v => v.toString(16).padStart(2, '0')).join(''), size: blob.size };
    const grid = { modules: { get: () => ({ api: { acquireModelAsset: (...args) => assets.acquireModelAsset(...args) } }) } };
    const local = await acquireAvatarModel(grid, selection, blob, { own: true });
    const remote = await acquireAvatarModel(grid, selection, blob);
    const rotation = new THREE.Quaternion().setFromEuler(new THREE.Euler(0.2, 0.3, 0.4));
    const frame = { bones: [['rightUpperArm', rotation.toArray()]], expressions: [['happy', 0.9]] };
    try {
        assert.equal(local.setTrackingFrame(frame), true); assert.equal(remote.setTrackingFrame(frame), false);
        local.setOpacity(0);
        for (let i = 0; i < 3; i++) { local.update(0.1, 'walk'); remote.update(0.1, 'walk'); }
        const arm = lease => getModelAssetHumanoidBones(lease.model).find(b => b.name === 'rightUpperArm').node;
        assert.ok(arm(local).quaternion.angleTo(rotation) < 0.01);
        assert.ok(arm(remote).quaternion.angleTo(rotation) > 0.5);
        assert.equal(local.group.visible, false);
        local.release(); assert.equal(local.setTrackingFrame(frame), false);
    } finally { local.release(); remote.release(); assets.destroy(); }
});
